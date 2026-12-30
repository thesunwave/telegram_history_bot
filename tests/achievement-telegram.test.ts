import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inflateSync } from 'node:zlib';
import type { Env } from '../src/core/env';
import { createRealD1 } from './helpers/real-d1';
import { handleAchievementUpdate, isAchievementCommand } from '../src/features/achievements/telegram';
import { setEnrolled, setGroupEnabled } from '../src/features/achievements/repository';
import { weeklyRules } from '../src/features/achievements/rules';
import { weeklyZone } from '../src/features/achievements/time-zone';
import { JOB_VERSION } from '../src/features/stats/daily-backfill';
import { DUTCH_RUDDER, DUTCH_RUDDER_RESULT } from '../src/features/achievements/social-score';
import { setConversationGroup } from '../src/features/achievements/social';
import { sendCard, weeklyCard } from '../src/features/achievements/cards';
import * as badgeArtModule from '../src/features/achievements/badge-art-generated';

describe('Telegram achievement collections', () => {
  let database: ReturnType<typeof createRealD1>;
  let env: Env;
  let role: string;
  let webhookFilters: string[];
  let photoOutcome: 'sent' | 'rejected' | 'unknown';
  let textConfirmed: boolean;
  let sentId = 45;
  let editGone = false;
  const sent: Array<Record<string, unknown>> = [];
  const alerts: Array<Record<string, unknown>> = [];
  const photos: FormData[] = [];
  const methods: string[] = [];
  const owner = 177, group = -223;
  const forward = (data: string, chat: number, who = owner) => ({
    callback_query: { id: 'q', data, from: { id: who }, message: {
      chat: { id: chat, type: chat > 0 ? 'private' : 'supergroup' }, message_id: 45, text: 'Меню',
    } },
  });
  const command = (text: string, chat: number) => ({
    message: { text, from: { id: owner }, chat: { id: chat, type: chat > 0 ? 'private' : 'group' } },
  });
  beforeEach(() => {
    database = createRealD1();
    env = { TOKEN: 'test-token', TELEGRAM_BOT_USERNAME: 'example_bot', DB: database.db,
      HISTORY: { get: async () => ({ title: 'Закрытый тестовый чат' }) } } as unknown as Env;
    sent.length = photos.length = methods.length = alerts.length = 0;
    role = 'member';
    photoOutcome = 'sent';
    textConfirmed = true;
    sentId = 45;
    editGone = false;
    webhookFilters = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      const method = url.split('/').pop()!;
      methods.push(method);
      if (method === 'answerCallbackQuery') alerts.push(JSON.parse(init.body));
      if (method === 'getChatMember') return Response.json({ ok: true, result: { status: role } });
      if (method === 'getWebhookInfo') return Response.json({ ok: true,
        result: { url: 'https://example.test/webhook', allowed_updates: webhookFilters } });
      if (method === 'editMessageText' && editGone) {
        return Response.json({ ok: false, description: 'Bad Request: message to edit not found' }, { status: 400 });
      }
      if (method === 'sendMessage' || method === 'editMessageText') {
        sent.push(JSON.parse(init.body));
        if (!textConfirmed) return Response.json({ ok: false }, { status: 503 });
      }
      if (method === 'sendPhoto') {
        photos.push(init.body as unknown as FormData);
        if (photoOutcome === 'rejected') return Response.json({ ok: false, error_code: 403 }, { status: 403 });
        if (photoOutcome === 'unknown') throw new Error('disconnected after upload');
      }
      return Response.json({ ok: true, result: { message_id: method === 'sendMessage' ? sentId : 45 } });
    }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); database.sqlite.close(); });

  it('preserves default /start and commands addressed to another bot', async () => {
    expect(await handleAchievementUpdate(env, command('/start', owner))).toBe(false);
    expect(await handleAchievementUpdate(env, command('/badges@other_bot', group))).toBe(false);
    const forwarded = command('/badges', group);
    expect(await handleAchievementUpdate(env, { message: { ...forwarded.message, forward_date: 55 } })).toBe(false);
    expect(methods).toEqual([]);
  });

  it('identifies commands that achievements handle before message storage', () => {
    expect(isAchievementCommand('/profile', false)).toBe(true);
    expect(isAchievementCommand('/achievements', false)).toBe(true);
    expect(isAchievementCommand('/badges', true)).toBe(true);
    expect(isAchievementCommand('/start', true)).toBe(false);
    expect(isAchievementCommand('/start', false)).toBe(false);
    expect(isAchievementCommand('/start@example_bot', true)).toBe(false);
    expect(isAchievementCommand('/start@example_bot ach_223', true)).toBe(true);
    expect(isAchievementCommand('/help', false)).toBe(false);
  });

  it('hides the paired badge from Telegram until the owner earns it', async () => {
    env.ENABLE_CONVERSATION_ACHIEVEMENTS = 'true';
    await setGroupEnabled(database.db, group, true);
    await setEnrolled(database.db, group, owner, true);
    await setConversationGroup(database.db, group, true);
    const album = forward('ach:album:' + group + ':2', owner);
    const preview = forward('ach:preview:' + group + ':' + DUTCH_RUDDER.id, owner);
    await handleAchievementUpdate(env, album);
    expect(sent.at(-1)?.text).toEqual(expect.stringContaining('Искра'));
    expect(JSON.stringify(sent.at(-1))).not.toContain(DUTCH_RUDDER.title);
    await handleAchievementUpdate(env, preview);
    expect(photos).toHaveLength(0);

    database.sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result)
      VALUES(?,?,?,'2026-11-23',?)`).run(group, owner, DUTCH_RUDDER.id, DUTCH_RUDDER_RESULT);
    await handleAchievementUpdate(env, album);
    const lastPage = 'ach:album:' + group + ':3';
    expect(JSON.stringify(sent.at(-1))).toContain(lastPage);
    await handleAchievementUpdate(env, forward(lastPage, owner));
    expect(sent.at(-1)?.text).toEqual(expect.stringContaining(DUTCH_RUDDER_RESULT));
    await handleAchievementUpdate(env, forward('ach:share:' + group + ':' + DUTCH_RUDDER.id, owner));
    expect(photos[0]?.get('caption')).toBe(DUTCH_RUDDER.title + '\n2026-11-23\n' + DUTCH_RUDDER_RESULT);
  });

  it('refreshes the shared group collection in place and keeps its keyboard stable', async () => {
    await setGroupEnabled(database.db, group, true);
    const adminKeyboard = { inline_keyboard: [[{ text: 'Обновить', callback_data: 'ach:group:' + group }],
      [{ text: 'Выключить достижения', callback_data: 'ach:off:' + group }]] };
    const press = (data: string, keyboard?: object) => {
      const update = forward(data, group);
      return { callback_query: { ...update.callback_query,
        message: { ...update.callback_query.message, ...(keyboard ? { reply_markup: keyboard } : {}) } } };
    };
    await handleAchievementUpdate(env, press('ach:group:' + group, adminKeyboard));
    expect(methods).toEqual(['getChatMember', 'answerCallbackQuery', 'editMessageText']);
    expect(sent.at(-1)).toMatchObject({ chat_id: group, message_id: 45 });
    expect(sent.at(-1)?.text).toContain('Коллекция чата');
    expect(JSON.stringify(sent.at(-1))).toContain('ach:off:' + group);

    role = 'administrator';
    await handleAchievementUpdate(env, press('ach:group:' + group));
    expect(methods.at(-1)).toBe('editMessageText');
    expect(JSON.stringify(sent.at(-1))).not.toContain('ach:off:' + group);

    role = 'member';
    await handleAchievementUpdate(env, press('ach:off:' + group, adminKeyboard));
    expect(methods.at(-1)).toBe('answerCallbackQuery');
    expect(alerts.at(-1)).toEqual({ callback_query_id: 'q', text: 'Менять настройки может администратор группы.', show_alert: true });

    const photo = press('ach:group:' + group);
    delete (photo.callback_query.message as { text?: string }).text;
    await handleAchievementUpdate(env, photo);
    expect(methods.at(-1)).toBe('sendMessage');

    textConfirmed = false;
    await expect(handleAchievementUpdate(env, press('ach:group:' + group))).rejects.toThrow();
    expect(methods.at(-1)).toBe('editMessageText');
  });

  it('keeps one shared collection per group instead of piling up new messages', async () => {
    await setGroupEnabled(database.db, group, true);
    const fromPhoto = () => {
      const update = forward('ach:group:' + group, group);
      const message = { ...update.callback_query.message } as { text?: string; photo?: unknown };
      delete message.text;
      message.photo = [{}];
      return { callback_query: { ...update.callback_query, message } };
    };
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    sentId = 100;
    await handleAchievementUpdate(env, fromPhoto());
    expect(methods.at(-1)).toBe('sendMessage');
    expect(sent.at(-1)).toMatchObject({ chat_id: group, disable_notification: true });
    // A burst of taps refreshes the same message.
    await Promise.all(Array.from({ length: 3 }, () => handleAchievementUpdate(env, fromPhoto())));
    expect(methods.filter(m => m === 'sendMessage')).toHaveLength(1);
    expect(sent.at(-1)).toMatchObject({ chat_id: group, message_id: 100 });
    expect(methods).not.toContain('deleteMessage');

    // Later, a fresh collection replaces the previous one.
    now.mockReturnValue(1_800_000_060_000);
    sentId = 101;
    await handleAchievementUpdate(env, command('/achievements', group));
    expect(methods.slice(-2)).toEqual(['sendMessage', 'deleteMessage']);
    const deletion = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(JSON.parse(String(deletion[1]?.body))).toEqual({ chat_id: group, message_id: 100 });
    expect(database.rows('SELECT chat_id, message_id FROM achievement_collection_messages'))
      .toEqual([{ chat_id: group, message_id: 101 }]);

    // An edit with an unknown outcome may have been applied: never resend.
    textConfirmed = false;
    const sends = methods.filter(m => m === 'sendMessage').length;
    await handleAchievementUpdate(env, fromPhoto());
    expect(methods.at(-1)).toBe('editMessageText');
    expect(methods.filter(m => m === 'sendMessage').length).toBe(sends);
    textConfirmed = true;

    // Someone deleted the collection: concurrent presses replace it once.
    editGone = true;
    sentId = 102;
    const before = methods.filter(m => m === 'sendMessage').length;
    await Promise.all([1, 2, 3].map(() => handleAchievementUpdate(env, fromPhoto())));
    expect(methods.filter(m => m === 'sendMessage').length - before).toBe(1);
    expect(database.rows('SELECT message_id FROM achievement_collection_messages')).toEqual([{ message_id: 102 }]);
  });

  it('adopts a collection posted before tracking so the next one replaces it', async () => {
    await setGroupEnabled(database.db, group, true);
    await handleAchievementUpdate(env, forward('ach:group:' + group, group));
    expect(methods.at(-1)).toBe('editMessageText');
    sentId = 300;
    await handleAchievementUpdate(env, command('/achievements', group));
    expect(methods.slice(-2)).toEqual(['sendMessage', 'deleteMessage']);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)![1]?.body))).toEqual({ chat_id: group, message_id: 45 });
  });

  it('shows a stale badge button as a popup instead of replacing the collection', async () => {
    await setGroupEnabled(database.db, group, true);
    await handleAchievementUpdate(env, forward('ach:group-card:' + group + ':no-such-badge', group));
    expect(methods).toEqual(['getChatMember', 'answerCallbackQuery']);
    expect(alerts.at(-1)).toMatchObject({ text: 'Эта кнопка устарела. Откройте /achievements.', show_alert: true });
  });

  it('releases the collection claim when sending fails', async () => {
    await setGroupEnabled(database.db, group, true);
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    textConfirmed = false;
    await expect(handleAchievementUpdate(env, command('/achievements', group))).rejects.toThrow();
    textConfirmed = true;
    sentId = 200;
    await handleAchievementUpdate(env, command('/achievements', group));
    expect(methods.filter(m => m === 'sendMessage')).toHaveLength(2);
    expect(database.rows('SELECT message_id FROM achievement_collection_messages')).toEqual([{ message_id: 200 }]);
  });

  it('checks admin privileges on every group switch and offers the scoped private link', async () => {
    await handleAchievementUpdate(env, forward('ach:on:' + group, group));
    expect(database.rows('SELECT * FROM achievement_groups')).toEqual([]);
    role = 'administrator';
    await handleAchievementUpdate(env, forward('ach:on:' + group, group));
    expect(database.rows('SELECT enabled FROM achievement_groups')).toEqual([{ enabled: 1 }]);
    expect(JSON.stringify(sent.at(-1))).toContain('https://t.me/example_bot?start=ach_223');
    expect(JSON.stringify(sent.at(-1))).toContain('ach:cards-off:' + group);
    role = 'member';
    await handleAchievementUpdate(env, forward('ach:cards-off:' + group, group));
    expect(database.rows('SELECT award_cards FROM achievement_groups')).toEqual([{ award_cards: 1 }]);
    role = 'administrator';
    await handleAchievementUpdate(env, forward('ach:cards-off:' + group, group));
    expect(JSON.stringify(sent.at(-1))).toContain('ach:cards-on:' + group);
    expect(database.rows('SELECT award_cards FROM achievement_groups')).toEqual([{ award_cards: 0 }]);
    expect(JSON.stringify(sent.at(-1))).toContain('ach:weekly-off:' + group);
    expect(JSON.stringify(sent.at(-1))).toContain('ach:titles-off:' + group);
    expect(JSON.stringify(sent.at(-1))).toContain('ach:quests-off:' + group);
    role = 'member';
    await handleAchievementUpdate(env, forward('ach:weekly-off:' + group, group));
    expect(database.rows('SELECT weekly_report,title_posts,quest_posts FROM achievement_groups'))
      .toEqual([{ weekly_report: 1, title_posts: 1, quest_posts: 1 }]);
    role = 'administrator';
    await handleAchievementUpdate(env, forward('ach:weekly-off:' + group, group));
    expect(database.rows('SELECT weekly_report,title_posts,quest_posts FROM achievement_groups'))
      .toEqual([{ weekly_report: 0, title_posts: 1, quest_posts: 1 }]);
    expect(JSON.stringify(sent.at(-1))).toContain('ach:weekly-on:' + group);
    await handleAchievementUpdate(env, forward('ach:titles-off:' + group, group));
    await handleAchievementUpdate(env, forward('ach:quests-off:' + group, group));
    expect(database.rows('SELECT weekly_report,title_posts,quest_posts FROM achievement_groups'))
      .toEqual([{ weekly_report: 0, title_posts: 0, quest_posts: 0 }]);
    await handleAchievementUpdate(env, forward('ach:off:' + group, group));
    await handleAchievementUpdate(env, forward('ach:weekly-on:' + group, group));
    expect(database.rows('SELECT enabled,weekly_report,title_posts,quest_posts FROM achievement_groups'))
      .toEqual([{ enabled: 0, weekly_report: 0, title_posts: 0, quest_posts: 0 }]);
  });

  it('shows current counters in the collection, refreshes them for a member and includes them in the badge caption', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const day = '2026-11-23';
      vi.setSystemTime(new Date(day + 'T13:00:00Z'));
      const start = new Date(day + 'T00:00:00Z');
      await setGroupEnabled(database.db, group, true, start);
      await setEnrolled(database.db, group, owner, true, start);
      database.sqlite.prepare(`INSERT INTO stats_backfill_state(job_name,version,status,phase,cutoff_day,created_at,updated_at)
        VALUES ('daily_aggregates_v1',?,'done','done','2026-11-24',0,0)`).run(JOB_VERSION);
      database.sqlite.prepare(`INSERT INTO stats_daily_coverage
        (chat_id,day,base_status,profanity_status,criminal_status,source,updated_at)
        VALUES (?,?,'complete','complete','complete','backfill',0)`).run(group, day);
      database.sqlite.prepare(`INSERT INTO stats_daily_user
        (chat_id,day,user_id,message_count,voice_count,voice_duration_seconds) VALUES (?,?,?,1,1,2520)`)
        .run(group, day, owner);

      await handleAchievementUpdate(env, command('/achievements', group));
      expect(sent.at(-1)?.text).toEqual(expect.stringContaining('◇ Подкастерская · 42:00 / 60:00\n'));
      expect(JSON.stringify(sent.at(-1))).toContain('Обновить');
      database.sqlite.prepare('UPDATE stats_daily_user SET voice_duration_seconds=3600').run();
      await handleAchievementUpdate(env, forward('ach:group:' + group, group));
      expect(sent.at(-1)?.text).toEqual(expect.stringContaining('◇ Подкастерская · 60:00 / 60:00 · ждём подтверждения'));
      await handleAchievementUpdate(env, forward('ach:group-card:' + group + ':podcast', group));
      expect(sent.at(-1)?.text).toEqual(expect.stringContaining('60:00 / 60:00'));

      await handleAchievementUpdate(env, forward('ach:album:' + group + ':1', owner));
      expect(sent.at(-1)?.text).toEqual(expect.stringContaining('1 / 3 · До цели — 2 дня'));
      expect(sent.at(-1)?.reply_markup).toMatchObject({ inline_keyboard: expect.arrayContaining([
        [{ text: 'Обновить', callback_data: 'ach:album:' + group + ':1' }],
      ]) });
      expect(database.rows('SELECT * FROM achievement_awards')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows no cross-group, forwarded or foreign-DM access', async () => {
    await handleAchievementUpdate(env, forward('ach:group:' + group, -333));
    const acknowledgment = vi.mocked(fetch).mock.calls[0];
    expect(String(acknowledgment[0])).toMatch(/\/answerCallbackQuery$/);
    expect(JSON.parse(String(acknowledgment[1]?.body))).toEqual({
      callback_query_id: 'q', text: 'Чтобы открыть коллекцию этой группы, отправьте здесь /achievements.', show_alert: true,
    });
    await handleAchievementUpdate(env, forward('ach:join:' + group, owner + 1));
    expect(sent).toEqual([]);
    expect(methods).not.toContain('getChatMember');
    role = 'left';
    await handleAchievementUpdate(env, command('/start ach_223', owner));
    expect(sent.at(-1)?.text).toContain('членство');
    expect(JSON.stringify(sent)).not.toContain('Закрытый тестовый чат');
  });

  it('sends group menus to the originating forum topic only for marked topic messages', async () => {
    const topic = { is_topic_message: true, message_thread_id: 312 };
    const menu = command('/achievements', group);
    menu.message.chat.type = 'supergroup';
    await handleAchievementUpdate(env, { message: { ...menu.message, ...topic } });
    expect(sent.at(-1)).toMatchObject({ chat_id: group, message_thread_id: 312 });
    await handleAchievementUpdate(env, { message: { ...menu.message, is_topic_message: true, message_thread_id: -1 } });
    expect(sent.at(-1)).not.toHaveProperty('message_thread_id');
  });

  it('shows group badge details in the collection message with a way back', async () => {
    await setGroupEnabled(database.db, group, true);
    const adminKeyboard = { inline_keyboard: [[{ text: 'Выключить достижения', callback_data: 'ach:off:' + group }]] };
    const cb = forward('ach:group-card:' + group + ':podcast', group).callback_query;
    await handleAchievementUpdate(env, { callback_query: { ...cb, message: {
      ...cb.message, is_topic_message: true, message_thread_id: 42, reply_markup: adminKeyboard,
    } } });
    expect(methods).toEqual(['getChatMember', 'answerCallbackQuery', 'editMessageText']);
    expect(alerts).toEqual([{ callback_query_id: 'q' }]);
    expect(photos).toHaveLength(0);
    expect(sent.at(-1)).toMatchObject({ chat_id: group, message_id: 45,
      text: expect.stringContaining('Подкастерская\n60 минут голосовых за неделю.\nПока закрыто'),
      reply_markup: { inline_keyboard: [[{ text: '← Коллекция чата', callback_data: 'ach:group:' + group + ':admin' }]] } });
    expect(sent.at(-1)).not.toHaveProperty('message_thread_id');

    await handleAchievementUpdate(env, forward('ach:group:' + group + ':admin', group));
    expect(methods.at(-1)).toBe('editMessageText');
    expect(sent.at(-1)?.text).toContain('Коллекция чата');
    expect(JSON.stringify(sent.at(-1))).toContain('ach:off:' + group);
  });

  describe('private badge previews', () => {
    const preview = () => forward('ach:preview:' + group + ':tomorrow', owner);
    beforeEach(async () => {
      await setGroupEnabled(database.db, group, true);
      await setEnrolled(database.db, group, owner, true);
    });

    it('acknowledges the click and sends the badge details as text when photos are forbidden', async () => {
      photoOutcome = 'rejected';
      const delivery = vi.spyOn(console, 'info').mockImplementation(() => {});
      await handleAchievementUpdate(env, preview());
      expect(methods).toEqual(['answerCallbackQuery', 'getChatMember', 'sendPhoto', 'sendMessage']);
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({
        callback_query_id: 'q', text: 'Открываю карточку…',
      });
      expect(photos).toHaveLength(1);
      expect(sent).toMatchObject([{ chat_id: owner, text: expect.stringContaining('До завтра\nНаписать в два дня подряд. Сутки начинаются в 03:00 МСК.\nПока закрыто') }]);
      expect(delivery.mock.calls).toEqual([[{ event: 'achievement_card_delivery', status: 'text_fallback' }]]);
    });

    it('avoids duplicate badge content when Telegram might already have delivered the photo', async () => {
      photoOutcome = 'unknown';
      const delivery = vi.spyOn(console, 'info').mockImplementation(() => {});
      await handleAchievementUpdate(env, preview());
      expect(methods).toEqual(['answerCallbackQuery', 'getChatMember', 'sendPhoto', 'sendMessage']);
      expect(sent).toEqual([{ chat_id: owner, text: 'Не удалось подтвердить доставку фотографии.' }]);
      expect(delivery.mock.calls).toEqual([[{ event: 'achievement_card_delivery', status: 'unknown' }]]);
    });

    it('records an unconfirmed text fallback when Telegram also rejects the text reply', async () => {
      photoOutcome = 'rejected';
      textConfirmed = false;
      const delivery = vi.spyOn(console, 'info').mockImplementation(() => {});
      expect(await handleAchievementUpdate(env, preview())).toBe(true);
      expect(methods).toEqual(['answerCallbackQuery', 'getChatMember', 'sendPhoto', 'sendMessage']);
      expect(delivery.mock.calls).toEqual([[{ event: 'achievement_card_delivery', status: 'text_fallback_unconfirmed' }]]);
    });
  });

  it('sends an earned private badge as text on rendering failure and keeps the album menu', async () => {
    const art = vi.spyOn(badgeArtModule, 'badgeArt').mockRejectedValue(new Error('unavailable'));
    const delivery = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await setGroupEnabled(database.db, group, true);
    await setEnrolled(database.db, group, owner, true);
    database.sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result)
      VALUES(?,?,'tomorrow','2026-11-23','Два дня подряд')`).run(group, owner);
    await handleAchievementUpdate(env, forward('ach:preview:' + group + ':tomorrow', owner));
    expect(methods).toEqual(['answerCallbackQuery', 'getChatMember', 'sendMessage']);
    expect(sent).toMatchObject([{ chat_id: owner, text: 'До завтра\nНаписать в два дня подряд. Сутки начинаются в 03:00 МСК.\nОткрыто · 2026-11-23\nДва дня подряд в чате. Привычка формируется.' }]);
    expect(sent[0]).not.toHaveProperty('message_thread_id');
    expect(delivery.mock.calls).toEqual([[{ event: 'achievement_card_delivery', status: 'text_fallback' }]]);
    expect(warning.mock.calls).toEqual([['Achievement card rendering failed']]);
    role = 'left';
    await handleAchievementUpdate(env, forward('ach:preview:' + group + ':tomorrow', owner));
    expect(art).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)?.text).not.toContain('Два дня подряд');
  });

  it('preserves the personal album keyboard on rejected, ambiguous and unrenderable shares', async () => {
    await setGroupEnabled(database.db, group, true);
    await setEnrolled(database.db, group, owner, true);
    database.sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result)
      VALUES(?,?,'tomorrow','2026-11-23','Два дня подряд')`).run(group, owner);
    const action = forward('ach:share:' + group + ':tomorrow', owner);
    for (const outcome of ['rejected', 'unknown'] as const) {
      photoOutcome = outcome;
      await handleAchievementUpdate(env, action);
    }
    vi.spyOn(badgeArtModule, 'badgeArt').mockRejectedValue(new Error('render failed'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handleAchievementUpdate(env, action);
    expect(photos).toHaveLength(2);
    expect(sent).toHaveLength(3);
    expect(sent.every(message => message.chat_id === owner && String(message.text).includes('Альбом сохранён'))).toBe(true);
    expect(methods).not.toContain('editMessageText');
    expect(warning.mock.calls).toEqual([['Achievement card rendering failed']]);
  });

  it('retries an unavailable membership check without offering to delete the album', async () => {
    await setGroupEnabled(database.db, group, true);
    await setEnrolled(database.db, group, owner, true);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await handleAchievementUpdate(env, command('/badges', owner));
    const markup = sent.at(-1)?.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    expect(markup.inline_keyboard).toEqual([[{
      text: 'Повторить проверку членства', callback_data: 'ach:album:' + group,
    }]]);
    expect(JSON.stringify(sent.at(-1))).not.toContain('Закрытый тестовый чат');
    await handleAchievementUpdate(env, forward(markup.inline_keyboard[0][0].callback_data, owner));
    expect(sent.at(-1)?.text).toContain('Мой альбом · Закрытый тестовый чат');
  });

  it('identifies the full UTC week of a group award', async () => {
    await setGroupEnabled(database.db, group, true);
    database.sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result)
      VALUES(?,0,'rush-hour','2026-11-22','35 сообщений')`).run(group);
    await handleAchievementUpdate(env, command('/badges', group));
    expect(sent.at(-1)?.text).toContain('🏅 Час пик · 2026-11-16 — 2026-11-22\n◇ Переходящий кубок');
  });

  it('dates a mid-week live award by the week it was earned in', async () => {
    await setGroupEnabled(database.db, group, true);
    database.sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result,live_at)
      VALUES(?,0,'round-table','2026-12-02','Дней за круглым столом: 3',1)`).run(group);
    await handleAchievementUpdate(env, command('/badges', group));
    expect(sent.at(-1)?.text).toContain('🏅 Круглый стол · 2026-11-30 — 2026-12-06');
    expect(sent.at(-1)?.text).not.toContain('2026-11-26');
  });

  it('shows admins an actionable hint when a pre-existing webhook discards callbacks', async () => {
    role = 'administrator';
    webhookFilters = ['message', 'my_chat_member'];
    await handleAchievementUpdate(env, command('/achievements', group));
    expect(sent.at(-1)?.text).toContain('Включить доставку нажатий на кнопки');
    expect(methods).not.toContain('setWebhook');
    webhookFilters.push('callback_query');
    await handleAchievementUpdate(env, command('/achievements', group));
    expect(sent.at(-1)?.text).not.toContain('Включить доставку нажатий на кнопки');
  });

  it('shows the album and schedule without writing a row for an unobserved member', async () => {
    await setGroupEnabled(database.db, group, true);
    await handleAchievementUpdate(env, command('/start ach_223', owner));
    expect(sent.at(-1)?.text).toContain('Открыто 0 из 11');
    expect(sent.at(-1)?.text).toContain('с первых полных суток после сообщения в группе. Сутки начинаются в 03:00 МСК.');
    await handleAchievementUpdate(env, forward('ach:preview:' + group + ':tomorrow', owner));
    expect(photos.at(-1)?.get('caption')).toContain('Пока закрыто');
    expect(database.rows('SELECT * FROM achievement_enrollments')).toEqual([]);
  });

  it('leaves the album erased when a member opens it again or presses an old join button', async () => {
    await setGroupEnabled(database.db, group, true);
    const enrollment = await setEnrolled(database.db, group, owner, true);
    await handleAchievementUpdate(env, forward('ach:erase:' + group + ':' + enrollment!.generation, owner));
    await handleAchievementUpdate(env, command('/start ach_223', owner));
    await handleAchievementUpdate(env, forward('ach:join:' + group, owner));
    expect(database.rows('SELECT * FROM achievement_enrollments')).toEqual([]);
    expect(sent.at(-1)?.text).toContain('Открыто 0 из 11');
  });

  it('lets a departed owner erase only their own confirmed album', async () => {
    await setGroupEnabled(database.db, group, true);
    await setEnrolled(database.db, group, owner, true);
    await setEnrolled(database.db, group, owner + 1, true);
    role = 'left';
    await handleAchievementUpdate(env, command('/badges', owner));
    expect(JSON.stringify(sent.at(-1))).not.toContain('Закрытый тестовый чат');
    await handleAchievementUpdate(env, forward('ach:delete:' + group, owner));
    const markup = sent.at(-1)?.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    await handleAchievementUpdate(env, forward(markup.inline_keyboard[0][0].callback_data, owner));
    expect(database.rows('SELECT user_id FROM achievement_enrollments')).toEqual([{ user_id: owner + 1 }]);
  });

  it('renders locked outlines in the private album and discloses only an explicitly shared earned result', async () => {
    vi.spyOn(badgeArtModule, 'badgeArt').mockResolvedValue({
      width: 1, height: 1, palette: Uint8Array.from([0, 0, 0, 199, 44, 25]), pixels: Uint8Array.of(1),
    });
    await setGroupEnabled(database.db, group, true);
    await setEnrolled(database.db, group, owner, true);
    const cb = forward('ach:preview:' + group + ':tomorrow', owner).callback_query;
    await handleAchievementUpdate(env, { callback_query: { ...cb, message: {
      ...cb.message, is_topic_message: true, message_thread_id: 312,
    } } });
    expect(photos[0].get('chat_id')).toBe(String(owner));
    expect(photos[0].get('message_thread_id')).toBeNull();
    expect(photos[0].get('caption')).toContain('Пока закрыто');
    await handleAchievementUpdate(env, forward('ach:share:' + group + ':tomorrow', owner));
    expect(photos).toHaveLength(1);
    database.sqlite.prepare(`INSERT INTO achievement_awards(chat_id,user_id,badge_id,earned_day,result)
      VALUES(?,?,'tomorrow','2026-11-23','Два дня подряд')`).run(group, owner);
    await handleAchievementUpdate(env, forward('ach:share:' + group + ':tomorrow', owner));
    expect(photos[1].get('caption')).toBe('До завтра\n2026-11-23\nДва дня подряд в чате. Привычка формируется.');
    expect(photos[1].get('reply_markup')).toBeNull();
    expect(photos[1].get('photo')).toBeInstanceOf(Blob);
  });

  it('produces a valid, compressed weekly chart and captions that identify the actual peak date', async () => {
    const report = weeklyRules('2026-11-02', [], [{ day:'2026-11-04', hour:22, count:73 }], 5, 0, null);
    report.badges = [];
    const { png, caption } = await weeklyCard(report);
    const bytes = Buffer.from(png);
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137,80,78,71,13,10,26,10]));
    const idat = bytes.indexOf('IDAT');
    expect(inflateSync(bytes.subarray(idat + 4, idat + 4 + bytes.readUInt32BE(idat - 4))).length).toBe(705 * 400);
    expect(caption).toContain('2026-11-04 в 22:00 UTC');
    expect(png.length).toBeLessThan(100_000);
  });

  it('shows the weekly peak in the group zone, including a date that rolls over locally', async () => {
    const report = weeklyRules('2026-11-02', [], [{ day:'2026-11-04', hour:22, count:73 }], 5, 0, null,
      weeklyZone('Europe/Moscow'));
    expect(report.zone).toBe('Europe/Moscow');
    expect(report.badges.find(b => b.id === 'rush-hour')?.result).toContain('2026-11-05 01:00 МСК · 73');
    report.badges = [];
    const { caption } = await weeklyCard(report);
    expect(caption).toContain('2026-11-05 в 01:00 МСК');
    expect(caption).not.toContain('UTC');
  });

  it('lets an administrator pick the group zone and rewrites hours in badge rules', async () => {
    await setGroupEnabled(database.db, group, true);
    role = 'administrator';
    await handleAchievementUpdate(env, command('/achievements', group));
    expect(JSON.stringify(sent.at(-1))).toContain('ach:zones:' + group);
    await handleAchievementUpdate(env, forward('ach:zones:' + group, group));
    expect(sent.at(-1)?.text).toContain('сейчас Москва (МСК)');
    expect(JSON.stringify(sent.at(-1))).toContain('ach:zone:' + group + ':ekb');
    await handleAchievementUpdate(env, forward('ach:zone:' + group + ':ekb', group));
    expect(database.sqlite.prepare('SELECT time_zone FROM achievement_groups WHERE chat_id=?').get(group))
      .toEqual({ time_zone: 'Asia/Yekaterinburg' });
    expect(JSON.stringify(sent.at(-1))).toContain('Часовой пояс · Екатеринбург (МСК+2)');
    await handleAchievementUpdate(env, forward('ach:album:' + group, owner));
    expect(sent.at(-1)?.text).toContain('Написать в 03:00–09:59 МСК+2 в три даты');
    expect(sent.at(-1)?.text).toContain('Сутки начинаются в 05:00 МСК+2.');
    role = 'member';
    await handleAchievementUpdate(env, forward('ach:zone:' + group + ':msk', group));
    expect(alerts.at(-1)?.text).toBe('Менять настройки может администратор группы.');
  });

  it('distinguishes a known Telegram rate limit from a lost response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
      ok: false, error_code: 429, parameters: { retry_after: 7 },
    }, { status: 429 })).mockRejectedValueOnce(new Error('disconnect')));
    expect(await sendCard(env, group, new Uint8Array(), '')).toEqual({ status: 'retry', retryAfter: 7 });
    expect(await sendCard(env, group, new Uint8Array(), '')).toEqual({ status: 'unknown' });
  });
});
