-- Legacy profiles contain Telegram usernames (ASCII) or id<N> placeholders.
-- A membership event can also supply a Unicode first name.
ALTER TABLE stats_chat_user_profile ADD COLUMN name_sort_key TEXT;

-- Older profile writers only update username. Drop a previous display-name key
-- when a message or backfill replaces it with a Telegram handle.
CREATE TRIGGER stats_clear_changed_name_sort_key
AFTER UPDATE OF username ON stats_chat_user_profile
WHEN NEW.username <> OLD.username AND NEW.name_sort_key IS NOT NULL
  AND NEW.name_sort_key IS OLD.name_sort_key
BEGIN
  UPDATE stats_chat_user_profile SET name_sort_key = NULL
  WHERE chat_id = NEW.chat_id AND user_id = NEW.user_id;
END;
