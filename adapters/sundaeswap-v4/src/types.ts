// Domain types & Preview protocol constants for the isolated CVS-3 SundaeSwap V4
// Tier-2 `PositionSlot` reference adapter (`@cvs/adapter-sundaeswap-v4`).
// STRICT: Zero Node globals, zero WASM.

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

/** CIP-68 reference-token prefix used by SundaeSwap V4 Pool NFTs (`000de140` + 28B `poolId`). */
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

/**
 * Real Cardano Preview SundaeSwap V4 ADA/USDr adapter configuration
 * verified against `v4-usdr-preview.json`.
 */
export const PREVIEW_USDR_V4_ADAPTER_CONFIG: SundaeV4Config = {
  underlying: { kind: "Ada" },
  targetPolicy: "45df5f274b8950b512b08d10656864958659c4ecf3ffad092ef63024",
  targetName: "55534472",
  orderScript: "8a7ecdafb3605ddf761751b391c20482b7ef42ca01575d135d484c2b",
  basicOrderScript: "4859acf5f46a50f383d16323a3c7eacf502ba732aa8874a7d3b7783e",
  feeConstraintScript: "d7d1c09deb8bc8e15baae7895e57e86ab6d0cb10e2faaa6d96cd691b",
  basicOrderConfigName: "0056667008c14652ef9039690587c17fa70546e3ccd62ec63ec750cfd72969ab",
  maxScooperFee: 1_280_000n,
  minOrderDeposit: 2_000_000n,
  maxOrderLifetimeMs: 86_400_000n,
};

/**
 * Real Cardano Preview SundaeSwap V4 ADA/USDr CLMM pool parameters (minus `adapterHash`,
 * which is filled after parameterizing `sundaeswap_v4_adapter` for a target `managed_logic`).
 */
export const PREVIEW_USDR_V4_POOL_BASE_CONFIG: Omit<SundaeV4PoolConfig, "adapterHash"> = {
  poolScript: "f577d24cfa393efdb85482554acbdd5082f99acba9c17eab916cf87a",
  poolPolicy: "b8a18e251b3e5078c04203f1a9af52408064c5d3a4256cfcfe3f67dd",
  poolId: "edf8c9ca83ca65110a1be6050e552685fe21f71a6637c3d3e2dd0a17",
  underlying: { kind: "Ada" },
  targetPolicy: "45df5f274b8950b512b08d10656864958659c4ecf3ffad092ef63024",
  targetName: "55534472",
  bandModule: "1ecfe94638a3c110140b2f2d71bb69077c7ebc832ca5e78dc69185f9",
  feeModule: "3476acd8250d1e0b9e83e6fc02e99d3355ff3c4184783cb9f529c4a4",
  fairnessModule: "6249a5a912a76d63f9b7de33eb22d80b22cb61b42b15881aeeebc691",
  bandConfigHash: "f27c287ad66542b0245da1ced4085f0edfe3a841a2a2b4c3ed56b9268863f30f",
  feeConfigHash: "eb6bb8b0bf94e9d1bfa3870659f3082e15e247eaf9b3eb586d4492285d33d55f",
  bandLo: 62_944_419_927_425n,
  bandHi: 281_496_003_524_029n,
  bandScale: 100_000_000_000_000n,
  feeBps: 100n,
  maxQuoteWindowMs: 300_000n,
  orderScript: "8a7ecdafb3605ddf761751b391c20482b7ef42ca01575d135d484c2b",
};
