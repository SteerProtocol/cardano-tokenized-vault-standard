// Thin facade over the modular Hono + `@hono/node-server` + Zod HTTP layer
// preserving `createIndexerRouter`, `createFetchHandler`, and `createNodeHttpServer`
// exports 1-to-1 for `@cvs/indexer` (CVS-ECOSYSTEM §6.3).

import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import type { Hono } from "hono";
import type { CvsBlockIngestor } from "./ingestor.ts";
import {
  CvsReadEngine,
  ReadEngineHttpError,
  type ReadEngineOptions,
} from "./read-engine.ts";
import {
  MAX_BODY_BYTES,
  buildJsonHeaders,
  createIndexerApp,
  makeJsonWebResponse,
  normalizeAndValidateUrl,
  readRequestBodyBytesWithCap,
  type IndexerAppOptions,
} from "./http/app.ts";
import type { InternalNavAuthConfig } from "./http/auth.ts";
import type { NavCommitteeConfig } from "./http/routes/internal.ts";

export type { InternalNavAuthConfig, NavCommitteeConfig };

// ----------------------------------------------------------------------------
// Framework-Agnostic Request / Response Types
// ----------------------------------------------------------------------------

export interface IndexerHttpRequest {
  readonly method: string;
  /** Path with optional query string (e.g. `"/v1/vaults?status=active"`) or full URL. */
  readonly url: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  /** Parsed JSON object, raw JSON string, or raw bytes. */
  readonly body?: unknown;
}

export interface IndexerHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface IndexerRouter {
  readonly engine: CvsReadEngine;
  readonly corsOrigin?: string;
  readonly app?: Hono;
  readonly fetch?: (request: Request) => Promise<Response>;
  handleRequest(req: IndexerHttpRequest): Promise<IndexerHttpResponse>;
}

export interface IndexerRouterOptions extends ReadEngineOptions, IndexerAppOptions {}

const utf8Encoder = new TextEncoder();

function isReadEngine(x: CvsReadEngine | CvsBlockIngestor): x is CvsReadEngine {
  return x instanceof CvsReadEngine;
}

function serializeDirectBody(raw: unknown): Uint8Array | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (typeof raw === "string") {
    if (raw.length > MAX_BODY_BYTES) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
    const encoded = utf8Encoder.encode(raw);
    if (encoded.byteLength > MAX_BODY_BYTES) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
    return encoded;
  }
  if (raw instanceof Uint8Array) {
    if (raw.byteLength > MAX_BODY_BYTES) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
    return raw;
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength > MAX_BODY_BYTES) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
    return new Uint8Array(raw);
  }
  const encoded = utf8Encoder.encode(JSON.stringify(raw));
  if (encoded.byteLength > MAX_BODY_BYTES) {
    throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
  }
  return encoded;
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

// ----------------------------------------------------------------------------
// Router Factory (All 11 Normative OpenAPI v1 Endpoints via Hono)
// ----------------------------------------------------------------------------

export function createIndexerRouter(
  indexer: CvsReadEngine | CvsBlockIngestor,
  opts: IndexerRouterOptions = {},
): IndexerRouter {
  const engine = isReadEngine(indexer) ? indexer : new CvsReadEngine(indexer, opts);
  const corsOrigin = opts.corsOrigin;
  const honoApp = createIndexerApp(engine, opts);

  async function handleRequest(req: IndexerHttpRequest): Promise<IndexerHttpResponse> {
    try {
      const method = req.method.toUpperCase();
      const { normalizedUrl } = normalizeAndValidateUrl(req.url);
      const bodyBytes = serializeDirectBody(req.body);

      const headers = new Headers();
      if (req.headers) {
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) {
            headers.set(k, v);
          }
        }
      }

      const init: RequestInit = {
        method,
        headers,
        ...(bodyBytes !== undefined && method !== "GET" && method !== "HEAD"
          ? { body: toArrayBufferCopy(bodyBytes) }
          : {}),
      };

      const res = await honoApp.fetch(new Request(normalizedUrl, init));
      const resHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        resHeaders[k.toLowerCase()] = v;
      });

      if (res.status === 204) {
        return { status: 204, headers: resHeaders, body: null };
      }
      const text = await res.text();
      const contentType = resHeaders["content-type"] ?? "";
      const parsedBody =
        text.length === 0
          ? null
          : contentType.includes("application/json")
            ? (JSON.parse(text) as unknown)
            : text;
      return { status: res.status, headers: resHeaders, body: parsedBody };
    } catch (err) {
      if (err instanceof ReadEngineHttpError) {
        return {
          status: err.status,
          headers: buildJsonHeaders(corsOrigin),
          body: { error: err.code, message: err.message },
        };
      }
      return {
        status: 500,
        headers: buildJsonHeaders(corsOrigin),
        body: { error: "INTERNAL_ERROR", message: "Internal server error" },
      };
    }
  }

  return {
    engine,
    ...(corsOrigin !== undefined ? { corsOrigin } : {}),
    app: honoApp.app,
    fetch: honoApp.fetch,
    handleRequest,
  };
}

// ----------------------------------------------------------------------------
// In-Process `fetch` Handler (100% Sandboxed, Zero TCP Sockets — for `CvsClient` & Tests)
// ----------------------------------------------------------------------------

function toWebRequest(input: string | URL | Request, init?: RequestInit): Request {
  if (input instanceof Request && init === undefined) {
    return input;
  }
  const target =
    typeof input === "string" && !input.includes("://")
      ? input.startsWith("/")
        ? `http://indexer.local${input}`
        : `http://indexer.local/${input}`
      : input;
  if (
    init?.body !== undefined &&
    init.body !== null &&
    typeof ReadableStream !== "undefined" &&
    init.body instanceof ReadableStream
  ) {
    return new Request(target, { ...init, duplex: "half" } as RequestInit);
  }
  return new Request(target, init);
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw createAbortError();
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export function createFetchHandler(router: IndexerRouter): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal =
      init !== undefined && "signal" in init
        ? init.signal
        : input instanceof Request
          ? input.signal
          : undefined;
    if (signal?.aborted) {
      throw createAbortError();
    }

    let req: Request;
    try {
      req = toWebRequest(input, init);
    } catch {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return makeJsonWebResponse(
        400,
        { error: "INVALID_URL", message: `Malformed request URL: ${rawUrl}` },
        router.corsOrigin,
      );
    }

    if (router.fetch !== undefined) {
      return raceWithAbortSignal(router.fetch(req), signal);
    }

    return raceWithAbortSignal(
      (async () => {
        const upperMethod = req.method.toUpperCase();
        const headers: Record<string, string | undefined> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });

        let bodyBytes: Uint8Array | undefined;
        if (upperMethod !== "GET" && upperMethod !== "HEAD" && req.body !== null) {
          try {
            const bytes = await readRequestBodyBytesWithCap(req, MAX_BODY_BYTES);
            if (bytes.byteLength > 0) {
              bodyBytes = bytes;
            }
          } catch (err) {
            if (err instanceof ReadEngineHttpError) {
              return makeJsonWebResponse(
                err.status,
                { error: err.code, message: err.message },
                router.corsOrigin,
              );
            }
            throw err;
          }
        }

        const res = await router.handleRequest({
          method: upperMethod,
          url: req.url,
          headers,
          body: bodyBytes,
        });

        const contentType = res.headers["content-type"] ?? "";
        const payload =
          res.body === null
            ? null
            : typeof res.body === "string" && !contentType.includes("application/json")
              ? res.body
              : JSON.stringify(res.body);
        return new Response(payload, {
          status: res.status,
          headers: res.headers,
        });
      })(),
      signal,
    );
  };
}

// ----------------------------------------------------------------------------
// Production `node:http` Server via `@hono/node-server`
// ----------------------------------------------------------------------------

export function createNodeHttpServer(router: IndexerRouter): Server {
  const fetchFn = router.fetch ?? createFetchHandler(router);
  return createAdaptorServer({
    fetch: (request: Request) => fetchFn(request),
  }) as Server;
}
