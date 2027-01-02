import { ADMIN_RU, type AdminMessageKey } from './admin-messages-ru';
import { ADMIN_EN } from './admin-messages-en';
import { DUTCH_RUDDER, DUTCH_RUDDER_RESULT } from '../features/achievements/social-score';

/**
 * Russian/English copy for the admin dashboard. Both locales share stable,
 * typed message identifiers; the text is stored only in the locale catalogs.
 */
export type AdminLanguage = 'ru' | 'en';

export const ADMIN_LANGUAGE_COOKIE = 'admin_lang';

const RUSSIAN_LANGUAGE_TAGS = new Set(['ru', 'uk', 'be', 'kk']);

const ADMIN_MESSAGES: Record<AdminLanguage, Record<AdminMessageKey, string>> = {
  ru: ADMIN_RU,
  en: ADMIN_EN,
};

// Compatibility with the existing stats API, which emits fixed Russian bucket labels.
// Keep these wire values independent of editable locale copy.
const LEGACY_BUCKET_LABELS = {
  'timeOfDay.morning': 'Утро',
  'timeOfDay.afternoon': 'День',
  'timeOfDay.evening': 'Вечер',
  'timeOfDay.night': 'Ночь',
} as const satisfies Partial<Record<AdminMessageKey, string>>;

// Badge IDs remain stable across languages and are also the keys of the poster gallery.
const EN_BADGES: Record<string, [string, string]> = {
  'rush-hour': ['Rush Hour', 'Post 30 messages in an hour and beat the record from the previous four weeks.'],
  'relay-cup': ['Relay Cup', 'Have three different outright daily leaders in one week, with at least three authors on each qualifying day.'],
  'round-table': ['Round Table', 'On three days in a week, have at least four authors and keep the leading author at or below 40% of messages.'],
  podcast: ['Podcast Studio', 'Record 60 minutes of voice notes in one week.'],
  'seven-days': ['Seven Days', 'Have at least three different authors on each of the seven days of a week.'],
  choir: ['Choir', 'Have four different members send voice notes in one week.'],
  tomorrow: ['See You Tomorrow', 'Post on two consecutive days. A day starts at {dayStart} {zone}.'],
  regular: ['The Regular', 'Post at least once in each of four consecutive full weeks.'],
  calendar: ['Full Calendar', 'Post on all seven days of the week within 42 days.'],
  columnist: ['Columnist', 'Write 100 words on each of three different days within 28 days.'],
  'night-shift': ['Night Shift', 'Post at {night} {zone} on three dates within 28 days.'],
  'three-shifts': ['Three Shifts', 'Post on three dates in three different time slots within 28 days. The slots are {morning}, {noon}, {evening} and {nightSlot} {zone}.'],
  'radio-diary': ['Radio Diary', 'Send voice notes on three different days within 28 days.'],
  film: ['Newsreel', 'Send video notes on three different days within seven days.'],
  'dual-air': ['Dual Broadcast', 'Send both a voice note and a video note on each of two days within 28 days.'],
  newsstand: ['Newsstand', 'Manually forward posts from at least three channels across three different dates within 28 days.'],
  comeback: ['Rise from Read-Only', 'Post again in this group after at least 30 days of silence.'],
  'ping-pong': ['Ping-Pong', 'Exchange four messages in a direct reply chain between two people within 24 hours.'],
  spark: ['Spark', 'Get direct replies from three different people to the same message within 48 hours.'],
  connector: ['The Connector', 'Get replies from three different people to your own direct replies within 28 days.'],
  'to-be-continued': ['To Be Continued', 'Reply to a message after one to seven days and get a reply within 24 hours.'],
  [DUTCH_RUDDER.id]: ['Dutch Rudder', 'Within 28 days, take turns replying to each other on separate days. Each reply must draw direct replies from two members outside the pair within 24 hours.'],
};

// These are persisted award-result fragments, not message keys. Old awards retain
// their original result, including minute-only Podcast Studio records.
const LEGACY_AWARD_RESULT_TERMS = [
  [' дн. тишины', 'awardResult.silenceDays'],
  [DUTCH_RUDDER_RESULT, 'awardResult.dutchRudder'],
  ['сообщений, прежний рекорд', 'awardResult.previousRecord'],
  ['Разных лидеров', 'awardResult.distinctLeaders'],
  ['Дней за круглым столом', 'awardResult.roundTableDays'],
  ['Минут', 'awardResult.minutes'],
  [' мин', 'awardResult.minutesSuffix'],
  [' с,', 'awardResult.secondsSuffix'],
  ['записей', 'awardResult.recordings'],
  ['Дней с тремя авторами', 'awardResult.threeAuthorDays'],
  ['Разных голосов', 'awardResult.distinctVoices'],
  ['Недель подряд', 'awardResult.consecutiveWeeks'],
  ['Разных дней недели', 'awardResult.distinctWeekdays'],
  ['Дней со 100 словами', 'awardResult.hundredWordDays'],
  ['Ночных дат UTC', 'awardResult.nightDatesUtc'],
  ['Ночных дат', 'awardResult.nightDates'],
  ['Разных смен', 'awardResult.distinctSlots'],
  ['Дней с голосовыми', 'awardResult.voiceDays'],
  ['Дней с кружочками', 'awardResult.videoNoteDays'],
  ['Дней с обоими форматами', 'awardResult.dualFormatDays'],
  ['Каналов', 'awardResult.channels'],
  [', дат', 'awardResult.datesSuffix'],
  ['Реплик в цепочке', 'awardResult.replyChainMessages'],
  ['Ответивших участников', 'awardResult.replyingMembers'],
  ['Взаимных диалогов', 'awardResult.twoWayConversations'],
  ['Ответов в продолжении', 'awardResult.followupReplies'],
  [' из ', 'awardResult.ofSeparator'],
] as const satisfies readonly (readonly [string, AdminMessageKey])[];

/** Translate the catalogue and measurements while preserving the values recorded at unlock. */
export function localizeAchievementBadge<T extends {
  id: string; title: string; description: string; result: string | null;
}>(language: AdminLanguage, badge: T): T {
  if (language === 'ru' || !Object.hasOwn(EN_BADGES, badge.id)) return badge;
  const [title, description] = EN_BADGES[badge.id];
  let result = badge.result;
  if (result) {
    for (const [source, key] of LEGACY_AWARD_RESULT_TERMS) {
      result = result.replaceAll(source, translateAdmin(language, key));
    }
  }
  return { ...badge, title, description, result };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Encodes text as a safe single-quoted inline JavaScript literal. */
export function quoteJs(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('<', '\\u003c')}'`;
}

/** Resolves a stable message identifier in the selected locale. */
export function translateAdmin(language: AdminLanguage, key: AdminMessageKey): string {
  return ADMIN_MESSAGES[language][key];
}

/**
 * Template helpers: `h` for HTML text/attributes, `js` for a quoted
 * single-quoted JS literal, and `forms` for a Russian-style plural array.
 */
export function createAdminTranslator(language: AdminLanguage) {
  const t = (key: AdminMessageKey) => translateAdmin(language, key);
  return {
    t,
    h: (key: AdminMessageKey) => escapeHtml(t(key)),
    js: (key: AdminMessageKey) => quoteJs(t(key)),
    forms: (key: AdminMessageKey) => {
      const [one, few, many = few] = t(key).split('|');
      return `[${[one, few, many].map(quoteJs).join(', ')}]`;
    },
  };
}

/** Client-side constants and helpers injected into the dashboard script. */
export function adminClientI18n(language: AdminLanguage): string {
  const serverLabels = language === 'ru'
    ? {}
    : Object.fromEntries(Object.entries(LEGACY_BUCKET_LABELS).map(([key, label]) => [
      label, translateAdmin(language, key as keyof typeof LEGACY_BUCKET_LABELS),
    ]));
  const memberLabel = quoteJs(translateAdmin(language, 'people.member'));
  return `const LANGUAGE = ${quoteJs(language)};
    const LOCALE = ${quoteJs(language === 'ru' ? 'ru-RU' : 'en-US')};
    const SERVER_LABELS = ${JSON.stringify(serverLabels).replaceAll('<', '\\u003c')};
    function serverLabel(label) {
      if (typeof label !== 'string' || LANGUAGE === 'ru') return label;
      if (SERVER_LABELS[label]) return SERVER_LABELS[label];
      const numbered = /^Участник (\\d+)$/.exec(label);
      return numbered ? ${memberLabel} + ' ' + numbered[1] : label;
    }
    function fmt(template, values) {
      return template.replace(/\\{(\\w+)\\}/g, (_match, key) => String(values[key]));
    }
    function setLanguage(language) {
      if (language !== 'ru' && language !== 'en') return;
      document.cookie = '${ADMIN_LANGUAGE_COOKIE}=' + language + '; Path=/admin; Max-Age=31536000; SameSite=Lax';
      window.location.reload();
    }`;
}

function readCookie(header: string | null, name: string): string | null {
  for (const part of (header || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return null;
}

/**
 * Picks the dashboard language: an explicit choice stored in a cookie wins,
 * then the browser's Accept-Language. Without any hint we keep Russian.
 */
export function resolveAdminLanguage(req: Request): AdminLanguage {
  const stored = readCookie(req.headers.get('Cookie'), ADMIN_LANGUAGE_COOKIE);
  if (stored === 'ru' || stored === 'en') return stored;

  const header = req.headers.get('Accept-Language');
  if (!header?.trim()) return 'ru';
  const preferences = header
    .split(',')
    .map((entry, index) => {
      const [tag, ...params] = entry.trim().toLowerCase().split(';');
      const quality = params.find((param) => param.trim().startsWith('q='));
      const q = quality ? Number(quality.trim().slice(2)) : 1;
      return { primary: tag.split('-')[0], q: Number.isFinite(q) ? q : 0, index };
    })
    .filter((entry) => entry.primary && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { primary } of preferences) {
    if (RUSSIAN_LANGUAGE_TAGS.has(primary)) return 'ru';
    if (primary === 'en') return 'en';
  }
  return 'en';
}
