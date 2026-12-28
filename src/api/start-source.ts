import { Env } from '../core/env';

/**
 * Where people come from: the payload of a deep link such as t.me/bot?start=landing
 * or ?startgroup=landing arrives as "/start landing" or "/start@bot landing".
 * Only the label and its time are kept per chat, never who pressed it.
 */

export const START_SOURCE_PREFIX = 'start_source:';
export const NO_LABEL = 'direct';

export interface StartSource {
  first: string;
  firstAt: number;
  last: string;
  lastAt: number;
}

/** Telegram allows A-Z, a-z, 0-9, _ and - up to 64 chars. "true" is the old unlabeled startgroup link. */
export function parseStartSource(text: string): string {
  const payload = String(text ?? '').trim().split(/\s+/)[1] ?? '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(payload) || payload === 'true') return NO_LABEL;
  return payload.toLowerCase();
}

/**
 * The earliest label is the acquisition source and the newest shows repeat visits. Updates are
 * handled in the background and can land out of order, so both ends compare Telegram time.
 */
export async function recordStartSource(env: Env, chatId: number, text: string, at: number): Promise<void> {
  if (!env.DB || !Number.isSafeInteger(chatId) || !Number.isFinite(at)) return;
  const source = parseStartSource(text);
  const state: StartSource = { first: source, firstAt: at, last: source, lastAt: at };
  try {
    await env.DB.prepare(`
      INSERT INTO app_settings(scope, settings_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(scope) DO UPDATE SET
        settings_json = CASE
          WHEN json_extract(excluded.settings_json, '$.firstAt') <
               json_extract(app_settings.settings_json, '$.firstAt')
          THEN json_set(app_settings.settings_json,
            '$.first', json_extract(excluded.settings_json, '$.first'),
            '$.firstAt', json_extract(excluded.settings_json, '$.firstAt'))
          ELSE json_set(app_settings.settings_json,
            '$.last', json_extract(excluded.settings_json, '$.last'),
            '$.lastAt', json_extract(excluded.settings_json, '$.lastAt'))
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE json_extract(excluded.settings_json, '$.firstAt') <
            json_extract(app_settings.settings_json, '$.firstAt')
         OR json_extract(excluded.settings_json, '$.lastAt') >=
            json_extract(app_settings.settings_json, '$.lastAt')
    `).bind(START_SOURCE_PREFIX + chatId, JSON.stringify(state)).run();
  } catch (err) {
    console.error('start source not recorded', { error: (err as Error).message });
  }
}

export async function readStartSource(env: Env, chatId: number): Promise<StartSource | null> {
  const row = await env.DB.prepare('SELECT settings_json FROM app_settings WHERE scope = ?')
    .bind(START_SOURCE_PREFIX + chatId).first<{ settings_json: string }>();
  return decodeStartSource(row?.settings_json);
}

/** Decode the optional acquisition label from an app_settings row. */
export function decodeStartSource(raw?: string | null): StartSource | null {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as StartSource;
    return typeof state.first === 'string' && Number.isFinite(state.firstAt) ? state : null;
  } catch {
    return null;
  }
}
