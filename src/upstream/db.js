import { readFileSync } from 'node:fs';
import pg from 'pg';

const DDL = readFileSync(new URL('../../migrations/003_upstream_keys.sql', import.meta.url), 'utf8');

const withTimeout = (p, ms) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('db timeout'), { code: 'DB_TIMEOUT' })), ms); t.unref?.(); })])
    .finally(() => clearTimeout(t));
};

/**
 * Postgres sink for KeyPool state. Uses its own pool of ONE connection on the AUTH database (DATABASE_URL), so it
 * can never starve token auth queries and adds at most one connection on Neon. SSL comes from the URL
 * (`sslmode=require` on Neon), exactly like src/store/pg.js. Nothing in the request path awaits this class.
 *
 * Timeouts: connect 5 s (Neon cold start), statement_timeout 3 s on the server, and a local timeout of 9 s that is
 * longer than both, so a write the client gives up on has almost always been cancelled by the server (a retried
 * counter delta is then not counted twice).
 */
export class UpstreamDb {
  constructor(connectionString, { queryTimeoutMs = 9000, pool = null } = {}) {
    this.timeoutMs = queryTimeoutMs;
    this.pool = pool || new pg.Pool({
      connectionString, max: 1, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 5000, statement_timeout: 3000, allowExitOnIdle: true
    });
    this.pool.on('error', () => {}); // idle client dropped (Neon suspend / network): must not crash the process
  }

  q(text, params, ms = this.timeoutMs) { return withTimeout(this.pool.query(text, params), ms); }

  async init() { await this.q(DDL, undefined, 15_000); }

  async load(fps) {
    if (!fps.length) return [];
    const { rows } = await this.q(
      `SELECT fingerprint, state, cooldown_until, last_error_class, consecutive_failures, day::text AS day,
              success_today, fail_today, quota_today, success_total, fail_total, quota_total, updated_at
       FROM zg_upstream_keys WHERE fingerprint = ANY($1::text[])`, [fps]);
    return rows.map((r) => ({
      fp: r.fingerprint, state: r.state, cooldownUntil: r.cooldown_until ? r.cooldown_until.getTime() : 0,
      lastErrorClass: r.last_error_class, consecutiveFailures: r.consecutive_failures, day: r.day,
      successToday: r.success_today, failToday: r.fail_today, quotaToday: r.quota_today,
      successTotal: Number(r.success_total), failTotal: Number(r.fail_total), quotaTotal: Number(r.quota_total),
      updatedAt: r.updated_at.getTime()
    }));
  }

  /**
   * Counters are additive deltas (safe with several instances); state is last-writer-wins by `stateTs`.
   */
  async upsert(rows) {
    for (const r of rows) {
      const d = r.delta;
      await this.q(
        `INSERT INTO zg_upstream_keys AS k (fingerprint, label, state, cooldown_until, last_error_class, consecutive_failures,
            day, success_today, fail_today, quota_today, success_total, fail_total, quota_total, last_used_at, updated_at)
         VALUES ($1,$2,$3,to_timestamp(NULLIF($4::float8,0)/1000.0),$5,$6::int,$7::date,$8::int,$9::int,$10::int,$8::int,$9::int,$10::int,
                 CASE WHEN $11::float8 > 0 THEN to_timestamp($11::float8/1000.0) END,
                 CASE WHEN $12::float8 > 0 THEN to_timestamp($12::float8/1000.0) ELSE now() END)
         ON CONFLICT (fingerprint) DO UPDATE SET
           label = EXCLUDED.label,
           state = CASE WHEN $12::float8 > 0 AND to_timestamp($12::float8/1000.0) >= k.updated_at THEN EXCLUDED.state ELSE k.state END,
           cooldown_until = CASE WHEN $12::float8 > 0 AND to_timestamp($12::float8/1000.0) >= k.updated_at THEN EXCLUDED.cooldown_until ELSE k.cooldown_until END,
           last_error_class = CASE WHEN $12::float8 > 0 AND to_timestamp($12::float8/1000.0) >= k.updated_at THEN EXCLUDED.last_error_class ELSE k.last_error_class END,
           consecutive_failures = CASE WHEN $12::float8 > 0 AND to_timestamp($12::float8/1000.0) >= k.updated_at THEN EXCLUDED.consecutive_failures ELSE k.consecutive_failures END,
           success_today = CASE WHEN k.day = EXCLUDED.day THEN k.success_today + $8 ELSE $8 END,
           fail_today    = CASE WHEN k.day = EXCLUDED.day THEN k.fail_today + $9 ELSE $9 END,
           quota_today   = CASE WHEN k.day = EXCLUDED.day THEN k.quota_today + $10 ELSE $10 END,
           day = EXCLUDED.day,
           success_total = k.success_total + $8,
           fail_total = k.fail_total + $9,
           quota_total = k.quota_total + $10,
           last_used_at = GREATEST(k.last_used_at, EXCLUDED.last_used_at),
           updated_at = GREATEST(k.updated_at, CASE WHEN $12::float8 > 0 THEN to_timestamp($12::float8/1000.0) ELSE k.updated_at END)`,
        [r.fp, r.label, r.state, r.cooldownUntil || 0, r.lastErrorClass, r.consecutiveFailures, r.day,
         d.success, d.fail, d.quota, r.lastUsedAt || 0, r.stateTs || 0]);
    }
  }

  async insertEvents(events) {
    await this.q(
      `INSERT INTO zg_upstream_events (ts, fingerprint, key_label, model, outcome, http_status, latency_ms)
       SELECT to_timestamp(ts/1000.0), fp, label, model, outcome, status, latency
       FROM unnest($1::float8[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[]) AS t(ts, fp, label, model, outcome, status, latency)`,
      [events.map((e) => e.ts), events.map((e) => e.fp), events.map((e) => e.label), events.map((e) => e.model),
       events.map((e) => e.outcome), events.map((e) => e.status), events.map((e) => e.latencyMs)]);
  }

  async prune(days, maxRows) {
    await this.q('DELETE FROM zg_upstream_events WHERE ts < now() - make_interval(days => $1::int)', [days]);
    await this.q('DELETE FROM zg_upstream_events WHERE id <= (SELECT id FROM zg_upstream_events ORDER BY id DESC OFFSET $1::int LIMIT 1)', [maxRows]);
  }

  async close() { await this.pool.end().catch(() => {}); }
}
