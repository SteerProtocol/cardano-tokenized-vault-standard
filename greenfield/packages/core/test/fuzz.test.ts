import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
// Deterministic Seeded PRNG (SplitMix64 — 100% reproducible via CVS_FUZZ_SEED)
// ----------------------------------------------------------------------------

const DEFAULT_SEED = 0x4354_5653_2026_0001n; // "CTVS" + 2026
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

function resolveFuzzSeed(): bigint {
  return parseFuzzSeed(process.env["CVS_FUZZ_SEED"]);
}

let cachedFuzzSeed: bigint | null = null;
function getFuzzSeed(): bigint {
  if (cachedFuzzSeed === null) {
    cachedFuzzSeed = resolveFuzzSeed();
  }
  return cachedFuzzSeed;
}

class SplitMix64 {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = seed & MASK64;
  }

  nextU64(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }

  nextU128(): bigint {
    return (this.nextU64() << 64n) | this.nextU64();
  }

  /** Uniform unsigned BigInt with exact bit width `bitCount >= 0` via multi-word generation. */
  nextBits(bitCount: number): bigint {
    if (bitCount <= 0) return 0n;
    let result = 0n;
    let remaining = bitCount;
    while (remaining >= 64) {
      result = (result << 64n) | this.nextU64();
      remaining -= 64;
    }
    if (remaining > 0) {
      const mask = (1n << BigInt(remaining)) - 1n;
      result = (result << BigInt(remaining)) | (this.nextU64() & mask);
    }
    return result;
  }

  /** Uniform integer in [0, boundExclusive - 1] (boundExclusive >= 1). */
  nextInt(boundExclusive: number): number {
    if (boundExclusive <= 1) return 0;
    return Number(this.bigintRange(0n, BigInt(boundExclusive - 1)));
  }

  /** Uniform integer in [min, max] inclusive. */
  intRange(min: number, max: number): number {
    return min + this.nextInt(max - min + 1);
  }

  /**
   * Unbiased uniform BigInt in [min, max] inclusive using multi-word rejection sampling.
   * Supports arbitrary spans, including spans > 2^128 (e.g. [SQTY_MIN, SQTY_MAX]).
   */
  bigintRange(min: bigint, max: bigint): bigint {
    if (max <= min) return min;
    const span = max - min + 1n;
    const bits = (span - 1n).toString(2).length;
    while (true) {
      const candidate = this.nextBits(bits);
      if (candidate < span) {
        return min + candidate;
      }
    }
  }

  /**
   * Log-uniform-ish BigInt across bit widths [0..maxBits] so small edge cases,
   * medium DeFi values, and huge 110-bit values all get dense coverage.
   */
  bigintLogScale(min: bigint, maxBits: number): bigint {
    const mode = this.nextInt(10);
    if (mode === 0) return min;
    if (mode === 1) return min + BigInt(this.nextInt(32));
    const bits = this.intRange(1, maxBits);
    const upper = (1n << BigInt(bits)) - 1n;
    if (upper <= min) return min;
    return this.bigintRange(min, upper);
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    let i = 0;
    while (i < length) {
      let r = this.nextU64();
      for (let b = 0; b < 8 && i < length; b++, i++) {
        out[i] = Number(r & 0xffn);
        r >>= 8n;
      }
    }
    return out;
  }

  bool(): boolean {
    return (this.nextU64() & 1n) === 1n;
  }
}

function seedCtx(suite: string, trial: number, details: Record<string, unknown>): string {
  const rendered = Object.entries(details)
    .map(
      ([k, v]) =>
        `${k}=${
          typeof v === "bigint"
            ? v.toString()
            : JSON.stringify(v, (_key, val: unknown) =>
                typeof val === "bigint" ? val.toString() : val,
              )
        }`,
    )
    .join(", ");
  return `[CVS_FUZZ_SEED=${getFuzzSeed().toString()} ${suite} trial=${trial}] ${rendered}`;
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
// 0. Harness Sanity: Seed Resolution & Arbitrary-Span PRNG Uniformity
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz harness: resolveFuzzSeed & SplitMix64.bigintRange", () => {
  it("validates CVS_FUZZ_SEED cleanly with descriptive Error (never raw SyntaxError)", () => {
    assert.equal(parseFuzzSeed(undefined), DEFAULT_SEED);
    assert.equal(parseFuzzSeed("   "), DEFAULT_SEED);
    assert.equal(parseFuzzSeed("42"), 42n);
    assert.equal(parseFuzzSeed("0xdeadbeef"), 0xdeadbeefn);
    assert.equal(parseFuzzSeed("0x10000000000000007"), 7n);

    assert.throws(
      () => parseFuzzSeed("not-a-valid-seed"),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof SyntaxError) &&
        err.message.includes("Invalid CVS_FUZZ_SEED"),
    );
  });

  it("samples uniformly across > 2^128 spans such as [SQTY_MIN, SQTY_MAX]", () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x0a0a_0a0an);
    let sawNegative = false;
    let sawPositive = false;
    let sawAboveMinPlus2Pow128 = false;
    const threshold = SQTY_MIN + (1n << 128n); // == 1n

    for (let i = 0; i < 200; i++) {
      const v = rng.bigintRange(SQTY_MIN, SQTY_MAX);
      assert.ok(v >= SQTY_MIN && v <= SQTY_MAX, `out of SQty range: ${v}`);
      if (v < 0n) sawNegative = true;
      if (v > 0n) sawPositive = true;
      if (v > threshold) sawAboveMinPlus2Pow128 = true;
    }

    assert.ok(sawNegative, "expected negative values in [SQTY_MIN, SQTY_MAX]");
    assert.ok(sawPositive, "expected positive values in [SQTY_MIN, SQTY_MAX]");
    assert.ok(
      sawAboveMinPlus2Pow128,
      "expected values > SQTY_MIN + 2^128 (proving spans > 2^128 are covered)",
    );
  });
});

// ----------------------------------------------------------------------------
// 1. No-Arbitrage ERC-4626 Round-Trips & Conversion Monotonicity (1,000 trials)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: ERC-4626 no-arbitrage round-trips & conversions", () => {
  const TRIALS = 1_000;

  it(`enforces zero-profit deposit->redeem & mint->withdraw round-trips across ${TRIALS} trials + boundary vectors`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x1111_1111n);
    const MAX_VA_VS = 1_000_000_000n;
    const MAX_FEE_BPS = 5_000n;

    const assertRoundTrip = (
      trialLabel: number,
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
      const ctxDep = () =>
        seedCtx("deposit->redeem", trialLabel, {
          e,
          s,
          va,
          vs,
          entryBps,
          exitBps,
          gross,
          depFee: qDep.fee,
          depNet: qDep.net,
          depShares: qDep.shares,
        });

      assert.equal(qDep.gross, gross, ctxDep());
      assert.equal(qDep.net + qDep.fee, gross, ctxDep());
      assert.ok(qDep.net >= 0n && qDep.fee >= 0n && qDep.shares >= 0n, ctxDep());

      const qRedSame = quoteRedeem(e, s, va, vs, exitBps, qDep.shares);
      assert.ok(qRedSame.net <= gross, `${ctxDep()} same-state redNet=${qRedSame.net}`);
      assert.ok(qRedSame.gross <= qDep.net, `${ctxDep()} same-state redGross=${qRedSame.gross}`);

      const qRedPost = quoteRedeem(e + qDep.net, s + qDep.shares, va, vs, exitBps, qDep.shares);
      assert.ok(qRedPost.net <= gross, `${ctxDep()} post-deposit redNet=${qRedPost.net}`);
      assert.ok(qRedPost.gross <= qDep.net, `${ctxDep()} post-deposit redGross=${qRedPost.gross}`);

      // (b) quoteMint -> quoteWithdraw(gross): shares_out >= exact_shares (same-state & post-mint)
      const qMint = quoteMint(e, s, va, vs, entryBps, exactShares);
      const ctxMint = () =>
        seedCtx("mint->withdraw", trialLabel, {
          e,
          s,
          va,
          vs,
          entryBps,
          exitBps,
          exactShares,
          mintNet: qMint.net,
          mintFee: qMint.fee,
          mintGross: qMint.gross,
        });

      assert.equal(qMint.shares, exactShares, ctxMint());
      assert.equal(qMint.net + qMint.fee, qMint.gross, ctxMint());

      const qWdSame = quoteWithdraw(e, s, va, vs, exitBps, qMint.gross);
      assert.ok(qWdSame.shares >= exactShares, `${ctxMint()} same-state wdShares=${qWdSame.shares}`);

      const qWdPost = quoteWithdraw(
        e + qMint.net,
        s + exactShares,
        va,
        vs,
        exitBps,
        qMint.gross,
      );
      assert.ok(qWdPost.shares >= exactShares, `${ctxMint()} post-mint wdShares=${qWdPost.shares}`);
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
    for (let b = 0; b < boundaryVectors.length; b++) {
      const [e, s, va, vs, entryBps, exitBps, gross, exactShares] = boundaryVectors[b]!;
      assertRoundTrip(-(b + 1), e, s, va, vs, entryBps, exitBps, gross, exactShares);
    }

    for (let i = 0; i < TRIALS; i++) {
      const e = rng.bigintLogScale(0n, 110);
      const s = rng.bigintLogScale(0n, 110);
      const va = rng.bigintRange(1n, MAX_VA_VS);
      const vs = rng.bigintRange(1n, MAX_VA_VS);
      const entryBps = rng.nextInt(4) === 0 ? 0n : rng.bigintRange(0n, MAX_FEE_BPS);
      const exitBps = rng.nextInt(4) === 0 ? 0n : rng.bigintRange(0n, MAX_FEE_BPS);
      const gross = rng.bigintLogScale(0n, 110);
      const exactShares = rng.bigintLogScale(0n, 110);

      assertRoundTrip(i, e, s, va, vs, entryBps, exitBps, gross, exactShares);

      // High-fee ceiling (5_000 .. MAX_ENTRY_EXIT_BPS) for BOTH deposit->redeem AND mint->withdraw
      if (i % 25 === 0) {
        const hiEntry = rng.bigintRange(5_000n, MAX_ENTRY_EXIT_BPS);
        const hiExit = rng.bigintRange(5_000n, MAX_ENTRY_EXIT_BPS);
        assertRoundTrip(i, e, s, va, vs, hiEntry, hiExit, gross, exactShares);
      }
    }
  });

  it(`enforces convertToSharesDown & convertToAssetsDown monotonicity, zero-in-zero-out & down<=up across ${TRIALS} trials + boundary vectors`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x2222_2222n);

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

    for (let i = 0; i < TRIALS; i++) {
      const e = rng.bigintLogScale(0n, 110);
      const s = rng.bigintLogScale(0n, 110);
      const va = rng.bigintRange(1n, 1_000_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000_000n);

      const a1 = rng.bigintLogScale(0n, 110);
      const a2 = a1 + rng.bigintLogScale(0n, 110);
      const sh1 = rng.bigintLogScale(0n, 110);
      const sh2 = sh1 + rng.bigintLogScale(0n, 110);

      const ctx = () => seedCtx("conversions", i, { e, s, va, vs, a1, a2, sh1, sh2 });

      assert.equal(convertToSharesDown(0n, e, s, va, vs), 0n, ctx());
      assert.equal(convertToSharesUp(0n, e, s, va, vs), 0n, ctx());
      assert.equal(convertToAssetsDown(0n, e, s, va, vs), 0n, ctx());
      assert.equal(convertToAssetsUp(0n, e, s, va, vs), 0n, ctx());

      const sDown1 = convertToSharesDown(a1, e, s, va, vs);
      const sDown2 = convertToSharesDown(a2, e, s, va, vs);
      assert.ok(sDown1 <= sDown2, ctx());

      const aDown1 = convertToAssetsDown(sh1, e, s, va, vs);
      const aDown2 = convertToAssetsDown(sh2, e, s, va, vs);
      assert.ok(aDown1 <= aDown2, ctx());

      const sUp1 = convertToSharesUp(a1, e, s, va, vs);
      assert.ok(sDown1 <= sUp1 && sUp1 - sDown1 <= 1n, ctx());

      const aUp1 = convertToAssetsUp(sh1, e, s, va, vs);
      assert.ok(aDown1 <= aUp1 && aUp1 - aDown1 <= 1n, ctx());
    }
  });
});

// ----------------------------------------------------------------------------
// 2. Unified accrueFees & Option B calcClaimFeeShares Invariants (500 trials)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: accrueFees & Option B ClaimFeeShares invariants", () => {
  const TRIALS = 500;
  const HUNDRED_YEARS_MS = 100n * MS_PER_YEAR;

  it(`preserves ePre + owedFeesAfter == e0, HWM monotonicity, boundary states & dt=0 idempotency (${TRIALS} trials)`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x3333_3333n);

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

    for (let i = 0; i < TRIALS; i++) {
      const eHold0 = rng.bigintLogScale(1n, 100);
      const owed0 = rng.nextInt(3) === 0 ? 0n : rng.bigintLogScale(0n, 95);
      const e0 = eHold0 + owed0;
      const supply = rng.bigintLogScale(1n, 100);
      const va = rng.bigintRange(1n, 1_000_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000_000n);
      const mgmtBps = rng.bigintRange(0n, MAX_MGMT_BPS);
      const perfBps = rng.bigintRange(0n, MAX_PERF_BPS);
      const t0 = rng.bigintRange(0n, 2_000_000_000_000n);
      // Mix dt=0, short intervals, multi-year intervals, and extreme 100-year intervals
      const dt =
        i % 10 === 0
          ? 0n
          : i % 5 === 0
            ? rng.bigintRange(5n * MS_PER_YEAR, HUNDRED_YEARS_MS)
            : rng.bigintRange(0n, 3n * MS_PER_YEAR);
      const t1 = t0 + dt;

      const hwmNum = rng.bigintLogScale(1n, 100);
      const hwmDen = rng.bigintLogScale(1n, 100);
      const feeMgmtRem = rng.bigintRange(0n, MGMT_FEE_DENOM - 1n);

      const feesIn: FeeState = {
        owedFees: owed0,
        feeMgmtRem,
        lastFeeTimestamp: t0,
        hwmNum,
        hwmDen,
      };
      const schedule = mkFeeSchedule(0n, 0n, mgmtBps, perfBps);
      const acc = accrueFees(e0, supply, va, vs, { kind: "Healthy" }, schedule, feesIn, t1);

      const ctx = () =>
        seedCtx("accrueFees", i, {
          e0,
          eHold0,
          owed0,
          supply,
          va,
          vs,
          mgmtBps,
          perfBps,
          dt,
          fMgmt: acc.fMgmt,
          fPerf: acc.fPerf,
          ePre: acc.ePre,
        });

      assert.ok(acc.feesPre !== null, ctx());
      // Exact conservation: ePre + owedFeesAfter == e0
      assert.equal(acc.ePre + acc.feesPre.owedFees, e0, ctx());
      assert.equal(acc.fTotal, acc.fMgmt + acc.fPerf, ctx());
      assert.equal(acc.feesPre.owedFees, owed0 + acc.fTotal, ctx());
      assert.ok(acc.fMgmt >= 0n && acc.fPerf >= 0n && acc.ePre >= 0n, ctx());
      assert.ok(
        acc.feesPre.feeMgmtRem >= 0n && acc.feesPre.feeMgmtRem < MGMT_FEE_DENOM,
        ctx(),
      );
      assert.ok(acc.feesPre.owedFees <= UQTY_MAX, ctx());

      // HWM monotonicity: hwmNext >= hwmPrev (exact cross-multiplication)
      assert.ok(
        acc.feesPre.hwmNum * feesIn.hwmDen >= acc.feesPre.hwmDen * feesIn.hwmNum,
        `${ctx()} HWM regressed`,
      );

      if (dt === 0n) {
        assert.equal(acc.fMgmt, 0n, `${ctx()} dt=0 must accrue 0 fMgmt`);
      }

      // Hyperbolic cap check: even at 100-year dt with max 20% mgmtBps, fMgmt < eHold0 so vault never bricks!
      if (mgmtBps > 0n && dt > 0n) {
        assert.ok(acc.fMgmt < eHold0, `${ctx()} hyperbolic cap must keep fMgmt < eHold0`);
      }
      // Performance fee cap <= 50% of excess => ePre > 0 whenever eHold0 > 0
      assert.ok(acc.ePre > 0n, `${ctx()} ePre must remain > 0 (never bricked)`);

      // Post-accrual dt = 0n idempotency: running accrueFees again at the exact same timestamp t1 yields 0 fees
      const idem = accrueFees(e0, supply, va, vs, { kind: "Healthy" }, schedule, acc.feesPre, t1);
      assert.equal(idem.fMgmt, 0n, `${ctx()} post-accrual dt=0 idempotency fMgmt`);
      assert.equal(idem.fPerf, 0n, `${ctx()} post-accrual dt=0 idempotency fPerf`);
      assert.equal(idem.ePre, acc.ePre, `${ctx()} post-accrual dt=0 idempotency ePre`);
      assert.deepEqual(idem.feesPre, acc.feesPre, `${ctx()} post-accrual dt=0 idempotency feesPre`);
    }
  });

  it(`verifies fee_mgmt_rem anti-griefing split-interval invariance across ${TRIALS} trials`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x4444_4444n);

    for (let i = 0; i < TRIALS; i++) {
      // (a) Constant eHold0 split-interval exact equivalence: [t0 -> t1] + [t1 -> t2] == [t0 -> t2]
      const eHold0 = rng.bigintLogScale(2n, 90);
      const owed0 = rng.bigintLogScale(0n, 80);
      const supply = rng.bigintLogScale(1n, 90);
      const va = rng.bigintRange(1n, 1_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000n);
      const mgmtBps = rng.bigintRange(1n, MAX_MGMT_BPS);
      const t0 = rng.bigintRange(0n, 1_000_000_000_000n);
      const dt1 = rng.bigintRange(1n, MS_PER_YEAR / 2n);
      const dt2 = rng.bigintRange(1n, MS_PER_YEAR / 2n);
      const t1 = t0 + dt1;
      const t2 = t1 + dt2;
      const rem0 = rng.bigintRange(0n, MGMT_FEE_DENOM - 1n);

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

      const ctx = () =>
        seedCtx("fee_mgmt_rem-split", i, {
          eHold0,
          mgmtBps,
          dt1,
          dt2,
          rem0,
          oneShotF: oneShot.fMgmt,
          splitF: step1.fMgmt + step2.fMgmt,
        });

      assert.equal(step1.fMgmt + step2.fMgmt, oneShot.fMgmt, ctx());
      assert.equal(step2.feesPre.feeMgmtRem, oneShot.feesPre.feeMgmtRem, ctx());

      // (b) Constant-e0 rapid-tick anti-griefing
      const smallE0 = rng.bigintRange(1_000n, 1_000_000n);
      const smallMgmt = rng.bigintRange(1n, 500n);
      const k = rng.intRange(2, 12);
      const tickDt = rng.bigintRange(1_000n, 300_000n);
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
        assert.equal(
          cumF,
          single.fMgmt,
          seedCtx("fee_mgmt_rem-rapid-ticks", i, {
            smallE0,
            smallMgmt,
            k,
            tickDt,
            cumF,
            singleF: single.fMgmt,
          }),
        );
      }
    }
  });

  it(`verifies Option B calcClaimFeeShares zero-dilution & HWM ratchet across post-drawdown, at-HWM & above-HWM (${TRIALS} trials)`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x5555_5555n);
    let executed = 0;
    let postDrawdownExecuted = 0;
    let aboveHwmExecuted = 0;

    for (let i = 0; i < TRIALS; i++) {
      const eHold = rng.bigintLogScale(1n, 95);
      const supply = rng.bigintLogScale(1n, 95);
      const va = rng.bigintRange(1n, 1_000_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000_000n);

      const minClaimFor1Share = (eHold + va + (supply + vs) - 1n) / (supply + vs);
      const maxFeeSharesRoom = UQTY_MAX - supply;
      const maxClaimBySupply = ((maxFeeSharesRoom + 1n) * (eHold + va) - 1n) / (supply + vs);
      const maxClaim = maxClaimBySupply > UQTY_MAX - eHold ? UQTY_MAX - eHold : maxClaimBySupply;
      if (maxClaim < minClaimFor1Share) continue;

      const claimSpan = maxClaim - minClaimFor1Share;
      const claimAmount = rng.bigintRange(
        minClaimFor1Share,
        minClaimFor1Share + (claimSpan > (1n << 90n) ? (1n << 90n) : claimSpan),
      );
      const maxOwedRoom = UQTY_MAX - eHold;
      const extraOwedCap = maxOwedRoom - claimAmount;
      const extraOwed =
        extraOwedCap > (1n << 85n)
          ? rng.bigintLogScale(0n, 85)
          : rng.bigintRange(0n, extraOwedCap);
      const owedFees = claimAmount + extraOwed;
      const eTotal = eHold + owedFees;

      // Cycle across 3 HWM regimes: post-drawdown (hwm > price), at-HWM, above-HWM (hwm < price)
      const regime = i % 3;
      const curNum = eHold + va;
      const curDen = supply + vs;
      let hwmNum = curNum;
      let hwmDen = curDen;
      if (regime === 0) {
        // Post-drawdown: HWM strictly above current share price
        const mult = rng.bigintRange(2n, 5n);
        if (curNum * mult <= UQTY_MAX) {
          hwmNum = curNum * mult;
        } else {
          hwmNum = UQTY_MAX;
          hwmDen = 1n;
        }
      } else if (regime === 2) {
        // Above-HWM: HWM strictly below current share price
        const mult = rng.bigintRange(2n, 5n);
        if (curDen * mult <= UQTY_MAX) {
          hwmDen = curDen * mult;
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

      const ctx = () =>
        seedCtx("calcClaimFeeShares", i, {
          regime,
          eHold,
          supply,
          va,
          vs,
          owedFees,
          claimAmount,
          hwmNum,
          hwmDen,
          feeShares: res.feeShares,
          fSettled: res.fSettled,
          eHoldNext: res.eHoldNext,
          supplyNext: res.supplyNext,
        });

      // Exact conservation & settlement bounds
      assert.ok(res.feeShares >= 1n, ctx());
      assert.ok(res.fSettled >= 1n && res.fSettled <= claimAmount, ctx());
      assert.equal(res.owedFeesNext, owedFees - res.fSettled, ctx());
      assert.equal(res.supplyNext, supply + res.feeShares, ctx());
      assert.equal(res.eHoldNext + res.owedFeesNext, eTotal, ctx());

      // ZERO DILUTION (even post-drawdown!): post-claim virtual share price >= pre-claim virtual share price
      const postPriceCross = (res.eHoldNext + va) * (supply + vs);
      const prePriceCross = (eHold + va) * (res.supplyNext + vs);
      assert.ok(postPriceCross >= prePriceCross, ctx());

      // HWM monotonicity & ratchet verification
      assert.ok(res.feesPost !== null && res.feesPost !== undefined, ctx());
      assert.ok(
        res.feesPost.hwmNum * hwmDen >= res.feesPost.hwmDen * hwmNum,
        `${ctx()} HWM regressed after ClaimFeeShares`,
      );
      if (hwmNum * curDen < curNum * hwmDen) {
        // Above-HWM case MUST have ratcheted HWM up to exact post-claim virtual share price
        assert.equal(res.feesPost.hwmNum, res.eHoldNext + va, ctx());
        assert.equal(res.feesPost.hwmDen, res.supplyNext + vs, ctx());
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
      assert.equal(dt0Acc.fPerf, 0n, `${ctx()} dt=0 phantom perf fee must be 0`);
    }

    assert.ok(executed > 0, "expected at least one calcClaimFeeShares trial to execute");
    assert.ok(postDrawdownExecuted > 0, "expected post-drawdown calcClaimFeeShares coverage");
    assert.ok(aboveHwmExecuted > 0, "expected above-HWM calcClaimFeeShares coverage");
  });
});

// ----------------------------------------------------------------------------
// 3. calcPartialFill Monotonicity & Remainder Floor Invariants (500 trials)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: calcPartialFill monotonicity & remainder floor", () => {
  const TRIALS = 500;

  it(`verifies conservation, remainder floor, slippage bounds & fillNum monotonicity across ${TRIALS} trials`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x6666_6666n);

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

    for (let i = 0; i < TRIALS; i++) {
      const offered = rng.bigintLogScale(1n, 110);
      const minimumOutput = rng.bigintLogScale(1n, 110);
      const fillDen = rng.bigintLogScale(1n, 60);
      const fillNum1 = rng.bigintRange(0n, fillDen);
      const fillNum2 = rng.bigintRange(fillNum1, fillDen);
      const remMode = rng.nextInt(4);
      const minPartialRemainder =
        remMode === 0
          ? 0n
          : remMode === 1
            ? 1n
            : remMode === 2
              ? rng.bigintRange(1n, offered)
              : offered + rng.bigintLogScale(1n, 60);

      const r1 = calcPartialFill(offered, minimumOutput, fillNum1, fillDen, minPartialRemainder);
      const r2 = calcPartialFill(offered, minimumOutput, fillNum2, fillDen, minPartialRemainder);

      const ctx = () =>
        seedCtx("calcPartialFill", i, {
          offered,
          minimumOutput,
          fillNum1,
          fillNum2,
          fillDen,
          minPartialRemainder,
          r1,
          r2,
        });

      for (const r of [r1, r2]) {
        assert.equal(r.filledOffered + r.remainderOffered, offered, ctx());
        assert.ok(r.filledOffered >= 0n && r.filledOffered <= offered, ctx());
        assert.ok(r.remainderOffered >= 0n && r.remainderOffered <= offered, ctx());

        if (r.filledOffered === 0n) {
          assert.equal(r.settledMinimumOutput, 0n, ctx());
        } else {
          assert.ok(r.settledMinimumOutput >= 1n, ctx());
          assert.ok(r.settledMinimumOutput * offered >= minimumOutput * r.filledOffered, ctx());
        }

        if (r.remainderOffered === 0n) {
          assert.equal(r.remainderMinimumOutput, 0n, ctx());
        } else {
          const expectedFloor = minPartialRemainder > offered ? offered : minPartialRemainder;
          assert.ok(r.remainderOffered >= expectedFloor, ctx());
          const rawFloor = (minimumOutput * r.remainderOffered) / offered;
          const expectedRemMin = rawFloor < 1n ? 1n : rawFloor;
          assert.equal(r.remainderMinimumOutput, expectedRemMin, ctx());
          assert.ok(r.remainderMinimumOutput >= 1n, ctx());
        }
      }

      if (fillNum1 > 0n && fillNum1 < fillDen && offered > 1n) {
        assert.ok(r1.remainderOffered >= 1n, ctx());
        assert.ok(r1.filledOffered < offered, ctx());
        assert.ok(r1.remainderMinimumOutput >= 1n, ctx());
      }

      assert.ok(r1.filledOffered <= r2.filledOffered, ctx());
      assert.ok(r1.remainderOffered >= r2.remainderOffered, ctx());
    }
  });
});

// ----------------------------------------------------------------------------
// 4. maxDeposit / maxMint / maxWithdraw / maxRedeem Soundness & Maximality (500 trials)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: maxDeposit / maxMint / maxWithdraw / maxRedeem soundness & maximality", () => {
  const TRIALS = 500;

  it(`verifies exact soundness and +1 maximality across ${TRIALS} random vaults`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x9999_1111n);

    for (let i = 0; i < TRIALS; i++) {
      const va = rng.bigintRange(1n, 1_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000n);

      // Cover normal ranges, tiny values, and near-UQTY_MAX caps
      const nearCeiling = i % 8 === 0;
      const s =
        i % 11 === 0
          ? 0n
          : nearCeiling
            ? UQTY_MAX - rng.bigintLogScale(0n, 40)
            : rng.bigintLogScale(1n, 90);
      const eHold0 =
        s === 0n && rng.bool()
          ? 0n
          : nearCeiling
            ? UQTY_MAX - rng.bigintLogScale(1n, 40)
            : rng.bigintLogScale(1n, 90);
      const maxOwed = UQTY_MAX - eHold0;
      const owed0 =
        maxOwed === 0n || rng.nextInt(3) === 0
          ? 0n
          : rng.bigintRange(0n, maxOwed > (1n << 80n) ? (1n << 80n) : maxOwed);
      const e0 = eHold0 + owed0;

      // Idle assets: can be less than, equal to, or greater than eHold0 (or near UQTY_MAX)
      const idleMode = rng.nextInt(4);
      const idleAssets =
        idleMode === 0
          ? eHold0
          : idleMode === 1
            ? rng.bigintRange(0n, eHold0)
            : idleMode === 2
              ? UQTY_MAX - rng.bigintLogScale(0n, 40)
              : rng.bigintLogScale(0n, 95);

      const entryBps =
        rng.nextInt(4) === 0
          ? 0n
          : i % 20 === 0
            ? MAX_ENTRY_EXIT_BPS
            : rng.bigintRange(0n, MAX_ENTRY_EXIT_BPS);
      const exitBps =
        rng.nextInt(4) === 0
          ? 0n
          : i % 20 === 1
            ? MAX_ENTRY_EXIT_BPS
            : rng.bigintRange(0n, MAX_ENTRY_EXIT_BPS);

      const hasFeeState = entryBps > 0n || exitBps > 0n || rng.bool();
      const mgmtBps = hasFeeState && rng.bool() ? rng.bigintRange(0n, MAX_MGMT_BPS) : 0n;
      const perfBps = hasFeeState && rng.bool() ? rng.bigintRange(0n, MAX_PERF_BPS) : 0n;
      const t0 = 1_700_000_000_000n;
      const dt = hasFeeState ? rng.bigintRange(0n, MS_PER_YEAR) : 0n;
      const tNow = t0 + dt;

      const feesIn: FeeState | null = hasFeeState
        ? {
            owedFees: owed0,
            feeMgmtRem: rng.bigintRange(0n, MGMT_FEE_DENOM - 1n),
            lastFeeTimestamp: t0,
            hwmNum: rng.bigintLogScale(1n, 90),
            hwmDen: rng.bigintLogScale(1n, 90),
          }
        : null;

      // maxBacking: null, tight below eHold0, tight above eHold0, or high
      const mbMode = rng.nextInt(4);
      const maxBacking: bigint | null =
        mbMode === 0
          ? null
          : mbMode === 1
            ? eHold0
            : mbMode === 2
              ? eHold0 + rng.bigintLogScale(1n, 60) > UQTY_MAX
                ? UQTY_MAX
                : eHold0 + rng.bigintLogScale(1n, 60)
              : rng.bigintLogScale(0n, 95);

      const schedule = mkFeeSchedule(entryBps, exitBps, mgmtBps, perfBps);
      const terms = mkVaultTerms({
        virtualAssets: va,
        virtualShares: vs,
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
          : rng.nextInt(3) === 0
            ? s
            : rng.nextInt(2) === 0
              ? rng.bigintRange(1n, s)
              : s + rng.bigintLogScale(1n, 40);

      // Compute post-accrual state (if accrual throws UQty overflow, all max* must return 0n)
      let acc: ReturnType<typeof accrueFees>;
      try {
        acc = accrueFees(e0, s, va, vs, state.health, schedule, feesIn, tNow);
      } catch {
        assert.equal(maxDeposit(terms, state, e0, tNow), 0n);
        assert.equal(maxMint(terms, state, e0, tNow), 0n);
        assert.equal(maxWithdraw(terms, state, e0, tNow, ownerShares), 0n);
        assert.equal(maxRedeem(terms, state, e0, tNow, ownerShares), 0n);
        continue;
      }

      const e = acc.ePre;
      const owed = owedFeesOf(acc.feesPre);
      const feesPre = acc.feesPre;

      const isDepositValid = (g: bigint): boolean => {
        if (g < 1n || g > UQTY_MAX) return false;
        if (idleAssets + g > UQTY_MAX) return false;
        const q = quoteDeposit(e, s, va, vs, entryBps, g);
        if (q.net <= 0n || q.shares <= 0n) return false;
        const ePost = e + q.net;
        const sPost = s + q.shares;
        if (ePost > UQTY_MAX || sPost > UQTY_MAX) return false;
        if (owed + q.fee > UQTY_MAX) return false;
        if (maxBacking !== null && ePost > maxBacking) return false;
        if (s === 0n && feesPre !== null) {
          const triggersRatchet =
            (ePost + va) * feesPre.hwmDen > (sPost + vs) * feesPre.hwmNum;
          if (triggersRatchet && (ePost + va > UQTY_MAX || sPost + vs > UQTY_MAX)) {
            return false;
          }
        }
        return true;
      };

      const isMintValid = (m: bigint): boolean => {
        if (m < 1n || m > UQTY_MAX) return false;
        const q = quoteMint(e, s, va, vs, entryBps, m);
        if (q.gross <= 0n) return false;
        if (idleAssets + q.gross > UQTY_MAX) return false;
        const ePost = e + q.net;
        const sPost = s + m;
        if (ePost > UQTY_MAX || sPost > UQTY_MAX) return false;
        if (owed + q.fee > UQTY_MAX) return false;
        if (maxBacking !== null && ePost > maxBacking) return false;
        if (s === 0n && feesPre !== null) {
          const triggersRatchet =
            (ePost + va) * feesPre.hwmDen > (sPost + vs) * feesPre.hwmNum;
          if (triggersRatchet && (ePost + va > UQTY_MAX || sPost + vs > UQTY_MAX)) {
            return false;
          }
        }
        return true;
      };

      const isWithdrawValid = (w: bigint): boolean => {
        if (w < 1n || w > idleAssets || s <= 0n || e <= 0n || ownerShares <= 0n) return false;
        const q = quoteWithdraw(e, s, va, vs, exitBps, w);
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
        const q = quoteRedeem(e, s, va, vs, exitBps, r);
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

      const ctx = () =>
        seedCtx("max-limits", i, {
          e0,
          e,
          s,
          idleAssets,
          owed,
          va,
          vs,
          entryBps,
          exitBps,
          maxBacking,
          ownerShares,
          gMax,
          mMax,
          wMax,
          rMax,
        });

      // (1) maxDeposit soundness & maximality
      assert.ok(gMax >= 0n && gMax <= UQTY_MAX, ctx());
      if (gMax > 0n) {
        assert.ok(isDepositValid(gMax), `${ctx()} maxDeposit soundness violated`);
      }
      if (gMax < UQTY_MAX) {
        assert.equal(isDepositValid(gMax + 1n), false, `${ctx()} maxDeposit maximality violated`);
      }

      // (2) maxMint soundness & maximality
      assert.ok(mMax >= 0n && mMax <= UQTY_MAX, ctx());
      if (mMax > 0n) {
        assert.ok(isMintValid(mMax), `${ctx()} maxMint soundness violated`);
      }
      if (mMax < UQTY_MAX) {
        assert.equal(isMintValid(mMax + 1n), false, `${ctx()} maxMint maximality violated`);
      }

      // (3) maxWithdraw soundness & maximality
      assert.ok(wMax >= 0n && wMax <= UQTY_MAX, ctx());
      if (wMax > 0n) {
        assert.ok(isWithdrawValid(wMax), `${ctx()} maxWithdraw soundness violated`);
      }
      if (wMax < UQTY_MAX) {
        assert.equal(isWithdrawValid(wMax + 1n), false, `${ctx()} maxWithdraw maximality violated`);
      }

      // (4) maxRedeem soundness & maximality
      assert.ok(rMax >= 0n && rMax <= ownerShares && rMax <= s, ctx());
      if (rMax > 0n) {
        assert.ok(isRedeemValid(rMax), `${ctx()} maxRedeem soundness violated`);
      }
      if (rMax < UQTY_MAX && rMax < ownerShares && rMax < s) {
        assert.equal(isRedeemValid(rMax + 1n), false, `${ctx()} maxRedeem maximality violated`);
      }
    }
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
// 5. calcWipeoutRedeem & maxWipeoutRedeem Invariants (500 trials)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: calcWipeoutRedeem & maxWipeoutRedeem invariants", () => {
  const TRIALS = 500;

  it(`verifies sequential conservation, Closing(_, false) owedFees preservation, split-vs-combine no-arbitrage & maxWipeoutRedeem bounds (${TRIALS} trials)`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x9999_2222n);

    for (let i = 0; i < TRIALS; i++) {
      const idle0 = rng.bigintLogScale(0n, 100);
      const supply0 = rng.bigintLogScale(1n, 100);
      const owedFees = rng.nextInt(3) === 0 ? 0n : rng.bigintLogScale(0n, 100);
      const closeAfter = rng.bigintRange(1_000n, 2_000_000_000_000n);
      const mode = i % 3;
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
      const k = rng.intRange(1, 8);
      let remSupply = supply0;
      let curIdle = idle0;
      let totalPaid = 0n;

      for (let step = 0; step < k && remSupply > 0n; step++) {
        const isLast = step === k - 1 || remSupply === 1n;
        const burnShares = isLast
          ? remSupply
          : rng.bigintRange(1n, remSupply - 1n);
        const res = calcWipeoutRedeem(curIdle, remSupply, owedFees, health, burnShares);

        const ctx = () =>
          seedCtx("wipeout-seq", i, {
            step,
            mode,
            idle0,
            curIdle,
            supply0,
            remSupply,
            owedFees,
            burnShares,
            assetsOut: res.assetsOut,
          });

        assert.equal(res.isInsolventMode, expectedInsolventMode, ctx());
        assert.ok(res.assetsOut >= 0n && res.assetsOut <= curIdle, ctx());
        curIdle -= res.assetsOut;
        remSupply -= burnShares;
        totalPaid += res.assetsOut;

        // Solvent Closing(_, false) must strictly preserve owedFees at EVERY step
        if (!expectedInsolventMode) {
          assert.ok(
            curIdle >= expectedReservedOwed,
            `${ctx()} Closing(_, false) encroached on owedFees`,
          );
        }
      }

      assert.equal(remSupply, 0n);
      assert.equal(
        totalPaid,
        expectedDistributable,
        seedCtx("wipeout-conservation", i, {
          mode,
          idle0,
          supply0,
          owedFees,
          totalPaid,
          expectedDistributable,
        }),
      );
      assert.equal(curIdle, expectedReservedOwed);

      // (b) Split-vs-combine no-arbitrage: wipeout(s1) + wipeout(s2) <= wipeout(s1 + s2)
      if (supply0 >= 2n) {
        const totalChunk = rng.bigintRange(2n, supply0);
        const s1 = rng.bigintRange(1n, totalChunk - 1n);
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

        const ctxNoArb = () =>
          seedCtx("wipeout-split-combine", i, {
            idle0,
            supply0,
            owedFees,
            mode,
            s1,
            s2,
            combined: combined.assetsOut,
            sameSum: same1.assetsOut + same2.assetsOut,
            seqSum: same1.assetsOut + seq2.assetsOut,
          });

        assert.ok(same1.assetsOut + same2.assetsOut <= combined.assetsOut, ctxNoArb());
        assert.ok(same1.assetsOut + seq2.assetsOut <= combined.assetsOut, ctxNoArb());
      }

      // (c) maxWipeoutRedeem exact bounds
      const va = rng.bigintRange(1n, 1_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000n);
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
      const ownerShares = rng.nextInt(5) === 0 ? 0n : rng.bigintLogScale(1n, 100);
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
    }
  });
});

// ----------------------------------------------------------------------------
// 6. navWithinCircuitBreaker & evalPause Invariants (500 trials)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: navWithinCircuitBreaker & evalPause invariants", () => {
  const TRIALS = 500;

  it(`verifies navWithinCircuitBreaker exact bps boundaries and evalPause auto-clear idempotency (${TRIALS} trials)`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x9999_3333n);

    for (let i = 0; i < TRIALS; i++) {
      // --- (a) navWithinCircuitBreaker ---
      const supply = rng.bigintLogScale(1n, 80);
      const va = rng.bigintRange(1n, 1_000_000n);
      const vs = rng.bigintRange(1n, 1_000_000n);
      const bps = rng.bigintRange(1n, MAX_NAV_DEV_BPS);

      // Construct exact integer boundary with anchorDen = 1n so lhs = eHold0 + va steps by 1
      const anchorNum = rng.bigintRange(va + 1n, va + 1_000_000_000n);
      const anchorDen = 1n;
      const rhs = (supply + vs) * anchorNum;
      const maxDiff = (rhs * bps) / BPS_DENOM;

      const ctxCb = (label: string, eHold: bigint) =>
        seedCtx(`circuitBreaker-${label}`, i, {
          eHold,
          supply,
          va,
          vs,
          anchorNum,
          anchorDen,
          bps,
          rhs,
          maxDiff,
        });

      // Exact upside boundary: diff == maxDiff passes; diff == maxDiff + 1 fails
      const eUpPass = rhs + maxDiff - va;
      const eUpFail = eUpPass + 1n;
      assert.equal(
        navWithinCircuitBreaker(eUpPass, supply, va, vs, anchorNum, anchorDen, bps),
        true,
        ctxCb("up-pass", eUpPass),
      );
      assert.equal(
        navWithinCircuitBreaker(eUpFail, supply, va, vs, anchorNum, anchorDen, bps),
        false,
        ctxCb("up-fail", eUpFail),
      );

      // Exact downside boundary (when rhs - maxDiff - 1 >= va)
      if (rhs > maxDiff + va) {
        const eDownPass = rhs - maxDiff - va;
        assert.equal(
          navWithinCircuitBreaker(eDownPass, supply, va, vs, anchorNum, anchorDen, bps),
          true,
          ctxCb("down-pass", eDownPass),
        );
        if (eDownPass >= 1n) {
          const eDownFail = eDownPass - 1n;
          assert.equal(
            navWithinCircuitBreaker(eDownFail, supply, va, vs, anchorNum, anchorDen, bps),
            false,
            ctxCb("down-fail", eDownFail),
          );
        }
      }

      // General random anchorDen & eHold0 check + monotonicity in bps + disable rules
      const randE = rng.bigintLogScale(0n, 90);
      const randNum = rng.bigintLogScale(1n, 90);
      const randDen = rng.bigintLogScale(1n, 90);
      const lhsR = (randE + va) * randDen;
      const rhsR = (supply + vs) * randNum;
      const diffR = lhsR >= rhsR ? lhsR - rhsR : rhsR - lhsR;
      const expectedPass = diffR * BPS_DENOM <= rhsR * bps;
      const actualPass = navWithinCircuitBreaker(randE, supply, va, vs, randNum, randDen, bps);
      assert.equal(actualPass, expectedPass, ctxCb("general", randE));

      // Monotonicity in maxNavDeviationBps
      if (actualPass && bps < MAX_NAV_DEV_BPS) {
        const widerBps = rng.bigintRange(bps, MAX_NAV_DEV_BPS);
        assert.equal(
          navWithinCircuitBreaker(randE, supply, va, vs, randNum, randDen, widerBps),
          true,
          ctxCb("monotonic", randE),
        );
      }

      // Zero deviation always passes; bps === 0n or supply === 0n always passes
      assert.equal(
        navWithinCircuitBreaker(randE, supply, va, vs, randE + va, supply + vs, bps),
        true,
      );
      assert.equal(navWithinCircuitBreaker(randE, supply, va, vs, randNum, randDen, 0n), true);
      assert.equal(navWithinCircuitBreaker(randE, 0n, va, vs, randNum, randDen, bps), true);

      // --- (b) evalPause ---
      const allFlagsMask = PAUSE_ENTRY | PAUSE_EXIT | PAUSE_STRATEGY | PAUSE_ASYNC_REQUEST;
      const flags = rng.intRange(1, allFlagsMask);
      const expiresAt = rng.bigintRange(1n, POSIX_MS_MAX - 1_000_000n);
      const pause: PauseState = { flags, expiresAt };

      // Null pause always yields 0 / null
      const nullRes = evalPause(null, rng.bool() ? null : rng.bigintRange(0n, POSIX_MS_MAX));
      assert.equal(nullRes.effectiveFlags, 0);
      assert.equal(nullRes.pauseNext, null);

      // Finite txLower === null keeps pause active
      const noTime = evalPause(pause, null);
      assert.equal(noTime.effectiveFlags, flags);
      assert.deepEqual(noTime.pauseNext, pause);

      // Strictly before expiry (including exact boundary expiresAt - 1n) keeps pause active & idempotent
      const beforeT = i % 2 === 0 ? expiresAt - 1n : rng.bigintRange(0n, expiresAt - 1n);
      const active = evalPause(pause, beforeT);
      assert.equal(active.effectiveFlags, flags);
      assert.deepEqual(active.pauseNext, pause);
      const activeAgain = evalPause(active.pauseNext, beforeT);
      assert.deepEqual(activeAgain, active);

      // At or after expiry (exact boundary expiresAt and random future) auto-clears & is idempotent
      const afterT =
        i % 2 === 0 ? expiresAt : rng.bigintRange(expiresAt, expiresAt + 1_000_000n);
      const cleared = evalPause(pause, afterT);
      assert.equal(cleared.effectiveFlags, 0);
      assert.equal(cleared.pauseNext, null);

      // Idempotency after auto-clear (even if queried with an earlier timestamp or null!)
      const clearedAgainSame = evalPause(cleared.pauseNext, afterT);
      const clearedAgainEarlier = evalPause(cleared.pauseNext, beforeT);
      const clearedAgainNull = evalPause(cleared.pauseNext, null);
      assert.deepEqual(clearedAgainSame, { effectiveFlags: 0, pauseNext: null });
      assert.deepEqual(clearedAgainEarlier, { effectiveFlags: 0, pauseNext: null });
      assert.deepEqual(clearedAgainNull, { effectiveFlags: 0, pauseNext: null });
    }
  });
});

// ----------------------------------------------------------------------------
// 7. PlutusData CBOR Round-Trip, Determinism & compareOutRef Total Order (500 trials)
// ----------------------------------------------------------------------------

function genRandomInt(rng: SplitMix64): bigint {
  const boundaries: readonly bigint[] = [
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
  if (rng.nextInt(3) === 0) {
    return boundaries[rng.nextInt(boundaries.length)]!;
  }
  const mag = rng.bigintLogScale(0n, 128);
  const clamped = mag > UQTY_MAX ? UQTY_MAX : mag;
  return rng.bool() ? clamped : -clamped;
}

function genRandomBytes(rng: SplitMix64): Uint8Array {
  const boundaryLens = [0, 1, 23, 24, 28, 32, 63, 64, 65, 127, 128, 129, 200];
  const len =
    rng.nextInt(3) === 0
      ? boundaryLens[rng.nextInt(boundaryLens.length)]!
      : rng.intRange(0, 200);
  return rng.bytes(len);
}

function genRandomConstrTag(rng: SplitMix64): number {
  const bucket = rng.nextInt(3);
  if (bucket === 0) return rng.intRange(0, 6); // #6.121 .. #6.127
  if (bucket === 1) return rng.intRange(7, 127); // #6.1280 .. #6.1400
  return rng.intRange(128, 1000); // #6.102([t, [...]])
}

function genRandomPlutusData(rng: SplitMix64, maxDepth: number, budget: { rem: number }): PlutusData {
  budget.rem--;
  const allowContainer = maxDepth > 0 && budget.rem > 2;
  const kindChoice = allowContainer ? rng.nextInt(5) : rng.nextInt(2);

  if (kindChoice === 0) {
    return { kind: "int", value: genRandomInt(rng) };
  }
  if (kindChoice === 1) {
    return { kind: "bytes", value: genRandomBytes(rng) };
  }
  if (kindChoice === 2) {
    const count = Math.min(rng.intRange(0, 4), Math.max(0, budget.rem));
    const fields: PlutusData[] = [];
    for (let i = 0; i < count && budget.rem > 0; i++) {
      fields.push(genRandomPlutusData(rng, maxDepth - 1, budget));
    }
    return { kind: "constr", tag: genRandomConstrTag(rng), fields };
  }
  if (kindChoice === 3) {
    const count = Math.min(rng.intRange(0, 4), Math.max(0, budget.rem));
    const items: PlutusData[] = [];
    for (let i = 0; i < count && budget.rem > 0; i++) {
      items.push(genRandomPlutusData(rng, maxDepth - 1, budget));
    }
    return { kind: "list", items };
  }
  const pairs = Math.min(rng.intRange(0, 3), Math.floor(Math.max(0, budget.rem) / 2));
  const entries: [PlutusData, PlutusData][] = [];
  for (let i = 0; i < pairs && budget.rem > 1; i++) {
    const k = genRandomPlutusData(rng, maxDepth - 1, budget);
    const v = genRandomPlutusData(rng, maxDepth - 1, budget);
    entries.push([k, v]);
  }
  return { kind: "map", entries };
}

function mixHexCase(rng: SplitMix64, hex: string): string {
  let out = "";
  for (let i = 0; i < hex.length; i++) {
    const ch = hex[i]!;
    out += rng.bool() ? ch.toUpperCase() : ch;
  }
  return out;
}

function genRandomOutRef(rng: SplitMix64, txPool: readonly string[]): OutputReference {
  const baseTxId =
    txPool.length > 0 && rng.nextInt(100) < 35
      ? txPool[rng.nextInt(txPool.length)]!
      : bytesToHex(rng.bytes(32));
  const txId = rng.nextInt(4) === 0 ? mixHexCase(rng, baseTxId) : baseTxId;
  const idxBucket = rng.nextInt(6);
  const outputIndex =
    idxBucket === 0
      ? rng.intRange(0, 3)
      : idxBucket === 1
        ? Number.MAX_SAFE_INTEGER - rng.intRange(0, 3)
        : rng.intRange(0, 50_000);
  return { transactionId: txId, outputIndex };
}

describe("@cvs/core fuzz: PlutusData CBOR round-trip & compareOutRef total order", () => {
  const TRIALS = 500;

  it(`round-trips ${TRIALS} random nested PlutusData trees + int64 & >64B chunked bignum boundaries`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x7777_7777n);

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

    for (let i = 0; i < TRIALS; i++) {
      const budget = { rem: 40 };
      const pd: PlutusData =
        i % 5 === 0
          ? {
              kind: "constr",
              tag: genRandomConstrTag(rng),
              fields: Array.from({ length: rng.intRange(0, 5) }, () =>
                genRandomPlutusData(rng, 4, budget),
              ),
            }
          : genRandomPlutusData(rng, 5, budget);

      const enc1 = encodePlutusData(pd);
      const dec1 = decodePlutusData(enc1);
      const enc2 = encodePlutusData(dec1);

      const ctx = () => seedCtx("plutusData-cbor", i, { rootKind: pd.kind, byteLen: enc1.length });

      assert.deepEqual(dec1, pd, ctx());
      assert.deepEqual(enc2, enc1, `${ctx()} canonical re-encode byte mismatch`);

      const encDef = encodePlutusData(pd, { definiteArrays: true });
      const decDef = decodePlutusData(encDef);
      assert.deepEqual(decDef, pd, `${ctx()} definiteArrays decode mismatch`);
      assert.deepEqual(encodePlutusData(decDef), enc1, `${ctx()} canonicalization mismatch`);
    }
  });

  it(`verifies compareOutRef defines a strict total order across ${TRIALS} triples + MAX_SAFE_INTEGER & mixed-case hex`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0x8888_8888n);
    const txPool = Array.from({ length: 12 }, () => bytesToHex(rng.bytes(32)));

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

    for (let i = 0; i < TRIALS; i++) {
      const a = genRandomOutRef(rng, txPool);
      const b = rng.nextInt(10) === 0 ? { ...a } : genRandomOutRef(rng, txPool);
      const c = genRandomOutRef(rng, txPool);

      const ctx = () => seedCtx("compareOutRef", i, { a, b, c });

      assert.equal(compareOutRef(a, a), 0, ctx());
      assert.equal(compareOutRef(b, b), 0, ctx());
      assert.equal(compareOutRef(c, c), 0, ctx());

      const sgn = (x: number): number => (x < 0 ? -1 : x > 0 ? 1 : 0);
      const negSgn = (x: number): number => (x < 0 ? 1 : x > 0 ? -1 : 0);
      const ab = compareOutRef(a, b);
      const ba = compareOutRef(b, a);
      assert.equal(sgn(ab), negSgn(ba), ctx());

      const bc = compareOutRef(b, c);
      const cb = compareOutRef(c, b);
      assert.equal(sgn(bc), negSgn(cb), ctx());

      const ac = compareOutRef(a, c);
      const ca = compareOutRef(c, a);
      assert.equal(sgn(ac), negSgn(ca), ctx());

      const sameAB =
        a.transactionId.toLowerCase() === b.transactionId.toLowerCase() &&
        a.outputIndex === b.outputIndex;
      assert.equal(ab === 0, sameAB, ctx());

      const triple = [a, b, c].sort(compareOutRef);
      const x = triple[0]!;
      const y = triple[1]!;
      const z = triple[2]!;
      const xy = compareOutRef(x, y);
      const yz = compareOutRef(y, z);
      const xz = compareOutRef(x, z);
      assert.ok(xy <= 0 && yz <= 0 && xz <= 0, ctx());
      if (xy < 0 || yz < 0) {
        assert.ok(xz < 0, `${ctx()} strict transitivity violated`);
      } else {
        assert.equal(xz, 0, `${ctx()} equivalence transitivity violated`);
      }
    }
  });
});

// ----------------------------------------------------------------------------
// 8. Negative / Hostile CBOR Decode Fuzzer (500 trials per vector class)
// ----------------------------------------------------------------------------

describe("@cvs/core fuzz: negative / hostile decodePlutusData resilience", () => {
  const TRIALS = 500;

  it(`survives ${TRIALS} random byte buffers with zero hangs, zero stack overflows & valid round-trip if accepted`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0xdead_beefn);
    let rejected = 0;

    for (let i = 0; i < TRIALS; i++) {
      const len = i === 0 ? 0 : rng.intRange(1, 256);
      const buf = rng.bytes(len);
      try {
        const decoded = decodePlutusData(buf);
        // Any accidentally-valid random buffer must still re-encode cleanly without crashing
        const reencoded = encodePlutusData(decoded);
        assert.deepEqual(decodePlutusData(reencoded), decoded);
      } catch (err) {
        rejected++;
        assert.ok(
          err instanceof Error && !(err instanceof RangeError),
          seedCtx("cbor-random", i, { len, errName: err instanceof Error ? err.name : typeof err }),
        );
      }
    }
    assert.ok(rejected > 0, "expected hostile random byte buffers to be rejected");
  });

  it(`rejects ${TRIALS} truncated valid CBOR outputs, trailing-byte payloads & bit-flipped tags/lengths`, () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0xdead_c0den);

    for (let i = 0; i < TRIALS; i++) {
      const budget = { rem: 25 };
      const pd = genRandomPlutusData(rng, 4, budget);
      const enc = encodePlutusData(pd);
      assert.ok(enc.length >= 1);

      // (a) Truncated valid CBOR (strict prefix 0 .. enc.length - 1) MUST throw Error
      const cut = enc.length === 1 ? 0 : rng.intRange(0, enc.length - 1);
      const truncated = enc.subarray(0, cut);
      assert.throws(
        () => decodePlutusData(truncated),
        (err: unknown) => err instanceof Error && !(err instanceof RangeError),
        seedCtx("cbor-truncated", i, { origLen: enc.length, cut }),
      );

      // (b) Trailing garbage bytes appended to valid CBOR MUST throw Error
      const trailing = concatBytes([enc, rng.bytes(rng.intRange(1, 8))]);
      assert.throws(
        () => decodePlutusData(trailing),
        (err: unknown) =>
          err instanceof Error && err.message.includes("Trailing CBOR bytes"),
        seedCtx("cbor-trailing", i, { origLen: enc.length }),
      );

      // (c) Hostile tag / major-type / length / >64B definite byte string mutations
      const mutationKind = i % 6;
      let hostile: Uint8Array;
      if (mutationKind === 0) {
        // Unsupported major type 3 (text string) or 7 (float/simple)
        const major = rng.bool() ? 0x61 : 0xf4;
        hostile = new Uint8Array([major, 0x61]);
      } else if (mutationKind === 1) {
        // Unsupported CBOR tag (#6.0, #6.1, #6.50, #6.999, #6.1401)
        const badTags: readonly Uint8Array[] = [
          new Uint8Array([0xc0, 0x00]), // #6.0
          new Uint8Array([0xc1, 0x00]), // #6.1
          new Uint8Array([0xd8, 0x32, 0x00]), // #6.50
          new Uint8Array([0xd9, 0x03, 0xe7, 0x80]), // #6.999
          new Uint8Array([0xd9, 0x05, 0x79, 0x80]), // #6.1401
        ];
        hostile = badTags[rng.nextInt(badTags.length)]!;
      } else if (mutationKind === 2) {
        // Unsupported additional info 28, 29, or 30
        const major = rng.nextInt(7);
        const ai = rng.intRange(28, 30);
        hostile = new Uint8Array([(major << 5) | ai, 0x00, 0x00]);
      } else if (mutationKind === 3) {
        // Declared container length grossly exceeding remaining bytes (anti-OOM check)
        const major = [2, 4, 5][rng.nextInt(3)]!;
        hostile = new Uint8Array([(major << 5) | 26, 0x7f, 0xff, 0xff, 0xff, 0x00]);
      } else if (mutationKind === 4) {
        // Definite byte string > 64 bytes (violates PlutusData 64B chunk bound)
        const overLen = rng.intRange(65, 128);
        hostile = concatBytes([new Uint8Array([0x58, overLen]), rng.bytes(overLen)]);
      } else {
        // #6.121 Constr followed by non-array (e.g. int 0)
        hostile = new Uint8Array([0xd8, 0x79, 0x00]);
      }

      assert.throws(
        () => decodePlutusData(hostile),
        (err: unknown) => err instanceof Error && !(err instanceof RangeError),
        seedCtx("cbor-hostile-mutation", i, { mutationKind }),
      );
    }
  });

  it("rejects over-deep nested Constr/List payloads (depth > 64), maxNodes exhaustion & non-canonical indefinite encodings without stack overflow", () => {
    const rng = new SplitMix64(getFuzzSeed() ^ 0xfeed_facen);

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
        concatBytes([new Uint8Array([0x5f, 0x58, 0x41]), rng.bytes(65), new Uint8Array([0xff])]),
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
        concatBytes([new Uint8Array([0xc3, 0x58, 0x41]), rng.bytes(65)]),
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
