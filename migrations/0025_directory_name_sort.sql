-- Legacy profiles contain Telegram usernames (ASCII) or id<N> placeholders.
-- A membership event can also supply a Unicode first name for a silent member.
-- Profile writers clear the key whenever they replace that name.
ALTER TABLE stats_chat_user_profile ADD COLUMN name_sort_key TEXT;
