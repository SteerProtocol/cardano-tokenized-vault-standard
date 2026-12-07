// Pure-TypeScript Iterative Conway Transaction CBOR Decoder & Canonical Encoder (CVS-ECOSYSTEM §5.2–§5.3).
// - Strictly iterative (zero recursion), bounded depth/node limits, zero Node globals, zero WASM.
// - Full Cardano Conway CDDL body (keys 0..22), witness set (keys 0..7), and auxiliary data (3 forms).
// - Hardware-wallet canonical CBOR pre-checks (minimal RFC 8949 heads, zero duplicate map keys,
//   Conway #6.258 nonempty sets, canonical Plutus Data tags & <=64B bounded_bytes).
// - CIP-19 Shelley/Conway address & reward account codecs (rejects Pointer & Byron addresses).

import {
  blake2b224Hex,
  blake2b256Hex,
  bytesToHex,
  bytesToUtf8,
  compareBytes,
  compareOutRef,
  concatBytes,
  decodePlutusData,
  encodePlutusData,
  hexToBytes,
  utf8ToBytes,
  type Address,
  type Credential,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";

// ----------------------------------------------------------------------------
// Constants & Limits
// ----------------------------------------------------------------------------

const DEFAULT_MAX_DEPTH = 64;
const DEFAULT_MAX_NODES = 16_384;
const MAX_U64 = (1n << 64n) - 1n;
const MIN_NEG_INT64 = -(1n << 64n);
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const CHUNK_LIMIT = 64;

export type CardanoNetworkId = 0 | 1; // 0 = Testnet (Preprod/Preview), 1 = Mainnet

export interface SlotConfig {
  readonly zeroTimeMs: bigint;
  readonly zeroSlot: bigint;
  readonly slotLengthMs: bigint;
}

export const CARDANO_SLOT_CONFIGS: Readonly<Record<"mainnet" | "preprod" | "preview", SlotConfig>> = {
  mainnet: { zeroTimeMs: 1596059091000n, zeroSlot: 4492800n, slotLengthMs: 1000n },
  preprod: { zeroTimeMs: 1655769600000n, zeroSlot: 86400n, slotLengthMs: 1000n },
  preview: { zeroTimeMs: 1666656000000n, zeroSlot: 0n, slotLengthMs: 1000n },
};

function assertValidSlotConfig(cfg: SlotConfig): void {
  if (cfg.slotLengthMs <= 0n) {
    throw new Error(`Invalid SlotConfig.slotLengthMs: ${cfg.slotLengthMs}`);
  }
}

/**
 * Convert POSIX milliseconds to Cardano slot number.
 * - `roundUp = false` (default, floor): largest slot starting `<= posixMs` (use for `validTo`).
 * - `roundUp = true` (ceil): smallest slot starting `>= posixMs` (use for `validFrom`).
 */
export function posixMsToSlot(
  posixMs: bigint,
  cfg: SlotConfig,
  roundUp = false,
): bigint {
  assertValidSlotConfig(cfg);
  const delta = posixMs - cfg.zeroTimeMs;
  if (delta < 0n) {
    throw new Error(`POSIX timestamp ${posixMs} precedes slot zero time ${cfg.zeroTimeMs}`);
  }
  if (roundUp) {
    return cfg.zeroSlot + (delta + cfg.slotLengthMs - 1n) / cfg.slotLengthMs;
  }
  return cfg.zeroSlot + delta / cfg.slotLengthMs;
}

/**
 * Convert a Cardano slot number to its exact start POSIX millisecond timestamp.
 */
export function slotToPosixMs(slot: bigint, cfg: SlotConfig): bigint {
  assertValidSlotConfig(cfg);
  if (slot < cfg.zeroSlot) {
    throw new Error(`Slot ${slot} precedes zeroSlot ${cfg.zeroSlot}`);
  }
  return cfg.zeroTimeMs + (slot - cfg.zeroSlot) * cfg.slotLengthMs;
}

/**
 * Snap an arbitrary `[lowerMs, upperMs)` POSIX millisecond interval inward to exact
 * Cardano slot boundaries (`ceil` for `validFrom`, `floor` for `validTo`) so that
 * `[validFromMs, validToMs) ⊆ [lowerMs, upperMs)` with 0ms Plutus V3 drift.
 */
export function snapValidityRangeToSlots(
  lowerMs: bigint,
  upperMs: bigint,
  cfg: SlotConfig,
): {
  readonly validFromSlot: bigint;
  readonly validToSlot: bigint;
  readonly validFromMs: bigint;
  readonly validToMs: bigint;
} {
  const validFromSlot = posixMsToSlot(lowerMs, cfg, true);
  const validToSlot = posixMsToSlot(upperMs, cfg, false);
  if (validFromSlot >= validToSlot) {
    throw new Error(
      `Snapped validity range is empty: validFromSlot (${validFromSlot}) >= validToSlot (${validToSlot})`,
    );
  }
  return {
    validFromSlot,
    validToSlot,
    validFromMs: slotToPosixMs(validFromSlot, cfg),
    validToMs: slotToPosixMs(validToSlot, cfg),
  };
}

// Pure zero-dep BIP-173 Bech32 encoder (Cardano CIP-5 / CIP-19: no 90-char ceiling)
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) {
        chk ^= BECH32_GEN[i]!;
      }
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

export function bech32Encode(hrp: string, dataBytes: Uint8Array): string {
  if (hrp.length < 1 || hrp.length > 83) {
    throw new Error(`Invalid Bech32 HRP length: ${hrp.length}`);
  }
  const lowerHrp = hrp.toLowerCase();
  for (let i = 0; i < lowerHrp.length; i++) {
    const c = lowerHrp.charCodeAt(i);
    if (c < 33 || c > 126) {
      throw new Error(`Invalid Bech32 HRP character code: ${c}`);
    }
  }
  const data5: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of dataBytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data5.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) {
    data5.push((acc << (5 - bits)) & 31);
  }
  const values = [...bech32HrpExpand(lowerHrp), ...data5, 0, 0, 0, 0, 0, 0];
  const polymod = bech32Polymod(values) ^ 1;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i++) {
    checksum.push((polymod >>> (5 * (5 - i))) & 31);
  }
  let res = `${lowerHrp}1`;
  for (const v of data5) res += BECH32_CHARSET[v]!;
  for (const v of checksum) res += BECH32_CHARSET[v]!;
  return res;
}

function compareCborBytesCanonical(a: Uint8Array, b: Uint8Array): number {
  return a.length !== b.length ? a.length - b.length : compareBytes(a, b);
}

function dedupAndSortCborItems(items: readonly Uint8Array[]): readonly Uint8Array[] {
  const byHex = new Map<string, Uint8Array>();
  for (const item of items) {
    byHex.set(bytesToHex(item), item);
  }
  return [...byHex.values()].sort(compareCborBytesCanonical);
}

export type ConwayRedeemerTag = "spend" | "mint" | "cert" | "withdraw" | "vote" | "propose";

const REDEEMER_TAG_BY_NUM: readonly ConwayRedeemerTag[] = [
  "spend",
  "mint",
  "cert",
  "withdraw",
  "vote",
  "propose",
];

const REDEEMER_NUM_BY_TAG: Readonly<Record<ConwayRedeemerTag, number>> = {
  spend: 0,
  mint: 1,
  cert: 2,
  withdraw: 3,
  vote: 4,
  propose: 5,
};

export interface ConwayCborOptions {
  /** Enforce strict hardware-wallet canonical CBOR rules (default: true). */
  readonly strictCanonical?: boolean;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

// ----------------------------------------------------------------------------
// Decoded Domain Types
// ----------------------------------------------------------------------------

export interface DecodedAddress {
  readonly networkId: CardanoNetworkId;
  readonly address: Address;
}

export interface DecodedRewardAccount {
  readonly networkId: CardanoNetworkId;
  readonly credential: Credential;
}

export interface Value {
  readonly lovelace: bigint;
  /** `${policyHex}.${assetNameHex}` -> positive quantity */
  readonly assets: Readonly<Record<string, bigint>>;
}

export type DecodedValue = Value;

export interface DecodedReferenceScript {
  readonly version: 0 | 1 | 2 | 3;
  readonly hash: Hash28;
  readonly cborHex: HexString;
}

export interface DecodedTxOutput {
  readonly networkId: CardanoNetworkId;
  readonly address: Address;
  readonly addressHex: HexString;
  readonly value: Value;
  readonly datumHash: Hash32 | null;
  readonly inlineDatum: PlutusData | null;
  readonly inlineDatumCborHex: HexString | null;
  readonly referenceScript: DecodedReferenceScript | null;
  readonly referenceScriptHash: Hash28 | null;
  readonly format: "shelley" | "post-alonzo";
}

export type DecodedCertificate =
  | {
      readonly kind: "RegisterCredential";
      readonly credential: Credential;
      readonly deposit: bigint | null;
      readonly rawTag: 0 | 7;
    }
  | {
      readonly kind: "UnregisterCredential";
      readonly credential: Credential;
      readonly deposit: bigint | null;
      readonly rawTag: 1 | 8;
    }
  | {
      readonly kind: "DelegatePool";
      readonly credential: Credential;
      readonly poolId: Hash28;
      readonly rawTag: 2;
    }
  | {
      readonly kind: "DelegateVote";
      readonly credential: Credential;
      readonly drep: string;
      readonly rawTag: 9;
    }
  | {
      readonly kind: "Other";
      readonly rawTag: number;
      readonly rawHex: HexString;
    };

export interface DecodedWithdrawal {
  readonly networkId: CardanoNetworkId;
  readonly rewardAccountHex: HexString;
  readonly credential: Credential;
  readonly lovelace: bigint;
}

export interface DecodedConwayTxBody {
  readonly inputs: readonly OutputReference[];
  readonly outputs: readonly DecodedTxOutput[];
  readonly feeLovelace: bigint;
  readonly ttl: bigint | null;
  readonly certificates: readonly DecodedCertificate[];
  readonly withdrawals: readonly DecodedWithdrawal[];
  readonly auxiliaryDataHash: Hash32 | null;
  readonly validityIntervalStart: bigint | null;
  /** `${policyHex}.${assetNameHex}` -> non-zero signed quantity */
  readonly mint: Readonly<Record<string, bigint>>;
  readonly scriptDataHash: Hash32 | null;
  readonly collateralInputs: readonly OutputReference[];
  readonly requiredSigners: readonly Hash28[];
  readonly networkId: CardanoNetworkId | null;
  readonly collateralReturn: DecodedTxOutput | null;
  readonly totalCollateral: bigint | null;
  readonly referenceInputs: readonly OutputReference[];
  readonly votingProceduresCount: number;
  readonly proposalProceduresCount: number;
  readonly currentTreasuryValue: bigint | null;
  readonly donationLovelace: bigint | null;
  readonly rawBodyHex: HexString;
  readonly txBodyHash: Hash32;
}

export interface DecodedVkeyWitness {
  readonly vkeyHex: HexString;
  readonly signatureHex: HexString;
}

export interface DecodedRedeemer {
  readonly tag: ConwayRedeemerTag;
  readonly tagNum: number;
  readonly index: number;
  readonly data: PlutusData;
  readonly rawDataHex: HexString;
  readonly exUnits: { readonly mem: bigint; readonly steps: bigint };
}

export interface DecodedWitnessSet {
  readonly vkeyWitnesses: readonly DecodedVkeyWitness[];
  readonly nativeScriptHashes: readonly Hash28[];
  readonly bootstrapWitnessCount: number;
  readonly plutusV1ScriptHashes: readonly Hash28[];
  readonly plutusV2ScriptHashes: readonly Hash28[];
  readonly plutusV3ScriptHashes: readonly Hash28[];
  readonly plutusDataCount: number;
  readonly redeemers: readonly DecodedRedeemer[];
  /** Tamper-proof Blake2b-256 fingerprint over witness set keys 1..7 (invariant to Alonzo-array vs Conway-map redeemers). */
  readonly fingerprint: Hash32;
}

export interface DecodedAuxiliaryData {
  readonly format: "shelley" | "shelley-ma" | "conway-259";
  readonly labels: readonly number[];
  readonly hasAuxiliaryScripts: boolean;
  readonly rawAuxiliaryDataHex: HexString;
  readonly computedAuxiliaryDataHash: Hash32;
}

export interface DecodedConwayTransaction {
  readonly body: DecodedConwayTxBody;
  readonly witnessSet: DecodedWitnessSet;
  readonly isValid: boolean;
  readonly auxiliaryData: DecodedAuxiliaryData | null;
  readonly rawTxHex: HexString;
}

// ----------------------------------------------------------------------------
// CIP-19 Address & Reward Account Codecs
// ----------------------------------------------------------------------------

function assertNetworkId(net: number): asserts net is CardanoNetworkId {
  if (net !== 0 && net !== 1) {
    throw new Error(`Invalid Cardano network ID: ${net} (expected 0 or 1)`);
  }
}

function assertNetworkIdRuntime(networkId: CardanoNetworkId): void {
  if ((networkId as number) !== 0 && (networkId as number) !== 1) {
    throw new Error(`Invalid Cardano networkId: ${String(networkId)} (expected 0 or 1)`);
  }
}

/**
 * Exact Cardano Ledger `Ord RewardAccount` comparator (`cardano-ledger-core`):
 * 1. `networkId` ascending (`0 = Testnet < 1 = Mainnet`)
 * 2. `Credential` constructor order (`Script = 0` BEFORE `VerificationKey = 1`)
 * 3. 28-byte credential hash lexicographic ascending (`compareBytes`)
 *
 * NOTE: This differs from raw CIP-19 wire byte ordering (`0xe0` Key < `0xf0` Script) and MUST
 * be used when computing Plutus `Withdraw` redeemer indices. Wire CBOR map keys in `body.withdrawals`
 * still sort by raw wire bytes per RFC 8949.
 */
export function compareLedgerRewardAccount(
  a: DecodedRewardAccount,
  b: DecodedRewardAccount,
): number {
  if (a.networkId !== b.networkId) return a.networkId - b.networkId;
  const aOrd = a.credential.type === "Script" ? 0 : 1;
  const bOrd = b.credential.type === "Script" ? 0 : 1;
  if (aOrd !== bOrd) return aOrd - bOrd;
  return compareBytes(hexToBytes(a.credential.hash), hexToBytes(b.credential.hash));
}

export function decodeCardanoAddressHex(hex: HexString): DecodedAddress {
  const bytes = hexToBytes(hex);
  if (bytes.length < 1) {
    throw new Error("Invalid Cardano address: empty byte string");
  }
  const header = bytes[0]!;
  const typeNibble = header >>> 4;
  const netNibble = header & 0x0f;

  if (typeNibble === 0b1000) {
    throw new Error("Unsupported Cardano Byron address");
  }
  if (typeNibble === 0b0100 || typeNibble === 0b0101) {
    throw new Error("Unsupported Cardano Pointer address");
  }
  if (typeNibble === 0b1110 || typeNibble === 0b1111) {
    throw new Error("Cardano reward account cannot be used as a payment address");
  }
  assertNetworkId(netNibble);

  if (typeNibble === 0b0110 || typeNibble === 0b0111) {
    if (bytes.length !== 29) {
      throw new Error(`Invalid Enterprise address length: ${bytes.length} (expected 29)`);
    }
    const payHash = bytesToHex(bytes.subarray(1, 29));
    return {
      networkId: netNibble,
      address: {
        paymentCredential: {
          type: typeNibble === 0b0111 ? "Script" : "VerificationKey",
          hash: payHash,
        },
        stakeCredential: null,
      },
    };
  }

  if (typeNibble <= 0b0011) {
    if (bytes.length !== 57) {
      throw new Error(`Invalid Base address length: ${bytes.length} (expected 57)`);
    }
    const payIsScript = (typeNibble & 0b0001) !== 0;
    const stakeIsScript = (typeNibble & 0b0010) !== 0;
    const payHash = bytesToHex(bytes.subarray(1, 29));
    const stakeHash = bytesToHex(bytes.subarray(29, 57));
    return {
      networkId: netNibble,
      address: {
        paymentCredential: {
          type: payIsScript ? "Script" : "VerificationKey",
          hash: payHash,
        },
        stakeCredential: {
          type: "Inline",
          credential: {
            type: stakeIsScript ? "Script" : "VerificationKey",
            hash: stakeHash,
          },
        },
      },
    };
  }

  throw new Error(`Unsupported Cardano address type nibble: 0x${typeNibble.toString(16)}`);
}

export function decodeRewardAccountHex(hex: HexString): DecodedRewardAccount {
  const bytes = hexToBytes(hex);
  if (bytes.length !== 29) {
    throw new Error(`Invalid Cardano reward account length: ${bytes.length} (expected 29)`);
  }
  const header = bytes[0]!;
  const typeNibble = header >>> 4;
  const netNibble = header & 0x0f;
  assertNetworkId(netNibble);

  if (typeNibble !== 0b1110 && typeNibble !== 0b1111) {
    throw new Error(`Invalid Cardano reward account header nibble: 0x${typeNibble.toString(16)}`);
  }
  return {
    networkId: netNibble,
    credential: {
      type: typeNibble === 0b1111 ? "Script" : "VerificationKey",
      hash: bytesToHex(bytes.subarray(1, 29)),
    },
  };
}

/**
 * Encode a CVS `@cvs/core` `Address` into canonical Cardano Shelley/Conway address bytes (hex).
 * Header byte per CIP-19:
 * - bits 7..4: type nibble (0=base VK/VK, 1=base SC/VK, 2=base VK/SC, 3=base SC/SC, 6=enterprise VK, 7=enterprise SC)
 * - bits 3..0: network ID (0 = testnet, 1 = mainnet)
 */
export function encodeCardanoAddressHex(networkId: CardanoNetworkId, addr: Address): HexString {
  assertNetworkIdRuntime(networkId);
  const payIsScript = addr.paymentCredential.type === "Script";
  const payBytes = hexToBytes(addr.paymentCredential.hash);
  if (payBytes.length !== 28) {
    throw new Error(`Invalid payment credential hash length: ${payBytes.length}`);
  }
  if (addr.stakeCredential === null) {
    const out = new Uint8Array(29);
    out[0] = ((payIsScript ? 0b0111 : 0b0110) << 4) | networkId;
    out.set(payBytes, 1);
    return bytesToHex(out);
  }
  const stakeIsScript = addr.stakeCredential.credential.type === "Script";
  const stakeBytes = hexToBytes(addr.stakeCredential.credential.hash);
  if (stakeBytes.length !== 28) {
    throw new Error(`Invalid stake credential hash length: ${stakeBytes.length}`);
  }
  const typeNibble = (payIsScript ? 0b0001 : 0) | (stakeIsScript ? 0b0010 : 0);
  const out = new Uint8Array(57);
  out[0] = (typeNibble << 4) | networkId;
  out.set(payBytes, 1);
  out.set(stakeBytes, 29);
  return bytesToHex(out);
}

/**
 * Encode a CVS `@cvs/core` staking `Credential` into a Cardano CIP-19 reward address (hex).
 * Header byte: `0xe0 | networkId` (Key) or `0xf0 | networkId` (Script).
 */
export function encodeRewardAccountHex(networkId: CardanoNetworkId, cred: Credential): HexString {
  assertNetworkIdRuntime(networkId);
  const hashBytes = hexToBytes(cred.hash);
  if (hashBytes.length !== 28) {
    throw new Error(`Invalid staking credential hash length: ${hashBytes.length}`);
  }
  const out = new Uint8Array(29);
  out[0] = ((cred.type === "Script" ? 0b1111 : 0b1110) << 4) | networkId;
  out.set(hashBytes, 1);
  return bytesToHex(out);
}

// ----------------------------------------------------------------------------
// Low-Level Iterative CBOR Reader & Writer
// ----------------------------------------------------------------------------

interface CborHead {
  readonly major: number;
  readonly ai: number;
  readonly arg: bigint;
}

function validateLimits(opts: ConwayCborOptions): {
  readonly strictCanonical: boolean;
  readonly maxDepth: number;
  readonly maxNodes: number;
} {
  const strictCanonical = opts.strictCanonical ?? true;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw new Error(`Invalid CBOR maxDepth: ${maxDepth}`);
  }
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) {
    throw new Error(`Invalid CBOR maxNodes: ${maxNodes}`);
  }
  return { strictCanonical, maxDepth, maxNodes };
}

function beBytesToBigInt(bytes: Uint8Array): bigint {
  return bytes.length === 0 ? 0n : BigInt("0x" + bytesToHex(bytes));
}

class ConwayCborReader {
  readonly bytes: Uint8Array;
  offset: number;
  readonly strictCanonical: boolean;

  constructor(bytes: Uint8Array, strictCanonical: boolean, startOffset = 0) {
    this.bytes = bytes;
    this.strictCanonical = strictCanonical;
    this.offset = startOffset;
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
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.bytes.length) {
      throw new Error(`Unexpected end of CBOR input reading ${length} bytes`);
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readHead(checkMinimal = this.strictCanonical): CborHead {
    const initial = this.readByte();
    const major = initial >>> 5;
    const ai = initial & 0x1f;
    if (ai < 24) {
      return { major, ai, arg: BigInt(ai) };
    }
    if (ai === 24) {
      const v = this.readByte();
      if (major === 7) {
        if (v < 32) {
          throw new Error(`Invalid CBOR simple value encoding: major 7 ai=24 arg=${v}`);
        }
      } else if (checkMinimal && v < 24) {
        throw new Error(`Non-minimal CBOR integer head: ai=24 for value ${v}`);
      }
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 25) {
      const s = this.readSlice(2);
      const v = (s[0]! << 8) | s[1]!;
      if (major !== 7 && checkMinimal && v < 256) {
        throw new Error(`Non-minimal CBOR integer head: ai=25 for value ${v}`);
      }
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 26) {
      const s = this.readSlice(4);
      const v = ((s[0]! << 24) >>> 0) + ((s[1]! << 16) | (s[2]! << 8) | s[3]!);
      if (major !== 7 && checkMinimal && v < 65536) {
        throw new Error(`Non-minimal CBOR integer head: ai=26 for value ${v}`);
      }
      return { major, ai, arg: BigInt(v) };
    }
    if (ai === 27) {
      const s = this.readSlice(8);
      const v = beBytesToBigInt(s);
      if (major !== 7 && checkMinimal && v < 4294967296n) {
        throw new Error(`Non-minimal CBOR integer head: ai=27 for value ${v.toString()}`);
      }
      return { major, ai, arg: v };
    }
    if (ai === 31) {
      if (major === 0 || major === 1 || major === 6) {
        throw new Error(`Illegal indefinite CBOR head for major type ${major}`);
      }
      return { major, ai, arg: -1n };
    }
    throw new Error(`Unsupported CBOR additional info: ${ai}`);
  }

  readUInt(): bigint {
    const h = this.readHead();
    if (h.major !== 0 || h.ai === 31) {
      throw new Error(`Expected CBOR unsigned int (major 0), got major ${h.major}`);
    }
    return h.arg;
  }

  readSafeUInt(label = "uint"): number {
    const v = this.readUInt();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`CBOR ${label} exceeds MAX_SAFE_INTEGER: ${v.toString()}`);
    }
    return Number(v);
  }

  readSignedInt64(): bigint {
    const h = this.readHead();
    if (h.major === 0 && h.ai !== 31) return h.arg;
    if (h.major === 1 && h.ai !== 31) return -1n - h.arg;
    throw new Error(`Expected CBOR integer (major 0/1), got major ${h.major}`);
  }

  readBytes(
    expectedLen?: number,
    maxLen?: number,
    strictBytes = this.strictCanonical,
  ): Uint8Array {
    const h = this.readHead(strictBytes);
    if (h.major !== 2) {
      throw new Error(`Expected CBOR byte string (major 2), got major ${h.major}`);
    }
    let out: Uint8Array;
    if (h.ai === 31) {
      if (strictBytes) {
        throw new Error("Indefinite-length CBOR byte string forbidden in canonical mode");
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (this.peekByte() !== 0xff) {
        const ch = this.readHead(strictBytes);
        if (ch.major !== 2 || ch.ai === 31) {
          throw new Error("Invalid chunk inside indefinite CBOR byte string");
        }
        if (ch.arg > BigInt(this.remaining())) {
          throw new Error("Unexpected end of CBOR input in byte string chunk");
        }
        const len = Number(ch.arg);
        total += len;
        if (maxLen !== undefined && total > maxLen) {
          throw new Error(`CBOR byte string exceeds max length ${maxLen}`);
        }
        chunks.push(this.readSlice(len));
      }
      this.readByte(); // 0xff
      out = concatBytes(chunks);
    } else {
      if (h.arg > BigInt(this.remaining())) {
        throw new Error(`Unexpected end of CBOR input reading ${h.arg.toString()} bytes`);
      }
      const len = Number(h.arg);
      if (maxLen !== undefined && len > maxLen) {
        throw new Error(`CBOR byte string length ${len} exceeds max length ${maxLen}`);
      }
      out = this.readSlice(len);
    }
    if (expectedLen !== undefined && out.length !== expectedLen) {
      throw new Error(`Expected ${expectedLen}-byte CBOR byte string, got ${out.length}`);
    }
    return out;
  }

  readBool(): boolean {
    const b = this.readByte();
    if (b === 0xf4) return false;
    if (b === 0xf5) return true;
    throw new Error(`Expected CBOR boolean (0xf4/0xf5), got 0x${b.toString(16)}`);
  }

  /**
   * Read an array header, optionally requiring/allowing Conway `#6.258` nonempty_set tag.
   * Returns `{ length: number }` (definite) or `{ length: -1 }` (indefinite).
   */
  readArrayOrSetHeader(opts: {
    readonly requireSetTag: boolean;
    readonly allowSetTag: boolean;
    readonly requireNonEmpty: boolean;
    readonly label: string;
    readonly strictHead?: boolean;
  }): { readonly length: number; readonly hadSetTag: boolean } {
    const start = this.offset;
    const checkMinimal = opts.strictHead ?? this.strictCanonical;
    let h = this.readHead(checkMinimal);
    let hadSetTag = false;
    if (h.major === 6) {
      if (h.arg !== 258n || !opts.allowSetTag) {
        throw new Error(`Unexpected CBOR tag #6.${h.arg.toString()} for ${opts.label}`);
      }
      hadSetTag = true;
      h = this.readHead(checkMinimal);
    } else if (opts.requireSetTag) {
      throw new Error(
        `Missing required Conway #6.258 set tag for ${opts.label} at offset ${start}`,
      );
    }
    if (h.major !== 4) {
      throw new Error(`Expected CBOR array for ${opts.label}, got major ${h.major}`);
    }
    if (h.ai === 31) {
      if (this.strictCanonical) {
        throw new Error(`Indefinite-length CBOR array forbidden for ${opts.label} in canonical mode`);
      }
      if (opts.requireNonEmpty && this.peekByte() === 0xff) {
        throw new Error(`Conway nonempty_set ${opts.label} must not be empty`);
      }
      return { length: -1, hadSetTag };
    }
    if (h.arg > BigInt(this.remaining())) {
      throw new Error(`CBOR array length ${h.arg.toString()} for ${opts.label} exceeds input`);
    }
    const len = Number(h.arg);
    if (opts.requireNonEmpty && len === 0) {
      throw new Error(`Conway nonempty_set ${opts.label} must not be empty`);
    }
    return { length: len, hadSetTag };
  }

  readMapHeader(label: string): number {
    const h = this.readHead();
    if (h.major !== 5) {
      throw new Error(`Expected CBOR map for ${label}, got major ${h.major}`);
    }
    if (h.ai === 31) {
      if (this.strictCanonical) {
        throw new Error(`Indefinite-length CBOR map forbidden for ${label} in canonical mode`);
      }
      return -1;
    }
    if (h.arg * 2n > BigInt(this.remaining())) {
      throw new Error(`CBOR map length ${h.arg.toString()} for ${label} exceeds input`);
    }
    return Number(h.arg);
  }
}

class ConwayCborWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity = 512) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < needed) cap *= 2;
    const next = new Uint8Array(cap);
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

  writeHead(major: number, arg: bigint): void {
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

  writeUInt(v: bigint | number): void {
    const n = typeof v === "bigint" ? v : BigInt(v);
    if (n < 0n || n > MAX_U64) {
      throw new Error(`CBOR uint out of range: ${n.toString()}`);
    }
    this.writeHead(0, n);
  }

  writeSignedInt(v: bigint): void {
    if (v >= 0n) {
      this.writeUInt(v);
    } else {
      if (v < MIN_NEG_INT64) {
        throw new Error(`CBOR negative int64 out of range: ${v.toString()}`);
      }
      this.writeHead(1, -1n - v);
    }
  }

  writeByteString(bytes: Uint8Array): void {
    this.writeHead(2, BigInt(bytes.length));
    this.pushBytes(bytes);
  }

  writeTextString(str: string): void {
    const bytes = utf8ToBytes(str);
    this.writeHead(3, BigInt(bytes.length));
    this.pushBytes(bytes);
  }

  writeTag(tag: bigint | number): void {
    this.writeHead(6, typeof tag === "bigint" ? tag : BigInt(tag));
  }

  writeArrayHeader(len: number): void {
    this.writeHead(4, BigInt(len));
  }

  writeSetHeader(len: number): void {
    this.writeTag(258);
    this.writeHead(4, BigInt(len));
  }

  writeMapHeader(len: number): void {
    this.writeHead(5, BigInt(len));
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

// ----------------------------------------------------------------------------
// Strictly Iterative Generic CBOR Scanner (Canonical + Duplicate-Key Check)
// ----------------------------------------------------------------------------

type ScanFrame =
  | { readonly kind: "array"; remaining: number } // -1 for indefinite
  | {
      readonly kind: "map";
      remainingPairs: number; // -1 for indefinite
      expectingValue: boolean;
      keyStart: number;
      readonly seenKeys: Set<string>;
    }
  | { readonly kind: "tag" };

/**
 * Iteratively scans exactly one CBOR item starting at `reader.offset`, returning its raw byte slice.
 * Enforces:
 * - Bounded depth & node counts
 * - Valid RFC 8949 framing (no stray 0xff, no odd indefinite maps, valid UTF-8, valid chunked strings)
 * - Zero duplicate map keys at every nested map level!
 * - Minimal integer heads when `reader.strictCanonical === true`.
 */
function scanCborItemRaw(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
  allowIndefinite = false,
): Uint8Array {
  const startOffset = reader.offset;
  const frames: ScanFrame[] = [];
  let nodes = 0;
  const rejectIndefinite = reader.strictCanonical && !allowIndefinite;

  const countNode = () => {
    nodes++;
    if (nodes > maxNodes) {
      throw new Error(`CBOR scan exceeded maxNodes=${maxNodes}`);
    }
  };

  const finishItem = (): boolean => {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "tag") {
        frames.pop();
        continue;
      }
      if (top.kind === "array") {
        if (top.remaining > 0) {
          top.remaining--;
          if (top.remaining === 0) {
            frames.pop();
            continue;
          }
        }
        return false;
      }
      // map frame
      if (!top.expectingValue) {
        const keyHex = bytesToHex(reader.bytes.subarray(top.keyStart, reader.offset));
        if (top.seenKeys.has(keyHex)) {
          throw new Error(`Duplicate CBOR map key detected (key hex: ${keyHex})`);
        }
        top.seenKeys.add(keyHex);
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
      if (top.kind === "array" && top.remaining === -1 && reader.peekByte() === 0xff) {
        reader.readByte();
        frames.pop();
        if (finishItem()) {
          return reader.bytes.subarray(startOffset, reader.offset);
        }
        continue;
      }
      if (top.kind === "map" && top.remainingPairs === -1 && reader.peekByte() === 0xff) {
        if (top.expectingValue) {
          throw new Error("Odd number of items inside indefinite CBOR map");
        }
        reader.readByte();
        frames.pop();
        if (finishItem()) {
          return reader.bytes.subarray(startOffset, reader.offset);
        }
        continue;
      }
      if (top.kind === "map" && !top.expectingValue) {
        top.keyStart = reader.offset;
      }
    }

    if (frames.length > maxDepth) {
      throw new Error(`CBOR scan exceeded maxDepth=${maxDepth}`);
    }
    countNode();

    const head = reader.readHead();
    if (head.major === 0 || head.major === 1) {
      if (finishItem()) return reader.bytes.subarray(startOffset, reader.offset);
    } else if (head.major === 2 || head.major === 3) {
      if (head.ai === 31) {
        if (rejectIndefinite) {
          throw new Error(
            `Indefinite-length CBOR major ${head.major} string forbidden in canonical mode`,
          );
        }
        while (reader.peekByte() !== 0xff) {
          countNode();
          const ch = reader.readHead();
          if (ch.major !== head.major || ch.ai === 31) {
            throw new Error(`Invalid chunk in indefinite CBOR major ${head.major} string`);
          }
          if (ch.arg > BigInt(reader.remaining())) {
            throw new Error("Unexpected end of CBOR input in string chunk");
          }
          const slice = reader.readSlice(Number(ch.arg));
          if (head.major === 3) {
            bytesToUtf8(slice);
          }
        }
        reader.readByte();
      } else {
        if (head.arg > BigInt(reader.remaining())) {
          throw new Error("Unexpected end of CBOR input reading string");
        }
        const slice = reader.readSlice(Number(head.arg));
        if (head.major === 3) {
          bytesToUtf8(slice);
        }
      }
      if (finishItem()) return reader.bytes.subarray(startOffset, reader.offset);
    } else if (head.major === 4) {
      if (head.ai === 31) {
        if (rejectIndefinite) {
          throw new Error("Indefinite-length CBOR array forbidden in canonical mode");
        }
        if (frames.length + 1 > maxDepth) throw new Error(`CBOR scan exceeded maxDepth=${maxDepth}`);
        frames.push({ kind: "array", remaining: -1 });
      } else {
        if (head.arg > BigInt(reader.remaining())) {
          throw new Error("CBOR array length exceeds remaining input");
        }
        const len = Number(head.arg);
        if (len === 0) {
          if (finishItem()) return reader.bytes.subarray(startOffset, reader.offset);
        } else {
          if (frames.length + 1 > maxDepth) throw new Error(`CBOR scan exceeded maxDepth=${maxDepth}`);
          frames.push({ kind: "array", remaining: len });
        }
      }
    } else if (head.major === 5) {
      if (head.ai === 31) {
        if (rejectIndefinite) {
          throw new Error("Indefinite-length CBOR map forbidden in canonical mode");
        }
        if (frames.length + 1 > maxDepth) throw new Error(`CBOR scan exceeded maxDepth=${maxDepth}`);
        frames.push({
          kind: "map",
          remainingPairs: -1,
          expectingValue: false,
          keyStart: reader.offset,
          seenKeys: new Set(),
        });
      } else {
        if (head.arg * 2n > BigInt(reader.remaining())) {
          throw new Error("CBOR map length exceeds remaining input");
        }
        const len = Number(head.arg);
        if (len === 0) {
          if (finishItem()) return reader.bytes.subarray(startOffset, reader.offset);
        } else {
          if (frames.length + 1 > maxDepth) throw new Error(`CBOR scan exceeded maxDepth=${maxDepth}`);
          frames.push({
            kind: "map",
            remainingPairs: len,
            expectingValue: false,
            keyStart: reader.offset,
            seenKeys: new Set(),
          });
        }
      }
    } else if (head.major === 6) {
      if (frames.length + 1 > maxDepth) throw new Error(`CBOR scan exceeded maxDepth=${maxDepth}`);
      frames.push({ kind: "tag" });
    } else if (head.major === 7) {
      if (head.ai === 31) {
        throw new Error("Unexpected CBOR break code (0xff)");
      }
      if (finishItem()) return reader.bytes.subarray(startOffset, reader.offset);
    } else {
      throw new Error(`Unsupported CBOR major type: ${head.major}`);
    }
  }
}

// ----------------------------------------------------------------------------
// Hardware-Wallet Canonical PlutusData CBOR Checker (Strictly Iterative)
// ----------------------------------------------------------------------------

type PdCheckFrame =
  | { readonly kind: "list"; remaining: number }
  | {
      readonly kind: "map";
      remainingPairs: number;
      expectingValue: boolean;
      keyStart: number;
      readonly seenKeys: Set<string>;
    };

/**
 * Verifies that `bytes` is strictly canonical Cardano PlutusData CBOR (CVS-ECOSYSTEM §5.3):
 * - Minimal RFC 8949 integer heads everywhere
 * - Zero duplicate map keys
 * - Canonical Constr tags: 0..6 -> #6.121..127, 7..127 -> #6.1280..1400, #6.102 REJECTED for t < 128
 * - Canonical #6.2 / #6.3 bignums: no leading zero byte and magnitude strictly outside [-2^64, 2^64-1]
 * - Bounded byte strings: <= 64B definite, or indefinite of <= 64B definite chunks
 * - Zero trailing bytes
 */
export function assertCanonicalPlutusDataCbor(
  bytes: Uint8Array,
  options: ConwayCborOptions = {},
): void {
  const { maxDepth, maxNodes } = validateLimits(options);
  if (bytes.length === 0) {
    throw new Error("Empty PlutusData CBOR");
  }
  const reader = new ConwayCborReader(bytes, true, 0);
  const frames: PdCheckFrame[] = [];
  let nodes = 0;

  const countNode = () => {
    nodes++;
    if (nodes > maxNodes) {
      throw new Error(`Canonical PlutusData CBOR exceeded maxNodes=${maxNodes}`);
    }
  };

  const readIndefiniteBoundedBytesStrict = (): Uint8Array => {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (reader.peekByte() !== 0xff) {
      countNode();
      const ch = reader.readHead(true);
      if (ch.major !== 2 || ch.ai === 31) {
        throw new Error("Invalid chunk in indefinite PlutusData byte string");
      }
      if (ch.arg === 0n) {
        throw new Error("Empty chunk forbidden in indefinite PlutusData byte string");
      }
      if (ch.arg > BigInt(CHUNK_LIMIT)) {
        throw new Error(`PlutusData byte chunk exceeds 64 bytes: ${ch.arg.toString()}`);
      }
      if (ch.arg > BigInt(reader.remaining())) {
        throw new Error("Unexpected end of PlutusData byte chunk");
      }
      const chunkLen = Number(ch.arg);
      chunks.push(reader.readSlice(chunkLen));
      totalLen += chunkLen;
    }
    reader.readByte(); // 0xff
    if (chunks.length === 0) {
      throw new Error("Empty indefinite PlutusData byte string (5f ff) forbidden");
    }
    if (totalLen <= CHUNK_LIMIT) {
      throw new Error(
        `Indefinite PlutusData byte string must exceed 64 bytes (got ${totalLen})`,
      );
    }
    for (let i = 0; i < chunks.length - 1; i++) {
      if (chunks[i]!.length !== CHUNK_LIMIT) {
        throw new Error(
          `Non-canonical leading chunk length ${chunks[i]!.length} in indefinite PlutusData byte string (expected 64)`,
        );
      }
    }
    const lastLen = chunks[chunks.length - 1]!.length;
    if (lastLen < 1 || lastLen > CHUNK_LIMIT) {
      throw new Error(`Invalid final chunk length ${lastLen} in indefinite PlutusData byte string`);
    }
    return concatBytes(chunks);
  };

  const readBoundedBytesStrict = (): Uint8Array => {
    const h = reader.readHead(true);
    if (h.major !== 2) {
      throw new Error(`Expected PlutusData byte string (major 2), got major ${h.major}`);
    }
    if (h.ai === 31) {
      return readIndefiniteBoundedBytesStrict();
    }
    if (h.arg > BigInt(CHUNK_LIMIT)) {
      throw new Error(`Definite PlutusData byte string exceeds 64 bytes: ${h.arg.toString()}`);
    }
    if (h.arg > BigInt(reader.remaining())) {
      throw new Error("Unexpected end of PlutusData byte string");
    }
    return reader.readSlice(Number(h.arg));
  };

  const finishItem = (): boolean => {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === "list") {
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
        const keySlice = bytes.subarray(top.keyStart, reader.offset);
        const canonicalKeyHex = bytesToHex(
          encodePlutusData(decodePlutusData(keySlice, { maxDepth, maxNodes }), {
            maxDepth,
            maxNodes,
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
      if (top.kind === "list" && top.remaining === -1 && reader.peekByte() === 0xff) {
        reader.readByte();
        frames.pop();
        if (finishItem()) break;
        continue;
      }
      if (top.kind === "map" && top.remainingPairs === -1 && reader.peekByte() === 0xff) {
        if (top.expectingValue) {
          throw new Error("Odd number of items in indefinite PlutusData CBOR map");
        }
        reader.readByte();
        frames.pop();
        if (finishItem()) break;
        continue;
      }
      if (top.kind === "map" && !top.expectingValue) {
        top.keyStart = reader.offset;
      }
    }

    if (frames.length > maxDepth) {
      throw new Error(`Canonical PlutusData CBOR exceeded maxDepth=${maxDepth}`);
    }
    countNode();

    const head = reader.readHead(true);
    if (head.major === 0 || head.major === 1) {
      if (finishItem()) break;
    } else if (head.major === 2) {
      if (head.ai === 31) {
        readIndefiniteBoundedBytesStrict();
      } else {
        if (head.arg > BigInt(CHUNK_LIMIT)) {
          throw new Error(`Definite PlutusData byte string exceeds 64 bytes: ${head.arg.toString()}`);
        }
        if (head.arg > BigInt(reader.remaining())) {
          throw new Error("Unexpected end of PlutusData byte string");
        }
        reader.readSlice(Number(head.arg));
      }
      if (finishItem()) break;
    } else if (head.major === 4) {
      if (head.ai === 31) {
        if (reader.peekByte() === 0xff) {
          throw new Error("Empty indefinite PlutusData list (9f ff) forbidden");
        }
        if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
        frames.push({ kind: "list", remaining: -1 });
      } else {
        if (head.arg > BigInt(reader.remaining())) {
          throw new Error("PlutusData list length exceeds remaining input");
        }
        const len = Number(head.arg);
        if (len === 0) {
          if (finishItem()) break;
        } else {
          if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
          frames.push({ kind: "list", remaining: len });
        }
      }
    } else if (head.major === 5) {
      if (head.ai === 31) {
        throw new Error("Indefinite PlutusData CBOR map (bf ... ff) forbidden");
      }
      if (head.arg * 2n > BigInt(reader.remaining())) {
        throw new Error("PlutusData map length exceeds remaining input");
      }
      const len = Number(head.arg);
      if (len === 0) {
        if (finishItem()) break;
      } else {
        if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
        frames.push({
          kind: "map",
          remainingPairs: len,
          expectingValue: false,
          keyStart: reader.offset,
          seenKeys: new Set(),
        });
      }
    } else if (head.major === 6) {
      const tag = head.arg;
      if (tag === 2n || tag === 3n) {
        const b = readBoundedBytesStrict();
        if (b.length === 0 || b[0] === 0) {
          throw new Error(`Non-minimal PlutusData bignum (#6.${tag.toString()}) with leading zero or empty bytes`);
        }
        const mag = beBytesToBigInt(b);
        if (mag <= MAX_U64) {
          throw new Error(
            `Non-minimal PlutusData bignum (#6.${tag.toString()}) fits in 64-bit CBOR integer`,
          );
        }
        if (finishItem()) break;
      } else if ((tag >= 121n && tag <= 127n) || (tag >= 1280n && tag <= 1400n)) {
        const arrHead = reader.readHead(true);
        if (arrHead.major !== 4) {
          throw new Error(`Expected array after PlutusData Constr tag #6.${tag.toString()}`);
        }
        if (arrHead.ai === 31) {
          if (reader.peekByte() === 0xff) {
            throw new Error("Empty indefinite PlutusData Constr field list (9f ff) forbidden");
          }
          if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
          frames.push({ kind: "list", remaining: -1 });
        } else {
          if (arrHead.arg > BigInt(reader.remaining())) {
            throw new Error("PlutusData Constr field length exceeds remaining input");
          }
          const len = Number(arrHead.arg);
          if (len === 0) {
            if (finishItem()) break;
          } else {
            if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
            frames.push({ kind: "list", remaining: len });
          }
        }
      } else if (tag === 102n) {
        const pairHead = reader.readHead(true);
        if (pairHead.major !== 4 || pairHead.ai === 31 || pairHead.arg !== 2n) {
          throw new Error("Expected 2-element definite array for #6.102 PlutusData Constr");
        }
        const tHead = reader.readHead(true);
        if (tHead.major !== 0 || tHead.ai === 31) {
          throw new Error("Expected unsigned int tag inside #6.102 PlutusData Constr");
        }
        if (tHead.arg < 128n) {
          throw new Error(
            `Non-canonical #6.102 PlutusData Constr for tag ${tHead.arg.toString()} < 128`,
          );
        }
        if (tHead.arg > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`#6.102 Constr tag exceeds MAX_SAFE_INTEGER: ${tHead.arg.toString()}`);
        }
        const arrHead = reader.readHead(true);
        if (arrHead.major !== 4) {
          throw new Error("Expected field array inside #6.102 PlutusData Constr");
        }
        if (arrHead.ai === 31) {
          if (reader.peekByte() === 0xff) {
            throw new Error("Empty indefinite PlutusData Constr field list (9f ff) forbidden");
          }
          if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
          frames.push({ kind: "list", remaining: -1 });
        } else {
          if (arrHead.arg > BigInt(reader.remaining())) {
            throw new Error("PlutusData Constr field length exceeds remaining input");
          }
          const len = Number(arrHead.arg);
          if (len === 0) {
            if (finishItem()) break;
          } else {
            if (frames.length + 1 > maxDepth) throw new Error(`PlutusData CBOR exceeded maxDepth=${maxDepth}`);
            frames.push({ kind: "list", remaining: len });
          }
        }
      } else {
        throw new Error(`Unsupported canonical PlutusData tag: #6.${tag.toString()}`);
      }
    } else {
      throw new Error(`Invalid CBOR major type ${head.major} inside PlutusData`);
    }
  }

  if (reader.offset !== bytes.length) {
    throw new Error(`Trailing bytes in PlutusData CBOR: consumed ${reader.offset} of ${bytes.length}`);
  }
}

// ----------------------------------------------------------------------------
// Conway Tx Body Component Decoders
// ----------------------------------------------------------------------------

function readOutRef(reader: ConwayCborReader): OutputReference {
  const h = reader.readHead();
  if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
    throw new Error("Expected 2-element array for transaction_input");
  }
  const txIdBytes = reader.readBytes(32);
  const outputIndex = reader.readSafeUInt("output_index");
  return {
    transactionId: bytesToHex(txIdBytes),
    outputIndex,
  };
}

function readOutRefSet(
  reader: ConwayCborReader,
  label: string,
  requireSetTag: boolean,
): readonly OutputReference[] {
  const { length } = reader.readArrayOrSetHeader({
    requireSetTag,
    allowSetTag: true,
    requireNonEmpty: true,
    label,
  });
  const out: OutputReference[] = [];
  const seen = new Set<string>();
  const readOne = () => {
    const ref = readOutRef(reader);
    const key = `${ref.transactionId}#${ref.outputIndex}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate OutRef ${key} in ${label}`);
    }
    seen.add(key);
    out.push(ref);
  };
  if (length === -1) {
    while (reader.peekByte() !== 0xff) readOne();
    reader.readByte();
    if (out.length === 0) {
      throw new Error(`Conway nonempty_set ${label} must not be empty`);
    }
  } else {
    for (let i = 0; i < length; i++) readOne();
  }
  return out;
}

function readValue(reader: ConwayCborReader): Value {
  const first = reader.peekByte();
  const major = first >>> 5;
  if (major === 0) {
    return { lovelace: reader.readUInt(), assets: {} };
  }
  const arrHead = reader.readHead();
  if (arrHead.major !== 4 || arrHead.ai === 31 || arrHead.arg !== 2n) {
    throw new Error("Expected coin or [coin, multiasset] for transaction output value");
  }
  const lovelace = reader.readUInt();
  const policyCount = reader.readMapHeader("multiasset");
  const assets: Record<string, bigint> = {};
  const seenPolicies = new Set<string>();

  const readPolicyEntry = () => {
    const policyHex = bytesToHex(reader.readBytes(28));
    if (seenPolicies.has(policyHex)) {
      throw new Error(`Duplicate policy ${policyHex} in output multiasset`);
    }
    seenPolicies.add(policyHex);
    const nameCount = reader.readMapHeader("multiasset_policy");
    const seenNames = new Set<string>();
    let count = 0;
    const readAssetEntry = () => {
      const nameHex = bytesToHex(reader.readBytes(undefined, 32));
      if (seenNames.has(nameHex)) {
        throw new Error(`Duplicate asset name ${policyHex}.${nameHex} in output multiasset`);
      }
      seenNames.add(nameHex);
      const qty = reader.readUInt();
      if (qty <= 0n) {
        throw new Error(`Output multiasset quantity must be positive for ${policyHex}.${nameHex}`);
      }
      assets[`${policyHex}.${nameHex}`] = qty;
      count++;
    };
    if (nameCount === -1) {
      while (reader.peekByte() !== 0xff) readAssetEntry();
      reader.readByte();
    } else {
      for (let j = 0; j < nameCount; j++) readAssetEntry();
    }
    if (count === 0) {
      throw new Error(`Empty asset map for policy ${policyHex} in output multiasset`);
    }
  };

  let policyEntries = 0;
  if (policyCount === -1) {
    while (reader.peekByte() !== 0xff) {
      readPolicyEntry();
      policyEntries++;
    }
    reader.readByte();
  } else {
    for (let i = 0; i < policyCount; i++) {
      readPolicyEntry();
      policyEntries++;
    }
  }
  if (reader.strictCanonical && policyEntries === 0) {
    throw new Error("Empty multiasset map in canonical output value");
  }
  return { lovelace, assets };
}

function readScriptRef(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
): DecodedReferenceScript {
  const tagHead = reader.readHead();
  if (tagHead.major !== 6 || tagHead.arg !== 24n) {
    throw new Error("Expected CBOR tag #6.24 for script_ref");
  }
  const innerBytes = reader.readBytes();
  const innerReader = new ConwayCborReader(innerBytes, reader.strictCanonical, 0);
  const tupleHead = innerReader.readHead();
  if (tupleHead.major !== 4 || tupleHead.ai === 31 || tupleHead.arg !== 2n) {
    throw new Error("Expected 2-element array [tag, script] inside script_ref #6.24");
  }
  const versionNum = innerReader.readSafeUInt("script_ref_tag");
  if (versionNum !== 0 && versionNum !== 1 && versionNum !== 2 && versionNum !== 3) {
    throw new Error(`Unsupported script_ref version tag: ${versionNum}`);
  }
  let payloadBytes: Uint8Array;
  if (versionNum === 0) {
    // Native script: CBOR-encoded native_script item; hash = blake2b224(0x00 || rawNativeScriptCbor)
    payloadBytes = scanCborItemRaw(innerReader, maxDepth, maxNodes);
  } else {
    // Plutus V1/V2/V3: CBOR byte string; hash = blake2b224(versionByte || scriptBytes)
    payloadBytes = innerReader.readBytes();
  }
  if (innerReader.offset !== innerBytes.length) {
    throw new Error("Trailing bytes inside script_ref #6.24 payload");
  }
  const prefixed = new Uint8Array(1 + payloadBytes.length);
  prefixed[0] = versionNum;
  prefixed.set(payloadBytes, 1);
  return {
    version: versionNum,
    hash: blake2b224Hex(prefixed),
    cborHex: bytesToHex(innerBytes),
  };
}

function readTxOutput(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
): DecodedTxOutput {
  const firstMajor = reader.peekByte() >>> 5;
  if (firstMajor === 4) {
    // Shelley array format: [address, value, ? datum_hash]
    const h = reader.readHead();
    if (h.ai === 31 || (h.arg !== 2n && h.arg !== 3n)) {
      throw new Error("Shelley transaction_output must be a 2- or 3-element array");
    }
    const addrBytes = reader.readBytes();
    const addressHex = bytesToHex(addrBytes);
    const { networkId, address } = decodeCardanoAddressHex(addressHex);
    const value = readValue(reader);
    let datumHash: Hash32 | null = null;
    if (h.arg === 3n) {
      datumHash = bytesToHex(reader.readBytes(32));
    }
    return {
      networkId,
      address,
      addressHex,
      value,
      datumHash,
      inlineDatum: null,
      inlineDatumCborHex: null,
      referenceScript: null,
      referenceScriptHash: null,
      format: "shelley",
    };
  }

  if (firstMajor === 5) {
    // Post-Alonzo map format: { 0: address, 1: value, ? 2: datum_option, ? 3: script_ref }
    const mapLen = reader.readMapHeader("post_alonzo_transaction_output");
    const seenKeys = new Set<number>();
    let addressHex: HexString | null = null;
    let decodedAddr: DecodedAddress | null = null;
    let value: Value | null = null;
    let datumHash: Hash32 | null = null;
    let inlineDatum: PlutusData | null = null;
    let inlineDatumCborHex: HexString | null = null;
    let referenceScript: DecodedReferenceScript | null = null;

    const readEntry = () => {
      const key = reader.readSafeUInt("output_map_key");
      if (seenKeys.has(key)) {
        throw new Error(`Duplicate key ${key} in post-Alonzo transaction_output`);
      }
      seenKeys.add(key);
      if (key === 0) {
        const addrBytes = reader.readBytes();
        addressHex = bytesToHex(addrBytes);
        decodedAddr = decodeCardanoAddressHex(addressHex);
      } else if (key === 1) {
        value = readValue(reader);
      } else if (key === 2) {
        const optHead = reader.readHead();
        if (optHead.major !== 4 || optHead.ai === 31 || optHead.arg !== 2n) {
          throw new Error("datum_option must be a 2-element array");
        }
        const optTag = reader.readSafeUInt("datum_option_tag");
        if (optTag === 0) {
          datumHash = bytesToHex(reader.readBytes(32));
        } else if (optTag === 1) {
          const tagHead = reader.readHead();
          if (tagHead.major !== 6 || tagHead.arg !== 24n) {
            throw new Error("Inline datum_option [1, ...] must wrap CBOR tag #6.24");
          }
          const rawDatum = reader.readBytes();
          if (reader.strictCanonical) {
            assertCanonicalPlutusDataCbor(rawDatum, { maxDepth, maxNodes });
          }
          inlineDatum = decodePlutusData(rawDatum, { maxDepth, maxNodes });
          inlineDatumCborHex = bytesToHex(rawDatum);
        } else {
          throw new Error(`Invalid datum_option tag: ${optTag}`);
        }
      } else if (key === 3) {
        referenceScript = readScriptRef(reader, maxDepth, maxNodes);
      } else {
        throw new Error(`Unknown key ${key} in post-Alonzo transaction_output`);
      }
    };

    if (mapLen === -1) {
      while (reader.peekByte() !== 0xff) readEntry();
      reader.readByte();
    } else {
      for (let i = 0; i < mapLen; i++) readEntry();
    }

    if (decodedAddr === null || addressHex === null || value === null) {
      throw new Error("Post-Alonzo transaction_output missing required address (0) or value (1)");
    }
    const finalAddr = decodedAddr as DecodedAddress;
    const finalRefScript = referenceScript as DecodedReferenceScript | null;
    return {
      networkId: finalAddr.networkId,
      address: finalAddr.address,
      addressHex,
      value,
      datumHash,
      inlineDatum,
      inlineDatumCborHex,
      referenceScript: finalRefScript,
      referenceScriptHash: finalRefScript ? finalRefScript.hash : null,
      format: "post-alonzo",
    };
  }

  throw new Error(`Invalid transaction_output major type: ${firstMajor}`);
}

function readStakeCredential(reader: ConwayCborReader): Credential {
  const h = reader.readHead();
  if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
    throw new Error("Expected 2-element array for stake_credential");
  }
  const tag = reader.readSafeUInt("stake_credential_tag");
  const hash = bytesToHex(reader.readBytes(28));
  if (tag === 0) return { type: "VerificationKey", hash };
  if (tag === 1) return { type: "Script", hash };
  throw new Error(`Invalid stake_credential tag: ${tag}`);
}

function readDrep(reader: ConwayCborReader): string {
  const h = reader.readHead();
  if (h.major !== 4 || h.ai === 31) {
    throw new Error("Expected definite array for Conway drep");
  }
  const len = Number(h.arg);
  if (len < 1 || len > 2) {
    throw new Error(`Invalid Conway drep array length: ${len}`);
  }
  const tag = reader.readSafeUInt("drep_tag");
  if (tag === 0 && len === 2) return `key:${bytesToHex(reader.readBytes(28))}`;
  if (tag === 1 && len === 2) return `script:${bytesToHex(reader.readBytes(28))}`;
  if (tag === 2 && len === 1) return "always_abstain";
  if (tag === 3 && len === 1) return "always_no_confidence";
  throw new Error(`Invalid Conway drep tag=${tag}, len=${len}`);
}

function readCertificate(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
): DecodedCertificate {
  const start = reader.offset;
  const h = reader.readHead();
  if (h.major !== 4 || h.ai === 31 || h.arg < 1n) {
    throw new Error("Certificate must be a non-empty definite CBOR array");
  }
  const len = Number(h.arg);
  const tag = reader.readSafeUInt("certificate_tag");

  if (tag === 5 || tag === 6 || tag > 18) {
    throw new Error(`Deprecated or unsupported Cardano certificate tag: ${tag}`);
  }
  if (tag === 0) {
    if (len !== 2) throw new Error(`stake_registration (0) requires 2 elements, got ${len}`);
    return { kind: "RegisterCredential", credential: readStakeCredential(reader), deposit: null, rawTag: 0 };
  }
  if (tag === 7) {
    if (len !== 3) throw new Error(`reg_cert (7) requires 3 elements, got ${len}`);
    const credential = readStakeCredential(reader);
    const deposit = reader.readUInt();
    return { kind: "RegisterCredential", credential, deposit, rawTag: 7 };
  }
  if (tag === 1) {
    if (len !== 2) throw new Error(`stake_deregistration (1) requires 2 elements, got ${len}`);
    return { kind: "UnregisterCredential", credential: readStakeCredential(reader), deposit: null, rawTag: 1 };
  }
  if (tag === 8) {
    if (len !== 3) throw new Error(`unreg_cert (8) requires 3 elements, got ${len}`);
    const credential = readStakeCredential(reader);
    const deposit = reader.readUInt();
    return { kind: "UnregisterCredential", credential, deposit, rawTag: 8 };
  }
  if (tag === 2) {
    if (len !== 3) throw new Error(`stake_delegation (2) requires 3 elements, got ${len}`);
    const credential = readStakeCredential(reader);
    const poolId = bytesToHex(reader.readBytes(28));
    return { kind: "DelegatePool", credential, poolId, rawTag: 2 };
  }
  if (tag === 9) {
    if (len !== 3) throw new Error(`vote_deleg_cert (9) requires 3 elements, got ${len}`);
    const credential = readStakeCredential(reader);
    const drep = readDrep(reader);
    return { kind: "DelegateVote", credential, drep, rawTag: 9 };
  }

  // Tags 3, 4, 10..18: validate remaining elements structurally and return Other
  for (let i = 1; i < len; i++) {
    scanCborItemRaw(reader, maxDepth, maxNodes);
  }
  return {
    kind: "Other",
    rawTag: tag,
    rawHex: bytesToHex(reader.bytes.subarray(start, reader.offset)),
  };
}

// ----------------------------------------------------------------------------
// Conway Transaction Body Decoder
// ----------------------------------------------------------------------------

export function decodeConwayTxBody(
  bodyBytes: Uint8Array,
  options: ConwayCborOptions = {},
): DecodedConwayTxBody {
  const { strictCanonical, maxDepth, maxNodes } = validateLimits(options);
  if (bodyBytes.length === 0) {
    throw new Error("Empty Conway transaction body CBOR");
  }

  // Full structural & duplicate-key pre-check when strictCanonical is enabled
  if (strictCanonical) {
    const preReader = new ConwayCborReader(bodyBytes, true, 0);
    scanCborItemRaw(preReader, maxDepth, maxNodes);
    if (preReader.offset !== bodyBytes.length) {
      throw new Error(
        `Trailing bytes in Conway transaction body: consumed ${preReader.offset} of ${bodyBytes.length}`,
      );
    }
  }

  const reader = new ConwayCborReader(bodyBytes, strictCanonical, 0);
  const mapLen = reader.readMapHeader("transaction_body");
  const seenKeys = new Set<number>();

  let inputs: readonly OutputReference[] | null = null;
  let outputs: readonly DecodedTxOutput[] | null = null;
  let feeLovelace: bigint | null = null;
  let ttl: bigint | null = null;
  let certificates: DecodedCertificate[] = [];
  let withdrawals: DecodedWithdrawal[] = [];
  let auxiliaryDataHash: Hash32 | null = null;
  let validityIntervalStart: bigint | null = null;
  const mint: Record<string, bigint> = {};
  let scriptDataHash: Hash32 | null = null;
  let collateralInputs: readonly OutputReference[] = [];
  let requiredSigners: Hash28[] = [];
  let networkId: CardanoNetworkId | null = null;
  let collateralReturn: DecodedTxOutput | null = null;
  let totalCollateral: bigint | null = null;
  let referenceInputs: readonly OutputReference[] = [];
  let votingProceduresCount = 0;
  let proposalProceduresCount = 0;
  let currentTreasuryValue: bigint | null = null;
  let donationLovelace: bigint | null = null;

  const readBodyEntry = () => {
    const kHead = reader.readHead();
    if (kHead.major !== 0 || kHead.ai === 31) {
      throw new Error(`Invalid Conway transaction_body map key major type: ${kHead.major}`);
    }
    if (kHead.arg > 22n) {
      throw new Error(`Unsupported Conway transaction_body key: ${kHead.arg.toString()}`);
    }
    const key = Number(kHead.arg);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate Conway transaction_body key: ${key}`);
    }
    seenKeys.add(key);

    switch (key) {
      case 0: {
        inputs = readOutRefSet(reader, "body.inputs", strictCanonical);
        break;
      }
      case 1: {
        const arrHead = reader.readHead();
        if (arrHead.major !== 4) {
          throw new Error(`Expected array for body.outputs, got major ${arrHead.major}`);
        }
        const outList: DecodedTxOutput[] = [];
        if (arrHead.ai === 31) {
          if (strictCanonical) {
            throw new Error("Indefinite-length CBOR array forbidden for body.outputs in canonical mode");
          }
          while (reader.peekByte() !== 0xff) {
            outList.push(readTxOutput(reader, maxDepth, maxNodes));
          }
          reader.readByte();
        } else {
          if (arrHead.arg > BigInt(reader.remaining())) {
            throw new Error("body.outputs length exceeds remaining input");
          }
          const len = Number(arrHead.arg);
          for (let i = 0; i < len; i++) {
            outList.push(readTxOutput(reader, maxDepth, maxNodes));
          }
        }
        outputs = outList;
        break;
      }
      case 2: {
        feeLovelace = reader.readUInt();
        break;
      }
      case 3: {
        ttl = reader.readUInt();
        break;
      }
      case 4: {
        const { length } = reader.readArrayOrSetHeader({
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          label: "body.certificates",
        });
        certificates = [];
        const seenCerts = new Set<string>();
        const readOneCert = () => {
          const certStart = reader.offset;
          const cert = readCertificate(reader, maxDepth, maxNodes);
          const certHex = bytesToHex(reader.bytes.subarray(certStart, reader.offset));
          if (seenCerts.has(certHex)) {
            throw new Error("Duplicate certificate in body.certificates");
          }
          seenCerts.add(certHex);
          certificates.push(cert);
        };
        if (length === -1) {
          while (reader.peekByte() !== 0xff) {
            readOneCert();
          }
          reader.readByte();
          if (certificates.length === 0) {
            throw new Error("body.certificates must not be empty when present");
          }
        } else {
          for (let i = 0; i < length; i++) {
            readOneCert();
          }
        }
        break;
      }
      case 5: {
        const wLen = reader.readMapHeader("body.withdrawals");
        const seenRewards = new Set<string>();
        withdrawals = [];
        const readOneWd = () => {
          const rewardHex = bytesToHex(reader.readBytes(29));
          if (seenRewards.has(rewardHex)) {
            throw new Error(`Duplicate reward account ${rewardHex} in body.withdrawals`);
          }
          seenRewards.add(rewardHex);
          const decoded = decodeRewardAccountHex(rewardHex);
          const lovelace = reader.readUInt();
          withdrawals.push({
            networkId: decoded.networkId,
            rewardAccountHex: rewardHex,
            credential: decoded.credential,
            lovelace,
          });
        };
        if (wLen === -1) {
          while (reader.peekByte() !== 0xff) readOneWd();
          reader.readByte();
        } else {
          for (let i = 0; i < wLen; i++) readOneWd();
        }
        if (strictCanonical && withdrawals.length === 0) {
          throw new Error("body.withdrawals map must not be empty when present");
        }
        break;
      }
      case 6:
      case 10:
      case 12: {
        throw new Error(`Deprecated or invalid Conway transaction_body key: ${key}`);
      }
      case 7: {
        auxiliaryDataHash = bytesToHex(reader.readBytes(32));
        break;
      }
      case 8: {
        validityIntervalStart = reader.readUInt();
        break;
      }
      case 9: {
        const mLen = reader.readMapHeader("body.mint");
        const seenPolicies = new Set<string>();
        let policyCount = 0;
        const readMintPolicy = () => {
          const policyHex = bytesToHex(reader.readBytes(28));
          if (seenPolicies.has(policyHex)) {
            throw new Error(`Duplicate policy ${policyHex} in body.mint`);
          }
          seenPolicies.add(policyHex);
          const tLen = reader.readMapHeader("body.mint.policy");
          const seenNames = new Set<string>();
          let tokenCount = 0;
          const readMintToken = () => {
            const nameHex = bytesToHex(reader.readBytes(undefined, 32));
            if (seenNames.has(nameHex)) {
              throw new Error(`Duplicate asset name ${policyHex}.${nameHex} in body.mint`);
            }
            seenNames.add(nameHex);
            const qty = reader.readSignedInt64();
            if (qty === 0n) {
              throw new Error(`Zero mint quantity forbidden for ${policyHex}.${nameHex}`);
            }
            if (qty < MIN_INT64 || qty > MAX_INT64) {
              throw new Error(
                `Mint quantity out of Conway nonZeroInt64 range for ${policyHex}.${nameHex}: ${qty.toString()}`,
              );
            }
            mint[`${policyHex}.${nameHex}`] = qty;
            tokenCount++;
          };
          if (tLen === -1) {
            while (reader.peekByte() !== 0xff) readMintToken();
            reader.readByte();
          } else {
            for (let j = 0; j < tLen; j++) readMintToken();
          }
          if (tokenCount === 0) {
            throw new Error(`Empty token map for policy ${policyHex} in body.mint`);
          }
          policyCount++;
        };
        if (mLen === -1) {
          while (reader.peekByte() !== 0xff) readMintPolicy();
          reader.readByte();
        } else {
          for (let i = 0; i < mLen; i++) readMintPolicy();
        }
        if (policyCount === 0) {
          throw new Error("Empty body.mint map forbidden");
        }
        break;
      }
      case 11: {
        scriptDataHash = bytesToHex(reader.readBytes(32));
        break;
      }
      case 13: {
        collateralInputs = readOutRefSet(reader, "body.collateral_inputs", strictCanonical);
        break;
      }
      case 14: {
        const { length } = reader.readArrayOrSetHeader({
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          label: "body.required_signers",
        });
        requiredSigners = [];
        const seenSigners = new Set<string>();
        const readSigner = () => {
          const vkh = bytesToHex(reader.readBytes(28));
          if (seenSigners.has(vkh)) {
            throw new Error(`Duplicate required_signer ${vkh}`);
          }
          seenSigners.add(vkh);
          requiredSigners.push(vkh);
        };
        if (length === -1) {
          while (reader.peekByte() !== 0xff) readSigner();
          reader.readByte();
          if (requiredSigners.length === 0) {
            throw new Error("body.required_signers must not be empty when present");
          }
        } else {
          for (let i = 0; i < length; i++) readSigner();
        }
        break;
      }
      case 15: {
        const netVal = reader.readSafeUInt("network_id");
        assertNetworkId(netVal);
        networkId = netVal;
        break;
      }
      case 16: {
        collateralReturn = readTxOutput(reader, maxDepth, maxNodes);
        break;
      }
      case 17: {
        totalCollateral = reader.readUInt();
        break;
      }
      case 18: {
        referenceInputs = readOutRefSet(reader, "body.reference_inputs", strictCanonical);
        break;
      }
      case 19: {
        const vLen = reader.readMapHeader("body.voting_procedures");
        let count = 0;
        if (vLen === -1) {
          while (reader.peekByte() !== 0xff) {
            scanCborItemRaw(reader, maxDepth, maxNodes); // voter
            scanCborItemRaw(reader, maxDepth, maxNodes); // { gov_action_id => voting_procedure }
            count++;
          }
          reader.readByte();
        } else {
          for (let i = 0; i < vLen; i++) {
            scanCborItemRaw(reader, maxDepth, maxNodes);
            scanCborItemRaw(reader, maxDepth, maxNodes);
            count++;
          }
        }
        if (strictCanonical && count === 0) {
          throw new Error("body.voting_procedures map must not be empty when present");
        }
        votingProceduresCount = count;
        break;
      }
      case 20: {
        const { length } = reader.readArrayOrSetHeader({
          requireSetTag: strictCanonical,
          allowSetTag: true,
          requireNonEmpty: true,
          label: "body.proposal_procedures",
        });
        let count = 0;
        const seenProposals = new Set<string>();
        const readOneProposal = () => {
          const raw = scanCborItemRaw(reader, maxDepth, maxNodes);
          const hex = bytesToHex(raw);
          if (seenProposals.has(hex)) {
            throw new Error("Duplicate proposal_procedure in body.proposal_procedures");
          }
          seenProposals.add(hex);
          count++;
        };
        if (length === -1) {
          while (reader.peekByte() !== 0xff) {
            readOneProposal();
          }
          reader.readByte();
          if (count === 0) {
            throw new Error("body.proposal_procedures must not be empty when present");
          }
        } else {
          for (let i = 0; i < length; i++) {
            readOneProposal();
          }
        }
        proposalProceduresCount = count;
        break;
      }
      case 21: {
        currentTreasuryValue = reader.readUInt();
        break;
      }
      case 22: {
        const d = reader.readUInt();
        if (d === 0n) {
          throw new Error("body.donation (key 22) must be positive_coin (> 0)");
        }
        donationLovelace = d;
        break;
      }
    }
  };

  if (mapLen === -1) {
    while (reader.peekByte() !== 0xff) readBodyEntry();
    reader.readByte();
  } else {
    for (let i = 0; i < mapLen; i++) readBodyEntry();
  }

  if (reader.offset !== bodyBytes.length) {
    throw new Error(
      `Trailing bytes in Conway transaction body: consumed ${reader.offset} of ${bodyBytes.length}`,
    );
  }
  if (inputs === null) throw new Error("Conway transaction_body missing required key 0 (inputs)");
  if (outputs === null) throw new Error("Conway transaction_body missing required key 1 (outputs)");
  if (feeLovelace === null) throw new Error("Conway transaction_body missing required key 2 (fee)");

  return {
    inputs,
    outputs,
    feeLovelace,
    ttl,
    certificates,
    withdrawals,
    auxiliaryDataHash,
    validityIntervalStart,
    mint,
    scriptDataHash,
    collateralInputs,
    requiredSigners,
    networkId,
    collateralReturn,
    totalCollateral,
    referenceInputs,
    votingProceduresCount,
    proposalProceduresCount,
    currentTreasuryValue,
    donationLovelace,
    rawBodyHex: bytesToHex(bodyBytes),
    txBodyHash: blake2b256Hex(bodyBytes),
  };
}

// ----------------------------------------------------------------------------
// Witness Set Decoder & Tamper-Proof Fingerprint (Keys 1..7)
// ----------------------------------------------------------------------------

function computeWitnessSetFingerprint(parts: {
  readonly nativeRawHashes: readonly Hash32[];
  readonly bootstrapRawHashes: readonly Hash32[];
  readonly v1RawHashes: readonly Hash32[];
  readonly plutusDataRawHashes: readonly Hash32[];
  readonly redeemers: readonly DecodedRedeemer[];
  readonly v2RawHashes: readonly Hash32[];
  readonly v3RawHashes: readonly Hash32[];
  readonly scriptDataHash: Hash32 | null;
  readonly plutusDataWireHash: Hash32 | null;
  readonly redeemersWireHash: Hash32 | null;
}): Hash32 {
  const writer = new ConwayCborWriter(256);
  const writeSortedHashList = (list: readonly Hash32[]) => {
    const sorted = [...list].sort();
    writer.writeArrayHeader(sorted.length);
    for (const h of sorted) {
      writer.writeByteString(hexToBytes(h));
    }
  };

  const bindWireScriptData = parts.scriptDataHash !== null;
  writer.writeArrayHeader(bindWireScriptData ? 9 : 7);
  writeSortedHashList(parts.nativeRawHashes);
  writeSortedHashList(parts.bootstrapRawHashes);
  writeSortedHashList(parts.v1RawHashes);
  writeSortedHashList(parts.plutusDataRawHashes);

  const sortedRedeemers = [...parts.redeemers].sort((a, b) =>
    a.tagNum !== b.tagNum ? a.tagNum - b.tagNum : a.index - b.index,
  );
  writer.writeArrayHeader(sortedRedeemers.length);
  for (const r of sortedRedeemers) {
    writer.writeArrayHeader(5);
    writer.writeUInt(r.tagNum);
    writer.writeUInt(r.index);
    writer.writeByteString(hexToBytes(blake2b256Hex(hexToBytes(r.rawDataHex))));
    writer.writeUInt(r.exUnits.mem);
    writer.writeUInt(r.exUnits.steps);
  }

  writeSortedHashList(parts.v2RawHashes);
  writeSortedHashList(parts.v3RawHashes);

  if (bindWireScriptData) {
    writer.writeByteString(
      parts.plutusDataWireHash !== null ? hexToBytes(parts.plutusDataWireHash) : new Uint8Array(0),
    );
    writer.writeByteString(
      parts.redeemersWireHash !== null ? hexToBytes(parts.redeemersWireHash) : new Uint8Array(0),
    );
  }

  return blake2b256Hex(writer.toUint8Array());
}

function readWitnessSet(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
  scriptDataHash: Hash32 | null = null,
): DecodedWitnessSet {
  const mapLen = reader.readMapHeader("transaction_witness_set");
  const seenKeys = new Set<number>();

  const vkeyWitnesses: DecodedVkeyWitness[] = [];
  const nativeScriptHashes: Hash28[] = [];
  const nativeRawHashes: Hash32[] = [];
  const bootstrapRawHashes: Hash32[] = [];
  const plutusV1ScriptHashes: Hash28[] = [];
  const v1RawHashes: Hash32[] = [];
  const plutusDataRawHashes: Hash32[] = [];
  const redeemers: DecodedRedeemer[] = [];
  const plutusV2ScriptHashes: Hash28[] = [];
  const v2RawHashes: Hash32[] = [];
  const plutusV3ScriptHashes: Hash28[] = [];
  const v3RawHashes: Hash32[] = [];
  let plutusDataWireHash: Hash32 | null = null;
  let redeemersWireHash: Hash32 | null = null;

  const readWitnessArray = (label: string, onItem: () => void, strictHead?: boolean) => {
    // CIP-30 wallet compatibility: accept BOTH #6.258 AND untagged non-empty arrays on witness sets!
    const { length } = reader.readArrayOrSetHeader({
      requireSetTag: false,
      allowSetTag: true,
      requireNonEmpty: true,
      label,
      strictHead,
    });
    let count = 0;
    if (length === -1) {
      while (reader.peekByte() !== 0xff) {
        onItem();
        count++;
      }
      reader.readByte();
      if (count === 0) {
        throw new Error(`Witness set ${label} must not be empty when present`);
      }
    } else {
      for (let i = 0; i < length; i++) {
        onItem();
        count++;
      }
    }
  };

  const readExUnits = (): { readonly mem: bigint; readonly steps: bigint } => {
    const h = reader.readHead();
    if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
      throw new Error("Expected 2-element array [mem, steps] for ex_units");
    }
    const mem = reader.readUInt();
    const steps = reader.readUInt();
    return { mem, steps };
  };

  const readRedeemerTag = (): { readonly tag: ConwayRedeemerTag; readonly tagNum: number } => {
    const tagNum = reader.readSafeUInt("redeemer_tag");
    const tag = REDEEMER_TAG_BY_NUM[tagNum];
    if (tag === undefined) {
      throw new Error(`Unsupported Conway redeemer tag: ${tagNum} (expected 0..5)`);
    }
    return { tag, tagNum };
  };

  const readWitnessEntry = () => {
    const kHead = reader.readHead();
    if (kHead.major !== 0 || kHead.ai === 31 || kHead.arg > 7n) {
      throw new Error(`Invalid transaction_witness_set key: major=${kHead.major}, arg=${kHead.arg.toString()}`);
    }
    const key = Number(kHead.arg);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate transaction_witness_set key: ${key}`);
    }
    seenKeys.add(key);

    switch (key) {
      case 0: {
        const seenVkeys = new Set<string>();
        readWitnessArray(
          "witness.vkeywitness",
          () => {
            // Always enforce minimal heads & no indefinite byte strings on witness key 0 (even post-signing)
            const h = reader.readHead(true);
            if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
              throw new Error("vkeywitness must be a 2-element array [vkey32, sig64]");
            }
            const vkey = reader.readBytes(32, undefined, true);
            const sig = reader.readBytes(64, undefined, true);
            const vkeyHex = bytesToHex(vkey);
            if (seenVkeys.has(vkeyHex)) {
              throw new Error(`Duplicate vkeywitness for vkey ${vkeyHex}`);
            }
            seenVkeys.add(vkeyHex);
            vkeyWitnesses.push({ vkeyHex, signatureHex: bytesToHex(sig) });
          },
          true,
        );
        break;
      }
      case 1: {
        const seenNative = new Set<string>();
        readWitnessArray("witness.native_script", () => {
          const raw = scanCborItemRaw(reader, maxDepth, maxNodes);
          const rawHash = blake2b256Hex(raw);
          if (seenNative.has(rawHash)) {
            throw new Error("Duplicate element in witness.native_script");
          }
          seenNative.add(rawHash);
          const prefixed = new Uint8Array(1 + raw.length);
          prefixed[0] = 0;
          prefixed.set(raw, 1);
          nativeScriptHashes.push(blake2b224Hex(prefixed));
          nativeRawHashes.push(rawHash);
        });
        break;
      }
      case 2: {
        const seenBootstrap = new Set<string>();
        readWitnessArray("witness.bootstrap_witness", () => {
          const raw = scanCborItemRaw(reader, maxDepth, maxNodes);
          const rawHash = blake2b256Hex(raw);
          if (seenBootstrap.has(rawHash)) {
            throw new Error("Duplicate element in witness.bootstrap_witness");
          }
          seenBootstrap.add(rawHash);
          bootstrapRawHashes.push(rawHash);
        });
        break;
      }
      case 3: {
        const seenV1 = new Set<string>();
        readWitnessArray("witness.plutus_v1_script", () => {
          const raw = reader.readBytes();
          const rawHash = blake2b256Hex(raw);
          if (seenV1.has(rawHash)) {
            throw new Error("Duplicate element in witness.plutus_v1_script");
          }
          seenV1.add(rawHash);
          const prefixed = new Uint8Array(1 + raw.length);
          prefixed[0] = 1;
          prefixed.set(raw, 1);
          plutusV1ScriptHashes.push(blake2b224Hex(prefixed));
          v1RawHashes.push(rawHash);
        });
        break;
      }
      case 4: {
        const key4Start = reader.offset;
        const seenPd = new Set<string>();
        readWitnessArray("witness.plutus_data", () => {
          const raw = scanCborItemRaw(reader, maxDepth, maxNodes, true);
          if (reader.strictCanonical) {
            assertCanonicalPlutusDataCbor(raw, { maxDepth, maxNodes });
          } else {
            decodePlutusData(raw, { maxDepth, maxNodes });
          }
          const rawHash = blake2b256Hex(raw);
          if (seenPd.has(rawHash)) {
            throw new Error("Duplicate element in witness.plutus_data");
          }
          seenPd.add(rawHash);
          plutusDataRawHashes.push(rawHash);
        });
        plutusDataWireHash = blake2b256Hex(reader.bytes.subarray(key4Start, reader.offset));
        break;
      }
      case 5: {
        const key5Start = reader.offset;
        const firstMajor = reader.peekByte() >>> 5;
        const seenRedeemers = new Set<string>();
        const pushRedeemer = (
          tag: ConwayRedeemerTag,
          tagNum: number,
          index: number,
          rawData: Uint8Array,
          exUnits: { readonly mem: bigint; readonly steps: bigint },
        ) => {
          const rk = `${tagNum}:${index}`;
          if (seenRedeemers.has(rk)) {
            throw new Error(`Duplicate redeemer (${tag}:${index}) in witness set`);
          }
          seenRedeemers.add(rk);
          if (reader.strictCanonical) {
            assertCanonicalPlutusDataCbor(rawData, { maxDepth, maxNodes });
          }
          const data = decodePlutusData(rawData, { maxDepth, maxNodes });
          redeemers.push({
            tag,
            tagNum,
            index,
            data,
            rawDataHex: bytesToHex(rawData),
            exUnits,
          });
        };

        if (firstMajor === 4) {
          // Alonzo array format: [+ [tag, index, data, ex_units]]
          const arrHead = reader.readHead();
          const readAlonzoEntry = () => {
            const eh = reader.readHead();
            if (eh.major !== 4 || eh.ai === 31 || eh.arg !== 4n) {
              throw new Error("Alonzo redeemer entry must be a 4-element array");
            }
            const { tag, tagNum } = readRedeemerTag();
            const index = reader.readSafeUInt("redeemer_index");
            const rawData = scanCborItemRaw(reader, maxDepth, maxNodes, true);
            const exUnits = readExUnits();
            pushRedeemer(tag, tagNum, index, rawData, exUnits);
          };
          let count = 0;
          if (arrHead.ai === 31) {
            if (reader.strictCanonical) {
              throw new Error(
                "Indefinite-length CBOR array forbidden for witness.redeemers in canonical mode",
              );
            }
            while (reader.peekByte() !== 0xff) {
              readAlonzoEntry();
              count++;
            }
            reader.readByte();
          } else {
            if (arrHead.arg > BigInt(reader.remaining())) {
              throw new Error("Alonzo redeemers array length exceeds remaining input");
            }
            const len = Number(arrHead.arg);
            for (let i = 0; i < len; i++) {
              readAlonzoEntry();
              count++;
            }
          }
          if (count === 0) {
            throw new Error("witness.redeemers array must not be empty when present");
          }
        } else if (firstMajor === 5) {
          // Conway map format: { + [tag, index] => [data, ex_units] }
          const rMapLen = reader.readMapHeader("witness.redeemers");
          const readConwayEntry = () => {
            const kh = reader.readHead();
            if (kh.major !== 4 || kh.ai === 31 || kh.arg !== 2n) {
              throw new Error("Conway redeemer key must be a 2-element array [tag, index]");
            }
            const { tag, tagNum } = readRedeemerTag();
            const index = reader.readSafeUInt("redeemer_index");
            const vh = reader.readHead();
            if (vh.major !== 4 || vh.ai === 31 || vh.arg !== 2n) {
              throw new Error("Conway redeemer value must be a 2-element array [data, ex_units]");
            }
            const rawData = scanCborItemRaw(reader, maxDepth, maxNodes, true);
            const exUnits = readExUnits();
            pushRedeemer(tag, tagNum, index, rawData, exUnits);
          };
          let count = 0;
          if (rMapLen === -1) {
            while (reader.peekByte() !== 0xff) {
              readConwayEntry();
              count++;
            }
            reader.readByte();
          } else {
            for (let i = 0; i < rMapLen; i++) {
              readConwayEntry();
              count++;
            }
          }
          if (count === 0) {
            throw new Error("witness.redeemers map must not be empty when present");
          }
        } else {
          throw new Error(`Invalid witness.redeemers major type: ${firstMajor}`);
        }
        redeemersWireHash = blake2b256Hex(reader.bytes.subarray(key5Start, reader.offset));
        break;
      }
      case 6: {
        const seenV2 = new Set<string>();
        readWitnessArray("witness.plutus_v2_script", () => {
          const raw = reader.readBytes();
          const rawHash = blake2b256Hex(raw);
          if (seenV2.has(rawHash)) {
            throw new Error("Duplicate element in witness.plutus_v2_script");
          }
          seenV2.add(rawHash);
          const prefixed = new Uint8Array(1 + raw.length);
          prefixed[0] = 2;
          prefixed.set(raw, 1);
          plutusV2ScriptHashes.push(blake2b224Hex(prefixed));
          v2RawHashes.push(rawHash);
        });
        break;
      }
      case 7: {
        const seenV3 = new Set<string>();
        readWitnessArray("witness.plutus_v3_script", () => {
          const raw = reader.readBytes();
          const rawHash = blake2b256Hex(raw);
          if (seenV3.has(rawHash)) {
            throw new Error("Duplicate element in witness.plutus_v3_script");
          }
          seenV3.add(rawHash);
          const prefixed = new Uint8Array(1 + raw.length);
          prefixed[0] = 3;
          prefixed.set(raw, 1);
          plutusV3ScriptHashes.push(blake2b224Hex(prefixed));
          v3RawHashes.push(rawHash);
        });
        break;
      }
    }
  };

  if (mapLen === -1) {
    while (reader.peekByte() !== 0xff) readWitnessEntry();
    reader.readByte();
  } else {
    for (let i = 0; i < mapLen; i++) readWitnessEntry();
  }

  const fingerprint = computeWitnessSetFingerprint({
    nativeRawHashes,
    bootstrapRawHashes,
    v1RawHashes,
    plutusDataRawHashes,
    redeemers,
    v2RawHashes,
    v3RawHashes,
    scriptDataHash,
    plutusDataWireHash,
    redeemersWireHash,
  });

  return {
    vkeyWitnesses,
    nativeScriptHashes,
    bootstrapWitnessCount: bootstrapRawHashes.length,
    plutusV1ScriptHashes,
    plutusV2ScriptHashes,
    plutusV3ScriptHashes,
    plutusDataCount: plutusDataRawHashes.length,
    redeemers,
    fingerprint,
  };
}

// ----------------------------------------------------------------------------
// Auxiliary Data Decoder (Shelley Map, Shelley-MA Tuple, Alonzo/Conway #6.259)
// ----------------------------------------------------------------------------

function readMetadataMapLabels(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
): readonly number[] {
  const mLen = reader.readMapHeader("auxiliary_metadata");
  const seen = new Set<number>();
  const labels: number[] = [];
  const readOne = () => {
    const label = reader.readSafeUInt("metadata_label");
    if (seen.has(label)) {
      throw new Error(`Duplicate metadata label ${label} in auxiliary_data`);
    }
    seen.add(label);
    labels.push(label);
    scanCborItemRaw(reader, maxDepth, maxNodes);
  };
  if (mLen === -1) {
    while (reader.peekByte() !== 0xff) readOne();
    reader.readByte();
  } else {
    for (let i = 0; i < mLen; i++) readOne();
  }
  labels.sort((a, b) => a - b);
  return labels;
}

function readScriptListNonEmpty(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
): boolean {
  const h = reader.readHead();
  if (h.major !== 4) {
    throw new Error(`Expected array for auxiliary scripts, got major ${h.major}`);
  }
  let count = 0;
  if (h.ai === 31) {
    if (reader.strictCanonical) {
      throw new Error("Indefinite-length CBOR array forbidden for auxiliary scripts in canonical mode");
    }
    while (reader.peekByte() !== 0xff) {
      scanCborItemRaw(reader, maxDepth, maxNodes);
      count++;
    }
    reader.readByte();
  } else {
    if (h.arg > BigInt(reader.remaining())) {
      throw new Error("Auxiliary scripts array length exceeds remaining input");
    }
    const len = Number(h.arg);
    for (let i = 0; i < len; i++) {
      scanCborItemRaw(reader, maxDepth, maxNodes);
      count++;
    }
  }
  return count > 0;
}

function readAuxiliaryData(
  reader: ConwayCborReader,
  maxDepth: number,
  maxNodes: number,
): DecodedAuxiliaryData | null {
  if (reader.peekByte() === 0xf6) {
    reader.readByte();
    return null;
  }
  const start = reader.offset;
  const firstMajor = reader.peekByte() >>> 5;
  let format: "shelley" | "shelley-ma" | "conway-259";
  let labels: readonly number[] = [];
  let hasAuxiliaryScripts = false;

  if (firstMajor === 5) {
    format = "shelley";
    labels = readMetadataMapLabels(reader, maxDepth, maxNodes);
  } else if (firstMajor === 4) {
    format = "shelley-ma";
    const h = reader.readHead();
    if (h.ai === 31 || h.arg !== 2n) {
      throw new Error("Shelley-MA auxiliary_data must be a 2-element array [metadata, scripts]");
    }
    labels = readMetadataMapLabels(reader, maxDepth, maxNodes);
    hasAuxiliaryScripts = readScriptListNonEmpty(reader, maxDepth, maxNodes);
  } else if (firstMajor === 6) {
    const tagHead = reader.readHead();
    if (tagHead.arg !== 259n) {
      throw new Error(`Unsupported auxiliary_data CBOR tag: #6.${tagHead.arg.toString()}`);
    }
    format = "conway-259";
    const mapLen = reader.readMapHeader("auxiliary_data_259");
    const seenKeys = new Set<number>();
    const readEntry = () => {
      const key = reader.readSafeUInt("auxiliary_data_259_key");
      if (seenKeys.has(key)) {
        throw new Error(`Duplicate key ${key} in #6.259 auxiliary_data`);
      }
      seenKeys.add(key);
      if (key === 0) {
        labels = readMetadataMapLabels(reader, maxDepth, maxNodes);
      } else if (key === 1 || key === 2 || key === 3 || key === 4) {
        if (readScriptListNonEmpty(reader, maxDepth, maxNodes)) {
          hasAuxiliaryScripts = true;
        }
      } else {
        throw new Error(`Unknown key ${key} in #6.259 auxiliary_data (expected 0..4)`);
      }
    };
    if (mapLen === -1) {
      while (reader.peekByte() !== 0xff) readEntry();
      reader.readByte();
    } else {
      for (let i = 0; i < mapLen; i++) readEntry();
    }
  } else {
    throw new Error(`Invalid auxiliary_data CBOR major type: ${firstMajor}`);
  }

  const rawBytes = reader.bytes.subarray(start, reader.offset);
  return {
    format,
    labels,
    hasAuxiliaryScripts,
    rawAuxiliaryDataHex: bytesToHex(rawBytes),
    computedAuxiliaryDataHash: blake2b256Hex(rawBytes),
  };
}

// ----------------------------------------------------------------------------
// Full Conway Transaction Decoder
// ----------------------------------------------------------------------------

export function decodeConwayTransaction(
  txBytes: Uint8Array,
  options: ConwayCborOptions = {},
): DecodedConwayTransaction {
  const { strictCanonical, maxDepth, maxNodes } = validateLimits(options);
  if (txBytes.length === 0) {
    throw new Error("Empty Conway transaction CBOR");
  }

  // Duplicate-key and RFC 8949 canonical structural scan over the entire transaction
  // (allowIndefinite=true here so inline PlutusData in witness keys 4/5 can be validated by assertCanonicalPlutusDataCbor;
  //  body, witness containers, and auxiliary_data each strictly reject ai===31 below)
  if (strictCanonical) {
    const preReader = new ConwayCborReader(txBytes, true, 0);
    scanCborItemRaw(preReader, maxDepth, maxNodes, true);
    if (preReader.offset !== txBytes.length) {
      throw new Error(
        `Trailing bytes in Conway transaction CBOR: consumed ${preReader.offset} of ${txBytes.length}`,
      );
    }
  }

  const reader = new ConwayCborReader(txBytes, strictCanonical, 0);
  const topHead = reader.readHead();
  if (topHead.major !== 4 || topHead.ai === 31 || topHead.arg !== 4n) {
    throw new Error("Conway transaction must be a 4-element CBOR array [body, witness, is_valid, aux]");
  }

  // Element 0: transaction_body (slice exact raw bytes so txBodyHash = blake2b256(bodyBytes))
  const bodySlice = scanCborItemRaw(reader, maxDepth, maxNodes);
  const body = decodeConwayTxBody(bodySlice, { strictCanonical, maxDepth, maxNodes });

  // Element 1: transaction_witness_set
  const witnessSet = readWitnessSet(reader, maxDepth, maxNodes, body.scriptDataHash);

  // Element 2: is_valid (boolean)
  const isValid = reader.readBool();

  // Element 3: auxiliary_data | null
  const auxiliaryData = readAuxiliaryData(reader, maxDepth, maxNodes);

  if (reader.offset !== txBytes.length) {
    throw new Error(
      `Trailing bytes after Conway transaction 4-tuple: consumed ${reader.offset} of ${txBytes.length}`,
    );
  }

  return {
    body,
    witnessSet,
    isValid,
    auxiliaryData,
    rawTxHex: bytesToHex(txBytes),
  };
}

// ----------------------------------------------------------------------------
// Canonical Conway CBOR Encoder (Tx Body + Full Transaction)
// ----------------------------------------------------------------------------

export interface ConwayTxOutputEncodeInput {
  readonly address: Address;
  readonly value: Value;
  readonly datum?: PlutusData | null;
  readonly datumHash?: Hash32 | null;
  readonly referenceScript?: {
    readonly version: 0 | 1 | 2 | 3;
    readonly bytes: Uint8Array;
  } | null;
}

export type ConwayCertificateEncodeInput =
  | { readonly kind: "RegisterCredential"; readonly credential: Credential; readonly deposit?: bigint | null }
  | { readonly kind: "UnregisterCredential"; readonly credential: Credential; readonly deposit?: bigint | null }
  | { readonly kind: "DelegatePool"; readonly credential: Credential; readonly poolId: Hash28 }
  | { readonly kind: "DelegateVote"; readonly credential: Credential; readonly drep: string };

export interface ConwayWithdrawalEncodeInput {
  readonly credential: Credential;
  readonly lovelace: bigint;
}

export interface ConwayMintEncodeInput {
  readonly policy: Hash28;
  readonly tokens: Readonly<Record<HexString, bigint>>;
}

export interface ConwayTxBodyEncodeInput {
  readonly networkId: CardanoNetworkId;
  readonly inputs: readonly OutputReference[];
  readonly outputs: readonly ConwayTxOutputEncodeInput[];
  readonly feeLovelace: bigint;
  readonly ttl?: bigint | null;
  readonly certificates?: readonly ConwayCertificateEncodeInput[];
  readonly withdrawals?: readonly ConwayWithdrawalEncodeInput[];
  readonly auxiliaryDataHash?: Hash32 | null;
  readonly validityIntervalStart?: bigint | null;
  readonly mints?: readonly ConwayMintEncodeInput[];
  readonly scriptDataHash?: Hash32 | null;
  readonly collateralInputs?: readonly OutputReference[];
  readonly requiredSigners?: readonly Hash28[];
  readonly includeNetworkId?: boolean;
  readonly collateralReturn?: ConwayTxOutputEncodeInput | null;
  readonly totalCollateral?: bigint | null;
  readonly referenceInputs?: readonly OutputReference[];
  /** Optional raw governance entries for testing Conway verifier rejection */
  readonly votingProcedures?: readonly { readonly voterKeyHash: Hash28; readonly govTxId: Hash32; readonly govIndex: number; readonly vote: 0 | 1 | 2 }[];
  readonly proposalProcedures?: readonly { readonly deposit: bigint; readonly rewardCredential: Credential }[];
  readonly currentTreasuryValue?: bigint | null;
  readonly donationLovelace?: bigint | null;
}

export interface ConwayRedeemerEncodeInput {
  readonly tag: ConwayRedeemerTag;
  readonly index: number;
  readonly data: PlutusData;
  readonly exUnits?: { readonly mem: bigint; readonly steps: bigint };
}

export interface ConwayWitnessSetEncodeInput {
  readonly vkeyWitnesses?: readonly DecodedVkeyWitness[];
  readonly nativeScriptsCbor?: readonly Uint8Array[];
  readonly plutusV1Scripts?: readonly Uint8Array[];
  readonly plutusData?: readonly PlutusData[];
  readonly redeemers?: readonly ConwayRedeemerEncodeInput[];
  readonly plutusV2Scripts?: readonly Uint8Array[];
  readonly plutusV3Scripts?: readonly Uint8Array[];
}

export interface ConwayTransactionEncodeInput {
  readonly body: ConwayTxBodyEncodeInput;
  readonly witnessSet?: ConwayWitnessSetEncodeInput;
  readonly isValid?: boolean;
  readonly auxiliaryData?: Readonly<Record<number, unknown>> | null;
  readonly auxiliaryScripts?: {
    readonly nativeScriptsCbor?: readonly Uint8Array[];
    readonly plutusV3Scripts?: readonly Uint8Array[];
  } | null;
}

export interface EncodedConwayTransaction {
  readonly txBytes: Uint8Array;
  readonly txHex: HexString;
  readonly bodyBytes: Uint8Array;
  readonly txBodyHex: HexString;
  readonly txBodyHash: Hash32;
  readonly auxiliaryDataHash: Hash32 | null;
}

function writeOutRef(writer: ConwayCborWriter, ref: OutputReference): void {
  const txId = hexToBytes(ref.transactionId);
  if (txId.length !== 32) {
    throw new Error(`Invalid OutRef transactionId length: ${txId.length}`);
  }
  if (!Number.isSafeInteger(ref.outputIndex) || ref.outputIndex < 0) {
    throw new Error(`Invalid OutRef outputIndex: ${ref.outputIndex}`);
  }
  writer.writeArrayHeader(2);
  writer.writeByteString(txId);
  writer.writeUInt(ref.outputIndex);
}

function writePostAlonzoOutput(
  writer: ConwayCborWriter,
  networkId: CardanoNetworkId,
  out: ConwayTxOutputEncodeInput,
): void {
  const hasDatum = (out.datum !== undefined && out.datum !== null) ||
    (out.datumHash !== undefined && out.datumHash !== null);
  const hasRefScript = out.referenceScript !== undefined && out.referenceScript !== null;
  let fieldCount = 2;
  if (hasDatum) fieldCount++;
  if (hasRefScript) fieldCount++;

  writer.writeMapHeader(fieldCount);

  // 0: address
  writer.writeUInt(0);
  writer.writeByteString(hexToBytes(encodeCardanoAddressHex(networkId, out.address)));

  // 1: value
  writer.writeUInt(1);
  if (out.value.lovelace < 0n) {
    throw new Error(`Output lovelace cannot be negative: ${out.value.lovelace}`);
  }
  const byPolicy = new Map<string, Map<string, bigint>>();
  for (const [k, qty] of Object.entries(out.value.assets)) {
    if (qty === 0n) continue;
    if (qty < 0n) {
      throw new Error(`Output asset quantity must be positive for ${k}: ${qty}`);
    }
    const dot = k.indexOf(".");
    if (dot < 0) throw new Error(`Invalid asset key (expected policy.nameHex): ${k}`);
    const pol = k.slice(0, dot).toLowerCase();
    const name = k.slice(dot + 1).toLowerCase();
    let tokMap = byPolicy.get(pol);
    if (!tokMap) {
      tokMap = new Map();
      byPolicy.set(pol, tokMap);
    }
    tokMap.set(name, (tokMap.get(name) ?? 0n) + qty);
  }

  if (byPolicy.size === 0) {
    writer.writeUInt(out.value.lovelace);
  } else {
    writer.writeArrayHeader(2);
    writer.writeUInt(out.value.lovelace);
    const sortedPolicies = [...byPolicy.entries()]
      .map(([polHex, tokMap]) => ({ polBytes: hexToBytes(polHex), tokMap }))
      .sort((a, b) => compareBytes(a.polBytes, b.polBytes));
    writer.writeMapHeader(sortedPolicies.length);
    for (const { polBytes, tokMap } of sortedPolicies) {
      if (polBytes.length !== 28) throw new Error(`Invalid policy length: ${polBytes.length}`);
      writer.writeByteString(polBytes);
      const sortedTokens = [...tokMap.entries()]
        .map(([nameHex, qty]) => ({ nameBytes: hexToBytes(nameHex), qty }))
        .sort((a, b) => compareCborBytesCanonical(a.nameBytes, b.nameBytes));
      writer.writeMapHeader(sortedTokens.length);
      for (const { nameBytes, qty } of sortedTokens) {
        if (nameBytes.length > 32) throw new Error(`Asset name exceeds 32 bytes: ${nameBytes.length}`);
        writer.writeByteString(nameBytes);
        writer.writeUInt(qty);
      }
    }
  }

  // 2: datum_option
  if (hasDatum) {
    writer.writeUInt(2);
    writer.writeArrayHeader(2);
    if (out.datum !== undefined && out.datum !== null) {
      writer.writeUInt(1);
      writer.writeTag(24);
      writer.writeByteString(encodePlutusData(out.datum));
    } else {
      const dh = hexToBytes(out.datumHash!);
      if (dh.length !== 32) throw new Error(`Invalid datumHash length: ${dh.length}`);
      writer.writeUInt(0);
      writer.writeByteString(dh);
    }
  }

  // 3: script_ref (#6.24(cbor([version, payload])))
  if (hasRefScript) {
    const rs = out.referenceScript!;
    const inner = new ConwayCborWriter(16 + rs.bytes.length);
    inner.writeArrayHeader(2);
    inner.writeUInt(rs.version);
    if (rs.version === 0) {
      inner.pushBytes(rs.bytes);
    } else {
      inner.writeByteString(rs.bytes);
    }
    writer.writeUInt(3);
    writer.writeTag(24);
    writer.writeByteString(inner.toUint8Array());
  }
}

/** Encode a CBOR array of Conway `transaction_input` tuples `[txIdBytes, index]` (e.g. for `aiken tx simulate`). */
export function encodeConwayTxInputsCbor(inputs: readonly OutputReference[]): Uint8Array {
  const writer = new ConwayCborWriter(16 + inputs.length * 40);
  writer.writeArrayHeader(inputs.length);
  for (const ref of inputs) {
    writeOutRef(writer, ref);
  }
  return writer.toUint8Array();
}

/** Encode a CBOR array of Conway Post-Alonzo `transaction_output` maps (e.g. for `aiken tx simulate`). */
export function encodeConwayTxOutputsCbor(
  networkId: CardanoNetworkId,
  outputs: readonly ConwayTxOutputEncodeInput[],
): Uint8Array {
  assertNetworkId(networkId);
  const writer = new ConwayCborWriter(64 + outputs.length * 128);
  writer.writeArrayHeader(outputs.length);
  for (const out of outputs) {
    writePostAlonzoOutput(writer, networkId, out);
  }
  return writer.toUint8Array();
}

function writeStakeCredential(writer: ConwayCborWriter, cred: Credential): void {
  const hashBytes = hexToBytes(cred.hash);
  if (hashBytes.length !== 28) {
    throw new Error(`Invalid credential hash length: ${hashBytes.length}`);
  }
  writer.writeArrayHeader(2);
  writer.writeUInt(cred.type === "Script" ? 1 : 0);
  writer.writeByteString(hashBytes);
}

function writeDrep(writer: ConwayCborWriter, drep: string): void {
  if (drep === "always_abstain") {
    writer.writeArrayHeader(1);
    writer.writeUInt(2);
    return;
  }
  if (drep === "always_no_confidence") {
    writer.writeArrayHeader(1);
    writer.writeUInt(3);
    return;
  }
  if (drep.startsWith("key:")) {
    writer.writeArrayHeader(2);
    writer.writeUInt(0);
    writer.writeByteString(hexToBytes(drep.slice(4)));
    return;
  }
  if (drep.startsWith("script:")) {
    writer.writeArrayHeader(2);
    writer.writeUInt(1);
    writer.writeByteString(hexToBytes(drep.slice(7)));
    return;
  }
  throw new Error(`Invalid Conway DRep string: ${drep}`);
}

function writeCertificate(writer: ConwayCborWriter, cert: ConwayCertificateEncodeInput): void {
  switch (cert.kind) {
    case "RegisterCredential": {
      if (cert.deposit !== undefined && cert.deposit !== null) {
        writer.writeArrayHeader(3);
        writer.writeUInt(7);
        writeStakeCredential(writer, cert.credential);
        writer.writeUInt(cert.deposit);
      } else {
        writer.writeArrayHeader(2);
        writer.writeUInt(0);
        writeStakeCredential(writer, cert.credential);
      }
      break;
    }
    case "UnregisterCredential": {
      if (cert.deposit !== undefined && cert.deposit !== null) {
        writer.writeArrayHeader(3);
        writer.writeUInt(8);
        writeStakeCredential(writer, cert.credential);
        writer.writeUInt(cert.deposit);
      } else {
        writer.writeArrayHeader(2);
        writer.writeUInt(1);
        writeStakeCredential(writer, cert.credential);
      }
      break;
    }
    case "DelegatePool": {
      const poolBytes = hexToBytes(cert.poolId);
      if (poolBytes.length !== 28) throw new Error(`Invalid poolId length: ${poolBytes.length}`);
      writer.writeArrayHeader(3);
      writer.writeUInt(2);
      writeStakeCredential(writer, cert.credential);
      writer.writeByteString(poolBytes);
      break;
    }
    case "DelegateVote": {
      writer.writeArrayHeader(3);
      writer.writeUInt(9);
      writeStakeCredential(writer, cert.credential);
      writeDrep(writer, cert.drep);
      break;
    }
  }
}

export function encodeConwayTxBody(input: ConwayTxBodyEncodeInput): Uint8Array {
  assertNetworkId(input.networkId);
  if (input.inputs.length === 0) {
    throw new Error("Conway transaction_body requires at least one input");
  }
  if (input.feeLovelace < 0n) {
    throw new Error(`Invalid negative feeLovelace: ${input.feeLovelace}`);
  }

  // Sort and deduplicate sets canonically
  const sortedInputs = [...input.inputs].sort(compareOutRef);
  for (let i = 1; i < sortedInputs.length; i++) {
    if (compareOutRef(sortedInputs[i - 1]!, sortedInputs[i]!) === 0) {
      throw new Error("Duplicate input OutRef in encodeConwayTxBody");
    }
  }

  // Normalize mint map (filter zeros, merge duplicates across PlannedMint entries)
  const mintByPolicy = new Map<string, Map<string, bigint>>();
  for (const m of input.mints ?? []) {
    const pol = m.policy.toLowerCase();
    for (const [name, qty] of Object.entries(m.tokens)) {
      if (qty === 0n) continue;
      let tokMap = mintByPolicy.get(pol);
      if (!tokMap) {
        tokMap = new Map();
        mintByPolicy.set(pol, tokMap);
      }
      const normName = name.toLowerCase();
      const next = (tokMap.get(normName) ?? 0n) + qty;
      if (next === 0n) tokMap.delete(normName);
      else tokMap.set(normName, next);
    }
  }
  for (const [pol, tokMap] of mintByPolicy.entries()) {
    if (tokMap.size === 0) mintByPolicy.delete(pol);
  }

  // Sort withdrawals by raw reward account bytes (RFC 8949 map key order)
  const sortedWithdrawals = (input.withdrawals ?? [])
    .map((w) => ({
      rewardBytes: hexToBytes(encodeRewardAccountHex(input.networkId, w.credential)),
      lovelace: w.lovelace,
    }))
    .sort((a, b) => compareBytes(a.rewardBytes, b.rewardBytes));
  for (let i = 1; i < sortedWithdrawals.length; i++) {
    if (compareBytes(sortedWithdrawals[i - 1]!.rewardBytes, sortedWithdrawals[i]!.rewardBytes) === 0) {
      throw new Error("Duplicate withdrawal reward account in encodeConwayTxBody");
    }
  }

  // Sort collateral inputs
  const sortedCollateral = [...(input.collateralInputs ?? [])].sort(compareOutRef);
  for (let i = 1; i < sortedCollateral.length; i++) {
    if (compareOutRef(sortedCollateral[i - 1]!, sortedCollateral[i]!) === 0) {
      throw new Error("Duplicate collateral OutRef in encodeConwayTxBody");
    }
  }

  // Sort and deduplicate required signers
  const signerMap = new Map<string, Uint8Array>();
  for (const vkh of input.requiredSigners ?? []) {
    const norm = vkh.toLowerCase();
    const b = hexToBytes(norm);
    if (b.length !== 28) throw new Error(`Invalid requiredSigner hash length: ${b.length}`);
    signerMap.set(norm, b);
  }
  const sortedSigners = [...signerMap.values()].sort(compareBytes);

  // Sort and deduplicate reference inputs
  const refInputMap = new Map<string, OutputReference>();
  for (const r of input.referenceInputs ?? []) {
    refInputMap.set(`${r.transactionId.toLowerCase()}#${r.outputIndex}`, {
      transactionId: r.transactionId.toLowerCase(),
      outputIndex: r.outputIndex,
    });
  }
  const sortedRefInputs = [...refInputMap.values()].sort(compareOutRef);

  // Encode & deduplicate certificates (#6.258 set — preserve semantic execution order!)
  const encodedCerts: Uint8Array[] = [];
  const seenCertHex = new Set<string>();
  for (const c of input.certificates ?? []) {
    const cw = new ConwayCborWriter(96);
    writeCertificate(cw, c);
    const bytes = cw.toUint8Array();
    const hex = bytesToHex(bytes);
    if (!seenCertHex.has(hex)) {
      seenCertHex.add(hex);
      encodedCerts.push(bytes);
    }
  }

  const votes = input.votingProcedures ?? [];

  // Encode, deduplicate, and canonically sort proposal_procedures (#6.258 set)
  const rawProposals: Uint8Array[] = [];
  for (const p of input.proposalProcedures ?? []) {
    const pw = new ConwayCborWriter(128);
    pw.writeArrayHeader(4);
    pw.writeUInt(p.deposit);
    pw.writeByteString(hexToBytes(encodeRewardAccountHex(input.networkId, p.rewardCredential)));
    pw.writeArrayHeader(1);
    pw.writeUInt(6); // info_action
    pw.writeArrayHeader(2);
    pw.writeTextString("https://example.invalid");
    pw.writeByteString(new Uint8Array(32));
    rawProposals.push(pw.toUint8Array());
  }
  const encodedProposals = dedupAndSortCborItems(rawProposals);

  if (input.donationLovelace !== undefined && input.donationLovelace !== null && input.donationLovelace < 0n) {
    throw new Error(`Invalid negative donationLovelace: ${input.donationLovelace}`);
  }
  const hasDonation =
    input.donationLovelace !== undefined &&
    input.donationLovelace !== null &&
    input.donationLovelace > 0n;

  // Count present map keys
  let keyCount = 3; // 0, 1, 2
  if (input.ttl !== undefined && input.ttl !== null) keyCount++;
  if (encodedCerts.length > 0) keyCount++;
  if (sortedWithdrawals.length > 0) keyCount++;
  if (input.auxiliaryDataHash !== undefined && input.auxiliaryDataHash !== null) keyCount++;
  if (input.validityIntervalStart !== undefined && input.validityIntervalStart !== null) keyCount++;
  if (mintByPolicy.size > 0) keyCount++;
  if (input.scriptDataHash !== undefined && input.scriptDataHash !== null) keyCount++;
  if (sortedCollateral.length > 0) keyCount++;
  if (sortedSigners.length > 0) keyCount++;
  if (input.includeNetworkId) keyCount++;
  if (input.collateralReturn !== undefined && input.collateralReturn !== null) keyCount++;
  if (input.totalCollateral !== undefined && input.totalCollateral !== null) keyCount++;
  if (sortedRefInputs.length > 0) keyCount++;
  if (votes.length > 0) keyCount++;
  if (encodedProposals.length > 0) keyCount++;
  if (input.currentTreasuryValue !== undefined && input.currentTreasuryValue !== null) keyCount++;
  if (hasDonation) keyCount++;

  const writer = new ConwayCborWriter(512);
  writer.writeMapHeader(keyCount);

  // 0: inputs (#6.258)
  writer.writeUInt(0);
  writer.writeSetHeader(sortedInputs.length);
  for (const ref of sortedInputs) writeOutRef(writer, ref);

  // 1: outputs
  writer.writeUInt(1);
  writer.writeArrayHeader(input.outputs.length);
  for (const out of input.outputs) writePostAlonzoOutput(writer, input.networkId, out);

  // 2: fee
  writer.writeUInt(2);
  writer.writeUInt(input.feeLovelace);

  // 3: ttl
  if (input.ttl !== undefined && input.ttl !== null) {
    writer.writeUInt(3);
    writer.writeUInt(input.ttl);
  }

  // 4: certificates (#6.258)
  if (encodedCerts.length > 0) {
    writer.writeUInt(4);
    writer.writeSetHeader(encodedCerts.length);
    for (const cBytes of encodedCerts) writer.pushBytes(cBytes);
  }

  // 5: withdrawals
  if (sortedWithdrawals.length > 0) {
    writer.writeUInt(5);
    writer.writeMapHeader(sortedWithdrawals.length);
    for (const w of sortedWithdrawals) {
      writer.writeByteString(w.rewardBytes);
      writer.writeUInt(w.lovelace);
    }
  }

  // 7: auxiliary_data_hash
  if (input.auxiliaryDataHash !== undefined && input.auxiliaryDataHash !== null) {
    const h = hexToBytes(input.auxiliaryDataHash);
    if (h.length !== 32) throw new Error(`Invalid auxiliaryDataHash length: ${h.length}`);
    writer.writeUInt(7);
    writer.writeByteString(h);
  }

  // 8: validity_interval_start
  if (input.validityIntervalStart !== undefined && input.validityIntervalStart !== null) {
    writer.writeUInt(8);
    writer.writeUInt(input.validityIntervalStart);
  }

  // 9: mint
  if (mintByPolicy.size > 0) {
    writer.writeUInt(9);
    const sortedPolicies = [...mintByPolicy.entries()]
      .map(([polHex, tokMap]) => ({ polBytes: hexToBytes(polHex), tokMap }))
      .sort((a, b) => compareBytes(a.polBytes, b.polBytes));
    writer.writeMapHeader(sortedPolicies.length);
    for (const { polBytes, tokMap } of sortedPolicies) {
      if (polBytes.length !== 28) throw new Error(`Invalid mint policy length: ${polBytes.length}`);
      writer.writeByteString(polBytes);
      const sortedTokens = [...tokMap.entries()]
        .map(([nameHex, qty]) => ({ nameBytes: hexToBytes(nameHex), qty }))
        .sort((a, b) => compareCborBytesCanonical(a.nameBytes, b.nameBytes));
      writer.writeMapHeader(sortedTokens.length);
      for (const { nameBytes, qty } of sortedTokens) {
        if (nameBytes.length > 32) throw new Error(`Mint asset name exceeds 32 bytes: ${nameBytes.length}`);
        if (qty < MIN_INT64 || qty > MAX_INT64) {
          throw new Error(`Mint quantity out of Conway nonZeroInt64 range: ${qty.toString()}`);
        }
        writer.writeByteString(nameBytes);
        writer.writeSignedInt(qty);
      }
    }
  }

  // 11: script_data_hash
  if (input.scriptDataHash !== undefined && input.scriptDataHash !== null) {
    const h = hexToBytes(input.scriptDataHash);
    if (h.length !== 32) throw new Error(`Invalid scriptDataHash length: ${h.length}`);
    writer.writeUInt(11);
    writer.writeByteString(h);
  }

  // 13: collateral_inputs (#6.258)
  if (sortedCollateral.length > 0) {
    writer.writeUInt(13);
    writer.writeSetHeader(sortedCollateral.length);
    for (const ref of sortedCollateral) writeOutRef(writer, ref);
  }

  // 14: required_signers (#6.258)
  if (sortedSigners.length > 0) {
    writer.writeUInt(14);
    writer.writeSetHeader(sortedSigners.length);
    for (const s of sortedSigners) writer.writeByteString(s);
  }

  // 15: network_id
  if (input.includeNetworkId) {
    writer.writeUInt(15);
    writer.writeUInt(input.networkId);
  }

  // 16: collateral_return
  if (input.collateralReturn !== undefined && input.collateralReturn !== null) {
    writer.writeUInt(16);
    writePostAlonzoOutput(writer, input.networkId, input.collateralReturn);
  }

  // 17: total_collateral
  if (input.totalCollateral !== undefined && input.totalCollateral !== null) {
    writer.writeUInt(17);
    writer.writeUInt(input.totalCollateral);
  }

  // 18: reference_inputs (#6.258)
  if (sortedRefInputs.length > 0) {
    writer.writeUInt(18);
    writer.writeSetHeader(sortedRefInputs.length);
    for (const ref of sortedRefInputs) writeOutRef(writer, ref);
  }

  // 19: voting_procedures
  if (votes.length > 0) {
    writer.writeUInt(19);
    writer.writeMapHeader(votes.length);
    for (const v of votes) {
      writer.writeArrayHeader(2);
      writer.writeUInt(2); // drep_key_hash
      writer.writeByteString(hexToBytes(v.voterKeyHash));
      writer.writeMapHeader(1);
      writer.writeArrayHeader(2);
      writer.writeByteString(hexToBytes(v.govTxId));
      writer.writeUInt(v.govIndex);
      writer.writeArrayHeader(2);
      writer.writeUInt(v.vote);
      writer.pushByte(0xf6); // null anchor
    }
  }

  // 20: proposal_procedures (#6.258)
  if (encodedProposals.length > 0) {
    writer.writeUInt(20);
    writer.writeSetHeader(encodedProposals.length);
    for (const pBytes of encodedProposals) writer.pushBytes(pBytes);
  }

  // 21: current_treasury_value
  if (input.currentTreasuryValue !== undefined && input.currentTreasuryValue !== null) {
    writer.writeUInt(21);
    writer.writeUInt(input.currentTreasuryValue);
  }

  // 22: donation
  if (hasDonation) {
    writer.writeUInt(22);
    writer.writeUInt(input.donationLovelace!);
  }

  return writer.toUint8Array();
}

// Iterative encoder for Cardano transaction_metadatum (used in auxiliary_data #6.259)
function writeMetadatumIterative(writer: ConwayCborWriter, root: unknown): void {
  const stack: unknown[] = [root];
  let nodes = 0;

  while (stack.length > 0) {
    nodes++;
    if (nodes > DEFAULT_MAX_NODES) {
      throw new Error("Auxiliary metadata exceeds maximum node limit");
    }
    const val = stack.pop();
    if (typeof val === "bigint") {
      writer.writeSignedInt(val);
    } else if (typeof val === "number") {
      if (!Number.isSafeInteger(val)) {
        throw new Error(`Non-integer number in auxiliary metadata: ${val}`);
      }
      writer.writeSignedInt(BigInt(val));
    } else if (typeof val === "string") {
      writer.writeTextString(val);
    } else if (val instanceof Uint8Array) {
      writer.writeByteString(val);
    } else if (Array.isArray(val)) {
      writer.writeArrayHeader(val.length);
      for (let i = val.length - 1; i >= 0; i--) {
        stack.push(val[i]);
      }
    } else if (val !== null && typeof val === "object") {
      const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined);
      writer.writeMapHeader(entries.length);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, v] = entries[i]!;
        stack.push(v);
        stack.push(k);
      }
    } else {
      throw new Error(`Unsupported value type in auxiliary metadata: ${typeof val}`);
    }
  }
}

function encodeAuxiliaryData259(
  aux: Readonly<Record<number, unknown>> | null | undefined,
  auxScripts?: {
    readonly nativeScriptsCbor?: readonly Uint8Array[];
    readonly plutusV3Scripts?: readonly Uint8Array[];
  } | null,
): Uint8Array | null {
  const hasMeta = aux !== undefined && aux !== null;
  const nativeScripts = auxScripts?.nativeScriptsCbor ?? [];
  const v3Scripts = auxScripts?.plutusV3Scripts ?? [];
  if (!hasMeta && nativeScripts.length === 0 && v3Scripts.length === 0) {
    return null;
  }

  let mapEntries = 0;
  if (hasMeta) mapEntries++;
  if (nativeScripts.length > 0) mapEntries++;
  if (v3Scripts.length > 0) mapEntries++;

  const writer = new ConwayCborWriter(256);
  writer.writeTag(259);
  writer.writeMapHeader(mapEntries);

  if (hasMeta) {
    writer.writeUInt(0);
    const labelEntries = Object.entries(aux!)
      .map(([k, v]) => {
        const num = Number(k);
        if (!Number.isSafeInteger(num) || num < 0) {
          throw new Error(`Invalid auxiliary metadata label: ${k}`);
        }
        return [num, v] as const;
      })
      .sort((a, b) => a[0] - b[0]);
    writer.writeMapHeader(labelEntries.length);
    for (const [label, payload] of labelEntries) {
      writer.writeUInt(label);
      writeMetadatumIterative(writer, payload);
    }
  }

  if (nativeScripts.length > 0) {
    writer.writeUInt(1);
    writer.writeArrayHeader(nativeScripts.length);
    for (const s of nativeScripts) writer.pushBytes(s);
  }

  if (v3Scripts.length > 0) {
    writer.writeUInt(4);
    writer.writeArrayHeader(v3Scripts.length);
    for (const s of v3Scripts) writer.writeByteString(s);
  }

  return writer.toUint8Array();
}

function writeWitnessSet(writer: ConwayCborWriter, ws: ConwayWitnessSetEncodeInput | undefined): void {
  // Deduplicate and canonically sort all Conway #6.258 witness sets
  const vkeyMap = new Map<string, { readonly vk: Uint8Array; readonly sig: Uint8Array }>();
  for (const w of ws?.vkeyWitnesses ?? []) {
    const vk = hexToBytes(w.vkeyHex);
    const sig = hexToBytes(w.signatureHex);
    if (vk.length !== 32 || sig.length !== 64) {
      throw new Error("Invalid VKey witness lengths (expected 32B vkey and 64B signature)");
    }
    const vkHex = bytesToHex(vk);
    vkeyMap.set(vkHex, { vk, sig });
  }
  const vkeys = [...vkeyMap.values()].sort((a, b) => compareBytes(a.vk, b.vk));

  const nativeScripts = dedupAndSortCborItems(ws?.nativeScriptsCbor ?? []);
  const v1Scripts = dedupAndSortCborItems(ws?.plutusV1Scripts ?? []);
  const pData = dedupAndSortCborItems((ws?.plutusData ?? []).map((d) => encodePlutusData(d)));
  const redeemers = ws?.redeemers ?? [];
  const v2Scripts = dedupAndSortCborItems(ws?.plutusV2Scripts ?? []);
  const v3Scripts = dedupAndSortCborItems(ws?.plutusV3Scripts ?? []);

  let keyCount = 0;
  if (vkeys.length > 0) keyCount++;
  if (nativeScripts.length > 0) keyCount++;
  if (v1Scripts.length > 0) keyCount++;
  if (pData.length > 0) keyCount++;
  if (redeemers.length > 0) keyCount++;
  if (v2Scripts.length > 0) keyCount++;
  if (v3Scripts.length > 0) keyCount++;

  writer.writeMapHeader(keyCount);

  if (vkeys.length > 0) {
    writer.writeUInt(0);
    writer.writeSetHeader(vkeys.length);
    for (const w of vkeys) {
      writer.writeArrayHeader(2);
      writer.writeByteString(w.vk);
      writer.writeByteString(w.sig);
    }
  }

  if (nativeScripts.length > 0) {
    writer.writeUInt(1);
    writer.writeSetHeader(nativeScripts.length);
    for (const ns of nativeScripts) writer.pushBytes(ns);
  }

  if (v1Scripts.length > 0) {
    writer.writeUInt(3);
    writer.writeSetHeader(v1Scripts.length);
    for (const s of v1Scripts) writer.writeByteString(s);
  }

  if (pData.length > 0) {
    writer.writeUInt(4);
    writer.writeSetHeader(pData.length);
    for (const dBytes of pData) writer.pushBytes(dBytes);
  }

  if (redeemers.length > 0) {
    const sortedRedeemers = [...redeemers]
      .map((r) => ({ ...r, tagNum: REDEEMER_NUM_BY_TAG[r.tag] }))
      .sort((a, b) => (a.tagNum !== b.tagNum ? a.tagNum - b.tagNum : a.index - b.index));
    for (let i = 1; i < sortedRedeemers.length; i++) {
      if (
        sortedRedeemers[i - 1]!.tagNum === sortedRedeemers[i]!.tagNum &&
        sortedRedeemers[i - 1]!.index === sortedRedeemers[i]!.index
      ) {
        throw new Error(
          `Duplicate redeemer (${sortedRedeemers[i]!.tag}:${sortedRedeemers[i]!.index}) in encodeConwayTransaction`,
        );
      }
    }
    // Canonical Conway map redeemers: { [tag, index] => [data, [mem, steps]] }
    writer.writeUInt(5);
    writer.writeMapHeader(sortedRedeemers.length);
    for (const r of sortedRedeemers) {
      writer.writeArrayHeader(2);
      writer.writeUInt(r.tagNum);
      writer.writeUInt(r.index);
      writer.writeArrayHeader(2);
      writer.pushBytes(encodePlutusData(r.data));
      writer.writeArrayHeader(2);
      writer.writeUInt(r.exUnits?.mem ?? 1_000_000n);
      writer.writeUInt(r.exUnits?.steps ?? 300_000_000n);
    }
  }

  if (v2Scripts.length > 0) {
    writer.writeUInt(6);
    writer.writeSetHeader(v2Scripts.length);
    for (const s of v2Scripts) writer.writeByteString(s);
  }

  if (v3Scripts.length > 0) {
    writer.writeUInt(7);
    writer.writeSetHeader(v3Scripts.length);
    for (const s of v3Scripts) writer.writeByteString(s);
  }
}

export function encodeConwayTransaction(
  input: ConwayTransactionEncodeInput,
): EncodedConwayTransaction {
  const auxBytes = encodeAuxiliaryData259(input.auxiliaryData, input.auxiliaryScripts);
  const computedAuxHash = auxBytes ? blake2b256Hex(auxBytes) : null;
  const bodyInput: ConwayTxBodyEncodeInput =
    computedAuxHash !== null && (input.body.auxiliaryDataHash === undefined || input.body.auxiliaryDataHash === null)
      ? { ...input.body, auxiliaryDataHash: computedAuxHash }
      : input.body;

  const bodyBytes = encodeConwayTxBody(bodyInput);
  const txBodyHash = blake2b256Hex(bodyBytes);

  const writer = new ConwayCborWriter(bodyBytes.length + 256);
  writer.writeArrayHeader(4);
  writer.pushBytes(bodyBytes);
  writeWitnessSet(writer, input.witnessSet);
  writer.pushByte(input.isValid === false ? 0xf4 : 0xf5);
  if (auxBytes !== null) {
    writer.pushBytes(auxBytes);
  } else {
    writer.pushByte(0xf6);
  }

  const txBytes = writer.toUint8Array();
  return {
    txBytes,
    txHex: bytesToHex(txBytes),
    bodyBytes,
    txBodyHex: bytesToHex(bodyBytes),
    txBodyHash,
    auxiliaryDataHash: bodyInput.auxiliaryDataHash ?? null,
  };
}

/**
 * Losslessly attaches additional Ed25519 VKey witnesses to witness set key `0` of an existing
 * Conway transaction WITHOUT re-encoding the transaction body, keys `1..7` of the witness set,
 * `is_valid`, or `auxiliary_data`.
 */
export function attachVkeyWitnessesToConwayTx(
  txBytes: Uint8Array,
  newVkeys: readonly DecodedVkeyWitness[],
): Uint8Array {
  const reader = new ConwayCborReader(txBytes, false, 0);
  const topHead = reader.readHead(false);
  if (topHead.major !== 4 || topHead.ai === 31 || topHead.arg !== 4n) {
    throw new Error("Expected 4-element Conway transaction array");
  }

  // Exact raw body bytes
  const bodyRaw = scanCborItemRaw(reader, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES);

  // Parse witness map preserving exact raw value bytes for keys 1..7
  const wsMapLen = reader.readMapHeader("witness_set");
  const seenWsKeys = new Set<number>();
  const existingVkeys: DecodedVkeyWitness[] = [];
  const preservedEntries: { readonly key: number; readonly rawValue: Uint8Array }[] = [];
  const readWsEntry = () => {
    const key = reader.readSafeUInt("witness_key");
    if (key > 7) {
      throw new Error(`Invalid transaction_witness_set key: ${key}`);
    }
    if (seenWsKeys.has(key)) {
      throw new Error(`Duplicate transaction_witness_set key: ${key}`);
    }
    seenWsKeys.add(key);
    if (key === 0) {
      const { length } = reader.readArrayOrSetHeader({
        requireSetTag: false,
        allowSetTag: true,
        requireNonEmpty: false,
        label: "witness.vkeywitness",
        strictHead: true,
      });
      const readOne = () => {
        const h = reader.readHead(true);
        if (h.major !== 4 || h.ai === 31 || h.arg !== 2n) {
          throw new Error("Invalid vkeywitness entry");
        }
        existingVkeys.push({
          vkeyHex: bytesToHex(reader.readBytes(32, undefined, true)),
          signatureHex: bytesToHex(reader.readBytes(64, undefined, true)),
        });
      };
      if (length === -1) {
        while (reader.peekByte() !== 0xff) readOne();
        reader.readByte();
      } else {
        for (let i = 0; i < length; i++) readOne();
      }
    } else {
      const rawValue = scanCborItemRaw(reader, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, true);
      preservedEntries.push({ key, rawValue });
    }
  };
  if (wsMapLen === -1) {
    while (reader.peekByte() !== 0xff) readWsEntry();
    reader.readByte();
  } else {
    for (let i = 0; i < wsMapLen; i++) readWsEntry();
  }

  // Exact is_valid byte & exact raw auxiliary_data bytes
  const isValidByte = reader.readByte();
  if (isValidByte !== 0xf4 && isValidByte !== 0xf5) {
    throw new Error(`Expected CBOR boolean (0xf4/0xf5) for is_valid, got 0x${isValidByte.toString(16)}`);
  }
  const auxRaw = scanCborItemRaw(reader, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, true);
  if (reader.offset !== txBytes.length) {
    throw new Error("Trailing bytes in Conway transaction");
  }

  // Merge, deduplicate by vkey, and canonically sort VKey witnesses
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

  const out = new ConwayCborWriter(txBytes.length + newVkeys.length * 104);
  out.writeArrayHeader(4);
  out.pushBytes(bodyRaw);
  out.writeMapHeader((mergedVkeys.length > 0 ? 1 : 0) + preservedEntries.length);
  if (mergedVkeys.length > 0) {
    out.writeUInt(0);
    out.writeSetHeader(mergedVkeys.length);
    for (const w of mergedVkeys) {
      out.writeArrayHeader(2);
      out.writeByteString(w.vk);
      out.writeByteString(w.sig);
    }
  }
  for (const entry of preservedEntries) {
    out.writeUInt(entry.key);
    out.pushBytes(entry.rawValue);
  }
  out.pushByte(isValidByte);
  out.pushBytes(auxRaw);
  return out.toUint8Array();
}
