import pg from 'pg';
import { publicToken } from './shape.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS zg_users (
  tg_id TEXT PRIMARY KEY,
  username TEXT,
  name TEXT,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS zg_tokens (
  id TEXT PRIMARY KEY,
  tg_id TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS zg_tokens_tg_id_idx ON zg_tokens (tg_id);
-- admin API migration (idempotent; admin-minted tokens have no Telegram owner)
ALTER TABLE zg_tokens ALTER COLUMN tg_id DROP NOT NULL;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS label TEXT;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS rate_limit_per_min INTEGER;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS daily_limit INTEGER;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS daily_char_budget BIGINT;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS request_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS daily_day TEXT;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS daily_requests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE zg_tokens ADD COLUMN IF NOT EXISTS daily_chars BIGINT NOT NULL DEFAULT 0;
-- extra Telegram accounts one token may act for (memory account assertion)
CREATE TABLE IF NOT EXISTS zg_token_accounts (
  token_id TEXT NOT NULL REFERENCES zg_tokens(id) ON DELETE CASCADE,
  tg_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (token_id, tg_id)
);
`;

const iso = (d) => (d ? d.toISOString() : null);
const num = (v) => (v == null ? null : Number(v));
const rowToToken = (r) => publicToken({
  id: r.id, tgId: r.tg_id, createdAt: iso(r.created_at), revokedAt: iso(r.revoked_at),
  label: r.label, note: r.note, rateLimitPerMin: r.rate_limit_per_min, dailyLimit: r.daily_limit,
  dailyCharBudget: num(r.daily_char_budget), lastUsedAt: iso(r.last_used_at), requestCount: Number(r.request_count),
  dailyDay: r.daily_day, dailyRequests: r.daily_requests, dailyChars: Number(r.daily_chars)
});

const PATCH_COLS = {
  label: 'label', note: 'note', rateLimitPerMin: 'rate_limit_per_min',
  dailyLimit: 'daily_limit', dailyCharBudget: 'daily_char_budget'
};

const rowToUser = (r) => ({
  tgId: r.tg_id,
  username: r.username,
  name: r.name,
  status: r.status,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString()
});

export class PgStore {
  constructor(connectionString) {
    // Neon/Render external URLs carry sslmode=require, which pg honours.
    this.pool = new pg.Pool({ connectionString, max: 4, idleTimeoutMillis: 20_000, connectionTimeoutMillis: 15_000 });
    this.pool.on('error', () => {}); // idle client errors (e.g. Neon suspend) must not crash the process
  }

  async init() {
    await this.pool.query(SCHEMA);
  }

  async getUser(tgId) {
    const { rows } = await this.pool.query('SELECT * FROM zg_users WHERE tg_id=$1', [String(tgId)]);
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async putUser(u) {
    await this.pool.query(
      `INSERT INTO zg_users (tg_id, username, name, status) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tg_id) DO UPDATE SET username=$2, name=$3, status=$4, updated_at=now()`,
      [String(u.tgId), u.username ?? null, u.name ?? null, u.status]
    );
  }

  async listUsers() {
    const { rows } = await this.pool.query('SELECT * FROM zg_users ORDER BY created_at');
    return rows.map(rowToUser);
  }

  async addToken({ id, tgId = null, hash, label = null, note = null, rateLimitPerMin = null, dailyLimit = null, dailyCharBudget = null }) {
    await this.pool.query(
      `INSERT INTO zg_tokens (id, tg_id, hash, label, note, rate_limit_per_min, daily_limit, daily_char_budget)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, tgId == null ? null : String(tgId), hash, label, note, rateLimitPerMin, dailyLimit, dailyCharBudget]
    );
  }

  async getTokenByHash(hash) {
    const { rows } = await this.pool.query('SELECT * FROM zg_tokens WHERE hash=$1 AND revoked_at IS NULL', [hash]);
    return rows[0] ? this.#withAccounts(rows[0]) : null;
  }

  async getToken(id) {
    const { rows } = await this.pool.query('SELECT * FROM zg_tokens WHERE id=$1', [id]);
    return rows[0] ? this.#withAccounts(rows[0]) : null;
  }

  async #withAccounts(row) {
    const { rows } = await this.pool.query('SELECT tg_id FROM zg_token_accounts WHERE token_id=$1 ORDER BY tg_id', [row.id]);
    return { ...rowToToken(row), accountIds: rows.map((r) => r.tg_id) };
  }

  async listTokens() {
    const { rows } = await this.pool.query('SELECT * FROM zg_tokens ORDER BY created_at DESC');
    return rows.map(rowToToken);
  }

  async updateToken(id, patch) {
    const sets = [];
    const vals = [id];
    for (const [k, col] of Object.entries(PATCH_COLS)) {
      if (k in patch) { vals.push(patch[k]); sets.push(`${col}=$${vals.length}`); }
    }
    if (!sets.length) return this.getToken(id);
    const { rows } = await this.pool.query(`UPDATE zg_tokens SET ${sets.join(', ')} WHERE id=$1 RETURNING *`, vals);
    return rows[0] ? rowToToken(rows[0]) : null;
  }

  async revokeToken(id) {
    const { rows } = await this.pool.query('UPDATE zg_tokens SET revoked_at=COALESCE(revoked_at, now()) WHERE id=$1 RETURNING *', [id]);
    return rows[0] ? rowToToken(rows[0]) : null;
  }

  async touchToken(id, day) {
    await this.pool.query(
      `UPDATE zg_tokens SET last_used_at=now(), request_count=request_count+1,
         daily_requests = CASE WHEN daily_day=$2 THEN daily_requests+1 ELSE 1 END,
         daily_chars = CASE WHEN daily_day=$2 THEN daily_chars ELSE 0 END,
         daily_day=$2
       WHERE id=$1`,
      [id, day]
    );
  }

  async addChars(id, day, n) {
    if (!(n > 0)) return;
    await this.pool.query('UPDATE zg_tokens SET daily_chars=daily_chars+$3 WHERE id=$1 AND daily_day=$2', [id, day, Math.floor(n)]);
  }

  async revokeUserTokens(tgId) {
    const r = await this.pool.query('UPDATE zg_tokens SET revoked_at=now() WHERE tg_id=$1 AND revoked_at IS NULL', [String(tgId)]);
    return r.rowCount;
  }

  async close() {
    await this.pool.end();
  }
}
