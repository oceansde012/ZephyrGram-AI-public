import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { makeEnv, issueToken, adminHeaders } from './helpers.js';
import { parseUpstreamKeys } from '../src/config.js';
import { KeyPool, classifyHttp, keyFingerprint, parseRetryAfter } from '../src/upstream/pool.js';

const K1 = 'sk-primary-AAAA1111aaaa2222';
const K2 = 'sk-reserve-BBBB3333bbbb4444';
const KEYS = `main=${K1},\nreserve=${K2}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (res, status, obj, headers = {}) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
};
const sseChunks = ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'];
const bearer = (call) => String(call.headers.authorization || '').replace(/^Bearer\s+/i, '');

/** behaviours: { [keyName]: 'ok' | status | 'hang' | 'empty-stream' | {status, body, headers} | fn(call,res) } */
async function setup(behaviours, overrides = {}, appOpts = {}) {
  const byKey = { [K1]: 'main', [K2]: 'reserve' };
  const env = await makeEnv({
    UPSTREAM_API_KEY: '', UPSTREAM_API_KEYS: KEYS,
    DEFAULT_MODEL: 'm1', MODEL_FALLBACKS: 'm2',
    UPSTREAM_ATTEMPT_TIMEOUT_MS: '300', UPSTREAM_TIMEOUT_MS: '3000', RATE_LIMIT_PER_MIN: '100',
    ...overrides
  }, (call, res) => {
    if (call.url === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: 'x', object: 'model' }] });
    const name = byKey[bearer(call)];
    const b = typeof behaviours === 'function' ? behaviours(name, call) : (behaviours[name] ?? 'ok');
    if (typeof b === 'function') return b(call, res);
    if (b === 'hang') return;
    if (typeof b === 'number') return json(res, b, { error: { message: `fail ${name}`, type: 'x' } });
    if (b && typeof b === 'object') return json(res, b.status, b.body ?? { error: { message: `fail ${name}` } }, b.headers);
    if (b === 'empty-stream') { res.setHeader('content-type', 'text/event-stream'); return res.end(); }
    if (call.body?.stream) {
      res.setHeader('content-type', 'text/event-stream');
      sseChunks.forEach((c) => res.write(c));
      return res.end();
    }
    json(res, 200, { id: 'c', object: 'chat.completion', model: call.body?.model, choices: [{ message: { role: 'assistant', content: 'hi' } }] });
  }, appOpts);
  const token = await issueToken(env);
  const chat = (payload = {}) => env.app.inject({
    method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` },
    payload: { messages: [{ role: 'user', content: 'yo' }], ...payload }
  });
  /** "label:model" per upstream chat call, in order. */
  const seq = () => env.upstream.calls.filter((c) => c.url === '/v1/chat/completions')
    .map((c) => `${byKey[bearer(c)] || '?'}:${c.body.model}`);
  const admin = (method, url) => env.app.inject({ method, url, headers: adminHeaders() });
  return { env, chat, seq, admin, token };
}

// ---------------- config / units ----------------

test('config: UPSTREAM_API_KEYS parsing (labels, plain keys, newlines, dedupe) and single-key compatibility', () => {
  assert.deepEqual(parseUpstreamKeys('solo-key', ''), [{ label: 'key1', key: 'solo-key' }]);
  assert.deepEqual(parseUpstreamKeys('', 'a=k1, k2\nlabel2=k3=with=equals\r\n,,'), [
    { label: 'a', key: 'k1' }, { label: 'key2', key: 'k2' }, { label: 'label2', key: 'k3=with=equals' }
  ]);
  // legacy key first; duplicates dropped; duplicate labels made unique
  const r = parseUpstreamKeys('legacy', 'x=legacy,x=other,x=third');
  assert.deepEqual(r.map((k) => k.key), ['legacy', 'other', 'third']);
  assert.equal(new Set(r.map((k) => k.label)).size, 3);
  assert.deepEqual(parseUpstreamKeys('', ''), []);
});

test('classifyHttp / parseRetryAfter / fingerprint', () => {
  assert.equal(classifyHttp(402, '').cls, 'quota');
  assert.equal(classifyHttp(429, '{"error":{"code":"insufficient_quota"}}').cls, 'quota');
  assert.equal(classifyHttp(429, 'slow down').cls, 'rate_limit');
  assert.equal(classifyHttp(401, '').cls, 'auth');
  assert.equal(classifyHttp(403, '').cls, 'forbidden');
  assert.equal(classifyHttp(403, '').scope, 'key_model');
  assert.equal(classifyHttp(403, 'billing hard limit reached').cls, 'quota');
  assert.equal(classifyHttp(503, '').cls, 'server');
  assert.equal(classifyHttp(404, '').scope, 'model');
  for (const s of [400, 413, 422]) assert.equal(classifyHttp(s, 'bad field').scope, 'client');
  assert.equal(parseRetryAfter('7'), 7000);
  assert.equal(parseRetryAfter(null), null);
  const d = new Date(Date.now() + 30000).toUTCString();
  assert.ok(Math.abs(parseRetryAfter(d) - 30000) < 2500);
  const fp = keyFingerprint(K1, 'pepper');
  assert.match(fp, /^[0-9a-f]{12}$/);
  assert.equal(fp, keyFingerprint(K1, 'pepper'));
  assert.notEqual(fp, keyFingerprint(K1, 'other-pepper'));
  assert.notEqual(fp, keyFingerprint(K2, 'pepper'));
});

test('cooldown grows with repeated failures; Retry-After wins; cooled keys are ordered by earliest recovery', () => {
  let t = 1_000_000;
  const pool = new KeyPool([{ label: 'a', key: 'key-aaaaaaaa' }, { label: 'b', key: 'key-bbbbbbbb' }], {
    quotaCooldownMs: 1000, transientCooldownMs: 100, now: () => t
  });
  const [a, b] = pool.entries;
  pool.recordFailure(a, 'quota');
  assert.equal(a.cooldownUntil - t, 1000);
  pool.recordFailure(a, 'quota');
  assert.equal(a.cooldownUntil - t, 2000);
  pool.recordFailure(b, 'server', { retryAfterMs: 5000 });
  assert.equal(b.cooldownUntil - t, 5000);
  assert.deepEqual(pool.order().map((e) => e.label), ['a', 'b']); // both cooled: a recovers first
  t += 2500;
  assert.deepEqual(pool.order().map((e) => e.label), ['a', 'b']); // a ok again (primary first)
  pool.recordSuccess(a);
  assert.equal(a.consecutiveFailures, 0);
  pool.setDisabled('a', true);
  assert.deepEqual(pool.order().map((e) => e.label), ['b']);
});

// ---------------- failover behaviour ----------------

test('single UPSTREAM_API_KEY still works unchanged', async () => {
  const { env, chat, token } = await setup({}, { UPSTREAM_API_KEYS: '', UPSTREAM_API_KEY: 'only-key-123456' });
  try {
    assert.deepEqual(env.config.upstreamKeys.map((k) => k.label), ['key1']);
    const r = await chat();
    assert.equal(r.statusCode, 200);
    assert.equal(bearer(env.upstream.calls.at(-1)), 'only-key-123456');
    assert.ok(token);
  } finally { await env.close(); }
});

test('quota on key 1 -> key 2 is used for the SAME model; later requests skip the cooled key', async () => {
  const { env, chat, seq } = await setup({
    main: { status: 429, body: { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } } }
  });
  try {
    const r = await chat();
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'm1');
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
    await chat();
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1', 'reserve:m1']); // main is cooling, not retried first
  } finally { await env.close(); }
});

test('402, 401 and 503 on key 1 all fail over to key 2 before any model downgrade', async () => {
  for (const status of [402, 401, 403, 503, 429]) {
    const { env, chat, seq } = await setup({ main: status });
    try {
      const r = await chat();
      assert.equal(r.statusCode, 200, `status ${status}`);
      assert.equal(r.headers['x-zephyr-model'], 'm1');
      assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
    } finally { await env.close(); }
  }
});

test('hang on key 1 -> key 2 within the overall budget', async () => {
  const { env, chat, seq } = await setup({ main: 'hang' });
  try {
    const t0 = Date.now();
    const r = await chat();
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-zephyr-model'], 'm1');
    assert.ok(Date.now() - t0 < 1500);
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
    assert.equal((await env.app.inject({ method: 'GET', url: '/admin/upstream', headers: adminHeaders() })).json().data[0].last_error_class, 'timeout');
  } finally { await env.close(); }
});

test('key 1 recovers after its cooldown and becomes primary again', async () => {
  let mainDown = true;
  const { env, chat, seq } = await setup((name) => (name === 'main' && mainDown ? 402 : 'ok'), { UPSTREAM_KEY_QUOTA_COOLDOWN_MS: '300' });
  try {
    await chat();
    assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
    mainDown = false;
    await chat();
    assert.equal(seq().at(-1), 'reserve:m1'); // still cooling
    await sleep(350);
    await chat();
    assert.equal(seq().at(-1), 'main:m1'); // recovered
    const view = (await env.app.inject({ url: '/admin/upstream', headers: adminHeaders() })).json().data[0];
    assert.equal(view.state, 'ok');
    assert.equal(view.consecutive_failures, 0);
  } finally { await env.close(); }
});

test('Retry-After sets the cooldown', async () => {
  const { env, chat, admin } = await setup({ main: { status: 429, headers: { 'retry-after': '120' } } });
  try {
    await chat();
    const v = (await admin('GET', '/admin/upstream')).json().data[0];
    assert.equal(v.state, 'cooldown');
    assert.ok(v.cooldown_remaining_ms > 100_000 && v.cooldown_remaining_ms <= 120_000);
    assert.equal(v.last_error_class, 'rate_limit');
  } finally { await env.close(); }
});

test('400/422 do not burn other keys or models and are relayed', async () => {
  for (const status of [400, 422]) {
    const { env, chat, seq, admin } = await setup({ main: status });
    try {
      const r = await chat();
      assert.equal(r.statusCode, status);
      assert.equal(r.json().error.message, 'fail main');
      assert.deepEqual(seq(), ['main:m1']);
      const v = (await admin('GET', '/admin/upstream')).json().data;
      assert.equal(v[0].state, 'ok');
      assert.equal(v[0].counters.today.fail, 0);
    } finally { await env.close(); }
  }
});

test('model 404 downgrades the model without cooling the key', async () => {
  const { env, chat, seq, admin } = await setup((name, call) => (call.body.model === 'm1' ? 404 : 'ok'));
  try {
    const r = await chat();
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.deepEqual(seq(), ['main:m1', 'main:m2']);
    assert.equal((await admin('GET', '/admin/upstream')).json().data[0].state, 'ok');
  } finally { await env.close(); }
});

test('order is (key x model): all keys for the preferred model before the fallback model', async () => {
  const { env, chat, seq } = await setup((name, call) => (call.body.model === 'm1' ? 503 : 'ok'));
  try {
    const r = await chat();
    assert.equal(r.headers['x-zephyr-model'], 'm2');
    assert.deepEqual(seq().slice(0, 2), ['main:m1', 'reserve:m1']);
    assert.equal(seq().length, 3);
  } finally { await env.close(); }
});

test('all keys failing -> clean error, no key material', async () => {
  const quota = await setup({ main: 402, reserve: 402 });
  try {
    const r = await quota.chat();
    assert.equal(r.statusCode, 402);
    assert.deepEqual(quota.seq(), ['main:m1', 'reserve:m1']); // hard-failed keys are not retried on the fallback model
    assert.ok(!r.body.includes(K1) && !r.body.includes(K2));
  } finally { await quota.env.close(); }
  const hang = await setup({ main: 'hang', reserve: 'hang' }, { UPSTREAM_ATTEMPT_TIMEOUT_MS: '100', UPSTREAM_TIMEOUT_MS: '1000' });
  try {
    const t0 = Date.now();
    const r = await hang.chat();
    assert.equal(r.statusCode, 500);
    assert.equal(r.json().error.code, 'upstream_timeout');
    assert.ok(Date.now() - t0 < 2500); // overall budget respected
  } finally { await hang.env.close(); }
});

test('all keys cooled: they are still tried, in order of earliest recovery', async () => {
  const { env, chat, seq } = await setup({ main: 502, reserve: 502 }, { MODEL_FALLBACKS: '' });
  try {
    await chat(); // main then reserve fail (transient cooldowns)
    const n = seq().length;
    const r = await chat();
    assert.equal(r.statusCode, 502);
    assert.deepEqual(seq().slice(n), ['main:m1', 'reserve:m1']); // main cooled first, so it recovers first
  } finally { await env.close(); }
});

test('streaming: fails over before the first byte (error, empty stream, hang)', async () => {
  for (const b of [503, 'empty-stream', 'hang', 402]) {
    const { env, chat, seq } = await setup({ main: b });
    try {
      const r = await chat({ stream: true });
      assert.equal(r.statusCode, 200, String(b));
      assert.equal(r.body, sseChunks.join(''));
      assert.equal(r.headers['x-zephyr-model'], 'm1');
      assert.deepEqual(seq(), ['main:m1', 'reserve:m1']);
    } finally { await env.close(); }
  }
});

test('streaming: no failover after the first byte reached the client', async () => {
  const { env, chat, seq } = await setup({
    main: (call, res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.write(sseChunks[0]);
      setTimeout(() => res.destroy(), 50); // upstream dies mid-stream
    }
  });
  try {
    const r = await chat({ stream: true });
    assert.equal(r.statusCode, 200);
    assert.ok(r.body.startsWith(sseChunks[0]));
    assert.deepEqual(seq(), ['main:m1']); // reserve was NOT asked to replay
  } finally { await env.close(); }
});

test('vision requests use the same key pool', async () => {
  const { env, chat, seq } = await setup({ main: 402 }, { VISION_MODELS: 'v1' });
  try {
    const r = await chat({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(seq(), ['main:v1', 'reserve:v1']);
  } finally { await env.close(); }
});

test('STT without a dedicated key shares the pool; a dedicated STT_API_KEY stays separate', async () => {
  const audioReq = async (env, token) => {
    const fd = new FormData(); fd.append('file', new Blob([Buffer.alloc(500, 1)], { type: 'audio/ogg' }), 'v.ogg');
    const req = new Request('http://x/', { method: 'POST', body: fd });
    return env.app.inject({ method: 'POST', url: '/v1/audio/transcriptions',
      headers: { authorization: `Bearer ${token}`, 'content-type': req.headers.get('content-type') }, payload: Buffer.from(await req.arrayBuffer()) });
  };
  const sttHandler = (name) => (name === 'main' ? 402 : (call, res) => json(res, 200, { text: 'hello' }));
  const shared = await setup(sttHandler);
  try {
    const r = await audioReq(shared.env, shared.token);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().text, 'hello');
    const used = shared.env.upstream.calls.filter((c) => c.url.endsWith('/audio/transcriptions')).map((c) => bearer(c));
    assert.deepEqual(used, [K1, K2]);
  } finally { await shared.env.close(); }
  const dedicated = await setup(() => (call, res) => json(res, 200, { text: 'ok' }), { STT_API_KEY: 'stt-own-key-123456' });
  try {
    await audioReq(dedicated.env, dedicated.token);
    const used = dedicated.env.upstream.calls.filter((c) => c.url.endsWith('/audio/transcriptions')).map((c) => bearer(c));
    assert.deepEqual(used, ['stt-own-key-123456']);
  } finally { await dedicated.env.close(); }
});

// ---------------- shared state / persistence ----------------

class FakeDb {
  constructor({ initError = false, hang = false, rows = [] } = {}) {
    Object.assign(this, { initError, hang, rows, upserts: [], events: [], inits: 0, closed: false });
  }
  gate() { return this.hang ? new Promise(() => {}) : Promise.resolve(); }
  async init() { this.inits++; await this.gate(); if (this.initError) throw Object.assign(new Error('connect ECONNREFUSED secret-host'), { code: 'ECONNREFUSED' }); }
  async load() { await this.gate(); return this.rows; }
  async upsert(rows) { await this.gate(); this.upserts.push(...rows); }
  async insertEvents(ev) { await this.gate(); this.events.push(...ev); }
  async prune() { await this.gate(); }
  async close() { this.closed = true; }
}

test('DB unavailable (error or hang): requests still work at full speed and never wait for the DB', async () => {
  for (const db of [new FakeDb({ initError: true }), new FakeDb({ hang: true })]) {
    const { env, chat, seq } = await setup({ main: 402 }, {}, { upstreamDb: db });
    try {
      const t0 = Date.now();
      for (let i = 0; i < 3; i++) assert.equal((await chat()).statusCode, 200);
      assert.ok(Date.now() - t0 < 1500);
      assert.deepEqual(seq().slice(0, 2), ['main:m1', 'reserve:m1']);
      const snap = (await env.app.inject({ url: '/admin/upstream', headers: adminHeaders() })).json();
      assert.equal(snap.persistence.connected, false);
      assert.equal(snap.data[0].state, 'cooldown'); // in-memory state is the fast path
    } finally { await env.close(); }
  }
});

test('state is persisted (fingerprints, no keys) and events carry no prompts', async () => {
  const db = new FakeDb();
  const { env, chat, admin } = await setup({ main: 402 }, {}, { upstreamDb: db });
  try {
    await chat({ messages: [{ role: 'user', content: 'TOP-SECRET-PROMPT' }] });
    await admin('POST', '/admin/upstream/reserve/disable');
    await sleep(300);
    await env.app.close(); // flushes
    const dump = JSON.stringify({ u: db.upserts, e: db.events });
    assert.ok(db.upserts.length > 0 && db.events.length > 0);
    for (const secret of [K1, K2, 'TOP-SECRET-PROMPT', 'zgai_']) assert.ok(!dump.includes(secret), `leaked ${secret}`);
    const main = db.upserts.filter((r) => r.label === 'main').at(-1);
    assert.match(main.fp, /^[0-9a-f]{12}$/);
    assert.equal(main.fp, keyFingerprint(K1, env.config.tokenPepper));
    assert.equal(main.state, 'cooldown');
    assert.equal(db.upserts.filter((r) => r.label === 'reserve').at(-1).state, 'disabled');
    assert.ok(db.events.some((e) => e.outcome === 'quota' || e.outcome === 'ok'));
    assert.deepEqual(Object.keys(db.events[0]).sort(), ['fp', 'label', 'latencyMs', 'model', 'outcome', 'status', 'ts']);
  } finally { await env.store.close().catch(() => {}); await env.upstream.close(); await env.telegram.close(); }
});

test('hydration: cooldown/disabled state written by another instance is honoured', async () => {
  const pepper = 'pepper';
  const rows = [
    { fp: keyFingerprint(K1, pepper), state: 'cooldown', cooldownUntil: Date.now() + 60_000, lastErrorClass: 'quota', consecutiveFailures: 2, day: '2000-01-01', successToday: 0, failToday: 0, quotaToday: 0, successTotal: 5, failTotal: 2, quotaTotal: 2, updatedAt: Date.now() }
  ];
  const { env, chat, seq } = await setup({}, {}, { upstreamDb: new FakeDb({ rows }) });
  try {
    await sleep(100);
    await chat();
    assert.deepEqual(seq(), ['reserve:m1']); // key 1 skipped: cooling according to shared state
    const v = (await env.app.inject({ url: '/admin/upstream', headers: adminHeaders() })).json().data[0];
    assert.equal(v.state, 'cooldown');
    assert.equal(v.counters.total.success, 5);
  } finally { await env.close(); }
});

// ---------------- secrecy ----------------

test('keys never appear in logs, responses, admin output; echoing upstream bodies are redacted', async () => {
  let logs = '';
  const logStream = new Writable({ write(chunk, enc, cb) { logs += chunk.toString(); cb(); } });
  const { env, chat, admin } = await setup({
    main: { status: 401, body: { error: { message: `Incorrect API key provided: ${K1}` } } },
    reserve: { status: 401, body: { error: { message: `Incorrect API key provided: ${K2}` } } }
  }, { LOG_LEVEL: 'debug' }, { logger: true, logStream });
  try {
    const r1 = await chat();
    const r2 = await chat({ stream: true });
    const a = await admin('GET', '/admin/upstream');
    const models = await env.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${(await issueToken(env, '4000'))}` } });
    for (const out of [r1.body, r2.body, a.body, models.body, logs]) {
      assert.ok(!out.includes(K1) && !out.includes(K2));
    }
    assert.ok(r1.body.includes('[redacted]'));
    assert.ok(!JSON.stringify(a.json()).match(/sk-/));
    assert.ok(logs.includes('key failover') || logs.includes('all keys failed'));
  } finally { await env.close(); }
});

// ---------------- admin API ----------------

test('admin: list, disable, enable, reset; auth required; unknown label 404', async () => {
  const { env, chat, seq, admin } = await setup({ main: 402 });
  try {
    assert.equal((await env.app.inject({ url: '/admin/upstream' })).statusCode, 401);
    assert.equal((await env.app.inject({ method: 'POST', url: '/admin/upstream/main/reset' })).statusCode, 401);
    await chat();
    let list = (await admin('GET', '/admin/upstream')).json();
    assert.equal(list.object, 'list');
    assert.deepEqual(list.data.map((k) => k.label), ['main', 'reserve']);
    assert.equal(list.data[0].fingerprint.length, 8);
    assert.equal(list.data[0].state, 'cooldown');
    assert.equal(list.data[0].last_error_class, 'quota');
    assert.equal(list.data[0].counters.today.quota, 1);
    assert.equal(list.data[1].counters.today.success, 1);
    assert.ok(list.data[0].primary);

    const reset = (await admin('POST', '/admin/upstream/main/reset')).json();
    assert.equal(reset.state, 'ok');
    assert.equal(reset.cooldown_remaining_ms, 0);

    assert.equal((await admin('POST', '/admin/upstream/reserve/disable')).json().state, 'disabled');
    await chat(); // main is ok again (still 402 upstream) and reserve is disabled
    assert.equal(seq().at(-1), 'main:m1');
    assert.ok(!seq().slice(2).some((s) => s.startsWith('reserve')));
    assert.equal((await admin('POST', '/admin/upstream/reserve/enable')).json().state, 'ok');
    assert.equal((await admin('POST', '/admin/upstream/nope/reset')).statusCode, 404);
  } finally { await env.close(); }
});

test('all keys disabled -> 503 upstream_keys_disabled', async () => {
  const { env, chat, admin } = await setup({});
  try {
    await admin('POST', '/admin/upstream/main/disable');
    await admin('POST', '/admin/upstream/reserve/disable');
    const r = await chat();
    assert.equal(r.statusCode, 503);
    assert.equal(r.json().error.code, 'upstream_keys_disabled');
  } finally { await env.close(); }
});

// Optional: exercise the real SQL against a scratch Postgres (never a real Neon project).
test('postgres: schema, additive counters, last-writer-wins state, pruning', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { UpstreamDb } = await import('../src/upstream/db.js');
  const db = new UpstreamDb(process.env.TEST_DATABASE_URL);
  try {
    await db.init();
    await db.init(); // idempotent
    await db.q('TRUNCATE zg_upstream_keys, zg_upstream_events');
    const fp = keyFingerprint(K1, 'p');
    const base = { fp, label: 'main', state: 'cooldown', cooldownUntil: Date.now() + 60000, lastErrorClass: 'quota', consecutiveFailures: 1, lastUsedAt: Date.now(), day: new Date().toISOString().slice(0, 10) };
    await db.upsert([{ ...base, stateTs: 2000, delta: { success: 1, fail: 1, quota: 1 } }]);
    await db.upsert([{ ...base, state: 'ok', cooldownUntil: 0, lastErrorClass: null, consecutiveFailures: 0, stateTs: 1000, delta: { success: 2, fail: 0, quota: 0 } }]); // older state loses, counters add
    let [row] = await db.load([fp]);
    assert.equal(row.state, 'cooldown');
    assert.equal(row.successToday, 3); assert.equal(row.successTotal, 3); assert.equal(row.quotaTotal, 1);
    await db.upsert([{ ...base, state: 'ok', cooldownUntil: 0, lastErrorClass: null, consecutiveFailures: 0, stateTs: 3000, delta: { success: 0, fail: 0, quota: 0 } }]);
    [row] = await db.load([fp]);
    assert.equal(row.state, 'ok');
    const ev = (i) => ({ ts: Date.now() - i, fp, label: 'main', model: 'm1', outcome: 'ok', status: 200, latencyMs: 5 });
    await db.insertEvents(Array.from({ length: 10 }, (_, i) => ev(i)));
    await db.insertEvents([{ ...ev(0), ts: Date.now() - 30 * 86400000 }]);
    await db.prune(14, 5);
    const { rows } = await db.q('SELECT count(*)::int AS n FROM zg_upstream_events');
    assert.equal(rows[0].n, 5);
  } finally { await db.close(); }
});
