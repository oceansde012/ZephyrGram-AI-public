import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { makeEnv, dumpStore, mint, adminHeaders, ADMIN_SECRET } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { JsonStore } from '../src/store/json.js';
import { buildApp } from '../src/server.js';

const env = await makeEnv();
after(() => env.close());
const admin = (method, url, payload, headers = adminHeaders()) => env.app.inject({ method, url, headers, payload });
const models = (token) => env.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${token}` } });
const chat = (token, payload = { messages: [{ role: 'user', content: 'yo' }] }) =>
  env.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` }, payload });

test('admin API is disabled (404) when ADMIN_SECRET is unset', async () => {
  const e = await makeEnv({ ADMIN_SECRET: '' });
  try {
    const r = await e.app.inject({ url: '/admin/tokens', headers: adminHeaders() });
    assert.equal(r.statusCode, 404);
  } finally { await e.close(); }
});

test('startup refuses a weak ADMIN_SECRET', () => {
  const config = loadConfig({ ADMIN_SECRET: 'short-secret', DATA_FILE: 'x.json' });
  assert.throws(() => buildApp({ config, store: new JsonStore('x.json') }), /ADMIN_SECRET is too short/);
});

test('admin auth: missing / wrong / right secret', async () => {
  assert.equal((await env.app.inject({ url: '/admin/tokens' })).statusCode, 401);
  assert.equal((await admin('GET', '/admin/tokens', undefined, adminHeaders('x'.repeat(ADMIN_SECRET.length)))).statusCode, 401);
  assert.equal((await admin('GET', '/admin/tokens', undefined, adminHeaders('short'))).statusCode, 401);
  // a normal API token is not an admin credential
  const { token } = await mint(env);
  assert.equal((await admin('GET', '/admin/tokens', undefined, adminHeaders(token))).statusCode, 401);
  assert.equal((await admin('GET', '/admin/tokens')).statusCode, 200);
});

test('mint: returns token once, stores only the hash, token works', async () => {
  const { res, id, label, token, created_at } = await mint(env, { label: 'my-app', note: 'phone', rate_limit_per_min: 50 });
  assert.equal(res.statusCode, 201);
  assert.match(token, /^zgai_/);
  assert.equal(label, 'my-app');
  assert.ok(id && created_at);
  assert.equal((await models(token)).statusCode, 200);

  const file = await dumpStore(env);
  assert.ok(!file.includes(token), 'plaintext token must not be persisted');

  const list = await admin('GET', '/admin/tokens');
  assert.ok(!list.body.includes(token), 'list never leaks the token');
  assert.ok(!list.body.includes('"hash"'), 'list never leaks hashes');
  const item = list.json().data.find((t) => t.id === id);
  assert.equal(item.note, 'phone');
  assert.equal(item.rate_limit_per_min, 50);
  assert.equal(item.revoked, false);
  assert.equal(item.source, 'admin');
  assert.equal(item.token, undefined);
});

test('mint validation', async () => {
  for (const payload of [{}, { label: '' }, { label: 5 }, { label: 'a', rate_limit_per_min: 0 }, { label: 'a', daily_limit: 1.5 }, { label: 'a', daily_char_budget: 'x' }, { label: 'a', note: 3 }]) {
    assert.equal((await admin('POST', '/admin/tokens', payload)).statusCode, 400, JSON.stringify(payload));
  }
});

test('list tracks last_used_at and request_count', async () => {
  const { id, token } = await mint(env, { label: 'usage' });
  let item = (await admin('GET', '/admin/tokens')).json().data.find((t) => t.id === id);
  assert.equal(item.request_count, 0);
  assert.equal(item.last_used_at, null);
  await models(token);
  await chat(token);
  item = (await admin('GET', `/admin/tokens/${id}`)).json();
  assert.equal(item.request_count, 2);
  assert.ok(item.last_used_at);
  assert.equal(item.daily_requests_today, 2);
  assert.ok(item.daily_chars_today > 0);
});

test('revoke: DELETE kills the token, is idempotent, 404 for unknown', async () => {
  const { id, token } = await mint(env, { label: 'doomed' });
  assert.equal((await models(token)).statusCode, 200);
  const r = await admin('DELETE', `/admin/tokens/${id}`);
  assert.equal(r.statusCode, 200);
  assert.deepEqual({ id: r.json().id, revoked: r.json().revoked }, { id, revoked: true });
  assert.equal((await models(token)).statusCode, 401);
  assert.equal((await admin('DELETE', `/admin/tokens/${id}`)).statusCode, 200);
  const item = (await admin('GET', '/admin/tokens')).json().data.find((t) => t.id === id);
  assert.equal(item.revoked, true);
  assert.equal((await admin('DELETE', '/admin/tokens/nope')).statusCode, 404);
});

test('PATCH updates label/limits, null clears, validates', async () => {
  const { id } = await mint(env, { label: 'a', daily_limit: 10 });
  const r = await admin('PATCH', `/admin/tokens/${id}`, { label: 'b', note: 'n', rate_limit_per_min: 5, daily_char_budget: 1000, daily_limit: null });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(
    [r.json().label, r.json().note, r.json().rate_limit_per_min, r.json().daily_char_budget, r.json().daily_limit],
    ['b', 'n', 5, 1000, null]
  );
  assert.equal((await admin('PATCH', `/admin/tokens/${id}`, {})).statusCode, 400);
  assert.equal((await admin('PATCH', `/admin/tokens/${id}`, { daily_limit: -1 })).statusCode, 400);
  assert.equal((await admin('PATCH', `/admin/tokens/${id}`, { label: '  ' })).statusCode, 400);
  assert.equal((await admin('PATCH', '/admin/tokens/nope', { label: 'x' })).statusCode, 404);
});

test('per-token rate_limit_per_min overrides the global limit', async () => {
  const { token } = await mint(env, { label: 'slow', rate_limit_per_min: 2 });
  assert.equal((await models(token)).statusCode, 200);
  assert.equal((await models(token)).statusCode, 200);
  const r = await models(token);
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().error.code, 'rate_limit_exceeded');
  assert.ok(r.headers['retry-after']);
});

test('daily_limit caps requests per UTC day and can be raised via PATCH', async () => {
  const { id, token } = await mint(env, { label: 'daily', daily_limit: 2 });
  assert.equal((await chat(token)).statusCode, 200);
  assert.equal((await chat(token)).statusCode, 200);
  const r = await chat(token);
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().error.code, 'daily_limit_exceeded');
  assert.ok(Number(r.headers['retry-after']) > 0);
  await admin('PATCH', `/admin/tokens/${id}`, { daily_limit: 3 });
  assert.equal((await chat(token)).statusCode, 200);
});

test('daily_char_budget counts prompt + completion chars', async () => {
  const { token } = await mint(env, { label: 'budget', daily_char_budget: 100 });
  const body = { messages: [{ role: 'user', content: 'x'.repeat(50) }] }; // 50 in + 2 out ("hi") = 52
  assert.equal((await chat(token, body)).statusCode, 200);
  assert.equal((await chat(token, body)).statusCode, 200); // 52 < 100 at check time -> allowed, total now 104
  const r = await chat(token, body);
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().error.code, 'daily_budget_exceeded');
});

test('daily counters roll over on a new day (store level)', async () => {
  const { id } = await mint(env, { label: 'roll' });
  await env.store.touchToken(id, '2000-01-01');
  await env.store.addChars(id, '2000-01-01', 40);
  let t = await env.store.getToken(id);
  assert.deepEqual([t.dailyDay, t.dailyRequests, t.dailyChars], ['2000-01-01', 1, 40]);
  await env.store.touchToken(id, '2000-01-02');
  t = await env.store.getToken(id);
  assert.deepEqual([t.dailyDay, t.dailyRequests, t.dailyChars], ['2000-01-02', 1, 0]);
});

test('streaming responses count toward the char budget', async () => {
  const sse = ['data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n', 'data: {"choices":[{"delta":{"content":" world"}}]}\n\n', 'data: [DONE]\n\n'];
  const e = await makeEnv({}, (call, res) => { res.setHeader('content-type', 'text/event-stream'); sse.forEach((c) => res.write(c)); res.end(); });
  try {
    const { id, token } = await mint(e, { label: 's' });
    const r = await e.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` }, payload: { stream: true, messages: [{ role: 'user', content: 'abc' }] } });
    assert.equal(r.body, sse.join(''));
    assert.equal((await e.store.getToken(id)).dailyChars, 3 + 11);
  } finally { await e.close(); }
});

test('brute force on /admin: lockout after repeated failures, even for the right secret', async () => {
  const e = await makeEnv();
  try {
    let last;
    for (let i = 0; i < 11; i++) last = await e.app.inject({ url: '/admin/tokens', headers: adminHeaders('wrong' + i) });
    assert.equal(last.statusCode, 429);
    assert.ok(last.headers['retry-after']);
    const ok = await e.app.inject({ url: '/admin/tokens', headers: adminHeaders() });
    assert.equal(ok.statusCode, 429);
  } finally { await e.close(); }
});

test('bot is optional: server starts and works without Telegram settings', async () => {
  const e = await makeEnv({ BOT_TOKEN: '', OWNER_TELEGRAM_ID: '', WEBHOOK_SECRET: '' });
  try {
    assert.equal(e.config.botEnabled, false);
    assert.equal(e.app.bot, null);
    assert.equal((await e.app.inject({ url: '/healthz' })).statusCode, 200);
    const w = await e.app.inject({ method: 'POST', url: '/telegram/webhook', payload: {} });
    assert.equal(w.statusCode, 404);
    const { token } = await mint(e);
    assert.equal((await e.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
  } finally { await e.close(); }
});

test('legacy JSON data (tokens without new fields) still loads', async () => {
  const store = new JsonStore(env.config.dataFile + '.legacy');
  await writeFile(store.file, JSON.stringify({ users: {}, tokens: [{ id: 'old', tgId: '1', hash: 'h', createdAt: '2020-01-01T00:00:00.000Z', revokedAt: null }] }));
  await store.init();
  const [t] = await store.listTokens();
  assert.equal(t.requestCount, 0);
  assert.equal(t.label, null);
  assert.equal(t.hash, undefined);
  await store.close();
});
