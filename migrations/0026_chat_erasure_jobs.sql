-- Unfinished /forget_chat requests. A row exists only while KV cleanup is still
-- running; it is deleted when the erasure completes. No usernames or content.
CREATE TABLE IF NOT EXISTS chat_erasure_jobs (
  chat_id INTEGER PRIMARY KEY,
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  durable_done INTEGER NOT NULL DEFAULT 0,
  d1_rows INTEGER NOT NULL DEFAULT 0,
  kv_keys INTEGER NOT NULL DEFAULT 0
);
