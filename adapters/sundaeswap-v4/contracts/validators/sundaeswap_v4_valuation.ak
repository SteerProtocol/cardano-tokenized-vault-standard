/// Isolated CVS-3 Mode 1 Deterministic Valuation Provider for SundaeSwap V4 CLMM Pools (Plutus V3).
///
/// Parameterized strictly by `SundaeV4PoolConfig` (never `vault_id`) and supports BOTH
/// CVS-WIRE-3 Unified Valuation v1 claim kinds in one withdraw-zero script:
/// - **Tag 0 (`AssetPrice`):** Deterministic orientation-safe `target_asset` <-> `underlying`
///   single-band CLMM quotes (`ConvertToShares`, `ConvertToAssets`, `PreviewRedeem`) with
///   unique `(tag, input)` queries.
/// - **Tag 1 (`PortfolioNAV`, `OnChainSnapshot(state_ref)`):** Deterministic 1-tx vault NAV
///   pricing `idle_assets` + Tier-1 `target_asset` + `0..16` unique active Tier-2 `PositionSlot`s
///   using **cumulative CLMM price impact** (prevents multi-slot splitting inflation and guarantees
///   total target-backed NAV never exceeds physical pool reserves or single-liquidation proceeds).

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Transaction}
use sundaeswap_v4/protocol
use sundaeswap_v4/types.{
  Ada, NativeAsset, SundaeV4PoolConfig, SundaeV4ValuationEvidence,
  cip68_user_nft_prefix, cvs_magic, cvs_wire_version, dir_buy, dir_sell,
  max_position_slots, max_valuation_claims, token_state,
}

fn decode_validity_window(val_d: Data) -> (Int, Int) {
  let Pair(tag, fields) = builtin.un_constr_data(val_d)
  expect tag == 0
  expect [vf_d, vt_d] = fields
  let valid_from = builtin.un_i_data(vf_d)
  let valid_to = builtin.un_i_data(vt_d)
  expect
    protocol.valid_posix_ms(valid_from) && protocol.valid_posix_ms(valid_to) && valid_from < valid_to
  (valid_from, valid_to)
}

fn verify_price_assertions(
  assertions: List<Data>,
  seen: List<(Int, Int)>,
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  config: SundaeV4PoolConfig,
) -> Bool {
  when assertions is {
    [] -> True
    [a_raw, ..rest] -> {
      let Pair(tag, a_fields) = builtin.un_constr_data(a_raw)
      expect [in_d, out_d] = a_fields
      let in_qty = builtin.un_i_data(in_d)
      let out_qty = builtin.un_i_data(out_d)
      expect protocol.valid_uqty(in_qty) && protocol.valid_uqty(out_qty)
      let key = (tag, in_qty)
      expect !list.has(seen, key)
      let matched =
        if tag == 0 {
          // ConvertToShares { assets_in (underlying), shares_out (target_asset) }
          out_qty == protocol.clmm_quote_underlying_to_target(
            res0,
            res1,
            underlying_is_tok0,
            k,
            in_qty,
            config.band_lo,
            config.band_hi,
            config.band_scale,
            config.fee_bps,
            False,
          )
        } else if tag == 1 || tag == 5 {
          // ConvertToAssets (1) & PreviewRedeem (5): target_asset -> underlying
          out_qty == protocol.clmm_quote_target_to_underlying(
            res0,
            res1,
            underlying_is_tok0,
            k,
            in_qty,
            config.band_lo,
            config.band_hi,
            config.band_scale,
            config.fee_bps,
            False,
          )
        } else {
          False
        }
      expect matched
      verify_price_assertions(
        rest,
        [key, ..seen],
        res0,
        res1,
        underlying_is_tok0,
        k,
        config,
      )
    }
  }
}

fn verify_asset_price_claim(
  fields: List<Data>,
  config: SundaeV4PoolConfig,
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  expect [market_d, subject_d, denom_d, val_d, assertions_d] = fields
  let pool_nft_name = bytearray.concat(cip68_user_nft_prefix, config.pool_id)
  let expected_und_d: Data = config.underlying
  expect
    market_d == protocol.native_asset_d(config.pool_policy, pool_nft_name) && subject_d == protocol.native_asset_d(
      config.target_policy,
      config.target_name,
    ) && denom_d == expected_und_d
  let (valid_from, valid_to) = decode_validity_window(val_d)
  expect
    valid_from <= tx_lower && tx_upper <= valid_to && valid_to - valid_from <= config.max_quote_window_ms
  let assertions = builtin.un_list_data(assertions_d)
  let n_assert = list.length(assertions)
  expect n_assert >= 1 && n_assert <= max_valuation_claims
  verify_price_assertions(
    assertions,
    [],
    res0,
    res1,
    underlying_is_tok0,
    k,
    config,
  )
}

fn find_input_exclusive_d(tx: Transaction, ref_d: Data) -> Input {
  let matches =
    fn(i: Input) {
      let r_d: Data = i.output_reference
      r_d == ref_d
    }
  when
    (list.filter(tx.inputs, matches), list.filter(tx.reference_inputs, matches))
  is {
    ([single], []) -> single
    ([], [single]) -> single
    _ -> fail
  }
}

/// Marginal CLMM valuation for an incremental `target_delta` added on top of `cum_target`:
/// returns `(new_cum_target, new_cum_quote, marginal_value)`.
/// Telescopes across Tier-1 + all active Tier-2 slots so multi-slot splitting NEVER inflates NAV.
fn marginal_target_quote(
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  config: SundaeV4PoolConfig,
  cum_target: Int,
  cum_quote: Int,
  target_delta: Int,
) -> (Int, Int, Int) {
  let next_cum = cum_target + target_delta
  let next_quote =
    protocol.clmm_quote_target_to_underlying(
      res0,
      res1,
      underlying_is_tok0,
      k,
      next_cum,
      config.band_lo,
      config.band_hi,
      config.band_scale,
      config.fee_bps,
      True,
    )
  let marginal =
    if next_quote >= cum_quote {
      next_quote - cum_quote
    } else {
      0
    }
  (next_cum, next_quote, marginal)
}

/// Conservatively price a single active Tier-2 `PositionSlot` with cumulative CLMM impact.
/// Returns `(slot_id, slot_value, next_cum_target, next_cum_quote)`.
fn value_position_slot(
  tx: Transaction,
  config: SundaeV4PoolConfig,
  vault_id: PolicyId,
  slot_d: Data,
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  cum_target: Int,
  cum_quote: Int,
) -> (ByteArray, Int, Int, Int) {
  let Pair(s_tag, s_fields) = builtin.un_constr_data(slot_d)
  expect s_tag == 0
  expect [sid_d, ah_d, _dep_d, dl_opt_d] = s_fields
  let slot_id = builtin.un_b_data(sid_d)
  let adapter_hash = builtin.un_b_data(ah_d)
  expect protocol.valid_hash32(slot_id) && adapter_hash == config.adapter_hash
  let Pair(dl_tag, dl_fields) = builtin.un_constr_data(dl_opt_d)
  expect dl_tag == 0
  expect [dl_d] = dl_fields
  let expected_dl = builtin.un_i_data(dl_d)
  expect [beacon_ref] =
    list.filter(
      tx.reference_inputs,
      fn(i) {
        assets.quantity_of(i.output.value, config.adapter_hash, slot_id) != 0
      },
    )
  expect
    assets.quantity_of(beacon_ref.output.value, config.adapter_hash, slot_id) == 1
  let o = beacon_ref.output
  let target = protocol.target_asset(config.target_policy, config.target_name)
  if o.address == Address {
    payment_credential: Script(config.order_script),
    stake_credential: None,
  } {
    expect InlineDatum(order_raw) = o.datum
    let decoded = protocol.decode_basic_order(order_raw)
    let st = decoded.slot_state
    expect
      decoded.owner_script == config.adapter_hash && decoded.dest_script == config.adapter_hash && decoded.vault_id == vault_id && decoded.slot_id == slot_id && decoded.adapter_hash == config.adapter_hash && st.deadline_posix_ms == expected_dl
    if st.direction == dir_buy {
      expect
        decoded.offered_asset == config.underlying && decoded.min_out_asset == target
      let min_phys =
        when config.underlying is {
          Ada -> st.offered_qty + st.order_deposit + st.scooper_fee
          NativeAsset { .. } -> st.offered_qty
        }
      expect protocol.asset_quantity(o.value, config.underlying) >= min_phys
      let (next_cum, next_quote, marginal) =
        marginal_target_quote(
          res0,
          res1,
          underlying_is_tok0,
          k,
          config,
          cum_target,
          cum_quote,
          st.min_out_qty,
        )
      (slot_id, protocol.min_int(st.offered_qty, marginal), next_cum, next_quote)
    } else {
      expect
        st.direction == dir_sell && decoded.offered_asset == target && decoded.min_out_asset == config.underlying
      expect
        assets.quantity_of(o.value, config.target_policy, config.target_name) >= st.offered_qty
      let (next_cum, next_quote, marginal) =
        marginal_target_quote(
          res0,
          res1,
          underlying_is_tok0,
          k,
          config,
          cum_target,
          cum_quote,
          st.offered_qty,
        )
      (slot_id, protocol.min_int(st.min_out_qty, marginal), next_cum, next_quote)
    }
  } else {
    expect
      o.address == Address {
        payment_credential: Script(config.adapter_hash),
        stake_credential: None,
      }
    expect InlineDatum(rec_raw) = o.datum
    let (r_vid, r_sid, r_ah, st) = protocol.decode_position_slot_datum(rec_raw)
    expect
      r_vid == vault_id && r_sid == slot_id && r_ah == config.adapter_hash && st.deadline_posix_ms == expected_dl
    if st.direction == dir_buy {
      let filled_target =
        assets.quantity_of(o.value, config.target_policy, config.target_name)
      expect filled_target >= st.min_out_qty
      let (next_cum, next_quote, marginal) =
        marginal_target_quote(
          res0,
          res1,
          underlying_is_tok0,
          k,
          config,
          cum_target,
          cum_quote,
          filled_target,
        )
      (slot_id, marginal, next_cum, next_quote)
    } else {
      expect st.direction == dir_sell
      let proceeds =
        when config.underlying is {
          Ada -> {
            let rec_ada = assets.lovelace_of(o.value)
            expect rec_ada >= st.order_deposit + st.min_out_qty
            rec_ada - st.order_deposit
          }
          NativeAsset { policy, name } -> {
            let qty_u = assets.quantity_of(o.value, policy, name)
            expect qty_u >= st.min_out_qty
            qty_u
          }
        }
      (slot_id, proceeds, cum_target, cum_quote)
    }
  }
}

fn sum_position_slots(
  slots: List<Data>,
  seen: List<ByteArray>,
  tx: Transaction,
  config: SundaeV4PoolConfig,
  vault_id: PolicyId,
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  cum_target: Int,
  cum_quote: Int,
  acc: Int,
) -> Int {
  when slots is {
    [] -> acc
    [slot_d, ..rest] -> {
      let (sid, v, next_cum, next_quote) =
        value_position_slot(
          tx,
          config,
          vault_id,
          slot_d,
          res0,
          res1,
          underlying_is_tok0,
          k,
          cum_target,
          cum_quote,
        )
      expect !list.has(seen, sid)
      sum_position_slots(
        rest,
        [sid, ..seen],
        tx,
        config,
        vault_id,
        res0,
        res1,
        underlying_is_tok0,
        k,
        next_cum,
        next_quote,
        acc + v,
      )
    }
  }
}

fn verify_portfolio_nav_claim(
  tx: Transaction,
  fields: List<Data>,
  config: SundaeV4PoolConfig,
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  expect [vid_d, denom_d, prov_d, val_d, gross_d, liab_d, net_d] = fields
  let vault_id = builtin.un_b_data(vid_d)
  expect
    protocol.valid_hash28(vault_id) && vault_id != config.target_policy && vault_id != config.adapter_hash && vault_id != config.pool_policy && vault_id != config.order_script
  let expected_und_d: Data = config.underlying
  expect denom_d == expected_und_d
  let gross_assets = builtin.un_i_data(gross_d)
  let total_liabilities = builtin.un_i_data(liab_d)
  let net_equity = builtin.un_i_data(net_d)
  expect
    protocol.valid_uqty(gross_assets) && protocol.valid_uqty(total_liabilities) && net_equity == gross_assets - total_liabilities
  let Pair(pr_tag, pr_fields) = builtin.un_constr_data(prov_d)
  expect pr_tag == 0
  expect [state_ref_d] = pr_fields
  let (valid_from, valid_to) = decode_validity_window(val_d)
  let cfg = protocol.load_vault_config_any(tx, vault_id, config.underlying)
  expect Some(max_age) = cfg.max_valuation_age_ms_opt
  let effective_max_age = protocol.min_int(max_age, config.max_quote_window_ms)
  expect
    valid_from <= tx_lower && tx_upper <= valid_to && valid_to - valid_from <= effective_max_age
  let state_in = find_input_exclusive_d(tx, state_ref_d)
  let state_addr_d: Data = state_in.output.address
  expect
    state_addr_d == cfg.expected_state_addr_d && assets.quantity_of(
      state_in.output.value,
      vault_id,
      token_state,
    ) == 1
  expect InlineDatum(st_raw) = state_in.output.datum
  let Pair(st_tag, st_fields) = builtin.un_constr_data(st_raw)
  expect st_tag == 1
  expect [
    st_m_d,
    st_v_d,
    st_vid_d,
    st_ver_d,
    _seq_d,
    idle_d,
    _sup_d,
    _stor_d,
    _health_d,
    _pause_d,
    _fees_d,
    managed_opt_d,
    _epoch_d,
  ] = st_fields
  expect
    builtin.un_b_data(st_m_d) == cvs_magic && builtin.un_i_data(st_v_d) == cvs_wire_version && builtin.un_b_data(
      st_vid_d,
    ) == vault_id && builtin.un_i_data(st_ver_d) == cfg.cfg_ver
  let idle_assets = builtin.un_i_data(idle_d)
  expect protocol.valid_uqty(idle_assets)
  let Pair(mo_tag, mo_fields) = builtin.un_constr_data(managed_opt_d)
  expect mo_tag == 0
  expect [ms_d] = mo_fields
  let Pair(ms_tag, ms_fields) = builtin.un_constr_data(ms_d)
  expect ms_tag == 0
  expect [_nonce_d, _dep_d, liab_ms_d, _an_d, _ad_d, slots_d] = ms_fields
  let ms_liab = builtin.un_i_data(liab_ms_d)
  let slots = builtin.un_list_data(slots_d)
  expect ms_liab == 0 && total_liabilities == 0 && list.length(slots) <= max_position_slots
  let target_qty =
    assets.quantity_of(
      state_in.output.value,
      config.target_policy,
      config.target_name,
    )
  let expected_state_tokens =
    if target_qty > 0 {
      assets.from_asset(vault_id, token_state, 1)
        |> assets.add(config.target_policy, config.target_name, target_qty)
    } else {
      assets.from_asset(vault_id, token_state, 1)
    }
  expect
    protocol.without_underlying_and_ada(
      state_in.output.value,
      config.underlying,
    ) == expected_state_tokens
  let tier1_value =
    protocol.clmm_quote_target_to_underlying(
      res0,
      res1,
      underlying_is_tok0,
      k,
      target_qty,
      config.band_lo,
      config.band_hi,
      config.band_scale,
      config.fee_bps,
      True,
    )
  let tier2_value =
    sum_position_slots(
      slots,
      [],
      tx,
      config,
      vault_id,
      res0,
      res1,
      underlying_is_tok0,
      k,
      target_qty,
      tier1_value,
      0,
    )
  gross_assets == idle_assets + tier1_value + tier2_value
}

fn verify_claims(
  claims: List<Data>,
  tx: Transaction,
  config: SundaeV4PoolConfig,
  res0: Int,
  res1: Int,
  underlying_is_tok0: Bool,
  k: Int,
  tx_lower: Int,
  tx_upper: Int,
) -> Bool {
  when claims is {
    [] -> True
    [claim_d, ..rest] -> {
      let Pair(tag, fields) = builtin.un_constr_data(claim_d)
      let ok =
        when tag is {
          0 ->
            verify_asset_price_claim(
              fields,
              config,
              res0,
              res1,
              underlying_is_tok0,
              k,
              tx_lower,
              tx_upper,
            )
          1 ->
            verify_portfolio_nav_claim(
              tx,
              fields,
              config,
              res0,
              res1,
              underlying_is_tok0,
              k,
              tx_lower,
              tx_upper,
            )
          _ -> False
        }
      expect ok
      verify_claims(
        rest,
        tx,
        config,
        res0,
        res1,
        underlying_is_tok0,
        k,
        tx_lower,
        tx_upper,
      )
    }
  }
}

validator sundaeswap_v4_valuation(config: SundaeV4PoolConfig) {
  withdraw(envelope_raw: Data, account: Credential, tx: Transaction) {
    expect Script(_) = account
    expect Some(0) = pairs.get_first(tx.withdrawals, account)
    expect protocol.validate_pool_config(config)
    let Pair(env_tag, env_fields) = builtin.un_constr_data(envelope_raw)
    expect env_tag == 0
    expect [m_d, v_d, claims_d, ev_d] = env_fields
    expect
      builtin.un_b_data(m_d) == cvs_magic && builtin.un_i_data(v_d) == cvs_wire_version
    let claims = builtin.un_list_data(claims_d)
    let n_claims = list.length(claims)
    expect n_claims >= 1 && n_claims <= max_valuation_claims
    expect SundaeV4ValuationEvidence { pool_ref, clmm_counter }: SundaeV4ValuationEvidence =
      ev_d
    let (tx_lower, tx_upper) = protocol.finite_validity_window(tx)
    expect
      protocol.valid_posix_ms(tx_lower) && protocol.valid_posix_ms(tx_upper)
    let (res0, res1, underlying_is_tok0) =
      protocol.load_pool_reserves(tx, config, pool_ref)
    expect
      protocol.verify_clmm_counter(
        res0,
        res1,
        clmm_counter,
        config.band_lo,
        config.band_hi,
        config.band_scale,
      )
    verify_claims(
      claims,
      tx,
      config,
      res0,
      res1,
      underlying_is_tok0,
      clmm_counter,
      tx_lower,
      tx_upper,
    )
  }

  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
