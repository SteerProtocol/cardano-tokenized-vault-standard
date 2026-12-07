// Pure-TypeScript RFC 7693 Blake2b (Blake2b-224 & Blake2b-256)
// STRICT: Zero Node globals, zero WASM — runs identically in browsers, Workers, Deno, Bun, and Node.

import { bytesToHex } from "./cbor.ts";

const IV = new BigUint64Array([
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
]);

const SIGMA: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

const MASK64 = 0xffffffffffffffffn;

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

function compress(
  h: BigUint64Array,
  block: Uint8Array,
  tLow: bigint,
  tHigh: bigint,
  last: boolean,
): void {
  const m = new BigUint64Array(16);
  for (let i = 0; i < 16; i++) {
    const o = i * 8;
    m[i] =
      BigInt(block[o]!) |
      (BigInt(block[o + 1]!) << 8n) |
      (BigInt(block[o + 2]!) << 16n) |
      (BigInt(block[o + 3]!) << 24n) |
      (BigInt(block[o + 4]!) << 32n) |
      (BigInt(block[o + 5]!) << 40n) |
      (BigInt(block[o + 6]!) << 48n) |
      (BigInt(block[o + 7]!) << 56n);
  }

  const v = new BigUint64Array(16);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i]!;
    v[i + 8] = IV[i]!;
  }
  v[12] = (v[12]! ^ tLow) & MASK64;
  v[13] = (v[13]! ^ tHigh) & MASK64;
  if (last) {
    v[14] = (v[14]! ^ MASK64) & MASK64;
  }

  const mix = (a: number, b: number, c: number, d: number, x: bigint, y: bigint) => {
    v[a] = (v[a]! + v[b]! + x) & MASK64;
    v[d] = rotr64(v[d]! ^ v[a]!, 32n);
    v[c] = (v[c]! + v[d]!) & MASK64;
    v[b] = rotr64(v[b]! ^ v[c]!, 24n);
    v[a] = (v[a]! + v[b]! + y) & MASK64;
    v[d] = rotr64(v[d]! ^ v[a]!, 16n);
    v[c] = (v[c]! + v[d]!) & MASK64;
    v[b] = rotr64(v[b]! ^ v[c]!, 63n);
  };

  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r]!;
    mix(0, 4, 8, 12, m[s[0]!]!, m[s[1]!]!);
    mix(1, 5, 9, 13, m[s[2]!]!, m[s[3]!]!);
    mix(2, 6, 10, 14, m[s[4]!]!, m[s[5]!]!);
    mix(3, 7, 11, 15, m[s[6]!]!, m[s[7]!]!);
    mix(0, 5, 10, 15, m[s[8]!]!, m[s[9]!]!);
    mix(1, 6, 11, 12, m[s[10]!]!, m[s[11]!]!);
    mix(2, 7, 8, 13, m[s[12]!]!, m[s[13]!]!);
    mix(3, 4, 9, 14, m[s[14]!]!, m[s[15]!]!);
  }

  for (let i = 0; i < 8; i++) {
    h[i] = (h[i]! ^ v[i]! ^ v[i + 8]!) & MASK64;
  }
}

export function blake2b(input: Uint8Array, outLenBytes: number): Uint8Array {
  if (!Number.isInteger(outLenBytes) || outLenBytes < 1 || outLenBytes > 64) {
    throw new Error(`Invalid Blake2b output length: ${outLenBytes}`);
  }
  const h = new BigUint64Array(IV);
  // Parameter block word 0: fanout=1, depth=1, digest_length=outLenBytes -> 0x01010000 ^ outLenBytes
  h[0] = (h[0]! ^ 0x01010000n ^ BigInt(outLenBytes)) & MASK64;

  const block = new Uint8Array(128);
  let offset = 0;
  let total = 0n;

  if (input.length === 0) {
    compress(h, block, 0n, 0n, true);
  } else {
    while (input.length - offset > 128) {
      block.set(input.subarray(offset, offset + 128), 0);
      offset += 128;
      total += 128n;
      compress(h, block, total & MASK64, total >> 64n, false);
    }
    const rem = input.length - offset;
    block.fill(0);
    block.set(input.subarray(offset, input.length), 0);
    total += BigInt(rem);
    compress(h, block, total & MASK64, total >> 64n, true);
  }

  const out = new Uint8Array(outLenBytes);
  for (let i = 0; i < outLenBytes; i++) {
    const word = h[i >>> 3]!;
    out[i] = Number((word >> BigInt((i & 7) * 8)) & 0xffn);
  }
  return out;
}

/** Cardano 28-byte script / credential hash (Blake2b-224). */
export function blake2b224(input: Uint8Array): Uint8Array {
  return blake2b(input, 28);
}

export function blake2b224Hex(input: Uint8Array): string {
  return bytesToHex(blake2b224(input));
}

/** Cardano 32-byte txBodyHash / datum hash / auxiliary_data_hash (Blake2b-256). */
export function blake2b256(input: Uint8Array): Uint8Array {
  return blake2b(input, 32);
}

export function blake2b256Hex(input: Uint8Array): string {
  return bytesToHex(blake2b256(input));
}
