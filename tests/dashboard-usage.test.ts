import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { createRealD1 } from './helpers/real-d1';
import { createMockEnv } from './test-utils';
import { createTelegramSessionCookie, dashboardViewerKey } from '../src/api/admin-auth';
import { handleAdminRequest } from '../src/api/admin';
import { renderAdminHtml } from '../src/api/admin-html';
import { WRAPPED_SCRIPT } from '../src/api/admin-wrapped-script';
import { renderDashboardUsageHtml } from '../src/api/dashboard-usage-html';
import { dashboardUsage7d, pruneDashboardUsage, readDashboardUsage, recordDashboardView } from '../src/api/dashboard-usage';
import { DEFAULT_CHAT_SETTINGS, resetChatSettingsCache, saveChatSettings } from '../src/core/chat-settings';
import { buildTelemetryPayload, handleTelemetryPing, parseTelemetryPayload, readSelfHostedDashboardUsage, sendTelemetryPing } from '../src/features/telemetry/telemetry';

const now = new Date('2027-01-02T12:00:00Z');
const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86400000);
let database: ReturnType<typeof createRealD1>;
let env: ReturnType<typeof createMockEnv>;
beforeEach(() => {
  database = createRealD1();
  env = createMockEnv({ DB: database.db, ADMIN_USER_ID: '42', TOKEN: '123:unit-test' });
  resetChatSettingsCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  database.sqlite.close();
});

async function cookie(id: number) {
  return createTelegramSessionCookie(env, { id, auth_date: Math.floor(Date.now() / 1000) });
}
async function request(path: string, user?: number, method = 'GET', origin = 'https://bot') {
  const headers: Record<string, string> = { Origin: origin };
  if (user !== undefined) headers.Cookie = await cookie(user);
  return handleAdminRequest(new Request('https://bot' + path, { method, headers }), env);
}
const eventPath = '/admin/api/usage/view?chatId=-100&section=media';
const mockRole = (status: string) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
  Response.json({ ok: true, result: { status } }),
);

describe('dashboard usage analytics', () => {
  it('deduplicates users across groups, roles and days; keeps section opens separate', async () => {
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    await recordDashboardView(env, 1, -200, 'media', 'admin', now);
    await recordDashboardView(env, 1, -200, 'wrapped', 'admin', at(6));
    await recordDashboardView(env, 2, -100, 'people', 'member', at(7));
    await recordDashboardView(env, 2, -100, 'overview', 'member', at(40));
    await recordDashboardView(env, 3, -300, 'media', 'member', at(29));
    await recordDashboardView(env, 4, -400, 'media', 'member', at(30));
    await recordDashboardView(env, 42, -500, 'overview', 'admin', now);
    await recordDashboardView(env, 4, 4, 'overview', 'member', now);
    const data = await readDashboardUsage(env, now);
    expect(data).toMatchObject({ firstObserved: '2026-11-23', dau: 1, wau: 1, mau: 3, groups30d: 3, returning30d: 2, views30d: 6 });
    expect(data.daily.find(r => r.day === '2027-01-02')).toEqual({ day: '2027-01-02', viewers: 1, views: 3 });
    expect(data.roles).toEqual([{ role: 'admin', viewers: 1, views: 2 }, { role: 'member', viewers: 3, views: 4 }]);
    expect(data.sections.find(r => r.section === 'overview')).toMatchObject({ viewers: 1, views: 2 });
    expect(await dashboardUsage7d(env, now)).toEqual({ viewers: 1, groups: 2 });
    const owner = await dashboardViewerKey(env, 42);
    const rows = database.rows('SELECT * FROM dashboard_usage_daily');
    expect(rows.some(r => r.viewer_key === owner)).toBe(false);
    expect(rows.every(r => typeof r.viewer_key === 'string' && r.viewer_key.length > 30)).toBe(true);
    expect(JSON.stringify(data)).not.toContain('viewer_key');
    expect(JSON.stringify(data)).not.toContain('chat_id');
  });

  it('excludes the current owner even when they become owner after recording visits', async () => {
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    env.ADMIN_USER_ID = '1';
    expect(await readDashboardUsage(env, now)).toMatchObject({ mau: 0, firstObserved: null });
    expect(await dashboardUsage7d(env, now)).toEqual({ viewers: 0, groups: 0 });
  });

  it('handles opt-out, missing owner, missing tables and in-progress erasure without disrupting dashboard', async () => {
    env.DASHBOARD_USAGE_DISABLED = 'true';
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    expect(await readDashboardUsage(env, now)).toMatchObject({ enabled: false, firstObserved: null });
    env.DASHBOARD_USAGE_DISABLED = false;
    env.ADMIN_USER_ID = undefined;
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    env.ADMIN_USER_ID = '42';
    database.sqlite.exec("INSERT INTO chat_erasure_jobs(chat_id,generation,requested_at,updated_at) VALUES (-100,'x',1,1)");
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    expect(database.rows('SELECT * FROM dashboard_usage_daily')).toEqual([]);
    database.sqlite.exec('DROP TABLE dashboard_usage_daily');
    await expect(recordDashboardView(env, 1, -200, 'overview', 'member', now)).resolves.toBeUndefined();
  });

  it('prunes expired UTC rows, including when collection is disabled', async () => {
    await recordDashboardView(env, 1, -100, 'overview', 'member', at(90));
    await recordDashboardView(env, 2, -200, 'overview', 'member', at(89));
    env.DASHBOARD_USAGE_DISABLED = true;
    await pruneDashboardUsage(env, now);
    expect(database.rows('SELECT chat_id FROM dashboard_usage_daily')).toEqual([{ chat_id: -200 }]);
  });

  it('prunes expired receiver records even after the receiver flag is disabled', async () => {
    env.TELEMETRY_RECEIVER = true;
    const insert = database.sqlite.prepare(
      'INSERT INTO telemetry_dashboard_usage(install_id, observed_day, viewers_7d, groups_7d) VALUES (?, ?, ?, ?)',
    );
    insert.run('expired', at(90).toISOString().slice(0, 10), '1', '1');
    insert.run('retained', at(89).toISOString().slice(0, 10), '1', '1');
    env.TELEMETRY_RECEIVER = false;
    env.DASHBOARD_USAGE_DISABLED = true;
    await pruneDashboardUsage(env, now);
    expect(database.rows('SELECT install_id FROM telemetry_dashboard_usage')).toEqual([{ install_id: 'retained' }]);
  });

  it('indexes the receiver date for bounded reads and retention deletes', () => {
    const read = database.rows<{ detail: string }>(
      'EXPLAIN QUERY PLAN SELECT viewers_7d, groups_7d FROM telemetry_dashboard_usage WHERE observed_day BETWEEN ? AND ?',
      ['2026-12-27', '2027-01-02'],
    );
    const prune = database.rows<{ detail: string }>(
      'EXPLAIN QUERY PLAN DELETE FROM telemetry_dashboard_usage WHERE observed_day < ?', ['2026-10-05'],
    );
    for (const plan of [read, prune]) {
      expect(plan.some(row => row.detail.includes('idx_telemetry_dashboard_usage_observed_day'))).toBe(true);
    }
  });

  it('guards the usage page and JSON API with Telegram bot owner access', async () => {
    expect((await request('/admin/usage')).status).toBe(302);
    expect((await request('/admin/api/usage')).status).toBe(401);
    expect((await request('/admin/usage', 1)).status).toBe(403);
    expect((await request('/admin/api/usage', 1)).status).toBe(403);
    expect((await request('/admin/api/usage', 42, 'POST')).status).toBe(405);
    const page = await request('/admin/usage', 42);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('id="dailyRows"');
    const api = await request('/admin/api/usage', 42);
    expect(api.status).toBe(200);
    expect(api.headers.get('Cache-Control')).toContain('no-store');
    expect(await api.json()).toMatchObject({ firstObserved: null, mau: 0, selfHosted: null });
  });

  it('validates method, origin, section, membership and group access before recording', async () => {
    expect((await request(eventPath, undefined, 'POST')).status).toBe(401);
    expect((await request(eventPath, 1)).status).toBe(405);
    expect((await request(eventPath, 1, 'POST', 'https://other')).status).toBe(403);
    expect((await request(eventPath.replace('media', 'forged'), 1, 'POST')).status).toBe(400);
    expect((await request(eventPath.replace('-100', '100'), 1, 'POST')).status).toBe(400);
    const telegram = mockRole('left');
    expect((await request(eventPath, 1, 'POST')).status).toBe(403);
    telegram.mockImplementation(async () => Response.json({ ok: true, result: { status: 'member' } }));
    await saveChatSettings(env, -100, { ...DEFAULT_CHAT_SETTINGS, dashboardAccess: 'admins' }, 'test');
    expect((await request(eventPath, 1, 'POST')).status).toBe(403);
    telegram.mockImplementation(async () => Response.json({ ok: true, result: { status: 'administrator' } }));
    expect((await request(eventPath, 1, 'POST')).status).toBe(204);
    expect((await request(eventPath, 42, 'POST')).status).toBe(204);
    expect(database.rows('SELECT section,role,hits FROM dashboard_usage_daily')).toEqual([{ section: 'media', role: 'admin', hits: 1 }]);
  });

  it('tracks only visible, ready, distinct section opens in the rendered client', () => {
    const principal = { type: 'telegram', username: 'test', telegramId: 1 };
    const html = renderAdminHtml({ principal });
    const snippet = html.split('function trackDashboardView()')[1].split('function showView')[0];
    const state = { view: 'overview', loading: false, chatId: '-100', usageReadyChat: null as string | null, lastUsageView: null };
    const document = { hidden: false };
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
    const fn = runInNewContext('function trackDashboardView()' + snippet + '\ntrackDashboardView', { state, document, fetch, URLSearchParams, Date });
    fn();
    state.usageReadyChat = '-100';
    document.hidden = true;
    fn();
    expect(fetch).not.toHaveBeenCalled();
    document.hidden = false;
    fn(); fn();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain('section=overview');
    state.view = 'media';
    fn(); fn();
    expect(fetch).toHaveBeenCalledTimes(2);
    state.loading = true; state.view = 'people'; fn();
    state.loading = false; state.chatId = '-200'; fn();
    expect(fetch).toHaveBeenCalledTimes(2);
    state.usageReadyChat = '-200'; fn();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(html).not.toContain('href="/admin/usage"');
    expect(renderAdminHtml({ principal, canAccessInstallations: true })).toContain('href="/admin/usage"');
  });

  it('records a rendered Wrapped story only when it becomes visible', () => {
    const snippet = WRAPPED_SCRIPT.split('var usageRecorded = false;')[1].split('function measureView()')[0];
    const story = { slides: [] as string[] };
    const document = { hidden: true, addEventListener: vi.fn() };
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
    const fn = runInNewContext('var usageRecorded = false;' + snippet + '\ntrackDashboardOpen', {
      story, document, fetch, URLSearchParams, chatId: '-100',
    });
    fn();
    story.slides = ['cover'];
    fn();
    expect(fetch).not.toHaveBeenCalled();
    document.hidden = false;
    fn(); fn();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain('section=wrapped');
  });

  it.each(['ru', 'en'] as const)('renders executable localized analytics UI in %s', language => {
    const html = renderDashboardUsageHtml(language);
    expect(html).toContain('<html lang="' + language + '">');
    expect(() => new Function(html.split('<script>')[1].split('</script>')[0])).not.toThrow();
    if (language === 'en') expect(html).not.toMatch(/[А-Яа-яЁё]/);
  });
});

describe('opt-in self-hosted usage telemetry', () => {
  it('adds coarse buckets only with explicit opt-in; existing ping opt-out overrides it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    await recordDashboardView(env, 1, -100, 'overview', 'member', now);
    const plain = await buildTelemetryPayload(env);
    expect(plain).not.toHaveProperty('dashboardUsage7d');
    env.DASHBOARD_USAGE_TELEMETRY_ENABLED = 'true';
    const extended = await buildTelemetryPayload(env);
    expect(extended.dashboardUsage7d).toEqual({ viewers: '1', groups: '1' });
    expect(Object.keys(extended.dashboardUsage7d!)).toEqual(['viewers', 'groups']);
    expect(parseTelemetryPayload({ ...extended, dashboardUsage7d: { viewers: 'invalid', groups: '1' } })).toBeNull();
    env.TELEMETRY_DISABLED = true;
    const transport = vi.fn();
    expect(await sendTelemetryPing(env, transport)).toBe('disabled');
    expect(transport).not.toHaveBeenCalled();
    env.DASHBOARD_USAGE_DISABLED = true;
    expect(await buildTelemetryPayload(env)).not.toHaveProperty('dashboardUsage7d');
  });

  it('stores only buckets and does not treat legacy/stale installs as zero viewers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const receiver = { ...env, TELEMETRY_RECEIVER: true };
    const ping = (n: number, usage?: { viewers: string; groups: string }) => handleTelemetryPing(new Request('https://bot/telemetry/v1/ping', {
      method: 'POST', body: JSON.stringify({ schema: 1, installId: '123e4567-e89b-42d3-a456-42661417400' + n,
        activeChats7d: '1', activeGroups7d: '1', ...(usage ? { dashboardUsage7d: usage } : {}) }),
    }), receiver);
    expect((await ping(0)).status).toBe(204);
    expect((await ping(1, { viewers: '0', groups: '0' })).status).toBe(204);
    expect((await ping(2, { viewers: '2-5', groups: '1' })).status).toBe(204);
    expect((await ping(2, { viewers: '2-5', groups: '1' })).status).toBe(204);
    expect((await ping(3, { viewers: '21-100', groups: '1' })).status).toBe(204);
    database.sqlite.exec("UPDATE telemetry_dashboard_usage SET observed_day = '2026-12-26' WHERE viewers_7d = '21-100'");
    expect(database.rows('SELECT * FROM telemetry_dashboard_usage')).toHaveLength(3);
    const result = await readSelfHostedDashboardUsage(receiver, now);
    expect(result).toMatchObject({ reporting: 2, active: 1 });
    expect(result?.buckets.find(r => r.bucket === '2-5')).toMatchObject({ installs: 1, groupInstalls: 0 });
    expect(result?.buckets.find(r => r.bucket === '1')).toMatchObject({ installs: 0, groupInstalls: 1 });
    expect(await readSelfHostedDashboardUsage(env, now)).toBeNull();
  });
});
