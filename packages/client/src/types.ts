// Browser/Edge-safe OpenAPI v1 DTOs for `@cvs/indexer` (CVS-ECOSYSTEM §6.3),
// grounded directly on the generated `specs/openapi/cvs-api-v1.yaml` types.
// STRICT: Zero Node globals, zero WASM.

import type { Hash28 } from "@cvs/core";
import type { components, operations, paths } from "./openapi.generated.ts";

export type {
  components as OpenApiComponents,
  operations as OpenApiOperations,
  paths as OpenApiPaths,
};

type OpenApiSchemas = components["schemas"];

/** Recursively mark object properties and array elements `readonly`. */
export type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/** Canonical base-10 integer string for 128-bit unsigned (`uqty`) or signed (`sqty`) quantities. */
export type DecimalString = OpenApiSchemas["DecimalString"];

/** Canonical Cardano output reference string: `"<64-char lowercase txId>#<outputIndex>"`. */
export type OutRefString = OpenApiSchemas["OutRefString"];

/** 28-byte (56-char lowercase hex) vault minting policy ID. */
export type VaultId = Hash28;

/** Coherent atomic chain/vault state basis cursor (CVS-ECOSYSTEM §6.3). */
export type BasisCursor = DeepReadonly<OpenApiSchemas["BasisCursor"]>;

/** Optimistic concurrency precondition: all 6 `BasisCursor` fields are individually optional. */
export type ExpectedBasis = DeepReadonly<OpenApiSchemas["ExpectedBasis"]>;

/** Normative HTTP `409 Conflict` body when `expectedBasis` diverges from live state. */
export type BasisMismatchErrorBody = DeepReadonly<OpenApiSchemas["BasisMismatchError"]>;

/** Indexed chain tip cursor returned on paginated list responses. */
export type TipCursor = DeepReadonly<OpenApiSchemas["TipCursor"]>;

/** Cursor-paginated list response envelope (CVS-ECOSYSTEM §6.3). */
export interface PaginatedResponse<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly tip: TipCursor;
}

/** `GET /v1/health/live` response. */
export type HealthLiveResponse = DeepReadonly<OpenApiSchemas["HealthLiveResponse"]>;

/** `GET /v1/health/ready` response. */
export type HealthReadyResponse = Omit<
  DeepReadonly<OpenApiSchemas["HealthReadyResponse"]>,
  "status"
> & {
  readonly status: "ok" | "not_ready" | (string & {});
};

export type ChainTipDto = DeepReadonly<OpenApiSchemas["ChainTip"]>;

export type IndexedTipDto = DeepReadonly<OpenApiSchemas["IndexedTip"]>;

/** `GET /v1/status` response. */
export type IndexerStatusDto = Omit<
  DeepReadonly<OpenApiSchemas["IndexerStatus"]>,
  "wireVersion"
> & {
  readonly wireVersion: "CVS-WIRE-3" | (string & {});
};

export type VaultProfileFilter = OpenApiSchemas["VaultProfileFilter"];

export type VaultStatus = OpenApiSchemas["VaultStatus"];

export type VaultHealthFilter = OpenApiSchemas["VaultHealthFilter"];

export type ExecutionModeName = OpenApiSchemas["ExecutionModeName"];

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
export type HealthStateDto = DeepReadonly<OpenApiSchemas["HealthState"]>;

/** JSON DTO for `@cvs/core` `PauseState`. */
export type PauseStateDto = DeepReadonly<OpenApiSchemas["PauseState"]>;

/** JSON DTO for `@cvs/core` `FeeState`. */
export type FeeStateDto = DeepReadonly<OpenApiSchemas["FeeState"]>;

/** JSON DTO for `@cvs/core` `AccountingProfile`. */
export type AccountingProfileDto = DeepReadonly<OpenApiSchemas["AccountingProfile"]>;

/** JSON DTO for `@cvs/core` `ManagedState` core valuation fields. */
export type ManagedStateDto = DeepReadonly<OpenApiSchemas["ManagedState"]>;

/** JSON DTO for `@cvs/core` `EpochState` phase and optional telemetry. */
export type EpochStateDto = DeepReadonly<OpenApiSchemas["EpochState"]>;

/** Summary row returned by `GET /v1/vaults`. */
export type VaultSummaryDto = DeepReadonly<OpenApiSchemas["VaultSummary"]>;

export type MetadataStatus = OpenApiSchemas["MetadataStatus"];

/** Core vault identity and lifecycle metadata (`vaults` row, CVS-ECOSYSTEM §6.2–§6.3). */
export type VaultMetaDto = DeepReadonly<OpenApiSchemas["VaultMeta"]>;

/** Vault configuration snapshot (`vault_configs` row, CVS-ECOSYSTEM §6.2–§6.3). */
export type VaultConfigDto = DeepReadonly<OpenApiSchemas["VaultConfig"]>;

/** Live vault state snapshot (`vault_states` row, CVS-ECOSYSTEM §6.2–§6.3). */
export type VaultStateDto = DeepReadonly<OpenApiSchemas["VaultState"]>;

/** CIP-68 / CIP-25 vault metadata (`metadata_cip68` row, CVS-ECOSYSTEM §6.2–§6.3). */
export type VaultMetadataDto = DeepReadonly<OpenApiSchemas["VaultMetadata"]>;

/**
 * Coherent nested vault snapshot embedded inside `VaultReadResponse.snapshot` (§6.3.1),
 * sharing the exact nested structure as `GET /v1/vaults/{vaultId}`.
 */
export type VaultSnapshotDto = DeepReadonly<OpenApiSchemas["VaultSnapshot"]>;

/**
 * Coherent single-block 6-key envelope returned by `GET /v1/vaults/{vaultId}` (§6.3):
 * `{ basis, vault, config, state, metadata, nav }`.
 */
export type VaultDetailResponse = DeepReadonly<OpenApiSchemas["VaultDetailResponse"]>;

export type NavProvenance = OpenApiSchemas["NavProvenance"];

export type NavStalenessDto = DeepReadonly<OpenApiSchemas["NavStaleness"]>;

export type NavSharePriceDto = DeepReadonly<OpenApiSchemas["NavSharePrice"]>;

export type NavTotalsDto = DeepReadonly<OpenApiSchemas["NavTotals"]>;

export type NavPositionDto = DeepReadonly<OpenApiSchemas["NavPosition"]>;

/** Detailed NAV & valuation report returned by `GET /v1/vaults/{vaultId}/nav` (§6.3.2). */
export type VaultNavReportDto = DeepReadonly<OpenApiSchemas["VaultNavReport"]>;

export type QuoteOp = OpenApiSchemas["QuoteOp"];

export type SyncPreviewOp = Extract<
  QuoteOp,
  "previewDeposit" | "previewMint" | "previewWithdraw" | "previewRedeem"
>;

export type VaultReadInclude = OpenApiSchemas["VaultReadInclude"];

export type VaultReadQuoteRequest = DeepReadonly<OpenApiSchemas["QuoteRequestItem"]>;

/** Request body for `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export type VaultReadRequest = DeepReadonly<OpenApiSchemas["VaultReadRequest"]>;

export type VaultReadQuoteItem = DeepReadonly<OpenApiSchemas["QuoteResponseItem"]>;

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

// Compile-time guard (zero runtime emit): SyncQuoteItem must remain assignable to OpenAPI's QuoteResponseItem
type _AssertAssignable<T extends VaultReadQuoteItem> = T;
export type _SyncQuoteOpenApiParity = _AssertAssignable<SyncQuoteItem>;

export type DecomposedExitLimitDto = DeepReadonly<OpenApiSchemas["DecomposedExitLimit"]>;

/** Separated entry & exit limits returned by `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export type VaultMaxLimitsDto = DeepReadonly<OpenApiSchemas["VaultMaxLimits"]>;

/** Holder balance, implied NAV, and open async state returned by `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export type VaultOwnershipDto = DeepReadonly<OpenApiSchemas["VaultOwnership"]>;

/** Ready-to-build UTxO reference descriptor for transaction builders and discovery (§6.3). */
export type UtxoRefDto = DeepReadonly<OpenApiSchemas["UtxoRef"]>;

/** Ready-to-build UTxO & reference script context returned by `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export type VaultContextDto = DeepReadonly<OpenApiSchemas["VaultContext"]>;

/** Response body for `POST /v1/vaults/{vaultId}/read` (§6.3.1). */
export type VaultReadResponse = DeepReadonly<OpenApiSchemas["VaultReadResponse"]>;

export type Cip113CustodyRole = OpenApiSchemas["Cip113CustodyRole"];
export type Cip113CustodyStatus = OpenApiSchemas["Cip113CustodyStatus"];

/** Paired CIP-113 companion custody or escrow UTxO (`cip113_custody_utxos`, CVS-ECOSYSTEM §6.2). */
export type Cip113CustodyUtxoDto = DeepReadonly<OpenApiSchemas["Cip113CustodyUtxo"]>;

export type RequestStatus = OpenApiSchemas["RequestStatus"];

export type RequestRecoveryDto = DeepReadonly<OpenApiSchemas["RequestRecoveryHeader"]>;

export type RequestBodyDto = DeepReadonly<OpenApiSchemas["RequestBody"]>;

/** Async request item returned by `GET /v1/vaults/{vaultId}/requests` (§6.3). */
export type RequestDto = DeepReadonly<OpenApiSchemas["RequestItem"]>;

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

export type ClaimStatus = OpenApiSchemas["ClaimStatus"];

/** Async claim item returned by `GET /v1/vaults/{vaultId}/claims` (§6.3). */
export type ClaimDto = DeepReadonly<OpenApiSchemas["ClaimItem"]>;

/** Query parameters for `GET /v1/vaults/{vaultId}/claims`. */
export interface ListClaimsParams {
  readonly status?: ClaimStatus;
  readonly receiver?: string;
  readonly requestRef?: OutRefString;
  readonly cursor?: string;
  readonly limit?: number;
}

/** `GET /v1/discover?share={policy}.{assetName}` response (§6.3). */
export type DiscoverVaultDto = DeepReadonly<OpenApiSchemas["DiscoverVaultResponse"]>;

/** External NAV basis discriminator for `POST /v1/internal/nav-snapshots`. */
export type NavBasisKind = OpenApiSchemas["NavBasisKind"];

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
export type PublishNavSnapshotPosition = DeepReadonly<OpenApiSchemas["PublishNavSnapshotPosition"]>;

/** Strict valuation provenance accepted by `POST /v1/internal/nav-snapshots`. */
export type PublishNavProvenance = OpenApiSchemas["PublishNavSnapshotRequest"]["provenance"];

/** Request body for `POST /v1/internal/nav-snapshots`. */
export type PublishNavSnapshotRequest = DeepReadonly<OpenApiSchemas["PublishNavSnapshotRequest"]>;

/** Response body for `POST /v1/internal/nav-snapshots` (`201 Created` or `200 OK` on replay). */
export type PublishNavSnapshotResponse = DeepReadonly<OpenApiSchemas["PublishNavSnapshotResponse"]>;
