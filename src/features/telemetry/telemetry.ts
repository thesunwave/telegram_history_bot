import type { Env } from '../../core/env';
import { Logger } from '../../core/logger';
import { dashboardUsage7d, isDashboardUsageDisabled } from '../../api/dashboard-usage';

// Anonymous install counting for self-hosted bots. Once a day each install
// sends a random install id and coarse usage buckets to the hosted instance.
// Never chat ids, user ids, message content, tokens or bot usernames.
// Opt out with TELEMETRY_DISABLED=true.

export const TELEMETRY_ENDPOINT = 'https://tghistory.thesunwave.space/telemetry/v1/ping';
export const TELEMETRY_PATH = '/telemetry/v1/ping';
export const TELEMETRY_SCHEMA = 1;
const TELEMETRY_SETTINGS_SCOPE = 'telemetry';
const MAX_BODY_BYTES = 1024;

export const CHAT_BUCKETS = ['0', '1', '2-5', '6-20', '21-100', '100+'] as const;
export type ChatBucket = typeof CHAT_BUCKETS[number];

export interface TelemetryPayload {
  schema: number;
  installId: string;
  activeChats7d: ChatBucket;
  activeGroups7d: ChatBucket;
  dashboardUsage7d?: { viewers: ChatBucket; groups: ChatBucket };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isTrue(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

export function isTelemetryDisabled(env: Env): boolean {
  // The receiving instance counts its own chats directly in D1.
  return isTrue(env.TELEMETRY_DISABLED) || isTrue(env.TELEMETRY_RECEIVER);
}

export function bucketChats(count: number): ChatBucket {
  if (count <= 0) return '0';
  if (count === 1) return '1';
  if (count <= 5) return '2-5';
  if (count <= 20) return '6-20';
  if (count <= 100) return '21-100';
  return '100+';
}

export async function getInstallId(env: Env): Promise<string> {
  const candidate = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO app_settings(scope, settings_json, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(scope) DO NOTHING`,
  ).bind(TELEMETRY_SETTINGS_SCOPE, JSON.stringify({ installId: candidate })).run();
  const row = await env.DB.prepare('SELECT settings_json FROM app_settings WHERE scope = ?')
    .bind(TELEMETRY_SETTINGS_SCOPE)
    .first<{ settings_json: string }>();
  const stored = row ? JSON.parse(row.settings_json)?.installId : undefined;
  if (typeof stored !== 'string' || !UUID_PATTERN.test(stored)) {
    throw new Error('telemetry install id unavailable');
  }
  return stored;
}

export async function buildTelemetryPayload(env: Env): Promise<TelemetryPayload> {
  const installId = await getInstallId(env);
  const counts = await env.DB.prepare(
    `SELECT COUNT(DISTINCT chat_id) AS chats,
            COUNT(DISTINCT CASE WHEN chat_id < 0 THEN chat_id END) AS groups
       FROM stats_daily_user
      WHERE day >= date('now', '-6 day')`,
  ).first<{ chats: number; groups: number }>();
  const payload: TelemetryPayload = {
    schema: TELEMETRY_SCHEMA,
    installId,
    activeChats7d: bucketChats(Number(counts?.chats) || 0),
    activeGroups7d: bucketChats(Number(counts?.groups) || 0),
  };
  if (isTrue(env.DASHBOARD_USAGE_TELEMETRY_ENABLED) && !isDashboardUsageDisabled(env)) {
    try {
      const usage = await dashboardUsage7d(env);
      payload.dashboardUsage7d = { viewers: bucketChats(usage.viewers), groups: bucketChats(usage.groups) };
    } catch (error) {
      // A receiver/sender can be upgraded independently. Missing optional
      // storage must not stop the original anonymous install heartbeat.
      Logger.warn('Dashboard usage ping unavailable', {
        op: 'dashboard_usage', errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
  return payload;
}

// Best effort: telemetry must never break the daily cron.
export async function sendTelemetryPing(
  env: Env,
  fetchImpl?: typeof fetch,
): Promise<'sent' | 'disabled' | 'failed'> {
  if (isTelemetryDisabled(env)) return 'disabled';
  // Test code must supply its own transport. Cron tests otherwise use real fetch.
  if (!fetchImpl && typeof process !== 'undefined' && process.env.NODE_ENV === 'test') {
    return 'disabled';
  }
  try {
    const payload = await buildTelemetryPayload(env);
    const response = await (fetchImpl ?? fetch)(TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return response.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

export function parseTelemetryPayload(raw: unknown): TelemetryPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.schema !== TELEMETRY_SCHEMA) return null;
  if (typeof value.installId !== 'string' || !UUID_PATTERN.test(value.installId)) return null;
  const isBucket = (bucket: unknown): bucket is ChatBucket =>
    typeof bucket === 'string' && (CHAT_BUCKETS as readonly string[]).includes(bucket);
  if (!isBucket(value.activeChats7d) || !isBucket(value.activeGroups7d)) return null;
  let dashboardUsage7d: TelemetryPayload['dashboardUsage7d'];
  if (value.dashboardUsage7d !== undefined) {
    const usage = value.dashboardUsage7d as Record<string, unknown> | null;
    if (!usage || !isBucket(usage.viewers) || !isBucket(usage.groups)) return null;
    dashboardUsage7d = { viewers: usage.viewers, groups: usage.groups };
  }
  return {
    schema: TELEMETRY_SCHEMA,
    installId: value.installId,
    activeChats7d: value.activeChats7d,
    activeGroups7d: value.activeGroups7d,
    ...(dashboardUsage7d ? { dashboardUsage7d } : {}),
  };
}

// Receiver on the hosted instance. Stores only the payload fields and the
// UTC day; no IP address, user agent or other request metadata.
export async function handleTelemetryPing(req: Request, env: Env): Promise<Response> {
  if (!isTrue(env.TELEMETRY_RECEIVER)) return new Response('Not found', { status: 404 });
  if (Number(req.headers.get('Content-Length')) > MAX_BODY_BYTES) {
    return new Response('Payload too large', { status: 413 });
  }
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return new Response('Payload too large', { status: 413 });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  const payload = parseTelemetryPayload(raw);
  if (!payload) return new Response('Bad request', { status: 400 });
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO telemetry_installs(install_id, first_seen, last_seen, active_chats_7d, active_groups_7d, ping_days)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(install_id) DO UPDATE SET
       ping_days = ping_days + CASE WHEN last_seen < excluded.last_seen THEN 1 ELSE 0 END,
       last_seen = excluded.last_seen,
       active_chats_7d = excluded.active_chats_7d,
       active_groups_7d = excluded.active_groups_7d`,
  ).bind(payload.installId, day, day, payload.activeChats7d, payload.activeGroups7d).run();
  if (payload.dashboardUsage7d) {
    try {
      const result = await env.DB.prepare(
        `INSERT INTO telemetry_dashboard_usage(install_id, observed_day, viewers_7d, groups_7d)
         VALUES (?, ?, ?, ?) ON CONFLICT(install_id) DO UPDATE SET
         observed_day = excluded.observed_day, viewers_7d = excluded.viewers_7d, groups_7d = excluded.groups_7d`,
      ).bind(payload.installId, day, payload.dashboardUsage7d.viewers, payload.dashboardUsage7d.groups).run();
      if (!result.success) throw new Error('D1 write failed');
    } catch (error) {
      Logger.warn('Dashboard usage ping storage unavailable', {
        op: 'dashboard_usage', errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
  return new Response(null, { status: 204 });
}

/** Recent, opted-in installation counts, not a cross-installation user count. */
export async function readSelfHostedDashboardUsage(env: Env, now = new Date()) {
  if (!isTrue(env.TELEMETRY_RECEIVER)) return null;
  const today = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 6 * 86_400_000).toISOString().slice(0, 10);
  const rows = await env.DB.prepare(
    `SELECT viewers_7d AS viewers, groups_7d AS groups, COUNT(*) AS installs
     FROM telemetry_dashboard_usage WHERE observed_day BETWEEN ? AND ?
     GROUP BY viewers_7d, groups_7d`,
  ).bind(from, today).all<{ viewers: ChatBucket; groups: ChatBucket; installs: number }>();
  const buckets = CHAT_BUCKETS.map(bucket => ({
    bucket,
    installs: rows.results.filter(row => row.viewers === bucket).reduce((sum, row) => sum + row.installs, 0),
    groupInstalls: rows.results.filter(row => row.groups === bucket).reduce((sum, row) => sum + row.installs, 0),
  }));
  return {
    reporting: buckets.reduce((sum, row) => sum + row.installs, 0),
    active: buckets.filter(row => row.bucket !== '0').reduce((sum, row) => sum + row.installs, 0),
    buckets,
  };
}
