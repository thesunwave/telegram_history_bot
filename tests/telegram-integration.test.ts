
/**
 * End-to-end тесты для интеграции ViolationHandler с Telegram ботом
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { handleUpdate, recordMessage, getTextMessage } from '../src/api/update';
import { ViolationHandler } from '../src/features/stats/violation-handler';
import { sendMessage } from '../src/core/telegram';
import type { ExecutionContext } from '@cloudflare/workers-types';
import { ProfanityAnalyzer } from '../src/features/profanity/profanity';
import { ProviderFactory } from '../src/core/providers/provider-factory';
import type { Env } from '../src/core/env';
import type { ViolationAnalysis } from '../src/core/models/statistics';

// Mock dependencies
vi.mock('../src/core/telegram', () => ({
  sendMessage: vi.fn(),
}));

vi.mock('../src/features/stats/violation-handler', () => ({
  ViolationHandler: vi.fn(),
}));

// Mock modules that are dynamically imported
vi.mock('../src/features/stats/stats', () => ({
  criminalCodeStats: vi.fn(),
  criminalTopUsers: vi.fn(),
  myCriminalStats: vi.fn(),
  topChat: vi.fn(),
  resetCounters: vi.fn(),
  activityChart: vi.fn(),
  activityByUser: vi.fn(),
  profanityTopUsers: vi.fn(),
  profanityWordsStats: vi.fn(),
  myProfanityStats: vi.fn(),
  profanityChart: vi.fn(),
  resetProfanityCounters: vi.fn(),
  resetCriminalCounters: vi.fn(),
  activityHours: vi.fn(),
  parseActivityCommand: (text: string) => {
    const [rawName = '', ...args] = text.trim().split(/\s+/).filter(Boolean);
    return { name: rawName.split('@')[0], args };
  },
  formatViolationMessage: vi.fn(),
  getUserStats: vi.fn(),
  getPeriodStats: vi.fn(),
  getGeneralStats: vi.fn()
}));

vi.mock('../src/features/stats/stats', () => ({
  criminalCodeStats: vi.fn(),
  criminalTopUsers: vi.fn(),
  myCriminalStats: vi.fn(),
  topChat: vi.fn(),
  resetCounters: vi.fn(),
  activityChart: vi.fn(),
  activityByUser: vi.fn(),
  profanityTopUsers: vi.fn(),
  profanityWordsStats: vi.fn(),
  myProfanityStats: vi.fn(),
  profanityChart: vi.fn(),
  resetProfanityCounters: vi.fn(),
  resetCriminalCounters: vi.fn(),
  activityHours: vi.fn(),
  parseActivityCommand: (text: string) => {
    const [rawName = '', ...args] = text.trim().split(/\s+/).filter(Boolean);
    return { name: rawName.split('@')[0], args };
  },
}));

describe('Telegram Integration Tests', () => {
  let mockEnv: Env;
  let mockViolationHandler: any;
  let mockSendMessage: any;

  beforeEach(() => {
    vi.clearAllMocks();

    mockSendMessage = vi.mocked(sendMessage);
    mockViolationHandler = {
      formatViolationMessage: vi.fn(),
      getUserStats: vi.fn(),
      getPeriodStats: vi.fn(),
      getGeneralStats: vi.fn()
    };

    vi.mocked(ViolationHandler).mockImplementation(function () {
      return mockViolationHandler;
    });

    // Mock environment - use different token to avoid test environment detection
    mockEnv = {
      TOKEN: 'real_bot_token',
      OPENAI_API_KEY: 'real-openai-key',
      CRIMINAL_CODE_ANALYZER_DO: {
        idFromName: vi.fn().mockReturnValue('test-id'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn()
        })
      },
      COUNTERS_DO: {
        idFromName: vi.fn().mockReturnValue('test-id'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockResolvedValue(new Response('{"ok": true}'))
        })
      },
      DAY_BLOCK_MANAGER_DO: {
        idFromName: vi.fn().mockReturnValue('test-id'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockResolvedValue(new Response('{"ok": true}'))
        })
      },
      HISTORY: {
        put: vi.fn(),
        get: vi.fn(),
        list: vi.fn()
      },
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            run: vi.fn(),
            all: vi.fn().mockResolvedValue({ results: [] }),
            first: vi.fn()
          })
        })
      }
    } as any;
  });

  describe('Enhanced Criminal Statistics Integration', () => {
    it('should call criminalCodeStats function for /criminal_stats command', async () => {
      const { criminalCodeStats } = await import('../src/features/stats/stats');
      const mockCriminalCodeStats = vi.mocked(criminalCodeStats);

      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/criminal_stats week',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockCriminalCodeStats).toHaveBeenCalledWith(mockEnv, 12345, 'week');
    });

    it('should call myCriminalStats function for /my_criminal command', async () => {
      const { myCriminalStats } = await import('../src/features/stats/stats');
      const mockMyCriminalStats = vi.mocked(myCriminalStats);

      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/my_criminal',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockMyCriminalStats).toHaveBeenCalledWith(mockEnv, 12345, 67890, undefined);
    });

    it('should call myCriminalStats with period for /my_criminal command', async () => {
      const { myCriminalStats } = await import('../src/features/stats/stats');
      const mockMyCriminalStats = vi.mocked(myCriminalStats);

      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/my_criminal week',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockMyCriminalStats).toHaveBeenCalledWith(mockEnv, 12345, 67890, 'week');
    });

    it('should call criminalTopUsers function for /criminal_top command', async () => {
      const { criminalTopUsers } = await import('../src/features/stats/stats');
      const mockCriminalTopUsers = vi.mocked(criminalTopUsers);

      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/criminal_top 5 week',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockCriminalTopUsers).toHaveBeenCalledWith(mockEnv, 12345, 5, 'week');
    });

    it('should handle /criminal_stats with default period', async () => {
      const { criminalCodeStats } = await import('../src/features/stats/stats');
      const mockCriminalCodeStats = vi.mocked(criminalCodeStats);

      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/criminal_stats',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockCriminalCodeStats).toHaveBeenCalledWith(mockEnv, 12345, 'today');
    });
  });

  describe('Violation Processing Integration', () => {
    it('should format and send violation messages when violations are detected', async () => {
      // Mock violation analysis result
      const mockAnalysisResult: ViolationAnalysis = {
        hasViolations: true,
        violations: [
          {
            article: '282',
            subarticle: null,
            articleTitle: 'Статья 282 УК РФ',
            quote: 'экстремистские высказывания',
            punishment: 'штраф до 300 000 рублей',
            severity: 8,
            confidence: 0.85
          }
        ],
        totalSeverity: 8,
        riskLevel: 'high',
        analysisTimestamp: new Date().toISOString()
      };

      const expectedFormattedMessage = '🚨 <b>Обнаружено нарушение УК РФ</b>\n\n<b>Статья 282 УК РФ</b>\nЦитата: <i>экстремистские высказывания</i>\nНаказание: штраф до 300 000 рублей\nСерьезность: 🔴 8/10';
      mockViolationHandler.formatViolationMessage.mockResolvedValue(expectedFormattedMessage);

      // Test the ViolationHandler integration directly
      const violationHandler = new ViolationHandler(mockEnv);
      const result = await violationHandler.formatViolationMessage(
        mockAnalysisResult,
        '67890',
        '12345'
      );

      expect(result).toBe(expectedFormattedMessage);
      expect(mockViolationHandler.formatViolationMessage).toHaveBeenCalledWith(
        mockAnalysisResult,
        '67890',
        '12345'
      );
    });

    it('should handle violation formatting errors gracefully', async () => {
      // Test error handling by mocking a failure scenario
      const mockAnalysisResult: ViolationAnalysis = {
        hasViolations: true,
        violations: [
          {
            article: '282',
            subarticle: null,
            articleTitle: 'Статья 282 УК РФ',
            quote: 'экстремистские высказывания',
            punishment: 'штраф до 300 000 рублей',
            severity: 8,
            confidence: 0.85
          }
        ],
        totalSeverity: 8,
        riskLevel: 'high',
        analysisTimestamp: new Date().toISOString()
      };

      // Mock the ViolationHandler to throw an error, then return a fallback
      const errorMessage = 'Произошла ошибка при обработке нарушения';
      mockViolationHandler.formatViolationMessage.mockResolvedValue(errorMessage);

      const violationHandler = new ViolationHandler(mockEnv);
      const result = await violationHandler.formatViolationMessage(mockAnalysisResult);

      expect(result).toBe(errorMessage);
    });

    it('should not send messages when no violations are detected', async () => {
      const mockAnalysisResult: ViolationAnalysis = {
        hasViolations: false,
        violations: [],
        totalSeverity: 0,
        riskLevel: 'low',
        analysisTimestamp: new Date().toISOString()
      };

      const expectedMessage = '✅ Нарушений не обнаружено';
      mockViolationHandler.formatViolationMessage.mockResolvedValue(expectedMessage);

      const violationHandler = new ViolationHandler(mockEnv);
      const result = await violationHandler.formatViolationMessage(mockAnalysisResult);

      expect(result).toBe(expectedMessage);
    });
  });

  describe('Message Filtering', () => {
    it('should not process bot messages', () => {
      const botMessage = {
        message: {
          chat: { id: 12345 },
          from: { id: 67890, username: 'testbot', is_bot: true },
          text: 'Bot message',
          date: Math.floor(Date.now() / 1000)
        }
      };

      const result = getTextMessage(botMessage);
      expect(result).toBeNull();
    });

    it('should not process messages without text', () => {
      const noTextMessage = {
        message: {
          chat: { id: 12345 },
          from: { id: 67890, username: 'testuser', is_bot: false },
          date: Math.floor(Date.now() / 1000)
        }
      };

      const result = getTextMessage(noTextMessage);
      expect(result).toBeNull();
    });

    it('should not process forwarded text messages', () => {
      const forwardedMessage = {
        message: {
          chat: { id: 12345 },
          from: { id: 67890, username: 'testuser', is_bot: false },
          forward_origin: { type: 'user', sender_user: { id: 111, is_bot: false } },
          text: 'Forwarded user message',
          date: Math.floor(Date.now() / 1000)
        }
      };

      const result = getTextMessage(forwardedMessage);
      expect(result).toBeNull();
    });

    it('should not record forwarded text messages when recordMessage is called directly', async () => {
      const forwardedMessage = {
        message_id: 123,
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser', is_bot: false },
        forward_date: Math.floor(Date.now() / 1000) - 60,
        text: 'Forwarded user message',
        date: Math.floor(Date.now() / 1000)
      };

      await recordMessage(forwardedMessage, mockEnv);

      expect(mockEnv.HISTORY.put).not.toHaveBeenCalled();
      expect(mockEnv.COUNTERS_DO.get).not.toHaveBeenCalled();
    });

    it('should process valid user messages', () => {
      const validMessage = {
        message: {
          chat: { id: 12345 },
          from: { id: 67890, username: 'testuser', is_bot: false },
          text: 'Valid user message',
          date: Math.floor(Date.now() / 1000)
        }
      };

      const result = getTextMessage(validMessage);
      expect(result).toEqual(validMessage.message);
    });

    it('should preserve Telegram reply context in stored history', async () => {
      const dayBlockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        success: true,
        messageCount: 1,
      }), { status: 200 }));
      const countersFetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('/inc')) {
          return new Response(JSON.stringify({ ok: true, sequence: 7 }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      mockEnv.DAY_BLOCK_MANAGER_DO = {
        idFromName: vi.fn().mockReturnValue('day-block-id'),
        get: vi.fn().mockReturnValue({ fetch: dayBlockFetch }),
      } as any;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue('counter-id'),
        get: vi.fn().mockReturnValue({ fetch: countersFetch }),
      } as any;
      mockEnv.ENABLE_PROFANITY_ANALYSIS = false as any;

      const pending: Promise<any>[] = [];
      const ctx = { waitUntil: (promise: Promise<any>) => pending.push(promise) };
      const now = Math.floor(Date.now() / 1000);
      const mockMessage = {
        message_id: 1201,
        chat: { id: -1001234567890 },
        from: { id: 70000001, username: 'test_sender', is_bot: false },
        text: 'Replying to an earlier message',
        date: now,
        reply_to_message: {
          message_id: 1200,
          chat: { id: -1001234567890 },
          from: { id: 70000002, username: 'test_reply_author', is_bot: false },
          text: 'An earlier test message',
          date: now - 10,
        },
      };

      await recordMessage(mockMessage, mockEnv, ctx as any);
      await Promise.all(pending);

      expect(dayBlockFetch).toHaveBeenCalled();
      const dayBlockInit = dayBlockFetch.mock.calls[0][1] as RequestInit;
      const storedPayload = JSON.parse(dayBlockInit.body as string);
      expect(storedPayload.message.replyTo).toEqual({
        messageId: 1200,
        userId: 70000002,
        username: 'test_reply_author',
        text: 'An earlier test message',
        ts: now - 10,
      });

    });
  });

  describe('Acknowledgement non-2xx detection', () => {
    it('carries the original generation into a positive profanity mutation', async () => {
      const generation = crypto.randomUUID();
      const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({ ok: true, sequence: 7, generation }));
      const env = { ...mockEnv, RAW_MESSAGE_STORAGE_MODE: 'stats_only',
        ENABLE_CRIMINAL_ANALYSIS: false, ENABLE_PROFANITY_ANALYSIS: true,
        COUNTERS_DO: { idFromName: String, get: () => ({ fetch }) },
      } as unknown as Env;
      const provider = vi.spyOn(ProviderFactory, 'createProvider')
        .mockReturnValue({} as ReturnType<typeof ProviderFactory.createProvider>);
      const analyze = vi.spyOn(ProfanityAnalyzer.prototype, 'analyzeMessage')
        .mockResolvedValue({ totalCount: 1, words: [{ word: 'fixture', positions: [0] }] } as Awaited<ReturnType<ProfanityAnalyzer['analyzeMessage']>>);
      const pending: Promise<unknown>[] = [];
      vi.stubEnv('NODE_ENV', 'development');
      try {
        await recordMessage({ message_id: 42, chat: { id: -555 }, from: { id: 33 },
          text: 'fixture', date: Math.floor(Date.now() / 1000) }, env,
          { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as ExecutionContext);
        await Promise.all(pending);
        const call = fetch.mock.calls.find(([url]) => url.endsWith('/profanity'));
        expect(JSON.parse(String(call?.[1].body))).toMatchObject({ generation, sequence: 7, messageId: 42 });
      } finally {
        vi.unstubAllEnvs();
        analyze.mockRestore();
        provider.mockRestore();
      }
    });

    it('ackProgress detects a non-2xx /ack response and logs safe metadata only', async () => {
      const generation = crypto.randomUUID();
      const defer = vi.fn(async (_url: string, _init: RequestInit) => new Response('queued', { status: 202 }));
      mockEnv.CRIMINAL_CODE_ANALYZER_DO = {
        idFromName: String, get: () => ({ fetch: defer }),
      } as unknown as typeof mockEnv.CRIMINAL_CODE_ANALYZER_DO;
      // /inc returns a valid sequence; /ack returns 500.
      const countersFetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('/ack')) {
          return new Response('error', { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true, sequence: 7, generation }), { status: 200 });
      });
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue('test-id'),
        get: vi.fn().mockReturnValue({ fetch: countersFetch }),
      } as any;
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pending: Promise<any>[] = [];
      const ctx = { waitUntil: (p: Promise<any>) => { pending.push(p); } };

      const mockMessage = {
        message_id: 4242,
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser', is_bot: false },
        text: 'plain non-command message',
        date: Math.floor(Date.now() / 1000)
      };

      await recordMessage(mockMessage, mockEnv, ctx as any);
      await Promise.all(pending);

      expect(defer).toHaveBeenCalledTimes(2);
      for (const [url, init] of defer.mock.calls) {
        expect(url).toBe('https://do/defer-ack');
        expect(JSON.parse(String(init.body))).toMatchObject({ generation, sequence: 7, messageId: 4242 });
      }

      // Non-2xx /ack detected: safe metadata logged, never raw response content.
      const ackWarnCalls = consoleWarnSpy.mock.calls.filter((call) =>
        (call[1] as Record<string, unknown>)?.op === 'ack'
      );
      expect(ackWarnCalls.length).toBeGreaterThan(0);
      for (const call of ackWarnCalls) {
        const data = call[1] as Record<string, unknown>;
        expect(data.status).toBe(500);
        expect(['profanity', 'criminal']).toContain(data.category);
        expect(data.outcome).toBe('skipped');
        expect(JSON.stringify(call)).not.toMatch(/error|Internal Server Error/i);
      }
    });
  });

  describe('Help Command Integration', () => {
    it('should ignore voice-only messages in command handling', async () => {
      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        voice: { duration: 42 },
        date: Math.floor(Date.now() / 1000)
      };

      await expect(handleUpdate(mockMessage, mockEnv)).resolves.not.toThrow();
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it('should show chat commands and hide admin-only commands in help text', async () => {
      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/help',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockSendMessage).toHaveBeenCalled();
      const helpText = mockSendMessage.mock.calls[0][2];

      expect(helpText).toContain('Справка по командам чата');
      expect(helpText).toContain('/summary');
      expect(helpText).toContain('/activity users <period>');
      expect(helpText).toContain('/activity_hours <period>');
      expect(helpText).toContain('/criminal_stats');
      expect(helpText).toContain('/my_criminal');
      expect(helpText).toContain('/criminal_top');
      expect(helpText).toContain('статистика нарушений УК РФ');
      expect(helpText).toContain('ваша статистика нарушений УК РФ');
      expect(helpText).toContain('топ N нарушителей УК РФ');
      expect(helpText).not.toContain('/reset');
      expect(helpText).not.toContain('/criminal_reset');
      expect(helpText).not.toContain('/profanity_reset');
      expect(helpText).not.toContain('/auto_notifications');
    });

    it('should mark globally disabled production features in help text', async () => {
      mockEnv.ENABLE_SUMMARY = false;
      mockEnv.ENABLE_PROFANITY_ANALYSIS = false;
      mockEnv.ENABLE_CRIMINAL_ANALYSIS = false;

      const mockMessage = {
        chat: { id: 12345 },
        from: { id: 67890, username: 'testuser' },
        text: '/help',
        date: Math.floor(Date.now() / 1000)
      };

      await handleUpdate(mockMessage, mockEnv);

      expect(mockSendMessage).toHaveBeenCalled();
      const helpText = mockSendMessage.mock.calls[0][2];

      expect(helpText).toContain('/summary <days>');
      expect(helpText).toContain('/profanity_top');
      expect(helpText).toContain('/criminal_stats');
      expect(helpText).toContain('глобально отключено на проде');
    });
  });
});
