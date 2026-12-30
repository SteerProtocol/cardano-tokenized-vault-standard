// CVS-WIRE-3 Tier-2 Pro-Rata Epoch Draining Batch Builder (`CVS-ASYNC.md §7.3–§7.4`).
// Delegates from `buildSettleBatchTx` whenever `state.epoch !== null`.
// Browser/Edge-safe: zero Node built-ins.

import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MAX_BATCH_HARD_CAP, MODE_ASYNC_ENTRY, MODE_ASYNC_EXIT,
  PAUSE_ASYNC_REQUEST, PAUSE_ENTRY, PAUSE_EXIT, calcPartialFillSplit, compareOutRef, evalPause,
  feeTotal, floorDiv, owedFeesOf, ratchetHwmOnReentry, validPosixMs, validUQty, validUQtyPos,
  type Asset, type ConfigDatum, type EpochState, type FeeState, type Hash28,
  type OutputReference, type RequestDatum, type StateDatum,
} from "@cvs/core";
import {
  encodeBatchLogicRedeemer, encodeClaimDatum, encodeClaimEscrowDatum, encodeGuardRedeemer,
  encodeOutputReference, encodeRequestDatum, encodeRequestEscrowDatum,
  encodeRequestWithdrawRedeemer, encodeStateDatum, type SettleEntry,
} from "@cvs/schemas";
import {
  addAssetToValue, mkValue, type PlannedMint, type PlannedOutput, type PlannedWithdrawal,
  type SpendRedeemerEntry, type TxPlan, type Utxo,
} from "../adapter.ts";
import {
  claimEscrowAddress, hexEq, requestEscrowAddress, shareAssetOf, validPlbAddress,
} from "../cip113.ts";
import {
  addWithdrawalDedup, applyRoleAuthWitness, assertStateConfigAndSequence, collectPlbBases,
  collectRefInputs, emptyPlanBase, mergeSignerLists, outRefKey, snapTxValidity, wireCip113PlbSpend,
  wireCompanionCustodyDelta, wireShareSupplyDelta, type SettleBatchParams,
} from "../builders.ts";

const MIN_CIP113_ESCROWED_CLAIM_ADA = 1_600_000n;
const MIN_CIP113_CLAIM_ESCROW_ADA = 1_800_000n;

function pushDeliveryOutputs(spec: {
  readonly outputs: PlannedOutput[];
  readonly config: ConfigDatum;
  readonly stateInputRef: OutputReference;
  readonly requestRef: OutputReference;
  readonly body: RequestDatum["economicBody"];
  readonly entAsset: Asset;
  readonly entQty: bigint;
  readonly entPlBase: Hash28 | null;
  readonly pAda: bigint;
}): number {
  const { outputs, config, body, entAsset, entQty, entPlBase, pAda } = spec;
  const outIdx = outputs.length;
  if (body.deliveryMode === "DirectDelivery") {
    outputs.push({
      address: body.receiver,
      value: addAssetToValue(mkValue(pAda), entAsset, entQty),
      datum: encodeOutputReference(spec.requestRef),
      referenceScriptHash: null,
    });
    return outIdx;
  }
  const claimAddr = {
    paymentCredential: { type: "Script" as const, hash: config.modules.claimScript! },
    stakeCredential: null,
  };
  if (entPlBase === null) {
    outputs.push({
      address: claimAddr,
      value: addAssetToValue(mkValue(pAda), entAsset, entQty),
      datum: encodeClaimDatum({
        magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, vaultId: config.vaultId,
        requestRef: spec.requestRef, stateRef: spec.stateInputRef, asset: entAsset,
        economicQuantity: entQty, receiver: body.receiver, carriedLovelace: pAda,
      }),
      referenceScriptHash: null,
    });
    return outIdx;
  }
  const minTotal = MIN_CIP113_ESCROWED_CLAIM_ADA + MIN_CIP113_CLAIM_ESCROW_ADA;
  if (pAda < minTotal) {
    throw new Error(
      `Epoch.SettleBatch CIP-113 escrowed FundedClaim pAda (${pAda}) < required min-UTxO floor ${minTotal}; increase topupLovelace by at least ${minTotal - pAda}`,
    );
  }
  const claimAda = MIN_CIP113_ESCROWED_CLAIM_ADA + (pAda - minTotal) / 2n;
  const escOutAda = pAda - claimAda;
  outputs.push(
    {
      address: claimAddr,
      value: mkValue(claimAda),
      datum: encodeClaimDatum({
        magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, vaultId: config.vaultId,
        requestRef: spec.requestRef, stateRef: spec.stateInputRef, asset: entAsset,
        economicQuantity: entQty, receiver: body.receiver, carriedLovelace: claimAda,
      }),
      referenceScriptHash: null,
    },
    {
      address: claimEscrowAddress(entPlBase, config.modules.claimScript!),
      value: addAssetToValue(mkValue(escOutAda), entAsset, entQty),
      datum: encodeClaimEscrowDatum({
        magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION,
        claimOutputIndex: outIdx, requestRef: spec.requestRef,
      }),
      referenceScriptHash: null,
    },
  );
  return outIdx;
}

function pushRemainderOutputs(spec: {
  readonly outputs: PlannedOutput[];
  readonly requestGuard: Hash28;
  readonly shareAsset: Asset;
  readonly escPlBase: Hash28 | null;
  readonly rec: RequestDatum["recovery"];
  readonly body: RequestDatum["economicBody"];
  readonly nextEpochId: bigint;
  readonly remainder: bigint;
  readonly remainderMinOut: bigint;
  readonly carryRem: bigint;
  readonly settlerFeeRem: bigint;
  readonly vERem: bigint;
}): number {
  const { outputs, requestGuard, shareAsset, escPlBase, rec, body } = spec;
  const remIdx = outputs.length;
  const remDatum: RequestDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    recovery: rec,
    economicBody: {
      configVersion: body.configVersion,
      kind: "RedeemExactShares",
      offered: spec.remainder,
      minimumOutput: spec.remainderMinOut,
      receiver: body.receiver,
      deliveryMode: body.deliveryMode,
      carryLovelace: spec.carryRem,
      settlerFee: spec.settlerFeeRem,
      allowPartialFill: true,
      epochId: spec.nextEpochId,
    },
  };
  const reqGuardAddr = {
    paymentCredential: { type: "Script" as const, hash: requestGuard },
    stakeCredential: null,
  };
  if (escPlBase === null) {
    outputs.push({
      address: reqGuardAddr,
      value: addAssetToValue(mkValue(spec.carryRem + spec.settlerFeeRem), shareAsset, spec.remainder),
      datum: encodeRequestDatum(remDatum),
      referenceScriptHash: null,
    });
  } else {
    outputs.push(
      {
        address: reqGuardAddr,
        value: mkValue(spec.carryRem + spec.settlerFeeRem),
        datum: encodeRequestDatum(remDatum),
        referenceScriptHash: null,
      },
      {
        address: requestEscrowAddress(escPlBase, requestGuard),
        value: addAssetToValue(mkValue(spec.vERem), shareAsset, spec.remainder),
        datum: encodeRequestEscrowDatum({
          magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, pairOutputIndex: remIdx, recovery: rec,
        }),
        referenceScriptHash: null,
      },
    );
  }
  return remIdx;
}

/**
 * Build a Tier-2 pro-rata epoch draining `batch_logic` transaction (`CVS-ASYNC.md §7.3–§7.4`).
 * Skips Valuation v1, NAV circuit breaker, and management/HWM fee accrual; prices all requests
 * against `(ep.lockedEpochX, ep.lockedEpochY)` and splits partial redemptions with exact
 * remainder `RequestDatum` (+ CIP-113 `RequestEscrowDatum`) outputs.
 */
export function buildEpochSettleBatchTx(p: SettleBatchParams): TxPlan {
  const { config, state } = p;
  if (config.modules.batchLogic === null || config.modules.claimScript === null || config.modules.epochLogic === null) {
    throw new Error("Epoch.SettleBatch requires batchLogic, claimScript, and epochLogic modules");
  }
  assertStateConfigAndSequence(config, state, "Epoch.SettleBatch");
  if (state.epoch === null) throw new Error("Epoch.SettleBatch requires state.epoch != null");
  const ep = state.epoch;
  if (ep.phase !== "EpochReady") throw new Error(`Epoch.SettleBatch requires EpochReady phase, got ${ep.phase}`);
  const terms = config.terms;
  if (terms.settlers.kind !== "AllowlistedSettlers") throw new Error("Epoch.SettleBatch requires AllowlistedSettlers");
  if (
    terms.epochDrainTimeoutMs <= 0n ||
    terms.epochDrainTimeoutMs > terms.maxRequestTtlMs
  ) {
    throw new Error("Epoch.SettleBatch requires 0 < epochDrainTimeoutMs <= maxRequestTtlMs");
  }
  if ((terms.accountingProfile.kind === "DirectCustody") !== (state.managed === null)) {
    throw new Error("Epoch.SettleBatch: accountingProfile/state.managed mismatch");
  }
  if (p.items.length < 1 || p.items.length > terms.maxBatch || terms.maxBatch > MAX_BATCH_HARD_CAP) {
    throw new Error(`Epoch.SettleBatch item count (${p.items.length}) must be 1..${Math.min(terms.maxBatch, MAX_BATCH_HARD_CAP)}`);
  }

  const snapped = snapTxValidity(p.txLower, p.txUpper, p.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;
  if (txLower >= txUpper || !validPosixMs(txLower) || !validPosixMs(txUpper)) {
    throw new Error(`Epoch.SettleBatch requires finite txLower < txUpper (${txLower} >= ${txUpper})`);
  }
  const { effectiveFlags: effPause, pauseNext } = evalPause(state.pause, txLower);
  if ((effPause & PAUSE_ASYNC_REQUEST) !== 0) throw new Error("Epoch.SettleBatch blocked by PAUSE_ASYNC_REQUEST");

  let depositsAllowedHealth: boolean;
  let effectiveExitBps: bigint;
  switch (state.health.kind) {
    case "Healthy":
      depositsAllowedHealth = true;
      effectiveExitBps = terms.fees.exitBps;
      break;
    case "Impaired":
      depositsAllowedHealth = false;
      effectiveExitBps = terms.fees.exitBps;
      break;
    case "Closing":
      if (state.health.insolvent) throw new Error("Use buildInsolventWipeoutRedeemTx when vault is Closing(insolvent=true)");
      depositsAllowedHealth = false;
      effectiveExitBps = 0n;
      break;
    case "Insolvent":
      throw new Error("Use buildInsolventWipeoutRedeemTx when vault is Insolvent");
  }

  const xLock = ep.lockedEpochX;
  const yLock = ep.lockedEpochY;
  if (!validUQtyPos(xLock) || !validUQtyPos(yLock)) throw new Error("Epoch.SettleBatch invalid lockedEpochX/lockedEpochY");
  if (!validUQtyPos(ep.fillDenominator) || !validUQty(ep.fillNumerator) || ep.fillNumerator > ep.fillDenominator) {
    throw new Error("Epoch.SettleBatch invalid fillNumerator/fillDenominator");
  }
  const deployed0 = state.managed ? state.managed.deployedValue : 0n;
  const liabilities0 = state.managed ? state.managed.liabilities : 0n;
  const ePre = state.idleAssets + deployed0 - liabilities0 - owedFeesOf(state.fees);
  if (!(ePre > 0n || (ePre === 0n && state.economicSupply === 0n))) {
    throw new Error(`Epoch.SettleBatch pre-batch solvency failure: ePre=${ePre}`);
  }

  const withdrawals: PlannedWithdrawal[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    p.configRef,
    p.globalRefs?.stateGuard,
    p.globalRefs?.requestGuard,
    p.globalRefs?.epochBatchLogic ?? p.globalRefs?.batchLogic,
  ];
  const sorted = [...p.items].sort((a, b) => compareOutRef(a.requestUtxo.ref, b.requestUtxo.ref));
  for (let i = 1; i < sorted.length; i++) {
    if (compareOutRef(sorted[i - 1]!.requestUtxo.ref, sorted[i]!.requestUtxo.ref) === 0) {
      throw new Error("Duplicate requestUtxo in Epoch.SettleBatch items");
    }
  }

  const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
  const uPlBase = terms.underlyingCip113?.programmableLogicBase ?? null;
  const sPlBase =
    terms.shareProfile.kind === "Cip113Programmable" ? terms.shareProfile.protocol.programmableLogicBase : null;

  const acc = {
    idleDelta: 0n, eDelta: 0n, feeTotal: 0n, sOut: 0n, sIn: 0n,
    aNetOut: 0n, settledDeposits: 0n, settledRedemptions: 0n, settlerFee: 0n,
    usedCip113ReqEscrow: false,
  };

  const outputs: PlannedOutput[] = [
    { address: p.stateUtxo.address, value: p.stateUtxo.value, datum: null, referenceScriptHash: null },
  ];
  const entries: SettleEntry[] = [];
  const inputs: Utxo[] = [p.stateUtxo];
  const seenRefs = new Set<string>([outRefKey(p.stateUtxo.ref)]);
  const spendRedeemers: SpendRedeemerEntry[] = [
    { inputRef: p.stateUtxo.ref, redeemer: encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: config.modules.batchLogic }) },
  ];

  for (const item of sorted) {
    const rec = item.request.recovery;
    const body = item.request.economicBody;
    if (!hexEq(rec.vaultId, config.vaultId)) throw new Error(`Epoch.SettleBatch request vaultId mismatch: ${rec.vaultId}`);
    if (txUpper > rec.deadlinePosixMs) throw new Error(`Epoch.SettleBatch request expired: ${txUpper} > ${rec.deadlinePosixMs}`);
    if (rec.deadlinePosixMs > txLower + terms.maxRequestTtlMs) {
      throw new Error(`Epoch.SettleBatch request deadline (${rec.deadlinePosixMs}) exceeds txLower + maxRequestTtlMs`);
    }
    if (body.configVersion !== 0n && body.configVersion !== state.configVersion) {
      throw new Error(`Epoch.SettleBatch configVersion (${body.configVersion}) !== state (${state.configVersion})`);
    }
    if (body.epochId === null) throw new Error("Epoch.SettleBatch requires request.economicBody.epochId != null");
    if (!validUQty(body.epochId)) {
      throw new Error("Epoch.SettleBatch request epochId out of UQty bounds");
    }
    if (body.epochId > ep.epochId) {
      throw new Error(`Epoch.SettleBatch request epochId (${body.epochId}) > current epochId (${ep.epochId})`);
    }
    if (!validUQtyPos(body.offered) || !validUQtyPos(body.minimumOutput)) {
      throw new Error("Epoch.SettleBatch offered and minimumOutput must be positive UQty");
    }
    if (!validUQty(body.carryLovelace) || !validUQty(body.settlerFee)) {
      throw new Error("Epoch.SettleBatch carryLovelace and settlerFee must be valid UQty");
    }

    const reqKey = outRefKey(item.requestUtxo.ref);
    if (seenRefs.has(reqKey)) throw new Error(`Duplicate input OutRef in Epoch.SettleBatch: ${reqKey}`);
    seenRefs.add(reqKey);
    inputs.push(item.requestUtxo);
    spendRedeemers.push({
      inputRef: item.requestUtxo.ref,
      redeemer: encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: config.modules.batchLogic }),
    });

    const escPlBase = body.kind === "DepositExactGross" ? uPlBase : sPlBase;
    let escAda = 0n;
    if (escPlBase !== null) {
      if (!item.pairedEscrowUtxo) throw new Error(`CIP-113 Epoch.SettleBatch request ${reqKey} requires pairedEscrowUtxo`);
      const escKey = outRefKey(item.pairedEscrowUtxo.ref);
      if (seenRefs.has(escKey)) throw new Error(`Duplicate pairedEscrowUtxo in Epoch.SettleBatch: ${escKey}`);
      seenRefs.add(escKey);
      inputs.push(item.pairedEscrowUtxo);
      escAda = item.pairedEscrowUtxo.value.lovelace;
      acc.usedCip113ReqEscrow = true;
    } else if (item.pairedEscrowUtxo) {
      throw new Error(`Non-CIP-113 Epoch.SettleBatch request ${reqKey} must not include pairedEscrowUtxo`);
    }

    const topup = item.topupLovelace ?? 0n;
    if (!validUQty(topup)) throw new Error("Epoch.SettleBatch topupLovelace out of UQty range");

    let entAsset: Asset;
    let entQty: bigint;
    let entPlBase: Hash28 | null;
    let pAda: bigint;
    let remPlan: { remainder: bigint; remainderMinOut: bigint; carryRem: bigint; settlerFeeRem: bigint; vERem: bigint } | null = null;

    if (body.kind === "DepositExactGross") {
      if (item.remainderCarryLovelace !== undefined || item.remainderEscrowLovelace !== undefined) {
        throw new Error("Epoch.SettleBatch deposits settle at 100% and cannot specify remainder fields");
      }
      const fIn = feeTotal(body.offered, terms.fees.entryBps);
      const aNet = body.offered - fIn;
      const sOut = floorDiv(aNet * yLock, xLock);
      if (aNet <= 0n || sOut < body.minimumOutput) {
        throw new Error(`Epoch.SettleBatch deposit slippage violation: aNet=${aNet}, sOut=${sOut}, min=${body.minimumOutput}`);
      }
      entAsset = shareAsset;
      entQty = sOut;
      entPlBase = sPlBase;
      pAda = body.carryLovelace + escAda + topup;
      acc.idleDelta += body.offered;
      acc.eDelta += aNet;
      acc.feeTotal += fIn;
      acc.sOut += sOut;
      acc.settledDeposits += body.offered;
      acc.settlerFee += body.settlerFee;
    } else {
      const split = calcPartialFillSplit({
        offered: body.offered, minimumOutput: body.minimumOutput, carryLovelace: body.carryLovelace,
        settlerFee: body.settlerFee, fillNumerator: ep.fillNumerator, fillDenominator: ep.fillDenominator,
        minPartialRemainder: terms.minPartialRemainder,
      });
      if (!split.isFullFill) {
        if (!body.allowPartialFill) throw new Error(`Epoch.SettleBatch partial fill rejected for ${reqKey}: allowPartialFill is false`);
        if (split.filled <= 0n) throw new Error(`Epoch.SettleBatch partial fill rejected for ${reqKey}: offered <= minPartialRemainder or zero fill`);
      }
      const gOut = floorDiv(split.filled * xLock, yLock);
      const fOut = feeTotal(gOut, effectiveExitBps);
      const aNet = gOut - fOut;
      if (gOut <= 0n || aNet < split.settledMinOut || split.settledMinOut < 1n) {
        throw new Error(`Epoch.SettleBatch redeem slippage violation: gOut=${gOut}, aNet=${aNet}, min=${split.settledMinOut}`);
      }
      entAsset = terms.underlying;
      entQty = aNet;
      entPlBase = uPlBase;
      acc.idleDelta -= aNet;
      acc.eDelta -= gOut;
      acc.feeTotal += fOut;
      acc.sIn += split.filled;
      acc.aNetOut += aNet;
      acc.settledRedemptions += body.offered;
      acc.settlerFee += split.settlerFeeEarned;

      if (split.isFullFill) {
        if (item.remainderCarryLovelace !== undefined || item.remainderEscrowLovelace !== undefined) {
          throw new Error("Epoch.SettleBatch full-fill redemptions cannot specify remainder fields");
        }
        pAda = body.carryLovelace + escAda + topup;
      } else {
        const carryRem = item.remainderCarryLovelace ?? split.minCarryRem;
        if (!validUQty(carryRem) || carryRem < split.minCarryRem) {
          throw new Error(`Epoch.SettleBatch remainderCarryLovelace (${carryRem}) < minCarryRem (${split.minCarryRem})`);
        }
        let vERem = 0n;
        if (escPlBase === null) {
          if (item.remainderEscrowLovelace !== undefined && item.remainderEscrowLovelace !== 0n) {
            throw new Error("Epoch.SettleBatch non-CIP-113 redemption cannot specify remainderEscrowLovelace");
          }
        } else {
          vERem = item.remainderEscrowLovelace ?? escAda;
          if (!validUQtyPos(vERem)) throw new Error(`Epoch.SettleBatch invalid remainderEscrowLovelace (${vERem})`);
        }
        pAda = body.carryLovelace + escAda + topup - carryRem - vERem;
        if (pAda < 0n) {
          throw new Error(`Epoch.SettleBatch partial fill carry/escrow pool underflow (${pAda}); increase topupLovelace by at least ${-pAda}`);
        }
        remPlan = {
          remainder: split.remainder, remainderMinOut: split.remainderMinOut,
          carryRem, settlerFeeRem: split.settlerFeeRem, vERem,
        };
      }
    }

    if (entPlBase !== null && !validPlbAddress(body.receiver, entPlBase, config.vaultId)) {
      throw new Error("CIP-113 Epoch.SettleBatch receiver must be a valid non-aliasing PLB address");
    }
    const outIdx = pushDeliveryOutputs({
      outputs, config, stateInputRef: p.stateUtxo.ref, requestRef: item.requestUtxo.ref,
      body, entAsset, entQty, entPlBase, pAda,
    });
    let remIdx: number | null = null;
    if (remPlan !== null) {
      if (!validUQty(ep.epochId + 1n)) throw new Error("Epoch.SettleBatch remainder epochId + 1 overflowed UQty");
      remIdx = pushRemainderOutputs({
        outputs, requestGuard: config.modules.requestGuard, shareAsset, escPlBase, rec, body,
        nextEpochId: ep.epochId + 1n, ...remPlan,
      });
    }
    entries.push({ requestRef: item.requestUtxo.ref, outputIndex: outIdx, remainderOutput: remIdx, topupLovelace: topup });
  }

  const hasDeposits = acc.settledDeposits > 0n;
  if (hasDeposits) {
    if (!depositsAllowedHealth) throw new Error(`Epoch.SettleBatch deposits blocked when vault health is ${state.health.kind}`);
    if ((terms.executionModes & MODE_ASYNC_ENTRY) === 0) throw new Error("Epoch.SettleBatch: async entry disabled");
    if ((effPause & PAUSE_ENTRY) !== 0) throw new Error("Epoch.SettleBatch: vault entry is paused");
  }
  if (acc.sIn > 0n) {
    if ((terms.executionModes & MODE_ASYNC_EXIT) === 0) throw new Error("Epoch.SettleBatch: async exit disabled");
    if ((effPause & PAUSE_EXIT) !== 0) throw new Error("Epoch.SettleBatch: vault exit is paused");
  }

  let settlerRewardOutput: number | null = null;
  if (acc.settlerFee > 0n) {
    if (!p.settlerRewardAddress) throw new Error("Epoch.SettleBatch: settlerRewardAddress required when settlerFeeTotal > 0");
    const rStake = p.settlerRewardAddress.stakeCredential;
    if (rStake !== null && rStake.credential.type === "Script") {
      const sh = rStake.credential.hash;
      if (hexEq(sh, config.vaultId) || hexEq(sh, config.modules.claimScript) || hexEq(sh, config.modules.requestGuard)) {
        throw new Error("Epoch.SettleBatch: settlerRewardAddress stake credential aliases vault/claim/request script");
      }
    }
    const minRewardAda = p.settlerRewardMinLovelace ?? 1_000_000n;
    settlerRewardOutput = outputs.length;
    outputs.push({
      address: p.settlerRewardAddress,
      value: mkValue(acc.settlerFee > minRewardAda ? acc.settlerFee : minRewardAda),
      datum: null,
      referenceScriptHash: null,
    });
  }

  const settledDepositsNext = ep.settledDeposits + acc.settledDeposits;
  const settledRedemptionsNext = ep.settledRedemptions + acc.settledRedemptions;
  if (settledDepositsNext > ep.totalSealedDeposits) {
    throw new Error(`Epoch.SettleBatch settledDeposits (${settledDepositsNext}) > totalSealedDeposits (${ep.totalSealedDeposits})`);
  }
  if (settledRedemptionsNext > ep.totalSealedRedemptions) {
    throw new Error(`Epoch.SettleBatch settledRedemptions (${settledRedemptionsNext}) > totalSealedRedemptions (${ep.totalSealedRedemptions})`);
  }
  if (acc.aNetOut > ep.realizedExitLiquidity) {
    throw new Error(`Epoch.SettleBatch net payout (${acc.aNetOut}) > realizedExitLiquidity (${ep.realizedExitLiquidity})`);
  }
  if (acc.sIn > state.economicSupply) {
    throw new Error(`Epoch.SettleBatch redeemed shares (${acc.sIn}) > economicSupply (${state.economicSupply})`);
  }

  const idlePost = state.idleAssets + acc.idleDelta;
  const ePost = ePre + acc.eDelta;
  const deltaS = acc.sOut - acc.sIn;
  const sPost = state.economicSupply + deltaS;
  if (idlePost < 0n || !validUQty(idlePost)) throw new Error(`Epoch.SettleBatch post-op idleAssets out of bounds: ${idlePost}`);
  if (!(ePost > 0n || (ePost === 0n && sPost === 0n))) throw new Error(`Epoch.SettleBatch post-op solvency violation: ePost=${ePost}, sPost=${sPost}`);
  if (!validUQty(ePost) || !validUQty(sPost)) throw new Error("Epoch.SettleBatch post-op equity/supply overflowed UQty");
  if (hasDeposits && terms.maxBacking !== null && ePost > terms.maxBacking) {
    throw new Error(`Epoch.SettleBatch deposits exceed maxBacking (${ePost} > ${terms.maxBacking})`);
  }

  let feesPost: FeeState | null = null;
  if (state.fees === null) {
    if (acc.feeTotal !== 0n) throw new Error("Epoch.SettleBatch cannot accrue entry/exit fees when state.fees == null");
  } else {
    const owedNext = state.fees.owedFees + acc.feeTotal;
    if (!validUQty(owedNext)) throw new Error("Epoch.SettleBatch owedFees overflowed UQty");
    const updated: FeeState = { ...state.fees, owedFees: owedNext, feeMgmtRem: sPost === 0n ? 0n : state.fees.feeMgmtRem };
    feesPost =
      state.economicSupply === 0n && sPost > 0n && ep.lockedEpochY === terms.virtualShares
        ? ratchetHwmOnReentry(updated, ePost, sPost, terms.virtualAssets, terms.virtualShares)
        : updated;
  }

  const nextEpoch: EpochState = {
    ...ep,
    realizedExitLiquidity: ep.realizedExitLiquidity - acc.aNetOut,
    settledDeposits: settledDepositsNext,
    settledRedemptions: settledRedemptionsNext,
  };
  const nextState: StateDatum = {
    ...state, sequence: state.sequence + 1n, idleAssets: idlePost, economicSupply: sPost,
    pause: pauseNext, fees: feesPost, epoch: nextEpoch,
  };
  outputs[0] = {
    address: p.stateUtxo.address,
    value: terms.underlyingCip113 === null ? addAssetToValue(p.stateUtxo.value, terms.underlying, acc.idleDelta) : p.stateUtxo.value,
    datum: encodeStateDatum(nextState),
    referenceScriptHash: null,
  };

  addWithdrawalDedup(withdrawals, {
    credential: { type: "Script", hash: config.modules.batchLogic },
    lovelace: 0n,
    redeemer: encodeBatchLogicRedeemer({
      magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, vaultId: config.vaultId,
      stateInputRef: p.stateUtxo.ref, stateOutput: 0, entries, settlerRewardOutput,
    }),
  });
  if (acc.usedCip113ReqEscrow) {
    addWithdrawalDedup(withdrawals, {
      credential: { type: "Script", hash: config.modules.requestGuard },
      lovelace: 0n,
      redeemer: encodeRequestWithdrawRedeemer({ kind: "SettlementConservation", batchLogic: config.modules.batchLogic }),
    });
  }
  wireCompanionCustodyDelta({
    underlyingCip113: terms.underlyingCip113, underlying: terms.underlying, vaultId: config.vaultId,
    stateInputRef: p.stateUtxo.ref, underlyingDelta: acc.idleDelta, companionCustodyInputs: p.companionCustodyInputs,
    inputs, outputs, withdrawals, refInputs, vaultMintRef: p.globalRefs?.vaultMint, contextLabel: "CIP-113 Epoch.SettleBatch",
  });
  const mints: PlannedMint[] = [];
  wireShareSupplyDelta({
    vaultId: config.vaultId, shareProfile: terms.shareProfile, stateInputRef: p.stateUtxo.ref,
    delta: deltaS, mints, withdrawals, refInputs, vaultMintRef: p.globalRefs?.vaultMint, cip113: p.cip113,
  });
  const requiredSigners: Hash28[] = [];
  applyRoleAuthWitness(
    {
      inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs,
      plbScriptHashes: collectPlbBases({ underlyingCip113: terms.underlyingCip113, shareProfile: terms.shareProfile, cip113: p.cip113 }),
    },
    p.auth,
    mergeSignerLists(p.signers, p.settlerSigners),
  );
  wireCip113PlbSpend({
    inputs, spendRedeemers, withdrawals, refInputs, globalRefs: p.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile, mintedOrBurnedShares: deltaS !== 0n, cip113: p.cip113,
  });

  return {
    ...emptyPlanBase("Epoch.SettleBatch"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(p.providedScripts && p.providedScripts.length > 0
      ? { providedScripts: [...p.providedScripts] }
      : {}),
  };
}
