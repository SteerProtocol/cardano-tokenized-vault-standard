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
  hmacSha256Hex,
  navWithinCircuitBreaker,
  owedFeesOf,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  ratchetHwmOnReentry,
  sha256Hex,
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
  ExecutionModeName,
  ExpectedBasis,
  FeeStateDto,
  HealthLiveResponse,
  HealthReadyResponse,
  HealthStateDto,
  IndexerStatusDto,
  ListClaimsParams,
  ListRequestsParams,
  ListVaultsParams,
  OutRefString,
  PaginatedResponse,
  PauseStateDto,
  PublishNavSnapshotAuth,
  PublishNavSnapshotRequest,
  PublishNavSnapshotResponse,
  RequestDto,
  SyncPreviewOp,
  SyncQuoteItem,
  VaultDetailResponse,
  VaultNavReportDto,
  VaultReadRequest,
  VaultReadResponse,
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

const BASIS_KEY_SET: ReadonlySet<string> = new Set(BASIS_KEYS);
const VALID_EXECUTION_MODE_NAMES: ReadonlySet<string> = new Set([
  "sync_entry",
  "sync_exit",
  "async_entry",
  "async_exit",
]);

const ZERO_ADDRESS: Address = {
  paymentCredential: { type: "VerificationKey", hash: "00".repeat(28) },
  stakeCredential: null,
};

/** Strictly parse a canonical base-10 unsigned 128-bit quantity string (`uqty`). */
export function parseUQty(raw: unknown): bigint {
  if (typeof raw !== "string" || raw.length > 39 || !UQTY_RE.test(raw)) {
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
  if (typeof raw !== "string" || raw.length > 40 || !SQTY_RE.test(raw)) {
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

function validateUnderlying(underlying: string): string {
  if (underlying === "ada") return "ada";
  if (typeof underlying !== "string") {
    throw new Error(`Invalid underlying filter: ${String(underlying)}`);
  }
  const dotIdx = underlying.indexOf(".");
  if (dotIdx === -1 || underlying.indexOf(".", dotIdx + 1) !== -1) {
    throw new Error(
      `Invalid underlying filter (expected "ada" or "<policy56>.<assetHex>"): ${underlying}`,
    );
  }
  const policy = underlying.slice(0, dotIdx);
  const name = underlying.slice(dotIdx + 1);
  if (!HEX28_RE.test(policy) || !ASSET_NAME_HEX_RE.test(name)) {
    throw new Error(
      `Invalid underlying filter (expected "ada" or "<policy56>.<assetHex>"): ${underlying}`,
    );
  }
  return `${policy.toLowerCase()}.${name.toLowerCase()}`;
}

function validateModesFilter(modes: number | string | readonly ExecutionModeName[]): string {
  if (Array.isArray(modes)) {
    if (modes.length === 0) {
      throw new Error("Invalid modes filter: must not be empty");
    }
    const out: string[] = [];
    for (const mode of modes) {
      if (typeof mode !== "string" || !VALID_EXECUTION_MODE_NAMES.has(mode)) {
        throw new Error(`Invalid execution mode name in modes filter: ${String(mode)}`);
      }
      out.push(mode);
    }
    return out.join(",");
  }
  if (typeof modes === "number") {
    if (!Number.isSafeInteger(modes) || modes < 1 || modes > 15) {
      throw new Error(`Invalid modes bitmask (expected integer 1..15): ${String(modes)}`);
    }
    return String(modes);
  }
  if (typeof modes === "string") {
    if (modes.length === 0) {
      throw new Error("Invalid modes filter: must not be empty");
    }
    if (/^[0-9]+$/.test(modes)) {
      const bitmask = Number(modes);
      if (!Number.isSafeInteger(bitmask) || bitmask < 1 || bitmask > 15) {
        throw new Error(`Invalid modes bitmask (expected integer 1..15): ${modes}`);
      }
      return String(bitmask);
    }
    const parts = modes.split(",");
    for (const part of parts) {
      if (!VALID_EXECUTION_MODE_NAMES.has(part)) {
        throw new Error(`Invalid execution mode name in modes filter: ${part}`);
      }
    }
    return parts.join(",");
  }
  throw new Error(`Invalid modes filter: ${String(modes)}`);
}

function validateEpochId(epochId: string | bigint | number): string {
  if (typeof epochId === "bigint") {
    if (!validUQty(epochId)) {
      throw new Error(`Invalid epochId (out of 128-bit UQty bounds): ${epochId.toString()}`);
    }
    return epochId.toString();
  }
  if (typeof epochId === "number") {
    if (!Number.isSafeInteger(epochId) || epochId < 0) {
      throw new Error(`Invalid epochId (expected non-negative safe integer): ${String(epochId)}`);
    }
    return parseUQty(String(epochId)).toString();
  }
  return parseUQty(epochId).toString();
}

function validateOutRef(ref: unknown, fieldName: string): OutRefString {
  if (typeof ref !== "string" || !OUTREF_RE.test(ref)) {
    throw new Error(`Invalid ${fieldName} (expected "<64-hex>#<index>"): ${String(ref)}`);
  }
  return ref.toLowerCase();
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
  if (typeof raw === "string" && raw.length <= 16 && UQTY_RE.test(raw)) {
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
  if (
    typeof sequence !== "string" ||
    sequence.length > 39 ||
    !UQTY_RE.test(sequence) ||
    !validUQty(BigInt(sequence))
  ) {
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
    strategyNonce.length > 39 ||
    !UQTY_RE.test(strategyNonce) ||
    !validUQty(BigInt(strategyNonce))
  ) {
    return false;
  }
  return true;
}

function basisKeyValueEqual(key: BasisKey, a: unknown, b: unknown): boolean {
  switch (key) {
    case "blockHash":
      return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
    case "stateRef":
      return a === null
        ? b === null
        : typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
    case "slot":
    case "sequence":
    case "configVersion":
    case "strategyNonce":
      return a === b;
  }
}

function basisEqual(a: BasisCursor, b: BasisCursor): boolean {
  return BASIS_KEYS.every((key) => basisKeyValueEqual(key, a[key], b[key]));
}

function expectedBasisEqual(a: ExpectedBasis, b: ExpectedBasis, keys: readonly BasisKey[]): boolean {
  return keys.every((key) => basisKeyValueEqual(key, a[key], b[key]));
}

function basisSatisfiesExpected(
  actual: BasisCursor,
  expected: ExpectedBasis,
  keys: readonly BasisKey[],
): boolean {
  return keys.every((key) => basisKeyValueEqual(key, actual[key], expected[key]));
}

function validateExpectedBasis(expectedBasis: ExpectedBasis | undefined): {
  pinnedKeys: BasisKey[];
  normalized: ExpectedBasis | undefined;
} {
  if (expectedBasis === undefined) {
    return { pinnedKeys: [], normalized: undefined };
  }
  if (!isRecord(expectedBasis)) {
    throw new Error("Invalid expectedBasis: expected an object");
  }
  for (const key of Object.keys(expectedBasis)) {
    if (!BASIS_KEY_SET.has(key)) {
      throw new Error(`Unknown expectedBasis key: ${key}`);
    }
  }

  const pinnedKeys: BasisKey[] = [];
  const normalized: {
    slot?: number;
    blockHash?: string;
    stateRef?: string | null;
    sequence?: string;
    configVersion?: number;
    strategyNonce?: string;
  } = {};

  for (const key of BASIS_KEYS) {
    const val = expectedBasis[key];
    if (val === undefined) continue;
    switch (key) {
      case "slot":
        if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
          throw new Error(`Invalid expectedBasis.slot: ${String(val)}`);
        }
        normalized.slot = val;
        break;
      case "blockHash":
        if (typeof val !== "string" || !HEX32_RE.test(val)) {
          throw new Error(`Invalid expectedBasis.blockHash: ${String(val)}`);
        }
        normalized.blockHash = val;
        break;
      case "stateRef":
        if (val !== null && (typeof val !== "string" || !OUTREF_RE.test(val))) {
          throw new Error(`Invalid expectedBasis.stateRef: ${String(val)}`);
        }
        normalized.stateRef = val;
        break;
      case "sequence":
        normalized.sequence = parseUQty(val).toString();
        break;
      case "configVersion":
        if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
          throw new Error(`Invalid expectedBasis.configVersion: ${String(val)}`);
        }
        normalized.configVersion = val;
        break;
      case "strategyNonce":
        normalized.strategyNonce = parseUQty(val).toString();
        break;
    }
    pinnedKeys.push(key);
  }

  return {
    pinnedKeys,
    normalized: pinnedKeys.length > 0 ? normalized : undefined,
  };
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

export interface RequestOptions {
  readonly signal?: AbortSignal;
}

export interface CvsClientOptions {
  readonly baseUrl: string;
  readonly fetchFn?: typeof fetch;
  readonly headers?: HeadersInit;
  /** Optional default AbortSignal applied to every request made by this client. */
  readonly signal?: AbortSignal;
  /** Default per-request HTTP timeout in ms (default: 30_000; set 0 to disable). */
  readonly timeoutMs?: number;
  /** Default retry budget when `retryOnBasisMismatch: true` is opted into (0..20, default 3). */
  readonly maxBasisRetries?: number;
}

export interface ReadVaultOptions extends RequestOptions {
  /**
   * Opt-in automatic retry on HTTP `409 BASIS_MISMATCH`.
   * Defaults to `false` (fails closed with `CvsBasisMismatchError`).
   */
  readonly retryOnBasisMismatch?: boolean;
  /** Override per-call retry budget (0..20) when `retryOnBasisMismatch: true`. */
  readonly maxBasisRetries?: number;
}

export interface IterateOptions extends RequestOptions {
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

export type IterateOpenRequestsOptions = IterateOptions &
  Omit<ListRequestsParams, "status" | "cursor" | "limit">;

export type IterateOpenClaimsOptions = IterateOptions &
  Omit<ListClaimsParams, "status" | "cursor" | "limit">;

export interface VerifiedSyncQuoteOptions extends ReadVaultOptions {
  readonly expectedBasis?: ExpectedBasis;
  readonly asOfPosixMs?: number;
  /**
   * When `true`, requests `include: ["snapshot", "nav", "context"]` so callers receive the
   * ready-to-build UTxO/script context (`response.context`) in the same atomic basis-pinned read
   * without a second `readVault` round-trip. Defaults to `false`.
   */
  readonly includeContext?: boolean;
}

export interface VerifiedSyncQuoteResult {
  readonly quote: SyncQuoteItem;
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
  private readonly defaultSignal?: AbortSignal;
  private readonly timeoutMs: number;
  private readonly maxBasisRetries: number;

  constructor(opts: CvsClientOptions) {
    this.baseUrl = validateBaseUrl(opts.baseUrl);
    const rawFetch = opts.fetchFn ?? globalThis.fetch;
    if (typeof rawFetch !== "function") {
      throw new Error("CvsClient requires a fetch implementation");
    }
    this.fetchFn = rawFetch === globalThis.fetch ? rawFetch.bind(globalThis) : rawFetch;
    this.defaultHeaders = new Headers(opts.headers);
    this.defaultSignal = opts.signal;
    if (opts.timeoutMs !== undefined) {
      if (!Number.isSafeInteger(opts.timeoutMs) || opts.timeoutMs < 0 || opts.timeoutMs > 2_147_483_647) {
        throw new Error(
          `CvsClient timeoutMs must be an integer between 0 and 2147483647, got ${String(opts.timeoutMs)}`,
        );
      }
      this.timeoutMs = opts.timeoutMs;
    } else {
      this.timeoutMs = 30_000;
    }
    this.maxBasisRetries =
      opts.maxBasisRetries !== undefined ? validateMaxRetries(opts.maxBasisRetries) : 3;
  }

  private resolveSignal(callSignal?: AbortSignal): {
    readonly signal?: AbortSignal;
    readonly cleanup?: () => void;
  } {
    const signals: AbortSignal[] = [];
    if (this.defaultSignal !== undefined) signals.push(this.defaultSignal);
    if (callSignal !== undefined) signals.push(callSignal);
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (this.timeoutMs > 0) {
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        signals.push(AbortSignal.timeout(this.timeoutMs));
      } else if (typeof AbortController !== "undefined") {
        const timeoutCtrl = new AbortController();
        timeoutTimer = setTimeout(() => {
          const err = new Error(`The operation was aborted due to timeout (${this.timeoutMs}ms)`);
          err.name = "TimeoutError";
          timeoutCtrl.abort(err);
        }, this.timeoutMs);
        signals.push(timeoutCtrl.signal);
      }
    }
    const clearTimeoutTimer = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };
    if (signals.length === 0) return {};
    if (signals.length === 1) {
      return timeoutTimer !== undefined
        ? { signal: signals[0], cleanup: clearTimeoutTimer }
        : { signal: signals[0] };
    }
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
      return timeoutTimer !== undefined
        ? { signal: AbortSignal.any(signals), cleanup: clearTimeoutTimer }
        : { signal: AbortSignal.any(signals) };
    }
    // Fallback composition for runtimes lacking AbortSignal.any: preserve every live signal
    const controller = new AbortController();
    const listeners: { readonly sig: AbortSignal; readonly fn: () => void }[] = [];
    const cleanup = (): void => {
      clearTimeoutTimer();
      for (const entry of listeners) {
        entry.sig.removeEventListener("abort", entry.fn);
      }
      listeners.length = 0;
    };
    for (const sig of signals) {
      if (sig.aborted) {
        cleanup();
        controller.abort(sig.reason);
        return { signal: controller.signal };
      }
      const fn = (): void => {
        cleanup();
        controller.abort(sig.reason);
      };
      sig.addEventListener("abort", fn, { once: true });
      listeners.push({ sig, fn });
    }
    return { signal: controller.signal, cleanup };
  }

  private async requestJson<T>(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      rawBody?: string;
      extraHeaders?: Readonly<Record<string, string>>;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const headers = new Headers();
    headers.set("accept", "application/json");
    if (init.body !== undefined || init.rawBody !== undefined) {
      headers.set("content-type", "application/json");
    }
    this.defaultHeaders.forEach((value, key) => {
      headers.set(key, value);
    });
    if (init.extraHeaders !== undefined) {
      for (const [key, value] of Object.entries(init.extraHeaders)) {
        headers.set(key, value);
      }
    }

    const { signal, cleanup } = this.resolveSignal(init.signal);
    const fn = this.fetchFn;
    const payload =
      init.rawBody !== undefined
        ? init.rawBody
        : init.body !== undefined
          ? JSON.stringify(init.body)
          : undefined;
    let res: Response;
    let text: string;
    try {
      res = await fn(`${this.baseUrl}${path}`, {
        method: init.method ?? "GET",
        headers,
        body: payload,
        ...(signal !== undefined ? { signal } : {}),
      });
      text = await res.text();
    } finally {
      cleanup?.();
    }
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
  async healthLive(opts: RequestOptions = {}): Promise<HealthLiveResponse> {
    return this.requestJson<HealthLiveResponse>("/v1/health/live", { signal: opts.signal });
  }

  /** 2. `GET /v1/health/ready` */
  async healthReady(opts: RequestOptions = {}): Promise<HealthReadyResponse> {
    return this.requestJson<HealthReadyResponse>("/v1/health/ready", { signal: opts.signal });
  }

  /** 3. `GET /v1/status` */
  async getStatus(opts: RequestOptions = {}): Promise<IndexerStatusDto> {
    return this.requestJson<IndexerStatusDto>("/v1/status", { signal: opts.signal });
  }

  /** 4. `GET /v1/vaults` */
  async listVaults(
    params: ListVaultsParams = {},
    opts: RequestOptions = {},
  ): Promise<PaginatedResponse<VaultSummaryDto>> {
    const qs = new URLSearchParams();
    if (params.factory !== undefined) qs.set("factory", validateFactory(params.factory));
    if (params.underlying !== undefined) qs.set("underlying", validateUnderlying(params.underlying));
    if (params.profile !== undefined) qs.set("profile", params.profile);
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.health !== undefined) qs.set("health", params.health);
    if (params.modes !== undefined) qs.set("modes", validateModesFilter(params.modes));
    if (params.cursor !== undefined) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(validateLimit(params.limit)));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson<PaginatedResponse<VaultSummaryDto>>(`/v1/vaults${suffix}`, {
      signal: opts.signal,
    });
  }

  /** 5. `GET /v1/vaults/{vaultId}` */
  async getVault(vaultId: Hash28, opts: RequestOptions = {}): Promise<VaultDetailResponse> {
    const id = validateVaultId(vaultId);
    return this.requestJson<VaultDetailResponse>(`/v1/vaults/${encodeURIComponent(id)}`, {
      signal: opts.signal,
    });
  }

  /**
   * 6. `POST /v1/vaults/{vaultId}/read`
   * Fails closed on `409 BASIS_MISMATCH` by default (`CvsBasisMismatchError`).
   * When `{ retryOnBasisMismatch: true }` is explicitly enabled, retries ONLY on
   * `CvsBasisMismatchError` while refreshing ONLY the exact subset of keys originally
   * pinned in `req.expectedBasis` (never stripping `expectedBasis`, and aborting
   * immediately on zero progress). On `200 OK`, verifies `res.basis` satisfies every
   * pinned key in `expectedBasis`.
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
    const { pinnedKeys, normalized } = validateExpectedBasis(req.expectedBasis);
    let currentExpected: ExpectedBasis | undefined = normalized;

    const maxAttempts = retryOnBasisMismatch ? maxRetries : 0;
    const path = `/v1/vaults/${encodeURIComponent(id)}/read`;

    for (let attempt = 0; ; attempt++) {
      const body: Record<string, unknown> = {};
      if (currentExpected !== undefined) body["expectedBasis"] = currentExpected;
      if (req.asOfPosixMs !== undefined) body["asOfPosixMs"] = req.asOfPosixMs;
      if (req.include !== undefined) body["include"] = req.include;
      if (req.owner !== undefined) body["owner"] = req.owner;
      if (req.receiver !== undefined) body["receiver"] = req.receiver;
      if (req.quotes !== undefined) body["quotes"] = req.quotes;

      try {
        const res = await this.requestJson<VaultReadResponse>(path, {
          method: "POST",
          body,
          signal: opts.signal,
        });
        if (currentExpected !== undefined && pinnedKeys.length > 0) {
          if (!isRecord(res) || !isValidBasisCursor(res.basis)) {
            throw new Error(
              `VaultReadResponse on ${path} returned invalid basis cursor while expectedBasis was pinned`,
            );
          }
          if (!basisSatisfiesExpected(res.basis, currentExpected, pinnedKeys)) {
            throw new Error(
              `Server ignored expectedBasis on ${path}: response basis does not satisfy pinned keys (${pinnedKeys.join(", ")})`,
            );
          }
        }
        return res;
      } catch (err) {
        if (
          retryOnBasisMismatch &&
          err instanceof CvsBasisMismatchError &&
          pinnedKeys.length > 0 &&
          currentExpected !== undefined &&
          attempt < maxAttempts
        ) {
          const nextExpected = pickBasisKeys(err.currentBasis, pinnedKeys);
          if (expectedBasisEqual(nextExpected, currentExpected, pinnedKeys)) {
            throw err;
          }
          currentExpected = nextExpected;
          continue;
        }
        throw err;
      }
    }
  }

  /** 7. `GET /v1/vaults/{vaultId}/requests` */
  async listRequests(
    vaultId: Hash28,
    params: ListRequestsParams = {},
    opts: RequestOptions = {},
  ): Promise<PaginatedResponse<RequestDto>> {
    const id = validateVaultId(vaultId);
    const qs = new URLSearchParams();
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.controller !== undefined) qs.set("controller", params.controller);
    if (params.receiver !== undefined) qs.set("receiver", params.receiver);
    if (params.epochId !== undefined) qs.set("epochId", validateEpochId(params.epochId));
    if (params.kind !== undefined) qs.set("kind", params.kind);
    if (params.deliveryMode !== undefined) qs.set("deliveryMode", params.deliveryMode);
    if (params.cursor !== undefined) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(validateLimit(params.limit)));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson<PaginatedResponse<RequestDto>>(
      `/v1/vaults/${encodeURIComponent(id)}/requests${suffix}`,
      { signal: opts.signal },
    );
  }

  /** 8. `GET /v1/vaults/{vaultId}/claims` */
  async listClaims(
    vaultId: Hash28,
    params: ListClaimsParams = {},
    opts: RequestOptions = {},
  ): Promise<PaginatedResponse<ClaimDto>> {
    const id = validateVaultId(vaultId);
    const qs = new URLSearchParams();
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.receiver !== undefined) qs.set("receiver", params.receiver);
    if (params.requestRef !== undefined) {
      qs.set("requestRef", validateOutRef(params.requestRef, "requestRef"));
    }
    if (params.cursor !== undefined) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(validateLimit(params.limit)));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson<PaginatedResponse<ClaimDto>>(
      `/v1/vaults/${encodeURIComponent(id)}/claims${suffix}`,
      { signal: opts.signal },
    );
  }

  /** 9. `GET /v1/vaults/{vaultId}/nav` */
  async getNav(vaultId: Hash28, opts: RequestOptions = {}): Promise<VaultNavReportDto> {
    const id = validateVaultId(vaultId);
    return this.requestJson<VaultNavReportDto>(`/v1/vaults/${encodeURIComponent(id)}/nav`, {
      signal: opts.signal,
    });
  }

  /** 10. `GET /v1/discover?share={policy}.{assetName}` */
  async discoverByShare(
    sharePolicy: Hash28,
    shareAssetNameHex: string,
    opts: RequestOptions = {},
  ): Promise<DiscoverVaultDto> {
    const policy = validateSharePolicy(sharePolicy);
    const name = validateShareAssetNameHex(shareAssetNameHex);
    const qs = new URLSearchParams({ share: `${policy}.${name}` });
    return this.requestJson<DiscoverVaultDto>(`/v1/discover?${qs.toString()}`, {
      signal: opts.signal,
    });
  }

  /**
   * 11. `POST /v1/internal/nav-snapshots`
   * Authenticated internal NAV snapshot publication using HMAC-SHA256 (`@cvs/core`)
   * (`X-CVS-Timestamp`, `X-CVS-Signature`, optional `X-CVS-Key-Id`) or Bearer token.
   */
  async publishNavSnapshot(
    request: PublishNavSnapshotRequest,
    auth: PublishNavSnapshotAuth,
    opts: RequestOptions = {},
  ): Promise<PublishNavSnapshotResponse> {
    if (!isRecord(request)) {
      throw new Error("Invalid publishNavSnapshot request: expected an object");
    }
    const normalizedVaultId = validateVaultId(request.vaultId);
    const hasBearer = typeof auth?.bearerToken === "string" && auth.bearerToken.length > 0;
    const hasHmac = typeof auth?.hmacSecret === "string" && auth.hmacSecret.length > 0;
    if (!hasBearer && !hasHmac) {
      throw new Error("publishNavSnapshot requires auth.bearerToken or auth.hmacSecret");
    }

    const payloadObj: PublishNavSnapshotRequest = {
      ...request,
      vaultId: normalizedVaultId,
    };
    const rawBody = JSON.stringify(payloadObj);
    const path = "/v1/internal/nav-snapshots";
    const extraHeaders: Record<string, string> = {};

    if (hasHmac) {
      const ts =
        auth.timestampSec !== undefined ? auth.timestampSec : Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(ts) || ts < 0) {
        throw new Error(`Invalid publishNavSnapshot auth.timestampSec: ${String(ts)}`);
      }
      const rawCanonicalPath = auth.canonicalPath ?? path;
      if (typeof rawCanonicalPath !== "string" || !rawCanonicalPath.startsWith("/")) {
        throw new Error(
          `Invalid publishNavSnapshot auth.canonicalPath (expected leading "/"): ${String(rawCanonicalPath)}`,
        );
      }
      const pathname = rawCanonicalPath.replace(/\/+$/, "") || "/";
      const bodyHashHex = sha256Hex(rawBody);
      const canonical = `POST\n${pathname}\n${String(ts)}\n${bodyHashHex}`;
      const sigHex = hmacSha256Hex(auth.hmacSecret!, canonical);
      extraHeaders["x-cvs-timestamp"] = String(ts);
      extraHeaders["x-cvs-signature"] = `sha256=${sigHex}`;
      if (auth.keyId !== undefined && auth.keyId.length > 0) {
        extraHeaders["x-cvs-key-id"] = auth.keyId;
      }
    } else if (hasBearer) {
      extraHeaders["authorization"] = `Bearer ${auth.bearerToken!}`;
    }

    return this.requestJson<PublishNavSnapshotResponse>(path, {
      method: "POST",
      rawBody,
      extraHeaders,
      signal: opts.signal,
    });
  }

  private async *paginate<T>(
    endpointLabel: string,
    fetchPage: (cursor: string | undefined, limit: number) => Promise<PaginatedResponse<T>>,
    opts: IterateOptions = {},
  ): AsyncGenerator<T, void, void> {
    const limit = validateLimit(opts.pageLimit ?? 50);
    const maxPages = opts.maxPages !== undefined ? validateMaxPages(opts.maxPages) : undefined;
    const seenCursors = new Set<string>();
    let cursor: string | undefined = undefined;
    let pages = 0;

    while (true) {
      if (maxPages !== undefined && pages >= maxPages) break;
      const page = await fetchPage(cursor, limit);
      if (!isRecord(page) || !Array.isArray(page.items)) {
        throw new Error(`Invalid paginated response on ${endpointLabel}: items must be an array`);
      }
      pages++;
      for (const item of page.items) {
        yield item;
      }
      const next: unknown = page.nextCursor;
      if (next === null || next === undefined || next === "") break;
      if (typeof next !== "string") {
        throw new Error(
          `Invalid nextCursor on ${endpointLabel}: expected string, null, or undefined, got ${typeof next}`,
        );
      }
      if (seenCursors.has(next)) {
        throw new Error(`Pagination cursor cycle detected on ${endpointLabel}: ${next}`);
      }
      seenCursors.add(next);
      cursor = next;
    }
  }

  /**
   * Cursor-paginated async iterator over `status=open` requests with filter forwarding,
   * empty/null/undefined-cursor stop, cycle detection, and optional `maxPages` cap.
   */
  async *iterateOpenRequests(
    vaultId: Hash28,
    opts: IterateOpenRequestsOptions = {},
  ): AsyncGenerator<RequestDto, void, void> {
    const id = validateVaultId(vaultId);
    const { pageLimit, maxPages, signal, ...filters } = opts;
    yield* this.paginate(
      `/v1/vaults/${id}/requests`,
      (cursor, limit) =>
        this.listRequests(
          id,
          {
            ...filters,
            status: "open",
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
          },
          signal !== undefined ? { signal } : undefined,
        ),
      { pageLimit, maxPages, signal },
    );
  }

  /**
   * Cursor-paginated async iterator over `status=unclaimed` claims with filter forwarding,
   * empty/null/undefined-cursor stop, cycle detection, and optional `maxPages` cap.
   */
  async *iterateOpenClaims(
    vaultId: Hash28,
    opts: IterateOpenClaimsOptions = {},
  ): AsyncGenerator<ClaimDto, void, void> {
    const id = validateVaultId(vaultId);
    const { pageLimit, maxPages, signal, ...filters } = opts;
    yield* this.paginate(
      `/v1/vaults/${id}/claims`,
      (cursor, limit) =>
        this.listClaims(
          id,
          {
            ...filters,
            status: "unclaimed",
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
          },
          signal !== undefined ? { signal } : undefined,
        ),
      { pageLimit, maxPages, signal },
    );
  }

  /**
   * Atomic synchronous quote via a SINGLE `POST /v1/vaults/{vaultId}/read`
   * (`include: ["snapshot", "nav"]`, `quotes: [{ op, amount }]`), fully cross-verified
   * locally against `@cvs/core` (gates, NAV composition, Mode 1/2 provenance, staleness
   * bounds, circuit breaker, management + performance `accrueFees`, `Closing(_, false)`
   * exit-fee waiver, post-op liquidity/solvency/`maxBacking` invariants, and bit-for-bit
   * `(gross, fee, net, shares, assets)` equality).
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
        include: opts.includeContext ? ["snapshot", "nav", "context"] : ["snapshot", "nav"],
        quotes: [{ op, amount: amount.toString() }],
      },
      {
        retryOnBasisMismatch: opts.retryOnBasisMismatch,
        maxBasisRetries: opts.maxBasisRetries,
        signal: opts.signal,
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
    if (opts.asOfPosixMs !== undefined && BigInt(opts.asOfPosixMs) !== asOfMs) {
      throw new Error(
        `VaultReadResponse asOfPosixMs mismatch: expected ${String(opts.asOfPosixMs)}, got ${asOfMs.toString()}`,
      );
    }

    const snapshot = res.snapshot;
    const nav = res.nav;
    if (!isRecord(snapshot) || !isRecord(nav)) {
      throw new Error("VaultReadResponse missing required snapshot or nav");
    }
    const vault = snapshot.vault;
    const config = snapshot.config;
    const state = snapshot.state;
    if (!isRecord(vault) || !isRecord(config) || !isRecord(state)) {
      throw new Error("VaultReadResponse snapshot missing required nested vault, config, or state");
    }

    if (snapshot.basis !== undefined) {
      if (!isValidBasisCursor(snapshot.basis) || !basisEqual(snapshot.basis, res.basis)) {
        throw new Error("Snapshot basis does not match atomic read response basis");
      }
    }
    if (config.configVersion !== undefined) {
      if (
        typeof config.configVersion !== "number" ||
        !Number.isSafeInteger(config.configVersion) ||
        config.configVersion !== res.basis.configVersion
      ) {
        throw new Error(
          `Snapshot config.configVersion (${String(config.configVersion)}) does not match basis.configVersion (${String(res.basis.configVersion)})`,
        );
      }
    }
    if (state.configVersion !== undefined) {
      if (
        typeof state.configVersion !== "number" ||
        !Number.isSafeInteger(state.configVersion) ||
        state.configVersion !== res.basis.configVersion
      ) {
        throw new Error(
          `Snapshot state.configVersion (${String(state.configVersion)}) does not match basis.configVersion (${String(res.basis.configVersion)})`,
        );
      }
    }

    if (typeof vault.vaultId !== "string" || vault.vaultId.toLowerCase() !== id) {
      throw new Error(`Snapshot vault.vaultId mismatch: expected ${id}, got ${String(vault.vaultId)}`);
    }
    if (typeof nav.vaultId !== "string" || nav.vaultId.toLowerCase() !== id) {
      throw new Error(`NAV vaultId mismatch: expected ${id}, got ${String(nav.vaultId)}`);
    }
    if (vault.status !== "active") {
      throw new Error(`Vault ${id} is not active (status=${String(vault.status)})`);
    }
    if (res.basis.stateRef === null) {
      throw new Error(`Active vault ${id} must have non-null basis.stateRef`);
    }
    if (opts.includeContext) {
      const ctxObj = res.context;
      if (!isRecord(ctxObj)) {
        throw new Error("VaultReadResponse missing required context when includeContext=true");
      }
      const validateContextUtxoRef = (raw: unknown, label: string): string => {
        if (!isRecord(raw) || typeof raw.utxoRef !== "string") {
          throw new Error(`VaultReadResponse ${label} must be an object with utxoRef`);
        }
        const outRef = validateOutRef(raw.utxoRef, `${label}.utxoRef`);
        if (raw.address !== undefined && typeof raw.address !== "string") {
          throw new Error(`Invalid ${label}.address`);
        }
        if (raw.lovelace !== undefined) {
          parseUQty(raw.lovelace);
        }
        if (raw.datumCbor !== undefined && raw.datumCbor !== null) {
          if (typeof raw.datumCbor !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(raw.datumCbor)) {
            throw new Error(`Invalid hex ${label}.datumCbor`);
          }
        }
        if (raw.assets !== undefined) {
          if (!isRecord(raw.assets)) {
            throw new Error(`Invalid ${label}.assets map`);
          }
          for (const [assetId, qty] of Object.entries(raw.assets)) {
            if (!/^[0-9a-fA-F]{56}\.(?:[0-9a-fA-F]{2})*$/.test(assetId)) {
              throw new Error(`Invalid asset key in ${label}.assets: ${assetId}`);
            }
            parseUQty(qty);
          }
        }
        return outRef;
      };

      const ctxConfigRef = validateContextUtxoRef(ctxObj.configUtxo, "context.configUtxo");
      if (config.utxoRef !== undefined) {
        const snapConfigRef = validateOutRef(config.utxoRef, "snapshot.config.utxoRef");
        if (ctxConfigRef !== snapConfigRef) {
          throw new Error(
            `VaultReadResponse context.configUtxo.utxoRef (${ctxConfigRef}) does not match snapshot.config.utxoRef (${snapConfigRef})`,
          );
        }
      }
      const ctxStateRef = validateContextUtxoRef(ctxObj.stateUtxo, "context.stateUtxo");
      if (ctxStateRef !== res.basis.stateRef.toLowerCase()) {
        throw new Error(
          `VaultReadResponse context.stateUtxo.utxoRef (${ctxStateRef}) does not match basis.stateRef (${res.basis.stateRef})`,
        );
      }
      if (ctxObj.metadataUtxo === undefined) {
        throw new Error("VaultReadResponse context.metadataUtxo must be null or UtxoRef");
      }
      if (ctxObj.metadataUtxo !== null) {
        validateContextUtxoRef(ctxObj.metadataUtxo, "context.metadataUtxo");
      }
      if (ctxObj.registryUtxo !== undefined && ctxObj.registryUtxo !== null) {
        validateContextUtxoRef(ctxObj.registryUtxo, "context.registryUtxo");
      }
      if (!Array.isArray(ctxObj.cip113CustodyUtxos)) {
        throw new Error("VaultReadResponse context.cip113CustodyUtxos must be an array");
      }
      for (let i = 0; i < ctxObj.cip113CustodyUtxos.length; i++) {
        const item = ctxObj.cip113CustodyUtxos[i];
        if (!isRecord(item)) {
          throw new Error(`VaultReadResponse context.cip113CustodyUtxos[${i}] must be an object`);
        }
        validateOutRef(item.utxoRef, `context.cip113CustodyUtxos[${i}].utxoRef`);
        if (typeof item.vaultId !== "string" || item.vaultId.toLowerCase() !== id) {
          throw new Error(
            `VaultReadResponse context.cip113CustodyUtxos[${i}].vaultId mismatch: expected ${id}, got ${String(item.vaultId)}`,
          );
        }
        if (
          item.role !== "vault_custody" &&
          item.role !== "request_escrow" &&
          item.role !== "claim_escrow"
        ) {
          throw new Error(`Invalid context.cip113CustodyUtxos[${i}].role: ${String(item.role)}`);
        }
        if (item.status !== "unspent" && item.status !== "spent") {
          throw new Error(`Invalid context.cip113CustodyUtxos[${i}].status: ${String(item.status)}`);
        }
        if (item.pairedRef !== null) {
          validateOutRef(item.pairedRef, `context.cip113CustodyUtxos[${i}].pairedRef`);
        }
        for (const f of ["programmableLogicBase", "stakeScriptHash", "assetPolicy"] as const) {
          if (typeof item[f] !== "string" || !HEX28_RE.test(item[f])) {
            throw new Error(`Invalid context.cip113CustodyUtxos[${i}].${f}`);
          }
        }
        if (typeof item.assetName !== "string" || !ASSET_NAME_HEX_RE.test(item.assetName)) {
          throw new Error(`Invalid context.cip113CustodyUtxos[${i}].assetName`);
        }
        parseUQty(item.quantity);
        parseUQty(item.lovelace);
      }
      if (!isRecord(ctxObj.referenceScripts)) {
        throw new Error("VaultReadResponse context.referenceScripts must be an object");
      }
      for (const [k, v] of Object.entries(ctxObj.referenceScripts)) {
        if (v !== null) {
          validateOutRef(v, `context.referenceScripts.${k}`);
        }
      }
      if (ctxObj.valuationEnvelopeCbor !== undefined && ctxObj.valuationEnvelopeCbor !== null) {
        if (
          typeof ctxObj.valuationEnvelopeCbor !== "string" ||
          !/^(?:[0-9a-fA-F]{2})+$/.test(ctxObj.valuationEnvelopeCbor)
        ) {
          throw new Error("Invalid hex context.valuationEnvelopeCbor");
        }
      }
    }
    if (!isValidBasisCursor(nav.basis) || !basisEqual(nav.basis, res.basis)) {
      throw new Error("NAV report basis does not match atomic read response basis");
    }
    if (!Array.isArray(res.quotes) || res.quotes.length !== 1) {
      throw new Error("VaultReadResponse must return exactly 1 quote");
    }
    const serverQuote = res.quotes[0];
    if (!isRecord(serverQuote)) {
      throw new Error("VaultReadResponse quote item must be an object");
    }
    if (serverQuote.op !== op || parseUQty(serverQuote.amount) !== amount) {
      throw new Error(
        `Server quote op/amount mismatch: expected (${op}, ${amount.toString()}), got (${String(serverQuote.op)}, ${String(serverQuote.amount)})`,
      );
    }

    const sequence = parseUQty(res.basis.sequence);
    if (state.sequence !== undefined && parseUQty(state.sequence) !== sequence) {
      throw new Error(
        `Snapshot state.sequence (${String(state.sequence)}) does not match basis.sequence (${sequence.toString()})`,
      );
    }
    if (!validUQty(sequence + 1n)) {
      throw new Error("Vault sequence reached UQTY_MAX");
    }

    const idleAssets = parseUQty(state.idleAssets);
    const supply = parseUQty(state.economicSupply);
    const va = parseUQty(config.virtualAssets);
    const vs = parseUQty(config.virtualShares);
    if (!validUQtyPos(va) || !validUQtyPos(vs)) {
      throw new Error("Snapshot config virtualAssets and virtualShares must be positive UQty");
    }

    const entryBps = parseBps(config.entryBps, MAX_ENTRY_EXIT_BPS, "entryBps");
    const exitBps = parseBps(config.exitBps, MAX_ENTRY_EXIT_BPS, "exitBps");
    const managementBps = parseBps(config.managementBps, MAX_MGMT_BPS, "managementBps");
    const performanceBps = parseBps(config.performanceBps, MAX_PERF_BPS, "performanceBps");
    const maxBacking = config.maxBacking === null ? null : parseUQty(config.maxBacking);

    if (
      typeof config.executionModes !== "number" ||
      !Number.isSafeInteger(config.executionModes) ||
      config.executionModes < 3 ||
      config.executionModes > 15
    ) {
      throw new Error(
        `Invalid snapshot config.executionModes (expected integer 3..15): ${String(config.executionModes)}`,
      );
    }

    const isEntry = op === "previewDeposit" || op === "previewMint";

    // Execution modes gate
    if (isEntry) {
      if ((config.executionModes & MODE_SYNC_ENTRY) === 0) {
        throw new Error(`Sync entry mode disabled for vault ${id}`);
      }
    } else {
      if ((config.executionModes & MODE_SYNC_EXIT) === 0) {
        throw new Error(`Sync exit mode disabled for vault ${id}`);
      }
    }

    // Epoch phase gate
    if (state.epoch !== null) {
      if (!isRecord(state.epoch) || typeof state.epoch.phase !== "string") {
        throw new Error("Invalid snapshot state.epoch object");
      }
      if (state.epoch.phase !== "EpochOpen") {
        throw new Error(`Sync operations blocked during epoch phase ${state.epoch.phase}`);
      }
    }

    // Pause gate with auto-clear at asOfPosixMs
    const pause = parsePauseState(state.pause);
    const { effectiveFlags } = evalPause(pause, asOfMs);
    if (isEntry && (effectiveFlags & PAUSE_ENTRY) !== 0) {
      throw new Error(`Vault ${id} entry is paused at ${asOfMs.toString()}`);
    }
    if (!isEntry && (effectiveFlags & PAUSE_EXIT) !== 0) {
      throw new Error(`Vault ${id} exit is paused at ${asOfMs.toString()}`);
    }

    // Health gate & effectiveExitBps waiver on solvent Closing(_, false)
    const health = parseHealthState(state.health);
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

    const fees = parseFeeState(state.fees);
    if (fees === null && (managementBps > 0n || performanceBps > 0n)) {
      throw new Error(
        "Snapshot state.fees cannot be null when managementBps or performanceBps is non-zero",
      );
    }
    const owed0 = owedFeesOf(fees);

    // NAV & e0 composition verification
    if (!isRecord(nav.totals)) {
      throw new Error("NAV report missing totals");
    }
    const navIdle = parseUQty(nav.totals.idleAssets);
    if (navIdle !== idleAssets) {
      throw new Error(
        `NAV totals.idleAssets (${navIdle.toString()}) does not match snapshot.state.idleAssets (${idleAssets.toString()})`,
      );
    }
    const navNetEquity = parseSQty(nav.totals.netEquity);

    const accountingProfile = config.accountingProfile;
    if (!isRecord(accountingProfile) || typeof accountingProfile.kind !== "string") {
      throw new Error("Invalid snapshot config.accountingProfile");
    }

    let e0: bigint;
    if (accountingProfile.kind === "DirectCustody") {
      if (state.managed !== null) {
        throw new Error("DirectCustody vault must have state.managed === null");
      }
      if (parseUQty(res.basis.strategyNonce) !== 0n) {
        throw new Error(`DirectCustody vault must have basis.strategyNonce="0", got "${res.basis.strategyNonce}"`);
      }
      if (nav.provenance !== "direct") {
        throw new Error(`DirectCustody vault requires provenance="direct", got "${String(nav.provenance)}"`);
      }
      if (navNetEquity !== idleAssets) {
        throw new Error(
          `DirectCustody NAV netEquity (${navNetEquity.toString()}) must equal idleAssets (${idleAssets.toString()})`,
        );
      }
      if (nav.totals.grossAssets !== undefined && parseUQty(nav.totals.grossAssets) !== idleAssets) {
        throw new Error(
          `DirectCustody NAV grossAssets (${String(nav.totals.grossAssets)}) must equal idleAssets (${idleAssets.toString()})`,
        );
      }
      e0 = idleAssets;
    } else if (accountingProfile.kind === "ManagedVault") {
      if (!isRecord(state.managed)) {
        throw new Error("ManagedVault requires non-null snapshot.state.managed state");
      }
      if (nav.provenance !== "onchain_valuation" && nav.provenance !== "pull_oracle") {
        throw new Error(
          `ManagedVault sync quote requires "onchain_valuation" or "pull_oracle" provenance, got "${String(nav.provenance)}"`,
        );
      }
      if (opts.includeContext && nav.provenance === "pull_oracle") {
        const envCbor = res.context?.valuationEnvelopeCbor;
        if (typeof envCbor !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(envCbor)) {
          throw new Error(
            "ManagedVault pull_oracle read response with includeContext=true missing valid context.valuationEnvelopeCbor",
          );
        }
      }
      if (!isRecord(nav.staleness) || typeof nav.staleness.isStale !== "boolean") {
        throw new Error("ManagedVault NAV missing staleness metadata");
      }
      if (nav.staleness.isStale) {
        throw new Error(`ManagedVault ${id} NAV is stale`);
      }
      if (
        typeof nav.staleness.ageMs !== "number" ||
        !Number.isFinite(nav.staleness.ageMs) ||
        nav.staleness.ageMs < 0
      ) {
        throw new Error(
          `ManagedVault NAV staleness.ageMs is invalid: ${String(nav.staleness.ageMs)}`,
        );
      }
      if (
        nav.staleness.maxValuationAgeMs !== null &&
        nav.staleness.maxValuationAgeMs !== undefined
      ) {
        if (
          typeof nav.staleness.maxValuationAgeMs !== "number" ||
          !Number.isFinite(nav.staleness.maxValuationAgeMs) ||
          nav.staleness.maxValuationAgeMs < 0
        ) {
          throw new Error(
            `ManagedVault NAV staleness.maxValuationAgeMs is invalid: ${String(nav.staleness.maxValuationAgeMs)}`,
          );
        }
        if (nav.staleness.ageMs > nav.staleness.maxValuationAgeMs) {
          throw new Error(
            `ManagedVault ${id} NAV ageMs (${nav.staleness.ageMs}) exceeds maxValuationAgeMs (${nav.staleness.maxValuationAgeMs})`,
          );
        }
      }
      if (accountingProfile.maxValuationAgeMs !== undefined) {
        const profileMaxAgeMs = parsePosixMs(
          accountingProfile.maxValuationAgeMs,
          "accountingProfile.maxValuationAgeMs",
        );
        if (BigInt(Math.ceil(nav.staleness.ageMs)) > profileMaxAgeMs) {
          throw new Error(
            `ManagedVault ${id} NAV ageMs (${nav.staleness.ageMs}) exceeds config maxValuationAgeMs (${profileMaxAgeMs.toString()})`,
          );
        }
      }

      const managedNonce = parseUQty(state.managed.strategyNonce);
      const basisNonce = parseUQty(res.basis.strategyNonce);
      const navNonce = parseUQty(nav.strategyNonce);
      if (basisNonce !== managedNonce) {
        throw new Error(
          `ManagedVault basis.strategyNonce (${basisNonce.toString()}) does not match snapshot.state.managed.strategyNonce (${managedNonce.toString()})`,
        );
      }
      if (navNonce !== managedNonce) {
        throw new Error(
          `ManagedVault NAV strategyNonce (${navNonce.toString()}) does not match snapshot.state.managed.strategyNonce (${managedNonce.toString()})`,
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
      if (nav.totals.grossAssets !== undefined) {
        const navGross =
          navDeployed >= 0n
            ? parseUQty(nav.totals.grossAssets)
            : parseSQty(nav.totals.grossAssets);
        if (navGross !== idleAssets + navDeployed || navGross - navLiabilities !== navNetEquity) {
          throw new Error(
            `ManagedVault NAV grossAssets (${navGross.toString()}) inconsistent with idleAssets + deployedValue (${(idleAssets + navDeployed).toString()}) and liabilities (${navLiabilities.toString()})`,
          );
        }
      }
      e0 = navNetEquity;

      const maxNavDeviationBps = parseBps(
        accountingProfile.maxNavDeviationBps,
        MAX_NAV_DEV_BPS,
        "maxNavDeviationBps",
      );
      const eHold0 = e0 - owed0;
      if (maxNavDeviationBps > 0n && supply > 0n) {
        if (eHold0 <= 0n) {
          throw new Error("ManagedVault holder equity must be positive for circuit breaker");
        }
        const anchorNum = parseUQty(state.managed.navAnchorNum);
        const anchorDen = parseUQty(state.managed.navAnchorDen);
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
      throw new Error("Unknown snapshot.config.accountingProfile kind");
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
        throw new Error("Non-zero fee cannot be applied when snapshot.state.fees is null");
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

    let verifiedAssets: string | undefined;
    if (serverQuote.assets !== undefined) {
      const serverAssets = parseUQty(serverQuote.assets);
      const expectedAssets = isEntry ? local.gross : local.net;
      if (serverAssets !== expectedAssets) {
        throw new Error(
          `Quote cross-verification mismatch for ${op} assets: server=${serverAssets.toString()} local=${expectedAssets.toString()}`,
        );
      }
      verifiedAssets = serverAssets.toString();
    }

    const verifiedQuote: SyncQuoteItem = {
      op,
      amount: amount.toString(),
      gross: serverGross.toString(),
      fee: serverFee.toString(),
      net: serverNet.toString(),
      shares: serverShares.toString(),
      ...(verifiedAssets !== undefined ? { assets: verifiedAssets } : {}),
    };

    return { quote: verifiedQuote, local, response: res };
  }
}
