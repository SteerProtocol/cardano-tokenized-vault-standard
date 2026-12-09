/// Exact arbitrary-precision ERC-4626/7540 conversions, markup fees,
/// Unified `owed_fees` accrual, virtual-offset HWM, and `ceil`-settled bulk ClaimFeeShares.
/// Implements `specs/CVS-CORE.md §4–§5` verbatim.

use cvs/constants
use cvs/types.{FeeSchedule, FeeState, HealthState, Healthy}

pub type Quote {
  Quote { gross: Int, net: Int, fee: Int, shares: Int }
}

pub type AccrualResult {
  AccrualResult {
    f_mgmt: Int,
    f_perf: Int,
    f_total: Int,
    e_pre: Int,
    fees_pre: Option<FeeState>,
  }
}

pub type BulkShareClaimResult {
  BulkShareClaimResult {
    fee_shares: Int,
    f_settled: Int,
    owed_fees_next: Int,
    supply_next: Int,
  }
}

pub fn valid_uqty(x: Int) -> Bool {
  x >= 0 && x <= constants.uqty_max
}

pub fn valid_uqty_pos(x: Int) -> Bool {
  x >= 1 && x <= constants.uqty_max
}

pub fn valid_sqty(x: Int) -> Bool {
  x >= -constants.uqty_max && x <= constants.uqty_max
}

pub fn ceil_div(n: Int, d: Int) -> Int {
  expect n >= 0 && d > 0
  if n == 0 {
    0
  } else {
    ( n + d - 1 ) / d
  }
}

pub fn fee_raw(n: Int, bps: Int) -> Int {
  ceil_div(n * bps, constants.bps_denom)
}

pub fn fee_total(g: Int, bps: Int) -> Int {
  ceil_div(g * bps, constants.bps_denom + bps)
}

pub fn convert_to_shares_down(
  assets: Int,
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
) -> Int {
  assets * ( s + vs ) / ( e + va )
}

pub fn convert_to_shares_up(
  assets: Int,
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
) -> Int {
  ceil_div(assets * ( s + vs ), e + va)
}

pub fn convert_to_assets_down(
  shares: Int,
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
) -> Int {
  shares * ( e + va ) / ( s + vs )
}

pub fn convert_to_assets_up(
  shares: Int,
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
) -> Int {
  ceil_div(shares * ( e + va ), s + vs)
}

pub fn quote_deposit(
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
  entry_bps: Int,
  gross: Int,
) -> Quote {
  let fee = fee_total(gross, entry_bps)
  let net = gross - fee
  let shares = convert_to_shares_down(net, e, s, va, vs)
  Quote { gross, net, fee, shares }
}

pub fn quote_mint(
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
  entry_bps: Int,
  shares: Int,
) -> Quote {
  let net = convert_to_assets_up(shares, e, s, va, vs)
  let fee = fee_raw(net, entry_bps)
  Quote { gross: net + fee, net, fee, shares }
}

pub fn quote_withdraw(
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
  exit_bps: Int,
  net: Int,
) -> Quote {
  let fee = fee_raw(net, exit_bps)
  let gross = net + fee
  let shares = convert_to_shares_up(gross, e, s, va, vs)
  Quote { gross, net, fee, shares }
}

pub fn quote_redeem(
  e: Int,
  s: Int,
  va: Int,
  vs: Int,
  exit_bps: Int,
  shares: Int,
) -> Quote {
  let gross = convert_to_assets_down(shares, e, s, va, vs)
  let fee = fee_total(gross, exit_bps)
  Quote { gross, net: gross - fee, fee, shares }
}

pub fn owed_fees_of(fees: Option<FeeState>) -> Int {
  when fees is {
    None -> 0
    Some(fs) -> fs.owed_fees
  }
}

/// Unified `owed_fees` management + virtual-offset HWM performance fee accrual (`CVS-CORE §5.1`).
/// Zero share minting and zero `fee_output` on user transactions!
pub fn accrue_fees(
  e_total: Int,
  supply: Int,
  va: Int,
  vs: Int,
  health: HealthState,
  schedule: FeeSchedule,
  fees_in: Option<FeeState>,
  tx_lower_opt: Option<Int>,
) -> AccrualResult {
  when fees_in is {
    None ->
      AccrualResult {
        f_mgmt: 0,
        f_perf: 0,
        f_total: 0,
        e_pre: e_total,
        fees_pre: None,
      }
    Some(fs) -> {
      let e_hold_0 = e_total - fs.owed_fees
      if schedule.management_bps == 0 && schedule.performance_bps == 0 {
        AccrualResult {
          f_mgmt: 0,
          f_perf: 0,
          f_total: 0,
          e_pre: e_hold_0,
          fees_pre: Some(fs),
        }
      } else {
        expect Some(tx_lower) = tx_lower_opt
        expect tx_lower >= fs.last_fee_timestamp
        if supply == 0 || e_hold_0 <= 0 || health != Healthy {
          AccrualResult {
            f_mgmt: 0,
            f_perf: 0,
            f_total: 0,
            e_pre: e_hold_0,
            fees_pre: Some(FeeState { ..fs, last_fee_timestamp: tx_lower }),
          }
        } else {
          let dt = tx_lower - fs.last_fee_timestamp
          let (f_mgmt, rem_next) =
            if schedule.management_bps > 0 && dt > 0 {
              let num =
                fs.fee_mgmt_rem + e_hold_0 * schedule.management_bps * dt
              let raw_mgmt = num / constants.mgmt_fee_denom
              if raw_mgmt >= e_hold_0 {
                // Long-idle hyperbolic anti-brick cap: strictly < e_hold_0
                let capped =
                  e_hold_0 * schedule.management_bps * dt / (
                    constants.mgmt_fee_denom + schedule.management_bps * dt
                  )
                (capped, 0)
              } else {
                (raw_mgmt, num % constants.mgmt_fee_denom)
              }
            } else {
              (0, fs.fee_mgmt_rem)
            }
          let e_1 = e_hold_0 - f_mgmt
          let (f_perf, triggered_high) =
            if schedule.performance_bps > 0 && ( e_1 + va ) * fs.hwm_den > (
              supply + vs
            ) * fs.hwm_num {
              let x_hwm = ceil_div(( supply + vs ) * fs.hwm_num, fs.hwm_den)
              let raw_excess =
                if e_1 + va > x_hwm {
                  e_1 + va - x_hwm
                } else {
                  0
                }
              // Cap excess profit strictly to real holder equity e_1!
              let excess =
                if raw_excess > e_1 {
                  e_1
                } else {
                  raw_excess
                }
              (excess * schedule.performance_bps / constants.bps_denom, True)
            } else {
              (0, False)
            }
          let f_total = f_mgmt + f_perf
          let owed_next = fs.owed_fees + f_total
          expect valid_uqty(owed_next)
          let e_pre = e_hold_0 - f_total
          let (hwm_num_next, hwm_den_next) =
            if triggered_high {
              let hn = e_pre + va
              let hd = supply + vs
              expect valid_uqty(hn) && valid_uqty(hd)
              (hn, hd)
            } else {
              (fs.hwm_num, fs.hwm_den)
            }
          AccrualResult {
            f_mgmt,
            f_perf,
            f_total,
            e_pre,
            fees_pre: Some(
              FeeState {
                owed_fees: owed_next,
                fee_mgmt_rem: rem_next,
                last_fee_timestamp: tx_lower,
                hwm_num: hwm_num_next,
                hwm_den: hwm_den_next,
              },
            ),
          }
        }
      }
    }
  }
}

/// Bulk protocol ClaimFeeShares (`CVS-CORE §5.2`) — virtual-offset `ceil`-settled pricing!
/// Mathematically guarantees zero holder dilution (even post-drawdown), zero protocol arbitrage,
/// zero `dt = 0` retry loop (`retry_shares == 0`), and pairs with post-claim HWM max-ratchet.
pub fn calc_claim_fee_shares(
  e_total: Int,
  supply: Int,
  va: Int,
  vs: Int,
  owed_fees: Int,
  claim_amount: Int,
) -> BulkShareClaimResult {
  expect supply > 0
  expect claim_amount >= 1 && claim_amount <= owed_fees
  let e_hold = e_total - owed_fees
  expect e_hold > 0
  let fee_shares = convert_to_shares_down(claim_amount, e_hold, supply, va, vs)
  expect fee_shares >= 1
  let f_settled = convert_to_assets_up(fee_shares, e_hold, supply, va, vs)
  expect f_settled >= 1 && f_settled <= claim_amount
  let supply_next = supply + fee_shares
  expect valid_uqty(supply_next)
  BulkShareClaimResult {
    fee_shares,
    f_settled,
    owed_fees_next: owed_fees - f_settled,
    supply_next,
  }
}

/// HWM max-ratchet (used on re-entry `S_0 == 0 -> S' > 0` AND post-`ClaimFeeShares`!).
pub fn ratchet_hwm_on_reentry(
  fees_opt: Option<FeeState>,
  e_post: Int,
  s_post: Int,
  va: Int,
  vs: Int,
) -> Option<FeeState> {
  when fees_opt is {
    None -> None
    Some(fs) -> {
      let hn = e_post + va
      let hd = s_post + vs
      if hn * fs.hwm_den > hd * fs.hwm_num {
        expect valid_uqty(hn) && valid_uqty(hd)
        Some(FeeState { ..fs, hwm_num: hn, hwm_den: hd })
      } else {
        Some(fs)
      }
    }
  }
}

/// Per-share virtual NAV circuit breaker check (`CVS-MANAGED §3.7`).
pub fn nav_within_circuit_breaker(
  e_hold_0: Int,
  supply: Int,
  va: Int,
  vs: Int,
  anchor_num: Int,
  anchor_den: Int,
  max_nav_deviation_bps: Int,
) -> Bool {
  if max_nav_deviation_bps == 0 || supply == 0 {
    True
  } else {
    let lhs = ( e_hold_0 + va ) * anchor_den
    let rhs = ( supply + vs ) * anchor_num
    let diff =
      if lhs >= rhs {
        lhs - rhs
      } else {
        rhs - lhs
      }
    diff * constants.bps_denom <= rhs * max_nav_deviation_bps
  }
}

/// Pro-Rata Epoch Partial Fill with Sybil-resistant floor-down cap (`CVS-ASYNC §7.4`).
/// Returns `(filled, remainder)` matching `@cvs/core:calcPartialFill` verbatim:
/// - Full fill (`raw_rem == 0`): `(offered, 0)` (permitted even when `!allow_partial_fill`)
/// - Partial fill disallowed (`!allow_partial_fill`): `(0, offered)`
/// - Dust remainder (`0 < raw_rem < min_partial_remainder`):
///   - `offered <= min_partial_remainder` -> `(0, offered)`
///   - `offered > min_partial_remainder` -> `(offered - min_partial_remainder, min_partial_remainder)`
/// - Standard partial fill (`raw_rem >= min_partial_remainder`): `(raw_filled, raw_rem)`
pub fn calc_partial_fill(
  offered: Int,
  fill_num: Int,
  fill_den: Int,
  min_partial_remainder: Int,
  allow_partial_fill: Bool,
) -> (Int, Int) {
  expect offered >= 1 && min_partial_remainder >= 0 && fill_den >= 1
  expect fill_num >= 0 && fill_num <= fill_den
  let raw_filled = offered * fill_num / fill_den
  let raw_rem = offered - raw_filled
  if raw_rem == 0 {
    (offered, 0)
  } else if !allow_partial_fill {
    (0, offered)
  } else if raw_rem < min_partial_remainder {
    if offered <= min_partial_remainder {
      (0, offered)
    } else {
      (offered - min_partial_remainder, min_partial_remainder)
    }
  } else {
    (raw_filled, raw_rem)
  }
}
