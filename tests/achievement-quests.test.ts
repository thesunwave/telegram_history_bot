import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/core/env';
import { createRealD1 } from './helpers/real-d1';
import { daysBetween, shiftDay } from '../src/features/achievements/calendar';
import { setGroupEnabled, setAwardCards, setQuestPosts } from '../src/features/achievements/repository';
import { ceremonyTime, titleStep } from '../src/features/achievements/title-ceremony';
import { QUEST_REFRESH, questStep, readQuestWeeks } from '../src/features/achievements/quest-job';
import {
  emptyWeek, pickQuest, progressBar, questText, QUESTS, roundTarget, type QuestState, type QuestWeek,
} from '../src/features/achievements/quests';

const chat = -100;
const week1 = '2026-01-05';
const week2 = '2026-01-12';
const week3 = '2026-01-19';
const people = [11, 22, 33, 44];

function week(extra: Partial<QuestWeek> = {}): QuestWeek {
  return { ...emptyWeek(), messages: 200, words: 2000, voice_seconds: 600, authors: 4, singers: 2,
    daily_authors: [3, 3, 2, 4, 3, 1, 3], ...extra };
}
const rule = (id: string) => QUESTS.find(entry => entry.id === id)!;

describe('quest rules', () => {
  it('rounds targets to numbers people remember', () => {
    expect(roundTarget(137)).toBe(150);
    expect(roundTarget(1234)).toBe(1500);
    expect(roundTarget(37)).toBe(40);
    expect(roundTarget(7)).toBe(7);
  });

  it('raises the bar above the recent average and ignores weeks before the chat lived', () => {
    const history = [emptyWeek(), emptyWeek(), week({ messages: 300 }), week({ messages: 500 })];
    expect(rule('messages').target(history)).toBe(500);
    expect(rule('messages').target([week({ messages: 10 })])).toBe(100);
    expect(rule('voice-minutes').target([week({ voice_seconds: 3600 })])).toBe(90);
  });

  it('never asks for more people than the chat has', () => {
    expect(rule('singers').target([week({ singers: 2, authors: 6 })])).toBe(3);
    expect(rule('singers').target([week({ singers: 4, authors: 4 })])).toBe(4);
    expect(rule('busy-day').target([week({ authors: 3, daily_authors: [3, 0, 0, 0, 0, 0, 0] })])).toBeNull();
    expect(rule('seven-days').target([week({ daily_authors: [3, 0, 0, 0, 0, 0, 3] })])).toBeNull();
    expect(rule('seven-days').measure(week())).toBe(5);
  });

  it('picks the same quest for a week, never repeats the last one and skips quiet chats', () => {
    const history = [week(), week(), week(), week()];
    const first = pickQuest(chat, week2, history)!;
    expect(pickQuest(chat, week2, history)).toEqual(first);
    for (let i = 0; i < 20; i++) {
      expect(pickQuest(chat - i, week2, history, first.quest_id)!.quest_id).not.toBe(first.quest_id);
    }
    expect(pickQuest(chat, week2, [week({ authors: 2 })])).toBeNull();
    expect(pickQuest(chat, week2, [])).toBeNull();
  });

  it('draws a bar and writes the roast for each outcome', () => {
    expect(progressBar(23, 60)).toBe('▓▓▓░░░░░░░ 23 / 60');
    expect(progressBar(90, 60)).toBe('▓▓▓▓▓▓▓▓▓▓ 60 / 60');
    const quest: QuestState = { quest_id: 'messages', week: week2, target: 500, baseline: 412, progress: 120,
      state: 'active', streak: 0, carried: 3 };
    const open = questText(quest, { ...quest, week: week1, state: 'done', streak: 3, carried: 2 });
    expect(open).toContain('🎯 Квест недели · 12.01–18.01');
    expect(open).toContain('✅ Прошлый квест выполнен.');
    expect(open).toContain('Наболтать 500 сообщений за неделю. На прошлой вышло 412 сообщений');
    expect(open).toContain('▓▓░░░░░░░░ 120 / 500');
    expect(open).toContain('🔥 Квестов подряд: 3');
    const failed = questText({ ...quest, state: 'failed' }, null);
    expect(failed).toContain('❌ Провалено. Наскребли 120 из 500 сообщений.');
    expect(failed).toContain('Серия в 3 квеста сгорела.');
    const singers = questText({ ...quest, quest_id: 'singers', target: 3, progress: 1, state: 'failed', carried: 0 }, null);
    expect(singers).toContain('Голос подали только 1, а нужно было 3 человека.');
  });
});

function fixture() {
  const real = createRealD1();
  const env = { DB: real.db, TOKEN: 'token' } as Env;
  const insert = real.sqlite.prepare(`INSERT INTO stats_daily_user (chat_id,user_id,day,message_count,word_count,
    voice_count,voice_duration_seconds,last_message_ts) VALUES (?,?,?,?,?,?,?,0)
    ON CONFLICT(chat_id,day,user_id) DO UPDATE SET message_count=message_count+excluded.message_count,
      word_count=word_count+excluded.word_count, voice_count=voice_count+excluded.voice_count,
      voice_duration_seconds=voice_duration_seconds+excluded.voice_duration_seconds`);
  const write = (day: string, user: number, messages: number, voices = 0) =>
    insert.run(chat, user, day, messages, messages * 10, voices, voices * 120);
  const verify = (monday: string) =>
    real.sqlite.prepare(`INSERT INTO achievement_reports(chat_id,week,report_json) VALUES (?,?,'{}')`).run(chat, monday);
  const busyWeek = (monday: string, users = people.slice(0, 3), messages = 10) => {
    for (const day of daysBetween(monday, shiftDay(monday, 6))) for (const user of users) write(day, user, messages);
  };
  for (const id of people) {
    real.sqlite.prepare(`INSERT INTO achievement_enrollments(chat_id,user_id,enabled,start_day,generation)
      VALUES (?,?,1,?,'g')`).run(chat, id, week1);
  }
  return { ...real, env, write, verify, busyWeek };
}

type Call = { method: string; body: Record<string, any> };

function telegram() {
  const calls: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const method = String(url).split('/').pop()!;
    if (method === 'getChatMember') return Response.json({ ok: true, result: { status: 'member' } });
    calls.push({ method, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 100 + calls.length } });
  });
  return calls;
}

const quests = (calls: Call[]) => calls.filter(call => call.body.text?.startsWith('🎯'));

afterEach(() => vi.restoreAllMocks());

describe('weekly quest job', () => {
  it('posts a quest with the titles, moves the bar, celebrates once and carries the streak', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    f.busyWeek(week1);
    f.verify(week1);
    const calls = telegram();

    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    expect(quests(calls)).toHaveLength(1);
    expect(quests(calls)[0].body.text).toContain('🎯 Квест недели · 12.01–18.01');
    expect(quests(calls)[0].body.text).toContain('🔥 Серия: 0.');
    // Pin the quest so the test does not depend on the weekly draw.
    f.sqlite.prepare(`UPDATE achievement_quests SET quest_id='messages',target=100,progress=0 WHERE week=?`).run(week2);

    const start = ceremonyTime(week1);
    await questStep(f.env, start);
    expect(calls.filter(call => call.method === 'editMessageText')).toHaveLength(0);

    f.write(week2, 11, 40);
    await questStep(f.env, start + QUEST_REFRESH);
    const edits = calls.filter(call => call.method === 'editMessageText');
    expect(edits).toHaveLength(1);
    expect(edits[0].body.text).toContain('▓▓▓▓░░░░░░ 40 / 100');
    // Same numbers: no pointless edit.
    await questStep(f.env, start + 2 * QUEST_REFRESH);
    expect(calls.filter(call => call.method === 'editMessageText')).toHaveLength(1);

    f.write(shiftDay(week2, 1), 22, 70);
    await questStep(f.env, start + 3 * QUEST_REFRESH);
    await questStep(f.env, start + 4 * QUEST_REFRESH);
    const replies = calls.filter(call => call.body.text?.startsWith('✅ Квест недели выполнен'));
    expect(replies).toHaveLength(1);
    const posted = f.rows('SELECT telegram_message_id AS id FROM achievement_quests WHERE week=?', [week2])[0].id;
    expect(replies[0].body.reply_parameters.message_id).toBe(posted);
    expect(edits[0].body.message_id).toBe(posted);
    expect(replies[0].body.text).toContain('Чат наболтал 100 сообщений.');
    expect(replies[0].body.text).toContain('🔥 Квестов подряд: 1');
    expect(f.rows('SELECT state,progress,streak FROM achievement_quests WHERE week=?', [week2]))
      .toEqual([{ state: 'done', progress: 110, streak: 1 }]);

    // Next Monday: the new quest remembers the win and carries the streak.
    f.busyWeek(week2);
    f.verify(week2);
    await titleStep(f.env, new Date(ceremonyTime(week2) * 1000));
    const second = quests(calls).filter(call => call.method === 'sendMessage').pop()!;
    expect(second.body.text).toContain('🎯 Квест недели · 19.01–25.01');
    expect(second.body.text).toContain('✅ Прошлый квест выполнен.');
    expect(second.body.text).toContain('🔥 Квестов подряд: 1');
    const third = f.rows('SELECT quest_id,carried FROM achievement_quests WHERE week=?', [week3])[0];
    expect(third).toMatchObject({ carried: 1 });
    expect(third.quest_id).not.toBe('messages');
  });

  it('fails an unfinished quest at the close of the week and burns the streak', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    f.busyWeek(week1);
    f.verify(week1);
    const calls = telegram();
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    f.sqlite.prepare(`UPDATE achievement_quests SET quest_id='messages',target=100000,carried=2 WHERE week=?`)
      .run(week2);

    f.busyWeek(week2);
    f.verify(week2);
    await titleStep(f.env, new Date(ceremonyTime(week2) * 1000));
    expect(f.rows('SELECT state,streak FROM achievement_quests WHERE week=?', [week2]))
      .toEqual([{ state: 'failed', streak: 0 }]);
    const closing = calls.find(call => call.method === 'editMessageText')!;
    expect(closing.body.text).toContain('❌ Провалено. Наскребли 210 из 100000 сообщений.');
    expect(closing.body.text).toContain('Серия в 2 квеста сгорела.');
    const next = quests(calls).filter(call => call.method === 'sendMessage').pop()!;
    expect(next.body.text).toContain('❌ Прошлый квест провален');
    expect(next.body.text).toContain('Серия в 2 квеста сгорела.');
    expect(next.body.text).toContain('🔥 Серия: 0.');
  });

  it('celebrates a quest that only reaches its target in the verified close', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    f.busyWeek(week1);
    f.verify(week1);
    const calls = telegram();
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    f.sqlite.prepare(`UPDATE achievement_quests SET quest_id='messages',target=200 WHERE week=?`).run(week2);
    f.busyWeek(week2);
    f.verify(week2);
    await titleStep(f.env, new Date(ceremonyTime(week2) * 1000));
    expect(f.rows('SELECT state,streak FROM achievement_quests WHERE week=?', [week2]))
      .toEqual([{ state: 'done', streak: 1 }]);
    expect(calls.filter(call => call.body.text?.startsWith('✅ Квест недели выполнен'))).toHaveLength(1);
  });

  it('stays out of quiet chats and chats with quest posts off', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    f.busyWeek(week1, people.slice(0, 2));
    f.verify(week1);
    const calls = telegram();
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    expect(quests(calls)).toHaveLength(0);

    f.busyWeek(week2);
    f.verify(week2);
    await setQuestPosts(f.db, chat, false);
    await titleStep(f.env, new Date(ceremonyTime(week2) * 1000));
    expect(f.rows('SELECT COUNT(*) AS n FROM achievement_quests')).toEqual([{ n: 0 }]);
    expect(quests(calls)).toHaveLength(0);
  });

  it('posts the quest when badge cards are off but quest posts are on', async () => {
    const f = fixture();
    await setGroupEnabled(f.db, chat, true, new Date('2026-01-04T12:00:00Z'));
    f.busyWeek(week1);
    f.verify(week1);
    const calls = telegram();
    await setAwardCards(f.db, chat, false);
    await setQuestPosts(f.db, chat, true);
    await titleStep(f.env, new Date(ceremonyTime(week1) * 1000));
    expect(quests(calls)).toHaveLength(1);
    expect(f.rows('SELECT COUNT(*) AS n FROM achievement_quests')).toEqual([{ n: 1 }]);
  });

  it('reads live totals per week, including voices and daily authors', async () => {
    const f = fixture();
    f.write(week2, 11, 5, 2);
    f.write(week2, 22, 3);
    f.write(shiftDay(week2, 6), 33, 1, 1);
    const [stats] = await readQuestWeeks(f.db, chat, week2, 1);
    expect(stats).toEqual({ messages: 9, words: 90, voice_seconds: 360, authors: 3, singers: 2,
      daily_authors: [2, 0, 0, 0, 0, 0, 1] });
  });
});
