// Isolated CVS-3 Liqwid V2 qToken Adapter Domain Types & Typed Errors.
// Browser/edge-compatible ESM (no Node built-ins).

import {
  pdConstr,
  type Asset,
  type Hash28,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import type { Utxo } from "@cvs/tx";

/** Liqwid V2 `qToken`, `actionToken`, `stateToken`, and `paramsToken` all use empty asset name `""`. */
export const LIQWID_EMPTY_ASSET_NAME: HexString = "";

/** Liqwid V2 `Action` spend redeemer and `QToken` mint redeemer are both `Constr 0 []` (`d87980`). */
export const LIQWID_V2_UNIT_REDEEMER: PlutusData = pdConstr(0, []);

/**
 * Acyclic Liqwid V2 market parameterization shared by BOTH `liqwid_adapter` and `liqwid_valuation`.
 * Matches `liqwid/types.ak::LiqwidMarketConfig` 1-to-1.
 */
export interface LiqwidMarketConfig {
  readonly underlying: Asset;
  readonly qtokenPolicy: Hash28;
  readonly actionTokenPolicy: Hash28;
  readonly stateScript: Hash28;
  readonly stateTokenPolicy: Hash28;
  readonly paramsScript: Hash28;
  readonly paramsTokenPolicy: Hash28;
}

/**
 * Decoded Mainnet Liqwid V2 `MarketState` datum (`ListData`, length 11):
 * `[8] = last_batch_ms`, `[9] = [rate_num, rate_den]`, `[10] = min_ada`.
 */
export interface LiqwidMarketState {
  readonly lastBatchMs: bigint;
  readonly rateNum: bigint;
  readonly rateDen: bigint;
  readonly minAda: bigint;
}

/**
 * Decoded Mainnet Liqwid V2 `MarketParams` datum (`ListData`, length 36):
 * `[1] = minValue`, `[3] = maxBatchTime` (ms), `[20] = action_script` (28-byte ScriptHash).
 */
export interface LiqwidMarketParams {
  readonly minValue: bigint;
  readonly maxBatchMs: bigint;
  readonly actionScript: Hash28;
}

/**
 * Decoded Mainnet Liqwid V2 `Action` datum (`ListData`, length 2):
 * `[[cash_delta, q_delta, a, b, c], marker]`.
 */
export interface LiqwidActionDatum {
  readonly cashDelta: bigint;
  readonly qDelta: bigint;
  readonly a: bigint;
  readonly b: bigint;
  readonly c: bigint;
  readonly marker: bigint;
}

/** Authenticated on-chain snapshot of a Liqwid V2 market. */
export interface LiqwidMarketSnapshot {
  readonly config: LiqwidMarketConfig;
  readonly stateRef: OutputReference;
  readonly state: LiqwidMarketState;
  readonly paramsRef: OutputReference;
  readonly params: LiqwidMarketParams;
  readonly actionUtxos?: readonly Utxo[];
  /** `state.lastBatchMs + params.maxBatchMs` */
  readonly marketDeadlineMs: bigint;
}

/** Single script entry parsed from the official Liqwid v6 registry (`registry.json`). */
export interface LiqwidRegistryEntry {
  readonly name: string;
  readonly market?: string;
  readonly scriptHash: Hash28;
  readonly cborHex: HexString;
  readonly plutusVersion: 1 | 2 | 3;
  readonly outRef?: OutputReference;
  readonly wasDoubleCbor?: boolean;
}

/** Single-CBOR normalized & hash-verified Plutus V2 script from the Liqwid v6 registry. */
export interface LiqwidNormalizedScript {
  readonly name?: string;
  readonly scriptHash: Hash28;
  readonly cborHex: HexString;
  readonly sizeBytes: number;
  readonly wasDoubleCbor: boolean;
  readonly outRef?: OutputReference;
}

/**
 * Withdraw-zero redeemer for `liqwid_adapter` (`Constr 0 [vault_id, action_input_ref, action_output]`).
 * Matches `liqwid/types.ak::LiqwidAdapterRedeemer` 1-to-1.
 */
export interface LiqwidAdapterRedeemer {
  readonly vaultId: Hash28;
  readonly actionInputRef: OutputReference;
  readonly actionOutput: number;
}

/** Actionable plan for unwinding a vault's Liqwid `qToken` position under `MarketParams.minValue`. */
export type LiqwidFullUnwindPlan =
  | {
      readonly strategy: "direct";
      readonly actionUtxo: Utxo;
      readonly qBurned: bigint;
      readonly returnedAssets: bigint;
      readonly remainingActionUnderlying: bigint;
    }
  | {
      readonly strategy: "top-up-then-unwind";
      readonly actionUtxo: Utxo;
      readonly qBurned: bigint;
      readonly returnedAssets: bigint;
      readonly minValue: bigint;
      readonly availableHeadroom: bigint;
      readonly requiredTopUp: bigint;
      readonly maxSingleStepQBurn: bigint;
      readonly maxSingleStepReturn: bigint;
    }
  | {
      readonly strategy: "partial-unwind";
      readonly actionUtxo: Utxo;
      readonly requestedQBurn: bigint;
      readonly requestedReturn: bigint;
      readonly executableQBurn: bigint;
      readonly executableReturn: bigint;
      readonly remainingQHeld: bigint;
      readonly remainingActionUnderlying: bigint;
      readonly minValue: bigint;
    };

/** Thrown when no Liqwid `Action` UTxO has sufficient liquidity above `minValue` for a redeem. */
export class LiqwidInsufficientLiquidityError extends Error {
  readonly requestedAmount: bigint;
  readonly minValue: bigint;
  readonly maxAvailableHeadroom: bigint;
  readonly actionUtxoCount: number;
  readonly underlying: Asset;

  constructor(details: {
    readonly requestedAmount: bigint;
    readonly minValue: bigint;
    readonly maxAvailableHeadroom: bigint;
    readonly actionUtxoCount: number;
    readonly underlying: Asset;
    readonly message?: string;
  }) {
    super(
      details.message ??
        `Insufficient Liqwid Action UTxO liquidity: requested ${details.requestedAmount}, ` +
          `max headroom above minValue (${details.minValue}) is ${details.maxAvailableHeadroom} ` +
          `across ${details.actionUtxoCount} Action UTxO(s)`,
    );
    this.name = "LiqwidInsufficientLiquidityError";
    this.requestedAmount = details.requestedAmount;
    this.minValue = details.minValue;
    this.maxAvailableHeadroom = details.maxAvailableHeadroom;
    this.actionUtxoCount = details.actionUtxoCount;
    this.underlying = details.underlying;
  }
}

/** Thrown fail-closed when a Liqwid registry script fails CBOR normalization or `hashPlutusV2Script` verification. */
export class LiqwidRegistryVerificationError extends Error {
  readonly entryName: string;
  readonly expectedHash?: Hash28;
  readonly computedHash?: Hash28;

  constructor(
    message: string,
    details: {
      readonly entryName: string;
      readonly expectedHash?: Hash28;
      readonly computedHash?: Hash28;
    },
  ) {
    super(message);
    this.name = "LiqwidRegistryVerificationError";
    this.entryName = details.entryName;
    this.expectedHash = details.expectedHash;
    this.computedHash = details.computedHash;
  }
}

/** Thrown when a Liqwid V2 on-chain datum (`MarketState`, `MarketParams`, `Action`) violates expected wire shape. */
export class LiqwidDatumError extends Error {
  readonly datumKind: "MarketState" | "MarketParams" | "Action" | "MarketConfig" | "AdapterRedeemer";
  readonly reason: string;

  constructor(
    datumKind: "MarketState" | "MarketParams" | "Action" | "MarketConfig" | "AdapterRedeemer",
    reason: string,
  ) {
    super(`Invalid Liqwid ${datumKind} datum: ${reason}`);
    this.name = "LiqwidDatumError";
    this.datumKind = datumKind;
    this.reason = reason;
  }
}
