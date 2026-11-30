import type { D1Database } from '@cloudflare/workers-types';

interface Member {
  id?: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

interface Group { id?: number; type?: string }

/** Prefix the folded name with its alphabet group for Russian ascending order. */
function directoryNameSortKey(name: string): string {
  const folded = name.normalize('NFC').toLowerCase().replaceAll('ё', 'е');
  if (/^\p{Script=Cyrillic}/u.test(folded)) return '1' + folded;
  if (/^\p{Script=Latin}/u.test(folded)) return '2' + folded;
  if (/^\p{Letter}/u.test(folded)) return '3' + folded;
  return '0' + folded;
}

interface MemberUpdate {
  chat_member?: {
    chat?: Group;
    old_chat_member?: { status?: string; is_member?: boolean; user?: Member };
    new_chat_member?: { status?: string; is_member?: boolean; user?: Member };
  };
  message?: {
    chat?: Group;
    from?: Member;
    new_chat_members?: Member[];
    left_chat_member?: Member;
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
  // A departure also identifies a past participant. A ban alone need not mean they ever joined.
  for (const member of [change?.new_chat_member, change?.old_chat_member]) {
    if (member?.user && (['member', 'creator', 'administrator'].includes(member.status ?? '') ||
        (member.status === 'restricted' && member.is_member))) members.push(member.user);
  }
  if (Array.isArray(message?.new_chat_members)) members.push(...message.new_chat_members);
  if (message?.left_chat_member) members.push(message.left_chat_member);
  // Messages counted by CountersDO already write a profile. Other media and forwards do not.
  if (!counted && message?.from && !message.sender_chat && !message.is_automatic_forward) {
    members.push(message.from);
  }
  const profiles = members.filter(user => !user?.is_bot && Number.isSafeInteger(user?.id) &&
    Number(user.id) > 0).map(user => {
      // Only handles go in username: reports render it as @username. A first name
      // names a new silent member but never replaces a placeholder, so it cannot
      // alternate with the id<N> that message counters write for users without a handle.
      if (user.username) return { id: user.id, name: user.username, sortKey: null };
      const name = user.first_name || `id${user.id}`;
      return { id: user.id, name, sortKey: directoryNameSortKey(name) };
    });
  if (!profiles.length) return;
  // A service message may introduce several members in one delivery.
  await db.prepare(`
    INSERT INTO stats_chat_user_profile (chat_id, user_id, username, name_sort_key)
    SELECT ?, value ->> '$.id', value ->> '$.name', value ->> '$.sortKey' FROM json_each(?) WHERE true
    ON CONFLICT(chat_id, user_id) DO UPDATE SET username = excluded.username, name_sort_key = NULL
    WHERE excluded.name_sort_key IS NULL AND stats_chat_user_profile.username = 'id' || excluded.user_id
      AND excluded.username <> stats_chat_user_profile.username
  `).bind(chat.id, JSON.stringify(profiles)).run();
}
