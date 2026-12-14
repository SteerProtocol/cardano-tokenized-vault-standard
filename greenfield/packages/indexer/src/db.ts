// Unified Indexer Persistence Facade (`@cvs/indexer`):
// - Preserves `CvsIndexerDb` (SQLite `node:sqlite` implementation) for zero-setup dev/tests.
// - Routes `postgres://` / `postgresql://` URLs to `PostgresIndexerStore` (`postgres.js` + Drizzle)
//   and `sqlite://` / file path / `:memory:` to `SqliteIndexerStore` via `createIndexerStore()`.

import {
  PostgresIndexerStore,
  createPgQueryableStore,
  createPostgresJsDriver,
  maskPostgresUrl,
  type PgPoolOptions,
} from "./storage/postgres-store.ts";
import { SqliteIndexerStore } from "./storage/sqlite-store.ts";
import type { IndexerStore, IndexerStoreOptions } from "./storage/store.ts";

export {
  PG_SCHEMA_DDL_STATEMENTS,
  PG_TABLES,
  blockCursorsTable,
  cip113CustodyUtxosTable,
  claimsTable,
  ensurePostgresSchema,
  factoryRegistriesTable,
  metadataCip68Table,
  navSnapshotDepsTable,
  navSnapshotsTable,
  positionSlotsTable,
  requestsTable,
  rollbackLogTable,
  shareHoldersTable,
  shareUtxosTable,
  spentNavDepUtxosTable,
  vaultConfigsTable,
  vaultStatesTable,
  vaultsTable,
} from "./storage/pg-schema.ts";
export {
  BaseIndexerStore,
  assertValidColumn,
  assertValidTable,
  type HistoricalGuardsIndex,
  type IndexerDialect,
  type IndexerStore,
  type IndexerStoreOptions,
  type IntersectionLocator,
  type PruneCheckpointsResult,
  type RollbackResult,
  type SqlRow,
  type SqlRunner,
  type SqlValue,
} from "./storage/store.ts";
export { SqliteIndexerStore } from "./storage/sqlite-store.ts";
export {
  PostgresIndexerStore,
  createPgQueryableStore,
  createPostgresJsDriver,
  maskPostgresUrl,
  translatePositionalParams,
  type PgColumnMeta,
  type PgPoolOptions,
  type PgQueryExecutor,
  type PgQueryResult,
  type PgQueryable,
  type PgTransactionMode,
  type PostgresStoreOptions,
} from "./storage/postgres-store.ts";

export interface CreateIndexerStoreOptions extends IndexerStoreOptions {
  /** Database connection URL (`postgres://...`, `postgresql://...`, `sqlite://...`) or SQLite path. */
  readonly url?: string;
  /** SQLite file path or `":memory:"` (used when `url` is omitted). */
  readonly dbPath?: string;
  /** PostgreSQL pool max connections (default `10`). */
  readonly poolMax?: number;
  /** PostgreSQL idle connection timeout in seconds (default `20`). */
  readonly idleTimeoutSec?: number;
  /** PostgreSQL connect timeout in seconds (default `10`). */
  readonly connectTimeoutSec?: number;
  /** PostgreSQL TLS/SSL option. */
  readonly ssl?: PgPoolOptions["ssl"];
}

/**
 * Backward-compatible SQLite `CvsIndexerDb` class backed by `SqliteIndexerStore`.
 * Exposes `db.sqlite` (`node:sqlite` `DatabaseSync`) and all async `IndexerStore` methods.
 */
export class CvsIndexerDb extends SqliteIndexerStore {
  constructor(path = ":memory:", opts: IndexerStoreOptions = {}) {
    super(path, opts);
  }
}

const POSTGRES_URL_RE = /^(?:postgres|postgresql):\/\//i;
const SQLITE_URL_RE = /^sqlite:\/\//i;
const ANY_URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Factory routing connection targets to the matching `IndexerStore` backend:
 * - `postgres://` or `postgresql://` (case-insensitive) -> `PostgresIndexerStore` (`postgres.js` + Drizzle ORM)
 * - `sqlite://` (case-insensitive) or filesystem path / `":memory:"` -> `SqliteIndexerStore` (`node:sqlite`)
 * - Any other `scheme://` URL -> fail closed with masked error (never treated as SQLite filename)
 */
export async function createIndexerStore(
  opts: CreateIndexerStoreOptions = {},
): Promise<IndexerStore> {
  const target = opts.url ?? opts.dbPath ?? ":memory:";
  if (POSTGRES_URL_RE.test(target)) {
    const driver = createPostgresJsDriver(target, {
      max: opts.poolMax,
      idleTimeoutSec: opts.idleTimeoutSec,
      connectTimeoutSec: opts.connectTimeoutSec,
      ssl: opts.ssl,
    });
    try {
      return await createPgQueryableStore(driver, {
        rollbackWindowDepth: opts.rollbackWindowDepth,
      });
    } catch (err) {
      await driver.close().catch(() => undefined);
      throw err;
    }
  }

  if (SQLITE_URL_RE.test(target)) {
    const sqlitePath = target.replace(SQLITE_URL_RE, "");
    return new SqliteIndexerStore(sqlitePath.length > 0 ? sqlitePath : ":memory:", {
      rollbackWindowDepth: opts.rollbackWindowDepth,
    });
  }

  if (ANY_URL_SCHEME_RE.test(target)) {
    throw new Error(`Unsupported database URL scheme: ${maskPostgresUrl(target)}`);
  }

  return new SqliteIndexerStore(target.length > 0 ? target : ":memory:", {
    rollbackWindowDepth: opts.rollbackWindowDepth,
  });
}
