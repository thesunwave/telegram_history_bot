-- Product analytics: group dashboard views, not message activity.
-- Viewer keys are HMAC pseudonyms; chat IDs stay local for chat erasure.
CREATE TABLE IF NOT EXISTS dashboard_usage_daily (
  day TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  chat_id INTEGER NOT NULL CHECK (chat_id < 0),
  section TEXT NOT NULL CHECK (section IN ('overview','people','media','forwards','achievements','profanity','criminal','wrapped')),
  role TEXT NOT NULL CHECK (role IN ('admin','member')),
  hits INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, viewer_key, chat_id, section, role)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_dashboard_usage_chat ON dashboard_usage_daily(chat_id);

-- Only aggregate buckets from consenting self-hosted installs. Absence of a
-- row means the sender does not report this feature, not zero dashboard use.
CREATE TABLE IF NOT EXISTS telemetry_dashboard_usage (
  install_id TEXT PRIMARY KEY,
  observed_day TEXT NOT NULL,
  viewers_7d TEXT NOT NULL,
  groups_7d TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_telemetry_dashboard_usage_observed_day ON telemetry_dashboard_usage(observed_day);
