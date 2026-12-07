// Browser/Edge-safe typed `fetch` OpenAPI v1 Client for `@cvs/indexer` (CVS-ECOSYSTEM §5.2 & §6.3).
// Implements all 10 normative v1 endpoints, fail-closed `409 BASIS_MISMATCH` handling with opt-in
// pinned-key retry, hardened cursor pagination, and atomic local `@cvs/core` sync quote verification.
// STRICT: Zero Node globals, zero WASM.

import {
  MAX_ENTRY_EXIT_BPS,
  MAX_MGMT_BPS,
  MAX_NAV_DEV_BPS,
  MAX_PERF_BPS,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  accrueFees,
  evalPause,
  navWithinCircuitBreaker,
  owedFeesOf,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  ratchetHwmOnReentry,
  validPosixMs,
  validSQty,
  validUQty,
  validUQtyPos,
  type Address,
  type FeeSchedule,
  type FeeState,
  type Hash28,
  type HealthState,
  type HexString,
  type PauseState,
  type Quote,
} from "@cvs/core";
import type {
  BasisCursor,
  BasisMismatchErrorBody,
  ClaimDto,
  DiscoverVaultDto,
  ExpectedBasis,
  FeeStateDto,
  HealthLiveResponse,
  HealthReadyResponse,
  HealthStateDto,
  IndexerStatusDto,
  ListClaimsParams,
  ListRequestsParams,
  ListVaultsParams,
  PaginatedResponse,
  PauseStateDto,
  RequestDto,
  SyncPreviewOp,
  VaultNavReportDto,
  VaultReadQuoteItem,
  VaultReadRequest,
  VaultReadResponse,
  VaultSnapshotDto,
  VaultSummaryDto,
} from "./types.ts";

const UQTY_RE = /^(0|[1-9][0-9]*)$/;
const SQTY_RE = /^(0|-?[1-9][0-9]*)$/;
const HEX28_RE = /^[0-9a-fA-F]{56}$/;
const HEX32_RE = /^[0-9a-fA-F]{64}$/;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-fA-F]{2}){0,32}$/;
const OUTREF_RE = /^[0-9a-fA-F]{64}#(0|[1-9][0-9]*)$/;

const BASIS_KEYS = [
  "slot",
  "blockHash",
  "stateRef",
  "sequence",
  "configVersion",
  "strategyNonce",
] as const;

type BasisKey = (typeof BASIS_KEYS)[number];

const ZERO_ADDRESS: Address = {
  paymentCredential: { type: "VerificationKey", hash: "00".repeat(28) },
  stakeCredential: null,
};

/** Strictly parse a canonical base-10 unsigned 128-bit quantity string (`uqty`). */
export function parseUQty(raw: unknown): bigint {
  if (typeof raw !== "string" || !UQTY_RE.test(raw)) {
    throw new Error(`Invalid UQty decimal string: ${String(raw)}`);
  }
  const value = BigInt(raw);
  if (!validUQty(value)) {
    throw new Error(`UQty out of 128-bit bounds: ${raw}`);
  }
  return value;
}

/** Strictly parse a canonical base-10 signed 128-bit quantity string (`sqty`). */
export function parseSQty(raw: unknown): bigint {
  if (typeof raw !== "string" || !SQTY_RE.test(raw)) {
    throw new Error(`Invalid SQty decimal string: ${String(raw)}`);
  }
  const value = BigInt(raw);
  if (!validSQty(value)) {
    throw new Error(`SQty out of 128-bit bounds: ${raw}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid CvsClient baseUrl: ${baseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`CvsClient baseUrl must use http: or https: protocol, got ${parsed.protocol}`);
  }
  if (!parsed.host) {
    throw new Error(`CvsClient baseUrl must include a host: ${baseUrl}`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`CvsClient baseUrl must not contain query or fragment: ${baseUrl}`);
  }
  return baseUrl.replace(/\/+$/, "");
}

function validateVaultId(vaultId: string): Hash28 {
  if (typeof vaultId !== "string" || !HEX28_RE.test(vaultId)) {
    throw new Error(`Invalid vaultId (expected 56 hex chars): ${String(vaultId)}`);
  }
  return vaultId.toLowerCase();
}

function validateFactory(factory: string): Hash28 | "none" {
  if (factory === "none") return "none";
  if (typeof factory !== "string" || !HEX28_RE.test(factory)) {
    throw new Error(`Invalid factory filter (expected "none" or 56 hex chars): ${String(factory)}`);
  }
  return factory.toLowerCase();
}

function validateSharePolicy(sharePolicy: string): Hash28 {
  if (typeof sharePolicy !== "string" || !HEX28_RE.test(sharePolicy)) {
    throw new Error(`Invalid sharePolicy (expected 56 hex chars): ${String(sharePolicy)}`);
  }
  return sharePolicy.toLowerCase();
}

function validateShareAssetNameHex(assetNameHex: string): HexString {
  if (typeof assetNameHex !== "string" || !ASSET_NAME_HEX_RE.test(assetNameHex)) {
    throw new Error(
      `Invalid shareAssetNameHex (expected even 0..64 hex chars): ${String(assetNameHex)}`,
    );
  }
  return assetNameHex.toLowerCase();
}

function validateLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error(`Invalid pagination limit (expected integer 1..100): ${String(limit)}`);
  }
  return limit;
}

function validateMaxRetries(maxRetries: number): number {
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 20) {
    throw new Error(`Invalid maxBasisRetries (expected integer 0..20): ${String(maxRetries)}`);
  }
  return maxRetries;
}

function validateMaxPages(maxPages: number): number {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error(`Invalid maxPages (expected integer >= 1): ${String(maxPages)}`);
  }
  return maxPages;
}

function validateAsOfPosixMs(ms: number): number {
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || !validPosixMs(BigInt(ms))) {
    throw new Error(`Invalid asOfPosixMs: ${String(ms)}`);
  }
  return ms;
}

function parsePosixMs(raw: unknown, fieldName: string): bigint {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid ${fieldName} POSIX ms number: ${String(raw)}`);
    }
    const v = BigInt(raw);
    if (!validPosixMs(v)) {
      throw new Error(`${fieldName} POSIX ms out of bounds: ${String(raw)}`);
    }
    return v;
  }
  if (typeof raw === "string" && UQTY_RE.test(raw)) {
    const v = BigInt(raw);
    if (!validPosixMs(v)) {
      throw new Error(`${fieldName} POSIX ms out of bounds: ${raw}`);
    }
    return v;
  }
  throw new Error(`Invalid ${fieldName} POSIX ms value: ${String(raw)}`);
}

function parseBps(raw: unknown, maxBps: bigint, fieldName: string): bigint {
  let value: bigint;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid ${fieldName}: ${String(raw)}`);
    }
    value = BigInt(raw);
  } else {
    value = parseUQty(raw);
  }
  if (value < 0n || value > maxBps) {
    throw new Error(`${fieldName} out of bounds (0..${maxBps.toString()}): ${value.toString()}`);
  }
  return value;
}

function isValidBasisCursor(value: unknown): value is BasisCursor {
  if (!isRecord(value)) return false;
  const slot = value["slot"];
  const blockHash = value["blockHash"];
  const stateRef = value["stateRef"];
  const sequence = value["sequence"];
  const configVersion = value["configVersion"];
  const strategyNonce = value["strategyNonce"];

  if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) return false;
  if (typeof blockHash !== "string" || !HEX32_RE.test(blockHash)) return false;
  if (stateRef !== null && (typeof stateRef !== "string" || !OUTREF_RE.test(stateRef))) {
    return false;
  }
  if (typeof sequence !== "string" || !UQTY_RE.test(sequence) || !validUQty(BigInt(sequence))) {
    return false;
  }
  if (
    typeof configVersion !== "number" ||
    !Number.isSafeInteger(configVersion) ||
    configVersion < 0
  ) {
    return false;
  }
  if (
    typeof strategyNonce !== "string" ||
    !UQTY_RE.test(strategyNonce) ||
    !validUQty(BigInt(strategyNonce))
  ) {
    return false;
  }
  return true;
}

function basisEqual(a: BasisCursor, b: BasisCursor): boolean {
  return (
    a.slot === b.slot &&
    a.blockHash.toLowerCase() === b.blockHash.toLowerCase() &&
    (a.stateRef === null
      ? b.stateRef === null
      : b.stateRef !== null && a.stateRef.toLowerCase() === b.stateRef.toLowerCase()) &&
    a.sequence === b.sequence &&
    a.configVersion === b.configVersion &&
    a.strategyNonce === b.strategyNonce
  );
}

function extractPinnedKeys(expectedBasis: ExpectedBasis | undefined): BasisKey[] {
  if (!expectedBasis) return [];
  const pinned: BasisKey[] = [];
  for (const key of BASIS_KEYS) {
    if (expectedBasis[key] !== undefined) {
      pinned.push(key);
    }
  }
  return pinned;
}

function pickBasisKeys(source: BasisCursor, keys: readonly BasisKey[]): ExpectedBasis {
  const out: {
    slot?: number;
    blockHash?: string;
    stateRef?: string | null;
    sequence?: string;
    configVersion?: number;
    strategyNonce?: string;
  } = {};
  for (const key of keys) {
    switch (key) {
      case "slot":
        out.slot = source.slot;
        break;
      case "blockHash":
        out.blockHash = source.blockHash;
        break;
      case "stateRef":
        out.stateRef = source.stateRef;
        break;
      case "sequence":
        out.sequence = source.sequence;
        break;
      case "configVersion":
        out.configVersion = source.configVersion;
        break;
      case "strategyNonce":
        out.strategyNonce = source.strategyNonce;
        break;
    }
  }
  return out;
}

function parseHealthState(dto: HealthStateDto): HealthState {
  if (!isRecord(dto) || typeof dto.kind !== "string") {
    throw new Error("Invalid health state in snapshot");
  }
  switch (dto.kind) {
    case "Healthy":
      return { kind: "Healthy" };
    case "Impaired":
      return { kind: "Impaired" };
    case "Insolvent":
      return { kind: "Insolvent" };
    case "Closing": {
      if (typeof dto.insolvent !== "boolean") {
        throw new Error("Closing health state requires boolean insolvent flag");
      }
      return {
        kind: "Closing",
        closeAfter: parsePosixMs(dto.closeAfter, "health.closeAfter"),
        insolvent: dto.insolvent,
      };
    }
    default:
      throw new Error(`Unknown health state kind: ${String((dto as { kind?: unknown }).kind)}`);
  }
}

function parsePauseState(dto: PauseStateDto | null): PauseState | null {
  if (dto === null) return null;
  if (!isRecord(dto) || !Number.isSafeInteger(dto.flags) || dto.flags < 1 || dto.flags > 15) {
    throw new Error(`Invalid pause flags in snapshot: ${String(dto?.flags)}`);
  }
  return {
    flags: dto.flags,
    expiresAt: parsePosixMs(dto.expiresAt, "pause.expiresAt"),
  };
}

function parseFeeState(dto: FeeStateDto | null): FeeState | null {
  if (dto === null) return null;
  if (!isRecord(dto)) {
    throw new Error("Invalid fees state in snapshot");
  }
  const owedFees = parseUQty(dto.owedFees);
  const feeMgmtRem = parseUQty(dto.feeMgmtRem);
  const lastFeeTimestamp = parsePosixMs(dto.lastFeeTimestamp, "fees.lastFeeTimestamp");
  const hwmNum = parseUQty(dto.hwmNum);
  const hwmDen = parseUQty(dto.hwmDen);
  if (!validUQtyPos(hwmNum) || !validUQtyPos(hwmDen)) {
    throw new Error("fees.hwmNum and fees.hwmDen must be positive UQty");
  }
  return {
    owedFees,
    feeMgmtRem,
    lastFeeTimestamp,
    hwmNum,
    hwmDen,
  };
}

export interface CvsClientOptions {
  readonly baseUrl: string;
  readonly fetchFn?: typeof fetch;
  readonly headers?: HeadersInit;
  /** Default retry budget when `retryOnBasisMismatch: true` is opted into (0..20, default 3). */
  readonly maxBasisRetries?: number;
}

export interface ReadVaultOptions {
  /**
   * Opt-in automatic retry on HTTP `409 BASIS_MISMATCH`.
   * Defaults to `false` (fails closed with `CvsBasisMismatchError`).
   */
  readonly retryOnBasisMismatch?: boolean;
  /** Override per-call retry budget (0..20) when `retryOnBasisMismatch: true`. */
  readonly maxBasisRetries?: number;
}

export interface IterateOptions {
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

export interface VerifiedSyncQuoteOptions extends ReadVaultOptions {
  readonly expectedBasis?: ExpectedBasis;
  readonly asOfPosixMs?: number;
}

export interface VerifiedSyncQuoteResult {
  readonly quote: VaultReadQuoteItem;
  readonly local: Quote;
  readonly response: VaultReadResponse;
}

export class CvsHttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "CvsHttpError";
    this.status = status;
    this.body = body;
  }
}

export class CvsBasisMismatchError extends CvsHttpError {
  readonly expectedBasis: ExpectedBasis;
  readonly currentBasis: BasisCursor;

  constructor(
    message: string,
    expectedBasis: ExpectedBasis,
    currentBasis: BasisCursor,
    body: BasisMismatchErrorBody,
  ) {
    super(409, message, body);
    this.name = "CvsBasisMismatchError";
    this.expectedBasis = expectedBasis;
    this.currentBasis = currentBasis;
  }
}

export class CvsClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly defaultHeaders: Headers;
  private readonly maxBasisRetries: number;

  constructor(opts: CvsClientOptions) {
    this.baseUrl = validateBaseUrl(opts.baseUrl);
    const rawFetch = opts.fetchFn ?? globalThis.fetch;
    if (typeof rawFetch !== "function") {
      throw new Error("CvsClient requires a fetch implementation");
    }
    this.fetchFn = rawFetch === globalThis.fetch ? rawFetch.bind(globalThis) : rawFetch;
    this.defaultHeaders = new Headers(opts.headers);
    this.maxBasisRetries =
      opts.maxBasisRetries !== undefined ? validateMaxRetries(opts.maxBasisRetries) : 3;
  }

  private async requestJson<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const headers = new Headers();
    headers.set("accept", "application/json");
    if (init.body !== undefined) {
      headers.set("content-type", "application/json");
    }
    this.defaultHeaders.forEach((value, key) => {
      headers.set(key, value);
    });

    const fn = this.fetchFn;
    const res = await fn(`${this.baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });

    const text = await res.text();
    let parsed: unknown = undefined;
    let parseError: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        parseError = err;
      }
    }

    if (!res.ok) {
      const errorBody = parseError === undefined && text.length > 0 ? parsed : text;
      if (
        res.status === 409 &&
        parseError === undefined &&
        isRecord(parsed) &&
        parsed["error"] === "BASIS_MISMATCH" &&
        isValidBasisCursor(parsed["currentBasis"])
      ) {
        const expectedBasis = isRecord(parsed["expectedBasis"])
          ? (parsed["expectedBasis"] as ExpectedBasis)
          : {};
        const currentBasis = parsed["currentBasis"];
        const body: BasisMismatchErrorBody = {
          error: "BASIS_MISMATCH",
          expectedBasis,
          currentBasis,
        };
        throw new CvsBasisMismatchError(
          `CVS API 409 BASIS_MISMATCH on ${path}`,
          expectedBasis,
          currentBasis,
          body,
        );
      }
      throw new CvsHttpError(res.status, `CVS API ${res.status} on ${path}`, errorBody);
    }

    if (text.length === 0) {
      throw new CvsHttpError(
        res.status,
        `CVS API ${res.status} returned empty response body on ${path}`,
        "",
      );
    }
    if (parseError !== undefined) {
      throw new CvsHttpError(
        res.status,
        `CVS API ${res.status} returned invalid JSON on ${path}`,
        text,
      );
    }
    return parsed as T;
  }

  /** 1. `GET /v1/health/live` */
  async healthLive(): Promise<HealthLiveResponse> {
    return this.requestJson<HealthLiveResponse>("/v1/health/live");
  }

  /** 2. `GET /v1/health/ready` */
  async healthReady(): Promise<HealthReadyResponse> {
    return this.requestJson<HealthReadyResponse>("/v1/health/ready");
  }

  /** 3. `GET /v1/status` */
  async getStatus(): Promise<IndexerStatusDto> {
    return this.requestJson<IndexerStatusDto>("/v1/status");
  }

  /** 4. `GET /v1/vaults` */
  async listVaults(params: ListVaultsParams = {}): Promise<PaginatedResponse<VaultSummaryDto>> {
    const qs = new URLSearchParams();
    if (params.factory !== undefined) qs.set("factory", validateFactory(params.factory));
    if (params.underlying !== undefined) qs.set("underlying", params.underlying);
    if (params.profile !== undefined) qs.set("profile", params.profile);
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.health !== undefined) qs.set("health", params.health);
    if (params.modes !== undefined) {
      qs.set("modes", Array.isArray(params.modes) ? params.modes.join(",") : String(params.modes));
    }
    if (params.cursor !== undefined) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(validateLimit(params.limit)));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson<PaginatedResponse<VaultSummaryDto>>(`/v1/vaults${suffix}`);
  }

  /** 5. `GET /v1/vaults/{vaultId}` */
  async getVault(vaultId: Hash28): Promise<VaultSnapshotDto> {
    const id = validateVaultId(vaultId);
    return this.requestJson<VaultSnapshotDto>(`/v1/vaults/${encodeURIComponent(id)}`);
  }

  /**
   * 6. `POST /v1/vaults/{vaultId}/read`
   * Fails closed on `409 BASIS_MISMATCH` by default (`CvsBasisMismatchError`).
   * When `{ retryOnBasisMismatch: true }` is explicitly enabled, retries ONLY on
   * `CvsBasisMismatchError` while refreshing ONLY the exact subset of keys originally
   * pinned in `req.expectedBasis` (never stripping `expectedBasis`).
   */
  async readVault(
    vaultId: Hash28,
    req: VaultReadRequest = {},
    opts: ReadVaultOptions = {},
  ): Promise<VaultReadResponse> {
    const id = validateVaultId(vaultId);
    if (req.asOfPosixMs !== undefined) {
      validateAsOfPosixMs(req.asOfPosixMs);
    }

    const retryOnBasisMismatch = opts.retryOnBasisMismatch ?? false;
    const maxRetries =
      opts.maxBasisRetries !== undefined
        ? validateMaxRetries(opts.maxBasisRetries)
        : this.maxBasisRetries;
    const pinnedKeys = extractPinnedKeys(req.expectedBasis);

    let currentExpected: ExpectedBasis | undefined =
      pinnedKeys.length > 0 && req.expectedBasis !== undefined
        ? (() => {
            const initial: Record<string, unknown> = {};
            for (const key of pinnedKeys) {
              initial[key] = req.expectedBasis[key];
            }
            return initial as ExpectedBasis;
          })()
        : undefined;

    const maxAttempts = retryOnBasisMismatch ? maxRetries : 0;
    const path = `/v1/vaults/${encodeURIComponent(id)}/read`;

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      const body: Record<string, unknown> = {};
      if (currentExpected !== undefined) body["expectedBasis"] = currentExpected;
      if (req.asOfPosixMs !== undefined) body["asOfPosixMs"] = req.asOfPosixMs;
      if (req.include !== undefined) body["include"] = req.include;
      if (req.owner !== undefined) body["owner"] = req.owner;
      if (req.receiver !== undefined) body["receiver"] = req.receiver;
      if (req.quotes !== undefined) body["quotes"] = req.quotes;

      try {
        return await this.requestJson<VaultReadResponse>(path, {
          method: "POST",
          body,
        });
      } catch (err) {
        if (
          retryOnBasisMismatch &&
          err instanceof CvsBasisMismatchError &&
          pinnedKeys.length > 0 &&
          attempt < maxAttempts
        ) {
          currentExpected = pickBasisKeys(err.currentBasis, pinnedKeys);
          continue;
        }
        throw err;
      }
    }

    throw new Error("Exhausted expectedBasis retries");
  }

  /** 7. `GET /v1/vaults/{vaultId}/requests` */
  async listRequests(
    vaultId: Hash28,
    params: ListRequestsParams = {},
  ): Promise<PaginatedResponse<RequestDto>> {
    const id = validateVaultId(vaultId);
    const qs = new URLSearchParams();
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.controller !== undefined) qs.set("controller", params.controller);
    if (params.receiver !== undefined) qs.set("receiver", params.receiver);
    if (params.epochId !== undefined) qs.set("epochId", String(params.epochId));
    if (params.kind !== undefined) qs.set("kind", params.kind);
    if (params.deliveryMode !== undefined) qs.set("deliveryMode", params.deliveryMode);
    if (params.cursor !== undefined) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(validateLimit(params.limit)));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson<PaginatedResponse<RequestDto>>(
      `/v1/vaults/${encodeURIComponent(id)}/requests${suffix}`,
    );
  }

  /** 8. `GET /v1/vaults/{vaultId}/claims` */
  async listClaims(
    vaultId: Hash28,
    params: ListClaimsParams = {},
  ): Promise<PaginatedResponse<ClaimDto>> {
    const id = validateVaultId(vaultId);
    const qs = new URLSearchParams();
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.receiver !== undefined) qs.set("receiver", params.receiver);
    if (params.requestRef !== undefined) qs.set("requestRef", params.requestRef);
    if (params.cursor !== undefined) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(validateLimit(params.limit)));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson<PaginatedResponse<ClaimDto>>(
      `/v1/vaults/${encodeURIComponent(id)}/claims${suffix}`,
    );
  }

  /** 9. `GET /v1/vaults/{vaultId}/nav` */
  async getNav(vaultId: Hash28): Promise<VaultNavReportDto> {
    const id = validateVaultId(vaultId);
    return this.requestJson<VaultNavReportDto>(`/v1/vaults/${encodeURIComponent(id)}/nav`);
  }

  /** 10. `GET /v1/discover?share={policy}.{assetName}` */
  async discoverByShare(sharePolicy: Hash28, shareAssetNameHex: string): Promise<DiscoverVaultDto> {
    const policy = validateSharePolicy(sharePolicy);
    const name = validateShareAssetNameHex(shareAssetNameHex);
    const qs = new URLSearchParams({ share: `${policy}.${name}` });
    return this.requestJson<DiscoverVaultDto>(`/v1/discover?${qs.toString()}`);
  }

  /**
   * Cursor-paginated async iterator over `status=open` requests with empty-cursor stop,
   * cycle detection, and optional `maxPages` cap.
   */
  async *iterateOpenRequests(
    vaultId: Hash28,
    opts: IterateOptions = {},
  ): AsyncGenerator<RequestDto, void, void> {
    const id = validateVaultId(vaultId);
    const limit = validateLimit(opts.pageLimit ?? 50);
    const maxPages = opts.maxPages !== undefined ? validateMaxPages(opts.maxPages) : undefined;
    const seenCursors = new Set<string>();
    let cursor: string | undefined = undefined;
    let pages = 0;

    while (true) {
      if (maxPages !== undefined && pages >= maxPages) break;
      const page = await this.listRequests(id, {
        status: "open",
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      pages++;
      for (const item of page.items) {
        yield item;
      }
      const next = page.nextCursor;
      if (next === null || next === "") break;
      if (seenCursors.has(next)) {
        throw new Error(`Pagination cursor cycle detected on /v1/vaults/${id}/requests: ${next}`);
      }
      seenCursors.add(next);
      cursor = next;
    }
  }

  /**
   * Cursor-paginated async iterator over `status=unclaimed` claims with empty-cursor stop,
   * cycle detection, and optional `maxPages` cap.
   */
  async *iterateOpenClaims(
    vaultId: Hash28,
    opts: IterateOptions = {},
  ): AsyncGenerator<ClaimDto, void, void> {
    const id = validateVaultId(vaultId);
    const limit = validateLimit(opts.pageLimit ?? 50);
    const maxPages = opts.maxPages !== undefined ? validateMaxPages(opts.maxPages) : undefined;
    const seenCursors = new Set<string>();
    let cursor: string | undefined = undefined;
    let pages = 0;

    while (true) {
      if (maxPages !== undefined && pages >= maxPages) break;
      const page = await this.listClaims(id, {
        status: "unclaimed",
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      pages++;
      for (const item of page.items) {
        yield item;
      }
      const next = page.nextCursor;
      if (next === null || next === "") break;
      if (seenCursors.has(next)) {
        throw new Error(`Pagination cursor cycle detected on /v1/vaults/${id}/claims: ${next}`);
      }
      seenCursors.add(next);
      cursor = next;
    }
  }

  /**
   * Atomic synchronous quote via a SINGLE `POST /v1/vaults/{vaultId}/read`
   * (`include: ["snapshot", "nav"]`, `quotes: [{ op, amount }]`), fully cross-verified
   * locally against `@cvs/core` (gates, NAV composition, circuit breaker, management +
   * performance `accrueFees`, `Closing(_, false)` exit-fee waiver, post-op liquidity/solvency/
   * `maxBacking` invariants, and bit-for-bit `(gross, fee, net, shares)` equality).
   */
  async verifiedSyncQuote(
    vaultId: Hash28,
    op: SyncPreviewOp,
    amount: bigint,
    opts: VerifiedSyncQuoteOptions = {},
  ): Promise<VerifiedSyncQuoteResult> {
    const id = validateVaultId(vaultId);
    if (
      op !== "previewDeposit" &&
      op !== "previewMint" &&
      op !== "previewWithdraw" &&
      op !== "previewRedeem"
    ) {
      throw new Error(`Unsupported sync preview op: ${String(op)}`);
    }
    if (!validUQtyPos(amount)) {
      throw new Error(`Quote amount must be positive UQty (1..UQTY_MAX): ${amount.toString()}`);
    }

    const res = await this.readVault(
      id,
      {
        ...(opts.expectedBasis !== undefined ? { expectedBasis: opts.expectedBasis } : {}),
        ...(opts.asOfPosixMs !== undefined ? { asOfPosixMs: opts.asOfPosixMs } : {}),
        include: ["snapshot", "nav"],
        quotes: [{ op, amount: amount.toString() }],
      },
      {
        retryOnBasisMismatch: opts.retryOnBasisMismatch,
        maxBasisRetries: opts.maxBasisRetries,
      },
    );

    if (!isRecord(res)) {
      throw new Error("Invalid VaultReadResponse object");
    }
    if (typeof res.vaultId !== "string" || res.vaultId.toLowerCase() !== id) {
      throw new Error(`VaultReadResponse vaultId mismatch: expected ${id}, got ${String(res.vaultId)}`);
    }
    if (!isValidBasisCursor(res.basis)) {
      throw new Error("VaultReadResponse contains invalid basis cursor");
    }
    const asOfMs = parsePosixMs(res.asOfPosixMs, "asOfPosixMs");

    const snapshot = res.snapshot;
    const nav = res.nav;
    if (!snapshot || !nav) {
      throw new Error("VaultReadResponse missing required snapshot or nav");
    }
    if (typeof snapshot.vaultId !== "string" || snapshot.vaultId.toLowerCase() !== id) {
      throw new Error(`Snapshot vaultId mismatch: expected ${id}, got ${String(snapshot.vaultId)}`);
    }
    if (typeof nav.vaultId !== "string" || nav.vaultId.toLowerCase() !== id) {
      throw new Error(`NAV vaultId mismatch: expected ${id}, got ${String(nav.vaultId)}`);
    }
    if (snapshot.status !== "active") {
      throw new Error(`Vault ${id} is not active (status=${String(snapshot.status)})`);
    }
    if (res.basis.stateRef === null) {
      throw new Error(`Active vault ${id} must have non-null basis.stateRef`);
    }
    if (!isValidBasisCursor(nav.basis) || !basisEqual(nav.basis, res.basis)) {
      throw new Error("NAV report basis does not match atomic read response basis");
    }
    if (!Array.isArray(res.quotes) || res.quotes.length !== 1) {
      throw new Error("VaultReadResponse must return exactly 1 quote");
    }
    const serverQuote = res.quotes[0]!;
    if (serverQuote.op !== op || parseUQty(serverQuote.amount) !== amount) {
      throw new Error(
        `Server quote op/amount mismatch: expected (${op}, ${amount.toString()}), got (${String(serverQuote.op)}, ${String(serverQuote.amount)})`,
      );
    }

    const sequence = parseUQty(res.basis.sequence);
    if (!validUQty(sequence + 1n)) {
      throw new Error("Vault sequence reached UQTY_MAX");
    }

    const idleAssets = parseUQty(snapshot.idleAssets);
    const supply = parseUQty(snapshot.economicSupply);
    const va = parseUQty(snapshot.virtualAssets);
    const vs = parseUQty(snapshot.virtualShares);
    if (!validUQtyPos(va) || !validUQtyPos(vs)) {
      throw new Error("Snapshot virtualAssets and virtualShares must be positive UQty");
    }

    const entryBps = parseBps(snapshot.entryBps, MAX_ENTRY_EXIT_BPS, "entryBps");
    const exitBps = parseBps(snapshot.exitBps, MAX_ENTRY_EXIT_BPS, "exitBps");
    const managementBps = parseBps(snapshot.managementBps, MAX_MGMT_BPS, "managementBps");
    const performanceBps = parseBps(snapshot.performanceBps, MAX_PERF_BPS, "performanceBps");
    const maxBacking = snapshot.maxBacking === null ? null : parseUQty(snapshot.maxBacking);

    if (!Number.isSafeInteger(snapshot.executionModes) || snapshot.executionModes < 0) {
      throw new Error(`Invalid snapshot executionModes: ${String(snapshot.executionModes)}`);
    }

    const isEntry = op === "previewDeposit" || op === "previewMint";

    // Execution modes gate
    if (isEntry) {
      if ((snapshot.executionModes & MODE_SYNC_ENTRY) === 0) {
        throw new Error(`Sync entry mode disabled for vault ${id}`);
      }
    } else {
      if ((snapshot.executionModes & MODE_SYNC_EXIT) === 0) {
        throw new Error(`Sync exit mode disabled for vault ${id}`);
      }
    }

    // Epoch phase gate
    if (snapshot.epoch !== null && snapshot.epoch.phase !== "EpochOpen") {
      throw new Error(`Sync operations blocked during epoch phase ${snapshot.epoch.phase}`);
    }

    // Pause gate with auto-clear at asOfPosixMs
    const pause = parsePauseState(snapshot.pause);
    const { effectiveFlags } = evalPause(pause, asOfMs);
    if (isEntry && (effectiveFlags & PAUSE_ENTRY) !== 0) {
      throw new Error(`Vault ${id} entry is paused at ${asOfMs.toString()}`);
    }
    if (!isEntry && (effectiveFlags & PAUSE_EXIT) !== 0) {
      throw new Error(`Vault ${id} exit is paused at ${asOfMs.toString()}`);
    }

    // Health gate & effectiveExitBps waiver on solvent Closing(_, false)
    const health = parseHealthState(snapshot.health);
    let effectiveExitBps: bigint;
    switch (health.kind) {
      case "Healthy":
        effectiveExitBps = exitBps;
        break;
      case "Impaired":
        if (isEntry) {
          throw new Error(`Sync entry blocked while vault ${id} is Impaired`);
        }
        effectiveExitBps = exitBps;
        break;
      case "Closing":
        if (health.insolvent) {
          throw new Error(
            `Sync operations blocked while vault ${id} is Closing (insolvent); use InsolventWipeoutRedeem`,
          );
        }
        if (isEntry) {
          throw new Error(`Sync entry blocked while vault ${id} is Closing`);
        }
        effectiveExitBps = 0n;
        break;
      case "Insolvent":
        throw new Error(
          `Sync operations blocked while vault ${id} is Insolvent; use InsolventWipeoutRedeem`,
        );
    }

    const fees = parseFeeState(snapshot.fees);
    const owed0 = owedFeesOf(fees);

    // NAV & e0 composition verification
    if (!isRecord(nav.totals)) {
      throw new Error("NAV report missing totals");
    }
    const navIdle = parseUQty(nav.totals.idleAssets);
    if (navIdle !== idleAssets) {
      throw new Error(
        `NAV totals.idleAssets (${navIdle.toString()}) does not match snapshot.idleAssets (${idleAssets.toString()})`,
      );
    }
    const navNetEquity = parseSQty(nav.totals.netEquity);

    let e0: bigint;
    if (snapshot.accountingProfile.kind === "DirectCustody") {
      if (snapshot.managed !== null) {
        throw new Error("DirectCustody vault must have managed === null");
      }
      if (parseUQty(res.basis.strategyNonce) !== 0n) {
        throw new Error(`DirectCustody vault must have basis.strategyNonce="0", got "${res.basis.strategyNonce}"`);
      }
      if (nav.provenance !== "direct") {
        throw new Error(`DirectCustody vault requires provenance="direct", got "${nav.provenance}"`);
      }
      if (navNetEquity !== idleAssets) {
        throw new Error(
          `DirectCustody NAV netEquity (${navNetEquity.toString()}) must equal idleAssets (${idleAssets.toString()})`,
        );
      }
      e0 = idleAssets;
    } else if (snapshot.accountingProfile.kind === "ManagedVault") {
      if (snapshot.managed === null) {
        throw new Error("ManagedVault requires non-null snapshot.managed state");
      }
      if (nav.provenance === "direct") {
        throw new Error("ManagedVault cannot use direct NAV provenance");
      }
      if (!isRecord(nav.staleness) || typeof nav.staleness.isStale !== "boolean") {
        throw new Error("ManagedVault NAV missing staleness metadata");
      }
      if (nav.staleness.isStale) {
        throw new Error(`ManagedVault ${id} NAV is stale`);
      }
      const managedNonce = parseUQty(snapshot.managed.strategyNonce);
      const basisNonce = parseUQty(res.basis.strategyNonce);
      const navNonce = parseUQty(nav.strategyNonce);
      if (basisNonce !== managedNonce) {
        throw new Error(
          `ManagedVault basis.strategyNonce (${basisNonce.toString()}) does not match snapshot.managed.strategyNonce (${managedNonce.toString()})`,
        );
      }
      if (navNonce !== managedNonce) {
        throw new Error(
          `ManagedVault NAV strategyNonce (${navNonce.toString()}) does not match snapshot.managed.strategyNonce (${managedNonce.toString()})`,
        );
      }
      const navDeployed = parseSQty(nav.totals.deployedValue);
      const navLiabilities = parseUQty(nav.totals.liabilities);
      const composedEquity = idleAssets + navDeployed - navLiabilities;
      if (navNetEquity !== composedEquity) {
        throw new Error(
          `ManagedVault NAV netEquity (${navNetEquity.toString()}) != idleAssets + deployedValue - liabilities (${composedEquity.toString()})`,
        );
      }
      e0 = navNetEquity;

      const maxNavDeviationBps = parseBps(
        snapshot.accountingProfile.maxNavDeviationBps,
        MAX_NAV_DEV_BPS,
        "maxNavDeviationBps",
      );
      const eHold0 = e0 - owed0;
      if (maxNavDeviationBps > 0n && supply > 0n) {
        if (eHold0 <= 0n) {
          throw new Error("ManagedVault holder equity must be positive for circuit breaker");
        }
        const anchorNum = parseUQty(snapshot.managed.navAnchorNum);
        const anchorDen = parseUQty(snapshot.managed.navAnchorDen);
        if (!validUQtyPos(anchorNum) || !validUQtyPos(anchorDen)) {
          throw new Error("ManagedVault navAnchorNum and navAnchorDen must be positive UQty");
        }
        if (
          !navWithinCircuitBreaker(
            eHold0,
            supply,
            va,
            vs,
            anchorNum,
            anchorDen,
            maxNavDeviationBps,
          )
        ) {
          throw new Error("ManagedVault NAV breached maxNavDeviationBps circuit breaker");
        }
      }
    } else {
      throw new Error("Unknown snapshot.accountingProfile kind");
    }

    // Pre-accrual dynamic solvency guard
    const eHold0 = e0 - owed0;
    if (!(eHold0 > 0n || (eHold0 === 0n && supply === 0n))) {
      throw new Error("Vault failed pre-accrual dynamic solvency check");
    }

    // Unified management + virtual-offset HWM performance fee accrual at asOfPosixMs
    const schedule: FeeSchedule = {
      entryBps,
      exitBps,
      managementBps,
      performanceBps,
      feeRecipient: ZERO_ADDRESS,
    };
    const acc = accrueFees(e0, supply, va, vs, health, schedule, fees, asOfMs);

    // Local ERC-4626 quote computation & operation-specific guards
    let local: Quote;
    if (op === "previewDeposit") {
      local = quoteDeposit(acc.ePre, supply, va, vs, entryBps, amount);
      if (local.net <= 0n || local.shares <= 0n) {
        throw new Error("Deposit quote yields zero net assets or zero shares");
      }
    } else if (op === "previewMint") {
      local = quoteMint(acc.ePre, supply, va, vs, entryBps, amount);
      if (local.gross <= 0n) {
        throw new Error("Mint quote yields zero gross assets");
      }
    } else if (op === "previewWithdraw") {
      if (supply <= 0n || acc.ePre <= 0n) {
        throw new Error("Withdraw requires positive supply and post-accrual equity");
      }
      local = quoteWithdraw(acc.ePre, supply, va, vs, effectiveExitBps, amount);
      if (local.shares < 1n || local.shares > supply) {
        throw new Error("Withdraw quote shares out of bounds");
      }
    } else {
      if (supply <= 0n || acc.ePre <= 0n) {
        throw new Error("Redeem requires positive supply and post-accrual equity");
      }
      if (amount > supply) {
        throw new Error("Redeem shares exceed economic supply");
      }
      local = quoteRedeem(acc.ePre, supply, va, vs, effectiveExitBps, amount);
      if (local.gross <= 0n || local.net <= 0n) {
        throw new Error("Redeem quote yields zero gross or net assets");
      }
    }

    // Post-op liquidity, solvency, maxBacking, and UQty bounds
    const idlePost = isEntry ? idleAssets + local.gross : idleAssets - local.net;
    const ePost = isEntry ? acc.ePre + local.net : acc.ePre - local.gross;
    const sPost = isEntry ? supply + local.shares : supply - local.shares;

    if (idlePost < 0n || !validUQty(idlePost)) {
      throw new Error(
        `Post-op idleAssets out of bounds or insufficient liquidity: ${idlePost.toString()}`,
      );
    }
    if (!(ePost > 0n || (ePost === 0n && sPost === 0n))) {
      throw new Error("Post-op state violates solvency invariant");
    }
    if (isEntry && !validUQty(ePost)) {
      throw new Error("Post-op equity overflowed UQty");
    }
    if (!validUQty(sPost)) {
      throw new Error("Post-op supply overflowed UQty");
    }
    if (isEntry && maxBacking !== null && ePost > maxBacking) {
      throw new Error(
        `Post-op equity (${ePost.toString()}) exceeds maxBacking (${maxBacking.toString()})`,
      );
    }
    if (acc.feesPre === null) {
      if (local.fee !== 0n) {
        throw new Error("Non-zero fee cannot be applied when snapshot.fees is null");
      }
    } else {
      const owedNext = acc.feesPre.owedFees + local.fee;
      if (!validUQty(owedNext)) {
        throw new Error("Post-op owedFees overflowed UQty");
      }
      if (isEntry && supply === 0n && sPost > 0n) {
        ratchetHwmOnReentry(acc.feesPre, ePost, sPost, va, vs);
      }
    }

    // Bit-for-bit equality check against server quote
    const serverGross = parseUQty(serverQuote.gross);
    const serverFee = parseUQty(serverQuote.fee);
    const serverNet = parseUQty(serverQuote.net);
    const serverShares = parseUQty(serverQuote.shares);

    if (
      serverGross !== local.gross ||
      serverFee !== local.fee ||
      serverNet !== local.net ||
      serverShares !== local.shares
    ) {
      throw new Error(
        `Quote cross-verification mismatch for ${op}: server=(${serverGross.toString()},${serverFee.toString()},${serverNet.toString()},${serverShares.toString()}) local=(${local.gross.toString()},${local.fee.toString()},${local.net.toString()},${local.shares.toString()})`,
      );
    }

    return { quote: serverQuote, local, response: res };
  }
}
