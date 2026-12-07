// Iterative (non-recursive!) bounded PlutusData CBOR engine (CVS-ECOSYSTEM §5.2)
// - Configurable maxDepth (default 64) & maxNodes (default 8192)
// - Canonical Constr tags: 0..6 -> #6.121..127, 7..127 -> #6.1280..1400, >=128 -> #6.102([t, [...]])
// - Exact RFC 8949 #6.2 (unsigned bignum) & #6.3 (negative bignum = -1 - n) for >64-bit BigInts
// - Exact bounded_bytes: <= 64B definite, > 64B indefinite chunked (0x5f, <= 64B chunks, 0xff)
// - Pure Uint8Array / TextEncoder / TextDecoder — STRICT ZERO Node globals, ZERO WASM!

import type { OutputReference, PlutusData } from "./types.ts";

export interface CborDecodeOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

const DEFAULT_MAX_DEPTH = 64;
const DEFAULT_MAX_NODES = 8192;
const MAX_U64 = (1n << 64n) - 1n;
const MIN_NEG_INT64 = -(1n << 64n); // -2^64 (encodes as major 1 arg = 2^64 - 1)
const CHUNK_LIMIT = 64;

const HEX_CHARS = "0123456789abcdef";

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`Invalid hex length: ${hex.length}`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = parseHexNibble(hex.charCodeAt(i * 2));
    const lo = parseHexNibble(hex.charCodeAt(i * 2 + 1));
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function parseHexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48; // '0'..'9'
  if (code >= 97 && code <= 102) return code - 87; // 'a'..'f'
  if (code >= 65 && code <= 70) return code - 55; // 'A'..'F'
  throw new Error(`Invalid hex character code: ${code}`);
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8ToBytes(str: string): Uint8Array {
  return utf8Encoder.encode(str);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Canonical Cardano OutRef comparator (CVS-ECOSYSTEM §5.2 & §5.3):
 * Sort by (tx_id_bytes lexicographic ASC, output_index integer ASC).
 */
export function compareOutRef(a: OutputReference, b: OutputReference): number {
  const txCmp = compareBytes(hexToBytes(a.transactionId), hexToBytes(b.transactionId));
  if (txCmp !== 0) return txCmp;
  return a.outputIndex - b.outputIndex;
}

// ----------------------------------------------------------------------------
// PlutusData convenience constructors
// ----------------------------------------------------------------------------

export function pdConstr(tag: number, fields: readonly PlutusData[]): PlutusData {
  if (!Number.isSafeInteger(tag) || tag < 0) throw new Error(`Invalid constr tag: ${tag}`);
  return { kind: "constr", tag, fields };
}

export function pdInt(value: bigint | number): PlutusData {
  return { kind: "int", value: typeof value === "bigint" ? value : BigInt(value) };
}

export function pdBytes(value: Uint8Array | string): PlutusData {
  return { kind: "bytes", value: typeof value === "string" ? hexToBytes(value) : value };
}

export function pdList(items: readonly PlutusData[]): PlutusData {
  return { kind: "list", items };
}

export function pdMap(entries: readonly (readonly [PlutusData, PlutusData])[]): PlutusData {
  return { kind: "map", entries };
}

// ----------------------------------------------------------------------------
// BigInt <-> big-endian unsigned bytes (minimal canonical representation)
// ----------------------------------------------------------------------------

function bigIntToMinimalBeBytes(n: bigint): Uint8Array {
  if (n < 0n) throw new Error("Expected non-negative bigint");
  if (n === 0n) return new Uint8Array(0);
  let hex = n.toString(16);
  if (hex.length % 2 === 1) hex = "0" + hex;
  return hexToBytes(hex);
}

function beBytesToBigInt(bytes: Uint8Array): bigint {
  return bytes.length === 0 ? 0n : BigInt("0x" + bytesToHex(bytes));
}

function validateCborLimits(
  options: CborDecodeOptions,
): { readonly maxDepth: number; readonly maxNodes: number } {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new Error(`Invalid CBOR maxDepth: ${maxDepth}`);
  }
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) {
    throw new Error(`Invalid CBOR maxNodes: ${maxNodes}`);
  }
  return { maxDepth, maxNodes };
}

function validateStartOffset(bytes: Uint8Array, startOffset: number): void {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > bytes.length) {
    throw new Error(`Invalid CBOR startOffset: ${startOffset} (length ${bytes.length})`);
  }
  if (startOffset === bytes.length) {
    throw new Error("Unexpected end of CBOR input");
  }
}

// ----------------------------------------------------------------------------
// Dynamic byte writer
// ----------------------------------------------------------------------------

class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  pushByte(b: number): void {
    this.ensure(1);
    this.buf[this.len++] = b & 0xff;
  }

  pushBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  writeTypeAndArg(major: number, arg: bigint): void {
    const prefix = major << 5;
    if (arg < 24n) {
      this.pushByte(prefix | Number(arg));
    } else if (arg < 256n) {
      this.ensure(2);
      this.buf[this.len++] = prefix | 24;
      this.buf[this.len++] = Number(arg);
    } else if (arg < 65536n) {
      const v = Number(arg);
      this.ensure(3);
      this.buf[this.len++] = prefix | 25;
      this.buf[this.len++] = (v >>> 8) & 0xff;
      this.buf[this.len++] = v & 0xff;
    } else if (arg < 4294967296n) {
      const v = Number(arg);
      this.ensure(5);
      this.buf[this.len++] = prefix | 26;
      this.buf[this.len++] = (v >>> 24) & 0xff;
      this.buf[this.len++] = (v >>> 16) & 0xff;
      this.buf[this.len++] = (v >>> 8) & 0xff;
      this.buf[this.len++] = v & 0xff;
    } else if (arg <= MAX_U64) {
      this.ensure(9);
      this.buf[this.len++] = prefix | 27;
      for (let shift = 56n; shift >= 0n; shift -= 8n) {
        this.buf[this.len++] = Number((arg >> shift) & 0xffn);
      }
    } else {
      throw new Error(`CBOR head argument exceeds uint64: ${arg.toString()}`);
    }
  }

  writeBoundedBytes(bytes: Uint8Array): void {
    if (bytes.length <= CHUNK_LIMIT) {
      this.writeTypeAndArg(2, BigInt(bytes.length));
      this.pushBytes(bytes);
    } else {
      // PlutusData canonical bounded_bytes: indefinite byte string of <= 64B chunks
      this.pushByte(0x5f);
      for (let offset = 0; offset < bytes.length; offset += CHUNK_LIMIT) {
        const chunk = bytes.subarray(offset, Math.min(offset + CHUNK_LIMIT, bytes.length));
        this.writeTypeAndArg(2, BigInt(chunk.length));
        this.pushBytes(chunk);
      }
      this.pushByte(0xff);
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

// ----------------------------------------------------------------------------
// Iterative Canonical PlutusData CBOR Encoder (Zero Recursion!)
// ----------------------------------------------------------------------------

type EncodeTask =
  | { readonly kind: "node"; readonly data: PlutusData; readonly depth: number }
  | { readonly kind: "rawByte"; readonly byte: number };

export interface CborEncodeOptions extends CborDecodeOptions {
  /**
   * When `false` (default), encodes non-empty `List` and `Constr` field arrays as
   * indefinite-length (`0x9f ... 0xff`) and empty arrays as `0x80`, matching Cardano
   * Plutus V3 `builtin.serialise_data` & Aiken `aiken/cbor.serialise` byte-for-byte.
   * Set `true` for definite-length arrays.
   */
  readonly definiteArrays?: boolean;
}

export function encodePlutusData(
  root: PlutusData,
  options: CborEncodeOptions = {},
): Uint8Array {
  const { maxDepth, maxNodes } = validateCborLimits(options);
  const definiteArrays = options.definiteArrays ?? false;
  const writer = new ByteWriter();
  const stack: EncodeTask[] = [{ kind: "node", data: root, depth: 0 }];
  let nodes = 0;

  while (stack.length > 0) {
    const task = stack.pop()!;
    if (task.kind === "rawByte") {
      writer.pushByte(task.byte);
      continue;
    }
    const { data, depth } = task;
    if (depth > maxDepth) {
      throw new Error(`PlutusData CBOR encode exceeded maxDepth=${maxDepth}`);
    }
    nodes++;
    if (nodes > maxNodes) {
      throw new Error(`PlutusData CBOR encode exceeded maxNodes=${maxNodes}`);
    }

    switch (data.kind) {
      case "int": {
        const v = data.value;
        if (v >= 0n) {
          if (v <= MAX_U64) {
            writer.writeTypeAndArg(0, v);
          } else {
            writer.writeTypeAndArg(6, 2n); // #6.2 unsigned bignum
            writer.writeBoundedBytes(bigIntToMinimalBeBytes(v));
          }
        } else {
          if (v >= MIN_NEG_INT64) {
            writer.writeTypeAndArg(1, -1n - v);
          } else {
            writer.writeTypeAndArg(6, 3n); // #6.3 negative bignum (-1 - n)
            writer.writeBoundedBytes(bigIntToMinimalBeBytes(-1n - v));
          }
        }
        break;
      }

      case "bytes": {
        writer.writeBoundedBytes(data.value);
        break;
      }

      case "list": {
        if (data.items.length === 0 || definiteArrays) {
          writer.writeTypeAndArg(4, BigInt(data.items.length));
        } else {
          writer.pushByte(0x9f);
          stack.push({ kind: "rawByte", byte: 0xff });
        }
        for (let i = data.items.length - 1; i >= 0; i--) {
          stack.push({ kind: "node", data: data.items[i]!, depth: depth + 1 });
        }
        break;
      }

      case "map": {
        writer.writeTypeAndArg(5, BigInt(data.entries.length));
        for (let i = data.entries.length - 1; i >= 0; i--) {
          const [k, v] = data.entries[i]!;
          stack.push({ kind: "node", data: v, depth: depth + 1 });
          stack.push({ kind: "node", data: k, depth: depth + 1 });
        }
        break;
      }

      case "constr": {
        const tag = data.tag;
        if (!Number.isSafeInteger(tag) || tag < 0) {
          throw new Error(`Invalid PlutusData constr tag: ${tag}`);
        }
        if (tag <= 6) {
          writer.writeTypeAndArg(6, BigInt(121 + tag));
        } else if (tag <= 127) {
          writer.writeTypeAndArg(6, BigInt(1280 + (tag - 7)));
        } else {
          writer.writeTypeAndArg(6, 102n);
          writer.writeTypeAndArg(4, 2n);
          writer.writeTypeAndArg(0, BigInt(tag));
        }
        if (data.fields.length === 0 || definiteArrays) {
          writer.writeTypeAndArg(4, BigInt(data.fields.length));
        } else {
          writer.pushByte(0x9f);
          stack.push({ kind: "rawByte", byte: 0xff });
        }
        for (let i = data.fields.length - 1; i >= 0; i--) {
          stack.push({ kind: "node", data: data.fields[i]!, depth: depth + 1 });
        }
        break;
      }
    }
  }

  return writer.toUint8Array();
}

export function encodePlutusDataHex(
  root: PlutusData,
  options?: CborEncodeOptions,
): string {
  return bytesToHex(encodePlutusData(root, options));
}

// ----------------------------------------------------------------------------
// Iterative Bounded PlutusData CBOR Decoder (Zero Recursion!)
// ----------------------------------------------------------------------------

class ByteReader {
  private readonly bytes: Uint8Array;
  offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  remaining(): number {
    return this.bytes.length - this.offset;
  }

  peekByte(): number {
    if (this.offset >= this.bytes.length) {
      throw new Error("Unexpected end of CBOR input");
    }
    return this.bytes[this.offset]!;
  }

  readByte(): number {
    if (this.offset >= this.bytes.length) {
      throw new Error("Unexpected end of CBOR input");
    }
    return this.bytes[this.offset++]!;
  }

  readSlice(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new Error(`Unexpected end of CBOR input reading ${length} bytes`);
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readHead(): { major: number; ai: number; arg: bigint } {
    const initial = this.readByte();
    const major = initial >>> 5;
    const ai = initial & 0x1f;
    if (ai < 24) return { major, ai, arg: BigInt(ai) };
    if (ai === 24) return { major, ai, arg: BigInt(this.readByte()) };
    if (ai === 25) {
      const s = this.readSlice(2);
      return { major, ai, arg: BigInt((s[0]! << 8) | s[1]!) };
    }
    if (ai === 26) {
      const s = this.readSlice(4);
      const v = ((s[0]! << 24) >>> 0) + ((s[1]! << 16) | (s[2]! << 8) | s[3]!);
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 27) {
      const s = this.readSlice(8);
      return { major, ai, arg: beBytesToBigInt(s) };
    }
    if (ai === 31) return { major, ai, arg: -1n }; // indefinite
    throw new Error(`Unsupported CBOR additional info: ${ai}`);
  }

  readByteString(enforceChunkLimit: boolean, onChunk?: () => void): Uint8Array {
    const head = this.readHead();
    if (head.major !== 2) {
      throw new Error(`Expected CBOR byte string (major 2), got major ${head.major}`);
    }
    if (head.ai === 31) {
      const chunks: Uint8Array[] = [];
      while (this.peekByte() !== 0xff) {
        onChunk?.();
        const ch = this.readHead();
        if (ch.major !== 2 || ch.ai === 31) {
          throw new Error("Invalid chunk inside indefinite CBOR byte string");
        }
        if (enforceChunkLimit && ch.arg > BigInt(CHUNK_LIMIT)) {
          throw new Error(`PlutusData byte chunk exceeds 64 bytes: ${ch.arg.toString()}`);
        }
        if (ch.arg > BigInt(this.remaining())) {
          throw new Error(`Unexpected end of CBOR input reading ${ch.arg.toString()} bytes`);
        }
        chunks.push(this.readSlice(Number(ch.arg)));
      }
      this.readByte(); // consume 0xff break
      return concatBytes(chunks);
    }
    if (enforceChunkLimit && head.arg > BigInt(CHUNK_LIMIT)) {
      throw new Error(`Definite PlutusData byte string exceeds 64 bytes: ${head.arg.toString()}`);
    }
    if (head.arg > BigInt(this.remaining())) {
      throw new Error(`Unexpected end of CBOR input reading ${head.arg.toString()} bytes`);
    }
    return this.readSlice(Number(head.arg)).slice();
  }
}

type DecodeFrame =
  | {
      readonly kind: "list";
      readonly remaining: number; // -1 for indefinite
      readonly items: PlutusData[];
    }
  | {
      readonly kind: "constr";
      readonly tag: number;
      readonly remaining: number; // -1 for indefinite
      readonly items: PlutusData[];
    }
  | {
      readonly kind: "map";
      readonly remainingPairs: number; // -1 for indefinite
      readonly entries: [PlutusData, PlutusData][];
      pendingKey: PlutusData | null;
    };

export function decodePlutusDataWithOffset(
  bytes: Uint8Array,
  startOffset = 0,
  options: CborDecodeOptions = {},
): { readonly value: PlutusData; readonly bytesRead: number } {
  const { maxDepth, maxNodes } = validateCborLimits(options);
  validateStartOffset(bytes, startOffset);
  const reader = new ByteReader(bytes);
  reader.offset = startOffset;

  const frames: DecodeFrame[] = [];
  let nodes = 0;

  const countNode = () => {
    nodes++;
    if (nodes > maxNodes) {
      throw new Error(`PlutusData CBOR decode exceeded maxNodes=${maxNodes}`);
    }
  };

  const completeValue = (val: PlutusData): PlutusData | null => {
    let current = val;
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "list") {
        top.items.push(current);
        if (top.remaining > 0) {
          const nextRem = top.remaining - 1;
          if (nextRem === 0) {
            frames.pop();
            current = { kind: "list", items: top.items };
            continue;
          }
          frames[frames.length - 1] = { ...top, remaining: nextRem };
        }
        return null;
      } else if (top.kind === "constr") {
        top.items.push(current);
        if (top.remaining > 0) {
          const nextRem = top.remaining - 1;
          if (nextRem === 0) {
            frames.pop();
            current = { kind: "constr", tag: top.tag, fields: top.items };
            continue;
          }
          frames[frames.length - 1] = { ...top, remaining: nextRem };
        }
        return null;
      } else {
        if (top.pendingKey === null) {
          top.pendingKey = current;
          return null;
        }
        top.entries.push([top.pendingKey, current]);
        top.pendingKey = null;
        if (top.remainingPairs > 0) {
          const nextRem = top.remainingPairs - 1;
          if (nextRem === 0) {
            frames.pop();
            current = { kind: "map", entries: top.entries };
            continue;
          }
          frames[frames.length - 1] = { ...top, remainingPairs: nextRem };
        }
        return null;
      }
    }
    return current;
  };

  while (true) {
    // Check indefinite break 0xff for top container
    if (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      const isIndef =
        (top.kind === "list" && top.remaining === -1) ||
        (top.kind === "constr" && top.remaining === -1) ||
        (top.kind === "map" && top.remainingPairs === -1 && top.pendingKey === null);
      if (isIndef && reader.peekByte() === 0xff) {
        reader.readByte();
        frames.pop();
        const completed: PlutusData =
          top.kind === "list"
            ? { kind: "list", items: top.items }
            : top.kind === "constr"
              ? { kind: "constr", tag: top.tag, fields: top.items }
              : { kind: "map", entries: top.entries };
        const finished = completeValue(completed);
        if (finished !== null) {
          return { value: finished, bytesRead: reader.offset - startOffset };
        }
        continue;
      }
    }

    if (frames.length > maxDepth) {
      throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
    }
    countNode();

    const head = reader.readHead();
    let leaf: PlutusData | null = null;

    if (head.major === 0) {
      if (head.ai === 31) throw new Error("Indefinite major 0 invalid");
      leaf = { kind: "int", value: head.arg };
    } else if (head.major === 1) {
      if (head.ai === 31) throw new Error("Indefinite major 1 invalid");
      leaf = { kind: "int", value: -1n - head.arg };
    } else if (head.major === 2) {
      if (head.ai === 31) {
        const chunks: Uint8Array[] = [];
        while (reader.peekByte() !== 0xff) {
          countNode();
          const ch = reader.readHead();
          if (ch.major !== 2 || ch.ai === 31) {
            throw new Error("Invalid chunk in indefinite byte string");
          }
          if (ch.arg > BigInt(CHUNK_LIMIT)) {
            throw new Error(`PlutusData byte chunk exceeds 64 bytes: ${ch.arg.toString()}`);
          }
          if (ch.arg > BigInt(reader.remaining())) {
            throw new Error(`Unexpected end of CBOR input reading ${ch.arg.toString()} bytes`);
          }
          chunks.push(reader.readSlice(Number(ch.arg)));
        }
        reader.readByte();
        leaf = { kind: "bytes", value: concatBytes(chunks) };
      } else {
        if (head.arg > BigInt(CHUNK_LIMIT)) {
          throw new Error(`Definite PlutusData byte string exceeds 64 bytes: ${head.arg.toString()}`);
        }
        if (head.arg > BigInt(reader.remaining())) {
          throw new Error(`Unexpected end of CBOR input reading ${head.arg.toString()} bytes`);
        }
        leaf = { kind: "bytes", value: reader.readSlice(Number(head.arg)).slice() };
      }
    } else if (head.major === 4) {
      if (head.ai === 31) {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "list", remaining: -1, items: [] });
        continue;
      }
      if (head.arg > BigInt(reader.remaining())) {
        throw new Error(`CBOR list length ${head.arg.toString()} exceeds remaining input`);
      }
      const len = Number(head.arg);
      if (len === 0) {
        leaf = { kind: "list", items: [] };
      } else {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "list", remaining: len, items: [] });
        continue;
      }
    } else if (head.major === 5) {
      if (head.ai === 31) {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "map", remainingPairs: -1, entries: [], pendingKey: null });
        continue;
      }
      if (head.arg * 2n > BigInt(reader.remaining())) {
        throw new Error(`CBOR map length ${head.arg.toString()} exceeds remaining input`);
      }
      const len = Number(head.arg);
      if (len === 0) {
        leaf = { kind: "map", entries: [] };
      } else {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "map", remainingPairs: len, entries: [], pendingKey: null });
        continue;
      }
    } else if (head.major === 6) {
      if (head.ai === 31) {
        throw new Error("Invalid indefinite CBOR tag (0xdf)");
      }
      const tag = head.arg;
      if (tag === 2n) {
        const b = reader.readByteString(true, countNode);
        leaf = { kind: "int", value: beBytesToBigInt(b) };
      } else if (tag === 3n) {
        const b = reader.readByteString(true, countNode);
        leaf = { kind: "int", value: -1n - beBytesToBigInt(b) };
      } else if ((tag >= 121n && tag <= 127n) || (tag >= 1280n && tag <= 1400n)) {
        const constrTag = tag <= 127n ? Number(tag - 121n) : Number(tag - 1280n + 7n);
        const arrHead = reader.readHead();
        if (arrHead.major !== 4) {
          throw new Error(`Expected array for Constr tag ${constrTag}, got major ${arrHead.major}`);
        }
        if (arrHead.ai === 31) {
          if (frames.length + 1 > maxDepth) {
            throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
          }
          frames.push({ kind: "constr", tag: constrTag, remaining: -1, items: [] });
          continue;
        }
        if (arrHead.arg > BigInt(reader.remaining())) {
          throw new Error(`CBOR Constr length ${arrHead.arg.toString()} exceeds remaining input`);
        }
        const len = Number(arrHead.arg);
        if (len === 0) {
          leaf = { kind: "constr", tag: constrTag, fields: [] };
        } else {
          if (frames.length + 1 > maxDepth) {
            throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
          }
          frames.push({ kind: "constr", tag: constrTag, remaining: len, items: [] });
          continue;
        }
      } else if (tag === 102n) {
        const pairHead = reader.readHead();
        if (pairHead.major !== 4 || pairHead.ai === 31 || pairHead.arg !== 2n) {
          throw new Error("Expected 2-element array for #6.102 general Constr");
        }
        const tHead = reader.readHead();
        if (tHead.major !== 0 || tHead.ai === 31) {
          throw new Error("Expected unsigned int tag inside #6.102 Constr");
        }
        if (tHead.arg > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`#6.102 Constr tag exceeds MAX_SAFE_INTEGER: ${tHead.arg.toString()}`);
        }
        const constrTag = Number(tHead.arg);
        const arrHead = reader.readHead();
        if (arrHead.major !== 4) {
          throw new Error("Expected field array inside #6.102 Constr");
        }
        if (arrHead.ai === 31) {
          if (frames.length + 1 > maxDepth) {
            throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
          }
          frames.push({ kind: "constr", tag: constrTag, remaining: -1, items: [] });
          continue;
        }
        if (arrHead.arg > BigInt(reader.remaining())) {
          throw new Error(`CBOR Constr length ${arrHead.arg.toString()} exceeds remaining input`);
        }
        const len = Number(arrHead.arg);
        if (len === 0) {
          leaf = { kind: "constr", tag: constrTag, fields: [] };
        } else {
          if (frames.length + 1 > maxDepth) {
            throw new Error(`PlutusData CBOR decode exceeded maxDepth=${maxDepth}`);
          }
          frames.push({ kind: "constr", tag: constrTag, remaining: len, items: [] });
          continue;
        }
      } else {
        throw new Error(`Unsupported PlutusData CBOR tag: #6.${tag.toString()}`);
      }
    } else {
      throw new Error(`Unsupported PlutusData CBOR major type: ${head.major}`);
    }

    const finished = completeValue(leaf);
    if (finished !== null) {
      return { value: finished, bytesRead: reader.offset - startOffset };
    }
  }
}

export function decodePlutusData(
  bytes: Uint8Array,
  options?: CborDecodeOptions,
): PlutusData {
  const { value, bytesRead } = decodePlutusDataWithOffset(bytes, 0, options);
  if (bytesRead !== bytes.length) {
    throw new Error(`Trailing CBOR bytes: consumed ${bytesRead} of ${bytes.length}`);
  }
  return value;
}

export function decodePlutusDataHex(
  hex: string,
  options?: CborDecodeOptions,
): PlutusData {
  return decodePlutusData(hexToBytes(hex), options);
}

type SkipFrame =
  | { readonly kind: "definite"; remaining: number }
  | { readonly kind: "indefArray" }
  | { readonly kind: "indefMap"; expectingValue: boolean }
  | { readonly kind: "tag" };

/**
 * Skip exactly one CBOR item starting at `startOffset` iteratively (zero recursion),
 * returning its raw byte slice WITHOUT decoding its contents!
 * Used by opaque-body recovery projectors (`projectRequestRecovery`, `projectValuationClaims`).
 */
export function skipCborItemRaw(
  bytes: Uint8Array,
  startOffset: number,
  options: CborDecodeOptions = {},
): { readonly raw: Uint8Array; readonly nextOffset: number } {
  const { maxDepth, maxNodes } = validateCborLimits(options);
  validateStartOffset(bytes, startOffset);
  const reader = new ByteReader(bytes);
  reader.offset = startOffset;

  const frames: SkipFrame[] = [];
  let nodes = 0;

  const countNode = () => {
    nodes++;
    if (nodes > maxNodes) {
      throw new Error(`CBOR skip exceeded maxNodes=${maxNodes}`);
    }
  };

  const completeItem = (): boolean => {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "tag") {
        frames.pop();
        continue;
      }
      if (top.kind === "definite") {
        top.remaining--;
        if (top.remaining === 0) {
          frames.pop();
          continue;
        }
        return false;
      }
      if (top.kind === "indefArray") {
        return false;
      }
      top.expectingValue = !top.expectingValue;
      return false;
    }
    return true;
  };

  while (true) {
    if (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      const canBreak =
        top.kind === "indefArray" ||
        (top.kind === "indefMap" && !top.expectingValue);
      if (canBreak && reader.peekByte() === 0xff) {
        reader.readByte();
        frames.pop();
        if (completeItem()) {
          return {
            raw: bytes.subarray(startOffset, reader.offset),
            nextOffset: reader.offset,
          };
        }
        continue;
      }
    }

    if (frames.length > maxDepth) {
      throw new Error(`CBOR skip exceeded maxDepth=${maxDepth}`);
    }
    countNode();

    const head = reader.readHead();
    if (head.major === 0 || head.major === 1) {
      if (head.ai === 31) {
        throw new Error(`Invalid indefinite major ${head.major}`);
      }
    } else if (head.major === 7) {
      if (head.ai === 31) {
        throw new Error("Unexpected CBOR break byte (0xff)");
      }
      if (head.ai === 24 && head.arg < 32n) {
        throw new Error(`Invalid CBOR simple value encoding: ai=24, arg=${head.arg.toString()}`);
      }
    } else if (head.major === 2 || head.major === 3) {
      if (head.ai === 31) {
        while (reader.peekByte() !== 0xff) {
          countNode();
          const ch = reader.readHead();
          if (ch.major !== head.major || ch.ai === 31) {
            throw new Error("Invalid chunk inside indefinite string");
          }
          if (ch.arg > BigInt(reader.remaining())) {
            throw new Error(`Unexpected end of CBOR input reading ${ch.arg.toString()} bytes`);
          }
          reader.readSlice(Number(ch.arg));
        }
        reader.readByte();
      } else {
        if (head.arg > BigInt(reader.remaining())) {
          throw new Error(`Unexpected end of CBOR input reading ${head.arg.toString()} bytes`);
        }
        reader.readSlice(Number(head.arg));
      }
    } else if (head.major === 4) {
      if (head.ai === 31) {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`CBOR skip exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "indefArray" });
        continue;
      }
      if (head.arg > BigInt(reader.remaining())) {
        throw new Error(`CBOR array length ${head.arg.toString()} exceeds remaining input`);
      }
      const len = Number(head.arg);
      if (len > 0) {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`CBOR skip exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "definite", remaining: len });
        continue;
      }
    } else if (head.major === 5) {
      if (head.ai === 31) {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`CBOR skip exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "indefMap", expectingValue: false });
        continue;
      }
      if (head.arg * 2n > BigInt(reader.remaining())) {
        throw new Error(`CBOR map length ${head.arg.toString()} exceeds remaining input`);
      }
      const pairs = Number(head.arg);
      if (pairs > 0) {
        if (frames.length + 1 > maxDepth) {
          throw new Error(`CBOR skip exceeded maxDepth=${maxDepth}`);
        }
        frames.push({ kind: "definite", remaining: pairs * 2 });
        continue;
      }
    } else if (head.major === 6) {
      if (head.ai === 31) {
        throw new Error("Invalid indefinite CBOR tag (0xdf)");
      }
      if (frames.length + 1 > maxDepth) {
        throw new Error(`CBOR skip exceeded maxDepth=${maxDepth}`);
      }
      frames.push({ kind: "tag" });
      continue;
    } else {
      throw new Error(`Unsupported CBOR major type: ${head.major}`);
    }

    if (completeItem()) {
      return {
        raw: bytes.subarray(startOffset, reader.offset),
        nextOffset: reader.offset,
      };
    }
  }
}
