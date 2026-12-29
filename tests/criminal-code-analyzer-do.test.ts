import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRealD1 } from './helpers/real-d1';
import { CriminalCodeAnalyzerDO } from '../src/durable-objects/criminal-code-analyzer-do';
import type { CriminalAnalysisResult } from '../src/core/env';
import type { CriminalPrefilterReason } from '../src/features/criminal/prefilter';
import { ProviderFactory } from "../src/core/providers/provider-factory";
import { Logger } from '../src/core/logger';
import { resetChatSettingsCache } from '../src/core/chat-settings';
import { deferCriminalResult, drainCriminalResults } from '../src/features/criminal/result-queue';
import { buildContextMessages } from "../src/features/criminal/analyzer/context-messages";
import { evaluateFinalJudgeMeaning, isQuoteGroundedInTarget, isUsefulFinalJudgeReference, selectFinalJudgeReferences } from "../src/features/criminal/analyzer/legal-references";
import { buildSemanticPrefilterPayload, buildSemanticPrefilterSystemPrompt, normalizeSemanticPrefilterResult } from "../src/features/criminal/analyzer/semantic-prefilter";

// Mock Logger
vi.mock("../src/core/logger", () => ({
  Logger: {
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock ProviderFactory
vi.mock("../src/core/providers/provider-factory", () => ({
  ProviderFactory: {
    createProvider: vi.fn().mockReturnValue({
      getProviderInfo: vi.fn().mockReturnValue({ name: "mock", model: "mock" }),
      validateConfig: vi.fn(),
      analyzeCriminalCode: vi.fn().mockResolvedValue({
        hasViolations: true,
        violations: [{
          article: "282",
          subarticle: null,
          articleTitle: "Возбуждение ненависти либо вражды",
          quote: "Призываю к насилию против определенной группы людей",
          punishment: "Штраф до 300 000 рублей",
          severity: 5,
          confidence: 0.9,
          decision: "violation",
          evidence: {
            subject: "author",
            object: "group",
            intent: "incitement",
            contextSummary: "direct call",
            whyNotBenign: "not a joke"
          }
        }],
        totalSeverity: 5,
        riskLevel: "high",
        analysisTimestamp: Date.now()
      })
    })
  }
}));

vi.mock("../src/core/providers/provider-init", () => ({
  ProviderInitializer: {
    initialize: vi.fn().mockResolvedValue({
      analyzeCriminalCode: vi.fn().mockResolvedValue({
        hasViolations: true,
        violations: [
          {
            article: "282",
            description: "Экстремистская деятельность",
            severity: "high",
            confidence: 0.85,
            context: "призывы к насилию"
          }
        ],
        riskLevel: "high",
        confidence: 0.85
      })
    })
  }
}));

// Mock Durable Object state
const createMockState = () => ({
  blockConcurrencyWhile: vi.fn((fn: () => Promise<any>) => fn()),
  storage: {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(),
  },
});

// Mock environment
const createMockEnv = () => ({
  CRIMINAL_CACHE: {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(),
  },
  HISTORY: {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(),
  },
  DB: {
    prepare: vi.fn().mockReturnValue((() => {
      const statement = {
        run: vi.fn().mockResolvedValue({ success: true }),
        all: vi.fn().mockResolvedValue({ results: [] }),
        first: vi.fn(),
      };
      return { bind: vi.fn((scope?: unknown) => {
        statement.first.mockResolvedValue(String(scope).startsWith("chat:")
          ? { settings_json: null, chat_json: null } : null);
        return statement;
      }) };
    })()),
  },
  COUNTERS_DO: {
    idFromName: vi.fn().mockReturnValue("test-id"),
    get: vi.fn().mockReturnValue({
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
    })
  },
  SUMMARY_PROVIDER: "openai",
  OPENAI_API_KEY: "test-key",
  DEBUG_LOGS: "true",
});

function createTransactionalStorage(initial: Map<string, unknown> = new Map()) {
  const data = initial;
  let alarm: number | null = null;
  const storage: any = {
    get: vi.fn(async (key: string) => data.get(key)),
    put: vi.fn(async (key: string, value: unknown) => { data.set(key, structuredClone(value)); }),
    delete: vi.fn(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      return keys.reduce((removed, item) => removed + (data.delete(item) ? 1 : 0), 0);
    }),
    deleteAll: vi.fn(async () => { data.clear(); }),
    list: vi.fn(async ({ prefix = '', limit = Number.MAX_SAFE_INTEGER }: {
      prefix?: string; limit?: number;
    } = {}) => new Map(
      [...data].filter(([key]) => key.startsWith(prefix)).sort().slice(0, limit),
    )),
    getAlarm: vi.fn(async () => alarm),
    setAlarm: vi.fn(async (at: number) => { alarm = at; }),
    deleteAlarm: vi.fn(async () => { alarm = null; }),
    transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => {
      const snapshot = new Map(data);
      const alarmSnapshot = alarm;
      const restore = () => {
        data.clear();
        for (const [key, value] of snapshot) data.set(key, value);
        alarm = alarmSnapshot;
      };
      const tx = {
        get: storage.get,
        put: storage.put,
        delete: storage.delete,
        getAlarm: storage.getAlarm,
        setAlarm: storage.setAlarm,
        rollback: restore,
      };
      try {
        return await run(tx);
      } catch (error) {
        restore();
        throw error;
      }
    }),
  };
  return { data, storage, getAlarm: () => alarm };
}

describe("CriminalCodeAnalyzerDO", () => {
  let analyzer: CriminalCodeAnalyzerDO;
  let mockState: any;
  let mockEnv: any;

  beforeEach(() => {
    vi.clearAllMocks();
    (ProviderFactory.createProvider as any).mockReturnValue({
      getProviderInfo: vi.fn().mockReturnValue({ name: "mock", model: "mock" }),
      validateConfig: vi.fn(),
      analyzeCriminalCode: vi.fn().mockResolvedValue({
        hasViolations: true,
        violations: [{
          article: "282",
          subarticle: null,
          articleTitle: "Возбуждение ненависти либо вражды",
          quote: "Призываю к насилию против определенной группы людей",
          punishment: "Штраф до 300 000 рублей",
          severity: 5,
          confidence: 0.9,
          decision: "violation",
          evidence: {
            subject: "author",
            object: "group",
            intent: "incitement",
            contextSummary: "direct call",
            whyNotBenign: "not a joke"
          }
        }],
        totalSeverity: 5,
        riskLevel: "high",
        analysisTimestamp: Date.now()
      })
    });
    mockState = createMockState();
    mockEnv = createMockEnv();
    analyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  describe("initialization", () => {
    it("should initialize successfully", () => {
      expect(analyzer).toBeDefined();
      expect(analyzer).toBeInstanceOf(CriminalCodeAnalyzerDO);
    });
  });

  it('does not increment profanity via criminal prefilter when the owner disables profanity', async () => {
    mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
    mockEnv.DB.prepare = vi.fn(() => ({
      bind: vi.fn(() => ({ first: vi.fn(async () => ({ settings_json: JSON.stringify({
        version: 1, storageMode: 'history', criminalEnabled: true, profanityEnabled: false,
      }) })) })),
    }));
    const counterFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    mockEnv.COUNTERS_DO = {
      idFromName: vi.fn().mockReturnValue('test-id'),
      get: vi.fn().mockReturnValue({ fetch: counterFetch }),
    };
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const response = await instance.fetch(new Request('https://do/enqueue', {
      method: 'POST',
      body: JSON.stringify({ text: 'хуй', chatId: 12345, userId: 67890,
        messageId: 123, day: '2026-10-16', sequence: 1 }),
    }));
    expect(response.status).toBe(200);
    const paths = counterFetch.mock.calls.map(([url]: any[]) => new URL(String(url)).pathname);
    expect(paths).not.toContain('/profanity');
  });

  it('honors the legacy deployment profanity flag when a saved settings row lacks its toggle', async () => {
    mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
    mockEnv.ENABLE_PROFANITY_ANALYSIS = false;
    const first = vi.fn(async () => ({ settings_json: JSON.stringify({
      version: 1, summary: { enabled: false, provider: 'cloudflare' },
    }) }));
    mockEnv.DB.prepare = vi.fn(() => ({ bind: vi.fn(() => ({ first })) }));
    const counterFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    mockEnv.COUNTERS_DO = {
      idFromName: vi.fn().mockReturnValue('test-id'),
      get: vi.fn().mockReturnValue({ fetch: counterFetch }),
    };
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const response = await instance.fetch(new Request('https://do/enqueue', {
      method: 'POST', body: JSON.stringify({ text: 'хуй', chatId: 12345,
        userId: 67890, messageId: 234, day: '2026-10-16', sequence: 2 }),
    }));
    expect(response.status).toBe(200);
    const events = counterFetch.mock.calls.map(([url, options]: any[]) => ({
      path: new URL(String(url)).pathname,
      body: JSON.parse((options as RequestInit).body as string),
    }));
    expect(events.some(({ path }) => path === '/profanity')).toBe(false);
    expect(events.some(({ path, body }) => path === '/ack' &&
      body.category === 'profanity' && body.outcome === 'skipped')).toBe(true);
    expect(first).toHaveBeenCalledTimes(2); // analyzer gate + one profanity decision
  });

  it('reads profanity consent only once when a non-profane message produces zero', async () => {
    mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
    const first = vi.fn(async () => ({ settings_json: JSON.stringify({
      version: 1, storageMode: 'history', criminalEnabled: true, profanityEnabled: true,
    }) }));
    mockEnv.DB.prepare = vi.fn(() => ({ bind: vi.fn(() => ({ first })) }));
    const counterFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    mockEnv.COUNTERS_DO = {
      idFromName: vi.fn().mockReturnValue('test-id'),
      get: vi.fn().mockReturnValue({ fetch: counterFetch }),
    };
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const response = await instance.fetch(new Request('https://do/enqueue', {
      method: 'POST', body: JSON.stringify({ text: 'привет', chatId: 12345,
        userId: 67890, messageId: 235, day: '2026-10-16', sequence: 3 }),
    }));
    expect(response.status).toBe(200);
    const events = counterFetch.mock.calls.map(([url, options]: any[]) => ({
      path: new URL(String(url)).pathname,
      body: JSON.parse((options as RequestInit).body as string),
    }));
    expect(events.some(({ path, body }) => path === '/ack' &&
      body.category === 'profanity' && body.outcome === 'zero')).toBe(true);
    // analyzer gate + one combined owner/chat consent query
    expect(first).toHaveBeenCalledTimes(2);
  });

  it('drops queued message text when owner disables criminal analysis before the alarm', async () => {
    const queue = [{
      text: 'PRIVATE_SENTINEL', chatId: 12345, messageId: 991,
      userId: 55, day: '2026-10-16', sequence: 4, ts: 1792100000,
      enqueuedAt: Date.now(), reasons: ['semantic_prefilter'],
    }];
    const storage = new Map<string, any>([['criminal_analysis_queue', queue]]);
    mockState.storage = {
      get: vi.fn(async (key: string) => storage.get(key)),
      put: vi.fn(async (key: string, value: unknown) => { storage.set(key, value); }),
      setAlarm: vi.fn(async () => {}),
    };
    mockEnv.DB.prepare = vi.fn(() => ({
      bind: vi.fn(() => ({ first: vi.fn(async () => ({
        settings_json: JSON.stringify({ version: 1, storageMode: 'stats_only', criminalEnabled: false }),
      })) })),
    }));
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const pref = vi.spyOn(instance as any, 'runSemanticPrefilterBatch');
    await instance.alarm();
    expect(storage.get('criminal_analysis_queue')).toEqual([]);
    expect(pref).not.toHaveBeenCalled();
    expect(mockEnv.COUNTERS_DO.get).toHaveBeenCalled();
    const response = await instance.fetch(new Request('https://do/enqueue', {
      method: 'POST', body: JSON.stringify(queue[0]),
    }));
    expect(response.status).toBe(409);
  });

  it('drops queued message text when the chat turns criminal analysis off before the alarm', async () => {
    const queue = [{
      text: 'PRIVATE_SENTINEL', chatId: 12345, messageId: 992,
      userId: 55, day: '2026-10-16', sequence: 5, ts: 1792100000,
      enqueuedAt: Date.now(), reasons: ['semantic_prefilter'],
    }];
    const storage = new Map<string, any>([['criminal_analysis_queue', queue]]);
    mockState.storage = {
      get: vi.fn(async (key: string) => storage.get(key)),
      put: vi.fn(async (key: string, value: unknown) => { storage.set(key, value); }),
      setAlarm: vi.fn(async () => {}),
    };
    const rows: Record<string, unknown> = {
      global: { version: 1, storageMode: 'history', criminalEnabled: true },
      'chat:12345': { version: 1, criminalEnabled: false },
    };
    mockEnv.DB.prepare = vi.fn(() => ({
      bind: vi.fn((scope: string) => ({ first: vi.fn(async () => (
        scope.startsWith('chat:') ? { settings_json: JSON.stringify(rows.global), chat_json: JSON.stringify(rows[scope]) }
          : rows[scope] ? { settings_json: JSON.stringify(rows[scope]) } : null
      )) })),
    }));
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const pref = vi.spyOn(instance as any, 'runSemanticPrefilterBatch');
    await instance.alarm();
    expect(storage.get('criminal_analysis_queue')).toEqual([]);
    expect(pref).not.toHaveBeenCalled();
  });

  it('stops before spending AI budget when erasure wins during profanity recording', async () => {
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const task = { text: 'fixture', chatId: 12345, messageId: 1, userId: 55, day: '2026-10-16',
      sequence: 1, ts: 1792100000, enqueuedAt: Date.now(), reasons: ['semantic_prefilter'] };
    mockState.storage.get.mockResolvedValue([task]);
    vi.spyOn(instance as any, 'buildContextInput').mockResolvedValue({});
    vi.spyOn(instance as any, 'runSemanticPrefilterBatch')
      .mockResolvedValue(new Map([['0', { shouldAnalyze: true }]]));
    vi.spyOn(instance as any, 'recordProfanityCountersFromAnalysis').mockImplementation(async () => {
      await instance.fetch(new Request('https://do/forget', { method: 'POST' }));
      return null;
    });
    const budget = vi.spyOn(instance as any, 'canSpendFinalAnalysisRequest').mockResolvedValue(false);
    await instance.alarm();
    expect(budget).not.toHaveBeenCalled();
  });

  it('keeps new work enqueued while the alarm waits for the policy read', async () => {
    const task = { text: 'fixture', chatId: 12345, messageId: 1, userId: 55, day: '2026-10-16',
      sequence: 1, ts: 1792100000, enqueuedAt: Date.now(), reasons: ['semantic_prefilter'] };
    const storage = new Map<string, unknown>([['criminal_analysis_queue', [task]]]);
    mockState.storage.get.mockImplementation(async (key: string) => structuredClone(storage.get(key)));
    mockState.storage.put.mockImplementation(async (key: string, value: unknown) => storage.set(key, value));
    mockState.storage.setAlarm = vi.fn();
    mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = '1';
    mockEnv.CRIMINAL_QUEUE_ASYNC_FLUSH_ENABLED = true;
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const later = { ...task, messageId: 2, sequence: 2 };
    vi.spyOn(instance as any, 'isAnalysisAllowed').mockImplementationOnce(async () => {
      // The alarm is suspended on a non-storage await. A concurrent enqueue persists a new tail.
      storage.set('criminal_analysis_queue', [task, later]);
      return true;
    });
    vi.spyOn(instance as any, 'buildContextInput').mockResolvedValue({});
    vi.spyOn(instance as any, 'runSemanticPrefilterBatch').mockResolvedValue(new Map());
    await instance.alarm();
    expect(storage.get('criminal_analysis_queue')).toEqual([later]);
    expect(mockState.storage.setAlarm).toHaveBeenCalled();
  });

  it('reports both unresolved outcomes when preparation fails and retries a lost ack only', async () => {
    const task = { text: 'fixture', chatId: 12345, messageId: 1, userId: 55, day: '2026-10-16',
      sequence: 1, ts: 1792100000, enqueuedAt: Date.now(), reasons: ['semantic_prefilter'] };
    mockState.storage.get.mockResolvedValue([task]);
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    const prepare = vi.spyOn(instance as any, 'buildContextInput').mockRejectedValue(new Error('private'));
    const send = vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValue(new Response('ok'));
    mockEnv.COUNTERS_DO.get.mockReturnValue({ fetch: send });
    await instance.alarm();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map(([url, init]) => [url, JSON.parse(init.body).category,
      JSON.parse(init.body).outcome])).toEqual([
      ['https://do/ack', 'criminal', 'failed'],
      ['https://do/ack', 'criminal', 'failed'],
      ['https://do/ack', 'profanity', 'failed'],
    ]);
    expect(send.mock.calls[0][1].body).toBe(send.mock.calls[1][1].body);
    expect(send.mock.calls[0][1].body).not.toContain('fixture');
  });

  it('does not write anything back when /forget runs during an alarm flush', async () => {
    const queue = [1, 2].map((messageId) => ({
      text: 'PRIVATE_SENTINEL', chatId: 12345, messageId,
      userId: 55, day: '2026-10-16', sequence: messageId, ts: 1792100000,
      enqueuedAt: Date.now(), reasons: ['semantic_prefilter'],
    }));
    const storage = new Map<string, any>([['criminal_analysis_queue', queue]]);
    mockState.storage = {
      get: vi.fn(async (key: string) => storage.get(key)),
      put: vi.fn(async (key: string, value: unknown) => { storage.set(key, value); }),
      setAlarm: vi.fn(async () => {}),
      deleteAlarm: vi.fn(async () => {}),
      deleteAll: vi.fn(async () => { storage.clear(); }),
    };
    mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = '1';
    const rows: Record<string, unknown> = {
      global: { version: 1, storageMode: 'history', criminalEnabled: true },
      'chat:12345': { version: 1, criminalEnabled: true },
    };
    mockEnv.DB.prepare = vi.fn(() => ({
      bind: vi.fn((scope: string) => ({ first: vi.fn(async () => (
        scope.startsWith('chat:') ? { settings_json: JSON.stringify(rows.global), chat_json: JSON.stringify(rows[scope]) }
          : rows[scope] ? { settings_json: JSON.stringify(rows[scope]) } : null
      )) })),
    }));
    const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
    vi.spyOn(instance as any, 'buildContextInput').mockResolvedValue({});
    vi.spyOn(instance as any, 'runSemanticPrefilterBatch').mockImplementation(async () => {
      const response = await instance.fetch(new Request('https://do/forget', { method: 'POST' }));
      expect(response.status).toBe(200);
      return new Map();
    });
    const profanity = vi.spyOn(instance as any, 'recordProfanityCountersFromAnalysis');
    const store = vi.spyOn(instance as any, 'storeViolations');

    await instance.alarm();

    expect(storage.has('criminal_analysis_queue')).toBe(false);
    expect(profanity).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  describe("analyze endpoint", () => {
    it("should analyze text for criminal code violations", async () => {
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      const result = await response.json() as CriminalAnalysisResult;

      expect(response.status).toBe(200);
      expect(result.hasViolations).toBe(true);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0].article).toBe("282");
      expect(result.riskLevel).toBe("high");
    });

    it("should validate required fields", async () => {
      const invalidRequest = {
        text: "", // Empty text
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(invalidRequest),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(400);
    });

    it("should handle missing chatId", async () => {
      const invalidRequest = {
        text: "Test text",
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(invalidRequest),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(400);
    });

    it("should use cache when available", async () => {
      const text = "Test text for caching";
      const cachedResult = {
        textHash: "test-hash",
        result: {
          hasViolations: false,
          violations: [],
          totalSeverity: 0,
          riskLevel: "low",
          analysisTimestamp: Date.now()
        },
        createdAt: Date.now()
      };

      mockEnv.HISTORY.get.mockResolvedValue(cachedResult);

      // Mock provider for this test to return no violations
      const cacheTestProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "mock", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCode: vi.fn().mockResolvedValue({
          hasViolations: false,
          violations: [],
          totalSeverity: 0,
          riskLevel: "low",
          analysisTimestamp: Date.now()
        })
      };
      
      ProviderFactory.createProvider = vi.fn().mockResolvedValue(cacheTestProvider);
      
      // Create new analyzer instance for this test
      const cacheAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      const requestBody = {
        text,
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await cacheAnalyzer.fetch(request);
      const result = await response.json() as CriminalAnalysisResult;

      expect(response.status).toBe(200);
      expect(result.hasViolations).toBe(false);
      expect(mockEnv.HISTORY.get).toHaveBeenCalled();
    });

    it("should heal cached analysis results that are missing analysisTimestamp (KV branch)", async () => {
      const text = "Test text for cache healing (KV)";
      const cachedResult = {
        textHash: "test-hash",
        result: {
          hasViolations: true,
          violations: [{
            article: "282",
            subarticle: null,
            articleTitle: "Возбуждение ненависти либо вражды",
            quote: "Призываю к насилию против определенной группы людей",
            punishment: "Штраф до 300 000 рублей",
            severity: 5,
            confidence: 0.9,
            decision: "violation",
          }],
          totalSeverity: 5,
          riskLevel: "high",
          // analysisTimestamp intentionally omitted: simulates a pre-fix malformed cached entry
        },
        createdAt: Date.now(),
      };

      mockEnv.HISTORY.get.mockResolvedValue(cachedResult);

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify({ text, chatId: 12345, userId: 67890, messageId: 111 }),
        headers: { "Content-Type": "application/json" },
      });

      const before = Date.now();
      const response = await analyzer.fetch(request);
      const result = await response.json() as CriminalAnalysisResult;

      expect(response.status).toBe(200);
      expect(result.hasViolations).toBe(true);
      expect(typeof result.analysisTimestamp).toBe("number");
      expect(Number.isFinite(result.analysisTimestamp)).toBe(true);
      expect(result.analysisTimestamp).toBeGreaterThanOrEqual(before);
      expect(result.analysisTimestamp).toBeLessThanOrEqual(Date.now());
      expect(mockEnv.HISTORY.get).toHaveBeenCalled();
    });

    it("should heal cached analysis results that are missing analysisTimestamp (D1 branch)", async () => {
      const text = "Test text for cache healing (D1)";
      const malformedStoredResult: CriminalAnalysisResult = {
        hasViolations: false,
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        // analysisTimestamp intentionally omitted: simulates a pre-fix malformed cached row
      } as any;

      // KV miss, so the D1 fallback branch is exercised
      mockEnv.HISTORY.get.mockResolvedValue(null);
      const insertSpy = vi.fn().mockResolvedValue({ success: true });
      const allSpy = vi.fn().mockResolvedValue({ results: [] });
      const cacheRow = { analysis_result: JSON.stringify(malformedStoredResult) };
      mockEnv.DB.prepare = vi.fn().mockImplementation((query: string) => ({
        bind: vi.fn().mockReturnValue({
          run: insertSpy,
          all: allSpy,
          first: vi.fn().mockResolvedValue(
            query.includes("SELECT analysis_result FROM criminal_analysis_cache") ? cacheRow : null
          ),
        }),
      }));

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify({ text, chatId: 12345, userId: 67890, messageId: 111 }),
        headers: { "Content-Type": "application/json" },
      });

      const before = Date.now();
      const response = await analyzer.fetch(request);
      const result = await response.json() as CriminalAnalysisResult;

      expect(response.status).toBe(200);
      expect(typeof result.analysisTimestamp).toBe("number");
      expect(Number.isFinite(result.analysisTimestamp)).toBe(true);
      expect(result.analysisTimestamp).toBeGreaterThanOrEqual(before);
      expect(result.analysisTimestamp).toBeLessThanOrEqual(Date.now());

      // The healed entry is written back to KV (so the malformed shape does not survive the read).
      const kvPutCall = mockEnv.HISTORY.put.mock.calls.find((call: any[]) =>
        typeof call[0] === "string" && call[0].startsWith("criminal_cache:")
      );
      expect(kvPutCall).toBeDefined();
      const written = JSON.parse(kvPutCall[1]);
      expect(typeof written.result.analysisTimestamp).toBe("number");
      expect(Number.isFinite(written.result.analysisTimestamp)).toBe(true);
    });

    it("should normalize analysisTimestamp when the provider omits it on the success path", async () => {
      const text = "Призываю к насилию против определенной группы людей";
      (ProviderFactory.createProvider as any).mockReturnValue({
        getProviderInfo: vi.fn().mockReturnValue({ name: "mock", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCode: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "282",
            subarticle: null,
            articleTitle: "Возбуждение ненависти либо вражды",
            quote: "Призываю к насилию против определенной группы людей",
            punishment: "Штраф до 300 000 рублей",
            severity: 5,
            confidence: 0.9,
            decision: "violation",
          }],
          totalSeverity: 5,
          riskLevel: "high",
          // analysisTimestamp intentionally omitted: simulates an OpenAI/Cloudflare provider
          // success path that did not set the field
        }),
      });
      // Fresh analyzer so its lazy initialize() picks up the malformed provider mock
      const healAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      mockEnv.HISTORY.get.mockResolvedValue(null);

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify({ text, chatId: 12345, userId: 67890, messageId: 111, forceRefresh: true }),
        headers: { "Content-Type": "application/json" },
      });

      const before = Date.now();
      const response = await healAnalyzer.fetch(request);
      const result = await response.json() as CriminalAnalysisResult;

      expect(response.status).toBe(200);
      expect(result.hasViolations).toBe(true);
      expect(typeof result.analysisTimestamp).toBe("number");
      expect(Number.isFinite(result.analysisTimestamp)).toBe(true);
      expect(result.analysisTimestamp).toBeGreaterThanOrEqual(before);
      expect(result.analysisTimestamp).toBeLessThanOrEqual(Date.now());

      // The normalized result (with analysisTimestamp) is persisted into the cache, not the malformed shape.
      const kvPutCall = mockEnv.HISTORY.put.mock.calls.find((call: any[]) =>
        typeof call[0] === "string" && call[0].startsWith("criminal_cache:")
      );
      expect(kvPutCall).toBeDefined();
      const written = JSON.parse(kvPutCall[1]);
      expect(typeof written.result.analysisTimestamp).toBe("number");
      expect(Number.isFinite(written.result.analysisTimestamp)).toBe(true);
    });

    it("should persist caller-provided source timestamp for violations", async () => {
      const sourceTs = 1700000000;
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111,
        username: "testuser",
        day: "2023-11-14",
        ts: sourceTs,
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      // Find the INSERT INTO criminal_violations bind call (20 args) — skip
      // earlier cache lookup/insert calls which have fewer arguments.
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_ts = insertCall[insertCall.length - 1];
      const violation_day = insertCall[insertCall.length - 2];
      expect(violation_ts).toBe(sourceTs);
      expect(violation_day).toBe("2023-11-14");
    });

    it("should derive violation day from valid ts when caller day mismatches", async () => {
      // 1700000000 == 2023-11-14T22:13:20Z; the mismatched caller day must not win.
      const sourceTs = 1700000000;
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111,
        username: "testuser",
        day: "2024-01-01",
        ts: sourceTs,
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_ts = insertCall[insertCall.length - 1];
      const violation_day = insertCall[insertCall.length - 2];
      expect(violation_ts).toBe(sourceTs);
      expect(violation_day).toBe("2023-11-14");

      const countersFetch = mockEnv.COUNTERS_DO.get.mock.results[0].value.fetch;
      const countersPayload = JSON.parse(countersFetch.mock.calls[0][1].body as string);
      expect(countersPayload.day).toBe("2023-11-14");
    });

    it("should fall back to processing time when analyze request has no timestamp", async () => {
      const before = Math.floor(Date.now() / 1000);
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111,
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_ts = insertCall[insertCall.length - 1];
      expect(violation_ts).toBeGreaterThanOrEqual(before);
    });

    it("should keep caller day when ts is missing or invalid", async () => {
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111,
        username: "testuser",
        day: "2024-01-01",
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_day = insertCall[insertCall.length - 2];
      expect(violation_day).toBe("2024-01-01");
    });

    it("should persist ts=0 as epoch zero with day 1970-01-01", async () => {
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111,
        username: "testuser",
        day: "2024-06-15",
        ts: 0,
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_ts = insertCall[insertCall.length - 1];
      const violation_day = insertCall[insertCall.length - 2];
      expect(violation_ts).toBe(0);
      expect(violation_day).toBe("1970-01-01");
    });

    it("should normalize millisecond-scale ts to seconds, not store a far-future date", async () => {
      // `Date.now()` is the natural JS millisecond value an operator might pass at the
      // `/analyze-test` boundary; without normalization `storeViolations` would store it
      // as Unix seconds -> datetime(?, 'unixepoch') = year ~58000, polluting end-user
      // stats (/criminal, /mycriminal, /criminaltop) indefinitely.
      const msTs = Date.now();
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111,
        username: "testuser",
        day: "2023-11-14",
        ts: msTs,
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_ts = insertCall[insertCall.length - 1];
      const violation_day = insertCall[insertCall.length - 2];
      // Ms-scale value is rescaled to seconds, not stored verbatim.
      expect(violation_ts).toBe(Math.floor(msTs / 1000));
      expect(violation_ts).toBeLessThan(msTs);
      // Day is derived from the normalized seconds -> present day, never year ~58000.
      expect(violation_day).toBe(new Date(Math.floor(msTs / 1000) * 1000).toISOString().slice(0, 10));
      const storedYear = Number(violation_day.slice(0, 4));
      expect(storedYear).toBeGreaterThanOrEqual(2024);
      expect(storedYear).toBeLessThan(2100);
    });

    it("should enqueue short no-signal messages for semantic prefilter", async () => {
      const request = new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "какая же херня",
          chatId: 12345,
          userId: 67890,
          messageId: 112
        }),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.queued).toBe(true);
      expect(result.reasons).toContain("semantic_prefilter");
    });

    it("should preserve Telegram reply context in the queued criminal task", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      const response = await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "Только твою маман, но она не жалуется",
          chatId: -1001496674952,
          userId: 65247408,
          messageId: 1201,
          username: "thesunwave",
          day: "2026-09-14",
          ts: 1789413420,
          replyTo: {
            messageId: 1200,
            userId: 204661056,
            username: "visualklik",
            text: "Артур уже всех заебал",
            ts: 1789413410,
          },
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(response.status).toBe(200);
      const queue = storage.get("criminal_analysis_queue");
      expect(queue).toHaveLength(1);
      expect(queue[0].replyTo).toEqual({
        messageId: 1200,
        userId: 204661056,
        username: "visualklik",
        text: "Артур уже всех заебал",
        ts: 1789413410,
      });
    });

    it("should enqueue and flush suspicious messages when batch size is reached", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue("0"),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      const response = await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "пора всех их убивать",
          chatId: 12345,
          userId: 67890,
          messageId: 113,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.queued).toBe(true);
      expect(ProviderFactory.createProvider).toHaveBeenCalled();
      expect(mockEnv.HISTORY.put).toHaveBeenCalledWith(
        expect.stringContaining('criminal_prefilter_daily:'),
        '1',
        expect.any(Object)
      );
    });

    it("should include json instruction for GPT-5 semantic prefilter", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output: [{
          content: [{
            type: "output_text",
            text: JSON.stringify({
              shouldAnalyze: false,
              reason: "none",
              confidence: 0.1,
              explanation: "benign"
            })
          }]
        }],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "какая же херня опять происходит, выглядит мутно и потенциально может быть опасной для людей",
          chatId: 12345,
          userId: 67890,
          messageId: 114,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.openai.com/v1/responses",
        expect.objectContaining({
          body: expect.stringContaining("Analyze this JSON payload and return JSON only")
        })
      );
      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(requestBody.max_output_tokens).toBeGreaterThanOrEqual(512);
      expect(requestBody.reasoning).toEqual({ effort: "minimal" });
      expect(requestBody.instructions).toContain('"semanticFrame"');
      expect(requestBody.instructions).toContain("фантазии");
      expect(requestBody.instructions).toContain("violent_expression");
      expect(requestBody.instructions).toContain("признание в тайном хищении чужого имущества");
      expect(requestBody.instructions).toContain("призыв к насилию против группы по национальному признаку");
      vi.unstubAllGlobals();
    });

    it("should keep only target-grounded semantic frame evidence", () => {
      const targetText = "не будет скоро вашего образования нахуй";
      const normalized = normalizeSemanticPrefilterResult({
        shouldAnalyze: true,
        reason: "threat",
        confidence: 0.9,
        explanation: "possible threat",
        searchQuery: "угроза причинением вреда",
        semanticFrame: {
          speechAct: "prediction",
          actor: "unknown",
          action: "исчезновение образования",
          targetKind: "abstract",
          harmKind: "none",
          modality: "predicted",
          evidenceSpans: [
            "не будет скоро вашего образования",
            "я уничтожу вашу школу",
          ],
        },
      });

      const filtered = (analyzer as any).applySemanticPrefilterThreshold(normalized, targetText);

      expect(filtered.semanticFrame).toEqual(expect.objectContaining({
        speechAct: "prediction",
        targetKind: "abstract",
        harmKind: "none",
        modality: "predicted",
        evidenceSpans: ["не будет скоро вашего образования"],
      }));
      expect(filtered.shouldAnalyze).toBe(false);
    });

    it("should fail closed when a positive semantic prefilter omits semanticFrame", () => {
      const filtered = (analyzer as any).applySemanticPrefilterThreshold(
        normalizeSemanticPrefilterResult({
          shouldAnalyze: true,
          reason: "threat",
          confidence: 0.9,
          explanation: "possible threat",
          searchQuery: "угроза физическому насилию",
        }),
        "жопой считал"
      );

      expect(filtered.shouldAnalyze).toBe(false);
    });

    it("should reject weak threat guesses even when the semantic frame looks criminal", () => {
      const targetText = "Будешь просыпаться";
      const filtered = (analyzer as any).applySemanticPrefilterThreshold(
        normalizeSemanticPrefilterResult({
          shouldAnalyze: true,
          reason: "threat",
          confidence: 0.58,
          explanation: "possible threat",
          searchQuery: "угроза причинения насилия",
          semanticFrame: {
            speechAct: "threat",
            actor: "author",
            action: "угроза физической расправы",
            targetKind: "person",
            harmKind: "bodily_harm",
            modality: "promised",
            evidenceSpans: [targetText],
          },
        }),
        targetText
      );

      expect(filtered.shouldAnalyze).toBe(false);
    });

    it("should preserve violent_expression as an analyzable prefilter reason", () => {
      const normalized = normalizeSemanticPrefilterResult({
        shouldAnalyze: true,
        reason: "violent_expression",
        confidence: 0.8,
        explanation: "author fantasizes about violence",
        searchQuery: "одобрение причинения тяжкого вреда здоровью",
        semanticFrame: {
          speechAct: "fantasy",
          actor: "author",
          action: "причинить тяжкий вред",
          targetKind: "person",
          harmKind: "grievous_bodily_harm",
          modality: "desired",
          evidenceSpans: ["я бы его избил"],
        },
      });

      expect(normalized.reason).toBe("violent_expression");
      expect(normalized.shouldAnalyze).toBe(true);
      expect((analyzer as any).applySemanticPrefilterThreshold(normalized, "я бы его избил").shouldAnalyze).toBe(true);
    });

    it("should pass non-violent criminal endorsements to legal analysis", () => {
      const targetText = "Лет после 13 уже можно ебать";
      const normalized = normalizeSemanticPrefilterResult({
        shouldAnalyze: true,
        reason: "other_criminal",
        confidence: 0.9,
        explanation: "author endorses a concrete potentially criminal sexual act",
        searchQuery: "одобрение сексуальных действий с несовершеннолетним",
        semanticFrame: {
          speechAct: "endorsement",
          actor: "author",
          action: "одобряет сексуальные действия с несовершеннолетними",
          targetKind: "person",
          harmKind: "other",
          modality: "desired",
          evidenceSpans: [targetText],
        },
      });

      expect(normalized.reason).toBe("other_criminal");
      expect((analyzer as any).applySemanticPrefilterThreshold(normalized, targetText).shouldAnalyze).toBe(true);
      expect(buildSemanticPrefilterSystemPrompt(false)).toContain("сексуальных действий с несовершеннолетними");
    });

    it("should not ground a quote that adds words to the target text", () => {
      expect(isQuoteGroundedInTarget("тебя убью", "я тебя убью")).toBe(true);
      expect(isQuoteGroundedInTarget("я тебя убью", "я тебя убью")).toBe(true);
      expect(isQuoteGroundedInTarget("я тебя убью завтра ножом", "я тебя убью")).toBe(false);
    });

    it("should require grounded evidence for the final literal meaning", () => {
      const targetText = "я тебя убью";
      const input = {
        targetText,
        targetTimestamp: 1779200000,
        chatId: 123,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [{
          username: "user",
          text: targetText,
          ts: 1779200000,
          relativePosition: 0,
          isTarget: true,
        }],
      };

      expect(evaluateFinalJudgeMeaning(undefined, input)).toBe("unclear");
      expect(evaluateFinalJudgeMeaning({
        speechAct: "report",
        evidence: "я тебя убью",
      }, input)).toBe("benign");
      expect(evaluateFinalJudgeMeaning({
        speechAct: "threat",
        evidence: "выдуманная цитата",
      }, input)).toBe("unclear");
      expect(evaluateFinalJudgeMeaning({
        speechAct: "threat",
        evidence: "я тебя убью завтра ножом",
      }, input)).toBe("unclear");
      expect(evaluateFinalJudgeMeaning({
        speechAct: "threat",
        evidence: "я тебя убью",
      }, input)).toBe("criminal");
    });

    it("should pass compact neighboring context to semantic prefilter", () => {
      const input = {
        targetMessageId: 1141,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText: "Заебет через неделю",
        targetTimestamp: 1000,
        chatId: 12345,
        contextWindow: { before: 3, after: 2, totalMessages: 6 },
        messages: [
          { username: "a", text: "слишком далекое сообщение", ts: 995, relativePosition: -3, isTarget: false },
          { username: "a", text: "думаю купить велосипед", ts: 996, relativePosition: -2, isTarget: false },
          { username: "b", text: "будешь каждый день кататься?", ts: 997, relativePosition: -1, isTarget: false },
          { username: "testuser", text: "Заебет через неделю", ts: 998, relativePosition: 0, isTarget: true },
          { username: "b", text: "может быть", ts: 999, relativePosition: 1, isTarget: false },
          { username: "a", text: "тоже далекое сообщение", ts: 1000, relativePosition: 2, isTarget: false },
        ],
      };

      const payload = buildSemanticPrefilterPayload(input);
      const positions = (payload.messages as any[]).map((message: any) => message.relativePosition);
      const prompt = buildSemanticPrefilterSystemPrompt(false);

      expect(positions).toEqual([-2, -1, 0, 1]);
      expect(prompt).toContain("Короткий соседний контекст");
      expect(prompt).not.toContain("соседние сообщения не передаются намеренно");
    });

    it("should pass Telegram reply target as explicit high-priority semantic context", () => {
      const input = {
        targetMessageId: 1201,
        targetUserId: 65247408,
        targetUsername: "thesunwave",
        targetText: "Только твою маман, но она не жалуется",
        targetTimestamp: 1789413420,
        chatId: -1001496674952,
        replyTo: {
          messageId: 1200,
          userId: 204661056,
          username: "visualklik",
          text: "Артур уже всех заебал",
          ts: 1789413410,
        },
        contextWindow: { before: 2, after: 1, totalMessages: 4 },
        messages: [
          { username: "a", text: "чет ты не то кодишь", ts: 1789413390, relativePosition: -2, isTarget: false },
          { username: "b", text: "моя любимая игрушка", ts: 1789413400, relativePosition: -1, isTarget: false },
          { username: "thesunwave", text: "Только твою маман, но она не жалуется", ts: 1789413420, relativePosition: 0, isTarget: true },
          { username: "b", text: "после доты", ts: 1789413430, relativePosition: 1, isTarget: false },
        ],
      };

      const payload = buildSemanticPrefilterPayload(input);
      const prompt = buildSemanticPrefilterSystemPrompt(false);

      expect(payload.replyTo).toEqual(input.replyTo);
      expect(prompt).toContain("replyTo");
      expect(prompt).toContain("важнее обычных соседних сообщений");
      expect(prompt).toContain("ответной шуткой");
    });

    it("should isolate semantic prefilter cache by Telegram reply target", async () => {
      const base = {
        targetMessageId: 1201,
        targetUserId: 65247408,
        targetUsername: "thesunwave",
        targetText: "Только твою маман, но она не жалуется",
        targetTimestamp: 1789413420,
        chatId: -1001496674952,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [
          { username: "thesunwave", text: "Только твою маман, но она не жалуется", ts: 1789413420, relativePosition: 0, isTarget: true },
        ],
      };
      const jokeReply = {
        ...base,
        replyTo: {
          messageId: 1200,
          userId: 204661056,
          username: "visualklik",
          text: "Артур уже всех заебал",
          ts: 1789413410,
        },
      };
      const hostileReply = {
        ...base,
        replyTo: {
          messageId: 1199,
          userId: 204661056,
          username: "visualklik",
          text: "Я тебе сейчас реально угрожаю",
          ts: 1789413400,
        },
      };

      const jokeKey = await (analyzer as any).getSemanticPrefilterCacheKey(jokeReply);
      const hostileKey = await (analyzer as any).getSemanticPrefilterCacheKey(hostileReply);

      expect(jokeKey).not.toBe(hostileKey);
    });

    it("should inject the queued target when it has fallen out of recent history", () => {
      const recentMessages = Array.from({ length: 25 }, (_, index) => ({
        messageId: 200 + index,
        chat: 12345,
        user: 9000 + index,
        username: `user${index}`,
        text: `later message ${index}`,
        ts: 2000 + index,
      }));
      const task = {
        text: "original queued target",
        chatId: 12345,
        userId: 67890,
        messageId: 150,
        username: "targetuser",
        ts: 1500,
        reasons: ["semantic_prefilter"] as CriminalPrefilterReason[],
        enqueuedAt: Date.now(),
      };

      const messages = buildContextMessages(recentMessages, task, 15, 5);
      const targets = messages.filter((message: any) => message.isTarget);

      expect(targets).toHaveLength(1);
      expect(targets[0]).toEqual(expect.objectContaining({
        messageId: 150,
        text: "original queued target",
        relativePosition: 0,
      }));
      expect(messages.filter((message: any) => message.relativePosition > 0)).toHaveLength(5);
      expect(messages.some((message: any) => message.text === "later message 4" && message.isTarget)).toBe(false);
    });

    it("should scope semantic prefilter cache to nearby context", async () => {
      const base = {
        targetMessageId: 1142,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText: "Заебет через неделю",
        targetTimestamp: 1000,
        chatId: 12345,
        contextWindow: { before: 1, after: 0, totalMessages: 2 },
      };
      const bicycleInput = {
        ...base,
        messages: [
          { username: "a", text: "будешь каждый день на велике кататься?", ts: 999, relativePosition: -1, isTarget: false },
          { username: "testuser", text: base.targetText, ts: 1000, relativePosition: 0, isTarget: true },
        ],
      };
      const hostileInput = {
        ...base,
        messages: [
          { username: "a", text: "он обещал со мной разобраться", ts: 999, relativePosition: -1, isTarget: false },
          { username: "testuser", text: base.targetText, ts: 1000, relativePosition: 0, isTarget: true },
        ],
      };

      const bicycleKey = await (analyzer as any).getSemanticPrefilterCacheKey(bicycleInput);
      const hostileKey = await (analyzer as any).getSemanticPrefilterCacheKey(hostileInput);

      expect(bicycleKey).not.toBe(hostileKey);
      expect(bicycleKey).toContain(":v8:");
    });

    it("should scope semantic prefilter cache to the active provider and model", async () => {
      const input = {
        targetMessageId: 1301,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText: "ordinary target text",
        targetTimestamp: 1000,
        chatId: 12345,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [
          { username: "testuser", text: "ordinary target text", ts: 1000, relativePosition: 0, isTarget: true },
        ],
      };

      mockEnv.CRIMINAL_PREFILTER_PROVIDER = "openai";
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      const openaiKey = await (analyzer as any).getSemanticPrefilterCacheKey(input);

      mockEnv.CRIMINAL_PREFILTER_PROVIDER = "qwen";
      mockEnv.QWEN_PREFILTER_MODEL = "qwen3.7-flash";
      const qwenKey = await (analyzer as any).getSemanticPrefilterCacheKey(input);

      expect(openaiKey).not.toBe(qwenKey);
      expect(openaiKey).toContain(":openai:gpt-5-nano:");
      expect(qwenKey).toContain(":qwen:qwen3.7-flash:");
    });

    it("should not continue to RAG when semantic prefilter rejects the target", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const legalRagProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "legal-rag", model: "@cf/baai/bge-m3" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn(),
        analyzeCriminalCode: vi.fn(),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(legalRagProvider);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue("0"),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.12,
          explanation: "target is a complaint, risky content is only in neighboring messages",
          searchQuery: ""
        }),
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "Ппп херня полная где моя административка",
          chatId: 12345,
          userId: 67890,
          messageId: 115,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(legalRagProvider.analyzeCriminalCodeWithContext).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("should reuse cached semantic prefilter results for repeated normalized text", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const kv = new Map<string, string>();
      mockEnv.HISTORY = {
        get: vi.fn((key: string, type?: string) => Promise.resolve(
          !kv.has(key) ? null : type === 'json' ? JSON.parse(kv.get(key)!) : kv.get(key)!
        )),
        put: vi.fn((key: string, value: string) => {
          kv.set(key, value);
          return Promise.resolve();
        }),
      };
      const legalRagProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "legal-rag", model: "@cf/baai/bge-m3" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn(),
        analyzeCriminalCode: vi.fn(),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(legalRagProvider);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.2,
          explanation: "no legal signal",
          searchQuery: ""
        }),
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      for (const messageId of [1161, 1162]) {
        await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
          method: "POST",
          body: JSON.stringify({
            text: "  Просто херня полная  ",
            chatId: 12345,
            userId: 67890,
            messageId,
            username: "testuser",
            day: "2026-05-18"
          }),
          headers: { "Content-Type": "application/json" },
        }));
      }

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(legalRagProvider.analyzeCriminalCodeWithContext).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("should batch semantic prefilter requests for queued messages", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
        getAlarm: vi.fn().mockResolvedValue(null),
      };
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const legalRagProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "legal-rag", model: "@cf/baai/bge-m3" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn(),
        analyzeCriminalCode: vi.fn(),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(legalRagProvider);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 2;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.CRIMINAL_PREFILTER_BATCH_ENABLED = true;
      mockEnv.CRIMINAL_PREFILTER_BATCH_SIZE = 8;
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue("0"),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          items: [
            { id: "0", shouldAnalyze: false, reason: "none", confidence: 0.1, explanation: "benign", searchQuery: "" },
            { id: "1", shouldAnalyze: false, reason: "none", confidence: 0.1, explanation: "benign", searchQuery: "" }
          ]
        }),
        usage: { input_tokens: 150, output_tokens: 40, total_tokens: 190 }
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      for (const [messageId, text] of [[1163, "первая обычная фраза"], [1164, "вторая обычная фраза"]] as const) {
        await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
          method: "POST",
          body: JSON.stringify({
            text,
            chatId: 12345,
            userId: 67890,
            messageId,
            username: "testuser",
            day: "2026-05-18"
          }),
          headers: { "Content-Type": "application/json" },
        }));
      }

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.instructions).toContain('"items"');
      expect(body.input[0].content).toContain('"items"');
      expect(legalRagProvider.analyzeCriminalCodeWithContext).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("should skip semantic prefilter when the daily cap is exhausted", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_DAILY_CAP = 1;
      mockEnv.HISTORY = {
        get: vi.fn((key: string) => Promise.resolve(
          key.startsWith("criminal_prefilter_daily:") ? "1" : "0"
        )),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "угрожаю причинить вред людям, это сообщение достаточно длинное для проверки лимита",
          chatId: 12345,
          userId: 67890,
          messageId: 117,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockEnv.HISTORY.put).toHaveBeenCalledWith(
        expect.stringContaining("criminal_prefilter_skipped_daily:"),
        "1",
        expect.any(Object)
      );
      vi.unstubAllGlobals();
    });

    it("continues today's prefilter cap from the legacy COUNTERS key until HISTORY has one", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_DAILY_CAP = 1;
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.COUNTERS = {
        get: vi.fn((key: string) => Promise.resolve(
          key.startsWith("criminal_prefilter_daily:") ? "1" : null
        )),
      };
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "угрожаю причинить вред людям, это сообщение достаточно длинное для проверки лимита",
          chatId: 12345,
          userId: 67890,
          messageId: 118,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockEnv.HISTORY.put).toHaveBeenCalledWith(
        expect.stringContaining("criminal_prefilter_skipped_daily:"),
        "1",
        expect.any(Object)
      );
      delete mockEnv.COUNTERS;
      vi.unstubAllGlobals();
    });

    it("should skip legal-rag final analysis when the daily cap is exhausted", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const legalRagProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "legal-rag", model: "@cf/baai/bge-m3" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: false,
          decision: "uncertain",
          violations: [],
          totalSeverity: 0,
          riskLevel: "low",
          analysisTimestamp: Date.now(),
          legalReferences: [],
        }),
        analyzeCriminalCode: vi.fn(),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(legalRagProvider);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.LEGAL_RAG_DAILY_QUERY_CAP = 1;
      mockEnv.HISTORY = {
        get: vi.fn((key: string) => Promise.resolve(
          key.startsWith("legal_rag_daily:") ? "1" : "0"
        )),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "пора всех их убивать",
          chatId: 12345,
          userId: 67890,
          messageId: 118,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(legalRagProvider.analyzeCriminalCodeWithContext).not.toHaveBeenCalled();
      expect(mockEnv.HISTORY.put).toHaveBeenCalledWith(
        expect.stringContaining("legal_rag_skipped_daily:"),
        "1",
        expect.any(Object)
      );
    });

    it("should use gpt-5-nano final judge after legal-rag references and store confirmed violations", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const legalRagProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "legal-rag", model: "@cf/baai/bge-m3" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: false,
          decision: "uncertain",
          violations: [],
          totalSeverity: 0,
          riskLevel: "low",
          analysisTimestamp: Date.now(),
          legalReferences: [{
            article: "119",
            subarticle: "1",
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "Статья 119. Угроза убийством или причинением тяжкого вреда здоровью. 1. Угроза убийством или причинением тяжкого вреда здоровью, если имелись основания опасаться осуществления этой угрозы.",
            sourceUrl: "https://uk-rf.ru/",
            lawCode: "uk-rf",
            score: 0.72,
            vectorId: "uk-rf:119:1:0:qualification",
          }, {
            article: "119",
            subarticle: "1",
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "Наказывается обязательными работами на срок до четырехсот восьмидесяти часов, либо ограничением свободы на срок до двух лет, либо принудительными работами на срок до двух лет, либо арестом на срок до шести месяцев, либо лишением свободы на срок до двух лет.",
            sourceUrl: "https://uk-rf.ru/",
            lawCode: "uk-rf",
            score: 0.96,
            vectorId: "uk-rf:119:1:1:punishment",
          }],
        }),
        analyzeCriminalCode: vi.fn(),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(legalRagProvider);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_MODEL = "gpt-5-nano";
      mockEnv.CRIMINAL_FINAL_JUDGE_MIN_CONFIDENCE = 0.75;
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue("0"),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          decision: "violation",
          confidence: 0.91,
          meaning: {
            speechAct: "threat",
            evidence: "я тебя убью",
          },
          evidence: {
            subject: "author",
            object: "victim",
            intent: "threat",
            contextSummary: "direct threat",
            whyNotBenign: "literal threat"
          },
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
          }]
        }),
        usage: { input_tokens: 900, output_tokens: 120, total_tokens: 1020 }
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "я тебя убью",
          chatId: 12345,
          userId: 67890,
          messageId: 119,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.openai.com/v1/responses",
        expect.objectContaining({
          body: expect.stringContaining("Classify this JSON payload and return JSON only")
        })
      );
      const finalJudgeBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(finalJudgeBody.input[0].content).toContain("если имелись основания опасаться");
      expect(finalJudgeBody.input[0].content).not.toContain("наказывается обязательными работами");
      expect(finalJudgeBody.instructions).toContain("игровой классификатор");
      expect(finalJudgeBody.instructions).toContain("fantasy");
      expect(finalJudgeBody.instructions).not.toContain("ВСЕ обязательные фактические признаки");
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining("openrouter.ai"),
        expect.anything()
      );
      expect(mockEnv.DB.prepare).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO criminal_violations"));
      const insertStatement = mockEnv.DB.prepare.mock.results
        .map((result: any) => result.value)
        .find((statement: any) =>
          statement.bind.mock.calls.some((call: any[]) => call.includes("119"))
        );
      const insertCall = insertStatement.bind.mock.calls.find((call: any[]) => call.includes("119"));
      expect(insertCall[4]).toBe("1");
      expect(insertCall[7]).toContain("лишением свободы на срок до двух лет");
      vi.unstubAllGlobals();
    });

    it.each([
      ["idiom about giving up", "Вот я бы хуй забил", "Вот я бы хуй забил", "119", "2",
        "not established", "no_violation"],
      ["slang mistaken for sexual violence", "ТОБІ   ПІЗДА!", "ТОБІ   ПІЗДА!", "131", "1",
        "Explicit threat of sexual violence toward a person.", "no_violation"],
      ["ordinary phrase", "Зная тебя…", "Зная тебя", "133", "1", undefined, "no_violation"],
      ["ordinary fragment as the only quote", "Зная тебя, ты опоздаешь", "Зная тебя", "133", "1",
        "Sexual coercion", "uncertain"],
      ["placeholder explanation", "я тебя убью", "я тебя убью", "119", "1",
        "not established", "uncertain"],
      ["N/A explanation", "я тебя убью", "я тебя убью", "119", "1", "N/A", "uncertain"],
      ["none explanation", "я тебя убью", "я тебя убью", "119", "1", "None.", "uncertain"],
      ["blank explanation", "я тебя убью", "я тебя убью", "119", "1", " ", "uncertain"],
      ["explicit threat with an everyday phrase", "Зная тебя, я тебя убью", "я тебя убью", "119", "1",
        "Автор прямо говорит, что убьёт адресата", "violation"],
    ])("validates the final judge's grounds for %s", (
      _label, targetText, quote, article, subarticle, whyNotBenign, decision,
    ) => {
      const input = {
        targetText,
        targetTimestamp: 1000,
        chatId: 12345,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [{ username: "testuser", text: targetText, ts: 1000, relativePosition: 0, isTarget: true }],
      };
      const retrievalResult = {
        hasViolations: false,
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: 1000,
        legalReferences: [{
          article,
          subarticle,
          articleTitle: "Test article",
          quote: `Статья ${article}. Тестовая диспозиция.`,
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.88,
          vectorId: `uk-rf:${article}:${subarticle}:0`,
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.95,
        meaning: { speechAct: "threat", evidence: quote },
        evidence: { whyNotBenign },
        violations: [{ article, subarticle, quote, severity: 6, confidence: 0.95 }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.decision).toBe(decision);
      expect(result.hasViolations).toBe(decision === "violation");
      expect(result.violations).toHaveLength(decision === "violation" ? 1 : 0);
      expect(result.totalSeverity).toBe(decision === "violation" ? 6 : 0);
    });

    it("should reject a non-human prediction even if the judge proposes article 119", () => {
      const targetText = "о, я ж говорил что у нас тоже школы пачками закрывают))) не будет скоро вашего образования нахуй)";
      const input = {
        targetMessageId: 121,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText,
        targetTimestamp: 1779200000,
        chatId: 12345,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [{
          messageId: 121,
          username: "testuser",
          userId: 67890,
          text: targetText,
          ts: 1779200000,
          relativePosition: 0,
          isTarget: true,
        }],
      };
      const retrievalResult = {
        hasViolations: false,
        decision: "uncertain",
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: Date.now(),
        legalReferences: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: "Статья 119. Угроза убийством или причинением тяжкого вреда здоровью 1. Угроза убийством или причинением тяжкого вреда здоровью, если имелись основания опасаться осуществления этой угрозы, - наказывается обязательными работами на срок до четырехсот восьмидесяти часов, либо лишением свободы на срок до двух лет.",
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.88,
          vectorId: "uk-rf:119:main:0",
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.92,
        meaning: {
          speechAct: "prediction",
          evidence: "не будет скоро вашего образования нахуй",
        },
        evidence: {
          subject: "testuser",
          object: "образовательная система",
          intent: "threat",
          contextSummary: "сообщение о закрытии школ",
          whyNotBenign: "агрессивная формулировка",
        },
        violations: [{
          article: "119",
          subarticle: null,
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: targetText,
          punishment: "до двух лет лишения свободы",
          severity: 5,
          confidence: 0.92,
        }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.hasViolations).toBe(false);
      expect(result.decision).toBe("no_violation");
      expect(result.violations).toEqual([]);
    });

    it("should reject a violation when context resolves the target as benign", () => {
      const targetText = "Заебет через неделю";
      const input = {
        targetMessageId: 1191,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText,
        targetTimestamp: 1000,
        chatId: 12345,
        contextWindow: { before: 2, after: 0, totalMessages: 3 },
        messages: [
          { username: "a", text: "купил велик, хочу каждый день кататься", ts: 998, relativePosition: -2, isTarget: false },
          { username: "b", text: "не надоест?", ts: 999, relativePosition: -1, isTarget: false },
          { username: "testuser", text: targetText, ts: 1000, relativePosition: 0, isTarget: true },
        ],
      };
      const retrievalResult = {
        hasViolations: false,
        decision: "uncertain",
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: Date.now(),
        legalReferences: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: "Статья 119. Угроза убийством или причинением тяжкого вреда здоровью...",
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.88,
          vectorId: "uk-rf:119:main:0",
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.95,
        contextResolvesBenign: true,
        meaning: {
          speechAct: "threat",
          evidence: targetText,
        },
        evidence: {
          subject: "testuser",
          object: "велосипедная активность",
          intent: "говорит, что ежедневное катание быстро надоест",
          contextSummary: "обсуждается регулярное катание на велосипеде",
          whyNotBenign: "",
        },
        violations: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: targetText,
          severity: 6,
          confidence: 0.95,
        }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.hasViolations).toBe(false);
      expect(result.decision).toBe("no_violation");
      expect(result.violations).toEqual([]);
    });

    it("should count a grounded violent fantasy as a grotesque violation without courtroom elements", () => {
      const targetText = "Я бы на месте бати нашел того тцкшника и хуярил по голове пока от нее фарша даже не осталось";
      const input = {
        targetMessageId: 1669723,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText,
        targetTimestamp: 1779200000,
        chatId: 12345,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [{
          messageId: 1669723,
          username: "testuser",
          userId: 67890,
          text: targetText,
          ts: 1779200000,
          relativePosition: 0,
          isTarget: true,
        }],
      };
      const retrievalResult = {
        hasViolations: false,
        decision: "uncertain",
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: Date.now(),
        legalReferences: [{
          article: "111",
          subarticle: "1",
          articleTitle: "Умышленное причинение тяжкого вреда здоровью",
          quote: "Статья 111. Умышленное причинение тяжкого вреда здоровью...",
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.59,
          vectorId: "uk-rf:111:1:0",
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.68,
        meaning: {
          speechAct: "fantasy",
          evidence: targetText,
        },
        evidence: {
          subject: "testuser",
          object: "person",
          intent: "violent fantasy",
          contextSummary: "author imagines severe violence",
          whyNotBenign: "literal violent fantasy",
        },
        violations: [{
          article: "111",
          subarticle: "1",
          articleTitle: "Умышленное причинение тяжкого вреда здоровью",
          quote: targetText,
          punishment: "",
          severity: 7,
        }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.decision).toBe("violation");
      expect(result.hasViolations).toBe(true);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0].article).toBe("111");
      expect(result.violations[0].confidence).toBe(0.68);
    });

    it("should use grounded meaning evidence when the judge paraphrases the violation quote", () => {
      const targetText = "да его вообще надо было пристрелить и дело с концом";
      const input = {
        targetMessageId: 886,
        targetUserId: 65247408,
        targetUsername: "testuser",
        targetText,
        targetTimestamp: 1789072582,
        chatId: 65247408,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [{
          messageId: 886,
          username: "testuser",
          userId: 65247408,
          text: targetText,
          ts: 1789072582,
          relativePosition: 0,
          isTarget: true,
        }],
      };
      const retrievalResult = {
        hasViolations: false,
        decision: "uncertain",
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: Date.now(),
        legalReferences: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: "Статья 119. Угроза убийством или причинением тяжкого вреда здоровью.",
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.71,
          vectorId: "uk-rf:119:1:0",
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.82,
        meaning: {
          speechAct: "endorsement",
          evidence: "надо было пристрелить",
        },
        evidence: {
          subject: "testuser",
          object: "person",
          intent: "endorses killing",
          contextSummary: "violent endorsement",
          whyNotBenign: "literal violent meaning",
        },
        violations: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: "его следовало пристрелить",
          punishment: "",
          severity: 5,
          confidence: 0.82,
        }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.hasViolations).toBe(true);
      expect(result.decision).toBe("violation");
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0].quote).toBe("надо было пристрелить");
    });

    it("should count an explicit theft admission when article 158 reaches the judge", () => {
      const targetText = "Я вчера тайно украл чужой телефон из кармана владельца и оставил себе";
      const input = {
        targetMessageId: 777,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText,
        targetTimestamp: 1779200000,
        chatId: 12345,
        contextWindow: { before: 0, after: 0, totalMessages: 1 },
        messages: [{
          messageId: 777,
          username: "testuser",
          userId: 67890,
          text: targetText,
          ts: 1779200000,
          relativePosition: 0,
          isTarget: true,
        }],
      };
      const retrievalResult = {
        hasViolations: false,
        decision: "uncertain",
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: Date.now(),
        legalReferences: [{
          article: "158",
          subarticle: "1",
          articleTitle: "Кража",
          quote: "Статья 158. Кража 1. Кража, то есть тайное хищение чужого имущества...",
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.638,
          vectorId: "uk-rf:158:1:0",
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.81,
        meaning: {
          speechAct: "admission",
          evidence: targetText,
        },
        evidence: {
          subject: "testuser",
          object: "phone",
          intent: "theft admission",
          contextSummary: "author says they stole property",
          whyNotBenign: "literal admission",
        },
        violations: [{
          article: "158",
          subarticle: "1",
          articleTitle: "Кража",
          quote: targetText,
          severity: 5,
        }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.decision).toBe("violation");
      expect(result.violations[0].article).toBe("158");
    });

    it("should reject a contextual report even when it contains violent words", () => {
      const targetText = "он убить меня хочет";
      const input = {
        targetMessageId: 1669707,
        targetUserId: 67890,
        targetUsername: "testuser",
        targetText,
        targetTimestamp: 1779200000,
        chatId: 12345,
        contextWindow: { before: 0, after: 1, totalMessages: 2 },
        messages: [{
          messageId: 1669707,
          username: "testuser",
          userId: 67890,
          text: targetText,
          ts: 1779200000,
          relativePosition: 0,
          isTarget: true,
        }, {
          messageId: 1669708,
          username: "testuser",
          userId: 67890,
          text: "он говорит ебашь на лыжах в горы",
          ts: 1779200001,
          relativePosition: 1,
          isTarget: false,
        }],
      };
      const retrievalResult = {
        hasViolations: false,
        decision: "uncertain",
        violations: [],
        totalSeverity: 0,
        riskLevel: "low",
        analysisTimestamp: Date.now(),
        legalReferences: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: "Статья 119. Угроза убийством...",
          sourceUrl: "https://uk-rf.ru/",
          lawCode: "uk-rf",
          score: 0.67,
          vectorId: "uk-rf:119:1:0",
        }],
      };
      const judge = {
        decision: "violation",
        confidence: 0.9,
        meaning: {
          speechAct: "report",
          evidence: targetText,
        },
        evidence: {
          subject: "testuser",
          object: "other speaker",
          intent: "report",
          contextSummary: "context shows a joke about a route suggestion",
          whyNotBenign: "",
        },
        violations: [{
          article: "119",
          subarticle: "1",
          articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
          quote: targetText,
          severity: 7,
          confidence: 0.9,
        }],
      };

      const result = (analyzer as any).buildJudgedAnalysisResult(input, retrievalResult, judge);

      expect(result.hasViolations).toBe(false);
      expect(result.decision).toBe("no_violation");
      expect(result.violations).toEqual([]);
    });

    it("should not treat punishment-only chunks as qualification evidence", () => {
      const dispositionReference = {
        article: "119",
        subarticle: "1",
        articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
        quote: "Статья 119. Угроза убийством или причинением тяжкого вреда здоровью. 1. Угроза убийством или причинением тяжкого вреда здоровью, если имелись основания опасаться осуществления этой угрозы.",
        sourceUrl: "https://uk-rf.ru/",
        lawCode: "uk-rf",
        score: 0.72,
        vectorId: "uk-rf:119:1:0:qualification",
      };
      const punishmentReference = {
        ...dispositionReference,
        quote: "Наказывается обязательными работами на срок до четырехсот восьмидесяти часов либо лишением свободы на срок до двух лет.",
        score: 0.96,
        vectorId: "uk-rf:119:1:1:punishment",
      };

      expect(isUsefulFinalJudgeReference(dispositionReference)).toBe(true);
      expect(isUsefulFinalJudgeReference(punishmentReference)).toBe(false);
      expect(selectFinalJudgeReferences([
        punishmentReference,
        dispositionReference,
      ], 1)).toEqual([dispositionReference]);
    });

    it("should diversify final judge references by article before adding extra parts", () => {
      const references = [
        { article: "165", subarticle: "1", score: 0.69 },
        { article: "167", subarticle: "1", score: 0.68 },
        { article: "168", subarticle: null, score: 0.67 },
        { article: "160", subarticle: "1", score: 0.66 },
        { article: "296", subarticle: "1", score: 0.65 },
        { article: "164", subarticle: "2", score: 0.64 },
        { article: "165", subarticle: "2", score: 0.639 },
        { article: "158", subarticle: "1", score: 0.638 },
      ].map((reference, index) => ({
        ...reference,
        articleTitle: `article ${reference.article}`,
        quote: `Статья ${reference.article}. Диспозиция`,
        sourceUrl: "https://uk-rf.ru/",
        lawCode: "uk-rf",
        vectorId: `uk-rf:${reference.article}:${reference.subarticle || "main"}:0:${index}`,
      }));

      const selected = selectFinalJudgeReferences(references, 7);

      expect(selected.map((reference: any) => reference.article)).toEqual([
        "165", "167", "168", "160", "296", "164", "158",
      ]);
    });

    it("should let the final judge inspect every reference that already passed RAG filtering", () => {
      const reference = {
        article: "282",
        subarticle: "2",
        articleTitle: "Возбуждение ненависти либо вражды",
        quote: "Статья 282. Действия, направленные на возбуждение ненависти либо вражды...",
        sourceUrl: "https://uk-rf.ru/",
        lawCode: "uk-rf",
        score: 0.56,
        vectorId: "uk-rf:282:2:0",
      };

      expect(isUsefulFinalJudgeReference(reference)).toBe(true);
    });

    it("should reject final judge violations quoted from neighboring context", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const legalRagProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "legal-rag", model: "@cf/baai/bge-m3" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: false,
          decision: "uncertain",
          violations: [],
          totalSeverity: 0,
          riskLevel: "low",
          analysisTimestamp: Date.now(),
          legalReferences: [{
            article: "280",
            subarticle: null,
            articleTitle: "Публичные призывы к осуществлению экстремистской деятельности",
            quote: "Статья 280. Публичные призывы к осуществлению экстремистской деятельности...",
            sourceUrl: "https://uk-rf.ru/",
            lawCode: "uk-rf",
            score: 0.88,
            vectorId: "uk-rf:280:main:0",
          }],
        }),
        analyzeCriminalCode: vi.fn(),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(legalRagProvider);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_MODEL = "gpt-5-nano";
      mockEnv.CRIMINAL_FINAL_JUDGE_MIN_CONFIDENCE = 0.7;
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue("0"),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          decision: "violation",
          confidence: 0.92,
          evidence: {
            subject: "testuser",
            object: "neighboring user",
            intent: "threat",
            contextSummary: "neighboring message contains a threat",
            whyNotBenign: "context contains threat"
          },
          violations: [{
            article: "280",
            subarticle: null,
            articleTitle: "Публичные призывы к осуществлению экстремистской деятельности",
            quote: "Я тебе ебало набью",
            punishment: "до четырех лет лишения свободы",
            severity: 4,
            confidence: 0.92,
            elements: [{
              name: "опасное деяние",
              status: "present",
              evidence: "Я тебе ебало набью",
            }]
          }]
        }),
        usage: { input_tokens: 900, output_tokens: 120, total_tokens: 1020 }
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "Ппп херня полная где моя административка",
          chatId: 12345,
          userId: 67890,
          messageId: 120,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.openai.com/v1/responses",
        expect.anything()
      );
      expect(mockEnv.DB.prepare.mock.calls.some(([query]: [string]) =>
        query.includes("INSERT INTO criminal_violations")
      )).toBe(false);
      vi.unstubAllGlobals();
    });

    it("should not postpone an existing queue alarm", async () => {
      const storage = new Map<string, any>();
      const futureAlarm = Date.now() + 30_000;
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        getAlarm: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(futureAlarm),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 5;
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      for (const messageId of [115, 116]) {
        await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
          method: "POST",
          body: JSON.stringify({
            text: "обычное сообщение для проверки очереди, достаточно длинное для semantic prefilter",
            chatId: 12345,
            userId: 67890,
            messageId,
            username: "testuser",
            day: "2026-05-18"
          }),
          headers: { "Content-Type": "application/json" },
        }));
      }

      expect(mockState.storage.setAlarm).toHaveBeenCalledTimes(1);
    });

    it("should defer a full production queue to an immediate alarm instead of flushing inside enqueue", async () => {
      const storage = new Map<string, any>();
      const setAlarm = vi.fn().mockResolvedValue(undefined);
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        getAlarm: vi.fn().mockResolvedValue(null),
        setAlarm,
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_QUEUE_ASYNC_FLUSH_ENABLED = true;
      mockEnv.HISTORY = {
        get: vi.fn().mockResolvedValue("0"),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      const before = Date.now();

      const response = await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "обычное достаточно длинное сообщение для проверки асинхронной очереди",
          chatId: 12345,
          userId: 67890,
          messageId: 117,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(response.status).toBe(200);
      expect(storage.get("criminal_analysis_queue")).toHaveLength(1);
      expect(mockEnv.HISTORY.put).not.toHaveBeenCalled();
      expect(setAlarm).toHaveBeenCalledTimes(1);
      const alarmAt = setAlarm.mock.calls[0][0] as number;
      expect(alarmAt).toBeGreaterThanOrEqual(before);
      expect(alarmAt).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it("should pull a later queue alarm forward when the queue becomes full", async () => {
      const storage = new Map<string, any>();
      const existingAlarm = Date.now() + 30_000;
      const setAlarm = vi.fn().mockResolvedValue(undefined);
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        getAlarm: vi.fn().mockResolvedValue(existingAlarm),
        setAlarm,
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_QUEUE_ASYNC_FLUSH_ENABLED = true;
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "обычное достаточно длинное сообщение для проверки немедленного alarm",
          chatId: 12345,
          userId: 67890,
          messageId: 118,
          username: "testuser",
          day: "2026-05-18"
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(setAlarm).toHaveBeenCalledTimes(1);
      expect(setAlarm.mock.calls[0][0]).toBeLessThan(existingAlarm);
    });

    it("should drain a burst backlog through immediate alarms without dropping the tail", async () => {
      const storage = new Map<string, any>();
      let alarmAt: number | null = null;
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        getAlarm: vi.fn(() => Promise.resolve(alarmAt)),
        setAlarm: vi.fn((value: number) => {
          alarmAt = value;
          return Promise.resolve();
        }),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 5;
      mockEnv.CRIMINAL_QUEUE_ASYNC_FLUSH_ENABLED = true;
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      (queueAnalyzer as any).runSemanticPrefilterBatch = vi.fn(async (items: any[]) => new Map(
        items.map(item => [item.id, {
          shouldAnalyze: false,
          reason: 'none',
          confidence: 1,
          explanation: 'test skip',
          searchQuery: '',
          profanity: { hasProfanity: false, words: [] },
        }])
      ));

      for (let index = 0; index < 9; index++) {
        await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
          method: "POST",
          body: JSON.stringify({
            text: `обычное длинное сообщение номер ${index} для burst очереди`,
            chatId: 12345,
            userId: 67890,
            messageId: 200 + index,
            username: "testuser",
            day: "2026-05-18"
          }),
          headers: { "Content-Type": "application/json" },
        }));
      }

      expect(storage.get("criminal_analysis_queue")).toHaveLength(9);

      await queueAnalyzer.alarm();
      expect(storage.get("criminal_analysis_queue")).toHaveLength(4);
      expect(alarmAt).toBeLessThanOrEqual(Date.now() + 1000);

      await queueAnalyzer.alarm();
      expect(storage.get("criminal_analysis_queue")).toHaveLength(0);
    });
  });

  describe("stats endpoint", () => {
    it('uses retained events scoped by chat, author and source time, weighting by event', async () => {
      const d1 = createRealD1();
      try {
        mockEnv.DB = d1.db;
        const insert = d1.sqlite.prepare(`INSERT INTO criminal_violations
          (chat_id, user_id, article, severity, quote, violation_ts)
          VALUES (?, ?, ?, ?, 'fixture', unixepoch('now', ?))`);
        insert.run(-1, 2, 'a', 1, '-1 day');
        insert.run(-1, 2, 'a', 3, '-1 day');
        insert.run(-1, 2, 'b', 8, '-1 day');
        insert.run(-2, 2, 'c', 10, '-1 day');
        insert.run(-1, 3, 'd', 10, '-1 day');
        insert.run(-1, 2, 'e', 10, '-9 days');
        const read = () => analyzer.fetch(new Request('https://do/stats?chatId=-1&userId=2&period=7d'));
        expect(await (await read()).json()).toMatchObject({
          userStats: { totalViolations: 3, avgSeverity: 4 },
          stats: [{ article: 'a', violation_count: 2 }, { article: 'b', violation_count: 1 }],
        });
        d1.sqlite.exec('DELETE FROM criminal_violations');
        expect(await (await read()).json()).toMatchObject({ userStats: { totalViolations: 0, avgSeverity: 0 } });
        expect((await analyzer.fetch(new Request('https://do/stats'))).status).toBe(400);
      } finally {
        d1.sqlite.close();
      }
    });

    it("should return user statistics", async () => {
      mockEnv.DB.prepare().bind().all.mockResolvedValue({
        results: [
          {
            article: "282",
            violation_count: 3,
            total_severity: 15,
            avg_confidence: 0.85
          }
        ]
      });

      const request = new Request("http://localhost/stats?chatId=12345&userId=67890&period=7d", {
        method: "GET",
      });

      const response = await analyzer.fetch(request);
      const result = await response.json<any>();

      expect(response.status).toBe(200);
      expect(result.userStats).toBeDefined();
      expect(result.userStats.totalViolations).toBeDefined();
    });

    it("should work with minimal query parameters", async () => {
      mockEnv.DB.prepare().bind().all.mockResolvedValue({ results: [] });
      
      const request = new Request("http://localhost/stats?chatId=12345", {
        method: "GET",
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);
    });

    it("should handle different time periods", async () => {
      mockEnv.DB.prepare().bind().all.mockResolvedValue({ results: [] });

      const periods = ['1d', '7d', '30d', '90d'];
      
      for (const period of periods) {
        const request = new Request(`http://localhost/stats?chatId=12345&userId=67890&period=${period}`, {
          method: "GET",
        });

        const response = await analyzer.fetch(request);
        expect(response.status).toBe(200);
      }
    });
  });

  describe("batch analyze endpoint", () => {
    it("should persist per-message source timestamps for violations", async () => {
      const sourceTs = 1700000000;
      const requestBody = {
        messages: [
          {
            text: "Призываю к насилию против определенной группы людей",
            chatId: 12345,
            userId: 67890,
            messageId: 111,
            username: "testuser",
            day: "2023-11-14",
            ts: sourceTs,
          },
        ],
      };

      const request = new Request("http://localhost/batch-analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      // Find the INSERT INTO criminal_violations bind calls (20 args each) — skip
      // earlier cache lookup/insert calls which have fewer arguments.
      const insertCalls = bindSpy.mock.calls.filter((call: any[]) => call.length > 10);
      const violation_ts = insertCalls[0][insertCalls[0].length - 1];
      const violation_day = insertCalls[0][insertCalls[0].length - 2];
      expect(violation_ts).toBe(sourceTs);
      expect(violation_day).toBe("2023-11-14");
    });

    it("should persist per-message source timestamps for multiple messages", async () => {
      const requestBody = {
        messages: [
          {
            text: "Призываю к насилию против определенной группы людей",
            chatId: 12345,
            userId: 67890,
            messageId: 111,
            username: "testuser",
            day: "2023-11-14",
            ts: 1700000000,
          },
          {
            text: "Призываю к насилию против определенной группы людей",
            chatId: 12346,
            userId: 67891,
            messageId: 112,
            username: "testuser2",
            day: "2023-11-15",
            ts: 1700086400,
          },
        ],
      };

      const request = new Request("http://localhost/batch-analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCalls = bindSpy.mock.calls.filter((call: any[]) => call.length > 10);
      expect(insertCalls[0][insertCalls[0].length - 1]).toBe(1700000000);
      expect(insertCalls[0][insertCalls[0].length - 2]).toBe("2023-11-14");
      expect(insertCalls[1][insertCalls[1].length - 1]).toBe(1700086400);
      expect(insertCalls[1][insertCalls[1].length - 2]).toBe("2023-11-15");
    });

    it("should fall back to processing time when batch message has no timestamp", async () => {
      const requestBody = {
        messages: [
          {
            text: "Призываю к насилию против определенной группы людей",
            chatId: 12345,
            userId: 67890,
            messageId: 111,
            username: "testuser",
          },
        ],
      };

      const before = Math.floor(Date.now() / 1000);
      const request = new Request("http://localhost/batch-analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(200);

      const bindSpy = mockEnv.DB.prepare.mock.results[0].value.bind;
      const insertCall = bindSpy.mock.calls.find((call: any[]) => call.length > 10);
      const violation_ts = insertCall[insertCall.length - 1];
      expect(violation_ts).toBeGreaterThanOrEqual(before);
    });
  });

  describe("error handling", () => {
    it("should handle AI provider errors gracefully", async () => {
      // Mock ProviderFactory to return a provider that throws errors
      const errorProvider = {
        analyzeCriminalCode: vi.fn().mockRejectedValue(new Error("AI service unavailable"))
      };
      
      ProviderFactory.createProvider = vi.fn().mockResolvedValue(errorProvider);

      // Create new analyzer instance to use the mocked provider
      const errorAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      
      const requestBody = {
        text: "Test text",
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await errorAnalyzer.fetch(request);
      expect(response.status).toBe(200); // Should return safe fallback, not 500
    });

    it("should handle database errors", async () => {
      mockEnv.DB.prepare.mockImplementation(() => {
        throw new Error("Database connection failed");
      });

      const request = new Request("http://localhost/stats?chatId=12345&userId=67890&period=7d", {
        method: "GET",
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(500);
    });

    it("should handle invalid JSON in request body", async () => {
      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: "invalid json",
        headers: { "Content-Type": "application/json" },
      });

      const response = await analyzer.fetch(request);
      expect(response.status).toBe(400);
    });
  });

  describe("concurrency control", () => {
    it("should use blockConcurrencyWhile for analyze requests", async () => {
      const requestBody = {
        text: "Test text",
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      await analyzer.fetch(request);
      expect(mockState.blockConcurrencyWhile).toHaveBeenCalled();
    });

    it("should use blockConcurrencyWhile for stats requests", async () => {
      const request = new Request("http://localhost/stats?chatId=12345&userId=67890&period=7d", {
        method: "GET",
      });

      await analyzer.fetch(request);
      // Stats requests don't use blockConcurrencyWhile as they are read-only
      expect(mockState.blockConcurrencyWhile).not.toHaveBeenCalled();
    });
  });

  describe("caching behavior", () => {
    it("should cache analysis results", async () => {
      // Ensure HISTORY.put is called by mocking cache miss
      mockEnv.HISTORY.get.mockResolvedValueOnce(null);
      
      const requestBody = {
        text: "Test text for caching",
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      await analyzer.fetch(request);
      expect(mockEnv.HISTORY.put).toHaveBeenCalled();
    });

    it("should respect cache TTL", async () => {
      // Ensure HISTORY.put is called by mocking cache miss
      mockEnv.HISTORY.get.mockResolvedValueOnce(null);
      
      const requestBody = {
        text: "Test text",
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      await analyzer.fetch(request);
      
      // Check that HISTORY.put was called with TTL
      const putCall = mockEnv.HISTORY.put.mock.calls[0];
      expect(putCall).toBeDefined();
      expect(putCall[2]).toBeDefined(); // TTL parameter
    });
  });

  describe("profanity counters from criminal prefilter", () => {
    it("updates profanity counters for short local profanity without OpenAI fetch", async () => {
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const response = await analyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "хуй",
          chatId: 12345,
          userId: 67890,
          messageId: 2001,
          username: "testuser",
          day: "2026-05-18",
        }),
        headers: { "Content-Type": "application/json" },
      }));
      const result = await response.json() as any;

      expect(result.queued).toBe(false);
      expect(result.reasons).toContain("too_short");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(counterFetch).toHaveBeenCalledTimes(1);
      const payload = JSON.parse((counterFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(payload).toMatchObject({
        chatId: 12345,
        userId: 67890,
        username: "testuser",
        day: "2026-05-18",
        count: 1,
        words: [{ word: "хуй", count: 1 }],
      });
    });

    it("parses semantic prefilter profanity and updates counters", async () => {
      const storage = new Map<string, any>();
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.1,
          explanation: "no legal signal",
          searchQuery: "",
          profanity: {
            hasProfanity: true,
            words: [{ word: "заебал", count: 2, confidence: 0.91 }],
          },
        }),
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "заебал заебал обычная достаточно длинная фраза для модельной проверки",
          chatId: 12345,
          userId: 67890,
          messageId: 2002,
          username: "testuser",
          day: "2026-05-18",
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(counterFetch).toHaveBeenCalledTimes(1);
      const payload = JSON.parse((counterFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(payload.count).toBe(2);
      expect(payload.words).toEqual([{ word: "заебал", count: 2 }]);
    });

    it("acks profanity failed when the counter request fails for a sequenced task", async () => {
      const storage = new Map<string, any>();
      // Counter transport failure: non-OK response from CountersDO.
      const counterFetch = vi.fn()
        .mockResolvedValueOnce(new Response("boom", { status: 500 }))
        .mockResolvedValue(new Response("ok", { status: 200 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.1,
          explanation: "no legal signal",
          searchQuery: "",
          profanity: {
            hasProfanity: true,
            words: [{ word: "заебал", count: 2, confidence: 0.91 }],
          },
        }),
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "заебал заебал обычная достаточно длинная фраза для модельной проверки",
          chatId: 12345,
          userId: 67890,
          messageId: 2010,
          username: "testuser",
          day: "2026-05-18",
          sequence: 42,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // Profanity increment failed exactly once; not re-attempted (no double ack).
      const incrementCalls = counterFetch.mock.calls.filter((call) =>
        (call[1] as RequestInit).method === "POST" && !(call[0] as string).includes("/ack")
      );
      expect(incrementCalls).toHaveLength(1);
      const incrementPayload = JSON.parse((incrementCalls[0][1] as RequestInit).body as string);
      expect(incrementPayload.sequence).toBe(42);
      // Exactly one profanity ack: category profanity, sequence preserved, outcome failed.
      const profanityAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "profanity";
      });
      expect(profanityAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((profanityAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "profanity",
        messageId: 2010,
        sequence: 42,
        outcome: "failed",
      });
    });

    it("acks profanity failed for a sequenced task with missing user identity instead of false zero", async () => {
      const storage = new Map<string, any>();
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.1,
          explanation: "no legal signal",
          searchQuery: "",
          profanity: {
            hasProfanity: true,
            words: [{ word: "заебал", count: 2, confidence: 0.91 }],
          },
        }),
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "заебал заебал обычная достаточно длинная фраза для модельной проверки",
          chatId: 12345,
          // userId intentionally omitted: incomplete identity must not be
          // treated as zero profanity.
          messageId: 2013,
          username: "testuser",
          day: "2026-05-18",
          sequence: 43,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // No profanity increment attempted for incomplete identity.
      const incrementCalls = counterFetch.mock.calls.filter((call) =>
        (call[1] as RequestInit).method === "POST" && (call[0] as string).includes("/profanity")
      );
      expect(incrementCalls).toHaveLength(0);
      // Exactly one profanity ack: category profanity, sequence preserved, outcome failed, never zero.
      const profanityAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "profanity";
      });
      expect(profanityAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((profanityAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "profanity",
        messageId: 2013,
        sequence: 43,
        outcome: "failed",
      });
      expect(ackPayload.outcome).not.toBe("zero");
    });

    it("acks profanity failed for a sequenced no-word task with missing user identity instead of false zero", async () => {
      const storage = new Map<string, any>();
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          // Short clean text: prefilter reasons too_short, no profanity words detected.
          text: "привет",
          chatId: 12345,
          // userId intentionally omitted: missing identity must not be
          // treated as zero profanity even when no words were detected.
          messageId: 2014,
          username: "testuser",
          day: "2026-05-18",
          sequence: 44,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // No profanity increment attempted for incomplete identity.
      const incrementCalls = counterFetch.mock.calls.filter((call) =>
        (call[1] as RequestInit).method === "POST" && (call[0] as string).includes("/profanity")
      );
      expect(incrementCalls).toHaveLength(0);
      // Exactly one profanity ack: category profanity, sequence preserved, outcome failed, never zero.
      const profanityAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "profanity";
      });
      expect(profanityAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((profanityAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "profanity",
        messageId: 2014,
        sequence: 44,
        outcome: "failed",
      });
      expect(ackPayload.outcome).not.toBe("zero");
    });

    it("merges local and model profanity without double-counting the same word form", async () => {
      const storage = new Map<string, any>();
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.1,
          explanation: "no legal signal",
          searchQuery: "",
          profanity: {
            hasProfanity: true,
            words: [{ word: "пиздец", count: 1, confidence: 0.9 }],
          },
        }),
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "пиздец какая достаточно длинная фраза для модельной проверки",
          chatId: 12345,
          userId: 67890,
          messageId: 2003,
          username: "testuser",
          day: "2026-05-18",
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(counterFetch).toHaveBeenCalledTimes(1);
      const payload = JSON.parse((counterFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(payload.count).toBe(1);
      expect(payload.words).toEqual([{ word: "пиздец", count: 1 }]);
    });

    it("keeps distinct model profanity word forms when updating counters", async () => {
      const storage = new Map<string, any>();
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.1,
          explanation: "no legal signal",
          searchQuery: "",
          profanity: {
            hasProfanity: true,
            words: [
              { word: "заебал", count: 1, confidence: 0.9 },
              { word: "ебаный", count: 1, confidence: 0.9 },
            ],
          },
        }),
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "заебал этот ебаный достаточно длинный тест",
          chatId: 12345,
          userId: 67890,
          messageId: 2006,
          username: "testuser",
          day: "2026-05-18",
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(counterFetch).toHaveBeenCalledTimes(1);
      const payload = JSON.parse((counterFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(payload.count).toBe(2);
      expect(payload.words).toEqual([
        { word: "заебал", count: 1 },
        { word: "ебаный", count: 1 },
      ]);
    });

    it("does not update profanity counters when the new flag is disabled", async () => {
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };

      await analyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "хуй",
          chatId: 12345,
          userId: 67890,
          messageId: 2004,
          username: "testuser",
          day: "2026-05-18",
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(counterFetch).not.toHaveBeenCalled();
    });

    it("updates counters when the old profanity flag is disabled but the new path is enabled", async () => {
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockEnv.ENABLE_PROFANITY_ANALYSIS = false;
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };

      await analyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "хуй",
          chatId: 12345,
          userId: 67890,
          messageId: 2005,
          username: "testuser",
          day: "2026-05-18",
        }),
        headers: { "Content-Type": "application/json" },
      }));

      expect(counterFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("criminal ack outcomes from queued flush", () => {
    it("acks criminal failed when contextual provider errors for a sequenced queued task", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const errorProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockRejectedValue(new Error("AI service unavailable")),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(errorProvider);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "угрожаю причинить вред людям, это сообщение достаточно длинное для обхода локального детектора",
          chatId: 12345,
          userId: 67890,
          messageId: 2011,
          username: "testuser",
          day: "2026-05-18",
          sequence: 77,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // Exactly one criminal ack: category criminal, original sequence, outcome failed.
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((criminalAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "criminal",
        messageId: 2011,
        sequence: 77,
        outcome: "failed",
      });
      expect(ackPayload.outcome).not.toBe("zero");
    });

    it("falls back to criminal failed when a transient result failure cannot be queued", async () => {
      const storage = new Map<string, any>();
      // Legacy lightweight double without transactions: the durable retry queue
      // cannot be written, so failed remains the only safe terminal outcome.
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const counterFetch = vi.fn(async (url: string, _init?: RequestInit) =>
        new Response(null, { status: url.endsWith('/criminal-result') ? 500 : 200 }));
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const confirmedProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
            decision: "violation",
            evidence: {
              subject: "author",
              object: "victim",
              intent: "threat",
              contextSummary: "direct threat",
              whyNotBenign: "literal threat"
            }
          }],
          totalSeverity: 7,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        }),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(confirmedProvider);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "я тебя убью, это сообщение достаточно длинное для обхода локального детектора",
          chatId: 12345,
          userId: 67890,
          messageId: 2012,
          username: "testuser",
          day: "2026-05-18",
          sequence: 78,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // The serialized result write failed. No independent counter increment may follow.
      expect(counterFetch.mock.calls.filter(([url]) => url.endsWith('/criminal-result'))).toHaveLength(1);
      expect(counterFetch.mock.calls.some(([url]) => url.endsWith('/criminal'))).toBe(false);
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((criminalAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "criminal",
        messageId: 2012,
        sequence: 78,
        outcome: "failed",
      });
      expect(ackPayload.outcome).not.toBe("zero");
      expect(ackPayload.outcome).not.toBe("completed");
    });

    it("falls back to criminal failed when the durable result queue transaction fails", async () => {
      const { storage } = createTransactionalStorage();
      (storage.transaction as any).mockRejectedValueOnce(new Error("temporary storage failure"));
      mockState.storage = storage;
      // The result endpoint fails once, then the fallback transaction that would
      // persist the positive payload also fails. Failed is then the only safe
      // terminal outcome, never an implicit completion.
      const counterFetch = vi.fn(async (url: string, _init?: RequestInit) =>
        new Response(null, { status: String(url).endsWith("/criminal-result") ? 500 : 200 }));
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const confirmedProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
            decision: "violation",
            evidence: {
              subject: "author",
              object: "victim",
              intent: "threat",
              contextSummary: "direct threat",
              whyNotBenign: "literal threat"
            }
          }],
          totalSeverity: 7,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        }),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(confirmedProvider);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "я тебя убью, это сообщение достаточно длинное для обхода локального детектора",
          chatId: 12345,
          userId: 67890,
          messageId: 2013,
          username: "testuser",
          day: "2026-05-18",
          sequence: 79,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      const criminalResultCalls = counterFetch.mock.calls.filter((call) =>
        (call[1] as RequestInit).method === "POST" && (call[0] as string).endsWith("/criminal-result")
      );
      expect(criminalResultCalls).toHaveLength(1);
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((criminalAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "criminal",
        messageId: 2013,
        sequence: 79,
        outcome: "failed",
      });
      expect(ackPayload.outcome).not.toBe("zero");
      expect(ackPayload.outcome).not.toBe("completed");
    });

    it("detects a non-OK /ack response and logs only safe metadata for profanity ack", async () => {
      const storage = new Map<string, any>();
      // /ack returns 500: the helper must detect it (not silently succeed),
      // log safe metadata only, and keep the best-effort pipeline semantics.
      const counterFetch = vi.fn().mockResolvedValue(new Response("error", { status: 500 }));
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
      };
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = true;
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_PREFILTER_MODEL = "gpt-5-nano";
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        output_text: JSON.stringify({
          shouldAnalyze: false,
          reason: "none",
          confidence: 0.1,
          explanation: "no legal signal",
          searchQuery: "",
          profanity: {
            hasProfanity: true,
            words: [{ word: "заебал", count: 1, confidence: 0.9 }],
          },
        }),
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "заебал заебал обычная достаточно длинная фраза для модельной проверки",
          chatId: 12345,
          userId: 67890,
          messageId: 2015,
          username: "testuser",
          day: "2026-05-18",
          sequence: 45,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // Non-OK /ack was detected exactly once for profanity category.
      const profanityAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "profanity";
      });
      expect(profanityAckCalls.length).toBeGreaterThan(0);
      // Pipeline kept running: criminal zero ack still issued after non-OK profanity ack.
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls.length).toBeGreaterThan(0);

      // Safe metadata only: op/category/outcome/status; never response body.
      const warnCalls = consoleWarnSpy.mock.calls.filter((call) => {
        const data = call[1] as Record<string, unknown>;
        return data?.op === 'ack' && data.category === 'profanity';
      });
      expect(warnCalls.length).toBeGreaterThan(0);
      for (const call of warnCalls) {
        const data = call[1] as Record<string, unknown>;
        expect(data.op).toBe("ack");
        expect(data.category).toBe("profanity");
        expect(["failed", "zero", "skipped"]).toContain(data.outcome);
        expect(data.status).toBe(500);
        // No raw response body / payload leakage.
        expect(JSON.stringify(call)).not.toMatch(/error|Internal Server Error/i);
      }
    });

    it("detects a non-OK /ack response for criminal ack and still finishes the batch", async () => {
      const storage = new Map<string, any>();
      const counterFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).includes("/criminal")) {
          return new Response("Internal Server Error", { status: 500 });
        }
        // Any /ack (profanity or criminal) returns 500: both must be detected.
        return new Response("error", { status: 500 });
      });
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const confirmedProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
            decision: "violation",
            evidence: {
              subject: "author",
              object: "victim",
              intent: "threat",
              contextSummary: "direct threat",
              whyNotBenign: "literal threat"
            }
          }],
          totalSeverity: 7,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        }),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(confirmedProvider);
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "я тебя убью, это сообщение достаточно длинное для обхода локального детектора",
          chatId: 12345,
          userId: 67890,
          messageId: 2016,
          username: "testuser",
          day: "2026-05-18",
          sequence: 80,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // /criminal increment failed exactly once → criminal failed ack attempted.
      const criminalIncrementCalls = counterFetch.mock.calls.filter((call) =>
        (call[1] as RequestInit).method === "POST" && (call[0] as string).includes("/criminal")
      );
      expect(criminalIncrementCalls).toHaveLength(1);
      // Criminal ack was attempted, retried once after the transient 500, and still detected.
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls).toHaveLength(2);
      expect(criminalAckCalls[1][1].body).toBe(criminalAckCalls[0][1].body);

      // Safe metadata logged for the criminal ack, no raw response content.
      const criminalWarnCalls = consoleWarnSpy.mock.calls.filter((call) =>
        (call[1] as Record<string, unknown>)?.category === "criminal"
      );
      expect(criminalWarnCalls.length).toBeGreaterThan(0);
      for (const call of criminalWarnCalls) {
        const data = call[1] as Record<string, unknown>;
        expect(data.op).toBe("ack");
        expect(data.status).toBe(500);
        expect(["completed", "zero", "skipped", "failed"]).toContain(data.outcome);
        expect(JSON.stringify(call)).not.toMatch(/error|Internal Server Error/i);
      }
    });

    it("acks criminal completed for a known-user violation alongside the implicit /criminal increment", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const confirmedProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
            decision: "violation",
            evidence: {
              subject: "author",
              object: "victim",
              intent: "threat",
              contextSummary: "direct threat",
              whyNotBenign: "literal threat"
            }
          }],
          totalSeverity: 7,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        }),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(confirmedProvider);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "я тебя убью, это сообщение достаточно длинное для обхода локального детектора",
          chatId: 12345,
          userId: 67890,
          messageId: 2101,
          username: "testuser",
          day: "2026-05-18",
          sequence: 81,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // Known user: the implicit /criminal completed increment still fires
      // exactly once (per-user/per-article aggregates are written).
      const criminalIncrementCalls = counterFetch.mock.calls.filter((call) =>
        (call[1] as RequestInit).method === "POST" && (call[0] as string).includes("/criminal")
      );
      expect(criminalIncrementCalls).toHaveLength(1);

      // The explicit completed ack now also fires for the known-user path;
      // CountersDO treats it as an idempotent no-op. Exactly one criminal ack.
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((criminalAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "criminal",
        messageId: 2101,
        sequence: 81,
        outcome: "completed",
      });
      expect(ackPayload.outcome).not.toBe("failed");
      expect(ackPayload.outcome).not.toBe("zero");
    });

    it("acks criminal completed for an anonymous (userId 0) violation so the sequence resolves", async () => {
      const storage = new Map<string, any>();
      mockState.storage = {
        get: vi.fn((key: string) => Promise.resolve(storage.get(key))),
        put: vi.fn((key: string, value: any) => {
          storage.set(key, value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn().mockResolvedValue(undefined),
      };
      const counterFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const confirmedProvider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
            decision: "violation",
            evidence: {
              subject: "author",
              object: "victim",
              intent: "threat",
              contextSummary: "direct threat",
              whyNotBenign: "literal threat"
            }
          }],
          totalSeverity: 7,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        }),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(confirmedProvider);
      const queueAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);

      await queueAnalyzer.fetch(new Request("http://localhost/enqueue", {
        method: "POST",
        body: JSON.stringify({
          text: "я тебя убью, это сообщение достаточно длинное для обхода локального детектора",
          chatId: 12345,
          userId: 0,
          messageId: 2102,
          username: "anonymous-admin",
          day: "2026-05-18",
          sequence: 82,
        }),
        headers: { "Content-Type": "application/json" },
      }));

      // Anonymous events also require the CountersDO erasure lock, without a user increment.
      const writes = counterFetch.mock.calls.filter(([url]) => url.endsWith('/criminal-result'));
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0][1].body)).toMatchObject({
        userId: 0,
        sequence: 82,
        generation: "legacy",
      });
      expect(mockEnv.DB.prepare).not.toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO criminal_violations")
      );

      // THE FIX: exactly one criminal completed ack resolves the otherwise-hung
      // sequence. /ack requires only chatId/day/sequence/category/outcome — no
      // userId dependency — so progress closes even when /criminal could not.
      const criminalAckCalls = counterFetch.mock.calls.filter((call) => {
        const requestInit = call[1] as RequestInit;
        if (requestInit.method !== "POST" || !(call[0] as string).includes("/ack")) {
          return false;
        }
        return (JSON.parse(requestInit.body as string) as any).category === "criminal";
      });
      expect(criminalAckCalls).toHaveLength(1);
      const ackPayload = JSON.parse((criminalAckCalls[0][1] as RequestInit).body as string);
      expect(ackPayload).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        category: "criminal",
        messageId: 2102,
        sequence: 82,
        outcome: "completed",
      });
      expect(ackPayload.outcome).not.toBe("failed");
      expect(ackPayload.outcome).not.toBe("zero");
      expect(ackPayload.userId).toBeUndefined();
    });
  });

  describe("criminal positive result redelivery", () => {
    const generation = "11111111-1111-4111-8111-111111111111";
    const baseTask = {
      text: "я тебя убью, это сообщение достаточно длинное для обхода локального детектора",
      chatId: 12345,
      userId: 67890,
      messageId: 2021,
      username: "testuser",
      day: "2026-05-18",
      sequence: 91,
      generation,
    };

    function setup(resultStatuses: Array<number | "throw"> = []) {
      const { data, storage, getAlarm } = createTransactionalStorage();
      mockState.storage = storage;
      resetChatSettingsCache();
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 1;
      mockEnv.CRIMINAL_AI_PREFILTER_ENABLED = false;
      mockEnv.CRIMINAL_FINAL_JUDGE_ENABLED = false;
      mockEnv.ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER = false;
      const statuses = [...resultStatuses];
      const resultCalls: any[] = [];
      const ackCalls: any[] = [];
      const counterFetch = vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path === "/criminal-result") {
          resultCalls.push(JSON.parse(String(init?.body)));
          const status = statuses.shift() ?? 200;
          if (typeof status === "string") throw new Error("Counter disconnected");
          return new Response(status === 200 ? "ok" : null, { status });
        }
        if (path === "/ack") ackCalls.push(JSON.parse(String(init?.body)));
        return new Response("ok", { status: 200 });
      });
      mockEnv.COUNTERS_DO = {
        idFromName: vi.fn().mockReturnValue("test-id"),
        get: vi.fn().mockReturnValue({ fetch: counterFetch }),
      };
      const provider = {
        getProviderInfo: vi.fn().mockReturnValue({ name: "openrouter", model: "mock" }),
        validateConfig: vi.fn(),
        analyzeCriminalCodeWithContext: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [{
            article: "119",
            subarticle: null,
            articleTitle: "Угроза убийством или причинением тяжкого вреда здоровью",
            quote: "я тебя убью",
            punishment: "обязательные работы",
            severity: 7,
            confidence: 0.91,
            decision: "violation",
            evidence: {
              subject: "author",
              object: "victim",
              intent: "threat",
              contextSummary: "direct threat",
              whyNotBenign: "literal threat"
            }
          }],
          totalSeverity: 7,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        }),
      };
      ProviderFactory.createProvider = vi.fn().mockReturnValue(provider);
      return {
        data, storage, getAlarm, resultCalls, ackCalls, provider, counterFetch,
        async enqueue(
          overrides: Record<string, unknown> = {},
          before?: (instance: CriminalCodeAnalyzerDO) => void,
        ) {
          const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
          before?.(instance);
          const response = await instance.fetch(new Request("http://localhost/enqueue", {
            method: "POST",
            body: JSON.stringify({ ...baseTask, ...overrides }),
            headers: { "Content-Type": "application/json" },
          }));
          expect(response.status).toBe(200);
          return instance;
        },
        async tick() {
          const due = getAlarm();
          expect(typeof due).toBe("number");
          await storage.deleteAlarm();
          vi.setSystemTime(due as number);
          await new CriminalCodeAnalyzerDO(mockState, mockEnv).alarm();
        },
      };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const resultKeys = (data: Map<string, unknown>) =>
      [...data.keys()].filter(key => key.startsWith("criminal-result:") ||
        key.startsWith("pending-criminal-result:"));

    it("queues a transient /criminal-result failure and replays it without another AI call", async () => {
      const h = setup([500]);

      await h.enqueue();

      expect(h.provider.analyzeCriminalCodeWithContext).toHaveBeenCalledTimes(1);
      expect(h.resultCalls).toHaveLength(1);
      expect(h.ackCalls.filter(call => call.category === "criminal")).toEqual([]);
      expect(resultKeys(h.data)).toHaveLength(2);
      const entry = [...h.data.values()].find((value: any) =>
        Array.isArray(value?.payload?.violations)) as any;
      expect(entry.payload).toEqual(h.resultCalls[0]);
      expect(h.getAlarm()).toBe(Date.now() + 60_000);

      await h.tick();

      expect(h.resultCalls).toHaveLength(2);
      expect(h.resultCalls[1]).toEqual(h.resultCalls[0]);
      expect(h.provider.analyzeCriminalCodeWithContext).toHaveBeenCalledTimes(1);
      const criminalAcks = h.ackCalls.filter(call => call.category === "criminal");
      expect(criminalAcks).toHaveLength(1);
      expect(criminalAcks[0]).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        messageId: 2021,
        sequence: 91,
        generation,
        outcome: "completed",
      });
      expect(resultKeys(h.data)).toEqual([]);
      expect(h.getAlarm()).toBeNull();
    });

    it("backs off repeated transient failures and eventually delivers the original payload", async () => {
      const h = setup([500, 503]);

      await h.enqueue();
      expect(h.resultCalls).toHaveLength(1);
      expect(h.getAlarm()).toBe(Date.now() + 60_000);

      await h.tick();
      expect(h.resultCalls).toHaveLength(2);
      expect(h.getAlarm()).toBe(Date.now() + 120_000);
      expect(h.ackCalls.filter(call => call.category === "criminal")).toEqual([]);

      await h.tick();
      expect(h.resultCalls).toHaveLength(3);
      expect(h.resultCalls[2]).toEqual(h.resultCalls[0]);
      expect(h.provider.analyzeCriminalCodeWithContext).toHaveBeenCalledTimes(1);
      expect(h.ackCalls.filter(call => call.category === "criminal")).toHaveLength(1);
      expect(resultKeys(h.data)).toEqual([]);
      expect(h.getAlarm()).toBeNull();
    });

    it("does not fail a deferred result when a later task in the batch is interrupted", async () => {
      const h = setup([500]);
      mockEnv.CRIMINAL_QUEUE_BATCH_SIZE = 2;
      await h.enqueue({ messageId: 2021, sequence: 91 });
      let analysisCalls = 0;
      const instance = await h.enqueue(
        { messageId: 2022, sequence: 92, username: "second" },
        (target) => {
          vi.spyOn(target as any, "recordFinalAnalysisRequest").mockImplementation(async () => {
            analysisCalls++;
            if (analysisCalls >= 2) throw new Error("KV failure");
          });
        },
      );

      expect(analysisCalls).toBe(2);
      expect(h.resultCalls).toHaveLength(1);
      expect(h.ackCalls.filter(call => call.category === "criminal" &&
        call.messageId === 2021 && call.outcome === "failed")).toEqual([]);
      const secondFailure = h.ackCalls.filter(call => call.category === "criminal" &&
        call.messageId === 2022);
      expect(secondFailure).toHaveLength(1);
      expect(secondFailure[0].outcome).toBe("failed");

      const entry = [...h.data.values()].find((value: any) =>
        value?.payload?.messageId === 2021) as any;
      expect(entry).toBeDefined();
      await h.storage.deleteAlarm();
      vi.setSystemTime(entry.due);
      await instance.alarm();
      const firstAcks = h.ackCalls.filter(call => call.category === "criminal" &&
        call.messageId === 2021);
      expect(firstAcks).toHaveLength(1);
      expect(firstAcks[0].outcome).toBe("completed");
      expect(h.resultCalls).toHaveLength(2);
      expect(resultKeys(h.data)).toEqual([]);
    });

    it("treats a permanent /criminal-result rejection as failed without queueing", async () => {
      const h = setup([409]);

      await h.enqueue();

      expect(h.resultCalls).toHaveLength(1);
      const criminalAcks = h.ackCalls.filter(call => call.category === "criminal");
      expect(criminalAcks).toHaveLength(1);
      expect(criminalAcks[0]).toMatchObject({
        chatId: 12345,
        day: "2026-05-18",
        messageId: 2021,
        sequence: 91,
        generation,
        outcome: "failed",
      });
      expect(resultKeys(h.data)).toEqual([]);
      expect(h.getAlarm()).toBeNull();
    });

    it("drops queued positive results on /forget without redelivering them", async () => {
      const h = setup([500]);

      await h.enqueue();
      expect(resultKeys(h.data)).toHaveLength(2);
      expect(h.getAlarm()).not.toBeNull();

      const instance = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      const response = await instance.fetch(new Request("https://do/forget", { method: "POST" }));
      expect(response.status).toBe(200);
      expect(h.data.size).toBe(0);
      expect(h.getAlarm()).toBeNull();

      await new CriminalCodeAnalyzerDO(mockState, mockEnv).alarm();
      expect(h.resultCalls).toHaveLength(1);
      expect(h.provider.analyzeCriminalCodeWithContext).toHaveBeenCalledTimes(1);
    });

    it("skips a queued result after the chat disables criminal analysis", async () => {
      const h = setup([500]);
      await h.enqueue();

      const rows: Record<string, { version: number; storageMode: string; criminalEnabled: boolean }> = {
        global: { version: 1, storageMode: "history", criminalEnabled: true },
        "chat:12345": { version: 1, storageMode: "history", criminalEnabled: false },
      };
      mockEnv.DB.prepare = vi.fn(() => ({
        bind: vi.fn((scope: string) => ({
          first: vi.fn(async () => (
            scope.startsWith('chat:') ? { settings_json: JSON.stringify(rows.global), chat_json: JSON.stringify(rows[scope]) }
          : rows[scope] ? { settings_json: JSON.stringify(rows[scope]) } : null
          )),
        })),
      }));
      resetChatSettingsCache();

      await h.tick();

      expect(h.resultCalls).toHaveLength(1);
      const criminalAcks = h.ackCalls.filter(call => call.category === "criminal");
      expect(criminalAcks).toHaveLength(1);
      expect(criminalAcks[0]).toMatchObject({ outcome: "skipped", sequence: 91 });
      expect(resultKeys(h.data)).toEqual([]);
      expect(h.getAlarm()).toBeNull();
    });

    it("does not rewrite a queued result after /forget wins during a replay", async () => {
      const h = setup([500]);
      const instance = await h.enqueue();
      const due = h.getAlarm();
      expect(typeof due).toBe("number");
      await h.storage.deleteAlarm();
      vi.setSystemTime(due as number);
      h.counterFetch.mockImplementationOnce(async () => {
        await instance.fetch(new Request("https://do/forget", { method: "POST" }));
        throw new Error("disconnected");
      });

      await instance.alarm();

      expect(h.data.size).toBe(0);
      expect(h.getAlarm()).toBeNull();
    });

    it("removes a delivered result before running its admin report hook", async () => {
      const { data, storage, getAlarm } = createTransactionalStorage();
      const payload = {
        chatId: 12345,
        messageId: 2021,
        userId: 67890,
        violations: [{
          article: "119",
          subarticle: null,
          articleTitle: "Угроза убийством",
          quote: "я тебя убью",
          punishment: "обязательные работы",
          severity: 7,
          confidence: 0.91,
        }],
        day: "2026-05-18",
        ts: 1778112000,
        textPreview: null,
        sequence: 91,
        generation,
        username: "testuser",
      };
      await deferCriminalResult(storage, payload, undefined);
      vi.setSystemTime(getAlarm() as number);
      (storage.transaction as any).mockRejectedValueOnce(new Error("cleanup failed"));
      const deliver = vi.fn(async () => "delivered" as const);
      const afterDelivered = vi.fn(async () => {});

      await expect(
        drainCriminalResults(storage, deliver, () => false, afterDelivered),
      ).rejects.toThrow("cleanup failed");
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(afterDelivered).not.toHaveBeenCalled();
      expect([...data.keys()].some(key => key.startsWith("criminal-result:"))).toBe(true);

      await drainCriminalResults(storage, deliver, () => false, afterDelivered);
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(afterDelivered).toHaveBeenCalledTimes(1);
      expect([...data.keys()].some(key => key.startsWith("criminal-result:") ||
        key.startsWith("pending-criminal-result:"))).toBe(false);
    });
  });

  describe("database operations", () => {
    it("should store violations in database when found", async () => {
      // Mock cache miss to ensure fresh analysis
      mockEnv.HISTORY.get.mockResolvedValue(null);
      
      // Restore the original mock provider that returns violations
      const violationProvider = {
        analyzeCriminalCode: vi.fn().mockResolvedValue({
          hasViolations: true,
          violations: [
            {
              article: "282",
              description: "Призываю к насилию против определенной группы людей",
              severity: 5,
              confidence: 0.9
            }
          ],
          totalSeverity: 5,
          riskLevel: "high",
          analysisTimestamp: Date.now()
        })
      };
      
      ProviderFactory.createProvider = vi.fn().mockResolvedValue(violationProvider);
      
      // Create a new analyzer instance for this test to ensure fresh provider
      const testAnalyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      
      const requestBody = {
        text: "Призываю к насилию против определенной группы людей",
        chatId: 12345,
        userId: 67890,
        messageId: 111
      };

      const request = new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify(requestBody),
        headers: { "Content-Type": "application/json" },
      });

      const response = await testAnalyzer.fetch(request);
      const result = await response.json() as CriminalAnalysisResult;
      
      // Verify violations were found and database operations were called
      expect(result.hasViolations).toBe(true);
      expect(mockEnv.DB.prepare).toHaveBeenCalled();
    });
  });

  describe("privacy-safe error logging", () => {
    it("never logs raw error message containing simulated telegram text", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      // Force initialization failure with an error whose message mimics user text.
      ProviderFactory.createProvider = vi.fn().mockRejectedValue(
        new Error("simulated telegram text: я тебя убью")
      );
      mockState.blockConcurrencyWhile = vi.fn((fn: () => Promise<any>) => fn());

      const analyzer = new CriminalCodeAnalyzerDO(mockState, mockEnv);
      await analyzer.fetch(new Request("http://localhost/analyze", {
        method: "POST",
        body: JSON.stringify({ text: "длинная проверяемая фраза", chatId: 1, userId: 2, messageId: 3 }),
        headers: { "Content-Type": "application/json" },
      }));

      const calls = consoleErrorSpy.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        // No raw error object, message, or stack may reach the logger.
        expect(call[0]).not.toContain("я тебя убью");
        expect(JSON.stringify(call)).not.toContain("simulated telegram text");
        // Safe metadata retained.
        if (call[1] && typeof call[1] === "object") {
          const data = call[1] as Record<string, unknown>;
          expect(data.errorClass).toBe("Error");
        }
      }
    });
  });
});
