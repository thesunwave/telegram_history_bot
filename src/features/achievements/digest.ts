import { badgeEmoji } from './emoji';
import type { D1Database } from '@cloudflare/workers-types';
import { DAY, TELEGRAM_LIMIT, type Env } from '../../core/env';
import type { Delivery } from './cards';
import { readRarity, rarityText } from './rarity';
import { PERSONAL_BADGES } from './rules';
import { groupZone, TIME_ZONES } from './time-zone';
import { CONVERSATION_BADGES } from './social-score';

/** The digest arrives at 20:00 on the group's own clock. */
export const DIGEST_HOUR_LOCAL = 20;
const SHORT_LEASE = 5 * 60;
/** digest_at of an award already claimed by a digest: never due, never a first finder. */
export const DIGESTED = 0;
const CHATS_PER_RUN = 3;
const NAMES_PER_BADGE = 10;
// Telegram rejects messages over 4096 characters. Keep room for the closing line.
const TEXT_BUDGET = TELEGRAM_LIMIT - 196;
// A digest that Telegram keeps rate limiting is dropped instead of arriving days late.
const RETRY_WINDOW = 2 * DAY;

/** UTC hour of the evening slot in a zone. Every offered zone is a whole number of hours. */
function digestHourUtc(offset: number): number {
  return (((DIGEST_HOUR_LOCAL - offset) % 24) + 24) % 24;
}

/** The first evening slot strictly after `now` on the group's clock. */
export function nextDigestAt(now: number, zone?: string | null): number {
  const today = Math.floor(now / DAY) * DAY + digestHourUtc(groupZone(zone).offset) * 3600;
  return now < today ? today : today + DAY;
}

// The same slot in SQL, from the award's group zone. Unknown zones fall back to the default,
// as groupZone does.
const ZONE_HOUR = `CASE (SELECT g.time_zone FROM achievement_groups g WHERE g.chat_id=achievement_awards.chat_id)
  ${TIME_ZONES.map(zone => `WHEN '${zone.id}' THEN ${digestHourUtc(zone.offset)}`).join(' ')}
  ELSE ${digestHourUtc(groupZone().offset)} END`;
/** SQL for the next slot. `now` is inlined as an integer literal, never caller text. */
export function nextDigestSql(now: number): string {
  const at = Math.floor(now);
  if (!Number.isSafeInteger(at)) throw new RangeError('invalid digest time');
  const slot = `(${Math.floor(at / DAY) * DAY}+(${ZONE_HOUR})*3600)`;
  return `CASE WHEN ${at}<${slot} THEN ${slot} ELSE ${slot}+${DAY} END`;
}

/**
 * Move queued personal cards to the evening digest unless the member is the chat's first finder.
 * The first finder is the earliest holder by day, then queue time, then user id, so exactly one
 * holder per badge and chat keeps the instant photo. A holder whose photo was already dispatched
 * or never queued always counts as earlier, so a late award with a smaller sort key can never win
 * a second first-finder photo. Rows routed by this same statement carry
 * digest_at and are skipped, because SQLite lets an UPDATE see its own earlier row changes.
 * A holder already listed in a sent digest keeps digest_at=0 (DIGESTED), so it never counts as
 * an earlier finder and cannot cancel the real first finder's pending photo retry.
 * The announcement claim repeats this check, so an award inserted after routing waits for the next run.
 */
export const LATER_HOLDER = `EXISTS (
  SELECT 1 FROM achievement_awards o WHERE o.chat_id=achievement_awards.chat_id
    AND o.badge_id=achievement_awards.badge_id AND o.user_id>0 AND o.user_id<>achievement_awards.user_id
    AND ((o.announce_at IS NULL AND o.digest_at IS NULL) OR (o.earned_day,COALESCE(o.live_at,0),o.user_id)
      < (achievement_awards.earned_day,COALESCE(achievement_awards.live_at,0),achievement_awards.user_id)))`;

/**
 * Move every queued card that is not the first finder's to the next evening digest.
 * Chats in `skip` announce every personal badge privately to its holder, so they keep their queue.
 * With `only`, just those chats are routed.
 */
export function routeToDigest(db: D1Database, now: number, chat?: number, skip: number[] = [], only?: number[]) {
  const chatFilter = chat === undefined ? '' : 'AND chat_id=?';
  const skipFilter = skip.length ? 'AND chat_id NOT IN (SELECT value FROM json_each(?))' : '';
  const onlyFilter = only ? 'AND chat_id IN (SELECT value FROM json_each(?))' : '';
  return db.prepare(`UPDATE achievement_awards SET announce_at=NULL,digest_at=${nextDigestSql(now)}
    WHERE user_id>0 AND announce_at IS NOT NULL ${chatFilter} ${skipFilter} ${onlyFilter} AND ${LATER_HOLDER}`)
    .bind(...(chat === undefined ? [] : [chat]), ...(skip.length ? [JSON.stringify(skip)] : []),
      ...(only ? [JSON.stringify(only)] : [])).run();
}

interface DueChat { chat_id: number; cards_revision: number; generation: string }
interface Entry { user_id: number; badge_id: string }
interface Entity { type: 'text_link'; offset: number; length: number; url: string }

const groupGuard = `EXISTS (SELECT 1 FROM achievement_groups g
  WHERE g.chat_id=achievement_awards.chat_id AND g.enabled=1 AND g.award_cards=1 AND g.cards_revision=? AND g.generation=?)`;

/** Send at most one digest per due chat. Each claimed award is cleared before dispatch and never replayed. */
export async function sendBadgeDigests(env: Env, now: number) {
  const { results } = await env.DB.prepare(`SELECT DISTINCT a.chat_id,g.cards_revision,g.generation
    FROM achievement_awards a JOIN achievement_groups g USING(chat_id)
    WHERE a.digest_at>${DIGESTED} AND a.digest_at<=? AND g.enabled=1 AND g.award_cards=1 ORDER BY a.chat_id LIMIT ?`)
    .bind(now, CHATS_PER_RUN).all<DueChat>();
  for (const chat of results) {
    try {
      await sendChatDigest(env, chat, now);
    } catch {
      console.warn('Badge digest deferred');
    }
  }
}

async function sendChatDigest(env: Env, { chat_id: chat, cards_revision, generation }: DueChat, now: number) {
  const revision = [cards_revision, generation];
  const claimed = await env.DB.prepare(`UPDATE achievement_awards SET digest_at=${DIGESTED}
    WHERE chat_id=? AND digest_at>${DIGESTED} AND digest_at<=? AND ${groupGuard} RETURNING user_id,badge_id`)
    .bind(chat, now, ...revision).all<Entry>();
  if (!claimed.results.length) return;
  const requeue = async (delay: number) => {
    const ids = JSON.stringify(claimed.results.map(entry => [entry.user_id, entry.badge_id]));
    const next = now + Math.max(SHORT_LEASE, Math.ceil(delay));
    // Never schedule a retry past the window, measured from when the award was queued.
    await env.DB.prepare(`UPDATE achievement_awards SET digest_at=?
      WHERE chat_id=? AND digest_at=${DIGESTED} AND ?<COALESCE(live_at,0)+${RETRY_WINDOW} AND ${groupGuard}
        AND EXISTS (SELECT 1 FROM json_each(?) WHERE json_extract(value,'$[0]')=user_id
          AND json_extract(value,'$[1]')=badge_id)`)
      .bind(next, chat, next, ...revision, ids).run();
  };
  let message: { text: string; entities: Entity[] };
  try {
    const [names, rarity] = await Promise.all([readNames(env.DB, chat, claimed.results), readRarity(env.DB, chat)]);
    message = digestMessage(claimed.results, names, rarity);
  } catch {
    // No Telegram request has started, so the digest can be prepared again.
    await requeue(SHORT_LEASE);
    return;
  }
  // Cards can be turned off while the digest is prepared. The claim already hid it from that cleanup.
  const live = await env.DB.prepare(`SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1
    AND award_cards=1 AND cards_revision=? AND generation=?`).bind(chat, ...revision).first();
  if (!live) return;
  const delivery = await sendDigestMessage(env, chat, message.text, message.entities);
  if (delivery.status === 'retry') await requeue(delivery.retryAfter);
  if (delivery.status !== 'sent') console.warn({ event: 'badge_digest', status: delivery.status });
}

async function readNames(db: D1Database, chat: number, entries: Entry[]) {
  const ids = JSON.stringify([...new Set(entries.map(entry => entry.user_id))]);
  const { results } = await db.prepare(`SELECT user_id,COALESCE(NULLIF(username,''),'Участник') AS name
    FROM stats_chat_user_profile WHERE chat_id=? AND user_id IN (SELECT value FROM json_each(?))`)
    .bind(chat, ids).all<{ user_id: number; name: string }>();
  return new Map(results.map(row => [row.user_id, row.name]));
}

/**
 * One line per badge in catalog order: «🔁 «До завтра» — Маша, Петя · есть у 5 из 15», with each badge's own emoji.
 * Each name links to its member, so the digest pings people without a reply chain.
 */
export function digestMessage(entries: Entry[], names: Map<number, string>, rarity: Parameters<typeof rarityText>[0]) {
  const entities: Entity[] = [];
  let text = 'Бейджи за день';
  let omitted = 0;
  for (const badge of [...PERSONAL_BADGES, ...CONVERSATION_BADGES]) {
    const holders = entries.filter(entry => entry.badge_id === badge.id).map(entry => entry.user_id);
    const heading = '\n\n' + badgeEmoji(badge.id) + ' «' + badge.title + '» — ';
    if (!holders.length) continue;
    if (text.length + heading.length + 64 > TEXT_BUDGET) {
      omitted += holders.length;
      continue;
    }
    text += heading;
    let shown = 0;
    for (const user of holders.slice(0, NAMES_PER_BADGE)) {
      const name = Array.from(names.get(user) ?? 'Участник').slice(0, 64).join('');
      if (shown && text.length + name.length + 2 > TEXT_BUDGET) break;
      if (shown) text += ', ';
      entities.push({ type: 'text_link', offset: text.length, length: name.length, url: 'tg://user?id=' + user });
      text += name;
      shown++;
    }
    if (holders.length > shown) text += ' и ещё ' + (holders.length - shown);
    const rare = rarityText(rarity, badge.id);
    if (rare) text += '\n' + rare;
  }
  if (omitted) text += '\n\nИ ещё наград: ' + omitted + '. Все бейджи видны в /profile.';
  return { text, entities };
}

async function sendDigestMessage(env: Env, chat: number, text: string, entities: Entity[]): Promise<Delivery> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, entities, link_preview_options: { is_disabled: true },
        disable_notification: true }),
    });
    const data = await response.json() as {
      ok?: boolean; error_code?: number; result?: { message_id?: number }; parameters?: { retry_after?: number };
    };
    const id = data?.result?.message_id;
    if (response.ok && data?.ok === true && typeof id === 'number' && id > 0) return { status: 'sent', messageId: id };
    if (data?.ok === false && data.error_code === 429) {
      return { status: 'retry', retryAfter: Math.max(1, Number(data.parameters?.retry_after) || 60) };
    }
    if (data?.ok === false && data.error_code && data.error_code >= 400 && data.error_code < 500) {
      return { status: 'rejected' };
    }
    return { status: 'unknown' };
  } catch {
    // After dispatch, a lost reply can mean that Telegram already delivered the digest.
    return { status: 'unknown' };
  }
}
