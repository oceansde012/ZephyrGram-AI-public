import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeEnv, issueToken, adminHeaders } from './helpers.js';
import { loadConfig, parseUpstreamKeys } from '../src/config.js';
import { KeyPool, classifyHttp, parseRetryHint } from '../src/upstream/pool.js';

const K1 = 'sk-primary-AAAA1111aaaa2222';
const K2 = 'sk-reserve-BBBB3333bbbb4444';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (res, status, obj, headers = {}) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
};
const bearer = (call) => String(call.headers.authorization || '').replace(/^Bearer\s+/i, '');

async function setup(handler, overrides = {}) {
  const env = await makeEnv({
    UPSTREAM_API_KEY: '', UPSTREAM_API_KEYS: `main=${K1},reserve=${K2}`,
    DEFAULT_MODEL: 'm1', MODEL_FALLBACKS: 'm2,m3',
    UPSTREAM_ATTEMPT_TIMEOUT_MS: '300', UPSTREAM_TIMEOUT_MS: '3000', RATE_LIMIT_PER_MIN: '100',
    ...overrides
  }, (call, res) => {
    const name = { [K1]: 'main', [K2]: 'reserve' }[bearer(call)] || bearer(call);
    const b = handler(name, call, res);
    if (b === 'hang' || b === undefined) return;
    if (typeof b === 'number') return json(res, b, { error: { message: `fail ${name}` } });
    if (b && typeof b === 'object') return json(res, b.status, b.body, b.headers);
    json(res, 200, { id: 'c', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'hi' } }] });
  });
  const token = await issueToken(env);
  const chat = (payload = {}) => env.app.inject({
    method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` },
    payload: { messages: [{ role: 'user', content: 'yo' }], ...payload }
  });
  const seq = () => env.upstream.calls.filter((c) => c.url === '/v1/chat/completions')
    .map((c) => `${{ [K1]: 'main', [K2]: 'reserve' }[bearer(c)] || 'key1'}:${c.body.model}`);
  const keys = async () => (await env.app.inject({ url: '/admin/upstream', headers: adminHeaders() })).json().data;
  return { env, chat, seq, keys, token };
}

// ---------------- classification on realistic provider bodies ----------------

test('classification: real quota vs ordinary rate limits (OpenAI, DeepSeek, OpenRouter, Gemini, Azure, new-api)', () => {
  const c = (status, body, ra = null) => classifyHttp(status, typeof body === 'string' ? body : JSON.stringify(body), ra);
  // genuine "no money / quota left" -> quota (long cooldown)
  assert.equal(c(429, { error: { message: 'You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.', type: 'insufficient_quota', code: 'insufficient_quota' } }).cls, 'quota');
  assert.equal(c(402, { error: { message: 'Insufficient Balance', type: 'unknown_error' } }).cls, 'quota'); // DeepSeek
  assert.equal(c(402, { error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 1200.', code: 402 } }).cls, 'quota'); // OpenRouter
  assert.equal(c(400, { error: { message: 'Your credit balance is too low to access the API.' } }).cls, 'quota');
  assert.equal(c(403, { error: { message: 'user quota is not enough' } }).cls, 'quota'); // one-api/new-api
  assert.equal(c(429, { error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429 } }).cls, 'quota');
  // ordinary per-minute limits -> rate_limit (short cooldown / Retry-After), even when they mention quota/billing/credits
  const openaiTpm = { error: { message: 'Rate limit reached for gpt-4o-mini in organization org-abc on tokens per min (TPM): Limit 200000, Used 199000, Requested 1500. Please try again in 450ms. Visit https://platform.openai.com/account/rate-limits to learn more.', type: 'tokens', code: 'rate_limit_exceeded' } };
  assert.equal(c(429, openaiTpm).cls, 'rate_limit');
  assert.equal(c(429, openaiTpm).retryAfterMs, 1000); // hint parsed, floored at 1 s
  assert.equal(c(429, { error: { message: 'Rate Limit Reached' } }).cls, 'rate_limit'); // DeepSeek
  assert.equal(c(429, { error: { message: 'Rate limit exceeded: free-models-per-min. ', code: 429 } }).cls, 'rate_limit'); // OpenRouter
  assert.equal(c(429, { error: { message: 'Requests to the ChatCompletions_Create Operation under Azure OpenAI API version 2024-02-01 have exceeded call rate limit of your current OpenAI S0 pricing tier. Please retry after 6 seconds. Please go here: https://aka.ms/oai/quotaincrease if you would like to further increase the default rate limit.' } }).cls, 'rate_limit');
  const gemini = [{ error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15', status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '34s' }] } }];
  assert.equal(c(429, gemini).cls, 'rate_limit');
  assert.equal(c(429, gemini).retryAfterMs, 34000);
  assert.equal(c(429, 'billing service temporarily slow, credit check pending').cls, 'rate_limit'); // weak words alone are not quota
  assert.equal(c(429, 'slow down', '7').retryAfterMs, 7000);
  // 403
  assert.equal(c(403, { error: { message: 'Your chosen model requires moderation and your input was flagged for "violence"', code: 403 } }).scope, 'client');
  assert.equal(c(403, { error: { message: 'Project `proj_x` does not have access to model `gpt-4o`', code: 'model_not_found' } }).scope, 'key_model');
  assert.equal(c(403, { error: { message: 'Invalid API key' } }).cls, 'auth');
  assert.equal(c(401, { error: { message: 'Authentication Fails (no such user)' } }).cls, 'auth');
  // 404
  assert.equal(c(404, { error: { message: 'The model `gpt-5` does not exist or you do not have access to it.', code: 'model_not_found' } }).scope, 'key_model');
  assert.equal(c(404, { error: { message: 'Model Not Exist' } }).scope, 'model');
  // misc
  assert.equal(c(400, { error: { message: "This model's maximum context length is 128000 tokens" } }).scope, 'client');
  assert.equal(c(503, 'upstream overloaded').cls, 'server');
  assert.equal(parseRetryHint('Please try again in 6m0s.'), 360000);
  assert.equal(parseRetryHint('retry after 2 seconds'), 2000);
  assert.equal(parseRetryHint('nothing'), null);
});

test('cooldowns: rate limit is short, quota ignores a tiny Retry-After, a hung key is remembered longer', () => {
  let t = 1_000_000;
  const pool = new KeyPool([{ label: 'a', key: 'key-aaaaaaaa' }, { label: 'b', key: 'key-bbbbbbbb' }, { label: 'c', key: 'key-cccccccc' }], { now: () => t });
  const [a, b, c] = pool.entries;
  pool.recordFailure(a, 'rate_limit');
  assert.equal(a.cooldownUntil - t, 30000);
  pool.recordFailure(b, 'quota', { retryAfterMs: 1000 });
  assert.equal(b.cooldownUntil - t, 600000);
  pool.recordFailure(c, 'timeout');
  assert.equal(c.cooldownUntil - t, 120000);
  for (let i = 0; i < 10; i++) pool.recordFailure(c, 'timeout');
  assert.equal(c.cooldownUntil - t, 15 * 60000); // capped
});

// ---------------- 403 "no access to this model" ----------------

test('403 no-access on key 1: key 2 serves the same model; key 1 is NOT cooled and still serves other models', async () => {
  const { env, chat, seq, keys } = await setup((name, call) => (name === 'main' && call.body.model === 'm1'
    ? { status: 403, body: { error: { message: 'Project does not have access to model m1' } } } : 'ok'));
  try {
    let r = await chat();
    assert.equal(r.statusCode, 200);
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
    const k = await keys();
    assert.equal(k[0].state, 'ok'); // no 6 h auth cooldown
    r = await chat();
    assert.equal(seq().at(-1), 'reserve:m1'); // pair remembered: no wasted attempt
    assert.equal(seq().length, 3);
    r = await chat({ model: 'm2' });
    assert.equal(seq().at(-1), 'main:m2'); // key 1 is still primary for other models
  } finally { await env.close(); }
});

test('403 moderation: relayed, no other key or model tried, nothing cooled', async () => {
  const { env, chat, seq, keys } = await setup(() => ({ status: 403, body: { error: { message: 'Your input was flagged by moderation', code: 403 } } }));
  try {
    const r = await chat();
    assert.equal(r.statusCode, 403);
    assert.deepEqual(seq(), ['main:m1']);
    assert.ok((await keys()).every((k) => k.state === 'ok'));
  } finally { await env.close(); }
});

test('403 on every key: relayed without downgrading the model (as with one key before)', async () => {
  const { env, chat, seq } = await setup(() => 403);
  try {
    const r = await chat();
    assert.equal(r.statusCode, 403);
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
  } finally { await env.close(); }
});

// ---------------- hung key and the overall budget ----------------

test('hung key + 3 models: the hung key gets one attempt per request, the healthy key answers; next request skips it', async () => {
  const { env, chat, seq } = await setup((name, call) => {
    if (name === 'main') return 'hang';
    return call.body.model === 'm1' ? 503 : 'ok';
  }, { UPSTREAM_ATTEMPT_TIMEOUT_MS: '300', UPSTREAM_TIMEOUT_MS: '900' });
  try {
    const t0 = Date.now();
    const r = await chat();
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    // Before the fix main got a 2nd 300 ms budget on m2 and the 900 ms budget ran out before reserve:m2.
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1', 'reserve:m2']);
    assert.ok(Date.now() - t0 < 800);
    const t1 = Date.now();
    await chat({ model: 'm2' });
    assert.equal(seq().at(-1), 'reserve:m2');
    assert.ok(Date.now() - t1 < 250); // straight to the healthy key
  } finally { await env.close(); }
});

// ---------------- backward compatibility ----------------

test('only UPSTREAM_API_KEY, no DATABASE_URL: behaviour identical to the single-key proxy', async () => {
  let mode = 'ok';
  const { env, chat, seq, keys } = await setup((name, call) => {
    if (mode === 'ok') return 'ok';
    if (mode === '429m1') return call.body.model === 'm1' ? 429 : 'ok';
    if (mode === 'hangm1') return call.body.model === 'm1' ? 'hang' : 'ok';
    return mode;
  }, { UPSTREAM_API_KEYS: '', UPSTREAM_API_KEY: 'only-key-123456', DATABASE_URL: '', MODEL_COOLDOWN_MS: '1' });
  try {
    assert.equal(env.config.databaseUrl, '');
    assert.equal(env.config.upstreamApiKey, 'only-key-123456');
    assert.equal((await chat()).statusCode, 200);
    for (const s of [400, 401, 403, 422]) { // relayed, nothing else tried
      mode = s; const n = seq().length;
      const r = await chat();
      assert.equal(r.statusCode, s);
      assert.deepEqual(seq().slice(n), ['key1:m1']);
    }
    mode = '429m1'; let n = seq().length;
    let r = await chat();
    assert.equal(r.headers['x-zephyr-model'], 'm2'); // model fallback with the same (cooled) key, as before
    assert.deepEqual(seq().slice(n), ['key1:m1', 'key1:m2']);
    mode = 'hangm1'; n = seq().length;
    await sleep(5);
    r = await chat();
    assert.equal(r.statusCode, 200);
    assert.deepEqual(seq().slice(n), ['key1:m1', 'key1:m2']); // the only key is never excluded
    mode = 404; n = seq().length;
    r = await chat();
    assert.deepEqual(seq().slice(n), ['key1:m1', 'key1:m2', 'key1:m3']);
    assert.equal((await keys()).length, 1);
  } finally { await env.close(); }
});

// ---------------- config: numbered variables ----------------

test('config: UPSTREAM_API_KEYS_2.._9 / UPSTREAM_API_KEY_2.._9 are appended with stable labels', () => {
  const cfg = loadConfig({
    UPSTREAM_API_KEY: 'k-main-1111', UPSTREAM_API_KEYS: 'extra=k-extra-2222',
    UPSTREAM_API_KEYS_2: ' k-two-3333 ', UPSTREAM_API_KEY_3: 'third=k-three-4444', UPSTREAM_API_KEYS_5: 'k-main-1111',
    UPSTREAM_API_KEYS_9: 'k-nine-5555\n'
  });
  assert.deepEqual(cfg.upstreamKeys, [
    { label: 'key1', key: 'k-main-1111' }, { label: 'extra', key: 'k-extra-2222' },
    { label: 'key2', key: 'k-two-3333' }, { label: 'third', key: 'k-three-4444' }, { label: 'key9', key: 'k-nine-5555' }
  ]);
  // the owner's case: primary + UPSTREAM_API_KEYS_2 only
  assert.deepEqual(loadConfig({ UPSTREAM_API_KEY: 'a-key-0001', UPSTREAM_API_KEYS_2: 'b-key-0002' }).upstreamKeys.map((k) => k.label), ['key1', 'key2']);
  assert.deepEqual(loadConfig({ UPSTREAM_API_KEYS_2: 'reserve=b-key-0002' }).upstreamKeys, [{ label: 'reserve', key: 'b-key-0002' }]);
  // label collision is made unique; base64 padding is not a label separator
  assert.deepEqual(parseUpstreamKeys('first-key-w', 'plain-key-x', [[2, 'other-key-y']]).map((k) => k.label), ['key1', 'key2', 'key2-2']);
  assert.deepEqual(parseUpstreamKeys('', 'QUJDREVGR0g==', []), [{ label: 'key1', key: 'QUJDREVGR0g==' }]);
});

// ---------------- streaming: client abort ----------------

test('streaming: a client that disconnects mid-stream cancels the upstream request and the handler finishes', async () => {
  let upstreamClosed = false;
  const { env, token } = await setup((name, call, res) => {
    res.setHeader('content-type', 'text/event-stream');
    const iv = setInterval(() => res.write(`data: {"choices":[{"delta":{"content":"${'x'.repeat(2000)}"}}]}\n\n`), 5);
    res.on('close', () => { clearInterval(iv); upstreamClosed = true; });
  });
  try {
    await env.app.listen({ port: 0, host: '127.0.0.1' });
    const port = env.app.server.address().port;
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
        res.pause(); // stop reading: server hits backpressure, then we disconnect
        setTimeout(() => { req.destroy(); resolve(); }, 150);
      });
      req.on('error', () => {});
      req.end(JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'x' }] }));
      setTimeout(() => reject(new Error('no response')), 3000);
    });
    for (let i = 0; i < 50 && !upstreamClosed; i++) await sleep(20);
    assert.ok(upstreamClosed, 'upstream request was not cancelled');
  } finally { await env.close(); }
});

// ---------------- persistence details ----------------

test('flush: increments that happen while a DB write is in flight are not lost', async () => {
  let release;
  const db = {
    upserts: [], gate: null,
    async init() {}, async load() { return []; }, async prune() {}, async insertEvents() {}, async close() {},
    async upsert(rows) { if (this.gate) await this.gate; this.upserts.push(...rows); }
  };
  const pool = new KeyPool([{ label: 'a', key: 'key-aaaaaaaa' }], { syncMs: 1_000_000 });
  pool.attachDb(db);
  await sleep(20);
  const e = pool.entries[0];
  db.gate = new Promise((r) => { release = r; });
  pool.recordSuccess(e);
  const inflight = pool.flush();
  await sleep(5);
  pool.recordSuccess(e); pool.recordSuccess(e); // during the write
  release(); db.gate = null;
  await inflight;
  await pool.flush();
  const sent = db.upserts.reduce((n, r) => n + r.delta.success, 0);
  assert.equal(sent, 3);
  await pool.close();
});

test('idle service stops querying the DB (Neon can autosuspend); activity resumes the sync', async () => {
  let loads = 0;
  const db = { async init() {}, async load() { loads++; return []; }, async upsert() {}, async insertEvents() {}, async prune() {}, async close() {} };
  const pool = new KeyPool([{ label: 'a', key: 'key-aaaaaaaa' }], { syncMs: 20 });
  pool.attachDb(db);
  await sleep(300); // never active: only the bootstrap load
  assert.equal(loads, 1);
  pool.recordSuccess(pool.entries[0]);
  await sleep(120);
  assert.ok(loads >= 3, `loads=${loads}`);
  await sleep(150); // > 4 x syncMs idle
  const n = loads;
  await sleep(200);
  assert.equal(loads, n);
  await pool.close();
});

test('denied (key, model) pairs are bounded even with arbitrary client model names', () => {
  const pool = new KeyPool([{ label: 'a', key: 'key-aaaaaaaa' }]);
  for (let i = 0; i < 1500; i++) pool.recordModelDenied(pool.entries[0], `m${i}`, 'forbidden');
  assert.ok(pool.denied.size <= 1000);
  assert.ok(pool.deniedUntil(pool.entries[0], 'm1499') > 0);
});
