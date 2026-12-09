/// Comprehensive positive & negative tests for `epoch_logic` (`CVS-ASYNC §7.2, §8`, v3.4):
/// SealEpoch, BeginRealizing, LockEpochReady (Mode 1 w/ non-empty slots, Mode 3 EpochAttested,
/// Mode 2 rejection, CB check, single-shot fee accrual, 4-condition full-drain, deposit-only,
/// Impaired deposit block, X_lock overflow, zero-mint on CIP-68 & CIP-113),
/// CompleteEpoch (permissionless full drain, manager/admin drain-timeout, settler rejection,
/// permissionless post-TTL), AbortEpoch (manager/admin, permissionless Insolvent & post-TTL),
/// expired pause auto-clear, Tier-1 receipt conservation, and `publish { False }`.

use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Withdraw,
}
use cvs/constants
use cvs/types.{
  AbortEpoch, Ada, AllowlistedSettlers, BeginRealizing, Cip113Programmable,
  Cip113ProtocolRef, Cip68Default, Closing, CompleteEpoch, ConfigDatum,
  DirectCustody, EpochAction, EpochAttested, EpochLogicRedeemer, EpochOpen,
  EpochPhase, EpochReady, EpochRealizing, EpochSealed, EpochState, FeeSchedule,
  FeeState, GovernanceConfig, HealthState, Healthy, Impaired, Insolvent, Key,
  LockEpochReady, ManagedState, ManagedVault, ModuleSet, NavBasis,
  OnChainSnapshot, OpenAnySettler, PauseState, PortfolioNAV, PositionSlot,
  SealEpoch, ShareTokenProfile, StateDatum, StrategyNonceExternal,
  ValuationEnvelope, ValidityWindow, VaultTerms, tag_state_datum, wrap_tagged,
}
use epoch_logic

const h_vault: PolicyId = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const h_state_guard: ByteArray = #"11111111111111111111111111111111111111111111111111111111"
const h_req_guard: ByteArray = #"22222222222222222222222222222222222222222222222222222222"
const h_claim: ByteArray = #"33333333333333333333333333333333333333333333333333333333"
const h_config_guard: ByteArray = #"44444444444444444444444444444444444444444444444444444444"
const h_meta_guard: ByteArray = #"55555555555555555555555555555555555555555555555555555555"
const h_lifecycle: ByteArray = #"66666666666666666666666666666666666666666666666666666666"
const h_admin: ByteArray = #"77777777777777777777777777777777777777777777777777777777"
const h_batch: ByteArray = #"88888888888888888888888888888888888888888888888888888888"
const h_managed: ByteArray = #"abababababababababababababababababababababababababababab"
const h_epoch: ByteArray = #"edededededededededededededededededededededededededededed"
const h_val_mod: ByteArray = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"
const h_adapter_a: ByteArray = #"ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01ad01"
const h_receipt_pol: PolicyId = #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"
const h_pl_base: ByteArray = #"c1130000000000000000000000000000000000000000000000000001"
const h_pl_global: ByteArray = #"c1130000000000000000000000000000000000000000000000000002"
const h_pp_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000003"
const h_reg_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000004"
const h_share_pol: PolicyId = #"c1130000000000000000000000000000000000000000000000000005"
const h_issue_logic: ByteArray = #"c1130000000000000000000000000000000000000000000000000006"
const h_xfer_val: ByteArray = #"c1130000000000000000000000000000000000000000000000000007"
const vkh_admin: ByteArray = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"
const vkh_mgr: ByteArray = #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"
const vkh_settler: ByteArray = #"0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d"
const vkh_fee: ByteArray = #"0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c"
const h_domain: ByteArray = #"0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
const slot_id_1: ByteArray = #"1000000000000000000000000000000000000000000000000000000000000001"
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

fn cip113_proto() -> Cip113ProtocolRef {
  Cip113ProtocolRef {
    programmable_logic_base: h_pl_base,
    programmable_logic_global: h_pl_global,
    protocol_params_policy: h_pp_pol,
    registry_policy: h_reg_pol,
  }
}

fn mk_terms(
  is_managed: Bool,
  exit_bps: Int,
  mgmt_bps: Int,
  perf_bps: Int,
  max_dev_bps: Int,
  is_cip113_s: Bool,
  allowlisted: Bool,
  drain_timeout_ms: Int,
) -> VaultTerms {
  let settlers_d: Data =
    if allowlisted {
      AllowlistedSettlers { allowed: [Key { vkh: vkh_settler }] }
    } else {
      OpenAnySettler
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
  let accounting_profile =
    if is_managed {
      ManagedVault {
        valuation_validator: h_val_mod,
        max_valuation_age_ms: 60_000,
        max_nav_deviation_bps: max_dev_bps,
        allowed_adapters: [h_adapter_a],
      }
    } else {
      DirectCustody
    }
  VaultTerms {
    network_domain: h_domain,
    underlying: Ada,
    underlying_cip113: None,
    share_profile,
    accounting_profile,
    stake_ref: None,
    virtual_shares: 1_000,
    virtual_assets: 1_000,
    max_backing: None,
    fees: FeeSchedule {
      entry_bps: 0,
      exit_bps,
      management_bps: mgmt_bps,
      performance_bps: perf_bps,
      fee_recipient: vk_addr(vkh_fee),
    },
    settlers: settlers_d,
    execution_modes: 12,
    max_batch: 8,
    max_request_ttl_ms: 3_600_000,
    max_tx_validity_ms: 60_000,
    epoch_drain_timeout_ms: drain_timeout_ms,
    min_partial_remainder: 100,
    descriptor_hash: None,
  }
}

fn mk_cfg_input(terms: VaultTerms, has_manager: Bool) -> Input {
  let terms_d: Data = terms
  let mods_d: Data =
    ModuleSet {
      state_guard: h_state_guard,
      request_guard: h_req_guard,
      claim_script: Some(h_claim),
      config_guard: h_config_guard,
      metadata_guard: h_meta_guard,
      lifecycle_logic: h_lifecycle,
      admin_logic: h_admin,
      sync_logic: None,
      batch_logic: Some(h_batch),
      managed_logic: Some(h_managed),
      epoch_logic: Some(h_epoch),
    }
  let gov_d: Data =
    GovernanceConfig {
      admin: Some(Key { vkh: vkh_admin }),
      pause_authority: Some(Key { vkh: vkh_admin }),
      manager: if has_manager {
        Some(Key { vkh: vkh_mgr })
      } else {
        None
      },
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
      value: assets.from_lovelace(2_000_000)
        |> assets.add(h_vault, constants.token_config, 1),
      datum: InlineDatum(cfg_d),
      reference_script: None,
    },
  }
}

fn mk_epoch(
  epoch_id: Int,
  phase: EpochPhase,
  sealed_at: Option<Int>,
  sealed_sequence: Option<Int>,
  ready_at: Option<Int>,
  lx: Int,
  ly: Int,
  tsd: Int,
  tsr: Int,
  rel: Int,
  fnum: Int,
  fden: Int,
  sdep: Int,
  sred: Int,
) -> Data {
  let d: Data =
    EpochState {
      epoch_id,
      phase,
      sealed_at,
      sealed_sequence,
      ready_at,
      locked_epoch_x: lx,
      locked_epoch_y: ly,
      total_sealed_deposits: tsd,
      total_sealed_redemptions: tsr,
      realized_exit_liquidity: rel,
      fill_numerator: fnum,
      fill_denominator: fden,
      settled_deposits: sdep,
      settled_redemptions: sred,
    }
  d
}

fn mk_state_out(
  seq: Int,
  idle: Int,
  supply: Int,
  health: HealthState,
  pause: Option<PauseState>,
  fees: Option<FeeState>,
  managed: Option<ManagedState>,
  ep_d: Data,
  extra_val: Value,
) -> Output {
  let st_raw: Data =
    StateDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      config_version: 1,
      sequence: seq,
      idle_assets: idle,
      economic_supply: supply,
      storage_lovelace: 2_000_000,
      health,
      pause,
      fees,
      managed,
      epoch: Some(ep_d),
    }
  let base_val =
    assets.from_lovelace(2_000_000 + idle)
      |> assets.add(h_vault, constants.token_state, 1)
  Output {
    address: sc_addr(h_state_guard),
    value: assets.merge(base_val, extra_val),
    datum: InlineDatum(wrap_tagged(st_raw, tag_state_datum)),
    reference_script: None,
  }
}

fn mk_val_env(
  basis: NavBasis,
  v_from: Int,
  v_to: Int,
  gross: Int,
  liab: Int,
  net: Int,
) -> Data {
  let claim_d: Data =
    PortfolioNAV {
      vault_id: h_vault,
      denom_asset: Ada,
      basis,
      validity: ValidityWindow { valid_from: v_from, valid_to: v_to },
      gross_assets: gross,
      total_liabilities: liab,
      net_equity: net,
    }
  let ev_d: Data = #""
  let env_d: Data =
    ValuationEnvelope {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claims: [claim_d],
      evidence: ev_d,
    }
  env_d
}

fn mk_redeemer(sref: OutputReference, action: EpochAction) -> Data {
  let r: Data =
    EpochLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: sref,
      state_output: 0,
      action,
    }
  r
}

fn mk_tx(
  cfg_in: Input,
  st_in: Input,
  st_out: Output,
  red_d: Data,
  signers: List<ByteArray>,
  range_opt: Option<(Int, Int)>,
  val_env_opt: Option<Data>,
  mint: Value,
) -> Transaction {
  let vr =
    when range_opt is {
      Some((lo, hi)) -> interval.between(lo, hi - 1)
      None -> interval.everything
    }
  let (withdrawals, redeemers) =
    when val_env_opt is {
      None ->
        (
          [Pair(Script(h_epoch), 0)],
          [Pair(Withdraw(Script(h_epoch)), red_d)],
        )
      Some(env_d) ->
        (
          [Pair(Script(h_epoch), 0), Pair(Script(h_val_mod), 0)],
          [
            Pair(Withdraw(Script(h_epoch)), red_d),
            Pair(Withdraw(Script(h_val_mod)), env_d),
          ],
        )
    }
  Transaction {
    ..transaction.placeholder,
    inputs: [st_in],
    reference_inputs: [cfg_in],
    outputs: [st_out],
    mint,
    withdrawals,
    redeemers,
    extra_signatories: signers,
    validity_range: vr,
  }
}

fn base_ms(nonce: Int, dep: Int, liab: Int, an: Int, ad: Int, slots: List<Data>) -> ManagedState {
  ManagedState {
    strategy_nonce: nonce,
    deployed_value: dep,
    liabilities: liab,
    nav_anchor_num: an,
    nav_anchor_den: ad,
    position_slots: slots,
  }
}

fn sample_slot_d() -> Data {
  let d: Data =
    PositionSlot {
      slot_id: slot_id_1,
      adapter_hash: h_adapter_a,
      deployed_principal: 5_000_000,
      deadline_posix_ms: Some(9_000_000),
    }
  d
}

// ----------------------------------------------------------------------------
// 1. SealEpoch (Tag 0)
// ----------------------------------------------------------------------------

test seal_epoch_managed_manager_with_pause_autoclear_and_receipts_ok() {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"10", 0)
  let receipt = assets.from_asset(h_receipt_pol, "qADA", 100)
  let ms = base_ms(3, 5_000_000, 0, 10_001_000, 10_001_000, [sample_slot_d()])
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochSealed,
      Some(1_000_000),
      Some(6),
      None,
      0,
      0,
      2_000_000,
      3_000_000,
      0,
      0,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        5,
        5_000_000,
        10_000_000,
        Healthy,
        Some(PauseState { flags: 15, expires_at: 900_000 }),
        None,
        Some(ms),
        ep_in,
        receipt,
      ),
    }
  let st_out =
    mk_state_out(
      6,
      5_000_000,
      10_000_000,
      Healthy,
      None,
      None,
      Some(ms),
      ep_out,
      receipt,
    )
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 2_000_000, sealed_redemptions: 3_000_000 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_direct_custody_settler_when_no_manager_ok() {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"11", 0)
  let ep_in = mk_epoch(2, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      2,
      EpochSealed,
      Some(2_000_000),
      Some(2),
      None,
      0,
      0,
      5_000_000,
      0,
      0,
      0,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 0, 0, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 0, 0, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 5_000_000, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((2_000_000, 2_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_empty_totals() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"12", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 0, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_redemptions_gt_supply() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"13", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 1_000_001, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 0, sealed_redemptions: 1_000_001 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_deposits_when_impaired() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"14", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 500_000, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Impaired, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Impaired, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 500_000, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_nonzero_mint() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"15", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 500_000, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 500_000, sealed_redemptions: 0 })
  let bad_mint = assets.from_asset(h_vault, "BAD", 1)
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_000_000, 1_010_000)), None, bad_mint)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_open_any_settler_config() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, False, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"16", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 500_000, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 500_000, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_admin], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

// ----------------------------------------------------------------------------
// 2. BeginRealizing (Tag 1)
// ----------------------------------------------------------------------------

test begin_realizing_manager_ok() {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"20", 0)
  let ms = base_ms(3, 5_000_000, 0, 10_001_000, 10_001_000, [sample_slot_d()])
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(6), None, 0, 0, 0, 3_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochRealizing, Some(1_000_000), Some(6), None, 0, 0, 0, 3_000_000, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(6, 5_000_000, 10_000_000, Healthy, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(7, 5_000_000, 10_000_000, Healthy, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, BeginRealizing)
  let tx = mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], None, None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test begin_realizing_rejects_non_manager() fail {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"21", 0)
  let ms = base_ms(3, 5_000_000, 0, 10_001_000, 10_001_000, [])
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(6), None, 0, 0, 0, 3_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochRealizing, Some(1_000_000), Some(6), None, 0, 0, 0, 3_000_000, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(6, 5_000_000, 10_000_000, Healthy, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(7, 5_000_000, 10_000_000, Healthy, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, BeginRealizing)
  let tx = mk_tx(cfg_in, st_in, st_out, red, [vkh_admin], None, None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

// ----------------------------------------------------------------------------
// 3. LockEpochReady (Tag 2)
// ----------------------------------------------------------------------------

test lock_epoch_ready_managed_mode3_with_fee_accrual_and_anchor_update_ok() {
  // Managed vault with 2000 bps performance fee, 0 mgmt fee, 500 bps CB, Mode 3 EpochAttested
  let terms = mk_terms(True, 0, 0, 2000, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"30", 0)
  let slots = [sample_slot_d()]
  // Anchor: 10_001_000 / 10_001_000 (1.0); live: idle 6_000_000 + net_ext 4_200_000 = 10_200_000 (+2% <= 5% CB!)
  let ms_in = base_ms(4, 4_000_000, 0, 10_001_000, 10_001_000, slots)
  let fs_in =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1_000_000,
      hwm_num: 10_001_000,
      hwm_den: 10_001_000,
    }
  // Performance fee: excess = (10_200_000 + 1000) - 10_001_000 = 200_000 -> f_perf = 40_000
  // e_pre = 10_200_000 - 40_000 = 10_160_000 -> x_lock = 10_161_000, y_lock = 10_001_000
  let fs_out =
    FeeState {
      owed_fees: 40_000,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 2_000_000,
      hwm_num: 10_161_000,
      hwm_den: 10_001_000,
    }
  // Mode 3: gross=4_500_000, liab=300_000, net=4_200_000 -> dep_next=4_500_000, liab_next=300_000
  let ms_out = base_ms(4, 4_500_000, 300_000, 10_161_000, 10_001_000, slots)
  let ep_in =
    mk_epoch(
      1,
      EpochRealizing,
      Some(1_500_000),
      Some(6),
      None,
      0,
      0,
      1_000_000,
      4_000_000,
      0,
      0,
      1,
      0,
      0,
    )
  // Pro-rata 50% (fill_num=1, fill_den=2): s_fill_max=2_000_000 -> g = floor(2_000_000 * 10_161_000 / 10_001_000) = 2_031_996
  // exit_liquidity = 2_500_000 <= min(idle 6_000_000, e_pre 10_160_000) and < e_pre and >= 2_031_996!
  let ep_out =
    mk_epoch(
      1,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      10_161_000,
      10_001_000,
      1_000_000,
      4_000_000,
      2_500_000,
      1,
      2,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        8,
        6_000_000,
        10_000_000,
        Healthy,
        None,
        Some(fs_in),
        Some(ms_in),
        ep_in,
        assets.zero,
      ),
    }
  let st_out =
    mk_state_out(
      9,
      6_000_000,
      10_000_000,
      Healthy,
      None,
      Some(fs_out),
      Some(ms_out),
      ep_out,
      assets.zero,
    )
  let env_d =
    mk_val_env(
      EpochAttested { epoch_id: 1, sealed_seq: 6, strategy_nonce: 4 },
      1_990_000,
      2_040_000,
      4_500_000,
      300_000,
      4_200_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 2_500_000, fill_num: 1, fill_den: 2 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_managed_mode1_with_nonempty_slots_ok() {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"31", 0)
  let slots = [sample_slot_d()]
  let ms_in = base_ms(4, 4_000_000, 0, 10_001_000, 10_001_000, slots)
  // Mode 1: gross=10_100_000 (total incl. idle 6_000_000), liab=100_000, net=10_000_000
  // -> dep_next = gross - idle = 4_100_000, liab_next = 100_000, e_0 = 10_000_000
  let ms_out = base_ms(4, 4_100_000, 100_000, 10_001_000, 10_001_000, slots)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_500_000), Some(6), None, 0, 0, 0, 2_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      10_001_000,
      10_001_000,
      0,
      2_000_000,
      2_000_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(8, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_in), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(9, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_out), ep_out, assets.zero)
  let env_d =
    mk_val_env(
      OnChainSnapshot { state_ref: sref },
      1_990_000,
      2_040_000,
      10_100_000,
      100_000,
      10_000_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 2_000_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_mode2_strategy_nonce_external() fail {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"32", 0)
  let ms_in = base_ms(4, 4_000_000, 0, 10_001_000, 10_001_000, [])
  let ms_out = base_ms(4, 4_000_000, 0, 10_001_000, 10_001_000, [])
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_500_000), Some(6), None, 0, 0, 0, 2_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      10_001_000,
      10_001_000,
      0,
      2_000_000,
      2_000_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(8, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_in), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(9, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_out), ep_out, assets.zero)
  let env_d =
    mk_val_env(
      StrategyNonceExternal { strategy_nonce: 4 },
      1_990_000,
      2_040_000,
      4_000_000,
      0,
      4_000_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 2_000_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_stale_strategy_nonce() fail {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"33", 0)
  let ms_in = base_ms(4, 4_000_000, 0, 10_001_000, 10_001_000, [])
  let ep_in =
    mk_epoch(0, EpochRealizing, Some(1_500_000), Some(6), None, 0, 0, 0, 2_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      10_001_000,
      10_001_000,
      0,
      2_000_000,
      2_000_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(8, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_in), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(9, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_in), ep_out, assets.zero)
  let env_d =
    mk_val_env(
      EpochAttested { epoch_id: 0, sealed_seq: 6, strategy_nonce: 3 },
      1_990_000,
      2_040_000,
      4_000_000,
      0,
      4_000_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 2_000_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_cb_breach() fail {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"34", 0)
  let ms_in = base_ms(4, 4_000_000, 0, 10_001_000, 10_001_000, [])
  // +10% jump breaches 500 bps CB!
  let ms_out = base_ms(4, 5_000_000, 0, 11_001_000, 10_001_000, [])
  let ep_in =
    mk_epoch(0, EpochRealizing, Some(1_500_000), Some(6), None, 0, 0, 0, 2_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      11_001_000,
      10_001_000,
      0,
      2_000_000,
      2_500_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(8, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_in), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(9, 6_000_000, 10_000_000, Healthy, None, None, Some(ms_out), ep_out, assets.zero)
  let env_d =
    mk_val_env(
      EpochAttested { epoch_id: 0, sealed_seq: 6, strategy_nonce: 4 },
      1_990_000,
      2_040_000,
      5_000_000,
      0,
      5_000_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 2_500_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_impaired_with_sealed_deposits() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"35", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 1_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      1_000_000,
      0,
      0,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 5_000_000, 5_000_000, Impaired, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 5_000_000, 5_000_000, Impaired, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_exact_4_condition_full_drain_closing_ok() {
  // Closing(_, False) waives exit_bps=100 -> effective_exit_bps=0!
  // All 4 conditions hold: total_sealed_redemptions == s_0, fill_num == fill_den,
  // effective_exit_bps == 0, floor((s_0 - 1) * X_lock / Y_lock) < e_pre!
  let terms = mk_terms(False, 100, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"36", 0)
  let closing_h = Closing { close_after: 5_000_000, insolvent: False }
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 5_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      0,
      5_000_000,
      5_000_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 5_000_000, 5_000_000, closing_h, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 5_000_000, 5_000_000, closing_h, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 5_000_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_full_drain_when_exit_bps_nonzero() fail {
  // Healthy with exit_bps=100 -> condition 3 fails -> exit_liquidity == e_pre MUST reject!
  let terms = mk_terms(False, 100, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"37", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 5_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      0,
      5_000_000,
      5_000_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 5_000_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_underfunded_exit_liquidity() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"38", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 2_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      0,
      2_000_000,
      1_999_999,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_out, assets.zero)
  // net_floor = 2_000_000 > exit_liquidity = 1_999_999 -> MUST reject!
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 1_999_999, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_deposit_only_direct_custody_ok() {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"39", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 3_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      1_000,
      1_000,
      3_000_000,
      0,
      0,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 0, 0, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 0, 0, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_cip113_share_mint() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, True, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"3a", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 3_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      1_000,
      1_000,
      3_000_000,
      0,
      0,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 0, 0, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 0, 0, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 1 })
  let bad_mint =
    assets.from_asset(
      h_share_pol,
      bytearray.concat(constants.cip67_ft_prefix, share_label),
      1,
    )
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, bad_mint)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

// ----------------------------------------------------------------------------
// 4. CompleteEpoch (Tag 3)
// ----------------------------------------------------------------------------

test complete_epoch_permissionless_full_drain_ok() {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"40", 0)
  let ep_in =
    mk_epoch(
      4,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      1_000_000,
      2_000_000,
      0,
      1,
      1,
      1_000_000,
      2_000_000,
    )
  let ep_out = mk_epoch(5, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, CompleteEpoch)
  // Permissionless: zero signers, unbounded validity range!
  let tx = mk_tx(cfg_in, st_in, st_out, red, [], None, None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test complete_epoch_manager_drain_timeout_ok() {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"41", 0)
  let ms = base_ms(4, 0, 0, 5_001_000, 5_001_000, [])
  let ep_in =
    mk_epoch(
      4,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      1_000_000,
      2_000_000,
      500_000,
      1,
      1,
      0,
      1_500_000,
    )
  let ep_out = mk_epoch(5, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, CompleteEpoch)
  // tx_lower == ready_at (1_500_000) + drain_timeout (600_000) == 2_100_000
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_100_000, 2_110_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test complete_epoch_rejects_settler_at_drain_timeout() fail {
  // Settler (non-manager, non-admin) MUST NOT trigger drain-timeout escape!
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"42", 0)
  let ms = base_ms(4, 0, 0, 5_001_000, 5_001_000, [])
  let ep_in =
    mk_epoch(
      4,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      1_000_000,
      2_000_000,
      500_000,
      1,
      1,
      0,
      1_500_000,
    )
  let ep_out = mk_epoch(5, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, CompleteEpoch)
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((2_100_000, 2_110_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test complete_epoch_permissionless_post_ttl_ok() {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"43", 0)
  let ep_in =
    mk_epoch(
      4,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      1_000_000,
      2_000_000,
      2_000_000,
      1,
      1,
      0,
      0,
    )
  let ep_out = mk_epoch(5, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, CompleteEpoch)
  // tx_lower == sealed_at (1_000_000) + max_request_ttl_ms (3_600_000) == 4_600_000
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [], Some((4_600_000, 4_610_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test complete_epoch_rejects_premature_undrained() fail {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"44", 0)
  let ms = base_ms(4, 0, 0, 5_001_000, 5_001_000, [])
  let ep_in =
    mk_epoch(
      4,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      1_000_000,
      2_000_000,
      2_000_000,
      1,
      1,
      0,
      0,
    )
  let ep_out = mk_epoch(5, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, CompleteEpoch)
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_099_999, 2_110_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

// ----------------------------------------------------------------------------
// 5. AbortEpoch (Tag 4) & Publish Guard
// ----------------------------------------------------------------------------

test abort_epoch_manager_anytime_ok() {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"50", 0)
  let ms = base_ms(4, 0, 0, 5_001_000, 5_001_000, [])
  let ep_in =
    mk_epoch(7, EpochRealizing, Some(1_000_000), Some(2), None, 0, 0, 1_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out = mk_epoch(8, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Impaired, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Impaired, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, AbortEpoch)
  let tx = mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], None, None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test abort_epoch_permissionless_insolvent_ok() {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"51", 0)
  let ep_in =
    mk_epoch(7, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 1_000_000, 0, 0, 1, 0, 0)
  let ep_out = mk_epoch(8, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 0, 4_000_000, Insolvent, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 0, 4_000_000, Insolvent, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, AbortEpoch)
  let tx = mk_tx(cfg_in, st_in, st_out, red, [], None, None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test abort_epoch_permissionless_post_ttl_ok() {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"52", 0)
  let ep_in =
    mk_epoch(7, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 1_000_000, 0, 0, 1, 0, 0)
  let ep_out = mk_epoch(8, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, AbortEpoch)
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [], Some((4_600_000, 4_610_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test abort_epoch_rejects_unauthorized_early() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"53", 0)
  let ep_in =
    mk_epoch(7, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 1_000_000, 0, 0, 1, 0, 0)
  let ep_out = mk_epoch(8, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, AbortEpoch)
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((2_000_000, 2_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test abort_epoch_rejects_from_ready() fail {
  let terms = mk_terms(True, 0, 0, 0, 500, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"54", 0)
  let ms = base_ms(4, 0, 0, 5_001_000, 5_001_000, [])
  let ep_in =
    mk_epoch(
      7,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      0,
      1_000_000,
      1_000_000,
      1,
      1,
      0,
      0,
    )
  let ep_out = mk_epoch(8, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(4, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(5, 4_000_000, 4_000_000, Healthy, None, None, Some(ms), ep_out, assets.zero)
  let red = mk_redeemer(sref, AbortEpoch)
  let tx = mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], None, None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test epoch_logic_rejects_publish() {
  let r: Data = 0
  !epoch_logic.epoch_logic.publish(
    r,
    UnregisterCredential { credential: Script(h_epoch), refund: Never },
    transaction.placeholder,
  )
}

// ----------------------------------------------------------------------------
// 6. Round-1 Audit Remediation Regressions ([H-1], [M-2], [L-1], [L-2], [L-3])
// ----------------------------------------------------------------------------

test lock_epoch_ready_rejects_fee_encumbered_gross_redemption_h1() fail {
  // [H-1]: idle = 2_000_000, owed_fees_post = 500_000, exit_bps = 500 (5%),
  // e_pre = 9_500_000, s_0 = 10_000_000 -> x_lock = 9_501_000, y_lock = 10_001_000.
  // total_sealed_redemptions = 1_650_000, fill = 1/1 -> g = 1_567_508, f_out = 74_644, net_floor = 1_492_864.
  // exit_liquidity = 1_495_000 satisfies owed + exit_liq (1_995_000) <= idle (2_000_000),
  // BUT owed + g (2_067_508) > idle (2_000_000) -> MUST reject!
  let terms = mk_terms(True, 500, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"60", 0)
  let ms_in = base_ms(4, 8_000_000, 0, 9_501_000, 10_001_000, [])
  let ms_out = base_ms(4, 8_000_000, 0, 9_501_000, 10_001_000, [])
  let fs =
    FeeState {
      owed_fees: 500_000,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1_000_000,
      hwm_num: 10_001_000,
      hwm_den: 10_001_000,
    }
  let ep_in =
    mk_epoch(0, EpochRealizing, Some(1_500_000), Some(6), None, 0, 0, 0, 1_650_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      9_501_000,
      10_001_000,
      0,
      1_650_000,
      1_495_000,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        8,
        2_000_000,
        10_000_000,
        Healthy,
        None,
        Some(fs),
        Some(ms_in),
        ep_in,
        assets.zero,
      ),
    }
  let st_out =
    mk_state_out(
      9,
      2_000_000,
      10_000_000,
      Healthy,
      None,
      Some(fs),
      Some(ms_out),
      ep_out,
      assets.zero,
    )
  let env_d =
    mk_val_env(
      EpochAttested { epoch_id: 0, sealed_seq: 6, strategy_nonce: 4 },
      1_990_000,
      2_040_000,
      8_000_000,
      0,
      8_000_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 1_495_000, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_fee_encumbered_exit_liquidity_h1() fail {
  // [H-1]: owed_fees_post (500_000) + g (950_004) <= idle (2_000_000),
  // BUT owed_fees_post (500_000) + exit_liquidity (1_500_001) > idle (2_000_000) -> MUST reject!
  let terms = mk_terms(True, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"61", 0)
  let ms_in = base_ms(4, 8_000_000, 0, 9_501_000, 10_001_000, [])
  let ms_out = base_ms(4, 8_000_000, 0, 9_501_000, 10_001_000, [])
  let fs =
    FeeState {
      owed_fees: 500_000,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1_000_000,
      hwm_num: 10_001_000,
      hwm_den: 10_001_000,
    }
  let ep_in =
    mk_epoch(0, EpochRealizing, Some(1_500_000), Some(6), None, 0, 0, 0, 1_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      9_501_000,
      10_001_000,
      0,
      1_000_000,
      1_500_001,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        8,
        2_000_000,
        10_000_000,
        Healthy,
        None,
        Some(fs),
        Some(ms_in),
        ep_in,
        assets.zero,
      ),
    }
  let st_out =
    mk_state_out(
      9,
      2_000_000,
      10_000_000,
      Healthy,
      None,
      Some(fs),
      Some(ms_out),
      ep_out,
      assets.zero,
    )
  let env_d =
    mk_val_env(
      EpochAttested { epoch_id: 0, sealed_seq: 6, strategy_nonce: 4 },
      1_990_000,
      2_040_000,
      8_000_000,
      0,
      8_000_000,
    )
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 1_500_001, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_deposit_only_allows_owed_fees_gt_idle_ok() {
  // [H-1] deposit-only preservation: total_sealed_redemptions == 0 MUST still succeed when owed_fees_post > idle_assets!
  let terms = mk_terms(True, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"62", 0)
  let ms_in = base_ms(4, 9_900_000, 0, 9_501_000, 10_001_000, [])
  let ms_out = base_ms(4, 9_900_000, 0, 9_501_000, 10_001_000, [])
  let fs =
    FeeState {
      owed_fees: 500_000,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1_000_000,
      hwm_num: 10_001_000,
      hwm_den: 10_001_000,
    }
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_500_000), Some(6), None, 0, 0, 1_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      9_501_000,
      10_001_000,
      1_000_000,
      0,
      0,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        8,
        100_000,
        10_000_000,
        Healthy,
        None,
        Some(fs),
        Some(ms_in),
        ep_in,
        assets.zero,
      ),
    }
  let st_out =
    mk_state_out(
      9,
      100_000,
      10_000_000,
      Healthy,
      None,
      Some(fs),
      Some(ms_out),
      ep_out,
      assets.zero,
    )
  let env_d =
    mk_val_env(
      EpochAttested { epoch_id: 0, sealed_seq: 6, strategy_nonce: 4 },
      1_990_000,
      2_040_000,
      9_900_000,
      0,
      9_900_000,
    )
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_gross_gt_e_pre_after_drawdown_m2() fail {
  // [M-2]: Post-drawdown ManagedVault: idle=1_000, gross=1_000, liab=500 -> e_pre=500, s_0=10_000, exit_bps=500.
  // x_lock=1_500, y_lock=11_000, total_sealed_redemptions=3_700, fill=1/1 -> g=504 > e_pre(500),
  // net_floor=480 <= exit_liquidity=490 < e_pre(500), owed(0)+g(504) <= idle(1_000).
  // ONLY g < e_pre || (g == e_pre && full_drain_ok) rejects this stall-inducing lock!
  let terms = mk_terms(True, 500, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, True)
  let sref = ref_out(#"63", 0)
  let ms_in = base_ms(4, 0, 500, 1_500, 11_000, [])
  let ms_out = base_ms(4, 0, 500, 1_500, 11_000, [])
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_500_000), Some(6), None, 0, 0, 0, 3_700, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_500_000),
      Some(6),
      Some(2_000_000),
      1_500,
      11_000,
      0,
      3_700,
      490,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(8, 1_000, 10_000, Healthy, None, None, Some(ms_in), ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(9, 1_000, 10_000, Healthy, None, None, Some(ms_out), ep_out, assets.zero)
  let env_d =
    mk_val_env(
      OnChainSnapshot { state_ref: sref },
      1_990_000,
      2_040_000,
      1_000,
      500,
      500,
    )
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 490, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_mgr], Some((2_000_000, 2_010_000)), Some(env_d), assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_gross_eq_e_pre_with_exit_bps_m2() fail {
  // [M-2]: DirectCustody with exit_bps=100, e_pre=5_000_000, s_0=5_000_000, sealed_red=5_000_000, fill=1/1:
  // g = 5_000_000 == e_pre, net_floor = 4_950_495, exit_liquidity = 4_950_495 < e_pre!
  // full_drain_ok is False because effective_exit_bps == 100 != 0 -> MUST reject!
  let terms = mk_terms(False, 100, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"64", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 5_000_000, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      0,
      5_000_000,
      4_950_495,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red =
    mk_redeemer(sref, LockEpochReady { exit_liquidity: 4_950_495, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_degenerate_zero_s_fill_max_l3() fail {
  // [L-3]: total_sealed_redemptions=100, fill_num=1, fill_den=101 -> s_fill_max=0 -> MUST reject!
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"65", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 100, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(1_500_000),
      5_001_000,
      5_001_000,
      0,
      100,
      0,
      1,
      101,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 101 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_500_000, 1_510_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_deposits_when_async_entry_disabled_l1() fail {
  // [L-1]: execution_modes = 9 (sync_entry | async_exit; async_entry bit 4 cleared) -> sd > 0 MUST reject!
  let base_t = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let terms = VaultTerms { ..base_t, execution_modes: 9 }
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"66", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 500_000, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 500_000, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_redemptions_when_async_exit_disabled_l1() fail {
  // [L-1]: execution_modes = 6 (sync_exit | async_entry; async_exit bit 8 cleared) -> sr > 0 MUST reject!
  let base_t = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let terms = VaultTerms { ..base_t, execution_modes: 6 }
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"67", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 0, 500_000, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 0, sealed_redemptions: 500_000 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((1_000_000, 1_010_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_negative_tx_lower_l2() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"68", 0)
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(-10), Some(2), None, 0, 0, 500_000, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 500_000, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((-10, 100)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test seal_epoch_rejects_tx_lower_above_posix_ms_max_l2() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"69", 0)
  let bad_lo = constants.posix_ms_max + 1
  let ep_in = mk_epoch(0, EpochOpen, None, None, None, 0, 0, 0, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(0, EpochSealed, Some(bad_lo), Some(2), None, 0, 0, 500_000, 0, 0, 0, 1, 0, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(1, 1_000_000, 1_000_000, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(2, 1_000_000, 1_000_000, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, SealEpoch { sealed_deposits: 500_000, sealed_redemptions: 0 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((bad_lo, bad_lo + 1_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_negative_tx_lower_l2() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"6a", 0)
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 3_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(-1),
      1_000,
      1_000,
      3_000_000,
      0,
      0,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 0, 0, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 0, 0, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((-1, 100)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}

test lock_epoch_ready_rejects_tx_lower_above_posix_ms_max_l2() fail {
  let terms = mk_terms(False, 0, 0, 0, 0, False, True, 600_000)
  let cfg_in = mk_cfg_input(terms, False)
  let sref = ref_out(#"6b", 0)
  let bad_lo = constants.posix_ms_max + 1
  let ep_in =
    mk_epoch(0, EpochSealed, Some(1_000_000), Some(2), None, 0, 0, 3_000_000, 0, 0, 0, 1, 0, 0)
  let ep_out =
    mk_epoch(
      0,
      EpochReady,
      Some(1_000_000),
      Some(2),
      Some(bad_lo),
      1_000,
      1_000,
      3_000_000,
      0,
      0,
      1,
      1,
      0,
      0,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(2, 0, 0, Healthy, None, None, None, ep_in, assets.zero),
    }
  let st_out =
    mk_state_out(3, 0, 0, Healthy, None, None, None, ep_out, assets.zero)
  let red = mk_redeemer(sref, LockEpochReady { exit_liquidity: 0, fill_num: 1, fill_den: 1 })
  let tx =
    mk_tx(cfg_in, st_in, st_out, red, [vkh_settler], Some((bad_lo, bad_lo + 1_000)), None, assets.zero)
  epoch_logic.epoch_logic.withdraw(red, Script(h_epoch), tx)
}
