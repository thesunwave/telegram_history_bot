-- Universal activation timestamps for data-collection features.
-- Schema migrations only prepare storage. The collector records when it is
-- actually active and the schema is ready. The dashboard reads these markers
-- instead of inferring data availability from migration application time.
-- Keys used by the media feature: media_count and media_kind.

CREATE TABLE IF NOT EXISTS stats_tracking (
  feature TEXT PRIMARY KEY,
  activated_at TEXT NOT NULL
) WITHOUT ROWID;
