import { parseBestOfModels } from './bestof.js';

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const MIN_ADMIN_SECRET_LENGTH = 32;

const LABEL_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,31})=(.+)$/;
export const UPSTREAM_KEY_SLOTS = [2, 3, 4, 5, 6, 7, 8, 9];

/**
 * Parses the upstream key pool, in this order: UPSTREAM_API_KEY (primary, legacy), UPSTREAM_API_KEYS
 * (comma/newline separated `label=key` or plain `key`), then the numbered variables UPSTREAM_API_KEY_2,
 * UPSTREAM_API_KEYS_2, ... _9 (`numbered` = [[slot, raw], ...]; each holds a plain key or `label=key`).
 * A plain key gets the label `keyN`: N is its position in the pool, or the slot number for a numbered variable
 * (UPSTREAM_API_KEYS_2 -> key2). Duplicate keys are dropped; labels are made unique (`key2-2`).
 * Returns [{label, key}]. Keys exist only in memory; they are never logged or stored.
 */
export function parseUpstreamKeys(single = '', list = '', numbered = []) {
  const out = [];
  const seen = new Set();
  const labels = new Set();
  const add = (label, key, fallback) => {
    key = (key || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const base = (label || '').trim() || fallback || `key${out.length + 1}`;
    let l = base;
    for (let n = 2; labels.has(l); n++) l = `${base}-${n}`;
    labels.add(l);
    out.push({ label: l, key });
  };
  const addList = (raw, fallback) => {
    for (const part0 of String(raw || '').split(/[,\n\r]+/)) {
      const part = part0.trim();
      if (!part) continue;
      const m = LABEL_RE.exec(part);
      // "abc==" is a base64-padded plain key, not label "abc" with key "=".
      if (m && /[^=]/.test(m[2])) add(m[1], m[2], fallback); else add('', part, fallback);
    }
  };
  add('', single);
  addList(list);
  for (const [slot, raw] of numbered) addList(raw, `key${slot}`);
  return out;
}

/**
 * Extra upstream providers (direct free tiers, other gateways). EXTRA_UPSTREAMS is JSON:
 * [{"name":"groq","base_url":"https://api.groq.com/openai/v1","models":{"alias":"provider-model-id"}}] ("models" may also be
 * an array of ids that need no renaming). Keys are never in the JSON: they come from EXTRA_KEY_<NAME> (comma/newline
 * separated, `label=key` allowed), NAME = upper-cased, non-alphanumerics -> "_". Providers without keys are skipped.
 * A model alias listed here is served only by its provider; any other model goes to the primary upstream.
 */
export function parseExtraUpstreams(raw = '', env = {}) {
  const text = String(raw || '').trim();
  if (!text) return [];
  let list;
  try { list = JSON.parse(text); } catch { throw new Error('EXTRA_UPSTREAMS is not valid JSON'); }
  if (!Array.isArray(list)) throw new Error('EXTRA_UPSTREAMS must be a JSON array');
  const out = [];
  const names = new Set();
  const owned = new Set();
  for (const u of list) {
    const name = String(u?.name || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name) || names.has(name)) throw new Error(`EXTRA_UPSTREAMS: bad or duplicate name "${name}"`);
    const baseUrl = String(u?.base_url || '').trim().replace(/\/+$/, '');
    if (!/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])/.test(baseUrl)) throw new Error(`EXTRA_UPSTREAMS "${name}": base_url must be https`);
    const models = {};
    const src = Array.isArray(u?.models) ? Object.fromEntries(u.models.map((m) => [m, m])) : (u?.models || {});
    for (const [alias, id] of Object.entries(src)) {
      if (!alias || typeof id !== 'string' || !id) throw new Error(`EXTRA_UPSTREAMS "${name}": bad model entry`);
      if (owned.has(alias)) throw new Error(`EXTRA_UPSTREAMS: model "${alias}" is listed twice`);
      owned.add(alias);
      models[alias] = id;
    }
    if (!Object.keys(models).length) throw new Error(`EXTRA_UPSTREAMS "${name}": no models`);
    names.add(name);
    const keys = parseUpstreamKeys('', env[`EXTRA_KEY_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`], [])
      .map((k, i) => ({ label: `${name}-${/^key\d+$/.test(k.label) ? 'key' + (i + 1) : k.label}`, key: k.key }));
    if (keys.length) out.push({ name, baseUrl, models, keys });
  }
  return out;
}

export function loadConfig(env = process.env) {
  const numbered = UPSTREAM_KEY_SLOTS.flatMap((n) => [[n, env[`UPSTREAM_API_KEY_${n}`]], [n, env[`UPSTREAM_API_KEYS_${n}`]]]);
  const upstreamKeys = parseUpstreamKeys(env.UPSTREAM_API_KEY, env.UPSTREAM_API_KEYS, numbered);
  const cfg = {
    port: int(env.PORT, 8080),
    upstreamBaseUrl: (env.UPSTREAM_BASE_URL || '').replace(/\/+$/, ''),
    upstreamKeys,
    extraUpstreams: parseExtraUpstreams(env.EXTRA_UPSTREAMS, env),
    upstreamApiKey: upstreamKeys[0]?.key || '', // primary key (kept for backward compatibility)
    keyQuotaCooldownMs: int(env.UPSTREAM_KEY_QUOTA_COOLDOWN_MS, 600000),
    keyAuthCooldownMs: int(env.UPSTREAM_KEY_AUTH_COOLDOWN_MS, 6 * 3600000),
    keyTransientCooldownMs: int(env.UPSTREAM_KEY_TRANSIENT_COOLDOWN_MS, 30000),
    keyTimeoutCooldownMs: int(env.UPSTREAM_KEY_TIMEOUT_COOLDOWN_MS, 120000),
    keyModelCooldownMs: int(env.UPSTREAM_KEY_MODEL_COOLDOWN_MS, 600000),
    keyCooldownMaxMs: int(env.UPSTREAM_KEY_COOLDOWN_MAX_MS, 6 * 3600000),
    upstreamStateSyncMs: int(env.UPSTREAM_STATE_SYNC_MS, 15000),
    upstreamEventsRetentionDays: int(env.UPSTREAM_EVENTS_RETENTION_DAYS, 14),
    upstreamEventsMaxRows: int(env.UPSTREAM_EVENTS_MAX_ROWS, 20000),
    upstreamStateDb: String(env.UPSTREAM_STATE_DB || '').toLowerCase() !== 'false',
    defaultModel: env.DEFAULT_MODEL || 'gpt-4o-mini',
    upstreamTimeoutMs: int(env.UPSTREAM_TIMEOUT_MS, 50000),
    upstreamAttemptTimeoutMs: int(env.UPSTREAM_ATTEMPT_TIMEOUT_MS, 30000),
    modelFallbacks: [...new Set((env.MODEL_FALLBACKS || '').split(',').map((s) => s.trim()).filter(Boolean))],
    modelCooldownMs: int(env.MODEL_COOLDOWN_MS, 60000),
    bestOfModels: parseBestOfModels(env.BEST_OF_MODELS),
    bestOfJudge: (env.BEST_OF_JUDGE || '').trim(),
    bestOfTimeoutMs: int(env.BEST_OF_TIMEOUT_MS, 45000),
    bestOfJudgeTimeoutMs: int(env.BEST_OF_JUDGE_TIMEOUT_MS, 8000),
    bestOfGraceMs: int(env.BEST_OF_GRACE_MS, 8000),
    botToken: env.BOT_TOKEN || '',
    ownerId: env.OWNER_TELEGRAM_ID ? String(env.OWNER_TELEGRAM_ID).trim() : '',
    webhookSecret: env.WEBHOOK_SECRET || '',
    telegramApiBase: (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, ''),
    databaseUrl: env.DATABASE_URL || '',
    memoryEnabled: env.MEMORY_ENABLED === 'true',
    memoryDatabaseUrl: (env.MEMORY_DATABASE_URL || '').trim(),
    // Style layer (memory stage 2): retrieval only, never fine-tuning. Off unless MEMORY_ENABLED is on too.
    embeddingsEnabled: env.EMBEDDINGS_ENABLED === 'true',
    embeddingModel: (env.EMBEDDING_MODEL || '').trim() || 'Qwen3-Embedding-8B',
    embeddingTimeoutMs: int(env.EMBEDDING_TIMEOUT_MS, 15000),
    embeddingBatchSize: Math.min(int(env.EMBEDDING_BATCH_SIZE, 32), 64),
    styleRetentionDays: Math.min(int(env.STYLE_RETENTION_DAYS, 90), 365),
    digestModel: (env.DIGEST_MODEL || '').trim(),
    digestTimeoutMs: int(env.DIGEST_TIMEOUT_MS, 30000),
    dataFile: env.DATA_FILE || './data/db.json',
    tokenPepper: env.TOKEN_PEPPER || '',
    rateLimitPerMin: int(env.RATE_LIMIT_PER_MIN, 30),
    maxBodyBytes: int(env.MAX_BODY_BYTES, 1024 * 1024),
    maxChatBodyBytes: int(env.MAX_CHAT_BODY_BYTES, 8 * 1024 * 1024),
    sttBaseUrl: (env.STT_BASE_URL || env.UPSTREAM_BASE_URL || '').replace(/\/+$/, ''),
    sttApiKey: env.STT_API_KEY || upstreamKeys[0]?.key || '',
    sttDedicatedKey: !!env.STT_API_KEY, // false -> STT reuses the whole upstream key pool
    sttModel: env.STT_MODEL || 'whisper-1',
    maxAudioBytes: int(env.MAX_AUDIO_BYTES, 3 * 1024 * 1024),
    visionModels: [...new Set((env.VISION_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean))],
    corsOrigins: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    adminSecret: env.ADMIN_SECRET || '',
    logLevel: env.LOG_LEVEL || 'info',
    keepaliveUrl: (env.KEEPALIVE_URL || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, ''),
    keepaliveIntervalMs: int(env.KEEPALIVE_INTERVAL_MS, 600000),
    keepaliveDisabled: String(env.KEEPALIVE || '').toLowerCase() === 'false'
  };
  // The Telegram bot is optional: it is only active when fully configured.
  cfg.bestOfJudge = cfg.bestOfJudge || cfg.bestOfModels[0];
  cfg.digestModel = cfg.digestModel || cfg.bestOfModels[0] || cfg.defaultModel;
  cfg.botEnabled = !!(cfg.botToken && cfg.ownerId && cfg.webhookSecret);
  cfg.adminEnabled = !!cfg.adminSecret;
  return cfg;
}

/** Throws on unsafe configuration. Called when the app is built (i.e. at startup). */
export function validateConfig(config) {
  if (config.memoryEnabled && !config.memoryDatabaseUrl) throw new Error('MEMORY_DATABASE_URL is required when memory is enabled');
  if (config.memoryDatabaseUrl && config.memoryDatabaseUrl === config.databaseUrl) {
    throw new Error('Chat memory requires a dedicated database separate from the auth/task database');
  }
  if (config.adminSecret && config.adminSecret.length < MIN_ADMIN_SECRET_LENGTH) {
    throw new Error(`ADMIN_SECRET is too short: use at least ${MIN_ADMIN_SECRET_LENGTH} characters (e.g. openssl rand -base64 48)`);
  }
}

