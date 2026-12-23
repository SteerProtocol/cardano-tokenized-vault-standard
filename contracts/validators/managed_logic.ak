/// Global unparameterized Managed Vault Strategy & NAV Checkpoint Logic Module (`CVS-MANAGED §3`, v3.4).
/// Reads `ConfigDatum` strictly from `tx.reference_inputs` via compact `unConstrData` projection
/// and dispatches all 5 `ManagedAction` tags directly from raw redeemer `Data`:
///   0: Allocate      (Healthy, manager + !StrategyPaused, +1 strategy_nonce, additive storage_lovelace)
///   1: Unwind        (All health states, manager + !StrategyPaused OR permissionless post-deadline recovery, +1 nonce)
///   2: Harvest       (Healthy | Impaired, manager + !StrategyPaused, +1 nonce, optional new-yield anchor update)
///   3: Rebalance     (Healthy, manager + !StrategyPaused, cross-adapter co-validation, +1 nonce)
///   4: CheckpointNAV (All health states, Modes 1/2/3 valuation, CB trip / insolvency / fee accrual & bulk fee claim)

use aiken/builtin
use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{Value}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction}
use cvs/auth
use cvs/constants
use cvs/custody
use cvs/managed_config.{
  find_input_d, manager_unpaused, next_anchor, project_config_ref,
  satisfies_opt_role_d, settle_fee_claim, valid_cip113_adapter_addr,
}
use cvs/managed_slots
use cvs/managed_valuation
use cvs/math.{AccrualResult}
use cvs/types.{
  Cip113Programmable, Closing, FeeState, HealthState, Healthy, Impaired,
  Insolvent, ManagedState, StateDatum, epoch_not_ready, tag_state_datum,
  wrap_tagged,
}

type ManagedPatch {
  ManagedPatch {
    idle: Int,
    supply: Int,
    storage: Int,
    health: HealthState,
    fees: Option<FeeState>,
    dep: Int,
    liab: Int,
    an: Int,
    ad: Int,
    slots: List<Data>,
    mint_delta: Int,
    receipt_mode: Int,
  }
}

fn receipts_ge(out_r: Value, in_r: Value) -> Bool {
  let in_d: Data = in_r
  list.all(
    builtin.un_map_data(in_d),
    fn(pol_entry) {
      let Pair(pol_d, toks_d) = pol_entry
      let pol = builtin.un_b_data(pol_d)
      list.all(
        builtin.un_map_data(toks_d),
        fn(tok_entry) {
          let Pair(name_d, qty_d) = tok_entry
          assets.quantity_of(out_r, pol, builtin.un_b_data(name_d)) >= builtin.un_i_data(
            qty_d,
          )
        },
      )
    },
  )
}

validator managed_logic {
  withdraw(redeemer_d: Data, account: Credential, tx: Transaction) {
    expect Script(own_hash) = account
    let Pair(r_tag, r_fields) = builtin.un_constr_data(redeemer_d)
    expect r_tag == 0
    expect [m_d, v_d, vid_d, sref_d, six_d, act_d] = r_fields
    expect
      builtin.un_b_data(m_d) == constants.magic && builtin.un_i_data(v_d) == constants.wire_version
    let vault_id = builtin.un_b_data(vid_d)
    let s_ix = builtin.un_i_data(six_d)
    let cfg = project_config_ref(tx, vault_id, own_hash)
    let state_in = find_input_d(tx.inputs, sref_d)
    let state_in_addr_d: Data = state_in.output.address
    expect state_in_addr_d == cfg.expected_state_addr_d
    let st = auth.decode_state_output(state_in.output, vault_id)
    expect st.config_version == cfg.cfg_ver
    expect Some(ms) = st.managed
    expect epoch_not_ready(st.epoch) && math.valid_uqty(st.sequence + 1)
    let tx_lower_opt = auth.tx_lower_bound(tx)
    let tx_upper_opt = auth.tx_upper_bound(tx)
    let (eff_pause, pause_next) = auth.eval_pause(st.pause, tx_lower_opt)
    let idle_0 = st.idle_assets
    let s_0 = st.economic_supply
    let va = cfg.virtual_assets
    let vs = cfg.virtual_shares
    let base =
      ManagedPatch {
        idle: idle_0,
        supply: s_0,
        storage: st.storage_lovelace,
        health: st.health,
        fees: st.fees,
        dep: ms.deployed_value,
        liab: ms.liabilities,
        an: ms.nav_anchor_num,
        ad: ms.nav_anchor_den,
        slots: ms.position_slots,
        mint_delta: 0,
        receipt_mode: 2,
      }
    let Pair(act_tag, act_fields) = builtin.un_constr_data(act_d)
    let patch =
      when act_tag is {
        // Tag 0: Allocate
        0 -> {
          expect [
            adapter_hash_d, amount_d, new_slot_d, adapter_out_d, added_st_d,
          ] = act_fields
          let amount = builtin.un_i_data(amount_d)
          let adapter_output = builtin.un_i_data(adapter_out_d)
          let added_storage = builtin.un_i_data(added_st_d)
          expect
            st.health == Healthy && manager_unpaused(
              cfg.manager_d,
              eff_pause,
              tx,
            ) && managed_slots.require_adapter_d(
              cfg.allowed_adapters_d,
              adapter_hash_d,
              tx,
            )
          expect
            math.valid_uqty_pos(amount) && amount <= idle_0 && math.valid_uqty(
              added_storage,
            )
          let storage_next = st.storage_lovelace + added_storage
          expect math.valid_uqty(storage_next) && adapter_output != s_ix
          let adapter_out = auth.output_at(tx, adapter_output)
          expect
            valid_cip113_adapter_addr(
              adapter_out.address,
              cfg.underlying_cip113,
              vault_id,
            ) && auth.asset_quantity(adapter_out.value, cfg.underlying) >= amount
          let slots_next =
            managed_slots.check_allocate_slot(
              ms.position_slots,
              adapter_hash_d,
              amount,
              new_slot_d,
              tx_upper_opt,
            )
          let dep_next = ms.deployed_value + amount
          expect math.valid_sqty(dep_next)
          ManagedPatch {
            ..base,
            idle: idle_0 - amount,
            storage: storage_next,
            dep: dep_next,
            slots: slots_next,
            receipt_mode: 1,
          }
        }

        // Tag 1: Unwind
        1 -> {
          expect [adapter_hash_d, ret_d, closed_slot_id_d, new_or_upd_slot_d] =
            act_fields
          let returned_assets = builtin.un_i_data(ret_d)
          expect
            managed_slots.require_adapter_d(
              cfg.allowed_adapters_d,
              adapter_hash_d,
              tx,
            ) && math.valid_uqty(returned_assets)
          let (slots_next, is_post_deadline_recovery, receipt_mode) =
            managed_slots.check_unwind_slots(
              ms.position_slots,
              adapter_hash_d,
              returned_assets,
              closed_slot_id_d,
              new_or_upd_slot_d,
              tx_lower_opt,
              tx_upper_opt,
            )
          expect
            is_post_deadline_recovery || manager_unpaused(
              cfg.manager_d,
              eff_pause,
              tx,
            )
          let idle_next = idle_0 + returned_assets
          let dep_next = ms.deployed_value - returned_assets
          expect math.valid_uqty(idle_next) && math.valid_sqty(dep_next)
          ManagedPatch {
            ..base,
            idle: idle_next,
            dep: dep_next,
            slots: slots_next,
            receipt_mode,
          }
        }

        // Tag 2: Harvest
        2 -> {
          expect [adapter_hash_d, harvested_d, is_new_yield_d] = act_fields
          let harvested_assets = builtin.un_i_data(harvested_d)
          expect
            ( st.health == Healthy || st.health == Impaired ) && manager_unpaused(
              cfg.manager_d,
              eff_pause,
              tx,
            ) && managed_slots.require_adapter_d(
              cfg.allowed_adapters_d,
              adapter_hash_d,
              tx,
            ) && math.valid_uqty_pos(harvested_assets)
          let idle_next = idle_0 + harvested_assets
          expect math.valid_uqty(idle_next)
          let (dep_next, an_next, ad_next) =
            when builtin.un_constr_data(is_new_yield_d) is {
              Pair(1, []) ->
                if st.health == Healthy && ms.deployed_value == 0 && ms.liabilities == 0 {
                  let e_pre = idle_next - math.owed_fees_of(st.fees)
                  let (hn, hd) =
                    next_anchor(
                      e_pre,
                      s_0,
                      va,
                      vs,
                      ms.nav_anchor_num,
                      ms.nav_anchor_den,
                    )
                  (0, hn, hd)
                } else {
                  (ms.deployed_value, ms.nav_anchor_num, ms.nav_anchor_den)
                }
              Pair(0, []) -> {
                let dn = ms.deployed_value - harvested_assets
                expect math.valid_sqty(dn)
                (dn, ms.nav_anchor_num, ms.nav_anchor_den)
              }
              _ -> fail
            }
          ManagedPatch {
            ..base,
            idle: idle_next,
            dep: dep_next,
            an: an_next,
            ad: ad_next,
          }
        }

        // Tag 3: Rebalance
        3 -> {
          expect [adapter_hash_d, closed_slot_id_d, new_slot_d] = act_fields
          expect
            st.health == Healthy && manager_unpaused(
              cfg.manager_d,
              eff_pause,
              tx,
            ) && managed_slots.require_adapter_d(
              cfg.allowed_adapters_d,
              adapter_hash_d,
              tx,
            )
          let slots_next =
            managed_slots.check_rebalance_slots(
              ms.position_slots,
              adapter_hash_d,
              closed_slot_id_d,
              new_slot_d,
              cfg.allowed_adapters_d,
              tx,
              tx_upper_opt,
            )
          ManagedPatch { ..base, slots: slots_next, receipt_mode: 0 }
        }

        // Tag 4: CheckpointNAV
        4 -> {
          expect [fee_claim_d] = act_fields
          let (tx_lower, tx_upper) = auth.finite_validity_window(tx)
          let (e_0, liab_next) =
            managed_valuation.resolve_portfolio_nav_managed(
              tx,
              vault_id,
              sref_d,
              cfg.underlying_d,
              cfg.valuation_validator,
              cfg.max_valuation_age_ms,
              idle_0,
              ms.strategy_nonce,
              st.epoch,
              tx_lower,
              tx_upper,
            )
          let dep_next = e_0 - idle_0 + liab_next
          expect math.valid_sqty(dep_next)
          let e_hold_0 = e_0 - math.owed_fees_of(st.fees)
          let is_admin = satisfies_opt_role_d(cfg.admin_d, tx)
          let is_mgr = satisfies_opt_role_d(cfg.manager_d, tx)
          let cb_breach =
            !math.nav_within_circuit_breaker(
              e_hold_0,
              s_0,
              va,
              vs,
              ms.nav_anchor_num,
              ms.nav_anchor_den,
              cfg.max_nav_deviation_bps,
            )
          let cb_exempt =
            is_admin || (
              dep_next == 0 && liab_next == 0 && e_0 == idle_0 && (
                e_hold_0 + va
              ) * ms.nav_anchor_den > ( s_0 + vs ) * ms.nav_anchor_num
            )
          if e_hold_0 <= 0 && s_0 > 0 {
            let health_next =
              when st.health is {
                Closing { close_after, .. } ->
                  Closing { close_after, insolvent: True }
                _ -> Insolvent
              }
            expect health_next != st.health || is_admin || is_mgr
            expect Pair(1, []) = builtin.un_constr_data(fee_claim_d)
            let fees_reset =
              when st.fees is {
                None -> None
                Some(fs) ->
                  Some(FeeState { ..fs, owed_fees: 0, fee_mgmt_rem: 0 })
              }
            ManagedPatch {
              ..base,
              health: health_next,
              fees: fees_reset,
              dep: dep_next,
              liab: liab_next,
            }
          } else if cb_breach && !cb_exempt && st.health == Healthy {
            expect Pair(1, []) = builtin.un_constr_data(fee_claim_d)
            ManagedPatch {
              ..base,
              health: Impaired,
            }
          } else {
            expect ( is_admin || is_mgr ) && ( !cb_breach || cb_exempt )
            expect
              cfg.fees.management_bps <= 0 || tx_upper - tx_lower <= cfg.max_tx_validity_ms
            let AccrualResult { e_pre: e_hold, fees_pre, .. } =
              math.accrue_fees(
                e_0,
                s_0,
                va,
                vs,
                st.health,
                cfg.fees,
                st.fees,
                Some(tx_lower),
              )
            let (idle_post, supply_post, fees_post, e_hold_post, mint_delta) =
              settle_fee_claim(
                tx,
                vault_id,
                s_ix,
                sref_d,
                cfg,
                st.health,
                idle_0,
                e_0,
                s_0,
                e_hold,
                fees_pre,
                fee_claim_d,
              )
            let (an_next, ad_next) =
              next_anchor(
                e_hold_post,
                supply_post,
                va,
                vs,
                ms.nav_anchor_num,
                ms.nav_anchor_den,
              )
            ManagedPatch {
              ..base,
              idle: idle_post,
              supply: supply_post,
              fees: fees_post,
              dep: dep_next,
              liab: liab_next,
              an: an_next,
              ad: ad_next,
              mint_delta,
            }
          }
        }

        _ -> fail
      }
    // Single shared mint, CIP-113 issuance, strategy_nonce, StateDatum & custody tail!
    let nonce_next =
      if act_tag == 4 {
        ms.strategy_nonce
      } else {
        expect math.valid_uqty(ms.strategy_nonce + 1)
        ms.strategy_nonce + 1
      }
    expect
      custody.verify_share_mint_delta(
        tx,
        vault_id,
        cfg.share_profile,
        patch.mint_delta,
      )
    expect
      if patch.mint_delta == 0 {
        True
      } else {
        when cfg.share_profile is {
          Cip113Programmable { issuance_logic, .. } ->
            auth.has_withdraw_zero(tx, issuance_logic)
          _ -> True
        }
      }
    let state_out = auth.output_at(tx, s_ix)
    let state_out_addr_d: Data = state_out.address
    let next_ms =
      ManagedState {
        strategy_nonce: nonce_next,
        deployed_value: patch.dep,
        liabilities: patch.liab,
        nav_anchor_num: patch.an,
        nav_anchor_den: patch.ad,
        position_slots: patch.slots,
      }
    let next_st: Data =
      StateDatum {
        ..st,
        sequence: st.sequence + 1,
        idle_assets: patch.idle,
        economic_supply: patch.supply,
        storage_lovelace: patch.storage,
        health: patch.health,
        pause: pause_next,
        fees: patch.fees,
        managed: Some(next_ms),
      }
    and {
      state_out_addr_d == cfg.expected_state_addr_d,
      state_out.datum == InlineDatum(wrap_tagged(next_st, tag_state_datum)),
      custody.verify_state_physical_custody(
        state_out,
        vault_id,
        cfg.underlying,
        cfg.underlying_cip113,
        False,
        patch.idle,
        patch.storage,
      ),
      if patch.receipt_mode == 0 {
        True
      } else {
        let out_r =
          custody.without_underlying_and_ada(state_out.value, cfg.underlying)
        let in_r =
          custody.without_underlying_and_ada(
            state_in.output.value,
            cfg.underlying,
          )
        if patch.receipt_mode == 2 {
          out_r == in_r
        } else {
          receipts_ge(out_r, in_r)
        }
      },
      custody.verify_cip113_companion_custody(
        tx,
        vault_id,
        cfg.underlying,
        cfg.underlying_cip113,
        idle_0,
        patch.idle,
        patch.receipt_mode == 0,
      ),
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
