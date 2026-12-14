import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { timingSafeEqual } from 'node:crypto';
import { Bot, TelegramClient } from './bot.js';
import { RateLimiter } from './ratelimit.js';
import { hashToken } from './tokens.js';
import { registerAdmin } from './admin.js';
import { validateConfig } from './config.js';
import { todayUtc } from './store/shape.js';
import { registerMemory } from './memory/routes.js';
import { MemoryError } from './memory/validation.js';
import { embeddingInput, parseEmbeddings } from './memory/style.js';
import { KeyPool, classifyHttp, isHardClass, isSlowClass } from './upstream/pool.js';
import { BEST_OF_ID, isBestOf, candidateProblems, heuristicPick, buildJudgeMessages, parseJudgeAnswer, shuffle, textOf, formalLimits } from './bestof.js';

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

const textLen = (c) => {
  if (typeof c === 'string') return c.length;
  if (Array.isArray(c)) return c.reduce((n, p) => n + (typeof p?.text === 'string' ? p.text.length : 0), 0);
  return 0;
};
const IMAGE_CHARS = 1500; // fixed budget charge per image part (base64 payloads are never counted)
const isImagePart = (p) => p && typeof p === 'object' && p.type === 'image_url';
const hasImages = (messages) => messages.some((m) => Array.isArray(m?.content) && m.content.some(isImagePart));
const imageCount = (messages) =>
  messages.reduce((n, m) => n + (Array.isArray(m?.content) ? m.content.filter(isImagePart).length : 0), 0);
const promptChars = (messages) => messages.reduce((n, m) => n + textLen(m?.content), 0) + IMAGE_CHARS * imageCount(messages);
const completionChars = (json) =>
  Array.isArray(json?.choices) ? json.choices.reduce((n, c) => n + textLen(c?.message?.content) + textLen(c?.text), 0) : 0;

/** Counts delta.content characters in an SSE byte stream without altering it. */
function sseCounter() {
  const dec = new TextDecoder();
  let buf = '';
  let chars = 0;
  const line = (l) => {
    if (!l.startsWith('data:')) return;
    const d = l.slice(5).trim();
    if (!d || d === '[DONE]') return;
    try {
      for (const c of JSON.parse(d).choices || []) chars += textLen(c?.delta?.content) + textLen(c?.text);
    } catch { /* ignore non-JSON lines */ }
  };
  return {
    push(chunk) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(line);
    },
    end() { if (buf) line(buf); return chars; }
  };
}

const errBody = (message, type = 'invalid_request_error', code = null) => ({ error: { message, type, code } });

/**
 * Build the Fastify app. `store` must already be (or become) initialised;
 * pass `state.ready=false` initially to get graceful 503s during cold start.
 */
export function buildApp({ config, store, memoryStore = null, upstreamDb = null, logger = false, logStream = null, state = { ready: true } }) {
  validateConfig(config); // throws on unsafe config (e.g. short ADMIN_SECRET) so the server refuses to start
  const app = Fastify({
    logger: logger === false ? false : { level: config.logLevel, ...(logStream ? { stream: logStream } : {}) }, // default req logs: method+url only, no bodies/headers
    bodyLimit: config.maxBodyBytes,
    trustProxy: true
  });

  // Upstream key pool: keys stay in memory only; optional shared state in Postgres is best effort (never awaited by requests).
  const extras = config.extraUpstreams || [];
  const extraOwner = new Map(); // model alias -> provider name
  for (const u of extras) for (const m of Object.keys(u.models)) extraOwner.set(m, u.name);
  const baseOf = (e) => e.base || config.upstreamBaseUrl;
  // A model listed by an extra provider is served only by that provider's keys; every other model by the primary keys.
  const usable = (e, model) => {
    const owner = extraOwner.get(model);
    return (owner ? e.provider === owner : !e.provider) && !!baseOf(e);
  };
  const poolKeys = [...(config.upstreamKeys || []),
    ...extras.flatMap((u) => u.keys.map((k) => ({ ...k, provider: u.name, base: u.baseUrl, modelMap: u.models })))];
  const keyPool = new KeyPool(poolKeys, {
    pepper: config.tokenPepper,
    quotaCooldownMs: config.keyQuotaCooldownMs, authCooldownMs: config.keyAuthCooldownMs,
    transientCooldownMs: config.keyTransientCooldownMs, cooldownMaxMs: config.keyCooldownMaxMs,
    timeoutCooldownMs: config.keyTimeoutCooldownMs, keyModelCooldownMs: config.keyModelCooldownMs,
    syncMs: config.upstreamStateSyncMs, eventsRetentionDays: config.upstreamEventsRetentionDays,
    eventsMaxRows: config.upstreamEventsMaxRows, log: app.log,
    extraSecrets: config.sttDedicatedKey ? [config.sttApiKey] : []
  });
  if (upstreamDb) keyPool.attachDb(upstreamDb);
  app.addHook('onClose', async () => { await keyPool.close(); });

  const tokenLimiter = new RateLimiter(config.rateLimitPerMin);
  const failLimiter = new RateLimiter(20); // failed auth attempts per IP per minute
  app.addHook('onClose', async () => {
    tokenLimiter.close();
    failLimiter.close();
  });

  // CORS: off unless CORS_ORIGINS is set.
  if (config.corsOrigins.length) {
    app.addHook('onRequest', async (req, reply) => {
      const origin = req.headers.origin;
      if (origin && (config.corsOrigins.includes('*') || config.corsOrigins.includes(origin))) {
        reply.header('access-control-allow-origin', config.corsOrigins.includes('*') ? '*' : origin);
        reply.header('vary', 'origin');
        reply.header('access-control-allow-headers', 'authorization, content-type, x-zephyr-account-id');
        reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }
      if (req.method === 'OPTIONS') return reply.code(204).send();
    });
  }

  app.get('/healthz', async () => ({ ok: true, ready: state.ready,
    ...(memoryStore ? { memory: { enabled: config.memoryEnabled === true, ready: memoryStore.ready === true } } : {}) }));
  app.get('/', async () => ({ name: 'zephyrgram-ai', ready: state.ready }));

  // Everything except health requires the store to be ready (cold start / DB wake-up).
  app.addHook('preHandler', async (req, reply) => {
    if (!state.ready && !req.url.startsWith('/healthz') && req.url !== '/') {
      return reply.code(503).header('retry-after', '5').send(errBody('Service is starting, retry shortly', 'server_error', 'starting'));
    }
  });

  async function authenticateToken(req, reply, billable) {
    const ip = req.ip;
    const header = req.headers.authorization || '';
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    const reject = (code, message) => {
      const r = failLimiter.take(ip);
      if (!r.ok) return reply.code(429).header('retry-after', String(r.retryAfterSec)).send(errBody('Too many attempts', 'rate_limit_error'));
      return reply.code(code).send(errBody(message, 'authentication_error', 'invalid_api_key'));
    };
    if (!m) return reject(401, 'Missing bearer token');

    const rec = await store.getTokenByHash(hashToken(m[1], config.tokenPepper));
    if (!rec) return reject(401, 'Invalid API token');

    const perMin = rec.rateLimitPerMin || config.rateLimitPerMin;
    const rl = tokenLimiter.take(rec.id, Date.now(), perMin);
    reply.header('x-ratelimit-limit', String(perMin));
    if (!rl.ok) {
      return reply.code(429).header('retry-after', String(rl.retryAfterSec)).send(errBody('Rate limit exceeded', 'rate_limit_error', 'rate_limit_exceeded'));
    }

    // Optional per-token daily caps (UTC day).
    const day = todayUtc();
    const usedReq = rec.dailyDay === day ? rec.dailyRequests : 0;
    const usedChars = rec.dailyDay === day ? rec.dailyChars : 0;
    const overReq = rec.dailyLimit && usedReq >= rec.dailyLimit;
    const overChars = rec.dailyCharBudget && usedChars >= rec.dailyCharBudget;
    if (billable && (overReq || overChars)) {
      const now = new Date();
      const secsToMidnight = Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000));
      return reply.code(429).header('retry-after', String(secsToMidnight)).send(
        overReq
          ? errBody('Daily request limit reached', 'rate_limit_error', 'daily_limit_exceeded')
          : errBody('Daily character budget reached', 'rate_limit_error', 'daily_budget_exceeded')
      );
    }

    try {
      if (billable) await store.touchToken(rec.id, day);
    } catch (err) {
      req.log.warn({ err: err.message }, 'usage tracking failed');
    }
    req.tokenRecord = rec;
    req.usageDay = day;
  }

  const authenticate = (req, reply) => authenticateToken(req, reply, true);
  // Memory never calls a model: authenticate and rate-limit it without consuming AI usage.
  const authenticateMemory = (req, reply) => authenticateToken(req, reply, false);

  /** Add prompt+completion characters to the token's daily budget counter (best effort). */
  async function trackChars(req, n) {
    if (!req.tokenRecord || !(n > 0)) return;
    try {
      await store.addChars(req.tokenRecord.id, req.usageDay, n);
    } catch (err) {
      req.log.warn({ err: err.message }, 'usage tracking failed');
    }
  }

  const upstreamReady = () => keyPool.size > 0 && (!!config.upstreamBaseUrl || extras.length > 0);

  function upstreamConfigured(reply) {
    if (!upstreamReady()) {
      reply.code(503).send(errBody('Upstream is not configured', 'server_error', 'upstream_not_configured'));
      return false;
    }
    return true;
  }

  const upstreamHeaders = (entry) => ({
    authorization: `Bearer ${entry.key}`,
    'content-type': 'application/json'
  });

  const noKeysAvailable = (reply) =>
    reply.code(503).send(errBody('All upstream keys are disabled', 'server_error', 'upstream_keys_disabled'));

  // ---- Model fallback ("first available") ----
  const unhealthy = new Map(); // model -> cooldown-until (ms epoch); in-memory only
  const isUnhealthy = (m, now = Date.now()) => {
    const until = unhealthy.get(m);
    if (until === undefined) return false;
    if (until <= now) { unhealthy.delete(m); return false; }
    return true;
  };
  const markUnhealthy = (m) => {
    if (!(config.modelCooldownMs > 0)) return;
    const now = Date.now();
    if (unhealthy.size >= 1000) for (const [k, until] of unhealthy) if (until <= now) unhealthy.delete(k); // model names come from clients
    if (unhealthy.size >= 1000) unhealthy.delete(unhealthy.keys().next().value);
    unhealthy.set(m, now + config.modelCooldownMs);
  };

  /** [requested or default] + MODEL_FALLBACKS, deduped; recently failed models are tried last. */
  function buildChain(requested, vision = false) {
    const req = typeof requested === 'string' ? requested.trim() : '';
    let chain;
    if (vision) {
      // Image requests only go to VISION_MODELS; the requested model leads if it is one of them.
      chain = [...new Set([...(config.visionModels.includes(req) ? [req] : []), ...config.visionModels])];
    } else {
      const lc = req.toLowerCase();
      const first = !req || lc === 'auto' || lc === 'auto-vision' ? config.defaultModel : req;
      chain = [...new Set([first, ...config.modelFallbacks])];
    }
    const healthy = chain.filter((m) => !isUnhealthy(m));
    return [...healthy, ...chain.filter((m) => isUnhealthy(m))];
  }

  // Failures worth trying another model for; 400/401/403/422 etc. are the client's/our problem and are relayed.
  const retriableStatus = (s) => s >= 500 || s === 429 || s === 404 || s === 408;

  /**
   * One upstream attempt with one key. Resolves {ok:true, json} | {ok:true, reader, first} |
   * {ok:false, retry, scope, cls, status?, text?, retryAfterMs?, reason}.
   * The timer covers headers plus the whole body (non-stream) or the first chunk (stream).
   */
  async function attempt(entry, payload, stream, timeoutMs, ctl, path = '/chat/completions') {
    const timer = setTimeout(() => ctl.abort(new Error('upstream timeout')), timeoutMs);
    try {
      const upstreamModel = entry.modelMap?.[payload.model];
      const res = await fetch(baseOf(entry) + path, {
        method: 'POST',
        headers: { ...upstreamHeaders(entry), accept: stream ? 'text/event-stream' : 'application/json' },
        body: JSON.stringify(upstreamModel ? { ...payload, model: upstreamModel } : payload),
        signal: ctl.signal
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const c = classifyHttp(res.status, text, res.headers.get('retry-after'));
        return { ok: false, ...c, status: res.status, text, reason: `status_${res.status}` };
      }
      if (!stream) return { ok: true, json: await res.json() };
      const reader = res.body.getReader();
      const first = await reader.read();
      if (first.done) return { ok: false, retry: true, scope: 'key', cls: 'empty_stream', reason: 'empty_stream' };
      return { ok: true, reader, first: first.value };
    } catch (err) {
      const timeout = /timeout/i.test(err?.message || '');
      return { ok: false, retry: true, scope: 'key', cls: timeout ? 'timeout' : 'network', reason: timeout ? 'timeout' : 'network_error' };
    } finally {
      clearTimeout(timer);
    }
  }

  function relayFail(f, reply) {
    if (f?.status) {
      let body;
      try { body = JSON.parse(keyPool.redact(f.text)); } catch { body = null; }
      const status = f.status >= 400 && f.status < 600 ? f.status : 502;
      return reply.code(status).send(body?.error ? body : errBody(`Upstream error (${f.status})`, 'upstream_error'));
    }
    // A timeout is answered with a status the Android client does not retry (it retries 502/503/504 three times,
    // each up to 60 s): the plugin decides about the next try instead of the request tripling here.
    if (f?.cls === 'timeout') return reply.code(500).send(errBody('Upstream did not answer in time', 'upstream_error', 'upstream_timeout'));
    return reply.code(502).send(errBody('Upstream unreachable', 'upstream_error', 'upstream_unreachable'));
  }

  app.get('/v1/models', { preHandler: authenticate }, async (req, reply) => {
    if (!upstreamConfigured(reply)) return;
    const virtual = { id: 'auto', object: 'model', created: 0, owned_by: 'zephyrgram-ai' };
    const virtuals = [virtual, { ...virtual, id: 'auto-vision' }, { ...virtual, id: BEST_OF_ID }];
    const virtualIds = new Set(virtuals.map((v) => v.id));
    const deadline = Date.now() + config.upstreamTimeoutMs;
    const extraModels = [...extraOwner].map(([id, owner]) => ({ id, object: 'model', created: 0, owned_by: owner }));
    const keys = config.upstreamBaseUrl ? keyPool.order().filter((e) => !e.provider) : [];
    for (let i = 0; i < keys.length; i++) {
      const entry = keys[i];
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(new Error('upstream timeout')), i === keys.length - 1 ? remaining : Math.min(config.upstreamAttemptTimeoutMs, remaining));
      const t0 = Date.now();
      try {
        const res = await fetch(config.upstreamBaseUrl + '/models', { headers: upstreamHeaders(entry), signal: ctl.signal });
        if (res.ok) {
          const json = await res.json();
          keyPool.recordSuccess(entry, { model: '/models', latencyMs: Date.now() - t0 });
          if (json && Array.isArray(json.data)) {
            return reply.send({ ...json, data: [...virtuals, ...json.data.filter((m) => !virtualIds.has(m?.id)), ...extraModels] });
          }
          return reply.send(json);
        }
        const text = await res.text().catch(() => '');
        const c = classifyHttp(res.status, text, res.headers.get('retry-after'));
        if (c.scope === 'key') keyPool.recordFailure(entry, c.cls, { model: '/models', latencyMs: Date.now() - t0, status: res.status, retryAfterMs: c.retryAfterMs });
        else keyPool.recordNeutral(entry, c.cls, { model: '/models', latencyMs: Date.now() - t0, status: res.status });
        if (!c.retry && c.scope !== 'key_model') break;
      } catch (err) {
        const cls = /timeout/i.test(err?.message || '') ? 'timeout' : 'network';
        keyPool.recordFailure(entry, cls, { model: '/models', latencyMs: Date.now() - t0 });
        req.log.warn({ reason: cls }, 'upstream /models failed');
      } finally {
        clearTimeout(timer);
      }
    }
    // Fallback so clients still see the default model.
    return reply.send({ object: 'list', data: [...virtuals, { id: config.defaultModel, object: 'model', created: 0, owned_by: 'zephyrgram-ai' }, ...extraModels] });
  });

  /** Abort scope for upstream attempts: closing it aborts its in-flight attempts and its children. */
  const newScope = (parent = null) => {
    const sc = { closed: false, active: new Set(), children: new Set() };
    if (parent) { parent.children.add(sc); if (parent.closed) sc.closed = true; }
    return sc;
  };
  const closeScope = (sc, reason) => {
    sc.closed = true;
    for (const c of sc.active) c.abort(reason);
    for (const ch of sc.children) closeScope(ch, reason);
  };

  /**
   * One request through a model chain with key failover. For each model (preferred first), every key (healthy first,
   * cooled last) before downgrading the model. A closed scope (client gone, best-of cut) stops it without blaming a key.
   * opts: shared.hardFailed (keys that hit quota/auth during THIS client request), fail (failure carried in from an
   * earlier phase), soft (a timeout is not held against the key or model: used for the judge's short budget),
   * path (upstream endpoint, default /chat/completions; /embeddings for the memory style layer).
   * Resolves {result, used, fail, noKeys}.
   */
  async function runChain(req, scope, body, chain, stream, deadline, opts = {}) {
    let fail = opts.fail || null;
    let used = null;
    let result = null;
    const hardFailed = opts.shared?.hardFailed || new Set(); // keys that hit quota/auth during THIS request: pointless to retry on another model
    const slowKeys = new Set(); // keys that timed out / were unreachable during THIS request: not given a 2nd budget while another key is left
    models: for (let i = 0; i < chain.length && !scope.closed; i++) {
      const model = chain[i];
      const lastModel = i === chain.length - 1;
      let keys = keyPool.order(undefined, model).filter((k) => !hardFailed.has(k) && usable(k, model));
      if (keys.length === 0 && i < chain.length - 1) continue; // no key for this model's provider: try the next model
      if (keys.length === 0) {
        if (!fail) return { noKeys: true, fail: null, result: null, used: null };
        break;
      }
      const responsive = keys.filter((k) => !slowKeys.has(k));
      if (responsive.length) keys = responsive;
      let modelFailed = false;
      let downgrade = false; // false after the loop = only "this key may not use this model" (403): relay, as before
      for (let j = 0; j < keys.length && !scope.closed; j++) {
        const entry = keys[j];
        const last = lastModel && j === keys.length - 1;
        const remaining = deadline - Date.now();
        if (remaining <= 0 && fail) break models;
        // Non-final attempts get the short per-attempt budget; the final one gets whatever is left of the overall budget.
        const budget = last ? Math.max(remaining, 1) : Math.max(1, Math.min(config.upstreamAttemptTimeoutMs, remaining));
        const ctl = new AbortController();
        scope.active.add(ctl);
        const t0 = Date.now();
        let r;
        try { r = await attempt(entry, { ...body, model }, stream, budget, ctl, opts.path); } finally { scope.active.delete(ctl); }
        const latencyMs = Date.now() - t0;
        if (r.ok) {
          used = model; result = r; unhealthy.delete(model);
          keyPool.recordSuccess(entry, { model, latencyMs });
          break models;
        }
        if (scope.closed) break models;
        fail = r;
        if (r.scope === 'client') { // 400/413/422...: the request is wrong; do not burn other keys or models
          keyPool.recordNeutral(entry, r.cls, { model, latencyMs, status: r.status });
          break models;
        }
        if (r.scope === 'model') { // e.g. 404 model not found: the key is fine, try the next model
          keyPool.recordNeutral(entry, r.cls, { model, latencyMs, status: r.status });
          modelFailed = true; downgrade = true;
          req.log.warn({ model, reason: r.reason, status: r.status, next: chain[i + 1] }, 'model fallback');
          break;
        }
        if (r.scope === 'key_model') { // 403/404 "no access to this model" with this key: cool the pair only, try the next key
          keyPool.recordModelDenied(entry, model, r.cls, { latencyMs, status: r.status });
          if (r.retry) downgrade = true;
          req.log.warn({ model, key: entry.label, reason: r.reason, status: r.status, class: r.cls }, 'key has no access to model');
          continue;
        }
        if (opts.soft && r.cls === 'timeout') { // short side budget ran out: says nothing about the key or the model
          keyPool.recordNeutral(entry, r.cls, { model, latencyMs });
          slowKeys.add(entry);
          downgrade = true;
          req.log.warn({ model, key: entry.label, reason: r.reason }, 'side request timed out');
          continue;
        }
        keyPool.recordFailure(entry, r.cls, { model, latencyMs, status: r.status, retryAfterMs: r.retryAfterMs });
        if (isHardClass(r.cls)) hardFailed.add(entry);
        if (isSlowClass(r.cls)) slowKeys.add(entry);
        modelFailed = true; downgrade = true;
        req.log.warn({ model, key: entry.label, reason: r.reason, status: r.status, class: r.cls }, j < keys.length - 1 ? 'key failover' : 'all keys failed for model');
      }
      if (!downgrade) break; // every key was refused this model with 403: relay that (no model downgrade, as with one key before)
      if (modelFailed) markUnhealthy(model);
      if (modelFailed && !lastModel) req.log.warn({ model, next: chain[i + 1] }, 'model fallback');
    }
    return { result, used, fail, noKeys: false };
  }

  const sumUsage = (jsons) => {
    const out = {};
    for (const j of jsons) {
      for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        const v = j?.usage?.[k];
        if (Number.isFinite(v)) out[k] = (out[k] || 0) + v;
      }
    }
    return Object.keys(out).length ? out : null;
  };
  const firstChoice = (json) => {
    const c = Array.isArray(json?.choices) ? json.choices[0] : null;
    return { text: textOf(c?.message?.content ?? c?.text), finish: c?.finish_reason ?? null };
  };
  const sendBestOf = async (req, reply, json, chars, usageOf, info) => {
    const usage = sumUsage(usageOf);
    reply.header('x-zephyr-model', info.model).header('x-best-of', info.model).header('x-best-of-mode', info.mode)
      .header('x-best-of-picked-by', info.picked_by);
    // Codes only, never text: "model:code+code,model:code".
    if (info.rejected.length) reply.header('x-best-of-rejected', info.rejected.map((x) => `${x.model}:${x.problems.join('+')}`).join(','));
    if (info.judge) reply.header('x-best-of-judge', info.judge);
    await trackChars(req, chars);
    const { usage: _upstreamUsage, ...rest } = json && typeof json === 'object' ? json : {};
    return reply.code(200).send({ ...rest, model: BEST_OF_ID, ...(usage ? { usage } : {}), best_of: info });
  };

  /**
   * Virtual model "best-of" (non-stream only). BEST_OF_MODELS answer in parallel (each with key failover, no model
   * fallback) under BEST_OF_TIMEOUT_MS minus the judge's reserve; once one has given a usable answer, the others get
   * BEST_OF_GRACE_MS more. Deterministic filters reject bad candidates; with 2+ survivors the judge (temperature 0, shuffled candidates
   * as JSON data, BEST_OF_JUDGE_TIMEOUT_MS) picks one, else / on judge failure a heuristic does. Every answered call
   * (candidates and judge) is charged to the token's character budget. No message text is ever logged.
   */
  async function runBestOf(req, reply, scope, body, inChars) {
    const t0 = Date.now();
    const total = config.bestOfTimeoutMs;
    const candDeadline = t0 + total - Math.min(config.bestOfJudgeTimeoutMs, Math.floor(total / 3));
    const shared = { hardFailed: new Set() };
    const models = config.bestOfModels;
    const limits = formalLimits(body.messages, body); // formal length limits: counted, never enforced by cutting
    const scopes = models.map(() => newScope(scope));
    const done = models.map(() => false);
    let grace = null;
    const outs = await Promise.all(models.map(async (model, i) => {
      const out = await runChain(req, scopes[i], body, [model], false, candDeadline, { shared });
      done[i] = true;
      let cand = null;
      if (out.result) {
        const { text, finish } = firstChoice(out.result.json);
        const completionTokens = out.result.json?.usage?.completion_tokens;
        cand = { model, json: out.result.json, text,
          problems: candidateProblems(text, { messages: body.messages, finishReason: finish, limits, completionTokens }) };
      }
      // The first usable answer starts the grace period: slower candidates get BEST_OF_GRACE_MS more, then are dropped.
      if (cand && cand.problems.length === 0 && !grace) {
        grace = setTimeout(() => scopes.forEach((sc, k) => { if (!done[k]) closeScope(sc, new Error('best-of grace')); }), config.bestOfGraceMs);
      }
      return { model, cand, ...out };
    }));
    clearTimeout(grace);
    for (const sc of scopes) scope.children.delete(sc);
    if (scope.closed) return reply.code(499).send();

    const cands = outs.filter((o) => o.cand).map((o) => o.cand);
    const usageOf = cands.map((c) => c.json);
    let chars = cands.reduce((n, c) => n + inChars + completionChars(c.json), 0);
    // Diagnostics without any text: who picked (judge | heuristic | filters | fallback), the judge's outcome
    // (null = not called), filter rejections as problem codes and the formal limits that were applied (numbers).
    const info = { model: null, mode: null, picked_by: null, judge: null, candidates: models.length, answered: cands.length, passed: 0,
      rejected: cands.filter((c) => c.problems.length).map((c) => ({ model: c.model, problems: c.problems })),
      ...(Object.keys(limits).length ? { limits } : {}) };

    if (cands.length === 0) {
      // Every candidate failed: the ordinary error / model fallback path (MODEL_FALLBACKS not already tried).
      if (outs.every((o) => o.noKeys)) return noKeysAvailable(reply);
      const fails = outs.map((o) => o.fail).filter(Boolean);
      const client = fails.find((f) => f.scope === 'client');
      let fail = client || fails.find((f) => f.cls === 'timeout') || fails.at(-1) || null;
      const chain = client ? [] : buildChain(models[0]).filter((m) => !models.includes(m));
      if (chain.length) {
        req.log.warn({ next: chain[0] }, 'best-of: every candidate failed, model fallback');
        const r = await runChain(req, scope, body, chain, false, t0 + config.upstreamTimeoutMs, { shared, fail });
        if (r.result) {
          return sendBestOf(req, reply, r.result.json, inChars + completionChars(r.result.json), [r.result.json], { ...info, model: r.used, mode: 'fallback', picked_by: 'fallback' });
        }
        if (scope.closed) return reply.code(499).send();
        fail = r.fail || fail;
      }
      req.log.warn({ answered: 0, candidates: models.length }, 'best-of: no candidate answered');
      return relayFail(fail, reply);
    }

    const passed = cands.filter((c) => c.problems.length === 0);
    info.passed = passed.length;
    let pick;
    if (passed.length === 1) {
      pick = passed[0]; info.mode = 'single'; info.picked_by = 'filters';
    } else if (passed.length === 0) {
      // Every candidate was rejected (e.g. all over a hard length limit): still answer, with the least bad one, uncut.
      pick = cands[heuristicPick(cands)]; info.mode = 'rejected'; info.picked_by = 'heuristic';
    } else {
      const order = shuffle(passed);
      const messages = buildJudgeMessages(body.messages, order.map((c) => c.text), { limits });
      const judgeScope = newScope(scope);
      const deadline = Math.min(Date.now() + config.bestOfJudgeTimeoutMs, t0 + total);
      const r = await runChain(req, judgeScope, { model: config.bestOfJudge, messages, temperature: 0, stream: false },
        [config.bestOfJudge], false, deadline, { shared, soft: true });
      scope.children.delete(judgeScope);
      if (scope.closed) return reply.code(499).send();
      let n = null;
      if (r.result) {
        chars += promptChars(messages) + completionChars(r.result.json);
        usageOf.push(r.result.json);
        n = parseJudgeAnswer(firstChoice(r.result.json).text, order.length);
      }
      if (n) {
        pick = order[n - 1]; info.mode = 'judge'; info.picked_by = 'judge'; info.judge = 'ok';
      } else {
        pick = passed[heuristicPick(passed)]; info.mode = 'heuristic'; info.picked_by = 'heuristic';
        info.judge = r.result ? 'bad_answer' : r.noKeys ? 'no_keys' : (r.fail?.reason || 'failed');
        req.log.warn({ reason: info.judge }, 'best-of: judge failed, heuristic choice');
      }
    }
    info.model = pick.model;
    req.log.info({ model: info.model, mode: info.mode, judge: info.judge, answered: info.answered, passed: info.passed,
      rejected: info.rejected.map((x) => `${x.model}:${x.problems.join('+')}`) }, 'best-of');
    return sendBestOf(req, reply, pick.json, chars, usageOf, info);
  }

  // ---- Memory style layer: embeddings and on-demand digests through the same key pool and failover ----
  /** Daily cap already reached by the token (memory routes authenticate without consuming AI usage). */
  const dailyCapReached = (rec) => {
    const day = todayUtc();
    if (!rec) return null;
    if (rec.dailyLimit && (rec.dailyDay === day ? rec.dailyRequests : 0) >= rec.dailyLimit) return 'daily_limit_exceeded';
    if (rec.dailyCharBudget && (rec.dailyDay === day ? rec.dailyChars : 0) >= rec.dailyCharBudget) return 'daily_budget_exceeded';
    return null;
  };
  
  /**
   * Embeds texts (cut to 2000 characters) in batches of EMBEDDING_BATCH_SIZE, each with EMBEDDING_TIMEOUT_MS and key
   * failover. Never throws: {vectors (null entries where a batch failed) | null, status}. Embedded characters are charged
   * to the token's character budget like a best-of judge call; the request counter is not touched. No text is logged.
   */
  async function embedTexts(req, texts) {
    if (!config.embeddingsEnabled) return { vectors: null, status: 'disabled' };
    if (!upstreamReady()) return { vectors: null, status: 'unavailable' };
    if (dailyCapReached(req.tokenRecord)) return { vectors: null, status: 'skipped_quota' };
    const inputs = texts.map((t) => embeddingInput(t));
    const vectors = new Array(inputs.length).fill(null);
    const scope = newScope();
    let chars = 0;
    let failed = false;
    for (let i = 0; i < inputs.length && !failed; i += config.embeddingBatchSize) {
      const batch = inputs.slice(i, i + config.embeddingBatchSize);
      const r = await runChain(req, scope, { input: batch, encoding_format: 'float' }, [config.embeddingModel], false,
        Date.now() + config.embeddingTimeoutMs, { path: '/embeddings' });
      const parsed = r.result ? parseEmbeddings(r.result.json, batch.length) : null;
      if (!parsed) {
        failed = true;
        req.log.warn({ reason: r.noKeys ? 'no_keys' : r.result ? 'bad_response' : (r.fail?.reason || 'failed') }, 'embeddings unavailable');
        break;
      }
      parsed.forEach((v, j) => { vectors[i + j] = v; });
      chars += batch.reduce((n, t) => n + t.length, 0);
    }
    await trackChars(req, chars);
    const got = vectors.filter(Boolean).length;
    return got ? { vectors, status: got === vectors.length ? 'used' : 'partial' } : { vectors: null, status: 'unavailable' };
  }

  /** One digest completion (DIGEST_MODEL, then MODEL_FALLBACKS) within DIGEST_TIMEOUT_MS; counted like a chat request. */
  async function digestCompletion(req, messages) {
    const cap = dailyCapReached(req.tokenRecord);
    if (cap) throw new MemoryError(cap, 429);
    if (!upstreamReady()) throw new MemoryError('upstream_not_configured', 503);
    try { await store.touchToken(req.tokenRecord.id, req.usageDay); } catch (err) { req.log.warn({ err: err.message }, 'usage tracking failed'); }
    const chain = [...new Set([config.digestModel, ...config.modelFallbacks])];
    const r = await runChain(req, newScope(), { messages, temperature: 0.2, stream: false }, chain, false, Date.now() + config.digestTimeoutMs);
    if (!r.result) {
      req.log.warn({ reason: r.noKeys ? 'no_keys' : (r.fail?.reason || 'failed') }, 'digest generation failed');
      throw new MemoryError(r.noKeys ? 'upstream_keys_disabled' : 'digest_failed', r.noKeys ? 503 : 502);
    }
    await trackChars(req, promptChars(messages) + completionChars(r.result.json));
    return { text: firstChoice(r.result.json).text, model: r.used };
  }

  app.post('/v1/chat/completions', { preHandler: authenticate, bodyLimit: config.maxChatBodyBytes }, async (req, reply) => {
    if (!upstreamConfigured(reply)) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send(errBody('Body must be a JSON object'));
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return reply.code(400).send(errBody('"messages" must be a non-empty array', 'invalid_request_error', 'invalid_messages'));
    }
    const inChars = promptChars(body.messages);
    const stream = body.stream === true;
    const vision = hasImages(body.messages);
    if (vision && config.visionModels.length === 0) {
      return reply.code(400).send(errBody('This server has no vision-capable models configured (VISION_MODELS is empty); remove the image parts.', 'invalid_request_error', 'vision_not_supported'));
    }

    const scope = newScope();
    const onClose = () => {
      if (reply.raw.writableFinished) return;
      closeScope(scope, new Error('client closed'));
    };
    reply.raw.on('close', onClose);

    const bestOf = isBestOf(body.model);
    if (bestOf && !stream && !vision) {
      try { return await runBestOf(req, reply, scope, body, inChars); } finally { reply.raw.off('close', onClose); }
    }
    // best-of with stream=true goes to its first model the ordinary way; with images to VISION_MODELS.
    const chain = buildChain(bestOf ? config.bestOfModels[0] : body.model, vision);
    const deadline = Date.now() + config.upstreamTimeoutMs;
    const { result, used, fail, noKeys } = await runChain(req, scope, body, chain, stream, deadline);
    if (noKeys) return noKeysAvailable(reply);
    const clientClosed = scope.closed;

    if (!result) {
      if (clientClosed) return reply.code(499).send();
      return relayFail(fail, reply);
    }
    reply.header('x-zephyr-model', used);

    if (!stream) {
      await trackChars(req, inChars + completionChars(result.json));
      return reply.code(200).send(result.json);
    }

    // Streaming: first chunk already received; pipe SSE through untouched.
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-zephyr-model': used
    });
    const counter = sseCounter();
    // Backpressure wait that also ends when the client goes away (a destroyed socket never emits 'drain').
    const drained = () => new Promise((r) => {
      const done = () => { raw.off('drain', done); raw.off('close', done); r(); };
      raw.once('drain', done); raw.once('close', done);
    });
    try {
      let chunk = result.first;
      while (chunk && !raw.destroyed) {
        counter.push(chunk);
        if (!raw.write(chunk)) await drained();
        if (raw.destroyed) break;
        const n = await result.reader.read();
        chunk = n.done ? null : n.value;
      }
    } catch (err) {
      req.log.warn({ reason: scope.closed ? 'client_closed' : 'upstream_interrupted' }, 'stream interrupted');
      if (!raw.destroyed) raw.write(`data: ${JSON.stringify(errBody('Upstream stream interrupted', 'upstream_error'))}\n\n`);
    } finally {
      reply.raw.off('close', onClose);
      result.reader.cancel().catch(() => {}); // releases the upstream connection if we stopped early (client gone)
      if (!raw.destroyed) raw.end();
      await trackChars(req, inChars + counter.end());
    }
  });

  // ---- Speech-to-text: POST /v1/audio/transcriptions (multipart) -> STT_BASE_URL ----
  const STT_CHARS = 1000; // fixed budget charge per transcription request
  app.register(multipart, { limits: { fileSize: config.maxAudioBytes, files: 1, fields: 10, fieldSize: 10000 } });
  app.post('/v1/audio/transcriptions', { preHandler: authenticate, bodyLimit: config.maxAudioBytes + 256 * 1024 }, async (req, reply) => {
    if (!config.sttBaseUrl || !config.sttApiKey) {
      return reply.code(503).send(errBody('Speech-to-text is not configured', 'server_error', 'stt_not_configured'));
    }
    if (!req.isMultipart()) {
      return reply.code(400).send(errBody('Expected multipart/form-data with a "file" field', 'invalid_request_error', 'invalid_content_type'));
    }
    let file = null;
    const fields = {};
    for await (const p of req.parts()) {
      if (p.type === 'file') {
        if (p.fieldname !== 'file' || file) { p.file.resume(); continue; }
        const buf = await p.toBuffer(); // throws 413 when over MAX_AUDIO_BYTES
        file = { buf, name: p.filename || 'audio', type: p.mimetype || 'application/octet-stream' };
      } else if (typeof p.value === 'string') {
        fields[p.fieldname] = p.value;
      }
    }
    if (!file || file.buf.length === 0) {
      return reply.code(400).send(errBody('"file" is required', 'invalid_request_error', 'missing_file'));
    }
    const form = new FormData();
    form.append('file', new Blob([file.buf], { type: file.type }), file.name);
    form.append('model', config.sttModel);
    form.append('response_format', 'json');
    if (fields.language) form.append('language', fields.language);
    if (fields.prompt) form.append('prompt', fields.prompt);

    const ctl = new AbortController();
    const onClose = () => { if (!reply.raw.writableFinished) ctl.abort(new Error('client closed')); };
    reply.raw.on('close', onClose);
    const deadline = Date.now() + config.upstreamTimeoutMs;
    // A dedicated STT_API_KEY is used alone; otherwise STT shares the chat key pool (same ordering and cooldowns).
    const candidates = config.sttDedicatedKey ? [{ key: config.sttApiKey, dedicated: true }] : keyPool.order(undefined, 'stt').filter((e) => !e.provider);
    if (candidates.length === 0) return noKeysAvailable(reply);
    let res = null;
    let failure = null;
    for (let i = 0; i < candidates.length && !ctl.signal.aborted; i++) {
      const entry = candidates[i];
      const remaining = deadline - Date.now();
      if (remaining <= 0 && failure) break;
      // Each attempt gets its own controller so a per-attempt timeout does not poison the next key.
      const attemptCtl = new AbortController();
      const timer = setTimeout(() => attemptCtl.abort(new Error('upstream timeout')), i === candidates.length - 1 ? Math.max(remaining, 1) : Math.max(1, Math.min(config.upstreamAttemptTimeoutMs, remaining)));
      const onAbort = () => attemptCtl.abort(ctl.signal.reason);
      ctl.signal.addEventListener('abort', onAbort, { once: true });
      const t0 = Date.now();
      try {
        const r = await fetch(config.sttBaseUrl + '/audio/transcriptions', {
          method: 'POST', headers: { authorization: `Bearer ${entry.key}` }, body: form, signal: attemptCtl.signal
        });
        if (r.ok) { res = r; if (!entry.dedicated) keyPool.recordSuccess(entry, { model: 'stt', latencyMs: Date.now() - t0 }); break; }
        const text = await r.text().catch(() => '');
        const c = classifyHttp(r.status, text, r.headers.get('retry-after'));
        failure = { status: r.status, text };
        if (entry.dedicated) break;
        if (c.scope === 'key') keyPool.recordFailure(entry, c.cls, { model: 'stt', latencyMs: Date.now() - t0, status: r.status, retryAfterMs: c.retryAfterMs });
        else if (c.scope === 'key_model') keyPool.recordModelDenied(entry, 'stt', c.cls, { latencyMs: Date.now() - t0, status: r.status });
        else keyPool.recordNeutral(entry, c.cls, { model: 'stt', latencyMs: Date.now() - t0, status: r.status });
        if (c.scope !== 'key' && c.scope !== 'key_model') break; // client error / unknown model: other keys would not help
      } catch (err) {
        const timeout = /timeout/i.test(err?.message || '');
        if (!entry.dedicated) keyPool.recordFailure(entry, timeout ? 'timeout' : 'network', { model: 'stt', latencyMs: Date.now() - t0 });
        failure = failure && failure.status ? failure : null;
        req.log.warn({ reason: timeout ? 'timeout' : 'network_error' }, 'stt upstream failed');
      } finally {
        clearTimeout(timer);
        ctl.signal.removeEventListener('abort', onAbort);
      }
    }
    if (!res) {
      if (failure?.status) return relayFail(failure, reply);
      return reply.code(502).send(errBody('Speech-to-text upstream unreachable', 'upstream_error', 'upstream_unreachable'));
    }
    let json;
    try { json = await res.json(); } catch { json = null; }
    if (!json || typeof json.text !== 'string') {
      return reply.code(502).send(errBody('Invalid response from speech-to-text upstream', 'upstream_error', 'bad_upstream_response'));
    }
    await trackChars(req, STT_CHARS);
    return reply.code(200).send({ text: json.text });
  });

  // Telegram bot: OPTIONAL. Routes exist only when BOT_TOKEN, OWNER_TELEGRAM_ID and WEBHOOK_SECRET are all set.
  let bot = null;
  if (config.botEnabled) {
    const tg = new TelegramClient({ botToken: config.botToken, apiBase: config.telegramApiBase });
    bot = new Bot({ config, store, tg, log: app.log });
    app.post('/telegram/webhook', async (req, reply) => {
      if (!safeEq(req.headers['x-telegram-bot-api-secret-token'] || '', config.webhookSecret)) {
        return reply.code(401).send({ ok: false });
      }
      await bot.handleUpdate(req.body || {});
      return { ok: true };
    });
  }

  // Owner admin API: OPTIONAL. Routes exist only when ADMIN_SECRET is set.
  if (config.adminEnabled) registerAdmin(app, { config, store, keyPool });
  registerMemory(app, { config, memoryStore, authenticate: authenticateMemory, ai: { embed: embedTexts, digest: digestCompletion } });

  app.setNotFoundHandler((req, reply) => reply.code(404).send(errBody('Not found', 'invalid_request_error', 'not_found')));
  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err: err.message }, 'unhandled error');
    reply.code(status).send(errBody(status === 500 ? 'Internal error' : err.message, status === 500 ? 'server_error' : 'invalid_request_error'));
  });

  app.decorate('bot', bot);
  return app;
}

