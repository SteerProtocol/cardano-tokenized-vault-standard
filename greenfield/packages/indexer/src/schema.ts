// CVS-WIRE-3 Normalized Relational Schema (16 normative tables, CVS-ECOSYSTEM §6.2 + O2 nav_snapshot_deps & spent_nav_dep_utxos)
// and canonical address / credential / RoleAuth helpers.

import {
  bytesToHex,
  hexToBytes,
  type Address,
  type Credential,
  type Hash28,
  type Hash32,
  type HexString,
  type RoleAuth,
} from "@cvs/core";
import {
  bech32Encode,
  decodeCardanoAddressHex,
  decodeRewardAccountHex,
  encodeCardanoAddressHex,
  type CardanoNetworkId,
  type DecodedRewardAccount,
} from "@cvs/tx";

// ----------------------------------------------------------------------------
// Table Names & Primary Keys (for generic rollback undo logging)
// ----------------------------------------------------------------------------

export type RollbackTableName =
  | "factory_registries"
  | "vaults"
  | "vault_configs"
  | "vault_states"
  | "requests"
  | "claims"
  | "share_utxos"
  | "share_holders"
  | "cip113_custody_utxos"
  | "position_slots"
  | "nav_snapshots"
  | "nav_snapshot_deps"
  | "spent_nav_dep_utxos"
  | "metadata_cip68";

export const TABLE_PRIMARY_KEYS: Readonly<Record<RollbackTableName, readonly string[]>> = {
  factory_registries: ["factory_policy"],
  vaults: ["vault_id"],
  vault_configs: ["vault_id", "config_version"],
  vault_states: ["vault_id", "sequence"],
  requests: ["request_ref"],
  claims: ["claim_ref"],
  share_utxos: ["utxo_ref", "vault_id"],
  share_holders: ["vault_id", "holder_credential"],
  cip113_custody_utxos: ["utxo_ref"],
  position_slots: ["vault_id", "slot_id"],
  nav_snapshots: ["id"],
  nav_snapshot_deps: ["snapshot_id", "utxo_ref"],
  spent_nav_dep_utxos: ["utxo_ref"],
  metadata_cip68: ["vault_id"],
};

export const ALL_SCHEMA_TABLE_NAMES = [
  "block_cursors",
  "rollback_log",
  "factory_registries",
  "vaults",
  "vault_configs",
  "vault_states",
  "requests",
  "claims",
  "share_utxos",
  "share_holders",
  "cip113_custody_utxos",
  "position_slots",
  "nav_snapshots",
  "nav_snapshot_deps",
  "spent_nav_dep_utxos",
  "metadata_cip68",
] as const;

// ----------------------------------------------------------------------------
// Normative 16-Table SQLite DDL (CVS-ECOSYSTEM §6.2 + O2 nav_snapshot_deps & spent_nav_dep_utxos)
// All 128-bit quantities are stored strictly as canonical base-10 TEXT strings.
// ----------------------------------------------------------------------------

export const SCHEMA_DDL = `
-- 1. block_cursors
CREATE TABLE IF NOT EXISTS block_cursors (
  slot INTEGER PRIMARY KEY,
  block_hash TEXT NOT NULL,
  block_height INTEGER NOT NULL,
  is_checkpoint INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 2. rollback_log
CREATE TABLE IF NOT EXISTS rollback_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_slot INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_pk TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  prev_row_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_rollback_log_block_slot ON rollback_log(block_slot);

-- 3. factory_registries
CREATE TABLE IF NOT EXISTS factory_registries (
  factory_policy TEXT PRIMARY KEY,
  utxo_tx_id TEXT NOT NULL,
  utxo_index INTEGER NOT NULL,
  admin_json TEXT NOT NULL,
  deployer_json TEXT,
  approved_templates_json TEXT NOT NULL,
  metadata_uri TEXT NOT NULL,
  registry_cbor TEXT NOT NULL,
  created_slot INTEGER NOT NULL,
  updated_slot INTEGER NOT NULL
);

-- 4. vaults
CREATE TABLE IF NOT EXISTS vaults (
  vault_id TEXT PRIMARY KEY,
  factory_policy TEXT,
  template_version INTEGER,
  seed_tx_id TEXT NOT NULL,
  seed_index INTEGER NOT NULL,
  underlying_policy TEXT,
  underlying_name TEXT,
  underlying_cip113_json TEXT,
  share_profile_kind TEXT NOT NULL,
  share_asset_policy TEXT NOT NULL,
  share_asset_name TEXT NOT NULL,
  ref_nft_name TEXT,
  accounting_profile_kind TEXT NOT NULL,
  execution_modes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
  created_slot INTEGER NOT NULL,
  updated_slot INTEGER NOT NULL,
  closed_slot INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vaults_factory_policy ON vaults(factory_policy);
CREATE INDEX IF NOT EXISTS idx_vaults_underlying ON vaults(underlying_policy, underlying_name);
CREATE INDEX IF NOT EXISTS idx_vaults_share_asset ON vaults(share_asset_policy, share_asset_name);

-- 5. vault_configs
CREATE TABLE IF NOT EXISTS vault_configs (
  vault_id TEXT NOT NULL,
  config_version INTEGER NOT NULL,
  utxo_tx_id TEXT NOT NULL,
  utxo_index INTEGER NOT NULL,
  terms_json TEXT NOT NULL,
  modules_json TEXT NOT NULL,
  governance_json TEXT NOT NULL,
  pending_update_json TEXT,
  storage_lovelace TEXT NOT NULL,
  config_cbor TEXT NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 1,
  slot INTEGER NOT NULL,
  PRIMARY KEY (vault_id, config_version)
);
CREATE INDEX IF NOT EXISTS idx_vault_configs_current ON vault_configs(vault_id, is_current);

-- 6. vault_states
CREATE TABLE IF NOT EXISTS vault_states (
  vault_id TEXT NOT NULL,
  sequence TEXT NOT NULL,
  config_version INTEGER NOT NULL,
  utxo_tx_id TEXT NOT NULL,
  utxo_index INTEGER NOT NULL,
  idle_assets TEXT NOT NULL,
  economic_supply TEXT NOT NULL,
  storage_lovelace TEXT NOT NULL,
  health_kind TEXT NOT NULL,
  close_after INTEGER,
  health_insolvent INTEGER,
  pause_flags INTEGER,
  pause_expires_at INTEGER,
  fees_json TEXT,
  managed_json TEXT,
  epoch_json TEXT,
  state_cbor TEXT NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 1,
  slot INTEGER NOT NULL,
  PRIMARY KEY (vault_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_vault_states_current ON vault_states(vault_id, is_current);

-- 7. requests
CREATE TABLE IF NOT EXISTS requests (
  request_ref TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  parent_request_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'settled', 'cancelled', 'expired_refunded')),
  controller_json TEXT NOT NULL,
  refund_address TEXT NOT NULL,
  deadline_posix_ms INTEGER NOT NULL,
  body_valid INTEGER NOT NULL,
  value_valid INTEGER NOT NULL,
  utxo_value_json TEXT NOT NULL,
  config_version INTEGER,
  kind TEXT,
  offered TEXT,
  minimum_output TEXT,
  receiver TEXT,
  delivery_mode TEXT,
  carry_lovelace TEXT,
  settler_fee TEXT,
  allow_partial_fill INTEGER,
  epoch_id TEXT,
  created_slot INTEGER NOT NULL,
  resolved_slot INTEGER,
  resolved_tx_id TEXT,
  raw_datum_cbor TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_vault_status ON requests(vault_id, status);
CREATE INDEX IF NOT EXISTS idx_requests_vault_controller ON requests(vault_id, controller_json);
CREATE INDEX IF NOT EXISTS idx_requests_vault_receiver ON requests(vault_id, receiver);
CREATE INDEX IF NOT EXISTS idx_requests_vault_epoch ON requests(vault_id, epoch_id);
CREATE INDEX IF NOT EXISTS idx_requests_parent ON requests(parent_request_ref);

-- 8. claims
CREATE TABLE IF NOT EXISTS claims (
  claim_ref TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  request_ref TEXT NOT NULL,
  state_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unclaimed', 'delivered')),
  asset_policy TEXT,
  asset_name TEXT,
  economic_quantity TEXT NOT NULL,
  receiver TEXT NOT NULL,
  carried_lovelace TEXT NOT NULL,
  created_slot INTEGER NOT NULL,
  delivered_slot INTEGER,
  delivered_tx_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_claims_vault_status ON claims(vault_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_vault_receiver ON claims(vault_id, receiver);

-- 9. share_utxos
CREATE TABLE IF NOT EXISTS share_utxos (
  utxo_ref TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  holder_credential TEXT NOT NULL,
  share_policy TEXT NOT NULL,
  share_asset_name TEXT NOT NULL,
  quantity TEXT NOT NULL,
  address_bech32 TEXT NOT NULL,
  created_slot INTEGER NOT NULL,
  spent_slot INTEGER,
  PRIMARY KEY (utxo_ref, vault_id)
);
CREATE INDEX IF NOT EXISTS idx_share_utxos_vault_holder ON share_utxos(vault_id, holder_credential);
CREATE INDEX IF NOT EXISTS idx_share_utxos_spent ON share_utxos(spent_slot);

-- 10. share_holders
CREATE TABLE IF NOT EXISTS share_holders (
  vault_id TEXT NOT NULL,
  holder_credential TEXT NOT NULL,
  balance TEXT NOT NULL,
  updated_slot INTEGER NOT NULL,
  PRIMARY KEY (vault_id, holder_credential)
);

-- 11. cip113_custody_utxos
CREATE TABLE IF NOT EXISTS cip113_custody_utxos (
  utxo_ref TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('vault_custody', 'request_escrow', 'claim_escrow')),
  paired_ref TEXT,
  programmable_logic_base TEXT NOT NULL,
  stake_script_hash TEXT NOT NULL,
  asset_policy TEXT NOT NULL,
  asset_name TEXT NOT NULL,
  quantity TEXT NOT NULL,
  lovelace TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unspent', 'spent')),
  created_slot INTEGER NOT NULL,
  spent_slot INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cip113_custody_vault_role_status ON cip113_custody_utxos(vault_id, role, status);
CREATE INDEX IF NOT EXISTS idx_cip113_custody_paired ON cip113_custody_utxos(paired_ref);

-- 12. position_slots
CREATE TABLE IF NOT EXISTS position_slots (
  vault_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  adapter_hash TEXT NOT NULL,
  deployed_principal TEXT NOT NULL,
  deadline_posix_ms INTEGER,
  slot_utxo_ref TEXT,
  adapter_state_cbor TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  opened_slot INTEGER NOT NULL,
  closed_slot INTEGER,
  PRIMARY KEY (vault_id, slot_id)
);
CREATE INDEX IF NOT EXISTS idx_position_slots_utxo ON position_slots(slot_utxo_ref);

-- 13. nav_snapshots
CREATE TABLE IF NOT EXISTS nav_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id TEXT NOT NULL,
  basis_kind TEXT NOT NULL CHECK (basis_kind IN ('onchain_snapshot', 'strategy_nonce_external', 'epoch_attested')),
  basis_key TEXT NOT NULL,
  strategy_nonce TEXT NOT NULL,
  as_of_slot INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  gross_assets TEXT NOT NULL,
  total_liabilities TEXT NOT NULL,
  net_equity TEXT NOT NULL,
  idle_assets TEXT NOT NULL,
  economic_supply TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('direct', 'onchain_valuation', 'pull_oracle', 'epoch_attested')),
  positions_json TEXT,
  envelope_cbor TEXT,
  invalidated_slot INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nav_snapshots_vault_nonce ON nav_snapshots(vault_id, strategy_nonce, id);
CREATE INDEX IF NOT EXISTS idx_nav_snapshots_slot ON nav_snapshots(as_of_slot);

-- 14. metadata_cip68
CREATE TABLE IF NOT EXISTS metadata_cip68 (
  vault_id TEXT PRIMARY KEY,
  ref_utxo_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'burned')),
  version INTEGER NOT NULL,
  name TEXT,
  ticker TEXT,
  decimals INTEGER,
  description TEXT,
  logo TEXT,
  image TEXT,
  url TEXT,
  raw_metadata_json TEXT,
  cip25_fallback_json TEXT,
  updated_slot INTEGER NOT NULL
);

-- 15. nav_snapshot_deps
CREATE TABLE IF NOT EXISTS nav_snapshot_deps (
  snapshot_id INTEGER NOT NULL,
  utxo_ref TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, utxo_ref)
);
CREATE INDEX IF NOT EXISTS idx_nav_snapshot_deps_utxo ON nav_snapshot_deps(utxo_ref);

-- 16. spent_nav_dep_utxos
CREATE TABLE IF NOT EXISTS spent_nav_dep_utxos (
  utxo_ref TEXT PRIMARY KEY,
  spent_slot INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spent_nav_dep_utxos_slot ON spent_nav_dep_utxos(spent_slot);
`;

// ----------------------------------------------------------------------------
// Row Interfaces (1-to-1 with SQLite columns)
// ----------------------------------------------------------------------------

export interface BlockCursorRow {
  readonly slot: number;
  readonly block_hash: Hash32;
  readonly block_height: number;
  readonly is_checkpoint: number;
  readonly created_at: string;
}

export interface RollbackLogRow {
  readonly id: number;
  readonly block_slot: number;
  readonly block_hash: Hash32;
  readonly table_name: RollbackTableName;
  readonly row_pk: string;
  readonly op: "INSERT" | "UPDATE" | "DELETE";
  readonly prev_row_json: string | null;
}

export interface FactoryRegistryRow {
  readonly factory_policy: Hash28;
  readonly utxo_tx_id: Hash32;
  readonly utxo_index: number;
  readonly admin_json: string;
  readonly deployer_json: string | null;
  readonly approved_templates_json: string;
  readonly metadata_uri: string;
  readonly registry_cbor: HexString;
  readonly created_slot: number;
  readonly updated_slot: number;
}

export interface VaultRow {
  readonly vault_id: Hash28;
  readonly factory_policy: Hash28 | null;
  readonly template_version: number | null;
  readonly seed_tx_id: Hash32;
  readonly seed_index: number;
  readonly underlying_policy: Hash28 | null;
  readonly underlying_name: HexString | null;
  readonly underlying_cip113_json: string | null;
  readonly share_profile_kind: "cip68_default" | "cip113_programmable";
  readonly share_asset_policy: Hash28;
  readonly share_asset_name: HexString;
  readonly ref_nft_name: HexString | null;
  readonly accounting_profile_kind: "direct_custody" | "managed_vault";
  readonly execution_modes: number;
  readonly status: "active" | "closed";
  readonly created_slot: number;
  readonly updated_slot: number;
  readonly closed_slot: number | null;
}

export interface VaultConfigRow {
  readonly vault_id: Hash28;
  readonly config_version: number;
  readonly utxo_tx_id: Hash32;
  readonly utxo_index: number;
  readonly terms_json: string;
  readonly modules_json: string;
  readonly governance_json: string;
  readonly pending_update_json: string | null;
  readonly storage_lovelace: string;
  readonly config_cbor: HexString;
  readonly is_current: number;
  readonly slot: number;
}

export interface VaultStateRow {
  readonly vault_id: Hash28;
  readonly sequence: string;
  readonly config_version: number;
  readonly utxo_tx_id: Hash32;
  readonly utxo_index: number;
  readonly idle_assets: string;
  readonly economic_supply: string;
  readonly storage_lovelace: string;
  readonly health_kind: "Healthy" | "Impaired" | "Insolvent" | "Closing";
  readonly close_after: number | null;
  readonly health_insolvent: number | null;
  readonly pause_flags: number | null;
  readonly pause_expires_at: number | null;
  readonly fees_json: string | null;
  readonly managed_json: string | null;
  readonly epoch_json: string | null;
  readonly state_cbor: HexString;
  readonly is_current: number;
  readonly slot: number;
}

export interface RequestRow {
  readonly request_ref: string;
  readonly vault_id: Hash28;
  readonly parent_request_ref: string | null;
  readonly status: "open" | "settled" | "cancelled" | "expired_refunded";
  readonly controller_json: string;
  readonly refund_address: string;
  readonly deadline_posix_ms: number;
  readonly body_valid: number;
  readonly value_valid: number;
  readonly utxo_value_json: string;
  readonly config_version: number | null;
  readonly kind: "deposit" | "redeem" | null;
  readonly offered: string | null;
  readonly minimum_output: string | null;
  readonly receiver: string | null;
  readonly delivery_mode: "funded_claim" | "direct_delivery" | null;
  readonly carry_lovelace: string | null;
  readonly settler_fee: string | null;
  readonly allow_partial_fill: number | null;
  readonly epoch_id: string | null;
  readonly created_slot: number;
  readonly resolved_slot: number | null;
  readonly resolved_tx_id: Hash32 | null;
  readonly raw_datum_cbor: HexString;
}

export interface ClaimRow {
  readonly claim_ref: string;
  readonly vault_id: Hash28;
  readonly request_ref: string;
  readonly state_ref: string;
  readonly status: "unclaimed" | "delivered";
  readonly asset_policy: Hash28 | null;
  readonly asset_name: HexString | null;
  readonly economic_quantity: string;
  readonly receiver: string;
  readonly carried_lovelace: string;
  readonly created_slot: number;
  readonly delivered_slot: number | null;
  readonly delivered_tx_id: Hash32 | null;
}

export interface ShareUtxoRow {
  readonly utxo_ref: string;
  readonly vault_id: Hash28;
  readonly holder_credential: string;
  readonly share_policy: Hash28;
  readonly share_asset_name: HexString;
  readonly quantity: string;
  readonly address_bech32: string;
  readonly created_slot: number;
  readonly spent_slot: number | null;
}

export interface ShareHolderRow {
  readonly vault_id: Hash28;
  readonly holder_credential: string;
  readonly balance: string;
  readonly updated_slot: number;
}

export interface Cip113CustodyUtxoRow {
  readonly utxo_ref: string;
  readonly vault_id: Hash28;
  readonly role: "vault_custody" | "request_escrow" | "claim_escrow";
  readonly paired_ref: string | null;
  readonly programmable_logic_base: Hash28;
  readonly stake_script_hash: Hash28;
  readonly asset_policy: Hash28;
  readonly asset_name: HexString;
  readonly quantity: string;
  readonly lovelace: string;
  readonly status: "unspent" | "spent";
  readonly created_slot: number;
  readonly spent_slot: number | null;
}

export interface PositionSlotRow {
  readonly vault_id: Hash28;
  readonly slot_id: Hash32;
  readonly adapter_hash: Hash28;
  readonly deployed_principal: string;
  readonly deadline_posix_ms: number | null;
  readonly slot_utxo_ref: string | null;
  readonly adapter_state_cbor: HexString | null;
  readonly status: "open" | "closed";
  readonly opened_slot: number;
  readonly closed_slot: number | null;
}

export interface NavSnapshotRow {
  readonly id: number;
  readonly vault_id: Hash28;
  readonly basis_kind: "onchain_snapshot" | "strategy_nonce_external" | "epoch_attested";
  readonly basis_key: string;
  readonly strategy_nonce: string;
  readonly as_of_slot: number;
  readonly valid_from: number | null;
  readonly valid_to: number | null;
  readonly gross_assets: string;
  readonly total_liabilities: string;
  readonly net_equity: string;
  readonly idle_assets: string;
  readonly economic_supply: string;
  readonly provenance: "direct" | "onchain_valuation" | "pull_oracle" | "epoch_attested";
  readonly positions_json: string | null;
  readonly envelope_cbor: HexString | null;
  readonly invalidated_slot: number | null;
  readonly created_at: string;
}

export interface NavSnapshotDepRow {
  readonly snapshot_id: number;
  readonly utxo_ref: string;
}

export interface SpentNavDepUtxoRow {
  readonly utxo_ref: string;
  readonly spent_slot: number;
}

export interface MetadataCip68Row {
  readonly vault_id: Hash28;
  readonly ref_utxo_ref: string;
  readonly status: "active" | "burned";
  readonly version: number;
  readonly name: string | null;
  readonly ticker: string | null;
  readonly decimals: number | null;
  readonly description: string | null;
  readonly logo: string | null;
  readonly image: string | null;
  readonly url: string | null;
  readonly raw_metadata_json: string | null;
  readonly cip25_fallback_json: string | null;
  readonly updated_slot: number;
}

// ----------------------------------------------------------------------------
// Pure Zero-Dep BIP-173 Bech32 Decoder + Cardano Address & Credential Helpers
// ----------------------------------------------------------------------------

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CHAR_MAP = new Map<string, number>(
  [...BECH32_CHARSET].map((ch, idx) => [ch, idx]),
);
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) {
        chk ^= BECH32_GEN[i]!;
      }
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

/** Decode a BIP-173 Bech32 string (Cardano CIP-5/CIP-19: no 90-char ceiling). */
export function bech32Decode(str: string): { readonly hrp: string; readonly bytes: Uint8Array } {
  if (str.length < 8) {
    throw new Error("Invalid Bech32 string: too short");
  }
  let hasLower = false;
  let hasUpper = false;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 33 || c > 126) throw new Error("Invalid Bech32 character out of ASCII range");
    if (c >= 97 && c <= 122) hasLower = true;
    if (c >= 65 && c <= 90) hasUpper = true;
  }
  if (hasLower && hasUpper) {
    throw new Error("Invalid Bech32 string: mixed case");
  }
  const lower = str.toLowerCase();
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep + 7 > lower.length) {
    throw new Error("Invalid Bech32 separator position");
  }
  const hrp = lower.slice(0, sep);
  if (hrp.length < 1 || hrp.length > 83) {
    throw new Error(`Invalid Bech32 HRP length: ${hrp.length}`);
  }
  const dataPart = lower.slice(sep + 1);
  const values: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const v = BECH32_CHAR_MAP.get(dataPart[i]!);
    if (v === undefined) {
      throw new Error(`Invalid Bech32 data character: ${dataPart[i]}`);
    }
    values.push(v);
  }
  if (bech32Polymod([...bech32HrpExpand(hrp), ...values]) !== 1) {
    throw new Error("Invalid Bech32 checksum");
  }
  const payload5 = values.slice(0, values.length - 6);
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const v of payload5) {
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) {
    throw new Error("Invalid Bech32 5-to-8 bit padding");
  }
  return { hrp, bytes: new Uint8Array(out) };
}

/** Encode a CVS `Address` to Bech32 (`addr1...` for mainnet, `addr_test1...` for testnet). */
export function encodeAddressBech32(networkId: CardanoNetworkId, addr: Address): string {
  const hex = encodeCardanoAddressHex(networkId, addr);
  const hrp = networkId === 1 ? "addr" : "addr_test";
  return bech32Encode(hrp, hexToBytes(hex));
}

const HEX_ONLY_RE = /^[0-9a-fA-F]+$/;

/** Parse a Cardano address given as Bech32 (`addr1...`/`addr_test1...`) or hex bytes. */
export function parseCardanoAddress(input: string): {
  readonly networkId: CardanoNetworkId;
  readonly address: Address;
  readonly bech32: string;
  readonly hex: HexString;
} {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Address must be a non-empty string");
  }
  const trimmed = input.trim();
  if (trimmed.toLowerCase().startsWith("addr1") || trimmed.toLowerCase().startsWith("addr_test1")) {
    const { hrp, bytes } = bech32Decode(trimmed);
    const hex = bytesToHex(bytes);
    const decoded = decodeCardanoAddressHex(hex);
    if (hrp === "addr" && decoded.networkId !== 1) {
      throw new Error("Bech32 HRP 'addr' does not match testnet networkId byte");
    }
    if (hrp === "addr_test" && decoded.networkId !== 0) {
      throw new Error("Bech32 HRP 'addr_test' does not match mainnet networkId byte");
    }
    return {
      networkId: decoded.networkId,
      address: decoded.address,
      bech32: trimmed.toLowerCase(),
      hex,
    };
  }
  if (trimmed.length % 2 === 0 && HEX_ONLY_RE.test(trimmed)) {
    const hex = trimmed.toLowerCase();
    const decoded = decodeCardanoAddressHex(hex);
    const hrp = decoded.networkId === 1 ? "addr" : "addr_test";
    return {
      networkId: decoded.networkId,
      address: decoded.address,
      bech32: bech32Encode(hrp, hexToBytes(hex)),
      hex,
    };
  }
  throw new Error(`Invalid Cardano address (expected Bech32 or hex): ${input}`);
}

/** Parse a Cardano reward account given as Bech32 (`stake1...`/`stake_test1...`) or 29-byte hex. */
export function decodeRewardAccountBech32(input: string): DecodedRewardAccount {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Reward account must be a non-empty string");
  }
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("stake1") || lower.startsWith("stake_test1")) {
    const { hrp, bytes } = bech32Decode(trimmed);
    const decoded = decodeRewardAccountHex(bytesToHex(bytes));
    if (hrp === "stake" && decoded.networkId !== 1) {
      throw new Error("Bech32 HRP 'stake' does not match testnet networkId byte");
    }
    if (hrp === "stake_test" && decoded.networkId !== 0) {
      throw new Error("Bech32 HRP 'stake_test' does not match mainnet networkId byte");
    }
    return decoded;
  }
  if (trimmed.length === 58 && HEX_ONLY_RE.test(trimmed)) {
    return decodeRewardAccountHex(lower);
  }
  throw new Error(`Invalid Cardano reward account (expected stake Bech32 or 29-byte hex): ${input}`);
}

/** Format a credential as canonical `vk:<56-hex>` or `sc:<56-hex>` (CVS-ECOSYSTEM §6.2). */
export function formatCredential(cred: Credential): string {
  const prefix = cred.type === "VerificationKey" ? "vk" : "sc";
  return `${prefix}:${cred.hash.toLowerCase()}`;
}

const CANONICAL_CRED_RE = /^(vk|sc):([0-9a-fA-F]{56})$/;

/** Parse a canonical `vk:<56-hex>` or `sc:<56-hex>` credential string. */
export function parseCredentialString(raw: string): Credential | null {
  const m = CANONICAL_CRED_RE.exec(raw);
  if (!m) return null;
  return {
    type: m[1] === "vk" ? "VerificationKey" : "Script",
    hash: m[2]!.toLowerCase(),
  };
}

const HASH28_HEX_RE = /^[0-9a-fA-F]{56}$/;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-fA-F]{2}){0,32}$/;

/** Encode a `RoleAuth` to canonical deterministic JSON string for storage & filter matching. */
export function serializeRoleAuth(role: RoleAuth): string {
  if (role === null || typeof role !== "object") {
    throw new Error("Invalid RoleAuth: expected object");
  }
  const r = role as unknown as Record<string, unknown>;
  switch (r["kind"]) {
    case "Key":
      if (typeof r["vkh"] !== "string" || !HASH28_HEX_RE.test(r["vkh"])) {
        throw new Error("Invalid RoleAuth.Key: vkh must be a 56-char hex string");
      }
      return JSON.stringify({ kind: "Key", vkh: r["vkh"].toLowerCase() });
    case "WithdrawScript":
      if (typeof r["scriptHash"] !== "string" || !HASH28_HEX_RE.test(r["scriptHash"])) {
        throw new Error("Invalid RoleAuth.WithdrawScript: scriptHash must be a 56-char hex string");
      }
      return JSON.stringify({ kind: "WithdrawScript", scriptHash: r["scriptHash"].toLowerCase() });
    case "CapabilityNft":
      if (
        typeof r["policy"] !== "string" ||
        !HASH28_HEX_RE.test(r["policy"]) ||
        typeof r["name"] !== "string" ||
        !ASSET_NAME_HEX_RE.test(r["name"])
      ) {
        throw new Error(
          "Invalid RoleAuth.CapabilityNft: policy must be 56-char hex and name must be 0..32-byte hex",
        );
      }
      return JSON.stringify({
        kind: "CapabilityNft",
        policy: r["policy"].toLowerCase(),
        name: r["name"].toLowerCase(),
      });
    default:
      throw new Error(`Invalid RoleAuth.kind: ${String(r["kind"])}`);
  }
}

/** Encode a `RoleAuth` to compact human/query form (`key:<56>`, `script:<56>`, `nft:<56>.<hex>`). */
export function formatRoleAuthCompact(role: RoleAuth): string {
  switch (role.kind) {
    case "Key":
      return `key:${role.vkh.toLowerCase()}`;
    case "WithdrawScript":
      return `script:${role.scriptHash.toLowerCase()}`;
    case "CapabilityNft":
      return `nft:${role.policy.toLowerCase()}.${role.name.toLowerCase()}`;
  }
}

/** Parse a `controller` query parameter accepted in JSON, compact (`key:`/`script:`/`nft:`), or `vk:`/`sc:` form. */
export function normalizeControllerFilter(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Controller filter must be non-empty");
  }
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as RoleAuth;
    return serializeRoleAuth(parsed);
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("key:") && lower.length === 4 + 56) {
    return serializeRoleAuth({ kind: "Key", vkh: lower.slice(4) });
  }
  if (lower.startsWith("vk:") && lower.length === 3 + 56) {
    return serializeRoleAuth({ kind: "Key", vkh: lower.slice(3) });
  }
  if (lower.startsWith("script:") && lower.length === 7 + 56) {
    return serializeRoleAuth({ kind: "WithdrawScript", scriptHash: lower.slice(7) });
  }
  if (lower.startsWith("sc:") && lower.length === 3 + 56) {
    return serializeRoleAuth({ kind: "WithdrawScript", scriptHash: lower.slice(3) });
  }
  if (lower.startsWith("nft:")) {
    const rest = lower.slice(4);
    const dot = rest.indexOf(".");
    if (dot === 56) {
      return serializeRoleAuth({
        kind: "CapabilityNft",
        policy: rest.slice(0, 56),
        name: rest.slice(57),
      });
    }
  }
  throw new Error(`Invalid controller filter format: ${raw}`);
}

/** BigInt-safe canonical JSON stringifier (converts bigints to canonical base-10 decimal strings). */
export function toJsonCanonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

export function formatOutRef(txId: Hash32, outputIndex: number): string {
  return `${txId.toLowerCase()}#${outputIndex}`;
}
