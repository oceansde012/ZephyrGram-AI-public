import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, issueToken } from './helpers.js';
import { hashToken } from '../src/tokens.js';

const json = (res, status, obj) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
};
const BIG = 'A'.repeat(3 * 1024 * 1024); // ~3 MB fake base64
const imgMsg = (text = 'what?', b64 = 'AAAA') => [{
  role: 'user',
  content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } }]
}];

async function setup(overrides = {}, bad = []) {
  const env = await makeEnv({
    DEFAULT_MODEL: 't1', MODEL_FALLBACKS: 't2', VISION_MODELS: 'v1, v2', RATE_LIMIT_PER_MIN: '100', ...overrides
  }, (call, res) => {
    if (call.url === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: 'v1', object: 'model' }] });
    if (bad.includes(call.body.model)) return json(res, 502, { error: { message: 'down' } });
    json(res, 200, { id: 'c', object: 'chat.completion', model: call.body.model, choices: [{ message: { role: 'assistant', content: 'a red circle' } }] });
  });
  const token = await issueToken(env);
  const chat = (payload) => env.app.inject({
    method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` }, payload
  });
  const models = () => env.upstream.calls.filter((c) => c.url === '/v1/chat/completions').map((c) => c.body.model);
  return { env, chat, models, token };
}

test('image request uses VISION_MODELS chain, content passes through unchanged', async () => {
  const { env, chat, models } = await setup();
  try {
    const messages = imgMsg();
    const r = await chat({ model: 'auto', messages });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'v1');
    assert.deepEqual(models(), ['v1']);
    assert.deepEqual(env.upstream.calls.at(-1).body.messages, messages);
  } finally { await env.close(); }
});

test('requested vision model goes first; non-vision requested model is replaced; auto-vision works', async () => {
  const { env, chat, models } = await setup();
  try {
    await chat({ model: 'v2', messages: imgMsg() });
    await chat({ model: 't1', messages: imgMsg() });
    await chat({ model: 'auto-vision', messages: imgMsg() });
    assert.deepEqual(models(), ['v2', 'v1', 'v1']);
  } finally { await env.close(); }
});

test('vision chain falls back between vision models only', async () => {
  const { env, chat, models } = await setup({}, ['v1']);
  try {
    const r = await chat({ model: 'v1', messages: imgMsg() });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'v2');
    assert.deepEqual(models(), ['v1', 'v2']);
  } finally { await env.close(); }
});

test('text-only requests keep the text chain; auto-vision text maps to default', async () => {
  const { env, chat, models } = await setup();
  try {
    await chat({ model: 'auto-vision', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    assert.deepEqual(models(), ['t1']);
  } finally { await env.close(); }
});

test('empty VISION_MODELS -> 400 vision_not_supported, nothing sent upstream', async () => {
  const { env, chat, models } = await setup({ VISION_MODELS: '' });
  try {
    const r = await chat({ messages: imgMsg() });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'vision_not_supported');
    assert.equal(models().length, 0);
  } finally { await env.close(); }
});

test('large (~3 MB) image body accepted on chat; budget counts text + 1500 per image, not base64', async () => {
  const { env, chat, token } = await setup();
  try {
    const r = await chat({ model: 'v1', messages: imgMsg('abcde', BIG) });
    assert.equal(r.statusCode, 200);
    const rec = await env.store.getTokenByHash(hashToken(token, env.config.tokenPepper));
    assert.equal(rec.dailyChars, 5 + 1500 + 'a red circle'.length);
  } finally { await env.close(); }
});

test('chat body limit is separate from MAX_BODY_BYTES; oversize chat body is 413', async () => {
  const { env, chat } = await setup({ MAX_CHAT_BODY_BYTES: '2000000', MAX_BODY_BYTES: '1000' });
  try {
    assert.equal(env.config.maxBodyBytes, 1000);
    const big = await chat({ model: 'v1', messages: imgMsg('x', BIG) });
    assert.equal(big.statusCode, 413);
    const ok = await chat({ model: 'v1', messages: imgMsg('x', 'A'.repeat(100000)) });
    assert.equal(ok.statusCode, 200);
  } finally { await env.close(); }
});

test('/v1/models lists auto-vision', async () => {
  const { env, token } = await setup();
  try {
    const r = await env.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${token}` } });
    assert.ok(r.json().data.some((m) => m.id === 'auto-vision'));
  } finally { await env.close(); }
});
