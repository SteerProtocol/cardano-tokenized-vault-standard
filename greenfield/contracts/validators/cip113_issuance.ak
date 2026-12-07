/// Real CIP-113 `cvs_substandard_issue_logic` withdraw-zero script (`CVS-ECOSYSTEM §4.2`).
/// Parameterized strictly by `vault_id: PolicyId` (zero circularity with `share_policy = hash(issuance_mint(pl_base, issuance_logic))`!).
///
/// Strictly binds `ConfigDatum` (`terms.share_profile == Cip113Programmable { share_policy, issuance_logic == own_hash }`) via
/// lightweight `unConstrData` projection (keeping compiled UPLC ~1.1 KB!):
///   1. Active vault supply update (`state_spent == True`): requires `ConfigDatum` strictly in `tx.reference_inputs`
///      (PV10 overlap rejected!) and `state_mint_delta == 0` (rejects `ExecuteUpdate` & `FinalizeClose`!).
///   2. Genesis CIP-113 `RegistryInsert` (`state_spent == False`): requires `ConfigDatum` in `tx.outputs`,
///      `+1 (vault_id, "STATE") && +1 (vault_id, "CONFIG")`, and exact `dict.is_empty(assets.tokens(tx.mint, share_policy))`!

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Output, Transaction}
use cvs/constants

fn extract_cip113_share_policy(
  cfg_out: Output,
  vault_id: PolicyId,
  own_hash: ByteArray,
) -> PolicyId {
  expect InlineDatum(cfg_raw) = cfg_out.datum
  let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
  expect cfg_tag == 0
  expect [m_d, v_d, vid_d, _fp, _seed, _ver, terms_d, mods_d, ..] = cfg_fields
  expect builtin.un_b_data(m_d) == constants.magic
  expect builtin.un_i_data(v_d) == constants.wire_version
  expect builtin.un_b_data(vid_d) == vault_id
  let Pair(mod_tag, mod_fields) = builtin.un_constr_data(mods_d)
  expect mod_tag == 0
  expect [_sg, _rg, _cs, cg_d, ..] = mod_fields
  expect cfg_out.address.payment_credential == Script(builtin.un_b_data(cg_d))
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [_nd, _und, _uc113, sp_d, ..] = t_fields
  let Pair(sp_tag, sp_fields) = builtin.un_constr_data(sp_d)
  expect sp_tag == 1
  expect [_lbl, spol_d, _proto, ilog_d, ..] = sp_fields
  expect builtin.un_b_data(ilog_d) == own_hash
  builtin.un_b_data(spol_d)
}

validator cip113_issuance(vault_id: PolicyId) {
  withdraw(_redeemer: Data, account: Credential, tx: Transaction) {
    expect Script(own_hash) = account
    let state_spent =
      list.any(
        tx.inputs,
        fn(i) {
          assets.quantity_of(i.output.value, vault_id, constants.token_state) == 1
        },
      )
    let state_mint_delta =
      assets.quantity_of(tx.mint, vault_id, constants.token_state)
    if state_spent {
      // Conway PV10 mutual exclusion: ConfigDatum MUST NOT also be in tx.inputs (blocks ExecuteUpdate & FinalizeClose!)
      expect
        !list.any(
          tx.inputs,
          fn(i) {
            assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
          },
        )
      expect [cfg_in] =
        list.filter(
          tx.reference_inputs,
          fn(i) {
            assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
          },
        )
      expect _share_policy =
        extract_cip113_share_policy(cfg_in.output, vault_id, own_hash)
      state_mint_delta == 0
    } else {
      // Genesis CIP-113 RegistryInsert carve-out: atomic with InitializeVault and ZERO tokens minted under share_policy!
      expect [cfg_out] =
        list.filter(
          tx.outputs,
          fn(o) {
            assets.quantity_of(o.value, vault_id, constants.token_config) == 1
          },
        )
      let share_policy =
        extract_cip113_share_policy(cfg_out, vault_id, own_hash)
      let config_mint_delta =
        assets.quantity_of(tx.mint, vault_id, constants.token_config)
      and {
        state_mint_delta == 1,
        config_mint_delta == 1,
        dict.is_empty(assets.tokens(tx.mint, share_policy)),
      }
    }
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
