-- Wrapped (year in review) snapshots. A background job builds them from the daily
-- aggregates up to a fixed day; the dashboard only reads them. Additive: two new tables.
CREATE TABLE wrapped_snapshots (
  chat_id INTEGER NOT NULL,
  year INTEGER NOT NULL,
  built_through TEXT NOT NULL,
  built_at INTEGER NOT NULL,
  -- Ties the member rows of one build to the group row that passed the consistency check.
  build_id TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL,
  PRIMARY KEY (chat_id, year)
);
CREATE TABLE wrapped_member_snapshots (
  chat_id INTEGER NOT NULL,
  year INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (chat_id, year, user_id)
);
-- The job and the dashboard look snapshots up by year.
CREATE INDEX idx_wrapped_snapshots_year ON wrapped_snapshots (year, chat_id);
