// Blueprint Loader & UPLC Parameterizer for `liqwid_adapter` and `liqwid_valuation`.
// Browser/edge-compatible ESM using `@cvs/schemas` UPLC parameterization (`applyUplcParams`),
// with optional Node `node:fs/promises` loading for `file:` blueprint URLs.

import { pdBytes, type Hash28, type PlutusData } from "@cvs/core";
import {
  applyUplcParams,
  assertHex28,
  hashPlutusV3Script,
  loadCvsBlueprint,
  type AppliedScript,
  type Cip57Blueprint,
  type CvsBlueprintIndex,
} from "@cvs/schemas";
import { encodeLiqwidMarketConfig } from "./datums.ts";
import type { LiqwidMarketConfig } from "./types.ts";

export const LIQWID_ADAPTER_VALIDATOR_ID = "liqwid_adapter.liqwid_adapter";
export const LIQWID_VALUATION_VALIDATOR_ID = "liqwid_valuation.liqwid_valuation";

/** Package-relative URL pointing to `contracts/plutus.json` (valid from both `src/` and `dist/`). */
export const LIQWID_BLUEPRINT_URL = new URL("../contracts/plutus.json", import.meta.url);

export type LiqwidBlueprintInput = Cip57Blueprint | string | CvsBlueprintIndex;

function isBlueprintIndex(input: LiqwidBlueprintInput): input is CvsBlueprintIndex {
  return (
    typeof input === "object" &&
    input !== null &&
    "validators" in input &&
    input.validators instanceof Map
  );
}

/** Load and hash-verify a Liqwid adapter CIP-57 `plutus.json` blueprint synchronously. */
export function loadLiqwidBlueprint(input: LiqwidBlueprintInput): CvsBlueprintIndex {
  return isBlueprintIndex(input) ? input : loadCvsBlueprint(input);
}

/**
 * Load the bundled `contracts/plutus.json` blueprint asynchronously.
 * Browser/edge callers may pass a custom `readText` callback or use `loadLiqwidBlueprint(json)` directly.
 */
export async function loadDefaultLiqwidBlueprint(
  readText?: (url: URL) => Promise<string> | string,
): Promise<CvsBlueprintIndex> {
  if (readText) {
    return loadCvsBlueprint(await readText(LIQWID_BLUEPRINT_URL));
  }
  if (LIQWID_BLUEPRINT_URL.protocol === "file:") {
    const fsMod = await import("node:fs/promises");
    const raw = await fsMod.readFile(LIQWID_BLUEPRINT_URL, "utf8");
    return loadCvsBlueprint(raw);
  }
  const response = await fetch(LIQWID_BLUEPRINT_URL);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch Liqwid blueprint from ${LIQWID_BLUEPRINT_URL.toString()}: HTTP ${response.status}`,
    );
  }
  return loadCvsBlueprint(await response.text());
}

function applyValidatorParams(
  blueprint: LiqwidBlueprintInput,
  validatorId: string,
  expectedParamCount: number,
  params: readonly PlutusData[],
): AppliedScript {
  const index = loadLiqwidBlueprint(blueprint);
  const entry = index.validators.get(validatorId);
  if (!entry) {
    throw new Error(`Missing validator "${validatorId}" in Liqwid blueprint`);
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

/** Instantiate Plutus V3 `liqwid_adapter(config, expected_managed_logic)` via `@cvs/schemas` `applyUplcParams`. */
export function applyLiqwidAdapter(
  blueprint: LiqwidBlueprintInput,
  config: LiqwidMarketConfig,
  expectedManagedLogicHash: Hash28,
): AppliedScript {
  const managedLogicHash = assertHex28(expectedManagedLogicHash, "expectedManagedLogicHash");
  return applyValidatorParams(blueprint, LIQWID_ADAPTER_VALIDATOR_ID, 2, [
    encodeLiqwidMarketConfig(config),
    pdBytes(managedLogicHash),
  ]);
}

/** Instantiate Plutus V3 `liqwid_valuation(config)` via `@cvs/schemas` `applyUplcParams`. */
export function applyLiqwidValuation(
  blueprint: LiqwidBlueprintInput,
  config: LiqwidMarketConfig,
): AppliedScript {
  return applyValidatorParams(blueprint, LIQWID_VALUATION_VALIDATOR_ID, 1, [
    encodeLiqwidMarketConfig(config),
  ]);
}

/** Instantiate both `liqwid_adapter(config, expected_managed_logic)` and `liqwid_valuation(config)` for one Liqwid market. */
export function applyLiqwidScripts(
  blueprint: LiqwidBlueprintInput,
  config: LiqwidMarketConfig,
  expectedManagedLogicHash: Hash28,
): { readonly adapter: AppliedScript; readonly valuation: AppliedScript } {
  const index = loadLiqwidBlueprint(blueprint);
  return {
    adapter: applyLiqwidAdapter(index, config, expectedManagedLogicHash),
    valuation: applyLiqwidValuation(index, config),
  };
}
