/// Canonical domain types and CVS-WIRE-3 constants for the isolated
/// SundaeSwap V4 Tier-2 `PositionSlot` reference adapter and Mode 1 CLMM
/// valuation validators (Plutus V3).

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

pub const cvs_magic: ByteArray = #"43545653"

pub const cvs_wire_version: Int = 3

pub const token_config: ByteArray = #"434f4e464947"

pub const token_state: ByteArray = #"5354415445"

/// CIP-67/68 `(222)` user NFT asset-name label prefix used by SundaeSwap V4 pool NFTs
/// (distinct from the CIP-68 `(100)` reference NFT label prefix `000643b0`).
pub const cip68_user_nft_prefix: ByteArray = #"000de140"

pub const uqty_max: Int = 340_282_366_920_938_463_463_374_607_431_768_211_455

pub const posix_ms_max: Int = 9_007_199_254_740_991

pub const max_valuation_claims: Int = 16

pub const max_position_slots: Int = 16

pub const dir_buy: Int = 0

pub const dir_sell: Int = 1

/// Canonical CVS-WIRE-3 `Asset` (Tag 0: `Ada`, Tag 1: `NativeAsset`).
pub type Asset {
  /// Tag 0
  Ada
  /// Tag 1
  NativeAsset { policy: PolicyId, name: AssetName }
}

pub type AssetClass =
  Asset

pub type ScriptHash =
  ByteArray

/// Acyclic SundaeSwap V4 order-adapter configuration.
/// NEVER parameterized by `vault_id`, so a single deployed reference script serves
/// every CVS-3 `ManagedVault` trading `(underlying, target_asset)` through SundaeSwap V4.
pub type SundaeV4Config {
  SundaeV4Config {
    underlying: AssetClass,
    target_policy: PolicyId,
    target_name: AssetName,
    order_script: ScriptHash,
    basic_order_script: ScriptHash,
    fee_constraint_script: ScriptHash,
    basic_order_config_name: ByteArray,
    max_scooper_fee: Int,
    min_order_deposit: Int,
    max_order_lifetime_ms: Int,
  }
}

/// Acyclic SundaeSwap V4 single-band CLMM pool valuation configuration.
/// Parameterizes `sundaeswap_v4_valuation` for deterministic Mode 1 `AssetPrice` and
/// `PortfolioNAV` pricing of Tier-1 `target_asset` and all 4 Tier-2 `PositionSlot` states.
pub type SundaeV4PoolConfig {
  SundaeV4PoolConfig {
    pool_script: ScriptHash,
    pool_policy: PolicyId,
    pool_id: ByteArray,
    underlying: AssetClass,
    target_policy: PolicyId,
    target_name: AssetName,
    band_module: ScriptHash,
    fee_module: ScriptHash,
    fairness_module: ScriptHash,
    band_config_hash: ByteArray,
    fee_config_hash: ByteArray,
    band_lo: Int,
    band_hi: Int,
    band_scale: Int,
    fee_bps: Int,
    max_quote_window_ms: Int,
    order_script: ScriptHash,
    adapter_hash: ScriptHash,
  }
}

/// Adapter-private state embedded inside normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5 / `#6.126`).
/// Carried inside `BasicOrder.destination.inline_datum` on Hop 1 and forwarded verbatim onto
/// the Scoop Receipt UTxO at `Script(adapter_hash)` by SundaeSwap V4 `basic_order.withdraw`.
pub type SundaeV4SlotState {
  SundaeV4SlotState {
    direction: Int,
    offered_qty: Int,
    min_out_qty: Int,
    order_deposit: Int,
    scooper_fee: Int,
    deadline_posix_ms: Int,
  }
}

/// Withdraw-zero redeemer for `sundaeswap_v4_adapter`.
/// - On Hop 1 (`Allocate`, `Unwind(None, Some)`): `source_input_ref = None`, `order_output = Some(ix)`.
/// - On Hop 2 close (`Rebalance(Some, None)`, `Unwind(Some, None)`): `source_input_ref = Some(ref)`, `order_output = None`.
/// - On Hop 2 Sell re-post or Buy-receipt liquidation (`Unwind(Some, Some)`): `source_input_ref = Some(ref)`, `order_output = Some(ix)`.
pub type SundaeV4AdapterRedeemer {
  SundaeV4AdapterRedeemer {
    vault_id: PolicyId,
    source_input_ref: Option<OutputReference>,
    order_output: Option<Int>,
  }
}

/// Decoded SundaeSwap V4 `BasicOrder` fields validated by both adapter and valuator.
pub type DecodedBasicOrder {
  DecodedBasicOrder {
    owner_script: ScriptHash,
    dest_script: ScriptHash,
    vault_id: PolicyId,
    slot_id: ByteArray,
    adapter_hash: ScriptHash,
    slot_state: SundaeV4SlotState,
    fee: Int,
    offered_asset: AssetClass,
    offered_qty: Int,
    min_out_asset: AssetClass,
    min_out_qty: Int,
  }
}

/// Evidence supplied inside `ValuationEnvelope.evidence` for `sundaeswap_v4_valuation`.
/// `pool_ref` identifies the authentic SundaeSwap V4 CLMM Pool UTxO in `tx.reference_inputs`;
/// `clmm_counter` is the exact floor-root `k` satisfying `invariant(res0, res1, k) >= 0 && invariant(res0, res1, k + 1) < 0`.
pub type SundaeV4ValuationEvidence {
  SundaeV4ValuationEvidence {
    pool_ref: OutputReference,
    clmm_counter: Int,
  }
}

/// Compact projected CVS-3 `ConfigDatum` fields required by the SundaeSwap V4 adapter and valuator.
pub type ProjectedVaultConfig {
  ProjectedVaultConfig {
    cfg_ver: Int,
    expected_state_addr_d: Data,
    managed_logic_opt: Option<ScriptHash>,
    max_valuation_age_ms_opt: Option<Int>,
  }
}
