// Blueprint Loader, UPLC Parameterizer & Canonical Single/Double-CBOR Plutus V3 Normalizer
// for `sundaeswap_v4_adapter`, `sundaeswap_v4_valuation`, and SundaeSwap V4 `order.spend`.
// Browser/edge-compatible ESM using `@cvs/schemas` UPLC parameterization (`applyUplcParams`),
// with optional Node `node:fs/promises` loading for `file:` blueprint URLs.

import {
  bytesToHex,
  hexToBytes,
  pdBytes,
  type Hash28,
  type HexString,
  type PlutusData,
} from "@cvs/core";
import {
  applyUplcParams,
  assertHex28,
  hashPlutusV3Script,
  loadCvsBlueprint,
  unwrapCborByteString,
  type AppliedScript,
  type Cip57Blueprint,
  type CvsBlueprintIndex,
} from "@cvs/schemas";
import { encodeSundaeV4Config, encodeSundaeV4PoolConfig } from "./datums.ts";
import type { SundaeV4Config, SundaeV4PoolConfig } from "./types.ts";

export const SUNDAE_V4_ADAPTER_VALIDATOR_ID = "sundaeswap_v4_adapter.sundaeswap_v4_adapter";
export const SUNDAE_V4_VALUATION_VALIDATOR_ID =
  "sundaeswap_v4_valuation.sundaeswap_v4_valuation";

/** Package-relative URL pointing to `contracts/plutus.json` (valid from both `src/` and `dist/`). */
export const SUNDAE_V4_BLUEPRINT_URL = new URL("../contracts/plutus.json", import.meta.url);

export type SundaeV4BlueprintInput = Cip57Blueprint | string | CvsBlueprintIndex;

function isBlueprintIndex(input: SundaeV4BlueprintInput): input is CvsBlueprintIndex {
  return (
    typeof input === "object" &&
    input !== null &&
    "validators" in input &&
    input.validators instanceof Map
  );
}

/** Load and hash-verify a SundaeSwap V4 adapter CIP-57 `plutus.json` blueprint synchronously. */
export function loadSundaeV4Blueprint(input: SundaeV4BlueprintInput): CvsBlueprintIndex {
  return isBlueprintIndex(input) ? input : loadCvsBlueprint(input);
}

/**
 * Load the bundled `contracts/plutus.json` blueprint asynchronously.
 * Browser/edge callers may pass a custom `readText` callback or use `loadSundaeV4Blueprint(json)`.
 */
export async function loadDefaultSundaeV4Blueprint(
  readText?: (url: URL) => Promise<string> | string,
): Promise<CvsBlueprintIndex> {
  if (readText) {
    return loadCvsBlueprint(await readText(SUNDAE_V4_BLUEPRINT_URL));
  }
  if (SUNDAE_V4_BLUEPRINT_URL.protocol === "file:") {
    const fsMod = await import("node:fs/promises");
    const raw = await fsMod.readFile(SUNDAE_V4_BLUEPRINT_URL, "utf8");
    return loadCvsBlueprint(raw);
  }
  const response = await fetch(SUNDAE_V4_BLUEPRINT_URL);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch SundaeSwap V4 blueprint from ${SUNDAE_V4_BLUEPRINT_URL.toString()}: HTTP ${response.status}`,
    );
  }
  return loadCvsBlueprint(await response.text());
}

function applyValidatorParams(
  blueprint: SundaeV4BlueprintInput,
  validatorId: string,
  expectedParamCount: number,
  params: readonly PlutusData[],
): AppliedScript {
  const index = loadSundaeV4Blueprint(blueprint);
  const entry = index.validators.get(validatorId);
  if (!entry) {
    throw new Error(`Missing validator "${validatorId}" in SundaeSwap V4 blueprint`);
  }
  if (!entry.parameterized || entry.parameterCount !== expectedParamCount) {
    throw new Error(
      `Expected parameterized "${validatorId}" with parameterCount=${expectedParamCount}, ` +
        `got parameterized=${entry.parameterized} parameterCount=${entry.parameterCount}`,
    );
  }
  const applied = applyUplcParams(entry.compiledBytes, params);
  const verifiedHash = hashPlutusV3Script(applied.compiledBytes);
  if (verifiedHash !== applied.hash) {
    throw new Error(
      `Plutus V3 hash mismatch after parameterizing "${validatorId}": ${applied.hash} !== ${verifiedHash}`,
    );
  }
  return applied;
}

/** Instantiate Plutus V3 `sundaeswap_v4_adapter(config, expected_managed_logic)` via `@cvs/schemas` `applyUplcParams`. */
export function applySundaeV4Adapter(
  blueprint: SundaeV4BlueprintInput,
  config: SundaeV4Config,
  expectedManagedLogicHash: Hash28,
): AppliedScript {
  const managedLogicHash = assertHex28(expectedManagedLogicHash, "expectedManagedLogicHash");
  return applyValidatorParams(blueprint, SUNDAE_V4_ADAPTER_VALIDATOR_ID, 2, [
    encodeSundaeV4Config(config),
    pdBytes(managedLogicHash),
  ]);
}

/** Instantiate Plutus V3 `sundaeswap_v4_valuation(poolConfig)` via `@cvs/schemas` `applyUplcParams`. */
export function applySundaeV4Valuation(
  blueprint: SundaeV4BlueprintInput,
  poolConfig: SundaeV4PoolConfig,
): AppliedScript {
  return applyValidatorParams(blueprint, SUNDAE_V4_VALUATION_VALIDATOR_ID, 1, [
    encodeSundaeV4PoolConfig(poolConfig),
  ]);
}

/**
 * Instantiate both `sundaeswap_v4_adapter` and `sundaeswap_v4_valuation` for one SundaeSwap V4 market.
 * Automatically injects the parameterized `adapter.hash` into `poolBaseConfig` when applying `valuation`.
 */
export function applySundaeV4Scripts(
  blueprint: SundaeV4BlueprintInput,
  adapterConfig: SundaeV4Config,
  poolBaseConfig: Omit<SundaeV4PoolConfig, "adapterHash">,
  expectedManagedLogicHash: Hash28,
): {
  readonly adapter: AppliedScript;
  readonly valuation: AppliedScript;
  readonly poolConfig: SundaeV4PoolConfig;
} {
  const index = loadSundaeV4Blueprint(blueprint);
  const adapter = applySundaeV4Adapter(index, adapterConfig, expectedManagedLogicHash);
  const poolConfig: SundaeV4PoolConfig = { ...poolBaseConfig, adapterHash: adapter.hash };
  const valuation = applySundaeV4Valuation(index, poolConfig);
  return { adapter, valuation, poolConfig };
}

function tryUnwrapCborByteString(raw: Uint8Array): Uint8Array | null {
  try {
    return unwrapCborByteString(raw);
  } catch {
    return null;
  }
}

/**
 * Normalize a canonical single-CBOR or double-CBOR Plutus V3 script (such as SundaeSwap V4
 * `order.spend` from Koios/Blockfrost/fixtures) to single-CBOR bytes expected by `@cvs/tx`,
 * rejecting empty payloads, non-canonical headers, and triple-or-more CBOR wrapping,
 * and verifying its blake2b-224 script hash (`0x03 || singleCbor`).
 */
export function normalizeSundaeV4PlutusV3Script(
  scriptHex: HexString,
  expectedHash?: Hash28,
): { readonly compiledBytes: Uint8Array; readonly compiledHex: HexString; readonly hash: Hash28 } {
  const raw = hexToBytes(scriptHex);
  const outer = tryUnwrapCborByteString(raw);
  if (!outer || outer.length === 0) {
    throw new Error(
      "normalizeSundaeV4PlutusV3Script: input must be a non-empty canonical CBOR definite byte string",
    );
  }
  const doubleInner = tryUnwrapCborByteString(outer);
  let singleBytes: Uint8Array;
  if (doubleInner !== null) {
    if (doubleInner.length === 0) {
      throw new Error("normalizeSundaeV4PlutusV3Script: unwrapped Plutus V3 FLAT payload is empty");
    }
    if (tryUnwrapCborByteString(doubleInner) !== null) {
      throw new Error(
        "normalizeSundaeV4PlutusV3Script: triple-or-more CBOR-wrapped script is rejected",
      );
    }
    singleBytes = outer;
  } else {
    singleBytes = raw;
  }
  const hash = hashPlutusV3Script(singleBytes);
  if (expectedHash !== undefined) {
    const exp = assertHex28(expectedHash, "expectedHash");
    if (hash !== exp) {
      throw new Error(
        `normalizeSundaeV4PlutusV3Script: hash mismatch (expected ${exp}, got ${hash})`,
      );
    }
  }
  return { compiledBytes: singleBytes, compiledHex: bytesToHex(singleBytes), hash };
}
