-- Only the first member to open a personal badge in a chat gets an instant photo.
-- Everyone after that is collected into one evening digest message per chat.
ALTER TABLE achievement_awards ADD COLUMN digest_at INTEGER;
CREATE INDEX achievement_digest_due ON achievement_awards(digest_at,chat_id) WHERE digest_at IS NOT NULL;
