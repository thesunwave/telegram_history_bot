/**
 * Last line of defence for Workers Logs (issue #174).
 *
 * Every console call in the Worker and its Durable Objects goes through
 * `redactLogArgs`, so a log site that forgets the rules still cannot write
 * message text, usernames, raw chat/user IDs, stack traces or the bot token.
 * IDs become short stable hashes, so related lines can still be correlated.
 */

const ID_KEYS = /^(id|message_?id|update_?id|reply_?to_?message_?id|target_?message_?id|chat|chat_?id|chats|user|user_?id|from_?id|sender_?id|target_?user_?id|owner_?id|admin_?id|telegram_?user_?id)$/i;
const CONTENT_KEYS = new RegExp(
  '^(text|texts|quote|quotes|content|prompt|prompts|summary_?text|raw_?response|response_?text|body|' +
  'error_?text|caption|username|user_?name|first_?name|last_?name|title|chat_?title|evidence|' +
  'evidence_?json|text_?preview|preview|reply_?text|messages|input|output|completion)$',
  'i',
);
const ERROR_KEYS = /^(error|err|err_?msg|error_?message|reason|cause|details)$/i;
const DROP_KEYS = /^(stack|stack_?trace|headers|cookie|authorization|token|secret|api_?key)$/i;
const URL_KEYS = /^(url|request_?url|endpoint_?url|webhook_?url)$/i;

const MAX_STRING = 160;
const MAX_DEPTH = 4;
const MAX_ITEMS = 20;

/** FNV-1a: not cryptographic, only keeps raw IDs out of logs while staying stable. */
export function hashLogId(value: unknown): string {
  let hash = 0x811c9dc5;
  for (const char of String(value)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'h' + hash.toString(36);
}

/** Removes secrets and group IDs that can appear inside free-form strings. */
export function scrubLogString(value: string): string {
  return value
    .replace(/bot\d{5,}:[A-Za-z0-9_-]{20,}/g, 'bot[token]')
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{30,}\b/g, '[token]')
    .replace(/\/tg\/[^/\s]+\/webhook/g, '/tg/[token]/webhook')
    .replace(/(sk|or)-[A-Za-z0-9_-]{16,}/g, '[api-key]')
    .replace(/-100\d{6,}/g, (id) => hashLogId(id))
    // User and private-chat IDs interpolated into text. Also hashes other long
    // standalone numbers (e.g. unix timestamps); correlation is kept, values are not.
    .replace(/(?<![\w.:-])-?\d{7,}(?![\w.])/g, (id) => hashLogId(id));
}

function truncate(value: string): string {
  return value.length > MAX_STRING ? value.slice(0, MAX_STRING) + '…' : value;
}

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    return scrubLogString(url.origin + url.pathname);
  } catch {
    return '[url]';
  }
}

function redactValue(value: unknown, key: string | null, depth: number, seen: WeakSet<object>): unknown {
  if (key !== null) {
    if (DROP_KEYS.test(key)) return '[omitted]';
    if (ID_KEYS.test(key) && (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint')) {
      return hashLogId(value);
    }
    if (CONTENT_KEYS.test(key) && typeof value === 'string') return `[redacted:${value.length}]`;
    if (CONTENT_KEYS.test(key) && Array.isArray(value)) return `[redacted:${value.length} items]`;
    if (URL_KEYS.test(key) && typeof value === 'string') return redactUrl(value);
    if (ERROR_KEYS.test(key) && typeof value === 'string') return truncate(scrubLogString(value));
  }
  if (typeof value === 'string') return truncate(scrubLogString(value));
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    // Thrown errors can wrap response bodies or message text: keep only the class.
    return { errorName: value.name, message: `[redacted:${(value.message ?? '').length}]` };
  }
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[object]';
  seen.add(value);
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => redactValue(item, null, depth + 1, seen));
    if (value.length > MAX_ITEMS) items.push(`[+${value.length - MAX_ITEMS} more]`);
    return items;
  }
  if (value instanceof Map || value instanceof Set) return `[${value.constructor.name}:${value.size}]`;
  const result: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    result[entryKey] = redactValue(entryValue, entryKey, depth + 1, seen);
  }
  return result;
}

/**
 * The first string argument is the log message and is kept (scrubbed). Any
 * later bare string has no key to say what it is, so it may be message text
 * and is replaced by its length.
 */
export function redactLogArgs(args: unknown[]): unknown[] {
  const seen = new WeakSet<object>();
  return args.map((arg, index) => index > 0 && typeof arg === 'string'
    ? `[redacted:${arg.length}]`
    : redactValue(arg, null, 0, seen));
}

const INSTALLED = Symbol.for('telegram-history-bot.log-redaction');

/** Wraps console methods once per isolate. Safe to call repeatedly. */
export function installLogRedaction(target: Console = console): void {
  const marked = target as Console & { [INSTALLED]?: boolean };
  if (marked[INSTALLED]) return;
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'dirxml', 'table',
    'group', 'groupCollapsed'] as const) {
    if (typeof target[method] !== 'function') continue;
    const original = (target[method] as (...args: unknown[]) => void).bind(target);
    (target as any)[method] = (...args: unknown[]) => original(...redactLogArgs(args));
  }
  if (typeof target.assert === 'function') {
    const assert = target.assert.bind(target);
    target.assert = (condition?: boolean, ...args: unknown[]) => assert(condition, ...redactLogArgs(args));
  }
  marked[INSTALLED] = true;
}
