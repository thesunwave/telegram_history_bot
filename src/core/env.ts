export type ProviderType = "cloudflare" | "openai" | "openai-premium" | "openrouter" | "legal-rag" | "mock";

export interface Env {
  ENABLE_CONVERSATION_ACHIEVEMENTS?: boolean | string;
  LANDING?: { fetch(request: Request): Promise<Response> };
  HISTORY: import("@cloudflare/workers-types").KVNamespace;
  // Legacy stats KV. Counters live in D1; only the one-off KV -> D1 daily
  // aggregate backfill still reads it on installations that have it bound.
  COUNTERS?: import("@cloudflare/workers-types").KVNamespace;
  COUNTERS_DO: import("@cloudflare/workers-types").DurableObjectNamespace;
  // Added DayBlockManager Durable Object binding
  DAY_BLOCK_MANAGER_DO: import("@cloudflare/workers-types").DurableObjectNamespace;
  CRIMINAL_CODE_ANALYZER_DO: import("@cloudflare/workers-types").DurableObjectNamespace;
  DB: import("@cloudflare/workers-types").D1Database;
  AI: any;
  LEGAL_RAG_INDEX?: any;
  ENVIRONMENT?: string;
  // Opt out of the daily anonymous install ping (see README).
  TELEMETRY_DISABLED?: string | boolean;
  // Disable local dashboard usage collection and the optional usage ping fields.
  DASHBOARD_USAGE_DISABLED?: string | boolean;
  // Explicit opt-in for sending coarse dashboard usage buckets to the receiver.
  DASHBOARD_USAGE_TELEMETRY_ENABLED?: string | boolean;
  // Set only on the hosted instance that receives install pings.
  TELEMETRY_RECEIVER?: string | boolean;
  TOKEN: string;
  SECRET?: string;
  /** 'false' keeps a legacy /tg/:token/webhook registration instead of moving it. */
  LEGACY_WEBHOOK_AUTO_MIGRATE?: string | boolean;
  SUMMARY_MODEL?: string;
  SUMMARY_PROMPT?: string;
  SUMMARY_SYSTEM?: string;
  SUMMARY_CHUNK_SIZE?: number;
  SUMMARY_MAX_TOKENS?: number;
  SUMMARY_TEMPERATURE?: number;
  SUMMARY_TOP_P?: number;
  SUMMARY_FREQUENCY_PENALTY?: number;
  SUMMARY_SEED?: number;
  SUMMARY_PROVIDER?: ProviderType;
  PROFANITY_PROVIDER?: ProviderType;
  CRIMINAL_PROVIDER?: ProviderType;
  PROFANITY_MODEL?: string;
  CRIMINAL_MODEL?: string;
  PROFANITY_SYSTEM_PROMPT?: string;
  PROFANITY_USER_PROMPT?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  OPENAI_MAX_TOKENS?: string | number;
  CLOUDFLARE_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_BASE_URL?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_REFERER?: string;
  OPENROUTER_TITLE?: string;
  DEBUG_LOGS?: string;
  RAW_MESSAGE_RETENTION_DAYS?: string | number;
  RAW_MESSAGE_STORAGE_MODE?: 'stats_only' | 'history' | 'unconfigured';
  REQUIRE_EXPLICIT_STORAGE_CHOICE?: boolean | string;
  KV_BATCH_SIZE?: number;
  KV_BATCH_DELAY?: number;
  LARGE_DATASET_BATCH_SIZE?: number;
  LARGE_DATASET_BATCH_DELAY?: number;
  VERY_LARGE_DATASET_BATCH_SIZE?: number;
  VERY_LARGE_DATASET_BATCH_DELAY?: number;
  ADMIN_USER_ID?: string;
  ADMIN_BASIC_USER?: string;
  ADMIN_BASIC_PASSWORD?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_LOGIN_CLIENT_ID?: string;
  // Public https origin of this Worker; used for the /dashboard link.
  PUBLIC_URL?: string;
  DRY_RUN?: string;

  // Optimized summary system configuration
  SUMMARY_OPT_ENABLED?: string | boolean;
  SUMMARY_OPT_PARALLEL_ENABLED?: string | boolean;
  SUMMARY_OPT_MIN_MESSAGES_THRESHOLD?: string | number;
  SUMMARY_OPT_MAX_WORKERS?: string | number;
  SUMMARY_OPT_WORKER_BATCH_SIZE?: string | number;
  SUMMARY_OPT_WORKER_TIMEOUT?: string | number;
  SUMMARY_OPT_MAX_TOKENS_PER_REQUEST?: string | number;
  SUMMARY_OPT_PREPROCESSING_MAX_TOKENS?: string | number;
  SUMMARY_OPT_FINAL_MAX_TOKENS?: string | number;
  SUMMARY_OPT_TOKEN_ESTIMATION_FACTOR?: string | number;
  SUMMARY_OPT_HIERARCHICAL_ENABLED?: string | boolean;
  SUMMARY_OPT_CHUNK_SIZE_THRESHOLD?: string | number;
  SUMMARY_OPT_PREPROCESSING_PROMPT?: string;
  SUMMARY_OPT_MAX_PREPROCESSING_CHUNKS?: string | number;
  SUMMARY_OPT_ENABLE_DETAILED_METRICS?: string | boolean;
  SUMMARY_OPT_LOG_PERFORMANCE_INSIGHTS?: string | boolean;
  SUMMARY_OPT_TRACK_TOKEN_USAGE?: string | boolean;
  SUMMARY_OPT_OUTPUT_TOKENS?: string | number;

  // Cache TTL configuration (in seconds)
  CRIMINAL_ANALYSIS_CACHE_TTL?: string | number;
  PROFANITY_ANALYSIS_CACHE_TTL?: string | number;
  MESSAGE_BLOCK_CACHE_TTL?: string | number;

  // Feature Toggles
  ENABLE_CRIMINAL_ANALYSIS?: string | boolean;
  ENABLE_PROFANITY_ANALYSIS?: string | boolean;
  ENABLE_PROFANITY_FROM_CRIMINAL_PREFILTER?: string | boolean;
  ENABLE_SUMMARY?: string | boolean;
  ENABLE_ACTIVITY_TRACKING?: string | boolean;

  // Text preview configuration
  CRIMINAL_STORE_TEXT_PREVIEW?: string | boolean;
  CRIMINAL_TEXT_PREVIEW_LENGTH?: string | number;
  CRIMINAL_QUEUE_BATCH_SIZE?: string | number;
  CRIMINAL_QUEUE_MAX_DELAY_MS?: string | number;
  CRIMINAL_OPENROUTER_MIN_INTERVAL_MS?: string | number;
  CRIMINAL_OPENROUTER_DAILY_SOFT_CAP?: string | number;
  CRIMINAL_PREFILTER_DAILY_CAP?: string | number;
  LEGAL_RAG_DAILY_QUERY_CAP?: string | number;
  LEGAL_RAG_TOP_K?: string | number;
  LEGAL_RAG_QUERY_VARIANTS?: string | number;
  LEGAL_RAG_MIN_SCORE?: string | number;
  LEGAL_RAG_LAW_CODE?: string;
  LEGAL_RAG_EMBEDDING_MODEL?: string;
  LEGAL_RAG_INGEST_KEY?: string;
  CRIMINAL_FINAL_JUDGE_ENABLED?: string | boolean;
  CRIMINAL_FINAL_JUDGE_MODEL?: string;
  CRIMINAL_FINAL_JUDGE_MIN_CONFIDENCE?: string | number;
  CRIMINAL_FINAL_JUDGE_MIN_QUALITY_REFERENCES?: string | number;
  CRIMINAL_FINAL_JUDGE_CONTEXT_BEFORE?: string | number;
  CRIMINAL_FINAL_JUDGE_CONTEXT_AFTER?: string | number;
  CRIMINAL_FINAL_JUDGE_MAX_REFERENCES?: string | number;
  CRIMINAL_FINAL_JUDGE_MAX_REFERENCE_CHARS?: string | number;
  CRIMINAL_FINAL_JUDGE_MAX_TOKENS?: string | number;
  CRIMINAL_CONTEXT_BEFORE?: string | number;
  CRIMINAL_CONTEXT_AFTER?: string | number;
  CRIMINAL_AI_PREFILTER_ENABLED?: string | boolean;
  CRIMINAL_PREFILTER_PROVIDER?: 'openai' | 'qwen';
  CRIMINAL_PREFILTER_MODEL?: string;
  CRIMINAL_PREFILTER_MIN_CONFIDENCE?: string | number;
  CRIMINAL_PREFILTER_MAX_TOKENS?: string | number;
  CRIMINAL_PREFILTER_CACHE_ENABLED?: string | boolean;
  CRIMINAL_PREFILTER_CACHE_TTL?: string | number;
  CRIMINAL_PREFILTER_CACHE_VERSION?: string;
  CRIMINAL_PREFILTER_BATCH_ENABLED?: string | boolean;
  CRIMINAL_PREFILTER_BATCH_SIZE?: string | number;
  CRIMINAL_QUEUE_ASYNC_FLUSH_ENABLED?: string | boolean;
  SHADOW_EVAL_ENABLED?: string | boolean;
  SHADOW_EVAL_RETENTION_SECONDS?: string | number;
  QWEN_PREFILTER_BASE_URL?: string;
  QWEN_PREFILTER_MODEL?: string;
  QWEN_PREFILTER_BATCH_ENABLED?: string | boolean;
  QWEN_PREFILTER_PROMPT_VARIANT?: 'ru' | 'hybrid_en_v1';
  QWEN_SHADOW_BASE_URL?: string;
  QWEN_SHADOW_MODEL?: string;
  ALIBABA_API_KEY?: string;

  // ========================================
  // 💰 LLM BUDGET CONFIGURATION (ADR-001)
  // ========================================
  // Model role mappings
  LLM_NANO_MODEL?: string;        // Default: 'gpt-4.1-nano'
  LLM_MINI_MODEL?: string;        // Default: 'gpt-4.1-mini'
  LLM_HEAVY_MODEL?: string;       // Default: 'gpt-4.1' (reserved)

  // Token soft limits (per month)
  NANO_TOKENS_SOFT_LIMIT?: string | number;  // Default: 20_000_000
  MINI_TOKENS_SOFT_LIMIT?: string | number;  // Default: 3_000_000

  // Budget tracking KV key prefix
  LLM_BUDGET_KV_KEY?: string;     // Default: 'llm_budget'
}

export interface StoredMessage {
  chat: number;
  user: number;
  username: string;
  text: string;
  ts: number;
  messageId?: number;
  replyTo?: MessageReplyContext;
}

export interface MessageReplyContext {
  messageId?: number;
  userId?: number;
  username?: string;
  text?: string;
  ts?: number;
}

export interface DayBlock {
  date: string; // YYYY-MM-DD format
  chatId: number;
  messages: StoredMessage[];
  messageCount: number;
  lastUpdated: number;
  version: number; // For optimistic locking
  checksum?: string; // For data integrity verification
}

export const DAY = 86400;
export const TELEGRAM_LIMIT = 4096;
export const LOG_ID_RADIX = 36;
export const DEFAULT_SUMMARY_CHUNK_SIZE = 8000;
export const MAX_LAST_MESSAGES = 1000;
export const WEEK_DAYS = 6; // lookback days for weekly stats
export const MONTH_DAYS = 27; // lookback days for monthly stats
export const DEFAULT_KV_BATCH_SIZE = 50; // Conservative default for KV request batching
export const DEFAULT_KV_BATCH_DELAY = 0; // No delay between batches by default
export const LARGE_DATASET_BATCH_SIZE = 25; // More conservative batch size for large datasets
export const LARGE_DATASET_BATCH_DELAY = 200; // Minimum delay for large datasets
export const VERY_LARGE_DATASET_BATCH_SIZE = 15; // Very conservative batch size for very large datasets  
export const VERY_LARGE_DATASET_BATCH_DELAY = 500; // Longer delay for very large datasets

// ========================================
// 🏛️ CRIMINAL CODE ANALYSIS TYPES
// ========================================

// Criminal violation found in text analysis
export interface CriminalViolation {
  article: string;          // УК РФ article number only (e.g., "282")
  subarticle: string | null; // Subarticle if exists (e.g., "1" for "282.1"), null otherwise
  articleTitle: string;     // Article title/name
  quote: string;            // Exact quote from text that violates the law
  punishment: string;       // Possible punishment description
  severity: number;         // Severity level 1-10
  confidence: number;       // AI confidence 0.0-1.0
  evidence?: CriminalViolationEvidence;
  decision?: CriminalDecision;
  targetMessageId?: number;
  contextWindow?: CriminalContextWindow;
}

export interface LegalReferenceHit {
  article: string;
  subarticle: string | null;
  articleTitle: string;
  quote: string;
  sourceUrl: string | null;
  lawCode: string;
  score: number;
  vectorId: string;
  retrievalScores?: LegalReferenceRetrievalScores;
}

export interface LegalReferenceRetrievalScores {
  target?: number;
  behavior?: number;
  semantic?: number;
  context?: number;
}

// Result of criminal code analysis
export interface CriminalAnalysisResult {
  hasViolations: boolean;
  violations: CriminalViolation[];
  totalSeverity: number;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  analysisTimestamp: number;
  decision?: CriminalDecision;
  evidence?: CriminalViolationEvidence;
  targetMessageId?: number;
  contextWindow?: CriminalContextWindow;
  legalReferences?: LegalReferenceHit[];
}

export type CriminalDecision = 'violation' | 'no_violation' | 'uncertain';

export interface CriminalViolationEvidence {
  subject: string;
  object: string;
  intent: string;
  contextSummary: string;
  whyNotBenign: string;
}

export interface CriminalContextWindow {
  before: number;
  after: number;
  totalMessages: number;
}

export interface CriminalContextMessage {
  messageId?: number;
  username: string;
  userId?: number;
  text: string;
  ts: number;
  relativePosition: number;
  isTarget: boolean;
}

export interface CriminalContextAnalysisInput {
  targetMessageId?: number;
  targetUserId?: number;
  targetUsername?: string;
  targetText: string;
  targetTimestamp: number;
  chatId: number;
  replyTo?: MessageReplyContext;
  contextWindow: CriminalContextWindow;
  messages: CriminalContextMessage[];
  semanticPrefilter?: CriminalSemanticPrefilterResult;
}

export interface CriminalSemanticPrefilterResult {
  shouldAnalyze: boolean;
  reason: 'threat' | 'sexual_threat' | 'incitement' | 'self_incrimination' | 'extremism' | 'dangerous_instruction' | 'violent_expression' | 'other_criminal' | 'none';
  confidence: number;
  explanation: string;
  searchQuery?: string;
  semanticFrame?: CriminalSemanticFrame;
  profanity?: CriminalSemanticPrefilterProfanityResult;
}

export interface CriminalSemanticFrame {
  speechAct: 'threat' | 'prediction' | 'taunt' | 'admission' | 'incitement' | 'instruction' | 'fantasy' | 'endorsement' | 'plan' | 'report' | 'quote' | 'hypothetical' | 'other' | 'unknown';
  actor: 'author' | 'third_party' | 'unknown';
  action: string;
  targetKind: 'person' | 'group' | 'property' | 'institution' | 'abstract' | 'unknown';
  harmKind: 'death' | 'grievous_bodily_harm' | 'bodily_harm' | 'sexual_violence' | 'property_damage' | 'coercion' | 'other' | 'none' | 'unknown';
  modality: 'intended' | 'promised' | 'desired' | 'predicted' | 'hypothetical' | 'reported' | 'unknown';
  evidenceSpans: string[];
}

export interface CriminalSemanticPrefilterProfanityResult {
  hasProfanity: boolean;
  words: Array<{
    word: string;
    baseForm?: string;
    count: number;
    confidence: number;
  }>;
}

// Request for criminal code analysis
export interface CriminalAnalysisRequest {
  generation?: string;
  text: string;
  userId?: number;
  chatId?: number;
  messageId?: number;
  username?: string;
  replyTo?: MessageReplyContext;
  day?: string;
  ts?: number;
  sequence?: number;
  useCache?: boolean;
  forceRefresh?: boolean;
  enqueueOnly?: boolean;
}

// Batch analysis request
export interface CriminalBatchAnalysisRequest {
  texts?: Array<{
    text: string;
    userId?: number;
    chatId?: number;
    messageId?: number;
  }>;
  messages?: Array<{
    text: string;
    userId?: number;
    chatId?: number;
    messageId?: number;
    username?: string;
    day?: string;
    ts?: number;
  }>;
  useCache?: boolean;
  forceRefresh?: boolean;
}

// Cache entry for analysis results
export interface CriminalAnalysisCache {
  textHash: string;
  result: CriminalAnalysisResult;
  createdAt: number;
}

// Criminal Code Analyzer DO constants
export const CRIMINAL_MAX_TEXT_LENGTH = 10000; // Maximum text length for analysis
export const CRIMINAL_BATCH_SIZE = 10; // Maximum batch size for analysis
