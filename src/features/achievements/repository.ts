import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { BOT_MEMBERSHIP_PREFIX } from '../../core/consts';
import { revokeConversationGroup, revokeConversationMember } from './social';
import { eligibleDay, mondayOf, shiftDay } from './calendar';
import { COMEBACK, type BadgeProgress } from './rules';

export interface GroupState { enabled: number; start_day: string; generation: string; time_zone?: string }
export interface GroupSettings extends GroupState {
  award_cards: number;
  spicy_titles: number;
  weekly_report: number;
  title_posts: number;
  quest_posts: number;
}
interface StoredGroupSettings extends Omit<GroupSettings, 'weekly_report' | 'title_posts' | 'quest_posts'> {
  weekly_report: number | null;
  title_posts: number | null;
  quest_posts: number | null;
}
export interface GroupNotifications {
  awardCards: boolean;
  weeklyReport: boolean;
  titlePosts: boolean;
  questPosts: boolean;
}
export interface GroupNotificationPatch {
  awardCards?: boolean;
  weeklyReport?: boolean;
  titlePosts?: boolean;
  questPosts?: boolean;
}
export interface Enrollment extends GroupState {
  last_day: string | null;
  progress_json: string;
  comeback_replies_since: number | null;
  group_pause: number;
}
export interface Award { badge_id: string; earned_day: string; result: string }

// Before paused_by_group existed, only group pauses wrote a 32-character hex
// generation. A personal pause wrote a hyphenated UUID.
function groupPause(prefix = '') {
  const generation = prefix + 'generation';
  return `${prefix}enabled=0 AND (${prefix}paused_by_group=1 OR
    (length(${generation})=32 AND ${generation} NOT GLOB '*[^0-9A-F]*'))`;
}

export async function getGroup(db: D1Database, chatId: number): Promise<GroupSettings | null> {
  const row = await db.prepare(`SELECT enabled,start_day,generation,award_cards,spicy_titles,time_zone,
    weekly_report,title_posts,quest_posts FROM achievement_groups WHERE chat_id=?`)
    .bind(chatId).first<StoredGroupSettings>();
  if (!row) return null;
  return {
    ...row,
    weekly_report: row.weekly_report ?? 1,
    title_posts: row.title_posts ?? row.award_cards,
    quest_posts: row.quest_posts ?? row.award_cards,
  };
}

/** Read the four chat notification switches; missing rows keep the permissive defaults. */
export function groupNotifications(group: GroupSettings | null): GroupNotifications {
  return {
    awardCards: Boolean(group?.award_cards ?? 1),
    weeklyReport: Boolean(group?.weekly_report ?? 1),
    titlePosts: Boolean(group?.title_posts ?? group?.award_cards ?? 1),
    questPosts: Boolean(group?.quest_posts ?? group?.award_cards ?? 1),
  };
}

/** Clear pending work and consent atomically with the group pause that owns this generation. */
export function pauseGroupDependents(db: D1Database, chatId: number, generation?: string) {
  const guard = generation === undefined ? '' : ` AND EXISTS (SELECT 1 FROM achievement_groups
    WHERE chat_id=? AND generation=? AND enabled=0)`;
  const params = generation === undefined ? [chatId] : [chatId, chatId, generation];
  return [
    ...revokeConversationGroup(db, chatId, generation),
    db.prepare(`UPDATE achievement_enrollments SET enabled=0,paused_by_group=1,progress_json='[]',
      last_day=NULL, comeback_last_message_ts=NULL, comeback_replies_since=NULL,
      generation=hex(randomblob(16)) WHERE chat_id=? AND enabled=1` + guard).bind(...params),
    db.prepare(`UPDATE achievement_awards SET announce_at=NULL,
      digest_at=CASE WHEN digest_at>0 THEN NULL ELSE digest_at END
      WHERE chat_id=? AND (announce_at IS NOT NULL OR digest_at>0)` + guard).bind(...params),
    db.prepare(`UPDATE achievement_reports SET state='cancelled'
      WHERE chat_id=? AND state IN ('ready','sending')` + guard).bind(...params),
    db.prepare(`UPDATE achievement_title_ceremonies SET state='cancelled'
      WHERE chat_id=? AND state IN ('ready','sending','retry')` + guard).bind(...params),
  ];
}

/** Idempotent settings toggle. Each genuine transition invalidates stale in-flight jobs. */
export async function setGroupEnabled(db: D1Database, chatId: number, enabled: boolean, now = new Date()) {
  const start = eligibleDay(now);
  const monday = mondayOf(start);
  const generation = crypto.randomUUID();
  const update = db.prepare(`INSERT INTO achievement_groups
    (chat_id,enabled,start_day,generation,weekly_report,title_posts,quest_posts)
    SELECT ?,?,?,?,1,1,1 WHERE ?=0 OR NOT EXISTS (
      SELECT 1 FROM app_settings WHERE scope=? AND json_extract(settings_json,'$.active')=0
    ) ON CONFLICT(chat_id) DO UPDATE SET enabled=excluded.enabled,
    start_day=excluded.start_day,generation=excluded.generation WHERE enabled<>excluded.enabled`)
    .bind(chatId, Number(enabled), start === monday ? start : shiftDay(monday, 7), generation,
      Number(enabled), BOT_MEMBERSHIP_PREFIX + chatId);
  const changes = [update];
  if (enabled) {
    changes.push(db.prepare(`UPDATE achievement_enrollments SET enabled=1,paused_by_group=0,start_day=?,
      generation=hex(randomblob(16)),next_album_check=0 WHERE chat_id=? AND ${groupPause()}
      AND EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1 AND generation=?)`)
      .bind(start, chatId, chatId, generation));
  } else changes.push(...pauseGroupDependents(db, chatId));
  await db.batch(changes);
  return getGroup(db, chatId);
}
export function getEnrollment(db: D1Database, chatId: number, userId: number) {
  return db.prepare(`SELECT *,(${groupPause()}) AS group_pause FROM achievement_enrollments WHERE chat_id=? AND user_id=?`)
    .bind(chatId, userId).first<Enrollment>();
}

/** Read the sender's participation and comeback award only in enabled groups. */
export function getParticipationForActivity(db: D1Database, chatId: number, userId: number) {
  return db.prepare(`SELECT e.enabled AS enrolled,(${groupPause('e.')}) AS group_pause,
    EXISTS (SELECT 1 FROM achievement_awards WHERE chat_id=g.chat_id AND user_id=? AND badge_id=?) AS earned
    FROM achievement_groups g LEFT JOIN achievement_enrollments e ON e.chat_id=g.chat_id AND e.user_id=?
    WHERE g.chat_id=? AND g.enabled=1`).bind(userId, COMEBACK.id, userId, chatId)
    .first<{ enrolled: number | null; group_pause: number | null; earned: number }>();
}

/** Start daily scoring at the next full UTC day after receipt, even for delayed messages. */
export function autoEnrollParticipant(db: D1Database, chatId: number, userId: number, now = new Date()) {
  return db.prepare(`INSERT INTO achievement_enrollments(chat_id,user_id,enabled,start_day,generation)
    SELECT ?,?,1,?,?
    WHERE EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1)
    ON CONFLICT(chat_id,user_id) DO UPDATE SET enabled=1,paused_by_group=0,start_day=excluded.start_day,
      generation=excluded.generation,next_album_check=0 WHERE ${groupPause('achievement_enrollments.')}`)
    .bind(chatId, userId, eligibleDay(now), crypto.randomUUID(), chatId);
}

/** Resume only an existing collection so an old button cannot recreate an erased album. */
export async function resumeParticipant(db: D1Database, chatId: number, userId: number, now = new Date()) {
  await db.prepare(`UPDATE achievement_enrollments SET enabled=1,paused_by_group=0,start_day=?,
    generation=?,next_album_check=0,last_day=NULL,progress_json='[]' WHERE chat_id=? AND user_id=? AND enabled=0
    AND EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1)`)
    .bind(eligibleDay(now), crypto.randomUUID(), chatId, userId, chatId).run();
}

/** Enrollment requires a currently enabled group. Replayed confirmations retain earned progress. */
export async function setEnrolled(db: D1Database, chatId: number, userId: number, enabled: boolean,
  now = new Date()) {
  if (enabled) {
    await db.prepare(`INSERT INTO achievement_enrollments(chat_id,user_id,enabled,start_day,generation)
      SELECT ?,?,1,?,? WHERE EXISTS(SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1)
      ON CONFLICT(chat_id,user_id) DO UPDATE SET enabled=1,paused_by_group=0,start_day=excluded.start_day,
      generation=excluded.generation,last_day=NULL,progress_json='[]' WHERE enabled=0`)
      .bind(chatId, userId, eligibleDay(now), crypto.randomUUID(), chatId).run();
  } else {
    await db.batch([
      ...revokeConversationMember(db, chatId, userId),
      db.prepare(`UPDATE achievement_enrollments SET enabled=0,paused_by_group=0,last_day=NULL,progress_json='[]',
        comeback_last_message_ts=NULL,comeback_replies_since=NULL,generation=?
        WHERE chat_id=? AND user_id=? AND (enabled=1 OR (${groupPause()}))`)
        .bind(crypto.randomUUID(), chatId, userId),
    ]);
  }
  return getEnrollment(db, chatId, userId);
}

/** Store the group's zone. Only zones from TIME_ZONES are accepted by the caller. */
export async function setGroupTimeZone(db: D1Database, chat: number, zone: string) {
  await db.prepare('UPDATE achievement_groups SET time_zone=? WHERE chat_id=?').bind(zone, chat).run();
}

function awardCardStatements(
  db: D1Database, chat: number, enabled: boolean, enabledOnly: boolean,
): D1PreparedStatement[] {
  const active = enabledOnly ? ' AND enabled=1' : '';
  const statements = [db.prepare(`UPDATE achievement_groups SET award_cards=?, cards_revision=cards_revision+1
    WHERE chat_id=? AND award_cards<>?${active}`)
    .bind(Number(enabled), chat, Number(enabled))];
  if (!enabled) {
    statements.push(db.prepare(`UPDATE achievement_awards
      SET announce_at=NULL,digest_at=CASE WHEN digest_at>0 THEN NULL ELSE digest_at END,
        comeback_reply_json=NULL,comeback_reply_at=NULL
      WHERE chat_id=? AND (announce_at IS NOT NULL OR digest_at>0 OR comeback_reply_at IS NOT NULL)`
        + (enabledOnly ? ' AND EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1)' : ''))
      .bind(...(enabledOnly ? [chat, chat] : [chat])));
  }
  return statements;
}

/**
 * Freeze legacy nullable switches at their current effective values before a
 * change, so a later badge-card toggle cannot silently move titles or quests.
 */
function materializeGroupNotifications(db: D1Database, chat: number, enabledOnly: boolean): D1PreparedStatement {
  return db.prepare(`UPDATE achievement_groups SET
    weekly_report=COALESCE(weekly_report,1),
    title_posts=COALESCE(title_posts,award_cards),
    quest_posts=COALESCE(quest_posts,award_cards)
    WHERE chat_id=?${enabledOnly ? ' AND enabled=1' : ''}
      AND (weekly_report IS NULL OR title_posts IS NULL OR quest_posts IS NULL)`)
    .bind(chat);
}

/** Apply the chat-wide switch and discard pending cards when it is turned off. */
export async function setAwardCards(db: D1Database, chat: number, enabled: boolean) {
  await db.batch([
    materializeGroupNotifications(db, chat, false),
    ...awardCardStatements(db, chat, enabled, false),
  ]);
}

/**
 * Apply several notification switches in one D1 transaction. Every statement
 * is guarded by `enabled=1`, so a disabled chat is never partially updated.
 */
export async function updateGroupNotifications(
  db: D1Database, chat: number, patch: GroupNotificationPatch,
): Promise<GroupSettings | null> {
  const statements: D1PreparedStatement[] = [materializeGroupNotifications(db, chat, true)];
  // A durable 429 alone blocks a settings wake-up; ordinary ready work must wake immediately.
  const titleRetryPending = `EXISTS (SELECT 1 FROM achievement_title_ceremonies
    WHERE chat_id=achievement_groups.chat_id AND state='retry') OR EXISTS (
    SELECT 1 FROM achievement_quests WHERE chat_id=achievement_groups.chat_id AND post_state='retry'
      AND generation=achievement_groups.generation)`;
  const wakeTitles = `,next_title_check=CASE WHEN ${titleRetryPending}
    THEN next_title_check ELSE 0 END`;
  if (patch.awardCards !== undefined) {
    statements.push(...awardCardStatements(db, chat, patch.awardCards, true));
  }
  if (patch.weeklyReport !== undefined) {
    statements.push(db.prepare(`UPDATE achievement_groups SET weekly_report=?${patch.weeklyReport ? ',next_report_check=0' : ''}
      WHERE chat_id=? AND enabled=1`)
      .bind(Number(patch.weeklyReport), chat));
  }
  if (patch.titlePosts !== undefined) {
    statements.push(db.prepare(`UPDATE achievement_groups SET title_posts=?${patch.titlePosts ? wakeTitles : ''}
      WHERE chat_id=? AND enabled=1`)
      .bind(Number(patch.titlePosts), chat));
  }
  if (patch.questPosts !== undefined) {
    statements.push(db.prepare(`UPDATE achievement_groups SET quest_posts=?${patch.questPosts ? wakeTitles : ''}
      WHERE chat_id=? AND enabled=1`)
      .bind(Number(patch.questPosts), chat));
  }
  if (statements.length) await db.batch(statements);
  return getGroup(db, chat);
}

/** Weekly photo is independent from badge cards and the title/quest ceremonies. */
export async function setWeeklyReport(db: D1Database, chat: number, enabled: boolean) {
  return updateGroupNotifications(db, chat, { weeklyReport: enabled });
}

/** Monday title ceremony posts; titles are still assigned when this is off. */
export async function setTitlePosts(db: D1Database, chat: number, enabled: boolean) {
  return updateGroupNotifications(db, chat, { titlePosts: enabled });
}

/** Weekly quest message and its progress updates. */
export async function setQuestPosts(db: D1Database, chat: number, enabled: boolean) {
  return updateGroupNotifications(db, chat, { questPosts: enabled });
}
export async function eraseAlbum(db: D1Database, chatId: number, userId: number, generation?: string) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('invalid album owner');
  const condition = 'chat_id=? AND user_id=? AND (? IS NULL OR generation=?)';
  const params = [chatId, userId, generation ?? null, generation ?? null];
  const results = await db.batch([
    ...revokeConversationMember(db, chatId, userId, generation),
    db.prepare(`DELETE FROM achievement_titles WHERE chat_id=? AND user_id=? AND
      EXISTS (SELECT 1 FROM achievement_enrollments WHERE ${condition})`)
      .bind(chatId, userId, ...params),
    db.prepare(`DELETE FROM achievement_awards WHERE chat_id=? AND user_id=? AND
      EXISTS (SELECT 1 FROM achievement_enrollments WHERE ${condition})`)
      .bind(chatId, userId, ...params),
    db.prepare(`DELETE FROM achievement_enrollments WHERE ${condition}`).bind(...params),
  ]);
  return results[results.length - 1].meta.changes > 0;
}
export async function listAwards(db: D1Database, chatId: number, userId = 0): Promise<Award[]> {
  const rows = await db.prepare(`SELECT badge_id,earned_day,result FROM achievement_awards
    WHERE chat_id=? AND user_id=? ORDER BY earned_day DESC,badge_id`).bind(chatId, userId).all<Award>();
  return rows.results;
}
export async function getProgress(db: D1Database, chatId: number, userId: number): Promise<BadgeProgress[]> {
  const row = await getEnrollment(db, chatId, userId);
  return row?.enabled ? JSON.parse(row.progress_json) : [];
}
