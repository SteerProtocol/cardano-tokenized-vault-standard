/// Merged acyclic multi-purpose Claim Script (`spend` + O(N) `withdraw` + `publish { False }`)
/// (`CVS-ASYNC §5`).
/// - Eliminates circular hash dependency via dynamic `own_hash`!
/// - Permissionlessly delivers 1..32 `ClaimDatum` UTxOs across arbitrary vaults in O(|I| + N).
/// - Enforces mandatory `InlineDatum(entry.claim_ref)` cross-script double-satisfaction defense,
///   componentwise value + `topup_lovelace` preservation, and exhaustive global CIP-113 `ClaimEscrowDatum`
///   conservation + anti-orphaning guard.

use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, OutputReference, Transaction}
use cvs/auth
use cvs/cip113
use cvs/constants
use cvs/custody
use cvs/math
use cvs/types.{
  Ada, ClaimDatum, ClaimLogicRedeemer, DelegateToLogic, DeliverEntry,
  GuardRedeemer, NativeAsset, tag_claim_datum, unwrap_tagged,
}

validator claim_script {
  /// O(1) dynamic self-delegation (zero hardcoded peer hashes, zero State/Config contention!).
  spend(
    _datum: Option<Data>,
    redeemer: GuardRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own_in = auth.find_input(tx, own_ref)
    expect Script(own_hash) = own_in.output.address.payment_credential
    expect DelegateToLogic { logic_script } = redeemer
    logic_script == own_hash && auth.has_withdraw_zero(tx, own_hash)
  }

  /// Single-pass O(|I| + N) multi-vault delivery with global CIP-113 ClaimEscrowDatum conservation.
  withdraw(
    redeemer: ClaimLogicRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect redeemer.magic == constants.magic
    expect redeemer.wire_version == constants.wire_version
    let n = list.length(redeemer.entries)
    expect n >= 1 && n <= constants.max_claim_delivery
    // Strict ascending claim_ref ordering & pairwise disjoint receiver_output indices
    expect entries_strictly_sorted(redeemer.entries)
    let out_indices = list.map(redeemer.entries, fn(e) { e.receiver_output })
    expect list.length(list.unique(out_indices)) == n
    // Exact 1-to-1 coverage of ALL inputs locked at Script(own_hash)
    let claim_inputs =
      list.filter(
        tx.inputs,
        fn(i) { i.output.address.payment_credential == Script(own_hash) },
      )
    expect list.length(claim_inputs) == n
    let esc_inputs =
      list.filter(
        tx.inputs,
        fn(i) { cip113.is_guard_staked_input(i, own_hash) },
      )
    // Validate every pair (claim_input, deliver_entry) and count matched CIP-113 companion escrows
    let matched_esc_count =
      validate_deliveries(tx, own_hash, claim_inputs, redeemer.entries, 0)
    // Exhaustive global conservation: ZERO unmatched CIP-113 companion escrow inputs allowed!
    matched_esc_count == list.length(esc_inputs)
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}

fn entries_strictly_sorted(entries: List<DeliverEntry>) -> Bool {
  when entries is {
    [] -> True
    [_] -> True
    [a, b, ..rest] ->
      auth.out_ref_lt(a.claim_ref, b.claim_ref) && entries_strictly_sorted(
        [b, ..rest],
      )
  }
}

fn validate_deliveries(
  tx: Transaction,
  own_hash: ByteArray,
  claim_inputs: List<Input>,
  entries: List<DeliverEntry>,
  matched_esc: Int,
) -> Int {
  when (claim_inputs, entries) is {
    ([], []) -> matched_esc
    ([c_in, ..rest_c], [entry, ..rest_e]) -> {
      expect c_in.output_reference == entry.claim_ref
      expect math.valid_uqty(entry.topup_lovelace)
      expect InlineDatum(raw) = c_in.output.datum
      expect ClaimDatum {
        magic,
        wire_version,
        request_ref,
        asset,
        economic_quantity,
        receiver,
        carried_lovelace,
        ..
      }: ClaimDatum = unwrap_tagged(raw, tag_claim_datum)
      expect magic == constants.magic && wire_version == constants.wire_version
      expect math.valid_uqty_pos(economic_quantity)
      expect math.valid_uqty(carried_lovelace)
      // Locate unique paired CIP-113 ClaimEscrowDatum if present
      let esc_opt =
        cip113.find_paired_claim_escrow(
          tx,
          entry.claim_ref,
          request_ref,
          own_hash,
        )
      // Mandatory companion presence (anti-orphaning guard!)
      let claim_asset_qty = auth.asset_quantity(c_in.output.value, asset)
      let (combined_val, esc_ada, next_matched) =
        when esc_opt is {
          Some(esc_in) ->
            (
              assets.merge(c_in.output.value, esc_in.output.value),
              assets.lovelace_of(esc_in.output.value),
              matched_esc + 1,
            )
          None -> {
            expect claim_asset_qty >= economic_quantity
            (c_in.output.value, 0, matched_esc)
          }
        }
      let required_val =
        assets.add(combined_val, "", "", entry.topup_lovelace)
      let out = auth.output_at(tx, entry.receiver_output)
      let tag_d: Data = entry.claim_ref
      expect out.address == receiver
      expect auth.has_inline_datum_tag(out, tag_d)
      expect custody.value_contains(out.value, required_val)
      // Defense-in-depth economic floor check
      let econ_floor_ok =
        when asset is {
          Ada ->
            assets.lovelace_of(out.value) >= economic_quantity + carried_lovelace + entry.topup_lovelace
          NativeAsset { policy, name } ->
            assets.quantity_of(out.value, policy, name) >= economic_quantity && assets.lovelace_of(
              out.value,
            ) >= carried_lovelace + esc_ada + entry.topup_lovelace
        }
      expect econ_floor_ok
      validate_deliveries(tx, own_hash, rest_c, rest_e, next_matched)
    }
    _ -> fail @"claim_inputs and entries length mismatch"
  }
}
