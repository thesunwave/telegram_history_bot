import { Env } from '../core/env';
import { timedTelegramFetch } from '../core/command-metrics';
import { featureLines } from './dashboard-link';

/**
 * Telegram shows the bot description in an empty chat, under "What can this bot do?",
 * before the person presses Start, and the short description on the bot's profile.
 * Explaining the bot there lets people who want something else skip Start instead of
 * starting and then blocking the bot. Owner texts set in BotFather are never replaced.
 */

const MAX_DESCRIPTION = 512;
const MAX_SHORT_DESCRIPTION = 120;

export function buildBotDescription(env: Env): string {
  const features = featureLines(env);
  return [
    'Веду статистику групповых чатов.',
    ...(features.length ? ['', ...features] : []),
    '',
    'Добавьте меня в группу, и я начну считать сообщения с этого момента. ' +
      'Графики смотрите в веб-дашборде, вход через Telegram.',
    '',
    'Я не делаю экспорт переписки и не считаю статистику каналов.',
  ].join('\n').slice(0, MAX_DESCRIPTION);
}

export function buildBotShortDescription(env: Env): string {
  const details = enabled(env.ENABLE_ACTIVITY_TRACKING) ? ': кто сколько пишет, активные часы, ачивки' : '';
  return ('Статистика групповых чатов' + details + '. Графики в веб-дашборде.').slice(0, MAX_SHORT_DESCRIPTION);
}

const enabled = (value: string | boolean | undefined) => value !== false && value !== 'false';

async function telegramCall(env: Env, method: string, args: Record<string, unknown>): Promise<any> {
  const res = await timedTelegramFetch(env, `https://api.telegram.org/bot${env.TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => null) as { ok?: boolean; result?: unknown } | null;
  if (!res.ok || !body?.ok) throw new Error(`Telegram ${method} failed: ${res.status}`);
  return body.result;
}

/** Fill the default-language description and short description when they are empty. Non-fatal. */
export async function ensureBotProfile(env: Env): Promise<boolean> {
  if (env.DRY_RUN || !env.TOKEN) return true;
  try {
    const current = await telegramCall(env, 'getMyDescription', {});
    if (!String(current?.description ?? '').trim()) {
      await telegramCall(env, 'setMyDescription', { description: buildBotDescription(env) });
    }
    const short = await telegramCall(env, 'getMyShortDescription', {});
    if (!String(short?.short_description ?? '').trim()) {
      await telegramCall(env, 'setMyShortDescription', { short_description: buildBotShortDescription(env) });
    }
    return true;
  } catch (err) {
    console.error('bot profile update failed', { error: (err as Error).message });
    return false;
  }
}

let botProfileChecked = false;

/** Check the profile once per isolate: it rarely changes and must not slow every /start. */
export async function ensureBotProfileOnce(env: Env): Promise<void> {
  if (botProfileChecked) return;
  botProfileChecked = true;
  // A failed check is retried on a later /start instead of waiting for a new isolate.
  if (!await ensureBotProfile(env)) botProfileChecked = false;
}

/** Tests reset the once-per-isolate check. */
export function resetBotProfileCheck() {
  botProfileChecked = false;
}
