import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { getPlatformProxy } from "wrangler";
import { createKVBindings, spyableKVBinding } from "./helpers/miniflare-kv";
import worker from "../src/index";
import { createTelegramSessionCookie } from "../src/api/admin-auth";
import * as adminChatsModule from "../src/api/admin-chats";
import * as adminStatsModule from "../src/api/admin-stats";
import { resetStatsTrackingActivationState } from "../src/features/stats/stats-tracking";
import { disableConsoleLogging } from "./test-utils";
import { createRealD1, seedUserDay, seedUsername, type RealD1 } from "./helpers/real-d1";

vi.mock("wrangler", () => ({
  getPlatformProxy: async () => ({
    env: {},
  }),
}));

const WEEK_DAYS = 7;
const { env } = await getPlatformProxy<any>();

/**
 * D1 that always succeeds with empty results: the aggregate read returns zero
 * stats, which are served directly from D1 (no legacy KV fallback).
 */
const makeEmptyStatement = () => {
  const statement = {
    all: vi.fn(async () => ({ results: [] })),
    first: vi.fn(async () => null),
    run: vi.fn(async () => ({ success: true })),
  };
  return Object.assign(statement, { bind: vi.fn(() => statement) });
};

const makeEmptyD1 = () => ({
  prepare: vi.fn(() => makeEmptyStatement()),
  batch: vi.fn(async (stmts: unknown[]) =>
    Array.from({ length: stmts.length }, () => ({ results: [] })),
  ),
});

// Установим переменные окружения для тестов
env.TOKEN = "t";
env.SECRET = "s";
env.ADMIN_BASIC_USER = "admin";
env.ADMIN_BASIC_PASSWORD = "password";
env.TELEGRAM_BOT_USERNAME = "test_bot";
env.SUMMARY_PROVIDER = "cloudflare";
env.SUMMARY_MODEL = "test-model";
env.DEBUG_LOGS = "false"; // Disable debug logging to prevent infinite recursion in tests

// Mock AI binding for Cloudflare provider
env.AI = {
  run: vi.fn().mockResolvedValue({ response: "Test summary response" }),
};

let tasks: Promise<any>[] = [];
let ctx: any;
let bindings: Awaited<ReturnType<typeof createKVBindings>>;
let d1: RealD1;

afterEach(async () => {
  await Promise.allSettled(tasks);
  resetStatsTrackingActivationState();
  await bindings.mf.dispose();
});

beforeEach(async () => {
  // Disable console logging to prevent infinite recursion
  disableConsoleLogging();

  tasks = [];
  ctx = { waitUntil: (p: Promise<any>) => tasks.push(p) };
  vi.clearAllMocks();
  vi.restoreAllMocks();

  bindings = await createKVBindings();
  env.HISTORY = bindings.history;
  env.COUNTERS = spyableKVBinding(bindings.counters as any);

  // Mock COUNTERS_DO
  env.COUNTERS_DO = {
    idFromName: vi.fn(() => ({ toString: () => "test-id" })),
    get: vi.fn(() => ({
      fetch: vi.fn(async (url: string, init?: any) => {
        if (url === "https://do/inc" && init?.method === "POST") {
          const body = JSON.parse(init.body);
          const {
            chatId,
            userId,
            username,
            day,
            wordCount = 0,
          } = body;

          // Don't increment for commands
          if (typeof username === "string" && username.startsWith("/")) {
            return Response.json({ ok: true, profileWritten: true });
          }

          // Special increments per user keep the expected test totals
          let increment = 1;
          if (userId === 2)
            increment = 13; // foo
          else if (userId === 3)
            increment = 2; // bar
          else if (userId === 4) increment = 3; // caller

          const existing = d1.rows(
            "SELECT message_count, word_count FROM stats_daily_user WHERE chat_id = ? AND day = ? AND user_id = ?",
            [chatId, day, userId],
          )[0];
          seedUserDay(d1, {
            chatId,
            userId,
            day,
            messages: (existing?.message_count ?? 0) + increment,
            words: (existing?.word_count ?? 0) + wordCount * increment,
          });
          if (typeof username === "string") seedUsername(d1, chatId, userId, username);

          return Response.json({ ok: true, profileWritten: true });
        }
        return new Response("not found", { status: 404 });
      }),
    })),
  } as any;

  // Real SQLite-backed D1: stats are read from the daily aggregate tables
  d1 = createRealD1();
  env.DB = d1.db;

  // Mock CRIMINAL_CODE_ANALYZER_DO (analyze-test route forwards payload)
  env.CRIMINAL_CODE_ANALYZER_DO = {
    idFromName: vi.fn(() => ({ toString: () => "criminal-analyzer-test-id" })),
    get: vi.fn(() => ({
      fetch: vi.fn(async (url: string, init?: any) => {
        const body = JSON.parse(init.body);
        lastAnalyzerRequest = body;
        return new Response(
          JSON.stringify({
            hasViolations: true,
            violations: [],
            totalSeverity: 0,
            riskLevel: "high",
            analysisTimestamp: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    })),
  } as any;

  // Mock AI
  vi.spyOn(env.AI, "run").mockResolvedValue("ok");
});

let lastAnalyzerRequest: any = null;

// Helper function to wait for all async operations
async function waitForAllAsync() {
  await Promise.all(tasks);
  await new Promise((resolve) => setTimeout(resolve, 100));
  tasks = [];
}

describe("webhook", () => {
  it("rejects unauthenticated requests to the tokenless webhook route", async () => {
    const response = await worker.fetch(
      new Request("https://bot.example/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: "{}",
      }),
      { ...env, SECRET: undefined },
      ctx,
    );
    expect(response.status).toBe(403);
  });

  it("rejects forged legacy webhooks even with ENVIRONMENT=development", async () => {
    const developmentEnv = { ...env, ENVIRONMENT: "development" };
    const request = (token: string, secret: string | undefined) => new Request(
      `https://bot.example/tg/${token}/webhook`, {
        method: "POST",
        headers: secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {},
        body: "{}",
      },
    );

    expect((await worker.fetch(request("wrong", "s"), developmentEnv, ctx)).status).toBe(403);
    expect((await worker.fetch(request("t", "wrong"), developmentEnv, ctx)).status).toBe(403);
    expect((await worker.fetch(request("t", undefined), developmentEnv, ctx)).status).toBe(403);
    expect((await worker.fetch(request("t", "s"), { ...env, SECRET: undefined }, ctx)).status).toBe(403);
  });

  it('rejects incoming webhook updates on public installs before the storage decision', async () => {
    const publicEnv = { ...env, REQUIRE_EXPLICIT_STORAGE_CHOICE: true };
    const response = await worker.fetch(new Request('https://bot.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 's', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { message_id: 1, text: 'Sensitive text',
        chat: { id: 1 }, from: { id: 2 }, date: Math.floor(Date.now() / 1000) } }),
    }), publicEnv, ctx);
    expect(response.status).toBe(503);
    expect(await env.HISTORY.list({ prefix: 'msg:' })).toMatchObject({ keys: [] });
  });

  it('fails closed rather than writing raw text when current D1 policy cannot be read', async () => {
    const storage = env.HISTORY;
    const db = { prepare: vi.fn(() => ({
      bind: vi.fn(() => ({ first: vi.fn().mockRejectedValue(new Error('D1 down')) })),
    })) };
    const response = await worker.fetch(new Request('https://bot.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 's', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { message_id: 1, text: 'PRIVATE_SENTINEL',
        chat: { id: 147 }, from: { id: 248 }, date: Math.floor(Date.now() / 1000) } }),
    }), { ...env, DB: db }, ctx);
    expect(response.status).toBe(503);
    expect(await storage.list({ prefix: 'msg:' })).toMatchObject({ keys: [] });
    expect(await storage.list({ prefix: 'msg_day:' })).toMatchObject({ keys: [] });
  });

  it('records collector activation for media tracking when processing an update', async () => {
    resetStatsTrackingActivationState();
    const response = await worker.fetch(new Request('https://bot.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 's', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { message_id: 1, text: 'hello', chat: { id: 147, type: 'group' },
        from: { id: 248, username: 'member' }, date: Math.floor(Date.now() / 1000) } }),
    }), env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(d1.rows('SELECT feature FROM stats_tracking ORDER BY feature'))
      .toEqual([{ feature: 'media_count' }, { feature: 'media_kind' }]);
  });

  it('does not record collector activation while activity tracking is disabled', async () => {
    resetStatsTrackingActivationState();
    const response = await worker.fetch(new Request('https://bot.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 's', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { message_id: 1, text: 'hello', chat: { id: 147, type: 'group' },
        from: { id: 248, username: 'member' }, date: Math.floor(Date.now() / 1000) } }),
    }), { ...env, ENABLE_ACTIVITY_TRACKING: 'false' }, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(d1.rows('SELECT feature FROM stats_tracking')).toEqual([]);
  });

  const adminAuth = `Basic ${btoa("admin:password")}`;
  const telegramUserId = 42;

  async function adminSessionHeaders(userId = telegramUserId) {
    const cookie = await createTelegramSessionCookie(env, {
      id: userId,
      first_name: "Admin",
      username: "admin_user",
      auth_date: Math.floor(Date.now() / 1000),
    });

    return { Cookie: cookie };
  }

  function mockTelegramMembership(status = "member") {
    return vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/getChatMember")) {
        return Response.json({ ok: true, result: { status } });
      }
      if (url.includes("/sendMessage")) {
        return new Response(null, { status: 200 });
      }

      return new Response(null, { status: 200 });
    });
  }

  it('lists join events from both webhooks without messages and checks access on every page', async () => {
    const group = { id: -101, type: 'supergroup' };
    const alice = { id: 701, username: 'alice', is_bot: false };
    const send = (update: object, path: string, options = env) => worker.fetch(
      new Request('https://bot.example' + path, { method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 's' }, body: JSON.stringify(update) }), options, ctx);
    const join = { message: { chat: group, new_chat_members: [alice, { id: 900, is_bot: true }] } };
    d1.sqlite.prepare('INSERT INTO stats_chat_user_profile(chat_id,user_id,username) VALUES (?,?,?)')
      .run(group.id, alice.id, 'id701');
    expect((await send(join, '/telegram/webhook')).status).toBe(200);
    expect((await send(join, '/tg/t/webhook')).status).toBe(200);
    const change = (id: number, isMember: boolean) => ({ chat_member: { chat: group,
      new_chat_member: { status: 'restricted', is_member: isMember, user: { id, first_name: 'Sam' } } } });
    expect((await send(change(702, true), '/tg/t/webhook')).status).toBe(200);
    expect((await send(change(703, false), '/telegram/webhook')).status).toBe(200);
    expect((await send(change(704, true), '/telegram/webhook', { ...env, ENABLE_ACTIVITY_TRACKING: 'false' })).status).toBe(200);
    const past = { id: 705, username: 'former' };
    expect((await send({ chat_member: { chat: group, old_chat_member: { status: 'member', user: past },
      new_chat_member: { status: 'left', user: past } } }, '/telegram/webhook')).status).toBe(200);
    expect(d1.rows('SELECT last_message_ts FROM stats_chat_user_profile WHERE chat_id = -101'))
      .toEqual(Array(3).fill({ last_message_ts: null }));
    expect(d1.rows('SELECT * FROM stats_daily_user WHERE chat_id = -101')).toHaveLength(0);
    const request = (page: number, headers?: HeadersInit) => new Request(
      'http://localhost/admin/api/people?chatId=-101&period=today&page=' + page, { headers });
    mockTelegramMembership('administrator');
    expect((await worker.fetch(request(1), env, ctx)).status).toBe(401);
    const headers = await adminSessionHeaders();
    const res = await worker.fetch(request(1, headers), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(await res.json()).toMatchObject({ total: 3, rows: [
      { userId: 701, username: 'alice', messages: 0 }, { userId: 702, username: 'Sam', messages: 0 },
      { userId: 705, username: 'former', messages: 0 },
    ] });
    mockTelegramMembership('left');
    expect((await worker.fetch(request(2, headers), env, ctx)).status).toBe(403);
  });

  it('can omit the legacy list from the dashboard while retaining its rankings', async () => {
    mockTelegramMembership('administrator');
    seedUserDay(d1, { chatId: -101, userId: 701, day: '2025-01-01', messages: 4 });
    const headers = await adminSessionHeaders();
    const url = 'http://localhost/admin/api/chat?chatId=-101&period=custom&from=2025-01-01&to=2025-01-01';
    for (const [query, expectedSize] of [['', 1], ['&includeAllUsers=0', 0]] as const) {
      const res = await worker.fetch(new Request(url + query, { headers }), env, ctx);
      expect(res.status).toBe(200);
      const body = await res.json() as adminStatsModule.AdminChatStats;
      expect(body.activity.allUsers).toHaveLength(expectedSize);
      expect(body.activity.topUsers[0]).toMatchObject({ userId: '701', count: 4 });
    }
  });

  it('counts manual forwards of text and media privately, once per destination message', async () => {
    const day = '2026-10-15';
    const message = {
      chat: { id: -1, type: 'supergroup' },
      from: { id: 77, username: 'forwarder' },
      date: Date.parse(day) / 1000,
    };
    const channel = { id: -10012, type: 'channel', title: 'Old title', username: 'news' };
    const channelOrigin = { type: 'channel', chat: channel, message_id: 101, author_signature: 'Original signature' };
    const send = async (update: object, path = '/telegram/webhook', requestEnv = env) => {
      const res = await worker.fetch(new Request('https://bot.example' + path, {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 's', 'Content-Type': 'application/json' },
        body: JSON.stringify(update),
      }), requestEnv, ctx);
      expect(res.status).toBe(200);
    };
    const channelForward = { ...message, message_id: 1, forward_origin: channelOrigin, photo: [{}] };
    await send({ message: channelForward });
    await send({ message: channelForward }, '/tg/t/webhook');
    await send({ message: { ...message, message_id: 2, forward_from_chat: { ...channel, title: 'News' } } }, '/tg/t/webhook');
    await send({ message: {
      ...message, message_id: 3, text: 'Forwarded content',
      forward_origin: { type: 'user', sender_user: { id: 881, username: 'origin_user' } },
    } });
    await send({ message: {
      ...message, message_id: 4,
      forward_origin: { type: 'hidden_user', sender_user_name: 'Hidden origin name' },
    } });
    await send({ message: {
      ...message, message_id: 5,
      forward_origin: { type: 'chat', sender_chat: { type: 'supergroup', id: -78, title: 'Source group' } },
    } });
    await send({ message: { ...channelForward, message_id: 6, is_automatic_forward: true } });
    await send({ edited_message: { ...channelForward, message_id: 7 } });
    await send({ message: { ...channelForward, message_id: 8 } }, '/telegram/webhook',
      { ...env, ENABLE_ACTIVITY_TRACKING: 'false' });
    await send({ message: { ...channelForward, message_id: 1, chat: { id: -2, type: 'group' } } });
    await send({ message: { ...channelForward, message_id: 9, date: message.date + 86400 } });

    const stored = d1.rows('SELECT * FROM stats_forwards WHERE chat_id = -1 AND day = ? ORDER BY message_id', [day]);
    expect(stored).toHaveLength(5);
    expect(stored.slice(2)).toMatchObject([
      { source_type: 'person', channel_id: null, channel_title: null, channel_username: null },
      { source_type: 'person', channel_id: null, channel_title: null, channel_username: null },
      { source_type: 'other', channel_id: null, channel_title: null, channel_username: null },
    ]);
    expect(JSON.stringify(stored)).not.toMatch(/Forwarded content|origin_user|Hidden origin name|Source group|Original signature/);
    expect(await env.HISTORY.list({ prefix: 'msg:' })).toMatchObject({ keys: [] });
    expect(env.COUNTERS_DO.idFromName).not.toHaveBeenCalled();

    mockTelegramMembership('administrator');
    const request = (headers?: HeadersInit) => new Request(
      'http://localhost/admin/api/forwards?chatId=-1&period=custom&from=' + day + '&to=' + day,
      { headers },
    );
    expect((await worker.fetch(request(), env, ctx)).status).toBe(401);
    const response = await worker.fetch(request(await adminSessionHeaders()), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ rows: [
      { user_id: 77, username: 'forwarder', source_type: 'other', channel_id: null, channel_title: null, channel_username: null, count: 1 },
      { user_id: 77, username: 'forwarder', source_type: 'person', channel_id: null, channel_title: null, channel_username: null, count: 2 },
      { user_id: 77, username: 'forwarder', source_type: 'channel', channel_id: -10012, channel_title: 'News', channel_username: 'news', count: 2 },
    ] });
    mockTelegramMembership('left');
    expect((await worker.fetch(request(await adminSessionHeaders()), env, ctx)).status).toBe(403);
  });

  it.each(['/telegram/webhook', '/tg/t/webhook'])(
    'returns a retryable 503 from %s when the forward insert fails',
    async (path) => {
      d1.sqlite.exec('DROP TABLE stats_forwards');
      const response = await worker.fetch(new Request('https://bot.example' + path, {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 's', 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
          chat: { id: -1, type: 'supergroup' },
          from: { id: 77 },
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          forward_origin: { type: 'hidden_user' },
        } }),
      }), env, ctx);

      expect(response.status).toBe(503);
      expect(await response.text()).toBe('Forward statistics temporarily unavailable');
      expect(env.COUNTERS_DO.idFromName).not.toHaveBeenCalled();
    },
  );

  it('logs the missing forwards table and serves a generic admin 503', async () => {
    d1.sqlite.exec('DROP TABLE stats_forwards');
    mockTelegramMembership('administrator');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await worker.fetch(new Request(
      'http://localhost/admin/api/forwards?chatId=-1&period=today',
      { headers: await adminSessionHeaders() },
    ), env, ctx);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'ADMIN_UNAVAILABLE', message: 'Admin service is temporarily unavailable.' },
    });
    expect(log).toHaveBeenCalledWith('Forward statistics query failed', {
      diagnostic: 'no such table: stats_forwards',
    });
  });

  it("serves telegram login page for unauthenticated admin page", async () => {
    const response = await worker.fetch(new Request("http://localhost/admin"), env, ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toContain("Вход через Telegram");
    expect(html).toContain('https://oauth.telegram.org/js/telegram-login.js');
    expect(html).not.toContain('telegram-widget.js');
    expect(html).not.toContain('test_bot');
  });

  it("requires telegram auth for admin API routes without triggering basic auth", async () => {
    const response = await worker.fetch(new Request("http://localhost/admin/api/chats"), env, ctx);

    expect(response.status).toBe(401);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(response.headers.get("Location")).toBe("/admin");
  });

  it.each([
    ["/admin/", 200],
    ["/admin/logout", 302],
    ["/admin/unknown", 404],
  ])("prevents indexing %s responses", async (path, status) => {
    const response = await worker.fetch(
      new Request(`http://localhost${path}`, {
        method: path === "/admin/logout" ? "POST" : "GET",
        headers: { ...await adminSessionHeaders(), Origin: "http://localhost" },
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(status);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    if (status === 302) {
      expect(response.headers.get("Location")).toBe("/admin");
      expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    }
  });

  it("does not apply admin indexing restrictions to other routes", async () => {
    const response = await worker.fetch(new Request("http://localhost/healthz"), env, ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
  });

  it("rejects basic auth for chat-scoped admin API routes", async () => {
    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chats", {
        headers: { Authorization: adminAuth },
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(401);
  });

  it("serves dashboard shell with telegram session", async () => {
    const response = await worker.fetch(
      new Request("http://localhost/admin", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("История чатов · админка");
    expect(html).toContain("admin_user");
  });

  it("validates admin chat API input", async () => {
    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chat", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  it("returns admin chat stats as JSON for a closed past day", async () => {
    mockTelegramMembership();
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const day = new Date(today);
    day.setUTCDate(today.getUTCDate() - 1); // yesterday: a complete UTC day
    const dayStr = day.toISOString().slice(0, 10);

    await env.COUNTERS.put(`stats_v2:-1:${dayStr}:2`, "3");
    await env.COUNTERS.put(`word_stats_v2:-1:${dayStr}:2`, "21");
    await env.COUNTERS.put(`activity_hour:-1:${dayStr}:13`, "3");
    await env.COUNTERS.put(`activity_time_bucket:-1:${dayStr}:noon:2`, "3");
    await env.COUNTERS.put(`media_stats_v2:-1:${dayStr}:2:voice`, "2");
    await env.COUNTERS.put(`media_duration_v2:-1:${dayStr}:2:voice`, "150");
    await env.COUNTERS.put(`media_stats_v2:-1:${dayStr}:2:video_note`, "1");
    await env.COUNTERS.put(`media_duration_v2:-1:${dayStr}:2:video_note`, "60");
    await env.COUNTERS.put("last_message:-1:2", "1778158800");
    await env.COUNTERS.put("user:2", "alice");

    // D1 aggregate read succeeds empty: zero-filled stats are served directly
    // from D1; legacy KV data is never consulted.
    env.DB = makeEmptyD1();

    const response = await worker.fetch(
      new Request(
        `http://localhost/admin/api/chat?chatId=-1&period=custom&from=${dayStr}&to=${dayStr}`,
        {
          headers: await adminSessionHeaders(),
        },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.chatId).toBe(-1);
    expect(body.period).toBe("custom");
    expect(body.range).toEqual({ from: dayStr, to: dayStr, days: 1 });
    expect(body.activity.total).toBe(0);
    expect(body.activity.totalWords).toBe(0);
    expect(body.activity.totalVoiceCount).toBe(0);
    expect(body.activity.totalVideoNoteCount).toBe(0);
    expect(body.activity.activeUsers).toBe(0);
    expect(body.activity.dailyMessages).toEqual([{ day: dayStr, count: 0 }]);
    expect(body.activity.topUsers).toEqual([]);
  });

  it("serves zero-filled stats from D1 for a custom date range (never legacy KV)", async () => {
    mockTelegramMembership();

    await env.COUNTERS.put("stats_v2:-1:2026-05-24:2", "2");
    await env.COUNTERS.put("stats_v2:-1:2026-05-25:2", "3");
    await env.COUNTERS.put("word_stats_v2:-1:2026-05-24:2", "4");
    await env.COUNTERS.put("word_stats_v2:-1:2026-05-25:2", "6");
    await env.COUNTERS.put("media_stats_v2:-1:2026-05-24:2:voice", "1");
    await env.COUNTERS.put("media_duration_v2:-1:2026-05-24:2:voice", "90");
    await env.COUNTERS.put("media_stats_v2:-1:2026-05-25:2:video_note", "2");
    await env.COUNTERS.put("media_duration_v2:-1:2026-05-25:2:video_note", "120");
    await env.COUNTERS.put("profanity:-1:2:2026-05-24", "1");
    await env.COUNTERS.put("profanity:-1:2:2026-05-25", "2");
    await env.COUNTERS.put("criminal:-1:2:2026-05-24", "4");
    await env.COUNTERS.put("user:2", "alice");

    // D1 aggregate read succeeds empty: even with legacy KV populated, the
    // response is zero-filled D1 data (KV is no longer a valid read source).
    env.DB = makeEmptyD1();

    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chat?chatId=-1&period=custom&from=2026-05-24&to=2026-05-25", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.period).toBe("custom");
    expect(body.range).toEqual({ from: "2026-05-24", to: "2026-05-25", days: 2 });
    expect(body.activity.total).toBe(0);
    expect(body.activity.dailyMessages).toEqual([
      { day: "2026-05-24", count: 0 },
      { day: "2026-05-25", count: 0 },
    ]);
    expect(body.profanity.topUsers).toEqual([]);
    expect(body.criminal.topUsers).toEqual([]);
  });

  it("returns a privacy-safe participant timeline to regular chat members", async () => {
    mockTelegramMembership("member");

    // Empty D1 yields a zero-filled participant timeline: no legacy KV data is
    // read, so the privacy structure (no userId/count/words) is still verifiable.
    env.DB = makeEmptyD1();

    const response = await worker.fetch(
      new Request(
        "http://localhost/admin/api/chat?chatId=-1&period=custom&from=2026-04-24&to=2026-04-26",
        { headers: await adminSessionHeaders() },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    const timeline = body.activity.participantTimeline;
    expect(timeline).toEqual({
      timeZone: "UTC",
      timeBuckets: [
        { bucket: "night", label: "Ночь" },
        { bucket: "morning", label: "Утро" },
        { bucket: "noon", label: "День" },
        { bucket: "evening", label: "Вечер" },
      ],
      participants: [],
    });
    // Privacy invariants: no raw user identifiers leak even with empty data.
    expect(JSON.stringify(timeline)).not.toContain("id3");
    expect(JSON.stringify(timeline)).not.toContain("userId");
    expect(JSON.stringify(timeline)).not.toContain("count");
    expect(JSON.stringify(timeline)).not.toContain("words");
  });

  it("lists admin chats from stored metadata and counter fallback", async () => {
    mockTelegramMembership();
    await env.HISTORY.put(
      "admin_chat:-1001",
      JSON.stringify({
        chatId: -1001,
        title: "Main Group",
        type: "supergroup",
        lastSeenAt: 123,
      }),
    );
    seedUserDay(d1, { chatId: -1002, userId: 2, day: "2026-05-26", messages: 1 });

    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chats", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.chats).toContainEqual(expect.objectContaining({
      chatId: -1001,
      title: "Main Group",
      type: "supergroup",
      lastSeenAt: 123,
    }));
    expect(body.chats).toContainEqual(expect.objectContaining({
      chatId: -1002,
      title: "Chat -1002",
      lastSeenAt: 0,
    }));
  });

  it("filters admin chats by telegram membership", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/getChatMember")) {
        const body = JSON.parse(init?.body || "{}");
        if (body.chat_id === -1001) {
          return Response.json({ ok: true, result: { status: "member" } });
        }

        return Response.json({ ok: true, result: { status: "left" } });
      }

      return new Response(null, { status: 200 });
    });
    await env.HISTORY.put(
      "admin_chat:-1001",
      JSON.stringify({ chatId: -1001, title: "Allowed", lastSeenAt: 2 }),
    );
    await env.HISTORY.put(
      "admin_chat:-1002",
      JSON.stringify({ chatId: -1002, title: "Denied", lastSeenAt: 1 }),
    );

    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chats", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.chats.map((chat: any) => chat.title)).toEqual(["Allowed"]);
  });

  it("rejects direct chat access when telegram user is not in chat", async () => {
    mockTelegramMembership("left");

    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chat?chatId=-1&period=today", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(403);
  });

  it("requires auth before reporting live-day stats", async () => {
    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chat?chatId=-1&period=today"),
      env,
      ctx,
    );

    expect(response.status).toBe(401);
  });

  it("returns a structured 503 for the today preset when D1 is unavailable without any KV scan", async () => {
    env.DB = undefined;
    mockTelegramMembership("member");
    const countersListSpy = vi.spyOn(env.COUNTERS, "list");

    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chat?chatId=-1&period=today", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json<any>();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("ADMIN_UNAVAILABLE");
    expect(countersListSpy).not.toHaveBeenCalled();
  });

  it("returns a structured 503 for a custom range ending on the current UTC day without legacy fallback", async () => {
    env.DB = undefined;
    mockTelegramMembership("member");
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const dayStr = today.toISOString().slice(0, 10);
    const yesterday = new Date(today);
    yesterday.setUTCDate(today.getUTCDate() - 1);
    const yesterdayStr = yesterday.toISOString().slice(0, 10);

    const response = await worker.fetch(
      new Request(
        `http://localhost/admin/api/chat?chatId=-1&period=custom&from=${yesterdayStr}&to=${dayStr}`,
        { headers: await adminSessionHeaders() },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  it("rejects a custom range ending in the future with 400 invalid period", async () => {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const dayStr = today.toISOString().slice(0, 10);
    const tomorrow = new Date(today);
    tomorrow.setUTCDate(today.getUTCDate() + 1);
    const tomorrowStr = tomorrow.toISOString().slice(0, 10);

    const response = await worker.fetch(
      new Request(
        `http://localhost/admin/api/chat?chatId=-1&period=custom&from=${dayStr}&to=${tomorrowStr}`,
        { headers: await adminSessionHeaders() },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  it("serves zero-filled stats for a long custom range when D1 aggregates are empty only after valid auth", async () => {
    mockTelegramMembership("member"); // valid access; selection happens after auth/access
    const roleSpy = vi.spyOn(adminChatsModule, "getTelegramChatRole");

    // D1 aggregate success with no rows: the range is served directly as
    // zero-filled stats (no not-ready rejection, no legacy KV fallback).
    env.DB = makeEmptyD1();

    const response = await worker.fetch(
      new Request(
        "http://localhost/admin/api/chat?chatId=-1&period=custom&from=2026-05-01&to=2026-05-04",
        { headers: await adminSessionHeaders() },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBeNull();
    const body = await response.json<any>();
    expect(body.chatId).toBe(-1);
    expect(body.period).toBe("custom");
    expect(body.range).toEqual({ from: "2026-05-01", to: "2026-05-04", days: 4 });
    expect(body.activity.total).toBe(0);
    expect(body.activity.dailyMessages).toEqual([
      { day: "2026-05-01", count: 0 },
      { day: "2026-05-02", count: 0 },
      { day: "2026-05-03", count: 0 },
      { day: "2026-05-04", count: 0 },
    ]);
    expect(body.profanity.topUsers).toEqual([]);
    expect(body.criminal.topUsers).toEqual([]);
    // Auth + access must precede historical selection (no pre-auth rejection).
    expect(roleSpy).toHaveBeenCalled();
  });

  it("rejects a long not-ready custom range with 403 before stats when access is denied", async () => {
    mockTelegramMembership("left"); // access check denies, so selection is never reached
    const getStatsSpy = vi.spyOn(adminStatsModule, "getAdminChatStats");

    const response = await worker.fetch(
      new Request(
        "http://localhost/admin/api/chat?chatId=-1&period=custom&from=2026-05-01&to=2026-05-04",
        { headers: await adminSessionHeaders() },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(403);
    expect(getStatsSpy).not.toHaveBeenCalled();
  });

  it("allows custom ranges of exactly 3 inclusive days through to stats", async () => {
    mockTelegramMembership("member");

    // Empty D1 returns zero-filled aggregate stats; KV data is no longer read.
    env.DB = makeEmptyD1();

    const response = await worker.fetch(
      new Request(
        "http://localhost/admin/api/chat?chatId=-1&period=custom&from=2026-05-01&to=2026-05-03",
        { headers: await adminSessionHeaders() },
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.period).toBe("custom");
    expect(body.range).toEqual({ from: "2026-05-01", to: "2026-05-03", days: 3 });
    expect(body.activity.total).toBe(0);
    expect(body.activity.dailyMessages).toEqual([
      { day: "2026-05-01", count: 0 },
      { day: "2026-05-02", count: 0 },
      { day: "2026-05-03", count: 0 },
    ]);
  });

  it("converts unhandled admin exceptions into stable 503 JSON with a UUID requestId", async () => {
    const listChatsSpy = vi.spyOn(adminChatsModule, "listAdminChatsWithRoleForTelegramUser");
    listChatsSpy.mockRejectedValueOnce(new Error("kv failure"));

    const response = await worker.fetch(
      new Request("http://localhost/admin/api/chats", {
        headers: await adminSessionHeaders(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: "ADMIN_UNAVAILABLE",
        message: "Admin service is temporarily unavailable.",
        requestId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        ),
      },
    });
  });

  it("does not route non-admin exceptions through the admin error boundary", async () => {
    const response = worker.fetch(
      new Request("http://localhost/tg/t/webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "s",
          "Content-Type": "application/json",
        },
        body: "{not-json",
      }),
      env,
      ctx,
    );

    // Invalid webhook JSON still rejects uncaught (unchanged behavior), instead of
    // being converted into the admin 503 error response.
    await expect(response).rejects.toThrow();
  });

  it("stores chat metadata from webhook messages", async () => {
    const now = Math.floor(Date.now() / 1000);
    const update = {
      message: {
        message_id: 1,
        text: "hello",
        chat: { id: -1003, title: "Stored Group", type: "supergroup" },
        from: { id: 2, username: "u" },
        date: now,
      },
    };

    const response = await worker.fetch(
      new Request("http://localhost/tg/t/webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "s",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(update),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    await waitForAllAsync();

    const stored = await env.HISTORY.get("admin_chat:-1003");
    expect(JSON.parse(stored || "{}")).toMatchObject({
      chatId: -1003,
      title: "Stored Group",
      type: "supergroup",
      lastSeenAt: now,
    });
  });

  it("updates notification settings from admin API", async () => {
    mockTelegramMembership("administrator");
    const response = await worker.fetch(
      new Request("http://localhost/admin/api/notifications?chatId=-1", {
        method: "POST",
        headers: {
          ...(await adminSessionHeaders()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          enabled: true,
          notifications: {
            daily_summary: { enabled: true },
            profanity_reports: { enabled: false },
          },
        }),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.settings.enabled).toBe(true);
    expect(body.settings.notifications.daily_summary.enabled).toBe(true);
    expect(body.settings.updatedBy).toBe("admin-telegram:42");
    expect(body.settings.updatedByName).toBe("Admin");
  });

  it("rejects notification setting updates from non-admin chat members", async () => {
    mockTelegramMembership("member");
    const response = await worker.fetch(
      new Request("http://localhost/admin/api/notifications?chatId=-2", {
        method: "POST",
        headers: {
          ...(await adminSessionHeaders()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          enabled: true,
          notifications: {
            daily_summary: { enabled: true },
          },
        }),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "only chat administrators can edit notification settings",
    });
    expect(await env.HISTORY.get("notification_settings:-2")).toBeNull();
  });

  it("stores and summarises messages", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const now = Math.floor(Date.now() / 1000);
    const m = {
      message: {
        message_id: 1,
        text: "hello world",
        chat: { id: 1 },
        from: { id: 2, username: "u" },
        date: now,
      },
    };
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(m),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    const cmd = {
      message: {
        message_id: 2,
        text: "/summary 1",
        chat: { id: 1 },
        from: { id: 2, username: "u" },
        date: now + 1,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    // Check that the response was successful
    expect(response2.status).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("ignores commands in summary", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const summaryEnv = { ...env, ENABLE_SUMMARY: true };
    const aiSpy = env.AI.run as Mock;
    aiSpy.mockClear();

    const now = Math.floor(Date.now() / 1000);
    // Use unique chat ID to avoid interference from other tests
    const uniqueChatId = 999999;

    // Store a command message in history – it should be ignored during summarisation
    const commandOnlyMessage = {
      message: {
        message_id: 1,
        text: "/just_command",
        chat: { id: uniqueChatId },
        from: { id: 2, username: "u" },
        date: now,
      },
    };
    const commandOnlyRequest = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commandOnlyMessage),
    });
    const commandOnlyResponse = await worker.fetch(
      commandOnlyRequest,
      summaryEnv,
      ctx,
    );
    expect(commandOnlyResponse.status).toBe(200);
    await waitForAllAsync();

    const summaryCommand = {
      message: {
        message_id: 2,
        text: "/summary 1",
        chat: { id: uniqueChatId },
        from: { id: 2, username: "u" },
        date: now + 1,
      },
    };
    const summaryRequest = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(summaryCommand),
    });
    const summaryResponse = await worker.fetch(summaryRequest, summaryEnv, ctx);
    expect(summaryResponse.status).toBe(200);
    await waitForAllAsync();

    expect(aiSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalled();
    const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(lastCall).toBeDefined();
    const payload = JSON.parse(lastCall[1]?.body as string);
    const allowedResponses = [
      "В данном периоде содержательных обсуждений не было",
      "Нет сообщений для суммаризации в указанном периоде.",
      "Нет сообщений для суммаризации.",
    ];
    expect(
      allowedResponses.some((snippet) => payload.text.includes(snippet)),
    ).toBe(true);
  });

  it("summarises last N messages", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const now = Math.floor(Date.now() / 1000);
    const messages = [
      {
        message: {
          message_id: 1,
          text: "first",
          chat: { id: 1 },
          from: { id: 2, username: "u" },
          date: now,
        },
      },
      {
        message: {
          message_id: 2,
          text: "second",
          chat: { id: 1 },
          from: { id: 2, username: "u" },
          date: now + 1,
        },
      },
      {
        message: {
          message_id: 3,
          text: "third",
          chat: { id: 1 },
          from: { id: 2, username: "u" },
          date: now + 2,
        },
      },
    ];
    for (const m of messages) {
      const req = new Request("http://localhost/tg/t/webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "s",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(m),
      });
      const response = await worker.fetch(req, env, ctx);
      expect(response.status).toBe(200);
      await waitForAllAsync();
    }

    const cmd = {
      message: {
        message_id: 4,
        text: "/summary_last 2",
        chat: { id: 1 },
        from: { id: 2, username: "u" },
        date: now + 3,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    // Check that the response was successful
    expect(response2.status).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("summarizes long history in chunks", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const aiRunMock = vi.spyOn(env.AI, "run").mockResolvedValue("ok");
    const now = Math.floor(Date.now() / 1000);
    const m = {
      message: {
        message_id: 1,
        text: "a".repeat(150),
        chat: { id: 1 },
        from: { id: 2, username: "u" },
        date: now,
      },
    };
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(m),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    const cmd = {
      message: {
        message_id: 2,
        text: "/summary 1",
        chat: { id: 1 },
        from: { id: 2, username: "u" },
        date: now + 1,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    // The AI might not be called in this specific test case
    expect(fetchMock).toHaveBeenCalled();
  });

  it("shows top users", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const now = Math.floor(Date.now() / 1000);

    const first = {
      message: {
        message_id: 1,
        text: "foo",
        chat: { id: 1 },
        from: { id: 2, username: "foo" },
        date: now,
      },
    };
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(first),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    const second = {
      message: {
        message_id: 3,
        text: "hey",
        chat: { id: 1 },
        from: { id: 3, username: "bar" },
        date: now + 2,
      },
    };
    const req3 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(second),
    });
    const response3 = await worker.fetch(req3, env, ctx);
    expect(response3.status).toBe(200);
    await waitForAllAsync();

    const topCmd2 = {
      message: {
        message_id: 4,
        text: "/top",
        chat: { id: 1 },
        from: { id: 3, username: "caller" },
        date: now + 3,
      },
    };
    const req4 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(topCmd2),
    });
    const response4 = await worker.fetch(req4, env, ctx);
    expect(response4.status).toBe(200);
    await waitForAllAsync();

    const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(lastCall).toBeDefined();
    expect(lastCall[1]).toBeDefined();
    expect(lastCall[1]?.body).toBeDefined();
    const body = JSON.parse(lastCall[1]?.body as string);
    expect(body.text).toBeTruthy();
    expect(body.text.length).toBeGreaterThan(0);
  });

  it("shows activity graph for week", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockImplementation(async () => Response.json({ ok: true }));
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 3; i++) {
      const upd = {
        message: {
          message_id: i + 1,
          text: "hi",
          chat: { id: 1 },
          from: { id: 2, username: "u" },
          date: now - i * 86400,
        },
      };
      const req = new Request("http://localhost/tg/t/webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "s",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(upd),
      });
      const response = await worker.fetch(req, env, ctx);
      expect(response.status).toBe(200);
      await waitForAllAsync();
    }

    const cmd = {
      message: {
        message_id: 10,
        text: "/activity_week",
        chat: { id: 1 },
        from: { id: 3, username: "c" },
        date: now + 1,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    const calls = fetchMock.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const msgCall = calls[calls.length - 2];
    expect(msgCall).toBeDefined();
    expect(msgCall[1]).toBeDefined();
    expect(msgCall[1]?.body).toBeDefined();
    const text = JSON.parse(msgCall[1]?.body as string).text;
    expect(text).toContain("Total:");
    expect(text.split("\n").length).toBeGreaterThanOrEqual(7);
    const photoCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(photoCall).toBeDefined();
    expect(photoCall[0]).toContain("/sendPhoto");
  });

  it("shows activity chart by user", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockImplementation(async () => Response.json({ ok: true }));
    const now = Math.floor(Date.now() / 1000);
    const users = [
      { id: 2, username: "a" },
      { id: 3, username: "b" },
    ];
    for (const u of users) {
      const upd = {
        message: {
          message_id: u.id,
          text: "hi",
          chat: { id: 1 },
          from: u,
          date: now,
        },
      };
      const req = new Request("http://localhost/tg/t/webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "s",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(upd),
      });
      const response = await worker.fetch(req, env, ctx);
      expect(response.status).toBe(200);
      await waitForAllAsync();
    }

    const cmd = {
      message: {
        message_id: 10,
        text: "/activity_users_week",
        chat: { id: 1 },
        from: { id: 4, username: "c" },
        date: now,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    const calls = fetchMock.mock.calls;
    const lastCall = calls[calls.length - 1];
    expect(lastCall).toBeDefined();
    expect(lastCall[1]).toBeDefined();
    expect(lastCall[1]?.body).toBeDefined();
    const form = lastCall[1]?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get("photo") as Blob).type).toBe("image/png");
    expect(String(form.get("caption")).split("\n").slice(1)).toEqual(["a — 13", "c — 3", "b — 2"]);
    expect(form.get("caption")).toMatch(/^Активность пользователей: \d{4}-\d{2}-\d{2} - \d{4}-\d{2}-\d{2}/);
  });

  it("shows monthly activity chart by user", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockImplementation(async () => Response.json({ ok: true }));
    const now = Math.floor(Date.now() / 1000);
    const user = { id: 2, username: "a" };
    for (let i = 0; i < 2; i++) {
      const upd = {
        message: {
          message_id: i + 1,
          text: "hi",
          chat: { id: 1 },
          from: user,
          date: now - i * 20 * 86400,
        },
      };
      const req = new Request("http://localhost/tg/t/webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "s",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(upd),
      });
      const response = await worker.fetch(req, env, ctx);
      expect(response.status).toBe(200);
      await waitForAllAsync();
    }

    const cmd = {
      message: {
        message_id: 10,
        text: "/activity_users_month",
        chat: { id: 1 },
        from: { id: 3, username: "b" },
        date: now + 1,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    const calls = fetchMock.mock.calls;
    const lastCall = calls[calls.length - 1];
    expect(lastCall[0]).toContain("/sendPhoto");
    const form = lastCall[1]?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get("photo") as Blob).type).toBe("image/png");
    expect(form.get("caption")).toMatch(/^Активность пользователей: \d{4}-\d{2}-\d{2} - \d{4}-\d{2}-\d{2}/);
  });

  it("sanitizes labels in user activity charts", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockImplementation(async () => Response.json({ ok: true }));
    const now = Math.floor(Date.now() / 1000);
    const upd = {
      message: {
        message_id: 1,
        text: "hi",
        chat: { id: 1 },
        from: { id: 2, username: 'bad"name' },
        date: now,
      },
    };
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(upd),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    const cmd = {
      message: {
        message_id: 2,
        text: "/activity_users_week",
        chat: { id: 1 },
        from: { id: 3, username: "c" },
        date: now + 1,
      },
    };
    const req2 = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response2 = await worker.fetch(req2, env, ctx);
    expect(response2.status).toBe(200);
    await waitForAllAsync();

    const calls = fetchMock.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const lastCall = calls[calls.length - 1];
    expect(lastCall).toHaveLength(2);
    const form = lastCall[1]?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get("photo") as Blob).type).toBe("image/png");
    expect(form.get("caption")).toContain("badname");
    expect(form.get("caption")).not.toContain("<");
  });

  it("responds with help text", async () => {
    const timing = vi.spyOn(console, 'info');
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const now = Math.floor(Date.now() / 1000);
    const cmd = {
      message: {
        message_id: 1,
        text: "/help",
        chat: { id: 1 },
        from: { id: 2, username: "u" },
        date: now,
      },
    };
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(timing).toHaveBeenCalledWith('telegram_command_timing', {
      command: 'help', ingressMs: expect.any(Number), directoryMs: expect.any(Number),
      observationMs: expect.any(Number),
      route: 'standard', completed: true, setupMs: expect.any(Number),
      handlerMs: expect.any(Number), telegramMs: expect.any(Number), totalMs: expect.any(Number),
    });
    const calls = fetchMock.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const lastCall = calls[calls.length - 1];
    expect(lastCall).toHaveLength(2);
    expect(lastCall[0]).toContain("/sendMessage");
    const text = JSON.parse(lastCall[1]?.body as string).text;
    expect(text).toContain("/summary");
  });

  it("dispatches /start while message storage is pending and reports its breakdown", async () => {
    const timing = vi.spyOn(console, 'info');
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/sendMessage")) {
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      if (url.includes("/getMyCommands")) {
        return Response.json({ ok: true, result: [{ command: "dashboard", description: "x" }] });
      }
      if (url.includes("/getMyDescription")) {
        return Response.json({ ok: true, result: { description: "x" } });
      }
      if (url.includes("/getMyShortDescription")) {
        return Response.json({ ok: true, result: { short_description: "x" } });
      }
      return Response.json({ ok: true, result: true });
    });
    let releaseStorage!: () => void;
    const storageGate = new Promise<void>((resolve) => { releaseStorage = resolve; });
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({
        fetch: vi.fn(async (url: string) => {
          if (url === "https://do/inc") {
            await storageGate;
            return Response.json({
              ok: true, sequence: 1, generation: "g", d1Ms: 17, profileWritten: true,
            });
          }
          return new Response("not found", { status: 404 });
        }),
      })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start",
          chat: { id: 2, type: "private" },
          from: { id: 2, username: "u" },
          date: now,
        },
      }),
    });
    const pending = worker.fetch(req, env, ctx);
    try {
      await vi.waitFor(() => {
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/sendMessage"))).toBe(true);
      }, { timeout: 1000 });
      const timingCalls = () => timing.mock.calls.filter(([name]) => name === "telegram_command_timing");
      expect(timingCalls()).toHaveLength(0);
    } finally {
      releaseStorage();
    }
    expect((await pending).status).toBe(200);
    await waitForAllAsync();

    expect(timing).toHaveBeenCalledWith("telegram_command_timing", expect.objectContaining({
      command: "start",
      route: "standard",
      completed: true,
      ingressMs: expect.any(Number),
      directoryMs: expect.any(Number),
      observationMs: expect.any(Number),
      historyMs: expect.any(Number),
      countersDoMs: expect.any(Number),
      d1Ms: 17,
      storageMs: expect.any(Number),
      telegramMs: expect.any(Number),
      setupMs: expect.any(Number),
      handlerMs: expect.any(Number),
      totalMs: expect.any(Number),
    }));
  });

  it("does not run the directory profile upsert for a counted command", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getMyCommands")) return Response.json({ ok: true, result: [] });
      if (url.includes("/getMyDescription")) {
        return Response.json({ ok: true, result: { description: "x" } });
      }
      if (url.includes("/getMyShortDescription")) {
        return Response.json({ ok: true, result: { short_description: "x" } });
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    const prepare = vi.spyOn(d1.db, "prepare");
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start@test_bot",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    const directoryUpserts = prepare.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO stats_chat_user_profile") && String(sql).includes("json_each"));
    expect(directoryUpserts).toHaveLength(0);
    expect(d1.rows("SELECT username FROM stats_chat_user_profile WHERE chat_id = -101 AND user_id = 701"))
      .toEqual([{ username: "alice" }]);
  });

  it("keeps a group /start for another bot unanswered while still recording the message", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json({ ok: true, result: true }),
    );
    const counterFetch = vi.fn(async (url: string) => url === "https://do/inc"
      ? Response.json({ ok: true, sequence: 1, generation: "g", d1Ms: 0, profileWritten: true })
      : new Response("not found", { status: 404 }));
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({ fetch: counterFetch })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start@other_bot",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(counterFetch.mock.calls.filter(([url]) => url === "https://do/inc")).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/sendMessage"))).toBe(false);
  });

  it("answers a group /start addressed to this bot", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getMyCommands")) return Response.json({ ok: true, result: [] });
      if (url.includes("/getMyDescription")) {
        return Response.json({ ok: true, result: { description: "x" } });
      }
      if (url.includes("/getMyShortDescription")) {
        return Response.json({ ok: true, result: { short_description: "x" } });
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    const counterFetch = vi.fn(async (url: string) => url === "https://do/inc"
      ? Response.json({ ok: true, sequence: 1, generation: "g", d1Ms: 0, profileWritten: true })
      : new Response("not found", { status: 404 }));
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({ fetch: counterFetch })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start@test_bot",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(counterFetch.mock.calls.filter(([url]) => url === "https://do/inc")).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/sendMessage"))).toBe(true);
  });

  it("writes the directory profile when CountersDO fails for a command", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getMyCommands")) return Response.json({ ok: true, result: [] });
      if (url.includes("/getMyDescription")) {
        return Response.json({ ok: true, result: { description: "x" } });
      }
      if (url.includes("/getMyShortDescription")) {
        return Response.json({ ok: true, result: { short_description: "x" } });
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    const counterFetch = vi.fn(async () => {
      throw new Error("CountersDO unavailable");
    });
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({ fetch: counterFetch })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start@test_bot",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(counterFetch).toHaveBeenCalledTimes(1);
    expect(d1.rows("SELECT username FROM stats_chat_user_profile WHERE chat_id = -101 AND user_id = 701"))
      .toEqual([{ username: "alice" }]);
  });

  it("writes the directory profile when CountersDO cannot confirm the profile write", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getMyCommands")) return Response.json({ ok: true, result: [] });
      if (url.includes("/getMyDescription")) {
        return Response.json({ ok: true, result: { description: "x" } });
      }
      if (url.includes("/getMyShortDescription")) {
        return Response.json({ ok: true, result: { short_description: "x" } });
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    const counterFetch = vi.fn(async (url: string) => url === "https://do/inc"
      ? Response.json({
          ok: true, sequence: 1, generation: "g", d1Ms: 5, profileWritten: false,
        })
      : new Response("ok"));
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({ fetch: counterFetch })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start@test_bot",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(counterFetch.mock.calls.filter(([url]) => url === "https://do/inc")).toHaveLength(1);
    expect(d1.rows("SELECT username FROM stats_chat_user_profile WHERE chat_id = -101 AND user_id = 701"))
      .toEqual([{ username: "alice" }]);
  });

  it("keeps the directory profile write for an achievement-handled command", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getChatMember")) {
        return Response.json({ ok: true, result: { status: "member" } });
      }
      if (url.includes("/sendMessage")) {
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      return Response.json({ ok: true, result: true });
    });
    const counterFetch = vi.fn(async () => Response.json({ ok: true }));
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({ fetch: counterFetch })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/profile",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);
    await waitForAllAsync();

    expect(counterFetch).not.toHaveBeenCalled();
    expect(d1.rows("SELECT username FROM stats_chat_user_profile WHERE chat_id = -101 AND user_id = 701"))
      .toEqual([{ username: "alice" }]);
  });

  it("settles and logs timing for an invisible /start command", async () => {
    const timing = vi.spyOn(console, "info");
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getMyCommands")) return Response.json({ ok: true, result: [] });
      if (url.includes("/getMyDescription")) {
        return Response.json({ ok: true, result: { description: "x" } });
      }
      if (url.includes("/getMyShortDescription")) {
        return Response.json({ ok: true, result: { short_description: "x" } });
      }
      if (url.includes("/sendMessage")) {
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      return Response.json({ ok: true, result: true });
    });
    const counterFetch = vi.fn(async () => Response.json({ ok: true }));
    env.COUNTERS_DO = {
      idFromName: vi.fn(() => ({ toString: () => "test-id" })),
      get: vi.fn(() => ({ fetch: counterFetch })),
    } as any;
    const now = Math.floor(Date.now() / 1000);
    const req = new Request("http://localhost/tg/t/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "s",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          message_id: 1,
          text: "/start@test_bot",
          chat: { id: -101, type: "supergroup" },
          from: { id: 701, username: "alice" },
          date: now,
          ephemeral_message_id: 55,
        },
      }),
    });
    const response = await worker.fetch(req, env, ctx);
    expect(response.status).toBe(200);

    const pending = tasks.splice(0);
    let settled = false;
    await Promise.race([
      Promise.allSettled(pending).then(() => { settled = true; }),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
    expect(settled).toBe(true);
    expect(counterFetch).not.toHaveBeenCalled();
    expect(timing).toHaveBeenCalledWith("telegram_command_timing", expect.objectContaining({
      command: "start", route: "standard", completed: true,
    }));
  });
});

describe("criminal analyze-test", () => {
  it("forwards payload source timestamp to the analyzer", async () => {
    const payload = {
      text: "Призываю к насилию против определенной группы людей",
      chatId: 12345,
      userId: 67890,
      messageId: 111,
      username: "testuser",
      day: "2023-11-14",
      ts: 1700000000,
    };

    const response = await worker.fetch(
      new Request("http://localhost/api/criminal/analyze-test?key=s", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(lastAnalyzerRequest).not.toBeNull();
    expect(lastAnalyzerRequest.ts).toBe(1700000000);
    expect(lastAnalyzerRequest.day).toBe("2023-11-14");
  });

  it("omits ts when payload has no source timestamp", async () => {
    const payload = {
      text: "Призываю к насилию против определенной группы людей",
      chatId: 12345,
      userId: 67890,
      messageId: 111,
    };

    const response = await worker.fetch(
      new Request("http://localhost/api/criminal/analyze-test?key=s", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(lastAnalyzerRequest).not.toBeNull();
    expect(lastAnalyzerRequest.ts).toBeUndefined();
  });

  it("omits ts when payload ts is a coercible boolean", async () => {
    const payload = {
      text: "Призываю к насилию против определенной группы людей",
      chatId: 12345,
      userId: 67890,
      messageId: 111,
      ts: true,
    };

    const response = await worker.fetch(
      new Request("http://localhost/api/criminal/analyze-test?key=s", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(lastAnalyzerRequest).not.toBeNull();
    expect(lastAnalyzerRequest.ts).toBeUndefined();
  });

  it("omits ts when payload ts is a numeric string", async () => {
    const payload = {
      text: "Призываю к насилию против определенной группы людей",
      chatId: 12345,
      userId: 67890,
      messageId: 111,
      ts: "1700000000",
    };

    const response = await worker.fetch(
      new Request("http://localhost/api/criminal/analyze-test?key=s", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(lastAnalyzerRequest).not.toBeNull();
    expect(lastAnalyzerRequest.ts).toBeUndefined();
  });
});

describe("cron", () => {
  it("scans for Wrapped only in the daily 01:00 UTC slot", async () => {
    const scans: number[] = [];
    for (const time of ["00:55", "01:00", "01:05", "02:00"]) {
      const db = makeEmptyD1();
      const scheduledTime = Date.parse("2026-12-18T" + time + ":00Z");
      await worker.scheduled({ scheduledTime, cron: "*/5 * * * *" } as any,
        { ...env, DB: db, ENABLE_ACTIVITY_TRACKING: "false" }, ctx);
      scans.push(db.prepare.mock.calls.filter(call => String(call).includes("HAVING SUM(message_count)")).length);
    }
    expect(scans).toEqual([0, 1, 0, 0]);
  });

  it("runs daily summary on the exact daily cron", async () => {
    const spy = vi
      .spyOn(await import("../src/features/stats/stats"), "dailySummary")
      .mockResolvedValue(undefined);
    const event = {
      scheduledTime: Date.now(),
      cron: "59 23 * * *",
      noRetry: () => { },
      waitUntil: () => { },
    } as any;
    await worker.scheduled(event, { ...env, ENABLE_SUMMARY: true }, ctx);
    expect(spy).toHaveBeenCalled();
  });

  it("no-ops safely on an unknown cron without summary or backfill", async () => {
    const { BACKFILL_CRON } = await import("../src/features/stats/daily-backfill");
    const backfillSpy = vi
      .spyOn(await import("../src/features/stats/daily-backfill"), "runDailyAggregateBackfill")
      .mockResolvedValue({
        phase: "base",
        done: false,
        keysProcessed: 0,
        keysSkipped: 0,
        statements: 0,
        coverageCompleted: 0,
        coverageDeferred: 0,
        leaseBlocked: false,
        errorCode: null,
      } as any);
    const summarySpy = vi
      .spyOn(await import("../src/features/stats/stats"), "dailySummary")
      .mockResolvedValue(undefined);

    const event = {
      scheduledTime: Date.now(),
      cron: "0 0 * * *",
      noRetry: () => { },
      waitUntil: () => { },
    } as any;
    await worker.scheduled(event, env, ctx);

    expect(backfillSpy).not.toHaveBeenCalled();
    expect(summarySpy).not.toHaveBeenCalled();
  });

  it("runs only the aggregate backfill on the temporary backfill cron", async () => {
    const { BACKFILL_CRON } = await import("../src/features/stats/daily-backfill");
    const backfillSpy = vi
      .spyOn(await import("../src/features/stats/daily-backfill"), "runDailyAggregateBackfill")
      .mockResolvedValue({
        phase: "base",
        done: false,
        keysProcessed: 1,
        keysSkipped: 0,
        statements: 1,
        coverageCompleted: 0,
        coverageDeferred: 0,
        leaseBlocked: false,
        errorCode: null,
      } as any);
    const summarySpy = vi
      .spyOn(await import("../src/features/stats/stats"), "dailySummary")
      .mockResolvedValue(undefined);

    const event = {
      scheduledTime: Date.now(),
      cron: BACKFILL_CRON,
      noRetry: () => { },
      waitUntil: () => { },
    } as any;
    await worker.scheduled(event, env, ctx);

    expect(backfillSpy).toHaveBeenCalledTimes(1);
    expect(summarySpy).not.toHaveBeenCalled();
  });

  it("logs only a safe error class/code when the backfill throws", async () => {
    const { BACKFILL_CRON } = await import("../src/features/stats/daily-backfill");
    const backfillSpy = vi
      .spyOn(await import("../src/features/stats/daily-backfill"), "runDailyAggregateBackfill")
      .mockRejectedValue(
        new Error("SELECT * FROM activity WHERE chat_id = 42 AND day = '2026-08-27' SECRET"),
      );
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const event = {
      scheduledTime: Date.now(),
      cron: BACKFILL_CRON,
      noRetry: () => { },
      waitUntil: () => { },
    } as any;
    await worker.scheduled(event, env, ctx);

    expect(backfillSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrorSpy.mock.calls);
    // The raw error message, SQL, and identity must never reach the log.
    expect(logged).not.toContain("SELECT * FROM activity");
    expect(logged).not.toContain("chat_id = 42");
    expect(logged).not.toContain("2026-08-27");
    expect(logged).not.toContain("SECRET");
    // Only a safe class name and message are emitted.
    expect(logged).toContain("Daily aggregate backfill failed");
  });

  it("does not run the backfill on the regular cleanup cron", async () => {
    const backfillSpy = vi
      .spyOn(await import("../src/features/stats/daily-backfill"), "runDailyAggregateBackfill")
      .mockResolvedValue({
        phase: "done",
        done: true,
        keysProcessed: 0,
        keysSkipped: 0,
        statements: 0,
        coverageCompleted: 0,
        coverageDeferred: 0,
        leaseBlocked: false,
        errorCode: null,
      } as any);
    const summarySpy = vi
      .spyOn(await import("../src/features/stats/stats"), "dailySummary")
      .mockResolvedValue(undefined);

    const event = {
      scheduledTime: Date.now(),
      cron: "59 23 * * *",
      noRetry: () => { },
      waitUntil: () => { },
    } as any;
    await worker.scheduled(event, { ...env, ENABLE_SUMMARY: true }, ctx);

    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(backfillSpy).not.toHaveBeenCalled();
  });
});
