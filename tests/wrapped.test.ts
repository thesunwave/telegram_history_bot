import { readFileSync } from 'node:fs';
import { sendQueuedWrappedAnnouncements } from '../src/features/wrapped/announcements';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAdminRequest } from '../src/api/admin';
import { createTelegramSessionCookie } from '../src/api/admin-auth';
import { renderAdminHtml } from '../src/api/admin-html';
import { renderWrappedHtml } from '../src/api/admin-wrapped-html';
import { WRAPPED_SCRIPT } from '../src/api/admin-wrapped-script';
import { resetChatSettingsCache } from '../src/core/chat-settings';
import type { Env } from '../src/core/env';
import {
  buildChatWrapped, defaultWrappedYear, isWrappedSeason, longestGap, longestStreak, maskWord, parseWrappedYear,
  wrappedThrough,
} from '../src/features/wrapped/wrapped';
import {
  listEligibleWrappedChats, listWrappedChats, readWrapped, runWrappedSnapshots, storeWrappedSnapshot, wrappedJobYear, WRAPPED_MIN,
} from '../src/features/wrapped/snapshots';
import { pickWrappedTitles, type TitleFacts } from '../src/features/wrapped/titles';
import { createRealD1, type RealD1 } from './helpers/real-d1';

const chat = -2001;
const viewer = 501;
const NOW = new Date('2026-12-15T12:00:00Z');

function day(offset: number): string {
  return new Date(Date.parse('2026-03-01T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
}

interface Seed {
  user: number;
  day: string;
  messages: number;
  words?: number;
  voice?: number;
  voiceMax?: number;
  circles?: number;
  profanity?: number;
  bucket?: 'night' | 'morning' | 'noon' | 'evening';
  hour?: number;
}

function seed(d1: RealD1, rows: Seed[]) {
  const user = d1.sqlite.prepare(`INSERT INTO stats_daily_user
    (chat_id, day, user_id, message_count, word_count, voice_count, voice_duration_seconds, voice_max_duration_seconds,
     video_note_count, profanity_count)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const bucket = d1.sqlite.prepare(`INSERT INTO stats_daily_bucket_user (chat_id, day, bucket, user_id, message_count)
    VALUES (?,?,?,?,?) ON CONFLICT(chat_id, day, bucket, user_id) DO UPDATE SET message_count = message_count + excluded.message_count`);
  const hour = d1.sqlite.prepare(`INSERT INTO stats_daily_hour (chat_id, day, hour, message_count) VALUES (?,?,?,?)
    ON CONFLICT(chat_id, day, hour) DO UPDATE SET message_count = message_count + excluded.message_count`);
  for (const row of rows) {
    user.run(chat, row.day, row.user, row.messages, row.words ?? row.messages * 5, row.voice ? 1 : 0, row.voice ?? 0,
      row.voiceMax ?? 0, row.circles ?? 0, row.profanity ?? 0);
    bucket.run(chat, row.day, row.bucket ?? 'noon', row.user, row.messages);
    hour.run(chat, row.day, row.hour ?? 13, row.messages);
  }
  const profile = d1.sqlite.prepare('INSERT INTO stats_chat_user_profile (chat_id, user_id, username) VALUES (?,?,?)');
  for (const [id, name] of [[viewer, 'Артур'], [502, 'Вован'], [503, 'Лена'], [504, 'Кот'], [505, 'Саня']] as const) {
    profile.run(chat, id, name);
  }
}

function fixture() {
  const d1 = createRealD1();
  const rows: Seed[] = [];
  for (let i = 0; i < 60; i++) {
    rows.push({ user: viewer, day: day(i), messages: 4, words: 40, bucket: 'night', hour: 23 });
    const hot = i === 10;
    rows.push({ user: 502, day: day(i), messages: hot ? 420 : 20, words: hot ? 960 : 60, profanity: hot ? 13 : 3,
      bucket: 'evening', hour: 19 });
    if (i % 2 === 0) rows.push({ user: 503, day: day(i), messages: 5, words: 100, voice: 120, voiceMax: 95 });
  }
  rows.push({ user: 504, day: '2026-01-05', messages: 70, words: 300, circles: 9 });
  rows.push({ user: 505, day: '2025-12-30', messages: 3, words: 10 });
  rows.push({ user: 505, day: day(50), messages: 60, words: 70 });
  seed(d1, rows);
  d1.sqlite.prepare(`INSERT INTO criminal_violations (user_id, chat_id, article, quote, punishment, severity, confidence, violation_day)
    VALUES (?,?,?,?,?,?,?,?)`).run(502, chat, '158', 'q', 'лишение свободы на срок до двух лет', 3, 0.9, day(3));
  // Four episodes over the year in the aggregates; only one detail row survived the retention window.
  d1.sqlite.prepare('UPDATE stats_daily_user SET criminal_count = 2 WHERE chat_id = ? AND user_id = 502 AND day IN (?, ?)')
    .run(chat, day(3), day(40));
  d1.sqlite.prepare(`INSERT INTO stats_daily_profanity_word (chat_id, day, word, count) VALUES (?,?,?,?)`)
    .run(chat, day(1), 'слово', 12);
  d1.sqlite.prepare(`INSERT INTO stats_forwards (chat_id, message_id, day, user_id, username, source_type, channel_id, channel_title)
    VALUES (?,?,?,?,?,?,?,?)`).run(chat, 77, day(2), 503, 'Лена', 'channel', -100500, 'Мемы для своих');
  return d1;
}

beforeEach(resetChatSettingsCache);
afterEach(() => vi.unstubAllGlobals());

describe('wrapped year reader', () => {
  it('builds group nominations and the viewer block from daily aggregates', async () => {
    const d1 = fixture();
    const totalBefore = (await buildChatWrapped(d1.db, chat, { year: 2026, now: NOW })).data.totals.messages;
    // An anonymous admin post counts for the group but is nobody's.
    d1.sqlite.prepare('INSERT INTO stats_daily_user (chat_id, day, user_id, message_count, word_count) VALUES (?,?,?,?,?)')
      .run(chat, day(5), 0, 7, 30);
    const { data, members } = await buildChatWrapped(d1.db, chat, { year: 2026, now: NOW });
    expect(data.totals.messages).toBe(totalBefore + 7);
    expect(members.some(member => member.userId === 0)).toBe(false);
    const me = members.find(member => member.userId === viewer)?.me;

    expect(data.from).toBe('2026-01-01');
    expect(data.to).toBe('2026-12-14');
    expect(data.me).toBeNull();
    expect(data.firstDay).toBe('2026-01-05');
    expect(data.totals.members).toBe(5);
    expect(data.top[0]).toMatchObject({ userId: 502, name: 'Вован' });
    expect(data.hotDay).toMatchObject({ day: day(10) });
    expect(data.hotMonth?.month).toBe(3);
    // Moscow is the default zone: 23 UTC is 02 local, 19 UTC is 22 local.
    expect(data.peakHour).toBe(22);
    expect(data.nightOwl).toMatchObject({ userId: viewer, from: 1, to: 8 });
    expect(data.writer?.name).toBe('Лена');
    expect(data.voice?.leader?.name).toBe('Лена');
    expect(data.voice?.longest?.seconds).toBe(95);
    expect(data.circles?.leader?.name).toBe('Кот');
    expect(data.profanity?.leader?.name).toBe('Вован');
    expect(data.profanity?.words).toEqual([{ word: 'с****', count: 12 }]);
    expect(data.criminal).toMatchObject({ total: 4 });
    expect(data.criminal?.leader).toMatchObject({ userId: 502, count: 4, years: 8 });
    expect(data.criminal?.article).toMatchObject({ article: '158', count: 1 });
    expect(data.forwards).toMatchObject({ total: 1, channel: { title: 'Мемы для своих', count: 1 } });
    // Forwards are not messages: the share is of everything posted.
    expect(data.forwards?.share).toBeCloseTo(1 / (data.totals.messages + 1));
    // Everyone went quiet after April; the loudest of them is the one we miss.
    expect(data.missing?.name).toBe('Вован');
    // Tracking began on 2025-12-30; Кот arrived within the first week, the March regulars are new.
    expect(data.newcomers).toBe(3);

    expect(me).toMatchObject({ name: 'Артур', messages: 240, rank: 2, activeDays: 60, streak: 60 });
    expect(me?.bucket).toMatchObject({ id: 'night', share: 1 });
    expect(me?.titles[0].id).toBe('night');
    expect(me?.profanity).toEqual({ count: 0, rank: null });
    // Саня wrote 63 messages, everyone above the floor gets a personal block.
    expect(members.map(member => member.userId).sort()).toEqual([501, 502, 503, 504, 505]);
  });

  it('counts anonymous violation details in the group article mix but not as a member', async () => {
    const d1 = fixture();
    const insert = d1.sqlite.prepare(`INSERT INTO criminal_violations
      (user_id, chat_id, article, quote, punishment, severity, confidence, violation_day)
      VALUES (?,?,?,?,?,?,?,?)`);
    insert.run(0, chat, '105', 'q', 'пожизненное лишение свободы', 10, 0.9, day(4));
    insert.run(0, chat, '105', 'q', 'пожизненное лишение свободы', 10, 0.9, day(5));

    const { data, members } = await buildChatWrapped(d1.db, chat, { year: 2026, now: NOW });

    expect(members.some(member => member.userId === 0)).toBe(false);
    expect(data.criminal?.leader).toMatchObject({ userId: 502, count: 4, years: 8 });
    expect(data.criminal?.article).toEqual({ article: '105', title: null, count: 2 });
  });
});

describe('wrapped snapshots', () => {
  it('builds eligible groups once a day in the season and serves the stored year', async () => {
    const d1 = fixture();
    expect(await listEligibleWrappedChats(d1.db, 2026, '2026-12-14')).toEqual([chat]);
    expect(await runWrappedSnapshots({ DB: d1.db } as Env, new Date('2026-06-01T00:00:00Z'))).toEqual({ built: 0 });
    expect(await runWrappedSnapshots({ DB: d1.db } as Env, NOW)).toEqual({ built: 1 });
    // Already built through yesterday: nothing to do until the next day.
    expect(await runWrappedSnapshots({ DB: d1.db } as Env, NOW)).toEqual({ built: 0 });
    expect(await runWrappedSnapshots({ DB: d1.db } as Env, new Date('2026-12-16T00:10:00Z'))).toEqual({ built: 1 });
    // January closes the year at December 31 and stops rebuilding.
    expect(await runWrappedSnapshots({ DB: d1.db } as Env, new Date('2027-01-02T00:00:00Z'))).toEqual({ built: 1 });
    expect(await runWrappedSnapshots({ DB: d1.db } as Env, new Date('2027-01-03T00:00:00Z'))).toEqual({ built: 0 });
    expect(d1.rows('SELECT built_through FROM wrapped_snapshots')).toEqual([{ built_through: '2026-12-31' }]);

    const full = await readWrapped(d1.db, chat, 2026, viewer, { profanity: true, criminal: true });
    expect(full?.me?.title?.id).toBe('night');
    expect(full?.profanity?.leader?.name).toBe('Вован');
    const tame = await readWrapped(d1.db, chat, 2026, viewer, { profanity: false, criminal: false });
    expect(tame?.profanity).toBeNull();
    expect(tame?.criminal).toBeNull();
    expect(tame?.me?.profanity).toBeNull();
    expect(tame?.me?.titles.some(title => ['shoemaker', 'intellectual', 'recidivist', 'lawful'].includes(title.id)))
      .toBe(false);
    expect(await readWrapped(d1.db, chat, 2026, 999, { profanity: true, criminal: true })).toMatchObject({ me: null });
    expect(await readWrapped(d1.db, -5, 2026, viewer, { profanity: true, criminal: true })).toBeNull();
  });

  it.each(['sending', 'sent'])('freezes group and personal stories if a send races %s during the write', async state => {
    const d1 = fixture();
    await runWrappedSnapshots({ DB: d1.db }, NOW);
    const snapshot = () => [
      d1.rows('SELECT build_id,built_through,data_json FROM wrapped_snapshots'),
      d1.rows('SELECT * FROM wrapped_member_snapshots ORDER BY user_id'),
    ];
    const published = snapshot();
    d1.sqlite.exec('UPDATE stats_daily_user SET message_count=message_count+1');
    const tomorrow = new Date('2026-12-16T01:00:00Z');
    let raced = false;
    const db = new Proxy(d1.db, {
      get(target, key) {
        if (key !== 'batch') return Reflect.get(target, key);
        return async (statements: unknown[]) => {
          // The row was unpublished when the candidate was selected. Announce it after the
          // snapshot has been built, just before its conditional write runs.
          if (!raced && String((statements[0] as { sql?: string } | undefined)?.sql)
            .includes('INSERT INTO wrapped_snapshots')) {
            d1.sqlite.prepare('UPDATE wrapped_snapshots SET announcement_state=? WHERE chat_id=? AND year=?')
              .run(state, chat, 2026);
            raced = true;
          }
          return target.batch(statements as never);
        };
      },
    });
    expect(await runWrappedSnapshots({ DB: db }, tomorrow)).toEqual({ built: 0 });
    expect(raced).toBe(true);
    expect(snapshot()).toEqual(published);
  });

  it('drops a build when the stats are erased while it runs', async () => {
    const d1 = fixture();
    const db = d1.db;
    // The erasure lands between the build's reads and its write.
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== 'batch') return Reflect.get(target, key);
        return async (statements: unknown[]) => {
          d1.sqlite.prepare('DELETE FROM stats_daily_user WHERE chat_id = ?').run(chat);
          return target.batch(statements as never);
        };
      },
    });
    expect(await storeWrappedSnapshot(racing, chat, 2026, '2026-12-14', NOW)).toBe(0);
    expect(d1.rows('SELECT chat_id FROM wrapped_snapshots')).toEqual([]);
    expect(d1.rows('SELECT user_id FROM wrapped_member_snapshots')).toEqual([]);
  });

  it('stores nothing when the stats were erased before the build started', async () => {
    const d1 = fixture();
    d1.sqlite.prepare('DELETE FROM stats_daily_user WHERE chat_id = ?').run(chat);
    expect(await storeWrappedSnapshot(d1.db, chat, 2026, '2026-12-14', NOW)).toBe(0);
    expect(d1.rows('SELECT chat_id FROM wrapped_snapshots')).toEqual([]);
  });

  it('keeps member rows tied to the build that passed the check', async () => {
    const d1 = fixture();
    expect(await storeWrappedSnapshot(d1.db, chat, 2026, '2026-12-14', NOW)).toBe(5);
    expect(await storeWrappedSnapshot(d1.db, chat, 2026, '2026-12-14', NOW)).toBe(5);
    expect(d1.rows('SELECT COUNT(*) AS n FROM wrapped_member_snapshots')).toEqual([{ n: 5 }]);
  });

  it('moves past groups that stay blocked instead of retrying them every run', async () => {
    const d1 = createRealD1();
    const user = d1.sqlite.prepare(
      'INSERT INTO stats_daily_user (chat_id, day, user_id, message_count, word_count) VALUES (?,?,?,?,?)');
    for (const id of [-1, -2, -3]) {
      for (let i = 0; i < 40; i++) for (const member of [1, 2, 3]) user.run(id, day(i), member, 10, 50);
    }
    // The two busiest groups have a day whose async counts never land.
    const pending = d1.sqlite.prepare(`INSERT INTO stats_daily_pipeline_progress
      (chat_id, day, category, accepted_seq, completed_seq, pending_count, failed_count, completed_through_ts, updated_at)
      VALUES (?, '2026-12-14', 'profanity', 1, 0, 1, 0, 0, 0)`);
    pending.run(-1);
    pending.run(-2);
    // The single daily run must still find the available group.
    expect(await runWrappedSnapshots({ DB: d1.db }, NOW, 1)).toEqual({ built: 1 });
    expect(d1.rows('SELECT chat_id FROM wrapped_snapshots')).toEqual([{ chat_id: -3 }]);
  });

  it('rotates only within the oldest snapshot bucket before considering newer ones', async () => {
    const d1 = createRealD1();
    const user = d1.sqlite.prepare(
      'INSERT INTO stats_daily_user (chat_id, day, user_id, message_count, word_count) VALUES (?,?,?,?,?)');
    for (const id of [-1, -2, -3]) {
      for (let i = 0; i < 40; i++) for (const member of [1, 2, 3]) user.run(id, day(i), member, 10, 50);
    }
    const snapshot = d1.sqlite.prepare(`INSERT INTO wrapped_snapshots
      (chat_id, year, built_through, built_at, data_json) VALUES (?, 2026, ?, 0, '{}')`);
    snapshot.run(-2, '2026-12-10');
    snapshot.run(-3, '2026-12-15');
    // With three stale groups this date's offset starts at the newer -3 if applied to all.
    expect(Math.floor(Date.parse('2026-12-17T01:00:00Z') / 86_400_000) % 3).toBe(2);
    expect(await runWrappedSnapshots({ DB: d1.db }, new Date('2026-12-17T01:00:00Z'), 1)).toEqual({ built: 1 });
    expect(d1.rows('SELECT chat_id, built_through FROM wrapped_snapshots ORDER BY chat_id')).toEqual([
      { chat_id: -3, built_through: '2026-12-15' },
      { chat_id: -2, built_through: '2026-12-10' },
      { chat_id: -1, built_through: '2026-12-16' },
    ]);
  });

  it('waits 48 hours after the year ends for pending counts, not longer', async () => {
    const d1 = createRealD1();
    const user = d1.sqlite.prepare(
      'INSERT INTO stats_daily_user (chat_id, day, user_id, message_count, word_count) VALUES (?,?,?,?,?)');
    for (let i = 0; i < 40; i++) for (const member of [1, 2, 3]) user.run(-7, day(i), member, 10, 50);
    d1.sqlite.prepare(`INSERT INTO stats_daily_pipeline_progress
      (chat_id, day, category, accepted_seq, completed_seq, pending_count, failed_count, completed_through_ts, updated_at)
      VALUES (-7, '2026-12-31', 'profanity', 1, 0, 1, 0, 0, 0)`).run();
    const run = (at: string) => runWrappedSnapshots({ DB: d1.db } as Env, new Date(at), 1);
    expect((await run('2027-01-02T23:59:00Z')).built).toBe(0);
    expect((await run('2027-01-03T00:00:00Z')).built).toBe(1);
    expect(d1.rows('SELECT built_through FROM wrapped_snapshots')).toEqual([{ built_through: '2026-12-31' }]);
  });

  it('names no writer when nobody wrote words', async () => {
    const d1 = createRealD1();
    seed(d1, [viewer, 502, 503].map(id => ({ user: id, day: day(0), messages: 50, words: 0, voice: 30 })));
    const { data } = await buildChatWrapped(d1.db, chat, { year: 2026, now: NOW });
    expect(data.writer).toBeNull();
    expect(data.laconic).toBeNull();
  });

  it('names a forward-only postman and counts anonymous circles for the group', async () => {
    const d1 = fixture();
    const forward = d1.sqlite.prepare(`INSERT INTO stats_forwards
      (chat_id, message_id, day, user_id, username, source_type, channel_id, channel_title) VALUES (?,?,?,?,?,?,?,?)`);
    // Renamed mid-year: the old handle sorts after the new one but is older.
    forward.run(chat, 99, day(2), 506, 'Яшка', 'channel', -100500, 'Мемы для своих');
    for (let i = 0; i < 4; i++) forward.run(chat, 100 + i, day(3), 506, 'Почтальон', 'other', null, null);
    d1.sqlite.prepare(`INSERT INTO stats_daily_user (chat_id, day, user_id, message_count, word_count, video_note_count)
      VALUES (?,?,?,?,?,?)`).run(chat, day(5), 0, 9, 0, 9);
    const { data, members } = await buildChatWrapped(d1.db, chat, { year: 2026, now: NOW });
    expect(data.forwards?.postman).toMatchObject({ userId: 506, name: 'Почтальон', count: 5 });
    expect(data.circles).toMatchObject({ count: 18, leader: { name: 'Кот', count: 9 } });
    expect(members.some(member => member.userId === 0)).toBe(false);
  });

  it('lists snapshot chats beyond the bound-parameter limit', async () => {
    const d1 = createRealD1();
    const insert = d1.sqlite.prepare(`INSERT INTO wrapped_snapshots (chat_id, year, built_through, built_at, data_json)
      VALUES (?, 2026, '2026-12-14', 0, '{}')`);
    const ids = Array.from({ length: 150 }, (_, i) => -1000 - i);
    for (const id of ids) insert.run(id);
    expect((await listWrappedChats(d1.db, 2026, ids)).sort()).toEqual([...ids].sort());
  });

  it('skips quiet groups', async () => {
    const d1 = createRealD1();
    seed(d1, [{ user: viewer, day: day(0), messages: WRAPPED_MIN.messages - 1 }]);
    expect(await listEligibleWrappedChats(d1.db, 2026, '2026-12-14')).toEqual([]);
  });
});

describe('wrapped helpers', () => {
  it('chooses the year and season by the calendar', () => {
    expect(defaultWrappedYear(new Date('2027-01-10T00:00:00Z'))).toBe(2026);
    expect(defaultWrappedYear(NOW)).toBe(2026);
    expect(isWrappedSeason(NOW)).toBe(true);
    expect(isWrappedSeason(new Date('2026-06-01T00:00:00Z'))).toBe(false);
    expect(parseWrappedYear('2025', NOW)).toBe(2025);
    expect(parseWrappedYear('2030', NOW)).toBeNull();
    expect(parseWrappedYear('abc', NOW)).toBeNull();
    expect(wrappedJobYear(NOW)).toBe(2026);
    expect(wrappedJobYear(new Date('2027-01-20T00:00:00Z'))).toBe(2026);
    expect(wrappedJobYear(new Date('2026-11-30T00:00:00Z'))).toBeNull();
    expect(wrappedThrough(2026, new Date('2027-01-05T00:00:00Z'))).toBe('2026-12-31');
  });

  it('counts streaks and gaps between active days', () => {
    expect(longestStreak(['2026-01-01', '2026-01-02', '2026-01-04', '2026-01-05', '2026-01-06'])).toBe(3);
    expect(longestGap(['2026-01-01', '2026-02-01'])).toBe(30);
    expect(maskWord('привет')).toBe('п*****');
  });

  it('gives a title by the strongest difference and falls back to the soul of the party', () => {
    const base: TitleFacts = {
      messages: 300, rank: 5, members: 10, share: 0.05, words: 1500, wordsPerMessage: 5, chatWordsPerMessage: 5,
      buckets: { night: 0.1, morning: 0.2, noon: 0.4, evening: 0.3 },
      chatBuckets: { night: 0.1, morning: 0.2, noon: 0.4, evening: 0.3 }, chatWeekdayNoonShare: 0.3,
      weekdayNoonShare: 0.2, activeDays: 50, days: 300, streak: 5, gap: 10, loudShare: 0.05,
      voiceShare: 0, circleShare: 0, forwardShare: 0,
      profanity: { own: 10, rate: 0.005, chatRate: 0.005 }, criminal: { own: 0, chat: 1 },
    };
    expect(pickWrappedTitles(base)).toEqual([{ id: 'soul', value: 0.05 }]);
    const writer = pickWrappedTitles({ ...base, wordsPerMessage: 15, voiceShare: 0.3 });
    expect(writer.map(t => t.id)).toEqual(['writer', 'podcaster']);
    expect(pickWrappedTitles({ ...base, criminal: { own: 0, chat: 30 } })[0].id).toBe('lawful');
  });
});

/** Plays the client script against a minimal DOM and returns the HTML of every slide. */
async function playWrapped(lang: string, data: unknown): Promise<string[]> {
  const element = (): any => ({
    style: { setProperty() {} }, classList: { add() {}, remove() {} }, listeners: {},
    addEventListener(type: string, run: () => void) { this.listeners[type] = run; },
    append() {}, cloneNode: element, querySelector: element, querySelectorAll: () => [],
    lastElementChild: { offsetTop: 0, offsetHeight: 0 }, clientHeight: 0, textContent: '', innerHTML: '',
  });
  const ids: Record<string, any> = { stage: element(), prev: element(), next: element() };
  const document = { ...element(), documentElement: { ...element(), lang }, getElementById: (id: string) => ids[id] ?? null };
  const window = { innerHeight: 844, addEventListener() {} };
  const fetch = async () => Response.json(data);
  // Fonts never load here, so the summary slide does not try to draw its canvas picture.
  Object.assign(document, { fonts: { load: () => new Promise(() => {}), ready: new Promise(() => {}) } });
  new Function('document', 'window', 'location', 'fetch', 'requestAnimationFrame', WRAPPED_SCRIPT)(
    document, window, { search: '?chatId=' + chat + '&year=2026' }, fetch, () => 0);
  await vi.waitFor(() => expect(ids.stage.innerHTML).toContain('class="bars"'));
  const slides = [ids.stage.innerHTML];
  while (!ids.next.disabled) {
    ids.next.listeners.click();
    slides.push(ids.stage.innerHTML);
  }
  return slides;
}

describe('wrapped routes and page', () => {
  async function env(d1: RealD1) {
    const value = { DB: d1.db, HISTORY: { get: async () => null }, TOKEN: 'test', SECRET: 'test-secret' } as unknown as Env;
    const cookie = (await createTelegramSessionCookie(value, { id: viewer, auth_date: 0 })).split(';')[0];
    return { value, cookie };
  }

  it('only sends a queued group once across concurrent ticks and daily refreshes', async () => {
    const d1 = fixture();
    const { value } = await env(d1);
    value.PUBLIC_URL = 'https://example.test';
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', send);
    await runWrappedSnapshots(value, NOW);
    await sendQueuedWrappedAnnouncements(value);
    expect(send).not.toHaveBeenCalled();
    d1.sqlite.exec("UPDATE wrapped_snapshots SET announcement_state = 'queued'");
    await Promise.all([sendQueuedWrappedAnnouncements(value), sendQueuedWrappedAnnouncements(value)]);
    await runWrappedSnapshots(value, new Date('2026-12-16T12:00:00Z'));
    await sendQueuedWrappedAnnouncements(value);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(send.mock.calls[0][1].body))).toMatchObject({
      chat_id: chat, reply_markup: { inline_keyboard: [[{
        url: 'https://example.test/admin/wrapped?chatId=-2001&year=2026&utm_source=telegram&utm_medium=bot&utm_campaign=wrapped_2026',
      }]] },
    });
    expect(d1.rows('SELECT announcement_state FROM wrapped_snapshots')).toEqual([{ announcement_state: 'sent' }]);
  });

  it.each(['admins', 'erasing'])('skips queued groups with restricted access: %s', async reason => {
    const d1 = fixture();
    const { value } = await env(d1);
    value.PUBLIC_URL = 'https://example.test';
    await runWrappedSnapshots(value, NOW);
    d1.sqlite.exec("UPDATE wrapped_snapshots SET announcement_state = 'queued'");
    if (reason === 'admins') {
      d1.sqlite.prepare('INSERT INTO app_settings(scope, settings_json) VALUES (?, ?)')
        .run('chat:' + chat, JSON.stringify({ version: 1, dashboardAccess: 'admins' }));
    } else {
      d1.sqlite.prepare('INSERT INTO chat_erasure_jobs(chat_id,generation,requested_at,updated_at) VALUES (?,?,1,1)')
        .run(chat, 'test');
    }
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    await sendQueuedWrappedAnnouncements(value);
    expect(send).not.toHaveBeenCalled();
    expect(d1.rows('SELECT announcement_state FROM wrapped_snapshots')).toEqual([{ announcement_state: 'skipped' }]);
  });

  it('does not retry a rejected notification or send during a dry run', async () => {
    const d1 = fixture();
    const { value } = await env(d1);
    value.PUBLIC_URL = 'https://example.test';
    await runWrappedSnapshots(value, NOW);
    d1.sqlite.exec("UPDATE wrapped_snapshots SET announcement_state = 'queued'");
    const send = vi.fn(async () => Response.json({ ok: false }, { status: 403 }));
    vi.stubGlobal('fetch', send);
    await sendQueuedWrappedAnnouncements({ ...value, DRY_RUN: 'true' });
    expect(send).not.toHaveBeenCalled();
    await sendQueuedWrappedAnnouncements(value);
    await sendQueuedWrappedAnnouncements(value);
    expect(send).toHaveBeenCalledTimes(1);
    expect(d1.rows('SELECT announcement_state FROM wrapped_snapshots')).toEqual([{ announcement_state: 'failed' }]);
  });

  it('keeps Telegram attribution through login and deduplicates authorized viewers', async () => {
    const d1 = fixture();
    const { value, cookie } = await env(d1);
    await runWrappedSnapshots(value, NOW);
    d1.sqlite.exec("UPDATE wrapped_snapshots SET announcement_state = 'sent'");
    const base = 'https://example.test/admin';
    const query = '?chatId=' + chat + '&year=2026';
    const landing = await handleAdminRequest(new Request(base + '/wrapped' + query +
      '&utm_source=telegram&utm_medium=bot&utm_campaign=wrapped_2026'), value);
    const login = await handleAdminRequest(new Request(new URL(landing.headers.get('Location')!, base)), value);
    expect(await login.text()).toContain('/admin/wrapped' + query + '&via=telegram');
    expect(d1.rows('SELECT telegram_landings, login_landings FROM wrapped_snapshots'))
      .toEqual([{ telegram_landings: 1, login_landings: 1 }]);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, result: { status: 'member' } })));
    const recap = await handleAdminRequest(new Request(base + '/api/wrapped' + query + '&via=telegram', { headers: { Cookie: cookie } }), value);
    const proof = recap.headers.get('X-Wrapped')!;
    const record = (event: string, receipt = proof, source = 'telegram') => handleAdminRequest(new Request(
      base + '/api/wrapped/event' + query + '&source=' + source + '&event=' + event, {
        method: 'POST', headers: { Origin: 'https://example.test', Cookie: cookie, 'X-Wrapped': receipt },
      }), value);
    expect((await record('cover', 'invalid')).status).toBe(403);
    expect((await record('cover', proof, 'banner')).status).toBe(403);
    expect((await record('invalid')).status).toBe(400);
    expect((await record('cover')).status).toBe(204);
    expect((await record('cover')).status).toBe(204);
    expect(d1.rows('SELECT source,event,hits,active_author FROM wrapped_engagement'))
      .toEqual([{ source: 'telegram', event: 'cover', hits: 2, active_author: 1 }]);
    const report = d1.rows(readFileSync('scripts/wrapped-report.sql', 'utf8'));
    expect(report).toHaveLength(2);
    expect(report[0]).toMatchObject({ source: 'all', viewers: 1, authors_viewed: 1, reached_final: 0 });
    d1.sqlite.exec("DELETE FROM wrapped_engagement; UPDATE wrapped_snapshots SET build_id = 'new'");
    await record('cover');
    expect(d1.rows('SELECT * FROM wrapped_engagement')).toEqual([]);
    const banner = await handleAdminRequest(new Request(base + '/wrapped' + query + '&via=banner'), value);
    expect(banner.headers.get('Location')).toContain('&via=banner');
  });

  it('serves the year to a chat member and refuses outsiders and bad input', async () => {
    const d1 = fixture();
    const { value, cookie } = await env(d1);
    await runWrappedSnapshots({ DB: d1.db } as Env, NOW);
    let status = 'member';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, result: { status } })));
    const get = (query: string) => handleAdminRequest(
      new Request('https://example.test/admin/api/wrapped?' + query, { headers: { Cookie: cookie } }), value);

    const ok = await get('chatId=' + chat + '&year=2026');
    expect(ok.status).toBe(200);
    const body = await ok.json() as { me: { name: string } | null; year: number };
    expect(body.year).toBe(2026);
    expect(body.me?.name).toBe('Артур');
    expect((await get('chatId=5')).status).toBe(400);
    expect((await get('chatId=' + chat + '&year=2025')).status).toBe(404);
    expect((await get('chatId=' + chat + '&year=1999')).status).toBe(400);
    status = 'left';
    expect((await get('chatId=' + chat + '&year=2026')).status).toBe(403);
  });

  it('redirects a signed-out visitor and renders the stories page for a signed-in one', async () => {
    const d1 = fixture();
    const { value, cookie } = await env(d1);
    const out = await handleAdminRequest(new Request('https://example.test/admin/wrapped?chatId=' + chat), value);
    expect(out.status).toBe(302);
    const target = out.headers.get('Location')!;
    const year = defaultWrappedYear();
    expect(target).toBe('/admin?open=wrapped&chatId=' + chat + '&year=' + year);
    const login = await handleAdminRequest(new Request('https://example.test' + target), value);
    const path = '/admin/wrapped?chatId=' + chat + '&year=' + year;
    expect(await login.text()).toContain('window.location.replace("' + path + '")');
    const signedIn = await handleAdminRequest(new Request('https://example.test' + target, {
      headers: { Cookie: cookie },
    }), value);
    expect(signedIn.headers.get('Location')).toBe(path);
    const page = await handleAdminRequest(
      new Request('https://example.test/admin/wrapped?chatId=' + chat, { headers: { Cookie: cookie } }), value);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('/admin/api/wrapped');
  });

  it.each([
    ['ru', 'А потом отдельно тебя', 'Теперь<br>ты'],
    ['en', 'and then you on your own', 'Now,<br>you'],
  ])('promises a personal part only to a viewer who has one (%s)', async (lang, promise, divider) => {
    const d1 = fixture();
    await runWrappedSnapshots({ DB: d1.db } as Env, NOW);
    const modules = { profanity: true, criminal: true };
    const withMe = await playWrapped(lang, await readWrapped(d1.db, chat, 2026, viewer, modules));
    const withoutMe = await playWrapped(lang, await readWrapped(d1.db, chat, 2026, 999, modules));
    expect(withMe[0]).toContain(promise);
    expect(withMe.join('')).toContain(divider);
    expect(withoutMe[0]).toContain('PED');
    expect(withoutMe[0]).not.toContain(promise);
    expect(withoutMe.join('')).not.toContain(divider);
    // Other chat members can look these numbers up in the dashboard.
    expect(withMe.join('')).not.toMatch(/видишь только ты|only you see/i);
  });

  it('spells out what the dossier numbers count', async () => {
    const d1 = fixture();
    await runWrappedSnapshots({ DB: d1.db } as Env, NOW);
    const modules = { profanity: true, criminal: true };
    const dossier = async (user: number) => (await playWrapped('ru', await readWrapped(d1.db, chat, 2026, user, modules)))
      .find(html => html.includes('досье')) ?? '';
    // The number under a card's label, as rendered.
    const value = (html: string, label: string) =>
      html.match(new RegExp('<div class="lab">' + label + '</div><div class="big"[^>]*>([^<]+)<'))?.[1];
    const mine = await dossier(viewer);
    expect(value(mine, 'Голосовые')).toBe('0 минут');
    expect(mine).toContain('Ни одного. Бережём уши.');
    expect(value(mine, 'Репосты')).toBe('0');
    expect(mine).toContain('Только своё. Уважаем.');
    const voiced = await dossier(503);
    expect(value(voiced, 'Голосовые')).toBe('60 минут');
    expect(voiced).toContain('Кто-то это слушал.');
    expect(value(voiced, 'Репосты')).toBe('1');
    expect(voiced).toMatch(/Каждое \d+-е сообщение — чужое\./);
    const villain = await dossier(502);
    expect(value(villain, 'УК РФ, эпизоды')).toBe('4');
    expect(villain).toContain('8 лет. Адвоката уже вызвали.');
    expect(value(villain, 'Мат')).toBe('190');
    expect(villain).toContain('1-е место в чате.');
    expect(value(villain, 'Кружочки')).toBe('0');
    expect(villain).toMatch(/Кружочки<\/div><div class="big"[^>]*>0<\/div><p[^>]*>Ни одного\.<\/p>/);
    const circles = await dossier(504);
    expect(value(circles, 'Кружочки')).toBe('9');
    expect(circles).toContain('Лицо примелькалось.');
  });

  it('never shows zero minutes to a member who sent short voice messages', async () => {
    const d1 = fixture();
    d1.sqlite.prepare(`UPDATE stats_daily_user SET voice_count = 1, voice_duration_seconds = 45
      WHERE chat_id = ? AND user_id = ? AND day = ?`).run(chat, viewer, day(3));
    await runWrappedSnapshots({ DB: d1.db } as Env, NOW);
    const data = await readWrapped(d1.db, chat, 2026, 503, { profanity: true, criminal: true });
    const voiceCard = async (lang: string, voiceMinutes: number, voiceCount?: number) => {
      const slides = await playWrapped(lang, { ...data, me: { ...data!.me, voiceMinutes, voiceCount } });
      const label = lang === 'ru' ? 'Голосовые' : 'Voice';
      return slides.join('').match(new RegExp(
        '<div class="lab">' + label + '</div><div class="big"[^>]*>([^<]+)</div><p[^>]*>([^<]+)</p>'))?.slice(1);
    };
    expect(await voiceCard('ru', 0, 2)).toEqual(['Меньше минуты', 'Кто-то это слушал.']);
    expect(await voiceCard('en', 0, 2)).toEqual(['Under a minute', 'Someone listened to this.']);
    expect(await voiceCard('ru', 0, 0)).toEqual(['0 минут', 'Ни одного. Бережём уши.']);
    // Snapshots built before voiceCount only know the minutes.
    expect(await voiceCard('ru', 5)).toEqual(['5 минут', 'Кто-то это слушал.']);
    expect(await voiceCard('ru', 0)).toEqual(['0 минут', 'Ни одного. Бережём уши.']);

    // 45 seconds must not round up to «1 минута» in the snapshot.
    const mine = await readWrapped(d1.db, chat, 2026, viewer, { profanity: true, criminal: true });
    expect(mine!.me).toMatchObject({ voiceMinutes: 0, voiceCount: 1 });
  });

  it('keeps the client script inside one raw template and the dashboard entry wired', () => {
    // Divider slides and a scope pill keep group numbers apart from the viewer's own.
    expect(WRAPPED_SCRIPT).toContain("id: 'part-chat'");
    expect(WRAPPED_SCRIPT).toContain("id: 'part-me'");
    expect(WRAPPED_SCRIPT).toContain("scopeChat: 'Весь чат', scopeMe: 'Только ты'");
    expect(WRAPPED_SCRIPT).toContain("scopeChat: 'Whole chat', scopeMe: 'Just you'");
    expect(WRAPPED_SCRIPT).toContain("var personal = { 'part-me': 1, you: 1, rhythm: 1, dossier: 1, title: 1 };");
    expect(WRAPPED_SCRIPT).toContain("slide.scope = personal[slide.id] ? 'me' : 'chat'");
    expect(WRAPPED_SCRIPT).not.toContain('`');
    expect(WRAPPED_SCRIPT).not.toContain('</script');
    expect(() => new Function(WRAPPED_SCRIPT)).not.toThrow();
    expect(renderWrappedHtml('en')).toContain('<html lang="en">');
    const html = renderAdminHtml({ principal: { type: 'telegram', username: 'a', telegramId: viewer },
      wrapped: { year: 2026, season: true } });
    expect(html).toContain('id="wrappedLink"');
    expect(html).toContain('id="wrappedBanner"');
    expect(html).toContain('const WRAPPED_SEASON = true;');
  });
});
