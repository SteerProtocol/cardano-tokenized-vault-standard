/// Parameterized M-of-N Ed25519 Pull-Oracle Valuation Provider (`CVS-MANAGED.md §4.6 & §4.7`).
///
/// Supports Mode 2 (`StrategyNonceExternal`) and Mode 3 (`EpochAttested`) `PortfolioNAV`
/// claims under Unified Valuation v1 (withdraw-zero). Never parameterized by `vault_id`
/// (100% acyclic), so a single deployed reference script serves unlimited vaults.
///
/// Mandatory anti-testnet-replay protection: authenticates `1 (claim.vault_id, "CONFIG")`
/// at `Script(config.modules.config_guard)` exclusively in `tx.reference_inputs` OR
/// `tx.inputs` before reading `terms.network_domain`.

use aiken/builtin
use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Transaction}
use cvs/constants
use cvs/math
use cvs/oracle_preimage
use cvs/types.{
  Asset, EpochAttested, NavBasis, OnChainSnapshot, StrategyNonceExternal,
  ValuationEnvelope, ValidityWindow,
}

/// Committee member Ed25519 attestation entry (`Constr 0 [signer_index, signature_64B]`).
pub type SignerSig {
  SignerSig { signer_index: Int, signature: ByteArray }
}

fn valid_posix_ms(t: Int) -> Bool {
  t >= 0 && t <= constants.posix_ms_max
}

/// Authenticate unique `1 (vault_id, "CONFIG")` exclusively in `tx.reference_inputs` OR `tx.inputs`
/// (rejecting duplicates, absence, or simultaneous presence), verify `ConfigDatum` header and
/// `Script(modules.config_guard)`, and extract the 32-byte `terms.network_domain`.
fn find_authenticated_network_domain(
  tx: Transaction,
  vault_id: PolicyId,
) -> ByteArray {
  let is_cfg =
    fn(i: Input) {
      assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
    }
  let ref_matches = list.filter(tx.reference_inputs, is_cfg)
  let in_matches = list.filter(tx.inputs, is_cfg)
  let cfg_in =
    when (ref_matches, in_matches) is {
      ([single], []) -> single
      ([], [single]) -> single
      _ ->
        fail @"require unique authenticated ConfigDatum exclusively in ref_inputs or inputs"
    }
  expect InlineDatum(cfg_raw) = cfg_in.output.datum
  let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
  expect cfg_tag == 0
  expect [m_d, v_d, vid_d, _fp, _seed, _ver, terms_d, mods_d, ..] = cfg_fields
  expect builtin.un_b_data(m_d) == constants.magic
  expect builtin.un_i_data(v_d) == constants.wire_version
  expect builtin.un_b_data(vid_d) == vault_id
  let Pair(mod_tag, mod_fields) = builtin.un_constr_data(mods_d)
  expect mod_tag == 0
  expect [_sg, _rg, _cs, cg_d, ..] = mod_fields
  expect
    cfg_in.output.address.payment_credential == Script(builtin.un_b_data(cg_d))
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [nd_d, ..] = t_fields
  let network_domain = builtin.un_b_data(nd_d)
  expect builtin.length_of_bytearray(network_domain) == 32
  network_domain
}

/// Verify strictly ascending `signer_index` values, 64-byte Ed25519 signatures,
/// and quorum count `>= threshold`.
fn verify_sigs(
  sigs: List<SignerSig>,
  prev_idx: Int,
  count: Int,
  committee: List<ByteArray>,
  committee_len: Int,
  digest: ByteArray,
  threshold: Int,
) -> Bool {
  when sigs is {
    [] -> count >= threshold
    [SignerSig { signer_index, signature }, ..rest] -> {
      expect signer_index > prev_idx && signer_index < committee_len
      expect builtin.length_of_bytearray(signature) == 64
      expect Some(pk) = list.at(committee, signer_index)
      expect builtin.verify_ed25519_signature(pk, digest, signature)
      verify_sigs(
        rest,
        signer_index,
        count + 1,
        committee,
        committee_len,
        digest,
        threshold,
      )
    }
  }
}

fn verify_single_claim(
  claim_raw: Data,
  sigs: List<SignerSig>,
  threshold: Int,
  committee: List<ByteArray>,
  committee_len: Int,
  tx: Transaction,
) -> Bool {
  let Pair(tag, fields) = builtin.un_constr_data(claim_raw)
  expect tag == 1
  expect [vid_d, denom_d, basis_d, val_d, gross_d, liab_d, net_d] = fields
  expect vault_id: PolicyId = vid_d
  expect builtin.length_of_bytearray(vault_id) == 28
  expect denom_asset: Asset = denom_d
  expect basis: NavBasis = basis_d
  expect ValidityWindow { valid_from, valid_to }: ValidityWindow = val_d
  expect gross_assets: Int = gross_d
  expect total_liabilities: Int = liab_d
  expect net_equity: Int = net_d
  expect math.valid_uqty(gross_assets)
  expect math.valid_uqty(total_liabilities)
  expect math.valid_sqty(net_equity)
  expect net_equity == gross_assets - total_liabilities
  expect
    valid_posix_ms(valid_from) && valid_posix_ms(valid_to) && valid_from < valid_to
  let network_domain = find_authenticated_network_domain(tx, vault_id)
  let digest =
    when basis is {
      StrategyNonceExternal { strategy_nonce } ->
        oracle_preimage.hash_mode2_nav_claim(
          network_domain,
          vault_id,
          denom_asset,
          strategy_nonce,
          valid_from,
          valid_to,
          gross_assets,
          total_liabilities,
          net_equity,
        )
      EpochAttested { epoch_id, sealed_seq, strategy_nonce } ->
        oracle_preimage.hash_mode3_nav_claim(
          network_domain,
          vault_id,
          denom_asset,
          epoch_id,
          sealed_seq,
          strategy_nonce,
          valid_from,
          valid_to,
          gross_assets,
          total_liabilities,
          net_equity,
        )
      OnChainSnapshot { .. } ->
        fail @"pull_oracle_valuation rejects OnChainSnapshot"
    }
  verify_sigs(sigs, -1, 0, committee, committee_len, digest, threshold)
}

fn verify_claim_pairs(
  claims: List<Data>,
  sigs_list: List<List<SignerSig>>,
  threshold: Int,
  committee: List<ByteArray>,
  committee_len: Int,
  tx: Transaction,
) -> Bool {
  when (claims, sigs_list) is {
    ([], []) -> True
    ([claim_raw, ..rest_claims], [sigs, ..rest_sigs]) -> {
      expect
        verify_single_claim(
          claim_raw,
          sigs,
          threshold,
          committee,
          committee_len,
          tx,
        )
      verify_claim_pairs(
        rest_claims,
        rest_sigs,
        threshold,
        committee,
        committee_len,
        tx,
      )
    }
    _ -> False
  }
}

validator pull_oracle_valuation(threshold: Int, committee: List<ByteArray>) {
  withdraw(envelope: ValuationEnvelope, _account: Credential, tx: Transaction) {
    let committee_len = list.length(committee)
    expect threshold >= 1 && threshold <= committee_len
    expect list.length(list.unique(committee)) == committee_len
    expect list.all(committee, fn(pk) { builtin.length_of_bytearray(pk) == 32 })
    expect envelope.magic == constants.magic
    expect envelope.wire_version == constants.wire_version
    let n_claims = list.length(envelope.claims)
    expect n_claims >= 1 && n_claims <= constants.max_valuation_claims
    expect all_sigs: List<List<SignerSig>> = envelope.evidence
    verify_claim_pairs(
      envelope.claims,
      all_sigs,
      threshold,
      committee,
      committee_len,
      tx,
    )
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
