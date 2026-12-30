// Liqwid V2 Action UTxO Liquidity Selection & Full-Unwind Planner (`MarketParams.minValue` safe).
// Browser/edge-compatible ESM (no Node built-ins).

import { compareOutRef, type Asset } from "@cvs/core";
import { assertHex28 } from "@cvs/schemas";
import { assetKey, type Utxo, type Value } from "@cvs/tx";
import {
  calcUnderlyingForRedeem,
  decodeLiqwidActionDatum,
  normalizeLiqwidMarketConfig,
} from "./datums.ts";
import {
  LIQWID_EMPTY_ASSET_NAME,
  LiqwidInsufficientLiquidityError,
  type LiqwidFullUnwindPlan,
  type LiqwidMarketConfig,
  type LiqwidMarketParams,
  type LiqwidMarketState,
} from "./types.ts";

/** Case-insensitive asset quantity lookup on a Cardano `Value`. */
export function assetQuantityOf(val: Value, asset: Asset): bigint {
  if (asset.kind === "Ada") return val.lovelace;
  const target = assetKey(asset.policy, asset.name).toLowerCase();
  let sum = 0n;
  for (const [k, q] of Object.entries(val.assets)) {
    if (k.toLowerCase() === target) sum += q;
  }
  return sum;
}

function filterActionUtxosByPolicy(
  utxos: readonly Utxo[],
  config: LiqwidMarketConfig,
  expectedActionScript?: string,
): Utxo[] {
  const normConfig = normalizeLiqwidMarketConfig(config);
  const actionScriptLower =
    expectedActionScript !== undefined
      ? assertHex28(expectedActionScript, "marketParams.actionScript")
      : undefined;
  const actionTokenAsset: Asset = {
    kind: "NativeAsset",
    policy: normConfig.actionTokenPolicy,
    name: LIQWID_EMPTY_ASSET_NAME,
  };
  return utxos.filter((utxo) => {
    if (utxo.address.paymentCredential.type !== "Script") return false;
    if (
      actionScriptLower !== undefined &&
      utxo.address.paymentCredential.hash.toLowerCase() !== actionScriptLower
    ) {
      return false;
    }
    if (assetQuantityOf(utxo.value, actionTokenAsset) < 1n) return false;
    if (utxo.datum === null) return false;
    try {
      decodeLiqwidActionDatum(utxo.datum);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Filter candidate UTxOs to authentic Liqwid `Action` UTxOs at `Script(marketParams.actionScript)`
 * holding `>= 1` unit of `(config.actionTokenPolicy, "")` with a decodable inline `Action` datum.
 * Defends off-chain selection against decoy/dust UTxOs sent to `actionScript`.
 */
export function filterValidActionUtxos(
  utxos: readonly Utxo[],
  config: LiqwidMarketConfig,
  marketParams: LiqwidMarketParams,
): Utxo[] {
  return filterActionUtxosByPolicy(utxos, config, marketParams.actionScript);
}

/**
 * Select a continuing Liqwid `Action` UTxO that can satisfy redeeming `amount` of `underlying`
 * while preserving `balance - amount >= minValue`.
 * Deterministically picks the UTxO with the largest underlying balance (tie-break by OutRef).
 * When `marketConfig` (and optionally `marketParams`) is provided, decoy UTxOs missing the
 * Action authentication token, script credential, or decodable Action datum are excluded first.
 * Throws `LiqwidInsufficientLiquidityError` if no single Action UTxO has sufficient headroom.
 */
export function selectActionUtxoForRedeem(
  actionUtxos: readonly Utxo[],
  underlying: Asset,
  amount: bigint,
  minValue: bigint,
  marketConfig?: LiqwidMarketConfig,
  marketParams?: LiqwidMarketParams,
): Utxo {
  if (amount <= 0n) {
    throw new Error(`selectActionUtxoForRedeem: amount must be > 0 (got ${amount})`);
  }
  if (minValue < 0n) {
    throw new Error(`selectActionUtxoForRedeem: minValue must be >= 0 (got ${minValue})`);
  }

  const candidates = marketConfig
    ? filterActionUtxosByPolicy(actionUtxos, marketConfig, marketParams?.actionScript)
    : actionUtxos;

  let maxAvailableHeadroom = 0n;
  const eligible: { readonly utxo: Utxo; readonly balance: bigint }[] = [];

  for (const utxo of candidates) {
    const balance = assetQuantityOf(utxo.value, underlying);
    const headroom = balance > minValue ? balance - minValue : 0n;
    if (headroom > maxAvailableHeadroom) maxAvailableHeadroom = headroom;
    if (balance - amount >= minValue) eligible.push({ utxo, balance });
  }

  if (eligible.length === 0) {
    throw new LiqwidInsufficientLiquidityError({
      requestedAmount: amount,
      minValue,
      maxAvailableHeadroom,
      actionUtxoCount: candidates.length,
      underlying,
    });
  }

  eligible.sort((a, b) => {
    if (a.balance !== b.balance) return b.balance > a.balance ? 1 : -1;
    return compareOutRef(a.utxo.ref, b.utxo.ref);
  });
  return eligible[0]!.utxo;
}

export interface PlanLiqwidFullUnwindParams {
  readonly qHeld: bigint;
  readonly marketState: LiqwidMarketState;
  readonly marketParams: LiqwidMarketParams;
  readonly underlying: Asset;
  readonly actionUtxos: readonly Utxo[];
  /** Optional market config to pre-filter decoy UTxOs before selection/planning. */
  readonly marketConfig?: LiqwidMarketConfig;
  /** When true and `minValue` blocks a full single-step redeem, emit a partial-unwind plan when headroom > 0. */
  readonly preferPartial?: boolean;
}

/**
 * Plan a full unwind of `qHeld` qTokens under Liqwid's `MarketParams.minValue` Action floor:
 * - `"direct"` when an Action UTxO has sufficient headroom above `minValue`.
 * - `"partial-unwind"` (when `preferPartial: true` and headroom > 0) for the exact minimum qToken burn achieving max single-step return.
 * - `"top-up-then-unwind"` with the exact `requiredTopUp` needed before full redeem.
 */
export function planLiqwidFullUnwind(params: PlanLiqwidFullUnwindParams): LiqwidFullUnwindPlan {
  const { qHeld, marketState, marketParams, underlying } = params;
  if (qHeld <= 0n) {
    throw new Error(`planLiqwidFullUnwind: qHeld must be > 0 (got ${qHeld})`);
  }
  if (marketParams.minValue < 0n) {
    throw new Error(`planLiqwidFullUnwind: minValue must be >= 0 (got ${marketParams.minValue})`);
  }
  const actionUtxos = params.marketConfig
    ? filterValidActionUtxos(params.actionUtxos, params.marketConfig, marketParams)
    : params.actionUtxos;

  const returnedAssets = calcUnderlyingForRedeem(qHeld, marketState.rateNum, marketState.rateDen);
  if (returnedAssets <= 0n) {
    throw new LiqwidInsufficientLiquidityError({
      requestedAmount: 0n,
      minValue: marketParams.minValue,
      maxAvailableHeadroom: 0n,
      actionUtxoCount: actionUtxos.length,
      underlying,
      message: `planLiqwidFullUnwind: qHeld (${qHeld}) redeems to 0 underlying at rate ${marketState.rateNum}/${marketState.rateDen}`,
    });
  }
  if (actionUtxos.length === 0) {
    throw new LiqwidInsufficientLiquidityError({
      requestedAmount: returnedAssets,
      minValue: marketParams.minValue,
      maxAvailableHeadroom: 0n,
      actionUtxoCount: 0,
      underlying,
    });
  }

  try {
    const actionUtxo = selectActionUtxoForRedeem(
      actionUtxos,
      underlying,
      returnedAssets,
      marketParams.minValue,
    );
    const balance = assetQuantityOf(actionUtxo.value, underlying);
    return {
      strategy: "direct",
      actionUtxo,
      qBurned: qHeld,
      returnedAssets,
      remainingActionUnderlying: balance - returnedAssets,
    };
  } catch (err) {
    if (!(err instanceof LiqwidInsufficientLiquidityError)) throw err;
  }

  const ranked = actionUtxos
    .map((utxo) => ({ utxo, balance: assetQuantityOf(utxo.value, underlying) }))
    .sort((a, b) => {
      if (a.balance !== b.balance) return b.balance > a.balance ? 1 : -1;
      return compareOutRef(a.utxo.ref, b.utxo.ref);
    });
  const best = ranked[0]!;
  const availableHeadroom =
    best.balance > marketParams.minValue ? best.balance - marketParams.minValue : 0n;
  const maxQFromHeadroom =
    availableHeadroom > 0n
      ? ((availableHeadroom + 1n) * marketState.rateDen - 1n) / marketState.rateNum
      : 0n;
  const cappedQ = maxQFromHeadroom < qHeld ? maxQFromHeadroom : qHeld;
  const maxSingleStepReturn =
    cappedQ > 0n
      ? calcUnderlyingForRedeem(cappedQ, marketState.rateNum, marketState.rateDen)
      : 0n;
  const maxSingleStepQBurn =
    maxSingleStepReturn > 0n
      ? (maxSingleStepReturn * marketState.rateDen + marketState.rateNum - 1n) /
        marketState.rateNum
      : 0n;

  if (params.preferPartial && maxSingleStepQBurn > 0n && maxSingleStepReturn > 0n) {
    return {
      strategy: "partial-unwind",
      actionUtxo: best.utxo,
      requestedQBurn: qHeld,
      requestedReturn: returnedAssets,
      executableQBurn: maxSingleStepQBurn,
      executableReturn: maxSingleStepReturn,
      remainingQHeld: qHeld - maxSingleStepQBurn,
      remainingActionUnderlying: best.balance - maxSingleStepReturn,
      minValue: marketParams.minValue,
    };
  }

  return {
    strategy: "top-up-then-unwind",
    actionUtxo: best.utxo,
    qBurned: qHeld,
    returnedAssets,
    minValue: marketParams.minValue,
    availableHeadroom,
    requiredTopUp: marketParams.minValue + returnedAssets - best.balance,
    maxSingleStepQBurn,
    maxSingleStepReturn,
  };
}
