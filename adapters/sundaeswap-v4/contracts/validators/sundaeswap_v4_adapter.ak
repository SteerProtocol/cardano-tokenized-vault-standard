/// Isolated CVS-3 Tier-2 `PositionSlot` Strategy Adapter for SundaeSwap V4 (Plutus V3).
///
/// Single multi-purpose Plutus V3 validator (`withdraw`, `mint`, `spend`, `publish`)
/// parameterized strictly by `(SundaeV4Config, expected_managed_logic)` (never `vault_id`):
/// - `withdraw`: CVS-3 `adapter_hash` co-validated by `managed_logic.ak` AND SundaeSwap V4
///   `BasicOrder.owner = MultisigScript.Script(own_hash)` cancel authority.
/// - `mint`: Slot Beacon NFT policy `(own_hash, slot_id)` delegating to `withdraw`.
/// - `spend`: Scoop Receipt Escrow Guard at `Address(Script(own_hash), None)` delegating to `withdraw`.
/// - `publish`: returns `False` (Conway anti-poisoning).
///
/// Supported 2-hop lifecycle flows (all health states covered, zero fund lock):
/// 1. Buy Hop 1 (`Allocate`): lock `underlying` into SundaeSwap V4 `order.spend` + mint beacon `+1`.
/// 2. Buy Hop 2a (`Rebalance(Some(sid), None)`): reconcile scooped Buy receipt (`target_asset`) -> `StateDatum`, burn `-1`.
/// 3. Buy Hop 2b (`Unwind(returned, Some(sid), None)`): cancel unscooped Buy order (`order.spend` `Constr 0 []`),
///    manager-authorized OR permissionless post-deadline (`tx_lower >= deadline`), returning `>= offered` to `StateDatum`.
/// 4. Sell Hop 1 (`Unwind(0, None, Some(sell_slot))`): debit `target_asset` from `StateDatum` -> `order.spend`, mint `+1`.
/// 5. Sell Hop 2a (`Unwind(returned, Some(sid), None)`): reconcile scooped Sell receipt -> `StateDatum.idle_assets`,
///    in ALL 4 health states (and permissionlessly post-deadline!), burn `-1`.
/// 6. Sell Hop 2b (`Rebalance(Some(sid), None)`): cancel unscooped Sell order (`order.spend` `Constr 0 []`) -> `StateDatum`.
/// 7a. Sell Hop 2c (`Unwind(0, Some(old_sid), Some(new_slot))`): cancel expired Sell order & atomically re-post
///     with strictly lower `min_out < old_min_out` in ALL 4 health states (`Impaired`/`Closing` recovery).
/// 7b. Buy Receipt Liquidation (`Unwind(0, Some(old_buy_sid), Some(new_sell_slot))`): consume a scooped Buy
///     receipt at `Script(own_hash)` & atomically post a Sell order for `filled_target` in ALL 4 health states
///     (prevents fund lock / `FinalizeClose` bricking if vault becomes `Impaired`/`Insolvent`/`Closing` before Buy Hop 2a!).

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction, Withdraw,
}
use sundaeswap_v4/protocol
use sundaeswap_v4/types.{
  Ada, NativeAsset, ScriptHash, SundaeV4AdapterRedeemer, SundaeV4Config,
  SundaeV4SlotState, cvs_magic, cvs_wire_version, dir_buy, dir_sell,
  token_state,
}

fn decode_option_bytes(raw: Data) -> Option<ByteArray> {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  when tag is {
    0 -> {
      expect [b_d] = fields
      Some(builtin.un_b_data(b_d))
    }
    1 -> {
      expect [] = fields
      None
    }
    _ -> fail
  }
}

fn decode_position_slot(raw: Data) -> (ByteArray, ScriptHash, Int, Int) {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 0
  expect [sid_d, ah_d, dep_d, dl_opt_d] = fields
  let slot_id = builtin.un_b_data(sid_d)
  let adapter_hash = builtin.un_b_data(ah_d)
  let deployed_principal = builtin.un_i_data(dep_d)
  let Pair(dl_tag, dl_fields) = builtin.un_constr_data(dl_opt_d)
  expect dl_tag == 0
  expect [dl_d] = dl_fields
  let deadline = builtin.un_i_data(dl_d)
  expect
    protocol.valid_hash32(slot_id) && protocol.valid_hash28(adapter_hash) && protocol.valid_uqty(
      deployed_principal,
    ) && protocol.valid_posix_ms(deadline)
  (slot_id, adapter_hash, deployed_principal, deadline)
}

fn decode_option_slot(raw: Data) -> Option<(ByteArray, ScriptHash, Int, Int)> {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  when tag is {
    0 -> {
      expect [s_d] = fields
      Some(decode_position_slot(s_d))
    }
    1 -> {
      expect [] = fields
      None
    }
    _ -> fail
  }
}

/// Ensure zero stray beacon inputs and zero stray inputs at `Script(own_hash)`.
fn assert_no_beacon_or_escrow_inputs(tx: Transaction, own_hash: ScriptHash) -> Bool {
  list.all(
    tx.inputs,
    fn(i) {
      dict.is_empty(assets.tokens(i.output.value, own_hash)) && i.output.address.payment_credential != Script(
        own_hash,
      )
    },
  )
}

/// Ensure `source_ref` is distinct from `state_ref`, is the SOLE transaction input carrying any `own_hash` token,
/// and no OTHER input has `payment_credential == Script(own_hash)` (prevents double-satisfaction).
fn load_sole_beacon_input(
  tx: Transaction,
  own_hash: ScriptHash,
  state_ref: OutputReference,
  source_ref: OutputReference,
  slot_id: ByteArray,
) -> Input {
  expect source_ref != state_ref
  expect [sole] =
    list.filter(
      tx.inputs,
      fn(i) { !dict.is_empty(assets.tokens(i.output.value, own_hash)) },
    )
  expect sole.output_reference == source_ref
  expect
    dict.to_pairs(assets.tokens(sole.output.value, own_hash)) == [
      Pair(slot_id, 1),
    ]
  expect
    list.all(
      tx.inputs,
      fn(i) {
        i.output_reference == source_ref || i.output.address.payment_credential != Script(
          own_hash,
        )
      },
    )
  sole
}

/// Verify an output at `order_out_ix` is an exact, canonical SundaeSwap V4 `BasicOrder`
/// with bounded fee/deposit/deadline and exact value carrying `+1 (own_hash, slot_id)`.
fn verify_new_order_output(
  tx: Transaction,
  config: SundaeV4Config,
  own_hash: ScriptHash,
  vault_id: PolicyId,
  slot_id: ByteArray,
  expected_dir: Int,
  expected_offered_qty: Int,
  expected_principal: Int,
  expected_deadline: Int,
  order_out_ix: Int,
  state_out_ix: Int,
) -> Bool {
  expect order_out_ix != state_out_ix
  let order_out: Output = protocol.output_at(tx, order_out_ix)
  expect
    order_out.address == Address {
      payment_credential: Script(config.order_script),
      stake_credential: None,
    } && order_out.reference_script == None
  expect InlineDatum(order_raw) = order_out.datum
  let decoded = protocol.decode_basic_order(order_raw)
  let st = decoded.slot_state
  expect
    order_raw == protocol.build_basic_order_data(
      config,
      own_hash,
      vault_id,
      slot_id,
      st,
    )
  expect
    decoded.owner_script == own_hash && decoded.dest_script == own_hash && decoded.vault_id == vault_id && decoded.slot_id == slot_id && decoded.adapter_hash == own_hash
  expect
    st.direction == expected_dir && st.offered_qty == expected_offered_qty && st.deadline_posix_ms == expected_deadline && st.scooper_fee <= config.max_scooper_fee && st.order_deposit >= config.min_order_deposit
  if expected_dir == dir_buy {
    expect st.offered_qty == expected_principal
  } else {
    expect st.min_out_qty == expected_principal
  }
  let (tx_lower, tx_upper) = protocol.finite_validity_window(tx)
  expect
    protocol.valid_posix_ms(tx_lower) && protocol.valid_posix_ms(tx_upper) && tx_upper < expected_deadline && expected_deadline <= tx_lower + config.max_order_lifetime_ms
  let offered_asset =
    if expected_dir == dir_buy {
      config.underlying
    } else {
      protocol.target_asset(config.target_policy, config.target_name)
    }
  let expected_val =
    protocol.expected_order_value(
      own_hash,
      slot_id,
      offered_asset,
      st.offered_qty,
      st.order_deposit,
      st.scooper_fee,
    )
  order_out.value == expected_val
}

/// Verify a consumed unscooped SundaeSwap V4 `order.spend` input is cancelled via `Constr 0 []`.
fn verify_cancelled_order_input(
  tx: Transaction,
  config: SundaeV4Config,
  own_hash: ScriptHash,
  vault_id: PolicyId,
  slot_id: ByteArray,
  expected_dir: Int,
  source_in: Input,
) -> SundaeV4SlotState {
  expect
    source_in.output.address == Address {
      payment_credential: Script(config.order_script),
      stake_credential: None,
    }
  expect Some(spend_red_d) =
    pairs.get_first(tx.redeemers, Spend(source_in.output_reference))
  // SundaeSwap V4 `order.spend` Cancel redeemer is strictly `Constr 0 []`.
  expect spend_red_d == builtin.constr_data(0, [])
  expect InlineDatum(order_raw) = source_in.output.datum
  let decoded = protocol.decode_basic_order(order_raw)
  let st = decoded.slot_state
  expect
    order_raw == protocol.build_basic_order_data(
      config,
      own_hash,
      vault_id,
      slot_id,
      st,
    )
  expect
    decoded.owner_script == own_hash && decoded.dest_script == own_hash && decoded.vault_id == vault_id && decoded.slot_id == slot_id && decoded.adapter_hash == own_hash && st.direction == expected_dir
  st
}

/// Verify a consumed Scoop Receipt input at `Address(Script(own_hash), None)`.
/// Intentionally does NOT reject griefed dust tokens or `reference_script` attached by a
/// permissionless SundaeSwap V4 filler (prevents permanent receipt lock / DoS).
fn verify_receipt_input(
  own_hash: ScriptHash,
  vault_id: PolicyId,
  slot_id: ByteArray,
  expected_dir: Int,
  source_in: Input,
) -> SundaeV4SlotState {
  expect
    source_in.output.address == Address {
      payment_credential: Script(own_hash),
      stake_credential: None,
    }
  expect InlineDatum(rec_raw) = source_in.output.datum
  let (r_vid, r_sid, r_ah, st) = protocol.decode_position_slot_datum(rec_raw)
  expect
    r_vid == vault_id && r_sid == slot_id && r_ah == own_hash && st.direction == expected_dir
  st
}

validator sundaeswap_v4_adapter(
  config: SundaeV4Config,
  expected_managed_logic: ScriptHash,
) {
  withdraw(
    redeemer: SundaeV4AdapterRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect Some(0) = pairs.get_first(tx.withdrawals, account)
    expect protocol.valid_hash28(expected_managed_logic)
    expect protocol.validate_adapter_config(config, own_hash)
    let SundaeV4AdapterRedeemer { vault_id, source_input_ref, order_output } =
      redeemer
    expect
      protocol.valid_hash28(vault_id) && vault_id != own_hash && vault_id != config.target_policy && vault_id != config.order_script
    let cfg = protocol.load_vault_config_ref(tx, vault_id, config.underlying)
    expect Some(managed_logic) = cfg.managed_logic_opt
    expect managed_logic == expected_managed_logic
    expect Some(0) = pairs.get_first(tx.withdrawals, Script(managed_logic))
    expect Some(ml_red_d) =
      pairs.get_first(tx.redeemers, Withdraw(Script(managed_logic)))
    let Pair(ml_tag, ml_fields) = builtin.un_constr_data(ml_red_d)
    expect ml_tag == 0
    expect [ml_m_d, ml_v_d, ml_vid_d, sref_d, six_d, act_d] = ml_fields
    expect
      builtin.un_b_data(ml_m_d) == cvs_magic && builtin.un_i_data(ml_v_d) == cvs_wire_version && builtin.un_b_data(
        ml_vid_d,
      ) == vault_id
    let state_out_ix = builtin.un_i_data(six_d)
    let state_in = protocol.find_input_d(tx.inputs, sref_d)
    let state_in_addr_d: Data = state_in.output.address
    expect
      state_in_addr_d == cfg.expected_state_addr_d && assets.quantity_of(
        state_in.output.value,
        vault_id,
        token_state,
      ) == 1
    let state_out = protocol.output_at(tx, state_out_ix)
    let state_out_addr_d: Data = state_out.address
    expect
      state_out_addr_d == cfg.expected_state_addr_d && assets.quantity_of(
        state_out.value,
        vault_id,
        token_state,
      ) == 1
    let in_receipts =
      protocol.without_underlying_and_ada(
        state_in.output.value,
        config.underlying,
      )
    let out_receipts =
      protocol.without_underlying_and_ada(state_out.value, config.underlying)
    let own_mint_pairs = dict.to_pairs(assets.tokens(tx.mint, own_hash))
    let Pair(act_tag, act_fields) = builtin.un_constr_data(act_d)
    when act_tag is {
      // Tag 0: Allocate — Buy Hop 1
      0 -> {
        expect [ah_d, amt_d, new_slot_d, adapt_out_d, _added_st_d] = act_fields
        expect builtin.un_b_data(ah_d) == own_hash
        let amount = builtin.un_i_data(amt_d)
        expect amount > 0
        expect Some((slot_id, slot_ah, slot_dep, deadline)) =
          decode_option_slot(new_slot_d)
        let expected_sid = protocol.derive_slot_id(state_in.output_reference)
        expect
          slot_id == expected_sid && slot_ah == own_hash && slot_dep == amount
        expect None = source_input_ref
        expect Some(ord_ix) = order_output
        expect ord_ix == builtin.un_i_data(adapt_out_d)
        expect assert_no_beacon_or_escrow_inputs(tx, own_hash)
        expect own_mint_pairs == [Pair(slot_id, 1)]
        expect
          verify_new_order_output(
            tx,
            config,
            own_hash,
            vault_id,
            slot_id,
            dir_buy,
            amount,
            amount,
            deadline,
            ord_ix,
            state_out_ix,
          )
        out_receipts == in_receipts
      }

      // Tag 1: Unwind
      1 -> {
        expect [ah_d, ret_d, closed_d, new_or_upd_d] = act_fields
        expect builtin.un_b_data(ah_d) == own_hash
        let returned_assets = builtin.un_i_data(ret_d)
        let closed_opt = decode_option_bytes(closed_d)
        let upd_opt = decode_option_slot(new_or_upd_d)
        when (closed_opt, upd_opt) is {
          // Flow 4 — Sell Hop 1: `Unwind(0, None, Some(sell_slot))` (ALL 4 health states)
          (None, Some((slot_id, slot_ah, slot_dep, deadline))) -> {
            expect returned_assets == 0
            let expected_sid = protocol.derive_slot_id(state_in.output_reference)
            expect
              slot_id == expected_sid && slot_ah == own_hash && slot_dep > 0
            expect None = source_input_ref
            expect Some(ord_ix) = order_output
            expect assert_no_beacon_or_escrow_inputs(tx, own_hash)
            expect own_mint_pairs == [Pair(slot_id, 1)]
            let in_target =
              assets.quantity_of(
                in_receipts,
                config.target_policy,
                config.target_name,
              )
            let out_target =
              assets.quantity_of(
                out_receipts,
                config.target_policy,
                config.target_name,
              )
            let sell_qty = in_target - out_target
            expect sell_qty > 0
            expect
              out_receipts == assets.add(
                in_receipts,
                config.target_policy,
                config.target_name,
                -sell_qty,
              )
            verify_new_order_output(
              tx,
              config,
              own_hash,
              vault_id,
              slot_id,
              dir_sell,
              sell_qty,
              slot_dep,
              deadline,
              ord_ix,
              state_out_ix,
            )
          }

          // Flow 3 (Buy Cancel) OR Flow 5 (Sell Receipt Sweep): `Unwind(returned, Some(sid), None)`
          (Some(closed_sid), None) -> {
            expect Some(src_ref) = source_input_ref
            expect None = order_output
            expect own_mint_pairs == [Pair(closed_sid, -1)]
            let source_in =
              load_sole_beacon_input(
                tx,
                own_hash,
                state_in.output_reference,
                src_ref,
                closed_sid,
              )
            if source_in.output.address.payment_credential == Script(
              config.order_script,
            ) {
              let st =
                verify_cancelled_order_input(
                  tx,
                  config,
                  own_hash,
                  vault_id,
                  closed_sid,
                  dir_buy,
                  source_in,
                )
              returned_assets >= st.offered_qty
            } else {
              let st =
                verify_receipt_input(
                  own_hash,
                  vault_id,
                  closed_sid,
                  dir_sell,
                  source_in,
                )
              let proceeds =
                when config.underlying is {
                  Ada -> {
                    let rec_ada = assets.lovelace_of(source_in.output.value)
                    expect rec_ada >= st.order_deposit + st.min_out_qty
                    rec_ada - st.order_deposit
                  }
                  NativeAsset { policy, name } -> {
                    let qty_u =
                      assets.quantity_of(source_in.output.value, policy, name)
                    expect qty_u >= st.min_out_qty
                    qty_u
                  }
                }
              returned_assets >= proceeds
            }
          }

          // Flow 7a (Sell Order Cancel + Re-Post) OR Flow 7b (Scooped Buy Receipt -> Sell Order Liquidation)
          // Runs in ALL 4 health states (prevents lockups in `Impaired`/`Insolvent`/`Closing`)!
          (Some(old_sid), Some((new_sid, new_ah, new_dep, new_dl))) -> {
            expect returned_assets == 0
            let expected_new_sid =
              protocol.derive_slot_id(state_in.output_reference)
            expect
              new_sid == expected_new_sid && new_sid != old_sid && new_ah == own_hash && new_dep > 0
            expect Some(src_ref) = source_input_ref
            expect Some(ord_ix) = order_output
            let source_in =
              load_sole_beacon_input(
                tx,
                own_hash,
                state_in.output_reference,
                src_ref,
                old_sid,
              )
            let (sell_qty, old_principal_bound) =
              if source_in.output.address.payment_credential == Script(
                config.order_script,
              ) {
                // Flow 7a: Cancel unscooped Sell order (`Constr 0 []`) & re-post same `offered_qty`
                let old_st =
                  verify_cancelled_order_input(
                    tx,
                    config,
                    own_hash,
                    vault_id,
                    old_sid,
                    dir_sell,
                    source_in,
                  )
                (old_st.offered_qty, old_st.min_out_qty)
              } else {
                // Flow 7b: Consume scooped Buy receipt at `Script(own_hash)` & liquidate `filled_target` via Sell order
                let old_st =
                  verify_receipt_input(
                    own_hash,
                    vault_id,
                    old_sid,
                    dir_buy,
                    source_in,
                  )
                let filled_target =
                  assets.quantity_of(
                    source_in.output.value,
                    config.target_policy,
                    config.target_name,
                  )
                expect filled_target >= old_st.min_out_qty
                (filled_target, old_st.offered_qty)
              }
            // Strict principal decrease matching `managed_slots.ak` (`upd.deployed_principal < old.deployed_principal`).
            expect new_dep < old_principal_bound
            let own_tokens = assets.tokens(tx.mint, own_hash)
            expect
              dict.size(own_tokens) == 2 && dict.get(own_tokens, old_sid) == Some(
                -1,
              ) && dict.get(own_tokens, new_sid) == Some(1)
            verify_new_order_output(
              tx,
              config,
              own_hash,
              vault_id,
              new_sid,
              dir_sell,
              sell_qty,
              new_dep,
              new_dl,
              ord_ix,
              state_out_ix,
            )
          }

          (None, None) -> False
        }
      }

      // Tag 3: Rebalance — Flow 2 (Buy Receipt -> StateDatum) OR Flow 6 (Healthy Sell Order Cancel -> StateDatum)
      3 -> {
        expect [ah_d, closed_d, new_slot_d] = act_fields
        expect builtin.un_b_data(ah_d) == own_hash
        expect Some(closed_sid) = decode_option_bytes(closed_d)
        expect None = decode_option_slot(new_slot_d)
        expect Some(src_ref) = source_input_ref
        expect None = order_output
        expect own_mint_pairs == [Pair(closed_sid, -1)]
        let source_in =
          load_sole_beacon_input(
            tx,
            own_hash,
            state_in.output_reference,
            src_ref,
            closed_sid,
          )
        let credited_target =
          if source_in.output.address.payment_credential == Script(
            config.order_script,
          ) {
            let st =
              verify_cancelled_order_input(
                tx,
                config,
                own_hash,
                vault_id,
                closed_sid,
                dir_sell,
                source_in,
              )
            st.offered_qty
          } else {
            let st =
              verify_receipt_input(
                own_hash,
                vault_id,
                closed_sid,
                dir_buy,
                source_in,
              )
            let filled_target =
              assets.quantity_of(
                source_in.output.value,
                config.target_policy,
                config.target_name,
              )
            expect filled_target >= st.min_out_qty
            filled_target
          }
        out_receipts == assets.add(
          in_receipts,
          config.target_policy,
          config.target_name,
          credited_target,
        )
      }

      _ -> False
    }
  }

  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    pairs.get_first(tx.withdrawals, Script(policy_id)) == Some(0)
  }

  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(own_in) = transaction.find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own_in.output.address.payment_credential
    pairs.get_first(tx.withdrawals, Script(own_hash)) == Some(0)
  }

  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
