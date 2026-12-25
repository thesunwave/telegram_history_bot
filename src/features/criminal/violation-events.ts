import type { D1Database } from '@cloudflare/workers-types';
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

/** Persist the original event time. User zero denotes an anonymous sender. */
export async function insertViolationEvents(db: D1Database, events: ViolationEvents) {
  const { chatId, messageId, userId, violations, day: canonicalDay, ts: canonicalTs, textPreview } = events;
  for (const violation of violations) {
    const stmt = db.prepare(`
      INSERT INTO criminal_violations (
        chat_id, message_id, user_id, article, subarticle, article_title, quote, punishment,
        severity, confidence, text_preview, decision, evidence_json, target_message_id,
        context_before, context_after, context_total_messages, created_at, violation_day, violation_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?, 'unixepoch'), ?, ?)
    `);
    const contextWindow = violation.contextWindow;

    await stmt.bind(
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
    ).run();
  }
}
