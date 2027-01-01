import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import {
  progressAcceptBaseStatement,
  progressAcceptPendingStatement,
  progressResolveStatement,
  type ProgressCategory,
  type ProgressCounts,
} from './pipeline-progress';
import {
  hasMediaKindTable,
  isMissingMediaCountColumnError,
  isMissingMediaKindTableError,
} from './d1-counter-reader';
import { isMediaKind, type MediaKind } from './media-kind';

/**
 * Best-effort dual-write of daily D1 aggregates from serialized CountersDO
 * mutation paths. All functions are pure write helpers: each emits one
 * `D1Database.batch(...)` (a single SQL transaction per the D1 docs), plus
 * `writeActivityAggregates` uses bounded fallback batches (and idempotent
 * repairs) when it detects a schema that predates migrations 0036/0037.
 * Callers wrap them in try/catch because aggregate failures must never reverse
 * or throw after legacy KV mutations have completed.
 *
 * Privacy: no raw message text, usernames, profanity words, user IDs, or raw day
 * values ever appear in logs. Errors are logged with the base36 chat identity
 * and the operation category only.
 */

/** Coverage status written by live events. Never 'complete'; Phase 3 reads require backfill + parity. */
export const COVERAGE_STATUS_LIVE = 'live' as const;
/** Default status for categories a live event did not touch (also the DDL default). */
export const COVERAGE_STATUS_NONE = 'none' as const;

export interface ActivityAggregateWrite {
  chatId: number;
  day: string;
  userId: number;
  username: string;
  /** Exact post-KV user/day message total from serialized CountersDO. */
  messageCount: number;
  /** Exact post-KV chat/day activity total from serialized CountersDO. */
  activityCount: number;
  /** Valid 0-23 integer; anything else suppresses hour/bucket rows. */
  hour?: number;
  /** Exact post-KV total for `hour`; absent suppresses the hour row. */
  hourCount?: number;
  /** Derived activity time bucket (night/morning/noon/evening) for the valid hour. */
  bucket?: string;
  /** Exact post-KV total for `bucket`; absent suppresses the bucket row. */
  bucketCount?: number;
  /** Exact post-KV user/day word total. */
  wordCount: number;
  /** Exact post-KV user/day media message total from serialized CountersDO. */
  mediaCount: number;
  /** Exact post-KV media totals by kind to upsert (may hold several pending kinds). */
  mediaKindCounts?: ReadonlyArray<{ kind: MediaKind; count: number }>;
  /** Exact post-KV media totals. Omit both fields for an untouched media family. */
  voiceCount?: number;
  voiceDurationSeconds?: number;
  videoNoteCount?: number;
  videoNoteDurationSeconds?: number;
  /** Duration of this event's single voice message / video note; kept as a daily max. */
  voiceMessageDurationSeconds?: number;
  videoNoteMessageDurationSeconds?: number;
  /** Message timestamp (epoch seconds); absent → last_message_ts stays untouched/0. */
  ts?: number;
  /** Day-local monotonic sequence allocated by CountersDO; present → progress rows written. */
  sequence?: number;
  /** Max timestamp observed for completed base work (defaults to `ts`). */
  completedThroughTs?: number;
}

/** Authoritative resolve values computed by CountersDO for a category ack. */
export interface ProgressResolveInput {
  acceptedSeq: number;
  counts: ProgressCounts;
  completedThroughTs: number;
}

export interface ProfanityAggregateWrite {
  chatId: number;
  day: string;
  userId: number;
  username: string;
  /** Exact post-KV user/day profanity total. */
  count: number;
  /** Exact post-KV word totals for only the words touched by this event. */
  words: Array<{ word: string; count: number; userCount: number }>;
  /** Present → the write also acks the category as completed. */
  progress?: ProgressResolveInput;
}

export interface CriminalAggregateWrite {
  chatId: number;
  day: string;
  userId: number;
  username: string;
  /** Exact post-KV user/day violation total. */
  violationCount: number;
  /** Exact post-KV user/day severity total. */
  totalSeverity: number;
  /**
   * Prepared criminal_violations inserts. Keeping them in this batch makes the
   * durable rows atomic with the aggregate and progress outcome.
   */
  violationStatements?: D1PreparedStatement[];
  /** Present → the write also acks the category as completed. */
  progress?: ProgressResolveInput;
}

/**
 * Upsert a user's exact post-KV daily base totals. The live path writes absolute
 * snapshots rather than deltas so a backfill that read the same newer KV value
 * cannot double-count by committing first. Media families that were untouched
 * by the event are preserved on conflict. Also carries the legacy `activity`
 * table upsert so a normal base write performs exactly one D1 batch.
 */
const USER_DAILY_UPSERT_ACTIVITY = `
  INSERT INTO stats_daily_user
    (chat_id, day, user_id, message_count, word_count, media_count, voice_count, voice_duration_seconds,
     video_note_count, video_note_duration_seconds, profanity_count, criminal_count, criminal_severity, last_message_ts,
     voice_max_duration_seconds, video_note_max_duration_seconds)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)
  ON CONFLICT(chat_id, day, user_id) DO UPDATE SET
    message_count = excluded.message_count,
    word_count = excluded.word_count,
    media_count = excluded.media_count,
    voice_count = CASE WHEN ? = 1 THEN excluded.voice_count ELSE stats_daily_user.voice_count END,
    voice_duration_seconds = CASE WHEN ? = 1 THEN excluded.voice_duration_seconds ELSE stats_daily_user.voice_duration_seconds END,
    video_note_count = CASE WHEN ? = 1 THEN excluded.video_note_count ELSE stats_daily_user.video_note_count END,
    video_note_duration_seconds = CASE WHEN ? = 1 THEN excluded.video_note_duration_seconds ELSE stats_daily_user.video_note_duration_seconds END,
    last_message_ts = MAX(COALESCE(stats_daily_user.last_message_ts, 0), COALESCE(excluded.last_message_ts, 0)),
    voice_max_duration_seconds = MAX(stats_daily_user.voice_max_duration_seconds, excluded.voice_max_duration_seconds),
    video_note_max_duration_seconds = MAX(stats_daily_user.video_note_max_duration_seconds, excluded.video_note_max_duration_seconds)
`;

/** Pre-migration 0036 shape, used only during a deploy-before-migrate rollout. */
const USER_DAILY_UPSERT_ACTIVITY_LEGACY = `
  INSERT INTO stats_daily_user
    (chat_id, day, user_id, message_count, word_count, voice_count, voice_duration_seconds,
     video_note_count, video_note_duration_seconds, profanity_count, criminal_count, criminal_severity, last_message_ts,
     voice_max_duration_seconds, video_note_max_duration_seconds)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)
  ON CONFLICT(chat_id, day, user_id) DO UPDATE SET
    message_count = excluded.message_count,
    word_count = excluded.word_count,
    voice_count = CASE WHEN ? = 1 THEN excluded.voice_count ELSE stats_daily_user.voice_count END,
    voice_duration_seconds = CASE WHEN ? = 1 THEN excluded.voice_duration_seconds ELSE stats_daily_user.voice_duration_seconds END,
    video_note_count = CASE WHEN ? = 1 THEN excluded.video_note_count ELSE stats_daily_user.video_note_count END,
    video_note_duration_seconds = CASE WHEN ? = 1 THEN excluded.video_note_duration_seconds ELSE stats_daily_user.video_note_duration_seconds END,
    last_message_ts = MAX(COALESCE(stats_daily_user.last_message_ts, 0), COALESCE(excluded.last_message_ts, 0)),
    voice_max_duration_seconds = MAX(stats_daily_user.voice_max_duration_seconds, excluded.voice_max_duration_seconds),
    video_note_max_duration_seconds = MAX(stats_daily_user.video_note_max_duration_seconds, excluded.video_note_max_duration_seconds)
`;

const MEDIA_KIND_UPSERT = `
  INSERT INTO stats_daily_media_kind (chat_id, day, user_id, kind, count)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(chat_id, day, user_id, kind) DO UPDATE SET count = excluded.count
`;

const USER_DAILY_UPSERT_PROFANITY = `
  INSERT INTO stats_daily_user (chat_id, day, user_id, profanity_count)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(chat_id, day, user_id) DO UPDATE SET
    profanity_count = excluded.profanity_count
`;

const USER_DAILY_UPSERT_CRIMINAL = `
  INSERT INTO stats_daily_user (chat_id, day, user_id, criminal_count, criminal_severity)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(chat_id, day, user_id) DO UPDATE SET
    criminal_count = excluded.criminal_count,
    criminal_severity = excluded.criminal_severity
`;

const USER_PROFILE_UPSERT = `
  INSERT INTO stats_chat_user_profile (chat_id, user_id, username, last_message_ts)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(chat_id, user_id) DO UPDATE SET
    username = CASE
      WHEN excluded.last_message_ts >= COALESCE(stats_chat_user_profile.last_message_ts, 0)
        THEN excluded.username
      ELSE stats_chat_user_profile.username
    END,
    -- A directory sort key belongs to the display name it was derived from.
    name_sort_key = CASE
      WHEN excluded.last_message_ts >= COALESCE(stats_chat_user_profile.last_message_ts, 0)
        AND excluded.username <> stats_chat_user_profile.username THEN NULL
      ELSE stats_chat_user_profile.name_sort_key
    END,
    last_message_ts = MAX(COALESCE(stats_chat_user_profile.last_message_ts, 0), COALESCE(excluded.last_message_ts, 0))
  -- Skip writes that would leave the profile unchanged (retries, older/equal timestamps).
  WHERE excluded.last_message_ts > COALESCE(stats_chat_user_profile.last_message_ts, 0)
     OR (excluded.last_message_ts >= COALESCE(stats_chat_user_profile.last_message_ts, 0)
         AND excluded.username <> stats_chat_user_profile.username)
`;

/**
 * Category-only profile fill for profanity/criminal writes. These events carry a
 * username but no message timestamp, so they must never invent `now` as a
 * timestamp nor regress an existing username. They only insert a missing
 * profile conservatively (username present, last_message_ts unknown) and leave
 * any existing profile untouched.
 */
const USER_PROFILE_INSERT_IF_MISSING = `
  INSERT INTO stats_chat_user_profile (chat_id, user_id, username, last_message_ts)
  VALUES (?, ?, ?, NULL)
  ON CONFLICT(chat_id, user_id) DO NOTHING
`;

const HOUR_UPSERT = `
  INSERT INTO stats_daily_hour (chat_id, day, hour, message_count)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(chat_id, day, hour) DO UPDATE SET
    message_count = excluded.message_count
`;

const BUCKET_USER_UPSERT = `
  INSERT INTO stats_daily_bucket_user (chat_id, day, bucket, user_id, message_count)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(chat_id, day, bucket, user_id) DO UPDATE SET
    message_count = excluded.message_count
`;

const PROFANITY_WORD_UPSERT = `
  INSERT INTO stats_daily_profanity_word (chat_id, day, word, count)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(chat_id, day, word) DO UPDATE SET
    count = excluded.count
`;

const PROFANITY_WORD_USER_UPSERT = `
  INSERT INTO stats_daily_profanity_word_user (chat_id, day, word, user_id, count)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(chat_id, day, word, user_id) DO UPDATE SET
    count = excluded.count
`;

/**
 * Live coverage upsert. Statuses only ever upgrade to 'live' (never reset to
 * 'none' for a category already live-written). Source is always 'live'; no fake
 * 'complete' status is ever written, so historical days stay ineligible for the
 * Phase 3 D1 read path until backfill + parity mark them complete. Taking
 * ownership also clears any backfill-only provenance reason_code: the reason
 * applies solely to backfill reasoning and is stale once live owns the day.
 */
const COVERAGE_UPSERT = `
  INSERT INTO stats_daily_coverage
    (chat_id, day, base_status, profanity_status, criminal_status, source, updated_at)
  VALUES (?, ?, ?, ?, ?, 'live', ?)
  ON CONFLICT(chat_id, day) DO UPDATE SET
    base_status = CASE WHEN excluded.base_status = 'live' THEN 'live' ELSE base_status END,
    profanity_status = CASE WHEN excluded.profanity_status = 'live' THEN 'live' ELSE profanity_status END,
    criminal_status = CASE WHEN excluded.criminal_status = 'live' THEN 'live' ELSE criminal_status END,
    source = 'live',
    reason_code = NULL,
    updated_at = excluded.updated_at
`;

/** Legacy chat/day total upsert, kept identical to the pre-Phase-2 behavior. */
const ACTIVITY_LEGACY_UPSERT = `
  INSERT INTO activity (chat_id, day, count) VALUES (?, ?, ?)
  ON CONFLICT(chat_id, day) DO UPDATE SET count = excluded.count
`;

function isUsableHour(hour: number | undefined): hour is number {
  return (
    typeof hour === 'number' &&
    Number.isInteger(hour) &&
    hour >= 0 &&
    hour <= 23
  );
}

function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function profileStatement(
  db: D1Database,
  chatId: number,
  userId: number,
  username: string,
  lastSeenTs: number,
): D1PreparedStatement {
  return db.prepare(USER_PROFILE_UPSERT).bind(chatId, userId, username, lastSeenTs);
}

function profileInsertIfMissing(
  db: D1Database,
  chatId: number,
  userId: number,
  username: string,
): D1PreparedStatement {
  return db.prepare(USER_PROFILE_INSERT_IF_MISSING).bind(chatId, userId, username);
}

function coverageStatement(
  db: D1Database,
  chatId: number,
  day: string,
  baseStatus: typeof COVERAGE_STATUS_LIVE | typeof COVERAGE_STATUS_NONE,
  profanityStatus: typeof COVERAGE_STATUS_LIVE | typeof COVERAGE_STATUS_NONE,
  criminalStatus: typeof COVERAGE_STATUS_LIVE | typeof COVERAGE_STATUS_NONE,
  nowSec: number,
): D1PreparedStatement {
  return db.prepare(COVERAGE_UPSERT).bind(chatId, day, baseStatus, profanityStatus, criminalStatus, nowSec);
}

/**
 * D1 `db.batch()` resolves with `D1Result[]` even when a statement inside
 * failed: per-statement failures surface as a per-result `error` field instead
 * of a rejection (whole-batch failures still reject). Any such failure makes
 * the aggregate batch unsafe, so the writer fails closed: it throws so the
 * caller's existing integrity-failure handling poisons the stream instead of
 * confirming progress. Privacy: the throw carries only a fixed generic message
 * — never the D1 error payload, which can embed fragments of the failed SQL.
 */
function assertAggregateBatchSuccess(
  statements: D1PreparedStatement[],
  results: D1Result<unknown>[],
): void {
  if (results.length !== statements.length) {
    throw new Error('d1 aggregate batch returned incomplete results');
  }
  for (const result of results) {
    if (result === null || result === undefined) {
      throw new Error('d1 aggregate batch statement failed');
    }
    if (
      (result as unknown as { error?: unknown }).error !== undefined ||
      (result as unknown as { success?: boolean }).success === false
    ) {
      throw new Error('d1 aggregate batch statement failed');
    }
  }
}

/**
 * Base message aggregate batch: one D1 batch invocation per call, plus bounded
 * fallback batches and idempotent aggregate repairs when the Worker runs against
 * a schema that predates migration 0036 (media_count column) and/or 0037 (media
 * kind table). Progress acceptance is written once and never replayed.
 */
export async function writeActivityAggregates(
  db: D1Database,
  input: ActivityAggregateWrite,
): Promise<D1Result<unknown>[]> {
  const { chatId, day, userId, username, ts } = input;
  const mediaKindCounts = input.mediaKindCounts ?? [];
  for (const entry of mediaKindCounts) {
    if (!isMediaKind(entry.kind) || !Number.isInteger(entry.count) || entry.count < 0) {
      throw new Error('invalid media kind aggregate');
    }
  }

  const voiceTouched = input.voiceCount !== undefined || input.voiceDurationSeconds !== undefined;
  const videoNoteTouched = input.videoNoteCount !== undefined || input.videoNoteDurationSeconds !== undefined;
  const voiceCount = input.voiceCount ?? 0;
  const voiceDurationSeconds = input.voiceDurationSeconds ?? 0;
  const videoNoteCount = input.videoNoteCount ?? 0;
  const videoNoteDurationSeconds = input.videoNoteDurationSeconds ?? 0;
  // Absent ts binds 0: max() never regresses an existing timestamp and a fresh
  // row stores 0 as "unknown" instead of clobbering anything.
  const lastMessageTs = ts ?? 0;

  const userDailyStatement = (includeMediaCount: boolean) => {
    const args: Array<number | string> = [chatId, day, userId, input.messageCount, input.wordCount];
    if (includeMediaCount) args.push(input.mediaCount);
    args.push(
      voiceCount,
      voiceDurationSeconds,
      videoNoteCount,
      videoNoteDurationSeconds,
      lastMessageTs,
      Math.max(0, Math.round(input.voiceMessageDurationSeconds ?? 0)),
      Math.max(0, Math.round(input.videoNoteMessageDurationSeconds ?? 0)),
      voiceTouched ? 1 : 0,
      voiceTouched ? 1 : 0,
      videoNoteTouched ? 1 : 0,
      videoNoteTouched ? 1 : 0,
    );
    return db
      .prepare(includeMediaCount ? USER_DAILY_UPSERT_ACTIVITY : USER_DAILY_UPSERT_ACTIVITY_LEGACY)
      .bind(...args);
  };
  const buildStatements = (includeMediaCount: boolean, includeMediaKindTable: boolean) => {
    const list: D1PreparedStatement[] = [userDailyStatement(includeMediaCount)];
    list.push(profileStatement(db, chatId, userId, username, lastMessageTs));

    if (isUsableHour(input.hour) && input.hourCount !== undefined) {
      list.push(db.prepare(HOUR_UPSERT).bind(chatId, day, input.hour, input.hourCount));
      if (
        typeof input.bucket === 'string' &&
        input.bucket.length > 0 &&
        input.bucketCount !== undefined
      ) {
        list.push(
          db.prepare(BUCKET_USER_UPSERT).bind(chatId, day, input.bucket, userId, input.bucketCount),
        );
      }
    }

    list.push(
      coverageStatement(db, chatId, day, COVERAGE_STATUS_LIVE, COVERAGE_STATUS_NONE, COVERAGE_STATUS_NONE, unixSeconds()),
    );
    // Legacy activity total rides the same transaction so a normal base message
    // performs exactly one D1 batch invocation in total.
    list.push(db.prepare(ACTIVITY_LEGACY_UPSERT).bind(chatId, day, input.activityCount));

    // Pipeline progress in the same batch: base accepted+completed and both async
    // categories accepted+pending. Only when the serialized allocator supplied a
    // sequence (retries without a sequence never double-accept).
    if (input.sequence !== undefined) {
      const seq = input.sequence;
      const throughTs = input.completedThroughTs ?? lastMessageTs;
      const nowSec = unixSeconds();
      list.push(progressAcceptBaseStatement(db, chatId, day, seq, seq, throughTs, nowSec));
      list.push(progressAcceptPendingStatement(db, chatId, day, 'profanity', seq, nowSec));
      list.push(progressAcceptPendingStatement(db, chatId, day, 'criminal', seq, nowSec));
    }

    if (includeMediaKindTable) {
      for (const entry of mediaKindCounts) {
        list.push(db.prepare(MEDIA_KIND_UPSERT).bind(chatId, day, userId, entry.kind, entry.count));
      }
    }
    return list;
  };

  let statements = buildStatements(true, true);
  let results: D1Result<unknown>[] = [];
  try {
    results = await db.batch(statements);
  } catch (error) {
    // A Worker can be published before its migrations when a self-hosted
    // deploy runs first. Retry the atomic batch without the schema that is not
    // there yet so counters keep updating. After a successful fallback, repair
    // only the aggregates that became available since that batch; progress
    // acceptance is never replayed because it increments pending_count.
    const missingCount = isMissingMediaCountColumnError(error);
    const missingKind = isMissingMediaKindTableError(error);
    if (!missingCount && !missingKind) throw error;
    let hasCountColumn = await hasMediaCountColumn(db);
    let hasKindTable = await hasMediaKindTable(db);
    for (let attempt = 0; ; attempt++) {
      statements = buildStatements(hasCountColumn, hasKindTable);
      try {
        results = await db.batch(statements);
      } catch (retryError) {
        // The schema can still move between a probe and this batch; rebuild
        // from fresh probes instead of letting a recoverable error escape.
        const missingOnRetry = isMissingMediaCountColumnError(retryError) ||
          isMissingMediaKindTableError(retryError);
        if (!missingOnRetry || attempt >= 2) throw retryError;
        hasCountColumn = await hasMediaCountColumn(db);
        hasKindTable = await hasMediaKindTable(db);
        continue;
      }
      // Repair only newly available aggregates; these upserts are absolute
      // snapshots and never touch progress or acceptance rows.
      let repairedCount = hasCountColumn;
      let repairedKind = hasKindTable;
      for (let repairAttempt = 0; repairAttempt < 2; repairAttempt++) {
        const [countNow, kindNow] = await Promise.all([
          hasMediaCountColumn(db),
          hasMediaKindTable(db),
        ]);
        const repair: D1PreparedStatement[] = [];
        if (!repairedCount && countNow) {
          repair.push(userDailyStatement(true));
          repairedCount = true;
        }
        if (!repairedKind && kindNow) {
          for (const entry of mediaKindCounts) {
            repair.push(db.prepare(MEDIA_KIND_UPSERT).bind(chatId, day, userId, entry.kind, entry.count));
          }
          repairedKind = true;
        }
        if (repair.length === 0) break;
        try {
          await db.batch(repair);
        } catch {
          // The main batch already committed; a failed repair is healed by the
          // next event's absolute snapshot instead of failing this acceptance.
          break;
        }
      }
      break;
    }
  }
  assertAggregateBatchSuccess(statements, results);
  return results;
}

async function hasMediaCountColumn(db: D1Database): Promise<boolean> {
  try {
    await db.prepare('SELECT media_count FROM stats_daily_user LIMIT 0').all();
    return true;
  } catch (error) {
    if (isMissingMediaCountColumnError(error)) return false;
    throw error;
  }
}

/** Profanity aggregate batch: user total + per-word and per-word-user counts. */
export async function writeProfanityAggregates(
  db: D1Database,
  input: ProfanityAggregateWrite,
): Promise<D1Result<unknown>[]> {
  const { chatId, day, userId, username, count, words } = input;
  const statements: D1PreparedStatement[] = [];

  statements.push(db.prepare(USER_DAILY_UPSERT_PROFANITY).bind(chatId, day, userId, count));
  statements.push(profileInsertIfMissing(db, chatId, userId, username));

  // Words are already normalized/aggregated by the caller; guard against
  // degenerate entries without ever persisting raw text.
  for (const word of words) {
    if (!word || typeof word.word !== 'string' || word.word.length === 0) continue;
    if (!Number.isInteger(word.count) || word.count <= 0) continue;
    statements.push(db.prepare(PROFANITY_WORD_UPSERT).bind(chatId, day, word.word, word.count));
    statements.push(
      db.prepare(PROFANITY_WORD_USER_UPSERT).bind(chatId, day, word.word, userId, word.userCount),
    );
  }

  statements.push(
    coverageStatement(db, chatId, day, COVERAGE_STATUS_NONE, COVERAGE_STATUS_LIVE, COVERAGE_STATUS_NONE, unixSeconds()),
  );

  if (input.progress) {
    statements.push(
      progressResolveStatement(
        db,
        chatId,
        day,
        'profanity',
        input.progress.acceptedSeq,
        input.progress.counts,
        input.progress.completedThroughTs,
        unixSeconds(),
      ),
    );
  }

  const results = await db.batch(statements);
  assertAggregateBatchSuccess(statements, results);
  return results;
}

/** Criminal aggregate batch: exact post-KV violation count and total severity. */
export async function writeCriminalAggregates(
  db: D1Database,
  input: CriminalAggregateWrite,
): Promise<D1Result<unknown>[]> {
  const { chatId, day, userId, username, violationCount, totalSeverity } = input;
  const statements: D1PreparedStatement[] = [...(input.violationStatements ?? [])];

  statements.push(
    db.prepare(USER_DAILY_UPSERT_CRIMINAL).bind(chatId, day, userId, violationCount, totalSeverity),
  );
  statements.push(profileInsertIfMissing(db, chatId, userId, username));
  statements.push(
    coverageStatement(db, chatId, day, COVERAGE_STATUS_NONE, COVERAGE_STATUS_NONE, COVERAGE_STATUS_LIVE, unixSeconds()),
  );

  if (input.progress) {
    statements.push(
      progressResolveStatement(
        db,
        chatId,
        day,
        'criminal',
        input.progress.acceptedSeq,
        input.progress.counts,
        input.progress.completedThroughTs,
        unixSeconds(),
      ),
    );
  }

  const results = await db.batch(statements);
  assertAggregateBatchSuccess(statements, results);
  return results;
}

/**
 * Ack-only progress write for zero/skipped/failed terminal branches: no
 * aggregate or coverage mutation, exactly one D1 batch with the authoritative
 * resolve values computed by CountersDO.
 */
export async function writeCategoryProgressResolve(
  db: D1Database,
  chatId: number,
  day: string,
  category: ProgressCategory,
  acceptedSeq: number,
  counts: ProgressCounts,
  completedThroughTs: number,
): Promise<D1Result<unknown>[]> {
  const statements = [
    progressResolveStatement(db, chatId, day, category, acceptedSeq, counts, completedThroughTs, unixSeconds()),
  ];
  const results = await db.batch(statements);
  assertAggregateBatchSuccess(statements, results);
  return results;
}

/**
 * Privacy-safe aggregate write failure logging: base36 chat identity, operation
 * category, and error class name only. Never the raw error message, user IDs,
 * usernames, words, message text, raw day, or SQL — a D1 error message can
 * contain fragments of the failed statement and must not be emitted.
 */
export function logD1AggregateWriteError(operation: string, chatId: number, error: unknown): void {
  const name = error instanceof Error ? error.name : typeof error === 'string' ? 'Error' : 'UnknownError';
  console.error('d1 aggregate write error', {
    op: operation,
    errName: name,
  });
}
