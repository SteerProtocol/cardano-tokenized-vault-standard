// Browser/Edge-safe OpenAPI v1 DTOs for `@cvs/indexer` (CVS-ECOSYSTEM §6.3).
// STRICT: Zero Node globals, zero WASM.

import type {
  Cip113ProtocolRef,
  EpochPhase,
  Hash28,
  Hash32,
  HexString,
  RoleAuth,
} from "@cvs/core";

/** Canonical base-10 integer string for 128-bit unsigned (`uqty`) or signed (`sqty`) quantities. */
export type DecimalString = string;

/** Canonical Cardano output reference string: `"<64-char lowercase txId>#<outputIndex>"`. */
export type OutRefString = string;

/** 28-byte (56-char lowercase hex) vault minting policy ID. */
export type VaultId = Hash28;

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
  readonly lockedEpochX?: DecimalString;
  readonly lockedEpochY?: DecimalString;
  readonly totalSealedDeposits?: DecimalString;
  readonly totalSealedRedemptions?: DecimalString;
  readonly realizedExitLiquidity?: DecimalString;
  readonly fillNumerator?: DecimalString;
  readonly fillDenominator?: DecimalString;
  readonly settledDeposits?: DecimalString;
  readonly settledRedemptions?: DecimalString;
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

export type MetadataStatus = "active" | "burned";

/** Core vault identity and lifecycle metadata (`vaults` row, CVS-ECOSYSTEM §6.2–§6.3). */
export interface VaultMetaDto {
  readonly vaultId: Hash28;
  readonly factoryPolicy: Hash28 | null;
  readonly templateVersion?: number | null;
  readonly seedTxId?: Hash32;
  readonly seedIndex?: number;
  readonly underlyingPolicy: Hash28 | null;
  readonly underlyingName: HexString | null;
  readonly underlyingCip113?: Cip113ProtocolRef | null;
  readonly shareProfileKind?: "cip68_default" | "cip113_programmable";
  readonly sharePolicy: Hash28;
  readonly shareAssetName: HexString;
  readonly refNftName?: HexString | null;
  readonly accountingProfileKind?: "direct_custody" | "managed_vault";
  readonly executionModes?: number;
  readonly status: VaultStatus;
  readonly createdSlot?: number;
  readonly updatedSlot?: number;
  readonly closedSlot?: number | null;
}

/** Vault configuration snapshot (`vault_configs` row, CVS-ECOSYSTEM §6.2–§6.3). */
export interface VaultConfigDto {
  readonly configVersion?: number;
  readonly utxoRef?: OutRefString;
  readonly entryBps: DecimalString;
  readonly exitBps: DecimalString;
  readonly managementBps: DecimalString;
  readonly performanceBps: DecimalString;
  readonly virtualAssets: DecimalString;
  readonly virtualShares: DecimalString;
  readonly maxBacking: DecimalString | null;
  readonly executionModes: number;
  readonly accountingProfile: AccountingProfileDto;
  readonly maxBatch?: number;
  readonly maxRequestTtlMs?: number | DecimalString;
  readonly maxTxValidityMs?: number | DecimalString;
  readonly storageLovelace?: DecimalString;
  readonly modules?: Readonly<Record<string, Hash28 | null>>;
  readonly governance?: Readonly<Record<string, unknown>>;
  readonly pendingUpdate?: Readonly<Record<string, unknown>> | null;
  readonly configCbor?: HexString;
  readonly slot?: number;
}

/** Live vault state snapshot (`vault_states` row, CVS-ECOSYSTEM §6.2–§6.3). */
export interface VaultStateDto {
  readonly sequence?: DecimalString;
  readonly configVersion?: number;
  readonly utxoRef?: OutRefString | null;
  readonly idleAssets: DecimalString;
  readonly economicSupply: DecimalString;
  readonly storageLovelace?: DecimalString;
  readonly health: HealthStateDto;
  readonly pause: PauseStateDto | null;
  readonly fees: FeeStateDto | null;
  readonly managed: ManagedStateDto | null;
  readonly epoch: EpochStateDto | null;
  readonly stateCbor?: HexString;
  readonly slot?: number;
}

/** CIP-68 / CIP-25 vault metadata (`metadata_cip68` row, CVS-ECOSYSTEM §6.2–§6.3). */
export interface VaultMetadataDto {
  readonly refUtxoRef?: OutRefString;
  readonly status?: MetadataStatus;
  readonly version?: number;
  readonly name?: string | null;
  readonly ticker?: string | null;
  readonly decimals?: number | null;
  readonly description?: string | null;
  readonly logo?: string | null;
  readonly image?: string | null;
  readonly url?: string | null;
  readonly rawMetadata?: Readonly<Record<string, unknown>> | null;
  readonly cip25Fallback?: Readonly<Record<string, unknown>> | null;
  readonly updatedSlot?: number;
}

/**
 * Coherent nested vault snapshot embedded inside `VaultReadResponse.snapshot` (§6.3.1),
 * sharing the exact nested structure as `GET /v1/vaults/{vaultId}`.
 */
export interface VaultSnapshotDto {
  readonly basis?: BasisCursor;
  readonly vault: VaultMetaDto;
  readonly config: VaultConfigDto;
  readonly state: VaultStateDto;
  readonly metadata?: VaultMetadataDto | null;
}

/**
 * Coherent single-block 6-key envelope returned by `GET /v1/vaults/{vaultId}` (§6.3):
 * `{ basis, vault, config, state, metadata, nav }`.
 */
export interface VaultDetailResponse {
  readonly basis: BasisCursor;
  readonly vault: VaultMetaDto;
  readonly config: VaultConfigDto;
  readonly state: VaultStateDto;
  readonly metadata: VaultMetadataDto | null;
  readonly nav: VaultNavReportDto;
}

export type NavProvenance =
  | "direct"
  | "onchain_valuation"
  | "pull_oracle"
  | "epoch_attested";

export interface NavStalenessDto {
  readonly ageMs: number;
  readonly maxValuationAgeMs: number | null;
  readonly isStale: boolean;
  readonly invalidatedAtSlot?: number | null;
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

/** Narrowed synchronous preview quote item with guaranteed `(gross, fee, net, shares)` fields. */
export interface SyncQuoteItem {
  readonly op: SyncPreviewOp;
  readonly amount: DecimalString;
  readonly gross: DecimalString;
  readonly fee: DecimalString;
  readonly net: DecimalString;
  readonly shares: DecimalString;
  readonly assets?: DecimalString;
}

export interface DecomposedExitLimitDto {
  readonly effectiveSync: DecimalString;
  readonly byNav: DecimalString;
  readonly byIdleLiquidity: DecimalString;
  readonly asyncAvailable: boolean;
}

/** Separated entry & exit limits returned by `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export interface VaultMaxLimitsDto {
  readonly maxDeposit: DecimalString;
  readonly maxMint: DecimalString;
  readonly maxWithdraw: DecomposedExitLimitDto;
  readonly maxRedeem: DecomposedExitLimitDto;
}

/** Holder balance, implied NAV, and open async state returned by `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export interface VaultOwnershipDto {
  readonly holderCredential: string;
  readonly balance: DecimalString;
  readonly impliedAssets: DecimalString;
  readonly requests: readonly RequestDto[];
  readonly claims: readonly ClaimDto[];
}

/** Ready-to-build UTxO reference descriptor for transaction builders and discovery (§6.3). */
export interface UtxoRefDto {
  readonly utxoRef: OutRefString;
  readonly address?: string;
  readonly lovelace?: DecimalString;
  readonly datumCbor?: HexString | null;
}

/** Ready-to-build UTxO & reference script context returned by `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export interface VaultContextDto {
  readonly configUtxo: UtxoRefDto;
  readonly stateUtxo: UtxoRefDto;
  readonly metadataUtxo: UtxoRefDto | null;
  readonly registryUtxo?: UtxoRefDto | null;
  readonly cip113CustodyUtxos: readonly Cip113CustodyUtxoDto[];
  readonly referenceScripts: Readonly<Record<string, OutRefString | null>>;
  readonly valuationEnvelopeCbor?: HexString | null;
}

/** Response body for `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export interface VaultReadResponse {
  readonly vaultId: Hash28;
  readonly basis: BasisCursor;
  readonly asOfPosixMs: number;
  readonly snapshot?: VaultSnapshotDto;
  readonly nav?: VaultNavReportDto;
  readonly maxLimits?: VaultMaxLimitsDto;
  readonly ownership?: VaultOwnershipDto;
  readonly context?: VaultContextDto | null;
  readonly quotes?: readonly VaultReadQuoteItem[];
}

export type Cip113CustodyRole = "vault_custody" | "request_escrow" | "claim_escrow";
export type Cip113CustodyStatus = "unspent" | "spent";

/** Paired CIP-113 companion custody or escrow UTxO (`cip113_custody_utxos`, CVS-ECOSYSTEM §6.2). */
export interface Cip113CustodyUtxoDto {
  readonly utxoRef: OutRefString;
  readonly vaultId: Hash28;
  readonly role: Cip113CustodyRole;
  readonly pairedRef: OutRefString | null;
  readonly programmableLogicBase: Hash28;
  readonly stakeScriptHash: Hash28;
  readonly assetPolicy: Hash28;
  readonly assetName: HexString;
  readonly quantity: DecimalString;
  readonly lovelace: DecimalString;
  readonly status: Cip113CustodyStatus;
  readonly createdSlot?: number;
  readonly spentSlot?: number | null;
}

export type RequestStatus = "open" | "settled" | "cancelled" | "expired_refunded";

export interface RequestRecoveryDto {
  readonly vaultId: Hash28;
  readonly controller: string | RoleAuth;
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
  readonly cip113EscrowUtxo: Cip113CustodyUtxoDto | null;
  readonly createdSlot?: number;
  readonly resolvedSlot?: number | null;
  readonly resolvedTxId?: Hash32 | null;
  readonly rawDatumCbor?: HexString;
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
  readonly cip113EscrowUtxo: Cip113CustodyUtxoDto | null;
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
  readonly shareProfile: "cip68_default" | "cip113_programmable";
  readonly configUtxo: UtxoRefDto;
  readonly stateUtxo: UtxoRefDto | null;
  readonly metadata: VaultMetadataDto | null;
  readonly basis: BasisCursor;
}

/** External NAV basis discriminator for `POST /v1/internal/nav-snapshots`. */
export type NavBasisKind = "STRATEGY_NONCE" | "EPOCH_ID";

/** Authentication credentials for `CvsClient.publishNavSnapshot`. */
export interface PublishNavSnapshotAuth {
  readonly bearerToken?: string;
  readonly hmacSecret?: string;
  readonly keyId?: string;
  readonly timestampSec?: number;
  /** Optional canonical path override for HMAC signing (defaults to `"/v1/internal/nav-snapshots"`). */
  readonly canonicalPath?: string;
}

/** Marked external position breakdown item attached to an ingested NAV snapshot. */
export interface PublishNavSnapshotPosition {
  readonly slotId?: Hash32;
  readonly slotIndex: number;
  readonly protocolId: string;
  readonly positionType: string;
  readonly assetValue: DecimalString;
  readonly debtValue: DecimalString;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Strict valuation provenance accepted by `POST /v1/internal/nav-snapshots`. */
export type PublishNavProvenance = "pull_oracle" | "epoch_attested";

/** Request body for `POST /v1/internal/nav-snapshots`. */
export interface PublishNavSnapshotRequest {
  readonly vaultId: VaultId;
  readonly basisKind: NavBasisKind;
  readonly basisKey: string;
  readonly strategyNonce?: DecimalString;
  readonly asOfSlot: number;
  readonly validFrom: DecimalString;
  readonly validTo: DecimalString;
  readonly grossAssets: DecimalString;
  readonly totalLiabilities: DecimalString;
  readonly netEquity: DecimalString;
  readonly provenance: PublishNavProvenance;
  readonly envelopeCbor: HexString;
  readonly positions?: readonly PublishNavSnapshotPosition[];
  readonly dependsOnUtxos?: readonly OutRefString[];
}

/** Response body for `POST /v1/internal/nav-snapshots` (`201 Created` or `200 OK` on replay). */
export interface PublishNavSnapshotResponse {
  readonly id: number;
  readonly vaultId: VaultId;
  readonly basisKind: NavBasisKind;
  readonly basisKey: string;
  readonly asOfSlot: number;
  readonly deduplicated: boolean;
  readonly dependsOnUtxosCount: number;
  readonly createdAt: string;
}
