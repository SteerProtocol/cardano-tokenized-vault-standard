// Native `node:sqlite` (`DatabaseSync`) persistence layer for `@cvs/indexer`
// Zero external DB dependencies, atomic per-block transactions, bounded k=2160 rollback undo log,
// exponential intersection locators, and historical guard derivation (CVS-ECOSYSTEM §6.1–§6.2).

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Hash28, Hash32 } from "@cvs/core";
import {
  SCHEMA_DDL,
  TABLE_PRIMARY_KEYS,
  type BlockCursorRow,
  type RollbackLogRow,
  type RollbackTableName,
  type VaultConfigRow,
} from "./schema.ts";

const VALID_COL_RE = /^[a-z_][a-z0-9_]*$/;

export type SqlRow = Record<string, SQLInputValue>;

export interface RollbackResult {
  readonly targetSlot: number;
  readonly replayedEntries: number;
  readonly prunedNavSnapshots: number;
  readonly deletedCursors: number;
}

export interface PruneCheckpointsResult {
  readonly checkpointSlot: number | null;
  readonly prunedLogEntries: number;
}

export interface IntersectionLocator {
  readonly slot: number;
  readonly blockHash: Hash32;
}

export interface HistoricalGuardsIndex {
  readonly allGuards: ReadonlySet<Hash28>;
  readonly stateGuards: ReadonlySet<Hash28>;
  readonly configGuards: ReadonlySet<Hash28>;
  readonly requestGuards: ReadonlySet<Hash28>;
  readonly claimScripts: ReadonlySet<Hash28>;
  readonly metadataGuards: ReadonlySet<Hash28>;
  readonly plBases: ReadonlySet<Hash28>;
  readonly vaultsByStateGuard: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
  readonly vaultsByConfigGuard: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
  readonly vaultsByRequestGuard: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
  readonly vaultsByClaimScript: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
  readonly vaultsByMetadataGuard: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
  readonly vaultsByBatchLogic: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
  readonly vaultsByPlBase: ReadonlyMap<Hash28, ReadonlySet<Hash28>>;
}

function assertValidTable(table: RollbackTableName): readonly string[] {
  if (!Object.hasOwn(TABLE_PRIMARY_KEYS, table)) {
    throw new Error(`Unknown rollback-managed table: ${String(table)}`);
  }
  return TABLE_PRIMARY_KEYS[table];
}

function assertValidColumn(col: string): string {
  if (!VALID_COL_RE.test(col)) {
    throw new Error(`Invalid SQL column identifier: ${col}`);
  }
  return col;
}

function addToSetMap(map: Map<Hash28, Set<Hash28>>, key: Hash28, vaultId: Hash28): void {
  const k = key.toLowerCase();
  let set = map.get(k);
  if (!set) {
    set = new Set<Hash28>();
    map.set(k, set);
  }
  set.add(vaultId.toLowerCase());
}

export class CvsIndexerDb {
  readonly sqlite: DatabaseSync;
  private readonly path: string;
  private txDepth = 0;
  private inReadSnapshot = false;

  constructor(path = ":memory:") {
    this.path = path;
    this.sqlite = new DatabaseSync(path);
    if (path !== ":memory:") {
      this.sqlite.exec("PRAGMA journal_mode = WAL;");
      this.sqlite.exec("PRAGMA synchronous = NORMAL;");
    }
    this.sqlite.exec("PRAGMA busy_timeout = 5000;");
    this.sqlite.exec(SCHEMA_DDL);
    // Idempotent upgrade for pre-O2 SQLite databases lacking `nav_snapshots.invalidated_slot`
    const navCols = this.sqlite
      .prepare("PRAGMA table_info(nav_snapshots)")
      .all() as { name: string }[];
    if (!navCols.some((c) => c.name === "invalidated_slot")) {
      this.sqlite.exec("ALTER TABLE nav_snapshots ADD COLUMN invalidated_slot INTEGER");
    }
  }

  close(): void {
    this.sqlite.close();
  }

  isHealthy(): boolean {
    try {
      const row = this.sqlite.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  get dbPath(): string {
    return this.path;
  }

  /**
   * Execute `fn` inside an atomic SQLite transaction (`BEGIN IMMEDIATE ... COMMIT` at top level,
   * nested `SAVEPOINT` if already inside a transaction).
   */
  transaction<T>(fn: () => T): T {
    if (this.inReadSnapshot) {
      throw new Error("Cannot invoke write transaction() inside a readSnapshot()");
    }
    if (this.txDepth === 0) {
      this.sqlite.exec("BEGIN IMMEDIATE");
      this.txDepth = 1;
      try {
        const res = fn();
        this.sqlite.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          this.sqlite.exec("ROLLBACK");
        } catch {
          // ignore secondary rollback error
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const sp = `sp_${this.txDepth}`;
    this.sqlite.exec(`SAVEPOINT ${sp}`);
    this.txDepth += 1;
    try {
      const res = fn();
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
    } finally {
      this.txDepth -= 1;
    }
  }

  /**
   * Read-only snapshot transaction (`BEGIN DEFERRED ... COMMIT`) so multi-query reads observe
   * a single coherent database snapshot without tearing.
   */
  readSnapshot<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.sqlite.exec("BEGIN DEFERRED");
    this.txDepth = 1;
    this.inReadSnapshot = true;
    try {
      const res = fn();
      this.sqlite.exec("COMMIT");
      return res;
    } catch (err) {
      try {
        this.sqlite.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    } finally {
      this.inReadSnapshot = false;
      this.txDepth = 0;
    }
  }

  // --------------------------------------------------------------------------
  // Generic Rollback-Logged Mutation Helpers (CVS-ECOSYSTEM §6.1(5))
  // --------------------------------------------------------------------------

  private selectByPk(
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SQLInputValue>>,
  ): Record<string, SQLInputValue> | null {
    const pkCols = assertValidTable(table);
    const whereParts: string[] = [];
    const params: SQLInputValue[] = [];
    for (const col of pkCols) {
      assertValidColumn(col);
      if (!(col in pkValues)) {
        throw new Error(`Missing primary key column "${col}" for table "${table}"`);
      }
      whereParts.push(`${col} = ?`);
      params.push(pkValues[col]!);
    }
    const row = this.sqlite
      .prepare(`SELECT * FROM ${table} WHERE ${whereParts.join(" AND ")}`)
      .get(...params) as Record<string, SQLInputValue> | undefined;
    return row ? { ...row } : null;
  }

  private appendRollbackLog(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkObj: Readonly<Record<string, SQLInputValue>>,
    op: "INSERT" | "UPDATE" | "DELETE",
    prevRow: Record<string, SQLInputValue> | null,
  ): void {
    this.sqlite
      .prepare(
        `INSERT INTO rollback_log (block_slot, block_hash, table_name, row_pk, op, prev_row_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        blockSlot,
        blockHash.toLowerCase(),
        table,
        JSON.stringify(pkObj),
        op,
        prevRow === null ? null : JSON.stringify(prevRow),
      );
  }

  /**
   * Insert a row and record an `INSERT` undo log entry inside the current transaction.
   * Returns `lastInsertRowid` (useful for auto-increment `nav_snapshots`).
   */
  loggedInsert(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    row: Readonly<Record<string, SQLInputValue>>,
  ): number {
    const pkCols = assertValidTable(table);
    const cols = Object.keys(row).map(assertValidColumn);
    if (cols.length === 0) {
      throw new Error(`loggedInsert requires at least one column for table "${table}"`);
    }
    const placeholders = cols.map(() => "?").join(", ");
    const values = cols.map((c) => row[c]!);
    const info = this.sqlite
      .prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`)
      .run(...values);
    const rowId = Number(info.lastInsertRowid);

    const pkObj: Record<string, SQLInputValue> = {};
    for (const pk of pkCols) {
      if (pk in row && row[pk] !== undefined) {
        pkObj[pk] = row[pk]!;
      } else if (table === "nav_snapshots" && pk === "id") {
        pkObj[pk] = rowId;
      } else {
        throw new Error(`loggedInsert missing PK "${pk}" for table "${table}"`);
      }
    }
    this.appendRollbackLog(blockSlot, blockHash, table, pkObj, "INSERT", null);
    return rowId;
  }

  /**
   * Update a row in-place after recording the complete `prev_row_json` in `rollback_log`.
   * Essential for `ProposeUpdate`/`CancelUpdate`, `FinalizeClose`, and UTxO spend transitions.
   */
  loggedUpdate(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SQLInputValue>>,
    updates: Readonly<Record<string, SQLInputValue>>,
  ): boolean {
    const pkCols = assertValidTable(table);
    const prev = this.selectByPk(table, pkValues);
    if (prev === null) {
      return false;
    }
    const pkSet = new Set(pkCols);
    const updateCols = Object.keys(updates).map(assertValidColumn);
    for (const col of updateCols) {
      if (pkSet.has(col)) {
        throw new Error(`loggedUpdate cannot modify primary key column "${col}" on table "${table}"`);
      }
    }
    if (updateCols.length === 0) {
      return true;
    }
    const setParts = updateCols.map((c) => `${c} = ?`);
    const whereParts = pkCols.map((c) => `${assertValidColumn(c)} = ?`);
    const params: SQLInputValue[] = [
      ...updateCols.map((c) => updates[c]!),
      ...pkCols.map((c) => pkValues[c]!),
    ];

    const pkObj: Record<string, SQLInputValue> = {};
    for (const pk of pkCols) pkObj[pk] = pkValues[pk]!;

    this.appendRollbackLog(blockSlot, blockHash, table, pkObj, "UPDATE", prev);
    this.sqlite
      .prepare(`UPDATE ${table} SET ${setParts.join(", ")} WHERE ${whereParts.join(" AND ")}`)
      .run(...params);
    return true;
  }

  /**
   * Delete a row after recording the complete `prev_row_json` in `rollback_log`.
   */
  loggedDelete(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SQLInputValue>>,
  ): boolean {
    const pkCols = assertValidTable(table);
    const prev = this.selectByPk(table, pkValues);
    if (prev === null) {
      return false;
    }
    const whereParts = pkCols.map((c) => `${assertValidColumn(c)} = ?`);
    const params = pkCols.map((c) => pkValues[c]!);

    const pkObj: Record<string, SQLInputValue> = {};
    for (const pk of pkCols) pkObj[pk] = pkValues[pk]!;

    this.appendRollbackLog(blockSlot, blockHash, table, pkObj, "DELETE", prev);
    this.sqlite
      .prepare(`DELETE FROM ${table} WHERE ${whereParts.join(" AND ")}`)
      .run(...params);
    return true;
  }

  /**
   * Upsert a row: performs `loggedUpdate` if PK exists, otherwise `loggedInsert`.
   */
  loggedUpsert(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SQLInputValue>>,
    row: Readonly<Record<string, SQLInputValue>>,
  ): void {
    const existing = this.selectByPk(table, pkValues);
    if (existing !== null) {
      const pkSet = new Set(assertValidTable(table));
      const updates: Record<string, SQLInputValue> = {};
      for (const [k, v] of Object.entries(row)) {
        if (!pkSet.has(k)) {
          updates[k] = v;
        }
      }
      this.loggedUpdate(blockSlot, blockHash, table, pkValues, updates);
    } else {
      this.loggedInsert(blockSlot, blockHash, table, row);
    }
  }

  // --------------------------------------------------------------------------
  // Atomic Rollback Replay, NAV Pruning & Finality Checkpointing (§6.1(5))
  // --------------------------------------------------------------------------

  /**
   * Roll back all indexed state strictly above `targetSlot` in a single atomic transaction:
   * 1. Replays `rollback_log WHERE block_slot > targetSlot ORDER BY id DESC`.
   * 2. Deletes replayed `rollback_log` entries.
   * 3. Prunes off-chain/cached `nav_snapshots WHERE as_of_slot > targetSlot`.
   * 4. Deletes rolled-back `block_cursors WHERE slot > targetSlot`.
   */
  rollbackToSlot(targetSlot: number): RollbackResult {
    if (!Number.isSafeInteger(targetSlot) || targetSlot < 0) {
      throw new Error(`Invalid rollback targetSlot: ${String(targetSlot)}`);
    }
    return this.transaction(() => {
      const finalizedSlot = this.getFinalizedCheckpointSlot();
      if (finalizedSlot > 0 && targetSlot < finalizedSlot) {
        throw new Error(
          `Cannot roll back to slot ${targetSlot}: precedes finalized checkpoint slot ${finalizedSlot}`,
        );
      }

      const entries = this.sqlite
        .prepare("SELECT * FROM rollback_log WHERE block_slot > ? ORDER BY id DESC")
        .all(targetSlot) as unknown as RollbackLogRow[];

      for (const entry of entries) {
        const pkCols = assertValidTable(entry.table_name);
        const pkObj = JSON.parse(entry.row_pk) as Record<string, SQLInputValue>;
        if (pkObj === null || typeof pkObj !== "object") {
          throw new Error(`Corrupted rollback_log entry id=${entry.id}: invalid row_pk JSON`);
        }

        if (entry.op === "INSERT") {
          const whereParts: string[] = [];
          const params: SQLInputValue[] = [];
          for (const c of pkCols) {
            assertValidColumn(c);
            if (!Object.hasOwn(pkObj, c) || pkObj[c] === undefined) {
              throw new Error(
                `Corrupted rollback_log entry id=${entry.id}: missing PK column "${c}" for table "${entry.table_name}"`,
              );
            }
            whereParts.push(`${c} = ?`);
            params.push(pkObj[c]!);
          }
          this.sqlite
            .prepare(`DELETE FROM ${entry.table_name} WHERE ${whereParts.join(" AND ")}`)
            .run(...params);
        } else {
          if (entry.prev_row_json === null) {
            throw new Error(
              `Corrupted rollback_log entry id=${entry.id}: missing prev_row_json for ${entry.op}`,
            );
          }
          const prevRow = JSON.parse(entry.prev_row_json) as Record<string, SQLInputValue>;
          const cols = Object.keys(prevRow).map(assertValidColumn);
          const placeholders = cols.map(() => "?").join(", ");
          const values = cols.map((c) => prevRow[c]!);
          this.sqlite
            .prepare(
              `INSERT OR REPLACE INTO ${entry.table_name} (${cols.join(", ")}) VALUES (${placeholders})`,
            )
            .run(...values);
        }
      }

      this.sqlite.prepare("DELETE FROM rollback_log WHERE block_slot > ?").run(targetSlot);
      const navDel = this.sqlite
        .prepare("DELETE FROM nav_snapshots WHERE as_of_slot > ?")
        .run(targetSlot);
      this.sqlite
        .prepare(
          "DELETE FROM nav_snapshot_deps WHERE snapshot_id NOT IN (SELECT id FROM nav_snapshots)",
        )
        .run();
      const curDel = this.sqlite
        .prepare("DELETE FROM block_cursors WHERE slot > ?")
        .run(targetSlot);

      return {
        targetSlot,
        replayedEntries: entries.length,
        prunedNavSnapshots: Number(navDel.changes),
        deletedCursors: Number(curDel.changes),
      };
    });
  }

  /**
   * Mark finalized checkpoints older than `tip_height - k` and delete superseded `rollback_log` entries.
   */
  pruneFinalizedCheckpoints(k = 2160): PruneCheckpointsResult {
    if (!Number.isSafeInteger(k) || k <= 0) {
      throw new Error(
        `Invalid rollback window depth k: ${String(k)} (must be a positive safe integer)`,
      );
    }
    return this.transaction(() => {
      const tip = this.getLatestCursor();
      if (!tip || tip.block_height <= k) {
        return { checkpointSlot: null, prunedLogEntries: 0 };
      }
      const cutoffHeight = tip.block_height - k;
      const checkpoint = this.sqlite
        .prepare(
          "SELECT * FROM block_cursors WHERE block_height <= ? ORDER BY block_height DESC, slot DESC LIMIT 1",
        )
        .get(cutoffHeight) as BlockCursorRow | undefined;
      if (!checkpoint) {
        return { checkpointSlot: null, prunedLogEntries: 0 };
      }
      this.sqlite
        .prepare("UPDATE block_cursors SET is_checkpoint = 1 WHERE slot = ?")
        .run(checkpoint.slot);
      const del = this.sqlite
        .prepare("DELETE FROM rollback_log WHERE block_slot <= ?")
        .run(checkpoint.slot);
      this.sqlite
        .prepare("DELETE FROM block_cursors WHERE slot < ? AND is_checkpoint = 0")
        .run(checkpoint.slot);
      return {
        checkpointSlot: checkpoint.slot,
        prunedLogEntries: Number(del.changes),
      };
    });
  }

  // --------------------------------------------------------------------------
  // Cursor & Exponential Intersection Locator Queries (§6.1(2))
  // --------------------------------------------------------------------------

  upsertBlockCursor(slot: number, blockHash: Hash32, blockHeight: number, isCheckpoint = false): void {
    this.sqlite
      .prepare(
        `INSERT OR REPLACE INTO block_cursors (slot, block_hash, block_height, is_checkpoint, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(slot, blockHash.toLowerCase(), blockHeight, isCheckpoint ? 1 : 0, new Date().toISOString());
  }

  getLatestCursor(): BlockCursorRow | null {
    const row = this.sqlite
      .prepare("SELECT * FROM block_cursors ORDER BY slot DESC LIMIT 1")
      .get() as BlockCursorRow | undefined;
    return row ?? null;
  }

  getFinalizedCheckpointSlot(): number {
    const row = this.sqlite
      .prepare("SELECT slot FROM block_cursors WHERE is_checkpoint = 1 ORDER BY slot DESC LIMIT 1")
      .get() as { slot: number } | undefined;
    return row?.slot ?? 0;
  }

  /**
   * Build exponential backward intersection locators at offsets
   * `0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, k` anchored by latest checkpoint.
   */
  getExponentialIntersectionLocators(k = 2160): readonly IntersectionLocator[] {
    const offsets = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, k];
    const seenSlots = new Set<number>();
    const locators: IntersectionLocator[] = [];
    const stmt = this.sqlite.prepare(
      "SELECT slot, block_hash FROM block_cursors ORDER BY slot DESC LIMIT 1 OFFSET ?",
    );

    for (const off of offsets) {
      const row = stmt.get(off) as { slot: number; block_hash: Hash32 } | undefined;
      if (row && !seenSlots.has(row.slot)) {
        seenSlots.add(row.slot);
        locators.push({ slot: row.slot, blockHash: row.block_hash });
      }
    }

    const cp = this.sqlite
      .prepare(
        "SELECT slot, block_hash FROM block_cursors WHERE is_checkpoint = 1 ORDER BY slot DESC LIMIT 1",
      )
      .get() as { slot: number; block_hash: Hash32 } | undefined;
    if (cp && !seenSlots.has(cp.slot)) {
      seenSlots.add(cp.slot);
      locators.push({ slot: cp.slot, blockHash: cp.block_hash });
    }

    locators.sort((a, b) => b.slot - a.slot);
    return locators;
  }

  // --------------------------------------------------------------------------
  // Historical Guards Derivation from ALL `vault_configs` Rows (§6.1(4))
  // --------------------------------------------------------------------------

  deriveHistoricalGuards(
    extraRegistryGuards: readonly Hash28[] = [],
    extraReceiptPlBasesByVault?: Readonly<Record<Hash28, readonly Hash28[]>>,
  ): HistoricalGuardsIndex {
    const allGuards = new Set<Hash28>();
    const stateGuards = new Set<Hash28>();
    const configGuards = new Set<Hash28>();
    const requestGuards = new Set<Hash28>();
    const claimScripts = new Set<Hash28>();
    const metadataGuards = new Set<Hash28>();
    const plBases = new Set<Hash28>();

    const vaultsByStateGuard = new Map<Hash28, Set<Hash28>>();
    const vaultsByConfigGuard = new Map<Hash28, Set<Hash28>>();
    const vaultsByRequestGuard = new Map<Hash28, Set<Hash28>>();
    const vaultsByClaimScript = new Map<Hash28, Set<Hash28>>();
    const vaultsByMetadataGuard = new Map<Hash28, Set<Hash28>>();
    const vaultsByBatchLogic = new Map<Hash28, Set<Hash28>>();
    const vaultsByPlBase = new Map<Hash28, Set<Hash28>>();

    for (const rg of extraRegistryGuards) {
      allGuards.add(rg.toLowerCase());
    }

    const rows = this.sqlite
      .prepare("SELECT vault_id, modules_json, terms_json FROM vault_configs")
      .all() as unknown as Pick<VaultConfigRow, "vault_id" | "modules_json" | "terms_json">[];

    for (const row of rows) {
      const vid = row.vault_id.toLowerCase();
      const modules = JSON.parse(row.modules_json) as {
        stateGuard?: string;
        configGuard?: string;
        requestGuard?: string;
        claimScript?: string | null;
        metadataGuard?: string;
        batchLogic?: string | null;
      };
      const terms = JSON.parse(row.terms_json) as {
        underlyingCip113?: { programmableLogicBase?: string } | null;
        shareProfile?: { kind?: string; protocol?: { programmableLogicBase?: string } };
      };

      if (modules.stateGuard) {
        const h = modules.stateGuard.toLowerCase();
        stateGuards.add(h);
        allGuards.add(h);
        addToSetMap(vaultsByStateGuard, h, vid);
      }
      if (modules.configGuard) {
        const h = modules.configGuard.toLowerCase();
        configGuards.add(h);
        allGuards.add(h);
        addToSetMap(vaultsByConfigGuard, h, vid);
      }
      if (modules.requestGuard) {
        const h = modules.requestGuard.toLowerCase();
        requestGuards.add(h);
        allGuards.add(h);
        addToSetMap(vaultsByRequestGuard, h, vid);
      }
      if (modules.claimScript) {
        const h = modules.claimScript.toLowerCase();
        claimScripts.add(h);
        allGuards.add(h);
        addToSetMap(vaultsByClaimScript, h, vid);
      }
      if (modules.metadataGuard) {
        const h = modules.metadataGuard.toLowerCase();
        metadataGuards.add(h);
        allGuards.add(h);
        addToSetMap(vaultsByMetadataGuard, h, vid);
      }
      if (modules.batchLogic) {
        const h = modules.batchLogic.toLowerCase();
        addToSetMap(vaultsByBatchLogic, h, vid);
      }
      if (terms.underlyingCip113?.programmableLogicBase) {
        const plb = terms.underlyingCip113.programmableLogicBase.toLowerCase();
        plBases.add(plb);
        allGuards.add(plb);
        addToSetMap(vaultsByPlBase, plb, vid);
      }
      if (
        terms.shareProfile?.kind === "Cip113Programmable" &&
        terms.shareProfile.protocol?.programmableLogicBase
      ) {
        const plb = terms.shareProfile.protocol.programmableLogicBase.toLowerCase();
        plBases.add(plb);
        allGuards.add(plb);
        addToSetMap(vaultsByPlBase, plb, vid);
      }
    }

    if (extraReceiptPlBasesByVault) {
      for (const [rawVid, plbs] of Object.entries(extraReceiptPlBasesByVault)) {
        const vid = rawVid.toLowerCase();
        for (const rawPlb of plbs) {
          const plb = rawPlb.toLowerCase();
          plBases.add(plb);
          allGuards.add(plb);
          addToSetMap(vaultsByPlBase, plb, vid);
        }
      }
    }

    return {
      allGuards,
      stateGuards,
      configGuards,
      requestGuards,
      claimScripts,
      metadataGuards,
      plBases,
      vaultsByStateGuard,
      vaultsByConfigGuard,
      vaultsByRequestGuard,
      vaultsByClaimScript,
      vaultsByMetadataGuard,
      vaultsByBatchLogic,
      vaultsByPlBase,
    };
  }
}
