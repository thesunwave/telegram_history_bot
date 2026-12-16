import { readChatSettings } from '../../core/chat-settings';
import type { Env } from '../../core/env';

const BATCH_SIZE = 5;

/** Deliver explicitly queued group recaps once, even when scheduled runs overlap. */
export async function sendQueuedWrappedAnnouncements(env: Env): Promise<void> {
  if (env.DRY_RUN || !env.TOKEN || !env.PUBLIC_URL?.startsWith('https://')) return;
  const rows = await env.DB.prepare(
    "SELECT chat_id, year FROM wrapped_snapshots WHERE announcement_state = 'queued' AND chat_id < 0 LIMIT ?",
  ).bind(BATCH_SIZE).all<{ chat_id: number; year: number }>();

  for (const { chat_id: chatId, year } of rows.results) {
    // Telegram has no idempotency key. Never auto-retry a delivery with an unknown outcome.
    const settings = await readChatSettings(env, chatId, { fresh: true });
    const claim = await env.DB.prepare(
      `UPDATE wrapped_snapshots SET announcement_state = CASE
         WHEN ? = 'members' AND NOT EXISTS (SELECT 1 FROM chat_erasure_jobs WHERE chat_id = ?)
         THEN 'sending' ELSE 'skipped' END
       WHERE chat_id = ? AND year = ? AND announcement_state = 'queued'
       RETURNING announcement_state`,
    ).bind(settings.dashboardAccess, chatId, chatId, year).first<{ announcement_state: string }>();
    if (claim?.announcement_state !== 'sending') continue;

    const url = new URL('/admin/wrapped', env.PUBLIC_URL);
    url.searchParams.set('chatId', String(chatId));
    url.searchParams.set('year', String(year));
    url.searchParams.set('utm_source', 'telegram');
    url.searchParams.set('utm_medium', 'bot');
    url.searchParams.set('utm_campaign', 'wrapped_' + year);
    const response = await fetch(`https://api.telegram.org/bot${env.TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `🎉 Wrapped ${year} готов!\n\nКто писал больше всех? В какой день чат было не остановить? Смотрите итоги года в сторис.\n\nВойдите через Telegram. Свои личные итоги видите только вы.`,
        reply_markup: { inline_keyboard: [[{ text: `Открыть итоги ${year}`, url: url.href }]] },
      }),
    });
    if (response.status >= 500) continue;
    const result = await response.json<{ ok: boolean }>();
    await env.DB.prepare(
      `UPDATE wrapped_snapshots SET announcement_state = ?
       WHERE chat_id = ? AND year = ? AND announcement_state = 'sending'`,
    ).bind(response.ok && result.ok ? 'sent' : 'failed', chatId, year).run();
  }
}
