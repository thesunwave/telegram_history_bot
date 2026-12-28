-- Per-chat achievement notification switches. New rows default to on, matching
-- the previous defaults. Existing rows keep their effective previous choice:
-- the weekly photo was always sent, while titles and quests obeyed award_cards.
ALTER TABLE achievement_groups ADD COLUMN weekly_report INTEGER NOT NULL DEFAULT 1;
ALTER TABLE achievement_groups ADD COLUMN title_posts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE achievement_groups ADD COLUMN quest_posts INTEGER NOT NULL DEFAULT 1;
UPDATE achievement_groups SET title_posts = award_cards, quest_posts = award_cards;
