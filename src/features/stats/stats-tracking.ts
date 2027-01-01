import type { D1Database, D1Result } from '@cloudflare/workers-types';
import { hasMediaCountColumn, hasMediaKindTable } from './d1-counter-reader';
import { Logger } from '../../core/logger';

/**
 * Universal activation markers for data-collection features. The collector
 * writes a feature's first activation timestamp only after its schema is ready;
 * readers use those markers to separate "collector was not active" from a
 * genuine zero. Rows are idempotent and never rewritten once present.
 */
export const MEDIA_COUNT_FEATURE = 'media_count';
export const MEDIA_KIND_FEATURE = 'media_kind';

// While a schema migration is pending, retry probes at most once a minute per
// binding. Once both media features are tracked for a binding, calls with that
// binding never touch D1 for activation again.
const ACTIVATION_RETRY_INTERVAL_MS = 60_000;

interface ActivationState {
  ready: boolean;
  attemptedAt: number;
  inFlight: Promise<void> | null;
}

// State is keyed by the effective D1 binding, never by the isolate alone:
// Cloudflare can reuse a warm isolate after a binding-only update. A cache
// miss re-reads existing markers before writing, so even a new binding wrapper
// for the same database does not rewrite activation dates.
let activationStates = new WeakMap<D1Database, ActivationState>();

interface StatsTrackingRow {
  feature: string;
  activated_at: string | null;
}

/** Start of the coverage window for media and kind breakdown. */
export interface MediaTrackingMetadata {
  /** First full UTC day after media_count activation; null when not activated. */
  mediaTrackedFrom: string | null;
  /** UTC day when media_kind activation was recorded; null when unavailable. */
  breakdownFrom: string | null;
}

function isMissingStatsTrackingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table:\s*(?:main\.)?stats_tracking\b/i.test(message);
}

/** True when the universal tracking metadata table has been migrated. */
export async function hasStatsTrackingTable(db: D1Database): Promise<boolean> {
  try {
    await db.prepare('SELECT 1 FROM stats_tracking LIMIT 0').all();
    return true;
  } catch (error) {
    if (isMissingStatsTrackingTableError(error)) return false;
    throw error;
  }
}

/** Parses SQLite `CURRENT_TIMESTAMP` (UTC, no zone), date-only and ISO instants. */
function parseTrackingInstant(value: string | null | undefined): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const datePart = /^(\d{4}-\d{2}-\d{2})(?:$|[ T])/.exec(trimmed)?.[1];
  if (datePart) {
    const calendarDay = new Date(`${datePart}T00:00:00Z`);
    if (
      Number.isNaN(calendarDay.getTime()) ||
      calendarDay.toISOString().slice(0, 10) !== datePart
    ) {
      return null;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dateOnly = new Date(`${trimmed}T00:00:00Z`);
    return Number.isNaN(dateOnly.getTime()) ? null : dateOnly;
  }
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalized = hasZone ? trimmed.replace(' ', 'T') : `${trimmed.replace(' ', 'T')}Z`;
  const instant = new Date(normalized);
  return Number.isNaN(instant.getTime()) ? null : instant;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Activation at exact UTC midnight starts a full day; any later time starts next day. */
function firstFullUtcDayAfterActivation(instant: Date): string {
  const partialDay =
    instant.getUTCHours() !== 0 ||
    instant.getUTCMinutes() !== 0 ||
    instant.getUTCSeconds() !== 0 ||
    instant.getUTCMilliseconds() !== 0;
  if (!partialDay) return utcDay(instant);
  const next = new Date(instant.getTime());
  next.setUTCDate(next.getUTCDate() + 1);
  return utcDay(next);
}

/** Raw activation timestamps keyed by feature; a pre-migration schema reads as empty. */
export async function readStatsTrackingActivations(
  db: D1Database,
): Promise<Map<string, string>> {
  try {
    const result = await db
      .prepare('SELECT feature, activated_at FROM stats_tracking')
      .all<StatsTrackingRow>();
    const activations = new Map<string, string>();
    for (const row of result.results ?? []) {
      if (typeof row.feature === 'string' && typeof row.activated_at === 'string') {
        activations.set(row.feature, row.activated_at);
      }
    }
    return activations;
  } catch (error) {
    if (isMissingStatsTrackingTableError(error)) return new Map();
    throw error;
  }
}

/** Read model for the media coverage card; missing or invalid markers stay unknown. */
export async function readMediaTrackingMetadata(
  db: D1Database,
): Promise<MediaTrackingMetadata> {
  const activations = await readStatsTrackingActivations(db);
  const mediaCount = parseTrackingInstant(activations.get(MEDIA_COUNT_FEATURE));
  const mediaKind = parseTrackingInstant(activations.get(MEDIA_KIND_FEATURE));
  return {
    mediaTrackedFrom: mediaCount ? firstFullUtcDayAfterActivation(mediaCount) : null,
    breakdownFrom: mediaKind ? utcDay(mediaKind) : null,
  };
}

function isSuccessfulResult(result: D1Result<unknown>): boolean {
  return (result as unknown as { error?: unknown }).error === undefined &&
    (result as unknown as { success?: boolean }).success !== false;
}

async function activate(db: D1Database, state: ActivationState): Promise<void> {
  try {
    if (!(await hasStatsTrackingTable(db))) return;
    const [hasMediaCount, hasMediaKind, activations] = await Promise.all([
      hasMediaCountColumn(db),
      hasMediaKindTable(db),
      readStatsTrackingActivations(db),
    ]);
    const missingFeatures: string[] = [];
    const invalidMarkers: Array<{ feature: string; previous: string }> = [];
    for (const [feature, available] of [
      [MEDIA_COUNT_FEATURE, hasMediaCount],
      [MEDIA_KIND_FEATURE, hasMediaKind],
    ] as const) {
      if (!available) continue;
      const raw = activations.get(feature);
      if (raw === undefined) {
        missingFeatures.push(feature);
      } else if (parseTrackingInstant(raw) === null) {
        invalidMarkers.push({ feature, previous: raw });
      }
    }
    const activatedAt = new Date().toISOString();
    if (missingFeatures.length > 0) {
      const placeholders = missingFeatures.map(() => '(?, ?)').join(', ');
      const result = await db
        .prepare(`INSERT OR IGNORE INTO stats_tracking (feature, activated_at) VALUES ${placeholders}`)
        .bind(...missingFeatures.flatMap((feature) => [feature, activatedAt]))
        .run();
      if (!isSuccessfulResult(result)) return;
    }
    for (const marker of invalidMarkers) {
      const result = await db
        .prepare(
          `UPDATE stats_tracking SET activated_at = ?
           WHERE feature = ? AND activated_at = ?`,
        )
        .bind(activatedAt, marker.feature, marker.previous)
        .run();
      if (!isSuccessfulResult(result)) return;
    }
    let countTracked = hasMediaCount &&
      parseTrackingInstant(activations.get(MEDIA_COUNT_FEATURE)) !== null;
    let kindTracked = hasMediaKind &&
      parseTrackingInstant(activations.get(MEDIA_KIND_FEATURE)) !== null;
    if (missingFeatures.length > 0 || invalidMarkers.length > 0) {
      // Verify the stored rows instead of assuming a write won a possible race.
      const refreshed = await readStatsTrackingActivations(db);
      countTracked = hasMediaCount &&
        parseTrackingInstant(refreshed.get(MEDIA_COUNT_FEATURE)) !== null;
      kindTracked = hasMediaKind &&
        parseTrackingInstant(refreshed.get(MEDIA_KIND_FEATURE)) !== null;
    }
    if (hasMediaCount && hasMediaKind && countTracked && kindTracked) state.ready = true;
  } catch (error) {
    // Activation metadata must never block update ingestion. Retry after the
    // cooldown while the binding remains active.
    Logger.warn('Stats tracking activation failed', {
      op: 'statsTrackingActivation',
      errorClass: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

/**
 * Idempotently records collector activation for every media feature whose
 * schema is ready. Safe to call on every update: a ready isolate returns after
 * one in-memory check and performs no D1 I/O. Writes happen only while a
 * feature is being activated (at most once per retry interval).
 */
export async function ensureStatsTrackingActivation(db: D1Database): Promise<void> {
  let state = activationStates.get(db);
  if (state?.ready) return;
  if (state?.inFlight) {
    await state.inFlight;
    return;
  }
  const now = Date.now();
  if (
    state &&
    state.attemptedAt !== 0 &&
    now - state.attemptedAt < ACTIVATION_RETRY_INTERVAL_MS
  ) {
    return;
  }
  if (!state) {
    state = { ready: false, attemptedAt: 0, inFlight: null };
    activationStates.set(db, state);
  }
  state.attemptedAt = now;
  state.inFlight = activate(db, state);
  try {
    await state.inFlight;
  } finally {
    state.inFlight = null;
  }
}

/** Clears per-binding activation caches; intended for isolated tests. */
export function resetStatsTrackingActivationState(): void {
  activationStates = new WeakMap<D1Database, ActivationState>();
}
