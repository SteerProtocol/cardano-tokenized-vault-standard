/// Canonical CVS-WIRE-3 Plutus V3 data types.
/// Every constructor tag and field order matches `specs/vectors/wire.cddl` 100% verbatim.
/// Note: `managed_logic`, `epoch_logic`, and `epoch_batch_logic` accept opaque `Data` redeemers
/// in their validator signatures to stay below the 15.5 KB script-size ceiling; CIP-57 blueprint
/// codegen consumers should consult `specs/vectors/wire.cddl` for their full typed schemas.

use aiken/builtin
use cardano/address.{Address, StakeCredential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

// ----------------------------------------------------------------------------
// 1. Primitive & Ledger Policy Composites
// ----------------------------------------------------------------------------

pub type Asset {
  /// Tag 0
  Ada
  /// Tag 1
  NativeAsset { policy: PolicyId, name: AssetName }
}

pub type ValidityWindow {
  /// Tag 0 — strictly half-open [valid_from, valid_to)
  ValidityWindow { valid_from: Int, valid_to: Int }
}

/// Bounded, non-recursive role authorization (Key, Script Withdrawal, or Capability NFT).
pub type RoleAuth {
  /// Tag 0: vkh in tx.extra_signatories
  Key { vkh: ByteArray }
  /// Tag 1: Script(script_hash) in tx.withdrawals
  WithdrawScript { script_hash: ByteArray }
  /// Tag 2: >= 1 unit of (policy, name) in tx.inputs
  CapabilityNft { policy: PolicyId, name: AssetName }
}

pub type SettlerPolicy {
  /// Tag 0
  OpenAnySettler
  /// Tag 1 (1..16 entries)
  AllowlistedSettlers { allowed: List<RoleAuth> }
}

/// Full CIP-113 Programmable Token protocol reference (cardano-foundation/cip113).
pub type Cip113ProtocolRef {
  Cip113ProtocolRef {
    programmable_logic_base: ByteArray,
    programmable_logic_global: ByteArray,
    protocol_params_policy: PolicyId,
    registry_policy: PolicyId,
  }
}

pub type ShareTokenProfile {
  /// Tag 0: CIP-68 (100) ref NFT + (333) FT under vault_id
  Cip68Default { label: ByteArray }
  /// Tag 1: Separate CIP-113 issuance_mint share_policy (NOT vault_id!)
  Cip113Programmable {
    label: ByteArray,
    share_policy: PolicyId,
    protocol: Cip113ProtocolRef,
    issuance_logic: ByteArray,
    transfer_validator: ByteArray,
    third_party_validator: Option<ByteArray>,
  }
}

/// Bulk protocol fee claim mode (used in CollectFees & CheckpointNAV).
pub type FeeClaimMode {
  /// Tag 0: Direct underlying cash sweep (<= min(owed_fees, idle_assets))
  ClaimUnderlying { amount: Int, fee_output: Int }
  /// Tag 1: Bulk share mint (ceil-settled; works even at idle_assets == 0)
  ClaimFeeShares { amount: Int, fee_output: Int }
}

pub type AccountingProfile {
  /// Tag 0
  DirectCustody
  /// Tag 1
  ManagedVault {
    valuation_validator: ByteArray,
    max_valuation_age_ms: Int,
    max_nav_deviation_bps: Int,
    allowed_adapters: List<ByteArray>,
  }
}

pub type HealthState {
  /// Tag 0
  Healthy
  /// Tag 1
  Impaired
  /// Tag 2
  Insolvent
  /// Tag 3: insolvent == True preserves oracle-free wipeout during Closing
  Closing { close_after: Int, insolvent: Bool }
}

// ----------------------------------------------------------------------------
// 2. Configuration, Governance & Module Authorization
// ----------------------------------------------------------------------------

pub type ModuleSet {
  ModuleSet {
    state_guard: ByteArray,
    request_guard: ByteArray,
    claim_script: Option<ByteArray>,
    config_guard: ByteArray,
    metadata_guard: ByteArray,
    lifecycle_logic: ByteArray,
    admin_logic: ByteArray,
    sync_logic: Option<ByteArray>,
    batch_logic: Option<ByteArray>,
    managed_logic: Option<ByteArray>,
    epoch_logic: Option<ByteArray>,
  }
}

pub type FeeSchedule {
  FeeSchedule {
    entry_bps: Int,
    exit_bps: Int,
    management_bps: Int,
    performance_bps: Int,
    fee_recipient: Address,
  }
}

pub type GovernanceConfig {
  GovernanceConfig {
    admin: Option<RoleAuth>,
    pause_authority: Option<RoleAuth>,
    manager: Option<RoleAuth>,
    metadata_authority: Option<RoleAuth>,
    timelock_delay_ms: Int,
    max_pause_duration_ms: Int,
    min_reserve_topup_lovelace: Int,
  }
}

pub type VaultTerms {
  VaultTerms {
    network_domain: ByteArray,
    underlying: Asset,
    underlying_cip113: Option<Cip113ProtocolRef>,
    share_profile: ShareTokenProfile,
    accounting_profile: AccountingProfile,
    stake_ref: Option<StakeCredential>,
    virtual_shares: Int,
    virtual_assets: Int,
    max_backing: Option<Int>,
    fees: FeeSchedule,
    settlers: Data,
    execution_modes: Int,
    max_batch: Int,
    max_request_ttl_ms: Int,
    max_tx_validity_ms: Int,
    epoch_drain_timeout_ms: Int,
    min_partial_remainder: Int,
    descriptor_hash: Option<ByteArray>,
  }
}

pub type PendingConfigUpdate {
  PendingConfigUpdate {
    proposed_terms: Data,
    proposed_modules: Data,
    proposed_governance: Data,
    executable_after: Int,
  }
}

// ----------------------------------------------------------------------------
// 3. Core On-Chain Datums (Tags 0..7)
// ----------------------------------------------------------------------------

pub type PositionSlot {
  PositionSlot {
    slot_id: ByteArray,
    adapter_hash: ByteArray,
    deployed_principal: Int,
    deadline_posix_ms: Option<Int>,
  }
}

pub type EpochPhase {
  /// Tag 0
  EpochOpen
  /// Tag 1
  EpochSealed
  /// Tag 2
  EpochRealizing
  /// Tag 3
  EpochReady
}

pub type EpochState {
  EpochState {
    epoch_id: Int,
    phase: EpochPhase,
    sealed_at: Option<Int>,
    sealed_sequence: Option<Int>,
    ready_at: Option<Int>,
    locked_epoch_x: Int,
    locked_epoch_y: Int,
    total_sealed_deposits: Int,
    total_sealed_redemptions: Int,
    realized_exit_liquidity: Int,
    fill_numerator: Int,
    fill_denominator: Int,
    settled_deposits: Int,
    settled_redemptions: Int,
  }
}

/// Optional bounded pause block (flags strictly 1..15; unbounded pause is unrepresentable!).
pub type PauseState {
  PauseState { flags: Int, expires_at: Int }
}

/// Optional unified fee state block (5 fields; None = zero-cost fast-path skip).
pub type FeeState {
  FeeState {
    owed_fees: Int,
    fee_mgmt_rem: Int,
    last_fee_timestamp: Int,
    hwm_num: Int,
    hwm_den: Int,
  }
}

/// Optional managed strategy state block (None for DirectCustody; Some for ManagedVault).
/// `position_slots` is `List<Data>` (100% identical CBOR; avoids decoding `PositionSlot` in non-managed modules!).
pub type ManagedState {
  ManagedState {
    strategy_nonce: Int,
    deployed_value: Int,
    liabilities: Int,
    nav_anchor_num: Int,
    nav_anchor_den: Int,
    position_slots: List<Data>,
  }
}

pub type RecoveryHeader {
  RecoveryHeader {
    vault_id: PolicyId,
    controller: RoleAuth,
    refund_address: Address,
    deadline_posix_ms: Int,
  }
}

pub type RequestKind {
  /// Tag 0
  DepositExactGross
  /// Tag 1
  RedeemExactShares
}

pub type DeliveryMode {
  /// Tag 0
  FundedClaim
  /// Tag 1
  DirectDelivery
}

pub type RequestBody {
  RequestBody {
    config_version: Int,
    kind: RequestKind,
    offered: Int,
    minimum_output: Int,
    receiver: Address,
    delivery_mode: DeliveryMode,
    carry_lovelace: Int,
    settler_fee: Int,
    allow_partial_fill: Bool,
    epoch_id: Option<Int>,
  }
}

pub type ApprovedTemplate {
  ApprovedTemplate {
    template_version: Int,
    modules: ModuleSet,
    active: Bool,
  }
}

/// Wire tags for CVS-WIRE-3 Datums (Tags 0..7; Tag 7 encodes as canonical CBOR #6.1280).
pub const tag_config_datum: Int = 0

pub const tag_state_datum: Int = 1

pub const tag_request_datum: Int = 2

pub const tag_claim_datum: Int = 3

pub const tag_registry_datum: Int = 4

pub const tag_position_slot_datum: Int = 5

pub const tag_request_escrow_datum: Int = 6

pub const tag_claim_escrow_datum: Int = 7

/// Verify wire tag and re-tag to Constr 0 so Aiken decodes ONLY the target record (never 7 unrelated datums!).
pub fn unwrap_tagged(raw: Data, expected_tag: Int) -> Data {
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == expected_tag
  builtin.constr_data(0, fields)
}

/// Encode a single-constructor record (Constr 0 fields) with its canonical CVS-WIRE-3 tag (0..7).
/// Produces bit-for-bit identical Plutus Data CBOR (`#6.121`..`#6.127`, `#6.1280`).
pub fn wrap_tagged(record_data: Data, wire_tag: Int) -> Data {
  let Pair(_, fields) = builtin.un_constr_data(record_data)
  builtin.constr_data(wire_tag, fields)
}

/// Tag 0 (#6.121) — `terms`, `modules`, `governance`, `pending_update` are lazy `Data`
/// so each validator compiles AT MOST ONE `expect_VaultTerms` / `expect_ModuleSet` / `expect_GovernanceConfig`!
/// 100% bit-for-bit identical CBOR on chain.
pub type ConfigDatum {
  ConfigDatum {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    factory_policy: Option<PolicyId>,
    seed: OutputReference,
    config_version: Int,
    terms: Data,
    modules: Data,
    governance: Data,
    pending_update: Option<Data>,
    storage_lovelace: Int,
  }
}

pub fn decode_terms(raw: Data) -> VaultTerms {
  expect t: VaultTerms = raw
  t
}

pub fn decode_modules(raw: Data) -> ModuleSet {
  expect m: ModuleSet = raw
  m
}

pub fn decode_governance(raw: Data) -> GovernanceConfig {
  expect g: GovernanceConfig = raw
  g
}

pub fn decode_settlers(raw: Data) -> SettlerPolicy {
  expect s: SettlerPolicy = raw
  s
}

/// Tag 1 (#6.122) — 13 compact top-level fields (`epoch` is lazy `Option<Data>`; 100% identical CBOR!).
pub type StateDatum {
  StateDatum {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    config_version: Int,
    sequence: Int,
    idle_assets: Int,
    economic_supply: Int,
    storage_lovelace: Int,
    health: HealthState,
    pause: Option<PauseState>,
    fees: Option<FeeState>,
    managed: Option<ManagedState>,
    epoch: Option<Data>,
  }
}

/// Check `epoch == None || ep.phase == EpochOpen (0)` without compiling a 14-field EpochState deserializer!
pub fn epoch_is_open(epoch: Option<Data>) -> Bool {
  when epoch is {
    None -> True
    Some(ep_raw) -> {
      let Pair(tag, fields) = builtin.un_constr_data(ep_raw)
      expect tag == 0
      expect [_id_d, phase_d, ..] = fields
      let Pair(phase_tag, _) = builtin.un_constr_data(phase_d)
      phase_tag == 0
    }
  }
}

/// Check `epoch == None || ep.phase != EpochReady (3)` without compiling a 14-field EpochState deserializer!
pub fn epoch_not_ready(epoch: Option<Data>) -> Bool {
  when epoch is {
    None -> True
    Some(ep_raw) -> {
      let Pair(tag, fields) = builtin.un_constr_data(ep_raw)
      expect tag == 0
      expect [_id_d, phase_d, ..] = fields
      let Pair(phase_tag, _) = builtin.un_constr_data(phase_d)
      phase_tag != 3
    }
  }
}

/// Canonical genesis/upgrade `EpochState` (`fill_denominator = 1` per `wire.cddl` `uqty_pos >= 1`).
pub fn initial_epoch_state() -> EpochState {
  EpochState {
    epoch_id: 0,
    phase: EpochOpen,
    sealed_at: None,
    sealed_sequence: None,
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
}

/// Tag 2 (#6.123) — `economic_body` kept opaque Data for guaranteed Cancel/ExpiryRefund.
pub type RequestDatum {
  RequestDatum {
    magic: ByteArray,
    wire_version: Int,
    recovery: RecoveryHeader,
    economic_body: Data,
  }
}

/// Tag 3 (#6.124)
pub type ClaimDatum {
  ClaimDatum {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    request_ref: OutputReference,
    state_ref: OutputReference,
    asset: Asset,
    economic_quantity: Int,
    receiver: Address,
    carried_lovelace: Int,
  }
}

/// Tag 4 (#6.125)
pub type RegistryDatum {
  RegistryDatum {
    magic: ByteArray,
    wire_version: Int,
    factory_policy: PolicyId,
    admin: RoleAuth,
    deployer: Option<RoleAuth>,
    approved_templates: List<ApprovedTemplate>,
    metadata_uri: ByteArray,
  }
}

/// Tag 5 (#6.126)
pub type PositionSlotDatum {
  PositionSlotDatum {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    slot_id: ByteArray,
    adapter_hash: ByteArray,
    adapter_state: Data,
  }
}

/// Tag 6 (#6.127): CIP-113 companion request escrow datum (same-tx pair_output_index + standalone recovery).
pub type RequestEscrowDatum {
  RequestEscrowDatum {
    magic: ByteArray,
    wire_version: Int,
    pair_output_index: Int,
    recovery: RecoveryHeader,
  }
}

/// Tag 7 (#6.1280): CIP-113 companion claim escrow datum.
pub type ClaimEscrowDatum {
  ClaimEscrowDatum {
    magic: ByteArray,
    wire_version: Int,
    claim_output_index: Int,
    request_ref: OutputReference,
  }
}

// ----------------------------------------------------------------------------
// 4. Unified Valuation v1 (Withdraw-Zero Redeemer Envelope)
// ----------------------------------------------------------------------------

pub type PriceAssertion {
  /// Tag 0
  ConvertToShares { assets_in: Int, shares_out: Int }
  /// Tag 1
  ConvertToAssets { shares_in: Int, assets_out: Int }
  /// Tag 2
  PreviewDeposit { gross_in: Int, shares_out: Int }
  /// Tag 3
  PreviewMint { shares_out: Int, gross_in: Int }
  /// Tag 4
  PreviewWithdraw { net_out: Int, shares_in: Int }
  /// Tag 5
  PreviewRedeem { shares_in: Int, net_out: Int }
}

pub type NavBasis {
  /// Tag 0: Mode 1 Deterministic On-Chain
  OnChainSnapshot { state_ref: OutputReference }
  /// Tag 1: Mode 2 Pull-Oracle Signed External NAV
  StrategyNonceExternal { strategy_nonce: Int }
  /// Tag 2: Mode 3 Epoch-Gated Attested NAV
  EpochAttested { epoch_id: Int, sealed_seq: Int, strategy_nonce: Int }
}

pub type ValuationClaim {
  /// Tag 0
  AssetPrice {
    market_id: Asset,
    subject_asset: Asset,
    denom_asset: Asset,
    validity: ValidityWindow,
    assertions: List<PriceAssertion>,
  }
  /// Tag 1
  PortfolioNAV {
    vault_id: PolicyId,
    denom_asset: Asset,
    basis: NavBasis,
    validity: ValidityWindow,
    gross_assets: Int,
    total_liabilities: Int,
    net_equity: Int,
  }
}

/// Consumers decode ONLY `[magic, wire_version, claims, _evidence]` — `claims` kept as `List<Data>`
/// so PortfolioNAV consumers never compile `AssetPrice` + 6 `PriceAssertion` decoders (100% identical CBOR!).
pub type ValuationEnvelope {
  ValuationEnvelope {
    magic: ByteArray,
    wire_version: Int,
    claims: List<Data>,
    evidence: Data,
  }
}

// ----------------------------------------------------------------------------
// 5. Thin Guard, Mint & Modular Withdraw-Zero Redeemers
// ----------------------------------------------------------------------------

pub type GuardRedeemer {
  /// Tag 0
  DelegateToLogic { logic_script: ByteArray }
  /// Tag 1
  CancelRequest { refund_output: Int }
  /// Tag 2
  ExpiryRefund { refund_output: Int }
}

pub type RequestWithdrawRedeemer {
  /// Tag 0
  RecoveryConservation
  /// Tag 1
  SettlementConservation { batch_logic: ByteArray }
}

pub type VaultMintRedeemer {
  /// Tag 0
  InitializeVaultMint {
    config_output: Int,
    state_output: Int,
    metadata_output: Option<Int>,
  }
  /// Tag 1
  DelegateSupplyUpdate { state_input_ref: OutputReference }
  /// Tag 2
  BurnTerminalBeacons { state_input_ref: OutputReference }
}

pub type VaultWithdrawRedeemer {
  VaultWithdrawRedeemer { state_input_ref: OutputReference }
}

pub type VaultPublishRedeemer {
  VaultPublishRedeemer
}

pub type FactoryMintRedeemer {
  /// Tag 0
  InitRegistry { registry_output: Int }
  /// Tag 1
  RegisterVault {
    vault_id: PolicyId,
    template_version: Int,
    config_output: Int,
  }
  /// Tag 2
  BurnVaultBeacon { vault_id: PolicyId }
}

pub type RegistrySpendRedeemer {
  /// Tag 0
  UpdateTemplates { registry_output: Int }
  /// Tag 1
  RotateAdmin { registry_output: Int }
  /// Tag 2
  RotateDeployer { registry_output: Int }
}

pub type SyncOp {
  /// Tag 0
  Deposit { gross_assets: Int, min_shares: Int }
  /// Tag 1
  Mint { exact_shares: Int, max_assets: Int }
  /// Tag 2
  Withdraw { net_assets: Int, max_shares: Int }
  /// Tag 3
  Redeem { exact_shares: Int, min_assets: Int }
}

pub type SyncLogicRedeemer {
  SyncLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    state_input_ref: OutputReference,
    state_output: Int,
    receiver_output: Int,
    op: SyncOp,
  }
}

pub type SettleEntry {
  SettleEntry {
    request_ref: OutputReference,
    output_index: Int,
    remainder_output: Option<Int>,
    topup_lovelace: Int,
  }
}

pub type BatchLogicRedeemer {
  BatchLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    state_input_ref: OutputReference,
    state_output: Int,
    entries: List<SettleEntry>,
    settler_reward_output: Option<Int>,
  }
}

pub type DeliverEntry {
  DeliverEntry {
    claim_ref: OutputReference,
    receiver_output: Int,
    topup_lovelace: Int,
  }
}

pub type ClaimLogicRedeemer {
  ClaimLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    entries: List<DeliverEntry>,
  }
}

/// Standalone withdraw-zero redeemer for `config_guard.withdraw` (`InitializeVault` genesis validation).
/// Shares `config.valid_config_bundle` with `config_guard.spend` (`ProposeUpdate`), keeping EVERY script < 15.5 KB (below the 16,384-byte Conway transaction size limit).
/// Note: `managed_logic`, `epoch_logic`, and `epoch_batch_logic` expose opaque `Data` redeemers in the CIP-57 blueprint for compactness; consult `specs/vectors/wire.cddl` for full typed schemas.
pub type InitVaultRedeemer {
  InitVaultRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    seed: OutputReference,
    config_output: Int,
    state_output: Int,
    metadata_output: Option<Int>,
    custody_output: Option<Int>,
  }
}

/// Lifecycle withdraw-zero actions (`lifecycle_logic` — Tags 0..1, spends `ConfigDatum` + `StateDatum`).
pub type LifecycleAction {
  /// Tag 0: Timelocked config upgrade (spends ConfigDatum + StateDatum)
  ExecuteUpdate { config_input_ref: OutputReference, config_output: Int }
  /// Tag 1: Terminal vault closure (spends ConfigDatum + StateDatum, state_output == None)
  FinalizeClose { sweep_output: Int }
}

pub type LifecycleLogicRedeemer {
  LifecycleLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    state_input_ref: OutputReference,
    state_output: Option<Int>,
    action: LifecycleAction,
  }
}

/// Runtime admin & emergency actions (`admin_logic` — Tags 0..5, strictly read-only ConfigDatum!).
pub type AdminAction {
  /// Tag 0
  CollectFees { claim: FeeClaimMode }
  /// Tag 1
  TopUpReserve { added_lovelace: Int }
  /// Tag 2
  SetPause { new_flags: Int, expires_at: Option<Int> }
  /// Tag 3
  SetHealth { new_health: HealthState }
  /// Tag 4
  InsolventWipeoutRedeem { exact_shares: Int, receiver_output: Option<Int> }
  /// Tag 5
  Recapitalize { amount: Int }
}

pub type AdminLogicRedeemer {
  AdminLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    state_input_ref: OutputReference,
    state_output: Option<Int>,
    action: AdminAction,
  }
}

pub type ManagedAction {
  /// Tag 0
  Allocate {
    adapter_hash: ByteArray,
    amount: Int,
    new_slot: Option<PositionSlot>,
    adapter_output: Int,
    added_storage_lovelace: Int,
  }
  /// Tag 1
  Unwind {
    adapter_hash: ByteArray,
    returned_assets: Int,
    closed_slot_id: Option<ByteArray>,
    new_or_updated_slot: Option<PositionSlot>,
  }
  /// Tag 2
  Harvest {
    adapter_hash: ByteArray,
    harvested_assets: Int,
    is_new_yield: Bool,
  }
  /// Tag 3
  Rebalance {
    adapter_hash: ByteArray,
    closed_slot_id: Option<ByteArray>,
    new_slot: Option<PositionSlot>,
  }
  /// Tag 4
  CheckpointNAV { fee_claim: Option<FeeClaimMode> }
}

pub type ManagedLogicRedeemer {
  ManagedLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    state_input_ref: OutputReference,
    state_output: Int,
    action: ManagedAction,
  }
}

pub type ConfigAction {
  /// Tag 0
  ProposeUpdate {
    update: PendingConfigUpdate,
    config_output: Int,
    added_storage_lovelace: Int,
  }
  /// Tag 1
  CancelUpdate { config_output: Int }
  /// Tag 2
  DelegateExecuteUpdate { state_input_ref: OutputReference }
  /// Tag 3
  ConfigBurnOnClose { state_input_ref: OutputReference }
}

pub type MetadataAction {
  /// Tag 0
  UpdateMetadata { metadata_output: Int }
  /// Tag 1
  MetadataBurnOnClose { state_input_ref: OutputReference }
}

pub type EpochAction {
  /// Tag 0
  SealEpoch { sealed_deposits: Int, sealed_redemptions: Int }
  /// Tag 1
  BeginRealizing
  /// Tag 2
  LockEpochReady { exit_liquidity: Int, fill_num: Int, fill_den: Int }
  /// Tag 3
  CompleteEpoch
  /// Tag 4
  AbortEpoch
}

pub type EpochLogicRedeemer {
  EpochLogicRedeemer {
    magic: ByteArray,
    wire_version: Int,
    vault_id: PolicyId,
    state_input_ref: OutputReference,
    state_output: Int,
    action: EpochAction,
  }
}
