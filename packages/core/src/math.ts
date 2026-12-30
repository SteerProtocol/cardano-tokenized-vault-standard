// 128-bit exact BigInt CVS-WIRE-3 economic math (matches lib/cvs/math.ak, CVS-CORE §4–§5, CVS-SYNC §4, CVS-ASYNC §7)
// STRICT: Zero Node globals, zero WASM.

import {
  BPS_DENOM,
  MAX_ENTRY_EXIT_BPS,
  MAX_MGMT_BPS,
  MAX_PERF_BPS,
  MGMT_FEE_DENOM,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  POSIX_MS_MAX,
  SQTY_MAX,
  SQTY_MIN,
  UQTY_MAX,
} from "./constants.ts";
import type {
  FeeSchedule,
  FeeState,
  HealthState,
  PauseState,
  StateDatum,
  VaultTerms,
} from "./types.ts";

export interface Quote {
  readonly gross: bigint;
  readonly fee: bigint;
  readonly net: bigint;
  readonly shares: bigint;
}

export interface AccrualResult {
  readonly fMgmt: bigint;
  readonly fPerf: bigint;
  readonly fTotal: bigint;
  readonly ePre: bigint;
  readonly feesPre: FeeState | null;
}

export interface BulkShareClaimResult {
  readonly feeShares: bigint;
  readonly fSettled: bigint;
  readonly owedFeesNext: bigint;
  readonly supplyNext: bigint;
  readonly eHoldNext: bigint;
  readonly feesPost?: FeeState | null;
}

export interface PartialFillResult {
  readonly filledOffered: bigint;
  readonly remainderOffered: bigint;
  readonly settledMinimumOutput: bigint;
  readonly remainderMinimumOutput: bigint;
}

export interface PartialFillSplitParams {
  readonly offered: bigint;
  readonly minimumOutput: bigint;
  readonly carryLovelace: bigint;
  readonly settlerFee: bigint;
  readonly fillNumerator: bigint;
  readonly fillDenominator: bigint;
  readonly minPartialRemainder: bigint;
}

export interface PartialFillSplitResult {
  readonly filled: bigint;
  readonly remainder: bigint;
  readonly isFullFill: boolean;
  readonly settledMinOut: bigint;
  readonly remainderMinOut: bigint;
  readonly settlerFeeRem: bigint;
  readonly settlerFeeEarned: bigint;
  readonly minCarryRem: bigint;
}

export interface LockEpochReadyBoundsParams {
  readonly idleAssets: bigint;
  readonly ePre: bigint;
  readonly sPre: bigint;
  readonly virtualAssets: bigint;
  readonly virtualShares: bigint;
  readonly totalSealedRedemptions: bigint;
  readonly exitLiquidity: bigint;
  readonly fillNum: bigint;
  readonly fillDen: bigint;
  readonly effectiveExitBps: bigint;
  readonly owedFeesPost?: bigint;
}

export interface LockEpochReadyBoundsResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly xLock: bigint;
  readonly yLock: bigint;
  readonly isFullDrainException: boolean;
  readonly maxFillShares: bigint;
  readonly minRequiredExitLiquidity: bigint;
}

export function validUQty(x: bigint): boolean {
  return x >= 0n && x <= UQTY_MAX;
}

export function validUQtyPos(x: bigint): boolean {
  return x >= 1n && x <= UQTY_MAX;
}

export function validSQty(x: bigint): boolean {
  return x >= SQTY_MIN && x <= SQTY_MAX;
}

export function validPosixMs(x: bigint): boolean {
  return x >= 0n && x <= POSIX_MS_MAX;
}

export function floorDiv(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) {
    throw new Error(`Invalid floorDiv operands: ${a.toString()} / ${b.toString()}`);
  }
  return a / b;
}

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) {
    throw new Error(`Invalid ceilDiv operands: ${a.toString()} / ${b.toString()}`);
  }
  return a === 0n ? 0n : (a + b - 1n) / b;
}

export function feeRaw(netAmount: bigint, bps: bigint): bigint {
  if (netAmount < 0n || bps < 0n) {
    throw new Error(
      `Invalid feeRaw operands: netAmount=${netAmount.toString()}, bps=${bps.toString()}`,
    );
  }
  if (bps === 0n) return 0n;
  return ceilDiv(netAmount * bps, BPS_DENOM);
}

export function feeTotal(grossAmount: bigint, bps: bigint): bigint {
  if (grossAmount < 0n || bps < 0n) {
    throw new Error(
      `Invalid feeTotal operands: grossAmount=${grossAmount.toString()}, bps=${bps.toString()}`,
    );
  }
  if (bps === 0n) return 0n;
  return ceilDiv(grossAmount * bps, BPS_DENOM + bps);
}

export function convertToSharesDown(
  assets: bigint,
  e: bigint,
  s: bigint,
  va = 1n,
  vs = 1n,
): bigint {
  if (assets < 0n || e < 0n || s < 0n || va < 1n || vs < 1n) {
    throw new Error("Invalid convertToSharesDown operands");
  }
  return floorDiv(assets * (s + vs), e + va);
}

export function convertToSharesUp(
  assets: bigint,
  e: bigint,
  s: bigint,
  va = 1n,
  vs = 1n,
): bigint {
  if (assets < 0n || e < 0n || s < 0n || va < 1n || vs < 1n) {
    throw new Error("Invalid convertToSharesUp operands");
  }
  return ceilDiv(assets * (s + vs), e + va);
}

export function convertToAssetsDown(
  shares: bigint,
  e: bigint,
  s: bigint,
  va = 1n,
  vs = 1n,
): bigint {
  if (shares < 0n || e < 0n || s < 0n || va < 1n || vs < 1n) {
    throw new Error("Invalid convertToAssetsDown operands");
  }
  return floorDiv(shares * (e + va), s + vs);
}

export function convertToAssetsUp(
  shares: bigint,
  e: bigint,
  s: bigint,
  va = 1n,
  vs = 1n,
): bigint {
  if (shares < 0n || e < 0n || s < 0n || va < 1n || vs < 1n) {
    throw new Error("Invalid convertToAssetsUp operands");
  }
  return ceilDiv(shares * (e + va), s + vs);
}

export function quoteDeposit(
  e: bigint,
  s: bigint,
  va: bigint,
  vs: bigint,
  entryBps: bigint,
  grossAssets: bigint,
): Quote {
  const fee = feeTotal(grossAssets, entryBps);
  const net = grossAssets - fee;
  const shares = convertToSharesDown(net, e, s, va, vs);
  return { gross: grossAssets, fee, net, shares };
}

export function quoteMint(
  e: bigint,
  s: bigint,
  va: bigint,
  vs: bigint,
  entryBps: bigint,
  exactShares: bigint,
): Quote {
  const net = convertToAssetsUp(exactShares, e, s, va, vs);
  const fee = feeRaw(net, entryBps);
  const gross = net + fee;
  return { gross, fee, net, shares: exactShares };
}

export function quoteWithdraw(
  e: bigint,
  s: bigint,
  va: bigint,
  vs: bigint,
  exitBps: bigint,
  netAssets: bigint,
): Quote {
  const fee = feeRaw(netAssets, exitBps);
  const gross = netAssets + fee;
  const shares = convertToSharesUp(gross, e, s, va, vs);
  return { gross, fee, net: netAssets, shares };
}

export function quoteRedeem(
  e: bigint,
  s: bigint,
  va: bigint,
  vs: bigint,
  exitBps: bigint,
  exactShares: bigint,
): Quote {
  const gross = convertToAssetsDown(exactShares, e, s, va, vs);
  const fee = feeTotal(gross, exitBps);
  const net = gross - fee;
  return { gross, fee, net, shares: exactShares };
}

export function owedFeesOf(fees: FeeState | null): bigint {
  return fees === null ? 0n : fees.owedFees;
}

export function evalPause(
  pause: PauseState | null,
  txLower: bigint | null,
): { readonly effectiveFlags: number; readonly pauseNext: PauseState | null } {
  if (pause === null) return { effectiveFlags: 0, pauseNext: null };
  if (txLower !== null && txLower >= pause.expiresAt) {
    return { effectiveFlags: 0, pauseNext: null };
  }
  return { effectiveFlags: pause.flags, pauseNext: pause };
}

/**
 * Unified `owed_fees` management + virtual-offset HWM performance fee accrual (CVS-CORE §5.1).
 * Matches `lib/cvs/math.ak::accrue_fees` bit-for-bit.
 */
export function accrueFees(
  eTotal: bigint,
  supply: bigint,
  va: bigint,
  vs: bigint,
  health: HealthState,
  schedule: FeeSchedule,
  feesIn: FeeState | null,
  txLower: bigint | null,
): AccrualResult {
  if (
    supply < 0n ||
    va < 1n ||
    vs < 1n ||
    schedule.managementBps < 0n ||
    schedule.managementBps > MAX_MGMT_BPS ||
    schedule.performanceBps < 0n ||
    schedule.performanceBps > MAX_PERF_BPS
  ) {
    throw new Error("Invalid accrueFees operands");
  }
  if (feesIn === null) {
    return { fMgmt: 0n, fPerf: 0n, fTotal: 0n, ePre: eTotal, feesPre: null };
  }
  if (
    feesIn.owedFees < 0n ||
    feesIn.feeMgmtRem < 0n ||
    feesIn.lastFeeTimestamp < 0n ||
    feesIn.hwmNum < 1n ||
    feesIn.hwmDen < 1n
  ) {
    throw new Error("Invalid accrueFees FeeState fields");
  }
  const eHold0 = eTotal - feesIn.owedFees;
  if (schedule.managementBps === 0n && schedule.performanceBps === 0n) {
    return { fMgmt: 0n, fPerf: 0n, fTotal: 0n, ePre: eHold0, feesPre: feesIn };
  }
  if (txLower === null) {
    throw new Error("accrueFees requires finite txLower when management or performance fees are active");
  }
  if (txLower < feesIn.lastFeeTimestamp) {
    throw new Error("txLower must be >= lastFeeTimestamp");
  }
  if (supply === 0n || eHold0 <= 0n || health.kind !== "Healthy") {
    return {
      fMgmt: 0n,
      fPerf: 0n,
      fTotal: 0n,
      ePre: eHold0,
      feesPre: { ...feesIn, lastFeeTimestamp: txLower },
    };
  }
  const dt = txLower - feesIn.lastFeeTimestamp;
  let fMgmt = 0n;
  let remNext = feesIn.feeMgmtRem;
  if (schedule.managementBps > 0n && dt > 0n) {
    const num = feesIn.feeMgmtRem + eHold0 * schedule.managementBps * dt;
    const rawMgmt = floorDiv(num, MGMT_FEE_DENOM);
    if (rawMgmt >= eHold0) {
      fMgmt = floorDiv(
        eHold0 * schedule.managementBps * dt,
        MGMT_FEE_DENOM + schedule.managementBps * dt,
      );
      remNext = 0n;
    } else {
      fMgmt = rawMgmt;
      remNext = num % MGMT_FEE_DENOM;
    }
  }
  const e1 = eHold0 - fMgmt;
  let fPerf = 0n;
  let triggeredHigh = false;
  if (
    schedule.performanceBps > 0n &&
    (e1 + va) * feesIn.hwmDen > (supply + vs) * feesIn.hwmNum
  ) {
    triggeredHigh = true;
    const xHwm = ceilDiv((supply + vs) * feesIn.hwmNum, feesIn.hwmDen);
    const rawExcess = e1 + va > xHwm ? e1 + va - xHwm : 0n;
    const excess = rawExcess > e1 ? e1 : rawExcess;
    fPerf = floorDiv(excess * schedule.performanceBps, BPS_DENOM);
  }
  const fTotal = fMgmt + fPerf;
  const owedNext = feesIn.owedFees + fTotal;
  if (!validUQty(owedNext)) throw new Error("owedFees overflowed UQty");
  const ePre = eHold0 - fTotal;
  let hwmNumNext = feesIn.hwmNum;
  let hwmDenNext = feesIn.hwmDen;
  if (triggeredHigh) {
    hwmNumNext = ePre + va;
    hwmDenNext = supply + vs;
    if (!validUQty(hwmNumNext) || !validUQty(hwmDenNext)) {
      throw new Error("HWM overflowed UQty");
    }
  }
  return {
    fMgmt,
    fPerf,
    fTotal,
    ePre,
    feesPre: {
      owedFees: owedNext,
      feeMgmtRem: remNext,
      lastFeeTimestamp: txLower,
      hwmNum: hwmNumNext,
      hwmDen: hwmDenNext,
    },
  };
}

/**
 * HWM max-ratchet (used on re-entry S_0 == 0 -> S' > 0 AND post-ClaimFeeShares!).
 */
export function ratchetHwmOnReentry(
  fees: FeeState | null,
  ePost: bigint,
  sPost: bigint,
  va: bigint,
  vs: bigint,
): FeeState | null {
  if (ePost < 0n || sPost < 0n || va < 1n || vs < 1n) {
    throw new Error("Invalid ratchetHwmOnReentry operands");
  }
  if (fees === null) return null;
  if (fees.hwmNum < 1n || fees.hwmDen < 1n) {
    throw new Error("Invalid ratchetHwmOnReentry FeeState HWM bounds");
  }
  const hn = ePost + va;
  const hd = sPost + vs;
  if (hn * fees.hwmDen > hd * fees.hwmNum) {
    if (!validUQty(hn) || !validUQty(hd)) throw new Error("HWM ratchet overflowed UQty");
    return { ...fees, hwmNum: hn, hwmDen: hd };
  }
  return fees;
}

/**
 * Bulk `ClaimFeeShares` share-based fee claim (CVS-CORE §5.2 — virtual-offset ceil-settled pricing + optional HWM ratchet).
 * Guarantees zero holder dilution (even post-drawdown), zero arbitrage, zero dt=0 retry loop,
 * and zero dt=0 phantom performance-fee loop when paired with `ratchetHwmOnReentry`.
 */
export function calcClaimFeeShares(
  eTotal: bigint,
  supply: bigint,
  va: bigint,
  vs: bigint,
  owedFees: bigint,
  claimAmount: bigint,
  feesPre?: FeeState | null,
): BulkShareClaimResult {
  if (va < 1n || vs < 1n) throw new Error("ClaimFeeShares requires va >= 1 and vs >= 1");
  if (owedFees < 0n) throw new Error("ClaimFeeShares requires non-negative owedFees");
  if (feesPre !== undefined && owedFeesOf(feesPre) !== owedFees) {
    throw new Error("ClaimFeeShares feesPre.owedFees must equal owedFees");
  }
  if (supply <= 0n) throw new Error("ClaimFeeShares requires positive supply");
  if (claimAmount < 1n || claimAmount > owedFees) {
    throw new Error("ClaimFeeShares claimAmount out of bounds");
  }
  const eHold = eTotal - owedFees;
  if (eHold <= 0n) throw new Error("ClaimFeeShares requires positive holder equity");
  const feeShares = convertToSharesDown(claimAmount, eHold, supply, va, vs);
  if (feeShares < 1n) throw new Error("ClaimFeeShares yields 0 shares");
  const fSettled = convertToAssetsUp(feeShares, eHold, supply, va, vs);
  if (fSettled < 1n || fSettled > claimAmount) {
    throw new Error("ClaimFeeShares fSettled out of bounds");
  }
  const supplyNext = supply + feeShares;
  if (!validUQty(supplyNext)) throw new Error("ClaimFeeShares supplyNext overflowed UQty");
  const owedFeesNext = owedFees - fSettled;
  const eHoldNext = eTotal - owedFeesNext;
  const feesPost =
    feesPre === undefined
      ? undefined
      : ratchetHwmOnReentry(
          feesPre === null ? null : { ...feesPre, owedFees: owedFeesNext },
          eHoldNext,
          supplyNext,
          va,
          vs,
        );
  return {
    feeShares,
    fSettled,
    owedFeesNext,
    supplyNext,
    eHoldNext,
    feesPost,
  };
}

/**
 * Per-share virtual NAV circuit breaker check (CVS-MANAGED §3.7).
 */
export function navWithinCircuitBreaker(
  eHold0: bigint,
  supply: bigint,
  va: bigint,
  vs: bigint,
  anchorNum: bigint,
  anchorDen: bigint,
  maxNavDeviationBps: bigint,
): boolean {
  if (
    eHold0 < 0n ||
    supply < 0n ||
    va < 1n ||
    vs < 1n ||
    anchorNum < 1n ||
    anchorDen < 1n ||
    maxNavDeviationBps < 0n
  ) {
    throw new Error("Invalid navWithinCircuitBreaker operands");
  }
  if (maxNavDeviationBps === 0n || supply === 0n) return true;
  const lhs = (eHold0 + va) * anchorDen;
  const rhs = (supply + vs) * anchorNum;
  const diff = lhs >= rhs ? lhs - rhs : rhs - lhs;
  return diff * BPS_DENOM <= rhs * maxNavDeviationBps;
}

/**
 * InsolventWipeoutRedeem payout calculation (CVS-CORE §6.3).
 * Preserves `owedFees` on solvent `Closing(_, False)` dust burns!
 */
export function calcWipeoutRedeem(
  idleAssets: bigint,
  economicSupply: bigint,
  owedFees: bigint,
  health: HealthState,
  exactShares: bigint,
): { readonly assetsOut: bigint; readonly isInsolventMode: boolean } {
  if (health.kind !== "Insolvent" && health.kind !== "Closing") {
    throw new Error("calcWipeoutRedeem requires Insolvent or Closing health state");
  }
  if (idleAssets < 0n || owedFees < 0n) {
    throw new Error("calcWipeoutRedeem requires non-negative idleAssets and owedFees");
  }
  if (economicSupply <= 0n || exactShares < 1n || exactShares > economicSupply) {
    throw new Error("Invalid wipeout share quantity");
  }
  const isInsolventMode =
    health.kind === "Insolvent" || (health.kind === "Closing" && health.insolvent);
  const distributableIdle = isInsolventMode
    ? idleAssets
    : idleAssets > owedFees
      ? idleAssets - owedFees
      : 0n;
  const assetsOut = floorDiv(exactShares * distributableIdle, economicSupply);
  return { assetsOut, isInsolventMode };
}

/**
 * Pro-Rata Epoch Partial Fill with Sybil-resistant floor-down cap & complementary slippage (CVS-ASYNC §7).
 */
export function calcPartialFill(
  offered: bigint,
  minimumOutput: bigint,
  fillNumerator: bigint,
  fillDenominator: bigint,
  minPartialRemainder: bigint,
): PartialFillResult {
  if (
    !validUQtyPos(offered) ||
    !validUQtyPos(minimumOutput) ||
    !validUQty(minPartialRemainder) ||
    !validUQtyPos(fillDenominator) ||
    !validUQty(fillNumerator) ||
    fillNumerator > fillDenominator
  ) {
    throw new Error("Invalid calcPartialFill parameters");
  }
  const rawFilled = floorDiv(offered * fillNumerator, fillDenominator);
  const rawRemainder = offered - rawFilled;
  let filledOffered = rawFilled;
  let remainderOffered = rawRemainder;
  if (rawRemainder > 0n && rawRemainder < minPartialRemainder) {
    if (offered <= minPartialRemainder) {
      filledOffered = 0n;
      remainderOffered = offered;
    } else {
      remainderOffered = minPartialRemainder;
      filledOffered = offered - minPartialRemainder;
    }
  }
  const settledMinimumOutput =
    filledOffered === 0n ? 0n : ceilDiv(minimumOutput * filledOffered, offered);
  let remainderMinimumOutput = 0n;
  if (remainderOffered > 0n) {
    const rawRemMin = floorDiv(minimumOutput * remainderOffered, offered);
    remainderMinimumOutput = rawRemMin < 1n ? 1n : rawRemMin;
  }
  return {
    filledOffered,
    remainderOffered,
    settledMinimumOutput,
    remainderMinimumOutput,
  };
}

/**
 * Full Tier-2 pro-rata partial-fill remainder split per `CVS-ASYNC.md §7.4`:
 * wraps `calcPartialFill` and computes exact `settlerFeeRem`, `settlerFeeEarned`,
 * `minCarryRem`, `settledMinOut`, and `remainderMinOut`.
 */
export function calcPartialFillSplit(params: PartialFillSplitParams): PartialFillSplitResult {
  if (!validUQty(params.carryLovelace) || !validUQty(params.settlerFee)) {
    throw new Error("Invalid calcPartialFillSplit carryLovelace or settlerFee");
  }
  const base = calcPartialFill(
    params.offered,
    params.minimumOutput,
    params.fillNumerator,
    params.fillDenominator,
    params.minPartialRemainder,
  );
  const filled = base.filledOffered;
  const remainder = base.remainderOffered;
  const isFullFill = remainder === 0n;
  const settlerFeeRem = isFullFill ? 0n : floorDiv(params.settlerFee * remainder, params.offered);
  const settlerFeeEarned = params.settlerFee - settlerFeeRem;
  const minCarryRem = isFullFill ? 0n : floorDiv(params.carryLovelace * remainder, params.offered);
  return {
    filled,
    remainder,
    isFullFill,
    settledMinOut: base.settledMinimumOutput,
    remainderMinOut: base.remainderMinimumOutput,
    settlerFeeRem,
    settlerFeeEarned,
    minCarryRem,
  };
}

/**
 * Normative `LockEpochReady` liquidity, ratio, UQty, and anti-drain bounds validator
 * per `CVS-ASYNC.md §7.2` (Step 3).
 */
export function validateLockEpochReadyBounds(
  params: LockEpochReadyBoundsParams,
): LockEpochReadyBoundsResult {
  const {
    idleAssets,
    ePre,
    sPre,
    virtualAssets,
    virtualShares,
    totalSealedRedemptions,
    exitLiquidity,
    fillNum,
    fillDen,
    effectiveExitBps,
  } = params;
  const owedFeesPost = params.owedFeesPost ?? 0n;

  const fail = (
    reason: string,
    xLock = 0n,
    yLock = 0n,
    isFullDrainException = false,
    maxFillShares = 0n,
    minRequiredExitLiquidity = 0n,
  ): LockEpochReadyBoundsResult => ({
    ok: false,
    reason,
    xLock,
    yLock,
    isFullDrainException,
    maxFillShares,
    minRequiredExitLiquidity,
  });

  if (virtualAssets < 1n || virtualShares < 1n) {
    return fail("virtualAssets and virtualShares must be >= 1");
  }
  if (!validUQty(idleAssets)) {
    return fail("idleAssets out of UQty bounds");
  }
  if (!validUQty(sPre)) {
    return fail("sPre out of UQty bounds");
  }
  if (!validUQty(totalSealedRedemptions)) {
    return fail("totalSealedRedemptions out of UQty bounds");
  }
  if (!validUQty(exitLiquidity)) {
    return fail("exitLiquidity out of UQty bounds");
  }
  if (!validUQty(fillNum) || !validUQtyPos(fillDen)) {
    return fail("fillNum/fillDen out of UQty bounds");
  }
  if (!validUQty(owedFeesPost)) {
    return fail("owedFeesPost out of UQty bounds");
  }
  if (effectiveExitBps < 0n || effectiveExitBps > MAX_ENTRY_EXIT_BPS) {
    return fail("effectiveExitBps out of valid bps bounds");
  }
  if (!(ePre > 0n || (ePre === 0n && sPre === 0n))) {
    return fail("pre-epoch solvency violation (require ePre > 0 or (ePre == 0 && sPre == 0))");
  }

  const xLock = ePre + virtualAssets;
  const yLock = sPre + virtualShares;
  if (!validUQty(xLock) || !validUQty(yLock)) {
    return fail("locked epoch anchor (xLock, yLock) overflowed UQty", xLock, yLock);
  }

  if (totalSealedRedemptions === 0n) {
    if (exitLiquidity !== 0n || fillNum !== 1n || fillDen !== 1n) {
      return fail(
        "deposit-only epoch requires exitLiquidity == 0, fillNum == 1, fillDen == 1",
        xLock,
        yLock,
      );
    }
    return {
      ok: true,
      reason: null,
      xLock,
      yLock,
      isFullDrainException: false,
      maxFillShares: 0n,
      minRequiredExitLiquidity: 0n,
    };
  }

  if (totalSealedRedemptions > sPre) {
    return fail("totalSealedRedemptions exceeds economicSupply (sPre)", xLock, yLock);
  }
  if (fillNum < 1n || fillNum > fillDen) {
    return fail("redemption epoch requires 0 < fillNum <= fillDen", xLock, yLock);
  }

  const maxFillShares = floorDiv(totalSealedRedemptions * fillNum, fillDen);
  if (maxFillShares < 1n) {
    return fail(
      "redemption epoch requires maxFillShares (sFillMax) >= 1",
      xLock,
      yLock,
      false,
      maxFillShares,
    );
  }
  const maxGrossOut = floorDiv(maxFillShares * xLock, yLock);
  const minRequiredExitLiquidity = maxGrossOut - feeTotal(maxGrossOut, effectiveExitBps);
  const isFullDrainException =
    totalSealedRedemptions === sPre &&
    fillNum === fillDen &&
    effectiveExitBps === 0n &&
    floorDiv((sPre - 1n) * xLock, yLock) < ePre;

  const physicalCap = idleAssets < ePre ? idleAssets : ePre;
  if (exitLiquidity > physicalCap) {
    return fail(
      "exitLiquidity exceeds min(idleAssets, ePre)",
      xLock,
      yLock,
      isFullDrainException,
      maxFillShares,
      minRequiredExitLiquidity,
    );
  }
  if (owedFeesPost + exitLiquidity > idleAssets) {
    return fail(
      "owedFeesPost + exitLiquidity exceeds idleAssets",
      xLock,
      yLock,
      isFullDrainException,
      maxFillShares,
      minRequiredExitLiquidity,
    );
  }
  if (owedFeesPost + maxGrossOut > idleAssets) {
    return fail(
      "owedFeesPost + maxGrossOut exceeds idleAssets",
      xLock,
      yLock,
      isFullDrainException,
      maxFillShares,
      minRequiredExitLiquidity,
    );
  }
  if (exitLiquidity >= ePre && !isFullDrainException) {
    return fail(
      "exitLiquidity must be strictly < ePre unless all 4 exact full-drain conditions hold",
      xLock,
      yLock,
      isFullDrainException,
      maxFillShares,
      minRequiredExitLiquidity,
    );
  }
  if (!(maxGrossOut < ePre || (maxGrossOut === ePre && isFullDrainException))) {
    return fail(
      "maxGrossOut must be strictly < ePre unless all 4 exact full-drain conditions hold",
      xLock,
      yLock,
      isFullDrainException,
      maxFillShares,
      minRequiredExitLiquidity,
    );
  }
  if (minRequiredExitLiquidity > exitLiquidity) {
    return fail(
      "exitLiquidity is below pro-rata net payout solvency floor",
      xLock,
      yLock,
      isFullDrainException,
      maxFillShares,
      minRequiredExitLiquidity,
    );
  }

  return {
    ok: true,
    reason: null,
    xLock,
    yLock,
    isFullDrainException,
    maxFillShares,
    minRequiredExitLiquidity,
  };
}

// ----------------------------------------------------------------------------
// Exact O(1) Closed-Form ERC-4626 Limit Functions (CVS-SYNC §4)
// ----------------------------------------------------------------------------

interface SyncLimitContext {
  readonly e: bigint;
  readonly s: bigint;
  readonly idle: bigint;
  readonly owed: bigint;
  readonly feesPre: FeeState | null;
  readonly va: bigint;
  readonly vs: bigint;
  readonly x: bigint;
  readonly y: bigint;
  readonly entryBps: bigint;
  readonly effectiveExitBps: bigint;
  readonly effectivePause: number;
  readonly terms: VaultTerms;
  readonly state: StateDatum;
}

function prepareSyncLimitContext(
  terms: VaultTerms,
  state: StateDatum,
  e0: bigint,
  tNow: bigint,
): SyncLimitContext | null {
  if (state.sequence >= UQTY_MAX) return null;
  if (state.epoch !== null && state.epoch.phase !== "EpochOpen") return null;
  if ((terms.accountingProfile.kind === "ManagedVault") !== (state.managed !== null)) {
    return null;
  }
  if (
    state.fees === null &&
    (terms.fees.managementBps > 0n || terms.fees.performanceBps > 0n)
  ) {
    return null;
  }
  if (
    state.idleAssets < 0n ||
    state.economicSupply < 0n ||
    terms.virtualAssets < 1n ||
    terms.virtualShares < 1n ||
    terms.fees.entryBps < 0n ||
    terms.fees.entryBps > MAX_ENTRY_EXIT_BPS ||
    terms.fees.exitBps < 0n ||
    terms.fees.exitBps > MAX_ENTRY_EXIT_BPS ||
    terms.fees.managementBps < 0n ||
    terms.fees.managementBps > MAX_MGMT_BPS ||
    terms.fees.performanceBps < 0n ||
    terms.fees.performanceBps > MAX_PERF_BPS
  ) {
    return null;
  }
  const { effectiveFlags } = evalPause(state.pause, tNow);
  const owed0 = owedFeesOf(state.fees);
  const eHold0 = e0 - owed0;

  // ManagedVault circuit breaker check
  if (terms.accountingProfile.kind === "ManagedVault" && state.managed !== null) {
    const cb = terms.accountingProfile.maxNavDeviationBps;
    if (cb < 0n || state.managed.navAnchorNum < 1n || state.managed.navAnchorDen < 1n) {
      return null;
    }
    if (cb > 0n && state.economicSupply > 0n) {
      if (eHold0 <= 0n) return null;
      if (
        !navWithinCircuitBreaker(
          eHold0,
          state.economicSupply,
          terms.virtualAssets,
          terms.virtualShares,
          state.managed.navAnchorNum,
          state.managed.navAnchorDen,
          cb,
        )
      ) {
        return null;
      }
    }
  }

  // Dynamic solvency guard before accrual
  if (!(eHold0 > 0n || (eHold0 === 0n && state.economicSupply === 0n))) {
    return null;
  }

  if (
    state.fees !== null &&
    (terms.fees.managementBps > 0n || terms.fees.performanceBps > 0n) &&
    tNow < state.fees.lastFeeTimestamp
  ) {
    return null;
  }

  let acc: AccrualResult;
  try {
    acc = accrueFees(
      e0,
      state.economicSupply,
      terms.virtualAssets,
      terms.virtualShares,
      state.health,
      terms.fees,
      state.fees,
      tNow,
    );
  } catch {
    return null;
  }

  if (acc.ePre < 0n) return null;

  const owedPre = owedFeesOf(acc.feesPre);
  if (owedPre > UQTY_MAX) return null;

  const effectiveExitBps =
    state.health.kind === "Closing" && !state.health.insolvent ? 0n : terms.fees.exitBps;

  return {
    e: acc.ePre,
    s: state.economicSupply,
    idle: state.idleAssets,
    owed: owedPre,
    feesPre: acc.feesPre,
    va: terms.virtualAssets,
    vs: terms.virtualShares,
    x: acc.ePre + terms.virtualAssets,
    y: state.economicSupply + terms.virtualShares,
    entryBps: terms.fees.entryBps,
    effectiveExitBps,
    effectivePause: effectiveFlags,
    terms,
    state,
  };
}

function minBigInt(values: readonly bigint[]): bigint {
  let m = values[0]!;
  for (let i = 1; i < values.length; i++) {
    if (values[i]! < m) m = values[i]!;
  }
  return m;
}

function solveMaxDeposit(
  ctx: SyncLimitContext,
  maxEPost: bigint,
  maxSPost: bigint,
): bigint {
  if (ctx.e >= maxEPost || ctx.s >= maxSPost) return 0n;
  const capNet =
    ctx.terms.maxBacking === null
      ? maxEPost - ctx.e
      : ctx.terms.maxBacking > ctx.e
        ? ctx.terms.maxBacking - ctx.e
        : 0n;
  const maxSAdd = maxSPost - ctx.s;
  const maxNetForShares = floorDiv((maxSAdd + 1n) * ctx.x - 1n, ctx.y);
  const netMax = minBigInt([capNet, maxEPost - ctx.e, maxNetForShares]);
  if (netMax <= 0n) return 0n;

  const grossFromNet = floorDiv((netMax + 1n) * (BPS_DENOM + ctx.entryBps) - 1n, BPS_DENOM);
  const grossFromIdle = UQTY_MAX - ctx.idle;
  const grossFromOwed =
    ctx.entryBps === 0n
      ? UQTY_MAX
      : floorDiv((UQTY_MAX - ctx.owed) * (BPS_DENOM + ctx.entryBps), ctx.entryBps);

  const g = minBigInt([UQTY_MAX, grossFromNet, grossFromIdle, grossFromOwed]);
  if (g <= 0n) return 0n;
  const q = quoteDeposit(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.entryBps, g);
  return q.net > 0n && q.shares > 0n ? g : 0n;
}

function solveMaxMint(
  ctx: SyncLimitContext,
  maxEPost: bigint,
  maxSPost: bigint,
): bigint {
  if (ctx.e >= maxEPost || ctx.s >= maxSPost) return 0n;
  const capNet =
    ctx.terms.maxBacking === null
      ? maxEPost - ctx.e
      : ctx.terms.maxBacking > ctx.e
        ? ctx.terms.maxBacking - ctx.e
        : 0n;
  const grossMax = UQTY_MAX - ctx.idle;
  const netFromGross = floorDiv(grossMax * BPS_DENOM, BPS_DENOM + ctx.entryBps);
  const netFromOwed =
    ctx.entryBps === 0n
      ? UQTY_MAX
      : floorDiv((UQTY_MAX - ctx.owed) * BPS_DENOM, ctx.entryBps);
  const netMax = minBigInt([capNet, maxEPost - ctx.e, netFromGross, netFromOwed]);
  if (netMax <= 0n) return 0n;

  const sharesFromNet = floorDiv(netMax * ctx.y, ctx.x);
  const sMax = minBigInt([maxSPost - ctx.s, sharesFromNet]);
  if (sMax <= 0n) return 0n;
  const q = quoteMint(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.entryBps, sMax);
  return q.gross > 0n && q.gross <= grossMax && ctx.owed + q.fee <= UQTY_MAX ? sMax : 0n;
}

/** Max gross_assets for Deposit (CVS-SYNC §4.2). */
export function maxDeposit(
  terms: VaultTerms,
  state: StateDatum,
  e0: bigint,
  tNow: bigint,
): bigint {
  if ((terms.executionModes & MODE_SYNC_ENTRY) === 0) return 0n;
  if (state.health.kind !== "Healthy") return 0n;
  const ctx = prepareSyncLimitContext(terms, state, e0, tNow);
  if (ctx === null || (ctx.effectivePause & PAUSE_ENTRY) !== 0) return 0n;
  if (ctx.e >= UQTY_MAX || ctx.s >= UQTY_MAX || ctx.idle >= UQTY_MAX) return 0n;
  if (ctx.feesPre === null && ctx.entryBps > 0n) return 0n;

  let g = solveMaxDeposit(ctx, UQTY_MAX, UQTY_MAX);
  if (g <= 0n) return 0n;

  if (ctx.s === 0n && ctx.feesPre !== null) {
    const q = quoteDeposit(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.entryBps, g);
    const ePost = ctx.e + q.net;
    const sPost = ctx.s + q.shares;
    const triggersRatchet =
      (ePost + ctx.va) * ctx.feesPre.hwmDen > (sPost + ctx.vs) * ctx.feesPre.hwmNum;
    if (triggersRatchet && (ePost + ctx.va > UQTY_MAX || sPost + ctx.vs > UQTY_MAX)) {
      if (ctx.e >= UQTY_MAX - ctx.va || UQTY_MAX <= ctx.vs) return 0n;
      g = solveMaxDeposit(ctx, UQTY_MAX - ctx.va, UQTY_MAX - ctx.vs);
    }
  }
  return g;
}

/** Max exact_shares for Mint (CVS-SYNC §4.3). */
export function maxMint(
  terms: VaultTerms,
  state: StateDatum,
  e0: bigint,
  tNow: bigint,
): bigint {
  if ((terms.executionModes & MODE_SYNC_ENTRY) === 0) return 0n;
  if (state.health.kind !== "Healthy") return 0n;
  const ctx = prepareSyncLimitContext(terms, state, e0, tNow);
  if (ctx === null || (ctx.effectivePause & PAUSE_ENTRY) !== 0) return 0n;
  if (ctx.e >= UQTY_MAX || ctx.s >= UQTY_MAX || ctx.idle >= UQTY_MAX) return 0n;
  if (ctx.feesPre === null && ctx.entryBps > 0n) return 0n;

  let sMax = solveMaxMint(ctx, UQTY_MAX, UQTY_MAX);
  if (sMax <= 0n) return 0n;

  if (ctx.s === 0n && ctx.feesPre !== null) {
    const q = quoteMint(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.entryBps, sMax);
    const ePost = ctx.e + q.net;
    const sPost = ctx.s + q.shares;
    const triggersRatchet =
      (ePost + ctx.va) * ctx.feesPre.hwmDen > (sPost + ctx.vs) * ctx.feesPre.hwmNum;
    if (triggersRatchet && (ePost + ctx.va > UQTY_MAX || sPost + ctx.vs > UQTY_MAX)) {
      if (ctx.e >= UQTY_MAX - ctx.va || UQTY_MAX <= ctx.vs) return 0n;
      sMax = solveMaxMint(ctx, UQTY_MAX - ctx.va, UQTY_MAX - ctx.vs);
    }
  }
  return sMax;
}

/** Max net_assets for Withdraw (CVS-SYNC §4.4). */
export function maxWithdraw(
  terms: VaultTerms,
  state: StateDatum,
  e0: bigint,
  tNow: bigint,
  ownerShares: bigint,
): bigint {
  if (ownerShares <= 0n) return 0n;
  if ((terms.executionModes & MODE_SYNC_EXIT) === 0) return 0n;
  if (
    state.health.kind === "Insolvent" ||
    (state.health.kind === "Closing" && state.health.insolvent)
  ) {
    return 0n;
  }
  const ctx = prepareSyncLimitContext(terms, state, e0, tNow);
  if (ctx === null || (ctx.effectivePause & PAUSE_EXIT) !== 0) return 0n;
  if (ctx.s <= 0n || ctx.e <= 0n || ctx.idle <= 0n) return 0n;
  if (ctx.feesPre === null && ctx.effectiveExitBps > 0n) return 0n;

  const sAvail = ownerShares < ctx.s ? ownerShares : ctx.s;
  const gFromShares = floorDiv(sAvail * ctx.x, ctx.y);
  const gMax = gFromShares < ctx.e ? gFromShares : ctx.e;
  const nFromG = floorDiv(gMax * BPS_DENOM, BPS_DENOM + ctx.effectiveExitBps);
  const nFromOwed =
    ctx.effectiveExitBps === 0n
      ? UQTY_MAX
      : floorDiv((UQTY_MAX - ctx.owed) * BPS_DENOM, ctx.effectiveExitBps);
  let nStar = minBigInt([ctx.idle, nFromG, nFromOwed]);
  if (nStar <= 0n) return 0n;

  const q = quoteWithdraw(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.effectiveExitBps, nStar);
  // Solvency tie-break: if E' == 0 && S' > 0, step down by 1 unit of gross
  if (ctx.e - q.gross === 0n && ctx.s - q.shares > 0n) {
    if (ctx.e <= 1n) return 0n;
    nStar = minBigInt([
      ctx.idle,
      floorDiv((ctx.e - 1n) * BPS_DENOM, BPS_DENOM + ctx.effectiveExitBps),
      nFromOwed,
    ]);
  }
  if (nStar <= 0n) return 0n;
  const qFinal = quoteWithdraw(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.effectiveExitBps, nStar);
  const ePost = ctx.e - qFinal.gross;
  const sPost = ctx.s - qFinal.shares;
  if (
    qFinal.shares >= 1n &&
    qFinal.shares <= sAvail &&
    nStar <= ctx.idle &&
    (ePost > 0n || (ePost === 0n && sPost === 0n))
  ) {
    return nStar;
  }
  return 0n;
}

/** Max exact_shares for Redeem (CVS-SYNC §4.5). */
export function maxRedeem(
  terms: VaultTerms,
  state: StateDatum,
  e0: bigint,
  tNow: bigint,
  ownerShares: bigint,
): bigint {
  if (ownerShares <= 0n) return 0n;
  if ((terms.executionModes & MODE_SYNC_EXIT) === 0) return 0n;
  if (
    state.health.kind === "Insolvent" ||
    (state.health.kind === "Closing" && state.health.insolvent)
  ) {
    return 0n;
  }
  const ctx = prepareSyncLimitContext(terms, state, e0, tNow);
  if (ctx === null || (ctx.effectivePause & PAUSE_EXIT) !== 0) return 0n;
  if (ctx.s <= 0n || ctx.e <= 0n || ctx.idle <= 0n) return 0n;
  if (ctx.feesPre === null && ctx.effectiveExitBps > 0n) return 0n;

  const gFromIdle = floorDiv(
    (ctx.idle + 1n) * (BPS_DENOM + ctx.effectiveExitBps) - 1n,
    BPS_DENOM,
  );
  const gFromOwed =
    ctx.effectiveExitBps === 0n
      ? UQTY_MAX
      : floorDiv((UQTY_MAX - ctx.owed) * (BPS_DENOM + ctx.effectiveExitBps), ctx.effectiveExitBps);
  const gMax = minBigInt([ctx.e, gFromIdle, gFromOwed]);
  const sLim = (g: bigint) => floorDiv((g + 1n) * ctx.y - 1n, ctx.x);
  let sStar = minBigInt([ownerShares, ctx.s, sLim(gMax)]);
  if (sStar <= 0n) return 0n;

  const q = quoteRedeem(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.effectiveExitBps, sStar);
  if (ctx.e - q.gross === 0n && ctx.s - sStar > 0n) {
    if (ctx.e <= 1n) return 0n;
    sStar = minBigInt([ownerShares, ctx.s, sLim(ctx.e - 1n)]);
  }
  if (sStar <= 0n) return 0n;
  const qFinal = quoteRedeem(ctx.e, ctx.s, ctx.va, ctx.vs, ctx.effectiveExitBps, sStar);
  return qFinal.gross > 0n && qFinal.net > 0n && qFinal.net <= ctx.idle ? sStar : 0n;
}

/** Max shares eligible for admin_logic::InsolventWipeoutRedeem (CVS-SYNC §4.5). */
export function maxWipeoutRedeem(
  terms: VaultTerms,
  state: StateDatum,
  e0: bigint,
  tNow: bigint,
  ownerShares: bigint,
): bigint {
  if (terms.virtualAssets < 1n || terms.virtualShares < 1n) return 0n;
  if (ownerShares <= 0n || state.economicSupply <= 0n || state.sequence >= UQTY_MAX) return 0n;
  if (state.epoch !== null && state.epoch.phase !== "EpochOpen") return 0n;
  const eligible =
    state.health.kind === "Insolvent" ||
    (state.health.kind === "Closing" && state.health.insolvent) ||
    (state.health.kind === "Closing" &&
      !state.health.insolvent &&
      tNow >= state.health.closeAfter &&
      (e0 - owedFeesOf(state.fees) <= 0n ||
        quoteRedeem(
          e0 - owedFeesOf(state.fees),
          state.economicSupply,
          terms.virtualAssets,
          terms.virtualShares,
          0n,
          state.economicSupply,
        ).net === 0n));
  if (!eligible) return 0n;
  return ownerShares < state.economicSupply ? ownerShares : state.economicSupply;
}
