import {
  beginCommandHandler,
  beginCommand,
  commandMetrics,
  endCommandHandler,
  profileCommandStorage,
} from './core/command-metrics';
import { sendQueuedWrappedAnnouncements } from './features/wrapped/announcements';
import { runWrappedSnapshots } from './features/wrapped/snapshots';
import { Env } from "./core/env";
import { dailySummary } from "./features/stats/stats";
import { summariseChat, summariseChatMessages } from "./features/summary/summary";
import {
  topChat,
  profanityTopUsers,
  profanityWordsStats,
  myProfanityStats,
  profanityChart,
  activityChart,
  activityByUser,
  criminalCodeStats,
  criminalTopUsers,
  myCriminalStats,
  cleanupOldData
} from "./features/stats/stats";
import {
  classifyMessageActivity,
  getTextMessage,
  handleUpdate,
  recordForwardedUpdate,
  recordMessage,
} from "./api/update";
import { handleAchievementUpdate, isAchievementCommand } from "./features/achievements/telegram";
import { incomingEphemeralId } from "./core/ephemeral";
import { badgePoster } from "./features/achievements/badge-art-generated";
import { socialAvailable } from "./features/achievements/settings";
import { observeConversationMessage, pruneConversationEvidence } from "./features/achievements/social";
import { observeAchievementActivity, replyWithComebackCard } from "./features/achievements/comeback";
import { announceBadges } from "./features/achievements/announce";
import { ACHIEVEMENT_CRON, runAchievementJobs } from "./features/achievements/jobs";
import { handleAdminRequest } from "./api/admin";
import { recordBotMembership } from "./api/admin-installations";
import { recordKnownChatUsers } from "./features/stats/known-chat-users";
import { ensureStatsTrackingActivation } from "./features/stats/stats-tracking";
import { telegramLoginConfig, telegramLoginSession } from "./api/telegram-oidc";
import { CountersDO } from "./durable-objects/counters-do";
import { DayBlockManager } from "./durable-objects/day-block-manager";
import { CriminalCodeAnalyzerDO } from "./durable-objects/criminal-code-analyzer-do";
import { ProviderInitializer } from "./core/providers/provider-init";
import { Logger } from "./core/logger";
import { withRuntimeSettings } from "./core/runtime-settings";
import { getWebhookSecret } from "./core/webhook-secret";
import { continueChatErasures } from "./features/privacy/chat-erasure";
import { installLogRedaction } from "./core/log-redaction";
import { migrateLegacyWebhook } from "./api/setup-webhook";
import { telegramApi } from "./api/setup";
import {
  BACKFILL_CRON,
  DAILY_SUMMARY_CRON,
  backfillErrorInfo,
  runDailyAggregateBackfill,
} from "./features/stats/daily-backfill";
import { handleLegalRagIngestBatch, handleLegalRagSearch } from "./features/legal-rag/ingest";
import { pruneDashboardUsage } from "./api/dashboard-usage";
import { TELEMETRY_PATH, handleTelemetryPing, sendTelemetryPing } from "./features/telemetry/telemetry";
import type {
  ExecutionContext,
  ScheduledEvent,
} from "@cloudflare/workers-types";

// Workers Logs must never receive message text, raw IDs or secrets (#174).
installLogRedaction();

const ADMIN_UNAVAILABLE_ERROR_CODE = "ADMIN_UNAVAILABLE";

function constantTimeEqual(left: string | null, right: string | null): boolean {
  const a = left || "";
  const b = right || "";
  let diff = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return diff === 0;
}

function describeError(error: unknown): { name: string } {
  if (error instanceof Error) {
    return { name: error.name || "Error" };
  }
  return { name: typeof error === "string" ? "Error" : "UnknownError" };
}

function adminUnavailableResponse(requestId: string): Response {
  return Response.json(
    {
      ok: false,
      error: {
        code: ADMIN_UNAVAILABLE_ERROR_CODE,
        message: "Admin service is temporarily unavailable.",
        requestId,
      },
    },
    {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

// Measure handler completion, not Telegram client delivery. Never log command text or IDs.
async function timeCommand<T>(
  env: Env, started: number, route: 'achievements' | 'standard',
  run: (handlerEnv: Env) => Promise<T>,
  waitFor?: Promise<unknown>,
): Promise<T> {
  const dispatched = Date.now();
  let completed = false;
  let declined = false;
  const handlerEnv = beginCommandHandler(env);
  try {
    const result = await run(handlerEnv);
    declined = route === 'achievements' && result === false;
    completed = true;
    return result;
  } finally {
    const finished = Date.now();
    endCommandHandler(handlerEnv);
    if (!declined) {
      if (waitFor) await waitFor.catch(() => undefined);
      Logger.info(env, 'telegram_command_timing', {
        ...commandMetrics(env), route, completed, setupMs: dispatched - started,
        handlerMs: finished - dispatched, totalMs: finished - started,
      });
    }
  }
}

async function acceptTelegramUpdate(
  update: unknown, env: Env, ctx: ExecutionContext, origin: string, started: number,
) {
  const message = getTextMessage(update);
  const incoming = (update as { message?: unknown } | null)?.message;
  const activity = classifyMessageActivity(incoming);
  const command = message?.text?.startsWith('/') ? beginCommand(env, message.text, started) : null;
  // An ephemeral command is invisible to the chat: answer it, but never store or count it.
  const invisible = Boolean(message && incomingEphemeralId(message));
  const collectorEnabled =
    env.RAW_MESSAGE_STORAGE_MODE !== 'unconfigured' &&
    env.ENABLE_ACTIVITY_TRACKING !== 'false' &&
    env.ENABLE_ACTIVITY_TRACKING !== false;
  // Activation is recorded only when this update is eligible for collection
  // and the collector's schema is ready. A ready isolate turns this into an
  // in-memory check with no D1 writes.
  if (env.DB && incoming && collectorEnabled && !invisible) {
    ctx.waitUntil(ensureStatsTrackingActivation(env.DB).catch(() => {}));
  }
  if (String(env.ENABLE_ACTIVITY_TRACKING) !== 'false' && !invisible) {
    try {
      // Messages that reach recordMessage are profiled by CountersDO, which falls
      // back to the directory if the increment fails. Achievement commands return
      // before it, so the directory must still write their profile.
      const handledByAchievements = isAchievementCommand(
        message?.text, message?.chat?.type === 'private',
      );
      await recordKnownChatUsers(env.DB, update, Boolean(activity) && !handledByAchievements);
    } catch {
      Logger.warn('Chat member directory write failed', { op: 'recordKnownChatUsers' });
      return new Response("Chat member directory temporarily unavailable", { status: 503 });
    }
  }
  const observed = Date.now();
  if (command) command.directoryMs = observed - started - command.ingressMs;
  const achievement = (handlerEnv: Env) => handleAchievementUpdate(handlerEnv, update);
  const handled = command
    ? await timeCommand(env, started, 'achievements', achievement)
    : await achievement(env);
  if (handled) return Response.json({});
  const earlyStart = command?.command === 'start';
  const early = command?.command === 'help' || command?.command === 'dashboard' || earlyStart;
  let finishStorage: (() => void) | undefined;
  // An invisible command never calls recordMessage; do not make its timing wait for it.
  const storageSettled = earlyStart && !invisible
    ? new Promise<void>(resolve => { finishStorage = resolve; }) : undefined;
  const dispatch = (handlerEnv: Env) => handleUpdate(message, handlerEnv, origin);
  const schedule = () => ctx.waitUntil(command
    ? timeCommand(env, started, 'standard', dispatch, storageSettled) : dispatch(env));
  if (invisible) {
    schedule();
    return Response.json({});
  }
  if (!(await recordForwardedUpdate(update, env))) {
    return new Response("Forward statistics temporarily unavailable", { status: 503 });
  }
  if (incoming && socialAvailable(env)) {
    try {
      const awardedChat = await observeConversationMessage(env.DB, incoming);
      if (awardedChat !== undefined) {
        const now = Math.floor(Date.now() / 1000);
        ctx.waitUntil(announceBadges(env, now, awardedChat).catch(error => {
          Logger.warn('Conversation award card delivery failed', {
            op: 'announceBadges', errorClass: error instanceof TypeError ? 'TypeError'
              : error instanceof Error ? 'Error' : 'UnknownError',
          });
        }));
      }
    } catch {
      Logger.warn('Conversation evidence unavailable', { op: 'observeReply' });
      return new Response("Conversation statistics temporarily unavailable", { status: 503 });
    }
  }
  // The retryable writes have succeeded. These commands do not depend on counters.
  // Ordinary /start also keeps its addressee check and storage writes: only the
  // handler is dispatched early, and its timing waits for those writes to settle.
  if (early) {
    command.observationMs = Date.now() - observed;
    schedule();
  }
  try {
    const comeback = await observeAchievementActivity(env, incoming);
    if (comeback) ctx.waitUntil(replyWithComebackCard(env, comeback).catch(() => {
      Logger.warn('Comeback card unavailable', { op: 'comebackCard' });
    }));
  } catch {
    Logger.warn('Achievement activity unavailable', { op: 'observeAchievementActivity' });
  }
  const storageStart = Date.now();
  if (command && !early) command.observationMs = storageStart - observed;
  if (command && (!early || earlyStart)) profileCommandStorage(env);
  try {
    await recordMessage(incoming, env, ctx);
  } finally {
    if (command && (!early || earlyStart)) command.storageMs = Date.now() - storageStart;
    finishStorage?.();
  }
  if (!early) {
    schedule();
  }
  return Response.json({});
}

export default {
  async fetch(
    req: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const started = Date.now();
    const url = new URL(req.url);
    const isAdminRequest = url.pathname === "/admin" || url.pathname.startsWith("/admin/");
    const poster = /^\/admin\/badge-art\/([a-z0-9-]+)\.png$/.exec(url.pathname);
    if (poster) return badgePoster(poster[1], req.method);
    // Privacy-sensitive ingestion must use the current persisted policy, not a
    // potentially stale isolate cache. On D1 failure, reject and let Telegram retry.
    const isWebhook = req.method === 'POST' &&
      (url.pathname === '/telegram/webhook' || /^\/tg\/[^/]+\/webhook$/.test(url.pathname));
    try {
      env = await withRuntimeSettings(env, isWebhook);
    } catch {
      return new Response('Bot settings temporarily unavailable', {
        status: 503,
        headers: isAdminRequest ? { "X-Robots-Tag": "noindex, nofollow" } : undefined,
      });
    }
    const isPublicRead = req.method === "GET" || req.method === "HEAD";
    const isLegacyEnglish = ['/en', '/en/', '/en/index.html'].includes(url.pathname);
    if (isPublicRead && isLegacyEnglish) {
      const canonical = new URL("/", req.url);
      canonical.search = url.search;
      return Response.redirect(canonical.toString(), 301);
    }
    const isLandingPage = [
      '/', '/index.html', '/ru', '/ru/', '/ru/index.html',
      '/combot-alternative', '/ru/combot-alternative', '/ru/combot-alternative/', '/robots.txt', '/sitemap.xml',
    ]
      .includes(url.pathname);

    if (url.pathname === "/telegram/webhook" && req.method === "POST") {
      const secret = await getWebhookSecret(env);
      if (!secret) return new Response("webhook not configured", { status: 503 });
      if (!constantTimeEqual(req.headers.get("X-Telegram-Bot-Api-Secret-Token"), secret)) {
        return new Response("forbidden", { status: 403 });
      }
      if (env.RAW_MESSAGE_STORAGE_MODE === 'unconfigured') {
        return new Response('Choose message storage in /admin/setup before connecting the bot', { status: 503 });
      }
      const update = await req.json();
      if ((update as any).my_chat_member) {
        await recordBotMembership(env, (update as any).my_chat_member, (update as any).update_id);
      }
      return acceptTelegramUpdate(update, env, ctx, url.origin, started);
    }

    if (url.pathname === TELEMETRY_PATH && req.method === "POST") {
      return handleTelemetryPing(req, env);
    }

    if (isPublicRead &&
      (isLandingPage || url.pathname.startsWith("/landing/"))) {
      // The marketing site has its own repository and release lifecycle.
      // Proxy only these paths; keep login, admin and webhook in this Worker.
      if (env.LANDING) return env.LANDING.fetch(req);
      if (isLandingPage) {
        const needsSetup = env.TOKEN && !env.TELEGRAM_LOGIN_CLIENT_ID && !env.ADMIN_BASIC_USER;
        return Response.redirect(new URL(needsSetup ? "/admin/setup" : "/admin", req.url).toString(), 302);
      }
      return new Response("Not found", { status: 404 });
    }

    if (url.pathname === "/auth/telegram/config" && req.method === "GET") {
      return telegramLoginConfig(env);
    }

    if (url.pathname === "/auth/telegram" && req.method === "POST") {
      return telegramLoginSession(req, env);
    }

    // Initialize provider on first request if not already initialized
    if (!ProviderInitializer.isProviderInitialized()) {
      try {
        await ProviderInitializer.initializeProvider(env);
      } catch (error: any) {
        console.error("Failed to initialize provider on request", {
          error: error.message || String(error),
          path: new URL(req.url).pathname,
        });
        // Continue processing - provider will be created on-demand if needed
      }
    }

    if (isAdminRequest) {
      let response: Response;
      try {
        response = await handleAdminRequest(req, env);
      } catch (error) {
        // Containment boundary: any unexpected admin failure must return
        // structured JSON instead of surfacing a Cloudflare 1101 page. Log only
        // the error class name and the safe request id — never the raw error
        // message, which could embed request payload.
        const requestId = crypto.randomUUID();
        const { name } = describeError(error);
        console.error("Admin request failed with unhandled exception", {
          requestId,
          method: req.method,
          pathname: url.pathname,
          errorName: name,
        });
        response = adminUnavailableResponse(requestId);
      }
      const headers = new Headers(response.headers);
      headers.set("X-Robots-Tag", "noindex, nofollow");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    if (url.pathname === "/api/legal-rag/ingest-batch" && req.method === "POST") {
      try {
        return await handleLegalRagIngestBatch(req, env);
      } catch (error: any) {
        return Response.json({
          ok: false,
          error: error?.message || String(error),
        }, { status: 400 });
      }
    }

    if (url.pathname === "/api/legal-rag/search" && req.method === "POST") {
      try {
        return await handleLegalRagSearch(req, env);
      } catch (error: any) {
        return Response.json({
          ok: false,
          error: error?.message || String(error),
        }, { status: 400 });
      }
    }

    if (url.pathname === "/api/criminal/analyze-test" && req.method === "POST") {
      const key = url.searchParams.get("key") || req.headers.get("X-Legal-Rag-Ingest-Key");
      const ingestKey = env.LEGAL_RAG_INGEST_KEY || env.SECRET;
      if (key !== ingestKey && key !== env.SECRET) {
        return new Response("Unauthorized", { status: 403 });
      }

      try {
        const payload = await req.json<any>();
        const text = typeof payload.text === "string" ? payload.text.trim() : "";
        if (!text) {
          return Response.json({ ok: false, error: "text is required" }, { status: 400 });
        }

        const chatId = Number.isFinite(Number(payload.chatId)) ? Number(payload.chatId) : -990519001;
        const analyzerId = env.CRIMINAL_CODE_ANALYZER_DO.idFromName(String(chatId));
        const analyzer = env.CRIMINAL_CODE_ANALYZER_DO.get(analyzerId);
        const response = await analyzer.fetch("https://do/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            chatId,
            userId: Number.isFinite(Number(payload.userId)) ? Number(payload.userId) : 990519001,
            username: typeof payload.username === "string" ? payload.username : "legal_rag_test",
            messageId: Number.isFinite(Number(payload.messageId)) ? Number(payload.messageId) : Date.now(),
            day: typeof payload.day === "string" ? payload.day : new Date().toISOString().slice(0, 10),
            ts: typeof payload.ts === "number" && Number.isInteger(payload.ts) && Number.isFinite(payload.ts) ? payload.ts : undefined,
            forceRefresh: true,
          }),
        });

        const result = await response.json().catch(() => null);
        return Response.json({ ok: response.ok, result }, { status: response.status });
      } catch (error: any) {
        return Response.json({
          ok: false,
          error: error?.message || String(error),
        }, { status: 500 });
      }
    }

    if (url.pathname === "/api/criminal/diagnose" && req.method === "POST") {
      const key = url.searchParams.get("key") || req.headers.get("X-Legal-Rag-Ingest-Key");
      const ingestKey = env.LEGAL_RAG_INGEST_KEY || env.SECRET;
      if (key !== ingestKey && key !== env.SECRET) {
        return new Response("Unauthorized", { status: 403 });
      }

      try {
        const payload = await req.json<any>();
        const text = typeof payload.text === "string" ? payload.text.trim() : "";
        if (!text) {
          return Response.json({ ok: false, error: "text is required" }, { status: 400 });
        }

        const chatId = Number.isFinite(Number(payload.chatId)) ? Number(payload.chatId) : -990519001;
        const analyzerId = env.CRIMINAL_CODE_ANALYZER_DO.idFromName(String(chatId));
        const analyzer = env.CRIMINAL_CODE_ANALYZER_DO.get(analyzerId);
        const response = await analyzer.fetch("https://do/diagnose", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...payload,
            text,
            chatId,
            userId: Number.isFinite(Number(payload.userId)) ? Number(payload.userId) : 990519001,
            username: typeof payload.username === "string" ? payload.username : "diagnostic",
            messageId: Number.isFinite(Number(payload.messageId)) ? Number(payload.messageId) : Date.now(),
            day: typeof payload.day === "string" ? payload.day : new Date().toISOString().slice(0, 10),
          }),
        });

        const result = await response.json().catch(() => null);
        return Response.json(result, { status: response.status });
      } catch (error: any) {
        return Response.json({
          ok: false,
          error: error?.message || String(error),
        }, { status: 500 });
      }
    }

    if (url.pathname === "/healthz") return new Response("ok");
    if (
      url.pathname.startsWith("/tg/") &&
      url.pathname.endsWith("/webhook") &&
      req.method === "POST"
    ) {
      const token = url.pathname.split("/")[2];
      const secretHeader = req.headers.get("X-Telegram-Bot-Api-Secret-Token");

      // Fail closed in every environment. A public development Worker is still
      // reachable by attackers; ENVIRONMENT must never disable webhook auth.
      if (!env.TOKEN || !env.SECRET || !constantTimeEqual(token, env.TOKEN) ||
          !constantTimeEqual(secretHeader, env.SECRET)) {
        Logger.warn(env, "webhook authentication failed");
        return new Response("forbidden", { status: 403 });
      }

      if (env.RAW_MESSAGE_STORAGE_MODE === 'unconfigured') {
        return new Response('Choose message storage in /admin/setup before connecting the bot', { status: 503 });
      }
      const update = await req.json();
      if ((update as any).my_chat_member) {
        await recordBotMembership(env, (update as any).my_chat_member, (update as any).update_id);
      }
      Logger.debug(env, "webhook received", {
        updateType: (update as any).message ? "message" : "other",
        hasText: !!(update as any).message?.text,
        isBot: (update as any).message?.from?.is_bot,
      });
      // The token is in this URL. Move Telegram to /telegram/webhook (#174).
      ctx.waitUntil(migrateLegacyWebhook(env, url.origin, (method, args) => telegramApi(env, method, args))
        .then((result) => {
          if (result === 'migrated') Logger.info(env, "Legacy webhook moved to tokenless path");
        })
        .catch(() => Logger.warn("Legacy webhook migration failed", { op: "webhookMigration" })));

      return acceptTelegramUpdate(update, env, ctx, url.origin, started);
    }


    // Debug endpoints
    if (url.pathname === "/debug/summary" && req.method === "POST") {
      // Ensure debug endpoints are only available in development
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const daysStr = url.searchParams.get("days") || "1";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const days = parseInt(daysStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      console.log(`[DEBUG] Starting summary for chat ${chatId} (days=${days})`);

      // Check if mock mode is requested
      const useMock = url.searchParams.get("mock") === "true";

      // Force enable debug logs and dry run for this operation
      // If mock is requested, override provider to 'mock'
      const debugEnv = {
        ...env,
        DEBUG_LOGS: "true",
        DRY_RUN: "true",
        ...(useMock ? { SUMMARY_PROVIDER: "mock" as any } : {})
      };

      // Await summarization to keep request open and prevent premature timeout
      try {
        const result = await summariseChat(debugEnv, chatId, days);

        // If we got a string result back (from dry run), return it
        if (typeof result === 'string') {
          return Response.json({ status: "completed", chatId, days, summary: result, provider: useMock ? "mock" : "real" });
        }

        return Response.json({ status: "completed", chatId, days });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          chatId,
          days,
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    if (url.pathname === "/debug/summary_messages" && req.method === "POST") {
      // Ensure debug endpoints are only available in development
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const countStr = url.searchParams.get("count") || "50";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const count = parseInt(countStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      console.log(`[DEBUG] Starting message summary for chat ${chatId} (count=${count})`);

      // Check if mock mode is requested
      const useMock = url.searchParams.get("mock") === "true";

      // Force enable debug logs and dry run for this operation
      // If mock is requested, override provider to 'mock'
      const debugEnv = {
        ...env,
        DEBUG_LOGS: "true",
        DRY_RUN: "true",
        ...(useMock ? { SUMMARY_PROVIDER: "mock" as any } : {})
      };

      try {
        const result = await summariseChatMessages(debugEnv, chatId, count);

        // If we got a string result back (from dry run), return it
        if (typeof result === 'string') {
          return Response.json({ status: "completed", chatId, count, summary: result, provider: useMock ? "mock" : "real" });
        }

        return Response.json({ status: "completed", chatId, count });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          chatId,
          count,
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: top users
    if (url.pathname === "/debug/top_users" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const nStr = url.searchParams.get("n") || "5";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const n = parseInt(nStr, 10);
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const day = today.toISOString().slice(0, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await topChat(debugEnv, chatId, n, day);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: profanity top users
    if (url.pathname === "/debug/profanity_top" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const countStr = url.searchParams.get("count") || "10";
      const period = url.searchParams.get("period") || "today";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const count = parseInt(countStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await profanityTopUsers(debugEnv, chatId, count, period);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: profanity words stats
    if (url.pathname === "/debug/profanity_words" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const countStr = url.searchParams.get("count") || "10";
      const period = url.searchParams.get("period") || "today";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const count = parseInt(countStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await profanityWordsStats(debugEnv, chatId, count, period);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: my profanity stats
    if (url.pathname === "/debug/my_profanity" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const userIdStr = url.searchParams.get("userId");
      const period = url.searchParams.get("period") || undefined;

      if (!chatIdStr || !userIdStr) {
        return new Response("Missing chatId or userId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const userId = parseInt(userIdStr, 10);

      if (isNaN(chatId) || isNaN(userId)) {
        return new Response("Invalid chatId or userId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await myProfanityStats(debugEnv, chatId, userId, period);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: profanity chart
    if (url.pathname === "/debug/profanity_chart" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const period = url.searchParams.get("period") || "week";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      if (period !== "week" && period !== "month") {
        return new Response("Invalid period, must be 'week' or 'month'", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await profanityChart(debugEnv, chatId, period as 'week' | 'month');
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: activity chart
    if (url.pathname === "/debug/activity_chart" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const period = url.searchParams.get("period") || "week";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      if (period !== "week" && period !== "month") {
        return new Response("Invalid period, must be 'week' or 'month'", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await activityChart(debugEnv, chatId, period as 'week' | 'month');
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: activity by user
    if (url.pathname === "/debug/activity_users" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const period = url.searchParams.get("period") || "week";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      if (period !== "week" && period !== "month") {
        return new Response("Invalid period, must be 'week' or 'month'", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await activityByUser(debugEnv, chatId, period as 'week' | 'month');
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: criminal code stats
    if (url.pathname === "/debug/criminal_stats" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const period = url.searchParams.get("period") || "today";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await criminalCodeStats(debugEnv, chatId, period);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: criminal top users
    if (url.pathname === "/debug/criminal_top" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const countStr = url.searchParams.get("count") || "5";
      const period = url.searchParams.get("period") || "today";

      if (!chatIdStr) {
        return new Response("Missing chatId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const count = parseInt(countStr, 10);

      if (isNaN(chatId)) {
        return new Response("Invalid chatId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await criminalTopUsers(debugEnv, chatId, count, period);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: my criminal stats
    if (url.pathname === "/debug/my_criminal" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const chatIdStr = url.searchParams.get("chatId");
      const userIdStr = url.searchParams.get("userId");
      const period = url.searchParams.get("period") || undefined;

      if (!chatIdStr || !userIdStr) {
        return new Response("Missing chatId or userId", { status: 400 });
      }

      const chatId = parseInt(chatIdStr, 10);
      const userId = parseInt(userIdStr, 10);

      if (isNaN(chatId) || isNaN(userId)) {
        return new Response("Invalid chatId or userId", { status: 400 });
      }

      const debugEnv = { ...env, DRY_RUN: "true" };
      try {
        const result = await myCriminalStats(debugEnv, chatId, userId, period);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    // Debug endpoint: manual cleanup
    if (url.pathname === "/debug/cleanup" && req.method === "POST") {
      if (env.ENVIRONMENT !== "development") {
        return new Response("Not found", { status: 404 });
      }

      const rawDays = parseInt(url.searchParams.get("raw") || "7");
      const summaryDays = parseInt(url.searchParams.get("summary") || "30");

      try {
        const result = await cleanupOldData(env, rawDays, summaryDays);
        return Response.json({ status: "success", result });
      } catch (error: any) {
        return Response.json({
          status: "failed",
          error: error.message || String(error)
        }, { status: 500 });
      }
    }

    return new Response("Not found", { status: 404 });
  },
  async scheduled(
    event: ScheduledEvent,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    env = await withRuntimeSettings(env);
    // Phase 3a: the distinct temporary backfill cron (`* * * * *`) runs ONLY
    // the D1 aggregate backfill and returns before provider initialization,
    // summary, and cleanup. The exact daily cron (`59 23 * * *`) keeps its
    // original behavior; any unknown cron no-ops safely.
    const cron = event && typeof event.cron === "string" ? event.cron : "";
    if (cron === ACHIEVEMENT_CRON) {
      // Finish the oldest /forget_chat request whose cleanup did not fit in one run.
      try {
        await continueChatErasures(env);
      } catch {
        Logger.warn('Chat erasure continuation unavailable', { op: 'chatErasure' });
      }
      // Use the scheduled slot, even when dispatch is delayed. Announcements run independently.
      const scheduledAt = new Date(event.scheduledTime);
      if (scheduledAt.getUTCHours() === 1 && scheduledAt.getUTCMinutes() === 0) {
        try {
          await runWrappedSnapshots(env, scheduledAt);
        } catch {
          Logger.warn('Wrapped snapshots unavailable', { op: 'wrapped' });
        }
      }
      try {
        await sendQueuedWrappedAnnouncements(env);
      } catch {
        Logger.warn('Wrapped announcement unavailable', { op: 'wrapped_announcement' });
      }
      if (env.RAW_MESSAGE_STORAGE_MODE !== 'unconfigured' && String(env.ENABLE_ACTIVITY_TRACKING) !== 'false') {
        await runAchievementJobs(env, new Date(event.scheduledTime));
      }
      return;
    }
    if (cron === BACKFILL_CRON) {
      try {
        const summary = await runDailyAggregateBackfill(env);
        Logger.info(env, "Daily aggregate backfill run completed", summary);
      } catch (e: unknown) {
        // Privacy-safe: only the error class name and the safe closed-set
        // BackfillError code. Never raw error message/stack/query/identity.
        const { name, code } = backfillErrorInfo(e);
        Logger.error("Daily aggregate backfill failed", { errName: name, errCode: code });
      }
      return;
    }
    if (cron !== DAILY_SUMMARY_CRON) {
      return;
    }

    // Expire previously collected evidence even after the installation turns observation off.
    if (env.DB) _ctx?.waitUntil(pruneConversationEvidence(env.DB).catch(() => {
      Logger.warn('Conversation evidence expiry failed', { op: 'expireReplies' });
    }));

    if (env.DB) _ctx?.waitUntil(pruneDashboardUsage(env).catch(() => {
      Logger.warn('Dashboard usage expiry failed', { op: 'dashboard_usage' });
    }));

    // Initialize provider for scheduled events if not already initialized
    if (!ProviderInitializer.isProviderInitialized()) {
      try {
        await ProviderInitializer.initializeProvider(env);
      } catch (error: any) {
        console.error("Failed to initialize provider on scheduled event", {
          error: error.message || String(error),
        });
        // Continue processing - provider will be created on-demand if needed
      }
    }

    try {
      // Check for ENABLE_SUMMARY flag (default to true)
      const summaryEnabled = env.ENABLE_SUMMARY !== 'false' && env.ENABLE_SUMMARY !== false;

      if (summaryEnabled) {
        await dailySummary(env);
      } else {
        console.log('Daily summary skipped (ENABLE_SUMMARY is false)');
      }

      // Run cleanup job
      try {
        const cleanupResult = await cleanupOldData(env, 7, 30);
        Logger.info(env, "Daily cleanup completed", cleanupResult);
      } catch (e: any) {
        Logger.error("Daily cleanup failed", { error: e.message || String(e) });
      }
    } finally {
      // A failed summary must not suppress the daily install ping.
      const telemetry = await sendTelemetryPing(env);
      Logger.info(env, "Anonymous telemetry ping", { result: telemetry });
    }
  },
};

export { CountersDO, DayBlockManager, CriminalCodeAnalyzerDO };
