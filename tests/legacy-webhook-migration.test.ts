import { describe, it, expect, beforeEach, vi } from 'vitest';
import { migrateLegacyWebhook, resetLegacyWebhookMigration } from '../src/api/setup-webhook';

const ORIGIN = 'https://bot.example.com';
const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const env = { TOKEN, SECRET: 'webhook_secret-1' } as any;
const legacyInfo = {
  url: `${ORIGIN}/tg/${TOKEN}/webhook`,
  has_custom_certificate: false,
  pending_update_count: 0,
  max_connections: 40,
  allowed_updates: ['message', 'callback_query'],
};

function telegram(info: Record<string, unknown>) {
  return vi.fn(async (method: string) => (method === 'getWebhookInfo' ? info : { ok: true } as any));
}

beforeEach(() => resetLegacyWebhookMigration());

describe('legacy webhook migration', () => {
  it('moves the registration to the tokenless path and keeps secret, updates and connections', async () => {
    const call = telegram(legacyInfo);
    expect(await migrateLegacyWebhook(env, ORIGIN, call)).toBe('migrated');
    expect(call).toHaveBeenLastCalledWith('setWebhook', {
      url: `${ORIGIN}/telegram/webhook`,
      secret_token: 'webhook_secret-1',
      allowed_updates: ['message', 'callback_query'],
      max_connections: 40,
      drop_pending_updates: false,
    });
  });

  it('leaves Telegram alone when the webhook points elsewhere or uses a custom certificate', async () => {
    for (const info of [
      { ...legacyInfo, url: 'https://other.example.com/hook' },
      { ...legacyInfo, has_custom_certificate: true },
    ]) {
      resetLegacyWebhookMigration();
      const call = telegram(info);
      expect(await migrateLegacyWebhook(env, ORIGIN, call)).toBe('skipped');
      expect(call).not.toHaveBeenCalledWith('setWebhook', expect.anything());
    }
  });

  it('does nothing without an explicit secret, when disabled, or more than once per interval', async () => {
    const call = telegram(legacyInfo);
    expect(await migrateLegacyWebhook({ TOKEN } as any, ORIGIN, call)).toBe('skipped');
    resetLegacyWebhookMigration();
    expect(await migrateLegacyWebhook({ ...env, LEGACY_WEBHOOK_AUTO_MIGRATE: 'false' }, ORIGIN, call)).toBe('skipped');
    expect(call).not.toHaveBeenCalled();

    resetLegacyWebhookMigration();
    expect(await migrateLegacyWebhook(env, ORIGIN, call, 1_000_000)).toBe('migrated');
    expect(await migrateLegacyWebhook(env, ORIGIN, call, 1_000_000 + 60_000)).toBe('skipped');
  });
});
