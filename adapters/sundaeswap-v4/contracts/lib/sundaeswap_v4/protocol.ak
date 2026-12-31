/// SundaeSwap V4 wire-format codecs (`BasicOrder`, `Pool`, `PositionSlotDatum`),
/// orientation-safe single-band CLMM pricing math, asset helpers, validity-interval
/// normalization, and compact CVS-3 `ConfigDatum` projections.

use aiken/builtin
use aiken/collection/list
use aiken/crypto
use aiken/interval.{Finite, IntervalBound}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use sundaeswap_v4/types.{
  Ada, Asset, DecodedBasicOrder, NativeAsset, ProjectedVaultConfig, ScriptHash,
  SundaeV4Config, SundaeV4PoolConfig, SundaeV4SlotState, cip68_user_nft_prefix,
  cvs_magic, cvs_wire_version, dir_buy, dir_sell, posix_ms_max, token_config,
  uqty_max,
}

pub fn valid_hash28(b: ByteArray) -> Bool {
  bytearray.length(b) == 28
}

pub fn valid_hash32(b: ByteArray) -> Bool {
  bytearray.length(b) == 32
}

pub fn valid_asset_name(b: ByteArray) -> Bool {
  bytearray.length(b) <= 32
}

pub fn valid_uqty(n: Int) -> Bool {
  n >= 0 && n <= uqty_max
}

pub fn valid_posix_ms(t: Int) -> Bool {
  t >= 0 && t <= posix_ms_max
}

pub fn valid_asset(asset: Asset) -> Bool {
  when asset is {
    Ada -> True
    NativeAsset { policy, name } ->
      valid_hash28(policy) && valid_asset_name(name)
  }
}

pub fn min_int(a: Int, b: Int) -> Int {
  if a <= b {
    a
  } else {
    b
  }
}

/// Deterministic, globally unique 32-byte `slot_id` bound to the consumed `StateDatum` UTxO.
pub fn derive_slot_id(state_ref: OutputReference) -> ByteArray {
  crypto.blake2b_256(builtin.serialise_data(state_ref))
}

pub fn target_asset(policy: PolicyId, name: AssetName) -> Asset {
  NativeAsset { policy, name }
}

pub fn asset_quantity(val: Value, asset: Asset) -> Int {
  when asset is {
    Ada -> assets.lovelace_of(val)
    NativeAsset { policy, name } -> assets.quantity_of(val, policy, name)
  }
}

pub fn add_asset(val: Value, asset: Asset, delta: Int) -> Value {
  when asset is {
    Ada -> assets.add(val, #"", #"", delta)
    NativeAsset { policy, name } -> assets.add(val, policy, name, delta)
  }
}

/// Strip ADA and the market's underlying asset from a `Value` for Tier-1 receipt conservation.
pub fn without_underlying_and_ada(val: Value, underlying: Asset) -> Value {
  let no_ada = assets.without_lovelace(val)
  when underlying is {
    Ada -> no_ada
    NativeAsset { policy, name } ->
      assets.add(no_ada, policy, name, -assets.quantity_of(no_ada, policy, name))
  }
}

pub fn native_asset_d(policy: PolicyId, name: AssetName) -> Data {
  builtin.constr_data(1, [builtin.b_data(policy), builtin.b_data(name)])
}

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

/// Validate static `SundaeV4Config` invariants (parameter sanity & policy separation).
pub fn validate_adapter_config(config: SundaeV4Config, own_hash: ScriptHash) -> Bool {
  let target = target_asset(config.target_policy, config.target_name)
  let underlying_distinct_from_own =
    when config.underlying is {
      Ada -> True
      NativeAsset { policy, .. } -> policy != own_hash
    }
  valid_asset(config.underlying) && underlying_distinct_from_own && valid_hash28(
    config.target_policy,
  ) && valid_asset_name(config.target_name) && config.underlying != target && valid_hash28(
    config.order_script,
  ) && valid_hash28(config.basic_order_script) && valid_hash28(
    config.fee_constraint_script,
  ) && config.basic_order_script != config.fee_constraint_script && config.order_script != own_hash && config.target_policy != own_hash && valid_hash32(
    config.basic_order_config_name,
  ) && config.max_scooper_fee >= 0 && config.min_order_deposit > 0 && config.max_order_lifetime_ms > 0
}

/// Validate static `SundaeV4PoolConfig` invariants (parameter sanity & policy separation).
pub fn validate_pool_config(config: SundaeV4PoolConfig) -> Bool {
  let target = target_asset(config.target_policy, config.target_name)
  let underlying_distinct =
    when config.underlying is {
      Ada -> True
      NativeAsset { policy, .. } ->
        policy != config.adapter_hash && policy != config.pool_policy
    }
  valid_asset(config.underlying) && underlying_distinct && valid_hash28(
    config.pool_script,
  ) && valid_hash28(config.pool_policy) && valid_hash28(config.pool_id) && valid_hash28(
    config.target_policy,
  ) && valid_asset_name(config.target_name) && config.underlying != target && valid_hash28(
    config.band_module,
  ) && valid_hash28(config.fee_module) && valid_hash28(config.fairness_module) && valid_hash32(
    config.band_config_hash,
  ) && valid_hash32(config.fee_config_hash) && config.band_lo > 0 && config.band_hi > config.band_lo && config.band_scale > 0 && config.fee_bps >= 0 && config.fee_bps < 10_000 && config.max_quote_window_ms > 0 && valid_hash28(
    config.order_script,
  ) && valid_hash28(config.adapter_hash) && config.order_script != config.adapter_hash && config.target_policy != config.adapter_hash && config.pool_policy != config.target_policy && config.pool_policy != config.adapter_hash
}

/// Encode a SundaeSwap V4 `Token` (`Constr 0 [policy, name]`).
pub fn encode_sundae_token(asset: Asset) -> Data {
  when asset is {
    Ada -> builtin.constr_data(0, [builtin.b_data(#""), builtin.b_data(#"")])
    NativeAsset { policy, name } ->
      builtin.constr_data(0, [builtin.b_data(policy), builtin.b_data(name)])
  }
}

/// Decode a SundaeSwap V4 `Token` (`Constr 0 [policy, name]`) to CVS `Asset`.
pub fn decode_sundae_token(raw: Data) -> Asset {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 0
  expect [pol_d, name_d] = fields
  let pol = builtin.un_b_data(pol_d)
  let name = builtin.un_b_data(name_d)
  if pol == #"" && name == #"" {
    Ada
  } else {
    expect valid_hash28(pol) && valid_asset_name(name)
    NativeAsset { policy: pol, name }
  }
}

/// Encode normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5 / `#6.126`) carrying `SundaeV4SlotState`.
pub fn encode_position_slot_datum(
  vault_id: PolicyId,
  slot_id: ByteArray,
  adapter_hash: ScriptHash,
  slot_state: SundaeV4SlotState,
) -> Data {
  let state_d: Data = slot_state
  builtin.constr_data(
    5,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.b_data(vault_id),
      builtin.b_data(slot_id),
      builtin.b_data(adapter_hash),
      state_d,
    ],
  )
}

/// Decode normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5 / `#6.126`).
pub fn decode_position_slot_datum(
  raw: Data,
) -> (PolicyId, ByteArray, ScriptHash, SundaeV4SlotState) {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 5
  expect [m_d, v_d, vid_d, sid_d, ah_d, st_d] = fields
  expect
    builtin.un_b_data(m_d) == cvs_magic && builtin.un_i_data(v_d) == cvs_wire_version
  let vault_id = builtin.un_b_data(vid_d)
  let slot_id = builtin.un_b_data(sid_d)
  let adapter_hash = builtin.un_b_data(ah_d)
  expect
    valid_hash28(vault_id) && valid_hash32(slot_id) && valid_hash28(
      adapter_hash,
    )
  expect slot_state: SundaeV4SlotState = st_d
  expect
    (slot_state.direction == dir_buy || slot_state.direction == dir_sell) && slot_state.offered_qty > 0 && valid_uqty(
      slot_state.offered_qty,
    ) && slot_state.min_out_qty > 0 && valid_uqty(slot_state.min_out_qty) && slot_state.order_deposit > 0 && slot_state.scooper_fee >= 0 && valid_posix_ms(
      slot_state.deadline_posix_ms,
    )
  (vault_id, slot_id, adapter_hash, slot_state)
}

/// Build the canonical SundaeSwap V4 `BasicOrder` PlutusData matching Preview `order.spend` & `basic_order.withdraw`.
pub fn build_basic_order_data(
  config: SundaeV4Config,
  own_hash: ScriptHash,
  vault_id: PolicyId,
  slot_id: ByteArray,
  slot_state: SundaeV4SlotState,
) -> Data {
  let (offered_asset, min_out_asset) =
    if slot_state.direction == dir_buy {
      (config.underlying, target_asset(config.target_policy, config.target_name))
    } else {
      (target_asset(config.target_policy, config.target_name), config.underlying)
    }
  let owner_d = builtin.constr_data(6, [builtin.b_data(own_hash)])
  let dest_addr: Data =
    Address { payment_credential: Script(own_hash), stake_credential: None }
  let receipt_d =
    encode_position_slot_datum(vault_id, slot_id, own_hash, slot_state)
  let destination_d =
    builtin.constr_data(0, [dest_addr, builtin.constr_data(0, [receipt_d])])
  let offered_list_d =
    builtin.list_data(
      [
        builtin.list_data(
          [
            encode_sundae_token(offered_asset),
            builtin.i_data(slot_state.offered_qty),
          ],
        ),
      ],
    )
  let minimum_list_d =
    builtin.list_data(
      [
        builtin.list_data(
          [
            encode_sundae_token(min_out_asset),
            builtin.i_data(slot_state.min_out_qty),
          ],
        ),
      ],
    )
  let swap_constraint_d =
    builtin.constr_data(2, [offered_list_d, minimum_list_d])
  let unit_d = builtin.constr_data(0, [])
  let constraints_d =
    builtin.list_data(
      [
        builtin.list_data(
          [builtin.b_data(config.basic_order_script), swap_constraint_d],
        ),
        builtin.list_data([builtin.b_data(config.fee_constraint_script), unit_d]),
      ],
    )
  builtin.constr_data(
    0,
    [
      owner_d,
      destination_d,
      builtin.i_data(slot_state.scooper_fee),
      builtin.i_data(slot_state.scooper_fee),
      builtin.b_data(config.basic_order_config_name),
      constraints_d,
      unit_d,
    ],
  )
}

/// Decode a SundaeSwap V4 `BasicOrder` inline datum carrying a CVS-3 `PositionSlotDatum` destination.
pub fn decode_basic_order(raw: Data) -> DecodedBasicOrder {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 0
  expect [
    owner_d,
    dest_d,
    fee_d,
    max_fee_d,
    _cfg_name_d,
    constraints_d,
    ext_d,
  ] = fields
  let Pair(ow_tag, ow_fields) = builtin.un_constr_data(owner_d)
  expect ow_tag == 6
  expect [ow_hash_d] = ow_fields
  let owner_script = builtin.un_b_data(ow_hash_d)
  expect valid_hash28(owner_script)
  let Pair(dt_tag, dt_fields) = builtin.un_constr_data(dest_d)
  expect dt_tag == 0
  expect [dest_addr_d, opt_datum_d] = dt_fields
  expect dest_addr: Address = dest_addr_d
  expect Address { payment_credential: Script(dest_script), stake_credential: None } =
    dest_addr
  let Pair(od_tag, od_fields) = builtin.un_constr_data(opt_datum_d)
  expect od_tag == 0
  expect [slot_datum_d] = od_fields
  let (vault_id, slot_id, adapter_hash, slot_state) =
    decode_position_slot_datum(slot_datum_d)
  let fee = builtin.un_i_data(fee_d)
  let max_fee = builtin.un_i_data(max_fee_d)
  expect fee >= 0 && fee == max_fee && fee == slot_state.scooper_fee
  let constraints = builtin.un_list_data(constraints_d)
  expect [basic_entry_d, fee_entry_d] = constraints
  expect [basic_hash_d, basic_data_d] = builtin.un_list_data(basic_entry_d)
  expect [fee_hash_d, fee_data_d] = builtin.un_list_data(fee_entry_d)
  expect
    valid_hash28(builtin.un_b_data(basic_hash_d)) && valid_hash28(
      builtin.un_b_data(fee_hash_d),
    )
  expect fee_data_d == builtin.constr_data(0, [])
  expect ext_d == builtin.constr_data(0, [])
  let Pair(bd_tag, bd_fields) = builtin.un_constr_data(basic_data_d)
  expect bd_tag == 2
  expect [off_list_d, min_list_d] = bd_fields
  expect [off_pair_d] = builtin.un_list_data(off_list_d)
  expect [off_tok_d, off_qty_d] = builtin.un_list_data(off_pair_d)
  expect [min_pair_d] = builtin.un_list_data(min_list_d)
  expect [min_tok_d, min_qty_d] = builtin.un_list_data(min_pair_d)
  let offered_asset = decode_sundae_token(off_tok_d)
  let offered_qty = builtin.un_i_data(off_qty_d)
  let min_out_asset = decode_sundae_token(min_tok_d)
  let min_out_qty = builtin.un_i_data(min_qty_d)
  expect
    offered_qty == slot_state.offered_qty && min_out_qty == slot_state.min_out_qty
  DecodedBasicOrder {
    owner_script,
    dest_script,
    vault_id,
    slot_id,
    adapter_hash,
    slot_state,
    fee,
    offered_asset,
    offered_qty,
    min_out_asset,
    min_out_qty,
  }
}

/// Compute exact expected `Value` for a SundaeSwap V4 `BasicOrder` UTxO.
pub fn expected_order_value(
  own_hash: ScriptHash,
  slot_id: ByteArray,
  offered_asset: Asset,
  offered_qty: Int,
  order_deposit: Int,
  scooper_fee: Int,
) -> Value {
  assets.from_lovelace(order_deposit + scooper_fee)
    |> add_asset(offered_asset, offered_qty)
    |> assets.add(own_hash, slot_id, 1)
}

/// Single-band SundaeSwap V4 concentrated-liquidity invariant in canonical pool order `(a = res0, b = res1)`.
/// Evaluates the SundaeSwap V4 concentrated-liquidity curve: `(a * hi + k * scale) * (b * scale + k * lo) - k^2 * hi * scale`.
pub fn clmm_invariant(
  a: Int,
  b: Int,
  k: Int,
  lo: Int,
  hi: Int,
  scale: Int,
) -> Int {
  ( a * hi + k * scale ) * ( b * scale + k * lo ) - k * k * hi * scale
}

/// Verify `(a, b, k)` is the exact positive integer floor-root of `clmm_invariant` in canonical pool order.
pub fn verify_clmm_counter(
  a: Int,
  b: Int,
  k: Int,
  lo: Int,
  hi: Int,
  scale: Int,
) -> Bool {
  a > 0 && b > 0 && k > 0 && valid_uqty(a) && valid_uqty(b) && valid_uqty(k) && clmm_invariant(
    a,
    b,
    k,
    lo,
    hi,
    scale,
  ) >= 0 && clmm_invariant(a, b, k + 1, lo, hi, scale) < 0
}

/// Deduct ceiling-rounded protocol+LP fee in bps: `net = qty - ceil(qty * fee_bps / 10_000)`.
pub fn apply_fee_ceil(qty: Int, fee_bps: Int) -> Int {
  let fee = ( qty * fee_bps + 9_999 ) / 10_000
  qty - fee
}

/// Exact single-band CLMM quote selling `qty` of `balances[1]` (`b`) for `balances[0]` (`a`).
/// When `cap_to_reserve` is `True` (PortfolioNAV liquidation), caps proceeds at physical reserve `a`
/// instead of crashing near/beyond the band boundary; when `False` (AssetPrice), strictly requires `proceeds <= a`.
pub fn clmm_quote_b_to_a(
  a: Int,
  b: Int,
  k: Int,
  qty: Int,
  lo: Int,
  hi: Int,
  scale: Int,
  fee_bps: Int,
  cap_to_reserve: Bool,
) -> Int {
  if qty == 0 {
    0
  } else {
    expect qty > 0 && ( cap_to_reserve || valid_uqty(qty) )
    let net = apply_fee_ceil(qty, fee_bps)
    if net <= 0 {
      0
    } else {
      let proceeds =
        ( a * hi + k * scale ) * net * scale / (
          ( b * scale + k * lo + net * scale ) * hi
        )
      expect proceeds >= 0
      if cap_to_reserve {
        min_int(proceeds, a)
      } else {
        expect proceeds <= a
        proceeds
      }
    }
  }
}

/// Exact single-band CLMM quote selling `qty` of `balances[0]` (`a`) for `balances[1]` (`b`).
pub fn clmm_quote_a_to_b(
  a: Int,
  b: Int,
  k: Int,
  qty: Int,
  lo: Int,
  hi: Int,
  scale: Int,
  fee_bps: Int,
  cap_to_reserve: Bool,
) -> Int {
  if qty == 0 {
    0
  } else {
    expect qty > 0 && ( cap_to_reserve || valid_uqty(qty) )
    let net = apply_fee_ceil(qty, fee_bps)
    if net <= 0 {
      0
    } else {
      let proceeds =
        ( b * scale + k * lo ) * net * hi / (
          ( a * hi + k * scale + net * hi ) * scale
        )
      expect proceeds >= 0
      if cap_to_reserve {
        min_int(proceeds, b)
      } else {
        expect proceeds <= b
        proceeds
      }
    }
  }
}

/// Orientation-safe quote converting `qty` of `target_asset` -> `underlying`.
pub fn clmm_quote_target_to_underlying(
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  qty: Int,
  lo: Int,
  hi: Int,
  scale: Int,
  fee_bps: Int,
  cap_to_reserve: Bool,
) -> Int {
  if underlying_is_tok0 {
    clmm_quote_b_to_a(res0, res1, k, qty, lo, hi, scale, fee_bps, cap_to_reserve)
  } else {
    clmm_quote_a_to_b(res0, res1, k, qty, lo, hi, scale, fee_bps, cap_to_reserve)
  }
}

/// Orientation-safe quote converting `qty` of `underlying` -> `target_asset`.
pub fn clmm_quote_underlying_to_target(
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  qty: Int,
  lo: Int,
  hi: Int,
  scale: Int,
  fee_bps: Int,
  cap_to_reserve: Bool,
) -> Int {
  if underlying_is_tok0 {
    clmm_quote_a_to_b(res0, res1, k, qty, lo, hi, scale, fee_bps, cap_to_reserve)
  } else {
    clmm_quote_b_to_a(res0, res1, k, qty, lo, hi, scale, fee_bps, cap_to_reserve)
  }
}

/// Authenticate a SundaeSwap V4 CLMM `Pool` UTxO in `tx.reference_inputs`.
/// Returns `(res0, res1, underlying_is_tok0)` keeping `(res0, res1)` in **canonical `Pool.balances` order**
/// so the asymmetric CLMM invariant `(res0, res1, k, lo, hi, scale)` is always evaluated on the exact curve.
pub fn load_pool_reserves(
  tx: Transaction,
  config: SundaeV4PoolConfig,
  pool_ref: OutputReference,
) -> (Int, Int, Bool) {
  let pool_nft_name = bytearray.concat(cip68_user_nft_prefix, config.pool_id)
  expect [pool_in] =
    list.filter(
      tx.reference_inputs,
      fn(i) {
        assets.quantity_of(i.output.value, config.pool_policy, pool_nft_name) != 0
      },
    )
  expect
    pool_in.output_reference == pool_ref && assets.quantity_of(
      pool_in.output.value,
      config.pool_policy,
      pool_nft_name,
    ) == 1
  let o = pool_in.output
  expect o.address.payment_credential == Script(config.pool_script)
  expect InlineDatum(raw) = o.datum
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 0
  expect [
    balances_d,
    _total_lp_d,
    _circ_lp_d,
    _preminted_lp_d,
    id_d,
    actions_d,
    modules_d,
    min_ada_d,
    _ext_d,
  ] = fields
  expect builtin.un_b_data(id_d) == config.pool_id
  // Verify Action 100 (Swap) is enabled with the exact pinned module list.
  let actions = builtin.un_list_data(actions_d)
  expect [swap_act_d] =
    list.filter(
      actions,
      fn(a_d) {
        let Pair(at, af) = builtin.un_constr_data(a_d)
        if at == 0 {
          expect [tag_d, ..] = af
          builtin.un_i_data(tag_d) == 100
        } else {
          False
        }
      },
    )
  let Pair(sa_tag, sa_fields) = builtin.un_constr_data(swap_act_d)
  expect sa_tag == 0
  expect [_act100_d, enabled_d, mod_list_d] = sa_fields
  expect enabled_d == builtin.constr_data(1, [])
  let mods =
    list.map(builtin.un_list_data(mod_list_d), fn(m) { builtin.un_b_data(m) })
  expect
    mods == [config.band_module, config.fee_module, config.fairness_module]
  // Verify BOTH `band_module` AND `fee_module` commitment hashes match pinned config hashes.
  let pool_modules = builtin.un_list_data(modules_d)
  expect [band_entry_d] =
    list.filter(
      pool_modules,
      fn(item_d) {
        expect [mh_d, _cm_d] = builtin.un_list_data(item_d)
        builtin.un_b_data(mh_d) == config.band_module
      },
    )
  expect [_bm_d, band_commit_d] = builtin.un_list_data(band_entry_d)
  expect builtin.un_b_data(band_commit_d) == config.band_config_hash
  expect [fee_entry_d] =
    list.filter(
      pool_modules,
      fn(item_d) {
        expect [mh_d, _cm_d] = builtin.un_list_data(item_d)
        builtin.un_b_data(mh_d) == config.fee_module
      },
    )
  expect [_fm_d, fee_commit_d] = builtin.un_list_data(fee_entry_d)
  expect builtin.un_b_data(fee_commit_d) == config.fee_config_hash
  // Extract reserves preserving canonical `(res0, res1)` order and recording orientation.
  let balances = builtin.un_list_data(balances_d)
  expect [b0_d, b1_d] = balances
  expect [t0_d, q0_d] = builtin.un_list_data(b0_d)
  expect [t1_d, q1_d] = builtin.un_list_data(b1_d)
  let tok0 = decode_sundae_token(t0_d)
  let qty0 = builtin.un_i_data(q0_d)
  let tok1 = decode_sundae_token(t1_d)
  let qty1 = builtin.un_i_data(q1_d)
  let target = target_asset(config.target_policy, config.target_name)
  let (underlying_is_tok0, res_u, res_t) =
    if tok0 == config.underlying && tok1 == target {
      (True, qty0, qty1)
    } else if tok0 == target && tok1 == config.underlying {
      (False, qty1, qty0)
    } else {
      fail
    }
  let min_ada = builtin.un_i_data(min_ada_d)
  expect min_ada >= 0 && qty0 > 0 && qty1 > 0
  let expected_u_phys =
    when config.underlying is {
      Ada -> res_u + min_ada
      NativeAsset { .. } -> res_u
    }
  expect asset_quantity(o.value, config.underlying) >= expected_u_phys
  expect
    assets.quantity_of(o.value, config.target_policy, config.target_name) >= res_t
  expect
    when config.underlying is {
      Ada -> True
      NativeAsset { .. } -> assets.lovelace_of(o.value) >= min_ada
    }
  (qty0, qty1, underlying_is_tok0)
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
  let config_guard = builtin.un_b_data(cg_d)
  expect
    valid_hash28(config_guard) && cfg_in.output.address.payment_credential == Script(
      config_guard,
    )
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
        let max_age = builtin.un_i_data(max_age_d)
        expect max_age > 0
        Some(max_age)
      }
      _ -> fail
    }
  let state_guard = builtin.un_b_data(sg_d)
  expect valid_hash28(state_guard)
  let expected_state_addr_d =
    builtin.constr_data(0, [builtin.constr_data(1, [sg_d]), stake_d])
  ProjectedVaultConfig {
    cfg_ver: builtin.un_i_data(ver_d),
    expected_state_addr_d,
    managed_logic_opt,
    max_valuation_age_ms_opt,
  }
}

/// Locate the unique authenticated CVS-3 `ConfigDatum` exclusively in `tx.reference_inputs`.
pub fn load_vault_config_ref(
  tx: Transaction,
  vault_id: PolicyId,
  expected_underlying: Asset,
) -> ProjectedVaultConfig {
  let has_cfg =
    fn(i: Input) {
      assets.quantity_of(i.output.value, vault_id, token_config) != 0
    }
  expect ([], [cfg_in]) =
    (list.filter(tx.inputs, has_cfg), list.filter(tx.reference_inputs, has_cfg))
  expect assets.quantity_of(cfg_in.output.value, vault_id, token_config) == 1
  project_vault_config(cfg_in, vault_id, expected_underlying)
}

/// Locate the unique authenticated CVS-3 `ConfigDatum` exclusively in `tx.reference_inputs` OR `tx.inputs`.
pub fn load_vault_config_any(
  tx: Transaction,
  vault_id: PolicyId,
  expected_underlying: Asset,
) -> ProjectedVaultConfig {
  let has_cfg =
    fn(i: Input) {
      assets.quantity_of(i.output.value, vault_id, token_config) != 0
    }
  let cfg_in =
    when
      (
        list.filter(tx.inputs, has_cfg),
        list.filter(tx.reference_inputs, has_cfg),
      )
    is {
      ([single], []) -> single
      ([], [single]) -> single
      _ -> fail
    }
  expect assets.quantity_of(cfg_in.output.value, vault_id, token_config) == 1
  project_vault_config(cfg_in, vault_id, expected_underlying)
}
