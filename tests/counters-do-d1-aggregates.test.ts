import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { D1Database } from '@cloudflare/workers-types';
import { CountersDO } from '../src/durable-objects/counters-do';
import { isIntegrityClean } from '../src/features/stats/pipeline-progress';
import { writeActivityAggregates } from '../src/features/stats/d1-aggregate-writer';
import {
  isMissingMediaCountColumnError,
  isMissingMediaKindTableError,
} from '../src/features/stats/d1-counter-reader';
import { createRealD1 as createSqliteD1 } from './helpers/real-d1';

/**
 * CountersDO aggregate write tests. Uses a real in-memory SQLite database (via
 * better-sqlite3) with the actual migration DDL applied, so upsert/MAX/CHECK
 * semantics are the real ones. CountersDO is exercised through its public
 * fetch() endpoints; D1 is the only counter store.
 */

type Sqlite = Database.Database;
type SQLInputValue = null | number | bigint | string | Uint8Array;


interface PreparedStatementLogEntry {
  sql: string;
  params: unknown[];
}

class FakeD1Statement {
  constructor(
    private readonly owner: FakeD1Database,
    readonly sql: string,
    public params: SQLInputValue[] = [],
  ) {}

  bind(...values: SQLInputValue[]): this {
    this.params = values;
    return this;
  }

  run(): unknown {
    this.owner.logPrepared(this);
    const result = this.owner.sqlite.prepare(this.sql).run(...this.params);
    return { success: true, results: [], meta: { changes: result.changes } };
  }

  all<T = unknown>(): { results: T[]; success: boolean; meta: Record<string, unknown> } {
    this.owner.logPrepared(this);
    if (this.owner.failNextRead) {
      this.owner.failNextRead = false;
      throw new Error('d1 read failed');
    }
    const results = this.owner.sqlite.prepare(this.sql).all(...this.params) as T[];
    return { results, success: true, meta: {} };
  }
}

class FakeD1Database {
  readonly sqlite: Sqlite;
  batchCalls = 0;
  failNextBatch = false;
  failNextRead = false;
  preparedLog: PreparedStatementLogEntry[] = [];

  constructor(sqlite: Sqlite) {
    this.sqlite = sqlite;
  }

  prepare(sql: string): FakeD1Statement {
    return new FakeD1Statement(this, sql);
  }

  logPrepared(stmt: FakeD1Statement): void {
    this.preparedLog.push({ sql: stmt.sql, params: stmt.params });
  }

  async batch(statements: FakeD1Statement[]): Promise<unknown[]> {
    this.batchCalls += 1;
    if (this.failNextBatch) {
      this.failNextBatch = false;
      throw new Error('d1 unavailable');
    }
    this.sqlite.exec('BEGIN');
    try {
      for (const stmt of statements) {
        stmt.run();
      }
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
    return statements.map(() => ({ success: true, results: [], meta: { changes: 1 } }));
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    this.sqlite.exec(sql);
    return { count: 1, duration: 0 };
  }
}

async function createRealD1(
  includeMediaCountMigration = true,
  includeMediaKindMigration = true,
): Promise<{ db: D1Database; harness: FakeD1Database }> {
  const sqlite = new Database(':memory:');
  const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url).href);
  const files = [
    '0002_activity.sql',
    '0003_criminal_code.sql',
    '0004_text_preview.sql',
    '0005_add_article_title.sql',
    '0006_add_subarticle.sql',
    '0007_contextual_criminal_analysis.sql',
    '0013_criminal_violation_canonical_ts.sql',
    '0009_stats_daily_aggregates.sql',
    '0010_stats_backfill_state.sql',
    '0011_stats_chat_user_profile.sql',
    '0012_stats_daily_pipeline_progress.sql',
    '0015_stats_daily_media_max_duration.sql',
    '0017_forward_stats.sql',
    '0025_directory_name_sort.sql',
    '0032_wrapped_snapshots.sql',
    '0033_wrapped_announcement.sql',
    '0034_criminal_violations_chat_message_index.sql',
  ];
  if (includeMediaCountMigration) files.push('0036_stats_daily_media_count.sql');
  if (includeMediaKindMigration) files.push('0037_stats_daily_media_kind.sql');
  for (const file of files) {
    sqlite.exec(readFileSync(join(migrationsDir, file), 'utf8'));
  }
  const harness = new FakeD1Database(sqlite);
  return { db: harness as unknown as D1Database, harness };
}

function rows(sqlite: Sqlite, sql: string, params: SQLInputValue[] = []): any[] {
  return sqlite.prepare(sql).all(...params) as any[];
}

function makeState(storageMap?: Map<string, unknown>) {
  const map = storageMap ?? new Map<string, unknown>();
  return {
    blockConcurrencyWhile: vi.fn((fn: () => Promise<unknown>) => fn()),
    storage: {
      get: vi.fn(async <T>(key: string): Promise<T | undefined> => map.get(key) as T | undefined),
      put: vi.fn(async (key: string, value: unknown) => {
        map.set(key, value);
      }),
      list: vi.fn(async ({ prefix }: { prefix: string }) =>
        new Map([...map].filter(([key]) => key.startsWith(prefix)))),
      delete: vi.fn(async (keys: string[]) => keys.filter((key) => map.delete(key)).length),
    },
  } as any;
}

function makeEnv(db: unknown, stateMap?: Map<string, unknown>) {
  const env = {
    HISTORY: {} as any,
    COUNTERS_DO: {} as any,
    DAY_BLOCK_MANAGER_DO: {} as any,
    CRIMINAL_CODE_ANALYZER_DO: {} as any,
    DB: db,
    AI: {} as any,
    TOKEN: 'test-token',
    SECRET: 'test-secret',
    SUMMARY_MODEL: 'test-model',
    SUMMARY_PROMPT: 'test-prompt',
  };
  return { env: env as any, stateMap };
}

function post(counters: CountersDO, path: string, body: unknown): Promise<Response> {
  return counters.fetch(
    new Request(`https://do.test${path}`, { method: 'POST', body: JSON.stringify(body) }),
  );
}

function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chatId: 123,
    userId: 456,
    username: 'alice',
    day: '2026-05-07',
    wordCount: 4,
    voiceCount: 1,
    voiceDurationSeconds: 5,
    videoNoteCount: 0,
    videoNoteDurationSeconds: 0,
    hour: 13,
    ts: 1000,
    ...overrides,
  };
}

describe('CountersDO D1 aggregate writes', () => {
  let harness: FakeD1Database;
  let counters: CountersDO;
  let doEnv: any;

  beforeEach(async () => {
    const { db, harness: h } = await createRealD1();
    harness = h;
    doEnv = makeEnv(db).env;
    counters = new CountersDO(makeState(), doEnv);
  });

  afterEach(() => {
    harness.sqlite.close();
  });

  it('keeps the longest single voice message and video note per user/day', async () => {
    await post(counters, '/inc', basePayload({ voiceDurationSeconds: 5, ts: 1000 }));
    await post(counters, '/inc', basePayload({ voiceDurationSeconds: 12, ts: 1100 }));
    await post(counters, '/inc', basePayload({ voiceDurationSeconds: 7, ts: 1200 }));
    await post(counters, '/inc', basePayload({ voiceCount: 0, voiceDurationSeconds: 0, videoNoteCount: 1, videoNoteDurationSeconds: 40, ts: 1300 }));
    await post(counters, '/inc', basePayload({ voiceCount: 0, voiceDurationSeconds: 0, ts: 1400 }));

    const user = rows(
      harness.sqlite,
      'SELECT * FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.voice_count).toBe(3);
    expect(user.voice_duration_seconds).toBe(24);
    expect(user.voice_max_duration_seconds).toBe(12);
    expect(user.video_note_max_duration_seconds).toBe(40);
  });

  it('base events write additive aggregates, valid hour/bucket, monotonic last_message_ts and profile', async () => {
    await post(counters, '/inc', basePayload());
    await post(counters, '/inc', basePayload({ wordCount: 2, voiceCount: 0, voiceDurationSeconds: 0, ts: 2000 }));

    // One D1 batch per base event, legacy activity upsert included in the batch.
    expect(harness.batchCalls).toBe(2);
    expect(
      harness.preparedLog.some((entry) => entry.sql.includes('INSERT INTO activity')),
    ).toBe(true);

    const user = rows(
      harness.sqlite,
      'SELECT * FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.message_count).toBe(2);
    expect(user.word_count).toBe(6);
    expect(user.voice_count).toBe(1);
    expect(user.voice_duration_seconds).toBe(5);
    expect(user.video_note_count).toBe(0);
    expect(user.video_note_duration_seconds).toBe(0);
    expect(user.last_message_ts).toBe(2000);

    const hour = rows(
      harness.sqlite,
      'SELECT * FROM stats_daily_hour WHERE chat_id = 123 AND day = ? AND hour = 13',
      ['2026-05-07'],
    )[0];
    expect(hour.message_count).toBe(2);

    const bucket = rows(
      harness.sqlite,
      'SELECT * FROM stats_daily_bucket_user WHERE chat_id = 123 AND day = ? AND bucket = ? AND user_id = 456',
      ['2026-05-07', 'noon'],
    )[0];
    expect(bucket.message_count).toBe(2);

    const profile = rows(harness.sqlite, 'SELECT * FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456')[0];
    expect(profile.username).toBe('alice');
    expect(profile.last_message_ts).toBe(2000);

    const activity = rows(harness.sqlite, 'SELECT * FROM activity WHERE chat_id = 123 AND day = ?', [
      '2026-05-07',
    ])[0];
    expect(activity.count).toBe(2);

    const coverage = rows(
      harness.sqlite,
      'SELECT * FROM stats_daily_coverage WHERE chat_id = 123 AND day = ?',
      ['2026-05-07'],
    )[0];
    expect(coverage.base_status).toBe('live');
    expect(coverage.profanity_status).toBe('none');
    expect(coverage.criminal_status).toBe('none');
    expect(coverage.source).toBe('live');

  });

  it('never regresses persisted timestamps and ignores absent ts', async () => {
    await post(counters, '/inc', basePayload({ ts: 5000 }));
    // Older ts must not regress last_message_ts / profile last_seen_ts.
    await post(counters, '/inc', basePayload({ ts: 1000 }));
    // Absent ts must not clobber either.
    await post(counters, '/inc', basePayload({ ts: undefined }));

    const user = rows(
      harness.sqlite,
      'SELECT last_message_ts FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.last_message_ts).toBe(5000);

    const profile = rows(harness.sqlite, 'SELECT last_message_ts FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456')[0];
    expect(profile.last_message_ts).toBe(5000);
  });

  it('profile username follows the newest message timestamp and category events never regress it', async () => {
    await post(counters, '/inc', basePayload({ ts: 5000, username: 'newer' }));
    // Out-of-order older base event must not regress username or timestamp.
    await post(counters, '/inc', basePayload({ ts: 1000, username: 'older' }));
    // Category-only event (no ts) must not regress username either.
    await post(counters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'older',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'хуй', count: 1 }],
    });

    const profile = rows(
      harness.sqlite,
      'SELECT username, last_message_ts FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456',
    )[0];
    expect(profile.username).toBe('newer');
    expect(profile.last_message_ts).toBe(5000);
  });

  it('category-only events insert a profile conservatively without inventing a timestamp', async () => {
    await post(counters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'хуй', count: 1 }],
    });

    const profile = rows(
      harness.sqlite,
      'SELECT username, last_message_ts FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456',
    )[0];
    expect(profile.username).toBe('testuser');
    expect(profile.last_message_ts).toBeNull();
  });

  it('omits hour/bucket aggregate rows for missing or invalid hour', async () => {
    await post(counters, '/inc', basePayload({ hour: undefined }));
    await post(counters, '/inc', basePayload({ hour: 24 }));
    await post(counters, '/inc', basePayload({ hour: -1 }));
    await post(counters, '/inc', basePayload({ hour: 13.5 }));

    expect(
      rows(harness.sqlite, 'SELECT COUNT(*) AS n FROM stats_daily_hour WHERE chat_id = 123 AND day = ?', [
        '2026-05-07',
      ])[0].n,
    ).toBe(0);
    expect(
      rows(harness.sqlite, 'SELECT COUNT(*) AS n FROM stats_daily_bucket_user WHERE chat_id = 123 AND day = ?', [
        '2026-05-07',
      ])[0].n,
    ).toBe(0);

    const user = rows(
      harness.sqlite,
      'SELECT message_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.message_count).toBe(4);
  });

  it('profanity writes normalized word and user totals without raw text', async () => {
    await post(counters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 3,
      words: [
        { word: 'ЗаЁбал', count: 2 },
        { baseForm: 'пиздец', count: 1 },
      ],
    });
    await post(counters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'заебал', count: 1 }],
    });

    expect(harness.batchCalls).toBe(2);

    const user = rows(
      harness.sqlite,
      'SELECT profanity_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.profanity_count).toBe(4);

    const words = rows(
      harness.sqlite,
      'SELECT word, count FROM stats_daily_profanity_word WHERE chat_id = 123 AND day = ? ORDER BY word',
      ['2026-05-07'],
    );
    expect(words).toEqual([
      { word: 'заебал', count: 3 },
      { word: 'пиздец', count: 1 },
    ]);

    const wordUsers = rows(
      harness.sqlite,
      'SELECT word, user_id, count FROM stats_daily_profanity_word_user WHERE chat_id = 123 AND day = ? ORDER BY word',
      ['2026-05-07'],
    );
    expect(wordUsers).toEqual([
      { word: 'заебал', user_id: 456, count: 3 },
      { word: 'пиздец', user_id: 456, count: 1 },
    ]);

    const profile = rows(harness.sqlite, 'SELECT username FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456')[0];
    expect(profile.username).toBe('testuser');

    const coverage = rows(
      harness.sqlite,
      'SELECT base_status, profanity_status, criminal_status, source, reason_code FROM stats_daily_coverage WHERE chat_id = 123 AND day = ?',
      ['2026-05-07'],
    )[0];
    expect(coverage).toEqual({
      base_status: 'none',
      profanity_status: 'live',
      criminal_status: 'none',
      source: 'live',
      reason_code: null,
    });

  });

  it('criminal writes exact violations length and total severity; empty violations are a zero delta', async () => {
    await post(counters, '/criminal', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [
        { article: '282', severity: 5, count: 1 },
        { article: '319', severity: 2, count: 1 },
      ],
      totalSeverity: 7,
    });
    await post(counters, '/criminal', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [],
      totalSeverity: 0,
    });

    expect(harness.batchCalls).toBe(2);

    const user = rows(
      harness.sqlite,
      'SELECT criminal_count, criminal_severity FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.criminal_count).toBe(2);
    expect(user.criminal_severity).toBe(7);

    const coverage = rows(
      harness.sqlite,
      'SELECT criminal_status FROM stats_daily_coverage WHERE chat_id = 123 AND day = ?',
      ['2026-05-07'],
    )[0];
    expect(coverage.criminal_status).toBe('live');

  });

  it('seeds totals from the current D1 rows when DO storage has none', async () => {
    await post(counters, '/inc', basePayload());
    harness.sqlite
      .prepare(
        `UPDATE stats_daily_user
         SET message_count = 2, word_count = 8, voice_count = 2, voice_duration_seconds = 10
         WHERE chat_id = 123 AND day = ? AND user_id = 456`,
      )
      .run('2026-05-07');
    harness.sqlite
      .prepare('UPDATE stats_daily_hour SET message_count = 2 WHERE chat_id = 123 AND day = ? AND hour = 13')
      .run('2026-05-07');
    harness.sqlite
      .prepare(
        `UPDATE stats_daily_bucket_user SET message_count = 2
         WHERE chat_id = 123 AND day = ? AND bucket = 'noon' AND user_id = 456`,
      )
      .run('2026-05-07');
    harness.sqlite.prepare('UPDATE activity SET count = 2 WHERE chat_id = 123 AND day = ?').run('2026-05-07');

    // A DO with empty storage (e.g. right after deploy) starts from D1.
    await post(new CountersDO(makeState(), doEnv), '/inc', basePayload());
    const base = rows(
      harness.sqlite,
      `SELECT message_count, word_count, voice_count, voice_duration_seconds
       FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456`,
      ['2026-05-07'],
    )[0];
    expect(base).toEqual({
      message_count: 3,
      word_count: 12,
      voice_count: 3,
      voice_duration_seconds: 15,
    });
    expect(rows(harness.sqlite, 'SELECT message_count FROM stats_daily_hour WHERE chat_id = 123 AND day = ? AND hour = 13', ['2026-05-07'])[0].message_count).toBe(3);
    expect(rows(harness.sqlite, `SELECT message_count FROM stats_daily_bucket_user WHERE chat_id = 123 AND day = ? AND bucket = 'noon' AND user_id = 456`, ['2026-05-07'])[0].message_count).toBe(3);
    expect(rows(harness.sqlite, 'SELECT count FROM activity WHERE chat_id = 123 AND day = ?', ['2026-05-07'])[0].count).toBe(3);

    const profanityPayload = {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'заебал', count: 1 }],
    };
    await post(counters, '/profanity', profanityPayload);
    harness.sqlite
      .prepare('UPDATE stats_daily_user SET profanity_count = 2 WHERE chat_id = 123 AND day = ? AND user_id = 456')
      .run('2026-05-07');
    harness.sqlite
      .prepare(`UPDATE stats_daily_profanity_word SET count = 2 WHERE chat_id = 123 AND day = ? AND word = 'заебал'`)
      .run('2026-05-07');
    harness.sqlite
      .prepare(`UPDATE stats_daily_profanity_word_user SET count = 2 WHERE chat_id = 123 AND day = ? AND word = 'заебал' AND user_id = 456`)
      .run('2026-05-07');
    await post(new CountersDO(makeState(), doEnv), '/profanity', profanityPayload);
    expect(rows(harness.sqlite, 'SELECT profanity_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456', ['2026-05-07'])[0].profanity_count).toBe(3);
    expect(rows(harness.sqlite, `SELECT count FROM stats_daily_profanity_word WHERE chat_id = 123 AND day = ? AND word = 'заебал'`, ['2026-05-07'])[0].count).toBe(3);
    expect(rows(harness.sqlite, `SELECT count FROM stats_daily_profanity_word_user WHERE chat_id = 123 AND day = ? AND word = 'заебал' AND user_id = 456`, ['2026-05-07'])[0].count).toBe(3);

    const criminalPayload = {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [{ article: '282', severity: 5, count: 1 }],
      totalSeverity: 5,
    };
    await post(counters, '/criminal', criminalPayload);
    harness.sqlite
      .prepare(
        `UPDATE stats_daily_user SET criminal_count = 2, criminal_severity = 10
         WHERE chat_id = 123 AND day = ? AND user_id = 456`,
      )
      .run('2026-05-07');
    await post(new CountersDO(makeState(), doEnv), '/criminal', criminalPayload);
    const criminal = rows(
      harness.sqlite,
      'SELECT criminal_count, criminal_severity FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(criminal).toEqual({ criminal_count: 3, criminal_severity: 15 });
  });

  it('keeps the delta of a failed D1 write and repairs the row on the next write', async () => {
    await post(counters, '/inc', basePayload({ messageId: 1 }));
    harness.failNextBatch = true;
    expect((await post(counters, '/inc', basePayload({ messageId: 2 }))).status).toBe(200);
    expect(rows(harness.sqlite, 'SELECT message_count FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456')[0].message_count).toBe(1);

    await post(counters, '/inc', basePayload({ messageId: 3 }));

    expect(rows(
      harness.sqlite,
      'SELECT message_count, word_count, voice_count FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456',
    )[0]).toEqual({ message_count: 3, word_count: 12, voice_count: 3 });
    expect(rows(harness.sqlite, 'SELECT count FROM activity WHERE chat_id = 123')[0].count).toBe(3);
    expect(rows(harness.sqlite, 'SELECT message_count FROM stats_daily_hour WHERE chat_id = 123 AND hour = 13')[0].message_count).toBe(3);
  });

  it('a failed seed read leaves no message mapping, so the retry is counted', async () => {
    harness.failNextRead = true;
    expect((await post(counters, '/inc', basePayload({ messageId: 7 }))).status).toBe(500);

    expect((await post(counters, '/inc', basePayload({ messageId: 7 }))).status).toBe(200);
    expect(rows(harness.sqlite, 'SELECT message_count FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456')[0].message_count).toBe(1);
  });

  it('reset clears the running totals together with the D1 rows', async () => {
    await post(counters, '/inc', basePayload());
    await post(counters, '/inc', basePayload());
    await post(counters, '/criminal', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [{ article: '282', severity: 5, count: 1 }],
      totalSeverity: 5,
    });

    expect((await post(counters, '/reset', { chatId: 123, scope: 'criminal' })).status).toBe(200);
    expect(rows(harness.sqlite, 'SELECT message_count, criminal_count FROM stats_daily_user WHERE chat_id = 123')[0])
      .toEqual({ message_count: 2, criminal_count: 0 });

    expect((await post(counters, '/reset', { chatId: 123, scope: 'all' })).status).toBe(200);
    expect(rows(harness.sqlite, 'SELECT * FROM stats_daily_user WHERE chat_id = 123')).toEqual([]);

    await post(counters, '/inc', basePayload());
    expect(rows(harness.sqlite, 'SELECT message_count FROM stats_daily_user WHERE chat_id = 123')[0].message_count).toBe(1);
    expect(rows(harness.sqlite, 'SELECT count FROM activity WHERE chat_id = 123')[0].count).toBe(1);
  });

  it('rejects a reset with an unknown scope', async () => {
    expect((await post(counters, '/reset', { chatId: 123, scope: 'everything' })).status).toBe(400);
  });

  it('keeps request success when D1 batch rejects', async () => {
    const { env } = makeEnv({
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async () => {
        throw new Error('d1 unavailable');
      }),
    });
    const failingCounters = new CountersDO(makeState(), env);

    const inc = await post(failingCounters, '/inc', basePayload());
    expect(inc.status).toBe(200);
    expect((await inc.json() as { profileWritten?: boolean }).profileWritten).toBe(false);
    const profanity = await post(failingCounters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'хуй', count: 1 }],
    });
    expect(profanity.status).toBe(200);
    const criminal = await post(failingCounters, '/criminal', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [{ article: '282', severity: 5, count: 1 }],
      totalSeverity: 5,
    });
    expect(criminal.status).toBe(200);

  });

  it('treats a resolving D1 batch with a per-statement error as a failed write: integrity poisoned, progress unconfirmed', async () => {
    const stateMap = new Map<string, unknown>();
    const resolvingD1 = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async (statements: unknown[]) =>
        statements.map((_, i) =>
          i === 0
            ? { success: false, results: [], meta: {}, error: 'constraint failed' }
            : { success: true, results: [], meta: {} },
        ),
      ),
    };
    const { env } = makeEnv(resolvingD1, stateMap);
    const resolvingCounters = new CountersDO(makeState(stateMap), env);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await post(resolvingCounters, '/inc', basePayload());
      expect(response.status).toBe(200);
      // The batch resolved (no rejection) and still reached the writer's guard.
      expect(resolvingD1.batch).toHaveBeenCalledTimes(1);

      // Result-level error poisons every category stream at the armed sequence;
      // the resolving-but-failed batch never confirmed progress.
      for (const category of ['base', 'profanity', 'criminal']) {
        const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
        expect(state.poisoned).toBe(true);
        expect(state.firstPoisonedSeq).toBe(1);
        expect(state.reason).toBe('d1_write_failed');
      }


      // The failed write is never represented as confirmed progress.
      const snapshot = await post(resolvingCounters, '/pipeline-snapshot', { day: '2026-05-07' });
      expect(snapshot.status).toBe(200);
      const body = await snapshot.json() as {
        categories: { base: { clean: boolean }; profanity: { clean: boolean }; criminal: { clean: boolean } };
      };
      expect(body.categories.base.clean).toBe(false);
      expect(body.categories.profanity.clean).toBe(false);
      expect(body.categories.criminal.clean).toBe(false);

      // Raw D1 error details never leave the writer's generic failure.
      const allOutput = JSON.stringify(consoleErrorSpy.mock.calls);
      expect(allOutput).not.toContain('constraint failed');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('treats a resolving D1 batch with success:false and no error as a failed write: integrity poisoned, progress unconfirmed', async () => {
    const stateMap = new Map<string, unknown>();
    const resolvingD1 = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async (statements: unknown[]) =>
        statements.map((_, i) =>
          i === 0
            ? { success: false, results: [], meta: {} }
            : { success: true, results: [], meta: {} },
        ),
      ),
    };
    const { env } = makeEnv(resolvingD1, stateMap);
    const resolvingCounters = new CountersDO(makeState(stateMap), env);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await post(resolvingCounters, '/inc', basePayload());
      expect(response.status).toBe(200);
      // The batch resolved (no rejection) and still reached the writer's guard.
      expect(resolvingD1.batch).toHaveBeenCalledTimes(1);

      // Result-level `success: false` (no error field) poisons every category
      // stream at the armed sequence; progress was never confirmed.
      for (const category of ['base', 'profanity', 'criminal']) {
        const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
        expect(state.poisoned).toBe(true);
        expect(state.firstPoisonedSeq).toBe(1);
        expect(state.reason).toBe('d1_write_failed');
      }


      // The failed write is never represented as confirmed progress.
      const snapshot = await post(resolvingCounters, '/pipeline-snapshot', { day: '2026-05-07' });
      expect(snapshot.status).toBe(200);
      const body = await snapshot.json() as {
        categories: { base: { clean: boolean }; profanity: { clean: boolean }; criminal: { clean: boolean } };
      };
      expect(body.categories.base.clean).toBe(false);
      expect(body.categories.profanity.clean).toBe(false);
      expect(body.categories.criminal.clean).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('treats a resolving criminal D1 batch with a per-statement error as a failed write: criminal integrity poisoned, progress unconfirmed', async () => {
    const stateMap = new Map<string, unknown>();
    const resolvingD1 = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async (statements: unknown[]) =>
        statements.map((_, i) =>
          i === 0
            ? { success: false, results: [], meta: {}, error: 'constraint failed' }
            : { success: true, results: [], meta: {} },
        ),
      ),
    };
    const { env } = makeEnv(resolvingD1, stateMap);
    const resolvingCounters = new CountersDO(makeState(stateMap), env);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await post(resolvingCounters, '/criminal', {
        chatId: 123,
        userId: 456,
        username: 'testuser',
        day: '2026-05-07',
        violations: [{ article: '282', severity: 5, count: 1 }],
        totalSeverity: 5,
        sequence: 1,
        messageId: 83,
      });
      // A resolved per-statement failure is a failed write: the route surfaces
      // it as non-2xx so the async caller never treats it as completion.
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('error');
      // The batch resolved (no rejection) and still reached the writer's guard.
      expect(resolvingD1.batch).toHaveBeenCalledTimes(1);

      // Result-level error poisons the criminal stream at the armed sequence;
      // the resolving-but-failed batch never confirmed progress.
      const criminal = stateMap.get('integrity:2026-05-07:criminal') as Record<string, unknown>;
      expect(criminal.poisoned).toBe(true);
      expect(criminal.firstPoisonedSeq).toBe(1);
      expect(criminal.reason).toBe('d1_write_failed');

      // Unrelated categories are not newly poisoned by the criminal-only failure.
      for (const category of ['base', 'profanity']) {
        const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
        expect(state).toBeUndefined();
      }


      // The failed write is never represented as confirmed progress: sequence 1
      // is absent (the failed write), no completedPrefix advance is saved.
      const progress = stateMap.get('progress:2026-05-07:criminal') as Record<string, unknown>;
      expect(progress).toBeUndefined();

      // Raw D1 error details never leave the writer's generic failure.
      const allOutput = JSON.stringify(consoleErrorSpy.mock.calls);
      expect(allOutput).not.toContain('constraint failed');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('does not throw on arbitrary non-Error D1 failure', async () => {
    const { env } = makeEnv({
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async () => {
        // eslint-disable-next-line no-throw-literal
        throw 'unexpected failure';
      }),
    });
    const failingCounters = new CountersDO(makeState(), env);

    const response = await post(failingCounters, '/inc', basePayload());
    expect(response.status).toBe(200);
  });

  it('excludes PII embedded in counter errors from console output', async () => {
    const pii = 'alice@example.test telegram-user-456';
    const { env } = makeEnv(harness as unknown as D1Database);
    const failingState = {
      blockConcurrencyWhile: vi.fn(async () => {
        throw new Error(`counter failure for ${pii}`);
      }),
    } as any;
    const failingCounters = new CountersDO(failingState, env);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await post(failingCounters, '/inc', basePayload({ username: pii }));

      expect(response.status).toBe(500);
      expect(consoleErrorSpy).toHaveBeenCalledWith('counter operation error', {
        operation: 'increment',
        errorClass: 'Error',
        errorCode: 'COUNTER_OPERATION_FAILED',
      });
      expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain(pii);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('logs exclude numeric and base36-encoded chat/user IDs on error', async () => {
    const chatId = 999888777;
    const userId = 111222333;
    const base36Chat = chatId.toString(36);
    const base36User = userId.toString(36);
    const { env } = makeEnv(harness as unknown as D1Database);
    const failingState = {
      blockConcurrencyWhile: vi.fn(async () => {
        throw new Error('forced');
      }),
    } as any;
    const failingCounters = new CountersDO(failingState, env);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await post(failingCounters, '/inc', { ...basePayload(), chatId, userId });

      const allOutput = JSON.stringify(consoleErrorSpy.mock.calls);
      expect(allOutput).not.toContain(String(chatId));
      expect(allOutput).not.toContain(String(userId));
      expect(allOutput).not.toContain(base36Chat);
      expect(allOutput).not.toContain(base36User);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('logs exclude numeric and base36-encoded IDs on D1 failure', async () => {
    const chatId = 999888777;
    const userId = 111222333;
    const base36Chat = chatId.toString(36);
    const base36User = userId.toString(36);
    const { env } = makeEnv({
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async () => { throw new Error('d1 down'); }),
    });
    const failingCounters = new CountersDO(makeState(), env);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await post(failingCounters, '/inc', { ...basePayload(), chatId, userId });

      const allOutput = JSON.stringify(consoleErrorSpy.mock.calls);
      expect(allOutput).not.toContain(String(chatId));
      expect(allOutput).not.toContain(String(userId));
      expect(allOutput).not.toContain(base36Chat);
      expect(allOutput).not.toContain(base36User);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('keeps existing counter return payloads plus the allocated day/sequence', async () => {
    const response = await post(counters, '/inc', basePayload());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      userDayCount: 1,
      chatDayActivity: 1,
      userDayWordCount: 4,
      chatDayWords: 4,
      day: '2026-05-07',
      sequence: 1,
      generation: expect.any(String),
      d1Ms: expect.any(Number),
      profileWritten: true,
    });
  });

  it('skips profile row writes when identity and timestamp are unchanged', async () => {
    const d1 = createSqliteD1();
    const input = {
      chatId: 123,
      day: '2026-05-07',
      userId: 456,
      username: 'alice',
      messageCount: 1,
      activityCount: 1,
      wordCount: 1,
      mediaCount: 0,
      ts: 5000,
    };
    const first = await writeActivityAggregates(d1.db, input);
    expect((first[1].meta as { changes?: number }).changes).toBe(1);

    const repeated = await writeActivityAggregates(d1.db, {
      ...input, messageCount: 2, activityCount: 2,
    });
    expect((repeated[1].meta as { changes?: number }).changes).toBe(0);

    const newer = await writeActivityAggregates(d1.db, {
      ...input, messageCount: 3, activityCount: 3, ts: 6000,
    });
    expect((newer[1].meta as { changes?: number }).changes).toBe(1);
    expect(rows(
      d1.sqlite,
      'SELECT username, last_message_ts FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456',
    )).toEqual([{ username: 'alice', last_message_ts: 6000 }]);
  });

  it('records base complete and async pending progress in the same D1 batch as base aggregates', async () => {
    await post(counters, '/inc', basePayload({ messageId: 11 }));

    const progress = rows(
      harness.sqlite,
      'SELECT category, accepted_seq, completed_seq, pending_count, failed_count FROM stats_daily_pipeline_progress WHERE chat_id = 123 AND day = ? ORDER BY category',
      ['2026-05-07'],
    );
    expect(progress).toEqual([
      { category: 'base', accepted_seq: 1, completed_seq: 1, pending_count: 0, failed_count: 0 },
      { category: 'criminal', accepted_seq: 1, completed_seq: 0, pending_count: 1, failed_count: 0 },
      { category: 'profanity', accepted_seq: 1, completed_seq: 0, pending_count: 1, failed_count: 0 },
    ]);
    // Base aggregate write and progress share one atomic batch.
    expect(harness.batchCalls).toBe(1);
  });

  it('allocates day-local monotonic sequences and is idempotent by messageId', async () => {
    const first = await post(counters, '/inc', basePayload({ messageId: 21 }));
    const second = await post(counters, '/inc', basePayload({ messageId: 22 }));
    expect((await first.json() as any).sequence).toBe(1);
    expect((await second.json() as any).sequence).toBe(2);

    // Retry of messageId 21 returns the same sequence and never double-counts.
    const retry = await post(counters, '/inc', basePayload({ messageId: 21 }));
    expect((await retry.json() as any).sequence).toBe(1);

    const user = rows(
      harness.sqlite,
      'SELECT message_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user.message_count).toBe(2);

    const base = rows(
      harness.sqlite,
      'SELECT accepted_seq, completed_seq FROM stats_daily_pipeline_progress WHERE chat_id = 123 AND day = ? AND category = ?',
      ['2026-05-07', 'base'],
    )[0];
    expect(base.accepted_seq).toBe(2);
    expect(base.completed_seq).toBe(2);
  });

  it('rejects a pre-erasure replay even when the same message gets the same sequence', async () => {
    const state = makeState();
    const env = { ...doEnv, DB: undefined };
    const first = new CountersDO(state, env);
    const accept = async (target: CountersDO) =>
      await (await post(target, '/inc', basePayload({ messageId: 31 }))).json() as
        { sequence: number; generation: string };
    const before = await accept(first);
    expect((await post(first, '/forget', { chatId: 123 })).status).toBe(200);
    const next = new CountersDO(state, env);
    const after = await accept(next);
    expect(after.sequence).toBe(before.sequence);
    const replay = (generation?: string) => post(next, '/ack-replay', {
      chatId: 123, day: '2026-05-07', category: 'criminal', sequence: before.sequence,
      messageId: 31, outcome: 'zero', generation,
    });
    expect((await replay(before.generation)).status).toBe(409);
    expect((await replay()).status).toBe(409);
    expect(after.generation).toBeTruthy();
    expect((await accept(new CountersDO(state, env))).generation).toBe(after.generation);
    expect((await replay(after.generation)).status).toBe(200);
  });

  it('allows legacy retries only within the pre-upgrade sequence range', async () => {
    const day = '2026-05-07';
    const state = makeState(new Map<string, unknown>([
      [`seq:${day}`, 1], [`msgseq:${day}:31`, 1],
    ]));
    const target = new CountersDO(state, { ...doEnv, DB: undefined });
    const ack = { day, chatId: 123, category: 'criminal', sequence: 1,
      messageId: 31, outcome: 'zero', generation: 'legacy' };
    await post(target, '/inc', basePayload({ messageId: 32 }));
    expect((await post(target, '/ack-replay', ack)).status).toBe(200);
    expect((await post(target, '/ack-replay', { ...ack, messageId: 32, sequence: 2 })).status).toBe(409);
    expect((await post(target, '/forget', { chatId: 123 })).status).toBe(200);
    await post(target, '/inc', basePayload({ messageId: 31 }));
    expect((await post(target, '/ack-replay', ack)).status).toBe(409);
  });

  it('rejects positive results from an erased generation before writing counters', async () => {
    const state = makeState();
    const target = new CountersDO(state, { ...doEnv, DB: undefined });
    const accept = async () => (await (await post(target, '/inc',
      basePayload({ messageId: 31 }))).json()) as { generation: string };
    const previous = await accept();
    await post(target, '/forget', { chatId: 123 });
    const current = await accept();
    const body = { chatId: 123, userId: 456, username: 'test', day: '2026-05-07',
      messageId: 31, sequence: 1, generation: previous.generation };
    const profanity = { ...body, count: 1, words: [{ word: 'заебал', count: 1 }] };
    const criminal = { ...body, violations: [{ article: '1', count: 1, severity: 1 }], totalSeverity: 1 };
    state.storage.put.mockClear();
    expect((await post(target, '/profanity', profanity)).status).toBe(409);
    expect((await post(target, '/criminal', criminal)).status).toBe(409);
    expect(state.storage.put).not.toHaveBeenCalled();
    expect((await post(target, '/profanity', { ...profanity, generation: current.generation })).status).toBe(200);
  });

  it('checks acceptance before inserting any violation rows, including anonymous results', async () => {
    const response = await post(counters, '/inc', basePayload({ messageId: 31 }));
    const { generation } = await response.json() as { generation: string };
    const body = { chatId: 123, userId: 0, messageId: 31, day: '2026-05-07', sequence: 1,
      ts: 1778112000, generation, textPreview: null, violations: [{
        article: '119', articleTitle: 'fixture', quote: 'fixture', punishment: 'fixture',
        severity: 3, confidence: 0.9,
      }] };
    const events = () => rows(harness.sqlite,
      'SELECT user_id FROM criminal_violations WHERE chat_id = 123 AND message_id = 31');
    expect((await post(counters, '/criminal-result', {
      ...body, generation: crypto.randomUUID(), userId: 456,
    })).status).toBe(409);
    expect(events()).toEqual([]);
    expect((await post(counters, '/criminal-result', body)).status).toBe(200);
    expect((await post(counters, '/criminal-result', body)).status).toBe(200);
    expect(events()).toEqual([{ user_id: 0 }]);
    await post(counters, '/inc', basePayload({ messageId: 32 }));
    const known = { ...body, userId: 456, messageId: 32, sequence: 2 };
    expect((await post(counters, '/criminal-result', known)).status).toBe(200);
    expect((await post(counters, '/criminal-result', known)).status).toBe(200);
    expect(rows(harness.sqlite, 'SELECT user_id FROM criminal_violations WHERE chat_id=123 AND message_id=32'))
      .toEqual([{ user_id: 456 }]);
  });

  it('commits violation rows with the replay aggregate and retries without duplicates or double counts', async () => {
    const response = await post(counters, '/inc', basePayload({ messageId: 41 }));
    const { generation } = await response.json() as { generation: string };
    const body = {
      chatId: 123, userId: 456, username: 'alice', messageId: 41, day: '2026-05-07', sequence: 1,
      ts: 1778112000, generation, textPreview: null, violations: [
        { article: '119', articleTitle: 'fixture', quote: 'fixture', punishment: 'fixture',
          severity: 3, confidence: 0.9 },
        { article: '130', articleTitle: 'fixture', quote: 'fixture', punishment: 'fixture',
          severity: 2, confidence: 0.8 },
      ],
    };
    const events = () => rows(harness.sqlite,
      'SELECT user_id, article FROM criminal_violations WHERE chat_id = 123 AND message_id = 41 ORDER BY article');
    const user = () => rows(harness.sqlite,
      'SELECT criminal_count, criminal_severity FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456');

    harness.failNextBatch = true;
    expect((await post(counters, '/criminal-result', body)).status).toBe(500);
    expect(events()).toEqual([]);
    expect(user()).toEqual([{ criminal_count: 0, criminal_severity: 0 }]);

    expect((await post(counters, '/criminal-result', body)).status).toBe(200);
    expect(events()).toEqual([
      { user_id: 456, article: '119' },
      { user_id: 456, article: '130' },
    ]);
    expect(user()).toEqual([{ criminal_count: 2, criminal_severity: 5 }]);

    expect((await post(counters, '/criminal-result', body)).status).toBe(200);
    expect(events()).toHaveLength(2);
    expect(user()).toEqual([{ criminal_count: 2, criminal_severity: 5 }]);
    expect(rows(harness.sqlite, `SELECT accepted_seq, completed_seq, pending_count
      FROM stats_daily_pipeline_progress WHERE category='criminal'`))
      .toEqual([{ accepted_seq: 1, completed_seq: 1, pending_count: 0 }]);
  });

  it('does not duplicate anonymous violation rows when an insert batch is retried', async () => {
    const response = await post(counters, '/inc', basePayload({ messageId: 42 }));
    const { generation } = await response.json() as { generation: string };
    const body = {
      chatId: 123, userId: 0, messageId: 42, day: '2026-05-07', sequence: 1,
      ts: 1778112000, generation, textPreview: null, violations: [{
        article: '119', articleTitle: 'fixture', quote: 'fixture', punishment: 'fixture',
        severity: 3, confidence: 0.9,
      }],
    };
    const events = () => rows(harness.sqlite,
      'SELECT user_id FROM criminal_violations WHERE chat_id = 123 AND message_id = 42');

    harness.failNextBatch = true;
    expect((await post(counters, '/criminal-result', body)).status).toBe(500);
    expect(events()).toEqual([]);
    expect((await post(counters, '/criminal-result', body)).status).toBe(200);
    expect((await post(counters, '/criminal-result', body)).status).toBe(200);
    expect(events()).toEqual([{ user_id: 0 }]);
  });

  it('recovers committed totals from D1 when the post-commit cache write fails', async () => {
    const stateMap = new Map<string, unknown>();
    const state = makeState(stateMap);
    const put = state.storage.put.getMockImplementation();
    let failTotalWrites = true;
    let totalsWrites = 0;
    state.storage.put.mockImplementation(async (key: string, value: unknown) => {
      if (key.startsWith('tot:c:')) {
        totalsWrites++;
        // The pending advance succeeds; the post-commit write and every
        // recovery attempt fail until the first request has returned.
        if (failTotalWrites && totalsWrites >= 2) {
          throw new Error('temporary storage failure');
        }
      }
      return put?.(key, value);
    });
    const target = new CountersDO(state, doEnv);
    const response = await post(target, '/inc', basePayload({ messageId: 44 }));
    const { generation } = await response.json() as { generation: string };
    const body = {
      chatId: 123, userId: 456, username: 'alice', messageId: 44, day: '2026-05-07', sequence: 1,
      ts: 1778112000, generation, textPreview: null, violations: [{
        article: '119', articleTitle: 'fixture', quote: 'fixture', punishment: 'fixture',
        severity: 3, confidence: 0.9,
      }],
    };

    // The D1 batch succeeds, but the cache commit and the in-request recovery
    // write both fail: the first request is a retryable 500 with data committed.
    expect((await post(target, '/criminal-result', body)).status).toBe(500);
    failTotalWrites = false;
    expect((await post(target, '/criminal-result', body)).status).toBe(200);
    expect(rows(harness.sqlite,
      'SELECT criminal_count, criminal_severity FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456'))
      .toEqual([{ criminal_count: 1, criminal_severity: 3 }]);
    expect(rows(harness.sqlite,
      'SELECT user_id FROM criminal_violations WHERE chat_id = 123 AND message_id = 44'))
      .toEqual([{ user_id: 456 }]);
    expect((await post(target, '/criminal-result', body)).status).toBe(200);
    expect(rows(harness.sqlite,
      'SELECT criminal_count FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456'))
      .toEqual([{ criminal_count: 1 }]);
  });

  it('recovers a committed criminal result whose done marker write failed without counting it twice', async () => {
    const stateMap = new Map<string, unknown>();
    const state = makeState(stateMap);
    const put = state.storage.put.getMockImplementation();
    let failDonePut = true;
    state.storage.put.mockImplementation(async (key: string, value: unknown) => {
      if (failDonePut && key.startsWith('crimDone:')) {
        failDonePut = false;
        throw new Error('temporary storage failure');
      }
      return put?.(key, value);
    });
    const target = new CountersDO(state, doEnv);
    const response = await post(target, '/inc', basePayload({ messageId: 43 }));
    const { generation } = await response.json() as { generation: string };
    const body = {
      chatId: 123, userId: 456, username: 'alice', messageId: 43, day: '2026-05-07', sequence: 1,
      ts: 1778112000, generation, textPreview: null, violations: [{
        article: '119', articleTitle: 'fixture', quote: 'fixture', punishment: 'fixture',
        severity: 3, confidence: 0.9,
      }],
    };
    const user = () => rows(harness.sqlite,
      'SELECT criminal_count, criminal_severity FROM stats_daily_user WHERE chat_id = 123 AND user_id = 456');

    expect((await post(target, '/criminal-result', body)).status).toBe(200);
    expect(user()).toEqual([{ criminal_count: 1, criminal_severity: 3 }]);
    expect((await post(target, '/criminal-result', body)).status).toBe(200);
    expect(rows(harness.sqlite,
      'SELECT user_id FROM criminal_violations WHERE chat_id = 123 AND message_id = 43'))
      .toEqual([{ user_id: 456 }]);
    expect(user()).toEqual([{ criminal_count: 1, criminal_severity: 3 }]);
  });

  it('refuses a stale replay and resolves only the matching message once', async () => {
    const ack = { chatId: 123, day: '2026-05-07', category: 'criminal', sequence: 1,
      messageId: 31, outcome: 'skipped' };
    expect((await post(counters, '/ack-replay', ack)).status).toBe(409);
    const response = await post(counters, '/inc', basePayload({ messageId: 32 }));
    const { generation } = await response.json() as { generation: string };
    expect((await post(counters, '/ack-replay', { ...ack, generation })).status).toBe(409);
    const progress = () => rows(harness.sqlite, `SELECT completed_seq, pending_count
      FROM stats_daily_pipeline_progress WHERE category='criminal'`);
    expect(progress()).toEqual([{ completed_seq: 0, pending_count: 1 }]);
    for (let i = 0; i < 2; i++) {
      expect((await post(counters, '/ack-replay', { ...ack, messageId: 32, generation })).status).toBe(200);
      expect(progress()).toEqual([{ completed_seq: 1, pending_count: 0 }]);
    }
  });

  it('/ack advances contiguous completion for zero and skipped outcomes', async () => {
    await post(counters, '/inc', basePayload({ messageId: 31 }));
    await post(counters, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 31,
      sequence: 1,
      outcome: 'zero',
    });
    await post(counters, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'criminal',
      messageId: 31,
      sequence: 1,
      outcome: 'skipped',
    });

    const profanity = rows(
      harness.sqlite,
      'SELECT completed_seq, pending_count, failed_count FROM stats_daily_pipeline_progress WHERE chat_id = 123 AND day = ? AND category = ?',
      ['2026-05-07', 'profanity'],
    )[0];
    expect(profanity).toEqual({ completed_seq: 1, pending_count: 0, failed_count: 0 });

    const criminal = rows(
      harness.sqlite,
      'SELECT completed_seq, pending_count, failed_count FROM stats_daily_pipeline_progress WHERE chat_id = 123 AND day = ? AND category = ?',
      ['2026-05-07', 'criminal'],
    )[0];
    expect(criminal).toEqual({ completed_seq: 1, pending_count: 0, failed_count: 0 });
  });

  it('rejects an ack if durable storage fails before the D1 write can start', async () => {
    const state = makeState();
    const { env } = makeEnv(harness);
    const instance = new CountersDO(state, env);
    await post(instance, '/inc', basePayload({ messageId: 41 }));
    state.storage.put.mockRejectedValueOnce(new Error('storage unavailable'));
    const response = await post(instance, '/ack', {
      chatId: 123, day: '2026-05-07', category: 'criminal', messageId: 41,
      sequence: 1, outcome: 'zero',
    });
    expect(response.status).toBe(500);
    expect(rows(harness.sqlite, `SELECT pending_count FROM stats_daily_pipeline_progress
      WHERE category='criminal'`)).toEqual([{ pending_count: 1 }]);
  });

  it('/ack failed never represents a permanent failure as zero', async () => {
    await post(counters, '/inc', basePayload({ messageId: 41 }));
    await post(counters, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 41,
      sequence: 1,
      outcome: 'failed',
    });

    const profanity = rows(
      harness.sqlite,
      'SELECT completed_seq, pending_count, failed_count FROM stats_daily_pipeline_progress WHERE chat_id = 123 AND day = ? AND category = ?',
      ['2026-05-07', 'profanity'],
    )[0];
    expect(profanity.failed_count).toBe(1);
    expect(profanity.pending_count).toBe(0);
    expect(profanity.completed_seq).toBe(0);
  });

  it('poisons all three category integrity streams when a base D1 batch fails and a later success cannot unpoison them', async () => {
    // Sequence 1 fails the base D1 batch; sequence 2 succeeds.
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const failingCounters = new CountersDO(makeState(stateMap), env);
    let batchCall = 0;
    const origBatch = harness.batch.bind(harness);
    harness.batch = vi.fn(async (statements: FakeD1Statement[]) => {
      batchCall += 1;
      if (batchCall === 1) {
        throw new Error('d1 unavailable');
      }
      return origBatch(statements);
    });

    const first = await post(failingCounters, '/inc', basePayload({ messageId: 51 }));
    expect(first.status).toBe(200);
    const second = await post(failingCounters, '/inc', basePayload({ messageId: 52 }));
    expect(second.status).toBe(200);
    expect((await second.json() as any).sequence).toBe(2);
    // Both the armed attempt at 1 and the successful attempt at 2 hit D1.
    expect(batchCall).toBe(2);

    for (const category of ['base', 'profanity', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state.poisoned).toBe(true);
      expect(state.firstPoisonedSeq).toBe(1);
      expect(state.reason).toBe('d1_write_failed');
    }
  });

  it('recovers a stale active attempt as ambiguous poison before the next base write and keeps it after success', async () => {
    const stateMap = new Map<string, unknown>();
    for (const category of ['base', 'profanity', 'criminal']) {
      // Pre-existing active attempt from a prior request whose D1 outcome is unknown.
      stateMap.set(`integrity:2026-05-07:${category}`, {
        activeAttemptSeq: 1,
        poisoned: false,
        firstPoisonedSeq: null,
        reason: null,
      });
    }
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const countersWithStale = new CountersDO(makeState(stateMap), env);

    const response = await post(countersWithStale, '/inc', basePayload({ messageId: 61 }));
    expect(response.status).toBe(200);

    for (const category of ['base', 'profanity', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      // Stale attempt recovered as ambiguous poison, then the new sequence armed;
      // the later successful D1 batch confirms only the new attempt and can
      // never clear the ambiguous poison.
      expect(state.poisoned).toBe(true);
      expect(state.firstPoisonedSeq).toBe(1);
      expect(state.reason).toBe('ambiguous_attempt');
      expect(state.activeAttemptSeq).toBeNull();
    }
  });

  it('recovers a crash between integrity arm and sequence persistence as ambiguous poison; later D1 success cannot clean any category', async () => {
    const stateMap = new Map<string, unknown>();
    const seqKey = 'seq:2026-05-07';
    let seqPuts = 0;
    const crashingState = {
      blockConcurrencyWhile: vi.fn((fn: () => Promise<unknown>) => fn()),
      storage: {
        get: vi.fn(async <T>(key: string): Promise<T | undefined> => stateMap.get(key) as T | undefined),
        put: vi.fn(async (key: string, value: unknown) => {
          // Simulate a process crash: the all-category arm was persisted before
          // the sequence write, which fails exactly once.
          if (key === seqKey) {
            seqPuts += 1;
            if (seqPuts === 1) {
              throw new Error('durable storage fault');
            }
          }
          stateMap.set(key, value);
        }),
      },
    } as any;
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const crashedCounters = new CountersDO(crashingState, env);

    // Crash: the fence is armed (active attempt at 1) but the sequence was
    // never persisted, so no acceptance exists yet.
    const first = await post(crashedCounters, '/inc', basePayload({ messageId: 111 }));
    expect(first.status).toBe(500);
    expect(stateMap.has(seqKey)).toBe(false);
    for (const category of ['base', 'profanity', 'criminal']) {
      const integrity = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(integrity).toEqual({ activeAttemptSeq: 1, poisoned: false, firstPoisonedSeq: null, reason: null });
    }

    // Next /inc: recovers the stale active attempt as sticky ambiguous poison
    // before re-allocating the never-accepted sequence 1, and the successful D1
    // batch confirms only the new attempt — it can never make any category clean.
    const second = await post(crashedCounters, '/inc', basePayload({ messageId: 112 }));
    expect(second.status).toBe(200);
    expect((await second.json() as any).sequence).toBe(1);
    for (const category of ['base', 'profanity', 'criminal']) {
      const integrity = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(integrity.poisoned).toBe(true);
      expect(integrity.firstPoisonedSeq).toBe(1);
      expect(integrity.reason).toBe('ambiguous_attempt');
      expect(integrity.activeAttemptSeq).toBeNull();
      expect(isIntegrityClean(integrity as any)).toBe(false);
    }

    // The later D1 success and snapshot still report every category not clean.
    const snapshot = await post(crashedCounters, '/pipeline-snapshot', { day: '2026-05-07' });
    expect(snapshot.status).toBe(200);
    const body = await snapshot.json() as {
      accepted: number;
      categories: { base: { clean: boolean }; profanity: { clean: boolean }; criminal: { clean: boolean } };
    };
    expect(body.accepted).toBe(1);
    expect(body.categories.base.clean).toBe(false);
    expect(body.categories.profanity.clean).toBe(false);
    expect(body.categories.criminal.clean).toBe(false);
  });

  it('poisons only the profanity stream when its aggregate batch fails, even after a later successful profanity write', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const failingCounters = new CountersDO(makeState(stateMap), env);
    let batchCall = 0;
    const origBatch = harness.batch.bind(harness);
    harness.batch = vi.fn(async (statements: FakeD1Statement[]) => {
      batchCall += 1;
      // The first profanity aggregate batch (sequence 1) fails; the second (sequence 2) succeeds.
      if (batchCall === 1) {
        throw new Error('d1 unavailable');
      }
      return origBatch(statements);
    });

    const first = await post(failingCounters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'хуй', count: 1 }],
      sequence: 1,
      messageId: 71,
    });
    // Failed sequence-bearing aggregate write surfaces as non-2xx.
    expect(first.status).toBe(500);
    const second = await post(failingCounters, '/profanity', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      count: 1,
      words: [{ baseForm: 'хуй', count: 1 }],
      sequence: 2,
      messageId: 72,
    });
    expect(second.status).toBe(200);

    // Only the profanity stream is poisoned at the failed sequence 1.
    const profanity = stateMap.get('integrity:2026-05-07:profanity') as Record<string, unknown>;
    expect(profanity.poisoned).toBe(true);
    expect(profanity.firstPoisonedSeq).toBe(1);
    expect(profanity.reason).toBe('d1_write_failed');
    // Unrelated categories are not newly poisoned by the category-only failure.
    for (const category of ['base', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state).toBeUndefined();
    }
    // The failed D1 write never advanced saved profanity progress to completed:
    // sequence 1 is absent (the failed write), only the later successful
    // sequence 2 is tracked as an out-of-order gap.
    const progress = stateMap.get('progress:2026-05-07:profanity') as Record<string, unknown>;
    expect(progress).toEqual({ completedPrefix: 0, gaps: [2], failed: [] });
  });

  it('poisons only the criminal stream when its aggregate batch fails, even after a later successful criminal write', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const failingCounters = new CountersDO(makeState(stateMap), env);
    let batchCall = 0;
    const origBatch = harness.batch.bind(harness);
    harness.batch = vi.fn(async (statements: FakeD1Statement[]) => {
      batchCall += 1;
      // The first criminal aggregate batch (sequence 1) fails; the second (sequence 2) succeeds.
      if (batchCall === 1) {
        throw new Error('d1 unavailable');
      }
      return origBatch(statements);
    });

    const first = await post(failingCounters, '/criminal', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [{ article: '282', severity: 5, count: 1 }],
      totalSeverity: 5,
      sequence: 1,
      messageId: 81,
    });
    // Failed sequence-bearing aggregate write surfaces as non-2xx.
    expect(first.status).toBe(500);
    const second = await post(failingCounters, '/criminal', {
      chatId: 123,
      userId: 456,
      username: 'testuser',
      day: '2026-05-07',
      violations: [{ article: '282', severity: 5, count: 1 }],
      totalSeverity: 5,
      sequence: 2,
      messageId: 82,
    });
    expect(second.status).toBe(200);

    const criminal = stateMap.get('integrity:2026-05-07:criminal') as Record<string, unknown>;
    expect(criminal.poisoned).toBe(true);
    expect(criminal.firstPoisonedSeq).toBe(1);
    expect(criminal.reason).toBe('d1_write_failed');
    // Unrelated categories are not newly poisoned by the category-only failure.
    for (const category of ['base', 'profanity']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state).toBeUndefined();
    }
    // The failed D1 write never advanced saved criminal progress to completed:
    // sequence 1 is absent (the failed write), only the later successful
    // sequence 2 is tracked as an out-of-order gap.
    const progress = stateMap.get('progress:2026-05-07:criminal') as Record<string, unknown>;
    expect(progress).toEqual({ completedPrefix: 0, gaps: [2], failed: [] });
  });

  it('poisons only the acked category stream when its ack-only progress batch fails, even after a later successful ack', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const countersWithFailures = new CountersDO(makeState(stateMap), env);

    // A base message allocates sequence 1 (one D1 batch).
    await post(countersWithFailures, '/inc', basePayload({ messageId: 91 }));

    let batchCall = 0;
    const origBatch = harness.batch.bind(harness);
    harness.batch = vi.fn(async (statements: FakeD1Statement[]) => {
      batchCall += 1;
      // The first ack-only progress batch (sequence 1) fails; the second (sequence 2) succeeds.
      if (batchCall === 1) {
        throw new Error('d1 unavailable');
      }
      return origBatch(statements);
    });

    const firstAck = await post(countersWithFailures, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 91,
      sequence: 1,
      outcome: 'zero',
    });
    // Failed ack-only progress batch surfaces as non-2xx.
    expect(firstAck.status).toBe(500);
    // A second base message allocates sequence 2 before its ack.
    await post(countersWithFailures, '/inc', basePayload({ messageId: 92 }));
    const secondAck = await post(countersWithFailures, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 92,
      sequence: 2,
      outcome: 'zero',
    });
    expect(secondAck.status).toBe(200);

    const profanity = stateMap.get('integrity:2026-05-07:profanity') as Record<string, unknown>;
    expect(profanity.poisoned).toBe(true);
    expect(profanity.firstPoisonedSeq).toBe(1);
    expect(profanity.reason).toBe('d1_write_failed');
    // Unrelated categories are not newly poisoned by the ack-only failure: the
    // base marker from the initial /inc was armed and confirmed cleanly.
    for (const category of ['base', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state).toEqual({ activeAttemptSeq: null, poisoned: false, firstPoisonedSeq: null, reason: null });
    }
    // The failed ack never advanced saved profanity progress to completed:
    // sequence 1 is absent (the failed write), only the later successful
    // sequence 2 is tracked as an out-of-order gap.
    const progress = stateMap.get('progress:2026-05-07:profanity') as Record<string, unknown>;
    expect(progress).toEqual({ completedPrefix: 0, gaps: [2], failed: [] });
  });

  it('a successful failed-terminal ack updates existing failed counters; only D1 I/O failure sets integrity poison', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const countersWithFailures = new CountersDO(makeState(stateMap), env);

    // A base message allocates sequence 1 (one D1 batch).
    await post(countersWithFailures, '/inc', basePayload({ messageId: 101 }));

    let batchCall = 0;
    const origBatch = harness.batch.bind(harness);
    harness.batch = vi.fn(async (statements: FakeD1Statement[]) => {
      batchCall += 1;
      if (batchCall === 1) {
        throw new Error('d1 unavailable');
      }
      return origBatch(statements);
    });

    const failedAck = await post(countersWithFailures, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 101,
      sequence: 1,
      outcome: 'failed',
    });
    // Failed D1 write surfaces as non-2xx, not terminal success.
    expect(failedAck.status).toBe(500);
    // Failed D1 write: no local progress was persisted.
    expect(stateMap.get('progress:2026-05-07:profanity')).toBeUndefined();

    const successfulAck = await post(countersWithFailures, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 102,
      sequence: 2,
      outcome: 'failed',
    });
    expect(successfulAck.status).toBe(200);

    // Successful failed-terminal ack: poison stays from the earlier D1 I/O
    // failure and the failed count is recorded in local progress.
    const profanityIntegrity = stateMap.get('integrity:2026-05-07:profanity') as Record<string, unknown>;
    expect(profanityIntegrity.poisoned).toBe(true);
    expect(profanityIntegrity.firstPoisonedSeq).toBe(1);
    expect(profanityIntegrity.reason).toBe('d1_write_failed');
    const progress = stateMap.get('progress:2026-05-07:profanity') as Record<string, unknown>;
    expect(progress).toEqual({ completedPrefix: 0, gaps: [], failed: [2] });
  });

  it('/pipeline-snapshot reports clean all-complete state for a fully acked day', async () => {
    await post(counters, '/inc', basePayload({ messageId: 11 }));
    await post(counters, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'profanity',
      messageId: 11,
      sequence: 1,
      outcome: 'zero',
    });
    await post(counters, '/ack', {
      chatId: 123,
      day: '2026-05-07',
      category: 'criminal',
      messageId: 11,
      sequence: 1,
      outcome: 'skipped',
    });

    const response = await post(counters, '/pipeline-snapshot', { day: '2026-05-07' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      day: '2026-05-07',
      accepted: 1,
      categories: {
        base: { accepted: 1, completed: 1, pending: 0, failed: 0, clean: true },
        profanity: { accepted: 1, completed: 1, pending: 0, failed: 0, clean: true },
        criminal: { accepted: 1, completed: 1, pending: 0, failed: 0, clean: true },
      },
    });
  });

  it('/pipeline-snapshot reports pending analysis while async work is outstanding', async () => {
    await post(counters, '/inc', basePayload({ messageId: 12 }));

    const response = await post(counters, '/pipeline-snapshot', { day: '2026-05-07' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      day: '2026-05-07',
      accepted: 1,
      categories: {
        base: { accepted: 1, completed: 1, pending: 0, failed: 0, clean: true },
        profanity: { accepted: 1, completed: 0, pending: 1, failed: 0, clean: true },
        criminal: { accepted: 1, completed: 0, pending: 1, failed: 0, clean: true },
      },
    });
  });

  it('recovers a stale active integrity attempt before snapshotting and reports not clean', async () => {
    const stateMap = new Map<string, unknown>();
    for (const category of ['base', 'profanity', 'criminal']) {
      stateMap.set(`integrity:2026-05-07:${category}`, {
        activeAttemptSeq: 1,
        poisoned: false,
        firstPoisonedSeq: null,
        reason: null,
      });
    }
    const { env: snapshotEnv } = makeEnv(harness as unknown as D1Database, stateMap);
    const snapshotCounters = new CountersDO(makeState(stateMap), snapshotEnv);

    const response = await post(snapshotCounters, '/pipeline-snapshot', { day: '2026-05-07' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      day: '2026-05-07',
      accepted: 0,
      categories: {
        base: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
        profanity: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
        criminal: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
      },
    });

    // Recovery was persisted: every stream is now sticky-poisoned ambiguous
    // with no active attempt, so a later snapshot stays not clean.
    for (const category of ['base', 'profanity', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state.poisoned).toBe(true);
      expect(state.firstPoisonedSeq).toBe(1);
      expect(state.reason).toBe('ambiguous_attempt');
      expect(isIntegrityClean(state as any)).toBe(false);
    }
  });

  it('/pipeline-snapshot returns 400 for an invalid or missing day', async () => {
    expect((await post(counters, '/pipeline-snapshot', {})).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshot', { day: 'yesterday' })).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshot', { day: 42 })).status).toBe(400);
  });

  it('persists the day proof marker before a failing base D1 batch and a later success never erases it', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const failingCounters = new CountersDO(makeState(stateMap), env);
    const failingD1 = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all: async () => ({ results: [] }) })) })),
      batch: vi.fn(async () => {
        throw new Error('d1 unavailable');
      }),
    };
    const { env: failingEnv } = makeEnv(failingD1, stateMap);
    const proofCounters = new CountersDO(makeState(stateMap), failingEnv);

    // Failing base D1 batch: marker must exist, integrity streams poisoned.
    const first = await post(proofCounters, '/inc', basePayload({ messageId: 51 }));
    expect(first.status).toBe(200);
    expect(stateMap.get('dayproof:2026-05-07')).toEqual({ version: 1, initialized: true });
    for (const category of ['base', 'profanity', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state.poisoned).toBe(true);
      expect(state.reason).toBe('d1_write_failed');
    }

    // Later successful base write on the healthy D1: marker kept, not rewritten.
    const second = await post(failingCounters, '/inc', basePayload({ messageId: 52 }));
    expect(second.status).toBe(200);
    expect(stateMap.get('dayproof:2026-05-07')).toEqual({ version: 1, initialized: true });
  });

  it('/pipeline-snapshots returns ordered deduplicated marked day snapshots', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const proofCounters = new CountersDO(makeState(stateMap), env);

    await post(proofCounters, '/inc', basePayload({ day: '2026-05-07', messageId: 11 }));
    await post(proofCounters, '/inc', basePayload({ day: '2026-05-08', messageId: 12 }));

    const response = await post(proofCounters, '/pipeline-snapshots', {
      days: ['2026-05-08', '2026-05-07', '2026-05-08'],
    });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      version: number;
      days: Array<{
        day: string;
        version: number;
        initialized: boolean;
        accepted: number;
        categories: { base: { clean: boolean } };
      }>;
    };
    expect(body.version).toBe(1);
    // Deduplicated while preserving request order.
    expect(body.days.map((d) => d.day)).toEqual(['2026-05-08', '2026-05-07']);
    for (const snapshot of body.days) {
      expect(snapshot.initialized).toBe(true);
      expect(snapshot.version).toBe(1);
      expect(snapshot.accepted).toBe(1);
      expect(snapshot.categories.base.clean).toBe(true);
    }
  });

  it('excludes every sequence-less counter and deduplication trace from empty-day certificates', async () => {
    const namespaces = ['msgseq', 'tot:u', 'tot:h', 'tot:b', 'tot:p', 'tot:pw', 'tot:pwu',
      'tot:c', 'profDone', 'crimDone'];
    const tracedDays = namespaces.map((_, index) => '2026-05-' + String(index + 1).padStart(2, '0'));
    const storage = new Map(namespaces.map((namespace, index) => [namespace + ':' + tracedDays[index] + ':123', 1]));
    const counter = new CountersDO(makeState(storage), doEnv);
    const response = await post(counter, '/pipeline-snapshots', { days: [...tracedDays, '2026-05-20'], verifyEmpty: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ emptyDays: ['2026-05-20'] });
  });

  it('/pipeline-snapshots reports explicit initialized:false for a missing or malformed marker day', async () => {
    const stateMap = new Map<string, unknown>();
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const proofCounters = new CountersDO(makeState(stateMap), env);

    // Wrong-version stored marker: malformed, must be reported unproven.
    stateMap.set('dayproof:2026-05-08', { version: 999, initialized: true });

    const response = await post(proofCounters, '/pipeline-snapshots', {
      days: ['2026-05-07', '2026-05-08'],
    });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      version: number;
      days: Array<{
        day: string;
        version: number;
        initialized: boolean;
        accepted: number;
        categories: { base: { accepted: number; completed: number; pending: number; failed: number; clean: boolean } };
      }>;
    };
    expect(body.version).toBe(1);
    expect(body.days).toEqual([
      {
        day: '2026-05-07',
        version: 1,
        initialized: false,
        accepted: 0,
        categories: {
          base: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
          profanity: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
          criminal: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
        },
      },
      {
        day: '2026-05-08',
        version: 1,
        initialized: false,
        accepted: 0,
        categories: {
          base: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
          profanity: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
          criminal: { accepted: 0, completed: 0, pending: 0, failed: 0, clean: false },
        },
      },
    ]);
  });

  it('/pipeline-snapshots recovers a stale active attempt before snapshotting a marked day and reports poisoned', async () => {
    const stateMap = new Map<string, unknown>();
    stateMap.set('dayproof:2026-05-07', { version: 1, initialized: true });
    for (const category of ['base', 'profanity', 'criminal']) {
      stateMap.set(`integrity:2026-05-07:${category}`, {
        activeAttemptSeq: 1,
        poisoned: false,
        firstPoisonedSeq: null,
        reason: null,
      });
    }
    const { env } = makeEnv(harness as unknown as D1Database, stateMap);
    const proofCounters = new CountersDO(makeState(stateMap), env);

    const response = await post(proofCounters, '/pipeline-snapshots', { days: ['2026-05-07'] });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      days: Array<{
        initialized: boolean;
        accepted: number;
        categories: { base: { clean: boolean } };
      }>;
    };
    expect(body.days[0].initialized).toBe(true);
    expect(body.days[0].accepted).toBe(0);
    expect(body.days[0].categories.base.clean).toBe(false);

    // Recovery persisted: every stream sticky-poisoned ambiguous, no active attempt.
    for (const category of ['base', 'profanity', 'criminal']) {
      const state = stateMap.get(`integrity:2026-05-07:${category}`) as Record<string, unknown>;
      expect(state.poisoned).toBe(true);
      expect(state.firstPoisonedSeq).toBe(1);
      expect(state.reason).toBe('ambiguous_attempt');
      expect(state.activeAttemptSeq).toBeNull();
    }
  });

  it('/pipeline-snapshots returns 400 for invalid or over-30 days input', async () => {
    const many = Array.from({ length: 31 }, (_, i) =>
      `2026-05-${String((i % 28) + 1).padStart(2, '0')}`,
    );
    expect((await post(counters, '/pipeline-snapshots', {})).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshots', { days: [] })).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshots', { days: ['yesterday'] })).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshots', { days: [42] })).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshots', { days: many })).status).toBe(400);
    expect((await post(counters, '/pipeline-snapshots', { days: ['not-a-date'] })).status).toBe(400);
  });

  it('counts media messages in message_count and keeps an exact media_count snapshot', async () => {
    await post(counters, '/inc', basePayload({
      mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
    }));
    await post(counters, '/inc', basePayload({
      mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0,
      videoNoteCount: 1, videoNoteDurationSeconds: 20, ts: 1100,
    }));
    await post(counters, '/inc', basePayload({
      wordCount: 50, voiceCount: 0, voiceDurationSeconds: 0, ts: 1200,
    }));

    const select = () => rows(
      harness.sqlite,
      'SELECT message_count, word_count, media_count, voice_count, video_note_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(select()).toEqual({
      message_count: 3, word_count: 50, media_count: 2, voice_count: 0, video_note_count: 1,
    });

    // A restarted DO seeds exact totals (including media_count) from D1.
    const restarted = new CountersDO(makeState(), doEnv);
    await post(restarted, '/inc', basePayload({
      mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1300,
    }));
    expect(select()).toMatchObject({ message_count: 4, word_count: 50, media_count: 3 });
    expect(rows(
      harness.sqlite,
      'SELECT SUM(message_count) AS total FROM stats_daily_hour WHERE chat_id = 123 AND day = ?',
      ['2026-05-07'],
    )[0].total).toBe(4);
  });

  it('rejects a negative or non-integer mediaCount', async () => {
    expect((await post(counters, '/inc', basePayload({ mediaCount: -1 }))).status).toBe(400);
    expect((await post(counters, '/inc', basePayload({ mediaCount: 0.5 }))).status).toBe(400);
  });

  it('seeds media_count from D1 when a legacy cached user total lacks the field', async () => {
    const stateMap = new Map<string, unknown>();
    const first = new CountersDO(makeState(stateMap), doEnv);
    await post(first, '/inc', basePayload({
      mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
    }));
    const legacyKey = 'tot:u:2026-05-07:456';
    const legacy = { ...(stateMap.get(legacyKey) as Record<string, unknown>) };
    delete legacy.mediaCount;
    stateMap.set(legacyKey, legacy);

    const next = new CountersDO(makeState(stateMap), doEnv);
    await post(next, '/inc', basePayload({
      mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1100,
    }));
    expect(rows(
      harness.sqlite,
      'SELECT message_count, media_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0]).toEqual({ message_count: 2, media_count: 2 });
  });

  it('counts a replayed media message only once', async () => {
    const media = {
      messageId: 77, mediaCount: 1, mediaKind: 'photo', wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
    };
    await post(counters, '/inc', basePayload(media));
    await post(counters, '/inc', basePayload(media));
    expect(rows(
      harness.sqlite,
      'SELECT message_count, media_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0]).toEqual({ message_count: 1, media_count: 1 });
    expect(rows(
      harness.sqlite,
      'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )).toEqual([{ kind: 'photo', count: 1 }]);
  });

  it('keeps counting before migration 0036 and restores media_count after it lands', async () => {
    const legacy = await createRealD1(false);
    try {
      legacy.harness.sqlite.prepare(
        `INSERT INTO stats_daily_user
          (chat_id, day, user_id, message_count, word_count, voice_count, voice_duration_seconds,
           video_note_count, video_note_duration_seconds)
         VALUES (123, ?, 456, 5, 10, 0, 0, 0, 0)`,
      ).run('2026-05-07');
      const legacyEnv = makeEnv(legacy.db).env;
      const legacyDo = new CountersDO(makeState(), legacyEnv);

      const first = await post(legacyDo, '/inc', basePayload({
        mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
      }));
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ ok: true, userDayCount: 6 });
      expect(rows(
        legacy.harness.sqlite,
        'SELECT message_count, word_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
        ['2026-05-07'],
      )).toEqual([{ message_count: 6, word_count: 10 }]);

      legacy.harness.sqlite.exec(readFileSync(
        fileURLToPath(new URL('../migrations/0036_stats_daily_media_count.sql', import.meta.url).href),
        'utf8',
      ));
      const second = await post(legacyDo, '/inc', basePayload({
        mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1100,
      }));
      expect(second.status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT message_count, media_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
        ['2026-05-07'],
      )[0]).toEqual({ message_count: 7, media_count: 2 });
    } finally {
      legacy.harness.sqlite.close();
    }
  });

  it('rechecks the schema before a legacy retry when migration 0036 lands mid-write', async () => {
    const legacy = await createRealD1(false);
    try {
      legacy.harness.sqlite.prepare(
        `INSERT INTO stats_daily_user
          (chat_id, day, user_id, message_count, word_count, voice_count, voice_duration_seconds,
           video_note_count, video_note_duration_seconds)
         VALUES (123, ?, 456, 5, 10, 0, 0, 0, 0)`,
      ).run('2026-05-07');
      const base = legacy.db;
      let raced = false;
      const racingDb = {
        prepare: (sql: string) => base.prepare(sql),
        batch: async (statements: unknown[]) => {
          if (!raced) {
            raced = true;
            legacy.harness.sqlite.exec(readFileSync(
              fileURLToPath(new URL('../migrations/0036_stats_daily_media_count.sql', import.meta.url).href),
              'utf8',
            ));
            throw new Error('table stats_daily_user has no column named media_count');
          }
          return base.batch(statements as never);
        },
      } as unknown as D1Database;
      const racedDo = new CountersDO(makeState(), makeEnv(racingDb).env);
      const result = await post(racedDo, '/inc', basePayload({
        mediaCount: 1, wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
      }));
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ ok: true, userDayCount: 6 });
      expect(rows(
        legacy.harness.sqlite,
        'SELECT message_count, media_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
        ['2026-05-07'],
      )[0]).toEqual({ message_count: 6, media_count: 1 });
    } finally {
      legacy.harness.sqlite.close();
    }
  });

  it('stores the media breakdown by kind for every media message it counts', async () => {
    const zero = { wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0 };
    for (const event of [
      { ...zero, mediaCount: 1, mediaKind: 'photo', messageId: 501, ts: 1000 },
      { ...zero, mediaCount: 1, mediaKind: 'photo', messageId: 502, ts: 1001 },
      { ...zero, mediaCount: 1, mediaKind: 'sticker', messageId: 503, ts: 1002 },
      { ...zero, mediaCount: 1, mediaKind: 'voice', voiceCount: 1, voiceDurationSeconds: 7, messageId: 504, ts: 1003 },
      {
        ...zero, mediaCount: 1, mediaKind: 'video_note',
        videoNoteCount: 1, videoNoteDurationSeconds: 9, messageId: 505, ts: 1004,
      },
      { ...zero, wordCount: 2, messageId: 506, ts: 1005 },
    ]) {
      expect((await post(counters, '/inc', basePayload(event))).status).toBe(200);
    }
    expect(rows(
      harness.sqlite,
      'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456 ORDER BY kind',
      ['2026-05-07'],
    )).toEqual([
      { kind: 'photo', count: 2 },
      { kind: 'sticker', count: 1 },
      { kind: 'video_note', count: 1 },
      { kind: 'voice', count: 1 },
    ]);
    const user = rows(
      harness.sqlite,
      'SELECT message_count, media_count, voice_count, video_note_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0];
    expect(user).toEqual({
      message_count: 6, media_count: 5, voice_count: 1, video_note_count: 1,
    });
    const kindSum = rows(
      harness.sqlite,
      'SELECT SUM(count) AS total FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0].total;
    expect(kindSum).toBe(user.media_count);
  });

  it('keeps media_count recorded before the breakdown rollout without inventing kinds', async () => {
    harness.sqlite.prepare(
      `INSERT INTO stats_daily_user
        (chat_id, day, user_id, message_count, word_count, media_count, voice_count, voice_duration_seconds,
         video_note_count, video_note_duration_seconds)
       VALUES (123, ?, 456, 10, 20, 5, 2, 30, 1, 7)`,
    ).run('2026-05-07');
    const result = await post(counters, '/inc', basePayload({
      mediaCount: 1, mediaKind: 'photo', wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
    }));
    expect(result.status).toBe(200);
    expect(rows(
      harness.sqlite,
      'SELECT message_count, media_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )[0]).toEqual({ message_count: 11, media_count: 6 });
    // The five media messages recorded before the rollout have no kind rows.
    expect(rows(
      harness.sqlite,
      'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456',
      ['2026-05-07'],
    )).toEqual([{ kind: 'photo', count: 1 }]);
  });

  it('seeds a missing kind total from D1 and clears the breakdown on full reset', async () => {
    const zero = { wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, mediaCount: 1 };
    const stateMap = new Map<string, unknown>();
    const first = new CountersDO(makeState(stateMap), doEnv);
    await post(first, '/inc', basePayload({ ...zero, mediaKind: 'photo', ts: 1000 }));
    stateMap.delete('tot:mk:2026-05-07:456');

    const next = new CountersDO(makeState(stateMap), doEnv);
    await post(next, '/inc', basePayload({ ...zero, mediaKind: 'photo', ts: 1100 }));
    await post(next, '/inc', basePayload({ ...zero, mediaKind: 'sticker', ts: 1200 }));
    expect(rows(
      harness.sqlite,
      'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456 ORDER BY kind',
      ['2026-05-07'],
    )).toEqual([
      { kind: 'photo', count: 2 },
      { kind: 'sticker', count: 1 },
    ]);

    expect((await next.fetch(new Request('https://do.test/reset', {
      method: 'POST', body: JSON.stringify({ chatId: 123, scope: 'all' }),
    }))).status).toBe(200);
    expect(rows(
      harness.sqlite,
      'SELECT COUNT(*) AS n FROM stats_daily_media_kind WHERE chat_id = 123',
    )[0].n).toBe(0);
    expect(rows(
      harness.sqlite,
      'SELECT username, last_message_ts FROM stats_chat_user_profile WHERE chat_id = 123 AND user_id = 456',
    )).toEqual([{ username: 'alice', last_message_ts: null }]);
  });

  it('rejects invalid mediaKind payloads', async () => {
    expect((await post(counters, '/inc', basePayload({ mediaCount: 1, mediaKind: 'nope' }))).status).toBe(400);
    expect((await post(counters, '/inc', basePayload({ mediaKind: 'photo' }))).status).toBe(400);
    expect((await post(counters, '/inc', basePayload({ mediaCount: 0, mediaKind: 'photo' }))).status).toBe(400);
  });

  it('recognizes qualified missing-schema diagnostics', () => {
    expect(isMissingMediaKindTableError(
      new Error('D1_ERROR: no such table: main.stats_daily_media_kind: SQLITE_ERROR'),
    )).toBe(true);
    expect(isMissingMediaKindTableError(new Error('no such table: stats_daily_media_kind'))).toBe(true);
    expect(isMissingMediaKindTableError(new Error('no such table: other_table'))).toBe(false);
    expect(isMissingMediaCountColumnError(
      new Error('D1_ERROR: no such column: main.stats_daily_user.media_count: SQLITE_ERROR'),
    )).toBe(true);
    expect(isMissingMediaCountColumnError(
      new Error('table stats_daily_user has no column named media_count'),
    )).toBe(true);
  });

  it('keeps counting before migration 0037 and heals the breakdown after it lands', async () => {
    const legacy = await createRealD1(true, false);
    try {
      const legacyEnv = makeEnv(legacy.db).env;
      const legacyDo = new CountersDO(makeState(), legacyEnv);
      const media = {
        wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, mediaCount: 1, mediaKind: 'photo',
      };
      const first = await post(legacyDo, '/inc', basePayload({ ...media, ts: 1000 }));
      expect(first.status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT message_count, media_count FROM stats_daily_user WHERE chat_id = 123 AND day = ? AND user_id = 456',
        ['2026-05-07'],
      )[0]).toEqual({ message_count: 1, media_count: 1 });

      legacy.harness.sqlite.exec(readFileSync(
        fileURLToPath(new URL('../migrations/0037_stats_daily_media_kind.sql', import.meta.url).href),
        'utf8',
      ));
      const second = await post(legacyDo, '/inc', basePayload({ ...media, ts: 1100 }));
      expect(second.status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456 AND kind = ?',
        ['2026-05-07', 'photo'],
      )[0].count).toBe(2);
    } finally {
      legacy.harness.sqlite.close();
    }
  });

  it('flushes every pending kind total on the next media event after migration 0037 lands', async () => {
    const legacy = await createRealD1(true, false);
    try {
      const legacyDo = new CountersDO(makeState(), makeEnv(legacy.db).env);
      const zero = { wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0 };
      expect((await post(legacyDo, '/inc', basePayload({
        ...zero, mediaCount: 1, mediaKind: 'photo', ts: 1000,
      }))).status).toBe(200);

      legacy.harness.sqlite.exec(readFileSync(
        fileURLToPath(new URL('../migrations/0037_stats_daily_media_kind.sql', import.meta.url).href),
        'utf8',
      ));
      expect((await post(legacyDo, '/inc', basePayload({
        ...zero, wordCount: 1, ts: 1100,
      }))).status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456 ORDER BY kind',
        ['2026-05-07'],
      )).toEqual([]);

      // A different media kind flushes both the sticker and the cached photo.
      expect((await post(legacyDo, '/inc', basePayload({
        ...zero, mediaCount: 1, mediaKind: 'sticker', ts: 1200,
      }))).status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT kind, count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456 ORDER BY kind',
        ['2026-05-07'],
      )).toEqual([
        { kind: 'photo', count: 1 },
        { kind: 'sticker', count: 1 },
      ]);
    } finally {
      legacy.harness.sqlite.close();
    }
  });

  it('retries with the kind snapshot when migration 0037 lands during the fallback', async () => {
    const legacy = await createRealD1(true, false);
    try {
      const base = legacy.db;
      let probeServedMissing = false;
      let migrationApplied = false;
      const racingDb = {
        prepare: (sql: string) => {
          if (sql.includes('SELECT 1 FROM stats_daily_media_kind') && !probeServedMissing) {
            probeServedMissing = true;
            return {
              all: async () => {
                throw new Error('D1_ERROR: no such table: main.stats_daily_media_kind: SQLITE_ERROR');
              },
            };
          }
          return base.prepare(sql);
        },
        batch: async (statements: unknown[]) => {
          if (probeServedMissing && !migrationApplied) {
            migrationApplied = true;
            legacy.harness.sqlite.exec(readFileSync(
              fileURLToPath(new URL('../migrations/0037_stats_daily_media_kind.sql', import.meta.url).href),
              'utf8',
            ));
          }
          return base.batch(statements as never);
        },
      } as unknown as D1Database;
      const racedDo = new CountersDO(makeState(), makeEnv(racingDb).env);
      const result = await post(racedDo, '/inc', basePayload({
        mediaCount: 1, mediaKind: 'photo', wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
      }));
      expect(result.status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT count FROM stats_daily_media_kind WHERE chat_id = 123 AND day = ? AND user_id = 456 AND kind = ?',
        ['2026-05-07', 'photo'],
      )[0]?.count).toBe(1);
      // The fallback batch acceptance is written once; the kind repair must not
      // replay progress statements and inflate pending_count.
      expect(rows(
        legacy.harness.sqlite,
        'SELECT category, accepted_seq, completed_seq, pending_count, failed_count FROM stats_daily_pipeline_progress WHERE chat_id = 123 AND day = ? ORDER BY category',
        ['2026-05-07'],
      )).toEqual([
        { category: 'base', accepted_seq: 1, completed_seq: 1, pending_count: 0, failed_count: 0 },
        { category: 'criminal', accepted_seq: 1, completed_seq: 0, pending_count: 1, failed_count: 0 },
        { category: 'profanity', accepted_seq: 1, completed_seq: 0, pending_count: 1, failed_count: 0 },
      ]);
    } finally {
      legacy.harness.sqlite.close();
    }
  });

  it('resets totals before migration 0037 without the breakdown table', async () => {
    const legacy = await createRealD1(true, false);
    try {
      const legacyDo = new CountersDO(makeState(), makeEnv(legacy.db).env);
      expect((await post(legacyDo, '/inc', basePayload({
        mediaCount: 1, mediaKind: 'photo', wordCount: 0, voiceCount: 0, voiceDurationSeconds: 0, ts: 1000,
      }))).status).toBe(200);
      const reset = await legacyDo.fetch(new Request('https://do.test/reset', {
        method: 'POST', body: JSON.stringify({ chatId: 123, scope: 'all' }),
      }));
      expect(reset.status).toBe(200);
      expect(rows(
        legacy.harness.sqlite,
        'SELECT COUNT(*) AS n FROM stats_daily_user WHERE chat_id = 123',
      )[0].n).toBe(0);
    } finally {
      legacy.harness.sqlite.close();
    }
  });
});
