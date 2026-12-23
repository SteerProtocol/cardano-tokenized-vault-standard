/// Mandatory global unparameterized Lifecycle Logic Module (`CVS-CORE §6.4, §7.2`).
/// Handles both `ConfigDatum`-spending vault transitions (genesis lives on `config_guard.withdraw`,
/// keeping EVERY global script comfortably under Cardano's 16,384 B transaction ceiling!):
///   0: ExecuteUpdate (timelocked config upgrade; spends `ConfigDatum` + `StateDatum`)
///   1: FinalizeClose (terminal vault closure; burns `STATE` + `CONFIG` + optional ref/factory)

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, Credential, Script}
use cardano/assets
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction}
use cvs/auth
use cvs/config
use cvs/constants
use cvs/custody
use cvs/math.{AccrualResult}
use cvs/types.{
  Cip113Programmable, Cip68Default, Closing, ConfigDatum, DirectCustody,
  ExecuteUpdate, FeeState, FinalizeClose, Healthy, LifecycleLogicRedeemer,
  ManagedState, ManagedVault, StateDatum, decode_governance, decode_terms,
  epoch_is_open, initial_epoch_state, tag_state_datum, wrap_tagged,
}
use cvs/valuation

validator lifecycle_logic {
  withdraw(
    redeemer: LifecycleLogicRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect redeemer.magic == constants.magic
    expect redeemer.wire_version == constants.wire_version
    let vault_id = redeemer.vault_id
    // Both actions spend `ConfigDatum` strictly from `tx.inputs`!
    let (cfg_in, cfg, modules) = auth.find_config_input(tx, vault_id)
    expect modules.lifecycle_logic == own_hash
    let terms = decode_terms(cfg.terms)
    let state_in = auth.find_input(tx, redeemer.state_input_ref)
    expect state_in.output.address == config.expected_state_address(modules, terms)
    let st = auth.decode_state_output(state_in.output, vault_id)
    expect st.config_version == cfg.config_version
    expect epoch_is_open(st.epoch)
    when redeemer.action is {
      // ======================================================================
      // Tag 0: ExecuteUpdate (Timelocked Config Upgrade)
      // ======================================================================
      ExecuteUpdate { config_input_ref, config_output } -> {
        expect Some(s_ix) = redeemer.state_output
        expect s_ix != config_output
        expect cfg_in.output_reference == config_input_ref
        expect custody.zero_vault_mint(tx, vault_id, terms.share_profile)
        expect Some(pending_raw) = cfg.pending_update
        let Pair(p_tag, p_fields) = builtin.un_constr_data(pending_raw)
        expect p_tag == 0
        expect [prop_terms_d, prop_mods_d, prop_gov_d, exec_after_d] = p_fields
        let executable_after = builtin.un_i_data(exec_after_d)
        let (tx_lower, tx_upper) = auth.finite_validity_window(tx)
        expect
          tx_lower >= executable_after && tx_lower >= 0 && tx_lower <= constants.posix_ms_max
        expect
          when cfg.factory_policy is {
            None -> True
            Some(fp) ->
              config.verify_factory_active_template(tx, fp, prop_mods_d)
          }
        // Project mutable fields of proposed_terms & proposed_modules directly
        let Pair(pt_tag, pt_fields) = builtin.un_constr_data(prop_terms_d)
        expect pt_tag == 0
        expect Some(prop_ap_d) = list.at(pt_fields, 4)
        expect Some(prop_stake_d) = list.at(pt_fields, 5)
        expect Some(prop_fees_d) = list.at(pt_fields, 9)
        expect Some(prop_max_tx_d) = list.at(pt_fields, 14)
        let Pair(prop_ap_tag, _) = builtin.un_constr_data(prop_ap_d)
        let Pair(_, pf_fields) = builtin.un_constr_data(prop_fees_d)
        expect [pf_en_d, pf_ex_d, pf_mg_d, pf_pf_d, new_fr_d] = pf_fields
        let prop_en = builtin.un_i_data(pf_en_d)
        let prop_ex = builtin.un_i_data(pf_ex_d)
        let prop_mgmt = builtin.un_i_data(pf_mg_d)
        let prop_perf = builtin.un_i_data(pf_pf_d)
        let prop_max_tx_ms = builtin.un_i_data(prop_max_tx_d)
        let Pair(pm_tag, pm_fields) = builtin.un_constr_data(prop_mods_d)
        expect pm_tag == 0
        expect Some(prop_sg_d) = list.at(pm_fields, 0)
        expect Some(prop_cg_d) = list.at(pm_fields, 3)
        expect Some(prop_ep_d) = list.at(pm_fields, 10)
        let prop_cg_hash = builtin.un_b_data(prop_cg_d)
        let Pair(prop_ep_tag, _) = builtin.un_constr_data(prop_ep_d)
        let prop_has_epoch = prop_ep_tag == 0
        let (_, pause_next) = auth.eval_pause(st.pause, Some(tx_lower))
        let old_ap_d: Data = terms.accounting_profile
        let old_fr_d: Data = terms.fees.fee_recipient
        let old_mgmt = terms.fees.management_bps
        let old_perf = terms.fees.performance_bps
        let fee_changed =
          or {
            old_mgmt != prop_mgmt,
            old_perf != prop_perf,
            old_fr_d != new_fr_d,
            old_ap_d != prop_ap_d,
          }
        let crystallize_old =
          fee_changed && ( old_mgmt > 0 || old_perf > 0 ) && st.fees != None
        let init_perf_hwm =
          old_perf == 0 && prop_perf > 0 && st.economic_supply > 0
        let need_e0 =
          ( crystallize_old && st.health == Healthy && st.economic_supply > 0 ) || init_perf_hwm
        let e_0 =
          if need_e0 {
            when terms.accounting_profile is {
              DirectCustody -> st.idle_assets
              ManagedVault { valuation_validator, max_valuation_age_ms, .. } -> {
                expect Some(ms) = st.managed
                valuation.resolve_portfolio_nav(
                  tx,
                  vault_id,
                  terms.underlying,
                  st.idle_assets,
                  redeemer.state_input_ref,
                  ms.strategy_nonce,
                  valuation_validator,
                  max_valuation_age_ms,
                  tx_lower,
                  tx_upper,
                ).e_total
              }
            }
          } else {
            st.idle_assets
          }
        let (e_pre, fees_mid) =
          if crystallize_old {
            if old_mgmt > 0 {
              expect tx_upper - tx_lower <= terms.max_tx_validity_ms
            } else {
              Void
            }
            let AccrualResult { e_pre: ep, fees_pre: fp, .. } =
              math.accrue_fees(
                e_0,
                st.economic_supply,
                terms.virtual_assets,
                terms.virtual_shares,
                st.health,
                terms.fees,
                st.fees,
                Some(tx_lower),
              )
            (ep, fp)
          } else {
            (e_0 - math.owed_fees_of(st.fees), st.fees)
          }
        if old_mgmt == 0 && prop_mgmt > 0 {
          expect tx_upper - tx_lower <= prop_max_tx_ms
        } else {
          Void
        }
        let prop_any_fees =
          prop_en > 0 || prop_ex > 0 || prop_mgmt > 0 || prop_perf > 0
        let fees_next =
          when fees_mid is {
            None ->
              if prop_any_fees {
                let (hn, hd) =
                  if prop_perf > 0 && st.economic_supply > 0 {
                    expect st.health == Healthy && e_pre > 0
                    let new_hn = e_pre + terms.virtual_assets
                    let new_hd = st.economic_supply + terms.virtual_shares
                    expect
                      math.valid_uqty_pos(new_hn) && math.valid_uqty_pos(new_hd)
                    (new_hn, new_hd)
                  } else {
                    (terms.virtual_assets, terms.virtual_shares)
                  }
                let init_ts =
                  if prop_mgmt > 0 || prop_perf > 0 {
                    tx_lower
                  } else {
                    0
                  }
                Some(
                  FeeState {
                    owed_fees: 0,
                    fee_mgmt_rem: 0,
                    last_fee_timestamp: init_ts,
                    hwm_num: hn,
                    hwm_den: hd,
                  },
                )
              } else {
                None
              }
            Some(fs) -> {
              let rem_next =
                if prop_mgmt == 0 {
                  0
                } else {
                  fs.fee_mgmt_rem
                }
              let sync_ts =
                ( old_mgmt == 0 && prop_mgmt > 0 ) || (
                  old_mgmt == 0 && old_perf == 0 && prop_perf > 0
                )
              let ts_next =
                if sync_ts {
                  expect tx_lower >= fs.last_fee_timestamp
                  tx_lower
                } else {
                  fs.last_fee_timestamp
                }
              let (hn, hd) =
                if init_perf_hwm {
                  expect st.health == Healthy && e_pre > 0
                  let new_hn = e_pre + terms.virtual_assets
                  let new_hd = st.economic_supply + terms.virtual_shares
                  expect
                    math.valid_uqty_pos(new_hn) && math.valid_uqty_pos(new_hd)
                  (new_hn, new_hd)
                } else {
                  (fs.hwm_num, fs.hwm_den)
                }
              Some(
                FeeState {
                  owed_fees: fs.owed_fees,
                  fee_mgmt_rem: rem_next,
                  last_fee_timestamp: ts_next,
                  hwm_num: hn,
                  hwm_den: hd,
                },
              )
            }
          }
        let is_direct = terms.accounting_profile == DirectCustody
        let prop_is_direct = prop_ap_tag == 0
        let managed_next =
          if is_direct && prop_is_direct {
            None
          } else if !is_direct && prop_is_direct {
            expect Some(ms) = st.managed
            expect
              ms.deployed_value == 0 && ms.liabilities == 0 && ms.position_slots == []
            expect
              custody.without_underlying_and_ada(
                state_in.output.value,
                terms.underlying,
              ) == assets.from_asset(vault_id, constants.token_state, 1)
            None
          } else if is_direct && !prop_is_direct {
            let e_a = st.idle_assets - math.owed_fees_of(fees_next)
            let (num, den) =
              if e_a > 0 {
                let new_num = e_a + terms.virtual_assets
                let new_den = st.economic_supply + terms.virtual_shares
                expect
                  math.valid_uqty_pos(new_num) && math.valid_uqty_pos(new_den)
                (new_num, new_den)
              } else {
                (terms.virtual_assets, terms.virtual_shares)
              }
            Some(
              ManagedState {
                strategy_nonce: 0,
                deployed_value: 0,
                liabilities: 0,
                nav_anchor_num: num,
                nav_anchor_den: den,
                position_slots: [],
              },
            )
          } else {
            st.managed
          }
        let init_ep_d: Data = initial_epoch_state()
        let epoch_next =
          when (modules.epoch_logic, prop_has_epoch) is {
            (None, False) -> None
            (None, True) -> Some(init_ep_d)
            (Some(_), False) -> None
            (Some(_), True) -> st.epoch
          }
        expect math.valid_uqty(st.sequence + 1)
        let cfg_out = auth.output_at(tx, config_output)
        let expected_cfg: Data =
          ConfigDatum {
            ..cfg,
            config_version: cfg.config_version + 1,
            terms: prop_terms_d,
            modules: prop_mods_d,
            governance: prop_gov_d,
            pending_update: None,
          }
        expect
          cfg_out.address == Address {
            payment_credential: Script(prop_cg_hash),
            stake_credential: cfg_in.output.address.stake_credential,
          }
        expect auth.valid_cvs_address(cfg_out.address)
        expect cfg_out.reference_script == None
        expect cfg_out.value == cfg_in.output.value
        expect cfg_out.datum == InlineDatum(expected_cfg)
        let state_out = auth.output_at(tx, s_ix)
        let next_addr_d =
          builtin.constr_data(
            0,
            [builtin.constr_data(1, [prop_sg_d]), prop_stake_d],
          )
        let state_out_addr_d: Data = state_out.address
        let next_st: Data =
          StateDatum {
            ..st,
            config_version: cfg.config_version + 1,
            sequence: st.sequence + 1,
            pause: pause_next,
            fees: fees_next,
            managed: managed_next,
            epoch: epoch_next,
          }
        and {
          state_out_addr_d == next_addr_d,
          state_out.datum == InlineDatum(wrap_tagged(next_st, tag_state_datum)),
          custody.verify_state_physical_custody(
            state_out,
            vault_id,
            terms.underlying,
            terms.underlying_cip113,
            prop_is_direct,
            st.idle_assets,
            st.storage_lovelace,
          ),
          custody.receipts_preserved(
            state_in.output,
            state_out,
            terms.underlying,
          ),
          custody.verify_cip113_companion_custody(
            tx,
            vault_id,
            terms.underlying,
            terms.underlying_cip113,
            st.idle_assets,
            st.idle_assets,
            False,
          ),
        }
      }

      // ======================================================================
      // Tag 1: FinalizeClose (Terminal Closure)
      // ======================================================================
      FinalizeClose { sweep_output } -> {
        expect redeemer.state_output == None
        let governance = decode_governance(cfg.governance)
        expect Some(admin_auth) = governance.admin
        expect auth.satisfies_role(admin_auth, tx)
        expect Closing { close_after, .. } = st.health
        expect Some(tx_lower) = auth.tx_lower_bound(tx)
        expect tx_lower >= close_after
        expect st.economic_supply == 0
        expect
          when st.managed is {
            None -> True
            Some(ms) -> ms.position_slots == []
          }
        expect
          assets.quantity_of(tx.mint, vault_id, constants.token_state) == -1
        expect
          assets.quantity_of(tx.mint, vault_id, constants.token_config) == -1
        expect
          when terms.share_profile is {
            Cip68Default { .. } ->
              assets.quantity_of(
                tx.mint,
                vault_id,
                custody.ref_nft_name(terms.share_profile),
              ) == -1
            Cip113Programmable { share_policy, .. } ->
              dict.is_empty(assets.tokens(tx.mint, share_policy))
          }
        expect
          when cfg.factory_policy is {
            None -> True
            Some(fp) -> assets.quantity_of(tx.mint, fp, vault_id) == -1
          }
        expect
          custody.verify_cip113_companion_sweep(
            tx,
            vault_id,
            terms.underlying,
            terms.underlying_cip113,
            st.idle_assets,
          )
        assets.lovelace_of(auth.output_at(tx, sweep_output).value) >= 1
      }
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
