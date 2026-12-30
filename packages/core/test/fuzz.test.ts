import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  BPS_DENOM,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_ENTRY_EXIT_BPS,
  MAX_MGMT_BPS,
  MAX_NAV_DEV_BPS,
  MAX_PERF_BPS,
  MGMT_FEE_DENOM,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  MS_PER_YEAR,
  PAUSE_ASYNC_REQUEST,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  PAUSE_STRATEGY,
  POSIX_MS_MAX,
  SQTY_MAX,
  SQTY_MIN,
  UQTY_MAX,
  accrueFees,
  bytesToHex,
  calcClaimFeeShares,
  calcPartialFill,
  calcWipeoutRedeem,
  compareOutRef,
  concatBytes,
  convertToAssetsDown,
  convertToAssetsUp,
  convertToSharesDown,
  convertToSharesUp,
  decodePlutusData,
  encodePlutusData,
  evalPause,
  initialEpochState,
  maxDeposit,
  maxMint,
  maxRedeem,
  maxWipeoutRedeem,
  maxWithdraw,
  navWithinCircuitBreaker,
  owedFeesOf,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  type AccountingProfile,
  type EpochState,
  type FeeSchedule,
  type FeeState,
  type HealthState,
  type ManagedState,
  type OutputReference,
  type PauseState,
  type PlutusData,
  type StateDatum,
  type VaultTerms,
} from "@cvs/core";

// ----------------------------------------------------------------------------
// Deterministic Seed Resolution & Shrinking fast-check Arbitraries
// ----------------------------------------------------------------------------

const DEFAULT_SEED = 0x4354_5653_2026_0001n; // CVS-WIRE-3 magic bytes ("CTVS") + 2026
const MASK64 = (1n << 64n) - 1n;

function parseFuzzSeed(raw: string | undefined): bigint {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SEED;
  const trimmed = raw.trim();
  try {
    return BigInt(trimmed) & MASK64;
  } catch {
    throw new Error(
      `Invalid CVS_FUZZ_SEED=${JSON.stringify(trimmed)}: expected a valid integer (decimal or 0x-prefixed hex)`,
    );
  }
}

/**
 * Resolve `CVS_FUZZ_SEED` into a deterministic 32-bit signed integer seed for `fast-check`.
 * Optional `suiteSalt` decorrelates per-suite streams while staying 100% reproducible.
 */
function resolveFuzzSeed(suiteSalt = 0): number {
  const raw64 = parseFuzzSeed(process.env["CVS_FUZZ_SEED"]);
  const folded32 = Number((raw64 ^ (raw64 >> 32n)) & 0xffff_ffffn);
  return (folded32 ^ suiteSalt) | 0;
}

/**
 * Shrinking multi-scale BigInt arbitrary spanning [min, 2^maxBits - 1] so small edge cases,
 * medium DeFi values, and huge 90..128-bit values all get dense coverage and shrink cleanly.
 */
function arbLogBigInt(min: bigint, maxBits: number): fc.Arbitrary<bigint> {
  const branches: fc.Arbitrary<bigint>[] = [
    fc.constant(min),
    fc.bigInt({ min, max: min + 31n }),
  ];
  const bitWidths = new Set<number>([8, 16, 32, 64, maxBits]);
  for (const bits of bitWidths) {
    if (bits > maxBits) continue;
    const upper = (1n << BigInt(bits)) - 1n;
    if (upper > min) {
      branches.push(fc.bigInt({ min, max: upper }));
    }
  }
  return fc.oneof(...branches);
}

/** Map a non-negative raw arbitrary BigInt into [min, max] inclusive. */
function clampModRange(raw: bigint, min: bigint, max: bigint): bigint {
  if (max <= min) return min;
  const span = max - min + 1n;
  const nonNeg = raw < 0n ? -raw : raw;
  return min + (nonNeg % span);
}

const FEE_RECIPIENT = {
  paymentCredential: { type: "VerificationKey" as const, hash: "ab".repeat(28) },
  stakeCredential: null,
};

function mkFeeSchedule(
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
    feeRecipient: FEE_RECIPIENT,
  };
}

function mkVaultTerms(opts: {
  virtualAssets: bigint;
  virtualShares: bigint;
  maxBacking: bigint | null;
  fees: FeeSchedule;
  executionModes?: number;
  accountingProfile?: AccountingProfile;
}): VaultTerms {
  return {
    networkDomain: "00".repeat(32),
    underlying: { kind: "Ada" },
    underlyingCip113: null,
    shareProfile: { kind: "Cip68Default", label: "565348" },
    accountingProfile: opts.accountingProfile ?? { kind: "DirectCustody" },
    stakeRef: null,
    virtualShares: opts.virtualShares,
    virtualAssets: opts.virtualAssets,
    maxBacking: opts.maxBacking,
    fees: opts.fees,
    settlers: { kind: "OpenAnySettler" },
    executionModes: opts.executionModes ?? (MODE_SYNC_ENTRY | MODE_SYNC_EXIT),
    maxBatch: 8,
    maxRequestTtlMs: 86_400_000n,
    maxTxValidityMs: 600_000n,
    epochDrainTimeoutMs: 86_400_000n,
    minPartialRemainder: 1n,
    descriptorHash: null,
  };
}

function mkStateDatum(opts: {
  idleAssets: bigint;
  economicSupply: bigint;
  health?: HealthState;
  pause?: PauseState | null;
  fees?: FeeState | null;
  managed?: ManagedState | null;
  epoch?: EpochState | null;
  sequence?: bigint;
}): StateDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: "11".repeat(28),
    configVersion: 1n,
    sequence: opts.sequence ?? 1n,
    idleAssets: opts.idleAssets,
    economicSupply: opts.economicSupply,
    storageLovelace: 2_000_000n,
    health: opts.health ?? { kind: "Healthy" },
    pause: opts.pause ?? null,
    fees: opts.fees ?? null,
    managed: opts.managed ?? null,
    epoch: opts.epoch ?? null,
  };
}

// ----------------------------------------------------------------------------
// 0. Harness Sanity: Seed Resolution & Arbitrary-Span BigInt Coverage
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz harness: resolveFuzzSeed & fast-check bigInt span", () => {
  it("validates CVS_FUZZ_SEED cleanly with descriptive Error (never raw SyntaxError)", () => {
    assert.equal(parseFuzzSeed(undefined), DEFAULT_SEED);
    assert.equal(parseFuzzSeed("   "), DEFAULT_SEED);
    assert.equal(parseFuzzSeed("42"), 42n);
    assert.equal(parseFuzzSeed("0xdeadbeef"), 0xdeadbeefn);
    assert.equal(parseFuzzSeed("0x10000000000000007"), 7n);
    assert.equal(typeof resolveFuzzSeed(), "number");

    assert.throws(
      () => parseFuzzSeed("not-a-valid-seed"),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof SyntaxError) &&
        err.message.includes("Invalid CVS_FUZZ_SEED"),
    );
  });

  it("samples across > 2^128 spans such as [SQTY_MIN, SQTY_MAX] via fc.bigInt", () => {
    let sawNegative = false;
    let sawPositive = false;
    let sawAboveMinPlus2Pow128 = false;
    const threshold = SQTY_MIN + (1n << 128n); // == 1n

    fc.assert(
      fc.property(fc.bigInt({ min: SQTY_MIN, max: SQTY_MAX }), (v) => {
        assert.ok(v >= SQTY_MIN && v <= SQTY_MAX, `out of SQty range: ${v}`);
        if (v < 0n) sawNegative = true;
        if (v > 0n) sawPositive = true;
        if (v > threshold) sawAboveMinPlus2Pow128 = true;
      }),
      { seed: resolveFuzzSeed(0x0a0a_0a0a), numRuns: 200 },
    );

    assert.ok(sawNegative, "expected negative values in [SQTY_MIN, SQTY_MAX]");
    assert.ok(sawPositive, "expected positive values in [SQTY_MIN, SQTY_MAX]");
    assert.ok(
      sawAboveMinPlus2Pow128,
      "expected values > SQTY_MIN + 2^128 (proving spans > 2^128 are covered)",
    );
  });
});

// ----------------------------------------------------------------------------
// 1. No-Arbitrage ERC-4626 Round-Trips & Conversion Monotonicity (1,000 runs)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: ERC-4626 no-arbitrage round-trips & conversions", () => {
  const TRIALS = 1_000;

  it(`enforces zero-profit deposit-to-redeem and mint-to-withdraw round-trips across ${TRIALS} runs + boundary vectors`, () => {
    const MAX_VA_VS = 1_000_000_000n;
    const MAX_FEE_BPS = 5_000n;

    const assertRoundTrip = (
      e: bigint,
      s: bigint,
      va: bigint,
      vs: bigint,
      entryBps: bigint,
      exitBps: bigint,
      gross: bigint,
      exactShares: bigint,
    ) => {
      // (a) quoteDeposit -> quoteRedeem(shares): net <= gross (same-state & post-deposit)
      const qDep = quoteDeposit(e, s, va, vs, entryBps, gross);
      assert.equal(qDep.gross, gross);
      assert.equal(qDep.net + qDep.fee, gross);
      assert.ok(qDep.net >= 0n && qDep.fee >= 0n && qDep.shares >= 0n);

      const qRedSame = quoteRedeem(e, s, va, vs, exitBps, qDep.shares);
      assert.ok(qRedSame.net <= gross);
      assert.ok(qRedSame.gross <= qDep.net);

      const qRedPost = quoteRedeem(e + qDep.net, s + qDep.shares, va, vs, exitBps, qDep.shares);
      assert.ok(qRedPost.net <= gross);
      assert.ok(qRedPost.gross <= qDep.net);

      // (b) quoteMint -> quoteWithdraw(gross): shares_out >= exact_shares (same-state & post-mint)
      const qMint = quoteMint(e, s, va, vs, entryBps, exactShares);
      assert.equal(qMint.shares, exactShares);
      assert.equal(qMint.net + qMint.fee, qMint.gross);

      const qWdSame = quoteWithdraw(e, s, va, vs, exitBps, qMint.gross);
      assert.ok(qWdSame.shares >= exactShares);

      const qWdPost = quoteWithdraw(
        e + qMint.net,
        s + exactShares,
        va,
        vs,
        exitBps,
        qMint.gross,
      );
      assert.ok(qWdPost.shares >= exactShares);
    };

    // Explicit boundary vectors: 0n, 1n, UQTY_MAX, MAX_ENTRY_EXIT_BPS
    const boundaryVectors: readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint][] = [
      [0n, 0n, 1n, 1n, 0n, 0n, 0n, 0n],
      [0n, 0n, 1n, 1n, 0n, 0n, 1n, 1n],
      [0n, 0n, 1n, 1n, MAX_ENTRY_EXIT_BPS, MAX_ENTRY_EXIT_BPS, 1n, 1n],
      [1n, 1n, 1n, 1n, MAX_ENTRY_EXIT_BPS, MAX_ENTRY_EXIT_BPS, UQTY_MAX, UQTY_MAX],
      [UQTY_MAX, UQTY_MAX, 1n, 1n, 0n, 0n, UQTY_MAX, UQTY_MAX],
      [UQTY_MAX, UQTY_MAX, 1_000_000n, 1n, MAX_ENTRY_EXIT_BPS, MAX_ENTRY_EXIT_BPS, UQTY_MAX, UQTY_MAX],
      [UQTY_MAX, 1n, 1n, 1_000_000n, MAX_ENTRY_EXIT_BPS, 5_000n, 1n, 1n],
      [1n, UQTY_MAX, 1_000_000n, 1n, 5_000n, MAX_ENTRY_EXIT_BPS, UQTY_MAX, 1n],
    ];
    for (const [e, s, va, vs, entryBps, exitBps, gross, exactShares] of boundaryVectors) {
      assertRoundTrip(e, s, va, vs, entryBps, exitBps, gross, exactShares);
    }

    const arbFeeBps = fc.oneof(
      { weight: 2, arbitrary: fc.constant(0n) },
      { weight: 6, arbitrary: fc.bigInt({ min: 0n, max: MAX_FEE_BPS }) },
      { weight: 1, arbitrary: fc.bigInt({ min: MAX_FEE_BPS, max: MAX_ENTRY_EXIT_BPS }) },
    );

    fc.assert(
      fc.property(
        arbLogBigInt(0n, 110),
        arbLogBigInt(0n, 110),
        fc.bigInt({ min: 1n, max: MAX_VA_VS }),
        fc.bigInt({ min: 1n, max: MAX_VA_VS }),
        arbFeeBps,
        arbFeeBps,
        arbLogBigInt(0n, 110),
        arbLogBigInt(0n, 110),
        (e, s, va, vs, entryBps, exitBps, gross, exactShares) => {
          assertRoundTrip(e, s, va, vs, entryBps, exitBps, gross, exactShares);
        },
      ),
      { seed: resolveFuzzSeed(0x1111_1111), numRuns: TRIALS },
    );
  });

  it(`enforces convertToSharesDown and convertToAssetsDown monotonicity, zero-in-zero-out, and floor-below-ceiling rounding bounds across ${TRIALS} runs and boundary vectors`, () => {
    // Explicit extreme boundary checks (0n, 1n, UQTY_MAX)
    for (const [e, s, va, vs] of [
      [0n, 0n, 1n, 1n],
      [1n, 1n, 1n, 1n],
      [UQTY_MAX, UQTY_MAX, 1n, 1n],
      [UQTY_MAX, 0n, 1n, 1n],
      [0n, UQTY_MAX, 1n, 1n],
    ] as const) {
      assert.equal(convertToSharesDown(0n, e, s, va, vs), 0n);
      assert.equal(convertToSharesUp(0n, e, s, va, vs), 0n);
      assert.equal(convertToAssetsDown(0n, e, s, va, vs), 0n);
      assert.equal(convertToAssetsUp(0n, e, s, va, vs), 0n);
      for (const amt of [1n, UQTY_MAX] as const) {
        const sd = convertToSharesDown(amt, e, s, va, vs);
        const su = convertToSharesUp(amt, e, s, va, vs);
        assert.ok(sd <= su && su - sd <= 1n);
        const ad = convertToAssetsDown(amt, e, s, va, vs);
        const au = convertToAssetsUp(amt, e, s, va, vs);
        assert.ok(ad <= au && au - ad <= 1n);
      }
    }

    fc.assert(
      fc.property(
        arbLogBigInt(0n, 110),
        arbLogBigInt(0n, 110),
        fc.bigInt({ min: 1n, max: 1_000_000_000n }),
        fc.bigInt({ min: 1n, max: 1_000_000_000n }),
        arbLogBigInt(0n, 110),
        arbLogBigInt(0n, 110),
        arbLogBigInt(0n, 110),
        arbLogBigInt(0n, 110),
        (e, s, va, vs, a1, aDelta, sh1, shDelta) => {
          const a2 = a1 + aDelta;
          const sh2 = sh1 + shDelta;

          assert.equal(convertToSharesDown(0n, e, s, va, vs), 0n);
          assert.equal(convertToSharesUp(0n, e, s, va, vs), 0n);
          assert.equal(convertToAssetsDown(0n, e, s, va, vs), 0n);
          assert.equal(convertToAssetsUp(0n, e, s, va, vs), 0n);

          const sDown1 = convertToSharesDown(a1, e, s, va, vs);
          const sDown2 = convertToSharesDown(a2, e, s, va, vs);
          assert.ok(sDown1 <= sDown2);

          const aDown1 = convertToAssetsDown(sh1, e, s, va, vs);
          const aDown2 = convertToAssetsDown(sh2, e, s, va, vs);
          assert.ok(aDown1 <= aDown2);

          const sUp1 = convertToSharesUp(a1, e, s, va, vs);
          assert.ok(sDown1 <= sUp1 && sUp1 - sDown1 <= 1n);

          const aUp1 = convertToAssetsUp(sh1, e, s, va, vs);
          assert.ok(aDown1 <= aUp1 && aUp1 - aDown1 <= 1n);
        },
      ),
      { seed: resolveFuzzSeed(0x2222_2222), numRuns: TRIALS },
    );
  });
});

// ----------------------------------------------------------------------------
// 2. Unified accrueFees & share-based calcClaimFeeShares Invariants (500 runs)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: accrueFees & share-based ClaimFeeShares invariants", () => {
  const TRIALS = 500;
  const HUNDRED_YEARS_MS = 100n * MS_PER_YEAR;

  it(`preserves ePre + owedFeesAfter == e0, HWM monotonicity, boundary states & dt=0 idempotency (${TRIALS} runs)`, () => {
    // Explicit boundary states: eHold0 = 0n, supply = 0n, non-Healthy states, dt = 0n idempotency
    const boundaryFeeState: FeeState = {
      owedFees: 500n,
      feeMgmtRem: 123_456n,
      lastFeeTimestamp: 1_700_000_000_000n,
      hwmNum: 2n,
      hwmDen: 1n,
    };
    const maxSched = mkFeeSchedule(0n, 0n, MAX_MGMT_BPS, MAX_PERF_BPS);
    const tFuture = boundaryFeeState.lastFeeTimestamp + MS_PER_YEAR;

    // eHold0 = 0n (e0 == owed0) -> 0 fees, timestamp advances
    const zeroHold = accrueFees(
      boundaryFeeState.owedFees,
      1_000_000n,
      1n,
      1n,
      { kind: "Healthy" },
      maxSched,
      boundaryFeeState,
      tFuture,
    );
    assert.equal(zeroHold.fMgmt, 0n);
    assert.equal(zeroHold.fPerf, 0n);
    assert.equal(zeroHold.ePre, 0n);
    assert.equal(zeroHold.feesPre?.lastFeeTimestamp, tFuture);

    // supply = 0n -> 0 fees, timestamp advances
    const zeroSupply = accrueFees(
      1_000_500n,
      0n,
      1n,
      1n,
      { kind: "Healthy" },
      maxSched,
      boundaryFeeState,
      tFuture,
    );
    assert.equal(zeroSupply.fMgmt, 0n);
    assert.equal(zeroSupply.fPerf, 0n);
    assert.equal(zeroSupply.ePre, 1_000_000n);
    assert.equal(zeroSupply.feesPre?.lastFeeTimestamp, tFuture);

    // Non-Healthy states (Impaired, Insolvent, Closing(false), Closing(true)) -> 0 fees
    const nonHealthyStates: readonly HealthState[] = [
      { kind: "Impaired" },
      { kind: "Insolvent" },
      { kind: "Closing", closeAfter: tFuture, insolvent: false },
      { kind: "Closing", closeAfter: tFuture, insolvent: true },
    ];
    for (const health of nonHealthyStates) {
      const r = accrueFees(
        10_000_500n,
        1_000_000n,
        1n,
        1n,
        health,
        maxSched,
        boundaryFeeState,
        tFuture,
      );
      assert.equal(r.fMgmt, 0n, `non-Healthy ${health.kind} must accrue 0 fMgmt`);
      assert.equal(r.fPerf, 0n, `non-Healthy ${health.kind} must accrue 0 fPerf`);
      assert.equal(r.fTotal, 0n);
      assert.equal(r.ePre, 10_000_000n);
      assert.equal(r.feesPre?.owedFees, boundaryFeeState.owedFees);
      assert.equal(r.feesPre?.lastFeeTimestamp, tFuture);
    }

    // Explicit dt = 0n at/below HWM -> fMgmt === 0n && fPerf === 0n
    const dt0AtHwm = accrueFees(
      1_000_500n,
      1_000_000n,
      1n,
      1n,
      { kind: "Healthy" },
      maxSched,
      boundaryFeeState,
      boundaryFeeState.lastFeeTimestamp,
    );
    assert.equal(dt0AtHwm.fMgmt, 0n);
    assert.equal(dt0AtHwm.fPerf, 0n);
    assert.deepEqual(dt0AtHwm.feesPre, boundaryFeeState);

    const arbDt = fc.oneof(
      { weight: 1, arbitrary: fc.constant(0n) },
      { weight: 2, arbitrary: fc.bigInt({ min: 5n * MS_PER_YEAR, max: HUNDRED_YEARS_MS }) },
      { weight: 7, arbitrary: fc.bigInt({ min: 0n, max: 3n * MS_PER_YEAR }) },
    );

    fc.assert(
      fc.property(
        fc.record({
          eHold0: arbLogBigInt(1n, 100),
          owed0: fc.oneof(
            { weight: 1, arbitrary: fc.constant(0n) },
            { weight: 2, arbitrary: arbLogBigInt(0n, 95) },
          ),
          supply: arbLogBigInt(1n, 100),
          va: fc.bigInt({ min: 1n, max: 1_000_000_000n }),
          vs: fc.bigInt({ min: 1n, max: 1_000_000_000n }),
          mgmtBps: fc.bigInt({ min: 0n, max: MAX_MGMT_BPS }),
          perfBps: fc.bigInt({ min: 0n, max: MAX_PERF_BPS }),
          t0: fc.bigInt({ min: 0n, max: 2_000_000_000_000n }),
          dt: arbDt,
          hwmNum: arbLogBigInt(1n, 100),
          hwmDen: arbLogBigInt(1n, 100),
          feeMgmtRem: fc.bigInt({ min: 0n, max: MGMT_FEE_DENOM - 1n }),
        }),
        ({ eHold0, owed0, supply, va, vs, mgmtBps, perfBps, t0, dt, hwmNum, hwmDen, feeMgmtRem }) => {
          const e0 = eHold0 + owed0;
          const t1 = t0 + dt;
          const feesIn: FeeState = {
            owedFees: owed0,
            feeMgmtRem,
            lastFeeTimestamp: t0,
            hwmNum,
            hwmDen,
          };
          const schedule = mkFeeSchedule(0n, 0n, mgmtBps, perfBps);
          const acc = accrueFees(e0, supply, va, vs, { kind: "Healthy" }, schedule, feesIn, t1);

          assert.ok(acc.feesPre !== null);
          // Exact conservation: ePre + owedFeesAfter == e0
          assert.equal(acc.ePre + acc.feesPre.owedFees, e0);
          assert.equal(acc.fTotal, acc.fMgmt + acc.fPerf);
          assert.equal(acc.feesPre.owedFees, owed0 + acc.fTotal);
          assert.ok(acc.fMgmt >= 0n && acc.fPerf >= 0n && acc.ePre >= 0n);
          assert.ok(acc.feesPre.feeMgmtRem >= 0n && acc.feesPre.feeMgmtRem < MGMT_FEE_DENOM);
          assert.ok(acc.feesPre.owedFees <= UQTY_MAX);

          // HWM monotonicity: hwmNext >= hwmPrev (exact cross-multiplication)
          assert.ok(
            acc.feesPre.hwmNum * feesIn.hwmDen >= acc.feesPre.hwmDen * feesIn.hwmNum,
            "HWM regressed",
          );

          if (dt === 0n) {
            assert.equal(acc.fMgmt, 0n, "dt=0 must accrue 0 fMgmt");
          }

          // Hyperbolic cap check: even at 100-year dt with max 20% mgmtBps, fMgmt < eHold0 so vault never bricks!
          if (mgmtBps > 0n && dt > 0n) {
            assert.ok(acc.fMgmt < eHold0, "hyperbolic cap must keep fMgmt < eHold0");
          }
          // Performance fee cap <= 50% of excess => ePre > 0 whenever eHold0 > 0
          assert.ok(acc.ePre > 0n, "ePre must remain > 0 (never bricked)");

          // Post-accrual dt = 0n idempotency: running accrueFees again at the exact same timestamp t1 yields 0 fees
          const idem = accrueFees(e0, supply, va, vs, { kind: "Healthy" }, schedule, acc.feesPre, t1);
          assert.equal(idem.fMgmt, 0n);
          assert.equal(idem.fPerf, 0n);
          assert.equal(idem.ePre, acc.ePre);
          assert.deepEqual(idem.feesPre, acc.feesPre);
        },
      ),
      { seed: resolveFuzzSeed(0x3333_3333), numRuns: TRIALS },
    );
  });

  it(`verifies fee_mgmt_rem anti-griefing split-interval invariance across ${TRIALS} runs`, () => {
    fc.assert(
      fc.property(
        fc.record({
          eHold0: arbLogBigInt(2n, 90),
          owed0: arbLogBigInt(0n, 80),
          supply: arbLogBigInt(1n, 90),
          va: fc.bigInt({ min: 1n, max: 1_000_000n }),
          vs: fc.bigInt({ min: 1n, max: 1_000_000n }),
          mgmtBps: fc.bigInt({ min: 1n, max: MAX_MGMT_BPS }),
          t0: fc.bigInt({ min: 0n, max: 1_000_000_000_000n }),
          dt1: fc.bigInt({ min: 1n, max: MS_PER_YEAR / 2n }),
          dt2: fc.bigInt({ min: 1n, max: MS_PER_YEAR / 2n }),
          rem0: fc.bigInt({ min: 0n, max: MGMT_FEE_DENOM - 1n }),
          smallE0: fc.bigInt({ min: 1_000n, max: 1_000_000n }),
          smallMgmt: fc.bigInt({ min: 1n, max: 500n }),
          k: fc.integer({ min: 2, max: 12 }),
          tickDt: fc.bigInt({ min: 1_000n, max: 300_000n }),
        }),
        ({ eHold0, owed0, supply, va, vs, mgmtBps, t0, dt1, dt2, rem0, smallE0, smallMgmt, k, tickDt }) => {
          // (a) Constant eHold0 split-interval exact equivalence: [t0 -> t1] + [t1 -> t2] == [t0 -> t2]
          const t1 = t0 + dt1;
          const t2 = t1 + dt2;
          const schedule = mkFeeSchedule(0n, 0n, mgmtBps, 0n);
          const fees0: FeeState = {
            owedFees: owed0,
            feeMgmtRem: rem0,
            lastFeeTimestamp: t0,
            hwmNum: va,
            hwmDen: vs,
          };
          const eTotal0 = eHold0 + owed0;

          const oneShot = accrueFees(eTotal0, supply, va, vs, { kind: "Healthy" }, schedule, fees0, t2);
          const step1 = accrueFees(eTotal0, supply, va, vs, { kind: "Healthy" }, schedule, fees0, t1);
          assert.ok(step1.feesPre !== null);
          const step2 = accrueFees(
            eHold0 + step1.feesPre.owedFees,
            supply,
            va,
            vs,
            { kind: "Healthy" },
            schedule,
            step1.feesPre,
            t2,
          );
          assert.ok(oneShot.feesPre !== null && step2.feesPre !== null);

          assert.equal(step1.fMgmt + step2.fMgmt, oneShot.fMgmt);
          assert.equal(step2.feesPre.feeMgmtRem, oneShot.feesPre.feeMgmtRem);

          // (b) Constant-e0 rapid-tick anti-griefing
          const totalDt = BigInt(k) * tickDt;
          if (smallE0 * smallMgmt * totalDt < 2n * MGMT_FEE_DENOM) {
            const tinySched = mkFeeSchedule(0n, 0n, smallMgmt, 0n);
            const tinyFees0: FeeState = {
              owedFees: 0n,
              feeMgmtRem: 0n,
              lastFeeTimestamp: t0,
              hwmNum: 1n,
              hwmDen: 1n,
            };
            const single = accrueFees(
              smallE0,
              1_000_000n,
              1n,
              1n,
              { kind: "Healthy" },
              tinySched,
              tinyFees0,
              t0 + totalDt,
            );
            let curFees: FeeState = tinyFees0;
            let cumF = 0n;
            let curT = t0;
            for (let tick = 0; tick < k; tick++) {
              curT += tickDt;
              const r = accrueFees(
                smallE0,
                1_000_000n,
                1n,
                1n,
                { kind: "Healthy" },
                tinySched,
                curFees,
                curT,
              );
              cumF += r.fMgmt;
              curFees = r.feesPre!;
            }
            assert.equal(cumF, single.fMgmt);
          }
        },
      ),
      { seed: resolveFuzzSeed(0x4444_4444), numRuns: TRIALS },
    );
  });

  it(`verifies share-based calcClaimFeeShares zero-dilution and HWM ratchet across post-drawdown, at-HWM, and above-HWM regimes (${TRIALS} runs)`, () => {
    let executed = 0;
    let postDrawdownExecuted = 0;
    let aboveHwmExecuted = 0;

    fc.assert(
      fc.property(
        fc.record({
          eHold: arbLogBigInt(1n, 95),
          supply: arbLogBigInt(1n, 95),
          va: fc.bigInt({ min: 1n, max: 1_000_000_000n }),
          vs: fc.bigInt({ min: 1n, max: 1_000_000_000n }),
          claimOffsetRaw: arbLogBigInt(0n, 90),
          extraOwedRaw: arbLogBigInt(0n, 85),
          regime: fc.constantFrom(0, 1, 2),
          hwmMult: fc.bigInt({ min: 2n, max: 5n }),
        }),
        ({ eHold, supply, va, vs, claimOffsetRaw, extraOwedRaw, regime, hwmMult }) => {
          const minClaimFor1Share = (eHold + va + (supply + vs) - 1n) / (supply + vs);
          const maxFeeSharesRoom = UQTY_MAX - supply;
          const maxClaimBySupply = ((maxFeeSharesRoom + 1n) * (eHold + va) - 1n) / (supply + vs);
          const maxClaim = maxClaimBySupply > UQTY_MAX - eHold ? UQTY_MAX - eHold : maxClaimBySupply;
          if (maxClaim < minClaimFor1Share) return;

          const claimSpan = maxClaim - minClaimFor1Share;
          const cappedSpan = claimSpan > (1n << 90n) ? (1n << 90n) : claimSpan;
          const claimAmount = clampModRange(claimOffsetRaw, minClaimFor1Share, minClaimFor1Share + cappedSpan);
          const maxOwedRoom = UQTY_MAX - eHold;
          const extraOwedCap = maxOwedRoom - claimAmount;
          const extraOwed = clampModRange(
            extraOwedRaw,
            0n,
            extraOwedCap > (1n << 85n) ? (1n << 85n) : extraOwedCap,
          );
          const owedFees = claimAmount + extraOwed;
          const eTotal = eHold + owedFees;

          // Cover 3 HWM regimes: post-drawdown (hwm > price), at-HWM, above-HWM (hwm < price)
          const curNum = eHold + va;
          const curDen = supply + vs;
          let hwmNum = curNum;
          let hwmDen = curDen;
          if (regime === 0) {
            if (curNum * hwmMult <= UQTY_MAX) {
              hwmNum = curNum * hwmMult;
            } else {
              hwmNum = UQTY_MAX;
              hwmDen = 1n;
            }
          } else if (regime === 2) {
            if (curDen * hwmMult <= UQTY_MAX) {
              hwmDen = curDen * hwmMult;
            } else {
              hwmNum = 1n;
              hwmDen = UQTY_MAX;
            }
          }

          const feesPre: FeeState = {
            owedFees,
            feeMgmtRem: 0n,
            lastFeeTimestamp: 1_700_000_000_000n,
            hwmNum,
            hwmDen,
          };

          const res = calcClaimFeeShares(eTotal, supply, va, vs, owedFees, claimAmount, feesPre);
          executed++;
          if (hwmNum * curDen > curNum * hwmDen) postDrawdownExecuted++;
          if (hwmNum * curDen < curNum * hwmDen) aboveHwmExecuted++;

          // Exact conservation & settlement bounds
          assert.ok(res.feeShares >= 1n);
          assert.ok(res.fSettled >= 1n && res.fSettled <= claimAmount);
          assert.equal(res.owedFeesNext, owedFees - res.fSettled);
          assert.equal(res.supplyNext, supply + res.feeShares);
          assert.equal(res.eHoldNext + res.owedFeesNext, eTotal);

          // ZERO DILUTION (even post-drawdown!): post-claim virtual share price >= pre-claim virtual share price
          const postPriceCross = (res.eHoldNext + va) * (supply + vs);
          const prePriceCross = (eHold + va) * (res.supplyNext + vs);
          assert.ok(postPriceCross >= prePriceCross);

          // HWM monotonicity & ratchet verification
          assert.ok(res.feesPost !== null && res.feesPost !== undefined);
          assert.ok(
            res.feesPost.hwmNum * hwmDen >= res.feesPost.hwmDen * hwmNum,
            "HWM regressed after ClaimFeeShares",
          );
          if (hwmNum * curDen < curNum * hwmDen) {
            // Above-HWM case MUST have ratcheted HWM up to exact post-claim virtual share price
            assert.equal(res.feesPost.hwmNum, res.eHoldNext + va);
            assert.equal(res.feesPost.hwmDen, res.supplyNext + vs);
          }

          // HWM ratchet prevents phantom dt=0 performance fee after ClaimFeeShares in ALL regimes
          const dt0Acc = accrueFees(
            eTotal,
            res.supplyNext,
            va,
            vs,
            { kind: "Healthy" },
            mkFeeSchedule(0n, 0n, 0n, MAX_PERF_BPS),
            res.feesPost,
            feesPre.lastFeeTimestamp,
          );
          assert.equal(dt0Acc.fPerf, 0n, "dt=0 phantom perf fee must be 0");
        },
      ),
      { seed: resolveFuzzSeed(0x5555_5555), numRuns: TRIALS },
    );

    assert.ok(executed > 0, "expected at least one calcClaimFeeShares run to execute");
    assert.ok(postDrawdownExecuted > 0, "expected post-drawdown calcClaimFeeShares coverage");
    assert.ok(aboveHwmExecuted > 0, "expected above-HWM calcClaimFeeShares coverage");
  });
});

// ----------------------------------------------------------------------------
// 3. calcPartialFill Monotonicity & Remainder Floor Invariants (500 runs)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: calcPartialFill monotonicity & remainder floor", () => {
  const TRIALS = 500;

  it(`verifies conservation, remainder floor, slippage bounds & fillNum monotonicity across ${TRIALS} runs`, () => {
    // Explicit extreme boundaries
    const boundaryFull = calcPartialFill(UQTY_MAX, UQTY_MAX, 1n, 1n, 0n);
    assert.equal(boundaryFull.filledOffered, UQTY_MAX);
    assert.equal(boundaryFull.remainderOffered, 0n);
    assert.equal(boundaryFull.settledMinimumOutput, UQTY_MAX);
    assert.equal(boundaryFull.remainderMinimumOutput, 0n);

    const boundaryZero = calcPartialFill(1n, 1n, 0n, 1n, UQTY_MAX);
    assert.equal(boundaryZero.filledOffered, 0n);
    assert.equal(boundaryZero.remainderOffered, 1n);
    assert.equal(boundaryZero.settledMinimumOutput, 0n);
    assert.equal(boundaryZero.remainderMinimumOutput, 1n);

    fc.assert(
      fc.property(
        fc.record({
          offered: arbLogBigInt(1n, 110),
          minimumOutput: arbLogBigInt(1n, 110),
          fillDen: arbLogBigInt(1n, 60),
          fillRawA: arbLogBigInt(0n, 60),
          fillRawB: arbLogBigInt(0n, 60),
          remMode: fc.constantFrom(0, 1, 2, 3),
          remRaw: arbLogBigInt(1n, 110),
        }),
        ({ offered, minimumOutput, fillDen, fillRawA, fillRawB, remMode, remRaw }) => {
          const fa = clampModRange(fillRawA, 0n, fillDen);
          const fb = clampModRange(fillRawB, 0n, fillDen);
          const fillNum1 = fa <= fb ? fa : fb;
          const fillNum2 = fa <= fb ? fb : fa;

          const minPartialRemainder =
            remMode === 0
              ? 0n
              : remMode === 1
                ? 1n
                : remMode === 2
                  ? clampModRange(remRaw, 1n, offered)
                  : offered + clampModRange(remRaw, 1n, (1n << 60n) - 1n);

          const r1 = calcPartialFill(offered, minimumOutput, fillNum1, fillDen, minPartialRemainder);
          const r2 = calcPartialFill(offered, minimumOutput, fillNum2, fillDen, minPartialRemainder);

          for (const r of [r1, r2]) {
            assert.equal(r.filledOffered + r.remainderOffered, offered);
            assert.ok(r.filledOffered >= 0n && r.filledOffered <= offered);
            assert.ok(r.remainderOffered >= 0n && r.remainderOffered <= offered);

            if (r.filledOffered === 0n) {
              assert.equal(r.settledMinimumOutput, 0n);
            } else {
              assert.ok(r.settledMinimumOutput >= 1n);
              assert.ok(r.settledMinimumOutput * offered >= minimumOutput * r.filledOffered);
            }

            if (r.remainderOffered === 0n) {
              assert.equal(r.remainderMinimumOutput, 0n);
            } else {
              const expectedFloor = minPartialRemainder > offered ? offered : minPartialRemainder;
              assert.ok(r.remainderOffered >= expectedFloor);
              const rawFloor = (minimumOutput * r.remainderOffered) / offered;
              const expectedRemMin = rawFloor < 1n ? 1n : rawFloor;
              assert.equal(r.remainderMinimumOutput, expectedRemMin);
              assert.ok(r.remainderMinimumOutput >= 1n);
            }
          }

          if (fillNum1 > 0n && fillNum1 < fillDen && offered > 1n) {
            assert.ok(r1.remainderOffered >= 1n);
            assert.ok(r1.filledOffered < offered);
            assert.ok(r1.remainderMinimumOutput >= 1n);
          }

          assert.ok(r1.filledOffered <= r2.filledOffered);
          assert.ok(r1.remainderOffered >= r2.remainderOffered);
        },
      ),
      { seed: resolveFuzzSeed(0x6666_6666), numRuns: TRIALS },
    );
  });
});

// ----------------------------------------------------------------------------
// 4. maxDeposit / maxMint / maxWithdraw / maxRedeem Soundness & Maximality (500 runs)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: maxDeposit / maxMint / maxWithdraw / maxRedeem soundness & maximality", () => {
  const TRIALS = 500;

  it(`verifies exact soundness and +1 maximality across ${TRIALS} random vaults`, () => {
    const arbBpsWithEdge = fc.oneof(
      { weight: 2, arbitrary: fc.constant(0n) },
      { weight: 1, arbitrary: fc.constant(MAX_ENTRY_EXIT_BPS) },
      { weight: 5, arbitrary: fc.bigInt({ min: 0n, max: MAX_ENTRY_EXIT_BPS }) },
    );

    fc.assert(
      fc.property(
        fc.record({
          va: fc.bigInt({ min: 1n, max: 1_000_000n }),
          vs: fc.bigInt({ min: 1n, max: 1_000_000n }),
          regime: fc.constantFrom("normal" as const, "zeroSupply" as const, "nearCeiling" as const),
          sRaw: arbLogBigInt(1n, 90),
          sCeilOffset: arbLogBigInt(0n, 40),
          zeroHoldWhenEmpty: fc.boolean(),
          eHoldRaw: arbLogBigInt(1n, 90),
          eHoldCeilOffset: arbLogBigInt(1n, 40),
          zeroOwed: fc.integer({ min: 0, max: 2 }).map((n) => n === 0),
          owedRaw: arbLogBigInt(0n, 80),
          idleMode: fc.constantFrom(0, 1, 2, 3),
          idleRaw: arbLogBigInt(0n, 95),
          idleCeilOffset: arbLogBigInt(0n, 40),
          entryBps: arbBpsWithEdge,
          exitBps: arbBpsWithEdge,
          forceFeeState: fc.boolean(),
          hasMgmt: fc.boolean(),
          mgmtBpsRaw: fc.bigInt({ min: 0n, max: MAX_MGMT_BPS }),
          hasPerf: fc.boolean(),
          perfBpsRaw: fc.bigInt({ min: 0n, max: MAX_PERF_BPS }),
          dtRaw: fc.bigInt({ min: 0n, max: MS_PER_YEAR }),
          feeMgmtRem: fc.bigInt({ min: 0n, max: MGMT_FEE_DENOM - 1n }),
          hwmNum: arbLogBigInt(1n, 90),
          hwmDen: arbLogBigInt(1n, 90),
          mbMode: fc.constantFrom(0, 1, 2, 3),
          mbDelta: arbLogBigInt(1n, 60),
          mbRaw: arbLogBigInt(0n, 95),
          ownerMode: fc.constantFrom(0, 1, 2),
          ownerRaw: arbLogBigInt(1n, 90),
          ownerOverDelta: arbLogBigInt(1n, 40),
        }),
        (p) => {
          const s =
            p.regime === "zeroSupply"
              ? 0n
              : p.regime === "nearCeiling"
                ? UQTY_MAX - p.sCeilOffset
                : p.sRaw;
          const eHold0 =
            s === 0n && p.zeroHoldWhenEmpty
              ? 0n
              : p.regime === "nearCeiling"
                ? UQTY_MAX - p.eHoldCeilOffset
                : p.eHoldRaw;
          const maxOwed = UQTY_MAX - eHold0;
          const owed0 =
            maxOwed === 0n || p.zeroOwed
              ? 0n
              : clampModRange(p.owedRaw, 0n, maxOwed > (1n << 80n) ? (1n << 80n) : maxOwed);
          const e0 = eHold0 + owed0;

          const idleAssets =
            p.idleMode === 0
              ? eHold0
              : p.idleMode === 1
                ? clampModRange(p.idleRaw, 0n, eHold0)
                : p.idleMode === 2
                  ? UQTY_MAX - p.idleCeilOffset
                  : p.idleRaw;

          const hasFeeState = p.entryBps > 0n || p.exitBps > 0n || p.forceFeeState;
          const mgmtBps = hasFeeState && p.hasMgmt ? p.mgmtBpsRaw : 0n;
          const perfBps = hasFeeState && p.hasPerf ? p.perfBpsRaw : 0n;
          const t0 = 1_700_000_000_000n;
          const tNow = t0 + (hasFeeState ? p.dtRaw : 0n);

          const feesIn: FeeState | null = hasFeeState
            ? {
                owedFees: owed0,
                feeMgmtRem: p.feeMgmtRem,
                lastFeeTimestamp: t0,
                hwmNum: p.hwmNum,
                hwmDen: p.hwmDen,
              }
            : null;

          const maxBacking: bigint | null =
            p.mbMode === 0
              ? null
              : p.mbMode === 1
                ? eHold0
                : p.mbMode === 2
                  ? eHold0 + p.mbDelta > UQTY_MAX
                    ? UQTY_MAX
                    : eHold0 + p.mbDelta
                  : p.mbRaw;

          const schedule = mkFeeSchedule(p.entryBps, p.exitBps, mgmtBps, perfBps);
          const terms = mkVaultTerms({
            virtualAssets: p.va,
            virtualShares: p.vs,
            maxBacking,
            fees: schedule,
          });
          const state = mkStateDatum({
            idleAssets,
            economicSupply: s,
            health: { kind: "Healthy" },
            fees: feesIn,
          });

          const ownerShares =
            s === 0n
              ? 0n
              : p.ownerMode === 0
                ? s
                : p.ownerMode === 1
                  ? clampModRange(p.ownerRaw, 1n, s)
                  : s + p.ownerOverDelta;

          // Compute post-accrual state (if accrual throws UQty overflow, all max* must return 0n)
          let acc: ReturnType<typeof accrueFees>;
          try {
            acc = accrueFees(e0, s, p.va, p.vs, state.health, schedule, feesIn, tNow);
          } catch {
            assert.equal(maxDeposit(terms, state, e0, tNow), 0n);
            assert.equal(maxMint(terms, state, e0, tNow), 0n);
            assert.equal(maxWithdraw(terms, state, e0, tNow, ownerShares), 0n);
            assert.equal(maxRedeem(terms, state, e0, tNow, ownerShares), 0n);
            return;
          }

          const e = acc.ePre;
          const owed = owedFeesOf(acc.feesPre);
          const feesPre = acc.feesPre;

          const isDepositValid = (g: bigint): boolean => {
            if (g < 1n || g > UQTY_MAX) return false;
            if (idleAssets + g > UQTY_MAX) return false;
            const q = quoteDeposit(e, s, p.va, p.vs, p.entryBps, g);
            if (q.net <= 0n || q.shares <= 0n) return false;
            const ePost = e + q.net;
            const sPost = s + q.shares;
            if (ePost > UQTY_MAX || sPost > UQTY_MAX) return false;
            if (owed + q.fee > UQTY_MAX) return false;
            if (maxBacking !== null && ePost > maxBacking) return false;
            if (s === 0n && feesPre !== null) {
              const triggersRatchet =
                (ePost + p.va) * feesPre.hwmDen > (sPost + p.vs) * feesPre.hwmNum;
              if (triggersRatchet && (ePost + p.va > UQTY_MAX || sPost + p.vs > UQTY_MAX)) {
                return false;
              }
            }
            return true;
          };

          const isMintValid = (m: bigint): boolean => {
            if (m < 1n || m > UQTY_MAX) return false;
            const q = quoteMint(e, s, p.va, p.vs, p.entryBps, m);
            if (q.gross <= 0n) return false;
            if (idleAssets + q.gross > UQTY_MAX) return false;
            const ePost = e + q.net;
            const sPost = s + m;
            if (ePost > UQTY_MAX || sPost > UQTY_MAX) return false;
            if (owed + q.fee > UQTY_MAX) return false;
            if (maxBacking !== null && ePost > maxBacking) return false;
            if (s === 0n && feesPre !== null) {
              const triggersRatchet =
                (ePost + p.va) * feesPre.hwmDen > (sPost + p.vs) * feesPre.hwmNum;
              if (triggersRatchet && (ePost + p.va > UQTY_MAX || sPost + p.vs > UQTY_MAX)) {
                return false;
              }
            }
            return true;
          };

          const isWithdrawValid = (w: bigint): boolean => {
            if (w < 1n || w > idleAssets || s <= 0n || e <= 0n || ownerShares <= 0n) return false;
            const q = quoteWithdraw(e, s, p.va, p.vs, p.exitBps, w);
            if (q.shares < 1n || q.shares > ownerShares || q.shares > s) return false;
            if (q.gross > e) return false;
            if (owed + q.fee > UQTY_MAX) return false;
            const ePost = e - q.gross;
            const sPost = s - q.shares;
            return ePost > 0n || (ePost === 0n && sPost === 0n);
          };

          const isRedeemValid = (r: bigint): boolean => {
            if (r < 1n || r > ownerShares || r > s || s <= 0n || e <= 0n || idleAssets <= 0n) {
              return false;
            }
            const q = quoteRedeem(e, s, p.va, p.vs, p.exitBps, r);
            if (q.gross <= 0n || q.net <= 0n || q.net > idleAssets) return false;
            if (q.gross > e) return false;
            if (owed + q.fee > UQTY_MAX) return false;
            const ePost = e - q.gross;
            const sPost = s - r;
            return ePost > 0n || (ePost === 0n && sPost === 0n);
          };

          const gMax = maxDeposit(terms, state, e0, tNow);
          const mMax = maxMint(terms, state, e0, tNow);
          const wMax = maxWithdraw(terms, state, e0, tNow, ownerShares);
          const rMax = maxRedeem(terms, state, e0, tNow, ownerShares);

          // (1) maxDeposit soundness & maximality
          assert.ok(gMax >= 0n && gMax <= UQTY_MAX);
          if (gMax > 0n) {
            assert.ok(isDepositValid(gMax), "maxDeposit soundness violated");
          }
          if (gMax < UQTY_MAX) {
            assert.equal(isDepositValid(gMax + 1n), false, "maxDeposit maximality violated");
          }

          // (2) maxMint soundness & maximality
          assert.ok(mMax >= 0n && mMax <= UQTY_MAX);
          if (mMax > 0n) {
            assert.ok(isMintValid(mMax), "maxMint soundness violated");
          }
          if (mMax < UQTY_MAX) {
            assert.equal(isMintValid(mMax + 1n), false, "maxMint maximality violated");
          }

          // (3) maxWithdraw soundness & maximality
          assert.ok(wMax >= 0n && wMax <= UQTY_MAX);
          if (wMax > 0n) {
            assert.ok(isWithdrawValid(wMax), "maxWithdraw soundness violated");
          }
          if (wMax < UQTY_MAX) {
            assert.equal(isWithdrawValid(wMax + 1n), false, "maxWithdraw maximality violated");
          }

          // (4) maxRedeem soundness & maximality
          assert.ok(rMax >= 0n && rMax <= ownerShares && rMax <= s);
          if (rMax > 0n) {
            assert.ok(isRedeemValid(rMax), "maxRedeem soundness violated");
          }
          if (rMax < UQTY_MAX && rMax < ownerShares && rMax < s) {
            assert.equal(isRedeemValid(rMax + 1n), false, "maxRedeem maximality violated");
          }
        },
      ),
      { seed: resolveFuzzSeed(0x9999_1111), numRuns: TRIALS },
    );
  });

  it("enforces zero-limit behavior under pause, Insolvent/Impaired/Closing, mode-disabled, epoch-sealed & circuit-breaker", () => {
    const tNow = 1_700_000_000_000n;
    const baseTerms = mkVaultTerms({
      virtualAssets: 1n,
      virtualShares: 1n,
      maxBacking: null,
      fees: mkFeeSchedule(100n, 200n, 0n, 0n),
    });
    const baseFees: FeeState = {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: tNow,
      hwmNum: 1n,
      hwmDen: 1n,
    };
    const baseState = mkStateDatum({
      idleAssets: 1_000_000n,
      economicSupply: 1_000_000n,
      fees: baseFees,
    });
    const e0 = 1_000_000n;
    const ownerShares = 500_000n;

    // Baseline all > 0
    assert.ok(maxDeposit(baseTerms, baseState, e0, tNow) > 0n);
    assert.ok(maxMint(baseTerms, baseState, e0, tNow) > 0n);
    assert.ok(maxWithdraw(baseTerms, baseState, e0, tNow, ownerShares) > 0n);
    assert.ok(maxRedeem(baseTerms, baseState, e0, tNow, ownerShares) > 0n);

    // Paused ENTRY vs EXIT vs expired pause auto-clear
    const pausedEntry = { ...baseState, pause: { flags: PAUSE_ENTRY, expiresAt: tNow + 1n } };
    assert.equal(maxDeposit(baseTerms, pausedEntry, e0, tNow), 0n);
    assert.equal(maxMint(baseTerms, pausedEntry, e0, tNow), 0n);
    assert.ok(maxWithdraw(baseTerms, pausedEntry, e0, tNow, ownerShares) > 0n);
    assert.ok(maxRedeem(baseTerms, pausedEntry, e0, tNow, ownerShares) > 0n);

    // Auto-clear at tNow === expiresAt
    assert.ok(maxDeposit(baseTerms, pausedEntry, e0, tNow + 1n) > 0n);
    assert.ok(maxMint(baseTerms, pausedEntry, e0, tNow + 1n) > 0n);

    const pausedExit = { ...baseState, pause: { flags: PAUSE_EXIT, expiresAt: tNow + 100n } };
    assert.ok(maxDeposit(baseTerms, pausedExit, e0, tNow) > 0n);
    assert.ok(maxMint(baseTerms, pausedExit, e0, tNow) > 0n);
    assert.equal(maxWithdraw(baseTerms, pausedExit, e0, tNow, ownerShares), 0n);
    assert.equal(maxRedeem(baseTerms, pausedExit, e0, tNow, ownerShares), 0n);

    // Insolvent & Closing(_, true): all 4 return 0n
    for (const health of [
      { kind: "Insolvent" as const },
      { kind: "Closing" as const, closeAfter: tNow, insolvent: true },
    ]) {
      const st = { ...baseState, health };
      assert.equal(maxDeposit(baseTerms, st, e0, tNow), 0n);
      assert.equal(maxMint(baseTerms, st, e0, tNow), 0n);
      assert.equal(maxWithdraw(baseTerms, st, e0, tNow, ownerShares), 0n);
      assert.equal(maxRedeem(baseTerms, st, e0, tNow, ownerShares), 0n);
    }

    // Impaired & Closing(_, false): entry 0n, exit > 0n (and Closing(_, false) waives exitBps!)
    const impaired = { ...baseState, health: { kind: "Impaired" as const } };
    assert.equal(maxDeposit(baseTerms, impaired, e0, tNow), 0n);
    assert.equal(maxMint(baseTerms, impaired, e0, tNow), 0n);
    assert.ok(maxWithdraw(baseTerms, impaired, e0, tNow, ownerShares) > 0n);

    const closingSolvent = {
      ...baseState,
      health: { kind: "Closing" as const, closeAfter: tNow + 1_000n, insolvent: false },
    };
    assert.equal(maxDeposit(baseTerms, closingSolvent, e0, tNow), 0n);
    assert.equal(maxMint(baseTerms, closingSolvent, e0, tNow), 0n);
    // With 0 effective exit fee on Closing(_, false), maxWithdraw > Healthy maxWithdraw (200 bps fee)
    assert.ok(
      maxWithdraw(baseTerms, closingSolvent, e0, tNow, ownerShares) >
        maxWithdraw(baseTerms, baseState, e0, tNow, ownerShares),
    );

    // Mode-disabled: async-only disables all sync limits
    const asyncOnlyTerms = { ...baseTerms, executionModes: MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT };
    assert.equal(maxDeposit(asyncOnlyTerms, baseState, e0, tNow), 0n);
    assert.equal(maxMint(asyncOnlyTerms, baseState, e0, tNow), 0n);
    assert.equal(maxWithdraw(asyncOnlyTerms, baseState, e0, tNow, ownerShares), 0n);
    assert.equal(maxRedeem(asyncOnlyTerms, baseState, e0, tNow, ownerShares), 0n);

    // Zero ownerShares disables withdraw/redeem
    assert.equal(maxWithdraw(baseTerms, baseState, e0, tNow, 0n), 0n);
    assert.equal(maxRedeem(baseTerms, baseState, e0, tNow, 0n), 0n);

    // Non-open epoch disables all sync limits
    const sealedEpoch = { ...baseState, epoch: { ...initialEpochState(), phase: "EpochSealed" as const } };
    assert.equal(maxDeposit(baseTerms, sealedEpoch, e0, tNow), 0n);
    assert.equal(maxMint(baseTerms, sealedEpoch, e0, tNow), 0n);
    assert.equal(maxWithdraw(baseTerms, sealedEpoch, e0, tNow, ownerShares), 0n);
    assert.equal(maxRedeem(baseTerms, sealedEpoch, e0, tNow, ownerShares), 0n);

    // Tripped ManagedVault circuit breaker disables all sync limits
    const managedTerms = mkVaultTerms({
      virtualAssets: 1n,
      virtualShares: 1n,
      maxBacking: null,
      fees: mkFeeSchedule(0n, 0n, 0n, 0n),
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: "22".repeat(28),
        maxValuationAgeMs: 60_000n,
        maxNavDeviationBps: 500n, // 5%
        allowedAdapters: [],
      },
    });
    const managedState = mkStateDatum({
      idleAssets: 1_000_000n,
      economicSupply: 1_000_000n,
      managed: {
        strategyNonce: 1n,
        deployedValue: 0n,
        liabilities: 0n,
        navAnchorNum: 1_000_001n,
        navAnchorDen: 1_000_001n,
        positionSlots: [],
      },
    });
    // 20% NAV jump trips 5% circuit breaker
    assert.equal(maxDeposit(managedTerms, managedState, 1_200_000n, tNow), 0n);
    assert.equal(maxMint(managedTerms, managedState, 1_200_000n, tNow), 0n);
    assert.equal(maxWithdraw(managedTerms, managedState, 1_200_000n, tNow, ownerShares), 0n);
    assert.equal(maxRedeem(managedTerms, managedState, 1_200_000n, tNow, ownerShares), 0n);
  });
});

// ----------------------------------------------------------------------------
// 5. calcWipeoutRedeem & maxWipeoutRedeem Invariants (500 runs)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: calcWipeoutRedeem & maxWipeoutRedeem invariants", () => {
  const TRIALS = 500;

  it(`verifies sequential conservation, Closing(_, false) owedFees preservation, split-vs-combine no-arbitrage & maxWipeoutRedeem bounds (${TRIALS} runs)`, () => {
    fc.assert(
      fc.property(
        fc.record({
          idle0: arbLogBigInt(0n, 100),
          supply0: arbLogBigInt(1n, 100),
          owedFees: fc.oneof(
            { weight: 1, arbitrary: fc.constant(0n) },
            { weight: 2, arbitrary: arbLogBigInt(0n, 100) },
          ),
          closeAfter: fc.bigInt({ min: 1_000n, max: 2_000_000_000_000n }),
          mode: fc.constantFrom(0, 1, 2),
          chunkDraws: fc.array(arbLogBigInt(1n, 100), { minLength: 1, maxLength: 8 }),
          totalChunkRaw: arbLogBigInt(2n, 100),
          s1Raw: arbLogBigInt(1n, 100),
          va: fc.bigInt({ min: 1n, max: 1_000_000n }),
          vs: fc.bigInt({ min: 1n, max: 1_000_000n }),
          ownerShares: fc.oneof(
            { weight: 1, arbitrary: fc.constant(0n) },
            { weight: 4, arbitrary: arbLogBigInt(1n, 100) },
          ),
        }),
        ({ idle0, supply0, owedFees, closeAfter, mode, chunkDraws, totalChunkRaw, s1Raw, va, vs, ownerShares }) => {
          const health: HealthState =
            mode === 0
              ? { kind: "Insolvent" }
              : mode === 1
                ? { kind: "Closing", closeAfter, insolvent: true }
                : { kind: "Closing", closeAfter, insolvent: false };

          const expectedInsolventMode = mode !== 2;
          const expectedDistributable = expectedInsolventMode
            ? idle0
            : idle0 > owedFees
              ? idle0 - owedFees
              : 0n;
          const expectedReservedOwed = expectedInsolventMode
            ? 0n
            : idle0 > owedFees
              ? owedFees
              : idle0;

          // (a) Sequential wipeout conservation across k chunks summing to supply0
          let remSupply = supply0;
          let curIdle = idle0;
          let totalPaid = 0n;

          for (let step = 0; step < chunkDraws.length && remSupply > 0n; step++) {
            const isLast = step === chunkDraws.length - 1 || remSupply === 1n;
            const burnShares = isLast
              ? remSupply
              : clampModRange(chunkDraws[step]!, 1n, remSupply - 1n);
            const res = calcWipeoutRedeem(curIdle, remSupply, owedFees, health, burnShares);

            assert.equal(res.isInsolventMode, expectedInsolventMode);
            assert.ok(res.assetsOut >= 0n && res.assetsOut <= curIdle);
            curIdle -= res.assetsOut;
            remSupply -= burnShares;
            totalPaid += res.assetsOut;

            // Solvent Closing(_, false) must strictly preserve owedFees at EVERY step
            if (!expectedInsolventMode) {
              assert.ok(
                curIdle >= expectedReservedOwed,
                "Closing(_, false) encroached on owedFees",
              );
            }
          }

          assert.equal(remSupply, 0n);
          assert.equal(totalPaid, expectedDistributable);
          assert.equal(curIdle, expectedReservedOwed);

          // (b) Split-vs-combine no-arbitrage: wipeout(s1) + wipeout(s2) <= wipeout(s1 + s2)
          if (supply0 >= 2n) {
            const totalChunk = clampModRange(totalChunkRaw, 2n, supply0);
            const s1 = clampModRange(s1Raw, 1n, totalChunk - 1n);
            const s2 = totalChunk - s1;

            const combined = calcWipeoutRedeem(idle0, supply0, owedFees, health, s1 + s2);
            const same1 = calcWipeoutRedeem(idle0, supply0, owedFees, health, s1);
            const same2 = calcWipeoutRedeem(idle0, supply0, owedFees, health, s2);
            const seq2 = calcWipeoutRedeem(
              idle0 - same1.assetsOut,
              supply0 - s1,
              owedFees,
              health,
              s2,
            );

            assert.ok(same1.assetsOut + same2.assetsOut <= combined.assetsOut);
            assert.ok(same1.assetsOut + seq2.assetsOut <= combined.assetsOut);
          }

          // (c) maxWipeoutRedeem exact bounds
          const terms = mkVaultTerms({
            virtualAssets: va,
            virtualShares: vs,
            maxBacking: null,
            fees: mkFeeSchedule(0n, 0n, 0n, 0n),
          });
          const fees: FeeState = {
            owedFees,
            feeMgmtRem: 0n,
            lastFeeTimestamp: 0n,
            hwmNum: 1n,
            hwmDen: 1n,
          };
          const expectedCap = ownerShares < supply0 ? ownerShares : supply0;

          // Healthy & Impaired must always return 0n
          for (const hDisallowed of [{ kind: "Healthy" as const }, { kind: "Impaired" as const }]) {
            const stDis = mkStateDatum({
              idleAssets: idle0,
              economicSupply: supply0,
              health: hDisallowed,
              fees,
            });
            assert.equal(maxWipeoutRedeem(terms, stDis, idle0, closeAfter, ownerShares), 0n);
          }

          const st = mkStateDatum({
            idleAssets: idle0,
            economicSupply: supply0,
            health,
            fees,
          });

          if (expectedInsolventMode) {
            assert.equal(maxWipeoutRedeem(terms, st, idle0, closeAfter - 1n, ownerShares), expectedCap);
            assert.equal(maxWipeoutRedeem(terms, st, idle0, closeAfter, ownerShares), expectedCap);
          } else {
            // Solvent Closing(closeAfter, false): before closeAfter -> always 0n
            assert.equal(maxWipeoutRedeem(terms, st, idle0, closeAfter - 1n, ownerShares), 0n);
            // At/after closeAfter: eligible iff eHold0 <= 0 OR quoteRedeem(..., supply0).net === 0n
            const eHold0 = idle0 - owedFees;
            const isDustOrZero =
              eHold0 <= 0n || quoteRedeem(eHold0, supply0, va, vs, 0n, supply0).net === 0n;
            assert.equal(
              maxWipeoutRedeem(terms, st, idle0, closeAfter, ownerShares),
              isDustOrZero ? expectedCap : 0n,
            );
          }

          // Sequence saturation or non-open epoch -> 0n
          assert.equal(
            maxWipeoutRedeem(terms, { ...st, sequence: UQTY_MAX }, idle0, closeAfter, ownerShares),
            0n,
          );
          assert.equal(
            maxWipeoutRedeem(
              terms,
              { ...st, epoch: { ...initialEpochState(), phase: "EpochReady" } },
              idle0,
              closeAfter,
              ownerShares,
            ),
            0n,
          );
        },
      ),
      { seed: resolveFuzzSeed(0x9999_2222), numRuns: TRIALS },
    );
  });
});

// ----------------------------------------------------------------------------
// 6. navWithinCircuitBreaker & evalPause Invariants (500 runs)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: navWithinCircuitBreaker & evalPause invariants", () => {
  const TRIALS = 500;

  it(`verifies navWithinCircuitBreaker exact bps boundaries and evalPause auto-clear idempotency (${TRIALS} runs)`, () => {
    const allFlagsMask = PAUSE_ENTRY | PAUSE_EXIT | PAUSE_STRATEGY | PAUSE_ASYNC_REQUEST;

    fc.assert(
      fc.property(
        fc.record({
          supply: arbLogBigInt(1n, 80),
          va: fc.bigInt({ min: 1n, max: 1_000_000n }),
          vs: fc.bigInt({ min: 1n, max: 1_000_000n }),
          bps: fc.bigInt({ min: 1n, max: MAX_NAV_DEV_BPS }),
          anchorOffset: fc.bigInt({ min: 1n, max: 1_000_000_000n }),
          randE: arbLogBigInt(0n, 90),
          randNum: arbLogBigInt(1n, 90),
          randDen: arbLogBigInt(1n, 90),
          widerBpsRaw: fc.bigInt({ min: 1n, max: MAX_NAV_DEV_BPS }),
          flags: fc.integer({ min: 1, max: allFlagsMask }),
          expiresAt: fc.bigInt({ min: 1n, max: POSIX_MS_MAX - 1_000_000n }),
          nullTime: fc.oneof(fc.constant(null), fc.bigInt({ min: 0n, max: POSIX_MS_MAX })),
          exactBoundaryBefore: fc.boolean(),
          beforeRaw: fc.bigInt({ min: 0n, max: POSIX_MS_MAX }),
          exactBoundaryAfter: fc.boolean(),
          afterOffset: fc.bigInt({ min: 0n, max: 1_000_000n }),
        }),
        (p) => {
          // --- (a) navWithinCircuitBreaker ---
          const anchorNum = p.va + p.anchorOffset;
          const anchorDen = 1n;
          const rhs = (p.supply + p.vs) * anchorNum;
          const maxDiff = (rhs * p.bps) / BPS_DENOM;

          // Exact upside boundary: diff == maxDiff passes; diff == maxDiff + 1 fails
          const eUpPass = rhs + maxDiff - p.va;
          const eUpFail = eUpPass + 1n;
          assert.equal(
            navWithinCircuitBreaker(eUpPass, p.supply, p.va, p.vs, anchorNum, anchorDen, p.bps),
            true,
          );
          assert.equal(
            navWithinCircuitBreaker(eUpFail, p.supply, p.va, p.vs, anchorNum, anchorDen, p.bps),
            false,
          );

          // Exact downside boundary (when rhs - maxDiff - 1 >= va)
          if (rhs > maxDiff + p.va) {
            const eDownPass = rhs - maxDiff - p.va;
            assert.equal(
              navWithinCircuitBreaker(eDownPass, p.supply, p.va, p.vs, anchorNum, anchorDen, p.bps),
              true,
            );
            if (eDownPass >= 1n) {
              const eDownFail = eDownPass - 1n;
              assert.equal(
                navWithinCircuitBreaker(eDownFail, p.supply, p.va, p.vs, anchorNum, anchorDen, p.bps),
                false,
              );
            }
          }

          // General random anchorDen & eHold0 check + monotonicity in bps + disable rules
          const lhsR = (p.randE + p.va) * p.randDen;
          const rhsR = (p.supply + p.vs) * p.randNum;
          const diffR = lhsR >= rhsR ? lhsR - rhsR : rhsR - lhsR;
          const expectedPass = diffR * BPS_DENOM <= rhsR * p.bps;
          const actualPass = navWithinCircuitBreaker(
            p.randE,
            p.supply,
            p.va,
            p.vs,
            p.randNum,
            p.randDen,
            p.bps,
          );
          assert.equal(actualPass, expectedPass);

          // Monotonicity in maxNavDeviationBps
          if (actualPass && p.bps < MAX_NAV_DEV_BPS) {
            const widerBps = clampModRange(p.widerBpsRaw, p.bps, MAX_NAV_DEV_BPS);
            assert.equal(
              navWithinCircuitBreaker(p.randE, p.supply, p.va, p.vs, p.randNum, p.randDen, widerBps),
              true,
            );
          }

          // Zero deviation always passes; bps === 0n or supply === 0n always passes
          assert.equal(
            navWithinCircuitBreaker(p.randE, p.supply, p.va, p.vs, p.randE + p.va, p.supply + p.vs, p.bps),
            true,
          );
          assert.equal(
            navWithinCircuitBreaker(p.randE, p.supply, p.va, p.vs, p.randNum, p.randDen, 0n),
            true,
          );
          assert.equal(
            navWithinCircuitBreaker(p.randE, 0n, p.va, p.vs, p.randNum, p.randDen, p.bps),
            true,
          );

          // --- (b) evalPause ---
          const pause: PauseState = { flags: p.flags, expiresAt: p.expiresAt };

          // Null pause always yields 0 / null
          const nullRes = evalPause(null, p.nullTime);
          assert.equal(nullRes.effectiveFlags, 0);
          assert.equal(nullRes.pauseNext, null);

          // Finite txLower === null keeps pause active
          const noTime = evalPause(pause, null);
          assert.equal(noTime.effectiveFlags, p.flags);
          assert.deepEqual(noTime.pauseNext, pause);

          // Strictly before expiry (including exact boundary expiresAt - 1n) keeps pause active & idempotent
          const beforeT = p.exactBoundaryBefore
            ? p.expiresAt - 1n
            : clampModRange(p.beforeRaw, 0n, p.expiresAt - 1n);
          const active = evalPause(pause, beforeT);
          assert.equal(active.effectiveFlags, p.flags);
          assert.deepEqual(active.pauseNext, pause);
          const activeAgain = evalPause(active.pauseNext, beforeT);
          assert.deepEqual(activeAgain, active);

          // At or after expiry (exact boundary expiresAt and random future) auto-clears & is idempotent
          const afterT = p.exactBoundaryAfter ? p.expiresAt : p.expiresAt + p.afterOffset;
          const cleared = evalPause(pause, afterT);
          assert.equal(cleared.effectiveFlags, 0);
          assert.equal(cleared.pauseNext, null);

          // Idempotency after auto-clear (even if queried with an earlier timestamp or null!)
          assert.deepEqual(evalPause(cleared.pauseNext, afterT), { effectiveFlags: 0, pauseNext: null });
          assert.deepEqual(evalPause(cleared.pauseNext, beforeT), { effectiveFlags: 0, pauseNext: null });
          assert.deepEqual(evalPause(cleared.pauseNext, null), { effectiveFlags: 0, pauseNext: null });
        },
      ),
      { seed: resolveFuzzSeed(0x9999_3333), numRuns: TRIALS },
    );
  });
});

// ----------------------------------------------------------------------------
// 7. PlutusData CBOR Round-Trip, Determinism & compareOutRef Total Order (500 runs)
// ----------------------------------------------------------------------------

const PLUTUS_INT_BOUNDARIES: readonly bigint[] = [
  0n,
  1n,
  -1n,
  23n,
  24n,
  -24n,
  -25n,
  255n,
  256n,
  65535n,
  65536n,
  (1n << 32n) - 1n,
  1n << 32n,
  (1n << 63n) - 1n,
  -(1n << 63n),
  (1n << 64n) - 1n,
  1n << 64n,
  -(1n << 64n),
  -(1n << 64n) - 1n,
  UQTY_MAX,
  SQTY_MIN,
  // > 64-byte chunked bignums (#6.2 and #6.3)
  1n << 520n,
  (1n << 600n) - 1n,
  -(1n << 520n),
  -((1n << 600n) + 12_345n),
];

const arbPlutusInt: fc.Arbitrary<bigint> = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom(...PLUTUS_INT_BOUNDARIES) },
  { weight: 2, arbitrary: fc.bigInt({ min: SQTY_MIN, max: SQTY_MAX }) },
  {
    weight: 2,
    arbitrary: fc.tuple(arbLogBigInt(0n, 128), fc.boolean()).map(([mag, neg]) => {
      const clamped = mag > UQTY_MAX ? UQTY_MAX : mag;
      return neg ? -clamped : clamped;
    }),
  },
);

const BYTES_BOUNDARY_LENS = [0, 1, 23, 24, 28, 32, 63, 64, 65, 127, 128, 129, 200] as const;

const arbPlutusBytes: fc.Arbitrary<Uint8Array> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.oneof(
      ...BYTES_BOUNDARY_LENS.map((len) => fc.uint8Array({ minLength: len, maxLength: len })),
    ),
  },
  { weight: 3, arbitrary: fc.uint8Array({ minLength: 0, maxLength: 200 }) },
);

const arbConstrTag: fc.Arbitrary<number> = fc.oneof(
  fc.integer({ min: 0, max: 6 }), // #6.121 .. #6.127
  fc.integer({ min: 7, max: 127 }), // #6.1280 .. #6.1400
  fc.integer({ min: 128, max: 1000 }), // #6.102([t, [...]])
);

const plutusDepthId = fc.createDepthIdentifier();

const { data: arbPlutusData, constr: arbPlutusConstr } = fc.letrec<{
  readonly data: PlutusData;
  readonly leaf: PlutusData;
  readonly constr: PlutusData;
  readonly list: PlutusData;
  readonly map: PlutusData;
}>((tie) => ({
  leaf: fc.oneof(
    arbPlutusInt.map((value): PlutusData => ({ kind: "int", value })),
    arbPlutusBytes.map((value): PlutusData => ({ kind: "bytes", value })),
  ),
  constr: fc.record(
    {
      kind: fc.constant("constr" as const),
      tag: arbConstrTag,
      fields: fc.array(tie("data"), { maxLength: 4, depthIdentifier: plutusDepthId }),
    },
    { noNullPrototype: true },
  ),
  list: fc.record(
    {
      kind: fc.constant("list" as const),
      items: fc.array(tie("data"), { maxLength: 4, depthIdentifier: plutusDepthId }),
    },
    { noNullPrototype: true },
  ),
  map: fc.record(
    {
      kind: fc.constant("map" as const),
      entries: fc.array(fc.tuple(tie("data"), tie("data")), {
        maxLength: 3,
        depthIdentifier: plutusDepthId,
      }),
    },
    { noNullPrototype: true },
  ),
  data: fc.oneof(
    { maxDepth: 4, depthSize: "small", depthIdentifier: plutusDepthId, withCrossShrink: true },
    tie("leaf"),
    tie("constr"),
    tie("list"),
    tie("map"),
  ),
}));

const SHARED_TX_POOL: readonly string[] = Array.from({ length: 12 }, (_, idx) =>
  `${((idx * 17 + 1) & 0xff).toString(16).padStart(2, "0")}${"a5".repeat(30)}${((idx * 29 + 3) & 0xff).toString(16).padStart(2, "0")}`,
);

function applyHexCaseMask(hex: string, upperMask: bigint): string {
  let out = "";
  for (let i = 0; i < hex.length; i++) {
    const ch = hex[i]!;
    out += ((upperMask >> BigInt(i)) & 1n) === 1n ? ch.toUpperCase() : ch;
  }
  return out;
}

const arbOutRef: fc.Arbitrary<OutputReference> = fc
  .record({
    baseTxId: fc.oneof(
      { weight: 35, arbitrary: fc.constantFrom(...SHARED_TX_POOL) },
      { weight: 65, arbitrary: fc.uint8Array({ minLength: 32, maxLength: 32 }).map(bytesToHex) },
    ),
    mixCase: fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
    caseMask: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
    outputIndex: fc.oneof(
      { weight: 1, arbitrary: fc.integer({ min: 0, max: 3 }) },
      {
        weight: 1,
        arbitrary: fc.integer({ min: Number.MAX_SAFE_INTEGER - 3, max: Number.MAX_SAFE_INTEGER }),
      },
      { weight: 4, arbitrary: fc.integer({ min: 0, max: 50_000 }) },
    ),
  })
  .map(({ baseTxId, mixCase, caseMask, outputIndex }) => ({
    transactionId: mixCase ? applyHexCaseMask(baseTxId, caseMask) : baseTxId,
    outputIndex,
  }));

describe("@cvs/core fuzz: PlutusData CBOR round-trip & compareOutRef total order", () => {
  const TRIALS = 500;

  it(`round-trips ${TRIALS} random nested PlutusData trees + int64 & >64B chunked bignum boundaries`, () => {
    // Explicit int64 & >64-byte chunked bignum (#6.2 / #6.3) round-trip vectors
    const explicitInts: readonly bigint[] = [
      (1n << 63n) - 1n,
      -(1n << 63n),
      (1n << 64n) - 1n,
      1n << 64n,
      -(1n << 64n),
      -(1n << 64n) - 1n,
      1n << 520n, // 66-byte unsigned bignum -> #6.2 + 0x5f chunked bytes
      (1n << 600n) - 1n, // 75-byte unsigned bignum
      -(1n << 520n), // 66-byte negative bignum -> #6.3 + 0x5f chunked bytes
      -((1n << 600n) + 12_345n),
    ];
    for (const v of explicitInts) {
      const pd: PlutusData = { kind: "int", value: v };
      const enc = encodePlutusData(pd);
      const dec = decodePlutusData(enc);
      assert.deepEqual(dec, pd, `explicit int round-trip failed for ${v}`);
      assert.deepEqual(encodePlutusData(dec), enc);
      if (v >= 1n << 512n) {
        assert.equal(enc[0], 0xc2, "expected #6.2 unsigned bignum tag");
        assert.equal(enc[1], 0x5f, "expected indefinite chunked bytes for >64B bignum");
      } else if (v <= -(1n << 512n)) {
        assert.equal(enc[0], 0xc3, "expected #6.3 negative bignum tag");
        assert.equal(enc[1], 0x5f, "expected indefinite chunked bytes for >64B negative bignum");
      }
    }

    const arbRootPlutusData = fc.oneof(
      { weight: 1, arbitrary: arbPlutusConstr },
      { weight: 4, arbitrary: arbPlutusData },
    );

    fc.assert(
      fc.property(arbRootPlutusData, (pd) => {
        const enc1 = encodePlutusData(pd);
        const dec1 = decodePlutusData(enc1);
        const enc2 = encodePlutusData(dec1);

        assert.deepEqual(dec1, pd);
        assert.deepEqual(enc2, enc1, "canonical re-encode byte mismatch");

        const encDef = encodePlutusData(pd, { definiteArrays: true });
        const decDef = decodePlutusData(encDef);
        assert.deepEqual(decDef, pd, "definiteArrays decode mismatch");
        assert.deepEqual(encodePlutusData(decDef), enc1, "canonicalization mismatch");
      }),
      { seed: resolveFuzzSeed(0x7777_7777), numRuns: TRIALS },
    );
  });

  it(`verifies compareOutRef defines a strict total order across ${TRIALS} triples + MAX_SAFE_INTEGER & mixed-case hex`, () => {
    // Explicit MAX_SAFE_INTEGER and mixed-case hex boundary checks
    const lowerTx = "0123456789abcdef".repeat(4);
    const mixedTx = "0123456789AbCdEf".repeat(4);
    const upperTx = "0123456789ABCDEF".repeat(4);
    assert.equal(
      compareOutRef(
        { transactionId: lowerTx, outputIndex: Number.MAX_SAFE_INTEGER },
        { transactionId: mixedTx, outputIndex: Number.MAX_SAFE_INTEGER },
      ),
      0,
    );
    assert.equal(
      compareOutRef(
        { transactionId: upperTx, outputIndex: Number.MAX_SAFE_INTEGER },
        { transactionId: lowerTx, outputIndex: Number.MAX_SAFE_INTEGER },
      ),
      0,
    );
    assert.ok(
      compareOutRef(
        { transactionId: mixedTx, outputIndex: Number.MAX_SAFE_INTEGER - 1 },
        { transactionId: lowerTx, outputIndex: Number.MAX_SAFE_INTEGER },
      ) < 0,
    );
    assert.ok(
      compareOutRef(
        { transactionId: lowerTx, outputIndex: 0 },
        { transactionId: upperTx, outputIndex: Number.MAX_SAFE_INTEGER },
      ) < 0,
    );

    fc.assert(
      fc.property(
        arbOutRef,
        arbOutRef,
        arbOutRef,
        fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
        (a, bRaw, c, cloneAIntoB) => {
          const b = cloneAIntoB ? { ...a } : bRaw;

          assert.equal(compareOutRef(a, a), 0);
          assert.equal(compareOutRef(b, b), 0);
          assert.equal(compareOutRef(c, c), 0);

          const sgn = (x: number): number => (x < 0 ? -1 : x > 0 ? 1 : 0);
          const negSgn = (x: number): number => (x < 0 ? 1 : x > 0 ? -1 : 0);
          const ab = compareOutRef(a, b);
          const ba = compareOutRef(b, a);
          assert.equal(sgn(ab), negSgn(ba));

          const bc = compareOutRef(b, c);
          const cb = compareOutRef(c, b);
          assert.equal(sgn(bc), negSgn(cb));

          const ac = compareOutRef(a, c);
          const ca = compareOutRef(c, a);
          assert.equal(sgn(ac), negSgn(ca));

          const sameAB =
            a.transactionId.toLowerCase() === b.transactionId.toLowerCase() &&
            a.outputIndex === b.outputIndex;
          assert.equal(ab === 0, sameAB);

          const triple = [a, b, c].sort(compareOutRef);
          const x = triple[0]!;
          const y = triple[1]!;
          const z = triple[2]!;
          const xy = compareOutRef(x, y);
          const yz = compareOutRef(y, z);
          const xz = compareOutRef(x, z);
          assert.ok(xy <= 0 && yz <= 0 && xz <= 0);
          if (xy < 0 || yz < 0) {
            assert.ok(xz < 0, "strict transitivity violated");
          } else {
            assert.equal(xz, 0, "equivalence transitivity violated");
          }
        },
      ),
      { seed: resolveFuzzSeed(0x8888_8888), numRuns: TRIALS },
    );
  });
});

// ----------------------------------------------------------------------------
// 8. Negative / Hostile CBOR Decode Fuzzer (500 runs per vector class)
// ----------------------------------------------------------------------------

const BAD_CBOR_TAGS: readonly Uint8Array[] = [
  new Uint8Array([0xc0, 0x00]), // #6.0
  new Uint8Array([0xc1, 0x00]), // #6.1
  new Uint8Array([0xd8, 0x32, 0x00]), // #6.50
  new Uint8Array([0xd9, 0x03, 0xe7, 0x80]), // #6.999
  new Uint8Array([0xd9, 0x05, 0x79, 0x80]), // #6.1401
];

const arbHostileCbor: fc.Arbitrary<Uint8Array> = fc.oneof(
  // Unsupported major type 3 (text string) or 7 (float/simple)
  fc.boolean().map((isText) => new Uint8Array([isText ? 0x61 : 0xf4, 0x61])),
  // Unsupported CBOR tag (#6.0, #6.1, #6.50, #6.999, #6.1401)
  fc.constantFrom(...BAD_CBOR_TAGS),
  // Unsupported additional info 28, 29, or 30
  fc
    .tuple(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 28, max: 30 }))
    .map(([major, ai]) => new Uint8Array([(major << 5) | ai, 0x00, 0x00])),
  // Declared container length grossly exceeding remaining bytes (anti-OOM check)
  fc
    .constantFrom(2, 4, 5)
    .map((major) => new Uint8Array([(major << 5) | 26, 0x7f, 0xff, 0xff, 0xff, 0x00])),
  // Definite byte string > 64 bytes (violates PlutusData 64B chunk bound)
  fc
    .uint8Array({ minLength: 65, maxLength: 128 })
    .map((payload) => concatBytes([new Uint8Array([0x58, payload.length]), payload])),
  // #6.121 Constr followed by non-array (e.g. int 0)
  fc.constant(new Uint8Array([0xd8, 0x79, 0x00])),
);

describe("@cvs/core fuzz: negative / hostile decodePlutusData resilience", () => {
  const TRIALS = 500;

  it(`survives ${TRIALS} random byte buffers with zero hangs, zero stack overflows & valid round-trip if accepted`, () => {
    let rejected = 0;

    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), (buf) => {
        try {
          const decoded = decodePlutusData(buf);
          // Any accidentally-valid random buffer must still re-encode cleanly without crashing
          const reencoded = encodePlutusData(decoded);
          assert.deepEqual(decodePlutusData(reencoded), decoded);
        } catch (err) {
          rejected++;
          assert.ok(
            err instanceof Error && !(err instanceof RangeError),
            `unexpected non-Error or RangeError: ${err instanceof Error ? err.name : typeof err}`,
          );
        }
      }),
      { seed: resolveFuzzSeed(0xdead_beef), numRuns: TRIALS },
    );

    assert.ok(rejected > 0, "expected hostile random byte buffers to be rejected");
  });

  it(`rejects ${TRIALS} truncated valid CBOR outputs, trailing-byte payloads & bit-flipped tags/lengths`, () => {
    fc.assert(
      fc.property(
        arbPlutusData,
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.uint8Array({ minLength: 1, maxLength: 8 }),
        arbHostileCbor,
        (pd, cutSeed, trailer, hostile) => {
          const enc = encodePlutusData(pd);
          assert.ok(enc.length >= 1);

          // (a) Truncated valid CBOR (strict prefix 0 .. enc.length - 1) MUST throw Error
          const cut = enc.length === 1 ? 0 : cutSeed % enc.length;
          const truncated = enc.subarray(0, cut);
          assert.throws(
            () => decodePlutusData(truncated),
            (err: unknown) => err instanceof Error && !(err instanceof RangeError),
          );

          // (b) Trailing garbage bytes appended to valid CBOR MUST throw Error
          const trailing = concatBytes([enc, trailer]);
          assert.throws(
            () => decodePlutusData(trailing),
            (err: unknown) =>
              err instanceof Error && err.message.includes("Trailing CBOR bytes"),
          );

          // (c) Hostile tag / major-type / length / >64B definite byte string mutations
          assert.throws(
            () => decodePlutusData(hostile),
            (err: unknown) => err instanceof Error && !(err instanceof RangeError),
          );
        },
      ),
      { seed: resolveFuzzSeed(0xdead_c0de), numRuns: TRIALS },
    );
  });

  it("rejects over-deep nested Constr/List payloads (depth > 64), maxNodes exhaustion & non-canonical indefinite encodings without stack overflow", () => {
    const overSizedChunk = Uint8Array.from({ length: 65 }, (_, idx) => (idx * 37 + 11) & 0xff);

    // (a) Over-deep nested payloads (depth 65..200) across definite/indefinite Lists & Constrs
    for (const depth of [65, 80, 128, 200]) {
      // Nested definite lists: 0x81 repeated `depth` times + leaf 0x00
      const defList = new Uint8Array(depth + 1);
      defList.fill(0x81, 0, depth);
      defList[depth] = 0x00;
      assert.throws(
        () => decodePlutusData(defList),
        (err: unknown) => err instanceof Error && err.message.includes("maxDepth"),
        `definite list depth=${depth} must be rejected by maxDepth`,
      );

      // Nested indefinite lists: 0x9f * depth + 0x00 + 0xff * depth
      const indefList = new Uint8Array(depth * 2 + 1);
      indefList.fill(0x9f, 0, depth);
      indefList[depth] = 0x00;
      indefList.fill(0xff, depth + 1);
      assert.throws(
        () => decodePlutusData(indefList),
        (err: unknown) => err instanceof Error && err.message.includes("maxDepth"),
        `indefinite list depth=${depth} must be rejected by maxDepth`,
      );

      // Nested Constr (#6.121 = 0xd8 0x79) with definite 1-element array (0x81)
      const defConstr = new Uint8Array(depth * 3 + 1);
      for (let d = 0; d < depth; d++) {
        defConstr[d * 3] = 0xd8;
        defConstr[d * 3 + 1] = 0x79;
        defConstr[d * 3 + 2] = 0x81;
      }
      defConstr[depth * 3] = 0x00;
      assert.throws(
        () => decodePlutusData(defConstr),
        (err: unknown) => err instanceof Error && err.message.includes("maxDepth"),
        `definite constr depth=${depth} must be rejected by maxDepth`,
      );

      // Nested Constr (#6.121) with indefinite array (0x9f ... 0xff)
      const indefConstr = new Uint8Array(depth * 4 + 1);
      for (let d = 0; d < depth; d++) {
        indefConstr[d * 3] = 0xd8;
        indefConstr[d * 3 + 1] = 0x79;
        indefConstr[d * 3 + 2] = 0x9f;
      }
      indefConstr[depth * 3] = 0x00;
      indefConstr.fill(0xff, depth * 3 + 1);
      assert.throws(
        () => decodePlutusData(indefConstr),
        (err: unknown) => err instanceof Error && err.message.includes("maxDepth"),
        `indefinite constr depth=${depth} must be rejected by maxDepth`,
      );
    }

    // (b) maxNodes exhaustion guard (both custom limit and default 8192)
    const manyItems = new Uint8Array(8200 + 3);
    manyItems[0] = 0x99; // major 4, 2-byte length
    manyItems[1] = (8200 >>> 8) & 0xff;
    manyItems[2] = 8200 & 0xff;
    manyItems.fill(0x00, 3);
    assert.throws(
      () => decodePlutusData(manyItems),
      (err: unknown) => err instanceof Error && err.message.includes("maxNodes"),
    );

    // (c) Non-canonical / malformed indefinite encodings MUST all throw Error cleanly
    const badIndefiniteCases: readonly [string, Uint8Array][] = [
      ["indefinite major 0 (0x1f)", new Uint8Array([0x1f])],
      ["indefinite major 1 (0x3f)", new Uint8Array([0x3f])],
      ["indefinite major 6 tag (0xdf)", new Uint8Array([0xdf, 0x80])],
      ["stray break byte (0xff)", new Uint8Array([0xff])],
      ["unclosed indefinite list", new Uint8Array([0x9f, 0x01, 0x02])],
      ["unclosed indefinite map", new Uint8Array([0xbf, 0x01, 0x02])],
      ["indefinite map odd element count", new Uint8Array([0xbf, 0x01, 0xff])],
      ["unclosed indefinite byte string", new Uint8Array([0x5f, 0x41, 0xaa])],
      ["nested indefinite byte string inside 0x5f", new Uint8Array([0x5f, 0x5f, 0xff, 0xff])],
      ["non-bytes chunk inside 0x5f", new Uint8Array([0x5f, 0x01, 0xff])],
      [
        ">64B chunk inside indefinite byte string",
        concatBytes([new Uint8Array([0x5f, 0x58, 0x41]), overSizedChunk, new Uint8Array([0xff])]),
      ],
      [
        "indefinite #6.102 outer pair array",
        new Uint8Array([0xd8, 0x66, 0x9f, 0x18, 0x80, 0x80, 0xff]),
      ],
      [
        "#6.102 wrong outer pair length (3)",
        new Uint8Array([0xd8, 0x66, 0x83, 0x18, 0x80, 0x80, 0x00]),
      ],
      [
        "#6.102 non-uint tag (negative int)",
        new Uint8Array([0xd8, 0x66, 0x82, 0x20, 0x80]),
      ],
      [
        "#6.2 bignum with non-bytes payload",
        new Uint8Array([0xc2, 0x01]),
      ],
      [
        "#6.3 negative bignum with >64B definite bytes",
        concatBytes([new Uint8Array([0xc3, 0x58, 0x41]), overSizedChunk]),
      ],
    ];

    for (const [label, payload] of badIndefiniteCases) {
      assert.throws(
        () => decodePlutusData(payload),
        (err: unknown) => err instanceof Error && !(err instanceof RangeError),
        `non-canonical/malformed CBOR case "${label}" must be rejected`,
      );
    }
  });
});
