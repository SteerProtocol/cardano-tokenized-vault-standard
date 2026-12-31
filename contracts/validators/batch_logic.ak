/// Global unparameterized ERC-7540 Lean Full-Fill Async Batch Settlement Module (`CVS-ASYNC §4`).
/// - Strict canonical `OutRef` ascending ordering & exact 1-to-1 coverage of `request_guard` inputs
/// - Single-snapshot order-independent pricing against crystallized `(X, Y)`
/// - Unified `owed_fees` (ZERO `fee_output` on user batches, ZERO fee share minting, zero-net-mint safe!)
/// - Full CIP-68 & CIP-113 support (`RequestEscrowDatum`, `ClaimEscrowDatum`, unified carry-ADA pool `P_ada`)
/// - Dual delivery modes: `FundedClaim` (acyclic `claim_script`) & `DirectDelivery` (`InlineDatum(request_ref)`)
/// - Base OR Enterprise `settler_reward_output`, `Closing(_, False)` `effective_exit_bps = 0`, pause auto-clear

use aiken/builtin
use aiken/collection/list
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, OutputReference, Transaction}
use cvs/auth
use cvs/cip113
use cvs/config
use cvs/constants
use cvs/custody
use cvs/math.{AccrualResult}
use cvs/types.{
  Ada, Asset, BatchLogicRedeemer, Cip113Programmable, Closing,
  DepositExactGross, DirectCustody, DirectDelivery, FeeState, FundedClaim,
  Healthy, Impaired, Insolvent, ManagedVault, NativeAsset, RedeemExactShares,
  RequestBody, SettleEntry, StateDatum, VaultTerms, decode_settlers,
  decode_terms, tag_claim_datum, tag_claim_escrow_datum, tag_request_datum,
  tag_request_escrow_datum, tag_state_datum, wrap_tagged,
}
use cvs/valuation

type BatchCtx {
  BatchCtx {
    tx: Transaction,
    vault_id: PolicyId,
    state_cfg_ver: Int,
    terms: VaultTerms,
    request_guard_hash: ByteArray,
    claim_hash: ByteArray,
    state_input_ref: OutputReference,
    share_asset: Asset,
    u_pl_base: Option<ByteArray>,
    s_pl_base: Option<ByteArray>,
    tx_lower: Int,
    tx_upper: Int,
    snap_x: Int,
    snap_y: Int,
    effective_exit_bps: Int,
  }
}

type BatchAccum {
  BatchAccum {
    idle_delta: Int,
    e_delta: Int,
    fee_total: Int,
    s_out: Int,
    s_in: Int,
    settler_fee_total: Int,
    used_cip113_req_escrow: Bool,
  }
}

validator batch_logic {
  withdraw(
    redeemer: BatchLogicRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect redeemer.magic == constants.magic
    expect redeemer.wire_version == constants.wire_version
    let vault_id = redeemer.vault_id
    // Load ConfigDatum from reference_inputs & verify bindings
    let (_, cfg, modules) = auth.find_config_ref(tx, vault_id)
    let cfg_ver = cfg.config_version
    let terms = decode_terms(cfg.terms)
    expect modules.batch_logic == Some(own_hash)
    expect Some(claim_hash) = modules.claim_script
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
    // Tier-1 Lean Full-Fill settlement only (`epoch == None`; Tier-2 pro-rata epoch draining is handled by `epoch_batch_logic`)
    expect epoch == None
    // Collect ALL request_guard inputs (exact 1-to-1 coverage, strict canonical OutRef order,
    // batch bounds, and pairwise disjoint output indices are all verified in a single pass!)
    let req_inputs =
      list.filter(
        tx.inputs,
        fn(i) {
          i.output.address.payment_credential == Script(modules.request_guard)
        },
      )
    let init_outs =
      when redeemer.settler_reward_output is {
        Some(rix) -> {
          expect rix != redeemer.state_output
          [rix, redeemer.state_output]
        }
        None -> [redeemer.state_output]
      }
    // Finite validity window & management_bps validity-width cap
    let (tx_lower, tx_upper) = auth.finite_validity_window(tx)
    if terms.fees.management_bps > 0 && fees_in != None {
      expect tx_upper - tx_lower <= terms.max_tx_validity_ms
    } else {
      Void
    }
    // Settler authorization
    expect auth.satisfies_settler(decode_settlers(terms.settlers), tx)
    // Pause evaluation & mandatory auto-clear
    let (eff_pause, pause_next) = auth.eval_pause(pause, Some(tx_lower))
    expect !auth.has_bit(eff_pause, constants.pause_async_request)
    // Health gate & effective_exit_bps waiver on Closing(_, False)
    let (deposits_allowed_health, effective_exit_bps) =
      when health is {
        Healthy -> (True, terms.fees.exit_bps)
        Impaired -> (False, terms.fees.exit_bps)
        Closing { insolvent: False, .. } -> (False, 0)
        Insolvent -> fail @"use admin_logic::InsolventWipeoutRedeem"
        Closing { insolvent: True, .. } ->
          fail @"use admin_logic::InsolventWipeoutRedeem"
      }
    // Valuation v1 & per-share virtual NAV circuit breaker (anchor `managed` strictly immutable!)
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
              tx_lower,
              tx_upper,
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
    // Pre-batch solvency & Unified owed_fees accrual (ZERO fee_output, ZERO fee share mint!)
    let e_hold_init = e_0 - owed_0
    expect e_hold_init > 0 || ( e_hold_init == 0 && s_0 == 0 )
    let AccrualResult { e_pre, fees_pre, .. } =
      math.accrue_fees(
        e_0,
        s_0,
        terms.virtual_assets,
        terms.virtual_shares,
        health,
        terms.fees,
        fees_in,
        Some(tx_lower),
      )
    expect e_pre > 0 || ( e_pre == 0 && s_0 == 0 )
    // Single-snapshot pricing anchor (X, Y) shared across EVERY request in the batch
    let snap_x = e_pre + terms.virtual_assets
    let snap_y = s_0 + terms.virtual_shares
    let (spol, sname) = custody.share_asset_id(vault_id, terms.share_profile)
    let share_asset = NativeAsset { policy: spol, name: sname }
    let u_pl_base =
      when terms.underlying_cip113 is {
        Some(p) -> Some(p.programmable_logic_base)
        None -> None
      }
    let s_pl_base =
      when terms.share_profile is {
        Cip113Programmable { protocol, .. } ->
          Some(protocol.programmable_logic_base)
        _ -> None
      }
    let init_acc =
      BatchAccum {
        idle_delta: 0,
        e_delta: 0,
        fee_total: 0,
        s_out: 0,
        s_in: 0,
        settler_fee_total: 0,
        used_cip113_req_escrow: False,
      }
    let ctx =
      BatchCtx {
        tx,
        vault_id,
        state_cfg_ver: config_version,
        terms,
        request_guard_hash: modules.request_guard,
        claim_hash,
        state_input_ref: redeemer.state_input_ref,
        share_asset,
        u_pl_base,
        s_pl_base,
        tx_lower,
        tx_upper,
        snap_x,
        snap_y,
        effective_exit_bps,
      }
    let (acc, n) =
      process_entries(ctx, req_inputs, redeemer.entries, None, init_outs, 0, init_acc)
    expect
      n >= 1 && n <= terms.max_batch && terms.max_batch <= constants.max_batch_hard_cap
    // Verify mode, pause, and health gates for present request kinds
    // (s_out > 0 iff deposits present; s_in > 0 iff redemptions present)
    let has_deposits = acc.s_out > 0
    if has_deposits {
      expect deposits_allowed_health
      expect auth.has_bit(terms.execution_modes, constants.mode_async_entry)
      expect !auth.has_bit(eff_pause, constants.pause_entry)
    } else {
      Void
    }
    if acc.s_in > 0 {
      expect auth.has_bit(terms.execution_modes, constants.mode_async_exit)
      expect !auth.has_bit(eff_pause, constants.pause_exit)
    } else {
      Void
    }
    // If any CIP-113 companion RequestEscrowDatum was spent, require request_guard.withdraw(SettlementConservation(own_hash))!
    if acc.used_cip113_req_escrow {
      let own_d: Data = own_hash
      expect
        auth.withdraw_zero_redeemer(tx, modules.request_guard) == builtin.constr_data(
          1,
          [own_d],
        )
    } else {
      Void
    }
    // Aggregate accounting, solvency, UQty bounds & max_backing
    expect acc.s_in <= s_0
    let idle_post = idle_assets + acc.idle_delta
    let e_post = e_pre + acc.e_delta
    let delta_s = acc.s_out - acc.s_in
    let s_post = s_0 + delta_s
    expect idle_post >= 0 && math.valid_uqty(idle_post)
    expect e_post > 0 || ( e_post == 0 && s_post == 0 )
    expect !has_deposits || math.valid_uqty(e_post)
    expect math.valid_uqty(s_post)
    expect math.valid_uqty(sequence + 1)
    // max_backing applies ONLY when batch contains deposits (never blocks exit-only batches!)
    let cap_ok =
      if has_deposits {
        when terms.max_backing is {
          None -> True
          Some(cap) -> e_post <= cap
        }
      } else {
        True
      }
    expect cap_ok
    // Unified owed_fees update + full-exit rem reset + re-entry HWM ratchet
    let total_entry_exit_fees = acc.fee_total
    let fees_post =
      when fees_pre is {
        None -> {
          expect total_entry_exit_fees == 0
          None
        }
        Some(fs) -> {
          let owed_next = fs.owed_fees + total_entry_exit_fees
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
    // Share supply delta & zero-net-mint safety (delta_s == 0 -> ZERO mint!)
    expect
      custody.verify_share_mint_delta(
        tx,
        vault_id,
        terms.share_profile,
        delta_s,
      )
    let cip113_issuance_ok =
      if delta_s == 0 {
        True
      } else {
        when terms.share_profile is {
          Cip113Programmable { issuance_logic, .. } ->
            auth.has_withdraw_zero(tx, issuance_logic)
          _ -> True
        }
      }
    expect cip113_issuance_ok
    // Settler reward output (supports Base OR Enterprise address; forbids vault/claim/request_guard stake aliasing!)
    let reward_ok =
      if acc.settler_fee_total > 0 {
        expect Some(rix) = redeemer.settler_reward_output
        let r_out = auth.output_at(tx, rix)
        let stake_ok =
          when r_out.address.stake_credential is {
            None -> True
            Some(Inline(cred)) ->
              cred != Script(vault_id) && cred != Script(claim_hash) && cred != Script(
                modules.request_guard,
              )
            _ -> False
          }
        stake_ok && assets.lovelace_of(r_out.value) >= acc.settler_fee_total
      } else {
        redeemer.settler_reward_output == None
      }
    expect reward_ok
    // Continuing StateDatum, physical custody, Tier-1 receipt conservation, CIP-113 companion custody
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
    let expected_d: Data = wrap_tagged(expected_state, tag_state_datum)
    and {
      state_out.address == state_in.output.address,
      state_out.datum == InlineDatum(expected_d),
      custody.verify_state_physical_custody(
        state_out,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        terms.accounting_profile == DirectCustody,
        idle_post,
        storage_lovelace,
      ),
      custody.receipts_preserved(state_in.output, state_out, terms.underlying),
      custody.verify_cip113_companion_custody(
        tx,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        idle_assets,
        idle_post,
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

fn exact_asset_value(ada: Int, asset: Asset, qty: Int) -> Value {
  when asset is {
    Ada -> assets.from_lovelace(ada + qty)
    NativeAsset { policy, name } ->
      assets.add(assets.from_lovelace(ada), policy, name, qty)
  }
}

fn exact_single_non_ada(val: Value, asset: Asset, qty: Int) -> Bool {
  expect NativeAsset { policy, name } = asset
  assets.without_lovelace(val) == assets.from_asset(policy, name, qty)
}

fn process_entries(
  ctx: BatchCtx,
  req_inputs: List<Input>,
  entries: List<SettleEntry>,
  prev_ref: Option<OutputReference>,
  seen_outs: List<Int>,
  count: Int,
  acc: BatchAccum,
) -> (BatchAccum, Int) {
  let BatchCtx {
    tx,
    vault_id,
    state_cfg_ver,
    terms,
    request_guard_hash,
    claim_hash,
    state_input_ref,
    share_asset,
    u_pl_base,
    s_pl_base,
    tx_lower,
    tx_upper,
    snap_x,
    snap_y,
    effective_exit_bps,
  } = ctx
  when (req_inputs, entries) is {
    ([], []) -> (acc, count)
    ([req_in, ..rest_r], [entry, ..rest_e]) -> {
      expect req_in.output_reference == entry.request_ref
      expect
        when prev_ref is {
          None -> True
          Some(pr) -> auth.out_ref_lt(pr, entry.request_ref)
        }
      expect !list.has(seen_outs, entry.output_index)
      expect entry.remainder_output == None
      expect math.valid_uqty(entry.topup_lovelace)
      // Project outer RequestDatum & RecoveryHeader via unConstrData (avoids decoding unused controller/refund_address!)
      expect InlineDatum(req_raw) = req_in.output.datum
      let Pair(req_tag, req_fields) = builtin.un_constr_data(req_raw)
      expect req_tag == tag_request_datum
      expect [rm_d, rv_d, rec_d, economic_body] = req_fields
      expect builtin.un_b_data(rm_d) == constants.magic
      expect builtin.un_i_data(rv_d) == constants.wire_version
      let Pair(rec_tag, rec_fields) = builtin.un_constr_data(rec_d)
      expect rec_tag == 0
      expect [rvid_d, _rctrl, _rref, rdead_d] = rec_fields
      expect builtin.un_b_data(rvid_d) == vault_id
      let deadline_posix_ms = builtin.un_i_data(rdead_d)
      expect tx_upper <= deadline_posix_ms
      expect deadline_posix_ms <= tx_lower + terms.max_request_ttl_ms
      // Decode RequestBody (strictly Tier-1 full-fill)
      expect RequestBody {
        config_version: body_cfg_ver,
        kind,
        offered,
        minimum_output,
        receiver,
        delivery_mode,
        carry_lovelace,
        settler_fee,
        allow_partial_fill,
        epoch_id,
      }: RequestBody = economic_body
      expect body_cfg_ver == 0 || body_cfg_ver == state_cfg_ver
      expect math.valid_uqty_pos(offered) && math.valid_uqty_pos(minimum_output)
      expect math.valid_uqty(carry_lovelace) && math.valid_uqty(settler_fee)
      expect auth.valid_cvs_address(receiver)
      expect !allow_partial_fill && epoch_id == None
      let magic_d: Data = constants.magic
      let ver_d: Data = constants.wire_version
      // Determine escrowed asset & whether it is CIP-113
      let (escrowed_asset, esc_pl_base_opt) =
        when kind is {
          DepositExactGross -> (terms.underlying, u_pl_base)
          RedeemExactShares -> (share_asset, s_pl_base)
        }
      // Verify exact physical value on RequestDatum (+ paired RequestEscrowDatum if CIP-113)
      let (esc_ada, used_cip113) =
        when esc_pl_base_opt is {
          None -> {
            expect
              req_in.output.value == exact_asset_value(
                carry_lovelace + settler_fee,
                escrowed_asset,
                offered,
              )
            (0, acc.used_cip113_req_escrow)
          }
          Some(pl_base) -> {
            // RequestDatum UTxO holds pure carry_lovelace + settler_fee ADA, zero non-ADA tokens
            expect
              req_in.output.value == assets.from_lovelace(
                carry_lovelace + settler_fee,
              )
            let esc_addr =
              Address {
                payment_credential: Script(pl_base),
                stake_credential: Some(Inline(Script(request_guard_hash))),
              }
            let idx_d: Data = entry.request_ref.output_index
            let exp_esc_datum =
              builtin.constr_data(
                tag_request_escrow_datum,
                [magic_d, ver_d, idx_d, rec_d],
              )
            expect [esc_in] =
              list.filter(
                tx.inputs,
                fn(i) {
                  i.output.address == esc_addr && i.output_reference.transaction_id == entry.request_ref.transaction_id && i.output.datum == InlineDatum(
                    exp_esc_datum,
                  )
                },
              )
            expect exact_single_non_ada(esc_in.output.value, escrowed_asset, offered)
            (assets.lovelace_of(esc_in.output.value), True)
          }
        }
      // Unified carry-ADA pool P_ada
      let p_ada = carry_lovelace + esc_ada + entry.topup_lovelace
      // Single-snapshot pricing & entitlement
      let (ent_asset, ent_qty, ent_pl_base_opt, next_acc) =
        when kind is {
          DepositExactGross -> {
            let f_in = math.fee_total(offered, terms.fees.entry_bps)
            let a_net = offered - f_in
            let s_out = a_net * snap_y / snap_x
            expect a_net > 0 && s_out >= minimum_output
            (
              share_asset,
              s_out,
              s_pl_base,
              BatchAccum {
                idle_delta: acc.idle_delta + offered,
                e_delta: acc.e_delta + a_net,
                fee_total: acc.fee_total + f_in,
                s_out: acc.s_out + s_out,
                s_in: acc.s_in,
                settler_fee_total: acc.settler_fee_total + settler_fee,
                used_cip113_req_escrow: used_cip113,
              },
            )
          }
          RedeemExactShares -> {
            let g_out = offered * snap_x / snap_y
            let f_out = math.fee_total(g_out, effective_exit_bps)
            let a_net = g_out - f_out
            expect g_out > 0 && a_net >= minimum_output
            (
              terms.underlying,
              a_net,
              u_pl_base,
              BatchAccum {
                idle_delta: acc.idle_delta - a_net,
                e_delta: acc.e_delta - g_out,
                fee_total: acc.fee_total + f_out,
                s_out: acc.s_out,
                s_in: acc.s_in + offered,
                settler_fee_total: acc.settler_fee_total + settler_fee,
                used_cip113_req_escrow: used_cip113,
              },
            )
          }
        }
      // Verify CIP-113 recipient address ONCE for both FundedClaim and DirectDelivery!
      expect
        when ent_pl_base_opt is {
          Some(pl_base) -> cip113.valid_plb_address(receiver, pl_base, vault_id)
          None -> True
        }
      // Verify delivery output (FundedClaim vs DirectDelivery, standard vs CIP-113)
      let out = auth.output_at(tx, entry.output_index)
      let req_ref_d: Data = entry.request_ref
      let delivery_ok =
        when delivery_mode is {
          FundedClaim -> {
            expect
              out.address == Address {
                payment_credential: Script(claim_hash),
                stake_credential: None,
              }
            expect out.reference_script == None
            let (carried_ada, val_ok) =
              when ent_pl_base_opt is {
                None -> (p_ada, out.value == exact_asset_value(p_ada, ent_asset, ent_qty))
                Some(pl_base) -> {
                  // Branch B: CIP-113 ClaimDatum (zero non-ADA) + paired ClaimEscrowDatum (Tag 7 / #6.1280)
                  let claim_ada = assets.lovelace_of(out.value)
                  expect assets.without_lovelace(out.value) == assets.zero
                  let esc_addr =
                    Address {
                      payment_credential: Script(pl_base),
                      stake_credential: Some(Inline(Script(claim_hash))),
                    }
                  let out_ix_d: Data = entry.output_index
                  let exp_ed =
                    builtin.constr_data(
                      tag_claim_escrow_datum,
                      [magic_d, ver_d, out_ix_d, req_ref_d],
                    )
                  expect [esc_out] =
                    list.filter(
                      tx.outputs,
                      fn(o) {
                        o.address == esc_addr && o.datum == InlineDatum(exp_ed)
                      },
                    )
                  (
                    claim_ada,
                    and {
                      esc_out.reference_script == None,
                      exact_single_non_ada(esc_out.value, ent_asset, ent_qty),
                      claim_ada + assets.lovelace_of(esc_out.value) == p_ada,
                    },
                  )
                }
              }
            let vid_d: Data = vault_id
            let st_ref_d: Data = state_input_ref
            let ent_asset_d: Data = ent_asset
            let ent_qty_d: Data = ent_qty
            let recv_d: Data = receiver
            let carried_d: Data = carried_ada
            let exp_cd =
              builtin.constr_data(
                tag_claim_datum,
                [
                  magic_d, ver_d, vid_d, req_ref_d, st_ref_d, ent_asset_d,
                  ent_qty_d, recv_d, carried_d,
                ],
              )
            val_ok && out.datum == InlineDatum(exp_cd)
          }
          DirectDelivery -> {
            let val_ok =
              when ent_asset is {
                Ada -> assets.lovelace_of(out.value) >= p_ada + ent_qty
                NativeAsset { policy, name } ->
                  assets.quantity_of(out.value, policy, name) >= ent_qty && assets.lovelace_of(
                    out.value,
                  ) >= p_ada
              }
            out.address == receiver && auth.has_inline_datum_tag(out, req_ref_d) && val_ok
          }
        }
      expect delivery_ok
      process_entries(
        ctx,
        rest_r,
        rest_e,
        Some(entry.request_ref),
        [entry.output_index, ..seen_outs],
        count + 1,
        next_acc,
      )
    }
    _ -> fail @"req_inputs and entries mismatch"
  }
}
