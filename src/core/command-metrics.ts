import type { Env } from './env';

// Only these static names may enter logs. Never record arguments, mentions or arbitrary text.
const names = new Set([
  'help', 'dashboard', 'start', 'profile', 'badges', 'achievements', 'summary', 'summary_last',
  'top', 'talkers', 'top_talkers', 'activity', 'activity_week', 'activity_month',
  'activity_users_week', 'activity_users_month', 'activity_hours', 'profanity_top',
  'profanity_words', 'profanity_rate', 'profanity_rate_chart', 'profanity_chart_week',
  'profanity_chart_month', 'my_profanity', 'criminal_stats', 'my_criminal', 'criminal_top',
  'criminal_backfill', 'criminal_reset', 'reset', 'profanity_reset', 'forget_chat',
]);

interface Metrics {
  command: string;
  ingressMs: number;
  directoryMs?: number;
  observationMs?: number;
  storageMs?: number;
  historyMs?: number;
  countersDoMs?: number;
  d1Ms?: number;
  telegramMs?: number;
  chart?: 'sent' | 'fallback' | 'failed';
}

// withRuntimeSettings creates an independent environment for each webhook.
const requests = new WeakMap<Env, Metrics>();
// Commands whose storage timing is included even when the handler is dispatched early.
const storageProfiles = new WeakSet<Env>();
// Only Telegram calls made by the command handler count toward handler timing.
const activeHandlers = new WeakSet<Env>();

export function beginCommand(env: Env, text: string, started: number) {
  const name = text.split(/[\s@]/, 1)[0].slice(1).toLowerCase();
  const metrics: Metrics = { command: names.has(name) ? name : 'unknown', ingressMs: Date.now() - started };
  requests.set(env, metrics);
  return metrics;
}

export function commandMetrics(env: Env) {
  return requests.get(env);
}

/** Include History, CountersDO and D1 timings in the final command timing event. */
export function profileCommandStorage(env: Env) {
  storageProfiles.add(env);
}

export interface CommandStorageTiming {
  historyMs?: number;
  countersDoMs?: number;
  d1Ms?: number;
}

/** Record a storage-layer duration for the current command, when profiling is enabled. */
export function recordCommandStorageTiming(env: Env, timing: CommandStorageTiming) {
  const metrics = requests.get(env);
  if (!metrics || !storageProfiles.has(env)) return;
  if (timing.historyMs !== undefined) metrics.historyMs = timing.historyMs;
  if (timing.countersDoMs !== undefined) metrics.countersDoMs = timing.countersDoMs;
  if (timing.d1Ms !== undefined) metrics.d1Ms = timing.d1Ms;
}

export function setCommandHandlerActive(env: Env, active: boolean) {
  if (active) activeHandlers.add(env);
  else activeHandlers.delete(env);
}

/**
 * Fetch a Telegram endpoint while the command handler is active, adding the
 * outbound wait to telegramMs. Background work that shares the environment is
 * not counted once the handler settles.
 */
export async function timedTelegramFetch(
  env: Env, ...args: Parameters<typeof fetch>
): Promise<Response> {
  const metrics = requests.get(env);
  if (!metrics || !activeHandlers.has(env)) return fetch(...args);
  const started = Date.now();
  try {
    return await fetch(...args);
  } finally {
    metrics.telegramMs = (metrics.telegramMs ?? 0) + Date.now() - started;
  }
}
