// Domain types & protocol constants for the isolated CVS-3 SundaeSwap V4
// Tier-2 `PositionSlot` reference adapter (`@cvs/adapter-sundaeswap-v4`).
// Browser/edge-compatible ESM (no Node built-ins).

import {
  pdConstr,
  type Asset,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";

/** SundaeSwap V4 `order.spend` Cancel redeemer: `Constr 0 []` (reversed from SundaeSwap V3!). */
export const SUNDAE_V4_CANCEL_REDEEMER: PlutusData = pdConstr(0, []);

/** Canonical unit redeemer `Constr 0 []` used for `sundaeswap_v4_adapter` `mint` and `spend` delegation. */
export const SUNDAE_V4_UNIT_REDEEMER: PlutusData = pdConstr(0, []);

/** CIP-68 (222) user NFT prefix used by SundaeSwap V4 Pool NFTs (`000de140` + 28B `poolId`). */
export const SUNDAE_V4_POOL_NFT_PREFIX: HexString = "000de140";

/** Direction enum for `SundaeV4SlotState`. */
export type SundaeV4OrderDirection = "Buy" | "Sell";

/**
 * Acyclic SundaeSwap V4 order-adapter configuration.
 * NEVER takes a vault's `vaultId` so one deployed reference script serves every CVS-3
 * `ManagedVault` trading `(underlying, targetPolicy.targetName)` through SundaeSwap V4.
 */
export interface SundaeV4Config {
  readonly underlying: Asset;
  readonly targetPolicy: Hash28;
  readonly targetName: HexString;
  readonly orderScript: Hash28;
  readonly basicOrderScript: Hash28;
  readonly feeConstraintScript: Hash28;
  readonly basicOrderConfigName: Hash32;
  readonly maxScooperFee: bigint;
  readonly minOrderDeposit: bigint;
  readonly maxOrderLifetimeMs: bigint;
}

/**
 * Acyclic SundaeSwap V4 single-band CLMM pool valuation configuration.
 * Parameterizes `sundaeswap_v4_valuation` for deterministic Mode 1 `AssetPrice` and `PortfolioNAV`.
 */
export interface SundaeV4PoolConfig {
  readonly poolScript: Hash28;
  readonly poolPolicy: Hash28;
  readonly poolId: Hash28;
  readonly underlying: Asset;
  readonly targetPolicy: Hash28;
  readonly targetName: HexString;
  readonly bandModule: Hash28;
  readonly feeModule: Hash28;
  readonly fairnessModule: Hash28;
  readonly bandConfigHash: Hash32;
  readonly feeConfigHash: Hash32;
  readonly bandLo: bigint;
  readonly bandHi: bigint;
  readonly bandScale: bigint;
  readonly feeBps: bigint;
  readonly maxQuoteWindowMs: bigint;
  readonly orderScript: Hash28;
  readonly adapterHash: Hash28;
}

/**
 * Adapter-private state embedded inside normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5 / `#6.126`).
 */
export interface SundaeV4SlotState {
  readonly direction: SundaeV4OrderDirection;
  readonly offeredQty: bigint;
  readonly minOutQty: bigint;
  readonly orderDeposit: bigint;
  readonly scooperFee: bigint;
  readonly deadlinePosixMs: bigint;
}

/** Withdraw-zero redeemer for `sundaeswap_v4_adapter`. */
export interface SundaeV4AdapterRedeemer {
  readonly vaultId: Hash28;
  readonly sourceInputRef: OutputReference | null;
  readonly orderOutput: number | null;
}

/** Decoded SundaeSwap V4 `BasicOrder` carrying a CVS-3 `PositionSlotDatum` destination. */
export interface DecodedSundaeV4BasicOrder {
  readonly ownerScript: Hash28;
  readonly destScript: Hash28;
  readonly vaultId: Hash28;
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly slotState: SundaeV4SlotState;
  readonly fee: bigint;
  readonly maxFee: bigint;
  readonly configName: Hash32;
  readonly basicOrderScript: Hash28;
  readonly feeConstraintScript: Hash28;
  readonly offeredAsset: Asset;
  readonly offeredQty: bigint;
  readonly minOutAsset: Asset;
  readonly minOutQty: bigint;
}

/** Decoded SundaeSwap V4 `Pool` datum (`Constr 0`, 9 fields). */
export interface SundaeV4PoolDatum {
  readonly balances: readonly { readonly asset: Asset; readonly amount: bigint }[];
  readonly totalLp: bigint;
  readonly circulatingLp: bigint;
  readonly premintedLp: bigint;
  readonly id: Hash28;
  readonly actions: readonly {
    readonly actionTag: bigint;
    readonly enabled: boolean;
    readonly modules: readonly Hash28[];
  }[];
  readonly modules: readonly {
    readonly moduleHash: Hash28;
    readonly commitment: HexString;
  }[];
  readonly minimumAda: bigint;
}

/** Evidence supplied inside `ValuationEnvelope.evidence` for `sundaeswap_v4_valuation`. */
export interface SundaeV4ValuationEvidence {
  readonly poolRef: OutputReference;
  readonly clmmCounter: bigint;
}
