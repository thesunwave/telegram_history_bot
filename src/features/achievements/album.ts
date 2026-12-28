import type { Env } from '../../core/env';
import { mondayOf, shiftDay } from './calendar';
import { getEnrollment, getGroup, listAwards } from './repository';
import { GROUP_BADGES, PERSONAL_BADGES } from './rules';
import { conversationProgress, groupProgress, personalProgress, type CollectionProgress } from './progress';
import { progressCopy, telegramProgress } from './progress-copy';
import { awardLine } from './flavor';
import { button, botUsername, groupTitle, socialAvailable, type Buttons, type View } from './settings';
import { readRarity, rarityText } from './rarity';
import { getConversationStatus } from './social';
import { dayNote, groupZone, localStamp, zonedBadge, zoneLabel } from './time-zone';
import { visibleConversationBadges } from './social-score';

function automaticParticipation(zone?: string) {
  return 'Личные бейджи считаются автоматически. Для дневных бейджей учёт начинается '
    + 'с первых полных суток после сообщения в группе. ' + dayNote(zone);
}

export async function groupCollection(env: Env, chat: number, user: number, admin: boolean): Promise<View> {
  const [group, earned] = await Promise.all([getGroup(env.DB, chat), listAwards(env.DB, chat)]);
  const now = new Date();
  const progress = await groupProgress(env, chat, group, now);
  const zone = group?.time_zone;
  const lines = ['Коллекция чата · ' + earned.length + ' из ' + GROUP_BADGES.length];
  const rows: string[] = [];
  for (const badge of GROUP_BADGES) {
    const win = earned.find(entry => entry.badge_id === badge.id);
    if (win) {
      // Live awards land mid-week, so derive the week from the award day instead of assuming Sunday.
      const monday = mondayOf(win.earned_day);
      rows.push('🏅 ' + badge.title + ' · ' + monday + ' — ' + shiftDay(monday, 6));
      continue;
    }
    const state = progress[badge.id];
    const counter = state?.conditions.length === 1 ? progressCopy(state).rows[0].counter : '';
    rows.push('◇ ' + badge.title + (counter ? ' · ' + counter : '') + (state?.pendingAward ? ' · ждём подтверждения' : ''));
  }
  lines.push(rows.join('\n'));
  if (group?.enabled) {
    const monday = mondayOf(now.toISOString().slice(0, 10));
    const start = [monday, group.start_day].sort()[1];
    const status = Object.values(progress).find(entry => entry.status === 'confirmed' || entry.status === 'provisional');
    const note = status?.status === 'confirmed' && status.day ? ' · подтверждено по ' + status.day
      : status?.status === 'provisional' ? ' · предварительно' : '';
    lines.push((monday < group.start_day ? 'Первая неделя · ' : 'Неделя · ') + start + ' — ' + shiftDay(start, 6)
      + note + '. Нажмите на бейдж, чтобы увидеть условие.');
    lines.push(automaticParticipation(zone));
    if (group.title_posts) lines.push('Переходящие титулы недели вручаются по понедельникам в 10:00 МСК. Свои — в /profile.');
  } else {
    lines.push('Достижения выключены. Включить их может администратор группы.');
  }
  const username = await botUsername(env);
  const buttons: Buttons = [[{ text: 'Мои бейджи', url: 'https://t.me/' + username + '?start=ach_' + Math.abs(chat) }]];
  if (group?.enabled) buttons.push([button('Обновить', 'group', chat)]);
  for (let i = 0; i < GROUP_BADGES.length; i += 2) {
    buttons.push(GROUP_BADGES.slice(i, i + 2).map(badge => button(badge.title, 'group-card', chat, badge.id)));
  }
  if (admin) {
    buttons.push([button(group?.enabled ? 'Выключить достижения' : 'Включить достижения',
      group?.enabled ? 'off' : 'on', chat)]);
    if (group?.enabled) buttons.push([button(group.award_cards ? 'Выключить карточки наград' : 'Включить карточки наград',
      group.award_cards ? 'cards-off' : 'cards-on', chat)]);
    if (group?.enabled) buttons.push([button(group.weekly_report ? 'Выключить еженедельную карточку' : 'Включить еженедельную карточку',
      group.weekly_report ? 'weekly-off' : 'weekly-on', chat)]);
    if (group?.enabled) buttons.push([button(group.title_posts ? 'Выключить титулы недели' : 'Включить титулы недели',
      group.title_posts ? 'titles-off' : 'titles-on', chat)]);
    if (group?.enabled) buttons.push([button(group.quest_posts ? 'Выключить квесты недели' : 'Включить квесты недели',
      group.quest_posts ? 'quests-off' : 'quests-on', chat)]);
    if (group?.enabled) buttons.push([button('Часовой пояс · ' + groupZone(zone).label + ' (' + zoneLabel(zone) + ')',
      'zones', chat)]);
    if (group?.enabled) buttons.push([button(group.spicy_titles ? 'Выключить острые титулы' : 'Включить острые титулы',
      group.spicy_titles ? 'spicy-off' : 'spicy-on', chat)]);
    if (group?.enabled && socialAvailable(env)) {
      const settings = await getConversationStatus(env.DB, chat, user);
      buttons.push([button(settings.groupSince === null ? 'Включить полку «Разговор»' : 'Выключить полку «Разговор»',
        settings.groupSince === null ? 'group-social' : 'group-unsocial', chat)]);
    }
  }
  return { text: lines.join('\n\n'), buttons };
}

export async function personalAlbum(env: Env, chat: number, owner: number, page = 0): Promise<View> {
  const [group, enrollment, title] = await Promise.all([
    getGroup(env.DB, chat), getEnrollment(env.DB, chat, owner), groupTitle(env, chat),
  ]);
  if (!enrollment && !group?.enabled) return { text: 'В этой группе достижения выключены.' };
  const [awards, social, rarity] = await Promise.all([
    enrollment ? listAwards(env.DB, chat, owner) : [],
    socialAvailable(env) ? getConversationStatus(env.DB, chat, owner) : { groupSince: null, memberSince: null },
    readRarity(env.DB, chat),
  ]);
  // Retain earned social badges when the group later turns off reply observation.
  const active = group?.enabled && enrollment?.enabled;
  const extra = visibleConversationBadges(Boolean(group?.enabled && social.groupSince !== null), awards);
  const zone = group?.time_zone;
  const badges = [...PERSONAL_BADGES, ...extra].map(badge => zonedBadge(badge, zone));
  const [progress, replies] = await Promise.all([
    personalProgress(env, chat, owner, group, enrollment),
    active && social.groupSince !== null && social.memberSince !== null ? conversationProgress(env, chat, owner) : {},
  ]);
  const size = 5;
  page = Math.min(page, Math.floor((badges.length - 1) / size));
  const lines = ['Мой альбом · ' + title, 'Открыто ' + awards.length + ' из ' + badges.length];
  const buttons: Buttons = [];
  if (!enrollment || (group?.enabled && enrollment.group_pause)) lines.push(automaticParticipation(zone));
  else if (!active) lines.push('Сбор на паузе. Открытые бейджи сохранены.');
  else lines.push('Учёт с ' + enrollment.start_day + '. Дневные бейджи выдаются после проверки статистики. '
    + dayNote(zone));
  if (active && social.memberSince !== null) lines.push('Ответы учитываются с '
    + localStamp(social.memberSince, zone) + ' ' + zoneLabel(zone) + '.');
  const progressById: CollectionProgress = { ...progress, ...replies };
  for (const badge of badges.slice(page * size, (page + 1) * size)) {
    const win = awards.find(entry => entry.badge_id === badge.id);
    if (win) {
      const rare = rarityText(rarity, badge.id);
      lines.push('🏅 ' + badge.title + ' · ' + win.earned_day + '\n' + awardLine(badge.id, win.result) + (rare ? '\n' + rare : ''));
      buttons.push([button('Поделиться · ' + badge.title, 'share', chat, badge.id)]);
    } else {
      lines.push(['◇ ' + badge.title, badge.description, ...telegramProgress(progressById[badge.id])].join('\n'));
      buttons.push([button('◇ ' + badge.title, 'preview', chat, badge.id)]);
    }
  }
  const pages = [];
  if (page > 0) pages.push(button('← Назад', 'album', chat, String(page - 1)));
  if ((page + 1) * size < badges.length) pages.push(button('Дальше →', 'album', chat, String(page + 1)));
  if (pages.length) buttons.push(pages);
  if (active) buttons.push([button('Обновить', 'album', chat, String(page))]);
  if (active && social.groupSince !== null) {
    buttons.push([button(social.memberSince === null ? 'Как работает полка «Разговор»' : 'Прекратить учёт ответов',
      social.memberSince === null ? 'consent' : 'leave-social', chat)]);
  }
  if (enrollment) {
    if (group?.enabled) buttons.push([button(enrollment.enabled ? 'Поставить на паузу' : 'Возобновить',
      enrollment.enabled ? 'pause' : 'join', chat)]);
    else if (enrollment.group_pause) buttons.push([button('Оставить на паузе', 'pause', chat)]);
    buttons.push([button('Удалить мой альбом', 'delete', chat)]);
  }
  return { text: lines.join('\n\n'), buttons };
}
