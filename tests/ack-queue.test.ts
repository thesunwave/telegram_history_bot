import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableObjectState } from '@cloudflare/workers-types';
import type { Env } from '../src/core/env';
import { CriminalCodeAnalyzerDO } from '../src/durable-objects/criminal-code-analyzer-do';
import { sendProgressAck } from '../src/features/stats/progress-ack';

const identity = { chatId: -4567, messageId: 99, generation: 'e565e164-10f3-4f89-8703-8db9cba586b0', day: '2026-12-25', sequence: 1 };
const ack = { ...identity, category: 'criminal', outcome: 'zero' };
const minute = 60_000;

function harness() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => data.set(key, structuredClone(value)),
    delete: async (key: string) => data.delete(key),
    deleteAll: async () => data.clear(),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => { alarm = at; },
    deleteAlarm: async () => { alarm = null; },
    list: async ({ prefix, limit }: { prefix: string; limit: number }) =>
      new Map([...data].filter(([key]) => key.startsWith(prefix)).sort().slice(0, limit)),
    transaction: async (run: (tx: unknown) => Promise<void>) => run(storage),
  };
  const state = {
    storage, blockConcurrencyWhile: (run: () => Promise<unknown>) => run(),
  } as unknown as DurableObjectState;
  const send = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 503 }));
  const post = (url: string, init: RequestInit) => instance.fetch(new Request(url, init));
  const env = {
    COUNTERS_DO: { idFromName: String, get: () => ({ fetch: send }) },
    CRIMINAL_CODE_ANALYZER_DO: { idFromName: String, get: () => ({ fetch: post }) },
  } as unknown as Env;
  const instance = new CriminalCodeAnalyzerDO(state, env);
  return {
    env, data, storage, send, instance, post,
    tick: async () => {
      if (alarm === null) throw new Error('No alarm');
      vi.setSystemTime(alarm);
      alarm = null;
      await new CriminalCodeAnalyzerDO(state, env).alarm();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('durable acknowledgement delivery', () => {
  it('survives restarts, backs off up to an hour and replays only the original ack', async () => {
    const { env, storage, send, tick, data } = harness();
    send.mockRejectedValueOnce(new Error('private'));
    await sendProgressAck(env, identity, 'criminal', 'zero');
    expect(send).toHaveBeenCalledTimes(2);
    for (const delay of [1, 2, 4, 8, 16, 32, 60, 60]) {
      expect(await storage.getAlarm()).toBe(Date.now() + delay * minute);
      expect(data.size).toBe(2); // one identity marker and one scheduled entry
      await tick();
    }
    send.mockResolvedValue(new Response('ok'));
    await tick();
    expect(data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
    for (const [index, [url, init]] of send.mock.calls.entries()) {
      expect(url).toBe(index < 2 ? 'https://do/ack' : 'https://do/ack-replay');
      expect(JSON.parse(String(init.body))).toEqual(ack);
    }
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('-4567');
  });

  it('stores no message content and respects an earlier alarm', async () => {
    const { storage, data, tick, post, send } = harness();
    const start = Date.now();
    await storage.setAlarm(start + 100);
    const res = await post('https://do/defer-ack', {
      method: 'POST', body: JSON.stringify({ ...ack, text: 'private', username: 'private' }),
    });
    expect(res.status).toBe(202);
    expect(JSON.stringify([...data])).not.toContain('private');
    expect(await storage.getAlarm()).toBe(start + 100);
    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(await storage.getAlarm()).toBe(start + minute);
    send.mockResolvedValue(new Response(null, { status: 400 }));
    await tick();
    expect(send).toHaveBeenCalledOnce();
    expect(await storage.getAlarm()).toBeNull();
    expect(data.size).toBe(0);
  });

  it('does not recreate a forgotten queue after a failed in-flight request', async () => {
    const { env, send, instance, storage, data, post } = harness();
    await sendProgressAck(env, identity, 'profanity', 'failed');
    vi.advanceTimersByTime(minute);
    send.mockImplementationOnce(async () => {
      await post('https://do/forget', { method: 'POST' });
      throw new Error('disconnected');
    });
    await instance.alarm();
    expect(data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('bounds each drain and preserves the remaining tail', async () => {
    const { env, send, tick, data } = harness();
    for (let sequence = 1; sequence <= 10; sequence++) {
      await sendProgressAck(env, { ...identity, sequence }, 'criminal', 'skipped');
    }
    send.mockResolvedValue(new Response('ok'));
    await tick();
    expect([...data.keys()].filter(key => key.startsWith('progress-ack:'))).toHaveLength(2);
    await tick();
    expect(data.size).toBe(0);
  });

  it('queues a local analyzer outcome without a self-fetch or another AI call', async () => {
    const { env, instance, data, send, tick } = harness();
    const self = vi.spyOn(env.CRIMINAL_CODE_ANALYZER_DO, 'get');
    data.set('criminal_analysis_queue', [{ ...identity, text: 'private', userId: 7 }]);
    vi.spyOn(instance as unknown as { initialize(): Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    vi.spyOn(instance as unknown as { isAnalysisAllowed(): Promise<boolean> }, 'isAnalysisAllowed')
      .mockResolvedValue(false);
    await instance.alarm();
    expect(data.get('criminal_analysis_queue')).toEqual([]);
    expect(self).not.toHaveBeenCalled();
    expect(JSON.stringify([...data])).not.toContain('private');
    send.mockClear().mockResolvedValue(new Response('ok'));
    await tick();
    expect(send.mock.calls.map(([, request]) => JSON.parse(String(request.body)))).toEqual([
      { ...identity, category: 'criminal', outcome: 'skipped' },
      { ...identity, category: 'profanity', outcome: 'skipped' },
    ]);
  });

  it('does not reinsert an outcome if erasure wins just before the transaction starts', async () => {
    const { instance, storage, data, post } = harness();
    data.set('criminal_analysis_queue', [{ ...identity, text: 'private', userId: 7 }]);
    vi.spyOn(instance as unknown as { initialize(): Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    vi.spyOn(instance as unknown as { isAnalysisAllowed(): Promise<boolean> }, 'isAnalysisAllowed')
      .mockResolvedValue(false);
    const transaction = vi.spyOn(storage, 'transaction').mockImplementationOnce(async run => {
      await post('https://do/forget', { method: 'POST' });
      return run(storage);
    });
    await instance.alarm();
    expect(transaction).toHaveBeenCalledOnce();
    expect(data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('coalesces repeated deferrals across retries without resetting the original schedule', async () => {
    const { send, tick, storage, post, data } = harness();
    const enqueue = () => post('https://do/defer-ack', {
      method: 'POST', body: JSON.stringify(ack),
    });
    await enqueue();
    vi.advanceTimersByTime(100);
    await enqueue();
    await tick();
    const due = Date.now() + 2 * minute;
    await enqueue();
    expect(await storage.getAlarm()).toBe(due);
    send.mockResolvedValue(new Response('ok'));
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('retries persisted pre-upgrade tasks without borrowing a current generation', async () => {
    const { instance, data, send, tick } = harness();
    data.set('criminal_analysis_queue', [{ ...identity, generation: undefined, text: 'private' }]);
    vi.spyOn(instance as unknown as { initialize(): Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    vi.spyOn(instance as unknown as { isAnalysisAllowed(): Promise<boolean> }, 'isAnalysisAllowed')
      .mockResolvedValue(false);
    await instance.alarm();
    send.mockClear().mockResolvedValue(new Response('ok'));
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, init] of send.mock.calls) {
      expect(url).toBe('https://do/ack-replay');
      expect(JSON.parse(String(init.body)).generation).toBe('legacy');
    }
  });

  it('rejects malformed entries before persisting them', async () => {
    const { data, post } = harness();
    const res = await post('https://do/defer-ack', {
      method: 'POST', body: JSON.stringify({ ...ack, sequence: -1 }),
    });
    expect(res.status).toBe(400);
    expect(data.size).toBe(0);
  });
});
