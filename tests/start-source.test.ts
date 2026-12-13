import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseStartSource, readStartSource, recordStartSource } from '../src/api/start-source';
import {
  buildBotDescription,
  buildBotShortDescription,
  ensureBotProfile,
  ensureBotProfileOnce,
  resetBotProfileCheck,
} from '../src/api/bot-profile';
import { createRealD1 } from './helpers/real-d1';

describe('start source', () => {
  let database: ReturnType<typeof createRealD1>;
  beforeEach(() => { database = createRealD1(); });
  afterEach(() => database.sqlite.close());

  it('reads the deep-link payload and treats unlabeled links as direct', () => {
    expect(parseStartSource('/start')).toBe('direct');
    expect(parseStartSource('/start true')).toBe('direct');
    expect(parseStartSource('/start Landing')).toBe('landing');
    expect(parseStartSource('/start@stat_history_bot habr_2026')).toBe('habr_2026');
    expect(parseStartSource('/start <script>')).toBe('direct');
    expect(parseStartSource('/start ' + 'a'.repeat(65))).toBe('direct');
  });

  it('keeps the first source and updates the last one', async () => {
    const env = { DB: database.db } as any;
    await recordStartSource(env, 7, '/start landing', 100);
    await recordStartSource(env, 7, '/start', 200);
    await recordStartSource(env, 7, '/start old', 150);
    expect(await readStartSource(env, 7)).toEqual({ first: 'landing', firstAt: 100, last: 'direct', lastAt: 200 });
    // An older /start processed late becomes the first source without touching the last one.
    await recordStartSource(env, 7, '/start habr', 50);
    expect(await readStartSource(env, 7)).toEqual({ first: 'habr', firstAt: 50, last: 'direct', lastAt: 200 });
    expect(await readStartSource(env, 8)).toBeNull();
  });
});

describe('bot profile', () => {
  const okJson = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
  afterEach(() => vi.unstubAllGlobals());

  it('describes the bot within Telegram limits and hides disabled features', () => {
    const text = buildBotDescription({ ENABLE_SUMMARY: false, ENABLE_PROFANITY_ANALYSIS: false } as any);
    expect(text.length).toBeLessThanOrEqual(512);
    expect(text).toContain('статистику групповых чатов');
    expect(text).not.toContain('AI-сводки');
    expect(text).not.toContain('мата');
    expect(buildBotShortDescription({} as any).length).toBeLessThanOrEqual(120);
    expect(buildBotShortDescription({ ENABLE_ACTIVITY_TRACKING: 'false' } as any)).not.toContain('ачивки');
  });

  it('fills empty descriptions and keeps ones the owner set', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson({ description: '' }))
      .mockResolvedValueOnce(okJson(true))
      .mockResolvedValueOnce(okJson({ short_description: 'Owner text' }));
    vi.stubGlobal('fetch', fetchMock);
    await ensureBotProfile({ TOKEN: 't' } as any);
    const methods = fetchMock.mock.calls.map(call => String(call[0]).split('/').pop());
    expect(methods).toEqual(['getMyDescription', 'setMyDescription', 'getMyShortDescription']);
  });

  it('retries the profile check after a failure', async () => {
    resetBotProfileCheck();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 500 }))
      .mockImplementation(async () => okJson({ description: 'x', short_description: 'y' }));
    vi.stubGlobal('fetch', fetchMock);
    await ensureBotProfileOnce({ TOKEN: 't' } as any);
    await ensureBotProfileOnce({ TOKEN: 't' } as any);
    await ensureBotProfileOnce({ TOKEN: 't' } as any);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
