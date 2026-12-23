/// CIP-113 Programmable Token helpers (`CVS-ECOSYSTEM §4` + `CVS-ASYNC §2–§5`):
/// - PLB address routing for `fee_recipient`
/// - `RequestEscrowDatum` (Tag 6) & `ClaimEscrowDatum` (Tag 7 / `#6.1280`) pairing
/// - Exhaustive global escrow conservation for `request_guard.withdraw` and `claim_script.withdraw`

use aiken/collection/list
use cardano/address.{Address, Inline, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use cvs/auth
use cvs/constants
use cvs/types.{
  Asset, Cip113Programmable, Cip113ProtocolRef, ClaimEscrowDatum, NativeAsset,
  RecoveryHeader, RequestEscrowDatum, ShareTokenProfile, tag_claim_escrow_datum,
  tag_request_escrow_datum, unwrap_tagged,
}

/// Verify `addr` is a valid CIP-113 PLB recipient address that CANNOT alias the vault's own `custody_addr`:
/// - `payment_credential == Script(pl_base)`
/// - `stake_credential == Some(Inline(cred))` (rejects unspendable Enterprise `None` and legacy `Referenced`)
/// - `cred != Script(forbidden_vault_id)` (Vault-of-Vaults safe: parent `vault_B != vault_A`)
pub fn valid_plb_address(
  addr: Address,
  pl_base: ByteArray,
  forbidden_vault_id: PolicyId,
) -> Bool {
  if addr.payment_credential == Script(pl_base) {
    when addr.stake_credential is {
      Some(Inline(cred)) -> cred != Script(forbidden_vault_id)
      _ -> False
    }
  } else {
    False
  }
}

/// Non-crashing Bool check for `config.valid_config_bundle` (genesis + `ProposeUpdate`).
pub fn valid_cip113_recipient(
  recipient: Address,
  pl_base: ByteArray,
  forbidden_vault_id: PolicyId,
) -> Bool {
  if recipient.payment_credential == Script(pl_base) {
    valid_plb_address(recipient, pl_base, forbidden_vault_id)
  } else {
    recipient.payment_credential != Script(forbidden_vault_id)
  }
}

/// Resolve the valid payout address for `fee_recipient` when claiming a CIP-113 asset.
/// Rejects Enterprise PLB (`stake_credential == None`) and aliasing `custody_addr` (`Script(forbidden_vault_id)`).
pub fn cip113_recipient_address(
  recipient: Address,
  pl_base: ByteArray,
  forbidden_vault_id: PolicyId,
) -> Address {
  let resolved =
    if recipient.payment_credential == Script(pl_base) {
      recipient
    } else {
      Address {
        payment_credential: Script(pl_base),
        stake_credential: Some(Inline(recipient.payment_credential)),
      }
    }
  expect valid_plb_address(resolved, pl_base, forbidden_vault_id)
  resolved
}

/// Resolve the valid `fee_output` address for `ClaimUnderlying` or `ClaimFeeShares`.
pub fn resolve_fee_output_address(
  fee_recipient: Address,
  is_claim_shares: Bool,
  underlying_cip113: Option<Cip113ProtocolRef>,
  share_profile: ShareTokenProfile,
  vault_id: PolicyId,
) -> Address {
  if is_claim_shares {
    when share_profile is {
      Cip113Programmable { protocol, .. } ->
        cip113_recipient_address(
          fee_recipient,
          protocol.programmable_logic_base,
          vault_id,
        )
      _ -> fee_recipient
    }
  } else {
    when underlying_cip113 is {
      Some(proto) ->
        cip113_recipient_address(
          fee_recipient,
          proto.programmable_logic_base,
          vault_id,
        )
      None -> fee_recipient
    }
  }
}

/// Check if an input is a CIP-113 escrow UTxO staked to `Script(guard_hash)`.
pub fn is_guard_staked_input(inp: Input, guard_hash: ByteArray) -> Bool {
  inp.output.address.stake_credential == Some(Inline(Script(guard_hash)))
}

/// Decode `RequestEscrowDatum` (Tag 6) from a CIP-113 request escrow UTxO.
pub fn decode_request_escrow(out: Output) -> (Int, RecoveryHeader) {
  expect InlineDatum(raw) = out.datum
  expect RequestEscrowDatum {
    magic,
    wire_version,
    pair_output_index,
    recovery,
  }: RequestEscrowDatum = unwrap_tagged(raw, tag_request_escrow_datum)
  expect magic == constants.magic && wire_version == constants.wire_version
  (pair_output_index, recovery)
}

/// Decode `ClaimEscrowDatum` (Tag 7 / `#6.1280`) from a CIP-113 claim escrow UTxO.
pub fn decode_claim_escrow(out: Output) -> (Int, OutputReference) {
  expect InlineDatum(raw) = out.datum
  expect ClaimEscrowDatum {
    magic,
    wire_version,
    claim_output_index,
    request_ref,
  }: ClaimEscrowDatum = unwrap_tagged(raw, tag_claim_escrow_datum)
  expect magic == constants.magic && wire_version == constants.wire_version
  (claim_output_index, request_ref)
}

/// Find the unique companion `RequestEscrowDatum` UTxO paired with `req_ref` (same creation `tx_id` & `pair_output_index`).
pub fn find_paired_request_escrow(
  tx: Transaction,
  req_ref: OutputReference,
  request_guard_hash: ByteArray,
  pl_base: ByteArray,
) -> Option<Input> {
  let escrow_addr =
    Address {
      payment_credential: Script(pl_base),
      stake_credential: Some(Inline(Script(request_guard_hash))),
    }
  let matches =
    list.filter(
      tx.inputs,
      fn(i) {
        if i.output.address == escrow_addr && i.output_reference.transaction_id == req_ref.transaction_id {
          let (pair_idx, _) = decode_request_escrow(i.output)
          pair_idx == req_ref.output_index
        } else {
          False
        }
      },
    )
  when matches is {
    [] -> None
    [single] -> Some(single)
    _ -> fail @"duplicate paired RequestEscrowDatum input"
  }
}

/// Find the unique companion `ClaimEscrowDatum` UTxO paired with `(claim_ref, request_ref)`.
pub fn find_paired_claim_escrow(
  tx: Transaction,
  claim_ref: OutputReference,
  request_ref: OutputReference,
  claim_script_hash: ByteArray,
) -> Option<Input> {
  let matches =
    list.filter(
      tx.inputs,
      fn(i) {
        if is_guard_staked_input(i, claim_script_hash) && i.output_reference.transaction_id == claim_ref.transaction_id {
          let (claim_idx, esc_req_ref) = decode_claim_escrow(i.output)
          claim_idx == claim_ref.output_index && esc_req_ref == request_ref
        } else {
          False
        }
      },
    )
  when matches is {
    [] -> None
    [single] -> Some(single)
    _ -> fail @"duplicate paired ClaimEscrowDatum input"
  }
}

/// Check if an asset is CIP-113 (either `underlying` when `underlying_cip113 == Some` or shares when `Cip113Programmable`).
pub fn asset_cip113_base(
  asset: Asset,
  underlying: Asset,
  underlying_cip113: Option<Cip113ProtocolRef>,
  share_profile: ShareTokenProfile,
) -> Option<ByteArray> {
  if asset == underlying {
    when underlying_cip113 is {
      Some(p) -> Some(p.programmable_logic_base)
      None -> None
    }
  } else {
    when share_profile is {
      Cip113Programmable { share_policy, protocol, .. } ->
        when asset is {
          NativeAsset { policy, .. } ->
            if policy == share_policy {
              Some(protocol.programmable_logic_base)
            } else {
              None
            }
          _ -> None
        }
      _ -> None
    }
  }
}

/// Assert `out` pays `min_qty` of a CIP-113 asset to a valid non-aliasing PLB address.
pub fn verify_plb_output_asset(
  out: Output,
  pl_base: ByteArray,
  stake_owner: Address,
  forbidden_vault_id: PolicyId,
  asset: Asset,
  min_qty: Int,
) -> Bool {
  let expected_addr =
    cip113_recipient_address(stake_owner, pl_base, forbidden_vault_id)
  out.address == expected_addr && auth.asset_quantity(out.value, asset) >= min_qty
}

/// Helper to sum quantity of a specific asset across all inputs staked to `Script(guard_hash)`.
pub fn sum_guard_staked_asset(
  inputs: List<Input>,
  guard_hash: ByteArray,
  policy: PolicyId,
  name: AssetName,
) -> Int {
  list.foldl(
    inputs,
    0,
    fn(i, acc) {
      if is_guard_staked_input(i, guard_hash) {
        acc + assets.quantity_of(i.output.value, policy, name)
      } else {
        acc
      }
    },
  )
}
