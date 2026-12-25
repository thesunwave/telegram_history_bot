import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../../core/env';
import { Logger } from '../../core/logger';
import type { WrappedTitle, WrappedTitleId } from './titles';
import {
  buildChatWrapped, defaultWrappedYear, wrappedThrough, type WrappedData, type WrappedMe,
} from './wrapped';

/**
 * Wrapped is served from snapshots. A job rebuilds each eligible group's year once a
 * day during the season until publication or December 31. A send with unknown
 * delivery status must keep the original snapshot too.
 */

/** A group needs this much of a year before it gets a Wrapped. */
export const WRAPPED_MIN = { messages: 1000, members: 3, activeDays: 30 } as const;
/** Limit expensive builds per daily run. Pending checks have a separate budget. */
const BUILDS_PER_RUN = 2;
const CANDIDATES_PER_SLOT = 4;
const UNPUBLISHED = "COALESCE(announcement_state, '') NOT IN ('sending', 'sent')";

const SPICY: Record<string, 'profanity' | 'criminal'> = {
  shoemaker: 'profanity', intellectual: 'profanity', recidivist: 'criminal', lawful: 'criminal',
};

export interface WrappedModules {
  profanity: boolean;
  criminal: boolean;
}

/** Snapshots are built in December for the current year and in January for the year just closed. */
export function wrappedJobYear(now: Date): number | null {
  const month = now.getUTCMonth();
  if (month === 11) return now.getUTCFullYear();
  if (month === 0) return now.getUTCFullYear() - 1;
  return null;
}

/** Groups with enough activity in the year, most active first. */
export async function listEligibleWrappedChats(db: D1Database, year: number, through: string): Promise<number[]> {
  const { results } = await db.prepare(
    `SELECT chat_id FROM stats_daily_user
     WHERE chat_id < 0 AND user_id > 0 AND day >= ? AND day <= ? AND message_count > 0
     GROUP BY chat_id
     HAVING SUM(message_count) >= ? AND COUNT(DISTINCT user_id) >= ? AND COUNT(DISTINCT day) >= ?
     ORDER BY SUM(message_count) DESC`,
  ).bind(`${year}-01-01`, through, WRAPPED_MIN.messages, WRAPPED_MIN.members, WRAPPED_MIN.activeDays)
    .all<{ chat_id: number }>();
  return results.map(row => Number(row.chat_id));
}

/**
 * What a reset or an erasure changes in the year's aggregates. Writes are made conditional
 * on it, so a snapshot built from rows deleted meanwhile is dropped instead of stored.
 */
const FINGERPRINT_SQL = `(SELECT
    (SELECT COUNT(*) || ':' || COALESCE(SUM(message_count), 0) || ':' || COALESCE(SUM(profanity_count), 0) || ':' ||
        COALESCE(SUM(criminal_count), 0)
      FROM stats_daily_user WHERE chat_id = ? AND day >= ? AND day <= ?) || ':' ||
    (SELECT COUNT(*) FROM stats_forwards WHERE chat_id = ? AND day >= ? AND day <= ?) || ':' ||
    (SELECT COALESCE(SUM(count), 0) FROM stats_daily_profanity_word WHERE chat_id = ? AND day >= ? AND day <= ?))`;
/** Bind values for one FINGERPRINT_SQL: the chat and the range, once per source table. */
const fingerprintArgs = (chatId: number, from: string, through: string) =>
  [chatId, from, through, chatId, from, through, chatId, from, through];

/** Builds and stores one group's snapshot, replacing every personal block of that year; returns the members stored. */
export async function storeWrappedSnapshot(db: D1Database, chatId: number, year: number, through: string, now: Date) {
  const from = `${year}-01-01`;
  const before = await db.prepare(`SELECT ${FINGERPRINT_SQL} AS fingerprint`).bind(...fingerprintArgs(chatId, from, through))
    .first<{ fingerprint: string }>();
  const fingerprint = before?.fingerprint ?? '';
  const { data, members } = await buildChatWrapped(db, chatId, { year, through });
  // The build must still qualify: an erasure that landed before the fingerprint leaves nothing to show.
  if (data.totals.messages < WRAPPED_MIN.messages || data.totals.members < WRAPPED_MIN.members
    || data.totals.activeDays < WRAPPED_MIN.activeDays) return 0;
  // The fingerprint is checked once, by the group row's write; member rows follow only that build.
  const buildId = `${now.getTime()}:${crypto.randomUUID()}`;
  const ownBuild = 'EXISTS (SELECT 1 FROM wrapped_snapshots WHERE chat_id = ? AND year = ? AND build_id = ?)';
  const statements = [
    db.prepare(`INSERT INTO wrapped_snapshots (chat_id, year, built_through, built_at, build_id, data_json)
      SELECT ?, ?, ?, ?, ?, ? WHERE ${FINGERPRINT_SQL} = ?
      ON CONFLICT(chat_id, year) DO UPDATE SET built_through = excluded.built_through,
        built_at = excluded.built_at, build_id = excluded.build_id, data_json = excluded.data_json
      WHERE ${UNPUBLISHED} AND wrapped_snapshots.built_through <= excluded.built_through`)
      .bind(chatId, year, through, Math.floor(now.getTime() / 1000), buildId, JSON.stringify(data),
        ...fingerprintArgs(chatId, from, through), fingerprint),
    db.prepare(`DELETE FROM wrapped_member_snapshots WHERE chat_id = ? AND year = ? AND ${ownBuild}`)
      .bind(chatId, year, chatId, year, buildId),
    ...members.map(member => db.prepare(
      `INSERT INTO wrapped_member_snapshots (chat_id, year, user_id, data_json) SELECT ?, ?, ?, ? WHERE ${ownBuild}`,
    ).bind(chatId, year, member.userId, JSON.stringify(member.me), chatId, year, buildId)),
  ];
  const results = await db.batch(statements);
  const stored = Number(results[0]?.meta?.changes ?? 0) > 0;
  return stored ? members.length : 0;
}

const DAY_MS = 86_400_000;
/** How long after a day ends its asynchronous profanity and criminal counts may still land. */
const PENDING_GRACE_MS = 2 * DAY_MS;

/**
 * Whether a recently ended day in the range still has accepted messages whose counts are not
 * written. Building then would freeze an undercount, so the job waits. Every day that ended
 * less than the grace period ago is checked; an older stuck day no longer blocks the build.
 */
async function hasPendingDay(db: D1Database, chatId: number, from: string, through: string, now: Date) {
  const oldestOpen = new Date(now.getTime() - PENDING_GRACE_MS).toISOString().slice(0, 10);
  const start = oldestOpen > from ? oldestOpen : from;
  if (start > through) return false;
  const row = await db.prepare(
    `SELECT 1 AS pending FROM stats_daily_pipeline_progress
     WHERE chat_id = ? AND day >= ? AND day <= ? AND pending_count > 0 LIMIT 1`,
  ).bind(chatId, start, through).first<{ pending: number }>();
  return Boolean(row);
}

/**
 * One job step: refresh eligible groups whose snapshot is older than `through`. Each run
 * rotates only within the oldest `built_through` bucket, then appends newer buckets, so
 * never-built and older groups are considered first regardless of the rotation offset.
 */
export async function runWrappedSnapshots(env: Pick<Env, 'DB'>, now: Date, limit = BUILDS_PER_RUN) {
  const year = wrappedJobYear(now);
  if (year === null || !env.DB) return { built: 0 };
  const through = wrappedThrough(year, now);
  const from = `${year}-01-01`;
  if (through < from) return { built: 0 };
  const eligible = await listEligibleWrappedChats(env.DB, year, through);
  if (!eligible.length) return { built: 0 };
  const { results } = await env.DB.prepare(`SELECT chat_id, built_through, ${UNPUBLISHED} AS editable
    FROM wrapped_snapshots WHERE year = ?`)
    .bind(year).all<{ chat_id: number; built_through: string; editable: number }>();
  const stored = new Map(results.map(row => [Number(row.chat_id), row]));
  const stalest = eligible.filter(chatId => {
    const row = stored.get(chatId);
    return !row || (row.editable && row.built_through < through);
  }).sort((a, b) => (stored.get(a)?.built_through ?? '').localeCompare(stored.get(b)?.built_through ?? '') || a - b);
  if (!stalest.length) return { built: 0 };
  const oldestThrough = stored.get(stalest[0])?.built_through ?? '';
  const oldest = stalest.filter(chatId => (stored.get(chatId)?.built_through ?? '') === oldestThrough);
  const newer = stalest.filter(chatId => (stored.get(chatId)?.built_through ?? '') !== oldestThrough);
  const offset = Math.floor(now.getTime() / DAY_MS) % oldest.length;
  const due = [...oldest.slice(offset), ...oldest.slice(0, offset), ...newer]
    .slice(0, limit * CANDIDATES_PER_SLOT);
  let built = 0;
  let tried = 0;
  for (const chatId of due) {
    if (tried >= limit) break;
    try {
      if (await hasPendingDay(env.DB, chatId, from, through, now)) continue;
      tried++;
      // A skipped write (the aggregates changed under the build) is retried on a later run.
      if (await storeWrappedSnapshot(env.DB, chatId, year, through, now)) built++;
    } catch (error) {
      Logger.warn('Wrapped snapshot failed', { op: 'wrapped', errorName: error instanceof Error ? error.name : 'UnknownError' });
    }
  }
  return { built };
}

/** Groups among `chatIds` that have a snapshot for `year`. */
export async function listWrappedChats(db: D1Database, year: number, chatIds: number[]): Promise<number[]> {
  const groups = chatIds.filter(id => Number.isSafeInteger(id) && id < 0);
  if (!groups.length) return [];
  // D1 allows 100 bound parameters per statement.
  const found: number[] = [];
  for (let i = 0; i < groups.length; i += 90) {
    const chunk = groups.slice(i, i + 90);
    const { results } = await db.prepare(
      `SELECT chat_id FROM wrapped_snapshots WHERE year = ? AND chat_id IN (${chunk.map(() => '?').join(',')})`,
    ).bind(year, ...chunk).all<{ chat_id: number }>();
    found.push(...results.map(row => Number(row.chat_id)));
  }
  return found;
}

function allowedTitles(titles: WrappedTitle[], modules: WrappedModules): WrappedTitle[] {
  return titles.filter(title => {
    const module = SPICY[title.id as WrappedTitleId];
    return !module || modules[module];
  });
}

/** Removes what the chat or the installation has switched off since the build. */
export function applyWrappedModules(data: WrappedData, me: WrappedMe | null, modules: WrappedModules): WrappedData {
  let personal: WrappedMe | null = null;
  if (me) {
    const titles = allowedTitles(me.titles ?? [], modules);
    personal = {
      ...me,
      profanity: modules.profanity ? me.profanity : null,
      criminal: modules.criminal ? me.criminal : null,
      titles,
      title: titles[0] ?? { id: 'soul', value: me.share },
      runnerUp: titles[1] ?? null,
    };
  }
  return {
    ...data,
    modules: { ...modules },
    profanity: modules.profanity ? data.profanity : null,
    criminal: modules.criminal ? data.criminal : null,
    me: personal,
  };
}

/** The stored year for one viewer, or null when the group has no snapshot. */
export async function readWrapped(
  db: D1Database, chatId: number, year: number, viewerId: number, modules: WrappedModules,
): Promise<(WrappedData & { buildId: string }) | null> {
  const [group, member] = await db.batch([
    db.prepare('SELECT data_json, build_id FROM wrapped_snapshots WHERE chat_id = ? AND year = ?').bind(chatId, year),
    db.prepare('SELECT data_json FROM wrapped_member_snapshots WHERE chat_id = ? AND year = ? AND user_id = ?')
      .bind(chatId, year, viewerId),
  ]);
  const groupRow = group.results?.[0] as { data_json?: string; build_id: string } | undefined;
  if (!groupRow?.data_json) return null;
  const memberRow = member.results?.[0] as { data_json?: string } | undefined;
  const data = JSON.parse(groupRow.data_json) as WrappedData;
  const me = memberRow?.data_json ? JSON.parse(memberRow.data_json) as WrappedMe : null;
  return { ...applyWrappedModules(data, me, modules), buildId: groupRow.build_id };
}

export { defaultWrappedYear };
