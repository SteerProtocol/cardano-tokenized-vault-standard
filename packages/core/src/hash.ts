// SHA-256 & HMAC-SHA256 helpers backed by audited `@noble/hashes`.
// Pure JS, synchronous, works identically in Node, browsers (including non-HTTPS dev origins), and edge workers.

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "./cbor.ts";

/** Compute SHA-256 digest of bytes or UTF-8 string. */
export function sha256(input: Uint8Array | string): Uint8Array {
  return nobleSha256(typeof input === "string" ? utf8ToBytes(input) : input);
}

/** Compute lowercase hex SHA-256 digest of bytes or UTF-8 string. */
export function sha256Hex(input: Uint8Array | string): string {
  return bytesToHex(sha256(input));
}

/** Compute HMAC-SHA256 MAC using bytes or UTF-8 string key and message. */
export function hmacSha256(key: Uint8Array | string, message: Uint8Array | string): Uint8Array {
  const keyBytes = typeof key === "string" ? utf8ToBytes(key) : key;
  const msgBytes = typeof message === "string" ? utf8ToBytes(message) : message;
  return hmac(nobleSha256, keyBytes, msgBytes);
}

/** Compute lowercase hex HMAC-SHA256 MAC using bytes or UTF-8 string key and message. */
export function hmacSha256Hex(key: Uint8Array | string, message: Uint8Array | string): string {
  return bytesToHex(hmacSha256(key, message));
}
