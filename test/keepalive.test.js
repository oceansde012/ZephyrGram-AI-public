import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { keepaliveTarget, startKeepalive } from '../src/keepalive.js';

const cfg = (env) => loadConfig(env);
const logs = () => { const l = { warns: [], infos: [] }; return { l, log: { warn: (...a) => l.warns.push(a), info: (...a) => l.infos.push(a) } }; };

test('keepalive target: RENDER_EXTERNAL_URL / KEEPALIVE_URL, off for localhost, KEEPALIVE=false or unset', () => {
  assert.equal(keepaliveTarget(cfg({})), null);
  assert.equal(keepaliveTarget(cfg({ RENDER_EXTERNAL_URL: 'https://x.onrender.com/' })), 'https://x.onrender.com/healthz');
  assert.equal(keepaliveTarget(cfg({ RENDER_EXTERNAL_URL: 'https://a.com', KEEPALIVE_URL: 'https://b.com' })), 'https://b.com/healthz');
  assert.equal(keepaliveTarget(cfg({ KEEPALIVE_URL: 'http://localhost:8080' })), null);
  assert.equal(keepaliveTarget(cfg({ KEEPALIVE_URL: 'http://127.0.0.1:8080' })), null);
  assert.equal(keepaliveTarget(cfg({ KEEPALIVE_URL: 'not a url' })), null);
  assert.equal(keepaliveTarget(cfg({ RENDER_EXTERNAL_URL: 'https://x.onrender.com', KEEPALIVE: 'false' })), null);
  assert.equal(cfg({}).keepaliveIntervalMs, 600000);
});

test('keepalive pings /healthz on the interval; failures are logged without secrets and never throw', async () => {
  const urls = [];
  let fail = false;
  const fetchImpl = async (url) => { urls.push(url); if (fail) throw new Error('boom'); return { ok: true, status: 200 }; };
  const { l, log } = logs();
  const ka = startKeepalive(cfg({ RENDER_EXTERNAL_URL: 'https://x.onrender.com', KEEPALIVE_INTERVAL_MS: '20' }), log, fetchImpl);
  try {
    await new Promise((r) => setTimeout(r, 90));
    assert.ok(urls.length >= 2);
    assert.ok(urls.every((u) => u === 'https://x.onrender.com/healthz'));
    fail = true;
    await ka.tick();
    assert.equal(l.warns.at(-1)[0].err, 'boom');
  } finally { ka.stop(); }
  assert.equal(startKeepalive(cfg({}), log, fetchImpl), null);
  assert.equal(ka.timer.hasRef(), false);
});
