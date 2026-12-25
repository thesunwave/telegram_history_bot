import type { Env } from '../../core/env';
import type { ProgressOutcome } from './pipeline-progress';

interface ProgressIdentity {
  chatId: number;
  day?: string;
  messageId?: number;
  sequence?: number;
}

/**
 * Retry a lost response or a transient non-OK status once on a fresh stub. CountersDO
 * deduplicates terminal outcomes. Never repeat the original increment or AI call, or hide
 * a rejected integrity check.
 */
export async function sendProgressAck(
  env: Env, { chatId, day, messageId, sequence }: ProgressIdentity,
  category: 'profanity' | 'criminal', outcome: ProgressOutcome,
): Promise<void> {
  if (sequence === undefined || !day) return;
  const body = JSON.stringify({ chatId, day, category, messageId, sequence, outcome });
  const metadata = { op: 'ack', category, outcome };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const id = env.COUNTERS_DO.idFromName(String(chatId));
      const response = await env.COUNTERS_DO.get(id).fetch('https://do/ack', { method: 'POST', body });
      if (response.ok) return;
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      if (attempt === 0 && retryable) continue;
      console.warn('Ack to CountersDO returned non-OK status', { ...metadata, status: response.status });
      return;
    } catch {
      if (attempt === 1) console.warn('Ack to CountersDO could not be delivered', metadata);
    }
  }
}
