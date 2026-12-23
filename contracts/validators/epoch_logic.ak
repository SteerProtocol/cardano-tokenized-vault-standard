/// Global unparameterized Tier-2 Pro-Rata Epoch Lifecycle Module (`CVS-ASYNC §7.2`, v3.4).
/// Reads `ConfigDatum` strictly from `tx.reference_inputs` via compact `unConstrData` projection
/// and dispatches all 5 `EpochAction` tags directly from raw redeemer `Data`:
///   0: SealEpoch       (Open -> Sealed; manager or admin/settler if manager == None)
///   1: BeginRealizing  (Sealed -> Realizing; manager)
///   2: LockEpochReady  (Sealed | Realizing -> Ready; Valuation v1 Mode 1/3, CB, single-shot fee accrual,
///                       4-condition full-drain cap, locked (X_lock, Y_lock) & ManagedState anchor update)
///   3: CompleteEpoch   (Ready -> Open; full drain OR manager/admin drain-timeout OR permissionless post-TTL)
///   4: AbortEpoch      (Sealed | Realizing -> Open; manager/admin OR Insolvent/Closing(_, True)/post-TTL)
/// Strictly enforces ZERO minting (`vault_id` & CIP-113 `share_policy`), pause auto-clear,
/// Tier-1 receipt conservation, and CIP-113 companion custody conservation across all 5 actions.

use aiken/builtin
use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction}
use cvs/auth
use cvs/constants
use cvs/custody
use cvs/epoch_helpers.{
  EpochInfo, decode_epoch_state, encode_epoch_state, find_input_d,
  project_epoch_config_ref, reset_epoch_state, resolve_epoch_portfolio_nav,
  satisfies_epoch_operator, satisfies_opt_role_d, valid_lock_exit_liquidity,
  valid_lock_pair,
}
use cvs/math.{AccrualResult}
use cvs/types.{
  Closing, Healthy, Impaired, Insolvent, ManagedState, StateDatum,
  tag_state_datum, wrap_tagged,
}

fn timeout_reached(
  start_opt: Option<Int>,
  tx_lower_opt: Option<Int>,
  delta_ms: Int,
) -> Bool {
  when start_opt is {
    Some(t0) ->
      when tx_lower_opt is {
        Some(tl) -> tl >= t0 + delta_ms
        None -> False
      }
    None -> False
  }
}

validator epoch_logic {
  withdraw(redeemer_d: Data, account: Credential, tx: Transaction) {
    expect Script(own_hash) = account
    let Pair(r_tag, r_fields) = builtin.un_constr_data(redeemer_d)
    expect r_tag == 0
    expect [m_d, v_d, vid_d, sref_d, six_d, act_d] = r_fields
    expect
      builtin.un_b_data(m_d) == constants.magic && builtin.un_i_data(v_d) == constants.wire_version
    let vault_id = builtin.un_b_data(vid_d)
    let s_ix = builtin.un_i_data(six_d)
    let cfg = project_epoch_config_ref(tx, vault_id, own_hash, False)
    let state_in = find_input_d(tx.inputs, sref_d)
    let state_in_addr_d: Data = state_in.output.address
    expect state_in_addr_d == cfg.expected_state_addr_d
    let st = auth.decode_state_output(state_in.output, vault_id)
    expect st.config_version == cfg.cfg_ver
    expect math.valid_uqty(st.sequence + 1)
    expect cfg.is_direct_custody == ( st.managed == None )
    expect Some(ep_raw) = st.epoch
    let ep = decode_epoch_state(ep_raw)
    // Strict zero-mint guard across ALL 5 epoch actions (`CVS-ASYNC §7.2`)
    expect custody.zero_vault_mint(tx, vault_id, cfg.share_profile)
    let tx_lower_opt = auth.tx_lower_bound(tx)
    let (eff_pause, pause_next) = auth.eval_pause(st.pause, tx_lower_opt)
    let Pair(act_tag, act_fields) = builtin.un_constr_data(act_d)
    let (next_ep_d, fees_next, managed_next) =
      when act_tag is {
        // Tag 0: SealEpoch (Open -> Sealed)
        0 -> {
          expect [sd_d, sr_d] = act_fields
          expect ep.phase == 0
          expect
            satisfies_epoch_operator(
              cfg.manager_d,
              cfg.admin_d,
              cfg.settlers_d,
              tx,
            )
          let (tx_lower, _tx_upper) = auth.finite_validity_window(tx)
          expect tx_lower >= 0 && tx_lower <= constants.posix_ms_max
          let sd = builtin.un_i_data(sd_d)
          let sr = builtin.un_i_data(sr_d)
          expect
            sd >= 0 && sr >= 0 && sd + sr > 0 && math.valid_uqty(sd) && sr <= st.economic_supply
          expect !auth.has_bit(eff_pause, constants.pause_async_request)
          let dep_health_ok =
            when st.health is {
              Healthy -> True
              Impaired -> False
              Closing { insolvent: False, .. } -> False
              Insolvent -> fail @"cannot seal epoch when Insolvent"
              Closing { insolvent: True, .. } ->
                fail @"cannot seal epoch when Closing(insolvent)"
            }
          expect
            (
              dep_health_ok && auth.has_bit(
                cfg.execution_modes,
                constants.mode_async_entry,
              ) && !auth.has_bit(eff_pause, constants.pause_entry)
            ) || sd == 0
          expect
            (
              auth.has_bit(cfg.execution_modes, constants.mode_async_exit) && !auth.has_bit(
                eff_pause,
                constants.pause_exit,
              )
            ) || sr == 0
          let next_ep =
            EpochInfo {
              epoch_id: ep.epoch_id,
              phase: 1,
              sealed_at: Some(tx_lower),
              sealed_sequence: Some(st.sequence + 1),
              ready_at: None,
              locked_epoch_x: 0,
              locked_epoch_y: 0,
              total_sealed_deposits: sd,
              total_sealed_redemptions: sr,
              realized_exit_liquidity: 0,
              fill_numerator: 0,
              fill_denominator: 1,
              settled_deposits: 0,
              settled_redemptions: 0,
            }
          (encode_epoch_state(next_ep), st.fees, st.managed)
        }

        // Tag 1: BeginRealizing (Sealed -> Realizing)
        1 -> {
          expect [] = act_fields
          expect ep.phase == 1
          expect satisfies_opt_role_d(cfg.manager_d, tx)
          (
            encode_epoch_state(EpochInfo { ..ep, phase: 2 }),
            st.fees,
            st.managed,
          )
        }

        // Tag 2: LockEpochReady (Sealed | Realizing -> Ready)
        2 -> {
          expect [ex_d, fn_d, fd_d] = act_fields
          expect ep.phase == 1 || ep.phase == 2
          expect
            satisfies_epoch_operator(
              cfg.manager_d,
              cfg.admin_d,
              cfg.settlers_d,
              tx,
            )
          let effective_exit_bps =
            when st.health is {
              Healthy -> cfg.fees.exit_bps
              Impaired -> {
                expect ep.total_sealed_deposits == 0
                cfg.fees.exit_bps
              }
              Closing { insolvent: False, .. } -> {
                expect ep.total_sealed_deposits == 0
                0
              }
              Insolvent -> fail @"cannot lock epoch when Insolvent"
              Closing { insolvent: True, .. } ->
                fail @"cannot lock epoch when Closing(insolvent)"
            }
          let (tx_lower, tx_upper) = auth.finite_validity_window(tx)
          expect tx_lower >= 0 && tx_lower <= constants.posix_ms_max
          expect
            cfg.fees.management_bps == 0 || tx_upper - tx_lower <= cfg.max_tx_validity_ms
          let s_0 = st.economic_supply
          let va = cfg.virtual_assets
          let vs = cfg.virtual_shares
          let (e_0, managed_update) =
            if cfg.is_direct_custody {
              (st.idle_assets, None)
            } else {
              expect Some(ms) = st.managed
              let (e_nav, dep_next, liab_next) =
                resolve_epoch_portfolio_nav(
                  tx,
                  vault_id,
                  sref_d,
                  cfg.underlying_d,
                  cfg.valuation_validator,
                  cfg.max_valuation_age_ms,
                  st.idle_assets,
                  ms.strategy_nonce,
                  ep.epoch_id,
                  ep.sealed_sequence,
                  tx_lower,
                  tx_upper,
                )
              let e_hold_0 = e_nav - math.owed_fees_of(st.fees)
              if cfg.max_nav_deviation_bps > 0 && s_0 > 0 {
                expect e_hold_0 > 0
                expect
                  math.nav_within_circuit_breaker(
                    e_hold_0,
                    s_0,
                    va,
                    vs,
                    ms.nav_anchor_num,
                    ms.nav_anchor_den,
                    cfg.max_nav_deviation_bps,
                  )
              } else {
                Void
              }
              (e_nav, Some((ms, dep_next, liab_next)))
            }
          let AccrualResult { e_pre, fees_pre, .. } =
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
          expect e_pre > 0 || ( e_pre == 0 && s_0 == 0 )
          let x_lock = e_pre + va
          let y_lock = s_0 + vs
          expect valid_lock_pair(x_lock, y_lock)
          let exit_liq = builtin.un_i_data(ex_d)
          let fill_num = builtin.un_i_data(fn_d)
          let fill_den = builtin.un_i_data(fd_d)
          expect
            valid_lock_exit_liquidity(
              exit_liq,
              st.idle_assets,
              math.owed_fees_of(fees_pre),
              e_pre,
              s_0,
              ep.total_sealed_redemptions,
              fill_num,
              fill_den,
              effective_exit_bps,
              x_lock,
              y_lock,
            )
          let next_ms_opt =
            when managed_update is {
              None -> None
              Some((ms, dep_next, liab_next)) ->
                Some(
                  ManagedState {
                    strategy_nonce: ms.strategy_nonce,
                    deployed_value: dep_next,
                    liabilities: liab_next,
                    nav_anchor_num: x_lock,
                    nav_anchor_den: y_lock,
                    position_slots: ms.position_slots,
                  },
                )
            }
          let next_ep =
            EpochInfo {
              ..ep,
              phase: 3,
              ready_at: Some(tx_lower),
              locked_epoch_x: x_lock,
              locked_epoch_y: y_lock,
              realized_exit_liquidity: exit_liq,
              fill_numerator: fill_num,
              fill_denominator: fill_den,
              settled_deposits: 0,
              settled_redemptions: 0,
            }
          (encode_epoch_state(next_ep), fees_pre, next_ms_opt)
        }

        // Tag 3: CompleteEpoch (Ready -> Open)
        3 -> {
          expect [] = act_fields
          expect ep.phase == 3
          let full_drain =
            ep.settled_deposits == ep.total_sealed_deposits && ep.settled_redemptions == ep.total_sealed_redemptions
          let mgr_timeout =
            (
              satisfies_opt_role_d(cfg.manager_d, tx) || satisfies_opt_role_d(
                cfg.admin_d,
                tx,
              )
            ) && timeout_reached(
              ep.ready_at,
              tx_lower_opt,
              cfg.epoch_drain_timeout_ms,
            )
          let ttl_escape =
            timeout_reached(ep.sealed_at, tx_lower_opt, cfg.max_request_ttl_ms)
          expect full_drain || mgr_timeout || ttl_escape
          (reset_epoch_state(ep.epoch_id + 1), st.fees, st.managed)
        }

        // Tag 4: AbortEpoch (Sealed | Realizing -> Open)
        4 -> {
          expect [] = act_fields
          expect ep.phase == 1 || ep.phase == 2
          let is_op =
            satisfies_opt_role_d(cfg.manager_d, tx) || satisfies_opt_role_d(
              cfg.admin_d,
              tx,
            )
          let is_insolvent =
            when st.health is {
              Insolvent -> True
              Closing { insolvent: True, .. } -> True
              _ -> False
            }
          let ttl_escape =
            timeout_reached(ep.sealed_at, tx_lower_opt, cfg.max_request_ttl_ms)
          expect is_op || is_insolvent || ttl_escape
          (reset_epoch_state(ep.epoch_id + 1), st.fees, st.managed)
        }

        _ -> fail
      }
    let state_out = auth.output_at(tx, s_ix)
    let state_out_addr_d: Data = state_out.address
    let next_st: Data =
      StateDatum {
        ..st,
        sequence: st.sequence + 1,
        pause: pause_next,
        fees: fees_next,
        managed: managed_next,
        epoch: Some(next_ep_d),
      }
    and {
      state_out_addr_d == cfg.expected_state_addr_d,
      state_out.datum == InlineDatum(wrap_tagged(next_st, tag_state_datum)),
      custody.verify_state_physical_custody(
        state_out,
        vault_id,
        cfg.underlying,
        cfg.underlying_cip113,
        cfg.is_direct_custody,
        st.idle_assets,
        st.storage_lovelace,
      ),
      custody.receipts_preserved(state_in.output, state_out, cfg.underlying),
      custody.verify_cip113_companion_custody(
        tx,
        vault_id,
        cfg.underlying,
        cfg.underlying_cip113,
        st.idle_assets,
        st.idle_assets,
        False,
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
