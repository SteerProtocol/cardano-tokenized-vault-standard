// Official Liqwid v6 Registry Parser, Single/Double-CBOR Normalizer & Fail-Closed Plutus V2 Hash Verifier.
// Browser/edge-compatible ESM (no Node built-ins; uses standard fetch + Uint8Array).

import {
  bytesToHex,
  hexToBytes,
  type Hash28,
  type HexString,
  type OutputReference,
} from "@cvs/core";
import {
  assertHex28,
  assertHex32,
  assertUInt,
  hashPlutusScript,
  hashPlutusV2Script,
  unwrapCborByteString,
  wrapCborByteString,
} from "@cvs/schemas";
import {
  LiqwidRegistryVerificationError,
  type LiqwidNormalizedScript,
  type LiqwidRegistryEntry,
} from "./types.ts";

export const LIQWID_V6_REGISTRY_URL = "https://public.liqwid.finance/v6/registry.json";

export interface LiqwidParsedRegistry {
  readonly entries: readonly LiqwidRegistryEntry[];
  readonly byName: ReadonlyMap<string, LiqwidRegistryEntry>;
  readonly byMarket: ReadonlyMap<string, ReadonlyMap<string, LiqwidRegistryEntry>>;
  readonly byHash: ReadonlyMap<Hash28, LiqwidRegistryEntry>;
}

export interface LiqwidMarketScripts {
  readonly marketId: string;
  readonly actionScript: LiqwidNormalizedScript;
  readonly qTokenScript: LiqwidNormalizedScript;
  readonly stateScript: LiqwidNormalizedScript;
  readonly paramsScript: LiqwidNormalizedScript;
}

export interface FetchLiqwidRegistryOptions {
  readonly url?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly verify?: boolean;
}

const SCRIPT_ALIASES = {
  actionScript: ["action", "actionscript", "actionvalidator", "action_validator", "action_script"],
  qTokenScript: ["qtoken", "qtokenscript", "qtokenpolicy", "qtoken_policy", "qtoken_script"],
  stateScript: ["marketstate", "statescript", "state", "state_script", "market_state"],
  paramsScript: ["marketparams", "paramsscript", "params", "params_script", "market_params"],
} as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Normalize a Plutus V2 CBOR script hex string to canonical single-CBOR form
 * (`cbor_bstr(flat_bytes)`), unwrapping an outer CBOR byte string when double-encoded,
 * and compute its exact Cardano Plutus V2 script hash via `hashPlutusV2Script`.
 */
export function normalizePlutusV2CborHex(hex: HexString, entryName = "script"): LiqwidNormalizedScript {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0) {
    throw new LiqwidRegistryVerificationError(`Liqwid script "${entryName}" has empty CBOR hex`, {
      entryName,
    });
  }
  let rawBytes: Uint8Array;
  let inner1: Uint8Array;
  try {
    rawBytes = hexToBytes(clean);
    inner1 = unwrapCborByteString(rawBytes);
  } catch (err) {
    throw new LiqwidRegistryVerificationError(
      `Liqwid script "${entryName}" is not a valid CBOR byte string: ${String(err)}`,
      { entryName },
    );
  }

  let flatBytes: Uint8Array;
  let wasDoubleCbor = false;
  if (inner1.length > 0 && (inner1[0]! >>> 5) === 2) {
    let inner2: Uint8Array;
    try {
      inner2 = unwrapCborByteString(inner1);
    } catch (err) {
      throw new LiqwidRegistryVerificationError(
        `Liqwid script "${entryName}" has malformed double-CBOR wrapper: ${String(err)}`,
        { entryName },
      );
    }
    if (inner2.length > 0 && (inner2[0]! >>> 5) === 2) {
      throw new LiqwidRegistryVerificationError(
        `Liqwid script "${entryName}" appears triple-CBOR-encoded (rejected fail-closed)`,
        { entryName },
      );
    }
    flatBytes = inner2;
    wasDoubleCbor = true;
  } else {
    flatBytes = inner1;
  }

  if (flatBytes.length < 3) {
    throw new LiqwidRegistryVerificationError(
      `Liqwid script "${entryName}" FLAT payload too short (${flatBytes.length} B)`,
      { entryName },
    );
  }
  if (
    flatBytes[0] !== 0x01 ||
    (flatBytes[1] !== 0x00 && flatBytes[1] !== 0x01) ||
    flatBytes[2] !== 0x00
  ) {
    throw new LiqwidRegistryVerificationError(
      `Liqwid script "${entryName}" has invalid UPLC version header (expected 010000 or 010100)`,
      { entryName },
    );
  }
  const canonicalBytes = wrapCborByteString(flatBytes);

  return {
    name: entryName,
    scriptHash: hashPlutusV2Script(canonicalBytes),
    cborHex: bytesToHex(canonicalBytes),
    sizeBytes: canonicalBytes.length,
    wasDoubleCbor,
  };
}

/**
 * Normalize & verify a `LiqwidRegistryEntry` fail-closed.
 * Throws `LiqwidRegistryVerificationError` if computed script hash !== `entry.scriptHash`.
 */
export function verifyLiqwidRegistryEntry(entry: LiqwidRegistryEntry): LiqwidNormalizedScript {
  let expectedHash: Hash28;
  try {
    expectedHash = assertHex28(entry.scriptHash, `${entry.name}.scriptHash`);
  } catch (err) {
    throw new LiqwidRegistryVerificationError(
      `Liqwid registry entry "${entry.name}" has invalid scriptHash: ${String(err)}`,
      { entryName: entry.name },
    );
  }
  const normalized = normalizePlutusV2CborHex(entry.cborHex, entry.name);
  const computedHash =
    entry.plutusVersion === 2
      ? normalized.scriptHash
      : hashPlutusScript(entry.plutusVersion, normalized.cborHex);
  if (computedHash !== expectedHash) {
    throw new LiqwidRegistryVerificationError(
      `Liqwid registry verification failed for "${entry.name}": declared ${expectedHash}, computed ${computedHash} (Plutus V${entry.plutusVersion})`,
      { entryName: entry.name, expectedHash, computedHash },
    );
  }
  return {
    ...normalized,
    scriptHash: computedHash,
    wasDoubleCbor: normalized.wasDoubleCbor || Boolean(entry.wasDoubleCbor),
    ...(entry.outRef ? { outRef: entry.outRef } : {}),
  };
}

function parsePlutusVersion(raw: unknown, entryName: string): 1 | 2 | 3 {
  if (raw === undefined || raw === null) return 2;
  const s = String(raw).toLowerCase();
  if (s === "1" || s === "v1" || s === "plutusv1") return 1;
  if (s === "2" || s === "v2" || s === "plutusv2") return 2;
  if (s === "3" || s === "v3" || s === "plutusv3") return 3;
  throw new LiqwidRegistryVerificationError(
    `Liqwid registry entry "${entryName}" has unsupported plutusVersion: ${String(raw)}`,
    { entryName },
  );
}

function parseOutRef(obj: Record<string, unknown>): OutputReference | undefined {
  const ref = isPlainObject(obj.outRef) ? obj.outRef : isPlainObject(obj.ref) ? obj.ref : obj;
  const txId = [ref.transactionId, ref.txHash, ref.txId].find((v): v is string => typeof v === "string");
  const idx = [ref.outputIndex, ref.index, ref.txIndex].find((v): v is number => typeof v === "number");
  if (txId === undefined || idx === undefined) return undefined;
  return {
    transactionId: assertHex32(txId, "registry.outRef.transactionId"),
    outputIndex: assertUInt(idx, "registry.outRef.outputIndex"),
  };
}

function tryParseEntryObject(
  obj: Record<string, unknown>,
  fallbackName: string,
  market?: string,
): LiqwidRegistryEntry | null {
  const hashRaw = [obj.scriptHash, obj.hash, obj.policyId].find((v): v is string => typeof v === "string");
  const cborRaw = [obj.cborHex, obj.cbor, obj.compiledCode, obj.script].find(
    (v): v is string => typeof v === "string",
  );
  if (hashRaw === undefined || cborRaw === undefined) return null;

  const name =
    typeof obj.name === "string" && obj.name.length > 0
      ? obj.name
      : typeof obj.validator === "string" && obj.validator.length > 0
        ? obj.validator
        : fallbackName;
  try {
    const outRef = parseOutRef(obj);
    return {
      name,
      ...(market !== undefined ? { market } : typeof obj.market === "string" ? { market: obj.market } : {}),
      scriptHash: assertHex28(hashRaw, `${name}.scriptHash`),
      cborHex: cborRaw.trim().toLowerCase(),
      plutusVersion: parsePlutusVersion(obj.plutusVersion ?? obj.type ?? obj.version, name),
      ...(outRef ? { outRef } : {}),
    };
  } catch (err) {
    if (err instanceof LiqwidRegistryVerificationError) throw err;
    throw new LiqwidRegistryVerificationError(
      `Malformed Liqwid registry entry "${name}": ${String(err)}`,
      { entryName: name },
    );
  }
}

/** Parse an official Liqwid v6 `registry.json` payload (verifying every script hash by default). */
export function parseLiqwidRegistry(rawJson: unknown, verify = true): LiqwidParsedRegistry {
  const entries: LiqwidRegistryEntry[] = [];
  const collectFromMap = (record: Record<string, unknown>, market?: string): void => {
    for (const [key, val] of Object.entries(record)) {
      if (!isPlainObject(val)) continue;
      const direct = tryParseEntryObject(val, key, market);
      if (direct) {
        entries.push(direct);
      } else if (isPlainObject(val.scripts)) {
        collectFromMap(val.scripts, market ?? key);
      } else if (market === undefined) {
        collectFromMap(val, key);
      }
    }
  };

  if (Array.isArray(rawJson)) {
    for (let i = 0; i < rawJson.length; i++) {
      const item = rawJson[i];
      const parsed = isPlainObject(item) ? tryParseEntryObject(item, `entries[${i}]`) : null;
      if (!parsed) {
        throw new LiqwidRegistryVerificationError(
          `Incomplete Liqwid registry entry at index ${i}`,
          { entryName: `entries[${i}]` },
        );
      }
      entries.push(parsed);
    }
  } else if (isPlainObject(rawJson)) {
    if (Array.isArray(rawJson.scripts)) {
      for (let i = 0; i < rawJson.scripts.length; i++) {
        const item = rawJson.scripts[i];
        const parsed = isPlainObject(item) ? tryParseEntryObject(item, `scripts[${i}]`) : null;
        if (!parsed) {
          throw new LiqwidRegistryVerificationError(
            `Incomplete Liqwid registry entry at scripts[${i}]`,
            { entryName: `scripts[${i}]` },
          );
        }
        entries.push(parsed);
      }
    }
    if (isPlainObject(rawJson.markets)) collectFromMap(rawJson.markets);
    else if (!Array.isArray(rawJson.scripts)) collectFromMap(rawJson);
  } else {
    throw new LiqwidRegistryVerificationError("Liqwid registry payload must be an object or array", {
      entryName: "registry",
    });
  }

  if (entries.length === 0) {
    throw new LiqwidRegistryVerificationError(
      "Liqwid registry contained zero recognizable script entries",
      { entryName: "registry" },
    );
  }

  const normalizedEntries: LiqwidRegistryEntry[] = [];
  const byName = new Map<string, LiqwidRegistryEntry>();
  const byMarket = new Map<string, Map<string, LiqwidRegistryEntry>>();
  const byHash = new Map<Hash28, LiqwidRegistryEntry>();
  for (const rawEntry of entries) {
    let entry = rawEntry;
    if (verify) {
      const verified = verifyLiqwidRegistryEntry(rawEntry);
      entry = {
        ...rawEntry,
        scriptHash: verified.scriptHash,
        cborHex: verified.cborHex,
        wasDoubleCbor: verified.wasDoubleCbor,
      };
    }
    normalizedEntries.push(entry);
    byName.set(entry.name.toLowerCase(), entry);
    byHash.set(entry.scriptHash, entry);
    if (entry.market) {
      const mk = entry.market.toUpperCase();
      let marketMap = byMarket.get(mk);
      if (!marketMap) {
        marketMap = new Map();
        byMarket.set(mk, marketMap);
      }
      marketMap.set(entry.name.toLowerCase(), entry);
    }
  }
  return { entries: normalizedEntries, byName, byMarket, byHash };
}

/** Fetch, parse, and verify the official Liqwid v6 script registry over HTTP. */
export async function fetchLiqwidRegistry(
  opts: FetchLiqwidRegistryOptions = {},
): Promise<LiqwidParsedRegistry> {
  const url = opts.url ?? LIQWID_V6_REGISTRY_URL;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new LiqwidRegistryVerificationError("No fetch implementation available for Liqwid registry", {
      entryName: "registry",
    });
  }
  const response = await fetchImpl(url, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new LiqwidRegistryVerificationError(
      `Failed to fetch Liqwid v6 registry from ${url}: HTTP ${response.status} ${response.statusText}`,
      { entryName: "registry" },
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (err) {
    throw new LiqwidRegistryVerificationError(
      `Failed to parse Liqwid v6 registry JSON from ${url}: ${String(err)}`,
      { entryName: "registry" },
    );
  }
  return parseLiqwidRegistry(payload, opts.verify ?? true);
}

function findMarketEntry(
  marketMap: ReadonlyMap<string, LiqwidRegistryEntry>,
  aliases: readonly string[],
  marketId: string,
  roleLabel: string,
): LiqwidNormalizedScript {
  for (const alias of aliases) {
    const found = marketMap.get(alias);
    if (found) return verifyLiqwidRegistryEntry(found);
  }
  throw new LiqwidRegistryVerificationError(
    `Liqwid registry market "${marketId}" is missing required ${roleLabel} entry`,
    { entryName: `${marketId}.${roleLabel}` },
  );
}

/** Extract & verify `(actionScript, qTokenScript, stateScript, paramsScript)` for one Liqwid market. */
export function extractLiqwidMarketScripts(
  registry: LiqwidParsedRegistry,
  marketId: string,
): LiqwidMarketScripts {
  const mk = marketId.trim().toUpperCase();
  const marketMap = registry.byMarket.get(mk);
  if (!marketMap) {
    throw new LiqwidRegistryVerificationError(
      `Liqwid registry does not contain market "${marketId}"`,
      { entryName: marketId },
    );
  }
  return {
    marketId: mk,
    actionScript: findMarketEntry(marketMap, SCRIPT_ALIASES.actionScript, mk, "actionScript"),
    qTokenScript: findMarketEntry(marketMap, SCRIPT_ALIASES.qTokenScript, mk, "qTokenScript"),
    stateScript: findMarketEntry(marketMap, SCRIPT_ALIASES.stateScript, mk, "stateScript"),
    paramsScript: findMarketEntry(marketMap, SCRIPT_ALIASES.paramsScript, mk, "paramsScript"),
  };
}
