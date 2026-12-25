/// Comprehensive Aiken unit tests for the isolated SundaeSwap V4 Tier-2 `PositionSlot`
/// reference adapter (`sundaeswap_v4_adapter.ak`) and Mode 1 CLMM valuation provider
/// (`sundaeswap_v4_valuation.ak`), covering Round-1 remediations C-1, C-2, C-3, H-1, M-1, M-2, L-1..L-3.

use aiken/builtin
use aiken/interval.{Finite, Interval, IntervalBound}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  Withdraw, placeholder,
}
use sundaeswap_v4/protocol
use sundaeswap_v4/types.{
  Ada, Asset, NativeAsset, ScriptHash, SundaeV4AdapterRedeemer, SundaeV4Config,
  SundaeV4PoolConfig, SundaeV4SlotState, SundaeV4ValuationEvidence,
  cip68_user_nft_prefix, cvs_magic, cvs_wire_version, dir_buy, dir_sell,
  token_config, token_state, uqty_max,
}
use sundaeswap_v4_adapter
use sundaeswap_v4_valuation

// Real Preview SundaeSwap V4 ADA/USDr constants from `v4-usdr-preview.json`.
const preview_pool_script: ScriptHash =
  #"f577d24cfa393efdb85482554acbdd5082f99acba9c17eab916cf87a"

const preview_pool_policy: PolicyId =
  #"b8a18e251b3e5078c04203f1a9af52408064c5d3a4256cfcfe3f67dd"

const preview_pool_id: ByteArray =
  #"edf8c9ca83ca65110a1be6050e552685fe21f71a6637c3d3e2dd0a17"

const preview_usdr_policy: PolicyId =
  #"45df5f274b8950b512b08d10656864958659c4ecf3ffad092ef63024"

const preview_usdr_name: AssetName = #"55534472"

const preview_order_script: ScriptHash =
  #"8a7ecdafb3605ddf761751b391c20482b7ef42ca01575d135d484c2b"

const preview_basic_order: ScriptHash =
  #"4859acf5f46a50f383d16323a3c7eacf502ba732aa8874a7d3b7783e"

const preview_fee_constraint: ScriptHash =
  #"d7d1c09deb8bc8e15baae7895e57e86ab6d0cb10e2faaa6d96cd691b"

const preview_basic_cfg_name: ByteArray =
  #"0056667008c14652ef9039690587c17fa70546e3ccd62ec63ec750cfd72969ab"

const preview_band_module: ScriptHash =
  #"1ecfe94638a3c110140b2f2d71bb69077c7ebc832ca5e78dc69185f9"

const preview_fee_module: ScriptHash =
  #"3476acd8250d1e0b9e83e6fc02e99d3355ff3c4184783cb9f529c4a4"

const preview_fairness_module: ScriptHash =
  #"6249a5a912a76d63f9b7de33eb22d80b22cb61b42b15881aeeebc691"

const preview_band_hash: ByteArray =
  #"f27c287ad66542b0245da1ced4085f0edfe3a841a2a2b4c3ed56b9268863f30f"

const preview_fee_hash: ByteArray =
  #"eb6bb8b0bf94e9d1bfa3870659f3082e15e247eaf9b3eb586d4492285d33d55f"

const preview_lo: Int = 62_944_419_927_425

const preview_hi: Int = 281_496_003_524_029

const preview_scale: Int = 100_000_000_000_000

const preview_res_ada: Int = 5_009_999_999

const preview_res_usdr: Int = 16_377_328_621

const preview_counter: Int = 17_570_157_132

const test_vault_id: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

const test_state_guard: ScriptHash =
  #"22222222222222222222222222222222222222222222222222222222"

const test_config_guard: ScriptHash =
  #"33333333333333333333333333333333333333333333333333333333"

const test_managed_logic: ScriptHash =
  #"44444444444444444444444444444444444444444444444444444444"

const test_decoy_managed_logic: ScriptHash =
  #"99999999999999999999999999999999999999999999999999999999"

const test_adapter_hash: ScriptHash =
  #"55555555555555555555555555555555555555555555555555555555"

const test_valuation_hash: ScriptHash =
  #"66666666666666666666666666666666666666666666666666666666"

const test_other_policy: PolicyId =
  #"77777777777777777777777777777777777777777777777777777777"

const test_usdm_policy: PolicyId =
  #"c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad"

const test_usdm_name: AssetName = #"5553444d"

const test_state_ref: OutputReference =
  OutputReference {
    transaction_id: #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    output_index: 0,
  }

const test_cfg_ref: OutputReference =
  OutputReference {
    transaction_id: #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    output_index: 0,
  }

const test_pool_ref: OutputReference =
  OutputReference {
    transaction_id: #"c2f8b1cb75e9cf691d35906f74dde09886c810900788f29fb5c9d3dfa8392431",
    output_index: 0,
  }

const test_source_ref: OutputReference =
  OutputReference {
    transaction_id: #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    output_index: 1,
  }

fn ada_config() -> SundaeV4Config {
  SundaeV4Config {
    underlying: Ada,
    target_policy: preview_usdr_policy,
    target_name: preview_usdr_name,
    order_script: preview_order_script,
    basic_order_script: preview_basic_order,
    fee_constraint_script: preview_fee_constraint,
    basic_order_config_name: preview_basic_cfg_name,
    max_scooper_fee: 1_280_000,
    min_order_deposit: 2_000_000,
    max_order_lifetime_ms: 86_400_000,
  }
}

fn preview_pool_config() -> SundaeV4PoolConfig {
  SundaeV4PoolConfig {
    pool_script: preview_pool_script,
    pool_policy: preview_pool_policy,
    pool_id: preview_pool_id,
    underlying: Ada,
    target_policy: preview_usdr_policy,
    target_name: preview_usdr_name,
    band_module: preview_band_module,
    fee_module: preview_fee_module,
    fairness_module: preview_fairness_module,
    band_config_hash: preview_band_hash,
    fee_config_hash: preview_fee_hash,
    band_lo: preview_lo,
    band_hi: preview_hi,
    band_scale: preview_scale,
    fee_bps: 100,
    max_quote_window_ms: 300_000,
    order_script: preview_order_script,
    adapter_hash: test_adapter_hash,
  }
}

fn state_addr() -> Address {
  Address { payment_credential: Script(test_state_guard), stake_credential: None }
}

fn script_addr(h: ScriptHash) -> Address {
  Address { payment_credential: Script(h), stake_credential: None }
}

fn finite_window(lower: Int, upper: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lower), is_inclusive: True },
    upper_bound: IntervalBound { bound_type: Finite(upper), is_inclusive: False },
  }
}

fn mk_config_input(
  underlying: Asset,
  managed_logic: ScriptHash,
  max_val_age: Int,
) -> Input {
  let und_d: Data = underlying
  let none_d = builtin.constr_data(1, [])
  let ap_d =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_valuation_hash),
        builtin.i_data(max_val_age),
        builtin.i_data(5_000),
        builtin.list_data([builtin.b_data(test_adapter_hash)]),
      ],
    )
  let terms_d =
    builtin.constr_data(
      0,
      [builtin.i_data(0), und_d, none_d, builtin.b_data(test_vault_id), ap_d, none_d],
    )
  let ml_opt_d = builtin.constr_data(0, [builtin.b_data(managed_logic)])
  let z = builtin.b_data(#"00000000000000000000000000000000000000000000000000000000")
  let mods_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(test_state_guard),
        z,
        z,
        builtin.b_data(test_config_guard),
        z,
        z,
        z,
        z,
        z,
        ml_opt_d,
      ],
    )
  let cfg_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(cvs_magic),
        builtin.i_data(cvs_wire_version),
        builtin.b_data(test_vault_id),
        z,
        builtin.i_data(0),
        builtin.i_data(1),
        terms_d,
        mods_d,
      ],
    )
  Input {
    output_reference: test_cfg_ref,
    output: Output {
      address: script_addr(test_config_guard),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_vault_id, token_config, 1),
      datum: InlineDatum(cfg_d),
      reference_script: None,
    },
  }
}

fn mk_position_slot_d(
  slot_id: ByteArray,
  adapter_hash: ScriptHash,
  deployed_principal: Int,
  deadline: Int,
) -> Data {
  builtin.constr_data(
    0,
    [
      builtin.b_data(slot_id),
      builtin.b_data(adapter_hash),
      builtin.i_data(deployed_principal),
      builtin.constr_data(0, [builtin.i_data(deadline)]),
    ],
  )
}

fn mk_state_datum_d(idle_assets: Int, slots: List<Data>) -> Data {
  let ms_d =
    builtin.constr_data(
      0,
      [
        builtin.i_data(1),
        builtin.i_data(0),
        builtin.i_data(0),
        builtin.i_data(1_000),
        builtin.i_data(1_000),
        builtin.list_data(slots),
      ],
    )
  let none_d = builtin.constr_data(1, [])
  builtin.constr_data(
    1,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.b_data(test_vault_id),
      builtin.i_data(1),
      builtin.i_data(2),
      builtin.i_data(idle_assets),
      builtin.i_data(100_000_000),
      builtin.i_data(3_000_000),
      builtin.constr_data(0, []),
      none_d,
      none_d,
      builtin.constr_data(0, [ms_d]),
      none_d,
    ],
  )
}

fn mk_state_input(val: Value, datum_d: Data) -> Input {
  Input {
    output_reference: test_state_ref,
    output: Output {
      address: state_addr(),
      value: val,
      datum: InlineDatum(datum_d),
      reference_script: None,
    },
  }
}

fn mk_ml_redeemer_d(action_d: Data) -> Data {
  let sref_d: Data = test_state_ref
  builtin.constr_data(
    0,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.b_data(test_vault_id),
      sref_d,
      builtin.i_data(0),
      action_d,
    ],
  )
}

fn mk_pool_ref_input_generic(
  tok0: Asset,
  qty0: Int,
  tok1: Asset,
  qty1: Int,
  fee_hash: ByteArray,
) -> Input {
  let balances_d =
    builtin.list_data(
      [
        builtin.list_data([protocol.encode_sundae_token(tok0), builtin.i_data(qty0)]),
        builtin.list_data([protocol.encode_sundae_token(tok1), builtin.i_data(qty1)]),
      ],
    )
  let actions_d =
    builtin.list_data(
      [
        builtin.constr_data(
          0,
          [
            builtin.i_data(100),
            builtin.constr_data(1, []),
            builtin.list_data(
              [
                builtin.b_data(preview_band_module),
                builtin.b_data(preview_fee_module),
                builtin.b_data(preview_fairness_module),
              ],
            ),
          ],
        ),
      ],
    )
  let modules_d =
    builtin.list_data(
      [
        builtin.list_data(
          [
            builtin.b_data(preview_band_module),
            builtin.b_data(preview_band_hash),
          ],
        ),
        builtin.list_data(
          [builtin.b_data(preview_fee_module), builtin.b_data(fee_hash)],
        ),
      ],
    )
  let pool_d =
    builtin.constr_data(
      0,
      [
        balances_d,
        builtin.i_data(17_570_082_212),
        builtin.i_data(17_570_007_295),
        builtin.i_data(17_570_007_295),
        builtin.b_data(preview_pool_id),
        actions_d,
        modules_d,
        builtin.i_data(5_000_000),
        builtin.constr_data(0, []),
      ],
    )
  let pool_nft = bytearray.concat(cip68_user_nft_prefix, preview_pool_id)
  let val =
    assets.from_lovelace(5_000_000)
      |> protocol.add_asset(tok0, qty0)
      |> protocol.add_asset(tok1, qty1)
      |> assets.add(preview_pool_policy, pool_nft, 1)
  Input {
    output_reference: test_pool_ref,
    output: Output {
      address: script_addr(preview_pool_script),
      value: val,
      datum: InlineDatum(pool_d),
      reference_script: None,
    },
  }
}

fn mk_pool_ref_input(res_ada: Int, res_usdr: Int) -> Input {
  mk_pool_ref_input_generic(
    Ada,
    res_ada,
    NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
    res_usdr,
    preview_fee_hash,
  )
}

// =========================================================================
// 1. Preview CLMM Math, Orientation (C-1), and Codec Parity Tests
// =========================================================================

test preview_clmm_quote_matches_fixture() {
  expect
    protocol.verify_clmm_counter(
      preview_res_ada,
      preview_res_usdr,
      preview_counter,
      preview_lo,
      preview_hi,
      preview_scale,
    )
  let lovelace_out =
    protocol.clmm_quote_target_to_underlying(
      preview_res_ada,
      preview_res_usdr,
      True,
      preview_counter,
      24_162_192,
      preview_lo,
      preview_hi,
      preview_scale,
      100,
      False,
    )
  lovelace_out == 9_801_185
}

/// C-1 regression: when `underlying` is `balances[1]` (USDM) and `target` is `balances[0]` (USDr),
/// `load_pool_reserves` preserves canonical `(res0, res1)` order and `clmm_quote_target_to_underlying`
/// uses `a_to_b` (not `b_to_a`), avoiding the 46% curve inversion bug!
test reversed_pool_orientation_native_underlying_prices_exact_curve() {
  let tok0 = NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name }
  let tok1 = NativeAsset { policy: test_usdm_policy, name: test_usdm_name }
  let rev_cfg =
    SundaeV4PoolConfig {
      ..preview_pool_config(),
      underlying: tok1,
      target_policy: preview_usdr_policy,
      target_name: preview_usdr_name,
    }
  let pool_in =
    mk_pool_ref_input_generic(
      tok0,
      preview_res_ada,
      tok1,
      preview_res_usdr,
      preview_fee_hash,
    )
  let expected_usdm =
    protocol.clmm_quote_a_to_b(
      preview_res_ada,
      preview_res_usdr,
      preview_counter,
      10_000_000,
      preview_lo,
      preview_hi,
      preview_scale,
      100,
      True,
    )
  // Verify exact curve direction differs markedly from inverted curve.
  expect expected_usdm > 20_000_000
  let st_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(test_vault_id, token_state, 1)
      |> assets.add(test_usdm_policy, test_usdm_name, 50_000_000)
      |> assets.add(preview_usdr_policy, preview_usdr_name, 10_000_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(50_000_000, []))],
      reference_inputs: [
        mk_config_input(tok1, test_managed_logic, 300_000),
        pool_in,
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  let sref_d: Data = test_state_ref
  let und_d: Data = tok1
  let gross = 50_000_000 + expected_usdm
  let claim =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_vault_id),
        und_d,
        builtin.constr_data(0, [sref_d]),
        builtin.constr_data(
          0,
          [builtin.i_data(1_000_000), builtin.i_data(1_100_000)],
        ),
        builtin.i_data(gross),
        builtin.i_data(0),
        builtin.i_data(gross),
      ],
    )
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    rev_cfg,
    mk_envelope_d([claim]),
    Script(test_valuation_hash),
    tx,
  )
}

test preview_basic_order_roundtrip() {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let raw =
    protocol.build_basic_order_data(
      cfg,
      test_adapter_hash,
      test_vault_id,
      sid,
      st,
    )
  let decoded = protocol.decode_basic_order(raw)
  decoded.owner_script == test_adapter_hash && decoded.dest_script == test_adapter_hash && decoded.vault_id == test_vault_id && decoded.slot_id == sid && decoded.slot_state == st && decoded.offered_asset == Ada && decoded.min_out_asset == NativeAsset {
    policy: preview_usdr_policy,
    name: preview_usdr_name,
  }
}

// =========================================================================
// 2. Adapter Positive Lifecycle Tests (All Flows incl. C-2 & C-3)
// =========================================================================

test adapter_buy_hop1_allocate_passes() {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let slot_d = mk_position_slot_d(sid, test_adapter_hash, 10_000_000, 1_060_000)
  let act_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(10_000_000),
        builtin.constr_data(0, [slot_d]),
        builtin.i_data(1),
        builtin.i_data(0),
      ],
    )
  let st_in_val =
    assets.from_lovelace(53_000_000) |> assets.add(test_vault_id, token_state, 1)
  let st_out_val =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let order_out =
    Output {
      address: script_addr(preview_order_script),
      value: protocol.expected_order_value(
        test_adapter_hash,
        sid,
        Ada,
        10_000_000,
        2_500_000,
        1_280_000,
      ),
      datum: InlineDatum(
        protocol.build_basic_order_data(
          cfg,
          test_adapter_hash,
          test_vault_id,
          sid,
          st,
        ),
      ),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_in_val, mk_state_datum_d(50_000_000, []))],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_out_val,
          datum: InlineDatum(mk_state_datum_d(40_000_000, [slot_d])),
          reference_script: None,
        },
        order_out,
      ],
      mint: assets.from_asset(test_adapter_hash, sid, 1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(act_d))],
      validity_range: finite_window(1_000_000, 1_010_000),
    }
  let red =
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: None,
      order_output: Some(1),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    red,
    Script(test_adapter_hash),
    tx,
  ) && sundaeswap_v4_adapter.sundaeswap_v4_adapter.mint(
    cfg,
    test_managed_logic,
    Void,
    test_adapter_hash,
    tx,
  )
}

/// C-3 regression: a griefed Buy receipt carrying a dust native token + reference_script still reconciles!
test adapter_buy_hop2a_griefed_receipt_dust_and_refscript_passes() {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let rec_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000)
          |> assets.add(test_adapter_hash, sid, 1)
          |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192)
          |> assets.add(test_other_policy, #"dead", 1),
        datum: InlineDatum(
          protocol.encode_position_slot_datum(
            test_vault_id,
            sid,
            test_adapter_hash,
            st,
          ),
        ),
        reference_script: Some(test_other_policy),
      },
    }
  let act_d =
    builtin.constr_data(
      3,
      [
        builtin.b_data(test_adapter_hash),
        builtin.constr_data(0, [builtin.b_data(sid)]),
        builtin.constr_data(1, []),
      ],
    )
  let st_in_val =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let st_out_val =
    st_in_val |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_in_val, mk_state_datum_d(40_000_000, [])),
        rec_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_out_val,
          datum: InlineDatum(mk_state_datum_d(40_000_000, [])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, -1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(act_d))],
      validity_range: finite_window(1_020_000, 1_030_000),
    }
  let red =
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: Some(test_source_ref),
      order_output: None,
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    red,
    Script(test_adapter_hash),
    tx,
  ) && sundaeswap_v4_adapter.sundaeswap_v4_adapter.spend(
    cfg,
    test_managed_logic,
    None,
    Void,
    test_source_ref,
    tx,
  )
}

/// C-2 regression: Flow 7b — Scooped Buy Receipt liquidated directly to Sell Order via `Unwind(0, Some, Some)`!
test adapter_buy_receipt_liquidate_to_sell_order_passes() {
  let cfg = ada_config()
  let old_sid =
    #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  let new_sid = protocol.derive_slot_id(test_state_ref)
  let buy_st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let rec_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000)
          |> assets.add(test_adapter_hash, old_sid, 1)
          |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192),
        datum: InlineDatum(
          protocol.encode_position_slot_datum(
            test_vault_id,
            old_sid,
            test_adapter_hash,
            buy_st,
          ),
        ),
        reference_script: None,
      },
    }
  let new_sell_st =
    SundaeV4SlotState {
      direction: dir_sell,
      offered_qty: 24_162_192,
      min_out_qty: 9_500_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_120_000,
    }
  let new_slot_d =
    mk_position_slot_d(new_sid, test_adapter_hash, 9_500_000, 1_120_000)
  let act_d =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(0),
        builtin.constr_data(0, [builtin.b_data(old_sid)]),
        builtin.constr_data(0, [new_slot_d]),
      ],
    )
  let st_val =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_val, mk_state_datum_d(40_000_000, [])),
        rec_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_val,
          datum: InlineDatum(mk_state_datum_d(40_000_000, [new_slot_d])),
          reference_script: None,
        },
        Output {
          address: script_addr(preview_order_script),
          value: protocol.expected_order_value(
            test_adapter_hash,
            new_sid,
            NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
            24_162_192,
            2_500_000,
            1_280_000,
          ),
          datum: InlineDatum(
            protocol.build_basic_order_data(
              cfg,
              test_adapter_hash,
              test_vault_id,
              new_sid,
              new_sell_st,
            ),
          ),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, old_sid, -1)
        |> assets.add(test_adapter_hash, new_sid, 1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(act_d))],
      validity_range: finite_window(1_070_000, 1_080_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: Some(test_source_ref),
      order_output: Some(1),
    },
    Script(test_adapter_hash),
    tx,
  )
}

test adapter_buy_hop2b_cancel_and_sell_hop2b_healthy_cancel_pass() {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let buy_st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let order_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid,
          Ada,
          10_000_000,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            cfg,
            test_adapter_hash,
            test_vault_id,
            sid,
            buy_st,
          ),
        ),
        reference_script: None,
      },
    }
  let buy_cancel_act =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(10_000_000),
        builtin.constr_data(0, [builtin.b_data(sid)]),
        builtin.constr_data(1, []),
      ],
    )
  let st_in_val =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx_buy_cancel =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_in_val, mk_state_datum_d(40_000_000, [])),
        order_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: assets.from_lovelace(53_000_000)
            |> assets.add(test_vault_id, token_state, 1),
          datum: InlineDatum(mk_state_datum_d(50_000_000, [])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, -1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(buy_cancel_act)),
        Pair(Spend(test_source_ref), builtin.constr_data(0, [])),
      ],
      validity_range: finite_window(1_070_000, 1_080_000),
    }
  expect
    sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
      cfg,
      test_managed_logic,
      SundaeV4AdapterRedeemer {
        vault_id: test_vault_id,
        source_input_ref: Some(test_source_ref),
        order_output: None,
      },
      Script(test_adapter_hash),
      tx_buy_cancel,
    )
  // Flow 6: Sell Hop 2b healthy cancel via Rebalance(Some(sid), None)
  let sell_st =
    SundaeV4SlotState {
      direction: dir_sell,
      offered_qty: 24_162_192,
      min_out_qty: 9_500_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let sell_order_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid,
          NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
          24_162_192,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            cfg,
            test_adapter_hash,
            test_vault_id,
            sid,
            sell_st,
          ),
        ),
        reference_script: None,
      },
    }
  let sell_cancel_act =
    builtin.constr_data(
      3,
      [
        builtin.b_data(test_adapter_hash),
        builtin.constr_data(0, [builtin.b_data(sid)]),
        builtin.constr_data(1, []),
      ],
    )
  let tx_sell_cancel =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_in_val, mk_state_datum_d(40_000_000, [])),
        sell_order_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_in_val
            |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192),
          datum: InlineDatum(mk_state_datum_d(40_000_000, [])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, -1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(sell_cancel_act)),
        Pair(Spend(test_source_ref), builtin.constr_data(0, [])),
      ],
      validity_range: finite_window(1_020_000, 1_030_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: Some(test_source_ref),
      order_output: None,
    },
    Script(test_adapter_hash),
    tx_sell_cancel,
  )
}

test adapter_sell_hop1_hop2a_and_repost_pass() {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let sell_st =
    SundaeV4SlotState {
      direction: dir_sell,
      offered_qty: 24_162_192,
      min_out_qty: 9_500_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let slot_d = mk_position_slot_d(sid, test_adapter_hash, 9_500_000, 1_060_000)
  let sell_hop1_act =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(0),
        builtin.constr_data(1, []),
        builtin.constr_data(0, [slot_d]),
      ],
    )
  let st_with_usdr =
    assets.from_lovelace(43_000_000)
      |> assets.add(test_vault_id, token_state, 1)
      |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192)
  let st_no_usdr =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx1 =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_with_usdr, mk_state_datum_d(40_000_000, []))],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_no_usdr,
          datum: InlineDatum(mk_state_datum_d(40_000_000, [slot_d])),
          reference_script: None,
        },
        Output {
          address: script_addr(preview_order_script),
          value: protocol.expected_order_value(
            test_adapter_hash,
            sid,
            NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
            24_162_192,
            2_500_000,
            1_280_000,
          ),
          datum: InlineDatum(
            protocol.build_basic_order_data(
              cfg,
              test_adapter_hash,
              test_vault_id,
              sid,
              sell_st,
            ),
          ),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, 1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(sell_hop1_act)),
      ],
      validity_range: finite_window(1_000_000, 1_010_000),
    }
  expect
    sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
      cfg,
      test_managed_logic,
      SundaeV4AdapterRedeemer {
        vault_id: test_vault_id,
        source_input_ref: None,
        order_output: Some(1),
      },
      Script(test_adapter_hash),
      tx1,
    )
  // Sell Hop 2a with griefed dust token (C-3)
  let sell_rec_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000 + 9_801_185)
          |> assets.add(test_adapter_hash, sid, 1)
          |> assets.add(test_other_policy, #"beef", 1),
        datum: InlineDatum(
          protocol.encode_position_slot_datum(
            test_vault_id,
            sid,
            test_adapter_hash,
            sell_st,
          ),
        ),
        reference_script: Some(test_other_policy),
      },
    }
  let sweep_act =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(9_801_185),
        builtin.constr_data(0, [builtin.b_data(sid)]),
        builtin.constr_data(1, []),
      ],
    )
  let tx2 =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_no_usdr, mk_state_datum_d(40_000_000, [slot_d])),
        sell_rec_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: assets.from_lovelace(43_000_000 + 9_801_185)
            |> assets.add(test_vault_id, token_state, 1),
          datum: InlineDatum(mk_state_datum_d(49_801_185, [])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, -1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(sweep_act)),
      ],
      validity_range: finite_window(1_070_000, 1_080_000),
    }
  expect
    sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
      cfg,
      test_managed_logic,
      SundaeV4AdapterRedeemer {
        vault_id: test_vault_id,
        source_input_ref: Some(test_source_ref),
        order_output: None,
      },
      Script(test_adapter_hash),
      tx2,
    )
  // Sell Hop 2c: Cancel expired Sell order & atomically re-post with strictly lower min_out
  let old_sid =
    #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  let old_order_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          old_sid,
          NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
          24_162_192,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            cfg,
            test_adapter_hash,
            test_vault_id,
            old_sid,
            sell_st,
          ),
        ),
        reference_script: None,
      },
    }
  let new_sell_st =
    SundaeV4SlotState {
      ..sell_st,
      min_out_qty: 9_000_000,
      deadline_posix_ms: 1_120_000,
    }
  let new_slot_d =
    mk_position_slot_d(sid, test_adapter_hash, 9_000_000, 1_120_000)
  let repost_act =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(0),
        builtin.constr_data(0, [builtin.b_data(old_sid)]),
        builtin.constr_data(0, [new_slot_d]),
      ],
    )
  let tx3 =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_no_usdr, mk_state_datum_d(40_000_000, [])),
        old_order_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_no_usdr,
          datum: InlineDatum(mk_state_datum_d(40_000_000, [new_slot_d])),
          reference_script: None,
        },
        Output {
          address: script_addr(preview_order_script),
          value: protocol.expected_order_value(
            test_adapter_hash,
            sid,
            NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
            24_162_192,
            2_500_000,
            1_280_000,
          ),
          datum: InlineDatum(
            protocol.build_basic_order_data(
              cfg,
              test_adapter_hash,
              test_vault_id,
              sid,
              new_sell_st,
            ),
          ),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, old_sid, -1)
        |> assets.add(test_adapter_hash, sid, 1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(repost_act)),
        Pair(Spend(test_source_ref), builtin.constr_data(0, [])),
      ],
      validity_range: finite_window(1_070_000, 1_080_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: Some(test_source_ref),
      order_output: Some(1),
    },
    Script(test_adapter_hash),
    tx3,
  )
}

// =========================================================================
// 3. Adversarial Negative Adapter Tests
// =========================================================================

test adapter_rejects_decoy_managed_logic() fail {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let slot_d = mk_position_slot_d(sid, test_adapter_hash, 10_000_000, 1_060_000)
  let act_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(10_000_000),
        builtin.constr_data(0, [slot_d]),
        builtin.i_data(1),
        builtin.i_data(0),
      ],
    )
  let st_val =
    assets.from_lovelace(53_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(50_000_000, []))],
      reference_inputs: [mk_config_input(Ada, test_decoy_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_val,
          datum: InlineDatum(mk_state_datum_d(40_000_000, [slot_d])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, 1),
      withdrawals: [
        Pair(Script(test_decoy_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_decoy_managed_logic)), mk_ml_redeemer_d(act_d)),
      ],
      validity_range: finite_window(1_000_000, 1_010_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: None,
      order_output: Some(1),
    },
    Script(test_adapter_hash),
    tx,
  )
}

test adapter_rejects_skimmed_cancel_refund() fail {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let order_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid,
          Ada,
          10_000_000,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            cfg,
            test_adapter_hash,
            test_vault_id,
            sid,
            st,
          ),
        ),
        reference_script: None,
      },
    }
  let act_d =
    builtin.constr_data(
      1,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(9_999_999),
        builtin.constr_data(0, [builtin.b_data(sid)]),
        builtin.constr_data(1, []),
      ],
    )
  let st_val =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_val, mk_state_datum_d(40_000_000, [])),
        order_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: assets.from_lovelace(52_999_999)
            |> assets.add(test_vault_id, token_state, 1),
          datum: InlineDatum(mk_state_datum_d(49_999_999, [])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, -1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(act_d)),
        Pair(Spend(test_source_ref), builtin.constr_data(0, [])),
      ],
      validity_range: finite_window(1_070_000, 1_080_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: Some(test_source_ref),
      order_output: None,
    },
    Script(test_adapter_hash),
    tx,
  )
}

test adapter_rejects_unbounded_deadline() fail {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let bad_dl = 1_000_000 + 86_400_001
  let st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: bad_dl,
    }
  let slot_d = mk_position_slot_d(sid, test_adapter_hash, 10_000_000, bad_dl)
  let act_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(test_adapter_hash),
        builtin.i_data(10_000_000),
        builtin.constr_data(0, [slot_d]),
        builtin.i_data(1),
        builtin.i_data(0),
      ],
    )
  let st_in_val =
    assets.from_lovelace(53_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_in_val, mk_state_datum_d(50_000_000, []))],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: assets.from_lovelace(43_000_000)
            |> assets.add(test_vault_id, token_state, 1),
          datum: InlineDatum(mk_state_datum_d(40_000_000, [slot_d])),
          reference_script: None,
        },
        Output {
          address: script_addr(preview_order_script),
          value: protocol.expected_order_value(
            test_adapter_hash,
            sid,
            Ada,
            10_000_000,
            2_500_000,
            1_280_000,
          ),
          datum: InlineDatum(
            protocol.build_basic_order_data(
              cfg,
              test_adapter_hash,
              test_vault_id,
              sid,
              st,
            ),
          ),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, 1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(act_d))],
      validity_range: finite_window(1_000_000, 1_010_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: None,
      order_output: Some(1),
    },
    Script(test_adapter_hash),
    tx,
  )
}

test adapter_rejects_sibling_escrow_drain() fail {
  let cfg = ada_config()
  let sid = protocol.derive_slot_id(test_state_ref)
  let st =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 23_000_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_060_000,
    }
  let rec_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000)
          |> assets.add(test_adapter_hash, sid, 1)
          |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192),
        datum: InlineDatum(
          protocol.encode_position_slot_datum(
            test_vault_id,
            sid,
            test_adapter_hash,
            st,
          ),
        ),
        reference_script: None,
      },
    }
  let stray_escrow_in =
    Input {
      output_reference: OutputReference {
        transaction_id: #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        output_index: 0,
      },
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(5_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let act_d =
    builtin.constr_data(
      3,
      [
        builtin.b_data(test_adapter_hash),
        builtin.constr_data(0, [builtin.b_data(sid)]),
        builtin.constr_data(1, []),
      ],
    )
  let st_in_val =
    assets.from_lovelace(43_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mk_state_input(st_in_val, mk_state_datum_d(40_000_000, [])),
        rec_in,
        stray_escrow_in,
      ],
      reference_inputs: [mk_config_input(Ada, test_managed_logic, 300_000)],
      outputs: [
        Output {
          address: state_addr(),
          value: st_in_val
            |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192),
          datum: InlineDatum(mk_state_datum_d(40_000_000, [])),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(test_adapter_hash, sid, -1),
      withdrawals: [
        Pair(Script(test_managed_logic), 0),
        Pair(Script(test_adapter_hash), 0),
      ],
      redeemers: [Pair(Withdraw(Script(test_managed_logic)), mk_ml_redeemer_d(act_d))],
      validity_range: finite_window(1_020_000, 1_030_000),
    }
  sundaeswap_v4_adapter.sundaeswap_v4_adapter.withdraw(
    cfg,
    test_managed_logic,
    SundaeV4AdapterRedeemer {
      vault_id: test_vault_id,
      source_input_ref: Some(test_source_ref),
      order_output: None,
    },
    Script(test_adapter_hash),
    tx,
  )
}

test adapter_direct_mint_and_spend_without_withdraw_return_false() {
  let cfg = ada_config()
  let rec_in =
    Input {
      output_reference: test_source_ref,
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx = Transaction { ..placeholder, inputs: [rec_in], withdrawals: [] }
  !sundaeswap_v4_adapter.sundaeswap_v4_adapter.mint(
    cfg,
    test_managed_logic,
    Void,
    test_adapter_hash,
    tx,
  ) && !sundaeswap_v4_adapter.sundaeswap_v4_adapter.spend(
    cfg,
    test_managed_logic,
    None,
    Void,
    test_source_ref,
    tx,
  )
}

test adapter_publish_returns_false() {
  !sundaeswap_v4_adapter.sundaeswap_v4_adapter.publish(
    ada_config(),
    test_managed_logic,
    Void,
    RegisterCredential {
      credential: Script(test_adapter_hash),
      deposit: Never,
    },
    placeholder,
  )
}

// =========================================================================
// 4. Mode 1 CLMM Valuation Tests (Cumulative Impact H-1, M-1, M-2, L-1)
// =========================================================================

fn mk_envelope_d(claims: List<Data>) -> Data {
  let ev: Data =
    SundaeV4ValuationEvidence {
      pool_ref: test_pool_ref,
      clmm_counter: preview_counter,
    }
  builtin.constr_data(
    0,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.list_data(claims),
      ev,
    ],
  )
}

fn mk_portfolio_claim_d(gross: Int, valid_from: Int, valid_to: Int) -> Data {
  let und_d: Data = Ada
  let sref_d: Data = test_state_ref
  builtin.constr_data(
    1,
    [
      builtin.b_data(test_vault_id),
      und_d,
      builtin.constr_data(0, [sref_d]),
      builtin.constr_data(
        0,
        [builtin.i_data(valid_from), builtin.i_data(valid_to)],
      ),
      builtin.i_data(gross),
      builtin.i_data(0),
      builtin.i_data(gross),
    ],
  )
}

/// H-1 regression: cumulative CLMM price impact across Tier-1 + all 4 Tier-2 slot states
/// strictly prevents multi-slot splitting inflation!
test valuation_asset_price_and_tier1_plus_all_4_slot_states_cumulative_pass() {
  let pcfg = preview_pool_config()
  let acfg = ada_config()
  let pool_nft = bytearray.concat(cip68_user_nft_prefix, preview_pool_id)
  let und_d: Data = Ada
  let asset_claim =
    builtin.constr_data(
      0,
      [
        protocol.native_asset_d(preview_pool_policy, pool_nft),
        protocol.native_asset_d(preview_usdr_policy, preview_usdr_name),
        und_d,
        builtin.constr_data(0, [builtin.i_data(1_000_000), builtin.i_data(1_100_000)]),
        builtin.list_data(
          [
            builtin.constr_data(
              1,
              [builtin.i_data(24_162_192), builtin.i_data(9_801_185)],
            ),
          ],
        ),
      ],
    )
  let q_of =
    fn(total_t: Int) {
      protocol.clmm_quote_target_to_underlying(
        preview_res_ada,
        preview_res_usdr,
        True,
        preview_counter,
        total_t,
        preview_lo,
        preview_hi,
        preview_scale,
        100,
        True,
      )
    }
  let t0 = 24_162_192
  let q0 = q_of(t0)
  // Slot 1: Unscooped Buy (offered 10M, min_out 24_162_192 -> marginal = q(2*t0) - q(t0) < 10M)
  let t1 = t0 + 24_162_192
  let q1 = q_of(t1)
  let v1 = protocol.min_int(10_000_000, q1 - q0)
  // Slot 2: Scooped Buy receipt (24_162_192 USDr -> marginal = q(3*t0) - q(2*t0))
  let t2 = t1 + 24_162_192
  let q2 = q_of(t2)
  let v2 = q2 - q1
  // Slot 3: Unscooped Sell (24_162_192 USDr, min_out 9_500_000 -> min(9_500_000, q(4*t0) - q(3*t0)))
  let t3 = t2 + 24_162_192
  let q3 = q_of(t3)
  let v3 = protocol.min_int(9_500_000, q3 - q2)
  // Slot 4: Scooped Sell receipt (already in ADA -> 9_750_000)
  let v4 = 9_750_000
  // Verify cumulative impact strictly reduces total vs naive 4 * q0!
  expect q0 + v1 + v2 + v3 < 4 * q0
  let sid1 = #"1010101010101010101010101010101010101010101010101010101010101010"
  let st1 =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 24_162_192,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_200_000,
    }
  let ref1 =
    Input {
      output_reference: OutputReference {
        transaction_id: #"1100000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid1,
          Ada,
          10_000_000,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            acfg,
            test_adapter_hash,
            test_vault_id,
            sid1,
            st1,
          ),
        ),
        reference_script: None,
      },
    }
  let sid2 = #"2020202020202020202020202020202020202020202020202020202020202020"
  let ref2 =
    Input {
      output_reference: OutputReference {
        transaction_id: #"2200000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000)
          |> assets.add(test_adapter_hash, sid2, 1)
          |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192),
        datum: InlineDatum(
          protocol.encode_position_slot_datum(
            test_vault_id,
            sid2,
            test_adapter_hash,
            st1,
          ),
        ),
        reference_script: None,
      },
    }
  let sid3 = #"3030303030303030303030303030303030303030303030303030303030303030"
  let st3 =
    SundaeV4SlotState {
      direction: dir_sell,
      offered_qty: 24_162_192,
      min_out_qty: 9_500_000,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_200_000,
    }
  let ref3 =
    Input {
      output_reference: OutputReference {
        transaction_id: #"3300000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid3,
          NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
          24_162_192,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            acfg,
            test_adapter_hash,
            test_vault_id,
            sid3,
            st3,
          ),
        ),
        reference_script: None,
      },
    }
  let sid4 = #"4040404040404040404040404040404040404040404040404040404040404040"
  let ref4 =
    Input {
      output_reference: OutputReference {
        transaction_id: #"4400000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      output: Output {
        address: script_addr(test_adapter_hash),
        value: assets.from_lovelace(2_500_000 + 9_750_000)
          |> assets.add(test_adapter_hash, sid4, 1),
        datum: InlineDatum(
          protocol.encode_position_slot_datum(
            test_vault_id,
            sid4,
            test_adapter_hash,
            st3,
          ),
        ),
        reference_script: None,
      },
    }
  let slots =
    [
      mk_position_slot_d(sid1, test_adapter_hash, 10_000_000, 1_200_000),
      mk_position_slot_d(sid2, test_adapter_hash, 10_000_000, 1_200_000),
      mk_position_slot_d(sid3, test_adapter_hash, 9_500_000, 1_200_000),
      mk_position_slot_d(sid4, test_adapter_hash, 9_500_000, 1_200_000),
    ]
  let expected_gross = 20_000_000 + q0 + v1 + v2 + v3 + v4
  let st_val =
    assets.from_lovelace(23_000_000)
      |> assets.add(test_vault_id, token_state, 1)
      |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, slots))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        mk_pool_ref_input(preview_res_ada, preview_res_usdr),
        ref1,
        ref2,
        ref3,
        ref4,
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  let env =
    mk_envelope_d(
      [asset_claim, mk_portfolio_claim_d(expected_gross, 1_000_000, 1_100_000)],
    )
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    env,
    Script(test_valuation_hash),
    tx,
  )
}

/// R2-M-1 regression: `cum_target + target_delta > uqty_max` (unscooped Buy order with `min_out_qty = uqty_max`
/// on top of Tier-1 target balance) must NOT crash `PortfolioNAV` — caps cleanly at physical pool reserve!
test valuation_portfolio_nav_handles_cumulative_target_above_uqty_max() {
  let pcfg = preview_pool_config()
  let acfg = ada_config()
  let sid1 = #"1010101010101010101010101010101010101010101010101010101010101010"
  let st1 =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: uqty_max,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_200_000,
    }
  let ref1 =
    Input {
      output_reference: OutputReference {
        transaction_id: #"1100000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid1,
          Ada,
          10_000_000,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            acfg,
            test_adapter_hash,
            test_vault_id,
            sid1,
            st1,
          ),
        ),
        reference_script: None,
      },
    }
  let slots =
    [mk_position_slot_d(sid1, test_adapter_hash, 10_000_000, 1_200_000)]
  // Tier-1 holds 24_162_192 USDr (9_801_185 lovelace); next_cum = 24_162_192 + uqty_max > uqty_max -> capped at preview_res_ada.
  // Slot 1 marginal = preview_res_ada - 9_801_185 > 10_000_000 -> min(10_000_000, marginal) = 10_000_000!
  let expected_gross = 20_000_000 + 9_801_185 + 10_000_000
  let st_val =
    assets.from_lovelace(23_000_000)
      |> assets.add(test_vault_id, token_state, 1)
      |> assets.add(preview_usdr_policy, preview_usdr_name, 24_162_192)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, slots))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        mk_pool_ref_input(preview_res_ada, preview_res_usdr),
        ref1,
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    mk_envelope_d([mk_portfolio_claim_d(expected_gross, 1_000_000, 1_100_000)]),
    Script(test_valuation_hash),
    tx,
  )
}

/// M-2 regression: PortfolioNAV caps out-of-band liquidation at physical reserve instead of crashing!
test valuation_portfolio_nav_caps_out_of_band_exposure_at_pool_reserve() {
  let pcfg = preview_pool_config()
  // Huge USDr position well past band capacity (~22B USDr -> would exceed 5,009,999,999 lovelace without cap).
  let huge_usdr = 100_000_000_000
  let st_val =
    assets.from_lovelace(23_000_000)
      |> assets.add(test_vault_id, token_state, 1)
      |> assets.add(preview_usdr_policy, preview_usdr_name, huge_usdr)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, []))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        mk_pool_ref_input(preview_res_ada, preview_res_usdr),
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  let env =
    mk_envelope_d(
      [mk_portfolio_claim_d(20_000_000 + preview_res_ada, 1_000_000, 1_100_000)],
    )
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    env,
    Script(test_valuation_hash),
    tx,
  )
}

/// M-1 regression: tampered pool fee_config_hash is rejected!
test valuation_rejects_mismatched_fee_config_hash() fail {
  let pcfg = preview_pool_config()
  let bad_pool =
    mk_pool_ref_input_generic(
      Ada,
      preview_res_ada,
      NativeAsset { policy: preview_usdr_policy, name: preview_usdr_name },
      preview_res_usdr,
      #"0000000000000000000000000000000000000000000000000000000000000000",
    )
  let st_val =
    assets.from_lovelace(23_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, []))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        bad_pool,
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    mk_envelope_d([mk_portfolio_claim_d(20_000_000, 1_000_000, 1_100_000)]),
    Script(test_valuation_hash),
    tx,
  )
}

/// L-1 regression: duplicate `slot_id` in `StateDatum` is rejected!
test valuation_rejects_duplicate_slot_id() fail {
  let pcfg = preview_pool_config()
  let acfg = ada_config()
  let sid1 = #"1010101010101010101010101010101010101010101010101010101010101010"
  let st1 =
    SundaeV4SlotState {
      direction: dir_buy,
      offered_qty: 10_000_000,
      min_out_qty: 24_162_192,
      order_deposit: 2_500_000,
      scooper_fee: 1_280_000,
      deadline_posix_ms: 1_200_000,
    }
  let ref1 =
    Input {
      output_reference: OutputReference {
        transaction_id: #"1100000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      output: Output {
        address: script_addr(preview_order_script),
        value: protocol.expected_order_value(
          test_adapter_hash,
          sid1,
          Ada,
          10_000_000,
          2_500_000,
          1_280_000,
        ),
        datum: InlineDatum(
          protocol.build_basic_order_data(
            acfg,
            test_adapter_hash,
            test_vault_id,
            sid1,
            st1,
          ),
        ),
        reference_script: None,
      },
    }
  let dup_slots =
    [
      mk_position_slot_d(sid1, test_adapter_hash, 10_000_000, 1_200_000),
      mk_position_slot_d(sid1, test_adapter_hash, 10_000_000, 1_200_000),
    ]
  let st_val =
    assets.from_lovelace(23_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, dup_slots))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        mk_pool_ref_input(preview_res_ada, preview_res_usdr),
        ref1,
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    mk_envelope_d([mk_portfolio_claim_d(39_000_000, 1_000_000, 1_100_000)]),
    Script(test_valuation_hash),
    tx,
  )
}

test valuation_rejects_missing_slot_beacon_ref() fail {
  let pcfg = preview_pool_config()
  let sid1 = #"1010101010101010101010101010101010101010101010101010101010101010"
  let slots =
    [mk_position_slot_d(sid1, test_adapter_hash, 10_000_000, 1_200_000)]
  let st_val =
    assets.from_lovelace(23_000_000) |> assets.add(test_vault_id, token_state, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, slots))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        mk_pool_ref_input(preview_res_ada, preview_res_usdr),
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  let env = mk_envelope_d([mk_portfolio_claim_d(20_000_000, 1_000_000, 1_100_000)])
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    env,
    Script(test_valuation_hash),
    tx,
  )
}

test valuation_rejects_stray_token_in_state() fail {
  let pcfg = preview_pool_config()
  let st_val =
    assets.from_lovelace(23_000_000)
      |> assets.add(test_vault_id, token_state, 1)
      |> assets.add(test_other_policy, #"dead", 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_state_input(st_val, mk_state_datum_d(20_000_000, []))],
      reference_inputs: [
        mk_config_input(Ada, test_managed_logic, 300_000),
        mk_pool_ref_input(preview_res_ada, preview_res_usdr),
      ],
      withdrawals: [Pair(Script(test_valuation_hash), 0)],
      validity_range: finite_window(1_010_000, 1_050_000),
    }
  let env = mk_envelope_d([mk_portfolio_claim_d(20_000_000, 1_000_000, 1_100_000)])
  sundaeswap_v4_valuation.sundaeswap_v4_valuation.withdraw(
    pcfg,
    env,
    Script(test_valuation_hash),
    tx,
  )
}

test valuation_publish_returns_false() {
  !sundaeswap_v4_valuation.sundaeswap_v4_valuation.publish(
    preview_pool_config(),
    Void,
    RegisterCredential {
      credential: Script(test_valuation_hash),
      deposit: Never,
    },
    placeholder,
  )
}
