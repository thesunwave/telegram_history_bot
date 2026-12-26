import type { DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import type { CriminalViolationEvidence } from '../../core/env';
import type { CriminalResultPayload } from './violation-events';

const PREFIX = 'criminal-result:';
const BATCH_SIZE = 8;
const FIRST_DELAY = 60_000;
const MAX_DELAY = 60 * FIRST_DELAY;

export type CriminalResultDelivery = 'delivered' | 'rejected' | 'retry';

/** A positive analysis result waiting for `/criminal-result` acceptance. */
export interface PendingCriminalResult {
  payload: CriminalResultPayload;
  evidence?: CriminalViolationEvidence;
  created: number;
  due: number;
  retries: number;
}

// The marker survives rescheduling. Different generations may reuse a sequence.
function identityKey(payload: CriminalResultPayload) {
  return ['pending-criminal-result', payload.generation, payload.day, payload.sequence].join(':');
}

// Sort by due time so a failing entry cannot starve the tail of a busy queue.
function keyFor({ due, payload }: PendingCriminalResult) {
  return [PREFIX + String(due).padStart(15, '0'), identityKey(payload)].join(':');
}

async function wakeBy(tx: DurableObjectTransaction, due: number) {
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > due) await tx.setAlarm(due);
}

/**
 * Persist the exact positive-result payload and its wake-up in one transaction.
 * The body includes violation quotes and any configured text preview, so it is
 * cleared by `/forget` together with the rest of the analyzer DO's storage.
 */
export async function deferCriminalResult(
  storage: DurableObjectStorage,
  payload: CriminalResultPayload,
  evidence: CriminalViolationEvidence | undefined,
  forgotten = () => false,
): Promise<boolean> {
  const created = Date.now();
  const entry: PendingCriminalResult = {
    payload, evidence, created, due: created + FIRST_DELAY, retries: 0,
  };
  const marker = identityKey(payload);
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
  if (queued) console.warn('Deferred criminal result', { op: 'resultQueued' });
  return queued;
}

/** Replay at most one batch of due positive results, in due order. */
export async function drainCriminalResults(
  storage: DurableObjectStorage,
  deliver: (entry: PendingCriminalResult) => Promise<CriminalResultDelivery>,
  forgotten = () => false,
  afterDelivered?: (entry: PendingCriminalResult) => Promise<void>,
): Promise<void> {
  const entries = await storage.list<PendingCriminalResult>({
    prefix: PREFIX, limit: BATCH_SIZE + 1,
  });
  if (!entries.size) return;
  const due = [...entries.values()].filter(entry => entry.due <= Date.now());
  if (due.length) {
    console.info('Criminal result queue', {
      op: 'resultQueue', dueInSample: due.length, sampleLimit: BATCH_SIZE + 1,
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
    let result: CriminalResultDelivery;
    try {
      result = await deliver(entry);
    } catch {
      result = 'retry';
    }
    if (forgotten()) return;
    const retries = entry.retries + 1;
    const delay = Math.min(MAX_DELAY, FIRST_DELAY * 2 ** retries);
    const next = { ...entry, retries, due: Date.now() + delay };
    let cleanupComplete = false;
    await storage.transaction(async tx => {
      // /forget may have removed the entry while the network request was pending.
      if (forgotten()) return;
      const removed = await tx.delete(key);
      if (!removed) return;
      if (result !== 'retry') {
        await tx.delete(identityKey(entry.payload));
        cleanupComplete = true;
        return;
      }
      await tx.put(keyFor(next), next);
      await wakeBy(tx, next.due);
    });
    processed++;
    console.info('Criminal result retry', {
      op: 'resultRetry', result, retries, ageMs: Date.now() - entry.created,
      delayMs: result === 'retry' ? delay : 0,
    });
    // Non-idempotent side effects (the admin report) run only after the queue
    // entry is durably gone, so a cleanup failure cannot send it twice.
    if (result === 'delivered' && cleanupComplete && !forgotten() && afterDelivered) {
      try {
        await afterDelivered(entry);
      } catch {
        console.error('Criminal result post-delivery failed', {
          op: 'resultPostDelivery', errorClass: 'Error',
        });
      }
    }
  }
}
