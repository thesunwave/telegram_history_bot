import { countWrappedLanding, recordWrappedEvent, wrappedSource } from './wrapped-metrics';
import type { Env } from '../core/env';
import { Logger } from '../core/logger';
import { NotificationService } from '../core/services/notification-service';
import { NotificationRepository } from '../core/repositories/notification-repository';
import type { NotificationType } from '../core/models/notification-settings';
import { NotificationValidationUtils } from '../core/models/notification-validation';
import {
  wrappedSignature,
  authenticateAdmin,
  authenticateTelegramSession,
  clearTelegramSessionCookie,
  createTelegramSessionCookie,
  revokeTelegramSessions,
  unauthorizedAdminResponse,
  verifyTelegramLogin,
  type AdminPrincipal,
} from './admin-auth';
import {
  readAdminChatTitle,
  isTelegramUserChatAdmin,
  getTelegramChatRole,
  listAdminChatsWithRoleForTelegramUser,
  type TelegramChatRole,
} from './admin-chats';
import { buildChatOverview, readInstanceModules } from './admin-groups';
import { parseChatSettingsInput, readChatSettings, saveChatSettings } from '../core/chat-settings';
import { getAdminMemberStatsFromD1 } from '../features/stats/admin-member-d1';
import { getAdminPeoplePage, parsePeoplePage } from '../features/stats/admin-people-d1';
import { getForwardStats } from '../features/stats/forward-stats';
import { getAdminChatStats, parseAdminPeriod, type AdminDateRange } from './admin-stats';
import { getAdminCriminalViolationDetails } from './admin-criminal';
import {
  getAdminAchievements,
  getAdminMemberAchievements,
  getAdminSecretPoster,
  parseAchievementNotificationPatch,
  updateAdminAchievementNotifications,
} from './admin-achievements';
import { listShadowEvaluationComparisons } from '../features/model-shadow/evaluation-store';
import {
  AdminUnavailable,
  HistoricalStatsNotReady,
  LiveProgressUnavailable,
} from '../features/stats/admin-stats-errors';
import { renderAdminHtml } from './admin-html';
import {
  enableInstallationAchievements,
  listBotInstallations,
  listSelfHostedInstallations,
  updateChatAchievements,
} from './admin-installations';
import { isDashboardSection, isDashboardUsageDisabled, readDashboardUsage, recordDashboardView } from './dashboard-usage';
import { renderDashboardUsageHtml } from './dashboard-usage-html';
import { readSelfHostedDashboardUsage } from '../features/telemetry/telemetry';
import { renderInstallationsHtml } from './admin-installations-html';
import { renderWrappedHtml } from './admin-wrapped-html';
import { defaultWrappedYear, isWrappedSeason, parseWrappedYear } from '../features/wrapped/wrapped';
import { listWrappedChats, readWrapped } from '../features/wrapped/snapshots';
import { resolveAdminLanguage } from './admin-i18n';
import { canAccessSetupLink, handleSetupRequest, isTelegramBotOwner } from './setup';

const ADMIN_PATH = '/admin';

function jsonError(message: string, status: number): Response {
  return Response.json({ ok: false, error: message }, { status });
}

function statsUnavailable(
  error: HistoricalStatsNotReady | AdminUnavailable,
  range: AdminDateRange,
): Response {
  const historical = error instanceof HistoricalStatsNotReady;
  return Response.json({
    ok: false,
    error: {
      code: historical ? 'HISTORICAL_STATS_NOT_READY' : 'ADMIN_UNAVAILABLE',
      message: historical
        ? 'Statistics for this range are not ready yet. Please try again later.'
        : 'Admin service is temporarily unavailable.',
      // User-safe requested range so the UI can name the unavailable period;
      // internal coverage reasons are never exposed.
      ...(historical ? { from: range.from, to: range.to } : {}),
    },
  }, {
    status: 503,
    headers: {
      'Cache-Control': 'no-store',
      ...(historical ? { 'Retry-After': '300' } : {}),
    },
  });
}

function liveProgressUnavailableResponse(error: LiveProgressUnavailable): Response {
  return Response.json({
    ok: false,
    error: {
      code: error.code,
      message:
        error.code === 'LIVE_ANALYSIS_FAILED'
          ? 'Live analysis for the current UTC day failed and is not available yet.'
          : 'Live progress for the current UTC day is not available yet.',
      day: error.day,
    },
  }, {
    status: 503,
    headers: {
      'Cache-Control': 'no-store',
      'Retry-After': '300',
    },
  });
}

function parseChatId(url: URL): number | null {
  const rawChatId = url.searchParams.get('chatId');
  if (!rawChatId) {
    return null;
  }

  const chatId = Number(rawChatId);
  return Number.isSafeInteger(chatId) && chatId !== 0 ? chatId : null;
}

function parseUserId(url: URL): number | null {
  const rawUserId = url.searchParams.get('userId');
  if (!rawUserId) {
    return null;
  }

  const userId = Number(rawUserId);
  return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

async function readNotificationPayload(req: Request) {
  const payload = await req.json().catch(() => null);
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  return payload as {
    enabled?: boolean;
    notifications?: Record<string, { enabled?: boolean }>;
  };
}

function isNotificationType(value: string, types: NotificationType[]): value is NotificationType {
  return types.includes(value as NotificationType);
}

async function handleNotificationGet(
  env: Env,
  chatId: number,
  principal: AdminPrincipal,
): Promise<Response> {
  const repository = new NotificationRepository(env);
  const service = new NotificationService(env, repository);
  const availableTypes = service.getAvailableNotificationTypes();
  const settings = await service.getChatSettings(String(chatId));
  let canEdit = false;
  if (principal.type === 'telegram' && Boolean(principal.telegramId)) {
    try {
      canEdit = await isTelegramUserChatAdmin(env, chatId, principal.telegramId!);
    } catch {
      canEdit = false;
    }
  }

  return Response.json({
    ok: true,
    chatId,
    canEdit,
    availableTypes,
    settings,
  });
}

async function authenticateAdminRequest(req: Request, env: Env): Promise<AdminPrincipal | null> {
  return (await authenticateTelegramSession(req, env)) || authenticateAdmin(req, env);
}

async function telegramChatAccess(
  env: Env,
  principal: AdminPrincipal,
  chatId: number,
): Promise<{ denied: Response; role: TelegramChatRole | null } | { denied: null; role: TelegramChatRole }> {
  if (principal.type !== 'telegram' || !principal.telegramId) {
    return { denied: unauthorizedAdminResponse(), role: null };
  }

  const role = await getTelegramChatRole(env, chatId, principal.telegramId);
  if (role === 'none') {
    return { denied: jsonError('chat is not available for this Telegram user', 403), role };
  }
  if ((await readChatSettings(env, chatId)).dashboardAccess === 'admins' && role !== 'admin') {
    return { denied: jsonError('this chat dashboard is open to administrators only', 403), role };
  }

  return { denied: null, role };
}

async function requireTelegramChatAccess(
  env: Env,
  principal: AdminPrincipal,
  chatId: number,
): Promise<Response | null> {
  return (await telegramChatAccess(env, principal, chatId)).denied;
}

async function requireTelegramChatAdmin(
  env: Env,
  principal: AdminPrincipal,
  chatId: number,
  deniedMessage = 'only chat administrators can edit notification settings',
): Promise<Response | null> {
  if (principal.type !== 'telegram' || !principal.telegramId) {
    return unauthorizedAdminResponse();
  }

  const allowed = await isTelegramUserChatAdmin(env, chatId, principal.telegramId);
  if (!allowed) {
    return jsonError(deniedMessage, 403);
  }

  return null;
}

function formatPrincipalName(principal: AdminPrincipal): string {
  if (principal.displayName?.trim()) {
    return principal.displayName.trim();
  }

  return principal.username;
}

async function handleNotificationPost(
  req: Request,
  env: Env,
  chatId: number,
  principal: AdminPrincipal,
): Promise<Response> {
  const payload = await readNotificationPayload(req);
  if (!payload) {
    return jsonError('Invalid JSON body', 400);
  }

  const repository = new NotificationRepository(env);
  const service = new NotificationService(env, repository);
  const availableTypes = service.getAvailableNotificationTypes();
  const updatedBy =
    principal.type === 'telegram' && principal.telegramId
      ? `admin-telegram:${principal.telegramId}`
      : `admin-basic:${principal.username}`;
  const updatedByName = formatPrincipalName(principal);
  const currentSettings =
    (await service.getChatSettings(String(chatId))) ??
    NotificationValidationUtils.createDefaultChatSettings(String(chatId), updatedBy);

  const nextSettings = {
    ...currentSettings,
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : currentSettings.enabled,
    updatedByName,
    notifications: { ...currentSettings.notifications },
  };

  for (const [type, update] of Object.entries(payload.notifications || {})) {
    if (!isNotificationType(type, availableTypes) || typeof update?.enabled !== 'boolean') {
      continue;
    }

    nextSettings.notifications[type] = {
      ...nextSettings.notifications[type],
      enabled: update.enabled,
    };
  }

  const settings = await service.updateChatSettings(
    String(chatId),
    nextSettings,
    updatedBy,
  );

  return Response.json({ ok: true, chatId, settings, availableTypes });
}

async function handleChatSettingsGet(
  env: Env,
  chatId: number,
  principal: AdminPrincipal,
): Promise<Response> {
  let canEdit = false;
  if (principal.type === 'telegram' && principal.telegramId) {
    try {
      canEdit = await isTelegramUserChatAdmin(env, chatId, principal.telegramId);
    } catch {
      canEdit = false;
    }
  }

  return Response.json({
    ok: true,
    chatId,
    canEdit,
    modules: await readInstanceModules(env),
    settings: await readChatSettings(env, chatId),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

async function handleChatSettingsPost(
  req: Request,
  env: Env,
  chatId: number,
  principal: AdminPrincipal,
): Promise<Response> {
  let input;
  try {
    input = parseChatSettingsInput(await req.json().catch(() => null));
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : 'Invalid settings', 400);
  }

  const settings = await saveChatSettings(env, chatId, input, formatPrincipalName(principal));
  return Response.json({
    ok: true,
    chatId,
    canEdit: true,
    modules: await readInstanceModules(env),
    settings,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function handleAdminRequest(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname !== ADMIN_PATH && !url.pathname.startsWith(`${ADMIN_PATH}/`)) {
    return new Response('Not found', { status: 404 });
  }

  if (url.pathname === '/admin/setup' || url.pathname.startsWith('/admin/api/setup/')) {
    return handleSetupRequest(req, env);
  }

  if (url.pathname === ADMIN_PATH || url.pathname === `${ADMIN_PATH}/`) {
    const principal = await authenticateTelegramSession(req, env);
    const chatId = parseChatId(url);
    const year = parseWrappedYear(url.searchParams.get('year'));
    const wrappedTarget = url.searchParams.get('open') === 'wrapped' && chatId && chatId < 0 && year
      ? { chatId, year, source: wrappedSource(url) } : undefined;
    if (wrappedTarget && principal?.telegramId) {
      return new Response(null, { status: 302, headers: {
        Location: `/admin/wrapped?chatId=${chatId}&year=${year}` + (wrappedTarget.source === 'direct' ? '' : '&via=' + wrappedTarget.source), 'Cache-Control': 'no-store',
      } });
    }
    let canAccessSetup = false;
    let canAccessInstallations = false;
    if (principal?.telegramId) {
      try {
        canAccessSetup = await canAccessSetupLink(env, principal.telegramId);
        canAccessInstallations = await isTelegramBotOwner(env, principal.telegramId);
      } catch {
        // A settings DB failure must not prevent opening the statistics admin.
      }
    }
    return new Response(renderAdminHtml({
      principal,
      canAccessSetup,
      canAccessInstallations,
      wrappedTarget,
      wrapped: { year: defaultWrappedYear(), season: isWrappedSeason() },
      language: resolveAdminLanguage(req),
    }), {
      headers: {
        'Content-Type': 'text/html; charset=UTF-8',
        'Cache-Control': 'no-store',
        Vary: 'Accept-Language, Cookie',
      },
    });
  }

  const usagePage = url.pathname === `${ADMIN_PATH}/usage`;
  const usageApi = url.pathname === `${ADMIN_PATH}/api/usage`;
  if (usagePage || usageApi) {
    if (req.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    const principal = await authenticateTelegramSession(req, env);
    if (!principal?.telegramId) {
      return usagePage ? new Response(null, {
        status: 302, headers: { Location: '/admin', 'Cache-Control': 'no-store' },
      }) : unauthorizedAdminResponse();
    }
    if (!await isTelegramBotOwner(env, principal.telegramId)) return jsonError('Bot owner access required', 403);
    if (usageApi) {
      try {
        return Response.json({
          ...await readDashboardUsage(env),
          selfHosted: await readSelfHostedDashboardUsage(env),
        }, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie' } });
      } catch (error) {
        Logger.warn('Dashboard usage read unavailable', {
          op: 'dashboard_usage', errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return jsonError('Dashboard usage temporarily unavailable', 503);
      }
    }
    return new Response(renderDashboardUsageHtml(resolveAdminLanguage(req)), {
      headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', Vary: 'Cookie, Accept-Language' },
    });
  }

  const installationsPage = url.pathname === `${ADMIN_PATH}/installations`;
  const installationsApi = url.pathname === `${ADMIN_PATH}/api/installations`;
  const installationEnable = url.pathname === `${ADMIN_PATH}/api/installations/achievements`;
  if (installationEnable && req.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
  }
  if (installationEnable || ((installationsPage || installationsApi) && req.method === 'GET')) {
    const principal = await authenticateTelegramSession(req, env);
    if (!principal?.telegramId) {
      if (installationsPage) {
        return new Response(null, {
          status: 302,
          headers: { Location: '/admin', 'Cache-Control': 'no-store' },
        });
      }
      return unauthorizedAdminResponse();
    }
    if (!await isTelegramBotOwner(env, principal.telegramId)) {
      return Response.json({ ok: false, error: 'Bot owner access required' }, {
        status: 403, headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (installationEnable) {
      if (req.headers.get('Origin') !== url.origin) return jsonError('Forbidden', 403);
      const chatId = parseChatId(url);
      if (chatId === null || chatId >= 0) return jsonError('a group chatId is required', 400);
      return enableInstallationAchievements(env, chatId);
    }
    if (installationsApi) {
      return Response.json({
        ok: true,
        scope: 'all',
        installations: await listBotInstallations(env),
        selfHosted: await listSelfHostedInstallations(env),
      }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return new Response(renderInstallationsHtml(), {
      headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store' },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/wrapped` && req.method === 'GET') {
    const principal = await authenticateTelegramSession(req, env);
    const chatId = parseChatId(url);
    const year = parseWrappedYear(url.searchParams.get('year'));
    const tagged = url.searchParams.get('utm_source') === 'telegram' &&
      url.searchParams.get('utm_medium') === 'bot' && url.searchParams.get('utm_campaign') === 'wrapped_' + year;
    if (tagged && chatId && chatId < 0 && year && !req.headers.get('Sec-Purpose')?.includes('prefetch')) {
      await countWrappedLanding(env, chatId, year, !principal?.telegramId);
    }
    if (!principal?.telegramId) {
      const source = tagged ? 'telegram' : wrappedSource(url);
      const location = chatId && chatId < 0 && year
        ? `/admin?open=wrapped&chatId=${chatId}&year=${year}` + (source === 'direct' ? '' : '&via=' + source) : '/admin';
      return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
    }
    return new Response(renderWrappedHtml(resolveAdminLanguage(req)), {
      headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', Vary: 'Accept-Language, Cookie' },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/login` && req.method === 'GET') {
    const payload = await verifyTelegramLogin(env, url.searchParams);
    if (!payload) {
      return new Response('Telegram login failed', { status: 403 });
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: '/admin',
        'Set-Cookie': await createTelegramSessionCookie(env, payload),
        'Cache-Control': 'no-store',
      },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/session` && req.method === 'GET') {
    const principal = await authenticateTelegramSession(req, env);
    return Response.json({ authenticated: principal !== null }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/logout`) {
    if (req.method !== 'POST') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { Allow: 'POST', 'Cache-Control': 'no-store' },
      });
    }
    const origin = req.headers.get('Origin');
    const fetchSite = req.headers.get('Sec-Fetch-Site');
    if ((origin && origin !== url.origin) ||
        (fetchSite && fetchSite !== 'same-origin') ||
        (!origin && fetchSite !== 'same-origin')) {
      return new Response('Forbidden', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    await revokeTelegramSessions(req, env);
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/admin',
        'Set-Cookie': clearTelegramSessionCookie(),
        'Cache-Control': 'no-store',
      },
    });
  }

  const principal = await authenticateAdminRequest(req, env);
  if (!principal) {
    return unauthorizedAdminResponse();
  }

  if (url.pathname === `${ADMIN_PATH}/api/usage/view`) {
    if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (req.headers.get('Origin') !== url.origin) return jsonError('Forbidden', 403);
    if (!principal.telegramId || principal.type !== 'telegram') return unauthorizedAdminResponse();
    const chatId = parseChatId(url);
    const section = url.searchParams.get('section') || '';
    if (chatId === null || chatId >= 0 || !isDashboardSection(section)) {
      return jsonError('Invalid dashboard view', 400);
    }
    if (isDashboardUsageDisabled(env)) return new Response(null, { status: 204 });
    const access = await telegramChatAccess(env, principal, chatId);
    if (access.denied) return access.denied;
    if (access.role !== 'none') await recordDashboardView(env, principal.telegramId, chatId, section, access.role);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }

  if (url.pathname === `${ADMIN_PATH}/api/chats` && req.method === 'GET') {
    if (principal.type !== 'telegram' || !principal.telegramId) {
      return unauthorizedAdminResponse();
    }

    const chats = await buildChatOverview(
      env,
      await listAdminChatsWithRoleForTelegramUser(env, principal.telegramId),
    );
    const wrappedYear = defaultWrappedYear();
    const wrapped = await listWrappedChats(env.DB, wrappedYear, chats.map(chat => chat.chatId)).catch(error => {
      // Wrapped is optional on this page: log and show the dashboard without it.
      Logger.warn('Wrapped chat list unavailable', {
        op: 'admin_wrapped', errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return [] as number[];
    });
    return Response.json({
      ok: true,
      user: {
        id: principal.telegramId,
        username: principal.username,
        displayName: principal.displayName,
      },
      chats,
      modules: await readInstanceModules(env),
      wrapped: { year: wrappedYear, chatIds: wrapped },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/api/wrapped/event`) {
    const chat = parseChatId(url);
    const year = parseWrappedYear(url.searchParams.get('year'));
    if (req.method !== 'POST' || !principal.telegramId || !chat || chat >= 0 || !year) {
      return new Response(null, { status: 400 });
    }
    return recordWrappedEvent(req, env, chat, year, principal.telegramId);
  }

  if (url.pathname === `${ADMIN_PATH}/api/wrapped`) {
    if (req.method !== 'GET') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET', 'Cache-Control': 'no-store' } });
    }
    const chatId = parseChatId(url);
    if (chatId === null || chatId >= 0) return jsonError('a group chatId is required', 400);
    const year = parseWrappedYear(url.searchParams.get('year'));
    if (year === null) return jsonError('invalid year', 400);
    const denied = await requireTelegramChatAccess(env, principal, chatId);
    if (denied) return denied;
    const [settings, modules] = await Promise.all([readChatSettings(env, chatId), readInstanceModules(env)]);
    try {
      const data = await readWrapped(env.DB, chatId, year, principal.telegramId!, {
        profanity: settings.profanityEnabled && modules.profanity,
        criminal: settings.criminalEnabled && modules.criminal,
      });
      if (!data) return jsonError('wrapped is not ready for this chat', 404);
      const expiry = Date.now() + 30 * 60_000;
      const scope = [expiry, wrappedSource(url), data.buildId].join('.');
      const signature = await wrappedSignature(env, chatId, year, principal.telegramId!, scope);
      const chatTitle = await readAdminChatTitle(env, chatId);
      return Response.json({ ...data, chatTitle }, { headers: {
        'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Wrapped': expiry + '.' + data.buildId + '.' + signature,
      } });
    } catch (error) {
      Logger.error('Wrapped query failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
      return jsonError('wrapped is temporarily unavailable', 503);
    }
  }

  const secretPoster = url.pathname === `${ADMIN_PATH}/api/achievements/secret-poster`;
  const achievementsData = url.pathname === `${ADMIN_PATH}/api/achievements`;
  const achievementsSettings = url.pathname === `${ADMIN_PATH}/api/achievements/settings`;
  const achievementsNotifications = url.pathname === `${ADMIN_PATH}/api/achievements/notifications`;
  if (achievementsData || secretPoster || achievementsSettings || achievementsNotifications) {
    const allowedMethod = achievementsSettings || achievementsNotifications ? 'POST' : 'GET';
    if (req.method !== allowedMethod) {
      return new Response('Method not allowed', {
        status: 405, headers: { Allow: allowedMethod, 'Cache-Control': 'no-store' },
      });
    }
    const chatId = parseChatId(url);
    if (chatId === null || chatId >= 0) return jsonError('a group chatId is required', 400);
    if (url.searchParams.has('userId') || url.searchParams.has('user_id')) return jsonError('user selection is unavailable', 400);
    if (achievementsSettings || achievementsNotifications) {
      const adminDenied = await requireTelegramChatAdmin(
        env,
        principal,
        chatId,
        achievementsNotifications
          ? 'only chat administrators can change achievement notifications'
          : 'only chat administrators can change achievements',
      );
      if (adminDenied) return adminDenied;
      let payload: unknown;
      try {
        payload = await req.json();
      } catch {
        return jsonError('Invalid JSON', 400);
      }
      if (achievementsNotifications) {
        const patch = parseAchievementNotificationPatch(payload);
        if (!patch) return jsonError('notification settings are invalid', 400);
        const result = await updateAdminAchievementNotifications(env, chatId, patch);
        if (!result.ok) return jsonError(result.error, result.status);
        return Response.json({ ok: true, notifications: result.notifications }, {
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      const enabled = (payload as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== 'boolean') return jsonError('enabled must be a boolean', 400);
      const result = await updateChatAchievements(env, chatId, enabled);
      if (!result.ok) return jsonError(result.error, result.status);
      return Response.json({ ok: true, enabled: result.enabled }, {
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const access = await telegramChatAccess(env, principal, chatId);
    if (access.denied) return access.denied;
    if (secretPoster) return getAdminSecretPoster(env, chatId, principal.telegramId!);
    const data = await getAdminAchievements(env, chatId, principal.telegramId!, resolveAdminLanguage(req));
    return Response.json({ ...data, canEdit: access.role === 'admin' }, {
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Accept-Language' },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/api/member-achievements`) {
    if (req.method !== 'GET') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET', 'Cache-Control': 'no-store' } });
    }
    const chatId = parseChatId(url);
    const userId = parseUserId(url);
    if (chatId === null || chatId >= 0) return jsonError('a group chatId is required', 400);
    if (userId === null || userId <= 0) return jsonError('userId is required', 400);
    const denied = await requireTelegramChatAccess(env, principal, chatId);
    if (denied) return denied;
    const data = await getAdminMemberAchievements(env, chatId, userId, principal.telegramId ?? 0,
      resolveAdminLanguage(req));
    if (data === 'unverified') return jsonError('membership could not be verified, try again later', 503);
    if (data === 'none') return jsonError('this member profile is unavailable', 404);
    return Response.json(data, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Accept-Language' } });
  }

  const forwardsRequest = url.pathname === `${ADMIN_PATH}/api/forwards`;
  const peopleRequest = url.pathname === `${ADMIN_PATH}/api/people`;
  if ((url.pathname === `${ADMIN_PATH}/api/chat` || forwardsRequest || peopleRequest) && req.method === 'GET') {
    const chatId = parseChatId(url);
    if (chatId === null) {
      return jsonError('chatId is required', 400);
    }

    let period;
    try {
      period = parseAdminPeriod(
        url.searchParams.get('period'),
        url.searchParams.get('from'),
        url.searchParams.get('to'),
      );
    } catch (error) {
      return jsonError(error instanceof Error ? error.message : 'invalid period', 400);
    }

    const denied = await requireTelegramChatAccess(env, principal, chatId);
    if (denied) {
      return denied;
    }

    try {
      if (peopleRequest) {
        const page = parsePeoplePage(url.searchParams);
        if (!page) return jsonError('invalid participant page or sort order', 400);
        return Response.json(await getAdminPeoplePage(env.DB, chatId, period, page, resolveAdminLanguage(req)), {
          headers: { 'Cache-Control': 'private, no-store' },
        });
      }
      if (forwardsRequest) {
        try {
          const rows = await getForwardStats(env.DB, chatId, period);
          return Response.json({ rows }, { headers: { 'Cache-Control': 'no-store' } });
        } catch (error) {
          // D1 may put SQLite's diagnostic in a nested cause. Log only known diagnostics.
          const message = error instanceof Error ? error.message : '';
          const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
          const detail = cause + ' ' + message;
          const diagnostic = detail.match(/\bno such table: (?:main\.)?stats_forwards\b/)?.[0]
            ?? detail.match(/\b(?:SQLITE_[A-Z_]+|D1_(?:TYPE_)?ERROR)\b/)?.[0]
            ?? 'unknown database error';
          Logger.error('Forward statistics query failed', { diagnostic });
          throw new AdminUnavailable();
        }
      }
      const includeAllUsers = url.searchParams.get('includeAllUsers') !== '0';
      return Response.json(await getAdminChatStats(env, chatId, period, includeAllUsers));
    } catch (error) {
      if (error instanceof LiveProgressUnavailable) {
        return liveProgressUnavailableResponse(error);
      }
      if (error instanceof HistoricalStatsNotReady || error instanceof AdminUnavailable) {
        return statsUnavailable(error, period);
      }
      throw error;
    }
  }

  if (url.pathname === `${ADMIN_PATH}/api/criminal-violations` && req.method === 'GET') {
    const chatId = parseChatId(url);
    const userId = parseUserId(url);
    if (chatId === null) {
      return jsonError('chatId is required', 400);
    }
    if (userId === null) {
      return jsonError('userId is required', 400);
    }

    let period;
    try {
      period = parseAdminPeriod(
        url.searchParams.get('period'),
        url.searchParams.get('from'),
        url.searchParams.get('to'),
      );
    } catch (error) {
      return jsonError(error instanceof Error ? error.message : 'invalid period', 400);
    }

    const denied = await requireTelegramChatAccess(env, principal, chatId);
    if (denied) {
      return denied;
    }

    const details = await getAdminCriminalViolationDetails(env, chatId, userId, period);
    return Response.json(details, { headers: { 'Cache-Control': 'no-store' } });
  }

  if (url.pathname === `${ADMIN_PATH}/api/member` && req.method === 'GET') {
    const chatId = parseChatId(url);
    const userId = parseUserId(url);
    if (chatId === null) {
      return jsonError('chatId is required', 400);
    }
    if (userId === null) {
      return jsonError('userId is required', 400);
    }

    let period;
    try {
      period = parseAdminPeriod(
        url.searchParams.get('period'),
        url.searchParams.get('from'),
        url.searchParams.get('to'),
      );
    } catch (error) {
      return jsonError(error instanceof Error ? error.message : 'invalid period', 400);
    }

    const denied = await requireTelegramChatAccess(env, principal, chatId);
    if (denied) {
      return denied;
    }

    try {
      return Response.json(await getAdminMemberStatsFromD1(env.DB, chatId, userId, period), {
        headers: { 'Cache-Control': 'no-store' },
      });
    } catch (error) {
      if (error instanceof AdminUnavailable) {
        return statsUnavailable(error, period);
      }
      throw error;
    }
  }

  if (url.pathname === `${ADMIN_PATH}/api/chat-settings`) {
    const chatId = parseChatId(url);
    if (chatId === null) {
      return jsonError('chatId is required', 400);
    }

    if (req.method === 'GET') {
      const denied = await requireTelegramChatAccess(env, principal, chatId);
      if (denied) {
        return denied;
      }
      return await handleChatSettingsGet(env, chatId, principal);
    }

    if (req.method === 'POST') {
      const denied = await requireTelegramChatAccess(env, principal, chatId);
      if (denied) {
        return denied;
      }
      const adminDenied = await requireTelegramChatAdmin(
        env,
        principal,
        chatId,
        'only chat administrators can change chat settings',
      );
      if (adminDenied) {
        return adminDenied;
      }
      return await handleChatSettingsPost(req, env, chatId, principal);
    }
  }

  if (url.pathname === `${ADMIN_PATH}/api/shadow-evaluations` && req.method === 'GET') {
    const chatId = parseChatId(url);
    if (chatId === null) {
      return jsonError('chatId is required', 400);
    }

    const denied = await requireTelegramChatAccess(env, principal, chatId);
    if (denied) {
      return denied;
    }

    const days = Number(url.searchParams.get('days') || 3);
    const limit = Number(url.searchParams.get('limit') || 500);
    const result = await listShadowEvaluationComparisons(env, chatId, days, limit);
    return Response.json({ ok: true, chatId, ...result }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  if (url.pathname === `${ADMIN_PATH}/api/notifications`) {
    const chatId = parseChatId(url);
    if (chatId === null) {
      return jsonError('chatId is required', 400);
    }

    if (req.method === 'GET') {
      const denied = await requireTelegramChatAccess(env, principal, chatId);
      if (denied) {
        return denied;
      }

      return await handleNotificationGet(env, chatId, principal);
    }

    if (req.method === 'POST') {
      const denied = await requireTelegramChatAccess(env, principal, chatId);
      if (denied) {
        return denied;
      }
      const adminDenied = await requireTelegramChatAdmin(env, principal, chatId);
      if (adminDenied) {
        return adminDenied;
      }

      return await handleNotificationPost(req, env, chatId, principal);
    }
  }

  return new Response('Not found', { status: 404 });
}
