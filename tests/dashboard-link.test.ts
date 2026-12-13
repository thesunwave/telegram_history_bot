import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDashboardText,
  buildWelcomeText,
  ensureDashboardCommand,
  resolveDashboardUrl,
  sendDashboardLink,
  sendWelcome,
} from '../src/api/dashboard-link';
import { buildHelpText, handleUpdate } from '../src/api/update';

const okJson = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));

describe('dashboard link', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('prefers PUBLIC_URL over the webhook origin', () => {
    expect(resolveDashboardUrl({ PUBLIC_URL: 'https://tg.example.com/' } as any, 'https://x.workers.dev'))
      .toBe('https://tg.example.com/admin');
    expect(resolveDashboardUrl({} as any, 'https://x.workers.dev')).toBe('https://x.workers.dev/admin');
    expect(resolveDashboardUrl({} as any)).toBeNull();
  });

  it('mentions /dashboard in help and in the reply', () => {
    expect(buildHelpText({} as any)).toContain('/dashboard');
    expect(buildDashboardText('https://a.test/admin')).toContain('https://a.test/admin');
  });

  it('sends the link with an inline button', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    await sendDashboardLink({ TOKEN: 't' } as any, 42, 'https://a.test/admin');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.chat_id).toBe(42);
    expect(body.reply_markup.inline_keyboard[0][0].url).toBe('https://a.test/admin');
  });

  it('adds /dashboard to existing commands without dropping them', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson([{ command: 'help', description: 'Help' }]))
      .mockResolvedValueOnce(okJson(true));
    vi.stubGlobal('fetch', fetchMock);
    await ensureDashboardCommand({ TOKEN: 't' } as any);
    expect(fetchMock.mock.calls[1][0]).toContain('/setMyCommands');
    const body = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(body.commands.map((c: any) => c.command)).toEqual(['dashboard', 'help']);
  });

  it('does not call setMyCommands when /dashboard is already registered', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(okJson([{ command: 'dashboard', description: 'x' }]));
    vi.stubGlobal('fetch', fetchMock);
    await ensureDashboardCommand({ TOKEN: 't' } as any);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends no button without a URL and swallows send failures', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    await sendDashboardLink({ TOKEN: 't' } as any, 42, null);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reply_markup).toBeUndefined();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendDashboardLink({ TOKEN: 't' } as any, 42, 'https://a.test/admin')).resolves.toBeUndefined();
    errorSpy.mockRestore();
  });

  it('keeps a full command menu untouched', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ command: 'c' + i, description: 'd' }));
    const fetchMock = vi.fn().mockResolvedValueOnce(okJson(full));
    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await ensureDashboardCommand({ TOKEN: 't' } as any);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('welcome explains the bot and hides disabled features', () => {
    const full = buildWelcomeText({} as any, 'https://a.test/admin');
    expect(full).toContain('Привет');
    expect(full).toContain('AI-сводки');
    expect(full).toContain('Счётчик мата');
    expect(full).toContain('Откройте дашборд');
    expect(full).toContain('/help');
    const trimmed = buildWelcomeText({ ENABLE_SUMMARY: 'false', ENABLE_PROFANITY_ANALYSIS: false } as any, null);
    expect(trimmed).not.toContain('AI-сводки');
    expect(trimmed).not.toContain('мата');
    expect(trimmed).not.toContain('дашборд');
    expect(trimmed).toContain('Добавьте меня в группу');
  });

  it('private welcome carries dashboard and add-to-group buttons', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    await sendWelcome({ TOKEN: 't', TELEGRAM_BOT_USERNAME: 'stat_history_bot' } as any, 42, 'https://a.test/admin', true);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.reply_markup.inline_keyboard.map((row: any[]) => row[0].url)).toEqual([
      'https://a.test/admin',
      'https://t.me/stat_history_bot?startgroup=welcome',
    ]);

    await sendWelcome({ TOKEN: 't', TELEGRAM_BOT_USERNAME: 'stat_history_bot' } as any, 42, null, true);
    const noUrlBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(noUrlBody.reply_markup.inline_keyboard).toEqual([
      [{ text: '➕ Добавить в группу', url: 'https://t.me/stat_history_bot?startgroup=welcome' }],
    ]);
  });

  it('group welcome has only the dashboard button', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    await sendWelcome({ TOKEN: 't', TELEGRAM_BOT_USERNAME: 'stat_history_bot' } as any, -5, 'https://a.test/admin', false);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.text).toContain('/help');
    expect(body.reply_markup.inline_keyboard).toEqual([[{ text: '📊 Открыть дашборд', url: 'https://a.test/admin' }]]);
  });

  describe('handleUpdate routing', () => {
    const env = { TOKEN: 't', PUBLIC_URL: 'https://a.test', TELEGRAM_BOT_USERNAME: 'stat_history_bot' } as any;
    const sentTexts = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/sendMessage'))
      .map(([, init]) => JSON.parse(init.body).text as string);
    const run = async (text: string, type: string) => {
      const fetchMock = vi.fn().mockImplementation(async (url: string) =>
        okJson(String(url).endsWith('/getMyCommands') ? [] : {}));
      vi.stubGlobal('fetch', fetchMock);
      await handleUpdate({ text, date: 1, chat: { id: 7, type } }, env);
      return sentTexts(fetchMock);
    };

    it('answers /dashboard in a group', async () => {
      const texts = await run('/dashboard@stat_history_bot', 'supergroup');
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('https://a.test/admin');
    });

    it('greets on /start in private and in a group only when addressed to this bot', async () => {
      const privateTexts = await run('/start', 'private');
      expect(privateTexts).toHaveLength(1);
      expect(privateTexts[0]).toContain('Привет');
      expect(await run('/start', 'group')).toHaveLength(0);
      expect(await run('/start@other_bot', 'group')).toHaveLength(0);
      const groupTexts = await run('/start@stat_history_bot', 'supergroup');
      expect(groupTexts).toHaveLength(1);
      expect(groupTexts[0]).toContain('статистику этого чата');
    });
  });
});
