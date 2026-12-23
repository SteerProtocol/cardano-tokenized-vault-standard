/// Comprehensive positive & adversarial unit tests for the isolated Liqwid V2
/// reference adapter (`liqwid_adapter`) and Mode 1 valuation provider (`liqwid_valuation`).
///
/// Includes exact Mainnet CBOR hex captures from `test/fixtures/liqwid-captures.json`
/// (`supply_ada` and `redeem_ada`), covering both `Ada` (`qADA`) and `NativeAsset` (`qUSDM`)
/// markets, deadline boundaries, `minValue` floor, foreign-receipt theft prevention,
/// stray unpriced token rejection, duplicate `AssetPrice` query rejection, and `publish { False }`.

use aiken/builtin
use aiken/cbor
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Script}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Withdraw,
}
use liqwid/market
use liqwid/types.{
  Ada, Asset, LiqwidActionDatum, LiqwidAdapterRedeemer, LiqwidMarketConfig,
  LiqwidMarketParams, LiqwidMarketState, NativeAsset, cvs_magic,
  cvs_wire_version, token_config, token_state,
}
use liqwid_adapter
use liqwid_valuation

// ----------------------------------------------------------------------------
// Real Mainnet Liqwid V2 ADA Market Identifiers & Raw Captured CBOR Hex
// (Verbatim from `test/fixtures/liqwid-captures.json`)
// ----------------------------------------------------------------------------

const mainnet_qada_policy: PolicyId =
  #"a04ce7a52545e5e33c2867e148898d9e667a69602285f6a1298f9d68"

const mainnet_action_token_policy: PolicyId =
  #"7807209cec9f79c9f6cf5bea2ab7826e6e46b6a7583a337b7e20fb36"

const mainnet_action_script: ByteArray =
  #"278825f2fbb67f3b2418fc239315f8911e4ddf1ddbb14f1f7c9e0393"

const mainnet_state_script: ByteArray =
  #"8d258b9d08dcab73f3165a11751d464b46056264091c1789da588726"

const mainnet_state_token_policy: PolicyId =
  #"5a3cb4f52fb3a00ab5abe62080618623811ccafab9c760d0b686e44c"

const mainnet_params_script: ByteArray =
  #"b575da974ec756ba2afdccdc07cbd1839acaf0a24c4f80afd81d3fb6"

const mainnet_params_token_policy: PolicyId =
  #"24f51a8308b4e47b9d1438ec1e91da4ee063c38c704b530cba4adc5b"

/// Exact `supply_ada` MarketState datum (`test/fixtures/liqwid-captures.json` — ListData len 11,
/// with exact Mainnet tag-2 bignums in `[6]`, `last_batch_ms = 1792596257000`, `rate = [36917250155085, 1742755078948898]`, `minAda = 3000000`).
fn mainnet_supply_state_data() -> Data {
  builtin.list_data(
    [
      builtin.i_data(21595505592910),
      builtin.i_data(-6654548002),
      builtin.i_data(1742755078948898),
      builtin.i_data(15253421585355),
      builtin.i_data(85403721026),
      builtin.i_data(19763163649327205),
      builtin.list_data(
        [
          builtin.i_data(47878718992594471644623),
          builtin.i_data(14773732359716400000000000000),
        ],
      ),
      builtin.i_data(1792594300000),
      builtin.i_data(1792596257000),
      builtin.list_data(
        [builtin.i_data(36917250155085), builtin.i_data(1742755078948898)],
      ),
      builtin.i_data(3_000_000),
    ],
  )
}

/// Exact `redeem_ada` MarketState datum (`test/fixtures/liqwid-captures.json` — ListData len 11,
/// with exact Mainnet tag-2 bignums in `[6]`, `last_batch_ms = 1792611582000`, `rate = [5275195230155, 249024346433476]`, `minAda = 3000000`).
fn mainnet_redeem_state_data() -> Data {
  builtin.list_data(
    [
      builtin.i_data(21604200980893),
      builtin.i_data(-6654548002),
      builtin.i_data(1743170425034332),
      builtin.i_data(15253524585355),
      builtin.i_data(85801306047),
      builtin.i_data(19763675910528091),
      builtin.list_data(
        [
          builtin.i_data(598596798656771583062773),
          builtin.i_data(184717634361475000000000000000),
        ],
      ),
      builtin.i_data(1792610300000),
      builtin.i_data(1792611582000),
      builtin.list_data(
        [builtin.i_data(5275195230155), builtin.i_data(249024346433476)],
      ),
      builtin.i_data(3_000_000),
    ],
  )
}

/// Exact `supply_ada`/`redeem_ada` MarketParams datum CBOR (minValue=81000000, maxBatchTime=15000000, action_script=278825f2...).
const mainnet_params_cbor: ByteArray =
  #"9824820118321a04d3f640840a0800001a00e4e1c01a000493e0041a000dbba00480581c71391f18fb131f28a230fa7f3b6c6099e447602b2bd2df5d046c5e991a001e848084821b000000015be6dd9b1b0008e1bc9bf04000821b0000000514690d5f1b002386f26fc10000821b0000002369aab0531b0001c6bf5263400082090a821921f81927108201010582011904e2820102820102820101820101581c278825f2fbb67f3b2418fc239315f8911e4ddf1ddbb14f1f7c9e0393581ca4a93eaf0d3c6baf032eded84caefd8d850aad633a3920f7d858dfeb581c7391ff3c88684ceca963d9fd5e4ca6635cd1040fc1018c3602c9ae9fd8798143d87980581c7391ff3c88684ceca963d9fd5e4ca6635cd1040fc1018c3602c9ae9fd8798143d8798082d87981581cf61e5cf96a45049adc9fb4092bb2909756c9fef7f501ca51a02b99ced87981581cfda79c6aa9bc492a7bf1055cad9dd55c1ff0df30e0ef5202d429e24d1b000001739c8900381a19bfcc001a001b7740d87981581c648520089b3d89f5aa94adc0ad0b911f97677c8700925c4be6290f5bd87981581c648520089b3d89f5aa94adc0ad0b911f97677c8700925c4be6290f5bd87981821314d87a8082d87a81581cf10726d3903431a729948deaad3fae70c9b63707978ebcc1297e6428d87a81581c588bff228f6290f6c8308b909bac77adb82b7f6738c185008714b3b9581c74115afb757a8a349fcb8f04bb9fc39f91b6ae5784bdbe4e56140a43"

/// Exact `supply_ada`/`redeem_ada` Action input datum CBOR: `[[0, 0, 0, 0, 0], -1663637000]`.
const mainnet_action_in_cbor: ByteArray = #"828500000000003a63291607"

/// Exact `supply_ada` Action output datum CBOR: `[[100000000, 4720706638, 0, 0, 0], -1663637000]`.
const mainnet_supply_action_out_cbor: ByteArray =
  #"82851a05f5e1001b000000011960444e0000003a63291607"

/// Exact `redeem_ada` Action output datum CBOR: `[[-99999998, -4720665976, 0, 0, 0], -1663637000]`.
const mainnet_redeem_action_out_cbor: ByteArray =
  #"82853a05f5e0fd3b00000001195fa5770000003a63291607"

// NativeAsset USDM test market fixtures
const usdm_policy: PolicyId =
  #"c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad"

const usdm_name: ByteArray = #"0014df105553444d"

const qusdm_policy: PolicyId =
  #"f1111111111111111111111111111111111111111111111111111111"

// Vault & module fixture hashes
const h_vault: PolicyId =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const h_state_guard: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

const h_config_guard: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

const h_managed_logic: ByteArray =
  #"33333333333333333333333333333333333333333333333333333333"

const h_fake_managed_logic: ByteArray =
  #"99999999999999999999999999999999999999999999999999999999"

const h_adapter: ByteArray =
  #"44444444444444444444444444444444444444444444444444444444"

const h_valuation: ByteArray =
  #"55555555555555555555555555555555555555555555555555555555"

const h_foreign_receipt: PolicyId =
  #"deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"

const h_tx_a: ByteArray =
  #"0101010101010101010101010101010101010101010101010101010101010101"

const h_tx_b: ByteArray =
  #"0202020202020202020202020202020202020202020202020202020202020202"

const h_tx_c: ByteArray =
  #"0303030303030303030303030303030303030303030303030303030303030303"

// ----------------------------------------------------------------------------
// Fixture Builders
// ----------------------------------------------------------------------------

fn decode_cbor(bytes: ByteArray) -> Data {
  expect Some(d) = cbor.deserialise(bytes)
  d
}

fn script_addr(hash: ByteArray) -> Address {
  Address { payment_credential: Script(hash), stake_credential: None }
}

fn ada_config() -> LiqwidMarketConfig {
  LiqwidMarketConfig {
    underlying: Ada,
    qtoken_policy: mainnet_qada_policy,
    action_token_policy: mainnet_action_token_policy,
    state_script: mainnet_state_script,
    state_token_policy: mainnet_state_token_policy,
    params_script: mainnet_params_script,
    params_token_policy: mainnet_params_token_policy,
  }
}

fn usdm_config() -> LiqwidMarketConfig {
  LiqwidMarketConfig {
    underlying: NativeAsset { policy: usdm_policy, name: usdm_name },
    qtoken_policy: qusdm_policy,
    action_token_policy: mainnet_action_token_policy,
    state_script: mainnet_state_script,
    state_token_policy: mainnet_state_token_policy,
    params_script: mainnet_params_script,
    params_token_policy: mainnet_params_token_policy,
  }
}

fn none_d() -> Data {
  builtin.constr_data(1, [])
}

fn some_d(inner: Data) -> Data {
  builtin.constr_data(0, [inner])
}

fn mk_config_datum_with_ml_d(
  vault_id: PolicyId,
  underlying: Asset,
  cip113_d: Data,
  max_val_age_ms: Int,
  managed_logic_hash: ByteArray,
) -> Data {
  let und_d: Data = underlying
  let ap_d =
    builtin.constr_data(
      1,
      [
        builtin.b_data(h_valuation),
        builtin.i_data(max_val_age_ms),
        builtin.i_data(500),
        builtin.list_data([builtin.b_data(h_adapter)]),
      ],
    )
  let terms_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(#"00"),
        und_d,
        cip113_d,
        builtin.constr_data(0, [builtin.b_data(#"7376")]),
        ap_d,
        none_d(),
      ],
    )
  let modules_d =
    builtin.constr_data(
      0,
      [
        builtin.b_data(h_state_guard),
        builtin.b_data(h_state_guard),
        none_d(),
        builtin.b_data(h_config_guard),
        builtin.b_data(h_state_guard),
        builtin.b_data(h_state_guard),
        builtin.b_data(h_state_guard),
        none_d(),
        none_d(),
        some_d(builtin.b_data(managed_logic_hash)),
        none_d(),
      ],
    )
  builtin.constr_data(
    0,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.b_data(vault_id),
      none_d(),
      builtin.constr_data(0, [builtin.b_data(h_tx_a), builtin.i_data(0)]),
      builtin.i_data(1),
      terms_d,
      modules_d,
      builtin.constr_data(0, []),
      none_d(),
      builtin.i_data(3_000_000),
    ],
  )
}

fn mk_config_datum_d(
  vault_id: PolicyId,
  underlying: Asset,
  cip113_d: Data,
  max_val_age_ms: Int,
) -> Data {
  mk_config_datum_with_ml_d(
    vault_id,
    underlying,
    cip113_d,
    max_val_age_ms,
    h_managed_logic,
  )
}

fn mk_state_datum_with_liab_d(
  vault_id: PolicyId,
  idle_assets: Int,
  liabilities: Int,
  slots: List<Data>,
) -> Data {
  let ms_d =
    builtin.constr_data(
      0,
      [
        builtin.i_data(0),
        builtin.i_data(0),
        builtin.i_data(liabilities),
        builtin.i_data(1),
        builtin.i_data(1),
        builtin.list_data(slots),
      ],
    )
  builtin.constr_data(
    1,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.b_data(vault_id),
      builtin.i_data(1),
      builtin.i_data(0),
      builtin.i_data(idle_assets),
      builtin.i_data(100_000_000),
      builtin.i_data(3_000_000),
      builtin.constr_data(0, []),
      none_d(),
      none_d(),
      some_d(ms_d),
      none_d(),
    ],
  )
}

fn mk_state_datum_d(
  vault_id: PolicyId,
  idle_assets: Int,
  slots: List<Data>,
) -> Data {
  mk_state_datum_with_liab_d(vault_id, idle_assets, 0, slots)
}

fn mk_managed_redeemer_d(
  vault_id: PolicyId,
  state_ref: OutputReference,
  state_out_ix: Int,
  action_d: Data,
) -> Data {
  let sref_d: Data = state_ref
  builtin.constr_data(
    0,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.b_data(vault_id),
      sref_d,
      builtin.i_data(state_out_ix),
      action_d,
    ],
  )
}

fn mk_allocate_action_d(amount: Int, adapter_out: Int) -> Data {
  builtin.constr_data(
    0,
    [
      builtin.b_data(h_adapter),
      builtin.i_data(amount),
      none_d(),
      builtin.i_data(adapter_out),
      builtin.i_data(0),
    ],
  )
}

fn mk_unwind_action_d(returned_assets: Int) -> Data {
  builtin.constr_data(
    1,
    [
      builtin.b_data(h_adapter),
      builtin.i_data(returned_assets),
      none_d(),
      none_d(),
    ],
  )
}

fn mk_action_datum_d(
  cash: Int,
  q: Int,
  a: Int,
  b: Int,
  c: Int,
  marker: Int,
) -> Data {
  builtin.list_data(
    [
      builtin.list_data(
        [
          builtin.i_data(cash),
          builtin.i_data(q),
          builtin.i_data(a),
          builtin.i_data(b),
          builtin.i_data(c),
        ],
      ),
      builtin.i_data(marker),
    ],
  )
}

fn mk_cfg_ref(underlying: Asset, cip113_d: Data) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: h_tx_a, output_index: 0 },
    output: Output {
      address: script_addr(h_config_guard),
      value: assets.from_lovelace(3_000_000)
        |> assets.add(h_vault, token_config, 1),
      datum: InlineDatum(mk_config_datum_d(h_vault, underlying, cip113_d, 60_000_000)),
      reference_script: None,
    },
  }
}

fn mk_market_refs(state_datum: Data) -> List<Input> {
  [
    Input {
      output_reference: OutputReference {
        transaction_id: h_tx_b,
        output_index: 1,
      },
      output: Output {
        address: script_addr(mainnet_state_script),
        value: assets.from_lovelace(3_000_000)
          |> assets.add(mainnet_state_token_policy, #"", 1),
        datum: InlineDatum(state_datum),
        reference_script: None,
      },
    },
    Input {
      output_reference: OutputReference {
        transaction_id: h_tx_c,
        output_index: 0,
      },
      output: Output {
        address: script_addr(mainnet_params_script),
        value: assets.from_lovelace(5_154_760)
          |> assets.add(mainnet_params_token_policy, #"", 1),
        datum: InlineDatum(decode_cbor(mainnet_params_cbor)),
        reference_script: None,
      },
    },
  ]
}

fn mk_half_open_range(lower: Int, upper: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lower), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: False,
    },
  }
}

fn mk_upper_only_range(upper: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound {
      bound_type: interval.NegativeInfinity,
      is_inclusive: True,
    },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: False,
    },
  }
}

fn mk_valuation_envelope(claims: List<Data>) -> Data {
  builtin.constr_data(
    0,
    [
      builtin.b_data(cvs_magic),
      builtin.i_data(cvs_wire_version),
      builtin.list_data(claims),
      builtin.constr_data(0, []),
    ],
  )
}

fn mk_asset_price_claim(
  config: LiqwidMarketConfig,
  valid_from: Int,
  valid_to: Int,
  assertions: List<Data>,
) -> Data {
  let und_d: Data = config.underlying
  builtin.constr_data(
    0,
    [
      market.native_asset_d(config.state_token_policy, #""),
      market.native_asset_d(config.qtoken_policy, #""),
      und_d,
      builtin.constr_data(
        0,
        [builtin.i_data(valid_from), builtin.i_data(valid_to)],
      ),
      builtin.list_data(assertions),
    ],
  )
}

fn mk_portfolio_nav_claim(
  vault_id: PolicyId,
  underlying: Asset,
  state_ref: OutputReference,
  valid_from: Int,
  valid_to: Int,
  gross: Int,
  liab: Int,
  net: Int,
) -> Data {
  let und_d: Data = underlying
  let sr_d: Data = state_ref
  builtin.constr_data(
    1,
    [
      builtin.b_data(vault_id),
      und_d,
      builtin.constr_data(0, [sr_d]),
      builtin.constr_data(
        0,
        [builtin.i_data(valid_from), builtin.i_data(valid_to)],
      ),
      builtin.i_data(gross),
      builtin.i_data(liab),
      builtin.i_data(net),
    ],
  )
}

fn mk_adapter_tx(
  underlying: Asset,
  state_datum: Data,
  cip113_d: Data,
  state_in_val: Value,
  state_out_val: Value,
  action_in_val: Value,
  action_out_val: Value,
  action_in_datum: Data,
  action_out_datum: Data,
  mint_val: Value,
  managed_action_d: Data,
  tx_upper: Int,
) -> (LiqwidAdapterRedeemer, Transaction) {
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 1 }
  let action_ref = OutputReference { transaction_id: h_tx_b, output_index: 4 }
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: state_in_val,
        datum: InlineDatum(mk_state_datum_d(h_vault, 500_000_000, [])),
        reference_script: None,
      },
    }
  let action_in =
    Input {
      output_reference: action_ref,
      output: Output {
        address: script_addr(mainnet_action_script),
        value: action_in_val,
        datum: InlineDatum(action_in_datum),
        reference_script: None,
      },
    }
  let state_out =
    Output {
      address: script_addr(h_state_guard),
      value: state_out_val,
      datum: InlineDatum(mk_state_datum_d(h_vault, 400_000_000, [])),
      reference_script: None,
    }
  let action_out =
    Output {
      address: script_addr(mainnet_action_script),
      value: action_out_val,
      datum: InlineDatum(action_out_datum),
      reference_script: None,
    }
  let ml_red = mk_managed_redeemer_d(h_vault, state_ref, 0, managed_action_d)
  let red =
    LiqwidAdapterRedeemer {
      vault_id: h_vault,
      action_input_ref: action_ref,
      action_output: 1,
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in, action_in],
      reference_inputs: [
        mk_cfg_ref(underlying, cip113_d),
        ..mk_market_refs(state_datum)
      ],
      outputs: [state_out, action_out],
      mint: mint_val,
      withdrawals: [Pair(Script(h_managed_logic), 0), Pair(Script(h_adapter), 0)],
      redeemers: [Pair(Withdraw(Script(h_managed_logic)), ml_red)],
      validity_range: mk_upper_only_range(tx_upper),
    }
  (red, tx)
}

// ----------------------------------------------------------------------------
// 1. Real Mainnet CBOR Parsing Unit Tests
// ----------------------------------------------------------------------------

test parse_mainnet_supply_market_state() {
  let st = market.parse_market_state(mainnet_supply_state_data())
  and {
    st == LiqwidMarketState {
      last_batch_ms: 1792596257000,
      rate_num: 36917250155085,
      rate_den: 1742755078948898,
      min_ada: 3_000_000,
    },
    market.floor_div(100_000_000 * st.rate_den, st.rate_num) == 4_720_706_638,
  }
}

test parse_mainnet_redeem_market_state() {
  let st = market.parse_market_state(mainnet_redeem_state_data())
  and {
    st == LiqwidMarketState {
      last_batch_ms: 1792611582000,
      rate_num: 5275195230155,
      rate_den: 249024346433476,
      min_ada: 3_000_000,
    },
    // Exact floor(4_720_665_976 * 5_275_195_230_155 / 249_024_346_433_476) == 99_999_999
    // (Mainnet capture claimed 99_999_998, leaving 1 lovelace dust; vault enforces exact floor!)
    market.floor_div(4_720_665_976 * st.rate_num, st.rate_den) == 99_999_999,
  }
}

test parse_mainnet_market_params() {
  let pr = market.parse_market_params(decode_cbor(mainnet_params_cbor))
  pr == LiqwidMarketParams {
    min_value: 81_000_000,
    max_batch_ms: 15_000_000,
    action_script: mainnet_action_script,
  }
}

test parse_mainnet_action_datums() {
  let act_in = market.parse_action_datum(decode_cbor(mainnet_action_in_cbor))
  let act_sup =
    market.parse_action_datum(decode_cbor(mainnet_supply_action_out_cbor))
  let act_red =
    market.parse_action_datum(decode_cbor(mainnet_redeem_action_out_cbor))
  and {
    act_in == LiqwidActionDatum {
      cash_delta: 0,
      q_delta: 0,
      a: 0,
      b: 0,
      c: 0,
      marker: -1663637000,
    },
    act_sup == LiqwidActionDatum {
      cash_delta: 100_000_000,
      q_delta: 4_720_706_638,
      a: 0,
      b: 0,
      c: 0,
      marker: -1663637000,
    },
    act_red == LiqwidActionDatum {
      cash_delta: -99_999_998,
      q_delta: -4_720_665_976,
      a: 0,
      b: 0,
      c: 0,
      marker: -1663637000,
    },
  }
}

// ----------------------------------------------------------------------------
// 2. `liqwid_adapter` Positive & Negative Tests (Ada & NativeAsset USDM)
// ----------------------------------------------------------------------------

test adapter_allocate_ada_at_exact_deadline_passes() {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(h_foreign_receipt, #"4c50", 777)
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(h_foreign_receipt, #"4c50", 777)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_638)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_supply_action_out_cbor),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_allocate_ada_past_deadline_fails() fail {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_638)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_supply_action_out_cbor),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000 + 1,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_unwind_ada_passes() {
  let state_in_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(h_foreign_receipt, #"4c50", 777)
      |> assets.add(mainnet_qada_policy, #"", 5_000_000_000)
  let state_out_val =
    assets.from_lovelace(502_999_999)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(h_foreign_receipt, #"4c50", 777)
      |> assets.add(mainnet_qada_policy, #"", 5_000_000_000 - 4_720_665_976)
  let action_in_val =
    assets.from_lovelace(5_399_386_608_222)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_399_286_608_223)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_redeem_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      mk_action_datum_d(-99_999_999, -4_720_665_976, 0, 0, 0, -1663637000),
      assets.from_asset(mainnet_qada_policy, #"", -4_720_665_976),
      mk_unwind_action_d(99_999_999),
      1792611582000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_unwind_below_min_value_fails() fail {
  let state_in_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 5_000_000_000)
  let state_out_val =
    assets.from_lovelace(502_999_999)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 5_000_000_000 - 4_720_665_976)
  // Action output drops to 80_999_999 (< min_value 81_000_000) -> MUST FAIL
  let action_in_val =
    assets.from_lovelace(180_999_998)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(80_999_999)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_redeem_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      mk_action_datum_d(-99_999_999, -4_720_665_976, 0, 0, 0, -1663637000),
      assets.from_asset(mainnet_qada_policy, #"", -4_720_665_976),
      mk_unwind_action_d(99_999_999),
      1792611582000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_unwind_foreign_receipt_theft_fails() fail {
  let state_in_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(h_foreign_receipt, #"4c50", 777)
      |> assets.add(mainnet_qada_policy, #"", 5_000_000_000)
  // Attacker steals 1 unit of foreign LP receipt during Unwind -> MUST FAIL
  let state_out_val =
    assets.from_lovelace(502_999_999)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(h_foreign_receipt, #"4c50", 776)
      |> assets.add(mainnet_qada_policy, #"", 5_000_000_000 - 4_720_665_976)
  let action_in_val =
    assets.from_lovelace(5_399_386_608_222)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_399_286_608_223)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_redeem_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      mk_action_datum_d(-99_999_999, -4_720_665_976, 0, 0, 0, -1663637000),
      assets.from_asset(mainnet_qada_policy, #"", -4_720_665_976),
      mk_unwind_action_d(99_999_999),
      1792611582000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_allocate_native_usdm_passes() {
  let usdm = NativeAsset { policy: usdm_policy, name: usdm_name }
  let state_in_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(usdm_policy, usdm_name, 500_000_000)
  let state_out_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(usdm_policy, usdm_name, 400_000_000)
      |> assets.add(qusdm_policy, #"", 4_720_706_638)
  let action_in_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(mainnet_action_token_policy, #"", 1)
      |> assets.add(usdm_policy, usdm_name, 5_000_000_000)
  let action_out_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(mainnet_action_token_policy, #"", 1)
      |> assets.add(usdm_policy, usdm_name, 5_100_000_000)
  let (red, tx) =
    mk_adapter_tx(
      usdm,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_supply_action_out_cbor),
      assets.from_asset(qusdm_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    usdm_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_unwind_native_usdm_passes() {
  let usdm = NativeAsset { policy: usdm_policy, name: usdm_name }
  let state_in_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(usdm_policy, usdm_name, 400_000_000)
      |> assets.add(qusdm_policy, #"", 5_000_000_000)
  let state_out_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(usdm_policy, usdm_name, 499_999_999)
      |> assets.add(qusdm_policy, #"", 5_000_000_000 - 4_720_665_976)
  let action_in_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(mainnet_action_token_policy, #"", 1)
      |> assets.add(usdm_policy, usdm_name, 5_000_000_000)
  let action_out_val =
    assets.from_lovelace(3_000_000)
      |> assets.add(mainnet_action_token_policy, #"", 1)
      |> assets.add(usdm_policy, usdm_name, 5_000_000_000 - 99_999_999)
  let (red, tx) =
    mk_adapter_tx(
      usdm,
      mainnet_redeem_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      mk_action_datum_d(-99_999_999, -4_720_665_976, 0, 0, 0, -1663637000),
      assets.from_asset(qusdm_policy, #"", -4_720_665_976),
      mk_unwind_action_d(99_999_999),
      1792611582000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    usdm_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_cip113_underlying_fails() fail {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_638)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      some_d(builtin.constr_data(0, [builtin.b_data(h_state_guard)])),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_supply_action_out_cbor),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_action_marker_tamper_fails() fail {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_638)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      mk_action_datum_d(100_000_000, 4_720_706_638, 0, 0, 0, -999),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_rejects_harvest_action_fails() fail {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let harvest_d =
    builtin.constr_data(
      2,
      [builtin.b_data(h_adapter), builtin.i_data(100_000_000), none_d()],
    )
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_in_val,
      action_in_val,
      action_in_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_action_in_cbor),
      assets.zero,
      harvest_d,
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_allocate_wrong_qtoken_mint_fails() fail {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_639)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      mk_action_datum_d(100_000_000, 4_720_706_639, 0, 0, 0, -1663637000),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_639),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_allocate_foreign_receipt_injection_fails() fail {
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  // Attacker injects an unauthorized foreign token onto StateDatum during Allocate -> MUST FAIL
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_638)
      |> assets.add(h_foreign_receipt, #"4c50", 1)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_supply_action_out_cbor),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

test adapter_publish_returns_false() {
  let c1 = RegisterCredential { credential: Script(h_adapter), deposit: Never }
  let c2 =
    UnregisterCredential { credential: Script(h_adapter), refund: Never }
  let c3 =
    DelegateCredential {
      credential: Script(h_adapter),
      delegate: DelegateBlockProduction { stake_pool: h_state_guard },
    }
  let zero_d: Data = 0
  and {
    !liqwid_adapter.liqwid_adapter.publish(
      ada_config(),
      h_managed_logic,
      zero_d,
      c1,
      transaction.placeholder,
    ),
    !liqwid_adapter.liqwid_adapter.publish(
      ada_config(),
      h_managed_logic,
      zero_d,
      c2,
      transaction.placeholder,
    ),
    !liqwid_adapter.liqwid_adapter.publish(
      ada_config(),
      h_managed_logic,
      zero_d,
      c3,
      transaction.placeholder,
    ),
  }
}

test adapter_decoy_wrong_managed_logic_fails() fail {
  // [C-1] Decoy vault with cfg.managed_logic != expected_managed_logic MUST fail
  // even if the decoy managed_logic (and the canonical one) both appear in tx.withdrawals.
  let state_in_val =
    assets.from_lovelace(503_000_000)
      |> assets.add(h_vault, token_state, 1)
  let state_out_val =
    assets.from_lovelace(403_000_000)
      |> assets.add(h_vault, token_state, 1)
      |> assets.add(mainnet_qada_policy, #"", 4_720_706_638)
  let action_in_val =
    assets.from_lovelace(5_397_212_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let action_out_val =
    assets.from_lovelace(5_397_312_761_227)
      |> assets.add(mainnet_action_token_policy, #"", 1)
  let (red, base_tx) =
    mk_adapter_tx(
      Ada,
      mainnet_supply_state_data(),
      none_d(),
      state_in_val,
      state_out_val,
      action_in_val,
      action_out_val,
      decode_cbor(mainnet_action_in_cbor),
      decode_cbor(mainnet_supply_action_out_cbor),
      assets.from_asset(mainnet_qada_policy, #"", 4_720_706_638),
      mk_allocate_action_d(100_000_000, 1),
      1792596257000 + 15_000_000,
    )
  let decoy_cfg_ref =
    Input {
      output_reference: OutputReference {
        transaction_id: h_tx_a,
        output_index: 0,
      },
      output: Output {
        address: script_addr(h_config_guard),
        value: assets.from_lovelace(3_000_000)
          |> assets.add(h_vault, token_config, 1),
        datum: InlineDatum(
          mk_config_datum_with_ml_d(
            h_vault,
            Ada,
            none_d(),
            60_000_000,
            h_fake_managed_logic,
          ),
        ),
        reference_script: None,
      },
    }
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 1 }
  let fake_ml_red =
    mk_managed_redeemer_d(
      h_vault,
      state_ref,
      0,
      mk_allocate_action_d(100_000_000, 1),
    )
  let tx =
    Transaction {
      ..base_tx,
      reference_inputs: [
        decoy_cfg_ref,
        ..mk_market_refs(mainnet_supply_state_data())
      ],
      withdrawals: [
        Pair(Script(h_fake_managed_logic), 0),
        Pair(Script(h_managed_logic), 0),
        Pair(Script(h_adapter), 0),
      ],
      redeemers: [
        Pair(Withdraw(Script(h_fake_managed_logic)), fake_ml_red),
        Pair(Withdraw(Script(h_managed_logic)), fake_ml_red),
      ],
    }
  liqwid_adapter.liqwid_adapter.withdraw(
    ada_config(),
    h_managed_logic,
    red,
    Script(h_adapter),
    tx,
  )
}

// ----------------------------------------------------------------------------
// 3. `liqwid_valuation` Positive & Negative Tests (AssetPrice & PortfolioNAV)
// ----------------------------------------------------------------------------

test valuation_asset_price_ada_passes() {
  let deadline = 1792596257000 + 15_000_000
  let claim =
    mk_asset_price_claim(
      ada_config(),
      1792596257000,
      deadline,
      [
        // Tag 0: ConvertToShares(100_000_000 -> 4_720_706_638)
        builtin.constr_data(
          0,
          [builtin.i_data(100_000_000), builtin.i_data(4_720_706_638)],
        ),
        // Tag 1: ConvertToAssets(4_720_706_638 -> 99_999_999)
        builtin.constr_data(
          1,
          [builtin.i_data(4_720_706_638), builtin.i_data(99_999_999)],
        ),
        // Tag 5: PreviewRedeem(4_720_706_638 -> 99_999_999)
        builtin.constr_data(
          5,
          [builtin.i_data(4_720_706_638), builtin.i_data(99_999_999)],
        ),
      ],
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: mk_market_refs(mainnet_supply_state_data()),
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792596257000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_asset_price_native_usdm_passes() {
  let deadline = 1792611582000 + 15_000_000
  let claim =
    mk_asset_price_claim(
      usdm_config(),
      1792611582000,
      deadline,
      [
        builtin.constr_data(
          5,
          [builtin.i_data(4_720_665_976), builtin.i_data(99_999_999)],
        ),
      ],
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: mk_market_refs(mainnet_redeem_state_data()),
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    usdm_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_asset_price_duplicate_query_fails() fail {
  let deadline = 1792596257000 + 15_000_000
  let dup =
    builtin.constr_data(
      1,
      [builtin.i_data(4_720_706_638), builtin.i_data(99_999_999)],
    )
  let claim =
    mk_asset_price_claim(ada_config(), 1792596257000, deadline, [dup, dup])
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: mk_market_refs(mainnet_supply_state_data()),
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792596257000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_asset_price_unsupported_tag_fails() fail {
  let deadline = 1792596257000 + 15_000_000
  // Tag 2 (PreviewDeposit) is NOT supported by liqwid_valuation -> MUST FAIL
  let claim =
    mk_asset_price_claim(
      ada_config(),
      1792596257000,
      deadline,
      [
        builtin.constr_data(
          2,
          [builtin.i_data(100_000_000), builtin.i_data(4_720_706_638)],
        ),
      ],
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: mk_market_refs(mainnet_supply_state_data()),
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792596257000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_portfolio_nav_ada_passes() {
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(253_000_000)
          |> assets.add(h_vault, token_state, 1)
          |> assets.add(mainnet_qada_policy, #"", 4_720_665_976),
        datum: InlineDatum(mk_state_datum_d(h_vault, 250_000_000, [])),
        reference_script: None,
      },
    }
  // gross = 250_000_000 + 99_999_998 = 349_999_998
  let claim =
    mk_portfolio_nav_claim(
      h_vault,
      Ada,
      state_ref,
      1792611582000,
      deadline,
      349_999_999,
      0,
      349_999_999,
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(Ada, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_portfolio_nav_native_usdm_passes() {
  let usdm = NativeAsset { policy: usdm_policy, name: usdm_name }
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(3_000_000)
          |> assets.add(h_vault, token_state, 1)
          |> assets.add(usdm_policy, usdm_name, 250_000_000)
          |> assets.add(qusdm_policy, #"", 4_720_665_976),
        datum: InlineDatum(mk_state_datum_d(h_vault, 250_000_000, [])),
        reference_script: None,
      },
    }
  let claim =
    mk_portfolio_nav_claim(
      h_vault,
      usdm,
      state_ref,
      1792611582000,
      deadline,
      349_999_999,
      0,
      349_999_999,
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(usdm, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    usdm_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_portfolio_nav_zero_qtoken_passes() {
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(253_000_000)
          |> assets.add(h_vault, token_state, 1),
        datum: InlineDatum(mk_state_datum_d(h_vault, 250_000_000, [])),
        reference_script: None,
      },
    }
  let claim =
    mk_portfolio_nav_claim(
      h_vault,
      Ada,
      state_ref,
      1792611582000,
      deadline,
      250_000_000,
      0,
      250_000_000,
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(Ada, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_portfolio_nav_stray_unpriced_token_fails() fail {
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  // Stray unpriced token on StateDatum -> MUST FAIL exhaustiveness
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(253_000_000)
          |> assets.add(h_vault, token_state, 1)
          |> assets.add(mainnet_qada_policy, #"", 4_720_665_976)
          |> assets.add(h_foreign_receipt, #"4c50", 1),
        datum: InlineDatum(mk_state_datum_d(h_vault, 250_000_000, [])),
        reference_script: None,
      },
    }
  let claim =
    mk_portfolio_nav_claim(
      h_vault,
      Ada,
      state_ref,
      1792611582000,
      deadline,
      349_999_999,
      0,
      349_999_999,
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(Ada, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_portfolio_nav_nonempty_slots_fails() fail {
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  let dummy_slot = builtin.constr_data(0, [builtin.b_data(h_tx_a)])
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(253_000_000)
          |> assets.add(h_vault, token_state, 1)
          |> assets.add(mainnet_qada_policy, #"", 4_720_665_976),
        datum: InlineDatum(mk_state_datum_d(h_vault, 250_000_000, [dummy_slot])),
        reference_script: None,
      },
    }
  let claim =
    mk_portfolio_nav_claim(
      h_vault,
      Ada,
      state_ref,
      1792611582000,
      deadline,
      349_999_999,
      0,
      349_999_999,
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(Ada, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_portfolio_nav_nonzero_liabilities_fails() fail {
  // [M-1] Non-zero ManagedState.liabilities MUST be rejected by liqwid_valuation
  // so recorded off-chain liabilities can never be silently wiped to 0.
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(253_000_000)
          |> assets.add(h_vault, token_state, 1)
          |> assets.add(mainnet_qada_policy, #"", 4_720_665_976),
        datum: InlineDatum(
          mk_state_datum_with_liab_d(h_vault, 250_000_000, 1_000_000, []),
        ),
        reference_script: None,
      },
    }
  let claim =
    mk_portfolio_nav_claim(
      h_vault,
      Ada,
      state_ref,
      1792611582000,
      deadline,
      349_999_999,
      0,
      349_999_999,
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(Ada, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_deadline_exceeded_fails() fail {
  let deadline = 1792611582000 + 15_000_000
  let claim =
    mk_asset_price_claim(
      ada_config(),
      1792611582000,
      deadline + 1,
      [
        builtin.constr_data(
          1,
          [builtin.i_data(4_720_665_976), builtin.i_data(99_999_999)],
        ),
      ],
    )
  let env = mk_valuation_envelope([claim])
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: mk_market_refs(mainnet_redeem_state_data()),
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_combined_asset_price_and_nav_passes() {
  let deadline = 1792611582000 + 15_000_000
  let state_ref = OutputReference { transaction_id: h_tx_a, output_index: 2 }
  let state_in =
    Input {
      output_reference: state_ref,
      output: Output {
        address: script_addr(h_state_guard),
        value: assets.from_lovelace(253_000_000)
          |> assets.add(h_vault, token_state, 1)
          |> assets.add(mainnet_qada_policy, #"", 4_720_665_976),
        datum: InlineDatum(mk_state_datum_d(h_vault, 250_000_000, [])),
        reference_script: None,
      },
    }
  let c_price =
    mk_asset_price_claim(
      ada_config(),
      1792611582000,
      deadline,
      [
        builtin.constr_data(
          5,
          [builtin.i_data(4_720_665_976), builtin.i_data(99_999_999)],
        ),
      ],
    )
  let c_nav =
    mk_portfolio_nav_claim(
      h_vault,
      Ada,
      state_ref,
      1792611582000,
      deadline,
      349_999_999,
      0,
      349_999_999,
    )
  let env = mk_valuation_envelope([c_price, c_nav])
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [state_in],
      reference_inputs: [
        mk_cfg_ref(Ada, none_d()),
        ..mk_market_refs(mainnet_redeem_state_data())
      ],
      withdrawals: [Pair(Script(h_valuation), 0)],
      validity_range: mk_half_open_range(1792611582000, deadline),
    }
  liqwid_valuation.liqwid_valuation.withdraw(
    ada_config(),
    env,
    Script(h_valuation),
    tx,
  )
}

test valuation_publish_returns_false() {
  let c1 =
    RegisterCredential { credential: Script(h_valuation), deposit: Never }
  let c2 =
    UnregisterCredential { credential: Script(h_valuation), refund: Never }
  let c3 =
    DelegateCredential {
      credential: Script(h_valuation),
      delegate: DelegateBlockProduction { stake_pool: h_state_guard },
    }
  let zero_d: Data = 0
  and {
    !liqwid_valuation.liqwid_valuation.publish(
      ada_config(),
      zero_d,
      c1,
      transaction.placeholder,
    ),
    !liqwid_valuation.liqwid_valuation.publish(
      ada_config(),
      zero_d,
      c2,
      transaction.placeholder,
    ),
    !liqwid_valuation.liqwid_valuation.publish(
      ada_config(),
      zero_d,
      c3,
      transaction.placeholder,
    ),
  }
}
