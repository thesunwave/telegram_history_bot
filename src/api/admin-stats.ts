import type { Env } from '../core/env';
import { getAdminChatStatsFromD1 } from '../features/stats/admin-stats-d1';
import type { LiveProgressSnapshot } from '../features/stats/d1-coverage';
import { AdminUnavailable } from '../features/stats/admin-stats-errors';
import type { MediaKind } from '../features/stats/media-kind';

export type AdminPeriod = 'today' | 'week' | 'month' | 'custom';

export interface AdminDateRange {
  period: AdminPeriod;
  from: string;
  to: string;
  days: string[];
}

export interface AdminUserCount {
  userId: string;
  username: string;
  count: number;
  words: number;
  wordsPerMessage: number;
  voiceCount: number;
  voiceMinutes: number;
  videoNoteCount: number;
  videoNoteMinutes: number;
  /**
   * Longest single recording among days tracked since migration 0015; null when none.
   * Days before tracking are excluded, so a period that starts earlier reports only its tracked days.
   */
  voiceMaxSeconds: number | null;
  videoNoteMaxSeconds: number | null;
  activeDays: number;
  lastMessageTs: number | null;
}

/**
 * Media coverage for the selected chat and period.
 *
 * `totalMedia` sums `media_count` over days with media counting available and
 * is null when the range has no such day. `classifiedMedia` is the sum of the
 * kind breakdown, which starts later, so it can be lower than `totalMedia`.
 * Unknown media is never folded into the `other` kind.
 */
export interface AdminMediaKinds {
  totalMedia: number | null;
  classifiedMedia: number;
  unclassifiedMedia: number | null;
  /** Percent of classified media in total media, rounded; null without known media. */
  coveragePercent: number | null;
  /** Non-zero kinds, sorted by count descending then kind name. */
  kinds: Array<{ kind: MediaKind; count: number }>;
  /** First UTC day with a full day of media counting; null when unknown. */
  mediaTrackedFrom: string | null;
  /** First UTC day of kind breakdown; null when unknown. */
  breakdownFrom: string | null;
  /** Days in the range before media counting started. */
  untrackedDays: number;
}

export interface AdminChatStats {
  chatId: number;
  period: AdminPeriod;
  range: {
    from: string;
    to: string;
    days: number;
  };
  /** 'final' for strictly closed ranges; 'provisional' when today is live. */
  status: 'final' | 'provisional';
  /** Truthful compact pipeline progress for a provisional live day. */
  progress?: LiveProgressSnapshot;
  /** Totals for the equal-length window right before `range`; null when it has no messages. */
  previous: {
    from: string;
    to: string;
    total: number;
    totalWords: number;
    activeUsers: number;
    totalVoiceCount: number;
    totalVoiceMinutes: number;
    totalVideoNoteCount: number;
    totalVideoNoteMinutes: number;
    profanityTotal: number;
  } | null;
  mediaKinds: AdminMediaKinds;
  activity: {
    totalVoiceSeconds: number;
    totalVideoNoteSeconds: number;
    total: number;
    totalWords: number;
    wordsPerMessage: number;
    totalVoiceCount: number;
    totalVoiceMinutes: number;
    totalVideoNoteCount: number;
    totalVideoNoteMinutes: number;
    activeUsers: number;
    averageDailyMessages: number;
    averageDailyActiveUsers: number;
    averageHourlyMessages: number;
    topUsers: AdminUserCount[];
    topTalkers: AdminUserCount[];
    topVoiceUsers: AdminUserCount[];
    topVideoNoteUsers: AdminUserCount[];
    /** Legacy, capped list of active authors. The People tab uses /admin/api/people. */
    allUsers: Array<
      AdminUserCount & {
        profanityCount: number;
        /** Percent of words; null below the minimum word count for a rate. */
        profanityRate: number | null;
        criminalCount: number;
      }
    >;
    dailyMessages: Array<{ day: string; count: number }>;
    dailyActiveUsers: Array<{ day: string; count: number }>;
    dailyMedia: Array<{
      day: string;
      voiceCount: number;
      voiceMinutes: number;
      videoNoteCount: number;
      videoNoteMinutes: number;
    }>;
    longestVoice: { userId: string; username: string; seconds: number } | null;
    longestVideoNote: { userId: string; username: string; seconds: number } | null;
    hourlyAverages: Array<{ hour: string; count: number }>;
    participantTimeline: {
      timeZone: 'UTC';
      timeBuckets: Array<{
        bucket: 'night' | 'morning' | 'noon' | 'evening';
        label: string;
      }>;
      participants: Array<{
        userId: string;
        username: string;
        dailyLevels: Array<{
          day: string;
          level: 'inactive' | 'active' | 'talkative';
          timeBucketLevels: Array<{
            bucket: 'night' | 'morning' | 'noon' | 'evening';
            level: 'inactive' | 'active' | 'talkative';
          }>;
        }>;
      }>;
    };
    timeBuckets: Array<{
      bucket: 'morning' | 'noon' | 'evening' | 'night';
      label: string;
      topUsers: AdminUserCount[];
    }>;
  };
  profanity: {
    total: number;
    topUsers: Array<{ userId: number; username: string; count: number }>;
    topRateUsers: Array<{
      userId: number;
      username: string;
      profanityCount: number;
      wordCount: number;
      rate: number;
    }>;
    topWords: Array<{
      word: string;
      count: number;
      contributors: Array<{ userId: number; username: string; count: number }>;
    }>;
  };
  criminal: {
    topUsers: Array<{
      userId: number;
      username: string;
      count: number;
      totalYears?: number;
      lifeSentences?: number;
    }>;
  };
}

const PERIOD_DAYS: Record<AdminPeriod, number> = {
  today: 1,
  week: 7,
  month: 30,
  custom: 1,
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Sanity bound only (~10 years): keeps a malformed `from` from building a huge day array. */
const MAX_CUSTOM_RANGE_DAYS = 3660;

function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(value: string | null): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }

  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || formatDay(date) !== value) {
    return null;
  }

  return date;
}

/**
 * Builds a rolling UTC-day window for presets that includes the current live
 * day: week = `[today-6, today]`, month = `[today-29, today]`, today =
 * `[today, today]`. Closed days are final; today is provisional live data.
 */
function buildPresetRange(period: Exclude<AdminPeriod, 'custom'>): AdminDateRange {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const endOffset = 0;
  const startOffset = endOffset - (PERIOD_DAYS[period] - 1);
  const days = Array.from({ length: PERIOD_DAYS[period] }, (_, index) => {
    const day = new Date(today);
    day.setUTCDate(today.getUTCDate() + startOffset + index);
    return formatDay(day);
  });

  return {
    period,
    from: days[0],
    to: days[days.length - 1],
    days,
  };
}

function buildCustomRange(fromValue: string | null, toValue: string | null): AdminDateRange {
  const from = parseDay(fromValue);
  const to = parseDay(toValue);

  if (!from || !to) {
    throw new Error('custom period requires valid from and to dates');
  }
  if (from.getTime() > to.getTime()) {
    throw new Error('custom period from date must be before or equal to to date');
  }

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (to.getTime() > today.getTime()) {
    throw new Error('custom period cannot end in the future');
  }

  const dayCount = Math.floor((to.getTime() - from.getTime()) / DAY_MS) + 1;
  if (dayCount > MAX_CUSTOM_RANGE_DAYS) {
    throw new Error(`custom period cannot be longer than ${MAX_CUSTOM_RANGE_DAYS} days`);
  }

  const days = Array.from({ length: dayCount }, (_, index) => {
    const day = new Date(from);
    day.setUTCDate(from.getUTCDate() + index);
    return formatDay(day);
  });

  return {
    period: 'custom',
    from: formatDay(from),
    to: formatDay(to),
    days,
  };
}

export function parseAdminPeriod(
  value: string | null,
  fromValue: string | null = null,
  toValue: string | null = null,
): AdminDateRange {
  if (value === 'custom') {
    return buildCustomRange(fromValue, toValue);
  }
  if (value === 'week' || value === 'month') {
    return buildPresetRange(value);
  }

  return buildPresetRange('today');
}

export async function getAdminChatStats(
  env: Env,
  chatId: number,
  range: AdminDateRange,
  includeAllUsers = true,
): Promise<AdminChatStats> {
  try {
    // D1 aggregate success is served directly. Missing coverage/progress
    // metadata never makes a successful read not-ready: no aggregate rows mean
    // zero stats for the requested days (KV-equivalent behavior). No KV,
    // CountersDO, or readiness classification is involved on this path.
    return await getAdminChatStatsFromD1(env.DB, chatId, range, includeAllUsers);
  } catch (error) {
    // D1 is the only admin stats storage: any aggregate read failure surfaces
    // the structured AdminUnavailable (503). Legacy KV is never consulted.
    if (error instanceof AdminUnavailable) {
      throw error;
    }
    throw new AdminUnavailable();
  }
}
