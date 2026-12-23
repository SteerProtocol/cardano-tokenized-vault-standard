/// Compact `unConstrData` projections, role/settler auth, `EpochState` codecs,
/// Valuation v1 (Mode 1 & Mode 3 ONLY), and hardened 4-condition full-drain validation
/// shared by `epoch_logic` and `epoch_batch_logic` (`CVS-ASYNC §7`, v3.4).

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Input, Transaction}
use cvs/auth
use cvs/constants
use cvs/math
use cvs/types.{
  Ada, Asset, Cip113Programmable, Cip113ProtocolRef, Cip68Default, FeeSchedule,
  NativeAsset, ShareTokenProfile,
}

pub type EpochProjectedConfig {
  EpochProjectedConfig {
    cfg_ver: Int,
    expected_state_addr_d: Data,
    request_guard: ByteArray,
    claim_script_opt: Option<ByteArray>,
    underlying: Asset,
    underlying_d: Data,
    underlying_cip113: Option<Cip113ProtocolRef>,
    share_profile: ShareTokenProfile,
    is_direct_custody: Bool,
    valuation_validator: ByteArray,
    max_valuation_age_ms: Int,
    max_nav_deviation_bps: Int,
    virtual_shares: Int,
    virtual_assets: Int,
    max_backing: Option<Int>,
    fees: FeeSchedule,
    settlers_d: Data,
    execution_modes: Int,
    max_batch: Int,
    max_request_ttl_ms: Int,
    max_tx_validity_ms: Int,
    epoch_drain_timeout_ms: Int,
    min_partial_remainder: Int,
    admin_d: Data,
    manager_d: Data,
  }
}

pub type EpochInfo {
  EpochInfo {
    epoch_id: Int,
    phase: Int,
    sealed_at: Option<Int>,
    sealed_sequence: Option<Int>,
    ready_at: Option<Int>,
    locked_epoch_x: Int,
    locked_epoch_y: Int,
    total_sealed_deposits: Int,
    total_sealed_redemptions: Int,
    realized_exit_liquidity: Int,
    fill_numerator: Int,
    fill_denominator: Int,
    settled_deposits: Int,
    settled_redemptions: Int,
  }
}

fn project_cip113(proto_d: Data) -> Cip113ProtocolRef {
  let Pair(p_tag, p_fields) = builtin.un_constr_data(proto_d)
  expect p_tag == 0
  expect [plb_d, ..] = p_fields
  Cip113ProtocolRef {
    programmable_logic_base: builtin.un_b_data(plb_d),
    programmable_logic_global: #"",
    protocol_params_policy: #"",
    registry_policy: #"",
  }
}

pub fn decode_opt_int(opt_d: Data) -> Option<Int> {
  let Pair(tag, fields) = builtin.un_constr_data(opt_d)
  when tag is {
    0 -> {
      expect [x_d] = fields
      Some(builtin.un_i_data(x_d))
    }
    1 -> {
      expect [] = fields
      None
    }
    _ -> fail
  }
}

fn decode_opt_bytes(opt_d: Data) -> Option<ByteArray> {
  let Pair(tag, fields) = builtin.un_constr_data(opt_d)
  when tag is {
    0 -> {
      expect [x_d] = fields
      Some(builtin.un_b_data(x_d))
    }
    1 -> {
      expect [] = fields
      None
    }
    _ -> fail
  }
}

pub fn encode_opt_int(opt: Option<Int>) -> Data {
  when opt is {
    Some(x) -> builtin.constr_data(0, [builtin.i_data(x)])
    None -> builtin.constr_data(1, [])
  }
}

pub fn has_opt_d(opt_d: Data) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(opt_d)
  when tag is {
    0 -> {
      expect [_] = fields
      True
    }
    1 -> {
      expect [] = fields
      False
    }
    _ -> fail
  }
}

/// Compact `unConstrData` `ConfigDatum` projection strictly from `tx.reference_inputs`
/// (enforces Conway PV10 mutual exclusion, `config_guard` binding, Tier-2 module binding,
/// `AllowlistedSettlers`, and `0 < epoch_drain_timeout_ms <= max_request_ttl_ms`).
pub fn project_epoch_config_ref(
  tx: Transaction,
  vault_id: PolicyId,
  own_hash: ByteArray,
  is_batch_mode: Bool,
) -> EpochProjectedConfig {
  let has_cfg =
    fn(i: Input) {
      assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
    }
  expect !list.any(tx.inputs, has_cfg)
  expect [cfg_in] = list.filter(tx.reference_inputs, has_cfg)
  expect InlineDatum(cfg_raw) = cfg_in.output.datum
  let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
  expect cfg_tag == 0
  expect [m_d, v_d, vid_d, _fp, _seed, ver_d, terms_d, mods_d, gov_d, ..] =
    cfg_fields
  expect
    builtin.un_b_data(m_d) == constants.magic && builtin.un_i_data(v_d) == constants.wire_version && builtin.un_b_data(
      vid_d,
    ) == vault_id
  let Pair(mod_tag, mod_fields) = builtin.un_constr_data(mods_d)
  expect mod_tag == 0
  expect [sg_d, rg_d, cs_d, cg_d, _mg, _ll, _al, _sl, bl_d, _ml, el_d] =
    mod_fields
  expect
    cfg_in.output.address.payment_credential == Script(builtin.un_b_data(cg_d))
  let own_some_d = builtin.constr_data(0, [builtin.b_data(own_hash)])
  if is_batch_mode {
    expect bl_d == own_some_d && has_opt_d(el_d)
  } else {
    expect el_d == own_some_d
  }
  let Pair(gov_tag, gov_fields) = builtin.un_constr_data(gov_d)
  expect gov_tag == 0
  expect [admin_d, _pa, manager_d, ..] = gov_fields
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [
    _nd, und_d, uc113_d, sp_d, ap_d, stake_d, vs_d, va_d, max_b_d, fees_d,
    settlers_d, modes_d, max_batch_d, max_req_ttl_d, max_tx_d, drain_to_d,
    min_rem_d, ..
  ] = t_fields
  // Tier-2 invariants: AllowlistedSettlers (Tag 1) + 0 < epoch_drain_timeout_ms <= max_request_ttl_ms
  let Pair(set_tag, _set_fields) = builtin.un_constr_data(settlers_d)
  expect set_tag == 1
  let max_request_ttl_ms = builtin.un_i_data(max_req_ttl_d)
  let epoch_drain_timeout_ms = builtin.un_i_data(drain_to_d)
  expect
    epoch_drain_timeout_ms > 0 && epoch_drain_timeout_ms <= max_request_ttl_ms
  let Pair(u_tag, u_fields) = builtin.un_constr_data(und_d)
  let underlying =
    when u_tag is {
      0 -> {
        expect [] = u_fields
        Ada
      }
      1 -> {
        expect [pol_d, name_d] = u_fields
        NativeAsset {
          policy: builtin.un_b_data(pol_d),
          name: builtin.un_b_data(name_d),
        }
      }
      _ -> fail
    }
  let Pair(uc_tag, uc_fields) = builtin.un_constr_data(uc113_d)
  let underlying_cip113 =
    when uc_tag is {
      0 -> {
        expect [proto_d] = uc_fields
        Some(project_cip113(proto_d))
      }
      1 -> {
        expect [] = uc_fields
        None
      }
      _ -> fail
    }
  let Pair(sp_tag, sp_fields) = builtin.un_constr_data(sp_d)
  let share_profile =
    when sp_tag is {
      0 -> {
        expect [lbl_d] = sp_fields
        Cip68Default { label: builtin.un_b_data(lbl_d) }
      }
      1 -> {
        expect [lbl_d, spol_d, proto_d, il_d, ..] = sp_fields
        Cip113Programmable {
          label: builtin.un_b_data(lbl_d),
          share_policy: builtin.un_b_data(spol_d),
          protocol: project_cip113(proto_d),
          issuance_logic: builtin.un_b_data(il_d),
          transfer_validator: #"",
          third_party_validator: None,
        }
      }
      _ -> fail
    }
  let Pair(ap_tag, ap_fields) = builtin.un_constr_data(ap_d)
  let (is_direct_custody, valuation_validator, max_valuation_age_ms, max_nav_deviation_bps) =
    when ap_tag is {
      0 -> {
        expect [] = ap_fields
        (True, #"", 0, 0)
      }
      1 -> {
        expect [vv_d, max_age_d, max_dev_d, _adapters_d] = ap_fields
        (
          False,
          builtin.un_b_data(vv_d),
          builtin.un_i_data(max_age_d),
          builtin.un_i_data(max_dev_d),
        )
      }
      _ -> fail
    }
  let Pair(fs_tag, fs_fields) = builtin.un_constr_data(fees_d)
  expect fs_tag == 0
  expect [en_d, ex_d, mg_d, pf_d, _fr_d] = fs_fields
  EpochProjectedConfig {
    cfg_ver: builtin.un_i_data(ver_d),
    expected_state_addr_d: builtin.constr_data(
      0,
      [builtin.constr_data(1, [sg_d]), stake_d],
    ),
    request_guard: builtin.un_b_data(rg_d),
    claim_script_opt: decode_opt_bytes(cs_d),
    underlying,
    underlying_d: und_d,
    underlying_cip113,
    share_profile,
    is_direct_custody,
    valuation_validator,
    max_valuation_age_ms,
    max_nav_deviation_bps,
    virtual_shares: builtin.un_i_data(vs_d),
    virtual_assets: builtin.un_i_data(va_d),
    max_backing: decode_opt_int(max_b_d),
    fees: FeeSchedule {
      entry_bps: builtin.un_i_data(en_d),
      exit_bps: builtin.un_i_data(ex_d),
      management_bps: builtin.un_i_data(mg_d),
      performance_bps: builtin.un_i_data(pf_d),
      fee_recipient: cfg_in.output.address,
    },
    settlers_d,
    execution_modes: builtin.un_i_data(modes_d),
    max_batch: builtin.un_i_data(max_batch_d),
    max_request_ttl_ms,
    max_tx_validity_ms: builtin.un_i_data(max_tx_d),
    epoch_drain_timeout_ms,
    min_partial_remainder: builtin.un_i_data(min_rem_d),
    admin_d,
    manager_d,
  }
}

/// Find input matching raw PlutusData `OutputReference` (zero `OutputReference` decoder!).
pub fn find_input_d(inputs: List<Input>, ref_d: Data) -> Input {
  expect Some(inp) =
    list.find(
      inputs,
      fn(i) {
        let r_d: Data = i.output_reference
        r_d == ref_d
      },
    )
  inp
}

pub fn satisfies_role_d(r_d: Data, tx: Transaction) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(r_d)
  when tag is {
    0 -> {
      expect [vkh_d] = fields
      list.has(tx.extra_signatories, builtin.un_b_data(vkh_d))
    }
    1 -> {
      expect [sh_d] = fields
      pairs.has_key(tx.withdrawals, Script(builtin.un_b_data(sh_d)))
    }
    2 -> {
      expect [pol_d, name_d] = fields
      let pol = builtin.un_b_data(pol_d)
      let name = builtin.un_b_data(name_d)
      list.any(
        tx.inputs,
        fn(inp) { assets.quantity_of(inp.output.value, pol, name) >= 1 },
      )
    }
    _ -> fail
  }
}

pub fn satisfies_opt_role_d(role_opt_d: Data, tx: Transaction) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(role_opt_d)
  when tag is {
    0 -> {
      expect [r_d] = fields
      satisfies_role_d(r_d, tx)
    }
    1 -> {
      expect [] = fields
      False
    }
    _ -> fail
  }
}

/// Evaluate Tier-2 `AllowlistedSettlers` (Tag 1) directly from raw PlutusData.
pub fn satisfies_allowlisted_settlers_d(
  settlers_d: Data,
  tx: Transaction,
) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(settlers_d)
  expect tag == 1
  expect [allowed_d] = fields
  list.any(
    builtin.un_list_data(allowed_d),
    fn(r_d) { satisfies_role_d(r_d, tx) },
  )
}

/// Normative `SealEpoch` / `LockEpochReady` operator auth (`CVS-ASYNC §7.2`):
/// `governance.manager` when configured (mandatory for ManagedVault),
/// or `governance.admin` / `terms.settlers` when `manager == None`.
pub fn satisfies_epoch_operator(
  manager_d: Data,
  admin_d: Data,
  settlers_d: Data,
  tx: Transaction,
) -> Bool {
  if has_opt_d(manager_d) {
    satisfies_opt_role_d(manager_d, tx)
  } else {
    satisfies_opt_role_d(admin_d, tx) || satisfies_allowlisted_settlers_d(
      settlers_d,
      tx,
    )
  }
}

/// Decode 14-field `EpochState` via compact `unConstrData` (zero generated struct decoder!).
pub fn decode_epoch_state(ep_raw: Data) -> EpochInfo {
  let Pair(ep_tag, fields) = builtin.un_constr_data(ep_raw)
  expect ep_tag == 0
  expect [
    ep_id_d, phase_d, sealed_at_d, sealed_seq_d, ready_at_d, lx_d, ly_d,
    tsd_d, tsr_d, rel_d, fnum_d, fden_d, sdep_d, sred_d,
  ] = fields
  let Pair(phase_tag, phase_fields) = builtin.un_constr_data(phase_d)
  expect [] = phase_fields
  expect phase_tag >= 0 && phase_tag <= 3
  EpochInfo {
    epoch_id: builtin.un_i_data(ep_id_d),
    phase: phase_tag,
    sealed_at: decode_opt_int(sealed_at_d),
    sealed_sequence: decode_opt_int(sealed_seq_d),
    ready_at: decode_opt_int(ready_at_d),
    locked_epoch_x: builtin.un_i_data(lx_d),
    locked_epoch_y: builtin.un_i_data(ly_d),
    total_sealed_deposits: builtin.un_i_data(tsd_d),
    total_sealed_redemptions: builtin.un_i_data(tsr_d),
    realized_exit_liquidity: builtin.un_i_data(rel_d),
    fill_numerator: builtin.un_i_data(fnum_d),
    fill_denominator: builtin.un_i_data(fden_d),
    settled_deposits: builtin.un_i_data(sdep_d),
    settled_redemptions: builtin.un_i_data(sred_d),
  }
}

/// Encode `EpochInfo` back to bit-for-bit canonical `EpochState` PlutusData.
pub fn encode_epoch_state(ep: EpochInfo) -> Data {
  builtin.constr_data(
    0,
    [
      builtin.i_data(ep.epoch_id),
      builtin.constr_data(ep.phase, []),
      encode_opt_int(ep.sealed_at),
      encode_opt_int(ep.sealed_sequence),
      encode_opt_int(ep.ready_at),
      builtin.i_data(ep.locked_epoch_x),
      builtin.i_data(ep.locked_epoch_y),
      builtin.i_data(ep.total_sealed_deposits),
      builtin.i_data(ep.total_sealed_redemptions),
      builtin.i_data(ep.realized_exit_liquidity),
      builtin.i_data(ep.fill_numerator),
      builtin.i_data(ep.fill_denominator),
      builtin.i_data(ep.settled_deposits),
      builtin.i_data(ep.settled_redemptions),
    ],
  )
}

/// Canonical reset `EpochOpen` state after `CompleteEpoch` or `AbortEpoch` (`epoch_id + 1`).
pub fn reset_epoch_state(next_epoch_id: Int) -> Data {
  expect math.valid_uqty(next_epoch_id)
  let zero_d = builtin.i_data(0)
  let none_d = builtin.constr_data(1, [])
  builtin.constr_data(
    0,
    [
      builtin.i_data(next_epoch_id),
      builtin.constr_data(0, []),
      none_d,
      none_d,
      none_d,
      zero_d,
      zero_d,
      zero_d,
      zero_d,
      zero_d,
      zero_d,
      builtin.i_data(1),
      zero_d,
      zero_d,
    ],
  )
}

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

/// Resolve and validate a Valuation v1 `PortfolioNAV` claim strictly for `LockEpochReady` (`CVS-ASYNC §7.2`).
/// Accepts ONLY Mode 1 (`OnChainSnapshot(state_input_ref)`) OR Mode 3 (`EpochAttested(ep_id, sealed_seq, strategy_nonce)`).
/// Explicitly REJECTS Mode 2 (`StrategyNonceExternal`)!
/// Returns `(e_0, dep_next, liab_next)`.
pub fn resolve_epoch_portfolio_nav(
  tx: Transaction,
  vault_id: PolicyId,
  state_ref_d: Data,
  und_d: Data,
  valuation_validator: ByteArray,
  max_valuation_age_ms: Int,
  idle_assets: Int,
  strategy_nonce: Int,
  ep_id: Int,
  sealed_seq_opt: Option<Int>,
  tx_lower: Int,
  tx_upper: Int,
) -> (Int, Int, Int) {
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
  let Pair(basis_tag, basis_fields) = builtin.un_constr_data(basis_d)
  let (e_0, dep_next) =
    when basis_tag is {
      // Mode 1: OnChainSnapshot(state_input_ref) — allowed even when position_slots != []!
      0 -> {
        expect [sr_d] = basis_fields
        expect sr_d == state_ref_d
        (net_equity, gross_assets - idle_assets)
      }
      // Mode 3: EpochAttested(ep_id, sealed_seq, strategy_nonce)
      2 -> {
        expect [c_ep_id_d, c_sseq_d, c_sn_d] = basis_fields
        expect Some(sealed_seq) = sealed_seq_opt
        expect
          builtin.un_i_data(c_ep_id_d) == ep_id && builtin.un_i_data(c_sseq_d) == sealed_seq && builtin.un_i_data(
            c_sn_d,
          ) == strategy_nonce
        (idle_assets + net_equity, gross_assets)
      }
      // Mode 2 (StrategyNonceExternal) and any unknown tag are strictly rejected!
      _ -> fail
    }
  expect math.valid_sqty(dep_next)
  (e_0, dep_next, total_liabilities)
}

/// Hardened `LockEpochReady` ratio, physical liquidity, fee-encumbrance solvency,
/// 4-condition exact full-drain, gross equity cap, and pro-rata net payout solvency
/// floor validation (`CVS-ASYNC §7.2 #3`).
pub fn valid_lock_exit_liquidity(
  exit_liquidity: Int,
  idle_assets: Int,
  owed_fees_post: Int,
  e_pre: Int,
  s_0: Int,
  total_sealed_redemptions: Int,
  fill_num: Int,
  fill_den: Int,
  effective_exit_bps: Int,
  x_lock: Int,
  y_lock: Int,
) -> Bool {
  expect math.valid_uqty(exit_liquidity) && math.valid_uqty_pos(fill_den)
  if total_sealed_redemptions == 0 {
    exit_liquidity == 0 && fill_num == 1 && fill_den == 1
  } else {
    let full_drain_ok =
      and {
        total_sealed_redemptions == s_0,
        fill_num == fill_den,
        effective_exit_bps == 0,
        ( s_0 - 1 ) * x_lock / y_lock < e_pre,
      }
    let s_fill_max = total_sealed_redemptions * fill_num / fill_den
    let g = s_fill_max * x_lock / y_lock
    let net_floor = g - math.fee_total(g, effective_exit_bps)
    and {
      total_sealed_redemptions <= s_0,
      fill_num >= 1 && fill_num <= fill_den,
      s_fill_max >= 1,
      owed_fees_post + exit_liquidity <= idle_assets,
      owed_fees_post + g <= idle_assets,
      exit_liquidity <= e_pre,
      exit_liquidity < e_pre || full_drain_ok,
      g < e_pre || ( g == e_pre && full_drain_ok ),
      net_floor <= exit_liquidity,
    }
  }
}

/// Verify `X_lock <= U && Y_lock <= U` (`1 <= X_lock <= U && 1 <= Y_lock <= U`).
pub fn valid_lock_pair(x_lock: Int, y_lock: Int) -> Bool {
  math.valid_uqty_pos(x_lock) && math.valid_uqty_pos(y_lock)
}

/// Check raw PlutusData `Credential` (`VerificationKey(hash28)` or `Script(hash28)`).
pub fn valid_cred_d(d: Data) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(d)
  if tag == 0 || tag == 1 {
    when fields is {
      [h_d] -> auth.valid_hash28(builtin.un_b_data(h_d))
      _ -> False
    }
  } else {
    False
  }
}

/// Check `valid_cvs_address` directly on raw PlutusData `Address` (no `Address` decoder!).
pub fn valid_cvs_address_d(addr_d: Data) -> Bool {
  let Pair(a_tag, a_fields) = builtin.un_constr_data(addr_d)
  expect a_tag == 0
  expect [pay_d, stake_d] = a_fields
  if valid_cred_d(pay_d) {
    let Pair(s_tag, s_fields) = builtin.un_constr_data(stake_d)
    when s_tag is {
      1 -> {
        expect [] = s_fields
        True
      }
      0 -> {
        expect [sc_d] = s_fields
        let Pair(sc_tag, sc_fields) = builtin.un_constr_data(sc_d)
        when sc_tag is {
          0 -> {
            expect [stake_cred_d] = sc_fields
            valid_cred_d(stake_cred_d)
          }
          _ -> False
        }
      }
      _ -> False
    }
  } else {
    False
  }
}

/// Check CIP-113 `valid_plb_address` directly on raw PlutusData `Address`
/// (`payment == Script(pl_base)`, `stake == Some(Inline(cred))`, `valid_cred_d(cred)`,
/// `cred != Script(vault_id)`).
pub fn valid_plb_address_d(
  addr_d: Data,
  pl_base: ByteArray,
  forbidden_vault_id: PolicyId,
) -> Bool {
  let Pair(a_tag, a_fields) = builtin.un_constr_data(addr_d)
  expect a_tag == 0
  expect [pay_d, stake_d] = a_fields
  if pay_d == builtin.constr_data(1, [builtin.b_data(pl_base)]) {
    let Pair(s_tag, s_fields) = builtin.un_constr_data(stake_d)
    when s_tag is {
      0 -> {
        expect [sc_d] = s_fields
        let Pair(sc_tag, sc_fields) = builtin.un_constr_data(sc_d)
        when sc_tag is {
          0 -> {
            expect [cred_d] = sc_fields
            valid_cred_d(cred_d) && cred_d != builtin.constr_data(
              1,
              [builtin.b_data(forbidden_vault_id)],
            )
          }
          _ -> False
        }
      }
      _ -> False
    }
  } else {
    False
  }
}
