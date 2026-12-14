import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, issueToken } from './helpers.js';

const sse = [
  'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
  'data: [DONE]\n\n'
];
const env = await makeEnv({ RATE_LIMIT_PER_MIN: '8' }, (call, res) => {
  if (call.url === '/v1/models') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1', object: 'model' }] }));
  }
  if (call.body?.model === 'boom') {
    res.statusCode = 429;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ error: { message: 'upstream quota', type: 'x' } }));
  }
  if (call.body?.stream) {
    res.setHeader('content-type', 'text/event-stream');
    sse.forEach((c) => res.write(c));
    return res.end();
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: call.body.model, choices: [{ message: { role: 'assistant', content: 'hi' } }] }));
});
after(() => env.close());
const token = await issueToken(env);
const auth = { authorization: `Bearer ${token}` };
const chat = (payload) => env.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: auth, payload });
const upstreamChats = () => env.upstream.calls.filter((c) => c.url === '/v1/chat/completions');

test('non-stream proxy: injects default model and upstream key', async () => {
  const r = await chat({ messages: [{ role: 'user', content: 'yo' }] });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().choices[0].message.content, 'hi');
  const up = upstreamChats().pop();
  assert.equal(up.body.model, 'test-model');
  assert.equal(up.headers.authorization, 'Bearer upstream-secret-key');
});

test('client model is preserved', async () => {
  const r = await chat({ model: 'custom', messages: [{ role: 'user', content: 'yo' }] });
  assert.equal(r.json().model, 'custom');
});

test('streaming proxies SSE', async () => {
  const r = await chat({ stream: true, messages: [{ role: 'user', content: 'yo' }] });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /text\/event-stream/);
  assert.equal(r.body, sse.join(''));
});

test('validation and upstream errors', async () => {
  assert.equal((await chat({ messages: [] })).statusCode, 400);
  assert.equal((await chat({})).statusCode, 400);
  const r = await chat({ model: 'boom', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().error.message, 'upstream quota');
});

test('GET /v1/models proxies upstream', async () => {
  const r = await env.app.inject({ url: '/v1/models', headers: auth });
  assert.deepEqual(r.json().data.map((m) => m.id), ['auto', 'auto-vision', 'best-of', 'm1']);
});

test('request size limit', async () => {
  const small = await makeEnv({ MAX_CHAT_BODY_BYTES: '200' });
  try {
    const t = await issueToken(small, '2001'); // own user: with a shared Postgres, re-approving 2000 would revoke the file-level token
    const r = await small.app.inject({
      method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${t}` },
      payload: { messages: [{ role: 'user', content: 'x'.repeat(1000) }] }
    });
    assert.equal(r.statusCode, 413);
  } finally { await small.close(); }
});

test('CORS is off by default', async () => {
  const r = await env.app.inject({ url: '/healthz', headers: { origin: 'https://evil.example' } });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
});

test('rate limit per token returns 429 with retry-after', async () => {
  let last;
  for (let i = 0; i < 10; i++) last = await chat({ messages: [{ role: 'user', content: 'x' }] });
  assert.equal(last.statusCode, 429);
  assert.ok(last.headers['retry-after']);
});
