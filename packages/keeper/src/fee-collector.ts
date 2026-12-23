// CVS-WIRE-3 Automated Fee Collector & Safety Checkpoint Worker (`FeeCollectorWorker`).
// Routes DirectCustody (`buildCollectFeesTx`) and ManagedVault (permissionless safety downgrades,
// zero-oracle `ClaimUnderlying`, and manager/admin `buildCheckpointNavTx`) with mandatory Conway CBOR
// fee-recipient + anti-double-satisfaction datum tag verification, wallet-effects verification,
// economic gate, and Ed25519 witness binding.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  accrueFees, calcClaimFeeShares, compareOutRef, hexToBytes, navWithinCircuitBreaker,
  owedFeesOf, validUQty,
  type Address, type Asset, type ConfigDatum, type Hash28, type OutputReference,
  type StateDatum,
} from "@cvs/core";
import {
  CvsBasisMismatchError, type BasisCursor, type CvsClient, type ExpectedBasis,
  type VaultReadResponse,
} from "@cvs/client";
import { decodeOutputReference } from "@cvs/schemas";
import {
  addressesEqual, assetKey, buildCheckpointNavTx, buildCollectFeesTx, decodeConwayTransaction,
  hexEq, resolveFeeOutputAddress, shareAssetOf, snapValidityRangeToSlots,
  verifySignedWitnessBinding, verifyWalletEffects,
  type CheckpointNavFeeClaimInput, type EvaluatedTx, type RoleAuthWitness,
  type TxAdapter, type TxPlan, type Utxo, type WalletVerificationContext,
} from "@cvs/tx";
import type {
  FeeCollectionMode, KeeperActionResult, KeeperTelemetryHook, KeeperWalletConfig,
  VaultFeeCollectorConfig, VaultKeeperConfig,
} from "./types.ts";
import {
  assertKeeperWalletEconomics, assertValidKeeperWalletConfig, buildCompanionCustodyUtxos,
  buildStateUtxoFromRead, collectAllowedSigners, collectRoleAuthWithdrawScripts,
  collectVaultCip113Protocols, computeSnappedValidityWindow, decodeOrReconstructStateDatum,
  dedupHashes, enrichManagedCompanionCustody, enrichManagedStateUtxo, floorPosixMsToSlotStart,
  formatError, isBadInputsUtxoError, isKeeperOwnedAddress, mergeGlobalRefs, outRefKey, parseManagedValuationFromRead, parseOutRef,
  refreshPinnedExpectedBasis, resolveAnchoredSlotMs, resolveRoleWitness, safeNowMs, utxoHasPolicy,
} from "./utils.ts";

export type { FeeCollectionMode, VaultFeeCollectorConfig };

const DEFAULT_MAX_BASIS_RETRIES = 3;
const DEFAULT_ADA_FEE_MIN_LOVELACE = 1_500_000n;
const DEFAULT_TOKEN_FEE_MIN_LOVELACE = 2_000_000n;

export interface FeeCollectorWorkerOptions {
  readonly client: CvsClient;
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly maxBasisRetries?: number;
  readonly onEvent?: KeeperTelemetryHook;
}

export interface FeeCollectorRunOptions {
  readonly expectedBasis?: ExpectedBasis;
  readonly forceCheckpoint?: boolean;
  readonly signal?: AbortSignal;
}

export interface FeeCollectorActionResult extends KeeperActionResult {
  readonly action?: "fee_collected" | "safety_checkpoint";
  readonly mode?: FeeCollectionMode;
  readonly safetyReason?: "insolvency" | "circuit_breaker";
}

export interface ExpectedFeePayout {
  readonly isShareClaim: boolean;
  readonly address: Address;
  readonly asset: Asset;
  readonly minQuantity: bigint;
  readonly feeOutputLovelace?: bigint;
  readonly claimAmount: bigint;
  readonly feeShares?: bigint;
}

interface PlannedFeeAction {
  readonly plan: TxPlan;
  readonly usesCheckpointNav: boolean;
  readonly mode: FeeCollectionMode;
  readonly effectiveAuth?: RoleAuthWitness;
  readonly expectedPayout: ExpectedFeePayout | null;
  readonly expectedMint: Readonly<Record<string, bigint>>;
  readonly expectedSpentInputs: readonly Utxo[];
  readonly companionUsed: boolean;
  readonly snapped: ReturnType<typeof snapValidityRangeToSlots> | null;
  readonly safety?: {
    readonly reason: "insolvency" | "circuit_breaker";
    readonly targetHealth: "Impaired" | "Insolvent" | "Closing";
  };
}

/**
 * Independent Conway CBOR fee-recipient output verification: enforces authoritative `feeRecipient`
 * address, minimum asset/share payout quantity, minimum lovelace floor (`expectedMinLovelace`),
 * exact anti-double-satisfaction `InlineDatum(OutputReference(stateInputRef))` tag, AND (when
 * `!opts.feeOwned`) net payout across `outputs - inputs` at `expected.address`. Fails closed if
 * missing, recycled, or tampered.
 */
export function verifyFeeRecipientOutputInCbor(
  evaluated: EvaluatedTx,
  stateInputRef: OutputReference,
  expected: ExpectedFeePayout,
  opts: { readonly feeOwned?: boolean } = {},
): void {
  const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
  const targetKey =
    expected.asset.kind === "NativeAsset"
      ? assetKey(expected.asset.policy, expected.asset.name).toLowerCase()
      : null;
  const isAdaUnderlying = !expected.isShareClaim && expected.asset.kind === "Ada";
  const adaMin = expected.feeOutputLovelace ?? DEFAULT_ADA_FEE_MIN_LOVELACE;
  const expectedMinLovelace = isAdaUnderlying
    ? (expected.minQuantity > adaMin ? expected.minQuantity : adaMin)
    : (expected.feeOutputLovelace ?? DEFAULT_TOKEN_FEE_MIN_LOVELACE);

  const sumAsset = (assets: Readonly<Record<string, bigint>>, key: string): bigint =>
    Object.entries(assets).reduce((s, [k, q]) => (k.toLowerCase() === key ? s + q : s), 0n);

  let matchedTaggedOutput = false;
  let recipientOutLovelace = 0n;
  let recipientOutAsset = 0n;

  for (const out of decoded.body.outputs) {
    if (!addressesEqual(out.address, expected.address)) continue;
    recipientOutLovelace += out.value.lovelace;
    const paidQty = targetKey === null ? out.value.lovelace : sumAsset(out.value.assets, targetKey);
    if (targetKey !== null) recipientOutAsset += paidQty;

    if (!matchedTaggedOutput && out.inlineDatum !== null) {
      let tagRef: OutputReference | null = null;
      try {
        tagRef = decodeOutputReference(out.inlineDatum);
      } catch {
        tagRef = null;
      }
      if (
        tagRef !== null &&
        compareOutRef(tagRef, stateInputRef) === 0 &&
        paidQty >= expected.minQuantity &&
        out.value.lovelace >= expectedMinLovelace
      ) {
        matchedTaggedOutput = true;
      }
    }
  }

  if (!matchedTaggedOutput) {
    throw new Error(
      `FeeCollector CBOR verification failed: missing authoritative feeRecipient output with anti-double-satisfaction tag (${stateInputRef.transactionId}#${stateInputRef.outputIndex}), qty >= ${expected.minQuantity.toString()}, and lovelace >= ${expectedMinLovelace.toString()}`,
    );
  }

  if (!opts.feeOwned) {
    const inputByRef = new Map<string, Utxo>();
    for (const u of evaluated.sortedInputs) {
      inputByRef.set(outRefKey(u.ref), u);
    }
    for (const u of evaluated.resolvedCollateralInputs) {
      const k = outRefKey(u.ref);
      if (!inputByRef.has(k)) {
        inputByRef.set(k, u);
      }
    }

    let recipientInLovelace = 0n;
    let recipientInAsset = 0n;
    for (const ref of decoded.body.inputs) {
      const k = outRefKey(ref);
      const inp = inputByRef.get(k);
      if (!inp) {
        throw new Error(
          `FeeCollector CBOR verification failed: unresolved tx input ${k} during feeRecipient net payout verification`,
        );
      }
      if (addressesEqual(inp.address, expected.address)) {
        recipientInLovelace += inp.value.lovelace;
        if (targetKey !== null) {
          recipientInAsset += sumAsset(inp.value.assets, targetKey);
        }
      }
    }

    const netLovelace = recipientOutLovelace - recipientInLovelace;
    const netAsset = targetKey === null ? netLovelace : recipientOutAsset - recipientInAsset;
    if (netAsset < expected.minQuantity) {
      throw new Error(
        `FeeCollector CBOR verification failed: net feeRecipient payout (${netAsset.toString()}) below expected minimum (${expected.minQuantity.toString()})`,
      );
    }
    if (netLovelace < expectedMinLovelace) {
      throw new Error(
        `FeeCollector CBOR verification failed: net feeRecipient lovelace (${netLovelace.toString()}) below expected minimum (${expectedMinLovelace.toString()})`,
      );
    }
  }
}

export class FeeCollectorWorker {
  private readonly client: CvsClient;
  private readonly adapter: TxAdapter;
  private readonly wallet: KeeperWalletConfig;
  private readonly maxBasisRetries: number;
  private readonly onEvent?: KeeperTelemetryHook;
  private readonly lastCheckpointMs = new Map<string, bigint>();

  constructor(opts: FeeCollectorWorkerOptions) {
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

  private skip(vaultId: Hash28, reason: string, timestampMs: bigint): FeeCollectorActionResult {
    this.emit({ type: "fee_skipped", vaultId, reason, timestampMs });
    return { kind: "skipped", itemCount: 0, reason };
  }

  private fail(vaultId: Hash28, error: string, timestampMs: bigint): FeeCollectorActionResult {
    this.emit({ type: "fee_error", vaultId, error, timestampMs });
    this.emit({ type: "worker_error", worker: "fee-collector", vaultId, error, timestampMs });
    return { kind: "error", itemCount: 0, error };
  }

  private async resolveCompanionCustody(
    readRes: VaultReadResponse,
    config: ConfigDatum,
    claimUnderlyingAmount: bigint,
  ): Promise<{ readonly ok: true; readonly inputs?: Utxo[] } | { readonly ok: false; readonly reason: string }> {
    const terms = config.terms;
    if (terms.underlyingCip113 === null || claimUnderlyingAmount <= 0n) return { ok: true, inputs: undefined };
    let companion = buildCompanionCustodyUtxos(
      readRes.context?.cip113CustodyUtxos ?? [],
      config.vaultId,
      terms.underlyingCip113.programmableLogicBase,
    );
    if (companion.length === 0) return { ok: false, reason: "missing_companion_custody" };
    const uKey = terms.underlying.kind === "NativeAsset" ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase() : null;
    const available = companion.reduce((s, u) => s + (uKey !== null ? (u.value.assets[uKey] ?? 0n) : u.value.lovelace), 0n);
    if (available < claimUnderlyingAmount) return { ok: false, reason: "insufficient_companion_custody" };
    companion = await enrichManagedCompanionCustody(this.adapter, config, companion);
    return { ok: true, inputs: companion };
  }

  private async planAction(
    readRes: VaultReadResponse,
    vault: VaultKeeperConfig,
    state: StateDatum,
    stateUtxo: Utxo,
    configRef: OutputReference,
    currentSlotMs: bigint,
    now: bigint,
    opts: FeeCollectorRunOptions,
  ): Promise<{ readonly ok: true; readonly planned: PlannedFeeAction } | { readonly ok: false; readonly reason: string }> {
    const { config } = vault;
    const terms = config.terms;
    const feeCfg = vault.feeCollector;
    const mode: FeeCollectionMode = feeCfg?.mode ?? "ClaimUnderlying";
    const minAmount = feeCfg?.minFeeCollectAmount ?? 1n;
    const feeOutputLovelace = feeCfg?.feeOutputLovelace;
    const globalRefs = mergeGlobalRefs(vault.globalRefs, readRes.context?.referenceScripts);
    const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
    const shareKey = shareAsset.kind === "NativeAsset" ? assetKey(shareAsset.policy, shareAsset.name).toLowerCase() : "";
    const adminAuth = resolveRoleWitness(config.governance.admin, this.wallet);
    const managerAuth = resolveRoleWitness(config.governance.manager, this.wallet);
    const roleAuth = managerAuth ?? adminAuth;
    const healthAllowsUnderlying =
      state.health.kind === "Healthy" ||
      state.health.kind === "Impaired" ||
      (state.health.kind === "Closing" && !state.health.insolvent);

    const buildZeroOracleUnderlying = async (): Promise<
      { readonly ok: true; readonly planned: PlannedFeeAction } | { readonly ok: false; readonly reason: string }
    > => {
      if (state.fees === null) return { ok: false, reason: "fees_not_enabled" };
      if (state.epoch !== null && state.epoch.phase === "EpochReady") {
        return { ok: false, reason: "epoch_ready_blocks_underlying_fee_claim" };
      }
      if (!healthAllowsUnderlying) return { ok: false, reason: "health_blocks_claim_underlying" };
      const maxClaim = state.fees.owedFees < state.idleAssets ? state.fees.owedFees : state.idleAssets;
      if (maxClaim < minAmount || maxClaim < 1n) return { ok: false, reason: "below_min_fee_collect_amount" };
      const comp = await this.resolveCompanionCustody(readRes, config, maxClaim);
      if (!comp.ok) return comp;
      const anchoredZeroOracleMs = resolveAnchoredSlotMs(currentSlotMs, this.wallet.slotConfig, {
        basisSlot: readRes.basis.slot,
        ...(state.fees !== null ? { minLowerFloor: state.fees.lastFeeTimestamp } : {}),
      });
      const plan = buildCollectFeesTx({
        config, configRef, stateUtxo, state, mode: "ClaimUnderlying", amount: maxClaim,
        ...(feeOutputLovelace !== undefined ? { feeOutputLovelace } : {}),
        ...(comp.inputs !== undefined ? { companionCustodyInputs: comp.inputs } : {}),
        ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
        txLower: anchoredZeroOracleMs, slotConfig: this.wallet.slotConfig,
        ...(globalRefs !== undefined ? { globalRefs } : {}),
      });
      const address = resolveFeeOutputAddress(terms.fees.feeRecipient, false, terms.underlyingCip113, terms.shareProfile, config.vaultId);
      return {
        ok: true,
        planned: {
          plan, usesCheckpointNav: false, mode: "ClaimUnderlying",
          expectedPayout: { isShareClaim: false, address, asset: terms.underlying, minQuantity: maxClaim, feeOutputLovelace, claimAmount: maxClaim },
          expectedMint: {}, expectedSpentInputs: [stateUtxo, ...(comp.inputs ?? [])],
          companionUsed: comp.inputs !== undefined && comp.inputs.length > 0, snapped: null,
        },
      };
    };

    // 1. DirectCustody
    if (terms.accountingProfile.kind === "DirectCustody") {
      if (state.managed !== null) return { ok: false, reason: "direct_custody_has_managed_state" };
      if (state.fees === null) return { ok: false, reason: "fees_not_enabled" };
      if (mode === "CheckpointOnly") return { ok: false, reason: "checkpoint_only_requires_managed_vault" };
      if (mode === "ClaimUnderlying") return buildZeroOracleUnderlying();

      if (state.health.kind !== "Healthy") return { ok: false, reason: "health_blocks_claim_fee_shares" };
      if (state.epoch !== null && state.epoch.phase === "EpochReady") return { ok: false, reason: "epoch_ready_blocks_claim_fee_shares" };
      if (state.economicSupply <= 0n) return { ok: false, reason: "zero_economic_supply" };
      if ((config.governance.admin !== null || config.governance.manager !== null) && roleAuth === null) {
        return { ok: false, reason: "fee_collector_not_authorized" };
      }
      const snapped = computeSnappedValidityWindow(
        config,
        state,
        vault,
        currentSlotMs,
        this.wallet.slotConfig,
        undefined,
        { basisSlot: readRes.basis.slot },
      );
      if (!snapped) return { ok: false, reason: "empty_snapped_validity_window" };
      if (state.fees.lastFeeTimestamp > snapped.validFromMs) {
        return { ok: false, reason: "last_fee_timestamp_in_future" };
      }
      const acc = accrueFees(state.idleAssets, state.economicSupply, terms.virtualAssets, terms.virtualShares, state.health, terms.fees, state.fees, snapped.validFromMs);
      if (acc.feesPre === null || acc.feesPre.owedFees < minAmount || acc.feesPre.owedFees < 1n) {
        return { ok: false, reason: "below_min_fee_collect_amount" };
      }
      let shareRes;
      try {
        shareRes = calcClaimFeeShares(state.idleAssets, state.economicSupply, terms.virtualAssets, terms.virtualShares, acc.feesPre.owedFees, acc.feesPre.owedFees, acc.feesPre);
      } catch {
        return { ok: false, reason: "fee_shares_zero_or_insolvent" };
      }
      const plan = buildCollectFeesTx({
        config, configRef, stateUtxo, state, mode: "ClaimFeeShares", amount: acc.feesPre.owedFees,
        ...(feeOutputLovelace !== undefined ? { feeOutputLovelace } : {}),
        ...(roleAuth !== null ? { auth: roleAuth } : {}),
        ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
        txLower: snapped.validFromMs, txUpper: snapped.validToMs, slotConfig: this.wallet.slotConfig,
        ...(globalRefs !== undefined ? { globalRefs } : {}),
      });
      const address = resolveFeeOutputAddress(terms.fees.feeRecipient, true, terms.underlyingCip113, terms.shareProfile, config.vaultId);
      return {
        ok: true,
        planned: {
          plan, usesCheckpointNav: false, mode: "ClaimFeeShares",
          ...(roleAuth !== null ? { effectiveAuth: roleAuth } : {}),
          expectedPayout: { isShareClaim: true, address, asset: shareAsset, minQuantity: shareRes.feeShares, feeOutputLovelace, claimAmount: acc.feesPre.owedFees, feeShares: shareRes.feeShares },
          expectedMint: shareKey ? { [shareKey]: shareRes.feeShares } : {},
          expectedSpentInputs: [stateUtxo, ...(roleAuth?.kind === "CapabilityNft" ? [roleAuth.nftUtxo] : [])],
          companionUsed: false, snapped,
        },
      };
    }

    // 2. ManagedVault
    if (state.managed === null) return { ok: false, reason: "missing_managed_state" };
    const ap = terms.accountingProfile;
    const allowSafety = feeCfg?.allowPermissionlessSafetyDowngrade ?? true;
    const epochBlocksCheckpoint = state.epoch !== null && state.epoch.phase === "EpochReady";
    const parsedVal =
      config.modules.managedLogic !== null && !epochBlocksCheckpoint
        ? parseManagedValuationFromRead(readRes, vault, state, stateUtxo, currentSlotMs, this.wallet.slotConfig)
        : ({ ok: false, reason: epochBlocksCheckpoint ? "epoch_ready_blocks_checkpoint" : "managed_logic_not_configured" } as const);

    let isInsolvent = false;
    let cbBreach = false;
    let is100PctCashProfit = false;
    if (parsedVal.ok) {
      const val = parsedVal.data;
      const eHold0 = val.e0 - owedFeesOf(state.fees);
      const s0 = state.economicSupply;
      isInsolvent = eHold0 <= 0n && s0 > 0n;
      const alreadyInsolvent = state.health.kind === "Insolvent" || (state.health.kind === "Closing" && state.health.insolvent);
      cbBreach = !isInsolvent && s0 > 0n && ap.maxNavDeviationBps > 0n && !navWithinCircuitBreaker(eHold0, s0, terms.virtualAssets, terms.virtualShares, state.managed.navAnchorNum, state.managed.navAnchorDen, ap.maxNavDeviationBps);
      is100PctCashProfit = val.deployedNext === 0n && val.liabilitiesNext === 0n && val.e0 === state.idleAssets && (eHold0 + terms.virtualAssets) * state.managed.navAnchorDen > (s0 + terms.virtualShares) * state.managed.navAnchorNum;

      // (a) Highest priority: Permissionless Safety Downgrades (Insolvency or CB Breach)
      if (allowSafety && ((isInsolvent && !alreadyInsolvent) || (cbBreach && !is100PctCashProfit && state.health.kind === "Healthy"))) {
        const reason = isInsolvent ? "insolvency" : "circuit_breaker";
        const targetHealth = isInsolvent ? (state.health.kind === "Closing" ? "Closing" : "Insolvent") : "Impaired";
        const plan = buildCheckpointNavTx({
          config, configRef, stateUtxo, state, valuation: val.valuation, feeClaim: null, adminAuthorized: false,
          ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
          txLower: val.snapped.validFromMs, txUpper: val.snapped.validToMs, slotConfig: this.wallet.slotConfig,
          ...(globalRefs !== undefined ? { globalRefs } : {}),
        });
        return {
          ok: true,
          planned: {
            plan, usesCheckpointNav: true, mode: "CheckpointOnly", expectedPayout: null, expectedMint: {},
            expectedSpentInputs: [stateUtxo], companionUsed: false, snapped: val.snapped,
            safety: { reason, targetHealth },
          },
        };
      }
    }

    // (b) Zero-Oracle Permissionless ClaimUnderlying when Healthy/Impaired/non-insolvent Closing and not insolvent
    if (mode === "ClaimUnderlying" && healthAllowsUnderlying && !isInsolvent && state.fees !== null) {
      if (epochBlocksCheckpoint) {
        return { ok: false, reason: "epoch_ready_blocks_underlying_fee_claim" };
      }
      const zeroOracle = await buildZeroOracleUnderlying();
      if (zeroOracle.ok || roleAuth === null) return zeroOracle;
    }

    // (c) Manager/Admin buildCheckpointNavTx
    if (roleAuth === null) return { ok: false, reason: "managed_checkpoint_not_authorized" };
    if (!parsedVal.ok) return { ok: false, reason: parsedVal.reason };
    if (cbBreach && !is100PctCashProfit && adminAuth === null) {
      return { ok: false, reason: "nav_circuit_breaker_requires_admin" };
    }
    const effectiveRoleAuth = cbBreach && !is100PctCashProfit ? adminAuth! : roleAuth;
    const val = parsedVal.data;
    const recorded = this.lastCheckpointMs.get(vault.vaultId.toLowerCase()) ?? 0n;
    const feeTs = state.fees?.lastFeeTimestamp ?? 0n;
    const lastRefMs = recorded > feeTs ? recorded : feeTs;
    const intervalMs = feeCfg?.checkpointIntervalMs;
    const checkpointDue = opts.forceCheckpoint === true || (intervalMs !== undefined && intervalMs > 0n && now - lastRefMs >= intervalMs);

    let feeClaim: CheckpointNavFeeClaimInput | null = null;
    let expectedPayout: ExpectedFeePayout | null = null;
    let expectedMint: Record<string, bigint> = {};
    let companionInputs: Utxo[] | undefined;

    if (isInsolvent) {
      if (!checkpointDue) {
        return {
          ok: false,
          reason: mode === "CheckpointOnly" ? "checkpoint_interval_not_elapsed" : "vault_insolvent_blocks_fee_claim",
        };
      }
    } else {
      if (state.fees !== null && state.fees.lastFeeTimestamp > val.snapped.validFromMs) {
        return { ok: false, reason: "last_fee_timestamp_in_future" };
      }
      const acc = accrueFees(val.e0, state.economicSupply, terms.virtualAssets, terms.virtualShares, state.health, terms.fees, state.fees, val.snapped.validFromMs);
      if (mode === "ClaimFeeShares") {
        if (state.health.kind === "Healthy" && acc.feesPre !== null && acc.feesPre.owedFees >= minAmount && acc.feesPre.owedFees >= 1n && state.economicSupply > 0n) {
          try {
            const shareRes = calcClaimFeeShares(val.e0, state.economicSupply, terms.virtualAssets, terms.virtualShares, acc.feesPre.owedFees, acc.feesPre.owedFees, acc.feesPre);
            feeClaim = { mode: "ClaimFeeShares", amount: acc.feesPre.owedFees, ...(feeOutputLovelace !== undefined ? { feeOutputLovelace } : {}) };
            const address = resolveFeeOutputAddress(terms.fees.feeRecipient, true, terms.underlyingCip113, terms.shareProfile, config.vaultId);
            expectedPayout = { isShareClaim: true, address, asset: shareAsset, minQuantity: shareRes.feeShares, feeOutputLovelace, claimAmount: acc.feesPre.owedFees, feeShares: shareRes.feeShares };
            if (shareKey) expectedMint = { [shareKey]: shareRes.feeShares };
          } catch {
            if (!checkpointDue) return { ok: false, reason: "fee_shares_zero_or_insolvent" };
          }
        } else if (!checkpointDue) {
          return { ok: false, reason: "below_min_fee_collect_amount" };
        }
      } else if (mode === "ClaimUnderlying") {
        const maxClaim = acc.feesPre !== null && healthAllowsUnderlying
          ? (acc.feesPre.owedFees < state.idleAssets ? acc.feesPre.owedFees : state.idleAssets)
          : 0n;
        if (maxClaim >= minAmount && maxClaim >= 1n) {
          const comp = await this.resolveCompanionCustody(readRes, config, maxClaim);
          if (!comp.ok) return comp;
          companionInputs = comp.inputs;
          feeClaim = { mode: "ClaimUnderlying", amount: maxClaim, ...(feeOutputLovelace !== undefined ? { feeOutputLovelace } : {}) };
          const address = resolveFeeOutputAddress(terms.fees.feeRecipient, false, terms.underlyingCip113, terms.shareProfile, config.vaultId);
          expectedPayout = { isShareClaim: false, address, asset: terms.underlying, minQuantity: maxClaim, feeOutputLovelace, claimAmount: maxClaim };
        } else if (!checkpointDue) {
          return { ok: false, reason: "below_min_fee_collect_amount" };
        }
      } else if (!checkpointDue) {
        return { ok: false, reason: "checkpoint_interval_not_elapsed" };
      }
    }

    const plan = buildCheckpointNavTx({
      config, configRef, stateUtxo, state, valuation: val.valuation, feeClaim, auth: effectiveRoleAuth,
      adminAuthorized: effectiveRoleAuth === adminAuth,
      ...(companionInputs !== undefined ? { companionCustodyInputs: companionInputs } : {}),
      ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
      txLower: val.snapped.validFromMs, txUpper: val.snapped.validToMs, slotConfig: this.wallet.slotConfig,
      ...(globalRefs !== undefined ? { globalRefs } : {}),
    });
    return {
      ok: true,
      planned: {
        plan, usesCheckpointNav: true, mode: feeClaim === null ? "CheckpointOnly" : feeClaim.mode,
        effectiveAuth: effectiveRoleAuth, expectedPayout, expectedMint,
        expectedSpentInputs: [stateUtxo, ...(companionInputs ?? []), ...(effectiveRoleAuth.kind === "CapabilityNft" ? [effectiveRoleAuth.nftUtxo] : [])],
        companionUsed: companionInputs !== undefined && companionInputs.length > 0, snapped: val.snapped,
      },
    };
  }

  private buildVerifyCtx(
    vault: VaultKeeperConfig,
    planned: PlannedFeeAction,
  ): { readonly ctx: WalletVerificationContext; readonly plbHashes?: readonly Hash28[] } {
    const { config } = vault;
    const terms = config.terms;
    const withdrawZeroList: (Hash28 | null | undefined)[] = [
      planned.usesCheckpointNav ? config.modules.managedLogic : config.modules.adminLogic,
    ];
    if (planned.usesCheckpointNav && terms.accountingProfile.kind === "ManagedVault") {
      withdrawZeroList.push(terms.accountingProfile.valuationValidator);
    }
    if (planned.companionUsed) withdrawZeroList.push(vault.vaultId);
    if (terms.shareProfile.kind === "Cip113Programmable" && Object.values(planned.expectedMint).some((q) => q !== 0n)) {
      withdrawZeroList.push(terms.shareProfile.issuanceLogic);
    }

    const addPlbWithdraw = (plBase: Hash28, plGlobal: Hash28, assetPolicy: Hash28 | null, tv?: Hash28) => {
      const matched = planned.expectedSpentInputs.filter(
        (i) => i.address.paymentCredential.type === "Script" && hexEq(i.address.paymentCredential.hash, plBase),
      );
      if (matched.length === 0) return;
      withdrawZeroList.push(plGlobal);
      if (tv !== undefined && (assetPolicy === null || matched.some((i) => utxoHasPolicy(i, assetPolicy)))) {
        withdrawZeroList.push(tv);
      }
    };
    if (terms.underlyingCip113 !== null) {
      addPlbWithdraw(terms.underlyingCip113.programmableLogicBase, terms.underlyingCip113.programmableLogicGlobal, terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null, vault.cip113?.underlying?.transferValidator);
    }
    if (terms.shareProfile.kind === "Cip113Programmable") {
      addPlbWithdraw(terms.shareProfile.protocol.programmableLogicBase, terms.shareProfile.protocol.programmableLogicGlobal, terms.shareProfile.sharePolicy, vault.cip113?.share?.transferValidator ?? terms.shareProfile.transferValidator);
    }
    for (const ep of vault.cip113?.extraProtocols ?? []) {
      addPlbWithdraw(ep.protocol.programmableLogicBase, ep.protocol.programmableLogicGlobal, null, ep.transferValidator);
    }

    const vaultPlbHashes = collectVaultCip113Protocols(vault).map((p) => p.protocol.programmableLogicBase);
    const feePlbHash =
      planned.expectedPayout !== null &&
      planned.expectedPayout.address.paymentCredential.type === "Script" &&
      vaultPlbHashes.some((h) => hexEq(h, planned.expectedPayout!.address.paymentCredential.hash))
        ? planned.expectedPayout.address.paymentCredential.hash
        : undefined;
    const plbHashes =
      this.wallet.cip113PlBaseHashes !== undefined || feePlbHash !== undefined
        ? dedupHashes([...(this.wallet.cip113PlBaseHashes ?? []), feePlbHash])
        : undefined;
    const maxFeeLovelace = vault.feeCollector?.maxKeeperFeeLovelace ?? this.wallet.maxFeeLovelace;
    const maxValidityWindowSlots =
      planned.snapped !== null && terms.fees.managementBps > 0n && terms.maxTxValidityMs > 0n
        ? terms.maxTxValidityMs / this.wallet.slotConfig.slotLengthMs
        : undefined;

    return {
      plbHashes,
      ctx: {
        userCredentials: this.wallet.userCredentials,
        ...(this.wallet.allowedUserStakeCredentials !== undefined ? { allowedUserStakeCredentials: this.wallet.allowedUserStakeCredentials } : {}),
        ...(plbHashes !== undefined ? { cip113PlBaseHashes: plbHashes } : {}),
        allowedWithdrawZeroScripts: dedupHashes(withdrawZeroList),
        allowedRoleAuthWithdrawScripts: collectRoleAuthWithdrawScripts(planned.effectiveAuth),
        expectedMint: planned.expectedMint,
        allowedSigners: collectAllowedSigners({ ...this.wallet, auth: planned.effectiveAuth }),
        allowedCertificates: [],
        allowedAuxiliaryLabels: [],
        allowReferenceScriptsOnOutputs: false,
        ...(terms.accountingProfile.kind === "ManagedVault" && config.modules.managedLogic !== null
          ? { managedLogicScriptHash: config.modules.managedLogic, valuationValidatorScriptHash: terms.accountingProfile.valuationValidator }
          : {}),
        networkId: this.wallet.networkId,
        ...(maxValidityWindowSlots !== undefined ? { maxValidityWindowSlots } : {}),
        ...(maxFeeLovelace !== undefined ? { maxFeeLovelace } : {}),
        ...(this.wallet.maxCollateralLovelace !== undefined ? { maxCollateralLovelace: this.wallet.maxCollateralLovelace } : {}),
      },
    };
  }

  async runVault(vault: VaultKeeperConfig, opts: FeeCollectorRunOptions = {}): Promise<FeeCollectorActionResult> {
    const { config } = vault;
    const initialNow = safeNowMs(vault.nowMs);
    if (vault.feeCollector?.enabled !== true) return this.skip(vault.vaultId, "fee_collector_disabled", initialNow);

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
        if (!validUQty(state.sequence + 1n)) return this.skip(vault.vaultId, "sequence_overflow", now);

        const stateUtxo = await enrichManagedStateUtxo(this.adapter, config, buildStateUtxoFromRead(readRes, config, state));
        const configRef = parseOutRef(readRes.context.configUtxo.utxoRef);
        const currentSlotMs = floorPosixMsToSlotStart(now, this.wallet.slotConfig);

        const plannedRes = await this.planAction(readRes, vault, state, stateUtxo, configRef, currentSlotMs, now, opts);
        if (!plannedRes.ok) return this.skip(vault.vaultId, plannedRes.reason, now);
        const planned = plannedRes.planned;
        const evaluated = await this.adapter.buildAndEvaluate(planned.plan);

        // 1. 13-point Conway wallet-effects verification (including managedLogic & valuationValidator)
        const { ctx: verifyCtx, plbHashes } = this.buildVerifyCtx(vault, planned);
        const approval = verifyWalletEffects(evaluated, verifyCtx);
        if (
          planned.snapped !== null &&
          (approval.validityRange.validFrom !== planned.snapped.validFromSlot ||
            approval.validityRange.validTo !== planned.snapped.validToSlot)
        ) {
          throw new Error(`FeeCollector validity range mismatch: expected [${planned.snapped.validFromSlot}, ${planned.snapped.validToSlot}], got [${String(approval.validityRange.validFrom)}, ${String(approval.validityRange.validTo)}]`);
        }

        // 2. Independent Conway CBOR fee-recipient output & anti-double-satisfaction datum tag verification
        let feeTopupLovelace = 0n;
        let feeOwnedGainLovelace = 0n;
        const gateLabel = planned.usesCheckpointNav ? "Managed.CheckpointNAV" : "Admin.CollectFees";
        if (planned.expectedPayout !== null) {
          const feeOwned = isKeeperOwnedAddress(planned.expectedPayout.address, this.wallet, plbHashes);
          verifyFeeRecipientOutputInCbor(evaluated, stateUtxo.ref, planned.expectedPayout, { feeOwned });
          if (feeOwned) {
            if (!planned.expectedPayout.isShareClaim && planned.expectedPayout.asset.kind === "Ada") {
              feeOwnedGainLovelace = planned.expectedPayout.claimAmount;
            } else if (planned.expectedPayout.asset.kind === "NativeAsset") {
              const targetKey = assetKey(
                planned.expectedPayout.asset.policy,
                planned.expectedPayout.asset.name,
              ).toLowerCase();
              const netDelta = approval.userNetDeltas[targetKey] ?? 0n;
              if (netDelta < planned.expectedPayout.minQuantity) {
                throw new Error(
                  `Keeper economic gate (${gateLabel}): keeper-owned feeRecipient net asset delta for ${targetKey} (${netDelta.toString()}) below expected minimum (${planned.expectedPayout.minQuantity.toString()})`,
                );
              }
            }
          } else if (!planned.expectedPayout.isShareClaim && planned.expectedPayout.asset.kind === "Ada") {
            const minAda = planned.expectedPayout.feeOutputLovelace ?? DEFAULT_ADA_FEE_MIN_LOVELACE;
            if (minAda > planned.expectedPayout.claimAmount) feeTopupLovelace = minAda - planned.expectedPayout.claimAmount;
          } else {
            feeTopupLovelace = planned.expectedPayout.feeOutputLovelace ?? DEFAULT_TOKEN_FEE_MIN_LOVELACE;
          }
        }

        // 3. Strict keeper economic gate BEFORE signing
        assertKeeperWalletEconomics(approval, {
          minLovelaceDelta: feeOwnedGainLovelace - approval.feeLovelace - feeTopupLovelace,
          label: gateLabel,
        });

        // 4. Sign, cryptographically verify Ed25519 witness binding, and submit
        const signed = await this.adapter.signTx(evaluated);
        await verifySignedWitnessBinding(approval, signed);
        const txHash = await this.adapter.submitTx(signed);

        if (planned.usesCheckpointNav) this.lastCheckpointMs.set(vault.vaultId.toLowerCase(), now);
        const spentStateRef = outRefKey(stateUtxo.ref);
        if (planned.safety !== undefined) {
          this.emit({ type: "safety_checkpoint", vaultId: vault.vaultId, txHash, reason: planned.safety.reason, targetHealth: planned.safety.targetHealth, timestampMs: now });
          return { kind: "submitted", action: "safety_checkpoint", mode: "CheckpointOnly", safetyReason: planned.safety.reason, txHash, spentStateRef, itemCount: 1 };
        }
        this.emit({
          type: "fee_collected", vaultId: vault.vaultId, txHash, mode: planned.mode,
          amount: planned.expectedPayout?.claimAmount ?? 0n,
          ...(planned.expectedPayout?.feeShares !== undefined ? { feeShares: planned.expectedPayout.feeShares } : {}),
          timestampMs: now,
        });
        return { kind: "submitted", action: "fee_collected", mode: planned.mode, txHash, spentStateRef, itemCount: 1 };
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
