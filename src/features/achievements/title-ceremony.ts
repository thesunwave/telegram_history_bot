import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../../core/env';
import { mondayOf, shiftDay } from './calendar';
import { closeQuest, startQuest } from './quest-job';
import { roleOf, sendText } from './settings';
import { pickHolders, plural, streakPhrase, TITLES, type Holder, type TitleRule, type WeekStat } from './titles';

const HOUR = 3600;
const SHORT_LEASE = 5 * 60;
/** Monday 07:00 UTC, 10:00 in Moscow: the week is closed and the chat is awake. */
const CEREMONY_HOUR = 7;
/** Departed members cannot go missing. Check only a few leading candidates. */
const MISSING_CHECKS = 3;

export interface StoredTitle { title_id: string; user_id: number; value: number; streak: number }

const toSeconds = (time: Date) => Math.floor(time.getTime() / 1000);

export function ceremonyTime(week: string): number {
  return Date.parse(shiftDay(week, 7) + 'T00:00:00Z') / 1000 + CEREMONY_HOUR * HOUR;
}

const WEEK_STATS_SQL = `SELECT e.user_id,
    COALESCE(w.messages,0) AS messages, COALESCE(w.words,0) AS words, COALESCE(w.voice_seconds,0) AS voice_seconds,
    COALESCE(w.profanity,0) AS profanity, COALESCE(w.criminal,0) AS criminal, w.last_ts,
    COALESCE(n.nights,0) AS nights, COALESCE(n.night_messages,0) AS night_messages, COALESCE(p.previous,0) AS previous
  FROM achievement_enrollments e
  LEFT JOIN (SELECT user_id, SUM(message_count) AS messages, SUM(word_count) AS words,
      SUM(voice_duration_seconds) AS voice_seconds, SUM(profanity_count) AS profanity,
      SUM(criminal_count) AS criminal, MAX(last_message_ts) AS last_ts
    FROM stats_daily_user WHERE chat_id=? AND day BETWEEN ? AND ? GROUP BY user_id) w USING(user_id)
  LEFT JOIN (SELECT user_id, COUNT(DISTINCT day) AS nights, SUM(message_count) AS night_messages
    FROM stats_daily_bucket_user WHERE chat_id=? AND day BETWEEN ? AND ? AND bucket='night' AND message_count>0
    GROUP BY user_id) n USING(user_id)
  LEFT JOIN (SELECT user_id, SUM(message_count) AS previous
    FROM stats_daily_user WHERE chat_id=? AND day BETWEEN ? AND ? GROUP BY user_id) p USING(user_id)
  WHERE e.chat_id=? AND e.enabled=1 AND e.user_id>0 AND e.start_day<=?`;

/**
 * Only members who still take part in the album compete. A paused album opts out of titles too,
 * and an album started after the week closed cannot win it retroactively.
 */
export async function readWeekStats(db: D1Database, chat: number, week: string): Promise<WeekStat[]> {
  const { results } = await db.prepare(WEEK_STATS_SQL)
    .bind(chat, week, shiftDay(week, 6), chat, week, shiftDay(week, 6), chat, shiftDay(week, -7), shiftDay(week, -1), chat, shiftDay(week, 6))
    .all<WeekStat>();
  return results;
}

export async function listTitles(db: D1Database, chat: number, week: string): Promise<StoredTitle[]> {
  const { results } = await db.prepare(`SELECT title_id,user_id,value,streak FROM achievement_titles
    WHERE chat_id=? AND week=?`).bind(chat, week).all<StoredTitle>();
  return results;
}

/**
 * People who left the chat stay quiet for a reason. Only the leading candidates are checked,
 * so «Пропал без вести» goes to a confirmed member or to nobody.
 */
async function dropDeparted(env: Env, chat: number, stats: WeekStat[]): Promise<WeekStat[]> {
  const missing = TITLES.find(rule => rule.id === 'missing')!;
  const candidates = stats.filter(stat => missing.score(stat) !== null)
    .sort((a, b) => b.previous - a.previous).slice(0, MISSING_CHECKS);
  const present = new Set<number>();
  for (const stat of candidates) {
    const role = await roleOf(env, chat, stat.user_id);
    if (role === 'admin' || role === 'member') present.add(stat.user_id);
  }
  return stats.map(stat => (stat.messages === 0 && !present.has(stat.user_id) ? { ...stat, previous: 0 } : stat));
}

/** A pause or /forget_chat replaces or removes the generation, so stale runs write nothing. */
const activeGroup = 'EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1 AND generation=?)';

/**
 * Crown a closed week once. The ceremony row is written in the same batch, so a repeated run
 * keeps the first result. Its state is 'ready' when the chat receives announcements.
 */
export async function assignTitles(env: Env, chat: number, week: string, generation: string, spicy: boolean,
  announce: boolean) {
  const done = await env.DB.prepare('SELECT 1 FROM achievement_title_ceremonies WHERE chat_id=? AND week=?')
    .bind(chat, week).first();
  if (done) return;
  const before = await listTitles(env.DB, chat, shiftDay(week, -7));
  const previous = new Map(before.map(row => [row.title_id, row.user_id]));
  const stats = await dropDeparted(env, chat, await readWeekStats(env.DB, chat, week));
  const holders = pickHolders(stats, previous, spicy);
  const streak = (holder: Holder) => {
    const last = before.find(row => row.title_id === holder.title_id && row.user_id === holder.user_id);
    return last ? last.streak + 1 : 1;
  };
  const state = !holders.length ? 'empty' : announce ? 'ready' : 'muted';
  await env.DB.batch([
    ...holders.map(holder => env.DB.prepare(`INSERT OR IGNORE INTO achievement_titles
      (chat_id,week,title_id,user_id,value,streak) SELECT ?,?,?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM achievement_title_ceremonies WHERE chat_id=? AND week=?)
        AND EXISTS (SELECT 1 FROM achievement_enrollments WHERE chat_id=? AND user_id=? AND enabled=1)
        AND ${activeGroup}`)
      .bind(chat, week, holder.title_id, holder.user_id, holder.value, streak(holder), chat, week,
        chat, holder.user_id, chat, generation)),
    env.DB.prepare(`INSERT OR IGNORE INTO achievement_title_ceremonies(chat_id,week,state)
      SELECT ?,?,? WHERE ${activeGroup}`).bind(chat, week, state, chat, generation),
  ]);
}

interface Segment { text: string; user?: number }

function fill(template: string, values: Record<string, Segment>): Segment[] {
  return template.split(/(\{[nokv]\})/).filter(Boolean).map(part => values[part] ?? { text: part });
}

function ceremonyLine(rule: TitleRule, row: StoredTitle, previousHolder: number | undefined,
  name: (id: number) => Segment): Segment[] {
  const template = row.streak >= 3 ? rule.copy.veteran : row.streak === 2 ? rule.copy.keep
    : previousHolder !== undefined && previousHolder !== row.user_id ? rule.copy.take : rule.copy.fresh;
  return [{ text: rule.emoji + ' ' }, ...fill(template, {
    '{n}': name(row.user_id),
    '{o}': previousHolder === undefined ? { text: '' } : name(previousHolder),
    '{v}': { text: plural(row.value, rule.unit) },
    '{k}': { text: streakPhrase(row.streak) },
  })];
}

const dateLabel = (day: string) => day.slice(8, 10) + '.' + day.slice(5, 7);

/** Plain text plus text_link entities so every named person is a tap away. */
export function ceremonyMessage(week: string, rows: StoredTitle[], before: StoredTitle[], names: Map<number, string>,
  spicy: boolean) {
  const name = (id: number): Segment => ({ text: names.get(id) || 'Участник', user: id });
  const segments: Segment[] = [
    { text: '🏆 Переходящие титулы · ' + dateLabel(week) + '–' + dateLabel(shiftDay(week, 6)) + '\n' },
  ];
  for (const rule of TITLES.filter(entry => spicy || !entry.spicy)) {
    const row = rows.find(entry => entry.title_id === rule.id);
    const previous = before.find(entry => entry.title_id === rule.id)?.user_id;
    if (row) segments.push({ text: '\n' }, ...ceremonyLine(rule, row, previous, name));
    else if (previous !== undefined) {
      segments.push({ text: '\n' + rule.emoji + ' ' }, name(previous),
        { text: ' сдаёт титул «' + rule.title + '». Желающих занять место не нашлось.' });
    }
  }
  segments.push({ text: '\n\nТитулы переходят каждый понедельник. Свои — в /profile.' });
  let text = '';
  const entities: Array<{ type: 'text_link'; offset: number; length: number; url: string }> = [];
  for (const segment of segments) {
    if (segment.user !== undefined && segment.text) {
      entities.push({ type: 'text_link', offset: text.length, length: segment.text.length, url: 'tg://user?id=' + segment.user });
    }
    text += segment.text;
  }
  return { text, entities };
}

async function displayNames(db: D1Database, chat: number, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const { results } = await db.prepare(`SELECT user_id,username FROM stats_chat_user_profile
    WHERE chat_id=? AND user_id IN (${ids.map(() => '?').join(',')})`).bind(chat, ...ids)
    .all<{ user_id: number; username: string }>();
  return new Map(results.filter(row => row.username).map(row => [row.user_id, row.username.slice(0, 64)]));
}

const groupGuard = `EXISTS (SELECT 1 FROM achievement_groups g WHERE g.chat_id=achievement_title_ceremonies.chat_id
  AND g.enabled=1 AND COALESCE(g.title_posts,g.award_cards)=1 AND g.generation=?)`;

/** Send a ceremony once, or defer while its current generation is already pending. */
export async function sendCeremony(env: Env, chat: number, week: string, generation: string, spicy: boolean,
  now: number): Promise<number | null> {
  // Prepare everything before the claim, so a failed read cannot strand the row in 'sending'.
  const [rows, before] = await Promise.all([listTitles(env.DB, chat, week), listTitles(env.DB, chat, shiftDay(week, -7))]);
  const visible = (row: StoredTitle) => spicy || !TITLES.find(rule => rule.id === row.title_id)?.spicy;
  const ids = [...new Set([...rows, ...before].map(row => row.user_id))];
  const { text, entities } = ceremonyMessage(week, rows.filter(visible), before.filter(visible),
    await displayNames(env.DB, chat, ids), spicy);
  const claim = await env.DB.prepare(`UPDATE achievement_title_ceremonies SET state='sending'
    WHERE chat_id=? AND week=? AND state IN ('ready','retry') AND ${groupGuard}`).bind(chat, week, generation).run();
  if (!claim.meta.changes) {
    // Keep the disabled-retry release and pending decision in one D1 transaction:
    // a concurrent switch change must not make an enabled retry look completed.
    const [, pending] = await env.DB.batch([
      env.DB.prepare(`UPDATE achievement_title_ceremonies SET state='ready'
        WHERE chat_id=? AND state='retry'
          AND EXISTS (SELECT 1 FROM achievement_groups g WHERE g.chat_id=achievement_title_ceremonies.chat_id
            AND g.enabled=1 AND g.generation=? AND COALESCE(g.title_posts,g.award_cards)=0)`)
        .bind(chat, generation),
      env.DB.prepare(`SELECT 1 FROM achievement_title_ceremonies c
        JOIN achievement_groups g ON g.chat_id=c.chat_id
        WHERE c.chat_id=? AND c.week=? AND g.enabled=1 AND g.generation=?
          AND (c.state='sending' OR c.state='retry'
            OR (COALESCE(g.title_posts,g.award_cards)=1 AND c.state='ready'))`)
        .bind(chat, week, generation),
    ]);
    return pending.results.length ? now + SHORT_LEASE : null;
  }
  const stillEnabled = await env.DB.prepare(`SELECT 1 FROM achievement_groups
    WHERE chat_id=? AND enabled=1 AND COALESCE(title_posts,award_cards)=1 AND generation=?`)
    .bind(chat, generation).first();
  if (!stillEnabled) {
    await env.DB.prepare(`UPDATE achievement_title_ceremonies SET state='muted'
      WHERE chat_id=? AND week=? AND state='sending'`).bind(chat, week).run();
    return null;
  }
  const result = await sendText(env, chat, text, entities);
  const state = result.status;
  // Notification changes do not invalidate a dispatched answer, but pause+resume changes generation.
  // Only the worker that owns the sending state in this generation may record its result.
  await env.DB.prepare(`UPDATE achievement_title_ceremonies SET state=?,telegram_message_id=?
    WHERE chat_id=? AND week=? AND state='sending' AND ${activeGroup}`)
    .bind(state, result.status === 'sent' ? result.messageId : null, chat, week, chat, generation).run();
  if (result.status !== 'sent') console.warn({ event: 'title_ceremony', status: result.status });
  return result.status === 'retry' ? now + Math.max(SHORT_LEASE, result.retryAfter) : null;
}

/** Decide one group's week: wait for verified stats, crown holders, then hold the ceremony. */
async function crownGroup(env: Env, group: {
  chat_id: number; generation: string; spicy_titles: number; title_posts: number; quest_posts: number;
},
  week: string, now: number): Promise<{ next: number; deferred: boolean }> {
  const nextWeek = ceremonyTime(shiftDay(week, 7));
  // The weekly report exists only once every day of the week is verified.
  const verified = await env.DB.prepare('SELECT 1 FROM achievement_reports WHERE chat_id=? AND week=?')
    .bind(group.chat_id, week).first();
  if (!verified) return { next: now + HOUR, deferred: false };
  const spicy = Boolean(group.spicy_titles);
  await assignTitles(env, group.chat_id, week, group.generation, spicy, Boolean(group.title_posts));
  const retry = await sendCeremony(env, group.chat_id, week, group.generation, spicy, now);
  // Telegram's rate limit is per chat: a limited ceremony holds the quest back until its own retry.
  if (retry !== null) return { next: retry, deferred: true };
  // The quest shares the verified week: close last week's, then open the new one right after the titles.
  const announce = Boolean(group.quest_posts);
  await closeQuest(env, group.chat_id, week, group.generation, announce);
  const questRetry = await startQuest(env, group.chat_id, shiftDay(week, 7), group.generation, announce, now);
  return { next: questRetry ?? nextWeek, deferred: questRetry !== null };
}

/** Process one due group per run. Each group's lease keeps concurrent runs apart. */
export async function titleStep(env: Env, time: Date) {
  const now = toSeconds(time);
  const week = shiftDay(mondayOf(time.toISOString().slice(0, 10)), -7);
  if (now < ceremonyTime(week)) return;
  const group = await env.DB.prepare(`UPDATE achievement_groups SET next_title_check=? WHERE chat_id=(
    SELECT chat_id FROM achievement_groups WHERE enabled=1 AND next_title_check<=? AND start_day<=?
    ORDER BY next_title_check,chat_id LIMIT 1) RETURNING chat_id,generation,spicy_titles,
      COALESCE(title_posts,award_cards) AS title_posts,COALESCE(quest_posts,award_cards) AS quest_posts`)
    .bind(now + SHORT_LEASE, now, week)
    .first<{ chat_id: number; generation: string; spicy_titles: number; title_posts: number; quest_posts: number }>();
  if (!group) return;
  let next = now + HOUR;
  let deferred = false;
  try {
    ({ next, deferred } = await crownGroup(env, group, week, now));
  } catch {
    console.warn('Weekly titles deferred');
  }
  if (deferred) {
    // Neither a settings reset nor a parallel nextWeek may overtake an in-flight send or Telegram retry.
    await env.DB.prepare(`UPDATE achievement_groups SET next_title_check=MAX(next_title_check,?)
      WHERE chat_id=? AND generation=?`).bind(next, group.chat_id, group.generation).run();
    return;
  }
  await env.DB.prepare(`UPDATE achievement_groups SET next_title_check=?
    WHERE chat_id=? AND generation=? AND next_title_check=?`)
    .bind(next, group.chat_id, group.generation, now + SHORT_LEASE).run();
}

export interface HeldTitle { rule: TitleRule; streak: number; value: number }

/** Titles a member holds after the latest ceremony, plus how many title-weeks they have collected. */
export async function memberTitles(db: D1Database, chat: number, member: number, spicy: boolean) {
  const [current, total] = await Promise.all([
    db.prepare(`SELECT title_id,user_id,value,streak FROM achievement_titles WHERE chat_id=? AND user_id=?
      AND week=(SELECT MAX(week) FROM achievement_title_ceremonies WHERE chat_id=?)`)
      .bind(chat, member, chat).all<StoredTitle>(),
    db.prepare('SELECT title_id FROM achievement_titles WHERE chat_id=? AND user_id=?')
      .bind(chat, member).all<{ title_id: string }>(),
  ]);
  const allowed = (id: string) => TITLES.some(rule => rule.id === id && (spicy || !rule.spicy));
  const held: HeldTitle[] = current.results.filter(row => allowed(row.title_id)).map(row => ({
    rule: TITLES.find(rule => rule.id === row.title_id)!, streak: row.streak, value: row.value,
  }));
  return { held, weeks: total.results.filter(row => allowed(row.title_id)).length };
}

/** Admins can hide «Сапожник» and «Особо опасный» everywhere, including weeks already crowned. */
export async function setSpicyTitles(db: D1Database, chat: number, enabled: boolean) {
  await db.prepare('UPDATE achievement_groups SET spicy_titles=? WHERE chat_id=?').bind(Number(enabled), chat).run();
}
