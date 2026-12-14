import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountPrincipal } from '../src/memory/validation.js';
import { JsonStore } from '../src/store/json.js';

const H = 'x-zephyr-account-id';
const rec = { id: 't', tgId: '2000', accountIds: ['3000', '4000'] };

test('account header equal to tg_id is accepted', () => {
  assert.equal(accountPrincipal(rec, { [H]: '2000' }), '2000');
});
test('account header listed in accountIds is accepted and returned as the namespace', () => {
  assert.equal(accountPrincipal(rec, { [H]: '3000' }), '3000');
  assert.equal(accountPrincipal(rec, { [H]: '4000' }), '4000');
});
test('unlisted account header is rejected with 403 memory_account_mismatch', () => {
  assert.throws(() => accountPrincipal(rec, { [H]: '5000' }), e => e.code === 'memory_account_mismatch' && e.statusCode === 403);
});
test('missing or malformed header is rejected with memory_account_required', () => {
  for (const headers of [{}, { [H]: '' }, { [H]: '0' }, { [H]: '3000,4000' }]) {
    assert.throws(() => accountPrincipal(rec, headers), e => e.code === 'memory_account_required' && e.statusCode === 400);
  }
});
test('tokens without a list behave as before', () => {
  const plain = { id: 'p', tgId: '2000' };
  assert.equal(accountPrincipal(plain, { [H]: '2000' }), '2000');
  assert.throws(() => accountPrincipal(plain, { [H]: '3000' }), e => e.code === 'memory_account_mismatch');
  assert.throws(() => accountPrincipal({ id: 'p', tgId: '2000', accountIds: [] }, { [H]: '3000' }), e => e.code === 'memory_account_mismatch');
});
test('linked accounts do not help a token without a Telegram owner', () => {
  assert.throws(() => accountPrincipal({ id: 's', tgId: null, accountIds: ['3000'] }, { [H]: '3000' }), e => e.statusCode === 403);
});
test('json store returns accountIds on lookup and defaults to an empty list', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'zg-')), 'db.json');
  const store = new JsonStore(file); await store.init();
  await store.addToken({ id: 'a', tgId: '2000', hash: 'ha' });
  await store.addToken({ id: 'b', tgId: '2000', hash: 'hb' });
  assert.deepEqual((await store.getTokenByHash('ha')).accountIds, []);
  store.data.tokens.find(t => t.id === 'b').accountIds = ['3000'];
  assert.deepEqual((await store.getTokenByHash('hb')).accountIds, ['3000']);
  assert.equal((await store.getTokenByHash('hb')).hash, undefined);
  await store.close();
});
