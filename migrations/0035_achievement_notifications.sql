-- Per-chat achievement notification switches. Additive: nullable columns avoid
-- a data backfill. Effective defaults keep the previous behaviour:
-- weekly_report NULL -> on; title_posts/quest_posts NULL -> award_cards.
ALTER TABLE achievement_groups ADD COLUMN weekly_report INTEGER;
ALTER TABLE achievement_groups ADD COLUMN title_posts INTEGER;
ALTER TABLE achievement_groups ADD COLUMN quest_posts INTEGER;
