import http from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { JsonStore } from '../src/store/json.js';
import { PgStore } from '../src/store/pg.js';
import { buildApp } from '../src/server.js';

export async function startMock(handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
    const call = { method: req.method, url: req.url, headers: req.headers, body };
    calls.push(call);
    handler(call, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, calls, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

export const OWNER = '1000';
export const WEBHOOK_SECRET = 'whsecret';
// Test-only value (not a real secret), >= 32 chars.
export const ADMIN_SECRET = 'test-admin-secret-0123456789-abcdefghij';

let wiped = false;

/** Everything persisted by the store, as text (JSON file contents or a Postgres dump). */
export async function dumpStore(env) {
  if (env.store.pool) {
    const [u, t] = await Promise.all([env.store.pool.query('SELECT * FROM zg_users'), env.store.pool.query('SELECT * FROM zg_tokens')]);
    return JSON.stringify({ users: u.rows, tokens: t.rows });
  }
  return readFile(env.config.dataFile, 'utf8');
}

export async function makeEnv(overrides = {}, upstreamHandler, appOpts = {}) {
  const upstream = await startMock(upstreamHandler || ((call, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'hi' } }] }));
  }));
  const telegram = await startMock((call, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: {} }));
  });
  const dir = await mkdtemp(join(tmpdir(), 'zgai-'));
  const config = loadConfig({
    UPSTREAM_BASE_URL: upstream.url + '/v1',
    UPSTREAM_API_KEY: 'upstream-secret-key',
    DEFAULT_MODEL: 'test-model',
    BOT_TOKEN: 'bot-token',
    OWNER_TELEGRAM_ID: OWNER,
    WEBHOOK_SECRET,
    TELEGRAM_API_BASE: telegram.url,
    DATA_FILE: join(dir, 'db.json'),
    TOKEN_PEPPER: 'pepper',
    ADMIN_SECRET,
    ...overrides
  });
  // Set TEST_DATABASE_URL to run the whole suite against Postgres. Tables are wiped once per test file; users are
  // also cleared for every env because tests reuse the same Telegram ids (tokens of envs still open stay valid).
  const store = process.env.TEST_DATABASE_URL ? new PgStore(process.env.TEST_DATABASE_URL) : new JsonStore(config.dataFile);
  await store.init();
  if (store.pool) await store.pool.query(wiped ? 'TRUNCATE zg_users' : 'TRUNCATE zg_users, zg_tokens');
  wiped = true;
  const app = buildApp({ config, store, ...appOpts });
  await app.ready();
  return {
    app, store, config, upstream, telegram,
    async close() { await app.close(); await store.close(); await upstream.close(); await telegram.close(); }
  };
}

export const webhook = (app, update, secret = WEBHOOK_SECRET) =>
  app.inject({ method: 'POST', url: '/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': secret }, payload: update });

export const msg = (id, text, extra = {}) => ({
  update_id: 1,
  message: { message_id: 1, text, chat: { id: Number(id), type: 'private' }, from: { id: Number(id), first_name: 'User' + id, username: 'u' + id, ...extra } }
});

/** Full flow helper: user requests, owner approves, returns plaintext token from the DM. */
export async function issueToken(env, userId = '2000') {
  await webhook(env.app, msg(userId, '/request'));
  await webhook(env.app, {
    update_id: 2,
    callback_query: { id: 'cb1', from: { id: Number(OWNER) }, data: `approve:${userId}`, message: { message_id: 5, chat: { id: Number(OWNER) } } }
  });
  const dm = env.telegram.calls.filter((c) => c.url.endsWith('/sendMessage') && String(c.body.chat_id) === String(userId)).pop();
  const m = /(zgai_[A-Za-z0-9_-]+)/.exec(dm?.body.text || '');
  return m && m[1];
}

export const adminHeaders = (secret = ADMIN_SECRET) => ({ authorization: `Bearer ${secret}` });

/** Mint a token through the admin API. */
export async function mint(env, payload = { label: 'test' }) {
  const r = await env.app.inject({ method: 'POST', url: '/admin/tokens', headers: adminHeaders(), payload });
  return { res: r, ...r.json() };
}
