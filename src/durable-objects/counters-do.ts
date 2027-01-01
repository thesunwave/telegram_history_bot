import { violationEventStatements, type ViolationEvents } from '../features/criminal/violation-events';
import type { D1PreparedStatement, DurableObjectState } from '@cloudflare/workers-types';
import { Env } from '../core/env';
import { Logger } from '../core/logger';
import { normalizeProfanityWord } from '../features/profanity/local-detector';
import {
  logD1AggregateWriteError,
  writeActivityAggregates,
  writeCategoryProgressResolve,
  writeCriminalAggregates,
  writeProfanityAggregates,
} from '../features/stats/d1-aggregate-writer';
import {
  readBaseCounterTotals,
  readCriminalCounterTotals,
  readMediaKindTotals,
  readProfanityCounterTotals,
  type BaseCounterTotals,
  type CriminalCounterTotals,
  type ProfanityCounterTotals,
} from '../features/stats/d1-counter-reader';
import { isMediaKind, type MediaKind } from '../features/stats/media-kind';
import { deleteChatStats, type StatsResetScope } from '../features/stats/stats-d1-queries';
import { eraseChatD1Rows } from '../features/privacy/chat-erasure';
import {
  applyCompletion,
  applyFailure,
  armIntegrityAttempt,
  computeProgressCounts,
  confirmIntegrityAttempt,
  emptyIntegrityState,
  emptyProgressState,
  failIntegrityAttempt,
  isIntegrityClean,
  PIPELINE_PROOF_VERSION,
  PROGRESS_CATEGORIES,
  recoverAmbiguousIntegrityAttempt,
  type CountersDOPipelineSnapshot,
  type CountersDOPipelineSnapshots,
  type CountersDODayProofSnapshot,
  type DurableDayProofMarker,
  type IntegrityState,
  type ProgressCategory,
  type ProgressOutcome,
  type ProgressState,
} from '../features/stats/pipeline-progress';

function safeErrorClass(error: unknown): 'Error' | 'ThrownString' | 'UnknownError' {
  if (error instanceof Error) return 'Error';
  if (typeof error === 'string') return 'ThrownString';
  return 'UnknownError';
}

function logCounterOperationError(operation: string, error: unknown): void {
  console.error('counter operation error', {
    operation,
    errorClass: safeErrorClass(error),
    errorCode: 'COUNTER_OPERATION_FAILED',
  });
}

/**
 * Signals an aggregate-write failure upward from the sequence-bearing async
 * paths (/profanity, /criminal, /ack) so the route can surface it as a non-2xx
 * response. The D1 error was already logged at the source with a privacy-safe
 * shape; the rethrow only carries a fixed generic marker that never contains
 * D1/SQL details.
 */
class AggregateWriteFailure extends Error {
  constructor() {
    super('d1 aggregate write failed');
    this.name = 'AggregateWriteFailure';
  }
}

function getTimeBucket(hour: number): 'night' | 'morning' | 'noon' | 'evening' {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'noon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

type BaseUserTotals = Pick<
  BaseCounterTotals,
  'messageCount' | 'wordCount' | 'mediaCount' | 'voiceCount' | 'voiceDurationSeconds' | 'videoNoteCount' | 'videoNoteDurationSeconds'
>;
type BaseChatTotals = Pick<BaseCounterTotals, 'activityCount' | 'chatDayWords'>;

const ZERO_BASE_TOTALS: BaseCounterTotals = {
  messageCount: 0,
  wordCount: 0,
  mediaCount: 0,
  voiceCount: 0,
  voiceDurationSeconds: 0,
  videoNoteCount: 0,
  videoNoteDurationSeconds: 0,
  activityCount: 0,
  chatDayWords: 0,
  hourCount: 0,
  bucketCount: 0,
};

function normalizeMediaKindTotals(value: unknown): Partial<Record<MediaKind, number>> {
  if (!value || typeof value !== 'object') return {};
  const totals: Partial<Record<MediaKind, number>> = {};
  for (const [kind, count] of Object.entries(value as Record<string, unknown>)) {
    if (isMediaKind(kind) && typeof count === 'number' && Number.isInteger(count) && count >= 0) {
      totals[kind] = count;
    }
  }
  return totals;
}

const RESET_SCOPES: readonly StatsResetScope[] = ['all', 'profanity', 'criminal'];

export interface IncrementPayload {
  chatId: number;
  userId: number;
  username: string;
  day: string;
  /** Telegram message id; required for idempotent retries and sequence mapping. */
  messageId?: number;
  hour?: number;
  wordCount?: number;
  /** 1 for a counted media message (non-text content); omitted/0 for text. */
  mediaCount?: number;
  /** Breakdown kind for a counted media message; requires mediaCount = 1. */
  mediaKind?: MediaKind;
  voiceCount?: number;
  voiceDurationSeconds?: number;
  videoNoteCount?: number;
  videoNoteDurationSeconds?: number;
  ts?: number;
}

export interface ProfanityIncrementPayload {
  generation?: string;
  chatId: number;
  userId: number;
  username: string;
  day: string;
  count: number;
  words: Array<{
    word?: string;
    baseForm?: string;
    count: number;
  }>;
  /** Day-local sequence + message identity for progress acknowledgement. */
  sequence?: number;
  messageId?: number;
}

export interface CriminalIncrementPayload {
  generation?: string;
  chatId: number;
  userId: number;
  username: string;
  day: string;
  violations: Array<{
    article: string;
    severity: number;
    count: number;
  }>;
  totalSeverity: number;
  /** Day-local sequence + message identity for progress acknowledgement. */
  sequence?: number;
  messageId?: number;
}

/** Payload for the `/ack` progress-only endpoint (zero/skipped/failed branches). */
export interface ProgressAckPayload {
  generation?: string;
  chatId: number;
  day: string;
  category: ProgressCategory;
  messageId?: number;
  sequence?: number;
  outcome: ProgressOutcome;
}

interface BatchIncrementPayload {
  activity?: IncrementPayload[];
  profanity?: ProfanityIncrementPayload[];
  criminal?: CriminalIncrementPayload[];
}

export class CountersDO {
  constructor(private state: DurableObjectState, private env: Env) { }

  // ---------------------------------------------------------------------------
  // Durable storage helpers (fall back to an in-memory map when `storage` is
  // absent, e.g. lightweight test doubles that only stub blockConcurrencyWhile).
  // ---------------------------------------------------------------------------

  private memoryStorage: Map<string, unknown> | null = null;

  private storage(): { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> } {
    const durable = (this.state as unknown as {
      storage?: {
        get?: <T>(key: string) => Promise<T | undefined>;
        put?: (key: string, value: unknown) => Promise<void>;
      };
    }).storage;
    if (durable && typeof durable.get === 'function' && typeof durable.put === 'function') {
      return durable as { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> };
    }
    if (!this.memoryStorage) this.memoryStorage = new Map();
    const map = this.memoryStorage;
    return {
      get: async <T>(key: string): Promise<T | undefined> => map.get(key) as T | undefined,
      put: async (key: string, value: unknown): Promise<void> => {
        map.set(key, value);
      },
    };
  }

  /** Deletes every storage key with the given prefix (durable or in-memory). */
  private async deleteStorageByPrefix(prefix: string): Promise<void> {
    const durable = (this.state as unknown as {
      storage?: {
        list?: (options: { prefix: string }) => Promise<Map<string, unknown>>;
        delete?: (keys: string[]) => Promise<number>;
      };
    }).storage;
    if (durable && typeof durable.list === 'function' && typeof durable.delete === 'function') {
      const keys = [...(await durable.list({ prefix })).keys()];
      // Durable Object storage deletes at most 128 keys per call.
      for (let i = 0; i < keys.length; i += 128) {
        await durable.delete(keys.slice(i, i + 128));
      }
      return;
    }
    if (!this.memoryStorage) return;
    for (const key of [...this.memoryStorage.keys()]) {
      if (key.startsWith(prefix)) this.memoryStorage.delete(key);
    }
  }

  private async storageGetNumber(key: string): Promise<number> {
    const value = await this.storage().get<number>(key);
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  private async storageGetNumberArray(key: string): Promise<number[]> {
    const value = await this.storage().get<number[]>(key);
    return Array.isArray(value)
      ? value.filter((n) => typeof n === 'number' && Number.isFinite(n))
      : [];
  }

  // ---------------------------------------------------------------------------
  // Day-local monotonic sequence allocation (serialized by blockConcurrencyWhile)
  // ---------------------------------------------------------------------------

  private seqKey(day: string): string {
    return `seq:${day}`;
  }

  private msgSeqKey(day: string, messageId: number): string {
    return `msgseq:${day}:${messageId}`;
  }

  private progressStateKey(day: string, category: ProgressCategory): string {
    return `progress:${day}:${category}`;
  }

  private integrityStateKey(day: string, category: ProgressCategory): string {
    return `integrity:${day}:${category}`;
  }

  private profanityDoneKey(day: string, messageId: number): string {
    return `profDone:${day}:${messageId}`;
  }

  private criminalDoneKey(day: string, messageId: number): string {
    return `crimDone:${day}:${messageId}`;
  }

  // Running totals. DO storage holds the current totals for every row this
  // chat's DO has written; D1 mirrors them through absolute upserts. A failed
  // D1 batch therefore loses nothing: the next successful write for the same
  // row carries the full total. A key that is missing is seeded from D1.
  private totUserKey(day: string, userId: number): string {
    return `tot:u:${day}:${userId}`;
  }

  private totChatKey(day: string): string {
    return `tot:a:${day}`;
  }

  private totHourKey(day: string, hour: number): string {
    return `tot:h:${day}:${hour}`;
  }

  private totBucketKey(day: string, bucket: string, userId: number): string {
    return `tot:b:${day}:${bucket}:${userId}`;
  }

  private totMediaKindsKey(day: string, userId: number): string {
    return `tot:mk:${day}:${userId}`;
  }

  private totProfanityUserKey(day: string, userId: number): string {
    return `tot:p:${day}:${userId}`;
  }

  private totProfanityWordKey(day: string, word: string): string {
    return `tot:pw:${day}:${word}`;
  }

  private totProfanityWordUserKey(day: string, word: string, userId: number): string {
    return `tot:pwu:${day}:${word}:${userId}`;
  }

  private totCriminalKey(day: string, userId: number): string {
    return `tot:c:${day}:${userId}`;
  }

  private async loadProgressState(day: string, category: ProgressCategory): Promise<ProgressState> {
    const raw = await this.storage().get<ProgressState>(this.progressStateKey(day, category));
    if (raw && typeof raw === 'object' && typeof raw.completedPrefix === 'number') {
      return {
        completedPrefix: raw.completedPrefix,
        gaps: Array.isArray(raw.gaps) ? raw.gaps : [],
        failed: Array.isArray(raw.failed) ? raw.failed : [],
      };
    }
    return emptyProgressState();
  }

  private async saveProgressState(day: string, category: ProgressCategory, state: ProgressState): Promise<void> {
    await this.storage().put(this.progressStateKey(day, category), state);
  }

  private isSequenceAlreadyResolved(state: ProgressState, sequence: number): boolean {
    if (sequence <= state.completedPrefix) return true;
    if (state.gaps.includes(sequence)) return true;
    if (state.failed.includes(sequence)) return true;
    return false;
  }

  // ---------------------------------------------------------------------------
  // D1 write integrity state (sticky per chat/day/category poison)
  // ---------------------------------------------------------------------------

  private async loadIntegrityState(day: string, category: ProgressCategory): Promise<IntegrityState> {
    const raw = await this.storage().get<Partial<IntegrityState>>(this.integrityStateKey(day, category));
    if (!raw || typeof raw !== 'object') return emptyIntegrityState();
    const active = typeof raw.activeAttemptSeq === 'number' && Number.isFinite(raw.activeAttemptSeq)
      ? raw.activeAttemptSeq
      : null;
    const poisoned = raw.poisoned === true;
    const firstPoisonedSeq =
      typeof raw.firstPoisonedSeq === 'number' && Number.isFinite(raw.firstPoisonedSeq)
        ? raw.firstPoisonedSeq
        : null;
    const reason =
      raw.reason === 'd1_write_failed' || raw.reason === 'ambiguous_attempt' ? raw.reason : null;
    return { activeAttemptSeq: active, poisoned, firstPoisonedSeq, reason };
  }

  private async saveIntegrityState(day: string, category: ProgressCategory, state: IntegrityState): Promise<void> {
    await this.storage().put(this.integrityStateKey(day, category), state);
  }

  // ---------------------------------------------------------------------------
  // Day proof marker (versioned, explicit provenance)
  // ---------------------------------------------------------------------------

  private dayProofKey(day: string): string {
    return `dayproof:${day}`;
  }

  /** Legacy writes can leave just a counter or deduplication key without a day proof or sequence. */
  private async isUnobservedDay(day: string): Promise<boolean> {
    const keys = [this.dayProofKey(day), this.seqKey(day), this.totChatKey(day),
      ...PROGRESS_CATEGORIES.map(category => this.integrityStateKey(day, category)),
      ...PROGRESS_CATEGORIES.map(category => this.progressStateKey(day, category)),
    ];
    const exact = await Promise.all(keys.map(key => this.storage().get(key)));
    if (exact.some(value => value !== undefined)) return false;
    const prefixes = ['msgseq', 'tot:u', 'tot:h', 'tot:b', 'tot:mk', 'tot:p', 'tot:pw', 'tot:pwu', 'tot:c',
      'profDone', 'crimDone'].map(namespace => `${namespace}:${day}:`);
    if (this.memoryStorage) {
      for (const key of this.memoryStorage.keys()) {
        if (prefixes.some(prefix => key.startsWith(prefix))) return false;
      }
      return true;
    }
    const matches = await Promise.all(prefixes.map(prefix => this.state.storage.list({ prefix, limit: 1 })));
    return matches.every(match => match.size === 0);
  }

  /**
   * Reads the durable proof marker for a day. A stored marker is only proven
   * when it carries the current fixed version and `initialized: true`; a
   * missing, malformed, or wrong-version marker never qualifies exactness.
   */
  private async loadDayProofMarker(day: string): Promise<DurableDayProofMarker | null> {
    const raw = await this.storage().get<Partial<DurableDayProofMarker>>(this.dayProofKey(day));
    if (!raw || typeof raw !== 'object' || typeof raw.version !== 'number') return null;
    return {
      version: raw.version,
      initialized: raw.initialized === true,
    };
  }

  /**
   * Persists the day proof marker for a newly allocated base sequence BEFORE
   * any D1 integrity arm or batch work. Never erases or downgrades an existing
   * marker; a day without a marker stays unproven.
   */
  private async ensureDayProofMarker(day: string): Promise<void> {
    const existing = await this.loadDayProofMarker(day);
    if (existing && existing.version === PIPELINE_PROOF_VERSION && existing.initialized) {
      return;
    }
    await this.storage().put(this.dayProofKey(day), {
      version: PIPELINE_PROOF_VERSION,
      initialized: true,
    } satisfies DurableDayProofMarker);
  }

  /**
   * Recovers any stale active attempt (a prior request that armed but never
   * confirmed) as sticky ambiguous poison and persists the recovery before new
   * work, so a clean state can never silently follow an unknown outcome.
   */
  private async recoverAndPersistIntegrityState(day: string, category: ProgressCategory): Promise<IntegrityState> {
    const state = await this.loadIntegrityState(day, category);
    const recovered = recoverAmbiguousIntegrityAttempt(state);
    if (recovered !== state) {
      await this.saveIntegrityState(day, category, recovered);
    }
    return recovered;
  }

  /**
   * Arms the base D1 batch integrity attempt for all three category streams at
   * the allocated sequence and persists every armed state before the D1 call.
   * A single base batch mutates D1 progress for all categories, so it is one
   * all-category attempt: any later failure poisons every stream.
   */
  private async armBaseIntegrityAttempt(day: string, sequence: number): Promise<void> {
    for (const category of PROGRESS_CATEGORIES) {
      const state = await this.recoverAndPersistIntegrityState(day, category);
      await this.saveIntegrityState(day, category, armIntegrityAttempt(state, sequence));
    }
  }

  /** Confirms the resolved base batch for every category and persists cleared markers. */
  private async confirmBaseIntegrityAttempt(day: string, sequence: number): Promise<void> {
    for (const category of PROGRESS_CATEGORIES) {
      await this.confirmCategoryIntegrityAttempt(day, category, sequence);
    }
  }

  /** Marks the failed base batch for every category and persists the sticky poison. */
  private async failBaseIntegrityAttempt(day: string, sequence: number): Promise<void> {
    for (const category of PROGRESS_CATEGORIES) {
      await this.failCategoryIntegrityAttempt(day, category, sequence);
    }
  }

  /**
   * Arms one category's D1 attempt at `sequence` and persists it before the D1
   * call. Never arms for sequence-less legacy category calls.
   */
  private async armCategoryIntegrityAttempt(
    day: string,
    category: ProgressCategory,
    sequence: number,
  ): Promise<void> {
    const state = await this.recoverAndPersistIntegrityState(day, category);
    await this.saveIntegrityState(day, category, armIntegrityAttempt(state, sequence));
  }

  /** Confirms one category's matching armed attempt and persists the cleared marker. */
  private async confirmCategoryIntegrityAttempt(
    day: string,
    category: ProgressCategory,
    sequence: number,
  ): Promise<void> {
    const state = await this.loadIntegrityState(day, category);
    await this.saveIntegrityState(day, category, confirmIntegrityAttempt(state, sequence));
  }

  /** Marks one category's matching armed attempt failed and persists the sticky poison. */
  private async failCategoryIntegrityAttempt(
    day: string,
    category: ProgressCategory,
    sequence: number,
  ): Promise<void> {
    const state = await this.loadIntegrityState(day, category);
    await this.saveIntegrityState(day, category, failIntegrityAttempt(state, sequence));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST')
      return new Response('Method not allowed', { status: 405 });

    const url = new URL(request.url);
    const endpoint = url.pathname;

    if (endpoint === '/inc') {
      let payload: IncrementPayload;
      try {
        payload = (await request.json()) as IncrementPayload;
        this.validate(payload);
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const result = await this.state.blockConcurrencyWhile(async () => {
          // /forget clears this token with the sequence mappings. Reaccepting the same
          // Telegram message can then reuse its sequence but never its generation.
          let generation = await this.storage().get<string>('ackGeneration');
          if (!generation) {
            generation = crypto.randomUUID();
            await this.storage().put('ackGeneration', generation);
          }
          return { ...await this.incrementCounters(payload), generation };
        });
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (err: unknown) {
        logCounterOperationError('increment', err);
        return new Response('error', { status: 500 });
      }
    } else if (endpoint === '/profanity') {
      let payload: ProfanityIncrementPayload;
      try {
        payload = (await request.json()) as ProfanityIncrementPayload;
        this.validateProfanity(payload);
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const accepted = await this.state.blockConcurrencyWhile(async () => {
          if (payload.generation !== undefined && !await this.matchesAcceptance(payload)) return false;
          await this.incrementProfanityCounters(payload);
          return true;
        });
        if (!accepted) return new Response('Stale result', { status: 409 });
      } catch (err: unknown) {
        logCounterOperationError('profanity', err);
        return new Response('error', { status: 500 });
      }
      return new Response('ok');
    } else if (endpoint === '/criminal-result') {
      return this.acceptCriminalResult(request);
    } else if (endpoint === '/criminal') {
      let payload: CriminalIncrementPayload;
      try {
        payload = (await request.json()) as CriminalIncrementPayload;
        this.validateCriminal(payload);
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const accepted = await this.state.blockConcurrencyWhile(async () => {
          if (payload.generation !== undefined && !await this.matchesAcceptance(payload)) return false;
          await this.incrementCriminalCounters(payload);
          return true;
        });
        if (!accepted) return new Response('Stale result', { status: 409 });
      } catch (err: unknown) {
        logCounterOperationError('criminal', err);
        return new Response('error', { status: 500 });
      }
      return new Response('ok');
    } else if (endpoint === '/ack' || endpoint === '/ack-replay') {
      let payload: ProgressAckPayload;
      try {
        payload = (await request.json()) as ProgressAckPayload;
        this.validateAck(payload);
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const accepted = await this.state.blockConcurrencyWhile(async () => {
          if ((endpoint === '/ack-replay' || payload.generation !== undefined) &&
              !await this.matchesAcceptance(payload)) return false;
          await this.ackProgress(payload);
          return true;
        });
        if (!accepted) return new Response('Stale acknowledgement', { status: 409 });
      } catch (err: unknown) {
        logCounterOperationError('ack', err);
        return new Response('error', { status: 500 });
      }
      return new Response('ok');
    } else if (endpoint === '/pipeline-snapshot') {
      let day: string;
      try {
        day = String((await request.json() as { day?: unknown }).day ?? '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          return new Response('Bad request', { status: 400 });
        }
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const snapshot = await this.state.blockConcurrencyWhile(() => this.pipelineSnapshot(day));
        return new Response(JSON.stringify(snapshot), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (err: unknown) {
        logCounterOperationError('pipeline-snapshot', err);
        return new Response('error', { status: 500 });
      }
    } else if (endpoint === '/pipeline-snapshots') {
      let days: string[];
      let verifyEmpty = false;
      try {
        const input = await request.json() as { days?: unknown; verifyEmpty?: boolean };
        days = this.parsePipelineSnapshotDays(input.days);
        verifyEmpty = input.verifyEmpty === true;
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const snapshots = await this.state.blockConcurrencyWhile(async () => {
          const proof = await this.pipelineSnapshots(days);
          if (!verifyEmpty) return proof;
          const emptyDays: string[] = [];
          for (const row of proof.days) {
            if (row.initialized || row.accepted !== 0) continue;
            if (await this.isUnobservedDay(row.day)) emptyDays.push(row.day);
          }
          return { ...proof, emptyDays };
        });
        return new Response(JSON.stringify(snapshots), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (err: unknown) {
        logCounterOperationError('pipeline-snapshots', err);
        return new Response('error', { status: 500 });
      }
    } else if (endpoint === '/reset') {
      let chatId: number;
      let scope: StatsResetScope;
      try {
        const body = (await request.json()) as { chatId?: unknown; scope?: unknown };
        if (typeof body.chatId !== 'number' || !RESET_SCOPES.includes(body.scope as StatsResetScope))
          throw new Error('invalid reset payload');
        chatId = body.chatId;
        scope = body.scope as StatsResetScope;
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        await this.state.blockConcurrencyWhile(() => this.resetTotals(chatId, scope));
        return new Response('ok');
      } catch (err: unknown) {
        logCounterOperationError('reset', err);
        return new Response('error', { status: 500 });
      }
    } else if (endpoint === '/forget') {
      let chatId: number;
      try {
        const body = (await request.json()) as { chatId?: unknown };
        if (typeof body.chatId !== 'number' || !Number.isSafeInteger(body.chatId))
          throw new Error('invalid forget payload');
        chatId = body.chatId;
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      try {
        const d1Rows = await this.state.blockConcurrencyWhile(() => this.forgetChat(chatId));
        return Response.json({ d1Rows });
      } catch (err: unknown) {
        logCounterOperationError('forget', err);
        return new Response('error', { status: 500 });
      }
    } else if (endpoint === '/batch') {
      return await this.processBatchRequest(request);
    }

    return new Response('Not found', { status: 404 });
  }

  private validate(p: IncrementPayload) {
    if (p.chatId == null || p.userId == null || !p.day)
      throw new Error('invalid payload');
    if (p.wordCount !== undefined && (!Number.isInteger(p.wordCount) || p.wordCount < 0))
      throw new Error('invalid word count');
    if (p.ts !== undefined && (!Number.isInteger(p.ts) || p.ts < 0))
      throw new Error('invalid timestamp');
    for (const value of [p.mediaCount, p.voiceCount, p.voiceDurationSeconds, p.videoNoteCount, p.videoNoteDurationSeconds]) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0))
        throw new Error('invalid media metric');
    }
    if (p.mediaKind !== undefined && (!isMediaKind(p.mediaKind) || p.mediaCount !== 1))
      throw new Error('invalid media kind');
  }

  /** Called under the same lock as the mutation, including after chat erasure. */
  private async matchesAcceptance(
    { day, messageId, sequence, generation }: Pick<ProgressAckPayload, 'day' | 'messageId' | 'sequence' | 'generation'>,
  ): Promise<boolean> {
    if (!messageId || !sequence || !generation) return false;
    if (await this.storageGetNumber(this.msgSeqKey(day, messageId)) !== sequence) return false;
    if (generation === 'legacy') {
      // Unmodified pre-upgrade days have no boundary. After /forget the very
      // first acceptance writes a boundary of 1 before recreating any mapping.
      const first = await this.storage().get<number>(`generationStart:${day}`);
      return first === undefined || sequence < first;
    }
    return generation === await this.storage().get<string>('ackGeneration');
  }

  private async acceptCriminalResult(request: Request): Promise<Response> {
    const result = await request.json<ViolationEvents & {
      generation: string; sequence: number; username?: string;
    }>().catch(() => null);
    if (!result?.chatId || !result.messageId || !result.generation ||
        !result.day || !Number.isInteger(result.ts) ||
        !Array.isArray(result.violations) || !result.violations.length) {
      return new Response('Bad request', { status: 400 });
    }
    const { chatId, messageId, userId, violations } = result;
    const finishCommitted = async () => {
      // The result's D1 batch already committed rows, aggregates and progress.
      // Only a transient DO-storage failure can leave the marker behind; sync
      // the cached totals from the authoritative aggregate instead of adding
      // the same violation count to them a second time.
      if (userId) {
        const totals = await readCriminalCounterTotals(this.env.DB, {
          chatId, day: result.day, userId,
        });
        await this.storage().put(this.totCriminalKey(result.day, userId), totals);
      }
      await this.storage().put(this.criminalDoneKey(result.day, messageId), 1);
    };
    try {
      return await this.state.blockConcurrencyWhile(async () => {
        if (!await this.matchesAcceptance(result)) return new Response('Stale result', { status: 409 });
        const done = this.criminalDoneKey(result.day, messageId);
        if (await this.storage().get(done) !== undefined) return new Response('ok');
        if (await this.hasViolationRows(chatId, messageId)) {
          await finishCommitted();
          return new Response('ok');
        }
        const statements = violationEventStatements(this.env.DB, result);
        try {
          if (userId) {
            await this.incrementCriminalCounters({
              chatId, userId, day: result.day, messageId, sequence: result.sequence,
              username: result.username || 'unknown',
              totalSeverity: violations.reduce((sum, item) => sum + item.severity, 0),
              violations: violations.map(({ article, severity }) => ({ article, severity, count: 1 })),
            }, { violationStatements: statements, strict: true });
          } else {
            // Anonymous violations still need durable rows, but no user aggregate.
            await this.env.DB.batch(statements);
            await this.storage().put(done, 1);
          }
        } catch (error) {
          let committed = false;
          try {
            committed = await this.hasViolationRows(chatId, messageId);
          } catch {
            // A D1 outage also makes the batch failure unrecoverable now. The
            // strict increment left its totals marked pending, so a retry
            // reseeds from D1 instead of counting the result twice.
          }
          if (committed) {
            await finishCommitted();
            return new Response('ok');
          }
          throw error;
        }
        return new Response('ok');
      });
    } catch (error) {
      logCounterOperationError('criminal', error);
      return new Response('error', { status: 500 });
    }
  }

  /** True when a previous attempt committed this message's violation rows. */
  private async hasViolationRows(chatId: number, messageId: number): Promise<boolean> {
    const { results } = await this.env.DB.prepare(
      `SELECT 1 AS present FROM criminal_violations
       WHERE chat_id = ? AND message_id = ? LIMIT 1`
    ).bind(chatId, messageId).all();
    return Array.isArray(results) && results.length > 0;
  }

  private validateProfanity(p: ProfanityIncrementPayload) {
    if (p.chatId == null || p.userId == null || !p.day || p.count == null || !Array.isArray(p.words))
      throw new Error('invalid profanity payload');
    if (!Number.isInteger(p.count) || p.count <= 0)
      throw new Error('invalid profanity count');

    let wordCountTotal = 0;
    for (const word of p.words) {
      const normalizedWord = this.normalizeProfanityCounterWord(word);
      if (!normalizedWord)
        throw new Error('invalid profanity word');
      if (!Number.isInteger(word.count) || word.count <= 0)
        throw new Error('invalid profanity word count');
      wordCountTotal += word.count;
    }
    if (wordCountTotal !== p.count)
      throw new Error('profanity count mismatch');
  }

  private validateCriminal(p: CriminalIncrementPayload) {
    if (p.chatId == null || p.userId == null || !p.day || !Array.isArray(p.violations) || p.totalSeverity == null)
      throw new Error('invalid criminal payload');
  }

  private validateAck(p: ProgressAckPayload) {
    if (p.chatId == null || !p.day || p.category == null || p.outcome == null)
      throw new Error('invalid ack payload');
    if (!['base', 'profanity', 'criminal'].includes(p.category))
      throw new Error('invalid ack category');
    if (!['completed', 'zero', 'skipped', 'failed'].includes(p.outcome))
      throw new Error('invalid ack outcome');
  }

  /**
   * Validates and normalizes the `/pipeline-snapshots` request body: a
   * nonempty array of at most 30 strict YYYY-MM-DD strings, deduplicated while
   * preserving request order. Throws on any invalid shape so the caller returns
   * 400.
   */
  private parsePipelineSnapshotDays(rawDays: unknown): string[] {
    if (!Array.isArray(rawDays) || rawDays.length === 0) {
      throw new Error('invalid days');
    }
    if (rawDays.length > 30) {
      throw new Error('too many days');
    }
    const seen = new Set<string>();
    const days: string[] = [];
    for (const raw of rawDays) {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        throw new Error('invalid day');
      }
      if (!seen.has(raw)) {
        seen.add(raw);
        days.push(raw);
      }
    }
    return days;
  }

  private async incrementCounters({
    chatId,
    userId,
    username,
    day,
    messageId,
    hour,
    wordCount = 0,
    mediaCount = 0,
    mediaKind,
    voiceCount = 0,
    voiceDurationSeconds = 0,
    videoNoteCount = 0,
    videoNoteDurationSeconds = 0,
    ts,
  }: IncrementPayload): Promise<{
    userDayCount: number;
    chatDayActivity: number;
    userDayWordCount: number;
    chatDayWords: number;
    day: string;
    sequence: number;
    d1Ms: number;
    profileWritten: boolean;
  }> {
    // Day-local monotonic sequence + idempotent retry mapping. A retried
    // (chat, day, messageId) returns its previously allocated sequence and
    // never re-applies KV/D1 mutations (no double accepted count).
    const hasMessageId = Number.isInteger(messageId) && (messageId as number) > 0;
    const d1Timing = { ms: 0 };
    let profileWritten = false;
    let sequence: number;
    if (hasMessageId) {
      const existing = await this.storage().get<number>(this.msgSeqKey(day, messageId as number));
      if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
        // Duplicate: read-only reconstruction of the current counters, no writes.
        const current = await this.readBaseTotals({ chatId, userId, day, d1Timing });
        return {
          userDayCount: current.messageCount,
          chatDayActivity: current.activityCount,
          userDayWordCount: current.wordCount,
          chatDayWords: current.chatDayWords,
          day,
          sequence: existing,
          d1Ms: d1Timing.ms,
          profileWritten,
        };
      }
    }

    // Read the current totals before anything becomes durable: if the D1 seed
    // read fails, the request fails without a message->sequence mapping, so a
    // retry is processed as new instead of as a duplicate.
    const validHour =
      hour !== undefined && Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : undefined;
    const current = await this.readBaseTotals({
      chatId,
      userId,
      day,
      hour: validHour,
      bucket: validHour !== undefined ? getTimeBucket(validHour) : undefined,
      d1Timing,
    });
    let mediaKindTotals: Partial<Record<MediaKind, number>> | undefined;
    if (mediaKind) {
      const kindStarted = Date.now();
      mediaKindTotals = { ...(await this.loadMediaKindTotals(chatId, userId, day)) };
      mediaKindTotals[mediaKind] = (mediaKindTotals[mediaKind] ?? 0) + 1;
      d1Timing.ms += Date.now() - kindStarted;
    }

    const currentSeq = await this.storageGetNumber(this.seqKey(day));
    sequence = currentSeq + 1;
    const boundary = `generationStart:${day}`;
    if (await this.storage().get<number>(boundary) === undefined) {
      await this.storage().put(boundary, sequence);
    }
    // Integrity fence: arm and persist the all-category base D1 attempt BEFORE
    // any acceptance becomes durable (sequence, message->sequence map, proof
    // marker, running totals, D1 work). A crash after arm but before acceptance
    // leaves an active attempt that the next invocation recovers as sticky
    // ambiguous poison, so a later sequence can never make a missing aggregate
    // look exact.
    if (this.env.DB) {
      await this.armBaseIntegrityAttempt(day, sequence);
    }
    await this.storage().put(this.seqKey(day), sequence);
    // Day proof marker: persisted with the newly allocated base sequence
    // (after the integrity arm, before any D1 batch work), so even a D1 failure
    // leaves durable provenance that this day is live-owned by base acceptance.
    await this.ensureDayProofMarker(day);
    if (hasMessageId) {
      await this.storage().put(this.msgSeqKey(day, messageId as number), sequence);
    }


    const count = current.messageCount + 1;
    const userDayWordCount = current.wordCount + wordCount;
    const userDayMediaCount = current.mediaCount + mediaCount;
    const actCnt = current.activityCount + 1;
    const chatDayWords = current.chatDayWords + wordCount;
    const voiceTotals = this.nextMediaTotals(
      current.voiceCount,
      current.voiceDurationSeconds,
      voiceCount,
      voiceDurationSeconds,
    );
    const videoNoteTotals = this.nextMediaTotals(
      current.videoNoteCount,
      current.videoNoteDurationSeconds,
      videoNoteCount,
      videoNoteDurationSeconds,
    );
    const hourCount = validHour !== undefined ? current.hourCount + 1 : undefined;
    const bucketCount = validHour !== undefined ? current.bucketCount + 1 : undefined;
    const bucket = validHour !== undefined ? getTimeBucket(validHour) : undefined;

    // Persist the new totals before the D1 batch so a failed write keeps them.
    await this.saveBaseTotals(
      { userId, day, hour: validHour, bucket },
      {
        messageCount: count,
        wordCount: userDayWordCount,
        mediaCount: userDayMediaCount,
        voiceCount: voiceTotals?.count ?? current.voiceCount,
        voiceDurationSeconds: voiceTotals?.duration ?? current.voiceDurationSeconds,
        videoNoteCount: videoNoteTotals?.count ?? current.videoNoteCount,
        videoNoteDurationSeconds: videoNoteTotals?.duration ?? current.videoNoteDurationSeconds,
        activityCount: actCnt,
        chatDayWords,
        hourCount: hourCount ?? 0,
        bucketCount: bucketCount ?? 0,
      },
    );
    if (mediaKind && mediaKindTotals) {
      await this.storage().put(this.totMediaKindsKey(day, userId), mediaKindTotals);
    }

    if (this.env.DB) {
      try {
        // One D1 batch total for a normal base message (aggregates + legacy
        // activity upsert share a single transaction). The all-category base
        // attempt was already armed and persisted before the sequence write.
        const validHourForD1 = validHour;
        const d1WriteStarted = Date.now();
        try {
          await writeActivityAggregates(this.env.DB, {
            chatId,
            userId,
            username,
            day,
            messageCount: count,
            activityCount: actCnt,
            hour: validHourForD1,
            hourCount,
            bucket: validHourForD1 !== undefined ? getTimeBucket(validHourForD1) : undefined,
            bucketCount,
            wordCount: userDayWordCount,
            mediaCount: userDayMediaCount,
            ...(mediaKindTotals && Object.keys(mediaKindTotals).length > 0
              ? {
                  mediaKindCounts: Object.entries(mediaKindTotals).map(([kind, count]) => ({
                    kind: kind as MediaKind,
                    count: count as number,
                  })),
                }
              : {}),
            ...(voiceTotals
              ? {
                  voiceCount: voiceTotals.count,
                  voiceDurationSeconds: voiceTotals.duration,
                  voiceMessageDurationSeconds: voiceDurationSeconds,
                }
              : {}),
            ...(videoNoteTotals
              ? {
                  videoNoteCount: videoNoteTotals.count,
                  videoNoteDurationSeconds: videoNoteTotals.duration,
                  videoNoteMessageDurationSeconds: videoNoteDurationSeconds,
                }
              : {}),
            ts,
            sequence,
            completedThroughTs: ts,
          });
          profileWritten = true;
        } finally {
          d1Timing.ms += Date.now() - d1WriteStarted;
        }
        await this.confirmBaseIntegrityAttempt(day, sequence);
      } catch (e: unknown) {
        await this.failBaseIntegrityAttempt(day, sequence);
        logD1AggregateWriteError('activity', chatId, e);
      }
    }

    return {
      userDayCount: count,
      chatDayActivity: actCnt,
      userDayWordCount,
      chatDayWords,
      day,
      sequence,
      d1Ms: d1Timing.ms,
      profileWritten,
    };
  }

  private nextMediaTotals(
    currentCount: number,
    currentDuration: number,
    countDelta: number,
    durationDelta: number,
  ): { count: number; duration: number } | null {
    if (countDelta <= 0 && durationDelta <= 0) return null;
    return { count: currentCount + countDelta, duration: currentDuration + durationDelta };
  }

  /**
   * Cached per-kind totals first; a missing map is seeded from D1. Kind totals
   * cover media counted by the breakdown-aware Worker: media_count from older
   * releases (or earlier on the rollout day) has no kind rows and is never
   * backfilled. While migration 0037 is pending the incremented map is kept
   * and flushed in full by the next media event for this user/day (any kind).
   */
  private async loadMediaKindTotals(
    chatId: number,
    userId: number,
    day: string,
  ): Promise<Partial<Record<MediaKind, number>>> {
    const cached = await this.storage().get<Record<string, unknown>>(this.totMediaKindsKey(day, userId));
    if (cached !== undefined) return normalizeMediaKindTotals(cached);
    if (!this.env.DB) return {};
    return await readMediaKindTotals(this.env.DB, { chatId, userId, day });
  }

  // Cached totals first; any row missing from DO storage is read from D1.
  private async readBaseTotals(input: {
    chatId: number;
    userId: number;
    day: string;
    hour?: number;
    bucket?: string;
    d1Timing?: { ms: number };
  }): Promise<BaseCounterTotals> {
    const { userId, day, hour, bucket } = input;
    const s = this.storage();
    const [user, chat, hourCount, bucketCount] = await Promise.all([
      // A cache written by a pre-media_count release lacks this field; treat
      // it as incomplete so the missing total is seeded from D1, never reset.
      s.get<Partial<BaseUserTotals>>(this.totUserKey(day, userId)),
      s.get<BaseChatTotals>(this.totChatKey(day)),
      hour === undefined ? Promise.resolve(undefined) : s.get<number>(this.totHourKey(day, hour)),
      bucket === undefined ? Promise.resolve(undefined) : s.get<number>(this.totBucketKey(day, bucket, userId)),
    ]);
    const complete =
      user !== undefined &&
      typeof user.mediaCount === 'number' &&
      chat !== undefined &&
      (hour === undefined || hourCount !== undefined) &&
      (bucket === undefined || bucketCount !== undefined);
    let seed = ZERO_BASE_TOTALS;
    if (!complete && this.env.DB) {
      const started = Date.now();
      try {
        seed = await readBaseCounterTotals(this.env.DB, {
          chatId: input.chatId,
          userId: input.userId,
          day: input.day,
          hour: input.hour,
          bucket: input.bucket,
        });
      } finally {
        if (input.d1Timing) input.d1Timing.ms += Date.now() - started;
      }
    }
    return {
      ...seed,
      ...(user ?? {}),
      mediaCount: user?.mediaCount ?? seed.mediaCount,
      ...(chat ?? {}),
      hourCount: hourCount ?? seed.hourCount,
      bucketCount: bucketCount ?? seed.bucketCount,
    };
  }

  private async saveBaseTotals(
    input: { userId: number; day: string; hour?: number; bucket?: string },
    totals: BaseCounterTotals,
  ): Promise<void> {
    const { userId, day, hour, bucket } = input;
    const s = this.storage();
    const user: BaseUserTotals = {
      messageCount: totals.messageCount,
      wordCount: totals.wordCount,
      mediaCount: totals.mediaCount,
      voiceCount: totals.voiceCount,
      voiceDurationSeconds: totals.voiceDurationSeconds,
      videoNoteCount: totals.videoNoteCount,
      videoNoteDurationSeconds: totals.videoNoteDurationSeconds,
    };
    const chat: BaseChatTotals = { activityCount: totals.activityCount, chatDayWords: totals.chatDayWords };
    await s.put(this.totUserKey(day, userId), user);
    await s.put(this.totChatKey(day), chat);
    if (hour !== undefined) await s.put(this.totHourKey(day, hour), totals.hourCount);
    if (bucket !== undefined) await s.put(this.totBucketKey(day, bucket, userId), totals.bucketCount);
  }

  private async readProfanityTotals(
    chatId: number,
    userId: number,
    day: string,
    words: string[],
  ): Promise<ProfanityCounterTotals> {
    const s = this.storage();
    const [userCount, ...wordTotals] = await Promise.all([
      s.get<number>(this.totProfanityUserKey(day, userId)),
      ...words.map((word) =>
        Promise.all([
          s.get<number>(this.totProfanityWordKey(day, word)),
          s.get<number>(this.totProfanityWordUserKey(day, word, userId)),
        ]),
      ),
    ]);
    const complete = userCount !== undefined && wordTotals.every(([c, u]) => c !== undefined && u !== undefined);
    const seed = !complete && this.env.DB
      ? await readProfanityCounterTotals(this.env.DB, { chatId, userId, day, words })
      : { userCount: 0, words: new Map<string, { count: number; userCount: number }>() };
    const totals = new Map<string, { count: number; userCount: number }>();
    words.forEach((word, i) => {
      const [count, wordUserCount] = wordTotals[i];
      const seeded = seed.words.get(word) ?? { count: 0, userCount: 0 };
      totals.set(word, { count: count ?? seeded.count, userCount: wordUserCount ?? seeded.userCount });
    });
    return { userCount: userCount ?? seed.userCount, words: totals };
  }

  private async readCriminalTotals(chatId: number, userId: number, day: string): Promise<CriminalCounterTotals> {
    const cached = await this.storage().get<CriminalCounterTotals & { pending?: boolean }>(
      this.totCriminalKey(day, userId),
    );
    // A strict result increment marks its cached totals pending until the D1
    // batch commits. If that write (or the marker write after it) fails, the
    // retry must reseed from D1 rather than count the result twice.
    if (cached && !cached.pending) return { count: cached.count, severity: cached.severity };
    return this.env.DB ? readCriminalCounterTotals(this.env.DB, { chatId, userId, day }) : { count: 0, severity: 0 };
  }

  /**
   * Clears the running totals and the D1 aggregate rows for one scope. The
   * cache goes first: if the D1 delete then fails, later increments re-seed
   * from the untouched D1 rows instead of resurrecting cleared totals.
   */
  private async resetTotals(chatId: number, scope: StatsResetScope): Promise<void> {
    const prefixes = scope === 'all'
      ? ['tot:']
      : scope === 'profanity'
        ? ['tot:p:', 'tot:pw:', 'tot:pwu:']
        : ['tot:c:'];
    for (const prefix of prefixes) await this.deleteStorageByPrefix(prefix);
    if (this.env.DB) await deleteChatStats(this.env, chatId, scope);
  }

  /**
   * Full erasure for /forget_chat: every cached total, idempotency marker and
   * pipeline state goes, then every D1 row for the chat, all under the DO lock.
   */
  private async forgetChat(chatId: number): Promise<number> {
    const durable = (this.state as unknown as { storage?: { deleteAll?: () => Promise<void> } }).storage;
    if (durable && typeof durable.deleteAll === 'function') await durable.deleteAll();
    else await this.deleteStorageByPrefix('');
    return this.env.DB ? eraseChatD1Rows(this.env.DB, chatId) : 0;
  }

  private async incrementProfanityCounters(payload: ProfanityIncrementPayload) {
    const { chatId, userId, username, day, count, sequence, messageId } = payload;
    // Per-category idempotency: duplicate messageId for same chat/day returns without double count.
    const hasMessageId = Number.isInteger(messageId) && (messageId as number) > 0;
    if (hasMessageId) {
      const done = await this.storage().get<number>(this.profanityDoneKey(day, messageId as number));
      if (typeof done === 'number' && Number.isFinite(done)) {
        return;
      }
    }
    const words = this.aggregateProfanityCounterWords(payload.words);

    Logger.debug(this.env, 'Profanity counters update', {
      totalCount: count,
      uniqueWords: words.length,
    });

    // Exact new totals = current totals + this message's counts.
    const current = await this.readProfanityTotals(chatId, userId, day, words.map((word) => word.word));
    const nextUserCount = current.userCount + count;
    const exactWords = words.map((word) => {
      const totals = current.words.get(word.word) ?? { count: 0, userCount: 0 };
      return {
        word: word.word,
        count: totals.count + word.count,
        userCount: totals.userCount + word.count,
      };
    });
    await this.storage().put(this.totProfanityUserKey(day, userId), nextUserCount);
    for (const word of exactWords) {
      await this.storage().put(this.totProfanityWordKey(day, word.word), word.count);
      await this.storage().put(this.totProfanityWordUserKey(day, word.word, userId), word.userCount);
    }

    if (this.env.DB) {
      // Sequence-bearing profanity event: the aggregate batch also acks the
      // category progress. The D1 outcome is integrity-fenced: recover stale
      // attempts, arm before the batch, and only persist the completed
      // ProgressState when the batch confirms (the same batch either recorded
      // both the aggregates and the resolve).
      if (sequence !== undefined) {
        try {
          const progress = await this.prepareProgressResolve(day, 'profanity', sequence, 'completed', 0);
          await this.armCategoryIntegrityAttempt(day, 'profanity', sequence);
          try {
            await writeProfanityAggregates(this.env.DB, {
              chatId,
              userId,
              username,
              day,
              count: nextUserCount,
              words: exactWords,
              progress,
            });
            await this.saveProgressState(day, 'profanity', progress.nextState);
            await this.confirmCategoryIntegrityAttempt(day, 'profanity', sequence);
          } catch (e: unknown) {
            await this.failCategoryIntegrityAttempt(day, 'profanity', sequence);
            logD1AggregateWriteError('profanity', chatId, e);
            // Async caller treats the increment as the profanity completed
            // signal: a failed aggregate write must surface as non-2xx so the
            // terminal ack can classify the outcome as failed.
            throw new AggregateWriteFailure();
          }
        } catch (e: unknown) {
          if (e instanceof AggregateWriteFailure) throw e;
          logD1AggregateWriteError('profanity', chatId, e);
        }
      } else {
        try {
          await writeProfanityAggregates(this.env.DB, {
            chatId,
            userId,
            username,
            day,
            count: nextUserCount,
            words: exactWords,
          });
        } catch (e: unknown) {
          logD1AggregateWriteError('profanity', chatId, e);
        }
      }
    }
    if (hasMessageId) {
      await this.storage().put(this.profanityDoneKey(day, messageId as number), 1);
    }
  }

  private aggregateProfanityCounterWords(
    words: ProfanityIncrementPayload['words'],
  ): Array<{ word: string; count: number }> {
    const counts = new Map<string, number>();
    for (const entry of words) {
      const normalizedWord = this.normalizeProfanityCounterWord(entry);
      if (!normalizedWord) {
        continue;
      }
      counts.set(normalizedWord, (counts.get(normalizedWord) || 0) + entry.count);
    }
    return Array.from(counts.entries()).map(([word, count]) => ({ word, count }));
  }

  private normalizeProfanityCounterWord(
    word: ProfanityIncrementPayload['words'][number],
  ): string | null {
    const rawWord = typeof word?.word === 'string' && word.word.trim()
      ? word.word
      : typeof word?.baseForm === 'string'
        ? word.baseForm
        : '';
    return normalizeProfanityWord(rawWord);
  }

  private async incrementCriminalCounters(
    payload: CriminalIncrementPayload,
    options: { violationStatements?: D1PreparedStatement[]; strict?: boolean } = {},
  ) {
    const { chatId, userId, username, day, violations, totalSeverity, sequence, messageId } = payload;
    const hasMessageId = Number.isInteger(messageId) && (messageId as number) > 0;
    if (hasMessageId) {
      const done = await this.storage().get<number>(this.criminalDoneKey(day, messageId as number));
      if (typeof done === 'number' && Number.isFinite(done)) {
        return;
      }
    }

    Logger.debug(this.env, 'Criminal counters update', {
      totalSeverity,
      violationCount: violations.length,
    });

    // Exact new totals = current totals + this message's violations.
    // Per-article counts live in criminal_violations (ViolationRepository).
    const current = await this.readCriminalTotals(chatId, userId, day);
    const nextUserCount = current.count + violations.length;
    const nextSeverity = current.severity + totalSeverity;
    const nextTotals = { count: nextUserCount, severity: nextSeverity };
    await this.storage().put(
      this.totCriminalKey(day, userId),
      options.strict ? { ...nextTotals, pending: true } : nextTotals,
    );

    if (this.env.DB) {
      // Sequence-bearing criminal event: the aggregate batch also acks the
      // category progress. Same fencing as profanity: arm before the batch,
      // persist the completed ProgressState only on confirmed D1 success.
      if (sequence !== undefined) {
        try {
          const progress = await this.prepareProgressResolve(day, 'criminal', sequence, 'completed', 0);
          await this.armCategoryIntegrityAttempt(day, 'criminal', sequence);
          try {
            await writeCriminalAggregates(this.env.DB, {
              chatId,
              userId,
              username,
              day,
              violationCount: nextUserCount,
              totalSeverity: nextSeverity,
              violationStatements: options.violationStatements,
              progress,
            });
            await this.saveProgressState(day, 'criminal', progress.nextState);
            await this.confirmCategoryIntegrityAttempt(day, 'criminal', sequence);
          } catch (e: unknown) {
            await this.failCategoryIntegrityAttempt(day, 'criminal', sequence);
            logD1AggregateWriteError('criminal', chatId, e);
            // Async caller treats the increment as the criminal completed
            // signal: a failed aggregate write must surface as non-2xx so the
            // terminal ack can classify the outcome as failed.
            throw new AggregateWriteFailure();
          }
        } catch (e: unknown) {
          if (e instanceof AggregateWriteFailure || options.strict) throw e;
          logD1AggregateWriteError('criminal', chatId, e);
        }
      } else {
        try {
          await writeCriminalAggregates(this.env.DB, {
            chatId,
            userId,
            username,
            day,
            violationCount: nextUserCount,
            totalSeverity: nextSeverity,
            violationStatements: options.violationStatements,
          });
        } catch (e: unknown) {
          if (options.strict) throw e;
          logD1AggregateWriteError('criminal', chatId, e);
        }
      }
    }
    if (options.strict) {
      await this.storage().put(this.totCriminalKey(day, userId), nextTotals);
    }
    if (hasMessageId) {
      await this.storage().put(this.criminalDoneKey(day, messageId as number), 1);
    }
  }

  /**
   * Computes the next durable progress state and the resolve input for a D1
   * progress upsert WITHOUT persisting completion yet. The caller persists
   * `nextState` only after the D1 batch confirms, so a failed D1 write can
   * never be represented as completed by later progress output.
   */
  private async prepareProgressResolve(
    day: string,
    category: ProgressCategory,
    sequence: number,
    outcome: ProgressOutcome,
    completedThroughTs = 0,
  ): Promise<{
    nextState: ProgressState;
    acceptedSeq: number;
    counts: ReturnType<typeof computeProgressCounts>;
    completedThroughTs: number;
  }> {
    const state = await this.loadProgressState(day, category);
    const next = outcome === 'failed'
      ? applyFailure(state, sequence)
      : applyCompletion(state, sequence);
    const acceptedSeq = await this.storageGetNumber(this.seqKey(day));
    const counts = computeProgressCounts(next, acceptedSeq);
    return { nextState: next, acceptedSeq, counts, completedThroughTs };
  }

  /** Progress-only acknowledgement (zero/skipped/failed terminal branches). */
  private async ackProgress(payload: ProgressAckPayload) {
    const { chatId, day, category, sequence, outcome } = payload;
    if (sequence === undefined || !Number.isInteger(sequence)) return;
    const accepted = await this.storageGetNumber(this.seqKey(day));
    if (sequence > accepted) {
      // Future sequence violates pipeline invariant: categories must agree on accepted.
      // Persist an inflated accepted to force invariant failure -> LIVE_PROGRESS_UNKNOWN.
      const state = await this.loadProgressState(day, category);
      const next: typeof state = {
        completedPrefix: state.completedPrefix,
        gaps: state.gaps,
        failed: [...state.failed, sequence].sort((a, b) => a - b),
      };
      const counts = computeProgressCounts(next, sequence);
      if (this.env.DB) {
        try {
          await this.armCategoryIntegrityAttempt(day, category, sequence);
          try {
            await writeCategoryProgressResolve(
              this.env.DB,
              chatId,
              day,
              category,
              sequence,
              counts,
              0,
            );
            await this.saveProgressState(day, category, next);
            await this.confirmCategoryIntegrityAttempt(day, category, sequence);
          } catch (e: unknown) {
            await this.failCategoryIntegrityAttempt(day, category, sequence);
            logD1AggregateWriteError('ack', chatId, e);
            // The ack itself failed to persist: surface as non-2xx so the
            // terminal-state logic never treats this acknowledgement as done.
            throw new AggregateWriteFailure();
          }
        } catch (e: unknown) {
          if (e instanceof AggregateWriteFailure) throw e;
          logD1AggregateWriteError('ack', chatId, e);
          throw new AggregateWriteFailure();
        }
      } else {
        await this.saveProgressState(day, category, next);
      }
      return;
    }
    const state = await this.loadProgressState(day, category);
    if (this.isSequenceAlreadyResolved(state, sequence)) {
      return;
    }
    const resolved = await this.prepareProgressResolve(day, category, sequence, outcome, 0);
    if (this.env.DB) {
      try {
        await this.armCategoryIntegrityAttempt(day, category, sequence);
        try {
          await writeCategoryProgressResolve(
            this.env.DB,
            chatId,
            day,
            category,
            resolved.acceptedSeq,
            resolved.counts,
            resolved.completedThroughTs,
          );
          await this.saveProgressState(day, category, resolved.nextState);
          await this.confirmCategoryIntegrityAttempt(day, category, sequence);
        } catch (e: unknown) {
          await this.failCategoryIntegrityAttempt(day, category, sequence);
          logD1AggregateWriteError('ack', chatId, e);
          // The ack itself failed to persist: surface as non-2xx so the
          // terminal-state logic never treats this acknowledgement as done.
          throw new AggregateWriteFailure();
        }
      } catch (e: unknown) {
        if (e instanceof AggregateWriteFailure) throw e;
        logD1AggregateWriteError('ack', chatId, e);
        throw new AggregateWriteFailure();
      }
    } else {
      await this.saveProgressState(day, category, resolved.nextState);
    }
  }

  /**
   * Exact per-category counts for one day's serialized stream, mirroring the
   * D1 progress row semantics (see computeProgressCounts): completed is the
   * contiguous prefix, gaps are resolved (not pending), failed is permanent.
   */
  private async computeCategorySnapshot(
    day: string,
    category: ProgressCategory,
    acceptedSeq: number,
  ): Promise<{
    accepted: number;
    completed: number;
    pending: number;
    failed: number;
    clean: boolean;
  }> {
    const integrity = await this.loadIntegrityState(day, category);
    const clean = isIntegrityClean(integrity);
    if (category === 'base') {
      // Base completes synchronously in the same serialized D1 batch that
      // allocated the accepted watermark: the D1 base row always reads
      // accepted+completed with zero pending/failed. The only DO-side
      // uncertainty for base is integrity, captured by the clean flag.
      return {
        accepted: acceptedSeq,
        completed: acceptedSeq,
        pending: 0,
        failed: 0,
        clean,
      };
    }
    const state = await this.loadProgressState(day, category);
    const counts = computeProgressCounts(state, acceptedSeq);
    return {
      accepted: acceptedSeq,
      completed: counts.completedSeq,
      pending: counts.pendingCount,
      failed: counts.failedCount,
      clean,
    };
  }

  /**
   * Serialized internal snapshot for the live-day integrity gate. Recovers and
   * persists any stale active integrity attempt first (its D1 outcome is
   * unknown, so the stream must be reported not clean), then returns the common
   * accepted sequence and exact computed per-category counts. No logging, no
   * PII: only opaque sequences, counts, and the clean flag.
   */
  private async pipelineSnapshot(day: string): Promise<CountersDOPipelineSnapshot> {
    const accepted = await this.storageGetNumber(this.seqKey(day));
    const [base, profanity, criminal] = await Promise.all(
      PROGRESS_CATEGORIES.map(async (category) => {
        await this.recoverAndPersistIntegrityState(day, category);
        return this.computeCategorySnapshot(day, category, accepted);
      }),
    );
    return {
      day,
      accepted,
      categories: { base, profanity, criminal },
    };
  }

  /**
   * Serialized multi-day proof snapshot. Runs entirely under the caller's
   * single `blockConcurrencyWhile` call so no increment/ack can interleave
   * between days. For each requested day (already validated + deduplicated in
   * request order) the stored proof marker is read first: a missing,
   * malformed, or wrong-version marker reports `initialized: false` while still
   * exposing safe zero-only incidental counts — it is never a clean proof and
   * the later reader rejects it. Marked days recover/persist any stale active
   * integrity attempt before every category is snapshot. No logging, no PII.
   */
  private async pipelineSnapshots(days: string[]): Promise<CountersDOPipelineSnapshots> {
    const snapshots: CountersDODayProofSnapshot[] = [];
    for (const day of days) {
      const marker = await this.loadDayProofMarker(day);
      if (!marker || marker.version !== PIPELINE_PROOF_VERSION || !marker.initialized) {
        const accepted = await this.storageGetNumber(this.seqKey(day));
        const zero = { accepted: 0, completed: 0, pending: 0, failed: 0 };
        snapshots.push({
          day,
          version: PIPELINE_PROOF_VERSION,
          initialized: false,
          accepted,
          categories: {
            base: { ...zero, clean: false },
            profanity: { ...zero, clean: false },
            criminal: { ...zero, clean: false },
          },
        });
        continue;
      }
      const single = await this.pipelineSnapshot(day);
      snapshots.push({
        day,
        version: PIPELINE_PROOF_VERSION,
        initialized: true,
        accepted: single.accepted,
        categories: single.categories,
      });
    }
    return { version: PIPELINE_PROOF_VERSION, days: snapshots };
  }

  private async processBatchRequest(request: Request): Promise<Response> {
    let batchData: BatchIncrementPayload;

    try {
      batchData = (await request.json()) as BatchIncrementPayload;
    } catch {
      return new Response('Bad request', { status: 400 });
    }

    try {
      await this.state.blockConcurrencyWhile(async () => {
        // Process activity increments
        if (batchData.activity && Array.isArray(batchData.activity)) {
          for (const payload of batchData.activity) {
            this.validate(payload);
            await this.incrementCounters(payload);
          }
        }

        // Process profanity increments
        if (batchData.profanity && Array.isArray(batchData.profanity)) {
          for (const payload of batchData.profanity) {
            this.validateProfanity(payload);
            if (payload.generation !== undefined && !await this.matchesAcceptance(payload)) continue;
            await this.incrementProfanityCounters(payload);
          }
        }

        // Process criminal code violations increments
        if (batchData.criminal && Array.isArray(batchData.criminal)) {
          for (const payload of batchData.criminal) {
            this.validateCriminal(payload);
            if (payload.generation !== undefined && !await this.matchesAcceptance(payload)) continue;
            await this.incrementCriminalCounters(payload);
          }
        }
      });
    } catch (err: unknown) {
      logCounterOperationError('batch', err);
      return new Response('error', { status: 500 });
    }

    return new Response('ok');
  }
}
