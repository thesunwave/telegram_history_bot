import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { createRealD1 } from './helpers/real-d1';
import {
  ensureStatsTrackingActivation,
  readMediaTrackingMetadata,
  resetStatsTrackingActivationState,
} from '../src/features/stats/stats-tracking';

function countingDb(db: D1Database): {
  db: D1Database;
  calls: () => { prepareCalls: number; batchCalls: number; writeCalls: number };
} {
  let prepareCalls = 0;
  let batchCalls = 0;
  let writeCalls = 0;
  const wrapStatement = (statement: any, sql: string): any => ({
    bind: (...values: unknown[]) => wrapStatement(statement.bind(...values), sql),
    all: () => statement.all(),
    first: (column?: string) => statement.first(column),
    run: () => {
      if (/\b(?:INSERT|UPDATE)\b/i.test(sql)) writeCalls += 1;
      return statement.run();
    },
  });
  const wrapped = {
    prepare(sql: string) {
      prepareCalls += 1;
      return wrapStatement(db.prepare(sql), sql);
    },
    batch(statements: unknown[]) {
      batchCalls += 1;
      return db.batch(statements as Parameters<D1Database['batch']>[0]);
    },
    exec(sql: string) {
      return db.exec(sql);
    },
  } as unknown as D1Database;
  return { db: wrapped, calls: () => ({ prepareCalls, batchCalls, writeCalls }) };
}

describe('stats tracking activation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStatsTrackingActivationState();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetStatsTrackingActivationState();
  });

  it('records both media features once and performs no D1 I/O for a ready binding', async () => {
    const real = createRealD1();
    const counted = countingDb(real.db);
    vi.setSystemTime(new Date('2027-01-02T10:15:00.000Z'));

    await ensureStatsTrackingActivation(counted.db);

    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T10:15:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T10:15:00.000Z' },
      ]);
    const afterFirstCall = counted.calls();
    expect(afterFirstCall.writeCalls).toBe(1);
    expect(afterFirstCall.batchCalls).toBe(0);

    vi.setSystemTime(new Date('2027-01-02T11:15:00.000Z'));
    await ensureStatsTrackingActivation(counted.db);

    expect(counted.calls()).toEqual(afterFirstCall);
    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T10:15:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T10:15:00.000Z' },
      ]);
  });

  it('activates a different D1 binding in the same warm module without resetting', async () => {
    const first = createRealD1();
    const second = createRealD1();
    vi.setSystemTime(new Date('2027-01-02T10:00:00.000Z'));
    await ensureStatsTrackingActivation(first.db);

    vi.setSystemTime(new Date('2027-01-02T11:00:00.000Z'));
    await ensureStatsTrackingActivation(second.db);

    expect(first.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T10:00:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T10:00:00.000Z' },
      ]);
    expect(second.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T11:00:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T11:00:00.000Z' },
      ]);
  });

  it('does not rewrite markers when a new wrapper points at the same database', async () => {
    const real = createRealD1();
    vi.setSystemTime(new Date('2027-01-02T10:00:00.000Z'));
    await ensureStatsTrackingActivation(real.db);

    const counted = countingDb(real.db);
    vi.setSystemTime(new Date('2027-01-02T11:00:00.000Z'));
    await ensureStatsTrackingActivation(counted.db);

    expect(counted.calls()).toMatchObject({ batchCalls: 0, writeCalls: 0 });
    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T10:00:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T10:00:00.000Z' },
      ]);
  });

  it('tracks only ready features and retries after the cooldown when schema lands', async () => {
    const real = createRealD1();
    const counted = countingDb(real.db);
    real.sqlite.exec('ALTER TABLE stats_daily_user DROP COLUMN media_count');
    vi.setSystemTime(new Date('2027-01-02T09:00:00.000Z'));

    await ensureStatsTrackingActivation(counted.db);

    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([{ feature: 'media_kind', activated_at: '2027-01-02T09:00:00.000Z' }]);

    // Inside the retry cooldown no probes or writes happen.
    const beforeCooldownCall = counted.calls();
    vi.setSystemTime(new Date('2027-01-02T09:00:30.000Z'));
    await ensureStatsTrackingActivation(counted.db);
    expect(counted.calls()).toEqual(beforeCooldownCall);

    // Migration 0036 lands later; the next retry activates media_count, while
    // the existing media_kind timestamp is preserved.
    real.sqlite.exec(
      'ALTER TABLE stats_daily_user ADD COLUMN media_count INTEGER NOT NULL DEFAULT 0',
    );
    vi.setSystemTime(new Date('2027-01-02T09:02:00.000Z'));
    await ensureStatsTrackingActivation(counted.db);

    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T09:02:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T09:00:00.000Z' },
      ]);
  });

  it('waits for the tracking table and activates once it is migrated', async () => {
    const real = createRealD1();
    real.sqlite.exec('DROP TABLE stats_tracking');
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));

    await expect(ensureStatsTrackingActivation(real.db)).resolves.toBeUndefined();

    real.sqlite.exec(
      `CREATE TABLE IF NOT EXISTS stats_tracking (
         feature TEXT PRIMARY KEY,
         activated_at TEXT NOT NULL
       ) WITHOUT ROWID`,
    );
    vi.setSystemTime(new Date('2027-01-02T12:01:00.000Z'));
    await ensureStatsTrackingActivation(real.db);

    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-02T12:01:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-02T12:01:00.000Z' },
      ]);
  });

  it('repairs invalid activation markers without overwriting valid dates', async () => {
    const real = createRealD1();
    real.sqlite.exec(
      `INSERT INTO stats_tracking (feature, activated_at) VALUES
         ('media_count', '2027-02-30T10:00:00Z'),
         ('media_kind', '2027-01-01T10:16:00Z')`,
    );
    vi.setSystemTime(new Date('2027-01-03T08:00:00.000Z'));

    await ensureStatsTrackingActivation(real.db);

    expect(real.rows('SELECT feature, activated_at FROM stats_tracking ORDER BY feature'))
      .toEqual([
        { feature: 'media_count', activated_at: '2027-01-03T08:00:00.000Z' },
        { feature: 'media_kind', activated_at: '2027-01-01T10:16:00Z' },
      ]);
    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: '2027-01-04',
      breakdownFrom: '2027-01-01',
    });
  });
});

describe('readMediaTrackingMetadata', () => {
  it('maps media_count to the first full UTC day and media_kind to its activation day', async () => {
    const real = createRealD1();
    real.sqlite.exec(
      `INSERT INTO stats_tracking (feature, activated_at) VALUES
         ('media_count', '2027-01-01T10:15:00Z'),
         ('media_kind', '2027-01-01T10:16:00Z')`,
    );

    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: '2027-01-02',
      breakdownFrom: '2027-01-01',
    });

    real.sqlite.exec(
      `UPDATE stats_tracking SET activated_at = '2027-01-01T00:00:00Z'
       WHERE feature = 'media_count'`,
    );
    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: '2027-01-01',
      breakdownFrom: '2027-01-01',
    });

    // SQLite CURRENT_TIMESTAMP shape (UTC without a zone suffix).
    real.sqlite.exec(
      `UPDATE stats_tracking SET activated_at = '2026-12-30 22:59:16'
       WHERE feature = 'media_count'`,
    );
    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
    });
  });

  it('keeps missing or unparsable markers unknown and tolerates a missing table', async () => {
    const real = createRealD1();
    real.sqlite.exec(
      `INSERT INTO stats_tracking (feature, activated_at) VALUES
         ('media_count', 'not-a-timestamp'),
         ('media_kind', '2027-01-01T10:16:00Z')`,
    );
    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: null,
      breakdownFrom: '2027-01-01',
    });

    // Day overflow must not normalize into a plausible activation date.
    real.sqlite.exec(
      `UPDATE stats_tracking SET activated_at = '2027-02-30T10:00:00Z'
       WHERE feature = 'media_count'`,
    );
    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: null,
      breakdownFrom: '2027-01-01',
    });

    real.sqlite.exec('DROP TABLE stats_tracking');
    await expect(readMediaTrackingMetadata(real.db)).resolves.toEqual({
      mediaTrackedFrom: null,
      breakdownFrom: null,
    });
  });
});
