import type { Env } from '../../core/env';
import { callTelegram } from './settings';

/** Taps within this window refresh the latest collection instead of posting another one. */
export const COLLECTION_COOLDOWN_SECONDS = 30;

interface Post { text: string; reply_markup: unknown; threadId?: number }

/**
 * Keep one shared collection message per group. A fresh collection replaces the previous one:
 * the new message is sent first, then the old one is deleted. Repeated taps within the cooldown
 * edit the latest message, so a burst of presses never becomes a burst of messages.
 */
export async function postGroupCollection(env: Env, chatId: number, post: Post, now = Date.now()) {
  const second = Math.floor(now / 1000);
  // A negative or zero message_id marks a send in progress; its absolute value is the message it replaces.
  // Atomic claim: only one request per cooldown window may send a new message.
  const claim = await env.DB.prepare(`INSERT INTO achievement_collection_messages(chat_id,message_id,sent_at)
    VALUES(?,0,?) ON CONFLICT(chat_id) DO UPDATE SET sent_at=excluded.sent_at,
    message_id=-abs(achievement_collection_messages.message_id)
    WHERE achievement_collection_messages.sent_at<=? RETURNING message_id`)
    .bind(chatId, second, second - COLLECTION_COOLDOWN_SECONDS).first<{ message_id: number }>();
  let previous = Math.abs(claim?.message_id || 0);
  if (!claim) {
    const latest = await env.DB.prepare('SELECT message_id FROM achievement_collection_messages WHERE chat_id=?')
      .bind(chatId).first<{ message_id: number }>();
    // Another request is sending right now: its message is the one people will see.
    if (!latest || latest.message_id <= 0) return;
    previous = latest.message_id;
    try {
      await callTelegram(env, 'editMessageText', {
        chat_id: chatId, message_id: previous, text: post.text, reply_markup: post.reply_markup,
      });
      return;
    } catch {
      // The latest message is gone or uneditable. Only one request may replace it.
      const replace = await env.DB.prepare(`UPDATE achievement_collection_messages SET message_id=-message_id, sent_at=?
        WHERE chat_id=? AND message_id=?`).bind(second, chatId, previous).run();
      if (!replace.meta?.changes) return;
    }
  }
  let message: { message_id?: number } | undefined;
  try {
    message = await callTelegram<{ message_id?: number }>(env, 'sendMessage', {
      chat_id: chatId, text: post.text, disable_notification: true,
      ...(post.threadId !== undefined ? { message_thread_id: post.threadId } : {}),
      reply_markup: post.reply_markup,
    });
  } catch (error) {
    // Release the claim so the next request can try again instead of waiting out the cooldown.
    await env.DB.prepare(`UPDATE achievement_collection_messages SET message_id=?, sent_at=0
      WHERE chat_id=? AND message_id=?`).bind(previous, chatId, -previous).run();
    throw error;
  }
  const id = message?.message_id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return;
  await env.DB.prepare(`INSERT INTO achievement_collection_messages(chat_id,message_id,sent_at) VALUES(?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET message_id=excluded.message_id`).bind(chatId, id, second).run();
  if (previous && previous !== id) {
    try {
      await callTelegram(env, 'deleteMessage', { chat_id: chatId, message_id: previous });
    } catch {
      console.warn('Previous achievement collection could not be deleted');
    }
  }
}

/**
 * Track a collection edited in place when the group has none tracked yet, such as one posted before
 * this registry existed, so the next fresh collection replaces it. It does not start a cooldown.
 */
export async function adoptGroupCollection(env: Env, chatId: number, messageId: number) {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return;
  await env.DB.prepare(`INSERT INTO achievement_collection_messages(chat_id,message_id,sent_at) VALUES(?,?,0)
    ON CONFLICT(chat_id) DO NOTHING`).bind(chatId, messageId).run();
}
