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
  chart?: 'sent' | 'fallback' | 'failed';
}

// withRuntimeSettings creates an independent environment for each webhook.
const requests = new WeakMap<Env, Metrics>();

export function beginCommand(env: Env, text: string, started: number) {
  const name = text.split(/[\s@]/, 1)[0].slice(1).toLowerCase();
  const metrics: Metrics = { command: names.has(name) ? name : 'unknown', ingressMs: Date.now() - started };
  requests.set(env, metrics);
  return metrics;
}

export function commandMetrics(env: Env) {
  return requests.get(env);
}
