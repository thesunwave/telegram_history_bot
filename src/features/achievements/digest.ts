import type { D1Database } from '@cloudflare/workers-types';

/**
 * digest_at of an award that is settled without a group post: never due, never a first finder.
 * The evening «Бейджи за день» digest was removed, so every later holder lands here directly.
 */
export const DIGESTED = 0;

/**
 * Settle queued personal cards quietly unless the member is the chat's first finder.
 * The first finder is the earliest holder by day, then queue time, then user id, so exactly one
 * holder per badge and chat keeps the instant photo. A holder whose photo was already dispatched
 * or never queued always counts as earlier, so a late award with a smaller sort key can never win
 * a second first-finder photo. Rows settled by this same statement carry
 * digest_at and are skipped, because SQLite lets an UPDATE see its own earlier row changes.
 * A settled holder keeps digest_at=0 (DIGESTED), so it never counts as
 * an earlier finder and cannot cancel the real first finder's pending photo retry.
 * The announcement claim repeats this check, so an award inserted after routing waits for the next run.
 */
export const LATER_HOLDER = `EXISTS (
  SELECT 1 FROM achievement_awards o WHERE o.chat_id=achievement_awards.chat_id
    AND o.badge_id=achievement_awards.badge_id AND o.user_id>0 AND o.user_id<>achievement_awards.user_id
    AND ((o.announce_at IS NULL AND o.digest_at IS NULL) OR (o.earned_day,COALESCE(o.live_at,0),o.user_id)
      < (achievement_awards.earned_day,COALESCE(achievement_awards.live_at,0),achievement_awards.user_id)))`;

/**
 * Settle every queued card that is not the first finder's without a group post.
 * Chats in `skip` announce every personal badge privately to its holder, so they keep their queue.
 * With `only`, just those chats are routed.
 */
export function settleLaterHolders(db: D1Database, chat?: number, skip: number[] = [], only?: number[]) {
  const chatFilter = chat === undefined ? '' : 'AND chat_id=?';
  const skipFilter = skip.length ? 'AND chat_id NOT IN (SELECT value FROM json_each(?))' : '';
  const onlyFilter = only ? 'AND chat_id IN (SELECT value FROM json_each(?))' : '';
  return db.prepare(`UPDATE achievement_awards SET announce_at=NULL,digest_at=${DIGESTED}
    WHERE user_id>0 AND announce_at IS NOT NULL ${chatFilter} ${skipFilter} ${onlyFilter} AND ${LATER_HOLDER}`)
    .bind(...(chat === undefined ? [] : [chat]), ...(skip.length ? [JSON.stringify(skip)] : []),
      ...(only ? [JSON.stringify(only)] : [])).run();
}

/** Settle awards that were queued for an evening digest before it was removed. */
export function dropPendingDigests(db: D1Database) {
  return db.prepare(`UPDATE achievement_awards SET digest_at=${DIGESTED} WHERE digest_at>${DIGESTED}`).run();
}
