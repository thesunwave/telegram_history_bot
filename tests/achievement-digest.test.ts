import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/core/env';
import { createRealD1 } from './helpers/real-d1';
import { announceBadges } from '../src/features/achievements/announce';
import { digestMessage, nextDigestAt, sendBadgeDigests } from '../src/features/achievements/digest';
import { setAwardCards, setEnrolled, setGroupEnabled, setGroupTimeZone } from '../src/features/achievements/repository';
import { memberProfile, profileText } from '../src/features/achievements/profile';
import { PERSONAL_BADGES } from '../src/features/achievements/rules';
import { CONVERSATION_BADGES } from '../src/features/achievements/social-score';

const chat = -321;
const first = 101, masha = 102, petya = 103, kolya = 104, quiet = 105;
const slot = Date.parse('2026-12-03T17:00:00Z') / 1000;

async function fixture() {
  const real = createRealD1();
  const env = { DB: real.db, TOKEN: 'token' } as Env;
  await setGroupEnabled(real.db, chat, true);
  for (const user of [first, masha, petya, kolya, quiet]) await setEnrolled(real.db, chat, user, true);
  const name = real.sqlite.prepare('INSERT INTO stats_chat_user_profile(chat_id,user_id,username) VALUES (?,?,?)');
  for (const [user, title] of [[first, 'Первый'], [masha, 'Маша'], [petya, 'Петя'], [kolya, 'Коля']] as const) {
    name.run(chat, user, title);
  }
  // The queue trigger stamps the real clock. Pin it to the morning of the digest day.
  const award = (user: number, badge: string, day: string, at = slot - 10 * 3600) => {
    real.sqlite.prepare(`INSERT INTO achievement_awards
      (chat_id,user_id,badge_id,earned_day,result) VALUES (?,?,?,?,'итог')`).run(chat, user, badge, day);
    real.sqlite.prepare(`UPDATE achievement_awards SET live_at=?,announce_at=?
      WHERE chat_id=? AND user_id=? AND badge_id=?`).run(at, at, chat, user, badge);
  };
  return { ...real, env, award };
}

const ok = () => Response.json({ ok: true, result: { message_id: 5 } });
const isDigest = (init: unknown) => String(JSON.parse(String((init as RequestInit).body)).text).startsWith('Бейджи за день');
const sends = (send: { mock: { calls: unknown[][] } }) => send.mock.calls
  .filter(([url]) => String(url).endsWith('/sendMessage'));
// The evening digest messages, and the instant one-line announcements for first finders.
const messages = (send: { mock: { calls: unknown[][] } }) => sends(send)
  .filter(([, init]) => isDigest(init)).map(([, init]) => JSON.parse(String((init as RequestInit).body)));
const instant = (send: { mock: { calls: unknown[][] } }) => sends(send).filter(([, init]) => !isDigest(init));

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('evening badge digest', () => {
  it('schedules the digest for the next 20:00 Moscow slot', () => {
    expect(nextDigestAt(slot - 1)).toBe(slot);
    expect(nextDigestAt(slot)).toBe(slot + 86400);
    expect(nextDigestAt(Date.parse('2026-12-03T00:00:00Z') / 1000)).toBe(slot);
    // 20:00 in Vladivostok (UTC+10) is 10:00 UTC; in Kaliningrad (UTC+2) it is 18:00 UTC.
    expect(nextDigestAt(slot, 'Asia/Vladivostok')).toBe(slot + 17 * 3600);
    expect(nextDigestAt(slot, 'Europe/Kaliningrad')).toBe(slot + 3600);
    expect(nextDigestAt(slot, 'UTC')).toBe(slot + 3 * 3600);
  });

  it('routes the digest to 20:00 on the group clock', async () => {
    const f = await fixture();
    await setGroupTimeZone(f.db, chat, 'Asia/Vladivostok');
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await announceBadges(f.env, slot - 3600);
    expect(f.rows('SELECT digest_at FROM achievement_awards WHERE user_id=?', [masha]))
      .toEqual([{ digest_at: nextDigestAt(slot - 3600, 'Asia/Vladivostok') }]);
    expect(nextDigestAt(slot - 3600, 'Asia/Vladivostok')).toBe(Date.parse('2026-12-04T10:00:00Z') / 1000);
  });

  it('collects everyone after the first finder into one message with rarity', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    f.award(petya, 'tomorrow', '2026-12-02');
    f.award(kolya, 'night-shift', '2026-12-02');
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    const morning = slot - 8 * 3600;
    await announceBadges(f.env, morning);
    // The earliest holder of each badge keeps the instant photo: Первый and Коля.
    const photos = instant(send);
    expect(photos).toHaveLength(2);
    expect(f.rows('SELECT user_id,digest_at FROM achievement_awards WHERE digest_at>0 ORDER BY user_id'))
      .toEqual([{ user_id: masha, digest_at: slot }, { user_id: petya, digest_at: slot }]);

    await sendBadgeDigests(f.env, slot - 1);
    expect(messages(send)).toHaveLength(0);
    f.award(quiet, 'tomorrow', '2026-12-03', slot - 120);
    await announceBadges(f.env, slot - 60);
    await Promise.all([sendBadgeDigests(f.env, slot), sendBadgeDigests(f.env, slot)]);
    const [digest, ...rest] = messages(send);
    expect(rest).toHaveLength(0);
    expect(digest.chat_id).toBe(chat);
    expect(digest.text).toBe('Бейджи за день\n\n🔁 «До завтра» — Маша, Петя, Участник\nЕсть у 4 из 5');
    expect(digest.entities.map((e: { offset: number; length: number; url: string }) =>
      [digest.text.slice(e.offset, e.offset + e.length), e.url])).toEqual([
      ['Маша', 'tg://user?id=' + masha], ['Петя', 'tg://user?id=' + petya], ['Участник', 'tg://user?id=' + quiet],
    ]);
    expect(f.rows('SELECT count(*) AS n FROM achievement_awards WHERE digest_at>0')).toEqual([{ n: 0 }]);
  });

  it('retries a rate-limited digest and drops pending ones when cards are turned off', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: false, error_code: 429, parameters: { retry_after: 30 } }, { status: 429 }));
    await announceBadges(f.env, slot - 3600);
    await sendBadgeDigests(f.env, slot);
    expect(messages(send)).toHaveLength(1);
    expect(f.rows('SELECT digest_at FROM achievement_awards WHERE user_id=?', [masha]))
      .toEqual([{ digest_at: slot + 300 }]);
    send.mockImplementation(async () => ok());
    await sendBadgeDigests(f.env, slot + 300);
    expect(messages(send)).toHaveLength(2);

    f.award(petya, 'tomorrow', '2026-12-03', slot + 400);
    await announceBadges(f.env, slot + 400);
    await setAwardCards(f.db, chat, false);
    await setAwardCards(f.db, chat, true);
    await sendBadgeDigests(f.env, slot + 86400);
    expect(messages(send)).toHaveLength(2);
  });

  it('never sends a second first-finder photo once one is out', async () => {
    const f = await fixture();
    f.award(masha, 'tomorrow', '2026-12-02', slot - 100);
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await announceBadges(f.env, slot - 50);
    // Same day and second as Маша, but a smaller user id: it would sort first.
    f.award(first, 'tomorrow', '2026-12-02', slot - 100);
    await announceBadges(f.env, slot - 40);
    expect(instant(send)).toHaveLength(1);
    expect(f.rows('SELECT user_id FROM achievement_awards WHERE digest_at>0')).toEqual([{ user_id: first }]);
  });

  it('does not send a digest when cards are turned off during preparation', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await announceBadges(f.env, slot - 3600);
    const prepare = f.db.prepare.bind(f.db);
    const db = { ...f.db, prepare: (sql: string) => {
      if (sql.includes('stats_chat_user_profile')) f.sqlite.prepare('UPDATE achievement_groups SET award_cards=0').run();
      return prepare(sql);
    } } as typeof f.db;
    await sendBadgeDigests({ ...f.env, DB: db }, slot);
    expect(messages(send)).toHaveLength(0);
  });

  it('keeps a crowded digest within the Telegram limit', () => {
    const badges = [...PERSONAL_BADGES, ...CONVERSATION_BADGES];
    const entries = badges.flatMap((badge, b) =>
      Array.from({ length: 12 }, (_, i) => ({ user_id: 1000 + b * 100 + i, badge_id: badge.id })));
    const names = new Map(entries.map(entry => [entry.user_id, 'x'.repeat(64)]));
    const { text, entities } = digestMessage(entries, names, { members: 200, holders: {} });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain('Все бейджи видны в /profile.');
    for (const e of entities) expect(text.slice(e.offset, e.offset + e.length)).toBe('x'.repeat(64));
  });

  it('keeps an award inserted after routing out of the instant photos', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await announceBadges(f.env, slot - 3600);
    const prepare = f.db.prepare.bind(f.db);
    const db = { ...f.db, prepare: (sql: string) => {
      if (sql.startsWith('SELECT chat_id,user_id,badge_id')) f.award(masha, 'tomorrow', '2026-12-02', slot - 1000);
      return prepare(sql);
    } } as typeof f.db;
    await announceBadges({ ...f.env, DB: db }, slot - 900);
    expect(instant(send)).toHaveLength(1);
    await announceBadges(f.env, slot - 800);
    expect(instant(send)).toHaveLength(1);
    expect(f.rows('SELECT user_id FROM achievement_awards WHERE digest_at>0')).toEqual([{ user_id: masha }]);
  });

  it('stops retrying a rate-limited digest once the window has passed', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: false, error_code: 429, parameters: { retry_after: 86400 } }, { status: 429 }));
    await announceBadges(f.env, slot - 3600);
    await sendBadgeDigests(f.env, slot);
    expect(f.rows('SELECT digest_at FROM achievement_awards WHERE user_id=?', [masha])).toEqual([{ digest_at: slot + 86400 }]);
    await sendBadgeDigests(f.env, slot + 86400);
    expect(messages(send)).toHaveLength(2);
    expect(f.rows('SELECT digest_at FROM achievement_awards WHERE user_id=?', [masha])).toEqual([{ digest_at: 0 }]);
  });

  it('keeps a first finder retry pending after later holders were listed in a digest', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) =>
      !isDigest(init)
        ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7200 } }, { status: 429 })
        : ok());
    // The retry is scheduled from the real clock and only within a day of live_at. Pin the clock
    // to the run time, or the test stops requeueing once the calendar passes the fixture dates.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((slot - 600) * 1000);
    await announceBadges(f.env, slot - 600);
    const [{ announce_at: retry }] = f.rows('SELECT announce_at FROM achievement_awards WHERE user_id=?', [first]);
    expect(retry).toBeGreaterThan(slot);
    await sendBadgeDigests(f.env, slot);
    expect(messages(send)).toHaveLength(1);
    send.mockImplementation(async () => ok());
    await announceBadges(f.env, retry);
    const photos = instant(send);
    expect(photos).toHaveLength(2);
    expect(f.rows('SELECT digest_at FROM achievement_awards WHERE user_id=?', [first])).toEqual([{ digest_at: null }]);
  });

  it('shows rarity in the member profile', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    const text = profileText('Маша', await memberProfile(f.env, chat, masha, masha));
    expect(text).toContain('🏅 До завтра · 2026-12-02\nДва дня подряд в чате. Привычка формируется.\nЕсть у 2 из 5');
  });
});
