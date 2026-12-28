import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/core/env';
import { createRealD1 } from './helpers/real-d1';
import { daysBetween, shiftDay } from '../src/features/achievements/calendar';
import { eraseAlbum, setGroupEnabled } from '../src/features/achievements/repository';
import { assignTitles, ceremonyMessage, ceremonyTime, memberTitles, setSpicyTitles, titleStep }
  from '../src/features/achievements/title-ceremony';
import { pickHolder, pickHolders, plural, streakLabel, TITLES, type WeekStat }
  from '../src/features/achievements/titles';
import { memberProfile, profileText } from '../src/features/achievements/profile';

const chat = -100;
const week1 = '2026-01-05';
const week2 = '2026-01-12';
const [masha, vasya, petya, ghost] = [11, 22, 33, 44];

function stat(user_id: number, extra: Partial<WeekStat> = {}): WeekStat {
  return {
    user_id, messages: 10, words: 50, voice_seconds: 0, profanity: 0, criminal: 0,
    nights: 0, night_messages: 0, previous: 0, last_ts: 0, ...extra,
  };
}
const rule = (id: string) => TITLES.find(entry => entry.id === id)!;

describe('title picking', () => {
  it('gives a title to the single leader and nobody on a tie without a defender', () => {
    const stats = [stat(1, { profanity: 9 }), stat(2, { profanity: 7 }), stat(3, { profanity: 2 })];
    expect(pickHolder(rule('shoemaker'), stats)).toEqual({ title_id: 'shoemaker', user_id: 1, value: 9 });
    stats[1].profanity = 9;
    expect(pickHolder(rule('shoemaker'), stats)).toBeNull();
    expect(pickHolder(rule('shoemaker'), stats, 2)?.user_id).toBe(2);
  });

  it('crowns the ghost who vanished first and ignores people below thresholds', () => {
    const stats = [stat(1, { messages: 1, last_ts: 500 }), stat(2, { messages: 1, last_ts: 100 }), stat(3)];
    expect(pickHolder(rule('ghost'), stats)?.user_id).toBe(2);
    expect(pickHolder(rule('flooder'), stats)).toBeNull();
  });

  it('skips spicy titles when turned off and quiet chats entirely', () => {
    const stats = [stat(1, { profanity: 9, messages: 60 }), stat(2), stat(3)];
    expect(pickHolders(stats, new Map(), true).map(h => h.title_id)).toEqual(['shoemaker', 'flooder']);
    expect(pickHolders(stats, new Map(), false).map(h => h.title_id)).toEqual(['flooder']);
    expect(pickHolders(stats.slice(0, 2), new Map(), true)).toEqual([]);
  });

  it('declines Russian numerals and streaks', () => {
    expect(plural(1, rule('shoemaker').unit)).toBe('1 матерное слово');
    expect(plural(3, rule('shoemaker').unit)).toBe('3 матерных слова');
    expect(plural(12, rule('shoemaker').unit)).toBe('12 матерных слов');
    expect(plural(21, ['ночь', 'ночи', 'ночей'])).toBe('21 ночь');
    expect(streakLabel(3)).toBe('третья неделя подряд');
    expect(streakLabel(12)).toBe('12-я неделя подряд');
  });
});

describe('ceremony copy', () => {
  it('announces a takeover with tappable names and a roast for a long streak', () => {
    const names = new Map([[masha, 'Маша'], [vasya, 'Вася']]);
    const { text, entities } = ceremonyMessage(week1, [
      { title_id: 'shoemaker', user_id: masha, value: 12, streak: 1 },
      { title_id: 'flooder', user_id: vasya, value: 80, streak: 3 },
    ], [
      { title_id: 'shoemaker', user_id: vasya, value: 5, streak: 2 },
      { title_id: 'flooder', user_id: vasya, value: 70, streak: 2 },
      { title_id: 'insomnia', user_id: masha, value: 4, streak: 1 },
    ], names, true);
    expect(text).toContain('Маша вырывает титул Сапожника: 12 матерных слов. Вася, это что');
    expect(text).toContain('Вася третью неделю подряд Флудер: 80 сообщений.');
    expect(text).toContain('Маша сдаёт титул «Бессонница».');
    const first = entities[0];
    expect(text.slice(first.offset, first.offset + first.length)).toBe('Маша');
    expect(first.url).toBe('tg://user?id=' + masha);
  });

  it('hides spicy titles when the admin turned them off', () => {
    const { text } = ceremonyMessage(week1, [{ title_id: 'shoemaker', user_id: masha, value: 12, streak: 1 }],
      [], new Map(), false);
    expect(text).not.toContain('Сапожник');
  });
});

function fixture() {
  const real = createRealD1();
  const env = { DB: real.db, TOKEN: 'token' } as Env;
  const user = real.sqlite.prepare(`INSERT INTO stats_daily_user
    (chat_id,user_id,day,message_count,word_count,profanity_count,last_message_ts) VALUES (?,?,?,?,?,?,?)`);
  const seed = (week: string, rows: Array<[number, number, number]>) => {
    for (const [index, day] of daysBetween(week, shiftDay(week, 6)).entries()) {
      for (const [id, messages, profanity] of rows) user.run(chat, id, day, messages, messages * 5, profanity, index);
    }
    real.sqlite.prepare(`INSERT INTO achievement_reports(chat_id,week,report_json) VALUES (?,?,'{}')`).run(chat, week);
  };
  for (const id of [masha, vasya, petya, ghost]) {
    real.sqlite.prepare(`INSERT INTO stats_chat_user_profile(chat_id,user_id,username) VALUES (?,?,?)`)
      .run(chat, id, { [masha]: 'Маша', [vasya]: 'Вася', [petya]: 'Петя', [ghost]: 'Глеб' }[id]);
  }
  return { ...real, env, seed };
}

function enroll(f: ReturnType<typeof fixture>) {
  for (const id of [masha, vasya, petya, ghost]) {
    f.sqlite.prepare(`INSERT INTO achievement_enrollments(chat_id,user_id,enabled,start_day,generation)
      VALUES (?,?,1,?,'g')`).run(chat, id, week1);
  }
}

afterEach(() => vi.restoreAllMocks());

describe('Monday title job', () => {
  it('crowns each week once, keeps streaks and announces a stolen title', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    enroll(f);
    f.seed(week1, [[masha, 3, 0], [vasya, 10, 2], [petya, 2, 0]]);
    f.seed(week2, [[masha, 10, 3], [vasya, 10, 1], [petya, 2, 0]]);
    const sent: Array<{ text: string; entities: unknown[] }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/getChatMember')) return Response.json({ ok: true, result: { status: 'member' } });
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, result: { message_id: sent.length } });
    });

    // The weekly quest message follows each ceremony; only ceremonies are checked here.
    const ceremonies = () => sent.filter(message => message.text.startsWith('🏆'));
    // Too early on Monday: nothing happens.
    await titleStep(f.env, new Date((ceremonyTime(week1) - 60) * 1000));
    expect(sent).toHaveLength(0);
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000 + 600_000));
    expect(ceremonies()).toHaveLength(1);
    expect(ceremonies()[0].text).toContain('Вася — Сапожник недели: 14 матерных слов.');
    expect(ceremonies()[0].text).toContain('Вася — Флудер недели: 70 сообщений.');

    await titleStep(f.env, new Date(ceremonyTime(week2) * 1000));
    expect(ceremonies()).toHaveLength(2);
    expect(ceremonies()[1].text).toContain('Маша вырывает титул Сапожника: 21 матерное слово.');
    // Tied on messages: the defending flooder keeps the title.
    expect(ceremonies()[1].text).toContain('Вася вторую неделю подряд Флудер: 70 сообщений. Отберите');
    expect(f.rows(`SELECT title_id,user_id,streak FROM achievement_titles WHERE week=? ORDER BY title_id`, [week2]))
      .toEqual([
        { title_id: 'columnist', user_id: vasya, streak: 2 },
        { title_id: 'flooder', user_id: vasya, streak: 2 },
        { title_id: 'shoemaker', user_id: masha, streak: 1 },
      ]);

    const titles = await memberTitles(f.db, chat, vasya, true);
    expect(titles.held.map(h => h.rule.id).sort()).toEqual(['columnist', 'flooder']);
    expect(titles.weeks).toBe(5);
    const text = profileText('Вася', await memberProfile(f.env, chat, vasya, vasya));
    expect(text).toContain('🌊 Флудер · вторая неделя подряд · 70 сообщений');

    await setSpicyTitles(f.db, chat, false);
    expect((await memberTitles(f.db, chat, masha, false)).held).toEqual([]);
  });

  it('waits for verified statistics and stays silent when title posts are off', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    enroll(f);
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: true, result: { message_id: 1 } }));
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    expect(f.rows('SELECT * FROM achievement_title_ceremonies')).toEqual([]);

    f.seed(week1, [[masha, 10, 1], [vasya, 3, 0], [petya, 2, 0]]);
    f.sqlite.prepare('UPDATE achievement_groups SET title_posts=0, next_title_check=0').run();
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000 + 3600_000));
    const bodies = send.mock.calls.map(([, init]) => String((init as RequestInit).body));
    expect(bodies.some(body => body.includes('Переходящие титулы'))).toBe(false);
    expect(f.rows('SELECT state FROM achievement_title_ceremonies')).toEqual([{ state: 'muted' }]);
    expect(f.rows('SELECT COUNT(*) AS n FROM achievement_titles')).toEqual([{ n: 3 }]);
  });

  it('posts the title ceremony when badge cards are off but title posts are on', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    enroll(f);
    f.seed(week1, [[masha, 10, 1], [vasya, 3, 0], [petya, 2, 0]]);
    f.sqlite.prepare('UPDATE achievement_groups SET award_cards=0, title_posts=1, quest_posts=0, next_title_check=0').run();
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/getChatMember')) return Response.json({ ok: true, result: { status: 'member' } });
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000 + 3600_000));
    expect(f.rows('SELECT state FROM achievement_title_ceremonies')).toEqual([{ state: 'sent' }]);
    const bodies = send.mock.calls.map(([, init]) => String((init as RequestInit).body));
    expect(bodies.some(body => body.includes('Переходящие титулы'))).toBe(true);
  });
});

describe('title holder safety', () => {
  it('never crowns an unchecked or departed missing person', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    enroll(f);
    const extra = [55, 66, 77, 88];
    for (const id of extra) {
      f.sqlite.prepare(`INSERT INTO achievement_enrollments(chat_id,user_id,enabled,start_day,generation)
        VALUES (?,?,1,?,'g')`).run(chat, id, week1);
    }
    // Week before: four people wrote a lot; the last one wrote least. In week1 all four vanish.
    f.seed(shiftDay(week1, -7), [[55, 9, 0], [66, 8, 0], [77, 7, 0], [88, 4, 0]]);
    f.seed(week1, [[masha, 10, 1], [vasya, 3, 0], [petya, 2, 0]]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).endsWith('/getChatMember')) return Response.json({ ok: true, result: { status: 'left' } });
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    expect(f.rows(`SELECT COUNT(*) AS n FROM achievement_titles WHERE title_id='missing'`)).toEqual([{ n: 0 }]);
  });
});

describe('title erasure', () => {
  it('deletes only the erased member titles and writes nothing for a stale generation', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    enroll(f);
    const insert = f.sqlite.prepare(`INSERT INTO achievement_titles(chat_id,week,title_id,user_id,value,streak)
      VALUES (?,?,?,?,1,1)`);
    insert.run(chat, week1, 'flooder', masha);
    insert.run(chat, week1, 'ghost', vasya);
    expect(await eraseAlbum(f.db, chat, masha)).toBe(true);
    expect(f.rows('SELECT user_id FROM achievement_titles')).toEqual([{ user_id: vasya }]);

    f.seed(week2, [[vasya, 10, 1], [petya, 3, 0], [ghost, 2, 0]]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true, result: { message_id: 1 } }));
    await assignTitles(f.env, chat, week2, 'stale-generation', true, true);
    expect(f.rows('SELECT COUNT(*) AS n FROM achievement_title_ceremonies')).toEqual([{ n: 0 }]);
    expect(f.rows('SELECT COUNT(*) AS n FROM achievement_titles WHERE week=?', [week2])).toEqual([{ n: 0 }]);
  });
});
