// OpenAPI v1 Atomic Read Engine & Live Mode 2/3 NAV Composition (CVS-ECOSYSTEM §6.3)
// Matches `@cvs/client` DTO types and `CvsClient.verifiedSyncQuote` 1-to-1.

import { readFileSync } from "node:fs";
import {
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  PAUSE_ASYNC_REQUEST,
  PAUSE_EXIT,
  TOKEN_CONFIG_HEX,
  accrueFees,
  convertToAssetsDown,
  convertToSharesDown,
  decodePlutusData,
  evalPause,
  hexToBytes,
  maxDeposit as coreMaxDeposit,
  maxMint as coreMaxMint,
  maxRedeem as coreMaxRedeem,
  maxWipeoutRedeem as coreMaxWipeoutRedeem,
  maxWithdraw as coreMaxWithdraw,
  owedFeesOf,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  validPosixMs,
  validUQty,
  type Cip113ProtocolRef,
  type FeeSchedule,
  type FeeState,
  type Hash28,
  type HealthState,
  type ManagedState,
  type PauseState,
  type RoleAuth,
  type StateDatum,
  type VaultTerms,
} from "@cvs/core";
import {
  decodeConfigDatum,
  decodeStateDatum,
} from "@cvs/schemas";
import {
  hexEq,
  refNftNameOf,
  slotToPosixMs,
} from "@cvs/tx";
import type {
  AccountingProfileDto,
  BasisCursor,
  BasisMismatchErrorBody,
  Cip113CustodyUtxoDto,
  ClaimDto,
  DiscoverVaultDto,
  EpochStateDto,
  ExpectedBasis,
  FeeStateDto,
  HealthLiveResponse,
  HealthReadyResponse,
  HealthStateDto,
  IndexerStatusDto,
  ListClaimsParams,
  ListRequestsParams,
  ListVaultsParams,
  ManagedStateDto,
  NavPositionDto,
  NavProvenance,
  PaginatedResponse,
  PauseStateDto,
  RequestDto,
  TipCursor,
  UtxoRefDto,
  VaultConfigDto,
  VaultContextDto,
  VaultDetailResponse,
  VaultMaxLimitsDto,
  VaultMetaDto,
  VaultMetadataDto,
  VaultNavReportDto,
  VaultOwnershipDto,
  VaultReadQuoteItem,
  VaultReadRequest,
  VaultReadResponse,
  VaultSnapshotDto,
  VaultStateDto,
  VaultSummaryDto,
} from "@cvs/client";
import type { SqlValue } from "./db.ts";
import type { CvsBlockIngestor } from "./ingestor.ts";
import {
  formatCredential,
  formatOutRef,
  parseCardanoAddress,
  parseCredentialString,
  serializeRoleAuth,
  type Cip113CustodyUtxoRow,
  type ClaimRow,
  type FactoryRegistryRow,
  type MetadataCip68Row,
  type NavSnapshotRow,
  type PositionSlotRow,
  type RequestRow,
  type ShareHolderRow,
  type VaultConfigRow,
  type VaultRow,
  type VaultStateRow,
} from "./schema.ts";

const HEX28_RE = /^[0-9a-fA-F]{56}$/;
const HEX32_RE = /^[0-9a-fA-F]{64}$/;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-fA-F]{2}){0,32}$/;
const UQTY_RE = /^(0|[1-9][0-9]*)$/;
const OUTREF_RE = /^[0-9a-fA-F]{64}#(0|[1-9][0-9]*)$/;

const MAX_QUOTES_PER_READ = 64;
const ESCROW_QUERY_CHUNK_SIZE = 500;

const ALLOWED_READ_INCLUDES: ReadonlySet<string> = new Set([
  "snapshot",
  "nav",
  "maxLimits",
  "ownership",
  "context",
]);
const VALID_REQUEST_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "settled",
  "cancelled",
  "expired_refunded",
]);
const VALID_REQUEST_KINDS: ReadonlySet<string> = new Set(["deposit", "redeem"]);
const VALID_DELIVERY_MODES: ReadonlySet<string> = new Set(["funded_claim", "direct_delivery"]);
const VALID_CLAIM_STATUSES: ReadonlySet<string> = new Set(["unclaimed", "delivered"]);

const ZERO_FEE_RECIPIENT = {
  paymentCredential: { type: "VerificationKey" as const, hash: "00".repeat(28) },
  stakeCredential: null,
};

const BASIS_KEYS = [
  "slot",
  "blockHash",
  "stateRef",
  "sequence",
  "configVersion",
  "strategyNonce",
] as const;

const MODE_BIT_BY_NAME: ReadonlyMap<string, number> = new Map<string, number>([
  ["sync_entry", MODE_SYNC_ENTRY],
  ["sync_exit", MODE_SYNC_EXIT],
  ["async_entry", MODE_ASYNC_ENTRY],
  ["async_exit", MODE_ASYNC_EXIT],
]);

export interface ReadEngineOptions {
  readonly serverVersion?: string;
  readonly upstreamConnectedProvider?: () => boolean;
  readonly maxReadyTipAgeMs?: number;
  readonly nowMs?: () => number;
}

export interface HttpEngineResult<T = unknown> {
  readonly status: number;
  readonly body: T;
}

function encodeCursor(key: string): string {
  return Buffer.from(JSON.stringify({ k: key }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  if (typeof cursor !== "string" || cursor.length === 0) {
    throw new ReadEngineHttpError(400, "INVALID_CURSOR", "Pagination cursor must not be empty");
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      k?: unknown;
    };
    if (typeof parsed.k !== "string") {
      throw new Error("invalid cursor payload");
    }
    return parsed.k;
  } catch {
    throw new ReadEngineHttpError(400, "INVALID_CURSOR", `Invalid pagination cursor: ${cursor}`);
  }
}

export class ReadEngineHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ReadEngineHttpError";
    this.status = status;
    this.code = code;
  }
}

function parseModesBitmask(modes: number | string | readonly string[]): number {
  if (typeof modes === "number") {
    if (!Number.isSafeInteger(modes) || modes < 1 || modes > 15) {
      throw new ReadEngineHttpError(400, "INVALID_MODES", `Invalid modes bitmask: ${modes}`);
    }
    return modes;
  }
  const str = Array.isArray(modes) ? modes.join(",") : String(modes);
  if (/^[0-9]+$/.test(str)) {
    const n = Number(str);
    if (!Number.isSafeInteger(n) || n < 1 || n > 15) {
      throw new ReadEngineHttpError(400, "INVALID_MODES", `Invalid modes bitmask: ${str}`);
    }
    return n;
  }
  let mask = 0;
  for (const part of str.split(",")) {
    const bit = MODE_BIT_BY_NAME.get(part.trim());
    if (bit === undefined) {
      throw new ReadEngineHttpError(400, "INVALID_MODES", `Invalid mode name: ${part}`);
    }
    mask |= bit;
  }
  if (mask === 0) {
    throw new ReadEngineHttpError(400, "INVALID_MODES", "Empty modes filter");
  }
  return mask;
}

function parseLimit(limit: number | undefined): number {
  if (limit === undefined) return 25;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ReadEngineHttpError(400, "INVALID_LIMIT", `Limit must be 1..100, got ${limit}`);
  }
  return limit;
}

function parseVaultIdOrThrow(vaultId: string): Hash28 {
  if (!HEX28_RE.test(vaultId)) {
    throw new ReadEngineHttpError(400, "INVALID_VAULT_ID", `Invalid vaultId: ${vaultId}`);
  }
  return vaultId.toLowerCase();
}

function parseControllerFilterOrThrow(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", "Controller filter must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", "Controller filter must not be empty");
  }
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid JSON controller filter: ${raw}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_CONTROLLER",
        "Controller JSON filter must be a RoleAuth object",
      );
    }
    const obj = parsed as Record<string, unknown>;
    const kind = obj["kind"];
    if (kind === "Key") {
      const vkh = obj["vkh"];
      if (typeof vkh !== "string" || !HEX28_RE.test(vkh)) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_CONTROLLER",
          "Controller Key.vkh must be a 56-char hex string",
        );
      }
      return serializeRoleAuth({ kind: "Key", vkh: vkh.toLowerCase() });
    }
    if (kind === "WithdrawScript") {
      const scriptHash = obj["scriptHash"];
      if (typeof scriptHash !== "string" || !HEX28_RE.test(scriptHash)) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_CONTROLLER",
          "Controller WithdrawScript.scriptHash must be a 56-char hex string",
        );
      }
      return serializeRoleAuth({ kind: "WithdrawScript", scriptHash: scriptHash.toLowerCase() });
    }
    if (kind === "CapabilityNft") {
      const policy = obj["policy"];
      const name = obj["name"];
      if (
        typeof policy !== "string" ||
        !HEX28_RE.test(policy) ||
        typeof name !== "string" ||
        !ASSET_NAME_HEX_RE.test(name)
      ) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_CONTROLLER",
          "Controller CapabilityNft requires 56-hex policy and valid asset name hex",
        );
      }
      return serializeRoleAuth({
        kind: "CapabilityNft",
        policy: policy.toLowerCase(),
        name: name.toLowerCase(),
      });
    }
    throw new ReadEngineHttpError(
      400,
      "INVALID_CONTROLLER",
      `Unknown RoleAuth controller kind: ${String(kind)}`,
    );
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("key:")) {
    const hash = lower.slice(4);
    if (!HEX28_RE.test(hash)) {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid key controller: ${raw}`);
    }
    return serializeRoleAuth({ kind: "Key", vkh: hash });
  }
  if (lower.startsWith("vk:")) {
    const hash = lower.slice(3);
    if (!HEX28_RE.test(hash)) {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid vk controller: ${raw}`);
    }
    return serializeRoleAuth({ kind: "Key", vkh: hash });
  }
  if (lower.startsWith("script:")) {
    const hash = lower.slice(7);
    if (!HEX28_RE.test(hash)) {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid script controller: ${raw}`);
    }
    return serializeRoleAuth({ kind: "WithdrawScript", scriptHash: hash });
  }
  if (lower.startsWith("sc:")) {
    const hash = lower.slice(3);
    if (!HEX28_RE.test(hash)) {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid sc controller: ${raw}`);
    }
    return serializeRoleAuth({ kind: "WithdrawScript", scriptHash: hash });
  }
  if (lower.startsWith("nft:")) {
    const rest = lower.slice(4);
    const dot = rest.indexOf(".");
    if (dot !== 56 || rest.indexOf(".", dot + 1) !== -1) {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid nft controller: ${raw}`);
    }
    const policy = rest.slice(0, 56);
    const name = rest.slice(57);
    if (!HEX28_RE.test(policy) || !ASSET_NAME_HEX_RE.test(name)) {
      throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid nft controller: ${raw}`);
    }
    return serializeRoleAuth({ kind: "CapabilityNft", policy, name });
  }
  throw new ReadEngineHttpError(400, "INVALID_CONTROLLER", `Invalid controller filter: ${raw}`);
}

function parseEpochIdParamOrThrow(raw: string | bigint | number): string {
  if (typeof raw === "bigint") {
    if (!validUQty(raw)) {
      throw new ReadEngineHttpError(400, "INVALID_EPOCH_ID", `epochId out of UQty bounds: ${raw.toString()}`);
    }
    return raw.toString();
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0 || !validUQty(BigInt(raw))) {
      throw new ReadEngineHttpError(400, "INVALID_EPOCH_ID", `Invalid epochId: ${String(raw)}`);
    }
    return String(raw);
  }
  if (typeof raw !== "string" || raw.length > 39 || !UQTY_RE.test(raw) || !validUQty(BigInt(raw))) {
    throw new ReadEngineHttpError(400, "INVALID_EPOCH_ID", `Invalid epochId: ${String(raw)}`);
  }
  return raw;
}

function validateExpectedBasisOrThrow(raw: unknown): ExpectedBasis {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set<string>(BASIS_KEYS);
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", `Unknown expectedBasis field: ${k}`);
    }
  }
  const slot = obj["slot"];
  if (slot !== undefined) {
    if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis.slot must be a non-negative safe integer");
    }
  }
  const blockHash = obj["blockHash"];
  if (blockHash !== undefined) {
    if (typeof blockHash !== "string" || !HEX32_RE.test(blockHash)) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis.blockHash must be a 64-char hex string");
    }
  }
  const stateRef = obj["stateRef"];
  if (stateRef !== undefined) {
    if (stateRef !== null && (typeof stateRef !== "string" || !OUTREF_RE.test(stateRef))) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis.stateRef must be null or '<64-hex>#<index>'");
    }
  }
  const sequence = obj["sequence"];
  if (sequence !== undefined) {
    if (
      typeof sequence !== "string" ||
      sequence.length > 39 ||
      !UQTY_RE.test(sequence) ||
      !validUQty(BigInt(sequence))
    ) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis.sequence must be a valid UQty decimal string");
    }
  }
  const configVersion = obj["configVersion"];
  if (configVersion !== undefined) {
    if (typeof configVersion !== "number" || !Number.isSafeInteger(configVersion) || configVersion < 0) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis.configVersion must be a non-negative safe integer");
    }
  }
  const strategyNonce = obj["strategyNonce"];
  if (strategyNonce !== undefined) {
    if (
      typeof strategyNonce !== "string" ||
      strategyNonce.length > 39 ||
      !UQTY_RE.test(strategyNonce) ||
      !validUQty(BigInt(strategyNonce))
    ) {
      throw new ReadEngineHttpError(400, "INVALID_EXPECTED_BASIS", "expectedBasis.strategyNonce must be a valid UQty decimal string");
    }
  }
  return raw as ExpectedBasis;
}

function assertQuoteUQty(value: bigint, field: string): string {
  if (!validUQty(value)) {
    throw new ReadEngineHttpError(
      400,
      "QUOTE_OVERFLOW",
      `Computed quote ${field} exceeds 128-bit UQty bounds`,
    );
  }
  return value.toString();
}

function computePhysicalStateLovelace(vault: VaultRow, stateRow: VaultStateRow): string {
  const storage = BigInt(stateRow.storage_lovelace);
  const isPureAda = vault.underlying_policy === null && vault.underlying_cip113_json === null;
  return (storage + (isPureAda ? BigInt(stateRow.idle_assets) : 0n)).toString();
}

function parseJsonStringRecord(
  raw: string | null | undefined,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // ignore malformed json
  }
  return undefined;
}

function buildConfigUtxoRefDto(
  vault: VaultRow,
  configRow: VaultConfigRow,
): UtxoRefDto {
  const vid = vault.vault_id.toLowerCase();
  const assets: Record<string, string> = {
    [`${vid}.${TOKEN_CONFIG_HEX}`]: "1",
  };
  if (vault.factory_policy !== null) {
    assets[`${vault.factory_policy.toLowerCase()}.${vid}`] = "1";
  }
  return {
    utxoRef: formatOutRef(configRow.utxo_tx_id, configRow.utxo_index),
    ...(configRow.config_address_hex ? { address: configRow.config_address_hex } : {}),
    lovelace: configRow.storage_lovelace,
    assets,
    datumCbor: configRow.config_cbor,
  };
}

function buildMetadataUtxoRefDto(
  vault: VaultRow,
  configRow: VaultConfigRow,
  metadataRow: MetadataCip68Row | null,
): UtxoRefDto | null {
  if (!metadataRow || metadataRow.status !== "active") {
    return null;
  }
  const vid = vault.vault_id.toLowerCase();
  let assets: Record<string, string> | undefined;
  try {
    const cfg = decodeConfigDatum(decodePlutusData(hexToBytes(configRow.config_cbor)));
    const refNftName = refNftNameOf(cfg.terms.shareProfile).toLowerCase();
    assets = { [`${vid}.${refNftName}`]: "1" };
  } catch {
    // omit derived fields if config CBOR cannot be decoded
  }
  return {
    utxoRef: metadataRow.ref_utxo_ref,
    ...(metadataRow.metadata_address_hex ? { address: metadataRow.metadata_address_hex } : {}),
    ...(assets !== undefined ? { assets } : {}),
  };
}

function buildStateUtxoRefDto(vault: VaultRow, stateRow: VaultStateRow): UtxoRefDto {
  const assets = parseJsonStringRecord(stateRow.state_assets_json);
  return {
    utxoRef: formatOutRef(stateRow.utxo_tx_id, stateRow.utxo_index),
    ...(stateRow.state_address_hex ? { address: stateRow.state_address_hex } : {}),
    lovelace: computePhysicalStateLovelace(vault, stateRow),
    ...(assets !== undefined ? { assets } : {}),
    datumCbor: stateRow.state_cbor,
  };
}

function resolveStatePositionSlotOrder(stateRow: VaultStateRow): string[] | null {
  if (stateRow.managed_json) {
    try {
      const parsed = JSON.parse(stateRow.managed_json) as {
        positionSlots?: readonly { slotId?: unknown }[];
      };
      if (Array.isArray(parsed.positionSlots) && parsed.positionSlots.length > 0) {
        const ids = parsed.positionSlots
          .map((ps) => (typeof ps?.slotId === "string" ? ps.slotId.toLowerCase() : null))
          .filter((s): s is string => s !== null && s.length > 0);
        // Require complete 1-to-1 positional alignment so malformed entries never shift indices
        if (ids.length === parsed.positionSlots.length) return ids;
      }
    } catch {
      // fall back to state_cbor
    }
  }
  if (stateRow.state_cbor) {
    try {
      const decoded = decodeStateDatum(decodePlutusData(hexToBytes(stateRow.state_cbor)));
      if (decoded.managed !== null && decoded.managed.positionSlots.length > 0) {
        return decoded.managed.positionSlots.map((ps) => ps.slotId.toLowerCase());
      }
    } catch {
      // ignore synthetic/non-CBOR state_cbor in unit fixtures
    }
  }
  return null;
}

function mapCustodyRowToDto(row: Cip113CustodyUtxoRow): Cip113CustodyUtxoDto {
  return {
    utxoRef: row.utxo_ref,
    vaultId: row.vault_id,
    role: row.role,
    pairedRef: row.paired_ref,
    programmableLogicBase: row.programmable_logic_base,
    stakeScriptHash: row.stake_script_hash,
    assetPolicy: row.asset_policy,
    assetName: row.asset_name,
    quantity: row.quantity,
    lovelace: row.lovelace,
    status: row.status,
    createdSlot: row.created_slot,
    spentSlot: row.spent_slot,
  };
}

function mapHealthRowToDto(row: VaultStateRow): HealthStateDto {
  switch (row.health_kind) {
    case "Healthy":
      return { kind: "Healthy" };
    case "Impaired":
      return { kind: "Impaired" };
    case "Insolvent":
      return { kind: "Insolvent" };
    case "Closing":
      return {
        kind: "Closing",
        closeAfter: row.close_after ?? 0,
        insolvent: row.health_insolvent === 1,
      };
  }
}

function mapHealthRowToCore(row: VaultStateRow): HealthState {
  switch (row.health_kind) {
    case "Healthy":
      return { kind: "Healthy" };
    case "Impaired":
      return { kind: "Impaired" };
    case "Insolvent":
      return { kind: "Insolvent" };
    case "Closing":
      return {
        kind: "Closing",
        closeAfter: BigInt(row.close_after ?? 0),
        insolvent: row.health_insolvent === 1,
      };
  }
}

function mapVaultMetaToDto(v: VaultRow): VaultMetaDto {
  return {
    vaultId: v.vault_id,
    factoryPolicy: v.factory_policy,
    templateVersion: v.template_version,
    seedTxId: v.seed_tx_id,
    seedIndex: v.seed_index,
    underlyingPolicy: v.underlying_policy,
    underlyingName: v.underlying_name,
    underlyingCip113: v.underlying_cip113_json
      ? (JSON.parse(v.underlying_cip113_json) as Cip113ProtocolRef)
      : null,
    shareProfileKind: v.share_profile_kind,
    sharePolicy: v.share_asset_policy,
    shareAssetName: v.share_asset_name,
    refNftName: v.ref_nft_name,
    accountingProfileKind: v.accounting_profile_kind,
    executionModes: v.execution_modes,
    status: v.status,
    createdSlot: v.created_slot,
    updatedSlot: v.updated_slot,
    closedSlot: v.closed_slot,
  };
}

function mapConfigRowToDto(cfgRow: VaultConfigRow): VaultConfigDto {
  const terms = JSON.parse(cfgRow.terms_json) as {
    virtualAssets: string;
    virtualShares: string;
    maxBacking: string | null;
    executionModes: number;
    maxBatch: number;
    maxRequestTtlMs: string;
    maxTxValidityMs: string;
    fees: {
      entryBps: string;
      exitBps: string;
      managementBps: string;
      performanceBps: string;
    };
    accountingProfile:
      | { kind: "DirectCustody" }
      | {
          kind: "ManagedVault";
          valuationValidator: string;
          maxValuationAgeMs: string;
          maxNavDeviationBps: string;
          allowedAdapters: string[];
        };
  };
  const modules = JSON.parse(cfgRow.modules_json) as Record<string, Hash28 | null>;
  const governance = JSON.parse(cfgRow.governance_json) as Record<string, unknown>;
  const pendingUpdate = cfgRow.pending_update_json
    ? (JSON.parse(cfgRow.pending_update_json) as Record<string, unknown>)
    : null;

  const accountingProfile: AccountingProfileDto =
    terms.accountingProfile.kind === "DirectCustody"
      ? { kind: "DirectCustody" }
      : {
          kind: "ManagedVault",
          valuationValidator: terms.accountingProfile.valuationValidator,
          maxValuationAgeMs: Number(terms.accountingProfile.maxValuationAgeMs),
          maxNavDeviationBps: terms.accountingProfile.maxNavDeviationBps,
          allowedAdapters: terms.accountingProfile.allowedAdapters,
        };

  return {
    configVersion: cfgRow.config_version,
    utxoRef: formatOutRef(cfgRow.utxo_tx_id, cfgRow.utxo_index),
    entryBps: terms.fees.entryBps,
    exitBps: terms.fees.exitBps,
    managementBps: terms.fees.managementBps,
    performanceBps: terms.fees.performanceBps,
    virtualAssets: terms.virtualAssets,
    virtualShares: terms.virtualShares,
    maxBacking: terms.maxBacking,
    executionModes: terms.executionModes,
    accountingProfile,
    maxBatch: terms.maxBatch,
    maxRequestTtlMs: Number(terms.maxRequestTtlMs),
    maxTxValidityMs: Number(terms.maxTxValidityMs),
    storageLovelace: cfgRow.storage_lovelace,
    modules,
    governance,
    pendingUpdate,
    configCbor: cfgRow.config_cbor,
    slot: cfgRow.slot,
  };
}

function mapStateRowToDto(stRow: VaultStateRow, vaultStatus: "active" | "closed"): VaultStateDto {
  const pause: PauseStateDto | null =
    stRow.pause_flags !== null && stRow.pause_expires_at !== null
      ? { flags: stRow.pause_flags, expiresAt: stRow.pause_expires_at }
      : null;
  const fees: FeeStateDto | null = stRow.fees_json
    ? (JSON.parse(stRow.fees_json) as FeeStateDto)
    : null;
  const managedRaw = stRow.managed_json
    ? (JSON.parse(stRow.managed_json) as ManagedStateDto)
    : null;
  const managed: ManagedStateDto | null = managedRaw
    ? {
        strategyNonce: managedRaw.strategyNonce,
        deployedValue: managedRaw.deployedValue,
        liabilities: managedRaw.liabilities,
        navAnchorNum: managedRaw.navAnchorNum,
        navAnchorDen: managedRaw.navAnchorDen,
      }
    : null;
  const epoch: EpochStateDto | null = stRow.epoch_json
    ? (JSON.parse(stRow.epoch_json) as EpochStateDto)
    : null;

  return {
    sequence: stRow.sequence,
    configVersion: stRow.config_version,
    utxoRef:
      vaultStatus === "closed" ? null : formatOutRef(stRow.utxo_tx_id, stRow.utxo_index),
    idleAssets: stRow.idle_assets,
    economicSupply: stRow.economic_supply,
    storageLovelace: stRow.storage_lovelace,
    health: mapHealthRowToDto(stRow),
    pause,
    fees,
    managed,
    epoch,
    stateCbor: stRow.state_cbor,
    slot: stRow.slot,
  };
}

function mapMetadataRowToDto(row: MetadataCip68Row | null): VaultMetadataDto | null {
  if (!row) return null;
  return {
    refUtxoRef: row.ref_utxo_ref,
    status: row.status,
    version: row.version,
    name: row.name,
    ticker: row.ticker,
    decimals: row.decimals,
    description: row.description,
    logo: row.logo,
    image: row.image,
    url: row.url,
    rawMetadata: row.raw_metadata_json
      ? (JSON.parse(row.raw_metadata_json) as Record<string, unknown>)
      : null,
    cip25Fallback: row.cip25_fallback_json
      ? (JSON.parse(row.cip25_fallback_json) as Record<string, unknown>)
      : null,
    updatedSlot: row.updated_slot,
  };
}

function compareExpectedBasis(
  expected: ExpectedBasis,
  actual: BasisCursor,
): boolean {
  for (const key of BASIS_KEYS) {
    const expVal = expected[key];
    if (expVal === undefined) continue;
    const actVal = actual[key];
    if (key === "blockHash") {
      if (typeof expVal !== "string" || expVal.toLowerCase() !== actual.blockHash.toLowerCase()) {
        return false;
      }
    } else if (key === "stateRef") {
      if (expVal === null) {
        if (actual.stateRef !== null) return false;
      } else if (
        typeof expVal !== "string" ||
        actual.stateRef === null ||
        expVal.toLowerCase() !== actual.stateRef.toLowerCase()
      ) {
        return false;
      }
    } else if (expVal !== actVal) {
      return false;
    }
  }
  return true;
}

// ----------------------------------------------------------------------------
// CvsReadEngine
// ----------------------------------------------------------------------------

const DEFAULT_SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      readonly version?: string;
    };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export class CvsReadEngine {
  readonly ingestor: CvsBlockIngestor;
  readonly serverVersion: string;
  private readonly upstreamConnectedProvider?: () => boolean;
  private readonly maxReadyTipAgeMs?: number;
  private readonly nowMs: () => number;

  constructor(ingestor: CvsBlockIngestor, opts: ReadEngineOptions = {}) {
    this.ingestor = ingestor;
    this.serverVersion = opts.serverVersion ?? DEFAULT_SERVER_VERSION;
    this.upstreamConnectedProvider = opts.upstreamConnectedProvider;
    this.maxReadyTipAgeMs = opts.maxReadyTipAgeMs;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  private resolveUpstreamConnected(): boolean | undefined {
    if (this.upstreamConnectedProvider !== undefined) {
      try {
        return Boolean(this.upstreamConnectedProvider());
      } catch {
        return false;
      }
    }
    return this.ingestor.isUpstreamConnected();
  }

  private async getIndexedTipCursor(): Promise<TipCursor & { readonly height: number }> {
    const c = await this.ingestor.db.getLatestCursor();
    if (!c) {
      return { slot: 0, blockHash: "00".repeat(32), height: 0 };
    }
    return { slot: c.slot, blockHash: c.block_hash, height: c.block_height };
  }

  private slotToDefaultPosixMs(slot: number): number {
    const bigSlot = BigInt(slot);
    const { zeroSlot, zeroTimeMs, slotLengthMs } = this.ingestor.slotConfig;
    const ms =
      bigSlot >= zeroSlot
        ? slotToPosixMs(bigSlot, this.ingestor.slotConfig)
        : zeroTimeMs + (bigSlot - zeroSlot) * slotLengthMs;
    return ms <= 0n ? 0 : Number(ms);
  }

  private resolveDefaultAsOfPosixMs(tipSlot: number, stateRow: VaultStateRow): number {
    let defaultAsOf = this.slotToDefaultPosixMs(tipSlot);
    if (stateRow.fees_json) {
      try {
        const parsed = JSON.parse(stateRow.fees_json) as { lastFeeTimestamp?: unknown };
        const rawTs = parsed.lastFeeTimestamp;
        if (typeof rawTs === "number") {
          if (Number.isFinite(rawTs) && rawTs > defaultAsOf) {
            defaultAsOf = rawTs;
          }
        } else if (typeof rawTs === "bigint") {
          const tsNum = Number(rawTs);
          if (Number.isFinite(tsNum) && tsNum > defaultAsOf) {
            defaultAsOf = tsNum;
          }
        } else if (typeof rawTs === "string" && rawTs.trim().length > 0) {
          const tsNum = Number(BigInt(rawTs.trim()));
          if (Number.isFinite(tsNum) && tsNum > defaultAsOf) {
            defaultAsOf = tsNum;
          }
        }
      } catch {
        // Ignore malformed fees_json and fall back to slot-derived tip timestamp
      }
    }
    return defaultAsOf;
  }

  private async loadVaultBundle(vaultId: Hash28): Promise<{
    readonly tip: TipCursor & { readonly height: number };
    readonly vault: VaultRow;
    readonly configRow: VaultConfigRow;
    readonly stateRow: VaultStateRow;
    readonly metadataRow: MetadataCip68Row | null;
    readonly basis: BasisCursor;
  } | null> {
    const tip = await this.getIndexedTipCursor();
    const vault = await this.ingestor.db.queryOne<VaultRow>(
      "SELECT * FROM vaults WHERE vault_id = ?",
      [vaultId],
    );
    if (!vault) return null;

    const configRow =
      (await this.ingestor.db.queryOne<VaultConfigRow>(
        "SELECT * FROM vault_configs WHERE vault_id = ? AND is_current = 1 LIMIT 1",
        [vaultId],
      )) ??
      (await this.ingestor.db.queryOne<VaultConfigRow>(
        "SELECT * FROM vault_configs WHERE vault_id = ? ORDER BY config_version DESC LIMIT 1",
        [vaultId],
      ));

    const stateRow =
      (await this.ingestor.db.queryOne<VaultStateRow>(
        "SELECT * FROM vault_states WHERE vault_id = ? AND is_current = 1 LIMIT 1",
        [vaultId],
      )) ??
      (await this.ingestor.db.queryOne<VaultStateRow>(
        `SELECT * FROM vault_states WHERE vault_id = ? ORDER BY ${this.ingestor.db.numericDescExpr("sequence")} LIMIT 1`,
        [vaultId],
      ));

    if (!configRow || !stateRow) return null;

    const metadataRow =
      (await this.ingestor.db.queryOne<MetadataCip68Row>(
        "SELECT * FROM metadata_cip68 WHERE vault_id = ?",
        [vaultId],
      )) ?? null;

    const managedParsed = stateRow.managed_json
      ? (JSON.parse(stateRow.managed_json) as { strategyNonce: string })
      : null;

    const basis: BasisCursor = {
      slot: tip.slot,
      blockHash: tip.blockHash,
      stateRef:
        vault.status === "closed"
          ? null
          : formatOutRef(stateRow.utxo_tx_id, stateRow.utxo_index),
      sequence: stateRow.sequence,
      configVersion: stateRow.config_version,
      strategyNonce: managedParsed ? managedParsed.strategyNonce : "0",
    };

    return { tip, vault, configRow, stateRow, metadataRow, basis };
  }

  /**
   * Build live `VaultNavReportDto` (§6.3.2) applying dynamic Mode 1/2/3 composition,
   * strict validity-window & stateRef staleness checks, fee-accrued sharePrice, and positions.
   */
  private async buildNavReport(
    vault: VaultRow,
    configRow: VaultConfigRow,
    stateRow: VaultStateRow,
    basis: BasisCursor,
    asOfPosixMs: number,
  ): Promise<{
    readonly nav: VaultNavReportDto;
    readonly e0: bigint;
    readonly ePre: bigint;
    readonly accruedOwedFees: bigint;
    readonly envelopeCbor: string | null;
  }> {
    const liveIdle = BigInt(stateRow.idle_assets);
    const supply = BigInt(stateRow.economic_supply);
    const cfgDto = mapConfigRowToDto(configRow);
    const va = BigInt(cfgDto.virtualAssets);
    const vs = BigInt(cfgDto.virtualShares);
    const health = mapHealthRowToCore(stateRow);

    const feesCore: FeeState | null = stateRow.fees_json
      ? (() => {
          const f = JSON.parse(stateRow.fees_json) as FeeStateDto;
          return {
            owedFees: BigInt(f.owedFees),
            feeMgmtRem: BigInt(f.feeMgmtRem),
            lastFeeTimestamp: BigInt(f.lastFeeTimestamp),
            hwmNum: BigInt(f.hwmNum),
            hwmDen: BigInt(f.hwmDen),
          };
        })()
      : null;

    const feeSchedule: FeeSchedule = {
      entryBps: BigInt(cfgDto.entryBps),
      exitBps: BigInt(cfgDto.exitBps),
      managementBps: BigInt(cfgDto.managementBps),
      performanceBps: BigInt(cfgDto.performanceBps),
      feeRecipient: ZERO_FEE_RECIPIENT,
    };

    const computeAccruedTotals = (eTotal: bigint): {
      readonly accruedOwedFees: bigint;
      readonly ePre: bigint;
      readonly sharePriceNum: bigint;
      readonly sharePriceDen: bigint;
    } => {
      const accrualAsOf =
        feesCore !== null && BigInt(asOfPosixMs) < feesCore.lastFeeTimestamp
          ? feesCore.lastFeeTimestamp
          : BigInt(asOfPosixMs);
      let accruedOwedFees = owedFeesOf(feesCore);
      let ePre = eTotal - accruedOwedFees;
      try {
        const acc = accrueFees(
          eTotal,
          supply,
          va,
          vs,
          health,
          feeSchedule,
          feesCore,
          accrualAsOf,
        );
        ePre = acc.ePre;
        accruedOwedFees = owedFeesOf(acc.feesPre);
      } catch {
        // Keep unaccrued holder equity if fee accrual throws (e.g. overflow)
      }
      const sharePriceNum = (ePre > 0n ? ePre : 0n) + va;
      const sharePriceDen = supply + vs;
      return { accruedOwedFees, ePre, sharePriceNum, sharePriceDen };
    };

    // DirectCustody: netEquity === liveIdle, zero external dependency
    if (cfgDto.accountingProfile.kind === "DirectCustody") {
      const { accruedOwedFees, ePre, sharePriceNum, sharePriceDen } =
        computeAccruedTotals(liveIdle);
      return {
        nav: {
          vaultId: vault.vault_id,
          basis,
          asOfSlot: basis.slot,
          strategyNonce: "0",
          provenance: "direct",
          staleness: {
            ageMs: 0,
            maxValuationAgeMs: null,
            isStale: false,
          },
          totals: {
            idleAssets: liveIdle.toString(),
            deployedValue: "0",
            liabilities: "0",
            grossAssets: liveIdle.toString(),
            netEquity: liveIdle.toString(),
            owedFees: accruedOwedFees.toString(),
            economicSupply: supply.toString(),
            sharePrice: {
              num: sharePriceNum.toString(),
              den: sharePriceDen.toString(),
            },
          },
          positions: [],
        },
        e0: liveIdle,
        ePre,
        accruedOwedFees,
        envelopeCbor: null,
      };
    }

    // ManagedVault: isolate Mode 3 `epoch_attested` snapshots from sync reads
    const liveNonce = basis.strategyNonce;
    const epochDto: EpochStateDto | null = stateRow.epoch_json
      ? (JSON.parse(stateRow.epoch_json) as EpochStateDto)
      : null;

    let snap: NavSnapshotRow | null = null;
    if (
      epochDto !== null &&
      epochDto.phase !== "EpochOpen" &&
      epochDto.epochId !== undefined &&
      epochDto.sealedSequence !== undefined &&
      epochDto.sealedSequence !== null
    ) {
      const expectedEpochKey = `${epochDto.epochId}:${epochDto.sealedSequence}:${liveNonce}`;
      snap =
        (await this.ingestor.db.queryOne<NavSnapshotRow>(
          `SELECT * FROM nav_snapshots
           WHERE vault_id = ? AND strategy_nonce = ?
             AND provenance = 'epoch_attested' AND basis_key = ?
           ORDER BY as_of_slot DESC, id DESC LIMIT 1`,
          [vault.vault_id, liveNonce, expectedEpochKey],
        )) ?? null;
    }

    if (snap === null) {
      if (basis.stateRef !== null) {
        snap =
          (await this.ingestor.db.queryOne<NavSnapshotRow>(
            `SELECT * FROM nav_snapshots
             WHERE vault_id = ? AND strategy_nonce = ?
               AND provenance IN ('pull_oracle', 'onchain_valuation')
               AND (basis_kind != 'onchain_snapshot' OR LOWER(basis_key) = LOWER(?))
             ORDER BY as_of_slot DESC, id DESC LIMIT 1`,
            [vault.vault_id, liveNonce, basis.stateRef],
          )) ?? null;
      }
      if (snap === null) {
        snap =
          (await this.ingestor.db.queryOne<NavSnapshotRow>(
            `SELECT * FROM nav_snapshots
             WHERE vault_id = ? AND strategy_nonce = ?
               AND provenance IN ('pull_oracle', 'onchain_valuation')
             ORDER BY as_of_slot DESC, id DESC LIMIT 1`,
            [vault.vault_id, liveNonce],
          )) ?? null;
      }
    }

    const maxAgeMs =
      cfgDto.accountingProfile.maxValuationAgeMs !== undefined
        ? Number(cfgDto.accountingProfile.maxValuationAgeMs)
        : 300_000;

    const posRows = await this.ingestor.db.queryAll<PositionSlotRow>(
      "SELECT * FROM position_slots WHERE vault_id = ? AND status = 'open' ORDER BY slot_id ASC",
      [vault.vault_id],
    );
    const stateSlotOrder = resolveStatePositionSlotOrder(stateRow);
    const slotIndexTargets =
      stateSlotOrder !== null && stateSlotOrder.length > 0
        ? stateSlotOrder
        : posRows.map((r) => r.slot_id.toLowerCase());

    let provenance: NavProvenance;
    let asOfSlot: number;
    let deployedValue: bigint;
    let liabilities: bigint;
    let grossAssets: bigint;
    let netEquity: bigint;
    let ageMs: number;
    let isStale: boolean;
    let envelopeCbor: string | null = null;
    const markedBySlot = new Map<string, string>();

    if (snap !== null) {
      provenance = snap.provenance;
      asOfSlot = snap.as_of_slot;
      envelopeCbor = snap.envelope_cbor;

      if (snap.positions_json) {
        const parsedPos = JSON.parse(snap.positions_json) as {
          slotId?: unknown;
          slotIndex?: unknown;
          markedValue?: unknown;
          assetValue?: unknown;
          debtValue?: unknown;
        }[];
        for (const p of parsedPos) {
          let resolvedMarked: string | null = null;
          if (typeof p.markedValue === "string") {
            resolvedMarked = p.markedValue;
          } else if (typeof p.assetValue === "string" && typeof p.debtValue === "string") {
            try {
              resolvedMarked = (BigInt(p.assetValue) - BigInt(p.debtValue)).toString();
            } catch {
              resolvedMarked = null;
            }
          }
          if (resolvedMarked === null) continue;

          if (typeof p.slotId === "string" && p.slotId.length > 0) {
            markedBySlot.set(p.slotId.toLowerCase(), resolvedMarked);
          } else if (
            typeof p.slotIndex === "number" &&
            Number.isSafeInteger(p.slotIndex) &&
            p.slotIndex >= 0 &&
            p.slotIndex < slotIndexTargets.length
          ) {
            markedBySlot.set(slotIndexTargets[p.slotIndex]!, resolvedMarked);
          }
        }
      }

      if (snap.basis_kind === "onchain_snapshot") {
        // Mode 1 onchain_valuation: subtract snapshot-time idle to preserve post-snapshot liveIdle deltas
        const snapIdle = BigInt(snap.idle_assets);
        const rawDeployed = BigInt(snap.gross_assets) - snapIdle;
        deployedValue = rawDeployed;
        liabilities = BigInt(snap.total_liabilities);
        grossAssets = liveIdle + deployedValue;
        netEquity = liveIdle + deployedValue - liabilities;
      } else {
        // Normative Mode 2 / Mode 3 Dynamic Composition Rule (§6.3.2):
        // nav_snapshots stores raw external-only PortfolioNAV claim values!
        const claimGross = BigInt(snap.gross_assets);
        const claimLiab = BigInt(snap.total_liabilities);
        const claimNet = BigInt(snap.net_equity);
        deployedValue = claimGross;
        liabilities = claimLiab;
        grossAssets = liveIdle + claimGross;
        netEquity = liveIdle + claimNet;
      }

      const refTimeMs =
        snap.valid_from !== null ? snap.valid_from : this.slotToDefaultPosixMs(snap.as_of_slot);
      ageMs = Math.max(0, asOfPosixMs - refTimeMs);

      const stateRefMismatch =
        snap.basis_kind === "onchain_snapshot" &&
        (basis.stateRef === null || snap.basis_key.toLowerCase() !== basis.stateRef.toLowerCase());

      const isInvalidated =
        snap.invalidated_slot !== null && snap.invalidated_slot !== undefined;

      isStale =
        isInvalidated ||
        (snap.valid_from !== null && asOfPosixMs < snap.valid_from) ||
        (snap.valid_to !== null && asOfPosixMs > snap.valid_to) ||
        (snap.valid_from !== null &&
          snap.valid_to !== null &&
          snap.valid_to - snap.valid_from > maxAgeMs) ||
        ageMs > maxAgeMs ||
        stateRefMismatch;

      if (isStale) {
        envelopeCbor = null;
      }
    } else {
      // Unattested fallback to on-chain StateDatum.managed values: ALWAYS stale & null envelope
      const managed = stateRow.managed_json
        ? (JSON.parse(stateRow.managed_json) as ManagedStateDto)
        : null;
      provenance = "onchain_valuation";
      asOfSlot = stateRow.slot;
      deployedValue = managed ? BigInt(managed.deployedValue) : 0n;
      liabilities = managed ? BigInt(managed.liabilities) : 0n;
      grossAssets = liveIdle + deployedValue;
      netEquity = liveIdle + deployedValue - liabilities;
      const stateTimeMs = this.slotToDefaultPosixMs(stateRow.slot);
      ageMs = Math.max(0, asOfPosixMs - stateTimeMs);
      isStale = true;
      envelopeCbor = null;
    }

    const positions: NavPositionDto[] = posRows.map((p) => ({
      slotId: p.slot_id,
      adapterHash: p.adapter_hash,
      deployedPrincipal: p.deployed_principal,
      markedValue: markedBySlot.get(p.slot_id.toLowerCase()) ?? p.deployed_principal,
      deadlinePosixMs: p.deadline_posix_ms,
    }));

    const { accruedOwedFees, ePre, sharePriceNum, sharePriceDen } =
      computeAccruedTotals(netEquity);

    return {
      nav: {
        vaultId: vault.vault_id,
        basis,
        asOfSlot,
        strategyNonce: liveNonce,
        provenance,
        staleness: {
          ageMs,
          maxValuationAgeMs: maxAgeMs,
          isStale,
          ...(snap !== null && snap.invalidated_slot !== null && snap.invalidated_slot !== undefined
            ? { invalidatedAtSlot: snap.invalidated_slot }
            : {}),
        },
        totals: {
          idleAssets: liveIdle.toString(),
          deployedValue: deployedValue.toString(),
          liabilities: liabilities.toString(),
          grossAssets: grossAssets.toString(),
          netEquity: netEquity.toString(),
          owedFees: accruedOwedFees.toString(),
          economicSupply: supply.toString(),
          sharePrice: {
            num: sharePriceNum.toString(),
            den: sharePriceDen.toString(),
          },
        },
        positions,
      },
      e0: netEquity,
      ePre,
      accruedOwedFees,
      envelopeCbor,
    };
  }

  private mapRequestRowToDto(row: RequestRow, escrow: Cip113CustodyUtxoRow | null): RequestDto {
    const controller = JSON.parse(row.controller_json) as RoleAuth;
    const utxoValue = JSON.parse(row.utxo_value_json) as Record<string, string>;
    const bodyValid = row.body_valid === 1;
    const body =
      bodyValid &&
      row.config_version !== null &&
      row.kind !== null &&
      row.offered !== null &&
      row.minimum_output !== null &&
      row.receiver !== null &&
      row.delivery_mode !== null &&
      row.carry_lovelace !== null &&
      row.settler_fee !== null &&
      row.allow_partial_fill !== null
        ? {
            configVersion: row.config_version,
            kind: row.kind,
            offered: row.offered,
            minimumOutput: row.minimum_output,
            receiver: row.receiver,
            deliveryMode: row.delivery_mode,
            carryLovelace: row.carry_lovelace,
            settlerFee: row.settler_fee,
            allowPartialFill: row.allow_partial_fill === 1,
            epochId: row.epoch_id,
          }
        : null;

    return {
      requestRef: row.request_ref,
      vaultId: row.vault_id,
      status: row.status,
      recovery: {
        vaultId: row.vault_id,
        controller,
        refundAddress: row.refund_address,
        deadlinePosixMs: row.deadline_posix_ms,
      },
      configVersion: row.config_version,
      parentRequestRef: row.parent_request_ref,
      utxoValue,
      bodyValid,
      valueValid: row.value_valid === 1,
      body,
      cip113EscrowUtxo: escrow ? mapCustodyRowToDto(escrow) : null,
      createdSlot: row.created_slot,
      resolvedSlot: row.resolved_slot,
      resolvedTxId: row.resolved_tx_id,
      rawDatumCbor: row.raw_datum_cbor,
    };
  }

  private mapClaimRowToDto(row: ClaimRow, escrow: Cip113CustodyUtxoRow | null): ClaimDto {
    const utxoValue = parseJsonStringRecord(row.utxo_value_json);
    return {
      claimRef: row.claim_ref,
      vaultId: row.vault_id,
      requestRef: row.request_ref,
      stateRef: row.state_ref,
      status: row.status,
      assetPolicy: row.asset_policy,
      assetName: row.asset_name,
      economicQuantity: row.economic_quantity,
      receiver: row.receiver,
      carriedLovelace: row.carried_lovelace,
      cip113EscrowUtxo: escrow ? mapCustodyRowToDto(escrow) : null,
      createdSlot: row.created_slot,
      deliveredSlot: row.delivered_slot,
      deliveredTxId: row.delivered_tx_id,
      ...(utxoValue !== undefined ? { utxoValue } : {}),
      ...(row.raw_datum_cbor ? { rawDatumCbor: row.raw_datum_cbor } : {}),
    };
  }

  private async loadEscrowsByPairedRefs(
    vaultId: Hash28,
    role: "request_escrow" | "claim_escrow",
    refs: readonly string[],
  ): Promise<Map<string, Cip113CustodyUtxoRow>> {
    const map = new Map<string, Cip113CustodyUtxoRow>();
    if (refs.length === 0) return map;
    const uniqueRefs = [...new Set(refs)];
    for (let i = 0; i < uniqueRefs.length; i += ESCROW_QUERY_CHUNK_SIZE) {
      const chunk = uniqueRefs.slice(i, i + ESCROW_QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = await this.ingestor.db.queryAll<Cip113CustodyUtxoRow>(
        `SELECT * FROM cip113_custody_utxos
         WHERE vault_id = ? AND role = ? AND paired_ref IN (${placeholders})
         ORDER BY CASE WHEN status = 'unspent' THEN 0 ELSE 1 END ASC, utxo_ref ASC`,
        [vaultId, role, ...chunk],
      );
      for (const r of rows) {
        if (r.paired_ref !== null && !map.has(r.paired_ref)) {
          map.set(r.paired_ref, r);
        }
      }
    }
    return map;
  }

  // --------------------------------------------------------------------------
  // Endpoint 1: GET /v1/health/live
  // --------------------------------------------------------------------------

  async healthLive(): Promise<HttpEngineResult<HealthLiveResponse>> {
    return { status: 200, body: { status: "ok" } };
  }

  // --------------------------------------------------------------------------
  // Endpoint 2: GET /v1/health/ready
  // --------------------------------------------------------------------------

  async healthReady(): Promise<HttpEngineResult<HealthReadyResponse>> {
    const upstreamConnected = this.resolveUpstreamConnected();
    const lastAppliedMs = this.ingestor.getLastBlockAppliedAtMs();
    const tipAgeMs =
      lastAppliedMs !== null ? Math.max(0, this.nowMs() - lastAppliedMs) : undefined;
    const maxReadyTipAgeMs = this.maxReadyTipAgeMs ?? this.ingestor.maxReadyTipAgeMs;

    let dbHealthy = false;
    try {
      dbHealthy = await this.ingestor.db.isHealthy();
    } catch {
      dbHealthy = false;
    }
    if (!dbHealthy) {
      return {
        status: 503,
        body: {
          status: "not_ready",
          dbHealthy: false,
          lagSlots: 0,
          maxReadyLagSlots: this.ingestor.maxReadyLagSlots,
          ...(upstreamConnected !== undefined ? { upstreamConnected } : {}),
          ...(tipAgeMs !== undefined ? { tipAgeMs } : {}),
        },
      };
    }

    try {
      const chainTip = await this.ingestor.getChainTip();
      const indexed = await this.getIndexedTipCursor();
      let effectiveTipAgeMs = tipAgeMs;
      if (
        effectiveTipAgeMs === undefined &&
        indexed.slot > 0 &&
        BigInt(indexed.slot) >= this.ingestor.slotConfig.zeroSlot
      ) {
        const indexedPosixMs = Number(
          slotToPosixMs(BigInt(indexed.slot), this.ingestor.slotConfig),
        );
        if (Number.isFinite(indexedPosixMs)) {
          effectiveTipAgeMs = Math.max(0, this.nowMs() - indexedPosixMs);
        }
      }
      const lagSlots = Math.max(0, chainTip.slot - indexed.slot);
      const upstreamOk = upstreamConnected === undefined || upstreamConnected === true;
      const tipAgeOk =
        maxReadyTipAgeMs === undefined ||
        effectiveTipAgeMs === undefined ||
        effectiveTipAgeMs <= maxReadyTipAgeMs;
      const ready = lagSlots <= this.ingestor.maxReadyLagSlots && upstreamOk && tipAgeOk;

      return {
        status: ready ? 200 : 503,
        body: {
          status: ready ? "ok" : "not_ready",
          dbHealthy: true,
          lagSlots,
          maxReadyLagSlots: this.ingestor.maxReadyLagSlots,
          ...(upstreamConnected !== undefined ? { upstreamConnected } : {}),
          ...(effectiveTipAgeMs !== undefined ? { tipAgeMs: effectiveTipAgeMs } : {}),
        },
      };
    } catch {
      return {
        status: 503,
        body: {
          status: "not_ready",
          dbHealthy: false,
          lagSlots: 0,
          maxReadyLagSlots: this.ingestor.maxReadyLagSlots,
          ...(upstreamConnected !== undefined ? { upstreamConnected } : {}),
          ...(tipAgeMs !== undefined ? { tipAgeMs } : {}),
        },
      };
    }
  }

  // --------------------------------------------------------------------------
  // Endpoint 3: GET /v1/status
  // --------------------------------------------------------------------------

  async getStatus(): Promise<HttpEngineResult<IndexerStatusDto>> {
    await this.ingestor.ensureInitialized();
    return this.ingestor.db.readSnapshot(async () => {
      const chainTip = await this.ingestor.getChainTip();
      const indexed = await this.getIndexedTipCursor();
      const lagSlots = Math.max(0, chainTip.slot - indexed.slot);
      const finalizedCheckpointSlot = await this.ingestor.db.getFinalizedCheckpointSlot();
      const activeCountRow = await this.ingestor.db.queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM vaults WHERE status = 'active'",
      );

      return {
        status: 200,
        body: {
          wireVersion: "CVS-WIRE-3",
          serverVersion: this.serverVersion,
          networkMagic: this.ingestor.networkMagic,
          chainTip: {
            slot: chainTip.slot,
            blockHash: chainTip.blockHash,
            height: chainTip.height,
          },
          indexedTip: {
            slot: indexed.slot,
            blockHash: indexed.blockHash,
            height: indexed.height,
            lagSlots,
          },
          finalizedCheckpointSlot,
          rollbackWindowDepth: this.ingestor.rollbackWindowDepth,
          trackedFactories: this.ingestor.getTrackedFactories(),
          activeVaults: activeCountRow?.cnt ?? 0,
        },
      };
    });
  }

  // --------------------------------------------------------------------------
  // Endpoint 4: GET /v1/vaults
  // --------------------------------------------------------------------------

  async listVaults(
    params: ListVaultsParams = {},
  ): Promise<HttpEngineResult<PaginatedResponse<VaultSummaryDto>>> {
    const limit = parseLimit(params.limit);
    const cursorKey = params.cursor !== undefined ? decodeCursor(params.cursor) : null;

    const whereParts: string[] = [];
    const sqlParams: SqlValue[] = [];

    if (params.factory !== undefined) {
      if (params.factory === "none") {
        whereParts.push("v.factory_policy IS NULL");
      } else {
        if (!HEX28_RE.test(params.factory)) {
          throw new ReadEngineHttpError(400, "INVALID_FACTORY", `Invalid factory filter: ${params.factory}`);
        }
        whereParts.push("v.factory_policy = ?");
        sqlParams.push(params.factory.toLowerCase());
      }
    }

    if (params.underlying !== undefined) {
      if (params.underlying === "ada") {
        whereParts.push("v.underlying_policy IS NULL");
      } else {
        const dot = params.underlying.indexOf(".");
        if (dot !== 56) {
          throw new ReadEngineHttpError(400, "INVALID_UNDERLYING", `Invalid underlying filter: ${params.underlying}`);
        }
        const pol = params.underlying.slice(0, 56);
        const name = params.underlying.slice(57);
        if (!HEX28_RE.test(pol) || !ASSET_NAME_HEX_RE.test(name)) {
          throw new ReadEngineHttpError(400, "INVALID_UNDERLYING", `Invalid underlying filter: ${params.underlying}`);
        }
        whereParts.push("v.underlying_policy = ? AND v.underlying_name = ?");
        sqlParams.push(pol.toLowerCase(), name.toLowerCase());
      }
    }

    if (params.profile !== undefined) {
      switch (params.profile) {
        case "direct_custody":
          whereParts.push("v.accounting_profile_kind = 'direct_custody'");
          break;
        case "managed_vault":
          whereParts.push("v.accounting_profile_kind = 'managed_vault'");
          break;
        case "cip68_default":
          whereParts.push("v.share_profile_kind = 'cip68_default'");
          break;
        case "cip113_programmable":
          whereParts.push("v.share_profile_kind = 'cip113_programmable'");
          break;
        default:
          throw new ReadEngineHttpError(400, "INVALID_PROFILE", `Invalid profile filter: ${String(params.profile)}`);
      }
    }

    if (params.status !== undefined) {
      if (params.status !== "active" && params.status !== "closed") {
        throw new ReadEngineHttpError(400, "INVALID_STATUS", `Invalid status filter: ${String(params.status)}`);
      }
      whereParts.push("v.status = ?");
      sqlParams.push(params.status);
    }

    if (params.modes !== undefined) {
      const mask = parseModesBitmask(params.modes);
      whereParts.push("(v.execution_modes & ?) = ?");
      sqlParams.push(mask, mask);
    }

    if (cursorKey !== null) {
      whereParts.push("v.vault_id > ?");
      sqlParams.push(cursorKey);
    }

    const healthFilter = params.health?.toLowerCase();
    if (
      healthFilter !== undefined &&
      healthFilter !== "healthy" &&
      healthFilter !== "impaired" &&
      healthFilter !== "insolvent" &&
      healthFilter !== "closing"
    ) {
      throw new ReadEngineHttpError(400, "INVALID_HEALTH", `Invalid health filter: ${String(params.health)}`);
    }

    return this.ingestor.db.readSnapshot(async () => {
      const tip = await this.getIndexedTipCursor();
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const limitClause = healthFilter === undefined ? " LIMIT ?" : "";
      const queryParams =
        healthFilter === undefined ? [...sqlParams, limit + 1] : sqlParams;
      type JoinedVaultRow = VaultRow & {
        readonly cur_config_version: number | null;
        readonly cur_health_kind: VaultStateRow["health_kind"] | null;
        readonly cur_close_after: number | null;
        readonly cur_health_insolvent: number | null;
      };
      const rows = await this.ingestor.db.queryAll<JoinedVaultRow>(
        `SELECT v.*,
                c.config_version AS cur_config_version,
                s.health_kind AS cur_health_kind,
                s.close_after AS cur_close_after,
                s.health_insolvent AS cur_health_insolvent
         FROM vaults v
         LEFT JOIN vault_configs c ON c.vault_id = v.vault_id AND c.is_current = 1
         LEFT JOIN vault_states s ON s.vault_id = v.vault_id AND s.is_current = 1
         ${whereSql}
         ORDER BY v.vault_id ASC${limitClause}`,
        queryParams,
      );

      const matched: VaultSummaryDto[] = [];
      for (const v of rows) {
        let healthDto: HealthStateDto;
        if (v.cur_health_kind !== null) {
          healthDto = mapHealthRowToDto({
            health_kind: v.cur_health_kind,
            close_after: v.cur_close_after,
            health_insolvent: v.cur_health_insolvent,
          } as VaultStateRow);
        } else {
          const fallbackState = await this.ingestor.db.queryOne<
            Pick<VaultStateRow, "health_kind" | "close_after" | "health_insolvent">
          >(
            `SELECT health_kind, close_after, health_insolvent FROM vault_states WHERE vault_id = ? ORDER BY ${this.ingestor.db.numericDescExpr("sequence")} LIMIT 1`,
            [v.vault_id],
          );
          healthDto = fallbackState
            ? mapHealthRowToDto(fallbackState as VaultStateRow)
            : { kind: "Healthy" };
        }

        if (healthFilter !== undefined && healthDto.kind.toLowerCase() !== healthFilter) {
          continue;
        }

        let configVersion = v.cur_config_version;
        if (configVersion === null) {
          const fallbackCfg = await this.ingestor.db.queryOne<{ config_version: number }>(
            "SELECT config_version FROM vault_configs WHERE vault_id = ? ORDER BY config_version DESC LIMIT 1",
            [v.vault_id],
          );
          configVersion = fallbackCfg?.config_version ?? 0;
        }

        matched.push({
          vaultId: v.vault_id,
          factoryPolicy: v.factory_policy,
          status: v.status,
          configVersion,
          sharePolicy: v.share_asset_policy,
          shareAssetName: v.share_asset_name,
          shareProfile: v.share_profile_kind,
          accountingProfile: v.accounting_profile_kind,
          underlyingPolicy: v.underlying_policy,
          underlyingName: v.underlying_name,
          executionModes: v.execution_modes,
          health: healthDto,
          closedSlot: v.closed_slot,
        });
        if (matched.length > limit) {
          break;
        }
      }

      const hasMore = matched.length > limit;
      const pageItems = hasMore ? matched.slice(0, limit) : matched;
      const nextCursor =
        hasMore && pageItems.length > 0
          ? encodeCursor(pageItems[pageItems.length - 1]!.vaultId)
          : null;

      return {
        status: 200,
        body: {
          items: pageItems,
          nextCursor,
          tip: { slot: tip.slot, blockHash: tip.blockHash },
        },
      };
    });
  }

  // --------------------------------------------------------------------------
  // Endpoint 5: GET /v1/vaults/{vaultId}
  // --------------------------------------------------------------------------

  async getVault(
    vaultIdRaw: string,
  ): Promise<
    HttpEngineResult<
      VaultDetailResponse | { error: string; message: string; details: { vaultId: string } }
    >
  > {
    const vaultId = parseVaultIdOrThrow(vaultIdRaw);
    return this.ingestor.db.readSnapshot(async () => {
      const bundle = await this.loadVaultBundle(vaultId);
      if (!bundle) {
        return {
          status: 404,
          body: {
            error: "VAULT_NOT_FOUND",
            message: `Unknown vault ${vaultId}`,
            details: { vaultId },
          },
        };
      }
      const asOfMs = this.resolveDefaultAsOfPosixMs(bundle.tip.slot, bundle.stateRow);
      const { nav } = await this.buildNavReport(
        bundle.vault,
        bundle.configRow,
        bundle.stateRow,
        bundle.basis,
        asOfMs,
      );
      return {
        status: 200,
        body: {
          basis: bundle.basis,
          vault: mapVaultMetaToDto(bundle.vault),
          config: mapConfigRowToDto(bundle.configRow),
          state: mapStateRowToDto(bundle.stateRow, bundle.vault.status),
          metadata: mapMetadataRowToDto(bundle.metadataRow),
          nav,
        },
      };
    });
  }

  // --------------------------------------------------------------------------
  // Endpoint 6: POST /v1/vaults/{vaultId}/read (§6.3.1)
  // --------------------------------------------------------------------------

  async readVault(
    vaultIdRaw: string,
    req: VaultReadRequest = {},
  ): Promise<
    HttpEngineResult<
      | VaultReadResponse
      | BasisMismatchErrorBody
      | { error: string; message: string; details?: { vaultId?: string } }
    >
  > {
    const vaultId = parseVaultIdOrThrow(vaultIdRaw);

    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      throw new ReadEngineHttpError(400, "INVALID_REQUEST", "Request body must be a JSON object");
    }

    if (req.asOfPosixMs !== undefined) {
      if (
        typeof req.asOfPosixMs !== "number" ||
        !Number.isSafeInteger(req.asOfPosixMs) ||
        !validPosixMs(BigInt(req.asOfPosixMs))
      ) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_AS_OF_POSIX_MS",
          `Invalid asOfPosixMs: ${String(req.asOfPosixMs)}`,
        );
      }
    }

    if (req.include !== undefined) {
      if (!Array.isArray(req.include)) {
        throw new ReadEngineHttpError(400, "INVALID_INCLUDE", "include must be an array of section names");
      }
      for (const item of req.include) {
        if (typeof item !== "string" || !ALLOWED_READ_INCLUDES.has(item)) {
          throw new ReadEngineHttpError(
            400,
            "INVALID_INCLUDE",
            `Invalid include section: ${String(item)}`,
          );
        }
      }
    }

    if (req.owner !== undefined) {
      if (typeof req.owner !== "string" || req.owner.trim().length === 0) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_OWNER_ADDRESS",
          "owner must be a non-empty credential or Cardano address string",
        );
      }
    }

    let parsedReceiver: ReturnType<typeof parseCardanoAddress> | null = null;
    if (req.receiver !== undefined) {
      if (typeof req.receiver !== "string" || req.receiver.trim().length === 0) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_RECEIVER",
          "receiver must be a non-empty Cardano address string",
        );
      }
      try {
        parsedReceiver = parseCardanoAddress(req.receiver);
      } catch (err) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_RECEIVER",
          err instanceof Error ? err.message : `Invalid receiver address: ${req.receiver}`,
        );
      }
    }

    if (req.quotes !== undefined) {
      if (!Array.isArray(req.quotes)) {
        throw new ReadEngineHttpError(400, "INVALID_QUOTES", "quotes must be an array");
      }
      if (req.quotes.length > MAX_QUOTES_PER_READ) {
        throw new ReadEngineHttpError(
          400,
          "TOO_MANY_QUOTES",
          `quotes array exceeds maximum of ${MAX_QUOTES_PER_READ} items`,
        );
      }
      for (const qReq of req.quotes) {
        if (typeof qReq !== "object" || qReq === null || Array.isArray(qReq)) {
          throw new ReadEngineHttpError(400, "INVALID_QUOTES", "Each quote item must be an object");
        }
      }
    }

    const validatedExpectedBasis =
      req.expectedBasis !== undefined ? validateExpectedBasisOrThrow(req.expectedBasis) : undefined;

    return this.ingestor.db.readSnapshot(async () => {
      const bundle = await this.loadVaultBundle(vaultId);
      if (!bundle) {
        return {
          status: 404,
          body: {
            error: "VAULT_NOT_FOUND",
            message: `Unknown vault ${vaultId}`,
            details: { vaultId },
          },
        };
      }

      // 1. Optimistic concurrency check on supplied expectedBasis fields
      if (validatedExpectedBasis !== undefined) {
        if (!compareExpectedBasis(validatedExpectedBasis, bundle.basis)) {
          const mismatch: BasisMismatchErrorBody = {
            error: "BASIS_MISMATCH",
            expectedBasis: validatedExpectedBasis,
            currentBasis: bundle.basis,
          };
          return { status: 409, body: mismatch };
        }
      }

      const includeSet = new Set(
        req.include !== undefined
          ? req.include
          : req.quotes !== undefined
            ? []
            : ["snapshot", "nav"],
      );

      // Decode authoritative core ConfigDatum & StateDatum from stored CBOR
      const configDatum = decodeConfigDatum(decodePlutusData(hexToBytes(bundle.configRow.config_cbor)));
      const stateDatum = decodeStateDatum(decodePlutusData(hexToBytes(bundle.stateRow.state_cbor)));
      const terms: VaultTerms = configDatum.terms;

      // Validate explicit asOfPosixMs >= lastFeeTimestamp, or clamp default tip time
      let asOfPosixMs: number;
      if (req.asOfPosixMs !== undefined) {
        if (
          stateDatum.fees !== null &&
          BigInt(req.asOfPosixMs) < stateDatum.fees.lastFeeTimestamp
        ) {
          throw new ReadEngineHttpError(
            400,
            "INVALID_AS_OF_POSIX_MS",
            `asOfPosixMs (${req.asOfPosixMs}) must be >= lastFeeTimestamp (${stateDatum.fees.lastFeeTimestamp.toString()})`,
          );
        }
        asOfPosixMs = req.asOfPosixMs;
      } else {
        asOfPosixMs = this.resolveDefaultAsOfPosixMs(bundle.tip.slot, bundle.stateRow);
      }
      const asOfBigInt = BigInt(asOfPosixMs);

      // 2. Owner resolution (validate upfront even if only maxLimits uses owner!)
      let resolvedHolderCred: string | null = null;
      let resolvedOwnerBech32: string | null = null;
      if (req.owner !== undefined) {
        const res = this.resolveOwnerCredential(req.owner, terms);
        resolvedHolderCred = res.holderCredential;
        resolvedOwnerBech32 = res.bech32;
      } else if (includeSet.has("ownership")) {
        throw new ReadEngineHttpError(
          400,
          "MISSING_OWNER",
          'include=["ownership"] requires "owner" credential or address',
        );
      }

      // Resolve optional receiver credential for ownership request/claim matching
      let resolvedReceiverBech32: string | null = null;
      let resolvedReceiverCred: string | null = null;
      if (parsedReceiver !== null) {
        resolvedReceiverBech32 = parsedReceiver.bech32;
        const sharePlBase =
          terms.shareProfile.kind === "Cip113Programmable"
            ? terms.shareProfile.protocol.programmableLogicBase
            : null;
        const underlyingPlBase =
          terms.underlyingCip113 !== null
            ? terms.underlyingCip113.programmableLogicBase
            : null;
        const isVaultPlb =
          parsedReceiver.address.paymentCredential.type === "Script" &&
          ((sharePlBase !== null && hexEq(parsedReceiver.address.paymentCredential.hash, sharePlBase)) ||
            (underlyingPlBase !== null &&
              hexEq(parsedReceiver.address.paymentCredential.hash, underlyingPlBase)));
        if (isVaultPlb) {
          if (
            parsedReceiver.address.stakeCredential === null ||
            parsedReceiver.address.stakeCredential.type !== "Inline"
          ) {
            throw new ReadEngineHttpError(
              400,
              "INVALID_CIP113_RECEIVER_ADDRESS",
              "CIP-113 receiver address targeting a vault programmable_logic_base must include an Inline stake credential.",
            );
          }
          resolvedReceiverCred = formatCredential(parsedReceiver.address.stakeCredential.credential);
        } else {
          resolvedReceiverCred = formatCredential(parsedReceiver.address.paymentCredential);
        }
      }

      // 3. Live NAV & dynamic Mode 1/2/3 composition + consistent accrued fees
      const { nav, e0, ePre, envelopeCbor } = await this.buildNavReport(
        bundle.vault,
        bundle.configRow,
        bundle.stateRow,
        bundle.basis,
        asOfPosixMs,
      );

      const supply = stateDatum.economicSupply;
      const va = terms.virtualAssets;
      const vs = terms.virtualShares;
      const health = mapHealthRowToCore(bundle.stateRow);
      const effectiveExitBps =
        health.kind === "Closing" && !health.insolvent ? 0n : terms.fees.exitBps;

      // 4. Build requested sections
      let snapshot: VaultSnapshotDto | undefined;
      if (includeSet.has("snapshot")) {
        snapshot = {
          basis: bundle.basis,
          vault: mapVaultMetaToDto(bundle.vault),
          config: mapConfigRowToDto(bundle.configRow),
          state: mapStateRowToDto(bundle.stateRow, bundle.vault.status),
          metadata: mapMetadataRowToDto(bundle.metadataRow),
        };
      }

      // Look up owner balance once if owner was provided
      let ownerBalance: bigint | null = null;
      if (resolvedHolderCred !== null) {
        const hRow = await this.ingestor.db.queryOne<Pick<ShareHolderRow, "balance">>(
          "SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?",
          [vaultId, resolvedHolderCred],
        );
        ownerBalance = hRow ? BigInt(hRow.balance) : 0n;
      }

      let maxLimits: VaultMaxLimitsDto | undefined;
      if (includeSet.has("maxLimits")) {
        const syncNavValid =
          terms.accountingProfile.kind === "DirectCustody" ||
          (!nav.staleness.isStale &&
            (nav.provenance === "onchain_valuation" || nav.provenance === "pull_oracle"));
        maxLimits = this.computeMaxLimits(
          bundle.vault.status,
          terms,
          stateDatum,
          e0,
          asOfBigInt,
          ownerBalance ?? supply,
          syncNavValid,
        );
      }

      let ownership: VaultOwnershipDto | undefined;
      if (includeSet.has("ownership") && resolvedHolderCred !== null) {
        const bal = ownerBalance ?? 0n;
        const implied =
          ePre >= 0n ? convertToAssetsDown(bal, ePre, supply, va, vs) : 0n;

        // Open requests belonging to this holder (or matching optional req.receiver)
        const openReqRows = await this.ingestor.db.queryAll<RequestRow>(
          "SELECT * FROM requests WHERE vault_id = ? AND status = 'open' ORDER BY request_ref ASC",
          [vaultId],
        );
        const matchedReqs = openReqRows.filter(
          (r) =>
            this.requestMatchesHolder(r, resolvedHolderCred!, resolvedOwnerBech32, terms) ||
            (resolvedReceiverCred !== null &&
              r.receiver !== null &&
              this.addressMatchesHolder(
                r.receiver,
                resolvedReceiverCred,
                resolvedReceiverBech32,
                terms,
              )),
        );
        const reqEscrows = await this.loadEscrowsByPairedRefs(
          vaultId,
          "request_escrow",
          matchedReqs.map((r) => r.request_ref),
        );

        const openClaimRows = await this.ingestor.db.queryAll<ClaimRow>(
          "SELECT * FROM claims WHERE vault_id = ? AND status = 'unclaimed' ORDER BY claim_ref ASC",
          [vaultId],
        );
        const matchedClaims = openClaimRows.filter(
          (c) =>
            this.addressMatchesHolder(c.receiver, resolvedHolderCred!, resolvedOwnerBech32, terms) ||
            (resolvedReceiverCred !== null &&
              this.addressMatchesHolder(
                c.receiver,
                resolvedReceiverCred,
                resolvedReceiverBech32,
                terms,
              )),
        );
        const claimEscrows = await this.loadEscrowsByPairedRefs(
          vaultId,
          "claim_escrow",
          matchedClaims.map((c) => c.claim_ref),
        );

        ownership = {
          holderCredential: resolvedHolderCred,
          balance: bal.toString(),
          impliedAssets: implied.toString(),
          requests: matchedReqs.map((r) =>
            this.mapRequestRowToDto(r, reqEscrows.get(r.request_ref) ?? null),
          ),
          claims: matchedClaims.map((c) =>
            this.mapClaimRowToDto(c, claimEscrows.get(c.claim_ref) ?? null),
          ),
        };
      }

      let context: VaultContextDto | null | undefined;
      if (includeSet.has("context")) {
        if (bundle.vault.status === "closed") {
          context = null;
        } else {
          const custodyRows = await this.ingestor.db.queryAll<Cip113CustodyUtxoRow>(
            `SELECT * FROM cip113_custody_utxos
             WHERE vault_id = ? AND role = 'vault_custody' AND status = 'unspent'
             ORDER BY utxo_ref ASC`,
            [vaultId],
          );

          let registryUtxo: UtxoRefDto | null = null;
          if (bundle.vault.factory_policy !== null) {
            const regRow = await this.ingestor.db.queryOne<FactoryRegistryRow>(
              "SELECT * FROM factory_registries WHERE factory_policy = ?",
              [bundle.vault.factory_policy],
            );
            if (regRow) {
              registryUtxo = {
                utxoRef: formatOutRef(regRow.utxo_tx_id, regRow.utxo_index),
                datumCbor: regRow.registry_cbor,
              };
            }
          }

          context = {
            configUtxo: buildConfigUtxoRefDto(
              bundle.vault,
              bundle.configRow,
            ),
            stateUtxo: buildStateUtxoRefDto(bundle.vault, bundle.stateRow),
            metadataUtxo: buildMetadataUtxoRefDto(
              bundle.vault,
              bundle.configRow,
              bundle.metadataRow,
            ),
            registryUtxo,
            cip113CustodyUtxos: custodyRows.map(mapCustodyRowToDto),
            referenceScripts: this.ingestor.getReferenceScriptsForVault(vaultId),
            valuationEnvelopeCbor: envelopeCbor,
          };
        }
      }

      let quotes: VaultReadQuoteItem[] | undefined;
      if (req.quotes !== undefined) {
        const previewBlocked =
          bundle.vault.status === "closed" ||
          health.kind === "Insolvent" ||
          (health.kind === "Closing" && health.insolvent);

        quotes = req.quotes.map((qReq) => {
          if (typeof qReq.amount !== "string" || qReq.amount.length > 39 || !UQTY_RE.test(qReq.amount)) {
            throw new ReadEngineHttpError(
              400,
              "INVALID_QUOTE_AMOUNT",
              `Invalid quote amount: ${String(qReq.amount)}`,
            );
          }
          const amt = BigInt(qReq.amount);
          if (!validUQty(amt)) {
            throw new ReadEngineHttpError(400, "INVALID_QUOTE_AMOUNT", "Quote amount out of UQty bounds");
          }
          const safeE = ePre >= 0n ? ePre : 0n;
          switch (qReq.op) {
            case "convertToShares":
              return {
                op: "convertToShares",
                amount: amt.toString(),
                shares: assertQuoteUQty(convertToSharesDown(amt, safeE, supply, va, vs), "shares"),
              };
            case "convertToAssets":
              return {
                op: "convertToAssets",
                amount: amt.toString(),
                assets: assertQuoteUQty(convertToAssetsDown(amt, safeE, supply, va, vs), "assets"),
              };
            case "previewDeposit": {
              if (previewBlocked) {
                throw new ReadEngineHttpError(
                  400,
                  "VAULT_NOT_QUOTABLE",
                  `Vault ${vaultId} is closed or insolvent and cannot produce sync previewDeposit quotes`,
                );
              }
              const q = quoteDeposit(safeE, supply, va, vs, terms.fees.entryBps, amt);
              const gross = assertQuoteUQty(q.gross, "gross");
              return {
                op: "previewDeposit",
                amount: amt.toString(),
                gross,
                fee: assertQuoteUQty(q.fee, "fee"),
                net: assertQuoteUQty(q.net, "net"),
                shares: assertQuoteUQty(q.shares, "shares"),
                assets: gross,
              };
            }
            case "previewMint": {
              if (previewBlocked) {
                throw new ReadEngineHttpError(
                  400,
                  "VAULT_NOT_QUOTABLE",
                  `Vault ${vaultId} is closed or insolvent and cannot produce sync previewMint quotes`,
                );
              }
              const q = quoteMint(safeE, supply, va, vs, terms.fees.entryBps, amt);
              const gross = assertQuoteUQty(q.gross, "gross");
              return {
                op: "previewMint",
                amount: amt.toString(),
                gross,
                fee: assertQuoteUQty(q.fee, "fee"),
                net: assertQuoteUQty(q.net, "net"),
                shares: assertQuoteUQty(q.shares, "shares"),
                assets: gross,
              };
            }
            case "previewWithdraw": {
              if (previewBlocked) {
                throw new ReadEngineHttpError(
                  400,
                  "VAULT_NOT_QUOTABLE",
                  `Vault ${vaultId} is closed or insolvent and cannot produce sync previewWithdraw quotes`,
                );
              }
              const q = quoteWithdraw(safeE, supply, va, vs, effectiveExitBps, amt);
              const net = assertQuoteUQty(q.net, "net");
              return {
                op: "previewWithdraw",
                amount: amt.toString(),
                gross: assertQuoteUQty(q.gross, "gross"),
                fee: assertQuoteUQty(q.fee, "fee"),
                net,
                shares: assertQuoteUQty(q.shares, "shares"),
                assets: net,
              };
            }
            case "previewRedeem": {
              if (previewBlocked) {
                throw new ReadEngineHttpError(
                  400,
                  "VAULT_NOT_QUOTABLE",
                  `Vault ${vaultId} is closed or insolvent and cannot produce sync previewRedeem quotes`,
                );
              }
              const q = quoteRedeem(safeE, supply, va, vs, effectiveExitBps, amt);
              const net = assertQuoteUQty(q.net, "net");
              return {
                op: "previewRedeem",
                amount: amt.toString(),
                gross: assertQuoteUQty(q.gross, "gross"),
                fee: assertQuoteUQty(q.fee, "fee"),
                net,
                shares: assertQuoteUQty(q.shares, "shares"),
                assets: net,
              };
            }
            default:
              throw new ReadEngineHttpError(400, "INVALID_QUOTE_OP", `Unknown quote op: ${String(qReq.op)}`);
          }
        });
      }

      const response: VaultReadResponse = {
        vaultId,
        basis: bundle.basis,
        asOfPosixMs,
        ...(snapshot !== undefined ? { snapshot } : {}),
        ...(includeSet.has("nav") ? { nav } : {}),
        ...(maxLimits !== undefined ? { maxLimits } : {}),
        ...(ownership !== undefined ? { ownership } : {}),
        ...(context !== undefined ? { context } : {}),
        ...(quotes !== undefined ? { quotes } : {}),
      };

      return { status: 200, body: response };
    });
  }

  private resolveOwnerCredential(
    owner: string,
    terms: VaultTerms,
  ): { readonly holderCredential: string; readonly bech32: string | null } {
    const trimmed = owner.trim();
    const directCred = parseCredentialString(trimmed);
    if (directCred !== null) {
      return { holderCredential: formatCredential(directCred), bech32: null };
    }

    let parsed: ReturnType<typeof parseCardanoAddress>;
    try {
      parsed = parseCardanoAddress(trimmed);
    } catch (err) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_OWNER_ADDRESS",
        err instanceof Error ? err.message : `Invalid owner address: ${owner}`,
      );
    }

    if (terms.shareProfile.kind === "Cip68Default") {
      return {
        holderCredential: formatCredential(parsed.address.paymentCredential),
        bech32: parsed.bech32,
      };
    }

    // Normative CIP-113 rule (§6.3.1 rule 4):
    // MUST target Script(protocol.programmable_logic_base) with Inline stake credential!
    const plBase = terms.shareProfile.protocol.programmableLogicBase;
    if (
      parsed.address.paymentCredential.type !== "Script" ||
      !hexEq(parsed.address.paymentCredential.hash, plBase) ||
      parsed.address.stakeCredential === null ||
      parsed.address.stakeCredential.type !== "Inline"
    ) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_CIP113_OWNER_ADDRESS",
        "CIP-113 owner address must use Script(programmable_logic_base) payment credential with an Inline stake credential; pass vk:<56-hex> or sc:<56-hex> directly for a raw user credential.",
      );
    }

    return {
      holderCredential: formatCredential(parsed.address.stakeCredential.credential),
      bech32: parsed.bech32,
    };
  }

  private computeMaxLimits(
    status: "active" | "closed",
    terms: VaultTerms,
    state: StateDatum,
    e0: bigint,
    asOfBigInt: bigint,
    ownerShares: bigint,
    syncNavValid: boolean,
  ): VaultMaxLimitsDto {
    if (status === "closed") {
      return {
        maxDeposit: "0",
        maxMint: "0",
        maxWithdraw: {
          effectiveSync: "0",
          byNav: "0",
          byIdleLiquidity: "0",
          asyncAvailable: false,
        },
        maxRedeem: {
          effectiveSync: "0",
          byNav: "0",
          byIdleLiquidity: "0",
          asyncAvailable: false,
        },
        maxWipeoutRedeem: "0",
      };
    }

    const maxDep = syncNavValid ? coreMaxDeposit(terms, state, e0, asOfBigInt) : 0n;
    const maxMnt = syncNavValid ? coreMaxMint(terms, state, e0, asOfBigInt) : 0n;

    const effWithdraw = syncNavValid ? coreMaxWithdraw(terms, state, e0, asOfBigInt, ownerShares) : 0n;
    const effRedeem = syncNavValid ? coreMaxRedeem(terms, state, e0, asOfBigInt, ownerShares) : 0n;
    const requiresLiveNavForWipeout =
      state.health.kind === "Closing" &&
      !state.health.insolvent &&
      terms.accountingProfile.kind === "ManagedVault" &&
      (state.managed === null ||
        state.managed.deployedValue !== 0n ||
        state.managed.liabilities !== 0n ||
        state.managed.positionSlots.length > 0 ||
        terms.underlyingCip113 !== null);
    const wipeoutRedeem =
      !requiresLiveNavForWipeout || syncNavValid
        ? coreMaxWipeoutRedeem(terms, state, e0, asOfBigInt, ownerShares)
        : 0n;

    // Decomposed NAV entitlement (without idle liquidity cap) vs idle liquidity bound
    const fullIdle = e0 > state.idleAssets ? e0 : state.idleAssets;
    const stateFullIdle: StateDatum = { ...state, idleAssets: fullIdle };
    const termsWithExit: VaultTerms = {
      ...terms,
      executionModes: terms.executionModes | MODE_SYNC_EXIT,
    };

    const withdrawByNav = coreMaxWithdraw(termsWithExit, stateFullIdle, e0, asOfBigInt, ownerShares);
    const withdrawByIdle = syncNavValid
      ? coreMaxWithdraw(terms, state, e0, asOfBigInt, state.economicSupply)
      : 0n;

    const redeemByNav = coreMaxRedeem(termsWithExit, stateFullIdle, e0, asOfBigInt, ownerShares);
    const redeemByIdle = syncNavValid
      ? coreMaxRedeem(terms, state, e0, asOfBigInt, state.economicSupply)
      : 0n;

    const { effectiveFlags } = evalPause(state.pause, asOfBigInt);
    const asyncAvailable =
      (terms.executionModes & MODE_ASYNC_EXIT) !== 0 &&
      (effectiveFlags & PAUSE_EXIT) === 0 &&
      (effectiveFlags & PAUSE_ASYNC_REQUEST) === 0 &&
      state.health.kind !== "Insolvent" &&
      !(state.health.kind === "Closing" && state.health.insolvent);

    return {
      maxDeposit: maxDep.toString(),
      maxMint: maxMnt.toString(),
      maxWithdraw: {
        effectiveSync: effWithdraw.toString(),
        byNav: withdrawByNav.toString(),
        byIdleLiquidity: withdrawByIdle.toString(),
        asyncAvailable,
      },
      maxRedeem: {
        effectiveSync: effRedeem.toString(),
        byNav: redeemByNav.toString(),
        byIdleLiquidity: redeemByIdle.toString(),
        asyncAvailable,
      },
      maxWipeoutRedeem: wipeoutRedeem.toString(),
    };
  }

  private requestMatchesHolder(
    row: RequestRow,
    holderCred: string,
    ownerBech32: string | null,
    terms: VaultTerms,
  ): boolean {
    const ctrl = JSON.parse(row.controller_json) as RoleAuth;
    if (ctrl.kind === "Key" && `vk:${ctrl.vkh.toLowerCase()}` === holderCred) return true;
    if (ctrl.kind === "WithdrawScript" && `sc:${ctrl.scriptHash.toLowerCase()}` === holderCred) {
      return true;
    }
    if (row.receiver !== null && this.addressMatchesHolder(row.receiver, holderCred, ownerBech32, terms)) {
      return true;
    }
    return this.addressMatchesHolder(row.refund_address, holderCred, ownerBech32, terms);
  }

  private addressMatchesHolder(
    addrStr: string,
    holderCred: string,
    ownerBech32: string | null,
    terms: VaultTerms,
  ): boolean {
    if (ownerBech32 !== null && addrStr.toLowerCase() === ownerBech32.toLowerCase()) {
      return true;
    }
    try {
      const parsed = parseCardanoAddress(addrStr);
      const sharePlBase =
        terms.shareProfile.kind === "Cip113Programmable"
          ? terms.shareProfile.protocol.programmableLogicBase
          : null;
      const underlyingPlBase =
        terms.underlyingCip113 !== null
          ? terms.underlyingCip113.programmableLogicBase
          : null;
      const isVaultPlbPayment =
        parsed.address.paymentCredential.type === "Script" &&
        ((sharePlBase !== null && hexEq(parsed.address.paymentCredential.hash, sharePlBase)) ||
          (underlyingPlBase !== null &&
            hexEq(parsed.address.paymentCredential.hash, underlyingPlBase)));
      if (isVaultPlbPayment) {
        return (
          parsed.address.stakeCredential !== null &&
          parsed.address.stakeCredential.type === "Inline" &&
          formatCredential(parsed.address.stakeCredential.credential) === holderCred
        );
      }
      if (formatCredential(parsed.address.paymentCredential) === holderCred) {
        return true;
      }
    } catch {
      // ignore unparseable address
    }
    return false;
  }

  // --------------------------------------------------------------------------
  // Endpoint 7: GET /v1/vaults/{vaultId}/requests
  // --------------------------------------------------------------------------

  async listRequests(
    vaultIdRaw: string,
    params: ListRequestsParams = {},
  ): Promise<
    HttpEngineResult<
      PaginatedResponse<RequestDto> | { error: string; message: string; details: { vaultId: string } }
    >
  > {
    const vaultId = parseVaultIdOrThrow(vaultIdRaw);
    const limit = parseLimit(params.limit);
    const cursorKey = params.cursor !== undefined ? decodeCursor(params.cursor) : null;

    if (params.status !== undefined && !VALID_REQUEST_STATUSES.has(params.status)) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_STATUS",
        `Invalid request status filter: ${String(params.status)}`,
      );
    }
    if (params.kind !== undefined && !VALID_REQUEST_KINDS.has(params.kind)) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_KIND",
        `Invalid request kind filter: ${String(params.kind)}`,
      );
    }
    if (params.deliveryMode !== undefined && !VALID_DELIVERY_MODES.has(params.deliveryMode)) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_DELIVERY_MODE",
        `Invalid deliveryMode filter: ${String(params.deliveryMode)}`,
      );
    }
    const normalizedController =
      params.controller !== undefined ? parseControllerFilterOrThrow(params.controller) : undefined;
    const normalizedEpochId =
      params.epochId !== undefined ? parseEpochIdParamOrThrow(params.epochId) : undefined;
    let normalizedReceiver: string | undefined;
    if (params.receiver !== undefined) {
      if (typeof params.receiver !== "string" || params.receiver.trim().length === 0) {
        throw new ReadEngineHttpError(400, "INVALID_RECEIVER", "Invalid receiver filter");
      }
      try {
        normalizedReceiver = parseCardanoAddress(params.receiver).bech32;
      } catch (err) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_RECEIVER",
          err instanceof Error ? err.message : `Invalid receiver address: ${params.receiver}`,
        );
      }
    }

    return this.ingestor.db.readSnapshot(async () => {
      const exists = await this.ingestor.db.queryOne<{ vault_id: Hash28 }>(
        "SELECT vault_id FROM vaults WHERE vault_id = ?",
        [vaultId],
      );
      if (!exists) {
        return {
          status: 404,
          body: {
            error: "VAULT_NOT_FOUND",
            message: `Unknown vault ${vaultId}`,
            details: { vaultId },
          },
        };
      }

      const tip = await this.getIndexedTipCursor();
      const whereParts: string[] = ["vault_id = ?"];
      const sqlParams: SqlValue[] = [vaultId];

      if (params.status !== undefined) {
        whereParts.push("status = ?");
        sqlParams.push(params.status);
      }
      if (normalizedController !== undefined) {
        whereParts.push("controller_json = ?");
        sqlParams.push(normalizedController);
      }
      if (normalizedReceiver !== undefined) {
        whereParts.push("receiver = ?");
        sqlParams.push(normalizedReceiver);
      }
      if (normalizedEpochId !== undefined) {
        whereParts.push("epoch_id = ?");
        sqlParams.push(normalizedEpochId);
      }
      if (params.kind !== undefined) {
        whereParts.push("kind = ?");
        sqlParams.push(params.kind);
      }
      if (params.deliveryMode !== undefined) {
        whereParts.push("delivery_mode = ?");
        sqlParams.push(params.deliveryMode);
      }
      if (cursorKey !== null) {
        whereParts.push("request_ref > ?");
        sqlParams.push(cursorKey);
      }

      sqlParams.push(limit + 1);
      const rows = await this.ingestor.db.queryAll<RequestRow>(
        `SELECT * FROM requests
         WHERE ${whereParts.join(" AND ")}
         ORDER BY request_ref ASC
         LIMIT ?`,
        sqlParams,
      );

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const escrows = await this.loadEscrowsByPairedRefs(
        vaultId,
        "request_escrow",
        pageRows.map((r) => r.request_ref),
      );
      const items = pageRows.map((r) =>
        this.mapRequestRowToDto(r, escrows.get(r.request_ref) ?? null),
      );
      const nextCursor =
        hasMore && pageRows.length > 0
          ? encodeCursor(pageRows[pageRows.length - 1]!.request_ref)
          : null;

      return {
        status: 200,
        body: {
          items,
          nextCursor,
          tip: { slot: tip.slot, blockHash: tip.blockHash },
        },
      };
    });
  }

  // --------------------------------------------------------------------------
  // Endpoint 8: GET /v1/vaults/{vaultId}/claims
  // --------------------------------------------------------------------------

  async listClaims(
    vaultIdRaw: string,
    params: ListClaimsParams = {},
  ): Promise<
    HttpEngineResult<
      PaginatedResponse<ClaimDto> | { error: string; message: string; details: { vaultId: string } }
    >
  > {
    const vaultId = parseVaultIdOrThrow(vaultIdRaw);
    const limit = parseLimit(params.limit);
    const cursorKey = params.cursor !== undefined ? decodeCursor(params.cursor) : null;

    if (params.status !== undefined && !VALID_CLAIM_STATUSES.has(params.status)) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_STATUS",
        `Invalid claim status filter: ${String(params.status)}`,
      );
    }
    if (params.requestRef !== undefined) {
      if (typeof params.requestRef !== "string" || !OUTREF_RE.test(params.requestRef)) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_REQUEST_REF",
          `Invalid requestRef filter: ${String(params.requestRef)}`,
        );
      }
    }
    let normalizedReceiver: string | undefined;
    if (params.receiver !== undefined) {
      if (typeof params.receiver !== "string" || params.receiver.trim().length === 0) {
        throw new ReadEngineHttpError(400, "INVALID_RECEIVER", "Invalid receiver filter");
      }
      try {
        normalizedReceiver = parseCardanoAddress(params.receiver).bech32;
      } catch (err) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_RECEIVER",
          err instanceof Error ? err.message : `Invalid receiver address: ${params.receiver}`,
        );
      }
    }

    return this.ingestor.db.readSnapshot(async () => {
      const exists = await this.ingestor.db.queryOne<{ vault_id: Hash28 }>(
        "SELECT vault_id FROM vaults WHERE vault_id = ?",
        [vaultId],
      );
      if (!exists) {
        return {
          status: 404,
          body: {
            error: "VAULT_NOT_FOUND",
            message: `Unknown vault ${vaultId}`,
            details: { vaultId },
          },
        };
      }

      const tip = await this.getIndexedTipCursor();
      const whereParts: string[] = ["vault_id = ?"];
      const sqlParams: SqlValue[] = [vaultId];

      if (params.status !== undefined) {
        whereParts.push("status = ?");
        sqlParams.push(params.status);
      }
      if (normalizedReceiver !== undefined) {
        whereParts.push("receiver = ?");
        sqlParams.push(normalizedReceiver);
      }
      if (params.requestRef !== undefined) {
        whereParts.push("request_ref = ?");
        sqlParams.push(params.requestRef.toLowerCase());
      }
      if (cursorKey !== null) {
        whereParts.push("claim_ref > ?");
        sqlParams.push(cursorKey);
      }

      sqlParams.push(limit + 1);
      const rows = await this.ingestor.db.queryAll<ClaimRow>(
        `SELECT * FROM claims
         WHERE ${whereParts.join(" AND ")}
         ORDER BY claim_ref ASC
         LIMIT ?`,
        sqlParams,
      );

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const escrows = await this.loadEscrowsByPairedRefs(
        vaultId,
        "claim_escrow",
        pageRows.map((c) => c.claim_ref),
      );
      const items = pageRows.map((c) =>
        this.mapClaimRowToDto(c, escrows.get(c.claim_ref) ?? null),
      );
      const nextCursor =
        hasMore && pageRows.length > 0
          ? encodeCursor(pageRows[pageRows.length - 1]!.claim_ref)
          : null;

      return {
        status: 200,
        body: {
          items,
          nextCursor,
          tip: { slot: tip.slot, blockHash: tip.blockHash },
        },
      };
    });
  }

  // --------------------------------------------------------------------------
  // Endpoint 9: GET /v1/vaults/{vaultId}/nav (§6.3.2)
  // --------------------------------------------------------------------------

  async getNav(
    vaultIdRaw: string,
  ): Promise<
    HttpEngineResult<
      VaultNavReportDto | { error: string; message: string; details: { vaultId: string } }
    >
  > {
    const vaultId = parseVaultIdOrThrow(vaultIdRaw);
    return this.ingestor.db.readSnapshot(async () => {
      const bundle = await this.loadVaultBundle(vaultId);
      if (!bundle) {
        return {
          status: 404,
          body: {
            error: "VAULT_NOT_FOUND",
            message: `Unknown vault ${vaultId}`,
            details: { vaultId },
          },
        };
      }
      const asOfMs = this.resolveDefaultAsOfPosixMs(bundle.tip.slot, bundle.stateRow);
      const { nav } = await this.buildNavReport(
        bundle.vault,
        bundle.configRow,
        bundle.stateRow,
        bundle.basis,
        asOfMs,
      );
      return { status: 200, body: nav };
    });
  }

  // --------------------------------------------------------------------------
  // Endpoint 10: GET /v1/discover?share={policy}.{assetName}
  // --------------------------------------------------------------------------

  async discoverByShare(
    shareParam: string | null | undefined,
  ): Promise<
    HttpEngineResult<
      DiscoverVaultDto | { error: string; message: string; details?: { vaultId?: string } }
    >
  > {
    if (!shareParam || typeof shareParam !== "string") {
      throw new ReadEngineHttpError(400, "MISSING_SHARE", "Missing required query parameter: share");
    }
    const dot = shareParam.indexOf(".");
    if (dot !== 56 || shareParam.indexOf(".", dot + 1) !== -1) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_SHARE",
        `Invalid share parameter (expected "<policy56>.<assetNameHex>"): ${shareParam}`,
      );
    }
    const policy = shareParam.slice(0, 56).toLowerCase();
    const assetName = shareParam.slice(57).toLowerCase();
    if (!HEX28_RE.test(policy) || !ASSET_NAME_HEX_RE.test(assetName)) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_SHARE",
        `Invalid share parameter (expected "<policy56>.<assetNameHex>"): ${shareParam}`,
      );
    }

    return this.ingestor.db.readSnapshot(async () => {
      // O(1) lookup by (share_asset_policy, share_asset_name) OR CIP-68 (100) ref NFT (vault_id, ref_nft_name)
      const vault =
        (await this.ingestor.db.queryOne<VaultRow>(
          "SELECT * FROM vaults WHERE share_asset_policy = ? AND share_asset_name = ? LIMIT 1",
          [policy, assetName],
        )) ??
        (await this.ingestor.db.queryOne<VaultRow>(
          "SELECT * FROM vaults WHERE vault_id = ? AND ref_nft_name = ? LIMIT 1",
          [policy, assetName],
        ));

      if (!vault) {
        return {
          status: 404,
          body: { error: "SHARE_NOT_FOUND", message: `Unrecognized share asset: ${shareParam}` },
        };
      }

      const bundle = await this.loadVaultBundle(vault.vault_id);
      if (!bundle) {
        return {
          status: 404,
          body: {
            error: "VAULT_NOT_FOUND",
            message: `Vault state unavailable for ${vault.vault_id}`,
            details: { vaultId: vault.vault_id },
          },
        };
      }

      return {
        status: 200,
        body: {
          vaultId: vault.vault_id,
          factoryPolicy: vault.factory_policy,
          shareProfile: vault.share_profile_kind,
          configUtxo: buildConfigUtxoRefDto(
            bundle.vault,
            bundle.configRow,
          ),
          stateUtxo:
            vault.status === "closed"
              ? null
              : buildStateUtxoRefDto(bundle.vault, bundle.stateRow),
          metadata: mapMetadataRowToDto(bundle.metadataRow),
          basis: bundle.basis,
        },
      };
    });
  }
}

export type { FeeSchedule, ManagedState, PauseState };
