import type { D1Database, KVNamespace } from '@cloudflare/workers-types';
import { START_SOURCE_PREFIX } from '../../api/start-source';
import type { Env } from '../../core/env';
import { Logger } from '../../core/logger';
import type { NotificationType } from '../../core/models/notification-settings';
import { hasMediaKindTable, isMissingMediaKindTableError } from '../stats/d1-counter-reader';

/**
 * Per-chat erasure (`/forget_chat`, issue #173).
 *
 * Order matters:
 * 1. The criminal analyzer queue and the raw-message day blocks go first, so
 *    nothing queued can write new results for the old messages.
 * 2. CountersDO drops its cache and deletes every D1 row for the chat inside
 *    one blockConcurrencyWhile, so an in-flight increment can neither re-seed
 *    old totals from D1 nor write them back afterwards.
 * 3. KV keys are listed by chat prefix and deleted within a per-run budget. A
 *    chat with more keys than one run allows keeps a `chat_erasure_jobs` row,
 *    and the five-minute cron continues until nothing is left.
 *
 * Chat settings (which analyses are off, who may open the dashboard) and the
 * bot-membership record are kept on purpose: deleting them would re-enable
 * analyses a chat turned off. They hold no message content or member data.
 */

/** Every D1 table with per-chat rows. Achievements and conversation evidence included. */
export const CHAT_SCOPED_TABLES = [
  'activity',
  'stats_daily_user',
  'stats_daily_hour',
  'stats_daily_bucket_user',
  'stats_daily_media_kind',
  'dashboard_usage_daily',
  'stats_daily_profanity_word',
  'stats_daily_profanity_word_user',
  'stats_forwards',
  'stats_daily_coverage',
  'stats_daily_pipeline_progress',
  'stats_chat_user_profile',
  'criminal_violations',
  'violation_stats',
  'summaries',
  'achievement_awards',
  'achievement_enrollments',
  'achievement_groups',
  'achievement_reports',
  'achievement_titles',
  'achievement_title_ceremonies',
  'achievement_quests',
  'achievement_collection_messages',
  'conversation_dirty',
  'conversation_groups',
  'conversation_members',
  'conversation_messages',
  'wrapped_engagement',
  'wrapped_snapshots',
  'wrapped_member_snapshots',
] as const;

/** Raw history, chat metadata and notification state in HISTORY KV. */
const HISTORY_PREFIXES = ['msg', 'msg_day', 'msg_day_meta', 'msg_day_shard', 'notification_stats'];
const HISTORY_EXACT = ['admin_chat'];
/** Legacy counters that the daily backfill could otherwise copy back into D1. */
const COUNTERS_PREFIXES = [
  'stats', 'stats_v2', 'word_stats_v2', 'media_stats_v2', 'media_duration_v2', 'activity',
  'activity_hour', 'activity_time_bucket', 'profanity', 'profanity_words', 'profanity_word_users',
  'criminal', 'criminal_severity', 'last_message',
];
const SHADOW_EVAL_PREFIX = 'shadow_eval:v1';
const SHADOW_EVAL_DAYS = 8;
/** Day-block DOs cannot be listed, so each retained day is addressed by name. */
const MAX_DAY_BLOCK_DAYS = 400;
/** KV list + delete calls per run; well under Workers subrequest limits. */
export const KV_OPS_PER_RUN = 400;

export interface ChatErasureReport {
  d1Rows: number;
  kvKeys: number;
  complete: boolean;
}

/**
 * Deletes one chat's rows from every chat-scoped D1 table in a single batch.
 * Global usernames are removed only for members seen in no other chat.
 */
export async function eraseChatD1Rows(db: D1Database, chatId: number): Promise<number> {
  const hasUsageTable = async () => Boolean(await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dashboard_usage_daily'",
  ).first());
  const includeUsage = await hasUsageTable();
  const statementsFor = (includeMediaKind: boolean) => [
    db.prepare(
      `DELETE FROM stats_user_profile
       WHERE user_id IN (SELECT user_id FROM stats_chat_user_profile WHERE chat_id = ?)
         AND user_id NOT IN (SELECT user_id FROM stats_chat_user_profile WHERE chat_id <> ?)`,
    ).bind(chatId, chatId),
    ...CHAT_SCOPED_TABLES
      .filter((table) => includeMediaKind || table !== 'stats_daily_media_kind')
      .filter((table) => includeUsage || table !== 'dashboard_usage_daily')
      .map((table) => db.prepare(`DELETE FROM ${table} WHERE chat_id = ?`).bind(chatId)),
    db.prepare('DELETE FROM app_settings WHERE scope = ?').bind(START_SOURCE_PREFIX + chatId),
  ];
  let results;
  try {
    results = await db.batch(statementsFor(true));
  } catch (error) {
    if (!isMissingMediaKindTableError(error)) throw error;
    // A Worker published before migration 0037 must still erase every table
    // that exists. If the migration lands during the fallback, delete the
    // breakdown rows for this chat afterwards so nothing is left behind.
    results = await db.batch(statementsFor(false));
    if (await hasMediaKindTable(db)) {
      results = [
        ...results,
        ...(await db.batch([db.prepare('DELETE FROM stats_daily_media_kind WHERE chat_id = ?').bind(chatId)])),
      ];
    }
  }
  if (!includeUsage && await hasUsageTable()) {
    results = [...results, ...(await db.batch([db.prepare('DELETE FROM dashboard_usage_daily WHERE chat_id = ?').bind(chatId)]))];
  }
  return results.reduce((sum, result) => sum + Number(result?.meta?.changes ?? 0), 0);
}

function retentionDays(env: Env): number {
  const configured = Number(env.RAW_MESSAGE_RETENTION_DAYS ?? 7);
  const days = Number.isFinite(configured) && configured > 0 ? Math.ceil(configured) : 7;
  return Math.min(days + 1, MAX_DAY_BLOCK_DAYS);
}

function utcDays(count: number, now: number): string[] {
  return Array.from({ length: count + 1 }, (_, index) =>
    new Date(now - index * 86_400_000).toISOString().slice(0, 10));
}

async function postToDurableObject(namespace: any, name: string, path: string, body?: unknown) {
  if (!namespace || typeof namespace.idFromName !== 'function') return null;
  const response = await namespace.get(namespace.idFromName(name)).fetch(`https://do${path}`, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new ChatErasureError(`durable object ${path} failed`);
  return response;
}

export class ChatErasureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatErasureError';
  }
}

/** Raw-message DOs, the analyzer queue, then counters + D1 under the counters lock. */
async function eraseDurableState(env: Env, chatId: number, now: number): Promise<number> {
  await postToDurableObject(env.CRIMINAL_CODE_ANALYZER_DO, String(chatId), '/forget');
  await Promise.all(utcDays(retentionDays(env), now).map((day) =>
    postToDurableObject(env.DAY_BLOCK_MANAGER_DO, `dayblock:${chatId}:${day}`, '/cleanup')));
  const counters = await postToDurableObject(env.COUNTERS_DO, String(chatId), '/forget', { chatId });
  if (counters) {
    const body = await counters.json().catch(() => null) as { d1Rows?: unknown } | null;
    return typeof body?.d1Rows === 'number' ? body.d1Rows : 0;
  }
  return env.DB ? eraseChatD1Rows(env.DB, chatId) : 0;
}

class KvBudget {
  used = 0;
  get exhausted() {
    return this.used >= KV_OPS_PER_RUN;
  }
}

/** Deletes all keys under one prefix. Returns false when the budget ran out first. */
async function deletePrefix(kv: KVNamespace, prefix: string, budget: KvBudget, deleted: { count: number }) {
  for (;;) {
    if (budget.exhausted) return false;
    budget.used += 1;
    // Deleted keys drop out of the listing, so each pass restarts from the top.
    const page = await kv.list({ prefix, limit: 100 });
    for (const key of page.keys) {
      if (budget.exhausted) return false;
      budget.used += 1;
      await kv.delete(key.name);
      deleted.count += 1;
    }
    if (page.list_complete || page.keys.length === 0) return true;
  }
}

/** Notification types; scheduled notification ids are `${type}-${chatId}-${timestamp}-${hash}`. */
const NOTIFICATION_TYPES = Object.keys({
  criminal_reports: true, profanity_reports: true, activity_summary: true,
  daily_summary: true, weekly_summary: true, monthly_summary: true,
} satisfies Record<NotificationType, true>);
const NOTIFICATION_CHAT_LIST = 'notification_chat_list';
const SCHEDULED_LIST = 'scheduled_notifications_list';
const INDEX_TTL_SECONDS = 365 * 24 * 60 * 60;

/**
 * Removes matching entries from a JSON id index. Read and write errors
 * propagate so the job stays pending; an index that is not a JSON array holds
 * nothing this chat can be found by and is left alone.
 */
async function pruneIndex(kv: KVNamespace, key: string, budget: KvBudget, matches: (id: string) => boolean) {
  budget.used += 1;
  const stored = await kv.get(key);
  if (!stored) return;
  let ids: unknown;
  try {
    ids = JSON.parse(stored);
  } catch {
    return;
  }
  if (!Array.isArray(ids)) return;
  const kept = ids.filter((id) => !matches(String(id)));
  if (kept.length === ids.length) return;
  budget.used += 1;
  await kv.put(key, JSON.stringify(kept), { expirationTtl: INDEX_TTL_SECONDS });
}

/**
 * Notification settings, the chat directory entry and scheduled notifications.
 * Records are found by key prefix rather than through the repository, so an
 * unreadable record or index cannot be skipped silently, every call counts
 * against the run budget, and a run that stops part-way resumes from the cron.
 */
async function eraseNotifications(kv: KVNamespace, chatId: number, budget: KvBudget, deleted: { count: number }) {
  const idPrefixes = NOTIFICATION_TYPES.map((type) => `${type}-${chatId}-`);
  for (const idPrefix of idPrefixes) {
    if (!(await deletePrefix(kv, `scheduled_notification:${idPrefix}`, budget, deleted))) return false;
  }
  if (budget.used + 5 > KV_OPS_PER_RUN) return false;
  await pruneIndex(kv, SCHEDULED_LIST, budget, (id) => idPrefixes.some((prefix) => id.startsWith(prefix)));
  budget.used += 1;
  await kv.delete(`notification_settings:${chatId}`);
  await pruneIndex(kv, NOTIFICATION_CHAT_LIST, budget, (id) => id === String(chatId));
  return true;
}

async function eraseKv(env: Env, chatId: number, now: number): Promise<{ kvKeys: number; complete: boolean }> {
  const budget = new KvBudget();
  const deleted = { count: 0 };
  let complete = true;
  const work: Array<[KVNamespace | undefined, string]> = [
    ...HISTORY_PREFIXES.map((name) => [env.HISTORY, `${name}:${chatId}:`] as [KVNamespace, string]),
    ...utcDays(SHADOW_EVAL_DAYS, now).map((day) =>
      [env.HISTORY, `${SHADOW_EVAL_PREFIX}:${day}:${chatId}:`] as [KVNamespace, string]),
    ...COUNTERS_PREFIXES.map((name) => [env.COUNTERS, `${name}:${chatId}:`] as [KVNamespace | undefined, string]),
  ];
  if (env.HISTORY) {
    // KV delete does not say whether a key existed, so exact keys are not counted.
    for (const name of HISTORY_EXACT) {
      budget.used += 1;
      await env.HISTORY.delete(`${name}:${chatId}`);
    }
    if (!(await eraseNotifications(env.HISTORY, chatId, budget, deleted))) {
      return { kvKeys: deleted.count, complete: false };
    }
  }
  for (const [kv, prefix] of work) {
    if (!kv) continue;
    if (!(await deletePrefix(kv, prefix, budget, deleted))) {
      complete = false;
      break;
    }
  }
  return { kvKeys: deleted.count, complete };
}

async function markRequested(db: D1Database | undefined, chatId: number, generation: string, now: number) {
  const seconds = Math.floor(now / 1000);
  // A repeated request restarts the whole erasure under a new generation, so an
  // older run still in flight can no longer update or delete this row.
  await db?.prepare(
    `INSERT INTO chat_erasure_jobs(chat_id, generation, requested_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET generation = excluded.generation, durable_done = 0,
       updated_at = excluded.updated_at`,
  ).bind(chatId, generation, seconds, seconds).run();
}

async function markDurableDone(db: D1Database | undefined, chatId: number, generation: string, d1Rows: number, now: number) {
  await db?.prepare(
    `UPDATE chat_erasure_jobs SET durable_done = 1, d1_rows = d1_rows + ?, updated_at = ?
     WHERE chat_id = ? AND generation = ?`,
  ).bind(d1Rows, Math.floor(now / 1000), chatId, generation).run();
}

async function finishRun(
  db: D1Database | undefined,
  chatId: number,
  generation: string,
  kv: { kvKeys: number; complete: boolean },
  now: number,
) {
  if (!db) return;
  if (kv.complete) {
    await db.prepare('DELETE FROM chat_erasure_jobs WHERE chat_id = ? AND generation = ?')
      .bind(chatId, generation).run();
    return;
  }
  await db.prepare(
    `UPDATE chat_erasure_jobs SET kv_keys = kv_keys + ?, attempts = attempts + 1, updated_at = ?
     WHERE chat_id = ? AND generation = ?`,
  ).bind(kv.kvKeys, Math.floor(now / 1000), chatId, generation).run();
}

async function runErasure(
  env: Env,
  chatId: number,
  generation: string,
  durableDone: boolean,
  now: number,
): Promise<ChatErasureReport> {
  let d1Rows = 0;
  if (!durableDone) {
    d1Rows = await eraseDurableState(env, chatId, now);
    await markDurableDone(env.DB, chatId, generation, d1Rows, now);
  }
  const kv = await eraseKv(env, chatId, now);
  await finishRun(env.DB, chatId, generation, kv, now);
  return { d1Rows, kvKeys: kv.kvKeys, complete: kv.complete };
}

/**
 * Erases everything the bot stores about one chat. Idempotent: running it
 * again deletes whatever arrived since and reports the counts.
 */
export async function eraseChat(env: Env, chatId: number, now = Date.now()): Promise<ChatErasureReport> {
  if (!Number.isSafeInteger(chatId) || chatId === 0) throw new ChatErasureError('invalid chat id');
  const generation = crypto.randomUUID();
  // Record the request first so a failure part-way is retried by the cron.
  await markRequested(env.DB, chatId, generation, now);
  return runErasure(env, chatId, generation, false, now);
}

/**
 * Continues the oldest unfinished erasure from the five-minute cron. One job
 * per invocation keeps the run inside the Workers subrequest budget.
 */
export async function continueChatErasures(env: Env, now = Date.now()): Promise<boolean> {
  if (!env.DB) return false;
  const row = await env.DB.prepare(
    'SELECT chat_id, generation, durable_done FROM chat_erasure_jobs ORDER BY updated_at LIMIT 1',
  ).first<{ chat_id: number; generation: string; durable_done: number }>();
  if (!row) return false;
  try {
    const report = await runErasure(env, Number(row.chat_id), row.generation, Number(row.durable_done) === 1, now);
    return report.complete;
  } catch (error) {
    // A failed run still moves to the back of the queue so one bad chat cannot block others.
    await env.DB.prepare('UPDATE chat_erasure_jobs SET attempts = attempts + 1, updated_at = ? WHERE chat_id = ?')
      .bind(Math.floor(now / 1000), Number(row.chat_id)).run().catch(() => undefined);
    Logger.warn('Chat erasure continuation failed', {
      op: 'chatErasure',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return false;
  }
}
