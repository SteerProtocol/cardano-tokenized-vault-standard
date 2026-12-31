// Conway Transaction CBOR Decoder & Canonical Encoder (CVS-ECOSYSTEM §5.2–§5.3).
// - Conway/Dijkstra transaction body, output, value, mint, certificate, withdrawal, witness set,
//   redeemer, script, and auxiliary data CBOR codecs are backed by `@laceio/cardano/core`.
// - Iterative DoS bounds, zero trailing bytes, hardware-wallet PlutusData canonicality,
//   strict Conway `#6.258` / definite-length / duplicate-set checks, and lossless witness key 0
//   attachment are enforced by `./cbor-guard.ts`.
// - CIP-19 Shelley/Conway address & reward account codecs reject Pointer & Byron addresses.

import {
  bech32Encode,
  blake2b256Hex,
  bytesToHex,
  compareBytes,
  compareOutRef,
  decodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  type Address,
  type Credential,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import { Cardano, Serialization } from "@laceio/cardano/core";
import {
  DEFAULT_MAX_NODES,
  MAX_UINT64,
  assertCanonicalPlutusDataCbor,
  attachVkeyWitnessesToConwayTx,
  inspectConwayTxEnvelope,
  validateConwayTxBodyEnvelope,
  validateGuardLimits,
  type ConwayCborGuardOptions,
  type ValidatedConwayTxBodyMeta,
} from "./cbor-guard.ts";

export { assertCanonicalPlutusDataCbor, attachVkeyWitnessesToConwayTx };

// ----------------------------------------------------------------------------
// Constants, Network ID & Slot Config Helpers
// ----------------------------------------------------------------------------

const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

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

export { bech32Encode };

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

export type ConwayCborOptions = ConwayCborGuardOptions;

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
// Encode Input Types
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

export interface ConwayVotingProcedureEncodeInput {
  readonly voterKeyHash: Hash28;
  readonly govTxId: Hash32;
  readonly govIndex: number;
  readonly vote: 0 | 1 | 2;
}

export interface ConwayProposalAnchorEncodeInput {
  readonly url: string;
  readonly dataHash: Hash32;
}

export interface ConwayProposalProcedureEncodeInput {
  readonly deposit: bigint;
  readonly rewardCredential: Credential;
  readonly anchor?: ConwayProposalAnchorEncodeInput;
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
  /** Optional Conway governance voting procedures (e.g. for verifier rejection tests). */
  readonly votingProcedures?: readonly ConwayVotingProcedureEncodeInput[];
  /** Optional Conway governance proposal procedures (e.g. for verifier rejection tests). */
  readonly proposalProcedures?: readonly ConwayProposalProcedureEncodeInput[];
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
// `@laceio/cardano/core` Mapping Helpers (Decode)
// ----------------------------------------------------------------------------

function asHexBlob(hex: string): Parameters<typeof Serialization.TransactionBody.fromCbor>[0] {
  return hex as unknown as Parameters<typeof Serialization.TransactionBody.fromCbor>[0];
}

function fromLaceCredential(cred: { readonly type: number; readonly hash: string }): Credential {
  return {
    type: cred.type === Cardano.CredentialType.ScriptHash ? "Script" : "VerificationKey",
    hash: cred.hash.toLowerCase(),
  };
}

function fromLaceDrep(drep: Serialization.DRep): string {
  const kind = drep.kind();
  if (kind === Serialization.DRepKind.Abstain) return "always_abstain";
  if (kind === Serialization.DRepKind.NoConfidence) return "always_no_confidence";
  if (kind === Serialization.DRepKind.KeyHash) {
    const kh = drep.toKeyHash();
    if (!kh) throw new Error("Missing key hash on DRep");
    return `key:${kh.toLowerCase()}`;
  }
  if (kind === Serialization.DRepKind.ScriptHash) {
    const sh = drep.toScriptHash();
    if (!sh) throw new Error("Missing script hash on DRep");
    return `script:${sh.toLowerCase()}`;
  }
  throw new Error(`Unsupported DRep kind: ${String(kind)}`);
}

function decodeLaceValue(val: Serialization.Value): Value {
  const lovelace = val.coin();
  if (lovelace < 0n) throw new Error(`Negative coin value: ${lovelace.toString()}`);
  const assets: Record<string, bigint> = {};
  const multi = val.multiasset();
  if (multi) {
    for (const [assetId, qty] of multi.entries()) {
      if (qty <= 0n) {
        throw new Error(`Non-positive multi-asset quantity in output: ${qty.toString()}`);
      }
      const lower = String(assetId).toLowerCase();
      const policy = lower.slice(0, 56);
      const nameHex = lower.slice(56);
      assets[`${policy}.${nameHex}`] = qty;
    }
  }
  return { lovelace, assets };
}

function decodeLaceOutput(
  out: Serialization.TransactionOutput,
  maxDepth: number,
  maxNodes: number,
): DecodedTxOutput {
  const addrHex = String(out.address().toBytes()).toLowerCase();
  const { networkId, address } = decodeCardanoAddressHex(addrHex);
  const value = decodeLaceValue(out.amount());

  let datumHash: Hash32 | null = null;
  let inlineDatum: PlutusData | null = null;
  let inlineDatumCborHex: HexString | null = null;
  const datum = out.datum();
  if (datum) {
    if (datum.kind() === Serialization.DatumKind.DataHash) {
      const h = datum.asDataHash();
      if (h) datumHash = String(h).toLowerCase();
    } else if (datum.kind() === Serialization.DatumKind.InlineData) {
      const inline = datum.asInlineData();
      if (inline) {
        inlineDatumCborHex = String(inline.toCbor()).toLowerCase();
        inlineDatum = decodePlutusData(hexToBytes(inlineDatumCborHex), { maxDepth, maxNodes });
      }
    }
  }

  let referenceScript: DecodedReferenceScript | null = null;
  const scriptRef = out.scriptRef();
  if (scriptRef) {
    const lang = scriptRef.language();
    if (lang !== 0 && lang !== 1 && lang !== 2 && lang !== 3) {
      throw new Error(`Unsupported reference script language: ${String(lang)}`);
    }
    const cborHex = String(
      lang === 0
        ? scriptRef.asNative()!.toCbor()
        : lang === 1
          ? scriptRef.asPlutusV1()!.rawBytes()
          : lang === 2
            ? scriptRef.asPlutusV2()!.rawBytes()
            : scriptRef.asPlutusV3()!.rawBytes(),
    ).toLowerCase();
    referenceScript = {
      version: lang,
      hash: String(scriptRef.hash()).toLowerCase(),
      cborHex,
    };
  }

  return {
    networkId,
    address,
    addressHex: addrHex,
    value,
    datumHash,
    inlineDatum,
    inlineDatumCborHex,
    referenceScript,
    referenceScriptHash: referenceScript?.hash ?? null,
    format: out.isBabbageOutput() ? "post-alonzo" : "shelley",
  };
}

function decodeLaceCertificate(cert: Serialization.Certificate): DecodedCertificate {
  const stakeReg = cert.asStakeRegistration();
  if (stakeReg) {
    return {
      kind: "RegisterCredential",
      credential: fromLaceCredential(stakeReg.stakeCredential()),
      deposit: null,
      rawTag: 0,
    };
  }
  const reg = cert.asRegistrationCert();
  if (reg) {
    const deposit = reg.deposit();
    if (deposit < 0n) throw new Error(`Negative registration deposit: ${deposit.toString()}`);
    return {
      kind: "RegisterCredential",
      credential: fromLaceCredential(reg.stakeCredential()),
      deposit,
      rawTag: 7,
    };
  }
  const stakeDereg = cert.asStakeDeregistration();
  if (stakeDereg) {
    return {
      kind: "UnregisterCredential",
      credential: fromLaceCredential(stakeDereg.stakeCredential()),
      deposit: null,
      rawTag: 1,
    };
  }
  const unreg = cert.asUnregistrationCert();
  if (unreg) {
    const deposit = unreg.deposit();
    if (deposit < 0n) throw new Error(`Negative unregistration deposit: ${deposit.toString()}`);
    return {
      kind: "UnregisterCredential",
      credential: fromLaceCredential(unreg.stakeCredential()),
      deposit,
      rawTag: 8,
    };
  }
  const delPool = cert.asStakeDelegation();
  if (delPool) {
    return {
      kind: "DelegatePool",
      credential: fromLaceCredential(delPool.stakeCredential()),
      poolId: String(delPool.poolKeyHash()).toLowerCase(),
      rawTag: 2,
    };
  }
  const delVote = cert.asVoteDelegationCert();
  if (delVote) {
    return {
      kind: "DelegateVote",
      credential: fromLaceCredential(delVote.stakeCredential()),
      drep: fromLaceDrep(delVote.dRep()),
      rawTag: 9,
    };
  }
  const rawHex = String(cert.toCbor()).toLowerCase();
  const reader = new Serialization.CborReader(asHexBlob(rawHex));
  reader.readStartArray();
  const rawTag = Number(reader.readInt());
  if (rawTag === 5 || rawTag === 6) {
    throw new Error(`Deprecated Shelley certificate tag ${rawTag} forbidden in Conway`);
  }
  return { kind: "Other", rawTag, rawHex };
}

function decodeLaceInput(inp: Serialization.TransactionInput): OutputReference {
  return {
    transactionId: String(inp.transactionId()).toLowerCase(),
    outputIndex: Number(inp.index()),
  };
}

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
  const writer = new Serialization.CborWriter();
  const writeSortedHashList = (list: readonly Hash32[]) => {
    const sorted = [...list].sort();
    writer.writeStartArray(sorted.length);
    for (const h of sorted) {
      writer.writeByteString(hexToBytes(h));
    }
  };

  const bindWireScriptData = parts.scriptDataHash !== null;
  writer.writeStartArray(bindWireScriptData ? 9 : 7);
  writeSortedHashList(parts.nativeRawHashes);
  writeSortedHashList(parts.bootstrapRawHashes);
  writeSortedHashList(parts.v1RawHashes);
  writeSortedHashList(parts.plutusDataRawHashes);

  const sortedRedeemers = [...parts.redeemers].sort((a, b) =>
    a.tagNum !== b.tagNum ? a.tagNum - b.tagNum : a.index - b.index,
  );
  writer.writeStartArray(sortedRedeemers.length);
  for (const r of sortedRedeemers) {
    writer.writeStartArray(5);
    writer.writeInt(r.tagNum);
    writer.writeInt(r.index);
    writer.writeByteString(hexToBytes(blake2b256Hex(hexToBytes(r.rawDataHex))));
    writer.writeInt(r.exUnits.mem);
    writer.writeInt(r.exUnits.steps);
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

  return blake2b256Hex(writer.encode());
}

// ----------------------------------------------------------------------------
// Public Conway Decoders
// ----------------------------------------------------------------------------

function decodeConwayTxBodyInternal(
  bodyBytes: Uint8Array,
  bodyMeta: ValidatedConwayTxBodyMeta,
  maxDepth: number,
  maxNodes: number,
): DecodedConwayTxBody {
  const rawBodyHex = bytesToHex(bodyBytes);
  const txBodyHash = blake2b256Hex(bodyBytes);
  const laceBody = Serialization.TransactionBody.fromCbor(asHexBlob(rawBodyHex), { strict: true });

  if (laceBody.guards() !== undefined) {
    throw new Error("Unsupported Dijkstra credential-form guards in transaction_body key 14");
  }

  const inputs = laceBody.inputs().values().map(decodeLaceInput);
  const outputs = laceBody.outputs().map((o) => decodeLaceOutput(o, maxDepth, maxNodes));
  const feeLovelace = laceBody.fee();
  const ttl = bodyMeta.ttl;
  const certificates = (laceBody.certs()?.values() ?? []).map(decodeLaceCertificate);

  const withdrawals: DecodedWithdrawal[] = [];
  const laceWds = laceBody.withdrawals();
  if (laceWds) {
    for (const [rewardBech32, lovelace] of laceWds.entries()) {
      const rewardAddr = Cardano.Address.fromBech32(String(rewardBech32));
      const rewardHex = String(rewardAddr.toBytes()).toLowerCase();
      const dec = decodeRewardAccountHex(rewardHex);
      withdrawals.push({
        networkId: dec.networkId,
        rewardAccountHex: rewardHex,
        credential: dec.credential,
        lovelace,
      });
    }
  }

  const auxHashRaw = laceBody.auxiliaryDataHash();
  const auxiliaryDataHash = auxHashRaw ? String(auxHashRaw).toLowerCase() : null;
  const validityIntervalStart = bodyMeta.validityIntervalStart;

  const mint: Record<string, bigint> = {};
  const laceMint = laceBody.mint();
  if (laceMint) {
    for (const [assetId, qty] of laceMint.entries()) {
      if (qty === 0n || qty < MIN_INT64 || qty > MAX_INT64) {
        throw new Error(`Mint quantity ${qty.toString()} outside Conway nonZeroInt64 bounds`);
      }
      const lower = String(assetId).toLowerCase();
      mint[`${lower.slice(0, 56)}.${lower.slice(56)}`] = qty;
    }
  }

  const sdhRaw = laceBody.scriptDataHash();
  const scriptDataHash = sdhRaw ? String(sdhRaw).toLowerCase() : null;
  const collateralInputs = (laceBody.collateral()?.values() ?? []).map(decodeLaceInput);
  const requiredSigners = (laceBody.requiredSigners()?.values() ?? []).map((s) =>
    String(s.value()).toLowerCase(),
  );

  const rawNet = laceBody.networkId();
  let networkId: CardanoNetworkId | null = null;
  if (rawNet !== undefined) {
    assertNetworkId(rawNet);
    networkId = rawNet;
  }

  const colRet = laceBody.collateralReturn();
  const collateralReturn = colRet ? decodeLaceOutput(colRet, maxDepth, maxNodes) : null;
  const totalCollateral = laceBody.totalCollateral() ?? null;
  const referenceInputs = (laceBody.referenceInputs()?.values() ?? []).map(decodeLaceInput);

  let votingProceduresCount = 0;
  const vp = laceBody.votingProcedures();
  if (vp) {
    for (const voter of vp.getVoters()) {
      votingProceduresCount += vp.getGovernanceActionIdsByVoter(voter).length;
    }
  }
  const proposalProceduresCount = laceBody.proposalProcedures()?.values().length ?? 0;
  const currentTreasuryValue = laceBody.currentTreasuryValue() ?? null;
  const donationLovelace = laceBody.donation() ?? null;
  if (donationLovelace !== null && donationLovelace <= 0n) {
    throw new Error(`body.donation must be positive_coin (> 0), got ${donationLovelace.toString()}`);
  }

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
    rawBodyHex,
    txBodyHash,
  };
}

export function decodeConwayTxBody(
  bodyBytes: Uint8Array,
  options: ConwayCborOptions = {},
): DecodedConwayTxBody {
  const { maxDepth, maxNodes } = validateGuardLimits(options);
  const bodyMeta = validateConwayTxBodyEnvelope(bodyBytes, options);
  return decodeConwayTxBodyInternal(bodyBytes, bodyMeta, maxDepth, maxNodes);
}

export function decodeConwayTransaction(
  txBytes: Uint8Array,
  options: ConwayCborOptions = {},
): DecodedConwayTransaction {
  const { maxDepth, maxNodes } = validateGuardLimits(options);
  const env = inspectConwayTxEnvelope(txBytes, options);

  const body = decodeConwayTxBodyInternal(env.rawBodyBytes, env.bodyMeta, maxDepth, maxNodes);
  const laceWs = Serialization.TransactionWitnessSet.fromCbor(
    asHexBlob(bytesToHex(env.rawWitnessBytes)),
    { strict: true },
  );

  const vkeyWitnesses: DecodedVkeyWitness[] = (laceWs.vkeys()?.values() ?? []).map((w) => ({
    vkeyHex: String(w.vkey()).toLowerCase(),
    signatureHex: String(w.signature()).toLowerCase(),
  }));

  const nativeScripts = laceWs.nativeScripts()?.values() ?? [];
  const nativeScriptHashes = nativeScripts.map((s) => String(s.hash()).toLowerCase());
  const nativeRawHashes = nativeScripts.map((s) => blake2b256Hex(hexToBytes(String(s.toCbor()))));

  const bootstraps = laceWs.bootstraps()?.values() ?? [];
  const bootstrapRawHashes = bootstraps.map((b) => blake2b256Hex(hexToBytes(String(b.toCbor()))));

  const v1Scripts = laceWs.plutusV1Scripts()?.values() ?? [];
  const plutusV1ScriptHashes = v1Scripts.map((s) => String(s.hash()).toLowerCase());
  const v1RawHashes = v1Scripts.map((s) => blake2b256Hex(hexToBytes(String(s.rawBytes()))));

  const v2Scripts = laceWs.plutusV2Scripts()?.values() ?? [];
  const plutusV2ScriptHashes = v2Scripts.map((s) => String(s.hash()).toLowerCase());
  const v2RawHashes = v2Scripts.map((s) => blake2b256Hex(hexToBytes(String(s.rawBytes()))));

  const v3Scripts = laceWs.plutusV3Scripts()?.values() ?? [];
  const plutusV3ScriptHashes = v3Scripts.map((s) => String(s.hash()).toLowerCase());
  const v3RawHashes = v3Scripts.map((s) => blake2b256Hex(hexToBytes(String(s.rawBytes()))));

  const pds = laceWs.plutusData()?.values() ?? [];
  const plutusDataRawHashes = pds.map((d) => blake2b256Hex(hexToBytes(String(d.toCbor()))));

  const seenRedeemerKeys = new Set<string>();
  const redeemers: DecodedRedeemer[] = (laceWs.redeemers()?.values() ?? []).map((r) => {
    const tagNum = Number(r.tag());
    const tag = REDEEMER_TAG_BY_NUM[tagNum];
    if (!tag) throw new Error(`Unsupported redeemer tag: ${tagNum}`);
    const index = Number(r.index());
    const dupKey = `${tagNum}:${index}`;
    if (seenRedeemerKeys.has(dupKey)) {
      throw new Error(`Duplicate redeemer entry for (${tag}, ${index})`);
    }
    seenRedeemerKeys.add(dupKey);
    const rawDataHex = String(r.data().toCbor()).toLowerCase();
    const data = decodePlutusData(hexToBytes(rawDataHex), { maxDepth, maxNodes });
    const eu = r.exUnits();
    return {
      tag,
      tagNum,
      index,
      data,
      rawDataHex,
      exUnits: { mem: eu.mem(), steps: eu.steps() },
    };
  });

  const fingerprint = computeWitnessSetFingerprint({
    nativeRawHashes,
    bootstrapRawHashes,
    v1RawHashes,
    plutusDataRawHashes,
    redeemers,
    v2RawHashes,
    v3RawHashes,
    scriptDataHash: body.scriptDataHash,
    plutusDataWireHash: env.plutusDataWireHash,
    redeemersWireHash: env.redeemersWireHash,
  });

  const witnessSet: DecodedWitnessSet = {
    vkeyWitnesses,
    nativeScriptHashes,
    bootstrapWitnessCount: bootstraps.length,
    plutusV1ScriptHashes,
    plutusV2ScriptHashes,
    plutusV3ScriptHashes,
    plutusDataCount: pds.length,
    redeemers,
    fingerprint,
  };

  let auxiliaryData: DecodedAuxiliaryData | null = null;
  if (env.rawAuxBytes !== null && env.auxFormat !== null) {
    const rawAuxiliaryDataHex = bytesToHex(env.rawAuxBytes);
    const laceAux = Serialization.AuxiliaryData.fromCbor(asHexBlob(rawAuxiliaryDataHex));
    const labels: number[] = [];
    const meta = laceAux.metadata()?.metadata();
    if (meta) {
      for (const k of meta.keys()) {
        const num = Number(k);
        if (!Number.isSafeInteger(num) || num < 0) {
          throw new Error(`Invalid auxiliary metadata label: ${k.toString()}`);
        }
        labels.push(num);
      }
      labels.sort((a, b) => a - b);
    }
    const hasAuxiliaryScripts =
      (laceAux.nativeScripts()?.length ?? 0) > 0 ||
      (laceAux.plutusV1Scripts()?.length ?? 0) > 0 ||
      (laceAux.plutusV2Scripts()?.length ?? 0) > 0 ||
      (laceAux.plutusV3Scripts()?.length ?? 0) > 0 ||
      (laceAux.plutusV4Scripts()?.length ?? 0) > 0;

    auxiliaryData = {
      format: env.auxFormat,
      labels,
      hasAuxiliaryScripts,
      rawAuxiliaryDataHex,
      computedAuxiliaryDataHash: blake2b256Hex(env.rawAuxBytes),
    };
  }

  return {
    body,
    witnessSet,
    isValid: env.isValid,
    auxiliaryData,
    rawTxHex: bytesToHex(txBytes),
  };
}

// ----------------------------------------------------------------------------
// `@laceio/cardano/core` Mapping Helpers (Encode)
// ----------------------------------------------------------------------------

function toLaceCredential(cred: Credential): Cardano.Credential {
  const hashBytes = hexToBytes(cred.hash);
  if (hashBytes.length !== 28) {
    throw new Error(`Invalid credential hash length: ${hashBytes.length}`);
  }
  return {
    type:
      cred.type === "Script"
        ? Cardano.CredentialType.ScriptHash
        : Cardano.CredentialType.KeyHash,
    hash: bytesToHex(hashBytes) as unknown as Cardano.Credential["hash"],
  };
}

function toLaceDrep(drep: string): Serialization.DRep {
  if (drep === "always_abstain") return Serialization.DRep.newAlwaysAbstain();
  if (drep === "always_no_confidence") return Serialization.DRep.newAlwaysNoConfidence();
  if (drep.startsWith("key:")) {
    const h = bytesToHex(hexToBytes(drep.slice(4)));
    if (h.length !== 56) throw new Error(`Invalid DRep key hash length: ${h.length / 2}`);
    return Serialization.DRep.newKeyHash(h as unknown as Parameters<typeof Serialization.DRep.newKeyHash>[0]);
  }
  if (drep.startsWith("script:")) {
    const h = bytesToHex(hexToBytes(drep.slice(7)));
    if (h.length !== 56) throw new Error(`Invalid DRep script hash length: ${h.length / 2}`);
    return Serialization.DRep.newScriptHash(
      h as unknown as Parameters<typeof Serialization.DRep.newScriptHash>[0],
    );
  }
  throw new Error(`Invalid Conway DRep string: ${drep}`);
}

function toLaceCertificate(cert: ConwayCertificateEncodeInput): Serialization.Certificate {
  const cred = toLaceCredential(cert.credential);
  switch (cert.kind) {
    case "RegisterCredential":
      if (cert.deposit !== undefined && cert.deposit !== null) {
        if (cert.deposit < 0n) throw new Error(`Invalid negative certificate deposit: ${cert.deposit.toString()}`);
        return Serialization.Certificate.newRegistrationCert(new Serialization.Registration(cred, cert.deposit));
      }
      return Serialization.Certificate.newStakeRegistration(new Serialization.StakeRegistration(cred));
    case "UnregisterCredential":
      if (cert.deposit !== undefined && cert.deposit !== null) {
        if (cert.deposit < 0n) throw new Error(`Invalid negative certificate deposit: ${cert.deposit.toString()}`);
        return Serialization.Certificate.newUnregistrationCert(new Serialization.Unregistration(cred, cert.deposit));
      }
      return Serialization.Certificate.newStakeDeregistration(new Serialization.StakeDeregistration(cred));
    case "DelegatePool": {
      const poolBytes = hexToBytes(cert.poolId);
      if (poolBytes.length !== 28) throw new Error(`Invalid poolId length: ${poolBytes.length}`);
      return Serialization.Certificate.newStakeDelegation(
        new Serialization.StakeDelegation(
          cred,
          bytesToHex(poolBytes) as unknown as ConstructorParameters<typeof Serialization.StakeDelegation>[1],
        ),
      );
    }
    case "DelegateVote":
      return Serialization.Certificate.newVoteDelegationCert(
        new Serialization.VoteDelegation(cred, toLaceDrep(cert.drep)),
      );
  }
}

function toLaceValue(value: Value): Serialization.Value {
  if (value.lovelace < 0n) {
    throw new Error(`Invalid negative lovelace in output: ${value.lovelace.toString()}`);
  }
  const tokenEntries = Object.entries(value.assets).filter(([, q]) => q !== 0n);
  if (tokenEntries.length === 0) {
    return new Serialization.Value(value.lovelace);
  }
  const multi = new Map<Cardano.AssetId, bigint>();
  for (const [k, qty] of tokenEntries) {
    if (qty < 0n) throw new Error(`Invalid negative asset quantity for ${k}: ${qty.toString()}`);
    const dot = k.indexOf(".");
    if (dot !== 56) throw new Error(`Invalid asset key (expected policy.nameHex): ${k}`);
    const pol = k.slice(0, 56).toLowerCase();
    const nameHex = k.slice(57).toLowerCase();
    if (hexToBytes(pol).length !== 28) throw new Error(`Invalid policyId in ${k}`);
    if (hexToBytes(nameHex).length > 32) throw new Error(`Asset name exceeds 32 bytes in ${k}`);
    const assetId = Cardano.AssetId(`${pol}${nameHex}`);
    multi.set(assetId, (multi.get(assetId) ?? 0n) + qty);
  }
  return new Serialization.Value(value.lovelace, multi);
}

function toLaceOutput(
  networkId: CardanoNetworkId,
  out: ConwayTxOutputEncodeInput,
): Serialization.TransactionOutput {
  if (out.datum !== undefined && out.datum !== null && out.datumHash !== undefined && out.datumHash !== null) {
    throw new Error("Transaction output cannot specify both inline datum and datumHash");
  }
  const addrHex = encodeCardanoAddressHex(networkId, out.address);
  const laceAddr = Cardano.Address.fromBytes(asHexBlob(addrHex));
  const laceOut = new Serialization.TransactionOutput(laceAddr, toLaceValue(out.value));
  if (out.datum !== undefined && out.datum !== null) {
    laceOut.setDatum(
      Serialization.Datum.newInlineData(
        Serialization.PlutusData.fromCbor(asHexBlob(encodePlutusDataHex(out.datum))),
      ),
    );
  } else if (out.datumHash !== undefined && out.datumHash !== null) {
    const dh = hexToBytes(out.datumHash);
    if (dh.length !== 32) throw new Error(`Invalid datumHash length: ${dh.length}`);
    laceOut.setDatum(
      Serialization.Datum.newDataHash(
        bytesToHex(dh) as unknown as Parameters<typeof Serialization.Datum.newDataHash>[0],
      ),
    );
  }
  if (out.referenceScript !== undefined && out.referenceScript !== null) {
    const hex = bytesToHex(out.referenceScript.bytes);
    const script =
      out.referenceScript.version === 0
        ? Serialization.Script.newNativeScript(Serialization.NativeScript.fromCbor(asHexBlob(hex)))
        : out.referenceScript.version === 1
          ? Serialization.Script.newPlutusV1Script(new Serialization.PlutusV1Script(asHexBlob(hex)))
          : out.referenceScript.version === 2
            ? Serialization.Script.newPlutusV2Script(new Serialization.PlutusV2Script(asHexBlob(hex)))
            : Serialization.Script.newPlutusV3Script(new Serialization.PlutusV3Script(asHexBlob(hex)));
    laceOut.setScriptRef(script);
  }
  return laceOut;
}

function toLaceInputsSet(
  refs: readonly OutputReference[],
  dupLabel: string,
): Serialization.CborSet<Cardano.TxIn, Serialization.TransactionInput> {
  const sorted = [...refs].sort(compareOutRef);
  for (let i = 1; i < sorted.length; i++) {
    if (compareOutRef(sorted[i - 1]!, sorted[i]!) === 0) {
      throw new Error(`Duplicate ${dupLabel} OutRef in encodeConwayTxBody`);
    }
  }
  return Serialization.CborSet.fromCore(
    sorted.map((r) => {
      const txIdBytes = hexToBytes(r.transactionId);
      if (txIdBytes.length !== 32) throw new Error(`Invalid txId length: ${txIdBytes.length}`);
      if (!Number.isSafeInteger(r.outputIndex) || r.outputIndex < 0) {
        throw new Error(`Invalid outputIndex: ${r.outputIndex}`);
      }
      return {
        txId: bytesToHex(txIdBytes) as unknown as Cardano.TransactionId,
        index: r.outputIndex,
      };
    }),
    Serialization.TransactionInput.fromCore,
  );
}

// ----------------------------------------------------------------------------
// Public Conway Encoders
// ----------------------------------------------------------------------------

/** Encode a CBOR array of Conway `transaction_input` tuples `[txIdBytes, index]` (e.g. for `aiken tx simulate`). */
export function encodeConwayTxInputsCbor(inputs: readonly OutputReference[]): Uint8Array {
  const writer = new Serialization.CborWriter();
  writer.writeStartArray(inputs.length);
  for (const ref of inputs) {
    const txIdBytes = hexToBytes(ref.transactionId);
    if (txIdBytes.length !== 32) throw new Error(`Invalid txId length: ${txIdBytes.length}`);
    if (!Number.isSafeInteger(ref.outputIndex) || ref.outputIndex < 0) {
      throw new Error(`Invalid outputIndex: ${ref.outputIndex}`);
    }
    const laceIn = Serialization.TransactionInput.fromCore({
      txId: bytesToHex(txIdBytes) as unknown as Cardano.TransactionId,
      index: ref.outputIndex,
    });
    writer.writeEncodedValue(hexToBytes(String(laceIn.toCbor())));
  }
  return writer.encode();
}

/** Encode a CBOR array of Conway `transaction_output` items (e.g. for `aiken tx simulate`). */
export function encodeConwayTxOutputsCbor(
  networkId: CardanoNetworkId,
  outputs: readonly ConwayTxOutputEncodeInput[],
): Uint8Array {
  assertNetworkId(networkId);
  const writer = new Serialization.CborWriter();
  writer.writeStartArray(outputs.length);
  for (const out of outputs) {
    writer.writeEncodedValue(hexToBytes(String(toLaceOutput(networkId, out).toCbor())));
  }
  return writer.encode();
}

export function encodeConwayTxBody(input: ConwayTxBodyEncodeInput): Uint8Array {
  assertNetworkId(input.networkId);
  if (input.inputs.length === 0) {
    throw new Error("Conway transaction_body requires at least one input");
  }
  if (input.feeLovelace < 0n) {
    throw new Error(`Invalid negative feeLovelace: ${input.feeLovelace.toString()}`);
  }

  const laceInputs = toLaceInputsSet(input.inputs, "input");
  const laceOutputs = input.outputs.map((o) => toLaceOutput(input.networkId, o));
  const body = new Serialization.TransactionBody(laceInputs, laceOutputs, input.feeLovelace);

  if (input.ttl !== undefined && input.ttl !== null) {
    if (input.ttl < 0n || input.ttl > MAX_UINT64) {
      throw new Error(`Invalid ttl slot outside uint64 bounds: ${input.ttl.toString()}`);
    }
    body.setTtl(input.ttl as unknown as Cardano.Slot);
  }
  if (input.certificates && input.certificates.length > 0) {
    const certs = input.certificates.map(toLaceCertificate);
    const seenCerts = new Set<string>();
    for (const c of certs) {
      const cbor = String(c.toCbor());
      if (seenCerts.has(cbor)) {
        throw new Error("Duplicate certificate in encodeConwayTxBody");
      }
      seenCerts.add(cbor);
    }
    body.setCerts(Serialization.CborSet.fromCore(certs.map((c) => c.toCore()), Serialization.Certificate.fromCore));
  }
  if (input.withdrawals && input.withdrawals.length > 0) {
    const wdMap = new Map<Cardano.RewardAccount, bigint>();
    const seen = new Set<string>();
    for (const w of input.withdrawals) {
      const rewardHex = encodeRewardAccountHex(input.networkId, w.credential);
      if (seen.has(rewardHex)) {
        throw new Error("Duplicate withdrawal reward account in encodeConwayTxBody");
      }
      seen.add(rewardHex);
      if (w.lovelace < 0n) throw new Error(`Invalid negative withdrawal lovelace: ${w.lovelace.toString()}`);
      const bech = Cardano.Address.fromBytes(asHexBlob(rewardHex)).toBech32() as unknown as Cardano.RewardAccount;
      wdMap.set(bech, w.lovelace);
    }
    body.setWithdrawals(wdMap);
  }
  if (input.auxiliaryDataHash !== undefined && input.auxiliaryDataHash !== null) {
    const h = hexToBytes(input.auxiliaryDataHash);
    if (h.length !== 32) throw new Error(`Invalid auxiliaryDataHash length: ${h.length}`);
    body.setAuxiliaryDataHash(
      bytesToHex(h) as unknown as Parameters<typeof body.setAuxiliaryDataHash>[0],
    );
  }
  if (input.validityIntervalStart !== undefined && input.validityIntervalStart !== null) {
    if (input.validityIntervalStart < 0n || input.validityIntervalStart > MAX_UINT64) {
      throw new Error(
        `Invalid validityIntervalStart slot outside uint64 bounds: ${input.validityIntervalStart.toString()}`,
      );
    }
    body.setValidityStartInterval(input.validityIntervalStart as unknown as Cardano.Slot);
  }

  // Normalize & validate Conway nonZeroInt64 mints
  if (input.mints && input.mints.length > 0) {
    const mintMap = new Map<Cardano.AssetId, bigint>();
    for (const m of input.mints) {
      const pol = m.policy.toLowerCase();
      if (hexToBytes(pol).length !== 28) throw new Error(`Invalid mint policyId: ${m.policy}`);
      for (const [name, qty] of Object.entries(m.tokens)) {
        if (qty === 0n) continue;
        const nameLower = name.toLowerCase();
        if (hexToBytes(nameLower).length > 32) throw new Error(`Mint asset name > 32 bytes: ${name}`);
        const id = Cardano.AssetId(`${pol}${nameLower}`);
        const next = (mintMap.get(id) ?? 0n) + qty;
        if (next === 0n) mintMap.delete(id);
        else mintMap.set(id, next);
      }
    }
    for (const [id, qty] of mintMap.entries()) {
      if (qty === 0n || qty < MIN_INT64 || qty > MAX_INT64) {
        throw new Error(`Mint quantity ${qty.toString()} for ${String(id)} outside Conway nonZeroInt64 bounds`);
      }
    }
    if (mintMap.size > 0) {
      body.setMint(mintMap);
    }
  }

  if (input.scriptDataHash !== undefined && input.scriptDataHash !== null) {
    const h = hexToBytes(input.scriptDataHash);
    if (h.length !== 32) throw new Error(`Invalid scriptDataHash length: ${h.length}`);
    body.setScriptDataHash(bytesToHex(h) as unknown as Parameters<typeof body.setScriptDataHash>[0]);
  }
  if (input.collateralInputs && input.collateralInputs.length > 0) {
    body.setCollateral(toLaceInputsSet(input.collateralInputs, "collateral"));
  }
  if (input.requiredSigners && input.requiredSigners.length > 0) {
    const uniqueSigners = [...new Set(input.requiredSigners.map((s) => bytesToHex(hexToBytes(s))))].sort();
    for (const s of uniqueSigners) {
      if (s.length !== 56) throw new Error(`Invalid requiredSigner hash length: ${s.length / 2}`);
    }
    body.setRequiredSigners(
      Serialization.CborSet.fromCore(
        uniqueSigners as unknown as Parameters<typeof Serialization.Hash.fromCore>[0][],
        Serialization.Hash.fromCore,
      ) as unknown as Parameters<typeof body.setRequiredSigners>[0],
    );
  }
  if (input.includeNetworkId) {
    body.setNetworkId(input.networkId as unknown as Cardano.NetworkId);
  }
  if (input.collateralReturn !== undefined && input.collateralReturn !== null) {
    body.setCollateralReturn(toLaceOutput(input.networkId, input.collateralReturn));
  }
  if (input.totalCollateral !== undefined && input.totalCollateral !== null) {
    if (input.totalCollateral < 0n) {
      throw new Error(`Invalid negative totalCollateral: ${input.totalCollateral.toString()}`);
    }
    body.setTotalCollateral(input.totalCollateral);
  }
  if (input.referenceInputs && input.referenceInputs.length > 0) {
    body.setReferenceInputs(toLaceInputsSet(input.referenceInputs, "referenceInput"));
  }
  if (input.votingProcedures && input.votingProcedures.length > 0) {
    const byVoter = new Map<
      string,
      {
        readonly votes: {
          readonly actionId: { readonly id: Cardano.TransactionId; readonly actionIndex: number };
          readonly votingProcedure: { readonly vote: Cardano.Vote; readonly anchor: null };
        }[];
        readonly seenActions: Set<string>;
      }
    >();
    for (const v of input.votingProcedures) {
      const khBytes = hexToBytes(v.voterKeyHash);
      if (khBytes.length !== 28) throw new Error(`Invalid voterKeyHash length: ${khBytes.length}`);
      const kh = bytesToHex(khBytes);
      const govTxBytes = hexToBytes(v.govTxId);
      if (govTxBytes.length !== 32) throw new Error(`Invalid govTxId length: ${govTxBytes.length}`);
      const govTx = bytesToHex(govTxBytes);
      const actionKey = `${govTx}:${v.govIndex}`;
      let entry = byVoter.get(kh);
      if (!entry) {
        entry = { votes: [], seenActions: new Set() };
        byVoter.set(kh, entry);
      }
      if (entry.seenActions.has(actionKey)) {
        throw new Error(`Duplicate votingProcedure for voter ${kh} and action ${actionKey}`);
      }
      entry.seenActions.add(actionKey);
      entry.votes.push({
        actionId: {
          id: govTx as unknown as Cardano.TransactionId,
          actionIndex: v.govIndex,
        },
        votingProcedure: {
          vote: v.vote as unknown as Cardano.Vote,
          anchor: null,
        },
      });
    }
    const vp = Serialization.VotingProcedures.fromCore(
      [...byVoter.entries()].map(([kh, entry]) => ({
        voter: {
          __typename: Cardano.VoterType.dRepKeyHash,
          credential: {
            type: Cardano.CredentialType.KeyHash,
            hash: kh as unknown as Cardano.Credential["hash"],
          },
        },
        votes: entry.votes,
      })),
    );
    body.setVotingProcedures(vp);
  }
  if (input.proposalProcedures && input.proposalProcedures.length > 0) {
    const emptyAnchorHash = bytesToHex(new Uint8Array(32));
    const proposals: Cardano.ProposalProcedure[] = input.proposalProcedures.map((p) => {
      const rewardHex = encodeRewardAccountHex(input.networkId, p.rewardCredential);
      const rewardBech = Cardano.Address.fromBytes(asHexBlob(rewardHex)).toBech32() as unknown as Cardano.RewardAccount;
      let anchorUrl = "";
      let anchorHash = emptyAnchorHash;
      if (p.anchor !== undefined) {
        const hashBytes = hexToBytes(p.anchor.dataHash);
        if (hashBytes.length !== 32) {
          throw new Error(
            `Invalid proposalProcedure anchor dataHash length ${hashBytes.length} (expected 32 bytes)`,
          );
        }
        anchorUrl = p.anchor.url;
        anchorHash = bytesToHex(hashBytes);
      }
      return {
        deposit: p.deposit,
        rewardAccount: rewardBech,
        governanceAction: { __typename: Cardano.GovernanceActionType.info_action },
        anchor: {
          url: anchorUrl,
          dataHash: anchorHash as unknown as Cardano.Anchor["dataHash"],
        },
      };
    });
    const seenProps = new Set<string>();
    for (const p of proposals) {
      const cbor = String(Serialization.ProposalProcedure.fromCore(p).toCbor());
      if (seenProps.has(cbor)) {
        throw new Error("Duplicate proposalProcedure in encodeConwayTxBody");
      }
      seenProps.add(cbor);
    }
    const propSet = Serialization.CborSet.fromCore(proposals, Serialization.ProposalProcedure.fromCore);
    body.setProposalProcedures(propSet);
  }
  if (input.currentTreasuryValue !== undefined && input.currentTreasuryValue !== null) {
    if (input.currentTreasuryValue < 0n) {
      throw new Error(`Invalid negative currentTreasuryValue: ${input.currentTreasuryValue.toString()}`);
    }
    body.setCurrentTreasuryValue(input.currentTreasuryValue);
  }
  if (input.donationLovelace !== undefined && input.donationLovelace !== null) {
    if (input.donationLovelace < 0n) {
      throw new Error(`Invalid negative donationLovelace: ${input.donationLovelace.toString()}`);
    }
    if (input.donationLovelace > 0n) {
      body.setDonation(input.donationLovelace);
    }
  }

  return hexToBytes(String(body.toCbor()));
}

function writeMetadatumIterative(writer: Serialization.CborWriter, root: unknown): void {
  const stack: unknown[] = [root];
  let nodes = 0;
  while (stack.length > 0) {
    nodes++;
    if (nodes > DEFAULT_MAX_NODES) {
      throw new Error("Auxiliary metadata exceeds maximum node limit");
    }
    const val = stack.pop();
    if (typeof val === "bigint") {
      writer.writeInt(val);
    } else if (typeof val === "number") {
      if (!Number.isSafeInteger(val)) {
        throw new Error(`Non-integer number in auxiliary metadata: ${val}`);
      }
      writer.writeInt(BigInt(val));
    } else if (typeof val === "string") {
      writer.writeTextString(val);
    } else if (val instanceof Uint8Array) {
      writer.writeByteString(val);
    } else if (Array.isArray(val)) {
      writer.writeStartArray(val.length);
      for (let i = val.length - 1; i >= 0; i--) stack.push(val[i]);
    } else if (val !== null && typeof val === "object") {
      const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined);
      writer.writeStartMap(entries.length);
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

  const writer = new Serialization.CborWriter();
  writer.writeTag(259);
  writer.writeStartMap(mapEntries);

  if (hasMeta) {
    writer.writeInt(0);
    const seenLabels = new Set<number>();
    const labelEntries = Object.entries(aux!)
      .map(([k, v]) => {
        if (!/^(?:0|[1-9][0-9]*)$/.test(k)) {
          throw new Error(`Invalid auxiliary metadata label: ${k}`);
        }
        const num = Number(k);
        if (!Number.isSafeInteger(num) || num < 0) {
          throw new Error(`Invalid auxiliary metadata label: ${k}`);
        }
        if (seenLabels.has(num)) {
          throw new Error(`Duplicate auxiliary metadata label: ${num}`);
        }
        seenLabels.add(num);
        return [num, v] as const;
      })
      .sort((a, b) => a[0] - b[0]);
    writer.writeStartMap(labelEntries.length);
    for (const [label, payload] of labelEntries) {
      writer.writeInt(label);
      writeMetadatumIterative(writer, payload);
    }
  }

  if (nativeScripts.length > 0) {
    writer.writeInt(1);
    writer.writeStartArray(nativeScripts.length);
    for (const s of nativeScripts) writer.writeEncodedValue(s);
  }

  if (v3Scripts.length > 0) {
    writer.writeInt(4);
    writer.writeStartArray(v3Scripts.length);
    for (const s of v3Scripts) writer.writeByteString(s);
  }

  return writer.encode();
}

function encodeWitnessSetCbor(ws?: ConwayWitnessSetEncodeInput): Uint8Array {
  const laceWs = new Serialization.TransactionWitnessSet();
  if (!ws) return hexToBytes(String(laceWs.toCbor()));

  if (ws.vkeyWitnesses && ws.vkeyWitnesses.length > 0) {
    const dedup = new Map<string, [string, string]>();
    for (const w of ws.vkeyWitnesses) {
      const vk = hexToBytes(w.vkeyHex);
      const sig = hexToBytes(w.signatureHex);
      if (vk.length !== 32 || sig.length !== 64) {
        throw new Error("Invalid VKey witness length");
      }
      dedup.set(bytesToHex(vk), [bytesToHex(vk), bytesToHex(sig)]);
    }
    const sorted = [...dedup.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    laceWs.setVkeys(
      Serialization.CborSet.fromCore(
        sorted as unknown as Parameters<typeof Serialization.VkeyWitness.fromCore>[0][],
        Serialization.VkeyWitness.fromCore,
      ),
    );
  }

  if (ws.nativeScriptsCbor && ws.nativeScriptsCbor.length > 0) {
    const dedup = [...new Set(ws.nativeScriptsCbor.map((s) => bytesToHex(s)))].sort();
    const scripts = dedup.map((h) => Serialization.NativeScript.fromCbor(asHexBlob(h)));
    laceWs.setNativeScripts(
      Serialization.CborSet.fromCore(
        scripts.map((s) => s.toCore()),
        Serialization.NativeScript.fromCore,
      ),
    );
  }

  if (ws.plutusV1Scripts && ws.plutusV1Scripts.length > 0) {
    const dedup = [...new Set(ws.plutusV1Scripts.map((s) => bytesToHex(s)))].sort();
    const scripts = dedup.map((h) => new Serialization.PlutusV1Script(asHexBlob(h)));
    laceWs.setPlutusV1Scripts(
      Serialization.CborSet.fromCore(
        scripts.map((s) => s.toCore()),
        Serialization.PlutusV1Script.fromCore,
      ),
    );
  }

  if (ws.plutusData && ws.plutusData.length > 0) {
    const dedup = [...new Set(ws.plutusData.map((d) => encodePlutusDataHex(d)))].sort();
    const pds = dedup.map((h) => Serialization.PlutusData.fromCbor(asHexBlob(h)));
    laceWs.setPlutusData(
      Serialization.CborSet.fromCore(
        pds.map((d) => d.toCore()),
        Serialization.PlutusData.fromCore,
      ),
    );
  }

  if (ws.redeemers && ws.redeemers.length > 0) {
    const sortedReds = [...ws.redeemers]
      .map((r) => {
        const tagNum = REDEEMER_NUM_BY_TAG[r.tag];
        if (!Number.isSafeInteger(r.index) || r.index < 0) {
          throw new Error(`Invalid redeemer index: ${r.index}`);
        }
        return {
          tagNum,
          index: r.index,
          data: Serialization.PlutusData.fromCbor(asHexBlob(encodePlutusDataHex(r.data))),
          exUnits: new Serialization.ExUnits(r.exUnits?.mem ?? 0n, r.exUnits?.steps ?? 0n),
        };
      })
      .sort((a, b) => (a.tagNum !== b.tagNum ? a.tagNum - b.tagNum : a.index - b.index));

    for (let i = 1; i < sortedReds.length; i++) {
      if (
        sortedReds[i - 1]!.tagNum === sortedReds[i]!.tagNum &&
        sortedReds[i - 1]!.index === sortedReds[i]!.index
      ) {
        throw new Error(`Duplicate redeemer (${sortedReds[i]!.tagNum}, ${sortedReds[i]!.index})`);
      }
    }

    const laceReds = sortedReds.map(
      (r) =>
        new Serialization.Redeemer(
          r.tagNum as unknown as Serialization.RedeemerTag,
          BigInt(r.index),
          r.data,
          r.exUnits,
        ),
    );
    laceWs.setRedeemers(Serialization.Redeemers.fromCore(laceReds.map((r) => r.toCore())));
  }

  if (ws.plutusV2Scripts && ws.plutusV2Scripts.length > 0) {
    const dedup = [...new Set(ws.plutusV2Scripts.map((s) => bytesToHex(s)))].sort();
    const scripts = dedup.map((h) => new Serialization.PlutusV2Script(asHexBlob(h)));
    laceWs.setPlutusV2Scripts(
      Serialization.CborSet.fromCore(
        scripts.map((s) => s.toCore()),
        Serialization.PlutusV2Script.fromCore,
      ),
    );
  }

  if (ws.plutusV3Scripts && ws.plutusV3Scripts.length > 0) {
    const dedup = [...new Set(ws.plutusV3Scripts.map((s) => bytesToHex(s)))].sort();
    const scripts = dedup.map((h) => new Serialization.PlutusV3Script(asHexBlob(h)));
    laceWs.setPlutusV3Scripts(
      Serialization.CborSet.fromCore(
        scripts.map((s) => s.toCore()),
        Serialization.PlutusV3Script.fromCore,
      ),
    );
  }

  return hexToBytes(String(laceWs.toCbor()));
}

export function encodeConwayTransaction(
  input: ConwayTransactionEncodeInput,
): EncodedConwayTransaction {
  const auxBytes = encodeAuxiliaryData259(input.auxiliaryData, input.auxiliaryScripts);
  const computedAuxHash = auxBytes ? blake2b256Hex(auxBytes) : null;
  const bodyInput: ConwayTxBodyEncodeInput =
    computedAuxHash !== null &&
    (input.body.auxiliaryDataHash === undefined || input.body.auxiliaryDataHash === null)
      ? { ...input.body, auxiliaryDataHash: computedAuxHash }
      : input.body;

  const bodyBytes = encodeConwayTxBody(bodyInput);
  const txBodyHash = blake2b256Hex(bodyBytes);
  const wsBytes = encodeWitnessSetCbor(input.witnessSet);

  const writer = new Serialization.CborWriter();
  writer.writeStartArray(4);
  writer.writeEncodedValue(bodyBytes);
  writer.writeEncodedValue(wsBytes);
  writer.writeBoolean(input.isValid !== false);
  if (auxBytes !== null) {
    writer.writeEncodedValue(auxBytes);
  } else {
    writer.writeNull();
  }

  const txBytes = writer.encode();
  return {
    txBytes,
    txHex: bytesToHex(txBytes),
    bodyBytes,
    txBodyHex: bytesToHex(bodyBytes),
    txBodyHash,
    auxiliaryDataHash: bodyInput.auxiliaryDataHash ?? null,
  };
}

