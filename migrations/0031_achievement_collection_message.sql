-- One shared collection message per group. Additive: one new table.
-- A fresh collection (from /achievements or a button under a photo card) replaces the previous one:
-- the bot sends the new message and deletes the old one. sent_at is the claim time of the latest
-- send; taps within the cooldown edit the latest message instead of posting another one.
CREATE TABLE achievement_collection_messages (
  chat_id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);
