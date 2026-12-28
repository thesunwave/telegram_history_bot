import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAdminRequest } from '../src/api/admin';
import type { AdminAchievementBadge } from '../src/api/admin-achievements';
import { createTelegramSessionCookie } from '../src/api/admin-auth';
import { resetChatSettingsCache } from '../src/core/chat-settings';
import type { Env } from '../src/core/env';
import { Logger } from '../src/core/logger';
import { DUTCH_RUDDER, DUTCH_RUDDER_RESULT } from '../src/features/achievements/social-score';
import { withRealCountersDO } from './helpers/real-counters-do';
import { createRealD1 } from './helpers/real-d1';

const chat = -101;
const viewer = 12683;
const other = 24591;
const day = '2026-01-11';

async function fixture() {
  const { db, sqlite } = createRealD1();
  const env = withRealCountersDO({
    DB: db, HISTORY: { get: async () => null }, TOKEN: 'test', SECRET: 'test-secret', TELEGRAM_BOT_USERNAME: 'MyTestBot',
    ADMIN_BASIC_USER: 'operator', ADMIN_BASIC_PASSWORD: 'test-password', ENABLE_CONVERSATION_ACHIEVEMENTS: 'true',
  } as unknown as Env);
  const cookie = (await createTelegramSessionCookie(env, { id: viewer, auth_date: 0 })).split(';')[0];
  const request = (query: string, headers: Record<string, string> = { Cookie: cookie }, method = 'GET',
    endpoint = '') => handleAdminRequest(
      new Request('https://example.test/admin/api/achievements' + endpoint + '?' + query, { method, headers }), env,
    );
  sqlite.prepare('INSERT INTO achievement_groups(chat_id,enabled,start_day,generation) VALUES (?,1,?,?)')
    .run(chat, day, 'private-group-generation');
  const enroll = sqlite.prepare(`INSERT INTO achievement_enrollments
    (chat_id,user_id,enabled,start_day,generation,progress_json,last_day)
    VALUES (?,?,1,?,'private-album-generation',?,?)`);
  const progress = JSON.stringify([{ id: 'radio-diary', current: 2, target: 3, result: 'progress-internals' }]);
  enroll.run(chat, viewer, day, progress, day);
  enroll.run(chat, other, day, '[]', null);
  const today = new Date().toISOString().slice(0, 10);
  const stub = env.COUNTERS_DO.get(env.COUNTERS_DO.idFromName(String(chat)));
  const increment = await stub.fetch('https://do/inc', {
    method: 'POST', body: JSON.stringify({ chatId: chat, userId: viewer, username: 'fixture',
      day: today, hour: 12, messageId: 1, voiceCount: 1, voiceDurationSeconds: 30 }),
  });
  expect(increment.ok).toBe(true);
  // Keep the live aggregate but make its D1 watermark lag behind the DO's proof.
  const baseWatermark = sqlite.prepare(`UPDATE stats_daily_pipeline_progress SET accepted_seq=?,completed_seq=?
    WHERE chat_id=? AND day=? AND category='base'`);
  expect(baseWatermark.run(0, 0, chat, today).changes).toBe(1);
  const award = sqlite.prepare('INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result) VALUES (?,?,?,?,?)');
  award.run(chat, 0, 'podcast', day, '61 мин 1 с, записей: 7');
  award.run(chat, viewer, 'columnist', day, 'Дней со 100 словами: 3');
  award.run(chat, other, 'regular', day, 'another-private-album');
  award.run(-102, viewer, 'regular', day, 'other-private-group');
  return { env, sqlite, request, cookie, today, baseWatermark };
}

function membership(status: string, getMe?: () => Response) {
  const fetchMember = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/getMe') && getMe) return getMe();
    expect(url).toMatch(/\/getChatMember$/);
    expect(JSON.parse(String(init.body))).toEqual({ chat_id: chat, user_id: viewer });
    return Response.json({ ok: true, result: { status } });
  });
  vi.stubGlobal('fetch', fetchMember);
  return fetchMember;
}

beforeEach(resetChatSettingsCache);
afterEach(() => vi.unstubAllGlobals());

describe('dashboard achievements access', () => {
  it('reveals the localized secret badge only to the member who earned it', async () => {
    const { sqlite, cookie, request } = await fixture();
    membership('member');
    sqlite.prepare('INSERT INTO conversation_groups VALUES (?,1)').run(chat);
    const award = sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result)
      VALUES (?,?,?,?,?)`);
    award.run(chat, other, DUTCH_RUDDER.id, day, DUTCH_RUDDER_RESULT);
    const read = () => request('chatId=' + chat, { Cookie: cookie, 'Accept-Language': 'en' });
    const poster = (headers?: Record<string, string>) =>
      request('chatId=' + chat, headers, 'GET', '/secret-poster');
    expect(await (await read()).text()).not.toContain(DUTCH_RUDDER.id);
    expect((await poster({})).status).toBe(401);
    expect((await poster()).status).toBe(404);
    award.run(chat, viewer, DUTCH_RUDDER.id, day, DUTCH_RUDDER_RESULT);
    sqlite.prepare('DELETE FROM conversation_groups WHERE chat_id=?').run(chat);
    const data = await (await read()).json() as { personal: { badges: AdminAchievementBadge[] } };
    expect(data.personal.badges).toContainEqual(expect.objectContaining({
      id: DUTCH_RUDDER.id, title: 'Dutch Rudder', earnedDay: day,
      result: 'You took turns at the helm, and the chat followed both times.',
      conversation: true, posterUrl: '/admin/api/achievements/secret-poster?chatId=' + chat,
    }));
    const image = await poster();
    expect(image.status).toBe(200);
    expect(image.headers.get('Cache-Control')).toBe('private, no-store');
    expect(image.headers.get('Content-Type')).toBe('image/png');
    membership('left');
    expect((await poster()).status).toBe(403);
  });

  it('reads only group awards and the signed-in member’s own album from a read-only database', async () => {
    const { request, sqlite, today, baseWatermark } = await fixture();
    sqlite.pragma('query_only = ON');
    membership('member');
    const response = await request('chatId=' + chat);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const text = await response.text();
    const data = JSON.parse(text);
    expect(data.group.enabled).toBe(true);
    expect(data.group.dayNote).toBe('Сутки начинаются в 03:00 МСК.');
    expect(data.group.badges).toHaveLength(6);
    expect(data.personal.badges.find((b: AdminAchievementBadge) => b.id === 'night-shift')?.description)
      .toBe('Написать в 01:00–07:59 МСК в три даты за 28 дней.');
    expect(data.group.badges.filter((b: AdminAchievementBadge) => b.earnedDay)).toMatchObject([
      { id: 'podcast', earnedDay: day, result: '61 мин 1 с, записей: 7' },
    ]);
    expect(data.personal.state).toBe('available');
    expect(data.personal.badges).toHaveLength(11);
    expect(data.personal.badges.find((b: AdminAchievementBadge) => b.id === 'radio-diary'))
      .toMatchObject({ current: 2, target: 3, earnedDay: null, result: null, progress: {
        status: 'confirmed', day, conditions: [{ current: 2, target: 3, remaining: 1, unit: 'day' }],
        display: { rows: [{ counter: '2 / 3', remaining: 'До цели — 1 день' }] },
      } });
    expect(data.personal.badges.find((b: AdminAchievementBadge) => b.id === 'columnist')).toMatchObject({ earnedDay: day });
    for (const internal of ['another-private-album', 'other-private-group', 'generation', 'progress-internals', String(other)]) {
      expect(text).not.toContain(internal);
    }
    sqlite.pragma('query_only = OFF');
    baseWatermark.run(1, 1, chat, today);
    sqlite.pragma('query_only = ON');
    const live = await (await request('chatId=' + chat)).json() as { personal: { badges: AdminAchievementBadge[] } };
    expect(live.personal.badges.find(badge => badge.id === 'radio-diary')).toMatchObject({
      current: 1, target: 3, earnedDay: null,
      progress: { status: 'provisional', day: today, conditions: [{ current: 1, remaining: 2 }] },
    });
  });

  it('denies anonymous visitors, shared URLs and Basic operators without Telegram identity', async () => {
    const { request } = await fixture();
    const check = membership('administrator');
    const attempts: Record<string, string>[] = [{}, { Authorization: 'Basic ' + btoa('operator:test-password') }];
    for (const headers of attempts) {
      expect((await request('chatId=' + chat + '&share=shared-link', headers)).status).toBe(401);
    }
    expect(check).not.toHaveBeenCalled();
  });

  it('enforces membership and the admins-only dashboard setting and gives admins only their own album', async () => {
    const { env, request, sqlite } = await fixture();
    sqlite.prepare('INSERT INTO app_settings(scope,settings_json) VALUES (?,?)').run('chat:' + chat,
      JSON.stringify({ version: 1, dashboardAccess: 'admins' }));
    membership('left');
    const queries = vi.spyOn(env.DB, 'prepare');
    expect((await request('chatId=' + chat)).status).toBe(403);
    membership('member');
    expect((await request('chatId=' + chat)).status).toBe(403);
    expect(queries.mock.calls.flat().join(' ')).not.toMatch(/achievement_|conversation_/);
    membership('administrator');
    const allowed = await request('chatId=' + chat);
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).not.toContain('another-private-album');
    expect((await request('chatId=' + chat + '&userId=' + other)).status).toBe(400);
    expect((await request('chatId=' + chat + '&user_id=' + other)).status).toBe(400);
  });

  it('rejects mutation methods and private or invalid chat IDs', async () => {
    const { request, cookie } = await fixture();
    const check = membership('member');
    for (const query of ['', 'chatId=n/a', 'chatId=0', 'chatId=' + viewer]) {
      expect((await request(query)).status).toBe(400);
    }
    expect((await request('chatId=' + chat, { Cookie: cookie }, 'POST')).status).toBe(405);
    expect(check).not.toHaveBeenCalled();
  });

  it('returns saved awards on pause and group awards without auto-enrolling a first-time visitor', async () => {
    const { sqlite, request } = await fixture();
    membership('member');
    sqlite.prepare('UPDATE achievement_enrollments SET enabled=0 WHERE user_id=?').run(viewer);
    sqlite.prepare('INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result) VALUES (?,?,?,?,?)')
      .run(chat, viewer, 'spark', day, 'Ответов: 3');
    const paused = await (await request('chatId=' + chat)).json() as { personal: { state: string; badges: AdminAchievementBadge[] } };
    expect(paused.personal.state).toBe('paused');
    expect(paused.personal.badges.find(b => b.id === 'spark')?.earnedDay).toBe(day);
    expect(paused.personal.badges.every(b => b.current === null)).toBe(true);
    sqlite.prepare('DELETE FROM achievement_enrollments WHERE user_id=?').run(viewer);
    sqlite.pragma('query_only = ON');
    const unseen = await (await request('chatId=' + chat)).json() as { personal: { badges: AdminAchievementBadge[] } };
    expect(unseen).toMatchObject({ group: { enabled: true }, personal: { state: 'available', albumUrl: 'https://t.me/MyTestBot?start=ach_101' } });
    expect(unseen.personal.badges).toHaveLength(11);
    expect(unseen.personal.badges.every(b => b.earnedDay === null && b.current === null)).toBe(true);
  });

  it('localizes the preview and uses a valid configured bot name without a lookup', async () => {
    const { env, sqlite, request, cookie } = await fixture();
    const check = membership('member');
    sqlite.prepare('DELETE FROM achievement_enrollments WHERE user_id=?').run(viewer);
    sqlite.prepare('INSERT INTO conversation_groups VALUES (?,1)').run(chat);
    sqlite.pragma('query_only = ON');
    env.TELEGRAM_BOT_USERNAME = '@MyTestBot';
    const read = async () => await (await request('chatId=' + chat, { Cookie: cookie, 'Accept-Language': 'en' })).json() as {
      group: { badges: AdminAchievementBadge[] }; personal: { badges: AdminAchievementBadge[]; albumUrl: string | null };
    };
    const data = await read();
    expect(data.personal.albumUrl).toBe('https://t.me/MyTestBot?start=ach_101');
    expect(data.personal.badges).toHaveLength(15);
    expect(data.personal.badges.find(b => b.id === 'comeback')).toMatchObject({
      title: 'Rise from Read-Only', earnedDay: null, current: null,
    });
    expect(data.personal.badges.find(b => b.id === 'spark')).toMatchObject({ title: 'Spark', earnedDay: null, current: null });
    expect(data.group.badges.find(b => b.id === 'podcast')?.result).toBe('61 min 1 s, recordings: 7');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('uses the Telegram bot identity when the configured username is malformed', async () => {
    const { env, request } = await fixture();
    env.TELEGRAM_BOT_USERNAME = 'wrong.example/path';
    const getMe = vi.fn(() => Response.json({ ok: true, result: { username: 'SelfHostedBot' } }));
    membership('member', getMe);
    const response = await request('chatId=' + chat);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      personal: { albumUrl: 'https://t.me/SelfHostedBot?start=ach_101' },
    });
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it('resolves self-hosted links for active and paused albums and skips lookup for a disabled group with no album', async () => {
    const { env, request, sqlite } = await fixture();
    delete env.TELEGRAM_BOT_USERNAME;
    const getMe = vi.fn(() => Response.json({ ok: true, result: { username: 'SelfHostedBot' } }));
    membership('member', getMe);
    expect(await (await request('chatId=' + chat)).json()).toMatchObject({
      personal: { albumUrl: 'https://t.me/SelfHostedBot?start=ach_101' },
    });
    sqlite.prepare('UPDATE achievement_groups SET enabled=0 WHERE chat_id=?').run(chat);
    expect(await (await request('chatId=' + chat)).json()).toMatchObject({
      personal: { state: 'paused', albumUrl: 'https://t.me/SelfHostedBot?start=ach_101' },
    });
    sqlite.prepare('DELETE FROM achievement_enrollments WHERE chat_id=? AND user_id=?').run(chat, viewer);
    expect(await (await request('chatId=' + chat)).json()).toMatchObject({ personal: { albumUrl: null } });
    expect(getMe).toHaveBeenCalledTimes(2);
  });

  it('preserves the album when getMe is unavailable or returns no usable username', async () => {
    const { env, request } = await fixture();
    delete env.TELEGRAM_BOT_USERNAME;
    const warning = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    try {
      for (const reply of [() => new Response('', { status: 503 }), () => Response.json({ ok: true, result: {} })]) {
        membership('member', reply);
        const response = await request('chatId=' + chat);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ group: { enabled: true }, personal: { state: 'available', albumUrl: null } });
      }
      expect(warning.mock.calls).toEqual(Array(2).fill(['Telegram bot name unavailable for dashboard album link']));
    } finally { warning.mockRestore(); }
  });

  it('reads conversation progress only after the album owner gives consent', async () => {
    const { env, sqlite, request } = await fixture();
    membership('member');
    sqlite.prepare('INSERT INTO conversation_groups VALUES (?,1)').run(chat);
    const readSpark = async () => {
      const data = await (await request('chatId=' + chat)).json() as { personal: { badges: AdminAchievementBadge[] } };
      return data.personal.badges.find(b => b.id === 'spark');
    };
    expect(await readSpark()).toMatchObject({ current: null, target: null });
    sqlite.prepare('INSERT INTO conversation_members VALUES (?,?,1)').run(chat, viewer);
    sqlite.pragma('query_only = ON');
    expect(await readSpark()).toMatchObject({ current: 0, target: 3, progress: {
      status: 'live', display: { notes: ['По проверенным ответам'] },
    } });
    sqlite.pragma('query_only = OFF');
    sqlite.prepare('DELETE FROM conversation_members WHERE chat_id=? AND user_id=?').run(chat, viewer);
    expect((await readSpark())?.progress).toBeUndefined();
    env.ENABLE_CONVERSATION_ACHIEVEMENTS = 'false';
    expect(await readSpark()).toBeUndefined();
  });

  describe('chat administrator achievements switch', () => {
    const settingsPath = '/admin/api/achievements/settings?chatId=';

    function toggle(
      env: Env,
      cookie: string | null,
      chatId: number,
      body: unknown,
      method = 'POST',
      extraHeaders: Record<string, string> = {},
    ) {
      const headers: Record<string, string> = { ...extraHeaders };
      if (cookie) headers.Cookie = cookie;
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      return handleAdminRequest(new Request('https://example.test' + settingsPath + chatId, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body) : undefined,
      }), env);
    }

    function telegram(
      viewerStatus = 'administrator',
      botStatus = 'member',
      chatType = 'supergroup',
      getMeId = 12345,
    ) {
      const calls: Array<{ method: string; body: Record<string, unknown> | null }> = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const method = String(url).split('/').at(-1) || '';
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
        calls.push({ method, body });
        if (method === 'getChatMember') {
          if (body?.user_id === viewer) return Response.json({ ok: true, result: { status: viewerStatus } });
          if (body?.user_id === getMeId) return Response.json({ ok: true, result: { status: botStatus } });
        }
        if (method === 'getChat') return Response.json({ ok: true, result: { type: chatType } });
        if (method === 'getMe') return Response.json({ ok: true, result: { id: getMeId } });
        return new Response('unexpected Telegram call', { status: 500 });
      }));
      return calls;
    }

    it('exposes the switch state and lets a chat administrator turn achievements off and on', async () => {
      const { env, sqlite, request, cookie } = await fixture();
      membership('member');
      expect((await (await request('chatId=' + chat)).json() as { canEdit: boolean }).canEdit).toBe(false);
      membership('administrator');
      expect((await (await request('chatId=' + chat)).json() as { canEdit: boolean }).canEdit).toBe(true);

      telegram();
      const disabled = await toggle(env, cookie, chat, { enabled: false });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toEqual({ ok: true, enabled: false });
      expect(sqlite.prepare('SELECT enabled FROM achievement_groups WHERE chat_id=?').get(chat))
        .toEqual({ enabled: 0 });
      expect(sqlite.prepare(`SELECT enabled,paused_by_group,progress_json FROM achievement_enrollments
        WHERE chat_id=? AND user_id=?`).get(chat, viewer))
        .toEqual({ enabled: 0, paused_by_group: 1, progress_json: '[]' });

      const enabled = await toggle(env, cookie, chat, { enabled: true });
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toEqual({ ok: true, enabled: true });
      expect(sqlite.prepare('SELECT enabled FROM achievement_groups WHERE chat_id=?').get(chat))
        .toEqual({ enabled: 1 });
      expect(sqlite.prepare(`SELECT enabled,paused_by_group FROM achievement_enrollments
        WHERE chat_id=? AND user_id=?`).get(chat, viewer))
        .toEqual({ enabled: 1, paused_by_group: 0 });
    });

    it('rejects members, anonymous/Basic callers and malformed requests without changing the group', async () => {
      const { env, sqlite, cookie } = await fixture();
      const state = () => sqlite.prepare('SELECT enabled FROM achievement_groups WHERE chat_id=?').get(chat);
      telegram('member');
      expect((await toggle(env, cookie, chat, { enabled: false })).status).toBe(403);
      expect(state()).toEqual({ enabled: 1 });

      expect((await toggle(env, null, chat, { enabled: false })).status).toBe(401);
      expect((await toggle(env, null, chat, { enabled: false }, 'POST', {
        Authorization: 'Basic ' + btoa('operator:test-password'),
      })).status).toBe(401);

      telegram('administrator');
      expect((await toggle(env, null, chat, { enabled: false })).status).toBe(401);
      expect((await toggle(env, cookie, chat, { enabled: 'yes' })).status).toBe(400);
      expect((await toggle(env, cookie, chat, {})).status).toBe(400);
      expect((await toggle(env, cookie, chat, {}, 'GET')).status).toBe(405);
      for (const chatId of [0, viewer]) {
        expect((await toggle(env, cookie, chatId, { enabled: false })).status).toBe(400);
      }
      const invalidJson = await handleAdminRequest(new Request(
        'https://example.test' + settingsPath + chat,
        { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{' },
      ), env);
      expect(invalidJson.status).toBe(400);
      expect(state()).toEqual({ enabled: 1 });
    });

    it('requires active statistics and a connected bot to enable, while disabling stays available', async () => {
      const { env, sqlite, cookie } = await fixture();
      const state = () => sqlite.prepare('SELECT enabled FROM achievement_groups WHERE chat_id=?').get(chat);
      const membershipRow = sqlite.prepare(`INSERT INTO app_settings(scope,settings_json)
        VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET settings_json=excluded.settings_json`);
      telegram();

      env.ENABLE_ACTIVITY_TRACKING = 'false';
      expect((await toggle(env, cookie, chat, { enabled: false })).status).toBe(200);
      expect(state()).toEqual({ enabled: 0 });
      expect((await toggle(env, cookie, chat, { enabled: true })).status).toBe(409);
      expect(state()).toEqual({ enabled: 0 });
      env.ENABLE_ACTIVITY_TRACKING = 'true';

      membershipRow.run('bot_membership:' + chat, JSON.stringify({
        status: 'kicked', active: false, statusChangedAt: 1,
      }));
      expect((await toggle(env, cookie, chat, { enabled: true })).status).toBe(409);
      expect(state()).toEqual({ enabled: 0 });

      membershipRow.run('bot_membership:' + chat, JSON.stringify({
        status: 'member', active: true, statusChangedAt: 1,
      }));
      telegram('administrator', 'left');
      expect((await toggle(env, cookie, chat, { enabled: true })).status).toBe(409);
      expect(state()).toEqual({ enabled: 0 });

      telegram('administrator', 'member', 'channel');
      expect((await toggle(env, cookie, chat, { enabled: true })).status).toBe(404);
      expect(state()).toEqual({ enabled: 0 });

      sqlite.prepare('DELETE FROM app_settings WHERE scope=?').run('bot_membership:' + chat);
      telegram('administrator', 'left');
      expect((await toggle(env, cookie, chat, { enabled: true })).status).toBe(409);
      expect(state()).toEqual({ enabled: 0 });

      telegram('administrator', 'member');
      expect((await toggle(env, cookie, chat, { enabled: true })).status).toBe(200);
      expect(state()).toEqual({ enabled: 1 });
    });
  });

  describe('chat achievement notification settings', () => {
    const notificationsPath = '/admin/api/achievements/notifications?chatId=';

    function notify(
      env: Env,
      cookie: string | null,
      chatId: number,
      body: unknown,
      method = 'POST',
    ) {
      const headers: Record<string, string> = {};
      if (cookie) headers.Cookie = cookie;
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      return handleAdminRequest(new Request('https://example.test' + notificationsPath + chatId, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body) : undefined,
      }), env);
    }

    function adminTelegram() {
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/getChatMember')) {
          expect(JSON.parse(String(init?.body))).toEqual({ chat_id: chat, user_id: viewer });
          return Response.json({ ok: true, result: { status: 'administrator' } });
        }
        return new Response('unexpected Telegram call', { status: 500 });
      }));
    }

    it('returns defaults and lets an administrator update each notification switch', async () => {
      const { env, sqlite, request, cookie } = await fixture();
      membership('member');
      const memberView = await (await request('chatId=' + chat)).json() as {
        group: { notifications: Record<string, boolean> };
      };
      expect(memberView.group.notifications).toEqual({
        awardCards: true, weeklyReport: true, titlePosts: true, questPosts: true,
      });

      adminTelegram();
      const weekly = await notify(env, cookie, chat, { weeklyReport: false });
      expect(weekly.status).toBe(200);
      expect(await weekly.json()).toEqual({ ok: true, notifications: {
        awardCards: true, weeklyReport: false, titlePosts: true, questPosts: true,
      } });
      expect(sqlite.prepare(`SELECT award_cards,weekly_report,title_posts,quest_posts
        FROM achievement_groups WHERE chat_id=?`).get(chat))
        .toEqual({ award_cards: 1, weekly_report: 0, title_posts: 1, quest_posts: 1 });

      const rest = await notify(env, cookie, chat, {
        awardCards: false, titlePosts: false, questPosts: false,
      });
      expect(rest.status).toBe(200);
      expect(await rest.json()).toEqual({ ok: true, notifications: {
        awardCards: false, weeklyReport: false, titlePosts: false, questPosts: false,
      } });
      membership('administrator');
      const adminView = await (await request('chatId=' + chat)).json() as {
        group: { notifications: Record<string, boolean> };
      };
      expect(adminView.group.notifications).toEqual({
        awardCards: false, weeklyReport: false, titlePosts: false, questPosts: false,
      });
    });

    it('rejects non-admin, anonymous and malformed notification updates', async () => {
      const { env, sqlite, cookie } = await fixture();
      membership('member');
      expect((await notify(env, cookie, chat, { weeklyReport: false })).status).toBe(403);
      expect((await notify(env, null, chat, { weeklyReport: false })).status).toBe(401);

      adminTelegram();
      for (const body of [{}, { weeklyReport: 'no' }, { unknown: true }, { weeklyReport: false, unknown: 1 }]) {
        expect((await notify(env, cookie, chat, body)).status).toBe(400);
      }
      expect((await notify(env, cookie, chat, { weeklyReport: false }, 'GET')).status).toBe(405);
      expect(sqlite.prepare(`SELECT weekly_report,title_posts,quest_posts
        FROM achievement_groups WHERE chat_id=?`)
        .get(chat)).toEqual({ weekly_report: null, title_posts: null, quest_posts: null });

      sqlite.prepare('UPDATE achievement_groups SET enabled=0 WHERE chat_id=?').run(chat);
      expect((await notify(env, cookie, chat, { weeklyReport: false })).status).toBe(409);
      expect(sqlite.prepare(`SELECT weekly_report,title_posts,quest_posts
        FROM achievement_groups WHERE chat_id=?`)
        .get(chat)).toEqual({ weekly_report: null, title_posts: null, quest_posts: null });
    });

    it('resets pending scheduler due times when notification switches are enabled', async () => {
      const { env, sqlite, cookie } = await fixture();
      adminTelegram();
      sqlite.prepare(`UPDATE achievement_groups SET weekly_report=0,title_posts=0,quest_posts=0,
        next_report_check=999,next_title_check=999 WHERE chat_id=?`).run(chat);

      const response = await notify(env, cookie, chat, {
        weeklyReport: true, titlePosts: true, questPosts: true,
      });
      expect(response.status).toBe(200);
      expect(sqlite.prepare(`SELECT weekly_report,title_posts,quest_posts,
        next_report_check,next_title_check FROM achievement_groups WHERE chat_id=?`).get(chat))
        .toEqual({
          weekly_report: 1, title_posts: 1, quest_posts: 1,
          next_report_check: 0, next_title_check: 0,
      });
    });

    it('preserves only explicit Telegram retry deadlines when notifications are enabled', async () => {
      const { env, sqlite, cookie } = await fixture();
      adminTelegram();
      const { generation } = sqlite.prepare('SELECT generation FROM achievement_groups WHERE chat_id=?')
        .get(chat) as { generation: string };
      sqlite.prepare(`UPDATE achievement_groups SET title_posts=0,quest_posts=0,next_title_check=999
        WHERE chat_id=?`).run(chat);
      sqlite.prepare(`INSERT INTO achievement_title_ceremonies(chat_id,week,state)
        VALUES (?,'2026-02-02','ready')`).run(chat);
      sqlite.prepare(`INSERT INTO achievement_quests
        (chat_id,week,quest_id,generation,target,baseline,post_state)
        VALUES (?,'2026-02-09','messages',?,100,0,'ready')`).run(chat, generation);

      await notify(env, cookie, chat, { titlePosts: true, questPosts: true });
      expect(sqlite.prepare('SELECT next_title_check FROM achievement_groups WHERE chat_id=?').get(chat))
        .toEqual({ next_title_check: 0 });

      sqlite.prepare(`UPDATE achievement_groups SET title_posts=0,quest_posts=0,next_title_check=999
        WHERE chat_id=?`).run(chat);
      sqlite.prepare(`UPDATE achievement_title_ceremonies SET state='retry' WHERE chat_id=?`).run(chat);
      sqlite.prepare(`UPDATE achievement_quests SET post_state='retry' WHERE chat_id=?`).run(chat);
      await notify(env, cookie, chat, { titlePosts: true, questPosts: true });
      expect(sqlite.prepare('SELECT next_title_check FROM achievement_groups WHERE chat_id=?').get(chat))
        .toEqual({ next_title_check: 999 });
    });

    it('freezes legacy notification defaults before changing badge cards', async () => {
      const { env, sqlite, cookie } = await fixture();
      adminTelegram();
      expect(sqlite.prepare(`SELECT weekly_report,title_posts,quest_posts
        FROM achievement_groups WHERE chat_id=?`).get(chat))
        .toEqual({ weekly_report: null, title_posts: null, quest_posts: null });

      const response = await notify(env, cookie, chat, { awardCards: false });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, notifications: {
        awardCards: false, weeklyReport: true, titlePosts: true, questPosts: true,
      } });
      expect(sqlite.prepare(`SELECT award_cards,weekly_report,title_posts,quest_posts
        FROM achievement_groups WHERE chat_id=?`).get(chat))
        .toEqual({ award_cards: 0, weekly_report: 1, title_posts: 1, quest_posts: 1 });
    });
  });
});
