import type { Env } from './env';

export const OWNER_SCOPE = 'telegram_owner';

export function configuredOwnerId(env: Env): string | null {
  const value = env.ADMIN_USER_ID?.trim();
  return value && /^[1-9][0-9]*$/.test(value) ? value : null;
}

export async function storedOwnerId(env: Env): Promise<string | null> {
  if (!env.DB?.prepare) return null;
  const row = await env.DB.prepare('SELECT settings_json FROM app_settings WHERE scope = ?')
    .bind(OWNER_SCOPE).first() as { settings_json?: string } | null;
  if (!row?.settings_json) return null;
  const parsed = JSON.parse(row.settings_json) as { telegramId?: unknown };
  return typeof parsed.telegramId === 'string' && /^[1-9][0-9]*$/.test(parsed.telegramId)
    ? parsed.telegramId : null;
}
