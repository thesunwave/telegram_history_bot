-- Per-chat achievement notification switches. Existing chats keep every post on.
ALTER TABLE achievement_groups ADD COLUMN weekly_report INTEGER NOT NULL DEFAULT 1;
ALTER TABLE achievement_groups ADD COLUMN title_posts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE achievement_groups ADD COLUMN quest_posts INTEGER NOT NULL DEFAULT 1;
