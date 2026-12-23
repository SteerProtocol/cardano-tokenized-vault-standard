/// Compact `unConstrData` ConfigDatum projection, role-auth, CIP-113 address,
/// and CheckpointNAV fee-claim helpers for `managed_logic` (`CVS-MANAGED §3`, v3.4).
/// Avoids compiling full `ConfigDatum` / `VaultTerms` / `ModuleSet` / `GovernanceConfig`
/// / `FeeClaimMode` decoders while preserving 100% identical on-chain invariants.

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use cvs/auth
use cvs/constants
use cvs/custody
use cvs/math.{BulkShareClaimResult}
use cvs/types.{
  Ada, Asset, Cip113Programmable, Cip113ProtocolRef, Cip68Default, Closing,
  FeeSchedule, FeeState, HealthState, Healthy, Impaired, NativeAsset,
  ShareTokenProfile,
}

pub type ProjectedConfig {
  ProjectedConfig {
    cfg_ver: Int,
    expected_state_addr_d: Data,
    underlying: Asset,
    underlying_d: Data,
    underlying_cip113: Option<Cip113ProtocolRef>,
    share_profile: ShareTokenProfile,
    valuation_validator: ByteArray,
    max_valuation_age_ms: Int,
    max_nav_deviation_bps: Int,
    allowed_adapters_d: List<Data>,
    virtual_shares: Int,
    virtual_assets: Int,
    fees: FeeSchedule,
    fee_recipient_d: Data,
    max_tx_validity_ms: Int,
    admin_d: Data,
    manager_d: Data,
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

/// Compact `unConstrData` `ConfigDatum` projection strictly from `tx.reference_inputs`
/// (enforces Conway PV10 mutual exclusion, `config_guard` binding, and `managed_logic == Some(own_hash)`).
pub fn project_config_ref(
  tx: Transaction,
  vault_id: PolicyId,
  own_hash: ByteArray,
) -> ProjectedConfig {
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
  expect [sg_d, _rg, _cs, cg_d, _mg, _ll, _al, _sl, _bl, ml_d, ..] = mod_fields
  expect
    cfg_in.output.address.payment_credential == Script(builtin.un_b_data(cg_d))
  expect ml_d == builtin.constr_data(0, [builtin.b_data(own_hash)])
  let Pair(gov_tag, gov_fields) = builtin.un_constr_data(gov_d)
  expect gov_tag == 0
  expect [admin_d, _pa, manager_d, ..] = gov_fields
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [
    _nd, und_d, uc113_d, sp_d, ap_d, stake_d, vs_d, va_d, _max_b, fees_d,
    _settlers, _modes, _max_batch, _max_req_ttl, max_tx_d, ..
  ] = t_fields
  let underlying =
    when builtin.un_constr_data(und_d) is {
      Pair(0, []) -> Ada
      Pair(1, [pol_d, name_d]) ->
        NativeAsset {
          policy: builtin.un_b_data(pol_d),
          name: builtin.un_b_data(name_d),
        }
      _ -> fail
    }
  let underlying_cip113 =
    when builtin.un_constr_data(uc113_d) is {
      Pair(0, [proto_d]) -> Some(project_cip113(proto_d))
      Pair(1, []) -> None
      _ -> fail
    }
  let share_profile =
    when builtin.un_constr_data(sp_d) is {
      Pair(0, [lbl_d]) -> Cip68Default { label: builtin.un_b_data(lbl_d) }
      Pair(1, [lbl_d, spol_d, proto_d, il_d, ..]) ->
        Cip113Programmable {
          label: builtin.un_b_data(lbl_d),
          share_policy: builtin.un_b_data(spol_d),
          protocol: project_cip113(proto_d),
          issuance_logic: builtin.un_b_data(il_d),
          transfer_validator: #"",
          third_party_validator: None,
        }
      _ -> fail
    }
  let Pair(ap_tag, ap_fields) = builtin.un_constr_data(ap_d)
  expect ap_tag == 1
  expect [vv_d, max_age_d, max_dev_d, adapters_d] = ap_fields
  let Pair(fs_tag, fs_fields) = builtin.un_constr_data(fees_d)
  expect fs_tag == 0
  expect [_en_d, _ex_d, mg_d, pf_d, fr_d] = fs_fields
  ProjectedConfig {
    cfg_ver: builtin.un_i_data(ver_d),
    expected_state_addr_d: builtin.constr_data(
      0,
      [builtin.constr_data(1, [sg_d]), stake_d],
    ),
    underlying,
    underlying_d: und_d,
    underlying_cip113,
    share_profile,
    valuation_validator: builtin.un_b_data(vv_d),
    max_valuation_age_ms: builtin.un_i_data(max_age_d),
    max_nav_deviation_bps: builtin.un_i_data(max_dev_d),
    allowed_adapters_d: builtin.un_list_data(adapters_d),
    virtual_shares: builtin.un_i_data(vs_d),
    virtual_assets: builtin.un_i_data(va_d),
    fees: FeeSchedule {
      entry_bps: 0,
      exit_bps: 0,
      management_bps: builtin.un_i_data(mg_d),
      performance_bps: builtin.un_i_data(pf_d),
      fee_recipient: cfg_in.output.address,
    },
    fee_recipient_d: fr_d,
    max_tx_validity_ms: builtin.un_i_data(max_tx_d),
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

pub fn satisfies_opt_role_d(role_opt_d: Data, tx: Transaction) -> Bool {
  when builtin.un_constr_data(role_opt_d) is {
    Pair(0, [r_d]) ->
      when builtin.un_constr_data(r_d) is {
        Pair(0, [vkh_d]) ->
          list.has(tx.extra_signatories, builtin.un_b_data(vkh_d))
        Pair(1, [sh_d]) ->
          pairs.has_key(tx.withdrawals, Script(builtin.un_b_data(sh_d)))
        Pair(2, [pol_d, name_d]) -> {
          let pol = builtin.un_b_data(pol_d)
          let name = builtin.un_b_data(name_d)
          list.any(
            tx.inputs,
            fn(inp) { assets.quantity_of(inp.output.value, pol, name) >= 1 },
          )
        }
        _ -> fail
      }
    Pair(1, []) -> False
    _ -> fail
  }
}

pub fn manager_unpaused(
  manager_d: Data,
  eff_pause: Int,
  tx: Transaction,
) -> Bool {
  satisfies_opt_role_d(manager_d, tx) && !auth.has_bit(
    eff_pause,
    constants.pause_strategy,
  )
}

pub fn valid_plb_stake_d(stake_d: Data, forbidden_cred_d: Data) -> Bool {
  when builtin.un_constr_data(stake_d) is {
    Pair(0, [inline_d]) ->
      when builtin.un_constr_data(inline_d) is {
        Pair(0, [cred_d]) -> cred_d != forbidden_cred_d
        _ -> False
      }
    _ -> False
  }
}

pub fn valid_cip113_adapter_addr(
  addr: Address,
  underlying_cip113: Option<Cip113ProtocolRef>,
  vault_id: PolicyId,
) -> Bool {
  when underlying_cip113 is {
    Some(proto) -> {
      let addr_d: Data = addr
      let Pair(_, a_fields) = builtin.un_constr_data(addr_d)
      expect [pay_d, stake_d] = a_fields
      pay_d == builtin.constr_data(
        1,
        [builtin.b_data(proto.programmable_logic_base)],
      ) && valid_plb_stake_d(
        stake_d,
        builtin.constr_data(1, [builtin.b_data(vault_id)]),
      )
    }
    None -> True
  }
}

pub fn resolve_fee_addr_d(
  fee_recipient_d: Data,
  pl_base_opt: Option<ByteArray>,
  vault_id: PolicyId,
) -> Data {
  when pl_base_opt is {
    None -> fee_recipient_d
    Some(pl_base) -> {
      let Pair(a_tag, a_fields) = builtin.un_constr_data(fee_recipient_d)
      expect a_tag == 0
      expect [pay_d, stake_d] = a_fields
      let pl_cred_d = builtin.constr_data(1, [builtin.b_data(pl_base)])
      let forb_cred_d = builtin.constr_data(1, [builtin.b_data(vault_id)])
      if pay_d == pl_cred_d {
        expect valid_plb_stake_d(stake_d, forb_cred_d)
        fee_recipient_d
      } else {
        expect pay_d != forb_cred_d
        builtin.constr_data(
          0,
          [pl_cred_d, builtin.constr_data(0, [builtin.constr_data(0, [pay_d])])],
        )
      }
    }
  }
}

pub fn check_fee_output(
  tx: Transaction,
  fee_output: Int,
  s_ix: Int,
  fee_recipient_d: Data,
  plb_opt: Option<ByteArray>,
  vault_id: PolicyId,
  state_ref_d: Data,
) -> Output {
  expect fee_output != s_ix
  let fee_out = auth.output_at(tx, fee_output)
  let fee_out_addr_d: Data = fee_out.address
  expect
    fee_out_addr_d == resolve_fee_addr_d(fee_recipient_d, plb_opt, vault_id)
  expect auth.has_inline_datum_tag(fee_out, state_ref_d)
  fee_out
}

pub fn next_anchor(
  e_hold: Int,
  supply: Int,
  va: Int,
  vs: Int,
  cur_num: Int,
  cur_den: Int,
) -> (Int, Int) {
  if e_hold > 0 || ( e_hold == 0 && supply == 0 ) {
    let hn = e_hold + va
    let hd = supply + vs
    expect math.valid_uqty_pos(hn) && math.valid_uqty_pos(hd)
    (hn, hd)
  } else {
    (cur_num, cur_den)
  }
}

/// Settle optional `FeeClaimMode` (`None` / `ClaimUnderlying` / `ClaimFeeShares`)
/// directly from raw PlutusData without compiling a `FeeClaimMode` decoder.
pub fn settle_fee_claim(
  tx: Transaction,
  vault_id: PolicyId,
  s_ix: Int,
  sref_d: Data,
  cfg: ProjectedConfig,
  health: HealthState,
  idle_0: Int,
  e_0: Int,
  s_0: Int,
  e_hold: Int,
  fees_pre: Option<FeeState>,
  fee_claim_d: Data,
) -> (Int, Int, Option<FeeState>, Int, Int) {
  when builtin.un_constr_data(fee_claim_d) is {
    Pair(1, []) -> (idle_0, s_0, fees_pre, e_hold, 0)
    Pair(0, [fc_d]) -> {
      let Pair(fc_tag, fc_fields) = builtin.un_constr_data(fc_d)
      expect [amt_d, fout_d] = fc_fields
      let amount = builtin.un_i_data(amt_d)
      let fee_output = builtin.un_i_data(fout_d)
      expect Some(fs_pre) = fees_pre
      if fc_tag == 0 {
        expect
          when health is {
            Healthy -> True
            Impaired -> True
            Closing { insolvent: False, .. } -> True
            _ -> False
          }
        expect amount >= 1 && amount <= fs_pre.owed_fees && amount <= idle_0
        let u_plb_opt =
          when cfg.underlying_cip113 is {
            Some(proto) -> Some(proto.programmable_logic_base)
            None -> None
          }
        let fee_out =
          check_fee_output(
            tx,
            fee_output,
            s_ix,
            cfg.fee_recipient_d,
            u_plb_opt,
            vault_id,
            sref_d,
          )
        expect auth.asset_quantity(fee_out.value, cfg.underlying) >= amount
        (
          idle_0 - amount,
          s_0,
          Some(FeeState { ..fs_pre, owed_fees: fs_pre.owed_fees - amount }),
          e_hold,
          0,
        )
      } else {
        expect fc_tag == 1 && health == Healthy
        let BulkShareClaimResult {
          fee_shares,
          f_settled,
          owed_fees_next,
          supply_next,
        } =
          math.calc_claim_fee_shares(
            e_0,
            s_0,
            cfg.virtual_assets,
            cfg.virtual_shares,
            fs_pre.owed_fees,
            amount,
          )
        let (spol, sname) = custody.share_asset_id(vault_id, cfg.share_profile)
        let s_plb_opt =
          when cfg.share_profile is {
            Cip113Programmable { protocol, .. } ->
              Some(protocol.programmable_logic_base)
            _ -> None
          }
        let fee_out =
          check_fee_output(
            tx,
            fee_output,
            s_ix,
            cfg.fee_recipient_d,
            s_plb_opt,
            vault_id,
            sref_d,
          )
        expect assets.quantity_of(fee_out.value, spol, sname) >= fee_shares
        let e_hold_next = e_hold + f_settled
        let fees_ratcheted =
          math.ratchet_hwm_on_reentry(
            Some(FeeState { ..fs_pre, owed_fees: owed_fees_next }),
            e_hold_next,
            supply_next,
            cfg.virtual_assets,
            cfg.virtual_shares,
          )
        (idle_0, supply_next, fees_ratcheted, e_hold_next, fee_shares)
      }
    }
    _ -> fail
  }
}
