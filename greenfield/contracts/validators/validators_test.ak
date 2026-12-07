/// Comprehensive transaction-level positive & adversarial security tests covering ALL 13 Milestone 1 validators:
/// - `vault_mint`, `state_guard`, `config_guard`, `metadata_guard`, `request_guard`, `claim_script`,
///   `cip113_issuance`, `factory_mint`, `registry_guard`, `sync_logic`, `batch_logic`, `admin_logic`, `lifecycle_logic`.

use aiken/builtin as b
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{
  DelegateCredential, RegisterCredential, UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  Withdraw,
}
use cvs/cip68
use cvs/config
use cvs/constants
use cvs/types.{
  Ada, AdminLogicRedeemer, ApprovedTemplate, BatchLogicRedeemer,
  BurnTerminalBeacons, BurnVaultBeacon, CancelRequest, Cip113Programmable,
  Cip113ProtocolRef, Cip68Default, ClaimDatum, ClaimEscrowDatum,
  ClaimFeeShares, ClaimLogicRedeemer, ClaimUnderlying, Closing, CollectFees,
  ConfigBurnOnClose, ConfigDatum, DelegateExecuteUpdate, DelegateSupplyUpdate,
  DelegateToLogic, DeliverEntry, Deposit, DepositExactGross, DirectCustody,
  DirectDelivery, ExecuteUpdate, ExpiryRefund, FeeSchedule, FeeState,
  FinalizeClose, FundedClaim, GovernanceConfig, Healthy, Impaired, InitRegistry,
  InitVaultRedeemer, InitializeVaultMint, Insolvent, InsolventWipeoutRedeem,
  Key, LifecycleLogicRedeemer, ManagedState, ManagedVault, Mint, ModuleSet,
  NativeAsset, OnChainSnapshot, OpenAnySettler, PauseState,
  PendingConfigUpdate, PortfolioNAV, ProposeUpdate, Recapitalize,
  RecoveryConservation, RecoveryHeader, Redeem, RedeemExactShares,
  RegisterVault, RegistryDatum, RequestBody, RequestDatum, RequestEscrowDatum,
  RotateAdmin, RotateDeployer, SetHealth, SetPause, SettleEntry,
  SettlementConservation, ShareTokenProfile, StateDatum, SyncLogicRedeemer,
  TopUpReserve, UpdateMetadata, UpdateTemplates, ValuationEnvelope,
  ValidityWindow, VaultPublishRedeemer, VaultTerms, VaultWithdrawRedeemer,
  Withdraw as SyncWithdraw, tag_claim_datum, tag_claim_escrow_datum, tag_registry_datum,
  tag_request_datum, tag_request_escrow_datum, tag_state_datum, wrap_tagged,
}
use admin_logic
use batch_logic
use cip113_issuance
use claim_script
use config_guard
use factory
use lifecycle_logic
use metadata_guard
use request_guard
use state_guard
use sync_logic
use vault_mint

// ----------------------------------------------------------------------------
// Shared Test Fixtures
// ----------------------------------------------------------------------------

const h_vault: PolicyId =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const h_vault_b: PolicyId =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const h_factory: PolicyId =
  #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const h_state_guard: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

const h_req_guard: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

const h_claim_script: ByteArray =
  #"33333333333333333333333333333333333333333333333333333333"

const h_config_guard: ByteArray =
  #"44444444444444444444444444444444444444444444444444444444"

const h_meta_guard: ByteArray =
  #"55555555555555555555555555555555555555555555555555555555"

const h_lifecycle: ByteArray =
  #"66666666666666666666666666666666666666666666666666666666"

const h_admin: ByteArray =
  #"77777777777777777777777777777777777777777777777777777777"

const h_sync: ByteArray =
  #"88888888888888888888888888888888888888888888888888888888"

const h_batch: ByteArray =
  #"99999999999999999999999999999999999999999999999999999999"

const h_reg_guard: ByteArray =
  #"acacacacacacacacacacacacacacacacacacacacacacacacacacacac"

const h_pl_base: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000001"

const h_pl_global: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000002"

const h_pp_pol: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000003"

const h_reg_pol: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000004"

const h_share_pol: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000005"

const h_issue_logic: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000006"

const h_xfer_val: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000007"

const h_usdm_pol: ByteArray =
  #"d1130000000000000000000000000000000000000000000000000001"

const vkh_admin: ByteArray =
  #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

const vkh_user: ByteArray =
  #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"

const vkh_fee: ByteArray =
  #"0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c"

const h_domain: ByteArray =
  #"0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"

const h_val_mod: ByteArray =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const h_pl_base_2: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000099"

const share_label: ByteArray = "svADA"

fn ref_out(tx_byte: ByteArray, idx: Int) -> OutputReference {
  OutputReference {
    transaction_id: bytearray.concat(
      tx_byte,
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

fn base_modules() -> ModuleSet {
  ModuleSet {
    state_guard: h_state_guard,
    request_guard: h_req_guard,
    claim_script: Some(h_claim_script),
    config_guard: h_config_guard,
    metadata_guard: h_meta_guard,
    lifecycle_logic: h_lifecycle,
    admin_logic: h_admin,
    sync_logic: Some(h_sync),
    batch_logic: Some(h_batch),
    managed_logic: None,
    epoch_logic: None,
  }
}

fn base_gov() -> GovernanceConfig {
  GovernanceConfig {
    admin: Some(Key { vkh: vkh_admin }),
    pause_authority: Some(Key { vkh: vkh_admin }),
    manager: Some(Key { vkh: vkh_admin }),
    metadata_authority: Some(Key { vkh: vkh_admin }),
    timelock_delay_ms: 86_400_000,
    max_pause_duration_ms: 604_800_000,
    min_reserve_topup_lovelace: 1_000_000,
  }
}

fn cip113_ref() -> Cip113ProtocolRef {
  Cip113ProtocolRef {
    programmable_logic_base: h_pl_base,
    programmable_logic_global: h_pl_global,
    protocol_params_policy: h_pp_pol,
    registry_policy: h_reg_pol,
  }
}

fn base_terms(
  entry_bps: Int,
  exit_bps: Int,
  max_backing: Option<Int>,
  use_cip113_shares: Bool,
  use_cip113_underlying: Bool,
) -> VaultTerms {
  let settlers_d: Data = OpenAnySettler
  let sp: ShareTokenProfile =
    if use_cip113_shares {
      Cip113Programmable {
        label: share_label,
        share_policy: h_share_pol,
        protocol: cip113_ref(),
        issuance_logic: h_issue_logic,
        transfer_validator: h_xfer_val,
        third_party_validator: None,
      }
    } else {
      Cip68Default { label: share_label }
    }
  VaultTerms {
    network_domain: h_domain,
    underlying: if use_cip113_underlying {
      NativeAsset { policy: h_usdm_pol, name: "USDM" }
    } else {
      Ada
    },
    underlying_cip113: if use_cip113_underlying {
      Some(cip113_ref())
    } else {
      None
    },
    share_profile: sp,
    accounting_profile: DirectCustody,
    stake_ref: None,
    virtual_shares: 1000,
    virtual_assets: 1,
    max_backing,
    fees: FeeSchedule {
      entry_bps,
      exit_bps,
      management_bps: 0,
      performance_bps: 0,
      fee_recipient: vk_addr(vkh_fee),
    },
    settlers: settlers_d,
    execution_modes: 15,
    max_batch: 32,
    max_request_ttl_ms: 86_400_000,
    max_tx_validity_ms: 600_000,
    epoch_drain_timeout_ms: 0,
    min_partial_remainder: 0,
    descriptor_hash: None,
  }
}

fn mk_config(
  vid: PolicyId,
  seed: OutputReference,
  terms: VaultTerms,
  pending: Option<Data>,
  ver: Int,
) -> ConfigDatum {
  let t_d: Data = terms
  let m_d: Data = base_modules()
  let g_d: Data = base_gov()
  ConfigDatum {
    magic: constants.magic,
    wire_version: constants.wire_version,
    vault_id: vid,
    factory_policy: None,
    seed,
    config_version: ver,
    terms: t_d,
    modules: m_d,
    governance: g_d,
    pending_update: pending,
    storage_lovelace: 2_000_000,
  }
}

fn mk_config_input(
  oref: OutputReference,
  cfg: ConfigDatum,
) -> Input {
  let cfg_d: Data = cfg
  Input {
    output_reference: oref,
    output: Output {
      address: sc_addr(h_config_guard),
      value: assets.add(
        assets.from_lovelace(cfg.storage_lovelace),
        cfg.vault_id,
        constants.token_config,
        1,
      ),
      datum: InlineDatum(cfg_d),
      reference_script: None,
    },
  }
}

fn mk_state_datum(
  vid: PolicyId,
  seq: Int,
  idle: Int,
  supply: Int,
  health: types.HealthState,
  pause: Option<PauseState>,
  fees: Option<FeeState>,
) -> StateDatum {
  StateDatum {
    magic: constants.magic,
    wire_version: constants.wire_version,
    vault_id: vid,
    config_version: 1,
    sequence: seq,
    idle_assets: idle,
    economic_supply: supply,
    storage_lovelace: 2_000_000,
    health,
    pause,
    fees,
    managed: None,
    epoch: None,
  }
}

fn mk_state_output_ada(st: StateDatum) -> Output {
  let st_d: Data = st
  Output {
    address: sc_addr(h_state_guard),
    value: assets.add(
      assets.from_lovelace(st.idle_assets + st.storage_lovelace),
      st.vault_id,
      constants.token_state,
      1,
    ),
    datum: InlineDatum(wrap_tagged(st_d, tag_state_datum)),
    reference_script: None,
  }
}

fn mk_cip68_datum(decimals: Int, name_val: ByteArray) -> Data {
  let k_name: Data = cip68.key_name
  let v_name: Data = name_val
  let k_ticker: Data = cip68.key_ticker
  let v_ticker: Data = "svADA"
  let k_desc: Data = cip68.key_description
  let v_desc: Data = "Greenfield CVS-3 Vault"
  let k_logo: Data = cip68.key_logo
  let v_logo: Data = "ipfs://QmLogo"
  let k_dec: Data = cip68.key_decimals
  let v_dec: Data = decimals
  let k_std: Data = cip68.key_cvs_standard
  let v_std: Data = "CVS-3"
  let k_vid: Data = cip68.key_vault_id
  let v_vid: Data = cip68.to_lower_hex(h_vault)
  let k_upol: Data = cip68.key_underlying_policy
  let v_upol: Data = ""
  let k_uname: Data = cip68.key_underlying_name
  let v_uname: Data = ""
  let k_fac: Data = cip68.key_factory_policy
  let v_fac: Data = ""
  let m: Pairs<Data, Data> =
    [
      Pair(k_name, v_name),
      Pair(k_ticker, v_ticker),
      Pair(k_desc, v_desc),
      Pair(k_logo, v_logo),
      Pair(k_dec, v_dec),
      Pair(k_std, v_std),
      Pair(k_vid, v_vid),
      Pair(k_upol, v_upol),
      Pair(k_uname, v_uname),
      Pair(k_fac, v_fac),
    ]
  let m_d: Data = m
  let ver_d: Data = 1
  let extra_d: Data = Void
  aiken_constr0([m_d, ver_d, extra_d])
}

fn aiken_constr0(fields: List<Data>) -> Data {
  builtin_constr(0, fields)
}

fn builtin_constr(tag: Int, fields: List<Data>) -> Data {
  b.constr_data(tag, fields)
}

fn ft_name() -> ByteArray {
  bytearray.concat(constants.cip67_ft_prefix, share_label)
}

fn ref_name() -> ByteArray {
  bytearray.concat(constants.cip67_ref_prefix, share_label)
}

fn finite_range(lo: Int, hi: Int) -> interval.Interval {
  interval.Interval {
    lower_bound: interval.IntervalBound {
      bound_type: interval.Finite(lo),
      is_inclusive: True,
    },
    upper_bound: interval.IntervalBound {
      bound_type: interval.Finite(hi),
      is_inclusive: False,
    },
  }
}

// ----------------------------------------------------------------------------
// 1. Vault Genesis (`vault_mint` + `config_guard.withdraw`) & Conway `publish`
// ----------------------------------------------------------------------------

test genesis_vault_mint_and_config_guard_succeed() {
  let seed = ref_out(#"01", 0)
  let terms = base_terms(50, 25, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let cfg_d: Data = cfg
  let st =
    mk_state_datum(
      h_vault,
      0,
      0,
      0,
      Healthy,
      None,
      Some(
        FeeState {
          owed_fees: 0,
          fee_mgmt_rem: 0,
          last_fee_timestamp: 0,
          hwm_num: 1,
          hwm_den: 1000,
        },
      ),
    )
  let init_red =
    InitVaultRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      seed,
      config_output: 0,
      state_output: 1,
      metadata_output: Some(2),
      custody_output: None,
    }
  let init_red_d: Data = init_red
  let minted: Value =
    assets.from_asset(h_vault, ref_name(), 1)
      |> assets.add(h_vault, constants.token_config, 1)
      |> assets.add(h_vault, constants.token_state, 1)
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: seed,
          output: Output {
            address: vk_addr(vkh_admin),
            value: assets.from_lovelace(10_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: sc_addr(h_config_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            constants.token_config,
            1,
          ),
          datum: InlineDatum(cfg_d),
          reference_script: None,
        },
        mk_state_output_ada(st),
        Output {
          address: sc_addr(h_meta_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ref_name(),
            1,
          ),
          datum: InlineDatum(mk_cip68_datum(6, "Steer ADA Vault")),
          reference_script: None,
        },
      ],
      mint: minted,
      withdrawals: [Pair(Script(h_config_guard), 0)],
      redeemers: [Pair(Withdraw(Script(h_config_guard)), init_red_d)],
    }
  let vm_ok =
    vault_mint.vault_mint.mint(
      seed,
      InitializeVaultMint {
        config_output: 0,
        state_output: 1,
        metadata_output: Some(2),
      },
      h_vault,
      tx,
    )
  let cg_ok =
    config_guard.config_guard.withdraw(init_red, Script(h_config_guard), tx)
  vm_ok && cg_ok
}

test vault_mint_rejects_beacon_mint_on_delegate_supply_update() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let st = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st) },
      ],
      // Attack: try minting an extra STATE beacon under DelegateSupplyUpdate!
      mint: assets.from_asset(h_vault, constants.token_state, 1),
    }
  vault_mint.vault_mint.mint(
    seed,
    DelegateSupplyUpdate { state_input_ref: st_ref },
    h_vault,
    tx,
  )
}

test vault_mint_publish_allows_unregister_only_on_finalize_close() {
  let seed = ref_out(#"01", 0)
  let close_tx =
    Transaction {
      ..transaction.placeholder,
      mint: assets.from_asset(h_vault, constants.token_state, -1)
        |> assets.add(h_vault, constants.token_config, -1),
    }
  let unreg_cert =
    UnregisterCredential { credential: Script(h_vault), refund: Never }
  let deleg_cert =
    DelegateCredential {
      credential: Script(h_vault),
      delegate: certificate.DelegateBlockProduction {
        stake_pool: #"12121212121212121212121212121212121212121212121212121212",
      },
    }
  let reg_cert =
    RegisterCredential { credential: Script(h_vault), deposit: Never }
  and {
    vault_mint.vault_mint.publish(
      seed,
      VaultPublishRedeemer,
      unreg_cert,
      close_tx,
    ),
    !vault_mint.vault_mint.publish(
      seed,
      VaultPublishRedeemer,
      unreg_cert,
      transaction.placeholder,
    ),
    !vault_mint.vault_mint.publish(
      seed,
      VaultPublishRedeemer,
      deleg_cert,
      close_tx,
    ),
    !vault_mint.vault_mint.publish(
      seed,
      VaultPublishRedeemer,
      reg_cert,
      close_tx,
    ),
  }
}

// ----------------------------------------------------------------------------
// 2. `state_guard` Anti-Hijack Binding (Cross-Vault Attack Rejected!)
// ----------------------------------------------------------------------------

test state_guard_rejects_cross_vault_hijack() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg_a = mk_config(h_vault, seed, terms, None, 1)
  let st_a = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  // Attacker runs sync_logic for Vault B (`h_vault_b`), tries spending Vault A's StateDatum!
  let evil_sync_red: Data =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault_b,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1 },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg_a)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_a) },
      ],
      withdrawals: [Pair(Script(h_sync), 0)],
      redeemers: [Pair(Withdraw(Script(h_sync)), evil_sync_red)],
    }
  state_guard.state_guard.spend(
    None,
    DelegateToLogic { logic_script: h_sync },
    st_ref,
    tx,
  )
}

// ----------------------------------------------------------------------------
// 3. `sync_logic` Deposit + Redeem + Closing Exit-Fee Waiver + Pause Auto-Clear
// ----------------------------------------------------------------------------

test sync_logic_deposit_unified_owed_fees_and_pause_autoclear() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(50, 25, Some(100_000_000), False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1000,
      hwm_num: 1,
      hwm_den: 1000,
    }
  // Expired entry pause (expires_at = 5000, tx_lower = 6000) -> MUST auto-clear to None!
  let st_in =
    mk_state_datum(
      h_vault,
      5,
      50_000_000,
      48_000_000,
      Healthy,
      Some(PauseState { flags: 1, expires_at: 5000 }),
      Some(fs0),
    )
  // Exact vector: gross=10_000_000, entry_bps=50 -> fee=49_752, net=9_950_248, shares=9_552_436
  let st_out =
    mk_state_datum(
      h_vault,
      6,
      60_000_000,
      57_552_436,
      Healthy,
      None,
      Some(FeeState { ..fs0, owed_fees: 49_752 }),
    )
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 10_000_000, min_shares: 9_552_436 },
    }
  let sync_red_d: Data = sync_red
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        mk_state_output_ada(st_out),
        Output {
          address: vk_addr(vkh_user),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ft_name(),
            9_552_436,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), 9_552_436),
      withdrawals: [Pair(Script(h_sync), 0)],
      redeemers: [Pair(Withdraw(Script(h_sync)), sync_red_d)],
      validity_range: finite_range(6000, 7000),
    }
  and {
    state_guard.state_guard.spend(
      None,
      DelegateToLogic { logic_script: h_sync },
      st_ref,
      tx,
    ),
    vault_mint.vault_mint.mint(
      seed,
      DelegateSupplyUpdate { state_input_ref: st_ref },
      h_vault,
      tx,
    ),
    sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx),
  }
}

test sync_logic_closing_waives_exit_fee_and_bypasses_max_backing() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  // max_backing = 10_000_000 < current 50_000_000, exit_bps = 500 -> waived to 0 on Closing(_, False)!
  let terms = base_terms(50, 500, Some(10_000_000), False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1000,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let st_in =
    mk_state_datum(
      h_vault,
      10,
      50_000_000,
      48_000_000,
      Closing { close_after: 100_000, insolvent: False },
      None,
      Some(fs0),
    )
  // Redeem 5_000_000 shares with effective_exit_bps = 0 -> gross=5_208_224, fee=0, net=5_208_224!
  let st_out =
    mk_state_datum(
      h_vault,
      11,
      50_000_000 - 5_208_224,
      43_000_000,
      Closing { close_after: 100_000, insolvent: False },
      None,
      Some(fs0),
    )
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Redeem { exact_shares: 5_000_000, min_assets: 5_208_224 },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        mk_state_output_ada(st_out),
        Output {
          address: vk_addr(vkh_user),
          value: assets.from_lovelace(5_208_224),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), -5_000_000),
      withdrawals: [Pair(Script(h_sync), 0)],
      validity_range: finite_range(200_000, 201_000),
    }
  sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx)
}

// ----------------------------------------------------------------------------
// 4. CIP-113 Programmable Shares + CIP-113 Underlying (`sync_logic` + `cip113_issuance` + `vault_mint.withdraw`)
// ----------------------------------------------------------------------------

test cip113_full_sync_deposit_and_issuance_logic() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cust_ref = ref_out(#"03", 0)
  let cfg_ref = ref_out(#"04", 0)
  let terms = base_terms(0, 0, None, True, True)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 1, 1_000_000, 1_000_000_000, Healthy, None, None)
  let st_in_d: Data = st_in
  let st_out_d: Data = st_out
  let state_in_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_in_d, tag_state_datum)),
      reference_script: None,
    }
  let state_out_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_out_d, tag_state_datum)),
      reference_script: None,
    }
  let cust_addr = plb_addr(Script(h_vault))
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1_000_000_000 },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: state_in_out },
        Input {
          output_reference: cust_ref,
          output: Output {
            address: cust_addr,
            value: assets.from_lovelace(2_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [
        state_out_out,
        // CIP-113 programmable shares minted to user's PLB address!
        Output {
          address: plb_addr(VerificationKey(vkh_user)),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_share_pol,
            ft_name(),
            1_000_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
        // CIP-113 companion custody receives +1_000_000 USDM and preserves ADA!
        Output {
          address: cust_addr,
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_usdm_pol,
            "USDM",
            1_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      // Separate CIP-113 share_policy mints shares; vault_id mint is EMPTY!
      mint: assets.from_asset(h_share_pol, ft_name(), 1_000_000_000),
      withdrawals: [
        Pair(Script(h_sync), 0),
        Pair(Script(h_issue_logic), 0),
        Pair(Script(h_vault), 0),
      ],
    }
  and {
    sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx),
    cip113_issuance.cip113_issuance.withdraw(
      h_vault,
      Void,
      Script(h_issue_logic),
      tx,
    ),
    vault_mint.vault_mint.withdraw(
      seed,
      VaultWithdrawRedeemer { state_input_ref: st_ref },
      Script(h_vault),
      tx,
    ),
  }
}

test cip113_issuance_genesis_registry_insert_and_reject_finalize_close() {
  let seed = ref_out(#"01", 0)
  let cfg_ref = ref_out(#"03", 0)
  let cfg_cip113 =
    mk_config(h_vault, seed, base_terms(0, 0, None, True, False), None, 1)
  let cfg_d: Data = cfg_cip113
  let cfg_out =
    Output {
      address: sc_addr(h_config_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_config,
        1,
      ),
      datum: InlineDatum(cfg_d),
      reference_script: None,
    }
  let genesis_tx =
    Transaction {
      ..transaction.placeholder,
      outputs: [cfg_out],
      mint: assets.from_asset(h_vault, constants.token_state, 1)
        |> assets.add(h_vault, constants.token_config, 1)
        |> assets.add(h_reg_pol, "REG_NODE", 1),
    }
  let close_tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg_cip113)],
      inputs: [
        Input {
          output_reference: ref_out(#"02", 0),
          output: mk_state_output_ada(
            mk_state_datum(h_vault, 5, 0, 0, Healthy, None, None),
          ),
        },
      ],
      mint: assets.from_asset(h_vault, constants.token_state, -1)
        |> assets.add(h_vault, constants.token_config, -1),
    }
  and {
    cip113_issuance.cip113_issuance.withdraw(
      h_vault,
      Void,
      Script(h_issue_logic),
      genesis_tx,
    ),
    !cip113_issuance.cip113_issuance.withdraw(
      h_vault,
      Void,
      Script(h_issue_logic),
      close_tx,
    ),
  }
}

// ----------------------------------------------------------------------------
// 5. `request_guard` Opaque-Body Recovery & CIP-113 Standalone Anti-Orphaning
// ----------------------------------------------------------------------------

test request_guard_opaque_body_cancel_and_standalone_cip113_recovery() {
  let req_ref = ref_out(#"10", 0)
  let esc_ref = ref_out(#"11", 1)
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: plb_addr(VerificationKey(vkh_user)),
      deadline_posix_ms: 50_000,
    }
  // Corrupted/garbage economic_body (plain Int 999999) — MUST STILL BE 100% RECOVERABLE!
  let garbage_body: Data = 999_999
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: garbage_body,
    }
  // Standalone orphaned CIP-113 RequestEscrowDatum (created in tx #"11" with pair_output_index = 0, not co-spent!)
  let esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let cancel_red = CancelRequest { refund_output: 0 }
  let cancel_red_d: Data = cancel_red
  let req_tag: Data = req_ref
  let esc_tag: Data = esc_ref
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(3_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
        Input {
          output_reference: esc_ref,
          output: Output {
            address: plb_addr(Script(h_req_guard)),
            value: assets.add(
              assets.from_lovelace(2_000_000),
              h_usdm_pol,
              "USDM",
              5_000_000,
            ),
            datum: InlineDatum(wrap_tagged(esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: rec.refund_address,
          value: assets.from_lovelace(3_000_000),
          datum: InlineDatum(req_tag),
          reference_script: None,
        },
        Output {
          address: rec.refund_address,
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_usdm_pol,
            "USDM",
            5_000_000,
          ),
          datum: InlineDatum(esc_tag),
          reference_script: None,
        },
      ],
      extra_signatories: [vkh_user],
      withdrawals: [Pair(Script(h_req_guard), 0)],
      redeemers: [Pair(Spend(req_ref), cancel_red_d)],
    }
  and {
    request_guard.request_guard.spend(None, cancel_red, req_ref, tx),
    request_guard.request_guard.withdraw(
      RecoveryConservation,
      Script(h_req_guard),
      tx,
    ),
  }
}

test request_guard_rejects_unvalidated_cip113_escrow_drain() fail {
  // Victim's CIP-113 RequestEscrowDatum with NO payout & NO controller sig / post-deadline!
  let esc_ref = ref_out(#"11", 1)
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: plb_addr(VerificationKey(vkh_user)),
      deadline_posix_ms: 999_999,
    }
  let esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: esc_ref,
          output: Output {
            address: plb_addr(Script(h_req_guard)),
            value: assets.add(
              assets.from_lovelace(2_000_000),
              h_usdm_pol,
              "USDM",
              5_000_000,
            ),
            datum: InlineDatum(wrap_tagged(esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_admin),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_usdm_pol,
            "USDM",
            5_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      withdrawals: [Pair(Script(h_req_guard), 0)],
    }
  request_guard.request_guard.withdraw(
    RecoveryConservation,
    Script(h_req_guard),
    tx,
  )
}

// ----------------------------------------------------------------------------
// 6. `batch_logic` Zero-Net-Mint Mixed Batch + `claim_script` O(N) Multi-Vault Delivery
// ----------------------------------------------------------------------------

test batch_logic_mixed_zero_net_mint_funded_claim_and_direct_delivery() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let req_dep_ref = ref_out(#"04", 0)
  let req_red_ref = ref_out(#"05", 0)
  let terms =
    VaultTerms {
      ..base_terms(0, 0, None, False, False),
      virtual_shares: 1,
      virtual_assets: 1,
    }
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in =
    mk_state_datum(h_vault, 1, 100_000_000, 100_000_000, Healthy, None, None)
  // Mixed batch: Deposit 10M ADA -> +10M shares (FundedClaim); Redeem 10M shares -> 10M ADA (DirectDelivery)
  // Net delta_s = 0 -> ZERO minting! idle_assets unchanged!
  let st_out =
    mk_state_datum(h_vault, 2, 100_000_000, 100_000_000, Healthy, None, None)
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: vk_addr(vkh_user),
      deadline_posix_ms: 50_000,
    }
  let dep_body_d: Data =
    RequestBody {
      config_version: 1,
      kind: DepositExactGross,
      offered: 10_000_000,
      minimum_output: 10_000_000,
      receiver: vk_addr(vkh_user),
      delivery_mode: FundedClaim,
      carry_lovelace: 2_000_000,
      settler_fee: 500_000,
      allow_partial_fill: False,
      epoch_id: None,
    }
  let red_body_d: Data =
    RequestBody {
      config_version: 1,
      kind: RedeemExactShares,
      offered: 10_000_000,
      minimum_output: 10_000_000,
      receiver: vk_addr(vkh_user),
      delivery_mode: DirectDelivery,
      carry_lovelace: 2_000_000,
      settler_fee: 500_000,
      allow_partial_fill: False,
      epoch_id: None,
    }
  let dep_req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: dep_body_d,
    }
  let red_req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: red_body_d,
    }
  let claim_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req_dep_ref,
      state_ref: st_ref,
      asset: NativeAsset { policy: h_vault, name: ft_name() },
      economic_quantity: 10_000_000,
      receiver: vk_addr(vkh_user),
      carried_lovelace: 2_000_000,
    }
  let red_tag: Data = req_red_ref
  let batch_red =
    BatchLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      entries: [
        SettleEntry {
          request_ref: req_dep_ref,
          output_index: 1,
          remainder_output: None,
          topup_lovelace: 0,
        },
        SettleEntry {
          request_ref: req_red_ref,
          output_index: 2,
          remainder_output: None,
          topup_lovelace: 0,
        },
      ],
      settler_reward_output: Some(3),
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
        Input {
          output_reference: req_dep_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(12_500_000),
            datum: InlineDatum(wrap_tagged(dep_req_d, tag_request_datum)),
            reference_script: None,
          },
        },
        Input {
          output_reference: req_red_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.add(
              assets.from_lovelace(2_500_000),
              h_vault,
              ft_name(),
              10_000_000,
            ),
            datum: InlineDatum(wrap_tagged(red_req_d, tag_request_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        mk_state_output_ada(st_out),
        Output {
          address: sc_addr(h_claim_script),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ft_name(),
            10_000_000,
          ),
          datum: InlineDatum(wrap_tagged(claim_d, tag_claim_datum)),
          reference_script: None,
        },
        Output {
          address: vk_addr(vkh_user),
          value: assets.from_lovelace(12_000_000),
          datum: InlineDatum(red_tag),
          reference_script: None,
        },
        // Enterprise settler reward output (1_000_000 ADA earned)
        Output {
          address: vk_addr(vkh_admin),
          value: assets.from_lovelace(1_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.zero,
      withdrawals: [Pair(Script(h_batch), 0)],
      validity_range: finite_range(10_000, 11_000),
    }
  batch_logic.batch_logic.withdraw(batch_red, Script(h_batch), tx)
}

test claim_script_multi_vault_and_cip113_claim_escrow_delivery() {
  let c1_ref = ref_out(#"20", 0)
  let c2_ref = ref_out(#"21", 0)
  let esc2_ref = ref_out(#"21", 1)
  let req1 = ref_out(#"10", 0)
  let req2 = ref_out(#"11", 0)
  let st_ref = ref_out(#"02", 0)
  let c1_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req1,
      state_ref: st_ref,
      asset: Ada,
      economic_quantity: 5_000_000,
      receiver: vk_addr(vkh_user),
      carried_lovelace: 2_000_000,
    }
  let c2_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault_b,
      request_ref: req2,
      state_ref: st_ref,
      asset: NativeAsset { policy: h_share_pol, name: ft_name() },
      economic_quantity: 9_000_000,
      receiver: plb_addr(VerificationKey(vkh_user)),
      carried_lovelace: 1_500_000,
    }
  let esc2_d: Data =
    ClaimEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claim_output_index: 0,
      request_ref: req2,
    }
  let tag1: Data = c1_ref
  let tag2: Data = c2_ref
  let claim_red =
    ClaimLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      entries: [
        DeliverEntry {
          claim_ref: c1_ref,
          receiver_output: 0,
          topup_lovelace: 0,
        },
        DeliverEntry {
          claim_ref: c2_ref,
          receiver_output: 1,
          topup_lovelace: 0,
        },
      ],
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: c1_ref,
          output: Output {
            address: sc_addr(h_claim_script),
            value: assets.from_lovelace(7_000_000),
            datum: InlineDatum(wrap_tagged(c1_d, tag_claim_datum)),
            reference_script: None,
          },
        },
        Input {
          output_reference: c2_ref,
          output: Output {
            address: sc_addr(h_claim_script),
            value: assets.from_lovelace(1_500_000),
            datum: InlineDatum(wrap_tagged(c2_d, tag_claim_datum)),
            reference_script: None,
          },
        },
        Input {
          output_reference: esc2_ref,
          output: Output {
            address: plb_addr(Script(h_claim_script)),
            value: assets.add(
              assets.from_lovelace(1_500_000),
              h_share_pol,
              ft_name(),
              9_000_000,
            ),
            datum: InlineDatum(wrap_tagged(esc2_d, tag_claim_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_user),
          value: assets.from_lovelace(7_000_000),
          datum: InlineDatum(tag1),
          reference_script: None,
        },
        Output {
          address: plb_addr(VerificationKey(vkh_user)),
          value: assets.add(
            assets.from_lovelace(3_000_000),
            h_share_pol,
            ft_name(),
            9_000_000,
          ),
          datum: InlineDatum(tag2),
          reference_script: None,
        },
      ],
      withdrawals: [Pair(Script(h_claim_script), 0)],
    }
  and {
    claim_script.claim_script.spend(
      None,
      DelegateToLogic { logic_script: h_claim_script },
      c1_ref,
      tx,
    ),
    claim_script.claim_script.withdraw(claim_red, Script(h_claim_script), tx),
  }
}

// ----------------------------------------------------------------------------
// 7. `admin_logic` CollectFees (Cash & Shares) + InsolventWipeoutRedeem + `lifecycle_logic`
// ----------------------------------------------------------------------------

test admin_logic_collect_fees_underlying_and_fee_shares() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(50, 25, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let fs_in =
    FeeState {
      owed_fees: 44_799_800,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 8_889_400_000,
      hwm_num: 1_155_200_201,
      hwm_den: 1_000_001_000,
    }
  let st_in =
    mk_state_datum(
      h_vault,
      5,
      1_200_000_000,
      1_000_000_000,
      Healthy,
      None,
      Some(fs_in),
    )
  // Test A: ClaimUnderlying (permissionless full sweep, zero mint, InlineDatum(st_ref))
  let st_out_cash =
    mk_state_datum(
      h_vault,
      6,
      1_200_000_000 - 44_799_800,
      1_000_000_000,
      Healthy,
      None,
      Some(FeeState { ..fs_in, owed_fees: 0 }),
    )
  let tag_d: Data = st_ref
  let cash_red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: CollectFees {
        claim: ClaimUnderlying { amount: 44_799_800, fee_output: 1 },
      },
    }
  let tx_cash =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        mk_state_output_ada(st_out_cash),
        Output {
          address: vk_addr(vkh_fee),
          value: assets.from_lovelace(44_799_800),
          datum: InlineDatum(tag_d),
          reference_script: None,
        },
      ],
      withdrawals: [Pair(Script(h_admin), 0)],
    }
  // Test B: ClaimFeeShares (Option B virtual-offset: 38_781_022 shares, owed -> 0, S -> 1_038_781_022, HWM ratcheted!)
  let st_out_sh =
    mk_state_datum(
      h_vault,
      6,
      1_200_000_000,
      1_038_781_022,
      Healthy,
      None,
      Some(
        FeeState {
          ..fs_in,
          owed_fees: 0,
          hwm_num: 1_200_000_001,
          hwm_den: 1_038_782_022,
        },
      ),
    )
  let sh_red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: CollectFees {
        claim: ClaimFeeShares { amount: 44_799_800, fee_output: 1 },
      },
    }
  let tx_sh =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        mk_state_output_ada(st_out_sh),
        Output {
          address: vk_addr(vkh_fee),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ft_name(),
            38_781_022,
          ),
          datum: InlineDatum(tag_d),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), 38_781_022),
      withdrawals: [Pair(Script(h_admin), 0)],
    }
  and {
    admin_logic.admin_logic.withdraw(cash_red, Script(h_admin), tx_cash),
    admin_logic.admin_logic.withdraw(sh_red, Script(h_admin), tx_sh),
  }
}

test admin_logic_insolvent_wipeout_zero_output_carveout() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  // 0 idle_assets, 500M worthless shares -> burns 125M shares with receiver_output == None!
  let st_in =
    mk_state_datum(h_vault, 20, 0, 500_000_000, Insolvent, None, None)
  let st_out =
    mk_state_datum(h_vault, 21, 0, 375_000_000, Insolvent, None, None)
  let red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: InsolventWipeoutRedeem {
        exact_shares: 125_000_000,
        receiver_output: None,
      },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [mk_state_output_ada(st_out)],
      mint: assets.from_asset(h_vault, ft_name(), -125_000_000),
      withdrawals: [Pair(Script(h_admin), 0)],
    }
  admin_logic.admin_logic.withdraw(red, Script(h_admin), tx)
}

test metadata_guard_rejects_decimal_spoofing() fail {
  let seed = ref_out(#"01", 0)
  let meta_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input {
          output_reference: meta_ref,
          output: Output {
            address: sc_addr(h_meta_guard),
            value: assets.add(
              assets.from_lovelace(2_000_000),
              h_vault,
              ref_name(),
              1,
            ),
            datum: InlineDatum(mk_cip68_datum(6, "Old Name")),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: sc_addr(h_meta_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ref_name(),
            1,
          ),
          // Attack: spoof decimals from 6 -> 18!
          datum: InlineDatum(mk_cip68_datum(18, "New Name")),
          reference_script: None,
        },
      ],
      extra_signatories: [vkh_admin],
    }
  metadata_guard.metadata_guard.spend(
    None,
    UpdateMetadata { metadata_output: 0 },
    meta_ref,
    tx,
  )
}

test config_guard_propose_and_lifecycle_execute_update_and_finalize_close() {
  let seed = ref_out(#"01", 0)
  let cfg_ref = ref_out(#"02", 0)
  let st_ref = ref_out(#"03", 0)
  let old_terms = base_terms(50, 25, None, False, False)
  let new_terms = base_terms(10, 10, Some(500_000_000), False, False)
  let prop_t_d: Data = new_terms
  let prop_m_d: Data = base_modules()
  let prop_g_d: Data = base_gov()
  let pending =
    PendingConfigUpdate {
      proposed_terms: prop_t_d,
      proposed_modules: prop_m_d,
      proposed_governance: prop_g_d,
      executable_after: 100_000_000,
    }
  let pending_d: Data = pending
  let cfg_old = mk_config(h_vault, seed, old_terms, None, 1)
  let cfg_pending = mk_config(h_vault, seed, old_terms, Some(pending_d), 1)
  let cfg_new = mk_config(h_vault, seed, new_terms, None, 2)
  // 1. ProposeUpdate
  let cfg_pend_d: Data = cfg_pending
  let tx_prop =
    Transaction {
      ..transaction.placeholder,
      inputs: [mk_config_input(cfg_ref, cfg_old)],
      outputs: [
        Output {
          address: sc_addr(h_config_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            constants.token_config,
            1,
          ),
          datum: InlineDatum(cfg_pend_d),
          reference_script: None,
        },
      ],
      extra_signatories: [vkh_admin],
      validity_range: finite_range(1000, 2000),
    }
  expect
    config_guard.config_guard.spend(
      None,
      ProposeUpdate {
        update: pending,
        config_output: 0,
        added_storage_lovelace: 0,
      },
      cfg_ref,
      tx_prop,
    )
  // 2. ExecuteUpdate via lifecycle_logic + config_guard DelegateExecuteUpdate + state_guard
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 1000,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let st_in =
    mk_state_datum(h_vault, 3, 10_000_000, 10_000_000, Healthy, None, Some(fs0))
  let st_out =
    StateDatum { ..st_in, config_version: 2, sequence: 4 }
  let cfg_new_d: Data = cfg_new
  let lc_red =
    LifecycleLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(1),
      action: ExecuteUpdate { config_input_ref: cfg_ref, config_output: 0 },
    }
  let lc_red_d: Data = lc_red
  let tx_exec =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        mk_config_input(cfg_ref, cfg_pending),
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        Output {
          address: sc_addr(h_config_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            constants.token_config,
            1,
          ),
          datum: InlineDatum(cfg_new_d),
          reference_script: None,
        },
        mk_state_output_ada(st_out),
      ],
      withdrawals: [Pair(Script(h_lifecycle), 0)],
      redeemers: [Pair(Withdraw(Script(h_lifecycle)), lc_red_d)],
      validity_range: finite_range(100_000_000, 100_001_000),
    }
  expect
    config_guard.config_guard.spend(
      None,
      DelegateExecuteUpdate { state_input_ref: st_ref },
      cfg_ref,
      tx_exec,
    )
  expect
    state_guard.state_guard.spend(
      None,
      DelegateToLogic { logic_script: h_lifecycle },
      st_ref,
      tx_exec,
    )
  expect
    lifecycle_logic.lifecycle_logic.withdraw(lc_red, Script(h_lifecycle), tx_exec)
  // 3. FinalizeClose (terminal burns!)
  let st_closing =
    StateDatum {
      ..st_out,
      idle_assets: 0,
      economic_supply: 0,
      health: Closing { close_after: 200_000_000, insolvent: False },
    }
  let close_red =
    LifecycleLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: None,
      action: FinalizeClose { sweep_output: 0 },
    }
  let close_red_d: Data = close_red
  let tx_close =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        mk_config_input(cfg_ref, cfg_new),
        Input {
          output_reference: st_ref,
          output: mk_state_output_ada(st_closing),
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_admin),
          value: assets.from_lovelace(4_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, constants.token_state, -1)
        |> assets.add(h_vault, constants.token_config, -1)
        |> assets.add(h_vault, ref_name(), -1),
      extra_signatories: [vkh_admin],
      withdrawals: [Pair(Script(h_lifecycle), 0)],
      redeemers: [Pair(Withdraw(Script(h_lifecycle)), close_red_d)],
      validity_range: finite_range(200_000_000, 200_001_000),
    }
  and {
    config_guard.config_guard.spend(
      None,
      ConfigBurnOnClose { state_input_ref: st_ref },
      cfg_ref,
      tx_close,
    ),
    lifecycle_logic.lifecycle_logic.withdraw(
      close_red,
      Script(h_lifecycle),
      tx_close,
    ),
    vault_mint.vault_mint.mint(
      seed,
      BurnTerminalBeacons { state_input_ref: st_ref },
      h_vault,
      tx_close,
    ),
  }
}

// ----------------------------------------------------------------------------
// 8. `factory_mint` & `registry_guard` (InitRegistry + RegisterVault + BurnVaultBeacon)
// ----------------------------------------------------------------------------

test factory_init_register_and_burn_beacon() {
  let f_seed = ref_out(#"30", 0)
  let reg_ref = ref_out(#"31", 0)
  let v_seed = ref_out(#"32", 0)
  let reg_datum =
    RegistryDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      factory_policy: h_factory,
      admin: Key { vkh: vkh_admin },
      deployer: Some(Key { vkh: vkh_admin }),
      approved_templates: [
        ApprovedTemplate {
          template_version: 1,
          modules: base_modules(),
          active: True,
        },
      ],
      metadata_uri: "https://steer.finance/cvs-registry.json",
    }
  let reg_d: Data = reg_datum
  let reg_out =
    Output {
      address: sc_addr(h_reg_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_factory,
        constants.token_registry,
        1,
      ),
      datum: InlineDatum(wrap_tagged(reg_d, tag_registry_datum)),
      reference_script: None,
    }
  // 1. InitRegistry
  let tx_init =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: f_seed,
          output: Output {
            address: vk_addr(vkh_admin),
            value: assets.from_lovelace(5_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [reg_out],
      mint: assets.from_asset(h_factory, constants.token_registry, 1),
    }
  expect
    factory.factory_mint.mint(
      f_seed,
      h_reg_guard,
      InitRegistry { registry_output: 0 },
      h_factory,
      tx_init,
    )
  // 2. RegisterVault (read-only Registry reference input + curated deployer + config_guard.withdraw!)
  let terms = base_terms(0, 0, None, False, False)
  let cfg_base = mk_config(h_vault, v_seed, terms, None, 1)
  let cfg_fac = ConfigDatum { ..cfg_base, factory_policy: Some(h_factory) }
  let cfg_fac_d: Data = cfg_fac
  let init_red_d: Data =
    InitVaultRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      seed: v_seed,
      config_output: 0,
      state_output: 1,
      metadata_output: Some(2),
      custody_output: None,
    }
  let tx_reg =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [Input { output_reference: reg_ref, output: reg_out }],
      outputs: [
        Output {
          address: sc_addr(h_config_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            constants.token_config,
            1,
          )
            |> assets.add(h_factory, h_vault, 1),
          datum: InlineDatum(cfg_fac_d),
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_factory, h_vault, 1)
        |> assets.add(h_vault, constants.token_config, 1)
        |> assets.add(h_vault, constants.token_state, 1),
      extra_signatories: [vkh_admin],
      withdrawals: [Pair(Script(h_config_guard), 0)],
      redeemers: [Pair(Withdraw(Script(h_config_guard)), init_red_d)],
    }
  expect
    factory.factory_mint.mint(
      f_seed,
      h_reg_guard,
      RegisterVault { vault_id: h_vault, template_version: 1, config_output: 0 },
      h_factory,
      tx_reg,
    )
  // 3. BurnVaultBeacon on FinalizeClose
  let tx_burn =
    Transaction {
      ..transaction.placeholder,
      mint: assets.from_asset(h_factory, h_vault, -1)
        |> assets.add(h_vault, constants.token_state, -1)
        |> assets.add(h_vault, constants.token_config, -1),
    }
  factory.factory_mint.mint(
    f_seed,
    h_reg_guard,
    BurnVaultBeacon { vault_id: h_vault },
    h_factory,
    tx_burn,
  )
}

// ============================================================================
// 9. Security Regression & Full-Coverage Tests (Findings #1–#19 + Coverage)
// ============================================================================

// --- Finding #1: CIP-113 companion custody Tier-1 receipt theft & non-CIP-113 withdraw ---

test cip113_companion_rejects_tier1_receipt_theft() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cust_ref = ref_out(#"03", 0)
  let cfg_ref = ref_out(#"04", 0)
  let terms = base_terms(0, 0, None, True, True)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 1, 1_000_000, 1_000_000_000, Healthy, None, None)
  let st_in_d: Data = st_in
  let st_out_d: Data = st_out
  let state_in_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_in_d, tag_state_datum)),
      reference_script: None,
    }
  let state_out_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_out_d, tag_state_datum)),
      reference_script: None,
    }
  let cust_addr = plb_addr(Script(h_vault))
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1_000_000_000 },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: state_in_out },
        Input {
          output_reference: cust_ref,
          output: Output {
            address: cust_addr,
            // Companion custody holds a Tier-1 receipt NFT (h_val_mod, "LP_POS")!
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_val_mod, "LP_POS", 1),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [
        state_out_out,
        Output {
          address: plb_addr(VerificationKey(vkh_user)),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_share_pol,
            ft_name(),
            1_000_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
        // Attack: omit Tier-1 receipt from continuing custody output!
        Output {
          address: cust_addr,
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_usdm_pol,
            "USDM",
            1_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_share_pol, ft_name(), 1_000_000_000),
      withdrawals: [
        Pair(Script(h_sync), 0),
        Pair(Script(h_issue_logic), 0),
        Pair(Script(h_vault), 0),
      ],
    }
  sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx)
}

test cip113_companion_rejects_withdraw_when_underlying_not_cip113() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 1, 1_000_000, 1_000_000_000, Healthy, None, None)
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1_000_000_000 },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        mk_state_output_ada(st_out),
        Output {
          address: vk_addr(vkh_user),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ft_name(),
            1_000_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), 1_000_000_000),
      // Attack: non-CIP-113 vault invokes Withdraw(Script(h_vault))!
      withdrawals: [Pair(Script(h_sync), 0), Pair(Script(h_vault), 0)],
    }
  sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx)
}

test cip113_companion_rejects_cross_pl_base_script_drain() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cust_ref = ref_out(#"03", 0)
  let evil_ref = ref_out(#"05", 0)
  let cfg_ref = ref_out(#"04", 0)
  let terms = base_terms(0, 0, None, True, True)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 1, 1_000_000, 1_000_000_000, Healthy, None, None)
  let st_in_d: Data = st_in
  let st_out_d: Data = st_out
  let state_in_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_in_d, tag_state_datum)),
      reference_script: None,
    }
  let state_out_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_out_d, tag_state_datum)),
      reference_script: None,
    }
  let cust_addr = plb_addr(Script(h_vault))
  let other_script_addr =
    Address {
      payment_credential: Script(h_pl_base_2),
      stake_credential: Some(Inline(Script(h_vault))),
    }
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1_000_000_000 },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: state_in_out },
        Input {
          output_reference: cust_ref,
          output: Output {
            address: cust_addr,
            value: assets.from_lovelace(2_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
        // Attack: co-spend unrelated Script(h_pl_base_2) UTxO staked to Script(h_vault)!
        Input {
          output_reference: evil_ref,
          output: Output {
            address: other_script_addr,
            value: assets.from_lovelace(5_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [
        state_out_out,
        Output {
          address: plb_addr(VerificationKey(vkh_user)),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_share_pol,
            ft_name(),
            1_000_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
        Output {
          address: cust_addr,
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_usdm_pol,
            "USDM",
            1_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_share_pol, ft_name(), 1_000_000_000),
      withdrawals: [
        Pair(Script(h_sync), 0),
        Pair(Script(h_issue_logic), 0),
        Pair(Script(h_vault), 0),
      ],
    }
  sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx)
}

// --- Findings #2 & #3: Full CIP-113 Batch + SettlementConservation + RecoveryConservation + ExpiryRefund ---

test batch_logic_full_cip113_request_and_claim_escrow_with_settlement_conservation() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let cust_ref = ref_out(#"04", 0)
  let req_ref = ref_out(#"05", 0)
  let esc_ref = ref_out(#"05", 1)
  let terms =
    VaultTerms {
      ..base_terms(0, 0, None, True, True),
      virtual_shares: 1,
      virtual_assets: 1,
    }
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in =
    mk_state_datum(h_vault, 1, 10_000_000, 10_000_000, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 2, 15_000_000, 15_000_000, Healthy, None, None)
  let st_in_d: Data = st_in
  let st_out_d: Data = st_out
  let state_in_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_in_d, tag_state_datum)),
      reference_script: None,
    }
  let state_out_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_out_d, tag_state_datum)),
      reference_script: None,
    }
  let user_plb = plb_addr(VerificationKey(vkh_user))
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: user_plb,
      deadline_posix_ms: 50_000,
    }
  let dep_body_d: Data =
    RequestBody {
      config_version: 1,
      kind: DepositExactGross,
      offered: 5_000_000,
      minimum_output: 5_000_000,
      receiver: user_plb,
      delivery_mode: FundedClaim,
      carry_lovelace: 2_000_000,
      settler_fee: 0,
      allow_partial_fill: False,
      epoch_id: None,
    }
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: dep_body_d,
    }
  let req_esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let claim_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req_ref,
      state_ref: st_ref,
      asset: NativeAsset { policy: h_share_pol, name: ft_name() },
      economic_quantity: 5_000_000,
      receiver: user_plb,
      carried_lovelace: 2_000_000,
    }
  let claim_esc_d: Data =
    ClaimEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claim_output_index: 1,
      request_ref: req_ref,
    }
  let batch_red =
    BatchLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      entries: [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: None,
          topup_lovelace: 0,
        },
      ],
      settler_reward_output: None,
    }
  let batch_red_d: Data = batch_red
  let settle_cons = SettlementConservation { batch_logic: h_batch }
  let settle_cons_d: Data = settle_cons
  let cust_addr = plb_addr(Script(h_vault))
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: state_in_out },
        Input {
          output_reference: cust_ref,
          output: Output {
            address: cust_addr,
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 10_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(2_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
        Input {
          output_reference: esc_ref,
          output: Output {
            address: plb_addr(Script(h_req_guard)),
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 5_000_000),
            datum: InlineDatum(wrap_tagged(req_esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        state_out_out,
        Output {
          address: sc_addr(h_claim_script),
          value: assets.from_lovelace(2_000_000),
          datum: InlineDatum(wrap_tagged(claim_d, tag_claim_datum)),
          reference_script: None,
        },
        Output {
          address: plb_addr(Script(h_claim_script)),
          value: assets.from_lovelace(2_000_000)
            |> assets.add(h_share_pol, ft_name(), 5_000_000),
          datum: InlineDatum(wrap_tagged(claim_esc_d, tag_claim_escrow_datum)),
          reference_script: None,
        },
        Output {
          address: cust_addr,
          value: assets.from_lovelace(2_000_000)
            |> assets.add(h_usdm_pol, "USDM", 15_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_share_pol, ft_name(), 5_000_000),
      withdrawals: [
        Pair(Script(h_batch), 0),
        Pair(Script(h_req_guard), 0),
        Pair(Script(h_issue_logic), 0),
        Pair(Script(h_vault), 0),
      ],
      redeemers: [
        Pair(Spend(req_ref), b.constr_data(0, [b.b_data(h_batch)])),
        Pair(Withdraw(Script(h_batch)), batch_red_d),
        Pair(Withdraw(Script(h_req_guard)), settle_cons_d),
      ],
      validity_range: finite_range(10_000, 11_000),
    }
  and {
    batch_logic.batch_logic.withdraw(batch_red, Script(h_batch), tx),
    request_guard.request_guard.withdraw(
      settle_cons,
      Script(h_req_guard),
      tx,
    ),
  }
}

test request_guard_settlement_rejects_branch_a_aliasing() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let req_ref = ref_out(#"05", 0)
  let esc_ref = ref_out(#"05", 1)
  // Non-CIP-113 ADA vault (Branch A!)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: vk_addr(vkh_user),
      deadline_posix_ms: 50_000,
    }
  let dep_body_d: Data =
    RequestBody {
      config_version: 1,
      kind: DepositExactGross,
      offered: 5_000_000,
      minimum_output: 1,
      receiver: vk_addr(vkh_user),
      delivery_mode: DirectDelivery,
      carry_lovelace: 2_000_000,
      settler_fee: 0,
      allow_partial_fill: False,
      epoch_id: None,
    }
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: dep_body_d,
    }
  let req_esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let batch_red_d: Data =
    BatchLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      entries: [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: None,
          topup_lovelace: 0,
        },
      ],
      settler_reward_output: None,
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(7_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
        // Attack: piggyback CIP-113 RequestEscrowDatum onto a Branch-A Deposit!
        Input {
          output_reference: esc_ref,
          output: Output {
            address: plb_addr(Script(h_req_guard)),
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 5_000_000),
            datum: InlineDatum(wrap_tagged(req_esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      withdrawals: [Pair(Script(h_batch), 0), Pair(Script(h_req_guard), 0)],
      redeemers: [
        Pair(Spend(req_ref), b.constr_data(0, [b.b_data(h_batch)])),
        Pair(Withdraw(Script(h_batch)), batch_red_d),
      ],
    }
  request_guard.request_guard.withdraw(
    SettlementConservation { batch_logic: h_batch },
    Script(h_req_guard),
    tx,
  )
}

test request_guard_settlement_rejects_cross_pl_base_drain() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let req_ref = ref_out(#"05", 0)
  let esc_ref = ref_out(#"05", 1)
  let terms = base_terms(0, 0, None, True, True)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let user_plb = plb_addr(VerificationKey(vkh_user))
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: user_plb,
      deadline_posix_ms: 50_000,
    }
  let dep_body_d: Data =
    RequestBody {
      config_version: 1,
      kind: DepositExactGross,
      offered: 5_000_000,
      minimum_output: 1,
      receiver: user_plb,
      delivery_mode: DirectDelivery,
      carry_lovelace: 2_000_000,
      settler_fee: 0,
      allow_partial_fill: False,
      epoch_id: None,
    }
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: dep_body_d,
    }
  let req_esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let batch_red_d: Data =
    BatchLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      entries: [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: None,
          topup_lovelace: 0,
        },
      ],
      settler_reward_output: None,
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(2_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
        // Attack: escrow sits at wrong h_pl_base_2 instead of h_pl_base!
        Input {
          output_reference: esc_ref,
          output: Output {
            address: Address {
              payment_credential: Script(h_pl_base_2),
              stake_credential: Some(Inline(Script(h_req_guard))),
            },
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 5_000_000),
            datum: InlineDatum(wrap_tagged(req_esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      withdrawals: [Pair(Script(h_batch), 0), Pair(Script(h_req_guard), 0)],
      redeemers: [
        Pair(Spend(req_ref), b.constr_data(0, [b.b_data(h_batch)])),
        Pair(Withdraw(Script(h_batch)), batch_red_d),
      ],
    }
  request_guard.request_guard.withdraw(
    SettlementConservation { batch_logic: h_batch },
    Script(h_req_guard),
    tx,
  )
}

test request_guard_recovery_rejects_duplicate_paired_escrow_drain() fail {
  let req_ref = ref_out(#"10", 0)
  let esc1_ref = ref_out(#"10", 1)
  let esc2_ref = ref_out(#"10", 2)
  let user_plb = plb_addr(VerificationKey(vkh_user))
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: user_plb,
      deadline_posix_ms: 50_000,
    }
  let dummy_body: Data = 0
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: dummy_body,
    }
  let esc_d: Data =
    RequestEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      pair_output_index: 0,
      recovery: rec,
    }
  let cancel_red = CancelRequest { refund_output: 0 }
  let cancel_red_d: Data = cancel_red
  let req_tag: Data = req_ref
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(2_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
        Input {
          output_reference: esc1_ref,
          output: Output {
            address: plb_addr(Script(h_req_guard)),
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 5_000_000),
            datum: InlineDatum(wrap_tagged(esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
        // Attack: second escrow with same pair_output_index trying to reuse refund_output[0]!
        Input {
          output_reference: esc2_ref,
          output: Output {
            address: plb_addr(Script(h_req_guard)),
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 5_000_000),
            datum: InlineDatum(wrap_tagged(esc_d, tag_request_escrow_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: user_plb,
          value: assets.from_lovelace(4_000_000)
            |> assets.add(h_usdm_pol, "USDM", 5_000_000),
          datum: InlineDatum(req_tag),
          reference_script: None,
        },
      ],
      extra_signatories: [vkh_user],
      withdrawals: [Pair(Script(h_req_guard), 0)],
      redeemers: [Pair(Spend(req_ref), cancel_red_d)],
    }
  request_guard.request_guard.withdraw(
    RecoveryConservation,
    Script(h_req_guard),
    tx,
  )
}

test request_guard_expiry_refund_succeeds() {
  let req_ref = ref_out(#"12", 0)
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: vk_addr(vkh_user),
      deadline_posix_ms: 50_000,
    }
  let body_d: Data = 42
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: body_d,
    }
  let req_tag: Data = req_ref
  let exp_red = ExpiryRefund { refund_output: 0 }
  let exp_red_d: Data = exp_red
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(5_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_user),
          value: assets.from_lovelace(5_000_000),
          datum: InlineDatum(req_tag),
          reference_script: None,
        },
      ],
      redeemers: [Pair(Spend(req_ref), exp_red_d)],
      validity_range: finite_range(50_001, 60_000),
    }
  request_guard.request_guard.spend(None, exp_red, req_ref, tx)
}

// --- Findings #4, #5, #6, #12: Closing dust burn, ManagedVault oracle, CollectFees health gates ---

test admin_logic_closing_dust_burn_preserves_owed_fees() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(50, 25, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  // All 1000 idle_assets belong to owed_fees -> e_hold = 0, distributable_idle = 0!
  let fs_in =
    FeeState {
      owed_fees: 1_000,
      fee_mgmt_rem: 55,
      last_fee_timestamp: 1000,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let st_in =
    mk_state_datum(
      h_vault,
      20,
      1_000,
      100,
      Closing { close_after: 50_000, insolvent: False },
      None,
      Some(fs_in),
    )
  // Burns all 100 dust shares with receiver_output: None, preserving owed_fees = 1_000 (only resets fee_mgmt_rem = 0)!
  let st_out =
    mk_state_datum(
      h_vault,
      21,
      1_000,
      0,
      Closing { close_after: 50_000, insolvent: False },
      None,
      Some(FeeState { ..fs_in, fee_mgmt_rem: 0 }),
    )
  let red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: InsolventWipeoutRedeem {
        exact_shares: 100,
        receiver_output: None,
      },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [mk_state_output_ada(st_out)],
      mint: assets.from_asset(h_vault, ft_name(), -100),
      withdrawals: [Pair(Script(h_admin), 0)],
      validity_range: finite_range(60_000, 70_000),
    }
  admin_logic.admin_logic.withdraw(red, Script(h_admin), tx)
}

test admin_logic_closing_dust_burn_rejects_managed_offchain_bypass() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms =
    VaultTerms {
      ..base_terms(0, 0, None, False, False),
      accounting_profile: ManagedVault {
        valuation_validator: h_val_mod,
        max_valuation_age_ms: 60_000,
        max_nav_deviation_bps: 500,
        allowed_adapters: [h_val_mod],
      },
    }
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let ms =
    ManagedState {
      strategy_nonce: 1,
      deployed_value: 500_000,
      liabilities: 0,
      nav_anchor_num: 1,
      nav_anchor_den: 1,
      position_slots: [],
    }
  let st_in =
    StateDatum {
      ..mk_state_datum(
        h_vault,
        20,
        0,
        100,
        Closing { close_after: 50_000, insolvent: False },
        None,
        None,
      ),
      managed: Some(ms),
    }
  let st_out = StateDatum { ..st_in, sequence: 21, economic_supply: 0 }
  let red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: InsolventWipeoutRedeem {
        exact_shares: 100,
        receiver_output: None,
      },
    }
  // Attack: omits Valuation v2 PortfolioNAV even though deployed_value == 500_000!
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [mk_state_output_ada(st_out)],
      mint: assets.from_asset(h_vault, ft_name(), -100),
      withdrawals: [Pair(Script(h_admin), 0)],
      validity_range: finite_range(60_000, 70_000),
    }
  admin_logic.admin_logic.withdraw(red, Script(h_admin), tx)
}

test admin_logic_claim_fee_shares_rejects_closing_health() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(50, 25, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let fs_in =
    FeeState {
      owed_fees: 10_000,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let st_in =
    mk_state_datum(
      h_vault,
      5,
      1_000_000,
      1_000_000,
      Closing { close_after: 100_000, insolvent: False },
      None,
      Some(fs_in),
    )
  let red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: CollectFees {
        claim: ClaimFeeShares { amount: 10_000, fee_output: 1 },
      },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      withdrawals: [Pair(Script(h_admin), 0)],
    }
  admin_logic.admin_logic.withdraw(red, Script(h_admin), tx)
}

test admin_logic_claim_underlying_rejects_insolvent() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(50, 25, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let fs_in =
    FeeState {
      owed_fees: 10_000,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1000,
    }
  let st_in =
    mk_state_datum(
      h_vault,
      5,
      1_000_000,
      1_000_000,
      Insolvent,
      None,
      Some(fs_in),
    )
  let red =
    AdminLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(0),
      action: CollectFees {
        claim: ClaimUnderlying { amount: 10_000, fee_output: 1 },
      },
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      withdrawals: [Pair(Script(h_admin), 0)],
    }
  admin_logic.admin_logic.withdraw(red, Script(h_admin), tx)
}

// --- Findings #7, #8, #9, #10, #11, #14: CIP-68 dup keys, policy collisions, PLB validation, cip113_issuance ---

test metadata_guard_rejects_duplicate_cip68_key() fail {
  let seed = ref_out(#"01", 0)
  let meta_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let k_name: Data = cip68.key_name
  let v1: Data = "Good Name"
  let v2: Data = "Spoofed Duplicate"
  let k_ticker: Data = cip68.key_ticker
  let v_ticker: Data = "svADA"
  let k_desc: Data = cip68.key_description
  let v_desc: Data = "Desc"
  let k_logo: Data = cip68.key_logo
  let v_logo: Data = "ipfs://QmLogo"
  let k_dec: Data = cip68.key_decimals
  let v_dec: Data = 6
  let k_std: Data = cip68.key_cvs_standard
  let v_std: Data = "CVS-3"
  let k_vid: Data = cip68.key_vault_id
  let v_vid: Data = cip68.to_lower_hex(h_vault)
  let k_upol: Data = cip68.key_underlying_policy
  let v_empty: Data = ""
  let k_uname: Data = cip68.key_underlying_name
  let k_fac: Data = cip68.key_factory_policy
  let dup_map: Pairs<Data, Data> =
    [
      Pair(k_name, v1),
      Pair(k_name, v2),
      Pair(k_ticker, v_ticker),
      Pair(k_desc, v_desc),
      Pair(k_logo, v_logo),
      Pair(k_dec, v_dec),
      Pair(k_std, v_std),
      Pair(k_vid, v_vid),
      Pair(k_upol, v_empty),
      Pair(k_uname, v_empty),
      Pair(k_fac, v_empty),
    ]
  let m_d: Data = dup_map
  let ver_d: Data = 1
  let extra_d: Data = Void
  let dup_datum = aiken_constr0([m_d, ver_d, extra_d])
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input {
          output_reference: meta_ref,
          output: Output {
            address: sc_addr(h_meta_guard),
            value: assets.add(
              assets.from_lovelace(2_000_000),
              h_vault,
              ref_name(),
              1,
            ),
            datum: InlineDatum(mk_cip68_datum(6, "Old Name")),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: sc_addr(h_meta_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ref_name(),
            1,
          ),
          datum: InlineDatum(dup_datum),
          reference_script: None,
        },
      ],
      extra_signatories: [vkh_admin],
    }
  metadata_guard.metadata_guard.spend(
    None,
    UpdateMetadata { metadata_output: 0 },
    meta_ref,
    tx,
  )
}

test config_bundle_policy_separation_and_domain_bounds() {
  let mods = base_modules()
  let gov = base_gov()
  // Valid: max_backing == Some(0) allowed (deposit freeze)
  let ok_freeze = base_terms(0, 0, Some(0), False, False)
  // Invalid: self-referential underlying policy == vault_id
  let bad_self_u =
    VaultTerms {
      ..ok_freeze,
      underlying: NativeAsset { policy: h_vault, name: "SELF" },
    }
  // Invalid: short non-32-byte network_domain
  let bad_domain = VaultTerms { ..ok_freeze, network_domain: "too-short" }
  // Invalid: CIP-113 fee_recipient aliasing custody_addr (Script(h_vault))
  let cip113_t = base_terms(0, 0, None, True, True)
  let bad_fee_alias =
    VaultTerms {
      ..cip113_t,
      fees: FeeSchedule { ..cip113_t.fees, fee_recipient: plb_addr(Script(h_vault)) },
    }
  and {
    config.valid_config_bundle(h_vault, None, ok_freeze, mods, gov),
    !config.valid_config_bundle(h_vault, None, bad_self_u, mods, gov),
    !config.valid_config_bundle(h_vault, None, bad_domain, mods, gov),
    !config.valid_config_bundle(h_vault, None, bad_fee_alias, mods, gov),
  }
}

test batch_logic_rejects_non_plb_funded_claim_receiver() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let req_ref = ref_out(#"05", 0)
  // ADA underlying + CIP-113 programmable shares!
  let terms =
    VaultTerms {
      ..base_terms(0, 0, None, True, False),
      virtual_shares: 1,
      virtual_assets: 1,
    }
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in =
    mk_state_datum(h_vault, 1, 10_000_000, 10_000_000, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 2, 15_000_000, 15_000_000, Healthy, None, None)
  let rec =
    RecoveryHeader {
      vault_id: h_vault,
      controller: Key { vkh: vkh_user },
      refund_address: vk_addr(vkh_user),
      deadline_posix_ms: 50_000,
    }
  // Attack: FundedClaim receiver is non-PLB VKey address for CIP-113 programmable shares!
  let dep_body_d: Data =
    RequestBody {
      config_version: 1,
      kind: DepositExactGross,
      offered: 5_000_000,
      minimum_output: 5_000_000,
      receiver: vk_addr(vkh_user),
      delivery_mode: FundedClaim,
      carry_lovelace: 2_000_000,
      settler_fee: 0,
      allow_partial_fill: False,
      epoch_id: None,
    }
  let req_d: Data =
    RequestDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      recovery: rec,
      economic_body: dep_body_d,
    }
  let batch_red =
    BatchLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      entries: [
        SettleEntry {
          request_ref: req_ref,
          output_index: 1,
          remainder_output: None,
          topup_lovelace: 0,
        },
      ],
      settler_reward_output: None,
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
        Input {
          output_reference: req_ref,
          output: Output {
            address: sc_addr(h_req_guard),
            value: assets.from_lovelace(7_000_000),
            datum: InlineDatum(wrap_tagged(req_d, tag_request_datum)),
            reference_script: None,
          },
        },
      ],
      outputs: [mk_state_output_ada(st_out)],
      mint: assets.from_asset(h_share_pol, ft_name(), 5_000_000),
      withdrawals: [Pair(Script(h_batch), 0), Pair(Script(h_issue_logic), 0)],
      validity_range: finite_range(10_000, 11_000),
    }
  batch_logic.batch_logic.withdraw(batch_red, Script(h_batch), tx)
}

test cip113_issuance_rejects_unbound_cip68_vault() fail {
  let seed = ref_out(#"01", 0)
  let cfg_ref = ref_out(#"03", 0)
  // Vault uses Cip68Default (NOT Cip113Programmable)!
  let cfg_cip68 =
    mk_config(h_vault, seed, base_terms(0, 0, None, False, False), None, 1)
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg_cip68)],
      inputs: [
        Input {
          output_reference: ref_out(#"02", 0),
          output: mk_state_output_ada(
            mk_state_datum(h_vault, 1, 0, 0, Healthy, None, None),
          ),
        },
      ],
    }
  cip113_issuance.cip113_issuance.withdraw(
    h_vault,
    Void,
    Script(h_issue_logic),
    tx,
  )
}

test cip113_issuance_rejects_genesis_share_policy_mint() fail {
  let seed = ref_out(#"01", 0)
  let cfg_cip113 =
    mk_config(h_vault, seed, base_terms(0, 0, None, True, False), None, 1)
  let cfg_d: Data = cfg_cip113
  let tx =
    Transaction {
      ..transaction.placeholder,
      outputs: [
        Output {
          address: sc_addr(h_config_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            constants.token_config,
            1,
          ),
          datum: InlineDatum(cfg_d),
          reference_script: None,
        },
      ],
      // Attack: mint arbitrary non-(333) token under share_policy at genesis!
      mint: assets.from_asset(h_vault, constants.token_state, 1)
        |> assets.add(h_vault, constants.token_config, 1)
        |> assets.add(h_share_pol, "BACKDOOR", 1_000_000),
    }
  cip113_issuance.cip113_issuance.withdraw(
    h_vault,
    Void,
    Script(h_issue_logic),
    tx,
  )
}

// --- Findings #13, #15, #16, #18, #19: ExecuteUpdate perf crystallization, PV10 overlap, CIP-119 ref_script, FinalizeClose CIP-113 sweep, Valuation v2 ---

test lifecycle_execute_update_crystallizes_perf_only_and_syncs_timestamp() {
  let seed = ref_out(#"01", 0)
  let cfg_ref = ref_out(#"02", 0)
  let st_ref = ref_out(#"03", 0)
  // Case A: old.mgmt == 0, old.perf == 2000 -> prop.perf == 1000 MUST crystallize old perf fee!
  let old_terms =
    VaultTerms {
      ..base_terms(0, 0, None, False, False),
      fees: FeeSchedule {
        entry_bps: 0,
        exit_bps: 0,
        management_bps: 0,
        performance_bps: 2000,
        fee_recipient: vk_addr(vkh_fee),
      },
    }
  let new_terms =
    VaultTerms {
      ..old_terms,
      fees: FeeSchedule { ..old_terms.fees, performance_bps: 1000 },
    }
  let prop_t_d: Data = new_terms
  let prop_m_d: Data = base_modules()
  let prop_g_d: Data = base_gov()
  let pending_d: Data =
    PendingConfigUpdate {
      proposed_terms: prop_t_d,
      proposed_modules: prop_m_d,
      proposed_governance: prop_g_d,
      executable_after: 100_000_000,
    }
  let cfg_pending = mk_config(h_vault, seed, old_terms, Some(pending_d), 1)
  let cfg_new = mk_config(h_vault, seed, new_terms, None, 2)
  let cfg_new_d: Data = cfg_new
  // E = 1_200_000, S = 1_000_000, va = 1, vs = 1000, HWM = 1/1 -> excess = 199_001 -> f_perf = 39_800!
  let fs_in =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 10_000,
      hwm_num: 1,
      hwm_den: 1,
    }
  let st_in =
    mk_state_datum(h_vault, 3, 1_200_000, 1_000_000, Healthy, None, Some(fs_in))
  let st_out =
    StateDatum {
      ..st_in,
      config_version: 2,
      sequence: 4,
      fees: Some(
        FeeState {
          owed_fees: 39_800,
          fee_mgmt_rem: 0,
          last_fee_timestamp: 100_000_000,
          hwm_num: 1_160_201,
          hwm_den: 1_001_000,
        },
      ),
    }
  let lc_red =
    LifecycleLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: Some(1),
      action: ExecuteUpdate { config_input_ref: cfg_ref, config_output: 0 },
    }
  let tx_exec =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        mk_config_input(cfg_ref, cfg_pending),
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        Output {
          address: sc_addr(h_config_guard),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            constants.token_config,
            1,
          ),
          datum: InlineDatum(cfg_new_d),
          reference_script: None,
        },
        mk_state_output_ada(st_out),
      ],
      withdrawals: [Pair(Script(h_lifecycle), 0)],
      validity_range: finite_range(100_000_000, 100_001_000),
    }
  lifecycle_logic.lifecycle_logic.withdraw(lc_red, Script(h_lifecycle), tx_exec)
}

test state_guard_rejects_pv10_config_overlap() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let cfg_in = mk_config_input(cfg_ref, cfg)
  let sync_red_d: Data =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1 },
    }
  // Attack (Conway PV10): same ConfigDatum in BOTH inputs AND reference_inputs!
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [cfg_in],
      inputs: [
        cfg_in,
        Input { output_reference: st_ref, output: mk_state_output_ada(st) },
      ],
      withdrawals: [Pair(Script(h_sync), 0)],
      redeemers: [Pair(Withdraw(Script(h_sync)), sync_red_d)],
    }
  state_guard.state_guard.spend(
    None,
    DelegateToLogic { logic_script: h_sync },
    st_ref,
    tx,
  )
}

test sync_logic_rejects_reference_script_on_state_output() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in = mk_state_datum(h_vault, 0, 0, 0, Healthy, None, None)
  let st_out =
    mk_state_datum(h_vault, 1, 1_000_000, 1_000_000_000, Healthy, None, None)
  let sync_red =
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 1_000_000_000 },
    }
  // Attack (CIP-119): attach reference_script to continuing StateDatum output!
  let poisoned_state_out =
    Output { ..mk_state_output_ada(st_out), reference_script: Some(h_sync) }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        poisoned_state_out,
        Output {
          address: vk_addr(vkh_user),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ft_name(),
            1_000_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), 1_000_000_000),
      withdrawals: [Pair(Script(h_sync), 0)],
    }
  sync_logic.sync_logic.withdraw(sync_red, Script(h_sync), tx)
}

test lifecycle_finalize_close_cip113_companion_sweep_with_dust_donation() {
  let seed = ref_out(#"01", 0)
  let cfg_ref = ref_out(#"02", 0)
  let st_ref = ref_out(#"03", 0)
  let cust_ref = ref_out(#"04", 0)
  let terms = base_terms(0, 0, None, True, True)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_closing =
    mk_state_datum(
      h_vault,
      10,
      0,
      0,
      Closing { close_after: 200_000_000, insolvent: False },
      None,
      None,
    )
  let st_d: Data = st_closing
  let state_in_out =
    Output {
      address: sc_addr(h_state_guard),
      value: assets.add(
        assets.from_lovelace(2_000_000),
        h_vault,
        constants.token_state,
        1,
      ),
      datum: InlineDatum(wrap_tagged(st_d, tag_state_datum)),
      reference_script: None,
    }
  let close_red =
    LifecycleLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: None,
      action: FinalizeClose { sweep_output: 0 },
    }
  let tx_close =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        mk_config_input(cfg_ref, cfg),
        Input { output_reference: st_ref, output: state_in_out },
        // Companion custody with griefing 1 USDM dust + stray spam token — MUST still close cleanly!
        Input {
          output_reference: cust_ref,
          output: Output {
            address: plb_addr(Script(h_vault)),
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_usdm_pol, "USDM", 1)
              |> assets.add(h_val_mod, "SPAM", 1),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_admin),
          value: assets.from_lovelace(6_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, constants.token_state, -1)
        |> assets.add(h_vault, constants.token_config, -1),
      extra_signatories: [vkh_admin],
      withdrawals: [Pair(Script(h_lifecycle), 0), Pair(Script(h_vault), 0)],
      validity_range: finite_range(200_000_000, 200_001_000),
    }
  lifecycle_logic.lifecycle_logic.withdraw(
    close_red,
    Script(h_lifecycle),
    tx_close,
  )
}

test lifecycle_finalize_close_rejects_missing_cip68_ref_burn() fail {
  let seed = ref_out(#"01", 0)
  let cfg_ref = ref_out(#"02", 0)
  let st_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_closing =
    mk_state_datum(
      h_vault,
      10,
      0,
      0,
      Closing { close_after: 200_000_000, insolvent: False },
      None,
      None,
    )
  let close_red =
    LifecycleLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: None,
      action: FinalizeClose { sweep_output: 0 },
    }
  let tx_close =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        mk_config_input(cfg_ref, cfg),
        Input {
          output_reference: st_ref,
          output: mk_state_output_ada(st_closing),
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_admin),
          value: assets.from_lovelace(4_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      // Attack: omit burning CIP-68 (100) ref NFT!
      mint: assets.from_asset(h_vault, constants.token_state, -1)
        |> assets.add(h_vault, constants.token_config, -1),
      extra_signatories: [vkh_admin],
      withdrawals: [Pair(Script(h_lifecycle), 0)],
      validity_range: finite_range(200_000_000, 200_001_000),
    }
  lifecycle_logic.lifecycle_logic.withdraw(
    close_red,
    Script(h_lifecycle),
    tx_close,
  )
}

// --- Coverage: sync Mint/Withdraw, Valuation v2 Mode 1, Admin TopUp/SetPause/Recapitalize/SetHealth, RegistryGuard, ClaimScript, Publish Guards ---

test sync_logic_mint_and_withdraw_with_managed_valuation_v2() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms =
    VaultTerms {
      ..base_terms(50, 25, None, False, False),
      accounting_profile: ManagedVault {
        valuation_validator: h_val_mod,
        max_valuation_age_ms: 60_000,
        max_nav_deviation_bps: 500,
        allowed_adapters: [h_val_mod],
      },
    }
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let ms =
    ManagedState {
      strategy_nonce: 7,
      deployed_value: 20_000_000,
      liabilities: 0,
      nav_anchor_num: 50_000_001,
      nav_anchor_den: 48_001_000,
      position_slots: [],
    }
  let fs0 =
    FeeState {
      owed_fees: 0,
      fee_mgmt_rem: 0,
      last_fee_timestamp: 0,
      hwm_num: 1,
      hwm_den: 1000,
    }
  // idle = 30M, deployed = 20M -> E_0 = 50M, S = 48M!
  let st_in =
    StateDatum {
      ..mk_state_datum(
        h_vault,
        5,
        30_000_000,
        48_000_000,
        Healthy,
        None,
        Some(fs0),
      ),
      managed: Some(ms),
    }
  let nav_claim_d: Data =
    PortfolioNAV {
      vault_id: h_vault,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref },
      validity: ValidityWindow { valid_from: 95_000, valid_to: 120_000 },
      gross_assets: 50_000_000,
      total_liabilities: 0,
      net_equity: 50_000_000,
    }
  let val_env_d: Data =
    ValuationEnvelope {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claims: [nav_claim_d],
      evidence: Void,
    }
  // Exact Mint vector: exact_shares=1_000_000, entry=50bps -> gross=1_046_854, fee=5_209, net=1_041_645
  let st_out_mint =
    StateDatum {
      ..st_in,
      sequence: 6,
      idle_assets: 31_046_854,
      economic_supply: 49_000_000,
      fees: Some(FeeState { ..fs0, owed_fees: 5_209 }),
    }
  let tx_mint =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [
        mk_state_output_ada(st_out_mint),
        Output {
          address: vk_addr(vkh_user),
          value: assets.add(
            assets.from_lovelace(2_000_000),
            h_vault,
            ft_name(),
            1_000_000,
          ),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), 1_000_000),
      withdrawals: [Pair(Script(h_sync), 0), Pair(Script(h_val_mod), 0)],
      redeemers: [Pair(Withdraw(Script(h_val_mod)), val_env_d)],
      validity_range: finite_range(100_000, 105_000),
    }
  // Exact Withdraw vector: net_assets=5_000_000, exit=25bps -> gross=5_012_500, fee=12_500, shares=4_812_101
  let st_out_wd =
    StateDatum {
      ..st_in,
      sequence: 6,
      idle_assets: 25_000_000,
      economic_supply: 43_187_899,
      fees: Some(FeeState { ..fs0, owed_fees: 12_500 }),
    }
  let tx_wd =
    Transaction {
      ..tx_mint,
      outputs: [
        mk_state_output_ada(st_out_wd),
        Output {
          address: vk_addr(vkh_user),
          value: assets.from_lovelace(5_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(h_vault, ft_name(), -4_812_101),
    }
  and {
    sync_logic.sync_logic.withdraw(
      SyncLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: 0,
        receiver_output: 1,
        op: Mint { exact_shares: 1_000_000, max_assets: 1_046_854 },
      },
      Script(h_sync),
      tx_mint,
    ),
    sync_logic.sync_logic.withdraw(
      SyncLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: 0,
        receiver_output: 1,
        op: SyncWithdraw { net_assets: 5_000_000, max_shares: 4_812_101 },
      },
      Script(h_sync),
      tx_wd,
    ),
  }
}

test admin_logic_topup_pause_recapitalize_and_set_health() {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms = base_terms(0, 0, None, False, False)
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let st_in =
    mk_state_datum(h_vault, 5, 10_000_000, 10_000_000, Healthy, None, None)
  // 1. TopUpReserve (+1_000_000 storage_lovelace)
  let st_topup = StateDatum { ..st_in, sequence: 6, storage_lovelace: 3_000_000 }
  let tx_topup =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      outputs: [mk_state_output_ada(st_topup)],
      withdrawals: [Pair(Script(h_admin), 0)],
    }
  // 2. SetPause (flags = 1, expires_at = 20_000)
  let st_pause =
    StateDatum {
      ..st_in,
      sequence: 6,
      pause: Some(PauseState { flags: 1, expires_at: 20_000 }),
    }
  let tx_pause =
    Transaction {
      ..tx_topup,
      outputs: [mk_state_output_ada(st_pause)],
      extra_signatories: [vkh_admin],
      validity_range: finite_range(10_000, 11_000),
    }
  // 3. SetHealth(Healthy -> Impaired), Recapitalize (+5M), SetHealth(Impaired -> Healthy)
  let st_imp = StateDatum { ..st_in, sequence: 6, health: Impaired }
  let tx_imp =
    Transaction {
      ..tx_pause,
      outputs: [mk_state_output_ada(st_imp)],
    }
  let st_recap =
    StateDatum { ..st_imp, sequence: 7, idle_assets: 15_000_000 }
  let tx_recap =
    Transaction {
      ..tx_topup,
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_imp) },
      ],
      outputs: [mk_state_output_ada(st_recap)],
    }
  let st_heal = StateDatum { ..st_recap, sequence: 8, health: Healthy }
  let tx_heal =
    Transaction {
      ..tx_pause,
      inputs: [
        Input {
          output_reference: st_ref,
          output: mk_state_output_ada(st_recap),
        },
      ],
      outputs: [mk_state_output_ada(st_heal)],
    }
  and {
    admin_logic.admin_logic.withdraw(
      AdminLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: Some(0),
        action: TopUpReserve { added_lovelace: 1_000_000 },
      },
      Script(h_admin),
      tx_topup,
    ),
    admin_logic.admin_logic.withdraw(
      AdminLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: Some(0),
        action: SetPause { new_flags: 1, expires_at: Some(20_000) },
      },
      Script(h_admin),
      tx_pause,
    ),
    admin_logic.admin_logic.withdraw(
      AdminLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: Some(0),
        action: SetHealth { new_health: Impaired },
      },
      Script(h_admin),
      tx_imp,
    ),
    admin_logic.admin_logic.withdraw(
      AdminLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: Some(0),
        action: Recapitalize { amount: 5_000_000 },
      },
      Script(h_admin),
      tx_recap,
    ),
    admin_logic.admin_logic.withdraw(
      AdminLogicRedeemer {
        magic: constants.magic,
        wire_version: constants.wire_version,
        vault_id: h_vault,
        state_input_ref: st_ref,
        state_output: Some(0),
        action: SetHealth { new_health: Healthy },
      },
      Script(h_admin),
      tx_heal,
    ),
  }
}

test registry_guard_update_templates_and_rotate_admin_deployer() {
  let reg_ref = ref_out(#"31", 0)
  let t1 =
    ApprovedTemplate {
      template_version: 1,
      modules: base_modules(),
      active: True,
    }
  let t2 =
    ApprovedTemplate {
      template_version: 2,
      modules: base_modules(),
      active: False,
    }
  let reg0 =
    RegistryDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      factory_policy: h_factory,
      admin: Key { vkh: vkh_admin },
      deployer: Some(Key { vkh: vkh_admin }),
      approved_templates: [t1],
      metadata_uri: "https://steer.finance/v1",
    }
  let reg1 =
    RegistryDatum {
      ..reg0,
      approved_templates: [t1, t2],
      metadata_uri: "https://steer.finance/v2",
    }
  let reg2 = RegistryDatum { ..reg1, admin: Key { vkh: vkh_user } }
  let reg3 = RegistryDatum { ..reg2, deployer: None }
  let mk_reg_out =
    fn(rd: RegistryDatum) {
      let d: Data = rd
      Output {
        address: sc_addr(h_reg_guard),
        value: assets.add(
          assets.from_lovelace(2_000_000),
          h_factory,
          constants.token_registry,
          1,
        ),
        datum: InlineDatum(wrap_tagged(d, tag_registry_datum)),
        reference_script: None,
      }
    }
  let tx_upd =
    Transaction {
      ..transaction.placeholder,
      inputs: [Input { output_reference: reg_ref, output: mk_reg_out(reg0) }],
      outputs: [mk_reg_out(reg1)],
      extra_signatories: [vkh_admin],
    }
  let tx_rot_a =
    Transaction {
      ..transaction.placeholder,
      inputs: [Input { output_reference: reg_ref, output: mk_reg_out(reg1) }],
      outputs: [mk_reg_out(reg2)],
      extra_signatories: [vkh_admin],
    }
  let tx_rot_d =
    Transaction {
      ..transaction.placeholder,
      inputs: [Input { output_reference: reg_ref, output: mk_reg_out(reg2) }],
      outputs: [mk_reg_out(reg3)],
      extra_signatories: [vkh_user],
    }
  and {
    factory.registry_guard.spend(
      None,
      UpdateTemplates { registry_output: 0 },
      reg_ref,
      tx_upd,
    ),
    factory.registry_guard.spend(
      None,
      RotateAdmin { registry_output: 0 },
      reg_ref,
      tx_rot_a,
    ),
    factory.registry_guard.spend(
      None,
      RotateDeployer { registry_output: 0 },
      reg_ref,
      tx_rot_d,
    ),
  }
}

test claim_script_rejects_unmatched_cip113_escrow() fail {
  let c1_ref = ref_out(#"20", 0)
  let stray_esc_ref = ref_out(#"25", 1)
  let req1 = ref_out(#"10", 0)
  let st_ref = ref_out(#"02", 0)
  let c1_d: Data =
    ClaimDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      request_ref: req1,
      state_ref: st_ref,
      asset: Ada,
      economic_quantity: 5_000_000,
      receiver: vk_addr(vkh_user),
      carried_lovelace: 2_000_000,
    }
  let stray_esc_d: Data =
    ClaimEscrowDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claim_output_index: 0,
      request_ref: req1,
    }
  let tag1: Data = c1_ref
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input {
          output_reference: c1_ref,
          output: Output {
            address: sc_addr(h_claim_script),
            value: assets.from_lovelace(7_000_000),
            datum: InlineDatum(wrap_tagged(c1_d, tag_claim_datum)),
            reference_script: None,
          },
        },
        // Attack: stray ClaimEscrowDatum co-spent without its paired ClaimDatum!
        Input {
          output_reference: stray_esc_ref,
          output: Output {
            address: plb_addr(Script(h_claim_script)),
            value: assets.from_lovelace(2_000_000)
              |> assets.add(h_share_pol, ft_name(), 9_000_000),
            datum: InlineDatum(
              wrap_tagged(stray_esc_d, tag_claim_escrow_datum),
            ),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: vk_addr(vkh_user),
          value: assets.from_lovelace(7_000_000),
          datum: InlineDatum(tag1),
          reference_script: None,
        },
      ],
      withdrawals: [Pair(Script(h_claim_script), 0)],
    }
  claim_script.claim_script.withdraw(
    ClaimLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      entries: [
        DeliverEntry {
          claim_ref: c1_ref,
          receiver_output: 0,
          topup_lovelace: 0,
        },
      ],
    },
    Script(h_claim_script),
    tx,
  )
}

test all_withdraw_zero_validators_reject_publish() {
  let cert = UnregisterCredential { credential: Script(h_sync), refund: Never }
  let tx = transaction.placeholder
  and {
    !config_guard.config_guard.publish(Void, cert, tx),
    !request_guard.request_guard.publish(Void, cert, tx),
    !claim_script.claim_script.publish(Void, cert, tx),
    !sync_logic.sync_logic.publish(Void, cert, tx),
    !batch_logic.batch_logic.publish(Void, cert, tx),
    !admin_logic.admin_logic.publish(Void, cert, tx),
    !lifecycle_logic.lifecycle_logic.publish(Void, cert, tx),
    !cip113_issuance.cip113_issuance.publish(h_vault, Void, cert, tx),
  }
}

test valuation_rejects_duplicate_portfolio_nav_claim() fail {
  let seed = ref_out(#"01", 0)
  let st_ref = ref_out(#"02", 0)
  let cfg_ref = ref_out(#"03", 0)
  let terms =
    VaultTerms {
      ..base_terms(50, 25, None, False, False),
      accounting_profile: ManagedVault {
        valuation_validator: h_val_mod,
        max_valuation_age_ms: 60_000,
        max_nav_deviation_bps: 500,
        allowed_adapters: [h_val_mod],
      },
    }
  let cfg = mk_config(h_vault, seed, terms, None, 1)
  let ms =
    ManagedState {
      strategy_nonce: 7,
      deployed_value: 20_000_000,
      liabilities: 0,
      nav_anchor_num: 50_000_001,
      nav_anchor_den: 48_001_000,
      position_slots: [],
    }
  let st_in =
    StateDatum {
      ..mk_state_datum(h_vault, 5, 30_000_000, 48_000_000, Healthy, None, None),
      managed: Some(ms),
    }
  let nav_claim_d: Data =
    PortfolioNAV {
      vault_id: h_vault,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref },
      validity: ValidityWindow { valid_from: 95_000, valid_to: 120_000 },
      gross_assets: 50_000_000,
      total_liabilities: 0,
      net_equity: 50_000_000,
    }
  // Attack: TWO matching PortfolioNAV claims for the same (vault_id, Ada)!
  let dup_env_d: Data =
    ValuationEnvelope {
      magic: constants.magic,
      wire_version: constants.wire_version,
      claims: [nav_claim_d, nav_claim_d],
      evidence: Void,
    }
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [mk_config_input(cfg_ref, cfg)],
      inputs: [
        Input { output_reference: st_ref, output: mk_state_output_ada(st_in) },
      ],
      withdrawals: [Pair(Script(h_sync), 0), Pair(Script(h_val_mod), 0)],
      redeemers: [Pair(Withdraw(Script(h_val_mod)), dup_env_d)],
      validity_range: finite_range(100_000, 105_000),
    }
  sync_logic.sync_logic.withdraw(
    SyncLogicRedeemer {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id: h_vault,
      state_input_ref: st_ref,
      state_output: 0,
      receiver_output: 1,
      op: Mint { exact_shares: 1_000_000, max_assets: 1_046_854 },
    },
    Script(h_sync),
    tx,
  )
}
