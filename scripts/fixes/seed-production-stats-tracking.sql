-- One-off production repair for the confirmed media tracking rollout dates.
-- Apply after migration 0038_stats_tracking.sql is present. These dates are
-- authoritative for the existing production history, so this repair updates
-- markers that a newly deployed collector may already have written.
-- Timestamps are UTC: media_count activation gives first full day 2026-12-31,
-- media_kind activation gives breakdown day 2027-01-01.

INSERT INTO stats_tracking (feature, activated_at) VALUES
  ('media_count', '2026-12-30T22:59:16Z'),
  ('media_kind', '2027-01-01T11:14:50Z')
ON CONFLICT(feature) DO UPDATE SET activated_at = excluded.activated_at;
