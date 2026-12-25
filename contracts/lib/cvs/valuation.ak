/// Unified Valuation v1 consumer helper (`CVS-CORE §4.2` + `CVS-MANAGED §3`).
/// Decodes ONLY `[magic, wire_version, claims, _evidence]` — never inspects opaque evidence!

use aiken/builtin
use aiken/collection/list
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use cvs/auth
use cvs/constants
use cvs/math
use cvs/types.{
  Asset, EpochAttested, NavBasis, OnChainSnapshot, StrategyNonceExternal,
  ValuationEnvelope, ValidityWindow,
}

pub type PortfolioNavResult {
  PortfolioNavResult {
    e_total: Int,
    gross_assets: Int,
    total_liabilities: Int,
    net_equity: Int,
  }
}

/// Resolve and validate a Mode 1 (`OnChainSnapshot`) or Mode 2 (`StrategyNonceExternal`)
/// `PortfolioNAV` claim from `tx.withdrawals` / `tx.redeemers` for `valuation_validator`.
/// Uses tag-1 projection on `claims: List<Data>` (skips `AssetPrice` / 6 `PriceAssertion` decoders!).
pub fn resolve_portfolio_nav(
  tx: Transaction,
  vault_id: PolicyId,
  underlying: Asset,
  idle_assets: Int,
  state_input_ref: OutputReference,
  strategy_nonce: Int,
  valuation_validator: ByteArray,
  max_valuation_age_ms: Int,
  tx_lower: Int,
  tx_upper: Int,
) -> PortfolioNavResult {
  let raw_env = auth.withdraw_zero_redeemer(tx, valuation_validator)
  expect ValuationEnvelope { magic, wire_version, claims, .. }: ValuationEnvelope =
    raw_env
  expect magic == constants.magic && wire_version == constants.wire_version
  expect list.length(claims) <= constants.max_valuation_claims
  let vid_d: Data = vault_id
  let und_d: Data = underlying
  expect [matched_d] =
    list.filter(
      claims,
      fn(c_raw: Data) {
        let Pair(tag, fields) = builtin.un_constr_data(c_raw)
        if tag == 1 {
          expect [cv_d, denom_d, ..] = fields
          cv_d == vid_d && denom_d == und_d
        } else {
          False
        }
      },
    )
  let Pair(_, fields) = builtin.un_constr_data(matched_d)
  expect [_cv, _dn, basis_d, val_d, gross_d, liab_d, net_d] = fields
  expect basis: NavBasis = basis_d
  expect ValidityWindow { valid_from, valid_to }: ValidityWindow = val_d
  expect gross_assets: Int = gross_d
  expect total_liabilities: Int = liab_d
  expect net_equity: Int = net_d
  expect valid_from <= tx_lower && tx_upper <= valid_to
  expect valid_to - valid_from <= max_valuation_age_ms
  expect math.valid_uqty(gross_assets)
  expect math.valid_uqty(total_liabilities)
  expect math.valid_sqty(net_equity)
  expect net_equity == gross_assets - total_liabilities
  let e_total =
    when basis is {
      OnChainSnapshot { state_ref } -> {
        expect state_ref == state_input_ref
        net_equity
      }
      StrategyNonceExternal { strategy_nonce: sn } -> {
        expect sn == strategy_nonce
        idle_assets + net_equity
      }
      EpochAttested { .. } ->
        fail @"Mode 3 EpochAttested NAV is reserved for LockEpochReady and CheckpointNAV"
    }
  PortfolioNavResult { e_total, gross_assets, total_liabilities, net_equity }
}
