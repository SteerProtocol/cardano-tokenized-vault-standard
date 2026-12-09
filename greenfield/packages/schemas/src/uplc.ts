// Pure-TypeScript Plutus V3 FLAT UPLC Parameter Applier & Script Hasher (CVS-ECOSYSTEM §5.2).
// Exact bit-for-bit parity with `aiken blueprint apply` and Cardano Conway Plutus V3 hashing!
// STRICT: Zero Node globals, zero WASM.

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
import { assertHex28, assertHex32, assertUInt, encodeOutputReference } from "./datums.ts";
import type { CvsBlueprintIndex } from "./blueprint.ts";

const MAX_TYPE_DEPTH = 64;
const MAX_TYPE_TAGS = 256;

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

// ----------------------------------------------------------------------------
// Iterative FLAT UPLC Bit-Stream Reader (Plutus V3 1.1.0)
// ----------------------------------------------------------------------------

type UplcType =
  | { readonly kind: "prim"; readonly tag: number }
  | { readonly kind: "list"; readonly elem: UplcType }
  | { readonly kind: "pair"; readonly fst: UplcType; readonly snd: UplcType };

type TypeParseFrame =
  | { readonly kind: "list" }
  | { readonly kind: "pairFst" }
  | { readonly kind: "pairSnd"; readonly fst: UplcType };

class FlatBitReader {
  private readonly bytes: Uint8Array;
  bitPos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readBit(): number {
    const byteIdx = this.bitPos >>> 3;
    if (byteIdx >= this.bytes.length) throw new Error("Unexpected EOF in FLAT UPLC stream");
    const bitInByte = 7 - (this.bitPos & 7);
    this.bitPos++;
    return (this.bytes[byteIdx]! >>> bitInByte) & 1;
  }

  readBits(n: number): number {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = (acc << 1) | this.readBit();
    }
    return acc;
  }

  /** Strict 1..8-bit FLAT filler: `7 - (bitPos & 7)` zero bits followed by a single `1` bit. */
  skipFiller(): void {
    const expectedZeros = 7 - (this.bitPos & 7);
    for (let i = 0; i < expectedZeros; i++) {
      if (this.readBit() !== 0) {
        throw new Error("Invalid FLAT filler: premature 1 bit before byte boundary");
      }
    }
    if (this.readBit() !== 1) {
      throw new Error("Invalid FLAT filler: expected terminating 1 bit at byte boundary");
    }
  }

  readVlqNat(maxBytes = 16): bigint {
    let acc = 0n;
    let shift = 0n;
    for (let i = 0; i < maxBytes; i++) {
      const byte = this.readBits(8);
      acc |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return acc;
      shift += 7n;
    }
    throw new Error(`FLAT VLQ natural exceeded maxBytes=${maxBytes}`);
  }

  readFlatByteString(): Uint8Array {
    this.skipFiller();
    let byteOffset = this.bitPos >>> 3;
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (true) {
      if (byteOffset >= this.bytes.length) throw new Error("Unexpected EOF in FLAT bytestring");
      const chunkLen = this.bytes[byteOffset++]!;
      if (chunkLen === 0) break;
      if (byteOffset + chunkLen > this.bytes.length) {
        throw new Error("FLAT bytestring chunk overflows buffer");
      }
      chunks.push(this.bytes.subarray(byteOffset, byteOffset + chunkLen));
      totalLen += chunkLen;
      byteOffset += chunkLen;
    }
    this.bitPos = byteOffset << 3;
    if (chunks.length === 1) return chunks[0]!;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }

  /** Strictly iterative FLAT constant-type reader with explicit depth & tag limits. */
  readConstantType(writer?: FlatBitWriter): UplcType {
    const tags: number[] = [];
    while (true) {
      const hasMore = this.readBit();
      if (writer) writer.writeBit(hasMore);
      if (hasMore === 0) break;
      if (tags.length >= MAX_TYPE_TAGS) {
        throw new Error(`FLAT constant type exceeded MAX_TYPE_TAGS=${MAX_TYPE_TAGS}`);
      }
      const t = this.readBits(4);
      if (writer) writer.writeBits(t, 4);
      tags.push(t);
    }

    const frames: TypeParseFrame[] = [];
    let idx = 0;
    let result: UplcType | null = null;

    while (true) {
      if (idx >= tags.length) throw new Error("Truncated FLAT constant type tag list");
      const t = tags[idx++]!;
      if (t === 7) {
        if (frames.length + 1 > MAX_TYPE_DEPTH) {
          throw new Error(`FLAT constant type exceeded MAX_TYPE_DEPTH=${MAX_TYPE_DEPTH}`);
        }
        const next = tags[idx++];
        if (next === 5) {
          frames.push({ kind: "list" });
          continue;
        }
        if (next === 7) {
          const pairTag = tags[idx++];
          if (pairTag !== 6) {
            throw new Error(`Unsupported FLAT type application tag ${pairTag}`);
          }
          frames.push({ kind: "pairFst" });
          continue;
        }
        throw new Error(`Unsupported FLAT type application sequence [7, ${next}]`);
      }

      if (t === 5 || t === 6) {
        throw new Error(`Standalone FLAT type constructor tag ${t} is invalid`);
      }
      if (
        t !== 0 &&
        t !== 1 &&
        t !== 2 &&
        t !== 3 &&
        t !== 4 &&
        t !== 8 &&
        t !== 9 &&
        t !== 10
      ) {
        throw new Error(`Unsupported FLAT constant primitive tag ${t}`);
      }

      let node: UplcType | null = { kind: "prim", tag: t };
      while (frames.length > 0) {
        const top = frames.pop()!;
        if (top.kind === "list") {
          node = { kind: "list", elem: node };
          continue;
        }
        if (top.kind === "pairFst") {
          frames.push({ kind: "pairSnd", fst: node });
          node = null;
          break;
        }
        node = { kind: "pair", fst: top.fst, snd: node };
      }

      if (node !== null) {
        result = node;
        break;
      }
    }

    if (idx !== tags.length) throw new Error("Trailing tags in FLAT constant type");
    return result;
  }

  copyVlqNat(writer: FlatBitWriter): void {
    while (true) {
      const byte = this.readBits(8);
      writer.writeBits(byte, 8);
      if ((byte & 0x80) === 0) return;
    }
  }

  copyConstantValue(ty: UplcType, writer: FlatBitWriter): void {
    type ValTask =
      | { readonly kind: "val"; readonly ty: UplcType }
      | { readonly kind: "listTail"; readonly elem: UplcType };
    const stack: ValTask[] = [{ kind: "val", ty }];
    while (stack.length > 0) {
      const task = stack.pop()!;
      if (task.kind === "listTail") {
        const hasMore = this.readBit();
        writer.writeBit(hasMore);
        if (hasMore === 1) {
          stack.push({ kind: "listTail", elem: task.elem });
          stack.push({ kind: "val", ty: task.elem });
        }
        continue;
      }
      const cur = task.ty;
      if (cur.kind === "list") {
        stack.push({ kind: "listTail", elem: cur.elem });
        continue;
      }
      if (cur.kind === "pair") {
        stack.push({ kind: "val", ty: cur.snd });
        stack.push({ kind: "val", ty: cur.fst });
        continue;
      }
      switch (cur.tag) {
        case 0: // Integer (zigzag VLQ)
          this.copyVlqNat(writer);
          break;
        case 1: // ByteString
        case 2: // String
        case 8: // Data (CBOR bytes)
        case 9: // Bls12_381_G1_Element
        case 10: // Bls12_381_G2_Element
          // Re-align filler to the writer's NEW bit offset!
          writer.writeFlatByteString(this.readFlatByteString());
          break;
        case 3: // Unit
          break;
        case 4: // Bool
          writer.writeBit(this.readBit());
          break;
        default:
          throw new Error(`Unsupported FLAT constant primitive tag ${cur.tag}`);
      }
    }
  }
}

/**
 * Stream-transcode a Plutus V3 FLAT UPLC term from `reader` into `writer` iteratively,
 * properly re-aligning all internal FLAT byte-string fillers when shifted by `Apply` prefixes.
 */
function copyFlatTerm(reader: FlatBitReader, writer: FlatBitWriter): void {
  type WalkTask = { readonly kind: "term" } | { readonly kind: "termList" };
  const stack: WalkTask[] = [{ kind: "term" }];

  while (stack.length > 0) {
    const task = stack.pop()!;
    if (task.kind === "termList") {
      const hasMore = reader.readBit();
      writer.writeBit(hasMore);
      if (hasMore === 1) {
        stack.push({ kind: "termList" });
        stack.push({ kind: "term" });
      }
      continue;
    }

    const tag = reader.readBits(4);
    writer.writeBits(tag, 4);
    switch (tag) {
      case 0: // Var
        reader.copyVlqNat(writer);
        break;
      case 1: // Delay
      case 2: // LamAbs
      case 5: // Force
        stack.push({ kind: "term" });
        break;
      case 3: // Apply
        stack.push({ kind: "term" });
        stack.push({ kind: "term" });
        break;
      case 4: {
        // Constant
        const ty = reader.readConstantType(writer);
        reader.copyConstantValue(ty, writer);
        break;
      }
      case 6: // Error
        break;
      case 7: // Builtin
        writer.writeBits(reader.readBits(7), 7);
        break;
      case 8: // Constr (Plutus V3)
        reader.copyVlqNat(writer);
        stack.push({ kind: "termList" });
        break;
      case 9: // Case (Plutus V3)
        stack.push({ kind: "termList" });
        stack.push({ kind: "term" });
        break;
      default:
        throw new Error(`Unknown FLAT UPLC term tag: ${tag}`);
    }
  }
}

class FlatBitWriter {
  private buf: number[] = [];
  private currentByte = 0;
  private bitCount = 0;

  writeBit(bit: number): void {
    this.currentByte = (this.currentByte << 1) | (bit & 1);
    this.bitCount++;
    if (this.bitCount === 8) {
      this.buf.push(this.currentByte);
      this.currentByte = 0;
      this.bitCount = 0;
    }
  }

  writeBits(val: number, n: number): void {
    for (let i = n - 1; i >= 0; i--) {
      this.writeBit((val >>> i) & 1);
    }
  }

  writeFiller(): void {
    while (this.bitCount < 7) {
      this.writeBit(0);
    }
    this.writeBit(1);
  }

  writeFlatByteString(bytes: Uint8Array): void {
    this.writeFiller();
    for (let offset = 0; offset < bytes.length; offset += 255) {
      const end = Math.min(offset + 255, bytes.length);
      const chunkLen = end - offset;
      this.buf.push(chunkLen);
      for (let i = offset; i < end; i++) this.buf.push(bytes[i]!);
    }
    this.buf.push(0x00);
  }

  toUint8Array(): Uint8Array {
    if (this.bitCount !== 0) throw new Error("FLAT stream ended unaligned (missing filler)");
    return new Uint8Array(this.buf);
  }
}

/**
 * Apply zero or more PlutusData parameters to a compiled CIP-57 Plutus V3 script:
 * validates CBOR framing, UPLC version 1.1.0, FLAT term structure, final filler, and exact EOF,
 * producing `Apply(...Apply(term, Constant(Data, p_0))..., Constant(Data, p_{k-1}))`
 * matching `aiken blueprint apply` byte-for-byte!
 */
export function applyUplcParams(
  compiledCode: Uint8Array | HexString,
  params: readonly PlutusData[],
): AppliedScript {
  const cborBytes = typeof compiledCode === "string" ? hexToBytes(compiledCode) : compiledCode;
  const flatBytes = unwrapCborByteString(cborBytes);
  const reader = new FlatBitReader(flatBytes);
  const writer = new FlatBitWriter();

  // Verify exact canonical Plutus V3 UPLC version 1.1.0 directly on the first 3 bytes
  // (avoids unbounded VLQ parsing DoS on hostile 0x81... headers).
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
  reader.bitPos = 24;
  writer.writeBits(0x01, 8);
  writer.writeBits(0x01, 8);
  writer.writeBits(0x00, 8);

  // Prepend N `Apply` tags (0b0011) for left-associated application Apply(...Apply(term, p0)..., pN-1)
  for (let i = 0; i < params.length; i++) {
    writer.writeBits(0b0011, 4);
  }

  // Stream-transcode original term with re-aligned internal byte-string fillers
  copyFlatTerm(reader, writer);

  // Strictly verify trailing FLAT filler and exact EOF (no trailing bytes)
  reader.skipFiller();
  if ((reader.bitPos >>> 3) !== flatBytes.length) {
    throw new Error(
      `Trailing bytes in FLAT UPLC stream: consumed ${reader.bitPos >>> 3} of ${flatBytes.length}`,
    );
  }

  // Append each Constant(Data, cbor(param))
  for (const param of params) {
    const paramCbor = encodePlutusData(param);
    writer.writeBits(0b0100, 4); // Constant term tag (4)
    writer.writeBits(0b1_1000_0, 6); // Type list: [Data (8)]
    writer.writeFlatByteString(paramCbor);
  }

  // Final FLAT program filler
  writer.writeFiller();
  const appliedFlat = writer.toUint8Array();
  const wrapped = wrapCborByteString(appliedFlat);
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
