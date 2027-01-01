import type { D1Database } from '@cloudflare/workers-types';
import { isMediaKind, type MediaKind } from './media-kind';

/**
 * Current aggregate totals read back from D1 by the serialized CountersDO
 * writer. CountersDO keeps running totals in its own storage and uses these
 * reads only to seed a row it has not touched yet, then writes the exact new
 * total through the aggregate writer. Every caller runs inside
 * `blockConcurrencyWhile`, so read-then-write cannot interleave for one chat.
 */

export interface BaseCounterTotals {
  messageCount: number;
  wordCount: number;
  mediaCount: number;
  voiceCount: number;
  voiceDurationSeconds: number;
  videoNoteCount: number;
  videoNoteDurationSeconds: number;
  activityCount: number;
  chatDayWords: number;
  hourCount: number;
  bucketCount: number;
}

export interface ProfanityCounterTotals {
  userCount: number;
  words: Map<string, { count: number; userCount: number }>;
}

export interface CriminalCounterTotals {
  count: number;
  severity: number;
}

function toInt(value: unknown): number {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? '0'), 10);
  return Number.isFinite(n) ? n : 0;
}

async function firstRow<T>(db: D1Database, sql: string, params: unknown[]): Promise<T | undefined> {
  const res = await db.prepare(sql).bind(...params).all<T>();
  return (res.results as T[] | undefined)?.[0];
}

/** True when D1 predates the additive migration that added media_count. */
export function isMissingMediaCountColumnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no column named media_count|no such column:\s*(?:main\.)?(?:stats_daily_user\.)?media_count\b/i.test(message);
}

/** True when D1 predates the additive migration that created the breakdown table. */
export function isMissingMediaKindTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table:\s*(?:main\.)?stats_daily_media_kind\b/i.test(message);
}

/** True when migration 0037 (media kind breakdown table) is present. */
export async function hasMediaKindTable(db: D1Database): Promise<boolean> {
  try {
    await db.prepare('SELECT 1 FROM stats_daily_media_kind LIMIT 0').all();
    return true;
  } catch (error) {
    if (isMissingMediaKindTableError(error)) return false;
    throw error;
  }
}

/** True when migration 0036 (stats_daily_user.media_count) is present. */
export async function hasMediaCountColumn(db: D1Database): Promise<boolean> {
  try {
    await db.prepare('SELECT media_count FROM stats_daily_user LIMIT 0').all();
    return true;
  } catch (error) {
    if (isMissingMediaCountColumnError(error)) return false;
    throw error;
  }
}

/** Exact per-user/day kind totals from D1; a pre-0037 schema reads as empty. */
export async function readMediaKindTotals(
  db: D1Database,
  input: { chatId: number; userId: number; day: string },
): Promise<Partial<Record<MediaKind, number>>> {
  try {
    const res = await db.prepare(
      'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = ? AND day = ? AND user_id = ?',
    ).bind(input.chatId, input.day, input.userId).all<{ kind: string; count: number }>();
    const totals: Partial<Record<MediaKind, number>> = {};
    for (const row of (res.results || [])) {
      if (isMediaKind(row.kind)) totals[row.kind] = toInt(row.count);
    }
    return totals;
  } catch (error) {
    // A Worker published before migration 0037 runs keeps counting media; the
    // breakdown rows are written after the migration lands.
    if (isMissingMediaKindTableError(error)) return {};
    throw error;
  }
}

async function readUserDailyTotals(
  db: D1Database,
  chatId: number,
  day: string,
  userId: number,
): Promise<Record<string, unknown> | undefined> {
  try {
    return await firstRow<Record<string, unknown>>(
      db,
      `SELECT message_count, word_count, media_count, voice_count, voice_duration_seconds,
              video_note_count, video_note_duration_seconds
         FROM stats_daily_user WHERE chat_id = ? AND day = ? AND user_id = ?`,
      [chatId, day, userId],
    );
  } catch (error) {
    // A Worker published before migration 0036 runs (npm run deploy deploys
    // then migrates) still has to count messages. Fall back to the pre-0036
    // columns; media_count reads as 0 until the migration lands.
    if (!isMissingMediaCountColumnError(error)) throw error;
    return await firstRow<Record<string, unknown>>(
      db,
      `SELECT message_count, word_count, voice_count, voice_duration_seconds,
              video_note_count, video_note_duration_seconds
         FROM stats_daily_user WHERE chat_id = ? AND day = ? AND user_id = ?`,
      [chatId, day, userId],
    );
  }
}

export async function readBaseCounterTotals(
  db: D1Database,
  input: { chatId: number; userId: number; day: string; hour?: number; bucket?: string },
): Promise<BaseCounterTotals> {
  const { chatId, userId, day, hour, bucket } = input;
  const [user, activity, chatWords, hourRow, bucketRow] = await Promise.all([
    readUserDailyTotals(db, chatId, day, userId),
    firstRow<{ count: number }>(db, 'SELECT count FROM activity WHERE chat_id = ? AND day = ?', [chatId, day]),
    firstRow<{ words: number }>(
      db,
      'SELECT COALESCE(SUM(word_count), 0) AS words FROM stats_daily_user WHERE chat_id = ? AND day = ?',
      [chatId, day],
    ),
    hour === undefined
      ? Promise.resolve(undefined)
      : firstRow<{ message_count: number }>(
          db,
          'SELECT message_count FROM stats_daily_hour WHERE chat_id = ? AND day = ? AND hour = ?',
          [chatId, day, hour],
        ),
    bucket === undefined
      ? Promise.resolve(undefined)
      : firstRow<{ message_count: number }>(
          db,
          'SELECT message_count FROM stats_daily_bucket_user WHERE chat_id = ? AND day = ? AND bucket = ? AND user_id = ?',
          [chatId, day, bucket, userId],
        ),
  ]);

  return {
    messageCount: toInt(user?.message_count),
    wordCount: toInt(user?.word_count),
    mediaCount: toInt(user?.media_count),
    voiceCount: toInt(user?.voice_count),
    voiceDurationSeconds: toInt(user?.voice_duration_seconds),
    videoNoteCount: toInt(user?.video_note_count),
    videoNoteDurationSeconds: toInt(user?.video_note_duration_seconds),
    activityCount: toInt(activity?.count),
    chatDayWords: toInt(chatWords?.words),
    hourCount: toInt(hourRow?.message_count),
    bucketCount: toInt(bucketRow?.message_count),
  };
}

export async function readProfanityCounterTotals(
  db: D1Database,
  input: { chatId: number; userId: number; day: string; words: string[] },
): Promise<ProfanityCounterTotals> {
  const { chatId, userId, day, words } = input;
  const [user, ...wordRows] = await Promise.all([
    firstRow<{ profanity_count: number }>(
      db,
      'SELECT profanity_count FROM stats_daily_user WHERE chat_id = ? AND day = ? AND user_id = ?',
      [chatId, day, userId],
    ),
    ...words.map((word) =>
      Promise.all([
        firstRow<{ count: number }>(
          db,
          'SELECT count FROM stats_daily_profanity_word WHERE chat_id = ? AND day = ? AND word = ?',
          [chatId, day, word],
        ),
        firstRow<{ count: number }>(
          db,
          'SELECT count FROM stats_daily_profanity_word_user WHERE chat_id = ? AND day = ? AND word = ? AND user_id = ?',
          [chatId, day, word, userId],
        ),
      ]),
    ),
  ]);

  const totals = new Map<string, { count: number; userCount: number }>();
  words.forEach((word, i) => {
    const [wordRow, wordUserRow] = wordRows[i];
    totals.set(word, { count: toInt(wordRow?.count), userCount: toInt(wordUserRow?.count) });
  });
  return { userCount: toInt(user?.profanity_count), words: totals };
}

export async function readCriminalCounterTotals(
  db: D1Database,
  input: { chatId: number; userId: number; day: string },
): Promise<CriminalCounterTotals> {
  const row = await firstRow<{ criminal_count: number; criminal_severity: number }>(
    db,
    'SELECT criminal_count, criminal_severity FROM stats_daily_user WHERE chat_id = ? AND day = ? AND user_id = ?',
    [input.chatId, input.day, input.userId],
  );
  return { count: toInt(row?.criminal_count), severity: toInt(row?.criminal_severity) };
}
