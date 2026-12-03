import type { Env } from '../../core/env';
import { getEnrollment, getGroup, listAwards, type Award } from './repository';
import { PERSONAL_BADGES, type Badge } from './rules';
import { awardLine } from './flavor';
import { roleOf, socialAvailable } from './settings';
import { readRarity, rarityText, type Rarity } from './rarity';
import { getConversationStatus } from './social';
import { DUTCH_RUDDER, visibleConversationBadges } from './social-score';
import { memberTitles, type HeldTitle } from './title-ceremony';
import { plural, streakLabel } from './titles';

export type ProfileState = 'active' | 'paused' | 'waiting' | 'disabled';
export interface ProfileBadge { badge: Badge; award: Award; conversation: boolean }
export interface MemberProfile {
  state: ProfileState; total: number; earned: ProfileBadge[];
  rarity: Rarity;
  zone?: string;
  titles?: { held: HeldTitle[]; weeks: number };
}

/** Only current members have a public profile. The owner can always see their own. */
export async function profileAccess(env: Env, chat: number, member: number, viewer: number) {
  if (member === viewer) return 'ok' as const;
  const role = await roleOf(env, chat, member);
  return role === 'admin' || role === 'member' ? 'ok' as const : role;
}

/**
 * Collect the badges a member has earned in a group, for any member of that group.
 * Progress stays private to the album owner. The secret badge is shown only to its owner.
 */
export async function memberProfile(env: Env, chat: number, member: number, viewer: number): Promise<MemberProfile> {
  const [group, enrollment, awards, social, rarity] = await Promise.all([
    getGroup(env.DB, chat), getEnrollment(env.DB, chat, member), listAwards(env.DB, chat, member),
    socialAvailable(env) ? getConversationStatus(env.DB, chat, member) : { groupSince: null, memberSince: null },
    readRarity(env.DB, chat),
  ]);
  // A disabled group crowns nobody, so its old titles are no longer current.
  const titles = group?.enabled ? await memberTitles(env.DB, chat, member, Boolean(group.spicy_titles)) : undefined;
  const own = viewer === member;
  const conversation = visibleConversationBadges(Boolean(group?.enabled && social.groupSince !== null), awards)
    .filter(badge => own || badge.id !== DUTCH_RUDDER.id);
  const catalog = [...PERSONAL_BADGES.map(badge => ({ badge, conversation: false })),
    ...conversation.map(badge => ({ badge, conversation: true }))];
  const earned = enrollment ? catalog.flatMap(({ badge, conversation }) => {
    const award = awards.find(entry => entry.badge_id === badge.id);
    return award ? [{ badge, award, conversation }] : [];
  }).sort((a, b) => b.award.earned_day.localeCompare(a.award.earned_day)) : [];
  const state: ProfileState = !group?.enabled ? 'disabled' : !enrollment ? 'waiting'
    : enrollment.enabled ? 'active' : 'paused';
  return { state, total: catalog.length, earned, rarity, titles, zone: group?.time_zone };
}

const STATE_NOTE: Record<ProfileState, string> = {
  active: '',
  waiting: 'Участие автоматическое: бейджи начнут считаться после первого сообщения в группе.',
  paused: 'Альбом на паузе. Открытые бейджи сохранены.',
  disabled: 'Достижения в этой группе сейчас выключены. Открытые бейджи сохранены.',
};

/** Plain-text profile for a group chat. Telegram renders it without parse mode. */
export function profileText(name: string, profile: MemberProfile): string {
  const lines = ['Профиль · ' + name, 'Бейджи: ' + profile.earned.length + ' из ' + profile.total];
  if (STATE_NOTE[profile.state]) lines.push(STATE_NOTE[profile.state]);
  const titles = titleLines(profile.titles);
  if (titles) lines.push(titles);
  if (!profile.earned.length && profile.state === 'active') lines.push('Пока ни одного бейджа. Всё впереди.');
  for (const { badge, award } of profile.earned) {
    const rare = rarityText(profile.rarity, badge.id);
    lines.push('🏅 ' + badge.title + ' · ' + award.earned_day + '\n' + awardLine(badge.id, award.result) + (rare ? '\n' + rare : ''));
  }
  return lines.join('\n\n');
}

/** Current weekly titles with streaks, then the all-time count. Empty when nothing was ever held. */
function titleLines(titles: MemberProfile['titles']): string {
  if (!titles?.weeks) return '';
  const lines = titles.held.map(({ rule, streak, value }) =>
    rule.emoji + ' ' + rule.title + ' · ' + streakLabel(streak) + ' · ' + plural(value, rule.unit));
  if (!lines.length) lines.push('Сейчас без титула. Отобрали.');
  return ['👑 Титулы недели', ...lines, 'Титулов за всё время: ' + titles.weeks].join('\n');
}

/** Name a Telegram user from the update itself, without stored profile data. */
export function displayName(user: { first_name?: unknown; last_name?: unknown; username?: unknown }): string {
  const parts = [user.first_name, user.last_name].filter((part): part is string => typeof part === 'string' && !!part.trim());
  const name = parts.join(' ').trim() || (typeof user.username === 'string' && user.username ? '@' + user.username : '');
  return Array.from(name || 'Участник').slice(0, 64).join('');
}
