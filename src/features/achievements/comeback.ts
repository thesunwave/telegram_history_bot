import { DAY, type Env } from '../../core/env';
import { badgeEmoji } from './emoji';
import { identifyGroupMessage, messageRecord } from './group-message';
import { autoEnrollParticipant, getEnrollment, getParticipationForActivity } from './repository';
import { COMEBACK, COMEBACK_DAYS } from './rules';
import { comebackAvailable, sendText, type Sent } from './settings';
import { botIsGroupAdmin, ephemeralFields } from '../../core/ephemeral';
import { nextDigestSql } from './digest';

const CLOCK_SKEW_SECONDS = 5;
const MAX_REPLY_AGE = DAY;
const REPLIES_PER_RUN = 10;
const nowSeconds = () => Math.floor(Date.now() / 1000);

interface PendingReply {
  chat_id: number;
  user_id: number;
  earned_day: string;
  comeback_reply_json: string;
  comeback_reply_at: number;
}

interface ReplyTarget {
  message: number;
  thread: number | null;
  generation: string;
  queued: number;
  revision?: number;
}

const replyColumns = 'chat_id,user_id,earned_day,comeback_reply_json,comeback_reply_at';

/** Enroll observed members and check returns before stats overwrite the previous activity. */
export async function observeAchievementActivity(env: Env, incoming: unknown) {
  if (!comebackAvailable(env)) return;
  const message = identifyGroupMessage(incoming, true);
  const receivedAt = new Date();
  const now = Math.floor(receivedAt.getTime() / 1000);
  if (!message || message.date > now + CLOCK_SKEW_SECONDS) return;
  const { chat, user, date } = message;
  const state = await getParticipationForActivity(env.DB, chat, user);
  if (!state || (state.enrolled === 0 && !state.group_pause)) return;
  const enrollment = state.enrolled === 1 ? null : autoEnrollParticipant(env.DB, chat, user, receivedAt);
  const { text, caption } = messageRecord(incoming);
  if (state.earned || !identifyGroupMessage(incoming) ||
    (typeof text === 'string' && text.startsWith('/')) ||
    (typeof caption === 'string' && caption.startsWith('/'))) {
    if (enrollment) await enrollment.run();
    return;
  }
  const statements = [
    // Existing chat statistics provide the baseline even if the author has never opened /badges.
    env.DB.prepare(`WITH prior AS (
      SELECT e.generation,g.award_cards,g.cards_revision,
        MAX(COALESCE(e.comeback_last_message_ts,0),COALESCE(p.last_message_ts,0)) AS seen
      FROM achievement_enrollments e JOIN achievement_groups g USING(chat_id)
      LEFT JOIN stats_chat_user_profile p USING(chat_id,user_id)
      WHERE e.chat_id=? AND e.user_id=? AND e.enabled=1 AND g.enabled=1
    ) INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result,comeback_reply_json,comeback_reply_at)
      SELECT ?,?,?,date(?,'unixepoch'),CAST((?-seen)/? AS INTEGER) || ' дн. тишины',
        CASE WHEN award_cards=1 THEN json_object('message',?,'thread',?,'generation',generation,'queued',?,'revision',cards_revision) END,
        CASE WHEN award_cards=1 THEN ? END
      FROM prior WHERE seen>0 AND ?-seen>=?
      ON CONFLICT(chat_id,user_id,badge_id) DO NOTHING
      RETURNING ${replyColumns}`)
      .bind(chat, user, chat, user, COMEBACK.id, date, date, DAY, message.id, message.thread ?? null,
        now, now, date, COMEBACK_DAYS * DAY),
    env.DB.prepare(`UPDATE achievement_enrollments SET comeback_last_message_ts=?
      WHERE chat_id=? AND user_id=? AND enabled=1 AND ?>COALESCE(comeback_last_message_ts,0)
      AND EXISTS (SELECT 1 FROM achievement_groups WHERE chat_id=? AND enabled=1)
      AND NOT EXISTS (SELECT 1 FROM achievement_awards WHERE chat_id=? AND user_id=? AND badge_id=?)`)
      .bind(date, chat, user, date, chat, chat, user, COMEBACK.id),
  ];
  if (enrollment) statements.unshift(enrollment);
  const results = await env.DB.batch<PendingReply>(statements);
  if (results.length !== statements.length || results.some(result => !result.success)) {
    throw new Error('Achievement activity write failed');
  }
  const inserted = results[results.length - 2];
  const award = inserted.results[0];
  if (award?.comeback_reply_json) return award;
}

const deliveryGuard = `EXISTS (SELECT 1 FROM achievement_enrollments e JOIN achievement_groups g USING(chat_id)
  WHERE e.chat_id=achievement_awards.chat_id AND e.user_id=achievement_awards.user_id
  AND e.enabled=1 AND g.enabled=1 AND e.generation=? AND g.award_cards=1 AND g.cards_revision=?)`;

/** Clear the pending reply before dispatch so an ambiguous send can never be replayed. */
export async function replyWithComebackCard(env: Env, reply: PendingReply, now = nowSeconds()) {
  const { chat_id: chat, user_id: user, earned_day: day, comeback_reply_json: payload, comeback_reply_at: due } = reply;
  const target: ReplyTarget = JSON.parse(payload);
  const key = [chat, user, COMEBACK.id];
  const clear = `UPDATE achievement_awards SET comeback_reply_json=NULL,comeback_reply_at=NULL
    WHERE chat_id=? AND user_id=? AND badge_id=? AND comeback_reply_json=? AND comeback_reply_at=?`;
  const guardParams = [target.generation, target.revision ?? 0];
  const enrollment = await getEnrollment(env.DB, chat, user);
  const expires = target.queued + MAX_REPLY_AGE;
  if (now >= expires || !enrollment?.enabled || enrollment.generation !== target.generation) {
    await env.DB.prepare(clear).bind(...key, payload, due).run();
    return;
  }
  const claim = await env.DB.prepare(clear + ' AND ' + deliveryGuard).bind(...key, payload, due, ...guardParams).run();
  if (!claim.meta.changes) return;
  // One compact line in reply to the comeback message instead of a photo.
  const text = badgeEmoji(COMEBACK.id) + ' «' + COMEBACK.title + '». Месяц тишины. И тут — тыдыщ.';
  const thread = target.thread ? { message_thread_id: target.thread } : {};
  let delivery = await sendPrivately(env, chat, user, text, thread, now, guardParams);
  if (!delivery || delivery.status === 'rejected') delivery = await sendText(env, chat, text, [], {
    ...thread,
    reply_parameters: { message_id: target.message, allow_sending_without_reply: false },
  });
  if (delivery.status === 'retry') {
    const next = Math.max(now, nowSeconds()) + Math.ceil(delivery.retryAfter);
    if (next < expires) await env.DB.prepare(`UPDATE achievement_awards SET comeback_reply_json=?,comeback_reply_at=?
      WHERE chat_id=? AND user_id=? AND badge_id=? AND comeback_reply_json IS NULL AND ${deliveryGuard}`)
      .bind(payload, next, ...key, ...guardParams).run();
  }
  if (delivery.status !== 'sent') console.warn({ event: 'comeback_card_delivery', status: delivery.status });
}

/**
 * When the bot is a group administrator, only the returning member sees the note, and the chat
 * reads about it in the evening digest. Returns nothing when the note must go to the chat instead.
 */
async function sendPrivately(env: Env, chat: number, user: number, text: string,
  thread: Record<string, unknown>, now: number, guardParams: unknown[]): Promise<Sent | undefined> {
  if (!(await botIsGroupAdmin(env, chat))) return undefined;
  const delivery = await sendText(env, chat, text, [], { ...thread, ...ephemeralFields({ receiverUserId: user }) });
  if (delivery.status === 'sent' || delivery.status === 'unknown') {
    await env.DB.prepare(`UPDATE achievement_awards SET digest_at=${nextDigestSql(now)}
      WHERE chat_id=? AND user_id=? AND badge_id=? AND digest_at IS NULL AND ${deliveryGuard}`)
      .bind(chat, user, COMEBACK.id, ...guardParams).run();
  }
  return delivery;
}

/** Drain only a bounded set of due replies per achievement cron run. */
export async function retryComebackReplies(env: Env, now: number) {
  const { results } = await env.DB.prepare(`SELECT ${replyColumns} FROM achievement_awards
    WHERE comeback_reply_at<=? ORDER BY comeback_reply_at LIMIT ?`).bind(now, REPLIES_PER_RUN).all<PendingReply>();
  for (const reply of results) {
    try {
      await replyWithComebackCard(env, reply, now);
    } catch {
      console.warn('Comeback card unavailable');
    }
  }
}
