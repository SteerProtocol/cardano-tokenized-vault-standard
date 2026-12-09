/// Managed-vault Unified Valuation v2 consumer (`CVS-MANAGED §3.6, §4.4, §4.7`).
/// Supports Mode 1 (`OnChainSnapshot`), Mode 2 (`StrategyNonceExternal`), AND
/// Mode 3 (`EpochAttested`) whenever `state.epoch` is in `Sealed (1)` or `Realizing (2)`.
/// Uses compact `builtin.un_constr_data` projection across `ValuationEnvelope`, `PortfolioNAV`,
/// `NavBasis`, `ValidityWindow`, and `EpochState` (zero generated struct decoders!).

use aiken/builtin
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use cvs/auth
use cvs/constants
use cvs/math

fn find_unique_nav_claim(
  claims: List<Data>,
  vid_d: Data,
  und_d: Data,
  found: Option<List<Data>>,
  count: Int,
) -> List<Data> {
  when claims is {
    [] -> {
      expect count <= constants.max_valuation_claims
      expect Some(rest) = found
      rest
    }
    [c_raw, ..tail] -> {
      let Pair(tag, fields) = builtin.un_constr_data(c_raw)
      let next_found =
        if tag == 1 {
          expect [cv_d, denom_d, ..rest] = fields
          if cv_d == vid_d && denom_d == und_d {
            expect None = found
            Some(rest)
          } else {
            found
          }
        } else {
          found
        }
      find_unique_nav_claim(tail, vid_d, und_d, next_found, count + 1)
    }
  }
}

/// Resolve and validate a `PortfolioNAV` claim for `managed_logic::CheckpointNAV`.
/// Enforces:
/// - `Withdraw(Script(valuation_validator)) == 0` with `ValuationEnvelope` header & `<= 16` claims
/// - Unique Tag-1 `PortfolioNAV` claim matching `(vault_id, underlying)`
/// - Half-open freshness containment `valid_from <= tx_lower < tx_upper <= valid_to`
/// - TTL ceiling `valid_to - valid_from <= max_valuation_age_ms`
/// - Signed equity identity `net_equity == gross_assets - total_liabilities` (zero double-counting!)
/// - Mode 1 (`OnChainSnapshot(state_input_ref)`): `e_total = net_equity`
/// - Mode 2 (`StrategyNonceExternal(strategy_nonce)`): `e_total = idle_assets + net_equity`
/// - Mode 3 (`EpochAttested(ep_id, sealed_seq, strategy_nonce)`): requires `epoch_opt == Some(ep)`
///   with `ep.phase ∈ {Sealed (1), Realizing (2)}`, `ep.epoch_id == ep_id`, `ep.sealed_sequence == Some(sealed_seq)`,
///   and `e_total = idle_assets + net_equity`.
/// Returns `(e_total, total_liabilities)`.
pub fn resolve_portfolio_nav_managed(
  tx: Transaction,
  vault_id: PolicyId,
  state_ref_d: Data,
  und_d: Data,
  valuation_validator: ByteArray,
  max_valuation_age_ms: Int,
  idle_assets: Int,
  strategy_nonce: Int,
  epoch_opt: Option<Data>,
  tx_lower: Int,
  tx_upper: Int,
) -> (Int, Int) {
  let raw_env = auth.withdraw_zero_redeemer(tx, valuation_validator)
  let Pair(env_tag, env_fields) = builtin.un_constr_data(raw_env)
  expect env_tag == 0
  expect [m_d, v_d, claims_d, _ev_d] = env_fields
  expect
    builtin.un_b_data(m_d) == constants.magic && builtin.un_i_data(v_d) == constants.wire_version
  let claims = builtin.un_list_data(claims_d)
  let nav_rest =
    find_unique_nav_claim(claims, builtin.b_data(vault_id), und_d, None, 0)
  expect [basis_d, val_d, gross_d, liab_d, net_d] = nav_rest
  let Pair(vw_tag, vw_fields) = builtin.un_constr_data(val_d)
  expect vw_tag == 0
  expect [vf_d, vt_d] = vw_fields
  let valid_from = builtin.un_i_data(vf_d)
  let valid_to = builtin.un_i_data(vt_d)
  let gross_assets = builtin.un_i_data(gross_d)
  let total_liabilities = builtin.un_i_data(liab_d)
  let net_equity = builtin.un_i_data(net_d)
  expect
    valid_from >= 0 && valid_to <= constants.posix_ms_max && valid_from <= tx_lower && tx_upper <= valid_to && valid_to - valid_from <= max_valuation_age_ms
  expect
    math.valid_uqty(gross_assets) && math.valid_uqty(total_liabilities) && math.valid_sqty(
      net_equity,
    ) && net_equity == gross_assets - total_liabilities
  let e_total =
    when builtin.un_constr_data(basis_d) is {
      Pair(0, [sr_d]) -> {
        expect sr_d == state_ref_d
        net_equity
      }
      Pair(1, [sn_d]) -> {
        expect builtin.un_i_data(sn_d) == strategy_nonce
        idle_assets + net_equity
      }
      Pair(2, [ep_id_d, sseq_d, sn_d]) -> {
        expect builtin.un_i_data(sn_d) == strategy_nonce
        expect Some(ep_raw) = epoch_opt
        // Partial EpochState projection: [0: epoch_id, 1: phase, 2: sealed_at, 3: sealed_sequence, ..]
        let Pair(ep_tag, ep_fields) = builtin.un_constr_data(ep_raw)
        expect ep_tag == 0
        expect [st_ep_id_d, phase_d, _sealed_at_d, st_sseq_d, ..] = ep_fields
        expect Pair(phase_tag, []) = builtin.un_constr_data(phase_d)
        expect phase_tag == 1 || phase_tag == 2
        expect
          st_ep_id_d == ep_id_d && st_sseq_d == builtin.constr_data(0, [sseq_d])
        idle_assets + net_equity
      }
      _ -> fail
    }
  (e_total, total_liabilities)
}
