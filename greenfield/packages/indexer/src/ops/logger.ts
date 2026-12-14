// Structured Pino JSON logger & secret redaction helpers for `@cvs/indexer` (O3).
// Guarantees DB credentials, Bearer tokens, HMAC secrets, and auth headers never leak to logs.

import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

export type { DestinationStream, Logger };

export const INDEXER_REDACT_PATHS = [
  "databaseUrl",
  "ogmiosUrl",
  "bearerTokens",
  "hmacSecret",
  "hmacKeys",
  "internalNavBearerTokens",
  "internalNavHmacSecret",
  "internalNavHmacKeys",
  "*.databaseUrl",
  "*.ogmiosUrl",
  "*.bearerTokens",
  "*.hmacSecret",
  "*.hmacKeys",
  "*.internalNavBearerTokens",
  "*.internalNavHmacSecret",
  "*.internalNavHmacKeys",
  "*.*.databaseUrl",
  "*.*.ogmiosUrl",
  "*.*.bearerTokens",
  "*.*.hmacSecret",
  "*.*.hmacKeys",
  "*.*.internalNavBearerTokens",
  "*.*.internalNavHmacSecret",
  "*.*.internalNavHmacKeys",
  "req.headers.authorization",
  'req.headers["x-cvs-signature"]',
  "headers.authorization",
  'headers["x-cvs-signature"]',
] as const;

export interface CreateIndexerLoggerOptions {
  readonly level?: string;
  readonly service?: string;
  readonly network?: string;
  readonly destination?: DestinationStream;
}

const SENSITIVE_CONFIG_KEYS_LOWER: ReadonlySet<string> = new Set([
  "bearertokens",
  "hmacsecret",
  "hmackeys",
  "internalnavbearertokens",
  "internalnavhmacsecret",
  "internalnavhmackeys",
  "authorization",
  "x-cvs-signature",
]);

const URL_CREDENTIALS_RE = /(:\/\/)([^:@/\s]*):([^@/\s]+)@/g;
const SENSITIVE_QUERY_PARAM_RE =
  /^(?:password|passwd|pwd|token|apikey|api_key|key|secret|auth)$/i;
const URL_SENSITIVE_QUERY_RE =
  /([?&](?:password|passwd|pwd|token|apikey|api_key|key|secret|auth)=)([^&#\s"'<>]+)/gi;

/**
 * Redact embedded URL credentials (`://user:pass@`, `://:pass@`) and case-insensitive sensitive
 * query parameters (`password`, `passwd`, `pwd`, `token`, `apikey`, `api_key`, `key`, `secret`, `auth`)
 * anywhere inside arbitrary log or error text.
 */
export function redactUrlCredentialsInText(text: string): string {
  return text
    .replace(URL_CREDENTIALS_RE, "$1$2:***@")
    .replace(URL_SENSITIVE_QUERY_RE, "$1***");
}

/**
 * Mask password credentials embedded in a database or service URL (e.g.
 * `postgres://user:secret@db.internal:5432/cvs` -> `postgres://user:***@db.internal:5432/cvs`).
 * Leaves file paths and `:memory:` unchanged.
 */
export function redactDatabaseUrl(url: string): string {
  if (!url.includes("://")) {
    return redactUrlCredentialsInText(url);
  }
  try {
    const parsed = new URL(url);
    if (parsed.password.length > 0) {
      parsed.password = "***";
    }
    for (const key of new Set(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, "***");
      }
    }
    return redactUrlCredentialsInText(parsed.toString());
  } catch {
    return redactUrlCredentialsInText(url);
  }
}

function redactConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactConfigValue(item));
  }
  if (value !== null && typeof value === "object") {
    return redactIndexerConfig(value as Record<string, unknown>);
  }
  if (typeof value === "string") {
    return redactUrlCredentialsInText(value);
  }
  return value;
}

/**
 * Produce a log-safe deep clone of an indexer configuration object with database/service URL
 * passwords masked and auth tokens/HMAC secrets replaced with `"[REDACTED]"`.
 */
export function redactIndexerConfig<T extends Record<string, unknown>>(
  cfg: T,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cfg)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_CONFIG_KEYS_LOWER.has(lowerKey)) {
      out[key] = value === undefined ? undefined : "[REDACTED]";
      continue;
    }
    if ((lowerKey === "databaseurl" || lowerKey === "ogmiosurl") && typeof value === "string") {
      out[key] = redactDatabaseUrl(value);
      continue;
    }
    out[key] = redactConfigValue(value);
  }
  return out;
}

/** Create a structured JSON Pino logger with mandatory secret redaction paths. */
export function createIndexerLogger(opts: CreateIndexerLoggerOptions = {}): Logger {
  const base: Record<string, unknown> = {
    service: opts.service ?? "cvs-indexer",
  };
  if (opts.network !== undefined) {
    base["network"] = opts.network;
  }

  const options: LoggerOptions = {
    level: opts.level ?? "info",
    base,
    redact: {
      paths: [...INDEXER_REDACT_PATHS],
      censor: "[REDACTED]",
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  if (opts.destination !== undefined) {
    return pino(options, opts.destination);
  }
  return pino(options);
}
