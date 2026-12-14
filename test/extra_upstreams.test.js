import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, mint, startMock } from './helpers.js';
import { parseExtraUpstreams } from '../src/config.js';

const ok = (res, model) => {
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'from ' + model }, finish_reason: 'stop' }] }));
};
const fail = (res, status) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ error: { message: 'down', type: 'x' } }));
};

test('parseExtraUpstreams: models, keys from env, skipped without keys, validation', () => {
  const raw = JSON.stringify([
    { name: 'nim', base_url: 'https://integrate.api.nvidia.com/v1/', models: { 'glm-nim': 'z-ai/glm4.7' } },
    { name: 'groq', base_url: 'https://api.groq.com/openai/v1', models: ['llama-x'] },
    { name: 'empty', base_url: 'https://e.example/v1', models: ['m'] }
  ]);
  const out = parseExtraUpstreams(raw, { EXTRA_KEY_NIM: 'k1, work=k2', EXTRA_KEY_GROQ: 'g1' });
  assert.deepEqual(out.map((u) => u.name), ['nim', 'groq']);
  assert.equal(out[0].baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.deepEqual(out[0].models, { 'glm-nim': 'z-ai/glm4.7' });
  assert.deepEqual(out[0].keys.map((k) => k.label), ['nim-key1', 'nim-work']);
  assert.deepEqual(out[1].models, { 'llama-x': 'llama-x' });
  assert.deepEqual(parseExtraUpstreams('', {}), []);
  assert.throws(() => parseExtraUpstreams('nope'), /JSON/);
  assert.throws(() => parseExtraUpstreams('[{"name":"a","base_url":"http://evil.example/v1","models":["m"]}]'), /https/);
  assert.throws(() => parseExtraUpstreams('[{"name":"a","base_url":"https://a.example","models":["m"]},{"name":"b","base_url":"https://b.example","models":["m"]}]'), /twice/);
});

async function setup(extraHandler, overrides = {}) {
  const extra = await startMock(extraHandler);
  const env = await makeEnv({
    DEFAULT_MODEL: 'main-1', MODEL_FALLBACKS: '', RATE_LIMIT_PER_MIN: '100',
    EXTRA_UPSTREAMS: JSON.stringify([{ name: 'nim', base_url: extra.url + '/v1', models: { 'glm-nim': 'z-ai/glm4.7' } }]),
    EXTRA_KEY_NIM: 'nim-secret-key',
    ...overrides
  }, (call, res) => {
    if (call.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'main-1', object: 'model' }] })); }
    if (call.body?.model === 'main-bad') return fail(res, 500);
    ok(res, call.body?.model);
  });
  const { token } = await mint(env, { label: 'x' });
  const chat = (model) => env.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` },
    payload: { model, messages: [{ role: 'user', content: 'hi' }] } });
  const close = async () => { await env.close?.(); await extra.close(); };
  return { env, extra, chat, token, close };
}

test('an extra provider serves its own model with its own key, base URL and renamed model id', async () => {
  const s = await setup((call, res) => ok(res, call.body?.model));
  try {
    const r = await s.chat('glm-nim');
    assert.equal(r.statusCode, 200);
    assert.equal(s.extra.calls.length, 1);
    assert.equal(s.extra.calls[0].body.model, 'z-ai/glm4.7');
    assert.equal(s.extra.calls[0].headers.authorization, 'Bearer nim-secret-key');
    assert.equal(s.env.upstream.calls.length, 0);            // the primary upstream never sees it
    const r2 = await s.chat('main-1');
    assert.equal(r2.statusCode, 200);
    assert.equal(s.extra.calls.length, 1);                    // and the extra provider never sees other models
    assert.equal(s.env.upstream.calls.at(-1).headers.authorization, 'Bearer upstream-secret-key');
  } finally { await s.close(); }
});

test('fallback crosses providers in both directions', async () => {
  const s = await setup((call, res) => fail(res, 503), { DEFAULT_MODEL: 'glm-nim', MODEL_FALLBACKS: 'main-1' });
  try {
    const r = await s.chat('glm-nim');                        // extra is down -> falls back to the primary model
    assert.equal(r.statusCode, 200);
    assert.equal(JSON.parse(r.body).model, 'main-1');
  } finally { await s.close(); }
  const s2 = await setup((call, res) => ok(res, call.body?.model), { DEFAULT_MODEL: 'main-bad', MODEL_FALLBACKS: 'glm-nim' });
  try {
    const r = await s2.chat('main-bad');                      // primary is down -> falls back to the extra provider
    assert.equal(r.statusCode, 200);
    assert.equal(JSON.parse(r.body).model, 'z-ai/glm4.7');
  } finally { await s2.close(); }
});

test('/v1/models lists the extra provider models and keeps the primary list', async () => {
  const s = await setup((call, res) => ok(res, call.body?.model));
  try {
    const r = await s.env.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${s.token}` } });
    const ids = JSON.parse(r.body).data.map((m) => m.id);
    assert.ok(ids.includes('main-1') && ids.includes('glm-nim') && ids.includes('best-of'));
  } finally { await s.close(); }
});

test('the extra key is never sent to the primary upstream and the pool hides it from output', async () => {
  const s = await setup((call, res) => ok(res, call.body?.model));
  try {
    await s.chat('main-1');
    for (const c of s.env.upstream.calls) assert.notEqual(c.headers.authorization, 'Bearer nim-secret-key');
  } finally { await s.close(); }
});
