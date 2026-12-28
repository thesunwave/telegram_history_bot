import type { Env } from '../core/env';
import { BOT_MEMBERSHIP_PREFIX } from '../core/consts';
import { Logger } from '../core/logger';
import { pauseGroupDependents, setGroupEnabled } from '../features/achievements/repository';
import { callTelegram } from '../features/achievements/settings';
import { decodeStartSource, START_SOURCE_PREFIX, type StartSource } from './start-source';
import { isTelegramUserInChat, listAdminChats, saveAdminChatMeta, type AdminChatMeta } from './admin-chats';

const MEMBER_STATUSES = ['creator', 'administrator', 'member', 'restricted', 'left', 'kicked'];

interface MembershipUpdate {
  chat: { id: number; type?: string; title?: string; username?: string };
  date: number;
  new_chat_member: { status: string; is_member?: boolean };
  old_chat_member: { status: string; is_member?: boolean };
}

interface InstallationState {
  status: string;
  active: boolean;
  installedAt?: number;
  statusChangedAt: number;
  updateId?: number;
}

/** Membership confirmed by a live getChatMember call instead of a webhook event. */
export interface LiveInstallationState {
  source: 'live';
  status: string;
  active: boolean;
  /** Unix seconds when Telegram answered the check. */
  checkedAt: number;
}

export type InstallationMembership = InstallationState | LiveInstallationState;

/** Aggregate group activity shown in the owner's installation overview. */
export interface InstallationActivity {
  messages7d: number;
  writers7d: number;
  messages30d: number;
  writers30d: number;
  /** Message totals for 14 UTC days ending today, oldest first. */
  chart: number[];
}

export interface BotInstallation extends AdminChatMeta {
  membership: InstallationMembership | null;
  achievementsEnabled: boolean | null;
  startSource: StartSource | null;
  /** Never contains text or per-user rows; null for personal dialogs. */
  activity: InstallationActivity | null;
}

const ACTIVITY_CHART_DAYS = 14;
const ACTIVITY_LONG_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_MEMBERSHIP_CACHE_PREFIX = 'bot_live_membership:';
const LIVE_MEMBERSHIP_CACHE_TTL_SECONDS = 5 * 60;
const LIVE_MEMBERSHIP_CONCURRENCY = 5;

/** UTC days covered by the 14-bar activity chart; shared with the page renderer. */
export function installationActivityChartDays(now = new Date()): string[] {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  return Array.from({ length: ACTIVITY_CHART_DAYS }, (_, index) => {
    const day = new Date(today);
    day.setUTCDate(day.getUTCDate() - (ACTIVITY_CHART_DAYS - 1 - index));
    return day.toISOString().slice(0, 10);
  });
}

function isActive(member: MembershipUpdate['new_chat_member']): boolean {
  return member.status === 'restricted'
    ? member.is_member === true
    : ['creator', 'administrator', 'member'].includes(member.status);
}

async function readInstallation(env: Env, chatId: number): Promise<InstallationState | null> {
  const row = await env.DB.prepare('SELECT settings_json FROM app_settings WHERE scope = ?')
    .bind(`${BOT_MEMBERSHIP_PREFIX}${chatId}`).first<{ settings_json: string }>();
  return decodeInstallation(row?.settings_json);
}

function decodeInstallation(raw?: string | null): InstallationState | null {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as InstallationState;
    return MEMBER_STATUSES.includes(state.status) && typeof state.active === 'boolean' &&
      Number.isFinite(state.statusChangedAt) ? state : null;
  } catch {
    return null;
  }
}

function liveMembershipCacheKey(botId: number, chatId: number): string {
  return `${LIVE_MEMBERSHIP_CACHE_PREFIX}${botId}:${chatId}`;
}

function parseLiveMembership(value: unknown): LiveInstallationState | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<LiveInstallationState>;
  if (typeof raw.status !== 'string' || !MEMBER_STATUSES.includes(raw.status) ||
      typeof raw.active !== 'boolean' || typeof raw.checkedAt !== 'number' ||
      !Number.isFinite(raw.checkedAt)) return null;
  return { source: 'live', status: raw.status, active: raw.active, checkedAt: raw.checkedAt };
}

/** Reuse a recent check so repeated dashboard loads do not hammer getChatMember. */
async function readCachedLiveMembership(
  env: Env,
  botId: number,
  chatId: number,
): Promise<LiveInstallationState | null> {
  try {
    const cached = await env.HISTORY.get(liveMembershipCacheKey(botId, chatId), 'json');
    const state = parseLiveMembership(cached);
    if (!state) return null;
    const ageSeconds = Date.now() / 1000 - state.checkedAt;
    return ageSeconds >= 0 && ageSeconds < LIVE_MEMBERSHIP_CACHE_TTL_SECONDS ? state : null;
  } catch {
    return null;
  }
}

/** Returns null on any Telegram error so callers keep the status unknown. */
async function fetchLiveMembership(
  env: Env,
  chatId: number,
  botId: number,
): Promise<LiveInstallationState | null> {
  try {
    const member = await callTelegram<{ status?: unknown; is_member?: unknown }>(
      env, 'getChatMember', { chat_id: chatId, user_id: botId },
    );
    if (typeof member?.status !== 'string' || !MEMBER_STATUSES.includes(member.status)) return null;
    return {
      source: 'live',
      status: member.status,
      active: isActive({ status: member.status, is_member: member.is_member === true }),
      checkedAt: Math.floor(Date.now() / 1000),
    };
  } catch {
    return null;
  }
}

async function cacheLiveMembership(
  env: Env,
  botId: number,
  chatId: number,
  membership: LiveInstallationState,
): Promise<void> {
  try {
    await env.HISTORY.put(liveMembershipCacheKey(botId, chatId), JSON.stringify(membership), {
      expirationTtl: LIVE_MEMBERSHIP_CACHE_TTL_SECONDS,
    });
  } catch {
    // The cache is best effort; this request still returns the live result.
  }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/**
 * Confirms bot membership for chats that never received a my_chat_member event.
 * Only successful Telegram answers are returned; failures stay absent (unknown).
 */
async function resolveLiveMemberships(
  env: Env,
  chatIds: number[],
): Promise<Map<number, LiveInstallationState>> {
  const byChat = new Map<number, LiveInstallationState>();
  if (chatIds.length === 0 || !env.TOKEN) return byChat;

  let botId: number;
  try {
    const me = await callTelegram<{ id?: unknown }>(env, 'getMe', {});
    if (!Number.isSafeInteger(me?.id) || (me.id as number) <= 0) {
      throw new Error('Bot identity unavailable');
    }
    botId = me.id as number;
  } catch (error) {
    Logger.warn('Live bot membership unavailable', {
      op: 'admin_installations_membership',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return byChat;
  }

  const misses: number[] = [];
  await Promise.all(chatIds.map(async chatId => {
    const cached = await readCachedLiveMembership(env, botId, chatId);
    if (cached) byChat.set(chatId, cached);
    else misses.push(chatId);
  }));
  await runWithConcurrency(misses, LIVE_MEMBERSHIP_CONCURRENCY, async chatId => {
    const live = await fetchLiveMembership(env, chatId, botId);
    if (!live) return;
    byChat.set(chatId, live);
    await cacheLiveMembership(env, botId, chatId, live);
  });
  return byChat;
}

function isGroup(type?: string): boolean {
  return type === 'group' || type === 'supergroup';
}

function canBeGroup(chat: AdminChatMeta): boolean {
  return chat.chatId < 0 && (!chat.type || isGroup(chat.type));
}

/** Records bot membership events without storing the actor or Telegram payload. */
export async function recordBotMembership(
  env: Env,
  update: MembershipUpdate,
  updateId?: number,
): Promise<void> {
  if (!Number.isSafeInteger(update?.chat?.id) || !Number.isFinite(update.date) ||
      !MEMBER_STATUSES.includes(update.new_chat_member?.status) || !update.old_chat_member) return;

  const active = isActive(update.new_chat_member);
  const installedAt = active && !isActive(update.old_chat_member)
    ? update.date : undefined;
  const state: InstallationState = {
    status: update.new_chat_member.status,
    active,
    installedAt,
    statusChangedAt: update.date,
    updateId,
  };
  // D1 compares and writes in one statement: concurrent deliveries cannot replace
  // a newer membership with an older one. Preserve install time on role changes.
  const scope = BOT_MEMBERSHIP_PREFIX + update.chat.id;
  const membership = env.DB.prepare(`
    INSERT INTO app_settings(scope, settings_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(scope) DO UPDATE SET
      settings_json = json_set(excluded.settings_json, '$.installedAt', COALESCE(
        json_extract(excluded.settings_json, '$.installedAt'),
        json_extract(app_settings.settings_json, '$.installedAt'))),
      updated_at = CURRENT_TIMESTAMP
    WHERE json_extract(excluded.settings_json, '$.statusChangedAt') >
            json_extract(app_settings.settings_json, '$.statusChangedAt')
       OR (json_extract(excluded.settings_json, '$.statusChangedAt') =
             json_extract(app_settings.settings_json, '$.statusChangedAt')
           AND COALESCE(json_extract(excluded.settings_json, '$.updateId'), -1) >
             COALESCE(json_extract(app_settings.settings_json, '$.updateId'), -1))
  `).bind(scope, JSON.stringify(state));
  const confirmedRemoval = ['left', 'kicked'].includes(state.status) ||
    (state.status === 'restricted' && update.new_chat_member.is_member === false);
  const group = update.chat.type === 'group' || update.chat.type === 'supergroup';
  let result;
  if (group && confirmedRemoval) {
    // Fence the cleanup against the same Telegram (timestamp, update_id) order
    // as membership. A redelivery after reinstall cannot erase the new consent.
    const generation = crypto.randomUUID();
    const pause = env.DB.prepare(`UPDATE achievement_groups SET enabled=0,generation=?
      WHERE chat_id=? AND enabled=1 AND NOT EXISTS (
        SELECT 1 FROM app_settings WHERE scope=? AND (
          json_extract(settings_json,'$.statusChangedAt')>? OR (
            json_extract(settings_json,'$.statusChangedAt')=? AND
            COALESCE(json_extract(settings_json,'$.updateId'),-1)>=?)))`)
      .bind(generation, update.chat.id, scope, update.date, update.date, updateId ?? -1);
    const batch = await env.DB.batch([
      pause, ...pauseGroupDependents(env.DB, update.chat.id, generation), membership,
    ]);
    result = batch[batch.length - 1];
  } else {
    result = await membership.run();
  }
  if (result.meta?.changes === 0) return;
  // Membership-only chats must be discoverable even before their first message.
  const metadata = await env.HISTORY.get(`admin_chat:${update.chat.id}`);
  let lastSeenAt = 0;
  try {
    const parsed = metadata ? JSON.parse(metadata) : null;
    if (Number.isFinite(parsed?.lastSeenAt)) lastSeenAt = parsed.lastSeenAt;
  } catch {
    // Recover corrupted chat metadata from the current membership event.
  }
  await saveAdminChatMeta(env, update.chat, lastSeenAt);
}

function count(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
}

/**
 * Reads coarse per-group activity for the owner's installation overview.
 * Deliberately aggregate-only: no usernames, message text or per-user rows.
 */
async function readInstallationActivity(
  env: Env,
  groupIds: Set<number>,
): Promise<Map<number, InstallationActivity>> {
  const byChat = new Map<number, InstallationActivity>();
  if (groupIds.size === 0) return byChat;

  const days = installationActivityChartDays();
  const today = days[days.length - 1];
  const from7 = days[days.length - 7];
  const from30 = new Date(Date.parse(today + 'T00:00:00.000Z') - (ACTIVITY_LONG_WINDOW_DAYS - 1) * DAY_MS)
    .toISOString().slice(0, 10);
  // json_each keeps the chat_id list to one binding and lets SQLite use the
  // (chat_id, day) index instead of scanning every chat's history.
  const chatIds = JSON.stringify([...groupIds]);
  const summary = env.DB.prepare(`
    SELECT chat_id,
           SUM(CASE WHEN day >= ? THEN message_count ELSE 0 END) AS messages7d,
           COUNT(DISTINCT CASE WHEN day >= ? AND message_count > 0 AND user_id > 0
                               THEN user_id END) AS writers7d,
           SUM(message_count) AS messages30d,
           COUNT(DISTINCT CASE WHEN message_count > 0 AND user_id > 0 THEN user_id END) AS writers30d
      FROM stats_daily_user
     WHERE chat_id IN (SELECT value FROM json_each(?)) AND day >= ? AND day <= ?
     GROUP BY chat_id
  `).bind(from7, from7, chatIds, from30, today);
  const chart = env.DB.prepare(`
    SELECT chat_id, day, SUM(message_count) AS count
      FROM stats_daily_user
     WHERE chat_id IN (SELECT value FROM json_each(?)) AND day >= ? AND day <= ?
     GROUP BY chat_id, day
  `).bind(chatIds, days[0], today);

  let summaryRows: Array<Record<string, unknown>>;
  let chartRows: Array<Record<string, unknown>>;
  try {
    const [summaryResult, chartResult] = await env.DB.batch([summary, chart]);
    if (!Array.isArray(summaryResult.results) || !Array.isArray(chartResult.results)) {
      throw new Error('Incomplete installation activity results');
    }
    summaryRows = summaryResult.results as unknown as Array<Record<string, unknown>>;
    chartRows = chartResult.results as unknown as Array<Record<string, unknown>>;
  } catch (error) {
    // The installation list stays useful when aggregate tables are unavailable.
    Logger.warn('Installation activity unavailable', {
      op: 'admin_installations_activity',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return byChat;
  }

  for (const row of summaryRows) {
    const chatId = Number(row.chat_id);
    if (!groupIds.has(chatId)) continue;
    byChat.set(chatId, {
      messages7d: count(row.messages7d),
      writers7d: count(row.writers7d),
      messages30d: count(row.messages30d),
      writers30d: count(row.writers30d),
      chart: Array.from({ length: ACTIVITY_CHART_DAYS }, () => 0),
    });
  }
  for (const row of chartRows) {
    const activity = byChat.get(Number(row.chat_id));
    const index = typeof row.day === 'string' ? days.indexOf(row.day) : -1;
    if (!activity || index < 0) continue;
    activity.chart[index] = count(row.count);
  }
  return byChat;
}

/** Lists all known chat installations; the caller must authenticate the bot owner. */
export async function listBotInstallations(env: Env): Promise<BotInstallation[]> {
  const chats = await listAdminChats(env);
  if (!chats.length) return [];
  // One indexed lookup per joined key, without three D1 round trips per group.
  const { results } = await env.DB.prepare(`
    SELECT ids.value AS chat_id, m.settings_json AS membership,
           s.settings_json AS source, g.enabled
    FROM json_each(?) ids
    LEFT JOIN app_settings m ON m.scope = ? || ids.value
    LEFT JOIN app_settings s ON s.scope = ? || ids.value
    LEFT JOIN achievement_groups g ON g.chat_id = ids.value
  `).bind(JSON.stringify(chats.map(chat => chat.chatId)), BOT_MEMBERSHIP_PREFIX, START_SOURCE_PREFIX)
    .all<{ chat_id: number; membership: string | null; source: string | null; enabled: number | null }>();
  const byId = new Map(results.map(row => [row.chat_id, row]));
  const installations = chats.map(chat => {
    const row = byId.get(chat.chatId);
    const membership = decodeInstallation(row?.membership);
    const achievementsEnabled = canBeGroup(chat) && membership?.active !== false
      ? Boolean(row?.enabled) : null;
    return { ...chat, membership, achievementsEnabled, startSource: decodeStartSource(row?.source) };
  });
  const [liveMemberships, activity] = await Promise.all([
    resolveLiveMemberships(
      env,
      installations.filter(row => row.membership === null).map(row => row.chatId),
    ),
    readInstallationActivity(env, new Set(installations.filter(canBeGroup).map(row => row.chatId))),
  ]);
  const resolved = installations.map(row => {
    const membership = row.membership ?? liveMemberships.get(row.chatId) ?? null;
    return {
      ...row,
      membership,
      // A live check can reveal a removal after the group settings were loaded.
      achievementsEnabled: row.achievementsEnabled !== null && membership?.active !== false
        ? row.achievementsEnabled : null,
    };
  });
  return resolved.map(row => ({
    ...row,
    activity: canBeGroup(row) ? activity.get(row.chatId) ?? null : null,
  }));
}

interface ChatAchievementsProblem {
  status: number;
  error: string;
}

export type ChatAchievementsResult =
  | { ok: true; enabled: boolean }
  | ({ ok: false } & ChatAchievementsProblem);

/** Verify that achievements may collect activity for this group right now. */
async function achievementsEnableProblem(
  env: Env,
  chatId: number,
  knownType?: string,
): Promise<ChatAchievementsProblem | null> {
  if (String(env.ENABLE_ACTIVITY_TRACKING) === 'false' || env.RAW_MESSAGE_STORAGE_MODE === 'unconfigured') {
    return { status: 409, error: 'Сначала включите сбор статистики в настройках бота.' };
  }
  const installation = await readInstallation(env, chatId);
  if (installation?.active === false) return { status: 409, error: 'Бот больше не подключён к этой группе.' };

  try {
    if (!knownType) {
      const live = await callTelegram<{ type: string }>(env, 'getChat', { chat_id: chatId });
      if (!isGroup(live.type)) return { status: 404, error: 'Достижения доступны только в группах.' };
    }
    // Webhook membership can lag behind a removal, so check Telegram on every enable.
    const bot = await callTelegram<{ id: number }>(env, 'getMe', {});
    if (!Number.isSafeInteger(bot.id) || bot.id <= 0) throw new Error('Bot identity unavailable');
    if (!await isTelegramUserInChat(env, chatId, bot.id)) {
      return { status: 409, error: 'Бот больше не подключён к этой группе.' };
    }
  } catch {
    return { status: 503, error: 'Telegram не подтвердил подключение бота. Попробуйте ещё раз.' };
  }
  return null;
}

/** Change a group's achievements from the dashboard; disabling is always allowed. */
export async function updateChatAchievements(
  env: Env,
  chatId: number,
  enabled: boolean,
): Promise<ChatAchievementsResult> {
  if (enabled) {
    const problem = await achievementsEnableProblem(env, chatId);
    if (problem) return { ok: false, ...problem };
  }
  const updated = await setGroupEnabled(env.DB, chatId, enabled);
  if (enabled && !updated?.enabled) {
    return { ok: false, status: 409, error: 'Бот больше не подключён к этой группе.' };
  }
  return { ok: true, enabled: Boolean(updated?.enabled) };
}

/** Activate a known group for the verified bot owner. Bot removal still fences the write. */
export async function enableInstallationAchievements(env: Env, chatId: number): Promise<Response> {
  const json = (body: { ok: true } | { error: string }, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  const chat = (await listAdminChats(env)).find(entry => entry.chatId === chatId);
  if (!chat || !canBeGroup(chat)) return json({ error: 'Этой группы нет в установках бота.' }, 404);
  const problem = await achievementsEnableProblem(env, chatId, chat.type);
  if (problem) return json({ error: problem.error }, problem.status);

  const updated = await setGroupEnabled(env.DB, chatId, true);
  return updated?.enabled ? json({ ok: true }) : json({ error: 'Бот больше не подключён к этой группе.' }, 409);
}

/** Anonymous self-hosted installations received by the hosted instance; owner-only data. */
export async function listSelfHostedInstallations(env: Env) {
  if (![true, 'true', '1'].includes(env.TELEMETRY_RECEIVER ?? false)) return null;
  // Old cron tests sent a fresh ID with no activity. Retain the raw rows so a
  // genuine ID can still appear once it reports activity or a second UTC day.
  const included = "ping_days > 1 OR active_chats_7d <> '0' OR active_groups_7d <> '0'";
  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN last_seen >= date('now', '-6 day') THEN 1 ELSE 0 END), 0) AS active7d
       FROM telemetry_installs WHERE ${included}`,
  ).first<{ total: number; active7d: number }>();
  const rows = await env.DB.prepare(
    `SELECT install_id, first_seen, last_seen, active_chats_7d, active_groups_7d, ping_days
       FROM telemetry_installs WHERE ${included}
       ORDER BY last_seen DESC, install_id LIMIT 200`,
  ).all<{
    install_id: string; first_seen: string; last_seen: string;
    active_chats_7d: string; active_groups_7d: string; ping_days: number;
  }>();
  return { total: totals?.total ?? 0, active7d: totals?.active7d ?? 0, rows: rows.results ?? [] };
}
