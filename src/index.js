import { loadConfig } from './config.js';
import { createStore } from './store/index.js';
import { buildApp } from './server.js';
import { startKeepalive } from './keepalive.js';
import { createMemoryStore } from './memory/pg.js';
import { UpstreamDb } from './upstream/db.js';

const config = loadConfig();
const store = createStore(config);
const memoryStore = config.memoryDatabaseUrl ? await createMemoryStore(config.memoryDatabaseUrl, { embeddings: config.embeddingsEnabled }) : null;
const state = { ready: false };
// Shared key-pool state lives in the AUTH database (never the memory DB); best effort, requests never wait for it.
const upstreamDb = config.databaseUrl && config.upstreamStateDb && config.upstreamKeys.length ? new UpstreamDb(config.databaseUrl) : null;
const app = buildApp({ config, store, memoryStore, upstreamDb, logger: true, state });
let memorySweep;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function initStoreWithRetry() {
  // Neon/Render DBs may be waking up; keep retrying while already serving /healthz.
  for (let attempt = 1; ; attempt++) {
    try {
      await store.init();
      state.ready = true;
      app.log.info({ backend: config.databaseUrl ? 'postgres' : 'json-file' }, 'store ready');
      return;
    } catch (err) {
      app.log.error({ err: err.message, attempt }, 'store init failed, retrying');
      await sleep(Math.min(2000 * attempt, 15000));
    }
  }
}

async function shutdown(signal) {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    if (memorySweep) clearInterval(memorySweep);
    if (memoryStore) await memoryStore.close();
    await store.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Bind the port first so Render's health check passes during cold start.
await app.listen({ port: config.port, host: '0.0.0.0' });
if (!config.upstreamBaseUrl || !config.upstreamKeys.length) app.log.warn('UPSTREAM_BASE_URL/UPSTREAM_API_KEY(S) not set: /v1 routes return 503');
app.log.info({ keys: config.upstreamKeys.map((k) => k.label), shared_state: !!upstreamDb }, 'upstream key pool');
if (!config.botEnabled) app.log.info('Telegram bot disabled (set BOT_TOKEN, OWNER_TELEGRAM_ID and WEBHOOK_SECRET to enable)');
if (!config.adminEnabled) app.log.info('Admin API disabled (set ADMIN_SECRET, min 32 chars, to enable)');
if (!config.botEnabled && !config.adminEnabled) app.log.warn('Neither the bot nor the admin API is enabled: no way to mint API tokens');
startKeepalive(config, app.log);
initStoreWithRetry();
if (memoryStore) void (async () => {
  for (let attempt = 1; ; attempt++) {
    try {
      await memoryStore.init();
      await memoryStore.purgeExpired();
      memorySweep = setInterval(() => {
        memoryStore.purgeExpired().catch(() => app.log.warn('memory_cleanup_failed'));
        if (!memoryStore.styleReady) memoryStore.initStyle().catch(() => app.log.warn('memory_style_initialization_failed'));
      }, 3600000);
      memorySweep.unref();
      app.log.info({ style: memoryStore.styleReady, trigram: memoryStore.trgm, embeddings: memoryStore.embeddingStorage() }, 'memory_storage_ready');
      if (!memoryStore.styleReady) setTimeout(() => memoryStore.initStyle().catch(() => app.log.warn('memory_style_initialization_failed')), 15000).unref();
      return;
    } catch {
      app.log.warn({ attempt }, 'memory_storage_initialization_failed');
      await sleep(Math.min(2000 * attempt, 15000));
    }
  }
})();

