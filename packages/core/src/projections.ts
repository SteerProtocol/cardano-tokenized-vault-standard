// Opaque-body recovery & Valuation v1 projectors (CVS-ECOSYSTEM §5.2)
// Decodes ONLY the outer envelope + header, keeping opaque `economic_body` / `evidence` untouched as raw CBOR!
// STRICT: Zero Node globals, zero WASM.

import {
  bytesToHex,
  decodePlutusDataWithOffset,
  skipCborItemRaw,
  type CborDecodeOptions,
} from "./cbor.ts";
import { CVS_MAGIC_HEX, CVS_WIRE_VERSION, DATUM_TAGS } from "./constants.ts";
import { validPosixMs } from "./math.ts";
import type {
  Address,
  Credential,
  PlutusData,
  RecoveryHeader,
  RoleAuth,
} from "./types.ts";

export interface ProjectRequestOptions extends CborDecodeOptions {
  /**
   * When `true`, allows arbitrary `vaultId` byte lengths and out-of-range `deadlinePosixMs`
   * while still enforcing structural types, `RoleAuth`, and `Address` validity so emergency
   * `CancelRequest` tooling can project any UTxO that `request_guard.ak` allows cancelling.
   * Defaults to `false` (strict `wire.cddl` 28-byte `vaultId` and `validPosixMs` bounds).
   */
  readonly allowUnboundedRecoveryHeader?: boolean;
}

export interface ProjectedRequestRecovery {
  readonly magic: string;
  readonly wireVersion: number;
  readonly recovery: RecoveryHeader;
  /** Raw CBOR slice of `economic_body` — NEVER decoded so corrupted bodies remain 100% recoverable! */
  readonly rawEconomicBody: Uint8Array;
}

export interface ProjectedValuationEnvelope {
  readonly magic: string;
  readonly wireVersion: number;
  readonly claims: readonly PlutusData[];
  /** Raw CBOR slice of `evidence` — NEVER walked or re-decoded by consumers! */
  readonly rawEvidence: Uint8Array;
}

function readHeadAt(
  bytes: Uint8Array,
  startOffset: number,
): {
  readonly major: number;
  readonly ai: number;
  readonly arg: bigint;
  readonly nextOffset: number;
} {
  if (startOffset >= bytes.length) {
    throw new Error("Unexpected end of CBOR input");
  }
  let offset = startOffset;
  const initial = bytes[offset++]!;
  const major = initial >>> 5;
  const ai = initial & 0x1f;
  if (ai < 24) return { major, ai, arg: BigInt(ai), nextOffset: offset };
  if (ai === 24) {
    if (offset + 1 > bytes.length) throw new Error("Unexpected end of CBOR input");
    return { major, ai, arg: BigInt(bytes[offset]!), nextOffset: offset + 1 };
  }
  if (ai === 25) {
    if (offset + 2 > bytes.length) throw new Error("Unexpected end of CBOR input");
    const v = (bytes[offset]! << 8) | bytes[offset + 1]!;
    return { major, ai, arg: BigInt(v), nextOffset: offset + 2 };
  }
  if (ai === 26) {
    if (offset + 4 > bytes.length) throw new Error("Unexpected end of CBOR input");
    const v =
      ((bytes[offset]! << 24) >>> 0) +
      ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!);
    return { major, ai, arg: BigInt(v), nextOffset: offset + 4 };
  }
  if (ai === 27) {
    if (offset + 8 > bytes.length) throw new Error("Unexpected end of CBOR input");
    const arg = BigInt("0x" + bytesToHex(bytes.subarray(offset, offset + 8)));
    return { major, ai, arg, nextOffset: offset + 8 };
  }
  if (ai === 31) return { major, ai, arg: -1n, nextOffset: offset };
  throw new Error(`Unsupported CBOR additional info: ${ai}`);
}

function readConstrHeaderOffset(
  bytes: Uint8Array,
  expectedTag: number,
  expectedLen: number,
): { readonly offset: number; readonly isIndefinite: boolean } {
  if (bytes.length === 0) throw new Error("Empty CBOR buffer");
  const tagHead = readHeadAt(bytes, 0);
  if (tagHead.major !== 6 || tagHead.ai === 31) {
    throw new Error(`Expected CBOR tag (major 6), got major ${tagHead.major}`);
  }

  let offset = tagHead.nextOffset;
  let constrTag: number;
  if (tagHead.arg >= 121n && tagHead.arg <= 127n) {
    constrTag = Number(tagHead.arg - 121n);
  } else if (tagHead.arg >= 1280n && tagHead.arg <= 1400n) {
    constrTag = Number(tagHead.arg - 1280n + 7n);
  } else if (tagHead.arg === 102n) {
    const pairHead = readHeadAt(bytes, offset);
    if (pairHead.major !== 4 || pairHead.ai === 31 || pairHead.arg !== 2n) {
      throw new Error("Expected 2-element array for #6.102 general Constr");
    }
    offset = pairHead.nextOffset;
    const innerTagHead = readHeadAt(bytes, offset);
    if (innerTagHead.major !== 0 || innerTagHead.ai === 31) {
      throw new Error("Expected unsigned int tag inside #6.102 Constr");
    }
    if (innerTagHead.arg > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(
        `#6.102 Constr tag exceeds MAX_SAFE_INTEGER: ${innerTagHead.arg.toString()}`,
      );
    }
    constrTag = Number(innerTagHead.arg);
    offset = innerTagHead.nextOffset;
  } else {
    throw new Error(`Expected Constr tag ${expectedTag}, got CBOR tag #6.${tagHead.arg.toString()}`);
  }

  if (constrTag !== expectedTag) {
    throw new Error(`Expected Constr tag ${expectedTag}, got ${constrTag}`);
  }

  const arrHead = readHeadAt(bytes, offset);
  if (arrHead.major !== 4) {
    throw new Error("Expected array after Constr tag");
  }
  if (arrHead.ai === 31) {
    return { offset: arrHead.nextOffset, isIndefinite: true };
  }
  if (arrHead.arg !== BigInt(expectedLen)) {
    throw new Error(`Expected ${expectedLen} fields, got ${arrHead.arg.toString()}`);
  }
  return { offset: arrHead.nextOffset, isIndefinite: false };
}

function decodeCredentialPd(pd: PlutusData): Credential {
  if (pd.kind !== "constr" || pd.fields.length !== 1 || pd.fields[0]!.kind !== "bytes") {
    throw new Error("Invalid Credential PlutusData");
  }
  const hash = bytesToHex(pd.fields[0]!.value);
  if (hash.length !== 56) throw new Error(`Invalid Credential hash length: ${hash.length}`);
  if (pd.tag === 0) return { type: "VerificationKey", hash };
  if (pd.tag === 1) return { type: "Script", hash };
  throw new Error(`Unknown Credential tag: ${pd.tag}`);
}

function decodeAddressPd(pd: PlutusData): Address {
  if (pd.kind !== "constr" || pd.tag !== 0 || pd.fields.length !== 2) {
    throw new Error("Invalid Address PlutusData");
  }
  const paymentCredential = decodeCredentialPd(pd.fields[0]!);
  const stakeOpt = pd.fields[1]!;
  if (stakeOpt.kind !== "constr") throw new Error("Invalid stake Option");
  if (stakeOpt.tag === 1 && stakeOpt.fields.length === 0) {
    return { paymentCredential, stakeCredential: null };
  }
  if (stakeOpt.tag === 0 && stakeOpt.fields.length === 1) {
    const inner = stakeOpt.fields[0]!;
    if (inner.kind !== "constr" || inner.tag !== 0 || inner.fields.length !== 1) {
      throw new Error("Only Inline StakeCredential (tag 0) is permitted; Pointer rejected");
    }
    return {
      paymentCredential,
      stakeCredential: { type: "Inline", credential: decodeCredentialPd(inner.fields[0]!) },
    };
  }
  throw new Error("Invalid Address stake_credential Option");
}

function decodeRoleAuthPd(pd: PlutusData): RoleAuth {
  if (pd.kind !== "constr") throw new Error("Invalid RoleAuth PlutusData");
  if (pd.tag === 0 && pd.fields.length === 1 && pd.fields[0]!.kind === "bytes") {
    if (pd.fields[0]!.value.length !== 28) {
      throw new Error(`Invalid RoleAuth.Key vkh length: ${pd.fields[0]!.value.length}`);
    }
    return { kind: "Key", vkh: bytesToHex(pd.fields[0]!.value) };
  }
  if (pd.tag === 1 && pd.fields.length === 1 && pd.fields[0]!.kind === "bytes") {
    if (pd.fields[0]!.value.length !== 28) {
      throw new Error(
        `Invalid RoleAuth.WithdrawScript scriptHash length: ${pd.fields[0]!.value.length}`,
      );
    }
    return { kind: "WithdrawScript", scriptHash: bytesToHex(pd.fields[0]!.value) };
  }
  if (
    pd.tag === 2 &&
    pd.fields.length === 2 &&
    pd.fields[0]!.kind === "bytes" &&
    pd.fields[1]!.kind === "bytes"
  ) {
    if (pd.fields[0]!.value.length !== 28) {
      throw new Error(
        `Invalid RoleAuth.CapabilityNft policy length: ${pd.fields[0]!.value.length}`,
      );
    }
    if (pd.fields[1]!.value.length > 32) {
      throw new Error(
        `Invalid RoleAuth.CapabilityNft name length: ${pd.fields[1]!.value.length}`,
      );
    }
    return {
      kind: "CapabilityNft",
      policy: bytesToHex(pd.fields[0]!.value),
      name: bytesToHex(pd.fields[1]!.value),
    };
  }
  throw new Error(`Invalid RoleAuth constructor tag=${pd.tag}`);
}

function decodeRecoveryHeaderPd(pd: PlutusData, allowUnbounded = false): RecoveryHeader {
  if (pd.kind !== "constr" || pd.tag !== 0 || pd.fields.length !== 4) {
    throw new Error("Invalid RecoveryHeader PlutusData");
  }
  const [vid, ctrl, refAddr, deadline] = pd.fields;
  if (vid!.kind !== "bytes" || deadline!.kind !== "int") {
    throw new Error("Invalid RecoveryHeader field types");
  }
  if (!allowUnbounded) {
    if (vid!.value.length !== 28) {
      throw new Error(`Invalid RecoveryHeader vaultId length: ${vid!.value.length}`);
    }
    if (!validPosixMs(deadline!.value)) {
      throw new Error(`Invalid RecoveryHeader deadlinePosixMs: ${deadline!.value.toString()}`);
    }
  }
  return {
    vaultId: bytesToHex(vid!.value),
    controller: decodeRoleAuthPd(ctrl!),
    refundAddress: decodeAddressPd(refAddr!),
    deadlinePosixMs: deadline!.value,
  };
}

/**
 * Opaque-body `RequestDatum` (Tag 2) projector:
 * Decodes ONLY `[magic, wire_version, recovery]` and skips `economic_body` as raw CBOR bytes,
 * guaranteeing malformed or non-PlutusData economic bodies remain 100% recoverable!
 */
export function projectRequestRecovery(
  cbor: Uint8Array,
  options?: ProjectRequestOptions,
): ProjectedRequestRecovery {
  const header = readConstrHeaderOffset(cbor, DATUM_TAGS.RequestDatum, 4);
  let offset = header.offset;
  const magicRes = decodePlutusDataWithOffset(cbor, offset, options);
  offset += magicRes.bytesRead;
  const verRes = decodePlutusDataWithOffset(cbor, offset, options);
  offset += verRes.bytesRead;
  const recRes = decodePlutusDataWithOffset(cbor, offset, options);
  offset += recRes.bytesRead;
  const bodySkip = skipCborItemRaw(cbor, offset, options);
  let endOffset = bodySkip.nextOffset;
  if (header.isIndefinite) {
    if (endOffset >= cbor.length || cbor[endOffset] !== 0xff) {
      throw new Error("Expected closing 0xff break after indefinite RequestDatum fields");
    }
    endOffset += 1;
  }
  if (endOffset !== cbor.length) {
    throw new Error(`Trailing CBOR bytes in RequestDatum: consumed ${endOffset} of ${cbor.length}`);
  }

  if (magicRes.value.kind !== "bytes" || bytesToHex(magicRes.value.value) !== CVS_MAGIC_HEX) {
    throw new Error("Invalid RequestDatum magic");
  }
  if (verRes.value.kind !== "int" || verRes.value.value !== BigInt(CVS_WIRE_VERSION)) {
    throw new Error("Invalid RequestDatum wire_version");
  }

  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    recovery: decodeRecoveryHeaderPd(recRes.value, options?.allowUnboundedRecoveryHeader === true),
    rawEconomicBody: bodySkip.raw.slice(),
  };
}

/**
 * Opaque-evidence `ValuationEnvelope` (Tag 0) projector:
 * Decodes ONLY `[magic, wire_version, claims]` and skips opaque `evidence` without walking it!
 */
export function projectValuationClaims(
  cbor: Uint8Array,
  options?: CborDecodeOptions,
): ProjectedValuationEnvelope {
  const header = readConstrHeaderOffset(cbor, 0, 4);
  let offset = header.offset;
  const magicRes = decodePlutusDataWithOffset(cbor, offset, options);
  offset += magicRes.bytesRead;
  const verRes = decodePlutusDataWithOffset(cbor, offset, options);
  offset += verRes.bytesRead;
  const claimsRes = decodePlutusDataWithOffset(cbor, offset, options);
  offset += claimsRes.bytesRead;
  const evidenceSkip = skipCborItemRaw(cbor, offset, options);
  let endOffset = evidenceSkip.nextOffset;
  if (header.isIndefinite) {
    if (endOffset >= cbor.length || cbor[endOffset] !== 0xff) {
      throw new Error("Expected closing 0xff break after indefinite ValuationEnvelope fields");
    }
    endOffset += 1;
  }
  if (endOffset !== cbor.length) {
    throw new Error(
      `Trailing CBOR bytes in ValuationEnvelope: consumed ${endOffset} of ${cbor.length}`,
    );
  }

  if (magicRes.value.kind !== "bytes" || bytesToHex(magicRes.value.value) !== CVS_MAGIC_HEX) {
    throw new Error("Invalid ValuationEnvelope magic");
  }
  if (verRes.value.kind !== "int" || verRes.value.value !== BigInt(CVS_WIRE_VERSION)) {
    throw new Error("Invalid ValuationEnvelope wire_version");
  }
  if (claimsRes.value.kind !== "list") {
    throw new Error("Expected list for ValuationEnvelope.claims");
  }

  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    claims: claimsRes.value.items,
    rawEvidence: evidenceSkip.raw.slice(),
  };
}
