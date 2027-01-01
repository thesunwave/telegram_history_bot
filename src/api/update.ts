import { Env, DAY, MAX_LAST_MESSAGES, type StoredMessage, type MessageReplyContext } from '../core/env';
import type { KVNamespace, ExecutionContext } from '@cloudflare/workers-types';
import { sendProgressAck } from '../features/stats/progress-ack';
import { summariseChat, summariseChatMessages } from '../features/summary/summary';
import {
  topChat,
  topTalkers,
  resetCounters,
  activityChart,
  activityByUser,
  activityHours,
  parseActivityCommand,
  profanityTopUsers,
  profanityWordsStats,
  myProfanityStats,
  profanityChart,
  profanityRateChart,
  resetProfanityCounters,
  criminalCodeStats,
  criminalTopUsers,
  myCriminalStats,
  resetCriminalCounters,
} from '../features/stats/stats';
import { sendMessage } from '../core/telegram';
import { personalAnswerTarget } from '../core/ephemeral';
import { Logger } from '../core/logger';
import { recordCommandStorageTiming } from '../core/command-metrics';
import { runsSeparateProfanityAnalysis } from '../core/runtime-settings';
import { ProfanityAnalyzer } from '../features/profanity/profanity';
import { ProviderFactory } from '../core/providers/provider-factory';
import { isTelegramUserChatAdmin, saveAdminChatMeta } from './admin-chats';
import { readChatSettings } from '../core/chat-settings';
import { ensureCommandMenuOnce, ensureDashboardCommand, resolveDashboardUrl, sendDashboardLink, sendWelcome } from './dashboard-link';
import { ensureBotProfileOnce } from './bot-profile';
import { recordStartSource } from './start-source';
import { botUsername } from '../features/achievements/settings';
import { insertForward, type ForwardMessage } from '../features/stats/forward-stats';
import { handleForgetChatCommand } from '../features/privacy/forget-chat-command';
import { recordKnownChatUsers } from '../features/stats/known-chat-users';
import { mediaKindOf, type MediaKind } from '../features/stats/media-kind';

function isTestEnvironment(env: Env): boolean {
  // Check if we're in a test environment by looking for test-specific values
  return env.TOKEN === 'test_token' ||
    env.TOKEN === 'test-token' ||
    env.OPENAI_API_KEY === 'test-openai-key' ||
    (typeof process !== 'undefined' && process.env.NODE_ENV === 'test');
}

function isFeatureEnabled(value: string | boolean | undefined): boolean {
  return value !== 'false' && value !== false;
}

function disabledOnProdLabel(enabled: boolean): string {
  return enabled ? '' : ' [глобально отключено на проде]';
}

export function buildHelpText(env: Env): string {
  const summaryLabel = disabledOnProdLabel(isFeatureEnabled(env.ENABLE_SUMMARY));
  const activityLabel = disabledOnProdLabel(isFeatureEnabled(env.ENABLE_ACTIVITY_TRACKING));
  const profanityLabel = disabledOnProdLabel(isFeatureEnabled(env.ENABLE_PROFANITY_ANALYSIS));
  const criminalLabel = disabledOnProdLabel(isFeatureEnabled(env.ENABLE_CRIMINAL_ANALYSIS));

  return [
    'Справка по командам чата',
    '',
    '/dashboard – ссылка на веб-дашборд со статистикой чатов',
    '/achievements – коллекция группы и настройки достижений',
    '/badges – личный альбом в переписке с ботом, коллекция чата в группе',
    '',
    'Сводки',
    `/summary <days> – сводка за последние N дней (по умолчанию 1)${summaryLabel}`,
    `/summary_last <n> – сводка последних N сообщений (по умолчанию 100, макс 1000)${summaryLabel}`,
    '',
    'Активность',
    `/top <n> – топ N активных пользователей за сегодня (по умолчанию 5)${activityLabel}`,
    `/talkers <n> [period] – топ болтунов по словам и словам/сообщение${activityLabel}`,
    `/activity_week – график активности за неделю${activityLabel}`,
    `/activity_month – график активности за последние 30 дней${activityLabel}`,
    `/activity_users_week – активность по пользователям за неделю${activityLabel}`,
    `/activity_users_month – активность по пользователям за последние 30 дней${activityLabel}`,
    `/activity chart <period> – активность чата за период${activityLabel}`,
    `/activity users <period> – активность пользователей за период${activityLabel}`,
    `/activity_hours <period> – средняя активность по часам суток${activityLabel}`,
    'period: week | month | 2m | 14d | 8w | prev_week | prev_month | YYYY-MM-DD YYYY-MM-DD',
    '',
    'Мат',
    `/profanity_top [n] [period] – топ N матершинников${profanityLabel}`,
    `/profanity_words [n] [period] – топ N матерных слов${profanityLabel}`,
    `/my_profanity [period] – ваша статистика мата${profanityLabel}`,
    `/profanity_chart_week – график мата за неделю${profanityLabel}`,
    `/profanity_chart_month – график мата за месяц${profanityLabel}`,
    `/profanity_rate [n] [period] – график доли мата среди всех слов${profanityLabel}`,
    'period: today | week | month',
    '',
    'УК РФ',
    `/criminal_stats [period] – статистика нарушений УК РФ${criminalLabel}`,
    `/my_criminal [period] – ваша статистика нарушений УК РФ${criminalLabel}`,
    `/criminal_top [n] [period] – топ N нарушителей УК РФ${criminalLabel}`,
    `/criminal_backfill [n|today|week|month] – админский replay последних сообщений${criminalLabel}`,
    'period: today | week | month',
    '',
    'Данные',
    '/forget_chat – удалить сообщения, статистику и достижения этого чата ' +
      '(админ группы или владелец лички; настройки анализов и доступа к дашборду ' +
      'сохраняются, настройки уведомлений удаляются)',
    '',
    '/help – показать эту справку',
  ].join('\n');
}

export function getTextMessage(update: any) {
  const msg = update.message;
  if (!msg || (!msg.text && !msg.voice && !msg.video_note)) return null;
  if (msg.from?.is_bot) return null;
  if (isForwardedMessage(msg)) return null;
  return msg;
}

/** Media that never contributes words, even when Telegram attaches a caption. */
const ZERO_WORD_MEDIA_FIELDS = [
  'sticker', 'voice', 'video_note', 'poll', 'location', 'venue', 'contact', 'dice',
] as const;

export interface MessageActivity {
  /** Non-empty text for words and history: message text or a media caption. */
  text?: string;
  /** True when the message carries non-text content (photo, sticker, voice, …). */
  media: boolean;
  /** Breakdown kind for `stats_daily_media_kind`; null for plain text messages. */
  mediaKind: MediaKind | null;
  words: number;
}

/**
 * Classifies a Telegram message for activity counters. Bots, reposts and
 * service messages are not counted. Text and media messages are; captions count
 * as words for photo/video/GIF/document/audio, while stickers, voice and video
 * notes (even with a caption), polls, locations and contacts contribute no words.
 */
export function classifyMessageActivity(msg: any): MessageActivity | null {
  if (!msg || msg.from?.is_bot || isForwardedMessage(msg)) return null;
  const text = typeof msg.text === 'string' && msg.text.length > 0 ? msg.text : undefined;
  const caption = typeof msg.caption === 'string' && msg.caption.length > 0 ? msg.caption : undefined;
  // Telegram only attaches captions to media; a caption without a known media
  // field still counts as media so it always gets a breakdown kind.
  const mediaKind = mediaKindOf(msg) ?? (caption !== undefined ? 'other' : null);
  if (!text && !caption && !mediaKind) return null;
  const content = text ?? caption;
  const wordless = ZERO_WORD_MEDIA_FIELDS.some((field) => msg[field] !== undefined && msg[field] !== null);
  return {
    ...(content !== undefined ? { text: content } : {}),
    media: mediaKind !== null,
    mediaKind,
    words: wordless ? 0 : countWords(content),
  };
}

/**
 * Detects Telegram reposts/forwards so reposted text is not counted as user activity.
 */
export function isForwardedMessage(msg: any): boolean {
  return Boolean(
    msg?.forward_origin ||
    msg?.forward_from ||
    msg?.forward_from_chat ||
    msg?.forward_sender_name ||
    msg?.forward_date ||
    msg?.is_automatic_forward
  );
}

/** Handles analytics for new forwards before the normal message filter discards them. */
export async function recordForwardedUpdate(update: unknown, env: Env): Promise<boolean> {
  const message = (update as { message?: ForwardMessage } | null)?.message;
  if (!isFeatureEnabled(env.ENABLE_ACTIVITY_TRACKING) || !message || !isForwardedMessage(message)) {
    return true;
  }

  try {
    await insertForward(env.DB, message);
    return true;
  } catch {
    Logger.error('Failed to record forward statistics', { op: 'insertForward' });
    return false;
  }
}

export function countWords(text: string | undefined): number {
  if (!text) return 0;
  const textWithoutUrls = text.replace(/\b(?:https?:\/\/|www\.)\S+/giu, ' ');
  return textWithoutUrls.trim().match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

function extractReplyContext(msg: any): MessageReplyContext | undefined {
  const reply = msg?.reply_to_message;
  if (!reply || typeof reply !== 'object') return undefined;

  const messageId = Number.isInteger(reply.message_id) ? reply.message_id : undefined;
  const userId = Number.isInteger(reply.from?.id) ? reply.from.id : undefined;
  const username = typeof reply.from?.username === 'string'
    ? reply.from.username
    : userId !== undefined
      ? `id${userId}`
      : undefined;
  const text = typeof reply.text === 'string'
    ? reply.text
    : typeof reply.caption === 'string'
      ? reply.caption
      : undefined;
  const ts = Number.isInteger(reply.date) ? reply.date : undefined;

  if (messageId === undefined && userId === undefined && text === undefined && ts === undefined) {
    return undefined;
  }

  return { messageId, userId, username, text, ts };
}

/** Whether profanity analysis will actually run for this message. */
function profanityAnalysisEnabledFor(env: Env, msg: any): boolean {
  const enabled = runsSeparateProfanityAnalysis(env);
  return enabled && !!msg?.text && !msg.text.startsWith('/') && !isTestEnvironment(env);
}

/** Whether criminal analysis will actually run for this message. */
function criminalAnalysisEnabledFor(env: Env, msg: any): boolean {
  const enabled = env.ENABLE_CRIMINAL_ANALYSIS !== 'false' && env.ENABLE_CRIMINAL_ANALYSIS !== false;
  return enabled && !!msg?.text && !msg.text.startsWith('/') && !isTestEnvironment(env);
}

async function saveHistory(env: Env, stored: StoredMessage) {
  const { chat: chatId, ts } = stored;
  Logger.debug(env, 'recordMessage: saving message', {
    op: 'recordMessage',
  });

  // Save to optimized daily block structure.
  // The exact summary-E2E mock token bypasses the DayBlock Durable Object
  // (its namespace returns plain text) and persists through the individual
  // msg: KV path, which summary fetches can read. Other test sentinels must
  // keep the normal DayBlock-first path.
  const key = `msg:${chatId}:${ts}:${stored.messageId}`;
  const configuredDays = Number(env.RAW_MESSAGE_RETENTION_DAYS ?? 7);
  const retentionDays = Number.isFinite(configuredDays) && configuredDays > 0 ? Math.ceil(configuredDays) : 7;
  const expiration = ts + retentionDays * DAY;
  const dayStart = Number.isInteger(ts)
    ? Date.parse(`${new Date(ts * 1000).toISOString().slice(0, 10)}T00:00:00.000Z`)
    : NaN;
  const rawExpired = !Number.isFinite(dayStart) ||
    dayStart + retentionDays * DAY * 1000 <= Date.now() + 60_000;
  if (env.RAW_MESSAGE_STORAGE_MODE === 'stats_only') {
    Logger.debug(env, 'recordMessage: raw history storage disabled');
  } else if (rawExpired) {
    // Delayed updates must not resurrect already-expired messages in any store.
    Logger.debug(env, 'recordMessage: raw message already expired');
  } else if (env.TOKEN === 'test-token') {
    try {
      await env.HISTORY.put(key, JSON.stringify(stored), {
        expiration,
      });
      Logger.debug(env, 'recordMessage: individual save successful (test env)', { op: 'fallback' });
    } catch {
      Logger.error('recordMessage: individual save failed', {
        op: 'fallback',
        errorClass: 'Error',
      });
    }
  } else {
    try {
      const { addMessageToDayBlock } = await import('../features/history/history-optimized');
      await addMessageToDayBlock(env, stored);
      Logger.debug(env, 'recordMessage: day block save successful', {
        chatId,
        date: new Date(ts * 1000).toISOString().slice(0, 10)
      });
    } catch {
      Logger.error('recordMessage: day block save failed', {
        op: 'dayBlock',
        errorClass: 'Error',
      });

      // Fallback to individual message storage for reliability
      try {
        await env.HISTORY.put(key, JSON.stringify(stored), {
          expiration,
        });
        Logger.debug(env, 'recordMessage: fallback individual save successful', { op: 'fallback' });
      } catch {
        Logger.error('recordMessage: both storage methods failed', {
          op: 'fallback',
          errorClass: 'Error',
        });
      }
    }
  }
}

export async function recordMessage(msg: any, env: Env, ctx?: ExecutionContext) {
  const activity = classifyMessageActivity(msg);
  if (!activity) {
    Logger.debug(env, 'recordMessage: no countable message, skipping');
    return;
  }
  const chatId = msg.chat.id;
  const userId = msg.from?.id || 0;
  const username = msg.from?.username || `id${userId}`;
  const ts = msg.date;
  const wordCount = activity.words;
  const mediaCount = activity.media ? 1 : 0;
  const voiceCount = msg.voice ? 1 : 0;
  const voiceDurationSeconds = Number.isInteger(msg.voice?.duration) ? msg.voice.duration : 0;
  const videoNoteCount = msg.video_note ? 1 : 0;
  const videoNoteDurationSeconds = Number.isInteger(msg.video_note?.duration)
    ? msg.video_note.duration
    : 0;
  if (env.RAW_MESSAGE_STORAGE_MODE === 'unconfigured') return;
  // Metadata is best-effort and independent of history and counters.
  const metadata = saveAdminChatMeta(env, msg.chat, ts);
  if (ctx) ctx.waitUntil(metadata);
  const stored = {
    chat: chatId,
    user: userId,
    username,
    text: activity.text ?? '',
    ts,
    messageId: msg.message_id,
    replyTo: extractReplyContext(msg),
  };

  // Media without a caption has no text to summarize: count it, but keep empty
  // entries out of history. Commands can store their history while counters are
  // updated; join before dispatch so summaries and erasure still see the write.
  const historyStarted = Date.now();
  const history = activity.text !== undefined
    ? saveHistory(env, stored).finally(() => {
      recordCommandStorageTiming(env, { historyMs: Date.now() - historyStarted });
    })
    : null;
  const overlap = Boolean(history && activity.text?.startsWith('/'));
  if (history && !overlap) await history;

  // Check for ENABLE_ACTIVITY_TRACKING flag (default to true)
  const activityTrackingEnabled = env.ENABLE_ACTIVITY_TRACKING !== 'false' && env.ENABLE_ACTIVITY_TRACKING !== false;
  let sequence: number | undefined;
  let generation: string | undefined;

  if (activityTrackingEnabled) {
    const countersStarted = Date.now();
    const day = new Date(ts * 1000).toISOString().slice(0, 10);
    const id = env.COUNTERS_DO.idFromName(String(chatId));
    let profileConfirmed = false;

    try {
      const res = await env.COUNTERS_DO.get(id).fetch('https://do/inc', {
        method: 'POST',
        body: JSON.stringify({
          chatId,
          userId,
          username,
          day,
          messageId: msg.message_id,
          hour: new Date(ts * 1000).getUTCHours(),
          wordCount,
          mediaCount,
          ...(activity.mediaKind ? { mediaKind: activity.mediaKind } : {}),
          voiceCount,
          voiceDurationSeconds,
          videoNoteCount,
          videoNoteDurationSeconds,
          ts,
        }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '[no-body]');
        Logger.error('recordMessage: counter update returned non-OK status', {
          op: 'counterUpdate',
          errorClass: 'Error',
          status: res.status,
        });
      } else {
        // Try to parse JSON with detailed counts (new DO version)
        let parsed: any = null;
        let rawText: string | null = null;
        try {
          parsed = await res.json();
        } catch {
          // Fallback for legacy plain-text 'ok'
          rawText = await res.text().catch(() => null);
        }

        if (parsed && typeof parsed === 'object') {
          generation = typeof parsed.generation === 'string' ? parsed.generation : undefined;
          sequence = Number.isInteger(parsed.sequence) ? parsed.sequence : undefined;
          profileConfirmed = parsed.profileWritten === true;
          if (typeof parsed.d1Ms === 'number' && Number.isFinite(parsed.d1Ms) && parsed.d1Ms >= 0) {
            recordCommandStorageTiming(env, { d1Ms: parsed.d1Ms });
          }
          Logger.log('recordMessage: counter update successful (verified)', {
            op: 'counterUpdate',
          });
        } else {
          Logger.debug(env, 'recordMessage: counter update successful (legacy DO response)', {
            op: 'counterUpdate',
          });
        }
      }
    } catch {
      Logger.error('recordMessage: counter update failed', {
        op: 'counterUpdate',
        errorClass: 'Error'
      });
    }
    recordCommandStorageTiming(env, { countersDoMs: Date.now() - countersStarted });
    // CountersDO writes the profile in its aggregate batch, which can fail while
    // the increment itself still returns 200. Only skip the directory fallback
    // when the response explicitly confirms the profile write.
    if (!profileConfirmed) {
      try {
        await recordKnownChatUsers(env.DB, { message: msg }, false);
      } catch {
        Logger.warn('recordMessage: directory profile fallback failed', {
          op: 'recordKnownChatUsers',
          errorClass: 'Error',
        });
      }
    }

  } else {
    Logger.debug(env, 'Skipping activity tracking (ENABLE_ACTIVITY_TRACKING is false)', {
      op: 'activitySkip',
    });
  }

  if (history && overlap) await history;
  if (!ctx) await metadata;

  // Define day for analysis usage if not already defined (in case activity tracking was skipped)
  const day = new Date(ts * 1000).toISOString().slice(0, 10);

  // Schedule profanity analysis in background (fire-and-forget)
  // Only for text messages that are not commands and not in test environment
  Logger.log('PROFANITY ANALYSIS CHECK', {
    op: 'profanityCheck',
  });

  // Instance policy first, then the chat's own switches (they can only narrow it).
  // Profanity counted by the criminal prefilter needs no separate AI analysis.
  const instanceProfanityEnabled = runsSeparateProfanityAnalysis(env);
  const instanceCriminalEnabled = env.ENABLE_CRIMINAL_ANALYSIS !== 'false' && env.ENABLE_CRIMINAL_ANALYSIS !== false;
  const analysableText = Boolean(msg.text) && !msg.text.startsWith('/');
  const chatSettings = analysableText && (instanceProfanityEnabled || instanceCriminalEnabled)
    ? await readChatSettings(env, chatId)
    : null;
  const profanityAnalysisEnabled = instanceProfanityEnabled && chatSettings?.profanityEnabled === true;

  if (profanityAnalysisEnabled && msg.text && !msg.text.startsWith('/') && !isTestEnvironment(env)) {
    Logger.debug(env, 'Scheduling profanity analysis for message', { op: 'profanitySchedule' });

    // Fire-and-forget: don't await this; lifecycle-safe via ctx.waitUntil
    const profanityPromise = analyzeProfanityAsync(msg, env, chatId, userId, username, day, sequence, generation).catch(() => {
      // already handled inside analyzeProfanityAsync terminal failed ack; no payload logging
    });
    if (ctx) ctx.waitUntil(profanityPromise); else void profanityPromise;
  } else {
    Logger.debug(env, 'Skipping profanity analysis', {
      reason: !profanityAnalysisEnabled ? 'disabled-by-config' : !msg.text ? 'no-text' : 'test-environment',
      op: 'profanitySkip',
    });
    if (sequence !== undefined) {
      const p = sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'profanity', 'skipped');
      if (ctx) ctx.waitUntil(p); else void p;
    }
  }

  // Schedule criminal code analysis in background (fire-and-forget)
  Logger.log('CRIMINAL CODE ANALYSIS CHECK', { op: 'criminalCheck' });

  const criminalAnalysisEnabled = instanceCriminalEnabled && chatSettings?.criminalEnabled === true;

  if (criminalAnalysisEnabled && msg.text && !msg.text.startsWith('/') && !isTestEnvironment(env)) {
    Logger.debug(env, 'Scheduling criminal code analysis for message', { op: 'criminalSchedule' });

    // Fire-and-forget: don't await this; lifecycle-safe via ctx.waitUntil
    const criminalPromise = analyzeCriminalCodeAsync(msg, env, chatId, userId, username, day, sequence, generation).catch(() => undefined);
    if (ctx) ctx.waitUntil(criminalPromise); else void criminalPromise;
  } else {
    Logger.debug(env, 'Skipping criminal code analysis', { op: 'criminalSkip' });
    if (sequence !== undefined) {
      const p = sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'criminal', 'skipped');
      if (ctx) ctx.waitUntil(p); else void p;
    }
  }
}

async function analyzeProfanityAsync(
  msg: any,
  env: Env,
  chatId: number,
  userId: number,
  username: string,
  day: string,
  sequence?: number,
  generation?: string
): Promise<void> {
  Logger.log('PROFANITY ANALYSIS FUNCTION STARTED', { op: 'profanityStart' });

  const startTime = Date.now();
  const timings: Record<string, number> = {};

  // КРИТИЧЕСКАЯ ПРОВЕРКА: команды НЕ должны попадать сюда!
  if (msg.text?.startsWith('/')) {
    Logger.error('CRITICAL: Command reached profanity analysis - this should never happen!', {
      op: 'profanityCommand',
      errorClass: 'Error',
    });
    if (sequence !== undefined) {
      await sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'profanity', 'skipped');
    }
    return; // Немедленный выход для команд
  }

  try {
    Logger.debug(env, 'Profanity analysis: starting background processing', { op: 'profanity' });

    // Create AI provider and profanity analyzer
    const providerStart = Date.now();
    const aiProvider = ProviderFactory.createProvider(env, 'profanity');
    const profanityAnalyzer = new ProfanityAnalyzer(aiProvider);
    timings.providerCreation = Date.now() - providerStart;

    // Analyze message for profanity
    const analysisStart = Date.now();
    const profanityResult = await profanityAnalyzer.analyzeMessage(msg.text, env);
    timings.analysis = Date.now() - analysisStart;

    // If profanity was found, update counters
    if (profanityResult.totalCount > 0) {
      Logger.log('Profanity detection: words found, processing for counter update', { op: 'profanityFound' });

      // Group by the normalized word form that appeared in the message.
      const groupingStart = Date.now();
      const wordCounts = new Map<string, number>();
      for (const word of profanityResult.words) {
        const currentCount = wordCounts.get(word.word) || 0;
        wordCounts.set(word.word, currentCount + word.positions.length);
      }

      // Convert to array format expected by Counters DO
      const words = Array.from(wordCounts.entries()).map(([word, count]) => ({
        word,
        count
      }));
      timings.wordGrouping = Date.now() - groupingStart;

      // Update profanity counters
      const counterUpdateStart = Date.now();
      const id = env.COUNTERS_DO.idFromName(String(chatId));
      const response = await env.COUNTERS_DO.get(id).fetch('https://do/profanity', {
        method: 'POST',
        body: JSON.stringify({
          chatId,
          userId,
          username,
          day,
          count: profanityResult.totalCount,
          words,
          sequence,
          generation,
          messageId: msg.message_id,
        }),
      });
      timings.counterUpdate = Date.now() - counterUpdateStart;

      if (!response.ok) {
        const responseText = await response.text().catch(() => 'Unable to read response');
        throw new Error(`Counter update failed with status: ${response.status}, response: ${responseText}`);
      }
      // Success: no PII logging
    } else {
      if (sequence !== undefined) {
        await sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'profanity', 'zero');
      }
    }
  } catch {
    if (sequence !== undefined) {
      await sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'profanity', 'failed');
    }

    // Log error but don't throw - profanity analysis failures shouldn't break message processing
    Logger.error('Profanity analysis: background processing failed', {
      op: 'profanity',
      errorClass: 'Error',
      errorCode: 'PROFANITY_FAILED',
    });
  }
}

function determineBackgroundErrorPhase(timings: Record<string, number>): string {
  if (timings.counterUpdate) return 'counter-update';
  if (timings.wordGrouping) return 'word-grouping';
  if (timings.analysis) return 'analysis';
  if (timings.providerCreation) return 'provider-creation';
  return 'initialization';
}

async function analyzeCriminalCodeAsync(
  msg: any,
  env: Env,
  chatId: number,
  userId: number,
  username: string,
  day: string,
  sequence?: number,
  generation?: string
): Promise<void> {
  Logger.log('CRIMINAL CODE ANALYSIS FUNCTION STARTED', { op: 'criminalStart' });

  const startTime = Date.now();

  // КРИТИЧЕСКАЯ ПРОВЕРКА: команды НЕ должны попадать сюда!
  if (msg.text?.startsWith('/')) {
    Logger.error('CRITICAL: Command reached criminal code analysis - this should never happen!', {
      op: 'criminalCommand',
      errorClass: 'Error',
    });
    if (sequence !== undefined) {
      await sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'criminal', 'skipped');
    }
    return; // Немедленный выход для команд
  }

  try {
    const analyzerId = env.CRIMINAL_CODE_ANALYZER_DO.idFromName(String(chatId));
    const analyzer = env.CRIMINAL_CODE_ANALYZER_DO.get(analyzerId);

    // Enqueue contextual analysis. The Durable Object owns batching, rate gates,
    // context building, persistence, and admin-only reporting.
    const analysisStart = Date.now();
    const response = await analyzer.fetch('https://do/enqueue', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        text: msg.text,
        chatId,
        userId,
        messageId: msg.message_id,
        username,
        replyTo: extractReplyContext(msg),
        day,
        ts: msg.date,
        sequence,
        generation,
        enqueueOnly: true
      })
    });
    const analysisTime = Date.now() - analysisStart;

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unable to read response');
      throw new Error(`Criminal code analysis failed with status: ${response.status}, response: ${errorText}`);
    }
    // queued vs not queued is handled inside DO with privacy-safe logs; no additional PII here
  } catch {
    if (sequence !== undefined) {
      await sendProgressAck(env, { chatId, day, messageId: msg.message_id, sequence, generation }, 'criminal', 'failed');
    }

    // Log error but don't throw - criminal code analysis failures shouldn't break message processing
    Logger.error('Criminal code analysis: background processing failed', {
      op: 'criminalEnqueue',
      errorClass: 'Error',
      errorCode: 'CRIMINAL_ENQUEUE_FAILED',
    });
  }
}

async function addressedToBot(env: Env, text: string): Promise<boolean> {
  const target = /^\/\w+@(\w+)/.exec(text.trim())?.[1];
  if (!target) return false;
  // Dry runs make no Telegram calls, so only a configured username can match there.
  if (env.DRY_RUN && !env.TELEGRAM_BOT_USERNAME) return false;
  try {
    return target.toLowerCase() === (await botUsername(env)).toLowerCase();
  } catch {
    return false;
  }
}

export async function handleUpdate(msg: any, env: Env, origin?: string) {
  if (!msg?.text) return;
  const chatId = msg.chat.id;
  const ts = msg.date;
  const day = new Date(ts * 1000).toISOString().slice(0, 10);
  const command = parseActivityCommand(msg.text);
  const summaryCommands = ['/summary', '/summary_last'];
  const activityCommands = ['/top', '/talkers', '/top_talkers', '/activity_week',
    '/activity_month', '/activity_users_week', '/activity_users_month', '/activity_hours', '/activity'];
  const profanityCommands = ['/profanity_top', '/profanity_words', '/my_profanity',
    '/profanity_chart_week', '/profanity_chart_month', '/profanity_rate', '/profanity_rate_chart'];
  const criminalCommands = ['/criminal_stats', '/my_criminal', '/criminal_top', '/criminal_backfill'];
  if (summaryCommands.includes(command.name) &&
      (env.ENABLE_SUMMARY === false || env.ENABLE_SUMMARY === 'false' ||
       env.RAW_MESSAGE_STORAGE_MODE === 'stats_only')) {
    await sendMessage(env, chatId, 'AI-сводки отключены в настройках бота');
    return;
  }
  if (activityCommands.includes(command.name) &&
      (env.ENABLE_ACTIVITY_TRACKING === false || env.ENABLE_ACTIVITY_TRACKING === 'false')) {
    await sendMessage(env, chatId, 'Статистика активности отключена в настройках бота');
    return;
  }
  if (profanityCommands.includes(command.name) &&
      (env.ENABLE_PROFANITY_ANALYSIS === false || env.ENABLE_PROFANITY_ANALYSIS === 'false')) {
    await sendMessage(env, chatId, 'Анализ мата отключён в настройках бота');
    return;
  }
  if (criminalCommands.includes(command.name) &&
      (env.ENABLE_CRIMINAL_ANALYSIS === false || env.ENABLE_CRIMINAL_ANALYSIS === 'false' ||
       env.RAW_MESSAGE_STORAGE_MODE === 'stats_only')) {
    await sendMessage(env, chatId, 'Уголовный анализ отключён в настройках бота');
    return;
  }
  if (command.name === '/dashboard') {
    await sendDashboardLink(env, chatId, resolveDashboardUrl(env, origin));
    await ensureDashboardCommand(env);
    return;
  }
  if (command.name === '/start') {
    const privateChat = msg.chat?.type === 'private';
    // In a group, a bare /start may be meant for another bot: answer only when addressed to us.
    if (!privateChat && !(await addressedToBot(env, msg.text))) return;
    await recordStartSource(env, chatId, msg.text, ts);
    await sendWelcome(env, chatId, resolveDashboardUrl(env, origin), privateChat);
    await ensureDashboardCommand(env);
    await ensureBotProfileOnce(env);
    return;
  }
  if (command.name === '/summary_last') {
    const n = parseInt(msg.text.split(' ')[1] || '100', 10);
    const count = Math.min(n, MAX_LAST_MESSAGES);
    await summariseChatMessages(env, chatId, count);
  } else if (command.name === '/summary') {
    const d = parseInt(msg.text.split(' ')[1] || '1');
    await summariseChat(env, chatId, d);
  } else if (command.name === '/top') {
    const n = parseInt(msg.text.split(' ')[1] || '5');
    await topChat(env, chatId, n, day);
  } else if (command.name === '/talkers' || command.name === '/top_talkers') {
    const requestedCount = parseInt(command.args[0] || '', 10);
    const hasCount = Number.isFinite(requestedCount);
    const count = hasCount ? Math.min(Math.max(requestedCount, 1), 20) : 10;
    const periodArgs = hasCount ? command.args.slice(1) : command.args;
    await topTalkers(
      env,
      chatId,
      count,
      periodArgs.length > 0 ? periodArgs : ['week'],
    );
  } else if (command.name === '/profanity_top') {
    const requestedCount = parseInt(command.args[0] || '', 10);
    const hasCount = Number.isFinite(requestedCount);
    const count = hasCount ? Math.min(Math.max(requestedCount, 1), 20) : 10;
    const period = hasCount ? command.args[1] : command.args[0];
    await profanityTopUsers(
      env,
      chatId,
      count,
      ['today', 'week', 'month'].includes(period) ? period : 'today',
    );
  } else if (command.name === '/profanity_words') {
    const requestedCount = parseInt(command.args[0] || '', 10);
    const hasCount = Number.isFinite(requestedCount);
    const count = hasCount ? Math.min(Math.max(requestedCount, 1), 20) : 10;
    const period = hasCount ? command.args[1] : command.args[0];
    await profanityWordsStats(
      env,
      chatId,
      count,
      ['today', 'week', 'month'].includes(period) ? period : 'today',
    );
  } else if (command.name === '/my_profanity') {
    const parts = msg.text.split(/\s+/);
    const period = ['today', 'week', 'month'].includes(parts[1]) ? parts[1] : undefined;
    const userId = msg.from?.id || 0;
    const privately = await personalAnswerTarget(env, msg);
    if (privately) await myProfanityStats(env, chatId, userId, period, privately);
    else await myProfanityStats(env, chatId, userId, period);
    if (msg.chat?.type !== 'private') await ensureCommandMenuOnce(env);
  } else if (command.name === '/profanity_chart_week') {
    await profanityChart(env, chatId, 'week');
  } else if (command.name === '/profanity_chart_month') {
    await profanityChart(env, chatId, 'month');
  } else if (command.name === '/profanity_rate' || command.name === '/profanity_rate_chart') {
    const requestedCount = parseInt(command.args[0] || '', 10);
    const hasCount = Number.isFinite(requestedCount);
    const count = hasCount ? Math.min(Math.max(requestedCount, 1), 20) : 10;
    const period = hasCount ? command.args[1] : command.args[0];
    await profanityRateChart(
      env,
      chatId,
      count,
      ['today', 'week', 'month'].includes(period) ? period : 'week',
    );
  } else if (command.name === '/profanity_reset') {
    if (!(await ensureCanResetChatStats(env, msg))) return;
    await resetProfanityCounters(env, chatId);
    await sendMessage(env, chatId, 'Счетчики матерной лексики сброшены');
  } else if (command.name === '/reset') {
    if (!(await ensureCanResetChatStats(env, msg))) return;
    await resetCounters(env, chatId);
    await sendMessage(env, chatId, 'Counters reset');
  } else if (command.name === '/activity_week') {
    await activityChart(env, chatId, ['week']);
    await activityByUser(env, chatId, ['week']);
  } else if (command.name === '/activity_month') {
    await activityChart(env, chatId, ['month']);
    await activityByUser(env, chatId, ['month']);
  } else if (command.name === '/activity_users_week') {
    await activityByUser(env, chatId, ['week']);
  } else if (command.name === '/activity_users_month') {
    await activityByUser(env, chatId, ['month']);
  } else if (command.name === '/activity_hours') {
    await activityHours(env, chatId, command.args.length > 0 ? command.args : ['week']);
  } else if (command.name === '/activity') {
    const sub = command.args[0] || 'chart';
    const periodArgs = command.args.slice(1);
    if (sub === 'users') {
      await activityByUser(env, chatId, periodArgs.length > 0 ? periodArgs : ['week']);
    } else if (sub === 'hours') {
      await activityHours(env, chatId, periodArgs.length > 0 ? periodArgs : ['week']);
    } else {
      const args = sub === 'chart' ? periodArgs : command.args;
      await activityChart(env, chatId, args.length > 0 ? args : ['week']);
    }
  } else if (command.name === '/criminal_stats') {
    const args = msg.text.split(' ');
    const period = args[1] || 'today';
    await criminalCodeStats(env, chatId, period);
  } else if (command.name === '/my_criminal') {
    const args = msg.text.split(' ');
    const period = args[1];
    const userId = msg.from?.id || 0;
    const privately = await personalAnswerTarget(env, msg);
    if (privately) await myCriminalStats(env, chatId, userId, period, privately);
    else await myCriminalStats(env, chatId, userId, period);
    if (msg.chat?.type !== 'private') await ensureCommandMenuOnce(env);
  } else if (command.name === '/criminal_top') {
    const args = msg.text.split(' ');
    const count = parseInt(args[1]) || 5;
    const period = args[2] || 'today';
    await criminalTopUsers(env, chatId, count, period);
  } else if (command.name === '/criminal_backfill') {
    await handleCriminalBackfillCommand(env, msg, command.args);
  } else if (command.name === '/criminal_reset') {
    if (!(await ensureCanResetChatStats(env, msg))) return;
    await resetCriminalCounters(env, chatId);
    await sendMessage(env, chatId, 'Счетчики нарушений УК РФ сброшены');
  } else if (command.name === '/forget_chat') {
    await handleForgetChatCommand(env, msg, command.args);
  } else if (command.name === '/help') {
    await sendMessage(env, chatId, buildHelpText(env));
  }
  // Note: Background analysis (profanity and criminal code) is handled in recordMessage function
}

async function handleCriminalBackfillCommand(env: Env, msg: any, args: string[]): Promise<void> {
  const userId = msg.from?.id || 0;
  const adminId = parseInt(env.ADMIN_USER_ID || '0', 10);
  const isPrivateChat = msg.chat?.type === 'private';
  if ((adminId && userId !== adminId) || (!adminId && !isPrivateChat)) {
    await sendMessage(env, msg.chat.id, 'Эта команда доступна только администратору или в личке с ботом');
    return;
  }

  const chatId = msg.chat.id;
  const now = Math.floor(Date.now() / 1000);
  const requested = args[0] || 'today';
  const numericLimit = parseInt(requested, 10);
  const maxMessages = Math.min(Math.max(Number.isFinite(numericLimit) ? numericLimit : 100, 1), 250);
  const rangeStart = getCriminalBackfillRangeStart(requested, now);

  const { fetchMessagesOptimized } = await import('../features/history/history-optimized');
  const messages = await fetchMessagesOptimized(env, chatId, rangeStart, now);
  const candidates = messages
    .filter(message => Boolean(message.text) && !message.text!.startsWith('/'))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, maxMessages)
    .reverse();

  if (candidates.length === 0) {
    await sendMessage(env, chatId, 'Не нашел сохраненных текстовых сообщений для replay');
    return;
  }

  const analyzerId = env.CRIMINAL_CODE_ANALYZER_DO.idFromName(String(chatId));
  const analyzer = env.CRIMINAL_CODE_ANALYZER_DO.get(analyzerId);
  let queued = 0;
  let skipped = 0;

  for (const message of candidates) {
    const response = await analyzer.fetch('https://do/enqueue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: message.text,
        chatId,
        userId: message.user,
        messageId: message.messageId,
        username: message.username,
        replyTo: message.replyTo,
        day: new Date(message.ts * 1000).toISOString().slice(0, 10),
        ts: message.ts,
        enqueueOnly: true,
      }),
    });

    if (!response.ok) {
      skipped++;
      continue;
    }

    const result: any = await response.json().catch(() => null);
    if (result?.queued) {
      queued++;
    } else {
      skipped++;
    }
  }

  await sendMessage(
    env,
    chatId,
    [
      'Criminal backfill запущен',
      `Кандидатов: ${candidates.length}`,
      `Поставлено в очередь: ${queued}`,
      `Пропущено: ${skipped}`,
      'Результаты появятся после обработки очереди; cap сейчас ограничивает до 250 анализов в день.',
    ].join('\n')
  );
}

function getCriminalBackfillRangeStart(requested: string, now: number): number {
  if (requested === 'week') {
    return now - 7 * DAY;
  }
  if (requested === 'month') {
    return now - 30 * DAY;
  }
  return now - DAY;
}

/**
 * Reset commands wipe stats for the whole chat, so in groups only chat admins
 * (or an anonymous admin posting as the group itself) may run them.
 */
async function ensureCanResetChatStats(env: Env, msg: any): Promise<boolean> {
  const chatId = msg.chat.id;
  if (chatId > 0) {
    return true;
  }

  // Anonymous admins post on behalf of the group; only admins can do that.
  if (msg.sender_chat?.id === chatId) {
    return true;
  }

  const userId = msg.from?.id;
  let allowed = false;
  if (typeof userId === 'number' && Number.isFinite(userId)) {
    try {
      allowed = await isTelegramUserChatAdmin(env, chatId, userId);
    } catch (error) {
      Logger.warn('Chat admin check failed, denying stats reset', {
        chatId,
        // Name only: fetch errors may embed the getChatMember URL with the bot token.
        errorName: error instanceof Error ? error.name : typeof error,
      });
      allowed = false;
    }
  }

  if (!allowed) {
    await sendMessage(env, chatId, 'Сбросить статистику могут только администраторы чата');
  }
  return allowed;
}
