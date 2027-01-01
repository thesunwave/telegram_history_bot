-- Per-user/day media breakdown by content kind (photo, video, animation,
-- sticker, voice, video_note, document, audio, poll, location, contact, other).
-- Forward-only and additive: rows exist only from this release onward, and
-- media_count recorded before it has no breakdown, so kind sums can be lower
-- than media_count on earlier days and on the rollout day.
-- Kinds are validated in code, so adding a kind later needs no table rebuild.

CREATE TABLE IF NOT EXISTS stats_daily_media_kind (
  chat_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, day, user_id, kind)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_stats_daily_media_kind_day
  ON stats_daily_media_kind (day, kind);
