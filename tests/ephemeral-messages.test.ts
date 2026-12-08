import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '@cloudflare/workers-types';
import { DAY, type Env } from '../src/core/env';
import worker from '../src/index';
import { botIsGroupAdmin, personalAnswerTarget, resetEphemeralCache } from '../src/core/ephemeral';
import { sendMessage } from '../src/core/telegram';
import { ensureDashboardCommand } from '../src/api/dashboard-link';
import { announceBadges } from '../src/features/achievements/announce';
import { handleAchievementUpdate } from '../src/features/achievements/telegram';
import { setEnrolled, setGroupEnabled } from '../src/features/achievements/repository';
import { createRealD1 } from './helpers/real-d1';

const BOT = 9000;
const TOKEN = BOT + ':secret';
const group = -135;
const person = 42;
const groupChat = { id: group, type: 'supergroup' };

interface Call { method: string; payload: Record<string, any> }

/** Telegram stub: the bot's status in the group, and which sends Telegram refuses. */
function telegram(status: string, refuse: (payload: Record<string, any>) => boolean = () => false) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = new URL(url).pathname.split('/').pop()!;
    const payload = JSON.parse(String(init.body));
    calls.push({ method, payload });
    if (method === 'getChatMember') {
      return Response.json({ ok: true, result: { status: payload.user_id === BOT ? status : 'member' } });
    }
    if (method === 'getMyCommands') return Response.json({ ok: true, result: [] });
    if (refuse(payload)) {
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request' }, { status: 400 });
    }
    const ephemeral = Boolean(payload.ephemeral_message_parameters);
    return Response.json({ ok: true, result: { message_id: ephemeral ? 0 : 77, ...(ephemeral ? { ephemeral_message_id: 5 } : {}) } });
  }));
  return calls;
}
const sends = (calls: Call[]) => calls.filter(call => call.method === 'sendMessage');

beforeEach(() => resetEphemeralCache());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('ephemeral targets', () => {
  const env = { TOKEN } as Env;
  const command = (extra: Record<string, unknown> = {}) =>
    ({ message_id: 3, chat: groupChat, from: { id: person, is_bot: false }, text: '/my_profanity', ...extra });

  it('answers an ephemeral command privately without asking whether the bot is admin', async () => {
    const calls = telegram('member');
    expect(await personalAnswerTarget(env, command({ message_id: 0, ephemeral_message_id: 11 })))
      .toEqual({ receiverUserId: person, replyToEphemeralId: 11 });
    expect(calls).toEqual([]);
  });

  it('answers a visible command privately only when the bot is a group admin, and caches the check', async () => {
    let calls = telegram('administrator');
    expect(await personalAnswerTarget(env, command())).toEqual({ receiverUserId: person, commandMessageId: 3 });
    expect(await personalAnswerTarget(env, command())).toEqual({ receiverUserId: person, commandMessageId: 3 });
    expect(calls.filter(call => call.method === 'getChatMember')).toHaveLength(1);
    resetEphemeralCache();
    calls = telegram('member');
    expect(await personalAnswerTarget(env, command())).toBeUndefined();
    expect(await personalAnswerTarget(env, command({ chat: { id: person, type: 'private' } }))).toBeUndefined();
  });

  it('treats a Telegram outage as "not admin"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false }, { status: 502 })));
    expect(await botIsGroupAdmin(env, group)).toBe(false);
  });
});

describe('sendMessage with an ephemeral target', () => {
  const env = { TOKEN } as Env;

  it('sends the private form and replies to the ephemeral command', async () => {
    const calls = telegram('administrator');
    await sendMessage(env, group, 'Ваша статистика', { receiverUserId: person, replyToEphemeralId: 11 });
    expect(sends(calls)).toHaveLength(1);
    expect(sends(calls)[0].payload).toMatchObject({
      chat_id: group, text: 'Ваша статистика',
      ephemeral_message_parameters: { receiver_user_id: person },
      reply_parameters: { ephemeral_message_id: 11 },
    });
  });

  it('deletes the visible command once its answer was shown privately', async () => {
    const calls = telegram('administrator');
    await sendMessage(env, group, 'Ваша статистика', { receiverUserId: person, commandMessageId: 3 });
    expect(calls.map(call => call.method)).toEqual(['sendMessage', 'deleteMessage']);
    expect(calls[1].payload).toEqual({ chat_id: group, message_id: 3 });
  });

  it('keeps the visible command when the answer had to go public', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls = telegram('member', payload => Boolean(payload.ephemeral_message_parameters));
    await sendMessage(env, group, 'Ваша статистика', { receiverUserId: person, commandMessageId: 3 });
    expect(calls.map(call => call.method)).toEqual(['sendMessage', 'sendMessage']);
  });

  it('posts publicly when Telegram refuses the private form', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = telegram('member', payload => Boolean(payload.ephemeral_message_parameters));
    await sendMessage(env, group, 'Ваша статистика', { receiverUserId: person });
    expect(sends(calls)).toHaveLength(2);
    expect(sends(calls)[1].payload).not.toHaveProperty('ephemeral_message_parameters');
    expect(sends(calls)[1].payload).not.toHaveProperty('reply_parameters');
    expect(warn).toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('sendMessage refusals that are not about the private form', () => {
  it('never posts a personal answer publicly after a 403', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls: Call[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ method: new URL(url).pathname.split('/').pop()!, payload: JSON.parse(String(init.body)) });
      return Response.json({ ok: false, error_code: 403, description: 'Forbidden' }, { status: 403 });
    }));
    await expect(sendMessage({ TOKEN } as Env, group, 'Ваша статистика', { receiverUserId: person })).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0].payload).toHaveProperty('ephemeral_message_parameters');
  });
});

describe('personal commands in a group', () => {
  function webhook() {
    const store = createRealD1();
    const counterFetch = vi.fn(async () => Response.json({ ok: true, today: 1, week: 2, month: 3 }));
    const historyPut = vi.fn();
    const env = {
      TOKEN, SECRET: 'test-secret', RAW_MESSAGE_STORAGE_MODE: 'stats_only', TELEGRAM_BOT_USERNAME: 'test_bot',
      DB: store.db, HISTORY: { put: historyPut, get: vi.fn(async () => null) }, SUMMARY_PROVIDER: 'mock',
      AI: { run: vi.fn() }, COUNTERS_DO: { idFromName: vi.fn(), get: () => ({ fetch: counterFetch }) },
      ENABLE_ACTIVITY_TRACKING: 'true', ENABLE_CRIMINAL_ANALYSIS: 'false', ENABLE_PROFANITY_ANALYSIS: 'true',
    } as unknown as Env;
    async function send(update: object) {
      const tasks: Promise<unknown>[] = [];
      const ctx = { waitUntil(p: Promise<unknown>) { tasks.push(p); } } as ExecutionContext;
      const response = await worker.fetch(new Request('https://bot.example/telegram/webhook', {
        method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-secret' }, body: JSON.stringify(update),
      }), env, ctx);
      await Promise.all(tasks);
      return response.status;
    }
    return { store, env, send, historyPut };
  }

  it('answers an ephemeral /my_profanity privately and never stores the invisible command', async () => {
    const calls = telegram('member');
    const { send, store } = webhook();
    const message = { message_id: 0, ephemeral_message_id: 11, date: Math.floor(Date.now() / 1000),
      chat: groupChat, from: { id: person, is_bot: false, first_name: 'Аня' }, text: '/my_profanity' };
    expect(await send({ update_id: 1, message })).toBe(200);
    const answers = sends(calls);
    expect(answers).toHaveLength(1);
    expect(answers[0].payload).toMatchObject({
      chat_id: group, ephemeral_message_parameters: { receiver_user_id: person },
      reply_parameters: { ephemeral_message_id: 11 },
    });
    expect(store.rows('SELECT COUNT(*) AS n FROM stats_daily_user')).toEqual([{ n: 0 }]);
  });

  it('shows /profile only to the caller when the bot is a group admin', async () => {
    const calls = telegram('administrator');
    const { store } = webhook();
    await setGroupEnabled(store.db, group, true);
    await setEnrolled(store.db, group, person, true);
    const env = { TOKEN, TELEGRAM_BOT_USERNAME: 'test_bot', DB: store.db, HISTORY: { get: async () => null } } as unknown as Env;
    expect(await handleAchievementUpdate(env, { message: {
      message_id: 9, chat: groupChat, from: { id: person, first_name: 'Аня' }, text: '/profile',
    } })).toBe(true);
    const answers = sends(calls);
    expect(answers).toHaveLength(1);
    expect(answers[0].payload.text).toContain('Профиль · Аня');
    expect(answers[0].payload.ephemeral_message_parameters).toEqual({ receiver_user_id: person });
    expect(calls.filter(call => call.method === 'deleteMessage').map(call => call.payload))
      .toEqual([{ chat_id: group, message_id: 9 }]);
  });

  it('marks personal commands in the menu as ephemeral', async () => {
    const calls: Call[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const method = new URL(url).pathname.split('/').pop()!;
      calls.push({ method, payload: JSON.parse(String(init.body)) });
      return Response.json({ ok: true, result: method === 'getMyCommands'
        ? [{ command: 'dashboard', description: 'd' }, { command: 'profile', description: 'p' }, { command: 'top', description: 't' }]
        : true });
    }));
    await ensureDashboardCommand({ TOKEN } as Env);
    const set = calls.find(call => call.method === 'setMyCommands');
    expect(set?.payload.commands).toEqual([
      { command: 'dashboard', description: 'd' },
      { command: 'profile', description: 'p', is_ephemeral: true },
      { command: 'top', description: 't' },
    ]);
  });
});

describe('badge notes', () => {
  async function awards(...users: number[]) {
    const store = createRealD1();
    await setGroupEnabled(store.db, group, true);
    const insert = store.sqlite.prepare(`INSERT INTO achievement_awards
      (chat_id,user_id,badge_id,earned_day,result) VALUES (?,?,'tomorrow','2026-11-29','2 дня')`);
    for (const user of users) insert.run(group, user);
    return { store, env: { DB: store.db, TOKEN } as Env };
  }

  it('tells every holder privately and lists them all in the evening digest when the bot is admin', async () => {
    const calls = telegram('administrator');
    const { store, env } = await awards(person, person + 1);
    const now = Math.floor(Date.now() / 1000);
    await Promise.all([announceBadges(env, now), announceBadges(env, now)]);
    const notes = sends(calls);
    expect(notes).toHaveLength(2);
    expect(notes.map(note => note.payload.ephemeral_message_parameters.receiver_user_id).sort())
      .toEqual([person, person + 1]);
    expect(notes[0].payload.text).toMatch(/^\S+ Вы открыли бейдж «До завтра».*Он попадёт в вечернюю сводку чата\.$/);
    expect(store.rows(`SELECT COUNT(*) AS n FROM achievement_awards
      WHERE announce_at IS NULL AND digest_at>${now}`)).toEqual([{ n: 2 }]);
  });

  it('keeps the public first-finder line when the bot is not admin', async () => {
    const calls = telegram('member');
    const { store, env } = await awards(person, person + 1);
    await announceBadges(env, Math.floor(Date.now() / 1000));
    const lines = sends(calls);
    expect(lines).toHaveLength(1);
    expect(lines[0].payload).not.toHaveProperty('ephemeral_message_parameters');
    expect(lines[0].payload.text).toContain('первым в чате открыл(а)');
    expect(store.rows('SELECT COUNT(*) AS n FROM achievement_awards WHERE digest_at IS NOT NULL')).toEqual([{ n: 1 }]);
  });
});

describe('comeback note', () => {
  it('shows the comeback only to the returning member and adds it to the digest', async () => {
    const calls = telegram('administrator');
    const store = createRealD1();
    const env = {
      TOKEN, SECRET: 'test-secret', RAW_MESSAGE_STORAGE_MODE: 'stats_only', TELEGRAM_BOT_USERNAME: 'test_bot',
      DB: store.db, HISTORY: { put: vi.fn(), get: vi.fn() }, SUMMARY_PROVIDER: 'mock', AI: { run: vi.fn() },
      COUNTERS_DO: { idFromName: vi.fn(), get: () => ({ fetch: vi.fn(async () => Response.json({ ok: true })) }) },
      ENABLE_ACTIVITY_TRACKING: 'true', ENABLE_CRIMINAL_ANALYSIS: 'false', ENABLE_PROFANITY_ANALYSIS: 'false',
    } as unknown as Env;
    const now = Math.floor(Date.now() / 1000);
    const past = new Date((now - 100 * DAY) * 1000);
    await setGroupEnabled(store.db, group, true, past);
    await setEnrolled(store.db, group, person, true, past);
    store.sqlite.prepare("INSERT INTO stats_chat_user_profile(chat_id,user_id,username,last_message_ts) VALUES (?,?,'test',?)")
      .run(group, person, now - 32 * DAY);
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { tasks.push(p); } } as ExecutionContext;
    await worker.fetch(new Request('https://bot.example/telegram/webhook', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-secret' },
      body: JSON.stringify({ message: { message_id: 54, date: now, chat: groupChat, from: { id: person, is_bot: false }, text: 'Привет!' } }),
    }), env, ctx);
    await Promise.all(tasks);
    const notes = sends(calls).filter(call => String(call.payload.text).includes('Восстание из ридонли'));
    expect(notes).toHaveLength(1);
    expect(notes[0].payload).toMatchObject({ chat_id: group, ephemeral_message_parameters: { receiver_user_id: person } });
    expect(notes[0].payload).not.toHaveProperty('reply_parameters');
    expect(store.rows("SELECT COUNT(*) AS n FROM achievement_awards WHERE badge_id='comeback' AND digest_at>0")).toEqual([{ n: 1 }]);
  });
});
