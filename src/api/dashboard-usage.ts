import type { Env } from '../core/env';
import { configuredOwnerId, storedOwnerId } from '../core/owner';
import { Logger } from '../core/logger';
import { dashboardViewerKey } from './admin-auth';

export const DASHBOARD_SECTIONS = [
  'overview', 'people', 'media', 'forwards', 'achievements', 'profanity', 'criminal', 'wrapped',
] as const;
export type DashboardSection = typeof DASHBOARD_SECTIONS[number];
export type DashboardRole = 'admin' | 'member';
export const DASHBOARD_USAGE_RETENTION_DAYS = 90;

export function isDashboardSection(value: string): value is DashboardSection {
  return (DASHBOARD_SECTIONS as readonly string[]).includes(value);
}

export function isDashboardUsageDisabled(env: Env): boolean {
  return [true, 'true', '1'].includes(env.DASHBOARD_USAGE_DISABLED ?? false);
}

function dayAt(now: Date, ago = 0): string {
  return new Date(now.getTime() - ago * 86_400_000).toISOString().slice(0, 10);
}

/** Best effort, after the route has verified the viewer's chat access. */
export async function recordDashboardView(
  env: Env, userId: number, chatId: number, section: DashboardSection, role: DashboardRole,
  now = new Date(),
): Promise<void> {
  if (isDashboardUsageDisabled(env) || chatId >= 0) return;
  try {
    const ownerId = configuredOwnerId(env) ?? await storedOwnerId(env);
    // Without a known owner, we cannot reliably exclude their own views.
    if (!ownerId || ownerId === String(userId)) return;
    const viewer = await dashboardViewerKey(env, userId);
    if (!viewer) return;
    const result = await env.DB.prepare(
      `INSERT INTO dashboard_usage_daily(day, viewer_key, chat_id, section, role)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM chat_erasure_jobs WHERE chat_id = ?)
       ON CONFLICT(day, viewer_key, chat_id, section, role) DO UPDATE SET hits = hits + 1`,
    ).bind(dayAt(now), viewer, chatId, section, role, chatId).run();
    if (!result.success) throw new Error('D1 write failed');
  } catch (error) {
    Logger.warn('Dashboard usage write unavailable', {
      op: 'dashboard_usage', errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

async function currentOwnerKey(env: Env): Promise<string> {
  const ownerId = configuredOwnerId(env) ?? await storedOwnerId(env);
  if (!ownerId) throw new Error('Dashboard usage owner unavailable');
  const key = await dashboardViewerKey(env, Number(ownerId));
  if (!key) throw new Error('Dashboard usage secret unavailable');
  return key;
}

/** Retain only 90 UTC days, even when tracking has been disabled. */
export async function pruneDashboardUsage(env: Env, now = new Date()): Promise<void> {
  const oldest = dayAt(now, DASHBOARD_USAGE_RETENTION_DAYS - 1);
  const local = await env.DB.prepare('DELETE FROM dashboard_usage_daily WHERE day < ?').bind(oldest).run();
  if (!local.success) throw new Error('Dashboard usage expiry failed');
  // A former receiver may still hold records; retention is independent of its current role.
  const remote = await env.DB.prepare('DELETE FROM telemetry_dashboard_usage WHERE observed_day < ?')
    .bind(oldest).run();
  if (!remote.success) throw new Error('Dashboard telemetry expiry failed');
}

export async function dashboardUsage7d(env: Env, now = new Date()) {
  const ownerKey = await currentOwnerKey(env);
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT viewer_key) AS viewers, COUNT(DISTINCT chat_id) AS groups
     FROM dashboard_usage_daily WHERE day BETWEEN ? AND ? AND viewer_key <> ?`,
  ).bind(dayAt(now, 6), dayAt(now), ownerKey).first<{ viewers: number; groups: number }>();
  return { viewers: row?.viewers ?? 0, groups: row?.groups ?? 0 };
}

/** Aggregate only: never return viewer or chat identifiers to the browser. */
export async function readDashboardUsage(env: Env, now = new Date()) {
  const ownerKey = await currentOwnerKey(env);
  const today = dayAt(now);
  const week = dayAt(now, 6);
  const month = dayAt(now, 29);
  const oldest = dayAt(now, DASHBOARD_USAGE_RETENTION_DAYS - 1);
  const [summary, returning, daily, sections, roles] = await env.DB.batch([
    env.DB.prepare(
      `SELECT MIN(day) AS firstObserved,
        COUNT(DISTINCT CASE WHEN day = ? THEN viewer_key END) AS dau,
        COUNT(DISTINCT CASE WHEN day >= ? THEN viewer_key END) AS wau,
        COUNT(DISTINCT CASE WHEN day >= ? THEN viewer_key END) AS mau,
        COUNT(DISTINCT CASE WHEN day >= ? THEN chat_id END) AS groups30d,
        COALESCE(SUM(CASE WHEN day >= ? THEN hits ELSE 0 END), 0) AS views30d
       FROM dashboard_usage_daily WHERE day BETWEEN ? AND ? AND viewer_key <> ?`,
    ).bind(today, week, month, month, month, oldest, today, ownerKey),
    env.DB.prepare(
      `SELECT COUNT(*) AS returning30d FROM (
        SELECT viewer_key FROM dashboard_usage_daily WHERE day BETWEEN ? AND ? AND viewer_key <> ?
        GROUP BY viewer_key HAVING COUNT(DISTINCT day) > 1 AND MAX(day) >= ?
       )`,
    ).bind(oldest, today, ownerKey, month),
    env.DB.prepare(
      `SELECT day, COUNT(DISTINCT viewer_key) AS viewers, SUM(hits) AS views
       FROM dashboard_usage_daily WHERE day BETWEEN ? AND ? AND viewer_key <> ? GROUP BY day ORDER BY day`,
    ).bind(month, today, ownerKey),
    env.DB.prepare(
      `SELECT section, COUNT(DISTINCT viewer_key) AS viewers, SUM(hits) AS views
       FROM dashboard_usage_daily WHERE day BETWEEN ? AND ? AND viewer_key <> ? GROUP BY section ORDER BY viewers DESC, section`,
    ).bind(month, today, ownerKey),
    env.DB.prepare(
      `SELECT role, COUNT(DISTINCT viewer_key) AS viewers, SUM(hits) AS views
       FROM dashboard_usage_daily WHERE day BETWEEN ? AND ? AND viewer_key <> ? GROUP BY role ORDER BY role`,
    ).bind(month, today, ownerKey),
  ]);
  if ([summary, returning, daily, sections, roles].some(result => !result.success)) {
    throw new Error('Dashboard usage read failed');
  }
  const totals = summary.results[0] as {
    firstObserved: string | null; dau: number; wau: number; mau: number; groups30d: number; views30d: number;
  };
  return {
    ...totals,
    returning30d: (returning.results[0] as { returning30d: number }).returning30d,
    enabled: !isDashboardUsageDisabled(env),
    today,
    daily: daily.results as { day: string; viewers: number; views: number }[],
    sections: sections.results as { section: DashboardSection; viewers: number; views: number }[],
    roles: roles.results as { role: DashboardRole; viewers: number; views: number }[],
  };
}
