/// Global Unparameterized Mode 1 Deterministic Vault-of-Vaults Valuation Provider (`CVS-MANAGED.md §4.5`).
///
/// Supports BOTH Unified Valuation v1 claim kinds in one withdraw-zero script:
/// - **Case A (`AssetPrice`, Tag 0):** Prices any CVS-3 Child Vault A's fungible shares
///   (CIP-68 `(333)` or CIP-113 programmable) against read-only Child `CONFIG` + `STATE`
///   reference inputs across all 4 health states (`Healthy`, `Impaired`, `Insolvent`, `Closing`),
///   including exact unified `owed_fees` accrual, exit-fee waiver, solvent post-close dust burn,
///   oracle-free wipeout, and recursive managed-child CB/TTL/validity-window propagation.
/// - **Case B (`PortfolioNAV`, Tag 1, `OnChainSnapshot(state_ref)`):** Prices a Parent Meta-Vault B
///   (`ManagedVault`, `position_slots == []`) holding shares of one or more Child Vaults in a
///   single transaction, rejecting self-cycles and any unpriced stray tokens on Parent B's `STATE`.

use aiken/builtin
use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Transaction}
use cvs/auth
use cvs/constants
use cvs/custody
use cvs/math.{AccrualResult}
use cvs/types.{
  Asset, Closing, EpochAttested, FeeSchedule, Healthy, Impaired, Insolvent,
  NavBasis, NativeAsset, OnChainSnapshot, StateDatum, StrategyNonceExternal,
  ValuationEnvelope, ValidityWindow,
}

type ProjectedAccounting {
  ProjDirect
  ProjManaged {
    valuation_validator: ByteArray,
    max_valuation_age_ms: Int,
    max_nav_deviation_bps: Int,
  }
}

type ProjectedConfig {
  ProjectedConfig {
    cfg_ver: Int,
    expected_state_addr_d: Data,
    underlying: Asset,
    share_policy: PolicyId,
    share_name: AssetName,
    share_pl_base_opt: Option<ByteArray>,
    accounting: ProjectedAccounting,
    virtual_shares: Int,
    virtual_assets: Int,
    fees: FeeSchedule,
    max_tx_validity_ms: Int,
  }
}

type ChildPriceContext {
  NormalMode {
    e_hold: Int,
    s_a: Int,
    va: Int,
    vs: Int,
    entry_bps: Int,
    exit_bps: Int,
    allow_entry: Bool,
    child_val_window: Option<(Int, Int)>,
  }
  WipeoutMode {
    distributable_idle: Int,
    s_a: Int,
    child_val_window: Option<(Int, Int)>,
  }
}

fn valid_posix_ms(t: Int) -> Bool {
  t >= 0 && t <= constants.posix_ms_max
}

fn check_window_subset(vf: Int, vt: Int, win: Option<(Int, Int)>) -> Bool {
  when win is {
    None -> True
    Some((cvf, cvt)) -> vf >= cvf && vt <= cvt
  }
}

/// Lightweight `unConstrData` ConfigDatum projection (keeps compiled UPLC compact).
fn project_config(cfg_in: Input, vault_id: PolicyId) -> ProjectedConfig {
  expect InlineDatum(cfg_raw) = cfg_in.output.datum
  let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
  expect cfg_tag == 0
  expect [m_d, v_d, vid_d, _fp, _seed, ver_d, terms_d, mods_d, ..] = cfg_fields
  expect builtin.un_b_data(m_d) == constants.magic
  expect builtin.un_i_data(v_d) == constants.wire_version
  expect builtin.un_b_data(vid_d) == vault_id
  let Pair(mod_tag, mod_fields) = builtin.un_constr_data(mods_d)
  expect mod_tag == 0
  expect [sg_d, _rg, _cs, cg_d, ..] = mod_fields
  expect cfg_in.output.address.payment_credential == Script(builtin.un_b_data(cg_d))
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [
    _nd, und_d, _uc113, sp_d, ap_d, stake_d, vs_d, va_d, _max_b, fees_d,
    _settlers, _modes, _max_batch, _max_req_ttl, max_tx_d, ..
  ] = t_fields
  expect underlying: Asset = und_d
  let (share_policy, share_name, share_pl_base_opt) =
    when builtin.un_constr_data(sp_d) is {
      Pair(0, [lbl_d]) ->
        (vault_id, builtin.append_bytearray(constants.cip67_ft_prefix, builtin.un_b_data(lbl_d)), None)
      Pair(1, [lbl_d, spol_d, proto_d, ..]) -> {
        let Pair(p_tag, p_fields) = builtin.un_constr_data(proto_d)
        expect p_tag == 0
        expect [plb_d, ..] = p_fields
        (
          builtin.un_b_data(spol_d),
          builtin.append_bytearray(constants.cip67_ft_prefix, builtin.un_b_data(lbl_d)),
          Some(builtin.un_b_data(plb_d)),
        )
      }
      _ -> fail @"invalid ShareTokenProfile"
    }
  let accounting =
    when builtin.un_constr_data(ap_d) is {
      Pair(0, []) -> ProjDirect
      Pair(1, [vv_d, max_age_d, max_dev_d, _adapters_d]) ->
        ProjManaged {
          valuation_validator: builtin.un_b_data(vv_d),
          max_valuation_age_ms: builtin.un_i_data(max_age_d),
          max_nav_deviation_bps: builtin.un_i_data(max_dev_d),
        }
      _ -> fail @"invalid AccountingProfile"
    }
  let expected_state_addr_d =
    builtin.constr_data(0, [builtin.constr_data(1, [sg_d]), stake_d])
  let Pair(fs_tag, fs_fields) = builtin.un_constr_data(fees_d)
  expect fs_tag == 0
  expect [en_d, ex_d, mg_d, pf_d, _fr_d] = fs_fields
  ProjectedConfig {
    cfg_ver: builtin.un_i_data(ver_d),
    expected_state_addr_d,
    underlying,
    share_policy,
    share_name,
    share_pl_base_opt,
    accounting,
    virtual_shares: builtin.un_i_data(vs_d),
    virtual_assets: builtin.un_i_data(va_d),
    fees: FeeSchedule {
      entry_bps: builtin.un_i_data(en_d),
      exit_bps: builtin.un_i_data(ex_d),
      management_bps: builtin.un_i_data(mg_d),
      performance_bps: builtin.un_i_data(pf_d),
      fee_recipient: cfg_in.output.address,
    },
    max_tx_validity_ms: builtin.un_i_data(max_tx_d),
  }
}

/// Load Child Vault A's `CONFIG` and `STATE` strictly from read-only `tx.reference_inputs`.
fn load_child_ref(tx: Transaction, child_vault_id: PolicyId) -> (ProjectedConfig, Input, StateDatum) {
  let has_cfg = fn(i: Input) { assets.quantity_of(i.output.value, child_vault_id, constants.token_config) == 1 }
  expect !list.any(tx.inputs, has_cfg)
  expect [cfg_in] = list.filter(tx.reference_inputs, has_cfg)
  let child_cfg = project_config(cfg_in, child_vault_id)
  let has_state = fn(i: Input) { assets.quantity_of(i.output.value, child_vault_id, constants.token_state) == 1 }
  expect !list.any(tx.inputs, has_state)
  expect [st_in] = list.filter(tx.reference_inputs, has_state)
  let actual_addr_d: Data = st_in.output.address
  expect actual_addr_d == child_cfg.expected_state_addr_d
  let st = auth.decode_state_output(st_in.output, child_vault_id)
  expect st.config_version == child_cfg.cfg_ver
  (child_cfg, st_in, st)
}

/// Load Parent Vault B's `CONFIG` exclusively from `tx.reference_inputs` OR `tx.inputs`.
fn find_config_exclusive(tx: Transaction, vault_id: PolicyId) -> ProjectedConfig {
  let is_cfg = fn(i: Input) { assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1 }
  let cfg_in =
    when (list.filter(tx.reference_inputs, is_cfg), list.filter(tx.inputs, is_cfg)) is {
      ([single], []) -> single
      ([], [single]) -> single
      _ -> fail @"parent ConfigDatum must exist uniquely in ref_inputs or inputs"
    }
  project_config(cfg_in, vault_id)
}

/// Resolve Child Vault A's pre-fee equity `e_0` and optional managed validity bounds,
/// enforcing Child A's freshness, TTL, and per-share virtual NAV circuit breaker fail-closed.
fn resolve_child_equity(
  child_cfg: ProjectedConfig,
  child_vault_id: PolicyId,
  st_in: Input,
  st: StateDatum,
  verified_claims: List<Data>,
  own_hash: ByteArray,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> (Int, Option<(Int, Int)>) {
  when child_cfg.accounting is {
    ProjDirect -> {
      expect st.managed == None
      (st.idle_assets, None)
    }
    ProjManaged { valuation_validator, max_valuation_age_ms, max_nav_deviation_bps } -> {
      expect Some(ms) = st.managed
      let is_own = valuation_validator == own_hash
      let claims =
        if is_own {
          verified_claims
        } else {
          let raw_env = auth.withdraw_zero_redeemer(tx, valuation_validator)
          expect ValuationEnvelope { magic, wire_version, claims: ext_claims, .. }: ValuationEnvelope = raw_env
          expect magic == constants.magic && wire_version == constants.wire_version
          let n_claims = list.length(ext_claims)
          expect n_claims >= 1 && n_claims <= constants.max_valuation_claims
          ext_claims
        }
      let vid_d: Data = child_vault_id
      let und_d: Data = child_cfg.underlying
      expect [matched_d] =
        list.filter(
          claims,
          fn(c_raw: Data) {
            let Pair(tag, fields) = builtin.un_constr_data(c_raw)
            if tag == 1 {
              expect [cv_d, denom_d, ..] = fields
              cv_d == vid_d && denom_d == und_d
            } else {
              False
            }
          },
        )
      let Pair(_, fields) = builtin.un_constr_data(matched_d)
      expect [_cv, _dn, basis_d, val_d, gross_d, liab_d, net_d] = fields
      expect basis: NavBasis = basis_d
      expect ValidityWindow { valid_from, valid_to }: ValidityWindow = val_d
      expect gross_assets: Int = gross_d
      expect total_liabilities: Int = liab_d
      expect net_equity: Int = net_d
      expect valid_posix_ms(valid_from) && valid_posix_ms(valid_to) && valid_from < valid_to
      expect valid_from <= tx_lower && tx_upper <= valid_to
      expect valid_to - valid_from <= max_valuation_age_ms
      expect math.valid_uqty(gross_assets) && math.valid_uqty(total_liabilities) && math.valid_sqty(net_equity)
      expect net_equity == gross_assets - total_liabilities
      let e_0 =
        when basis is {
          OnChainSnapshot { state_ref } -> {
            expect is_own && state_ref == st_in.output_reference
            net_equity
          }
          StrategyNonceExternal { strategy_nonce: sn } -> {
            expect !is_own && sn == ms.strategy_nonce
            st.idle_assets + net_equity
          }
          EpochAttested { .. } -> fail @"Mode 3 EpochAttested NAV is not valid for synchronous child pricing"
        }
      let e_hold_0 = e_0 - math.owed_fees_of(st.fees)
      if max_nav_deviation_bps > 0 && st.economic_supply > 0 {
        expect e_hold_0 > 0
        expect
          math.nav_within_circuit_breaker(
            e_hold_0, st.economic_supply, child_cfg.virtual_assets,
            child_cfg.virtual_shares, ms.nav_anchor_num, ms.nav_anchor_den,
            max_nav_deviation_bps,
          )
      } else {
        Void
      }
      (e_0, Some((valid_from, valid_to)))
    }
  }
}

/// Evaluate Child Vault A across ALL 4 health states (`Healthy`, `Impaired`, `Insolvent`, `Closing`).
fn resolve_child_price_context(
  child_cfg: ProjectedConfig,
  child_vault_id: PolicyId,
  st_in: Input,
  st: StateDatum,
  verified_claims: List<Data>,
  own_hash: ByteArray,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> ChildPriceContext {
  let s_a = st.economic_supply
  let owed_0 = math.owed_fees_of(st.fees)
  let va = child_cfg.virtual_assets
  let vs = child_cfg.virtual_shares
  when st.health is {
    Healthy -> {
      let (e_0, win_opt) = resolve_child_equity(child_cfg, child_vault_id, st_in, st, verified_claims, own_hash, tx, tx_lower, tx_upper)
      let e_hold_0 = e_0 - owed_0
      expect e_hold_0 > 0 || ( e_hold_0 == 0 && s_a == 0 )
      if child_cfg.fees.management_bps > 0 && st.fees != None {
        expect tx_upper - tx_lower <= child_cfg.max_tx_validity_ms
      } else {
        Void
      }
      let AccrualResult { e_pre, .. } =
        math.accrue_fees(e_0, s_a, va, vs, Healthy, child_cfg.fees, st.fees, Some(tx_lower))
      NormalMode {
        e_hold: e_pre, s_a, va, vs, entry_bps: child_cfg.fees.entry_bps,
        exit_bps: child_cfg.fees.exit_bps, allow_entry: True, child_val_window: win_opt,
      }
    }
    Impaired -> {
      let (e_0, win_opt) = resolve_child_equity(child_cfg, child_vault_id, st_in, st, verified_claims, own_hash, tx, tx_lower, tx_upper)
      let e_hold = e_0 - owed_0
      expect e_hold > 0 || ( e_hold == 0 && s_a == 0 )
      NormalMode {
        e_hold, s_a, va, vs, entry_bps: child_cfg.fees.entry_bps,
        exit_bps: child_cfg.fees.exit_bps, allow_entry: False, child_val_window: win_opt,
      }
    }
    Insolvent ->
      WipeoutMode { distributable_idle: st.idle_assets, s_a, child_val_window: None }
    Closing { close_after, insolvent } ->
      if insolvent {
        WipeoutMode { distributable_idle: st.idle_assets, s_a, child_val_window: None }
      } else {
        let (e_0, win_opt) = resolve_child_equity(child_cfg, child_vault_id, st_in, st, verified_claims, own_hash, tx, tx_lower, tx_upper)
        let e_hold = e_0 - owed_0
        expect e_hold > 0 || ( e_hold == 0 && s_a == 0 )
        if tx_lower >= close_after && s_a > 0 && math.quote_redeem(e_hold, s_a, va, vs, 0, s_a).net == 0 {
          let net_idle = st.idle_assets - owed_0
          let distributable_idle = if net_idle > 0 { net_idle } else { 0 }
          WipeoutMode { distributable_idle, s_a, child_val_window: win_opt }
        } else {
          NormalMode {
            e_hold, s_a, va, vs, entry_bps: child_cfg.fees.entry_bps,
            exit_bps: 0, allow_entry: False, child_val_window: win_opt,
          }
        }
      }
  }
}

fn verify_price_assertions(assertions: List<Data>, seen: List<(Int, Int)>, ctx: ChildPriceContext) -> Bool {
  when assertions is {
    [] -> True
    [a_raw, ..rest] -> {
      let Pair(tag, a_fields) = builtin.un_constr_data(a_raw)
      expect [in_d, out_d] = a_fields
      let in_qty = builtin.un_i_data(in_d)
      let out_qty = builtin.un_i_data(out_d)
      expect math.valid_uqty(in_qty) && math.valid_uqty(out_qty)
      let key = (tag, in_qty)
      expect !list.has(seen, key)
      let matched =
        when ctx is {
          NormalMode { e_hold, s_a, va, vs, entry_bps, exit_bps, allow_entry, .. } ->
            if tag == 0 {
              allow_entry && out_qty == math.convert_to_shares_down(in_qty, e_hold, s_a, va, vs)
            } else if tag == 1 {
              out_qty == math.convert_to_assets_down(in_qty, e_hold, s_a, va, vs)
            } else if tag == 2 {
              allow_entry && out_qty == math.quote_deposit(e_hold, s_a, va, vs, entry_bps, in_qty).shares
            } else if tag == 3 {
              allow_entry && out_qty == math.quote_mint(e_hold, s_a, va, vs, entry_bps, in_qty).gross
            } else if tag == 4 {
              out_qty == math.quote_withdraw(e_hold, s_a, va, vs, exit_bps, in_qty).shares
            } else if tag == 5 {
              out_qty == math.quote_redeem(e_hold, s_a, va, vs, exit_bps, in_qty).net
            } else {
              False
            }
          WipeoutMode { distributable_idle, s_a, .. } ->
            if tag == 1 || tag == 5 {
              let expected_out = if s_a > 0 { in_qty * distributable_idle / s_a } else { 0 }
              out_qty == expected_out
            } else {
              False
            }
        }
      expect matched
      verify_price_assertions(rest, [key, ..seen], ctx)
    }
  }
}

/// Case A (`AssetPrice`, Tag 0): deterministic single-vault share pricing.
fn verify_asset_price_claim(
  fields: List<Data>,
  verified_claims: List<Data>,
  own_hash: ByteArray,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  expect [market_d, subject_d, denom_d, val_d, assertions_d] = fields
  expect market_id: Asset = market_d
  expect NativeAsset { policy: child_vault_id, name: market_name } = market_id
  expect auth.valid_hash28(child_vault_id) && market_name == constants.token_state
  expect subject_asset: Asset = subject_d
  expect denom_asset: Asset = denom_d
  expect ValidityWindow { valid_from, valid_to }: ValidityWindow = val_d
  expect valid_posix_ms(valid_from) && valid_posix_ms(valid_to) && valid_from < valid_to
  expect valid_from <= tx_lower && tx_upper <= valid_to
  let assertions_raw = builtin.un_list_data(assertions_d)
  let n_assert = list.length(assertions_raw)
  expect n_assert >= 1 && n_assert <= constants.max_valuation_claims
  let (child_cfg, st_in, st) = load_child_ref(tx, child_vault_id)
  expect subject_asset == NativeAsset { policy: child_cfg.share_policy, name: child_cfg.share_name }
  expect denom_asset == child_cfg.underlying
  let ctx = resolve_child_price_context(child_cfg, child_vault_id, st_in, st, verified_claims, own_hash, tx, tx_lower, tx_upper)
  let child_win =
    when ctx is {
      NormalMode { child_val_window, .. } -> child_val_window
      WipeoutMode { child_val_window, .. } -> child_val_window
    }
  expect check_window_subset(valid_from, valid_to, child_win)
  verify_price_assertions(assertions_raw, [], ctx)
}

fn price_children(
  child_ids: List<ByteArray>,
  seen: List<ByteArray>,
  acc_value: Int,
  expected_state_tokens: Value,
  parent_vault_id: PolicyId,
  parent_underlying: Asset,
  parent_state_val: Value,
  valid_from: Int,
  valid_to: Int,
  verified_claims: List<Data>,
  own_hash: ByteArray,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> (Int, Value) {
  when child_ids is {
    [] -> (acc_value, expected_state_tokens)
    [cid, ..rest] -> {
      expect auth.valid_hash28(cid) && cid != parent_vault_id
      expect !list.has(seen, cid)
      let (child_cfg, child_st_in, child_st) = load_child_ref(tx, cid)
      expect child_cfg.underlying == parent_underlying
      expect NativeAsset { policy: child_cfg.share_policy, name: child_cfg.share_name } != parent_underlying
      let (q_a, next_expected_tokens) =
        when child_cfg.share_pl_base_opt is {
          None -> {
            let q = assets.quantity_of(parent_state_val, child_cfg.share_policy, child_cfg.share_name)
            (q, assets.add(expected_state_tokens, child_cfg.share_policy, child_cfg.share_name, q))
          }
          Some(_) -> fail @"CIP-113 child shares require Mode 2/3 valuation"
        }
      expect q_a > 0 && q_a <= child_st.economic_supply
      let ctx = resolve_child_price_context(child_cfg, cid, child_st_in, child_st, verified_claims, own_hash, tx, tx_lower, tx_upper)
      let (v_a, child_win) =
        when ctx is {
          NormalMode { e_hold, s_a, va, vs, exit_bps, child_val_window, .. } ->
            (math.quote_redeem(e_hold, s_a, va, vs, exit_bps, q_a).net, child_val_window)
          WipeoutMode { distributable_idle, s_a, child_val_window } ->
            (if s_a > 0 { q_a * distributable_idle / s_a } else { 0 }, child_val_window)
        }
      expect check_window_subset(valid_from, valid_to, child_win)
      price_children(
        rest, [cid, ..seen], acc_value + v_a, next_expected_tokens,
        parent_vault_id, parent_underlying, parent_state_val,
        valid_from, valid_to, verified_claims, own_hash, tx, tx_lower, tx_upper,
      )
    }
  }
}

/// Case B (`PortfolioNAV`, Tag 1, `OnChainSnapshot(state_ref)`): 1-tx Mode 1 Vault-of-Vaults NAV.
fn verify_portfolio_nav_claim(
  fields: List<Data>,
  ev_raw: Data,
  verified_claims: List<Data>,
  own_hash: ByteArray,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  expect [vid_d, denom_d, basis_d, val_d, gross_d, liab_d, net_d] = fields
  expect parent_vault_id: PolicyId = vid_d
  expect auth.valid_hash28(parent_vault_id)
  expect denom_asset: Asset = denom_d
  expect basis: NavBasis = basis_d
  expect OnChainSnapshot { state_ref } = basis
  expect ValidityWindow { valid_from, valid_to }: ValidityWindow = val_d
  expect valid_posix_ms(valid_from) && valid_posix_ms(valid_to) && valid_from < valid_to
  expect valid_from <= tx_lower && tx_upper <= valid_to
  expect gross_assets: Int = gross_d
  expect total_liabilities: Int = liab_d
  expect net_equity: Int = net_d
  expect math.valid_uqty(gross_assets) && total_liabilities == 0 && net_equity == gross_assets
  let parent_cfg = find_config_exclusive(tx, parent_vault_id)
  expect denom_asset == parent_cfg.underlying
  expect ProjManaged { max_valuation_age_ms: parent_max_age, .. } = parent_cfg.accounting
  expect valid_to - valid_from <= parent_max_age
  let parent_state_in =
    when (
      transaction.find_input(tx.inputs, state_ref),
      transaction.find_input(tx.reference_inputs, state_ref),
    ) is {
      (Some(inp), None) -> inp
      (None, Some(inp)) -> inp
      _ -> fail @"parent state_ref must exist uniquely in inputs or reference_inputs"
    }
  let parent_addr_d: Data = parent_state_in.output.address
  expect parent_addr_d == parent_cfg.expected_state_addr_d
  let st_b = auth.decode_state_output(parent_state_in.output, parent_vault_id)
  expect st_b.config_version == parent_cfg.cfg_ver
  expect Some(ms_b) = st_b.managed
  expect ms_b.position_slots == []
  expect child_ids: List<ByteArray> = ev_raw
  expect list.length(child_ids) <= constants.max_valuation_claims
  let init_state_tokens = assets.from_asset(parent_vault_id, constants.token_state, 1)
  let (total_child_value, expected_state_tokens) =
    price_children(
      child_ids, [], 0, init_state_tokens, parent_vault_id, parent_cfg.underlying,
      parent_state_in.output.value, valid_from, valid_to, verified_claims, own_hash, tx, tx_lower, tx_upper,
    )
  expect
    custody.without_underlying_and_ada(parent_state_in.output.value, parent_cfg.underlying) == expected_state_tokens
  gross_assets == st_b.idle_assets + total_child_value
}

fn verify_claims(
  claims: List<Data>,
  ev_list: List<Data>,
  verified_claims: List<Data>,
  own_hash: ByteArray,
  tx: Transaction,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  when (claims, ev_list) is {
    ([], []) -> True
    ([claim_raw, ..rest_claims], [ev_raw, ..rest_ev]) -> {
      let Pair(tag, fields) = builtin.un_constr_data(claim_raw)
      let ok =
        if tag == 0 {
          verify_asset_price_claim(fields, verified_claims, own_hash, tx, tx_lower, tx_upper)
        } else if tag == 1 {
          verify_portfolio_nav_claim(fields, ev_raw, verified_claims, own_hash, tx, tx_lower, tx_upper)
        } else {
          False
        }
      expect ok
      verify_claims(rest_claims, rest_ev, [claim_raw, ..verified_claims], own_hash, tx, tx_lower, tx_upper)
    }
    _ -> False
  }
}

validator cvs_vault_pricer {
  withdraw(envelope: ValuationEnvelope, account: Credential, tx: Transaction) {
    expect Script(own_hash) = account
    expect envelope.magic == constants.magic
    expect envelope.wire_version == constants.wire_version
    let n_claims = list.length(envelope.claims)
    expect n_claims >= 1 && n_claims <= constants.max_valuation_claims
    let (tx_lower, tx_upper) = auth.finite_validity_window(tx)
    expect evidence_list: List<Data> = envelope.evidence
    verify_claims(envelope.claims, evidence_list, [], own_hash, tx, tx_lower, tx_upper)
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
