-- Only explicitly queued snapshots may trigger a group message.
ALTER TABLE wrapped_snapshots ADD COLUMN announcement_state TEXT;
CREATE INDEX idx_wrapped_announcement_queue ON wrapped_snapshots(announcement_state)
  WHERE announcement_state = 'queued';

ALTER TABLE wrapped_snapshots ADD COLUMN telegram_landings INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wrapped_snapshots ADD COLUMN login_landings INTEGER NOT NULL DEFAULT 0;
CREATE TABLE wrapped_engagement (
  chat_id INTEGER NOT NULL,
  year INTEGER NOT NULL,
  viewer_key TEXT NOT NULL,
  source TEXT NOT NULL,
  event TEXT NOT NULL,
  active_author INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (chat_id, year, viewer_key, source, event)
);
