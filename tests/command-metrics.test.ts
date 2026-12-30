import { describe, expect, it, vi } from 'vitest';
import {
  beginCommandHandler,
  beginCommand,
  commandMetrics,
  endCommandHandler,
  profileCommandStorage,
  recordCommandStorageTiming,
  timedTelegramFetch,
} from '../src/core/command-metrics';

describe('command metrics', () => {
  it('records the storage breakdown only when profiling is enabled', () => {
    const env = {} as any;
    beginCommand(env, '/start', Date.now());
    recordCommandStorageTiming(env, { historyMs: 5 });
    expect(commandMetrics(env)?.historyMs).toBeUndefined();

    profileCommandStorage(env);
    recordCommandStorageTiming(env, { historyMs: 5, countersDoMs: 8, d1Ms: 3 });
    expect(commandMetrics(env)).toMatchObject({ historyMs: 5, countersDoMs: 8, d1Ms: 3 });
  });

  it('adds outbound Telegram time only for the scoped command handler environment', async () => {
    const env = {} as any;
    beginCommand(env, '/help', Date.now());
    let now = 100;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchSpy = vi.spyOn(global, 'fetch').mockImplementation(async () => {
      now += 25;
      return new Response('{}');
    });
    try {
      await timedTelegramFetch(env, 'https://api.telegram.org/botx/getMe');
      expect(commandMetrics(env)?.telegramMs).toBeUndefined();

      const handlerEnv = beginCommandHandler(env);
      expect(commandMetrics(handlerEnv)).toBe(commandMetrics(env));
      await timedTelegramFetch(handlerEnv, 'https://api.telegram.org/botx/getMe');
      expect(commandMetrics(env)?.telegramMs).toBe(25);

      // Background work still holding the request env is not attributed to the handler.
      await timedTelegramFetch(env, 'https://api.telegram.org/botx/sendMessage', { method: 'POST' });
      expect(commandMetrics(env)?.telegramMs).toBe(25);

      await timedTelegramFetch(handlerEnv, 'https://api.telegram.org/botx/sendMessage', { method: 'POST' });
      expect(commandMetrics(env)?.telegramMs).toBe(50);

      endCommandHandler(handlerEnv);
      await timedTelegramFetch(handlerEnv, 'https://api.telegram.org/botx/getMe');
      expect(commandMetrics(env)?.telegramMs).toBe(50);
    } finally {
      dateNow.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
