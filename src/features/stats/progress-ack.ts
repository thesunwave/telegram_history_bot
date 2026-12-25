import type { Env } from '../../core/env';
import type { ProgressOutcome } from './pipeline-progress';

interface ProgressIdentity {
  generation?: string;
  chatId: number;
  day?: string;
  messageId?: number;
  sequence?: number;
}

export interface ProgressAck extends ProgressIdentity {
  day: string;
  sequence: number;
  category: 'profanity' | 'criminal';
  outcome: ProgressOutcome;
}

/** Whitelist fields: an analysis task also contains private message content. */
export function parseProgressAck(input: unknown): ProgressAck | undefined {
  if (!input || typeof input !== 'object') return;
  const { chatId, day, messageId, sequence, generation, category, outcome } = input as ProgressAck;
  if (!Number.isSafeInteger(chatId) || !chatId || typeof day !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isSafeInteger(sequence) || sequence < 1 ||
      (!messageId || !Number.isSafeInteger(messageId) || messageId < 1) ||
      typeof generation !== 'string' || (generation !== 'legacy' && !/^[a-f0-9-]{36}$/.test(generation)) ||
      (category !== 'criminal' && category !== 'profanity') ||
      !['zero', 'skipped', 'failed', 'completed'].includes(outcome)) return;
  return { chatId, day, messageId, sequence, generation, category, outcome };
}

/** A fresh stub can recover from a disconnected DO. Never retry a rejected payload. */
export async function deliverAck(env: Env, ack: ProgressAck, mode: 'direct' | 'replay') {
  const attempts = mode === 'direct' ? 2 : 1;
  const url = mode === 'direct' ? 'https://do/ack' : 'https://do/ack-replay';
  const body = JSON.stringify(ack);
  const metadata = { op: 'ack', category: ack.category, outcome: ack.outcome };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const id = env.COUNTERS_DO.idFromName(String(ack.chatId));
      const response = await env.COUNTERS_DO.get(id).fetch(url, {
        method: 'POST', body,
        // A slow replay shares an alarm with ordinary analysis work.
        ...(mode === 'replay' ? { signal: AbortSignal.timeout(3000) } : {}),
      });
      if (response.ok) return 'delivered';
      const { status } = response;
      const transient = status === 408 || status === 429 || status >= 500;
      if (transient && attempt < attempts) continue;
      console.warn('Ack to CountersDO returned non-OK status', { ...metadata, status });
      if (!transient) return 'rejected';
    } catch {
      if (attempt === attempts) console.warn('Ack to CountersDO could not be delivered', metadata);
    }
  }
  return 'retry';
}

async function deferFromWebhook(env: Env, ack: ProgressAck) {
  const namespace = env.CRIMINAL_CODE_ANALYZER_DO;
  const stub = namespace.get(namespace.idFromName(String(ack.chatId)));
  const response = await stub.fetch('https://do/defer-ack', {
    method: 'POST', body: JSON.stringify(ack),
  });
  if (!response.ok) throw new Error('Acknowledgement queue unavailable');
}

/** Use the durable fallback only after both immediate delivery attempts fail. */
export async function sendProgressAck(
  env: Env, { chatId, day, messageId, sequence, generation }: ProgressIdentity,
  category: ProgressAck['category'], outcome: ProgressOutcome,
  defer = (ack: ProgressAck) => deferFromWebhook(env, ack),
): Promise<void> {
  if (sequence === undefined || !day) return;
  const ack = { chatId, day, messageId, sequence, generation, category, outcome };
  if (await deliverAck(env, ack, 'direct') !== 'retry') return;
  try {
    if (!parseProgressAck(ack)) throw new Error('Missing replay identity');
    await defer(ack);
  } catch {
    // Do not turn a delivery failure into a second, conflicting analysis outcome.
    console.error('Progress acknowledgement could not be queued', { op: 'ackQueueFailed', category, outcome });
  }
}
