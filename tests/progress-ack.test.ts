import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/core/env';
import { sendProgressAck } from '../src/features/stats/progress-ack';

const identity = { chatId: -123, day: '2026-12-21', messageId: 321, sequence: 7 };

function setup(status: number) {
  const first = vi.fn().mockResolvedValue(new Response('private', { status }));
  const second = vi.fn().mockResolvedValue(new Response('ok'));
  const get = vi.fn().mockReturnValueOnce({ fetch: first }).mockReturnValue({ fetch: second });
  const env = { COUNTERS_DO: { idFromName: String, get } } as unknown as Env;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  return { env, first, second, warn };
}

afterEach(() => vi.restoreAllMocks());

describe('progress acknowledgement delivery', () => {
  it.each([408, 429, 500, 503])('retries HTTP %i once with the same outcome on a fresh stub', async status => {
    const { env, first, second } = setup(status);
    await sendProgressAck(env, identity, 'criminal', 'failed');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(second.mock.calls[0]).toEqual(first.mock.calls[0]);
    expect(JSON.parse(second.mock.calls[0][1].body)).toEqual({
      ...identity, category: 'criminal', outcome: 'failed',
    });
  });

  it('reports an invalid acknowledgement without retrying it', async () => {
    const { env, second, warn } = setup(400);
    await sendProgressAck(env, identity, 'profanity', 'zero');
    expect(second).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      op: 'ack', category: 'profanity', outcome: 'zero', status: 400,
    });
  });

  it('reports the final status without leaking the response or retrying again', async () => {
    const { env, second, warn } = setup(503);
    second.mockResolvedValue(new Response('private', { status: 500 }));
    await sendProgressAck(env, identity, 'criminal', 'skipped');
    expect(second).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), {
      op: 'ack', category: 'criminal', outcome: 'skipped', status: 500,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });
});
