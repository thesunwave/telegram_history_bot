import type { DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import type { Env } from '../../core/env';
import { deliverAck, type ProgressAck } from './progress-ack';

const PREFIX = 'progress-ack:';
const BATCH_SIZE = 8;
const FIRST_DELAY = 60_000;
const MAX_DELAY = 60 * FIRST_DELAY;

interface Entry {
  ack: ProgressAck;
  created: number;
  due: number;
  retries: number;
}

// The marker survives rescheduling. Different generations may reuse a sequence.
function identityKey(ack: ProgressAck) {
  return ['pending-ack', ack.generation, ack.day, ack.category, ack.sequence].join(':');
}

// Sort by due time so a failing entry cannot starve the tail of a busy queue.
function keyFor({ due, ack }: Entry) {
  return [PREFIX + String(due).padStart(15, '0'), identityKey(ack)].join(':');
}

async function wakeBy(tx: DurableObjectTransaction, due: number) {
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > due) await tx.setAlarm(due);
}

/** Persist the outcome and wake-up together, preserving earlier analysis alarms. */
export async function deferAck(
  storage: DurableObjectStorage, ack: ProgressAck, forgotten = () => false,
) {
  const created = Date.now();
  const entry = { ack, created, due: created + FIRST_DELAY, retries: 0 };
  const marker = identityKey(ack);
  const queued = await storage.transaction(async tx => {
    // Check inside every transaction attempt, including retries after /forget.
    if (await tx.get(marker) || forgotten()) return false;
    await tx.put(marker, true);
    await tx.put(keyFor(entry), entry);
    await wakeBy(tx, entry.due);
    if (forgotten()) {
      tx.rollback();
      return false;
    }
    return true;
  });
  if (queued) console.warn('Deferred progress acknowledgement', { op: 'ackQueued', category: ack.category });
}

/** Retry only the terminal signal. A lost response is safe because CountersDO deduplicates it. */
export async function drainAcks(storage: DurableObjectStorage, env: Env, forgotten: () => boolean) {
  const entries = await storage.list<Entry>({ prefix: PREFIX, limit: BATCH_SIZE + 1 });
  if (!entries.size) return;
  const due = [...entries.values()].filter(entry => entry.due <= Date.now());
  if (due.length) {
    console.info('Progress acknowledgement queue', {
      op: 'ackQueue', dueInSample: due.length, sampleLimit: BATCH_SIZE + 1,
      oldestDueAgeMs: Date.now() - Math.min(...due.map(entry => entry.created)),
    });
  }
  let processed = 0;
  for (const [key, entry] of entries) {
    if (forgotten()) return;
    if (entry.due > Date.now() || processed === BATCH_SIZE) {
      await storage.transaction(async tx => {
        if (!forgotten()) await wakeBy(tx, Math.max(entry.due, Date.now() + 1000));
      });
      break;
    }
    const result = await deliverAck(env, entry.ack, 'replay');
    if (forgotten()) return;
    const retries = entry.retries + 1;
    const delay = Math.min(MAX_DELAY, FIRST_DELAY * 2 ** retries);
    const next = { ...entry, retries, due: Date.now() + delay };
    await storage.transaction(async tx => {
      // /forget may have removed the entry while the network request was pending.
      if (forgotten()) return;
      const removed = await tx.delete(key);
      if (!removed) return;
      if (result !== 'retry') {
        await tx.delete(identityKey(entry.ack));
        return;
      }
      await tx.put(keyFor(next), next);
      await wakeBy(tx, next.due);
    });
    processed++;
    console.info('Progress acknowledgement retry', {
      op: 'ackRetry', result, retries, ageMs: Date.now() - entry.created,
      category: entry.ack.category, delayMs: result === 'retry' ? delay : 0,
    });
  }
}
