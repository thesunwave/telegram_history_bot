-- Preserve the chat-local names of members previously observed only through forwards.
-- SQLite takes username from the row with the largest (unique in this chat) message_id.
INSERT OR IGNORE INTO stats_chat_user_profile (chat_id, user_id, username)
SELECT chat_id, user_id, username FROM (
  SELECT chat_id, user_id, username, MAX(message_id)
  FROM stats_forwards WHERE user_id > 0 GROUP BY chat_id, user_id
);

-- Some legacy daily counters predate their corresponding chat profile.
INSERT INTO stats_chat_user_profile (chat_id, user_id, username, last_message_ts)
SELECT chat_id, user_id, 'id' || user_id, MAX(last_message_ts)
FROM stats_daily_user WHERE user_id > 0 GROUP BY chat_id, user_id
ON CONFLICT(chat_id, user_id) DO UPDATE SET last_message_ts = excluded.last_message_ts
WHERE stats_chat_user_profile.last_message_ts IS NULL AND excluded.last_message_ts IS NOT NULL;
