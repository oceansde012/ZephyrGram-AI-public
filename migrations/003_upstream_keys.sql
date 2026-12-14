-- Upstream API key pool state. Apply to the AUTH database (DATABASE_URL, Neon project zephyrgram-ai),
-- NOT to MEMORY_DATABASE_URL. The app applies this same DDL idempotently at startup (src/upstream/db.js);
-- this file documents it and allows manual application.
--
-- Security: the API keys themselves are NEVER stored. `fingerprint` is the first 12 hex chars of
-- HMAC-SHA256(secret derived from TOKEN_PEPPER, key): non-reversible, and identical on every instance
-- that shares TOKEN_PEPPER. Events hold no prompts, tokens or response bodies.
CREATE TABLE IF NOT EXISTS zg_upstream_keys (
  fingerprint          TEXT PRIMARY KEY CHECK (char_length(fingerprint) = 12),
  label                TEXT NOT NULL,
  state                TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'cooldown', 'disabled')),
  cooldown_until       TIMESTAMPTZ,
  last_error_class     TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  day                  DATE,
  success_today        INTEGER NOT NULL DEFAULT 0,
  fail_today           INTEGER NOT NULL DEFAULT 0,
  quota_today          INTEGER NOT NULL DEFAULT 0,
  success_total        BIGINT NOT NULL DEFAULT 0,
  fail_total           BIGINT NOT NULL DEFAULT 0,
  quota_total          BIGINT NOT NULL DEFAULT 0,
  last_used_at         TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Compact append-only log; pruned by the app (UPSTREAM_EVENTS_RETENTION_DAYS, default 14, and
-- UPSTREAM_EVENTS_MAX_ROWS, default 20000).
CREATE TABLE IF NOT EXISTS zg_upstream_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
  fingerprint TEXT NOT NULL,
  key_label   TEXT,
  model       TEXT,
  outcome     TEXT NOT NULL,   -- ok | quota | auth | rate_limit | server | timeout | network | empty_stream | model_missing | client_error
  http_status SMALLINT,
  latency_ms  INTEGER
);
CREATE INDEX IF NOT EXISTS zg_upstream_events_ts_idx ON zg_upstream_events (ts);
