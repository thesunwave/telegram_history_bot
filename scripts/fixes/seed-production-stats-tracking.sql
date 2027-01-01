-- One-off production backfill for the confirmed media tracking rollout dates.
-- Apply after migration 0038_stats_tracking.sql is present.
-- Timestamps are UTC: media_count activation gives first full day 2026-12-31,
-- media_kind activation gives breakdown day 2027-01-01.

INSERT OR IGNORE INTO stats_tracking (feature, activated_at) VALUES
  ('media_count', '2026-12-30T22:59:16Z'),
  ('media_kind', '2027-01-01T11:14:50Z');
