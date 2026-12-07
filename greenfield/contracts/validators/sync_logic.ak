/// Global unparameterized ERC-4626 Synchronous Vault Logic Module (`CVS-SYNC`, v3.4).
/// Implements `Deposit (0)`, `Mint (1)`, `Withdraw (2)`, `Redeem (3)` with:
/// - Unified `owed_fees` (ZERO `fee_output` on user txs, pure share mint/burn!)
/// - Full CIP-68 & CIP-113 programmable token support (underlying AND shares)
/// - Valuation v2 (Mode 1 & Mode 2) + true per-share virtual NAV circuit breaker (immutable anchor)
/// - `Closing(_, False)` exit fee waiver (`effective_exit_bps = 0`) & pause auto-clear
/// - Mandatory Tier-1 receipt conservation & `max_backing` on entry only

use cardano/address.{Credential, Script}
use cardano/assets
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction}
use cvs/auth
use cvs/cip113
use cvs/config
use cvs/constants
use cvs/custody
use cvs/math.{AccrualResult, Quote}
use cvs/types.{
  Cip113Programmable, Closing, Deposit, DirectCustody, FeeState, Healthy,
  Impaired, Insolvent, ManagedVault, Mint, Redeem, StateDatum,
  SyncLogicRedeemer, Withdraw, decode_terms, epoch_is_open, tag_state_datum,
  wrap_tagged,
}
use cvs/valuation

validator sync_logic {
  withdraw(
    redeemer: SyncLogicRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect redeemer.magic == constants.magic
    expect redeemer.wire_version == constants.wire_version
    expect redeemer.state_output != redeemer.receiver_output
    let vault_id = redeemer.vault_id
    // Load ConfigDatum from reference_inputs & verify module binding
    let (_, cfg, modules) = auth.find_config_ref(tx, vault_id)
    let cfg_ver = cfg.config_version
    let terms = decode_terms(cfg.terms)
    expect modules.sync_logic == Some(own_hash)
    // Load spent StateDatum (Role-Before-Datum)
    let state_in = auth.find_input(tx, redeemer.state_input_ref)
    expect state_in.output.address == config.expected_state_address(modules, terms)
    let st_datum = auth.decode_state_output(state_in.output, vault_id)
    let StateDatum {
      config_version,
      sequence,
      idle_assets,
      economic_supply: s_0,
      storage_lovelace,
      health,
      pause,
      fees: fees_in,
      managed,
      epoch,
      ..
    } = st_datum
    expect config_version == cfg_ver
    // Epoch phase isolation: block sync while Tier-2 epoch != Open
    expect epoch_is_open(epoch)
    // Determine entry vs exit
    let is_entry =
      when redeemer.op is {
        Deposit { .. } -> True
        Mint { .. } -> True
        Withdraw { .. } -> False
        Redeem { .. } -> False
      }
    // Execution mode gate
    if is_entry {
      expect auth.has_bit(terms.execution_modes, constants.mode_sync_entry)
    } else {
      expect auth.has_bit(terms.execution_modes, constants.mode_sync_exit)
    }
    // Validity window & pause auto-clear
    let tx_lower_opt = auth.tx_lower_bound(tx)
    let (eff_pause, pause_next) = auth.eval_pause(pause, tx_lower_opt)
    if is_entry {
      expect !auth.has_bit(eff_pause, constants.pause_entry)
    } else {
      expect !auth.has_bit(eff_pause, constants.pause_exit)
    }
    // Health gate & effective_exit_bps waiver on Closing(_, False)
    let effective_exit_bps =
      when health is {
        Healthy -> terms.fees.exit_bps
        Impaired -> {
          expect !is_entry
          terms.fees.exit_bps
        }
        Closing { insolvent: False, .. } -> {
          expect !is_entry
          0
        }
        Insolvent -> fail @"use admin_logic::InsolventWipeoutRedeem"
        Closing { insolvent: True, .. } ->
          fail @"use admin_logic::InsolventWipeoutRedeem"
      }
    // Enforce management_bps validity-width cap when active
    if terms.fees.management_bps > 0 && fees_in != None {
      let (l, u) = auth.finite_validity_window(tx)
      expect u - l <= terms.max_tx_validity_ms
    } else {
      Void
    }
    // Resolve pre-fee total equity E_0 & per-share virtual NAV circuit breaker
    let owed_0 = math.owed_fees_of(fees_in)
    let e_0 =
      when terms.accounting_profile is {
        DirectCustody -> {
          expect managed == None
          idle_assets
        }
        ManagedVault {
          valuation_validator,
          max_valuation_age_ms,
          max_nav_deviation_bps,
          ..
        } -> {
          expect Some(ms) = managed
          let (l, u) = auth.finite_validity_window(tx)
          let nav =
            valuation.resolve_portfolio_nav(
              tx,
              vault_id,
              terms.underlying,
              idle_assets,
              redeemer.state_input_ref,
              ms.strategy_nonce,
              valuation_validator,
              max_valuation_age_ms,
              l,
              u,
            )
          let e_hold_0 = nav.e_total - owed_0
          if max_nav_deviation_bps > 0 && s_0 > 0 {
            expect e_hold_0 > 0
            expect
              math.nav_within_circuit_breaker(
                e_hold_0,
                s_0,
                terms.virtual_assets,
                terms.virtual_shares,
                ms.nav_anchor_num,
                ms.nav_anchor_den,
                max_nav_deviation_bps,
              )
          } else {
            Void
          }
          nav.e_total
        }
      }
    // Dynamic solvency guard before accrual
    let e_hold_init = e_0 - owed_0
    expect e_hold_init > 0 || ( e_hold_init == 0 && s_0 == 0 )
    // Unified owed_fees management + HWM accrual (ZERO mint, ZERO fee_output!)
    let AccrualResult { e_pre, fees_pre, .. } =
      math.accrue_fees(
        e_0,
        s_0,
        terms.virtual_assets,
        terms.virtual_shares,
        health,
        terms.fees,
        fees_in,
        tx_lower_opt,
      )
    // Quote ERC-4626 operation & verify slippage/bounds
    let quote: Quote =
      when redeemer.op is {
        Deposit { gross_assets, min_shares } -> {
          expect math.valid_uqty_pos(gross_assets)
          expect math.valid_uqty_pos(min_shares)
          let q =
            math.quote_deposit(
              e_pre,
              s_0,
              terms.virtual_assets,
              terms.virtual_shares,
              terms.fees.entry_bps,
              gross_assets,
            )
          expect q.net > 0 && q.shares >= min_shares
          q
        }
        Mint { exact_shares, max_assets } -> {
          expect math.valid_uqty_pos(exact_shares)
          expect math.valid_uqty_pos(max_assets)
          let q =
            math.quote_mint(
              e_pre,
              s_0,
              terms.virtual_assets,
              terms.virtual_shares,
              terms.fees.entry_bps,
              exact_shares,
            )
          expect q.gross > 0 && q.gross <= max_assets
          q
        }
        Withdraw { net_assets, max_shares } -> {
          expect s_0 > 0 && e_pre > 0
          expect math.valid_uqty_pos(net_assets)
          expect math.valid_uqty_pos(max_shares)
          let q =
            math.quote_withdraw(
              e_pre,
              s_0,
              terms.virtual_assets,
              terms.virtual_shares,
              effective_exit_bps,
              net_assets,
            )
          expect q.shares >= 1 && q.shares <= max_shares && q.shares <= s_0
          q
        }
        Redeem { exact_shares, min_assets } -> {
          expect s_0 > 0 && e_pre > 0
          expect math.valid_uqty_pos(exact_shares) && exact_shares <= s_0
          expect math.valid_uqty_pos(min_assets)
          let q =
            math.quote_redeem(
              e_pre,
              s_0,
              terms.virtual_assets,
              terms.virtual_shares,
              effective_exit_bps,
              exact_shares,
            )
          expect q.gross > 0 && q.net >= min_assets
          q
        }
      }
    // Compute post-op custody, equity, supply, and Unified owed_fees
    let (idle_post, e_post, s_post, mint_delta) =
      if is_entry {
        (idle_assets + quote.gross, e_pre + quote.net, s_0 + quote.shares, quote.shares)
      } else {
        (idle_assets - quote.net, e_pre - quote.gross, s_0 - quote.shares, -quote.shares)
      }
    // Hardened post-op solvency, liquidity & UQty upper bounds
    expect idle_post >= 0 && math.valid_uqty(idle_post)
    expect e_post > 0 || ( e_post == 0 && s_post == 0 )
    expect !is_entry || math.valid_uqty(e_post)
    expect math.valid_uqty(s_post)
    expect math.valid_uqty(sequence + 1)
    // max_backing applies strictly to entry (never blocks exits!)
    let cap_ok =
      if is_entry {
        when terms.max_backing is {
          None -> True
          Some(cap) -> e_post <= cap
        }
      } else {
        True
      }
    expect cap_ok
    // Update FeeState: add entry/exit fee into owed_fees; handle full-exit rem reset & re-entry HWM ratchet
    let fees_post =
      when fees_pre is {
        None -> {
          expect quote.fee == 0
          None
        }
        Some(fs) -> {
          let owed_next = fs.owed_fees + quote.fee
          expect math.valid_uqty(owed_next)
          let rem_next =
            if s_post == 0 {
              0
            } else {
              fs.fee_mgmt_rem
            }
          let updated = Some(FeeState { ..fs, owed_fees: owed_next, fee_mgmt_rem: rem_next })
          if s_0 == 0 && s_post > 0 {
            math.ratchet_hwm_on_reentry(
              updated,
              e_post,
              s_post,
              terms.virtual_assets,
              terms.virtual_shares,
            )
          } else {
            updated
          }
        }
      }
    // Verify exact pure share mint/burn delta & CIP-113 issuance_logic withdrawal
    expect
      custody.verify_share_mint_delta(
        tx,
        vault_id,
        terms.share_profile,
        mint_delta,
      )
    let cip113_issuance_ok =
      when terms.share_profile is {
        Cip113Programmable { issuance_logic, .. } ->
          auth.has_withdraw_zero(tx, issuance_logic)
        _ -> True
      }
    expect cip113_issuance_ok
    // Verify continuing StateDatum output (anchor `managed` strictly immutable!)
    let state_out = auth.output_at(tx, redeemer.state_output)
    let expected_state: Data =
      StateDatum {
        ..st_datum,
        sequence: sequence + 1,
        idle_assets: idle_post,
        economic_supply: s_post,
        pause: pause_next,
        fees: fees_post,
      }
    let expected_state_d: Data = wrap_tagged(expected_state, tag_state_datum)
    expect state_out.address == state_in.output.address
    expect state_out.datum == InlineDatum(expected_state_d)
    expect
      custody.verify_state_physical_custody(
        state_out,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        terms.accounting_profile == DirectCustody,
        idle_post,
        storage_lovelace,
      )
    expect custody.receipts_preserved(state_in.output, state_out, terms.underlying)
    expect
      custody.verify_cip113_companion_custody(
        tx,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        idle_assets,
        idle_post,
        False,
      )
    // Verify receiver_output receives exact user shares (entry) or underlying (exit)
    let recv_out = auth.output_at(tx, redeemer.receiver_output)
    if is_entry {
      let (spol, sname) = custody.share_asset_id(vault_id, terms.share_profile)
      let addr_ok =
        when terms.share_profile is {
          Cip113Programmable { protocol, .. } ->
            cip113.valid_plb_address(
              recv_out.address,
              protocol.programmable_logic_base,
              vault_id,
            )
          _ -> True
        }
      addr_ok && assets.quantity_of(recv_out.value, spol, sname) >= quote.shares
    } else {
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
      addr_ok && auth.asset_quantity(recv_out.value, terms.underlying) >= quote.net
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
