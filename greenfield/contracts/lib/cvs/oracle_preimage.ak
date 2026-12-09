/// Canonical CVS-WIRE-3 v3.4 fixed-width big-endian binary preimage encoders
/// for Mode 2 (`StrategyNonceExternal`) and Mode 3 (`EpochAttested`) off-chain
/// Ed25519 NAV attestations (`CVS-MANAGED.md §4.6 & §4.7`).
///
/// Uses Plutus V3 CIP-121 `builtin.integer_to_bytearray(True, width, n)` and
/// `builtin.blake2b_256` to eliminate CBOR encoding malleability.

use aiken/builtin
use cardano/assets.{PolicyId}
use cvs/math
use cvs/types.{Ada, Asset, NativeAsset}

/// Domain separator `"CVS/NET/v3\0"` (11 bytes, ASCII + NUL).
pub const domain_net: ByteArray = #"4356532f4e45542f763300"

/// Domain separator `"CVS/NAV/EXT/v3\0"` (15 bytes, ASCII + NUL).
pub const domain_nav_ext: ByteArray = #"4356532f4e41562f4558542f763300"

/// Domain separator `"CVS/NAV/EPOCH/v3\0"` (17 bytes, ASCII + NUL).
pub const domain_nav_epoch: ByteArray = #"4356532f4e41562f45504f43482f763300"

const u32_max: Int = 4_294_967_295

const u64_max: Int = 18_446_744_073_709_551_615

/// Compute `network_domain = Blake2b-256("CVS/NET/v3\0" || u32be(network_magic))`.
pub fn compute_network_domain(network_magic: Int) -> ByteArray {
  expect network_magic >= 0 && network_magic <= u32_max
  builtin.blake2b_256(
    builtin.append_bytearray(
      domain_net,
      builtin.integer_to_bytearray(True, 4, network_magic),
    ),
  )
}

/// Encode `Asset` in canonical binary form:
/// - `Ada` -> `0x00` (1 byte)
/// - `NativeAsset(policy, name)` -> `0x01 || policy (28B) || u8(len(name)) || name (0..32B)`
pub fn encode_asset_preimage(asset: Asset) -> ByteArray {
  when asset is {
    Ada -> #"00"
    NativeAsset { policy, name } -> {
      let nlen = builtin.length_of_bytearray(name)
      expect builtin.length_of_bytearray(policy) == 28 && nlen <= 32
      builtin.append_bytearray(
        #"01",
        builtin.append_bytearray(
          policy,
          builtin.append_bytearray(
            builtin.integer_to_bytearray(True, 1, nlen),
            name,
          ),
        ),
      )
    }
  }
}

/// Encode unsigned 64-bit big-endian integer (8 bytes, `0 <= n <= 2^64 - 1`).
pub fn encode_u64be(n: Int) -> ByteArray {
  expect n >= 0 && n <= u64_max
  builtin.integer_to_bytearray(True, 8, n)
}

/// Encode unsigned 128-bit big-endian integer (16 bytes, `0 <= n <= uqty_max`).
pub fn encode_u128be(n: Int) -> ByteArray {
  expect math.valid_uqty(n)
  builtin.integer_to_bytearray(True, 16, n)
}

/// Encode signed 128-bit magnitude big-endian integer (17 bytes):
/// `0x00 || u128be(n)` if `n >= 0`, else `0x01 || u128be(-n)`.
pub fn encode_s128be(n: Int) -> ByteArray {
  expect math.valid_sqty(n)
  if n >= 0 {
    builtin.append_bytearray(#"00", builtin.integer_to_bytearray(True, 16, n))
  } else {
    builtin.append_bytearray(#"01", builtin.integer_to_bytearray(True, 16, -n))
  }
}

/// Shared tail shared by Mode 2 and Mode 3 preimages:
/// `u128be(strategy_nonce) || u64be(valid_from) || u64be(valid_to) || u128be(gross_assets) || u128be(total_liabilities) || s128be(net_equity)`.
fn encode_nav_tail(
  strategy_nonce: Int,
  valid_from: Int,
  valid_to: Int,
  gross_assets: Int,
  total_liabilities: Int,
  net_equity: Int,
) -> ByteArray {
  builtin.append_bytearray(
    encode_u128be(strategy_nonce),
    builtin.append_bytearray(
      encode_u64be(valid_from),
      builtin.append_bytearray(
        encode_u64be(valid_to),
        builtin.append_bytearray(
          encode_u128be(gross_assets),
          builtin.append_bytearray(
            encode_u128be(total_liabilities),
            encode_s128be(net_equity),
          ),
        ),
      ),
    ),
  )
}

/// Shared prefix for Mode 2 and Mode 3 preimages:
/// `domain || network_domain (32B) || vault_id (28B) || encode_asset_preimage(denom_asset)`.
fn encode_nav_header(
  domain: ByteArray,
  network_domain: ByteArray,
  vault_id: PolicyId,
  denom_asset: Asset,
) -> ByteArray {
  expect builtin.length_of_bytearray(network_domain) == 32
  expect builtin.length_of_bytearray(vault_id) == 28
  builtin.append_bytearray(
    domain,
    builtin.append_bytearray(
      network_domain,
      builtin.append_bytearray(vault_id, encode_asset_preimage(denom_asset)),
    ),
  )
}

/// Compute Mode 2 (`StrategyNonceExternal`) 32-byte Blake2b-256 signing digest (`CVS-MANAGED.md §4.6.A`).
pub fn hash_mode2_nav_claim(
  network_domain: ByteArray,
  vault_id: PolicyId,
  denom_asset: Asset,
  strategy_nonce: Int,
  valid_from: Int,
  valid_to: Int,
  gross_assets: Int,
  total_liabilities: Int,
  net_equity: Int,
) -> ByteArray {
  let header =
    encode_nav_header(domain_nav_ext, network_domain, vault_id, denom_asset)
  let tail =
    encode_nav_tail(
      strategy_nonce,
      valid_from,
      valid_to,
      gross_assets,
      total_liabilities,
      net_equity,
    )
  builtin.blake2b_256(builtin.append_bytearray(header, tail))
}

/// Compute Mode 3 (`EpochAttested`) 32-byte Blake2b-256 signing digest (`CVS-MANAGED.md §4.7`).
pub fn hash_mode3_nav_claim(
  network_domain: ByteArray,
  vault_id: PolicyId,
  denom_asset: Asset,
  epoch_id: Int,
  sealed_seq: Int,
  strategy_nonce: Int,
  valid_from: Int,
  valid_to: Int,
  gross_assets: Int,
  total_liabilities: Int,
  net_equity: Int,
) -> ByteArray {
  let header =
    encode_nav_header(domain_nav_epoch, network_domain, vault_id, denom_asset)
  let epoch_part =
    builtin.append_bytearray(encode_u128be(epoch_id), encode_u128be(sealed_seq))
  let tail =
    encode_nav_tail(
      strategy_nonce,
      valid_from,
      valid_to,
      gross_assets,
      total_liabilities,
      net_equity,
    )
  builtin.blake2b_256(
    builtin.append_bytearray(
      header,
      builtin.append_bytearray(epoch_part, tail),
    ),
  )
}
