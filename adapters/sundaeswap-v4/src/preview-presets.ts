// Preview testnet preset configurations for `@cvs/adapter-sundaeswap-v4`.
// Strictly for Cardano Preview testing and examples — production deployments must supply network-specific configs.
// Browser/edge-compatible ESM (no Node built-ins).

import type { SundaeV4Config, SundaeV4PoolConfig } from "./types.ts";

export interface SundaeV4PreviewMarketPreset {
  readonly adapterConfig: SundaeV4Config;
  readonly poolBaseConfig: Omit<SundaeV4PoolConfig, "adapterHash">;
}

/**
 * Cardano Preview testnet presets for SundaeSwap V4 markets.
 * Verified against `test/fixtures/preview-v4-usdr.json`.
 */
export const SUNDAESWAP_V4_PREVIEW_PRESETS: {
  readonly usdrAda: SundaeV4PreviewMarketPreset;
} = {
  usdrAda: {
    /**
     * Real Cardano Preview SundaeSwap V4 ADA/USDr adapter configuration
     * verified against `test/fixtures/preview-v4-usdr.json`.
     */
    adapterConfig: {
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
    },

    /**
     * Real Cardano Preview SundaeSwap V4 ADA/USDr CLMM pool parameters (minus `adapterHash`,
     * which is filled after parameterizing `sundaeswap_v4_adapter` for a target `managed_logic`).
     */
    poolBaseConfig: {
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
    },
  },
};
