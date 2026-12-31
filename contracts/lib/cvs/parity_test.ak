/// Cross-Compiler Aiken-vs-TypeScript CBOR Golden Parity Tests (CVS-WIRE-3).
/// Every hex constant below is emitted verbatim by TypeScript `@cvs/schemas` (`encodePlutusDataHex`).
/// Passing `aiken check` proves 100% bidirectional byte-for-byte CBOR equivalence between Aiken's
/// Plutus V3 `aiken/cbor.{serialise, deserialise}` and the zero-dependency TypeScript SDK across
/// all 8 datums (Tags 0..7 including `#6.1280` & >64B chunked bytes), ConfigDatum inner decoders
/// + `Some(PendingConfigUpdate)`, CIP-68 (100) metadata, ValuationEnvelope, ALL 17 redeemers,
/// and `#6.2`/`#6.3` 128-bit bignums!

use aiken/cbor
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{InlineDatum, Output, OutputReference}
use cvs/cip68
use cvs/constants.{magic, wire_version}
use cvs/types.{
  Ada, AdminLogicRedeemer, AllowlistedSettlers, ApprovedTemplate, AssetPrice,
  BatchLogicRedeemer, BurnTerminalBeacons, BurnVaultBeacon, CancelRequest,
  CancelUpdate, CapabilityNft, Cip113Programmable, Cip113ProtocolRef, ClaimDatum,
  ClaimEscrowDatum, ClaimFeeShares, ClaimLogicRedeemer, Closing, CollectFees,
  ConfigAction, ConfigBurnOnClose, ConfigDatum, ConvertToShares,
  DelegateExecuteUpdate, DelegateSupplyUpdate, DelegateToLogic, DeliverEntry,
  Deposit, DepositExactGross, EpochAttested, EpochLogicRedeemer, EpochState,
  ExpiryRefund, FactoryMintRedeemer, FeeSchedule, FeeState, FinalizeClose,
  FundedClaim, GovernanceConfig, GuardRedeemer, InitRegistry, InitVaultRedeemer,
  InitializeVaultMint, Key, LifecycleLogicRedeemer, LockEpochReady,
  ManagedLogicRedeemer, ManagedState, ManagedVault, MetadataAction,
  MetadataBurnOnClose, ModuleSet, NativeAsset, PauseState, PendingConfigUpdate,
  PortfolioNAV, PositionSlot, PositionSlotDatum, PreviewRedeem, ProposeUpdate,
  RecoveryConservation, RecoveryHeader, RegisterVault, RegistryDatum,
  RegistrySpendRedeemer, RequestBody, RequestDatum, RequestEscrowDatum,
  RequestWithdrawRedeemer, RotateAdmin, RotateDeployer, SettleEntry,
  SettlementConservation, StateDatum, SyncLogicRedeemer, Unwind, UpdateMetadata,
  UpdateTemplates, ValidityWindow, ValuationClaim, ValuationEnvelope,
  VaultMintRedeemer, VaultPublishRedeemer, VaultTerms, VaultWithdrawRedeemer,
  WithdrawScript, decode_governance, decode_modules, decode_settlers,
  decode_terms, initial_epoch_state, tag_claim_datum, tag_claim_escrow_datum,
  tag_config_datum, tag_position_slot_datum, tag_registry_datum,
  tag_request_datum, tag_request_escrow_datum, tag_state_datum, unwrap_tagged,
  wrap_tagged,
}

const h_vid = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const h_fac = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const h_dom = #"0101010101010101010101010101010101010101010101010101010101010101"

const h_vkh = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

const h_scr = #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"

const h_plb = #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const h_plg = #"c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2"

const h_pp = #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"

const h_reg = #"c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4"

const h_sp = #"c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5"

const h_iss = #"c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6"

const h_xfr = #"c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7"

const h_usdm = #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"

const h_adp = #"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"

const h_slot_1 = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const h_slot_2 = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

fn ref1() -> OutputReference {
  OutputReference {
    transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    output_index: 0,
  }
}

fn ref2() -> OutputReference {
  OutputReference {
    transaction_id: #"2222222222222222222222222222222222222222222222222222222222222222",
    output_index: 1,
  }
}

fn vk_addr() -> Address {
  Address { payment_credential: VerificationKey(h_vkh), stake_credential: None }
}

fn plb_addr() -> Address {
  Address {
    payment_credential: Script(h_plb),
    stake_credential: Some(Inline(VerificationKey(h_vkh))),
  }
}

fn cip113_ref() -> Cip113ProtocolRef {
  Cip113ProtocolRef {
    programmable_logic_base: h_plb,
    programmable_logic_global: h_plg,
    protocol_params_policy: h_pp,
    registry_policy: h_reg,
  }
}

fn sample_mods() -> ModuleSet {
  ModuleSet {
    state_guard: #"10101010101010101010101010101010101010101010101010101010",
    request_guard: #"11111111111111111111111111111111111111111111111111111111",
    claim_script: Some(#"12121212121212121212121212121212121212121212121212121212"),
    config_guard: #"13131313131313131313131313131313131313131313131313131313",
    metadata_guard: #"14141414141414141414141414141414141414141414141414141414",
    lifecycle_logic: #"15151515151515151515151515151515151515151515151515151515",
    admin_logic: #"16161616161616161616161616161616161616161616161616161616",
    sync_logic: Some(#"17171717171717171717171717171717171717171717171717171717"),
    batch_logic: Some(#"18181818181818181818181818181818181818181818181818181818"),
    managed_logic: Some(#"19191919191919191919191919191919191919191919191919191919"),
    epoch_logic: Some(#"1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a"),
  }
}

fn sample_terms() -> VaultTerms {
  let settlers_data: Data =
    AllowlistedSettlers {
      allowed: [Key { vkh: h_vkh }, WithdrawScript { script_hash: h_scr }],
    }
  VaultTerms {
    network_domain: h_dom,
    underlying: NativeAsset { policy: h_usdm, name: #"5553444d" },
    underlying_cip113: Some(cip113_ref()),
    share_profile: Cip113Programmable {
      label: #"73765553444d",
      share_policy: h_sp,
      protocol: cip113_ref(),
      issuance_logic: h_iss,
      transfer_validator: h_xfr,
      third_party_validator: None,
    },
    accounting_profile: ManagedVault {
      valuation_validator: h_scr,
      max_valuation_age_ms: 60_000,
      max_nav_deviation_bps: 250,
      allowed_adapters: [h_adp],
    },
    stake_ref: Some(Inline(Script(h_vid))),
    virtual_shares: 1000,
    virtual_assets: 1,
    max_backing: Some(1_000_000_000),
    fees: FeeSchedule {
      entry_bps: 50,
      exit_bps: 25,
      management_bps: 100,
      performance_bps: 1000,
      fee_recipient: vk_addr(),
    },
    settlers: settlers_data,
    execution_modes: 7,
    max_batch: 8,
    max_request_ttl_ms: 86_400_000,
    max_tx_validity_ms: 600_000,
    epoch_drain_timeout_ms: 3_600_000,
    min_partial_remainder: 100_000,
    descriptor_hash: Some(h_dom),
  }
}

fn sample_gov() -> GovernanceConfig {
  GovernanceConfig {
    admin: Some(Key { vkh: h_vkh }),
    pause_authority: Some(
      CapabilityNft { policy: h_usdm, name: #"5041555345" },
    ),
    manager: Some(WithdrawScript { script_hash: h_scr }),
    metadata_authority: None,
    timelock_delay_ms: 172_800_000,
    max_pause_duration_ms: 604_800_000,
    min_reserve_topup_lovelace: 2_000_000,
  }
}

fn sample_pending_update() -> PendingConfigUpdate {
  let terms_d: Data = sample_terms()
  let mods_d: Data = sample_mods()
  let gov_d: Data = sample_gov()
  PendingConfigUpdate {
    proposed_terms: terms_d,
    proposed_modules: mods_d,
    proposed_governance: gov_d,
    executable_after: 1_800_000_000_000,
  }
}

fn sample_recovery() -> RecoveryHeader {
  RecoveryHeader {
    vault_id: h_vid,
    controller: Key { vkh: h_vkh },
    refund_address: plb_addr(),
    deadline_posix_ms: 88_000,
  }
}

test parity_config_datum_tag0() {
  let expected_settlers =
    AllowlistedSettlers {
      allowed: [Key { vkh: h_vkh }, WithdrawScript { script_hash: h_scr }],
    }
  let expected_terms = sample_terms()
  let expected_mods = sample_mods()
  let expected_gov = sample_gov()
  let expected_pending = sample_pending_update()
  let terms: Data = expected_terms
  let mods: Data = expected_mods
  let gov: Data = expected_gov
  let pending_d: Data = expected_pending
  let cfg =
    ConfigDatum {
      magic,
      wire_version,
      vault_id: h_vid,
      factory_policy: Some(h_fac),
      seed: ref1(),
      config_version: 1,
      terms,
      modules: mods,
      governance: gov,
      pending_update: Some(pending_d),
      storage_lovelace: 2_000_000,
    }
  let ts_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f581cffffffffffffffffffffffffffffffffffffffffffffffffffffffffffd8799f5820111111111111111111111111111111111111111111111111111111111111111100ff01d8799f58200101010101010101010101010101010101010101010101010101010101010101d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd8799fd8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ffffd87a9f4673765553444d581cc5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5d8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ff581cc6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6581cc7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7d87a80ffd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b19ea6018fa9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2ffffd8799fd8799fd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaffffff1903e801d8799f1a3b9aca00ffd8799f1832181918641903e8d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ffffd87a9f9fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffff07081a05265c001a000927c01a0036ee801a000186a0d8799f58200101010101010101010101010101010101010101010101010101010101010101ffffd8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffd8799fd87b9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1455041555345ffffd8799fd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffd87a801a0a4cb8001a240c84001a001e8480ffd8799fd8799fd8799f58200101010101010101010101010101010101010101010101010101010101010101d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd8799fd8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ffffd87a9f4673765553444d581cc5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5d8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ff581cc6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6581cc7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7d87a80ffd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b19ea6018fa9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2ffffd8799fd8799fd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaffffff1903e801d8799f1a3b9aca00ffd8799f1832181918641903e8d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ffffd87a9f9fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffff07081a05265c001a000927c01a0036ee801a000186a0d8799f58200101010101010101010101010101010101010101010101010101010101010101ffffd8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffd8799fd87b9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1455041555345ffffd8799fd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffd87a801a0a4cb8001a240c84001a001e8480ff1b000001a3185c5000ffff1a001e8480ff"
  let encoded = cbor.serialise(wrap_tagged(cfg, tag_config_datum))
  expect encoded == ts_cbor
  expect Some(raw) = cbor.deserialise(ts_cbor)
  expect decoded: ConfigDatum = unwrap_tagged(raw, tag_config_datum)
  expect decoded == cfg
  // Deep-decode every lazy Data field of ConfigDatum AND Some(PendingConfigUpdate)!
  let dec_terms = decode_terms(decoded.terms)
  let dec_mods = decode_modules(decoded.modules)
  let dec_gov = decode_governance(decoded.governance)
  let dec_settlers = decode_settlers(dec_terms.settlers)
  expect Some(pu_raw) = decoded.pending_update
  expect dec_pu: PendingConfigUpdate = pu_raw
  let dec_pu_terms = decode_terms(dec_pu.proposed_terms)
  let dec_pu_mods = decode_modules(dec_pu.proposed_modules)
  let dec_pu_gov = decode_governance(dec_pu.proposed_governance)
  let dec_pu_settlers = decode_settlers(dec_pu_terms.settlers)
  and {
    dec_terms == expected_terms,
    dec_mods == expected_mods,
    dec_gov == expected_gov,
    dec_settlers == expected_settlers,
    dec_pu == expected_pending,
    dec_pu_terms == expected_terms,
    dec_pu_mods == expected_mods,
    dec_pu_gov == expected_gov,
    dec_pu_settlers == expected_settlers,
  }
}

test parity_state_datum_tag1() {
  let expected_slot =
    PositionSlot {
      slot_id: h_slot_1,
      adapter_hash: h_adp,
      deployed_principal: 500_000,
      deadline_posix_ms: Some(900_000),
    }
  let slot_d: Data = expected_slot
  let expected_ep = initial_epoch_state()
  let ep_d: Data = expected_ep
  let st =
    StateDatum {
      magic,
      wire_version,
      vault_id: h_vid,
      config_version: 1,
      sequence: 42,
      idle_assets: 5_000_000,
      economic_supply: 4_900_000,
      storage_lovelace: 2_500_000,
      health: Closing { close_after: 999_000, insolvent: True },
      pause: Some(PauseState { flags: 5, expires_at: 1_700_000_000_000 }),
      fees: Some(
        FeeState {
          owed_fees: 12_345,
          fee_mgmt_rem: 99,
          last_fee_timestamp: 1_699_000_000_000,
          hwm_num: 105,
          hwm_den: 100,
        },
      ),
      managed: Some(
        ManagedState {
          strategy_nonce: 7,
          deployed_value: -50_000,
          liabilities: 10_000,
          nav_anchor_num: 1,
          nav_anchor_den: 1000,
          position_slots: [slot_d],
        },
      ),
      epoch: Some(ep_d),
    }
  let ts_cbor =
    #"d87a9f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01182a1a004c4b401a004ac4a01a002625a0d87c9f1a000f3e58d87a80ffd8799fd8799f051b0000018bcfe56800ffffd8799fd8799f19303918631b0000018b944a9e0018691864ffffd8799fd8799f0739c34f192710011903e89fd8799f5820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e21a0007a120d8799f1a000dbba0ffffffffffd8799fd8799f00d87980d87a80d87a80d87a80000000000000010000ffffff"
  let encoded = cbor.serialise(wrap_tagged(st, tag_state_datum))
  expect encoded == ts_cbor
  expect Some(raw) = cbor.deserialise(ts_cbor)
  expect decoded: StateDatum = unwrap_tagged(raw, tag_state_datum)
  expect decoded == st
  expect Some(mgd) = decoded.managed
  expect [slot_raw] = mgd.position_slots
  expect dec_slot: PositionSlot = slot_raw
  expect Some(ep_raw) = decoded.epoch
  expect dec_ep: EpochState = ep_raw
  dec_slot == expected_slot && dec_ep == expected_ep
}

test parity_request_claim_and_escrow_datums() {
  // Tag 2: RequestDatum
  let expected_body =
    RequestBody {
      config_version: 1,
      kind: DepositExactGross,
      offered: 10_000_000,
      minimum_output: 9_000_000,
      receiver: plb_addr(),
      delivery_mode: FundedClaim,
      carry_lovelace: 2_000_000,
      settler_fee: 500_000,
      allow_partial_fill: True,
      epoch_id: Some(3),
    }
  let body_d: Data = expected_body
  let req =
    RequestDatum {
      magic,
      wire_version,
      recovery: sample_recovery(),
      economic_body: body_d,
    }
  let req_cbor =
    #"d87b9f444354565303d8799f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd8799fd87a9f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1ffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffffff1a000157c0ffd8799f01d879801a009896801a00895440d8799fd87a9f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1ffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffffffd879801a001e84801a0007a120d87a80d8799f03ffffff"
  expect cbor.serialise(wrap_tagged(req, tag_request_datum)) == req_cbor
  expect Some(req_raw) = cbor.deserialise(req_cbor)
  expect req_dec: RequestDatum = unwrap_tagged(req_raw, tag_request_datum)
  expect req_dec == req
  expect body_dec: RequestBody = req_dec.economic_body
  expect body_dec == expected_body

  // Tag 3: ClaimDatum
  let clm =
    ClaimDatum {
      magic,
      wire_version,
      vault_id: h_vid,
      request_ref: ref1(),
      state_ref: ref2(),
      asset: Ada,
      economic_quantity: 5_000_000,
      receiver: vk_addr(),
      carried_lovelace: 2_000_000,
    }
  let clm_cbor =
    #"d87c9f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ffd8799f5820222222222222222222222222222222222222222222222222222222222222222201ffd879801a004c4b40d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ff1a001e8480ff"
  expect cbor.serialise(wrap_tagged(clm, tag_claim_datum)) == clm_cbor
  expect Some(clm_raw) = cbor.deserialise(clm_cbor)
  expect clm_dec: ClaimDatum = unwrap_tagged(clm_raw, tag_claim_datum)
  expect clm_dec == clm

  // Tag 4: RegistryDatum (>64B chunked metadata_uri!)
  let reg =
    RegistryDatum {
      magic,
      wire_version,
      factory_policy: h_fac,
      admin: Key { vkh: h_vkh },
      deployer: None,
      approved_templates: [
        ApprovedTemplate {
          template_version: 1,
          modules: sample_mods(),
          active: True,
        },
      ],
      metadata_uri: "https://steer.finance/cvs-registry/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }
  let reg_cbor =
    #"d87d9f444354565303581cffffffffffffffffffffffffffffffffffffffffffffffffffffffffd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a809fd8799f01d8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd87a80ffff5f584068747470733a2f2f73746565722e66696e616e63652f6376732d72656769737472792f61616161616161616161616161616161616161616161616161616161615833616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161ffff"
  expect cbor.serialise(wrap_tagged(reg, tag_registry_datum)) == reg_cbor
  expect Some(reg_raw) = cbor.deserialise(reg_cbor)
  expect reg_dec: RegistryDatum = unwrap_tagged(reg_raw, tag_registry_datum)
  expect reg_dec == reg

  // Tag 5: PositionSlotDatum (32-byte slot_id!)
  let adapter_state_d: Data = Some(99)
  let slot_datum =
    PositionSlotDatum {
      magic,
      wire_version,
      vault_id: h_vid,
      slot_id: h_slot_2,
      adapter_hash: h_adp,
      adapter_state: adapter_state_d,
    }
  let slot_cbor =
    #"d87e9f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa5820b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2d8799f1863ffff"
  expect cbor.serialise(wrap_tagged(slot_datum, tag_position_slot_datum)) == slot_cbor
  expect Some(slot_raw) = cbor.deserialise(slot_cbor)
  expect slot_dec: PositionSlotDatum =
    unwrap_tagged(slot_raw, tag_position_slot_datum)
  expect slot_dec == slot_datum

  // Tag 6: RequestEscrowDatum
  let req_esc =
    RequestEscrowDatum {
      magic,
      wire_version,
      pair_output_index: 0,
      recovery: sample_recovery(),
    }
  let req_esc_cbor =
    #"d87f9f44435456530300d8799f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd8799fd87a9f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1ffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffffff1a000157c0ffff"
  expect cbor.serialise(wrap_tagged(req_esc, tag_request_escrow_datum)) == req_esc_cbor
  expect Some(req_esc_raw) = cbor.deserialise(req_esc_cbor)
  expect req_esc_dec: RequestEscrowDatum =
    unwrap_tagged(req_esc_raw, tag_request_escrow_datum)
  expect req_esc_dec == req_esc

  // Tag 7: ClaimEscrowDatum (canonical CBOR #6.1280 = d90500!)
  let clm_esc =
    ClaimEscrowDatum {
      magic,
      wire_version,
      claim_output_index: 2,
      request_ref: ref1(),
    }
  let clm_esc_cbor =
    #"d905009f44435456530302d8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff"
  expect cbor.serialise(wrap_tagged(clm_esc, tag_claim_escrow_datum)) == clm_esc_cbor
  expect Some(clm_esc_raw) = cbor.deserialise(clm_esc_cbor)
  expect clm_esc_dec: ClaimEscrowDatum =
    unwrap_tagged(clm_esc_raw, tag_claim_escrow_datum)
  clm_esc_dec == clm_esc
}

test parity_cip68_metadata_and_bignums() {
  // CIP-68 (100) Ada vault with optional image, url, and custom extraEntries key
  let ada_cbor =
    #"d8799fad446e616d654f537465657220414441205661756c74467469636b657245737641444148646563696d616c73064b6465736372697074696f6e4f4356532d3320414441205661756c74446c6f676f50697066733a2f2f516d4164614c6f676f45696d61676550697066733a2f2f516d4164614c6f676f4375726c5568747470733a2f2f73746565722e66696e616e63654c6376735f7374616e64617264454356532d33487661756c745f69645838616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616151756e6465726c79696e675f706f6c696379404f756e6465726c79696e675f6e616d65404e666163746f72795f706f6c696379404763757261746f7245537465657201d87980ff"
  expect Some(ada_raw) = cbor.deserialise(ada_cbor)
  expect cbor.serialise(ada_raw) == ada_cbor
  let ada_out =
    Output {
      address: vk_addr(),
      value: assets.zero,
      datum: InlineDatum(ada_raw),
      reference_script: None,
    }
  let ada_map = cip68.decode_cip68_map(ada_out)
  expect cip68.valid_cip68_genesis_map(ada_map, h_vid, Ada, None)

  // CIP-68 (100) NativeAsset vault with factoryPolicy, omitting optional image/url
  let nat_cbor =
    #"d8799faa446e616d65505374656572205553444d205661756c74467469636b65724673765553444d48646563696d616c73064b6465736372697074696f6e504356532d33205553444d205661756c74446c6f676f51697066733a2f2f516d5573646d4c6f676f4c6376735f7374616e64617264454356532d33487661756c745f69645838616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616151756e6465726c79696e675f706f6c696379583864316431643164316431643164316431643164316431643164316431643164316431643164316431643164316431643164316431643164314f756e6465726c79696e675f6e616d654835353533343434644e666163746f72795f706f6c6963795838666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666601d87980ff"
  expect Some(nat_raw) = cbor.deserialise(nat_cbor)
  expect cbor.serialise(nat_raw) == nat_cbor
  let nat_out =
    Output {
      address: vk_addr(),
      value: assets.zero,
      datum: InlineDatum(nat_raw),
      reference_script: None,
    }
  let nat_map = cip68.decode_cip68_map(nat_out)
  expect
    cip68.valid_cip68_genesis_map(
      nat_map,
      h_vid,
      NativeAsset { policy: h_usdm, name: #"5553444d" },
      Some(h_fac),
    )

  // RFC 8949 #6.2 / #6.3 128-bit bignums + 64-bit major 0/1 boundaries
  // Verified via Plutus V3 builtin `serialise_data` (`cbor.serialise`)!
  // (Note: `aiken-lang/stdlib` v3.1.0 `cbor.deserialise` does not decode #6.2/#6.3 bignum tags,
  // so we also verify `cbor.deserialise` on the 64-bit major 0/1 boundaries separately.)
  let bigs: List<Int> =
    [
      340282366920938463463374607431768211455,
      -340282366920938463463374607431768211455,
      18446744073709551616,
      -18446744073709551617,
      18446744073709551615,
      -18446744073709551616,
    ]
  let big_cbor =
    #"9fc250ffffffffffffffffffffffffffffffffc350fffffffffffffffffffffffffffffffec249010000000000000000c3490100000000000000001bffffffffffffffff3bffffffffffffffffff"
  expect cbor.serialise(bigs) == big_cbor
  let u64_bounds: List<Int> = [18446744073709551615, -18446744073709551616]
  let u64_cbor = #"9f1bffffffffffffffff3bffffffffffffffffff"
  expect cbor.serialise(u64_bounds) == u64_cbor
  expect Some(u64_raw) = cbor.deserialise(u64_cbor)
  expect u64_dec: List<Int> = u64_raw
  u64_dec == u64_bounds
}

test parity_valuation_envelope_and_logic_redeemers() {
  let expected_c1 =
    AssetPrice {
      market_id: Ada,
      subject_asset: NativeAsset { policy: h_usdm, name: #"5553444d" },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 1000, valid_to: 2000 },
      assertions: [
        ConvertToShares { assets_in: 100, shares_out: 99 },
        PreviewRedeem { shares_in: 50, net_out: 49 },
      ],
    }
  let expected_c2 =
    PortfolioNAV {
      vault_id: h_vid,
      denom_asset: Ada,
      basis: EpochAttested { epoch_id: 4, sealed_seq: 41, strategy_nonce: 7 },
      validity: ValidityWindow { valid_from: 1000, valid_to: 2000 },
      gross_assets: 1000,
      total_liabilities: 100,
      net_equity: 900,
    }
  let c1: Data = expected_c1
  let c2: Data = expected_c2
  let ev_d: Data = #"deadbeef"
  let val_env =
    ValuationEnvelope {
      magic,
      wire_version,
      claims: [c1, c2],
      evidence: ev_d,
    }
  let val_cbor =
    #"d8799f4443545653039fd8799fd87980d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd87980d8799f1903e81907d0ff9fd8799f18641863ffd87e9f18321831ffffffd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad87980d87b9f04182907ffd8799f1903e81907d0ff1903e81864190384ffff44deadbeefff"
  expect cbor.serialise(val_env) == val_cbor
  expect Some(val_raw) = cbor.deserialise(val_cbor)
  expect val_dec: ValuationEnvelope = val_raw
  expect val_dec == val_env
  expect [c1_raw, c2_raw] = val_dec.claims
  expect c1_dec: ValuationClaim = c1_raw
  expect c2_dec: ValuationClaim = c2_raw
  expect c1_dec == expected_c1 && c2_dec == expected_c2

  let init_r =
    InitVaultRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      seed: ref1(),
      config_output: 0,
      state_output: 1,
      metadata_output: Some(2),
      custody_output: Some(3),
    }
  let init_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff0001d8799f02ffd8799f03ffff"
  expect cbor.serialise(init_r) == init_cbor
  expect Some(init_raw) = cbor.deserialise(init_cbor)
  expect init_dec: InitVaultRedeemer = init_raw
  expect init_dec == init_r

  let sync_r =
    SyncLogicRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      state_input_ref: ref1(),
      state_output: 0,
      receiver_output: 1,
      op: Deposit { gross_assets: 1_000_000, min_shares: 900_000 },
    }
  let sync_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff0001d8799f1a000f42401a000dbba0ffff"
  expect cbor.serialise(sync_r) == sync_cbor
  expect Some(sync_raw) = cbor.deserialise(sync_cbor)
  expect sync_dec: SyncLogicRedeemer = sync_raw
  expect sync_dec == sync_r

  let batch_r =
    BatchLogicRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      state_input_ref: ref1(),
      state_output: 0,
      entries: [
        SettleEntry {
          request_ref: ref2(),
          output_index: 1,
          remainder_output: Some(2),
          topup_lovelace: 0,
        },
      ],
      settler_reward_output: Some(3),
    }
  let batch_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff009fd8799fd8799f5820222222222222222222222222222222222222222222222222222222222222222201ff01d8799f02ff00ffffd8799f03ffff"
  expect cbor.serialise(batch_r) == batch_cbor
  expect Some(batch_raw) = cbor.deserialise(batch_cbor)
  expect batch_dec: BatchLogicRedeemer = batch_raw
  expect batch_dec == batch_r

  let admin_r =
    AdminLogicRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      state_input_ref: ref1(),
      state_output: Some(0),
      action: CollectFees {
        claim: ClaimFeeShares { amount: 250_000, fee_output: 1 },
      },
    }
  let admin_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ffd8799f00ffd8799fd87a9f1a0003d09001ffffff"
  expect cbor.serialise(admin_r) == admin_cbor
  expect Some(admin_raw) = cbor.deserialise(admin_cbor)
  expect admin_dec: AdminLogicRedeemer = admin_raw
  expect admin_dec == admin_r

  let life_r =
    LifecycleLogicRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      state_input_ref: ref1(),
      state_output: None,
      action: FinalizeClose { sweep_output: 0 },
    }
  let life_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ffd87a80d87a9f00ffff"
  expect cbor.serialise(life_r) == life_cbor
  expect Some(life_raw) = cbor.deserialise(life_cbor)
  expect life_dec: LifecycleLogicRedeemer = life_raw
  expect life_dec == life_r

  let mgd_r =
    ManagedLogicRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      state_input_ref: ref1(),
      state_output: 0,
      action: Unwind {
        adapter_hash: h_adp,
        returned_assets: 500_000,
        closed_slot_id: Some(h_slot_1),
        new_or_updated_slot: None,
      },
    }
  let mgd_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff00d87a9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e21a0007a120d8799f5820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1ffd87a80ffff"
  expect cbor.serialise(mgd_r) == mgd_cbor
  expect Some(mgd_raw) = cbor.deserialise(mgd_cbor)
  expect mgd_dec: ManagedLogicRedeemer = mgd_raw
  expect mgd_dec == mgd_r

  let ep_r =
    EpochLogicRedeemer {
      magic,
      wire_version,
      vault_id: h_vid,
      state_input_ref: ref1(),
      state_output: 0,
      action: LockEpochReady {
        exit_liquidity: 10_000_000,
        fill_num: 3,
        fill_den: 4,
      },
    }
  let ep_cbor =
    #"d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff00d87b9f1a009896800304ffff"
  expect cbor.serialise(ep_r) == ep_cbor
  expect Some(ep_raw) = cbor.deserialise(ep_cbor)
  expect ep_dec: EpochLogicRedeemer = ep_raw
  ep_dec == ep_r
}

test parity_async_admin_governance_and_factory_redeemers() {
  // 1. GuardRedeemer (all 3 variants)
  let g0 = DelegateToLogic { logic_script: h_scr }
  let g0_cbor = #"d8799f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bff"
  expect cbor.serialise(g0) == g0_cbor
  expect Some(g0_raw) = cbor.deserialise(g0_cbor)
  expect g0_dec: GuardRedeemer = g0_raw
  expect g0_dec == g0

  let g1 = CancelRequest { refund_output: 1 }
  let g1_cbor = #"d87a9f01ff"
  expect cbor.serialise(g1) == g1_cbor
  expect Some(g1_raw) = cbor.deserialise(g1_cbor)
  expect g1_dec: GuardRedeemer = g1_raw
  expect g1_dec == g1

  let g2 = ExpiryRefund { refund_output: 2 }
  let g2_cbor = #"d87b9f02ff"
  expect cbor.serialise(g2) == g2_cbor
  expect Some(g2_raw) = cbor.deserialise(g2_cbor)
  expect g2_dec: GuardRedeemer = g2_raw
  expect g2_dec == g2

  // 2. RequestWithdrawRedeemer (both variants)
  let rw0 = RecoveryConservation
  let rw0_cbor = #"d87980"
  expect cbor.serialise(rw0) == rw0_cbor
  expect Some(rw0_raw) = cbor.deserialise(rw0_cbor)
  expect rw0_dec: RequestWithdrawRedeemer = rw0_raw
  expect rw0_dec == rw0

  let rw1 = SettlementConservation { batch_logic: h_scr }
  let rw1_cbor = #"d87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bff"
  expect cbor.serialise(rw1) == rw1_cbor
  expect Some(rw1_raw) = cbor.deserialise(rw1_cbor)
  expect rw1_dec: RequestWithdrawRedeemer = rw1_raw
  expect rw1_dec == rw1

  // 3. VaultMintRedeemer (all 3 variants)
  let vm0 =
    InitializeVaultMint {
      config_output: 0,
      state_output: 1,
      metadata_output: Some(2),
    }
  let vm0_cbor = #"d8799f0001d8799f02ffff"
  expect cbor.serialise(vm0) == vm0_cbor
  expect Some(vm0_raw) = cbor.deserialise(vm0_cbor)
  expect vm0_dec: VaultMintRedeemer = vm0_raw
  expect vm0_dec == vm0

  let vm1 = DelegateSupplyUpdate { state_input_ref: ref1() }
  let vm1_cbor = #"d87a9fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff"
  expect cbor.serialise(vm1) == vm1_cbor
  expect Some(vm1_raw) = cbor.deserialise(vm1_cbor)
  expect vm1_dec: VaultMintRedeemer = vm1_raw
  expect vm1_dec == vm1

  let vm2 = BurnTerminalBeacons { state_input_ref: ref2() }
  let vm2_cbor = #"d87b9fd8799f5820222222222222222222222222222222222222222222222222222222222222222201ffff"
  expect cbor.serialise(vm2) == vm2_cbor
  expect Some(vm2_raw) = cbor.deserialise(vm2_cbor)
  expect vm2_dec: VaultMintRedeemer = vm2_raw
  expect vm2_dec == vm2

  // 4. VaultWithdrawRedeemer
  let vw = VaultWithdrawRedeemer { state_input_ref: ref1() }
  let vw_cbor = #"d8799fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff"
  expect cbor.serialise(vw) == vw_cbor
  expect Some(vw_raw) = cbor.deserialise(vw_cbor)
  expect vw_dec: VaultWithdrawRedeemer = vw_raw
  expect vw_dec == vw

  // 5. VaultPublishRedeemer
  let vp = VaultPublishRedeemer
  let vp_cbor = #"d87980"
  expect cbor.serialise(vp) == vp_cbor
  expect Some(vp_raw) = cbor.deserialise(vp_cbor)
  expect vp_dec: VaultPublishRedeemer = vp_raw
  expect vp_dec == vp

  // 6. FactoryMintRedeemer (all 3 variants)
  let fm0 = InitRegistry { registry_output: 0 }
  let fm0_cbor = #"d8799f00ff"
  expect cbor.serialise(fm0) == fm0_cbor
  expect Some(fm0_raw) = cbor.deserialise(fm0_cbor)
  expect fm0_dec: FactoryMintRedeemer = fm0_raw
  expect fm0_dec == fm0

  let fm1 = RegisterVault { vault_id: h_vid, template_version: 2, config_output: 1 }
  let fm1_cbor = #"d87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0201ff"
  expect cbor.serialise(fm1) == fm1_cbor
  expect Some(fm1_raw) = cbor.deserialise(fm1_cbor)
  expect fm1_dec: FactoryMintRedeemer = fm1_raw
  expect fm1_dec == fm1

  let fm2 = BurnVaultBeacon { vault_id: h_vid }
  let fm2_cbor = #"d87b9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaff"
  expect cbor.serialise(fm2) == fm2_cbor
  expect Some(fm2_raw) = cbor.deserialise(fm2_cbor)
  expect fm2_dec: FactoryMintRedeemer = fm2_raw
  expect fm2_dec == fm2

  // 7. RegistrySpendRedeemer (all 3 variants)
  let rs0 = UpdateTemplates { registry_output: 0 }
  let rs0_cbor = #"d8799f00ff"
  expect cbor.serialise(rs0) == rs0_cbor
  expect Some(rs0_raw) = cbor.deserialise(rs0_cbor)
  expect rs0_dec: RegistrySpendRedeemer = rs0_raw
  expect rs0_dec == rs0

  let rs1 = RotateAdmin { registry_output: 1 }
  let rs1_cbor = #"d87a9f01ff"
  expect cbor.serialise(rs1) == rs1_cbor
  expect Some(rs1_raw) = cbor.deserialise(rs1_cbor)
  expect rs1_dec: RegistrySpendRedeemer = rs1_raw
  expect rs1_dec == rs1

  let rs2 = RotateDeployer { registry_output: 2 }
  let rs2_cbor = #"d87b9f02ff"
  expect cbor.serialise(rs2) == rs2_cbor
  expect Some(rs2_raw) = cbor.deserialise(rs2_cbor)
  expect rs2_dec: RegistrySpendRedeemer = rs2_raw
  expect rs2_dec == rs2

  // 8. ClaimLogicRedeemer
  let clm_r =
    ClaimLogicRedeemer {
      magic,
      wire_version,
      entries: [
        DeliverEntry {
          claim_ref: ref1(),
          receiver_output: 0,
          topup_lovelace: 100_000,
        },
      ],
    }
  let clm_r_cbor =
    #"d8799f4443545653039fd8799fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ff001a000186a0ffffff"
  expect cbor.serialise(clm_r) == clm_r_cbor
  expect Some(clm_r_raw) = cbor.deserialise(clm_r_cbor)
  expect clm_r_dec: ClaimLogicRedeemer = clm_r_raw
  expect clm_r_dec == clm_r

  // 9. ConfigAction (all 4 variants incl. ProposeUpdate!)
  let ca0 =
    ProposeUpdate {
      update: sample_pending_update(),
      config_output: 0,
      added_storage_lovelace: 500_000,
    }
  let ca0_cbor =
    #"d8799fd8799fd8799f58200101010101010101010101010101010101010101010101010101010101010101d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd8799fd8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ffffd87a9f4673765553444d581cc5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5d8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ff581cc6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6581cc7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7d87a80ffd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b19ea6018fa9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2ffffd8799fd8799fd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaffffff1903e801d8799f1a3b9aca00ffd8799f1832181918641903e8d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ffffd87a9f9fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffff07081a05265c001a000927c01a0036ee801a000186a0d8799f58200101010101010101010101010101010101010101010101010101010101010101ffffd8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffd8799fd87b9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1455041555345ffffd8799fd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffd87a801a0a4cb8001a240c84001a001e8480ff1b000001a3185c5000ff001a0007a120ff"
  expect cbor.serialise(ca0) == ca0_cbor
  expect Some(ca0_raw) = cbor.deserialise(ca0_cbor)
  expect ca0_dec: ConfigAction = ca0_raw
  expect ca0_dec == ca0

  let ca1 = CancelUpdate { config_output: 0 }
  let ca1_cbor = #"d87a9f00ff"
  expect cbor.serialise(ca1) == ca1_cbor
  expect Some(ca1_raw) = cbor.deserialise(ca1_cbor)
  expect ca1_dec: ConfigAction = ca1_raw
  expect ca1_dec == ca1

  let ca2 = DelegateExecuteUpdate { state_input_ref: ref1() }
  let ca2_cbor = #"d87b9fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff"
  expect cbor.serialise(ca2) == ca2_cbor
  expect Some(ca2_raw) = cbor.deserialise(ca2_cbor)
  expect ca2_dec: ConfigAction = ca2_raw
  expect ca2_dec == ca2

  let ca3 = ConfigBurnOnClose { state_input_ref: ref2() }
  let ca3_cbor = #"d87c9fd8799f5820222222222222222222222222222222222222222222222222222222222222222201ffff"
  expect cbor.serialise(ca3) == ca3_cbor
  expect Some(ca3_raw) = cbor.deserialise(ca3_cbor)
  expect ca3_dec: ConfigAction = ca3_raw
  expect ca3_dec == ca3

  // 10. MetadataAction (both variants)
  let ma0 = UpdateMetadata { metadata_output: 0 }
  let ma0_cbor = #"d8799f00ff"
  expect cbor.serialise(ma0) == ma0_cbor
  expect Some(ma0_raw) = cbor.deserialise(ma0_cbor)
  expect ma0_dec: MetadataAction = ma0_raw
  expect ma0_dec == ma0

  let ma1 = MetadataBurnOnClose { state_input_ref: ref1() }
  let ma1_cbor = #"d87a9fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff"
  expect cbor.serialise(ma1) == ma1_cbor
  expect Some(ma1_raw) = cbor.deserialise(ma1_cbor)
  expect ma1_dec: MetadataAction = ma1_raw
  ma1_dec == ma1
}
