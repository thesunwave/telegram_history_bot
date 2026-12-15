import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/core/env';
import { createRealD1 } from './helpers/real-d1';
import { announceBadges } from '../src/features/achievements/announce';
import { dropPendingDigests } from '../src/features/achievements/digest';
import { setEnrolled, setGroupEnabled } from '../src/features/achievements/repository';
import { memberProfile, profileText } from '../src/features/achievements/profile';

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
  // The queue trigger stamps the real clock. Pin it to a fixed morning.
  const award = (user: number, badge: string, day: string, at = slot - 10 * 3600) => {
    real.sqlite.prepare(`INSERT INTO achievement_awards
      (chat_id,user_id,badge_id,earned_day,result) VALUES (?,?,?,?,'итог')`).run(chat, user, badge, day);
    real.sqlite.prepare(`UPDATE achievement_awards SET live_at=?,announce_at=?
      WHERE chat_id=? AND user_id=? AND badge_id=?`).run(at, at, chat, user, badge);
  };
  return { ...real, env, award };
}

const ok = () => Response.json({ ok: true, result: { message_id: 5 } });
const sends = (send: { mock: { calls: unknown[][] } }) => send.mock.calls
  .filter(([url]) => String(url).endsWith('/sendMessage'));
const settled = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.rows('SELECT user_id FROM achievement_awards WHERE digest_at=0 ORDER BY user_id').map(row => row.user_id);

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('first finder announcements', () => {
  it('posts only the first finder of each badge and settles everyone else quietly', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    f.award(petya, 'tomorrow', '2026-12-02');
    f.award(kolya, 'night-shift', '2026-12-02');
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await announceBadges(f.env, slot - 8 * 3600);
    // The earliest holder of each badge keeps the instant line: Первый and Коля.
    expect(sends(send)).toHaveLength(2);
    expect(settled(f)).toEqual([masha, petya]);
    expect(f.rows('SELECT count(*) AS n FROM achievement_awards WHERE digest_at>0')).toEqual([{ n: 0 }]);

    f.award(quiet, 'tomorrow', '2026-12-03', slot - 120);
    await announceBadges(f.env, slot - 60);
    await announceBadges(f.env, slot + 86400);
    expect(sends(send)).toHaveLength(2);
    expect(settled(f)).toEqual([masha, petya, quiet]);
  });

  it('settles awards that were queued for the removed evening digest', async () => {
    const f = await fixture();
    f.award(masha, 'tomorrow', '2026-12-02');
    f.sqlite.prepare('UPDATE achievement_awards SET announce_at=NULL,digest_at=? WHERE user_id=?').run(slot, masha);
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await dropPendingDigests(f.db);
    expect(settled(f)).toEqual([masha]);
    expect(sends(send)).toHaveLength(0);
  });

  it('never sends a second first-finder photo once one is out', async () => {
    const f = await fixture();
    f.award(masha, 'tomorrow', '2026-12-02', slot - 100);
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await announceBadges(f.env, slot - 50);
    // Same day and second as Маша, but a smaller user id: it would sort first.
    f.award(first, 'tomorrow', '2026-12-02', slot - 100);
    await announceBadges(f.env, slot - 40);
    expect(sends(send)).toHaveLength(1);
    expect(settled(f)).toEqual([first]);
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
    expect(sends(send)).toHaveLength(1);
    await announceBadges(f.env, slot - 800);
    expect(sends(send)).toHaveLength(1);
    expect(settled(f)).toEqual([masha]);
  });

  it('keeps a first finder retry pending after later holders were settled', async () => {
    const f = await fixture();
    f.award(first, 'tomorrow', '2026-12-01');
    f.award(masha, 'tomorrow', '2026-12-02');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7200 } }, { status: 429 }));
    // The retry is scheduled from the real clock and only within a day of live_at. Pin the clock
    // to the run time, or the test stops requeueing once the calendar passes the fixture dates.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((slot - 600) * 1000);
    await announceBadges(f.env, slot - 600);
    const [{ announce_at: retry }] = f.rows('SELECT announce_at FROM achievement_awards WHERE user_id=?', [first]);
    expect(retry).toBeGreaterThan(slot);
    expect(settled(f)).toEqual([masha]);
    send.mockImplementation(async () => ok());
    await announceBadges(f.env, retry);
    expect(sends(send)).toHaveLength(2);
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
