-- Explicit import of the user's existing local auto-reply summary.
-- This is untrusted AI-generated historical data, not a message or verified speaker statement.
CREATE TABLE IF NOT EXISTS zg_memory_legacy_summaries (
  owner_id TEXT NOT NULL,
  dialog_id BIGINT NOT NULL CHECK (dialog_id > 0),
  topic_id INTEGER NOT NULL CHECK (topic_id = 0),
  summary TEXT NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 8000),
  through_id INTEGER NOT NULL CHECK (through_id >= 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  source_updated_at TIMESTAMPTZ NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (owner_id, dialog_id, topic_id),
  FOREIGN KEY (owner_id, dialog_id, topic_id)
    REFERENCES zg_memory_chats(owner_id, dialog_id, topic_id) ON DELETE CASCADE,
  CHECK (expires_at > imported_at)
);
CREATE INDEX IF NOT EXISTS zg_memory_legacy_summary_expiry
  ON zg_memory_legacy_summaries(expires_at);
