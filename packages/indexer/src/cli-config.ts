// Strictly validated environment & CLI argument loader for `cvs-indexer`.
// Uses Node 24 `node:util` `parseArgs` + `parseEnv` without ever mutating global `process.env`.

import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import type { Hash28 } from "@cvs/core";
import { CARDANO_SLOT_CONFIGS, type CardanoNetworkId, type SlotConfig } from "@cvs/tx";
import { z } from "zod";
import type { InternalNavAuthConfig } from "./http/auth.ts";
import type { NavCommitteeConfig } from "./http/routes/internal.ts";
import { parseOgmiosUrlToConnectionConfig } from "./ogmios-supervisor.ts";

export type CvsNetworkName = "preview" | "preprod" | "mainnet" | "custom";
export type IndexerLogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

const HASH28_RE = /^[0-9a-fA-F]{56}$/;
const HASH32_RE = /^[0-9a-fA-F]{64}$/;
const OUTREF_RE = /^[0-9a-fA-F]{64}#(0|[1-9][0-9]*)$/;
const PUBKEY32_RE = /^[0-9a-fA-F]{64}$/;
const INITIAL_POINT_RE = /^(0|[1-9][0-9]*):([0-9a-fA-F]{64})$/;
const INT_RE = /^-?[0-9]+$/;
const UINT_BIGINT_RE = /^(?:0|[1-9][0-9]*)$/;
const CRLF_RE = /[\r\n]/;
const HOST_INVALID_CHARS_RE = /[\s\x00-\x1f\x7f]/;
const INVALID_JSON_SENTINEL = Symbol("INVALID_JSON");

export const INDEXER_CLI_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      readonly version?: string;
    };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

function optionalBigIntEnvSchema(minValue: bigint) {
  return z.preprocess(
    (v) => emptyToUndefined(v),
    z
      .union([
        z.bigint(),
        z.number().int().nonnegative(),
        z.string().regex(UINT_BIGINT_RE, `Expected non-negative base-10 integer >= ${minValue.toString()}`),
      ])
      .transform((v) => BigInt(v))
      .refine((n) => n >= minValue, {
        message: `Expected integer >= ${minValue.toString()}`,
      })
      .optional(),
  );
}

function emptyToUndefined(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function intEnvSchema(min: number, max: number, fallback: number) {
  return z.preprocess(
    (v) => emptyToUndefined(v),
    z
      .union([z.number(), z.string().regex(INT_RE, `Expected base-10 integer in ${min}..${max}`)])
      .transform((v) => (typeof v === "number" ? v : Number(v)))
      .refine((n) => Number.isSafeInteger(n) && n >= min && n <= max, {
        message: `Expected integer in range ${min}..${max}`,
      })
      .default(fallback),
  );
}

function optionalIntEnvSchema(min: number, max: number) {
  return z.preprocess(
    (v) => emptyToUndefined(v),
    z
      .union([z.number(), z.string().regex(INT_RE, `Expected base-10 integer in ${min}..${max}`)])
      .transform((v) => (typeof v === "number" ? v : Number(v)))
      .refine((n) => Number.isSafeInteger(n) && n >= min && n <= max, {
        message: `Expected integer in range ${min}..${max}`,
      })
      .optional(),
  );
}

function boolEnvSchema(fallback: boolean) {
  return z.preprocess((v) => {
    const clean = emptyToUndefined(v);
    if (clean === undefined) return fallback;
    if (typeof clean === "boolean") return clean;
    if (typeof clean === "string") {
      const lower = clean.toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") return true;
      if (lower === "false" || lower === "0" || lower === "no") return false;
    }
    return clean;
  }, z.boolean());
}

function hash28ListEnvSchema() {
  return z.preprocess(
    (v) => {
      const clean = emptyToUndefined(v);
      if (clean === undefined) return [];
      if (Array.isArray(clean)) return clean;
      if (typeof clean === "string") {
        return clean
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
      }
      return clean;
    },
    z
      .array(
        z
          .string()
          .regex(HASH28_RE, "Expected 56-char hex policy/vault hash")
          .transform((h) => h.toLowerCase() as Hash28),
      )
      .transform((items) => [...new Set(items)]),
  );
}

function optionalCsvStringsSchema() {
  return z.preprocess((v) => {
    const clean = emptyToUndefined(v);
    if (clean === undefined) return undefined;
    if (Array.isArray(clean)) return clean;
    if (typeof clean === "string") {
      return clean
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
    return clean;
  }, z.array(z.string().min(1)).optional());
}

const HmacKeysSchema = z.record(z.string().min(1), z.string().min(1));

const NavCommitteeEntrySchema = z
  .object({
    threshold: z.number().int().min(1),
    committeePubKeys: z
      .array(
        z
          .string()
          .regex(PUBKEY32_RE, "Expected 64-char hex Ed25519 public key")
          .transform((k) => k.toLowerCase()),
      )
      .min(1)
      .refine((keys) => new Set(keys).size === keys.length, {
        message: "committeePubKeys must not contain duplicate public keys",
      }),
  })
  .refine((c) => c.threshold <= c.committeePubKeys.length, {
    message: "committee threshold cannot exceed committeePubKeys.length",
  });

const NavCommitteesSchema = z
  .record(
    z.string().regex(HASH28_RE, "Committee map keys must be 56-char hex hashes"),
    NavCommitteeEntrySchema,
  )
  .superRefine((record, ctx) => {
    const seen = new Set<string>();
    for (const key of Object.keys(record)) {
      const lower = key.toLowerCase();
      if (seen.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `Duplicate committee key (case-insensitive collision): ${lower}`,
        });
      } else {
        seen.add(lower);
      }
    }
  })
  .transform((record) => {
    const normalized: Record<string, z.output<typeof NavCommitteeEntrySchema>> = {};
    for (const [key, value] of Object.entries(record)) {
      normalized[key.toLowerCase()] = value;
    }
    return normalized;
  });

function optionalJsonSchema<T extends z.ZodTypeAny>(schema: T, label: string) {
  return z.preprocess(
    (v) => {
      const clean = emptyToUndefined(v);
      if (clean === undefined) return undefined;
      if (typeof clean === "string") {
        try {
          return JSON.parse(clean) as unknown;
        } catch {
          return INVALID_JSON_SENTINEL;
        }
      }
      return clean;
    },
    z
      .any()
      .superRefine((val, ctx) => {
        if (val === INVALID_JSON_SENTINEL) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${label} is not valid JSON`,
          });
        }
      })
      .pipe(schema.optional()),
  );
}

const DatabaseUrlSchema = z.preprocess(
  (v) => emptyToUndefined(v) ?? "./cvs-indexer.sqlite",
  z
    .string()
    .min(1, "DATABASE_URL must not be empty")
    .refine((val) => {
      if (val === ":memory:" || !val.includes("://")) return true;
      try {
        const parsed = new URL(val);
        return (
          parsed.protocol === "postgres:" ||
          parsed.protocol === "postgresql:" ||
          parsed.protocol === "sqlite:"
        );
      } catch {
        return false;
      }
    }, "DATABASE_URL must be postgres://, postgresql://, sqlite://, :memory:, or a file path"),
);

const OptionalOgmiosUrlSchema = z.preprocess(
  (v) => emptyToUndefined(v),
  z
    .string()
    .superRefine((val, ctx) => {
      try {
        parseOgmiosUrlToConnectionConfig(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            err instanceof Error
              ? err.message
              : "OGMIOS_URL must be a valid ws://, wss://, http://, or https:// URL",
        });
      }
    })
    .optional(),
);

const OptionalOgmiosInitialPointSchema = z.preprocess(
  (v) => emptyToUndefined(v),
  z
    .string()
    .regex(
      INITIAL_POINT_RE,
      'OGMIOS_INITIAL_POINT must be formatted as "<slot>:<64-hex-block-hash>"',
    )
    .transform((val) => {
      const colon = val.indexOf(":");
      const slot = Number(val.slice(0, colon));
      const id = val.slice(colon + 1).toLowerCase();
      return { slot, id };
    })
    .refine((pt) => Number.isSafeInteger(pt.slot) && pt.slot >= 0, {
      message: "OGMIOS_INITIAL_POINT slot must be a non-negative safe integer",
    })
    .optional(),
);

export const IndexerCliConfigSchema = z
  .object({
    DATABASE_URL: DatabaseUrlSchema,
    PG_POOL_MAX: intEnvSchema(1, 100, 10),
    PG_IDLE_TIMEOUT_SEC: intEnvSchema(0, 3600, 30),
    PG_CONNECT_TIMEOUT_SEC: intEnvSchema(1, 300, 10),
    OGMIOS_URL: OptionalOgmiosUrlSchema,
    OGMIOS_INITIAL_POINT: OptionalOgmiosInitialPointSchema,
    OGMIOS_IN_FLIGHT: intEnvSchema(1, 500, 100),
    OGMIOS_RECONNECT_MAX_MS: intEnvSchema(100, 600_000, 30_000),
    OGMIOS_CONNECT_TIMEOUT_MS: intEnvSchema(100, 300_000, 15_000),
    OGMIOS_STALE_TIMEOUT_MS: optionalIntEnvSchema(0, 3_600_000).refine(
      (v) => v === undefined || v === 0 || v >= 1_000,
      "OGMIOS_STALE_TIMEOUT_MS must be 0 (disable) or an integer between 1000 and 3600000",
    ),
    CVS_NETWORK: z.preprocess(
      (v) => emptyToUndefined(v) ?? "preview",
      z.enum(["preview", "preprod", "mainnet", "custom"]),
    ),
    CVS_CUSTOM_SLOT_ZERO_MS: optionalBigIntEnvSchema(0n),
    CVS_CUSTOM_SLOT_LENGTH_MS: optionalBigIntEnvSchema(1n),
    CVS_CUSTOM_ZERO_SLOT: optionalBigIntEnvSchema(0n),
    HOST: z.preprocess(
      (v) => emptyToUndefined(v) ?? "0.0.0.0",
      z
        .string()
        .min(1)
        .refine(
          (val) => !HOST_INVALID_CHARS_RE.test(val),
          "HOST must not contain whitespace or control characters",
        ),
    ),
    PORT: intEnvSchema(0, 65535, 8080),
    METRICS_PORT: optionalIntEnvSchema(0, 65535),
    EXPOSE_METRICS: boolEnvSchema(false),
    TRACKED_FACTORIES: hash28ListEnvSchema(),
    TRACKED_VAULTS: hash28ListEnvSchema(),
    TRACK_ALL_VAULTS: boolEnvSchema(false),
    TRACK_ALL_FACTORIES: boolEnvSchema(false),
    CORS_ORIGIN: z.preprocess(
      (v) => emptyToUndefined(v),
      z
        .string()
        .min(1)
        .refine(
          (val) => !CRLF_RE.test(val),
          "CORS_ORIGIN must not contain CR or LF characters",
        )
        .optional(),
    ),
    MAX_READY_LAG_SLOTS: intEnvSchema(0, 10_000_000, 300),
    MAX_READY_TIP_AGE_MS: optionalIntEnvSchema(1_000, 86_400_000),
    MANIFEST_PATH: z.preprocess((v) => emptyToUndefined(v), z.string().min(1).optional()),
    ROLLBACK_WINDOW_DEPTH: intEnvSchema(1, 100_000, 2160),
    INTERNAL_NAV_BEARER_TOKENS: optionalCsvStringsSchema(),
    INTERNAL_NAV_HMAC_SECRET: z.preprocess((v) => emptyToUndefined(v), z.string().min(1).optional()),
    INTERNAL_NAV_HMAC_KEYS_JSON: optionalJsonSchema(HmacKeysSchema, "INTERNAL_NAV_HMAC_KEYS_JSON"),
    NAV_COMMITTEES_JSON: optionalJsonSchema(NavCommitteesSchema, "NAV_COMMITTEES_JSON"),
    REQUIRE_COMMITTEE_VERIFICATION: boolEnvSchema(false),
    SHUTDOWN_TIMEOUT_MS: intEnvSchema(100, 120_000, 10_000),
    LOG_LEVEL: z.preprocess(
      (v) => emptyToUndefined(v) ?? "info",
      z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),
    ),
  })
  .superRefine((raw, ctx) => {
    if (raw.METRICS_PORT !== undefined && raw.METRICS_PORT > 0 && raw.METRICS_PORT === raw.PORT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["METRICS_PORT"],
        message: "METRICS_PORT cannot equal PORT when non-zero",
      });
    }
  })
  .transform((raw) => ({
    databaseUrl: raw.DATABASE_URL,
    pgPoolMax: raw.PG_POOL_MAX,
    pgIdleTimeoutSec: raw.PG_IDLE_TIMEOUT_SEC,
    pgConnectTimeoutSec: raw.PG_CONNECT_TIMEOUT_SEC,
    ogmiosUrl: raw.OGMIOS_URL,
    ogmiosInitialPoint: raw.OGMIOS_INITIAL_POINT,
    ogmiosInFlight: raw.OGMIOS_IN_FLIGHT,
    ogmiosReconnectMaxMs: raw.OGMIOS_RECONNECT_MAX_MS,
    ogmiosConnectTimeoutMs: raw.OGMIOS_CONNECT_TIMEOUT_MS,
    ogmiosStaleTimeoutMs:
      raw.OGMIOS_STALE_TIMEOUT_MS === 0
        ? undefined
        : raw.OGMIOS_STALE_TIMEOUT_MS !== undefined
          ? raw.OGMIOS_STALE_TIMEOUT_MS
          : raw.OGMIOS_URL !== undefined
            ? 180_000
            : undefined,
    network: raw.CVS_NETWORK as CvsNetworkName,
    ...(raw.CVS_CUSTOM_SLOT_ZERO_MS !== undefined ||
    raw.CVS_CUSTOM_SLOT_LENGTH_MS !== undefined ||
    raw.CVS_CUSTOM_ZERO_SLOT !== undefined
      ? {
          customSlotConfig: {
            ...(raw.CVS_CUSTOM_SLOT_ZERO_MS !== undefined
              ? { zeroTimeMs: raw.CVS_CUSTOM_SLOT_ZERO_MS }
              : {}),
            ...(raw.CVS_CUSTOM_SLOT_LENGTH_MS !== undefined
              ? { slotLengthMs: raw.CVS_CUSTOM_SLOT_LENGTH_MS }
              : {}),
            ...(raw.CVS_CUSTOM_ZERO_SLOT !== undefined
              ? { zeroSlot: raw.CVS_CUSTOM_ZERO_SLOT }
              : {}),
          } satisfies Partial<SlotConfig>,
        }
      : {}),
    host: raw.HOST,
    port: raw.PORT,
    metricsPort: raw.METRICS_PORT,
    exposeMetrics: raw.EXPOSE_METRICS,
    trackedFactories: raw.TRACKED_FACTORIES as readonly Hash28[],
    trackedVaults: raw.TRACKED_VAULTS as readonly Hash28[],
    trackAllVaults: raw.TRACK_ALL_VAULTS,
    trackAllFactories: raw.TRACK_ALL_FACTORIES,
    corsOrigin: raw.CORS_ORIGIN,
    maxReadyLagSlots: raw.MAX_READY_LAG_SLOTS,
    maxReadyTipAgeMs: raw.MAX_READY_TIP_AGE_MS,
    manifestPath: raw.MANIFEST_PATH,
    rollbackWindowDepth: raw.ROLLBACK_WINDOW_DEPTH,
    internalNavBearerTokens: raw.INTERNAL_NAV_BEARER_TOKENS as readonly string[] | undefined,
    internalNavHmacSecret: raw.INTERNAL_NAV_HMAC_SECRET,
    internalNavHmacKeys: raw.INTERNAL_NAV_HMAC_KEYS_JSON as
      | Readonly<Record<string, string>>
      | undefined,
    navCommittees: raw.NAV_COMMITTEES_JSON as
      | Readonly<Record<string, NavCommitteeConfig>>
      | undefined,
    requireCommitteeVerification: raw.REQUIRE_COMMITTEE_VERIFICATION,
    shutdownTimeoutMs: raw.SHUTDOWN_TIMEOUT_MS,
    logLevel: raw.LOG_LEVEL as IndexerLogLevel,
  }));

export type IndexerCliConfig = z.output<typeof IndexerCliConfigSchema>;

export interface ParseIndexerCliInput {
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type ParseIndexerCliResult =
  | { readonly help: true; readonly version: false; readonly helpText: string }
  | { readonly help: false; readonly version: true; readonly versionText: string }
  | {
      readonly help: false;
      readonly version: false;
      readonly config: IndexerCliConfig;
      readonly envFile?: string;
    };

export const INDEXER_CLI_HELP_TEXT = `cvs-indexer — Cardano Vault Standard (CVS-WIRE-3) Indexer & OpenAPI v1 Server

Usage:
  cvs-indexer [--env-file <path>] [--manifest <path>] [--version | -v] [--help | -h]

Options:
  --env-file <path>               Load environment variables from a .env file (overrides ambient env)
  --manifest <path>               Path to deployment manifest JSON for context.referenceScripts
  -v, --version                   Output the CLI version
  -h, --help                      Show this help message

Environment variables:
  DATABASE_URL                    postgres://..., sqlite://..., file path, or :memory: (default: ./cvs-indexer.sqlite)
  PG_POOL_MAX                     PostgreSQL pool size 1..100 (default: 10)
  PG_IDLE_TIMEOUT_SEC             PostgreSQL idle timeout in seconds (default: 30)
  PG_CONNECT_TIMEOUT_SEC          PostgreSQL connect timeout in seconds (default: 10)
  OGMIOS_URL                      Optional Ogmios v6 URL (ws/wss/http/https); omit for HTTP API-only mode
  OGMIOS_INITIAL_POINT            Optional initial ChainSync point "<slot>:<64-hex-block-hash>" before falling back to origin
  OGMIOS_IN_FLIGHT                ChainSync pipelined nextBlock depth 1..500 (default: 100)
  OGMIOS_RECONNECT_MAX_MS         Max reconnect backoff in ms (default: 30000)
  OGMIOS_CONNECT_TIMEOUT_MS       ChainSync connect + resume timeout in ms (default: 15000)
  OGMIOS_STALE_TIMEOUT_MS         ChainSync stale-connection watchdog timeout in ms, 1000..3600000 or 0 to disable (default: 180000 when OGMIOS_URL is set)
  CVS_NETWORK                     preview | preprod | mainnet | custom (default: preview)
  CVS_CUSTOM_SLOT_ZERO_MS         Optional POSIX ms at zeroSlot when CVS_NETWORK=custom (default: preview zeroTimeMs)
  CVS_CUSTOM_SLOT_LENGTH_MS       Optional slot length in ms when CVS_NETWORK=custom (default: 1000)
  CVS_CUSTOM_ZERO_SLOT            Optional Shelley zeroSlot when CVS_NETWORK=custom (default: 0)
  HOST                            HTTP listen host (default: 0.0.0.0)
  PORT                            HTTP listen port 0..65535 (default: 8080)
  METRICS_PORT                    Optional dedicated port for /metrics & /health/live
  EXPOSE_METRICS                  Mount /metrics on main server when METRICS_PORT is unset (default: false)
  TRACKED_FACTORIES               Comma-separated 56-hex factory policy hashes
  TRACKED_VAULTS                  Comma-separated 56-hex vault IDs
  TRACK_ALL_VAULTS                Track all valid CVS vaults on chain (default: false)
  TRACK_ALL_FACTORIES             Track all valid CVS factories on chain (default: false)
  CORS_ORIGIN                     Optional Access-Control-Allow-Origin header
  MAX_READY_LAG_SLOTS             Readiness max slot lag (default: 300)
  MAX_READY_TIP_AGE_MS            Optional readiness max wall-clock age of latest applied block in ms
  MANIFEST_PATH                   Optional path to deployment manifest JSON for context.referenceScripts
  ROLLBACK_WINDOW_DEPTH           Rollback undo window k (default: 2160)
  INTERNAL_NAV_BEARER_TOKENS      Comma-separated bearer tokens for POST /v1/internal/nav-snapshots
  INTERNAL_NAV_HMAC_SECRET        Default HMAC-SHA256 secret for internal NAV ingestion
  INTERNAL_NAV_HMAC_KEYS_JSON     JSON map of keyId -> HMAC-SHA256 secret
  NAV_COMMITTEES_JSON             JSON map of vaultId/validator -> { threshold, committeePubKeys }
  REQUIRE_COMMITTEE_VERIFICATION  Require Ed25519 committee signatures on internal NAV ingest (default: false)
  SHUTDOWN_TIMEOUT_MS             Graceful shutdown timeout in ms (default: 10000)
  LOG_LEVEL                       fatal | error | warn | info | debug | trace | silent (default: info)
`;

/** Read and parse a `.env` file via Node 24 `node:util` `parseEnv` without mutating `process.env`. */
export function loadEnvFile(envFilePath: string): Record<string, string> {
  const raw = readFileSync(envFilePath, "utf8");
  const parsed = parseEnv(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Resolve Cardano `networkId`, `networkMagic`, and `slotConfig` from `CVS_NETWORK`.
 * For `"custom"` networks, `slotConfig` defaults to `CARDANO_SLOT_CONFIGS.preview` with
 * optional `customSlotConfig` overrides (`CVS_CUSTOM_SLOT_ZERO_MS`, `CVS_CUSTOM_SLOT_LENGTH_MS`, `CVS_CUSTOM_ZERO_SLOT`).
 */
export function resolveNetworkParams(
  network: CvsNetworkName,
  customSlotConfig?: Partial<SlotConfig>,
): {
  readonly networkId: CardanoNetworkId;
  readonly networkMagic: number;
  readonly slotConfig: SlotConfig;
} {
  switch (network) {
    case "mainnet":
      return {
        networkId: 1,
        networkMagic: 764824073,
        slotConfig: CARDANO_SLOT_CONFIGS.mainnet,
      };
    case "preprod":
      return {
        networkId: 0,
        networkMagic: 1,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      };
    case "preview":
      return {
        networkId: 0,
        networkMagic: 2,
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
      };
    case "custom":
      return {
        networkId: 0,
        networkMagic: 42,
        slotConfig: {
          zeroTimeMs: customSlotConfig?.zeroTimeMs ?? CARDANO_SLOT_CONFIGS.preview.zeroTimeMs,
          zeroSlot: customSlotConfig?.zeroSlot ?? CARDANO_SLOT_CONFIGS.preview.zeroSlot,
          slotLengthMs:
            customSlotConfig?.slotLengthMs ?? CARDANO_SLOT_CONFIGS.preview.slotLengthMs,
        },
      };
  }
}

/** Build optional `InternalNavAuthConfig` from parsed CLI config (`undefined` when unconfigured). */
export function buildInternalAuthFromConfig(
  cfg: IndexerCliConfig,
): InternalNavAuthConfig | undefined {
  const hasBearer =
    cfg.internalNavBearerTokens !== undefined && cfg.internalNavBearerTokens.length > 0;
  const hasSecret = cfg.internalNavHmacSecret !== undefined;
  const hasKeys =
    cfg.internalNavHmacKeys !== undefined && Object.keys(cfg.internalNavHmacKeys).length > 0;
  if (!hasBearer && !hasSecret && !hasKeys) {
    return undefined;
  }
  return {
    ...(hasBearer ? { bearerTokens: cfg.internalNavBearerTokens } : {}),
    ...(hasSecret ? { hmacSecret: cfg.internalNavHmacSecret } : {}),
    ...(hasKeys ? { hmacKeys: cfg.internalNavHmacKeys } : {}),
  };
}

export interface ManifestReferenceScripts {
  readonly referenceScripts: Readonly<Record<string, string | null>>;
  readonly vaultReferenceScripts: Readonly<
    Record<Hash28, Readonly<Record<string, string | null>>>
  >;
}

function extractManifestOutRef(entry: unknown): string | null {
  if (typeof entry === "string") {
    return OUTREF_RE.test(entry) ? entry.toLowerCase() : null;
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const obj = entry as Record<string, unknown>;
  const rawHash =
    typeof obj["txHash"] === "string"
      ? obj["txHash"]
      : typeof obj["transactionId"] === "string"
        ? obj["transactionId"]
        : null;
  const idx = obj["outputIndex"];
  if (
    rawHash !== null &&
    HASH32_RE.test(rawHash) &&
    typeof idx === "number" &&
    Number.isSafeInteger(idx) &&
    idx >= 0
  ) {
    return `${rawHash.toLowerCase()}#${idx}`;
  }
  return null;
}

/**
 * Load global `referenceScripts` (`manifest.globalRefScripts`) and optional per-vault
 * `vaultMintRef` / `cip113IssuanceRef` out-refs from a CVS deployment `manifest.json`.
 */
export function loadReferenceScriptsFromManifest(manifestPath: string): ManifestReferenceScripts {
  const raw = readFileSync(manifestPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse manifest JSON at "${manifestPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid manifest JSON at "${manifestPath}": expected top-level object`);
  }
  const root = parsed as Record<string, unknown>;
  const referenceScripts: Record<string, string | null> = {};
  const rawGlobal = root["globalRefScripts"];
  if (rawGlobal !== undefined && rawGlobal !== null && typeof rawGlobal === "object" && !Array.isArray(rawGlobal)) {
    for (const [key, value] of Object.entries(rawGlobal as Record<string, unknown>)) {
      const ref = extractManifestOutRef(value);
      if (ref !== null) {
        referenceScripts[key] = ref;
      }
    }
  }
  const rawFactory = root["factory"];
  if (rawFactory !== undefined && rawFactory !== null && typeof rawFactory === "object" && !Array.isArray(rawFactory)) {
    const factoryMintRef = extractManifestOutRef((rawFactory as Record<string, unknown>)["factoryMintRef"]);
    if (factoryMintRef !== null) {
      referenceScripts["factoryMint"] = factoryMintRef;
    }
  }

  const vaultReferenceScripts: Record<Hash28, Readonly<Record<string, string | null>>> = {};
  const rawVaults = root["vaults"];
  if (Array.isArray(rawVaults)) {
    for (const item of rawVaults) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const vObj = item as Record<string, unknown>;
      const rawVid = vObj["vaultId"];
      if (typeof rawVid !== "string" || !HASH28_RE.test(rawVid)) continue;
      const vid = rawVid.toLowerCase() as Hash28;
      const perVault: Record<string, string | null> = {};
      const vaultMintRef = extractManifestOutRef(vObj["vaultMintRef"]);
      if (vaultMintRef !== null) {
        perVault["vaultMint"] = vaultMintRef;
      }
      const cip113IssuanceRef = extractManifestOutRef(vObj["cip113IssuanceRef"]);
      if (cip113IssuanceRef !== null) {
        perVault["cip113Issuance"] = cip113IssuanceRef;
      }
      const valuationValidatorRef = extractManifestOutRef(vObj["valuationValidatorRef"]);
      if (valuationValidatorRef !== null) {
        perVault["valuationValidator"] = valuationValidatorRef;
      }
      if (Object.keys(perVault).length > 0) {
        vaultReferenceScripts[vid] = perVault;
      }
    }
  }

  return { referenceScripts, vaultReferenceScripts };
}

/**
 * Parse CLI arguments (`--env-file`, `--manifest`, `--version`, `-v`, `--help`, `-h`) and validate
 * environment variables via Zod into an immutable `IndexerCliConfig`. Never mutates `process.env`.
 * When `--env-file` is explicitly supplied, its entries override ambient `env` values.
 */
export function parseIndexerCliConfig(input: ParseIndexerCliInput = {}): ParseIndexerCliResult {
  const argv = input.argv ?? [];
  const providedEnv = input.env ?? {};

  const parsedArgs = parseArgs({
    args: [...argv],
    options: {
      "env-file": { type: "string" },
      manifest: { type: "string" },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (parsedArgs.values.help === true) {
    return { help: true, version: false, helpText: INDEXER_CLI_HELP_TEXT };
  }

  if (parsedArgs.values.version === true) {
    return { help: false, version: true, versionText: INDEXER_CLI_VERSION };
  }

  const envFile = parsedArgs.values["env-file"];
  const fileEnv = envFile !== undefined ? loadEnvFile(envFile) : {};
  const mergedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(providedEnv)) {
    if (v !== undefined) {
      mergedEnv[k] = v;
    }
  }
  // Explicit --env-file overrides ambient process.env without mutating process.env
  for (const [k, v] of Object.entries(fileEnv)) {
    mergedEnv[k] = v;
  }
  if (parsedArgs.values.manifest !== undefined) {
    mergedEnv["MANIFEST_PATH"] = parsedArgs.values.manifest;
  }

  const parsed = IndexerCliConfigSchema.safeParse(mergedEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? issue.path.join(".") : "config";
        return `${key}: ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid cvs-indexer configuration: ${details}`);
  }

  return {
    help: false,
    version: false,
    config: parsed.data,
    ...(envFile !== undefined ? { envFile } : {}),
  };
}
