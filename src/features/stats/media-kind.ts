/**
 * Breakdown kinds for `stats_daily_media_kind`, one row per user/day/kind.
 * Every counted media message maps to exactly one kind, including voice and
 * video notes, so the sum of kind counts matches the media_count they account
 * for. Media counted before the breakdown rollout has no kind rows, so kind
 * sums can be lower than `media_count` on earlier days and on the rollout day.
 * Their dedicated `voice_count` / `video_note_count` counters stay for
 * durations and existing readers.
 */
export const MEDIA_KINDS = [
  'photo',
  'video',
  'animation',
  'sticker',
  'voice',
  'video_note',
  'document',
  'audio',
  'poll',
  'location',
  'contact',
  'other',
] as const;

export type MediaKind = (typeof MEDIA_KINDS)[number];

/**
 * Ordered Telegram content fields -> kind. The first present field wins, so a
 * message with several optional fields still contributes to one kind only.
 * `successful_payment` is a service message and is intentionally absent.
 */
const MEDIA_KIND_FIELDS: ReadonlyArray<readonly [string, MediaKind]> = [
  ['photo', 'photo'],
  ['video', 'video'],
  ['animation', 'animation'],
  ['sticker', 'sticker'],
  ['voice', 'voice'],
  ['video_note', 'video_note'],
  ['document', 'document'],
  ['audio', 'audio'],
  ['poll', 'poll'],
  ['location', 'location'],
  ['venue', 'location'],
  ['contact', 'contact'],
  ['dice', 'other'],
  ['game', 'other'],
  ['story', 'other'],
  ['invoice', 'other'],
  ['paid_media', 'other'],
];

export function isMediaKind(value: unknown): value is MediaKind {
  return typeof value === 'string' && (MEDIA_KINDS as readonly string[]).includes(value);
}

/** Single breakdown kind for a Telegram message, or null when it carries no media. */
export function mediaKindOf(msg: any): MediaKind | null {
  if (!msg || typeof msg !== 'object') return null;
  for (const [field, kind] of MEDIA_KIND_FIELDS) {
    if (msg[field] !== undefined && msg[field] !== null) return kind;
  }
  return null;
}
