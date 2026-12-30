import type { Env } from './env';
import { timedTelegramFetch } from './command-metrics';

/**
 * Telegram ephemeral messages ("Only visible to you", Bot API 10.2+): a group message that only
 * one member and the bot can see. A bot that is a group administrator may send one to any member
 * at any time. Any other bot may only answer within 15 seconds of an ephemeral command or a button
 * tap. Delivery is not guaranteed, and the message vanishes when the app restarts.
 */
export interface EphemeralTarget {
  /** The only member who sees the message. */
  receiverUserId: number;
  /** The incoming ephemeral command this message answers, when there is one. */
  replyToEphemeralId?: number;
  /** A visible command this message answers privately. It is deleted once the answer is shown. */
  commandMessageId?: number;
}

const ADMIN_CACHE_SECONDS = 10 * 60;
const ADMIN_CHECK_TIMEOUT_MS = 3000;
const ADMIN_CACHE_LIMIT = 500;
const adminCache = new Map<string, { admin: boolean; until: number }>();

/** Forget cached administrator checks. Tests call this between cases. */
export function resetEphemeralCache() {
  adminCache.clear();
}

/** The bot's own user id is the token's numeric prefix. */
function botUserId(env: Env): number | null {
  const id = Number(String(env.TOKEN || '').split(':')[0]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Whether the bot is an administrator of a group, so it may send ephemeral messages at any time.
 * Any failure means "no": callers then post publicly as before. Answers are cached for a while.
 */
export async function botIsGroupAdmin(env: Env, chat: number): Promise<boolean> {
  const bot = botUserId(env);
  if (env.DRY_RUN || chat >= 0 || bot === null) return false;
  const key = bot + ':' + chat;
  const now = Date.now() / 1000;
  const cached = adminCache.get(key);
  if (cached && cached.until > now) return cached.admin;
  try {
    const response = await timedTelegramFetch(env, `https://api.telegram.org/bot${env.TOKEN}/getChatMember`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, user_id: bot }),
      signal: AbortSignal.timeout(ADMIN_CHECK_TIMEOUT_MS),
    });
    const data = await response.json() as { ok?: boolean; result?: { status?: unknown } };
    const status = data?.result?.status;
    if (!response.ok || data?.ok !== true || typeof status !== 'string') return false;
    const admin = status === 'administrator' || status === 'creator';
    if (adminCache.size >= ADMIN_CACHE_LIMIT) {
      for (const [entry, value] of adminCache) if (value.until <= now) adminCache.delete(entry);
      if (adminCache.size >= ADMIN_CACHE_LIMIT) adminCache.clear();
    }
    adminCache.set(key, { admin, until: now + ADMIN_CACHE_SECONDS });
    return admin;
  } catch (error) {
    console.warn('Bot admin check failed', { errorClass: error instanceof Error ? error.name : 'UnknownError' });
    return false;
  }
}

/** The ephemeral fields of a Telegram send request for a target. */
export function ephemeralFields(target: EphemeralTarget): Record<string, unknown> {
  return {
    ephemeral_message_parameters: { receiver_user_id: target.receiverUserId },
    ...(target.replyToEphemeralId ? { reply_parameters: { ephemeral_message_id: target.replyToEphemeralId } } : {}),
  };
}

/** The ephemeral id of an incoming message, set when a member sent an ephemeral command. */
export function incomingEphemeralId(message: unknown): number | undefined {
  const id = (message as { ephemeral_message_id?: unknown } | null)?.ephemeral_message_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * Where to answer a member's personal command in a group: only to them when Telegram allows it.
 * An ephemeral command can always be answered that way. A visible one only when the bot is admin.
 */
export async function personalAnswerTarget(env: Env, message: unknown): Promise<EphemeralTarget | undefined> {
  const msg = message as { chat?: { id?: unknown; type?: unknown }; from?: { id?: unknown; is_bot?: unknown } } | null;
  const chat = msg?.chat?.id;
  const user = msg?.from?.id;
  if (typeof chat !== 'number' || chat >= 0 || !['group', 'supergroup'].includes(String(msg?.chat?.type))) return undefined;
  if (typeof user !== 'number' || !Number.isSafeInteger(user) || user <= 0 || msg?.from?.is_bot) return undefined;
  const replyToEphemeralId = incomingEphemeralId(message);
  if (replyToEphemeralId) return { receiverUserId: user, replyToEphemeralId };
  if (!(await botIsGroupAdmin(env, chat))) return undefined;
  const id = (message as { message_id?: unknown }).message_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    ? { receiverUserId: user, commandMessageId: id } : { receiverUserId: user };
}

/**
 * Delete the visible command once its private answer is shown, so the chat keeps neither.
 * Needs the "delete messages" admin right. Without it the command simply stays.
 */
export async function deleteAnsweredCommand(env: Env, chat: number, target: EphemeralTarget): Promise<void> {
  if (!target.commandMessageId || env.DRY_RUN) return;
  try {
    const response = await timedTelegramFetch(env, `https://api.telegram.org/bot${env.TOKEN}/deleteMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, message_id: target.commandMessageId }),
      signal: AbortSignal.timeout(ADMIN_CHECK_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => null) as { ok?: boolean } | null;
    if (!response.ok || data?.ok !== true) console.warn('Answered command not deleted', { status: response.status });
  } catch (error) {
    console.warn('Answered command not deleted', { errorClass: error instanceof Error ? error.name : 'UnknownError' });
  }
}
