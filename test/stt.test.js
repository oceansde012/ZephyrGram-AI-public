import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, issueToken } from './helpers.js';
import { hashToken } from '../src/tokens.js';

const sttUpstream = (call, res) => {
  res.setHeader('content-type', 'application/json');
  if (call.rawStatus) { res.statusCode = call.rawStatus; }
  res.end(JSON.stringify({ text: 'hello world' }));
};

async function setup(overrides = {}, handler) {
  const seen = [];
  const env = await makeEnv({ RATE_LIMIT_PER_MIN: '100', ...overrides }, async (call, res) => {
    seen.push(call);
    if (handler) return handler(call, res);
    sttUpstream(call, res);
  });
  const token = await issueToken(env);
  const send = (parts, headers = {}) => {
    const fd = new FormData();
    for (const [k, v] of parts) fd.append(k, v.blob ? v.blob : v, v.name);
    return fd;
  };
  const post = async (fd, tok = token) => {
    const req = new Request('http://x/v1/audio/transcriptions', { method: 'POST', body: fd });
    const buf = Buffer.from(await req.arrayBuffer());
    return env.app.inject({
      method: 'POST', url: '/v1/audio/transcriptions',
      headers: { authorization: `Bearer ${tok}`, 'content-type': req.headers.get('content-type') }, payload: buf
    });
  };
  const audio = (n = 1000) => new Blob([Buffer.alloc(n, 1)], { type: 'audio/ogg' });
  return { env, token, post, audio, seen, send };
}

test('transcription proxies multipart to STT upstream with STT settings; returns {text}', async () => {
  const { env, post, audio, seen, token } = await setup({ STT_MODEL: 'whisper-large-v3' }, (call, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: 'привіт', extra: 1 }));
  });
  try {
    const fd = new FormData();
    fd.append('model', 'client-model');
    fd.append('language', 'uk');
    fd.append('file', audio(), 'v.ogg');
    const r = await post(fd);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { text: 'привіт' });
    const c = seen.at(-1);
    assert.equal(c.url, '/v1/audio/transcriptions');
    assert.equal(c.headers.authorization, 'Bearer upstream-secret-key');
    assert.match(c.headers['content-type'], /^multipart\/form-data/);
    const rec = await env.store.getTokenByHash(hashToken(token, env.config.tokenPepper));
    assert.equal(rec.dailyChars, 1000);
  } finally { await env.close(); }
});

test('requires auth; missing file -> 400; non-multipart -> 400', async () => {
  const { env, post, audio, token } = await setup();
  try {
    const noAuth = await env.app.inject({ method: 'POST', url: '/v1/audio/transcriptions' });
    assert.equal(noAuth.statusCode, 401);
    const fd = new FormData(); fd.append('language', 'uk');
    const r = await post(fd);
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'missing_file');
    const j = await env.app.inject({ method: 'POST', url: '/v1/audio/transcriptions', headers: { authorization: `Bearer ${token}` }, payload: { a: 1 } });
    assert.equal(j.statusCode, 400);
    assert.equal(j.json().error.code, 'invalid_content_type');
  } finally { await env.close(); }
});

test('file over MAX_AUDIO_BYTES -> 413', async () => {
  const { env, post, audio } = await setup({ MAX_AUDIO_BYTES: '2000' });
  try {
    const fd = new FormData(); fd.append('file', audio(5000), 'v.ogg');
    const r = await post(fd);
    assert.equal(r.statusCode, 413);
  } finally { await env.close(); }
});

test('upstream error relayed in API shape; bad upstream body -> 502', async () => {
  const bad = await setup({}, (call, res) => { res.statusCode = 429; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ error: { message: 'quota', type: 'x' } })); });
  try {
    const fd = new FormData(); fd.append('file', bad.audio(), 'v.ogg');
    const r = await bad.post(fd);
    assert.equal(r.statusCode, 429);
    assert.equal(r.json().error.message, 'quota');
  } finally { await bad.env.close(); }
  const odd = await setup({}, (call, res) => { res.setHeader('content-type', 'application/json'); res.end('{"nope":1}'); });
  try {
    const fd = new FormData(); fd.append('file', odd.audio(), 'v.ogg');
    const r = await odd.post(fd);
    assert.equal(r.statusCode, 502);
    assert.equal(r.json().error.code, 'bad_upstream_response');
  } finally { await odd.env.close(); }
});

test('no key -> 503 stt_not_configured', async () => {
  const { env, post, audio } = await setup({ STT_API_KEY: '' });
  try {
    env.config.sttApiKey = '';
    const fd = new FormData(); fd.append('file', audio(), 'v.ogg');
    const r = await post(fd);
    assert.equal(r.statusCode, 503);
    assert.equal(r.json().error.code, 'stt_not_configured');
  } finally { await env.close(); }
});
