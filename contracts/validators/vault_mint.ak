/// Minimal per-vault minting, companion-custody withdraw, and Conway publish script (`CVS-CORE §2.3–§2.4`).
/// Parameterized strictly by one-shot `seed: OutputReference`.
/// Target compiled UPLC size: ~2.5 KB (delegates genesis validation to global `config_guard.withdraw`).

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate, UnregisterCredential}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use cvs/auth
use cvs/constants
use cvs/types.{
  BurnTerminalBeacons, DelegateSupplyUpdate, InitializeVaultMint,
  VaultMintRedeemer, VaultPublishRedeemer, VaultWithdrawRedeemer,
}

validator vault_mint(seed: OutputReference) {
  mint(redeemer: VaultMintRedeemer, policy_id: PolicyId, tx: Transaction) {
    let minted = dict.to_pairs(assets.tokens(tx.mint, policy_id))
    when redeemer is {
      InitializeVaultMint { config_output, state_output, metadata_output } -> {
        expect list.any(tx.inputs, fn(i) { i.output_reference == seed })
        expect config_output != state_output
        let cfg_out = auth.output_at(tx, config_output)
        expect InlineDatum(cfg_raw) = cfg_out.datum
        // Partial unConstrData projection: ConfigDatum field [7] = modules, modules field [3] = config_guard
        let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
        expect cfg_tag == 0
        expect Some(mods_d) = list.at(cfg_fields, 7)
        let Pair(mod_tag, mod_fields) = builtin.un_constr_data(mods_d)
        expect mod_tag == 0
        expect Some(cg_d) = list.at(mod_fields, 3)
        expect config_guard_hash: ByteArray = cg_d
        // Bind 1-to-1 to global withdraw-zero `config_guard.withdraw(InitVaultRedeemer)`!
        let raw_init = auth.withdraw_zero_redeemer(tx, config_guard_hash)
        let Pair(r_tag, r_fields) = builtin.un_constr_data(raw_init)
        expect r_tag == 0
        expect [m_d, v_d, vid_d, seed_d, cfg_d, st_d, meta_d, _cust_d] = r_fields
        let magic_d: Data = constants.magic
        let ver_d: Data = constants.wire_version
        let vid_exp: Data = policy_id
        let seed_exp: Data = seed
        let cfg_exp: Data = config_output
        let st_exp: Data = state_output
        let meta_exp: Data = metadata_output
        expect and {
          m_d == magic_d,
          v_d == ver_d,
          vid_d == vid_exp,
          seed_d == seed_exp,
          cfg_d == cfg_exp,
          st_d == st_exp,
          meta_d == meta_exp,
        }
        // Verify exact beacon-only genesis mint (ZERO fungible (333) shares minted at genesis!)
        when metadata_output is {
          None ->
            minted == [
              Pair(constants.token_config, 1),
              Pair(constants.token_state, 1),
            ]
          Some(meta_ix) -> {
            expect meta_ix != config_output && meta_ix != state_output
            when minted is {
              [
                Pair(ref_name, 1),
                Pair(c_name, 1),
                Pair(s_name, 1),
              ] ->
                and {
                  c_name == constants.token_config,
                  s_name == constants.token_state,
                  bytearray.take(ref_name, 4) == constants.cip67_ref_prefix,
                  bytearray.length(ref_name) >= 5,
                }
              _ -> False
            }
          }
        }
      }

      DelegateSupplyUpdate { state_input_ref } -> {
        let state_in = auth.find_input(tx, state_input_ref)
        expect
          assets.quantity_of(
            state_in.output.value,
            policy_id,
            constants.token_state,
          ) == 1
        // Strictly allow ONLY a single CIP-68 (333) fungible share token delta; ZERO beacons!
        when minted is {
          [Pair(share_name, qty)] ->
            and {
              qty != 0,
              bytearray.take(share_name, 4) == constants.cip67_ft_prefix,
              bytearray.length(share_name) >= 5,
            }
          _ -> False
        }
      }

      BurnTerminalBeacons { state_input_ref } -> {
        let state_in = auth.find_input(tx, state_input_ref)
        expect
          assets.quantity_of(
            state_in.output.value,
            policy_id,
            constants.token_state,
          ) == 1
        when minted is {
          [Pair(c_name, -1), Pair(s_name, -1)] ->
            c_name == constants.token_config && s_name == constants.token_state
          [Pair(ref_name, -1), Pair(c_name, -1), Pair(s_name, -1)] ->
            and {
              c_name == constants.token_config,
              s_name == constants.token_state,
              bytearray.take(ref_name, 4) == constants.cip67_ref_prefix,
              bytearray.length(ref_name) >= 5,
            }
          _ -> False
        }
      }
    }
  }

  /// CIP-113 companion custody withdraw-zero stake validator (`Address(Script(pl_base), Some(Inline(Script(P))))`).
  /// Active state-operating logic module enforces exact underlying delta & companion ADA preservation.
  withdraw(
    redeemer: VaultWithdrawRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(policy_id) = account
    let state_in = auth.find_input(tx, redeemer.state_input_ref)
    assets.quantity_of(state_in.output.value, policy_id, constants.token_state) == 1
  }

  /// Conway anti-poisoning publish guard: permits UnregisterCredential ONLY on FinalizeClose!
  /// Rejects ALL delegation/vote certs so reward balances can never poison `Withdraw(Script(P)) == 0`.
  publish(
    _redeemer: VaultPublishRedeemer,
    certificate: Certificate,
    tx: Transaction,
  ) {
    when certificate is {
      UnregisterCredential { credential: Script(policy_id), .. } ->
        and {
          assets.quantity_of(tx.mint, policy_id, constants.token_state) == -1,
          assets.quantity_of(tx.mint, policy_id, constants.token_config) == -1,
        }
      _ -> False
    }
  }

  else(_) {
    fail
  }
}
