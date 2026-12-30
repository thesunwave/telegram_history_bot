import { Env, LOG_ID_RADIX } from '../core/env';
import { timedTelegramFetch } from '../core/command-metrics';
import { botUsername } from '../features/achievements/settings';

/**
 * Helps people find the web dashboard from inside Telegram: /start greets them,
 * explains what the bot does and carries the link, /dashboard replies with the
 * link alone, and /dashboard is added to the bot's command menu so it is
 * always one tap away.
 */

const MAX_BOT_COMMANDS = 100;

export const DASHBOARD_COMMAND = {
  command: 'dashboard',
  description: 'Ссылка на дашборд со статистикой',
};

// PUBLIC_URL wins over the webhook origin: a webhook registered on *.workers.dev
// would otherwise hand out a host where Telegram login is not allowed.
export function resolveDashboardUrl(env: Env, origin?: string): string | null {
  const base = (env.PUBLIC_URL || origin || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) return null;
  return base + '/admin';
}

export function buildDashboardText(dashboardUrl: string | null): string {
  if (!dashboardUrl) {
    return 'Ссылка на дашборд пока не настроена. Попросите владельца бота указать PUBLIC_URL.';
  }
  return [
    'Дашборд со статистикой чатов:',
    dashboardUrl,
    '',
    'Войдите через Telegram, и там будут чаты с ботом, к которым у вас есть доступ. ' +
      'Ссылку всегда можно получить снова командой /dashboard.',
  ].join('\n');
}

const enabled = (value: string | boolean | undefined) => value !== false && value !== 'false';

export function featureLines(env: Env): string[] {
  const lines: string[] = [];
  if (enabled(env.ENABLE_SUMMARY) && env.RAW_MESSAGE_STORAGE_MODE !== 'stats_only') {
    lines.push('• AI-сводки переписки за день или последние N сообщений');
  }
  if (enabled(env.ENABLE_ACTIVITY_TRACKING)) {
    lines.push('• Кто сколько пишет и в какие часы чат живее всего');
    lines.push('• Ачивки для участников');
  }
  if (enabled(env.ENABLE_PROFANITY_ANALYSIS)) lines.push('• Счётчик мата');
  return lines;
}

/** Greeting for /start in a private chat: what the bot does and how to begin. */
export function buildWelcomeText(env: Env, dashboardUrl: string | null): string {
  const features = featureLines(env);
  const steps = ['1. Добавьте меня в группу, и я начну собирать статистику с этого момента.'];
  if (dashboardUrl) {
    steps.push('2. Откройте дашборд и войдите через Telegram. Там будут все чаты, где мы с вами вместе.');
  }
  return [
    '👋 Привет! Я веду статистику групповых чатов.',
    ...(features.length ? ['', 'Что умею:', ...features] : []),
    '',
    'Как начать:',
    ...steps,
    '',
    'Все команды: /help',
  ].join('\n');
}

/** Short answer to /start in a group, where people already know the bot is there. */
export function buildGroupWelcomeText(dashboardUrl: string | null): string {
  return dashboardUrl
    ? 'Я веду статистику этого чата. Графики и сводки в дашборде, все команды в /help.'
    : 'Я веду статистику этого чата. Все команды в /help.';
}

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

export async function sendDashboardLink(
  env: Env, chatId: number, dashboardUrl: string | null,
): Promise<string | void> {
  const text = buildDashboardText(dashboardUrl);
  if (env.DRY_RUN) return text;
  const args: Record<string, unknown> = { chat_id: chatId, text, disable_web_page_preview: true };
  if (dashboardUrl) {
    args.reply_markup = { inline_keyboard: [[{ text: 'Открыть дашборд', url: dashboardUrl }]] };
  }
  try {
    await telegramCall(env, 'sendMessage', args);
  } catch (err) {
    console.error('dashboard link send failed', {
      chat: chatId.toString(LOG_ID_RADIX),
      error: (err as Error).message,
    });
  }
}

export async function sendWelcome(
  env: Env, chatId: number, dashboardUrl: string | null, privateChat: boolean,
): Promise<string | void> {
  const text = privateChat ? buildWelcomeText(env, dashboardUrl) : buildGroupWelcomeText(dashboardUrl);
  if (env.DRY_RUN) return text;
  const rows: Array<Array<{ text: string; url: string }>> = [];
  if (dashboardUrl) rows.push([{ text: '📊 Открыть дашборд', url: dashboardUrl }]);
  if (privateChat) {
    try {
      // startgroup opens Telegram's group picker with the bot preselected.
      rows.push([{ text: '➕ Добавить в группу', url: 'https://t.me/' + await botUsername(env) + '?startgroup=welcome' }]);
    } catch {
      // Without a username there is no link; the text still says what to do.
    }
  }
  const args: Record<string, unknown> = { chat_id: chatId, text, disable_web_page_preview: true };
  if (rows.length) args.reply_markup = { inline_keyboard: rows };
  try {
    await telegramCall(env, 'sendMessage', args);
  } catch (err) {
    console.error('welcome send failed', {
      chat: chatId.toString(LOG_ID_RADIX),
      error: (err as Error).message,
    });
  }
}

/** Commands that answer one member. In a group, Telegram hides them and their answers from others. */
const PERSONAL_COMMANDS = new Set(['profile', 'my_profanity', 'my_criminal']);

type BotCommand = { command?: string; description?: string; is_ephemeral?: boolean };

/** Mark the owner's personal commands as ephemeral. Unchanged entries keep their identity. */
function markPersonalCommands(commands: BotCommand[]): BotCommand[] {
  return commands.map(c => (c && PERSONAL_COMMANDS.has(String(c.command)) && c.is_ephemeral !== true
    ? { ...c, is_ephemeral: true } : c));
}

/**
 * Adds /dashboard to the bot's default command menu, keeping any commands the
 * owner already set in BotFather, and marks personal commands such as /profile
 * as ephemeral. Idempotent; failures are non-fatal.
 */
export async function ensureDashboardCommand(env: Env): Promise<void> {
  if (env.DRY_RUN || !env.TOKEN) return;
  try {
    const current = await telegramCall(env, 'getMyCommands', {});
    const commands: BotCommand[] = Array.isArray(current) ? current : [];
    const marked = markPersonalCommands(commands);
    const changed = marked.some((c, i) => c !== commands[i]);
    const hasDashboard = marked.some(c => c?.command === DASHBOARD_COMMAND.command);
    let next = marked;
    if (!hasDashboard && marked.length >= MAX_BOT_COMMANDS) {
      // Telegram caps the menu at 100 commands; never drop one the owner set.
      console.warn('dashboard command not registered: command menu is full');
    } else if (!hasDashboard) {
      next = [DASHBOARD_COMMAND, ...marked];
    }
    if (next === marked && !changed) return;
    await telegramCall(env, 'setMyCommands', { commands: next });
  } catch (err) {
    console.error('dashboard command registration failed', { error: (err as Error).message });
  }
}

let commandMenuChecked = false;

/**
 * Run ensureDashboardCommand once per isolate when a personal command is used, so an existing
 * install marks /profile and friends as ephemeral without waiting for /start or /dashboard.
 */
export async function ensureCommandMenuOnce(env: Env): Promise<void> {
  if (commandMenuChecked) return;
  commandMenuChecked = true;
  await ensureDashboardCommand(env);
}

/** Tests reset the once-per-isolate check. */
export function resetCommandMenuCheck() {
  commandMenuChecked = false;
}
