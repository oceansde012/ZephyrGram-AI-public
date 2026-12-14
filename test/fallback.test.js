import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, issueToken } from './helpers.js';

const json = (res, status, obj) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
};
const sseChunks = ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'];

/** behaviours: model -> 'ok' | number (status) | 'hang' | 'empty-stream' */
async function setup(behaviours, overrides = {}) {
  const env = await makeEnv({
    DEFAULT_MODEL: 'm1',
    MODEL_FALLBACKS: 'm2, m3,m1',
    UPSTREAM_ATTEMPT_TIMEOUT_MS: '300',
    UPSTREAM_TIMEOUT_MS: '3000',
    RATE_LIMIT_PER_MIN: '100',
    ...overrides
  }, (call, res) => {
    if (call.url === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: 'x', object: 'model' }] });
    const model = call.body.model;
    const b = behaviours[model] ?? 'ok';
    if (b === 'hang') return; // never answers
    if (typeof b === 'number') return json(res, b, { error: { message: `fail ${model}`, type: 'x' } });
    if (b === 'empty-stream') { res.setHeader('content-type', 'text/event-stream'); return res.end(); }
    if (call.body.stream) {
      res.setHeader('content-type', 'text/event-stream');
      sseChunks.forEach((c) => res.write(c));
      return res.end();
    }
    json(res, 200, { id: 'c', object: 'chat.completion', model, choices: [{ message: { role: 'assistant', content: 'hi' } }] });
  });
  const token = await issueToken(env);
  const chat = (payload) => env.app.inject({
    method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` },
    payload: { messages: [{ role: 'user', content: 'yo' }], ...payload }
  });
  const models = () => env.upstream.calls.filter((c) => c.url === '/v1/chat/completions').map((c) => c.body.model);
  return { env, chat, models };
}

test('config: fallbacks parsed, trimmed, deduped; defaults', async () => {
  const { env } = await setup({});
  try {
    assert.deepEqual(env.config.modelFallbacks, ['m2', 'm3', 'm1']);
    assert.equal(env.config.upstreamAttemptTimeoutMs, 300);
  } finally { await env.close(); }
});

test('502 on first model falls back to second; header and model field reflect the used model', async () => {
  const { env, chat, models } = await setup({ m1: 502 });
  try {
    const r = await chat({});
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.equal(r.json().model, 'm2');
    assert.deepEqual(models(), ['m1', 'm2']);
  } finally { await env.close(); }
});

test('requested model first, then fallbacks (deduped)', async () => {
  const { env, chat, models } = await setup({ custom: 503 });
  try {
    const r = await chat({ model: 'custom' });
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.deepEqual(models(), ['custom', 'm2']);
  } finally { await env.close(); }
});

test('model "auto" and empty model start from DEFAULT_MODEL', async () => {
  const { env, chat, models } = await setup({});
  try {
    assert.equal((await chat({ model: 'auto' })).headers['x-zephyr-model'], 'm1');
    assert.equal((await chat({ model: '' })).headers['x-zephyr-model'], 'm1');
    assert.deepEqual(models(), ['m1', 'm1']);
  } finally { await env.close(); }
});

test('hanging model times out per attempt and falls back quickly', async () => {
  const { env, chat, models } = await setup({ m1: 'hang' });
  try {
    const t0 = Date.now();
    const r = await chat({});
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(models(), ['m1', 'm2']);
  } finally { await env.close(); }
});

test('404 (model not found) falls back', async () => {
  const { env, chat } = await setup({ m1: 404 });
  try {
    assert.equal((await chat({})).headers['x-zephyr-model'], 'm2');
  } finally { await env.close(); }
});

test('400/401/403 are not retried and are relayed', async () => {
  for (const status of [400, 401, 403]) {
    const { env, chat, models } = await setup({ m1: status });
    try {
      const r = await chat({});
      assert.equal(r.statusCode, status);
      assert.equal(r.json().error.message, 'fail m1');
      assert.deepEqual(models(), ['m1']);
    } finally { await env.close(); }
  }
});

test('all models fail -> last error is returned', async () => {
  const { env, chat, models } = await setup({ m1: 502, m2: 429, m3: 503 });
  try {
    const r = await chat({});
    assert.equal(r.statusCode, 503);
    assert.equal(r.json().error.message, 'fail m3');
    assert.deepEqual(models(), ['m1', 'm2', 'm3']);
  } finally { await env.close(); }
});

test('all models time out -> 500 upstream_timeout (not retried by the app)', async () => {
  const { env, chat } = await setup({ m1: 'hang', m2: 'hang', m3: 'hang' }, { UPSTREAM_ATTEMPT_TIMEOUT_MS: '100', UPSTREAM_TIMEOUT_MS: '1000' });
  try {
    const r = await chat({});
    assert.equal(r.statusCode, 500);
    assert.equal(r.json().error.code, 'upstream_timeout');
  } finally { await env.close(); }
});

test('streaming: falls back before the first chunk', async () => {
  const { env, chat, models } = await setup({ m1: 502, m2: 'hang' });
  try {
    const r = await chat({ stream: true });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'm3');
    assert.equal(r.body, sseChunks.join(''));
    assert.deepEqual(models(), ['m1', 'm2', 'm3']);
  } finally { await env.close(); }
});

test('streaming: empty stream counts as failure and falls back', async () => {
  const { env, chat } = await setup({ m1: 'empty-stream' });
  try {
    const r = await chat({ stream: true });
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.equal(r.body, sseChunks.join(''));
  } finally { await env.close(); }
});

test('cooldown: failed model is skipped first on later requests, then retried after it expires', async () => {
  const { env, chat, models } = await setup({ m1: 502 }, { MODEL_COOLDOWN_MS: '400' });
  try {
    await chat({});
    assert.deepEqual(models(), ['m1', 'm2']);
    const r = await chat({});
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.deepEqual(models(), ['m1', 'm2', 'm2']); // m1 not retried during cooldown
    await new Promise((res) => setTimeout(res, 500));
    await chat({});
    assert.deepEqual(models().slice(3), ['m1', 'm2']); // cooldown over -> m1 tried first again
  } finally { await env.close(); }
});

test('cooled-down model is still used as last resort', async () => {
  const { env, chat, models } = await setup({ m1: 502, m2: 502, m3: 502 });
  try {
    await chat({});
    const r = await chat({});
    assert.equal(r.statusCode, 502);
    assert.equal(models().length, 6);
  } finally { await env.close(); }
});

test('GET /v1/models lists virtual auto and best-of entries', async () => {
  const { env } = await setup({});
  try {
    const token = await issueToken(env, '3000');
    const r = await env.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(r.json().data.map((m) => m.id), ['auto', 'auto-vision', 'best-of', 'x']);
  } finally { await env.close(); }
});
