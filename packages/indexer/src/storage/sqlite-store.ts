// Native `node:sqlite` (`DatabaseSync`) backend implementing async `IndexerStore`.
// Uses `AsyncLocalStorage` for nested `SAVEPOINT` tracking + a connection-level promise
// mutex so concurrent async `transaction`/`readSnapshot` calls never interleave on SQLite.

import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SCHEMA_DDL } from "../schema.ts";
import {
  BaseIndexerStore,
  type IndexerDialect,
  type IndexerStoreOptions,
  type SqlValue,
} from "./store.ts";

interface SqliteTxContext {
  readonly readOnly: boolean;
  readonly depth: number;
}

function toSqliteParams(params: readonly SqlValue[] | undefined): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => (typeof v === "bigint" ? v.toString() : v));
}

export class SqliteIndexerStore extends BaseIndexerStore {
  readonly dialect: IndexerDialect = "sqlite";
  readonly sqlite: DatabaseSync;
  private readonly path: string;
  private readonly txStorage = new AsyncLocalStorage<SqliteTxContext>();
  private connTail: Promise<void> = Promise.resolve();
  private savepointSeq = 0;
  private closed = false;

  constructor(path = ":memory:", opts: IndexerStoreOptions = {}) {
    super(opts);
    this.path = path;
    this.sqlite = new DatabaseSync(path);
    if (path !== ":memory:") {
      this.sqlite.exec("PRAGMA journal_mode = WAL;");
      this.sqlite.exec("PRAGMA synchronous = NORMAL;");
    }
    this.sqlite.exec("PRAGMA busy_timeout = 5000;");
    // Pre-DDL idempotent upgrade for existing SQLite databases lacking `nav_snapshots.invalidated_slot`
    // so SCHEMA_DDL can safely create `idx_nav_snapshots_vault_inv_slot` on existing tables.
    const existingNavTable = this.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nav_snapshots'")
      .get() as { name?: string } | undefined;
    if (existingNavTable?.name === "nav_snapshots") {
      const preNavCols = this.sqlite
        .prepare("PRAGMA table_info(nav_snapshots)")
        .all() as { name: string }[];
      if (!preNavCols.some((c) => c.name === "invalidated_slot")) {
        this.sqlite.exec("ALTER TABLE nav_snapshots ADD COLUMN invalidated_slot INTEGER");
      }
    }
    this.sqlite.exec(SCHEMA_DDL);
    // Idempotent additive column upgrades for existing SQLite databases
    const stateCols = this.sqlite
      .prepare("PRAGMA table_info(vault_states)")
      .all() as { name: string }[];
    if (!stateCols.some((c) => c.name === "state_address_hex")) {
      this.sqlite.exec("ALTER TABLE vault_states ADD COLUMN state_address_hex TEXT");
    }
    if (!stateCols.some((c) => c.name === "state_assets_json")) {
      this.sqlite.exec("ALTER TABLE vault_states ADD COLUMN state_assets_json TEXT");
    }
    const claimCols = this.sqlite
      .prepare("PRAGMA table_info(claims)")
      .all() as { name: string }[];
    if (!claimCols.some((c) => c.name === "utxo_value_json")) {
      this.sqlite.exec("ALTER TABLE claims ADD COLUMN utxo_value_json TEXT");
    }
    if (!claimCols.some((c) => c.name === "raw_datum_cbor")) {
      this.sqlite.exec("ALTER TABLE claims ADD COLUMN raw_datum_cbor TEXT");
    }
    const configCols = this.sqlite
      .prepare("PRAGMA table_info(vault_configs)")
      .all() as { name: string }[];
    if (!configCols.some((c) => c.name === "config_address_hex")) {
      this.sqlite.exec("ALTER TABLE vault_configs ADD COLUMN config_address_hex TEXT");
    }
    const metaCols = this.sqlite
      .prepare("PRAGMA table_info(metadata_cip68)")
      .all() as { name: string }[];
    if (!metaCols.some((c) => c.name === "metadata_address_hex")) {
      this.sqlite.exec("ALTER TABLE metadata_cip68 ADD COLUMN metadata_address_hex TEXT");
    }
  }

  get dbPath(): string {
    return this.path;
  }

  override isOpen(): boolean {
    return !this.closed;
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    await this.withConnLock(async () => {
      if (!this.closed) {
        this.closed = true;
        this.sqlite.close();
      }
    });
  }

  private async withConnLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.connTail;
    this.connTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  override async queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T | undefined> {
    const exec = () => {
      const row = this.sqlite.prepare(sql).get(...toSqliteParams(params)) as T | undefined;
      return row;
    };
    if (this.txStorage.getStore() !== undefined) {
      return exec();
    }
    return this.withConnLock(async () => exec());
  }

  override async queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T[]> {
    const exec = () =>
      this.sqlite.prepare(sql).all(...toSqliteParams(params)) as unknown as T[];
    if (this.txStorage.getStore() !== undefined) {
      return exec();
    }
    return this.withConnLock(async () => exec());
  }

  override async execute(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<{ readonly changes: number }> {
    const ctx = this.txStorage.getStore();
    if (ctx?.readOnly === true) {
      throw new Error("Cannot execute write statement inside a readSnapshot()");
    }
    const exec = () => {
      const info = this.sqlite.prepare(sql).run(...toSqliteParams(params));
      return { changes: Number(info.changes) };
    };
    if (ctx !== undefined) {
      return exec();
    }
    return this.withConnLock(async () => exec());
  }

  override async executeReturningId(sql: string, params?: readonly SqlValue[]): Promise<number> {
    const ctx = this.txStorage.getStore();
    if (ctx?.readOnly === true) {
      throw new Error("Cannot execute write statement inside a readSnapshot()");
    }
    const exec = () => {
      const info = this.sqlite.prepare(sql).run(...toSqliteParams(params));
      return Number(info.lastInsertRowid);
    };
    if (ctx !== undefined) {
      return exec();
    }
    return this.withConnLock(async () => exec());
  }

  override async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const ctx = this.txStorage.getStore();
    if (ctx !== undefined) {
      if (ctx.readOnly) {
        throw new Error("Cannot invoke write transaction() inside a readSnapshot()");
      }
      const sp = `sp_${++this.savepointSeq}`;
      this.sqlite.exec(`SAVEPOINT ${sp}`);
      try {
        const res = await this.txStorage.run({ readOnly: false, depth: ctx.depth + 1 }, fn);
        this.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
        return res;
      } catch (err) {
        try {
          this.sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore secondary rollback error
        }
        throw err;
      }
    }

    return this.withConnLock(async () => {
      this.sqlite.exec("BEGIN IMMEDIATE");
      try {
        const res = await this.txStorage.run({ readOnly: false, depth: 1 }, fn);
        this.sqlite.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          this.sqlite.exec("ROLLBACK");
        } catch {
          // ignore secondary rollback error
        }
        throw err;
      }
    });
  }

  override async readSnapshot<T>(fn: () => Promise<T>): Promise<T> {
    const ctx = this.txStorage.getStore();
    if (ctx !== undefined) {
      return fn();
    }

    return this.withConnLock(async () => {
      this.sqlite.exec("BEGIN DEFERRED");
      try {
        const res = await this.txStorage.run({ readOnly: true, depth: 1 }, fn);
        this.sqlite.exec("ROLLBACK");
        return res;
      } catch (err) {
        try {
          this.sqlite.exec("ROLLBACK");
        } catch {
          // ignore secondary rollback error
        }
        throw err;
      }
    });
  }
}
