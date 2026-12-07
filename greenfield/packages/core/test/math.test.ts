import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_ENTRY_EXIT_BPS,
  MAX_MGMT_BPS,
  MAX_PERF_BPS,
  UQTY_MAX,
  accrueFees,
  calcClaimFeeShares,
  calcPartialFill,
  calcWipeoutRedeem,
  convertToAssetsDown,
  convertToAssetsUp,
  convertToSharesDown,
  convertToSharesUp,
  feeRaw,
  feeTotal,
  maxDeposit,
  maxMint,
  maxRedeem,
  maxWipeoutRedeem,
  maxWithdraw,
  navWithinCircuitBreaker,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  ratchetHwmOnReentry,
  type FeeSchedule,
  type FeeState,
  type ManagedState,
  type StateDatum,
  type VaultTerms,
} from "@cvs/core";

const vectorsPath = new URL("../../../specs/vectors/math-vectors.json", import.meta.url);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));

const H_DUMMY_28 = "01".repeat(28);
const H_DUMMY_32 = "02".repeat(32);

function mkSchedule(
  entryBps: bigint,
  exitBps: bigint,
  managementBps: bigint,
  performanceBps: bigint,
): FeeSchedule {
  return {
    entryBps,
    exitBps,
    managementBps,
    performanceBps,
    feeRecipient: {
      paymentCredential: { type: "VerificationKey", hash: H_DUMMY_28 },
      stakeCredential: null,
    },
  };
}

function mkTerms(overrides: Partial<VaultTerms> = {}): VaultTerms {
  return {
    networkDomain: H_DUMMY_32,
    underlying: { kind: "Ada" },
    underlyingCip113: null,
    shareProfile: { kind: "Cip68Default", label: "7376414441" },
    accountingProfile: { kind: "DirectCustody" },
    stakeRef: null,
    virtualShares: 1000n,
    virtualAssets: 1n,
    maxBacking: null,
    fees: mkSchedule(50n, 25n, 0n, 0n),
    settlers: { kind: "OpenAnySettler" },
    executionModes: 15,
    maxBatch: 32,
    maxRequestTtlMs: 86_400_000n,
    maxTxValidityMs: 600_000n,
    epochDrainTimeoutMs: 0n,
    minPartialRemainder: 0n,
    descriptorHash: null,
    ...overrides,
  };
}

function mkState(overrides: Partial<StateDatum> = {}): StateDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_DUMMY_28,
    configVersion: 1n,
    sequence: 5n,
    idleAssets: 50_000_000n,
    economicSupply: 48_000_000n,
    storageLovelace: 2_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: 0n,
      hwmNum: 1n,
      hwmDen: 1000n,
    },
    managed: null,
    epoch: null,
    ...overrides,
  };
}

describe("@cvs/core math parity with specs/vectors/math-vectors.json", () => {
  it("matches every coreConversionsAndFees vector bit-for-bit", () => {
    for (const v of vectors.coreConversionsAndFees) {
      const inp = v.input;
      const E = BigInt(inp.E);
      const S = BigInt(inp.S);
      const Va = BigInt(inp.Va);
      const Vs = BigInt(inp.Vs);
      if (v.name === "bootstrap_deposit_virtual_shares_1000" || v.name === "deposit_with_50bps_entry_fee") {
        const q = quoteDeposit(E, S, Va, Vs, BigInt(inp.entryBps), BigInt(inp.gross));
        assert.equal(q.gross, BigInt(v.expected.gross));
        assert.equal(q.fee, BigInt(v.expected.fee));
        assert.equal(q.net, BigInt(v.expected.net));
        assert.equal(q.shares, BigInt(v.expected.shares));
      } else if (v.name === "mint_with_50bps_entry_fee") {
        const q = quoteMint(E, S, Va, Vs, BigInt(inp.entryBps), BigInt(inp.shares));
        assert.equal(q.gross, BigInt(v.expected.gross));
        assert.equal(q.fee, BigInt(v.expected.fee));
        assert.equal(q.net, BigInt(v.expected.net));
        assert.equal(q.shares, BigInt(v.expected.shares));
      } else if (v.name === "withdraw_with_25bps_exit_fee") {
        const q = quoteWithdraw(E, S, Va, Vs, BigInt(inp.exitBps), BigInt(inp.net));
        assert.equal(q.gross, BigInt(v.expected.gross));
        assert.equal(q.fee, BigInt(v.expected.fee));
        assert.equal(q.net, BigInt(v.expected.net));
        assert.equal(q.shares, BigInt(v.expected.shares));
      } else if (v.name === "redeem_with_25bps_exit_fee") {
        const q = quoteRedeem(E, S, Va, Vs, BigInt(inp.exitBps), BigInt(inp.shares));
        assert.equal(q.gross, BigInt(v.expected.gross));
        assert.equal(q.fee, BigInt(v.expected.fee));
        assert.equal(q.net, BigInt(v.expected.net));
        assert.equal(q.shares, BigInt(v.expected.shares));
      } else if (v.name === "18_decimal_128bit_deposit_and_redeem_no_profit") {
        const d = quoteDeposit(E, S, Va, Vs, BigInt(inp.entryBps), BigInt(inp.gross));
        const r = quoteRedeem(E + d.net, S + d.shares, Va, Vs, BigInt(inp.exitBps), d.shares);
        assert.equal(d.shares, BigInt(v.expected.deposit.shares));
        assert.equal(r.net, BigInt(v.expected.immediateRedeem.net));
        assert.ok(r.net <= d.gross);
      } else if (v.name === "dust_deposit_zero_shares_rejected_on_execution") {
        const d = quoteDeposit(E, S, Va, Vs, BigInt(inp.entryBps), BigInt(inp.gross));
        assert.equal(d.shares, 0n);
      } else {
        assert.fail(`Unhandled coreConversionsAndFees vector: ${v.name}`);
      }
    }
  });

  it("matches every unifiedFeeAccrualAndClaim vector (including Option B ClaimFeeShares & HWM ratchet)", () => {
    for (const v of vectors.unifiedFeeAccrualAndClaim) {
      const inp = v.input;
      if (
        v.name === "quarter_year_accrual_and_bulk_claim_fee_shares" ||
        v.name === "high_share_count_bulk_claim_ceil_settled_anti_loop"
      ) {
        const sched = mkSchedule(0n, 0n, BigInt(inp.mgmtBps), BigInt(inp.perfBps));
        const fs0: FeeState = {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: 0n,
          hwmNum: BigInt(inp.hwmNum),
          hwmDen: BigInt(inp.hwmDen),
        };
        const acc = accrueFees(
          BigInt(inp.E0),
          BigInt(inp.S0),
          BigInt(inp.Va),
          BigInt(inp.Vs),
          { kind: "Healthy" },
          sched,
          fs0,
          BigInt(inp.elapsedMs),
        );
        assert.equal(acc.fMgmt, BigInt(v.expectedAccrual.fMgmt));
        assert.equal(acc.fPerf, BigInt(v.expectedAccrual.fPerf));
        assert.equal(acc.fTotal, BigInt(v.expectedAccrual.fTotal));
        assert.equal(acc.feesPre!.owedFees, BigInt(v.expectedAccrual.owedFeesNext));
        assert.equal(acc.feesPre!.feeMgmtRem, BigInt(v.expectedAccrual.feeMgmtRemNext));
        assert.equal(acc.ePre, BigInt(v.expectedAccrual.EPre));
        assert.equal(acc.feesPre!.hwmNum, BigInt(v.expectedAccrual.hwmNumNext));
        assert.equal(acc.feesPre!.hwmDen, BigInt(v.expectedAccrual.hwmDenNext));
        const claim = calcClaimFeeShares(
          BigInt(inp.E0),
          BigInt(inp.S0),
          BigInt(inp.Va),
          BigInt(inp.Vs),
          acc.feesPre!.owedFees,
          acc.feesPre!.owedFees,
          acc.feesPre,
        );
        assert.equal(claim.feeShares, BigInt(v.expectedBulkShareClaim.feeShares));
        assert.equal(claim.fSettled, BigInt(v.expectedBulkShareClaim.fSettled));
        assert.equal(claim.owedFeesNext, BigInt(v.expectedBulkShareClaim.owedFeesNext));
        assert.equal(claim.supplyNext, BigInt(v.expectedBulkShareClaim.SNext));
        assert.equal(claim.eHoldNext, BigInt(v.expectedBulkShareClaim.EHoldNext));
        assert.equal(claim.feesPost!.hwmNum, BigInt(v.expectedBulkShareClaim.hwmNumNext));
        assert.equal(claim.feesPost!.hwmDen, BigInt(v.expectedBulkShareClaim.hwmDenNext));
        // dt = 0 follow-up accrual MUST yield zero phantom performance fee!
        const follow = accrueFees(
          BigInt(inp.E0),
          claim.supplyNext,
          BigInt(inp.Va),
          BigInt(inp.Vs),
          { kind: "Healthy" },
          sched,
          claim.feesPost!,
          BigInt(inp.elapsedMs),
        );
        assert.equal(follow.fPerf, 0n);
      } else if (v.name === "genesis_mint1_virtual_hwm_anti_poisoning") {
        const sched = mkSchedule(0n, 0n, 0n, BigInt(inp.perfBps));
        const fs0: FeeState = {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: 0n,
          hwmNum: BigInt(inp.hwmNum),
          hwmDen: BigInt(inp.hwmDen),
        };
        const acc = accrueFees(
          BigInt(inp.E0),
          BigInt(inp.S0),
          BigInt(inp.Va),
          BigInt(inp.Vs),
          { kind: "Healthy" },
          sched,
          fs0,
          1000n,
        );
        assert.equal(acc.fMgmt, BigInt(v.expected.fMgmt));
        assert.equal(acc.fPerf, BigInt(v.expected.fPerf));
        assert.equal(acc.fTotal, BigInt(v.expected.fTotal));
        assert.equal(acc.feesPre!.owedFees, BigInt(v.expected.owedFeesNext));
        assert.equal(acc.feesPre!.feeMgmtRem, BigInt(v.expected.feeMgmtRemNext));
        assert.equal(acc.ePre, BigInt(v.expected.EPre));
        assert.equal(acc.feesPre!.hwmNum, BigInt(v.expected.hwmNumNext));
        assert.equal(acc.feesPre!.hwmDen, BigInt(v.expected.hwmDenNext));
      } else if (v.name === "zero_griefing_fee_mgmt_rem_600_one_sec_txs_vs_single_10min_tx") {
        const E0 = BigInt(inp.E0);
        const sched = mkSchedule(0n, 0n, BigInt(inp.mgmtBps), 0n);
        const stepMs = BigInt(inp.stepMs);
        const steps = Number(inp.steps);
        let fs: FeeState = {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: 0n,
          hwmNum: 1n,
          hwmDen: 1n,
        };
        let totalMgmt = 0n;
        for (let i = 1; i <= steps; i++) {
          const acc = accrueFees(
            E0 + fs.owedFees,
            E0,
            1n,
            1000n,
            { kind: "Healthy" },
            sched,
            fs,
            stepMs * BigInt(i),
          );
          totalMgmt += acc.fMgmt;
          fs = acc.feesPre!;
        }
        const single = accrueFees(
          E0,
          E0,
          1n,
          1000n,
          { kind: "Healthy" },
          sched,
          { owedFees: 0n, feeMgmtRem: 0n, lastFeeTimestamp: 0n, hwmNum: 1n, hwmDen: 1n },
          stepMs * BigInt(steps),
        );
        assert.equal(totalMgmt, BigInt(v.expected.totalMgmtFee));
        assert.equal(fs.feeMgmtRem, BigInt(v.expected.finalRem));
        assert.equal(totalMgmt, single.fMgmt);
        assert.equal(fs.feeMgmtRem, single.feesPre!.feeMgmtRem);
        assert.equal(v.expected.matchesSingleTx, true);
      } else if (v.name === "ten_year_idle_hyperbolic_cap_and_bulk_claim") {
        const sched = mkSchedule(0n, 0n, BigInt(inp.mgmtBps), 0n);
        const fs0: FeeState = {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: 0n,
          hwmNum: 1n,
          hwmDen: 1n,
        };
        const acc = accrueFees(
          BigInt(inp.E0),
          BigInt(inp.S0),
          BigInt(inp.Va),
          BigInt(inp.Vs),
          { kind: "Healthy" },
          sched,
          fs0,
          BigInt(inp.elapsedMs),
        );
        assert.equal(acc.fMgmt, BigInt(v.expectedAccrual.fMgmt));
        assert.equal(acc.fPerf, BigInt(v.expectedAccrual.fPerf));
        assert.equal(acc.fTotal, BigInt(v.expectedAccrual.fTotal));
        assert.equal(acc.feesPre!.owedFees, BigInt(v.expectedAccrual.owedFeesNext));
        assert.equal(acc.feesPre!.feeMgmtRem, BigInt(v.expectedAccrual.feeMgmtRemNext));
        assert.equal(acc.ePre, BigInt(v.expectedAccrual.EPre));
        assert.equal(acc.feesPre!.hwmNum, BigInt(v.expectedAccrual.hwmNumNext));
        assert.equal(acc.feesPre!.hwmDen, BigInt(v.expectedAccrual.hwmDenNext));
        const claim = calcClaimFeeShares(
          BigInt(inp.E0),
          BigInt(inp.S0),
          BigInt(inp.Va),
          BigInt(inp.Vs),
          acc.feesPre!.owedFees,
          acc.feesPre!.owedFees,
          acc.feesPre,
        );
        assert.equal(claim.feeShares, BigInt(v.expectedBulkShareClaim.feeShares));
        assert.equal(claim.fSettled, BigInt(v.expectedBulkShareClaim.fSettled));
        assert.equal(claim.owedFeesNext, BigInt(v.expectedBulkShareClaim.owedFeesNext));
        assert.equal(claim.supplyNext, BigInt(v.expectedBulkShareClaim.SNext));
        assert.equal(claim.eHoldNext, BigInt(v.expectedBulkShareClaim.EHoldNext));
      } else if (v.name === "perf_fee_excess_capped_to_real_holder_equity_E1") {
        const sched = mkSchedule(0n, 0n, 0n, BigInt(inp.perfBps));
        const fs0: FeeState = {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: 0n,
          hwmNum: BigInt(inp.hwmNum),
          hwmDen: BigInt(inp.hwmDen),
        };
        const acc = accrueFees(
          BigInt(inp.E0),
          BigInt(inp.S0),
          BigInt(inp.Va),
          BigInt(inp.Vs),
          { kind: "Healthy" },
          sched,
          fs0,
          1000n,
        );
        assert.equal(acc.fMgmt, BigInt(v.expected.fMgmt));
        assert.equal(acc.fPerf, BigInt(v.expected.fPerf));
        assert.equal(acc.fTotal, BigInt(v.expected.fTotal));
        assert.equal(acc.feesPre!.owedFees, BigInt(v.expected.owedFeesNext));
        assert.equal(acc.feesPre!.feeMgmtRem, BigInt(v.expected.feeMgmtRemNext));
        assert.equal(acc.ePre, BigInt(v.expected.EPre));
        assert.equal(acc.feesPre!.hwmNum, BigInt(v.expected.hwmNumNext));
        assert.equal(acc.feesPre!.hwmDen, BigInt(v.expected.hwmDenNext));
      } else {
        assert.fail(`Unhandled unifiedFeeAccrualAndClaim vector: ${v.name}`);
      }
    }
  });

  it("matches managedPullOracleNav, insolvencyWipeout, and asyncSingleSnapshotBatch vectors", () => {
    // managedPullOracleNav
    assert.equal(vectors.managedPullOracleNav.length, 2);
    const m0 = vectors.managedPullOracleNav[0];
    assert.equal(
      BigInt(m0.claimGrossExternalAssets) - BigInt(m0.claimTotalLiabilities),
      BigInt(m0.claimNetEquity),
    );
    assert.equal(
      BigInt(m0.idleAssets) + BigInt(m0.claimNetEquity),
      BigInt(m0.effectiveNetEquity),
    );
    const mDep = quoteDeposit(
      BigInt(m0.effectiveNetEquity),
      BigInt(m0.economicSupply),
      BigInt(m0.Va),
      BigInt(m0.Vs),
      BigInt(m0.entryBps),
      BigInt(m0.depositQuote.gross),
    );
    assert.equal(mDep.gross, BigInt(m0.depositQuote.gross));
    assert.equal(mDep.fee, BigInt(m0.depositQuote.fee));
    assert.equal(mDep.net, BigInt(m0.depositQuote.net));
    assert.equal(mDep.shares, BigInt(m0.depositQuote.shares));

    const managedTerms = mkTerms({
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: H_DUMMY_28,
        maxValuationAgeMs: 60_000n,
        maxNavDeviationBps: 0n,
        allowedAdapters: [],
      },
      virtualAssets: BigInt(m0.Va),
      virtualShares: BigInt(m0.Vs),
      fees: mkSchedule(BigInt(m0.entryBps), 0n, 0n, 0n),
    });
    const managedState: ManagedState = {
      strategyNonce: BigInt(m0.strategyNonce),
      deployedValue: BigInt(m0.claimNetEquity),
      liabilities: BigInt(m0.claimTotalLiabilities),
      navAnchorNum: 1n,
      navAnchorDen: 1n,
      positionSlots: [],
    };
    const mSt = mkState({
      idleAssets: BigInt(m0.idleAssets),
      economicSupply: BigInt(m0.economicSupply),
      managed: managedState,
    });
    assert.equal(
      maxWithdraw(managedTerms, mSt, BigInt(m0.effectiveNetEquity), 10_000n, BigInt(m0.economicSupply)),
      BigInt(m0.maxLiquidWithdrawNetWithZeroExitFee),
    );

    const m1 = vectors.managedPullOracleNav[1];
    assert.equal(
      BigInt(m1.claimGrossExternalAssets) - BigInt(m1.claimTotalLiabilities),
      BigInt(m1.claimNetEquity),
    );
    assert.equal(
      BigInt(m1.idleAssets) + BigInt(m1.claimNetEquity),
      BigInt(m1.effectiveNetEquity),
    );
    assert.ok(BigInt(m1.effectiveNetEquity) < 0n);
    assert.equal(m1.expectedHealth, "Insolvent");
    const mStIns = mkState({
      idleAssets: BigInt(m1.idleAssets),
      economicSupply: BigInt(m1.economicSupply),
      managed: managedState,
      health: { kind: "Healthy" },
    });
    // Even before health is flipped, negative effectiveNetEquity triggers solvency guard -> 0
    assert.equal(maxDeposit(managedTerms, mStIns, BigInt(m1.effectiveNetEquity), 10_000n), 0n);
    assert.equal(
      maxRedeem(managedTerms, mStIns, BigInt(m1.effectiveNetEquity), 10_000n, BigInt(m1.economicSupply)),
      0n,
    );

    // insolvencyWipeout
    for (const w of vectors.insolvencyWipeout) {
      const res = calcWipeoutRedeem(
        BigInt(w.idleAssets),
        BigInt(w.economicSupply),
        0n,
        { kind: "Insolvent" },
        BigInt(w.sharesIn),
      );
      assert.equal(res.assetsOut, BigInt(w.assetsOut));
      assert.equal(res.isInsolventMode, true);
      assert.equal(res.assetsOut > 0n, Boolean(w.receiverOutputRequired));
    }

    // asyncSingleSnapshotBatch
    const ab = vectors.asyncSingleSnapshotBatch;
    assert.equal(ab.name, "mixed_batch_zero_net_mint_safety");
    const abDep = quoteDeposit(
      BigInt(ab.input.E),
      BigInt(ab.input.S),
      BigInt(ab.input.Va),
      BigInt(ab.input.Vs),
      0n,
      BigInt(ab.input.depositGross),
    );
    const abRed = quoteRedeem(
      BigInt(ab.input.E),
      BigInt(ab.input.S),
      BigInt(ab.input.Va),
      BigInt(ab.input.Vs),
      0n,
      BigInt(ab.input.redeemShares),
    );
    assert.equal(abDep.gross, BigInt(ab.expected.deposit.gross));
    assert.equal(abDep.fee, BigInt(ab.expected.deposit.fee));
    assert.equal(abDep.net, BigInt(ab.expected.deposit.net));
    assert.equal(abDep.shares, BigInt(ab.expected.deposit.shares));
    assert.equal(abRed.shares, BigInt(ab.expected.redeem.shares));
    assert.equal(abRed.gross, BigInt(ab.expected.redeem.gross));
    assert.equal(abRed.fee, BigInt(ab.expected.redeem.fee));
    assert.equal(abRed.net, BigInt(ab.expected.redeem.net));
    assert.equal(abDep.shares - abRed.shares, BigInt(ab.expected.netShareDelta));
  });

  it("matches pro-rata partial fill & wipeout vectors", () => {
    const pf = vectors.proRataEpochRealization.partialFillAndComplementarySlippage;
    const res = calcPartialFill(
      BigInt(pf.input.offered),
      BigInt(pf.input.minimumOutput),
      BigInt(pf.input.fillNum),
      BigInt(pf.input.fillDen),
      0n,
    );
    assert.equal(res.filledOffered, BigInt(pf.expected.filledShares));
    assert.equal(res.remainderOffered, BigInt(pf.expected.remainderShares));
    assert.equal(res.settledMinimumOutput, BigInt(pf.expected.settledMinimumOutput));
    assert.equal(res.remainderMinimumOutput, BigInt(pf.expected.remainderMinimumOutput));

    const syb = vectors.proRataEpochRealization.sybilResistantFloorDownCap;
    const resSyb = calcPartialFill(
      BigInt(syb.offered),
      100_000n,
      BigInt(syb.fillNum),
      BigInt(syb.fillDen),
      BigInt(syb.minPartialRemainder),
    );
    assert.equal(resSyb.filledOffered, BigInt(syb.cappedFilled));
    assert.equal(resSyb.remainderOffered, BigInt(syb.cappedRemainder));

    // Solvent Closing(_, False) preserves owedFees in wipeout calculation!
    const wSolvent = calcWipeoutRedeem(
      1_000n,
      100n,
      1_000n,
      { kind: "Closing", closeAfter: 50_000n, insolvent: false },
      100n,
    );
    assert.equal(wSolvent.assetsOut, 0n);
    assert.equal(wSolvent.isInsolventMode, false);

    // Insolvent distributes full idleAssets pro-rata!
    const wInsolvent = calcWipeoutRedeem(40_000_000n, 500_000_000n, 5_000_000n, { kind: "Insolvent" }, 125_000_000n);
    assert.equal(wInsolvent.assetsOut, 10_000_000n);
    assert.equal(wInsolvent.isInsolventMode, true);
  });

  it("enforces exact closed-form maxDeposit/maxMint/maxWithdraw/maxRedeem/maxWipeoutRedeem boundaries", () => {
    const terms = mkTerms({ maxBacking: 100_000_000n });
    const st = mkState();
    const mDep = maxDeposit(terms, st, st.idleAssets, 10_000n);
    const qDep = quoteDeposit(st.idleAssets, st.economicSupply, terms.virtualAssets, terms.virtualShares, terms.fees.entryBps, mDep);
    assert.ok(st.idleAssets + qDep.net <= 100_000_000n);
    const qDepPlus1 = quoteDeposit(st.idleAssets, st.economicSupply, terms.virtualAssets, terms.virtualShares, terms.fees.entryBps, mDep + 1n);
    assert.ok(st.idleAssets + qDepPlus1.net > 100_000_000n);

    const mMnt = maxMint(terms, st, st.idleAssets, 10_000n);
    const qMnt = quoteMint(st.idleAssets, st.economicSupply, terms.virtualAssets, terms.virtualShares, terms.fees.entryBps, mMnt);
    assert.ok(st.idleAssets + qMnt.net <= 100_000_000n);
    const qMntPlus1 = quoteMint(st.idleAssets, st.economicSupply, terms.virtualAssets, terms.virtualShares, terms.fees.entryBps, mMnt + 1n);
    assert.ok(st.idleAssets + qMntPlus1.net > 100_000_000n);

    // Closing(_, False) waives exit fee to 0 and blocks entries
    const stClosing = mkState({ health: { kind: "Closing", closeAfter: 50_000n, insolvent: false } });
    assert.equal(maxDeposit(terms, stClosing, stClosing.idleAssets, 10_000n), 0n);
    assert.equal(maxRedeem(terms, stClosing, stClosing.idleAssets, 10_000n, 48_000_000n), 48_000_000n);
    const maxW = maxWithdraw(terms, stClosing, stClosing.idleAssets, 10_000n, 48_000_000n);
    assert.equal(maxW, 49_998_959n);
    assert.ok(quoteWithdraw(stClosing.idleAssets, stClosing.economicSupply, 1n, 1000n, 0n, maxW).shares <= 48_000_000n);
    assert.ok(quoteWithdraw(stClosing.idleAssets, stClosing.economicSupply, 1n, 1000n, 0n, maxW + 1n).shares > 48_000_000n);

    // Some(0) maxBacking freezes deposits cleanly
    const frozenTerms = mkTerms({ maxBacking: 0n });
    assert.equal(maxDeposit(frozenTerms, st, st.idleAssets, 10_000n), 0n);

    // Insolvent vault returns 0 for normal exits and full ownerShares for maxWipeoutRedeem
    const stIns = mkState({ health: { kind: "Insolvent" } });
    assert.equal(maxRedeem(terms, stIns, 0n, 10_000n, 10_000_000n), 0n);
    assert.equal(maxWipeoutRedeem(terms, stIns, 0n, 10_000n, 10_000_000n), 10_000_000n);

    // Sequence at UQTY_MAX returns 0 for all limits
    const stMaxSeq = mkState({ sequence: UQTY_MAX });
    assert.equal(maxDeposit(terms, stMaxSeq, stMaxSeq.idleAssets, 10_000n), 0n);
    assert.equal(maxWipeoutRedeem(terms, stMaxSeq, 0n, 10_000n, 10_000n), 0n);
  });

  it("satisfies zero-dilution, zero-arbitrage, zero-retry, and zero-dt0-perf across 200 ClaimFeeShares cases", () => {
    let seed = 0x51a7_9911n;
    const nextRand = (max: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      return (seed % max) + 1n;
    };
    const perfSched = mkSchedule(0n, 0n, 0n, 2000n);
    for (let i = 0; i < 200; i++) {
      const eHold = nextRand(10_000_000_000n);
      const supply = nextRand(10_000_000_000n);
      const owed = nextRand(500_000_000n);
      const va = nextRand(10_000n);
      const vs = nextRand(10_000n);
      const eTotal = eHold + owed;
      if (convertToSharesDown(owed, eHold, supply, va, vs) === 0n) continue;
      const fsPre: FeeState = {
        owedFees: owed,
        feeMgmtRem: 0n,
        lastFeeTimestamp: 1000n,
        hwmNum: eHold + va,
        hwmDen: supply + vs,
      };
      const res = calcClaimFeeShares(eTotal, supply, va, vs, owed, owed, fsPre);
      assert.ok(res.fSettled <= owed && res.owedFeesNext >= 0n);
      // Zero retry loop
      assert.equal(convertToSharesDown(res.owedFeesNext, res.eHoldNext, res.supplyNext, va, vs), 0n);
      // Zero protocol arbitrage
      assert.ok(quoteRedeem(res.eHoldNext, res.supplyNext, va, vs, 0n, res.feeShares).net <= res.fSettled);
      // Zero holder dilution
      assert.ok((res.eHoldNext + va) * (supply + vs) >= (eHold + va) * (res.supplyNext + vs));
      // Zero dt=0 phantom performance fee
      const follow = accrueFees(eTotal, res.supplyNext, va, vs, { kind: "Healthy" }, perfSched, res.feesPost!, 1000n);
      assert.equal(follow.fPerf, 0n);
    }
    assert.ok(navWithinCircuitBreaker(10_400n, 10_000n, 1n, 1n, 100_001n, 100_001n, 500n));
    assert.ok(!navWithinCircuitBreaker(11_000n, 10_000n, 1n, 1n, 100_001n, 100_001n, 500n));
  });

  it("enforces calcPartialFill max(1, ...) remainder clamp & parameter guards", () => {
    // Small minimumOutput where floorDiv(minimumOutput * remainderOffered, offered) == 0 -> clamped to 1n!
    const clamped = calcPartialFill(1_000n, 1n, 1n, 2n, 0n);
    assert.equal(clamped.filledOffered, 500n);
    assert.equal(clamped.remainderOffered, 500n);
    assert.equal(clamped.settledMinimumOutput, 1n);
    assert.equal(clamped.remainderMinimumOutput, 1n);

    // Full fill (remainderOffered === 0n) -> remainderMinimumOutput === 0n
    const full = calcPartialFill(1_000n, 1n, 1n, 1n, 0n);
    assert.equal(full.filledOffered, 1_000n);
    assert.equal(full.remainderOffered, 0n);
    assert.equal(full.settledMinimumOutput, 1n);
    assert.equal(full.remainderMinimumOutput, 0n);

    // Invalid parameters rejected
    assert.throws(() => calcPartialFill(0n, 1n, 1n, 2n, 0n));
    assert.throws(() => calcPartialFill(100n, 0n, 1n, 2n, 0n));
    assert.throws(() => calcPartialFill(100n, 10n, 1n, 2n, -1n));
    assert.throws(() => calcPartialFill(100n, 10n, 1n, 0n, 0n));
    assert.throws(() => calcPartialFill(100n, 10n, -1n, 2n, 0n));
    assert.throws(() => calcPartialFill(100n, 10n, 3n, 2n, 0n));
  });

  it("enforces calcWipeoutRedeem health & non-negative guards", () => {
    assert.throws(
      () => calcWipeoutRedeem(1_000n, 100n, 0n, { kind: "Healthy" }, 10n),
      /Insolvent or Closing/,
    );
    assert.throws(
      () => calcWipeoutRedeem(1_000n, 100n, 0n, { kind: "Impaired" }, 10n),
      /Insolvent or Closing/,
    );
    assert.throws(
      () => calcWipeoutRedeem(-1n, 100n, 0n, { kind: "Insolvent" }, 10n),
      /non-negative/,
    );
    assert.throws(
      () => calcWipeoutRedeem(1_000n, 100n, -1n, { kind: "Insolvent" }, 10n),
      /non-negative/,
    );
  });

  it("enforces maxDeposit/maxMint re-entry HWM UQTY_MAX margin and prepareSyncLimitContext consistency", () => {
    // Re-entry (s == 0, fees != null) where HWM ratchet triggers and would overflow UQTY_MAX without margin!
    const va = 100n;
    const vs = 1_000n;
    const reentryTerms = mkTerms({
      virtualAssets: va,
      virtualShares: vs,
      maxBacking: null,
      fees: mkSchedule(0n, 0n, 0n, 2000n),
    });
    const reentryState = mkState({
      idleAssets: 0n,
      economicSupply: 0n,
      fees: {
        owedFees: 0n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: 0n,
        hwmNum: 1n,
        hwmDen: 100_000n, // lower than va/vs = 100/1000 = 1/10, so ratchet triggers!
      },
    });
    const md = maxDeposit(reentryTerms, reentryState, 0n, 10_000n);
    assert.ok(md > 0n);
    const qd = quoteDeposit(0n, 0n, va, vs, 0n, md);
    assert.ok(qd.net + va <= UQTY_MAX);
    assert.ok(qd.shares + vs <= UQTY_MAX);
    // Ratchet MUST succeed at md without throwing UQty overflow!
    const ratchetedDep = ratchetHwmOnReentry(reentryState.fees, qd.net, qd.shares, va, vs);
    assert.ok(ratchetedDep !== null);
    // And md + 1n overflows UQTY_MAX on ratchet!
    const qdPlus1 = quoteDeposit(0n, 0n, va, vs, 0n, md + 1n);
    assert.throws(() => ratchetHwmOnReentry(reentryState.fees, qdPlus1.net, qdPlus1.shares, va, vs));

    const mm = maxMint(reentryTerms, reentryState, 0n, 10_000n);
    assert.ok(mm > 0n);
    const qm = quoteMint(0n, 0n, va, vs, 0n, mm);
    assert.ok(qm.net + va <= UQTY_MAX);
    assert.ok(qm.shares + vs <= UQTY_MAX);
    assert.ok(ratchetHwmOnReentry(reentryState.fees, qm.net, qm.shares, va, vs) !== null);
    const qmPlus1 = quoteMint(0n, 0n, va, vs, 0n, mm + 1n);
    assert.throws(() => ratchetHwmOnReentry(reentryState.fees, qmPlus1.net, qmPlus1.shares, va, vs));

    // Upfront UQTY_MAX bounds return 0n
    const stFull = mkState({ idleAssets: UQTY_MAX, economicSupply: 100n });
    assert.equal(maxDeposit(mkTerms(), stFull, UQTY_MAX, 10_000n), 0n);
    assert.equal(maxMint(mkTerms(), stFull, UQTY_MAX, 10_000n), 0n);

    // fees === null with non-zero entry/exit/time fees
    const stNoFees = mkState({ fees: null });
    assert.equal(maxDeposit(mkTerms({ fees: mkSchedule(50n, 0n, 0n, 0n) }), stNoFees, stNoFees.idleAssets, 10_000n), 0n);
    assert.equal(maxMint(mkTerms({ fees: mkSchedule(50n, 0n, 0n, 0n) }), stNoFees, stNoFees.idleAssets, 10_000n), 0n);
    assert.equal(maxWithdraw(mkTerms({ fees: mkSchedule(0n, 25n, 0n, 0n) }), stNoFees, stNoFees.idleAssets, 10_000n, 10_000n), 0n);
    assert.equal(maxRedeem(mkTerms({ fees: mkSchedule(0n, 25n, 0n, 0n) }), stNoFees, stNoFees.idleAssets, 10_000n, 10_000n), 0n);
    assert.equal(maxDeposit(mkTerms({ fees: mkSchedule(0n, 0n, 100n, 0n) }), stNoFees, stNoFees.idleAssets, 10_000n), 0n);
    assert.equal(maxDeposit(mkTerms({ fees: mkSchedule(0n, 0n, 0n, 100n) }), stNoFees, stNoFees.idleAssets, 10_000n), 0n);

    // idle <= 0n returns 0n on maxWithdraw/maxRedeem
    const stZeroIdle = mkState({ idleAssets: 0n });
    assert.equal(maxWithdraw(mkTerms(), stZeroIdle, 50_000_000n, 10_000n, 10_000n), 0n);
    assert.equal(maxRedeem(mkTerms(), stZeroIdle, 50_000_000n, 10_000n, 10_000n), 0n);

    // Accounting profile <-> managed consistency
    const managedTerms = mkTerms({
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: H_DUMMY_28,
        maxValuationAgeMs: 60_000n,
        maxNavDeviationBps: 0n,
        allowedAdapters: [],
      },
    });
    assert.equal(maxDeposit(managedTerms, mkState({ managed: null }), 50_000_000n, 10_000n), 0n);
    const dummyManaged: ManagedState = {
      strategyNonce: 0n,
      deployedValue: 0n,
      liabilities: 0n,
      navAnchorNum: 1n,
      navAnchorDen: 1n,
      positionSlots: [],
    };
    assert.equal(maxDeposit(mkTerms(), mkState({ managed: dummyManaged }), 50_000_000n, 10_000n), 0n);

    // Invalid virtualAssets/virtualShares / negative idle or supply return 0n
    assert.equal(maxDeposit(mkTerms({ virtualAssets: 0n }), mkState(), 50_000_000n, 10_000n), 0n);
    assert.equal(maxDeposit(mkTerms({ virtualShares: 0n }), mkState(), 50_000_000n, 10_000n), 0n);
    assert.equal(maxDeposit(mkTerms(), mkState({ idleAssets: -1n }), 50_000_000n, 10_000n), 0n);
    assert.equal(maxDeposit(mkTerms(), mkState({ economicSupply: -1n }), 50_000_000n, 10_000n), 0n);
    assert.equal(
      maxWipeoutRedeem(mkTerms({ virtualAssets: 0n }), mkState({ health: { kind: "Insolvent" } }), 0n, 10_000n, 100n),
      0n,
    );
    assert.equal(
      maxWipeoutRedeem(mkTerms({ virtualShares: 0n }), mkState({ health: { kind: "Insolvent" } }), 0n, 10_000n, 100n),
      0n,
    );
  });

  it("rejects negative / invalid operands across core math primitives", () => {
    assert.throws(() => feeRaw(-1n, 50n));
    assert.throws(() => feeRaw(100n, -1n));
    assert.throws(() => feeTotal(-1n, 50n));
    assert.throws(() => feeTotal(100n, -1n));

    assert.throws(() => convertToSharesDown(-1n, 10n, 10n, 1n, 1n));
    assert.throws(() => convertToSharesDown(10n, -1n, 10n, 1n, 1n));
    assert.throws(() => convertToSharesDown(10n, 10n, -1n, 1n, 1n));
    assert.throws(() => convertToSharesDown(10n, 10n, 10n, 0n, 1n));
    assert.throws(() => convertToSharesDown(10n, 10n, 10n, 1n, 0n));

    assert.throws(() => convertToSharesUp(-1n, 10n, 10n, 1n, 1n));
    assert.throws(() => convertToSharesUp(10n, 10n, 10n, 0n, 1n));
    assert.throws(() => convertToAssetsDown(-1n, 10n, 10n, 1n, 1n));
    assert.throws(() => convertToAssetsDown(10n, 10n, 10n, 1n, 0n));
    assert.throws(() => convertToAssetsUp(-1n, 10n, 10n, 1n, 1n));
    assert.throws(() => convertToAssetsUp(10n, -1n, 10n, 1n, 1n));

    const okSched = mkSchedule(0n, 0n, 100n, 1000n);
    const okFees: FeeState = {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: 0n,
      hwmNum: 1n,
      hwmDen: 1n,
    };
    assert.throws(() => accrueFees(100n, -1n, 1n, 1n, { kind: "Healthy" }, okSched, okFees, 10n));
    assert.throws(() => accrueFees(100n, 10n, 0n, 1n, { kind: "Healthy" }, okSched, okFees, 10n));
    assert.throws(() => accrueFees(100n, 10n, 1n, 0n, { kind: "Healthy" }, okSched, okFees, 10n));
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, mkSchedule(0n, 0n, -1n, 0n), okFees, 10n),
    );
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, mkSchedule(0n, 0n, 0n, -1n), okFees, 10n),
    );
    // Upper-bound BPS checks in accrueFees (including when feesIn === null)
    assert.throws(() =>
      accrueFees(
        100n,
        10n,
        1n,
        1n,
        { kind: "Healthy" },
        mkSchedule(0n, 0n, MAX_MGMT_BPS + 1n, 0n),
        okFees,
        10n,
      ),
    );
    assert.throws(() =>
      accrueFees(
        100n,
        10n,
        1n,
        1n,
        { kind: "Healthy" },
        mkSchedule(0n, 0n, 0n, MAX_PERF_BPS + 1n),
        okFees,
        10n,
      ),
    );
    assert.throws(() =>
      accrueFees(
        100n,
        10n,
        1n,
        1n,
        { kind: "Healthy" },
        mkSchedule(0n, 0n, MAX_MGMT_BPS + 1n, 0n),
        null,
        10n,
      ),
    );
    // Exact upper bounds (MAX_MGMT_BPS, MAX_PERF_BPS) are allowed
    assert.doesNotThrow(() =>
      accrueFees(
        100n,
        10n,
        1n,
        1n,
        { kind: "Healthy" },
        mkSchedule(0n, 0n, MAX_MGMT_BPS, MAX_PERF_BPS),
        okFees,
        10n,
      ),
    );

    // Upper-bound BPS checks in prepareSyncLimitContext -> all sync limits return 0n
    const stBps = mkState();
    for (const badSched of [
      mkSchedule(MAX_ENTRY_EXIT_BPS + 1n, 0n, 0n, 0n),
      mkSchedule(0n, MAX_ENTRY_EXIT_BPS + 1n, 0n, 0n),
      mkSchedule(0n, 0n, MAX_MGMT_BPS + 1n, 0n),
      mkSchedule(0n, 0n, 0n, MAX_PERF_BPS + 1n),
    ]) {
      const badTerms = mkTerms({ fees: badSched });
      assert.equal(maxDeposit(badTerms, stBps, stBps.idleAssets, 10_000n), 0n);
      assert.equal(maxMint(badTerms, stBps, stBps.idleAssets, 10_000n), 0n);
      assert.equal(maxWithdraw(badTerms, stBps, stBps.idleAssets, 10_000n, stBps.economicSupply), 0n);
      assert.equal(maxRedeem(badTerms, stBps, stBps.idleAssets, 10_000n, stBps.economicSupply), 0n);
    }
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, okSched, { ...okFees, owedFees: -1n }, 10n),
    );
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, okSched, { ...okFees, feeMgmtRem: -1n }, 10n),
    );
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, okSched, { ...okFees, lastFeeTimestamp: -1n }, 10n),
    );
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, okSched, { ...okFees, hwmNum: 0n }, 10n),
    );
    assert.throws(() =>
      accrueFees(100n, 10n, 1n, 1n, { kind: "Healthy" }, okSched, { ...okFees, hwmDen: 0n }, 10n),
    );

    assert.throws(() => ratchetHwmOnReentry(okFees, -1n, 10n, 1n, 1n));
    assert.throws(() => ratchetHwmOnReentry(okFees, 10n, -1n, 1n, 1n));
    assert.throws(() => ratchetHwmOnReentry(okFees, 10n, 10n, 0n, 1n));
    assert.throws(() => ratchetHwmOnReentry(okFees, 10n, 10n, 1n, 0n));
    assert.throws(() => ratchetHwmOnReentry({ ...okFees, hwmNum: 0n }, 10n, 10n, 1n, 1n));
    assert.throws(() => ratchetHwmOnReentry({ ...okFees, hwmDen: 0n }, 10n, 10n, 1n, 1n));

    assert.throws(() => calcClaimFeeShares(1000n, 100n, 0n, 1n, 10n, 10n));
    assert.throws(() => calcClaimFeeShares(1000n, 100n, 1n, 0n, 10n, 10n));
    assert.throws(() => calcClaimFeeShares(1000n, 100n, 1n, 1n, -1n, 1n));
    assert.throws(
      () => calcClaimFeeShares(1000n, 100n, 1n, 1n, 10n, 10n, { ...okFees, owedFees: 5n }),
      /feesPre\.owedFees/,
    );

    assert.throws(() => navWithinCircuitBreaker(-1n, 100n, 1n, 1n, 1n, 1n, 500n));
    assert.throws(() => navWithinCircuitBreaker(100n, -1n, 1n, 1n, 1n, 1n, 500n));
    assert.throws(() => navWithinCircuitBreaker(100n, 100n, 0n, 1n, 1n, 1n, 500n));
    assert.throws(() => navWithinCircuitBreaker(100n, 100n, 1n, 0n, 1n, 1n, 500n));
    assert.throws(() => navWithinCircuitBreaker(100n, 100n, 1n, 1n, 0n, 1n, 500n));
    assert.throws(() => navWithinCircuitBreaker(100n, 100n, 1n, 1n, 1n, 0n, 500n));
    assert.throws(() => navWithinCircuitBreaker(100n, 100n, 1n, 1n, 1n, 1n, -1n));
  });
});
