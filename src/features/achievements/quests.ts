/**
 * The weekly chat quest. Each Monday the whole chat gets one shared goal for the open week.
 * Completing it grows the chat's streak; a failed or skipped week burns the streak.
 * Rules import nothing from storage so they stay easy to test.
 */
import { plural } from './titles';

/** Chat-wide totals for one week (Monday to Sunday, UTC days). */
export interface QuestWeek {
  messages: number;
  words: number;
  voice_seconds: number;
  /** Distinct authors in the week. */
  authors: number;
  /** Distinct members who sent a voice message. */
  singers: number;
  /** Distinct authors per day, seven entries from Monday. Days to come are 0. */
  daily_authors: number[];
}

export interface QuestRule {
  id: string;
  emoji: string;
  /** Declined unit: «500 сообщений», «3 человека». */
  unit: [string, string, string];
  measure(week: QuestWeek): number;
  /** Target from previous weeks, oldest first. null skips the quest for this chat this week. */
  target(history: QuestWeek[]): number | null;
  /** {t} target with unit, {p} bare progress, {b} last week's value with unit. */
  copy: { intro: string; done: string; failed: string };
}

/** Days in which at least this many people wrote count for «Без выходных». */
export const DAILY_CREW = 3;
/** A quieter chat gets no quest: there is nobody to rally. */
export const MIN_QUEST_AUTHORS = 3;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const average = (values: number[]) => (values.length ? sum(values) / values.length : 0);

/** Round up to a number people remember: 137 → 150, 1234 → 1500, 37 → 40. */
export function roundTarget(value: number): number {
  const digits = Math.max(1, Math.floor(Math.log10(Math.max(1, value))) + 1);
  const step = digits <= 1 ? 1 : 5 * 10 ** (digits - 2);
  return Math.ceil(value / step) * step;
}

/** Weeks the chat actually lived through. Weeks before it joined would drag the target to zero. */
const lived = (history: QuestWeek[]) => history.filter(week => week.authors > 0);

/** Beat the recent average by a margin, never below a floor. */
const growth = (measure: (week: QuestWeek) => number, factor: number, floor: number) =>
  (history: QuestWeek[]) => Math.max(floor, roundTarget(average(lived(history).map(measure)) * factor));

/** Beat the best recent week by one person, but never ask for more people than the chat has. */
const crowd = (measure: (week: QuestWeek) => number, floor: number) => (history: QuestWeek[]) => {
  const weeks = lived(history);
  const people = Math.max(0, ...weeks.map(week => week.authors));
  const target = Math.min(people, Math.max(floor, Math.max(0, ...weeks.map(measure)) + 1));
  return target >= floor ? target : null;
};

const messages = (week: QuestWeek) => week.messages;
const words = (week: QuestWeek) => week.words;
const minutes = (week: QuestWeek) => Math.floor(week.voice_seconds / 60);
const singers = (week: QuestWeek) => week.singers;
const busiest = (week: QuestWeek) => Math.max(0, ...week.daily_authors);
const crewedDays = (week: QuestWeek) => week.daily_authors.filter(count => count >= DAILY_CREW).length;

const MESSAGE_UNIT: [string, string, string] = ['сообщение', 'сообщения', 'сообщений'];
const WORD_UNIT: [string, string, string] = ['слово', 'слова', 'слов'];
const MINUTE_UNIT: [string, string, string] = ['минута голосовых', 'минуты голосовых', 'минут голосовых'];
const PEOPLE_UNIT: [string, string, string] = ['человек', 'человека', 'человек'];
const DAY_UNIT: [string, string, string] = ['день', 'дня', 'дней'];

/*
 * Copy is chat-wide: it roasts the whole chat, never one person, and names nobody.
 * The tone is deliberately harsh. Keep it that way.
 */
export const QUESTS: QuestRule[] = [
  {
    id: 'messages', emoji: '💬',
    unit: MESSAGE_UNIT, measure: messages, target: growth(messages, 1.25, 100),
    copy: {
      intro: 'Наболтать {t} за неделю. На прошлой вышло {b}, так что придётся напрячь пальцы.',
      done: 'Чат наболтал {t}. Работодатели рыдают, квест закрыт.',
      failed: 'Наскребли {p} из {t}. Даже на пустой трёп сил не хватило.',
    },
  },
  {
    id: 'words', emoji: '✍️',
    unit: WORD_UNIT, measure: words, target: growth(words, 1.25, 1000),
    copy: {
      intro: 'Написать {t} за неделю (на прошлой было {b}). Стикеры и «ок» не считаются, придётся складывать буквы в слова.',
      done: '{t} набрано. Толстой нервно курит в сторонке.',
      failed: 'Вышло {p} из {t}. Словарный запас, видимо, в отпуске.',
    },
  },
  {
    id: 'voice-minutes', emoji: '🎙',
    unit: MINUTE_UNIT, measure: minutes, target: growth(minutes, 1.5, 20),
    copy: {
      intro: 'Наговорить {t} за неделю. Наконец-то легальный повод не печатать.',
      done: '{t} в эфире. Слушать это целиком никто не будет, но квест засчитан.',
      failed: 'Наговорили {p} из {t}. Микрофон в этом чате только для «алло, мам».',
    },
  },
  {
    id: 'singers', emoji: '🎤',
    unit: PEOPLE_UNIT, measure: singers, target: crowd(singers, 3),
    copy: {
      intro: 'За неделю голосовые должны прислать {t}. Стеснительные, это про вас.',
      done: 'Голос подали {t}. Даже самые зажатые сломались.',
      failed: 'Голос подали только {p}, а нужно было {t}. Остальные, видимо, немые.',
    },
  },
  {
    id: 'busy-day', emoji: '👥',
    unit: PEOPLE_UNIT, measure: busiest, target: crowd(busiest, 4),
    copy: {
      intro: 'Собрать {t} в один день. Хоть раз за неделю — всем сразу, как на встрече выпускников.',
      done: 'В один день собрались {t}. Кто-то женится или просто зарплата пришла?',
      failed: 'Больше {p} в один день так и не собралось, а нужно было {t}. Чат-призрак.',
    },
  },
  {
    id: 'seven-days', emoji: '📅',
    unit: DAY_UNIT, measure: crewedDays,
    target: history => (crewedDays(history[history.length - 1] ?? emptyWeek()) >= 3 ? 7 : null),
    copy: {
      intro: 'Все семь дней подряд, и каждый день пишут хотя бы трое. Выходные — не оправдание.',
      done: 'Семь дней без единого пропуска. Похоже, на работе совсем нечего делать.',
      failed: 'Дней, когда писали хотя бы трое: {p} из 7. Выходные снова победили.',
    },
  },
];

export function emptyWeek(): QuestWeek {
  return { messages: 0, words: 0, voice_seconds: 0, authors: 0, singers: 0, daily_authors: Array(7).fill(0) };
}

/** A stable pseudo-random number for a chat and week, so a repeated run picks the same quest. */
function seed(chat: number, week: string): number {
  let hash = 2166136261;
  for (const char of chat + ':' + week) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

export interface QuestPick { quest_id: string; target: number; baseline: number }

/**
 * Pick this week's quest from the chat's last weeks, oldest first. The previous quest is not repeated.
 * Returns null when the chat was too quiet last week to bother.
 */
export function pickQuest(chat: number, week: string, history: QuestWeek[], previous?: string): QuestPick | null {
  const last = history[history.length - 1];
  if (!last || last.authors < MIN_QUEST_AUTHORS) return null;
  const options = QUESTS.flatMap(rule => {
    if (rule.id === previous) return [];
    const target = rule.target(history);
    if (target === null || target <= 0) return [];
    return [{ quest_id: rule.id, target, baseline: rule.measure(last) }];
  });
  return options.length ? options[seed(chat, week) % options.length] : null;
}

export const questRule = (id: string) => QUESTS.find(rule => rule.id === id);

/** «▓▓▓▓░░░░░░ 23 / 60». */
export function progressBar(progress: number, target: number, cells = 10): string {
  const filled = Math.min(cells, Math.floor((Math.min(progress, target) / Math.max(1, target)) * cells));
  return '▓'.repeat(filled) + '░'.repeat(cells - filled) + ' ' + Math.min(progress, target) + ' / ' + target;
}

function fill(template: string, rule: QuestRule, target: number, progress: number, baseline: number) {
  return template.replace('{t}', plural(target, rule.unit)).replace('{p}', String(progress))
    .replace('{b}', plural(baseline, rule.unit));
}

export interface QuestState {
  quest_id: string; week: string; target: number; baseline: number; progress: number;
  state: 'active' | 'done' | 'failed'; streak: number;
  /** The streak brought into the week; a failure burns it. */
  carried: number;
}

const dateLabel = (day: string) => day.slice(8, 10) + '.' + day.slice(5, 7);

function shiftLabel(week: string, days: number) {
  return dateLabel(new Date(Date.parse(week + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10));
}

/** «Квестов подряд: 4 🔥» */
export function streakLine(streak: number): string {
  return streak > 0 ? '🔥 Квестов подряд: ' + streak : '🔥 Серия: 0. Самое время начать.';
}

/** Last week's outcome, shown on top of the new quest. */
export function previousLine(previous: QuestState | null): string {
  if (!previous) return '';
  const rule = questRule(previous.quest_id);
  if (!rule) return '';
  if (previous.state === 'done') return '✅ Прошлый квест выполнен. Серия растёт.';
  const burned = previous.carried > 0 ? ' Серия в ' + plural(previous.carried, ['квест', 'квеста', 'квестов']) + ' сгорела.' : '';
  return '❌ Прошлый квест провален: ' + fill(rule.copy.failed, rule, previous.target, previous.progress, previous.baseline)
    + burned;
}

/**
 * The quest message. It is edited in place as progress grows, and again when the quest closes.
 */
export function questText(quest: QuestState, previous: QuestState | null): string {
  const carried = quest.carried;
  const rule = questRule(quest.quest_id)!;
  const head = '🎯 Квест недели · ' + dateLabel(quest.week) + '–' + shiftLabel(quest.week, 6);
  const before = previousLine(previous);
  const lines = [head, ...(before ? ['', before] : []), '', rule.emoji + ' '
    + fill(rule.copy.intro, rule, quest.target, quest.progress, quest.baseline), progressBar(quest.progress, quest.target)];
  if (quest.state === 'done') {
    lines.push('', '✅ Выполнено! ' + fill(rule.copy.done, rule, quest.target, quest.progress, quest.baseline),
      streakLine(quest.streak));
  } else if (quest.state === 'failed') {
    lines.push('', '❌ Провалено. ' + fill(rule.copy.failed, rule, quest.target, quest.progress, quest.baseline),
      carried > 0 ? 'Серия в ' + plural(carried, ['квест', 'квеста', 'квестов']) + ' сгорела.' : 'Серии не было, терять нечего.');
  } else {
    lines.push(streakLine(carried), '', 'Счётчик обновляется сам. Срок — до конца воскресенья (UTC).');
  }
  return lines.join('\n');
}

/** The short reply the moment a quest is done. */
export function doneReply(quest: QuestState): string {
  const rule = questRule(quest.quest_id)!;
  return '✅ Квест недели выполнен: ' + fill(rule.copy.done, rule, quest.target, quest.progress, quest.baseline)
    + '\n' + streakLine(quest.streak);
}
