-- Weekly rotating titles. Additive: new tables and defaulted columns only.
-- spicy_titles gates «Сапожник» and «Особо опасный»; on by default, admins can turn it off.
ALTER TABLE achievement_groups ADD COLUMN spicy_titles INTEGER NOT NULL DEFAULT 1;
ALTER TABLE achievement_groups ADD COLUMN next_title_check INTEGER NOT NULL DEFAULT 0;
CREATE INDEX achievement_title_due ON achievement_groups(next_title_check,chat_id) WHERE enabled=1;

-- One holder per title per closed week. A streak continues while the same person holds it.
CREATE TABLE achievement_titles (
  chat_id INTEGER NOT NULL, week TEXT NOT NULL, title_id TEXT NOT NULL,
  user_id INTEGER NOT NULL CHECK(user_id > 0), value INTEGER NOT NULL, streak INTEGER NOT NULL,
  PRIMARY KEY(chat_id,week,title_id)
);
CREATE INDEX achievement_titles_by_holder ON achievement_titles(chat_id,user_id,week);

-- The Monday ceremony. Its row also marks the week as crowned, so titles are assigned once.
CREATE TABLE achievement_title_ceremonies (
  chat_id INTEGER NOT NULL, week TEXT NOT NULL, state TEXT NOT NULL,
  telegram_message_id INTEGER, PRIMARY KEY(chat_id,week)
);
