// Pure CIP-57 `plutus.json` Blueprint Loader & Script-Hash Indexer (CVS-ECOSYSTEM §5.2).
// Browser/Edge-safe: zero Node built-ins (accepts parsed JSON object or string; UPLC helpers in `@cvs/schemas` use `@lucid-evolution/uplc` WASM).

import { hexToBytes, type Hash28, type ModuleSet } from "@cvs/core";
import { assertHex28 } from "./datums.ts";
import { hashPlutusV3Script, unwrapCborByteString } from "./uplc.ts";

export interface Cip57ValidatorEntry {
  readonly title: string;
  readonly compiledCode: string;
  readonly hash: Hash28;
  readonly parameters?: readonly { readonly title?: string; readonly schema?: unknown }[];
}

export interface Cip57Blueprint {
  readonly preamble: {
    readonly title: string;
    readonly version: string;
    readonly plutusVersion: string;
  };
  readonly validators: readonly Cip57ValidatorEntry[];
}

export interface LoadedValidator {
  readonly id: string; // e.g. "sync_logic.sync_logic"
  readonly compiledCodeHex: string;
  readonly compiledBytes: Uint8Array;
  readonly sizeBytes: number;
  readonly hash: Hash28;
  readonly parameterized: boolean;
  readonly parameterCount: number;
  readonly purposes: readonly string[];
}

export interface CvsBlueprintIndex {
  readonly plutusVersion: string;
  readonly validators: ReadonlyMap<string, LoadedValidator>;
  readonly maxSizeBytes: number;
}

const MAX_CARDANO_TX_SCRIPT_BYTES = 16_384;

export function loadCvsBlueprint(input: Cip57Blueprint | string): CvsBlueprintIndex {
  const raw: Cip57Blueprint = typeof input === "string" ? JSON.parse(input) : input;
  if (!raw || !raw.preamble || !Array.isArray(raw.validators)) {
    throw new Error("Invalid CIP-57 plutus.json blueprint");
  }
  if (raw.preamble.plutusVersion !== "v3") {
    throw new Error(`Expected Plutus v3 blueprint, got ${raw.preamble.plutusVersion}`);
  }

  const grouped = new Map<
    string,
    {
      compiledCodeLower: string;
      hashLower: Hash28;
      paramCount: number;
      purposes: Set<string>;
    }
  >();

  for (const v of raw.validators) {
    if (
      !v ||
      typeof v.title !== "string" ||
      typeof v.compiledCode !== "string" ||
      typeof v.hash !== "string"
    ) {
      throw new Error("Invalid CIP-57 validator entry");
    }
    const parts = v.title.split(".");
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid CIP-57 validator title: ${v.title}`);
    }
    const id = `${parts[0]}.${parts[1]}`;
    const purpose = parts.length >= 3 ? parts.slice(2).join(".") : "unknown";
    const compiledCodeLower = v.compiledCode.toLowerCase();
    const hashLower = assertHex28(v.hash, `${v.title}.hash`);
    if (v.parameters !== undefined && !Array.isArray(v.parameters)) {
      throw new Error(`Invalid CIP-57 validator parameters for ${v.title}: expected array`);
    }
    const paramCount = v.parameters?.length ?? 0;

    const existing = grouped.get(id);
    if (!existing) {
      grouped.set(id, {
        compiledCodeLower,
        hashLower,
        paramCount,
        purposes: new Set([purpose]),
      });
    } else {
      if (existing.purposes.has(purpose)) {
        throw new Error(`Duplicate CIP-57 validator purpose entry: ${id}.${purpose}`);
      }
      if (existing.compiledCodeLower !== compiledCodeLower) {
        throw new Error(`Mismatched compiledCode across purpose entries for validator ${id}`);
      }
      if (existing.hashLower !== hashLower) {
        throw new Error(`Mismatched hash across purpose entries for validator ${id}`);
      }
      if (existing.paramCount !== paramCount) {
        throw new Error(`Mismatched parameter count across purpose entries for validator ${id}`);
      }
      existing.purposes.add(purpose);
    }
  }

  const validators = new Map<string, LoadedValidator>();
  let maxSizeBytes = 0;

  for (const [id, { compiledCodeLower, hashLower, paramCount, purposes }] of grouped.entries()) {
    const compiledBytes = hexToBytes(compiledCodeLower);
    const computedHash = hashPlutusV3Script(compiledBytes);
    if (computedHash !== hashLower) {
      throw new Error(
        `Plutus V3 script hash mismatch for ${id}: blueprint declared ${hashLower}, computed ${computedHash}`,
      );
    }
    unwrapCborByteString(compiledBytes);
    const sizeBytes = compiledBytes.length;
    if (sizeBytes > maxSizeBytes) maxSizeBytes = sizeBytes;
    validators.set(id, {
      id,
      compiledCodeHex: compiledCodeLower,
      compiledBytes,
      sizeBytes,
      hash: hashLower,
      parameterized: paramCount > 0,
      parameterCount: paramCount,
      purposes: [...purposes].sort(),
    });
  }

  return {
    plutusVersion: raw.preamble.plutusVersion,
    validators,
    maxSizeBytes,
  };
}

export function assertBlueprintUnderCardanoLimit(
  index: CvsBlueprintIndex,
  ceilingBytes = MAX_CARDANO_TX_SCRIPT_BYTES,
): void {
  for (const [id, v] of index.validators.entries()) {
    if (v.sizeBytes > ceilingBytes) {
      throw new Error(
        `Validator ${id} size ${v.sizeBytes} B exceeds ceiling ${ceilingBytes} B`,
      );
    }
  }
}

export function requireValidatorHash(index: CvsBlueprintIndex, id: string): Hash28 {
  const v = index.validators.get(id);
  if (!v) throw new Error(`Missing validator in blueprint: ${id}`);
  if (v.parameterized) {
    throw new Error(`Validator ${id} is parameterized; apply UPLC params before using its hash`);
  }
  return v.hash;
}

/**
 * Derive a global unparameterized `ModuleSet` directly from a loaded CIP-57 blueprint.
 */
export function moduleSetFromBlueprint(
  index: CvsBlueprintIndex,
  opts: {
    readonly enableSync?: boolean;
    readonly enableAsync?: boolean;
    readonly enableManaged?: boolean;
    readonly enableEpoch?: boolean;
    readonly batchLogic?: Hash28 | null;
    readonly managedLogic?: Hash28 | null;
    readonly epochLogic?: Hash28 | null;
  } = {},
): ModuleSet {
  const enableSync = opts.enableSync ?? true;
  const enableAsync = opts.enableAsync ?? true;
  const enableManaged = opts.enableManaged ?? false;
  const enableEpoch = opts.enableEpoch ?? false;
  if (!enableSync && !enableAsync) {
    throw new Error("moduleSetFromBlueprint requires at least one rail (enableSync or enableAsync)");
  }
  if (enableEpoch && !enableAsync) {
    throw new Error("moduleSetFromBlueprint: enableEpoch requires enableAsync to be true");
  }
  if (opts.epochLogic != null && !enableAsync) {
    throw new Error("moduleSetFromBlueprint: epochLogic requires enableAsync to be true");
  }
  if (opts.enableEpoch === true && opts.epochLogic === null) {
    throw new Error("moduleSetFromBlueprint: enableEpoch=true contradicts epochLogic=null");
  }
  if (opts.enableEpoch === false && opts.epochLogic != null) {
    throw new Error(
      "moduleSetFromBlueprint: enableEpoch=false contradicts non-null epochLogic",
    );
  }
  if (!enableAsync && opts.batchLogic != null) {
    throw new Error("moduleSetFromBlueprint: batchLogic requires enableAsync to be true");
  }
  if (enableAsync && opts.batchLogic === null) {
    throw new Error("moduleSetFromBlueprint: enableAsync=true contradicts batchLogic=null");
  }
  if (opts.enableManaged === true && opts.managedLogic === null) {
    throw new Error("moduleSetFromBlueprint: enableManaged=true contradicts managedLogic=null");
  }
  if (opts.enableManaged === false && opts.managedLogic != null) {
    throw new Error(
      "moduleSetFromBlueprint: enableManaged=false contradicts non-null managedLogic",
    );
  }
  const hasEpoch = enableEpoch || opts.epochLogic != null;
  const batchLogic =
    opts.batchLogic !== undefined
      ? opts.batchLogic !== null
        ? assertHex28(opts.batchLogic, "moduleSetFromBlueprint.batchLogic")
        : null
      : enableAsync
        ? requireValidatorHash(
            index,
            hasEpoch ? "epoch_batch_logic.epoch_batch_logic" : "batch_logic.batch_logic",
          )
        : null;
  const managedLogic =
    opts.managedLogic !== undefined
      ? opts.managedLogic !== null
        ? assertHex28(opts.managedLogic, "moduleSetFromBlueprint.managedLogic")
        : null
      : enableManaged
        ? requireValidatorHash(index, "managed_logic.managed_logic")
        : null;
  const epochLogic =
    opts.epochLogic !== undefined
      ? opts.epochLogic !== null
        ? assertHex28(opts.epochLogic, "moduleSetFromBlueprint.epochLogic")
        : null
      : enableEpoch
        ? requireValidatorHash(index, "epoch_logic.epoch_logic")
        : null;
  return {
    stateGuard: requireValidatorHash(index, "state_guard.state_guard"),
    requestGuard: requireValidatorHash(index, "request_guard.request_guard"),
    claimScript: enableAsync ? requireValidatorHash(index, "claim_script.claim_script") : null,
    configGuard: requireValidatorHash(index, "config_guard.config_guard"),
    metadataGuard: requireValidatorHash(index, "metadata_guard.metadata_guard"),
    lifecycleLogic: requireValidatorHash(index, "lifecycle_logic.lifecycle_logic"),
    adminLogic: requireValidatorHash(index, "admin_logic.admin_logic"),
    syncLogic: enableSync ? requireValidatorHash(index, "sync_logic.sync_logic") : null,
    batchLogic,
    managedLogic,
    epochLogic,
  };
}
