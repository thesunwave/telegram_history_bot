import type { Env } from '../core/env';
import { Logger } from '../core/logger';
import {
  getEnrollment, getGroup, groupNotifications, listAwards, setAwardCards, setQuestPosts, setTitlePosts,
  setWeeklyReport, type Award, type GroupNotifications,
} from '../features/achievements/repository';
import { mondayOf } from '../features/achievements/calendar';
import { GROUP_BADGES, PERSONAL_BADGES, type Badge } from '../features/achievements/rules';
import { conversationProgress, groupProgress, personalProgress, type AchievementProgress,
  type CollectionProgress } from '../features/achievements/progress';
import { progressCopy } from '../features/achievements/progress-copy';
import { botUsername, socialAvailable } from '../features/achievements/settings';
import { getConversationStatus } from '../features/achievements/social';
import { DUTCH_RUDDER, visibleConversationBadges } from '../features/achievements/social-score';
import { badgePoster } from '../features/achievements/badge-art-generated';
import { memberProfile, profileAccess } from '../features/achievements/profile';
import { rarityOf, readRarity, type Rarity } from '../features/achievements/rarity';
import { localizeAchievementBadge, type AdminLanguage } from './admin-i18n';
import { dayNote, zonedBadge } from '../features/achievements/time-zone';

export interface AdminAchievementBadge extends Badge {
  earnedDay: string | null;
  result: string | null;
  current: number | null;
  target: number | null;
  progress?: AchievementProgress & { display: ReturnType<typeof progressCopy> };
  conversation?: true;
  posterUrl?: string;
  rarity?: { holders: number; members: number } | null;
}

function badgeList(
  language: AdminLanguage, catalog: Badge[], awards: Award[], progress: CollectionProgress, zone?: string, rarity?: Rarity,
): AdminAchievementBadge[] {
  return catalog.map(({ id, title, description }) => zonedBadge(localizeBadge(language, id, title, description,
    awards, progress, rarity), zone, language));
}

function localizeBadge(language: AdminLanguage, id: string, title: string, description: string, awards: Award[],
  progress: CollectionProgress, rarity?: Rarity): AdminAchievementBadge {
  const win = awards.find(award => award.badge_id === id);
  const score = progress[id];
  const conditions = score?.conditions ?? [];
  return localizeAchievementBadge(language, {
    id, title, description, earnedDay: win?.earned_day ?? null, result: win?.result ?? null,
    current: conditions.length ? Math.min(...conditions.map(row => row.current)) : null,
    target: conditions[0]?.target ?? null,
    ...(!win && score ? { progress: { ...score, display: progressCopy(score, language) } } : {}),
    ...(win && rarity ? { rarity: rarityOf(rarity, id) } : {}),
  });
}

async function albumLink(env: Env, chat: number): Promise<string | null> {
  try {
    return 'https://t.me/' + await botUsername(env) + '?start=ach_' + Math.abs(chat);
  } catch {
    Logger.warn('Telegram bot name unavailable for dashboard album link');
    return null;
  }
}

/** Return a secret poster only after the caller's chat access and badge ownership are verified. */
export async function getAdminSecretPoster(env: Env, chat: number, viewer: number): Promise<Response> {
  const awards = await listAwards(env.DB, chat, viewer);
  if (!awards.some(award => award.badge_id === DUTCH_RUDDER.id)) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
  }
  return badgePoster(DUTCH_RUDDER.id, 'GET', 'private');
}

/** Read the selected group's collection and only the authenticated member's own album. */
export async function getAdminAchievements(env: Env, chat: number, viewer: number, language: AdminLanguage) {
  const now = new Date();
  const [settings, groupAwards, enrollment, social] = await Promise.all([
    getGroup(env.DB, chat), listAwards(env.DB, chat), getEnrollment(env.DB, chat, viewer),
    socialAvailable(env) ? getConversationStatus(env.DB, chat, viewer) : { groupSince: null, memberSince: null },
  ]);
  const enabled = Boolean(settings?.enabled);
  const active = enabled && (!enrollment || Boolean(enrollment.enabled));
  const [awards, weekly, personal, replies, url, rarity] = await Promise.all([
    enrollment ? listAwards(env.DB, chat, viewer) : [],
    groupProgress(env, chat, settings, now),
    personalProgress(env, chat, viewer, settings, enrollment, now),
    active && social.groupSince !== null && social.memberSince !== null ? conversationProgress(env, chat, viewer) : {},
    enabled || enrollment ? albumLink(env, chat) : null,
    readRarity(env.DB, chat),
  ]);
  const conversation = visibleConversationBadges(enabled && social.groupSince !== null, awards);
  const monday = mondayOf(now.toISOString().slice(0, 10));
  const zone = settings?.time_zone;
  return {
    group: {
      enabled,
      weekStart: settings?.enabled && monday >= settings.start_day ? monday : null,
      dayNote: dayNote(zone, language),
      notifications: groupNotifications(settings),
      badges: badgeList(language, GROUP_BADGES, groupAwards, weekly, zone),
    },
    personal: {
      state: active ? 'available' : enrollment ? 'paused' : 'not-enrolled',
      albumUrl: url,
      badges: [
        ...badgeList(language, PERSONAL_BADGES, awards, personal, zone, rarity),
        ...badgeList(language, conversation, awards, replies, zone, rarity).map(badge => ({
          ...badge, conversation: true as const,
          ...(badge.id === DUTCH_RUDDER.id
            ? { posterUrl: '/admin/api/achievements/secret-poster?chatId=' + chat } : {}),
        })),
      ],
    },
  };
}

export const ACHIEVEMENT_NOTIFICATION_FIELDS = ['awardCards', 'weeklyReport', 'titlePosts', 'questPosts'] as const;
export type AchievementNotificationField = typeof ACHIEVEMENT_NOTIFICATION_FIELDS[number];
export type AchievementNotificationPatch = Partial<Record<AchievementNotificationField, boolean>>;

/** Validate a strict partial update; unknown keys and non-boolean values are rejected. */
export function parseAchievementNotificationPatch(input: unknown): AchievementNotificationPatch | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (!entries.length) return null;
  const patch: AchievementNotificationPatch = {};
  for (const [key, value] of entries) {
    if (!ACHIEVEMENT_NOTIFICATION_FIELDS.includes(key as AchievementNotificationField) ||
        typeof value !== 'boolean') return null;
    patch[key as AchievementNotificationField] = value;
  }
  return patch;
}

export async function updateAdminAchievementNotifications(
  env: Env,
  chat: number,
  patch: AchievementNotificationPatch,
): Promise<{ ok: true; notifications: GroupNotifications } | { ok: false; status: number; error: string }> {
  const group = await getGroup(env.DB, chat);
  if (!group?.enabled) return { ok: false, status: 409, error: 'Сначала включите достижения в чате.' };
  if (patch.awardCards !== undefined) await setAwardCards(env.DB, chat, patch.awardCards);
  if (patch.weeklyReport !== undefined) await setWeeklyReport(env.DB, chat, patch.weeklyReport);
  if (patch.titlePosts !== undefined) await setTitlePosts(env.DB, chat, patch.titlePosts);
  if (patch.questPosts !== undefined) await setQuestPosts(env.DB, chat, patch.questPosts);
  return { ok: true, notifications: groupNotifications(await getGroup(env.DB, chat)) };
}

/** Show any group member the badges another member has earned. Progress and the secret poster stay private. */
export async function getAdminMemberAchievements(
  env: Env, chat: number, member: number, viewer: number, language: AdminLanguage,
) {
  const access = await profileAccess(env, chat, member, viewer);
  if (access !== 'ok') return access;
  const profile = await memberProfile(env, chat, member, viewer);
  return {
    state: profile.state,
    total: profile.total,
    badges: profile.earned.map(({ badge, award, conversation }) => ({
      ...zonedBadge(localizeAchievementBadge(language, {
        id: badge.id, title: badge.title, description: badge.description,
        earnedDay: award.earned_day, result: award.result,
      }), profile.zone, language),
      rarity: rarityOf(profile.rarity, badge.id),
      ...(conversation ? { conversation: true as const } : {}),
      ...(badge.id === DUTCH_RUDDER.id ? { posterUrl: '/admin/api/achievements/secret-poster?chatId=' + chat } : {}),
    })),
  };
}
