// Production PostgreSQL `IndexerStore` backend via `postgres` (`postgres.js`) + Drizzle ORM.
// Zero WASM imports: accepts any `PgQueryable` driver so tests can inject an in-process
// driver adapter while production runs against PostgreSQL with connection pooling and
// `REPEATABLE READ READ ONLY` snapshot isolation on dedicated pooled connections.

import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { PG_TABLES, ensurePostgresSchema } from "./pg-schema.ts";
import {
  BaseIndexerStore,
  type IndexerDialect,
  type IndexerStoreOptions,
  type SqlValue,
} from "./store.ts";

// PostgreSQL OID for 64-bit integer (`int8` / `BIGINT`, also returned by `COUNT(*)`).
const PG_OID_INT8 = 20;

// Fallback int8 column names when a custom `PgQueryable` omits column OID metadata.
const INT8_COLUMN_NAMES: ReadonlySet<string> = new Set([
  "slot",
  "block_height",
  "id",
  "block_slot",
  "created_slot",
  "updated_slot",
  "closed_slot",
  "template_version",
  "seed_index",
  "config_version",
  "close_after",
  "pause_expires_at",
  "deadline_posix_ms",
  "resolved_slot",
  "delivered_slot",
  "spent_slot",
  "opened_slot",
  "as_of_slot",
  "valid_from",
  "valid_to",
  "invalidated_slot",
  "snapshot_id",
  "cnt",
  "ok",
  "cur_config_version",
  "cur_close_after",
]);

export type PgTransactionMode = "write" | "read_snapshot";

export interface PgColumnMeta {
  readonly name: string;
  readonly dataTypeID?: number;
}

export interface PgQueryResult<T = Record<string, unknown>> {
  readonly rows: readonly T[];
  readonly rowCount: number;
  readonly columns?: readonly PgColumnMeta[];
}

export interface PgQueryExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<T>>;
  savepoint?<T>(fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T>;
}

export interface PgQueryable extends PgQueryExecutor {
  begin<T>(mode: PgTransactionMode, fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly drizzle?: PostgresJsDatabase<typeof PG_TABLES>;
  readonly label?: string;
}

export interface PgPoolOptions {
  readonly max?: number;
  readonly idleTimeoutSec?: number;
  readonly connectTimeoutSec?: number;
  readonly ssl?: boolean | "require" | "prefer" | "allow" | "verify-full";
}

export interface PostgresStoreOptions extends IndexerStoreOptions {
  readonly label?: string;
}

interface PgTxContext {
  readonly executor: PgQueryExecutor;
  readonly readOnly: boolean;
  readonly depth: number;
}

// ----------------------------------------------------------------------------
// Dialect Helpers: Positional `?` -> `$1..$N`, Row Normalization, URL Masking
// ----------------------------------------------------------------------------

const POSTGRES_SCHEME_RE = /^(?:postgres|postgresql):\/\//i;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;
const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

function scanSqlNonCodeToken(sql: string, i: number): number | null {
  const n = sql.length;
  const ch = sql[i]!;

  // Escape string literal: E'...' or e'...' (only when not preceded by an identifier char)
  if (
    (ch === "E" || ch === "e") &&
    sql[i + 1] === "'" &&
    (i === 0 || !IDENT_CHAR_RE.test(sql[i - 1]!))
  ) {
    let j = i + 2;
    while (j < n) {
      const c = sql[j]!;
      j += 1;
      if (c === "\\") {
        if (j < n) j += 1;
      } else if (c === "'") {
        if (sql[j] === "'") {
          j += 1;
        } else {
          break;
        }
      }
    }
    return j;
  }

  // Standard single-quoted literal: '...'
  if (ch === "'") {
    let j = i + 1;
    while (j < n) {
      const c = sql[j]!;
      j += 1;
      if (c === "'") {
        if (sql[j] === "'") {
          j += 1;
        } else {
          break;
        }
      }
    }
    return j;
  }

  // Double-quoted identifier: "..."
  if (ch === '"') {
    let j = i + 1;
    while (j < n) {
      const c = sql[j]!;
      j += 1;
      if (c === '"') {
        if (sql[j] === '"') {
          j += 1;
        } else {
          break;
        }
      }
    }
    return j;
  }

  // Dollar-quoted string literal: $tag$...$tag$ (only when not preceded by an identifier char)
  if (ch === "$" && (i === 0 || !IDENT_CHAR_RE.test(sql[i - 1]!))) {
    const tagMatch = DOLLAR_TAG_RE.exec(sql.slice(i));
    if (tagMatch) {
      const tag = tagMatch[0];
      const closeIdx = sql.indexOf(tag, i + tag.length);
      return closeIdx === -1 ? n : closeIdx + tag.length;
    }
  }

  // Line comment: -- ... \n
  if (ch === "-" && sql[i + 1] === "-") {
    let j = i + 2;
    while (j < n && sql[j] !== "\n") {
      j += 1;
    }
    return j;
  }

  // Nested block comment: /* ... /* ... */ ... */
  if (ch === "/" && sql[i + 1] === "*") {
    let j = i + 2;
    let depth = 1;
    while (j < n && depth > 0) {
      if (sql[j] === "/" && sql[j + 1] === "*") {
        depth += 1;
        j += 2;
      } else if (sql[j] === "*" && sql[j + 1] === "/") {
        depth -= 1;
        j += 2;
      } else {
        j += 1;
      }
    }
    return j;
  }

  return null;
}

/**
 * Translate SQLite-style `?` positional parameters to PostgreSQL `$1, $2, ...`,
 * skipping single-quoted literals, `E'...'` escape literals, `$tag$...$tag$` dollar-quoted
 * literals, double-quoted identifiers, line comments, and nested block comments.
 */
export function translatePositionalParams(sql: string): string {
  let out = "";
  let paramIdx = 0;
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const nextIdx = scanSqlNonCodeToken(sql, i);
    if (nextIdx !== null) {
      out += sql.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }
    if (sql[i] === "?") {
      paramIdx += 1;
      out += `$${paramIdx}`;
      i += 1;
      continue;
    }
    out += sql[i]!;
    i += 1;
  }
  return out;
}

function hasUnquotedReturningClause(sql: string): boolean {
  let stripped = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const nextIdx = scanSqlNonCodeToken(sql, i);
    if (nextIdx !== null) {
      stripped += " ";
      i = nextIdx;
      continue;
    }
    stripped += sql[i]!;
    i += 1;
  }
  return /\bRETURNING\b/i.test(stripped);
}

/** Mask password credentials in a PostgreSQL connection URL before logging/error reporting. */
export function maskPostgresUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password.length > 0) {
      parsed.password = "***";
    }
    const entries = Array.from(parsed.searchParams.entries());
    const hasSecretParam = entries.some(([k]) => {
      const lower = k.toLowerCase();
      return lower === "password" || lower === "pass";
    });
    if (hasSecretParam) {
      parsed.search = "";
      for (const [k, v] of entries) {
        const lower = k.toLowerCase();
        parsed.searchParams.append(k, lower === "password" || lower === "pass" ? "***" : v);
      }
    }
    return parsed.toString();
  } catch {
    const masked = url
      .replace(/:\/\/[^/\s?#]*@/g, "://***@")
      .replace(/([?&](?:password|pass)=)[^&#]*/gi, "$1***");
    const schemeSep = masked.indexOf("://");
    if (schemeSep === -1) {
      if (masked.includes(":") || masked.includes("@")) {
        return "<redacted-invalid-postgres-url>";
      }
      return masked;
    }
    const afterScheme = masked.slice(schemeSep + 3);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    const hostPart = authority.startsWith("***@") ? authority.slice(4) : authority;
    const hostWithoutPort = hostPart.replace(/:[0-9]{1,5}$/, "");
    if (hostWithoutPort.includes(":") || hostWithoutPort.includes("@")) {
      return "<redacted-invalid-postgres-url>";
    }
    return masked;
  }
}

function toPgParams(params: readonly SqlValue[] | undefined): unknown[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => (typeof v === "bigint" ? v.toString() : v));
}

function coerceInt8Value(val: unknown): unknown {
  if (val === null || val === undefined || typeof val === "number") return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string" && /^-?[0-9]+$/.test(val)) {
    const num = Number(val);
    if (Number.isSafeInteger(num)) {
      return num;
    }
  }
  return val;
}

function normalizePgRow<T>(
  row: Record<string, unknown>,
  columns?: readonly PgColumnMeta[],
): T {
  const int8Cols = new Set<string>();
  if (columns && columns.length > 0) {
    for (const col of columns) {
      if (col.dataTypeID === PG_OID_INT8) {
        int8Cols.add(col.name);
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (int8Cols.has(k) || (columns === undefined && INT8_COLUMN_NAMES.has(k))) {
      out[k] = coerceInt8Value(v);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

// ----------------------------------------------------------------------------
// Production `postgres.js` + Drizzle Driver
// ----------------------------------------------------------------------------

function wrapPostgresJsClient(
  client: Pick<Sql, "unsafe"> & {
    savepoint?: TransactionSql["savepoint"];
  },
): PgQueryExecutor {
  const exec: PgQueryExecutor = {
    async query<T = Record<string, unknown>>(
      sqlText: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<T>> {
      const bound = (params ?? []) as Parameters<Sql["unsafe"]>[1];
      const res = await client.unsafe(sqlText, bound);
      const rawColumns = (res as { columns?: readonly { name: string; type?: number }[] }).columns;
      const columns: PgColumnMeta[] | undefined = rawColumns
        ? rawColumns.map((c) => ({ name: c.name, dataTypeID: c.type }))
        : undefined;
      const rowCount =
        typeof (res as { count?: unknown }).count === "number"
          ? (res as { count: number }).count
          : res.length;
      return {
        rows: Array.from(res) as T[],
        rowCount,
        columns,
      };
    },
  };
  if (typeof client.savepoint === "function") {
    const spFn = client.savepoint.bind(client);
    return {
      ...exec,
      async savepoint<T>(fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T> {
        return (await spFn(async (spSql) => fn(wrapPostgresJsClient(spSql)))) as T;
      },
    };
  }
  return exec;
}

export function createPostgresJsDriver(url: string, poolOpts: PgPoolOptions = {}): PgQueryable {
  if (typeof url !== "string" || !POSTGRES_SCHEME_RE.test(url)) {
    throw new Error(`Invalid PostgreSQL URL: ${maskPostgresUrl(String(url))}`);
  }
  if (poolOpts.max !== undefined && (!Number.isSafeInteger(poolOpts.max) || poolOpts.max < 1)) {
    throw new Error(`Invalid PostgreSQL pool max: ${String(poolOpts.max)}`);
  }
  if (
    poolOpts.idleTimeoutSec !== undefined &&
    (!Number.isFinite(poolOpts.idleTimeoutSec) || poolOpts.idleTimeoutSec < 0)
  ) {
    throw new Error(`Invalid PostgreSQL idleTimeoutSec: ${String(poolOpts.idleTimeoutSec)}`);
  }
  if (
    poolOpts.connectTimeoutSec !== undefined &&
    (!Number.isFinite(poolOpts.connectTimeoutSec) || poolOpts.connectTimeoutSec <= 0)
  ) {
    throw new Error(`Invalid PostgreSQL connectTimeoutSec: ${String(poolOpts.connectTimeoutSec)}`);
  }

  let sql: Sql;
  try {
    sql = postgres(url, {
      max: poolOpts.max ?? 10,
      idle_timeout: poolOpts.idleTimeoutSec ?? 20,
      connect_timeout: poolOpts.connectTimeoutSec ?? 10,
      ...(poolOpts.ssl !== undefined ? { ssl: poolOpts.ssl } : {}),
      onnotice: () => undefined,
    });
  } catch {
    throw new Error(`Invalid PostgreSQL URL: ${maskPostgresUrl(url)}`);
  }
  const drizzleDb = drizzle(sql, { schema: PG_TABLES });
  const rootExec = wrapPostgresJsClient(sql);

  return {
    drizzle: drizzleDb,
    label: maskPostgresUrl(url),
    query: (sqlText, params) => rootExec.query(sqlText, params),
    async begin<T>(mode: PgTransactionMode, fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T> {
      if (mode === "read_snapshot") {
        return sql.begin("isolation level repeatable read read only", async (txSql) => {
          return fn(wrapPostgresJsClient(txSql));
        }) as Promise<T>;
      }
      return sql.begin(async (txSql) => {
        return fn(wrapPostgresJsClient(txSql));
      }) as Promise<T>;
    },
    async close(): Promise<void> {
      await sql.end({ timeout: 5 });
    },
  };
}

// ----------------------------------------------------------------------------
// PostgresIndexerStore
// ----------------------------------------------------------------------------

export class PostgresIndexerStore extends BaseIndexerStore {
  readonly dialect: IndexerDialect = "postgres";
  readonly driver: PgQueryable;
  readonly drizzle?: PostgresJsDatabase<typeof PG_TABLES>;
  readonly connectionLabel: string;
  private readonly txStorage = new AsyncLocalStorage<PgTxContext>();
  private savepointSeq = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(driver: PgQueryable, opts: PostgresStoreOptions = {}) {
    super(opts);
    this.driver = driver;
    this.drizzle = driver.drizzle;
    this.connectionLabel = opts.label ?? driver.label ?? "postgres://***";
  }

  async ensureSchema(): Promise<void> {
    await ensurePostgresSchema(this);
  }

  override isOpen(): boolean {
    return !this.closed;
  }

  override close(): Promise<void> {
    if (this.closePromise === null) {
      this.closed = true;
      this.closePromise = this.driver.close();
    }
    return this.closePromise;
  }

  private currentExecutor(): PgQueryExecutor {
    return this.txStorage.getStore()?.executor ?? this.driver;
  }

  override async queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T | undefined> {
    const translated = translatePositionalParams(sql);
    const res = await this.currentExecutor().query<Record<string, unknown>>(
      translated,
      toPgParams(params),
    );
    const first = res.rows[0];
    return first === undefined ? undefined : normalizePgRow<T>(first, res.columns);
  }

  override async queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T[]> {
    const translated = translatePositionalParams(sql);
    const res = await this.currentExecutor().query<Record<string, unknown>>(
      translated,
      toPgParams(params),
    );
    return res.rows.map((r) => normalizePgRow<T>(r, res.columns));
  }

  override async execute(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<{ readonly changes: number }> {
    const translated = translatePositionalParams(sql);
    const res = await this.currentExecutor().query(translated, toPgParams(params));
    return { changes: res.rowCount };
  }

  override async executeReturningId(sql: string, params?: readonly SqlValue[]): Promise<number> {
    const trimmed = sql.trim().replace(/;+$/, "");
    const withReturning = hasUnquotedReturningClause(trimmed) ? trimmed : `${trimmed}\nRETURNING id`;
    const translated = translatePositionalParams(withReturning);
    const res = await this.currentExecutor().query<Record<string, unknown>>(
      translated,
      toPgParams(params),
    );
    const first = res.rows[0];
    if (!first || !("id" in first)) {
      throw new Error("PostgreSQL INSERT ... RETURNING id did not return an id row");
    }
    const normalized = normalizePgRow<{ id: number }>(first, res.columns);
    return Number(normalized.id);
  }

  override async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const ctx = this.txStorage.getStore();
    if (ctx !== undefined) {
      if (ctx.readOnly) {
        throw new Error("Cannot invoke write transaction() inside a readSnapshot()");
      }
      if (typeof ctx.executor.savepoint === "function") {
        return ctx.executor.savepoint(async (spExec) =>
          this.txStorage.run({ executor: spExec, readOnly: false, depth: ctx.depth + 1 }, fn),
        );
      }
      const sp = `sp_${++this.savepointSeq}`;
      await ctx.executor.query(`SAVEPOINT ${sp}`);
      try {
        const res = await this.txStorage.run(
          { executor: ctx.executor, readOnly: false, depth: ctx.depth + 1 },
          fn,
        );
        await ctx.executor.query(`RELEASE SAVEPOINT ${sp}`);
        return res;
      } catch (err) {
        try {
          await ctx.executor.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          await ctx.executor.query(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore secondary rollback error
        }
        throw err;
      }
    }

    return this.driver.begin("write", async (txExec) => {
      return this.txStorage.run({ executor: txExec, readOnly: false, depth: 1 }, fn);
    });
  }

  override async readSnapshot<T>(fn: () => Promise<T>): Promise<T> {
    const ctx = this.txStorage.getStore();
    if (ctx !== undefined) {
      return fn();
    }

    return this.driver.begin("read_snapshot", async (txExec) => {
      return this.txStorage.run({ executor: txExec, readOnly: true, depth: 1 }, fn);
    });
  }
}

/** Construct and initialize a `PostgresIndexerStore` over any `PgQueryable` driver. */
export async function createPgQueryableStore(
  driver: PgQueryable,
  opts: PostgresStoreOptions = {},
): Promise<PostgresIndexerStore> {
  const store = new PostgresIndexerStore(driver, opts);
  await store.ensureSchema();
  return store;
}
