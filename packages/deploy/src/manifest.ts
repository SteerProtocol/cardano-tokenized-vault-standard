// Canonical CVS-WIRE-3 Deployment Manifest v1 Schema, Atomic Persistence & Verifiers.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { configure as configureStableStringify } from "safe-stable-stringify";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import {
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  type Address,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
} from "@cvs/core";
import {
  applyFactoryMint,
  applyVaultMint,
  type CvsBlueprintIndex,
} from "@cvs/schemas";
import {
  assetKey,
  decodeCardanoAddressHex,
  type CardanoNetworkId,
  type GlobalReferenceScripts,
  type TxAdapter,
  type Utxo,
} from "@cvs/tx";

// ----------------------------------------------------------------------------
// Global Script Specs (14 Unparameterized CVS-3 Validators, 11 Withdraw-Zero)
// ----------------------------------------------------------------------------

export const GLOBAL_REF_SCRIPT_KEYS = [
  "stateGuard",
  "requestGuard",
  "claimScript",
  "configGuard",
  "metadataGuard",
  "lifecycleLogic",
  "adminLogic",
  "syncLogic",
  "batchLogic",
  "epochBatchLogic",
  "managedLogic",
  "epochLogic",
  "cvsVaultPricer",
  "registryGuard",
] as const;

export type GlobalRefScriptKey = (typeof GLOBAL_REF_SCRIPT_KEYS)[number];

export interface GlobalRefScriptSpec {
  readonly key: GlobalRefScriptKey;
  readonly validatorId: string;
  readonly withdrawZero: boolean;
}

export const GLOBAL_REF_SCRIPT_SPECS: readonly GlobalRefScriptSpec[] = [
  { key: "stateGuard", validatorId: "state_guard.state_guard", withdrawZero: false },
  { key: "requestGuard", validatorId: "request_guard.request_guard", withdrawZero: true },
  { key: "claimScript", validatorId: "claim_script.claim_script", withdrawZero: true },
  { key: "configGuard", validatorId: "config_guard.config_guard", withdrawZero: true },
  { key: "metadataGuard", validatorId: "metadata_guard.metadata_guard", withdrawZero: false },
  { key: "lifecycleLogic", validatorId: "lifecycle_logic.lifecycle_logic", withdrawZero: true },
  { key: "adminLogic", validatorId: "admin_logic.admin_logic", withdrawZero: true },
  { key: "syncLogic", validatorId: "sync_logic.sync_logic", withdrawZero: true },
  { key: "batchLogic", validatorId: "batch_logic.batch_logic", withdrawZero: true },
  { key: "epochBatchLogic", validatorId: "epoch_batch_logic.epoch_batch_logic", withdrawZero: true },
  { key: "managedLogic", validatorId: "managed_logic.managed_logic", withdrawZero: true },
  { key: "epochLogic", validatorId: "epoch_logic.epoch_logic", withdrawZero: true },
  { key: "cvsVaultPricer", validatorId: "cvs_vault_pricer.cvs_vault_pricer", withdrawZero: true },
  { key: "registryGuard", validatorId: "factory.registry_guard", withdrawZero: false },
] as const;

export const GLOBAL_WITHDRAW_ZERO_KEYS = [
  "configGuard",
  "requestGuard",
  "claimScript",
  "syncLogic",
  "batchLogic",
  "epochBatchLogic",
  "adminLogic",
  "lifecycleLogic",
  "managedLogic",
  "epochLogic",
  "cvsVaultPricer",
] as const satisfies readonly GlobalRefScriptKey[];

export type GlobalWithdrawZeroKey = (typeof GLOBAL_WITHDRAW_ZERO_KEYS)[number];

// ----------------------------------------------------------------------------
// Zod Schemas (DeploymentManifestV1)
// ----------------------------------------------------------------------------

const HEX56_RE = /^[0-9a-f]{56}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX_EVEN_RE = /^(?:[0-9a-f]{2})+$/;
const HEX_EVEN_EMPTY_OK_RE = /^(?:[0-9a-f]{2})*$/;
const UINT_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

export const Hash28Schema = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine((s) => HEX56_RE.test(s), "Expected 28-byte lowercase hex (56 chars)");
const hash28Schema = Hash28Schema;

const hash32Schema = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine((s) => HEX64_RE.test(s), "Expected 32-byte lowercase hex (64 chars)");

const hexBytesSchema = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine((s) => HEX_EVEN_RE.test(s), "Expected non-empty even-length hex bytes");

export const AssetNameHexSchema = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine(
    (s) => HEX_EVEN_EMPTY_OK_RE.test(s) && s.length <= 64,
    "Expected 0..32 byte hex asset name",
  );
const assetNameHexSchema = AssetNameHexSchema;

const lovelaceStringSchema = z
  .string()
  .refine((s) => UINT_DECIMAL_RE.test(s), "Expected canonical base-10 non-negative integer string");

export const DeploymentNetworkSchema = z.enum(["preview", "preprod", "mainnet", "custom"]);
export type DeploymentNetwork = z.infer<typeof DeploymentNetworkSchema>;

export const OutRefRecordSchema = z
  .object({
    transactionId: hash32Schema,
    outputIndex: z.number().int().min(0),
  })
  .strict();
export type OutRefRecord = z.infer<typeof OutRefRecordSchema>;

export const DeployCheckpointSchema = z
  .object({
    slot: z.number().int().min(0),
    blockHash: hash32Schema,
  })
  .strict();
export type DeployCheckpoint = z.infer<typeof DeployCheckpointSchema>;

export const GlobalRefScriptRecordSchema = z
  .object({
    scriptHash: hash28Schema,
    txHash: hash32Schema,
    outputIndex: z.number().int().min(0),
    sizeBytes: z.number().int().positive(),
    lovelace: lovelaceStringSchema,
  })
  .strict();
export type GlobalRefScriptRecord = z.infer<typeof GlobalRefScriptRecordSchema>;

export const GlobalRefScriptsMapSchema = z
  .object({
    stateGuard: GlobalRefScriptRecordSchema.optional(),
    requestGuard: GlobalRefScriptRecordSchema.optional(),
    claimScript: GlobalRefScriptRecordSchema.optional(),
    configGuard: GlobalRefScriptRecordSchema.optional(),
    metadataGuard: GlobalRefScriptRecordSchema.optional(),
    lifecycleLogic: GlobalRefScriptRecordSchema.optional(),
    adminLogic: GlobalRefScriptRecordSchema.optional(),
    syncLogic: GlobalRefScriptRecordSchema.optional(),
    batchLogic: GlobalRefScriptRecordSchema.optional(),
    epochBatchLogic: GlobalRefScriptRecordSchema.optional(),
    managedLogic: GlobalRefScriptRecordSchema.optional(),
    epochLogic: GlobalRefScriptRecordSchema.optional(),
    cvsVaultPricer: GlobalRefScriptRecordSchema.optional(),
    registryGuard: GlobalRefScriptRecordSchema.optional(),
  })
  .strict();
export type GlobalRefScriptsMap = z.infer<typeof GlobalRefScriptsMapSchema>;

export const RegisteredWithdrawScriptSchema = z
  .object({
    scriptName: z.string().min(1),
    scriptHash: hash28Schema,
    txHash: hash32Schema.nullable(),
  })
  .strict();
export type RegisteredWithdrawScriptRecord = z.infer<typeof RegisteredWithdrawScriptSchema>;

export const ManifestModuleSetSchema = z
  .object({
    stateGuard: hash28Schema,
    requestGuard: hash28Schema,
    claimScript: hash28Schema.nullable(),
    configGuard: hash28Schema,
    metadataGuard: hash28Schema,
    lifecycleLogic: hash28Schema,
    adminLogic: hash28Schema,
    syncLogic: hash28Schema.nullable(),
    batchLogic: hash28Schema.nullable(),
    managedLogic: hash28Schema.nullable(),
    epochLogic: hash28Schema.nullable(),
  })
  .strict();
export type ManifestModuleSet = z.infer<typeof ManifestModuleSetSchema>;

export const FactoryDeploymentRecordSchema = z
  .object({
    factoryPolicy: hash28Schema,
    registryGuardHash: hash28Schema,
    seedOutRef: OutRefRecordSchema,
    initTxHash: hash32Schema,
    registryOutRef: OutRefRecordSchema,
    templateVersion: z.number().int().min(0),
    moduleSet: ManifestModuleSetSchema,
    factoryMintRef: GlobalRefScriptRecordSchema.optional(),
    metadataUri: z.string().optional(),
    deployCheckpoint: DeployCheckpointSchema.optional(),
  })
  .strict();
export type FactoryDeploymentRecord = z.infer<typeof FactoryDeploymentRecordSchema>;

export const Cip113ProtocolRecordSchema = z
  .object({
    programmableLogicBase: hash28Schema,
    programmableLogicGlobal: hash28Schema,
    protocolParamsPolicy: hash28Schema,
    registryPolicy: hash28Schema,
  })
  .strict();
export type Cip113ProtocolRecord = z.infer<typeof Cip113ProtocolRecordSchema>;

export const UnderlyingAssetRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("Ada") }).strict(),
  z
    .object({
      kind: z.literal("NativeAsset"),
      policy: hash28Schema,
      name: assetNameHexSchema,
    })
    .strict(),
]);
export type UnderlyingAssetRecord = z.infer<typeof UnderlyingAssetRecordSchema>;

export const VaultDeploymentRecordSchema = z
  .object({
    vaultId: hash28Schema,
    shareMode: z.enum(["Cip68Default", "Cip113Programmable"]),
    factoryRegistered: z.boolean(),
    factoryPolicy: hash28Schema.nullable().optional(),
    templateVersion: z.number().int().min(0).optional(),
    seedOutRef: OutRefRecordSchema,
    initTxHash: hash32Schema,
    vaultAddressHex: hexBytesSchema,
    configOutRef: OutRefRecordSchema.optional(),
    stateOutRef: OutRefRecordSchema.optional(),
    metadataOutRef: OutRefRecordSchema.optional(),
    sharePolicy: hash28Schema,
    shareLabelHex: assetNameHexSchema.optional(),
    underlyingAsset: UnderlyingAssetRecordSchema,
    cip113IssuancePolicy: hash28Schema.optional(),
    cip113IssuanceRef: OutRefRecordSchema.optional(),
    cip113Protocol: Cip113ProtocolRecordSchema.optional(),
    underlyingCip113Protocol: Cip113ProtocolRecordSchema.nullable().optional(),
    configCbor: hexBytesSchema.optional(),
    vaultMintRef: GlobalRefScriptRecordSchema.optional(),
    valuationValidatorRef: GlobalRefScriptRecordSchema.optional(),
    deployCheckpoint: DeployCheckpointSchema.optional(),
  })
  .strict();
export type VaultDeploymentRecord = z.infer<typeof VaultDeploymentRecordSchema>;

export const DeploymentManifestV1Schema = z
  .object({
    schemaVersion: z.literal("1.0"),
    network: DeploymentNetworkSchema,
    networkId: z.union([z.literal(0), z.literal(1)]),
    blueprintHash: hash32Schema,
    compilerVersion: z.string().min(1),
    updatedAt: z.string().datetime({ offset: true }),
    holderAddressHex: hexBytesSchema,
    globalRefScripts: GlobalRefScriptsMapSchema,
    registeredWithdrawScripts: z.array(RegisteredWithdrawScriptSchema),
    factory: FactoryDeploymentRecordSchema.optional(),
    vaults: z.array(VaultDeploymentRecordSchema),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.network === "mainnet" && val.networkId !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["networkId"],
        message: 'network "mainnet" requires networkId 1',
      });
    } else if ((val.network === "preview" || val.network === "preprod") && val.networkId !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["networkId"],
        message: `network "${val.network}" requires networkId 0`,
      });
    }
  });

export type DeploymentManifestV1 = z.infer<typeof DeploymentManifestV1Schema>;

// ----------------------------------------------------------------------------
// Canonical JSON Serialization, Blueprint Hashing & Atomic File I/O
// ----------------------------------------------------------------------------

const stableStringify = configureStableStringify({
  deterministic: true,
  strict: true,
  bigint: false,
});

/** Deterministic canonical JSON serialization (recursive lexicographic key sort). */
export function canonicalJsonStringify(value: unknown, indent?: number): string {
  const serialized = stableStringify(value, null, indent);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON-serializable");
  }
  return serialized;
}

/** Compute canonical SHA-256 hex digest of a CIP-57 `plutus.json` blueprint string. */
export function computeBlueprintHash(blueprintRawJson: string): Hash32 {
  const parsed: unknown = JSON.parse(blueprintRawJson);
  const canonical = canonicalJsonStringify(parsed);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Extract `compiler.name + compiler.version` (or fallback) from raw `plutus.json`. */
export function extractBlueprintCompilerVersion(blueprintRawJson: string): string {
  try {
    const parsed = JSON.parse(blueprintRawJson) as {
      readonly preamble?: {
        readonly compiler?: { readonly name?: string; readonly version?: string };
        readonly version?: string;
      };
    };
    const comp = parsed.preamble?.compiler;
    if (comp?.name && comp?.version) return `${comp.name} ${comp.version}`;
    if (comp?.version) return comp.version;
    if (parsed.preamble?.version) return parsed.preamble.version;
  } catch {
    // fall through
  }
  return "unknown";
}

export interface CreateEmptyManifestParams {
  readonly network: DeploymentNetwork;
  readonly networkId?: CardanoNetworkId;
  readonly blueprintHash: Hash32;
  readonly compilerVersion: string;
  readonly holderAddressHex: HexString;
  readonly updatedAt?: string;
}

export function networkIdForDeploymentNetwork(network: DeploymentNetwork): CardanoNetworkId {
  return network === "mainnet" ? 1 : 0;
}

export function createEmptyManifest(params: CreateEmptyManifestParams): DeploymentManifestV1 {
  const networkId = params.networkId ?? networkIdForDeploymentNetwork(params.network);
  return parseManifest({
    schemaVersion: "1.0",
    network: params.network,
    networkId,
    blueprintHash: params.blueprintHash.toLowerCase(),
    compilerVersion: params.compilerVersion,
    updatedAt: params.updatedAt ?? new Date().toISOString(),
    holderAddressHex: params.holderAddressHex.toLowerCase(),
    globalRefScripts: {},
    registeredWithdrawScripts: [],
    vaults: [],
  });
}

export function parseManifest(raw: unknown): DeploymentManifestV1 {
  return DeploymentManifestV1Schema.parse(raw);
}

export function loadManifest(filePath: string): DeploymentManifestV1 {
  const raw = readFileSync(filePath, "utf8");
  return parseManifest(JSON.parse(raw));
}

/** Atomically write a validated manifest in deterministic canonical JSON format with trailing newline. */
export function saveManifest(filePath: string, manifest: DeploymentManifestV1): void {
  const validated = parseManifest(manifest);
  const resolved = resolve(filePath);
  mkdirSync(dirname(resolved), { recursive: true });
  const serialized = `${canonicalJsonStringify(validated, 2)}\n`;
  writeFileAtomic.sync(resolved, serialized, { encoding: "utf8", mode: 0o600 });
}

/** Convert a deployment manifest's published `globalRefScripts` into `@cvs/tx`'s `GlobalReferenceScripts`. */
export function toGlobalReferenceScripts(manifest: DeploymentManifestV1): GlobalReferenceScripts {
  const g = manifest.globalRefScripts;
  const toRef = (rec: GlobalRefScriptRecord | undefined): OutputReference | undefined =>
    rec ? { transactionId: rec.txHash, outputIndex: rec.outputIndex } : undefined;
  return {
    ...(g.stateGuard ? { stateGuard: toRef(g.stateGuard) } : {}),
    ...(g.requestGuard ? { requestGuard: toRef(g.requestGuard) } : {}),
    ...(g.claimScript ? { claimScript: toRef(g.claimScript) } : {}),
    ...(g.configGuard ? { configGuard: toRef(g.configGuard) } : {}),
    ...(g.metadataGuard ? { metadataGuard: toRef(g.metadataGuard) } : {}),
    ...(g.lifecycleLogic ? { lifecycleLogic: toRef(g.lifecycleLogic) } : {}),
    ...(g.adminLogic ? { adminLogic: toRef(g.adminLogic) } : {}),
    ...(g.syncLogic ? { syncLogic: toRef(g.syncLogic) } : {}),
    ...(g.batchLogic ? { batchLogic: toRef(g.batchLogic) } : {}),
    ...(g.epochBatchLogic ? { epochBatchLogic: toRef(g.epochBatchLogic) } : {}),
    ...(g.managedLogic ? { managedLogic: toRef(g.managedLogic) } : {}),
    ...(g.epochLogic ? { epochLogic: toRef(g.epochLogic) } : {}),
    ...(g.cvsVaultPricer ? { cvsVaultPricer: toRef(g.cvsVaultPricer) } : {}),
    ...(g.registryGuard ? { registryGuard: toRef(g.registryGuard) } : {}),
    ...(manifest.factory?.factoryMintRef
      ? { factoryMint: toRef(manifest.factory.factoryMintRef) }
      : {}),
  };
}

// ----------------------------------------------------------------------------
// Blueprint & On-Chain Verification
// ----------------------------------------------------------------------------

export interface ManifestVerificationReport {
  readonly ok: boolean;
  readonly blueprintHashMatches: boolean | null;
  readonly expectedBlueprintHash: Hash32 | null;
  readonly recordedBlueprintHash: Hash32;
  readonly checkedRefScripts: readonly GlobalRefScriptKey[];
  readonly missingRefScripts: readonly GlobalRefScriptKey[];
  readonly mismatchedRefScripts: readonly {
    readonly key: GlobalRefScriptKey;
    readonly recordedHash: Hash28;
    readonly blueprintHash: Hash28;
  }[];
  readonly checkedWithdrawScripts: readonly string[];
  readonly missingWithdrawScripts: readonly GlobalWithdrawZeroKey[];
  readonly mismatchedWithdrawScripts: readonly {
    readonly scriptName: string;
    readonly recordedHash: Hash28;
    readonly blueprintHash: Hash28;
  }[];
  readonly issues: readonly string[];
}

export function verifyManifestAgainstBlueprint(
  manifest: DeploymentManifestV1,
  blueprint: CvsBlueprintIndex,
  blueprintRawJson?: string,
): ManifestVerificationReport {
  const issues: string[] = [];
  let blueprintHashMatches: boolean | null = null;
  let expectedBlueprintHash: Hash32 | null = null;

  if (blueprintRawJson !== undefined) {
    expectedBlueprintHash = computeBlueprintHash(blueprintRawJson);
    blueprintHashMatches =
      expectedBlueprintHash.toLowerCase() === manifest.blueprintHash.toLowerCase();
    if (!blueprintHashMatches) {
      issues.push(
        `Blueprint hash mismatch: manifest=${manifest.blueprintHash}, plutus.json=${expectedBlueprintHash}`,
      );
    }
  }

  const specByKey = new Map<string, GlobalRefScriptSpec>();
  for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
    specByKey.set(spec.key, spec);
  }

  const checkedRefScripts: GlobalRefScriptKey[] = [];
  const missingRefScripts: GlobalRefScriptKey[] = [];
  const mismatchedRefScripts: {
    readonly key: GlobalRefScriptKey;
    readonly recordedHash: Hash28;
    readonly blueprintHash: Hash28;
  }[] = [];

  for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
    const val = blueprint.validators.get(spec.validatorId);
    if (!val) {
      issues.push(`Blueprint missing validator ${spec.validatorId}`);
      continue;
    }
    const rec = manifest.globalRefScripts[spec.key];
    if (!rec) {
      missingRefScripts.push(spec.key);
      continue;
    }
    checkedRefScripts.push(spec.key);
    if (rec.scriptHash.toLowerCase() !== val.hash.toLowerCase()) {
      mismatchedRefScripts.push({
        key: spec.key,
        recordedHash: rec.scriptHash,
        blueprintHash: val.hash,
      });
      issues.push(
        `Ref script ${spec.key} hash mismatch: manifest=${rec.scriptHash}, blueprint=${val.hash}`,
      );
    }
    if (rec.sizeBytes !== val.sizeBytes) {
      issues.push(
        `Ref script ${spec.key} sizeBytes mismatch: manifest=${rec.sizeBytes}, blueprint=${val.sizeBytes}`,
      );
    }
  }

  const checkedWithdrawScripts: string[] = [];
  const mismatchedWithdrawScripts: {
    readonly scriptName: string;
    readonly recordedHash: Hash28;
    readonly blueprintHash: Hash28;
  }[] = [];
  const registeredByKey = new Map<string, RegisteredWithdrawScriptRecord>();

  for (const reg of manifest.registeredWithdrawScripts) {
    checkedWithdrawScripts.push(reg.scriptName);
    if (registeredByKey.has(reg.scriptName)) {
      issues.push(`Duplicate registeredWithdrawScripts entry for scriptName: ${reg.scriptName}`);
    } else {
      registeredByKey.set(reg.scriptName, reg);
    }
    const spec = specByKey.get(reg.scriptName);
    if (!spec) {
      issues.push(`Unknown registeredWithdrawScripts entry: ${reg.scriptName}`);
      continue;
    }
    if (!spec.withdrawZero) {
      issues.push(`registeredWithdrawScripts entry ${reg.scriptName} is not a withdraw-zero validator`);
      continue;
    }
    const val = blueprint.validators.get(spec.validatorId);
    if (!val) {
      issues.push(`Blueprint missing withdraw-zero validator ${spec.validatorId}`);
      continue;
    }
    if (reg.scriptHash.toLowerCase() !== val.hash.toLowerCase()) {
      mismatchedWithdrawScripts.push({
        scriptName: reg.scriptName,
        recordedHash: reg.scriptHash,
        blueprintHash: val.hash,
      });
      issues.push(
        `Registered withdraw script ${reg.scriptName} hash mismatch: manifest=${reg.scriptHash}, blueprint=${val.hash}`,
      );
    }
  }

  const missingWithdrawScripts: GlobalWithdrawZeroKey[] = [];
  for (const key of GLOBAL_WITHDRAW_ZERO_KEYS) {
    if (!registeredByKey.has(key)) {
      missingWithdrawScripts.push(key);
    }
  }

  // Cross-check factory registryGuardHash & moduleSet hashes if factory is recorded
  if (manifest.factory) {
    const regVal = blueprint.validators.get("factory.registry_guard");
    if (regVal && manifest.factory.registryGuardHash.toLowerCase() !== regVal.hash.toLowerCase()) {
      issues.push(
        `Factory registryGuardHash mismatch: manifest=${manifest.factory.registryGuardHash}, blueprint=${regVal.hash}`,
      );
    }
    if (manifest.factory.moduleSet.epochLogic !== null) {
      if (manifest.factory.moduleSet.batchLogic === null) {
        issues.push("Factory moduleSet.epochLogic requires non-null moduleSet.batchLogic");
      }
      if (manifest.factory.moduleSet.claimScript === null) {
        issues.push("Factory moduleSet.epochLogic requires non-null moduleSet.claimScript");
      }
    }
    for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
      if (
        spec.key === "registryGuard" ||
        spec.key === "cvsVaultPricer" ||
        spec.key === "epochBatchLogic"
      ) {
        continue;
      }
      const expectedValidatorId =
        spec.key === "batchLogic" && manifest.factory.moduleSet.epochLogic !== null
          ? "epoch_batch_logic.epoch_batch_logic"
          : spec.validatorId;
      const val = blueprint.validators.get(expectedValidatorId);
      const recordedModHash = manifest.factory.moduleSet[spec.key];
      if (val && recordedModHash !== null && recordedModHash.toLowerCase() !== val.hash.toLowerCase()) {
        issues.push(
          `Factory moduleSet.${spec.key} mismatch: manifest=${recordedModHash}, blueprint(${expectedValidatorId})=${val.hash}`,
        );
      }
    }
    if (manifest.factory.factoryMintRef) {
      const fmr = manifest.factory.factoryMintRef;
      if (fmr.scriptHash.toLowerCase() !== manifest.factory.factoryPolicy.toLowerCase()) {
        issues.push(
          `Factory factoryMintRef scriptHash mismatch: factoryMintRef=${fmr.scriptHash}, factoryPolicy=${manifest.factory.factoryPolicy}`,
        );
      }
      if (blueprint.validators.has("factory.factory_mint")) {
        try {
          const applied = applyFactoryMint(
            blueprint,
            manifest.factory.seedOutRef,
            manifest.factory.registryGuardHash,
          );
          if (applied.hash.toLowerCase() !== manifest.factory.factoryPolicy.toLowerCase()) {
            issues.push(
              `Factory factoryPolicy mismatch against blueprint factory_mint(seed, registryGuard): manifest=${manifest.factory.factoryPolicy}, blueprint=${applied.hash}`,
            );
          }
          if (fmr.sizeBytes !== applied.sizeBytes) {
            issues.push(
              `Factory factoryMintRef sizeBytes mismatch: manifest=${fmr.sizeBytes}, blueprint=${applied.sizeBytes}`,
            );
          }
        } catch (err) {
          issues.push(
            `Factory factoryMintRef blueprint check failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        issues.push("Blueprint missing validator factory.factory_mint required to verify factoryMintRef");
      }
    }
  }

  for (const v of manifest.vaults) {
    if (v.vaultMintRef) {
      const vmr = v.vaultMintRef;
      if (vmr.scriptHash.toLowerCase() !== v.vaultId.toLowerCase()) {
        issues.push(
          `Vault ${v.vaultId} vaultMintRef scriptHash mismatch: vaultMintRef=${vmr.scriptHash}, vaultId=${v.vaultId}`,
        );
      }
      if (blueprint.validators.has("vault_mint.vault_mint")) {
        try {
          const applied = applyVaultMint(blueprint, v.seedOutRef);
          if (applied.hash.toLowerCase() !== v.vaultId.toLowerCase()) {
            issues.push(
              `Vault ${v.vaultId} mismatch against blueprint vault_mint(seed): manifest=${v.vaultId}, blueprint=${applied.hash}`,
            );
          }
          if (vmr.sizeBytes !== applied.sizeBytes) {
            issues.push(
              `Vault ${v.vaultId} vaultMintRef sizeBytes mismatch: manifest=${vmr.sizeBytes}, blueprint=${applied.sizeBytes}`,
            );
          }
        } catch (err) {
          issues.push(
            `Vault ${v.vaultId} vaultMintRef blueprint check failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        issues.push(
          `Blueprint missing validator vault_mint.vault_mint required to verify vault ${v.vaultId} vaultMintRef`,
        );
      }
    }
  }

  const ok =
    issues.length === 0 &&
    missingRefScripts.length === 0 &&
    missingWithdrawScripts.length === 0;

  return {
    ok,
    blueprintHashMatches,
    expectedBlueprintHash,
    recordedBlueprintHash: manifest.blueprintHash,
    checkedRefScripts,
    missingRefScripts,
    mismatchedRefScripts,
    checkedWithdrawScripts,
    missingWithdrawScripts,
    mismatchedWithdrawScripts,
    issues,
  };
}

// ----------------------------------------------------------------------------
// Flexible OutRef UTxO Resolver (Works across Blaze, UPLC, Mock, & Custom Adapters)
// ----------------------------------------------------------------------------

export interface OutRefQueryCapableAdapter {
  getUtxosByOutRef?(refs: readonly OutputReference[]): Promise<readonly Utxo[]>;
  getUtxo?(ref: OutputReference): Utxo | undefined;
}

export function outRefKey(ref: OutputReference): string {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
}

export function addressCacheKey(addr: Address): string {
  return `${addr.paymentCredential.type}:${addr.paymentCredential.hash.toLowerCase()}:${
    addr.stakeCredential
      ? `${addr.stakeCredential.credential.type}:${addr.stakeCredential.credential.hash.toLowerCase()}`
      : "none"
  }`;
}

export async function resolveUtxosByOutRef(
  adapter: TxAdapter,
  queries: readonly { readonly ref: OutputReference; readonly address?: Address }[],
  addressCache?: Map<string, readonly Utxo[] | null>,
  onError?: (addrKey: string, err: unknown) => void,
): Promise<Map<string, Utxo>> {
  const found = new Map<string, Utxo>();
  if (queries.length === 0) return found;

  const cap = adapter as TxAdapter & OutRefQueryCapableAdapter;
  if (typeof cap.getUtxosByOutRef === "function") {
    try {
      const utxos = await cap.getUtxosByOutRef(queries.map((q) => q.ref));
      for (const u of utxos) {
        found.set(outRefKey(u.ref), u);
      }
    } catch (err) {
      if (onError) {
        onError("getUtxosByOutRef", err);
      } else {
        throw err;
      }
    }
    return found;
  }

  if (typeof cap.getUtxo === "function") {
    for (const q of queries) {
      const u = cap.getUtxo(q.ref);
      if (u) found.set(outRefKey(u.ref), u);
    }
    return found;
  }

  // Fallback: group by unique address and call standard `TxAdapter.getUtxosAt`
  const seenAddr = new Map<string, Address>();
  const needed = new Set<string>();
  for (const q of queries) {
    needed.add(outRefKey(q.ref));
    if (q.address) {
      const key = addressCacheKey(q.address);
      if (!seenAddr.has(key)) seenAddr.set(key, q.address);
    }
  }
  for (const [key, addr] of seenAddr.entries()) {
    try {
      const utxos = await adapter.getUtxosAt(addr);
      addressCache?.set(key, utxos);
      for (const u of utxos) {
        const k = outRefKey(u.ref);
        if (needed.has(k)) {
          found.set(k, u);
        }
      }
    } catch (err) {
      addressCache?.set(key, null);
      if (onError) {
        onError(key, err);
      } else {
        throw err;
      }
    }
  }
  return found;
}

export interface VaultOnChainCheck {
  readonly vaultId: Hash28;
  readonly configLive: boolean | null;
  readonly stateLive: boolean | null;
}

export interface ManifestOnChainReport {
  readonly ok: boolean;
  readonly checkedRefScripts: readonly GlobalRefScriptKey[];
  readonly missingRefScripts: readonly GlobalRefScriptKey[];
  readonly mismatchedRefScripts: readonly {
    readonly key: GlobalRefScriptKey;
    readonly expectedHash: Hash28;
    readonly observedHash: Hash28 | null;
  }[];
  readonly factoryLive: boolean | null;
  readonly vaultChecks: readonly VaultOnChainCheck[];
  readonly issues: readonly string[];
}

export async function verifyManifestOnChain(
  manifest: DeploymentManifestV1,
  adapter: TxAdapter,
): Promise<ManifestOnChainReport> {
  const issues: string[] = [];
  const holderDecoded = decodeCardanoAddressHex(manifest.holderAddressHex);
  const holderAddress = holderDecoded.address;

  const queries: { readonly ref: OutputReference; readonly address?: Address }[] = [];
  for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
    const rec = manifest.globalRefScripts[spec.key];
    if (rec) {
      queries.push({
        ref: { transactionId: rec.txHash, outputIndex: rec.outputIndex },
        address: holderAddress,
      });
    }
  }

  if (manifest.factory) {
    queries.push({
      ref: manifest.factory.registryOutRef,
      address: {
        paymentCredential: { type: "Script", hash: manifest.factory.registryGuardHash },
        stakeCredential: null,
      },
    });
    if (manifest.factory.factoryMintRef) {
      queries.push({
        ref: {
          transactionId: manifest.factory.factoryMintRef.txHash,
          outputIndex: manifest.factory.factoryMintRef.outputIndex,
        },
        address: holderAddress,
      });
    }
  }

  const configGuardHash = manifest.globalRefScripts.configGuard?.scriptHash;
  const configGuardHashLower = configGuardHash?.toLowerCase();
  const stateGuardHashLower = manifest.globalRefScripts.stateGuard?.scriptHash.toLowerCase();

  // Decode and validate every vault's `vaultAddressHex` upfront (never query untrusted/malformed addresses
  // and never bypass validation when a direct OutRef lookup succeeds).
  const validatedVaultAddresses = new Map<string, Address>();
  for (const v of manifest.vaults) {
    if (v.configOutRef && configGuardHash) {
      queries.push({
        ref: v.configOutRef,
        address: {
          paymentCredential: { type: "Script", hash: configGuardHash },
          stakeCredential: null,
        },
      });
    }
    if (v.stateOutRef) {
      let decodedVault: ReturnType<typeof decodeCardanoAddressHex> | null = null;
      try {
        decodedVault = decodeCardanoAddressHex(v.vaultAddressHex);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        issues.push(`Vault ${v.vaultId} has invalid vaultAddressHex: ${msg}`);
      }
      if (decodedVault !== null) {
        if (decodedVault.networkId !== manifest.networkId) {
          issues.push(
            `Vault ${v.vaultId} vaultAddressHex networkId (${decodedVault.networkId}) does not match manifest networkId (${manifest.networkId})`,
          );
        } else if (stateGuardHashLower === undefined) {
          issues.push(
            `Vault ${v.vaultId} cannot verify vaultAddressHex: manifest missing globalRefScripts.stateGuard`,
          );
        } else if (
          decodedVault.address.paymentCredential.type !== "Script" ||
          decodedVault.address.paymentCredential.hash.toLowerCase() !== stateGuardHashLower
        ) {
          issues.push(
            `Vault ${v.vaultId} vaultAddressHex payment credential does not match stateGuard (${stateGuardHashLower})`,
          );
        } else {
          validatedVaultAddresses.set(v.vaultId, decodedVault.address);
          queries.push({ ref: v.stateOutRef, address: decodedVault.address });
        }
      }
    }
    if (v.vaultMintRef) {
      queries.push({
        ref: { transactionId: v.vaultMintRef.txHash, outputIndex: v.vaultMintRef.outputIndex },
        address: holderAddress,
      });
    }
    if (v.valuationValidatorRef) {
      queries.push({
        ref: {
          transactionId: v.valuationValidatorRef.txHash,
          outputIndex: v.valuationValidatorRef.outputIndex,
        },
        address: holderAddress,
      });
    }
    if (v.cip113IssuanceRef) {
      queries.push({
        ref: v.cip113IssuanceRef,
        address: holderAddress,
      });
    }
  }

  const fallbackCache = new Map<string, readonly Utxo[] | null>();
  const resolved = await resolveUtxosByOutRef(adapter, queries, fallbackCache, (addrKey, err) => {
    const msg = err instanceof Error ? err.message : String(err);
    issues.push(`RPC error querying UTxOs at ${addrKey}: ${msg}`);
  });

  const checkedRefScripts: GlobalRefScriptKey[] = [];
  const missingRefScripts: GlobalRefScriptKey[] = [];
  const mismatchedRefScripts: {
    readonly key: GlobalRefScriptKey;
    readonly expectedHash: Hash28;
    readonly observedHash: Hash28 | null;
  }[] = [];

  for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
    const rec = manifest.globalRefScripts[spec.key];
    if (!rec) {
      missingRefScripts.push(spec.key);
      issues.push(`Global reference script ${spec.key} not recorded in manifest`);
      continue;
    }
    checkedRefScripts.push(spec.key);
    const ref: OutputReference = { transactionId: rec.txHash, outputIndex: rec.outputIndex };
    const utxo = resolved.get(outRefKey(ref));
    if (!utxo) {
      missingRefScripts.push(spec.key);
      issues.push(`Global reference script ${spec.key} UTxO ${outRefKey(ref)} is spent or missing on-chain`);
      continue;
    }
    const observedHash = utxo.referenceScriptHash?.toLowerCase() ?? null;
    if (observedHash !== rec.scriptHash.toLowerCase()) {
      mismatchedRefScripts.push({
        key: spec.key,
        expectedHash: rec.scriptHash,
        observedHash,
      });
      issues.push(
        `Global reference script ${spec.key} at ${outRefKey(ref)} has referenceScriptHash=${String(observedHash)}, expected ${rec.scriptHash}`,
      );
    }
  }

  const getLiveUtxosAt = async (
    addr: Address,
    label: string,
  ): Promise<readonly Utxo[] | null> => {
    const cacheKey = addressCacheKey(addr);
    if (fallbackCache.has(cacheKey)) return fallbackCache.get(cacheKey) ?? null;
    try {
      const utxos = await adapter.getUtxosAt(addr);
      fallbackCache.set(cacheKey, utxos);
      return utxos;
    } catch (err) {
      fallbackCache.set(cacheKey, null);
      const msg = err instanceof Error ? err.message : String(err);
      issues.push(`RPC error querying live ${label} at ${cacheKey}: ${msg}`);
      return null;
    }
  };

  const hasBeaconWithDatum = (u: Utxo | undefined, beaconKeyLower: string): boolean =>
    u !== undefined &&
    u.datum !== null &&
    Object.entries(u.value.assets).some(([k, q]) => k.toLowerCase() === beaconKeyLower && q === 1n);

  const matchesExpectedBeaconUtxo = (
    u: Utxo | undefined,
    expectedAddr: Address,
    beaconKeyLower: string,
  ): boolean =>
    hasBeaconWithDatum(u, beaconKeyLower) &&
    u !== undefined &&
    addressCacheKey(u.address) === addressCacheKey(expectedAddr);

  const checkSingletonLiveBeacon = (
    utxos: readonly Utxo[],
    beaconKeyLower: string,
    label: string,
  ): boolean => {
    const matches = utxos.filter((u) => hasBeaconWithDatum(u, beaconKeyLower));
    if (matches.length > 1) {
      issues.push(`Duplicate live ${label} beacon UTxOs found (${matches.length})`);
      return false;
    }
    return matches.length === 1;
  };

  let factoryLive: boolean | null = null;
  if (manifest.factory) {
    const regAddr: Address = {
      paymentCredential: { type: "Script", hash: manifest.factory.registryGuardHash },
      stakeCredential: null,
    };
    const regUtxo = resolved.get(outRefKey(manifest.factory.registryOutRef));
    const regBeaconKey = assetKey(manifest.factory.factoryPolicy, TOKEN_REGISTRY_HEX).toLowerCase();
    let liveReg = matchesExpectedBeaconUtxo(regUtxo, regAddr, regBeaconKey);
    if (!liveReg) {
      // After template/admin/deployer updates, the genesis registryOutRef is spent and replaced by
      // a newer UTxO carrying the unique REGISTRY beacon at Script(registryGuardHash).
      const liveAtReg = await getLiveUtxosAt(regAddr, "factory registry");
      if (liveAtReg !== null) {
        liveReg = checkSingletonLiveBeacon(liveAtReg, regBeaconKey, "factory registry");
      }
    }
    factoryLive = liveReg;
    if (!liveReg) {
      issues.push(
        `Factory registry UTxO ${outRefKey(manifest.factory.registryOutRef)} missing or lacks REGISTRY beacon`,
      );
    }
    if (manifest.factory.factoryMintRef) {
      const fmr = manifest.factory.factoryMintRef;
      const fmrRef: OutputReference = { transactionId: fmr.txHash, outputIndex: fmr.outputIndex };
      const fmrUtxo = resolved.get(outRefKey(fmrRef));
      if (!fmrUtxo) {
        issues.push(
          `Factory factoryMintRef UTxO ${outRefKey(fmrRef)} is spent or missing on-chain`,
        );
      } else {
        const obs = fmrUtxo.referenceScriptHash?.toLowerCase() ?? null;
        if (obs !== fmr.scriptHash.toLowerCase()) {
          issues.push(
            `Factory factoryMintRef at ${outRefKey(fmrRef)} has referenceScriptHash=${String(obs)}, expected ${fmr.scriptHash}`,
          );
        }
      }
    }
  }

  const vaultChecks: VaultOnChainCheck[] = [];
  for (const v of manifest.vaults) {
    let configLive: boolean | null = null;
    let stateLive: boolean | null = null;
    if (v.configOutRef) {
      const cfgKey = assetKey(v.vaultId, TOKEN_CONFIG_HEX).toLowerCase();
      if (configGuardHashLower) {
        const cfgAddr: Address = {
          paymentCredential: { type: "Script", hash: configGuardHashLower },
          stakeCredential: null,
        };
        const cfgUtxo = resolved.get(outRefKey(v.configOutRef));
        configLive = matchesExpectedBeaconUtxo(cfgUtxo, cfgAddr, cfgKey);
        if (!configLive) {
          // After governance UpdateConfig transitions, the genesis configOutRef is spent and replaced
          // by a newer UTxO carrying the unique CONFIG beacon at Script(configGuardHashLower).
          const liveAtCfg = await getLiveUtxosAt(cfgAddr, `vault ${v.vaultId} config`);
          if (liveAtCfg !== null) {
            configLive = checkSingletonLiveBeacon(liveAtCfg, cfgKey, `vault ${v.vaultId} config`);
          }
        }
      } else {
        configLive = false;
      }
      if (!configLive) {
        issues.push(`Vault ${v.vaultId} config UTxO ${outRefKey(v.configOutRef)} missing or lacks CONFIG beacon`);
      }
    }
    if (v.stateOutRef) {
      const validatedVaultAddr = validatedVaultAddresses.get(v.vaultId);
      if (!validatedVaultAddr) {
        stateLive = false;
      } else {
        const stUtxo = resolved.get(outRefKey(v.stateOutRef));
        const stKey = assetKey(v.vaultId, TOKEN_STATE_HEX).toLowerCase();
        stateLive = matchesExpectedBeaconUtxo(stUtxo, validatedVaultAddr, stKey);
        if (!stateLive) {
          // After live vault operations (deposits/redeems/settlements), the genesis stateOutRef is
          // legitimately spent and replaced by a newer UTxO carrying the unique STATE beacon at vaultAddressHex.
          const liveAtVault = await getLiveUtxosAt(validatedVaultAddr, `vault ${v.vaultId} state`);
          if (liveAtVault !== null) {
            stateLive = checkSingletonLiveBeacon(liveAtVault, stKey, `vault ${v.vaultId} state`);
          }
        }
        if (!stateLive) {
          issues.push(`Vault ${v.vaultId} state UTxO ${outRefKey(v.stateOutRef)} missing or lacks STATE beacon`);
        }
      }
    }
    if (v.vaultMintRef) {
      const vmr = v.vaultMintRef;
      const vmrRef: OutputReference = { transactionId: vmr.txHash, outputIndex: vmr.outputIndex };
      const vmrUtxo = resolved.get(outRefKey(vmrRef));
      if (!vmrUtxo) {
        issues.push(
          `Vault ${v.vaultId} vaultMintRef UTxO ${outRefKey(vmrRef)} is spent or missing on-chain`,
        );
      } else {
        const obs = vmrUtxo.referenceScriptHash?.toLowerCase() ?? null;
        if (obs !== vmr.scriptHash.toLowerCase()) {
          issues.push(
            `Vault ${v.vaultId} vaultMintRef at ${outRefKey(vmrRef)} has referenceScriptHash=${String(obs)}, expected ${vmr.scriptHash}`,
          );
        }
      }
    }
    if (v.valuationValidatorRef) {
      const vvr = v.valuationValidatorRef;
      const vvrRef: OutputReference = { transactionId: vvr.txHash, outputIndex: vvr.outputIndex };
      const vvrUtxo = resolved.get(outRefKey(vvrRef));
      if (!vvrUtxo) {
        issues.push(
          `Vault ${v.vaultId} valuationValidatorRef UTxO ${outRefKey(vvrRef)} is spent or missing on-chain`,
        );
      } else {
        const obs = vvrUtxo.referenceScriptHash?.toLowerCase() ?? null;
        if (obs !== vvr.scriptHash.toLowerCase()) {
          issues.push(
            `Vault ${v.vaultId} valuationValidatorRef at ${outRefKey(vvrRef)} has referenceScriptHash=${String(obs)}, expected ${vvr.scriptHash}`,
          );
        }
      }
    }
    if (v.cip113IssuanceRef) {
      const cirUtxo = resolved.get(outRefKey(v.cip113IssuanceRef));
      if (!cirUtxo) {
        issues.push(
          `Vault ${v.vaultId} cip113IssuanceRef UTxO ${outRefKey(v.cip113IssuanceRef)} is spent or missing on-chain`,
        );
      } else {
        const obs = cirUtxo.referenceScriptHash?.toLowerCase() ?? null;
        if (v.cip113IssuancePolicy) {
          if (obs !== v.cip113IssuancePolicy.toLowerCase()) {
            issues.push(
              `Vault ${v.vaultId} cip113IssuanceRef at ${outRefKey(v.cip113IssuanceRef)} has referenceScriptHash=${String(obs)}, expected ${v.cip113IssuancePolicy}`,
            );
          }
        } else if (obs === null) {
          issues.push(
            `Vault ${v.vaultId} cip113IssuanceRef at ${outRefKey(v.cip113IssuanceRef)} has no attached reference script`,
          );
        }
      }
    }
    vaultChecks.push({ vaultId: v.vaultId, configLive, stateLive });
  }

  return {
    ok: issues.length === 0,
    checkedRefScripts,
    missingRefScripts,
    mismatchedRefScripts,
    factoryLive,
    vaultChecks,
    issues,
  };
}
