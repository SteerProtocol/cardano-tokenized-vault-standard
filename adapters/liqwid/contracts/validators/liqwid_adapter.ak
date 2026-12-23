/// Isolated CVS-3 Tier-1 Strategy Adapter for Liqwid V2 `qToken` Lending Markets (Plutus V3).
///
/// Parameterized strictly by `(LiqwidMarketConfig, expected_managed_logic)` (never `vault_id`),
/// so a single deployed reference script serves every CVS-3 `ManagedVault` allocating into that
/// Liqwid market while binding 1-to-1 to the canonical global `managed_logic` execution.
/// Supports atomic 1-tx `Allocate` (supply -> mint `qToken`) and `Unwind` (burn `qToken` -> redeem)
/// for both `Ada` (`qADA`) and `NativeAsset` (`qUSDM`, `qUSDC`, etc.) markets.

use aiken/builtin
use aiken/collection/dict
use aiken/collection/pairs
use cardano/address.{Credential, Script}
use cardano/assets
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction, Withdraw}
use liqwid/market
use liqwid/types.{
  LiqwidAdapterRedeemer, LiqwidMarketConfig, ScriptHash, cvs_magic,
  cvs_wire_version, token_state,
}

validator liqwid_adapter(
  config: LiqwidMarketConfig,
  expected_managed_logic: ScriptHash,
) {
  withdraw(
    redeemer: LiqwidAdapterRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect Some(0) = pairs.get_first(tx.withdrawals, account)
    expect market.valid_hash28(expected_managed_logic)
    let LiqwidAdapterRedeemer { vault_id, action_input_ref, action_output } =
      redeemer
    expect market.valid_hash28(vault_id) && vault_id != config.qtoken_policy
    // Authenticate vault ConfigDatum (`underlying == config.underlying`, `underlying_cip113 == None`).
    let cfg = market.load_vault_config_ref(tx, vault_id, config.underlying)
    expect Some(managed_logic) = cfg.managed_logic_opt
    expect managed_logic == expected_managed_logic
    // Authenticate `Withdraw(Script(managed_logic)) == 0` and decode `ManagedLogicRedeemer`.
    expect Some(0) = pairs.get_first(tx.withdrawals, Script(managed_logic))
    expect Some(ml_red_d) =
      pairs.get_first(tx.redeemers, Withdraw(Script(managed_logic)))
    let Pair(ml_tag, ml_fields) = builtin.un_constr_data(ml_red_d)
    expect ml_tag == 0
    expect [ml_m_d, ml_v_d, ml_vid_d, sref_d, six_d, act_d] = ml_fields
    expect
      builtin.un_b_data(ml_m_d) == cvs_magic && builtin.un_i_data(ml_v_d) == cvs_wire_version && builtin.un_b_data(
        ml_vid_d,
      ) == vault_id
    let state_out_ix = builtin.un_i_data(six_d)
    expect action_output != state_out_ix
    // Locate & authenticate vault StateDatum input and continuing output.
    let state_in = market.find_input_d(tx.inputs, sref_d)
    let state_in_addr_d: Data = state_in.output.address
    expect
      state_in_addr_d == cfg.expected_state_addr_d && assets.quantity_of(
        state_in.output.value,
        vault_id,
        token_state,
      ) == 1
    let state_out = market.output_at(tx, state_out_ix)
    let state_out_addr_d: Data = state_out.address
    expect
      state_out_addr_d == cfg.expected_state_addr_d && assets.quantity_of(
        state_out.value,
        vault_id,
        token_state,
      ) == 1
    // Authenticate Liqwid MarketState + MarketParams reference inputs and deadline freshness.
    let (m_state, m_params) = market.load_liqwid_market(tx, config)
    expect Some(tx_upper) = market.tx_upper_bound(tx)
    expect
      market.valid_posix_ms(tx_upper) && tx_upper <= m_state.last_batch_ms + m_params.max_batch_ms
    // Locate & authenticate Liqwid Action input and continuing Action output at dynamic `params[20]`.
    let action_in = market.find_input(tx.inputs, action_input_ref)
    expect action_in.output_reference != state_in.output_reference
    expect
      action_in.output.address.payment_credential == Script(
        m_params.action_script,
      )
    expect
      assets.quantity_of(
        action_in.output.value,
        config.action_token_policy,
        #"",
      ) >= 1
    expect InlineDatum(in_act_raw) = action_in.output.datum
    let in_act = market.parse_action_datum(in_act_raw)
    let action_out = market.output_at(tx, action_output)
    expect
      action_out.address == action_in.output.address && action_out.reference_script == None
    expect
      assets.quantity_of(action_out.value, config.action_token_policy, #"") >= 1
    expect InlineDatum(out_act_raw) = action_out.datum
    let out_act = market.parse_action_datum(out_act_raw)
    // Dispatch ManagedAction: strictly Tag 0 (Allocate) or Tag 1 (Unwind).
    let Pair(act_tag, act_fields) = builtin.un_constr_data(act_d)
    let (cash_delta, q_delta) =
      when act_tag is {
        // Tag 0: Allocate(adapter_hash, amount, new_slot, adapter_output, added_storage_lovelace)
        0 -> {
          expect [ah_d, amt_d, new_slot_d, adapt_out_d, _added_st_d] =
            act_fields
          expect builtin.un_b_data(ah_d) == own_hash
          let amount = builtin.un_i_data(amt_d)
          expect amount > 0
          // Tier-1 fungible receipt mode: new_slot MUST be None (Constr 1 []).
          let Pair(ns_tag, ns_fields) = builtin.un_constr_data(new_slot_d)
          expect ns_tag == 1 && ns_fields == []
          expect builtin.un_i_data(adapt_out_d) == action_output
          let q_minted =
            market.floor_div(amount * m_state.rate_den, m_state.rate_num)
          expect q_minted > 0
          expect
            dict.to_pairs(assets.tokens(tx.mint, config.qtoken_policy)) == [
              Pair(#"", q_minted),
            ]
          (amount, q_minted)
        }
        // Tag 1: Unwind(adapter_hash, returned_assets, closed_slot_id, new_or_updated_slot)
        1 -> {
          expect [ah_d, ret_d, closed_slot_d, new_or_upd_slot_d] = act_fields
          expect builtin.un_b_data(ah_d) == own_hash
          let returned_assets = builtin.un_i_data(ret_d)
          expect returned_assets > 0
          // Tier-1 atomic unwind: both slot options MUST be None (Constr 1 []).
          let Pair(cs_tag, cs_fields) = builtin.un_constr_data(closed_slot_d)
          let Pair(nu_tag, nu_fields) =
            builtin.un_constr_data(new_or_upd_slot_d)
          expect
            cs_tag == 1 && cs_fields == [] && nu_tag == 1 && nu_fields == []
          expect [Pair(q_name, q_mint_delta)] =
            dict.to_pairs(assets.tokens(tx.mint, config.qtoken_policy))
          expect q_name == #"" && q_mint_delta < 0
          let q_burned = -q_mint_delta
          expect
            returned_assets == market.floor_div(
              q_burned * m_state.rate_num,
              m_state.rate_den,
            )
          expect
            assets.quantity_of(state_in.output.value, config.qtoken_policy, #"") >= q_burned
          (-returned_assets, -q_burned)
        }
        _ -> fail
      }
    // Enforce exact Action value/datum transition, minValue floor, and exact non-governed vault receipt conservation.
    let in_other =
      market.without_underlying_and_ada(
        state_in.output.value,
        config.underlying,
      )
    let out_other =
      market.without_underlying_and_ada(state_out.value, config.underlying)
    and {
      action_out.value == market.add_asset(
        action_in.output.value,
        config.underlying,
        cash_delta,
      ),
      market.asset_quantity(action_out.value, config.underlying) >= m_params.min_value,
      out_act.cash_delta == in_act.cash_delta + cash_delta,
      out_act.q_delta == in_act.q_delta + q_delta,
      out_act.a == in_act.a,
      out_act.b == in_act.b,
      out_act.c == in_act.c,
      out_act.marker == in_act.marker,
      out_other == assets.add(in_other, config.qtoken_policy, #"", q_delta),
    }
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
