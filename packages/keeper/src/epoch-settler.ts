// CVS-WIRE-3 Tier-2 Pro-Rata Epoch Draining Batch Settler (`epoch-settler.ts`).
// Invoked by `SettleBatchWorker` when `state.epoch !== null && state.epoch.phase === "EpochReady"`.
// Enforces off-chain blind-sealing (`createdSlot <= sealedAtSlot`), `epochId <= ep.epochId`,
// Sybil-proof partial-fill remainder splits (`calcPartialFillSplit`), Conway min-UTxO conservation,
// and full pre-signing Conway CBOR verification (`verifyWalletEffects`, `verifyBatchOutputsInCbor`,
// `assertKeeperWalletEconomics`, `verifySignedWitnessBinding`).
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MAX_BATCH_HARD_CAP, MODE_ASYNC_ENTRY, MODE_ASYNC_EXIT,
  PAUSE_ASYNC_REQUEST, PAUSE_ENTRY, PAUSE_EXIT, calcPartialFillSplit, compareOutRef, evalPause,
  feeTotal, floorDiv, hexToBytes, owedFeesOf, validUQty, validUQtyPos,
  type Asset, type DeliveryMode, type Hash28, type RequestDatum, type RequestKind,
  type StateDatum,
} from "@cvs/core";
import { parseUQty, type RequestDto, type VaultReadResponse } from "@cvs/client";
import { encodeRequestDatum } from "@cvs/schemas";
import {
  addressesEqual, assetKey, buildSettleBatchTx, decodeConwayTransaction, hexEq, posixMsToSlot,
  shareAssetOf, validPlbAddress, verifySignedWitnessBinding, verifyWalletEffects,
  type RoleAuthWitness, type TxAdapter, type Utxo, type WalletVerificationContext,
} from "@cvs/tx";
import {
  collectSpentPlbWithdrawScripts, verifyBatchOutputsInCbor,
  type EpochSimulatedCandidate, type RemainderPlan,
} from "./epoch-verify.ts";
import type { KeeperWalletConfig, VaultKeeperConfig } from "./types.ts";
import {
  assertKeeperWalletEconomics, buildCompanionCustodyUtxos, buildRequestEscrowUtxo,
  buildStateUtxoFromRead, collectAllowedSigners, collectRoleAuthWithdrawScripts,
  collectVaultCip113Protocols, computeSnappedValidityWindow, dedupHashes,
  enrichManagedCompanionCustody, enrichManagedStateUtxo, floorPosixMsToSlotStart,
  isKeeperOwnedAddress, mergeGlobalRefs, normalizeAuthList, outRefKey, parseAddress, parseOutRef,
  parsePosixMs, parseRoleAuth, parseValueMap,
} from "./utils.ts";

export { verifyBatchOutputsInCbor, type EpochSimulatedCandidate };

const MIN_BRANCH_B_FUNDED_CLAIM_ADA = 3_400_000n;
const MIN_REMAINDER_ESCROW_ADA = 1_800_000n;
const DEFAULT_MIN_OUTPUT_ADA = 1_000_000n;
const DEFAULT_SETTLER_REWARD_MIN_ADA = 1_000_000n;

export type EpochSettleResult =
  | {
      readonly kind: "submitted";
      readonly txHash: string;
      readonly spentStateRef: string;
      readonly itemCount: number;
      readonly settlerFeeLovelace: bigint;
    }
  | { readonly kind: "skipped"; readonly reason: string; readonly candidateCount: number };

function normalizeKind(raw: string): RequestKind | null {
  if (raw === "deposit" || raw === "DepositExactGross") return "DepositExactGross";
  if (raw === "redeem" || raw === "RedeemExactShares") return "RedeemExactShares";
  return null;
}

function normalizeDelivery(raw: string): DeliveryMode | null {
  if (raw === "funded_claim" || raw === "FundedClaim") return "FundedClaim";
  if (raw === "direct_delivery" || raw === "DirectDelivery") return "DirectDelivery";
  return null;
}

export async function settleEpochReadyBatch(params: {
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly vault: VaultKeeperConfig;
  readonly readRes: VaultReadResponse;
  readonly state: StateDatum;
  readonly openRequests: readonly RequestDto[];
  readonly effectiveAuth?: RoleAuthWitness;
  readonly now: bigint;
}): Promise<EpochSettleResult> {
  const { adapter, wallet, vault, readRes, state, openRequests, effectiveAuth, now } = params;
  const { config } = vault;
  const terms = config.terms;
  const ep = state.epoch;
  if (ep === null || ep.phase !== "EpochReady") {
    return { kind: "skipped", reason: "epoch_not_ready", candidateCount: openRequests.length };
  }
  if (config.modules.epochLogic === null || config.modules.batchLogic === null || config.modules.claimScript === null) {
    return { kind: "skipped", reason: "epoch_modules_not_configured", candidateCount: openRequests.length };
  }
  if (terms.settlers.kind !== "AllowlistedSettlers") {
    return { kind: "skipped", reason: "epoch_requires_allowlisted_settlers", candidateCount: openRequests.length };
  }
  if ((terms.accountingProfile.kind === "DirectCustody") !== (state.managed === null)) {
    return { kind: "skipped", reason: "accounting_profile_state_mismatch", candidateCount: openRequests.length };
  }
  if (
    ep.sealedAt === null ||
    !validUQtyPos(ep.lockedEpochX) ||
    !validUQtyPos(ep.lockedEpochY) ||
    !validUQty(ep.fillNumerator) ||
    !validUQtyPos(ep.fillDenominator) ||
    ep.fillNumerator > ep.fillDenominator
  ) {
    return { kind: "skipped", reason: "invalid_locked_epoch_params", candidateCount: openRequests.length };
  }

  const stateUtxo = await enrichManagedStateUtxo(adapter, config, buildStateUtxoFromRead(readRes, config, state));
  const configRef = parseOutRef(readRes.context!.configUtxo.utxoRef);
  const currentSlotMs = floorPosixMsToSlotStart(now, wallet.slotConfig);
  const snapped = computeSnappedValidityWindow(
    config,
    state,
    vault,
    currentSlotMs,
    wallet.slotConfig,
    undefined,
    { basisSlot: readRes.basis.slot },
  );
  if (!snapped) return { kind: "skipped", reason: "empty_snapped_validity_window", candidateCount: openRequests.length };
  const txLower = snapped.validFromMs;
  const txUpper = snapped.validToMs;

  const { effectiveFlags: effPause } = evalPause(state.pause, txLower);
  if ((effPause & PAUSE_ASYNC_REQUEST) !== 0) {
    return { kind: "skipped", reason: "async_paused", candidateCount: openRequests.length };
  }

  let depositsAllowedHealth = false;
  let effectiveExitBps = terms.fees.exitBps;
  if (state.health.kind === "Healthy") depositsAllowedHealth = true;
  else if (state.health.kind === "Impaired") depositsAllowedHealth = false;
  else if (state.health.kind === "Closing") {
    if (state.health.insolvent) return { kind: "skipped", reason: "vault_closing_insolvent", candidateCount: openRequests.length };
    depositsAllowedHealth = false;
    effectiveExitBps = 0n;
  } else {
    return { kind: "skipped", reason: "vault_insolvent", candidateCount: openRequests.length };
  }

  const depositsAllowed =
    depositsAllowedHealth &&
    (terms.executionModes & MODE_ASYNC_ENTRY) !== 0 &&
    (effPause & PAUSE_ENTRY) === 0 &&
    ep.settledDeposits < ep.totalSealedDeposits;
  const redeemsAllowed =
    (terms.executionModes & MODE_ASYNC_EXIT) !== 0 &&
    (effPause & PAUSE_EXIT) === 0 &&
    ep.settledRedemptions < ep.totalSealedRedemptions &&
    ep.fillNumerator > 0n;
  if (!depositsAllowed && !redeemsAllowed) {
    return { kind: "skipped", reason: "epoch_drained_or_blocked", candidateCount: openRequests.length };
  }

  const deployed0 = state.managed ? state.managed.deployedValue : 0n;
  const liabilities0 = state.managed ? state.managed.liabilities : 0n;
  const ePre = state.idleAssets + deployed0 - liabilities0 - owedFeesOf(state.fees);
  if (!(ePre > 0n || (ePre === 0n && state.economicSupply === 0n))) {
    return { kind: "skipped", reason: "pre_batch_insolvent", candidateCount: openRequests.length };
  }

  const sealedAtSlot = ep.sealedAt !== null ? posixMsToSlot(ep.sealedAt, wallet.slotConfig, false) : null;
  const uPlBase = terms.underlyingCip113?.programmableLogicBase ?? null;
  const sPlBase = terms.shareProfile.kind === "Cip113Programmable" ? terms.shareProfile.protocol.programmableLogicBase : null;
  const shareAsset = shareAssetOf(vault.vaultId, terms.shareProfile);
  const minOutputAda = vault.minOutputLovelace ?? DEFAULT_MIN_OUTPUT_ADA;
  const minRemEscrowAda = minOutputAda > MIN_REMAINDER_ESCROW_ADA ? minOutputAda : MIN_REMAINDER_ESCROW_ADA;

  const candidates: EpochSimulatedCandidate[] = [];
  const seenReqRefs = new Set<string>([outRefKey(stateUtxo.ref)]);
  const seenEscRefs = new Set<string>([outRefKey(stateUtxo.ref)]);

  for (const dto of openRequests) {
    if (dto.status !== "open" || !dto.bodyValid || !dto.valueValid || dto.body === null) continue;
    if (!hexEq(dto.vaultId, vault.vaultId) || !hexEq(dto.recovery.vaultId, vault.vaultId)) continue;
    if (sealedAtSlot !== null) {
      if (dto.createdSlot === undefined || !Number.isSafeInteger(dto.createdSlot) || dto.createdSlot < 0) continue;
      if (BigInt(dto.createdSlot) > sealedAtSlot) continue;
    }
    if (dto.body.epochId === null) continue;

    let parsed;
    try {
      parsed = {
        reqRef: parseOutRef(dto.requestRef),
        deadlinePosixMs: parsePosixMs(dto.recovery.deadlinePosixMs, "deadlinePosixMs"),
        refundAddress: parseAddress(dto.recovery.refundAddress),
        controller: parseRoleAuth(dto.recovery.controller),
        receiver: parseAddress(dto.body.receiver),
        offered: parseUQty(dto.body.offered),
        minimumOutput: parseUQty(dto.body.minimumOutput),
        carryLovelace: parseUQty(dto.body.carryLovelace),
        settlerFee: parseUQty(dto.body.settlerFee),
        reqValue: parseValueMap(dto.utxoValue),
        bodyCfgVer: BigInt(dto.body.configVersion),
        dtoCfgVer: dto.configVersion !== null ? BigInt(dto.configVersion) : null,
        reqEpochId: parseUQty(dto.body.epochId),
      };
    } catch {
      continue;
    }
    const {
      reqRef, deadlinePosixMs, refundAddress, controller, receiver, offered, minimumOutput,
      carryLovelace, settlerFee, reqValue, bodyCfgVer, dtoCfgVer, reqEpochId,
    } = parsed;

    if (reqEpochId > ep.epochId || deadlinePosixMs < txUpper || deadlinePosixMs > txLower + terms.maxRequestTtlMs) continue;
    if ((bodyCfgVer !== 0n && bodyCfgVer !== state.configVersion) || (dtoCfgVer !== null && dtoCfgVer !== 0n && dtoCfgVer !== state.configVersion)) continue;
    if (!validUQtyPos(offered) || !validUQtyPos(minimumOutput)) continue;

    const kind = normalizeKind(dto.body.kind);
    const deliveryMode = normalizeDelivery(dto.body.deliveryMode);
    if (kind === null || deliveryMode === null) continue;
    if ((kind === "DepositExactGross" && !depositsAllowed) || (kind === "RedeemExactShares" && !redeemsAllowed)) continue;

    const reqKey = outRefKey(reqRef);
    if (seenReqRefs.has(reqKey)) continue;

    const escrowedAsset: Asset = kind === "DepositExactGross" ? terms.underlying : shareAsset;
    const entAsset: Asset = kind === "DepositExactGross" ? shareAsset : terms.underlying;
    const escPlBase = kind === "DepositExactGross" ? uPlBase : sPlBase;
    const entPlBase = kind === "DepositExactGross" ? sPlBase : uPlBase;
    const recovery = { vaultId: vault.vaultId, controller, refundAddress, deadlinePosixMs };
    const reqAssets = Object.entries(reqValue.assets).filter(([, q]) => q > 0n);

    let pairedEscrowUtxo: Utxo | undefined;
    let escAda = 0n;
    if (escPlBase !== null) {
      if (reqValue.lovelace !== carryLovelace + settlerFee || reqAssets.length !== 0) continue;
      const escDto = dto.cip113EscrowUtxo;
      if (
        escDto === null || escDto.status !== "unspent" || escDto.role !== "request_escrow" ||
        !hexEq(escDto.vaultId, vault.vaultId) || escDto.pairedRef === null || escDto.pairedRef.toLowerCase() !== reqKey ||
        !hexEq(escDto.programmableLogicBase, escPlBase) || !hexEq(escDto.stakeScriptHash, config.modules.requestGuard) ||
        escrowedAsset.kind !== "NativeAsset" || !hexEq(escDto.assetPolicy, escrowedAsset.policy) || !hexEq(escDto.assetName, escrowedAsset.name)
      ) continue;
      try {
        if (parseUQty(escDto.quantity) !== offered) continue;
        pairedEscrowUtxo = buildRequestEscrowUtxo(escDto, recovery, reqRef.outputIndex);
      } catch {
        continue;
      }
      if (!hexEq(pairedEscrowUtxo.ref.transactionId, reqRef.transactionId)) continue;
      const escKey = outRefKey(pairedEscrowUtxo.ref);
      if (seenEscRefs.has(escKey) || seenReqRefs.has(escKey) || escKey === reqKey) continue;
      escAda = pairedEscrowUtxo.value.lovelace;
    } else {
      if (dto.cip113EscrowUtxo !== null) continue;
      const expectedAda = carryLovelace + settlerFee + (escrowedAsset.kind === "Ada" ? offered : 0n);
      if (reqValue.lovelace !== expectedAda) continue;
      if (escrowedAsset.kind === "Ada") {
        if (reqAssets.length !== 0) continue;
      } else {
        const expKey = assetKey(escrowedAsset.policy, escrowedAsset.name).toLowerCase();
        if (reqAssets.length !== 1 || reqAssets[0]![0].toLowerCase() !== expKey || reqAssets[0]![1] !== offered) continue;
      }
    }
    if (entPlBase !== null && !validPlbAddress(receiver, entPlBase, vault.vaultId)) continue;

    let sim: {
      idleDelta: bigint; eDelta: bigint; fee: bigint; sOut: bigint; sIn: bigint; aNetOut: bigint;
      settledDeposits: bigint; settledRedemptions: bigint; earnedFee: bigint; entQty: bigint; pAda: bigint;
      remainderPlan: RemainderPlan | null; remainderCarryLovelace?: bigint; remainderEscrowLovelace?: bigint;
    };

    if (kind === "DepositExactGross") {
      const fIn = feeTotal(offered, terms.fees.entryBps);
      const aNet = offered - fIn;
      const sharesOut = floorDiv(aNet * ep.lockedEpochY, ep.lockedEpochX);
      if (aNet <= 0n || sharesOut < minimumOutput) continue;
      const pAda = carryLovelace + escAda;
      if (deliveryMode === "FundedClaim" && entPlBase !== null) {
        if (pAda < MIN_BRANCH_B_FUNDED_CLAIM_ADA) continue;
      } else if (pAda + (entAsset.kind === "Ada" ? sharesOut : 0n) < minOutputAda) continue;
      sim = {
        idleDelta: offered, eDelta: aNet, fee: fIn, sOut: sharesOut, sIn: 0n, aNetOut: 0n,
        settledDeposits: offered, settledRedemptions: 0n, earnedFee: settlerFee, entQty: sharesOut, pAda, remainderPlan: null,
      };
    } else {
      if (state.economicSupply <= 0n) continue;
      const split = calcPartialFillSplit({
        offered, minimumOutput, carryLovelace, settlerFee,
        fillNumerator: ep.fillNumerator, fillDenominator: ep.fillDenominator, minPartialRemainder: terms.minPartialRemainder,
      });
      if (!split.isFullFill && (!dto.body.allowPartialFill || split.filled <= 0n || !validUQty(ep.epochId + 1n))) continue;
      if (split.filled > state.economicSupply) continue;
      const gOut = floorDiv(split.filled * ep.lockedEpochX, ep.lockedEpochY);
      const fOut = feeTotal(gOut, effectiveExitBps);
      const aNet = gOut - fOut;
      if (gOut <= 0n || aNet < split.settledMinOut || split.settledMinOut < 1n) continue;

      let pAda: bigint;
      let remainderPlan: RemainderPlan | null = null;
      let remainderCarryLovelace: bigint | undefined;
      let remainderEscrowLovelace: bigint | undefined;
      if (split.isFullFill) {
        pAda = carryLovelace + escAda;
        if (deliveryMode === "FundedClaim" && entPlBase !== null) {
          if (pAda < MIN_BRANCH_B_FUNDED_CLAIM_ADA) continue;
        } else if (pAda + (entAsset.kind === "Ada" ? aNet : 0n) < minOutputAda) continue;
      } else {
        const reqCarryRem = split.settlerFeeRem >= minOutputAda ? 0n : minOutputAda - split.settlerFeeRem;
        const carryRem = split.minCarryRem > reqCarryRem ? split.minCarryRem : reqCarryRem;
        const vERem = escPlBase !== null ? minRemEscrowAda : 0n;
        pAda = carryLovelace + escAda - carryRem - vERem;
        const minDeliveryAda =
          deliveryMode === "FundedClaim" && entPlBase !== null
            ? MIN_BRANCH_B_FUNDED_CLAIM_ADA
            : (entAsset.kind === "Ada" ? (aNet >= minOutputAda ? 0n : minOutputAda - aNet) : minOutputAda);
        if (pAda < 0n || pAda < minDeliveryAda) continue;
        remainderCarryLovelace = carryRem;
        if (escPlBase !== null) remainderEscrowLovelace = vERem;
        remainderPlan = { remainder: split.remainder, remainderMinOut: split.remainderMinOut, carryRem, settlerFeeRem: split.settlerFeeRem, vERem };
      }
      sim = {
        idleDelta: -aNet, eDelta: -gOut, fee: fOut, sOut: 0n, sIn: split.filled, aNetOut: aNet,
        settledDeposits: 0n, settledRedemptions: offered, earnedFee: split.settlerFeeEarned, entQty: aNet, pAda,
        remainderPlan, remainderCarryLovelace, remainderEscrowLovelace,
      };
    }

    const requestDatum: RequestDatum = {
      magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, recovery,
      economicBody: {
        configVersion: bodyCfgVer, kind, offered, minimumOutput, receiver, deliveryMode,
        carryLovelace, settlerFee, allowPartialFill: dto.body.allowPartialFill, epochId: reqEpochId,
      },
    };
    seenReqRefs.add(reqKey);
    if (pairedEscrowUtxo) seenEscRefs.add(outRefKey(pairedEscrowUtxo.ref));
    candidates.push({
      item: {
        requestUtxo: {
          ref: reqRef,
          address: { paymentCredential: { type: "Script", hash: config.modules.requestGuard }, stakeCredential: null },
          value: reqValue, datum: encodeRequestDatum(requestDatum), referenceScriptHash: null,
        },
        request: requestDatum,
        ...(pairedEscrowUtxo !== undefined ? { pairedEscrowUtxo } : {}),
        ...(sim.remainderCarryLovelace !== undefined ? { remainderCarryLovelace: sim.remainderCarryLovelace } : {}),
        ...(sim.remainderEscrowLovelace !== undefined ? { remainderEscrowLovelace: sim.remainderEscrowLovelace } : {}),
      },
      kind, offered, idleDelta: sim.idleDelta, eDelta: sim.eDelta, fee: sim.fee, sOut: sim.sOut, sIn: sim.sIn,
      aNetOut: sim.aNetOut, settledDeposits: sim.settledDeposits, settledRedemptions: sim.settledRedemptions,
      settlerFee: sim.earnedFee, entAsset, entQty: sim.entQty, entPlBase, escPlBase,
      expectedDeliveryAda: sim.pAda + (entAsset.kind === "Ada" ? sim.entQty : 0n), remainderPlan: sim.remainderPlan,
      usesUnderlyingEscrow: kind === "DepositExactGross" && uPlBase !== null,
      usesShareEscrow: kind === "RedeemExactShares" && sPlBase !== null,
    });
  }

  if (candidates.length === 0) return { kind: "skipped", reason: "no_settleable_epoch_requests", candidateCount: openRequests.length };
  candidates.sort((a, b) => compareOutRef(a.item.requestUtxo.ref, b.item.requestUtxo.ref));

  const maxBatchLimit = Math.min(vault.maxBatchSize ?? terms.maxBatch, terms.maxBatch, MAX_BATCH_HARD_CAP);
  if (maxBatchLimit < 1) return { kind: "skipped", reason: "max_batch_size_zero", candidateCount: candidates.length };

  const selected: EpochSimulatedCandidate[] = [];
  const deferredRedeems: EpochSimulatedCandidate[] = [];
  const deferredDeposits: EpochSimulatedCandidate[] = [];
  const agg = { idleDelta: 0n, eDelta: 0n, feeTotal: 0n, sOut: 0n, sIn: 0n, aNetOut: 0n, settledDeposits: 0n, settledRedemptions: 0n, settlerFee: 0n };

  const tryAccept = (c: EpochSimulatedCandidate, deferRedeem: boolean, deferDeposit: boolean): boolean => {
    if (selected.length >= maxBatchLimit) return false;
    if (ep.settledDeposits + agg.settledDeposits + c.settledDeposits > ep.totalSealedDeposits) return false;
    if (ep.settledRedemptions + agg.settledRedemptions + c.settledRedemptions > ep.totalSealedRedemptions) return false;
    if (agg.aNetOut + c.aNetOut > ep.realizedExitLiquidity) return false;
    const nextIdleDelta = agg.idleDelta + c.idleDelta;
    const nextEDelta = agg.eDelta + c.eDelta;
    const nextFeeTotal = agg.feeTotal + c.fee;
    const nextSOut = agg.sOut + c.sOut;
    const nextSIn = agg.sIn + c.sIn;
    if (nextSIn > state.economicSupply) return false;
    const idlePost = state.idleAssets + nextIdleDelta;
    const ePost = ePre + nextEDelta;
    const sPost = state.economicSupply + nextSOut - nextSIn;
    if (idlePost < 0n) {
      if (deferRedeem && c.kind === "RedeemExactShares") deferredRedeems.push(c);
      return false;
    }
    if (!validUQty(idlePost) || !validUQty(sPost) || !validUQty(ePost) || !(ePost > 0n || (ePost === 0n && sPost === 0n))) return false;
    if (agg.settledDeposits + c.settledDeposits > 0n && terms.maxBacking !== null && ePost > terms.maxBacking) {
      if (deferDeposit && c.kind === "DepositExactGross") deferredDeposits.push(c);
      return false;
    }
    if ((state.fees === null && nextFeeTotal !== 0n) || (state.fees !== null && !validUQty(state.fees.owedFees + nextFeeTotal))) return false;
    selected.push(c);
    agg.idleDelta = nextIdleDelta; agg.eDelta = nextEDelta; agg.feeTotal = nextFeeTotal;
    agg.sOut = nextSOut; agg.sIn = nextSIn; agg.aNetOut += c.aNetOut;
    agg.settledDeposits += c.settledDeposits; agg.settledRedemptions += c.settledRedemptions; agg.settlerFee += c.settlerFee;
    return true;
  };

  for (const c of candidates) tryAccept(c, true, true);
  const stillDeferredRedeems = deferredRedeems.filter((c) => !tryAccept(c, false, false));
  if (deferredDeposits.some((c) => tryAccept(c, false, false))) {
    for (const c of stillDeferredRedeems) tryAccept(c, false, false);
  }
  if (selected.length === 0) return { kind: "skipped", reason: "all_candidates_failed_simulation", candidateCount: candidates.length };
  selected.sort((a, b) => compareOutRef(a.item.requestUtxo.ref, b.item.requestUtxo.ref));
  if (vault.minSettlerProfitLovelace !== undefined && agg.settlerFee < vault.minSettlerProfitLovelace) {
    return { kind: "skipped", reason: "below_min_settler_profit", candidateCount: selected.length };
  }

  let companionCustodyInputs =
    terms.underlyingCip113 !== null
      ? buildCompanionCustodyUtxos(readRes.context!.cip113CustodyUtxos, vault.vaultId, terms.underlyingCip113.programmableLogicBase)
      : undefined;
  if (terms.underlyingCip113 !== null && agg.idleDelta !== 0n) {
    if (!companionCustodyInputs || companionCustodyInputs.length === 0) return { kind: "skipped", reason: "missing_companion_custody", candidateCount: selected.length };
    if (agg.idleDelta < 0n) {
      const uKey = terms.underlying.kind === "NativeAsset" ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase() : null;
      const avail = companionCustodyInputs.reduce((s, u) => s + (uKey !== null ? (u.value.assets[uKey] ?? 0n) : u.value.lovelace), 0n);
      if (avail + agg.idleDelta < 0n) return { kind: "skipped", reason: "insufficient_companion_custody", candidateCount: selected.length };
    }
    companionCustodyInputs = await enrichManagedCompanionCustody(adapter, config, companionCustodyInputs);
  }

  const globalRefs = mergeGlobalRefs(vault.globalRefs, readRes.context!.referenceScripts);
  const settlerRewardMinLovelace = vault.settlerRewardMinLovelace ?? DEFAULT_SETTLER_REWARD_MIN_ADA;
  const plan = buildSettleBatchTx({
    config, configRef, stateUtxo, state, items: selected.map((c) => c.item),
    settlerRewardAddress: wallet.settlerRewardAddress, txLower, txUpper, slotConfig: wallet.slotConfig,
    ...(vault.settlerRewardMinLovelace !== undefined ? { settlerRewardMinLovelace: vault.settlerRewardMinLovelace } : {}),
    ...(effectiveAuth !== undefined ? { auth: effectiveAuth } : {}),
    ...(companionCustodyInputs !== undefined ? { companionCustodyInputs } : {}),
    ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
    ...(globalRefs !== undefined ? { globalRefs } : {}),
  });

  const evaluated = await adapter.buildAndEvaluate(plan);
  const deltaS = agg.sOut - agg.sIn;
  const expectedMint: Record<string, bigint> = {};
  if (deltaS !== 0n && shareAsset.kind === "NativeAsset") expectedMint[assetKey(shareAsset.policy, shareAsset.name).toLowerCase()] = deltaS;

  const expectedSpentInputs: Utxo[] = [
    stateUtxo,
    ...selected.map((c) => c.item.requestUtxo),
    ...selected.flatMap((c) => (c.item.pairedEscrowUtxo ? [c.item.pairedEscrowUtxo] : [])),
    ...(terms.underlyingCip113 !== null && agg.idleDelta !== 0n && companionCustodyInputs ? companionCustodyInputs : []),
    ...normalizeAuthList(effectiveAuth).flatMap((w) => (w.kind === "CapabilityNft" ? [w.nftUtxo] : [])),
  ];
  const withdrawZeroList: (Hash28 | null | undefined)[] = [
    config.modules.batchLogic,
    selected.some((c) => c.usesUnderlyingEscrow || c.usesShareEscrow) ? config.modules.requestGuard : null,
    terms.underlyingCip113 !== null && agg.idleDelta !== 0n ? vault.vaultId : null,
    terms.shareProfile.kind === "Cip113Programmable" && deltaS !== 0n ? terms.shareProfile.issuanceLogic : null,
    ...collectSpentPlbWithdrawScripts(vault, expectedSpentInputs),
  ];

  const vaultPlbHashes = collectVaultCip113Protocols(vault).map((p) => p.protocol.programmableLogicBase);
  const rewardPlbHash =
    wallet.settlerRewardAddress.paymentCredential.type === "Script" &&
    vaultPlbHashes.some((h) => hexEq(h, wallet.settlerRewardAddress.paymentCredential.hash))
      ? wallet.settlerRewardAddress.paymentCredential.hash
      : undefined;
  const effectivePlb =
    wallet.cip113PlBaseHashes !== undefined || rewardPlbHash !== undefined
      ? dedupHashes([...(wallet.cip113PlBaseHashes ?? []), rewardPlbHash])
      : undefined;

  const verifyCtx: WalletVerificationContext = {
    userCredentials: wallet.userCredentials,
    ...(wallet.allowedUserStakeCredentials !== undefined ? { allowedUserStakeCredentials: wallet.allowedUserStakeCredentials } : {}),
    ...(effectivePlb !== undefined ? { cip113PlBaseHashes: effectivePlb } : {}),
    allowedWithdrawZeroScripts: dedupHashes(withdrawZeroList),
    allowedRoleAuthWithdrawScripts: collectRoleAuthWithdrawScripts(effectiveAuth),
    expectedMint,
    allowedSigners: collectAllowedSigners({ ...wallet, auth: effectiveAuth }),
    allowedCertificates: [], allowedAuxiliaryLabels: [], allowReferenceScriptsOnOutputs: false,
    batchLogicScriptHash: config.modules.batchLogic, networkId: wallet.networkId,
    ...(wallet.maxFeeLovelace !== undefined ? { maxFeeLovelace: wallet.maxFeeLovelace } : {}),
    ...(wallet.maxCollateralLovelace !== undefined ? { maxCollateralLovelace: wallet.maxCollateralLovelace } : {}),
  };

  const approval = verifyWalletEffects(evaluated, verifyCtx);
  if (approval.validityRange.validFrom !== snapped.validFromSlot || approval.validityRange.validTo !== snapped.validToSlot) {
    throw new Error(`Epoch.SettleBatch validity range mismatch: expected [${snapped.validFromSlot}, ${snapped.validToSlot}], got [${String(approval.validityRange.validFrom)}, ${String(approval.validityRange.validTo)}]`);
  }
  verifyBatchOutputsInCbor(evaluated, config, stateUtxo.ref, ep.epochId, selected);

  const rewardIsKeeperOwned = isKeeperOwnedAddress(wallet.settlerRewardAddress, wallet, effectivePlb);
  if (rewardIsKeeperOwned) {
    assertKeeperWalletEconomics(approval, { minLovelaceDelta: agg.settlerFee - approval.feeLovelace, label: "Epoch.SettleBatch" });
  } else {
    if (agg.settlerFee > 0n) {
      const dec = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
      const inpMap = new Map<string, Utxo>();
      for (const u of [...evaluated.sortedInputs, ...evaluated.resolvedCollateralInputs]) inpMap.set(outRefKey(u.ref), u);
      const outAda = dec.body.outputs.reduce((s, o) => s + (addressesEqual(o.address, wallet.settlerRewardAddress) ? o.value.lovelace : 0n), 0n);
      const inAda = dec.body.inputs.reduce((s, ref) => {
        const u = inpMap.get(outRefKey(ref));
        if (!u) throw new Error(`Keeper economic gate (Epoch.SettleBatch): unresolved input ${outRefKey(ref)}`);
        return s + (addressesEqual(u.address, wallet.settlerRewardAddress) ? u.value.lovelace : 0n);
      }, 0n);
      const minExp = agg.settlerFee > settlerRewardMinLovelace ? agg.settlerFee : settlerRewardMinLovelace;
      if (outAda - inAda < minExp) throw new Error(`Keeper economic gate (Epoch.SettleBatch): external treasury payout (${outAda - inAda}) < ${minExp}`);
    }
    const rewardTopup = agg.settlerFee > 0n && settlerRewardMinLovelace > agg.settlerFee ? settlerRewardMinLovelace - agg.settlerFee : 0n;
    assertKeeperWalletEconomics(approval, { minLovelaceDelta: -approval.feeLovelace - rewardTopup, label: "Epoch.SettleBatch" });
  }

  if (vault.minSettlerProfitLovelace !== undefined) {
    const netProfit = rewardIsKeeperOwned ? (approval.userNetDeltas["lovelace"] ?? 0n) : agg.settlerFee - approval.feeLovelace;
    if (netProfit < vault.minSettlerProfitLovelace) return { kind: "skipped", reason: "below_min_settler_profit", candidateCount: selected.length };
  }

  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  const txHash = await adapter.submitTx(signed);
  return {
    kind: "submitted",
    txHash,
    spentStateRef: outRefKey(stateUtxo.ref),
    itemCount: selected.length,
    settlerFeeLovelace: agg.settlerFee,
  };
}
