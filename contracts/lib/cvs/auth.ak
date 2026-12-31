/// Authorization (`RoleAuth`), validity interval normalization, datum-tagged payouts,
/// Config/State lookup, and partial `unConstrData` redeemer binding (`CVS-CORE §2–§3`).

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite, Interval, IntervalBound}
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Withdraw,
}
use cvs/constants
use cvs/types.{
  Ada, AllowlistedSettlers, Asset, CapabilityNft, ConfigDatum, Key, ModuleSet,
  NativeAsset, OpenAnySettler, PauseState, RoleAuth, SettlerPolicy, StateDatum,
  WithdrawScript, decode_modules, tag_state_datum, unwrap_tagged,
}

/// Evaluate bounded, non-recursive `RoleAuth` (`CVS-CORE §3`).
pub fn satisfies_role(auth: RoleAuth, tx: Transaction) -> Bool {
  when auth is {
    Key { vkh } -> list.has(tx.extra_signatories, vkh)
    WithdrawScript { script_hash } ->
      pairs.has_key(tx.withdrawals, Script(script_hash))
    CapabilityNft { policy, name } ->
      list.any(
        tx.inputs,
        fn(inp) { assets.quantity_of(inp.output.value, policy, name) >= 1 },
      )
  }
}

pub fn satisfies_settler(policy: SettlerPolicy, tx: Transaction) -> Bool {
  when policy is {
    OpenAnySettler -> True
    AllowlistedSettlers { allowed } ->
      list.any(allowed, fn(auth) { satisfies_role(auth, tx) })
  }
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

/// Effective pause flags & auto-clear evaluation (`CVS-CORE §7.3`).
/// Returns `(effective_flags, next_pause)` where expired pauses auto-clear to `None`.
pub fn eval_pause(
  pause: Option<PauseState>,
  tx_lower_opt: Option<Int>,
) -> (Int, Option<PauseState>) {
  when pause is {
    None -> (0, None)
    Some(p) ->
      when tx_lower_opt is {
        Some(l) ->
          if l >= p.expires_at {
            (0, None)
          } else {
            (p.flags, Some(p))
          }
        None -> (p.flags, Some(p))
      }
  }
}

/// Resolve input by `OutputReference`.
pub fn find_input(tx: Transaction, ref: OutputReference) -> Input {
  expect Some(inp) = transaction.find_input(tx.inputs, ref)
  inp
}

/// Resolve output by bounded index.
pub fn output_at(tx: Transaction, idx: Int) -> Output {
  expect idx >= 0
  expect Some(out) = list.at(tx.outputs, idx)
  out
}

/// Resolve withdraw-zero redeemer for `Script(script_hash)` verifying amount == 0.
pub fn withdraw_zero_redeemer(tx: Transaction, script_hash: ByteArray) -> Data {
  expect Some(0) = pairs.get_first(tx.withdrawals, Script(script_hash))
  expect Some(raw) = pairs.get_first(tx.redeemers, Withdraw(Script(script_hash)))
  raw
}

/// Assert `Script(script_hash)` is invoked via withdraw-zero (`amount == 0`).
pub fn has_withdraw_zero(tx: Transaction, script_hash: ByteArray) -> Bool {
  pairs.get_first(tx.withdrawals, Script(script_hash)) == Some(0)
}

/// Extract uniform prefix `(vault_id, state_input_ref)` from fields `[2]` and `[3]`
/// of any state-operating logic redeemer (`sync`, `batch`, `admin`, `managed`, `epoch`).
pub fn logic_redeemer_binding(raw_redeemer: Data) -> (PolicyId, OutputReference) {
  let Pair(tag, fields) = builtin.un_constr_data(raw_redeemer)
  expect tag == 0
  expect [magic_d, ver_d, vault_d, ref_d, ..] = fields
  expect magic: ByteArray = magic_d
  expect ver: Int = ver_d
  expect magic == constants.magic && ver == constants.wire_version
  expect vault_id: PolicyId = vault_d
  expect state_ref: OutputReference = ref_d
  (vault_id, state_ref)
}

/// Single shared ConfigDatum decoder (avoids duplicating `expect_ConfigDatum` UPLC codegen!).
pub fn decode_config_datum(raw: Data) -> ConfigDatum {
  expect cfg: ConfigDatum = raw
  expect cfg.magic == constants.magic && cfg.wire_version == constants.wire_version
  cfg
}

/// Shared finder for `1 (vault_id, "CONFIG")` across any input list (`tx.reference_inputs` or `tx.inputs`).
pub fn find_config_in(
  inputs: List<Input>,
  vault_id: PolicyId,
) -> (Input, ConfigDatum, ModuleSet) {
  expect [cfg_in] =
    list.filter(
      inputs,
      fn(i) {
        assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
      },
    )
  expect InlineDatum(raw) = cfg_in.output.datum
  let cfg = decode_config_datum(raw)
  expect cfg.vault_id == vault_id
  let mods = decode_modules(cfg.modules)
  expect cfg_in.output.address.payment_credential == Script(mods.config_guard)
  (cfg_in, cfg, mods)
}

/// Find unique `ConfigDatum` carrying `1 (vault_id, "CONFIG")` strictly in `tx.reference_inputs`
/// (enforces Conway PV10 mutual exclusion: MUST NOT also appear in `tx.inputs`!).
pub fn find_config_ref(
  tx: Transaction,
  vault_id: PolicyId,
) -> (Input, ConfigDatum, ModuleSet) {
  expect
    !list.any(
      tx.inputs,
      fn(i) {
        assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
      },
    )
  find_config_in(tx.reference_inputs, vault_id)
}

/// Find unique `ConfigDatum` carrying `1 (vault_id, "CONFIG")` strictly in `tx.inputs`
/// (enforces Conway PV10 mutual exclusion: MUST NOT also appear in `tx.reference_inputs`!).
pub fn find_config_input(
  tx: Transaction,
  vault_id: PolicyId,
) -> (Input, ConfigDatum, ModuleSet) {
  expect
    !list.any(
      tx.reference_inputs,
      fn(i) {
        assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
      },
    )
  find_config_in(tx.inputs, vault_id)
}

/// Decode `StateDatum` after Role-Before-Datum beacon verification (`1 (vault_id, "STATE")`).
pub fn decode_state_output(out: Output, vault_id: PolicyId) -> StateDatum {
  expect assets.quantity_of(out.value, vault_id, constants.token_state) == 1
  expect InlineDatum(raw) = out.datum
  expect st: StateDatum = unwrap_tagged(raw, tag_state_datum)
  expect st.magic == constants.magic && st.wire_version == constants.wire_version
  expect st.vault_id == vault_id
  st
}

/// Verify an output carries an exact inline datum tag (cross-script double-satisfaction defense!).
pub fn has_inline_datum_tag(out: Output, expected_tag: Data) -> Bool {
  when out.datum is {
    InlineDatum(actual) -> actual == expected_tag
    _ -> False
  }
}

/// Verify an address is native Plutus V3 Enterprise or Base (no legacy Pointer stake credential).
pub fn valid_cvs_address(addr: Address) -> Bool {
  when addr.stake_credential is {
    None -> True
    Some(Inline(_)) -> True
    _ -> False
  }
}

pub fn valid_hash28(b: ByteArray) -> Bool {
  bytearray.length(b) == 28
}

pub fn valid_hash32(b: ByteArray) -> Bool {
  bytearray.length(b) == 32
}

pub fn asset_quantity(val: assets.Value, asset: Asset) -> Int {
  when asset is {
    Ada -> assets.lovelace_of(val)
    NativeAsset { policy, name } -> assets.quantity_of(val, policy, name)
  }
}

/// Canonical OutRef strict ascending comparator `(tx_id_bytes ASC, output_index ASC)`.
pub fn out_ref_lt(a: OutputReference, b: OutputReference) -> Bool {
  when bytearray.compare(a.transaction_id, b.transaction_id) is {
    Less -> True
    Greater -> False
    Equal -> a.output_index < b.output_index
  }
}

/// Check execution_modes lifecycle invariant (`CVS-CORE §8`): at least one entry AND one exit rail.
pub fn valid_execution_modes(modes: Int) -> Bool {
  and {
    modes >= 3,
    modes <= 15,
    ( modes % 2 == 1 ) || ( modes / 4 % 2 == 1 ),
    ( modes / 2 % 2 == 1 ) || ( modes / 8 % 2 == 1 ),
  }
}

pub fn has_bit(mask: Int, bit: Int) -> Bool {
  mask / bit % 2 == 1
}
