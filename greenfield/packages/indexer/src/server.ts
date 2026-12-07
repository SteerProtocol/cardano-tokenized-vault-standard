// Framework-agnostic OpenAPI v1 HTTP Router, In-Process `fetch` Handler, and Native `node:http` Server
// for `@cvs/indexer` (CVS-ECOSYSTEM §6.3).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type {
  ListClaimsParams,
  ListRequestsParams,
  ListVaultsParams,
  VaultReadRequest,
} from "@cvs/client";
import type { CvsBlockIngestor } from "./ingestor.ts";
import {
  CvsReadEngine,
  ReadEngineHttpError,
  type HttpEngineResult,
  type ReadEngineOptions,
} from "./read-engine.ts";

// ----------------------------------------------------------------------------
// Framework-Agnostic Request / Response Types
// ----------------------------------------------------------------------------

export interface IndexerHttpRequest {
  readonly method: string;
  /** Path with optional query string (e.g. `"/v1/vaults?status=active"`) or full URL. */
  readonly url: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  /** Parsed JSON object OR raw JSON string. */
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
  handleRequest(req: IndexerHttpRequest): Promise<IndexerHttpResponse>;
}

export interface IndexerRouterOptions extends ReadEngineOptions {
  /** Optional CORS `Access-Control-Allow-Origin` header value. */
  readonly corsOrigin?: string;
}

const MAX_BODY_BYTES = 1_048_576; // 1 MiB safety cap
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function jsonResponse(
  status: number,
  body: unknown,
  corsOrigin?: string,
  extraHeaders?: Readonly<Record<string, string>>,
): IndexerHttpResponse {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  };
  if (corsOrigin !== undefined) {
    headers["access-control-allow-origin"] = corsOrigin;
  }
  return { status, headers, body };
}

function methodNotAllowedResponse(
  allowed: readonly string[],
  corsOrigin?: string,
): IndexerHttpResponse {
  return jsonResponse(
    405,
    {
      error: "METHOD_NOT_ALLOWED",
      message: `Method not allowed; expected ${allowed.join(", ")}`,
      allowed,
    },
    corsOrigin,
    { allow: allowed.join(", ") },
  );
}

function parseOptionalIntParam(raw: string | null, name: string): number | undefined {
  if (raw === null) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    throw new ReadEngineHttpError(400, "INVALID_QUERY_PARAM", `Invalid integer query param ${name}: ${raw}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new ReadEngineHttpError(400, "INVALID_QUERY_PARAM", `Query param ${name} out of safe integer range`);
  }
  return n;
}

function parseJsonBody(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null || raw === "") {
    return {};
  }
  if (typeof raw === "string") {
    if (utf8Encoder.encode(raw).byteLength > MAX_BODY_BYTES) {
      throw new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body is not valid JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body must be a JSON object");
}

function parseUrlParts(rawUrl: string): { readonly pathname: string; readonly searchParams: URLSearchParams } {
  if (typeof rawUrl !== "string") {
    throw new ReadEngineHttpError(400, "INVALID_URL", "Request URL must be a string");
  }
  try {
    const full = rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
      ? new URL(rawUrl)
      : new URL(rawUrl.startsWith("/") ? `http://indexer.local${rawUrl}` : `http://indexer.local/${rawUrl}`);
    return {
      pathname: full.pathname.replace(/\/+$/, "") || "/",
      searchParams: full.searchParams,
    };
  } catch {
    throw new ReadEngineHttpError(400, "INVALID_URL", `Malformed request URL: ${rawUrl}`);
  }
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ReadEngineHttpError(
      400,
      "INVALID_URL_ENCODING",
      `Malformed percent-encoding in URL path segment: ${raw}`,
    );
  }
}

function isReadEngine(x: CvsReadEngine | CvsBlockIngestor): x is CvsReadEngine {
  return x instanceof CvsReadEngine;
}

// ----------------------------------------------------------------------------
// Router Factory (ALL 10 Normative OpenAPI v1 Endpoints)
// ----------------------------------------------------------------------------

export function createIndexerRouter(
  indexer: CvsReadEngine | CvsBlockIngestor,
  opts: IndexerRouterOptions = {},
): IndexerRouter {
  const engine = isReadEngine(indexer) ? indexer : new CvsReadEngine(indexer, opts);
  const corsOrigin = opts.corsOrigin;

  async function handleRequest(req: IndexerHttpRequest): Promise<IndexerHttpResponse> {
    try {
      const method = req.method.toUpperCase();
      const { pathname, searchParams } = parseUrlParts(req.url);

      if (method === "OPTIONS" && corsOrigin !== undefined) {
        return {
          status: 204,
          headers: {
            "access-control-allow-origin": corsOrigin,
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": "content-type, accept, authorization",
          },
          body: null,
        };
      }

      let result: HttpEngineResult | null = null;

      // 1. GET /v1/health/live
      if (pathname === "/v1/health/live") {
        if (method !== "GET") {
          return methodNotAllowedResponse(["GET"], corsOrigin);
        }
        result = engine.healthLive();
      }

      // 2. GET /v1/health/ready
      else if (pathname === "/v1/health/ready") {
        if (method !== "GET") {
          return methodNotAllowedResponse(["GET"], corsOrigin);
        }
        result = engine.healthReady();
      }

      // 3. GET /v1/status
      else if (pathname === "/v1/status") {
        if (method !== "GET") {
          return methodNotAllowedResponse(["GET"], corsOrigin);
        }
        result = engine.getStatus();
      }

      // 4. GET /v1/vaults
      else if (pathname === "/v1/vaults") {
        if (method !== "GET") {
          return methodNotAllowedResponse(["GET"], corsOrigin);
        }
        const params: ListVaultsParams = {
          ...(searchParams.has("factory") ? { factory: searchParams.get("factory")! } : {}),
          ...(searchParams.has("underlying") ? { underlying: searchParams.get("underlying")! } : {}),
          ...(searchParams.has("profile")
            ? { profile: searchParams.get("profile") as ListVaultsParams["profile"] }
            : {}),
          ...(searchParams.has("status")
            ? { status: searchParams.get("status") as ListVaultsParams["status"] }
            : {}),
          ...(searchParams.has("health")
            ? { health: searchParams.get("health") as ListVaultsParams["health"] }
            : {}),
          ...(searchParams.has("modes") ? { modes: searchParams.get("modes")! } : {}),
          ...(searchParams.has("cursor") ? { cursor: searchParams.get("cursor")! } : {}),
          ...(searchParams.has("limit")
            ? { limit: parseOptionalIntParam(searchParams.get("limit"), "limit") }
            : {}),
        };
        result = engine.listVaults(params);
      }

      // 10. GET /v1/discover?share={policy}.{assetName}
      else if (pathname === "/v1/discover") {
        if (method !== "GET") {
          return methodNotAllowedResponse(["GET"], corsOrigin);
        }
        result = engine.discoverByShare(searchParams.get("share"));
      }

      // Vault-scoped routes: /v1/vaults/{vaultId}[/read|/requests|/claims|/nav]
      else if (pathname.startsWith("/v1/vaults/")) {
        const rest = pathname.slice("/v1/vaults/".length);
        const parts = rest.split("/");
        const vaultId = decodePathSegment(parts[0] ?? "");

        if (parts.length === 1) {
          // 5. GET /v1/vaults/{vaultId}
          if (method !== "GET") {
            return methodNotAllowedResponse(["GET"], corsOrigin);
          }
          result = engine.getVault(vaultId);
        } else if (parts.length === 2 && parts[1] === "read") {
          // 6. POST /v1/vaults/{vaultId}/read
          if (method !== "POST") {
            return methodNotAllowedResponse(["POST"], corsOrigin);
          }
          const bodyObj = parseJsonBody(req.body) as VaultReadRequest;
          result = engine.readVault(vaultId, bodyObj);
        } else if (parts.length === 2 && parts[1] === "requests") {
          // 7. GET /v1/vaults/{vaultId}/requests
          if (method !== "GET") {
            return methodNotAllowedResponse(["GET"], corsOrigin);
          }
          const params: ListRequestsParams = {
            ...(searchParams.has("status")
              ? { status: searchParams.get("status") as ListRequestsParams["status"] }
              : {}),
            ...(searchParams.has("controller")
              ? { controller: searchParams.get("controller")! }
              : {}),
            ...(searchParams.has("receiver") ? { receiver: searchParams.get("receiver")! } : {}),
            ...(searchParams.has("epochId") ? { epochId: searchParams.get("epochId")! } : {}),
            ...(searchParams.has("kind")
              ? { kind: searchParams.get("kind") as ListRequestsParams["kind"] }
              : {}),
            ...(searchParams.has("deliveryMode")
              ? {
                  deliveryMode: searchParams.get("deliveryMode") as ListRequestsParams["deliveryMode"],
                }
              : {}),
            ...(searchParams.has("cursor") ? { cursor: searchParams.get("cursor")! } : {}),
            ...(searchParams.has("limit")
              ? { limit: parseOptionalIntParam(searchParams.get("limit"), "limit") }
              : {}),
          };
          result = engine.listRequests(vaultId, params);
        } else if (parts.length === 2 && parts[1] === "claims") {
          // 8. GET /v1/vaults/{vaultId}/claims
          if (method !== "GET") {
            return methodNotAllowedResponse(["GET"], corsOrigin);
          }
          const params: ListClaimsParams = {
            ...(searchParams.has("status")
              ? { status: searchParams.get("status") as ListClaimsParams["status"] }
              : {}),
            ...(searchParams.has("receiver") ? { receiver: searchParams.get("receiver")! } : {}),
            ...(searchParams.has("requestRef")
              ? { requestRef: searchParams.get("requestRef")! }
              : {}),
            ...(searchParams.has("cursor") ? { cursor: searchParams.get("cursor")! } : {}),
            ...(searchParams.has("limit")
              ? { limit: parseOptionalIntParam(searchParams.get("limit"), "limit") }
              : {}),
          };
          result = engine.listClaims(vaultId, params);
        } else if (parts.length === 2 && parts[1] === "nav") {
          // 9. GET /v1/vaults/{vaultId}/nav
          if (method !== "GET") {
            return methodNotAllowedResponse(["GET"], corsOrigin);
          }
          result = engine.getNav(vaultId);
        }
      }

      if (result === null) {
        return jsonResponse(
          404,
          { error: "NOT_FOUND", message: `Route not found: ${pathname}`, details: { path: pathname } },
          corsOrigin,
        );
      }
      return jsonResponse(result.status, result.body, corsOrigin);
    } catch (err) {
      if (err instanceof ReadEngineHttpError) {
        return jsonResponse(err.status, { error: err.code, message: err.message }, corsOrigin);
      }
      return jsonResponse(
        500,
        { error: "INTERNAL_ERROR", message: "Internal server error" },
        corsOrigin,
      );
    }
  }

  return {
    engine,
    ...(corsOrigin !== undefined ? { corsOrigin } : {}),
    handleRequest,
  };
}

// ----------------------------------------------------------------------------
// In-Process `fetch` Handler (100% Sandboxed, Zero TCP Sockets — for `CvsClient` & Tests)
// ----------------------------------------------------------------------------

function makePayloadTooLargeFetchResponse(corsOrigin?: string): Response {
  const out = jsonResponse(
    413,
    { error: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 1 MiB" },
    corsOrigin,
  );
  return new Response(JSON.stringify(out.body), {
    status: out.status,
    headers: out.headers,
  });
}

async function readStreamWithByteCap(
  stream: ReadableStream<Uint8Array>,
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
        if (totalBytes > MAX_BODY_BYTES) {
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

export function createFetchHandler(router: IndexerRouter): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const upperMethod = method.toUpperCase();

    const headers: Record<string, string | undefined> = {};
    const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    h.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    let bodyText: string | undefined;
    if (init?.body !== undefined && init.body !== null) {
      const rawBody = init.body;
      if (typeof rawBody === "string") {
        if (utf8Encoder.encode(rawBody).byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        bodyText = rawBody;
      } else if (rawBody instanceof ArrayBuffer) {
        if (rawBody.byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        bodyText = utf8Decoder.decode(new Uint8Array(rawBody));
      } else if (ArrayBuffer.isView(rawBody)) {
        if (rawBody.byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        bodyText = utf8Decoder.decode(
          new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength),
        );
      } else if (typeof Blob !== "undefined" && rawBody instanceof Blob) {
        if (rawBody.size > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        const t = await rawBody.text();
        if (utf8Encoder.encode(t).byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        bodyText = t;
      } else if (rawBody instanceof URLSearchParams) {
        const s = rawBody.toString();
        if (utf8Encoder.encode(s).byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        bodyText = s;
      } else if (typeof ReadableStream !== "undefined" && rawBody instanceof ReadableStream) {
        const bytes = await readStreamWithByteCap(rawBody as ReadableStream<Uint8Array>);
        if (bytes === null) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        if (bytes.byteLength > 0) {
          bodyText = utf8Decoder.decode(bytes);
        }
      } else {
        const s = String(rawBody);
        if (utf8Encoder.encode(s).byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        bodyText = s;
      }
    } else if (input instanceof Request && upperMethod !== "GET" && upperMethod !== "HEAD") {
      if (input.body !== null) {
        const bytes = await readStreamWithByteCap(input.body);
        if (bytes === null) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        if (bytes.byteLength > 0) {
          bodyText = utf8Decoder.decode(bytes);
        }
      } else {
        const buf = await input.arrayBuffer();
        if (buf.byteLength > MAX_BODY_BYTES) {
          return makePayloadTooLargeFetchResponse(router.corsOrigin);
        }
        if (buf.byteLength > 0) {
          bodyText = utf8Decoder.decode(new Uint8Array(buf));
        }
      }
    }

    const res = await router.handleRequest({
      method: upperMethod,
      url,
      headers,
      body: bodyText,
    });

    const payload = res.body === null ? null : JSON.stringify(res.body);
    return new Response(payload, {
      status: res.status,
      headers: res.headers,
    });
  };
}

// ----------------------------------------------------------------------------
// Native `node:http` Production Server
// ----------------------------------------------------------------------------

function readNodeRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let overflowed = false;

    const finishResolve = (value: string): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const clHeader = req.headers["content-length"];
    const clRaw = Array.isArray(clHeader) ? clHeader[0] : clHeader;
    if (clRaw !== undefined) {
      const clNum = Number(clRaw.trim());
      if (Number.isFinite(clNum) && clNum > MAX_BODY_BYTES) {
        overflowed = true;
        req.pause();
        finishReject(
          new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB"),
        );
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer | string) => {
      if (overflowed || settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        overflowed = true;
        chunks.length = 0;
        req.pause();
        finishReject(
          new ReadEngineHttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB"),
        );
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (overflowed || settled) return;
      finishResolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("aborted", () => {
      finishReject(new ReadEngineHttpError(400, "REQUEST_ABORTED", "Request stream aborted"));
    });

    req.on("close", () => {
      if (!settled && !req.complete) {
        finishReject(
          new ReadEngineHttpError(400, "REQUEST_ABORTED", "Request stream closed prematurely"),
        );
      }
    });

    req.on("error", (err: Error) => {
      finishReject(err);
    });
  });
}

export function createNodeHttpServer(router: IndexerRouter): Server {
  const corsOrigin = router.corsOrigin;
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const method = req.method ?? "GET";
        const upperMethod = method.toUpperCase();
        const url = req.url ?? "/";
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        }
        const body =
          upperMethod === "POST" || upperMethod === "PUT" || upperMethod === "PATCH"
            ? await readNodeRequestBody(req)
            : undefined;

        const out = await router.handleRequest({ method: upperMethod, url, headers, body });
        if (!res.headersSent) {
          res.writeHead(out.status, out.headers);
        }
        if (!res.writableEnded) {
          if (out.body === null) {
            res.end();
          } else {
            res.end(JSON.stringify(out.body));
          }
        }
      } catch (err) {
        const isHttpErr = err instanceof ReadEngineHttpError;
        const status = isHttpErr ? err.status : 500;
        const code = isHttpErr ? err.code : "INTERNAL_ERROR";
        const message = isHttpErr ? err.message : "Internal server error";
        const errHeaders: Record<string, string> = {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        };
        if (corsOrigin !== undefined) {
          errHeaders["access-control-allow-origin"] = corsOrigin;
        }
        if (status === 413) {
          errHeaders["connection"] = "close";
        }
        if (!res.headersSent) {
          res.writeHead(status, errHeaders);
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: code, message }));
        }
      }
    })();
  });
}
