// Liqwid V2 Atomic Allocate & Unwind TxPlan Builders composing over `@cvs/tx`.
// Browser/edge-compatible ESM (no Node built-ins).

import { validPosixMs, type Asset, type Hash28, type OutputReference } from "@cvs/core";
import {
  addAssetToValue,
  assetKey,
  buildAllocateTx,
  buildUnwindTx,
  type ManagedCommonParams,
  type PlannedOutput,
  type TxPlan,
  type Utxo,
} from "@cvs/tx";
import {
  applyActionDelta,
  calcQTokensForSupply,
  calcUnderlyingForRedeem,
  decodeLiqwidActionDatum,
  encodeLiqwidActionDatum,
  encodeLiqwidAdapterRedeemer,
  normalizeLiqwidMarketConfig,
} from "./datums.ts";
import { assetQuantityOf, filterValidActionUtxos, selectActionUtxoForRedeem } from "./liquidity.ts";
import {
  LIQWID_EMPTY_ASSET_NAME,
  LIQWID_V2_UNIT_REDEEMER,
  type LiqwidActionDatum,
  type LiqwidMarketConfig,
  type LiqwidMarketParams,
  type LiqwidMarketState,
} from "./types.ts";

export {
  filterValidActionUtxos,
  planLiqwidFullUnwind,
  selectActionUtxoForRedeem,
  type PlanLiqwidFullUnwindParams,
} from "./liquidity.ts";
export {
  buildLiqwidMode1ValuationEnvelope,
  type BuildLiqwidValuationEnvelopeParams,
  type LiqwidAssetPriceClaimInput,
  type LiqwidPortfolioNavClaimInput,
  type LiqwidPriceQuery,
  type LiqwidValuationClaimSpec,
} from "./valuation.ts";

function assetsMatch(a: Asset, b: Asset): boolean {
  if (a.kind === "Ada" && b.kind === "Ada") return true;
  if (a.kind === "NativeAsset" && b.kind === "NativeAsset") {
    return (
      a.policy.toLowerCase() === b.policy.toLowerCase() &&
      a.name.toLowerCase() === b.name.toLowerCase()
    );
  }
  return false;
}

function assertActionUtxoValid(
  actionUtxo: Utxo,
  config: LiqwidMarketConfig,
  marketParams: LiqwidMarketParams,
  label: string,
): LiqwidActionDatum {
  if (
    actionUtxo.address.paymentCredential.type !== "Script" ||
    actionUtxo.address.paymentCredential.hash.toLowerCase() !==
      marketParams.actionScript.toLowerCase()
  ) {
    throw new Error(
      `${label}: Action UTxO payment credential does not match MarketParams.actionScript (${marketParams.actionScript})`,
    );
  }
  const actionTokenAsset: Asset = {
    kind: "NativeAsset",
    policy: config.actionTokenPolicy,
    name: LIQWID_EMPTY_ASSET_NAME,
  };
  if (assetQuantityOf(actionUtxo.value, actionTokenAsset) < 1n) {
    throw new Error(
      `${label}: Action UTxO is missing authentication token (${config.actionTokenPolicy}.)`,
    );
  }
  if (actionUtxo.datum === null) {
    throw new Error(`${label}: Action UTxO must carry an inline Liqwid Action datum`);
  }
  return decodeLiqwidActionDatum(actionUtxo.datum);
}

function capValidityUpper(
  txLower: bigint | undefined,
  txUpper: bigint | undefined,
  marketState: LiqwidMarketState,
  marketParams: LiqwidMarketParams,
  label: string,
): bigint {
  if (!validPosixMs(marketState.lastBatchMs)) {
    throw new Error(
      `${label}: marketState.lastBatchMs out of posix_ms bounds (${marketState.lastBatchMs})`,
    );
  }
  if (marketParams.maxBatchMs <= 0n) {
    throw new Error(
      `${label}: marketParams.maxBatchMs must be > 0 (got ${marketParams.maxBatchMs})`,
    );
  }
  if (marketParams.minValue < 0n) {
    throw new Error(
      `${label}: marketParams.minValue must be >= 0 (got ${marketParams.minValue})`,
    );
  }
  const deadline = marketState.lastBatchMs + marketParams.maxBatchMs;
  if (!validPosixMs(deadline)) {
    throw new Error(`${label}: Liqwid market deadline exceeds posix_ms bounds (${deadline})`);
  }
  const capped = txUpper !== undefined && txUpper <= deadline ? txUpper : deadline;
  if (!validPosixMs(capped)) {
    throw new Error(`${label}: capped txUpper out of posix_ms bounds (${capped})`);
  }
  if (txLower !== undefined && !validPosixMs(txLower)) {
    throw new Error(`${label}: txLower out of posix_ms bounds (${txLower})`);
  }
  if (txLower !== undefined && txLower >= capped) {
    throw new Error(
      `${label}: txLower (${txLower}) >= capped Liqwid market deadline (${capped}; ` +
        `lastBatchMs=${marketState.lastBatchMs}, maxBatchMs=${marketParams.maxBatchMs})`,
    );
  }
  return capped;
}

export interface LiqwidStrategyBaseParams extends ManagedCommonParams {
  readonly marketConfig: LiqwidMarketConfig;
  readonly marketStateRef: OutputReference;
  readonly marketState: LiqwidMarketState;
  readonly marketParamsRef: OutputReference;
  readonly marketParams: LiqwidMarketParams;
  readonly adapterHash: Hash28;
  readonly adapterRefScript?: OutputReference;
  /** Plutus V2 Liqwid `Action` reference script UTxO (`reference_inputs`). */
  readonly actionRefScript?: OutputReference;
  /** Plutus V2 Liqwid `QToken` reference script UTxO (`reference_inputs`). */
  readonly qtokenRefScript?: OutputReference;
}

export interface BuildLiqwidAllocateTxParams extends LiqwidStrategyBaseParams {
  readonly amount: bigint;
  readonly actionUtxo: Utxo;
  readonly addedStorageLovelace?: bigint;
}

export interface BuildLiqwidUnwindTxParams extends LiqwidStrategyBaseParams {
  readonly qBurned: bigint;
  /** Explicit continuing Action UTxO, or supply `actionUtxos` for automatic `minValue`-safe selection. */
  readonly actionUtxo?: Utxo;
  readonly actionUtxos?: readonly Utxo[];
}

/**
 * Build an atomic 1-tx `Managed.Allocate` plan executing CVS-3 Plutus V3
 * (`state_guard` + `managed_logic` + `liqwid_adapter`) alongside Liqwid Plutus V2
 * (`Action` spend + `QToken` mint `+qMinted`, redeemer `d87980`), capping `ttl <= lastBatchMs + maxBatchMs`.
 */
export function buildLiqwidAllocateTx(params: BuildLiqwidAllocateTxParams): TxPlan {
  const label = "Liqwid.Allocate";
  const normConfig = normalizeLiqwidMarketConfig(params.marketConfig);
  const { config, marketState, marketParams, actionUtxo, amount } = params;

  if (config.terms.underlyingCip113 !== null) {
    throw new Error(`${label}: CIP-113 regulated underlying is not supported by Liqwid V2 markets`);
  }
  if (!assetsMatch(config.terms.underlying, normConfig.underlying)) {
    throw new Error(`${label}: vault underlying does not match LiqwidMarketConfig.underlying`);
  }
  if (amount <= 0n) {
    throw new Error(`${label}: amount must be > 0 (got ${amount})`);
  }
  if (marketParams.minValue < 0n) {
    throw new Error(`${label}: marketParams.minValue must be >= 0 (got ${marketParams.minValue})`);
  }

  const inActionDatum = assertActionUtxoValid(actionUtxo, normConfig, marketParams, label);
  const qMinted = calcQTokensForSupply(amount, marketState.rateNum, marketState.rateDen);
  if (qMinted <= 0n) {
    throw new Error(
      `${label}: amount (${amount}) mints 0 qTokens at rate ${marketState.rateNum}/${marketState.rateDen}`,
    );
  }

  const nextActionVal = addAssetToValue(actionUtxo.value, config.terms.underlying, amount);
  const nextActionUnderlying = assetQuantityOf(nextActionVal, config.terms.underlying);
  if (nextActionUnderlying < marketParams.minValue) {
    throw new Error(
      `${label}: continuing Action underlying (${nextActionUnderlying}) is below minValue (${marketParams.minValue})`,
    );
  }

  const cappedTxUpper = capValidityUpper(
    params.txLower,
    params.txUpper,
    marketState,
    marketParams,
    label,
  );
  const nextActionDatum = encodeLiqwidActionDatum(applyActionDelta(inActionDatum, amount, qMinted));
  const qTokenKey = assetKey(normConfig.qtokenPolicy, LIQWID_EMPTY_ASSET_NAME);

  return buildAllocateTx({
    ...params,
    amount,
    newSlot: null,
    adapterHash: params.adapterHash,
    adapterRedeemer: encodeLiqwidAdapterRedeemer({
      vaultId: config.vaultId,
      actionInputRef: actionUtxo.ref,
      actionOutput: 1,
    }),
    adapterRefScript: params.adapterRefScript,
    adapterOutputAddress: actionUtxo.address,
    adapterOutputValue: nextActionVal,
    adapterOutputDatum: nextActionDatum,
    addedStorageLovelace: params.addedStorageLovelace ?? 0n,
    stateReceiptDelta: { [qTokenKey]: qMinted },
    txUpper: cappedTxUpper,
    extraInputs: [actionUtxo, ...(params.extraInputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: actionUtxo.ref, redeemer: LIQWID_V2_UNIT_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: normConfig.qtokenPolicy,
        tokens: { [LIQWID_EMPTY_ASSET_NAME]: qMinted },
        redeemer: LIQWID_V2_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
    extraReferenceInputs: [
      params.marketStateRef,
      params.marketParamsRef,
      ...(params.actionRefScript ? [params.actionRefScript] : []),
      ...(params.qtokenRefScript ? [params.qtokenRefScript] : []),
      ...(params.extraReferenceInputs ?? []),
    ],
  });
}

/**
 * Build an atomic 1-tx `Managed.Unwind` plan executing CVS-3 Plutus V3
 * (`state_guard` + `managed_logic` + `liqwid_adapter`) alongside Liqwid Plutus V2
 * (`Action` spend + `QToken` burn `-qBurned`, redeemer `d87980`), preserving `minValue`
 * on continuing Action output index 1 and capping `ttl <= lastBatchMs + maxBatchMs`.
 */
export function buildLiqwidUnwindTx(params: BuildLiqwidUnwindTxParams): TxPlan {
  const label = "Liqwid.Unwind";
  const normConfig = normalizeLiqwidMarketConfig(params.marketConfig);
  const { config, stateUtxo, marketState, marketParams, qBurned } = params;

  if (config.terms.underlyingCip113 !== null) {
    throw new Error(`${label}: CIP-113 regulated underlying is not supported by Liqwid V2 markets`);
  }
  if (!assetsMatch(config.terms.underlying, normConfig.underlying)) {
    throw new Error(`${label}: vault underlying does not match LiqwidMarketConfig.underlying`);
  }
  if (qBurned <= 0n) {
    throw new Error(`${label}: qBurned must be > 0 (got ${qBurned})`);
  }

  const qTokenAsset: Asset = {
    kind: "NativeAsset",
    policy: normConfig.qtokenPolicy,
    name: LIQWID_EMPTY_ASSET_NAME,
  };
  const vaultQHeld = assetQuantityOf(stateUtxo.value, qTokenAsset);
  if (vaultQHeld < qBurned) {
    throw new Error(
      `${label}: vault state UTxO holds ${vaultQHeld} qTokens, cannot burn ${qBurned}`,
    );
  }

  const returnedAssets = calcUnderlyingForRedeem(qBurned, marketState.rateNum, marketState.rateDen);
  if (returnedAssets <= 0n) {
    throw new Error(
      `${label}: qBurned (${qBurned}) redeems to 0 underlying at rate ${marketState.rateNum}/${marketState.rateDen}`,
    );
  }

  let actionUtxo: Utxo;
  let inActionDatum: LiqwidActionDatum;
  if (params.actionUtxo) {
    // Explicit single Action UTxO: fail closed on invalid script/token/datum before liquidity check.
    inActionDatum = assertActionUtxoValid(params.actionUtxo, normConfig, marketParams, label);
    actionUtxo = selectActionUtxoForRedeem(
      [params.actionUtxo],
      config.terms.underlying,
      returnedAssets,
      marketParams.minValue,
    );
  } else {
    // Pool selection: pre-filter decoy UTxOs missing actionScript/actionToken/Action datum.
    const validActionUtxos = filterValidActionUtxos(
      params.actionUtxos ?? [],
      normConfig,
      marketParams,
    );
    actionUtxo = selectActionUtxoForRedeem(
      validActionUtxos,
      config.terms.underlying,
      returnedAssets,
      marketParams.minValue,
    );
    inActionDatum = assertActionUtxoValid(actionUtxo, normConfig, marketParams, label);
  }
  const nextActionVal = addAssetToValue(actionUtxo.value, config.terms.underlying, -returnedAssets);
  const nextActionDatum = encodeLiqwidActionDatum(
    applyActionDelta(inActionDatum, -returnedAssets, -qBurned),
  );
  const cappedTxUpper = capValidityUpper(
    params.txLower,
    params.txUpper,
    marketState,
    marketParams,
    label,
  );
  const continuingActionOutput: PlannedOutput = {
    address: actionUtxo.address,
    value: nextActionVal,
    datum: nextActionDatum,
    referenceScriptHash: null,
  };
  const qTokenKey = assetKey(normConfig.qtokenPolicy, LIQWID_EMPTY_ASSET_NAME);

  return buildUnwindTx({
    ...params,
    returnedAssets,
    closedSlotId: null,
    newOrUpdatedSlot: null,
    adapterHash: params.adapterHash,
    adapterRedeemer: encodeLiqwidAdapterRedeemer({
      vaultId: config.vaultId,
      actionInputRef: actionUtxo.ref,
      actionOutput: 1,
    }),
    adapterRefScript: params.adapterRefScript,
    stateReceiptDelta: { [qTokenKey]: -qBurned },
    txUpper: cappedTxUpper,
    extraInputs: [actionUtxo, ...(params.extraInputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: actionUtxo.ref, redeemer: LIQWID_V2_UNIT_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraOutputs: [continuingActionOutput, ...(params.extraOutputs ?? [])],
    extraMints: [
      {
        policy: normConfig.qtokenPolicy,
        tokens: { [LIQWID_EMPTY_ASSET_NAME]: -qBurned },
        redeemer: LIQWID_V2_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
    extraReferenceInputs: [
      params.marketStateRef,
      params.marketParamsRef,
      ...(params.actionRefScript ? [params.actionRefScript] : []),
      ...(params.qtokenRefScript ? [params.qtokenRefScript] : []),
      ...(params.extraReferenceInputs ?? []),
    ],
  });
}
