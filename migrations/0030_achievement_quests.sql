-- Weekly chat quest. Additive: one new table.
-- One quest per chat per week. `carried` is the streak the chat brought into the week; `streak` becomes
-- carried+1 once the quest is done. post_state follows the title ceremony: ready, sending, sent,
-- rejected, unknown. Quests start only while award cards are on. Only a sent quest message is edited with live progress.
CREATE TABLE achievement_quests (
  chat_id INTEGER NOT NULL, week TEXT NOT NULL, quest_id TEXT NOT NULL, generation TEXT NOT NULL,
  target INTEGER NOT NULL, baseline INTEGER NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active', carried INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0,
  post_state TEXT NOT NULL, telegram_message_id INTEGER, next_check INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER,
  PRIMARY KEY(chat_id,week)
);
CREATE INDEX achievement_quest_due ON achievement_quests(next_check) WHERE state='active' AND post_state='sent';
