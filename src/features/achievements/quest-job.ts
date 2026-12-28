import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../../core/env';
import { daysBetween, shiftDay } from './calendar';
import { emptyWeek, doneReply, pickQuest, questRule, questText, type QuestState, type QuestWeek } from './quests';
import { callTelegram, sendText } from './settings';

const SHORT_LEASE = 5 * 60;
/** Live progress is re-read this often. The message is edited only when its text changes. */
export const QUEST_REFRESH = 30 * 60;
const QUESTS_PER_RUN = 3;
const HISTORY_WEEKS = 4;

interface QuestRow extends QuestState {
  chat_id: number; generation: string; post_state: string;
  telegram_message_id: number | null;
}

/** Chat-wide totals for `count` consecutive weeks from `from`. Live rows are used as they are. */
export async function readQuestWeeks(db: D1Database, chat: number, from: string, count: number): Promise<QuestWeek[]> {
  const to = shiftDay(from, count * 7 - 1);
  const [daily, weekly] = await db.batch([
    db.prepare(`SELECT day, COUNT(DISTINCT CASE WHEN message_count>0 THEN user_id END) AS authors,
        SUM(message_count) AS messages, SUM(word_count) AS words, SUM(voice_duration_seconds) AS voice_seconds
      FROM stats_daily_user WHERE chat_id=? AND user_id>0 AND day BETWEEN ? AND ? GROUP BY day`)
      .bind(chat, from, to),
    db.prepare(`SELECT CAST((julianday(day)-julianday(?))/7 AS INTEGER) AS week,
        COUNT(DISTINCT CASE WHEN message_count>0 THEN user_id END) AS authors,
        COUNT(DISTINCT CASE WHEN voice_count>0 THEN user_id END) AS singers
      FROM stats_daily_user WHERE chat_id=? AND user_id>0 AND day BETWEEN ? AND ? GROUP BY week`)
      .bind(from, chat, from, to),
  ]);
  const weeks = Array.from({ length: count }, emptyWeek);
  const days = daysBetween(from, to);
  for (const row of daily.results as Array<{ day: string; authors: number; messages: number; words: number; voice_seconds: number }>) {
    const index = days.indexOf(row.day);
    if (index < 0) continue;
    const week = weeks[Math.floor(index / 7)];
    week.messages += row.messages ?? 0;
    week.words += row.words ?? 0;
    week.voice_seconds += row.voice_seconds ?? 0;
    week.daily_authors[index % 7] = row.authors;
  }
  for (const row of weekly.results as Array<{ week: number; authors: number; singers: number }>) {
    if (!weeks[row.week]) continue;
    weeks[row.week].authors = row.authors;
    weeks[row.week].singers = row.singers;
  }
  return weeks;
}

export async function getQuest(db: D1Database, chat: number, week: string): Promise<QuestRow | null> {
  return db.prepare('SELECT * FROM achievement_quests WHERE chat_id=? AND week=?').bind(chat, week).first<QuestRow>();
}

/** The streak a chat brings into `week`: last week's, if that quest was done in the same album run. */
async function carriedStreak(db: D1Database, chat: number, week: string, generation: string) {
  const previous = await getQuest(db, chat, shiftDay(week, -7));
  return previous?.state === 'done' && previous.generation === generation ? previous.streak : 0;
}

async function render(db: D1Database, quest: QuestRow) {
  const previous = await getQuest(db, quest.chat_id, shiftDay(quest.week, -7));
  return questText(quest, previous?.generation === quest.generation ? previous : null);
}

async function editQuest(env: Env, quest: QuestRow) {
  if (quest.post_state !== 'sent' || !quest.telegram_message_id) return;
  const allowed = await env.DB.prepare(`SELECT 1 FROM achievement_groups
    WHERE chat_id=? AND enabled=1 AND COALESCE(quest_posts,award_cards)=1 AND generation=?`)
    .bind(quest.chat_id, quest.generation).first();
  if (!allowed) return;
  try {
    await callTelegram(env, 'editMessageText', {
      chat_id: quest.chat_id, message_id: quest.telegram_message_id, text: await render(env.DB, quest),
    });
  } catch {
    // A deleted message or a lost edit only costs a stale progress bar.
    console.warn({ event: 'quest_edit', status: 'failed' });
  }
}

const activeGroup = 'EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1 AND generation=?)';
const activeQuestPosts = `EXISTS (SELECT 1 FROM achievement_groups
  WHERE chat_id=? AND enabled=1 AND COALESCE(quest_posts,award_cards)=1 AND generation=?)`;

/**
 * Settle a closed week's quest from its verified statistics. A quest that reached its target in the
 * last hours counts as done; otherwise it fails and the streak burns.
 */
export async function closeQuest(env: Env, chat: number, week: string, generation: string, announce: boolean) {
  const quest = await getQuest(env.DB, chat, week);
  if (!quest || quest.state !== 'active' || quest.generation !== generation) return;
  const rule = questRule(quest.quest_id);
  const [stats] = await readQuestWeeks(env.DB, chat, week, 1);
  const progress = rule ? rule.measure(stats) : 0;
  const done = progress >= quest.target;
  const state = done ? 'done' : 'failed';
  const streak = done ? quest.carried + 1 : 0;
  // A pause during the Monday job replaces the generation; a stale run must not settle or announce.
  const result = await env.DB.prepare(`UPDATE achievement_quests SET state=?,progress=?,streak=?,
    completed_at=CASE WHEN ?='done' THEN ? ELSE completed_at END
    WHERE chat_id=? AND week=? AND state='active' AND generation=? AND ${activeGroup}`)
    .bind(state, progress, streak, state, Math.floor(Date.now() / 1000), chat, week, generation, chat, generation).run();
  if (!result.meta.changes || !announce || !rule) return;
  const settled = { ...quest, state, progress, streak } as QuestRow;
  await editQuest(env, settled);
  if (done) await celebrate(env, settled);
}

/** One reply to the quest message. Sent after the state change, so it is never replayed. */
async function celebrate(env: Env, quest: QuestRow) {
  if (quest.post_state !== 'sent') return;
  const allowed = await env.DB.prepare(`SELECT 1 FROM achievement_groups
    WHERE chat_id=? AND enabled=1 AND COALESCE(quest_posts,award_cards)=1 AND generation=?`)
    .bind(quest.chat_id, quest.generation).first();
  if (!allowed) return;
  const reply = await sendText(env, quest.chat_id, doneReply(quest), [], quest.telegram_message_id ? {
    reply_parameters: { message_id: quest.telegram_message_id, allow_sending_without_reply: true },
  } : {});
  if (reply.status !== 'sent') console.warn({ event: 'quest_done_reply', status: reply.status });
}

/**
 * Open the week's quest once and post it. Returns when to try posting again after a rate limit,
 * or null when there is nothing left to do.
 */
export async function startQuest(env: Env, chat: number, week: string, generation: string, announce: boolean,
  now: number): Promise<number | null> {
  if (!(await getQuest(env.DB, chat, week))) {
    if (!announce) return null;
    const previous = await getQuest(env.DB, chat, shiftDay(week, -7));
    const history = await readQuestWeeks(env.DB, chat, shiftDay(week, -7 * HISTORY_WEEKS), HISTORY_WEEKS);
    const pick = pickQuest(chat, week, history, previous?.quest_id);
    if (!pick) return null;
    const rule = questRule(pick.quest_id)!;
    const [current] = await readQuestWeeks(env.DB, chat, week, 1);
    const carried = await carriedStreak(env.DB, chat, week, generation);
    await env.DB.prepare(`INSERT OR IGNORE INTO achievement_quests
      (chat_id,week,quest_id,generation,target,baseline,progress,carried,post_state)
      SELECT ?,?,?,?,?,?,?,?,'ready' WHERE ${activeQuestPosts}`)
      .bind(chat, week, pick.quest_id, generation, pick.target, pick.baseline,
        Math.min(rule.measure(current), pick.target - 1), carried, chat, generation).run();
  }
  return sendQuest(env, chat, week, generation, now);
}

const postGuard = `EXISTS (SELECT 1 FROM achievement_groups g WHERE g.chat_id=achievement_quests.chat_id
  AND g.enabled=1 AND COALESCE(g.quest_posts,g.award_cards)=1 AND g.generation=achievement_quests.generation)`;

async function sendQuest(env: Env, chat: number, week: string, generation: string, now: number) {
  const quest = await getQuest(env.DB, chat, week);
  if (!quest || !['ready', 'retry', 'sending'].includes(quest.post_state) || quest.generation !== generation) return null;
  const text = await render(env.DB, quest);
  const claim = await env.DB.prepare(`UPDATE achievement_quests SET post_state='sending'
    WHERE chat_id=? AND week=? AND post_state IN ('ready','retry') AND ${postGuard}`).bind(chat, week).run();
  if (!claim.meta.changes) {
    // Keep the disabled-retry release and pending decision in one D1 transaction:
    // a concurrent switch change must not make an enabled retry look completed.
    const [, pending] = await env.DB.batch([
      env.DB.prepare(`UPDATE achievement_quests SET post_state='ready'
        WHERE chat_id=? AND post_state='retry' AND generation=?
          AND EXISTS (SELECT 1 FROM achievement_groups g WHERE g.chat_id=achievement_quests.chat_id
            AND g.enabled=1 AND g.generation=? AND COALESCE(g.quest_posts,g.award_cards)=0)`)
        .bind(chat, generation, generation),
      env.DB.prepare(`SELECT 1 FROM achievement_quests q
        JOIN achievement_groups g ON g.chat_id=q.chat_id
        WHERE q.chat_id=? AND q.week=? AND q.generation=? AND g.enabled=1 AND g.generation=q.generation
          AND (q.post_state='sending' OR q.post_state='retry'
            OR (COALESCE(g.quest_posts,g.award_cards)=1 AND q.post_state='ready'))`)
        .bind(chat, week, generation),
    ]);
    return pending.results.length ? now + SHORT_LEASE : null;
  }
  const stillEnabled = await env.DB.prepare(`SELECT 1 FROM achievement_groups
    WHERE chat_id=? AND enabled=1 AND COALESCE(quest_posts,award_cards)=1 AND generation=?`)
    .bind(chat, generation).first();
  if (!stillEnabled) {
    await env.DB.prepare(`UPDATE achievement_quests SET post_state='ready'
      WHERE chat_id=? AND week=? AND post_state='sending'`).bind(chat, week).run();
    return null;
  }
  const result = await sendText(env, chat, text, []);
  const state = result.status;
  // Notification changes do not invalidate a dispatched answer, but pause+resume changes generation.
  // Only the sending-state owner from the same generation may complete this post.
  await env.DB.prepare(`UPDATE achievement_quests SET post_state=?,telegram_message_id=?,next_check=?
    WHERE chat_id=? AND week=? AND post_state='sending' AND ${activeGroup}`)
    .bind(state, result.status === 'sent' ? result.messageId : null, now + QUEST_REFRESH, chat, week,
      chat, generation).run();
  if (result.status !== 'sent') console.warn({ event: 'quest_post', status: result.status });
  return result.status === 'retry' ? now + Math.max(SHORT_LEASE, result.retryAfter) : null;
}

/** Celebrate once: the state change is the claim, so a lost reply is never replayed. */
async function completeQuest(env: Env, quest: QuestRow, progress: number, now: number) {
  const streak = quest.carried + 1;
  const result = await env.DB.prepare(`UPDATE achievement_quests SET state='done',progress=?,streak=?,completed_at=?
    WHERE chat_id=? AND week=? AND state='active' AND ${postGuard}`)
    .bind(progress, streak, now, quest.chat_id, quest.week).run();
  if (!result.meta.changes) return;
  const done = { ...quest, state: 'done' as const, progress, streak };
  await editQuest(env, done);
  await celebrate(env, done);
}

/**
 * A week the Monday job could never verify is never settled. Stop polling it a week after it ended;
 * it stays unfinished, which breaks the streak like a failure.
 */
function staleBefore(now: number) {
  return shiftDay(new Date(now * 1000).toISOString().slice(0, 10), -13);
}

/** Move the progress bar of a few open quests, and celebrate the ones that just hit the target. */
export async function questStep(env: Env, now: number) {
  const due = await env.DB.prepare(`UPDATE achievement_quests SET next_check=? WHERE (chat_id,week) IN (
      SELECT chat_id,week FROM achievement_quests WHERE state='active' AND post_state='sent' AND next_check<=?
        AND week>=? AND ${postGuard} ORDER BY next_check,chat_id LIMIT ?)
    RETURNING *`).bind(now + QUEST_REFRESH, now, staleBefore(now), QUESTS_PER_RUN).all<QuestRow>();
  for (const quest of due.results) {
    try {
      const rule = questRule(quest.quest_id);
      if (!rule) continue;
      const [stats] = await readQuestWeeks(env.DB, quest.chat_id, quest.week, 1);
      const progress = rule.measure(stats);
      if (progress >= quest.target) {
        await completeQuest(env, quest, progress, now);
        continue;
      }
      if (progress === quest.progress) continue;
      const moved = await env.DB.prepare(`UPDATE achievement_quests SET progress=?
        WHERE chat_id=? AND week=? AND state='active'`).bind(progress, quest.chat_id, quest.week).run();
      if (moved.meta.changes) await editQuest(env, { ...quest, progress });
    } catch (error) {
      console.warn({ event: 'quest_progress', status: 'deferred', error: error instanceof Error ? error.name : 'unknown' });
    }
  }
}
