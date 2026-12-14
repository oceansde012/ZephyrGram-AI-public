import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { hashToken } from '../src/tokens.js';
import { todayUtc } from '../src/store/shape.js';
import { startMock } from './helpers.js';

const SECRET_TEXT = 'PRIVATE_PEER_MESSAGE_42';
const pair = { contextText: SECRET_TEXT + ' пойдём в кино?', replyText: 'давай)', source: 'owner_real' };

// Real Fastify auth and routing; the memory store is a recording stub and the upstream a local mock (no network, no DB).
async function fixture({ env = {}, upstream = null, quota = false, styleReady = true, configured = true, overrides = {} } = {}) {
  const records = new Map([
    [hashToken('owner-a'), { id: 'a', tgId: '2000', rateLimitPerMin: 100,
      ...(quota ? { dailyDay: todayUtc(), dailyRequests: 10, dailyLimit: 10, dailyChars: 0, dailyCharBudget: 0 } : {}) }],
    [hashToken('owner-b'), { id: 'b', tgId: '3000', rateLimitPerMin: 100 }],
    [hashToken('shared'), { id: 's', tgId: null }]]);
  const usage = [], calls = [];
  const store = { getTokenByHash: async h => records.get(h), touchToken: async (...a) => usage.push(['touch', ...a]),
    addChars: async (...a) => usage.push(['chars', ...a]) };
  const digests = [];
  const memoryStore = { ready: true, styleReady, embeddingStorage: () => 'real[]',
    addStyleExamples: async (s, input, o) => { calls.push(['addStyleExamples', s, input, o]); return { accepted: input.examples.length, inserted: input.examples.length, embedded: o.embeddings ? o.embeddings.filter(Boolean).length : 0 }; },
    searchStyle: async (s, input, vector) => { calls.push(['searchStyle', s, input, vector]); return { kind: 'untrusted_style_examples', mode: vector ? 'hybrid' : 'text', examples: [] }; },
    addFeedback: async (s, input, o) => { calls.push(['addFeedback', s, input, o]); return { accepted: input.items.length, styleExamples: input.examples.length, embedded: 0 }; },
    addFacts: async (s, input) => { calls.push(['addFacts', s, input]); return { accepted: input.facts.length, inserted: input.facts.length }; },
    searchFacts: async (s, input) => { calls.push(['searchFacts', s, input]); return { facts: [] }; },
    latestDigest: async (s, area) => { calls.push(['latestDigest', s, area]); return digests.at(-1) || null; },
    digestSource: async (s, area, days) => { calls.push(['digestSource', s, area, days]);
      return { area, periodStart: '2026-11-01T00:00:00.000Z', periodEnd: '2026-11-05T00:00:00.000Z',
        examples: env.NO_DATA ? [] : [{ contextText: SECRET_TEXT, replyText: 'ок' }], facts: [] }; },
    saveDigest: async (s, record, days) => { calls.push(['saveDigest', s, record, days]); const d = { id: '1', ...record }; digests.push(d); return d; },
    deleteStyle: async (s, area) => { calls.push(['deleteStyle', s, area]); return { deleted: {}, area }; }, ...overrides };
  const logs = [];
  const logStream = new Writable({ write(chunk, _e, cb) { logs.push(chunk.toString()); cb(); } });
  const config = loadConfig({ MEMORY_ENABLED: 'true', MEMORY_DATABASE_URL: configured ? 'postgresql://synthetic.example/memory' : '',
    ...(upstream ? { UPSTREAM_BASE_URL: upstream.url + '/v1', UPSTREAM_API_KEYS: 'k1=key-one,k2=key-two' } : {}), UPSTREAM_STATE_DB: 'false', ...env });
  const app = buildApp({ config, store, memoryStore: configured ? memoryStore : null, logger: true, logStream });
  await app.ready();
  return { app, calls, usage, logs, records };
}
const auth = (t = 'owner-a', id = t === 'owner-b' ? '3000' : '2000') => ({ authorization: `Bearer ${t}`, 'x-zephyr-account-id': id });
const post = (env, url, payload, headers = auth()) => env.app.inject({ method: 'POST', url, headers, payload });

const embeddingUpstream = (fail = () => false) => startMock((call, res) => {
  res.setHeader('content-type', 'application/json');
  const f = fail(call);
  if (f) { res.statusCode = f; return res.end(JSON.stringify({ error: { message: 'insufficient_quota', code: 'insufficient_quota' } })); }
  if (call.url.endsWith('/embeddings')) {
    return res.end(JSON.stringify({ data: call.body.input.map((t, index) => ({ index, embedding: [t.length, 1, 0] })), usage: { prompt_tokens: 1 } }));
  }
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '  Итог: обсуждали кино.  ' } }], usage: { completion_tokens: 5 } }));
});

test('style routes: real token auth, account header, shared tokens refused, body cannot pick the owner', async () => {
  const env = await fixture();
  try {
    for (const [url, payload] of [['/v1/memory/style', { area: 'g', examples: [pair] }], ['/v1/memory/style/search', { area: 'g', query: 'x' }],
      ['/v1/memory/feedback', { area: 'g', items: [{ outcome: 'accepted', draftText: 'x' }] }], ['/v1/memory/facts', { area: 'g', facts: [{ subject: 'self', fact: 'x' }] }],
      ['/v1/memory/facts/search', { area: 'g', subject: 'self' }], ['/v1/memory/digest', { area: 'g' }]]) {
      assert.equal((await post(env, url, payload, {})).statusCode, 401, url);
      assert.equal((await post(env, url, payload, auth('shared', '2000'))).statusCode, 403, url);
      assert.equal((await post(env, url, payload, auth('owner-a', '3000'))).json().error.code, 'memory_account_mismatch', url);
      assert.equal((await post(env, url, { ...payload, ownerId: '3000' })).statusCode, 400, url);
      assert.equal((await post(env, url, payload)).statusCode, 200, url);
    }
    assert.ok(env.calls.every(c => c[1].ownerId === '2000'));
    assert.equal((await env.app.inject({ method: 'DELETE', url: '/v1/memory/area/g', headers: auth('owner-b') })).statusCode, 200);
    assert.deepEqual(env.calls.at(-1), ['deleteStyle', { ownerId: '3000' }, 'g']);
  } finally { await env.app.close(); }
});

test('MEMORY_ENABLED=false: style collection, search and digests are off; deleting an area or everything still works', async () => {
  const env = await fixture({ env: { MEMORY_ENABLED: 'false' } });
  try {
    for (const url of ['/v1/memory/style', '/v1/memory/style/search', '/v1/memory/feedback', '/v1/memory/facts', '/v1/memory/facts/search', '/v1/memory/digest']) {
      const res = await post(env, url, {});
      assert.equal(res.statusCode, 503); assert.equal(res.json().error.code, 'memory_disabled');
    }
    assert.equal((await env.app.inject({ method: 'DELETE', url: '/v1/memory/area/dialog:42', headers: auth() })).statusCode, 200);
    assert.equal((await env.app.inject({ method: 'DELETE', url: '/v1/memory/areas', headers: auth() })).statusCode, 200);
    assert.equal((await env.app.inject({ method: 'DELETE', url: '/v1/memory/area/..%2Fx', headers: auth() })).statusCode, 400);
    assert.deepEqual(env.calls, [['deleteStyle', { ownerId: '2000' }, 'dialog:42'], ['deleteStyle', { ownerId: '2000' }, null]]);
  } finally { await env.app.close(); }
});

test('style layer not ready or no memory database: 503 without touching storage', async () => {
  for (const [opts, code] of [[{ styleReady: false }, 'memory_starting'], [{ configured: false, env: { MEMORY_ENABLED: 'false' } }, 'memory_not_configured']]) {
    const env = await fixture(opts);
    try {
      const res = await post(env, '/v1/memory/style', { area: 'g', examples: [pair] });
      assert.equal(res.statusCode, 503); assert.equal(res.json().error.code, code); assert.deepEqual(env.calls, []);
    } finally { await env.app.close(); }
  }
});

test('status announces the style layer, its flags and limits', async () => {
  const env = await fixture({ env: { STYLE_RETENTION_DAYS: '30' } });
  try {
    const data = (await env.app.inject({ url: '/v1/memory/status', headers: auth() })).json();
    assert.equal(data.features.style, true);
    assert.deepEqual({ ...data.style, limits: undefined }, { ready: true, embeddings: false, embeddingStorage: 'real[]', retentionDays: 30, limits: undefined });
    assert.equal(data.style.limits.maxSearchK, 8); assert.equal(data.style.limits.maxBatch, 50);
  } finally { await env.app.close(); }
});

test('EMBEDDINGS_ENABLED=false: no upstream call, lexical search, nothing charged', async () => {
  const upstream = await embeddingUpstream();
  const env = await fixture({ upstream });
  try {
    const res = await post(env, '/v1/memory/style/search', { area: 'g', query: 'кино', k: 3 });
    assert.equal(res.json().embedding, 'disabled'); assert.equal(res.json().mode, 'text');
    assert.equal(upstream.calls.length, 0); assert.deepEqual(env.usage, []);
  } finally { await env.app.close(); await upstream.close(); }
});

test('embeddings: /embeddings through the key pool with failover, batches, 2000-char cut, characters charged', async () => {
  const upstream = await embeddingUpstream(call => (call.headers.authorization === 'Bearer key-one' ? 429 : 0));
  const env = await fixture({ upstream, env: { EMBEDDINGS_ENABLED: 'true', EMBEDDING_BATCH_SIZE: '16' } });
  try {
    const examples = Array.from({ length: 40 }, (_, i) => ({ ...pair, contextText: (i === 0 ? 'x'.repeat(3000) : 'ctx ' + i), replyText: 'r' + i }));
    const res = await post(env, '/v1/memory/style', { area: 'g', examples });
    assert.equal(res.statusCode, 200); assert.equal(res.json().embedding, 'used'); assert.equal(res.json().embedded, 40);
    const emb = upstream.calls.filter(c => c.headers.authorization === 'Bearer key-two');
    assert.deepEqual(emb.map(c => c.body.input.length), [16, 16, 8]);
    assert.ok(emb.every(c => c.url === '/v1/embeddings' && c.body.model === 'Qwen3-Embedding-8B'));
    assert.equal(emb[0].body.input[0].length, 2000);
    const stored = env.calls.find(c => c[0] === 'addStyleExamples');
    assert.equal(stored[3].embeddings[0][0], 2000); assert.equal(stored[2].examples[0].contextText.length, 3000); // stored uncut
    const chars = env.usage.filter(u => u[0] === 'chars');
    assert.equal(chars.length, 1); assert.equal(chars[0][3], 2000 + examples.slice(1).reduce((n, e) => n + e.contextText.length, 0));
    assert.equal(env.usage.some(u => u[0] === 'touch'), false);

    const search = await post(env, '/v1/memory/style/search', { area: 'g', query: 'кино', k: 8 });
    assert.equal(search.json().mode, 'hybrid'); assert.deepEqual(env.calls.at(-1)[3], ['кино'.length, 1, 0]);
  } finally { await env.app.close(); await upstream.close(); }
});

test('embedding failure or exhausted quota degrades to lexical: data is still stored, nothing leaks to logs', async () => {
  const upstream = await embeddingUpstream(() => 500);
  const env = await fixture({ upstream, env: { EMBEDDINGS_ENABLED: 'true', UPSTREAM_ATTEMPT_TIMEOUT_MS: '2000' } });
  try {
    const res = await post(env, '/v1/memory/style', { area: 'g', examples: [pair] });
    assert.equal(res.statusCode, 200); assert.equal(res.json().embedding, 'unavailable');
    assert.equal(env.calls[0][3].embeddings, null);
    assert.equal(env.logs.join('').includes(SECRET_TEXT), false);
    assert.ok(env.logs.join('').includes('embeddings unavailable'));
  } finally { await env.app.close(); await upstream.close(); }
  const up2 = await embeddingUpstream();
  const env2 = await fixture({ upstream: up2, quota: true, env: { EMBEDDINGS_ENABLED: 'true' } });
  try {
    const res = await post(env2, '/v1/memory/style/search', { area: 'g', query: 'кино' });
    assert.equal(res.statusCode, 200); assert.equal(res.json().embedding, 'skipped_quota'); assert.equal(up2.calls.length, 0);
  } finally { await env2.app.close(); await up2.close(); }
});

test('feedback: edit distance computed on the server; edited/replaced become edited_final examples with embeddings', async () => {
  const upstream = await embeddingUpstream();
  const env = await fixture({ upstream, env: { EMBEDDINGS_ENABLED: 'true', STYLE_RETENTION_DAYS: '45' } });
  try {
    const res = await post(env, '/v1/memory/feedback', { area: 'dialog:42', items: [
      { outcome: 'edited', draftText: 'Да, приду', finalText: 'да приду)', contextText: 'Придёшь?' },
      { outcome: 'rejected', draftText: 'Нет' }, { outcome: 'accepted', draftText: 'ок', contextText: 'норм?' }] });
    assert.equal(res.statusCode, 200);
    const [, s, input, o] = env.calls[0];
    assert.deepEqual(s, { ownerId: '2000' }); assert.equal(o.retentionDays, 45);
    assert.deepEqual(input.items.map(i => i.editDistance), [3, null, 0]);
    assert.deepEqual(input.examples, [{ contextText: 'Придёшь?', replyText: 'да приду)', source: 'edited_final', quality: 5 }]);
    assert.deepEqual(upstream.calls.map(c => c.body.input), [['Придёшь?']]);
    assert.equal((await post(env, '/v1/memory/feedback', { area: 'g', items: [{ outcome: 'edited', draftText: 'x', editDistance: 0, finalText: 'y' }] })).statusCode, 400);
  } finally { await env.app.close(); await upstream.close(); }
});

test('facts: subject required, peer retention from the server setting', async () => {
  const env = await fixture({ env: { STYLE_RETENTION_DAYS: '30' } });
  try {
    assert.equal((await post(env, '/v1/memory/facts', { area: 'g', facts: [{ fact: 'x' }] })).statusCode, 400);
    assert.equal((await post(env, '/v1/memory/facts', { area: 'g', facts: [{ subject: 'peer', fact: 'x', expiresInDays: 90 }] })).statusCode, 400);
    assert.equal((await post(env, '/v1/memory/facts', { area: 'g', facts: [{ subject: 'peer', fact: 'учитель' }] })).statusCode, 200);
    assert.equal(env.calls[0][2].facts[0].expiresInDays, 30);
    assert.equal((await post(env, '/v1/memory/facts/search', { area: 'g', query: 'x' })).statusCode, 400);
  } finally { await env.app.close(); }
});

test('digest: latest without a model call; generation on request only, counted and charged, model from BEST_OF_MODELS', async () => {
  const upstream = await embeddingUpstream();
  const env = await fixture({ upstream, env: { BEST_OF_MODELS: 'digest-first,other-second', STYLE_RETENTION_DAYS: '20' } });
  try {
    const latest = await post(env, '/v1/memory/digest', { area: 'g' });
    assert.deepEqual(latest.json(), { generated: false, digest: null }); assert.equal(upstream.calls.length, 0);
    const res = await post(env, '/v1/memory/digest', { area: 'g', generate: true, periodDays: 3 });
    assert.equal(res.statusCode, 200); assert.equal(res.json().generated, true); assert.equal(res.json().digest.text, 'Итог: обсуждали кино.');
    assert.equal(upstream.calls.length, 1); assert.equal(upstream.calls[0].url, '/v1/chat/completions');
    assert.equal(upstream.calls[0].body.model, 'digest-first'); assert.equal(upstream.calls[0].body.messages[0].role, 'system');
    assert.deepEqual(env.calls.find(c => c[0] === 'digestSource').slice(2), ['g', 3]);
    assert.equal(env.calls.find(c => c[0] === 'saveDigest')[3], 20);
    assert.deepEqual(env.usage.map(u => u[0]), ['touch', 'chars']);
    assert.equal((await post(env, '/v1/memory/digest', { area: 'g' })).json().digest.text, 'Итог: обсуждали кино.');
    assert.equal(env.logs.join('').includes(SECRET_TEXT), false);
  } finally { await env.app.close(); await upstream.close(); }
});

test('digest: exhausted daily cap -> 429, no data -> no model call', async () => {
  const upstream = await embeddingUpstream();
  const env = await fixture({ upstream, quota: true });
  try {
    const res = await post(env, '/v1/memory/digest', { area: 'g', generate: true });
    assert.equal(res.statusCode, 429); assert.equal(res.json().error.type, 'rate_limit_error'); assert.equal(res.json().error.code, 'daily_limit_exceeded');
    assert.equal(upstream.calls.length, 0);
  } finally { await env.app.close(); }
  const env2 = await fixture({ upstream, env: { NO_DATA: '1' } });
  try {
    assert.deepEqual((await post(env2, '/v1/memory/digest', { area: 'g', generate: true })).json(), { generated: false, reason: 'no_data', digest: null });
    assert.equal(upstream.calls.length, 0);
  } finally { await env2.app.close(); await upstream.close(); }
});

test('store errors never expose SQL, connection strings or message text', async () => {
  const env = await fixture({ overrides: { addFacts: async () => { throw new Error('postgresql://user:pw@db ' + SECRET_TEXT); } } });
  try {
    const res = await post(env, '/v1/memory/facts', { area: 'g', facts: [{ subject: 'self', fact: SECRET_TEXT }] });
    assert.equal(res.statusCode, 503); assert.equal(res.json().error.code, 'memory_unavailable');
    for (const text of [res.body, env.logs.join('')]) { assert.equal(text.includes(SECRET_TEXT), false); assert.equal(text.includes('postgresql://'), false); }
  } finally { await env.app.close(); }
});
