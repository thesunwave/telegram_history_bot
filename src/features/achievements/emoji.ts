/** One emoji per badge for compact one-line announcements in a group. */
const BADGE_EMOJI: Record<string, string> = {
  'comeback': '🧟',
  'rush-hour': '⚡',
  'relay-cup': '🏆',
  'round-table': '🪑',
  'podcast': '🎙',
  'seven-days': '📅',
  'choir': '🎶',
  'tomorrow': '🔁',
  'regular': '☕',
  'calendar': '🗓',
  'columnist': '✍️',
  'night-shift': '🌙',
  'three-shifts': '🕒',
  'radio-diary': '📻',
  'film': '🎬',
  'dual-air': '📡',
  'newsstand': '📰',
  'ping-pong': '🏓',
  'spark': '✨',
  'connector': '🔗',
  'to-be-continued': '⏳',
  'dutch-rudder': '⚓',
};

export function badgeEmoji(id: string): string {
  return BADGE_EMOJI[id] ?? '🏅';
}
