-- Media messages counted as activity: photo, video, GIF, sticker, voice, video note,
-- document, audio, poll, location, contact and other non-text content.
-- Forward-only and additive: written by live CountersDO events only, so days before
-- this migration keep 0 ("unknown") and backfill never touches this column.

ALTER TABLE stats_daily_user ADD COLUMN media_count INTEGER NOT NULL DEFAULT 0;
