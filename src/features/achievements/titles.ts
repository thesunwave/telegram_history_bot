/**
 * Weekly rotating titles. Each closed week, every title goes to the single leader of its metric.
 * A title is held until someone beats its holder; a holder tied for the lead keeps it.
 */

/** One member's totals for a closed week, plus the week before it for «Пропал без вести». */
export interface WeekStat {
  user_id: number;
  messages: number;
  words: number;
  voice_seconds: number;
  profanity: number;
  criminal: number;
  nights: number;
  night_messages: number;
  previous: number;
  last_ts: number | null;
}

export interface TitleRule {
  id: string;
  title: string;
  emoji: string;
  /** Spicy titles name people for swearing or the criminal code. Admins can turn them off. */
  spicy: boolean;
  /** Higher wins. null means the member does not qualify this week. */
  score(stat: WeekStat): number | null;
  /** The number shown in the ceremony, for example minutes rather than seconds. */
  value(stat: WeekStat): number;
  unit: [string, string, string];
  /** Breaks a tie without a defending holder. Negative puts `a` first. */
  tieBreak?(a: WeekStat, b: WeekStat): number;
  copy: { fresh: string; take: string; keep: string; veteran: string };
}

const at = (min: number, value: number) => (value >= min ? value : null);

/*
 * Copy placeholders: {n} new holder, {o} previous holder, {v} value with unit, {k} streak phrase.
 * Verbs stay in the present tense so they read the same for anyone. Names are never declined:
 * {o} appears only in the nominative or as an address, because usernames cannot be inflected safely.
 */
export const TITLES: TitleRule[] = [
  {
    id: 'shoemaker', title: 'Сапожник', emoji: '🥾', spicy: true,
    score: s => at(5, s.profanity), value: s => s.profanity,
    unit: ['матерное слово', 'матерных слова', 'матерных слов'],
    copy: {
      fresh: '{n} — Сапожник недели: {v}. Уши чата в реанимации.',
      take: '{n} вырывает титул Сапожника: {v}. {o}, это что, воспитание проснулось?',
      keep: '{n} {k} Сапожник: {v}. Мама бы расстроилась.',
      veteran: '{n} {k} Сапожник: {v}. Это уже не лексикон, это диагноз. Мама плачет.',
    },
  },
  {
    id: 'dangerous', title: 'Особо опасный', emoji: '🚨', spicy: true,
    score: s => at(1, s.criminal), value: s => s.criminal,
    unit: ['эпизод по УК', 'эпизода по УК', 'эпизодов по УК'],
    copy: {
      fresh: '{n} — Особо опасный: {v} за неделю. Одного адвоката тут уже не хватит.',
      take: '{n} перехватывает звание Особо опасного: {v}. {o}, ни одного эпизода? Подозрительно.',
      keep: '{n} {k} Особо опасный: {v}. Рецидив, отягчающее обстоятельство.',
      veteran: '{n} {k} Особо опасный: {v}. Следователь уже здоровается по имени.',
    },
  },
  {
    id: 'flooder', title: 'Флудер', emoji: '🌊', spicy: false,
    score: s => at(50, s.messages), value: s => s.messages,
    unit: ['сообщение', 'сообщения', 'сообщений'],
    copy: {
      fresh: '{n} — Флудер недели: {v}. Работа, видимо, подождёт.',
      take: '{n} перекрикивает всех: {v}, и титул Флудера переезжает. {o}, вас переболтали.',
      keep: '{n} {k} Флудер: {v}. Отберите у человека телефон.',
      veteran: '{n} {k} Флудер: {v}. Это уже не чат, это личный блог с соседями.',
    },
  },
  {
    id: 'podcaster', title: 'Подкастер-террорист', emoji: '🎙', spicy: false,
    score: s => at(300, s.voice_seconds), value: s => Math.round(s.voice_seconds / 60),
    unit: ['минута голосовых', 'минуты голосовых', 'минут голосовых'],
    copy: {
      fresh: '{n} — Подкастер-террорист: {v}. Текстом, видимо, религия не позволяет.',
      take: '{n} отбирает микрофон вместе с титулом: {v}. {o}, вас перебили. Чат молится о расшифровке.',
      keep: '{n} {k} Подкастер-террорист: {v}. Пора заводить RSS и продавать рекламу.',
      veteran: '{n} {k} Подкастер-террорист: {v}. Слушать это целиком — уже подвиг.',
    },
  },
  {
    id: 'ghost', title: 'Призрак', emoji: '👻', spicy: false,
    score: s => (s.messages >= 1 && s.messages <= 3 ? -s.messages : null), value: s => s.messages,
    unit: ['сообщение', 'сообщения', 'сообщений'],
    // The one who vanished first after showing up wins a tie.
    tieBreak: (a, b) => (a.last_ts ?? 0) - (b.last_ts ?? 0),
    copy: {
      fresh: '{n} — Призрак недели: {v} и тишина. Мы видели вас в «онлайн».',
      take: '{n} уходит в астрал: всего {v} за неделю. {o}, место призрака занято.',
      keep: '{n} {k} Призрак: {v}. Вы точно ещё здесь?',
      veteran: '{n} {k} Призрак: {v}. Кто-нибудь, проверьте, дышит ли.',
    },
  },
  {
    id: 'missing', title: 'Пропал без вести', emoji: '🕯', spicy: false,
    score: s => (s.messages === 0 ? at(20, s.previous) : null), value: s => s.previous,
    unit: ['сообщение', 'сообщения', 'сообщений'],
    copy: {
      fresh: '{n} пропадает без вести: неделей раньше {v}, теперь ни одного. Ориентировка разослана.',
      take: '{n} пропадает без вести: неделей раньше {v}, теперь тишина. {o} снова на связи, ищем следующего.',
      keep: '{n} {k} пропадает без вести. Ориентировка висит.',
      veteran: '{n} {k} пропадает без вести. Пора объявлять федеральный розыск.',
    },
  },
  {
    id: 'insomnia', title: 'Бессонница', emoji: '🌙', spicy: false,
    score: s => at(3, s.nights), value: s => s.nights,
    unit: ['ночь', 'ночи', 'ночей'],
    copy: {
      fresh: '{n} получает Бессонницу: в чате {v} из семи. Мелатонин сам себя не выпьет.',
      take: '{n} забирает Бессонницу: {v} в чате. {o} теперь спит по ночам, завидуем.',
      keep: '{n} {k} с Бессонницей: {v}. Сон для слабых, видимо.',
      veteran: '{n} {k} с Бессонницей: {v}. Глаза уже светятся в темноте.',
    },
  },
  {
    id: 'night-owl', title: 'Полуночник', emoji: '🦉', spicy: false,
    score: s => at(15, s.night_messages), value: s => s.night_messages,
    unit: ['ночное сообщение', 'ночных сообщения', 'ночных сообщений'],
    copy: {
      fresh: '{n} — Полуночник: {v}. Утром, конечно, «рано лёг».',
      take: '{n} забирает титул Полуночника: {v}. {o}, ночная смена сменилась.',
      keep: '{n} {k} Полуночник: {v}. Будильник давно сдался.',
      veteran: '{n} {k} Полуночник: {v}. Солнце этот человек видит только на фото.',
    },
  },
  {
    id: 'columnist', title: 'Колумнист недели', emoji: '✍️', spicy: false,
    score: s => (s.messages >= 10 && s.words >= 300 ? s.words / s.messages : null),
    value: s => Math.round(s.words / Math.max(1, s.messages)),
    unit: ['слово на сообщение', 'слова на сообщение', 'слов на сообщение'],
    copy: {
      fresh: '{n} — Колумнист недели: в среднем {v}. Никто не просил, но лонгрид вышел.',
      take: '{n} отнимает колонку: в среднем {v}. {o}, редакция нашла автора поплодовитее.',
      keep: '{n} {k} Колумнист: в среднем {v}. Гонорар — один лайк.',
      veteran: '{n} {k} Колумнист: в среднем {v}. Пора издавать сборник и раздавать в метро.',
    },
  },
];

/** Fewer active people than this make the weekly ranking meaningless. */
export const MIN_AUTHORS = 3;

export interface Holder { title_id: string; user_id: number; value: number }

/** Pick a single holder or nobody. A defending holder tied for the lead keeps the title. */
export function pickHolder(rule: TitleRule, stats: WeekStat[], defender?: number): Holder | null {
  const scored = stats.flatMap(stat => {
    const score = rule.score(stat);
    return score === null ? [] : [{ stat, score }];
  });
  if (!scored.length) return null;
  const best = Math.max(...scored.map(entry => entry.score));
  const top = scored.filter(entry => entry.score === best).map(entry => entry.stat);
  const holder = (stat: WeekStat): Holder => ({ title_id: rule.id, user_id: stat.user_id, value: rule.value(stat) });
  if (top.length === 1) return holder(top[0]);
  const defending = top.find(stat => stat.user_id === defender);
  if (defending) return holder(defending);
  if (!rule.tieBreak) return null;
  const [first, second] = [...top].sort(rule.tieBreak);
  return rule.tieBreak(first, second) < 0 ? holder(first) : null;
}

/** Holders for one week. Previous holders decide ties in their favour. */
export function pickHolders(stats: WeekStat[], previous: Map<string, number>, spicy: boolean): Holder[] {
  if (stats.filter(stat => stat.messages > 0).length < MIN_AUTHORS) return [];
  return TITLES.filter(rule => spicy || !rule.spicy)
    .flatMap(rule => pickHolder(rule, stats, previous.get(rule.id)) ?? []);
}

export function plural(count: number, [one, few, many]: [string, string, string]): string {
  const tens = count % 100;
  const units = count % 10;
  const form = tens >= 11 && tens <= 14 ? many : units === 1 ? one : units >= 2 && units <= 4 ? few : many;
  return count + ' ' + form;
}

const ORDINAL = ['', '', 'вторую', 'третью', 'четвёртую', 'пятую', 'шестую', 'седьмую', 'восьмую', 'девятую', 'десятую'];

const NOMINATIVE = ['', '', 'вторая', 'третья', 'четвёртая', 'пятая', 'шестая', 'седьмая', 'восьмая', 'девятая', 'десятая'];

/** «третью неделю подряд». */
export function streakPhrase(streak: number): string {
  return (ORDINAL[streak] || streak + '-ю') + ' неделю подряд';
}

/** Short status for a profile: «Сапожник · третья неделя подряд». */
export function streakLabel(streak: number): string {
  if (streak <= 1) return 'с этой недели';
  return (NOMINATIVE[streak] || streak + '-я') + ' неделя подряд';
}
