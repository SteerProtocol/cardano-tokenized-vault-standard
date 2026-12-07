/// Global unparameterized spend guard for CIP-68 `(100)` reference metadata NFTs (`CVS-ECOSYSTEM §3`).
/// Locks `decimals` and all 5 CVS-3 identity keys strictly immutable on `UpdateMetadata`;
/// allows clean burn reclamation on `FinalizeClose` via `MetadataBurnOnClose`.

use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets
use cardano/transaction.{OutputReference, Transaction}
use cvs/auth
use cvs/cip68
use cvs/constants
use cvs/custody
use cvs/types.{
  MetadataAction, MetadataBurnOnClose, UpdateMetadata, decode_governance,
  decode_terms,
}

validator metadata_guard {
  spend(
    _datum: Option<Data>,
    redeemer: MetadataAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own_in = auth.find_input(tx, own_ref)
    expect Script(own_hash) = own_in.output.address.payment_credential
    // Role-Before-Datum: extract exact 1 (vault_id, 0x000643b0 ++ label) reference NFT
    expect [(vault_id, ref_name, 1)] =
      assets.flatten(assets.without_lovelace(own_in.output.value))
    expect bytearray.take(ref_name, 4) == constants.cip67_ref_prefix
    expect bytearray.length(ref_name) >= 5
    when redeemer is {
      UpdateMetadata { metadata_output } -> {
        let (_, cfg, modules) = auth.find_config_ref(tx, vault_id)
        let terms = decode_terms(cfg.terms)
        let governance = decode_governance(cfg.governance)
        expect modules.metadata_guard == own_hash
        expect ref_name == custody.ref_nft_name(terms.share_profile)
        expect Some(meta_auth) = governance.metadata_authority
        expect auth.satisfies_role(meta_auth, tx)
        expect custody.zero_vault_mint(tx, vault_id, terms.share_profile)
        let old_map = cip68.decode_cip68_map(own_in.output)
        let out = auth.output_at(tx, metadata_output)
        expect out.address == own_in.output.address
        expect out.reference_script == None
        expect
          assets.without_lovelace(out.value) == assets.from_asset(
            vault_id,
            ref_name,
            1,
          )
        let new_map = cip68.decode_cip68_map(out)
        and {
          cip68.immutable_keys_preserved(old_map, new_map),
          cip68.valid_mutable_fields(new_map),
        }
      }

      MetadataBurnOnClose { state_input_ref } -> {
        let state_in = auth.find_input(tx, state_input_ref)
        and {
          assets.quantity_of(
            state_in.output.value,
            vault_id,
            constants.token_state,
          ) == 1,
          assets.quantity_of(tx.mint, vault_id, constants.token_state) == -1,
          assets.quantity_of(tx.mint, vault_id, constants.token_config) == -1,
          assets.quantity_of(tx.mint, vault_id, ref_name) == -1,
        }
      }
    }
  }

  else(_) {
    fail
  }
}
