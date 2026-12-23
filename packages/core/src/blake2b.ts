// RFC 7693 Blake2b (Blake2b-224 & Blake2b-256) backed by audited `@noble/hashes`.
// Browser/edge-safe: zero Node built-ins, zero WASM.

import { blake2b as nobleBlake2b } from "@noble/hashes/blake2.js";
import { bytesToHex } from "./cbor.ts";

export function blake2b(input: Uint8Array, outLenBytes: number): Uint8Array {
  if (!Number.isInteger(outLenBytes) || outLenBytes < 1 || outLenBytes > 64) {
    throw new Error(`Invalid Blake2b output length: ${outLenBytes}`);
  }
  return nobleBlake2b(input, { dkLen: outLenBytes });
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
