// Pure Tier-2 pro-rata epoch math (`computeProRataLockParams`), Conway CBOR batch output
// verification (`verifyBatchOutputsInCbor`), epoch action redeemer verification
// (`verifyEpochActionInCbor`), and CIP-113 PLB withdrawal-script collection.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  BPS_DENOM, accrueFees, compareOutRef, feeTotal, floorDiv, hexToBytes, owedFeesOf,
  validateLockEpochReadyBounds,
  type Asset, type ConfigDatum, type FeeSchedule, type FeeState, type Hash28, type HealthState,
  type LockEpochReadyBoundsResult, type OutputReference, type RecoveryHeader, type RequestKind,
  type RoleAuth,
} from "@cvs/core";
import {
  decodeBatchLogicRedeemer, decodeClaimDatum, decodeClaimEscrowDatum, decodeEpochLogicRedeemer,
  decodeOutputReference, decodeRequestDatum, decodeRequestEscrowDatum,
} from "@cvs/schemas";
import {
  addressesEqual, assetKey, claimEscrowAddress, compareLedgerRewardAccount,
  decodeConwayTransaction, hexEq, requestEscrowAddress, shareAssetOf,
  type BatchRequestItem, type EvaluatedTx, type Utxo,
} from "@cvs/tx";
import type { VaultKeeperConfig } from "./types.ts";
import { assetsEqual, utxoHasPolicy } from "./utils.ts";

export type ExpectedEpochAction =
  | { readonly action: "SealEpoch"; readonly sealedDeposits: bigint; readonly sealedRedemptions: bigint }
  | { readonly action: "BeginRealizing" }
  | { readonly action: "LockEpochReady"; readonly exitLiquidity: bigint; readonly fillNum: bigint; readonly fillDen: bigint }
  | { readonly action: "CompleteEpoch" }
  | { readonly action: "AbortEpoch" };

export interface RemainderPlan {
  readonly remainder: bigint;
  readonly remainderMinOut: bigint;
  readonly carryRem: bigint;
  readonly settlerFeeRem: bigint;
  readonly vERem: bigint;
}

export interface EpochSimulatedCandidate {
  readonly item: BatchRequestItem;
  readonly kind: RequestKind;
  readonly offered: bigint;
  readonly idleDelta: bigint;
  readonly eDelta: bigint;
  readonly fee: bigint;
  readonly sOut: bigint;
  readonly sIn: bigint;
  readonly aNetOut: bigint;
  readonly settledDeposits: bigint;
  readonly settledRedemptions: bigint;
  readonly settlerFee: bigint;
  readonly entAsset: Asset;
  readonly entQty: bigint;
  readonly entPlBase: Hash28 | null;
  readonly escPlBase: Hash28 | null;
  readonly expectedDeliveryAda: bigint;
  readonly remainderPlan: RemainderPlan | null;
  readonly usesUnderlyingEscrow: boolean;
  readonly usesShareEscrow: boolean;
}

export type ProRataLockParamsResult =
  | {
      readonly ok: true;
      readonly exitLiquidity: bigint;
      readonly fillNum: bigint;
      readonly fillDen: bigint;
      readonly isFullFill: boolean;
      readonly fillBps: bigint;
      readonly requiredFullNet: bigint;
      readonly requiredFullGross: bigint;
      readonly cashShortfall: boolean;
      readonly feeProtectedIdle: bigint;
      readonly bounds: LockEpochReadyBoundsResult;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly requiredFullNet: bigint;
      readonly requiredFullGross: bigint;
      readonly cashShortfall: boolean;
      readonly feeProtectedIdle: bigint;
    };

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function sumAsset(assets: Readonly<Record<string, bigint>>, key: string): bigint {
  let total = 0n;
  for (const [k, q] of Object.entries(assets)) {
    if (k.toLowerCase() === key) total += q;
  }
  return total;
}

function nonZeroAssets(assets: Readonly<Record<string, bigint>>): [string, bigint][] {
  return Object.entries(assets).filter(([, q]) => q > 0n);
}

function hasExactSingleAsset(
  assets: Readonly<Record<string, bigint>>,
  expectedKey: string,
  expectedQty: bigint,
): boolean {
  const nz = nonZeroAssets(assets);
  return nz.length === 1 && nz[0]![0].toLowerCase() === expectedKey && nz[0]![1] === expectedQty;
}

function roleAuthEqual(a: RoleAuth, b: RoleAuth): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "Key" && b.kind === "Key") return hexEq(a.vkh, b.vkh);
  if (a.kind === "WithdrawScript" && b.kind === "WithdrawScript") return hexEq(a.scriptHash, b.scriptHash);
  if (a.kind === "CapabilityNft" && b.kind === "CapabilityNft") {
    return hexEq(a.policy, b.policy) && hexEq(a.name, b.name);
  }
  return false;
}

function recoveryHeadersEqual(a: RecoveryHeader, b: RecoveryHeader): boolean {
  return (
    hexEq(a.vaultId, b.vaultId) &&
    roleAuthEqual(a.controller, b.controller) &&
    addressesEqual(a.refundAddress, b.refundAddress) &&
    a.deadlinePosixMs === b.deadlinePosixMs
  );
}

/** Collect CIP-113 `programmableLogicGlobal` + `transferValidator` withdraw-zero hashes for spent PLB inputs. */
export function collectSpentPlbWithdrawScripts(
  vault: VaultKeeperConfig,
  spentInputs: readonly Utxo[],
): Hash28[] {
  const { terms } = vault.config;
  const out: Hash28[] = [];
  const add = (plBase: Hash28, plGlobal: Hash28, policy: Hash28 | null, tv?: Hash28) => {
    const matched = spentInputs.filter(
      (i) => i.address.paymentCredential.type === "Script" && hexEq(i.address.paymentCredential.hash, plBase),
    );
    if (matched.length === 0) return;
    out.push(plGlobal);
    if (tv !== undefined && (policy === null || matched.some((i) => utxoHasPolicy(i, policy)))) {
      out.push(tv);
    }
  };
  if (terms.underlyingCip113 !== null) {
    add(
      terms.underlyingCip113.programmableLogicBase,
      terms.underlyingCip113.programmableLogicGlobal,
      terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
      vault.cip113?.underlying?.transferValidator,
    );
  }
  if (terms.shareProfile.kind === "Cip113Programmable") {
    add(
      terms.shareProfile.protocol.programmableLogicBase,
      terms.shareProfile.protocol.programmableLogicGlobal,
      terms.shareProfile.sharePolicy,
      vault.cip113?.share?.transferValidator ?? terms.shareProfile.transferValidator,
    );
  }
  for (const epCtx of vault.cip113?.extraProtocols ?? []) {
    add(epCtx.protocol.programmableLogicBase, epCtx.protocol.programmableLogicGlobal, null, epCtx.transferValidator);
  }
  return out;
}

/**
 * Compute exact pro-rata `(exitLiquidity, fillNum, fillDen)` for `LockEpochReady` with Risk-2
 * `owedFees` cash protection (`exitLiquidity <= max(0, idleAssets - owedFeesAfter)`) and strict
 * `validateLockEpochReadyBounds` solvency verification.
 */
export function computeProRataLockParams(params: {
  readonly idleAssets: bigint;
  readonly e0: bigint;
  readonly sPre: bigint;
  readonly virtualAssets: bigint;
  readonly virtualShares: bigint;
  readonly health: HealthState;
  readonly feesSchedule: FeeSchedule;
  readonly feesIn: FeeState | null;
  readonly totalSealedRedemptions: bigint;
  readonly txLower: bigint;
}): ProRataLockParamsResult {
  const {
    idleAssets, e0, sPre, virtualAssets, virtualShares, health, feesSchedule, feesIn,
    totalSealedRedemptions, txLower,
  } = params;
  const acc = accrueFees(e0, sPre, virtualAssets, virtualShares, health, feesSchedule, feesIn, txLower);
  const owedFeesAfter = owedFeesOf(acc.feesPre);
  const feeProtectedIdle = idleAssets > owedFeesAfter ? idleAssets - owedFeesAfter : 0n;
  const effectiveExitBps = health.kind === "Closing" && !health.insolvent ? 0n : feesSchedule.exitBps;

  if (!(acc.ePre > 0n || (acc.ePre === 0n && sPre === 0n))) {
    return {
      ok: false, reason: "post_accrual_insolvent",
      requiredFullNet: 0n, requiredFullGross: 0n, cashShortfall: false, feeProtectedIdle,
    };
  }
  if (totalSealedRedemptions === 0n) {
    const bounds = validateLockEpochReadyBounds({
      idleAssets, ePre: acc.ePre, sPre, virtualAssets, virtualShares,
      totalSealedRedemptions: 0n, exitLiquidity: 0n, fillNum: 1n, fillDen: 1n, effectiveExitBps,
      owedFeesPost: owedFeesAfter,
    });
    if (!bounds.ok) {
      return {
        ok: false, reason: bounds.reason ?? "invalid_lock_bounds",
        requiredFullNet: 0n, requiredFullGross: 0n, cashShortfall: false, feeProtectedIdle,
      };
    }
    return {
      ok: true, exitLiquidity: 0n, fillNum: 1n, fillDen: 1n, isFullFill: true,
      fillBps: BPS_DENOM, requiredFullNet: 0n, requiredFullGross: 0n, cashShortfall: false,
      feeProtectedIdle, bounds,
    };
  }
  if (totalSealedRedemptions > sPre) {
    return {
      ok: false, reason: "sealed_redemptions_exceed_supply",
      requiredFullNet: 0n, requiredFullGross: 0n, cashShortfall: false, feeProtectedIdle,
    };
  }

  const xLock = acc.ePre + virtualAssets;
  const yLock = sPre + virtualShares;
  const fullGross = floorDiv(totalSealedRedemptions * xLock, yLock);
  const requiredFullNet = fullGross - feeTotal(fullGross, effectiveExitBps);
  const cashShortfall = owedFeesAfter + fullGross > idleAssets;
  const isFullDrainCandidate =
    totalSealedRedemptions === sPre &&
    effectiveExitBps === 0n &&
    sPre > 0n &&
    floorDiv((sPre - 1n) * xLock, yLock) < acc.ePre;
  const equityCapFull = isFullDrainCandidate ? acc.ePre : (acc.ePre > 0n ? acc.ePre - 1n : 0n);
  const maxGrossFull = feeProtectedIdle < equityCapFull ? feeProtectedIdle : equityCapFull;

  if (fullGross <= maxGrossFull) {
    if (owedFeesAfter + fullGross > idleAssets || owedFeesAfter + requiredFullNet > idleAssets) {
      return {
        ok: false, reason: "insufficient_exit_liquidity",
        requiredFullNet, requiredFullGross: fullGross, cashShortfall, feeProtectedIdle,
      };
    }
    if (!(fullGross < acc.ePre || (fullGross === acc.ePre && isFullDrainCandidate))) {
      return {
        ok: false, reason: "invalid_lock_bounds",
        requiredFullNet, requiredFullGross: fullGross, cashShortfall, feeProtectedIdle,
      };
    }
    const bounds = validateLockEpochReadyBounds({
      idleAssets, ePre: acc.ePre, sPre, virtualAssets, virtualShares,
      totalSealedRedemptions, exitLiquidity: requiredFullNet, fillNum: 1n, fillDen: 1n, effectiveExitBps,
      owedFeesPost: owedFeesAfter,
    });
    if (!bounds.ok) {
      return {
        ok: false, reason: bounds.reason ?? "invalid_lock_bounds",
        requiredFullNet, requiredFullGross: fullGross, cashShortfall, feeProtectedIdle,
      };
    }
    return {
      ok: true, exitLiquidity: requiredFullNet, fillNum: 1n, fillDen: 1n, isFullFill: true,
      fillBps: BPS_DENOM, requiredFullNet, requiredFullGross: fullGross, cashShortfall,
      feeProtectedIdle, bounds,
    };
  }

  const maxGrossFromCash = feeProtectedIdle;
  const maxGrossFromEquity = acc.ePre > 0n ? acc.ePre - 1n : 0n;
  const maxGross = maxGrossFromCash < maxGrossFromEquity ? maxGrossFromCash : maxGrossFromEquity;
  if (maxGross <= 0n) {
    return {
      ok: false,
      reason: maxGrossFromCash <= 0n ? "insufficient_exit_liquidity" : "invalid_lock_bounds",
      requiredFullNet,
      requiredFullGross: fullGross,
      cashShortfall,
      feeProtectedIdle,
    };
  }
  const rawShares = floorDiv((maxGross + 1n) * yLock - 1n, xLock);
  const maxFillShares = rawShares < totalSealedRedemptions ? rawShares : totalSealedRedemptions;
  if (maxFillShares <= 0n) {
    return {
      ok: false,
      reason: maxGrossFromCash <= maxGrossFromEquity ? "insufficient_exit_liquidity" : "invalid_lock_bounds",
      requiredFullNet,
      requiredFullGross: fullGross,
      cashShortfall,
      feeProtectedIdle,
    };
  }
  const gDiv = gcdBigInt(maxFillShares, totalSealedRedemptions);
  const fillNum = maxFillShares / gDiv;
  const fillDen = totalSealedRedemptions / gDiv;
  const sFillMax = floorDiv(totalSealedRedemptions * fillNum, fillDen);
  const grossOut = floorDiv(sFillMax * xLock, yLock);
  const exitLiquidity = grossOut - feeTotal(grossOut, effectiveExitBps);
  const fullDrainOk =
    totalSealedRedemptions === sPre &&
    fillNum === fillDen &&
    effectiveExitBps === 0n &&
    sPre > 0n &&
    floorDiv((sPre - 1n) * xLock, yLock) < acc.ePre;
  if (owedFeesAfter + grossOut > idleAssets || owedFeesAfter + exitLiquidity > idleAssets) {
    return {
      ok: false, reason: "insufficient_exit_liquidity",
      requiredFullNet, requiredFullGross: fullGross, cashShortfall, feeProtectedIdle,
    };
  }
  if (!(grossOut < acc.ePre || (grossOut === acc.ePre && fullDrainOk))) {
    return {
      ok: false, reason: "invalid_lock_bounds",
      requiredFullNet, requiredFullGross: fullGross, cashShortfall, feeProtectedIdle,
    };
  }
  const bounds = validateLockEpochReadyBounds({
    idleAssets, ePre: acc.ePre, sPre, virtualAssets, virtualShares,
    totalSealedRedemptions, exitLiquidity, fillNum, fillDen, effectiveExitBps,
    owedFeesPost: owedFeesAfter,
  });
  if (!bounds.ok) {
    return {
      ok: false, reason: bounds.reason ?? "invalid_lock_bounds",
      requiredFullNet, requiredFullGross: fullGross, cashShortfall, feeProtectedIdle,
    };
  }
  return {
    ok: true, exitLiquidity, fillNum, fillDen, isFullFill: fillNum === fillDen,
    fillBps: floorDiv(fillNum * BPS_DENOM, fillDen), requiredFullNet, requiredFullGross: fullGross,
    cashShortfall, feeProtectedIdle, bounds,
  };
}

/**
 * Independently verify Tier-2 `EpochLogic` withdrawal redeemer (`vaultId`, `stateInputRef`,
 * exact action variant, and exact payload) directly from decoded Conway CBOR before signing.
 */
export function verifyEpochActionInCbor(
  evaluated: EvaluatedTx,
  config: ConfigDatum,
  stateInputRef: OutputReference,
  planned: ExpectedEpochAction,
): void {
  if (config.modules.epochLogic === null) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: epoch_logic not configured`);
  }
  const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
  const epochLogicHash = config.modules.epochLogic.toLowerCase();
  const sortedWd = [...decoded.body.withdrawals].sort(compareLedgerRewardAccount);
  const wdIdx = sortedWd.findIndex(
    (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === epochLogicHash,
  );
  if (wdIdx < 0) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: missing epoch_logic withdrawal`);
  }
  if (sortedWd[wdIdx]!.lovelace !== 0n) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: epoch_logic withdrawal must be 0 lovelace`);
  }
  const wdRed = decoded.witnessSet.redeemers.find((r) => r.tag === "withdraw" && r.index === wdIdx);
  if (!wdRed) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: missing epoch_logic withdraw redeemer`);
  }
  let epochRed;
  try {
    epochRed = decodeEpochLogicRedeemer(wdRed.data);
  } catch {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: invalid EpochLogicRedeemer`);
  }
  if (!hexEq(epochRed.vaultId, config.vaultId)) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: redeemer vaultId mismatch`);
  }
  if (compareOutRef(epochRed.stateInputRef, stateInputRef) !== 0) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: redeemer stateInputRef mismatch`);
  }
  if (epochRed.stateOutput >= decoded.body.outputs.length) {
    throw new Error(`Epoch.${planned.action} CBOR verification failed: stateOutput out of bounds`);
  }
  if (epochRed.action.kind !== planned.action) {
    throw new Error(
      `Epoch.${planned.action} CBOR verification failed: redeemer action mismatch (expected ${planned.action}, got ${epochRed.action.kind})`,
    );
  }
  if (planned.action === "SealEpoch" && epochRed.action.kind === "SealEpoch") {
    if (
      epochRed.action.sealedDeposits !== planned.sealedDeposits ||
      epochRed.action.sealedRedemptions !== planned.sealedRedemptions
    ) {
      throw new Error(
        `Epoch.SealEpoch CBOR verification failed: sealed totals mismatch (expected [${planned.sealedDeposits}, ${planned.sealedRedemptions}], got [${epochRed.action.sealedDeposits}, ${epochRed.action.sealedRedemptions}])`,
      );
    }
  } else if (planned.action === "LockEpochReady" && epochRed.action.kind === "LockEpochReady") {
    if (
      epochRed.action.exitLiquidity !== planned.exitLiquidity ||
      epochRed.action.fillNum !== planned.fillNum ||
      epochRed.action.fillDen !== planned.fillDen
    ) {
      throw new Error(
        `Epoch.LockEpochReady CBOR verification failed: lock parameters mismatch (expected [${planned.exitLiquidity}, ${planned.fillNum}/${planned.fillDen}], got [${epochRed.action.exitLiquidity}, ${epochRed.action.fillNum}/${epochRed.action.fillDen}])`,
      );
    }
  }
}

/**
 * Independently verify Tier-2 `Epoch.SettleBatch` delivery outputs and partial-fill remainder
 * UTxOs (2-output standard & 4-output CIP-113 splits) directly from decoded Conway CBOR.
 */
export function verifyBatchOutputsInCbor(
  evaluated: EvaluatedTx,
  config: ConfigDatum,
  stateInputRef: OutputReference,
  epochId: bigint,
  selected: readonly EpochSimulatedCandidate[],
): void {
  const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
  const batchLogicHash = config.modules.batchLogic!.toLowerCase();
  const sortedWd = [...decoded.body.withdrawals].sort(compareLedgerRewardAccount);
  const wdIdx = sortedWd.findIndex((w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === batchLogicHash);
  if (wdIdx < 0) throw new Error("Epoch.SettleBatch CBOR verification failed: missing batch_logic withdrawal");
  if (sortedWd[wdIdx]!.lovelace !== 0n) {
    throw new Error("Epoch.SettleBatch CBOR verification failed: batch_logic withdrawal must be 0 lovelace");
  }
  const wdRed = decoded.witnessSet.redeemers.find((r) => r.tag === "withdraw" && r.index === wdIdx);
  if (!wdRed) throw new Error("Epoch.SettleBatch CBOR verification failed: missing batch_logic withdraw redeemer");
  const batchRed = decodeBatchLogicRedeemer(wdRed.data);
  if (!hexEq(batchRed.vaultId, config.vaultId)) {
    throw new Error("Epoch.SettleBatch CBOR verification failed: redeemer vaultId mismatch");
  }
  if (compareOutRef(batchRed.stateInputRef, stateInputRef) !== 0) {
    throw new Error("Epoch.SettleBatch CBOR verification failed: redeemer stateInputRef mismatch");
  }
  if (batchRed.entries.length !== selected.length) {
    throw new Error(`Epoch.SettleBatch CBOR verification failed: entry count ${batchRed.entries.length} !== ${selected.length}`);
  }
  const seenOutputs = new Set<number>([batchRed.stateOutput]);
  const claimOutputIndex = (idx: number, label: string): void => {
    if (seenOutputs.has(idx)) {
      throw new Error(`Epoch.SettleBatch CBOR verification failed: output index collision at ${idx} (${label})`);
    }
    seenOutputs.add(idx);
  };
  if (batchRed.settlerRewardOutput !== null) {
    claimOutputIndex(batchRed.settlerRewardOutput, "settlerRewardOutput");
  }

  const shareAsset = shareAssetOf(config.vaultId, config.terms.shareProfile);
  const shareKey = shareAsset.kind === "NativeAsset" ? assetKey(shareAsset.policy, shareAsset.name).toLowerCase() : null;

  for (let i = 0; i < selected.length; i++) {
    const sel = selected[i]!;
    const entry = batchRed.entries[i]!;
    const body = sel.item.request.economicBody;
    if (compareOutRef(entry.requestRef, sel.item.requestUtxo.ref) !== 0) {
      throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] requestRef mismatch`);
    }
    if (entry.topupLovelace !== 0n) {
      throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] non-zero topupLovelace (${entry.topupLovelace})`);
    }
    claimOutputIndex(entry.outputIndex, `entry[${i}].outputIndex`);
    const delOut = decoded.body.outputs[entry.outputIndex];
    if (!delOut) throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] outputIndex out of bounds`);
    const entKey = sel.entAsset.kind === "NativeAsset" ? assetKey(sel.entAsset.policy, sel.entAsset.name).toLowerCase() : null;

    if (body.deliveryMode === "DirectDelivery") {
      if (!addressesEqual(delOut.address, body.receiver)) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] DirectDelivery address mismatch`);
      }
      const paidQty = entKey === null ? delOut.value.lovelace : sumAsset(delOut.value.assets, entKey);
      if (paidQty < sel.entQty || delOut.value.lovelace < sel.expectedDeliveryAda) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] DirectDelivery value below expected`);
      }
      if (delOut.inlineDatum === null) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] DirectDelivery anti-double-satisfaction tag missing`);
      }
      let tagRef: OutputReference;
      try {
        tagRef = decodeOutputReference(delOut.inlineDatum);
      } catch {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] DirectDelivery anti-double-satisfaction tag invalid`);
      }
      if (compareOutRef(tagRef, entry.requestRef) !== 0) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] DirectDelivery anti-double-satisfaction tag mismatch`);
      }
    } else {
      if (
        delOut.address.paymentCredential.type !== "Script" ||
        !hexEq(delOut.address.paymentCredential.hash, config.modules.claimScript!) ||
        delOut.address.stakeCredential !== null
      ) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] FundedClaim address mismatch`);
      }
      if (delOut.inlineDatum === null) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] FundedClaim missing ClaimDatum`);
      }
      let claimDatum;
      try {
        claimDatum = decodeClaimDatum(delOut.inlineDatum);
      } catch {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] invalid FundedClaim ClaimDatum`);
      }
      const expectedCarriedLovelace =
        sel.entPlBase === null && sel.entAsset.kind === "Ada"
          ? delOut.value.lovelace - sel.entQty
          : delOut.value.lovelace;
      if (
        !hexEq(claimDatum.vaultId, config.vaultId) ||
        compareOutRef(claimDatum.requestRef, entry.requestRef) !== 0 ||
        compareOutRef(claimDatum.stateRef, stateInputRef) !== 0 ||
        !assetsEqual(claimDatum.asset, sel.entAsset) ||
        claimDatum.economicQuantity !== sel.entQty ||
        !addressesEqual(claimDatum.receiver, body.receiver) ||
        expectedCarriedLovelace < 0n ||
        claimDatum.carriedLovelace !== expectedCarriedLovelace
      ) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] FundedClaim ClaimDatum mismatch`);
      }
      if (sel.entPlBase === null) {
        if (entKey === null) {
          if (delOut.value.lovelace !== sel.expectedDeliveryAda || nonZeroAssets(delOut.value.assets).length !== 0) {
            throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] FundedClaim ADA value mismatch`);
          }
        } else {
          if (delOut.value.lovelace !== sel.expectedDeliveryAda || !hasExactSingleAsset(delOut.value.assets, entKey, sel.entQty)) {
            throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] FundedClaim value mismatch`);
          }
        }
      } else {
        if (nonZeroAssets(delOut.value.assets).length !== 0) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] Branch-B FundedClaim must hold pure ADA`);
        }
        claimOutputIndex(entry.outputIndex + 1, `entry[${i}].claimEscrowOutput`);
        const escOut = decoded.body.outputs[entry.outputIndex + 1];
        const expectedEscAddr = claimEscrowAddress(sel.entPlBase, config.modules.claimScript!);
        if (!escOut || !addressesEqual(escOut.address, expectedEscAddr) || escOut.inlineDatum === null) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] missing CIP-113 ClaimEscrow output`);
        }
        let escDatum;
        try {
          escDatum = decodeClaimEscrowDatum(escOut.inlineDatum);
        } catch {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] invalid CIP-113 ClaimEscrowDatum`);
        }
        if (
          escDatum.claimOutputIndex !== entry.outputIndex ||
          compareOutRef(escDatum.requestRef, entry.requestRef) !== 0
        ) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] CIP-113 ClaimEscrowDatum mismatch`);
        }
        if (
          entKey === null ||
          !hasExactSingleAsset(escOut.value.assets, entKey, sel.entQty) ||
          delOut.value.lovelace + escOut.value.lovelace !== sel.expectedDeliveryAda
        ) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] CIP-113 FundedClaim value mismatch`);
        }
      }
    }

    if (sel.remainderPlan === null) {
      if (entry.remainderOutput !== null) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] unexpected remainderOutput on full fill`);
      }
    } else {
      if (entry.remainderOutput === null) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] missing remainderOutput on partial fill`);
      }
      claimOutputIndex(entry.remainderOutput, `entry[${i}].remainderOutput`);
      const remOut = decoded.body.outputs[entry.remainderOutput];
      if (
        !remOut ||
        remOut.address.paymentCredential.type !== "Script" ||
        !hexEq(remOut.address.paymentCredential.hash, config.modules.requestGuard) ||
        remOut.address.stakeCredential !== null ||
        remOut.inlineDatum === null
      ) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] invalid remainder RequestDatum output`);
      }
      let remDatum;
      try {
        remDatum = decodeRequestDatum(remOut.inlineDatum);
      } catch {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] invalid remainder RequestDatum`);
      }
      const rp = sel.remainderPlan;
      if (
        !recoveryHeadersEqual(remDatum.recovery, sel.item.request.recovery) ||
        remDatum.economicBody.configVersion !== body.configVersion ||
        remDatum.economicBody.kind !== "RedeemExactShares" ||
        remDatum.economicBody.offered !== rp.remainder ||
        remDatum.economicBody.minimumOutput !== rp.remainderMinOut ||
        !addressesEqual(remDatum.economicBody.receiver, body.receiver) ||
        remDatum.economicBody.deliveryMode !== body.deliveryMode ||
        remDatum.economicBody.carryLovelace !== rp.carryRem ||
        remDatum.economicBody.settlerFee !== rp.settlerFeeRem ||
        !remDatum.economicBody.allowPartialFill ||
        remDatum.economicBody.epochId !== epochId + 1n ||
        remOut.value.lovelace !== rp.carryRem + rp.settlerFeeRem
      ) {
        throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] remainder RequestDatum mismatch`);
      }
      if (sel.escPlBase === null) {
        if (shareKey === null || !hasExactSingleAsset(remOut.value.assets, shareKey, rp.remainder)) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] remainder share quantity mismatch`);
        }
      } else {
        if (nonZeroAssets(remOut.value.assets).length !== 0) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] CIP-113 remainder RequestDatum must hold pure ADA`);
        }
        claimOutputIndex(entry.remainderOutput + 1, `entry[${i}].remainderEscrowOutput`);
        const remEsc = decoded.body.outputs[entry.remainderOutput + 1];
        const expectedRemEscAddr = requestEscrowAddress(sel.escPlBase, config.modules.requestGuard);
        if (!remEsc || !addressesEqual(remEsc.address, expectedRemEscAddr) || remEsc.inlineDatum === null) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] missing CIP-113 remainder RequestEscrow output`);
        }
        let remEscDatum;
        try {
          remEscDatum = decodeRequestEscrowDatum(remEsc.inlineDatum);
        } catch {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] invalid CIP-113 remainder RequestEscrowDatum`);
        }
        if (
          remEscDatum.pairOutputIndex !== entry.remainderOutput ||
          !recoveryHeadersEqual(remEscDatum.recovery, sel.item.request.recovery) ||
          remEsc.value.lovelace !== rp.vERem ||
          shareKey === null ||
          !hasExactSingleAsset(remEsc.value.assets, shareKey, rp.remainder)
        ) {
          throw new Error(`Epoch.SettleBatch CBOR verification failed: entry[${i}] CIP-113 remainder RequestEscrow mismatch`);
        }
      }
    }
  }
}
