// Browser/Edge-safe OpenAPI v1 DTOs for `@cvs/indexer` (CVS-ECOSYSTEM §6.3).
// STRICT: Zero Node globals, zero WASM.

import type { EpochPhase, Hash28, Hash32, HexString } from "@cvs/core";

/** Canonical base-10 integer string for 128-bit unsigned (`uqty`) or signed (`sqty`) quantities. */
export type DecimalString = string;

/** Canonical Cardano output reference string: `"<64-char lowercase txId>#<outputIndex>"`. */
export type OutRefString = string;

/** Coherent atomic chain/vault state basis cursor (CVS-ECOSYSTEM §6.3). */
export interface BasisCursor {
  readonly slot: number;
  readonly blockHash: Hash32;
  /** `null` after `FinalizeClose` when `(P, "STATE")` has been burned. */
  readonly stateRef: OutRefString | null;
  readonly sequence: DecimalString;
  readonly configVersion: number;
  /** `"0"` for `DirectCustody` vaults (`StateDatum.managed == None`). */
  readonly strategyNonce: DecimalString;
}

/** Optimistic concurrency precondition: all 6 `BasisCursor` fields are individually optional. */
export type ExpectedBasis = Partial<BasisCursor>;

/** Normative HTTP `409 Conflict` body when `expectedBasis` diverges from live state. */
export interface BasisMismatchErrorBody {
  readonly error: "BASIS_MISMATCH";
  readonly expectedBasis: ExpectedBasis;
  readonly currentBasis: BasisCursor;
}

/** Indexed chain tip cursor returned on paginated list responses. */
export interface TipCursor {
  readonly slot: number;
  readonly blockHash: Hash32;
}

/** Cursor-paginated list response envelope (CVS-ECOSYSTEM §6.3). */
export interface PaginatedResponse<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly tip: TipCursor;
}

/** `GET /v1/health/live` response. */
export interface HealthLiveResponse {
  readonly status: "ok";
}

/** `GET /v1/health/ready` response. */
export interface HealthReadyResponse {
  readonly status: "ok" | "not_ready" | (string & {});
  readonly dbHealthy?: boolean;
  readonly lagSlots?: number;
  readonly maxReadyLagSlots?: number;
}

export interface ChainTipDto {
  readonly slot: number;
  readonly blockHash: Hash32;
  readonly height: number;
}

export interface IndexedTipDto extends ChainTipDto {
  readonly lagSlots: number;
}

/** `GET /v1/status` response. */
export interface IndexerStatusDto {
  readonly wireVersion: "CVS-WIRE-3" | (string & {});
  readonly serverVersion: string;
  readonly networkMagic: number;
  readonly chainTip: ChainTipDto;
  readonly indexedTip: IndexedTipDto;
  readonly finalizedCheckpointSlot: number;
  readonly rollbackWindowDepth: number;
  readonly trackedFactories: number | readonly Hash28[];
  readonly activeVaults: number;
}

export type VaultProfileFilter =
  | "direct_custody"
  | "managed_vault"
  | "cip68_default"
  | "cip113_programmable";

export type VaultStatus = "active" | "closed";

export type VaultHealthFilter = "healthy" | "impaired" | "insolvent" | "closing";

export type ExecutionModeName =
  | "sync_entry"
  | "sync_exit"
  | "async_entry"
  | "async_exit";

/** Query parameters for `GET /v1/vaults`. */
export interface ListVaultsParams {
  readonly factory?: Hash28 | "none";
  readonly underlying?: "ada" | string;
  readonly profile?: VaultProfileFilter;
  readonly status?: VaultStatus;
  readonly health?: VaultHealthFilter;
  readonly modes?: number | string | readonly ExecutionModeName[];
  readonly cursor?: string;
  readonly limit?: number;
}

/** JSON DTO for `@cvs/core` `HealthState`. */
export type HealthStateDto =
  | { readonly kind: "Healthy" }
  | { readonly kind: "Impaired" }
  | { readonly kind: "Insolvent" }
  | {
      readonly kind: "Closing";
      readonly closeAfter: number | DecimalString;
      readonly insolvent: boolean;
    };

/** JSON DTO for `@cvs/core` `PauseState`. */
export interface PauseStateDto {
  readonly flags: number;
  readonly expiresAt: number | DecimalString;
}

/** JSON DTO for `@cvs/core` `FeeState`. */
export interface FeeStateDto {
  readonly owedFees: DecimalString;
  readonly feeMgmtRem: DecimalString;
  readonly lastFeeTimestamp: number | DecimalString;
  readonly hwmNum: DecimalString;
  readonly hwmDen: DecimalString;
}

/** JSON DTO for `@cvs/core` `AccountingProfile`. */
export type AccountingProfileDto =
  | { readonly kind: "DirectCustody" }
  | {
      readonly kind: "ManagedVault";
      readonly valuationValidator?: Hash28;
      readonly maxValuationAgeMs?: number | DecimalString;
      readonly maxNavDeviationBps: DecimalString | number;
      readonly allowedAdapters?: readonly Hash28[];
    };

/** JSON DTO for `@cvs/core` `ManagedState` core valuation fields. */
export interface ManagedStateDto {
  readonly strategyNonce: DecimalString;
  readonly deployedValue: DecimalString;
  readonly liabilities: DecimalString;
  readonly navAnchorNum: DecimalString;
  readonly navAnchorDen: DecimalString;
}

/** JSON DTO for `@cvs/core` `EpochState` phase and optional telemetry. */
export interface EpochStateDto {
  readonly phase: EpochPhase;
  readonly epochId?: DecimalString;
  readonly sealedAt?: number | null;
  readonly sealedSequence?: DecimalString | null;
  readonly readyAt?: number | null;
}

/** Summary row returned by `GET /v1/vaults`. */
export interface VaultSummaryDto {
  readonly vaultId: Hash28;
  readonly factoryPolicy: Hash28 | null;
  readonly status: VaultStatus;
  readonly configVersion: number;
  readonly sharePolicy: Hash28;
  readonly shareAssetName: HexString;
  readonly shareProfile?: "cip68_default" | "cip113_programmable";
  readonly accountingProfile?: "direct_custody" | "managed_vault";
  readonly underlyingPolicy: Hash28 | null;
  readonly underlyingName: HexString | null;
  readonly executionModes?: number;
  readonly health: VaultHealthFilter | HealthStateDto;
  readonly closedSlot?: number | null;
}

/**
 * Coherent vault state & terms snapshot returned by `GET /v1/vaults/{vaultId}`
 * and embedded inside `VaultReadResponse.snapshot`.
 */
export interface VaultSnapshotDto {
  readonly vaultId: Hash28;
  readonly basis?: BasisCursor;
  readonly factoryPolicy?: Hash28 | null;
  readonly status: VaultStatus;
  readonly closedSlot?: number | null;
  readonly configVersion?: number;
  readonly sharePolicy?: Hash28;
  readonly shareAssetName?: HexString;
  readonly underlyingPolicy?: Hash28 | null;
  readonly underlyingName?: HexString | null;
  readonly entryBps: DecimalString;
  readonly exitBps: DecimalString;
  readonly managementBps: DecimalString;
  readonly performanceBps: DecimalString;
  readonly virtualAssets: DecimalString;
  readonly virtualShares: DecimalString;
  readonly maxBacking: DecimalString | null;
  readonly executionModes: number;
  readonly accountingProfile: AccountingProfileDto;
  readonly health: HealthStateDto;
  readonly pause: PauseStateDto | null;
  readonly fees: FeeStateDto | null;
  readonly managed: ManagedStateDto | null;
  readonly epoch: EpochStateDto | null;
  readonly idleAssets: DecimalString;
  readonly economicSupply: DecimalString;
  readonly metadata?: unknown;
  readonly nav?: VaultNavReportDto;
}

export type NavProvenance =
  | "direct"
  | "onchain"
  | "onchain_valuation"
  | "pull_oracle"
  | "epoch_attested";

export interface NavStalenessDto {
  readonly ageMs: number;
  readonly maxValuationAgeMs: number | null;
  readonly isStale: boolean;
}

export interface NavSharePriceDto {
  readonly num: DecimalString;
  readonly den: DecimalString;
}

export interface NavTotalsDto {
  readonly idleAssets: DecimalString;
  readonly deployedValue: DecimalString;
  readonly liabilities: DecimalString;
  readonly netEquity: DecimalString;
  readonly grossAssets?: DecimalString;
  readonly owedFees?: DecimalString;
  readonly economicSupply?: DecimalString;
  readonly sharePrice?: NavSharePriceDto;
}

export interface NavPositionDto {
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly deployedPrincipal: DecimalString;
  readonly markedValue: DecimalString;
  readonly deadlinePosixMs: number | null;
}

/** Detailed NAV & valuation report returned by `GET /v1/vaults/{vaultId}/nav` (§6.3.2). */
export interface VaultNavReportDto {
  readonly vaultId: Hash28;
  readonly basis: BasisCursor;
  readonly asOfSlot: number;
  readonly strategyNonce: DecimalString;
  readonly provenance: NavProvenance;
  readonly staleness: NavStalenessDto;
  readonly totals: NavTotalsDto;
  readonly positions: readonly NavPositionDto[];
}

export type QuoteOp =
  | "convertToShares"
  | "convertToAssets"
  | "previewDeposit"
  | "previewMint"
  | "previewWithdraw"
  | "previewRedeem";

export type SyncPreviewOp =
  | "previewDeposit"
  | "previewMint"
  | "previewWithdraw"
  | "previewRedeem";

export type VaultReadInclude =
  | "snapshot"
  | "nav"
  | "maxLimits"
  | "ownership"
  | "context";

export interface VaultReadQuoteRequest {
  readonly op: QuoteOp;
  readonly amount: DecimalString;
}

/** Request body for `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export interface VaultReadRequest {
  readonly expectedBasis?: ExpectedBasis;
  readonly asOfPosixMs?: number;
  readonly include?: readonly VaultReadInclude[];
  readonly owner?: string;
  readonly receiver?: string;
  readonly quotes?: readonly VaultReadQuoteRequest[];
}

export interface VaultReadQuoteItem {
  readonly op: QuoteOp;
  readonly amount: DecimalString;
  readonly gross?: DecimalString;
  readonly fee?: DecimalString;
  readonly net?: DecimalString;
  readonly shares?: DecimalString;
  readonly assets?: DecimalString;
}

export interface DecomposedExitLimitDto {
  readonly effectiveSync: DecimalString;
  readonly byNav: DecimalString;
  readonly byIdleLiquidity: DecimalString;
  readonly asyncAvailable: boolean;
}

/** Response body for `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export interface VaultReadResponse {
  readonly vaultId: Hash28;
  readonly basis: BasisCursor;
  readonly asOfPosixMs: number;
  readonly snapshot?: VaultSnapshotDto;
  readonly nav?: VaultNavReportDto;
  readonly maxLimits?: Readonly<Record<string, DecimalString | DecomposedExitLimitDto>>;
  readonly ownership?: unknown;
  readonly context?: unknown;
  readonly quotes?: readonly VaultReadQuoteItem[];
}

export type RequestStatus = "open" | "settled" | "cancelled" | "expired_refunded";

export interface RequestRecoveryDto {
  readonly vaultId: Hash28;
  readonly controller: unknown;
  readonly refundAddress: string;
  readonly deadlinePosixMs: number | DecimalString;
}

export interface RequestBodyDto {
  readonly configVersion: number;
  readonly kind: "deposit" | "redeem" | "DepositExactGross" | "RedeemExactShares";
  readonly offered: DecimalString;
  readonly minimumOutput: DecimalString;
  readonly receiver: string;
  readonly deliveryMode: "funded_claim" | "direct_delivery" | "FundedClaim" | "DirectDelivery";
  readonly carryLovelace: DecimalString;
  readonly settlerFee: DecimalString;
  readonly allowPartialFill: boolean;
  readonly epochId: DecimalString | null;
}

/** Async request item returned by `GET /v1/vaults/{vaultId}/requests` (§6.3). */
export interface RequestDto {
  readonly requestRef: OutRefString;
  readonly vaultId: Hash28;
  readonly status: RequestStatus;
  readonly recovery: RequestRecoveryDto;
  readonly configVersion: number | null;
  readonly parentRequestRef: OutRefString | null;
  readonly utxoValue: Readonly<Record<string, DecimalString>>;
  readonly bodyValid: boolean;
  readonly valueValid: boolean;
  readonly body: RequestBodyDto | null;
  readonly cip113EscrowUtxo: OutRefString | null;
  readonly createdSlot?: number;
  readonly resolvedSlot?: number | null;
  readonly resolvedTxId?: Hash32 | null;
}

/** Query parameters for `GET /v1/vaults/{vaultId}/requests`. */
export interface ListRequestsParams {
  readonly status?: RequestStatus;
  readonly controller?: string;
  readonly receiver?: string;
  readonly epochId?: DecimalString | bigint | number;
  readonly kind?: "deposit" | "redeem";
  readonly deliveryMode?: "funded_claim" | "direct_delivery";
  readonly cursor?: string;
  readonly limit?: number;
}

export type ClaimStatus = "unclaimed" | "delivered";

/** Async claim item returned by `GET /v1/vaults/{vaultId}/claims` (§6.3). */
export interface ClaimDto {
  readonly claimRef: OutRefString;
  readonly vaultId: Hash28;
  readonly requestRef: OutRefString;
  readonly stateRef: OutRefString;
  readonly status: ClaimStatus;
  readonly assetPolicy: Hash28 | null;
  readonly assetName: HexString | null;
  readonly economicQuantity: DecimalString;
  readonly receiver: string;
  readonly carriedLovelace: DecimalString;
  readonly cip113EscrowUtxo: OutRefString | null;
  readonly createdSlot?: number;
  readonly deliveredSlot?: number | null;
  readonly deliveredTxId?: Hash32 | null;
}

/** Query parameters for `GET /v1/vaults/{vaultId}/claims`. */
export interface ListClaimsParams {
  readonly status?: ClaimStatus;
  readonly receiver?: string;
  readonly requestRef?: OutRefString;
  readonly cursor?: string;
  readonly limit?: number;
}

/** `GET /v1/discover?share={policy}.{assetName}` response (§6.3). */
export interface DiscoverVaultDto {
  readonly vaultId: Hash28;
  readonly factoryPolicy: Hash28 | null;
  readonly shareProfile: "cip68_default" | "cip113_programmable" | (string & {});
  readonly configUtxo: unknown;
  readonly stateUtxo: unknown;
  readonly metadata: unknown;
  readonly basis: BasisCursor;
}
