-- Read-only. Pending counts include both in-flight analysis and missing acks.
-- updated_at is the latest change to a daily row, not the age of an individual ack.
SELECT day, category, COUNT(*) AS affected_chats,
       SUM(pending_count) AS pending, SUM(failed_count) AS failed,
       datetime(MAX(updated_at), 'unixepoch') AS last_change_utc
FROM stats_daily_pipeline_progress
WHERE day BETWEEN date('now', '-6 days') AND date('now')
  AND (pending_count > 0 OR failed_count > 0)
GROUP BY day, category
ORDER BY day DESC, category;
