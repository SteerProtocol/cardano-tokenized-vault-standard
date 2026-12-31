/// Mainnet Liqwid V2 datum parsers, asset arithmetic, validity-interval
/// normalization, and compact CVS-3 `ConfigDatum` / `StateDatum` projections.
///
/// Verified against live Mainnet Liqwid V2 Plutus V2 captures:
/// - `MarketState`:  Plutus `ListData` of length 11 (`[8] = last_batch_ms`, `[9] = [num, den]`, `[10] = minAda`)
/// - `MarketParams`: Plutus `ListData` of length 36 (`[1] = minValue`, `[3] = maxBatchTime`, `[20] = action_script`)
/// - `Action`:       Plutus `ListData` of length 2  (`[[cash_delta, q_delta, a, b, c], marker]`)
/// - `qToken` / `stateToken` / `paramsToken` / `actionToken`: empty asset name `#""`

use aiken/builtin
use aiken/collection/list
use aiken/interval.{Finite, IntervalBound}
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use liqwid/types.{
  Ada, Asset, LiqwidActionDatum, LiqwidMarketConfig, LiqwidMarketParams,
  LiqwidMarketState, NativeAsset, ProjectedVaultConfig, cvs_magic,
  cvs_wire_version, posix_ms_max, token_config, token_state, uqty_max,
}

pub fn valid_hash28(b: ByteArray) -> Bool {
  bytearray.length(b) == 28
}

pub fn valid_uqty(n: Int) -> Bool {
  n >= 0 && n <= uqty_max
}

pub fn valid_posix_ms(t: Int) -> Bool {
  t >= 0 && t <= posix_ms_max
}

/// Non-negative integer floor division `floor(num / den)` requiring `num >= 0 && den > 0`.
pub fn floor_div(num: Int, den: Int) -> Int {
  expect num >= 0 && den > 0
  num / den
}

pub fn asset_quantity(val: Value, asset: Asset) -> Int {
  when asset is {
    Ada -> assets.lovelace_of(val)
    NativeAsset { policy, name } -> assets.quantity_of(val, policy, name)
  }
}

/// Add signed `delta` of `Ada` (`("", "")`) or `NativeAsset(policy, name)` to `val`.
pub fn add_asset(val: Value, asset: Asset, delta: Int) -> Value {
  when asset is {
    Ada -> assets.add(val, #"", #"", delta)
    NativeAsset { policy, name } -> assets.add(val, policy, name, delta)
  }
}

/// Strip ADA and the market's underlying asset from a `Value` for receipt conservation & exhaustiveness.
pub fn without_underlying_and_ada(val: Value, underlying: Asset) -> Value {
  let no_ada = assets.without_lovelace(val)
  when underlying is {
    Ada -> no_ada
    NativeAsset { policy, name } ->
      assets.add(no_ada, policy, name, -assets.quantity_of(no_ada, policy, name))
  }
}

/// Encode `NativeAsset { policy, name }` directly as canonical CVS-WIRE-3 `Data` (Tag 1).
pub fn native_asset_d(policy: PolicyId, name: AssetName) -> Data {
  builtin.constr_data(1, [builtin.b_data(policy), builtin.b_data(name)])
}

/// Normalize finite lower bound of `tx.validity_range` to half-open `[tx_lower, ...)`.
pub fn tx_lower_bound(tx: Transaction) -> Option<Int> {
  when tx.validity_range.lower_bound is {
    IntervalBound { bound_type: Finite(l), is_inclusive } ->
      Some(
        if is_inclusive {
          l
        } else {
          l + 1
        },
      )
    _ -> None
  }
}

/// Normalize finite upper bound of `tx.validity_range` to half-open `[..., tx_upper)`.
pub fn tx_upper_bound(tx: Transaction) -> Option<Int> {
  when tx.validity_range.upper_bound is {
    IntervalBound { bound_type: Finite(u), is_inclusive } ->
      Some(
        if is_inclusive {
          u + 1
        } else {
          u
        },
      )
    _ -> None
  }
}

/// Require strictly finite non-empty half-open validity interval `[tx_lower, tx_upper)`.
pub fn finite_validity_window(tx: Transaction) -> (Int, Int) {
  expect Some(l) = tx_lower_bound(tx)
  expect Some(u) = tx_upper_bound(tx)
  expect l < u
  (l, u)
}

pub fn output_at(tx: Transaction, idx: Int) -> Output {
  expect idx >= 0
  expect Some(out) = list.at(tx.outputs, idx)
  out
}

pub fn find_input(inputs: List<Input>, ref: OutputReference) -> Input {
  expect Some(inp) = transaction.find_input(inputs, ref)
  inp
}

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

/// Parse a Mainnet Liqwid V2 `MarketState` datum (`ListData`, length 11).
pub fn parse_market_state(raw: Data) -> LiqwidMarketState {
  let fields = builtin.un_list_data(raw)
  expect [_, _, _, _, _, _, _, _, last_batch_d, rate_d, min_ada_d] = fields
  let last_batch_ms = builtin.un_i_data(last_batch_d)
  let rate_fields = builtin.un_list_data(rate_d)
  expect [num_d, den_d] = rate_fields
  let rate_num = builtin.un_i_data(num_d)
  let rate_den = builtin.un_i_data(den_d)
  let min_ada = builtin.un_i_data(min_ada_d)
  expect
    valid_posix_ms(last_batch_ms) && rate_num > 0 && rate_den > 0 && min_ada >= 0
  LiqwidMarketState { last_batch_ms, rate_num, rate_den, min_ada }
}

/// Parse a Mainnet Liqwid V2 `MarketParams` datum (`ListData`, length 36).
pub fn parse_market_params(raw: Data) -> LiqwidMarketParams {
  let fields = builtin.un_list_data(raw)
  expect list.length(fields) == 36
  expect Some(min_val_d) = list.at(fields, 1)
  expect Some(max_batch_d) = list.at(fields, 3)
  expect Some(action_script_d) = list.at(fields, 20)
  let min_value = builtin.un_i_data(min_val_d)
  let max_batch_ms = builtin.un_i_data(max_batch_d)
  let action_script = builtin.un_b_data(action_script_d)
  expect min_value >= 0 && max_batch_ms > 0 && valid_hash28(action_script)
  LiqwidMarketParams { min_value, max_batch_ms, action_script }
}

/// Parse a Mainnet Liqwid V2 `Action` datum (`ListData` length 2: `[[cash, q, a, b, c], marker]`).
pub fn parse_action_datum(raw: Data) -> LiqwidActionDatum {
  let top = builtin.un_list_data(raw)
  expect [deltas_d, marker_d] = top
  let deltas = builtin.un_list_data(deltas_d)
  expect [cash_d, q_d, a_d, b_d, c_d] = deltas
  LiqwidActionDatum {
    cash_delta: builtin.un_i_data(cash_d),
    q_delta: builtin.un_i_data(q_d),
    a: builtin.un_i_data(a_d),
    b: builtin.un_i_data(b_d),
    c: builtin.un_i_data(c_d),
    marker: builtin.un_i_data(marker_d),
  }
}

/// Locate and authenticate Liqwid `MarketState` and `MarketParams` reference inputs.
/// Both must appear uniquely in `tx.reference_inputs` at their configured scripts
/// carrying `>= 1` unit of their configured authentication token policies (empty asset name).
pub fn load_liqwid_market(
  tx: Transaction,
  config: LiqwidMarketConfig,
) -> (LiqwidMarketState, LiqwidMarketParams) {
  expect
    config.state_token_policy != config.params_token_policy && config.qtoken_policy != config.state_token_policy && config.qtoken_policy != config.params_token_policy
  expect
    config.underlying != NativeAsset {
      policy: config.qtoken_policy,
      name: #"",
    }
  expect [st_ref] =
    list.filter(
      tx.reference_inputs,
      fn(i) {
        assets.quantity_of(i.output.value, config.state_token_policy, #"") >= 1
      },
    )
  expect st_ref.output.address.payment_credential == Script(config.state_script)
  expect InlineDatum(st_raw) = st_ref.output.datum
  expect [pr_ref] =
    list.filter(
      tx.reference_inputs,
      fn(i) {
        assets.quantity_of(i.output.value, config.params_token_policy, #"") >= 1
      },
    )
  expect pr_ref.output.address.payment_credential == Script(config.params_script)
  expect InlineDatum(pr_raw) = pr_ref.output.datum
  expect st_ref.output_reference != pr_ref.output_reference
  (parse_market_state(st_raw), parse_market_params(pr_raw))
}

/// Decode and authenticate a CVS-3 `ConfigDatum` input against `vault_id` and `expected_underlying`.
/// Fails closed if `underlying_cip113 != None` or `config_guard` payment credential mismatches.
pub fn project_vault_config(
  cfg_in: Input,
  vault_id: PolicyId,
  expected_underlying: Asset,
) -> ProjectedVaultConfig {
  expect InlineDatum(cfg_raw) = cfg_in.output.datum
  let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
  expect cfg_tag == 0
  expect [m_d, v_d, vid_d, _fp, _seed, ver_d, terms_d, mods_d, ..] = cfg_fields
  expect
    builtin.un_b_data(m_d) == cvs_magic && builtin.un_i_data(v_d) == cvs_wire_version && builtin.un_b_data(
      vid_d,
    ) == vault_id
  let Pair(mod_tag, mod_fields) = builtin.un_constr_data(mods_d)
  expect mod_tag == 0
  expect [sg_d, _rg, _cs, cg_d, _mg, _ll, _al, _sl, _bl, ml_d, ..] = mod_fields
  expect
    cfg_in.output.address.payment_credential == Script(builtin.un_b_data(cg_d))
  let Pair(ml_tag, ml_fields) = builtin.un_constr_data(ml_d)
  let managed_logic_opt =
    when ml_tag is {
      0 -> {
        expect [ml_hash_d] = ml_fields
        Some(builtin.un_b_data(ml_hash_d))
      }
      1 -> {
        expect [] = ml_fields
        None
      }
      _ -> fail
    }
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [_nd, und_d, uc113_d, _sp, ap_d, stake_d, ..] = t_fields
  let expected_und_d: Data = expected_underlying
  expect und_d == expected_und_d
  // Fail closed on CIP-113 regulated underlying (`underlying_cip113 == None` = Constr 1 []).
  let Pair(uc_tag, uc_fields) = builtin.un_constr_data(uc113_d)
  expect uc_tag == 1 && uc_fields == []
  let Pair(ap_tag, ap_fields) = builtin.un_constr_data(ap_d)
  let max_valuation_age_ms_opt =
    when ap_tag is {
      0 -> {
        expect [] = ap_fields
        None
      }
      1 -> {
        expect [_vv_d, max_age_d, _max_dev_d, _adapters_d] = ap_fields
        Some(builtin.un_i_data(max_age_d))
      }
      _ -> fail
    }
  ProjectedVaultConfig {
    cfg_ver: builtin.un_i_data(ver_d),
    expected_state_addr_d: builtin.constr_data(
      0,
      [builtin.constr_data(1, [sg_d]), stake_d],
    ),
    managed_logic_opt,
    max_valuation_age_ms_opt,
  }
}

/// Find unique `1 (vault_id, "CONFIG")` strictly in `tx.reference_inputs` (PV10 mutual exclusion).
pub fn load_vault_config_ref(
  tx: Transaction,
  vault_id: PolicyId,
  expected_underlying: Asset,
) -> ProjectedVaultConfig {
  let has_cfg =
    fn(i: Input) {
      assets.quantity_of(i.output.value, vault_id, token_config) == 1
    }
  expect !list.any(tx.inputs, has_cfg)
  expect [cfg_in] = list.filter(tx.reference_inputs, has_cfg)
  project_vault_config(cfg_in, vault_id, expected_underlying)
}

/// Find unique `1 (vault_id, "CONFIG")` exclusively in `tx.reference_inputs` OR `tx.inputs`.
pub fn load_vault_config_exclusive(
  tx: Transaction,
  vault_id: PolicyId,
  expected_underlying: Asset,
) -> ProjectedVaultConfig {
  let has_cfg =
    fn(i: Input) {
      assets.quantity_of(i.output.value, vault_id, token_config) == 1
    }
  let cfg_in =
    when
      (list.filter(tx.reference_inputs, has_cfg), list.filter(tx.inputs, has_cfg))
    is {
      ([single], []) -> single
      ([], [single]) -> single
      _ -> fail
    }
  project_vault_config(cfg_in, vault_id, expected_underlying)
}

/// Decode `StateDatum` (Tag 1) and verify `vault_id`, `config_version`, `1 (vault_id, "STATE")`,
/// and `managed == Some(ms)` with `ms.liabilities == 0` and `ms.position_slots == []`.
/// Returns `idle_assets`.
pub fn decode_managed_state_empty_slots(
  out: Output,
  vault_id: PolicyId,
  expected_cfg_ver: Int,
  expected_state_addr_d: Data,
) -> Int {
  let actual_addr_d: Data = out.address
  expect actual_addr_d == expected_state_addr_d
  expect assets.quantity_of(out.value, vault_id, token_state) == 1
  expect InlineDatum(st_raw) = out.datum
  let Pair(st_tag, st_fields) = builtin.un_constr_data(st_raw)
  expect st_tag == 1
  expect [
    m_d, v_d, vid_d, cver_d, _seq, idle_d, _sup, _stor, _health, _pause, _fees,
    managed_d, _epoch,
  ] = st_fields
  expect
    builtin.un_b_data(m_d) == cvs_magic && builtin.un_i_data(v_d) == cvs_wire_version && builtin.un_b_data(
      vid_d,
    ) == vault_id && builtin.un_i_data(cver_d) == expected_cfg_ver
  let Pair(mo_tag, mo_fields) = builtin.un_constr_data(managed_d)
  expect mo_tag == 0
  expect [ms_d] = mo_fields
  let Pair(ms_tag, ms_fields) = builtin.un_constr_data(ms_d)
  expect ms_tag == 0
  expect [_nonce, _dep, liab_d, _an, _ad, slots_d] = ms_fields
  expect builtin.un_i_data(liab_d) == 0 && builtin.un_list_data(slots_d) == []
  let idle_assets = builtin.un_i_data(idle_d)
  expect valid_uqty(idle_assets)
  idle_assets
}
