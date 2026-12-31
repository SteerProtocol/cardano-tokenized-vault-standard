// Iterative bounded CBOR pre-validator, hardware-wallet PlutusData canonicality guard,
// and lossless VKey witness attacher for `@cvs/tx`.
//
// `@laceio/cardano/core` handles Conway/Dijkstra ledger CBOR encoding & decoding, while this
// thin guard enforces CVS-3's pre-signing verifier invariants before untrusted bytes reach
// `@laceio/cardano`:
//   - Shared cumulative iterative `maxDepth` / `maxNodes` DoS bounds across body, witness, aux
//   - Zero trailing bytes (including inside `#6.24` inline datums and `script_ref`)
//   - Hardware-wallet canonical PlutusData CBOR (`assertCanonicalPlutusDataCbor`)
//   - Duplicate CBOR map key rejection across `transaction_body`, `transaction_output`,
//     output multiassets (`value`), `mint`, `withdrawals`, `witness_set`, and `auxiliary_data`
//   - Strict Conway `#6.258` `nonempty_set` / non-empty map rules, exact hash/credential lengths,
//     unsigned `uint64` validation & exact `bigint` slot extraction (`ttl`, `validityIntervalStart`),
//     Dijkstra key-14 credential-guard rejection, and deprecated Shelley cert rejection (tags 5/6)
//   - Lossless `attachVkeyWitnessesToConwayTx` preserving exact body + witness keys 1..7 wire bytes.

import {
  blake2b256Hex,
  bytesToHex,
  compareBytes,
  concatBytes,
  decodePlutusData,
  encodePlutusData,
  hexToBytes,
  type Hash32,
  type HexString,
} from "@cvs/core";
import { Serialization } from "@laceio/cardano/core";

export interface ConwayCborGuardOptions {
  /** Enforce strict hardware-wallet canonical CBOR rules (default: true). */
  readonly strictCanonical?: boolean;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

export interface VkeyWitnessInput {
  readonly vkeyHex: HexString;
  readonly signatureHex: HexString;
}

export const DEFAULT_MAX_DEPTH = 64;
export const DEFAULT_MAX_NODES = 100_000;
export const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const CHUNK_LIMIT = 64;

export function validateGuardLimits(options: ConwayCborGuardOptions): {
  readonly strictCanonical: boolean;
  readonly maxDepth: number;
  readonly maxNodes: number;
} {
  const strictCanonical = options.strictCanonical ?? true;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new Error(`Invalid maxDepth: ${String(maxDepth)} (expected positive integer)`);
  }
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    throw new Error(`Invalid maxNodes: ${String(maxNodes)} (expected positive integer)`);
  }
  return { strictCanonical, maxDepth, maxNodes };
}

interface CborHead {
  readonly major: number;
  readonly ai: number;
  readonly arg: bigint;
}

interface SharedNodeBudget {
  nodes: number;
  readonly maxNodes: number;
}

function consumeNode(budget: SharedNodeBudget, label = "CBOR input"): void {
  budget.nodes++;
  if (budget.nodes > budget.maxNodes) {
    throw new Error(`${label} exceeded maxNodes=${budget.maxNodes}`);
  }
}

class CborCursor {
  readonly bytes: Uint8Array;
  readonly strictCanonical: boolean;
  readonly maxDepth: number;
  readonly budget: SharedNodeBudget;
  offset = 0;

  constructor(
    bytes: Uint8Array,
    strictCanonical: boolean,
    maxDepth: number,
    budget: SharedNodeBudget,
  ) {
    this.bytes = bytes;
    this.strictCanonical = strictCanonical;
    this.maxDepth = maxDepth;
    this.budget = budget;
  }

  remaining(): number {
    return this.bytes.length - this.offset;
  }

  countNode(label?: string): void {
    consumeNode(this.budget, label);
  }

  peekByte(): number {
    if (this.offset >= this.bytes.length) {
      throw new Error(`Unexpected end of CBOR input at offset ${this.offset}`);
    }
    return this.bytes[this.offset]!;
  }

  readByte(): number {
    const b = this.peekByte();
    this.offset++;
    return b;
  }

  readSlice(len: number): Uint8Array {
    if (len < 0 || this.offset + len > this.bytes.length) {
      throw new Error(
        `Unexpected end of CBOR input: need ${len} bytes at offset ${this.offset}, remaining ${this.remaining()}`,
      );
    }
    const out = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return out;
  }

  readHead(enforceMinimal = this.strictCanonical): CborHead {
    this.countNode();
    const initial = this.readByte();
    const major = initial >>> 5;
    const ai = initial & 0x1f;
    if (ai < 24) return { major, ai, arg: BigInt(ai) };
    if (ai === 24) {
      const v = this.readByte();
      if (major === 7) {
        // RFC 8949 §3.3: simple values 0..31 MUST NOT use 1-byte form (0xf8 0x00..0x1f invalid)
        if (v < 32) {
          throw new Error(`Invalid CBOR simple value encoding: 0xf8 0x${v.toString(16)}`);
        }
        return { major, ai, arg: BigInt(v) };
      }
      if (enforceMinimal && v < 24) {
        throw new Error(`Non-minimal CBOR integer head: ai=24 for value ${v}`);
      }
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 25) {
      const b0 = this.readByte();
      const b1 = this.readByte();
      const v = (b0 << 8) | b1;
      if (major !== 7 && enforceMinimal && v < 256) {
        throw new Error(`Non-minimal CBOR integer head: ai=25 for value ${v}`);
      }
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 26) {
      const s = this.readSlice(4);
      const v = ((s[0]! << 24) >>> 0) + ((s[1]! << 16) | (s[2]! << 8) | s[3]!);
      if (major !== 7 && enforceMinimal && v < 65536) {
        throw new Error(`Non-minimal CBOR integer head: ai=26 for value ${v}`);
      }
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 27) {
      const s = this.readSlice(8);
      let v = 0n;
      for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(s[i]!);
      if (major !== 7 && enforceMinimal && v <= 0xffff_ffffn) {
        throw new Error(`Non-minimal CBOR integer head: ai=27 for value ${v.toString()}`);
      }
      return { major, ai, arg: v };
    }
    if (ai === 31) {
      if (major !== 2 && major !== 3 && major !== 4 && major !== 5) {
        throw new Error(`Indefinite length (ai=31) invalid for CBOR major type ${major}`);
      }
      return { major, ai, arg: 0n };
    }
    throw new Error(`Invalid CBOR additional info: ${ai}`);
  }

  readUInt64(label: string, enforceMinimal = this.strictCanonical): bigint {
    const h = this.readHead(enforceMinimal);
    if (h.major !== 0) {
      throw new Error(`Expected unsigned integer (major 0) for ${label}, got major ${h.major}`);
    }
    return h.arg;
  }

  readSafeUInt(label: string, enforceMinimal = this.strictCanonical): number {
    const v = this.readUInt64(label, enforceMinimal);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Unsigned integer exceeds MAX_SAFE_INTEGER for ${label}`);
    }
    return Number(v);
  }

  readMapLen(label: string, enforceMinimal = this.strictCanonical): number {
    const h = this.readHead(enforceMinimal);
    if (h.major !== 5) {
      throw new Error(`Expected CBOR map for ${label}, got major ${h.major}`);
    }
    if (h.ai === 31) {
      if (this.strictCanonical) {
        throw new Error(`Indefinite-length CBOR map forbidden for ${label} in canonical mode`);
      }
      return -1;
    }
    if (h.arg > BigInt(this.remaining())) {
      throw new Error(`CBOR map length ${h.arg.toString()} exceeds remaining input for ${label}`);
    }
    return Number(h.arg);
  }

  readExactBytes(expectedLen: number, label: string, enforceMinimal = this.strictCanonical): Uint8Array {
    const h = this.readHead(enforceMinimal);
    if (h.major !== 2) {
      throw new Error(`Expected CBOR byte string for ${label}, got major ${h.major}`);
    }
    if (h.ai === 31) {
      throw new Error(`Indefinite-length CBOR byte string forbidden for ${label}`);
    }
    if (h.arg !== BigInt(expectedLen)) {
      throw new Error(`Invalid byte length for ${label}: expected ${expectedLen}, got ${h.arg.toString()}`);
    }
    return this.readSlice(expectedLen);
  }

  readDefiniteBytes(label: string, maxLen?: number, enforceMinimal = this.strictCanonical): Uint8Array {
    const h = this.readHead(enforceMinimal);
    if (h.major !== 2) {
      throw new Error(`Expected CBOR byte string for ${label}, got major ${h.major}`);
    }
    if (h.ai === 31) {
      throw new Error(`Indefinite-length CBOR byte string forbidden for ${label}`);
    }
    if (maxLen !== undefined && h.arg > BigInt(maxLen)) {
      throw new Error(`CBOR byte string exceeds maxLen=${maxLen} for ${label}: ${h.arg.toString()}`);
    }
    if (h.arg > BigInt(this.remaining())) {
      throw new Error(`CBOR byte string length ${h.arg.toString()} exceeds remaining input for ${label}`);
    }
    return this.readSlice(Number(h.arg));
  }

  readSetOrArrayHeader(opts: {
    readonly label: string;
    readonly requireSetTag: boolean;
    readonly allowSetTag: boolean;
    readonly enforceMinimal?: boolean;
    readonly forbidIndefinite?: boolean;
  }): number {
    const enforceMin = opts.enforceMinimal ?? this.strictCanonical;
    const forbidIndef = opts.forbidIndefinite ?? this.strictCanonical;
    let sawTag258 = false;
    if ((this.peekByte() >>> 5) === 6) {
      const th = this.readHead(enforceMin);
      if (th.arg !== 258n || !opts.allowSetTag) {
        throw new Error(`Unexpected CBOR tag #6.${th.arg.toString()} for ${opts.label}`);
      }
      sawTag258 = true;
    }
    if (opts.requireSetTag && !sawTag258) {
      throw new Error(`Missing Conway #6.258 set tag for ${opts.label} in strict canonical mode`);
    }
    const ah = this.readHead(enforceMin);
    if (ah.major !== 4) {
      throw new Error(`Expected CBOR array for ${opts.label}, got major ${ah.major}`);
    }
    if (ah.ai === 31) {
      if (forbidIndef) {
        throw new Error(`Indefinite-length CBOR array forbidden for ${opts.label} in canonical mode`);
      }
      return -1;
    }
    if (ah.arg > BigInt(this.remaining())) {
      throw new Error(`CBOR array length ${ah.arg.toString()} exceeds remaining input for ${opts.label}`);
    }
    return Number(ah.arg);
  }
}

/**
 * Iterative bounded CBOR item scanner using the cursor's shared `budget` and `maxDepth`.
 * Enforces even key/value parity on indefinite maps (`bf .. ff`), valid major-7 heads,
 * and (unless `allowIndefinite` is true) forbids indefinite containers/strings under `strictCanonical`.
 */
function scanItemRaw(cursor: CborCursor, allowIndefinite = false): Uint8Array {
  const start = cursor.offset;
  type Frame =
    | { readonly kind: "arr"; remaining: number }
    | { readonly kind: "map"; remaining: number; expectingValue: boolean }
    | { readonly kind: "tag"; remaining: number };
  const frames: Frame[] = [];

  const pushFrame = (frame: Frame) => {
    frames.push(frame);
    if (frames.length > cursor.maxDepth) {
      throw new Error(`CBOR input exceeded maxDepth=${cursor.maxDepth}`);
    }
  };

  const finishItem = (): boolean => {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "tag") {
        frames.pop();
        continue;
      }
      if (top.kind === "map" && top.remaining === -1) {
        top.expectingValue = !top.expectingValue;
        return false;
      }
      if (top.remaining > 0) {
        top.remaining--;
        if (top.remaining === 0) {
          frames.pop();
          continue;
        }
      }
      return false;
    }
    return true;
  };

  while (true) {
    if (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.remaining === -1 && cursor.peekByte() === 0xff) {
        if (top.kind === "map" && top.expectingValue) {
          throw new Error("Odd number of elements in indefinite-length CBOR map");
        }
        cursor.readByte();
        frames.pop();
        if (finishItem()) break;
        continue;
      }
    }

    const h = cursor.readHead(cursor.strictCanonical);

    if (h.major === 0 || h.major === 1) {
      if (finishItem()) break;
    } else if (h.major === 2 || h.major === 3) {
      if (h.ai === 31) {
        if (cursor.strictCanonical && !allowIndefinite) {
          throw new Error(
            `Indefinite-length CBOR ${h.major === 2 ? "byte" : "text"} string forbidden in canonical mode`,
          );
        }
        while (cursor.peekByte() !== 0xff) {
          const ch = cursor.readHead(cursor.strictCanonical);
          if (ch.major !== h.major || ch.ai === 31) {
            throw new Error("Invalid chunk in indefinite CBOR string");
          }
          if (ch.arg > BigInt(cursor.remaining())) {
            throw new Error("Unexpected end of indefinite CBOR string chunk");
          }
          cursor.readSlice(Number(ch.arg));
        }
        cursor.readByte();
      } else {
        if (h.arg > BigInt(cursor.remaining())) {
          throw new Error("Unexpected end of CBOR string");
        }
        cursor.readSlice(Number(h.arg));
      }
      if (finishItem()) break;
    } else if (h.major === 4) {
      if (h.ai === 31) {
        if (cursor.strictCanonical && !allowIndefinite) {
          throw new Error("Indefinite-length CBOR array forbidden in canonical mode");
        }
        pushFrame({ kind: "arr", remaining: -1 });
      } else if (h.arg === 0n) {
        if (finishItem()) break;
      } else {
        if (h.arg > BigInt(cursor.remaining())) {
          throw new Error("CBOR array length exceeds remaining input");
        }
        pushFrame({ kind: "arr", remaining: Number(h.arg) });
      }
    } else if (h.major === 5) {
      if (h.ai === 31) {
        if (cursor.strictCanonical && !allowIndefinite) {
          throw new Error("Indefinite-length CBOR map forbidden in canonical mode");
        }
        pushFrame({ kind: "map", remaining: -1, expectingValue: false });
      } else if (h.arg === 0n) {
        if (finishItem()) break;
      } else {
        if (h.arg > BigInt(cursor.remaining())) {
          throw new Error("CBOR map length exceeds remaining input");
        }
        pushFrame({ kind: "map", remaining: Number(h.arg) * 2, expectingValue: false });
      }
    } else if (h.major === 6) {
      pushFrame({ kind: "tag", remaining: 1 });
    } else if (h.major === 7) {
      if (h.ai === 20 || h.ai === 21 || h.ai === 22 || h.ai === 23 || (h.ai >= 24 && h.ai <= 27)) {
        if (finishItem()) break;
      } else {
        throw new Error(`Unsupported CBOR major 7 additional info: ${h.ai}`);
      }
    } else {
      throw new Error(`Unsupported CBOR major type: ${h.major}`);
    }
  }

  return cursor.bytes.subarray(start, cursor.offset);
}

// ----------------------------------------------------------------------------
// Hardware-Wallet Canonical PlutusData CBOR Validator
// ----------------------------------------------------------------------------

type PdCheckFrame =
  | { readonly kind: "list"; remaining: number; count: number }
  | {
      readonly kind: "map";
      remainingPairs: number;
      expectingValue: boolean;
      keyStart: number;
      readonly seenKeys: Set<string>;
    };

function assertCanonicalPlutusDataCborWithBudget(
  bytes: Uint8Array,
  maxDepth: number,
  budget: SharedNodeBudget,
): void {
  if (bytes.length === 0) throw new Error("Empty PlutusData CBOR");

  const cursor = new CborCursor(bytes, true, maxDepth, budget);
  const frames: PdCheckFrame[] = [];

  const pushFrame = (frame: PdCheckFrame) => {
    frames.push(frame);
    if (frames.length > maxDepth) {
      throw new Error(`Canonical PlutusData CBOR exceeded maxDepth=${maxDepth}`);
    }
  };

  const readBoundedBytesStrict = (): Uint8Array => {
    const h = cursor.readHead(true);
    if (h.major !== 2) {
      throw new Error(`Expected PlutusData byte string (major 2), got major ${h.major}`);
    }
    if (h.ai !== 31) {
      if (h.arg > BigInt(CHUNK_LIMIT)) {
        throw new Error(`Definite PlutusData byte string exceeds 64 bytes: ${h.arg.toString()}`);
      }
      if (h.arg > BigInt(cursor.remaining())) {
        throw new Error("Unexpected end of PlutusData byte string");
      }
      return cursor.readSlice(Number(h.arg));
    }
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (cursor.peekByte() !== 0xff) {
      const ch = cursor.readHead(true);
      if (ch.major !== 2 || ch.ai === 31) {
        throw new Error("Invalid chunk in indefinite PlutusData byte string");
      }
      if (ch.arg === 0n) {
        throw new Error("Empty chunk forbidden in indefinite PlutusData byte string");
      }
      if (ch.arg > BigInt(CHUNK_LIMIT)) {
        throw new Error(`PlutusData byte chunk exceeds 64 bytes: ${ch.arg.toString()}`);
      }
      if (ch.arg > BigInt(cursor.remaining())) {
        throw new Error("Unexpected end of PlutusData byte chunk");
      }
      const len = Number(ch.arg);
      chunks.push(cursor.readSlice(len));
      totalLen += len;
    }
    cursor.readByte();
    if (chunks.length === 0) {
      throw new Error("Empty indefinite PlutusData byte string (5f ff) forbidden");
    }
    if (totalLen <= CHUNK_LIMIT) {
      throw new Error(`Indefinite PlutusData byte string must exceed 64 bytes (got ${totalLen})`);
    }
    for (let i = 0; i < chunks.length - 1; i++) {
      if (chunks[i]!.length !== CHUNK_LIMIT) {
        throw new Error(
          `Non-canonical leading chunk length ${chunks[i]!.length} in indefinite PlutusData byte string (expected 64)`,
        );
      }
    }
    return concatBytes(chunks);
  };

  const finishItem = (): boolean => {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "list") {
        top.count++;
        if (top.remaining > 0) {
          top.remaining--;
          if (top.remaining === 0) {
            frames.pop();
            continue;
          }
        }
        return false;
      }
      if (!top.expectingValue) {
        const keySlice = bytes.subarray(top.keyStart, cursor.offset);
        const remainingNodes = Math.max(1, budget.maxNodes - budget.nodes);
        const canonicalKeyHex = bytesToHex(
          encodePlutusData(decodePlutusData(keySlice, { maxDepth, maxNodes: remainingNodes }), {
            maxDepth,
            maxNodes: remainingNodes,
          }),
        );
        if (top.seenKeys.has(canonicalKeyHex)) {
          throw new Error(`Duplicate key in PlutusData CBOR map (${canonicalKeyHex})`);
        }
        top.seenKeys.add(canonicalKeyHex);
        top.expectingValue = true;
        return false;
      }
      top.expectingValue = false;
      if (top.remainingPairs > 0) {
        top.remainingPairs--;
        if (top.remainingPairs === 0) {
          frames.pop();
          continue;
        }
      }
      return false;
    }
    return true;
  };

  while (true) {
    if (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "list" && top.remaining === -1 && cursor.peekByte() === 0xff) {
        if (top.count === 0) {
          throw new Error("Empty indefinite PlutusData list (9f ff) forbidden");
        }
        cursor.readByte();
        frames.pop();
        if (finishItem()) break;
        continue;
      }
      if (top.kind === "map" && !top.expectingValue) {
        top.keyStart = cursor.offset;
      }
    }

    const h = cursor.readHead(true);

    if (h.major === 0 || h.major === 1) {
      if (finishItem()) break;
    } else if (h.major === 2) {
      if (h.ai === 31) {
        cursor.offset--;
        budget.nodes--;
        readBoundedBytesStrict();
      } else {
        if (h.arg > BigInt(CHUNK_LIMIT)) {
          throw new Error(`Definite PlutusData byte string exceeds 64 bytes: ${h.arg.toString()}`);
        }
        if (h.arg > BigInt(cursor.remaining())) {
          throw new Error("Unexpected end of PlutusData byte string");
        }
        cursor.readSlice(Number(h.arg));
      }
      if (finishItem()) break;
    } else if (h.major === 4) {
      if (h.ai === 31) {
        pushFrame({ kind: "list", remaining: -1, count: 0 });
      } else if (h.arg === 0n) {
        if (finishItem()) break;
      } else {
        if (h.arg > BigInt(cursor.remaining())) {
          throw new Error("PlutusData list length exceeds remaining input");
        }
        pushFrame({ kind: "list", remaining: Number(h.arg), count: 0 });
      }
    } else if (h.major === 5) {
      if (h.ai === 31) {
        throw new Error("Indefinite PlutusData CBOR map (bf..ff) forbidden in canonical mode");
      }
      if (h.arg === 0n) {
        if (finishItem()) break;
      } else {
        if (h.arg > BigInt(cursor.remaining())) {
          throw new Error("PlutusData map length exceeds remaining input");
        }
        pushFrame({
          kind: "map",
          remainingPairs: Number(h.arg),
          expectingValue: false,
          keyStart: cursor.offset,
          seenKeys: new Set<string>(),
        });
      }
    } else if (h.major === 6) {
      if (h.arg === 2n || h.arg === 3n) {
        const magBytes = readBoundedBytesStrict();
        if (magBytes.length === 0) {
          throw new Error(`Empty PlutusData #6.${h.arg.toString()} bignum`);
        }
        if (magBytes[0] === 0) {
          throw new Error(`Non-canonical leading zero byte in PlutusData #6.${h.arg.toString()} bignum`);
        }
        let mag = 0n;
        for (const b of magBytes) mag = (mag << 8n) | BigInt(b);
        if (mag <= MAX_UINT64) {
          throw new Error(`Non-minimal PlutusData bignum #6.${h.arg.toString()} fits in 64-bit CBOR integer`);
        }
        if (finishItem()) break;
      } else if (
        (h.arg >= 121n && h.arg <= 127n) ||
        (h.arg >= 1280n && h.arg <= 1400n) ||
        h.arg === 102n
      ) {
        if (h.arg === 102n) {
          const outer = cursor.readHead(true);
          if (outer.major !== 4 || outer.ai === 31 || outer.arg !== 2n) {
            throw new Error("Expected 2-element array for #6.102 Constr");
          }
          const tagH = cursor.readHead(true);
          if (tagH.major !== 0) throw new Error("Expected unsigned Constr tag in #6.102");
          if (tagH.arg < 128n) {
            throw new Error(`Non-canonical #6.102 Constr encoding for tag ${tagH.arg.toString()} (< 128)`);
          }
          if (tagH.arg > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error(`PlutusData #6.102 Constr tag exceeds MAX_SAFE_INTEGER: ${tagH.arg.toString()}`);
          }
        }
        const fh = cursor.readHead(true);
        if (fh.major !== 4) {
          throw new Error(`Expected PlutusData Constr fields array, got major ${fh.major}`);
        }
        if (fh.ai === 31) {
          pushFrame({ kind: "list", remaining: -1, count: 0 });
        } else if (fh.arg === 0n) {
          if (finishItem()) break;
        } else {
          if (fh.arg > BigInt(cursor.remaining())) {
            throw new Error("PlutusData Constr fields length exceeds remaining input");
          }
          pushFrame({ kind: "list", remaining: Number(fh.arg), count: 0 });
        }
      } else {
        throw new Error(`Unsupported PlutusData CBOR tag #6.${h.arg.toString()}`);
      }
    } else {
      throw new Error(`Unsupported PlutusData CBOR major type: ${h.major}`);
    }
  }

  if (cursor.offset !== bytes.length) {
    throw new Error(`Trailing bytes in PlutusData CBOR: consumed ${cursor.offset} of ${bytes.length}`);
  }
}

/**
 * Hardware-wallet strict canonicality validator for PlutusData CBOR:
 * - Minimal CBOR integer/length heads
 * - Canonical Constr tags: 0..6 -> #6.121..127, 7..127 -> #6.1280..1400, #6.102 REJECTED for t < 128
 * - Canonical #6.2 / #6.3 bignums: no leading zero byte and magnitude strictly outside [-2^64, 2^64-1]
 * - Bounded byte strings: <= 64B definite, or indefinite of 64B leading chunks + 1..64B final chunk (>64B total)
 * - No empty indefinite arrays/Constr lists, no indefinite maps, no semantic duplicate map keys
 * - Zero trailing bytes
 */
export function assertCanonicalPlutusDataCbor(
  bytes: Uint8Array,
  options: ConwayCborGuardOptions = {},
): void {
  const { maxDepth, maxNodes } = validateGuardLimits(options);
  assertCanonicalPlutusDataCborWithBudget(bytes, maxDepth, { nodes: 0, maxNodes });
}

// ----------------------------------------------------------------------------
// Conway Transaction Body & Full Transaction Envelope Pre-Validator
// ----------------------------------------------------------------------------

function readSignedInt64Mint(cursor: CborCursor): bigint {
  const h = cursor.readHead(cursor.strictCanonical);
  let val: bigint;
  if (h.major === 0) val = h.arg;
  else if (h.major === 1) val = -1n - h.arg;
  else throw new Error(`Expected integer in body.mint, got major ${h.major}`);
  if (val === 0n || val < MIN_INT64 || val > MAX_INT64) {
    throw new Error(`Mint quantity ${val.toString()} outside Conway nonZeroInt64 bounds`);
  }
  return val;
}

function validateTxInputTuple(cursor: CborCursor, label: string): void {
  const h = cursor.readHead(cursor.strictCanonical);
  if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
    throw new Error(`Expected 2-element array [txId, index] for ${label}`);
  }
  cursor.readExactBytes(32, `${label}.txId`);
  cursor.readSafeUInt(`${label}.index`);
}

function validateOutputValueEnvelope(cursor: CborCursor, label: string): void {
  const firstMajor = cursor.peekByte() >>> 5;
  if (firstMajor === 0) {
    cursor.readUInt64(`${label}.coin`);
    return;
  }
  if (firstMajor !== 4) {
    throw new Error(`Expected unsigned coin or [coin, multiasset] for ${label}, got major ${firstMajor}`);
  }
  const vh = cursor.readHead(cursor.strictCanonical);
  if (vh.ai === 31 || vh.arg !== 2n) {
    throw new Error(`Expected 2-element [coin, multiasset] array for ${label}`);
  }
  cursor.readUInt64(`${label}.coin`);
  const polLen = cursor.readMapLen(`${label}.multiasset`);
  const seenPols = new Set<string>();
  let polCount = 0;
  const readPol = () => {
    polCount++;
    const pol = bytesToHex(cursor.readExactBytes(28, `${label}.policy`));
    if (seenPols.has(pol)) {
      throw new Error(`Duplicate policy ${pol} in ${label}.multiasset`);
    }
    seenPols.add(pol);
    const tokLen = cursor.readMapLen(`${label}.multiasset.tokens`);
    const seenNames = new Set<string>();
    let tokCount = 0;
    const readTok = () => {
      tokCount++;
      const nameHex = bytesToHex(cursor.readDefiniteBytes(`${label}.assetName`, 32));
      if (seenNames.has(nameHex)) {
        throw new Error(`Duplicate asset name ${nameHex} for policy ${pol} in ${label}.multiasset`);
      }
      seenNames.add(nameHex);
      const qty = cursor.readUInt64(`${label}.assetQty`);
      if (qty === 0n) {
        throw new Error(`Zero asset quantity forbidden in ${label}.multiasset`);
      }
    };
    if (tokLen === -1) {
      while (cursor.peekByte() !== 0xff) readTok();
      cursor.readByte();
    } else {
      for (let i = 0; i < tokLen; i++) readTok();
    }
    if (tokCount === 0) {
      throw new Error(`Empty token map for policy ${pol} forbidden in ${label}.multiasset`);
    }
  };
  if (polLen === -1) {
    while (cursor.peekByte() !== 0xff) readPol();
    cursor.readByte();
  } else {
    for (let i = 0; i < polLen; i++) readPol();
  }
  if (polCount === 0) {
    throw new Error(`Empty multiasset map forbidden in ${label}`);
  }
}

function validateScriptRefEnvelope(cursor: CborCursor): void {
  const th = cursor.readHead(cursor.strictCanonical);
  if (th.major !== 6 || th.arg !== 24n) {
    throw new Error("Expected #6.24 tag for output script_ref");
  }
  const innerBytes = cursor.readDefiniteBytes("output.script_ref");
  const inner = new CborCursor(innerBytes, cursor.strictCanonical, cursor.maxDepth, cursor.budget);
  const ah = inner.readHead(cursor.strictCanonical);
  if (ah.major !== 4 || ah.ai === 31 || ah.arg !== 2n) {
    throw new Error("Expected 2-element [version, script] array inside output script_ref");
  }
  const ver = inner.readSafeUInt("script_ref.version");
  if (ver !== 0 && ver !== 1 && ver !== 2 && ver !== 3) {
    throw new Error(`Unsupported script_ref version: ${ver}`);
  }
  if (ver === 0) {
    scanItemRaw(inner);
  } else {
    inner.readDefiniteBytes(`script_ref.plutus_v${ver}`);
  }
  if (inner.offset !== innerBytes.length) {
    throw new Error(
      `Trailing bytes inside output script_ref: consumed ${inner.offset} of ${innerBytes.length}`,
    );
  }
}

function validateOutputEnvelope(cursor: CborCursor, label = "transaction_output"): void {
  const firstMajor = cursor.peekByte() >>> 5;
  if (firstMajor === 4) {
    // Shelley output: [address, value] | [address, value, datum_hash]
    const ah = cursor.readHead(cursor.strictCanonical);
    if (ah.ai === 31) {
      throw new Error(`Indefinite-length Shelley ${label} array forbidden`);
    }
    if (ah.arg !== 2n && ah.arg !== 3n) {
      throw new Error(`Invalid Shelley ${label} length: expected 2 or 3, got ${ah.arg.toString()}`);
    }
    cursor.readDefiniteBytes(`${label}.address`);
    validateOutputValueEnvelope(cursor, `${label}.value`);
    if (ah.arg === 3n) {
      cursor.readExactBytes(32, `${label}.datum_hash`);
    }
    return;
  }
  if (firstMajor !== 5) {
    throw new Error(`Invalid ${label} major type: ${firstMajor}`);
  }
  const mLen = cursor.readMapLen(label);
  const seenKeys = new Set<number>();
  const readEntry = () => {
    const k = cursor.readSafeUInt(`${label}_key`);
    if (k > 3) {
      throw new Error(`Invalid ${label} map key: ${k} (expected 0..3)`);
    }
    if (seenKeys.has(k)) throw new Error(`Duplicate CBOR map key ${k} in ${label}`);
    seenKeys.add(k);
    if (k === 0) {
      cursor.readDefiniteBytes(`${label}.address`);
    } else if (k === 1) {
      validateOutputValueEnvelope(cursor, `${label}.value`);
    } else if (k === 2) {
      // datum_option: [0, hash32] | [1, #6.24(bstr)]
      const dh = cursor.readHead(cursor.strictCanonical);
      if (dh.major !== 4 || dh.ai === 31 || dh.arg !== 2n) {
        throw new Error("Invalid datum_option array");
      }
      const kind = cursor.readSafeUInt("datum_option_kind");
      if (kind === 0) {
        cursor.readExactBytes(32, "datum_hash");
      } else if (kind === 1) {
        const th = cursor.readHead(cursor.strictCanonical);
        if (th.major !== 6 || th.arg !== 24n) {
          throw new Error("Expected #6.24 tag for inline datum");
        }
        const datumBytes = cursor.readDefiniteBytes("inline_datum");
        if (cursor.strictCanonical) {
          assertCanonicalPlutusDataCborWithBudget(datumBytes, cursor.maxDepth, cursor.budget);
        } else {
          const inner = new CborCursor(datumBytes, false, cursor.maxDepth, cursor.budget);
          scanItemRaw(inner, true);
          if (inner.offset !== datumBytes.length) {
            throw new Error(
              `Trailing bytes inside inline datum: consumed ${inner.offset} of ${datumBytes.length}`,
            );
          }
          decodePlutusData(datumBytes, { maxDepth: cursor.maxDepth, maxNodes: cursor.budget.maxNodes });
        }
      } else {
        throw new Error(`Invalid datum_option kind: ${kind}`);
      }
    } else if (k === 3) {
      validateScriptRefEnvelope(cursor);
    }
  };
  if (mLen === -1) {
    while (cursor.peekByte() !== 0xff) readEntry();
    cursor.readByte();
  } else {
    for (let i = 0; i < mLen; i++) readEntry();
  }
  if (!seenKeys.has(0) || !seenKeys.has(1)) {
    throw new Error(`Post-Alonzo ${label} missing required key 0 (address) or key 1 (value)`);
  }
}

function validateUniqueSetItems(
  cursor: CborCursor,
  opts: {
    readonly label: string;
    readonly dupError: string;
    readonly requireSetTag: boolean;
    readonly allowSetTag: boolean;
    readonly requireNonEmpty: boolean;
    readonly allowIndefiniteItem?: boolean;
    readonly perItem?: (raw: Uint8Array) => void;
    readonly validateItem?: () => void;
  },
): number {
  const len = cursor.readSetOrArrayHeader({
    label: opts.label,
    requireSetTag: opts.requireSetTag,
    allowSetTag: opts.allowSetTag,
  });
  const seen = new Set<string>();
  let count = 0;
  const readOne = () => {
    count++;
    const itemStart = cursor.offset;
    if (opts.validateItem) {
      opts.validateItem();
    } else {
      scanItemRaw(cursor, opts.allowIndefiniteItem ?? false);
    }
    const raw = cursor.bytes.subarray(itemStart, cursor.offset);
    const h = blake2b256Hex(raw);
    if (seen.has(h)) throw new Error(opts.dupError);
    seen.add(h);
    opts.perItem?.(raw);
  };
  if (len === -1) {
    while (cursor.peekByte() !== 0xff) readOne();
    cursor.readByte();
  } else {
    for (let i = 0; i < len; i++) readOne();
  }
  if (opts.requireNonEmpty && count === 0) {
    throw new Error(`Conway nonempty_set ${opts.label} must not be empty when present`);
  }
  return count;
}

function validateMetadataMapEnvelope(cursor: CborCursor, label: string): void {
  const mLen = cursor.readMapLen(label);
  const seenLabels = new Set<bigint>();
  const readOne = () => {
    const k = cursor.readUInt64(`${label}.label`);
    if (seenLabels.has(k)) {
      throw new Error(`Duplicate metadata label ${k.toString()} in ${label}`);
    }
    seenLabels.add(k);
    scanItemRaw(cursor);
  };
  if (mLen === -1) {
    while (cursor.peekByte() !== 0xff) readOne();
    cursor.readByte();
  } else {
    for (let i = 0; i < mLen; i++) readOne();
  }
}

function validateAuxiliaryDataEnvelope(
  cursor: CborCursor,
): { readonly rawAuxBytes: Uint8Array; readonly auxFormat: "shelley" | "shelley-ma" | "conway-259" } {
  const start = cursor.offset;
  const firstMajor = cursor.peekByte() >>> 5;
  if (firstMajor === 5) {
    validateMetadataMapEnvelope(cursor, "auxiliary_data");
    return { rawAuxBytes: cursor.bytes.subarray(start, cursor.offset), auxFormat: "shelley" };
  }
  if (firstMajor === 4) {
    const ah = cursor.readHead(cursor.strictCanonical);
    if (ah.ai === 31 || ah.arg !== 2n) {
      throw new Error("Shelley-MA auxiliary_data must be a 2-element array [metadata, native_scripts]");
    }
    validateMetadataMapEnvelope(cursor, "auxiliary_data.metadata");
    const sh = cursor.readHead(cursor.strictCanonical);
    if (sh.major !== 4) {
      throw new Error("Expected array for Shelley-MA auxiliary native_scripts");
    }
    if (sh.ai === 31) {
      if (cursor.strictCanonical) {
        throw new Error("Indefinite-length CBOR array forbidden for auxiliary scripts in canonical mode");
      }
      while (cursor.peekByte() !== 0xff) scanItemRaw(cursor);
      cursor.readByte();
    } else {
      if (sh.arg > BigInt(cursor.remaining())) {
        throw new Error("Shelley-MA auxiliary scripts length exceeds remaining input");
      }
      for (let i = 0; i < Number(sh.arg); i++) scanItemRaw(cursor);
    }
    return { rawAuxBytes: cursor.bytes.subarray(start, cursor.offset), auxFormat: "shelley-ma" };
  }
  if (firstMajor === 6) {
    const th = cursor.readHead(cursor.strictCanonical);
    if (th.arg !== 259n) {
      throw new Error(`Unsupported auxiliary_data CBOR tag #6.${th.arg.toString()} (expected #6.259)`);
    }
    const mLen = cursor.readMapLen("auxiliary_data_259");
    const seenKeys = new Set<number>();
    const readEntry = () => {
      const k = cursor.readSafeUInt("auxiliary_data_259_key");
      if (k > 4) {
        throw new Error(`Invalid Conway #6.259 auxiliary_data map key: ${k} (expected 0..4)`);
      }
      if (seenKeys.has(k)) {
        throw new Error(`Duplicate Conway #6.259 auxiliary_data map key: ${k}`);
      }
      seenKeys.add(k);
      if (k === 0) {
        validateMetadataMapEnvelope(cursor, "auxiliary_data_259.metadata");
      } else {
        const sh = cursor.readHead(cursor.strictCanonical);
        if (sh.major !== 4) {
          throw new Error(`Expected array for auxiliary_data_259 key ${k}`);
        }
        if (sh.ai === 31) {
          if (cursor.strictCanonical) {
            throw new Error("Indefinite-length CBOR array forbidden for auxiliary scripts in canonical mode");
          }
          while (cursor.peekByte() !== 0xff) scanItemRaw(cursor);
          cursor.readByte();
        } else {
          if (sh.arg > BigInt(cursor.remaining())) {
            throw new Error(`auxiliary_data_259 key ${k} array length exceeds remaining input`);
          }
          for (let i = 0; i < Number(sh.arg); i++) scanItemRaw(cursor);
        }
      }
    };
    if (mLen === -1) {
      while (cursor.peekByte() !== 0xff) readEntry();
      cursor.readByte();
    } else {
      for (let i = 0; i < mLen; i++) readEntry();
    }
    return { rawAuxBytes: cursor.bytes.subarray(start, cursor.offset), auxFormat: "conway-259" };
  }
  throw new Error(`Invalid auxiliary_data CBOR major type: ${firstMajor}`);
}

export interface ValidatedConwayTxBodyMeta {
  readonly ttl: bigint | null;
  readonly validityIntervalStart: bigint | null;
}

function validateConwayTxBodyEnvelopeWithCursor(cursor: CborCursor): ValidatedConwayTxBodyMeta {
  const strictCanonical = cursor.strictCanonical;
  const mapLen = cursor.readMapLen("transaction_body");
  const seenKeys = new Set<number>();
  let ttl: bigint | null = null;
  let validityIntervalStart: bigint | null = null;

  const readEntry = () => {
    const key = cursor.readSafeUInt("transaction_body_key");
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate CBOR map key detected in transaction_body (key ${key})`);
    }
    seenKeys.add(key);

    if (key === 6 || key === 10 || key === 12 || key > 22) {
      throw new Error(`Deprecated or invalid transaction_body key: ${key}`);
    }

    switch (key) {
      case 0:
        validateUniqueSetItems(cursor, {
          label: "body.inputs",
          dupError: "Duplicate input in body.inputs",
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          validateItem: () => validateTxInputTuple(cursor, "body.inputs"),
        });
        break;
      case 1: {
        const outH = cursor.readHead(strictCanonical);
        if (outH.major !== 4) throw new Error(`Expected array for body.outputs, got major ${outH.major}`);
        if (outH.ai === 31) {
          if (strictCanonical) {
            throw new Error("Indefinite-length CBOR array forbidden for body.outputs in canonical mode");
          }
          while (cursor.peekByte() !== 0xff) validateOutputEnvelope(cursor, "body.output");
          cursor.readByte();
        } else {
          if (outH.arg > BigInt(cursor.remaining())) {
            throw new Error("body.outputs length exceeds remaining input");
          }
          for (let i = 0; i < Number(outH.arg); i++) validateOutputEnvelope(cursor, "body.output");
        }
        break;
      }
      case 2:
        cursor.readUInt64("body.fee");
        break;
      case 3:
        ttl = cursor.readUInt64("body.ttl");
        break;
      case 4:
        validateUniqueSetItems(cursor, {
          label: "body.certificates",
          dupError: "Duplicate certificate in body.certificates",
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          perItem: (raw) => {
            // Reject deprecated Shelley certificates: tag 5 (GenesisKeyDelegation) & tag 6 (MIR)
            const c = new CborCursor(raw, strictCanonical, cursor.maxDepth, cursor.budget);
            const ah = c.readHead(strictCanonical);
            if (ah.major !== 4 || ah.ai === 31 || ah.arg < 2n) {
              throw new Error("Invalid certificate CBOR array");
            }
            const tag = c.readSafeUInt("certificate.tag");
            if (tag === 5 || tag === 6) {
              throw new Error(`Deprecated Shelley certificate tag ${tag} forbidden in Conway`);
            }
          },
        });
        break;
      case 5: {
        // Conway withdrawals: { + reward_account(29B) => coin(uint64) }
        const wdLen = cursor.readMapLen("body.withdrawals");
        const seenAccts = new Set<string>();
        let wdCount = 0;
        const readWd = () => {
          wdCount++;
          const acctBytes = cursor.readExactBytes(29, "body.withdrawals.reward_account");
          const acctHex = bytesToHex(acctBytes);
          if (seenAccts.has(acctHex)) {
            throw new Error(`Duplicate withdrawal reward account in body.withdrawals (${acctHex})`);
          }
          seenAccts.add(acctHex);
          cursor.readUInt64("body.withdrawals.coin");
        };
        if (wdLen === -1) {
          while (cursor.peekByte() !== 0xff) readWd();
          cursor.readByte();
        } else {
          for (let i = 0; i < wdLen; i++) readWd();
        }
        if (wdCount === 0) {
          throw new Error("body.withdrawals map must not be empty when present");
        }
        break;
      }
      case 7:
        cursor.readExactBytes(32, "body.auxiliary_data_hash");
        break;
      case 8:
        validityIntervalStart = cursor.readUInt64("body.validity_interval_start");
        break;
      case 9: {
        // Conway mint: { + policy_id => { + asset_name => nonZeroInt64 } }
        const polLen = cursor.readMapLen("body.mint");
        const seenPols = new Set<string>();
        let polCount = 0;
        const readPol = () => {
          polCount++;
          const pol = bytesToHex(cursor.readExactBytes(28, "mint.policy"));
          if (seenPols.has(pol)) throw new Error(`Duplicate policy ${pol} in body.mint`);
          seenPols.add(pol);
          const tokLen = cursor.readMapLen("body.mint.tokens");
          const seenNames = new Set<string>();
          let tokCount = 0;
          const readTok = () => {
            tokCount++;
            const nameHex = bytesToHex(cursor.readDefiniteBytes("mint.assetName", 32));
            if (seenNames.has(nameHex)) {
              throw new Error(`Duplicate asset name ${nameHex} in body.mint`);
            }
            seenNames.add(nameHex);
            readSignedInt64Mint(cursor);
          };
          if (tokLen === -1) {
            while (cursor.peekByte() !== 0xff) readTok();
            cursor.readByte();
          } else {
            for (let i = 0; i < tokLen; i++) readTok();
          }
          if (tokCount === 0) {
            throw new Error(`Empty token map for policy ${pol} forbidden in body.mint`);
          }
        };
        if (polLen === -1) {
          while (cursor.peekByte() !== 0xff) readPol();
          cursor.readByte();
        } else {
          for (let i = 0; i < polLen; i++) readPol();
        }
        if (polCount === 0) {
          throw new Error("body.mint map must not be empty when present");
        }
        break;
      }
      case 11:
        cursor.readExactBytes(32, "body.script_data_hash");
        break;
      case 13:
        validateUniqueSetItems(cursor, {
          label: "body.collateral",
          dupError: "Duplicate collateral input in body.collateral",
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          validateItem: () => validateTxInputTuple(cursor, "body.collateral"),
        });
        break;
      case 14:
        // Conway required_signers: strictly 28-byte addr_keyhash elements (blocks Dijkstra credential-form guards)
        validateUniqueSetItems(cursor, {
          label: "body.required_signers",
          dupError: "Duplicate required_signer in body.required_signers",
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          validateItem: () => {
            cursor.readExactBytes(28, "body.required_signer");
          },
        });
        break;
      case 15: {
        const net = cursor.readSafeUInt("body.network_id");
        if (net !== 0 && net !== 1) {
          throw new Error(`Invalid body.network_id: ${net} (expected 0 or 1)`);
        }
        break;
      }
      case 16:
        validateOutputEnvelope(cursor, "body.collateral_return");
        break;
      case 17:
        cursor.readUInt64("body.total_collateral");
        break;
      case 18:
        validateUniqueSetItems(cursor, {
          label: "body.reference_inputs",
          dupError: "Duplicate reference_input in body.reference_inputs",
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          validateItem: () => validateTxInputTuple(cursor, "body.reference_inputs"),
        });
        break;
      case 19: {
        // voting_procedures: { + voter => { + gov_action_id => voting_procedure } }
        const vpLen = cursor.readMapLen("body.voting_procedures");
        const seenVoters = new Set<string>();
        let voterCount = 0;
        const readVoter = () => {
          voterCount++;
          const voterRaw = scanItemRaw(cursor);
          const voterHash = blake2b256Hex(voterRaw);
          if (seenVoters.has(voterHash)) {
            throw new Error("Duplicate voter key in body.voting_procedures");
          }
          seenVoters.add(voterHash);
          scanItemRaw(cursor);
        };
        if (vpLen === -1) {
          while (cursor.peekByte() !== 0xff) readVoter();
          cursor.readByte();
        } else {
          for (let i = 0; i < vpLen; i++) readVoter();
        }
        if (voterCount === 0) {
          throw new Error("body.voting_procedures map must not be empty when present");
        }
        break;
      }
      case 20:
        validateUniqueSetItems(cursor, {
          label: "body.proposal_procedures",
          dupError: "Duplicate proposal_procedure in body.proposal_procedures",
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
        });
        break;
      case 21:
        cursor.readUInt64("body.current_treasury_value");
        break;
      case 22: {
        const don = cursor.readUInt64("body.donation");
        if (don <= 0n) {
          throw new Error(`body.donation must be positive_coin (> 0), got ${don.toString()}`);
        }
        break;
      }
      default:
        throw new Error(`Deprecated or invalid transaction_body key: ${key}`);
    }
  };

  if (mapLen === -1) {
    while (cursor.peekByte() !== 0xff) readEntry();
    cursor.readByte();
  } else {
    for (let i = 0; i < mapLen; i++) readEntry();
  }

  return { ttl, validityIntervalStart };
}

export function validateConwayTxBodyEnvelope(
  bodyBytes: Uint8Array,
  options: ConwayCborGuardOptions = {},
): ValidatedConwayTxBodyMeta {
  const { strictCanonical, maxDepth, maxNodes } = validateGuardLimits(options);
  const cursor = new CborCursor(bodyBytes, strictCanonical, maxDepth, { nodes: 0, maxNodes });
  const meta = validateConwayTxBodyEnvelopeWithCursor(cursor);
  if (cursor.offset !== bodyBytes.length) {
    throw new Error(
      `Trailing bytes in Conway transaction_body CBOR: consumed ${cursor.offset} of ${bodyBytes.length}`,
    );
  }
  return meta;
}

export interface InspectedConwayTxEnvelope {
  readonly rawBodyBytes: Uint8Array;
  readonly bodyMeta: ValidatedConwayTxBodyMeta;
  readonly rawWitnessBytes: Uint8Array;
  readonly isValid: boolean;
  readonly rawAuxBytes: Uint8Array | null;
  readonly auxFormat: "shelley" | "shelley-ma" | "conway-259" | null;
  readonly plutusDataWireHash: Hash32 | null;
  readonly redeemersWireHash: Hash32 | null;
}

export function inspectConwayTxEnvelope(
  txBytes: Uint8Array,
  options: ConwayCborGuardOptions = {},
): InspectedConwayTxEnvelope {
  const { strictCanonical, maxDepth, maxNodes } = validateGuardLimits(options);
  const sharedBudget: SharedNodeBudget = { nodes: 0, maxNodes };
  const cursor = new CborCursor(txBytes, strictCanonical, maxDepth, sharedBudget);

  const topHead = cursor.readHead(strictCanonical);
  if (topHead.major !== 4 || topHead.ai === 31 || topHead.arg !== 4n) {
    throw new Error("Expected 4-element Conway transaction CBOR array");
  }

  const bodyStart = cursor.offset;
  const bodyMeta = validateConwayTxBodyEnvelopeWithCursor(cursor);
  const rawBodyBytes = txBytes.subarray(bodyStart, cursor.offset);

  // Witness set inspection (shared node budget, strict key-0 minimal check, duplicate elements, wire hashes)
  const wsStart = cursor.offset;
  const wsMapLen = cursor.readMapLen("witness_set");
  const seenWsKeys = new Set<number>();
  let plutusDataWireHash: Hash32 | null = null;
  let redeemersWireHash: Hash32 | null = null;

  const readWsEntry = () => {
    const key = cursor.readSafeUInt("witness_set_key");
    if (key > 7) throw new Error(`Invalid transaction_witness_set key: ${key}`);
    if (seenWsKeys.has(key)) throw new Error(`Duplicate transaction_witness_set key: ${key}`);
    seenWsKeys.add(key);

    if (key === 0) {
      // Witness key 0 ALWAYS enforces minimal integer heads & definite byte strings!
      const len = cursor.readSetOrArrayHeader({
        label: "witness.vkeywitness",
        requireSetTag: false,
        allowSetTag: true,
        enforceMinimal: true,
        forbidIndefinite: strictCanonical,
      });
      const seenVkeys = new Set<string>();
      let count = 0;
      const readOne = () => {
        count++;
        const eh = cursor.readHead(true);
        if (eh.major !== 4 || eh.ai === 31 || eh.arg !== 2n) {
          throw new Error("Invalid vkeywitness entry");
        }
        const vk = bytesToHex(cursor.readExactBytes(32, "vkeywitness.vkey", true));
        cursor.readExactBytes(64, "vkeywitness.signature", true);
        if (seenVkeys.has(vk)) throw new Error(`Duplicate vkeywitness for vkey ${vk}`);
        seenVkeys.add(vk);
      };
      if (len === -1) {
        while (cursor.peekByte() !== 0xff) readOne();
        cursor.readByte();
      } else {
        for (let i = 0; i < len; i++) readOne();
      }
      if (count === 0) {
        throw new Error("Conway nonempty_set witness.vkeywitness must not be empty when present");
      }
    } else if (key === 1 || key === 2 || key === 3 || key === 6 || key === 7) {
      const labelMap: Record<number, string> = {
        1: "witness.native_script",
        2: "witness.bootstrap_witness",
        3: "witness.plutus_v1_script",
        6: "witness.plutus_v2_script",
        7: "witness.plutus_v3_script",
      };
      const label = labelMap[key]!;
      validateUniqueSetItems(cursor, {
        label,
        dupError: `Duplicate element in ${label}`,
        requireSetTag: false,
        allowSetTag: true,
        requireNonEmpty: true,
      });
    } else if (key === 4) {
      const key4Start = cursor.offset;
      validateUniqueSetItems(cursor, {
        label: "witness.plutus_data",
        dupError: "Duplicate element in witness.plutus_data",
        requireSetTag: false,
        allowSetTag: true,
        requireNonEmpty: true,
        allowIndefiniteItem: true,
        perItem: (raw) => {
          if (strictCanonical) {
            assertCanonicalPlutusDataCborWithBudget(raw, maxDepth, sharedBudget);
          } else {
            const rem = Math.max(1, sharedBudget.maxNodes - sharedBudget.nodes);
            decodePlutusData(raw, { maxDepth, maxNodes: rem });
          }
        },
      });
      plutusDataWireHash = blake2b256Hex(txBytes.subarray(key4Start, cursor.offset));
    } else if (key === 5) {
      const key5Start = cursor.offset;
      const firstMajor = cursor.peekByte() >>> 5;
      let count = 0;
      if (firstMajor === 4) {
        // Alonzo array redeemers: [+ [tag, index, data, ex_units]]
        const ah = cursor.readHead(strictCanonical);
        const readAlonzo = () => {
          count++;
          const eh = cursor.readHead(strictCanonical);
          if (eh.major !== 4 || eh.ai === 31 || eh.arg !== 4n) {
            throw new Error("Alonzo redeemer entry must be a 4-element array");
          }
          cursor.readSafeUInt("redeemer.tag");
          cursor.readSafeUInt("redeemer.index");
          const rawData = scanItemRaw(cursor, true);
          if (strictCanonical) assertCanonicalPlutusDataCborWithBudget(rawData, maxDepth, sharedBudget);
          else {
            const rem = Math.max(1, sharedBudget.maxNodes - sharedBudget.nodes);
            decodePlutusData(rawData, { maxDepth, maxNodes: rem });
          }
          scanItemRaw(cursor);
        };
        if (ah.ai === 31) {
          if (strictCanonical) {
            throw new Error("Indefinite-length CBOR array forbidden for witness.redeemers in canonical mode");
          }
          while (cursor.peekByte() !== 0xff) readAlonzo();
          cursor.readByte();
        } else {
          if (ah.arg > BigInt(cursor.remaining())) {
            throw new Error("Alonzo redeemers array length exceeds remaining input");
          }
          for (let i = 0; i < Number(ah.arg); i++) readAlonzo();
        }
      } else if (firstMajor === 5) {
        // Conway map redeemers: { + [tag, index] => [data, ex_units] }
        const rmLen = cursor.readMapLen("witness.redeemers");
        const readConway = () => {
          count++;
          scanItemRaw(cursor);
          const vh = cursor.readHead(strictCanonical);
          if (vh.major !== 4 || vh.ai === 31 || vh.arg !== 2n) {
            throw new Error("Conway redeemer value must be a 2-element array [data, ex_units]");
          }
          const rawData = scanItemRaw(cursor, true);
          if (strictCanonical) assertCanonicalPlutusDataCborWithBudget(rawData, maxDepth, sharedBudget);
          else {
            const rem = Math.max(1, sharedBudget.maxNodes - sharedBudget.nodes);
            decodePlutusData(rawData, { maxDepth, maxNodes: rem });
          }
          scanItemRaw(cursor);
        };
        if (rmLen === -1) {
          while (cursor.peekByte() !== 0xff) readConway();
          cursor.readByte();
        } else {
          for (let i = 0; i < rmLen; i++) readConway();
        }
      } else {
        throw new Error(`Invalid witness.redeemers major type: ${firstMajor}`);
      }
      if (count === 0) {
        throw new Error("witness.redeemers must not be empty when present");
      }
      redeemersWireHash = blake2b256Hex(txBytes.subarray(key5Start, cursor.offset));
    }
  };

  if (wsMapLen === -1) {
    while (cursor.peekByte() !== 0xff) readWsEntry();
    cursor.readByte();
  } else {
    for (let i = 0; i < wsMapLen; i++) readWsEntry();
  }
  const rawWitnessBytes = txBytes.subarray(wsStart, cursor.offset);

  const isValidByte = cursor.readByte();
  if (isValidByte !== 0xf4 && isValidByte !== 0xf5) {
    throw new Error(`Expected CBOR boolean (0xf4/0xf5) for is_valid, got 0x${isValidByte.toString(16)}`);
  }
  const isValid = isValidByte === 0xf5;

  let rawAuxBytes: Uint8Array | null = null;
  let auxFormat: "shelley" | "shelley-ma" | "conway-259" | null = null;
  if (cursor.peekByte() === 0xf6) {
    cursor.readByte();
  } else {
    const auxRes = validateAuxiliaryDataEnvelope(cursor);
    rawAuxBytes = auxRes.rawAuxBytes;
    auxFormat = auxRes.auxFormat;
  }

  if (cursor.offset !== txBytes.length) {
    throw new Error(
      `Trailing bytes in Conway transaction CBOR: consumed ${cursor.offset} of ${txBytes.length}`,
    );
  }

  return {
    rawBodyBytes,
    bodyMeta,
    rawWitnessBytes,
    isValid,
    rawAuxBytes,
    auxFormat,
    plutusDataWireHash,
    redeemersWireHash,
  };
}

/**
 * Losslessly attaches additional Ed25519 VKey witnesses to witness set key `0` of an existing
 * Conway transaction WITHOUT re-encoding the transaction body, keys `1..7` of the witness set,
 * `is_valid`, or `auxiliary_data`.
 */
export function attachVkeyWitnessesToConwayTx(
  txBytes: Uint8Array,
  newVkeys: readonly VkeyWitnessInput[],
): Uint8Array {
  const cursor = new CborCursor(txBytes, false, DEFAULT_MAX_DEPTH, {
    nodes: 0,
    maxNodes: DEFAULT_MAX_NODES,
  });
  const topHead = cursor.readHead(false);
  if (topHead.major !== 4 || topHead.ai === 31 || topHead.arg !== 4n) {
    throw new Error("Expected 4-element Conway transaction array");
  }

  const bodyRaw = scanItemRaw(cursor, true);

  const wsMapLen = cursor.readMapLen("witness_set", false);
  const seenWsKeys = new Set<number>();
  const existingVkeys: VkeyWitnessInput[] = [];
  const preservedEntries: { readonly key: number; readonly rawValue: Uint8Array }[] = [];

  const readWsEntry = () => {
    const key = cursor.readSafeUInt("witness_key", false);
    if (key > 7) throw new Error(`Invalid transaction_witness_set key: ${key}`);
    if (seenWsKeys.has(key)) throw new Error(`Duplicate transaction_witness_set key: ${key}`);
    seenWsKeys.add(key);

    if (key === 0) {
      const len = cursor.readSetOrArrayHeader({
        label: "witness.vkeywitness",
        requireSetTag: false,
        allowSetTag: true,
        enforceMinimal: true,
        forbidIndefinite: false,
      });
      const readOne = () => {
        const h = cursor.readHead(true);
        if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
          throw new Error("Invalid vkeywitness entry");
        }
        existingVkeys.push({
          vkeyHex: bytesToHex(cursor.readExactBytes(32, "vkeywitness.vkey", true)),
          signatureHex: bytesToHex(cursor.readExactBytes(64, "vkeywitness.signature", true)),
        });
      };
      if (len === -1) {
        while (cursor.peekByte() !== 0xff) readOne();
        cursor.readByte();
      } else {
        for (let i = 0; i < len; i++) readOne();
      }
    } else {
      const rawValue = scanItemRaw(cursor, true);
      preservedEntries.push({ key, rawValue });
    }
  };

  if (wsMapLen === -1) {
    while (cursor.peekByte() !== 0xff) readWsEntry();
    cursor.readByte();
  } else {
    for (let i = 0; i < wsMapLen; i++) readWsEntry();
  }

  const isValidByte = cursor.readByte();
  if (isValidByte !== 0xf4 && isValidByte !== 0xf5) {
    throw new Error(`Expected CBOR boolean (0xf4/0xf5) for is_valid, got 0x${isValidByte.toString(16)}`);
  }
  const auxRaw = scanItemRaw(cursor, true);
  if (cursor.offset !== txBytes.length) {
    throw new Error("Trailing bytes in Conway transaction");
  }

  const mergedVkeyMap = new Map<string, { readonly vk: Uint8Array; readonly sig: Uint8Array }>();
  for (const w of [...existingVkeys, ...newVkeys]) {
    const vk = hexToBytes(w.vkeyHex);
    const sig = hexToBytes(w.signatureHex);
    if (vk.length !== 32 || sig.length !== 64) {
      throw new Error("Invalid VKey witness length");
    }
    mergedVkeyMap.set(bytesToHex(vk), { vk, sig });
  }
  const mergedVkeys = [...mergedVkeyMap.values()].sort((a, b) => compareBytes(a.vk, b.vk));
  preservedEntries.sort((a, b) => a.key - b.key);

  const writer = new Serialization.CborWriter();
  writer.writeStartArray(4);
  writer.writeEncodedValue(bodyRaw);
  writer.writeStartMap((mergedVkeys.length > 0 ? 1 : 0) + preservedEntries.length);
  if (mergedVkeys.length > 0) {
    writer.writeInt(0);
    writer.writeTag(258);
    writer.writeStartArray(mergedVkeys.length);
    for (const w of mergedVkeys) {
      writer.writeStartArray(2);
      writer.writeByteString(w.vk);
      writer.writeByteString(w.sig);
    }
  }
  for (const entry of preservedEntries) {
    writer.writeInt(entry.key);
    writer.writeEncodedValue(entry.rawValue);
  }
  writer.writeBoolean(isValidByte === 0xf5);
  writer.writeEncodedValue(auxRaw);
  return writer.encode();
}
