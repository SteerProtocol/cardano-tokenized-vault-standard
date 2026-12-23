/// Physical custody partition (ADA, NativeAsset, CIP-113 companion custody),
/// mandatory Tier-1 receipt conservation, and share/beacon mint verification (`CVS-CORE §4.2`).

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{Output, Transaction}
use cvs/auth
use cvs/constants
use cvs/types.{
  Ada, Asset, Cip113Programmable, Cip113ProtocolRef, Cip68Default, NativeAsset,
  ShareTokenProfile,
}

/// Return `(share_policy, share_asset_name)` for either `Cip68Default` or `Cip113Programmable`.
pub fn share_asset_id(
  vault_id: PolicyId,
  profile: ShareTokenProfile,
) -> (PolicyId, AssetName) {
  when profile is {
    Cip68Default { label } ->
      (vault_id, bytearray.concat(constants.cip67_ft_prefix, label))
    Cip113Programmable { label, share_policy, .. } ->
      (share_policy, bytearray.concat(constants.cip67_ft_prefix, label))
  }
}

/// Return CIP-68 `(100)` reference NFT asset name (`000643b0 ++ label`).
pub fn ref_nft_name(profile: ShareTokenProfile) -> AssetName {
  when profile is {
    Cip68Default { label } -> bytearray.concat(constants.cip67_ref_prefix, label)
    Cip113Programmable { label, .. } ->
      bytearray.concat(constants.cip67_ref_prefix, label)
  }
}

/// Verify exact zero minting under BOTH `vault_id` and (if CIP-113) `share_policy`.
pub fn zero_vault_mint(
  tx: Transaction,
  vault_id: PolicyId,
  profile: ShareTokenProfile,
) -> Bool {
  let base_empty = dict.is_empty(assets.tokens(tx.mint, vault_id))
  when profile is {
    Cip68Default { .. } -> base_empty
    Cip113Programmable { share_policy, .. } ->
      base_empty && dict.is_empty(assets.tokens(tx.mint, share_policy))
  }
}

/// Verify exact share mint/burn delta `delta` (zero beacons minted/burned).
/// When `delta == 0`, requires both policies absent from `tx.mint`.
pub fn verify_share_mint_delta(
  tx: Transaction,
  vault_id: PolicyId,
  profile: ShareTokenProfile,
  delta: Int,
) -> Bool {
  if delta == 0 {
    zero_vault_mint(tx, vault_id, profile)
  } else {
    let (spol, sname) = share_asset_id(vault_id, profile)
    let share_tokens = assets.tokens(tx.mint, spol)
    let exact_share = dict.to_pairs(share_tokens) == [Pair(sname, delta)]
    when profile is {
      Cip68Default { .. } -> exact_share
      Cip113Programmable { .. } ->
        exact_share && dict.is_empty(assets.tokens(tx.mint, vault_id))
    }
  }
}

/// Strip ADA and the vault's underlying asset from a `Value` to check Tier-1 receipt conservation.
pub fn without_underlying_and_ada(val: Value, underlying: Asset) -> Value {
  let no_ada = assets.without_lovelace(val)
  when underlying is {
    Ada -> no_ada
    NativeAsset { policy, name } ->
      assets.add(no_ada, policy, name, -assets.quantity_of(no_ada, policy, name))
  }
}

/// Verify physical custody on continuing `StateDatum` UTxO (`CVS-CORE §4.2` v3.4: unified `idle_assets`).
pub fn verify_state_physical_custody(
  state_out: Output,
  vault_id: PolicyId,
  underlying: Asset,
  underlying_cip113: Option<Cip113ProtocolRef>,
  is_direct_custody: Bool,
  idle_assets: Int,
  storage_lovelace: Int,
) -> Bool {
  let val = state_out.value
  let has_state_beacon =
    assets.quantity_of(val, vault_id, constants.token_state) == 1
  let base_ok =
    when underlying_cip113 is {
      Some(_) ->
        assets.lovelace_of(val) == storage_lovelace && auth.asset_quantity(
          val,
          underlying,
        ) == 0
      None ->
        when underlying is {
          Ada -> assets.lovelace_of(val) == idle_assets + storage_lovelace
          NativeAsset { policy, name } ->
            assets.lovelace_of(val) == storage_lovelace && assets.quantity_of(
              val,
              policy,
              name,
            ) == idle_assets
        }
    }
  let direct_clean =
    !is_direct_custody || without_underlying_and_ada(val, underlying) == assets.from_asset(
      vault_id,
      constants.token_state,
      1,
    )
  has_state_beacon && base_ok && direct_clean && state_out.reference_script == None
}

/// Verify non-strategy Tier-1 receipt conservation (`CVS-CORE §4.2` item 2).
pub fn receipts_preserved(
  state_in: Output,
  state_out: Output,
  underlying: Asset,
) -> Bool {
  without_underlying_and_ada(state_out.value, underlying) == without_underlying_and_ada(
    state_in.value,
    underlying,
  )
}

fn accumulate_custody(
  o: Output,
  underlying: Asset,
  acc: (Int, Int, Value),
) -> (Int, Int, Value) {
  let (u, a, other) = acc
  (
    u + auth.asset_quantity(o.value, underlying),
    a + assets.lovelace_of(o.value),
    assets.merge(other, without_underlying_and_ada(o.value, underlying)),
  )
}

/// Verify CIP-113 companion custody UTxO conservation at `Address(Script(pl_base), Some(Inline(Script(vault_id))))`.
/// - When `cip113_opt == None`: forbids `Withdraw(Script(vault_id))` unless `allow_zero_delta_withdraw`.
/// - When `cip113_opt == Some(ref)`:
///   - Conserves exact underlying `delta`, companion ADA (`>=`), AND non-underlying CIP-113 Tier-1 receipts (`other_out == other_in`).
///   - Rejects non-`StateDatum` `Script(_)` inputs staked to `Script(vault_id)` outside `custody_addr` (blocks cross-`pl_base` drain).
///   - Enforces `o.reference_script == None` on continuing companion custody outputs (CIP-119 anti-griefing).
pub fn verify_cip113_companion_custody(
  tx: Transaction,
  vault_id: PolicyId,
  underlying: Asset,
  cip113_opt: Option<Cip113ProtocolRef>,
  idle_before: Int,
  idle_after: Int,
  allow_zero_delta_withdraw: Bool,
) -> Bool {
  when cip113_opt is {
    None ->
      allow_zero_delta_withdraw || !pairs.has_key(
        tx.withdrawals,
        Script(vault_id),
      )
    Some(ref) -> {
      let stake_cred = Some(Inline(Script(vault_id)))
      let custody_addr =
        Address {
          payment_credential: Script(ref.programmable_logic_base),
          stake_credential: stake_cred,
        }
      let delta = idle_after - idle_before
      if delta == 0 && !allow_zero_delta_withdraw {
        !pairs.has_key(tx.withdrawals, Script(vault_id))
      } else {
        let (sum_in_u, sum_in_ada, sum_in_other) =
          list.foldl(
            tx.inputs,
            (0, 0, assets.zero),
            fn(i, acc) {
              let o = i.output
              if o.address == custody_addr {
                accumulate_custody(o, underlying, acc)
              } else {
                if !allow_zero_delta_withdraw && o.address.stake_credential == stake_cred {
                  when o.address.payment_credential is {
                    Script(_) ->
                      expect
                        assets.quantity_of(
                          o.value,
                          vault_id,
                          constants.token_state,
                        ) == 1
                    _ -> Void
                  }
                } else {
                  Void
                }
                acc
              }
            },
          )
        let (sum_out_u, sum_out_ada, sum_out_other) =
          list.foldl(
            tx.outputs,
            (0, 0, assets.zero),
            fn(o, acc) {
              if o.address == custody_addr {
                expect o.reference_script == None
                accumulate_custody(o, underlying, acc)
              } else {
                acc
              }
            },
          )
        and {
          sum_out_u - sum_in_u == delta,
          sum_out_ada >= sum_in_ada,
          allow_zero_delta_withdraw || sum_out_other == sum_in_other,
        }
      }
    }
  }
}

/// Terminal CIP-113 companion custody sweep for `FinalizeClose`:
/// enforces `sum_in_u >= idle_before && sum_in_ada > 0 && sum_out_u == 0 && sum_out_ada == 0`
/// (grief-proof against 1-lovelace/stray-token donations while guaranteeing clean sweep!).
pub fn verify_cip113_companion_sweep(
  tx: Transaction,
  vault_id: PolicyId,
  underlying: Asset,
  cip113_opt: Option<Cip113ProtocolRef>,
  idle_before: Int,
) -> Bool {
  when cip113_opt is {
    None -> True
    Some(ref) -> {
      let custody_addr =
        Address {
          payment_credential: Script(ref.programmable_logic_base),
          stake_credential: Some(Inline(Script(vault_id))),
        }
      let (sum_in_u, sum_in_ada) =
        list.foldl(
          tx.inputs,
          (0, 0),
          fn(i, acc) {
            if i.output.address == custody_addr {
              (
                acc.1st + auth.asset_quantity(i.output.value, underlying),
                acc.2nd + assets.lovelace_of(i.output.value),
              )
            } else {
              acc
            }
          },
        )
      let has_out =
        list.any(tx.outputs, fn(o) { o.address == custody_addr })
      sum_in_u >= idle_before && sum_in_ada > 0 && !has_out
    }
  }
}

/// Componentwise `out_value >= min_value` (used for full-value refunds & claim deliveries).
pub fn value_contains(outer: Value, required: Value) -> Bool {
  let diff = assets.merge(outer, assets.negate(required))
  list.all(
    assets.flatten(diff),
    fn(triple) {
      let (_, _, qty) = triple
      qty >= 0
    },
  )
}
