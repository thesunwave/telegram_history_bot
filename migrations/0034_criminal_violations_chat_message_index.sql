-- Every accepted positive result checks (chat_id, message_id) before writing.
-- Keep that idempotency lookup an index seek as violation history grows.
CREATE INDEX IF NOT EXISTS idx_criminal_violations_chat_message
  ON criminal_violations(chat_id, message_id);
