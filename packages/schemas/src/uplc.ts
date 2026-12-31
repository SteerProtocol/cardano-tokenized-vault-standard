// Plutus V3 FLAT UPLC Parameter Applier & Script Hasher (CVS-ECOSYSTEM §5.2).
// Backed by `@lucid-evolution/uplc` (Aiken Rust/WASM `uplc` engine) for exact bit-for-bit
// parity with `aiken blueprint apply` and Cardano Conway/Dijkstra Plutus V3 hashing.

import {
  blake2b224Hex,
  bytesToHex,
  encodePlutusData,
  hexToBytes,
  pdBytes,
  pdInt,
  pdList,
  type Hash28,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import { apply_params_to_script } from "@lucid-evolution/uplc";
import type { CvsBlueprintIndex } from "./blueprint.ts";
import { assertHex28, assertHex32, assertUInt, encodeOutputReference } from "./datums.ts";

export type PlutusScriptVersion = 1 | 2 | 3;

export interface AppliedScript {
  readonly compiledCodeHex: HexString;
  readonly compiledBytes: Uint8Array;
  readonly sizeBytes: number;
  readonly hash: Hash28;
}

/**
 * Compute Cardano Plutus V1/V2/V3 script hash: `blake2b_224(versionByte || single_cbor(flat_bytes))`.
 *
 * Expects single-CBOR-wrapped FLAT UPLC bytes matching CIP-57 `plutus.json`'s `compiledCode`,
 * `aiken blueprint hash`, and Cardano ledger witness / `script_ref` wire bytes.
 * (If starting from a double-CBOR `cardano-cli` TextEnvelope, unwrap once with `unwrapCborByteString` first.)
 */
export function hashPlutusScript(
  version: PlutusScriptVersion,
  compiledCode: Uint8Array | HexString,
): Hash28 {
  if (version !== 1 && version !== 2 && version !== 3) {
    throw new Error(`Unsupported Plutus script version: ${String(version)} (expected 1, 2, or 3)`);
  }
  const bytes = typeof compiledCode === "string" ? hexToBytes(compiledCode) : compiledCode;
  const flatBytes = unwrapCborByteString(bytes);
  if (flatBytes.length === 0) {
    throw new Error("Empty CBOR script payload (expected non-empty single-CBOR FLAT bytes)");
  }
  const preimage = new Uint8Array(bytes.length + 1);
  preimage[0] = version; // 0x01 = Plutus V1, 0x02 = Plutus V2, 0x03 = Plutus V3
  preimage.set(bytes, 1);
  return blake2b224Hex(preimage);
}

/**
 * Compute Cardano Plutus V2 script hash: `blake2b_224(0x02 || single_cbor(flat_bytes))`.
 * Matches `hashPlutusV3Script`'s exact single-CBOR contract and Cardano ledger Plutus V2 hashing.
 */
export function hashPlutusV2Script(compiledCode: Uint8Array | HexString): Hash28 {
  return hashPlutusScript(2, compiledCode);
}

/**
 * Compute Cardano Conway Plutus V3 script hash: `blake2b_224(0x03 || single_cbor(flat_bytes))`.
 * Matches `plutus.json`'s `hash` field and `aiken blueprint hash` verbatim!
 */
export function hashPlutusV3Script(compiledCode: Uint8Array | HexString): Hash28 {
  return hashPlutusScript(3, compiledCode);
}

/** Unwrap the single definite-length canonical CBOR byte string used in CIP-57 `plutus.json` `compiledCode`. */
export function unwrapCborByteString(cborBytes: Uint8Array): Uint8Array {
  if (cborBytes.length === 0) throw new Error("Empty CBOR script");
  const initial = cborBytes[0]!;
  const major = initial >>> 5;
  const ai = initial & 0x1f;
  if (major !== 2) throw new Error(`Expected CBOR byte string (major 2), got major ${major}`);
  let headerLen: number;
  let payloadLen: number;
  if (ai < 24) {
    headerLen = 1;
    payloadLen = ai;
  } else if (ai === 24) {
    if (cborBytes.length < 2) {
      throw new Error("Truncated CBOR byte string header (ai=24)");
    }
    headerLen = 2;
    payloadLen = cborBytes[1]!;
    if (payloadLen < 24) {
      throw new Error(`Non-canonical CBOR byte string length ${payloadLen} for ai=24`);
    }
  } else if (ai === 25) {
    if (cborBytes.length < 3) {
      throw new Error("Truncated CBOR byte string header (ai=25)");
    }
    headerLen = 3;
    payloadLen = (cborBytes[1]! << 8) | cborBytes[2]!;
    if (payloadLen < 256) {
      throw new Error(`Non-canonical CBOR byte string length ${payloadLen} for ai=25`);
    }
  } else if (ai === 26) {
    if (cborBytes.length < 5) {
      throw new Error("Truncated CBOR byte string header (ai=26)");
    }
    headerLen = 5;
    payloadLen =
      ((cborBytes[1]! << 24) >>> 0) +
      ((cborBytes[2]! << 16) | (cborBytes[3]! << 8) | cborBytes[4]!);
    if (payloadLen < 65536) {
      throw new Error(`Non-canonical CBOR byte string length ${payloadLen} for ai=26`);
    }
  } else {
    throw new Error(`Unsupported CBOR byte string header ai=${ai}`);
  }
  if (headerLen + payloadLen !== cborBytes.length) {
    throw new Error(
      `CBOR byte string length mismatch: expected ${headerLen + payloadLen}, got ${cborBytes.length}`,
    );
  }
  return cborBytes.subarray(headerLen);
}

/** Wrap raw FLAT UPLC program bytes in a single canonical definite-length CBOR byte string. */
export function wrapCborByteString(flatBytes: Uint8Array): Uint8Array {
  const len = flatBytes.length;
  if (len > 0xffffffff) {
    throw new Error(`FLAT script length ${len} exceeds 32-bit CBOR byte string limit`);
  }
  let header: Uint8Array;
  if (len < 24) {
    header = new Uint8Array([0x40 | len]);
  } else if (len < 256) {
    header = new Uint8Array([0x58, len]);
  } else if (len < 65536) {
    header = new Uint8Array([0x59, (len >>> 8) & 0xff, len & 0xff]);
  } else {
    header = new Uint8Array([
      0x5a,
      (len >>> 24) & 0xff,
      (len >>> 16) & 0xff,
      (len >>> 8) & 0xff,
      len & 0xff,
    ]);
  }
  const out = new Uint8Array(header.length + len);
  out.set(header, 0);
  out.set(flatBytes, header.length);
  return out;
}

/**
 * Apply zero or more PlutusData parameters to a compiled CIP-57 Plutus V3 script:
 * validates canonical single-CBOR framing, Plutus V3 UPLC version 1.1.0 header, and
 * delegates FLAT UPLC decoding, parameter application, and re-encoding to `@lucid-evolution/uplc`
 * (matching `aiken blueprint apply` byte-for-byte).
 */
export function applyUplcParams(
  compiledCode: Uint8Array | HexString,
  params: readonly PlutusData[],
): AppliedScript {
  const cborBytes = typeof compiledCode === "string" ? hexToBytes(compiledCode) : compiledCode;
  const flatBytes = unwrapCborByteString(cborBytes);

  // Verify exact canonical Plutus V3 UPLC version 1.1.0 directly on the first 3 bytes in O(1)
  // (avoids VLQ parsing DoS on hostile 0x81... headers and fails closed on V1/V2 1.0.0 scripts).
  if (
    flatBytes.length < 3 ||
    flatBytes[0] !== 0x01 ||
    flatBytes[1] !== 0x01 ||
    flatBytes[2] !== 0x00
  ) {
    throw new Error(
      "Unsupported UPLC version (expected canonical Plutus V3 1.1.0 header bytes 0x01 0x01 0x00)",
    );
  }

  const paramsListCbor = encodePlutusData(pdList(params));
  let wrapped: Uint8Array;
  try {
    wrapped = apply_params_to_script(paramsListCbor, cborBytes);
  } catch (err) {
    throw new Error(
      `Failed to apply UPLC parameters: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const hash = hashPlutusV3Script(wrapped);
  return {
    compiledCodeHex: bytesToHex(wrapped),
    compiledBytes: wrapped,
    sizeBytes: wrapped.length,
    hash,
  };
}

// ----------------------------------------------------------------------------
// Typed CVS-3 Parameterized Validator Appliers (vault_mint, factory_mint, cip113_issuance)
// ----------------------------------------------------------------------------

export function applyVaultMint(index: CvsBlueprintIndex, seed: OutputReference): AppliedScript {
  const v = index.validators.get("vault_mint.vault_mint");
  if (!v) throw new Error("Missing vault_mint.vault_mint in blueprint");
  if (v.parameterCount !== 1) {
    throw new Error(`Expected vault_mint.vault_mint parameterCount=1, got ${v.parameterCount}`);
  }
  const normalizedSeed: OutputReference = {
    transactionId: assertHex32(seed.transactionId, "vault_mint seed.transactionId"),
    outputIndex: assertUInt(seed.outputIndex, "vault_mint seed.outputIndex"),
  };
  return applyUplcParams(v.compiledBytes, [encodeOutputReference(normalizedSeed)]);
}

export function applyFactoryMint(
  index: CvsBlueprintIndex,
  factorySeed: OutputReference,
  registryGuardHash: Hash28,
): AppliedScript {
  const v = index.validators.get("factory.factory_mint");
  if (!v) throw new Error("Missing factory.factory_mint in blueprint");
  if (v.parameterCount !== 2) {
    throw new Error(`Expected factory.factory_mint parameterCount=2, got ${v.parameterCount}`);
  }
  const normalizedSeed: OutputReference = {
    transactionId: assertHex32(factorySeed.transactionId, "factory_mint factorySeed.transactionId"),
    outputIndex: assertUInt(factorySeed.outputIndex, "factory_mint factorySeed.outputIndex"),
  };
  const normalizedGuardHash = assertHex28(registryGuardHash, "factory_mint registryGuardHash");
  return applyUplcParams(v.compiledBytes, [
    encodeOutputReference(normalizedSeed),
    pdBytes(normalizedGuardHash),
  ]);
}

export function applyCip113Issuance(index: CvsBlueprintIndex, vaultId: Hash28): AppliedScript {
  const v = index.validators.get("cip113_issuance.cip113_issuance");
  if (!v) throw new Error("Missing cip113_issuance.cip113_issuance in blueprint");
  if (v.parameterCount !== 1) {
    throw new Error(
      `Expected cip113_issuance.cip113_issuance parameterCount=1, got ${v.parameterCount}`,
    );
  }
  const normalizedVaultId = assertHex28(vaultId, "cip113_issuance vaultId");
  return applyUplcParams(v.compiledBytes, [pdBytes(normalizedVaultId)]);
}

export function applyPullOracleValuation(
  index: CvsBlueprintIndex,
  threshold: bigint,
  committeePubKeys: readonly HexString[],
): AppliedScript {
  if (threshold < 1n) {
    throw new Error(`pull_oracle_valuation threshold must be >= 1, got ${threshold.toString()}`);
  }
  if (BigInt(committeePubKeys.length) < threshold) {
    throw new Error(
      `pull_oracle_valuation committeePubKeys length (${committeePubKeys.length}) < threshold (${threshold.toString()})`,
    );
  }
  const seenKeys = new Set<string>();
  const normalizedKeys = committeePubKeys.map((pk, i) => {
    const norm = assertHex32(pk, `pull_oracle_valuation committeePubKeys[${i}]`);
    if (seenKeys.has(norm)) {
      throw new Error(
        `pull_oracle_valuation duplicate committeePubKeys entry at index ${i}: ${norm}`,
      );
    }
    seenKeys.add(norm);
    return norm;
  });
  const v = index.validators.get("pull_oracle_valuation.pull_oracle_valuation");
  if (!v) throw new Error("Missing pull_oracle_valuation.pull_oracle_valuation in blueprint");
  if (!v.parameterized || v.parameterCount !== 2) {
    throw new Error(
      `Expected parameterized pull_oracle_valuation.pull_oracle_valuation with parameterCount=2, got parameterized=${v.parameterized} parameterCount=${v.parameterCount}`,
    );
  }
  return applyUplcParams(v.compiledBytes, [
    pdInt(threshold),
    pdList(normalizedKeys.map((pk) => pdBytes(hexToBytes(pk)))),
  ]);
}
