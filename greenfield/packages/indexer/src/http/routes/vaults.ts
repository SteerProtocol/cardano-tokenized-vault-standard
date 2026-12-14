// Vault, Async Request/Claim, NAV & Discovery HTTP routes with Zod validation.

import type {
  ListClaimsParams,
  ListRequestsParams,
  ListVaultsParams,
  VaultReadRequest,
} from "@cvs/client";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { CvsReadEngine, ReadEngineHttpError } from "../../read-engine.ts";
import type { HttpResponseHelpers } from "./health.ts";

export interface VaultRouteHelpers extends HttpResponseHelpers {
  readRawBodyBytes(req: Request): Promise<Uint8Array>;
}

const UINT_PARAM_SCHEMA = z
  .string()
  .regex(/^[0-9]+$/)
  .transform((v) => Number(v))
  .refine((n) => Number.isSafeInteger(n), "Out of safe integer range");

const ListVaultsQuerySchema = z.object({
  factory: z.string().optional(),
  underlying: z.string().optional(),
  profile: z.string().optional(),
  status: z.string().optional(),
  health: z.string().optional(),
  modes: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.string().optional(),
});

const ListRequestsQuerySchema = z.object({
  status: z.string().optional(),
  controller: z.string().optional(),
  receiver: z.string().optional(),
  epochId: z.string().optional(),
  kind: z.string().optional(),
  deliveryMode: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.string().optional(),
});

const ListClaimsQuerySchema = z.object({
  status: z.string().optional(),
  receiver: z.string().optional(),
  requestRef: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.string().optional(),
});

const JsonObjectSchema = z.record(z.unknown());
const utf8Decoder = new TextDecoder();

function extractSearchParamsRecord(urlStr: string): Record<string, string> {
  const sp = new URL(urlStr).searchParams;
  const out: Record<string, string> = {};
  for (const [k, v] of sp.entries()) {
    if (!(k in out)) {
      out[k] = v;
    }
  }
  return out;
}

function parseOptionalIntParam(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = UINT_PARAM_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    throw new ReadEngineHttpError(
      400,
      "INVALID_QUERY_PARAM",
      `Invalid integer query param ${name}: ${raw}`,
    );
  }
  return parsed.data;
}

function parseReadRequestBody(rawBytes: Uint8Array): VaultReadRequest {
  if (rawBytes.byteLength === 0) {
    return {};
  }
  const text = utf8Decoder.decode(rawBytes);
  if (text.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body is not valid JSON");
  }
  const objCheck = JsonObjectSchema.safeParse(parsed);
  if (!objCheck.success) {
    throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body must be a JSON object");
  }
  return objCheck.data as VaultReadRequest;
}

export function registerVaultRoutes(
  app: Hono,
  engine: CvsReadEngine,
  helpers: VaultRouteHelpers,
): void {
  // 4. GET /v1/vaults
  app.get("/v1/vaults", async (c: Context) => {
    const rawQuery = ListVaultsQuerySchema.parse(extractSearchParamsRecord(c.req.url));
    const params: ListVaultsParams = {
      ...(rawQuery.factory !== undefined ? { factory: rawQuery.factory } : {}),
      ...(rawQuery.underlying !== undefined ? { underlying: rawQuery.underlying } : {}),
      ...(rawQuery.profile !== undefined
        ? { profile: rawQuery.profile as ListVaultsParams["profile"] }
        : {}),
      ...(rawQuery.status !== undefined
        ? { status: rawQuery.status as ListVaultsParams["status"] }
        : {}),
      ...(rawQuery.health !== undefined
        ? { health: rawQuery.health as ListVaultsParams["health"] }
        : {}),
      ...(rawQuery.modes !== undefined ? { modes: rawQuery.modes } : {}),
      ...(rawQuery.cursor !== undefined ? { cursor: rawQuery.cursor } : {}),
      ...(rawQuery.limit !== undefined
        ? { limit: parseOptionalIntParam(rawQuery.limit, "limit") }
        : {}),
    };
    const res = await engine.listVaults(params);
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/vaults", helpers.methodNotAllowed(["GET"]));

  // 10. GET /v1/discover
  app.get("/v1/discover", async (c: Context) => {
    const share = new URL(c.req.url).searchParams.get("share");
    const res = await engine.discoverByShare(share);
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/discover", helpers.methodNotAllowed(["GET"]));

  // 5. GET /v1/vaults/{vaultId}
  app.get("/v1/vaults/:vaultId", async (c) => {
    const res = await engine.getVault(c.req.param("vaultId") ?? "");
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/vaults/:vaultId", helpers.methodNotAllowed(["GET"]));

  // 6. POST /v1/vaults/{vaultId}/read
  app.post("/v1/vaults/:vaultId/read", async (c) => {
    const rawBytes = await helpers.readRawBodyBytes(c.req.raw);
    const bodyObj = parseReadRequestBody(rawBytes);
    const res = await engine.readVault(c.req.param("vaultId") ?? "", bodyObj);
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/vaults/:vaultId/read", helpers.methodNotAllowed(["POST"]));

  // 7. GET /v1/vaults/{vaultId}/requests
  app.get("/v1/vaults/:vaultId/requests", async (c) => {
    const rawQuery = ListRequestsQuerySchema.parse(extractSearchParamsRecord(c.req.url));
    const params: ListRequestsParams = {
      ...(rawQuery.status !== undefined
        ? { status: rawQuery.status as ListRequestsParams["status"] }
        : {}),
      ...(rawQuery.controller !== undefined ? { controller: rawQuery.controller } : {}),
      ...(rawQuery.receiver !== undefined ? { receiver: rawQuery.receiver } : {}),
      ...(rawQuery.epochId !== undefined ? { epochId: rawQuery.epochId } : {}),
      ...(rawQuery.kind !== undefined ? { kind: rawQuery.kind as ListRequestsParams["kind"] } : {}),
      ...(rawQuery.deliveryMode !== undefined
        ? { deliveryMode: rawQuery.deliveryMode as ListRequestsParams["deliveryMode"] }
        : {}),
      ...(rawQuery.cursor !== undefined ? { cursor: rawQuery.cursor } : {}),
      ...(rawQuery.limit !== undefined
        ? { limit: parseOptionalIntParam(rawQuery.limit, "limit") }
        : {}),
    };
    const res = await engine.listRequests(c.req.param("vaultId") ?? "", params);
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/vaults/:vaultId/requests", helpers.methodNotAllowed(["GET"]));

  // 8. GET /v1/vaults/{vaultId}/claims
  app.get("/v1/vaults/:vaultId/claims", async (c) => {
    const rawQuery = ListClaimsQuerySchema.parse(extractSearchParamsRecord(c.req.url));
    const params: ListClaimsParams = {
      ...(rawQuery.status !== undefined
        ? { status: rawQuery.status as ListClaimsParams["status"] }
        : {}),
      ...(rawQuery.receiver !== undefined ? { receiver: rawQuery.receiver } : {}),
      ...(rawQuery.requestRef !== undefined ? { requestRef: rawQuery.requestRef } : {}),
      ...(rawQuery.cursor !== undefined ? { cursor: rawQuery.cursor } : {}),
      ...(rawQuery.limit !== undefined
        ? { limit: parseOptionalIntParam(rawQuery.limit, "limit") }
        : {}),
    };
    const res = await engine.listClaims(c.req.param("vaultId") ?? "", params);
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/vaults/:vaultId/claims", helpers.methodNotAllowed(["GET"]));

  // 9. GET /v1/vaults/{vaultId}/nav
  app.get("/v1/vaults/:vaultId/nav", async (c) => {
    const res = await engine.getNav(c.req.param("vaultId") ?? "");
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/vaults/:vaultId/nav", helpers.methodNotAllowed(["GET"]));
}
