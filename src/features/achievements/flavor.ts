/**
 * One human line per badge for announcements, cards, profiles and albums.
 * The stored award result stays as evidence; this line says what it means.
 */
const FLAVOR: Record<string, string> = {
  // Personal
  tomorrow: 'Два дня подряд в чате. Привычка формируется.',
  regular: 'Четыре недели без пропусков. Чат — это работа.',
  calendar: 'Отметился в каждый день недели.',
  columnist: 'Три дня по сто слов. Пишет простынями.',
  'night-shift': 'Три ночи в чате вместо сна.',
  'three-shifts': 'Утро, день, ночь — всегда на связи.',
  'radio-diary': 'Три дня голосовых. Текст — для слабых.',
  film: 'Три дня кружочков за неделю.',
  'dual-air': 'И голосом, и лицом. Дважды.',
  newsstand: 'Три канала, три даты. Личный дайджест.',
  // Conversation
  'ping-pong': 'Четыре реплики туда-обратно за сутки.',
  spark: 'Одно сообщение — три ответа.',
  connector: 'Трое подхватили ваши ответы.',
  'to-be-continued': 'Вернулся к разговору — и его подхватили.',
  // Group
  'rush-hour': 'Новый рекорд часа. Клавиатуры дымятся.',
  'relay-cup': 'Три разных лидера дня за неделю.',
  'round-table': 'Три дня говорили все, а не один.',
  podcast: 'Час голосовых за неделю. Это уже подкаст.',
  'seven-days': 'Ни одного пустого дня за неделю.',
  choir: 'Четыре голоса за неделю. Почти хор.',
};

/**
 * Only these results say something the human line does not: the peak hour and the old
 * record, or the real voice minutes. Every other result is a counter that restates the
 * threshold («Разных лидеров: 3» under «Три разных лидера дня за неделю»), so it stays out.
 */
const EVIDENCE = new Set(['rush-hour', 'podcast']);

export function badgeFlavor(id: string): string | undefined {
  return FLAVOR[id];
}

/** The human line, followed by the stored evidence only where it adds facts. */
export function awardLine(id: string, result: string): string {
  const flavor = FLAVOR[id];
  if (!flavor) return result;
  return EVIDENCE.has(id) && result.trim() ? flavor + '\n' + result : flavor;
}
