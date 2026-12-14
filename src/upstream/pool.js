import { createHmac } from 'node:crypto';

/**
 * Upstream API key pool: ordering, error classification, cooldowns and (optional) shared state.
 *
 * - Keys live only in memory (from env). The database only ever sees a keyed, truncated fingerprint.
 * - In-memory state is the fast path. The database is best effort and asynchronous: nothing in the
 *   request path awaits it, every call has a short timeout and a failing DB trips a circuit breaker.
 */

const DAY_MS = 24 * 3600000;
const todayUtc = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** Non-reversible id of a key: first 12 hex of HMAC-SHA256(secret derived from TOKEN_PEPPER, key). */
export function keyFingerprint(key, pepper = '') {
  const secret = createHmac('sha256', String(pepper || '')).update('zephyrgram-upstream-key-fingerprint-v1').digest();
  return createHmac('sha256', secret).update(String(key)).digest('hex').slice(0, 12);
}

// Unambiguous "this key/account has no money or quota left" (OpenAI insufficient_quota, DeepSeek "Insufficient Balance",
// OpenRouter "Insufficient credits"/"can only afford", Anthropic "credit balance is too low", one-api/new-api).
const QUOTA_HARD_RE = /insufficient[_ ]?(quota|balance|funds|credits?)|out of (credits|funds)|credit balance is too low|requires more credits|can only afford|billing[_ ]hard[_ ]limit|billing_not_active|(user|token|account) quota (is )?(not enough|exhausted|exceeded)|额度不足|余额不足/i;
// Quota wording that is ALSO used by providers for short-window rate limits (e.g. Gemini per-minute "You exceeded your current quota").
const QUOTA_SOFT_RE = /exceeded your current quota|quota (has been |was )?exceeded|quota exhausted|out of quota/i;
// Short rate-limit window (RPM/TPM/per minute): never a reason for a long cooldown.
const SHORT_WINDOW_RE = /per[ _-]?min(ute)?\b|PerMinute|\b[RT]PM\b|requests per (min|sec)|tokens per (min|sec)|per[ _-]?sec(ond)?\b/i;
// Daily allowance used up (OpenRouter free-models-per-day, Gemini PerDay): long cooldown is right.
const DAILY_RE = /per[ _-]?day\b|PerDay|daily (limit|quota)/i;
const MODERATION_RE = /flagged|moderation|content[ _-]?(policy|filter|management)|safety (system|filter)/i;
const AUTH_RE = /invalid[_ ]?api[_ ]?key|incorrect api key|api[ _-]?key (is )?(invalid|revoked|expired|disabled)|unauthori[sz]ed|authentication|account (has been |is )?(deactivated|disabled|suspended|banned)|key (has been |is )?(revoked|disabled|suspended)/i;
const NO_ACCESS_RE = /do(es)? not have access|not have permission|no access to|access to (this|the) model|not allowed to (use|access)/i;

export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.min(Math.max(Math.round(Number(v) * 1000), 1000), DAY_MS);
  const t = Date.parse(v);
  if (Number.isFinite(t)) return Math.min(Math.max(t - now, 1000), DAY_MS);
  return null;
}

/** Retry hint inside an error body: "try again in 20s", "retry in 1.5s", "retry after 2 seconds", "retryDelay": "34s", "in 6m0s". */
export function parseRetryHint(text) {
  const s = String(text || '').slice(0, 4000);
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(s)
    || /(?:try again|retry)(?: after| in)\s+~?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)(?![a-z])/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  const ms = unit.startsWith('ms') || unit.startsWith('milli') ? n : unit.startsWith('m') ? n * 60000 : n * 1000;
  return Number.isFinite(ms) ? Math.min(Math.max(Math.round(ms), 1000), DAY_MS) : null;
}

/**
 * Classify an HTTP failure.
 * Returns {cls, scope, retry, retryAfterMs}
 *  scope 'key'       -> the key is the problem: cool it down, try the next key for the same model
 *  scope 'key_model' -> this key cannot use this model (403 / 404 "no access"): cool only the (key, model) pair and try
 *                       the next key; retry=false means "do not downgrade the model either" (403 is relayed as before)
 *  scope 'model'     -> the model is the problem (404): try the next model, leave the key alone
 *  scope 'client'    -> the request is the problem (400/413/422, moderation...): relay, burn nothing
 */
export function classifyHttp(status, text = '', retryAfterHeader = null, now = Date.now()) {
  const body = String(text).slice(0, 4000);
  const retryAfterMs = parseRetryAfter(retryAfterHeader, now) ?? parseRetryHint(body);
  const hardQuota = QUOTA_HARD_RE.test(body);
  const softQuota = QUOTA_SOFT_RE.test(body) || DAILY_RE.test(body);
  const shortWindow = SHORT_WINDOW_RE.test(body) && !DAILY_RE.test(body);
  if (status === 402 || (hardQuota && [400, 403, 429].includes(status))) return { cls: 'quota', scope: 'key', retry: true, retryAfterMs };
  if (status === 429) {
    // Ordinary RPM/TPM limits are short: Retry-After or the short transient cooldown, never the 10-minute quota one.
    if (softQuota && !shortWindow) return { cls: 'quota', scope: 'key', retry: true, retryAfterMs };
    return { cls: 'rate_limit', scope: 'key', retry: true, retryAfterMs };
  }
  if (status === 401) return { cls: 'auth', scope: 'key', retry: true, retryAfterMs };
  if (status === 403) {
    if (MODERATION_RE.test(body)) return { cls: 'client_error', scope: 'client', retry: false, retryAfterMs: null };
    if (AUTH_RE.test(body)) return { cls: 'auth', scope: 'key', retry: true, retryAfterMs };
    if (softQuota && !shortWindow) return { cls: 'quota', scope: 'key', retry: true, retryAfterMs };
    return { cls: 'forbidden', scope: 'key_model', retry: false, retryAfterMs: null };
  }
  if (status === 404) {
    if (NO_ACCESS_RE.test(body)) return { cls: 'model_denied', scope: 'key_model', retry: true, retryAfterMs: null };
    return { cls: 'model_missing', scope: 'model', retry: true, retryAfterMs: null };
  }
  if (status === 408 || status >= 500) return { cls: 'server', scope: 'key', retry: true, retryAfterMs };
  return { cls: 'client_error', scope: 'client', retry: false, retryAfterMs: null };
}

const HARD = new Set(['quota', 'auth']);
export const isHardClass = (cls) => HARD.has(cls);
const SLOW = new Set(['timeout', 'network']);
export const isSlowClass = (cls) => SLOW.has(cls);
const MAX_DENIED_PAIRS = 1000;

export class KeyPool {
  /**
   * @param keys   [{label, key}] in priority order
   * @param opts   {pepper, quotaCooldownMs, authCooldownMs, transientCooldownMs, timeoutCooldownMs, keyModelCooldownMs,
   *                cooldownMaxMs, syncMs, eventsRetentionDays, eventsMaxRows, now, log}
   */
  constructor(keys, opts = {}) {
    const defined = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
    this.opts = {
      quotaCooldownMs: 600000, authCooldownMs: 6 * 3600000, transientCooldownMs: 30000, timeoutCooldownMs: 120000,
      keyModelCooldownMs: 600000, cooldownMaxMs: 6 * 3600000,
      syncMs: 15000, eventsRetentionDays: 14, eventsMaxRows: 20000, ...defined
    };
    this.now = opts.now || Date.now;
    this.log = opts.log || { warn() {}, info() {} };
    this.entries = keys.map((k, i) => ({
      index: i, label: k.label, key: k.key, provider: k.provider || '', base: k.base || '', modelMap: k.modelMap || null, fp: keyFingerprint(k.key, opts.pepper),
      disabled: false, cooldownUntil: 0, lastErrorClass: null, consecutiveFailures: 0, lastErrorAt: 0,
      day: todayUtc(this.now()), today: { success: 0, fail: 0, quota: 0 }, total: { success: 0, fail: 0, quota: 0 },
      lastUsedAt: 0, changedAt: 0, pending: { success: 0, fail: 0, quota: 0 }, dirty: false, ver: 0
    }));
    this.denied = new Map(); // `${index}|${model}` -> until: this key has no access to this model (memory only)
    this.events = [];
    this.lastActivityAt = 0; this.lastSyncAt = 0; this.lastPruneAt = 0;
    this.syncing = false;
    this.db = null;
    this.dbState = { enabled: false, connected: false, lastError: null, failures: 0, retryAt: 0 };
    this.timers = [];
    this.flushing = false;
  }

  get size() { return this.entries.length; }
  find(label) { return this.entries.find((e) => e.label === label) || null; }

  /** Replace every pool key in a text with [redacted] (defence against providers echoing keys back). */
  redact(text) {
    let out = String(text ?? '');
    for (const k of [...this.entries.map((e) => e.key), ...(this.opts.extraSecrets || [])]) if (k && k.length >= 8) out = out.split(k).join('[redacted]');
    return out;
  }

  isCooling(e, now = this.now()) { return e.cooldownUntil > now; }

  deniedUntil(e, model, now = this.now()) {
    if (model == null) return 0;
    const k = `${e.index}|${String(model).slice(0, 100)}`;
    const until = this.denied.get(k);
    if (until === undefined) return 0;
    if (until <= now) { this.denied.delete(k); return 0; }
    return until;
  }

  /**
   * Keys in the order they should be tried: usable keys in configured order, then keys without access to `model`
   * (pair cooldown), then cooled keys by earliest recovery. Admin-disabled keys are excluded entirely.
   * Cooled/denied keys are never dropped (a single-key deployment keeps working exactly as before).
   */
  order(now = this.now(), model = null) {
    const live = this.entries.filter((e) => !e.disabled);
    const cooling = (e) => this.isCooling(e, now);
    const ok = live.filter((e) => !cooling(e) && !this.deniedUntil(e, model, now));
    const denied = live.filter((e) => !cooling(e) && this.deniedUntil(e, model, now))
      .sort((a, b) => this.deniedUntil(a, model, now) - this.deniedUntil(b, model, now) || a.index - b.index);
    const cooled = live.filter(cooling).sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.index - b.index);
    return [...ok, ...denied, ...cooled];
  }

  /**
   * quota:   max(Retry-After, 10 min doubling up to 6 h): a provider saying "retry in 1 s" for an empty balance is not trusted.
   * auth:    6 h doubling (capped).
   * timeout/network: 2 min doubling up to 15 min (a hung key is remembered so later requests go straight to a healthy key).
   * other (rate_limit, server, empty_stream): Retry-After, else 30 s doubling up to 5 min.
   */
  cooldownFor(e, cls, retryAfterMs) {
    const o = this.opts;
    const n = Math.max(1, e.consecutiveFailures);
    const hard = cls === 'quota' || cls === 'auth';
    const base = cls === 'quota' ? o.quotaCooldownMs : cls === 'auth' ? o.authCooldownMs : isSlowClass(cls) ? o.timeoutCooldownMs : o.transientCooldownMs;
    const cap = hard ? o.cooldownMaxMs : Math.min(o.cooldownMaxMs, (isSlowClass(cls) ? 15 : 5) * 60000);
    const computed = Math.min(base * 2 ** Math.min(n - 1, 10), Math.max(cap, base));
    if (cls === 'quota') return Math.min(Math.max(retryAfterMs || 0, computed), DAY_MS);
    if (retryAfterMs) return Math.min(retryAfterMs, DAY_MS);
    return computed;
  }

  #touch(e) { e.dirty = true; e.ver++; }

  #roll(e, now) {
    const d = todayUtc(now);
    if (e.day !== d) { e.day = d; e.today = { success: 0, fail: 0, quota: 0 }; }
  }

  #event(e, model, outcome, status, latencyMs, now) {
    this.lastActivityAt = now;
    this.events.push({ ts: now, fp: e.fp, label: e.label, model: model ? String(model).slice(0, 100) : null, outcome, status: status || null, latencyMs: Math.max(0, Math.round(latencyMs || 0)) });
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
  }

  recordSuccess(e, { model, latencyMs, status = 200 } = {}) {
    const now = this.now();
    this.#roll(e, now);
    e.today.success++; e.total.success++; e.pending.success++;
    e.lastUsedAt = now;
    if (e.consecutiveFailures || e.cooldownUntil || e.lastErrorClass) {
      e.consecutiveFailures = 0; e.cooldownUntil = 0; e.lastErrorClass = null; e.changedAt = now;
    }
    this.#touch(e);
    this.#event(e, model, 'ok', status, latencyMs, now);
    this.#schedule();
  }

  /** Record a key-level failure and put the key on cooldown. */
  recordFailure(e, cls, { model, latencyMs, status, retryAfterMs } = {}) {
    const now = this.now();
    this.#roll(e, now);
    e.consecutiveFailures++;
    e.lastErrorClass = cls; e.lastErrorAt = now; e.lastUsedAt = now;
    e.cooldownUntil = now + this.cooldownFor(e, cls, retryAfterMs);
    e.changedAt = now;
    e.today.fail++; e.total.fail++; e.pending.fail++;
    if (cls === 'quota') { e.today.quota++; e.total.quota++; e.pending.quota++; }
    this.#touch(e);
    this.#event(e, model, cls, status, latencyMs, now);
    this.#schedule();
  }

  /** This key cannot use this model (403/404 "no access"): cool only the (key, model) pair; the key stays usable. */
  recordModelDenied(e, model, cls, { latencyMs, status } = {}) {
    const now = this.now();
    this.#roll(e, now);
    const k = `${e.index}|${String(model ?? '').slice(0, 100)}`;
    this.denied.delete(k);
    this.denied.set(k, now + this.opts.keyModelCooldownMs);
    if (this.denied.size > MAX_DENIED_PAIRS) { // model names come from clients: keep the map bounded
      for (const [key, until] of this.denied) if (until <= now) this.denied.delete(key);
      while (this.denied.size > MAX_DENIED_PAIRS) this.denied.delete(this.denied.keys().next().value);
    }
    e.lastUsedAt = now;
    e.today.fail++; e.total.fail++; e.pending.fail++;
    this.#touch(e);
    this.#event(e, model, cls, status, latencyMs, now);
    this.#schedule();
  }

  /** Event without any state change (client errors, model-level failures). */
  recordNeutral(e, outcome, { model, latencyMs, status } = {}) {
    const now = this.now();
    e.lastUsedAt = now;
    this.#event(e, model, outcome, status, latencyMs, now);
    this.#schedule();
  }

  reset(label) {
    const e = this.find(label);
    if (!e) return null;
    e.cooldownUntil = 0; e.consecutiveFailures = 0; e.lastErrorClass = null; e.changedAt = this.now(); this.#touch(e);
    for (const k of [...this.denied.keys()]) if (k.startsWith(`${e.index}|`)) this.denied.delete(k);
    this.lastActivityAt = this.now();
    this.#schedule(0);
    return e;
  }

  setDisabled(label, disabled) {
    const e = this.find(label);
    if (!e) return null;
    e.disabled = !!disabled; e.changedAt = this.now(); this.#touch(e);
    this.lastActivityAt = this.now();
    this.#schedule(0);
    return e;
  }

  view(e, now = this.now()) {
    this.#roll(e, now);
    const remaining = Math.max(0, e.cooldownUntil - now);
    return {
      label: e.label,
      fingerprint: e.fp.slice(0, 8),
      primary: e.index === 0,
      state: e.disabled ? 'disabled' : remaining > 0 ? 'cooldown' : 'ok',
      cooldown_remaining_ms: remaining,
      cooldown_until: remaining > 0 ? new Date(e.cooldownUntil).toISOString() : null,
      last_error_class: e.lastErrorClass,
      consecutive_failures: e.consecutiveFailures,
      last_used_at: e.lastUsedAt ? new Date(e.lastUsedAt).toISOString() : null,
      counters: { today: { ...e.today, day: e.day }, total: { ...e.total } }
    };
  }

  snapshot() {
    const now = this.now();
    return {
      persistence: { enabled: this.dbState.enabled, connected: this.dbState.connected, last_error: this.dbState.lastError },
      data: this.entries.map((e) => this.view(e, now))
    };
  }

  // ---------------- best-effort shared state in Postgres ----------------

  /**
   * Attach a database sink and start background hydration/sync. Never throws, never blocks the caller.
   * Neon free tier: the periodic sync only runs while there is traffic (or unsaved data), so an idle service lets
   * the Neon compute autosuspend instead of keeping it awake 24/7 (the keepalive ping never touches the DB).
   */
  attachDb(db) {
    this.db = db;
    this.dbState.enabled = true;
    void this.#bootstrap();
    const sync = setInterval(() => { if (this.#busy()) void this.#syncOnce(); }, this.opts.syncMs);
    sync.unref?.();
    this.timers.push(sync);
  }

  #hasUnsaved() { return this.events.length > 0 || this.entries.some((e) => e.dirty || e.pending.success || e.pending.fail); }
  #busy(now = this.now()) { return this.#hasUnsaved() || now - this.lastActivityAt < 4 * this.opts.syncMs; }

  async #guard(fn) {
    if (!this.db) return undefined;
    const now = this.now();
    if (this.dbState.retryAt > now) return undefined; // breaker open
    try {
      const r = await fn();
      this.dbState.connected = true; this.dbState.failures = 0; this.dbState.lastError = null;
      return r;
    } catch (err) {
      this.dbState.connected = false;
      this.dbState.failures++;
      this.dbState.lastError = String(err?.code || err?.name || 'db_error').slice(0, 40);
      this.dbState.retryAt = now + Math.min(5000 * 2 ** Math.min(this.dbState.failures - 1, 5), 120000);
      this.log.warn({ code: this.dbState.lastError, failures: this.dbState.failures }, 'upstream state db unavailable');
      return undefined;
    }
  }

  async #bootstrap() {
    // Retry until the schema exists (Neon cold start); requests are never affected.
    for (let i = 0; i < 1000 && this.db; i++) {
      const ok = await this.#guard(async () => { await this.db.init(); return true; });
      if (ok) break;
      await new Promise((r) => { const t = setTimeout(r, Math.max(1000, this.dbState.retryAt - this.now())); t.unref?.(); });
    }
    await this.#syncOnce();
  }

  /** Pull other instances' / admin changes (last writer wins on state), then push ours (counters are deltas). */
  async #syncOnce() {
    if (!this.db || this.syncing) return;
    this.syncing = true;
    try {
      const rows = await this.#guard(() => this.db.load(this.entries.map((e) => e.fp)));
      if (rows) {
        this.lastSyncAt = this.now();
        for (const r of rows) {
          const e = this.entries.find((x) => x.fp === r.fp);
          if (!e) continue;
          const ts = r.updatedAt;
          e.total = { success: Math.max(e.total.success, r.successTotal), fail: Math.max(e.total.fail, r.failTotal), quota: Math.max(e.total.quota, r.quotaTotal) };
          if (ts > e.changedAt) {
            e.disabled = r.state === 'disabled';
            e.cooldownUntil = r.cooldownUntil;
            e.lastErrorClass = r.lastErrorClass;
            e.consecutiveFailures = r.consecutiveFailures;
            e.changedAt = ts;
          }
          this.#roll(e, this.now());
          if (r.day === e.day) {
            e.today = { success: Math.max(e.today.success, r.successToday), fail: Math.max(e.today.fail, r.failToday), quota: Math.max(e.today.quota, r.quotaToday) };
          }
        }
      }
      await this.flush();
      if (rows && this.now() - this.lastPruneAt >= 6 * 3600000) { // piggybacks on a sync: never wakes an idle Neon on its own
        const pruned = await this.#guard(async () => { await this.db.prune(this.opts.eventsRetentionDays, this.opts.eventsMaxRows); return true; });
        if (pruned) this.lastPruneAt = this.now();
      }
    } finally {
      this.syncing = false;
    }
  }

  #schedule(delay = 1500) {
    if (!this.db || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      // First activity after an idle period: also pull state written meanwhile by other instances/admin.
      if (this.now() - this.lastSyncAt >= this.opts.syncMs) void this.#syncOnce(); else void this.flush();
    }, delay);
    this.flushTimer.unref?.();
  }

  async flush() {
    if (!this.db || this.flushing || this.dbState.retryAt > this.now()) return;
    this.flushing = true;
    try {
      let ok = true;
      for (const e of this.entries) {
        if (!(e.dirty || e.pending.success || e.pending.fail)) continue;
        // Snapshot: increments and state changes that happen while the write is in flight must survive it.
        const ver = e.ver;
        const delta = { ...e.pending };
        const row = {
          fp: e.fp, label: e.label, state: e.disabled ? 'disabled' : this.isCooling(e) ? 'cooldown' : 'ok',
          cooldownUntil: e.cooldownUntil, lastErrorClass: e.lastErrorClass, consecutiveFailures: e.consecutiveFailures,
          stateTs: e.changedAt || 0, lastUsedAt: e.lastUsedAt, day: e.day, delta
        };
        const wrote = await this.#guard(async () => { await this.db.upsert([row]); return true; });
        if (!wrote) { ok = false; break; }
        e.pending = { success: e.pending.success - delta.success, fail: e.pending.fail - delta.fail, quota: e.pending.quota - delta.quota };
        if (e.ver === ver) e.dirty = false;
      }
      const events = this.events.splice(0, this.events.length);
      if (events.length) {
        const wrote = await this.#guard(async () => { await this.db.insertEvents(events); return true; });
        if (!wrote) {
          this.events.unshift(...events.slice(-500)); // keep a bounded backlog for the next attempt
          if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
        }
      }
      if (!ok || this.#hasUnsaved()) this.#schedule(5000);
    } finally {
      this.flushing = false;
    }
  }

  async close() {
    this.timers.forEach(clearInterval);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    try { await Promise.race([this.flush(), new Promise((r) => setTimeout(r, 1500).unref?.())]); } catch { /* ignore */ }
    const db = this.db;
    this.db = null;
    try { await Promise.race([db?.close?.(), new Promise((r) => setTimeout(r, 2000).unref?.())]); } catch { /* ignore */ }
  }
}
