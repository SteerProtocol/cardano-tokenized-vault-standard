// Concrete Blaze (`@blaze-cardano/sdk`) `TxAdapter` Implementation (CVS-ECOSYSTEM §5.2).
// Uses structural TypeScript interfaces matching real `@blaze-cardano/sdk` (`Blaze`, `TxBuilder`,
// `Provider`, `Core`) so `@cvs/tx` compiles with zero forced WASM/Node dependencies while plugging
// directly into live Blaze + Ogmios / Maestro / Blockfrost / Kupmios instances.
// STRICT: Zero Node globals, zero WASM.

import {
  blake2b224Hex,
  compareOutRef,
  concatBytes,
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
  type PlannedOutput,
  type ProtocolParameters,
  type ReferenceScriptVersion,
  type SignedTx,
  type TxAdapter,
  type TxPlan,
  type Utxo,
  type Value,
} from "./adapter.ts";
import {
  CARDANO_SLOT_CONFIGS,
  bech32Encode,
  compareLedgerRewardAccount,
  decodeCardanoAddressHex,
  decodeConwayTransaction,
  decodeRewardAccountHex,
  encodeCardanoAddressHex,
  encodeRewardAccountHex,
  posixMsToSlot,
  slotToPosixMs,
  snapValidityRangeToSlots,
  type CardanoNetworkId,
  type ConwayRedeemerTag,
  type SlotConfig,
} from "./conway-cbor.ts";

// Re-export shared Cardano network, Bech32, CIP-19 & slot helpers for 100% backward compatibility
export {
  CARDANO_SLOT_CONFIGS,
  bech32Encode,
  encodeCardanoAddressHex,
  encodeRewardAccountHex,
  posixMsToSlot,
  slotToPosixMs,
  snapValidityRangeToSlots,
  type CardanoNetworkId,
  type SlotConfig,
};

function assertValidSlotConfig(cfg: SlotConfig): void {
  if (cfg.slotLengthMs <= 0n) {
    throw new Error(`Invalid SlotConfig.slotLengthMs: ${cfg.slotLengthMs}`);
  }
}

function assertNetworkIdRuntime(networkId: CardanoNetworkId): void {
  if ((networkId as number) !== 0 && (networkId as number) !== 1) {
    throw new Error(`Invalid Cardano networkId: ${String(networkId)} (expected 0 or 1)`);
  }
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
  addOutput?(output: unknown): BlazeTxBuilderLike;
  deployScript?(script: unknown, address?: unknown): BlazeTxBuilderLike;
  addMint(policy: unknown, assets: ReadonlyMap<unknown, bigint>, redeemer?: unknown): BlazeTxBuilderLike;
  addWithdrawal(rewardAccount: unknown, amount: bigint, redeemer?: unknown): BlazeTxBuilderLike;
  addRequiredSigner(vkh: unknown): BlazeTxBuilderLike;
  provideScript?(script: unknown): BlazeTxBuilderLike;
  provideCollateral?(utxos: readonly unknown[]): BlazeTxBuilderLike;
  addRegisterStake?(credential: unknown): BlazeTxBuilderLike;
  addDeregisterStake?(credential: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  addDelegation?(delegator: unknown, poolId: unknown, redeemer?: unknown): BlazeTxBuilderLike;
  addVoteDelegation?(delegator: unknown, drep: unknown, redeemer?: unknown): BlazeTxBuilderLike;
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
  readonly wallet?: {
    getCollateral?(): Promise<readonly unknown[]>;
    getUnspentOutputs?(): Promise<readonly unknown[]>;
  };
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
  makeTxOutput?(out: PlannedOutput, networkId: CardanoNetworkId): unknown;
  makeTxUnspentOutput(utxo: Utxo, networkId: CardanoNetworkId): unknown;
  fromBlazeUnspentOutput?(blazeUtxo: unknown): Utxo;
  slotFromBigInt?(slot: bigint): unknown;
  credentialFromCvs?(cred: Credential): unknown;
  poolIdFromHex?(poolId: Hash28): unknown;
  drepFromString?(drep: string): unknown;
  plutusV1ScriptFromHex?(cborHex: HexString): unknown;
  plutusV2ScriptFromHex?(cborHex: HexString): unknown;
  plutusV3ScriptFromHex?(cborHex: HexString): unknown;
  scriptFromHex?(cborHex: HexString, version: ReferenceScriptVersion): unknown;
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
  readonly RewardAccount: (bech32: string) => unknown;
  readonly PlutusData: {
    fromCbor(hex: HexString): unknown;
  };
  readonly PolicyId: (hex: Hash28) => unknown;
  readonly AssetName: (hex: HexString) => unknown;
  readonly AssetId?: (hex: HexString) => unknown;
  readonly Ed25519KeyHashHex: (hex: Hash28) => unknown;
  readonly TransactionId: (hex: HexString) => unknown;
  readonly Slot?: (slot: number) => unknown;
  readonly PoolId?: ((bech32: string) => unknown) & {
    fromKeyHash?(keyHashHex: Hash28): unknown;
  };
  readonly Value: new (coin: bigint, multiasset?: Map<unknown, bigint>) => unknown;
  readonly TransactionInput: new (txId: unknown, index: bigint) => unknown;
  readonly TransactionOutput: new (address: unknown, amount: unknown) => {
    setDatum?(datum: unknown): void;
    setScriptRef?(script: unknown): void;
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
  readonly NativeScript?: {
    fromCbor(cborHex: HexString): unknown;
  };
  readonly PlutusV1Script?: new (cborHex: HexString) => unknown;
  readonly PlutusV2Script?: new (cborHex: HexString) => unknown;
  readonly PlutusV3Script?: new (cborHex: HexString) => unknown;
  readonly Script?: {
    newNativeScript?(script: unknown): unknown;
    newPlutusV1Script?(script: unknown): unknown;
    newPlutusV2Script?(script: unknown): unknown;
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
    scriptRef?(): { hash(): HexString; language?(): number } | undefined;
  };
}

function toBlazeMetadatum(val: unknown, depth = 0): unknown {
  if (depth > 64) {
    throw new Error("Blaze metadata exceeds maximum nesting depth (64)");
  }
  if (typeof val === "bigint" || typeof val === "string" || val instanceof Uint8Array) {
    return val;
  }
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val)) {
      throw new Error(`Non-integer number in Blaze metadata: ${val}`);
    }
    return BigInt(val);
  }
  if (Array.isArray(val)) {
    return val.map((item) => toBlazeMetadatum(item, depth + 1));
  }
  if (val instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of val.entries()) {
      if (v !== undefined) {
        out.set(toBlazeMetadatum(k, depth + 1), toBlazeMetadatum(v, depth + 1));
      }
    }
    return out;
  }
  if (val !== null && typeof val === "object") {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out.set(k, toBlazeMetadatum(v, depth + 1));
      }
    }
    return out;
  }
  throw new Error(
    `Unsupported value type in Blaze metadata: ${val === null ? "null" : typeof val}`,
  );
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
    const summed = new Map<
      string,
      { readonly policy: Hash28; readonly nameHex: HexString; qty: bigint }
    >();
    for (const [k, qty] of Object.entries(value.assets)) {
      if (qty === 0n) continue;
      const dot = k.indexOf(".");
      if (dot < 0) throw new Error(`Invalid asset key in Value: ${k}`);
      const policy = k.slice(0, dot).toLowerCase();
      const nameHex = k.slice(dot + 1).toLowerCase();
      const normKey = `${policy}.${nameHex}`;
      const existing = summed.get(normKey);
      if (existing) {
        existing.qty += qty;
      } else {
        summed.set(normKey, { policy, nameHex, qty });
      }
    }
    const multiasset = new Map<unknown, bigint>();
    for (const entry of summed.values()) {
      if (entry.qty === 0n) continue;
      multiasset.set(toAssetId(entry.policy, entry.nameHex), entry.qty);
    }
    if (multiasset.size === 0) {
      return new Core.Value(value.lovelace);
    }
    return new Core.Value(value.lovelace, multiasset);
  };

  const makeTxInput = (ref: OutputReference): unknown =>
    new Core.TransactionInput(Core.TransactionId(ref.transactionId), BigInt(ref.outputIndex));

  function assertRefScriptVersion(
    version: number,
    context: string,
  ): asserts version is ReferenceScriptVersion {
    if (version !== 0 && version !== 1 && version !== 2 && version !== 3) {
      throw new Error(
        `${context}: unsupported referenceScriptVersion ${String(version)} (expected 0, 1, 2, or 3)`,
      );
    }
  }

  const plutusV1ScriptFromHex = (cborHex: HexString): unknown => {
    if (!Core.PlutusV1Script) {
      throw new Error("Blaze Core.PlutusV1Script is unavailable in provided Core module");
    }
    const scriptObj = new Core.PlutusV1Script(cborHex);
    if (Core.Script) {
      if (!Core.Script.newPlutusV1Script) {
        throw new Error("Blaze Core.Script.newPlutusV1Script is unavailable in provided Core module");
      }
      return Core.Script.newPlutusV1Script(scriptObj);
    }
    return scriptObj;
  };

  const plutusV2ScriptFromHex = (cborHex: HexString): unknown => {
    if (!Core.PlutusV2Script) {
      throw new Error("Blaze Core.PlutusV2Script is unavailable in provided Core module");
    }
    const scriptObj = new Core.PlutusV2Script(cborHex);
    if (Core.Script) {
      if (!Core.Script.newPlutusV2Script) {
        throw new Error("Blaze Core.Script.newPlutusV2Script is unavailable in provided Core module");
      }
      return Core.Script.newPlutusV2Script(scriptObj);
    }
    return scriptObj;
  };

  const plutusV3ScriptFromHex = (cborHex: HexString): unknown => {
    if (!Core.PlutusV3Script) {
      throw new Error("Blaze Core.PlutusV3Script is unavailable in provided Core module");
    }
    const scriptObj = new Core.PlutusV3Script(cborHex);
    return Core.Script ? Core.Script.newPlutusV3Script(scriptObj) : scriptObj;
  };

  const scriptFromHex = (cborHex: HexString, version: ReferenceScriptVersion = 3): unknown => {
    assertRefScriptVersion(version, "Blaze Core scriptFromHex");
    if (version === 3) return plutusV3ScriptFromHex(cborHex);
    if (version === 2) return plutusV2ScriptFromHex(cborHex);
    if (version === 1) return plutusV1ScriptFromHex(cborHex);
    if (!Core.NativeScript) {
      throw new Error("Blaze Core.NativeScript is unavailable in provided Core module");
    }
    const nativeObj = Core.NativeScript.fromCbor(cborHex);
    if (Core.Script) {
      if (!Core.Script.newNativeScript) {
        throw new Error("Blaze Core.Script.newNativeScript is unavailable in provided Core module");
      }
      return Core.Script.newNativeScript(nativeObj);
    }
    return nativeObj;
  };

  const makeTxOutput = (out: PlannedOutput, networkId: CardanoNetworkId): unknown => {
    if (out.referenceScriptHash === null && out.referenceScriptCbor !== undefined) {
      throw new Error(
        "Blaze Core makeTxOutput: PlannedOutput sets referenceScriptCbor while referenceScriptHash is null",
      );
    }
    if (out.referenceScriptHash === null && out.referenceScriptVersion !== undefined) {
      throw new Error(
        "Blaze Core makeTxOutput: PlannedOutput sets referenceScriptVersion while referenceScriptHash is null",
      );
    }
    const addr = Core.Address.fromBytes(encodeCardanoAddressHex(networkId, out.address));
    const txOut = new Core.TransactionOutput(addr, makeValue(out.value));
    if (out.datum !== null) {
      if (!Core.Datum || !txOut.setDatum) {
        throw new Error("Blaze Core.Datum.newInlineData / TransactionOutput.setDatum unavailable");
      }
      txOut.setDatum(
        Core.Datum.newInlineData(Core.PlutusData.fromCbor(encodePlutusDataHex(out.datum))),
      );
    }
    if (out.referenceScriptHash !== null) {
      if (out.referenceScriptCbor === undefined || out.referenceScriptCbor.length === 0) {
        throw new Error(
          `Blaze Core makeTxOutput: PlannedOutput with referenceScriptHash ${out.referenceScriptHash} is missing referenceScriptCbor`,
        );
      }
      const version = out.referenceScriptVersion ?? 3;
      assertRefScriptVersion(version, "Blaze Core makeTxOutput");
      const scriptBytes = hexToBytes(out.referenceScriptCbor);
      const computedHash = blake2b224Hex(concatBytes([new Uint8Array([version]), scriptBytes]));
      if (computedHash !== out.referenceScriptHash.toLowerCase()) {
        throw new Error(
          `Blaze Core makeTxOutput: referenceScriptCbor hash (${computedHash}) does not match referenceScriptHash (${out.referenceScriptHash.toLowerCase()})`,
        );
      }
      if (!txOut.setScriptRef) {
        throw new Error("Blaze TransactionOutput.setScriptRef is unavailable in provided Core module");
      }
      txOut.setScriptRef(scriptFromHex(out.referenceScriptCbor, version));
    }
    return txOut;
  };

  return {
    addressFromHex: (hex) => Core.Address.fromBytes(hex),
    rewardAccountFromHex: (rewardHex) => {
      const decoded = decodeRewardAccountHex(rewardHex);
      const hrp = decoded.networkId === 1 ? "stake" : "stake_test";
      const bech32 = bech32Encode(hrp, hexToBytes(rewardHex));
      return Core.RewardAccount(bech32);
    },
    plutusDataFromCbor: (cborHex) => Core.PlutusData.fromCbor(cborHex),
    policyIdFromHex: (policyHex) => Core.PolicyId(policyHex),
    assetNameFromHex: (assetNameHex) => Core.AssetName(assetNameHex),
    keyHashFromHex: (vkhHex) => Core.Ed25519KeyHashHex(vkhHex),
    makeValue,
    makeTxInput,
    makeTxOutput,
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
    poolIdFromHex: (poolHex) => {
      const rawBytes = hexToBytes(poolHex);
      if (rawBytes.length !== 28) {
        throw new Error(`Invalid poolId key hash length: ${rawBytes.length} (expected 28)`);
      }
      if (Core.PoolId?.fromKeyHash) {
        return Core.PoolId.fromKeyHash(poolHex.toLowerCase());
      }
      const bech32 = bech32Encode("pool", rawBytes);
      return Core.PoolId ? Core.PoolId(bech32) : bech32;
    },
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
    plutusV1ScriptFromHex,
    plutusV2ScriptFromHex,
    plutusV3ScriptFromHex,
    scriptFromHex,
    makeTxUnspentOutput: (utxo, networkId) => {
      if (utxo.referenceScriptHash === null && utxo.referenceScriptCbor !== undefined) {
        throw new Error(
          "Blaze Core makeTxUnspentOutput: Utxo sets referenceScriptCbor while referenceScriptHash is null",
        );
      }
      if (utxo.referenceScriptHash === null && utxo.referenceScriptVersion !== undefined) {
        throw new Error(
          "Blaze Core makeTxUnspentOutput: Utxo sets referenceScriptVersion while referenceScriptHash is null",
        );
      }
      const addr = Core.Address.fromBytes(encodeCardanoAddressHex(networkId, utxo.address));
      const out = new Core.TransactionOutput(addr, makeValue(utxo.value));
      if (utxo.datum !== null) {
        if (!Core.Datum || !out.setDatum) {
          throw new Error("Blaze Core.Datum.newInlineData / TransactionOutput.setDatum unavailable");
        }
        out.setDatum(Core.Datum.newInlineData(Core.PlutusData.fromCbor(encodePlutusDataHex(utxo.datum))));
      }
      if (utxo.referenceScriptCbor !== undefined) {
        if (utxo.referenceScriptCbor.length === 0) {
          throw new Error(
            `Blaze Core makeTxUnspentOutput: Utxo with referenceScriptHash ${utxo.referenceScriptHash} has empty referenceScriptCbor`,
          );
        }
        const version = utxo.referenceScriptVersion ?? 3;
        assertRefScriptVersion(version, "Blaze Core makeTxUnspentOutput");
        const scriptBytes = hexToBytes(utxo.referenceScriptCbor);
        const computedHash = blake2b224Hex(concatBytes([new Uint8Array([version]), scriptBytes]));
        if (computedHash !== utxo.referenceScriptHash!.toLowerCase()) {
          throw new Error(
            `Blaze Core makeTxUnspentOutput: referenceScriptCbor hash (${computedHash}) does not match referenceScriptHash (${utxo.referenceScriptHash!.toLowerCase()})`,
          );
        }
        if (!out.setScriptRef) {
          throw new Error(
            "Blaze TransactionOutput.setScriptRef is unavailable in provided Core module",
          );
        }
        out.setScriptRef(scriptFromHex(utxo.referenceScriptCbor, version));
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
          const normKey = `${policy}.${nameHex}`;
          const next = (assets[normKey] ?? 0n) + qty;
          if (next === 0n) {
            delete assets[normKey];
          } else {
            assets[normKey] = next;
          }
        }
      }
      const inlineCbor = out.datum?.()?.asInlineData?.()?.toCbor();
      const datum = inlineCbor ? decodePlutusData(hexToBytes(inlineCbor)) : null;
      const scriptRef = out.scriptRef?.() as
        | {
            hash(): HexString;
            language?(): number;
            asNative?(): unknown;
            asPlutusV1?(): unknown;
            asPlutusV2?(): unknown;
            asPlutusV3?(): unknown;
          }
        | undefined;
      const refScriptHash = scriptRef?.hash().toLowerCase() ?? null;
      let referenceScriptVersion: ReferenceScriptVersion | undefined;
      if (scriptRef !== undefined && scriptRef !== null) {
        if (scriptRef.asPlutusV3?.() !== undefined) {
          referenceScriptVersion = 3;
        } else if (scriptRef.asPlutusV2?.() !== undefined) {
          referenceScriptVersion = 2;
        } else if (scriptRef.asPlutusV1?.() !== undefined) {
          referenceScriptVersion = 1;
        } else if (scriptRef.asNative?.() !== undefined) {
          referenceScriptVersion = 0;
        } else {
          const scriptLang = scriptRef.language?.();
          if (scriptLang === 0 || scriptLang === 1 || scriptLang === 2 || scriptLang === 3) {
            referenceScriptVersion = scriptLang;
          }
        }
      }
      return {
        ref: {
          transactionId: String(inp.transactionId()).toLowerCase(),
          outputIndex: Number(inp.index()),
        },
        address,
        value: { lovelace: amt.coin(), assets },
        datum,
        referenceScriptHash: refScriptHash,
        ...(referenceScriptVersion !== undefined ? { referenceScriptVersion } : {}),
      };
    },
    makeMetadata: (aux) => {
      if (!Core.Metadata?.fromCore) {
        throw new Error("Blaze Core.Metadata.fromCore is unavailable in provided Core module");
      }
      const map = new Map<bigint, unknown>();
      for (const [k, v] of Object.entries(aux)) {
        if (v === undefined) continue;
        map.set(BigInt(k), toBlazeMetadatum(v));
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
      const first = this.map.keys().next();
      if (first.done) break;
      this.map.delete(first.value);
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

export type BlazeNetworkName = "preview" | "preprod" | "mainnet";

export interface BlazeTxAdapterOptions {
  readonly blaze: BlazeInstanceLike;
  readonly core: BlazeCoreBridge;
  readonly networkId: CardanoNetworkId;
  /** Optional explicit Cardano network name used to select `CARDANO_SLOT_CONFIGS[network]` cleanly (prevents Preview/Preprod slotConfig footgun on networkId 0). */
  readonly network?: BlazeNetworkName;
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
    if (opts.network !== undefined) {
      const expectedNetId: CardanoNetworkId = opts.network === "mainnet" ? 1 : 0;
      if (opts.networkId !== expectedNetId) {
        throw new Error(
          `BlazeTxAdapter: network "${opts.network}" requires networkId ${expectedNetId}, got ${opts.networkId}`,
        );
      }
    }
    this.slotConfig =
      opts.slotConfig ??
      (opts.network !== undefined
        ? CARDANO_SLOT_CONFIGS[opts.network]
        : opts.networkId === 1
          ? CARDANO_SLOT_CONFIGS.mainnet
          : CARDANO_SLOT_CONFIGS.preprod);
    assertValidSlotConfig(this.slotConfig);
    this.knownReferenceUtxos = new Map(
      [...(opts.knownReferenceUtxos?.entries() ?? [])].map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.knownUtxos = new Map(
      [...(opts.knownUtxos?.entries() ?? [])].map(([k, v]) => [k.toLowerCase(), v]),
    );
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
    const key = txBodyHash.toLowerCase();
    this.builtTxs.delete(key);
    this.signedTxs.delete(key);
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

    const explicitPlanInputKeys = new Set(plan.inputs.map((u) => outRefKey(u.ref)));
    // Non-mutating wallet delegate: exclude scriptRef / known reference-script UTxOs from Blaze's
    // automatic coin-selector unless explicitly listed in plan.inputs (prevents destroying ref scripts).
    let txBlaze: BlazeInstanceLike = this.blaze;
    const rawWalletGetUtxos = this.blaze.wallet?.getUnspentOutputs;
    if (typeof rawWalletGetUtxos === "function") {
      const origWallet = this.blaze.wallet!;
      const knownRefs = this.knownReferenceUtxos;
      const fromBlaze = this.core.fromBlazeUnspentOutput;
      const safeWallet = Object.create(origWallet) as NonNullable<BlazeInstanceLike["wallet"]>;
      Object.defineProperty(safeWallet, "getUnspentOutputs", {
        configurable: true,
        writable: true,
        value: async (): Promise<readonly unknown[]> => {
          const all = await rawWalletGetUtxos.call(origWallet);
          return all.filter((rawItem) => {
            try {
              const outObj = (rawItem as { output?: () => { scriptRef?: () => unknown } }).output?.();
              const hasScriptRef = outObj?.scriptRef?.() !== undefined && outObj?.scriptRef?.() !== null;
              if (fromBlaze) {
                const decodedItem = fromBlaze(rawItem);
                const k = outRefKey(decodedItem.ref);
                if (explicitPlanInputKeys.has(k)) return true;
                if (hasScriptRef || decodedItem.referenceScriptHash !== null || knownRefs.has(k)) {
                  return false;
                }
                return true;
              }
              return !hasScriptRef;
            } catch {
              return true;
            }
          });
        },
      });
      const safeBlaze = Object.create(this.blaze) as BlazeInstanceLike;
      Object.defineProperty(safeBlaze, "wallet", {
        configurable: true,
        writable: true,
        value: safeWallet,
      });
      txBlaze = safeBlaze;
    }

    const tx = txBlaze.newTransaction();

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
    // Only serve script-bearing reference UTxOs from cache when `referenceScriptCbor` is populated!
    const missingRefs: OutputReference[] = [];
    for (const ref of plan.referenceInputs) {
      const cached = this.knownReferenceUtxos.get(outRefKey(ref));
      if (
        cached &&
        (cached.referenceScriptHash === null || cached.referenceScriptCbor !== undefined)
      ) {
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

    // 4. Explicit Collateral Inputs (fail closed if builder lacks provideCollateral),
    // or guarded Plutus-only wallet.getCollateral() fallback preferring a single pure-ADA >= 10 ADA UTxO
    // (or up to 3 pure-ADA UTxOs totaling >= 5 ADA so Blaze never trips collateralReturn < minUTxO).
    const preseededCollateralUtxos: Utxo[] = [];
    const hasNonZeroPlutusMint = plan.mints.some((m) => {
      if (m.redeemer === null) return false;
      const sums = new Map<string, bigint>();
      for (const [name, q] of Object.entries(m.tokens)) {
        const k = name.toLowerCase();
        sums.set(k, (sums.get(k) ?? 0n) + q);
      }
      for (const total of sums.values()) {
        if (total !== 0n) return true;
      }
      return false;
    });
    const planExecutesScripts =
      plan.spendRedeemers.length > 0 ||
      hasNonZeroPlutusMint ||
      plan.withdrawals.some((w) => w.credential.type === "Script" && w.redeemer !== null) ||
      plan.certificates.some(
        (c) =>
          (c.kind !== "RegisterCredential" && c.credential.type === "Script") ||
          ("redeemer" in c && c.redeemer !== undefined && c.redeemer !== null),
      );

    if (plan.collateralInputs.length > 0) {
      if (!tx.provideCollateral) {
        throw new Error(
          "BlazeTxAdapter: plan contains collateralInputs but tx.provideCollateral is unavailable",
        );
      }
      tx.provideCollateral(
        plan.collateralInputs.map((u) => this.core.makeTxUnspentOutput(u, this.networkId)),
      );
    } else if (
      planExecutesScripts &&
      tx.provideCollateral &&
      (this.blaze.wallet?.getCollateral || this.blaze.wallet?.getUnspentOutputs) &&
      this.core.fromBlazeUnspentOutput
    ) {
      const fromBlaze = this.core.fromBlazeUnspentOutput;
      const selectPureAdaCollateral = (
        rawItems: readonly unknown[] | null | undefined,
      ): { readonly raw: unknown; readonly utxo: Utxo }[] => {
        if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
        const seenCollateralKeys = new Set<string>();
        const decodedCandidates: { readonly raw: unknown; readonly utxo: Utxo }[] = [];
        for (const rawItem of rawItems) {
          try {
            const utxo = fromBlaze(rawItem);
            const key = outRefKey(utxo.ref);
            if (seenCollateralKeys.has(key)) continue;
            seenCollateralKeys.add(key);
            if (
              utxo.address.paymentCredential.type === "VerificationKey" &&
              Object.keys(utxo.value.assets).length === 0 &&
              utxo.referenceScriptHash === null &&
              !this.knownReferenceUtxos.has(key) &&
              utxo.value.lovelace >= 2_000_000n
            ) {
              decodedCandidates.push({ raw: rawItem, utxo });
            }
          } catch {
            // ignore unparseable wallet collateral item
          }
        }
        if (decodedCandidates.length === 0) return [];
        const large = decodedCandidates
          .filter((c) => c.utxo.value.lovelace >= 10_000_000n)
          .sort((a, b) =>
            a.utxo.value.lovelace < b.utxo.value.lovelace
              ? -1
              : a.utxo.value.lovelace > b.utxo.value.lovelace
                ? 1
                : 0,
          );
        if (large.length > 0) return large.slice(0, 1);
        const fallback = decodedCandidates
          .filter((c) => c.utxo.value.lovelace < 10_000_000n)
          .sort((a, b) =>
            b.utxo.value.lovelace < a.utxo.value.lovelace
              ? -1
              : b.utxo.value.lovelace > a.utxo.value.lovelace
                ? 1
                : 0,
          );
        let acc = 0n;
        const picked: { readonly raw: unknown; readonly utxo: Utxo }[] = [];
        for (const c of fallback) {
          if (picked.length >= 3) break;
          picked.push(c);
          acc += c.utxo.value.lovelace;
          if (acc >= 10_000_000n) break;
        }
        return acc >= 5_000_000n ? picked : [];
      };

      let chosen: { readonly raw: unknown; readonly utxo: Utxo }[] = [];
      if (this.blaze.wallet?.getCollateral) {
        try {
          chosen = selectPureAdaCollateral(await this.blaze.wallet.getCollateral());
        } catch {
          chosen = [];
        }
      }
      if (chosen.length === 0 && this.blaze.wallet?.getUnspentOutputs) {
        try {
          chosen = selectPureAdaCollateral(await this.blaze.wallet.getUnspentOutputs());
        } catch {
          chosen = [];
        }
      }
      if (chosen.length > 0) {
        tx.provideCollateral(chosen.map((c) => c.raw));
        for (const c of chosen) {
          preseededCollateralUtxos.push(c.utxo);
        }
      }
    }

    // 5. Outputs (addOutput/deployScript for reference-script outputs; payAssets/lockAssets otherwise)
    for (const out of plan.outputs) {
      if (out.referenceScriptHash === null && out.referenceScriptCbor !== undefined) {
        throw new Error(
          "BlazeTxAdapter: PlannedOutput specifies referenceScriptCbor while referenceScriptHash is null",
        );
      }
      if (out.referenceScriptHash === null && out.referenceScriptVersion !== undefined) {
        throw new Error(
          "BlazeTxAdapter: PlannedOutput specifies referenceScriptVersion while referenceScriptHash is null",
        );
      }
      if (out.referenceScriptHash !== null) {
        if (out.referenceScriptCbor === undefined || out.referenceScriptCbor.length === 0) {
          throw new Error(
            `BlazeTxAdapter: PlannedOutput with referenceScriptHash ${out.referenceScriptHash} is missing referenceScriptCbor`,
          );
        }
        const version: ReferenceScriptVersion = out.referenceScriptVersion ?? 3;
        if (version !== 0 && version !== 1 && version !== 2 && version !== 3) {
          throw new Error(
            `BlazeTxAdapter: PlannedOutput unsupported referenceScriptVersion ${String(version)}`,
          );
        }
        const scriptBytes = hexToBytes(out.referenceScriptCbor);
        const computedHash = blake2b224Hex(concatBytes([new Uint8Array([version]), scriptBytes]));
        if (computedHash !== out.referenceScriptHash.toLowerCase()) {
          throw new Error(
            `BlazeTxAdapter: referenceScriptCbor hash (${computedHash}) does not match referenceScriptHash (${out.referenceScriptHash.toLowerCase()})`,
          );
        }
        const deployScriptObj =
          out.datum === null &&
          Object.values(out.value.assets).every((q) => q === 0n) &&
          out.value.lovelace === 0n &&
          tx.deployScript
            ? this.core.scriptFromHex
              ? this.core.scriptFromHex(out.referenceScriptCbor, version)
              : version === 3 && this.core.plutusV3ScriptFromHex
                ? this.core.plutusV3ScriptFromHex(out.referenceScriptCbor)
                : version === 2 && this.core.plutusV2ScriptFromHex
                  ? this.core.plutusV2ScriptFromHex(out.referenceScriptCbor)
                  : version === 1 && this.core.plutusV1ScriptFromHex
                    ? this.core.plutusV1ScriptFromHex(out.referenceScriptCbor)
                    : undefined
            : undefined;
        if (tx.addOutput && this.core.makeTxOutput) {
          tx.addOutput(this.core.makeTxOutput(out, this.networkId));
        } else if (tx.deployScript && deployScriptObj !== undefined) {
          const addrHex = encodeCardanoAddressHex(this.networkId, out.address);
          const blazeAddr = this.core.addressFromHex(addrHex);
          tx.deployScript(deployScriptObj, blazeAddr);
        } else {
          throw new Error(
            `BlazeTxAdapter: PlannedOutput carries referenceScriptHash ${out.referenceScriptHash} but neither tx.addOutput+core.makeTxOutput nor eligible tx.deployScript fallback is available`,
          );
        }
        continue;
      }
      const needsAddOutput =
        (out.datum !== null && out.address.paymentCredential.type === "VerificationKey") ||
        (out.datum === null && out.address.paymentCredential.type === "Script");
      if (needsAddOutput && tx.addOutput && this.core.makeTxOutput) {
        tx.addOutput(this.core.makeTxOutput(out, this.networkId));
      } else {
        const addrHex = encodeCardanoAddressHex(this.networkId, out.address);
        const blazeAddr = this.core.addressFromHex(addrHex);
        const blazeVal = this.core.makeValue(out.value);
        if (out.datum !== null) {
          tx.lockAssets(blazeAddr, blazeVal, this.toBlazeDatum(out.datum));
        } else {
          tx.payAssets(blazeAddr, blazeVal);
        }
      }
    }

    // 6. Mints & Mint Redeemers — pre-sort by canonical lowercase policy ID before calling `tx.addMint`
    // (defends against upstream `@blaze-cardano/tx` `addMint` NativeScript/Plutus mixed redeemer-shift bug)
    // and normalize case-aliased names / skip empty all-zero asset maps.
    const sortedMints = [...plan.mints].sort((a, b) => {
      const pa = a.policy.toLowerCase();
      const pb = b.policy.toLowerCase();
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });
    const activePlutusMintRedeemers: { readonly policy: Hash28; readonly redeemerHex: HexString }[] = [];
    for (const m of sortedMints) {
      const normalizedTotals = new Map<string, bigint>();
      for (const [nameHex, qty] of Object.entries(m.tokens)) {
        const lowerName = nameHex.toLowerCase();
        normalizedTotals.set(lowerName, (normalizedTotals.get(lowerName) ?? 0n) + qty);
      }
      const assetMap = new Map<unknown, bigint>();
      for (const [lowerName, qty] of normalizedTotals.entries()) {
        if (qty !== 0n) {
          assetMap.set(this.core.assetNameFromHex(lowerName), qty);
        }
      }
      if (assetMap.size === 0) continue;
      const policyLower = m.policy.toLowerCase();
      const policy = this.core.policyIdFromHex(policyLower);
      if (m.redeemer !== null) {
        tx.addMint(policy, assetMap, this.toBlazeDatum(m.redeemer));
        activePlutusMintRedeemers.push({
          policy: policyLower,
          redeemerHex: encodePlutusDataHex(m.redeemer).toLowerCase(),
        });
      } else {
        tx.addMint(policy, assetMap);
      }
    }

    // 7. Certificates BEFORE Withdrawals (defends against upstream @blaze-cardano/tx
    // `addDeregisterStake` bug that erroneously shifts `RedeemerTag.Reward` indices!)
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
        (tx.addVoteDelegation || tx.addDelegateVote) &&
        this.core.credentialFromCvs
      ) {
        const drep = this.core.drepFromString ? this.core.drepFromString(cert.drep) : cert.drep;
        const cred = this.core.credentialFromCvs(cert.credential);
        if (tx.addVoteDelegation) {
          tx.addVoteDelegation(cred, drep);
        } else {
          tx.addDelegateVote!(cred, drep);
        }
      } else if (tx.addCertificate && this.core.makeCertificate) {
        tx.addCertificate(this.core.makeCertificate(cert), redeemer);
      } else {
        throw new Error(
          `BlazeTxAdapter: plan contains certificate (${cert.kind}) but no matching Blaze certificate builder method is configured`,
        );
      }
    }

    // 8. Withdrawals & Withdraw-Zero Redeemers
    // Pre-sort strictly by Cardano Ledger `Ord RewardAccount` (Script before VerificationKey)
    // so upstream `@blaze-cardano/tx` (which sorts by raw 28-byte hash) never lets a VK
    // withdrawal shift a Script withdrawal's `Reward` redeemer index!
    const canonicalPlanWithdrawals = [...plan.withdrawals].sort((a, b) =>
      compareLedgerRewardAccount(
        decodeRewardAccountHex(encodeRewardAccountHex(this.networkId, a.credential)),
        decodeRewardAccountHex(encodeRewardAccountHex(this.networkId, b.credential)),
      ),
    );
    for (const w of canonicalPlanWithdrawals) {
      const rewardHex = encodeRewardAccountHex(this.networkId, w.credential);
      const rewardAcc = this.core.rewardAccountFromHex(rewardHex);
      if (w.redeemer !== null) {
        tx.addWithdrawal(rewardAcc, w.lovelace, this.toBlazeDatum(w.redeemer));
      } else {
        tx.addWithdrawal(rewardAcc, w.lovelace);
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

    // Guard against silent Blaze `checkAndAlterOutput` min-UTxO ADA inflation on datum-bearing
    // CVS script outputs (whose inline datum commits to exact lovelace, e.g. SubmitRequest / State / Config).
    if (decoded.body.outputs.length < plan.outputs.length) {
      throw new Error(
        `BlazeTxAdapter: completed tx has ${decoded.body.outputs.length} outputs, fewer than planned ${plan.outputs.length}`,
      );
    }
    for (let i = 0; i < plan.outputs.length; i++) {
      const planned = plan.outputs[i]!;
      if (planned.datum !== null && planned.referenceScriptHash === null && planned.value.lovelace > 0n) {
        const actualOut = decoded.body.outputs[i]!;
        if (actualOut.value.lovelace !== planned.value.lovelace) {
          throw new Error(
            `BlazeTxAdapter: output[${i}] lovelace was silently altered from ${planned.value.lovelace} to ${actualOut.value.lovelace} (min-UTxO adjustment); increase the corresponding datum lovelace field (carryLovelace / storageLovelace / orderDeposit) so on-chain exact-value checks pass`,
          );
        }
      }
    }

    // Resolve ALL inputs & collateral inputs present in the actual built CBOR
    // (including any coin-selected wallet inputs or collateral added by Blaze during complete()).
    const utxoByKey = new Map<string, Utxo>();
    for (const [k, u] of this.knownReferenceUtxos.entries()) utxoByKey.set(k.toLowerCase(), u);
    for (const [k, u] of this.knownUtxos.entries()) utxoByKey.set(k.toLowerCase(), u);
    for (const u of plan.inputs) utxoByKey.set(outRefKey(u.ref), u);
    for (const u of plan.collateralInputs) utxoByKey.set(outRefKey(u.ref), u);
    for (const u of preseededCollateralUtxos) {
      const k = outRefKey(u.ref);
      if (!utxoByKey.has(k)) utxoByKey.set(k, u);
    }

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
      // Fail-closed reference-script spend protection: never allow a wallet coin-selector to
      // silently consume a published reference-script UTxO unless explicitly listed in plan.inputs.
      if (
        !explicitPlanInputKeys.has(k) &&
        (this.knownReferenceUtxos.has(k) || u.referenceScriptHash !== null)
      ) {
        throw new Error(
          `BlazeTxAdapter: wallet/coin-selector attempted to spend reference-script UTxO ${k} — refusing to destroy published reference script`,
        );
      }
      resolvedInputs.push(u);
    }
    // Canonical Conway `#6.258` / Cardano ledger `Ord TxIn` order matching `indexedSpendRedeemers`
    resolvedInputs.sort((a, b) => compareOutRef(a.ref, b.ref));

    const explicitPlanCollateralKeys = new Set(plan.collateralInputs.map((u) => outRefKey(u.ref)));
    const resolvedCollateralInputs: Utxo[] = [];
    for (const ref of decoded.body.collateralInputs) {
      const k = outRefKey(ref);
      const u = utxoByKey.get(k);
      if (!u) {
        throw new Error(
          `BlazeTxAdapter: failed to resolve collateral input ${k} after complete()`,
        );
      }
      if (
        !explicitPlanCollateralKeys.has(k) &&
        (this.knownReferenceUtxos.has(k) || u.referenceScriptHash !== null)
      ) {
        throw new Error(
          `BlazeTxAdapter: wallet/coin-selector attempted to spend reference-script UTxO ${k} — refusing to destroy published reference script`,
        );
      }
      resolvedCollateralInputs.push(u);
    }

    const authoritativeSpendRedeemers = decoded.witnessSet.redeemers
      .filter((r) => r.tag === "spend")
      .sort((a, b) => a.index - b.index)
      .map((r) => ({ index: r.index, redeemer: r.data }));

    // Guard against upstream @blaze-cardano/tx redeemer index corruption (e.g. lexicographic
    // `txId + index.toString()` sort when outputIndex >= 10, or mixed VK/Script withdrawal sort).
    if (plan.spendRedeemers.length > 0) {
      const spendByIdx = new Map<number, HexString>();
      for (const sr of authoritativeSpendRedeemers) {
        spendByIdx.set(sr.index, encodePlutusDataHex(sr.redeemer).toLowerCase());
      }
      const canonicalIdxByRef = new Map<string, number>();
      for (let i = 0; i < resolvedInputs.length; i++) {
        canonicalIdxByRef.set(outRefKey(resolvedInputs[i]!.ref), i);
      }
      for (const expected of plan.spendRedeemers) {
        const k = outRefKey(expected.inputRef);
        const expectedIdx = canonicalIdxByRef.get(k);
        const expectedHex = encodePlutusDataHex(expected.redeemer).toLowerCase();
        const actualHex = expectedIdx !== undefined ? spendByIdx.get(expectedIdx) : undefined;
        if (expectedIdx === undefined || actualHex !== expectedHex) {
          throw new Error(
            `BlazeTxAdapter: spend redeemer index mismatch for input ${k} at canonical index ${String(expectedIdx)} (possible upstream @blaze-cardano/tx input sorting bug on outputIndex >= 10)`,
          );
        }
      }
    }
    const plannedWithdrawRedeemers = plan.withdrawals.filter((w) => w.redeemer !== null);
    if (plannedWithdrawRedeemers.length > 0) {
      const canonicalWithdrawals = [...decoded.body.withdrawals].sort((a, b) =>
        compareLedgerRewardAccount(
          decodeRewardAccountHex(a.rewardAccountHex),
          decodeRewardAccountHex(b.rewardAccountHex),
        ),
      );
      const canonicalWithdrawIdx = new Map<string, number>();
      for (let i = 0; i < canonicalWithdrawals.length; i++) {
        canonicalWithdrawIdx.set(canonicalWithdrawals[i]!.rewardAccountHex.toLowerCase(), i);
      }
      const withdrawRedeemerByIdx = new Map<number, HexString>();
      for (const r of decoded.witnessSet.redeemers) {
        if (r.tag === "withdraw") {
          withdrawRedeemerByIdx.set(r.index, encodePlutusDataHex(r.data).toLowerCase());
        }
      }
      for (const w of plannedWithdrawRedeemers) {
        const rewardHex = encodeRewardAccountHex(this.networkId, w.credential).toLowerCase();
        const expectedIdx = canonicalWithdrawIdx.get(rewardHex);
        const expectedHex = encodePlutusDataHex(w.redeemer!).toLowerCase();
        const actualHex = expectedIdx !== undefined ? withdrawRedeemerByIdx.get(expectedIdx) : undefined;
        if (expectedIdx === undefined || actualHex !== expectedHex) {
          throw new Error(
            `BlazeTxAdapter: withdraw redeemer index mismatch for reward account ${rewardHex} at canonical index ${String(expectedIdx)} (possible upstream @blaze-cardano/tx withdrawal/cert sorting bug)`,
          );
        }
      }
    }
    const plannedCertRedeemers: { readonly index: number; readonly redeemerHex: HexString }[] = [];
    for (let i = 0; i < plan.certificates.length; i++) {
      const c = plan.certificates[i]!;
      if (c.kind === "UnregisterCredential" && c.redeemer !== null) {
        plannedCertRedeemers.push({
          index: i,
          redeemerHex: encodePlutusDataHex(c.redeemer).toLowerCase(),
        });
      }
    }
    if (plannedCertRedeemers.length > 0) {
      const certRedeemerByIdx = new Map<number, HexString>();
      const seenCertIndices = new Set<number>();
      for (const r of decoded.witnessSet.redeemers) {
        if (r.tag === "cert") {
          if (seenCertIndices.has(r.index)) {
            throw new Error(
              `BlazeTxAdapter: duplicate cert redeemer index ${r.index} (possible upstream @blaze-cardano/tx addDeregisterStake multi-cert bug)`,
            );
          }
          seenCertIndices.add(r.index);
          certRedeemerByIdx.set(r.index, encodePlutusDataHex(r.data).toLowerCase());
        }
      }
      for (const expected of plannedCertRedeemers) {
        const actualHex = certRedeemerByIdx.get(expected.index);
        if (actualHex !== expected.redeemerHex) {
          throw new Error(
            `BlazeTxAdapter: cert redeemer index mismatch at certificate[${expected.index}] (possible upstream @blaze-cardano/tx addDeregisterStake multi/mixed-cert bug)`,
          );
        }
      }
    }
    if (activePlutusMintRedeemers.length > 0) {
      const canonicalPolicies = [
        ...new Set(
          Object.keys(decoded.body.mint).map((k) => {
            const dot = k.indexOf(".");
            return (dot >= 0 ? k.slice(0, dot) : k).toLowerCase();
          }),
        ),
      ].sort();
      const canonicalPolicyIdx = new Map<string, number>();
      for (let i = 0; i < canonicalPolicies.length; i++) {
        canonicalPolicyIdx.set(canonicalPolicies[i]!, i);
      }
      const mintRedeemerByIdx = new Map<number, HexString>();
      for (const r of decoded.witnessSet.redeemers) {
        if (r.tag === "mint") {
          mintRedeemerByIdx.set(r.index, encodePlutusDataHex(r.data).toLowerCase());
        }
      }
      for (const expected of activePlutusMintRedeemers) {
        const expectedIdx = canonicalPolicyIdx.get(expected.policy);
        const actualHex = expectedIdx !== undefined ? mintRedeemerByIdx.get(expectedIdx) : undefined;
        if (expectedIdx === undefined || actualHex !== expected.redeemerHex) {
          throw new Error(
            `BlazeTxAdapter: mint redeemer index mismatch for policy ${expected.policy} at canonical index ${String(expectedIdx)}`,
          );
        }
      }
    }

    let exUnits: Readonly<Record<string, ExUnits>> = {};
    const cborExUnits: Record<string, ExUnits> = {};
    for (const r of decoded.witnessSet.redeemers) {
      cborExUnits[`${r.tag}:${r.index}`] = { mem: r.exUnits.mem, steps: r.exUnits.steps };
    }
    exUnits = cborExUnits;

    if (this.evaluateExUnitsHook) {
      exUnits = await this.evaluateExUnitsHook(txHex, plan);
    } else if (
      decoded.witnessSet.redeemers.length > 0 &&
      Object.values(cborExUnits).some((eu) => eu.mem === 0n && eu.steps === 0n) &&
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
    const bodyHash = evaluated.txBodyHash.toLowerCase();
    const built = this.builtTxs.get(bodyHash);
    if (!built) {
      throw new Error(
        `BlazeTxAdapter.signTx: unknown or expired txBodyHash ${evaluated.txBodyHash} (must be built by this adapter)`,
      );
    }
    const signed = await this.blaze.signTransaction(built);
    const txHex = signed.toCbor().toLowerCase();
    const decoded = decodeConwayTransaction(hexToBytes(txHex), { strictCanonical: false });

    if (decoded.body.rawBodyHex !== evaluated.txBodyHex.toLowerCase()) {
      throw new Error(
        "BlazeTxAdapter.signTx: wallet mutated transaction body CBOR during signing!",
      );
    }
    if (decoded.body.txBodyHash !== bodyHash) {
      throw new Error(
        `BlazeTxAdapter.signTx: wallet mutated txBodyHash (${decoded.body.txBodyHash} !== ${evaluated.txBodyHash})`,
      );
    }
    if (!decoded.isValid) {
      throw new Error("BlazeTxAdapter.signTx: wallet set is_valid = false during signing!");
    }
    const signedId = signed.getId?.();
    if (signedId !== undefined && signedId.toLowerCase() !== bodyHash) {
      throw new Error(
        `BlazeTxAdapter.signTx: signed.getId() mismatch (${signedId} !== ${evaluated.txBodyHash})`,
      );
    }

    this.signedTxs.set(bodyHash, signed);

    return {
      evaluated,
      vkeyWitnesses: decoded.witnessSet.vkeyWitnesses,
      txHex,
    };
  }

  async submitTx(signed: SignedTx): Promise<HexString> {
    const bodyHash = signed.evaluated.txBodyHash.toLowerCase();
    const blazeTx = this.signedTxs.get(bodyHash);
    if (!blazeTx) {
      throw new Error(
        `BlazeTxAdapter.submitTx: unknown or expired signed tx ${signed.evaluated.txBodyHash}`,
      );
    }
    const txHash = await this.blaze.submitTransaction(blazeTx);
    this.builtTxs.delete(bodyHash);
    this.signedTxs.delete(bodyHash);
    return txHash;
  }
}
