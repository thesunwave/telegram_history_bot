import type { D1Database } from '@cloudflare/workers-types';
import type { AdminDateRange } from '../../api/admin-stats';
import type { AdminLanguage } from '../../api/admin-i18n';
import { PROFANITY_RATE_MIN_WORDS } from './stats';
import { AdminUnavailable } from './admin-stats-errors';

const PAGE_SIZE = 25;
const SORT_COLUMNS = ['username', 'messages', 'words', 'wordsPerMessage', 'voiceMinutes',
  'videoNoteMinutes', 'profanity', 'rate', 'criminal'] as const;

/** Validates public pagination parameters before they reach the directory query. */
export function parsePeoplePage(params: URLSearchParams) {
  const page = Number(params.get('page') ?? 1);
  const sort = SORT_COLUMNS.find(column => column === (params.get('sort') ?? 'messages'));
  const dir = params.get('dir') ?? 'desc';
  if (!Number.isSafeInteger(page * PAGE_SIZE) || !Number.isInteger(page) || page < 1 ||
      !sort || (dir !== 'asc' && dir !== 'desc')) return null;
  return { page, sort, dir };
}

interface PersonRow {
  userId: number;
  username: string;
  messages: number;
  words: number;
  wordsPerMessage: number;
  voiceMinutes: number;
  videoNoteMinutes: number;
  profanity: number;
  rate: number | null;
  criminal: number;
  total: number;
}

/** Returns one globally sorted page of known chat users with their selected-period counters. */
export async function getAdminPeoplePage(db: D1Database, chatId: number, range: AdminDateRange,
  options: NonNullable<ReturnType<typeof parsePeoplePage>>, language: AdminLanguage = 'ru') {
  const { sort, dir, page } = options;
  const direction = dir === 'asc' ? 'ASC' : 'DESC';
  const name = "COALESCE(p.username, f.username, 'id' || ids.user_id)";
  // Legacy Telegram handles are ASCII. Descending order reverses the entire name key.
  const nameKey = language === 'ru'
    ? `COALESCE(p.name_sort_key, (CASE WHEN ${name} GLOB '[A-Za-z]*' THEN '2' ELSE '0' END) || lower(${name}))`
    : `COALESCE(substr(p.name_sort_key, 2), lower(${name}))`;
  const order = sort === 'username' ? nameKey : sort;
  try {
    const { results } = await db.prepare(`
      WITH activity AS (
        SELECT user_id, SUM(message_count) AS messages, SUM(word_count) AS words,
          SUM(voice_duration_seconds) AS voice, SUM(video_note_duration_seconds) AS video,
          SUM(profanity_count) AS profanity, SUM(criminal_count) AS criminal
        FROM stats_daily_user WHERE chat_id = ? AND day BETWEEN ? AND ? AND user_id > 0
        GROUP BY user_id
      ), forwarders AS (
        -- Manual forwards predate directory profiles. SQLite takes username from
        -- the row with the largest (unique in this chat) message_id.
        SELECT user_id, username, MAX(message_id) FROM stats_forwards
        WHERE chat_id = ? AND user_id > 0 GROUP BY user_id
      ), ids AS (
        SELECT user_id FROM stats_chat_user_profile WHERE chat_id = ? AND user_id > 0
        UNION SELECT user_id FROM activity
        UNION SELECT user_id FROM forwarders
      ), size AS (SELECT COUNT(*) AS total FROM ids)
      SELECT ids.user_id AS userId, ${name} AS username,
        COALESCE(a.messages, 0) AS messages, COALESCE(a.words, 0) AS words,
        COALESCE(ROUND(1.0 * a.words / NULLIF(a.messages, 0), 1), 0) AS wordsPerMessage,
        COALESCE(ROUND(a.voice / 60.0, 1), 0) AS voiceMinutes,
        COALESCE(ROUND(a.video / 60.0, 1), 0) AS videoNoteMinutes,
        COALESCE(a.profanity, 0) AS profanity,
        CASE WHEN a.words >= ? THEN 100.0 * a.profanity / a.words END AS rate,
        COALESCE(a.criminal, 0) AS criminal, size.total
      FROM ids CROSS JOIN size
      LEFT JOIN stats_chat_user_profile p ON p.chat_id = ? AND p.user_id = ids.user_id
      LEFT JOIN activity a ON a.user_id = ids.user_id
      LEFT JOIN forwarders f ON p.user_id IS NULL AND f.user_id = ids.user_id
      ORDER BY ${order} ${direction} NULLS LAST, messages DESC, ids.user_id ASC
      LIMIT ${PAGE_SIZE} OFFSET MIN(?, (SELECT MAX(0, (total - 1) / ${PAGE_SIZE}) * ${PAGE_SIZE} FROM size))
    `).bind(chatId, range.from, range.to, chatId, chatId, PROFANITY_RATE_MIN_WORDS, chatId, (page - 1) * PAGE_SIZE)
      .all<PersonRow>();
    const total = results[0]?.total ?? 0;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    return { rows: results.map(({ total: _total, ...person }) => person), page: Math.min(page, pages),
      pages, total };
  } catch {
    throw new AdminUnavailable();
  }
}
