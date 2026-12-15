/**
 * Personal Wrapped titles. Each rule compares the member with the rest of the chat;
 * the strongest difference wins and the next one becomes the runner-up.
 * Copy lives in the page; this module only picks ids and the number that explains them.
 */

type Bucket = 'night' | 'morning' | 'noon' | 'evening';

export type WrappedTitleId =
  | 'night' | 'evening' | 'morning' | 'office'
  | 'flooder' | 'veteran' | 'marathon' | 'prodigal' | 'burst' | 'shadow'
  | 'writer' | 'laconic' | 'podcaster' | 'circles' | 'postman'
  | 'shoemaker' | 'intellectual' | 'recidivist' | 'lawful'
  | 'soul';

export interface WrappedTitle {
  id: WrappedTitleId;
  /** The figure the copy quotes: a share (0–1), a ratio, a count of days or episodes. */
  value: number;
}

export interface TitleFacts {
  messages: number;
  rank: number;
  members: number;
  share: number;
  words: number;
  wordsPerMessage: number;
  chatWordsPerMessage: number;
  buckets: Record<Bucket, number>;
  chatBuckets: Record<Bucket, number>;
  weekdayNoonShare: number;
  /** The rest of the chat's weekday-noon share, the baseline for the office title. */
  chatWeekdayNoonShare: number;
  activeDays: number;
  days: number;
  streak: number;
  gap: number;
  loudShare: number;
  voiceShare: number;
  circleShare: number;
  forwardShare: number;
  profanity: { own: number; rate: number; chatRate: number } | null;
  criminal: { own: number; chat: number } | null;
}

interface Candidate extends WrappedTitle {
  score: number;
}

const ratio = (own: number, chat: number) => (chat > 0 ? own / chat : own > 0 ? 3 : 0);

/** Every rule that the member qualifies for, strongest first. */
export function rankWrappedTitles(f: TitleFacts): Candidate[] {
  const out: Candidate[] = [];
  const add = (id: WrappedTitleId, ok: boolean, score: number, value: number) => {
    if (ok && Number.isFinite(score)) out.push({ id, score, value });
  };
  const timeRatio = (bucket: Bucket) => ratio(f.buckets[bucket], f.chatBuckets[bucket]);
  const enough = f.messages >= 30;

  add('night', enough && f.buckets.night >= 0.3 && timeRatio('night') >= 1.4, timeRatio('night'), f.buckets.night);
  add('evening', enough && f.buckets.evening >= 0.45 && timeRatio('evening') >= 1.2,
    timeRatio('evening') * 0.9, f.buckets.evening);
  add('morning', enough && f.buckets.morning >= 0.35 && timeRatio('morning') >= 1.4,
    timeRatio('morning'), f.buckets.morning);
  add('office', enough && f.weekdayNoonShare >= 0.45 && f.weekdayNoonShare >= f.chatWeekdayNoonShare * 1.3,
    ratio(f.weekdayNoonShare, f.chatWeekdayNoonShare), f.weekdayNoonShare);

  add('flooder', f.members >= 4 && f.rank <= 3 && f.share >= 0.1, 2.6 - f.rank * 0.2, f.share);
  const presence = f.days ? f.activeDays / f.days : 0;
  add('veteran', f.days >= 30 && presence >= 0.8, 1.4 + presence, presence);
  add('marathon', f.streak >= 30, f.streak / 20, f.streak);
  add('prodigal', f.gap >= 30, f.gap / 25, f.gap);
  add('burst', f.messages >= 50 && f.loudShare >= 0.1, f.loudShare * 12, f.loudShare);
  add('shadow', f.members >= 5 && f.share < 0.01, 1.1, f.share);

  const style = ratio(f.wordsPerMessage, f.chatWordsPerMessage);
  add('writer', f.messages >= 50 && style >= 1.5, style, f.wordsPerMessage);
  add('laconic', f.messages >= 50 && style > 0 && style <= 0.6, 1 / style, f.wordsPerMessage);
  add('podcaster', f.voiceShare >= 0.25 && f.members >= 3, f.voiceShare * 6, f.voiceShare);
  add('circles', f.circleShare >= 0.25 && f.members >= 3, f.circleShare * 6, f.circleShare);
  add('postman', f.messages >= 30 && f.forwardShare >= 0.15, f.forwardShare * 8, f.forwardShare);

  if (f.profanity) {
    const swear = ratio(f.profanity.rate, f.profanity.chatRate);
    add('shoemaker', f.profanity.own >= 20 && swear >= 2, swear, swear);
    add('intellectual', f.profanity.own === 0 && f.words >= 1000 && f.profanity.chatRate > 0, 1.6, f.words);
  }
  if (f.criminal) {
    add('recidivist', f.criminal.own >= 3, 1.5 + f.criminal.own / 10, f.criminal.own);
    add('lawful', f.criminal.own === 0 && f.criminal.chat >= 10 && f.messages >= 200, 1.3, f.criminal.chat);
  }

  return out.sort((a, b) => b.score - a.score);
}

/** The title and runner-up; «Душа компании» when nothing stands out. */
export function pickWrappedTitles(facts: TitleFacts): WrappedTitle[] {
  const ranked = rankWrappedTitles(facts).map(({ id, value }) => ({ id, value }));
  return ranked.length ? ranked.slice(0, 2) : [{ id: 'soul', value: facts.share }];
}
