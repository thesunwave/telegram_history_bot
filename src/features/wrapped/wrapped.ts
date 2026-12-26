import type { D1Database } from '@cloudflare/workers-types';
import { addSentenceTotals, calculateSentenceFromViolationCount } from '../criminal/sentence-calculator';
import { groupZone } from '../achievements/time-zone';
import { rankWrappedTitles, type WrappedTitle } from './titles';

/**
 * Year in review ("Wrapped") for one group, read only from the daily D1
 * aggregates. No message text is read. Hours and time slots are UTC in storage;
 * they are relabeled with the group's fixed-offset achievement time zone.
 */

export interface WrappedPerson {
  userId: number;
  name: string | null;
}

export interface WrappedOptions {
  year: number;
  /** Last day included; defaults to yesterday (UTC), capped at the year's end. */
  through?: string;
  now?: Date;
}

/** Members below this many messages in the year get no personal block. */
export const PERSONAL_MIN_MESSAGES = 20;

type Bucket = 'night' | 'morning' | 'noon' | 'evening';

/** UTC hours of each stored time slot (see CountersDO getTimeBucket). */
const BUCKET_HOURS: Record<Bucket, [number, number]> = {
  morning: [5, 12],
  noon: [12, 17],
  evening: [17, 22],
  night: [22, 5],
};

const TOP_LIMIT = 5;
/** Members below this many messages are too quiet for per-message ratios. */
const STYLE_MIN_MESSAGES = 50;
/** «Пропал без вести»: silent for at least this many days before the range end. */
const MISSING_MIN_DAYS = 30;
/** A newcomer's first message comes this long after the chat's first tracked day. */
const NEWCOMER_GRACE_DAYS = 7;

export interface WrappedData {
  year: number;
  from: string;
  to: string;
  /** First day of the year with any message; later than `from` when tracking began mid-year. */
  firstDay: string | null;
  timeZone: { id: string; offset: number };
  modules: { profanity: boolean; criminal: boolean };
  totals: { messages: number; words: number; members: number; days: number; activeDays: number };
  hotDay: { day: string; count: number; times: number } | null;
  months: number[];
  hotMonth: { month: number; count: number } | null;
  /** Message counts by local hour, 0–23. */
  hours: number[];
  peakHour: number | null;
  nightOwl: (WrappedPerson & { count: number; from: number; to: number }) | null;
  top: Array<WrappedPerson & { count: number }>;
  flooderShare: number;
  writer: (WrappedPerson & { wordsPerMessage: number }) | null;
  laconic: (WrappedPerson & { wordsPerMessage: number }) | null;
  voice: {
    count: number;
    minutes: number;
    leader: (WrappedPerson & { minutes: number; share: number }) | null;
    longest: (WrappedPerson & { seconds: number }) | null;
  } | null;
  circles: { count: number; leader: (WrappedPerson & { count: number }) | null } | null;
  profanity: {
    total: number;
    everyNthWord: number | null;
    leader: (WrappedPerson & { count: number }) | null;
    words: Array<{ word: string; count: number }>;
  } | null;
  criminal: {
    total: number;
    leader: (WrappedPerson & { count: number; years: number; life: number }) | null;
    article: { article: string; title: string | null; count: number } | null;
  } | null;
  forwards: {
    total: number;
    share: number;
    channel: { title: string; count: number } | null;
    postman: (WrappedPerson & { count: number }) | null;
  } | null;
  loyal: (WrappedPerson & { activeDays: number }) | null;
  missing: (WrappedPerson & { lastDay: string }) | null;
  newcomers: number;
  me: WrappedMe | null;
}

export interface WrappedMe {
  name: string | null;
  messages: number;
  rank: number;
  members: number;
  share: number;
  words: number;
  wordsPerMessage: number;
  chatWordsPerMessage: number;
  bucket: { id: Bucket; share: number; from: number; to: number } | null;
  activeDays: number;
  streak: number;
  loudDay: { day: string; count: number } | null;
  profanity: { count: number; rank: number | null } | null;
  criminal: { count: number; years: number; life: number; article: string | null; title: string | null } | null;
  voiceMinutes: number;
  /** Missing in snapshots built before it was added. */
  voiceCount?: number;
  circles: number;
  forwards: number;
  /** Strongest first; the reader drops titles whose module is off. */
  titles: WrappedTitle[];
  title?: WrappedTitle;
  runnerUp?: WrappedTitle | null;
}

export interface WrappedBuild {
  data: WrappedData;
  members: Array<{ userId: number; me: WrappedMe }>;
}

interface UserRow {
  user_id: number;
  messages: number;
  words: number;
  voice_count: number;
  voice_seconds: number;
  voice_max: number;
  circles: number;
  profanity: number;
  criminal: number;
  active_days: number;
  last_day: string | null;
  name: string | null;
}

interface CriminalRow {
  user_id: number;
  article: string;
  subarticle: string | null;
  article_title: string | null;
  punishment: string | null;
  count: number;
  average_severity: number;
}

interface ForwardRow {
  user_id: number;
  source_type: string;
  channel_id: number | null;
  channel_title: string | null;
  channel_username: string | null;
  username: string | null;
  last_message_id: number;
  count: number;
}

const num = (value: unknown): number => Number(value) || 0;

function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function shiftDay(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}

/** Wrapped normally covers the current year; in January it still shows the year just closed. */
export function defaultWrappedYear(now = new Date()): number {
  return now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
}

/** The Overview banner is shown in December and January only. */
export function isWrappedSeason(now = new Date()): boolean {
  return now.getUTCMonth() === 11 || now.getUTCMonth() === 0;
}

export function parseWrappedYear(value: string | null, now = new Date()): number | null {
  if (value === null || value === '') return defaultWrappedYear(now);
  if (!/^\d{4}$/.test(value)) return null;
  const year = Number(value);
  return year >= 2024 && year <= now.getUTCFullYear() ? year : null;
}

/** Keeps the first letter only, so a shared picture stays printable. */
export function maskWord(word: string): string {
  const letters = Array.from(word);
  return letters.length <= 1 ? word : letters[0] + '*'.repeat(Math.min(letters.length - 1, 6));
}

/** Like maxBy, but only a positive score wins: an all-zero field names nobody. */
function maxPositive<T>(items: T[], score: (item: T) => number): T | null {
  const best = maxBy(items, score);
  return best && score(best) > 0 ? best : null;
}

const person = (row: UserRow): WrappedPerson => ({ userId: row.user_id, name: row.name });

function maxBy<T>(items: T[], score: (item: T) => number): T | null {
  let best: T | null = null;
  let bestScore = -Infinity;
  for (const item of items) {
    const value = score(item);
    if (value > bestScore) {
      best = item;
      bestScore = value;
    }
  }
  return best;
}

function localRange(bucket: Bucket, offset: number): { from: number; to: number } {
  const [from, to] = BUCKET_HOURS[bucket];
  return { from: (from + offset + 24) % 24, to: (to + offset + 24) % 24 };
}

export function longestStreak(days: string[]): number {
  const sorted = [...days].sort();
  let best = 0;
  let current = 0;
  let previous: string | null = null;
  for (const day of sorted) {
    current = previous && dayDiff(previous, day) === 1 ? current + 1 : 1;
    best = Math.max(best, current);
    previous = day;
  }
  return best;
}

/** Longest silence between two active days (days without a message). */
export function longestGap(days: string[]): number {
  const sorted = [...days].sort();
  let best = 0;
  for (let i = 1; i < sorted.length; i++) best = Math.max(best, dayDiff(sorted[i - 1], sorted[i]) - 1);
  return best;
}

function criminalTotals(rows: CriminalRow[]) {
  const perUser = new Map<number, { count: number; totalYears: number; lifeSentences: number }>();
  const perArticle = new Map<string, { article: string; title: string | null; count: number }>();
  const perUserArticle = new Map<number, Map<string, { article: string; title: string | null; count: number }>>();
  for (const row of rows) {
    const count = num(row.count);
    const sentence = calculateSentenceFromViolationCount({
      article: row.article,
      subarticle: row.subarticle,
      articleTitle: row.article_title || '',
      punishment: row.punishment || '',
      count,
      averageSeverity: num(row.average_severity),
    });
    const user = perUser.get(row.user_id) ?? { count: 0, totalYears: 0, lifeSentences: 0 };
    perUser.set(row.user_id, { count: user.count + count, ...addSentenceTotals(user, sentence) });
    const article = perArticle.get(row.article) ?? { article: row.article, title: row.article_title, count: 0 };
    article.count += count;
    article.title = article.title || row.article_title;
    perArticle.set(row.article, article);
    const mine = perUserArticle.get(row.user_id) ?? new Map();
    const own = mine.get(row.article) ?? { article: row.article, title: row.article_title, count: 0 };
    own.count += count;
    mine.set(row.article, own);
    perUserArticle.set(row.user_id, mine);
  }
  return { perUser, perArticle, perUserArticle };
}

/** A member's yearly criminal count with the sentence scaled from the detail rows that survived retention. */
function yearlySentence(crime: ReturnType<typeof criminalTotals>, row: { user_id: number; criminal: unknown }) {
  const count = num(row.criminal);
  const detail = crime.perUser.get(row.user_id);
  const scale = detail && detail.count > 0 ? count / detail.count : 0;
  return {
    count,
    totalYears: (detail?.totalYears ?? 0) * scale,
    lifeSentences: Math.round((detail?.lifeSentences ?? 0) * scale),
  };
}

function buildStatements(db: D1Database, chatId: number, from: string, to: string) {
  return {
    users: db.prepare(
      `SELECT u.user_id,
              SUM(u.message_count) AS messages, SUM(u.word_count) AS words,
              SUM(u.voice_count) AS voice_count, SUM(u.voice_duration_seconds) AS voice_seconds,
              MAX(u.voice_max_duration_seconds) AS voice_max,
              SUM(u.video_note_count) AS circles,
              SUM(u.profanity_count) AS profanity, SUM(u.criminal_count) AS criminal,
              COUNT(CASE WHEN u.message_count > 0 THEN 1 END) AS active_days,
              MAX(CASE WHEN u.message_count > 0 THEN u.day END) AS last_day,
              p.username AS name
       FROM stats_daily_user u
       LEFT JOIN stats_chat_user_profile p ON p.chat_id = u.chat_id AND p.user_id = u.user_id
       WHERE u.chat_id = ? AND u.day >= ? AND u.day <= ? AND u.user_id > 0
       GROUP BY u.user_id, p.username
       ORDER BY u.user_id`,
    ).bind(chatId, from, to),
    // Group-wide totals keep anonymous admin posts (user_id 0); member rows leave them out.
    totals: db.prepare(
      `SELECT SUM(message_count) AS messages, SUM(word_count) AS words,
              SUM(profanity_count) AS profanity, SUM(criminal_count) AS criminal,
              SUM(voice_count) AS voice_count, SUM(voice_duration_seconds) AS voice_seconds,
              SUM(video_note_count) AS circles
       FROM stats_daily_user WHERE chat_id = ? AND day >= ? AND day <= ?`,
    ).bind(chatId, from, to),
    daily: db.prepare(
      `SELECT day, SUM(message_count) AS count FROM stats_daily_user
       WHERE chat_id = ? AND day >= ? AND day <= ? GROUP BY day ORDER BY day`,
    ).bind(chatId, from, to),
    hours: db.prepare(
      `SELECT hour, SUM(message_count) AS count FROM stats_daily_hour
       WHERE chat_id = ? AND day >= ? AND day <= ? GROUP BY hour ORDER BY hour`,
    ).bind(chatId, from, to),
    buckets: db.prepare(
      `SELECT user_id, bucket, SUM(message_count) AS count FROM stats_daily_bucket_user
       WHERE chat_id = ? AND day >= ? AND day <= ? AND user_id > 0 GROUP BY user_id, bucket`,
    ).bind(chatId, from, to),
    words: db.prepare(
      `SELECT word, SUM(count) AS count FROM stats_daily_profanity_word
       WHERE chat_id = ? AND day >= ? AND day <= ? GROUP BY word ORDER BY count DESC, word LIMIT 3`,
    ).bind(chatId, from, to),
    // Anonymous rows feed the group's article mix; member-only ranks use `users` above.
    criminal: db.prepare(
      `SELECT user_id, article, subarticle, article_title, punishment,
              COUNT(*) AS count, AVG(severity) AS average_severity
       FROM criminal_violations
       WHERE chat_id = ? AND (
         (violation_day IS NOT NULL AND violation_day >= ? AND violation_day <= ?)
         OR (violation_day IS NULL AND date(created_at) >= ? AND date(created_at) <= ?)
       )
       GROUP BY user_id, article, subarticle, article_title, punishment
       ORDER BY user_id, article, subarticle`,
    ).bind(chatId, from, to, from, to),
    forwards: db.prepare(
      `SELECT user_id, source_type, channel_id, MAX(channel_title) AS channel_title,
              MAX(channel_username) AS channel_username,
              -- The newest forward's name: Telegram message ids grow within a chat.
              substr(MAX(printf('%020d', message_id) || username), 21) AS username,
              MAX(message_id) AS last_message_id, COUNT(*) AS count
       FROM stats_forwards WHERE chat_id = ? AND day >= ? AND day <= ?
       GROUP BY user_id, source_type, channel_id
       ORDER BY user_id, source_type, channel_id`,
    ).bind(chatId, from, to),
    firstDays: db.prepare(
      `SELECT user_id, MIN(day) AS first_day FROM stats_daily_user
       WHERE chat_id = ? AND user_id > 0 AND message_count > 0 AND day <= ? GROUP BY user_id`,
    ).bind(chatId, to),
    zone: db.prepare('SELECT time_zone FROM achievement_groups WHERE chat_id = ?').bind(chatId),
    userDays: db.prepare(
      `SELECT user_id, day, message_count AS count FROM stats_daily_user
       WHERE chat_id = ? AND day >= ? AND day <= ? AND user_id > 0 AND message_count > 0
       ORDER BY user_id, day`,
    ).bind(chatId, from, to),
    userBuckets: db.prepare(
      `SELECT user_id, day, bucket, message_count AS count FROM stats_daily_bucket_user
       WHERE chat_id = ? AND day >= ? AND day <= ? AND user_id > 0 AND message_count > 0
       ORDER BY user_id, day, bucket`,
    ).bind(chatId, from, to),
  };
}

/** Last day a snapshot built at `now` covers: yesterday, never past the year's end. */
export function wrappedThrough(year: number, now = new Date()): string {
  const yesterday = shiftDay(now.toISOString().slice(0, 10), -1);
  const yearEnd = `${year}-12-31`;
  return yearEnd < yesterday ? yearEnd : yesterday;
}

/**
 * Builds the whole year in review with one D1 batch: the group part plus every
 * member's personal block. Called by the snapshot job, never per page view.
 */
export async function buildChatWrapped(db: D1Database, chatId: number, options: WrappedOptions): Promise<WrappedBuild> {
  const from = `${options.year}-01-01`;
  const to = options.through ?? wrappedThrough(options.year, options.now);
  const s = buildStatements(db, chatId, from, to);
  const order = [s.users, s.daily, s.hours, s.buckets, s.words, s.criminal, s.forwards, s.firstDays, s.zone,
    s.userDays, s.userBuckets, s.totals];
  const results = await db.batch(order);
  // A partial read must fail the build, never be stored as a year of zeros.
  if (results.length !== order.length || results.some(result => !Array.isArray(result?.results))) {
    throw new Error('Wrapped aggregate read failed');
  }
  const rows = <T>(index: number) => (results[index]?.results ?? []) as T[];
  const zoneRow = rows<{ time_zone: string | null }>(8)[0];
  const zone = groupZone(zoneRow?.time_zone);
  return assembleWrapped({
    year: options.year,
    from,
    to,
    zone,
    users: rows<UserRow>(0).filter(row => num(row.messages) > 0),
    daily: rows<{ day: string; count: number }>(1),
    hours: rows<{ hour: number; count: number }>(2),
    buckets: rows<{ user_id: number; bucket: Bucket; count: number }>(3),
    words: rows<{ word: string; count: number }>(4),
    criminal: rows<CriminalRow>(5),
    forwards: rows<ForwardRow>(6),
    firstDays: rows<{ user_id: number; first_day: string }>(7),
    userDays: rows<{ user_id: number; day: string; count: number }>(9),
    userBuckets: rows<{ user_id: number; day: string; bucket: Bucket; count: number }>(10),
    totals: rows<GroupTotals>(11)[0] ?? { messages: 0, words: 0, profanity: 0, criminal: 0 },
  });
}

interface AssembleInput {
  year: number;
  from: string;
  to: string;
  zone: { id: string; offset: number };
  users: UserRow[];
  daily: Array<{ day: string; count: number }>;
  hours: Array<{ hour: number; count: number }>;
  buckets: Array<{ user_id: number; bucket: Bucket; count: number }>;
  words: Array<{ word: string; count: number }>;
  criminal: CriminalRow[];
  forwards: ForwardRow[];
  firstDays: Array<{ user_id: number; first_day: string }>;
  userDays: Array<{ user_id: number; day: string; count: number }>;
  userBuckets: Array<{ user_id: number; day: string; bucket: Bucket; count: number }>;
  totals: GroupTotals;
}

interface GroupTotals {
  messages: number; words: number; profanity: number; criminal: number;
  voice_count?: number; voice_seconds?: number; circles?: number;
}

function assembleWrapped(input: AssembleInput): WrappedBuild {
  const { users, zone } = input;
  const messages = num(input.totals.messages);
  const words = num(input.totals.words);
  const activeDaily = input.daily.filter(row => num(row.count) > 0).sort((a, b) => a.day.localeCompare(b.day));
  const firstDay = activeDaily[0]?.day ?? null;
  const days = firstDay ? dayDiff(firstDay, input.to) + 1 : 0;

  const hot = maxPositive(activeDaily, row => num(row.count));
  const average = activeDaily.length ? messages / activeDaily.length : 0;
  const months = Array.from({ length: 12 }, () => 0);
  for (const row of activeDaily) months[Number(row.day.slice(5, 7)) - 1] += num(row.count);
  const hotMonthIndex = months.some(Boolean) ? months.indexOf(Math.max(...months)) : -1;

  const hours = Array.from({ length: 24 }, () => 0);
  for (const row of input.hours) hours[(num(row.hour) + zone.offset + 24) % 24] += num(row.count);
  const peakHour = hours.some(Boolean) ? hours.indexOf(Math.max(...hours)) : null;

  const night = input.buckets.filter(row => row.bucket === 'night');
  const owl = maxPositive(night, row => num(row.count));
  const owlUser = owl && num(owl.count) > 0 ? users.find(user => user.user_id === owl.user_id) : undefined;

  const ranked = [...users].sort((a, b) => num(b.messages) - num(a.messages) || a.user_id - b.user_id);
  const stylish = users.filter(row => num(row.messages) >= STYLE_MIN_MESSAGES);
  const wpm = (row: UserRow) => num(row.words) / Math.max(1, num(row.messages));
  // Word nominations need someone who wrote words: voice- or circle-only chats get neither.
  const wordy = stylish.length >= 2 && stylish.some(row => num(row.words) > 0);
  const writer = wordy ? maxPositive(stylish, wpm) : null;
  const laconic = wordy ? maxBy(stylish, row => -wpm(row)) : null;

  // Group totals include anonymous admin posts (user_id 0); leaders are chosen among members.
  const voiceSeconds = num(input.totals.voice_seconds);
  const voiceCount = num(input.totals.voice_count);
  const voiceLeader = maxPositive(users, row => num(row.voice_seconds));
  const longest = maxPositive(users, row => num(row.voice_max));
  const circleTotal = num(input.totals.circles);
  const circleLeader = maxPositive(users, row => num(row.circles));

  const profanityTotal = num(input.totals.profanity);
  const swearer = maxPositive(users, row => num(row.profanity));
  // Yearly counts come from the daily aggregates: criminal_violations rows expire after the
  // retention window, so they only give the article mix and a sentence rate to scale up.
  const crime = criminalTotals(input.criminal);
  const criminalTotal = num(input.totals.criminal);
  const villain = [...users].filter(row => num(row.criminal) > 0).sort((a, b) => {
    const left = yearlySentence(crime, a);
    const right = yearlySentence(crime, b);
    return right.lifeSentences - left.lifeSentences || right.totalYears - left.totalYears
      || num(b.criminal) - num(a.criminal) || a.user_id - b.user_id;
  })[0];
  const villainEntry = villain ? [villain.user_id, yearlySentence(crime, villain)] as const : undefined;
  const topArticle = maxPositive([...crime.perArticle.values()], row => row.count);

  const forwardTotal = input.forwards.reduce((sum, row) => sum + num(row.count), 0);
  const channels = new Map<number, { title: string; count: number }>();
  const postmen = new Map<number, number>();
  const forwardNames = new Map<number, { name: string; at: number }>();
  for (const row of input.forwards) {
    if (row.user_id > 0) postmen.set(row.user_id, (postmen.get(row.user_id) ?? 0) + num(row.count));
    const seen = forwardNames.get(row.user_id);
    if (row.user_id > 0 && row.username && (!seen || num(row.last_message_id) > seen.at)) {
      forwardNames.set(row.user_id, { name: row.username, at: num(row.last_message_id) });
    }
    if (row.source_type !== 'channel' || row.channel_id === null) continue;
    const title = row.channel_title || (row.channel_username ? `@${row.channel_username}` : null);
    if (!title) continue;
    const channel = channels.get(row.channel_id) ?? { title, count: 0 };
    channel.count += num(row.count);
    channels.set(row.channel_id, channel);
  }
  const topChannel = maxPositive([...channels.values()], row => row.count);
  const postmanEntry = maxPositive([...postmen.entries()], ([, count]) => count);

  const loyal = maxPositive(users, row => num(row.active_days));
  const missingFloor = Math.max(STYLE_MIN_MESSAGES, messages * 0.01);
  const missing = maxBy(
    users.filter(row => num(row.messages) >= missingFloor && row.last_day
      && dayDiff(row.last_day, input.to) >= MISSING_MIN_DAYS),
    row => num(row.messages),
  );
  const chatFirstEver = input.firstDays.reduce<string | null>(
    (min, row) => (min === null || row.first_day < min ? row.first_day : min), null);
  const newcomerAfter = chatFirstEver ? shiftDay(chatFirstEver, NEWCOMER_GRACE_DAYS) : null;
  const newcomers = newcomerAfter
    ? input.firstDays.filter(row => row.first_day >= input.from && row.first_day > newcomerAfter).length
    : 0;

  const byId = (id: number) => users.find(user => user.user_id === id);
  // A member who only forwards has no message rows; the forward log keeps their name.
  const withName = (id: number): WrappedPerson => ({
    userId: id, name: byId(id)?.name ?? forwardNames.get(id)?.name ?? null,
  });

  const data: WrappedData = {
    year: input.year,
    from: input.from,
    to: input.to,
    firstDay,
    timeZone: { id: zone.id, offset: zone.offset },
    modules: { profanity: true, criminal: true },
    totals: { messages, words, members: users.length, days, activeDays: activeDaily.length },
    hotDay: hot ? { day: hot.day, count: num(hot.count), times: average ? num(hot.count) / average : 0 } : null,
    months,
    hotMonth: hotMonthIndex >= 0 ? { month: hotMonthIndex + 1, count: months[hotMonthIndex] } : null,
    hours,
    peakHour,
    nightOwl: owlUser && owl
      ? { ...person(owlUser), count: num(owl.count), ...localRange('night', zone.offset) }
      : null,
    top: ranked.slice(0, TOP_LIMIT).map(row => ({ ...person(row), count: num(row.messages) })),
    flooderShare: ranked[0] && messages ? num(ranked[0].messages) / messages : 0,
    writer: writer ? { ...person(writer), wordsPerMessage: wpm(writer) } : null,
    laconic: laconic && laconic !== writer ? { ...person(laconic), wordsPerMessage: wpm(laconic) } : null,
    voice: voiceCount > 0 ? {
      count: voiceCount,
      minutes: Math.round(voiceSeconds / 60),
      leader: voiceLeader && num(voiceLeader.voice_seconds) > 0 ? {
        ...person(voiceLeader),
        minutes: Math.round(num(voiceLeader.voice_seconds) / 60),
        share: voiceSeconds ? num(voiceLeader.voice_seconds) / voiceSeconds : 0,
      } : null,
      longest: longest && num(longest.voice_max) > 0 ? { ...person(longest), seconds: num(longest.voice_max) } : null,
    } : null,
    circles: circleTotal > 0 ? {
      count: circleTotal,
      leader: circleLeader ? { ...person(circleLeader), count: num(circleLeader.circles) } : null,
    } : null,
    profanity: profanityTotal > 0 ? {
      total: profanityTotal,
      everyNthWord: words ? Math.round(words / profanityTotal) : null,
      leader: swearer ? { ...person(swearer), count: num(swearer.profanity) } : null,
      words: input.words.map(row => ({ word: maskWord(row.word), count: num(row.count) })),
    } : null,
    criminal: criminalTotal > 0 ? {
      total: criminalTotal,
      leader: villainEntry ? {
        ...withName(villainEntry[0]),
        count: villainEntry[1].count,
        years: Math.round(villainEntry[1].totalYears),
        life: villainEntry[1].lifeSentences,
      } : null,
      article: topArticle,
    } : null,
    forwards: forwardTotal > 0 ? {
      total: forwardTotal,
      // Forwards are not counted in message_count, so the share is of everything posted.
      share: forwardTotal / (messages + forwardTotal),
      channel: topChannel,
      postman: postmanEntry ? { ...withName(postmanEntry[0]), count: postmanEntry[1] } : null,
    } : null,
    loyal: loyal ? { ...person(loyal), activeDays: num(loyal.active_days) } : null,
    missing: missing && missing.last_day ? { ...person(missing), lastDay: missing.last_day } : null,
    newcomers,
    me: null,
  };
  const context = { users, ranked, messages, words, days, profanityTotal, criminalTotal, crime, postmen,
    voiceSeconds, circleTotal };
  const daysByUser = groupByUser(input.userDays);
  const bucketsByUser = groupByUser(input.userBuckets);
  const members = users
    .filter(row => num(row.messages) >= PERSONAL_MIN_MESSAGES)
    .map(row => ({
      userId: row.user_id,
      me: buildMe(input, context, row, daysByUser.get(row.user_id) ?? [], bucketsByUser.get(row.user_id) ?? []),
    }));
  return { data, members };
}

function groupByUser<T extends { user_id: number }>(rows: T[]): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const row of rows) {
    const list = out.get(row.user_id) ?? [];
    list.push(row);
    out.set(row.user_id, list);
  }
  return out;
}

interface ChatContext {
  users: UserRow[];
  ranked: UserRow[];
  messages: number;
  words: number;
  days: number;
  profanityTotal: number;
  criminalTotal: number;
  crime: ReturnType<typeof criminalTotals>;
  postmen: Map<number, number>;
  voiceSeconds: number;
  circleTotal: number;
}

function bucketShares(rows: Array<{ bucket: Bucket; count: number }>): Record<Bucket, number> {
  const totals: Record<Bucket, number> = { night: 0, morning: 0, noon: 0, evening: 0 };
  for (const row of rows) if (row.bucket in totals) totals[row.bucket] += num(row.count);
  const sum = Object.values(totals).reduce((a, b) => a + b, 0);
  if (!sum) return totals;
  for (const key of Object.keys(totals) as Bucket[]) totals[key] /= sum;
  return totals;
}

const isWeekday = (day: string) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay());

/** Whole-chat time-of-day totals, computed once per build. */
const chatTimeTotals = new WeakMap<AssembleInput, { buckets: Record<Bucket, number>; weekdayNoon: number; all: number }>();

function timeTotals(input: AssembleInput) {
  let totals = chatTimeTotals.get(input);
  if (!totals) {
    const buckets: Record<Bucket, number> = { night: 0, morning: 0, noon: 0, evening: 0 };
    let weekdayNoon = 0;
    for (const row of input.userBuckets) {
      if (!(row.bucket in buckets)) continue;
      buckets[row.bucket] += num(row.count);
      if (row.bucket === 'noon' && isWeekday(row.day)) weekdayNoon += num(row.count);
    }
    totals = { buckets, weekdayNoon, all: Object.values(buckets).reduce((a, b) => a + b, 0) };
    chatTimeTotals.set(input, totals);
  }
  return totals;
}

function buildMe(
  input: AssembleInput,
  chat: ChatContext,
  mine: UserRow,
  ownDays: Array<{ day: string; count: number }>,
  ownBuckets: Array<{ day: string; bucket: Bucket; count: number }>,
): WrappedMe {
  const rank = chat.ranked.indexOf(mine) + 1;
  const wpm = num(mine.words) / num(mine.messages);
  const chatWpm = chat.words / Math.max(1, chat.messages);
  const myShares = bucketShares(ownBuckets);
  const favorite = (Object.keys(myShares) as Bucket[]).reduce<Bucket | null>(
    (best, key) => (myShares[key] > 0 && (!best || myShares[key] > myShares[best]) ? key : best), null);
  const weekdayNoon = ownBuckets
    .filter(row => row.bucket === 'noon' && isWeekday(row.day))
    .reduce((sum, row) => sum + num(row.count), 0);
  // Titles compare a member with everyone else, so a member who dominates a slot still stands out.
  const slots = timeTotals(input);
  const own: Record<Bucket, number> = { night: 0, morning: 0, noon: 0, evening: 0 };
  for (const row of ownBuckets) if (row.bucket in own) own[row.bucket] += num(row.count);
  const ownAll = Object.values(own).reduce((a, b) => a + b, 0);
  const restAll = Math.max(0, slots.all - ownAll);
  const restShares: Record<Bucket, number> = { night: 0, morning: 0, noon: 0, evening: 0 };
  if (restAll) for (const key of Object.keys(restShares) as Bucket[]) restShares[key] = (slots.buckets[key] - own[key]) / restAll;
  const restWeekdayNoon = restAll ? Math.max(0, slots.weekdayNoon - weekdayNoon) / restAll : 0;
  const myDays = ownDays.map(row => row.day);
  const loud = maxPositive(ownDays, row => num(row.count));
  const ownCrime = yearlySentence(chat.crime, mine);
  const ownArticles = chat.crime.perUserArticle.get(mine.user_id);
  const favoriteArticle = ownArticles ? maxBy([...ownArticles.values()], row => row.count) : null;
  const profanityRank = num(mine.profanity) > 0
    ? chat.users.filter(row => num(row.profanity) > num(mine.profanity)).length + 1
    : null;
  const forwards = chat.postmen.get(mine.user_id) ?? 0;
  const streak = longestStreak(myDays);
  const share = num(mine.messages) / Math.max(1, chat.messages);

  const titles = rankWrappedTitles({
    messages: num(mine.messages),
    rank,
    members: chat.users.length,
    share,
    wordsPerMessage: wpm,
    chatWordsPerMessage: chatWpm,
    words: num(mine.words),
    buckets: myShares,
    chatBuckets: restShares,
    weekdayNoonShare: weekdayNoon / num(mine.messages),
    chatWeekdayNoonShare: restWeekdayNoon,
    activeDays: myDays.length,
    days: chat.days,
    streak,
    gap: longestGap(myDays),
    loudShare: loud ? num(loud.count) / num(mine.messages) : 0,
    voiceShare: chat.voiceSeconds ? num(mine.voice_seconds) / chat.voiceSeconds : 0,
    circleShare: chat.circleTotal ? num(mine.circles) / chat.circleTotal : 0,
    forwardShare: forwards / (num(mine.messages) + forwards),
    profanity: {
      own: num(mine.profanity),
      rate: num(mine.profanity) / Math.max(1, num(mine.words)),
      chatRate: chat.profanityTotal / Math.max(1, chat.words),
    },
    criminal: { own: ownCrime.count, chat: chat.criminalTotal },
  }).slice(0, 6).map(({ id, value }) => ({ id, value }));

  return {
    name: mine.name,
    messages: num(mine.messages),
    rank,
    members: chat.users.length,
    share,
    words: num(mine.words),
    wordsPerMessage: wpm,
    chatWordsPerMessage: chatWpm,
    bucket: favorite ? { id: favorite, share: myShares[favorite], ...localRange(favorite, input.zone.offset) } : null,
    activeDays: myDays.length,
    streak,
    loudDay: loud ? { day: loud.day, count: num(loud.count) } : null,
    profanity: { count: num(mine.profanity), rank: profanityRank },
    criminal: {
      count: ownCrime.count,
      years: Math.round(ownCrime.totalYears),
      life: ownCrime.lifeSentences,
      article: favoriteArticle?.article ?? null,
      title: favoriteArticle?.title ?? null,
    },
    voiceMinutes: Math.floor(num(mine.voice_seconds) / 60), // whole minutes, so under 60 s reads «меньше минуты»
    voiceCount: num(mine.voice_count),
    circles: num(mine.circles),
    forwards,
    titles,
  };
}
