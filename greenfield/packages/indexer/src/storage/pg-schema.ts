// Normative 16-table PostgreSQL Schema via Drizzle ORM (`drizzle-orm/pg-core`)
// Matches CVS-ECOSYSTEM §6.2 + O2 (`nav_snapshot_deps`, `spent_nav_dep_utxos`) 1-to-1.
// - All slots, POSIX ms timestamps, and surrogate IDs use `BIGINT` (`int8`, mode: "number").
// - All 128-bit economic quantities (`uqty`, `sqty`) use `NUMERIC(39, 0)` (lossless base-10 strings).
// - DDL is generated into `../../drizzle` via `drizzle-kit generate` and executed via Drizzle
//   migration files under `pg_advisory_xact_lock(739182644)` for both `postgres.js` and `PGlite`.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import {
  bigint,
  check,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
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
  (t) => [
    check("rollback_log_op_check", sql`${t.op} IN ('INSERT', 'UPDATE', 'DELETE')`),
    index("idx_rollback_log_block_slot").on(t.block_slot),
  ],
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
    check("vaults_status_check", sql`${t.status} IN ('active', 'closed')`),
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
    index("idx_vault_configs_utxo").on(t.utxo_tx_id, t.utxo_index),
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
    state_address_hex: text("state_address_hex"),
    state_assets_json: text("state_assets_json"),
    is_current: integer("is_current").notNull().default(1),
    slot: bigint("slot", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.vault_id, t.sequence] }),
    index("idx_vault_states_current").on(t.vault_id, t.is_current),
    index("idx_vault_states_utxo").on(t.utxo_tx_id, t.utxo_index),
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
    check(
      "requests_status_check",
      sql`${t.status} IN ('open', 'settled', 'cancelled', 'expired_refunded')`,
    ),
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
    utxo_value_json: text("utxo_value_json"),
    raw_datum_cbor: text("raw_datum_cbor"),
  },
  (t) => [
    check("claims_status_check", sql`${t.status} IN ('unclaimed', 'delivered')`),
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
    check(
      "cip113_custody_utxos_role_check",
      sql`${t.role} IN ('vault_custody', 'request_escrow', 'claim_escrow')`,
    ),
    check("cip113_custody_utxos_status_check", sql`${t.status} IN ('unspent', 'spent')`),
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
    check("position_slots_status_check", sql`${t.status} IN ('open', 'closed')`),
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
    check(
      "nav_snapshots_basis_kind_check",
      sql`${t.basis_kind} IN ('onchain_snapshot', 'strategy_nonce_external', 'epoch_attested')`,
    ),
    check(
      "nav_snapshots_provenance_check",
      sql`${t.provenance} IN ('direct', 'onchain_valuation', 'pull_oracle', 'epoch_attested')`,
    ),
    index("idx_nav_snapshots_vault_nonce").on(t.vault_id, t.strategy_nonce, t.id),
    index("idx_nav_snapshots_slot").on(t.as_of_slot),
    index("idx_nav_snapshots_vault_slot").on(t.vault_id, t.as_of_slot, t.id),
    index("idx_nav_snapshots_vault_inv_slot").on(t.vault_id, t.invalidated_slot, t.as_of_slot),
  ],
);

export const metadataCip68Table = pgTable(
  "metadata_cip68",
  {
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
  },
  (t) => [check("metadata_cip68_status_check", sql`${t.status} IN ('active', 'burned')`)],
);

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
// Drizzle SQL Migrations Loader & Runner (`postgres.js` + `PGlite`)
// ----------------------------------------------------------------------------

export const PG_MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

const PG_SCHEMA_INIT_ADVISORY_LOCK_KEY = 739182644;
const DRIZZLE_MIGRATIONS_SCHEMA = "drizzle";
const DRIZZLE_MIGRATIONS_TABLE = "__drizzle_migrations";

/**
 * Idempotent O2 additive reconciliation DDL executed when upgrading a legacy pre-Drizzle
 * PostgreSQL database (where `block_cursors` already exists in `current_schema()` but
 * `"drizzle"."__drizzle_migrations"` has no recorded baseline yet).
 */
const LEGACY_O2_RECONCILIATION_STATEMENTS: readonly string[] = [
  `ALTER TABLE "nav_snapshots" ADD COLUMN IF NOT EXISTS "invalidated_slot" bigint`,
  `CREATE TABLE IF NOT EXISTS "nav_snapshot_deps" (
    "snapshot_id" bigint NOT NULL,
    "utxo_ref" text NOT NULL,
    CONSTRAINT "nav_snapshot_deps_snapshot_id_utxo_ref_pk" PRIMARY KEY("snapshot_id","utxo_ref")
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_nav_snapshot_deps_utxo" ON "nav_snapshot_deps" USING btree ("utxo_ref")`,
  `CREATE TABLE IF NOT EXISTS "spent_nav_dep_utxos" (
    "utxo_ref" text PRIMARY KEY NOT NULL,
    "spent_slot" bigint NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_spent_nav_dep_utxos_slot" ON "spent_nav_dep_utxos" USING btree ("spent_slot")`,
];

let cachedMigrations: readonly MigrationMeta[] | null = null;

function loadPgMigrations(): readonly MigrationMeta[] {
  if (cachedMigrations === null) {
    cachedMigrations = readMigrationFiles({ migrationsFolder: PG_MIGRATIONS_FOLDER });
  }
  return cachedMigrations;
}

/**
 * Canonical SQL DDL statements loaded directly from the Drizzle-generated migration files
 * (`../../drizzle`). Retained for backwards compatibility without hand-maintained DDL copies.
 */
export const PG_SCHEMA_DDL_STATEMENTS: readonly string[] = existsSync(
  join(PG_MIGRATIONS_FOLDER, "meta", "_journal.json"),
)
  ? loadPgMigrations().flatMap((m) => m.sql.map((s) => s.trim()).filter((s) => s.length > 0))
  : [];

type TransactionalSqlRunner = SqlRunner & {
  transaction?<T>(fn: () => Promise<T>): Promise<T>;
};

/**
 * Idempotently apply all Drizzle-generated PostgreSQL migrations under an advisory transaction
 * lock (`pg_advisory_xact_lock(739182644)`), recording applied migrations in
 * `"drizzle"."__drizzle_migrations"` so both `postgres.js` and `PGlite` execute identical SQL.
 */
export async function ensurePostgresSchema(runner: TransactionalSqlRunner): Promise<void> {
  const migrations = loadPgMigrations();

  const applySchema = async (): Promise<void> => {
    await runner.execute(`SELECT pg_advisory_xact_lock(${PG_SCHEMA_INIT_ADVISORY_LOCK_KEY})`);
    await runner.execute(`CREATE SCHEMA IF NOT EXISTS "${DRIZZLE_MIGRATIONS_SCHEMA}"`);
    await runner.execute(
      `CREATE TABLE IF NOT EXISTS "${DRIZZLE_MIGRATIONS_SCHEMA}"."${DRIZZLE_MIGRATIONS_TABLE}" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )`,
    );

    const lastMigration = await runner.queryOne<{
      id: number;
      hash: string;
      created_at: number | string;
    }>(
      `SELECT id, hash, created_at
       FROM "${DRIZZLE_MIGRATIONS_SCHEMA}"."${DRIZZLE_MIGRATIONS_TABLE}"
       ORDER BY created_at DESC
       LIMIT 1`,
    );
    let lastCreatedAt =
      lastMigration !== undefined ? Number(lastMigration.created_at) : null;

    if (lastCreatedAt === null) {
      const legacyTable = await runner.queryOne<{ found: number }>(
        `SELECT 1 AS found
         FROM information_schema.tables
         WHERE table_schema = current_schema()
           AND table_name = 'block_cursors'
         LIMIT 1`,
      );
      if (legacyTable !== undefined) {
        // Legacy pre-Drizzle database detected: reconcile O2 additive objects idempotently
        // and seed the 0000 baseline migration record so any future migrations (0001+) run cleanly.
        for (const stmt of LEGACY_O2_RECONCILIATION_STATEMENTS) {
          await runner.execute(stmt);
        }
        const baseline = migrations[0];
        if (baseline !== undefined) {
          await runner.execute(
            `INSERT INTO "${DRIZZLE_MIGRATIONS_SCHEMA}"."${DRIZZLE_MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
            [baseline.hash, baseline.folderMillis],
          );
          lastCreatedAt = baseline.folderMillis;
        }
      }
    }

    for (const migration of migrations) {
      if (lastCreatedAt === null || lastCreatedAt < migration.folderMillis) {
        for (const stmt of migration.sql) {
          const trimmed = stmt.trim();
          if (trimmed.length > 0) {
            await runner.execute(trimmed);
          }
        }
        await runner.execute(
          `INSERT INTO "${DRIZZLE_MIGRATIONS_SCHEMA}"."${DRIZZLE_MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
          [migration.hash, migration.folderMillis],
        );
      }
    }

    // Idempotent additive upgrades for Stage 1 columns & hot-path indexes on both fresh and existing DBs
    const existingCols = await runner.queryAll<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name IN ('vault_configs', 'vault_states', 'claims', 'nav_snapshots')`,
    );
    const colsByTable = new Map<string, Set<string>>();
    for (const row of existingCols) {
      let set = colsByTable.get(row.table_name);
      if (!set) {
        set = new Set<string>();
        colsByTable.set(row.table_name, set);
      }
      set.add(row.column_name);
    }
    if (colsByTable.has("vault_configs")) {
      await runner.execute(
        `CREATE INDEX IF NOT EXISTS "idx_vault_configs_utxo" ON "vault_configs" USING btree ("utxo_tx_id","utxo_index")`,
      );
    }
    const stateCols = colsByTable.get("vault_states");
    if (stateCols !== undefined) {
      if (!stateCols.has("state_address_hex")) {
        await runner.execute(
          `ALTER TABLE "vault_states" ADD COLUMN IF NOT EXISTS "state_address_hex" text`,
        );
      }
      if (!stateCols.has("state_assets_json")) {
        await runner.execute(
          `ALTER TABLE "vault_states" ADD COLUMN IF NOT EXISTS "state_assets_json" text`,
        );
      }
      await runner.execute(
        `CREATE INDEX IF NOT EXISTS "idx_vault_states_utxo" ON "vault_states" USING btree ("utxo_tx_id","utxo_index")`,
      );
    }
    const claimCols = colsByTable.get("claims");
    if (claimCols !== undefined) {
      if (!claimCols.has("utxo_value_json")) {
        await runner.execute(
          `ALTER TABLE "claims" ADD COLUMN IF NOT EXISTS "utxo_value_json" text`,
        );
      }
      if (!claimCols.has("raw_datum_cbor")) {
        await runner.execute(
          `ALTER TABLE "claims" ADD COLUMN IF NOT EXISTS "raw_datum_cbor" text`,
        );
      }
    }
    if (colsByTable.has("nav_snapshots")) {
      await runner.execute(
        `CREATE INDEX IF NOT EXISTS "idx_nav_snapshots_vault_slot" ON "nav_snapshots" USING btree ("vault_id","as_of_slot","id")`,
      );
      await runner.execute(
        `CREATE INDEX IF NOT EXISTS "idx_nav_snapshots_vault_inv_slot" ON "nav_snapshots" USING btree ("vault_id","invalidated_slot","as_of_slot")`,
      );
    }
  };

  if (typeof runner.transaction === "function") {
    await runner.transaction(applySchema);
  } else {
    await applySchema();
  }
}
