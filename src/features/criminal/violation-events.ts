import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { CriminalViolation } from '../../core/env';

export interface ViolationEvents {
  chatId?: number;
  messageId?: number;
  userId?: number;
  violations: CriminalViolation[];
  day: string;
  ts: number;
  textPreview: string | null;
}

/** Exact accepted body for CountersDO's `/criminal-result` endpoint. */
export interface CriminalResultPayload extends ViolationEvents {
  chatId: number;
  messageId: number;
  userId: number;
  sequence: number;
  generation: string;
  username?: string;
}

const INSERT_VIOLATION_EVENT = `
  INSERT INTO criminal_violations (
    chat_id, message_id, user_id, article, subarticle, article_title, quote, punishment,
    severity, confidence, text_preview, decision, evidence_json, target_message_id,
    context_before, context_after, context_total_messages, created_at, violation_day, violation_ts
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?, 'unixepoch'), ?, ?)
`;

/**
 * Build one prepared INSERT per violation. User zero denotes an anonymous sender.
 * Callers that need an atomic durable result append these statements to the same
 * D1 batch as the aggregate and progress writes.
 */
export function violationEventStatements(
  db: D1Database,
  events: ViolationEvents,
): D1PreparedStatement[] {
  const { chatId, messageId, userId, violations, day: canonicalDay, ts: canonicalTs, textPreview } = events;
  return violations.map((violation) => {
    const contextWindow = violation.contextWindow;
    return db.prepare(INSERT_VIOLATION_EVENT).bind(
      chatId || null,
      messageId || null,
      userId ?? 0,
      violation.article,
      violation.subarticle || null,
      violation.articleTitle,
      violation.quote,
      violation.punishment,
      violation.severity,
      violation.confidence,
      textPreview,
      violation.decision || 'violation',
      violation.evidence ? JSON.stringify(violation.evidence) : null,
      violation.targetMessageId || messageId || null,
      contextWindow?.before ?? null,
      contextWindow?.after ?? null,
      contextWindow?.totalMessages ?? null,
      canonicalTs,
      canonicalDay,
      canonicalTs
    );
  });
}

/** Persist the original event time. User zero denotes an anonymous sender. */
export async function insertViolationEvents(db: D1Database, events: ViolationEvents) {
  for (const statement of violationEventStatements(db, events)) {
    await statement.run();
  }
}
