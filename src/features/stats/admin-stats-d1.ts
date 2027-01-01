import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import type {
  AdminChatStats,
  AdminDateRange,
  AdminMediaKinds,
  AdminUserCount,
} from '../../api/admin-stats';
import { PROFANITY_RATE_MIN_WORDS } from './stats';
import { AdminUnavailable, HistoricalStatsNotReady } from './admin-stats-errors';
import { isMediaKind, type MediaKind } from './media-kind';
import {
  addSentenceTotals,
  calculateSentenceFromViolationCount,
} from '../criminal/sentence-calculator';
import {
  createD1RangeReadinessQueryPlan,
  interpretRollingReadiness,
  type D1LiveReadiness,
  type LiveProgressSnapshot,
} from './d1-coverage';

/**
 * D1 aggregate reader for `/admin/api/chat`. Reads only `DB`; never touches
 * `COUNTERS` (KV). Query shape is constant: one bounded aggregate query per
 * source table plus, for preset periods only, a single bounded
 * `criminal_violations` sentence query. No per-day/per-user operations, no raw
 * messages, no KV scan/prefix.
 */

const BUCKETS = [
  { bucket: 'morning', label: 'Утро' },
  { bucket: 'noon', label: 'День' },
  { bucket: 'evening', label: 'Вечер' },
  { bucket: 'night', label: 'Ночь' },
] as const;

type BucketName = (typeof BUCKETS)[number]['bucket'];

/** Participant timeline renders night first; activity timeBuckets render morning first. */
const TIMELINE_BUCKETS: Array<{ bucket: BucketName; label: string }> = [
  { bucket: 'night', label: 'Ночь' },
  { bucket: 'morning', label: 'Утро' },
  { bucket: 'noon', label: 'День' },
  { bucket: 'evening', label: 'Вечер' },
];

type TimelineLevel = 'inactive' | 'active' | 'talkative';

const MAX_PARTICIPANTS = 12;
// Bounds the untruncated people table so huge chats keep a small response.
const ALL_USERS_LIMIT = 500;
const TOP_LIMIT = 10;
const BUCKET_TOP_LIMIT = 5;
const HOURS_PER_DAY = 24;
const MEDIA_COUNT_MIGRATION = '0036_stats_daily_media_count.sql';
const MEDIA_KIND_MIGRATION = '0037_stats_daily_media_kind.sql';

interface User {
  user_id: number;
  message_count: number;
  word_count: number;
  voice_count: number;
  voice_duration_seconds: number;
  video_note_count: number;
  video_note_duration_seconds: number;
  voice_max_duration_seconds: number | null;
  video_note_max_duration_seconds: number | null;
  profanity_count: number;
  criminal_count: number;
  active_days: number;
  last_message_ts: number | null;
  username: string | null;
}

interface DayRow {
  day: string;
  count: number;
  active: number;
  media_count: number;
  voice_count: number;
  voice_duration_seconds: number;
  video_note_count: number;
  video_note_duration_seconds: number;
}

interface MediaKindRow {
  kind: string;
  count: number;
}

interface MigrationRow {
  name: string;
  applied_at: string | null;
}

type MediaTrackingDates = Pick<AdminMediaKinds, 'mediaTrackedFrom' | 'breakdownFrom'>;

/** Dates plus which media migrations are recorded in D1's registry. */
interface MediaReadMetadata extends MediaTrackingDates {
  hasMediaCountMigration: boolean;
  hasMediaKindMigration: boolean;
}

const EMPTY_MEDIA_METADATA: MediaReadMetadata = {
  mediaTrackedFrom: null,
  breakdownFrom: null,
  hasMediaCountMigration: false,
  hasMediaKindMigration: false,
};

interface PreviousTotalsRow {
  message_count: number | null;
  word_count: number | null;
  active_users: number | null;
  voice_count: number | null;
  voice_duration_seconds: number | null;
  video_note_count: number | null;
  video_note_duration_seconds: number | null;
  profanity_count: number | null;
}

interface HourRow {
  hour: number;
  count: number;
}

interface DayUserRow {
  day: string;
  user_id: number;
  count: number;
}

interface BucketUserRow {
  day: string;
  bucket: string;
  user_id: number;
  count: number;
  username: string | null;
  last_message_ts: number | null;
}

interface WordRow {
  word: string;
  count: number;
}

interface WordUserRow {
  word: string;
  user_id: number;
  count: number;
  username: string | null;
}

interface CriminalSentenceRow {
  user_id: number;
  article: string;
  subarticle: string | null;
  article_title: string | null;
  punishment: string | null;
  count: number;
  average_severity: number;
}

interface AdminStatsD1ResultIndexes {
  users: number;
  daily: number;
  hours: number;
  dailyUser: number;
  bucket: number;
  word: number;
  wordUser: number;
  previous: number;
  mediaKinds?: number;
  criminalSentence?: number;
}

interface AdminStatsD1QueryPlan {
  statements: D1PreparedStatement[];
  indexes: AdminStatsD1ResultIndexes;
}

interface ReadyAdminStatsD1QueryPlan extends AdminStatsD1QueryPlan {
  readinessResultCount: number;
}

function round1(value: number): number {
  return Number(value.toFixed(1));
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

/** UTC day string shifted by `offset` days. */
function shiftDay(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/** Equal-length window that ends the day before `range.from`. */
function previousRangeOf(range: AdminDateRange): { from: string; to: string } {
  return {
    from: shiftDay(range.from, -range.days.length),
    to: shiftDay(range.from, -1),
  };
}

/** UTC day string for the day following `day`. */
function dayAfter(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/**
 * Preset-only sentence top users from `criminal_violations`, matching the
 * legacy `getTopCriminalUsersBySentence` repository semantics (period window,
 * article-group sentence aggregation, life/totalYears sort). Never reads KV.
 */
function mapCriminalSentenceUsers(
  rows: CriminalSentenceRow[],
): Array<{ userId: number; count: number; totalYears: number; lifeSentences: number }> {
  const perUser = new Map<
    number,
    { userId: number; count: number; totalYears: number; lifeSentences: number }
  >();
  for (const row of rows) {
    const count = Number(row.count) || 0;
    const sentence = calculateSentenceFromViolationCount({
      article: row.article,
      subarticle: row.subarticle,
      articleTitle: row.article_title || '',
      punishment: row.punishment || '',
      count,
      averageSeverity: Number(row.average_severity) || 0,
    });
    const existing = perUser.get(row.user_id) ?? {
      userId: row.user_id,
      count: 0,
      totalYears: 0,
      lifeSentences: 0,
    };
    perUser.set(row.user_id, {
      userId: row.user_id,
      count: existing.count + count,
      ...addSentenceTotals(
        { totalYears: existing.totalYears, lifeSentences: existing.lifeSentences },
        sentence,
      ),
    });
  }

  return [...perUser.values()]
    .sort(
      (a, b) =>
        b.lifeSentences - a.lifeSentences || b.totalYears - a.totalYears || b.count - a.count,
    )
    .slice(0, TOP_LIMIT);
}

/**
 * Longest single recording among users. Only days written after migration 0015
 * carry a max, so an all-zero range yields null instead of a fake 0:00 record.
 */
function longestRecording(
  users: User[],
  column: 'voice_max_duration_seconds' | 'video_note_max_duration_seconds',
): { userId: string; username: string; seconds: number } | null {
  let best: User | null = null;
  for (const user of users) {
    const seconds = Number(user[column]) || 0;
    if (seconds > 0 && (!best || seconds > (Number(best[column]) || 0))) best = user;
  }
  if (!best) return null;
  return {
    userId: String(best.user_id),
    username: best.username ?? `id${best.user_id}`,
    seconds: Number(best[column]),
  };
}

function isMissingMigrationRegistryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table:\s*(?:main\.)?d1_migrations\b/i.test(message);
}

/** Parses SQLite `CURRENT_TIMESTAMP` (UTC, no zone) and ISO instants with a zone. */
function parseMigrationInstant(value: string | null): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dateOnly = new Date(`${trimmed}T00:00:00Z`);
    return Number.isNaN(dateOnly.getTime()) ? null : dateOnly;
  }
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalized = hasZone ? trimmed.replace(' ', 'T') : `${trimmed.replace(' ', 'T')}Z`;
  const instant = new Date(normalized);
  return Number.isNaN(instant.getTime()) ? null : instant;
}

/**
 * 0036 only counts media events received after it was applied, so a mid-day
 * apply leaves that UTC day partial: media counting starts fully on the next
 * day. 0037 writes a kind for every media event it sees, so its first UTC day
 * is already breakdown-aware; coverage percentages expose that partial day.
 */
function trackingDateFromMigration(
  row: MigrationRow | undefined,
  firstFullDay: boolean,
): string | null {
  const instant = parseMigrationInstant(row?.applied_at ?? null);
  if (!instant) return null;
  const partialDay =
    instant.getUTCHours() !== 0 ||
    instant.getUTCMinutes() !== 0 ||
    instant.getUTCSeconds() !== 0 ||
    instant.getUTCMilliseconds() !== 0;
  if (firstFullDay && partialDay) instant.setUTCDate(instant.getUTCDate() + 1);
  return instant.toISOString().slice(0, 10);
}

/**
 * Reads when media counting and kind breakdown started. Migration dates live
 * in D1's registry, outside the aggregates batch; a missing registry (local or
 * legacy schema) yields unknown dates instead of failing the whole read.
 */
async function readMediaTrackingDates(db: D1Database): Promise<MediaReadMetadata> {
  let rows: MigrationRow[];
  try {
    const result = await db
      .prepare('SELECT name, applied_at FROM d1_migrations WHERE name IN (?, ?)')
      .bind(MEDIA_COUNT_MIGRATION, MEDIA_KIND_MIGRATION)
      .all<MigrationRow>();
    rows = result.results ?? [];
  } catch (error) {
    if (isMissingMigrationRegistryError(error)) {
      return { ...EMPTY_MEDIA_METADATA };
    }
    throw error;
  }

  const byName = new Map(rows.map((row) => [row.name, row]));
  const countMigration = byName.get(MEDIA_COUNT_MIGRATION);
  const kindMigration = byName.get(MEDIA_KIND_MIGRATION);
  return {
    mediaTrackedFrom: trackingDateFromMigration(countMigration, true),
    breakdownFrom: trackingDateFromMigration(kindMigration, false),
    hasMediaCountMigration: countMigration !== undefined,
    hasMediaKindMigration: kindMigration !== undefined,
  };
}

/**
 * Splits known media into classified kinds and unclassified remainder. Days
 * before media counting are not zeros: they are excluded from the total and
 * reported through `untrackedDays`. Unknown media never becomes `other`.
 */
function buildAdminMediaKinds(
  range: AdminDateRange,
  dayRows: ReadonlyMap<string, DayRow>,
  kindRows: readonly MediaKindRow[],
  dates: MediaTrackingDates,
): AdminMediaKinds {
  const { mediaTrackedFrom, breakdownFrom } = dates;
  const trackedDays = mediaTrackedFrom
    ? range.days.filter((day) => day >= mediaTrackedFrom)
    : [];
  const untrackedDays = mediaTrackedFrom
    ? range.days.length - trackedDays.length
    : range.days.length;
  const totalMedia = trackedDays.length > 0
    ? trackedDays.reduce(
        (sum, day) => sum + (Number(dayRows.get(day)?.media_count) || 0),
        0,
      )
    : null;

  const countByKind = new Map<MediaKind, number>();
  let classifiedMedia = 0;
  for (const row of kindRows) {
    if (!isMediaKind(row.kind)) continue;
    const count = Number(row.count) || 0;
    if (count <= 0) continue;
    countByKind.set(row.kind, (countByKind.get(row.kind) ?? 0) + count);
    classifiedMedia += count;
  }
  const kinds = [...countByKind.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
  const unclassifiedMedia = totalMedia === null
    ? null
    : Math.max(0, totalMedia - classifiedMedia);
  const coveragePercent = totalMedia !== null && totalMedia > 0
    ? Math.min(100, Math.round((classifiedMedia / totalMedia) * 100))
    : null;

  return {
    totalMedia,
    classifiedMedia,
    unclassifiedMedia,
    coveragePercent,
    kinds,
    mediaTrackedFrom,
    breakdownFrom,
    untrackedDays,
  };
}

/**
 * Kinds must cover the same days as the total. A fresh install can apply both
 * migrations mid-day, putting the first kind rows on the partial day that
 * media tracking still excludes. Once a tracked day is reached, however, kind
 * rows dated before `breakdownFrom` are valid delayed updates and are kept.
 * Without a tracking date the full requested range is used.
 */
function mediaKindFloor(range: AdminDateRange, dates: MediaTrackingDates): string {
  return dates.mediaTrackedFrom && dates.mediaTrackedFrom > range.from
    ? dates.mediaTrackedFrom
    : range.from;
}

/** Builds all bounded aggregate/profile/criminal statements for an admin response. */
function createAdminStatsD1QueryPlan(
  db: D1Database,
  chatId: number,
  range: AdminDateRange,
  media: MediaReadMetadata = EMPTY_MEDIA_METADATA,
): AdminStatsD1QueryPlan {
  const previousRange = previousRangeOf(range);
  // Deployments can run the Worker before pending migrations. Omit media
  // inputs whose migration is not recorded so every other dashboard statistic
  // keeps loading; the missing breakdown is then reported as unavailable.
  const mediaCountSelect = media.hasMediaCountMigration ? 'SUM(media_count)' : '0';
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT u.user_id,
                SUM(u.message_count) AS message_count,
                SUM(u.word_count) AS word_count,
                SUM(u.voice_count) AS voice_count,
                SUM(u.voice_duration_seconds) AS voice_duration_seconds,
                SUM(u.video_note_count) AS video_note_count,
                SUM(u.video_note_duration_seconds) AS video_note_duration_seconds,
                MAX(u.voice_max_duration_seconds) AS voice_max_duration_seconds,
                MAX(u.video_note_max_duration_seconds) AS video_note_max_duration_seconds,
                SUM(u.profanity_count) AS profanity_count,
                SUM(u.criminal_count) AS criminal_count,
                 COUNT(CASE WHEN u.message_count > 0 THEN 1 END) AS active_days,
                 MAX(p.last_message_ts) AS last_message_ts,
                 p.username
         FROM stats_daily_user u
         LEFT JOIN stats_chat_user_profile p
           ON p.chat_id = u.chat_id AND p.user_id = u.user_id
         WHERE u.chat_id = ? AND u.day >= ? AND u.day <= ?
         GROUP BY u.user_id, p.username`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT day, SUM(message_count) AS count,
                COUNT(CASE WHEN message_count > 0 THEN 1 END) AS active,
                ${mediaCountSelect} AS media_count,
                SUM(voice_count) AS voice_count,
                SUM(voice_duration_seconds) AS voice_duration_seconds,
                SUM(video_note_count) AS video_note_count,
                SUM(video_note_duration_seconds) AS video_note_duration_seconds
         FROM stats_daily_user
         WHERE chat_id = ? AND day >= ? AND day <= ?
         GROUP BY day`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT hour, SUM(message_count) AS count
         FROM stats_daily_hour
         WHERE chat_id = ? AND day >= ? AND day <= ?
         GROUP BY hour`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT day, user_id, SUM(message_count) AS count
         FROM stats_daily_user
         WHERE chat_id = ? AND day >= ? AND day <= ?
         GROUP BY day, user_id`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT b.day, b.bucket, b.user_id, SUM(b.message_count) AS count,
                p.username, p.last_message_ts
         FROM stats_daily_bucket_user b
         LEFT JOIN stats_chat_user_profile p
           ON p.chat_id = b.chat_id AND p.user_id = b.user_id
         WHERE b.chat_id = ? AND b.day >= ? AND b.day <= ?
         GROUP BY b.day, b.bucket, b.user_id, p.username, p.last_message_ts`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT word, SUM(count) AS count
         FROM stats_daily_profanity_word
         WHERE chat_id = ? AND day >= ? AND day <= ?
         GROUP BY word`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT w.word, w.user_id, SUM(w.count) AS count, p.username
         FROM stats_daily_profanity_word_user w
         LEFT JOIN stats_chat_user_profile p
           ON p.chat_id = w.chat_id AND p.user_id = w.user_id
         WHERE w.chat_id = ? AND w.day >= ? AND w.day <= ?
         GROUP BY w.word, w.user_id, p.username`,
      )
      .bind(chatId, range.from, range.to),
    db
      .prepare(
        `SELECT SUM(message_count) AS message_count,
                SUM(word_count) AS word_count,
                COUNT(DISTINCT CASE WHEN message_count > 0 THEN user_id END) AS active_users,
                SUM(voice_count) AS voice_count,
                SUM(voice_duration_seconds) AS voice_duration_seconds,
                SUM(video_note_count) AS video_note_count,
                SUM(video_note_duration_seconds) AS video_note_duration_seconds,
                SUM(profanity_count) AS profanity_count
         FROM stats_daily_user
         WHERE chat_id = ? AND day >= ? AND day <= ?`,
      )
      .bind(chatId, previousRange.from, previousRange.to),
  ];
  const indexes: AdminStatsD1ResultIndexes = {
    users: 0,
    daily: 1,
    hours: 2,
    dailyUser: 3,
    bucket: 4,
    word: 5,
    wordUser: 6,
    previous: 7,
  };

  if (media.hasMediaKindMigration) {
    indexes.mediaKinds = statements.length;
    statements.push(
      db
        .prepare(
          `SELECT kind, SUM(count) AS count
           FROM stats_daily_media_kind
           WHERE chat_id = ? AND day >= ? AND day <= ?
           GROUP BY kind`,
        )
        .bind(chatId, mediaKindFloor(range, media), range.to),
    );
  }

  if (range.period !== 'custom') {
    indexes.criminalSentence = statements.length;
    // Prefer violation_day (canonical message day) when present; fallback to created_at for old rows.
    // Bound as strings for violation_day branch and datetime() for created_at branch.
    statements.push(
      db
        .prepare(
          `SELECT user_id, article, subarticle, article_title, punishment,
                  COUNT(*) AS count, AVG(severity) AS average_severity
           FROM criminal_violations
           WHERE chat_id = ? AND user_id > 0 AND (
             (violation_day IS NOT NULL AND violation_day >= ? AND violation_day <= ?)
             OR (violation_day IS NULL AND date(created_at) >= ? AND date(created_at) <= ?)
           )
           GROUP BY user_id, article, subarticle, article_title, punishment`,
        )
        .bind(chatId, range.from, range.to, range.from, range.to),
    );
  }

  return { statements, indexes };
}

/** Builds all readiness and response statements for one atomic candidate read. */
function createReadyAdminStatsD1QueryPlan(
  db: D1Database,
  chatId: number,
  range: AdminDateRange,
  media: MediaReadMetadata,
): ReadyAdminStatsD1QueryPlan {
  // The readiness plan includes one multi-day pipeline progress statement for
  // the complete requested range (live-capable), so every `source='live'` day
  // is proven from the same snapshot as the response aggregates.
  const readiness = createD1RangeReadinessQueryPlan(db, chatId, range.days, range.days);
  const stats = createAdminStatsD1QueryPlan(db, chatId, range, media);
  const offset = readiness.statements.length;
  return {
    statements: [...readiness.statements, ...stats.statements],
    readinessResultCount: offset,
    indexes: {
      users: stats.indexes.users + offset,
      daily: stats.indexes.daily + offset,
      hours: stats.indexes.hours + offset,
      dailyUser: stats.indexes.dailyUser + offset,
      bucket: stats.indexes.bucket + offset,
      word: stats.indexes.word + offset,
      wordUser: stats.indexes.wordUser + offset,
      previous: stats.indexes.previous + offset,
      ...(stats.indexes.mediaKinds === undefined
        ? {}
        : { mediaKinds: stats.indexes.mediaKinds + offset }),
      ...(stats.indexes.criminalSentence === undefined
        ? {}
        : { criminalSentence: stats.indexes.criminalSentence + offset }),
    },
  };
}

/** Result of a single atomic D1 snapshot read. */
export type AdminChatStatsD1Result =
  | { kind: 'final'; stats: AdminChatStats; live: D1LiveReadiness }
  | { kind: 'provisional'; stats: AdminChatStats; live: D1LiveReadiness }
  | { kind: 'not-ready'; containsLiveCoverage: boolean }
  | { kind: 'failed'; day: string; progress: LiveProgressSnapshot }
  | { kind: 'unknown'; day: string };

/** Bounded aggregate reader. It deliberately never reads COUNTERS. */
export async function getAdminChatStatsFromD1(
  db: D1Database,
  chatId: number,
  range: AdminDateRange,
  includeAllUsers = true,
): Promise<AdminChatStats> {
  const mediaDates = await readMediaTrackingDates(db);
  const plan = createAdminStatsD1QueryPlan(db, chatId, range, mediaDates);
  const results = await db.batch(plan.statements);
  return mapAdminChatStatsFromD1Results(
    chatId,
    range,
    results,
    plan.indexes,
    mediaDates,
    'final',
    undefined,
    includeAllUsers,
  );
}

/**
 * Reads readiness and every response input from one D1 batch snapshot. Returns
 * a discriminated result; callers must never mix data from this batch with any
 * other source (no legacy fallback, no truncation-before-merge).
 */
export async function getReadyAdminChatStatsFromD1(
  db: D1Database,
  chatId: number,
  range: AdminDateRange,
  liveDay: string | null,
): Promise<AdminChatStatsD1Result> {
  const mediaDates = await readMediaTrackingDates(db);
  const plan = createReadyAdminStatsD1QueryPlan(db, chatId, range, mediaDates);
  const results = await db.batch(plan.statements);
  const readiness = interpretRollingReadiness(
    results.slice(0, plan.readinessResultCount),
    range.days,
    liveDay,
  );
  switch (readiness.kind) {
    case 'final':
      return {
        kind: 'final',
        stats: mapAdminChatStatsFromD1Results(
          chatId,
          range,
          results,
          plan.indexes,
          mediaDates,
          'final',
        ),
        live: readiness.live,
      };
    case 'provisional':
      // Provisional implies the current UTC day is live-owned and validated, so
      // its snapshot is the one surfaced on the response.
      return {
        kind: 'provisional',
        stats: mapAdminChatStatsFromD1Results(
          chatId,
          range,
          results,
          plan.indexes,
          mediaDates,
          'provisional',
          readiness.live.snapshots[liveDay!],
        ),
        live: readiness.live,
      };
    case 'failed':
      return { kind: 'failed', day: readiness.day, progress: readiness.progress };
    case 'unknown':
      return { kind: 'unknown', day: readiness.day };
    case 'not-ready':
      return { kind: 'not-ready', containsLiveCoverage: readiness.containsLiveCoverage };
  }
}

/**
 * Narrow D1 ownership probe used only after the main D1 candidate batch has
 * thrown: it determines whether any requested day carries `source='live'`
 * coverage, so legacy KV fallback is used only when ownership can be proven
 * absent. A probe failure leaves ownership unknown and must reject the request
 * (`AdminUnavailable`) instead of risking legacy data for a live-owned range.
 */
export async function probeD1LiveCoverage(
  db: D1Database,
  chatId: number,
  days: string[],
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT day FROM stats_daily_coverage
       WHERE chat_id = ? AND day >= ? AND day <= ? AND source = 'live'
       LIMIT 1`,
    )
    .bind(chatId, days[0], days[days.length - 1])
    .first<{ day: string }>();
  return row !== null;
}

/**
 * Interprets the outcome of a failed main D1 batch: a successful probe proving
 * no `source='live'` day may fall back to legacy KV; live coverage or a probe
 * failure rejects the request.
 */
export async function resolveD1BatchFailureReadiness(
  db: D1Database,
  chatId: number,
  days: string[],
): Promise<'no-live' | 'live'> {
  let hasLive: boolean;
  try {
    hasLive = await probeD1LiveCoverage(db, chatId, days);
  } catch {
    throw new AdminUnavailable();
  }
  if (hasLive) throw new HistoricalStatsNotReady();
  return 'no-live';
}

/**
 * Guards a D1 batch result: Cloudflare may report a per-statement failure as a
 * result-level `error` instead of throwing, and a missing result must never be
 * mistaken for an empty one. Any such failure surfaces as `AdminUnavailable`;
 * raw D1 error details are never exposed.
 */
function requireResult(results: readonly D1Result<unknown>[], index: number): D1Result<unknown> {
  const result = results[index];
  if (!result || result.error || (result as unknown as { success?: boolean }).success === false) {
    throw new AdminUnavailable();
  }
  return result;
}

function resultRows<T>(results: readonly D1Result<unknown>[], index: number): T[] {
  return (requireResult(results, index) as D1Result<T>).results;
}

/** Maps completed D1 results. It never performs D1 I/O. */
function mapAdminChatStatsFromD1Results(
  chatId: number,
  range: AdminDateRange,
  results: readonly D1Result<unknown>[],
  indexes: AdminStatsD1ResultIndexes,
  mediaDates: MediaTrackingDates,
  status: 'final' | 'provisional' = 'final',
  progress?: LiveProgressSnapshot,
  includeAllUsers = true,
): AdminChatStats {
  const users = resultRows<User>(results, indexes.users);
  const dailyRows = resultRows<DayRow>(results, indexes.daily);
  const hours = resultRows<HourRow>(results, indexes.hours);
  const dailyUsers = resultRows<DayUserRow>(results, indexes.dailyUser);
  const buckets = resultRows<BucketUserRow>(results, indexes.bucket);
  const words = resultRows<WordRow>(results, indexes.word);
  const wordUsers = resultRows<WordUserRow>(results, indexes.wordUser);
  const previousRow = resultRows<PreviousTotalsRow>(results, indexes.previous)[0];
  const mediaKindRows = indexes.mediaKinds === undefined
    ? []
    : resultRows<MediaKindRow>(results, indexes.mediaKinds);
  const criminalSentenceRows = indexes.criminalSentence === undefined
    ? []
    : resultRows<CriminalSentenceRow>(results, indexes.criminalSentence);
  const byId = new Map<number, User>(users.map((user) => [user.user_id, user]));
  const wordUsernames = new Map<number, string>();
  for (const contributor of wordUsers) {
    if (contributor.username) wordUsernames.set(contributor.user_id, contributor.username);
  }

  // Legacy activity counts come only from `stats_v2` (message activity). A
  // zero-message category/orphan daily row (profanity/criminal only) must not
  // become an activity user, participant, or activity leaderboard entry, but it
  // must still surface in the independent profanity/criminal rankings below.
  const activityUsers = users.filter((user) => user.message_count > 0);

  const nameOf = (id: number): string =>
    byId.get(id)?.username ?? wordUsernames.get(id) ?? `id${id}`;

  const mapUser = (user: User, count = user.message_count): AdminUserCount => ({
    userId: String(user.user_id),
    username: user.username ?? `id${user.user_id}`,
    count,
    words: user.word_count,
    wordsPerMessage: user.message_count > 0 ? round1(user.word_count / user.message_count) : 0,
    voiceCount: user.voice_count,
    voiceMinutes: round1(user.voice_duration_seconds / 60),
    videoNoteCount: user.video_note_count,
    videoNoteMinutes: round1(user.video_note_duration_seconds / 60),
    voiceMaxSeconds: user.voice_max_duration_seconds || null,
    videoNoteMaxSeconds: user.video_note_max_duration_seconds || null,
    activeDays: user.active_days,
    lastMessageTs: user.last_message_ts || null,
  });

  const bucketProfiles = new Map<number, Pick<BucketUserRow, 'username' | 'last_message_ts'>>();
  for (const row of buckets) {
    bucketProfiles.set(row.user_id, row);
  }

  const mapBucketUser = (id: number, count: number): AdminUserCount => {
    const user = byId.get(id);
    if (user) return mapUser(user, count);

    const profile = bucketProfiles.get(id);
    return {
      userId: String(id),
      username: profile?.username ?? `id${id}`,
      count,
      words: 0,
      wordsPerMessage: 0,
      voiceCount: 0,
      voiceMinutes: 0,
      videoNoteCount: 0,
      videoNoteMinutes: 0,
      voiceMaxSeconds: null,
      videoNoteMaxSeconds: null,
      activeDays: 0,
      lastMessageTs: profile?.last_message_ts || null,
    };
  };

  const dayRows = new Map<string, DayRow>(dailyRows.map((row) => [row.day, row]));
  const hourRows = new Map<number, number>(
    hours.map((row) => [row.hour, row.count]),
  );

  // Participant timeline inputs: per-day-per-user and per-day-per-bucket-per-user.
  const dayUserCounts = new Map<string, number>();
  for (const row of dailyUsers) {
    dayUserCounts.set(`${row.day}|${row.user_id}`, row.count);
  }
  const bucketUserCounts = new Map<string, number>();
  const bucketTotals = new Map<string, Map<number, number>>();
  for (const row of buckets) {
    bucketUserCounts.set(`${row.day}|${row.bucket}|${row.user_id}`, row.count);
    let totals = bucketTotals.get(row.bucket);
    if (!totals) {
      totals = new Map();
      bucketTotals.set(row.bucket, totals);
    }
    totals.set(row.user_id, (totals.get(row.user_id) ?? 0) + row.count);
  }

  const total = activityUsers.reduce((sum, user) => sum + user.message_count, 0);
  const totalWords = activityUsers.reduce((sum, user) => sum + user.word_count, 0);
  const totalVoiceCount = activityUsers.reduce((sum, user) => sum + user.voice_count, 0);
  const totalVoiceSeconds = activityUsers.reduce((sum, user) => sum + user.voice_duration_seconds, 0);
  const totalVideoNoteCount = activityUsers.reduce((sum, user) => sum + user.video_note_count, 0);
  const totalVideoNoteSeconds = activityUsers.reduce(
    (sum, user) => sum + user.video_note_duration_seconds,
    0,
  );
  const dayCount = range.days.length;
  const mediaKinds = buildAdminMediaKinds(range, dayRows, mediaKindRows, mediaDates);

  const byIdAsc = (a: User, b: User): number => a.user_id - b.user_id;

  const topUsers = [...activityUsers]
    .sort((a, b) => b.message_count - a.message_count || byIdAsc(a, b))
    .slice(0, TOP_LIMIT);
  const topTalkers = [...activityUsers]
    .sort(
      (a, b) => b.word_count - a.word_count || b.message_count - a.message_count || byIdAsc(a, b),
    )
    .slice(0, TOP_LIMIT);
  const topVoiceUsers = activityUsers
    .filter((user) => user.voice_count > 0)
    .sort(
      (a, b) =>
        b.voice_duration_seconds - a.voice_duration_seconds ||
        b.voice_count - a.voice_count ||
        byIdAsc(a, b),
    )
    .slice(0, TOP_LIMIT);
  const topVideoNoteUsers = activityUsers
    .filter((user) => user.video_note_count > 0)
    .sort(
      (a, b) =>
        b.video_note_duration_seconds - a.video_note_duration_seconds ||
        b.video_note_count - a.video_note_count ||
        byIdAsc(a, b),
    )
    .slice(0, TOP_LIMIT);

  const allUsers = includeAllUsers ? [...activityUsers]
    .sort((a, b) => b.message_count - a.message_count || byIdAsc(a, b))
    .slice(0, ALL_USERS_LIMIT) : [];

  const participants = activityUsers
    .filter((user) => user.active_days > 0)
    .sort(
      (a, b) =>
        b.active_days - a.active_days ||
        b.message_count - a.message_count ||
        String(a.user_id).localeCompare(String(b.user_id)),
    )
    .slice(0, MAX_PARTICIPANTS);

  const participantTimeline: AdminChatStats['activity']['participantTimeline'] = {
    timeZone: 'UTC',
    timeBuckets: TIMELINE_BUCKETS,
    participants: participants.map((user, index) => {
      const talkativeThreshold = Math.max(2, Math.ceil(user.message_count / user.active_days));
      const username =
        user.username && user.username !== `id${user.user_id}`
          ? user.username
          : `Участник ${index + 1}`;

      return {
        userId: String(user.user_id),
        username,
        dailyLevels: range.days.map((day) => {
          const count = dayUserCounts.get(`${day}|${user.user_id}`) ?? 0;
          const level: TimelineLevel =
            count === 0 ? 'inactive' : count >= talkativeThreshold ? 'talkative' : 'active';
          return {
            day,
            level,
            timeBucketLevels: TIMELINE_BUCKETS.map(({ bucket }) => {
              const bucketCount = bucketUserCounts.get(`${day}|${bucket}|${user.user_id}`) ?? 0;
              return {
                bucket,
                level:
                  bucketCount === 0
                    ? 'inactive'
                    : bucketCount >= talkativeThreshold
                      ? 'talkative'
                      : 'active',
              };
            }),
          };
        }),
      };
    }),
  };

  const timeBuckets = BUCKETS.map(({ bucket, label }) => ({
    bucket,
    label,
    topUsers: [...(bucketTotals.get(bucket) ?? new Map<number, number>())]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, BUCKET_TOP_LIMIT)
      .map(([id, count]) => mapBucketUser(id, count)),
  }));

  const profanityTopUsers = users
    .filter((user) => user.profanity_count > 0)
    .sort((a, b) => b.profanity_count - a.profanity_count || byIdAsc(a, b))
    .slice(0, TOP_LIMIT)
    .map((user) => ({ userId: user.user_id, username: nameOf(user.user_id), count: user.profanity_count }));

  const topRateUsers = users
    .filter((user) => user.profanity_count > 0 && user.word_count >= PROFANITY_RATE_MIN_WORDS)
    .map((user) => ({
      userId: user.user_id,
      username: nameOf(user.user_id),
      profanityCount: user.profanity_count,
      wordCount: user.word_count,
      rate: (user.profanity_count / user.word_count) * 100,
    }))
    .sort(
      (a, b) =>
        b.rate - a.rate || b.profanityCount - a.profanityCount || b.wordCount - a.wordCount,
    )
    .slice(0, TOP_LIMIT);

  const topWords = [...words]
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, TOP_LIMIT)
    .map((word) => ({
      word: word.word,
      count: word.count,
      contributors: wordUsers
        .filter((contributor) => contributor.word === word.word)
        .sort((a, b) => b.count - a.count || a.user_id - b.user_id)
        .slice(0, TOP_LIMIT)
        .map((contributor) => ({
          userId: contributor.user_id,
          username: nameOf(contributor.user_id),
          count: contributor.count,
        })),
    }));

  const longestVoice = longestRecording(activityUsers, 'voice_max_duration_seconds');
  const longestVideoNote = longestRecording(activityUsers, 'video_note_max_duration_seconds');
  const profanityTotal = users.reduce((sum, user) => sum + user.profanity_count, 0);
  const previousRange = previousRangeOf(range);
  const previousTotal = Number(previousRow?.message_count) || 0;
  const previous: AdminChatStats['previous'] = previousTotal > 0
    ? {
        from: previousRange.from,
        to: previousRange.to,
        total: previousTotal,
        totalWords: Number(previousRow?.word_count) || 0,
        activeUsers: Number(previousRow?.active_users) || 0,
        totalVoiceCount: Number(previousRow?.voice_count) || 0,
        totalVoiceMinutes: round1((Number(previousRow?.voice_duration_seconds) || 0) / 60),
        totalVideoNoteCount: Number(previousRow?.video_note_count) || 0,
        totalVideoNoteMinutes: round1((Number(previousRow?.video_note_duration_seconds) || 0) / 60),
        profanityTotal: Number(previousRow?.profanity_count) || 0,
      }
    : null;

  let criminalTopUsers: AdminChatStats['criminal']['topUsers'];
  if (range.period === 'custom') {
    criminalTopUsers = users
      .filter((user) => user.user_id > 0 && user.criminal_count > 0)
      .sort((a, b) => b.criminal_count - a.criminal_count || byIdAsc(a, b))
      .slice(0, TOP_LIMIT)
      .map((user) => ({
        userId: user.user_id,
        username: nameOf(user.user_id),
        count: user.criminal_count,
      }));
  } else {
    const sentenceUsers = mapCriminalSentenceUsers(criminalSentenceRows);
    if (sentenceUsers.length > 0) {
      criminalTopUsers = sentenceUsers.map((user) => ({
        userId: user.userId,
        username: nameOf(user.userId),
        count: user.count,
        totalYears: user.totalYears,
        lifeSentences: user.lifeSentences,
      }));
    } else {
      const totalCriminal = users.reduce(
        (sum, user) => sum + (user.user_id > 0 ? user.criminal_count : 0),
        0,
      );
      if (totalCriminal > 0) {
        // Legacy would fall back to KV count-only here; D1 must not, so surface a
        // safe unavailable instead of silently changing the sentence schema.
        throw new AdminUnavailable();
      }
      criminalTopUsers = [];
    }
  }

  return {
    chatId,
    period: range.period,
    range: { from: range.from, to: range.to, days: dayCount },
    status,
    ...(progress ? { progress } : {}),
    previous,
    mediaKinds,
    activity: {
      total,
      totalWords,
      wordsPerMessage: total > 0 ? round1(totalWords / total) : 0,
      totalVoiceCount,
      totalVoiceMinutes: round1(totalVoiceSeconds / 60),
      totalVideoNoteCount,
      totalVideoNoteMinutes: round1(totalVideoNoteSeconds / 60),
      activeUsers: activityUsers.length,
      averageDailyMessages: round1(total / dayCount),
      averageDailyActiveUsers: round1(
        range.days.reduce((sum, day) => sum + (dayRows.get(day)?.active ?? 0), 0) / dayCount,
      ),
      averageHourlyMessages: round2(total / (dayCount * HOURS_PER_DAY)),
      // Wrap mapUser so Array.map never supplies its callback index as the
      // count argument (previously rank indexes leaked into `count`).
      topUsers: topUsers.map((user) => mapUser(user)),
      topTalkers: topTalkers.map((user) => mapUser(user)),
      topVoiceUsers: topVoiceUsers.map((user) => mapUser(user)),
      topVideoNoteUsers: topVideoNoteUsers.map((user) => mapUser(user)),
      allUsers: allUsers.map((user) => ({
        ...mapUser(user),
        profanityCount: user.profanity_count,
        profanityRate:
          user.word_count >= PROFANITY_RATE_MIN_WORDS
            ? (user.profanity_count / user.word_count) * 100
            : null,
        criminalCount: user.criminal_count,
      })),
      dailyMessages: range.days.map((day) => ({ day, count: dayRows.get(day)?.count ?? 0 })),
      dailyActiveUsers: range.days.map((day) => ({ day, count: dayRows.get(day)?.active ?? 0 })),
      dailyMedia: range.days.map((day) => {
        const row = dayRows.get(day);
        return {
          day,
          voiceCount: Number(row?.voice_count) || 0,
          voiceMinutes: round1((Number(row?.voice_duration_seconds) || 0) / 60),
          videoNoteCount: Number(row?.video_note_count) || 0,
          videoNoteMinutes: round1((Number(row?.video_note_duration_seconds) || 0) / 60),
        };
      }),
      longestVoice,
      longestVideoNote,
      hourlyAverages: Array.from({ length: HOURS_PER_DAY }, (_, hour) => ({
        hour: String(hour).padStart(2, '0'),
        count: round2((hourRows.get(hour) ?? 0) / dayCount),
      })),
      participantTimeline,
      timeBuckets,
    },
    profanity: {
      total: profanityTotal,
      topUsers: profanityTopUsers,
      topRateUsers,
      topWords,
    },
    criminal: {
      topUsers: criminalTopUsers,
    },
  };
}
