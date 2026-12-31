/// Global unparameterized multi-purpose Request Guard (`spend` + `withdraw` + `publish { False }`)
/// (`CVS-ASYNC §3, §6.1`).
/// - `DelegateToLogic`: partial `unConstrData` Config projection, PV10 overlap guard, 1-to-1 binding to `batch_logic`.
/// - `CancelRequest` & `ExpiryRefund`: opaque-body guaranteed recovery (NEVER decodes `economic_body`!),
///   mandatory `InlineDatum(own_ref)` double-satisfaction defense, full componentwise value preservation.
/// - `withdraw(RequestWithdrawRedeemer)`: exhaustive 1-to-1 global CIP-113 `RequestEscrowDatum` conservation
///   (strict 1-to-1 `paired_ref` uniqueness on paired recovery & settlement, CIP-113 kind + `pl_base` verification).

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, OutputReference, Spend, Transaction,
}
use cvs/auth
use cvs/cip113
use cvs/constants
use cvs/custody
use cvs/types.{
  BatchLogicRedeemer, CancelRequest, DelegateToLogic, ExpiryRefund,
  GuardRedeemer, ModuleSet, RecoveryConservation, RecoveryHeader,
  RequestWithdrawRedeemer, SettlementConservation,
}

/// Decode ONLY outer RequestDatum envelope `[magic, wire_version, recovery, _opaque_body]`.
fn decode_request_header(raw: Data) -> RecoveryHeader {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 2
  expect [m_d, v_d, rec_d, _opaque_body] = fields
  expect magic: ByteArray = m_d
  expect ver: Int = v_d
  expect magic == constants.magic && ver == constants.wire_version
  expect recovery: RecoveryHeader = rec_d
  recovery
}

/// Project `(deposit_pl_base, redeem_pl_base)` from `ConfigDatum.terms` via `unConstrData`
/// without compiling a full `VaultTerms` decoder into `request_guard`!
fn project_cip113_pl_bases(
  terms_d: Data,
) -> (Option<ByteArray>, Option<ByteArray>) {
  let Pair(t_tag, t_fields) = builtin.un_constr_data(terms_d)
  expect t_tag == 0
  expect [_nd, _und, uc113_d, sp_d, ..] = t_fields
  let deposit_pl =
    when builtin.un_constr_data(uc113_d) is {
      Pair(0, [proto_d]) -> {
        let Pair(p_tag, p_fields) = builtin.un_constr_data(proto_d)
        expect p_tag == 0
        expect [plb_d, ..] = p_fields
        Some(builtin.un_b_data(plb_d))
      }
      Pair(1, []) -> None
      _ -> fail
    }
  let redeem_pl =
    when builtin.un_constr_data(sp_d) is {
      Pair(0, [_lbl]) -> None
      Pair(1, [_lbl, _spol, proto_d, ..]) -> {
        let Pair(p_tag, p_fields) = builtin.un_constr_data(proto_d)
        expect p_tag == 0
        expect [plb_d, ..] = p_fields
        Some(builtin.un_b_data(plb_d))
      }
      _ -> fail
    }
  (deposit_pl, redeem_pl)
}

validator request_guard {
  spend(
    _datum: Option<Data>,
    redeemer: GuardRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own_in = auth.find_input(tx, own_ref)
    expect Script(own_hash) = own_in.output.address.payment_credential
    expect InlineDatum(raw_req) = own_in.output.datum
    let recovery = decode_request_header(raw_req)
    when redeemer is {
      DelegateToLogic { logic_script } -> {
        // Conway PV10 overlap guard + partial `unConstrData` projection over ConfigDatum
        expect
          !list.any(
            tx.inputs,
            fn(i) {
              assets.quantity_of(
                i.output.value,
                recovery.vault_id,
                constants.token_config,
              ) == 1
            },
          )
        expect [cfg_in] =
          list.filter(
            tx.reference_inputs,
            fn(i) {
              assets.quantity_of(
                i.output.value,
                recovery.vault_id,
                constants.token_config,
              ) == 1
            },
          )
        expect InlineDatum(cfg_raw) = cfg_in.output.datum
        let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
        expect cfg_tag == 0
        expect [cm_d, cv_d, cvid_d, ..] = cfg_fields
        expect cm: ByteArray = cm_d
        expect cv: Int = cv_d
        expect cvid: PolicyId = cvid_d
        expect
          cm == constants.magic && cv == constants.wire_version && cvid == recovery.vault_id
        expect Some(mods_d) = list.at(cfg_fields, 7)
        expect modules: ModuleSet = mods_d
        expect
          cfg_in.output.address.payment_credential == Script(
            modules.config_guard,
          )
        expect modules.request_guard == own_hash
        expect modules.batch_logic == Some(logic_script)
        // Mandatory 1-to-1 anti-hijack binding to `batch_logic` withdrawal field [2] == recovery.vault_id
        let raw_logic = auth.withdraw_zero_redeemer(tx, logic_script)
        let (bound_vid, _) = auth.logic_redeemer_binding(raw_logic)
        bound_vid == recovery.vault_id
      }

      CancelRequest { refund_output } -> {
        expect auth.satisfies_role(recovery.controller, tx)
        verify_recovery_spend(
          tx,
          own_hash,
          own_ref,
          own_in.output.value,
          recovery,
          refund_output,
        )
      }

      ExpiryRefund { refund_output } -> {
        expect Some(tx_lower) = auth.tx_lower_bound(tx)
        expect tx_lower >= recovery.deadline_posix_ms
        verify_recovery_spend(
          tx,
          own_hash,
          own_ref,
          own_in.output.value,
          recovery,
          refund_output,
        )
      }
    }
  }

  /// Exhaustive 1-to-1 global conservation across ALL spent CIP-113 companion `RequestEscrowDatum` inputs!
  withdraw(
    redeemer: RequestWithdrawRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    let esc_inputs =
      list.filter(
        tx.inputs,
        fn(i) { cip113.is_guard_staked_input(i, own_hash) },
      )
    let req_inputs =
      list.filter(
        tx.inputs,
        fn(i) { i.output.address.payment_credential == Script(own_hash) },
      )
    when redeemer is {
      RecoveryConservation -> {
        // Forbid mixing recovery with DelegateToLogic on request_guard
        expect
          list.all(
            req_inputs,
            fn(r_in) {
              expect Some(r_raw) =
                pairs.get_first(tx.redeemers, Spend(r_in.output_reference))
              expect r_red: GuardRedeemer = r_raw
              when r_red is {
                DelegateToLogic { .. } -> False
                _ -> True
              }
            },
          )
        let tx_lower_opt = auth.tx_lower_bound(tx)
        expect _seen_paired =
          list.foldl(
            esc_inputs,
            [],
            fn(esc_in, seen_paired) {
              let (pair_idx, esc_rec) =
                cip113.decode_request_escrow(esc_in.output)
              let paired_ref =
                OutputReference {
                  transaction_id: esc_in.output_reference.transaction_id,
                  output_index: pair_idx,
                }
              when
                list.find(req_inputs, fn(r) { r.output_reference == paired_ref })
              is {
                // Strict 1-to-1 Paired Recovery: combined value arrives at RequestDatum's refund_output
                Some(req_in) -> {
                  expect !list.has(seen_paired, paired_ref)
                  expect InlineDatum(req_raw) = req_in.output.datum
                  let req_rec = decode_request_header(req_raw)
                  expect esc_rec == req_rec
                  expect Some(r_raw) =
                    pairs.get_first(tx.redeemers, Spend(req_in.output_reference))
                  expect r_red: GuardRedeemer = r_raw
                  let r_ix =
                    when r_red is {
                      CancelRequest { refund_output } -> refund_output
                      ExpiryRefund { refund_output } -> refund_output
                      DelegateToLogic { .. } -> fail
                    }
                  let out = auth.output_at(tx, r_ix)
                  let combined =
                    assets.merge(req_in.output.value, esc_in.output.value)
                  let tag_d: Data = paired_ref
                  expect and {
                    out.address == req_rec.refund_address,
                    auth.has_inline_datum_tag(out, tag_d),
                    custody.value_contains(out.value, combined),
                  }
                  [paired_ref, ..seen_paired]
                }
                // Standalone Recovery (zero-orphaning; batchable via unique InlineDatum(esc_in.output_reference)!)
                None -> {
                  let authorized =
                    auth.satisfies_role(esc_rec.controller, tx) || when
                      tx_lower_opt
                    is {
                      Some(l) -> l >= esc_rec.deadline_posix_ms
                      None -> False
                    }
                  expect authorized
                  let esc_tag: Data = esc_in.output_reference
                  expect
                    list.any(
                      tx.outputs,
                      fn(out) {
                        and {
                          out.address == esc_rec.refund_address,
                          auth.has_inline_datum_tag(out, esc_tag),
                          custody.value_contains(out.value, esc_in.output.value),
                        }
                      },
                    )
                  seen_paired
                }
              }
            },
          )
        True
      }

      SettlementConservation { batch_logic } -> {
        let raw_batch = auth.withdraw_zero_redeemer(tx, batch_logic)
        expect BatchLogicRedeemer { magic, wire_version, vault_id, entries, .. }: BatchLogicRedeemer =
          raw_batch
        expect magic == constants.magic && wire_version == constants.wire_version
        let (_, cfg, modules) = auth.find_config_ref(tx, vault_id)
        expect modules.request_guard == own_hash
        expect modules.batch_logic == Some(batch_logic)
        let (deposit_pl_base, redeem_pl_base) =
          project_cip113_pl_bases(cfg.terms)
        // Every request_guard spend input must delegate to this exact batch_logic
        expect
          list.all(
            req_inputs,
            fn(r_in) {
              expect Some(r_raw) =
                pairs.get_first(tx.redeemers, Spend(r_in.output_reference))
              expect r_red: GuardRedeemer = r_raw
              r_red == DelegateToLogic { logic_script: batch_logic }
            },
          )
        // Strict 1-to-1 bijection: every spent CIP-113 companion RequestEscrowDatum must pair uniquely
        // with a validated Branch-B batch entry whose escrowed asset matches `esc_in`'s exact `pl_base`!
        expect _seen_paired =
          list.foldl(
            esc_inputs,
            [],
            fn(esc_in, seen_paired) {
              let (pair_idx, esc_rec) =
                cip113.decode_request_escrow(esc_in.output)
              let paired_ref =
                OutputReference {
                  transaction_id: esc_in.output_reference.transaction_id,
                  output_index: pair_idx,
                }
              expect !list.has(seen_paired, paired_ref)
              expect esc_rec.vault_id == vault_id
              expect
                list.any(entries, fn(ent) { ent.request_ref == paired_ref })
              expect Some(req_in) =
                list.find(req_inputs, fn(r) { r.output_reference == paired_ref })
              expect InlineDatum(req_raw) = req_in.output.datum
              let Pair(req_tag, req_fields) = builtin.un_constr_data(req_raw)
              expect req_tag == 2
              expect [rm_d, rv_d, rec_d, body_d] = req_fields
              expect builtin.un_b_data(rm_d) == constants.magic
              expect builtin.un_i_data(rv_d) == constants.wire_version
              expect req_rec: RecoveryHeader = rec_d
              expect esc_rec == req_rec
              // Project RequestBody.kind (field [1]) to reject Branch-A aliasing & cross-pl_base drains!
              let Pair(b_tag, b_fields) = builtin.un_constr_data(body_d)
              expect b_tag == 0
              expect [_cfg_ver, kind_d, ..] = b_fields
              let expected_pl_opt =
                when builtin.un_constr_data(kind_d) is {
                  Pair(0, []) -> deposit_pl_base
                  Pair(1, []) -> redeem_pl_base
                  _ -> fail
                }
              expect Some(expected_pl_base) = expected_pl_opt
              expect
                esc_in.output.address.payment_credential == Script(
                  expected_pl_base,
                )
              [paired_ref, ..seen_paired]
            },
          )
        True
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

fn verify_recovery_spend(
  tx: Transaction,
  own_hash: ByteArray,
  own_ref: OutputReference,
  own_value: assets.Value,
  recovery: RecoveryHeader,
  refund_output: Int,
) -> Bool {
  // Check no cross-mode mixing & disjoint refund_output indices across all request_guard spends
  let req_inputs =
    list.filter(
      tx.inputs,
      fn(i) { i.output.address.payment_credential == Script(own_hash) },
    )
  let all_refund_indices =
    list.map(
      req_inputs,
      fn(r_in) {
        expect Some(r_raw) =
          pairs.get_first(tx.redeemers, Spend(r_in.output_reference))
        expect r_red: GuardRedeemer = r_raw
        when r_red is {
          CancelRequest { refund_output: ix } -> ix
          ExpiryRefund { refund_output: ix } -> ix
          DelegateToLogic { .. } -> fail @"cannot mix recovery with DelegateToLogic"
        }
      },
    )
  expect
    list.length(list.unique(all_refund_indices)) == list.length(
      all_refund_indices,
    )
  let out = auth.output_at(tx, refund_output)
  let tag_d: Data = own_ref
  and {
    out.address == recovery.refund_address,
    auth.has_inline_datum_tag(out, tag_d),
    custody.value_contains(out.value, own_value),
  }
}
