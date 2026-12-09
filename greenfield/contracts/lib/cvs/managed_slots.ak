/// Tier-2 `PositionSlot` lifecycle helpers for `managed_logic` (`CVS-MANAGED §1.2, §3.2–§3.5`).
/// Operates directly on raw `Data` / `List<Data>` (eliminating `PositionSlot` & `Option<PositionSlot>`
/// runtime decoders) while enforcing slot capacity (`<= 16`), unique 32-byte `slot_id`, adapter binding,
/// finite future deadlines, cross-adapter rebalance co-validation, and permissionless
/// post-deadline unwind detection.

use aiken/builtin
use aiken/collection/list
use cardano/transaction.{Transaction}
use cvs/auth
use cvs/constants
use cvs/math

/// Verify raw `BData(adapter_hash)` is allowlisted (in raw `List<Data>`) and invoked via withdraw-zero.
pub fn require_adapter_d(
  allowed_adapters_d: List<Data>,
  adapter_hash_d: Data,
  tx: Transaction,
) -> Bool {
  list.has(allowed_adapters_d, adapter_hash_d) && auth.has_withdraw_zero(
    tx,
    builtin.un_b_data(adapter_hash_d),
  )
}

fn raw_slot_id(slot_d: Data) -> Data {
  builtin.head_list(builtin.snd_pair(builtin.un_constr_data(slot_d)))
}

fn slot_exists_raw(slots: List<Data>, sid_d: Data) -> Bool {
  list.any(slots, fn(s_d) { raw_slot_id(s_d) == sid_d })
}

/// Validate structural & deadline invariants for a raw `PositionSlot` `Data` record.
/// Returns `(sid_d, deployed_principal)` on success; fails closed on any violation.
pub fn validate_new_slot_d(
  slot_d: Data,
  exp_adapter_d: Data,
  tx_upper_opt: Option<Int>,
) -> (Data, Int) {
  let Pair(tag, fields) = builtin.un_constr_data(slot_d)
  expect tag == 0
  expect [sid_d, ah_d, prin_d, dl_d] = fields
  let prin = builtin.un_i_data(prin_d)
  let dl_ok =
    when builtin.un_constr_data(dl_d) is {
      Pair(1, []) -> True
      Pair(0, [dl_i_d]) ->
        when tx_upper_opt is {
          Some(tx_u) -> {
            let dl = builtin.un_i_data(dl_i_d)
            dl >= 0 && tx_u < dl && dl <= constants.posix_ms_max
          }
          None -> False
        }
      _ -> False
    }
  expect
    auth.valid_hash32(builtin.un_b_data(sid_d)) && ah_d == exp_adapter_d && math.valid_uqty(
      prin,
    ) && dl_ok
  (sid_d, prin)
}

/// Single-pass uniqueness check, `< max_position_slots` capacity check, and tail append on raw `List<Data>`.
fn append_unique_bounded(
  slots: List<Data>,
  sid_d: Data,
  new_d: Data,
  count: Int,
) -> List<Data> {
  when slots is {
    [] -> {
      expect count < constants.max_position_slots
      [new_d]
    }
    [head, ..tail] -> {
      expect raw_slot_id(head) != sid_d
      [head, ..append_unique_bounded(tail, sid_d, new_d, count + 1)]
    }
  }
}

fn append_slot_raw(
  slots_raw: List<Data>,
  slot_d: Data,
  exp_adapter_d: Data,
  tx_upper_opt: Option<Int>,
) -> List<Data> {
  let (sid_d, _) = validate_new_slot_d(slot_d, exp_adapter_d, tx_upper_opt)
  append_unique_bounded(slots_raw, sid_d, slot_d, 0)
}

/// Find slot matching `sid_d`, verify `exp_adapter_d`, and either remove (`None`) or replace in-place (`Some`).
/// Returns `(old_principal_d, old_deadline_d, next_slots)` — fails if absent or adapter mismatch.
fn update_slot_raw(
  slots: List<Data>,
  sid_d: Data,
  exp_adapter_d: Data,
  replacement: Option<Data>,
) -> (Data, Data, List<Data>) {
  when slots is {
    [] -> fail
    [head, ..tail] -> {
      let Pair(tag, fields) = builtin.un_constr_data(head)
      expect tag == 0
      expect [h_sid_d, h_ad_d, h_prin_d, h_dl_d] = fields
      if h_sid_d == sid_d {
        expect h_ad_d == exp_adapter_d
        let next_tail =
          when replacement is {
            None -> tail
            Some(new_d) -> [new_d, ..tail]
          }
        (h_prin_d, h_dl_d, next_tail)
      } else {
        let (p, dl, rest) =
          update_slot_raw(tail, sid_d, exp_adapter_d, replacement)
        (p, dl, [head, ..rest])
      }
    }
  }
}

/// Validate `Allocate` slot update (`CVS-MANAGED §3.2` item 6) from raw `Option<PositionSlot>` Data.
/// - `None` (`Constr 1 []`): Tier-1 fungible receipt mode (slots unchanged).
/// - `Some(slot_d)` (`Constr 0 [slot_d]`): `len < 16`, unique `slot_id`, `slot.adapter_hash == adapter_hash`,
///   `slot.deployed_principal == amount`, finite `tx_upper < dl` if deadline set, appended.
pub fn check_allocate_slot(
  slots_raw: List<Data>,
  adapter_hash_d: Data,
  amount: Int,
  new_slot_opt_d: Data,
  tx_upper_opt: Option<Int>,
) -> List<Data> {
  when builtin.un_constr_data(new_slot_opt_d) is {
    Pair(1, []) -> slots_raw
    Pair(0, [slot_d]) -> {
      let (sid_d, prin) =
        validate_new_slot_d(slot_d, adapter_hash_d, tx_upper_opt)
      expect prin == amount
      append_unique_bounded(slots_raw, sid_d, slot_d, 0)
    }
    _ -> fail
  }
}

/// Validate `Unwind` slot transition (`CVS-MANAGED §3.3` items 2–3) from raw `Data` options.
/// Returns `(next_slots_raw, is_post_deadline_recovery, receipt_mode)`:
/// - Enforces no-op guard (`returned_assets > 0 || closed_slot_id != None || new_or_updated_slot != None`).
/// - Handles all 4 legal transitions:
///   1. `(Some(sid), None)`: Full Tier-2 closure (`receipt_mode = 2`, exact Tier-1 preservation; may be permissionless post-deadline recovery if `tx_lower >= dl`).
///   2. `(Some(sid), Some(upd))`: Partial Tier-2 unwind (`receipt_mode = 2`, `0 <= upd.deployed_principal < old.deployed_principal`).
///   3. `(None, Some(new_s))`: Tier-1 receipt -> Tier-2 async withdraw order (`receipt_mode = 0`, `len < 16`, appended).
///   4. `(None, None)`: Tier-1 atomic unwind (`receipt_mode = 0`, `returned_assets >= 1`).
pub fn check_unwind_slots(
  slots_raw: List<Data>,
  adapter_hash_d: Data,
  returned_assets: Int,
  closed_slot_id_d: Data,
  new_or_updated_slot_d: Data,
  tx_lower_opt: Option<Int>,
  tx_upper_opt: Option<Int>,
) -> (List<Data>, Bool, Int) {
  when builtin.un_constr_data(closed_slot_id_d) is {
    Pair(0, [sid_d]) ->
      when builtin.un_constr_data(new_or_updated_slot_d) is {
        Pair(1, []) -> {
          let (_old_prin_d, old_dl_d, remaining) =
            update_slot_raw(slots_raw, sid_d, adapter_hash_d, None)
          let is_post_deadline =
            when builtin.un_constr_data(old_dl_d) is {
              Pair(0, [dl_d]) ->
                when tx_lower_opt is {
                  Some(tx_l) -> tx_l >= builtin.un_i_data(dl_d)
                  None -> False
                }
              Pair(1, []) -> False
              _ -> fail
            }
          (remaining, is_post_deadline, 2)
        }
        Pair(0, [upd_d]) -> {
          let (upd_sid_d, upd_p) =
            validate_new_slot_d(upd_d, adapter_hash_d, tx_upper_opt)
          let (old_prin_d, _old_dl_d, replaced) =
            update_slot_raw(slots_raw, sid_d, adapter_hash_d, Some(upd_d))
          expect upd_p < builtin.un_i_data(old_prin_d)
          expect upd_sid_d == sid_d || !slot_exists_raw(slots_raw, upd_sid_d)
          (replaced, False, 2)
        }
        _ -> fail
      }
    Pair(1, []) ->
      when builtin.un_constr_data(new_or_updated_slot_d) is {
        Pair(0, [new_s_d]) ->
          (
            append_slot_raw(slots_raw, new_s_d, adapter_hash_d, tx_upper_opt),
            False,
            0,
          )
        Pair(1, []) -> {
          expect returned_assets >= 1
          (slots_raw, False, 0)
        }
        _ -> fail
      }
    _ -> fail
  }
}

/// Validate `Rebalance` slot transition & cross-adapter co-validation (`CVS-MANAGED §3.5` items 2–3).
/// If `new_slot == Some(ns)` and `ns.adapter_hash != adapter_hash`, enforces that `ns.adapter_hash`
/// is ALSO in `allowed_adapters_d` AND invoked via `Withdraw(Script(ns.adapter_hash)) == 0`.
pub fn check_rebalance_slots(
  slots_raw: List<Data>,
  adapter_hash_d: Data,
  closed_slot_id_d: Data,
  new_slot_opt_d: Data,
  allowed_adapters_d: List<Data>,
  tx: Transaction,
  tx_upper_opt: Option<Int>,
) -> List<Data> {
  let remaining =
    when builtin.un_constr_data(closed_slot_id_d) is {
      Pair(1, []) -> slots_raw
      Pair(0, [sid_d]) -> {
        let (_, _, rem) =
          update_slot_raw(slots_raw, sid_d, adapter_hash_d, None)
        rem
      }
      _ -> fail
    }
  when builtin.un_constr_data(new_slot_opt_d) is {
    Pair(1, []) -> remaining
    Pair(0, [ns_d]) -> {
      let Pair(ns_tag, ns_fields) = builtin.un_constr_data(ns_d)
      expect ns_tag == 0
      expect [_, ns_ah_d, ..] = ns_fields
      expect
        ns_ah_d == adapter_hash_d || require_adapter_d(
          allowed_adapters_d,
          ns_ah_d,
          tx,
        )
      append_slot_raw(remaining, ns_d, ns_ah_d, tx_upper_opt)
    }
    _ -> fail
  }
}
