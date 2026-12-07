/// Mandatory global unparameterized Runtime Admin & Emergency Logic Module (`CVS-CORE §5–§7`, v3.4).
/// Reads `ConfigDatum` STRICTLY from `tx.reference_inputs` (never spends/mutates `ConfigDatum`!).
/// Implements all 6 runtime `AdminAction` tags (`0..5`):
///   0: CollectFees (ClaimUnderlying zero-oracle cash sweep OR DirectCustody ClaimFeeShares)
///   1: TopUpReserve
///   2: SetPause (bounded `PauseState`)
///   3: SetHealth (with Valuation v2 re-anchor on recovery to Healthy)
///   4: InsolventWipeoutRedeem (oracle-free wipeout & post-close dust burn on ALL vaults)
///   5: Recapitalize

use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use cvs/auth
use cvs/cip113
use cvs/config
use cvs/constants
use cvs/custody
use cvs/math.{AccrualResult, BulkShareClaimResult}
use cvs/types.{
  AdminLogicRedeemer, Cip113Programmable, ClaimFeeShares, ClaimUnderlying,
  Closing, CollectFees, DirectCustody, FeeState, GovernanceConfig, HealthState,
  Healthy, Impaired, Insolvent, InsolventWipeoutRedeem, ManagedState,
  ManagedVault, PauseState, Recapitalize, SetHealth, SetPause, StateDatum,
  TopUpReserve, VaultTerms, decode_governance, decode_terms, epoch_is_open,
  epoch_not_ready, tag_state_datum, wrap_tagged,
}
use cvs/valuation.{PortfolioNavResult}

type AdminPatch {
  AdminPatch {
    idle: Int,
    supply: Int,
    storage: Int,
    health: HealthState,
    pause: Option<PauseState>,
    fees: Option<FeeState>,
    managed: Option<ManagedState>,
    mint_delta: Int,
  }
}

validator admin_logic {
  withdraw(
    redeemer: AdminLogicRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect redeemer.magic == constants.magic
    expect redeemer.wire_version == constants.wire_version
    expect Some(s_ix) = redeemer.state_output
    let vault_id = redeemer.vault_id
    // Strictly read-only ConfigDatum from tx.reference_inputs!
    let (_, cfg, modules) = auth.find_config_ref(tx, vault_id)
    expect modules.admin_logic == own_hash
    let terms = decode_terms(cfg.terms)
    let governance = decode_governance(cfg.governance)
    let state_in = auth.find_input(tx, redeemer.state_input_ref)
    let state_addr = config.expected_state_address(modules, terms)
    expect state_in.output.address == state_addr
    let st = auth.decode_state_output(state_in.output, vault_id)
    expect st.config_version == cfg.config_version
    expect math.valid_uqty(st.sequence + 1)
    let tx_lower_opt = auth.tx_lower_bound(tx)
    let (_, pause_auto) = auth.eval_pause(st.pause, tx_lower_opt)
    let is_direct = terms.accounting_profile == DirectCustody
    let base =
      AdminPatch {
        idle: st.idle_assets,
        supply: st.economic_supply,
        storage: st.storage_lovelace,
        health: st.health,
        pause: pause_auto,
        fees: st.fees,
        managed: st.managed,
        mint_delta: 0,
      }
    let patch =
      when redeemer.action is {
        // --------------------------------------------------------------------
        // Tag 0: CollectFees (ClaimUnderlying OR DirectCustody ClaimFeeShares)
        // --------------------------------------------------------------------
        CollectFees { claim } -> {
          expect Some(fs) = st.fees
          let state_ref_tag: Data = redeemer.state_input_ref
          when claim is {
            ClaimUnderlying { amount, fee_output } -> {
              expect
                when st.health is {
                  Healthy -> True
                  Impaired -> True
                  Closing { insolvent: False, .. } -> True
                  _ -> False
                }
              expect s_ix != fee_output
              let max_claim =
                if fs.owed_fees < st.idle_assets {
                  fs.owed_fees
                } else {
                  st.idle_assets
                }
              expect amount >= 1 && amount <= max_claim
              expect amount == max_claim || is_admin_or_manager(governance, tx)
              let fee_out = auth.output_at(tx, fee_output)
              expect
                fee_out.address == cip113.resolve_fee_output_address(
                  terms.fees.fee_recipient,
                  False,
                  terms.underlying_cip113,
                  terms.share_profile,
                  vault_id,
                )
              expect auth.has_inline_datum_tag(fee_out, state_ref_tag)
              expect
                auth.asset_quantity(fee_out.value, terms.underlying) >= amount
              AdminPatch {
                ..base,
                idle: st.idle_assets - amount,
                fees: Some(FeeState { ..fs, owed_fees: fs.owed_fees - amount }),
              }
            }

            ClaimFeeShares { amount, fee_output } -> {
              expect is_direct
              expect st.health == Healthy
              expect s_ix != fee_output
              expect epoch_not_ready(st.epoch)
              if terms.fees.management_bps > 0 {
                let (l, u) = auth.finite_validity_window(tx)
                expect u - l <= terms.max_tx_validity_ms
              } else {
                Void
              }
              let AccrualResult { fees_pre, .. } =
                math.accrue_fees(
                  st.idle_assets,
                  st.economic_supply,
                  terms.virtual_assets,
                  terms.virtual_shares,
                  st.health,
                  terms.fees,
                  st.fees,
                  tx_lower_opt,
                )
              expect Some(fs_pre) = fees_pre
              expect
                amount == fs_pre.owed_fees || is_admin_or_manager(
                  governance,
                  tx,
                )
              let BulkShareClaimResult {
                fee_shares,
                owed_fees_next,
                supply_next,
                ..
              } =
                math.calc_claim_fee_shares(
                  st.idle_assets,
                  st.economic_supply,
                  terms.virtual_assets,
                  terms.virtual_shares,
                  fs_pre.owed_fees,
                  amount,
                )
              let fee_out = auth.output_at(tx, fee_output)
              let (spol, sname) =
                custody.share_asset_id(vault_id, terms.share_profile)
              expect
                fee_out.address == cip113.resolve_fee_output_address(
                  terms.fees.fee_recipient,
                  True,
                  terms.underlying_cip113,
                  terms.share_profile,
                  vault_id,
                )
              expect auth.has_inline_datum_tag(fee_out, state_ref_tag)
              expect
                assets.quantity_of(fee_out.value, spol, sname) >= fee_shares
              // Post-claim HWM max-ratchet prevents dt = 0 phantom performance-fee loops!
              let fees_post =
                math.ratchet_hwm_on_reentry(
                  Some(FeeState { ..fs_pre, owed_fees: owed_fees_next }),
                  st.idle_assets - owed_fees_next,
                  supply_next,
                  terms.virtual_assets,
                  terms.virtual_shares,
                )
              AdminPatch {
                ..base,
                supply: supply_next,
                fees: fees_post,
                mint_delta: fee_shares,
              }
            }
          }
        }

        // --------------------------------------------------------------------
        // Tag 1: TopUpReserve
        // --------------------------------------------------------------------
        TopUpReserve { added_lovelace } -> {
          expect
            added_lovelace >= governance.min_reserve_topup_lovelace && added_lovelace >= 1
          let new_storage = st.storage_lovelace + added_lovelace
          expect math.valid_uqty(new_storage)
          AdminPatch { ..base, storage: new_storage }
        }

        // --------------------------------------------------------------------
        // Tag 2: SetPause
        // --------------------------------------------------------------------
        SetPause { new_flags, expires_at } -> {
          expect Some(p_auth) = governance.pause_authority
          expect auth.satisfies_role(p_auth, tx)
          expect new_flags >= 0 && new_flags <= 15
          let next_pause =
            if new_flags == 0 {
              expect expires_at == None
              None
            } else {
              expect Some(exp) = expires_at
              expect Some(tx_upper) = auth.tx_upper_bound(tx)
              expect
                exp > tx_upper && exp <= tx_upper + governance.max_pause_duration_ms && exp <= constants.posix_ms_max
              Some(PauseState { flags: new_flags, expires_at: exp })
            }
          expect next_pause != st.pause
          AdminPatch { ..base, pause: next_pause }
        }

        // --------------------------------------------------------------------
        // Tag 3: SetHealth
        // --------------------------------------------------------------------
        SetHealth { new_health } -> {
          expect new_health != st.health
          expect
            when st.health is {
              Closing { .. } -> False
              _ -> True
            }
          let (fees_next, managed_next) =
            when new_health is {
              Impaired -> {
                expect st.health == Healthy
                expect is_admin_or_manager(governance, tx)
                expect epoch_not_ready(st.epoch)
                (st.fees, st.managed)
              }
              Healthy -> {
                expect st.health == Impaired || st.health == Insolvent
                expect Some(admin_auth) = governance.admin
                expect auth.satisfies_role(admin_auth, tx)
                expect epoch_is_open(st.epoch)
                let (l, u) = auth.finite_validity_window(tx)
                expect l >= 0 && l <= constants.posix_ms_max
                if terms.fees.management_bps > 0 && st.fees != None {
                  expect u - l <= terms.max_tx_validity_ms
                } else {
                  Void
                }
                let next_fs =
                  when st.fees is {
                    None -> None
                    Some(fs) -> {
                      expect l >= fs.last_fee_timestamp
                      Some(FeeState { ..fs, last_fee_timestamp: l })
                    }
                  }
                let owed_0 = math.owed_fees_of(st.fees)
                let nav =
                  resolve_live_e0(
                    tx,
                    vault_id,
                    terms,
                    st,
                    redeemer.state_input_ref,
                    l,
                    u,
                  )
                let e_hold = nav.e_total - owed_0
                expect e_hold > 0
                let next_ms =
                  when st.managed is {
                    None -> None
                    Some(ms) -> {
                      let new_dep =
                        nav.e_total - st.idle_assets + nav.total_liabilities
                      expect math.valid_sqty(new_dep)
                      let new_num = e_hold + terms.virtual_assets
                      let new_den = st.economic_supply + terms.virtual_shares
                      expect
                        math.valid_uqty_pos(new_num) && math.valid_uqty_pos(
                          new_den,
                        )
                      Some(
                        ManagedState {
                          ..ms,
                          deployed_value: new_dep,
                          liabilities: nav.total_liabilities,
                          nav_anchor_num: new_num,
                          nav_anchor_den: new_den,
                        },
                      )
                    }
                  }
                (next_fs, next_ms)
              }
              Closing { close_after, insolvent } -> {
                expect Some(admin_auth) = governance.admin
                expect auth.satisfies_role(admin_auth, tx)
                expect epoch_is_open(st.epoch)
                expect Some(tx_upper) = auth.tx_upper_bound(tx)
                expect
                  close_after >= tx_upper + terms.max_request_ttl_ms && close_after <= constants.posix_ms_max
                expect insolvent == ( st.health == Insolvent )
                (st.fees, st.managed)
              }
              Insolvent -> fail @"use CheckpointNAV for Insolvent transition"
            }
          AdminPatch {
            ..base,
            health: new_health,
            fees: fees_next,
            managed: managed_next,
          }
        }

        // --------------------------------------------------------------------
        // Tag 4: InsolventWipeoutRedeem (Oracle-free wipeout + post-close dust burn)
        // --------------------------------------------------------------------
        InsolventWipeoutRedeem { exact_shares, receiver_output } -> {
          expect epoch_is_open(st.epoch)
          expect
            st.economic_supply > 0 && exact_shares >= 1 && exact_shares <= st.economic_supply
          let is_insolvent_mode =
            when st.health is {
              Insolvent -> True
              Closing { insolvent: True, .. } -> True
              Closing { close_after, insolvent: False } -> {
                expect Some(l) = tx_lower_opt
                expect l >= close_after
                let e_0 =
                  when st.managed is {
                    None -> st.idle_assets
                    Some(ms) ->
                      if ms.deployed_value == 0 && ms.liabilities == 0 && ms.position_slots == [] && terms.underlying_cip113 == None && custody.without_underlying_and_ada(
                        state_in.output.value,
                        terms.underlying,
                      ) == assets.from_asset(
                        vault_id,
                        constants.token_state,
                        1,
                      ) {
                        st.idle_assets
                      } else {
                        let (wl, wu) = auth.finite_validity_window(tx)
                        resolve_live_e0(
                          tx,
                          vault_id,
                          terms,
                          st,
                          redeemer.state_input_ref,
                          wl,
                          wu,
                        ).e_total
                      }
                  }
                let e_hold = e_0 - math.owed_fees_of(st.fees)
                expect
                  e_hold <= 0 || math.quote_redeem(
                    e_hold,
                    st.economic_supply,
                    terms.virtual_assets,
                    terms.virtual_shares,
                    0,
                    st.economic_supply,
                  ).net == 0
                False
              }
              _ -> fail @"InsolventWipeoutRedeem requires Insolvent or Closing"
            }
          let distributable_idle =
            if is_insolvent_mode {
              st.idle_assets
            } else {
              let net_idle = st.idle_assets - math.owed_fees_of(st.fees)
              if net_idle > 0 {
                net_idle
              } else {
                0
              }
            }
          let a_out = exact_shares * distributable_idle / st.economic_supply
          let s_post = st.economic_supply - exact_shares
          expect
            if a_out > 0 {
              expect Some(r_ix) = receiver_output
              expect r_ix != s_ix
              let recv_out = auth.output_at(tx, r_ix)
              let addr_ok =
                when terms.underlying_cip113 is {
                  Some(proto) ->
                    cip113.valid_plb_address(
                      recv_out.address,
                      proto.programmable_logic_base,
                      vault_id,
                    )
                  None -> True
                }
              addr_ok && auth.asset_quantity(recv_out.value, terms.underlying) >= a_out
            } else {
              receiver_output == None
            }
          let fees_post =
            when st.fees is {
              None -> None
              Some(fs) ->
                if is_insolvent_mode {
                  Some(FeeState { ..fs, owed_fees: 0, fee_mgmt_rem: 0 })
                } else {
                  let rem_next =
                    if s_post == 0 {
                      0
                    } else {
                      fs.fee_mgmt_rem
                    }
                  Some(FeeState { ..fs, fee_mgmt_rem: rem_next })
                }
            }
          AdminPatch {
            ..base,
            idle: st.idle_assets - a_out,
            supply: s_post,
            fees: fees_post,
            mint_delta: -exact_shares,
          }
        }

        // --------------------------------------------------------------------
        // Tag 5: Recapitalize
        // --------------------------------------------------------------------
        Recapitalize { amount } -> {
          expect epoch_is_open(st.epoch)
          expect st.health == Impaired || st.health == Insolvent
          expect math.valid_uqty_pos(amount)
          let idle_post = st.idle_assets + amount
          expect math.valid_uqty(idle_post)
          let owed_0 = math.owed_fees_of(st.fees)
          let managed_next =
            when st.managed is {
              None -> None
              Some(ms) -> {
                let e_a =
                  idle_post + ms.deployed_value - ms.liabilities - owed_0
                if e_a > 0 && math.valid_uqty(e_a + terms.virtual_assets) && math.valid_uqty(
                  st.economic_supply + terms.virtual_shares,
                ) {
                  Some(
                    ManagedState {
                      ..ms,
                      nav_anchor_num: e_a + terms.virtual_assets,
                      nav_anchor_den: st.economic_supply + terms.virtual_shares,
                    },
                  )
                } else {
                  Some(ms)
                }
              }
            }
          AdminPatch { ..base, idle: idle_post, managed: managed_next }
        }
      }
    // Single shared share-mint/burn, CIP-113 issuance, StateDatum & custody verification tail!
    expect
      custody.verify_share_mint_delta(
        tx,
        vault_id,
        terms.share_profile,
        patch.mint_delta,
      )
    expect
      if patch.mint_delta == 0 {
        True
      } else {
        when terms.share_profile is {
          Cip113Programmable { issuance_logic, .. } ->
            auth.has_withdraw_zero(tx, issuance_logic)
          _ -> True
        }
      }
    let state_out = auth.output_at(tx, s_ix)
    let next_st: Data =
      StateDatum {
        ..st,
        sequence: st.sequence + 1,
        idle_assets: patch.idle,
        economic_supply: patch.supply,
        storage_lovelace: patch.storage,
        health: patch.health,
        pause: patch.pause,
        fees: patch.fees,
        managed: patch.managed,
      }
    and {
      state_out.address == state_addr,
      state_out.datum == InlineDatum(wrap_tagged(next_st, tag_state_datum)),
      custody.verify_state_physical_custody(
        state_out,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        is_direct,
        patch.idle,
        patch.storage,
      ),
      custody.receipts_preserved(state_in.output, state_out, terms.underlying),
      custody.verify_cip113_companion_custody(
        tx,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        st.idle_assets,
        patch.idle,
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

fn resolve_live_e0(
  tx: Transaction,
  vault_id: PolicyId,
  terms: VaultTerms,
  st: StateDatum,
  state_input_ref: OutputReference,
  tx_lower: Int,
  tx_upper: Int,
) -> PortfolioNavResult {
  when terms.accounting_profile is {
    DirectCustody ->
      PortfolioNavResult {
        e_total: st.idle_assets,
        gross_assets: st.idle_assets,
        total_liabilities: 0,
        net_equity: st.idle_assets,
      }
    ManagedVault { valuation_validator, max_valuation_age_ms, .. } -> {
      expect Some(ms) = st.managed
      valuation.resolve_portfolio_nav(
        tx,
        vault_id,
        terms.underlying,
        st.idle_assets,
        state_input_ref,
        ms.strategy_nonce,
        valuation_validator,
        max_valuation_age_ms,
        tx_lower,
        tx_upper,
      )
    }
  }
}

fn is_admin_or_manager(gov: GovernanceConfig, tx: Transaction) -> Bool {
  let adm =
    when gov.admin is {
      Some(a) -> auth.satisfies_role(a, tx)
      None -> False
    }
  let mgr =
    when gov.manager is {
      Some(m) -> auth.satisfies_role(m, tx)
      None -> False
    }
  adm || mgr
}
