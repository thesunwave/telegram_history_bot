import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { getAdminPeoplePage, parsePeoplePage } from '../src/features/stats/admin-people-d1';
import { parseAdminPeriod } from '../src/api/admin-stats';
import { recordKnownChatUsers } from '../src/features/stats/known-chat-users';
import { createRealD1, seedUserDay, seedUsername } from './helpers/real-d1';

const range = parseAdminPeriod('custom', '2025-01-01', '2025-01-02');

describe('paged chat directory', () => {
  it('sorts the whole chat before paging, including tied, silent and legacy participants', async () => {
    const d1 = createRealD1();
    for (let id = 1; id <= 521; id++) seedUsername(d1, -1, id, 'member' + id);
    seedUsername(d1, -2, 522, 'other chat');
    seedUserDay(d1, { chatId: -2, userId: 1, day: range.from, messages: 100 });
    seedUserDay(d1, { chatId: -1, userId: 520, day: range.from, messages: 2, words: 100, profanity: 3 });
    seedUserDay(d1, { chatId: -1, userId: 520, day: range.to, messages: 5, words: 50, criminal: 1 });
    seedUserDay(d1, { chatId: -1, userId: 523, day: range.to, messages: 3, words: 300 });
    seedUserDay(d1, { chatId: -1, userId: 519, day: '2024-12-31', messages: 1000 });
    const getPage = (page: number, sort = 'messages', dir = 'desc') => getAdminPeoplePage(
      d1.db, -1, range, parsePeoplePage(new URLSearchParams({ page: String(page), sort, dir }))!);
    const first = await getPage(1);
    expect(first).toMatchObject({ total: 522, page: 1, pages: 21 });
    expect(first.rows).toHaveLength(25);
    expect(first.rows[0]).toMatchObject({ userId: 520, messages: 7, words: 150, profanity: 3, rate: 2, criminal: 1 });
    expect(first.rows[1]).toMatchObject({ userId: 523, username: 'id523', messages: 3 });
    expect(first.rows[2]).toMatchObject({ userId: 1, messages: 0, words: 0, rate: null });
    expect((await getPage(2)).rows[0].userId).toBe(24);
    const last = await getPage(21);
    expect(last.rows).toHaveLength(22);
    expect(last.rows.at(-2)).toMatchObject({ userId: 519, messages: 0 });
    expect(last.rows.at(-1)?.userId).toBe(521);
    expect(await getPage(99)).toEqual(last);
    expect((await getPage(1, 'words')).rows[0].userId).toBe(523);
    expect((await getPage(1, 'rate', 'asc')).rows.slice(0, 3).map(row => row.rate)).toEqual([0, 2, null]);
    expect((await getPage(1, 'rate', 'desc')).rows.slice(0, 3).map(row => row.rate)).toEqual([2, 0, null]);
    expect((await getPage(1, 'username', 'asc')).rows[0].userId).toBe(523);
    expect(await getAdminPeoplePage(d1.db, -9, range, { page: 2, sort: 'messages', dir: 'asc' }))
      .toEqual({ total: 0, page: 1, pages: 1, rows: [] });
  });

  it('fills historical forward-only and counter-only users without overwriting known profiles', async () => {
    const d1 = createRealD1();
    seedUserDay(d1, { chatId: -1, userId: 11, day: '2024-12-01', messages: 10 });
    seedUsername(d1, -1, 13, 'current');
    seedUserDay(d1, { chatId: -1, userId: 12, day: '2024-12-02', messages: 1 });
    d1.sqlite.exec('UPDATE stats_daily_user SET last_message_ts=123 WHERE user_id=12');
    d1.sqlite.exec(`INSERT INTO stats_forwards(chat_id, message_id, day, user_id, username, source_type)
      VALUES (-1, 1, '2024-12-01', 12, 'old', 'other'), (-1, 2, '2024-12-02', 12, 'latest', 'other'),
             (-1, 3, '2024-12-02', 13, 'outdated', 'other')`);
    const migration = readFileSync(new NodeURL('../migrations/0025_known_chat_users.sql', import.meta.url), 'utf8');
    d1.sqlite.exec(migration);
    d1.sqlite.exec(migration);
    const { rows } = await getAdminPeoplePage(d1.db, -1, range, { sort: 'messages', dir: 'desc', page: 1 });
    expect(rows.map(row => [row.username, row.messages])).toEqual([['id11', 0], ['latest', 0], ['current', 0]]);
    expect(d1.rows('SELECT last_message_ts FROM stats_chat_user_profile WHERE user_id=12'))
      .toEqual([{ last_message_ts: 123 }]);
  });

  it('sorts mixed-case display names before paging and uses the selected language for mixed alphabets', async () => {
    const d1 = createRealD1();
    await recordKnownChatUsers(d1.db, { message: { chat: { id: -1, type: 'group' },
      new_chat_members: ['Яна', 'андрей', 'Ёлка', 'жора', 'Alice', 'Іван', '李', 'Βέρα', '123'].map((first_name, index) => ({
        id: index + 1, first_name,
      })) } }, false);
    const order = { sort: 'username', dir: 'asc', page: 1 } as const;
    const names = async (language: 'ru' | 'en', dir: 'asc' | 'desc' = 'asc') =>
      (await getAdminPeoplePage(d1.db, -1, range, { ...order, dir }, language))
      .rows.map(row => row.username);
    const ru = ['123', 'андрей', 'Ёлка', 'жора', 'Яна', 'Іван', 'Alice', 'Βέρα', '李'];
    expect(await names('ru')).toEqual(ru);
    expect(await names('ru', 'desc')).toEqual([...ru].reverse());
    expect((await names('en')).slice(0, 2)).toEqual(['123', 'Alice']);
    seedUsername(d1, -1, 1, 'Aaron');
    expect((await names('en')).slice(0, 3)).toEqual(['123', 'Aaron', 'Alice']);
  });

  it.each(['page=0', 'page=-1', 'page=2.5', 'page=x', 'page=1e20', 'sort=other', 'dir=down'])(
    'rejects invalid controls %s', query => expect(parsePeoplePage(new URLSearchParams(query))).toBeNull(),
  );
});

describe('directory names', () => {
  it('never replaces a placeholder with a first name, so reports cannot @-mention it', async () => {
    const d1 = createRealD1();
    const chat = { id: -1, type: 'group' };
    d1.sqlite.exec(`INSERT INTO stats_chat_user_profile(chat_id,user_id,username,last_message_ts)
      VALUES (-1,702,'id702',100),(-1,703,'id703',100)`);
    await recordKnownChatUsers(d1.db, { message: { chat, from: { id: 702, first_name: 'Sam' }, sticker: {} } }, false);
    await recordKnownChatUsers(d1.db, { message: { chat, from: { id: 703, username: 'real' }, sticker: {} } }, false);
    expect(d1.rows('SELECT user_id, username, name_sort_key FROM stats_chat_user_profile ORDER BY user_id')).toEqual([
      { user_id: 702, username: 'id702', name_sort_key: null },
      { user_id: 703, username: 'real', name_sort_key: null },
    ]);
  });
});
