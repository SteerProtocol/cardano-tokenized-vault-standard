// CLI argument & environment configuration parser for `cvs-keeper` daemon.
// Uses Node 24 `node:util` (`parseArgs` + `parseEnv`) without ever mutating global `process.env`.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { z } from "zod";
import { decodePlutusData, hexToBytes, type Hash28, type HexString } from "@cvs/core";
import type { CvsClient } from "@cvs/client";
import { decodeConfigDatum } from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  type CardanoNetworkId,
  type GlobalReferenceScripts,
  type SlotConfig,
} from "@cvs/tx";
import type {
  ExternalNavCalculator,
  ValuationAttestor,
  VaultKeeperConfig,
  VaultNavPublisherConfig,
} from "../types.ts";
import { DEFAULT_PENDING_SPEND_TTL_MS, mergeGlobalRefs, parseOutRef } from "../utils.ts";

export const KEEPER_NETWORKS = ["preview", "preprod", "mainnet", "custom"] as const;
export type KeeperNetwork = (typeof KEEPER_NETWORKS)[number];

export const KEEPER_LOG_LEVELS = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;
export type KeeperLogLevel = (typeof KEEPER_LOG_LEVELS)[number];

const HEX56_RE = /^[0-9a-f]{56}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX_EVEN_RE = /^(?:[0-9a-f]{2})+$/;
const OUTREF_RE = /^[0-9a-fA-F]{64}#(?:0|[1-9][0-9]*)$/;
const UINT_RE = /^(?:0|[1-9][0-9]*)$/;

const Hash28Schema = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .refine((s) => HEX56_RE.test(s), "Expected 28-byte lowercase hex (56 chars)");

const OutRefStringSchema = z
  .string()
  .trim()
  .refine((s) => OUTREF_RE.test(s), 'Expected output reference "<64-hex>#<index>"');

const HttpUrlSchema = z
  .string()
  .trim()
  .url("Expected a valid URL")
  .refine(
    (s) => s.startsWith("http://") || s.startsWith("https://"),
    "Expected an http:// or https:// URL",
  );

const OgmiosUrlSchema = z
  .string()
  .trim()
  .url("Expected a valid URL")
  .refine(
    (s) =>
      s.startsWith("ws://") ||
      s.startsWith("wss://") ||
      s.startsWith("http://") ||
      s.startsWith("https://"),
    "Expected a ws://, wss://, http://, or https:// URL",
  );

const NonNegativeBigIntSchema = z
  .union([z.bigint(), z.number().int().nonnegative(), z.string().trim().regex(UINT_RE)])
  .transform((v) => BigInt(v));

const GlobalRefsRecordSchema = z
  .object({
    stateGuard: OutRefStringSchema.optional(),
    requestGuard: OutRefStringSchema.optional(),
    claimScript: OutRefStringSchema.optional(),
    configGuard: OutRefStringSchema.optional(),
    metadataGuard: OutRefStringSchema.optional(),
    lifecycleLogic: OutRefStringSchema.optional(),
    adminLogic: OutRefStringSchema.optional(),
    syncLogic: OutRefStringSchema.optional(),
    batchLogic: OutRefStringSchema.optional(),
    epochBatchLogic: OutRefStringSchema.optional(),
    managedLogic: OutRefStringSchema.optional(),
    epochLogic: OutRefStringSchema.optional(),
    cvsVaultPricer: OutRefStringSchema.optional(),
    registryGuard: OutRefStringSchema.optional(),
    cip113Global: OutRefStringSchema.optional(),
    cip113Base: OutRefStringSchema.optional(),
    cip113ProtocolParams: OutRefStringSchema.optional(),
    cip113RegistryNode: OutRefStringSchema.optional(),
    vaultMint: OutRefStringSchema.optional(),
    factoryMint: OutRefStringSchema.optional(),
    valuationValidator: OutRefStringSchema.optional(),
    cip113Issuance: OutRefStringSchema.optional(),
  })
  .strict();

export const KeeperVaultEntrySchema = z
  .object({
    vaultId: Hash28Schema,
    configCbor: z
      .string()
      .trim()
      .transform((s) => s.toLowerCase())
      .refine((s) => HEX_EVEN_RE.test(s), "Expected non-empty even-length hex CBOR")
      .optional(),
    manifestPath: z.string().trim().min(1).optional(),
    globalRefs: GlobalRefsRecordSchema.optional(),
    valuationRefScript: OutRefStringSchema.optional(),
    valuationOracleRefs: z.array(OutRefStringSchema).optional(),
    minSettlerProfitLovelace: NonNegativeBigIntSchema.optional(),
    settlerRewardMinLovelace: NonNegativeBigIntSchema.optional(),
    minOutputLovelace: NonNegativeBigIntSchema.optional(),
    maxBatchSize: z.number().int().min(1).max(64).optional(),
    validityWindowMs: NonNegativeBigIntSchema.optional(),
    feeCollector: z
      .object({
        enabled: z.boolean().optional(),
        mode: z.enum(["ClaimUnderlying", "ClaimFeeShares", "CheckpointOnly"]).optional(),
        minFeeCollectAmount: NonNegativeBigIntSchema.optional(),
        checkpointIntervalMs: NonNegativeBigIntSchema.optional(),
        allowPermissionlessSafetyDowngrade: z.boolean().optional(),
        maxKeeperFeeLovelace: NonNegativeBigIntSchema.optional(),
        feeOutputLovelace: NonNegativeBigIntSchema.optional(),
      })
      .strict()
      .optional(),
    epochKeeper: z
      .object({
        enabled: z.boolean().optional(),
        minRequestsToSeal: z.number().int().min(1).optional(),
        sealIntervalMs: NonNegativeBigIntSchema.optional(),
        realizingTimeoutMs: NonNegativeBigIntSchema.optional(),
        maxRealizingMs: NonNegativeBigIntSchema.optional(),
        preferRealizingWhenShort: z.boolean().optional(),
        minRealizedFillBps: NonNegativeBigIntSchema.optional(),
        maxKeeperFeeLovelace: NonNegativeBigIntSchema.optional(),
      })
      .strict()
      .optional(),
    navPublisher: z
      .object({
        enabled: z.boolean().optional(),
        refreshThresholdRatio: z.number().gt(0).lte(1).optional(),
        ttlMs: NonNegativeBigIntSchema.optional(),
        provenance: z.string().trim().min(1).optional(),
        auth: z
          .object({
            bearerToken: z.string().min(1).optional(),
            hmacSecret: z.string().min(1).optional(),
            keyId: z.string().min(1).optional(),
            canonicalPath: z.string().startsWith("/").optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type KeeperVaultConfigEntry = z.infer<typeof KeeperVaultEntrySchema>;

const KeeperVaultsFileSchema = z.union([
  z.array(KeeperVaultEntrySchema),
  z.object({ vaults: z.array(KeeperVaultEntrySchema) }).strict().transform((o) => o.vaults),
]);

function parseJsonSafely(raw: string, sourceLabel: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${sourceLabel}`);
    }
    throw new Error(`Failed to parse JSON in ${sourceLabel}`);
  }
}

export function redactUrlSecrets(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = new URL(raw);
    const hasUserInfo = parsed.username.length > 0 || parsed.password.length > 0;
    const hasQuery = parsed.search.length > 0;
    if (!hasUserInfo && !hasQuery) {
      return raw;
    }
    if (hasUserInfo) {
      if (parsed.username.length > 0) parsed.username = "REDACTED";
      if (parsed.password.length > 0) parsed.password = "REDACTED";
    }
    if (hasQuery) {
      parsed.search = "?REDACTED";
    }
    return parsed.toString();
  } catch {
    return raw
      .replace(/(\/\/)([^/@\s]+@)/g, "$1REDACTED@")
      .replace(/\?[^#\s]+/g, "?REDACTED");
  }
}

function parseOptionalEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const raw = env[key]?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

function parseBoolEnv(raw: string | undefined, defaultValue: boolean, name: string): boolean {
  if (raw === undefined) return defaultValue;
  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  throw new Error(`Invalid boolean for ${name}: "${raw}" (expected true/false/1/0)`);
}

function parseIntEnv(raw: string | undefined, defaultValue: number, name: string): number {
  if (raw === undefined) return defaultValue;
  if (!/^-?[0-9]+$/.test(raw)) {
    throw new Error(`Invalid integer for ${name}: "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Integer out of safe range for ${name}: "${raw}"`);
  }
  return n;
}

function parseOptionalBigIntEnv(
  raw: string | undefined,
  minValue: bigint,
  name: string,
): bigint | undefined {
  if (raw === undefined) return undefined;
  if (!UINT_RE.test(raw)) {
    throw new Error(`Invalid integer for ${name}: "${raw}" (expected non-negative base-10 integer)`);
  }
  const value = BigInt(raw);
  if (value < minValue) {
    throw new Error(`Invalid integer for ${name}: "${raw}" (must be >= ${minValue.toString()})`);
  }
  return value;
}

export interface KeeperCliArgs {
  readonly envFile?: string;
  readonly once: boolean;
  readonly help: boolean;
  readonly version: boolean;
}

export function parseKeeperCliArgs(argv: readonly string[]): KeeperCliArgs {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      "env-file": { type: "string" },
      once: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  return {
    ...(typeof parsed.values["env-file"] === "string"
      ? { envFile: parsed.values["env-file"] }
      : {}),
    once: Boolean(parsed.values.once),
    help: Boolean(parsed.values.help),
    version: Boolean(parsed.values.version),
  };
}

export function buildKeeperScopedEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  envFile?: string,
): Record<string, string | undefined> {
  if (envFile !== undefined) {
    const raw = readFileSync(resolve(envFile), "utf8");
    const fileEnv = parseEnv(raw);
    return { ...baseEnv, ...fileEnv };
  }
  return { ...baseEnv };
}

export function networkIdForKeeperNetwork(network: KeeperNetwork): CardanoNetworkId {
  return network === "mainnet" ? 1 : 0;
}

/**
 * Resolve Shelley-era `SlotConfig` for `CVS_NETWORK`.
 * For `"custom"` networks, defaults to `CARDANO_SLOT_CONFIGS.preview` and applies any
 * explicit `customOverrides` (`CVS_CUSTOM_SLOT_ZERO_MS`, `CVS_CUSTOM_SLOT_LENGTH_MS`, `CVS_CUSTOM_ZERO_SLOT`).
 */
export function slotConfigForKeeperNetwork(
  network: KeeperNetwork,
  customOverrides?: Partial<SlotConfig>,
): SlotConfig {
  if (network === "mainnet") return CARDANO_SLOT_CONFIGS.mainnet;
  if (network === "preprod") return CARDANO_SLOT_CONFIGS.preprod;
  if (network === "preview") return CARDANO_SLOT_CONFIGS.preview;
  return {
    zeroTimeMs: customOverrides?.zeroTimeMs ?? CARDANO_SLOT_CONFIGS.preview.zeroTimeMs,
    zeroSlot: customOverrides?.zeroSlot ?? CARDANO_SLOT_CONFIGS.preview.zeroSlot,
    slotLengthMs: customOverrides?.slotLengthMs ?? CARDANO_SLOT_CONFIGS.preview.slotLengthMs,
  };
}

export const KeeperCliConfigSchema = z
  .object({
    indexerUrl: HttpUrlSchema,
    network: z.enum(KEEPER_NETWORKS).default("preview"),
    kupoUrl: HttpUrlSchema.optional(),
    ogmiosUrl: OgmiosUrlSchema.optional(),
    blockfrostProjectId: z.string().trim().min(1).optional(),
    blockfrostUrl: HttpUrlSchema.optional(),
    seedPhrase: z.string().trim().min(1).optional(),
    privateKeyHex: z
      .string()
      .trim()
      .transform((s) => s.toLowerCase())
      .refine((s) => HEX64_RE.test(s), "KEEPER_PRIVATE_KEY_HEX must be 64 hex chars (32 bytes)")
      .optional(),
    addressIndex: z.number().int().min(0).max(0x7fff_ffff).default(0),
    manifestPath: z.string().trim().min(1).optional(),
    vaults: z.array(KeeperVaultEntrySchema).default([]),
    pollIntervalMs: z.number().int().min(1).default(5_000),
    maxBackoffMs: z.number().int().min(1).default(60_000),
    maxConsecutiveFailures: z.number().int().min(1).default(5),
    cooldownMs: z.number().int().min(0).default(30_000),
    pendingStateTtlMs: z.number().int().min(0).default(DEFAULT_PENDING_SPEND_TTL_MS),
    claimsOnly: z.boolean().default(false),
    enableSettler: z.boolean().default(true),
    enableClaims: z.boolean().default(true),
    enableRecovery: z.boolean().default(true),
    enableFeeCollector: z.boolean().default(false),
    enableEpochKeeper: z.boolean().default(false),
    enableNavPublisher: z.boolean().default(false),
    host: z.string().trim().min(1).default("127.0.0.1"),
    metricsPort: z.number().int().min(0).max(65_535).optional(),
    shutdownTimeoutMs: z.number().int().min(100).default(10_000),
    logLevel: z.enum(KEEPER_LOG_LEVELS).default("info"),
  })
  .superRefine((val, ctx) => {
    if (val.maxBackoffMs < val.pollIntervalMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxBackoffMs"],
        message: "MAX_BACKOFF_MS must be >= POLL_INTERVAL_MS",
      });
    }
    if (val.seedPhrase !== undefined && val.privateKeyHex !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["seedPhrase"],
        message: "KEEPER_SEED_PHRASE and KEEPER_PRIVATE_KEY_HEX are mutually exclusive",
      });
    }
    if ((val.kupoUrl !== undefined) !== (val.ogmiosUrl !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["kupoUrl"],
        message: "KUPO_URL and OGMIOS_URL must both be set when using Kupmios",
      });
    }
    if (
      val.network === "custom" &&
      val.blockfrostProjectId !== undefined &&
      val.kupoUrl === undefined &&
      val.blockfrostUrl === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["blockfrostUrl"],
        message: "BLOCKFROST_URL is required when CVS_NETWORK=custom with BLOCKFROST_PROJECT_ID",
      });
    }
  });

export type KeeperCliConfig = z.infer<typeof KeeperCliConfigSchema> & {
  readonly networkId: CardanoNetworkId;
  readonly slotConfig: SlotConfig;
};

export interface ParseKeeperCliConfigOptions {
  /** Require live provider + wallet credentials (default `true`; set `false` for injected mock runs). */
  readonly requireLiveCredentials?: boolean;
}

export function parseKeeperCliConfig(
  argv: readonly string[],
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  opts: ParseKeeperCliConfigOptions = {},
): { readonly args: KeeperCliArgs; readonly config: KeeperCliConfig } {
  const args = parseKeeperCliArgs(argv);
  const env = buildKeeperScopedEnv(baseEnv, args.envFile);

  const vaultsFilePath = parseOptionalEnv(env, "KEEPER_VAULTS_CONFIG");
  const vaultsInlineJson = parseOptionalEnv(env, "KEEPER_VAULTS_JSON");
  if (vaultsFilePath !== undefined && vaultsInlineJson !== undefined) {
    throw new Error("KEEPER_VAULTS_CONFIG and KEEPER_VAULTS_JSON are mutually exclusive");
  }

  let parsedVaults: KeeperVaultConfigEntry[] = [];
  if (vaultsFilePath !== undefined) {
    const raw = readFileSync(resolve(vaultsFilePath), "utf8");
    parsedVaults = KeeperVaultsFileSchema.parse(parseJsonSafely(raw, "KEEPER_VAULTS_CONFIG"));
  } else if (vaultsInlineJson !== undefined) {
    parsedVaults = KeeperVaultsFileSchema.parse(
      parseJsonSafely(vaultsInlineJson, "KEEPER_VAULTS_JSON"),
    );
  }

  const defaultManifestPath = parseOptionalEnv(env, "MANIFEST_PATH");
  const normalizedVaults =
    defaultManifestPath !== undefined
      ? parsedVaults.map((v) =>
          v.manifestPath === undefined ? { ...v, manifestPath: defaultManifestPath } : v,
        )
      : parsedVaults;

  const rawMetricsPort = parseOptionalEnv(env, "METRICS_PORT");
  const rawNetwork = (parseOptionalEnv(env, "CVS_NETWORK") ?? "preview").toLowerCase();
  const rawLogLevel = (parseOptionalEnv(env, "LOG_LEVEL") ?? "info").toLowerCase();

  const parsed = KeeperCliConfigSchema.parse({
    indexerUrl: parseOptionalEnv(env, "INDEXER_URL"),
    network: rawNetwork,
    kupoUrl: parseOptionalEnv(env, "KUPO_URL"),
    ogmiosUrl: parseOptionalEnv(env, "OGMIOS_URL"),
    blockfrostProjectId: parseOptionalEnv(env, "BLOCKFROST_PROJECT_ID"),
    blockfrostUrl: parseOptionalEnv(env, "BLOCKFROST_URL"),
    seedPhrase: parseOptionalEnv(env, "KEEPER_SEED_PHRASE"),
    privateKeyHex: parseOptionalEnv(env, "KEEPER_PRIVATE_KEY_HEX"),
    addressIndex: parseIntEnv(parseOptionalEnv(env, "KEEPER_ADDRESS_INDEX"), 0, "KEEPER_ADDRESS_INDEX"),
    manifestPath: defaultManifestPath,
    vaults: normalizedVaults,
    pollIntervalMs: parseIntEnv(parseOptionalEnv(env, "POLL_INTERVAL_MS"), 5_000, "POLL_INTERVAL_MS"),
    maxBackoffMs: parseIntEnv(parseOptionalEnv(env, "MAX_BACKOFF_MS"), 60_000, "MAX_BACKOFF_MS"),
    maxConsecutiveFailures: parseIntEnv(
      parseOptionalEnv(env, "MAX_CONSECUTIVE_FAILURES"),
      5,
      "MAX_CONSECUTIVE_FAILURES",
    ),
    cooldownMs: parseIntEnv(parseOptionalEnv(env, "COOLDOWN_MS"), 30_000, "COOLDOWN_MS"),
    pendingStateTtlMs: parseIntEnv(
      parseOptionalEnv(env, "PENDING_STATE_TTL_MS"),
      DEFAULT_PENDING_SPEND_TTL_MS,
      "PENDING_STATE_TTL_MS",
    ),
    claimsOnly: parseBoolEnv(parseOptionalEnv(env, "CLAIMS_ONLY"), false, "CLAIMS_ONLY"),
    enableSettler: parseBoolEnv(parseOptionalEnv(env, "ENABLE_SETTLER"), true, "ENABLE_SETTLER"),
    enableClaims: parseBoolEnv(parseOptionalEnv(env, "ENABLE_CLAIMS"), true, "ENABLE_CLAIMS"),
    enableRecovery: parseBoolEnv(parseOptionalEnv(env, "ENABLE_RECOVERY"), true, "ENABLE_RECOVERY"),
    enableFeeCollector: parseBoolEnv(
      parseOptionalEnv(env, "ENABLE_FEE_COLLECTOR"),
      false,
      "ENABLE_FEE_COLLECTOR",
    ),
    enableEpochKeeper: parseBoolEnv(
      parseOptionalEnv(env, "ENABLE_EPOCH_KEEPER"),
      false,
      "ENABLE_EPOCH_KEEPER",
    ),
    enableNavPublisher: parseBoolEnv(
      parseOptionalEnv(env, "ENABLE_NAV_PUBLISHER"),
      false,
      "ENABLE_NAV_PUBLISHER",
    ),
    host: parseOptionalEnv(env, "HOST") ?? "127.0.0.1",
    metricsPort:
      rawMetricsPort !== undefined
        ? parseIntEnv(rawMetricsPort, 0, "METRICS_PORT")
        : undefined,
    shutdownTimeoutMs: parseIntEnv(
      parseOptionalEnv(env, "SHUTDOWN_TIMEOUT_MS"),
      10_000,
      "SHUTDOWN_TIMEOUT_MS",
    ),
    logLevel: rawLogLevel,
  });

  if (opts.requireLiveCredentials !== false) {
    const hasKupmios = parsed.kupoUrl !== undefined && parsed.ogmiosUrl !== undefined;
    const hasBlockfrost = parsed.blockfrostProjectId !== undefined;
    if (!hasKupmios && !hasBlockfrost) {
      throw new Error(
        "Live keeper requires either (KUPO_URL + OGMIOS_URL) or BLOCKFROST_PROJECT_ID",
      );
    }
    if (parsed.seedPhrase === undefined && parsed.privateKeyHex === undefined) {
      throw new Error(
        "Live keeper requires either KEEPER_SEED_PHRASE or KEEPER_PRIVATE_KEY_HEX",
      );
    }
  }

  const customZeroTimeMs = parseOptionalBigIntEnv(
    parseOptionalEnv(env, "CVS_CUSTOM_SLOT_ZERO_MS"),
    0n,
    "CVS_CUSTOM_SLOT_ZERO_MS",
  );
  const customSlotLengthMs = parseOptionalBigIntEnv(
    parseOptionalEnv(env, "CVS_CUSTOM_SLOT_LENGTH_MS"),
    1n,
    "CVS_CUSTOM_SLOT_LENGTH_MS",
  );
  const customZeroSlot = parseOptionalBigIntEnv(
    parseOptionalEnv(env, "CVS_CUSTOM_ZERO_SLOT"),
    0n,
    "CVS_CUSTOM_ZERO_SLOT",
  );
  const networkId = networkIdForKeeperNetwork(parsed.network);
  const slotConfig = slotConfigForKeeperNetwork(parsed.network, {
    ...(customZeroTimeMs !== undefined ? { zeroTimeMs: customZeroTimeMs } : {}),
    ...(customSlotLengthMs !== undefined ? { slotLengthMs: customSlotLengthMs } : {}),
    ...(customZeroSlot !== undefined ? { zeroSlot: customZeroSlot } : {}),
  });
  return { args, config: { ...parsed, networkId, slotConfig } };
}

export function redactKeeperConfig(cfg: KeeperCliConfig): Record<string, unknown> {
  const { slotConfig: _slotConfig, ...rest } = cfg;
  return {
    ...rest,
    indexerUrl: redactUrlSecrets(cfg.indexerUrl),
    kupoUrl: redactUrlSecrets(cfg.kupoUrl),
    ogmiosUrl: redactUrlSecrets(cfg.ogmiosUrl),
    blockfrostUrl: redactUrlSecrets(cfg.blockfrostUrl),
    blockfrostProjectId: cfg.blockfrostProjectId !== undefined ? "[REDACTED]" : undefined,
    seedPhrase: cfg.seedPhrase !== undefined ? "[REDACTED]" : undefined,
    privateKeyHex: cfg.privateKeyHex !== undefined ? "[REDACTED]" : undefined,
    vaults: cfg.vaults.map((v) => ({
      vaultId: v.vaultId,
      manifestPath: v.manifestPath,
      hasConfigCbor: v.configCbor !== undefined,
      feeCollectorEnabled: v.feeCollector?.enabled ?? false,
      epochKeeperEnabled: v.epochKeeper?.enabled ?? false,
      navPublisher: v.navPublisher
        ? {
            enabled: v.navPublisher.enabled ?? true,
            provenance: v.navPublisher.provenance,
            auth: v.navPublisher.auth
              ? {
                  keyId: v.navPublisher.auth.keyId,
                  bearerToken:
                    v.navPublisher.auth.bearerToken !== undefined ? "[REDACTED]" : undefined,
                  hmacSecret:
                    v.navPublisher.auth.hmacSecret !== undefined ? "[REDACTED]" : undefined,
                }
              : undefined,
          }
        : undefined,
    })),
  };
}

function parseGlobalRefsMap(
  raw: Record<string, string | undefined> | undefined,
): GlobalReferenceScripts | undefined {
  if (!raw) return undefined;
  const out: Record<string, ReturnType<typeof parseOutRef>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = parseOutRef(v);
  }
  return Object.keys(out).length > 0 ? (out as GlobalReferenceScripts) : undefined;
}

const ManifestGlobalRefScriptSchema = z.object({
  txHash: z
    .string()
    .trim()
    .transform((s) => s.toLowerCase())
    .refine((s) => HEX64_RE.test(s), "Expected 32-byte hex txHash (64 chars)"),
  outputIndex: z.number().int().min(0),
});

const ManifestGlobalRefsRecordSchema = z
  .object({
    stateGuard: ManifestGlobalRefScriptSchema.optional(),
    requestGuard: ManifestGlobalRefScriptSchema.optional(),
    claimScript: ManifestGlobalRefScriptSchema.optional(),
    configGuard: ManifestGlobalRefScriptSchema.optional(),
    metadataGuard: ManifestGlobalRefScriptSchema.optional(),
    lifecycleLogic: ManifestGlobalRefScriptSchema.optional(),
    adminLogic: ManifestGlobalRefScriptSchema.optional(),
    syncLogic: ManifestGlobalRefScriptSchema.optional(),
    batchLogic: ManifestGlobalRefScriptSchema.optional(),
    epochBatchLogic: ManifestGlobalRefScriptSchema.optional(),
    managedLogic: ManifestGlobalRefScriptSchema.optional(),
    epochLogic: ManifestGlobalRefScriptSchema.optional(),
    cvsVaultPricer: ManifestGlobalRefScriptSchema.optional(),
    registryGuard: ManifestGlobalRefScriptSchema.optional(),
    cip113Global: ManifestGlobalRefScriptSchema.optional(),
    cip113Base: ManifestGlobalRefScriptSchema.optional(),
    cip113ProtocolParams: ManifestGlobalRefScriptSchema.optional(),
    cip113RegistryNode: ManifestGlobalRefScriptSchema.optional(),
    vaultMint: ManifestGlobalRefScriptSchema.optional(),
    factoryMint: ManifestGlobalRefScriptSchema.optional(),
    valuationValidator: ManifestGlobalRefScriptSchema.optional(),
    cip113Issuance: ManifestGlobalRefScriptSchema.optional(),
  })
  .strict();

const KeeperManifestSchema = z.object({
  networkId: z.union([z.literal(0), z.literal(1)]).optional(),
  globalRefScripts: ManifestGlobalRefsRecordSchema.optional(),
  factory: z
    .object({
      factoryMintRef: ManifestGlobalRefScriptSchema.optional(),
    })
    .optional(),
  vaults: z
    .array(
      z.object({
        vaultId: Hash28Schema,
        configCbor: z
          .string()
          .trim()
          .transform((s) => s.toLowerCase())
          .refine((s) => HEX_EVEN_RE.test(s), "Expected non-empty even-length hex CBOR")
          .optional(),
        vaultMintRef: ManifestGlobalRefScriptSchema.optional(),
        valuationValidatorRef: ManifestGlobalRefScriptSchema.optional(),
        cip113IssuanceRef: z
          .object({
            transactionId: z
              .string()
              .trim()
              .transform((s) => s.toLowerCase())
              .refine((s) => HEX64_RE.test(s), "Expected 32-byte hex transactionId (64 chars)"),
            outputIndex: z.number().int().min(0),
          })
          .optional(),
      }),
    )
    .optional(),
});

export interface VaultNavPublisherBinding {
  readonly calculator: ExternalNavCalculator;
  readonly attestor: ValuationAttestor;
}

export interface ResolveVaultKeeperConfigsOptions {
  readonly expectedNetworkId?: CardanoNetworkId;
  readonly navPublisherBindings?: Readonly<Record<string, VaultNavPublisherBinding>>;
}

export interface ResolveVaultKeeperConfigsWithIndexerOptions
  extends ResolveVaultKeeperConfigsOptions {
  readonly signal?: AbortSignal;
  /** When true, fail fast at startup if a `Cip68Default` vault has no resolved `globalRefs.vaultMint`. */
  readonly requireVaultMintRef?: boolean;
}

function buildBindingsMap(
  navPublisherBindings?: Readonly<Record<string, VaultNavPublisherBinding>>,
): Map<string, VaultNavPublisherBinding> {
  const bindingsByVaultId = new Map<string, VaultNavPublisherBinding>();
  if (navPublisherBindings !== undefined) {
    for (const [k, v] of Object.entries(navPublisherBindings)) {
      bindingsByVaultId.set(k.toLowerCase(), v);
    }
  }
  return bindingsByVaultId;
}

function resolveEntryFromManifest(
  entry: KeeperVaultConfigEntry,
  expectedNetworkId?: CardanoNetworkId,
): { readonly configCbor?: HexString; readonly globalRefs?: GlobalReferenceScripts } {
  let configCbor: HexString | undefined = entry.configCbor;
  const entryGlobalRefs = parseGlobalRefsMap(entry.globalRefs);
  let manifestGlobalRefs: GlobalReferenceScripts | undefined;

  if (entry.manifestPath !== undefined) {
    const rawManifest = readFileSync(resolve(entry.manifestPath), "utf8");
    const manifest = KeeperManifestSchema.parse(
      parseJsonSafely(rawManifest, `manifestPath (${entry.manifestPath})`),
    );
    if (
      expectedNetworkId !== undefined &&
      manifest.networkId !== undefined &&
      manifest.networkId !== expectedNetworkId
    ) {
      throw new Error(
        `Manifest ${entry.manifestPath} networkId (${manifest.networkId}) does not match expected networkId (${expectedNetworkId})`,
      );
    }
    const refs: Record<string, ReturnType<typeof parseOutRef>> = {};
    if (manifest.globalRefScripts !== undefined) {
      for (const [k, rec] of Object.entries(manifest.globalRefScripts)) {
        if (rec !== undefined) {
          refs[k] = { transactionId: rec.txHash, outputIndex: rec.outputIndex };
        }
      }
    }
    if (manifest.factory?.factoryMintRef !== undefined) {
      refs["factoryMint"] = {
        transactionId: manifest.factory.factoryMintRef.txHash,
        outputIndex: manifest.factory.factoryMintRef.outputIndex,
      };
    }
    if (manifest.vaults !== undefined) {
      const match = manifest.vaults.find(
        (v) => v.vaultId.toLowerCase() === entry.vaultId.toLowerCase(),
      );
      if (configCbor === undefined && match?.configCbor !== undefined) {
        configCbor = match.configCbor;
      }
      if (match?.vaultMintRef !== undefined) {
        refs["vaultMint"] = {
          transactionId: match.vaultMintRef.txHash,
          outputIndex: match.vaultMintRef.outputIndex,
        };
      }
      if (match?.valuationValidatorRef !== undefined) {
        refs["valuationValidator"] = {
          transactionId: match.valuationValidatorRef.txHash,
          outputIndex: match.valuationValidatorRef.outputIndex,
        };
      }
      if (match?.cip113IssuanceRef !== undefined) {
        refs["cip113Issuance"] = {
          transactionId: match.cip113IssuanceRef.transactionId,
          outputIndex: match.cip113IssuanceRef.outputIndex,
        };
      }
    }
    if (Object.keys(refs).length > 0) {
      manifestGlobalRefs = refs as GlobalReferenceScripts;
    }
  }

  const globalRefs =
    manifestGlobalRefs !== undefined || entryGlobalRefs !== undefined
      ? { ...(manifestGlobalRefs ?? {}), ...(entryGlobalRefs ?? {}) }
      : undefined;

  return {
    ...(configCbor !== undefined ? { configCbor } : {}),
    ...(globalRefs !== undefined ? { globalRefs } : {}),
  };
}

function finalizeVaultKeeperConfig(
  entry: KeeperVaultConfigEntry,
  configCbor: HexString,
  globalRefs: GlobalReferenceScripts | undefined,
  bindingsByVaultId: ReadonlyMap<string, VaultNavPublisherBinding>,
): VaultKeeperConfig {
  const config = decodeConfigDatum(decodePlutusData(hexToBytes(configCbor)));
  if (config.vaultId.toLowerCase() !== entry.vaultId.toLowerCase()) {
    throw new Error(
      `Vault ${entry.vaultId} configCbor vaultId mismatch: decoded ${config.vaultId}`,
    );
  }

  let navPublisher: VaultNavPublisherConfig | undefined;
  if (entry.navPublisher !== undefined && entry.navPublisher.enabled !== false) {
    const binding = bindingsByVaultId.get(entry.vaultId.toLowerCase());
    if (binding === undefined) {
      throw new Error(
        `Vault ${entry.vaultId} has navPublisher enabled, but no navPublisherBindings entry (calculator + attestor) was provided`,
      );
    }
    const auth = entry.navPublisher.auth;
    if (auth === undefined || (auth.bearerToken === undefined && auth.hmacSecret === undefined)) {
      throw new Error(
        `Vault ${entry.vaultId} has navPublisher enabled, but navPublisher.auth (bearerToken or hmacSecret) is missing`,
      );
    }
    navPublisher = {
      calculator: binding.calculator,
      attestor: binding.attestor,
      auth: {
        ...(auth.bearerToken !== undefined ? { bearerToken: auth.bearerToken } : {}),
        ...(auth.hmacSecret !== undefined ? { hmacSecret: auth.hmacSecret } : {}),
        ...(auth.keyId !== undefined ? { keyId: auth.keyId } : {}),
        ...(auth.canonicalPath !== undefined ? { canonicalPath: auth.canonicalPath } : {}),
      },
      ...(entry.navPublisher.enabled !== undefined ? { enabled: entry.navPublisher.enabled } : {}),
      ...(entry.navPublisher.refreshThresholdRatio !== undefined
        ? { refreshThresholdRatio: entry.navPublisher.refreshThresholdRatio }
        : {}),
      ...(entry.navPublisher.ttlMs !== undefined ? { ttlMs: entry.navPublisher.ttlMs } : {}),
      ...(entry.navPublisher.provenance !== undefined
        ? { provenance: entry.navPublisher.provenance }
        : {}),
    };
  }

  return {
    vaultId: entry.vaultId as Hash28,
    config,
    ...(globalRefs !== undefined ? { globalRefs } : {}),
    ...(entry.valuationRefScript !== undefined
      ? { valuationRefScript: parseOutRef(entry.valuationRefScript) }
      : {}),
    ...(entry.valuationOracleRefs !== undefined
      ? { valuationOracleRefs: entry.valuationOracleRefs.map(parseOutRef) }
      : {}),
    ...(entry.minSettlerProfitLovelace !== undefined
      ? { minSettlerProfitLovelace: entry.minSettlerProfitLovelace }
      : {}),
    ...(entry.settlerRewardMinLovelace !== undefined
      ? { settlerRewardMinLovelace: entry.settlerRewardMinLovelace }
      : {}),
    ...(entry.minOutputLovelace !== undefined
      ? { minOutputLovelace: entry.minOutputLovelace }
      : {}),
    ...(entry.maxBatchSize !== undefined ? { maxBatchSize: entry.maxBatchSize } : {}),
    ...(entry.validityWindowMs !== undefined ? { validityWindowMs: entry.validityWindowMs } : {}),
    ...(navPublisher !== undefined ? { navPublisher } : {}),
    ...(entry.feeCollector !== undefined ? { feeCollector: entry.feeCollector } : {}),
    ...(entry.epochKeeper !== undefined ? { epochKeeper: entry.epochKeeper } : {}),
  };
}

export function resolveVaultKeeperConfigs(
  entries: readonly KeeperVaultConfigEntry[],
  opts?: ResolveVaultKeeperConfigsOptions,
): VaultKeeperConfig[] {
  const bindingsByVaultId = buildBindingsMap(opts?.navPublisherBindings);

  return entries.map((entry): VaultKeeperConfig => {
    const { configCbor, globalRefs } = resolveEntryFromManifest(entry, opts?.expectedNetworkId);
    if (configCbor === undefined) {
      throw new Error(
        `Vault ${entry.vaultId} requires either configCbor or a manifestPath containing configCbor`,
      );
    }
    return finalizeVaultKeeperConfig(entry, configCbor, globalRefs, bindingsByVaultId);
  });
}

/**
 * Async variant of `resolveVaultKeeperConfigs` that auto-fetches missing `configCbor` from `INDEXER_URL`
 * via `client.readVault(vaultId, { include: ["snapshot", "context"] })` when neither `entry.configCbor`
 * nor `manifest.vaults[i].configCbor` is provided.
 */
export async function resolveVaultKeeperConfigsWithIndexer(
  entries: readonly KeeperVaultConfigEntry[],
  client: CvsClient,
  opts?: ResolveVaultKeeperConfigsWithIndexerOptions,
): Promise<VaultKeeperConfig[]> {
  const bindingsByVaultId = buildBindingsMap(opts?.navPublisherBindings);
  const out: VaultKeeperConfig[] = [];

  for (const entry of entries) {
    const { configCbor: diskConfigCbor, globalRefs: diskGlobalRefs } = resolveEntryFromManifest(
      entry,
      opts?.expectedNetworkId,
    );
    let configCbor = diskConfigCbor;
    let globalRefs = diskGlobalRefs;
    const needsContextRefs =
      globalRefs === undefined ||
      globalRefs.requestGuard === undefined ||
      globalRefs.claimScript === undefined ||
      globalRefs.vaultMint === undefined;
    if (configCbor === undefined || needsContextRefs) {
      let readRes;
      try {
        readRes = await client.readVault(
          entry.vaultId as Hash28,
          { include: configCbor === undefined ? ["snapshot", "context"] : ["context"] },
          { ...(opts?.signal !== undefined ? { signal: opts.signal } : {}) },
        );
      } catch (err) {
        // If disk configCbor is already present and only optional ref-script enrichment failed,
        // continue with disk configCbor unless configCbor itself was missing.
        if (configCbor === undefined) {
          throw err;
        }
        readRes = undefined;
      }
      if (configCbor === undefined) {
        const fetched =
          readRes?.snapshot?.config?.configCbor ?? readRes?.context?.configUtxo?.datumCbor ?? undefined;
        if (typeof fetched !== "string" || fetched.trim().length === 0) {
          throw new Error(
            `Vault ${entry.vaultId} configCbor not provided and indexer returned no configCbor`,
          );
        }
        const normalized = fetched.trim().toLowerCase();
        if (!HEX_EVEN_RE.test(normalized)) {
          throw new Error(`Vault ${entry.vaultId} indexer returned malformed configCbor hex`);
        }
        configCbor = normalized;
      }
      if (readRes?.context?.referenceScripts !== undefined) {
        globalRefs = mergeGlobalRefs(globalRefs, readRes.context.referenceScripts);
      }
    }
    const finalized = finalizeVaultKeeperConfig(entry, configCbor, globalRefs, bindingsByVaultId);
    if (
      opts?.requireVaultMintRef === true &&
      finalized.config.terms.shareProfile.kind === "Cip68Default" &&
      finalized.globalRefs?.vaultMint === undefined
    ) {
      throw new Error(
        `Vault ${entry.vaultId} uses Cip68Default shares but has no vaultMint reference script (publish vault_mint ref script in manifest.vaults[].vaultMintRef, KEEPER_VAULTS_JSON globalRefs.vaultMint, or indexer MANIFEST_PATH)`,
      );
    }
    out.push(finalized);
  }

  return out;
}
