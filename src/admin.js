import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { generateToken, hashToken } from './tokens.js';
import { RateLimiter } from './ratelimit.js';
import { todayUtc } from './store/shape.js';

const errBody = (message, type = 'invalid_request_error', code = null) => ({ error: { message, type, code } });

/** Constant-time compare that also hides the secret's length (compares fixed-size digests). */
export function secretEquals(a, b) {
  const x = createHash('sha256').update(String(a)).digest();
  const y = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(x, y);
}

/** Public JSON view of a token record. Never contains the token or its hash. */
export function tokenJson(t, today = todayUtc()) {
  const sameDay = t.dailyDay === today;
  return {
    id: t.id,
    label: t.label,
    note: t.note,
    created_at: t.createdAt,
    last_used_at: t.lastUsedAt,
    request_count: t.requestCount,
    revoked: !!t.revokedAt,
    revoked_at: t.revokedAt,
    rate_limit_per_min: t.rateLimitPerMin,
    daily_limit: t.dailyLimit,
    daily_char_budget: t.dailyCharBudget,
    daily_requests_today: sameDay ? t.dailyRequests : 0,
    daily_chars_today: sameDay ? t.dailyChars : 0,
    source: t.tgId ? 'telegram' : 'admin',
    telegram_id: t.tgId
  };
}

const intField = (v, max) => Number.isSafeInteger(v) && v >= 1 && v <= max;

/** Validate admin input. `partial` = PATCH (every field optional, at least one required). */
function parseInput(body, partial) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Body must be a JSON object' };
  const out = {};

  if ('label' in body || !partial) {
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!label || label.length > 100) return { error: '"label" is required (1-100 characters)' };
    out.label = label;
  }
  if ('note' in body) {
    if (body.note !== null && (typeof body.note !== 'string' || body.note.length > 500)) return { error: '"note" must be a string up to 500 characters or null' };
    out.note = body.note;
  }
  const limits = [
    ['rate_limit_per_min', 'rateLimitPerMin', 100_000],
    ['daily_limit', 'dailyLimit', 1_000_000_000],
    ['daily_char_budget', 'dailyCharBudget', 1_000_000_000_000]
  ];
  for (const [key, prop, max] of limits) {
    if (!(key in body)) continue;
    if (body[key] !== null && !intField(body[key], max)) return { error: `"${key}" must be a positive integer (<= ${max}) or null` };
    out[prop] = body[key];
  }
  if (partial && Object.keys(out).length === 0) {
    return { error: 'Nothing to update: send label, note, rate_limit_per_min, daily_limit and/or daily_char_budget' };
  }
  return { value: out };
}

/**
 * Registers /admin/* routes. Only call when config.adminSecret is set; when it is not, the
 * routes do not exist at all (plain 404), so the admin API is effectively disabled.
 */
export function registerAdmin(app, { config, store, keyPool = null }) {
  // Brute-force protection: after 10 failures/minute from one IP, even the correct secret is refused until the window resets.
  const failLimiter = new RateLimiter(10);
  app.addHook('onClose', async () => failLimiter.close());

  async function adminAuth(req, reply) {
    const ip = req.ip;
    const lock = failLimiter.blocked(ip);
    if (lock.blocked) {
      return reply.code(429).header('retry-after', String(lock.retryAfterSec)).send(errBody('Too many attempts', 'rate_limit_error'));
    }
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!m || !secretEquals(m[1], config.adminSecret)) {
      const r = failLimiter.take(ip);
      if (!r.ok) return reply.code(429).header('retry-after', String(r.retryAfterSec)).send(errBody('Too many attempts', 'rate_limit_error'));
      return reply.code(401).header('www-authenticate', 'Bearer').send(errBody('Invalid admin credentials', 'authentication_error', 'invalid_admin_secret'));
    }
  }

  const notFound = (reply) => reply.code(404).send(errBody('Token not found', 'invalid_request_error', 'token_not_found'));

  app.register(async (admin) => {
    admin.addHook('preHandler', adminAuth);
    admin.addHook('onSend', async (req, reply) => { reply.header('cache-control', 'no-store'); });

    admin.post('/tokens', async (req, reply) => {
      const { value, error } = parseInput(req.body, false);
      if (error) return reply.code(400).send(errBody(error));
      const token = generateToken();
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      await store.addToken({ id, hash: hashToken(token, config.tokenPepper), createdAt, note: null, ...value });
      const rec = await store.getToken(id);
      // The plaintext token is returned exactly once, here. Only its hash is stored.
      return reply.code(201).send({ ...tokenJson(rec), token });
    });

    admin.get('/tokens', async () => {
      const today = todayUtc();
      const list = await store.listTokens();
      list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return { object: 'list', data: list.map((t) => tokenJson(t, today)) };
    });

    admin.get('/tokens/:id', async (req, reply) => {
      const rec = await store.getToken(req.params.id);
      return rec ? tokenJson(rec) : notFound(reply);
    });

    admin.patch('/tokens/:id', async (req, reply) => {
      const { value, error } = parseInput(req.body, true);
      if (error) return reply.code(400).send(errBody(error));
      const rec = await store.updateToken(req.params.id, value);
      return rec ? tokenJson(rec) : notFound(reply);
    });

    admin.delete('/tokens/:id', async (req, reply) => {
      const rec = await store.revokeToken(req.params.id);
      return rec ? { id: rec.id, revoked: true, revoked_at: rec.revokedAt } : notFound(reply);
    });

    // ---- Upstream key pool (never exposes keys; only label, fingerprint prefix, state and counters) ----
    if (keyPool) {
      const keyNotFound = (reply) => reply.code(404).send(errBody('Upstream key not found', 'invalid_request_error', 'upstream_key_not_found'));
      admin.get('/upstream', async () => ({ object: 'list', ...keyPool.snapshot() }));
      for (const [action, fn] of [
        ['reset', (l) => keyPool.reset(l)],
        ['disable', (l) => keyPool.setDisabled(l, true)],
        ['enable', (l) => keyPool.setDisabled(l, false)]
      ]) {
        admin.post(`/upstream/:label/${action}`, async (req, reply) => {
          const e = fn(req.params.label);
          return e ? keyPool.view(e) : keyNotFound(reply);
        });
      }
    }
  }, { prefix: '/admin' });
}
