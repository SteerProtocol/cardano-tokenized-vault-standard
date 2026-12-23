/// Normative CVS-WIRE-3 v3.4 domain constants (matches specs/vectors/wire.cddl verbatim).

pub const magic: ByteArray = #"43545653"

pub const wire_version: Int = 3

pub const token_config: ByteArray = #"434f4e464947"

pub const token_state: ByteArray = #"5354415445"

pub const token_registry: ByteArray = #"5245474953545259"

/// CIP-67 / CIP-68 (100) Reference NFT 4-byte prefix
pub const cip67_ref_prefix: ByteArray = #"000643b0"

/// CIP-67 / CIP-68 (333) Fungible Token 4-byte prefix
pub const cip67_ft_prefix: ByteArray = #"0014df10"

pub const bps_denom: Int = 10_000

pub const max_entry_exit_bps: Int = 9_999

pub const max_mgmt_bps: Int = 2_000

pub const max_perf_bps: Int = 5_000

pub const seconds_per_year: Int = 31_557_600

pub const ms_per_year: Int = 31_557_600_000

/// BPS_DENOM * MS_PER_YEAR
pub const mgmt_fee_denom: Int = 315_576_000_000_000

/// 2^128 - 1 (handles 18-decimal tokens up to > 3.4e20 whole tokens)
pub const uqty_max: Int = 340_282_366_920_938_463_463_374_607_431_768_211_455

/// 2^53 - 1 (JS safe integer ceiling for POSIX milliseconds)
pub const posix_ms_max: Int = 9_007_199_254_740_991

pub const max_batch_hard_cap: Int = 32

pub const max_claim_delivery: Int = 32

pub const max_position_slots: Int = 16

pub const max_allowlist_entries: Int = 16

pub const max_approved_templates: Int = 16

pub const max_valuation_claims: Int = 16

// Execution mode bits
pub const mode_sync_entry: Int = 1

pub const mode_sync_exit: Int = 2

pub const mode_async_entry: Int = 4

pub const mode_async_exit: Int = 8

// Pause flag bits
pub const pause_entry: Int = 1

pub const pause_exit: Int = 2

pub const pause_strategy: Int = 4

pub const pause_async_request: Int = 8
