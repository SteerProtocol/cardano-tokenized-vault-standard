/// Exact parity tests reproducing EVERY vector in `specs/vectors/math-vectors.json`
/// plus `aiken/fuzz` property-based tests for rounding safety, `ceil`-settled anti-loop, and anti-brick survival.

use aiken/fuzz
use aiken/primitive/bytearray
use cardano/address.{Address, VerificationKey}
use cvs/cip68
use cvs/math.{AccrualResult, BulkShareClaimResult, Quote}
use cvs/types.{FeeSchedule, FeeState, Healthy, Impaired}

fn dummy_schedule(
  entry_bps: Int,
  exit_bps: Int,
  management_bps: Int,
  performance_bps: Int,
) -> FeeSchedule {
  FeeSchedule {
    entry_bps,
    exit_bps,
    management_bps,
    performance_bps,
    fee_recipient: Address {
      payment_credential: VerificationKey(
        #"01010101010101010101010101010101010101010101010101010101",
      ),
      stake_credential: None,
    },
  }
}

// ----------------------------------------------------------------------------
// 1. Core Conversions & Markup Fees (Exact Parity with math-vectors.json)
// ----------------------------------------------------------------------------

test vec_bootstrap_deposit_virtual_shares_1000() {
  let q = math.quote_deposit(0, 0, 1, 1000, 0, 1_000_000)
  q == Quote { gross: 1_000_000, fee: 0, net: 1_000_000, shares: 1_000_000_000 }
}

test vec_deposit_with_50bps_entry_fee() {
  let q = math.quote_deposit(50_000_000, 48_000_000, 1, 1000, 50, 10_000_000)
  q == Quote {
    gross: 10_000_000,
    fee: 49_752,
    net: 9_950_248,
    shares: 9_552_436,
  }
}

test vec_mint_with_50bps_entry_fee() {
  let q = math.quote_mint(50_000_000, 48_000_000, 1, 1000, 50, 1_000_000)
  q == Quote {
    gross: 1_046_854,
    net: 1_041_645,
    fee: 5_209,
    shares: 1_000_000,
  }
}

test vec_withdraw_with_25bps_exit_fee() {
  let q = math.quote_withdraw(50_000_000, 48_000_000, 1, 1000, 25, 5_000_000)
  q == Quote {
    gross: 5_012_500,
    net: 5_000_000,
    fee: 12_500,
    shares: 4_812_101,
  }
}

test vec_redeem_with_25bps_exit_fee() {
  let q = math.quote_redeem(50_000_000, 48_000_000, 1, 1000, 25, 5_000_000)
  q == Quote {
    gross: 5_208_224,
    net: 5_195_235,
    fee: 12_989,
    shares: 5_000_000,
  }
}

test vec_18_decimal_128bit_deposit_and_redeem_no_profit() {
  let e = 100_000_000_000_000_000_000_000
  let s = 95_000_000_000_000_000_000_000
  let va = 1
  let vs = 1_000_000
  let gross = 12_345_000_000_000_000_000_000
  let dep = math.quote_deposit(e, s, va, vs, 100, gross)
  expect dep == Quote {
    gross,
    fee: 122_227_722_772_277_227_723,
    net: 12_222_772_277_227_722_772_277,
    shares: 11_611_633_663_366_336_755_890,
  }
  let red =
    math.quote_redeem(e + dep.net, s + dep.shares, va, vs, 100, dep.shares)
  and {
    red == Quote {
      gross: 12_222_772_277_227_722_772_276,
      fee: 121_017_547_299_284_383_884,
      net: 12_101_754_729_928_438_388_392,
      shares: dep.shares,
    },
    red.net < gross,
  }
}

test vec_dust_deposit_zero_shares() {
  let q = math.quote_deposit(10_000_000, 1_000, 1, 1, 0, 1)
  q.shares == 0
}

// ----------------------------------------------------------------------------
// 2. Unified owed_fees Accrual & Bulk ClaimFeeShares Parity Vectors
// ----------------------------------------------------------------------------

test vec_quarter_year_accrual_and_bulk_claim_fee_shares() {
  let sched = dummy_schedule(0, 0, 200, 2000)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1_000_000_000,
      hwm_num: 1,
      hwm_den: 1,
    }
  let res =
    math.accrue_fees(
      1_200_000_000,
      1_000_000_000,
      1,
      1000,
      Healthy,
      sched,
      Some(fs0),
      Some(1_000_000_000 + 7_889_400_000),
    )
  expect res == AccrualResult {
    f_mgmt: 6_000_000,
    f_perf: 38_799_800,
    f_total: 44_799_800,
    e_pre: 1_155_200_200,
    fees_pre: Some(
      FeeState {
        owed_fees: 44_799_800,
        fee_mgmt_rem: 0,
        last_fee_timestamp: 8_889_400_000,
        hwm_num: 1_155_200_201,
        hwm_den: 1_000_001_000,
      },
    ),
  }
  let claim =
    math.calc_claim_fee_shares(
      1_200_000_000,
      1_000_000_000,
      1,
      1000,
      44_799_800,
      44_799_800,
    )
  expect claim == BulkShareClaimResult {
    fee_shares: 38_781_022,
    f_settled: 44_799_800,
    owed_fees_next: 0,
    supply_next: 1_038_781_022,
  }
  expect Some(fs_pre) = res.fees_pre
  let fees_post =
    math.ratchet_hwm_on_reentry(
      Some(FeeState { ..fs_pre, owed_fees: claim.owed_fees_next }),
      1_200_000_000 - claim.owed_fees_next,
      claim.supply_next,
      1,
      1000,
    )
  expect fees_post == Some(
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 8_889_400_000,
      hwm_num: 1_200_000_001,
      hwm_den: 1_038_782_022,
    },
  )
  // Immediate dt = 0 accrual after ClaimFeeShares MUST yield zero phantom performance fee!
  let follow =
    math.accrue_fees(
      1_200_000_000,
      claim.supply_next,
      1,
      1000,
      Healthy,
      sched,
      fees_post,
      Some(8_889_400_000),
    )
  follow.f_perf == 0 && follow.f_mgmt == 0
}

test vec_high_share_count_bulk_claim_ceil_settled_anti_loop() {
  let sched = dummy_schedule(0, 0, 200, 2000)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let res =
    math.accrue_fees(
      1_200_000,
      1_000_000_000,
      1,
      1000,
      Healthy,
      sched,
      Some(fs0),
      Some(7_889_400_000),
    )
  expect res.f_mgmt == 6_000 && res.f_perf == 38_800 && res.f_total == 44_800
  expect res.e_pre == 1_155_200
  let claim =
    math.calc_claim_fee_shares(
      1_200_000,
      1_000_000_000,
      1,
      1000,
      44_800,
      44_800,
    )
  expect claim == BulkShareClaimResult {
    fee_shares: 38_781_168,
    f_settled: 44_800,
    owed_fees_next: 0,
    supply_next: 1_038_781_168,
  }
  expect Some(fs_pre) = res.fees_pre
  let fees_post =
    math.ratchet_hwm_on_reentry(
      Some(FeeState { ..fs_pre, owed_fees: claim.owed_fees_next }),
      1_200_000 - claim.owed_fees_next,
      claim.supply_next,
      1,
      1000,
    )
  fees_post == Some(
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 7_889_400_000,
      hwm_num: 1_200_001,
      hwm_den: 1_038_782_168,
    },
  )
}

test vec_genesis_mint1_virtual_hwm_anti_poisoning() {
  let sched = dummy_schedule(0, 0, 0, 2000)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let res =
    math.accrue_fees(1, 1, 1, 1000, Healthy, sched, Some(fs0), Some(1000))
  and {
    res.f_perf == 0,
    res.e_pre == 1,
    res.fees_pre == Some(
      FeeState {
        owed_fees: 0,
        fee_mgmt_rem: 0,
        last_fee_timestamp: 1000,
        hwm_num: 2,
        hwm_den: 1001,
      },
    ),
  }
}

fn run_600_steps(
  remaining: Int,
  t: Int,
  fs: FeeState,
  sched: FeeSchedule,
) -> (Int, Int) {
  if remaining == 0 {
    (fs.owed_fees, fs.fee_mgmt_rem)
  } else {
    let next_t = t + 1000
    let res =
      math.accrue_fees(
        10_000_000 + fs.owed_fees,
        10_000_000,
        1,
        1000,
        Healthy,
        sched,
        Some(fs),
        Some(next_t),
      )
    expect Some(next_fs) = res.fees_pre
    run_600_steps(remaining - 1, next_t, next_fs, sched)
  }
}

test vec_zero_griefing_fee_mgmt_rem_600_txs_vs_single_10min() {
  let sched = dummy_schedule(0, 0, 100, 0)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let (total_600, rem_600) = run_600_steps(600, 0, fs0, sched)
  let single =
    math.accrue_fees(
      10_000_000,
      10_000_000,
      1,
      1000,
      Healthy,
      sched,
      Some(fs0),
      Some(600_000),
    )
  expect Some(fs_single) = single.fees_pre
  and {
    total_600 == 1,
    rem_600 == 284_424_000_000_000,
    total_600 == fs_single.owed_fees,
    rem_600 == fs_single.fee_mgmt_rem,
  }
}

test vec_ten_year_idle_hyperbolic_cap_and_bulk_claim() {
  let sched = dummy_schedule(0, 0, 2000, 0)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1,
    }
  let res =
    math.accrue_fees(
      1_000_000_000,
      1_000_000_000,
      1,
      1000,
      Healthy,
      sched,
      Some(fs0),
      Some(315_576_000_000),
    )
  expect res.f_mgmt == 666_666_666 && res.e_pre == 333_333_334
  let claim =
    math.calc_claim_fee_shares(
      1_000_000_000,
      1_000_000_000,
      1,
      1000,
      666_666_666,
      666_666_666,
    )
  claim == BulkShareClaimResult {
    fee_shares: 2_000_001_987,
    f_settled: 666_666_666,
    owed_fees_next: 0,
    supply_next: 3_000_001_987,
  }
}

test vec_perf_fee_excess_capped_to_real_holder_equity_e1() {
  let sched = dummy_schedule(0, 0, 0, 2000)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1100,
      hwm_den: 11_000,
    }
  let res =
    math.accrue_fees(100, 100, 1000, 1000, Healthy, sched, Some(fs0), Some(1000))
  and {
    res.f_perf == 20,
    res.e_pre == 80,
    res.fees_pre == Some(
      FeeState {
        owed_fees: 20,
        fee_mgmt_rem: 0,
        last_fee_timestamp: 1000,
        hwm_num: 1080,
        hwm_den: 1100,
      },
    ),
  }
}

test vec_nav_circuit_breaker_per_share_virtual_nav() {
  // Anchored at 1.000 (100_001 / 100_001); 5% deviation limit (500 bps)
  // After 90% redemptions, remaining 10% at 1.04x stays INSIDE 5% CB (no redemption amplification!)
  let inside =
    math.nav_within_circuit_breaker(10_400, 10_000, 1, 1, 100_001, 100_001, 500)
  // 10% jump (1.10x) triggers 5% CB!
  let outside =
    math.nav_within_circuit_breaker(11_000, 10_000, 1, 1, 100_001, 100_001, 500)
  inside && !outside
}

// ----------------------------------------------------------------------------
// 3. Property-Based Fuzz Tests (`aiken/fuzz`)
// ----------------------------------------------------------------------------

test prop_deposit_then_redeem_never_profits(
  (e, s, gross, bps) via fuzz.tuple4(
    fuzz.int_between(0, 1_000_000_000_000),
    fuzz.int_between(0, 1_000_000_000_000),
    fuzz.int_between(1, 100_000_000_000),
    fuzz.int_between(0, 5000),
  ),
) {
  let dep = math.quote_deposit(e, s, 1, 1000, bps, gross)
  if dep.shares == 0 {
    True
  } else {
    let red = math.quote_redeem(e + dep.net, s + dep.shares, 1, 1000, bps, dep.shares)
    red.net <= gross
  }
}

test prop_mint_then_withdraw_never_profits(
  (e, s, shares, bps) via fuzz.tuple4(
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(1, 100_000_000),
    fuzz.int_between(0, 5000),
  ),
) {
  let m = math.quote_mint(e, s, 1, 1000, bps, shares)
  let w = math.quote_withdraw(e + m.net, s + m.shares, 1, 1000, bps, m.gross)
  w.shares >= shares
}

// ----------------------------------------------------------------------------
// 4. CIP-68 Hex Encoding Helper (`cip68.to_lower_hex`)
// ----------------------------------------------------------------------------

test cip68_to_lower_hex_emits_strict_lowercase() {
  let expected_28 =
    bytearray.concat(
      "deadbeef0123456789abcdef0000",
      "0000000000000000000000000000",
    )
  and {
    cip68.to_lower_hex(#"") == "",
    cip68.to_lower_hex(#"00090a0f10abfeff") == "00090a0f10abfeff",
    cip68.to_lower_hex(
      #"deadbeef0123456789abcdef00000000000000000000000000000000",
    ) == expected_28,
  }
}

// ----------------------------------------------------------------------------
// 5. Fee Accrual Guard Branches & Fuzz Properties
// ----------------------------------------------------------------------------

test accrue_fees_guard_skip_branches() {
  let active_sched = dummy_schedule(0, 0, 200, 2000)
  let zero_sched = dummy_schedule(50, 25, 0, 0)
  let fs0 =
    FeeState {
      owed_fees: 100,
      fee_mgmt_rem: 42,
      last_fee_timestamp: 1_000,
      hwm_num: 1,
      hwm_den: 1000,
    }
  // Impaired skips accrual AND advances timestamp
  let r_imp =
    math.accrue_fees(
      10_000_000,
      10_000_000,
      1,
      1000,
      Impaired,
      active_sched,
      Some(fs0),
      Some(50_000),
    )
  // Zero supply skips accrual AND advances timestamp
  let r_zero_s =
    math.accrue_fees(
      100,
      0,
      1,
      1000,
      Healthy,
      active_sched,
      Some(fs0),
      Some(50_000),
    )
  // Entry/exit-only vault (mgmt == 0 && perf == 0) never requires tx_lower_opt
  let r_no_time =
    math.accrue_fees(
      10_000_000,
      10_000_000,
      1,
      1000,
      Healthy,
      zero_sched,
      Some(fs0),
      None,
    )
  and {
    r_imp.f_total == 0,
    r_imp.fees_pre == Some(FeeState { ..fs0, last_fee_timestamp: 50_000 }),
    r_zero_s.f_total == 0,
    r_zero_s.fees_pre == Some(FeeState { ..fs0, last_fee_timestamp: 50_000 }),
    r_no_time.f_total == 0,
    r_no_time.fees_pre == Some(fs0),
  }
}

test prop_ceil_settled_claim_fee_shares_anti_loop(
  (e_hold, supply, owed, va, vs) via fuzz.tuple5(
    fuzz.int_between(1, 10_000_000_000),
    fuzz.int_between(1, 10_000_000_000),
    fuzz.int_between(1, 500_000_000),
    fuzz.int_between(1, 10_000),
    fuzz.int_between(1, 10_000),
  ),
) {
  let e_total = e_hold + owed
  let first_shares = math.convert_to_shares_down(owed, e_hold, supply, va, vs)
  if first_shares == 0 {
    True
  } else {
    let res =
      math.calc_claim_fee_shares(e_total, supply, va, vs, owed, owed)
    let e_hold_2 = e_total - res.owed_fees_next
    // 1. Immediate dt = 0 retry on remaining dust MUST yield 0 shares!
    let retry_shares =
      math.convert_to_shares_down(
        res.owed_fees_next,
        e_hold_2,
        res.supply_next,
        va,
        vs,
      )
    // 2. Zero protocol arbitrage: redeeming fee_shares immediately returns <= f_settled
    let redeemed =
      math.quote_redeem(e_hold_2, res.supply_next, va, vs, 0, res.fee_shares).net
    // 3. Zero holder dilution: post-claim virtual NAV per share >= pre-claim virtual NAV per share
    let non_dilutive =
      ( e_hold_2 + va ) * ( supply + vs ) >= ( e_hold + va ) * (
        res.supply_next + vs
      )
    // 4. Zero dt = 0 phantom performance-fee loop after post-claim HWM max-ratchet!
    let fs_pre =
      FeeState {
        owed_fees: owed,
        fee_mgmt_rem: 0,
        last_fee_timestamp: 1_000,
        hwm_num: e_hold + va,
        hwm_den: supply + vs,
      }
    let fees_post =
      math.ratchet_hwm_on_reentry(
        Some(FeeState { ..fs_pre, owed_fees: res.owed_fees_next }),
        e_hold_2,
        res.supply_next,
        va,
        vs,
      )
    let follow =
      math.accrue_fees(
        e_total,
        res.supply_next,
        va,
        vs,
        Healthy,
        dummy_schedule(0, 0, 0, 2000),
        fees_post,
        Some(1_000),
      )
    and {
      res.f_settled <= owed,
      res.owed_fees_next >= 0,
      retry_shares == 0,
      redeemed <= res.f_settled,
      non_dilutive,
      follow.f_perf == 0,
    }
  }
}

test prop_accrue_fees_never_bricks_even_after_100_years(
  (e_hold, supply, dt, mgmt, perf) via fuzz.tuple5(
    fuzz.int_between(1, 100_000_000_000),
    fuzz.int_between(1, 100_000_000_000),
    fuzz.int_between(0, 3_155_760_000_000),
    fuzz.int_between(0, 2000),
    fuzz.int_between(0, 5000),
  ),
) {
  let sched = dummy_schedule(0, 0, mgmt, perf)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 10_000,
    }
  let res =
    math.accrue_fees(e_hold, supply, 1, 1000, Healthy, sched, Some(fs0), Some(dt))
  res.e_pre >= 1 && res.f_total < e_hold
}

// ----------------------------------------------------------------------------
// 6. Pro-Rata Epoch `calc_partial_fill` Parity & Fuzz Tests (`CVS-ASYNC §7.4`)
// ----------------------------------------------------------------------------

test partial_fill_full_ratio_ignores_allow_flag() {
  and {
    math.calc_partial_fill(1_000, 1, 1, 500, False) == (1_000, 0),
    math.calc_partial_fill(1_000, 10_000, 10_000, 500, True) == (1_000, 0),
    math.calc_partial_fill(1, 5, 5, 100, False) == (1, 0),
  }
}

test partial_fill_disallowed_returns_zero_filled() {
  and {
    math.calc_partial_fill(1_000, 1, 2, 0, False) == (0, 1_000),
    math.calc_partial_fill(1_000, 999, 1_000, 10, False) == (0, 1_000),
  }
}

test partial_fill_zero_numerator_returns_zero_filled() {
  and {
    math.calc_partial_fill(1_000, 0, 1, 0, True) == (0, 1_000),
    math.calc_partial_fill(1_000, 0, 10, 500, True) == (0, 1_000),
    math.calc_partial_fill(100, 0, 10, 500, True) == (0, 100),
    math.calc_partial_fill(1_000, 0, 1, 0, False) == (0, 1_000),
  }
}

test partial_fill_sybil_floor_down_cap_and_dust_skip() {
  // offered=1000, ratio=9/10 -> raw_filled=900, raw_rem=100 < D_min=250 -> floor down to (750, 250)!
  let floored = math.calc_partial_fill(1_000, 9, 10, 250, True)
  // offered=250 <= D_min=250 -> cannot partially fill -> (0, 250)
  let eq_dmin = math.calc_partial_fill(250, 9, 10, 250, True)
  // offered=100 < D_min=250 -> cannot partially fill -> (0, 100)
  let below_dmin = math.calc_partial_fill(100, 9, 10, 250, True)
  // offered=1000, ratio=1/2 -> raw_filled=500, raw_rem=500 >= D_min=250 -> standard (500, 500)
  let standard = math.calc_partial_fill(1_000, 1, 2, 250, True)
  // Boundary: offered=251, ratio=99/100 -> raw_filled=248, raw_rem=3 < 250 -> (1, 250)
  let one_above = math.calc_partial_fill(251, 99, 100, 250, True)
  // Tiny offered where raw_filled=0 (offered=1, ratio=1/2) -> (0, 1)
  let raw_zero = math.calc_partial_fill(1, 1, 2, 0, True)
  and {
    floored == (750, 250),
    eq_dmin == (0, 250),
    below_dmin == (0, 100),
    standard == (500, 500),
    one_above == (1, 250),
    raw_zero == (0, 1),
  }
}

test prop_partial_fill_sybil_resistance_and_conservation(
  (offered, fill_num, fill_den, d_min) via fuzz.tuple4(
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(0, 10_000),
    fuzz.int_between(1, 10_000),
    fuzz.int_between(0, 100_000),
  ),
) {
  let num =
    if fill_num > fill_den {
      fill_den
    } else {
      fill_num
    }
  let (filled, rem) = math.calc_partial_fill(offered, num, fill_den, d_min, True)
  let raw_filled = offered * num / fill_den
  and {
    filled >= 0,
    rem >= 0,
    filled + rem == offered,
    // Sybil resistance: filled NEVER exceeds floor(offered * num / den)!
    filled <= raw_filled,
    // Dust-floor guarantee: whenever partially filled (filled > 0 && rem > 0), rem >= d_min!
    filled == 0 || rem == 0 || rem >= d_min,
  }
}
