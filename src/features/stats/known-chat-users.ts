import type { D1Database } from '@cloudflare/workers-types';

interface Member {
  id?: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

interface Group { id?: number; type?: string }
interface MemberUpdate {
  chat_member?: {
    chat?: Group;
    new_chat_member?: { status?: string; is_member?: boolean; user?: Member };
  };
  message?: {
    chat?: Group;
    from?: Member;
    new_chat_members?: Member[];
    sender_chat?: unknown;
    is_automatic_forward?: boolean;
  };
}

/** Adds observed humans to the chat directory without creating activity or a message timestamp. */
export async function recordKnownChatUsers(db: D1Database, update: unknown, counted: boolean) {
  const event = update as MemberUpdate | null;
  const change = event?.chat_member;
  const message = event?.message;
  const chat = change?.chat ?? message?.chat;
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup') ||
      !Number.isSafeInteger(chat.id) || Number(chat.id) >= 0) return;

  const members: Member[] = [];
  const member = change?.new_chat_member;
  if (member?.user && (['member', 'creator', 'administrator'].includes(member.status ?? '') ||
      (member.status === 'restricted' && member.is_member))) members.push(member.user);
  if (Array.isArray(message?.new_chat_members)) members.push(...message.new_chat_members);
  // Messages counted by CountersDO already write a profile. Other media and forwards do not.
  if (!counted && message?.from && !message.sender_chat && !message.is_automatic_forward) {
    members.push(message.from);
  }
  const profiles = members.filter(user => !user?.is_bot && Number.isSafeInteger(user?.id) &&
    Number(user.id) > 0).map(user => ({
      id: user.id, name: user.username || user.first_name || `id${user.id}`,
    }));
  if (!profiles.length) return;
  // A service message may introduce several members in one delivery.
  await db.prepare(`
    INSERT INTO stats_chat_user_profile (chat_id, user_id, username)
    SELECT ?, value ->> '$.id', value ->> '$.name' FROM json_each(?) WHERE true
    ON CONFLICT(chat_id, user_id) DO NOTHING
  `).bind(chat.id, JSON.stringify(profiles)).run();
}
