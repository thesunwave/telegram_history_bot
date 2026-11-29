ALTER TABLE achievement_groups ADD COLUMN award_cards INTEGER NOT NULL DEFAULT 1;
ALTER TABLE achievement_groups ADD COLUMN cards_revision INTEGER NOT NULL DEFAULT 0;
-- Queue only first unlocks after migration. Comebacks have a dedicated reply target.
CREATE TRIGGER queue_personal_award_card AFTER INSERT ON achievement_awards
WHEN NEW.user_id > 0 AND NEW.badge_id NOT IN ('comeback','dutch-rudder') AND EXISTS (
  SELECT 1 FROM achievement_groups WHERE chat_id=NEW.chat_id AND enabled=1 AND award_cards=1
)
BEGIN
  UPDATE achievement_awards SET live_at=unixepoch(), announce_at=unixepoch()
    WHERE chat_id=NEW.chat_id AND user_id=NEW.user_id AND badge_id=NEW.badge_id;
END;
