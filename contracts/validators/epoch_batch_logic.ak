/// Global unparameterized Tier-2 Pro-Rata Epoch Batch Draining Module (`CVS-ASYNC §7.3–§7.4`, v3.4).
/// Paired with `epoch_logic` (`modules.batch_logic == Some(own_hash) && modules.epoch_logic != None`):
/// - Executes ONLY while `state.epoch == Some(ep)` with `ep.phase == EpochReady (3)`
/// - Skips Valuation v1, NAV circuit breaker, and management/HWM fee accrual (done once in `LockEpochReady`)
/// - Prices every deposit & redemption at locked `(ep.locked_epoch_x, ep.locked_epoch_y)` (zero inter-batch drift!)
/// - Enforces strict `body.epoch_id == Some(req_ep)` with `req_ep <= ep.epoch_id`
/// - Full-fill deposits (`100%`), pro-rata redemptions via `math.calc_partial_fill` (Sybil-proof floor-down cap)
/// - Continuation remainder `RequestDatum` (`epoch_id = Some(ep.epoch_id + 1)`, complementary slippage split,
///   pro-rata settler fee split, anti-griefing `carry_rem >= floor(carry * rem / offered)`, exact carry-ADA
///   pool conservation `P_ada + carry_rem + V_e_rem == carry + V_e + topup`, CIP-113 `RequestEscrowDatum`)
/// - Updates `settled_deposits += sum(offered_i)`, `settled_redemptions += sum(offered_j)`,
///   `realized_exit_liquidity -= A_net_out`, adds `F_in + F_out` into `owed_fees`,
///   and gates re-entry HWM ratchet on `ep.locked_epoch_y == virtual_shares`!

use aiken/builtin
use aiken/collection/list
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use cvs/auth
use cvs/constants
use cvs/custody
use cvs/epoch_helpers.{
  EpochProjectedConfig, decode_opt_int, find_input_d, project_epoch_config_ref,
  satisfies_allowlisted_settlers_d, valid_cvs_address_d, valid_plb_address_d,
}
use cvs/math
use cvs/types.{
  Ada, Asset, Cip113Programmable, NativeAsset, tag_claim_datum,
  tag_claim_escrow_datum, tag_request_datum, tag_request_escrow_datum,
  tag_state_datum,
}

type EpochBatchCtx {
  EpochBatchCtx {
    tx: Transaction,
    vault_id: PolicyId,
    state_cfg_ver: Int,
    request_guard: ByteArray,
    claim_hash: ByteArray,
    underlying: Asset,
    underlying_d: Data,
    entry_bps: Int,
    max_request_ttl_ms: Int,
    min_partial_remainder: Int,
    state_input_ref_d: Data,
    share_asset: Asset,
    share_asset_d: Data,
    u_pl_base: Option<ByteArray>,
    s_pl_base: Option<ByteArray>,
    tx_lower: Int,
    tx_upper: Int,
    ep_id: Int,
    locked_epoch_x: Int,
    locked_epoch_y: Int,
    fill_numerator: Int,
    fill_denominator: Int,
    effective_exit_bps: Int,
    magic_d: Data,
    ver_d: Data,
  }
}

type EpochBatchAccum {
  EpochBatchAccum {
    idle_delta: Int,
    e_delta: Int,
    fee_total: Int,
    s_out: Int,
    s_in: Int,
    dep_offered: Int,
    red_offered: Int,
    a_net_out: Int,
    settler_fee_total: Int,
    used_cip113_req_escrow: Bool,
  }
}

validator epoch_batch_logic {
  withdraw(redeemer_d: Data, account: Credential, tx: Transaction) {
    expect Script(own_hash) = account
    let Pair(r_tag, r_fields) = builtin.un_constr_data(redeemer_d)
    expect r_tag == 0
    expect [m_d, v_d, vid_d, sref_d, six_d, entries_d, srew_d] = r_fields
    let magic_d: Data = constants.magic
    let ver_d: Data = constants.wire_version
    expect m_d == magic_d && v_d == ver_d
    let vault_id = builtin.un_b_data(vid_d)
    let state_output = builtin.un_i_data(six_d)
    let entries = builtin.un_list_data(entries_d)
    let settler_reward_output = decode_opt_int(srew_d)
    // Load Tier-2 ConfigDatum strictly from reference_inputs
    let EpochProjectedConfig {
      cfg_ver,
      expected_state_addr_d,
      request_guard,
      claim_script_opt,
      underlying,
      underlying_d,
      underlying_cip113,
      share_profile,
      is_direct_custody,
      virtual_shares,
      virtual_assets,
      max_backing,
      fees: fee_sched,
      settlers_d,
      execution_modes,
      max_batch,
      max_request_ttl_ms,
      min_partial_remainder,
      ..
    } = project_epoch_config_ref(tx, vault_id, own_hash, True)
    expect Some(claim_hash) = claim_script_opt
    // Load spent StateDatum via compact unConstrData projection (Role-Before-Datum!)
    let state_in = find_input_d(tx.inputs, sref_d)
    let state_in_addr_d: Data = state_in.output.address
    expect
      state_in_addr_d == expected_state_addr_d && assets.quantity_of(
        state_in.output.value,
        vault_id,
        constants.token_state,
      ) == 1
    expect InlineDatum(st_raw) = state_in.output.datum
    let Pair(st_tag, st_fields) = builtin.un_constr_data(st_raw)
    expect st_tag == tag_state_datum
    expect [
      st_m_d, st_v_d, st_vid_d, st_ver_d, seq_d, idle_d, sup_d, stor_d,
      health_d, pause_d, fees_d, managed_d, ep_opt_d,
    ] = st_fields
    let state_cfg_ver = builtin.un_i_data(st_ver_d)
    let seq_0 = builtin.un_i_data(seq_d)
    let idle_0 = builtin.un_i_data(idle_d)
    let s_0 = builtin.un_i_data(sup_d)
    let storage_lovelace = builtin.un_i_data(stor_d)
    expect
      st_m_d == magic_d && st_v_d == ver_d && st_vid_d == vid_d && state_cfg_ver == cfg_ver && math.valid_uqty(
        seq_0 + 1,
      )
    let Pair(eo_tag, eo_fields) = builtin.un_constr_data(ep_opt_d)
    expect eo_tag == 0
    expect [ep_raw] = eo_fields
    let Pair(ep_tag, ep_fields) = builtin.un_constr_data(ep_raw)
    expect ep_tag == 0
    expect [
      ep_id_d, ep_phase_d, ep_sat_d, ep_sseq_d, ep_rat_d, ep_lx_d, ep_ly_d,
      ep_tsd_d, ep_tsr_d, ep_rel_d, ep_fnum_d, ep_fden_d, ep_sdep_d, ep_sred_d,
    ] = ep_fields
    let ep_id = builtin.un_i_data(ep_id_d)
    let locked_epoch_x = builtin.un_i_data(ep_lx_d)
    let locked_epoch_y = builtin.un_i_data(ep_ly_d)
    let total_sealed_deposits = builtin.un_i_data(ep_tsd_d)
    let total_sealed_redemptions = builtin.un_i_data(ep_tsr_d)
    let realized_exit_liquidity = builtin.un_i_data(ep_rel_d)
    let fill_numerator = builtin.un_i_data(ep_fnum_d)
    let fill_denominator = builtin.un_i_data(ep_fden_d)
    let settled_deposits = builtin.un_i_data(ep_sdep_d)
    let settled_redemptions = builtin.un_i_data(ep_sred_d)
    expect
      ep_phase_d == builtin.constr_data(3, []) && locked_epoch_x >= 1 && locked_epoch_y >= 1 && fill_denominator >= 1
    // Collect ALL request_guard inputs
    let req_inputs =
      list.filter(
        tx.inputs,
        fn(i) {
          i.output.address.payment_credential == Script(request_guard)
        },
      )
    let init_outs =
      when settler_reward_output is {
        Some(rix) -> {
          expect rix != state_output
          [rix, state_output]
        }
        None -> [state_output]
      }
    // Finite validity window (NO management_bps width cap in Ready — accrual skipped!)
    let (tx_lower, tx_upper) = auth.finite_validity_window(tx)
    // AllowlistedSettlers authorization
    expect satisfies_allowlisted_settlers_d(settlers_d, tx)
    // Pause evaluation & mandatory auto-clear directly on raw PlutusData
    let none_d = builtin.constr_data(1, [])
    let (eff_pause, pause_next_d) = eval_pause_d(pause_d, tx_lower, none_d)
    expect !auth.has_bit(eff_pause, constants.pause_async_request)
    // Health gate & effective_exit_bps waiver on Closing(_, False) directly on raw PlutusData
    let Pair(h_tag, h_fields) = builtin.un_constr_data(health_d)
    let (deposits_allowed_health, effective_exit_bps) =
      when h_tag is {
        0 -> {
          expect [] = h_fields
          (True, fee_sched.exit_bps)
        }
        1 -> {
          expect [] = h_fields
          (False, fee_sched.exit_bps)
        }
        3 -> {
          expect [_ca_d, ins_d] = h_fields
          expect !decode_bool_d(ins_d)
          (False, 0)
        }
        _ -> fail @"use admin_logic::InsolventWipeoutRedeem"
      }
    // Project ManagedState (dep_0, liab_0) without decoding full struct (`managed_d` preserved verbatim!)
    let Pair(ms_opt_tag, ms_opt_fields) = builtin.un_constr_data(managed_d)
    let (dep_0, liab_0) =
      if is_direct_custody {
        expect ms_opt_tag == 1 && ms_opt_fields == []
        (0, 0)
      } else {
        expect ms_opt_tag == 0
        expect [ms_d] = ms_opt_fields
        let Pair(ms_tag, ms_fields) = builtin.un_constr_data(ms_d)
        expect ms_tag == 0
        expect [_sn_d, dep_d, liab_d, _an_d, _ad_d, _slots_d] = ms_fields
        (builtin.un_i_data(dep_d), builtin.un_i_data(liab_d))
      }
    // Project FeeState `owed_0` without decoding full struct
    let Pair(f_opt_tag, f_opt_fields) = builtin.un_constr_data(fees_d)
    let owed_0 =
      when f_opt_tag is {
        1 -> {
          expect [] = f_opt_fields
          0
        }
        0 -> {
          expect [fs_d] = f_opt_fields
          let Pair(fs_tag, fs_fields) = builtin.un_constr_data(fs_d)
          expect fs_tag == 0
          expect [owed_d, ..] = fs_fields
          builtin.un_i_data(owed_d)
        }
        _ -> fail
      }
    let e_pre = idle_0 + dep_0 - liab_0 - owed_0
    expect e_pre > 0 || ( e_pre == 0 && s_0 == 0 )
    let (spol, sname) = custody.share_asset_id(vault_id, share_profile)
    let share_asset = NativeAsset { policy: spol, name: sname }
    let share_asset_d =
      builtin.constr_data(1, [builtin.b_data(spol), builtin.b_data(sname)])
    let u_pl_base =
      when underlying_cip113 is {
        Some(p) -> Some(p.programmable_logic_base)
        None -> None
      }
    let s_pl_base =
      when share_profile is {
        Cip113Programmable { protocol, .. } ->
          Some(protocol.programmable_logic_base)
        _ -> None
      }
    let init_acc =
      EpochBatchAccum {
        idle_delta: 0,
        e_delta: 0,
        fee_total: 0,
        s_out: 0,
        s_in: 0,
        dep_offered: 0,
        red_offered: 0,
        a_net_out: 0,
        settler_fee_total: 0,
        used_cip113_req_escrow: False,
      }
    let ctx =
      EpochBatchCtx {
        tx,
        vault_id,
        state_cfg_ver,
        request_guard,
        claim_hash,
        underlying,
        underlying_d,
        entry_bps: fee_sched.entry_bps,
        max_request_ttl_ms,
        min_partial_remainder,
        state_input_ref_d: sref_d,
        share_asset,
        share_asset_d,
        u_pl_base,
        s_pl_base,
        tx_lower,
        tx_upper,
        ep_id,
        locked_epoch_x,
        locked_epoch_y,
        fill_numerator,
        fill_denominator,
        effective_exit_bps,
        magic_d,
        ver_d,
      }
    let (acc, n) =
      process_entries(ctx, req_inputs, entries, None, init_outs, 0, init_acc)
    let EpochBatchAccum {
      idle_delta,
      e_delta,
      fee_total,
      s_out,
      s_in,
      dep_offered,
      red_offered,
      a_net_out,
      settler_fee_total,
      used_cip113_req_escrow,
    } = acc
    expect
      n >= 1 && n <= max_batch && max_batch <= constants.max_batch_hard_cap
    let has_deposits = dep_offered > 0
    if has_deposits {
      expect
        deposits_allowed_health && auth.has_bit(
          execution_modes,
          constants.mode_async_entry,
        ) && !auth.has_bit(eff_pause, constants.pause_entry)
    } else {
      Void
    }
    if red_offered > 0 {
      expect
        auth.has_bit(execution_modes, constants.mode_async_exit) && !auth.has_bit(
          eff_pause,
          constants.pause_exit,
        )
    } else {
      Void
    }
    if used_cip113_req_escrow {
      expect
        auth.withdraw_zero_redeemer(tx, request_guard) == builtin.constr_data(
          1,
          [builtin.b_data(own_hash)],
        )
    } else {
      Void
    }
    // Epoch counter & realized_exit_liquidity bounds (`CVS-ASYNC §7.3 #5`)
    let settled_dep_next = settled_deposits + dep_offered
    let settled_red_next = settled_redemptions + red_offered
    expect
      settled_dep_next <= total_sealed_deposits && settled_red_next <= total_sealed_redemptions && a_net_out <= realized_exit_liquidity
    let exit_liq_next = realized_exit_liquidity - a_net_out
    // Aggregate accounting, solvency, UQty bounds & max_backing
    expect s_in <= s_0
    let idle_post = idle_0 + idle_delta
    let e_post = e_pre + e_delta
    let delta_s = s_out - s_in
    let s_post = s_0 + delta_s
    expect idle_post >= 0 && math.valid_uqty(idle_post)
    expect e_post > 0 || ( e_post == 0 && s_post == 0 )
    expect !has_deposits || math.valid_uqty(e_post)
    expect math.valid_uqty(s_post)
    let cap_ok =
      if has_deposits {
        when max_backing is {
          None -> True
          Some(cap) -> e_post <= cap
        }
      } else {
        True
      }
    expect cap_ok
    // Unified owed_fees update + full-exit rem reset + Tier-2 gated re-entry HWM ratchet!
    let fees_next_d =
      if f_opt_tag == 1 {
        expect fee_total == 0
        none_d
      } else {
        expect [fs_d] = f_opt_fields
        let Pair(_, fs_fields) = builtin.un_constr_data(fs_d)
        expect [_owed_d, rem_d, ts_d, hn_d, hd_d] = fs_fields
        let owed_next = owed_0 + fee_total
        expect math.valid_uqty(owed_next)
        let rem_next_d =
          if s_post == 0 {
            builtin.i_data(0)
          } else {
            rem_d
          }
        let (hn_next_d, hd_next_d) =
          if s_0 == 0 && s_post > 0 && locked_epoch_y == virtual_shares {
            let hn = e_post + virtual_assets
            let hd = s_post + virtual_shares
            if hn * builtin.un_i_data(hd_d) > hd * builtin.un_i_data(hn_d) {
              expect math.valid_uqty(hn) && math.valid_uqty(hd)
              (builtin.i_data(hn), builtin.i_data(hd))
            } else {
              (hn_d, hd_d)
            }
          } else {
            (hn_d, hd_d)
          }
        builtin.constr_data(
          0,
          [
            builtin.constr_data(
              0,
              [
                builtin.i_data(owed_next), rem_next_d, ts_d, hn_next_d,
                hd_next_d,
              ],
            ),
          ],
        )
      }
    // Share supply delta & CIP-113 issuance_logic guard
    expect custody.verify_share_mint_delta(tx, vault_id, share_profile, delta_s)
    expect
      if delta_s == 0 {
        True
      } else {
        when share_profile is {
          Cip113Programmable { issuance_logic, .. } ->
            auth.has_withdraw_zero(tx, issuance_logic)
          _ -> True
        }
      }
    // Settler reward output (Base OR Enterprise, anti-aliasing stake check)
    let reward_ok =
      if settler_fee_total > 0 {
        expect Some(rix) = settler_reward_output
        let r_out = auth.output_at(tx, rix)
        valid_non_aliasing_stake(
          r_out.address,
          vault_id,
          claim_hash,
          request_guard,
        ) && assets.lovelace_of(r_out.value) >= settler_fee_total
      } else {
        settler_reward_output == None
      }
    expect reward_ok
    // Continuing StateDatum (rebuilt directly as Constr 1; `managed_d` & `health_d` preserved verbatim!)
    let next_ep_d =
      builtin.constr_data(
        0,
        [
          ep_id_d,
          ep_phase_d,
          ep_sat_d,
          ep_sseq_d,
          ep_rat_d,
          ep_lx_d,
          ep_ly_d,
          ep_tsd_d,
          ep_tsr_d,
          builtin.i_data(exit_liq_next),
          ep_fnum_d,
          ep_fden_d,
          builtin.i_data(settled_dep_next),
          builtin.i_data(settled_red_next),
        ],
      )
    let expected_st_d =
      builtin.constr_data(
        tag_state_datum,
        [
          st_m_d,
          st_v_d,
          st_vid_d,
          st_ver_d,
          builtin.i_data(seq_0 + 1),
          builtin.i_data(idle_post),
          builtin.i_data(s_post),
          stor_d,
          health_d,
          pause_next_d,
          fees_next_d,
          managed_d,
          builtin.constr_data(0, [next_ep_d]),
        ],
      )
    let state_out = auth.output_at(tx, state_output)
    let state_out_addr_d: Data = state_out.address
    and {
      state_out_addr_d == expected_state_addr_d,
      auth.has_inline_datum_tag(state_out, expected_st_d),
      custody.verify_state_physical_custody(
        state_out,
        vault_id,
        underlying,
        underlying_cip113,
        is_direct_custody,
        idle_post,
        storage_lovelace,
      ),
      custody.receipts_preserved(state_in.output, state_out, underlying),
      custody.verify_cip113_companion_custody(
        tx,
        vault_id,
        underlying,
        underlying_cip113,
        idle_0,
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

fn eval_pause_d(pause_d: Data, tx_lower: Int, none_d: Data) -> (Int, Data) {
  let Pair(tag, fields) = builtin.un_constr_data(pause_d)
  when tag is {
    1 -> {
      expect [] = fields
      (0, none_d)
    }
    0 -> {
      expect [ps_d] = fields
      let Pair(ps_tag, ps_fields) = builtin.un_constr_data(ps_d)
      expect ps_tag == 0
      expect [flags_d, exp_d] = ps_fields
      if tx_lower >= builtin.un_i_data(exp_d) {
        (0, none_d)
      } else {
        (builtin.un_i_data(flags_d), pause_d)
      }
    }
    _ -> fail
  }
}

fn valid_non_aliasing_stake(
  addr: Address,
  vault_id: PolicyId,
  claim_hash: ByteArray,
  req_guard: ByteArray,
) -> Bool {
  when addr.stake_credential is {
    None -> True
    Some(Inline(cred)) ->
      cred != Script(vault_id) && cred != Script(claim_hash) && cred != Script(
        req_guard,
      )
    _ -> False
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

fn find_unique_escrow_out(
  outputs: List<Output>,
  pl_base: ByteArray,
  guard_hash: ByteArray,
  exp_datum: Data,
  asset: Asset,
  qty: Int,
) -> Int {
  let esc_addr =
    Address {
      payment_credential: Script(pl_base),
      stake_credential: Some(Inline(Script(guard_hash))),
    }
  expect [esc_out] =
    list.filter(
      outputs,
      fn(o) { o.address == esc_addr && auth.has_inline_datum_tag(o, exp_datum) },
    )
  expect
    esc_out.reference_script == None && exact_single_non_ada(
      esc_out.value,
      asset,
      qty,
    )
  assets.lovelace_of(esc_out.value)
}

fn decode_bool_d(b_d: Data) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(b_d)
  expect [] = fields
  when tag is {
    0 -> False
    1 -> True
    _ -> fail
  }
}

fn process_entries(
  ctx: EpochBatchCtx,
  req_inputs: List<Input>,
  entries: List<Data>,
  prev_ref: Option<OutputReference>,
  seen_outs: List<Int>,
  count: Int,
  acc: EpochBatchAccum,
) -> (EpochBatchAccum, Int) {
  let EpochBatchCtx {
    tx,
    vault_id,
    state_cfg_ver,
    request_guard,
    claim_hash,
    underlying,
    underlying_d,
    entry_bps,
    max_request_ttl_ms,
    min_partial_remainder,
    state_input_ref_d,
    share_asset,
    share_asset_d,
    u_pl_base,
    s_pl_base,
    tx_lower,
    tx_upper,
    ep_id,
    locked_epoch_x,
    locked_epoch_y,
    fill_numerator,
    fill_denominator,
    effective_exit_bps,
    magic_d,
    ver_d,
  } = ctx
  when req_inputs is {
    [] -> {
      expect [] = entries
      (acc, count)
    }
    [req_in, ..rest_r] -> {
      let EpochBatchAccum {
        idle_delta: acc_idle,
        e_delta: acc_e,
        fee_total: acc_fee,
        s_out: acc_s_out,
        s_in: acc_s_in,
        dep_offered: acc_dep_off,
        red_offered: acc_red_off,
        a_net_out: acc_a_net_out,
        settler_fee_total: acc_sfee,
        used_cip113_req_escrow: acc_cip113,
      } = acc
      expect [ent_d, ..rest_e] = entries
      let Pair(ent_tag, ent_fields) = builtin.un_constr_data(ent_d)
      expect ent_tag == 0
      expect [req_ref_d, out_ix_d, rem_opt_d, topup_d] = ent_fields
      let in_ref_d: Data = req_in.output_reference
      expect in_ref_d == req_ref_d
      expect
        when prev_ref is {
          None -> True
          Some(pr) -> auth.out_ref_lt(pr, req_in.output_reference)
        }
      let out_ix = builtin.un_i_data(out_ix_d)
      let rem_opt = decode_opt_int(rem_opt_d)
      let topup = builtin.un_i_data(topup_d)
      expect !list.has(seen_outs, out_ix) && math.valid_uqty(topup)
      // Project outer RequestDatum & RecoveryHeader
      expect InlineDatum(req_raw) = req_in.output.datum
      let Pair(req_tag, req_fields) = builtin.un_constr_data(req_raw)
      expect req_tag == tag_request_datum
      expect [rm_d, rv_d, rec_d, body_d] = req_fields
      expect rm_d == magic_d && rv_d == ver_d
      let Pair(rec_tag, rec_fields) = builtin.un_constr_data(rec_d)
      expect rec_tag == 0
      expect [rvid_d, _rctrl, _rref, rdead_d] = rec_fields
      expect builtin.un_b_data(rvid_d) == vault_id
      let deadline = builtin.un_i_data(rdead_d)
      expect tx_upper <= deadline && deadline <= tx_lower + max_request_ttl_ms
      // Project RequestBody via unConstrData
      let Pair(b_tag, b_fields) = builtin.un_constr_data(body_d)
      expect b_tag == 0
      expect [
        b_ver_d, kind_d, off_d, min_d, recv_d, dmode_d, carry_d, sfee_d, apf_d,
        ep_id_d,
      ] = b_fields
      let b_ver = builtin.un_i_data(b_ver_d)
      let offered = builtin.un_i_data(off_d)
      let min_out = builtin.un_i_data(min_d)
      let carry = builtin.un_i_data(carry_d)
      let sfee = builtin.un_i_data(sfee_d)
      let allow_pf = decode_bool_d(apf_d)
      expect b_ver == 0 || b_ver == state_cfg_ver
      expect
        math.valid_uqty_pos(offered) && math.valid_uqty_pos(min_out) && math.valid_uqty(
          carry,
        ) && math.valid_uqty(sfee)
      expect valid_cvs_address_d(recv_d)
      // Tier-2 mandatory epoch_id == Some(req_ep) with req_ep <= ep_id
      expect Some(req_ep) = decode_opt_int(ep_id_d)
      expect req_ep >= 0 && req_ep <= ep_id
      let Pair(kind_tag, kind_fields) = builtin.un_constr_data(kind_d)
      expect [] = kind_fields
      let Pair(dmode_tag, dmode_fields) = builtin.un_constr_data(dmode_d)
      expect [] = dmode_fields
      // Escrowed asset & CIP-113 companion RequestEscrowDatum verification
      let (escrowed_asset, esc_pl_base_opt) =
        if kind_tag == 0 {
          (underlying, u_pl_base)
        } else {
          expect kind_tag == 1
          (share_asset, s_pl_base)
        }
      let (esc_ada, used_cip113) =
        when esc_pl_base_opt is {
          None -> {
            expect
              req_in.output.value == exact_asset_value(
                carry + sfee,
                escrowed_asset,
                offered,
              )
            (0, acc_cip113)
          }
          Some(pl_base) -> {
            expect req_in.output.value == assets.from_lovelace(carry + sfee)
            let esc_addr =
              Address {
                payment_credential: Script(pl_base),
                stake_credential: Some(Inline(Script(request_guard))),
              }
            let exp_esc_datum =
              builtin.constr_data(
                tag_request_escrow_datum,
                [
                  magic_d,
                  ver_d,
                  builtin.i_data(req_in.output_reference.output_index),
                  rec_d,
                ],
              )
            expect [esc_in] =
              list.filter(
                tx.inputs,
                fn(i) {
                  i.output.address == esc_addr && i.output_reference.transaction_id == req_in.output_reference.transaction_id && auth.has_inline_datum_tag(
                    i.output,
                    exp_esc_datum,
                  )
                },
              )
            expect
              exact_single_non_ada(esc_in.output.value, escrowed_asset, offered)
            (assets.lovelace_of(esc_in.output.value), True)
          }
        }
      // Price against locked (locked_epoch_x, locked_epoch_y) & validate optional remainder
      let (ent_asset, ent_asset_d, ent_qty, ent_pl_base_opt, p_ada, seen_next, next_acc) =
        if kind_tag == 0 {
          expect rem_opt == None
          let f_in = math.fee_total(offered, entry_bps)
          let a_net = offered - f_in
          let s_out = a_net * locked_epoch_y / locked_epoch_x
          expect a_net > 0 && s_out >= min_out
          (
            share_asset,
            share_asset_d,
            s_out,
            s_pl_base,
            carry + esc_ada + topup,
            [out_ix, ..seen_outs],
            EpochBatchAccum {
              idle_delta: acc_idle + offered,
              e_delta: acc_e + a_net,
              fee_total: acc_fee + f_in,
              s_out: acc_s_out + s_out,
              s_in: acc_s_in,
              dep_offered: acc_dep_off + offered,
              red_offered: acc_red_off,
              a_net_out: acc_a_net_out,
              settler_fee_total: acc_sfee + sfee,
              used_cip113_req_escrow: used_cip113,
            },
          )
        } else {
          let (filled, rem) =
            math.calc_partial_fill(
              offered,
              fill_numerator,
              fill_denominator,
              min_partial_remainder,
              allow_pf,
            )
          expect filled >= 1
          let g_out = filled * locked_epoch_x / locked_epoch_y
          let f_out = math.fee_total(g_out, effective_exit_bps)
          let a_net = g_out - f_out
          expect g_out > 0
          let (p_ada_r, sfee_earned, seen_r) =
            if rem == 0 {
              expect rem_opt == None && a_net >= min_out
              (carry + esc_ada + topup, sfee, [out_ix, ..seen_outs])
            } else {
              expect allow_pf
              expect Some(rem_ix) = rem_opt
              expect rem_ix != out_ix && !list.has(seen_outs, rem_ix)
              let min_out_req = math.ceil_div(min_out * filled, offered)
              expect a_net >= min_out_req && min_out_req >= 1
              let raw_min_rem = min_out * rem / offered
              let min_out_rem =
                if raw_min_rem < 1 {
                  1
                } else {
                  raw_min_rem
                }
              let sfee_rem = sfee * rem / offered
              let rem_out = auth.output_at(tx, rem_ix)
              expect
                rem_out.address.payment_credential == Script(request_guard) && rem_out.reference_script == None && valid_non_aliasing_stake(
                  rem_out.address,
                  vault_id,
                  claim_hash,
                  request_guard,
                )
              expect InlineDatum(rem_raw) = rem_out.datum
              let Pair(rem_tag, rem_fields) = builtin.un_constr_data(rem_raw)
              expect rem_tag == tag_request_datum
              expect [rm2_d, rv2_d, rec2_d, rem_body_d] = rem_fields
              expect rm2_d == magic_d && rv2_d == ver_d && rec2_d == rec_d
              let Pair(rb_tag, rb_fields) = builtin.un_constr_data(rem_body_d)
              expect rb_tag == 0
              expect [_, _, _, _, _, _, carry_rem_d, _, _, _] = rb_fields
              let carry_rem = builtin.un_i_data(carry_rem_d)
              expect
                math.valid_uqty(carry_rem) && carry_rem >= carry * rem / offered
              expect math.valid_uqty(ep_id + 1)
              let exp_rem_body =
                builtin.constr_data(
                  0,
                  [
                    b_ver_d,
                    kind_d,
                    builtin.i_data(rem),
                    builtin.i_data(min_out_rem),
                    recv_d,
                    dmode_d,
                    carry_rem_d,
                    builtin.i_data(sfee_rem),
                    builtin.constr_data(1, []),
                    builtin.constr_data(0, [builtin.i_data(ep_id + 1)]),
                  ],
                )
              expect rem_body_d == exp_rem_body
              let v_e_rem =
                when s_pl_base is {
                  None -> {
                    expect
                      rem_out.value == exact_asset_value(
                        carry_rem + sfee_rem,
                        share_asset,
                        rem,
                      )
                    0
                  }
                  Some(pl_base) -> {
                    expect
                      rem_out.value == assets.from_lovelace(
                        carry_rem + sfee_rem,
                      )
                    find_unique_escrow_out(
                      tx.outputs,
                      pl_base,
                      request_guard,
                      builtin.constr_data(
                        tag_request_escrow_datum,
                        [magic_d, ver_d, builtin.i_data(rem_ix), rec_d],
                      ),
                      share_asset,
                      rem,
                    )
                  }
                }
              let p_ada_split = carry + esc_ada + topup - carry_rem - v_e_rem
              expect p_ada_split >= 0
              (p_ada_split, sfee - sfee_rem, [rem_ix, out_ix, ..seen_outs])
            }
          (
            underlying,
            underlying_d,
            a_net,
            u_pl_base,
            p_ada_r,
            seen_r,
            EpochBatchAccum {
              idle_delta: acc_idle - a_net,
              e_delta: acc_e - g_out,
              fee_total: acc_fee + f_out,
              s_out: acc_s_out,
              s_in: acc_s_in + filled,
              dep_offered: acc_dep_off,
              red_offered: acc_red_off + offered,
              a_net_out: acc_a_net_out + a_net,
              settler_fee_total: acc_sfee + sfee_earned,
              used_cip113_req_escrow: used_cip113,
            },
          )
        }
      // Verify CIP-113 recipient address ONCE for both FundedClaim & DirectDelivery
      expect
        when ent_pl_base_opt is {
          Some(pl_base) -> valid_plb_address_d(recv_d, pl_base, vault_id)
          None -> True
        }
      // Verify delivery output (FundedClaim vs DirectDelivery, standard vs CIP-113)
      let out = auth.output_at(tx, out_ix)
      let delivery_ok =
        if dmode_tag == 0 {
          expect
            out.address == Address {
              payment_credential: Script(claim_hash),
              stake_credential: None,
            } && out.reference_script == None
          let (carried_ada, val_ok) =
            when ent_pl_base_opt is {
              None ->
                (p_ada, out.value == exact_asset_value(p_ada, ent_asset, ent_qty))
              Some(pl_base) -> {
                let claim_ada = assets.lovelace_of(out.value)
                expect assets.without_lovelace(out.value) == assets.zero
                let esc_ada_out =
                  find_unique_escrow_out(
                    tx.outputs,
                    pl_base,
                    claim_hash,
                    builtin.constr_data(
                      tag_claim_escrow_datum,
                      [magic_d, ver_d, out_ix_d, req_ref_d],
                    ),
                    ent_asset,
                    ent_qty,
                  )
                (claim_ada, claim_ada + esc_ada_out == p_ada)
              }
            }
          let exp_cd =
            builtin.constr_data(
              tag_claim_datum,
              [
                magic_d,
                ver_d,
                builtin.b_data(vault_id),
                req_ref_d,
                state_input_ref_d,
                ent_asset_d,
                builtin.i_data(ent_qty),
                recv_d,
                builtin.i_data(carried_ada),
              ],
            )
          val_ok && auth.has_inline_datum_tag(out, exp_cd)
        } else {
          expect dmode_tag == 1
          let out_addr_d: Data = out.address
          let val_ok =
            when ent_asset is {
              Ada -> assets.lovelace_of(out.value) >= p_ada + ent_qty
              NativeAsset { policy, name } ->
                assets.quantity_of(out.value, policy, name) >= ent_qty && assets.lovelace_of(
                  out.value,
                ) >= p_ada
            }
          out_addr_d == recv_d && auth.has_inline_datum_tag(out, req_ref_d) && val_ok
        }
      expect delivery_ok
      process_entries(
        ctx,
        rest_r,
        rest_e,
        Some(req_in.output_reference),
        seen_next,
        count + 1,
        next_acc,
      )
    }
  }
}
