/// Comprehensive positive & adversarial tests for `pull_oracle_valuation` and `cvs_vault_pricer`:
/// - `lib/cvs/oracle_preimage.ak` (network domain, asset preimage, u64/u128/s128, Mode 2 & Mode 3 digests)
/// - `validators/pull_oracle_valuation.ak` (RFC 8032 Ed25519 1-of-1, 2-of-3, multi-claim, Mode 2 & Mode 3,
///   bad sig, duplicate/unsorted signer indices, wrong network_domain, missing/dual CONFIG beacon, OnChainSnapshot, publish)
/// - `validators/cvs_vault_pricer.ak` (AssetPrice across Healthy+accrual, Impaired, Insolvent, Closing waiver &
///   solvent post-close dust burn, duplicate assertion key, 1-tx Mode 1 Vault-of-Vaults PortfolioNAV, managed child circuit-breaker/TTL/window
///   propagation, stray token rejection, self-cycle rejection, publish)

use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{PolicyId, Value}
use cardano/certificate.{DelegateCredential, RegisterCredential, UnregisterCredential}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction, Withdraw}
use cvs/constants
use cvs/oracle_preimage
use cvs/types.{
  AccountingProfile, Ada, Asset, AssetPrice, Cip113Programmable,
  Cip113ProtocolRef, Cip68Default, Closing, ConfigDatum, ConvertToAssets,
  ConvertToShares, DirectCustody, EpochAttested, FeeSchedule, FeeState,
  GovernanceConfig, HealthState, Healthy, Impaired, Insolvent, Key,
  ManagedState, ManagedVault, ModuleSet, NativeAsset, OnChainSnapshot,
  OpenAnySettler, PortfolioNAV, PreviewDeposit, PreviewMint, PreviewRedeem,
  PreviewWithdraw, ShareTokenProfile, StateDatum, StrategyNonceExternal,
  ValuationEnvelope, ValidityWindow, VaultTerms, tag_state_datum, wrap_tagged,
}
use cvs_vault_pricer
use pull_oracle_valuation.{SignerSig}

// ----------------------------------------------------------------------------
// Deterministic Test Fixtures & RFC 8032 Verified Ed25519 Committee Keys
// ----------------------------------------------------------------------------

const h_vault_a: PolicyId =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const h_vault_b: PolicyId =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const h_vault_c: PolicyId =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const h_pl_base: ByteArray =
  #"c1130000000000000000000000000000000000000000000000000001"

const h_share_pol: PolicyId =
  #"c1130000000000000000000000000000000000000000000000000005"

const h_usdm: PolicyId =
  #"d1130000000000000000000000000000000000000000000000000001"

const h_stray: PolicyId =
  #"dead0000000000000000000000000000000000000000000000000001"

const h_state_guard: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

const h_req_guard: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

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

const h_oracle: ByteArray =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const h_pricer: ByteArray =
  #"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"

const vkh_admin: ByteArray =
  #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

const pk_0: ByteArray =
  #"d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"

const pk_1: ByteArray =
  #"3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"

const pk_2: ByteArray =
  #"fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025"

const dom_mainnet: ByteArray =
  #"320d4745fbc7ae76be1bfc8fd8df888d4a475ce6ef0418e4b4074ae13d30f58e"

const dom_preprod: ByteArray =
  #"5ff3cd57f6c6d769e8af4254513be4bea954e9280ed27a22f2b150e013ad3553"

const d_m2_a: ByteArray =
  #"676a29bb261a2a203646722bf8e063f848ae6d059ef0fe18a4754364e717d26a"

const sig_m2_a_0: ByteArray =
  #"cb14fabbe07f2026bf674a3382baa3841450734fdeb10db90ca12cb505b7081150f8cf868a1978d31fc0251aa60eadf3d459b3a2f6322b315e6e8141a5358001"

const sig_m2_a_2: ByteArray =
  #"bc412aec9a1c03d070b4db8f1277beecce45894a752afa3018c4a243668cb7c4546094b4add9601c856a6d247c637418bebf180bbe259d21be82194a50424605"

const sig_m2_a_bad: ByteArray =
  #"cb14fabbe07f2026bf674a3382baa3841450734fdeb10db90ca12cb505b7081150f8cf868a1978d31fc0251aa60eadf3d459b3a2f6322b315e6e8141a5358000"

const sig_m2_a_preprod_0: ByteArray =
  #"cb2521345fd1705b25e5449c645ceba3326ce989a5e1d7cabc2d0ecf6b0c7a99309405d3c46e46940677aaa60062017d8f87382d677c47e69bbe735b6a50d200"

const d_m3_b: ByteArray =
  #"04489be6a80306aeb6c2638cf11cf94de516d0a7fc450106b4d17b4e2eacb379"

const sig_m3_b_1: ByteArray =
  #"03aadc1b849926663ebf5569b8933be14b33eaeb9150274790d25cb55ebe682fc65950403a2f1464057bbec9d2c56f1d9f7bcd86ef6292b1c599238c17f43f02"

const sig_m3_b_2: ByteArray =
  #"1d8f7edaf2df797c74191da072617bd7ebc4eb8b2474a05b8090f8b0e06a840ed316e9d24b828eca70ac98f05090822514599b65b88103dab28397a7f9ed1e03"

const share_label: ByteArray = "svADA"

fn ref_out(b: ByteArray, idx: Int) -> OutputReference {
  OutputReference {
    transaction_id: bytearray.concat(b, #"00000000000000000000000000000000000000000000000000000000000000"),
    output_index: idx,
  }
}

fn sc_addr(h: ByteArray) -> Address {
  Address { payment_credential: Script(h), stake_credential: None }
}

fn vk_addr(vkh: ByteArray) -> Address {
  Address { payment_credential: VerificationKey(vkh), stake_credential: None }
}

fn ft_name() -> ByteArray {
  bytearray.concat(constants.cip67_ft_prefix, share_label)
}

fn finite_range(lo: Int, hi: Int) -> interval.Interval {
  interval.Interval {
    lower_bound: interval.IntervalBound { bound_type: interval.Finite(lo), is_inclusive: True },
    upper_bound: interval.IntervalBound { bound_type: interval.Finite(hi), is_inclusive: False },
  }
}

fn mk_config_input_with_sp(
  out_ref: OutputReference,
  vault_id: PolicyId,
  network_domain: ByteArray,
  underlying: Asset,
  share_profile: ShareTokenProfile,
  accounting: AccountingProfile,
  vs: Int,
  va: Int,
  fees: FeeSchedule,
  with_beacon: Bool,
) -> Input {
  let mods: Data =
    ModuleSet {
      state_guard: h_state_guard,
      request_guard: h_req_guard,
      claim_script: None,
      config_guard: h_config_guard,
      metadata_guard: h_meta_guard,
      lifecycle_logic: h_lifecycle,
      admin_logic: h_admin,
      sync_logic: Some(h_sync),
      batch_logic: None,
      managed_logic: None,
      epoch_logic: None,
    }
  let settlers_d: Data = OpenAnySettler
  let terms: Data =
    VaultTerms {
      network_domain,
      underlying,
      underlying_cip113: None,
      share_profile,
      accounting_profile: accounting,
      stake_ref: None,
      virtual_shares: vs,
      virtual_assets: va,
      max_backing: None,
      fees,
      settlers: settlers_d,
      execution_modes: 3,
      max_batch: 8,
      max_request_ttl_ms: 86_400_000,
      max_tx_validity_ms: 600_000,
      epoch_drain_timeout_ms: 86_400_000,
      min_partial_remainder: 0,
      descriptor_hash: None,
    }
  let gov: Data =
    GovernanceConfig {
      admin: Some(Key { vkh: vkh_admin }),
      pause_authority: None,
      manager: Some(Key { vkh: vkh_admin }),
      metadata_authority: None,
      timelock_delay_ms: 86_400_000,
      max_pause_duration_ms: 0,
      min_reserve_topup_lovelace: 2_000_000,
    }
  let cfg_d: Data =
    ConfigDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id,
      factory_policy: None,
      seed: ref_out(#"00", 0),
      config_version: 1,
      terms,
      modules: mods,
      governance: gov,
      pending_update: None,
      storage_lovelace: 2_000_000,
    }
  let val =
    if with_beacon {
      assets.from_lovelace(2_000_000) |> assets.add(vault_id, constants.token_config, 1)
    } else {
      assets.from_lovelace(2_000_000)
    }
  Input {
    output_reference: out_ref,
    output: Output {
      address: sc_addr(h_config_guard),
      value: val,
      datum: InlineDatum(cfg_d),
      reference_script: None,
    },
  }
}

fn mk_config_input(
  out_ref: OutputReference,
  vault_id: PolicyId,
  network_domain: ByteArray,
  underlying: Asset,
  accounting: AccountingProfile,
  vs: Int,
  va: Int,
  fees: FeeSchedule,
  with_beacon: Bool,
) -> Input {
  mk_config_input_with_sp(
    out_ref,
    vault_id,
    network_domain,
    underlying,
    Cip68Default { label: share_label },
    accounting,
    vs,
    va,
    fees,
    with_beacon,
  )
}

fn mk_state_input(
  out_ref: OutputReference,
  vault_id: PolicyId,
  idle: Int,
  supply: Int,
  health: HealthState,
  fees: Option<FeeState>,
  managed: Option<ManagedState>,
  extra_val: Value,
) -> Input {
  let st_d: Data =
    StateDatum {
      magic: constants.magic,
      wire_version: constants.wire_version,
      vault_id,
      config_version: 1,
      sequence: 1,
      idle_assets: idle,
      economic_supply: supply,
      storage_lovelace: 2_000_000,
      health,
      pause: None,
      fees,
      managed,
      epoch: None,
    }
  let val =
    assets.from_lovelace(2_000_000 + idle)
      |> assets.add(vault_id, constants.token_state, 1)
      |> assets.merge(extra_val)
  Input {
    output_reference: out_ref,
    output: Output {
      address: sc_addr(h_state_guard),
      value: val,
      datum: InlineDatum(wrap_tagged(st_d, tag_state_datum)),
      reference_script: None,
    },
  }
}

fn fee_sched(en: Int, ex: Int, mg: Int, pf: Int) -> FeeSchedule {
  FeeSchedule {
    entry_bps: en,
    exit_bps: ex,
    management_bps: mg,
    performance_bps: pf,
    fee_recipient: vk_addr(vkh_admin),
  }
}

fn mode2_claim_a() -> Data {
  let c: Data =
    PortfolioNAV {
      vault_id: h_vault_a,
      denom_asset: Ada,
      basis: StrategyNonceExternal { strategy_nonce: 7 },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 61_000 },
      gross_assets: 2_500_000,
      total_liabilities: 500_000,
      net_equity: 2_000_000,
    }
  c
}

fn mode3_claim_b() -> Data {
  let c: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: NativeAsset { policy: h_usdm, name: "USDM" },
      basis: EpochAttested { epoch_id: 4, sealed_seq: 12, strategy_nonce: 9 },
      validity: ValidityWindow { valid_from: 2_000, valid_to: 62_000 },
      gross_assets: 300_000,
      total_liabilities: 500_000,
      net_equity: -200_000,
    }
  c
}

fn one_void_ev() -> Data {
  let v: Data = Void
  let xs: List<Data> = [v]
  let d: Data = xs
  d
}

fn sigs_ev(xss: List<List<SignerSig>>) -> Data {
  let d: Data = xss
  d
}

fn vov_ev(children: List<ByteArray>) -> Data {
  let ch_d: Data = children
  let xs: List<Data> = [ch_d]
  let d: Data = xs
  d
}

// ----------------------------------------------------------------------------
// 1. `oracle_preimage` Unit Tests
// ----------------------------------------------------------------------------

test oracle_preimage_network_domain_and_digests() {
  and {
    oracle_preimage.compute_network_domain(764_824_073) == dom_mainnet,
    oracle_preimage.compute_network_domain(1) == dom_preprod,
    oracle_preimage.encode_asset_preimage(Ada) == #"00",
    bytearray.length(oracle_preimage.encode_asset_preimage(NativeAsset { policy: h_usdm, name: "USDM" })) == 34,
    bytearray.take(oracle_preimage.encode_s128be(0), 1) == #"00",
    bytearray.take(oracle_preimage.encode_s128be(-200_000), 1) == #"01",
    oracle_preimage.hash_mode2_nav_claim(dom_mainnet, h_vault_a, Ada, 7, 1_000, 61_000, 2_500_000, 500_000, 2_000_000) == d_m2_a,
    oracle_preimage.hash_mode3_nav_claim(dom_mainnet, h_vault_b, NativeAsset { policy: h_usdm, name: "USDM" }, 4, 12, 9, 2_000, 62_000, 300_000, 500_000, -200_000) == d_m3_b,
  }
}

// ----------------------------------------------------------------------------
// 2. `pull_oracle_valuation` Tests (Mode 2 & Mode 3, Real Ed25519)
// ----------------------------------------------------------------------------

test pull_oracle_mode2_1_of_1_succeeds() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(1, [pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_mode2_2_of_3_config_in_inputs_succeeds() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_0 }, SignerSig { signer_index: 2, signature: sig_m2_a_2 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(2, [pk_0, pk_1, pk_2], env, Script(h_oracle), tx)
}

test pull_oracle_mode3_negative_equity_2_of_3_succeeds() {
  let cfg_b = mk_config_input(ref_out(#"02", 0), h_vault_b, dom_mainnet, NativeAsset { policy: h_usdm, name: "USDM" }, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 1, signature: sig_m3_b_1 }, SignerSig { signer_index: 2, signature: sig_m3_b_2 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode3_claim_b()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_b] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(2, [pk_0, pk_1, pk_2], env, Script(h_oracle), tx)
}

test pull_oracle_multi_claim_mode2_and_mode3_succeeds() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let cfg_b = mk_config_input(ref_out(#"02", 0), h_vault_b, dom_mainnet, NativeAsset { policy: h_usdm, name: "USDM" }, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d =
    sigs_ev(
      [
        [SignerSig { signer_index: 0, signature: sig_m2_a_0 }, SignerSig { signer_index: 2, signature: sig_m2_a_2 }],
        [SignerSig { signer_index: 1, signature: sig_m3_b_1 }, SignerSig { signer_index: 2, signature: sig_m3_b_2 }],
      ],
    )
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a(), mode3_claim_b()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, cfg_b] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(2, [pk_0, pk_1, pk_2], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_bad_signature() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_bad }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(1, [pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_duplicate_signer_index() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_0 }, SignerSig { signer_index: 0, signature: sig_m2_a_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(2, [pk_0, pk_1, pk_2], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_unsorted_signer_indices() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 2, signature: sig_m2_a_2 }, SignerSig { signer_index: 0, signature: sig_m2_a_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(2, [pk_0, pk_1, pk_2], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_wrong_network_domain() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_preprod_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(1, [pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_missing_config_beacon() fail {
  let fake_cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_preprod, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), False)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_preprod_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [fake_cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(1, [pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_config_in_both_inputs_and_refs() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, inputs: [cfg_a], reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(1, [pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_onchain_snapshot() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let snap_claim: Data =
    PortfolioNAV {
      vault_id: h_vault_a,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: ref_out(#"10", 0) },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 61_000 },
      gross_assets: 2_000_000,
      total_liabilities: 0,
      net_equity: 2_000_000,
    }
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [snap_claim], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(1, [pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_duplicate_committee_pk() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ev_d = sigs_ev([[SignerSig { signer_index: 0, signature: sig_m2_a_0 }, SignerSig { signer_index: 1, signature: sig_m2_a_0 }]])
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [mode2_claim_a()], evidence: ev_d }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a] }
  pull_oracle_valuation.pull_oracle_valuation.withdraw(2, [pk_0, pk_0], env, Script(h_oracle), tx)
}

test pull_oracle_rejects_publish() {
  let reg = RegisterCredential { credential: Script(h_oracle), deposit: Never }
  let unreg = UnregisterCredential { credential: Script(h_oracle), refund: Never }
  let deleg = DelegateCredential {
    credential: Script(h_oracle),
    delegate: certificate.DelegateBlockProduction { stake_pool: h_state_guard },
  }
  and {
    !pull_oracle_valuation.pull_oracle_valuation.publish(1, [pk_0], Void, reg, transaction.placeholder),
    !pull_oracle_valuation.pull_oracle_valuation.publish(1, [pk_0], Void, unreg, transaction.placeholder),
    !pull_oracle_valuation.pull_oracle_valuation.publish(1, [pk_0], Void, deleg, transaction.placeholder),
  }
}

// ----------------------------------------------------------------------------
// 3. `cvs_vault_pricer` Tests (AssetPrice 4 Health States + Mode 1 Vault-of-Vaults)
// ----------------------------------------------------------------------------

test pricer_asset_price_healthy_with_fee_accrual_all_6_assertions() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(50, 100, 200, 1_000), True)
  let fs = FeeState { owed_fees: 50_000, fee_mgmt_rem: 0, last_fee_timestamp: 0, hwm_num: 1_500_001, hwm_den: 1_000_001 }
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Healthy, Some(fs), None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 3_155_760_000, valid_to: 3_155_765_000 },
      assertions: [
        ConvertToShares { assets_in: 100_000, shares_out: 52_590 },
        ConvertToAssets { shares_in: 100_000, assets_out: 190_148 },
        PreviewDeposit { gross_in: 100_000, shares_out: 52_328 },
        PreviewMint { shares_out: 50_000, gross_in: 95_551 },
        PreviewWithdraw { net_out: 100_000, shares_in: 53_117 },
        PreviewRedeem { shares_in: 100_000, net_out: 188_265 },
      ],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(3_155_760_000, 3_155_761_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_impaired_allows_exits_skips_accrual() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(50, 100, 200, 1_000), True)
  let fs = FeeState { owed_fees: 50_000, fee_mgmt_rem: 0, last_fee_timestamp: 0, hwm_num: 1_500_001, hwm_den: 1_000_001 }
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Impaired, Some(fs), None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 3_155_760_000, valid_to: 3_155_765_000 },
      assertions: [
        ConvertToAssets { shares_in: 100_000, assets_out: 194_999 },
        PreviewWithdraw { net_out: 100_000, shares_in: 51_795 },
        PreviewRedeem { shares_in: 100_000, net_out: 193_068 },
      ],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(3_155_760_000, 3_155_761_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_impaired_rejects_entry_assertion() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(50, 100, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Impaired, None, None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 1_000, valid_to: 10_000 },
      assertions: [PreviewDeposit { gross_in: 100_000, shares_out: 49_751 }],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_insolvent_oracle_free_wipeout() {
  let ap = ManagedVault { valuation_validator: h_oracle, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, ap, 1, 1, fee_sched(50, 200, 0, 0), True)
  let ms = ManagedState { strategy_nonce: 3, deployed_value: 0, liabilities: 500_000, nav_anchor_num: 2_000_001, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 300_000, 1_000_000, Insolvent, None, Some(ms), assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 1_000, valid_to: 10_000 },
      assertions: [
        PreviewRedeem { shares_in: 250_000, net_out: 75_000 },
        ConvertToAssets { shares_in: 500_000, assets_out: 150_000 },
      ],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_closing_exit_fee_waiver() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(50, 200, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Closing { close_after: 100_000, insolvent: False }, None, None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 1_000, valid_to: 60_000 },
      assertions: [
        PreviewRedeem { shares_in: 100_000, net_out: 199_999 },
        PreviewWithdraw { net_out: 100_000, shares_in: 50_001 },
      ],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(50_000, 51_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_closing_solvent_post_close_dust_burn() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1_000_000, 1, fee_sched(0, 200, 0, 0), True)
  let fs = FeeState { owed_fees: 40, fee_mgmt_rem: 0, last_fee_timestamp: 0, hwm_num: 1, hwm_den: 1 }
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 100, 10, Closing { close_after: 10_000, insolvent: False }, Some(fs), None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 15_000, valid_to: 30_000 },
      assertions: [PreviewRedeem { shares_in: 5, net_out: 30 }],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(20_000, 21_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_rejects_duplicate_assertion_key() fail {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 0, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Healthy, None, None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_vault_a, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 1_000, valid_to: 10_000 },
      assertions: [
        PreviewRedeem { shares_in: 100_000, net_out: 199_999 },
        PreviewRedeem { shares_in: 100_000, net_out: 199_999 },
      ],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_1tx_succeeds() {
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 100, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Healthy, None, None, assets.zero)
  let ap_b = ManagedVault { valuation_validator: h_pricer, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_b = mk_config_input(ref_out(#"03", 0), h_vault_b, dom_mainnet, Ada, ap_b, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_b = ManagedState { strategy_nonce: 1, deployed_value: 792_078, liabilities: 0, nav_anchor_num: 1_292_079, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_b = ref_out(#"04", 0)
  let st_b = mk_state_input(st_ref_b, h_vault_b, 500_000, 1_000_000, Healthy, None, Some(ms_b), assets.from_asset(h_vault_a, ft_name(), 400_000))
  let nav_b: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_b },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 1_292_078,
      total_liabilities: 0,
      net_equity: 1_292_078,
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [nav_b], evidence: vov_ev([h_vault_a]) }
  let tx = Transaction { ..transaction.placeholder, inputs: [st_b], reference_inputs: [cfg_a, st_a, cfg_b], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

fn mk_managed_child_vov_tx(
  child_net_equity: Int,
  child_valid_to: Int,
  parent_valid_to: Int,
  parent_gross: Int,
  extra_stray: Value,
  children_ev: List<ByteArray>,
) -> (ValuationEnvelope, Transaction) {
  let ap_a = ManagedVault { valuation_validator: h_oracle, max_valuation_age_ms: 50_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, ap_a, 1, 1, fee_sched(0, 100, 0, 0), True)
  let ms_a = ManagedState { strategy_nonce: 7, deployed_value: 1_000_000, liabilities: 0, nav_anchor_num: 2_000_001, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 1_000_000, 1_000_000, Healthy, None, Some(ms_a), assets.zero)
  let child_nav: Data =
    PortfolioNAV {
      vault_id: h_vault_a,
      denom_asset: Ada,
      basis: StrategyNonceExternal { strategy_nonce: 7 },
      validity: ValidityWindow { valid_from: 1_000, valid_to: child_valid_to },
      gross_assets: child_net_equity,
      total_liabilities: 0,
      net_equity: child_net_equity,
    }
  let child_env_d: Data =
    ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [child_nav], evidence: Void }
  let ap_b = ManagedVault { valuation_validator: h_pricer, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_b = mk_config_input(ref_out(#"03", 0), h_vault_b, dom_mainnet, Ada, ap_b, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_b = ManagedState { strategy_nonce: 1, deployed_value: 792_078, liabilities: 0, nav_anchor_num: 1_292_079, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_b = ref_out(#"04", 0)
  let st_b =
    mk_state_input(
      st_ref_b, h_vault_b, 500_000, 1_000_000, Healthy, None, Some(ms_b),
      assets.from_asset(h_vault_a, ft_name(), 400_000) |> assets.merge(extra_stray),
    )
  let nav_b: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_b },
      validity: ValidityWindow { valid_from: 1_000, valid_to: parent_valid_to },
      gross_assets: parent_gross,
      total_liabilities: 0,
      net_equity: parent_gross,
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [nav_b], evidence: vov_ev(children_ev) }
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [st_b],
      reference_inputs: [cfg_a, st_a, cfg_b],
      withdrawals: [Pair(Script(h_oracle), 0)],
      redeemers: [Pair(Withdraw(Script(h_oracle)), child_env_d)],
      validity_range: finite_range(2_000, 3_000),
    }
  (env, tx)
}

test pricer_portfolio_nav_vov_managed_child_cb_ttl_propagation() {
  let (env, tx) = mk_managed_child_vov_tx(1_000_000, 51_000, 51_000, 1_292_078, assets.zero, [h_vault_a])
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_managed_child_cb_breach() fail {
  // Child A NAV jumps +50% (1_000_000 -> 2_000_000 external => E=3_000_000 vs anchor 2_000_000, > 500 bps!)
  let (env, tx) = mk_managed_child_vov_tx(2_000_000, 51_000, 51_000, 1_688_118, assets.zero, [h_vault_a])
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_wider_validity_than_child() fail {
  // Parent claims valid_to = 60_000 > Child valid_to = 51_000 -> must fail window intersection!
  let (env, tx) = mk_managed_child_vov_tx(1_000_000, 51_000, 60_000, 1_292_078, assets.zero, [h_vault_a])
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_unpriced_stray_token() fail {
  let stray = assets.from_asset(h_stray, "LP", 1_000)
  let (env, tx) = mk_managed_child_vov_tx(1_000_000, 51_000, 51_000, 1_292_078, stray, [h_vault_a])
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_self_cycle() fail {
  let (env, tx) = mk_managed_child_vov_tx(1_000_000, 51_000, 51_000, 1_292_078, assets.zero, [h_vault_b])
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_asset_price_cip113_child_succeeds() {
  let cip113_sp =
    Cip113Programmable {
      label: share_label,
      share_policy: h_share_pol,
      protocol: Cip113ProtocolRef {
        programmable_logic_base: h_pl_base,
        programmable_logic_global: h_pl_base,
        protocol_params_policy: h_pl_base,
        registry_policy: h_pl_base,
      },
      issuance_logic: h_pl_base,
      transfer_validator: h_pl_base,
      third_party_validator: None,
    }
  let cfg_a = mk_config_input_with_sp(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, cip113_sp, DirectCustody, 1, 1, fee_sched(0, 100, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Healthy, None, None, assets.zero)
  let claim_d: Data =
    AssetPrice {
      market_id: NativeAsset { policy: h_vault_a, name: constants.token_state },
      subject_asset: NativeAsset { policy: h_share_pol, name: ft_name() },
      denom_asset: Ada,
      validity: ValidityWindow { valid_from: 1_000, valid_to: 10_000 },
      assertions: [PreviewRedeem { shares_in: 400_000, net_out: 792_078 }],
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [claim_d], evidence: one_void_ev() }
  let tx = Transaction { ..transaction.placeholder, reference_inputs: [cfg_a, st_a], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_cip113_child_vault() fail {
  let cip113_sp =
    Cip113Programmable {
      label: share_label,
      share_policy: h_share_pol,
      protocol: Cip113ProtocolRef {
        programmable_logic_base: h_pl_base,
        programmable_logic_global: h_pl_base,
        protocol_params_policy: h_pl_base,
        registry_policy: h_pl_base,
      },
      issuance_logic: h_pl_base,
      transfer_validator: h_pl_base,
      third_party_validator: None,
    }
  let cfg_a = mk_config_input_with_sp(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, cip113_sp, DirectCustody, 1, 1, fee_sched(0, 100, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Healthy, None, None, assets.zero)
  let ap_b = ManagedVault { valuation_validator: h_pricer, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_b = mk_config_input(ref_out(#"03", 0), h_vault_b, dom_mainnet, Ada, ap_b, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_b = ManagedState { strategy_nonce: 1, deployed_value: 792_078, liabilities: 0, nav_anchor_num: 1_292_079, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_b = ref_out(#"04", 0)
  let st_b = mk_state_input(st_ref_b, h_vault_b, 500_000, 1_000_000, Healthy, None, Some(ms_b), assets.zero)
  let nav_b: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_b },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 1_292_078,
      total_liabilities: 0,
      net_equity: 1_292_078,
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [nav_b], evidence: vov_ev([h_vault_a]) }
  let tx = Transaction { ..transaction.placeholder, inputs: [st_b], reference_inputs: [cfg_a, st_a, cfg_b], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_2vault_mutual_cycle() fail {
  // Vault A and Vault B mutually hold each other's shares and both price via h_pricer.
  // Even with both claims attached to the same ValuationEnvelope & tx.redeemers,
  // strict topological verification against `verified_claims` MUST reject the A <-> B cycle!
  let ap = ManagedVault { valuation_validator: h_pricer, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, ap, 1, 1, fee_sched(0, 0, 0, 0), True)
  let cfg_b = mk_config_input(ref_out(#"02", 0), h_vault_b, dom_mainnet, Ada, ap, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_a = ManagedState { strategy_nonce: 1, deployed_value: 500_000, liabilities: 0, nav_anchor_num: 1_000_001, nav_anchor_den: 1_000_001, position_slots: [] }
  let ms_b = ManagedState { strategy_nonce: 1, deployed_value: 500_000, liabilities: 0, nav_anchor_num: 1_000_001, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_a = ref_out(#"03", 0)
  let st_ref_b = ref_out(#"04", 0)
  let st_a = mk_state_input(st_ref_a, h_vault_a, 500_000, 1_000_000, Healthy, None, Some(ms_a), assets.from_asset(h_vault_b, ft_name(), 500_000))
  let st_b = mk_state_input(st_ref_b, h_vault_b, 500_000, 1_000_000, Healthy, None, Some(ms_b), assets.from_asset(h_vault_a, ft_name(), 500_000))
  let nav_a: Data =
    PortfolioNAV {
      vault_id: h_vault_a,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_a },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 1_000_000,
      total_liabilities: 0,
      net_equity: 1_000_000,
    }
  let nav_b: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_b },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 1_000_000,
      total_liabilities: 0,
      net_equity: 1_000_000,
    }
  let ev_a: Data = [h_vault_b]
  let ev_b: Data = [h_vault_a]
  let ev_all: Data = [ev_a, ev_b]
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [nav_a, nav_b], evidence: ev_all }
  let env_d: Data = env
  let tx =
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [cfg_a, st_a, cfg_b, st_b],
      withdrawals: [Pair(Script(h_pricer), 0)],
      redeemers: [Pair(Withdraw(Script(h_pricer)), env_d)],
      validity_range: finite_range(2_000, 3_000),
    }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_3level_topological_succeeds() {
  // Valid acyclic 3-level DAG: Leaf Direct A -> Mid Managed B (h_pricer) -> Top Managed C (h_pricer).
  // Ordering [nav_b, nav_c] satisfies strict topological order!
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, DirectCustody, 1, 1, fee_sched(0, 100, 0, 0), True)
  let st_a = mk_state_input(ref_out(#"02", 0), h_vault_a, 2_000_000, 1_000_000, Healthy, None, None, assets.zero)
  let ap_m = ManagedVault { valuation_validator: h_pricer, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_b = mk_config_input(ref_out(#"03", 0), h_vault_b, dom_mainnet, Ada, ap_m, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_b = ManagedState { strategy_nonce: 1, deployed_value: 792_078, liabilities: 0, nav_anchor_num: 1_292_079, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_b = ref_out(#"04", 0)
  let st_b = mk_state_input(st_ref_b, h_vault_b, 500_000, 1_000_000, Healthy, None, Some(ms_b), assets.from_asset(h_vault_a, ft_name(), 400_000))
  let cfg_c = mk_config_input(ref_out(#"05", 0), h_vault_c, dom_mainnet, Ada, ap_m, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_c = ManagedState { strategy_nonce: 1, deployed_value: 646_039, liabilities: 0, nav_anchor_num: 846_040, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_c = ref_out(#"06", 0)
  let st_c = mk_state_input(st_ref_c, h_vault_c, 200_000, 1_000_000, Healthy, None, Some(ms_c), assets.from_asset(h_vault_b, ft_name(), 500_000))
  let nav_b: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_b },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 1_292_078,
      total_liabilities: 0,
      net_equity: 1_292_078,
    }
  // C holds 500_000 of B's 1_000_000 shares (0 exit bps, vs=1, va=1): floor(500_000 * 1_292_079 / 1_000_001) = 646_038 -> gross = 846_038
  let nav_c: Data =
    PortfolioNAV {
      vault_id: h_vault_c,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_c },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 846_038,
      total_liabilities: 0,
      net_equity: 846_038,
    }
  let ev_b: Data = [h_vault_a]
  let ev_c: Data = [h_vault_b]
  let ev_all: Data = [ev_b, ev_c]
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [nav_b, nav_c], evidence: ev_all }
  let tx = Transaction { ..transaction.placeholder, inputs: [st_c], reference_inputs: [cfg_a, st_a, cfg_b, st_b, cfg_c], validity_range: finite_range(2_000, 3_000) }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_portfolio_nav_vov_rejects_external_validator_onchain_snapshot() fail {
  // Child A pins external valuation_validator != own_hash (h_oracle != h_pricer),
  // which attempts to supply Mode 1 OnChainSnapshot instead of Mode 2 StrategyNonceExternal.
  // Rejecting external OnChainSnapshot eliminates cross-validator Mode 1 cycles (cvs_vault_pricer <-> V_ext).
  let ap_a = ManagedVault { valuation_validator: h_oracle, max_valuation_age_ms: 50_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_a = mk_config_input(ref_out(#"01", 0), h_vault_a, dom_mainnet, Ada, ap_a, 1, 1, fee_sched(0, 100, 0, 0), True)
  let ms_a = ManagedState { strategy_nonce: 7, deployed_value: 1_000_000, liabilities: 0, nav_anchor_num: 2_000_001, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_a = ref_out(#"02", 0)
  let st_a = mk_state_input(st_ref_a, h_vault_a, 1_000_000, 1_000_000, Healthy, None, Some(ms_a), assets.zero)
  let child_nav: Data =
    PortfolioNAV {
      vault_id: h_vault_a,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_a },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 2_000_000,
      total_liabilities: 0,
      net_equity: 2_000_000,
    }
  let child_env_d: Data =
    ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [child_nav], evidence: Void }
  let ap_b = ManagedVault { valuation_validator: h_pricer, max_valuation_age_ms: 60_000, max_nav_deviation_bps: 500, allowed_adapters: [] }
  let cfg_b = mk_config_input(ref_out(#"03", 0), h_vault_b, dom_mainnet, Ada, ap_b, 1, 1, fee_sched(0, 0, 0, 0), True)
  let ms_b = ManagedState { strategy_nonce: 1, deployed_value: 792_078, liabilities: 0, nav_anchor_num: 1_292_079, nav_anchor_den: 1_000_001, position_slots: [] }
  let st_ref_b = ref_out(#"04", 0)
  let st_b =
    mk_state_input(
      st_ref_b, h_vault_b, 500_000, 1_000_000, Healthy, None, Some(ms_b),
      assets.from_asset(h_vault_a, ft_name(), 400_000),
    )
  let nav_b: Data =
    PortfolioNAV {
      vault_id: h_vault_b,
      denom_asset: Ada,
      basis: OnChainSnapshot { state_ref: st_ref_b },
      validity: ValidityWindow { valid_from: 1_000, valid_to: 51_000 },
      gross_assets: 1_292_078,
      total_liabilities: 0,
      net_equity: 1_292_078,
    }
  let env = ValuationEnvelope { magic: constants.magic, wire_version: constants.wire_version, claims: [nav_b], evidence: vov_ev([h_vault_a]) }
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [st_b],
      reference_inputs: [cfg_a, st_a, cfg_b],
      withdrawals: [Pair(Script(h_oracle), 0)],
      redeemers: [Pair(Withdraw(Script(h_oracle)), child_env_d)],
      validity_range: finite_range(2_000, 3_000),
    }
  cvs_vault_pricer.cvs_vault_pricer.withdraw(env, Script(h_pricer), tx)
}

test pricer_rejects_publish() {
  let reg = RegisterCredential { credential: Script(h_pricer), deposit: Never }
  let unreg = UnregisterCredential { credential: Script(h_pricer), refund: Never }
  let deleg = DelegateCredential {
    credential: Script(h_pricer),
    delegate: certificate.DelegateBlockProduction { stake_pool: h_state_guard },
  }
  and {
    !cvs_vault_pricer.cvs_vault_pricer.publish(Void, reg, transaction.placeholder),
    !cvs_vault_pricer.cvs_vault_pricer.publish(Void, unreg, transaction.placeholder),
    !cvs_vault_pricer.cvs_vault_pricer.publish(Void, deleg, transaction.placeholder),
  }
}
