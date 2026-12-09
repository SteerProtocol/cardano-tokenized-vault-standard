/// Isolated CVS-3 Mode 1 Deterministic Valuation Provider for Liqwid V2 `qToken` Markets (Plutus V3).
///
/// Parameterized strictly by `LiqwidMarketConfig` (never `vault_id`) and supports BOTH
/// CVS-WIRE-3 Unified Valuation v2 claim kinds in one withdraw-zero script:
/// - **Tag 0 (`AssetPrice`):** Deterministic `qToken` quotes (`ConvertToShares`, `ConvertToAssets`,
///   `PreviewRedeem`) denominated in `config.underlying` with unique `(tag, input)` queries.
/// - **Tag 1 (`PortfolioNAV`, `OnChainSnapshot(state_ref)`):** Deterministic 1-tx vault NAV for any
///   `ManagedVault` holding `idle_assets` + Liqwid `qToken`s (`position_slots == []`, strict
///   `without_underlying_and_ada` exhaustiveness rejecting any unpriced stray token).

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential, Script}
use cardano/assets
use cardano/certificate.{Certificate}
use cardano/transaction.{Input, Transaction}
use liqwid/market
use liqwid/types.{
  LiqwidMarketConfig, LiqwidMarketState, cvs_magic, cvs_wire_version,
  max_valuation_claims, token_state,
}

fn decode_validity_window(val_d: Data) -> (Int, Int) {
  let Pair(tag, fields) = builtin.un_constr_data(val_d)
  expect tag == 0
  expect [vf_d, vt_d] = fields
  let valid_from = builtin.un_i_data(vf_d)
  let valid_to = builtin.un_i_data(vt_d)
  expect
    market.valid_posix_ms(valid_from) && market.valid_posix_ms(valid_to) && valid_from < valid_to
  (valid_from, valid_to)
}

fn verify_price_assertions(
  assertions: List<Data>,
  seen: List<(Int, Int)>,
  rate_num: Int,
  rate_den: Int,
) -> Bool {
  when assertions is {
    [] -> True
    [a_raw, ..rest] -> {
      let Pair(tag, a_fields) = builtin.un_constr_data(a_raw)
      expect [in_d, out_d] = a_fields
      let in_qty = builtin.un_i_data(in_d)
      let out_qty = builtin.un_i_data(out_d)
      expect market.valid_uqty(in_qty) && market.valid_uqty(out_qty)
      let key = (tag, in_qty)
      expect !list.has(seen, key)
      let matched =
        if tag == 0 {
          // ConvertToShares { assets_in, shares_out }
          out_qty == market.floor_div(in_qty * rate_den, rate_num)
        } else if tag == 1 || tag == 5 {
          // ConvertToAssets (1) & PreviewRedeem (5): floor(q * num / den)
          out_qty == market.floor_div(in_qty * rate_num, rate_den)
        } else {
          False
        }
      expect matched
      verify_price_assertions(rest, [key, ..seen], rate_num, rate_den)
    }
  }
}

fn verify_asset_price_claim(
  fields: List<Data>,
  config: LiqwidMarketConfig,
  m_state: LiqwidMarketState,
  market_deadline: Int,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  expect [market_d, subject_d, denom_d, val_d, assertions_d] = fields
  let expected_und_d: Data = config.underlying
  expect
    market_d == market.native_asset_d(config.state_token_policy, #"") && subject_d == market.native_asset_d(
      config.qtoken_policy,
      #"",
    ) && denom_d == expected_und_d
  let (valid_from, valid_to) = decode_validity_window(val_d)
  expect
    valid_from <= tx_lower && tx_upper <= valid_to && valid_to <= market_deadline
  let assertions = builtin.un_list_data(assertions_d)
  let n_assert = list.length(assertions)
  expect n_assert >= 1 && n_assert <= max_valuation_claims
  verify_price_assertions(assertions, [], m_state.rate_num, m_state.rate_den)
}

fn find_input_exclusive_d(tx: Transaction, ref_d: Data) -> Input {
  let matches =
    fn(i: Input) {
      let r_d: Data = i.output_reference
      r_d == ref_d
    }
  when
    (list.filter(tx.inputs, matches), list.filter(tx.reference_inputs, matches))
  is {
    ([single], []) -> single
    ([], [single]) -> single
    _ -> fail
  }
}

fn verify_portfolio_nav_claim(
  fields: List<Data>,
  config: LiqwidMarketConfig,
  m_state: LiqwidMarketState,
  market_deadline: Int,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  expect [vid_d, denom_d, basis_d, val_d, gross_d, liab_d, net_d] = fields
  let vault_id = builtin.un_b_data(vid_d)
  let expected_und_d: Data = config.underlying
  expect
    market.valid_hash28(vault_id) && vault_id != config.qtoken_policy && denom_d == expected_und_d
  // Basis MUST be Mode 1 OnChainSnapshot(state_ref) (Tag 0).
  let Pair(b_tag, b_fields) = builtin.un_constr_data(basis_d)
  expect b_tag == 0
  expect [state_ref_d] = b_fields
  let (valid_from, valid_to) = decode_validity_window(val_d)
  expect
    valid_from <= tx_lower && tx_upper <= valid_to && valid_to <= market_deadline
  // Authenticate vault ConfigDatum (underlying matches config, underlying_cip113 == None, ManagedVault).
  let cfg = market.load_vault_config_exclusive(tx, vault_id, config.underlying)
  expect Some(max_val_age) = cfg.max_valuation_age_ms_opt
  expect valid_to - valid_from <= max_val_age
  // Authenticate vault StateDatum (`position_slots == []`) and enforce strict token exhaustiveness.
  let state_in = find_input_exclusive_d(tx, state_ref_d)
  let idle_assets =
    market.decode_managed_state_empty_slots(
      state_in.output,
      vault_id,
      cfg.cfg_ver,
      cfg.expected_state_addr_d,
    )
  let q_held =
    assets.quantity_of(state_in.output.value, config.qtoken_policy, #"")
  let expected_tokens =
    assets.from_asset(vault_id, token_state, 1)
      |> assets.add(config.qtoken_policy, #"", q_held)
  expect
    market.without_underlying_and_ada(state_in.output.value, config.underlying) == expected_tokens
  let gross_assets = builtin.un_i_data(gross_d)
  let total_liabilities = builtin.un_i_data(liab_d)
  let net_equity = builtin.un_i_data(net_d)
  let q_value = market.floor_div(q_held * m_state.rate_num, m_state.rate_den)
  let expected_gross = idle_assets + q_value
  and {
    market.valid_uqty(gross_assets),
    gross_assets == expected_gross,
    total_liabilities == 0,
    net_equity == gross_assets,
  }
}

fn verify_claims(
  claims: List<Data>,
  config: LiqwidMarketConfig,
  m_state: LiqwidMarketState,
  market_deadline: Int,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  when claims is {
    [] -> True
    [claim_raw, ..rest] -> {
      let Pair(tag, fields) = builtin.un_constr_data(claim_raw)
      let ok =
        if tag == 0 {
          verify_asset_price_claim(
            fields,
            config,
            m_state,
            market_deadline,
            tx_lower,
            tx_upper,
          )
        } else if tag == 1 {
          verify_portfolio_nav_claim(
            fields,
            config,
            m_state,
            market_deadline,
            tx,
            tx_lower,
            tx_upper,
          )
        } else {
          False
        }
      expect ok
      verify_claims(
        rest,
        config,
        m_state,
        market_deadline,
        tx,
        tx_lower,
        tx_upper,
      )
    }
  }
}

validator liqwid_valuation(config: LiqwidMarketConfig) {
  withdraw(redeemer_d: Data, account: Credential, tx: Transaction) {
    expect Script(_) = account
    expect Some(0) = pairs.get_first(tx.withdrawals, account)
    let Pair(env_tag, env_fields) = builtin.un_constr_data(redeemer_d)
    expect env_tag == 0
    expect [m_d, v_d, claims_d, _ev_d] = env_fields
    expect
      builtin.un_b_data(m_d) == cvs_magic && builtin.un_i_data(v_d) == cvs_wire_version
    let claims = builtin.un_list_data(claims_d)
    let n_claims = list.length(claims)
    expect n_claims >= 1 && n_claims <= max_valuation_claims
    let (tx_lower, tx_upper) = market.finite_validity_window(tx)
    let (m_state, m_params) = market.load_liqwid_market(tx, config)
    let market_deadline = m_state.last_batch_ms + m_params.max_batch_ms
    expect tx_upper <= market_deadline
    verify_claims(
      claims,
      config,
      m_state,
      market_deadline,
      tx,
      tx_lower,
      tx_upper,
    )
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
