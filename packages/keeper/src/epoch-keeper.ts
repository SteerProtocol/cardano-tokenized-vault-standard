// CVS-WIRE-3 Autonomous Tier-2 Pro-Rata Epoch Lifecycle Worker (`EpochKeeperWorker`).
// Drives `Open -> SealEpoch -> BeginRealizing -> LockEpochReady -> CompleteEpoch` & `AbortEpoch`
// (`CVS-ASYNC.md §7.1–§7.2`) with Risk-2 `owedFees` liquidity protection, Mode 3 `EpochAttested`
// / Mode 1 `OnChainSnapshot` valuation binding, Conway Check 13e verification, economic gate,
// and Ed25519 witness binding.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  BPS_DENOM, MODE_ASYNC_ENTRY, MODE_ASYNC_EXIT, PAUSE_ASYNC_REQUEST, PAUSE_ENTRY, PAUSE_EXIT,
  evalPause, floorDiv, navWithinCircuitBreaker, owedFeesOf, validUQty, validUQtyPos,
  type ConfigDatum, type EpochState, type Hash28, type OutputReference, type StateDatum,
} from "@cvs/core";
import {
  CvsBasisMismatchError, parseUQty,
  type BasisCursor, type CvsClient, type ExpectedBasis, type RequestDto, type VaultReadResponse,
} from "@cvs/client";
import {
  buildAbortEpochTx, buildBeginRealizingTx, buildCompleteEpochTx, buildLockEpochReadyTx,
  buildSealEpochTx, hexEq, snapValidityRangeToSlots, verifySignedWitnessBinding,
  verifyWalletEffects,
  type RoleAuthWitness, type TxAdapter, type TxPlan, type Utxo, type ValuationTxInput,
  type WalletVerificationContext,
} from "@cvs/tx";
import {
  collectSpentPlbWithdrawScripts, computeProRataLockParams, verifyEpochActionInCbor,
  type ExpectedEpochAction, type ProRataLockParamsResult,
} from "./epoch-verify.ts";
import type {
  EpochTransitionAction, KeeperActionResult, KeeperTelemetryHook, KeeperWalletConfig,
  VaultEpochKeeperConfig, VaultKeeperConfig,
} from "./types.ts";
import {
  assertKeeperWalletEconomics, assertValidKeeperWalletConfig, buildStateUtxoFromRead,
  collectAllowedSigners, collectRoleAuthWithdrawScripts, computeSnappedValidityWindow,
  decodeOrReconstructStateDatum, dedupHashes, enrichManagedStateUtxo, floorPosixMsToSlotStart,
  formatError, isBadInputsUtxoError, mergeGlobalRefs, normalizeAuthList, outRefKey,
  parseManagedValuationFromRead, parseOutRef,
  parsePosixMs, refreshPinnedExpectedBasis, resolveRoleWitness, safeNowMs, witnessMatchesRoleAuth,
} from "./utils.ts";

export { computeProRataLockParams, verifyEpochActionInCbor, type ExpectedEpochAction, type ProRataLockParamsResult };
export type { EpochTransitionAction, VaultEpochKeeperConfig };

const DEFAULT_MAX_BASIS_RETRIES = 3;

export interface EpochKeeperWorkerOptions {
  readonly client: CvsClient;
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly maxBasisRetries?: number;
  readonly onEvent?: KeeperTelemetryHook;
}

export interface EpochKeeperRunOptions {
  readonly expectedBasis?: ExpectedBasis;
  readonly signal?: AbortSignal;
}

export interface EpochKeeperActionResult extends KeeperActionResult {
  readonly action?: EpochTransitionAction;
  readonly epochId?: bigint;
  readonly fillNumerator?: bigint;
  readonly fillDenominator?: bigint;
  readonly exitLiquidity?: bigint;
}

interface PlannedEpochAction {
  readonly action: EpochTransitionAction;
  readonly expectedAction: ExpectedEpochAction;
  readonly epochId: bigint;
  readonly plan: TxPlan;
  readonly effectiveAuth?: RoleAuthWitness;
  readonly usesValuation: boolean;
  readonly snapped: ReturnType<typeof snapValidityRangeToSlots> | null;
  readonly fillNumerator?: bigint;
  readonly fillDenominator?: bigint;
  readonly exitLiquidity?: bigint;
}

type PlanOutcome =
  | { readonly ok: true; readonly planned: PlannedEpochAction }
  | { readonly ok: false; readonly reason: string };

function resolveAllowlistedSettlerWitness(
  settlers: ConfigDatum["terms"]["settlers"],
  wallet: KeeperWalletConfig,
): RoleAuthWitness | null {
  if (settlers.kind !== "AllowlistedSettlers") return null;
  for (const w of normalizeAuthList(wallet.auth)) {
    if (witnessMatchesRoleAuth(w, settlers.allowed)) return w;
  }
  if (wallet.signerAddress.paymentCredential.type === "VerificationKey") {
    const signerVkh = wallet.signerAddress.paymentCredential.hash;
    if (settlers.allowed.some((a) => a.kind === "Key" && hexEq(a.vkh, signerVkh))) {
      return { kind: "Key", vkh: signerVkh };
    }
  }
  return null;
}

export class EpochKeeperWorker {
  private readonly client: CvsClient;
  private readonly adapter: TxAdapter;
  private readonly wallet: KeeperWalletConfig;
  private readonly maxBasisRetries: number;
  private readonly onEvent?: KeeperTelemetryHook;
  private readonly lastSealMs = new Map<string, bigint>();

  constructor(opts: EpochKeeperWorkerOptions) {
    assertValidKeeperWalletConfig(opts.wallet);
    this.client = opts.client;
    this.adapter = opts.adapter;
    this.wallet = opts.wallet;
    const retries = opts.maxBasisRetries ?? DEFAULT_MAX_BASIS_RETRIES;
    if (!Number.isSafeInteger(retries) || retries < 0 || retries > 20) {
      throw new Error(`Invalid maxBasisRetries: ${String(retries)}`);
    }
    this.maxBasisRetries = retries;
    this.onEvent = opts.onEvent;
  }

  private emit(ev: Parameters<KeeperTelemetryHook>[0]): void {
    this.onEvent?.(ev);
  }

  private skip(vaultId: Hash28, reason: string, timestampMs: bigint, phase?: string): EpochKeeperActionResult {
    this.emit({ type: "epoch_skipped", vaultId, reason, ...(phase !== undefined ? { phase } : {}), timestampMs });
    return { kind: "skipped", itemCount: 0, reason };
  }

  private fail(vaultId: Hash28, error: string, timestampMs: bigint): EpochKeeperActionResult {
    this.emit({ type: "epoch_error", vaultId, error, timestampMs });
    this.emit({ type: "worker_error", worker: "epoch", vaultId, error, timestampMs });
    return { kind: "error", itemCount: 0, error };
  }

  private async planOpenPhase(
    vault: VaultKeeperConfig,
    state: StateDatum,
    ep: EpochState,
    stateUtxo: Utxo,
    configRef: OutputReference,
    globalRefs: ReturnType<typeof mergeGlobalRefs>,
    operatorAuth: RoleAuthWitness | null,
    currentSlotMs: bigint,
    basisSlot: number,
    now: bigint,
    signal?: AbortSignal,
  ): Promise<PlanOutcome> {
    const { config } = vault;
    const terms = config.terms;
    const epCfg = vault.epochKeeper!;
    if (operatorAuth === null) return { ok: false, reason: "epoch_seal_not_authorized" };
    if (terms.accountingProfile.kind === "ManagedVault" && config.governance.manager === null) {
      return { ok: false, reason: "managed_vault_missing_manager" };
    }
    const sealIntervalMs = epCfg.sealIntervalMs ?? 0n;
    const prevSeal = this.lastSealMs.get(vault.vaultId.toLowerCase());
    if (sealIntervalMs > 0n && prevSeal !== undefined && now - prevSeal < sealIntervalMs) {
      return { ok: false, reason: "seal_interval_not_elapsed" };
    }
    const snapped = computeSnappedValidityWindow(
      config,
      state,
      vault,
      currentSlotMs,
      this.wallet.slotConfig,
      undefined,
      { basisSlot },
    );
    if (!snapped) return { ok: false, reason: "empty_snapped_validity_window" };
    const { effectiveFlags: effPause } = evalPause(state.pause, snapped.validFromMs);
    if ((effPause & PAUSE_ASYNC_REQUEST) !== 0) return { ok: false, reason: "async_paused" };
    if (state.health.kind === "Insolvent" || (state.health.kind === "Closing" && state.health.insolvent)) {
      return { ok: false, reason: "vault_insolvent" };
    }
    const depositsAllowed =
      state.health.kind === "Healthy" &&
      (effPause & PAUSE_ENTRY) === 0 &&
      (terms.executionModes & MODE_ASYNC_ENTRY) !== 0;
    const redemptionsAllowed =
      (effPause & PAUSE_EXIT) === 0 &&
      (terms.executionModes & MODE_ASYNC_EXIT) !== 0;
    if (!depositsAllowed && !redemptionsAllowed) return { ok: false, reason: "entry_and_exit_blocked" };

    // Iterate status="open" WITHOUT epochId query param (indexer filters exact match) and filter <= ep.epochId client-side
    const openReqs: RequestDto[] = [];
    for await (const req of this.client.iterateOpenRequests(vault.vaultId, { ...(signal ? { signal } : {}) })) {
      openReqs.push(req);
    }
    let eligibleCount = 0;
    let blockedDepositCount = 0;
    let totalDeposits = 0n;
    let totalRedemptions = 0n;

    for (const dto of openReqs) {
      if (dto.status !== "open" || !dto.bodyValid || !dto.valueValid || dto.body === null) continue;
      if (!hexEq(dto.vaultId, vault.vaultId) || !hexEq(dto.recovery.vaultId, vault.vaultId)) continue;
      if (
        dto.createdSlot === undefined ||
        !Number.isSafeInteger(dto.createdSlot) ||
        dto.createdSlot < 0 ||
        BigInt(dto.createdSlot) > snapped.validFromSlot
      ) {
        continue;
      }
      if (dto.body.epochId === null) continue;
      let reqEpochId: bigint;
      let deadline: bigint;
      let offered: bigint;
      let bodyVer: bigint;
      let dtoVer: bigint | null;
      try {
        reqEpochId = parseUQty(dto.body.epochId);
        deadline = parsePosixMs(dto.recovery.deadlinePosixMs, "deadlinePosixMs");
        offered = parseUQty(dto.body.offered);
        bodyVer = BigInt(dto.body.configVersion);
        dtoVer = dto.configVersion !== null && dto.configVersion !== undefined ? BigInt(dto.configVersion) : null;
      } catch {
        continue;
      }
      if (reqEpochId > ep.epochId || deadline <= now || deadline <= snapped.validToMs) continue;
      if (deadline > snapped.validFromMs + terms.maxRequestTtlMs) continue;
      if (
        (bodyVer !== 0n && bodyVer !== state.configVersion) ||
        (dtoVer !== null && dtoVer !== 0n && dtoVer !== state.configVersion) ||
        !validUQtyPos(offered)
      ) {
        continue;
      }

      const isDep = dto.body.kind === "deposit" || dto.body.kind === "DepositExactGross";
      const isRed = dto.body.kind === "redeem" || dto.body.kind === "RedeemExactShares";
      if (isDep) {
        if ((terms.executionModes & MODE_ASYNC_ENTRY) === 0) continue;
        if (!depositsAllowed) {
          blockedDepositCount += 1;
          continue;
        }
        if (!validUQty(totalDeposits + offered)) continue;
        totalDeposits += offered;
        eligibleCount += 1;
      } else if (isRed) {
        if ((terms.executionModes & MODE_ASYNC_EXIT) === 0 || !redemptionsAllowed) continue;
        if (!validUQty(totalRedemptions + offered)) continue;
        totalRedemptions += offered;
        eligibleCount += 1;
      }
    }

    if (totalRedemptions > state.economicSupply) totalRedemptions = state.economicSupply;
    const minReqs = epCfg.minRequestsToSeal ?? 1;
    if (eligibleCount < minReqs || totalDeposits + totalRedemptions <= 0n) {
      return {
        ok: false,
        reason: blockedDepositCount > 0 && totalRedemptions === 0n && state.health.kind !== "Healthy"
          ? "impaired_blocks_deposit_seal"
          : "insufficient_eligible_requests_to_seal",
      };
    }

    const plan = buildSealEpochTx({
      config, configRef, stateUtxo, state, sealedDeposits: totalDeposits, sealedRedemptions: totalRedemptions,
      auth: operatorAuth, txLower: snapped.validFromMs, txUpper: snapped.validToMs, slotConfig: this.wallet.slotConfig,
      ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
      ...(globalRefs !== undefined ? { globalRefs } : {}),
    });
    return {
      ok: true,
      planned: {
        action: "SealEpoch",
        expectedAction: { action: "SealEpoch", sealedDeposits: totalDeposits, sealedRedemptions: totalRedemptions },
        epochId: ep.epochId, plan, effectiveAuth: operatorAuth, usesValuation: false, snapped,
      },
    };
  }

  private async planSealedOrRealizingPhase(
    readRes: VaultReadResponse,
    vault: VaultKeeperConfig,
    state: StateDatum,
    ep: EpochState,
    stateUtxo: Utxo,
    configRef: OutputReference,
    globalRefs: ReturnType<typeof mergeGlobalRefs>,
    operatorAuth: RoleAuthWitness | null,
    managerAuth: RoleAuthWitness | null,
    abortAuth: RoleAuthWitness | null,
    currentSlotMs: bigint,
    now: bigint,
  ): Promise<PlanOutcome> {
    const { config } = vault;
    const terms = config.terms;
    const epCfg = vault.epochKeeper!;
    const snappedBase = computeSnappedValidityWindow(
      config,
      state,
      vault,
      currentSlotMs,
      this.wallet.slotConfig,
      undefined,
      { basisSlot: readRes.basis.slot },
    );
    const common = {
      config, configRef, stateUtxo, state, slotConfig: this.wallet.slotConfig,
      ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
      ...(globalRefs !== undefined ? { globalRefs } : {}),
      ...(snappedBase !== null ? { txLower: snappedBase.validFromMs, txUpper: snappedBase.validToMs } : {}),
    };
    const mkAbort = (
      auth?: RoleAuthWitness,
      snappedOverride?: ReturnType<typeof snapValidityRangeToSlots> | null,
    ): PlanOutcome => {
      const effectiveSnapped = snappedOverride !== undefined ? snappedOverride : snappedBase;
      return {
        ok: true,
        planned: {
          action: "AbortEpoch", expectedAction: { action: "AbortEpoch" }, epochId: ep.epochId,
          plan: buildAbortEpochTx({
            ...common,
            ...(effectiveSnapped !== null
              ? { txLower: effectiveSnapped.validFromMs, txUpper: effectiveSnapped.validToMs }
              : {}),
            ...(auth !== undefined ? { auth } : {}),
          }),
          ...(auth !== undefined ? { effectiveAuth: auth } : {}), usesValuation: false, snapped: effectiveSnapped,
        },
      };
    };
    const mkBeginRealizing = (auth: RoleAuthWitness): PlanOutcome => ({
      ok: true,
      planned: {
        action: "BeginRealizing", expectedAction: { action: "BeginRealizing" }, epochId: ep.epochId,
        plan: buildBeginRealizingTx({ ...common, auth }), effectiveAuth: auth, usesValuation: false, snapped: snappedBase,
      },
    });

    // 1. Highest priority: Safety / Anti-Deadlock AbortEpoch
    const isEmergencyHealth = state.health.kind === "Insolvent" || (state.health.kind === "Closing" && state.health.insolvent);
    const isPostTtl = ep.sealedAt !== null && currentSlotMs >= ep.sealedAt + terms.maxRequestTtlMs;
    if (isEmergencyHealth || isPostTtl) {
      if (isPostTtl && !isEmergencyHealth && ep.sealedAt !== null) {
        const abortSnapped = computeSnappedValidityWindow(
          config,
          state,
          vault,
          currentSlotMs,
          this.wallet.slotConfig,
          undefined,
          { basisSlot: readRes.basis.slot, minLowerFloor: ep.sealedAt + terms.maxRequestTtlMs },
        );
        if (!abortSnapped) return { ok: false, reason: "empty_snapped_validity_window" };
        return mkAbort(undefined, abortSnapped);
      }
      return mkAbort();
    }

    const impairedWithDeposits =
      (state.health.kind === "Impaired" || (state.health.kind === "Closing" && !state.health.insolvent)) &&
      ep.totalSealedDeposits > 0n;
    const callbackAbort =
      epCfg.shouldAbortEpoch !== undefined && readRes.snapshot
        ? await epCfg.shouldAbortEpoch({ vaultId: vault.vaultId, state: readRes.snapshot.state, nowMs: now })
        : false;
    if (impairedWithDeposits || callbackAbort) {
      if (abortAuth === null) {
        return { ok: false, reason: impairedWithDeposits ? "impaired_epoch_abort_not_authorized" : "epoch_abort_not_authorized" };
      }
      return mkAbort(abortAuth);
    }

    const isManaged = terms.accountingProfile.kind === "ManagedVault";
    const preferRealizing = epCfg.preferRealizingWhenShort ?? true;
    const maxRealizingExceeded =
      ep.phase === "EpochRealizing" && epCfg.maxRealizingMs !== undefined && ep.sealedAt !== null && now >= ep.sealedAt + epCfg.maxRealizingMs;

    // 2. Valuation resolution (ManagedVault requires Mode 3 EpochAttested or Mode 1 OnChainSnapshot)
    let e0: bigint;
    let lockSnapped: ReturnType<typeof snapValidityRangeToSlots>;
    let valuation: ValuationTxInput | undefined;

    if (isManaged) {
      const parsedVal = parseManagedValuationFromRead(readRes, vault, state, stateUtxo, currentSlotMs, this.wallet.slotConfig);
      if (!parsedVal.ok || (parsedVal.data.basisKind !== "EpochAttested" && parsedVal.data.basisKind !== "OnChainSnapshot")) {
        if (ep.phase === "EpochSealed" && ep.totalSealedRedemptions > 0n && preferRealizing && state.managed !== null && managerAuth !== null) {
          const estGross = floorDiv(ep.totalSealedRedemptions * state.managed.navAnchorNum, state.managed.navAnchorDen);
          const estAvail = state.idleAssets > owedFeesOf(state.fees) ? state.idleAssets - owedFeesOf(state.fees) : 0n;
          if (state.idleAssets < owedFeesOf(state.fees) || estAvail < estGross) return mkBeginRealizing(managerAuth);
        }
        if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
        return { ok: false, reason: parsedVal.ok ? "lock_epoch_requires_epoch_attested_or_snapshot_nav" : parsedVal.reason };
      }
      const val = parsedVal.data;
      const ap = terms.accountingProfile;
      const ms = state.managed!;
      const eHold0 = val.e0 - owedFeesOf(state.fees);
      if (ap.maxNavDeviationBps > 0n && state.economicSupply > 0n) {
        if (eHold0 <= 0n || !navWithinCircuitBreaker(eHold0, state.economicSupply, terms.virtualAssets, terms.virtualShares, ms.navAnchorNum, ms.navAnchorDen, ap.maxNavDeviationBps)) {
          if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
          return { ok: false, reason: "nav_circuit_breaker_tripped" };
        }
      }
      e0 = val.e0;
      lockSnapped = val.snapped;
      valuation = val.valuation;
    } else {
      if (!snappedBase) {
        if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
        return { ok: false, reason: "empty_snapped_validity_window" };
      }
      e0 = state.idleAssets;
      lockSnapped = snappedBase;
    }

    if (state.fees !== null && state.fees.lastFeeTimestamp > lockSnapped.validFromMs) {
      if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
      return { ok: false, reason: "last_fee_timestamp_in_future" };
    }
    if (terms.fees.managementBps > 0n && lockSnapped.validToMs - lockSnapped.validFromMs > terms.maxTxValidityMs) {
      if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
      return { ok: false, reason: "validity_window_exceeds_max" };
    }

    // 3. Risk-2 fee-protected pro-rata lock parameters
    const lockParams = computeProRataLockParams({
      idleAssets: state.idleAssets, e0, sPre: state.economicSupply,
      virtualAssets: terms.virtualAssets, virtualShares: terms.virtualShares,
      health: state.health, feesSchedule: terms.fees, feesIn: state.fees,
      totalSealedRedemptions: ep.totalSealedRedemptions, txLower: lockSnapped.validFromMs,
    });

    const hasCashShortfall =
      lockParams.cashShortfall &&
      (lockParams.ok ? !lockParams.isFullFill : lockParams.reason === "insufficient_exit_liquidity");
    if (ep.phase === "EpochSealed" && isManaged && ep.totalSealedRedemptions > 0n && preferRealizing && hasCashShortfall) {
      return managerAuth !== null ? mkBeginRealizing(managerAuth) : { ok: false, reason: "epoch_realizing_not_authorized" };
    }

    if (ep.phase === "EpochRealizing" && ep.totalSealedRedemptions > 0n) {
      const minFillBps = epCfg.minRealizedFillBps ?? BPS_DENOM;
      const realizingTimedOut = epCfg.realizingTimeoutMs !== undefined && ep.sealedAt !== null && now >= ep.sealedAt + epCfg.realizingTimeoutMs;
      if (!(lockParams.ok && (lockParams.fillBps >= minFillBps || realizingTimedOut))) {
        if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
        return { ok: false, reason: lockParams.ok ? "awaiting_realization_liquidity" : lockParams.reason };
      }
    }

    if (!lockParams.ok) {
      if (maxRealizingExceeded && abortAuth !== null) return mkAbort(abortAuth);
      return { ok: false, reason: lockParams.reason };
    }
    if (operatorAuth === null) return { ok: false, reason: "epoch_lock_not_authorized" };

    const plan = buildLockEpochReadyTx({
      config, configRef, stateUtxo, state,
      exitLiquidity: lockParams.exitLiquidity, fillNum: lockParams.fillNum, fillDen: lockParams.fillDen,
      auth: operatorAuth, txLower: lockSnapped.validFromMs, txUpper: lockSnapped.validToMs, slotConfig: this.wallet.slotConfig,
      ...(valuation !== undefined ? { valuation } : {}),
      ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
      ...(globalRefs !== undefined ? { globalRefs } : {}),
    });
    return {
      ok: true,
      planned: {
        action: "LockEpochReady",
        expectedAction: {
          action: "LockEpochReady",
          exitLiquidity: lockParams.exitLiquidity,
          fillNum: lockParams.fillNum,
          fillDen: lockParams.fillDen,
        },
        epochId: ep.epochId, plan, effectiveAuth: operatorAuth, usesValuation: isManaged,
        snapped: lockSnapped, fillNumerator: lockParams.fillNum, fillDenominator: lockParams.fillDen, exitLiquidity: lockParams.exitLiquidity,
      },
    };
  }

  private planReadyPhase(
    vault: VaultKeeperConfig,
    state: StateDatum,
    ep: EpochState,
    stateUtxo: Utxo,
    configRef: OutputReference,
    globalRefs: ReturnType<typeof mergeGlobalRefs>,
    completeAuth: RoleAuthWitness | null,
    currentSlotMs: bigint,
    basisSlot: number,
  ): PlanOutcome {
    const { config } = vault;
    const terms = config.terms;
    const isFullyDrained = ep.settledDeposits === ep.totalSealedDeposits && ep.settledRedemptions === ep.totalSealedRedemptions;
    const isPostTtl = ep.sealedAt !== null && currentSlotMs >= ep.sealedAt + terms.maxRequestTtlMs;
    const isPostDrainTimeout = ep.readyAt !== null && currentSlotMs >= ep.readyAt + terms.epochDrainTimeoutMs;

    if (!isFullyDrained && !isPostTtl && !isPostDrainTimeout) return { ok: false, reason: "epoch_ready_draining" };
    if (!isFullyDrained && !isPostTtl && completeAuth === null) return { ok: false, reason: "epoch_complete_timeout_not_authorized" };
    let minTimeoutFloor: bigint | undefined;
    if (!isFullyDrained) {
      if (isPostTtl && ep.sealedAt !== null) {
        minTimeoutFloor = ep.sealedAt + terms.maxRequestTtlMs;
      } else if (isPostDrainTimeout && ep.readyAt !== null) {
        minTimeoutFloor = ep.readyAt + terms.epochDrainTimeoutMs;
      }
    }
    const snapped = computeSnappedValidityWindow(
      config,
      state,
      vault,
      currentSlotMs,
      this.wallet.slotConfig,
      undefined,
      {
        basisSlot,
        ...(minTimeoutFloor !== undefined ? { minLowerFloor: minTimeoutFloor } : {}),
      },
    );
    if ((isPostTtl || isPostDrainTimeout) && !snapped) return { ok: false, reason: "empty_snapped_validity_window" };
    const effectiveAuth = !isFullyDrained && !isPostTtl ? completeAuth ?? undefined : undefined;
    const plan = buildCompleteEpochTx({
      config, configRef, stateUtxo, state, slotConfig: this.wallet.slotConfig,
      ...(effectiveAuth !== undefined ? { auth: effectiveAuth } : {}),
      ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
      ...(snapped !== null ? { txLower: snapped.validFromMs, txUpper: snapped.validToMs } : {}),
      ...(globalRefs !== undefined ? { globalRefs } : {}),
    });
    return {
      ok: true,
      planned: {
        action: "CompleteEpoch", expectedAction: { action: "CompleteEpoch" }, epochId: ep.epochId,
        plan, ...(effectiveAuth ? { effectiveAuth } : {}), usesValuation: false, snapped,
      },
    };
  }

  private buildVerifyCtx(vault: VaultKeeperConfig, planned: PlannedEpochAction, stateUtxo: Utxo): WalletVerificationContext {
    const { config } = vault;
    const terms = config.terms;
    const epochLogicHash = config.modules.epochLogic!;
    const spentInputs: Utxo[] = [stateUtxo, ...(planned.effectiveAuth?.kind === "CapabilityNft" ? [planned.effectiveAuth.nftUtxo] : [])];
    const withdrawZeroList: (Hash28 | null | undefined)[] = [
      epochLogicHash,
      planned.usesValuation && terms.accountingProfile.kind === "ManagedVault" ? terms.accountingProfile.valuationValidator : null,
      ...collectSpentPlbWithdrawScripts(vault, spentInputs),
    ];
    const sharePolicy = terms.shareProfile.kind === "Cip113Programmable" ? terms.shareProfile.sharePolicy : config.vaultId;
    const maxFeeLovelace = vault.epochKeeper?.maxKeeperFeeLovelace ?? this.wallet.maxFeeLovelace;
    const maxValidityWindowSlots =
      planned.action === "LockEpochReady" && terms.fees.managementBps > 0n && terms.maxTxValidityMs > 0n
        ? terms.maxTxValidityMs / this.wallet.slotConfig.slotLengthMs
        : undefined;

    return {
      userCredentials: this.wallet.userCredentials,
      ...(this.wallet.allowedUserStakeCredentials !== undefined ? { allowedUserStakeCredentials: this.wallet.allowedUserStakeCredentials } : {}),
      ...(this.wallet.cip113PlBaseHashes !== undefined ? { cip113PlBaseHashes: this.wallet.cip113PlBaseHashes } : {}),
      allowedWithdrawZeroScripts: dedupHashes(withdrawZeroList),
      allowedRoleAuthWithdrawScripts: collectRoleAuthWithdrawScripts(planned.effectiveAuth),
      expectedMint: {},
      allowedSigners: collectAllowedSigners({ ...this.wallet, auth: planned.effectiveAuth }),
      allowedCertificates: [],
      allowedAuxiliaryLabels: [],
      allowReferenceScriptsOnOutputs: false,
      epochLogicScriptHash: epochLogicHash,
      epochSharePolicyId: sharePolicy,
      ...(planned.usesValuation && terms.accountingProfile.kind === "ManagedVault" ? { valuationValidatorScriptHash: terms.accountingProfile.valuationValidator } : {}),
      ...(config.modules.managedLogic !== null ? { managedLogicScriptHash: config.modules.managedLogic } : {}),
      networkId: this.wallet.networkId,
      ...(maxValidityWindowSlots !== undefined ? { maxValidityWindowSlots } : {}),
      ...(maxFeeLovelace !== undefined ? { maxFeeLovelace } : {}),
      ...(this.wallet.maxCollateralLovelace !== undefined ? { maxCollateralLovelace: this.wallet.maxCollateralLovelace } : {}),
    };
  }

  async runVault(vault: VaultKeeperConfig, opts: EpochKeeperRunOptions = {}): Promise<EpochKeeperActionResult> {
    const { config } = vault;
    const initialNow = safeNowMs(vault.nowMs);
    if (vault.epochKeeper?.enabled !== true) return this.skip(vault.vaultId, "epoch_keeper_disabled", initialNow);
    if (config.modules.epochLogic === null) return this.skip(vault.vaultId, "epoch_logic_not_configured", initialNow);
    if (config.terms.settlers.kind !== "AllowlistedSettlers") return this.skip(vault.vaultId, "epoch_requires_allowlisted_settlers", initialNow);
    if (config.terms.epochDrainTimeoutMs <= 0n || config.terms.epochDrainTimeoutMs > config.terms.maxRequestTtlMs) {
      return this.skip(vault.vaultId, "invalid_epoch_drain_timeout", initialNow);
    }

    const pinnedKeys: (keyof BasisCursor)[] | null =
      opts.expectedBasis !== undefined
        ? (Object.keys(opts.expectedBasis) as (keyof BasisCursor)[]).filter((k) => opts.expectedBasis![k] !== undefined)
        : null;
    let expectedBasis: ExpectedBasis | undefined = opts.expectedBasis;

    for (let attempt = 0; attempt <= this.maxBasisRetries; attempt++) {
      const now = safeNowMs(vault.nowMs);
      let readRes: VaultReadResponse;
      try {
        readRes = await this.client.readVault(
          vault.vaultId,
          { include: ["snapshot", "nav", "context"], ...(expectedBasis !== undefined ? { expectedBasis } : {}) },
          { retryOnBasisMismatch: false, ...(opts.signal !== undefined ? { signal: opts.signal } : {}) },
        );
      } catch (err) {
        if (err instanceof CvsBasisMismatchError && attempt < this.maxBasisRetries && pinnedKeys !== null && pinnedKeys.length > 0) {
          const { next, progressed } = refreshPinnedExpectedBasis(pinnedKeys, expectedBasis, err.currentBasis);
          if (!progressed) return this.fail(vault.vaultId, formatError(err), now);
          this.emit({ type: "basis_conflict_retry", vaultId: vault.vaultId, attempt: attempt + 1, maxRetries: this.maxBasisRetries, expectedBasis: err.expectedBasis, currentBasis: err.currentBasis, timestampMs: now });
          expectedBasis = next;
          continue;
        }
        return this.fail(vault.vaultId, formatError(err), now);
      }

      try {
        if (readRes.snapshot?.vault.status === "closed" || readRes.basis.stateRef === null || !readRes.context?.stateUtxo || !readRes.context?.configUtxo) {
          return this.skip(vault.vaultId, "vault_closed_or_missing_context", now);
        }
        const state = decodeOrReconstructStateDatum(readRes, config);
        if (state.configVersion !== config.configVersion) return this.skip(vault.vaultId, "config_version_mismatch", now);
        if ((config.terms.accountingProfile.kind === "DirectCustody") !== (state.managed === null)) {
          return this.skip(vault.vaultId, "accounting_profile_state_mismatch", now);
        }
        if (state.epoch === null) return this.skip(vault.vaultId, "not_tier2_epoch_vault", now);
        if (!validUQty(state.sequence + 1n)) return this.skip(vault.vaultId, "sequence_overflow", now);

        const ep = state.epoch;
        const stateUtxo = await enrichManagedStateUtxo(this.adapter, config, buildStateUtxoFromRead(readRes, config, state));
        const configRef = parseOutRef(readRes.context.configUtxo.utxoRef);
        const globalRefs = mergeGlobalRefs(vault.globalRefs, readRes.context.referenceScripts);
        const currentSlotMs = floorPosixMsToSlotStart(now, this.wallet.slotConfig);
        const managerAuth = resolveRoleWitness(config.governance.manager, this.wallet);
        const adminAuth = resolveRoleWitness(config.governance.admin, this.wallet);
        const abortOrCompleteAuth = managerAuth ?? adminAuth;
        const operatorAuth =
          config.governance.manager !== null
            ? managerAuth
            : config.terms.accountingProfile.kind === "ManagedVault"
              ? null
              : (adminAuth ?? resolveAllowlistedSettlerWitness(config.terms.settlers, this.wallet));

        const plannedRes =
          ep.phase === "EpochOpen"
            ? await this.planOpenPhase(vault, state, ep, stateUtxo, configRef, globalRefs, operatorAuth, currentSlotMs, readRes.basis.slot, now, opts.signal)
            : ep.phase === "EpochReady"
              ? this.planReadyPhase(vault, state, ep, stateUtxo, configRef, globalRefs, abortOrCompleteAuth, currentSlotMs, readRes.basis.slot)
              : await this.planSealedOrRealizingPhase(readRes, vault, state, ep, stateUtxo, configRef, globalRefs, operatorAuth, managerAuth, abortOrCompleteAuth, currentSlotMs, now);

        if (!plannedRes.ok) return this.skip(vault.vaultId, plannedRes.reason, now, ep.phase);
        const planned = plannedRes.planned;
        const evaluated = await this.adapter.buildAndEvaluate(planned.plan);
        const approval = verifyWalletEffects(evaluated, this.buildVerifyCtx(vault, planned, stateUtxo));
        if (
          planned.snapped !== null &&
          (approval.validityRange.validFrom !== planned.snapped.validFromSlot || approval.validityRange.validTo !== planned.snapped.validToSlot)
        ) {
          throw new Error(`Epoch.${planned.action} validity range mismatch: expected [${planned.snapped.validFromSlot}, ${planned.snapped.validToSlot}], got [${String(approval.validityRange.validFrom)}, ${String(approval.validityRange.validTo)}]`);
        }
        verifyEpochActionInCbor(evaluated, config, stateUtxo.ref, planned.expectedAction);

        assertKeeperWalletEconomics(approval, { minLovelaceDelta: -approval.feeLovelace, label: `Epoch.${planned.action}` });
        const signed = await this.adapter.signTx(evaluated);
        await verifySignedWitnessBinding(approval, signed);
        const txHash = await this.adapter.submitTx(signed);

        if (planned.action === "SealEpoch") this.lastSealMs.set(vault.vaultId.toLowerCase(), now);
        const extras = {
          ...(planned.fillNumerator !== undefined ? { fillNumerator: planned.fillNumerator } : {}),
          ...(planned.fillDenominator !== undefined ? { fillDenominator: planned.fillDenominator } : {}),
          ...(planned.exitLiquidity !== undefined ? { exitLiquidity: planned.exitLiquidity } : {}),
        };
        this.emit({ type: "epoch_transitioned", vaultId: vault.vaultId, action: planned.action, epochId: planned.epochId, txHash, ...extras, timestampMs: now });
        return {
          kind: "submitted",
          txHash,
          spentStateRef: outRefKey(stateUtxo.ref),
          itemCount: 1,
          action: planned.action,
          epochId: planned.epochId,
          ...extras,
        };
      } catch (err) {
        if (isBadInputsUtxoError(err)) {
          return this.skip(vault.vaultId, "contention_retry", now);
        }
        return this.fail(vault.vaultId, formatError(err), now);
      }
    }
    return this.fail(vault.vaultId, "Exceeded maxBasisRetries", safeNowMs(vault.nowMs));
  }
}
