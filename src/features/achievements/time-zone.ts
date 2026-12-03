// Achievement statistics are aggregated by UTC day, UTC hour and fixed UTC time slots.
// A group time zone relabels those exact facts: an hour converts losslessly when the
// offset is a whole number of hours, and a group "day" is the UTC day as seen locally
// (for Moscow, 03:00–02:59). Only fixed-offset zones are offered, so no DST shifts apply.

export interface GroupZone { id: string; key: string; label: string; offset: number }

export const DEFAULT_TIME_ZONE = 'Europe/Moscow';

export const TIME_ZONES: readonly GroupZone[] = [
  { id: 'Europe/Kaliningrad', key: 'kgd', label: 'Калининград', offset: 2 },
  { id: 'Europe/Moscow', key: 'msk', label: 'Москва', offset: 3 },
  { id: 'Europe/Samara', key: 'sam', label: 'Самара', offset: 4 },
  { id: 'Asia/Yekaterinburg', key: 'ekb', label: 'Екатеринбург', offset: 5 },
  { id: 'Asia/Omsk', key: 'oms', label: 'Омск', offset: 6 },
  { id: 'Asia/Novosibirsk', key: 'nsk', label: 'Новосибирск', offset: 7 },
  { id: 'Asia/Irkutsk', key: 'irk', label: 'Иркутск', offset: 8 },
  { id: 'Asia/Yakutsk', key: 'yak', label: 'Якутск', offset: 9 },
  { id: 'Asia/Vladivostok', key: 'vvo', label: 'Владивосток', offset: 10 },
  { id: 'Asia/Magadan', key: 'mag', label: 'Магадан', offset: 11 },
  { id: 'Asia/Kamchatka', key: 'kam', label: 'Камчатка', offset: 12 },
  { id: 'UTC', key: 'utc', label: 'UTC', offset: 0 },
];

type Language = 'ru' | 'en';

/** Resolve a stored zone. Unknown or missing values fall back to the default. */
export function groupZone(id?: string | null): GroupZone {
  return TIME_ZONES.find(zone => zone.id === id) ?? TIME_ZONES.find(zone => zone.id === DEFAULT_TIME_ZONE)!;
}

export function zoneByKey(key?: string): GroupZone | undefined {
  return TIME_ZONES.find(zone => zone.key === key);
}

/** Short label: МСК, МСК+2, МСК−1 or UTC. */
export function zoneLabel(id?: string | null, language: Language = 'ru'): string {
  const { offset } = groupZone(id);
  if (id === 'UTC') return 'UTC';
  const base = language === 'ru' ? 'МСК' : 'MSK';
  const delta = offset - 3;
  return delta === 0 ? base : base + (delta > 0 ? '+' : '−') + Math.abs(delta);
}

function pad(hour: number): string {
  return String(((hour % 24) + 24) % 24).padStart(2, '0');
}

/** Local clock hour of a UTC hour. */
export function localHour(utcHour: number, id?: string | null): number {
  return (((utcHour + groupZone(id).offset) % 24) + 24) % 24;
}

/** Local calendar date and hour of a UTC date and hour. */
export function localTime(utcDay: string, utcHour: number, id?: string | null): { day: string; hour: number } {
  const at = Date.parse(utcDay + 'T00:00:00Z') + (utcHour + groupZone(id).offset) * 3600000;
  const local = new Date(at);
  return { day: local.toISOString().slice(0, 10), hour: local.getUTCHours() };
}

/** Local "YYYY-MM-DD HH:MM" of a Unix timestamp in seconds. */
export function localStamp(seconds: number, id?: string | null): string {
  return new Date((seconds + groupZone(id).offset * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** Local clock time at which a group day (a UTC day) starts, for example 03:00. */
export function dayStart(id?: string | null): string {
  return pad(localHour(0, id)) + ':00';
}

/** Local range of UTC hours [from, to], both inclusive, as "08–14". */
function slot(from: number, to: number, id?: string | null): string {
  return pad(localHour(from, id)) + '–' + pad(localHour(to, id));
}

/** Sentence that explains the group day boundary. */
export function dayNote(id?: string | null, language: Language = 'ru'): string {
  return language === 'ru'
    ? 'Сутки начинаются в ' + dayStart(id) + ' ' + zoneLabel(id) + '.'
    : 'A day starts at ' + dayStart(id) + ' ' + zoneLabel(id, 'en') + '.';
}

/** Fill time placeholders of a badge description for the group zone. */
export function zonedText(text: string, id?: string | null, language: Language = 'ru'): string {
  // Time slots follow getTimeBucket in CountersDO: 05–11, 12–16, 17–21 and 22–04 UTC.
  const values: Record<string, string> = {
    zone: zoneLabel(id, language),
    dayStart: dayStart(id),
    night: pad(localHour(22, id)) + ':00–' + pad(localHour(4, id)) + ':59',
    morning: slot(5, 11, id),
    noon: slot(12, 16, id),
    evening: slot(17, 21, id),
    nightSlot: slot(22, 4, id),
  };
  return text.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}

/** Return the badge with its description written for the group zone. */
export function zonedBadge<T extends { description: string }>(badge: T, id?: string | null,
  language: Language = 'ru'): T {
  return { ...badge, description: zonedText(badge.description, id, language) };
}

/** Zone argument of weeklyRules: the stored id and a local peak-hour formatter. */
export function weeklyZone(id?: string | null) {
  const zone = groupZone(id).id;
  return {
    id: zone,
    clock: (day: string, hour: number) => {
      const local = localTime(day, hour, zone);
      return local.day + ' ' + String(local.hour).padStart(2, '0') + ':00 ' + zoneLabel(zone);
    },
  };
}
