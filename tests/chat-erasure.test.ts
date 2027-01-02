import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { D1Database } from '@cloudflare/workers-types';
import { createKVBindings } from './helpers/miniflare-kv';
import { createRealD1, type RealD1 } from './helpers/real-d1';
import { withRealCountersDO } from './helpers/real-counters-do';
import {
  CHAT_SCOPED_TABLES,
  KV_OPS_PER_RUN,
  continueChatErasures,
  eraseChat,
  eraseChatD1Rows,
} from '../src/features/privacy/chat-erasure';

vi.mock('../src/core/telegram', () => ({ sendMessage: vi.fn().mockResolvedValue('1') }));
vi.mock('../src/api/admin-chats', () => ({ isTelegramUserChatAdmin: vi.fn() }));

import { sendMessage } from '../src/core/telegram';
import { isTelegramUserChatAdmin } from '../src/api/admin-chats';
import { handleForgetChatCommand } from '../src/features/privacy/forget-chat-command';

const CHAT = -1001234;
const OTHER = -1009999;
const SOLO_USER = 11;
const SHARED_USER = 12;
const NOW = Date.parse('2026-12-01T12:00:00Z');

/** Maintained independently of the implementation: every migrated table with a chat_id column. */
function tablesWithChatId(d1: RealD1): string[] {
  return d1.rows<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table'
       AND name NOT IN ('chat_erasure_jobs') AND name NOT LIKE 'sqlite_%'`,
  ).map((row) => row.name)
    .filter((table) => d1.rows<{ name: string }>(`PRAGMA table_info(${table})`).some((c) => c.name === 'chat_id'))
    .sort();
}

const HISTORY_KEYS = (chat: number) => [
  `msg:${chat}:1700000000:1`, `msg_day:${chat}:2026-12-01`, `msg_day_meta:${chat}:2026-12-01`,
  `msg_day_shard:${chat}:2026-12-01:0`, `notification_stats:${chat}:daily`,
  `admin_chat:${chat}`, `notification_settings:${chat}`, `shadow_eval:v1:2026-11-30:${chat}:e1:input`,
];
const COUNTERS_KEYS = (chat: number) => [
  'stats', 'stats_v2', 'word_stats_v2', 'media_stats_v2', 'media_duration_v2', 'activity',
  'activity_hour', 'activity_time_bucket', 'profanity', 'profanity_words', 'profanity_word_users',
  'criminal', 'criminal_severity', 'last_message',
].map((prefix) => `${prefix}:${chat}:2026-01-01:${SHARED_USER}`);

const scheduledId = (chat: number) => `daily_summary-${chat}-1764547200000-abc123`;

/** Inserts one row with the given chat id, filling every required column. */
function seedTable(d1: RealD1, table: string, chatId: number, userId: number) {
  const columns = d1.rows<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>(
    `PRAGMA table_info(${table})`,
  ).filter((column) => column.notnull || column.pk || column.name === 'chat_id');
  const values = columns.map((column) => {
    if (column.name === 'chat_id') return chatId;
    if (column.name.endsWith('user_id') || column.name === 'user_id') return userId;
    if (column.name === 'id') return null;
    if (table === 'dashboard_usage_daily' && column.name === 'section') return 'overview';
    if (table === 'dashboard_usage_daily' && column.name === 'role') return 'member';
    if (column.name === 'severity') return 5;
    if (column.name === 'confidence') return 0.5;
    if (column.name === 'source_type') return 'other';
    if (/INT/i.test(column.type)) return 1;
    if (/REAL/i.test(column.type)) return 0.5;
    return column.name.includes('json') ? '[]' : 'sentinel-text';
  });
  d1.sqlite.prepare(
    `INSERT INTO ${table} (${columns.map((c) => c.name).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...values);
}

function count(d1: RealD1, table: string, chatId: number): number {
  return d1.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE chat_id = ?`, [chatId])[0].n;
}

function durableNamespace(calls: string[]) {
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get: (id: { toString(): string }) => ({
      fetch: async (url: string) => {
        calls.push(`${id.toString()} ${new URL(url).pathname}`);
        return Response.json({ ok: true });
      },
    }),
  };
}

let bindings: Awaited<ReturnType<typeof createKVBindings>>;
let d1: RealD1;
let env: any;
let dayBlockCalls: string[];
let analyzerCalls: string[];

beforeEach(async () => {
  vi.clearAllMocks();
  bindings = await createKVBindings();
  d1 = createRealD1();
  dayBlockCalls = [];
  analyzerCalls = [];
  env = withRealCountersDO({
    DB: d1.db,
    HISTORY: bindings.history,
    COUNTERS: bindings.counters,
    RAW_MESSAGE_RETENTION_DAYS: '7',
    DAY_BLOCK_MANAGER_DO: durableNamespace(dayBlockCalls),
    CRIMINAL_CODE_ANALYZER_DO: durableNamespace(analyzerCalls),
  });
});

afterEach(async () => {
  await bindings.mf.dispose();
});

async function seedEverything() {
  for (const table of CHAT_SCOPED_TABLES) {
    seedTable(d1, table, CHAT, table === 'stats_chat_user_profile' ? SOLO_USER : SHARED_USER);
    seedTable(d1, table, OTHER, SHARED_USER);
  }
  seedTable(d1, 'stats_chat_user_profile', CHAT, SHARED_USER);
  d1.sqlite.prepare('INSERT INTO stats_user_profile (user_id, username, last_seen_ts) VALUES (?, ?, 1), (?, ?, 1)')
    .run(SOLO_USER, 'solo', SHARED_USER, 'shared');
  for (const chat of [CHAT, OTHER]) {
    for (const key of HISTORY_KEYS(chat)) await bindings.history.put(key, 'sentinel-text');
    for (const key of COUNTERS_KEYS(chat)) await bindings.counters.put(key, '3');
  }
  await bindings.history.put('notification_chat_list', JSON.stringify([String(CHAT), String(OTHER)]));
  for (const chat of [CHAT, OTHER]) {
    // Malformed records must go too: erasure matches the key, not the parsed body.
    await bindings.history.put(`scheduled_notification:${scheduledId(chat)}`, 'not json');
  }
  await bindings.history.put('scheduled_notifications_list',
    JSON.stringify([scheduledId(CHAT), scheduledId(OTHER)]));
  // A longer chat id sharing the prefix must survive.
  await bindings.history.put(`admin_chat:${CHAT}5`, '{}');
  for (const chat of [CHAT, OTHER]) {
    d1.sqlite.prepare('INSERT INTO app_settings (scope, settings_json) VALUES (?, ?)')
      .run(`start_source:${chat}`, '{"first":"landing","firstAt":1,"last":"landing","lastAt":1}');
  }
}

describe('eraseChat', () => {
  it('covers every D1 table that has a chat_id column', () => {
    expect([...CHAT_SCOPED_TABLES].sort()).toEqual(tablesWithChatId(d1));
  });

  it('erases a chat whose schema predates the media breakdown table', async () => {
    await seedEverything();
    d1.sqlite.exec('DROP TABLE stats_daily_media_kind');

    const report = await eraseChat(env, CHAT, NOW);

    expect(report.complete).toBe(true);
    for (const table of CHAT_SCOPED_TABLES.filter((t) => t !== 'stats_daily_media_kind')) {
      expect({ table, rows: count(d1, table, CHAT) }).toEqual({ table, rows: 0 });
    }
    expect(await bindings.history.get(`msg:${CHAT}:1700000000:1`)).toBeNull();
  });

  it('erases a chat while the dashboard usage migration is still pending', async () => {
    await seedEverything();
    d1.sqlite.exec('DROP TABLE dashboard_usage_daily');
    const report = await eraseChat(env, CHAT, NOW);
    expect(report.complete).toBe(true);
    for (const table of CHAT_SCOPED_TABLES.filter(t => t !== 'dashboard_usage_daily')) {
      expect(count(d1, table, CHAT)).toBe(0);
    }
  });

  it('erases breakdown rows that appear when migration 0037 lands during the fallback', async () => {
    await seedEverything();
    d1.sqlite.exec('DROP TABLE stats_daily_media_kind');
    const base = d1.db;
    let intercepted = false;
    const racing = {
      prepare: (sql: string) => base.prepare(sql),
      batch: async (statements: any[]) => {
        if (!intercepted) {
          intercepted = true;
          // Simulate the migration landing with a row right before the first batch fails.
          d1.sqlite.exec(readFileSync(
            fileURLToPath(new URL('../migrations/0037_stats_daily_media_kind.sql', import.meta.url).href),
            'utf8',
          ));
          seedTable(d1, 'stats_daily_media_kind', CHAT, SHARED_USER);
          seedTable(d1, 'stats_daily_media_kind', OTHER, SHARED_USER);
          throw new Error('D1_ERROR: no such table: main.stats_daily_media_kind: SQLITE_ERROR');
        }
        return base.batch(statements);
      },
    } as unknown as D1Database;

    const expectedRows = CHAT_SCOPED_TABLES
      .filter((table) => table !== 'stats_daily_media_kind')
      .reduce((sum, table) => sum + count(d1, table, CHAT), 0)
      + 1 // stats_daily_media_kind row seeded for CHAT in the racing batch
      + 1 // solo stats_user_profile row
      + 1; // start_source app_settings row
    const erased = await eraseChatD1Rows(racing, CHAT);

    expect(erased).toBe(expectedRows);
    expect(count(d1, 'stats_daily_media_kind', CHAT)).toBe(0);
    expect(count(d1, 'stats_daily_media_kind', OTHER)).toBe(1);
    expect(count(d1, 'stats_daily_user', CHAT)).toBe(0);
  });

  it('removes every D1 table, KV key and durable state for one chat only', async () => {
    await seedEverything();
    // Warm the counters DO cache so an old total would otherwise be re-written.
    await env.COUNTERS_DO.get(env.COUNTERS_DO.idFromName(String(CHAT))).fetch('https://do/inc', {
      method: 'POST',
      body: JSON.stringify({ chatId: CHAT, userId: SHARED_USER, username: 'shared', day: '2026-12-01' }),
    });

    const report = await eraseChat(env, CHAT, NOW);

    expect(report.complete).toBe(true);
    for (const table of CHAT_SCOPED_TABLES) {
      expect({ table, rows: count(d1, table, CHAT) }).toEqual({ table, rows: 0 });
      // Triggers may add derived rows; the other chat just must keep its data.
      expect({ table, kept: count(d1, table, OTHER) > 0 }).toEqual({ table, kept: true });
    }
    expect(d1.rows('SELECT user_id FROM stats_user_profile ORDER BY user_id')).toEqual([{ user_id: SHARED_USER }]);
    for (const key of [...HISTORY_KEYS(CHAT), ...COUNTERS_KEYS(CHAT)]) {
      const store = HISTORY_KEYS(CHAT).includes(key) ? bindings.history : bindings.counters;
      expect({ key, value: await store.get(key) }).toEqual({ key, value: null });
    }
    for (const key of HISTORY_KEYS(OTHER)) expect({ key, kept: (await bindings.history.get(key)) !== null }).toEqual({ key, kept: true });
    for (const key of COUNTERS_KEYS(OTHER)) expect({ key, kept: (await bindings.counters.get(key)) !== null }).toEqual({ key, kept: true });
    expect(await bindings.history.get(`admin_chat:${CHAT}5`)).not.toBeNull();
    expect(JSON.parse((await bindings.history.get('notification_chat_list'))!)).toEqual([String(OTHER)]);
    expect(await bindings.history.get(`scheduled_notification:${scheduledId(CHAT)}`)).toBeNull();
    expect(await bindings.history.get(`scheduled_notification:${scheduledId(OTHER)}`)).not.toBeNull();
    expect(JSON.parse((await bindings.history.get('scheduled_notifications_list'))!)).toEqual([scheduledId(OTHER)]);
    expect(analyzerCalls).toEqual([`${CHAT} /forget`]);
    expect(dayBlockCalls).toContain(`dayblock:${CHAT}:2026-12-01`.concat(' /cleanup'));
    expect(dayBlockCalls).toContain(`dayblock:${CHAT}:2026-11-23`.concat(' /cleanup'));
    expect(d1.rows('SELECT * FROM chat_erasure_jobs')).toEqual([]);
    expect(d1.rows("SELECT scope FROM app_settings WHERE scope LIKE 'start_source:%'"))
      .toEqual([{ scope: `start_source:${OTHER}` }]);

    // The next increment starts from zero instead of resurrecting cached totals.
    await env.COUNTERS_DO.get(env.COUNTERS_DO.idFromName(String(CHAT))).fetch('https://do/inc', {
      method: 'POST',
      body: JSON.stringify({ chatId: CHAT, userId: SHARED_USER, username: 'shared', day: '2026-12-01' }),
    });
    expect(d1.rows('SELECT message_count FROM stats_daily_user WHERE chat_id = ?', [CHAT]))
      .toEqual([{ message_count: 1 }]);
  });

  it('is idempotent', async () => {
    await seedEverything();
    await eraseChat(env, CHAT, NOW);
    const again = await eraseChat(env, CHAT, NOW);
    expect(again).toEqual({ d1Rows: 0, kvKeys: 0, complete: true });
  });

  it('continues KV cleanup from the cron when one run is not enough', async () => {
    const total = KV_OPS_PER_RUN + 50;
    // Bound setup connections to Miniflare while still exceeding the cleanup budget.
    const batchSize = 25;
    for (let start = 0; start < total; start += batchSize) {
      const length = Math.min(batchSize, total - start);
      await Promise.all(Array.from({ length }, (_, offset) => {
        const i = start + offset;
        return bindings.history.put(`msg:${CHAT}:${1700000000 + i}:${i}`, 'x');
      }));
    }

    const first = await eraseChat(env, CHAT, NOW);
    expect(first.complete).toBe(false);
    expect(d1.rows('SELECT chat_id, durable_done FROM chat_erasure_jobs'))
      .toEqual([{ chat_id: CHAT, durable_done: 1 }]);
    // A newer request replaces the generation: the older run can no longer close it.
    const before = d1.rows<{ generation: string }>('SELECT generation FROM chat_erasure_jobs')[0].generation;
    expect(before).toMatch(/^[0-9a-f-]{36}$/);

    expect(await continueChatErasures(env, NOW)).toBe(true);
    expect((await bindings.history.list({ prefix: `msg:${CHAT}:` })).keys).toHaveLength(0);
    expect(d1.rows('SELECT * FROM chat_erasure_jobs')).toEqual([]);
  });

  it('retries durable state when the first attempt failed part-way', async () => {
    await seedEverything();
    env.CRIMINAL_CODE_ANALYZER_DO = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('error', { status: 500 }) }),
    };
    await expect(eraseChat(env, CHAT, NOW)).rejects.toThrow('durable object /forget failed');
    expect(count(d1, 'stats_daily_user', CHAT)).toBe(1);
    expect(d1.rows('SELECT durable_done FROM chat_erasure_jobs')).toEqual([{ durable_done: 0 }]);

    env.CRIMINAL_CODE_ANALYZER_DO = durableNamespace(analyzerCalls);
    expect(await continueChatErasures(env, NOW)).toBe(true);
    expect(count(d1, 'stats_daily_user', CHAT)).toBe(0);
  });
});

describe('eraseChat notifications', () => {
  it('keeps the job pending when the notification index cannot be read', async () => {
    await seedEverything();
    const history = env.HISTORY;
    env.HISTORY = new Proxy(history, {
      get(target, prop) {
        if (prop === 'get') {
          return (key: string, ...rest: unknown[]) => key === 'scheduled_notifications_list'
            ? Promise.reject(new Error('kv unavailable'))
            : (target.get as any)(key, ...rest);
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(eraseChat(env, CHAT, NOW)).rejects.toThrow('kv unavailable');
    expect(d1.rows('SELECT durable_done FROM chat_erasure_jobs')).toEqual([{ durable_done: 1 }]);

    env.HISTORY = history;
    expect(await continueChatErasures(env, NOW)).toBe(true);
    expect(JSON.parse((await bindings.history.get('scheduled_notifications_list'))!)).toEqual([scheduledId(OTHER)]);
    expect(await bindings.history.get(`notification_settings:${CHAT}`)).toBeNull();
  });
});

describe('/forget_chat', () => {
  const groupMessage = (args = '') => ({
    chat: { id: CHAT, type: 'supergroup' },
    from: { id: SHARED_USER },
    text: `/forget_chat ${args}`.trim(),
  });

  it('refuses members who are not chat admins and erases nothing', async () => {
    await seedEverything();
    vi.mocked(isTelegramUserChatAdmin).mockResolvedValue(false);
    await handleForgetChatCommand(env, groupMessage('confirm'), ['confirm']);
    expect(sendMessage).toHaveBeenCalledWith(env, CHAT, 'Удалить данные чата может только администратор чата');
    expect(count(d1, 'stats_daily_user', CHAT)).toBe(1);
  });

  it('explains what will be deleted before an admin confirms', async () => {
    await seedEverything();
    vi.mocked(isTelegramUserChatAdmin).mockResolvedValue(true);
    await handleForgetChatCommand(env, groupMessage(), []);
    expect(vi.mocked(sendMessage).mock.calls[0][2]).toContain('/forget_chat confirm');
    expect(count(d1, 'stats_daily_user', CHAT)).toBe(1);
  });

  it('erases after confirmation and reports counts without content', async () => {
    await seedEverything();
    vi.mocked(isTelegramUserChatAdmin).mockResolvedValue(true);
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'debug'), vi.spyOn(console, 'info')];
    await handleForgetChatCommand(env, groupMessage('confirm'), ['confirm']);
    expect(count(d1, 'stats_daily_user', CHAT)).toBe(0);
    expect(vi.mocked(sendMessage).mock.calls[0][2]).toMatch(/^Данные чата удалены: \d+ записей в базе, \d+ ключей/);
    const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    expect(logged).not.toContain('sentinel-text');
    expect(logged).not.toContain(String(CHAT));
  });

  it('lets the owner of a private dialog erase it without a Telegram lookup', async () => {
    const msg = { chat: { id: 77, type: 'private' }, from: { id: 77 }, text: '/forget_chat confirm' };
    await handleForgetChatCommand(env, msg, ['confirm']);
    expect(isTelegramUserChatAdmin).not.toHaveBeenCalled();
    expect(vi.mocked(sendMessage).mock.calls[0][2]).toMatch(/^Данные чата удалены/);
  });
});
