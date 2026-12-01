import { describe, it, expect, vi } from 'vitest';
import { hashLogId, installLogRedaction, redactLogArgs } from '../src/core/log-redaction';

const SENTINEL = 'секретное сообщение участника';
const TOKEN = '123456789:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKKll';
const GROUP = -1001234567890;

describe('log redaction', () => {
  it('removes message content, usernames, raw ids, stacks and secrets from structured logs', () => {
    const error = new Error(`Telegram failed for https://api.telegram.org/bot${TOKEN}/sendMessage`);
    const [message, data] = redactLogArgs([
      `webhook for ${GROUP}`,
      {
        chatId: GROUP,
        userId: 42,
        chat: GROUP.toString(36),
        username: 'alice',
        text: SENTINEL,
        quote: SENTINEL,
        rawResponse: SENTINEL,
        stack: error.stack,
        url: `https://example.com/tg/${TOKEN}/webhook?secret=1`,
        error: error.message,
        nested: { message: { text: SENTINEL, from: { first_name: 'Alice', id: 42 } } },
        caught: error,
        count: 3,
      },
    ]) as [string, any];

    const serialized = JSON.stringify([message, data]);
    expect(serialized).not.toContain(SENTINEL);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('Alice');
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(String(GROUP));
    expect(data.userId).toBe(hashLogId(42));
    expect(data.nested.message.from.id).toBe(hashLogId(42));
    expect(serialized).not.toContain('at ');
    expect(data.chatId).toBe(hashLogId(GROUP));
    expect(data.count).toBe(3);
    expect(data.url).toBe('https://example.com/tg/[token]/webhook');
    expect(data.caught).toEqual({ errorName: 'Error', message: `[redacted:${error.message.length}]` });
  });

  it('hashes user and private-chat IDs written into free-form strings', () => {
    const [line] = redactLogArgs(['failed for user 5123456789 in chat -987654321, took 120 ms']) as [string];
    expect(line).not.toContain('5123456789');
    expect(line).not.toContain('987654321');
    expect(line).toContain(hashLogId('5123456789'));
    expect(line).toContain('120 ms');
  });

  it('replaces bare string arguments after the message', () => {
    const args = redactLogArgs(['provider input', SENTINEL]);
    expect(args).toEqual(['provider input', `[redacted:${SENTINEL.length}]`]);
  });

  it('truncates long free-form error strings', () => {
    const [data] = redactLogArgs([{ error: 'x'.repeat(500) }]) as [{ error: string }];
    expect(data.error.length).toBeLessThan(200);
  });

  it('wraps console methods once so every log site is covered', () => {
    const sink = vi.fn();
    const fakeConsole = { log: sink, info: sink, warn: sink, error: sink, debug: sink } as unknown as Console;
    installLogRedaction(fakeConsole);
    installLogRedaction(fakeConsole);
    fakeConsole.error('provider parse failed', { rawResponse: SENTINEL, chatId: GROUP });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sink.mock.calls)).not.toContain(SENTINEL);
    expect(JSON.stringify(sink.mock.calls)).not.toContain(String(GROUP));
  });
});
