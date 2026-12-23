/// Canonical domain types and CVS-WIRE-3 constants for the isolated
/// Liqwid V2 qToken reference adapter and Mode 1 valuation validators.

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

pub const cvs_magic: ByteArray = #"43545653"

pub const cvs_wire_version: Int = 3

pub const token_config: ByteArray = #"434f4e464947"

pub const token_state: ByteArray = #"5354415445"

pub const uqty_max: Int = 340_282_366_920_938_463_463_374_607_431_768_211_455

pub const posix_ms_max: Int = 9_007_199_254_740_991

pub const max_valuation_claims: Int = 16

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

/// Acyclic Liqwid V2 market parameterization shared by BOTH `liqwid_adapter`
/// and `liqwid_valuation`. NEVER takes a vault's `vault_id` so a single deployed
/// reference script pair serves every CVS-3 vault using that Liqwid market.
pub type LiqwidMarketConfig {
  LiqwidMarketConfig {
    underlying: AssetClass,
    qtoken_policy: PolicyId,
    action_token_policy: PolicyId,
    state_script: ScriptHash,
    state_token_policy: PolicyId,
    params_script: ScriptHash,
    params_token_policy: PolicyId,
  }
}

/// Withdraw-zero redeemer for `liqwid_adapter`.
/// Explicitly identifies the vault being operated on and the Liqwid `Action` UTxO indices.
pub type LiqwidAdapterRedeemer {
  LiqwidAdapterRedeemer {
    vault_id: PolicyId,
    action_input_ref: OutputReference,
    action_output: Int,
  }
}

/// Decoded subset of a Mainnet Liqwid V2 `MarketState` datum (Plutus `ListData`, length 11).
pub type LiqwidMarketState {
  LiqwidMarketState {
    last_batch_ms: Int,
    rate_num: Int,
    rate_den: Int,
    min_ada: Int,
  }
}

/// Decoded subset of a Mainnet Liqwid V2 `MarketParams` datum (Plutus `ListData`, length 36).
pub type LiqwidMarketParams {
  LiqwidMarketParams {
    min_value: Int,
    max_batch_ms: Int,
    action_script: ScriptHash,
  }
}

/// Decoded Mainnet Liqwid V2 `Action` datum (Plutus `ListData` length 2: `[[cash, q, a, b, c], marker]`).
pub type LiqwidActionDatum {
  LiqwidActionDatum {
    cash_delta: Int,
    q_delta: Int,
    a: Int,
    b: Int,
    c: Int,
    marker: Int,
  }
}

/// Compact projected CVS-3 `ConfigDatum` fields required by the Liqwid adapter and valuator.
pub type ProjectedVaultConfig {
  ProjectedVaultConfig {
    cfg_ver: Int,
    expected_state_addr_d: Data,
    managed_logic_opt: Option<ScriptHash>,
    max_valuation_age_ms_opt: Option<Int>,
  }
}
