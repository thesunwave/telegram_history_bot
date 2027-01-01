import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../src/index';
import { classifyMessageActivity, recordMessage } from '../src/api/update';
import type { Env } from '../src/core/env';
import type { ExecutionContext } from '@cloudflare/workers-types';
import { createRealD1 } from './helpers/real-d1';

const base = {
  message_id: 1,
  date: 1798667000,
  chat: { id: -1001, type: 'supergroup', title: 'Chat' },
  from: { id: 7, is_bot: false, username: 'alice' },
};

function mockRecordEnv() {
  const historyPut = vi.fn(async (_key: string, _value?: string) => undefined);
  const counterFetch = vi.fn(async () => Response.json({ ok: true, profileWritten: true }));
  const env = {
    TOKEN: 'test-token',
    HISTORY: { put: historyPut },
    COUNTERS_DO: { idFromName: () => 'id', get: () => ({ fetch: counterFetch }) },
    ENABLE_PROFANITY_ANALYSIS: 'false',
    ENABLE_CRIMINAL_ANALYSIS: 'false',
  } as unknown as Env;
  return { env, historyPut, counterFetch };
}

function incPayload(counterFetch: ReturnType<typeof vi.fn>) {
  expect(counterFetch).toHaveBeenCalledTimes(1);
  const init = counterFetch.mock.calls[0][1] as RequestInit;
  return JSON.parse(String(init.body));
}

function historyMessagePut(historyPut: ReturnType<typeof vi.fn>) {
  return historyPut.mock.calls.filter(([key]) => String(key).startsWith('msg:'));
}

describe('classifyMessageActivity', () => {
  it('classifies text by its words and as non-media', () => {
    expect(classifyMessageActivity({ ...base, text: 'Привет, большой мир' }))
      .toEqual({ text: 'Привет, большой мир', media: false, mediaKind: null, words: 3 });
  });

  it('classifies photo/video/GIF/document/audio by caption words', () => {
    const kinds: Record<string, string> = {
      photo: 'photo', video: 'video', animation: 'animation', document: 'document', audio: 'audio',
    };
    for (const field of Object.keys(kinds)) {
      expect(classifyMessageActivity({ ...base, [field]: [{ file_id: 'x' }], caption: 'Два слова' }))
        .toEqual({ text: 'Два слова', media: true, mediaKind: kinds[field], words: 2 });
    }
  });

  it('counts stickers, voice/video notes, polls, locations, contacts and dice without words', () => {
    const content: Array<[Record<string, unknown>, string]> = [
      [{ sticker: { file_id: 's' } }, 'sticker'],
      [{ voice: { file_id: 'v', duration: 4 } }, 'voice'],
      [{ video_note: { file_id: 'n', duration: 5 } }, 'video_note'],
      [{ poll: { id: 'p', question: 'Question?' } }, 'poll'],
      [{ location: { latitude: 1, longitude: 2 } }, 'location'],
      [{ venue: { location: { latitude: 1, longitude: 2 }, title: 'A' } }, 'location'],
      [{ contact: { phone_number: '1', first_name: 'A' } }, 'contact'],
      [{ dice: { emoji: '🎲', value: 4 } }, 'other'],
      [{ game: { title: 'g' } }, 'other'],
      [{ story: { chat: { id: -1 } } }, 'other'],
      [{ invoice: { title: 'i' } }, 'other'],
      [{ paid_media: { paid_media: [] } }, 'other'],
    ];
    for (const [extra, kind] of content) {
      expect(classifyMessageActivity({ ...base, ...extra }))
        .toMatchObject({ media: true, mediaKind: kind, words: 0 });
    }
    // A caption without a known media field is still media so the sum of kind
    // counts matches media_count.
    expect(classifyMessageActivity({ ...base, caption: 'Подпись' }))
      .toEqual({ text: 'Подпись', media: true, mediaKind: 'other', words: 1 });
    expect(classifyMessageActivity({ ...base, text: 'Текст', caption: 'Подпись' }))
      .toEqual({ text: 'Текст', media: true, mediaKind: 'other', words: 1 });
  });

  it('keeps a voice caption out of the word count', () => {
    expect(classifyMessageActivity({ ...base, voice: { file_id: 'v', duration: 4 }, caption: 'Слушай это' }))
      .toEqual({ text: 'Слушай это', media: true, mediaKind: 'voice', words: 0 });
    expect(classifyMessageActivity({ ...base, video_note: { file_id: 'n', duration: 5 }, caption: 'Кружок' }))
      .toEqual({ text: 'Кружок', media: true, mediaKind: 'video_note', words: 0 });
  });

  it('excludes bots, reposts and service messages', () => {
    expect(classifyMessageActivity({ ...base, from: { id: 8, is_bot: true }, photo: [{ file_id: 'p' }] })).toBeNull();
    expect(classifyMessageActivity({
      ...base, photo: [{ file_id: 'p' }], forward_origin: { type: 'user', sender_user: { id: 9, is_bot: false } },
    })).toBeNull();
    expect(classifyMessageActivity({ ...base, forward_date: 1798666990, sticker: { file_id: 's' } })).toBeNull();
    expect(classifyMessageActivity({
      ...base, new_chat_members: [{ id: 10, is_bot: false, first_name: 'Bob' }],
    })).toBeNull();
    expect(classifyMessageActivity({ ...base, pinned_message: { message_id: 2 } })).toBeNull();
    // Payment receipts are service messages, not user activity.
    expect(classifyMessageActivity({
      ...base,
      successful_payment: { currency: 'USD', total_amount: 100, invoice_payload: 'p' },
    })).toBeNull();
    expect(classifyMessageActivity(base)).toBeNull();
    expect(classifyMessageActivity(null)).toBeNull();
  });
});

describe('recordMessage media activity', () => {
  it('counts a photo without caption but stores no empty history entry', async () => {
    const { env, historyPut, counterFetch } = mockRecordEnv();
    await recordMessage({ ...base, photo: [{ file_id: 'p' }] }, env);
    expect(incPayload(counterFetch)).toMatchObject({
      mediaCount: 1, mediaKind: 'photo', wordCount: 0, messageId: 1,
    });
    expect(historyMessagePut(historyPut)).toHaveLength(0);
  });

  it('counts caption words and stores the caption in history', async () => {
    const { env, historyPut, counterFetch } = mockRecordEnv();
    await recordMessage({ ...base, photo: [{ file_id: 'p' }], caption: 'Два слова' }, env);
    expect(incPayload(counterFetch)).toMatchObject({ mediaCount: 1, mediaKind: 'photo', wordCount: 2 });
    const puts = historyMessagePut(historyPut);
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0][1])).text).toBe('Два слова');
  });

  it('keeps text messages non-media and stores their text', async () => {
    const { env, historyPut, counterFetch } = mockRecordEnv();
    await recordMessage({ ...base, text: 'Одно' }, env);
    expect(incPayload(counterFetch)).toMatchObject({ mediaCount: 0, wordCount: 1 });
    expect(incPayload(counterFetch).mediaKind).toBeUndefined();
    const puts = historyMessagePut(historyPut);
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0][1])).text).toBe('Одно');
  });

  it('counts a sticker as media with no words and no history entry', async () => {
    const { env, historyPut, counterFetch } = mockRecordEnv();
    await recordMessage({ ...base, sticker: { file_id: 's' } }, env);
    expect(incPayload(counterFetch)).toMatchObject({ mediaCount: 1, mediaKind: 'sticker', wordCount: 0 });
    expect(historyMessagePut(historyPut)).toHaveLength(0);
  });

  it('counts voice and video notes while preserving their media counters', async () => {
    const voice = mockRecordEnv();
    await recordMessage({ ...base, voice: { file_id: 'v', duration: 5 } }, voice.env);
    expect(incPayload(voice.counterFetch)).toMatchObject({
      mediaCount: 1, mediaKind: 'voice', wordCount: 0, voiceCount: 1, voiceDurationSeconds: 5,
    });
    expect(historyMessagePut(voice.historyPut)).toHaveLength(0);

    const note = mockRecordEnv();
    await recordMessage({ ...base, video_note: { file_id: 'n', duration: 9 } }, note.env);
    expect(incPayload(note.counterFetch)).toMatchObject({
      mediaCount: 1, mediaKind: 'video_note', wordCount: 0, videoNoteCount: 1, videoNoteDurationSeconds: 9,
    });
    expect(historyMessagePut(note.historyPut)).toHaveLength(0);
  });

  it('counts a captioned voice note with zero words and keeps the caption in history', async () => {
    const { env, historyPut, counterFetch } = mockRecordEnv();
    await recordMessage({
      ...base, voice: { file_id: 'v', duration: 5 }, caption: 'Слушай это',
    }, env);
    expect(incPayload(counterFetch)).toMatchObject({
      mediaCount: 1, mediaKind: 'voice', wordCount: 0, voiceCount: 1, voiceDurationSeconds: 5,
    });
    const puts = historyMessagePut(historyPut);
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0][1])).text).toBe('Слушай это');
  });

  it('still skips reposts, bots and service messages entirely', async () => {
    for (const message of [
      { ...base, photo: [{ file_id: 'p' }], forward_origin: { type: 'user', sender_user: { id: 9, is_bot: false } } },
      { ...base, from: { id: 8, is_bot: true }, photo: [{ file_id: 'p' }] },
      { ...base, new_chat_members: [{ id: 10, is_bot: false, first_name: 'Bob' }] },
    ]) {
      const { env, historyPut, counterFetch } = mockRecordEnv();
      await recordMessage(message, env);
      expect(counterFetch).not.toHaveBeenCalled();
      expect(historyPut).not.toHaveBeenCalled();
    }
  });
});

describe('webhook media counting', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes a photo-only update through the webhook into CountersDO as media activity', async () => {
    const d1 = createRealD1();
    const historyPut = vi.fn(async (_key: string, _value?: string) => undefined);
    const counterFetch = vi.fn(async () => Response.json({ ok: true, profileWritten: true }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, result: true })));
    const env = {
      TOKEN: 'test-token',
      SECRET: 'test-secret',
      RAW_MESSAGE_STORAGE_MODE: 'stats_only',
      DB: d1.db,
      HISTORY: { put: historyPut },
      COUNTERS_DO: { idFromName: () => 'id', get: () => ({ fetch: counterFetch }) },
      ENABLE_PROFANITY_ANALYSIS: 'false',
      ENABLE_CRIMINAL_ANALYSIS: 'false',
      ENABLE_CONVERSATION_ACHIEVEMENTS: 'false',
    } as unknown as Env;
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { tasks.push(p); } } as unknown as ExecutionContext;

    const response = await worker.fetch(new Request('https://bot.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-secret', 'content-type': 'application/json' },
      body: JSON.stringify({
        update_id: 1,
        message: { ...base, message_id: 10, photo: [{ file_id: 'p' }] },
      }),
    }), env, ctx);
    expect(response.status).toBe(200);
    await Promise.all(tasks);

    expect(incPayload(counterFetch)).toMatchObject({
      mediaCount: 1, mediaKind: 'photo', wordCount: 0, messageId: 10,
    });
    expect(historyPut.mock.calls.every(([key]) => String(key).startsWith('admin_chat:'))).toBe(true);
    d1.sqlite.close();
  });
});
