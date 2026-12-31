/// CIP-68 (100) reference metadata & CIP-67 prefix verification (`CVS-ECOSYSTEM §3`).
/// Enforces strict map key uniqueness (anti-duplicate-key decimal/identity spoofing),
/// lowercase hex identity key parity, and ByteArray value types for mutable display fields.

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/primitive/bytearray
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Output}
use cvs/types.{Ada, Asset, NativeAsset}

pub const key_name: ByteArray = "name"

pub const key_ticker: ByteArray = "ticker"

pub const key_description: ByteArray = "description"

pub const key_logo: ByteArray = "logo"

pub const key_image: ByteArray = "image"

pub const key_url: ByteArray = "url"

pub const key_decimals: ByteArray = "decimals"

pub const key_cvs_standard: ByteArray = "cvs_standard"

pub const key_vault_id: ByteArray = "vault_id"

pub const key_underlying_policy: ByteArray = "underlying_policy"

pub const key_underlying_name: ByteArray = "underlying_name"

pub const key_factory_policy: ByteArray = "factory_policy"

/// Keys locked strictly immutable on `MetadataAction::UpdateMetadata` (prevents 10^12x decimal spoofing!).
pub const immutable_keys: List<ByteArray> =
  [
    key_decimals,
    key_cvs_standard,
    key_vault_id,
    key_underlying_policy,
    key_underlying_name,
    key_factory_policy,
  ]

/// Pure-ByteArray lowercase hex encoder (`"" -> ""`, `0x0a -> "0a"`).
/// Avoids `aiken-lang/stdlib v3.1.0` `bytearray.to_hex` (which emits UPPERCASE String!).
fn do_lower_hex(b: ByteArray, cursor: Int, acc: ByteArray) -> ByteArray {
  if cursor < 0 {
    acc
  } else {
    let byte = builtin.index_bytearray(b, cursor)
    let hi = byte / 16
    let lo = byte % 16
    let hi_c =
      if hi < 10 {
        hi + 48
      } else {
        hi + 87
      }
    let lo_c =
      if lo < 10 {
        lo + 48
      } else {
        lo + 87
      }
    do_lower_hex(
      b,
      cursor - 1,
      builtin.cons_bytearray(hi_c, builtin.cons_bytearray(lo_c, acc)),
    )
  }
}

pub fn to_lower_hex(b: ByteArray) -> ByteArray {
  do_lower_hex(b, builtin.length_of_bytearray(b) - 1, "")
}

/// Verify structural validity of a CIP-68 inline datum `Constr 0 [map, 1, extra]`.
/// Enforces strict key uniqueness (prevents duplicate-key last-write-wins spoofing) and ByteArray keys.
pub fn decode_cip68_map(out: Output) -> Pairs<Data, Data> {
  expect InlineDatum(raw) = out.datum
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == 0
  expect [map_d, ver_d, _extra_d] = fields
  expect ver: Int = ver_d
  expect ver == 1
  let m = builtin.un_map_data(map_d)
  let ks = pairs.keys(m)
  expect list.length(list.unique(ks)) == list.length(ks)
  expect
    list.all(
      ks,
      fn(k) {
        expect _: ByteArray = k
        True
      },
    )
  m
}

fn require_bytes_key(m: Pairs<Data, Data>, k: ByteArray) -> Data {
  let kd: Data = k
  expect Some(v) = pairs.get_first(m, kd)
  expect _: ByteArray = v
  v
}

/// Verify required mutable display keys (`name`, `ticker`, `description`, `logo`) are ByteArrays,
/// optional `image` matches `logo`, and optional `url` is ByteArray.
pub fn valid_mutable_fields(m: Pairs<Data, Data>) -> Bool {
  expect _: Data = require_bytes_key(m, key_name)
  expect _: Data = require_bytes_key(m, key_ticker)
  expect _: Data = require_bytes_key(m, key_description)
  let logo_v = require_bytes_key(m, key_logo)
  let img_k: Data = key_image
  let img_ok =
    when pairs.get_first(m, img_k) is {
      None -> True
      Some(img_v) -> img_v == logo_v
    }
  let url_k: Data = key_url
  let url_ok =
    when pairs.get_first(m, url_k) is {
      None -> True
      Some(url_v) -> {
        expect _: ByteArray = url_v
        True
      }
    }
  img_ok && url_ok
}

/// Complete CIP-68 `(100)` genesis metadata map validation (`CVS-ECOSYSTEM §3.1`):
/// checks mutable display keys, `decimals` in `0..18`, and all 5 lowercase-hex CVS-3 identity keys.
pub fn valid_cip68_genesis_map(
  m: Pairs<Data, Data>,
  vault_id: PolicyId,
  underlying: Asset,
  factory_policy: Option<PolicyId>,
) -> Bool {
  expect valid_mutable_fields(m)
  let dec_k: Data = key_decimals
  expect Some(dec_d) = pairs.get_first(m, dec_k)
  expect dec: Int = dec_d
  let std_k: Data = key_cvs_standard
  let std_v: Data = "CVS-3"
  let vid_k: Data = key_vault_id
  let vid_v: Data = to_lower_hex(vault_id)
  let upol_k: Data = key_underlying_policy
  let uname_k: Data = key_underlying_name
  let (exp_upol, exp_uname): (Data, Data) =
    when underlying is {
      Ada -> {
        let empty: Data = ""
        (empty, empty)
      }
      NativeAsset { policy, name } -> {
        let p_d: Data = to_lower_hex(policy)
        let n_d: Data = to_lower_hex(name)
        (p_d, n_d)
      }
    }
  let fp_k: Data = key_factory_policy
  let exp_fp: Data =
    when factory_policy is {
      None -> {
        let empty: Data = ""
        empty
      }
      Some(fp) -> {
        let fp_d: Data = to_lower_hex(fp)
        fp_d
      }
    }
  and {
    dec >= 0 && dec <= 18,
    pairs.get_first(m, std_k) == Some(std_v),
    pairs.get_first(m, vid_k) == Some(vid_v),
    pairs.get_first(m, upol_k) == Some(exp_upol),
    pairs.get_first(m, uname_k) == Some(exp_uname),
    pairs.get_first(m, fp_k) == Some(exp_fp),
  }
}

/// Verify `UpdateMetadata` preserves all immutable keys (`decimals` + 5 CVS identity keys) verbatim.
pub fn immutable_keys_preserved(
  old_map: Pairs<Data, Data>,
  new_map: Pairs<Data, Data>,
) -> Bool {
  list.all(
    immutable_keys,
    fn(k) {
      let kd: Data = k
      pairs.get_first(old_map, kd) == pairs.get_first(new_map, kd)
    },
  )
}

pub fn valid_share_label(label: ByteArray) -> Bool {
  let len = bytearray.length(label)
  len >= 1 && len <= 28
}
