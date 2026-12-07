// Concrete Blaze (`@blaze-cardano/sdk`) `TxAdapter` Implementation (CVS-ECOSYSTEM §5.2).
// Uses structural TypeScript interfaces matching real `@blaze-cardano/sdk` (`Blaze`, `TxBuilder`,
// `Provider`, `Core`) so `@cvs/tx` compiles with zero forced WASM/Node dependencies while plugging
// directly into live Blaze + Ogmios / Maestro / Blockfrost / Kupmios instances.
// STRICT: Zero Node globals, zero WASM.

import {
  bytesToHex,
  decodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  type Address,
  type Credential,
  type Hash28,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import {
  canonicalizePlanInputs,
  type EvaluatedTx,
  type ExUnits,
  type PlannedCertificate,
  type ProtocolParameters,
  type SignedTx,
  type TxAdapter,
  type TxPlan,
  type Utxo,
  type Value,
} from "./adapter.ts";
import {
  decodeCardanoAddressHex,
  decodeConwayTransaction,
  type ConwayRedeemerTag,
} from "./conway-cbor.ts";

// ----------------------------------------------------------------------------
// Cardano Network & Slot Conversion Helpers (Pure, Zero-Dep)
// ----------------------------------------------------------------------------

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

function assertNetworkIdRuntime(networkId: CardanoNetworkId): void {
  if ((networkId as number) !== 0 && (networkId as number) !== 1) {
    throw new Error(`Invalid Cardano networkId: ${String(networkId)} (expected 0 or 1)`);
  }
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
    const header = ((payIsScript ? 0b0111 : 0b0110) << 4) | networkId;
    const out = new Uint8Array(29);
    out[0] = header;
    out.set(payBytes, 1);
    return bytesToHex(out);
  }

  const stakeIsScript = addr.stakeCredential.credential.type === "Script";
  const stakeBytes = hexToBytes(addr.stakeCredential.credential.hash);
  if (stakeBytes.length !== 28) {
    throw new Error(`Invalid stake credential hash length: ${stakeBytes.length}`);
  }

  let addrType = 0;
  if (!payIsScript && !stakeIsScript) addrType = 0b0000;
  else if (payIsScript && !stakeIsScript) addrType = 0b0001;
  else if (!payIsScript && stakeIsScript) addrType = 0b0010;
  else addrType = 0b0011;

  const out = new Uint8Array(57);
  out[0] = (addrType << 4) | networkId;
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
// Structural Interfaces Matching `@blaze-cardano/sdk` & `@blaze-cardano/core`
// ----------------------------------------------------------------------------

export interface BlazeRedeemerLike {
  tag(): number | string;
  index(): bigint | number;
  exUnits(): { mem(): bigint | number; steps(): bigint | number };
}

export interface BlazeRedeemersLike {
  values(): Iterable<BlazeRedeemerLike>;
}

export interface BlazeTransactionLike {
  toCbor(): HexString;
  getId?(): HexString;
  body?(): {
    toCbor?(): HexString;
    fee?(): bigint;
  };
  witnessSet?(): {
    vkeys?(): {
      values(): Iterable<{ vkey(): HexString; signature(): HexString }>;
    };
    redeemers?(): BlazeRedeemersLike;
  };
}

export interface BlazeTxBuilderLike {
  addInput(utxo: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  addReferenceInput(utxo: unknown): BlazeTxBuilderLike;
  payAssets(address: unknown, value: unknown): BlazeTxBuilderLike;
  lockAssets(address: unknown, value: unknown, datum: unknown): BlazeTxBuilderLike;
  addMint(policy: unknown, assets: ReadonlyMap<unknown, bigint>, redeemer?: unknown): BlazeTxBuilderLike;
  addWithdrawal(rewardAccount: unknown, amount: bigint, redeemer?: unknown): BlazeTxBuilderLike;
  addRequiredSigner(vkh: unknown): BlazeTxBuilderLike;
  provideScript?(script: unknown): BlazeTxBuilderLike;
  provideCollateral?(utxos: readonly unknown[]): BlazeTxBuilderLike;
  addRegisterStake?(credential: unknown): BlazeTxBuilderLike;
  addDeregisterStake?(credential: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  addDelegation?(delegator: unknown, poolId: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  addDelegateVote?(delegator: unknown, drep: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  addCertificate?(cert: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  setValidFrom?(slot: unknown): BlazeTxBuilderLike;
  setValidUntil?(slot: unknown): BlazeTxBuilderLike;
  setMetadata?(metadata: unknown): BlazeTxBuilderLike;
  complete(): Promise<BlazeTransactionLike>;
}

export interface BlazeProviderLike {
  getParameters(): Promise<{
    readonly minFeeCoefficient?: number | bigint;
    readonly minFeeConstant?: number | bigint;
    readonly maxTxSize?: number;
    readonly collateralPercentage?: number;
    readonly coinsPerUtxoByte?: number | bigint;
  }>;
  getUnspentOutputs?(address: unknown): Promise<readonly unknown[]>;
  resolveUnspentOutputs?(inputs: readonly unknown[]): Promise<readonly unknown[]>;
  evaluateTransaction?(
    tx: BlazeTransactionLike,
    additionalUtxos?: readonly unknown[],
  ): Promise<BlazeRedeemersLike | Readonly<Record<string, ExUnits>>>;
}

export interface BlazeInstanceLike {
  readonly provider: BlazeProviderLike;
  newTransaction(): BlazeTxBuilderLike;
  signTransaction(tx: BlazeTransactionLike): Promise<BlazeTransactionLike>;
  submitTransaction(tx: BlazeTransactionLike): Promise<HexString>;
}

/**
 * Bridge from pure `@cvs/tx` values to `@blaze-cardano/core` objects.
 * Pass `createBlazeCoreBridge(Core)` when running with `@blaze-cardano/sdk`,
 * or provide a custom bridge in unit tests / custom serialization layers.
 */
export interface BlazeCoreBridge {
  addressFromHex(addressHex: HexString): unknown;
  rewardAccountFromHex(rewardHex: HexString): unknown;
  plutusDataFromCbor(cborHex: HexString): unknown;
  policyIdFromHex(policyHex: Hash28): unknown;
  assetNameFromHex(assetNameHex: HexString): unknown;
  keyHashFromHex(vkhHex: Hash28): unknown;
  makeValue(value: Value): unknown;
  makeTxInput(ref: OutputReference): unknown;
  makeTxUnspentOutput(utxo: Utxo, networkId: CardanoNetworkId): unknown;
  fromBlazeUnspentOutput?(blazeUtxo: unknown): Utxo;
  slotFromBigInt?(slot: bigint): unknown;
  credentialFromCvs?(cred: Credential): unknown;
  poolIdFromHex?(poolId: Hash28): unknown;
  drepFromString?(drep: string): unknown;
  plutusV3ScriptFromHex?(cborHex: HexString): unknown;
  makeCertificate?(cert: PlannedCertificate): unknown;
  makeMetadata?(aux: Readonly<Record<number, unknown>>): unknown;
}

/**
 * Structural subset of `@blaze-cardano/core` accepted by `createBlazeCoreBridge`.
 */
export interface BlazeCoreModuleLike {
  readonly Address: {
    fromBytes(hex: HexString): unknown;
  };
  readonly RewardAccount: (hex: HexString) => unknown;
  readonly PlutusData: {
    fromCbor(hex: HexString): unknown;
  };
  readonly PolicyId: (hex: Hash28) => unknown;
  readonly AssetName: (hex: HexString) => unknown;
  readonly AssetId?: (hex: HexString) => unknown;
  readonly Ed25519KeyHashHex: (hex: Hash28) => unknown;
  readonly TransactionId: (hex: HexString) => unknown;
  readonly Slot?: (slot: number) => unknown;
  readonly PoolId?: (hex: Hash28) => unknown;
  readonly Value: new (coin: bigint, multiasset?: Map<unknown, bigint>) => unknown;
  readonly TransactionInput: new (txId: unknown, index: bigint) => unknown;
  readonly TransactionOutput: new (address: unknown, amount: unknown) => {
    setDatum?(datum: unknown): void;
    address?(): unknown;
    amount?(): unknown;
  };
  readonly TransactionUnspentOutput: new (input: unknown, output: unknown) => unknown;
  readonly Datum?: {
    newInlineData(data: unknown): unknown;
  };
  readonly Credential?: {
    fromCore(core: { readonly hash: Hash28; readonly type: 0 | 1 }): unknown;
  };
  readonly PlutusV3Script?: new (cborHex: HexString) => unknown;
  readonly Script?: {
    newPlutusV3Script(script: unknown): unknown;
  };
  readonly Metadata?: {
    fromCore?(map: Map<bigint, unknown>): unknown;
  };
  readonly DRep?: {
    fromCore?(core: unknown): unknown;
  };
}

interface BlazeUnspentOutputLike {
  input(): {
    transactionId(): HexString;
    index(): bigint | number;
  };
  output(): {
    address(): { toBytes(): HexString };
    amount(): {
      coin(): bigint;
      multiasset?(): ReadonlyMap<unknown, bigint> | undefined;
    };
    datum?(): {
      asInlineData?(): { toCbor(): HexString } | undefined;
    } | undefined;
    scriptRef?(): { hash(): HexString } | undefined;
  };
}

/**
 * Create a production `BlazeCoreBridge` from `@blaze-cardano/core` (`import * as Core from "@blaze-cardano/core"`).
 */
export function createBlazeCoreBridge(Core: BlazeCoreModuleLike): BlazeCoreBridge {
  const toAssetId = (policy: Hash28, nameHex: HexString): unknown => {
    const combined = `${policy.toLowerCase()}${nameHex.toLowerCase()}`;
    return Core.AssetId ? Core.AssetId(combined) : combined;
  };

  const makeValue = (value: Value): unknown => {
    const entries = Object.entries(value.assets).filter(([, q]) => q !== 0n);
    if (entries.length === 0) {
      return new Core.Value(value.lovelace);
    }
    const multiasset = new Map<unknown, bigint>();
    for (const [k, qty] of entries) {
      const dot = k.indexOf(".");
      if (dot < 0) throw new Error(`Invalid asset key in Value: ${k}`);
      const policy = k.slice(0, dot);
      const nameHex = k.slice(dot + 1);
      multiasset.set(toAssetId(policy, nameHex), qty);
    }
    return new Core.Value(value.lovelace, multiasset);
  };

  const makeTxInput = (ref: OutputReference): unknown =>
    new Core.TransactionInput(Core.TransactionId(ref.transactionId), BigInt(ref.outputIndex));

  return {
    addressFromHex: (hex) => Core.Address.fromBytes(hex),
    rewardAccountFromHex: (hex) => Core.RewardAccount(hex),
    plutusDataFromCbor: (cborHex) => Core.PlutusData.fromCbor(cborHex),
    policyIdFromHex: (policyHex) => Core.PolicyId(policyHex),
    assetNameFromHex: (assetNameHex) => Core.AssetName(assetNameHex),
    keyHashFromHex: (vkhHex) => Core.Ed25519KeyHashHex(vkhHex),
    makeValue,
    makeTxInput,
    slotFromBigInt: (slot) => {
      if (slot < 0n || slot > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Cardano slot out of JS safe integer range: ${slot}`);
      }
      const num = Number(slot);
      return Core.Slot ? Core.Slot(num) : num;
    },
    credentialFromCvs: (cred) => {
      if (!Core.Credential) {
        throw new Error("Blaze Core.Credential is unavailable in provided Core module");
      }
      return Core.Credential.fromCore({
        hash: cred.hash,
        type: cred.type === "VerificationKey" ? 0 : 1,
      });
    },
    poolIdFromHex: (poolId) => (Core.PoolId ? Core.PoolId(poolId) : poolId),
    drepFromString: (drep) => {
      if (!Core.DRep?.fromCore) return drep;
      if (drep === "always_abstain") return Core.DRep.fromCore({ __typename: "AlwaysAbstain" });
      if (drep === "always_no_confidence") {
        return Core.DRep.fromCore({ __typename: "AlwaysNoConfidence" });
      }
      if (drep.startsWith("key:")) {
        return Core.DRep.fromCore({ hash: drep.slice(4), type: 0 });
      }
      if (drep.startsWith("script:")) {
        return Core.DRep.fromCore({ hash: drep.slice(7), type: 1 });
      }
      throw new Error(`Unsupported DRep string: ${drep}`);
    },
    plutusV3ScriptFromHex: (cborHex) => {
      if (!Core.PlutusV3Script) {
        throw new Error("Blaze Core.PlutusV3Script is unavailable in provided Core module");
      }
      const scriptObj = new Core.PlutusV3Script(cborHex);
      return Core.Script ? Core.Script.newPlutusV3Script(scriptObj) : scriptObj;
    },
    makeTxUnspentOutput: (utxo, networkId) => {
      const addr = Core.Address.fromBytes(encodeCardanoAddressHex(networkId, utxo.address));
      const out = new Core.TransactionOutput(addr, makeValue(utxo.value));
      if (utxo.datum !== null) {
        if (!Core.Datum || !out.setDatum) {
          throw new Error("Blaze Core.Datum.newInlineData / TransactionOutput.setDatum unavailable");
        }
        out.setDatum(Core.Datum.newInlineData(Core.PlutusData.fromCbor(encodePlutusDataHex(utxo.datum))));
      }
      return new Core.TransactionUnspentOutput(makeTxInput(utxo.ref), out);
    },
    fromBlazeUnspentOutput: (raw): Utxo => {
      const u = raw as BlazeUnspentOutputLike;
      const inp = u.input();
      const out = u.output();
      const addrHex = out.address().toBytes();
      const { address } = decodeCardanoAddressHex(addrHex);
      const amt = out.amount();
      const assets: Record<string, bigint> = {};
      const ma = amt.multiasset?.();
      if (ma) {
        for (const [assetId, qty] of ma.entries()) {
          if (qty === 0n) continue;
          const idHex = String(assetId).toLowerCase();
          if (idHex.length < 56) {
            throw new Error(`Invalid Blaze AssetId hex: ${idHex}`);
          }
          const policy = idHex.slice(0, 56);
          const nameHex = idHex.slice(56);
          assets[`${policy}.${nameHex}`] = qty;
        }
      }
      const inlineCbor = out.datum?.()?.asInlineData?.()?.toCbor();
      const datum = inlineCbor ? decodePlutusData(hexToBytes(inlineCbor)) : null;
      const refScriptHash = out.scriptRef?.()?.hash().toLowerCase() ?? null;
      return {
        ref: {
          transactionId: String(inp.transactionId()).toLowerCase(),
          outputIndex: Number(inp.index()),
        },
        address,
        value: { lovelace: amt.coin(), assets },
        datum,
        referenceScriptHash: refScriptHash,
      };
    },
    makeMetadata: (aux) => {
      if (!Core.Metadata?.fromCore) {
        throw new Error("Blaze Core.Metadata.fromCore is unavailable in provided Core module");
      }
      const map = new Map<bigint, unknown>();
      for (const [k, v] of Object.entries(aux)) {
        map.set(BigInt(k), v);
      }
      return Core.Metadata.fromCore(map);
    },
  };
}

// ----------------------------------------------------------------------------
// Bounded TTL Cache for Pending Built / Signed Transactions
// ----------------------------------------------------------------------------

export class BoundedTtlCache<K, V> {
  private readonly maxSize: number;
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly map = new Map<K, { readonly value: V; readonly expiresAt: number }>();

  constructor(maxSize = 256, ttlMs = 900_000, nowFn: () => number = () => Date.now()) {
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      throw new Error(`Invalid BoundedTtlCache maxSize: ${maxSize}`);
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`Invalid BoundedTtlCache ttlMs: ${ttlMs}`);
    }
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
  }

  private pruneExpired(now: number): void {
    for (const [k, entry] of this.map.entries()) {
      if (entry.expiresAt <= now) {
        this.map.delete(k);
      }
    }
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.nowFn()) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V): void {
    const now = this.nowFn();
    this.pruneExpired(now);
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    while (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: now + this.ttlMs });
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    this.pruneExpired(this.nowFn());
    return this.map.size;
  }
}

// ----------------------------------------------------------------------------
// Redeemer Tag & ExUnits Normalization
// ----------------------------------------------------------------------------

const REDEEMER_TAG_BY_NUMERIC: readonly ConwayRedeemerTag[] = [
  "spend",
  "mint",
  "cert",
  "withdraw",
  "vote",
  "propose",
];

function normalizeRedeemerTag(rawTag: number | string): ConwayRedeemerTag {
  if (typeof rawTag === "number") {
    const tag = REDEEMER_TAG_BY_NUMERIC[rawTag];
    if (!tag) throw new Error(`Unsupported numeric RedeemerTag: ${rawTag}`);
    return tag;
  }
  const lower = rawTag.trim().toLowerCase();
  if (lower === "0" || lower === "spend") return "spend";
  if (lower === "1" || lower === "mint") return "mint";
  if (lower === "2" || lower === "cert" || lower === "certificate") return "cert";
  if (lower === "3" || lower === "withdraw" || lower === "reward") return "withdraw";
  if (lower === "4" || lower === "vote" || lower === "voting") return "vote";
  if (lower === "5" || lower === "propose" || lower === "proposing") return "propose";
  throw new Error(`Unsupported RedeemerTag: ${rawTag}`);
}

function normalizeEvaluatedExUnits(
  raw: BlazeRedeemersLike | Readonly<Record<string, ExUnits>>,
): Readonly<Record<string, ExUnits>> {
  if (typeof (raw as BlazeRedeemersLike).values === "function") {
    const out: Record<string, ExUnits> = {};
    for (const r of (raw as BlazeRedeemersLike).values()) {
      const tag = normalizeRedeemerTag(r.tag());
      const idx = Number(r.index());
      const eu = r.exUnits();
      out[`${tag}:${idx}`] = { mem: BigInt(eu.mem()), steps: BigInt(eu.steps()) };
    }
    return out;
  }
  const out: Record<string, ExUnits> = {};
  for (const [k, v] of Object.entries(raw as Readonly<Record<string, ExUnits>>)) {
    const colon = k.indexOf(":");
    if (colon >= 0) {
      const normTag = normalizeRedeemerTag(k.slice(0, colon));
      const idx = k.slice(colon + 1);
      out[`${normTag}:${idx}`] = { mem: BigInt(v.mem), steps: BigInt(v.steps) };
    } else {
      out[k] = { mem: BigInt(v.mem), steps: BigInt(v.steps) };
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// Concrete `BlazeTxAdapter`
// ----------------------------------------------------------------------------

export interface BlazeTxAdapterOptions {
  readonly blaze: BlazeInstanceLike;
  readonly core: BlazeCoreBridge;
  readonly networkId: CardanoNetworkId;
  readonly slotConfig?: SlotConfig;
  /** Optional pre-resolved reference-script UTxOs (avoids repeated provider lookups) */
  readonly knownReferenceUtxos?: ReadonlyMap<string, Utxo>;
  /** Optional pre-resolved wallet/collateral UTxOs (used when resolving post-complete coin-selected inputs) */
  readonly knownUtxos?: ReadonlyMap<string, Utxo>;
  /** Optional external ExUnits evaluator hook (e.g., direct Ogmios `evaluateTransaction`) */
  readonly evaluateExUnits?: (
    txCborHex: HexString,
    plan: TxPlan,
  ) => Promise<Readonly<Record<string, ExUnits>>>;
  /** Maximum cached built/signed transactions before FIFO eviction (default: 256) */
  readonly maxPendingTxs?: number;
  /** TTL in ms for cached built/signed transactions (default: 900_000 = 15m) */
  readonly pendingTxTtlMs?: number;
  /** Optional clock override for deterministic TTL tests */
  readonly now?: () => number;
}

function outRefKey(ref: OutputReference): string {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
}

/**
 * Production `TxAdapter` backed by `@blaze-cardano/sdk` (`Blaze<Provider, Wallet>`).
 * - Enforces exact slot alignment on validity bounds (0ms Plutus V3 drift)
 * - Parses post-`complete()` CBOR as the authoritative source of truth for `EvaluatedTx`
 * - Resolves every coin-selected input and collateral UTxO (failing closed if unresolved)
 * - Verifies post-`signTransaction()` CBOR body immutability and `is_valid === true`
 */
export class BlazeTxAdapter implements TxAdapter {
  readonly name = "blaze-cardano";
  private readonly blaze: BlazeInstanceLike;
  private readonly core: BlazeCoreBridge;
  private readonly networkId: CardanoNetworkId;
  private readonly slotConfig: SlotConfig;
  private readonly knownReferenceUtxos: ReadonlyMap<string, Utxo>;
  private readonly knownUtxos: ReadonlyMap<string, Utxo>;
  private readonly evaluateExUnitsHook?: (
    txCborHex: HexString,
    plan: TxPlan,
  ) => Promise<Readonly<Record<string, ExUnits>>>;

  private readonly builtTxs: BoundedTtlCache<HexString, BlazeTransactionLike>;
  private readonly signedTxs: BoundedTtlCache<HexString, BlazeTransactionLike>;

  constructor(opts: BlazeTxAdapterOptions) {
    assertNetworkIdRuntime(opts.networkId);
    this.blaze = opts.blaze;
    this.core = opts.core;
    this.networkId = opts.networkId;
    this.slotConfig =
      opts.slotConfig ??
      (opts.networkId === 1 ? CARDANO_SLOT_CONFIGS.mainnet : CARDANO_SLOT_CONFIGS.preprod);
    assertValidSlotConfig(this.slotConfig);
    this.knownReferenceUtxos = opts.knownReferenceUtxos ?? new Map();
    this.knownUtxos = opts.knownUtxos ?? new Map();
    if (opts.evaluateExUnits) {
      this.evaluateExUnitsHook = opts.evaluateExUnits;
    }
    const maxPending = opts.maxPendingTxs ?? 256;
    const ttlMs = opts.pendingTxTtlMs ?? 900_000;
    this.builtTxs = new BoundedTtlCache(maxPending, ttlMs, opts.now);
    this.signedTxs = new BoundedTtlCache(maxPending, ttlMs, opts.now);
  }

  /** Evict a single pending built/signed transaction from the internal cache. */
  evict(txBodyHash: HexString): void {
    this.builtTxs.delete(txBodyHash);
    this.signedTxs.delete(txBodyHash);
  }

  /** Clear all pending built/signed transactions from internal caches. */
  clear(): void {
    this.builtTxs.clear();
    this.signedTxs.clear();
  }

  async getProtocolParameters(): Promise<ProtocolParameters> {
    const p = await this.blaze.provider.getParameters();
    return {
      minFeeA: BigInt(p.minFeeCoefficient ?? 44),
      minFeeB: BigInt(p.minFeeConstant ?? 155_381),
      maxTxSize: p.maxTxSize ?? 16_384,
      collateralPercentage: p.collateralPercentage ?? 150,
      coinsPerUtxoByte: BigInt(p.coinsPerUtxoByte ?? 4_310),
    };
  }

  async getUtxosAt(address: Address): Promise<readonly Utxo[]> {
    if (!this.blaze.provider.getUnspentOutputs || !this.core.fromBlazeUnspentOutput) {
      throw new Error(
        "BlazeTxAdapter.getUtxosAt requires provider.getUnspentOutputs and core.fromBlazeUnspentOutput",
      );
    }
    const addrHex = encodeCardanoAddressHex(this.networkId, address);
    const raw = await this.blaze.provider.getUnspentOutputs(this.core.addressFromHex(addrHex));
    return raw.map((u) => this.core.fromBlazeUnspentOutput!(u));
  }

  private toBlazeDatum(data: PlutusData): unknown {
    return this.core.plutusDataFromCbor(encodePlutusDataHex(data));
  }

  private toAlignedSlot(posixMs: bigint, label: string): bigint {
    const delta = posixMs - this.slotConfig.zeroTimeMs;
    if (delta < 0n) {
      throw new Error(
        `BlazeTxAdapter: ${label} (${posixMs}) precedes slot zeroTimeMs (${this.slotConfig.zeroTimeMs})`,
      );
    }
    if (delta % this.slotConfig.slotLengthMs !== 0n) {
      throw new Error(
        `BlazeTxAdapter: ${label} (${posixMs}) is not aligned to slotLengthMs (${this.slotConfig.slotLengthMs}); use snapValidityRangeToSlots first`,
      );
    }
    return this.slotConfig.zeroSlot + delta / this.slotConfig.slotLengthMs;
  }

  async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
    const { sortedInputs, indexedSpendRedeemers } = canonicalizePlanInputs(plan);
    const spendRedeemerByIndex = new Map<number, PlutusData>();
    for (const entry of indexedSpendRedeemers) {
      spendRedeemerByIndex.set(entry.index, entry.redeemer);
    }

    const tx = this.blaze.newTransaction();

    // 1. Inputs & Spend Redeemers (in canonical Conway #6.258 order)
    for (let i = 0; i < sortedInputs.length; i++) {
      const utxo = sortedInputs[i]!;
      const blazeUtxo = this.core.makeTxUnspentOutput(utxo, this.networkId);
      const redeemer = spendRedeemerByIndex.get(i);
      if (redeemer !== undefined) {
        tx.addInput(blazeUtxo, this.toBlazeDatum(redeemer));
      } else {
        tx.addInput(blazeUtxo);
      }
    }

    // 2. Reference Inputs (check local cache first, batch-resolve remainder from provider)
    const missingRefs: OutputReference[] = [];
    for (const ref of plan.referenceInputs) {
      const cached = this.knownReferenceUtxos.get(outRefKey(ref));
      if (cached) {
        tx.addReferenceInput(this.core.makeTxUnspentOutput(cached, this.networkId));
      } else {
        missingRefs.push(ref);
      }
    }
    if (missingRefs.length > 0) {
      if (!this.blaze.provider.resolveUnspentOutputs) {
        throw new Error(
          `BlazeTxAdapter: ${missingRefs.length} reference input(s) not in knownReferenceUtxos and provider.resolveUnspentOutputs is unavailable`,
        );
      }
      const resolved = await this.blaze.provider.resolveUnspentOutputs(
        missingRefs.map((r) => this.core.makeTxInput(r)),
      );
      if (resolved.length !== missingRefs.length) {
        throw new Error(
          `BlazeTxAdapter: provider.resolveUnspentOutputs returned ${resolved.length} of ${missingRefs.length} reference inputs`,
        );
      }
      for (const refUtxo of resolved) {
        tx.addReferenceInput(refUtxo);
      }
    }

    // 3. Provided Plutus V3 Scripts (if any)
    if (plan.providedScripts && plan.providedScripts.length > 0) {
      if (!tx.provideScript || !this.core.plutusV3ScriptFromHex) {
        throw new Error(
          "BlazeTxAdapter: plan contains providedScripts but tx.provideScript / core.plutusV3ScriptFromHex is unavailable",
        );
      }
      for (const scriptHex of plan.providedScripts) {
        tx.provideScript(this.core.plutusV3ScriptFromHex(scriptHex));
      }
    }

    // 4. Explicit Collateral Inputs (if provided in plan)
    if (plan.collateralInputs.length > 0 && tx.provideCollateral) {
      tx.provideCollateral(
        plan.collateralInputs.map((u) => this.core.makeTxUnspentOutput(u, this.networkId)),
      );
    }

    // 5. Outputs (payAssets for datumless, lockAssets for inline datum)
    for (const out of plan.outputs) {
      const addrHex = encodeCardanoAddressHex(this.networkId, out.address);
      const blazeAddr = this.core.addressFromHex(addrHex);
      const blazeVal = this.core.makeValue(out.value);
      if (out.datum !== null) {
        tx.lockAssets(blazeAddr, blazeVal, this.toBlazeDatum(out.datum));
      } else {
        tx.payAssets(blazeAddr, blazeVal);
      }
    }

    // 6. Mints & Mint Redeemers
    for (const m of plan.mints) {
      const policy = this.core.policyIdFromHex(m.policy);
      const assetMap = new Map<unknown, bigint>();
      for (const [nameHex, qty] of Object.entries(m.tokens)) {
        if (qty !== 0n) {
          assetMap.set(this.core.assetNameFromHex(nameHex), qty);
        }
      }
      if (m.redeemer !== null) {
        tx.addMint(policy, assetMap, this.toBlazeDatum(m.redeemer));
      } else {
        tx.addMint(policy, assetMap);
      }
    }

    // 7. Withdrawals & Withdraw-Zero Redeemers
    for (const w of plan.withdrawals) {
      const rewardHex = encodeRewardAccountHex(this.networkId, w.credential);
      const rewardAcc = this.core.rewardAccountFromHex(rewardHex);
      if (w.redeemer !== null) {
        tx.addWithdrawal(rewardAcc, w.lovelace, this.toBlazeDatum(w.redeemer));
      } else {
        tx.addWithdrawal(rewardAcc, w.lovelace);
      }
    }

    // 8. Certificates (prefer real Blaze typed methods, fallback to addCertificate)
    for (const cert of plan.certificates) {
      const redeemer =
        cert.kind === "UnregisterCredential" && cert.redeemer !== null
          ? this.toBlazeDatum(cert.redeemer)
          : undefined;
      if (cert.kind === "RegisterCredential" && tx.addRegisterStake && this.core.credentialFromCvs) {
        tx.addRegisterStake(this.core.credentialFromCvs(cert.credential));
      } else if (
        cert.kind === "UnregisterCredential" &&
        tx.addDeregisterStake &&
        this.core.credentialFromCvs
      ) {
        tx.addDeregisterStake(this.core.credentialFromCvs(cert.credential), redeemer);
      } else if (cert.kind === "DelegatePool" && tx.addDelegation && this.core.credentialFromCvs) {
        const pool = this.core.poolIdFromHex ? this.core.poolIdFromHex(cert.poolId) : cert.poolId;
        tx.addDelegation(this.core.credentialFromCvs(cert.credential), pool);
      } else if (
        cert.kind === "DelegateVote" &&
        tx.addDelegateVote &&
        this.core.credentialFromCvs
      ) {
        const drep = this.core.drepFromString ? this.core.drepFromString(cert.drep) : cert.drep;
        tx.addDelegateVote(this.core.credentialFromCvs(cert.credential), drep);
      } else if (tx.addCertificate && this.core.makeCertificate) {
        tx.addCertificate(this.core.makeCertificate(cert), redeemer);
      } else {
        throw new Error(
          `BlazeTxAdapter: plan contains certificate (${cert.kind}) but no matching Blaze certificate builder method is configured`,
        );
      }
    }

    // 9. Required Signers
    for (const vkh of plan.requiredSigners) {
      tx.addRequiredSigner(this.core.keyHashFromHex(vkh));
    }

    // 10. Validity Range (strict slot alignment + fromSlot < toSlot!)
    let fromSlot: bigint | null = null;
    let toSlot: bigint | null = null;
    if (plan.validityRange.validFrom !== null) {
      fromSlot = this.toAlignedSlot(plan.validityRange.validFrom, "validFrom");
    }
    if (plan.validityRange.validTo !== null) {
      toSlot = this.toAlignedSlot(plan.validityRange.validTo, "validTo");
    }
    if (fromSlot !== null && toSlot !== null && fromSlot >= toSlot) {
      throw new Error(
        `BlazeTxAdapter: invalid validity range fromSlot (${fromSlot}) >= toSlot (${toSlot})`,
      );
    }
    if (fromSlot !== null) {
      if (!tx.setValidFrom) {
        throw new Error("BlazeTxAdapter: tx builder missing setValidFrom");
      }
      tx.setValidFrom(this.core.slotFromBigInt ? this.core.slotFromBigInt(fromSlot) : fromSlot);
    }
    if (toSlot !== null) {
      if (!tx.setValidUntil) {
        throw new Error("BlazeTxAdapter: tx builder missing setValidUntil");
      }
      tx.setValidUntil(this.core.slotFromBigInt ? this.core.slotFromBigInt(toSlot) : toSlot);
    }

    // 11. Auxiliary Data (e.g., CIP-25 v2 label 721)
    if (plan.auxiliaryData !== null) {
      if (!tx.setMetadata || !this.core.makeMetadata) {
        throw new Error(
          "BlazeTxAdapter: plan contains auxiliaryData but setMetadata / makeMetadata is not configured",
        );
      }
      tx.setMetadata(this.core.makeMetadata(plan.auxiliaryData));
    }

    // 12. Complete & Parse Authoritative Post-Complete Conway CBOR
    const completed = await tx.complete();
    const txHex = completed.toCbor().toLowerCase();
    const decoded = decodeConwayTransaction(hexToBytes(txHex), { strictCanonical: true });
    if (!decoded.isValid) {
      throw new Error("BlazeTxAdapter: completed transaction has is_valid = false");
    }

    const txBodyHex = decoded.body.rawBodyHex;
    const txBodyHash = decoded.body.txBodyHash;
    const reportedId = completed.getId?.();
    if (reportedId !== undefined && reportedId.toLowerCase() !== txBodyHash) {
      throw new Error(
        `BlazeTxAdapter: completed.getId() (${reportedId}) does not match Blake2b-256(body) (${txBodyHash})`,
      );
    }
    const feeLovelace = decoded.body.feeLovelace;

    // Resolve ALL inputs & collateral inputs present in the actual built CBOR
    // (including any coin-selected wallet inputs or collateral added by Blaze during complete()).
    const utxoByKey = new Map<string, Utxo>();
    for (const [k, u] of this.knownReferenceUtxos.entries()) utxoByKey.set(k.toLowerCase(), u);
    for (const [k, u] of this.knownUtxos.entries()) utxoByKey.set(k.toLowerCase(), u);
    for (const u of plan.inputs) utxoByKey.set(outRefKey(u.ref), u);
    for (const u of plan.collateralInputs) utxoByKey.set(outRefKey(u.ref), u);

    const neededRefs = [...decoded.body.inputs, ...decoded.body.collateralInputs];
    const missingMap = new Map<string, OutputReference>();
    for (const ref of neededRefs) {
      const k = outRefKey(ref);
      if (!utxoByKey.has(k) && !missingMap.has(k)) {
        missingMap.set(k, ref);
      }
    }

    if (missingMap.size > 0) {
      const missingList = [...missingMap.values()];
      if (!this.blaze.provider.resolveUnspentOutputs || !this.core.fromBlazeUnspentOutput) {
        throw new Error(
          `BlazeTxAdapter: ${missingList.length} post-complete input/collateral OutRef(s) (${[...missingMap.keys()].join(", ")}) could not be resolved — provider.resolveUnspentOutputs and core.fromBlazeUnspentOutput are required`,
        );
      }
      const resolvedRaw = await this.blaze.provider.resolveUnspentOutputs(
        missingList.map((r) => this.core.makeTxInput(r)),
      );
      if (resolvedRaw.length !== missingList.length) {
        throw new Error(
          `BlazeTxAdapter: provider.resolveUnspentOutputs returned ${resolvedRaw.length} of ${missingList.length} post-complete inputs/collateral`,
        );
      }
      for (const rawUtxo of resolvedRaw) {
        const u = this.core.fromBlazeUnspentOutput(rawUtxo);
        utxoByKey.set(outRefKey(u.ref), u);
      }
    }

    const resolvedInputs: Utxo[] = [];
    for (const ref of decoded.body.inputs) {
      const k = outRefKey(ref);
      const u = utxoByKey.get(k);
      if (!u) {
        throw new Error(`BlazeTxAdapter: failed to resolve transaction input ${k} after complete()`);
      }
      resolvedInputs.push(u);
    }

    const resolvedCollateralInputs: Utxo[] = [];
    for (const ref of decoded.body.collateralInputs) {
      const k = outRefKey(ref);
      const u = utxoByKey.get(k);
      if (!u) {
        throw new Error(
          `BlazeTxAdapter: failed to resolve collateral input ${k} after complete()`,
        );
      }
      resolvedCollateralInputs.push(u);
    }

    const authoritativeSpendRedeemers = decoded.witnessSet.redeemers
      .filter((r) => r.tag === "spend")
      .sort((a, b) => a.index - b.index)
      .map((r) => ({ index: r.index, redeemer: r.data }));

    let exUnits: Readonly<Record<string, ExUnits>> = {};
    const cborExUnits: Record<string, ExUnits> = {};
    for (const r of decoded.witnessSet.redeemers) {
      cborExUnits[`${r.tag}:${r.index}`] = { mem: r.exUnits.mem, steps: r.exUnits.steps };
    }
    exUnits = cborExUnits;

    if (this.evaluateExUnitsHook) {
      exUnits = await this.evaluateExUnitsHook(txHex, plan);
    } else if (
      Object.keys(exUnits).length === 0 &&
      this.blaze.provider.evaluateTransaction
    ) {
      const evalResult = await this.blaze.provider.evaluateTransaction(completed);
      exUnits = normalizeEvaluatedExUnits(evalResult);
    }

    this.builtTxs.set(txBodyHash, completed);

    return {
      plan: {
        ...plan,
        inputs: resolvedInputs,
        collateralInputs: resolvedCollateralInputs,
        feeLovelace,
      },
      sortedInputs: resolvedInputs,
      resolvedCollateralInputs,
      indexedSpendRedeemers: authoritativeSpendRedeemers,
      txHex,
      txBodyHex,
      txBodyHash,
      exUnits,
      feeLovelace,
    };
  }

  async signTx(evaluated: EvaluatedTx): Promise<SignedTx> {
    const built = this.builtTxs.get(evaluated.txBodyHash);
    if (!built) {
      throw new Error(
        `BlazeTxAdapter.signTx: unknown or expired txBodyHash ${evaluated.txBodyHash} (must be built by this adapter)`,
      );
    }
    const signed = await this.blaze.signTransaction(built);
    const txHex = signed.toCbor().toLowerCase();
    const decoded = decodeConwayTransaction(hexToBytes(txHex), { strictCanonical: false });

    if (decoded.body.rawBodyHex !== evaluated.txBodyHex) {
      throw new Error(
        "BlazeTxAdapter.signTx: wallet mutated transaction body CBOR during signing!",
      );
    }
    if (decoded.body.txBodyHash !== evaluated.txBodyHash) {
      throw new Error(
        `BlazeTxAdapter.signTx: wallet mutated txBodyHash (${decoded.body.txBodyHash} !== ${evaluated.txBodyHash})`,
      );
    }
    if (!decoded.isValid) {
      throw new Error("BlazeTxAdapter.signTx: wallet set is_valid = false during signing!");
    }
    const signedId = signed.getId?.();
    if (signedId !== undefined && signedId.toLowerCase() !== evaluated.txBodyHash) {
      throw new Error(
        `BlazeTxAdapter.signTx: signed.getId() mismatch (${signedId} !== ${evaluated.txBodyHash})`,
      );
    }

    this.signedTxs.set(evaluated.txBodyHash, signed);

    return {
      evaluated,
      vkeyWitnesses: decoded.witnessSet.vkeyWitnesses,
      txHex,
    };
  }

  async submitTx(signed: SignedTx): Promise<HexString> {
    const blazeTx = this.signedTxs.get(signed.evaluated.txBodyHash);
    if (!blazeTx) {
      throw new Error(
        `BlazeTxAdapter.submitTx: unknown or expired signed tx ${signed.evaluated.txBodyHash}`,
      );
    }
    const txHash = await this.blaze.submitTransaction(blazeTx);
    this.builtTxs.delete(signed.evaluated.txBodyHash);
    this.signedTxs.delete(signed.evaluated.txBodyHash);
    return txHash;
  }
}
