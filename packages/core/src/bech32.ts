// BIP-173 Bech32 codec backed by audited `@scure/base` (Cardano CIP-5 / CIP-19:
// supports addresses > 90 chars up to a bounded 1023-char ceiling).
// Browser/edge-safe: zero Node built-ins, zero WASM.

import { bech32 } from "@scure/base";

const CARDANO_BECH32_MAX_LENGTH = 1023;

function assertAsciiPrintable(raw: string, label: string): void {
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 33 || c > 126) {
      throw new Error(`Invalid Bech32 ${label} character code: ${c}`);
    }
  }
}

/** Encode raw bytes as a BIP-173 Bech32 string (supports CIP-5 / CIP-19 addresses > 90 chars). */
export function bech32Encode(hrp: string, dataBytes: Uint8Array): string {
  if (hrp.length < 1 || hrp.length > 83) {
    throw new Error(`Invalid Bech32 HRP length: ${hrp.length}`);
  }
  // Validate raw ASCII 33..126 BEFORE lowercasing so Unicode case-fold chars like U+212A (Kelvin) fail closed
  assertAsciiPrintable(hrp, "HRP");
  const lowerHrp = hrp.toLowerCase();
  return bech32.encode(lowerHrp, bech32.toWords(dataBytes), CARDANO_BECH32_MAX_LENGTH);
}

/** Decode a BIP-173 Bech32 string (supports CIP-5 / CIP-19 Cardano addresses > 90 chars). */
export function bech32Decode(str: string): { readonly hrp: string; readonly bytes: Uint8Array } {
  if (str.length < 8) {
    throw new Error("Invalid Bech32 string: too short");
  }
  // Validate raw ASCII 33..126 BEFORE delegating so non-ASCII Unicode fold chars (e.g. U+212A) fail closed
  assertAsciiPrintable(str, "input");
  const decoded = bech32.decode(str as `${string}1${string}`, CARDANO_BECH32_MAX_LENGTH);
  if (decoded.prefix.length < 1 || decoded.prefix.length > 83) {
    throw new Error(`Invalid Bech32 HRP length: ${decoded.prefix.length}`);
  }
  return {
    hrp: decoded.prefix,
    bytes: bech32.fromWords(decoded.words),
  };
}
