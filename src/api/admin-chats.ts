import type { Env } from '../core/env';
import { Logger } from '../core/logger';
import { timedTelegramFetch } from '../core/command-metrics';

const CHAT_META_PREFIX = 'admin_chat:';

export interface AdminChatMeta {
  chatId: number;
  title: string;
  type?: string;
  username?: string;
  lastSeenAt: number;
}

function getChatTitle(chat: any): string {
  const title = typeof chat?.title === 'string' ? chat.title.trim() : '';
  if (title) return title;

  const username = typeof chat?.username === 'string' ? chat.username.trim() : '';
  if (username) return `@${username}`;

  const fullName = [chat?.first_name, chat?.last_name]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .join(' ')
    .trim();
  if (fullName) return fullName;

  return `Chat ${chat?.id ?? 'unknown'}`;
}

function isAdminChatMeta(value: any): value is AdminChatMeta {
  return (
    value &&
    typeof value === 'object' &&
    Number.isFinite(value.chatId) &&
    typeof value.title === 'string' &&
    Number.isFinite(value.lastSeenAt)
  );
}

export async function saveAdminChatMeta(env: Env, chat: any, seenAt: number): Promise<void> {
  const chatId = Number(chat?.id);
  if (!Number.isFinite(chatId)) {
    return;
  }

  const meta: AdminChatMeta = {
    chatId,
    title: getChatTitle(chat),
    type: typeof chat?.type === 'string' ? chat.type : undefined,
    username: typeof chat?.username === 'string' ? chat.username : undefined,
    lastSeenAt: seenAt,
  };

  try {
    await env.HISTORY.put(`${CHAT_META_PREFIX}${chatId}`, JSON.stringify(meta));
  } catch (error: any) {
    Logger.error('Failed to save admin chat metadata', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

/** Read one authorized group's title without listing the viewer's other chats. */
export async function readAdminChatTitle(env: Env, chatId: number): Promise<string | null> {
  try {
    const meta = await env.HISTORY.get(CHAT_META_PREFIX + chatId, 'json');
    return isAdminChatMeta(meta) && meta.chatId === chatId ? meta.title : null;
  } catch {
    Logger.warn('Chat title unavailable', { op: 'admin_chat_title' });
    return null;
  }
}

async function listStoredChatMeta(env: Env): Promise<AdminChatMeta[]> {
  const chats: AdminChatMeta[] = [];
  let cursor: string | undefined;

  do {
    const list: any = await env.HISTORY.list({ prefix: CHAT_META_PREFIX, cursor });
    cursor = !list.list_complete ? list.cursor : undefined;

    for (let i = 0; i < list.keys.length; i += 10) {
      const batch = list.keys.slice(i, i + 10);
      const values = await Promise.all(batch.map((key: any) => env.HISTORY.get(key.name)));

      for (const value of values) {
        if (!value) continue;
        try {
          const parsed = JSON.parse(value);
          if (isAdminChatMeta(parsed)) {
            chats.push(parsed);
          }
        } catch {
          // Ignore corrupted metadata; fallback discovery can still show the chat ID.
        }
      }
    }
  } while (cursor);

  return chats;
}

async function listStatsChatIds(env: Env): Promise<Set<number>> {
  const chatIds = new Set<number>();

  if (!env.DB) return chatIds;
  const res = await env.DB.prepare('SELECT DISTINCT chat_id FROM activity').all<{ chat_id: number }>();
  for (const row of (res.results as Array<{ chat_id: number }> | undefined) ?? []) {
    const parsed = Number(row.chat_id);
    if (Number.isFinite(parsed)) {
      chatIds.add(parsed);
    }
  }

  return chatIds;
}

interface AdminChatCandidate {
  chat: AdminChatMeta;
}

async function listAdminChatCandidates(env: Env): Promise<AdminChatCandidate[]> {
  const [storedChats, statsChatIds] = await Promise.all([listStoredChatMeta(env), listStatsChatIds(env)]);
  const byId = new Map<number, AdminChatCandidate>();

  for (const chat of storedChats) {
    byId.set(chat.chatId, { chat });
  }

  for (const chatId of statsChatIds) {
    if (!byId.has(chatId)) {
      byId.set(chatId, {
        chat: {
          chatId,
          title: `Chat ${chatId}`,
          lastSeenAt: 0,
        },
      });
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (b.chat.lastSeenAt !== a.chat.lastSeenAt) {
      return b.chat.lastSeenAt - a.chat.lastSeenAt;
    }

    return a.chat.title.localeCompare(b.chat.title);
  });
}

export async function listAdminChats(env: Env): Promise<AdminChatMeta[]> {
  return (await listAdminChatCandidates(env)).map(({ chat }) => chat);
}

export type TelegramChatRole = 'admin' | 'member' | 'none';

/** Negative IDs also identify channels; only a live, matching group is eligible. */
async function confirmGroupChat(env: Env, chatId: number): Promise<boolean> {
  const response = await timedTelegramFetch(env, `https://api.telegram.org/bot${env.TOKEN}/getChat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId }),
  });
  if (!response.ok) return false;
  const payload = await response.json() as { ok?: boolean; result?: { id?: unknown; type?: unknown } };
  return payload?.ok === true && payload.result?.id === chatId &&
    (payload.result.type === 'group' || payload.result.type === 'supergroup');
}

/** Independent live proof for administrators of confirmed groups only.
 * Absence from the administrator list is NOT proof of ordinary membership. */
async function confirmGroupAdministrator(env: Env, chatId: number, userId: number): Promise<boolean> {
  try {
    if (!await confirmGroupChat(env, chatId)) return false;
    const response = await timedTelegramFetch(env, `https://api.telegram.org/bot${env.TOKEN}/getChatAdministrators`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId }),
    });
    if (!response.ok) return false;
    const payload = await response.json() as { ok?: boolean; result?: unknown };
    if (payload?.ok !== true || !Array.isArray(payload.result)) return false;
    return payload.result.some((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return false;
      const member = entry as { status?: unknown; user?: { id?: unknown } };
      return (member.status === 'creator' || member.status === 'administrator') &&
        member.user?.id === userId;
    });
  } catch (error) {
    Logger.warn('Administrator membership fallback unavailable', {
      op: 'admin_chat_membership', errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return false;
  }
}

/**
 * Resolves a user's standing in a chat via `getChatMember`. Telegram errors and
 * unknown statuses throw so callers never mistake an outage for "not a member".
 */
export async function getTelegramChatRole(
  env: Env,
  chatId: number,
  userId: number,
): Promise<TelegramChatRole> {
  // Positive Telegram chat IDs identify private dialogs with that user.
  // A group-membership lookup must never grant access to someone else's dialog.
  if (chatId > 0 && chatId !== userId) {
    return 'none';
  }

  if (!env.TOKEN) {
    return 'none';
  }

  const url = `https://api.telegram.org/bot${env.TOKEN}/getChatMember`;
  const response = await timedTelegramFetch(env, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, user_id: userId }),
  });
  if (!response.ok) {
    // Telegram only guarantees getChatMember for other users when the bot
    // is an admin. On a group-level Bad Request, an administrator roster
    // may independently verify this viewer. Do not retry on rate limits or
    // outages. The fallback separately verifies the live chat type before
    // checking its administrator roster.
    if (chatId < 0 && response.status === 400 &&
        await confirmGroupAdministrator(env, chatId, userId)) {
      return 'admin';
    }
    throw new Error(`getChatMember HTTP ${response.status}`);
  }

  const payload = await response.json().catch(() => null) as any;
  const status = payload?.result?.status;
  if (payload?.ok !== true || typeof status !== 'string') {
    throw new Error('getChatMember invalid response');
  }

  if (status === 'creator' || status === 'administrator') {
    return 'admin';
  }
  if (status === 'member') {
    return 'member';
  }
  if (status === 'restricted') {
    return payload.result.is_member === true ? 'member' : 'none';
  }
  if (status === 'left' || status === 'kicked') {
    return 'none';
  }

  throw new Error('getChatMember unknown status');
}

export async function isTelegramUserInChat(
  env: Env,
  chatId: number,
  userId: number,
): Promise<boolean> {
  return (await getTelegramChatRole(env, chatId, userId)) !== 'none';
}

export async function isTelegramUserChatAdmin(
  env: Env,
  chatId: number,
  userId: number,
): Promise<boolean> {
  return (await getTelegramChatRole(env, chatId, userId)) === 'admin';
}

export interface AdminChatWithRole extends AdminChatMeta {
  /** Membership confirmed by Telegram; chat-scoped endpoints also re-check. */
  role: Exclude<TelegramChatRole, 'none'>;
}

/** Chats the user belongs to, with the role each membership check confirmed. */
export async function listAdminChatsWithRoleForTelegramUser(
  env: Env,
  userId: number,
): Promise<AdminChatWithRole[]> {
  const candidates = await listAdminChatCandidates(env);
  const checks = await Promise.allSettled(
    candidates.map(async (candidate) => ({
      candidate,
      role: await getTelegramChatRole(env, candidate.chat.chatId, userId),
    })),
  );

  const allowedChats: AdminChatWithRole[] = [];

  checks.forEach((check, index) => {
    if (check.status === 'rejected') {
      const candidate = candidates[index];
      Logger.warn('Failed to verify admin chat membership while listing chats', {
        chatId: candidate.chat.chatId,
        error: check.reason instanceof Error ? check.reason.message : String(check.reason),
      });
      return;
    }

    if (check.value.role !== 'none') {
      allowedChats.push({ ...check.value.candidate.chat, role: check.value.role });
    }
  });

  return allowedChats;
}

export async function listAdminChatsForTelegramUser(
  env: Env,
  userId: number,
): Promise<AdminChatMeta[]> {
  const chats = await listAdminChatsWithRoleForTelegramUser(env, userId);
  return chats.map(({ role: _role, ...chat }) => chat);
}
