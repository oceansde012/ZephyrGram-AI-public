import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, dumpStore, msg, webhook, issueToken, OWNER } from './helpers.js';

const env = await makeEnv();
after(() => env.close());
const sent = (to) => env.telegram.calls.filter((c) => c.url.endsWith('/sendMessage') && String(c.body.chat_id) === String(to));

test('webhook rejects wrong secret', async () => {
  const r = await webhook(env.app, msg('3000', '/request'), 'nope');
  assert.equal(r.statusCode, 401);
});

test('/v1 requires a valid token', async () => {
  let r = await env.app.inject({ url: '/v1/models' });
  assert.equal(r.statusCode, 401);
  r = await env.app.inject({ url: '/v1/models', headers: { authorization: 'Bearer zgai_bogus' } });
  assert.equal(r.statusCode, 401);
});

test('request -> owner keyboard -> approve -> token DM -> token works; stored hashed', async () => {
  await webhook(env.app, msg('2000', '/request'));
  const ownerMsg = sent(OWNER).pop();
  const kb = ownerMsg.body.reply_markup.inline_keyboard[0];
  assert.deepEqual(kb.map((b) => b.callback_data), ['approve:2000', 'deny:2000']);
  assert.equal((await env.store.getUser('2000')).status, 'pending');

  await webhook(env.app, {
    update_id: 2,
    callback_query: { id: 'c', from: { id: Number(OWNER) }, data: 'approve:2000', message: { message_id: 9, chat: { id: Number(OWNER) } } }
  });
  assert.equal((await env.store.getUser('2000')).status, 'approved');
  const token = /(zgai_[A-Za-z0-9_-]+)/.exec(sent('2000').pop().body.text)?.[1];
  assert.ok(token, 'token DMed');

  const dbFile = await dumpStore(env);
  assert.ok(!dbFile.includes(token), 'plaintext token must not be persisted');

  const r = await env.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${token}` } });
  assert.equal(r.statusCode, 200);
});

test('non-owner cannot approve', async () => {
  await webhook(env.app, msg('4000', '/request'));
  await webhook(env.app, { update_id: 3, callback_query: { id: 'c2', from: { id: 4000 }, data: 'approve:4000' } });
  assert.equal((await env.store.getUser('4000')).status, 'pending');
  assert.equal(sent('4000').filter((c) => /zgai_/.test(c.body.text)).length, 0);
});

test('deny and duplicate request handling', async () => {
  await webhook(env.app, msg('5000', '/request'));
  await webhook(env.app, msg('5000', '/request'));
  assert.match(sent('5000').pop().body.text, /already waiting/);
  await webhook(env.app, { update_id: 4, callback_query: { id: 'c3', from: { id: Number(OWNER) }, data: 'deny:5000' } });
  assert.equal((await env.store.getUser('5000')).status, 'denied');
});

test('owner /revoke kills the token; non-owner cannot revoke', async () => {
  const token = await issueToken(env, '6000');
  const ok = () => env.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${token}` } });
  assert.equal((await ok()).statusCode, 200);

  await webhook(env.app, msg('6000', '/revoke 6000'));
  assert.equal((await ok()).statusCode, 200, 'non-owner revoke ignored');

  await webhook(env.app, msg(OWNER, '/revoke @u6000'));
  assert.equal((await ok()).statusCode, 401);
  assert.equal((await env.store.getUser('6000')).status, 'revoked');
});

test('/status reports state', async () => {
  await webhook(env.app, msg('7000', '/status'));
  assert.match(sent('7000').pop().body.text, /no request yet/);
});

test('/healthz is open', async () => {
  const r = await env.app.inject({ url: '/healthz' });
  assert.equal(r.statusCode, 200);
});
