-- Group time zone for achievement copy: hours, time slots and the day boundary.
-- Statistics stay aggregated by UTC; the zone only relabels them. Additive and forward-only.
ALTER TABLE achievement_groups ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'Europe/Moscow';
