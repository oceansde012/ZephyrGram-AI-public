-- Optional private chat memory. Apply only to MEMORY_DATABASE_URL, not the task bot DB.
-- No vector extension or embedding provider is required by this first version.
CREATE TABLE IF NOT EXISTS zg_memory_chats (
  owner_id TEXT NOT NULL CHECK (owner_id ~ '^[1-9][0-9]{0,18}$'),
  dialog_id BIGINT NOT NULL CHECK (dialog_id <> 0),
  topic_id INTEGER NOT NULL DEFAULT 0 CHECK (topic_id >= 0),
  retention_days SMALLINT NOT NULL CHECK (retention_days BETWEEN 1 AND 90),
  consented_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, dialog_id, topic_id)
);
CREATE TABLE IF NOT EXISTS zg_memory_messages (
  owner_id TEXT NOT NULL,
  dialog_id BIGINT NOT NULL,
  topic_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL CHECK (message_id > 0),
  speaker TEXT NOT NULL CHECK (speaker IN ('owner', 'other')),
  sender_id BIGINT NOT NULL CHECK (sender_id <> 0),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  occurred_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, dialog_id, topic_id, message_id),
  FOREIGN KEY (owner_id, dialog_id, topic_id)
    REFERENCES zg_memory_chats(owner_id, dialog_id, topic_id) ON DELETE CASCADE,
  CHECK (expires_at > occurred_at)
);
CREATE INDEX IF NOT EXISTS zg_memory_message_recent
  ON zg_memory_messages(owner_id, dialog_id, topic_id, occurred_at DESC, message_id DESC);
CREATE INDEX IF NOT EXISTS zg_memory_message_expiry ON zg_memory_messages(expires_at);
