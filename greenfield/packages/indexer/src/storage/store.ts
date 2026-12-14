// Dialect-neutral async `IndexerStore` interface & shared CVS-3 storage engine
// Implements atomic rollback undo logging (`k = 2160`), checkpoint pruning, exponential
// intersection locators, and historical guard derivation ONCE for both SQLite & PostgreSQL.

import type { Hash28, Hash32 } from "@cvs/core";
import {
  TABLE_PRIMARY_KEYS,
  type BlockCursorRow,
  type RollbackLogRow,
  type RollbackTableName,
  type VaultConfigRow,
} from "../schema.ts";

const VALID_COL_RE = /^[a-z_][a-z0-9_]*$/;

export type IndexerDialect = "sqlite" | "postgres";

export type SqlValue = string | number | bigint | Uint8Array | null;

export type SqlRow = Record<string, SqlValue>;

export interface SqlRunner {
  queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T | undefined>;
  queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T[]>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<{ readonly changes: number }>;
  executeReturningId(sql: string, params?: readonly SqlValue[]): Promise<number>;
}

export interface IndexerStoreOptions {
  readonly rollbackWindowDepth?: number;
}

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

export interface IndexerStore extends SqlRunner {
  readonly dialect: IndexerDialect;
  readonly rollbackWindowDepth: number;

  numericDescExpr(col: string): string;
  isOpen(): boolean;
  isHealthy(): Promise<boolean>;
  close(): Promise<void>;

  transaction<T>(fn: () => Promise<T>): Promise<T>;
  readSnapshot<T>(fn: () => Promise<T>): Promise<T>;

  loggedInsert(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    row: Readonly<Record<string, SqlValue>>,
  ): Promise<number>;
  loggedUpdate(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
    updates: Readonly<Record<string, SqlValue>>,
  ): Promise<boolean>;
  loggedDelete(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
  ): Promise<boolean>;
  loggedUpsert(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
    row: Readonly<Record<string, SqlValue>>,
  ): Promise<void>;

  rollbackToSlot(targetSlot: number): Promise<RollbackResult>;
  pruneFinalizedCheckpoints(k?: number): Promise<PruneCheckpointsResult>;

  upsertBlockCursor(
    slot: number,
    blockHash: Hash32,
    blockHeight: number,
    isCheckpoint?: boolean,
  ): Promise<void>;
  recordBlockCursor(
    slot: number,
    blockHash: Hash32,
    blockHeight: number,
    isCheckpoint?: boolean,
  ): Promise<void>;
  getBlockCursor(slot: number): Promise<BlockCursorRow | null>;
  getLatestCursor(): Promise<BlockCursorRow | null>;
  getFinalizedCheckpointSlot(): Promise<number>;
  getExponentialIntersectionLocators(k?: number): Promise<readonly IntersectionLocator[]>;

  deriveHistoricalGuards(
    extraRegistryGuards?: readonly Hash28[],
    extraReceiptPlBasesByVault?: Readonly<Record<Hash28, readonly Hash28[]>>,
  ): Promise<HistoricalGuardsIndex>;
}

export function assertValidTable(table: RollbackTableName): readonly string[] {
  if (!Object.hasOwn(TABLE_PRIMARY_KEYS, table)) {
    throw new Error(`Unknown rollback-managed table: ${String(table)}`);
  }
  return TABLE_PRIMARY_KEYS[table];
}

export function assertValidColumn(col: string): string {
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

function stringifyRollbackJson(obj: Readonly<Record<string, SqlValue>>): string {
  return JSON.stringify(obj, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

// ----------------------------------------------------------------------------
// Shared Base Class Implementing Normative CVS-3 Store Operations
// ----------------------------------------------------------------------------

export abstract class BaseIndexerStore implements IndexerStore {
  abstract readonly dialect: IndexerDialect;
  readonly rollbackWindowDepth: number;

  constructor(opts: IndexerStoreOptions = {}) {
    this.rollbackWindowDepth = opts.rollbackWindowDepth ?? 2160;
  }

  abstract queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T | undefined>;
  abstract queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T[]>;
  abstract execute(sql: string, params?: readonly SqlValue[]): Promise<{ readonly changes: number }>;
  abstract executeReturningId(sql: string, params?: readonly SqlValue[]): Promise<number>;
  abstract transaction<T>(fn: () => Promise<T>): Promise<T>;
  abstract readSnapshot<T>(fn: () => Promise<T>): Promise<T>;
  abstract isOpen(): boolean;
  abstract close(): Promise<void>;

  numericDescExpr(col: string): string {
    const safeCol = assertValidColumn(col);
    return this.dialect === "postgres"
      ? `CAST(${safeCol} AS NUMERIC(39, 0)) DESC`
      : `LENGTH(${safeCol}) DESC, ${safeCol} DESC`;
  }

  async isHealthy(): Promise<boolean> {
    if (!this.isOpen()) return false;
    try {
      const row = await this.queryOne<{ ok?: number }>("SELECT 1 AS ok");
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  private async selectByPk(
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
  ): Promise<Record<string, SqlValue> | null> {
    const pkCols = assertValidTable(table);
    const whereParts: string[] = [];
    const params: SqlValue[] = [];
    for (const col of pkCols) {
      assertValidColumn(col);
      if (!(col in pkValues)) {
        throw new Error(`Missing primary key column "${col}" for table "${table}"`);
      }
      whereParts.push(`${col} = ?`);
      params.push(pkValues[col]!);
    }
    const row = await this.queryOne<Record<string, SqlValue>>(
      `SELECT * FROM ${table} WHERE ${whereParts.join(" AND ")}`,
      params,
    );
    return row ? { ...row } : null;
  }

  private async appendRollbackLog(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkObj: Readonly<Record<string, SqlValue>>,
    op: "INSERT" | "UPDATE" | "DELETE",
    prevRow: Record<string, SqlValue> | null,
  ): Promise<void> {
    await this.execute(
      `INSERT INTO rollback_log (block_slot, block_hash, table_name, row_pk, op, prev_row_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        blockSlot,
        blockHash.toLowerCase(),
        table,
        stringifyRollbackJson(pkObj),
        op,
        prevRow === null ? null : stringifyRollbackJson(prevRow),
      ],
    );
  }

  async loggedInsert(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    row: Readonly<Record<string, SqlValue>>,
  ): Promise<number> {
    const pkCols = assertValidTable(table);
    const usesIdentityId = table === "nav_snapshots";
    const omitIdentityId = usesIdentityId && (row["id"] === undefined || row["id"] === null);
    const cols = Object.keys(row)
      .filter((c) => !(omitIdentityId && c === "id"))
      .map(assertValidColumn);
    if (cols.length === 0) {
      throw new Error(`loggedInsert requires at least one column for table "${table}"`);
    }
    const placeholders = cols.map(() => "?").join(", ");
    const values = cols.map((c) => row[c]!);
    const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`;

    let rowId = 0;
    if (omitIdentityId) {
      rowId = await this.executeReturningId(sql, values);
    } else {
      await this.execute(sql, values);
      if (usesIdentityId && row["id"] !== undefined && row["id"] !== null) {
        rowId = Number(row["id"]);
      }
    }

    const pkObj: Record<string, SqlValue> = {};
    for (const pk of pkCols) {
      if (pk === "id" && omitIdentityId) {
        pkObj[pk] = rowId;
      } else if (pk in row && row[pk] !== undefined) {
        pkObj[pk] = row[pk]!;
      } else {
        throw new Error(`loggedInsert missing PK "${pk}" for table "${table}"`);
      }
    }
    await this.appendRollbackLog(blockSlot, blockHash, table, pkObj, "INSERT", null);
    return rowId;
  }

  async loggedUpdate(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
    updates: Readonly<Record<string, SqlValue>>,
  ): Promise<boolean> {
    const pkCols = assertValidTable(table);
    const prev = await this.selectByPk(table, pkValues);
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
    const params: SqlValue[] = [
      ...updateCols.map((c) => updates[c]!),
      ...pkCols.map((c) => pkValues[c]!),
    ];

    const pkObj: Record<string, SqlValue> = {};
    for (const pk of pkCols) pkObj[pk] = pkValues[pk]!;

    await this.appendRollbackLog(blockSlot, blockHash, table, pkObj, "UPDATE", prev);
    await this.execute(
      `UPDATE ${table} SET ${setParts.join(", ")} WHERE ${whereParts.join(" AND ")}`,
      params,
    );
    return true;
  }

  async loggedDelete(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
  ): Promise<boolean> {
    const pkCols = assertValidTable(table);
    const prev = await this.selectByPk(table, pkValues);
    if (prev === null) {
      return false;
    }
    const whereParts = pkCols.map((c) => `${assertValidColumn(c)} = ?`);
    const params = pkCols.map((c) => pkValues[c]!);

    const pkObj: Record<string, SqlValue> = {};
    for (const pk of pkCols) pkObj[pk] = pkValues[pk]!;

    await this.appendRollbackLog(blockSlot, blockHash, table, pkObj, "DELETE", prev);
    await this.execute(`DELETE FROM ${table} WHERE ${whereParts.join(" AND ")}`, params);
    return true;
  }

  async loggedUpsert(
    blockSlot: number,
    blockHash: Hash32,
    table: RollbackTableName,
    pkValues: Readonly<Record<string, SqlValue>>,
    row: Readonly<Record<string, SqlValue>>,
  ): Promise<void> {
    const existing = await this.selectByPk(table, pkValues);
    if (existing !== null) {
      const pkSet = new Set(assertValidTable(table));
      const updates: Record<string, SqlValue> = {};
      for (const [k, v] of Object.entries(row)) {
        if (!pkSet.has(k)) {
          updates[k] = v;
        }
      }
      await this.loggedUpdate(blockSlot, blockHash, table, pkValues, updates);
    } else {
      await this.loggedInsert(blockSlot, blockHash, table, row);
    }
  }

  async rollbackToSlot(targetSlot: number): Promise<RollbackResult> {
    if (!Number.isSafeInteger(targetSlot) || targetSlot < 0) {
      throw new Error(`Invalid rollback targetSlot: ${String(targetSlot)}`);
    }
    return this.transaction(async () => {
      const finalizedSlot = await this.getFinalizedCheckpointSlot();
      if (finalizedSlot > 0 && targetSlot < finalizedSlot) {
        throw new Error(
          `Cannot roll back to slot ${targetSlot}: precedes finalized checkpoint slot ${finalizedSlot}`,
        );
      }

      const entries = await this.queryAll<RollbackLogRow>(
        "SELECT * FROM rollback_log WHERE block_slot > ? ORDER BY id DESC",
        [targetSlot],
      );

      for (const entry of entries) {
        const pkCols = assertValidTable(entry.table_name);
        const parsedPk: unknown = JSON.parse(entry.row_pk);
        if (parsedPk === null || typeof parsedPk !== "object" || Array.isArray(parsedPk)) {
          throw new Error(`Corrupted rollback_log entry id=${entry.id}: invalid row_pk JSON`);
        }
        const pkObj = parsedPk as Record<string, SqlValue>;

        if (entry.op === "INSERT") {
          const whereParts: string[] = [];
          const params: SqlValue[] = [];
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
          await this.execute(
            `DELETE FROM ${entry.table_name} WHERE ${whereParts.join(" AND ")}`,
            params,
          );
        } else {
          if (entry.prev_row_json === null) {
            throw new Error(
              `Corrupted rollback_log entry id=${entry.id}: missing prev_row_json for ${entry.op}`,
            );
          }
          const parsedPrev: unknown = JSON.parse(entry.prev_row_json);
          if (parsedPrev === null || typeof parsedPrev !== "object" || Array.isArray(parsedPrev)) {
            throw new Error(
              `Corrupted rollback_log entry id=${entry.id}: invalid prev_row_json for ${entry.op}`,
            );
          }
          const prevRow = parsedPrev as Record<string, SqlValue>;
          const cols = Object.keys(prevRow).map(assertValidColumn);
          if (cols.length === 0) {
            throw new Error(
              `Corrupted rollback_log entry id=${entry.id}: empty prev_row_json for ${entry.op}`,
            );
          }
          const pkSet = new Set(pkCols);
          const nonPkCols = cols.filter((c) => !pkSet.has(c));
          const placeholders = cols.map(() => "?").join(", ");
          const values = cols.map((c) => prevRow[c]!);
          const conflictClause =
            nonPkCols.length > 0
              ? `ON CONFLICT (${pkCols.join(", ")}) DO UPDATE SET ${nonPkCols.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}`
              : `ON CONFLICT (${pkCols.join(", ")}) DO NOTHING`;
          await this.execute(
            `INSERT INTO ${entry.table_name} (${cols.join(", ")}) VALUES (${placeholders}) ${conflictClause}`,
            values,
          );
        }
      }

      await this.execute("DELETE FROM rollback_log WHERE block_slot > ?", [targetSlot]);
      const navDel = await this.execute("DELETE FROM nav_snapshots WHERE as_of_slot > ?", [
        targetSlot,
      ]);
      await this.execute(
        "DELETE FROM nav_snapshot_deps WHERE snapshot_id NOT IN (SELECT id FROM nav_snapshots)",
      );
      const curDel = await this.execute("DELETE FROM block_cursors WHERE slot > ?", [targetSlot]);

      return {
        targetSlot,
        replayedEntries: entries.length,
        prunedNavSnapshots: navDel.changes,
        deletedCursors: curDel.changes,
      };
    });
  }

  async pruneFinalizedCheckpoints(k = this.rollbackWindowDepth): Promise<PruneCheckpointsResult> {
    if (!Number.isSafeInteger(k) || k <= 0) {
      throw new Error(
        `Invalid rollback window depth k: ${String(k)} (must be a positive safe integer)`,
      );
    }
    return this.transaction(async () => {
      const tip = await this.getLatestCursor();
      if (!tip || tip.block_height <= k) {
        return { checkpointSlot: null, prunedLogEntries: 0 };
      }
      const cutoffHeight = tip.block_height - k;
      const checkpoint = await this.queryOne<BlockCursorRow>(
        "SELECT * FROM block_cursors WHERE block_height <= ? ORDER BY block_height DESC, slot DESC LIMIT 1",
        [cutoffHeight],
      );
      if (!checkpoint) {
        return { checkpointSlot: null, prunedLogEntries: 0 };
      }
      await this.execute("UPDATE block_cursors SET is_checkpoint = 1 WHERE slot = ?", [
        checkpoint.slot,
      ]);
      const del = await this.execute("DELETE FROM rollback_log WHERE block_slot <= ?", [
        checkpoint.slot,
      ]);
      await this.execute("DELETE FROM block_cursors WHERE slot < ? AND is_checkpoint = 0", [
        checkpoint.slot,
      ]);
      return {
        checkpointSlot: checkpoint.slot,
        prunedLogEntries: del.changes,
      };
    });
  }

  async upsertBlockCursor(
    slot: number,
    blockHash: Hash32,
    blockHeight: number,
    isCheckpoint = false,
  ): Promise<void> {
    await this.execute(
      `INSERT INTO block_cursors (slot, block_hash, block_height, is_checkpoint, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (slot) DO UPDATE SET
         block_hash = EXCLUDED.block_hash,
         block_height = EXCLUDED.block_height,
         is_checkpoint = EXCLUDED.is_checkpoint,
         created_at = EXCLUDED.created_at`,
      [slot, blockHash.toLowerCase(), blockHeight, isCheckpoint ? 1 : 0, new Date().toISOString()],
    );
  }

  async recordBlockCursor(
    slot: number,
    blockHash: Hash32,
    blockHeight: number,
    isCheckpoint = false,
  ): Promise<void> {
    return this.upsertBlockCursor(slot, blockHash, blockHeight, isCheckpoint);
  }

  async getBlockCursor(slot: number): Promise<BlockCursorRow | null> {
    const row = await this.queryOne<BlockCursorRow>(
      "SELECT * FROM block_cursors WHERE slot = ?",
      [slot],
    );
    return row ?? null;
  }

  async getLatestCursor(): Promise<BlockCursorRow | null> {
    const row = await this.queryOne<BlockCursorRow>(
      "SELECT * FROM block_cursors ORDER BY slot DESC LIMIT 1",
    );
    return row ?? null;
  }

  async getFinalizedCheckpointSlot(): Promise<number> {
    const row = await this.queryOne<{ slot: number }>(
      "SELECT slot FROM block_cursors WHERE is_checkpoint = 1 ORDER BY slot DESC LIMIT 1",
    );
    return row?.slot ?? 0;
  }

  async getExponentialIntersectionLocators(
    k = this.rollbackWindowDepth,
  ): Promise<readonly IntersectionLocator[]> {
    return this.readSnapshot(async () => {
      const offsets = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, k];
      const seenSlots = new Set<number>();
      const locators: IntersectionLocator[] = [];

      for (const off of offsets) {
        const row = await this.queryOne<{ slot: number; block_hash: Hash32 }>(
          "SELECT slot, block_hash FROM block_cursors ORDER BY slot DESC LIMIT 1 OFFSET ?",
          [off],
        );
        if (row && !seenSlots.has(row.slot)) {
          seenSlots.add(row.slot);
          locators.push({ slot: row.slot, blockHash: row.block_hash });
        }
      }

      const cp = await this.queryOne<{ slot: number; block_hash: Hash32 }>(
        "SELECT slot, block_hash FROM block_cursors WHERE is_checkpoint = 1 ORDER BY slot DESC LIMIT 1",
      );
      if (cp && !seenSlots.has(cp.slot)) {
        seenSlots.add(cp.slot);
        locators.push({ slot: cp.slot, blockHash: cp.block_hash });
      }

      locators.sort((a, b) => b.slot - a.slot);
      return locators;
    });
  }

  async deriveHistoricalGuards(
    extraRegistryGuards: readonly Hash28[] = [],
    extraReceiptPlBasesByVault?: Readonly<Record<Hash28, readonly Hash28[]>>,
  ): Promise<HistoricalGuardsIndex> {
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

    const rows = await this.queryAll<Pick<VaultConfigRow, "vault_id" | "modules_json" | "terms_json">>(
      "SELECT vault_id, modules_json, terms_json FROM vault_configs",
    );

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
