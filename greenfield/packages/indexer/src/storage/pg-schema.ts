// Normative 16-table PostgreSQL Schema via Drizzle ORM (`drizzle-orm/pg-core`)
// Matches CVS-ECOSYSTEM §6.2 + O2 (`nav_snapshot_deps`, `spent_nav_dep_utxos`) 1-to-1.
// - All slots, POSIX ms timestamps, and surrogate IDs use `BIGINT` (`int8`, mode: "number").
// - All 128-bit economic quantities (`uqty`, `sqty`) use `NUMERIC(39, 0)` (lossless base-10 strings).

import { bigint, index, integer, numeric, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { SqlRunner } from "./store.ts";

// ----------------------------------------------------------------------------
// Drizzle `pgTable` Definitions (16 Normative Tables)
// ----------------------------------------------------------------------------

export const blockCursorsTable = pgTable("block_cursors", {
  slot: bigint("slot", { mode: "number" }).primaryKey(),
  block_hash: text("block_hash").notNull(),
  block_height: bigint("block_height", { mode: "number" }).notNull(),
  is_checkpoint: integer("is_checkpoint").notNull().default(0),
  created_at: text("created_at").notNull(),
});

export const rollbackLogTable = pgTable(
  "rollback_log",
  {
    id: bigint("id", { mode: "number" }).generatedByDefaultAsIdentity().primaryKey(),
    block_slot: bigint("block_slot", { mode: "number" }).notNull(),
    block_hash: text("block_hash").notNull(),
    table_name: text("table_name").notNull(),
    row_pk: text("row_pk").notNull(),
    op: text("op").notNull(),
    prev_row_json: text("prev_row_json"),
  },
  (t) => [index("idx_rollback_log_block_slot").on(t.block_slot)],
);

export const factoryRegistriesTable = pgTable("factory_registries", {
  factory_policy: text("factory_policy").primaryKey(),
  utxo_tx_id: text("utxo_tx_id").notNull(),
  utxo_index: integer("utxo_index").notNull(),
  admin_json: text("admin_json").notNull(),
  deployer_json: text("deployer_json"),
  approved_templates_json: text("approved_templates_json").notNull(),
  metadata_uri: text("metadata_uri").notNull(),
  registry_cbor: text("registry_cbor").notNull(),
  created_slot: bigint("created_slot", { mode: "number" }).notNull(),
  updated_slot: bigint("updated_slot", { mode: "number" }).notNull(),
});

export const vaultsTable = pgTable(
  "vaults",
  {
    vault_id: text("vault_id").primaryKey(),
    factory_policy: text("factory_policy"),
    template_version: bigint("template_version", { mode: "number" }),
    seed_tx_id: text("seed_tx_id").notNull(),
    seed_index: bigint("seed_index", { mode: "number" }).notNull(),
    underlying_policy: text("underlying_policy"),
    underlying_name: text("underlying_name"),
    underlying_cip113_json: text("underlying_cip113_json"),
    share_profile_kind: text("share_profile_kind").notNull(),
    share_asset_policy: text("share_asset_policy").notNull(),
    share_asset_name: text("share_asset_name").notNull(),
    ref_nft_name: text("ref_nft_name"),
    accounting_profile_kind: text("accounting_profile_kind").notNull(),
    execution_modes: integer("execution_modes").notNull(),
    status: text("status").notNull(),
    created_slot: bigint("created_slot", { mode: "number" }).notNull(),
    updated_slot: bigint("updated_slot", { mode: "number" }).notNull(),
    closed_slot: bigint("closed_slot", { mode: "number" }),
  },
  (t) => [
    index("idx_vaults_factory_policy").on(t.factory_policy),
    index("idx_vaults_underlying").on(t.underlying_policy, t.underlying_name),
    index("idx_vaults_share_asset").on(t.share_asset_policy, t.share_asset_name),
  ],
);

export const vaultConfigsTable = pgTable(
  "vault_configs",
  {
    vault_id: text("vault_id").notNull(),
    config_version: bigint("config_version", { mode: "number" }).notNull(),
    utxo_tx_id: text("utxo_tx_id").notNull(),
    utxo_index: integer("utxo_index").notNull(),
    terms_json: text("terms_json").notNull(),
    modules_json: text("modules_json").notNull(),
    governance_json: text("governance_json").notNull(),
    pending_update_json: text("pending_update_json"),
    storage_lovelace: numeric("storage_lovelace", { precision: 39, scale: 0 }).notNull(),
    config_cbor: text("config_cbor").notNull(),
    is_current: integer("is_current").notNull().default(1),
    slot: bigint("slot", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.vault_id, t.config_version] }),
    index("idx_vault_configs_current").on(t.vault_id, t.is_current),
  ],
);

export const vaultStatesTable = pgTable(
  "vault_states",
  {
    vault_id: text("vault_id").notNull(),
    sequence: numeric("sequence", { precision: 39, scale: 0 }).notNull(),
    config_version: bigint("config_version", { mode: "number" }).notNull(),
    utxo_tx_id: text("utxo_tx_id").notNull(),
    utxo_index: integer("utxo_index").notNull(),
    idle_assets: numeric("idle_assets", { precision: 39, scale: 0 }).notNull(),
    economic_supply: numeric("economic_supply", { precision: 39, scale: 0 }).notNull(),
    storage_lovelace: numeric("storage_lovelace", { precision: 39, scale: 0 }).notNull(),
    health_kind: text("health_kind").notNull(),
    close_after: bigint("close_after", { mode: "number" }),
    health_insolvent: integer("health_insolvent"),
    pause_flags: integer("pause_flags"),
    pause_expires_at: bigint("pause_expires_at", { mode: "number" }),
    fees_json: text("fees_json"),
    managed_json: text("managed_json"),
    epoch_json: text("epoch_json"),
    state_cbor: text("state_cbor").notNull(),
    is_current: integer("is_current").notNull().default(1),
    slot: bigint("slot", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.vault_id, t.sequence] }),
    index("idx_vault_states_current").on(t.vault_id, t.is_current),
  ],
);

export const requestsTable = pgTable(
  "requests",
  {
    request_ref: text("request_ref").primaryKey(),
    vault_id: text("vault_id").notNull(),
    parent_request_ref: text("parent_request_ref"),
    status: text("status").notNull(),
    controller_json: text("controller_json").notNull(),
    refund_address: text("refund_address").notNull(),
    deadline_posix_ms: bigint("deadline_posix_ms", { mode: "number" }).notNull(),
    body_valid: integer("body_valid").notNull(),
    value_valid: integer("value_valid").notNull(),
    utxo_value_json: text("utxo_value_json").notNull(),
    config_version: bigint("config_version", { mode: "number" }),
    kind: text("kind"),
    offered: numeric("offered", { precision: 39, scale: 0 }),
    minimum_output: numeric("minimum_output", { precision: 39, scale: 0 }),
    receiver: text("receiver"),
    delivery_mode: text("delivery_mode"),
    carry_lovelace: numeric("carry_lovelace", { precision: 39, scale: 0 }),
    settler_fee: numeric("settler_fee", { precision: 39, scale: 0 }),
    allow_partial_fill: integer("allow_partial_fill"),
    epoch_id: numeric("epoch_id", { precision: 39, scale: 0 }),
    created_slot: bigint("created_slot", { mode: "number" }).notNull(),
    resolved_slot: bigint("resolved_slot", { mode: "number" }),
    resolved_tx_id: text("resolved_tx_id"),
    raw_datum_cbor: text("raw_datum_cbor").notNull(),
  },
  (t) => [
    index("idx_requests_vault_status").on(t.vault_id, t.status),
    index("idx_requests_vault_controller").on(t.vault_id, t.controller_json),
    index("idx_requests_vault_receiver").on(t.vault_id, t.receiver),
    index("idx_requests_vault_epoch").on(t.vault_id, t.epoch_id),
    index("idx_requests_parent").on(t.parent_request_ref),
  ],
);

export const claimsTable = pgTable(
  "claims",
  {
    claim_ref: text("claim_ref").primaryKey(),
    vault_id: text("vault_id").notNull(),
    request_ref: text("request_ref").notNull(),
    state_ref: text("state_ref").notNull(),
    status: text("status").notNull(),
    asset_policy: text("asset_policy"),
    asset_name: text("asset_name"),
    economic_quantity: numeric("economic_quantity", { precision: 39, scale: 0 }).notNull(),
    receiver: text("receiver").notNull(),
    carried_lovelace: numeric("carried_lovelace", { precision: 39, scale: 0 }).notNull(),
    created_slot: bigint("created_slot", { mode: "number" }).notNull(),
    delivered_slot: bigint("delivered_slot", { mode: "number" }),
    delivered_tx_id: text("delivered_tx_id"),
  },
  (t) => [
    index("idx_claims_vault_status").on(t.vault_id, t.status),
    index("idx_claims_vault_receiver").on(t.vault_id, t.receiver),
  ],
);

export const shareUtxosTable = pgTable(
  "share_utxos",
  {
    utxo_ref: text("utxo_ref").notNull(),
    vault_id: text("vault_id").notNull(),
    holder_credential: text("holder_credential").notNull(),
    share_policy: text("share_policy").notNull(),
    share_asset_name: text("share_asset_name").notNull(),
    quantity: numeric("quantity", { precision: 39, scale: 0 }).notNull(),
    address_bech32: text("address_bech32").notNull(),
    created_slot: bigint("created_slot", { mode: "number" }).notNull(),
    spent_slot: bigint("spent_slot", { mode: "number" }),
  },
  (t) => [
    primaryKey({ columns: [t.utxo_ref, t.vault_id] }),
    index("idx_share_utxos_vault_holder").on(t.vault_id, t.holder_credential),
    index("idx_share_utxos_spent").on(t.spent_slot),
  ],
);

export const shareHoldersTable = pgTable(
  "share_holders",
  {
    vault_id: text("vault_id").notNull(),
    holder_credential: text("holder_credential").notNull(),
    balance: numeric("balance", { precision: 39, scale: 0 }).notNull(),
    updated_slot: bigint("updated_slot", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.vault_id, t.holder_credential] })],
);

export const cip113CustodyUtxosTable = pgTable(
  "cip113_custody_utxos",
  {
    utxo_ref: text("utxo_ref").primaryKey(),
    vault_id: text("vault_id").notNull(),
    role: text("role").notNull(),
    paired_ref: text("paired_ref"),
    programmable_logic_base: text("programmable_logic_base").notNull(),
    stake_script_hash: text("stake_script_hash").notNull(),
    asset_policy: text("asset_policy").notNull(),
    asset_name: text("asset_name").notNull(),
    quantity: numeric("quantity", { precision: 39, scale: 0 }).notNull(),
    lovelace: numeric("lovelace", { precision: 39, scale: 0 }).notNull(),
    status: text("status").notNull(),
    created_slot: bigint("created_slot", { mode: "number" }).notNull(),
    spent_slot: bigint("spent_slot", { mode: "number" }),
  },
  (t) => [
    index("idx_cip113_custody_vault_role_status").on(t.vault_id, t.role, t.status),
    index("idx_cip113_custody_paired").on(t.paired_ref),
  ],
);

export const positionSlotsTable = pgTable(
  "position_slots",
  {
    vault_id: text("vault_id").notNull(),
    slot_id: text("slot_id").notNull(),
    adapter_hash: text("adapter_hash").notNull(),
    deployed_principal: numeric("deployed_principal", { precision: 39, scale: 0 }).notNull(),
    deadline_posix_ms: bigint("deadline_posix_ms", { mode: "number" }),
    slot_utxo_ref: text("slot_utxo_ref"),
    adapter_state_cbor: text("adapter_state_cbor"),
    status: text("status").notNull(),
    opened_slot: bigint("opened_slot", { mode: "number" }).notNull(),
    closed_slot: bigint("closed_slot", { mode: "number" }),
  },
  (t) => [
    primaryKey({ columns: [t.vault_id, t.slot_id] }),
    index("idx_position_slots_utxo").on(t.slot_utxo_ref),
  ],
);

export const navSnapshotsTable = pgTable(
  "nav_snapshots",
  {
    id: bigint("id", { mode: "number" }).generatedByDefaultAsIdentity().primaryKey(),
    vault_id: text("vault_id").notNull(),
    basis_kind: text("basis_kind").notNull(),
    basis_key: text("basis_key").notNull(),
    strategy_nonce: numeric("strategy_nonce", { precision: 39, scale: 0 }).notNull(),
    as_of_slot: bigint("as_of_slot", { mode: "number" }).notNull(),
    valid_from: bigint("valid_from", { mode: "number" }),
    valid_to: bigint("valid_to", { mode: "number" }),
    gross_assets: numeric("gross_assets", { precision: 39, scale: 0 }).notNull(),
    total_liabilities: numeric("total_liabilities", { precision: 39, scale: 0 }).notNull(),
    net_equity: numeric("net_equity", { precision: 39, scale: 0 }).notNull(),
    idle_assets: numeric("idle_assets", { precision: 39, scale: 0 }).notNull(),
    economic_supply: numeric("economic_supply", { precision: 39, scale: 0 }).notNull(),
    provenance: text("provenance").notNull(),
    positions_json: text("positions_json"),
    envelope_cbor: text("envelope_cbor"),
    invalidated_slot: bigint("invalidated_slot", { mode: "number" }),
    created_at: text("created_at").notNull(),
  },
  (t) => [
    index("idx_nav_snapshots_vault_nonce").on(t.vault_id, t.strategy_nonce, t.id),
    index("idx_nav_snapshots_slot").on(t.as_of_slot),
  ],
);

export const metadataCip68Table = pgTable("metadata_cip68", {
  vault_id: text("vault_id").primaryKey(),
  ref_utxo_ref: text("ref_utxo_ref").notNull(),
  status: text("status").notNull(),
  version: integer("version").notNull(),
  name: text("name"),
  ticker: text("ticker"),
  decimals: integer("decimals"),
  description: text("description"),
  logo: text("logo"),
  image: text("image"),
  url: text("url"),
  raw_metadata_json: text("raw_metadata_json"),
  cip25_fallback_json: text("cip25_fallback_json"),
  updated_slot: bigint("updated_slot", { mode: "number" }).notNull(),
});

export const navSnapshotDepsTable = pgTable(
  "nav_snapshot_deps",
  {
    snapshot_id: bigint("snapshot_id", { mode: "number" }).notNull(),
    utxo_ref: text("utxo_ref").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.snapshot_id, t.utxo_ref] }),
    index("idx_nav_snapshot_deps_utxo").on(t.utxo_ref),
  ],
);

export const spentNavDepUtxosTable = pgTable(
  "spent_nav_dep_utxos",
  {
    utxo_ref: text("utxo_ref").primaryKey(),
    spent_slot: bigint("spent_slot", { mode: "number" }).notNull(),
  },
  (t) => [index("idx_spent_nav_dep_utxos_slot").on(t.spent_slot)],
);

export const PG_TABLES = {
  block_cursors: blockCursorsTable,
  rollback_log: rollbackLogTable,
  factory_registries: factoryRegistriesTable,
  vaults: vaultsTable,
  vault_configs: vaultConfigsTable,
  vault_states: vaultStatesTable,
  requests: requestsTable,
  claims: claimsTable,
  share_utxos: shareUtxosTable,
  share_holders: shareHoldersTable,
  cip113_custody_utxos: cip113CustodyUtxosTable,
  position_slots: positionSlotsTable,
  nav_snapshots: navSnapshotsTable,
  metadata_cip68: metadataCip68Table,
  nav_snapshot_deps: navSnapshotDepsTable,
  spent_nav_dep_utxos: spentNavDepUtxosTable,
} as const;

// ----------------------------------------------------------------------------
// Idempotent PostgreSQL DDL Statements (1-to-1 with `PG_TABLES`)
// ----------------------------------------------------------------------------

export const PG_SCHEMA_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS block_cursors (
    slot BIGINT PRIMARY KEY,
    block_hash TEXT NOT NULL,
    block_height BIGINT NOT NULL,
    is_checkpoint INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rollback_log (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    block_slot BIGINT NOT NULL,
    block_hash TEXT NOT NULL,
    table_name TEXT NOT NULL,
    row_pk TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
    prev_row_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rollback_log_block_slot ON rollback_log(block_slot)`,
  `CREATE TABLE IF NOT EXISTS factory_registries (
    factory_policy TEXT PRIMARY KEY,
    utxo_tx_id TEXT NOT NULL,
    utxo_index INTEGER NOT NULL,
    admin_json TEXT NOT NULL,
    deployer_json TEXT,
    approved_templates_json TEXT NOT NULL,
    metadata_uri TEXT NOT NULL,
    registry_cbor TEXT NOT NULL,
    created_slot BIGINT NOT NULL,
    updated_slot BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vaults (
    vault_id TEXT PRIMARY KEY,
    factory_policy TEXT,
    template_version BIGINT,
    seed_tx_id TEXT NOT NULL,
    seed_index BIGINT NOT NULL,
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
    created_slot BIGINT NOT NULL,
    updated_slot BIGINT NOT NULL,
    closed_slot BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vaults_factory_policy ON vaults(factory_policy)`,
  `CREATE INDEX IF NOT EXISTS idx_vaults_underlying ON vaults(underlying_policy, underlying_name)`,
  `CREATE INDEX IF NOT EXISTS idx_vaults_share_asset ON vaults(share_asset_policy, share_asset_name)`,
  `CREATE TABLE IF NOT EXISTS vault_configs (
    vault_id TEXT NOT NULL,
    config_version BIGINT NOT NULL,
    utxo_tx_id TEXT NOT NULL,
    utxo_index INTEGER NOT NULL,
    terms_json TEXT NOT NULL,
    modules_json TEXT NOT NULL,
    governance_json TEXT NOT NULL,
    pending_update_json TEXT,
    storage_lovelace NUMERIC(39, 0) NOT NULL,
    config_cbor TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1,
    slot BIGINT NOT NULL,
    PRIMARY KEY (vault_id, config_version)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_configs_current ON vault_configs(vault_id, is_current)`,
  `CREATE TABLE IF NOT EXISTS vault_states (
    vault_id TEXT NOT NULL,
    sequence NUMERIC(39, 0) NOT NULL,
    config_version BIGINT NOT NULL,
    utxo_tx_id TEXT NOT NULL,
    utxo_index INTEGER NOT NULL,
    idle_assets NUMERIC(39, 0) NOT NULL,
    economic_supply NUMERIC(39, 0) NOT NULL,
    storage_lovelace NUMERIC(39, 0) NOT NULL,
    health_kind TEXT NOT NULL,
    close_after BIGINT,
    health_insolvent INTEGER,
    pause_flags INTEGER,
    pause_expires_at BIGINT,
    fees_json TEXT,
    managed_json TEXT,
    epoch_json TEXT,
    state_cbor TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1,
    slot BIGINT NOT NULL,
    PRIMARY KEY (vault_id, sequence)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_states_current ON vault_states(vault_id, is_current)`,
  `CREATE TABLE IF NOT EXISTS requests (
    request_ref TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL,
    parent_request_ref TEXT,
    status TEXT NOT NULL CHECK (status IN ('open', 'settled', 'cancelled', 'expired_refunded')),
    controller_json TEXT NOT NULL,
    refund_address TEXT NOT NULL,
    deadline_posix_ms BIGINT NOT NULL,
    body_valid INTEGER NOT NULL,
    value_valid INTEGER NOT NULL,
    utxo_value_json TEXT NOT NULL,
    config_version BIGINT,
    kind TEXT,
    offered NUMERIC(39, 0),
    minimum_output NUMERIC(39, 0),
    receiver TEXT,
    delivery_mode TEXT,
    carry_lovelace NUMERIC(39, 0),
    settler_fee NUMERIC(39, 0),
    allow_partial_fill INTEGER,
    epoch_id NUMERIC(39, 0),
    created_slot BIGINT NOT NULL,
    resolved_slot BIGINT,
    resolved_tx_id TEXT,
    raw_datum_cbor TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_requests_vault_status ON requests(vault_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_requests_vault_controller ON requests(vault_id, controller_json)`,
  `CREATE INDEX IF NOT EXISTS idx_requests_vault_receiver ON requests(vault_id, receiver)`,
  `CREATE INDEX IF NOT EXISTS idx_requests_vault_epoch ON requests(vault_id, epoch_id)`,
  `CREATE INDEX IF NOT EXISTS idx_requests_parent ON requests(parent_request_ref)`,
  `CREATE TABLE IF NOT EXISTS claims (
    claim_ref TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL,
    request_ref TEXT NOT NULL,
    state_ref TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('unclaimed', 'delivered')),
    asset_policy TEXT,
    asset_name TEXT,
    economic_quantity NUMERIC(39, 0) NOT NULL,
    receiver TEXT NOT NULL,
    carried_lovelace NUMERIC(39, 0) NOT NULL,
    created_slot BIGINT NOT NULL,
    delivered_slot BIGINT,
    delivered_tx_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_claims_vault_status ON claims(vault_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_claims_vault_receiver ON claims(vault_id, receiver)`,
  `CREATE TABLE IF NOT EXISTS share_utxos (
    utxo_ref TEXT NOT NULL,
    vault_id TEXT NOT NULL,
    holder_credential TEXT NOT NULL,
    share_policy TEXT NOT NULL,
    share_asset_name TEXT NOT NULL,
    quantity NUMERIC(39, 0) NOT NULL,
    address_bech32 TEXT NOT NULL,
    created_slot BIGINT NOT NULL,
    spent_slot BIGINT,
    PRIMARY KEY (utxo_ref, vault_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_share_utxos_vault_holder ON share_utxos(vault_id, holder_credential)`,
  `CREATE INDEX IF NOT EXISTS idx_share_utxos_spent ON share_utxos(spent_slot)`,
  `CREATE TABLE IF NOT EXISTS share_holders (
    vault_id TEXT NOT NULL,
    holder_credential TEXT NOT NULL,
    balance NUMERIC(39, 0) NOT NULL,
    updated_slot BIGINT NOT NULL,
    PRIMARY KEY (vault_id, holder_credential)
  )`,
  `CREATE TABLE IF NOT EXISTS cip113_custody_utxos (
    utxo_ref TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('vault_custody', 'request_escrow', 'claim_escrow')),
    paired_ref TEXT,
    programmable_logic_base TEXT NOT NULL,
    stake_script_hash TEXT NOT NULL,
    asset_policy TEXT NOT NULL,
    asset_name TEXT NOT NULL,
    quantity NUMERIC(39, 0) NOT NULL,
    lovelace NUMERIC(39, 0) NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('unspent', 'spent')),
    created_slot BIGINT NOT NULL,
    spent_slot BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cip113_custody_vault_role_status ON cip113_custody_utxos(vault_id, role, status)`,
  `CREATE INDEX IF NOT EXISTS idx_cip113_custody_paired ON cip113_custody_utxos(paired_ref)`,
  `CREATE TABLE IF NOT EXISTS position_slots (
    vault_id TEXT NOT NULL,
    slot_id TEXT NOT NULL,
    adapter_hash TEXT NOT NULL,
    deployed_principal NUMERIC(39, 0) NOT NULL,
    deadline_posix_ms BIGINT,
    slot_utxo_ref TEXT,
    adapter_state_cbor TEXT,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    opened_slot BIGINT NOT NULL,
    closed_slot BIGINT,
    PRIMARY KEY (vault_id, slot_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_position_slots_utxo ON position_slots(slot_utxo_ref)`,
  `CREATE TABLE IF NOT EXISTS nav_snapshots (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    vault_id TEXT NOT NULL,
    basis_kind TEXT NOT NULL CHECK (basis_kind IN ('onchain_snapshot', 'strategy_nonce_external', 'epoch_attested')),
    basis_key TEXT NOT NULL,
    strategy_nonce NUMERIC(39, 0) NOT NULL,
    as_of_slot BIGINT NOT NULL,
    valid_from BIGINT,
    valid_to BIGINT,
    gross_assets NUMERIC(39, 0) NOT NULL,
    total_liabilities NUMERIC(39, 0) NOT NULL,
    net_equity NUMERIC(39, 0) NOT NULL,
    idle_assets NUMERIC(39, 0) NOT NULL,
    economic_supply NUMERIC(39, 0) NOT NULL,
    provenance TEXT NOT NULL CHECK (provenance IN ('direct', 'onchain_valuation', 'pull_oracle', 'epoch_attested')),
    positions_json TEXT,
    envelope_cbor TEXT,
    invalidated_slot BIGINT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nav_snapshots_vault_nonce ON nav_snapshots(vault_id, strategy_nonce, id)`,
  `CREATE INDEX IF NOT EXISTS idx_nav_snapshots_slot ON nav_snapshots(as_of_slot)`,
  `CREATE TABLE IF NOT EXISTS metadata_cip68 (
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
    updated_slot BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS nav_snapshot_deps (
    snapshot_id BIGINT NOT NULL,
    utxo_ref TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, utxo_ref)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nav_snapshot_deps_utxo ON nav_snapshot_deps(utxo_ref)`,
  `CREATE TABLE IF NOT EXISTS spent_nav_dep_utxos (
    utxo_ref TEXT PRIMARY KEY,
    spent_slot BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_spent_nav_dep_utxos_slot ON spent_nav_dep_utxos(spent_slot)`,
];

const PG_SCHEMA_INIT_ADVISORY_LOCK_KEY = 739182644;

type TransactionalSqlRunner = SqlRunner & {
  transaction?<T>(fn: () => Promise<T>): Promise<T>;
};

/** Idempotently create all 16 PostgreSQL tables, indexes, and O2 additive column upgrades. */
export async function ensurePostgresSchema(runner: TransactionalSqlRunner): Promise<void> {
  const applySchema = async (): Promise<void> => {
    await runner.execute(`SELECT pg_advisory_xact_lock(${PG_SCHEMA_INIT_ADVISORY_LOCK_KEY})`);
    for (const stmt of PG_SCHEMA_DDL_STATEMENTS) {
      await runner.execute(stmt);
    }
    const existingCol = await runner.queryOne<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'nav_snapshots'
         AND column_name = 'invalidated_slot'`,
    );
    if (!existingCol) {
      await runner.execute(
        "ALTER TABLE nav_snapshots ADD COLUMN IF NOT EXISTS invalidated_slot BIGINT",
      );
    }
  };

  if (typeof runner.transaction === "function") {
    await runner.transaction(applySchema);
  } else {
    await applySchema();
  }
}
