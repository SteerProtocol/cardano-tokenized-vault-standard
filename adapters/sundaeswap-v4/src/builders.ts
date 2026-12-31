// SundaeSwap V4 Tier-2 `PositionSlot` 2-Hop TxPlan Builders composing over `@cvs/tx`.
// Covers all 8 lifecycle flows (zero fund lock in any health state):
// 1.  `buildSundaeV4BuyOrderTx`            — Buy Hop 1 (`Allocate`, mint beacon `+1`)
// 2.  `buildSundaeV4ReconcileBuyTx`        — Buy Hop 2a (`Rebalance`, receipt -> StateDatum, burn `-1`)
// 3.  `buildSundaeV4CancelBuyTx`           — Buy Hop 2b (`Unwind`, real `order.spend` `Constr 0 []`, manager or permissionless post-deadline)
// 4.  `buildSundaeV4SellOrderTx`           — Sell Hop 1 (`Unwind(0, None, Some)`, all 4 health states, mint `+1`)
// 5.  `buildSundaeV4ReconcileSellTx`       — Sell Hop 2a (`Unwind`, receipt -> StateDatum.idleAssets, all health states + permissionless post-deadline)
// 6.  `buildSundaeV4CancelSellTx`          — Sell Hop 2b (`Rebalance`, Healthy cancel of Sell `order.spend` `Constr 0 []`)
// 7a. `buildSundaeV4RepostSellTx`          — Sell Hop 2c (`Unwind(0, Some, Some)`, all-health cancel + atomic re-post with lower `minOut`)
// 7b. `buildSundaeV4LiquidateBuyReceiptTx` — Buy Receipt Liquidation (`Unwind(0, Some, Some)`, all-health scooped Buy receipt -> Sell order)
// Browser/edge-compatible ESM (no Node built-ins).

import {
  validPosixMs,
  type Address,
  type Asset,
  type Hash28,
  type Hash32,
  type OutputReference,
  type PositionSlot,
} from "@cvs/core";
import { assertHex28 } from "@cvs/schemas";
import {
  addAssetToValue,
  assetKey,
  buildAllocateTx,
  buildRebalanceTx,
  buildUnwindTx,
  mkValue,
  snapTxValidity,
  type ManagedCommonParams,
  type PlannedOutput,
  type SlotConfig,
  type TxPlan,
  type Utxo,
  type Value,
} from "@cvs/tx";
import {
  decodeSundaeV4BasicOrder,
  decodeSundaeV4PositionSlotDatum,
  deriveSundaeV4SlotId,
  encodeSundaeV4AdapterRedeemer,
  encodeSundaeV4BasicOrder,
  normalizeSundaeV4Config,
} from "./datums.ts";
import {
  SUNDAE_V4_CANCEL_REDEEMER,
  SUNDAE_V4_UNIT_REDEEMER,
  type DecodedSundaeV4BasicOrder,
  type SundaeV4Config,
  type SundaeV4OrderDirection,
  type SundaeV4SlotState,
} from "./types.ts";

export {
  buildSundaeV4Mode1ValuationEnvelope,
  type BuildSundaeV4ValuationEnvelopeParams,
  type SundaeV4AssetPriceClaimInput,
  type SundaeV4PortfolioNavClaimInput,
  type SundaeV4PriceQuery,
  type SundaeV4ValuationClaimSpec,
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

function scriptAddress(hash: Hash28): Address {
  return { paymentCredential: { type: "Script", hash }, stakeCredential: null };
}

/** Case-insensitive asset quantity lookup across `utxo.value.assets`. */
function tokenQtyOf(utxo: Utxo, policy: string, name: string): bigint {
  const targetKey = assetKey(policy.toLowerCase(), name.toLowerCase());
  let sum = 0n;
  for (const [k, v] of Object.entries(utxo.value.assets)) {
    if (k.toLowerCase() === targetKey) sum += v;
  }
  return sum;
}

function assertCommonVaultCompatibility(
  params: SundaeV4StrategyBaseParams,
  label: string,
): { readonly config: SundaeV4Config; readonly adapterHash: Hash28 } {
  const normConfig = normalizeSundaeV4Config(params.adapterConfig);
  const adapterHash = assertHex28(params.adapterHash, `${label}.adapterHash`);
  const vaultId = assertHex28(params.config.vaultId, `${label}.vaultId`);
  if (normConfig.orderScript === adapterHash || normConfig.targetPolicy === adapterHash) {
    throw new Error(`${label}: adapterHash must be distinct from orderScript and targetPolicy`);
  }
  if (
    normConfig.underlying.kind === "NativeAsset" &&
    normConfig.underlying.policy === adapterHash
  ) {
    throw new Error(`${label}: adapterHash must be distinct from underlying policy`);
  }
  if (
    vaultId === adapterHash ||
    vaultId === normConfig.targetPolicy ||
    vaultId === normConfig.orderScript
  ) {
    throw new Error(
      `${label}: vaultId must be distinct from adapterHash, targetPolicy, and orderScript`,
    );
  }
  if (params.config.terms.underlyingCip113 !== null) {
    throw new Error(`${label}: CIP-113 regulated underlying is not supported by SundaeSwap V4`);
  }
  if (!assetsMatch(params.config.terms.underlying, normConfig.underlying)) {
    throw new Error(`${label}: vault underlying does not match SundaeV4Config.underlying`);
  }
  return { config: normConfig, adapterHash };
}

function assertOrderUtxoMatches(params: {
  readonly orderUtxo: Utxo;
  readonly config: SundaeV4Config;
  readonly adapterHash: Hash28;
  readonly vaultId: Hash28;
  readonly expectedDirection: SundaeV4OrderDirection;
  readonly label: string;
}): DecodedSundaeV4BasicOrder {
  const { orderUtxo, config, adapterHash, vaultId, expectedDirection, label } = params;
  if (
    orderUtxo.address.paymentCredential.type !== "Script" ||
    orderUtxo.address.paymentCredential.hash.toLowerCase() !== config.orderScript ||
    orderUtxo.address.stakeCredential !== null
  ) {
    throw new Error(`${label}: orderUtxo must sit at Address(Script(orderScript), None)`);
  }
  if (orderUtxo.datum === null) {
    throw new Error(`${label}: orderUtxo missing inline BasicOrder datum`);
  }
  const order = decodeSundaeV4BasicOrder(orderUtxo.datum);
  if (order.slotState.direction !== expectedDirection) {
    throw new Error(`${label}: expected ${expectedDirection} order, got ${order.slotState.direction}`);
  }
  if (
    order.ownerScript !== adapterHash ||
    order.destScript !== adapterHash ||
    order.vaultId !== vaultId.toLowerCase() ||
    order.adapterHash !== adapterHash
  ) {
    throw new Error(`${label}: order owner/destination/vaultId/adapterHash mismatch`);
  }
  if (
    order.configName !== config.basicOrderConfigName ||
    order.basicOrderScript !== config.basicOrderScript ||
    order.feeConstraintScript !== config.feeConstraintScript
  ) {
    throw new Error(`${label}: order configName or constraint script hashes mismatch`);
  }
  const target: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };
  const expectedOffered = expectedDirection === "Buy" ? config.underlying : target;
  const expectedMinOut = expectedDirection === "Buy" ? target : config.underlying;
  if (
    !assetsMatch(order.offeredAsset, expectedOffered) ||
    !assetsMatch(order.minOutAsset, expectedMinOut)
  ) {
    throw new Error(`${label}: order offered/minOut assets mismatch direction ${expectedDirection}`);
  }
  if (tokenQtyOf(orderUtxo, adapterHash, order.slotId) !== 1n) {
    throw new Error(`${label}: orderUtxo missing beacon NFT (${adapterHash}.${order.slotId})`);
  }
  return order;
}

function buildExpectedOrderValue(params: {
  readonly adapterHash: Hash28;
  readonly slotId: Hash32;
  readonly offeredAsset: Asset;
  readonly offeredQty: bigint;
  readonly orderDeposit: bigint;
  readonly scooperFee: bigint;
}): Value {
  let val = mkValue(params.orderDeposit + params.scooperFee);
  val = addAssetToValue(val, params.offeredAsset, params.offeredQty);
  val = addAssetToValue(
    val,
    { kind: "NativeAsset", policy: params.adapterHash, name: params.slotId },
    1n,
  );
  return val;
}

function validateOrderBounds(params: {
  readonly config: SundaeV4Config;
  readonly offeredQty: bigint;
  readonly minOutQty: bigint;
  readonly orderDeposit: bigint;
  readonly scooperFee: bigint;
  readonly deadlinePosixMs: bigint;
  readonly txLower: bigint | undefined;
  readonly txUpper: bigint | undefined;
  readonly slotConfig: SlotConfig | undefined;
  readonly label: string;
}): void {
  const {
    config,
    offeredQty,
    minOutQty,
    orderDeposit,
    scooperFee,
    deadlinePosixMs,
    txLower: rawLower,
    txUpper: rawUpper,
    slotConfig,
    label,
  } = params;
  if (offeredQty <= 0n) throw new Error(`${label}: offeredQty must be > 0`);
  if (minOutQty <= 0n) throw new Error(`${label}: minOutQty must be > 0`);
  if (scooperFee < 0n || scooperFee > config.maxScooperFee) {
    throw new Error(
      `${label}: scooperFee (${scooperFee}) must be in [0, ${config.maxScooperFee}]`,
    );
  }
  if (orderDeposit < config.minOrderDeposit) {
    throw new Error(
      `${label}: orderDeposit (${orderDeposit}) must be >= minOrderDeposit (${config.minOrderDeposit})`,
    );
  }
  if (!validPosixMs(deadlinePosixMs)) {
    throw new Error(`${label}: deadlinePosixMs out of bounds (${deadlinePosixMs})`);
  }
  const { txLower, txUpper } = snapTxValidity(rawLower ?? null, rawUpper ?? null, slotConfig);
  if (txLower === null || txUpper === null) {
    throw new Error(`${label}: finite txLower and txUpper validity bounds are required`);
  }
  if (!validPosixMs(txLower) || !validPosixMs(txUpper)) {
    throw new Error(
      `${label}: snapped txLower/txUpper out of posix_ms bounds (${txLower}, ${txUpper})`,
    );
  }
  if (txLower >= txUpper) {
    throw new Error(`${label}: snapped txLower (${txLower}) must be < txUpper (${txUpper})`);
  }
  if (txUpper >= deadlinePosixMs) {
    throw new Error(
      `${label}: snapped txUpper (${txUpper}) must be < deadlinePosixMs (${deadlinePosixMs})`,
    );
  }
  if (deadlinePosixMs > txLower + config.maxOrderLifetimeMs) {
    throw new Error(
      `${label}: deadlinePosixMs (${deadlinePosixMs}) exceeds snapped txLower + maxOrderLifetimeMs (${txLower + config.maxOrderLifetimeMs})`,
    );
  }
}

export interface SundaeV4StrategyBaseParams extends ManagedCommonParams {
  readonly adapterConfig: SundaeV4Config;
  readonly adapterHash: Hash28;
  readonly adapterRefScript?: OutputReference;
  /** Optional Plutus V3 SundaeSwap V4 `order.spend` reference script UTxO (required for ref-script cancels). */
  readonly orderScriptRef?: OutputReference;
}

export interface BuildSundaeV4BuyOrderTxParams extends SundaeV4StrategyBaseParams {
  readonly amount: bigint;
  readonly minTargetOut: bigint;
  readonly orderDeposit: bigint;
  readonly scooperFee: bigint;
  readonly deadlinePosixMs: bigint;
  readonly addedStorageLovelace?: bigint;
}

export interface BuildSundaeV4ReconcileBuyTxParams extends SundaeV4StrategyBaseParams {
  readonly receiptUtxo: Utxo;
}

export interface BuildSundaeV4CancelBuyTxParams extends SundaeV4StrategyBaseParams {
  readonly orderUtxo: Utxo;
  /** Optional explicit returnedAssets (>= offeredQty; defaults to exact `offeredQty`). */
  readonly returnedAssets?: bigint;
}

export interface BuildSundaeV4SellOrderTxParams extends SundaeV4StrategyBaseParams {
  readonly sellTargetQty: bigint;
  readonly minUnderlyingOut: bigint;
  readonly orderDeposit: bigint;
  readonly scooperFee: bigint;
  readonly deadlinePosixMs: bigint;
}

export interface BuildSundaeV4ReconcileSellTxParams extends SundaeV4StrategyBaseParams {
  readonly receiptUtxo: Utxo;
  /** Optional explicit returnedAssets (>= proceeds; defaults to exact receipt proceeds). */
  readonly returnedAssets?: bigint;
}

export interface BuildSundaeV4CancelSellTxParams extends SundaeV4StrategyBaseParams {
  readonly orderUtxo: Utxo;
}

export interface BuildSundaeV4RepostSellTxParams extends SundaeV4StrategyBaseParams {
  readonly orderUtxo: Utxo;
  readonly newMinUnderlyingOut: bigint;
  readonly newOrderDeposit?: bigint;
  readonly newScooperFee?: bigint;
  readonly newDeadlinePosixMs: bigint;
}

export interface BuildSundaeV4LiquidateBuyReceiptTxParams extends SundaeV4StrategyBaseParams {
  readonly receiptUtxo: Utxo;
  /** Must be strictly `< oldBuySlot.offeredQty` (matching `managed_slots.ak` strict principal reduction). */
  readonly minUnderlyingOut: bigint;
  readonly orderDeposit?: bigint;
  readonly scooperFee?: bigint;
  readonly deadlinePosixMs: bigint;
}

/**
 * Flow 1 — Buy Hop 1 (`Managed.Allocate`):
 * Lock `amount` of vault `underlying` into SundaeSwap V4 `order.spend` (`BasicOrder`),
 * minting `+1 (adapterHash, slotId)` and recording the new `PositionSlot` in `StateDatum`.
 */
export function buildSundaeV4BuyOrderTx(params: BuildSundaeV4BuyOrderTxParams): {
  readonly plan: TxPlan;
  readonly slotId: Hash32;
  readonly slot: PositionSlot;
  readonly slotState: SundaeV4SlotState;
} {
  const label = "SundaeV4.BuyOrder";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  validateOrderBounds({
    config,
    offeredQty: params.amount,
    minOutQty: params.minTargetOut,
    orderDeposit: params.orderDeposit,
    scooperFee: params.scooperFee,
    deadlinePosixMs: params.deadlinePosixMs,
    txLower: params.txLower,
    txUpper: params.txUpper,
    slotConfig: params.slotConfig,
    label,
  });

  const slotId = deriveSundaeV4SlotId(params.stateUtxo.ref);
  const slotState: SundaeV4SlotState = {
    direction: "Buy",
    offeredQty: params.amount,
    minOutQty: params.minTargetOut,
    orderDeposit: params.orderDeposit,
    scooperFee: params.scooperFee,
    deadlinePosixMs: params.deadlinePosixMs,
  };
  const slot: PositionSlot = {
    slotId,
    adapterHash,
    deployedPrincipal: params.amount,
    deadlinePosixMs: params.deadlinePosixMs,
  };
  const orderDatum = encodeSundaeV4BasicOrder({
    config,
    adapterHash,
    vaultId: params.config.vaultId,
    slotId,
    slotState,
  });
  const orderValue = buildExpectedOrderValue({
    adapterHash,
    slotId,
    offeredAsset: config.underlying,
    offeredQty: params.amount,
    orderDeposit: params.orderDeposit,
    scooperFee: params.scooperFee,
  });

  const plan = buildAllocateTx({
    ...params,
    amount: params.amount,
    newSlot: slot,
    adapterHash,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: null,
      orderOutput: 1,
    }),
    adapterRefScript: params.adapterRefScript,
    adapterOutputAddress: scriptAddress(config.orderScript),
    adapterOutputValue: orderValue,
    adapterOutputDatum: orderDatum,
    addedStorageLovelace: params.addedStorageLovelace ?? 0n,
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [slotId]: 1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
  });
  return { plan, slotId, slot, slotState };
}

/**
 * Flow 2 — Buy Hop 2a (`Managed.Rebalance`):
 * Reconcile a scooped Buy receipt UTxO at `Script(adapterHash)` onto `StateDatum`, burning
 * `-1 (adapterHash, slotId)` and crediting `filledTarget >= minOut` onto `StateDatum`.
 */
export function buildSundaeV4ReconcileBuyTx(params: BuildSundaeV4ReconcileBuyTxParams): {
  readonly plan: TxPlan;
  readonly slotId: Hash32;
  readonly filledTarget: bigint;
} {
  const label = "SundaeV4.ReconcileBuy";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  const { receiptUtxo } = params;
  if (
    receiptUtxo.address.paymentCredential.type !== "Script" ||
    receiptUtxo.address.paymentCredential.hash.toLowerCase() !== adapterHash ||
    receiptUtxo.address.stakeCredential !== null
  ) {
    throw new Error(`${label}: receiptUtxo must sit at Address(Script(adapterHash), None)`);
  }
  if (receiptUtxo.datum === null) {
    throw new Error(`${label}: receiptUtxo missing inline PositionSlotDatum`);
  }
  const rec = decodeSundaeV4PositionSlotDatum(receiptUtxo.datum);
  if (rec.slotState.direction !== "Buy") {
    throw new Error(`${label}: expected Buy receipt, got ${rec.slotState.direction}`);
  }
  if (rec.vaultId !== params.config.vaultId.toLowerCase() || rec.adapterHash !== adapterHash) {
    throw new Error(`${label}: receipt vaultId/adapterHash mismatch`);
  }
  if (tokenQtyOf(receiptUtxo, adapterHash, rec.slotId) !== 1n) {
    throw new Error(`${label}: receiptUtxo missing beacon NFT (${adapterHash}.${rec.slotId})`);
  }
  const filledTarget = tokenQtyOf(receiptUtxo, config.targetPolicy, config.targetName);
  if (filledTarget < rec.slotState.minOutQty) {
    throw new Error(
      `${label}: filled target qty (${filledTarget}) < minOutQty (${rec.slotState.minOutQty})`,
    );
  }
  const targetKey = assetKey(config.targetPolicy, config.targetName);
  const plan = buildRebalanceTx({
    ...params,
    adapterHash,
    closedSlotId: rec.slotId,
    newSlot: null,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: receiptUtxo.ref,
      orderOutput: null,
    }),
    adapterRefScript: params.adapterRefScript,
    stateReceiptDelta: { [targetKey]: filledTarget },
    extraInputs: [receiptUtxo, ...(params.extraInputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: receiptUtxo.ref, redeemer: SUNDAE_V4_UNIT_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [rec.slotId]: -1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
  });
  return { plan, slotId: rec.slotId, filledTarget };
}

/**
 * Flow 3 — Buy Hop 2b (`Managed.Unwind`):
 * Cancel an unscooped Buy order at SundaeSwap V4 `order.spend` (`Constr 0 []`), burning
 * `-1 (adapterHash, slotId)` and returning `>= offeredQty` to `StateDatum.idleAssets`.
 * Works manager-authorized before deadline OR **permissionlessly after deadline** (`txLower >= deadline`).
 */
export function buildSundaeV4CancelBuyTx(params: BuildSundaeV4CancelBuyTxParams): {
  readonly plan: TxPlan;
  readonly slotId: Hash32;
  readonly returnedAssets: bigint;
} {
  const label = "SundaeV4.CancelBuy";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  const { orderUtxo } = params;
  const order = assertOrderUtxoMatches({
    orderUtxo,
    config,
    adapterHash,
    vaultId: params.config.vaultId,
    expectedDirection: "Buy",
    label,
  });
  const returnedAssets = params.returnedAssets ?? order.slotState.offeredQty;
  if (returnedAssets < order.slotState.offeredQty) {
    throw new Error(
      `${label}: returnedAssets (${returnedAssets}) < offeredQty (${order.slotState.offeredQty})`,
    );
  }
  const plan = buildUnwindTx({
    ...params,
    adapterHash,
    returnedAssets,
    closedSlotId: order.slotId,
    newOrUpdatedSlot: null,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: orderUtxo.ref,
      orderOutput: null,
    }),
    adapterRefScript: params.adapterRefScript,
    extraInputs: [orderUtxo, ...(params.extraInputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: orderUtxo.ref, redeemer: SUNDAE_V4_CANCEL_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [order.slotId]: -1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
    extraReferenceInputs: [
      ...(params.orderScriptRef ? [params.orderScriptRef] : []),
      ...(params.extraReferenceInputs ?? []),
    ],
  });
  return { plan, slotId: order.slotId, returnedAssets };
}

/**
 * Flow 4 — Sell Hop 1 (`Managed.Unwind(0, None, Some(sellSlot))` — ALL 4 Health States):
 * Debit `sellTargetQty` of `target_asset` from `StateDatum` into a SundaeSwap V4 Sell `BasicOrder`
 * at output index `1`, minting `+1 (adapterHash, slotId)` and appending `sellSlot` to `StateDatum`.
 */
export function buildSundaeV4SellOrderTx(params: BuildSundaeV4SellOrderTxParams): {
  readonly plan: TxPlan;
  readonly slotId: Hash32;
  readonly slot: PositionSlot;
  readonly slotState: SundaeV4SlotState;
} {
  const label = "SundaeV4.SellOrder";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  validateOrderBounds({
    config,
    offeredQty: params.sellTargetQty,
    minOutQty: params.minUnderlyingOut,
    orderDeposit: params.orderDeposit,
    scooperFee: params.scooperFee,
    deadlinePosixMs: params.deadlinePosixMs,
    txLower: params.txLower,
    txUpper: params.txUpper,
    slotConfig: params.slotConfig,
    label,
  });
  const availTarget = tokenQtyOf(params.stateUtxo, config.targetPolicy, config.targetName);
  if (availTarget < params.sellTargetQty) {
    throw new Error(
      `${label}: StateDatum target balance (${availTarget}) < sellTargetQty (${params.sellTargetQty})`,
    );
  }
  const slotId = deriveSundaeV4SlotId(params.stateUtxo.ref);
  const slotState: SundaeV4SlotState = {
    direction: "Sell",
    offeredQty: params.sellTargetQty,
    minOutQty: params.minUnderlyingOut,
    orderDeposit: params.orderDeposit,
    scooperFee: params.scooperFee,
    deadlinePosixMs: params.deadlinePosixMs,
  };
  const slot: PositionSlot = {
    slotId,
    adapterHash,
    deployedPrincipal: params.minUnderlyingOut,
    deadlinePosixMs: params.deadlinePosixMs,
  };
  const orderDatum = encodeSundaeV4BasicOrder({
    config,
    adapterHash,
    vaultId: params.config.vaultId,
    slotId,
    slotState,
  });
  const targetAsset: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };
  const orderOut: PlannedOutput = {
    address: scriptAddress(config.orderScript),
    value: buildExpectedOrderValue({
      adapterHash,
      slotId,
      offeredAsset: targetAsset,
      offeredQty: params.sellTargetQty,
      orderDeposit: params.orderDeposit,
      scooperFee: params.scooperFee,
    }),
    datum: orderDatum,
    referenceScriptHash: null,
  };
  const targetKey = assetKey(config.targetPolicy, config.targetName);
  const plan = buildUnwindTx({
    ...params,
    adapterHash,
    returnedAssets: 0n,
    closedSlotId: null,
    newOrUpdatedSlot: slot,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: null,
      orderOutput: 1,
    }),
    adapterRefScript: params.adapterRefScript,
    stateReceiptDelta: { [targetKey]: -params.sellTargetQty },
    extraOutputs: [orderOut, ...(params.extraOutputs ?? [])],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [slotId]: 1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
  });
  return { plan, slotId, slot, slotState };
}

/**
 * Flow 5 — Sell Hop 2a (`Managed.Unwind(proceeds, Some(slotId), None)`):
 * Reconcile a scooped Sell receipt at `Script(adapterHash)` into `StateDatum.idleAssets`,
 * burning `-1 (adapterHash, slotId)`. Runs in ALL 4 health states and **permissionlessly after deadline**!
 */
export function buildSundaeV4ReconcileSellTx(params: BuildSundaeV4ReconcileSellTxParams): {
  readonly plan: TxPlan;
  readonly slotId: Hash32;
  readonly returnedAssets: bigint;
} {
  const label = "SundaeV4.ReconcileSell";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  const { receiptUtxo } = params;
  if (
    receiptUtxo.address.paymentCredential.type !== "Script" ||
    receiptUtxo.address.paymentCredential.hash.toLowerCase() !== adapterHash ||
    receiptUtxo.address.stakeCredential !== null
  ) {
    throw new Error(`${label}: receiptUtxo must sit at Address(Script(adapterHash), None)`);
  }
  if (receiptUtxo.datum === null) {
    throw new Error(`${label}: receiptUtxo missing inline PositionSlotDatum`);
  }
  const rec = decodeSundaeV4PositionSlotDatum(receiptUtxo.datum);
  if (rec.slotState.direction !== "Sell") {
    throw new Error(`${label}: expected Sell receipt, got ${rec.slotState.direction}`);
  }
  if (rec.vaultId !== params.config.vaultId.toLowerCase() || rec.adapterHash !== adapterHash) {
    throw new Error(`${label}: receipt vaultId/adapterHash mismatch`);
  }
  if (tokenQtyOf(receiptUtxo, adapterHash, rec.slotId) !== 1n) {
    throw new Error(`${label}: receiptUtxo missing beacon NFT (${adapterHash}.${rec.slotId})`);
  }
  const proceeds =
    config.underlying.kind === "Ada"
      ? receiptUtxo.value.lovelace - rec.slotState.orderDeposit
      : tokenQtyOf(receiptUtxo, config.underlying.policy, config.underlying.name);
  if (proceeds < rec.slotState.minOutQty) {
    throw new Error(
      `${label}: receipt proceeds (${proceeds}) < minOutQty (${rec.slotState.minOutQty})`,
    );
  }
  const returnedAssets = params.returnedAssets ?? proceeds;
  if (returnedAssets < proceeds) {
    throw new Error(`${label}: returnedAssets (${returnedAssets}) < proceeds (${proceeds})`);
  }
  const plan = buildUnwindTx({
    ...params,
    adapterHash,
    returnedAssets,
    closedSlotId: rec.slotId,
    newOrUpdatedSlot: null,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: receiptUtxo.ref,
      orderOutput: null,
    }),
    adapterRefScript: params.adapterRefScript,
    extraInputs: [receiptUtxo, ...(params.extraInputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: receiptUtxo.ref, redeemer: SUNDAE_V4_UNIT_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [rec.slotId]: -1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
  });
  return { plan, slotId: rec.slotId, returnedAssets };
}

/**
 * Flow 6 — Sell Hop 2b (`Managed.Rebalance` — Healthy Cancel):
 * Cancel an unscooped Sell order at SundaeSwap V4 `order.spend` (`Constr 0 []`), burning
 * `-1 (adapterHash, slotId)` and returning exact `offeredQty` of `target_asset` to `StateDatum`.
 */
export function buildSundaeV4CancelSellTx(params: BuildSundaeV4CancelSellTxParams): {
  readonly plan: TxPlan;
  readonly slotId: Hash32;
  readonly returnedTargetQty: bigint;
} {
  const label = "SundaeV4.CancelSell";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  const { orderUtxo } = params;
  const order = assertOrderUtxoMatches({
    orderUtxo,
    config,
    adapterHash,
    vaultId: params.config.vaultId,
    expectedDirection: "Sell",
    label,
  });
  const targetKey = assetKey(config.targetPolicy, config.targetName);
  const plan = buildRebalanceTx({
    ...params,
    adapterHash,
    closedSlotId: order.slotId,
    newSlot: null,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: orderUtxo.ref,
      orderOutput: null,
    }),
    adapterRefScript: params.adapterRefScript,
    stateReceiptDelta: { [targetKey]: order.slotState.offeredQty },
    extraInputs: [orderUtxo, ...(params.extraInputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: orderUtxo.ref, redeemer: SUNDAE_V4_CANCEL_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [order.slotId]: -1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
    extraReferenceInputs: [
      ...(params.orderScriptRef ? [params.orderScriptRef] : []),
      ...(params.extraReferenceInputs ?? []),
    ],
  });
  return { plan, slotId: order.slotId, returnedTargetQty: order.slotState.offeredQty };
}

/**
 * Flow 7a — Sell Hop 2c (`Managed.Unwind(0, Some(oldSlotId), Some(newSlot))` — ALL 4 Health States):
 * Cancel an unscooped Sell order (`order.spend` `Constr 0 []`) and atomically re-post the exact
 * same `offeredQty` of `target_asset` with strictly lower `newMinUnderlyingOut < old.minOutQty`
 * and a fresh bounded deadline — works even when the vault is `Impaired`, `Insolvent`, or `Closing`.
 */
export function buildSundaeV4RepostSellTx(params: BuildSundaeV4RepostSellTxParams): {
  readonly plan: TxPlan;
  readonly oldSlotId: Hash32;
  readonly newSlotId: Hash32;
  readonly newSlot: PositionSlot;
  readonly newSlotState: SundaeV4SlotState;
} {
  const label = "SundaeV4.RepostSell";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  const { orderUtxo } = params;
  const oldOrder = assertOrderUtxoMatches({
    orderUtxo,
    config,
    adapterHash,
    vaultId: params.config.vaultId,
    expectedDirection: "Sell",
    label,
  });
  if (params.newMinUnderlyingOut >= oldOrder.slotState.minOutQty) {
    throw new Error(
      `${label}: newMinUnderlyingOut (${params.newMinUnderlyingOut}) must be strictly < old minOutQty (${oldOrder.slotState.minOutQty})`,
    );
  }
  const newOrderDeposit = params.newOrderDeposit ?? oldOrder.slotState.orderDeposit;
  const newScooperFee = params.newScooperFee ?? oldOrder.slotState.scooperFee;
  validateOrderBounds({
    config,
    offeredQty: oldOrder.slotState.offeredQty,
    minOutQty: params.newMinUnderlyingOut,
    orderDeposit: newOrderDeposit,
    scooperFee: newScooperFee,
    deadlinePosixMs: params.newDeadlinePosixMs,
    txLower: params.txLower,
    txUpper: params.txUpper,
    slotConfig: params.slotConfig,
    label,
  });

  const newSlotId = deriveSundaeV4SlotId(params.stateUtxo.ref);
  if (newSlotId === oldOrder.slotId) {
    throw new Error(`${label}: derived newSlotId collides with oldSlotId`);
  }
  const newSlotState: SundaeV4SlotState = {
    direction: "Sell",
    offeredQty: oldOrder.slotState.offeredQty,
    minOutQty: params.newMinUnderlyingOut,
    orderDeposit: newOrderDeposit,
    scooperFee: newScooperFee,
    deadlinePosixMs: params.newDeadlinePosixMs,
  };
  const newSlot: PositionSlot = {
    slotId: newSlotId,
    adapterHash,
    deployedPrincipal: params.newMinUnderlyingOut,
    deadlinePosixMs: params.newDeadlinePosixMs,
  };
  const targetAsset: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };
  const orderOut: PlannedOutput = {
    address: scriptAddress(config.orderScript),
    value: buildExpectedOrderValue({
      adapterHash,
      slotId: newSlotId,
      offeredAsset: targetAsset,
      offeredQty: oldOrder.slotState.offeredQty,
      orderDeposit: newOrderDeposit,
      scooperFee: newScooperFee,
    }),
    datum: encodeSundaeV4BasicOrder({
      config,
      adapterHash,
      vaultId: params.config.vaultId,
      slotId: newSlotId,
      slotState: newSlotState,
    }),
    referenceScriptHash: null,
  };
  const plan = buildUnwindTx({
    ...params,
    adapterHash,
    returnedAssets: 0n,
    closedSlotId: oldOrder.slotId,
    newOrUpdatedSlot: newSlot,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: orderUtxo.ref,
      orderOutput: 1,
    }),
    adapterRefScript: params.adapterRefScript,
    extraInputs: [orderUtxo, ...(params.extraInputs ?? [])],
    extraOutputs: [orderOut, ...(params.extraOutputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: orderUtxo.ref, redeemer: SUNDAE_V4_CANCEL_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [oldOrder.slotId]: -1n, [newSlotId]: 1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
    extraReferenceInputs: [
      ...(params.orderScriptRef ? [params.orderScriptRef] : []),
      ...(params.extraReferenceInputs ?? []),
    ],
  });
  return { plan, oldSlotId: oldOrder.slotId, newSlotId, newSlot, newSlotState };
}

/**
 * Flow 7b — Buy Receipt Liquidation (`Managed.Unwind(0, Some(oldBuySlotId), Some(newSellSlot))` — ALL 4 Health States):
 * Consume a scooped Buy receipt at `Script(adapterHash)` and atomically post a Sell order
 * for its full `filledTarget` (`minUnderlyingOut < oldBuySlot.offeredQty`), preventing permanent
 * fund lock / `FinalizeClose` bricking if the vault enters `Impaired`, `Insolvent`, or `Closing`
 * before Buy Hop 2a (`Rebalance`) can execute.
 */
export function buildSundaeV4LiquidateBuyReceiptTx(
  params: BuildSundaeV4LiquidateBuyReceiptTxParams,
): {
  readonly plan: TxPlan;
  readonly oldSlotId: Hash32;
  readonly newSlotId: Hash32;
  readonly filledTarget: bigint;
  readonly newSlot: PositionSlot;
  readonly newSlotState: SundaeV4SlotState;
} {
  const label = "SundaeV4.LiquidateBuyReceipt";
  const { config, adapterHash } = assertCommonVaultCompatibility(params, label);
  const { receiptUtxo } = params;
  if (
    receiptUtxo.address.paymentCredential.type !== "Script" ||
    receiptUtxo.address.paymentCredential.hash.toLowerCase() !== adapterHash ||
    receiptUtxo.address.stakeCredential !== null
  ) {
    throw new Error(`${label}: receiptUtxo must sit at Address(Script(adapterHash), None)`);
  }
  if (receiptUtxo.datum === null) {
    throw new Error(`${label}: receiptUtxo missing inline PositionSlotDatum`);
  }
  const rec = decodeSundaeV4PositionSlotDatum(receiptUtxo.datum);
  if (rec.slotState.direction !== "Buy") {
    throw new Error(`${label}: expected Buy receipt, got ${rec.slotState.direction}`);
  }
  if (rec.vaultId !== params.config.vaultId.toLowerCase() || rec.adapterHash !== adapterHash) {
    throw new Error(`${label}: receipt vaultId/adapterHash mismatch`);
  }
  if (tokenQtyOf(receiptUtxo, adapterHash, rec.slotId) !== 1n) {
    throw new Error(`${label}: receiptUtxo missing beacon NFT (${adapterHash}.${rec.slotId})`);
  }
  const filledTarget = tokenQtyOf(receiptUtxo, config.targetPolicy, config.targetName);
  if (filledTarget < rec.slotState.minOutQty) {
    throw new Error(
      `${label}: filledTarget (${filledTarget}) < minOutQty (${rec.slotState.minOutQty})`,
    );
  }
  if (params.minUnderlyingOut >= rec.slotState.offeredQty) {
    throw new Error(
      `${label}: minUnderlyingOut (${params.minUnderlyingOut}) must be strictly < old Buy offeredQty (${rec.slotState.offeredQty})`,
    );
  }
  const newOrderDeposit = params.orderDeposit ?? rec.slotState.orderDeposit;
  const newScooperFee = params.scooperFee ?? rec.slotState.scooperFee;
  validateOrderBounds({
    config,
    offeredQty: filledTarget,
    minOutQty: params.minUnderlyingOut,
    orderDeposit: newOrderDeposit,
    scooperFee: newScooperFee,
    deadlinePosixMs: params.deadlinePosixMs,
    txLower: params.txLower,
    txUpper: params.txUpper,
    slotConfig: params.slotConfig,
    label,
  });

  const newSlotId = deriveSundaeV4SlotId(params.stateUtxo.ref);
  if (newSlotId === rec.slotId) {
    throw new Error(`${label}: derived newSlotId collides with oldSlotId`);
  }
  const newSlotState: SundaeV4SlotState = {
    direction: "Sell",
    offeredQty: filledTarget,
    minOutQty: params.minUnderlyingOut,
    orderDeposit: newOrderDeposit,
    scooperFee: newScooperFee,
    deadlinePosixMs: params.deadlinePosixMs,
  };
  const newSlot: PositionSlot = {
    slotId: newSlotId,
    adapterHash,
    deployedPrincipal: params.minUnderlyingOut,
    deadlinePosixMs: params.deadlinePosixMs,
  };
  const targetAsset: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };
  const orderOut: PlannedOutput = {
    address: scriptAddress(config.orderScript),
    value: buildExpectedOrderValue({
      adapterHash,
      slotId: newSlotId,
      offeredAsset: targetAsset,
      offeredQty: filledTarget,
      orderDeposit: newOrderDeposit,
      scooperFee: newScooperFee,
    }),
    datum: encodeSundaeV4BasicOrder({
      config,
      adapterHash,
      vaultId: params.config.vaultId,
      slotId: newSlotId,
      slotState: newSlotState,
    }),
    referenceScriptHash: null,
  };
  const plan = buildUnwindTx({
    ...params,
    adapterHash,
    returnedAssets: 0n,
    closedSlotId: rec.slotId,
    newOrUpdatedSlot: newSlot,
    adapterRedeemer: encodeSundaeV4AdapterRedeemer({
      vaultId: params.config.vaultId,
      sourceInputRef: receiptUtxo.ref,
      orderOutput: 1,
    }),
    adapterRefScript: params.adapterRefScript,
    extraInputs: [receiptUtxo, ...(params.extraInputs ?? [])],
    extraOutputs: [orderOut, ...(params.extraOutputs ?? [])],
    extraSpendRedeemers: [
      { inputRef: receiptUtxo.ref, redeemer: SUNDAE_V4_UNIT_REDEEMER },
      ...(params.extraSpendRedeemers ?? []),
    ],
    extraMints: [
      {
        policy: adapterHash,
        tokens: { [rec.slotId]: -1n, [newSlotId]: 1n },
        redeemer: SUNDAE_V4_UNIT_REDEEMER,
      },
      ...(params.extraMints ?? []),
    ],
  });
  return { plan, oldSlotId: rec.slotId, newSlotId, filledTarget, newSlot, newSlotState };
}
