/// Comprehensive positive & negative tests for `epoch_batch_logic` (`CVS-ASYNC §7.3–§7.4, §8`, v3.4):
/// - ManagedVault Ready-phase mixed deposit + full redemption (zero Valuation v2, zero mgmt/perf accrual,
///   locked (X_lock, Y_lock) pricing, F_in + F_out into owed_fees, ManagedState preserved verbatim)
/// - Pro-rata partial fill split (complementary slippage ceil/max(1,floor), settler fee split,
///   anti-griefing carry_rem >= floor(carry * rem / offered), epoch_id = Some(ep_id + 1),
///   settled_redemptions += offered while s_in += filled & realized_exit_liquidity -= A_net_out)
/// - Sybil floor-down cap (`0 < raw_rem < D_min` -> `filled = offered - D_min`, `rem = D_min`),
///   rejection of Sybil round-up promotion, rejection of `offered <= D_min`
/// - `!allow_partial_fill` rejected on partial fill, allowed on full fill (`fill_num == fill_den`)
/// - Full CIP-113 `Cip113Programmable` shares + CIP-113 `USDM` underlying 4-output partial fill with
///   `FundedClaim` (`ClaimDatum` + `ClaimEscrowDatum` Tag 7), remainder (`RequestDatum` + `RequestEscrowDatum`
///   Tag 6), `request_guard.withdraw(SettlementConservation)`, `issuance_logic`, companion custody
/// - Strict `epoch_id == Some(req_ep)` with `req_ep <= ep.epoch_id` (accepts older, rejects None & future)
/// - Rejection of carry_rem griefing, wrong remainder epoch_id, mutated RecoveryHeader,
///   exceeding realized_exit_liquidity, exceeding total_sealed_redemptions, non-Ready phase,
///   unauthorized settler, deposit with remainder_output, colliding outputs
/// - Tier-2 gated re-entry HWM ratchet (`locked_epoch_y == virtual_shares` vs `!= virtual_shares`)
/// - `Closing(_, False)` exit fee waiver, `s_post == 0` `fee_mgmt_rem` reset, expired pause auto-clear
/// - `publish { False }`

use aiken/builtin
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Withdraw,
}
use cvs/constants
use cvs/epoch_helpers.{valid_cred_d, valid_cvs_address_d, valid_plb_address_d}
use cvs/types.{
  Ada, AllowlistedSettlers, BatchLogicRedeemer, Cip113Programmable,
  Cip113ProtocolRef, Cip68Default, ClaimDatum, ClaimEscrowDatum, Closing,
  ConfigDatum, DeliveryMode, DepositExactGross, DirectCustody, DirectDelivery,
  EpochPhase, EpochReady, EpochSealed, EpochState, FeeSchedule, FeeState,
  FundedClaim, GovernanceConfig, HealthState, Healthy, Key, ManagedState,
  ManagedVault, ModuleSet, NativeAsset, PauseState, RecoveryHeader,
  RedeemExactShares, RequestBody, RequestDatum, RequestEscrowDatum, RequestKind,
  SettleEntry, SettlementConservation, ShareTokenProfile, StateDatum,
  VaultTerms, tag_claim_datum, tag_claim_escrow_datum, tag_request_datum,
  tag_request_escrow_datum, tag_state_datum, wrap_tagged,
}
use epoch_batch_logic

const h_vault: PolicyId = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const h_state_guard: ByteArray = #"11111111111111111111111111111111111111111111111111111111"
const h_req_guard: ByteArray = #"22222222222222222222222222222222222222222222222222222222"
const h_claim: ByteArray = #"33333333333333333333333333333333333333333333333333333333"
const h_config_guard: ByteArray = #"44444444444444444444444444444444444444444444444444444444"
const h_meta_guard: ByteArray = #"55555555555555555555555555555555555555555555555555555555"
const h_lifecycle: ByteArray = #"66666666666666666666666666666666666666666666666666666666"
const h_admin: ByteArray = #"77777777777777777777777777777777777777777777777777777777"
const h_ebatch: ByteArray = #"88888888888888888888888888888888888888888888888888888888"
const h_managed: ByteArray = #"abababababababababababababababababababababababababababab"
const h_epoch: ByteArray = #"edededededededededededededededededededededededededededed"
const h_val_mod: ByteArray = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"
const h_pl_base: ByteArray = #"c1130000000000000000000000000000000000000000000000000001"
const h_pl_global: ByteArray = #"c1130000000000000000000000000000000000000000000000000002"
const h_pp_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000003"
const h_reg_pol: ByteArray = #"c1130000000000000000000000000000000000000000000000000004"
const h_share_pol: PolicyId = #"c1130000000000000000000000000000000000000000000000000005"
const h_issue_logic: ByteArray = #"c1130000000000000000000000000000000000000000000000000006"
const h_xfer_val: ByteArray = #"c1130000000000000000000000000000000000000000000000000007"
const h_usdm_pol: PolicyId = #"d1130000000000000000000000000000000000000000000000000001"
const vkh_admin: ByteArray = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"
const vkh_mgr: ByteArray = #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"
const vkh_settler: ByteArray = #"0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d"
const vkh_user: ByteArray = #"0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e"
const vkh_fee: ByteArray = #"0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c"
const h_domain: ByteArray = #"0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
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
  Address {
    payment_credential: Script(h_pl_base),
    stake_credential: Some(Inline(cred)),
  }
}

fn ft_name() -> ByteArray {
  bytearray.concat(constants.cip67_ft_prefix, share_label)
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
  entry_bps: Int,
  exit_bps: Int,
  min_rem: Int,
  is_cip113: Bool,
) -> VaultTerms {
  let settlers_d: Data = AllowlistedSettlers { allowed: [Key { vkh: vkh_settler }] }
  let (underlying, underlying_cip113) =
    if is_cip113 {
      (NativeAsset { policy: h_usdm_pol, name: "USDM" }, Some(cip113_proto()))
    } else {
      (Ada, None)
    }
  let share_profile: ShareTokenProfile =
    if is_cip113 {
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
        max_nav_deviation_bps: 500,
        allowed_adapters: [],
      }
    } else {
      DirectCustody
    }
  VaultTerms {
    network_domain: h_domain,
    underlying,
    underlying_cip113,
    share_profile,
    accounting_profile,
    stake_ref: None,
    virtual_shares: 1_000,
    virtual_assets: 1_000,
    max_backing: None,
    fees: FeeSchedule {
      entry_bps,
      exit_bps,
      management_bps: 200,
      performance_bps: 2000,
      fee_recipient: vk_addr(vkh_fee),
    },
    settlers: settlers_d,
    execution_modes: 12,
    max_batch: 8,
    max_request_ttl_ms: 3_600_000,
    max_tx_validity_ms: 60_000,
    epoch_drain_timeout_ms: 600_000,
    min_partial_remainder: min_rem,
    descriptor_hash: None,
  }
}

fn mk_cfg_input(terms: VaultTerms) -> Input {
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
      batch_logic: Some(h_ebatch),
      managed_logic: Some(h_managed),
      epoch_logic: Some(h_epoch),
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
      sealed_at: Some(1_000_000),
      sealed_sequence: Some(2),
      ready_at: Some(1_500_000),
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
  is_cip113_u: Bool,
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
  let val =
    if is_cip113_u {
      assets.from_lovelace(2_000_000)
        |> assets.add(h_vault, constants.token_state, 1)
    } else {
      assets.from_lovelace(2_000_000 + idle)
        |> assets.add(h_vault, constants.token_state, 1)
    }
  Output {
    address: sc_addr(h_state_guard),
    value: val,
    datum: InlineDatum(wrap_tagged(st_raw, tag_state_datum)),
    reference_script: None,
  }
}

fn mk_recovery(deadline: Int) -> RecoveryHeader {
  RecoveryHeader {
    vault_id: h_vault,
    controller: Key { vkh: vkh_user },
    refund_address: vk_addr(vkh_user),
    deadline_posix_ms: deadline,
  }
}

fn mk_request_out(
  rec: RecoveryHeader,
  kind: RequestKind,
  offered: Int,
  min_out: Int,
  receiver: Address,
  delivery_mode: DeliveryMode,
  carry: Int,
  sfee: Int,
  allow_pf: Bool,
  ep_id: Option<Int>,
  val: Value,
) -> Output {
  let body_d: Data =
    RequestBody {
      config_version: 1,
      kind,
      offered,
      minimum_output: min_out,
      receiver,
      delivery_mode,
      carry_lovelace: carry,
      settler_fee: sfee,
      allow_partial_fill: allow_pf,
      epoch_id: ep_id,
    }
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: body_d,
    }
  Output {
    address: sc_addr(h_req_guard),
    value: val,
    datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
    reference_script: None,
  }
}

fn mk_redeemer(
  sref: OutputReference,
  entries: List<SettleEntry>,
  srew: Option<Int>,
) -> Data {
  let r: Data =
    BatchLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: sref,
      state_output: 0,
      entries,
      settler_reward_output: srew,
    }
  r
}

fn mk_tx(
  cfg_in: Input,
  inputs: List<Input>,
  outputs: List<Output>,
  red_d: Data,
  signers: List<ByteArray>,
  mint: Value,
  extra_withdrawals: List<Pair<address.Credential, Int>>,
  extra_redeemers: List<Pair<transaction.ScriptPurpose, Data>>,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs,
    reference_inputs: [cfg_in],
    outputs,
    mint,
    withdrawals: [Pair(Script(h_ebatch), 0), ..extra_withdrawals],
    redeemers: [Pair(Withdraw(Script(h_ebatch)), red_d), ..extra_redeemers],
    extra_signatories: signers,
    validity_range: interval.between(2_000_000, 2_009_999),
  }
}

fn base_ms() -> ManagedState {
  ManagedState {
    strategy_nonce: 5,
    deployed_value: 4_000_000,
    liabilities: 0,
    nav_anchor_num: 10_001_000,
    nav_anchor_den: 10_001_000,
    position_slots: [],
  }
}

// ----------------------------------------------------------------------------
// 1. Mixed Deposit + Full Redemption on ManagedVault (Zero Valuation v2, Zero Mgmt/Perf Accrual!)
// ----------------------------------------------------------------------------

test batch_ready_managed_mixed_deposit_and_full_redemption_ok() {
  // entry_bps = 100 (1%), exit_bps = 100 (1%); locked X = 10_001_000, Y = 10_001_000 (1:1)
  let terms = mk_terms(True, 100, 100, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"10", 0)
  let dep_ref = ref_out(#"20", 0)
  let red_ref = ref_out(#"21", 0)
  let ms = base_ms()
  let fs_in =
    FeeState {
      owed_fees: 50_000,
      fee_mgmt_rem: 123,
      last_fee_timestamp: 1_500_000,
      hwm_num: 10_001_000,
      hwm_den: 10_001_000,
    }
  // Deposit: offered = 1_010_000 -> f_in = ceil(1_010_000*100/10_100) = 10_000, a_net = 1_000_000, s_out = 1_000_000
  // Redeem: offered = 2_020_000 (full fill 1/1) -> g_out = 2_020_000, f_out = 20_000, a_net = 2_000_000
  // Net: idle' = 6_050_000 + 1_010_000 - 2_000_000 = 5_060_000; s' = 10_000_000 + 1_000_000 - 2_020_000 = 8_980_000 (delta_s = -1_020_000)
  // owed_fees' = 50_000 + 10_000 + 20_000 = 80_000 (last_fee_timestamp, fee_mgmt_rem, hwm UNCHANGED!)
  let fs_out = FeeState { ..fs_in, owed_fees: 80_000 }
  let ep_in =
    mk_epoch(2, EpochReady, 10_001_000, 10_001_000, 1_010_000, 2_020_000, 2_000_000, 1, 1, 0, 0)
  let ep_out =
    mk_epoch(
      2,
      EpochReady,
      10_001_000,
      10_001_000,
      1_010_000,
      2_020_000,
      0,
      1,
      1,
      1_010_000,
      2_020_000,
    )
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        3,
        6_050_000,
        10_000_000,
        Healthy,
        None,
        Some(fs_in),
        Some(ms),
        ep_in,
        False,
      ),
    }
  let st_out =
    mk_state_out(4, 5_060_000, 8_980_000, Healthy, None, Some(fs_out), Some(ms), ep_out, False)
  let rec = mk_recovery(3_000_000)
  let dep_in =
    Input {
      output_reference: dep_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_010_000,
        1_000_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        100_000,
        False,
        Some(1),
        assets.from_lovelace(1_010_000 + 1_500_000 + 100_000),
      ),
    }
  let red_in =
    Input {
      output_reference: red_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        2_020_000,
        2_000_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        100_000,
        False,
        Some(2),
        assets.from_lovelace(1_600_000) |> assets.add(h_vault, ft_name(), 2_020_000),
      ),
    }
  let dep_ref_d: Data = dep_ref
  let red_ref_d: Data = red_ref
  let dep_deliv =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000_000),
      datum: InlineDatum(dep_ref_d),
      reference_script: None,
    }
  let red_deliv =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000 + 2_000_000),
      datum: InlineDatum(red_ref_d),
      reference_script: None,
    }
  let reward_out =
    Output {
      address: vk_addr(vkh_settler),
      value: assets.from_lovelace(200_000),
      datum: transaction.NoDatum,
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [
        SettleEntry { request_ref: dep_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 },
        SettleEntry { request_ref: red_ref, output_index: 2, remainder_output: None, topup_lovelace: 0 },
      ],
      Some(3),
    )
  let mint = assets.from_asset(h_vault, ft_name(), -1_020_000)
  let tx =
    mk_tx(
      cfg_in,
      [st_in, dep_in, red_in],
      [st_out, dep_deliv, red_deliv, reward_out],
      red,
      [vkh_settler],
      mint,
      [],
      [],
    )
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

// ----------------------------------------------------------------------------
// 2. Pro-Rata Partial Fill Split (50% fill, complementary slippage, remainder epoch_id = ep+1)
// ----------------------------------------------------------------------------

test batch_ready_partial_fill_standard_split_ok() {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"11", 0)
  let req_ref = ref_out(#"22", 0)
  // Fill 1/2: offered = 1_001 -> raw_filled = 500, raw_rem = 501 >= D_min(100)
  // min_out = 999 -> min_out_req = ceil(999 * 500 / 1001) = 500; min_out_rem = max(1, floor(999 * 501 / 1001)) = 499
  // settler_fee = 100_001 -> sfee_rem = floor(100_001 * 501 / 1001) = 50_050; sfee_earned = 50_051
  // carry = 2_000_000 -> floor(2_000_000 * 501 / 1001) = 1_000_999 -> set carry_rem = 1_500_000, topup = 1_000_000 -> p_ada = 1_500_000
  // settled_redemptions increments by OFFERED (1_001), s_in increments by FILLED (500)!
  let ep_in =
    mk_epoch(3, EpochReady, 5_001_000, 5_001_000, 0, 1_001, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(3, EpochReady, 5_001_000, 5_001_000, 0, 1_001, 0, 1, 2, 0, 1_001)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_001,
        999,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        100_001,
        True,
        Some(3),
        assets.from_lovelace(2_100_001) |> assets.add(h_vault, ft_name(), 1_001),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      501,
      499,
      vk_addr(vkh_user),
      DirectDelivery,
      1_500_000,
      50_050,
      True,
      Some(4),
      assets.from_lovelace(1_500_000 + 50_050) |> assets.add(h_vault, ft_name(), 501),
    )
  let reward_out =
    Output {
      address: vk_addr(vkh_settler),
      value: assets.from_lovelace(1_000_000),
      datum: transaction.NoDatum,
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: Some(2),
          topup_lovelace: 1_000_000,
        },
      ],
      Some(3),
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(
      cfg_in,
      [st_in, req_in],
      [st_out, deliv_out, rem_out, reward_out],
      red,
      [vkh_settler],
      mint,
      [],
      [],
    )
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

// ----------------------------------------------------------------------------
// 3. Sybil Floor-Down Cap (`0 < raw_rem < D_min`) & Rejection of Round-Up Promotion
// ----------------------------------------------------------------------------

test batch_ready_sybil_floor_down_cap_ok() {
  // offered=1000, fill=9/10 -> raw_filled=900, raw_rem=100 < D_min=250 -> floor down to filled=750, rem=250!
  let terms = mk_terms(False, 0, 0, 250, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"12", 0)
  let req_ref = ref_out(#"23", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 900, 9, 10, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 150, 9, 10, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_250, 4_999_250, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000 + 750),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  // min_out_rem = floor(1000 * 250 / 1000) = 250, carry_rem = 500_000 >= floor(2_000_000 * 250 / 1000) = 500_000
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      250,
      250,
      vk_addr(vkh_user),
      DirectDelivery,
      500_000,
      0,
      True,
      Some(2),
      assets.from_lovelace(500_000) |> assets.add(h_vault, ft_name(), 250),
    )
  let red =
    mk_redeemer(
      sref,
      [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: Some(2),
          topup_lovelace: 0,
        },
      ],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -750)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_sybil_roundup_promotion() fail {
  // Attempting 100% fill when raw_rem=100 < D_min=250 MUST fail!
  let terms = mk_terms(False, 0, 0, 250, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"13", 0)
  let req_ref = ref_out(#"24", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 1_000, 9, 10, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 9, 10, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_000, 4_999_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(2_000_000 + 1_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_allow_partial_fill_false_on_partial() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"14", 0)
  let req_ref = ref_out(#"25", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_000_000 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      500,
      500,
      vk_addr(vkh_user),
      DirectDelivery,
      1_000_000,
      0,
      True,
      Some(2),
      assets.from_lovelace(1_000_000) |> assets.add(h_vault, ft_name(), 500),
    )
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(2), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

// ----------------------------------------------------------------------------
// 4. Full CIP-113 4-Output Partial Fill + FundedClaim Conservation!
// ----------------------------------------------------------------------------

test batch_ready_cip113_partial_fill_funded_claim_4output_ok() {
  let terms = mk_terms(False, 0, 0, 100, True)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"15", 0)
  let req_ref = ref_out(#"26", 0)
  let req_esc_ref = ref_out(#"26", 1)
  let cust_ref = ref_out(#"27", 0)
  let user_plb = plb_addr(VerificationKey(vkh_user))
  let ep_in =
    mk_epoch(2, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(2, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, True),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, True)
  let cust_in =
    Input {
      output_reference: cust_ref,
      output: Output {
        address: plb_addr(Script(h_vault)),
        value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 5_000_000),
        datum: transaction.NoDatum,
        reference_script: None,
      },
    }
  let cust_out =
    Output {
      address: plb_addr(Script(h_vault)),
      value: assets.from_lovelace(2_000_000) |> assets.add(h_usdm_pol, "USDM", 4_999_500),
      datum: transaction.NoDatum,
      reference_script: None,
    }
  let rec = mk_recovery(3_000_000)
  // carry = 2_000_000, V_e = 1_500_000, topup = 2_500_000 -> total pool = 6_000_000
  // Split: carry_rem = 1_500_000 (>= 1_000_000), V_e_rem = 1_500_000 -> P_ada = 3_000_000
  // FundedClaim: claim_ada = 1_500_000 + claim_esc_ada = 1_500_000 == P_ada (3_000_000)!
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        user_plb,
        FundedClaim,
        2_000_000,
        0,
        True,
        Some(2),
        assets.from_lovelace(2_000_000),
      ),
    }
  let req_esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let req_esc_in =
    Input {
      output_reference: req_esc_ref,
      output: Output {
        address: plb_addr(Script(h_req_guard)),
        value: assets.from_lovelace(1_500_000) |> assets.add(h_share_pol, ft_name(), 1_000),
        datum: InlineDatum(wrap_tagged(req_esc_d, tag_request_escrow_datum)),
        reference_script: None,
      },
    }
  let claim_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req_ref,
      state_ref: sref,
      asset: NativeAsset { policy: h_usdm_pol, name: "USDM" },
      economic_quantity: 500,
      receiver: user_plb,
      carried_lovelace: 1_500_000,
    }
  let claim_out =
    Output {
      address: sc_addr(h_claim),
      value: assets.from_lovelace(1_500_000),
      datum: InlineDatum(wrap_tagged(claim_d, tag_claim_datum)),
      reference_script: None,
    }
  let claim_esc_d: Data =
    ClaimEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claim_output_index: 1,
      request_ref: req_ref,
    }
  let claim_esc_out =
    Output {
      address: plb_addr(Script(h_claim)),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_usdm_pol, "USDM", 500),
      datum: InlineDatum(wrap_tagged(claim_esc_d, tag_claim_escrow_datum)),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      500,
      500,
      user_plb,
      FundedClaim,
      1_500_000,
      0,
      True,
      Some(3),
      assets.from_lovelace(1_500_000),
    )
  let rem_esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 3,
      recovery: rec,
    }
  let rem_esc_out =
    Output {
      address: plb_addr(Script(h_req_guard)),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_share_pol, ft_name(), 500),
      datum: InlineDatum(wrap_tagged(rem_esc_d, tag_request_escrow_datum)),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: Some(3),
          topup_lovelace: 2_500_000,
        },
      ],
      None,
    )
  let mint = assets.from_asset(h_share_pol, ft_name(), -500)
  let rg_red_d: Data = SettlementConservation { batch_logic: h_ebatch }
  let issue_d: Data = 0
  let tx =
    mk_tx(
      cfg_in,
      [st_in, req_in, req_esc_in, cust_in],
      [st_out, claim_out, claim_esc_out, rem_out, rem_esc_out, cust_out],
      red,
      [vkh_settler],
      mint,
      [Pair(Script(h_req_guard), 0), Pair(Script(h_issue_logic), 0)],
      [
        Pair(Withdraw(Script(h_req_guard)), rg_red_d),
        Pair(Withdraw(Script(h_issue_logic)), issue_d),
      ],
    )
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

// ----------------------------------------------------------------------------
// 5. Tier-2 Strict Rejections (`epoch_id`, `carry_rem`, liquidity, phase, settler)
// ----------------------------------------------------------------------------

test batch_ready_rejects_epoch_id_none() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"16", 0)
  let req_ref = ref_out(#"28", 0)
  let ep_in = mk_epoch(2, EpochReady, 1_000, 1_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(2, EpochReady, 1_000, 1_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 0, 0, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 1_000, 1_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        None,
        assets.from_lovelace(1_501_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_future_epoch_id() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"17", 0)
  let req_ref = ref_out(#"29", 0)
  let ep_in = mk_epoch(2, EpochReady, 1_000, 1_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(2, EpochReady, 1_000, 1_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 0, 0, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 1_000, 1_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  // epoch_id == Some(3) > ep.epoch_id (2) MUST fail!
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        Some(3),
        assets.from_lovelace(1_501_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_carry_rem_griefing() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"18", 0)
  let req_ref = ref_out(#"2a", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  // Griefing: carry_rem = 999_999 < floor(2_000_000 * 500 / 1000) = 1_000_000!
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_000_001 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      500,
      500,
      vk_addr(vkh_user),
      DirectDelivery,
      999_999,
      0,
      True,
      Some(2),
      assets.from_lovelace(999_999) |> assets.add(h_vault, ft_name(), 500),
    )
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(2), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_wrong_remainder_epoch_id() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"19", 0)
  let req_ref = ref_out(#"2b", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_000_000 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  // Remainder sets epoch_id = Some(1) instead of Some(2)!
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      500,
      500,
      vk_addr(vkh_user),
      DirectDelivery,
      1_000_000,
      0,
      True,
      Some(1),
      assets.from_lovelace(1_000_000) |> assets.add(h_vault, ft_name(), 500),
    )
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(2), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_exceeding_realized_exit_liquidity() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"1a", 0)
  let req_ref = ref_out(#"2c", 0)
  // realized_exit_liquidity = 999 < a_net = 1_000!
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 999, 1, 1, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 1, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_000, 4_999_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_501_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_non_ready_phase() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"1b", 0)
  let req_ref = ref_out(#"2d", 0)
  let ep_in = mk_epoch(1, EpochSealed, 1_000, 1_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(1, EpochSealed, 1_000, 1_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 0, 0, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 1_000, 1_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_501_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_unauthorized_settler() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"1c", 0)
  let req_ref = ref_out(#"2e", 0)
  let ep_in = mk_epoch(1, EpochReady, 1_000, 1_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(1, EpochReady, 1_000, 1_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 0, 0, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 1_000, 1_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_501_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_user], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

// ----------------------------------------------------------------------------
// 6. Tier-2 Gated Re-Entry HWM Ratchet (`locked_epoch_y == virtual_shares`)
//    & Closing Exit-Fee Waiver + Full-Exit `fee_mgmt_rem` Reset + Pause Auto-Clear
// ----------------------------------------------------------------------------

test batch_ready_reentry_hwm_ratchet_gated_on_locked_epoch_y() {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"1d", 0)
  let req_ref = ref_out(#"2f", 0)
  let rec = mk_recovery(3_000_000)
  let req_ref_d: Data = req_ref
  // Case A: locked_epoch_y == virtual_shares (1_000), s_0 == 0, e_0 == 1_000 (donated), x_lock == 2_000
  // Deposit 1_000 -> s_out = floor(1000 * 1000 / 2000) = 500 -> e_post = 2_000, s_post = 500
  // HWM ratchets from (1_000, 1_000) to (3_000, 1_500) (2.0 > 1.0)!
  let fs_in =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1_500_000,
      hwm_num: 1_000,
      hwm_den: 1_000,
    }
  let fs_ratcheted = FeeState { ..fs_in, hwm_num: 3_000, hwm_den: 1_500 }
  let ep_a_in = mk_epoch(1, EpochReady, 2_000, 1_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_a_out = mk_epoch(1, EpochReady, 2_000, 1_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_a_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 1_000, 0, Healthy, None, Some(fs_in), None, ep_a_in, False),
    }
  let st_a_out =
    mk_state_out(4, 2_000, 500, Healthy, None, Some(fs_ratcheted), None, ep_a_out, False)
  let req_a_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        500,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_501_000),
      ),
    }
  let deliv_a =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let tx_a =
    mk_tx(
      cfg_in,
      [st_a_in, req_a_in],
      [st_a_out, deliv_a],
      red,
      [vkh_settler],
      assets.from_asset(h_vault, ft_name(), 500),
      [],
      [],
    )
  // Case B: locked_epoch_y == 2_000 != virtual_shares (1_000) (e.g. redemptions drained to 0 first in same Ready epoch)
  // Deposit 1_000 at (x=4_000, y=2_000) -> s_out = 500 -> HWM MUST NOT ratchet!
  let ep_b_in = mk_epoch(1, EpochReady, 4_000, 2_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_b_out = mk_epoch(1, EpochReady, 4_000, 2_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_b_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 1_000, 0, Healthy, None, Some(fs_in), None, ep_b_in, False),
    }
  let st_b_out =
    mk_state_out(4, 2_000, 500, Healthy, None, Some(fs_in), None, ep_b_out, False)
  let tx_b =
    mk_tx(
      cfg_in,
      [st_b_in, req_a_in],
      [st_b_out, deliv_a],
      red,
      [vkh_settler],
      assets.from_asset(h_vault, ft_name(), 500),
      [],
      [],
    )
  and {
    epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx_a),
    epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx_b),
  }
}

test batch_ready_closing_waives_exit_fee_resets_mgmt_rem_and_clears_pause() {
  let terms = mk_terms(False, 0, 250, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"1e", 0)
  let req_ref = ref_out(#"30", 0)
  let closing_h = Closing { close_after: 1_800_000, insolvent: False }
  let fs_in =
    FeeState {
      owed_fees: 20_000,
      fee_mgmt_rem: 99_999,
      last_fee_timestamp: 1_500_000,
      hwm_num: 1_001_000,
      hwm_den: 1_001_000,
    }
  // Full exit to s_post = 0 -> fee_mgmt_rem resets to 0, owed_fees preserved (20_000), exit_bps waived!
  let fs_out = FeeState { ..fs_in, fee_mgmt_rem: 0 }
  let ep_in =
    mk_epoch(1, EpochReady, 1_001_000, 1_001_000, 0, 1_000_000, 1_000_000, 1, 1, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 1_001_000, 1_001_000, 0, 1_000_000, 0, 1, 1, 0, 1_000_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(
        3,
        1_020_000,
        1_000_000,
        closing_h,
        Some(PauseState { flags: 15, expires_at: 1_900_000 }),
        Some(fs_in),
        None,
        ep_in,
        False,
      ),
    }
  let st_out =
    mk_state_out(4, 20_000, 0, closing_h, None, Some(fs_out), None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000_000,
        1_000_000,
        vk_addr(vkh_user),
        DirectDelivery,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_500_000 + 1_000_000),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -1_000_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_mutated_remainder_recovery() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"1f", 0)
  let req_ref = ref_out(#"31", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let bad_rec = mk_recovery(3_500_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_000_000 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      bad_rec,
      RedeemExactShares,
      500,
      500,
      vk_addr(vkh_user),
      DirectDelivery,
      1_000_000,
      0,
      True,
      Some(2),
      assets.from_lovelace(1_000_000) |> assets.add(h_vault, ft_name(), 500),
    )
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(2), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_exceeding_total_sealed_redemptions() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"20", 0)
  let req_ref = ref_out(#"32", 0)
  // total_sealed_redemptions = 999 < offered = 1_000 (even though filled = 500 <= 999!)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 999, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 999, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_000_000 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      500,
      500,
      vk_addr(vkh_user),
      DirectDelivery,
      1_000_000,
      0,
      True,
      Some(2),
      assets.from_lovelace(1_000_000) |> assets.add(h_vault, ft_name(), 500),
    )
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(2), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_offered_le_dmin_partial() fail {
  // offered=250 <= D_min=250 during partial epoch (9/10) -> calc_partial_fill returns (0, 250) -> rejected!
  let terms = mk_terms(False, 0, 0, 250, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"21", 0)
  let req_ref = ref_out(#"33", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 250, 250, 9, 10, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 250, 25, 9, 10, 0, 250)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_775, 4_999_775, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        250,
        200,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 250),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_800_000 + 225),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  let rem_out =
    mk_request_out(
      rec,
      RedeemExactShares,
      25,
      20,
      vk_addr(vkh_user),
      DirectDelivery,
      200_000,
      0,
      True,
      Some(2),
      assets.from_lovelace(200_000) |> assets.add(h_vault, ft_name(), 25),
    )
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(2), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -225)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out, rem_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_colliding_rem_and_delivery_outputs() fail {
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"22", 0)
  let req_ref = ref_out(#"34", 0)
  let ep_in =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 500, 1, 2, 0, 0)
  let ep_out =
    mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 0, 1_000, 0, 1, 2, 0, 1_000)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 4_999_500, 4_999_500, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        RedeemExactShares,
        1_000,
        1_000,
        vk_addr(vkh_user),
        DirectDelivery,
        2_000_000,
        0,
        True,
        Some(1),
        assets.from_lovelace(2_000_000) |> assets.add(h_vault, ft_name(), 1_000),
      ),
    }
  let req_ref_d: Data = req_ref
  let deliv_out =
    Output {
      address: vk_addr(vkh_user),
      value: assets.from_lovelace(1_000_000 + 500),
      datum: InlineDatum(req_ref_d),
      reference_script: None,
    }
  // Colliding output_index == 1 && remainder_output == Some(1)!
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: Some(1), topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), -500)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, deliv_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test epoch_batch_logic_rejects_publish() {
  let r: Data = 0
  !epoch_batch_logic.epoch_batch_logic.publish(
    r,
    UnregisterCredential { credential: Script(h_ebatch), refund: Never },
    transaction.placeholder,
  )
}

// ----------------------------------------------------------------------------
// 7. Round-1 Audit Remediation Regressions ([M-1]: Malformed Receiver Credentials)
// ----------------------------------------------------------------------------

test batch_ready_rejects_malformed_receiver_pay_hash_funded_claim_m1() fail {
  // [M-1]: FundedClaim with non-28-byte payment credential hash MUST reject!
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"40", 0)
  let req_ref = ref_out(#"41", 0)
  let bad_recv =
    Address { payment_credential: VerificationKey(#"deadbeef"), stake_credential: None }
  let ep_in = mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 5_001_000, 5_001_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        1_000,
        bad_recv,
        FundedClaim,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_501_000),
      ),
    }
  let claim_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req_ref,
      state_ref: sref,
      asset: NativeAsset { policy: h_vault, name: ft_name() },
      economic_quantity: 1_000,
      receiver: bad_recv,
      carried_lovelace: 1_500_000,
    }
  let claim_out =
    Output {
      address: sc_addr(h_claim),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(wrap_tagged(claim_d, tag_claim_datum)),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, claim_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_malformed_receiver_stake_hash_funded_claim_m1() fail {
  // [M-1]: FundedClaim with valid 28-byte payment hash but short inline stake hash MUST reject!
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"42", 0)
  let req_ref = ref_out(#"43", 0)
  let bad_recv =
    Address {
      payment_credential: VerificationKey(vkh_user),
      stake_credential: Some(Inline(VerificationKey(#"cafe"))),
    }
  let ep_in = mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 5_001_000, 5_001_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let req_in =
    Input {
      output_reference: req_ref,
      output: mk_request_out(
        rec,
        DepositExactGross,
        1_000,
        1_000,
        bad_recv,
        FundedClaim,
        1_500_000,
        0,
        False,
        Some(1),
        assets.from_lovelace(1_501_000),
      ),
    }
  let claim_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req_ref,
      state_ref: sref,
      asset: NativeAsset { policy: h_vault, name: ft_name() },
      economic_quantity: 1_000,
      receiver: bad_recv,
      carried_lovelace: 1_500_000,
    }
  let claim_out =
    Output {
      address: sc_addr(h_claim),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(wrap_tagged(claim_d, tag_claim_datum)),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, claim_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test batch_ready_rejects_invalid_receiver_cred_tag_funded_claim_m1() fail {
  // [M-1]: Raw RequestBody with invalid Credential Constr tag 2 in FundedClaim MUST reject!
  let terms = mk_terms(False, 0, 0, 100, False)
  let cfg_in = mk_cfg_input(terms)
  let sref = ref_out(#"44", 0)
  let req_ref = ref_out(#"45", 0)
  let bad_recv_d =
    builtin.constr_data(
      0,
      [builtin.constr_data(2, [builtin.b_data(vkh_user)]), builtin.constr_data(1, [])],
    )
  let ep_in = mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 1_000, 0, 0, 1, 1, 0, 0)
  let ep_out = mk_epoch(1, EpochReady, 5_001_000, 5_001_000, 1_000, 0, 0, 1, 1, 1_000, 0)
  let st_in =
    Input {
      output_reference: sref,
      output: mk_state_out(3, 5_000_000, 5_000_000, Healthy, None, None, None, ep_in, False),
    }
  let st_out =
    mk_state_out(4, 5_001_000, 5_001_000, Healthy, None, None, None, ep_out, False)
  let rec = mk_recovery(3_000_000)
  let rec_d: Data = rec
  let body_d =
    builtin.constr_data(
      0,
      [
        builtin.i_data(1),
        builtin.constr_data(0, []),
        builtin.i_data(1_000),
        builtin.i_data(1_000),
        bad_recv_d,
        builtin.constr_data(0, []),
        builtin.i_data(1_500_000),
        builtin.i_data(0),
        builtin.constr_data(0, []),
        builtin.constr_data(0, [builtin.i_data(1)]),
      ],
    )
  let req_d =
    builtin.constr_data(
      tag_request_datum,
      [
        builtin.b_data(constants.magic),
        builtin.i_data(constants.wire_version),
        rec_d,
        body_d,
      ],
    )
  let req_in =
    Input {
      output_reference: req_ref,
      output: Output {
        address: sc_addr(h_req_guard),
        value: assets.from_lovelace(1_501_000),
        datum: InlineDatum(req_d),
        reference_script: None,
      },
    }
  let req_ref_d: Data = req_ref
  let sref_d: Data = sref
  let share_asset_d: Data = NativeAsset { policy: h_vault, name: ft_name() }
  let claim_d =
    builtin.constr_data(
      tag_claim_datum,
      [
        builtin.b_data(constants.magic),
        builtin.i_data(constants.wire_version),
        builtin.b_data(h_vault),
        req_ref_d,
        sref_d,
        share_asset_d,
        builtin.i_data(1_000),
        bad_recv_d,
        builtin.i_data(1_500_000),
      ],
    )
  let claim_out =
    Output {
      address: sc_addr(h_claim),
      value: assets.from_lovelace(1_500_000) |> assets.add(h_vault, ft_name(), 1_000),
      datum: InlineDatum(claim_d),
      reference_script: None,
    }
  let red =
    mk_redeemer(
      sref,
      [SettleEntry { request_ref: req_ref, output_index: 1, remainder_output: None, topup_lovelace: 0 }],
      None,
    )
  let mint = assets.from_asset(h_vault, ft_name(), 1_000)
  let tx =
    mk_tx(cfg_in, [st_in, req_in], [st_out, claim_out], red, [vkh_settler], mint, [], [])
  epoch_batch_logic.epoch_batch_logic.withdraw(red, Script(h_ebatch), tx)
}

test epoch_helpers_valid_cred_cvs_and_plb_address_m1() {
  let good_vk_d: Data = VerificationKey(vkh_user)
  let good_sc_d: Data = Script(h_claim)
  let short_vk_d: Data = VerificationKey(#"deadbeef")
  let bad_tag_d = builtin.constr_data(2, [builtin.b_data(vkh_user)])
  let extra_field_d =
    builtin.constr_data(0, [builtin.b_data(vkh_user), builtin.b_data(vkh_user)])
  let good_plb_d: Data = plb_addr(VerificationKey(vkh_user))
  let short_plb_d: Data = plb_addr(VerificationKey(#"dead"))
  let bad_tag_plb_d =
    builtin.constr_data(
      0,
      [
        builtin.constr_data(1, [builtin.b_data(h_pl_base)]),
        builtin.constr_data(0, [builtin.constr_data(0, [bad_tag_d])]),
      ],
    )
  let forbidden_plb_d: Data = plb_addr(Script(h_vault))
  let good_cvs_d: Data = vk_addr(vkh_user)
  let bad_pay_cvs_d: Data =
    Address { payment_credential: VerificationKey(#"1234"), stake_credential: None }
  and {
    valid_cred_d(good_vk_d),
    valid_cred_d(good_sc_d),
    !valid_cred_d(short_vk_d),
    !valid_cred_d(bad_tag_d),
    !valid_cred_d(extra_field_d),
    valid_cvs_address_d(good_cvs_d),
    !valid_cvs_address_d(bad_pay_cvs_d),
    !valid_cvs_address_d(short_plb_d),
    !valid_cvs_address_d(bad_tag_plb_d),
    valid_plb_address_d(good_plb_d, h_pl_base, h_vault),
    !valid_plb_address_d(short_plb_d, h_pl_base, h_vault),
    !valid_plb_address_d(bad_tag_plb_d, h_pl_base, h_vault),
    !valid_plb_address_d(forbidden_plb_d, h_pl_base, h_vault),
  }
}
