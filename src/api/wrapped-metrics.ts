import type { Env } from '../core/env';
import { Logger } from '../core/logger';
import { wrappedSignature } from './admin-auth';

const events = new Set([
  'open', 'next', 'back', 'again', 'share_click', 'close', 'complete',
  'cover', 'part-chat', 'volume', 'hot', 'hours', 'flooder', 'style', 'voice', 'circles', 'swear',
  'crime', 'forwards', 'loyal', 'part-me', 'you', 'rhythm', 'dossier', 'title', 'summary',
]);
const sources = new Set(['telegram', 'sidebar', 'banner', 'direct']);

export function wrappedSource(url: URL): string {
  const source = url.searchParams.get('via') || '';
  return sources.has(source) ? source : 'direct';
}

/** Count tagged requests before login separately from authenticated viewers. */
export async function countWrappedLanding(env: Env, chat: number, year: number, login: boolean) {
  try {
    await env.DB.prepare(
      `UPDATE wrapped_snapshots SET telegram_landings = telegram_landings + 1,
       login_landings = login_landings + ? WHERE chat_id = ? AND year = ?
       AND announcement_state IN ('sending', 'sent')`,
    ).bind(Number(login), chat, year).run();
  } catch {
    Logger.warn('Wrapped landing unavailable', { op: 'wrapped_metrics' });
  }
}

/** Accept only session-bound receipts issued after the recap's membership check. */
export async function recordWrappedEvent(
  req: Request, env: Env, chat: number, year: number, user: number,
): Promise<Response> {
  const url = new URL(req.url);
  const event = url.searchParams.get('event') || '';
  const source = url.searchParams.get('source') || '';
  if (req.headers.get('Origin') !== url.origin || !events.has(event) || !sources.has(source)) {
    return new Response(null, { status: 400 });
  }
  const viewer = await wrappedSignature(env, chat, year, user);
  const receipt = req.headers.get('X-Wrapped') || '';
  const [expires, build] = receipt.split('.');
  const expiry = Number(expires);
  const scope = [expiry, source, build].join('.');
  if (!viewer || !Number.isSafeInteger(expiry) || expiry < Date.now() ||
      receipt !== expiry + '.' + build + '.' + await wrappedSignature(env, chat, year, user, scope)) {
    return new Response(null, { status: 403 });
  }
  await env.DB.prepare(
    `INSERT INTO wrapped_engagement (chat_id, year, viewer_key, source, event, active_author)
     SELECT chat_id, year, ?, ?, ?, EXISTS (
       SELECT 1 FROM stats_daily_user u WHERE u.chat_id = w.chat_id AND u.user_id = ?
       AND u.day BETWEEN ? AND w.built_through AND u.message_count > 0
     ) FROM wrapped_snapshots w WHERE chat_id = ? AND year = ? AND build_id = ?
     ON CONFLICT(chat_id, year, viewer_key, source, event) DO UPDATE SET
       hits = hits + 1, active_author = excluded.active_author`,
  ).bind(viewer, source, event, user, year + '-01-01', chat, year, build).run();
  return new Response(null, { status: 204 });
}
