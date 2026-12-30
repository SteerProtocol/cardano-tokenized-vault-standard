// CVS-WIRE-3 Tier-2 Pro-Rata Epoch Lifecycle Builders (`CVS-ASYNC.md §7.1–§7.2`).
// Covers all 5 `epoch_logic` actions: SealEpoch, BeginRealizing, LockEpochReady, CompleteEpoch, AbortEpoch.
// Browser/Edge-safe: zero Node built-ins.

import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MODE_ASYNC_ENTRY, MODE_ASYNC_EXIT, PAUSE_ASYNC_REQUEST,
  PAUSE_ENTRY, PAUSE_EXIT, accrueFees, evalPause, initialEpochState, navWithinCircuitBreaker,
  owedFeesOf, validPosixMs, validSQty, validUQty, validateLockEpochReadyBounds,
  type ConfigDatum, type EpochState, type Hash28, type ManagedState, type OutputReference,
  type RoleAuth, type StateDatum,
} from "@cvs/core";
import {
  encodeEpochLogicRedeemer, encodeGuardRedeemer, encodeStateDatum, type EpochAction,
} from "@cvs/schemas";
import {
  assetKey, type GlobalReferenceScripts, type PlannedOutput, type PlannedWithdrawal,
  type SpendRedeemerEntry, type TxPlan, type Utxo,
} from "../adapter.ts";
import type { SlotConfig } from "../conway-cbor.ts";
import { hexEq, type Cip113TxContext } from "../cip113.ts";
import {
  addInputDedup, addSpendRedeemerDedup, addWithdrawalDedup, applyRoleAuthWitness,
  assertStateConfigAndSequence, collectPlbBases, collectRefInputs, emptyPlanBase,
  resolvePortfolioNavFromValuation, snapTxValidity, wireCip113PlbSpend,
  type RoleAuthWitness, type ValuationTxInput,
} from "../builders.ts";

export interface EpochCommonParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[] | null;
  readonly signers?: readonly Hash28[];
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly extraInputs?: readonly Utxo[];
  readonly extraSpendRedeemers?: readonly SpendRedeemerEntry[];
  readonly extraOutputs?: readonly PlannedOutput[];
  readonly extraReferenceInputs?: readonly OutputReference[];
}

export interface SealEpochTxParams extends EpochCommonParams {
  readonly sealedDeposits: bigint;
  readonly sealedRedemptions: bigint;
  readonly txLower: bigint;
  readonly txUpper: bigint;
}

export interface BeginRealizingTxParams extends EpochCommonParams {}

export interface LockEpochReadyTxParams extends EpochCommonParams {
  readonly exitLiquidity: bigint;
  readonly fillNum: bigint;
  readonly fillDen: bigint;
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly valuation?: ValuationTxInput;
}

export interface CompleteEpochTxParams extends EpochCommonParams {}
export interface AbortEpochTxParams extends EpochCommonParams {}

function requireEpochCtx(config: ConfigDatum, state: StateDatum, label: string) {
  assertStateConfigAndSequence(config, state, label);
  if (config.modules.epochLogic === null) {
    throw new Error(`${label}: ConfigDatum.modules.epochLogic must be set`);
  }
  if (state.epoch === null) {
    throw new Error(`${label}: StateDatum.epoch must be non-null for epoch transitions`);
  }
  if (config.terms.settlers.kind !== "AllowlistedSettlers") {
    throw new Error(`${label}: epoch-enabled vaults require AllowlistedSettlers`);
  }
  if (
    config.terms.epochDrainTimeoutMs <= 0n ||
    config.terms.epochDrainTimeoutMs > config.terms.maxRequestTtlMs
  ) {
    throw new Error(`${label}: epoch-enabled vaults require 0 < epochDrainTimeoutMs <= maxRequestTtlMs`);
  }
  if (config.terms.accountingProfile.kind === "DirectCustody" && state.managed !== null) {
    throw new Error(`${label}: DirectCustody vault must have state.managed == null`);
  }
  if (config.terms.accountingProfile.kind === "ManagedVault" && state.managed === null) {
    throw new Error(`${label}: ManagedVault must have state.managed != null`);
  }
  return { epochLogic: config.modules.epochLogic, ep: state.epoch };
}

function isRoleWitnessSatisfied(
  role: RoleAuth | null,
  auth?: RoleAuthWitness | readonly RoleAuthWitness[] | null,
  signers?: readonly Hash28[],
  extraInputs?: readonly Utxo[],
): boolean {
  if (role === null) return false;
  const authList: readonly RoleAuthWitness[] =
    auth == null ? [] : Array.isArray(auth) ? auth : [auth as RoleAuthWitness];
  if (role.kind === "Key") {
    if ((signers ?? []).some((vkh) => hexEq(vkh, role.vkh))) return true;
    return authList.some(
      (w) =>
        (w.kind === "Key" && hexEq(w.vkh, role.vkh)) ||
        ((w.kind === "WithdrawScript" || w.kind === "CapabilityNft") &&
          Boolean(w.extraSigners?.some((vkh) => hexEq(vkh, role.vkh)))),
    );
  }
  if (role.kind === "WithdrawScript") {
    return authList.some((w) => w.kind === "WithdrawScript" && hexEq(w.scriptHash, role.scriptHash));
  }
  const targetKey = assetKey(role.policy, role.name).toLowerCase();
  const hasCap = (u: Utxo) =>
    Object.entries(u.value.assets).some(([k, q]) => k.toLowerCase() === targetKey && q >= 1n);
  return (
    authList.some((w) => w.kind === "CapabilityNft" && hasCap(w.nftUtxo)) ||
    (extraInputs ?? []).some(hasCap)
  );
}

function isEpochOperatorSatisfied(config: ConfigDatum, p: EpochCommonParams): boolean {
  if (config.governance.manager !== null) {
    return isRoleWitnessSatisfied(config.governance.manager, p.auth, p.signers, p.extraInputs);
  }
  if (isRoleWitnessSatisfied(config.governance.admin, p.auth, p.signers, p.extraInputs)) {
    return true;
  }
  if (config.terms.settlers.kind === "AllowlistedSettlers") {
    return config.terms.settlers.allowed.some((role) =>
      isRoleWitnessSatisfied(role, p.auth, p.signers, p.extraInputs),
    );
  }
  return false;
}

function validateOptionalValidityRange(
  txLower: bigint | null,
  txUpper: bigint | null,
  label: string,
): void {
  if (txLower !== null && !validPosixMs(txLower)) {
    throw new Error(`${label} txLower out of posix_ms bounds`);
  }
  if (txUpper !== null && !validPosixMs(txUpper)) {
    throw new Error(`${label} txUpper out of posix_ms bounds`);
  }
  if (txLower !== null && txUpper !== null && txLower >= txUpper) {
    throw new Error(`${label} invalid validity range: txLower >= txUpper`);
  }
}

function finalizeEpochPlan(spec: {
  readonly intent: string;
  readonly p: EpochCommonParams;
  readonly epochLogic: Hash28;
  readonly action: EpochAction;
  readonly nextState: StateDatum;
  readonly withdrawals?: PlannedWithdrawal[];
  readonly refInputs?: (OutputReference | undefined)[];
  readonly txLower: bigint | null;
  readonly txUpper: bigint | null;
}): TxPlan {
  const { p, epochLogic } = spec;
  const { config } = p;
  const terms = config.terms;
  const inputs: Utxo[] = [p.stateUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: p.stateUtxo.address,
      value: p.stateUtxo.value,
      datum: encodeStateDatum(spec.nextState),
      referenceScriptHash: null,
    },
    ...(p.extraOutputs ?? []),
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: epochLogic }),
    },
  ];
  const withdrawals: PlannedWithdrawal[] = spec.withdrawals ? [...spec.withdrawals] : [];
  const refInputs: (OutputReference | undefined)[] = [
    ...(spec.refInputs ?? []),
    p.configRef,
    p.globalRefs?.stateGuard,
    p.globalRefs?.epochLogic,
    ...(p.extraReferenceInputs ?? []),
  ];
  const requiredSigners: Hash28[] = [];

  addWithdrawalDedup(withdrawals, {
    credential: { type: "Script", hash: epochLogic },
    lovelace: 0n,
    redeemer: encodeEpochLogicRedeemer({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: config.vaultId,
      stateInputRef: p.stateUtxo.ref,
      stateOutput: 0,
      action: spec.action,
    }),
  });
  for (const u of p.extraInputs ?? []) addInputDedup(inputs, u);
  for (const sr of p.extraSpendRedeemers ?? []) addSpendRedeemerDedup(spendRedeemers, sr);

  applyRoleAuthWitness(
    {
      inputs,
      outputs,
      withdrawals,
      spendRedeemers,
      requiredSigners,
      refInputs,
      plbScriptHashes: collectPlbBases({
        underlyingCip113: terms.underlyingCip113,
        shareProfile: terms.shareProfile,
        cip113: p.cip113,
      }),
    },
    p.auth ?? undefined,
    p.signers,
  );
  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: p.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile,
    mintedOrBurnedShares: false,
    cip113: p.cip113,
  });

  return {
    ...emptyPlanBase(spec.intent),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints: [],
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: spec.txLower, validTo: spec.txUpper },
  };
}

export function buildSealEpochTx(p: SealEpochTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { epochLogic, ep } = requireEpochCtx(config, state, "Epoch.SealEpoch");
  if (ep.phase !== "EpochOpen") {
    throw new Error(`Epoch.SealEpoch requires EpochOpen phase, got ${ep.phase}`);
  }
  if (terms.accountingProfile.kind === "ManagedVault" && config.governance.manager === null) {
    throw new Error("Epoch.SealEpoch: ManagedVault requires governance.manager != null");
  }
  if ((p.auth !== undefined || p.signers !== undefined) && !isEpochOperatorSatisfied(config, p)) {
    throw new Error("Epoch.SealEpoch: provided auth/signers do not satisfy epoch operator role");
  }
  const snapped = snapTxValidity(p.txLower, p.txUpper, p.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;
  if (txLower >= txUpper || !validPosixMs(txLower) || !validPosixMs(txUpper)) {
    throw new Error("Epoch.SealEpoch requires finite validity window [txLower, txUpper)");
  }
  if (!validUQty(p.sealedDeposits) || !validUQty(p.sealedRedemptions)) {
    throw new Error("Epoch.SealEpoch sealedDeposits/sealedRedemptions out of UQty bounds");
  }
  if (p.sealedDeposits + p.sealedRedemptions <= 0n) {
    throw new Error("Epoch.SealEpoch requires sealedDeposits + sealedRedemptions > 0");
  }
  if (p.sealedRedemptions > state.economicSupply) {
    throw new Error(
      `Epoch.SealEpoch sealedRedemptions (${p.sealedRedemptions}) exceeds economicSupply (${state.economicSupply})`,
    );
  }
  const { effectiveFlags, pauseNext } = evalPause(state.pause, txLower);
  if ((effectiveFlags & PAUSE_ASYNC_REQUEST) !== 0) {
    throw new Error("Epoch.SealEpoch blocked by PAUSE_ASYNC_REQUEST");
  }
  if (state.health.kind === "Insolvent" || (state.health.kind === "Closing" && state.health.insolvent)) {
    throw new Error(`Epoch.SealEpoch forbidden when vault health is ${state.health.kind}`);
  }
  if (p.sealedDeposits > 0n) {
    if (state.health.kind !== "Healthy") {
      throw new Error(`Epoch.SealEpoch sealedDeposits must be 0 when vault health is ${state.health.kind}`);
    }
    if ((effectiveFlags & PAUSE_ENTRY) !== 0) throw new Error("Epoch.SealEpoch sealedDeposits blocked by PAUSE_ENTRY");
    if ((terms.executionModes & MODE_ASYNC_ENTRY) === 0) throw new Error("Epoch.SealEpoch: async entry disabled");
  }
  if (p.sealedRedemptions > 0n) {
    if ((effectiveFlags & PAUSE_EXIT) !== 0) throw new Error("Epoch.SealEpoch sealedRedemptions blocked by PAUSE_EXIT");
    if ((terms.executionModes & MODE_ASYNC_EXIT) === 0) throw new Error("Epoch.SealEpoch: async exit disabled");
  }

  const seqNext = state.sequence + 1n;
  const nextEpoch: EpochState = {
    ...initialEpochState(),
    epochId: ep.epochId,
    phase: "EpochSealed",
    sealedAt: txLower,
    sealedSequence: seqNext,
    totalSealedDeposits: p.sealedDeposits,
    totalSealedRedemptions: p.sealedRedemptions,
  };
  return finalizeEpochPlan({
    intent: "Epoch.SealEpoch",
    p,
    epochLogic,
    action: { kind: "SealEpoch", sealedDeposits: p.sealedDeposits, sealedRedemptions: p.sealedRedemptions },
    nextState: { ...state, sequence: seqNext, pause: pauseNext, epoch: nextEpoch },
    txLower,
    txUpper,
  });
}

export function buildBeginRealizingTx(p: BeginRealizingTxParams): TxPlan {
  const { config, state } = p;
  const { epochLogic, ep } = requireEpochCtx(config, state, "Epoch.BeginRealizing");
  if (ep.phase !== "EpochSealed") {
    throw new Error(`Epoch.BeginRealizing requires EpochSealed phase, got ${ep.phase}`);
  }
  if (config.governance.manager === null) {
    throw new Error("Epoch.BeginRealizing requires governance.manager != null");
  }
  if (
    (p.auth !== undefined || p.signers !== undefined) &&
    !isRoleWitnessSatisfied(config.governance.manager, p.auth, p.signers, p.extraInputs)
  ) {
    throw new Error("Epoch.BeginRealizing: provided auth/signers do not satisfy governance.manager");
  }
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  validateOptionalValidityRange(txLower, txUpper, "Epoch.BeginRealizing");
  const { pauseNext } = evalPause(state.pause, txLower);
  return finalizeEpochPlan({
    intent: "Epoch.BeginRealizing",
    p,
    epochLogic,
    action: { kind: "BeginRealizing" },
    nextState: { ...state, sequence: state.sequence + 1n, pause: pauseNext, epoch: { ...ep, phase: "EpochRealizing" } },
    txLower,
    txUpper,
  });
}

export function buildLockEpochReadyTx(p: LockEpochReadyTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { epochLogic, ep } = requireEpochCtx(config, state, "Epoch.LockEpochReady");
  if (ep.phase !== "EpochSealed" && ep.phase !== "EpochRealizing") {
    throw new Error(`Epoch.LockEpochReady requires EpochSealed or EpochRealizing phase, got ${ep.phase}`);
  }
  if ((p.auth !== undefined || p.signers !== undefined) && !isEpochOperatorSatisfied(config, p)) {
    throw new Error("Epoch.LockEpochReady: provided auth/signers do not satisfy epoch operator role");
  }
  if (state.health.kind === "Insolvent" || (state.health.kind === "Closing" && state.health.insolvent)) {
    throw new Error(`Epoch.LockEpochReady forbidden when vault health is ${state.health.kind}`);
  }
  if (
    (state.health.kind === "Impaired" || (state.health.kind === "Closing" && !state.health.insolvent)) &&
    ep.totalSealedDeposits > 0n
  ) {
    throw new Error(
      `Epoch.LockEpochReady rejected: totalSealedDeposits (${ep.totalSealedDeposits}) > 0 while health is ${state.health.kind}; run AbortEpoch first`,
    );
  }
  const snapped = snapTxValidity(p.txLower, p.txUpper, p.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;
  if (txLower >= txUpper || !validPosixMs(txLower) || !validPosixMs(txUpper)) {
    throw new Error("Epoch.LockEpochReady requires finite validity window [txLower, txUpper)");
  }
  if (terms.fees.managementBps > 0n && txUpper - txLower > terms.maxTxValidityMs) {
    throw new Error(`Epoch.LockEpochReady validity window (${txUpper - txLower}ms) exceeds maxTxValidityMs (${terms.maxTxValidityMs}ms)`);
  }
  const { pauseNext } = evalPause(state.pause, txLower);
  const withdrawals: PlannedWithdrawal[] = [];
  const refInputs: (OutputReference | undefined)[] = [];

  let e0: bigint;
  let deployedNext = 0n;
  let liabilitiesNext = 0n;
  if (terms.accountingProfile.kind === "DirectCustody") {
    e0 = state.idleAssets;
  } else {
    if (config.governance.manager === null) throw new Error("Epoch.LockEpochReady: ManagedVault requires governance.manager != null");
    if (p.valuation === undefined) throw new Error("Epoch.LockEpochReady: ManagedVault requires valuation (ValuationTxInput)");
    const mp = terms.accountingProfile;
    const ms = state.managed!;
    const nav = resolvePortfolioNavFromValuation({
      valuation: p.valuation, vaultId: config.vaultId, underlying: terms.underlying,
      idleAssets: state.idleAssets, stateInputRef: p.stateUtxo.ref, strategyNonce: ms.strategyNonce,
      valuationValidator: mp.valuationValidator, maxValuationAgeMs: mp.maxValuationAgeMs,
      txLower, txUpper, withdrawals, refInputs, valuationValidatorRef: p.globalRefs?.valuationValidator, epoch: ep, allowEpochAttested: true,
    });
    if (nav.basis.kind !== "EpochAttested" && nav.basis.kind !== "OnChainSnapshot") {
      throw new Error(`Epoch.LockEpochReady requires Mode 3 (EpochAttested) or Mode 1 (OnChainSnapshot) valuation, got ${nav.basis.kind}`);
    }
    e0 = nav.eTotal;
    deployedNext = nav.basis.kind === "OnChainSnapshot" ? nav.grossAssets - state.idleAssets : nav.grossAssets;
    liabilitiesNext = nav.totalLiabilities;
    if (!validSQty(deployedNext)) throw new Error("Epoch.LockEpochReady deployedValue out of SQty range");
    const eHold0 = e0 - owedFeesOf(state.fees);
    if (mp.maxNavDeviationBps > 0n && state.economicSupply > 0n) {
      if (eHold0 <= 0n) throw new Error("Epoch.LockEpochReady NAV circuit breaker failed: eHold0 <= 0");
      if (
        !navWithinCircuitBreaker(
          eHold0, state.economicSupply, terms.virtualAssets, terms.virtualShares,
          ms.navAnchorNum, ms.navAnchorDen, mp.maxNavDeviationBps,
        )
      ) {
        throw new Error("Epoch.LockEpochReady NAV circuit breaker tripped");
      }
    }
  }

  const acc = accrueFees(e0, state.economicSupply, terms.virtualAssets, terms.virtualShares, state.health, terms.fees, state.fees, txLower);
  const effectiveExitBps = state.health.kind === "Closing" && !state.health.insolvent ? 0n : terms.fees.exitBps;
  const bounds = validateLockEpochReadyBounds({
    idleAssets: state.idleAssets, ePre: acc.ePre, sPre: state.economicSupply,
    virtualAssets: terms.virtualAssets, virtualShares: terms.virtualShares,
    totalSealedRedemptions: ep.totalSealedRedemptions, exitLiquidity: p.exitLiquidity,
    fillNum: p.fillNum, fillDen: p.fillDen, effectiveExitBps,
    owedFeesPost: owedFeesOf(acc.feesPre),
  });
  if (!bounds.ok) throw new Error(`Epoch.LockEpochReady: ${bounds.reason}`);

  const nextManaged: ManagedState | null =
    state.managed === null
      ? null
      : { ...state.managed, deployedValue: deployedNext, liabilities: liabilitiesNext, navAnchorNum: bounds.xLock, navAnchorDen: bounds.yLock };
  const nextEpoch: EpochState = {
    ...ep, phase: "EpochReady", readyAt: txLower, lockedEpochX: bounds.xLock, lockedEpochY: bounds.yLock,
    realizedExitLiquidity: p.exitLiquidity, fillNumerator: p.fillNum, fillDenominator: p.fillDen,
    settledDeposits: 0n, settledRedemptions: 0n,
  };
  return finalizeEpochPlan({
    intent: "Epoch.LockEpochReady",
    p,
    epochLogic,
    action: { kind: "LockEpochReady", exitLiquidity: p.exitLiquidity, fillNum: p.fillNum, fillDen: p.fillDen },
    nextState: { ...state, sequence: state.sequence + 1n, pause: pauseNext, fees: acc.feesPre, managed: nextManaged, epoch: nextEpoch },
    withdrawals,
    refInputs,
    txLower,
    txUpper,
  });
}

export function buildCompleteEpochTx(p: CompleteEpochTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { epochLogic, ep } = requireEpochCtx(config, state, "Epoch.CompleteEpoch");
  if (ep.phase !== "EpochReady") throw new Error(`Epoch.CompleteEpoch requires EpochReady phase, got ${ep.phase}`);
  const nextEpochId = ep.epochId + 1n;
  if (!validUQty(nextEpochId)) throw new Error("Epoch.CompleteEpoch epochId + 1 overflowed UQty");
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  validateOptionalValidityRange(txLower, txUpper, "Epoch.CompleteEpoch");
  const { pauseNext } = evalPause(state.pause, txLower);

  const isFullyDrained =
    ep.settledDeposits === ep.totalSealedDeposits && ep.settledRedemptions === ep.totalSealedRedemptions;
  const isPostDrainTimeout =
    ep.readyAt !== null && txLower !== null && txLower >= ep.readyAt + terms.epochDrainTimeoutMs;
  const isPostTtl =
    ep.sealedAt !== null && txLower !== null && txLower >= ep.sealedAt + terms.maxRequestTtlMs;
  const isManagerOrAdmin =
    isRoleWitnessSatisfied(config.governance.manager, p.auth, p.signers, p.extraInputs) ||
    isRoleWitnessSatisfied(config.governance.admin, p.auth, p.signers, p.extraInputs);
  if (!isFullyDrained && !isPostTtl && !(isPostDrainTimeout && isManagerOrAdmin)) {
    throw new Error(
      isPostDrainTimeout
        ? "Epoch.CompleteEpoch post-epochDrainTimeoutMs escape requires manager or admin authorization"
        : "Epoch.CompleteEpoch requires full drain, authorized post-epochDrainTimeoutMs, or permissionless post-maxRequestTtlMs",
    );
  }
  return finalizeEpochPlan({
    intent: "Epoch.CompleteEpoch",
    p,
    epochLogic,
    action: { kind: "CompleteEpoch" },
    nextState: { ...state, sequence: state.sequence + 1n, pause: pauseNext, epoch: { ...initialEpochState(), epochId: nextEpochId } },
    txLower,
    txUpper,
  });
}

export function buildAbortEpochTx(p: AbortEpochTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { epochLogic, ep } = requireEpochCtx(config, state, "Epoch.AbortEpoch");
  if (ep.phase !== "EpochSealed" && ep.phase !== "EpochRealizing") {
    throw new Error(`Epoch.AbortEpoch requires EpochSealed or EpochRealizing phase, got ${ep.phase}`);
  }
  const nextEpochId = ep.epochId + 1n;
  if (!validUQty(nextEpochId)) throw new Error("Epoch.AbortEpoch epochId + 1 overflowed UQty");
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  validateOptionalValidityRange(txLower, txUpper, "Epoch.AbortEpoch");
  const { pauseNext } = evalPause(state.pause, txLower);

  const isEmergencyHealth =
    state.health.kind === "Insolvent" || (state.health.kind === "Closing" && state.health.insolvent);
  const isPostTtl =
    ep.sealedAt !== null && txLower !== null && txLower >= ep.sealedAt + terms.maxRequestTtlMs;
  const isManagerOrAdmin =
    isRoleWitnessSatisfied(config.governance.manager, p.auth, p.signers, p.extraInputs) ||
    isRoleWitnessSatisfied(config.governance.admin, p.auth, p.signers, p.extraInputs);
  if (!isEmergencyHealth && !isPostTtl && !isManagerOrAdmin) {
    throw new Error(
      "Epoch.AbortEpoch requires manager/admin authorization, Insolvent/Closing(insolvent=true) health, or txLower >= sealedAt + maxRequestTtlMs",
    );
  }
  return finalizeEpochPlan({
    intent: "Epoch.AbortEpoch",
    p,
    epochLogic,
    action: { kind: "AbortEpoch" },
    nextState: { ...state, sequence: state.sequence + 1n, pause: pauseNext, epoch: { ...initialEpochState(), epochId: nextEpochId } },
    txLower,
    txUpper,
  });
}
