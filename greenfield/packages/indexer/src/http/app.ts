// Hono HTTP application factory for `@cvs/indexer` OpenAPI v1 API.
// Preserves URL/encoding guards, CORS preflight before 405, 1 MiB streaming body cap,
// and consistent `content-type` + `cache-control: no-store` headers on every JSON response.

import { Hono, type Context } from "hono";
import { redactUrlCredentialsInText, type Logger } from "../ops/logger.ts";
import { normalizeMetricsMethod, type IndexerMetrics } from "../ops/metrics.ts";
import { CvsReadEngine, ReadEngineHttpError } from "../read-engine.ts";
import { compileInternalAuth, type InternalNavAuthConfig } from "./auth.ts";
import { registerHealthRoutes, type HttpResponseHelpers } from "./routes/health.ts";
import { registerInternalRoutes, type NavCommitteeConfig } from "./routes/internal.ts";
import { registerVaultRoutes, type VaultRouteHelpers } from "./routes/vaults.ts";

export const MAX_BODY_BYTES = 1_048_576; // 1 MiB safety cap

const CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
const CORS_ALLOW_HEADERS =
  "content-type, accept, authorization, x-cvs-timestamp, x-cvs-signature, x-cvs-key-id";

export interface IndexerAppOptions {
  /** Optional CORS `Access-Control-Allow-Origin` header value. */
  readonly corsOrigin?: string;
  /** Authentication config for `POST /v1/internal/nav-snapshots` (fail-closed when omitted). */
  readonly internalAuth?: InternalNavAuthConfig;
  /** Optional Ed25519 valuation committees keyed by `vaultId` or `valuationValidator`. */
  readonly navCommittees?: Readonly<Record<string, NavCommitteeConfig>>;
  /** When `true`, reject `POST /v1/internal/nav-snapshots` unless a matching committee verifies signatures. */
  readonly requireCommitteeVerification?: boolean;
  /** Optional isolated Prometheus metrics collector for HTTP & internal NAV telemetry. */
  readonly metrics?: IndexerMetrics;
  /** Optional structured Pino logger for HTTP request/error logging. */
  readonly logger?: Logger;
  /** When `true` and `metrics` is supplied, mounts `GET /metrics` outside `/v1/*` (default `false`). */
  readonly exposeMetricsEndpoint?: boolean;
}

export interface IndexerHonoApp {
  readonly app: Hono;
  readonly corsOrigin?: string;
  fetch(request: Request): Promise<Response>;
}

export function buildJsonHeaders(
  corsOrigin?: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  };
  if (corsOrigin !== undefined) {
    headers["access-control-allow-origin"] = corsOrigin;
  }
  return headers;
}

export function makeJsonWebResponse(
  status: number,
  body: unknown,
  corsOrigin?: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: buildJsonHeaders(corsOrigin, extraHeaders),
  });
}

export async function readStreamWithByteCap(
  stream: ReadableStream<Uint8Array>,
  maxBytes = MAX_BODY_BYTES,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          chunks.length = 0;
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readRequestBodyBytesWithCap(
  req: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<Uint8Array> {
  const clHeader = req.headers.get("content-length");
  if (clHeader !== null) {
    const clNum = Number(clHeader.trim());
    if (Number.isFinite(clNum) && clNum > maxBytes) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
  }

  if (req.body !== null) {
    const bytes = await readStreamWithByteCap(req.body, maxBytes);
    if (bytes === null) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
    return bytes;
  }

  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
  }
  return new Uint8Array(buf);
}

export function normalizeAndValidateUrl(rawUrl: string): {
  readonly normalizedUrl: string;
  readonly pathname: string;
} {
  if (typeof rawUrl !== "string") {
    throw new ReadEngineHttpError(400, "INVALID_URL", "Request URL must be a string");
  }
  let parsed: URL;
  try {
    parsed =
      rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
        ? new URL(rawUrl)
        : new URL(
            rawUrl.startsWith("/")
              ? `http://indexer.local${rawUrl}`
              : `http://indexer.local/${rawUrl}`,
          );
  } catch {
    throw new ReadEngineHttpError(400, "INVALID_URL", `Malformed request URL: ${rawUrl}`);
  }

  const normalizedPathname = parsed.pathname.replace(/\/+$/, "") || "/";
  for (const segment of normalizedPathname.split("/")) {
    try {
      decodeURIComponent(segment);
    } catch {
      throw new ReadEngineHttpError(
        400,
        "INVALID_URL_ENCODING",
        `Malformed percent-encoding in URL path segment: ${segment}`,
      );
    }
  }

  parsed.pathname = normalizedPathname;
  return {
    normalizedUrl: parsed.toString(),
    pathname: normalizedPathname,
  };
}

export function createIndexerApp(
  engine: CvsReadEngine,
  opts: IndexerAppOptions = {},
): IndexerHonoApp {
  const corsOrigin = opts.corsOrigin;
  const app = new Hono({ strict: false });

  // Optional Prometheus metrics & structured request logging middleware
  if (opts.metrics !== undefined || opts.logger !== undefined) {
    const metrics = opts.metrics;
    const logger = opts.logger;
    app.use("*", async (c: Context, next) => {
      const startNs = process.hrtime.bigint();
      try {
        await next();
      } finally {
        const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
        let pathname = c.req.path;
        try {
          pathname = new URL(c.req.url).pathname.replace(/\/+$/, "") || "/";
        } catch {
          // keep c.req.path
        }
        const method = c.req.method.toUpperCase();
        const status = c.res.status;
        metrics?.recordHttpRequest(
          normalizeMetricsMethod(method),
          pathname,
          status,
          durationSec,
        );
        logger?.info(
          {
            req: { method, path: pathname },
            status,
            durationMs: Math.round(durationSec * 1000 * 100) / 100,
          },
          "http request",
        );
      }
    });
  }

  // CORS preflight runs BEFORE 405 method guards on all paths when corsOrigin is configured.
  app.use("*", async (c: Context, next) => {
    if (corsOrigin !== undefined && c.req.method.toUpperCase() === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": corsOrigin,
          "access-control-allow-methods": CORS_ALLOW_METHODS,
          "access-control-allow-headers": CORS_ALLOW_HEADERS,
        },
      });
    }
    await next();
  });

  const baseHelpers: HttpResponseHelpers = {
    json: (_c: Context, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>) =>
      makeJsonWebResponse(status, body, corsOrigin, extraHeaders),
    methodNotAllowed: (allowed: readonly string[]) => (_c: Context) =>
      makeJsonWebResponse(
        405,
        {
          error: "METHOD_NOT_ALLOWED",
          message: `Method not allowed; expected ${allowed.join(", ")}`,
          allowed,
        },
        corsOrigin,
        { allow: allowed.join(", ") },
      ),
  };

  const vaultHelpers: VaultRouteHelpers = {
    ...baseHelpers,
    readRawBodyBytes: (req: Request) => readRequestBodyBytesWithCap(req, MAX_BODY_BYTES),
  };

  registerHealthRoutes(app, engine, baseHelpers);
  registerVaultRoutes(app, engine, vaultHelpers);
  registerInternalRoutes(app, engine, vaultHelpers, {
    auth: compileInternalAuth(opts.internalAuth),
    navCommittees: opts.navCommittees,
    requireCommitteeVerification: opts.requireCommitteeVerification,
    metrics: opts.metrics,
  });

  if (opts.exposeMetricsEndpoint === true && opts.metrics !== undefined) {
    const metrics = opts.metrics;
    app.get("/metrics", async () => {
      await metrics.refreshNavStaleness(engine.ingestor.db).catch(() => undefined);
      const body = await metrics.renderMetrics();
      const headers: Record<string, string> = {
        "content-type": metrics.contentType,
        "cache-control": "no-store",
      };
      if (corsOrigin !== undefined) {
        headers["access-control-allow-origin"] = corsOrigin;
      }
      return new Response(body, { status: 200, headers });
    });
    app.all("/metrics", baseHelpers.methodNotAllowed(["GET"]));
  }

  app.notFound((c: Context) => {
    let pathname = "/";
    try {
      pathname = new URL(c.req.url).pathname.replace(/\/+$/, "") || "/";
    } catch {
      pathname = c.req.path;
    }
    return makeJsonWebResponse(
      404,
      {
        error: "NOT_FOUND",
        message: `Route not found: ${pathname}`,
        details: { path: pathname },
      },
      corsOrigin,
    );
  });

  app.onError((err: Error, c: Context) => {
    if (err instanceof ReadEngineHttpError) {
      return makeJsonWebResponse(
        err.status,
        { error: err.code, message: err.message },
        corsOrigin,
        err.status === 413 ? { connection: "close" } : undefined,
      );
    }
    opts.logger?.error(
      {
        err: redactUrlCredentialsInText(err.message),
        req: {
          method: c.req.method.toUpperCase(),
          path: c.req.path,
        },
      },
      "unhandled http error",
    );
    return makeJsonWebResponse(
      500,
      { error: "INTERNAL_ERROR", message: "Internal server error" },
      corsOrigin,
    );
  });

  async function fetch(request: Request): Promise<Response> {
    const startNs = opts.metrics !== undefined ? process.hrtime.bigint() : 0n;
    const recordEarlyRejection = (status: number): void => {
      if (opts.metrics === undefined) return;
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      opts.metrics.recordHttpRequest(
        normalizeMetricsMethod(request.method),
        "/unmatched",
        status,
        durationSec,
      );
    };

    let normalizedUrl: string;
    try {
      ({ normalizedUrl } = normalizeAndValidateUrl(request.url));
    } catch (err) {
      if (err instanceof ReadEngineHttpError) {
        recordEarlyRejection(err.status);
        return makeJsonWebResponse(err.status, { error: err.code, message: err.message }, corsOrigin);
      }
      recordEarlyRejection(400);
      return makeJsonWebResponse(
        400,
        { error: "INVALID_URL", message: "Malformed request URL" },
        corsOrigin,
      );
    }

    const clHeader = request.headers.get("content-length");
    if (clHeader !== null) {
      const clNum = Number(clHeader.trim());
      if (Number.isFinite(clNum) && clNum > MAX_BODY_BYTES) {
        recordEarlyRejection(413);
        return makeJsonWebResponse(
          413,
          { error: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 1 MiB" },
          corsOrigin,
          { connection: "close" },
        );
      }
    }

    let effectiveRequest = request;
    if (normalizedUrl !== request.url) {
      const method = request.method.toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
      const init: RequestInit & { duplex?: "half" } = {
        method,
        headers: request.headers,
        ...(hasBody ? { body: request.body, duplex: "half" } : {}),
      };
      effectiveRequest = new Request(normalizedUrl, init);
    }

    return app.fetch(effectiveRequest);
  }

  return {
    app,
    ...(corsOrigin !== undefined ? { corsOrigin } : {}),
    fetch,
  };
}
