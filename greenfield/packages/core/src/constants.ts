// CVS-WIRE-3 canonical protocol constants (matches lib/cvs/constants.ak & wire.cddl verbatim)
// STRICT: Zero Node globals, zero WASM.

export const CVS_MAGIC_HEX = "43545653"; // "CTVS"
export const CVS_MAGIC_BYTES = Object.freeze([0x43, 0x54, 0x56, 0x53] as const);
export function cvsMagicBytes(): Uint8Array {
  return new Uint8Array(CVS_MAGIC_BYTES);
}
export const CVS_WIRE_VERSION = 3;

export const BPS_DENOM = 10_000n;
export const MS_PER_YEAR = 31_557_600_000n;
export const MGMT_FEE_DENOM = 315_576_000_000_000n;

export const UQTY_MAX = (1n << 128n) - 1n;
export const SQTY_MIN = -UQTY_MAX;
export const SQTY_MAX = UQTY_MAX;
export const POSIX_MS_MAX = 9_007_199_254_740_991n; // 2^53 - 1

export const MAX_ENTRY_EXIT_BPS = 9_999n;
export const MAX_MGMT_BPS = 2_000n;
export const MAX_PERF_BPS = 5_000n;
export const MAX_NAV_DEV_BPS = 9_999n;

export const MAX_BATCH_HARD_CAP = 32;
export const MAX_CLAIMS_PER_TX = 32;
export const MAX_VALUATION_CLAIMS = 16;
export const MAX_TEMPLATES = 16;
export const MAX_METADATA_URI_BYTES = 1024;
export const MAX_CIP68_DECIMALS = 18;

// Beacon token names (UTF-8 hex)
export const TOKEN_CONFIG_HEX = "434f4e464947"; // "CONFIG"
export const TOKEN_STATE_HEX = "5354415445"; // "STATE"
export const TOKEN_REGISTRY_HEX = "5245474953545259"; // "REGISTRY"

// CIP-67 4-byte asset-name prefixes
export const CIP67_REF_PREFIX_HEX = "000643b0"; // (100) Reference NFT
export const CIP67_FT_PREFIX_HEX = "0014df10"; // (333) Fungible Share Token

// Execution mode bits (terms.execution_modes: 3..15)
export const MODE_SYNC_ENTRY = 1;
export const MODE_SYNC_EXIT = 2;
export const MODE_ASYNC_ENTRY = 4;
export const MODE_ASYNC_EXIT = 8;

// Pause flag bits (PauseState.flags: 1..15)
export const PAUSE_ENTRY = 1;
export const PAUSE_EXIT = 2;
export const PAUSE_STRATEGY = 4;
export const PAUSE_ASYNC_REQUEST = 8;

// CVS-WIRE-3 top-level datum constructor tags (wire.cddl §3)
export const DATUM_TAGS = {
  ConfigDatum: 0,
  StateDatum: 1,
  RequestDatum: 2,
  ClaimDatum: 3,
  RegistryDatum: 4,
  PositionSlotDatum: 5,
  RequestEscrowDatum: 6,
  ClaimEscrowDatum: 7, // Canonical CBOR tag #6.1280
} as const;
