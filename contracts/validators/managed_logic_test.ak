/// Comprehensive positive & negative tests for `managed_logic` (`CVS-MANAGED §3`, v3.4):
/// Allocate, Unwind (all 4 slot modes + permissionless post-deadline recovery), Harvest,
/// Rebalance (cross-adapter co-validation), CheckpointNAV (Modes 1/2/3, CB trip & both CB_EXEMPT,
/// Insolvency + Closing(_, True), ClaimUnderlying, ClaimFeeShares + CIP-113 issuance + HWM ratchet),
/// CIP-113 companion custody, pause auto-clear, EpochReady isolation, receipt isolation, `publish`.

use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, Withdraw,
}
use cvs/constants
use cvs/types.{
  Ada, Allocate, CheckpointNAV, Cip113Programmable, Cip113ProtocolRef,
  Cip68Default, ClaimFeeShares, ClaimUnderlying, Closing, ConfigDatum,
  EpochAttested, EpochOpen, EpochPhase, EpochReady, EpochRealizing, EpochSealed,
  EpochState, FeeSchedule, FeeState, GovernanceConfig, Harvest, HealthState,
  Healthy, Impaired, Key, ManagedAction, ManagedLogicRedeemer,
  ManagedState, ManagedVault, ModuleSet, NativeAsset, NavBasis,
  OnChainSnapshot, OpenAnySettler, PauseState, PortfolioNAV, PositionSlot,
  Rebalance, ShareTokenProfile, StateDatum, StrategyNonceExternal, Unwind,
  ValuationEnvelope, ValidityWindow, VaultTerms, tag_state_datum, wrap_tagged,
}
use managed_logic

const h_vault: PolicyId = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const h_state_guard: ByteArray = #"11111111111111111111111111111111111111111111111111111111"
const h_req_guard: ByteArray = #"22222222222222222222222222222222222222222222222222222222"
const h_config_guard: ByteArray = #"44444444444444444444444444444444444444444444444444444444"
const h_meta_guard: ByteArray = #"55555555555555555555555555555555555555555555555555555555"
const h_lifecycle: ByteArray = #"66666666666666666666666666666666666666666666666666666666"
const h_admin: ByteArray = #"77777777777777777777777777777777777777777777777777777777"
const h_managed: ByteArray = #"abababababababababababababababababababababababababababab"
const h_val_mod: ByteArray = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"
const h_adapter_a: ByteArray = #"ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01"
const h_adapter_b: ByteArray = #"ad02ad02ad02ad02ad02ad02ad02ad02ad02ad02ad02ad02ad02ad02"
const h_adapter_bad: ByteArray = #"ad99ad99ad99ad99ad99ad99ad99ad99ad99ad99ad99ad99ad99ad99"
const h_receipt_pol: PolicyId = #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"
const h_pl_base: ByteArray = #"c1130000000000000000000000000000000000000000000000000001"
const h_pl_global: ByteArray = #"c1130000000000000000000000000000000000000000000000000002"
const h_pp_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000003"
const h_reg_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000004"
const h_share_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000005"
const h_issue_logic: ByteArray = #"c1130000000000000000000000000000000000000000000000000006"
const h_xfer_val: ByteArray = #"c1130000000000000000000000000000000000000000000000000007"
const h_usdm_pol: PolicyId = #"d1130000000000000000000000000000000000000000000000000001"
const vkh_admin: ByteArray = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"
const vkh_mgr: ByteArray = #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"
const vkh_fee: ByteArray = #"0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c"
const h_domain: ByteArray = #"0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
const slot_id_1: ByteArray = #"1000000000000000000000000000000000000000000000000000000000000001"
const slot_id_2: ByteArray = #"2000000000000000000000000000000000000000000000000000000000000002"
const share_label: ByteArray = "svADA"

fn ref_out(tag: ByteArray, idx: Int) -> OutputReference {
  OutputReference {
    transaction_id: bytearray.concat(
      tag,
      #"00000000000000000000000000000000000000000000000000000000000000",
    ),
    output_index: idx,
  }
}

fn vk_addr(vkh: ByteArray) -> Address {
  Address { payment_credential: VerificationKey(vkh), stake_credential: None }
}

fn sc_addr(h: ByteArray) -> Address {
  Address { payment_credential: Script(h), stake_credential: None }
}

fn plb_addr(cred: address.Credential) -> Address {
  Address { payment_credential: Script(h_pl_base), stake_credential: Some(Inline(cred)) }
}

fn cip113_proto() -> Cip113ProtocolRef {
  Cip113ProtocolRef {
    programmable_logic_base: h_pl_base,
    programmable_logic_global: h_pl_global,
    protocol_params_policy: h_pp_pol,
    registry_policy: h_reg_pol,
  }
}

fn base_terms(
  max_dev_bps: Int,
  mgmt_bps: Int,
  perf_bps: Int,
  is_cip113_u: Bool,
  is_cip113_s: Bool,
) -> VaultTerms {
  let settlers_d: Data = OpenAnySettler
  let (underlying, underlying_cip113) =
    if is_cip113_u {
      (NativeAsset { policy: h_usdm_pol, name: "USDM" }, Some(cip113_proto()))
    } else {
      (Ada, None)
    }
  let share_profile: ShareTokenProfile =
    if is_cip113_s {
      Cip113Programmable {
        label: share_label,
        share_policy: h_share_pol,
        protocol: cip113_proto(),
        issuance_logic: h_issue_logic,
        transfer_validator: h_xfer_val,
        third_party_validator: None,
      }
    } else {
      Cip68Default { label: share_label }
    }
  VaultTerms {
    network_domain: h_domain,
    underlying,
    underlying_cip113,
    share_profile,
    accounting_profile: ManagedVault {
      valuation_validator: h_val_mod,
      max_valuation_age_ms: 60_000,
      max_nav_deviation_bps: max_dev_bps,
      allowed_adapters: [h_adapter_a, h_adapter_b],
    },
    stake_ref: None,
    virtual_shares: 1_000,
    virtual_assets: 1_000,
    max_backing: None,
    fees: FeeSchedule {
      entry_bps: 0,
      exit_bps: 0,
      management_bps: mgmt_bps,
      performance_bps: perf_bps,
      fee_recipient: vk_addr(vkh_fee),
    },
    settlers: settlers_d,
    execution_modes: 3,
    max_batch: 8,
    max_request_ttl_ms: 60_000,
    max_tx_validity_ms: 10_000,
    epoch_drain_timeout_ms: 0,
    min_partial_remainder: 0,
    descriptor_hash: None,
  }
}

fn cfg_input(terms: VaultTerms) -> Input {
  let terms_d: Data = terms
  let mods_d: Data =
    ModuleSet {
      state_guard: h_state_guard,
      request_guard: h_req_guard,
      claim_script: None,
      config_guard: h_config_guard,
      metadata_guard: h_meta_guard,
      lifecycle_logic: h_lifecycle,
      admin_logic: h_admin,
      sync_logic: None,
      batch_logic: None,
      managed_logic: Some(h_managed),
      epoch_logic: None,
    }
  let gov_d: Data =
    GovernanceConfig {
      admin: Some(Key { vkh: vkh_admin }),
      pause_authority: Some(Key { vkh: vkh_admin }),
      manager: Some(Key { vkh: vkh_mgr }),
      metadata_authority: None,
      timelock_delay_ms: 86_400_000,
      max_pause_duration_ms: 86_400_000,
      min_reserve_topup_lovelace: 2_000_000,
    }
  let cfg_d: Data =
    ConfigDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      factory_policy: None,
      seed: ref_out(#"00", 0),
      config_version: 1,
      terms: terms_d,
      modules: mods_d,
      governance: gov_d,
      pending_update: None,
      storage_lovelace: 2_000_000,
    }
  Input {
    output_reference: ref_out(#"01", 0),
    output: Output {
      address: sc_addr(h_config_guard),
      value: assets.from_lovelace(2_000_000) |> assets.add(h_vault, constants.token_config, 1),
      datum: InlineDatum(cfg_d),
      reference_script: None,
    },
  }
}

fn slots_data(slots: List<PositionSlot>) -> List<Data> {
  when slots is {
    [] -> []
    [h, ..t] -> {
      let d: Data = h
      [d, ..slots_data(t)]
    }
  }
}

fn mk_ms(n: Int, dep: Int, liab: Int, an: Int, ad: Int, slots: List<PositionSlot>) -> ManagedState {
  ManagedState {
    strategy_nonce: n,
    deployed_value: dep,
    liabilities: liab,
    nav_anchor_num: an,
    nav_anchor_den: ad,
    position_slots: slots_data(slots),
  }
}

fn mk_state(
  seq: Int,
  idle: Int,
  supply: Int,
  storage: Int,
  health: HealthState,
  pause: Option<PauseState>,
  fees: Option<FeeState>,
  ms: ManagedState,
  epoch: Option<Data>,
) -> StateDatum {
  StateDatum {
    magic: constants.magic,
    wire_version: constants.wire_version,
    vault_id: h_vault,
    config_version: 1,
    sequence: seq,
    idle_assets: idle,
    economic_supply: supply,
    storage_lovelace: storage,
    health,
    pause,
    fees,
    managed: Some(ms),
    epoch,
  }
}

fn state_out_of(st: StateDatum, is_cip113_u: Bool, extra: Value) -> Output {
  let base_val =
    if is_cip113_u {
      assets.from_lovelace(st.storage_lovelace)
    } else {
      assets.from_lovelace(st.idle_assets + st.storage_lovelace)
    }
  let st_d: Data = st
  Output {
    address: sc_addr(h_state_guard),
    value: base_val |> assets.add(h_vault, constants.token_state, 1) |> assets.merge(extra),
    datum: InlineDatum(wrap_tagged(st_d, tag_state_datum)),
    reference_script: None,
  }
}

fn finite_range(lo: Int, hi: Int) -> interval.Interval {
  interval.Interval {
    lower_bound: interval.IntervalBound { bound_type: interval.Finite(lo), is_inclusive: True },
    upper_bound: interval.IntervalBound { bound_type: interval.Finite(hi), is_inclusive: False },
  }
}

fn nav_env(
  underlying: types.Asset,
  basis: NavBasis,
  gross: Int,
  liab: Int,
  net: Int,
) -> Data {
  let claim_d: Data =
    PortfolioNAV {
      vault_id: h_vault,
      denom_asset: underlying,
      basis,
      validity: ValidityWindow { valid_from: 0, valid_to: 20_000 },
      gross_assets: gross,
      total_liabilities: liab,
      net_equity: net,
    }
  let env: Data =
    ValuationEnvelope {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claims: [claim_d],
      evidence: Void,
    }
  env
}

fn epoch_data(ep_id: Int, phase: EpochPhase, sealed_seq: Option<Int>) -> Data {
  let ep: Data =
    EpochState {
      epoch_id: ep_id,
      phase,
      sealed_at: Some(1_000),
      sealed_sequence: sealed_seq,
      ready_at: None,
      locked_epoch_x: 0,
      locked_epoch_y: 0,
      total_sealed_deposits: 0,
      total_sealed_redemptions: 0,
      realized_exit_liquidity: 0,
      fill_numerator: 0,
      fill_denominator: 1,
      settled_deposits: 0,
      settled_redemptions: 0,
    }
  ep
}

fn mk_tx(
  terms: VaultTerms,
  st_in: StateDatum,
  st_out: StateDatum,
  is_cip113_u: Bool,
  extra_in_val: Value,
  extra_out_val: Value,
  extra_ins: List<Input>,
  extra_outs: List<Output>,
  withdrawals: Pairs<address.Credential, Int>,
  redeemers: Pairs<transaction.ScriptPurpose, Data>,
  sigs: List<ByteArray>,
  mint: Value,
  lo: Int,
  hi: Int,
) -> Transaction {
  let s_in = Input { output_reference: ref_out(#"02", 0), output: state_out_of(st_in, is_cip113_u, extra_in_val) }
  let s_out = state_out_of(st_out, is_cip113_u, extra_out_val)
  Transaction {
    ..transaction.placeholder,
    inputs: [s_in, ..extra_ins],
    reference_inputs: [cfg_input(terms)],
    outputs: [s_out, ..extra_outs],
    withdrawals,
    redeemers,
    extra_signatories: sigs,
    mint,
    validity_range: finite_range(lo, hi),
  }
}

fn run_managed(tx: Transaction, action: ManagedAction) -> Bool {
  let red =
    ManagedLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: ref_out(#"02", 0),
      state_output: 0,
      action,
    }
  let red_d: Data = red
  managed_logic.managed_logic.withdraw(red_d, Script(h_managed), tx)
}

// ============================================================================
// 1. ALLOCATE
// ============================================================================

test allocate_tier2_slot_with_storage_topup_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let slot = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(20_000) }
  let st_in = mk_state(1, 100_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(0, 0, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(2, 60_000, 100_000, 2_500_000, Healthy, None, None, mk_ms(1, 40_000, 0, 101_000, 101_000, [slot]), None)
  let ad_out = Output { address: sc_addr(h_adapter_a), value: assets.from_lovelace(40_000), datum: NoDatum, reference_script: None }
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [ad_out], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Allocate { adapter_hash: h_adapter_a, amount: 40_000, new_slot: Some(slot), adapter_output: 1, added_storage_lovelace: 500_000 })
}

test allocate_tier1_receipt_and_expired_pause_autoclear_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(5, 90_000, 100_000, 2_000_000, Healthy, Some(PauseState { flags: 4, expires_at: 1_000 }), None, mk_ms(3, 10_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(6, 70_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 30_000, 0, 101_000, 101_000, []), None)
  let ad_out = Output { address: sc_addr(h_adapter_a), value: assets.from_lovelace(20_000), datum: NoDatum, reference_script: None }
  let receipt = assets.from_asset(h_receipt_pol, "qADA", 20_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, receipt, [], [ad_out], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Allocate { adapter_hash: h_adapter_a, amount: 20_000, new_slot: None, adapter_output: 1, added_storage_lovelace: 0 })
}

test allocate_cip113_companion_custody_ok() {
  let terms = base_terms(500, 0, 0, True, False)
  let st_in = mk_state(1, 100_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(0, 0, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(2, 70_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 30_000, 0, 101_000, 101_000, []), None)
  let cust_in = Input { output_reference: ref_out(#"03", 0), output: Output { address: plb_addr(Script(h_vault)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 100_000), datum: NoDatum, reference_script: None } }
  let cust_out = Output { address: plb_addr(Script(h_vault)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 70_000), datum: NoDatum, reference_script: None }
  let ad_out = Output { address: plb_addr(Script(h_adapter_a)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 30_000), datum: NoDatum, reference_script: None }
  let tx = mk_tx(terms, st_in, st_out, True, assets.zero, assets.zero, [cust_in], [ad_out, cust_out], [Pair(Script(h_adapter_a), 0), Pair(Script(h_vault), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Allocate { adapter_hash: h_adapter_a, amount: 30_000, new_slot: None, adapter_output: 1, added_storage_lovelace: 0 })
}

test allocate_rejects_strategy_paused() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let p = Some(PauseState { flags: 4, expires_at: 9_000 })
  let st_in = mk_state(1, 100_000, 100_000, 2_000_000, Healthy, p, None, mk_ms(0, 0, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(2, 90_000, 100_000, 2_000_000, Healthy, p, None, mk_ms(1, 10_000, 0, 101_000, 101_000, []), None)
  let ad_out = Output { address: sc_addr(h_adapter_a), value: assets.from_lovelace(10_000), datum: NoDatum, reference_script: None }
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [ad_out], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Allocate { adapter_hash: h_adapter_a, amount: 10_000, new_slot: None, adapter_output: 1, added_storage_lovelace: 0 })
}

test allocate_rejects_unallowlisted_adapter() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(1, 100_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(0, 0, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(2, 90_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 10_000, 0, 101_000, 101_000, []), None)
  let ad_out = Output { address: sc_addr(h_adapter_bad), value: assets.from_lovelace(10_000), datum: NoDatum, reference_script: None }
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [ad_out], [Pair(Script(h_adapter_bad), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Allocate { adapter_hash: h_adapter_bad, amount: 10_000, new_slot: None, adapter_output: 1, added_storage_lovelace: 0 })
}

test allocate_rejects_cip113_aliasing_vault_custody() fail {
  let terms = base_terms(500, 0, 0, True, False)
  let st_in = mk_state(1, 100_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(0, 0, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(2, 70_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 30_000, 0, 101_000, 101_000, []), None)
  let cust_in = Input { output_reference: ref_out(#"03", 0), output: Output { address: plb_addr(Script(h_vault)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 100_000), datum: NoDatum, reference_script: None } }
  let bad_out = Output { address: plb_addr(Script(h_vault)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 70_000), datum: NoDatum, reference_script: None }
  let tx = mk_tx(terms, st_in, st_out, True, assets.zero, assets.zero, [cust_in], [bad_out], [Pair(Script(h_adapter_a), 0), Pair(Script(h_vault), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Allocate { adapter_hash: h_adapter_a, amount: 30_000, new_slot: None, adapter_output: 1, added_storage_lovelace: 0 })
}

// ============================================================================
// 2. UNWIND (All 4 Slot Modes + Permissionless Post-Deadline Recovery)
// ============================================================================

test unwind_permissionless_post_deadline_even_when_paused_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let slot = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(10_000) }
  let p = Some(PauseState { flags: 4, expires_at: 99_000 })
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Impaired, p, None, mk_ms(2, 40_000, 0, 101_000, 101_000, [slot]), None)
  let st_out = mk_state(6, 60_000, 100_000, 2_000_000, Impaired, p, None, mk_ms(3, 40_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [], assets.zero, 10_000, 12_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: Some(slot_id_1), new_or_updated_slot: None })
}

test unwind_partial_and_signed_negative_deployed_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let s_old = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(50_000) }
  let s_upd = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 15_000, deadline_posix_ms: Some(50_000) }
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 40_000, 0, 101_000, 101_000, [s_old]), None)
  let st_out = mk_state(6, 105_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(3, -5_000, 0, 101_000, 101_000, [s_upd]), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 45_000, closed_slot_id: Some(slot_id_1), new_or_updated_slot: Some(s_upd) })
}

test unwind_tier1_to_tier2_async_order_during_closing_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let new_s = PositionSlot { slot_id: slot_id_2, adapter_hash: h_adapter_a, deployed_principal: 25_000, deadline_posix_ms: Some(30_000) }
  let h = Closing { close_after: 80_000, insolvent: False }
  let st_in = mk_state(7, 75_000, 100_000, 2_000_000, h, None, None, mk_ms(4, 25_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(8, 75_000, 100_000, 2_000_000, h, None, None, mk_ms(5, 25_000, 0, 101_000, 101_000, [new_s]), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: None, new_or_updated_slot: Some(new_s) })
}

test unwind_rejects_noop() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 40_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(6, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(3, 40_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: None, new_or_updated_slot: None })
}

test unwind_rejects_premature_permissionless_recovery() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let slot = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(10_000) }
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 40_000, 0, 101_000, 101_000, [slot]), None)
  let st_out = mk_state(6, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(3, 40_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [], assets.zero, 9_000, 9_999)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: Some(slot_id_1), new_or_updated_slot: None })
}

test unwind_post_deadline_rejects_stripping_tier1_receipt() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let slot = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(10_000) }
  let receipt = assets.from_asset(h_receipt_pol, "qADA", 25_000)
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(2, 40_000, 0, 101_000, 101_000, [slot]), None)
  let st_out = mk_state(6, 60_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(3, 40_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, receipt, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [], assets.zero, 10_000, 12_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: Some(slot_id_1), new_or_updated_slot: None })
}

test unwind_post_deadline_rejects_junk_token_injection() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let slot = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(10_000) }
  let junk = assets.from_asset(h_receipt_pol, "JUNK", 1)
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(2, 40_000, 0, 101_000, 101_000, [slot]), None)
  let st_out = mk_state(6, 60_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(3, 40_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, junk, [], [], [Pair(Script(h_adapter_a), 0)], [], [], assets.zero, 10_000, 12_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: Some(slot_id_1), new_or_updated_slot: None })
}

test unwind_post_deadline_rejects_cip113_vault_withdraw_drain() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let slot = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: Some(10_000) }
  let st_in = mk_state(5, 60_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(2, 40_000, 0, 101_000, 101_000, [slot]), None)
  let st_out = mk_state(6, 60_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(3, 40_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0), Pair(Script(h_vault), 0)], [], [], assets.zero, 10_000, 12_000)
  run_managed(tx, Unwind { adapter_hash: h_adapter_a, returned_assets: 0, closed_slot_id: Some(slot_id_1), new_or_updated_slot: None })
}

// ============================================================================
// 3. HARVEST & 4. REBALANCE
// ============================================================================

test harvest_new_yield_healthy_updates_and_impaired_preserves_anchor_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  // Healthy + 100% cash (deployed_value == 0 && liabilities == 0): updates nav_anchor to (106_000, 101_000)
  let st_h0_in = mk_state(3, 100_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 0, 0, 101_000, 101_000, []), None)
  let st_h0_out = mk_state(4, 105_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 0, 0, 106_000, 101_000, []), None)
  let tx_h0 = mk_tx(terms, st_h0_in, st_h0_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  // Healthy + deployed_value != 0: preserves nav_anchor unchanged (101_000, 101_000)
  let st_hd_in = mk_state(3, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 50_000, 0, 101_000, 101_000, []), None)
  let st_hd_out = mk_state(4, 55_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 50_000, 0, 101_000, 101_000, []), None)
  let tx_hd = mk_tx(terms, st_hd_in, st_hd_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  // Impaired (even 100% cash): preserves nav_anchor unchanged (101_000, 101_000)
  let st_i_in = mk_state(3, 100_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(1, 0, 0, 101_000, 101_000, []), None)
  let st_i_out = mk_state(4, 105_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(2, 0, 0, 101_000, 101_000, []), None)
  let tx_i = mk_tx(terms, st_i_in, st_i_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  and {
    run_managed(tx_h0, Harvest { adapter_hash: h_adapter_a, harvested_assets: 5_000, is_new_yield: True }),
    run_managed(tx_hd, Harvest { adapter_hash: h_adapter_a, harvested_assets: 5_000, is_new_yield: True }),
    run_managed(tx_i, Harvest { adapter_hash: h_adapter_a, harvested_assets: 5_000, is_new_yield: True }),
  }
}

test harvest_new_yield_healthy_deployed_rejects_anchor_overwrite() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(3, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(4, 55_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 50_000, 0, 106_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Harvest { adapter_hash: h_adapter_a, harvested_assets: 5_000, is_new_yield: True })
}

test harvest_new_yield_impaired_rejects_anchor_overwrite() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(3, 50_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(1, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(4, 55_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(2, 50_000, 0, 106_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Harvest { adapter_hash: h_adapter_a, harvested_assets: 5_000, is_new_yield: True })
}

test harvest_marked_yield_preserves_anchor_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(3, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(1, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(4, 55_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(2, 45_000, 0, 101_000, 101_000, []), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Harvest { adapter_hash: h_adapter_a, harvested_assets: 5_000, is_new_yield: False })
}

test rebalance_cross_adapter_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let s_a = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: None }
  let s_b = PositionSlot { slot_id: slot_id_2, adapter_hash: h_adapter_b, deployed_principal: 40_000, deadline_posix_ms: Some(40_000) }
  let st_in = mk_state(10, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(5, 40_000, 0, 101_000, 101_000, [s_a]), None)
  let st_out = mk_state(11, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(6, 40_000, 0, 101_000, 101_000, [s_b]), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0), Pair(Script(h_adapter_b), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Rebalance { adapter_hash: h_adapter_a, closed_slot_id: Some(slot_id_1), new_slot: Some(s_b) })
}

test rebalance_cross_adapter_missing_dest_withdraw_fails() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let s_a = PositionSlot { slot_id: slot_id_1, adapter_hash: h_adapter_a, deployed_principal: 40_000, deadline_posix_ms: None }
  let s_b = PositionSlot { slot_id: slot_id_2, adapter_hash: h_adapter_b, deployed_principal: 40_000, deadline_posix_ms: None }
  let st_in = mk_state(10, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(5, 40_000, 0, 101_000, 101_000, [s_a]), None)
  let st_out = mk_state(11, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(6, 40_000, 0, 101_000, 101_000, [s_b]), None)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_adapter_a), 0)], [], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, Rebalance { adapter_hash: h_adapter_a, closed_slot_id: Some(slot_id_1), new_slot: Some(s_b) })
}

// ============================================================================
// 5. CHECKPOINT_NAV (Modes 1/2/3, CB Trip/Exempt, Insolvency, Fees, Isolation)
// ============================================================================

test checkpoint_permissionless_cb_trip_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(10, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(7, 50_000, 0, 101_000, 101_000, []), None)
  // CB-trip preserves deployed_value & liabilities unchanged!
  let st_out = mk_state(11, 50_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(7, 50_000, 0, 101_000, 101_000, []), None)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 7 }, 30_000, 0, 30_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_cb_trip_rejects_writing_breaching_deployed_value() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(10, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(7, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(11, 50_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(7, 30_000, 0, 101_000, 101_000, []), None)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 7 }, 30_000, 0, 30_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_impaired_manager_cb_breach_fails() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(10, 50_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(7, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(11, 50_000, 100_000, 2_000_000, Impaired, None, None, mk_ms(7, 30_000, 0, 81_000, 101_000, []), None)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 7 }, 30_000, 0, 30_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_cb_exempt_100pct_cash_profit_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(12, 120_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(8, -20_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(13, 120_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(8, 0, 0, 121_000, 101_000, []), None)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 8 }, 0, 0, 0)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_cb_exempt_admin_mode1_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(12, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(8, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(13, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(8, 75_000, 0, 126_000, 101_000, []), None)
  let env = nav_env(Ada, OnChainSnapshot { state_ref: ref_out(#"02", 0) }, 125_000, 0, 125_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_admin], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_permissionless_insolvency_closing_resets_fees_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let fs_in = FeeState { owed_fees: 6_000, fee_mgmt_rem: 123_456, last_fee_timestamp: 1_000, hwm_num: 101_000, hwm_den: 101_000 }
  let fs_out = FeeState { ..fs_in, owed_fees: 0, fee_mgmt_rem: 0 }
  let st_in = mk_state(10, 20_000, 100_000, 2_000_000, Closing { close_after: 90_000, insolvent: False }, None, Some(fs_in), mk_ms(3, 80_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(11, 20_000, 100_000, 2_000_000, Closing { close_after: 90_000, insolvent: True }, None, Some(fs_out), mk_ms(3, 10_000, 25_000, 101_000, 101_000, []), None)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 3 }, 10_000, 25_000, -15_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_mode3_epoch_attested_sealed_and_realizing_ok() {
  let terms = base_terms(500, 0, 0, False, False)
  let ep_s = Some(epoch_data(2, EpochSealed, Some(15)))
  let st_in = mk_state(15, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), ep_s)
  let st_out = mk_state(16, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 52_000, 0, 103_000, 101_000, []), ep_s)
  let env_s = nav_env(Ada, EpochAttested { epoch_id: 2, sealed_seq: 15, strategy_nonce: 4 }, 52_000, 0, 52_000)
  let tx_s = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env_s)], [vkh_mgr], assets.zero, 1_000, 5_000)
  let ep_r = Some(epoch_data(3, EpochRealizing, Some(20)))
  let st_r_in = mk_state(22, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(9, 40_000, 0, 101_000, 101_000, []), ep_r)
  let st_r_out = mk_state(23, 60_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(9, 41_000, 0, 102_000, 101_000, []), ep_r)
  let env_r = nav_env(Ada, EpochAttested { epoch_id: 3, sealed_seq: 20, strategy_nonce: 9 }, 41_000, 0, 41_000)
  let tx_r = mk_tx(terms, st_r_in, st_r_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env_r)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx_s, CheckpointNAV { fee_claim: None }) && run_managed(tx_r, CheckpointNAV { fee_claim: None })
}

test checkpoint_mode3_rejects_epoch_open() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let ep = Some(epoch_data(2, EpochOpen, Some(15)))
  let st_in = mk_state(15, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), ep)
  let st_out = mk_state(16, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 52_000, 0, 103_000, 101_000, []), ep)
  let env = nav_env(Ada, EpochAttested { epoch_id: 2, sealed_seq: 15, strategy_nonce: 4 }, 52_000, 0, 52_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_claim_underlying_cip113_ok() {
  let terms = base_terms(500, 0, 0, True, False)
  let fs_in = FeeState { owed_fees: 5_000, fee_mgmt_rem: 0, last_fee_timestamp: 1_000, hwm_num: 101_000, hwm_den: 101_000 }
  let fs_out = FeeState { ..fs_in, owed_fees: 2_000 }
  let st_in = mk_state(5, 55_000, 100_000, 2_000_000, Impaired, None, Some(fs_in), mk_ms(1, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(6, 52_000, 100_000, 2_000_000, Impaired, None, Some(fs_out), mk_ms(1, 50_000, 0, 101_000, 101_000, []), None)
  let cust_in = Input { output_reference: ref_out(#"03", 0), output: Output { address: plb_addr(Script(h_vault)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 55_000), datum: NoDatum, reference_script: None } }
  let cust_out = Output { address: plb_addr(Script(h_vault)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 52_000), datum: NoDatum, reference_script: None }
  let tag_d: Data = ref_out(#"02", 0)
  let fee_out = Output { address: plb_addr(VerificationKey(vkh_fee)), value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 3_000), datum: InlineDatum(tag_d), reference_script: None }
  let env = nav_env(terms.underlying, StrategyNonceExternal { strategy_nonce: 1 }, 50_000, 0, 50_000)
  let tx = mk_tx(terms, st_in, st_out, True, assets.zero, assets.zero, [cust_in], [fee_out, cust_out], [Pair(Script(h_val_mod), 0), Pair(Script(h_vault), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: Some(ClaimUnderlying { amount: 3_000, fee_output: 1 }) })
}

test checkpoint_claim_fee_shares_zero_idle_cip113_shares_ok() {
  let terms = base_terms(500, 0, 0, False, True)
  let fs_in = FeeState { owed_fees: 4_000, fee_mgmt_rem: 0, last_fee_timestamp: 1_000, hwm_num: 100_000, hwm_den: 101_000 }
  let fs_out = FeeState { ..fs_in, owed_fees: 0, hwm_num: 105_000, hwm_den: 105_000 }
  let st_in = mk_state(5, 0, 100_000, 2_000_000, Healthy, None, Some(fs_in), mk_ms(2, 104_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(6, 0, 104_000, 2_000_000, Healthy, None, Some(fs_out), mk_ms(2, 104_000, 0, 105_000, 105_000, []), None)
  let sname = bytearray.concat(constants.cip67_ft_prefix, share_label)
  let tag_d: Data = ref_out(#"02", 0)
  let fee_out = Output { address: plb_addr(VerificationKey(vkh_fee)), value: assets.from_lovelace(2_000_000) |> assets.add(h_share_pol, sname, 4_000), datum: InlineDatum(tag_d), reference_script: None }
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 2 }, 104_000, 0, 104_000)
  let mint = assets.from_asset(h_share_pol, sname, 4_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [fee_out], [Pair(Script(h_val_mod), 0), Pair(Script(h_issue_logic), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], mint, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: Some(ClaimFeeShares { amount: 4_000, fee_output: 1 }) })
}

test checkpoint_rejects_receipt_mutation() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let st_in = mk_state(15, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(16, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), None)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 4 }, 50_000, 0, 50_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.from_asset(h_receipt_pol, "qADA", 10_000), assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test checkpoint_rejects_stray_cip113_vault_withdraw_on_zero_delta() fail {
  let terms = base_terms(500, 0, 0, True, False)
  let st_in = mk_state(15, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), None)
  let st_out = mk_state(16, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), None)
  let env = nav_env(terms.underlying, StrategyNonceExternal { strategy_nonce: 4 }, 50_000, 0, 50_000)
  let tx = mk_tx(terms, st_in, st_out, True, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0), Pair(Script(h_vault), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

// ============================================================================
// 6. EPOCH READY ISOLATION & CONWAY PUBLISH GUARD
// ============================================================================

test epoch_ready_rejects_checkpoint_nav() fail {
  let terms = base_terms(500, 0, 0, False, False)
  let ep_r = Some(epoch_data(2, EpochReady, Some(15)))
  let st_in = mk_state(15, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), ep_r)
  let st_out = mk_state(16, 50_000, 100_000, 2_000_000, Healthy, None, None, mk_ms(4, 50_000, 0, 101_000, 101_000, []), ep_r)
  let env = nav_env(Ada, StrategyNonceExternal { strategy_nonce: 4 }, 50_000, 0, 50_000)
  let tx = mk_tx(terms, st_in, st_out, False, assets.zero, assets.zero, [], [], [Pair(Script(h_val_mod), 0)], [Pair(Withdraw(Script(h_val_mod)), env)], [vkh_mgr], assets.zero, 1_000, 5_000)
  run_managed(tx, CheckpointNAV { fee_claim: None })
}

test managed_logic_publish_always_false() {
  let cert = UnregisterCredential { credential: Script(h_managed), refund: Never }
  !managed_logic.managed_logic.publish(Void, cert, transaction.placeholder)
}
