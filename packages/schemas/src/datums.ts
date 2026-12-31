// Exact CVS-WIRE-3 PlutusData encoders/decoders for ALL primitive types, Datums Tags 0..7,
// ValuationEnvelope, and CIP-68 (100) metadata datum (matches wire.cddl & lib/cvs/types.ak 1-to-1).
// Browser/Edge-safe: zero Node built-ins (`@cvs/schemas` UPLC helpers use `@lucid-evolution/uplc` WASM).

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  DATUM_TAGS,
  MAX_BATCH_HARD_CAP,
  MAX_CIP68_DECIMALS,
  MAX_ENTRY_EXIT_BPS,
  MAX_METADATA_URI_BYTES,
  MAX_MGMT_BPS,
  MAX_NAV_DEV_BPS,
  MAX_PERF_BPS,
  MAX_TEMPLATES,
  MAX_VALUATION_CLAIMS,
  POSIX_MS_MAX,
  SQTY_MAX,
  SQTY_MIN,
  UQTY_MAX,
  bytesToHex,
  bytesToUtf8,
  decodePlutusData,
  encodePlutusData,
  hexToBytes,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  pdMap,
  utf8ToBytes,
  type AccountingProfile,
  type Address,
  type ApprovedTemplate,
  type Asset,
  type CborDecodeOptions,
  type CborEncodeOptions,
  type Cip113ProtocolRef,
  type ClaimDatum,
  type ClaimEscrowDatum,
  type ConfigDatum,
  type Credential,
  type DeliveryMode,
  type EpochPhase,
  type EpochState,
  type FeeClaimMode,
  type FeeSchedule,
  type FeeState,
  type GovernanceConfig,
  type Hash28,
  type Hash32,
  type HealthState,
  type HexString,
  type ManagedState,
  type ModuleSet,
  type NavBasis,
  type OutputReference,
  type PauseState,
  type PendingConfigUpdate,
  type PlutusData,
  type PositionSlot,
  type PositionSlotDatum,
  type PriceAssertion,
  type RecoveryHeader,
  type RegistryDatum,
  type RequestBody,
  type RequestDatum,
  type RequestEscrowDatum,
  type RequestKind,
  type RoleAuth,
  type SettlerConfig,
  type ShareTokenProfile,
  type StakeCredential,
  type StateDatum,
  type ValuationClaim,
  type ValuationEnvelope,
  type ValidityWindow,
  type VaultTerms,
} from "@cvs/core";

const MAX_ALLOWED_ADAPTERS = 16;
const MAX_ALLOWLISTED_SETTLERS = 16;
const MAX_POSITION_SLOTS = 16;
const MAX_PRICE_ASSERTIONS = 16;

const LOWER_HEX_28_RE = /^[0-9a-f]{56}$/;
const LOWER_HEX_EVEN_ASSET_NAME_RE = /^(?:[0-9a-f]{2}){0,32}$/;

const CIP68_KNOWN_KEY_NAMES = [
  "name",
  "ticker",
  "decimals",
  "description",
  "logo",
  "image",
  "url",
  "cvs_standard",
  "vault_id",
  "underlying_policy",
  "underlying_name",
  "factory_policy",
] as const;

const CIP68_KNOWN_KEYS = new Set<string>(CIP68_KNOWN_KEY_NAMES);
const CIP68_KNOWN_KEY_HEX_TO_NAME = new Map<string, string>(
  CIP68_KNOWN_KEY_NAMES.map((k) => [bytesToHex(utf8ToBytes(k)), k]),
);

// ----------------------------------------------------------------------------
// Primitive PlutusData & Wire-Bound Helpers
// ----------------------------------------------------------------------------

export function expectConstr(
  pd: PlutusData,
  expectedTag?: number,
  expectedLen?: number,
): {
  tag: number;
  fields: readonly PlutusData[];
} {
  if (pd.kind !== "constr") throw new Error(`Expected constr, got ${pd.kind}`);
  if (expectedTag !== undefined && pd.tag !== expectedTag) {
    throw new Error(`Expected constr tag ${expectedTag}, got ${pd.tag}`);
  }
  if (expectedLen !== undefined && pd.fields.length !== expectedLen) {
    throw new Error(`Expected ${expectedLen} fields on tag ${pd.tag}, got ${pd.fields.length}`);
  }
  return { tag: pd.tag, fields: pd.fields };
}

export function expectInt(pd: PlutusData): bigint {
  if (pd.kind !== "int") throw new Error(`Expected int, got ${pd.kind}`);
  return pd.value;
}

export function expectUInt(pd: PlutusData): number {
  const n = expectInt(pd);
  if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Expected safe uint, got ${n.toString()}`);
  }
  return Number(n);
}

export function expectBytesHex(pd: PlutusData, exactByteLen?: number): string {
  if (pd.kind !== "bytes") throw new Error(`Expected bytes, got ${pd.kind}`);
  if (exactByteLen !== undefined && pd.value.length !== exactByteLen) {
    throw new Error(`Expected ${exactByteLen} bytes, got ${pd.value.length}`);
  }
  return bytesToHex(pd.value);
}

export function expectBytesHexRange(
  pd: PlutusData,
  minByteLen: number,
  maxByteLen: number,
  label: string,
): string {
  if (pd.kind !== "bytes") throw new Error(`Expected bytes for ${label}, got ${pd.kind}`);
  if (pd.value.length < minByteLen || pd.value.length > maxByteLen) {
    throw new Error(`${label} must be ${minByteLen}..${maxByteLen} bytes, got ${pd.value.length}`);
  }
  return bytesToHex(pd.value);
}

export function expectList(pd: PlutusData): readonly PlutusData[] {
  if (pd.kind !== "list") throw new Error(`Expected list, got ${pd.kind}`);
  return pd.items;
}

export function assertUInt(n: number, label: string): number {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${label} must be a non-negative safe integer, got ${n}`);
  }
  return n;
}

export function assertUIntBigInt(n: bigint, label: string): bigint {
  if (n < 0n) {
    throw new Error(`${label} must be >= 0, got ${n.toString()}`);
  }
  return n;
}

export function assertUQty(n: bigint, label: string): bigint {
  if (n < 0n || n > UQTY_MAX) {
    throw new Error(`${label} out of uqty range [0, 2^128-1]: ${n.toString()}`);
  }
  return n;
}

export function assertUQtyPos(n: bigint, label: string): bigint {
  if (n < 1n || n > UQTY_MAX) {
    throw new Error(`${label} out of uqty_pos range [1, 2^128-1]: ${n.toString()}`);
  }
  return n;
}

export function assertSQty(n: bigint, label: string): bigint {
  if (n < SQTY_MIN || n > SQTY_MAX) {
    throw new Error(`${label} out of sqty range [-(2^128-1), 2^128-1]: ${n.toString()}`);
  }
  return n;
}

export function assertPosixMs(n: bigint, label: string): bigint {
  if (n < 0n || n > POSIX_MS_MAX) {
    throw new Error(`${label} out of posix_ms range [0, 2^53-1]: ${n.toString()}`);
  }
  return n;
}

export function assertBps(n: bigint, max: bigint, label: string): bigint {
  if (n < 0n || n > max) {
    throw new Error(`${label} out of bps range [0, ${max.toString()}]: ${n.toString()}`);
  }
  return n;
}

export function assertHex28(h: Hash28, label: string): Hash28 {
  if (hexToBytes(h).length !== 28) throw new Error(`${label} must be 28 bytes`);
  return h.toLowerCase();
}

export function assertHex32(h: Hash32, label: string): Hash32 {
  if (hexToBytes(h).length !== 32) throw new Error(`${label} must be 32 bytes`);
  return h.toLowerCase();
}

export function assertAssetNameHex(h: HexString, label: string): HexString {
  const bytes = hexToBytes(h);
  if (bytes.length > 32) {
    throw new Error(`${label} must be 0..32 bytes, got ${bytes.length}`);
  }
  return h.toLowerCase();
}

export function assertShareLabelHex(h: HexString, label: string): HexString {
  const bytes = hexToBytes(h);
  if (bytes.length < 1 || bytes.length > 28) {
    throw new Error(`${label} must be 1..28 bytes, got ${bytes.length}`);
  }
  return h.toLowerCase();
}

export function assertBoundedList<T>(
  items: readonly T[],
  min: number,
  max: number,
  label: string,
): readonly T[] {
  if (items.length < min || items.length > max) {
    throw new Error(`${label} length must be ${min}..${max}, got ${items.length}`);
  }
  return items;
}

export function assertExecutionModes(m: number): number {
  assertUInt(m, "executionModes");
  if (m < 3 || m > 15 || (m & 0x5) === 0 || (m & 0xa) === 0) {
    throw new Error(
      `Invalid executionModes ${m} (must be 3..15 with at least one entry and one exit bit)`,
    );
  }
  return m;
}

export function assertMaxBatch(n: number): number {
  assertUInt(n, "maxBatch");
  if (n < 1 || n > MAX_BATCH_HARD_CAP) {
    throw new Error(`maxBatch must be 1..${MAX_BATCH_HARD_CAP}, got ${n}`);
  }
  return n;
}

export function assertPauseFlags(flags: number): number {
  assertUInt(flags, "PauseState.flags");
  if (flags < 1 || flags > 15) {
    throw new Error(`PauseState.flags must be 1..15, got ${flags}`);
  }
  return flags;
}

export function assertSetPause(newFlags: number, expiresAt: bigint | null): void {
  assertUInt(newFlags, "SetPause.newFlags");
  if (newFlags < 0 || newFlags > 15) {
    throw new Error(`SetPause.newFlags must be 0..15, got ${newFlags}`);
  }
  if (newFlags === 0 && expiresAt !== null) {
    throw new Error("SetPause.newFlags === 0 requires expiresAt === null");
  }
  if (newFlags !== 0 && expiresAt === null) {
    throw new Error("SetPause.newFlags 1..15 requires non-null expiresAt");
  }
  if (expiresAt !== null) {
    assertPosixMs(expiresAt, "SetPause.expiresAt");
  }
}

export function assertCvsHeader(magic: string, wireVersion: number, label = "CVS"): void {
  const bytes = hexToBytes(magic);
  if (bytes.length !== 4 || bytesToHex(bytes) !== CVS_MAGIC_HEX) {
    throw new Error(`${label} invalid magic: expected ${CVS_MAGIC_HEX}, got ${magic}`);
  }
  if (!Number.isSafeInteger(wireVersion) || wireVersion !== CVS_WIRE_VERSION) {
    throw new Error(
      `${label} invalid wireVersion: expected ${CVS_WIRE_VERSION}, got ${wireVersion}`,
    );
  }
}

export function expectCvsHeader(
  magicPd: PlutusData,
  versionPd: PlutusData,
  label = "CVS",
): { readonly magic: string; readonly wireVersion: number } {
  const magic = expectBytesHex(magicPd, 4);
  const wireVersion = expectUInt(versionPd);
  assertCvsHeader(magic, wireVersion, label);
  return { magic, wireVersion };
}

export function encodeBool(b: boolean): PlutusData {
  return pdConstr(b ? 1 : 0, []);
}

export function decodeBool(pd: PlutusData): boolean {
  const { tag, fields } = expectConstr(pd);
  if (fields.length !== 0 || (tag !== 0 && tag !== 1)) {
    throw new Error(`Invalid Bool PlutusData tag=${tag}`);
  }
  return tag === 1;
}

export function encodeOption<T>(val: T | null, enc: (v: T) => PlutusData): PlutusData {
  return val === null ? pdConstr(1, []) : pdConstr(0, [enc(val)]);
}

export function decodeOption<T>(pd: PlutusData, dec: (d: PlutusData) => T): T | null {
  const { tag, fields } = expectConstr(pd);
  if (tag === 1 && fields.length === 0) return null;
  if (tag === 0 && fields.length === 1) return dec(fields[0]!);
  throw new Error(`Invalid Option PlutusData tag=${tag}`);
}

// ----------------------------------------------------------------------------
// Core Shared Wire Types
// ----------------------------------------------------------------------------

export function encodeCredential(c: Credential): PlutusData {
  return pdConstr(c.type === "VerificationKey" ? 0 : 1, [
    pdBytes(assertHex28(c.hash, "Credential.hash")),
  ]);
}

export function decodeCredential(pd: PlutusData): Credential {
  const { tag, fields } = expectConstr(pd, undefined, 1);
  const hash = expectBytesHex(fields[0]!, 28);
  if (tag === 0) return { type: "VerificationKey", hash };
  if (tag === 1) return { type: "Script", hash };
  throw new Error(`Unknown Credential tag ${tag}`);
}

export function encodeStakeCredential(s: StakeCredential): PlutusData {
  return pdConstr(0, [encodeCredential(s.credential)]);
}

export function decodeStakeCredential(pd: PlutusData): StakeCredential {
  const { fields } = expectConstr(pd, 0, 1); // Strictly Inline (0); rejects legacy Pointer (1)!
  return { type: "Inline", credential: decodeCredential(fields[0]!) };
}

export function encodeAddress(addr: Address): PlutusData {
  return pdConstr(0, [
    encodeCredential(addr.paymentCredential),
    encodeOption(addr.stakeCredential, encodeStakeCredential),
  ]);
}

export function decodeAddress(pd: PlutusData): Address {
  const { fields } = expectConstr(pd, 0, 2);
  return {
    paymentCredential: decodeCredential(fields[0]!),
    stakeCredential: decodeOption(fields[1]!, decodeStakeCredential),
  };
}

export function encodeOutputReference(ref: OutputReference): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex32(ref.transactionId, "OutputReference.transactionId")),
    pdInt(assertUInt(ref.outputIndex, "OutputReference.outputIndex")),
  ]);
}

export function decodeOutputReference(pd: PlutusData): OutputReference {
  const { fields } = expectConstr(pd, 0, 2);
  return {
    transactionId: expectBytesHex(fields[0]!, 32),
    outputIndex: expectUInt(fields[1]!),
  };
}

export function encodeAsset(asset: Asset): PlutusData {
  if (asset.kind === "Ada") return pdConstr(0, []);
  return pdConstr(1, [
    pdBytes(assertHex28(asset.policy, "Asset.policy")),
    pdBytes(assertAssetNameHex(asset.name, "Asset.name")),
  ]);
}

export function decodeAsset(pd: PlutusData): Asset {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 0) return { kind: "Ada" };
  if (tag === 1 && fields.length === 2) {
    return {
      kind: "NativeAsset",
      policy: expectBytesHex(fields[0]!, 28),
      name: expectBytesHexRange(fields[1]!, 0, 32, "Asset.name"),
    };
  }
  throw new Error(`Invalid Asset tag=${tag}`);
}

export function encodeRoleAuth(role: RoleAuth): PlutusData {
  switch (role.kind) {
    case "Key":
      return pdConstr(0, [pdBytes(assertHex28(role.vkh, "RoleAuth.vkh"))]);
    case "WithdrawScript":
      return pdConstr(1, [pdBytes(assertHex28(role.scriptHash, "RoleAuth.scriptHash"))]);
    case "CapabilityNft":
      return pdConstr(2, [
        pdBytes(assertHex28(role.policy, "RoleAuth.policy")),
        pdBytes(assertAssetNameHex(role.name, "RoleAuth.name")),
      ]);
  }
}

export function decodeRoleAuth(pd: PlutusData): RoleAuth {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 1) return { kind: "Key", vkh: expectBytesHex(fields[0]!, 28) };
  if (tag === 1 && fields.length === 1) {
    return { kind: "WithdrawScript", scriptHash: expectBytesHex(fields[0]!, 28) };
  }
  if (tag === 2 && fields.length === 2) {
    return {
      kind: "CapabilityNft",
      policy: expectBytesHex(fields[0]!, 28),
      name: expectBytesHexRange(fields[1]!, 0, 32, "RoleAuth.name"),
    };
  }
  throw new Error(`Invalid RoleAuth tag=${tag}`);
}

export function encodeCip113ProtocolRef(ref: Cip113ProtocolRef): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex28(ref.programmableLogicBase, "Cip113ProtocolRef.programmableLogicBase")),
    pdBytes(assertHex28(ref.programmableLogicGlobal, "Cip113ProtocolRef.programmableLogicGlobal")),
    pdBytes(assertHex28(ref.protocolParamsPolicy, "Cip113ProtocolRef.protocolParamsPolicy")),
    pdBytes(assertHex28(ref.registryPolicy, "Cip113ProtocolRef.registryPolicy")),
  ]);
}

export function decodeCip113ProtocolRef(pd: PlutusData): Cip113ProtocolRef {
  const { fields } = expectConstr(pd, 0, 4);
  return {
    programmableLogicBase: expectBytesHex(fields[0]!, 28),
    programmableLogicGlobal: expectBytesHex(fields[1]!, 28),
    protocolParamsPolicy: expectBytesHex(fields[2]!, 28),
    registryPolicy: expectBytesHex(fields[3]!, 28),
  };
}

export function encodeShareTokenProfile(sp: ShareTokenProfile): PlutusData {
  if (sp.kind === "Cip68Default") {
    return pdConstr(0, [pdBytes(assertShareLabelHex(sp.label, "ShareTokenProfile.label"))]);
  }
  return pdConstr(1, [
    pdBytes(assertShareLabelHex(sp.label, "ShareTokenProfile.label")),
    pdBytes(assertHex28(sp.sharePolicy, "ShareTokenProfile.sharePolicy")),
    encodeCip113ProtocolRef(sp.protocol),
    pdBytes(assertHex28(sp.issuanceLogic, "ShareTokenProfile.issuanceLogic")),
    pdBytes(assertHex28(sp.transferValidator, "ShareTokenProfile.transferValidator")),
    encodeOption(sp.thirdPartyValidator, (h) =>
      pdBytes(assertHex28(h, "ShareTokenProfile.thirdPartyValidator")),
    ),
  ]);
}

export function decodeShareTokenProfile(pd: PlutusData): ShareTokenProfile {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 1) {
    return {
      kind: "Cip68Default",
      label: expectBytesHexRange(fields[0]!, 1, 28, "ShareTokenProfile.label"),
    };
  }
  if (tag === 1 && fields.length === 6) {
    return {
      kind: "Cip113Programmable",
      label: expectBytesHexRange(fields[0]!, 1, 28, "ShareTokenProfile.label"),
      sharePolicy: expectBytesHex(fields[1]!, 28),
      protocol: decodeCip113ProtocolRef(fields[2]!),
      issuanceLogic: expectBytesHex(fields[3]!, 28),
      transferValidator: expectBytesHex(fields[4]!, 28),
      thirdPartyValidator: decodeOption(fields[5]!, (d) => expectBytesHex(d, 28)),
    };
  }
  throw new Error(`Invalid ShareTokenProfile tag=${tag}`);
}

export function encodeAccountingProfile(ap: AccountingProfile): PlutusData {
  if (ap.kind === "DirectCustody") return pdConstr(0, []);
  const adapters = assertBoundedList(
    ap.allowedAdapters,
    0,
    MAX_ALLOWED_ADAPTERS,
    "AccountingProfile.allowedAdapters",
  );
  return pdConstr(1, [
    pdBytes(assertHex28(ap.valuationValidator, "AccountingProfile.valuationValidator")),
    pdInt(assertPosixMs(ap.maxValuationAgeMs, "AccountingProfile.maxValuationAgeMs")),
    pdInt(assertBps(ap.maxNavDeviationBps, MAX_NAV_DEV_BPS, "AccountingProfile.maxNavDeviationBps")),
    pdList(adapters.map((h) => pdBytes(assertHex28(h, "AccountingProfile.allowedAdapters")))),
  ]);
}

export function decodeAccountingProfile(pd: PlutusData): AccountingProfile {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 0) return { kind: "DirectCustody" };
  if (tag === 1 && fields.length === 4) {
    const adapterList = assertBoundedList(
      expectList(fields[3]!),
      0,
      MAX_ALLOWED_ADAPTERS,
      "AccountingProfile.allowedAdapters",
    );
    return {
      kind: "ManagedVault",
      valuationValidator: expectBytesHex(fields[0]!, 28),
      maxValuationAgeMs: assertPosixMs(expectInt(fields[1]!), "AccountingProfile.maxValuationAgeMs"),
      maxNavDeviationBps: assertBps(
        expectInt(fields[2]!),
        MAX_NAV_DEV_BPS,
        "AccountingProfile.maxNavDeviationBps",
      ),
      allowedAdapters: adapterList.map((d) => expectBytesHex(d, 28)),
    };
  }
  throw new Error(`Invalid AccountingProfile tag=${tag}`);
}

export function encodeFeeSchedule(f: FeeSchedule): PlutusData {
  return pdConstr(0, [
    pdInt(assertBps(f.entryBps, MAX_ENTRY_EXIT_BPS, "FeeSchedule.entryBps")),
    pdInt(assertBps(f.exitBps, MAX_ENTRY_EXIT_BPS, "FeeSchedule.exitBps")),
    pdInt(assertBps(f.managementBps, MAX_MGMT_BPS, "FeeSchedule.managementBps")),
    pdInt(assertBps(f.performanceBps, MAX_PERF_BPS, "FeeSchedule.performanceBps")),
    encodeAddress(f.feeRecipient),
  ]);
}

export function decodeFeeSchedule(pd: PlutusData): FeeSchedule {
  const { fields } = expectConstr(pd, 0, 5);
  return {
    entryBps: assertBps(expectInt(fields[0]!), MAX_ENTRY_EXIT_BPS, "FeeSchedule.entryBps"),
    exitBps: assertBps(expectInt(fields[1]!), MAX_ENTRY_EXIT_BPS, "FeeSchedule.exitBps"),
    managementBps: assertBps(expectInt(fields[2]!), MAX_MGMT_BPS, "FeeSchedule.managementBps"),
    performanceBps: assertBps(expectInt(fields[3]!), MAX_PERF_BPS, "FeeSchedule.performanceBps"),
    feeRecipient: decodeAddress(fields[4]!),
  };
}

export function encodeFeeClaimMode(claim: FeeClaimMode): PlutusData {
  return pdConstr(claim.kind === "ClaimUnderlying" ? 0 : 1, [
    pdInt(assertUQtyPos(claim.amount, "FeeClaimMode.amount")),
    pdInt(assertUInt(claim.feeOutput, "FeeClaimMode.feeOutput")),
  ]);
}

export function decodeFeeClaimMode(pd: PlutusData): FeeClaimMode {
  const { tag, fields } = expectConstr(pd, undefined, 2);
  const amount = assertUQtyPos(expectInt(fields[0]!), "FeeClaimMode.amount");
  const feeOutput = expectUInt(fields[1]!);
  if (tag === 0) return { kind: "ClaimUnderlying", amount, feeOutput };
  if (tag === 1) return { kind: "ClaimFeeShares", amount, feeOutput };
  throw new Error(`Invalid FeeClaimMode tag=${tag}`);
}

export function encodeSettlerConfig(s: SettlerConfig): PlutusData {
  if (s.kind === "OpenAnySettler") return pdConstr(0, []);
  const allowed = assertBoundedList(
    s.allowed,
    1,
    MAX_ALLOWLISTED_SETTLERS,
    "SettlerConfig.allowed",
  );
  return pdConstr(1, [pdList(allowed.map(encodeRoleAuth))]);
}

export function decodeSettlerConfig(pd: PlutusData): SettlerConfig {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 0) return { kind: "OpenAnySettler" };
  if (tag === 1 && fields.length === 1) {
    const allowed = assertBoundedList(
      expectList(fields[0]!),
      1,
      MAX_ALLOWLISTED_SETTLERS,
      "SettlerConfig.allowed",
    );
    return { kind: "AllowlistedSettlers", allowed: allowed.map(decodeRoleAuth) };
  }
  throw new Error(`Invalid SettlerConfig tag=${tag}`);
}

export function encodeModuleSet(m: ModuleSet): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex28(m.stateGuard, "ModuleSet.stateGuard")),
    pdBytes(assertHex28(m.requestGuard, "ModuleSet.requestGuard")),
    encodeOption(m.claimScript, (h) => pdBytes(assertHex28(h, "ModuleSet.claimScript"))),
    pdBytes(assertHex28(m.configGuard, "ModuleSet.configGuard")),
    pdBytes(assertHex28(m.metadataGuard, "ModuleSet.metadataGuard")),
    pdBytes(assertHex28(m.lifecycleLogic, "ModuleSet.lifecycleLogic")),
    pdBytes(assertHex28(m.adminLogic, "ModuleSet.adminLogic")),
    encodeOption(m.syncLogic, (h) => pdBytes(assertHex28(h, "ModuleSet.syncLogic"))),
    encodeOption(m.batchLogic, (h) => pdBytes(assertHex28(h, "ModuleSet.batchLogic"))),
    encodeOption(m.managedLogic, (h) => pdBytes(assertHex28(h, "ModuleSet.managedLogic"))),
    encodeOption(m.epochLogic, (h) => pdBytes(assertHex28(h, "ModuleSet.epochLogic"))),
  ]);
}

export function decodeModuleSet(pd: PlutusData): ModuleSet {
  const { fields } = expectConstr(pd, 0, 11);
  return {
    stateGuard: expectBytesHex(fields[0]!, 28),
    requestGuard: expectBytesHex(fields[1]!, 28),
    claimScript: decodeOption(fields[2]!, (d) => expectBytesHex(d, 28)),
    configGuard: expectBytesHex(fields[3]!, 28),
    metadataGuard: expectBytesHex(fields[4]!, 28),
    lifecycleLogic: expectBytesHex(fields[5]!, 28),
    adminLogic: expectBytesHex(fields[6]!, 28),
    syncLogic: decodeOption(fields[7]!, (d) => expectBytesHex(d, 28)),
    batchLogic: decodeOption(fields[8]!, (d) => expectBytesHex(d, 28)),
    managedLogic: decodeOption(fields[9]!, (d) => expectBytesHex(d, 28)),
    epochLogic: decodeOption(fields[10]!, (d) => expectBytesHex(d, 28)),
  };
}

export function encodeGovernanceConfig(g: GovernanceConfig): PlutusData {
  return pdConstr(0, [
    encodeOption(g.admin, encodeRoleAuth),
    encodeOption(g.pauseAuthority, encodeRoleAuth),
    encodeOption(g.manager, encodeRoleAuth),
    encodeOption(g.metadataAuthority, encodeRoleAuth),
    pdInt(assertPosixMs(g.timelockDelayMs, "GovernanceConfig.timelockDelayMs")),
    pdInt(assertPosixMs(g.maxPauseDurationMs, "GovernanceConfig.maxPauseDurationMs")),
    pdInt(assertUQtyPos(g.minReserveTopupLovelace, "GovernanceConfig.minReserveTopupLovelace")),
  ]);
}

export function decodeGovernanceConfig(pd: PlutusData): GovernanceConfig {
  const { fields } = expectConstr(pd, 0, 7);
  return {
    admin: decodeOption(fields[0]!, decodeRoleAuth),
    pauseAuthority: decodeOption(fields[1]!, decodeRoleAuth),
    manager: decodeOption(fields[2]!, decodeRoleAuth),
    metadataAuthority: decodeOption(fields[3]!, decodeRoleAuth),
    timelockDelayMs: assertPosixMs(expectInt(fields[4]!), "GovernanceConfig.timelockDelayMs"),
    maxPauseDurationMs: assertPosixMs(expectInt(fields[5]!), "GovernanceConfig.maxPauseDurationMs"),
    minReserveTopupLovelace: assertUQtyPos(
      expectInt(fields[6]!),
      "GovernanceConfig.minReserveTopupLovelace",
    ),
  };
}

export function encodeVaultTerms(t: VaultTerms): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex32(t.networkDomain, "VaultTerms.networkDomain")),
    encodeAsset(t.underlying),
    encodeOption(t.underlyingCip113, encodeCip113ProtocolRef),
    encodeShareTokenProfile(t.shareProfile),
    encodeAccountingProfile(t.accountingProfile),
    encodeOption(t.stakeRef, encodeStakeCredential),
    pdInt(assertUQtyPos(t.virtualShares, "VaultTerms.virtualShares")),
    pdInt(assertUQtyPos(t.virtualAssets, "VaultTerms.virtualAssets")),
    encodeOption(t.maxBacking, (v) => pdInt(assertUQty(v, "VaultTerms.maxBacking"))),
    encodeFeeSchedule(t.fees),
    encodeSettlerConfig(t.settlers),
    pdInt(assertExecutionModes(t.executionModes)),
    pdInt(assertMaxBatch(t.maxBatch)),
    pdInt(assertPosixMs(t.maxRequestTtlMs, "VaultTerms.maxRequestTtlMs")),
    pdInt(assertPosixMs(t.maxTxValidityMs, "VaultTerms.maxTxValidityMs")),
    pdInt(assertPosixMs(t.epochDrainTimeoutMs, "VaultTerms.epochDrainTimeoutMs")),
    pdInt(assertUQty(t.minPartialRemainder, "VaultTerms.minPartialRemainder")),
    encodeOption(t.descriptorHash, (h) => pdBytes(assertHex32(h, "VaultTerms.descriptorHash"))),
  ]);
}

export function decodeVaultTerms(pd: PlutusData): VaultTerms {
  const { fields } = expectConstr(pd, 0, 18);
  return {
    networkDomain: expectBytesHex(fields[0]!, 32),
    underlying: decodeAsset(fields[1]!),
    underlyingCip113: decodeOption(fields[2]!, decodeCip113ProtocolRef),
    shareProfile: decodeShareTokenProfile(fields[3]!),
    accountingProfile: decodeAccountingProfile(fields[4]!),
    stakeRef: decodeOption(fields[5]!, decodeStakeCredential),
    virtualShares: assertUQtyPos(expectInt(fields[6]!), "VaultTerms.virtualShares"),
    virtualAssets: assertUQtyPos(expectInt(fields[7]!), "VaultTerms.virtualAssets"),
    maxBacking: decodeOption(fields[8]!, (d) => assertUQty(expectInt(d), "VaultTerms.maxBacking")),
    fees: decodeFeeSchedule(fields[9]!),
    settlers: decodeSettlerConfig(fields[10]!),
    executionModes: assertExecutionModes(expectUInt(fields[11]!)),
    maxBatch: assertMaxBatch(expectUInt(fields[12]!)),
    maxRequestTtlMs: assertPosixMs(expectInt(fields[13]!), "VaultTerms.maxRequestTtlMs"),
    maxTxValidityMs: assertPosixMs(expectInt(fields[14]!), "VaultTerms.maxTxValidityMs"),
    epochDrainTimeoutMs: assertPosixMs(expectInt(fields[15]!), "VaultTerms.epochDrainTimeoutMs"),
    minPartialRemainder: assertUQty(expectInt(fields[16]!), "VaultTerms.minPartialRemainder"),
    descriptorHash: decodeOption(fields[17]!, (d) => expectBytesHex(d, 32)),
  };
}

export function encodePendingConfigUpdate(u: PendingConfigUpdate): PlutusData {
  return pdConstr(0, [
    encodeVaultTerms(u.proposedTerms),
    encodeModuleSet(u.proposedModules),
    encodeGovernanceConfig(u.proposedGovernance),
    pdInt(assertPosixMs(u.executableAfter, "PendingConfigUpdate.executableAfter")),
  ]);
}

export function decodePendingConfigUpdate(pd: PlutusData): PendingConfigUpdate {
  const { fields } = expectConstr(pd, 0, 4);
  return {
    proposedTerms: decodeVaultTerms(fields[0]!),
    proposedModules: decodeModuleSet(fields[1]!),
    proposedGovernance: decodeGovernanceConfig(fields[2]!),
    executableAfter: assertPosixMs(expectInt(fields[3]!), "PendingConfigUpdate.executableAfter"),
  };
}

export function encodeHealthState(h: HealthState): PlutusData {
  switch (h.kind) {
    case "Healthy":
      return pdConstr(0, []);
    case "Impaired":
      return pdConstr(1, []);
    case "Insolvent":
      return pdConstr(2, []);
    case "Closing":
      return pdConstr(3, [
        pdInt(assertPosixMs(h.closeAfter, "HealthState.Closing.closeAfter")),
        encodeBool(h.insolvent),
      ]);
  }
}

export function decodeHealthState(pd: PlutusData): HealthState {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 0) return { kind: "Healthy" };
  if (tag === 1 && fields.length === 0) return { kind: "Impaired" };
  if (tag === 2 && fields.length === 0) return { kind: "Insolvent" };
  if (tag === 3 && fields.length === 2) {
    return {
      kind: "Closing",
      closeAfter: assertPosixMs(expectInt(fields[0]!), "HealthState.Closing.closeAfter"),
      insolvent: decodeBool(fields[1]!),
    };
  }
  throw new Error(`Invalid HealthState tag=${tag}`);
}

export function encodePauseState(p: PauseState): PlutusData {
  return pdConstr(0, [
    pdInt(assertPauseFlags(p.flags)),
    pdInt(assertPosixMs(p.expiresAt, "PauseState.expiresAt")),
  ]);
}

export function decodePauseState(pd: PlutusData): PauseState {
  const { fields } = expectConstr(pd, 0, 2);
  return {
    flags: assertPauseFlags(expectUInt(fields[0]!)),
    expiresAt: assertPosixMs(expectInt(fields[1]!), "PauseState.expiresAt"),
  };
}

export function encodeFeeState(f: FeeState): PlutusData {
  return pdConstr(0, [
    pdInt(assertUQty(f.owedFees, "FeeState.owedFees")),
    pdInt(assertUQty(f.feeMgmtRem, "FeeState.feeMgmtRem")),
    pdInt(assertPosixMs(f.lastFeeTimestamp, "FeeState.lastFeeTimestamp")),
    pdInt(assertUQtyPos(f.hwmNum, "FeeState.hwmNum")),
    pdInt(assertUQtyPos(f.hwmDen, "FeeState.hwmDen")),
  ]);
}

export function decodeFeeState(pd: PlutusData): FeeState {
  const { fields } = expectConstr(pd, 0, 5);
  return {
    owedFees: assertUQty(expectInt(fields[0]!), "FeeState.owedFees"),
    feeMgmtRem: assertUQty(expectInt(fields[1]!), "FeeState.feeMgmtRem"),
    lastFeeTimestamp: assertPosixMs(expectInt(fields[2]!), "FeeState.lastFeeTimestamp"),
    hwmNum: assertUQtyPos(expectInt(fields[3]!), "FeeState.hwmNum"),
    hwmDen: assertUQtyPos(expectInt(fields[4]!), "FeeState.hwmDen"),
  };
}

export function encodePositionSlot(s: PositionSlot): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex32(s.slotId, "PositionSlot.slotId")),
    pdBytes(assertHex28(s.adapterHash, "PositionSlot.adapterHash")),
    pdInt(assertUQty(s.deployedPrincipal, "PositionSlot.deployedPrincipal")),
    encodeOption(s.deadlinePosixMs, (v) =>
      pdInt(assertPosixMs(v, "PositionSlot.deadlinePosixMs")),
    ),
  ]);
}

export function decodePositionSlot(pd: PlutusData): PositionSlot {
  const { fields } = expectConstr(pd, 0, 4);
  return {
    slotId: expectBytesHex(fields[0]!, 32),
    adapterHash: expectBytesHex(fields[1]!, 28),
    deployedPrincipal: assertUQty(expectInt(fields[2]!), "PositionSlot.deployedPrincipal"),
    deadlinePosixMs: decodeOption(fields[3]!, (d) =>
      assertPosixMs(expectInt(d), "PositionSlot.deadlinePosixMs"),
    ),
  };
}

export function encodeManagedState(m: ManagedState): PlutusData {
  const slots = assertBoundedList(
    m.positionSlots,
    0,
    MAX_POSITION_SLOTS,
    "ManagedState.positionSlots",
  );
  return pdConstr(0, [
    pdInt(assertUQty(m.strategyNonce, "ManagedState.strategyNonce")),
    pdInt(assertSQty(m.deployedValue, "ManagedState.deployedValue")),
    pdInt(assertUQty(m.liabilities, "ManagedState.liabilities")),
    pdInt(assertUQtyPos(m.navAnchorNum, "ManagedState.navAnchorNum")),
    pdInt(assertUQtyPos(m.navAnchorDen, "ManagedState.navAnchorDen")),
    pdList(slots.map(encodePositionSlot)),
  ]);
}

export function decodeManagedState(pd: PlutusData): ManagedState {
  const { fields } = expectConstr(pd, 0, 6);
  const slotList = assertBoundedList(
    expectList(fields[5]!),
    0,
    MAX_POSITION_SLOTS,
    "ManagedState.positionSlots",
  );
  return {
    strategyNonce: assertUQty(expectInt(fields[0]!), "ManagedState.strategyNonce"),
    deployedValue: assertSQty(expectInt(fields[1]!), "ManagedState.deployedValue"),
    liabilities: assertUQty(expectInt(fields[2]!), "ManagedState.liabilities"),
    navAnchorNum: assertUQtyPos(expectInt(fields[3]!), "ManagedState.navAnchorNum"),
    navAnchorDen: assertUQtyPos(expectInt(fields[4]!), "ManagedState.navAnchorDen"),
    positionSlots: slotList.map(decodePositionSlot),
  };
}

const EPOCH_PHASES: readonly EpochPhase[] = [
  "EpochOpen",
  "EpochSealed",
  "EpochRealizing",
  "EpochReady",
];

export function encodeEpochState(e: EpochState): PlutusData {
  const phaseTag = EPOCH_PHASES.indexOf(e.phase);
  if (phaseTag < 0) throw new Error(`Invalid EpochPhase: ${String(e.phase)}`);
  const fillNum = assertUQty(e.fillNumerator, "EpochState.fillNumerator");
  const fillDen = assertUQtyPos(e.fillDenominator, "EpochState.fillDenominator");
  if (fillNum > fillDen) {
    throw new Error(
      `EpochState.fillNumerator (${fillNum.toString()}) exceeds fillDenominator (${fillDen.toString()})`,
    );
  }
  return pdConstr(0, [
    pdInt(assertUQty(e.epochId, "EpochState.epochId")),
    pdConstr(phaseTag, []),
    encodeOption(e.sealedAt, (v) => pdInt(assertPosixMs(v, "EpochState.sealedAt"))),
    encodeOption(e.sealedSequence, (v) => pdInt(assertUQty(v, "EpochState.sealedSequence"))),
    encodeOption(e.readyAt, (v) => pdInt(assertPosixMs(v, "EpochState.readyAt"))),
    pdInt(assertUQty(e.lockedEpochX, "EpochState.lockedEpochX")),
    pdInt(assertUQty(e.lockedEpochY, "EpochState.lockedEpochY")),
    pdInt(assertUQty(e.totalSealedDeposits, "EpochState.totalSealedDeposits")),
    pdInt(assertUQty(e.totalSealedRedemptions, "EpochState.totalSealedRedemptions")),
    pdInt(assertUQty(e.realizedExitLiquidity, "EpochState.realizedExitLiquidity")),
    pdInt(fillNum),
    pdInt(fillDen),
    pdInt(assertUQty(e.settledDeposits, "EpochState.settledDeposits")),
    pdInt(assertUQty(e.settledRedemptions, "EpochState.settledRedemptions")),
  ]);
}

export function decodeEpochState(pd: PlutusData): EpochState {
  const { fields } = expectConstr(pd, 0, 14);
  const ph = expectConstr(fields[1]!, undefined, 0);
  const phase = EPOCH_PHASES[ph.tag];
  if (!phase) throw new Error(`Invalid EpochPhase tag=${ph.tag}`);
  const fillNumerator = assertUQty(expectInt(fields[10]!), "EpochState.fillNumerator");
  const fillDenominator = assertUQtyPos(expectInt(fields[11]!), "EpochState.fillDenominator");
  if (fillNumerator > fillDenominator) {
    throw new Error(
      `EpochState.fillNumerator (${fillNumerator.toString()}) exceeds fillDenominator (${fillDenominator.toString()})`,
    );
  }
  return {
    epochId: assertUQty(expectInt(fields[0]!), "EpochState.epochId"),
    phase,
    sealedAt: decodeOption(fields[2]!, (d) => assertPosixMs(expectInt(d), "EpochState.sealedAt")),
    sealedSequence: decodeOption(fields[3]!, (d) =>
      assertUQty(expectInt(d), "EpochState.sealedSequence"),
    ),
    readyAt: decodeOption(fields[4]!, (d) => assertPosixMs(expectInt(d), "EpochState.readyAt")),
    lockedEpochX: assertUQty(expectInt(fields[5]!), "EpochState.lockedEpochX"),
    lockedEpochY: assertUQty(expectInt(fields[6]!), "EpochState.lockedEpochY"),
    totalSealedDeposits: assertUQty(expectInt(fields[7]!), "EpochState.totalSealedDeposits"),
    totalSealedRedemptions: assertUQty(expectInt(fields[8]!), "EpochState.totalSealedRedemptions"),
    realizedExitLiquidity: assertUQty(expectInt(fields[9]!), "EpochState.realizedExitLiquidity"),
    fillNumerator,
    fillDenominator,
    settledDeposits: assertUQty(expectInt(fields[12]!), "EpochState.settledDeposits"),
    settledRedemptions: assertUQty(expectInt(fields[13]!), "EpochState.settledRedemptions"),
  };
}

export function encodeRecoveryHeader(r: RecoveryHeader): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex28(r.vaultId, "RecoveryHeader.vaultId")),
    encodeRoleAuth(r.controller),
    encodeAddress(r.refundAddress),
    pdInt(assertPosixMs(r.deadlinePosixMs, "RecoveryHeader.deadlinePosixMs")),
  ]);
}

export function decodeRecoveryHeader(pd: PlutusData): RecoveryHeader {
  const { fields } = expectConstr(pd, 0, 4);
  return {
    vaultId: expectBytesHex(fields[0]!, 28),
    controller: decodeRoleAuth(fields[1]!),
    refundAddress: decodeAddress(fields[2]!),
    deadlinePosixMs: assertPosixMs(expectInt(fields[3]!), "RecoveryHeader.deadlinePosixMs"),
  };
}

export function encodeRequestBody(b: RequestBody): PlutusData {
  return pdConstr(0, [
    pdInt(assertUIntBigInt(b.configVersion, "RequestBody.configVersion")),
    pdConstr(b.kind === "DepositExactGross" ? 0 : 1, []),
    pdInt(assertUQtyPos(b.offered, "RequestBody.offered")),
    pdInt(assertUQtyPos(b.minimumOutput, "RequestBody.minimumOutput")),
    encodeAddress(b.receiver),
    pdConstr(b.deliveryMode === "FundedClaim" ? 0 : 1, []),
    pdInt(assertUQty(b.carryLovelace, "RequestBody.carryLovelace")),
    pdInt(assertUQty(b.settlerFee, "RequestBody.settlerFee")),
    encodeBool(b.allowPartialFill),
    encodeOption(b.epochId, (v) => pdInt(assertUQty(v, "RequestBody.epochId"))),
  ]);
}

export function decodeRequestBody(pd: PlutusData): RequestBody {
  const { fields } = expectConstr(pd, 0, 10);
  const k = expectConstr(fields[1]!, undefined, 0);
  let kind: RequestKind;
  if (k.tag === 0) kind = "DepositExactGross";
  else if (k.tag === 1) kind = "RedeemExactShares";
  else throw new Error(`Invalid RequestKind tag=${k.tag}`);

  const d = expectConstr(fields[5]!, undefined, 0);
  let deliveryMode: DeliveryMode;
  if (d.tag === 0) deliveryMode = "FundedClaim";
  else if (d.tag === 1) deliveryMode = "DirectDelivery";
  else throw new Error(`Invalid DeliveryMode tag=${d.tag}`);

  return {
    configVersion: assertUIntBigInt(expectInt(fields[0]!), "RequestBody.configVersion"),
    kind,
    offered: assertUQtyPos(expectInt(fields[2]!), "RequestBody.offered"),
    minimumOutput: assertUQtyPos(expectInt(fields[3]!), "RequestBody.minimumOutput"),
    receiver: decodeAddress(fields[4]!),
    deliveryMode,
    carryLovelace: assertUQty(expectInt(fields[6]!), "RequestBody.carryLovelace"),
    settlerFee: assertUQty(expectInt(fields[7]!), "RequestBody.settlerFee"),
    allowPartialFill: decodeBool(fields[8]!),
    epochId: decodeOption(fields[9]!, (ep) => assertUQty(expectInt(ep), "RequestBody.epochId")),
  };
}

export function encodeApprovedTemplate(t: ApprovedTemplate): PlutusData {
  return pdConstr(0, [
    pdInt(assertUIntBigInt(t.templateVersion, "ApprovedTemplate.templateVersion")),
    encodeModuleSet(t.modules),
    encodeBool(t.active),
  ]);
}

export function decodeApprovedTemplate(pd: PlutusData): ApprovedTemplate {
  const { fields } = expectConstr(pd, 0, 3);
  return {
    templateVersion: assertUIntBigInt(expectInt(fields[0]!), "ApprovedTemplate.templateVersion"),
    modules: decodeModuleSet(fields[1]!),
    active: decodeBool(fields[2]!),
  };
}

// ----------------------------------------------------------------------------
// Top-Level CVS-WIRE-3 Datums (Tags 0..7)
// ----------------------------------------------------------------------------

export function encodeConfigDatum(d: ConfigDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "ConfigDatum");
  return pdConstr(DATUM_TAGS.ConfigDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(d.vaultId, "ConfigDatum.vaultId")),
    encodeOption(d.factoryPolicy, (h) => pdBytes(assertHex28(h, "ConfigDatum.factoryPolicy"))),
    encodeOutputReference(d.seed),
    pdInt(assertUIntBigInt(d.configVersion, "ConfigDatum.configVersion")),
    encodeVaultTerms(d.terms),
    encodeModuleSet(d.modules),
    encodeGovernanceConfig(d.governance),
    encodeOption(d.pendingUpdate, encodePendingConfigUpdate),
    pdInt(assertUQty(d.storageLovelace, "ConfigDatum.storageLovelace")),
  ]);
}

export function decodeConfigDatum(pd: PlutusData): ConfigDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.ConfigDatum, 11);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "ConfigDatum");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    factoryPolicy: decodeOption(fields[3]!, (d) => expectBytesHex(d, 28)),
    seed: decodeOutputReference(fields[4]!),
    configVersion: assertUIntBigInt(expectInt(fields[5]!), "ConfigDatum.configVersion"),
    terms: decodeVaultTerms(fields[6]!),
    modules: decodeModuleSet(fields[7]!),
    governance: decodeGovernanceConfig(fields[8]!),
    pendingUpdate: decodeOption(fields[9]!, decodePendingConfigUpdate),
    storageLovelace: assertUQty(expectInt(fields[10]!), "ConfigDatum.storageLovelace"),
  };
}

export function encodeStateDatum(d: StateDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "StateDatum");
  return pdConstr(DATUM_TAGS.StateDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(d.vaultId, "StateDatum.vaultId")),
    pdInt(assertUIntBigInt(d.configVersion, "StateDatum.configVersion")),
    pdInt(assertUQty(d.sequence, "StateDatum.sequence")),
    pdInt(assertUQty(d.idleAssets, "StateDatum.idleAssets")),
    pdInt(assertUQty(d.economicSupply, "StateDatum.economicSupply")),
    pdInt(assertUQty(d.storageLovelace, "StateDatum.storageLovelace")),
    encodeHealthState(d.health),
    encodeOption(d.pause, encodePauseState),
    encodeOption(d.fees, encodeFeeState),
    encodeOption(d.managed, encodeManagedState),
    encodeOption(d.epoch, encodeEpochState),
  ]);
}

export function decodeStateDatum(pd: PlutusData): StateDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.StateDatum, 13);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "StateDatum");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    configVersion: assertUIntBigInt(expectInt(fields[3]!), "StateDatum.configVersion"),
    sequence: assertUQty(expectInt(fields[4]!), "StateDatum.sequence"),
    idleAssets: assertUQty(expectInt(fields[5]!), "StateDatum.idleAssets"),
    economicSupply: assertUQty(expectInt(fields[6]!), "StateDatum.economicSupply"),
    storageLovelace: assertUQty(expectInt(fields[7]!), "StateDatum.storageLovelace"),
    health: decodeHealthState(fields[8]!),
    pause: decodeOption(fields[9]!, decodePauseState),
    fees: decodeOption(fields[10]!, decodeFeeState),
    managed: decodeOption(fields[11]!, decodeManagedState),
    epoch: decodeOption(fields[12]!, decodeEpochState),
  };
}

export function encodeRequestDatum(d: RequestDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "RequestDatum");
  return pdConstr(DATUM_TAGS.RequestDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    encodeRecoveryHeader(d.recovery),
    encodeRequestBody(d.economicBody),
  ]);
}

export function decodeRequestDatum(pd: PlutusData): RequestDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.RequestDatum, 4);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "RequestDatum");
  return {
    magic,
    wireVersion,
    recovery: decodeRecoveryHeader(fields[2]!),
    economicBody: decodeRequestBody(fields[3]!),
  };
}

export function encodeClaimDatum(d: ClaimDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "ClaimDatum");
  return pdConstr(DATUM_TAGS.ClaimDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(d.vaultId, "ClaimDatum.vaultId")),
    encodeOutputReference(d.requestRef),
    encodeOutputReference(d.stateRef),
    encodeAsset(d.asset),
    pdInt(assertUQtyPos(d.economicQuantity, "ClaimDatum.economicQuantity")),
    encodeAddress(d.receiver),
    pdInt(assertUQty(d.carriedLovelace, "ClaimDatum.carriedLovelace")),
  ]);
}

export function decodeClaimDatum(pd: PlutusData): ClaimDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.ClaimDatum, 9);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "ClaimDatum");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    requestRef: decodeOutputReference(fields[3]!),
    stateRef: decodeOutputReference(fields[4]!),
    asset: decodeAsset(fields[5]!),
    economicQuantity: assertUQtyPos(expectInt(fields[6]!), "ClaimDatum.economicQuantity"),
    receiver: decodeAddress(fields[7]!),
    carriedLovelace: assertUQty(expectInt(fields[8]!), "ClaimDatum.carriedLovelace"),
  };
}

export function encodeRegistryDatum(d: RegistryDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "RegistryDatum");
  const templates = assertBoundedList(
    d.approvedTemplates,
    1,
    MAX_TEMPLATES,
    "RegistryDatum.approvedTemplates",
  );
  const uriBytes = utf8ToBytes(d.metadataUri);
  if (uriBytes.length > MAX_METADATA_URI_BYTES) {
    throw new Error(
      `RegistryDatum.metadataUri exceeds ${MAX_METADATA_URI_BYTES} bytes (got ${uriBytes.length})`,
    );
  }
  return pdConstr(DATUM_TAGS.RegistryDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(d.factoryPolicy, "RegistryDatum.factoryPolicy")),
    encodeRoleAuth(d.admin),
    encodeOption(d.deployer, encodeRoleAuth),
    pdList(templates.map(encodeApprovedTemplate)),
    pdBytes(uriBytes),
  ]);
}

export function decodeRegistryDatum(pd: PlutusData): RegistryDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.RegistryDatum, 7);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "RegistryDatum");
  const templates = assertBoundedList(
    expectList(fields[5]!),
    1,
    MAX_TEMPLATES,
    "RegistryDatum.approvedTemplates",
  );
  if (fields[6]!.kind !== "bytes") throw new Error("Expected bytes for metadataUri");
  if (fields[6]!.value.length > MAX_METADATA_URI_BYTES) {
    throw new Error(
      `RegistryDatum.metadataUri exceeds ${MAX_METADATA_URI_BYTES} bytes (got ${fields[6]!.value.length})`,
    );
  }
  return {
    magic,
    wireVersion,
    factoryPolicy: expectBytesHex(fields[2]!, 28),
    admin: decodeRoleAuth(fields[3]!),
    deployer: decodeOption(fields[4]!, decodeRoleAuth),
    approvedTemplates: templates.map(decodeApprovedTemplate),
    metadataUri: bytesToUtf8(fields[6]!.value),
  };
}

export function encodePositionSlotDatum(d: PositionSlotDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "PositionSlotDatum");
  return pdConstr(DATUM_TAGS.PositionSlotDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(d.vaultId, "PositionSlotDatum.vaultId")),
    pdBytes(assertHex32(d.slotId, "PositionSlotDatum.slotId")),
    pdBytes(assertHex28(d.adapterHash, "PositionSlotDatum.adapterHash")),
    d.adapterState,
  ]);
}

export function decodePositionSlotDatum(pd: PlutusData): PositionSlotDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.PositionSlotDatum, 6);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "PositionSlotDatum");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    slotId: expectBytesHex(fields[3]!, 32),
    adapterHash: expectBytesHex(fields[4]!, 28),
    adapterState: fields[5]!,
  };
}

export function encodeRequestEscrowDatum(d: RequestEscrowDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "RequestEscrowDatum");
  return pdConstr(DATUM_TAGS.RequestEscrowDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdInt(assertUInt(d.pairOutputIndex, "RequestEscrowDatum.pairOutputIndex")),
    encodeRecoveryHeader(d.recovery),
  ]);
}

export function decodeRequestEscrowDatum(pd: PlutusData): RequestEscrowDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.RequestEscrowDatum, 4);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "RequestEscrowDatum");
  return {
    magic,
    wireVersion,
    pairOutputIndex: expectUInt(fields[2]!),
    recovery: decodeRecoveryHeader(fields[3]!),
  };
}

export function encodeClaimEscrowDatum(d: ClaimEscrowDatum): PlutusData {
  assertCvsHeader(d.magic, d.wireVersion, "ClaimEscrowDatum");
  return pdConstr(DATUM_TAGS.ClaimEscrowDatum, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdInt(assertUInt(d.claimOutputIndex, "ClaimEscrowDatum.claimOutputIndex")),
    encodeOutputReference(d.requestRef),
  ]);
}

export function decodeClaimEscrowDatum(pd: PlutusData): ClaimEscrowDatum {
  const { fields } = expectConstr(pd, DATUM_TAGS.ClaimEscrowDatum, 4);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "ClaimEscrowDatum");
  return {
    magic,
    wireVersion,
    claimOutputIndex: expectUInt(fields[2]!),
    requestRef: decodeOutputReference(fields[3]!),
  };
}

// ----------------------------------------------------------------------------
// Valuation v1 Envelope
// ----------------------------------------------------------------------------

export function encodeValidityWindow(w: ValidityWindow): PlutusData {
  const validFrom = assertPosixMs(w.validFrom, "ValidityWindow.validFrom");
  const validTo = assertPosixMs(w.validTo, "ValidityWindow.validTo");
  if (validFrom >= validTo) {
    throw new Error(
      `ValidityWindow must satisfy validFrom < validTo (${validFrom.toString()} >= ${validTo.toString()})`,
    );
  }
  return pdConstr(0, [pdInt(validFrom), pdInt(validTo)]);
}

export function decodeValidityWindow(pd: PlutusData): ValidityWindow {
  const { fields } = expectConstr(pd, 0, 2);
  const validFrom = assertPosixMs(expectInt(fields[0]!), "ValidityWindow.validFrom");
  const validTo = assertPosixMs(expectInt(fields[1]!), "ValidityWindow.validTo");
  if (validFrom >= validTo) {
    throw new Error(
      `ValidityWindow must satisfy validFrom < validTo (${validFrom.toString()} >= ${validTo.toString()})`,
    );
  }
  return { validFrom, validTo };
}

export function encodeNavBasis(b: NavBasis): PlutusData {
  switch (b.kind) {
    case "OnChainSnapshot":
      return pdConstr(0, [encodeOutputReference(b.stateRef)]);
    case "StrategyNonceExternal":
      return pdConstr(1, [pdInt(assertUQty(b.strategyNonce, "NavBasis.strategyNonce"))]);
    case "EpochAttested":
      return pdConstr(2, [
        pdInt(assertUQty(b.epochId, "NavBasis.epochId")),
        pdInt(assertUQty(b.sealedSeq, "NavBasis.sealedSeq")),
        pdInt(assertUQty(b.strategyNonce, "NavBasis.strategyNonce")),
      ]);
  }
}

export function decodeNavBasis(pd: PlutusData): NavBasis {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 1) {
    return { kind: "OnChainSnapshot", stateRef: decodeOutputReference(fields[0]!) };
  }
  if (tag === 1 && fields.length === 1) {
    return {
      kind: "StrategyNonceExternal",
      strategyNonce: assertUQty(expectInt(fields[0]!), "NavBasis.strategyNonce"),
    };
  }
  if (tag === 2 && fields.length === 3) {
    return {
      kind: "EpochAttested",
      epochId: assertUQty(expectInt(fields[0]!), "NavBasis.epochId"),
      sealedSeq: assertUQty(expectInt(fields[1]!), "NavBasis.sealedSeq"),
      strategyNonce: assertUQty(expectInt(fields[2]!), "NavBasis.strategyNonce"),
    };
  }
  throw new Error(`Invalid NavBasis tag=${tag}`);
}

export function encodePriceAssertion(a: PriceAssertion): PlutusData {
  switch (a.kind) {
    case "ConvertToShares":
      return pdConstr(0, [
        pdInt(assertUQty(a.assetsIn, "PriceAssertion.assetsIn")),
        pdInt(assertUQty(a.sharesOut, "PriceAssertion.sharesOut")),
      ]);
    case "ConvertToAssets":
      return pdConstr(1, [
        pdInt(assertUQty(a.sharesIn, "PriceAssertion.sharesIn")),
        pdInt(assertUQty(a.assetsOut, "PriceAssertion.assetsOut")),
      ]);
    case "PreviewDeposit":
      return pdConstr(2, [
        pdInt(assertUQty(a.grossIn, "PriceAssertion.grossIn")),
        pdInt(assertUQty(a.sharesOut, "PriceAssertion.sharesOut")),
      ]);
    case "PreviewMint":
      return pdConstr(3, [
        pdInt(assertUQty(a.sharesOut, "PriceAssertion.sharesOut")),
        pdInt(assertUQty(a.grossIn, "PriceAssertion.grossIn")),
      ]);
    case "PreviewWithdraw":
      return pdConstr(4, [
        pdInt(assertUQty(a.netOut, "PriceAssertion.netOut")),
        pdInt(assertUQty(a.sharesIn, "PriceAssertion.sharesIn")),
      ]);
    case "PreviewRedeem":
      return pdConstr(5, [
        pdInt(assertUQty(a.sharesIn, "PriceAssertion.sharesIn")),
        pdInt(assertUQty(a.netOut, "PriceAssertion.netOut")),
      ]);
  }
}

export function decodePriceAssertion(pd: PlutusData): PriceAssertion {
  const { tag, fields } = expectConstr(pd, undefined, 2);
  const a = assertUQty(expectInt(fields[0]!), "PriceAssertion.arg0");
  const b = assertUQty(expectInt(fields[1]!), "PriceAssertion.arg1");
  if (tag === 0) return { kind: "ConvertToShares", assetsIn: a, sharesOut: b };
  if (tag === 1) return { kind: "ConvertToAssets", sharesIn: a, assetsOut: b };
  if (tag === 2) return { kind: "PreviewDeposit", grossIn: a, sharesOut: b };
  if (tag === 3) return { kind: "PreviewMint", sharesOut: a, grossIn: b };
  if (tag === 4) return { kind: "PreviewWithdraw", netOut: a, sharesIn: b };
  if (tag === 5) return { kind: "PreviewRedeem", sharesIn: a, netOut: b };
  throw new Error(`Invalid PriceAssertion tag=${tag}`);
}

export function encodeValuationClaim(c: ValuationClaim): PlutusData {
  if (c.kind === "AssetPrice") {
    const assertions = assertBoundedList(
      c.assertions,
      1,
      MAX_PRICE_ASSERTIONS,
      "AssetPrice.assertions",
    );
    return pdConstr(0, [
      encodeAsset(c.marketId),
      encodeAsset(c.subjectAsset),
      encodeAsset(c.denomAsset),
      encodeValidityWindow(c.validity),
      pdList(assertions.map(encodePriceAssertion)),
    ]);
  }
  const grossAssets = assertUQty(c.grossAssets, "PortfolioNAV.grossAssets");
  const totalLiabilities = assertUQty(c.totalLiabilities, "PortfolioNAV.totalLiabilities");
  const netEquity = assertSQty(c.netEquity, "PortfolioNAV.netEquity");
  if (netEquity !== grossAssets - totalLiabilities) {
    throw new Error(
      `PortfolioNAV.netEquity (${netEquity.toString()}) !== grossAssets - totalLiabilities (${(grossAssets - totalLiabilities).toString()})`,
    );
  }
  return pdConstr(1, [
    pdBytes(assertHex28(c.vaultId, "PortfolioNAV.vaultId")),
    encodeAsset(c.denomAsset),
    encodeNavBasis(c.basis),
    encodeValidityWindow(c.validity),
    pdInt(grossAssets),
    pdInt(totalLiabilities),
    pdInt(netEquity),
  ]);
}

export function decodeValuationClaim(pd: PlutusData): ValuationClaim {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 5) {
    const assertions = assertBoundedList(
      expectList(fields[4]!),
      1,
      MAX_PRICE_ASSERTIONS,
      "AssetPrice.assertions",
    );
    return {
      kind: "AssetPrice",
      marketId: decodeAsset(fields[0]!),
      subjectAsset: decodeAsset(fields[1]!),
      denomAsset: decodeAsset(fields[2]!),
      validity: decodeValidityWindow(fields[3]!),
      assertions: assertions.map(decodePriceAssertion),
    };
  }
  if (tag === 1 && fields.length === 7) {
    const grossAssets = assertUQty(expectInt(fields[4]!), "PortfolioNAV.grossAssets");
    const totalLiabilities = assertUQty(expectInt(fields[5]!), "PortfolioNAV.totalLiabilities");
    const netEquity = assertSQty(expectInt(fields[6]!), "PortfolioNAV.netEquity");
    if (netEquity !== grossAssets - totalLiabilities) {
      throw new Error(
        `PortfolioNAV.netEquity (${netEquity.toString()}) !== grossAssets - totalLiabilities (${(grossAssets - totalLiabilities).toString()})`,
      );
    }
    return {
      kind: "PortfolioNAV",
      vaultId: expectBytesHex(fields[0]!, 28),
      denomAsset: decodeAsset(fields[1]!),
      basis: decodeNavBasis(fields[2]!),
      validity: decodeValidityWindow(fields[3]!),
      grossAssets,
      totalLiabilities,
      netEquity,
    };
  }
  throw new Error(`Invalid ValuationClaim tag=${tag}`);
}

export function encodeValuationEnvelope(e: ValuationEnvelope): PlutusData {
  assertCvsHeader(e.magic, e.wireVersion, "ValuationEnvelope");
  const claims = assertBoundedList(e.claims, 1, MAX_VALUATION_CLAIMS, "ValuationEnvelope.claims");
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdList(claims.map(encodeValuationClaim)),
    e.evidence,
  ]);
}

export function decodeValuationEnvelope(pd: PlutusData): ValuationEnvelope {
  const { fields } = expectConstr(pd, 0, 4);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "ValuationEnvelope");
  const claims = assertBoundedList(
    expectList(fields[2]!),
    1,
    MAX_VALUATION_CLAIMS,
    "ValuationEnvelope.claims",
  );
  return {
    magic,
    wireVersion,
    claims: claims.map(decodeValuationClaim),
    evidence: fields[3]!,
  };
}

// ----------------------------------------------------------------------------
// CIP-68 (100) Reference NFT Metadata Datum (CVS-ECOSYSTEM §3.1)
// ----------------------------------------------------------------------------

function assertStrictLowerHex28(val: string, label: string): Hash28 {
  if (!LOWER_HEX_28_RE.test(val)) {
    throw new Error(`${label} must be 56 lowercase hex chars (28 bytes)`);
  }
  return val;
}

function assertStrictLowerAssetNameHex(val: string, label: string): HexString {
  if (!LOWER_HEX_EVEN_ASSET_NAME_RE.test(val)) {
    throw new Error(`${label} must be even-length 0..64 lowercase hex chars (0..32 bytes)`);
  }
  return val;
}

export interface Cip68VaultMetadata {
  readonly name: string;
  readonly ticker: string;
  readonly decimals: number;
  readonly description: string;
  readonly logo: string;
  readonly image?: string;
  readonly url?: string;
  readonly vaultId: Hash28;
  readonly underlying: Asset;
  readonly factoryPolicy: Hash28 | null;
  readonly extra?: PlutusData;
  readonly extraEntries?: readonly (readonly [string, PlutusData])[];
  /** Lossless non-UTF-8 binary extension keys (permitted by `cip68.ak`). */
  readonly extraRawEntries?: readonly (readonly [Uint8Array, PlutusData])[];
}

export function encodeCip68MetadataDatum(meta: Cip68VaultMetadata): PlutusData {
  if (!Number.isInteger(meta.decimals) || meta.decimals < 0 || meta.decimals > MAX_CIP68_DECIMALS) {
    throw new Error(`CIP-68 decimals must be 0..${MAX_CIP68_DECIMALS}`);
  }
  if (meta.image !== undefined && meta.image !== meta.logo) {
    throw new Error("CIP-68 optional `image` key MUST match `logo`");
  }
  const vaultId = assertStrictLowerHex28(meta.vaultId, "CIP-68 vault_id");
  let uPolHex: string;
  let uNameHex: string;
  if (meta.underlying.kind === "Ada") {
    uPolHex = "";
    uNameHex = "";
  } else {
    uPolHex = assertStrictLowerHex28(meta.underlying.policy, "CIP-68 underlying_policy");
    uNameHex = assertStrictLowerAssetNameHex(meta.underlying.name, "CIP-68 underlying_name");
  }
  const facHex =
    meta.factoryPolicy === null
      ? ""
      : assertStrictLowerHex28(meta.factoryPolicy, "CIP-68 factory_policy");

  const entries: [PlutusData, PlutusData][] = [
    [pdBytes(utf8ToBytes("name")), pdBytes(utf8ToBytes(meta.name))],
    [pdBytes(utf8ToBytes("ticker")), pdBytes(utf8ToBytes(meta.ticker))],
    [pdBytes(utf8ToBytes("decimals")), pdInt(meta.decimals)],
    [pdBytes(utf8ToBytes("description")), pdBytes(utf8ToBytes(meta.description))],
    [pdBytes(utf8ToBytes("logo")), pdBytes(utf8ToBytes(meta.logo))],
  ];
  if (meta.image !== undefined) {
    entries.push([pdBytes(utf8ToBytes("image")), pdBytes(utf8ToBytes(meta.image))]);
  }
  if (meta.url !== undefined) {
    entries.push([pdBytes(utf8ToBytes("url")), pdBytes(utf8ToBytes(meta.url))]);
  }
  // All 5 immutable CVS-3 identity keys (lowercase hex UTF-8 strings matching cip68.ak!)
  entries.push(
    [pdBytes(utf8ToBytes("cvs_standard")), pdBytes(utf8ToBytes("CVS-3"))],
    [pdBytes(utf8ToBytes("vault_id")), pdBytes(utf8ToBytes(vaultId))],
    [pdBytes(utf8ToBytes("underlying_policy")), pdBytes(utf8ToBytes(uPolHex))],
    [pdBytes(utf8ToBytes("underlying_name")), pdBytes(utf8ToBytes(uNameHex))],
    [pdBytes(utf8ToBytes("factory_policy")), pdBytes(utf8ToBytes(facHex))],
  );
  const seenExtraHex = new Set<string>();
  if (meta.extraEntries !== undefined) {
    for (const [k, v] of meta.extraEntries) {
      if (CIP68_KNOWN_KEYS.has(k)) {
        throw new Error(`CIP-68 extraEntries cannot collide with reserved key: ${k}`);
      }
      const keyBytes = utf8ToBytes(k);
      const keyHex = bytesToHex(keyBytes);
      if (seenExtraHex.has(keyHex)) {
        throw new Error(`Duplicate key in CIP-68 extraEntries: ${k}`);
      }
      seenExtraHex.add(keyHex);
      entries.push([pdBytes(keyBytes), v]);
    }
  }
  if (meta.extraRawEntries !== undefined) {
    for (const [kBytes, v] of meta.extraRawEntries) {
      const keyHex = bytesToHex(kBytes);
      const reserved = CIP68_KNOWN_KEY_HEX_TO_NAME.get(keyHex);
      if (reserved !== undefined) {
        throw new Error(`CIP-68 extraRawEntries cannot collide with reserved key: ${reserved}`);
      }
      if (seenExtraHex.has(keyHex)) {
        throw new Error(`Duplicate or colliding key in CIP-68 extraRawEntries: 0x${keyHex}`);
      }
      seenExtraHex.add(keyHex);
      entries.push([pdBytes(kBytes.slice()), v]);
    }
  }
  return pdConstr(0, [pdMap(entries), pdInt(1), meta.extra ?? pdConstr(0, [])]);
}

export function decodeCip68MetadataDatum(pd: PlutusData): Cip68VaultMetadata {
  const { fields } = expectConstr(pd, 0, 3);
  if (fields[0]!.kind !== "map") throw new Error("Expected map in CIP-68 datum");
  if (expectInt(fields[1]!) !== 1n) throw new Error("CIP-68 version must equal 1");

  const map = new Map<string, PlutusData>();
  const seenRawHex = new Set<string>();
  const extraEntries: [string, PlutusData][] = [];
  const extraRawEntries: [Uint8Array, PlutusData][] = [];
  for (const [k, v] of fields[0]!.entries) {
    if (k.kind !== "bytes") throw new Error("CIP-68 map keys must be ByteArray");
    const keyHex = bytesToHex(k.value);
    if (seenRawHex.has(keyHex)) {
      throw new Error(`Duplicate CIP-68 metadata key: 0x${keyHex}`);
    }
    seenRawHex.add(keyHex);
    const knownName = CIP68_KNOWN_KEY_HEX_TO_NAME.get(keyHex);
    if (knownName !== undefined) {
      map.set(knownName, v);
    } else {
      let decodedUtf8: string | null = null;
      try {
        decodedUtf8 = bytesToUtf8(k.value);
      } catch {
        decodedUtf8 = null;
      }
      if (decodedUtf8 !== null) {
        extraEntries.push([decodedUtf8, v]);
      } else {
        extraRawEntries.push([k.value.slice(), v]);
      }
    }
  }

  const reqStr = (k: string): string => {
    const v = map.get(k);
    if (!v || v.kind !== "bytes") throw new Error(`Missing or non-bytes CIP-68 key: ${k}`);
    return bytesToUtf8(v.value);
  };
  const decPd = map.get("decimals");
  if (!decPd || decPd.kind !== "int") throw new Error("Missing or non-int CIP-68 decimals");
  if (decPd.value < 0n || decPd.value > BigInt(MAX_CIP68_DECIMALS)) {
    throw new Error(`Invalid CIP-68 decimals: ${decPd.value.toString()}`);
  }
  const decimals = Number(decPd.value);
  if (reqStr("cvs_standard") !== "CVS-3") {
    throw new Error("Invalid CIP-68 cvs_standard (expected CVS-3)");
  }
  const logo = reqStr("logo");
  const imagePd = map.get("image");
  let image: string | undefined;
  if (imagePd !== undefined) {
    if (imagePd.kind !== "bytes") throw new Error("CIP-68 image must be bytes");
    image = bytesToUtf8(imagePd.value);
    if (image !== logo) throw new Error("CIP-68 image must match logo");
  }
  const urlPd = map.get("url");
  let url: string | undefined;
  if (urlPd !== undefined) {
    if (urlPd.kind !== "bytes") throw new Error("CIP-68 url must be bytes");
    url = bytesToUtf8(urlPd.value);
  }
  const vaultId = assertStrictLowerHex28(reqStr("vault_id"), "CIP-68 vault_id");
  const uPol = reqStr("underlying_policy");
  const uName = reqStr("underlying_name");
  let underlying: Asset;
  if (uPol === "" && uName === "") {
    underlying = { kind: "Ada" };
  } else {
    underlying = {
      kind: "NativeAsset",
      policy: assertStrictLowerHex28(uPol, "CIP-68 underlying_policy"),
      name: assertStrictLowerAssetNameHex(uName, "CIP-68 underlying_name"),
    };
  }
  const facStr = reqStr("factory_policy");
  const factoryPolicy =
    facStr === "" ? null : assertStrictLowerHex28(facStr, "CIP-68 factory_policy");

  const result: {
    name: string;
    ticker: string;
    decimals: number;
    description: string;
    logo: string;
    image?: string;
    url?: string;
    vaultId: Hash28;
    underlying: Asset;
    factoryPolicy: Hash28 | null;
    extra: PlutusData;
    extraEntries?: readonly (readonly [string, PlutusData])[];
    extraRawEntries?: readonly (readonly [Uint8Array, PlutusData])[];
  } = {
    name: reqStr("name"),
    ticker: reqStr("ticker"),
    decimals,
    description: reqStr("description"),
    logo,
    vaultId,
    underlying,
    factoryPolicy,
    extra: fields[2]!,
  };
  if (image !== undefined) result.image = image;
  if (url !== undefined) result.url = url;
  if (extraEntries.length > 0) result.extraEntries = extraEntries;
  if (extraRawEntries.length > 0) result.extraRawEntries = extraRawEntries;
  return result;
}

// Convenience CBOR roundtrip helpers for datums
export function encodeDatumCbor(pd: PlutusData, options?: CborEncodeOptions): Uint8Array {
  return encodePlutusData(pd, options);
}

export function decodeDatumCbor<T>(
  bytes: Uint8Array,
  decoder: (pd: PlutusData) => T,
  options?: CborDecodeOptions,
): T {
  return decoder(decodePlutusData(bytes, options));
}

export function defaultHeader(): { readonly magic: string; readonly wireVersion: number } {
  return { magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION };
}
