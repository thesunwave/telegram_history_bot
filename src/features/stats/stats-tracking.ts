import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import { hasMediaCountColumn, hasMediaKindTable } from './d1-counter-reader';

/**
 * Universal activation markers for data-collection features. The collector
 * writes a feature's first activation timestamp only after its schema is ready;
 * readers use those markers to separate "collector was not active" from a
 * genuine zero. Rows are idempotent and never rewritten once present.
 */
export const MEDIA_COUNT_FEATURE = 'media_count';
export const MEDIA_KIND_FEATURE = 'media_kind';

const TRACKING_UPSERT =
  'INSERT OR IGNORE INTO stats_tracking (feature, activated_at) VALUES (?, ?)';
// While a schema migration is pending, retry probes at most once a minute per
// isolate. Once both media features are tracked this isolate never touches D1
// for activation again.
const ACTIVATION_RETRY_INTERVAL_MS = 60_000;

let activationReady = false;
let activationAttemptedAt = 0;
let activationInFlight: Promise<void> | null = null;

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

function isSuccessfulBatchResult(result: D1Result<unknown>): boolean {
  return (result as unknown as { error?: unknown }).error === undefined &&
    (result as unknown as { success?: boolean }).success !== false;
}

async function activate(db: D1Database): Promise<void> {
  try {
    if (!(await hasStatsTrackingTable(db))) return;
    const [hasMediaCount, hasMediaKind] = await Promise.all([
      hasMediaCountColumn(db),
      hasMediaKindTable(db),
    ]);
    const statements: D1PreparedStatement[] = [];
    if (hasMediaCount || hasMediaKind) {
      const activatedAt = new Date().toISOString();
      if (hasMediaCount) {
        statements.push(db.prepare(TRACKING_UPSERT).bind(MEDIA_COUNT_FEATURE, activatedAt));
      }
      if (hasMediaKind) {
        statements.push(db.prepare(TRACKING_UPSERT).bind(MEDIA_KIND_FEATURE, activatedAt));
      }
      const results = await db.batch(statements);
      const succeeded = results.length === statements.length &&
        results.every(isSuccessfulBatchResult);
      if (!succeeded) return;
    }
    if (hasMediaCount && hasMediaKind) activationReady = true;
  } catch {
    // Activation metadata must never block update ingestion. Retry after the
    // cooldown while the isolate stays alive.
  }
}

/**
 * Idempotently records collector activation for every media feature whose
 * schema is ready. Safe to call on every update: a ready isolate returns after
 * one in-memory check and performs no D1 I/O. Writes happen only while a
 * feature is being activated (at most once per retry interval).
 */
export async function ensureStatsTrackingActivation(db: D1Database): Promise<void> {
  if (activationReady) return;
  if (activationInFlight) {
    await activationInFlight;
    return;
  }
  const now = Date.now();
  if (
    activationAttemptedAt !== 0 &&
    now - activationAttemptedAt < ACTIVATION_RETRY_INTERVAL_MS
  ) {
    return;
  }
  activationAttemptedAt = now;
  activationInFlight = activate(db);
  try {
    await activationInFlight;
  } finally {
    activationInFlight = null;
  }
}

/** Clears the per-isolate activation cache; intended for isolated tests. */
export function resetStatsTrackingActivationState(): void {
  activationReady = false;
  activationAttemptedAt = 0;
  activationInFlight = null;
}
