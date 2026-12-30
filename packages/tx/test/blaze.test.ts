import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CIP67_FT_PREFIX_HEX,
  CVS_MAGIC_HEX,
  TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX,
  blake2b224Hex,
  bytesToHex,
  compareBytes,
  compareOutRef,
  concatBytes,
  decodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  pdConstr,
  utf8ToBytes,
  type Address,
  type ConfigDatum,
  type Credential,
  type OutputReference,
  type PlutusData,
  type StateDatum,
} from "@cvs/core";
import {
  applyCip113Issuance,
  applyVaultMint,
  encodeConfigDatum,
  encodeStateDatum,
  loadCvsBlueprint,
  moduleSetFromBlueprint,
} from "@cvs/schemas";
import {
  BlazeTxAdapter,
  BoundedTtlCache,
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  assetKey,
  attachVkeyWitnessesToConwayTx,
  bech32Encode,
  buildConfigRefFromRead,
  buildConfigUtxoFromRead,
  buildFinalizeCloseTx,
  buildInitializeVaultTx,
  buildMetadataUtxoFromRead,
  buildPublishReferenceScriptTx,
  buildRegisterWithdrawScriptsTx,
  buildStateUtxoFromRead,
  buildSyncTx,
  companionCustodyAddress,
  compareLedgerRewardAccount,
  computeOutputMinLovelace,
  computeReferenceScriptMinLovelace,
  createBlazeCoreBridge,
  createMockEd25519Keypair,
  cvsPresets,
  decodeCardanoAddressHex,
  decodeConfigFromRead,
  decodeConwayTransaction,
  decodeRewardAccountHex,
  decodeStateFromRead,
  deriveWalletVerificationContextForPlan,
  encodeCardanoAddressHex,
  encodeConwayTransaction,
  encodeConwayTxOutputsCbor,
  encodeRewardAccountHex,
  expectedStateAddress,
  mergeValues,
  mkValue,
  parseOutRefString,
  posixMsToSlot,
  resolveGlobalRefsFromRead,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  wireCompanionCustodyDelta,
  wireShareSupplyDelta,
  type BlazeCoreBridge,
  type BlazeCoreModuleLike,
  type BlazeInstanceLike,
  type BlazeTransactionLike,
  type BlazeTxBuilderLike,
  type ConwayCertificateEncodeInput,
  type ConwayRedeemerEncodeInput,
  type DecodedVkeyWitness,
  type MockEd25519Keypair,
  type PlannedCertificate,
  type PlannedOutput,
  type TxPlan,
  type Utxo,
  type Value,
} from "@cvs/tx";

const bp = loadCvsBlueprint(
  readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
);
const MODS = moduleSetFromBlueprint(bp);

const H_DOMAIN = "01".repeat(32);
const H_PLB = "c1".repeat(28);
const H_PLG = "c2".repeat(28);
const H_PP = "c3".repeat(28);
const H_REG = "c4".repeat(28);
const H_SHARE_POL = "c5".repeat(28);
const H_XFER = "c7".repeat(28);
const H_USDM = "d1".repeat(28);

// Real WebCrypto Ed25519 keypairs
const KP_ADMIN = await createMockEd25519Keypair();
const KP_USER = await createMockEd25519Keypair();
const KP_FEE = await createMockEd25519Keypair();
const ALL_KEYPAIRS = [KP_ADMIN, KP_USER, KP_FEE];

const VKH_ADMIN = KP_ADMIN.vkh;
const VKH_USER = KP_USER.vkh;
const VKH_FEE = KP_FEE.vkh;

const VK_USER_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_USER },
  stakeCredential: null,
};
const VK_ADMIN_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_ADMIN },
  stakeCredential: null,
};
const VK_FEE_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_FEE },
  stakeCredential: null,
};
const PLB_USER_ADDR = {
  paymentCredential: { type: "Script" as const, hash: H_PLB },
  stakeCredential: {
    type: "Inline" as const,
    credential: { type: "VerificationKey" as const, hash: VKH_USER },
  },
};
const PLB_FEE_ADDR = {
  paymentCredential: { type: "Script" as const, hash: H_PLB },
  stakeCredential: {
    type: "Inline" as const,
    credential: { type: "VerificationKey" as const, hash: VKH_FEE },
  },
};
const CIP113_REF = {
  programmableLogicBase: H_PLB,
  programmableLogicGlobal: H_PLG,
  protocolParamsPolicy: H_PP,
  registryPolicy: H_REG,
};

const USDM_NAME_HEX = bytesToHex(utf8ToBytes("USDM"));
const USDM_KEY = assetKey(H_USDM, USDM_NAME_HEX);
const SV_USDM_SHARE_KEY = assetKey(
  H_SHARE_POL,
  CIP67_FT_PREFIX_HEX + bytesToHex(utf8ToBytes("svUSDM")),
);

interface FakeBlazeAddress {
  readonly kind: "Address";
  readonly hex: string;
}
interface FakeBlazeReward {
  readonly kind: "RewardAccount";
  readonly hex: string;
}
interface FakeBlazeData {
  readonly kind: "PlutusData";
  readonly cbor: string;
}
interface FakeBlazeValue {
  readonly kind: "Value";
  readonly lovelace: bigint;
  readonly assets: Readonly<Record<string, bigint>>;
}
interface FakeBlazeUtxo {
  readonly kind: "TxUnspentOutput";
  readonly utxo: Utxo;
  readonly ref: OutputReference;
  readonly addrHex: string;
  readonly value: Value;
}
interface FakeBlazeTxInput {
  readonly kind: "TxInput";
  readonly ref: OutputReference;
}
interface FakeBlazeResolvedRef {
  readonly kind: "ResolvedRefUtxo";
  readonly inp: FakeBlazeTxInput;
}
interface FakeBlazeCred {
  readonly kind: "Credential";
  readonly credential: Credential;
}
interface FakeBlazeCert {
  readonly kind: "Certificate";
  readonly cert: PlannedCertificate;
}
interface FakeBlazeScript {
  readonly kind: "PlutusV3Script";
  readonly cborHex: string;
}
interface FakeBlazeMetadata {
  readonly kind: "AuxiliaryData";
  readonly aux: Readonly<Record<number, unknown>>;
}

interface RecordedBlazeTx {
  inputs: { utxo: FakeBlazeUtxo; redeemer?: FakeBlazeData }[];
  refInputs: (FakeBlazeUtxo | FakeBlazeResolvedRef)[];
  collateralInputs: FakeBlazeUtxo[];
  providedScripts: FakeBlazeScript[];
  outputs: { address: Address; value: Value; datum: PlutusData | null }[];
  payAssets: { address: unknown; value: unknown }[];
  lockAssets: { address: unknown; value: unknown; datum: unknown }[];
  mints: { policy: string; assets: ReadonlyMap<string, bigint>; redeemer?: FakeBlazeData }[];
  withdrawals: { rewardAccount: FakeBlazeReward; amount: bigint; redeemer?: FakeBlazeData }[];
  certificates: { cert: ConwayCertificateEncodeInput; redeemer?: FakeBlazeData }[];
  registerStakes: FakeBlazeCred[];
  deregisterStakes: { cred: FakeBlazeCred; redeemer?: FakeBlazeData }[];
  requiredSigners: string[];
  validFrom?: bigint;
  validUntil?: bigint;
  metadata?: FakeBlazeMetadata;
}

function createFakeBlazeEnv(
  opts: {
    readonly mutateOnSign?: boolean;
    readonly keypairs?: readonly MockEd25519Keypair[];
    readonly networkId?: 0 | 1;
  } = {},
) {
  const networkId = opts.networkId ?? 0;
  const kpByVkh = new Map<string, MockEd25519Keypair>();
  for (const kp of opts.keypairs ?? ALL_KEYPAIRS) {
    kpByVkh.set(kp.vkh.toLowerCase(), kp);
  }

  const recordedBuilds: RecordedBlazeTx[] = [];
  const submittedCbors: string[] = [];
  const txSigningContext = new Map<
    string,
    {
      readonly inputs: readonly Utxo[];
      readonly collateral: readonly Utxo[];
      readonly rec: RecordedBlazeTx;
    }
  >();
  let resolveRefCalls = 0;
  let evaluateCalls = 0;

  const core: BlazeCoreBridge = {
    addressFromHex: (hex): FakeBlazeAddress => ({ kind: "Address", hex }),
    rewardAccountFromHex: (hex): FakeBlazeReward => ({ kind: "RewardAccount", hex }),
    plutusDataFromCbor: (cbor): FakeBlazeData => ({ kind: "PlutusData", cbor }),
    policyIdFromHex: (policy) => ({ kind: "PolicyId", policy }),
    assetNameFromHex: (name) => ({ kind: "AssetName", name }),
    keyHashFromHex: (vkh) => ({ kind: "Ed25519KeyHashHex", vkh }),
    slotFromBigInt: (slot) => Number(slot),
    credentialFromCvs: (credential): FakeBlazeCred => ({ kind: "Credential", credential }),
    plutusV3ScriptFromHex: (cborHex): FakeBlazeScript => ({ kind: "PlutusV3Script", cborHex }),
    makeValue: (value): FakeBlazeValue => ({
      kind: "Value",
      lovelace: value.lovelace,
      assets: value.assets,
    }),
    makeTxInput: (ref): FakeBlazeTxInput => ({ kind: "TxInput", ref }),
    makeTxUnspentOutput: (utxo, netId): FakeBlazeUtxo => ({
      kind: "TxUnspentOutput",
      utxo,
      ref: utxo.ref,
      addrHex: encodeCardanoAddressHex(netId, utxo.address),
      value: utxo.value,
    }),
    fromBlazeUnspentOutput: (raw) => (raw as FakeBlazeUtxo).utxo,
    makeCertificate: (cert): FakeBlazeCert => ({ kind: "Certificate", cert }),
    makeMetadata: (aux): FakeBlazeMetadata => ({ kind: "AuxiliaryData", aux }),
  };

  const toSlotBigInt = (slot: unknown): bigint => {
    if (typeof slot === "bigint") return slot;
    if (typeof slot === "number") return BigInt(slot);
    throw new Error(`Unsupported fake Blaze slot: ${String(slot)}`);
  };

  const blaze: BlazeInstanceLike = {
    provider: {
      async getParameters() {
        return {
          minFeeCoefficient: 44,
          minFeeConstant: 155_381,
          maxTxSize: 16_384,
          collateralPercentage: 150,
          coinsPerUtxoByte: 4_310,
        };
      },
      async resolveUnspentOutputs(inputs) {
        resolveRefCalls++;
        return inputs.map((inp): FakeBlazeResolvedRef => ({
          kind: "ResolvedRefUtxo",
          inp: inp as FakeBlazeTxInput,
        }));
      },
      async evaluateTransaction() {
        evaluateCalls++;
        return {
          "withdraw:0": { mem: 1_850_000n, steps: 610_000_000n },
          "mint:0": { mem: 920_000n, steps: 290_000_000n },
        };
      },
    },
    newTransaction(): BlazeTxBuilderLike {
      const rec: RecordedBlazeTx = {
        inputs: [],
        refInputs: [],
        collateralInputs: [],
        providedScripts: [],
        outputs: [],
        payAssets: [],
        lockAssets: [],
        mints: [],
        withdrawals: [],
        certificates: [],
        registerStakes: [],
        deregisterStakes: [],
        requiredSigners: [],
      };
      const builder: BlazeTxBuilderLike = {
        addInput(utxo, redeemer) {
          rec.inputs.push({
            utxo: utxo as FakeBlazeUtxo,
            redeemer: redeemer as FakeBlazeData | undefined,
          });
          return builder;
        },
        addReferenceInput(utxo) {
          rec.refInputs.push(utxo as FakeBlazeUtxo | FakeBlazeResolvedRef);
          return builder;
        },
        provideScript(script) {
          rec.providedScripts.push(script as FakeBlazeScript);
          return builder;
        },
        provideCollateral(utxos) {
          for (const u of utxos) {
            rec.collateralInputs.push(u as FakeBlazeUtxo);
          }
          return builder;
        },
        payAssets(address, value) {
          rec.payAssets.push({ address, value });
          const addr = decodeCardanoAddressHex((address as FakeBlazeAddress).hex).address;
          const v = value as FakeBlazeValue;
          rec.outputs.push({ address: addr, value: mkValue(v.lovelace, v.assets), datum: null });
          return builder;
        },
        lockAssets(address, value, datum) {
          rec.lockAssets.push({ address, value, datum });
          const addr = decodeCardanoAddressHex((address as FakeBlazeAddress).hex).address;
          const v = value as FakeBlazeValue;
          const pd = decodePlutusData(hexToBytes((datum as FakeBlazeData).cbor));
          rec.outputs.push({ address: addr, value: mkValue(v.lovelace, v.assets), datum: pd });
          return builder;
        },
        addMint(policy, assets, redeemer) {
          const polHex = (policy as { policy: string }).policy;
          const mapped = new Map<string, bigint>();
          for (const [k, q] of assets.entries()) {
            mapped.set((k as { name: string }).name, q);
          }
          rec.mints.push({
            policy: polHex,
            assets: mapped,
            redeemer: redeemer as FakeBlazeData | undefined,
          });
          return builder;
        },
        addWithdrawal(rewardAccount, amount, redeemer) {
          rec.withdrawals.push({
            rewardAccount: rewardAccount as FakeBlazeReward,
            amount,
            redeemer: redeemer as FakeBlazeData | undefined,
          });
          return builder;
        },
        addRegisterStake(credential) {
          const cred = credential as FakeBlazeCred;
          rec.registerStakes.push(cred);
          rec.certificates.push({
            cert: { kind: "RegisterCredential", credential: cred.credential },
          });
          return builder;
        },
        addDeregisterStake(credential, redeemer) {
          const cred = credential as FakeBlazeCred;
          const red = redeemer as FakeBlazeData | undefined;
          rec.deregisterStakes.push({ cred, redeemer: red });
          rec.certificates.push({
            cert: { kind: "UnregisterCredential", credential: cred.credential },
            redeemer: red,
          });
          return builder;
        },
        addCertificate(cert, redeemer) {
          const raw = (cert as FakeBlazeCert).cert;
          rec.certificates.push({
            cert: raw,
            redeemer: redeemer as FakeBlazeData | undefined,
          });
          return builder;
        },
        addRequiredSigner(vkh) {
          rec.requiredSigners.push((vkh as { vkh: string }).vkh);
          return builder;
        },
        setValidFrom(slot) {
          rec.validFrom = toSlotBigInt(slot);
          return builder;
        },
        setValidUntil(slot) {
          rec.validUntil = toSlotBigInt(slot);
          return builder;
        },
        setMetadata(metadata) {
          rec.metadata = metadata as FakeBlazeMetadata;
          return builder;
        },
        async complete(): Promise<BlazeTransactionLike> {
          recordedBuilds.push(rec);

          // Simulate real Blaze calling provider.evaluateTransaction during complete()
          await blaze.provider.evaluateTransaction?.({ toCbor: () => "" });

          const sortedInputs = [...rec.inputs].sort((a, b) =>
            compareOutRef(a.utxo.ref, b.utxo.ref),
          );
          const sortedCollateral = [...rec.collateralInputs].sort((a, b) =>
            compareOutRef(a.ref, b.ref),
          );
          const refOutRefs: OutputReference[] = rec.refInputs.map((r) =>
            r.kind === "TxUnspentOutput" ? r.ref : r.inp.ref,
          );

          const redeemers: ConwayRedeemerEncodeInput[] = [];
          sortedInputs.forEach((entry, idx) => {
            if (entry.redeemer) {
              redeemers.push({
                tag: "spend",
                index: idx,
                data: decodePlutusData(hexToBytes(entry.redeemer.cbor)),
                exUnits: { mem: 1_100_000n, steps: 320_000_000n },
              });
            }
          });

          const mintByPolicy = new Map<
            string,
            { tokens: Record<string, bigint>; redeemer?: FakeBlazeData }
          >();
          for (const m of rec.mints) {
            const pol = m.policy.toLowerCase();
            const existing = mintByPolicy.get(pol) ?? { tokens: {} };
            for (const [name, q] of m.assets.entries()) {
              if (q !== 0n) existing.tokens[name] = (existing.tokens[name] ?? 0n) + q;
            }
            if (m.redeemer) existing.redeemer = m.redeemer;
            mintByPolicy.set(pol, existing);
          }
          const sortedMints = [...mintByPolicy.entries()]
            .filter(([, v]) => Object.values(v.tokens).some((q) => q !== 0n))
            .map(([policy, v]) => ({ policy, polBytes: hexToBytes(policy), ...v }))
            .sort((a, b) => compareBytes(a.polBytes, b.polBytes));
          sortedMints.forEach((entry, idx) => {
            if (entry.redeemer) {
              redeemers.push({
                tag: "mint",
                index: idx,
                data: decodePlutusData(hexToBytes(entry.redeemer.cbor)),
                exUnits: { mem: 920_000n, steps: 290_000_000n },
              });
            }
          });

          rec.certificates.forEach((c, idx) => {
            if (c.redeemer) {
              redeemers.push({
                tag: "cert",
                index: idx,
                data: decodePlutusData(hexToBytes(c.redeemer.cbor)),
                exUnits: { mem: 600_000n, steps: 200_000_000n },
              });
            }
          });

          const sortedWithdrawals = [...rec.withdrawals]
            .map((w) => {
              const decoded = decodeRewardAccountHex(w.rewardAccount.hex);
              return {
                ...w,
                networkId: decoded.networkId,
                credential: decoded.credential,
                cred: decoded.credential,
                rewardBytes: hexToBytes(w.rewardAccount.hex),
              };
            })
            .sort(compareLedgerRewardAccount);
          sortedWithdrawals.forEach((entry, idx) => {
            if (entry.redeemer) {
              redeemers.push({
                tag: "withdraw",
                index: idx,
                data: decodePlutusData(hexToBytes(entry.redeemer.cbor)),
                exUnits: { mem: 1_850_000n, steps: 610_000_000n },
              });
            }
          });

          const encoded = encodeConwayTransaction({
            body: {
              networkId,
              includeNetworkId: true,
              inputs: sortedInputs.map((e) => e.utxo.ref),
              outputs: rec.outputs,
              feeLovelace: 412_345n,
              validityIntervalStart: rec.validFrom ?? null,
              ttl: rec.validUntil ?? null,
              certificates: rec.certificates.map((c) => c.cert),
              withdrawals: sortedWithdrawals.map((w) => ({
                credential: w.cred,
                lovelace: w.amount,
              })),
              mints: sortedMints.map((m) => ({ policy: m.policy, tokens: m.tokens })),
              collateralInputs: sortedCollateral.map((c) => c.ref),
              requiredSigners: rec.requiredSigners,
              referenceInputs: refOutRefs,
            },
            witnessSet: {
              redeemers,
              plutusV3Scripts: rec.providedScripts.map((s) => hexToBytes(s.cborHex)),
            },
            isValid: true,
            auxiliaryData: rec.metadata?.aux ?? null,
          });

          txSigningContext.set(encoded.txBodyHash, {
            inputs: sortedInputs.map((e) => e.utxo.utxo),
            collateral: sortedCollateral.map((c) => c.utxo),
            rec,
          });

          return {
            toCbor: () => encoded.txHex,
            getId: () => encoded.txBodyHash,
            body: () => ({ toCbor: () => encoded.txBodyHex, fee: () => 412_345n }),
          };
        },
      };
      return builder;
    },
    async signTransaction(tx): Promise<BlazeTransactionLike> {
      const origCbor = tx.toCbor();
      const dec = decodeConwayTransaction(hexToBytes(origCbor), { strictCanonical: false });
      const ctx = txSigningContext.get(dec.body.txBodyHash);

      if (opts.mutateOnSign) {
        // Malicious wallet mutates txBody CBOR (e.g. fee bumped by 1 lovelace) AND omits body() & getId()!
        const mutated = encodeConwayTransaction({
          body: {
            networkId,
            includeNetworkId: true,
            inputs: dec.body.inputs,
            outputs: dec.body.outputs.map((o) => ({
              address: o.address,
              value: o.value,
              datum: o.inlineDatum,
            })),
            feeLovelace: dec.body.feeLovelace + 1n,
            validityIntervalStart: dec.body.validityIntervalStart,
            ttl: dec.body.ttl,
            certificates: dec.body.certificates.filter(
              (c): c is Exclude<typeof c, { readonly kind: "Other" }> => c.kind !== "Other",
            ),
            withdrawals: dec.body.withdrawals.map((w) => ({
              credential: w.credential,
              lovelace: w.lovelace,
            })),
            collateralInputs: dec.body.collateralInputs,
            requiredSigners: dec.body.requiredSigners,
            referenceInputs: dec.body.referenceInputs,
          },
          isValid: true,
        });
        // Intentionally omit body() and getId() to verify BlazeTxAdapter parses signed.toCbor() directly!
        return {
          toCbor: () => mutated.txHex,
        };
      }

      const requiredVkhs = new Set<string>();
      for (const s of dec.body.requiredSigners) requiredVkhs.add(s.toLowerCase());
      for (const inp of ctx?.inputs ?? []) {
        if (inp.address.paymentCredential.type === "VerificationKey") {
          requiredVkhs.add(inp.address.paymentCredential.hash.toLowerCase());
        }
      }
      for (const col of ctx?.collateral ?? []) {
        if (col.address.paymentCredential.type === "VerificationKey") {
          requiredVkhs.add(col.address.paymentCredential.hash.toLowerCase());
        }
      }
      for (const wd of dec.body.withdrawals) {
        if (wd.credential.type === "VerificationKey") {
          requiredVkhs.add(wd.credential.hash.toLowerCase());
        }
      }

      const msg = hexToBytes(dec.body.txBodyHash);
      const witnesses: DecodedVkeyWitness[] = [];
      for (const vkh of [...requiredVkhs].sort()) {
        const kp = kpByVkh.get(vkh);
        if (!kp) {
          throw new Error(`FakeBlazeEnv.signTransaction: missing Ed25519 keypair for ${vkh}`);
        }
        const sig = await kp.sign(msg);
        witnesses.push({ vkeyHex: kp.vkeyHex, signatureHex: bytesToHex(sig) });
      }

      const signedBytes = attachVkeyWitnessesToConwayTx(hexToBytes(origCbor), witnesses);
      return {
        toCbor: () => bytesToHex(signedBytes),
        getId: () => dec.body.txBodyHash,
      };
    },
    async submitTransaction(tx) {
      submittedCbors.push(tx.toCbor());
      return tx.getId?.() ?? decodeConwayTransaction(hexToBytes(tx.toCbor())).body.txBodyHash;
    },
  };

  return {
    blaze,
    core,
    recordedBuilds,
    submittedCbors,
    getResolveRefCalls: () => resolveRefCalls,
    getEvaluateCalls: () => evaluateCalls,
  };
}

describe("@cvs/tx BlazeTxAdapter (CIP-19 helpers + full CIP-113 Blaze flow)", () => {
  it("encodes CIP-19 Shelley/Conway addresses, reward accounts, and slot numbers accurately", () => {
    // Enterprise VK on Preprod (network 0): header = 0x60
    const entVk = encodeCardanoAddressHex(0, VK_USER_ADDR);
    assert.equal(entVk, `60${VKH_USER}`);
    // Base Script/VK on Mainnet (network 1): header = 0x11
    const basePlb = encodeCardanoAddressHex(1, PLB_USER_ADDR);
    assert.equal(basePlb, `11${H_PLB}${VKH_USER}`);
    // Script reward account on Mainnet: header = 0xf1
    const rewScript = encodeRewardAccountHex(1, { type: "Script", hash: MODS.syncLogic! });
    assert.equal(rewScript, `f1${MODS.syncLogic}`);
    // Key reward account on Preprod: header = 0xe0
    const rewKey = encodeRewardAccountHex(0, { type: "VerificationKey", hash: VKH_USER });
    assert.equal(rewKey, `e0${VKH_USER}`);

    // Slot conversion on Preprod
    const slot = posixMsToSlot(1655769600000n + 10_000n, CARDANO_SLOT_CONFIGS.preprod);
    assert.equal(slot, 86410n);
  });

  it("executes full CIP-113 Vault Genesis + Sync Deposit through BlazeTxAdapter with real Conway CBOR, slot snapping, and Ed25519 witness binding", async () => {
    const seedUtxo: Utxo = {
      ref: { transactionId: "11".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    // Derive REAL Plutus V3 vaultId & cip113_issuance hashes via @cvs/schemas UPLC applier!
    const vaultMintScript = applyVaultMint(bp, seedUtxo.ref);
    const vaultId = vaultMintScript.hash;
    const cip113IssuanceScript = applyCip113Issuance(bp, vaultId);
    assert.equal(vaultId.length, 56);
    assert.equal(cip113IssuanceScript.hash.length, 56);

    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic: cip113IssuanceScript.hash,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
    });

    const env = createFakeBlazeEnv({ keypairs: ALL_KEYPAIRS, networkId: 0 });
    const adapter = new BlazeTxAdapter({
      blaze: env.blaze,
      core: env.core,
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });

    const pparams = await adapter.getProtocolParameters();
    assert.equal(pparams.maxTxSize, 16_384);

    // 1. CIP-113 Vault Genesis with BlazeTxAdapter -> verifyWalletEffects + real Ed25519 verifySignedWitnessBinding
    const initPlan = buildInitializeVaultTx({
      vaultId,
      seedUtxo,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
    });
    const evaluatedInit = await adapter.buildAndEvaluate(initPlan);
    assert.equal(env.getEvaluateCalls(), 1);
    assert.equal(evaluatedInit.feeLovelace, 412_345n);
    assert.ok(evaluatedInit.exUnits["withdraw:0"]);

    // Verify recorded Blaze builder calls (including real Blaze addRegisterStake!)
    const recInit = env.recordedBuilds[0]!;
    assert.equal(recInit.inputs.length, 1);
    assert.equal(recInit.lockAssets.length, 2); // Config + State inline datums
    assert.equal(recInit.payAssets.length, 1); // CIP-113 companion custody UTxO (datumless)
    assert.equal(recInit.mints.length, 1); // vault_mint config + state NFTs
    assert.equal(recInit.withdrawals.length, 1); // config_guard withdraw-zero
    assert.equal(recInit.registerStakes.length, 1); // addRegisterStake(Script(vaultId))
    assert.equal(recInit.certificates.length, 1);

    const approvalInit = verifyWalletEffects(evaluatedInit, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawalScripts: [MODS.configGuard],
      expectedMint: {
        [assetKey(vaultId, TOKEN_CONFIG_HEX)]: 1n,
        [assetKey(vaultId, TOKEN_STATE_HEX)]: 1n,
      },
      allowedSigners: [],
      allowedCertificates: [
        { kind: "RegisterCredential", credential: { type: "Script", hash: vaultId } },
      ],
      networkId: 0,
    });
    assert.equal(approvalInit.userNetDeltas.lovelace, -20_000_000n);
    assert.deepEqual(approvalInit.requiredKeyHashes, [VKH_ADMIN]);

    const signedInit = await adapter.signTx(evaluatedInit);
    await verifySignedWitnessBinding(approvalInit, signedInit);
    const txHash = await adapter.submitTx(signedInit);
    assert.equal(txHash, evaluatedInit.txBodyHash);
    assert.equal(env.submittedCbors.length, 1);

    // 2. CIP-113 Sync Deposit through BlazeTxAdapter with unsorted inputs, slotConfig snapping & unaligned rejection
    const configDatum: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId,
      factoryPolicy: null,
      seed: seedUtxo.ref,
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    const stateDatum: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId,
      configVersion: 1n,
      sequence: 0n,
      idleAssets: 0n,
      economicSupply: 0n,
      storageLovelace: 3_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: {
        owedFees: 0n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: 0n,
        hwmNum: 1n,
        hwmDen: 1n,
      },
      managed: null,
      epoch: null,
    };
    const configRef = { transactionId: "aa".repeat(32), outputIndex: 0 };
    // stateUtxo address matches configDatum.terms.stakeRef (valid on-chain!)
    const stateUtxo: Utxo = {
      ref: { transactionId: "ff".repeat(32), outputIndex: 1 }, // intentionally sorts AFTER user input "05"
      address: expectedStateAddress(configDatum),
      value: mkValue(3_000_000n, { [assetKey(vaultId, TOKEN_STATE_HEX)]: 1n }),
      datum: encodeStateDatum(stateDatum),
      referenceScriptHash: null,
    };
    const userUtxo: Utxo = {
      ref: { transactionId: "05".repeat(32), outputIndex: 0 },
      address: PLB_USER_ADDR,
      value: mkValue(5_000_000n, { [USDM_KEY]: 1_000_000n }),
      datum: null,
      referenceScriptHash: null,
    };
    const userColUtxo: Utxo = {
      ref: { transactionId: "02".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(3_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const custodyUtxo: Utxo = {
      ref: { transactionId: "88".repeat(32), outputIndex: 2 },
      address: companionCustodyAddress(H_PLB, vaultId),
      value: mkValue(2_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    // Without slotConfig: unaligned ms timestamps MUST be rejected by BlazeTxAdapter!
    const unalignedSyncPlan = buildSyncTx({
      config: configDatum,
      configRef,
      stateUtxo,
      state: stateDatum,
      userInputs: [userUtxo],
      companionCustodyInputs: [custodyUtxo],
      receiver: PLB_USER_ADDR,
      op: { kind: "Deposit", grossAssets: 1_000_000n, minShares: 900_000n },
      txLower: 1_700_000_001_357n,
      txUpper: 1_700_000_600_888n,
    });
    await assert.rejects(
      () => adapter.buildAndEvaluate(unalignedSyncPlan),
      /not aligned to slotLengthMs/,
    );

    // With slotConfig: CARDANO_SLOT_CONFIGS.preprod -> snapped inward cleanly (ceil/floor) & accepted by BlazeTxAdapter!
    const syncPlan = buildSyncTx({
      config: configDatum,
      configRef,
      stateUtxo,
      state: stateDatum,
      userInputs: [userUtxo],
      companionCustodyInputs: [custodyUtxo],
      receiver: PLB_USER_ADDR,
      op: { kind: "Deposit", grossAssets: 1_000_000n, minShares: 900_000n },
      txLower: 1_700_000_001_357n,
      txUpper: 1_700_000_600_888n,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    assert.equal(syncPlan.validityRange.validFrom, 1_700_000_002_000n);
    assert.equal(syncPlan.validityRange.validTo, 1_700_000_600_000n);

    const evaluatedSync = await adapter.buildAndEvaluate({
      ...syncPlan,
      collateralInputs: [userColUtxo],
    });
    // Provider resolved the uncached configRef (1 call for the unaligned attempt? No, validation ran before/after? Wait: referenceInputs resolved before validityRange check!)
    assert.ok(env.getResolveRefCalls() >= 1);
    // Inputs MUST be canonicalized: "05...#0" < "88...#2" < "ff...#1"
    assert.equal(evaluatedSync.sortedInputs[0]!.ref.transactionId, "05".repeat(32));
    assert.equal(evaluatedSync.sortedInputs[1]!.ref.transactionId, "88".repeat(32));
    assert.equal(evaluatedSync.sortedInputs[2]!.ref.transactionId, "ff".repeat(32));
    // Spend redeemer for stateUtxo must sit at sorted index 2!
    const stateRedeemer = evaluatedSync.indexedSpendRedeemers.find((r) => r.index === 2);
    assert.ok(stateRedeemer);

    const recSync = env.recordedBuilds[1]!;
    assert.equal(recSync.collateralInputs.length, 1);
    assert.ok(recSync.validFrom !== undefined && recSync.validUntil !== undefined);
    assert.ok(recSync.validUntil > recSync.validFrom);
    // Withdraw-zero scripts: syncLogic + vaultId (companion custody stake auth) + cip113Global + cip113Issuance
    assert.equal(recSync.withdrawals.length, 4);
    const rewHexes = recSync.withdrawals.map((w) => w.rewardAccount.hex);
    assert.ok(rewHexes.includes(`f0${MODS.syncLogic}`));
    assert.ok(rewHexes.includes(`f0${vaultId}`));
    assert.ok(rewHexes.includes(`f0${H_PLG}`));
    assert.ok(rewHexes.includes(`f0${cip113IssuanceScript.hash}`));

    // Full Conway pre-signing verification + real WebCrypto Ed25519 witness binding on CIP-113 Sync Deposit!
    // gross=1_000_000, entryBps=50 -> feeOnTotal=ceil(1_000_000 * 50 / 10_050)=4_976, net=995_024 -> shares=995_024_000
    const approvalSync = verifyWalletEffects(evaluatedSync, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawZeroScripts: [MODS.syncLogic!, vaultId, H_PLG, cip113IssuanceScript.hash],
      expectedMint: { [SV_USDM_SHARE_KEY]: 995_024_000n },
      allowedSigners: [],
      networkId: 0,
    });
    assert.equal(approvalSync.userNetDeltas.lovelace, -3_000_000n);
    assert.equal(approvalSync.userNetDeltas[USDM_KEY], -1_000_000n);
    assert.equal(approvalSync.userNetDeltas[SV_USDM_SHARE_KEY], 995_024_000n);
    assert.deepEqual(approvalSync.requiredKeyHashes, [VKH_USER]);

    const signedSync = await adapter.signTx(evaluatedSync);
    await verifySignedWitnessBinding(approvalSync, signedSync);
    const syncTxHash = await adapter.submitTx(signedSync);
    assert.equal(syncTxHash, evaluatedSync.txBodyHash);
  });

  it("rejects a malicious wallet that mutates txBody CBOR inside signed.toCbor() even when body()/getId() are omitted", async () => {
    const seedUtxo: Utxo = {
      ref: { transactionId: "44".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(15_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const vaultId = applyVaultMint(bp, seedUtxo.ref).hash;
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: VK_FEE_ADDR,
    });
    const plan = buildInitializeVaultTx({
      vaultId,
      seedUtxo,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      metadata: {
        name: "Steer ADA Sync Vault",
        description: "CVS-3 ADA Vault",
        ticker: "svADA",
        decimals: 6,
        logo: "ipfs://QmExampleLogo",
        vaultId,
        underlying: { kind: "Ada" },
        factoryPolicy: null,
      },
    });

    const badEnv = createFakeBlazeEnv({ mutateOnSign: true, keypairs: ALL_KEYPAIRS, networkId: 0 });
    const adapter = new BlazeTxAdapter({
      blaze: badEnv.blaze,
      core: badEnv.core,
      networkId: 0,
    });
    const evaluated = await adapter.buildAndEvaluate(plan);
    await assert.rejects(() => adapter.signTx(evaluated), /mutated transaction body/);
  });

  it("Round-2 Blaze fixes: Bech32 RewardAccount & PoolId, makeMetadata Map/bigint, scriptRef & knownReferenceUtxos bypass, addVoteDelegation, empty mint skip, collateral fail-closed, ExUnits fallback, and cache normalization", async () => {
    // 1. createBlazeCoreBridge: Bech32 RewardAccount, PoolId, makeMetadata, setScriptRef
    const seenRewardArgs: string[] = [];
    const seenPoolArgs: string[] = [];
    const seenPoolFromKeyHash: string[] = [];
    let capturedMetaMap: Map<bigint, unknown> | undefined;
    let capturedScriptRef: unknown;

    const makeCore = (withFromKeyHash: boolean): BlazeCoreModuleLike => {
      const poolFn = Object.assign(
        (bech32: string) => {
          seenPoolArgs.push(bech32);
          return { kind: "PoolId", bech32 };
        },
        withFromKeyHash
          ? {
              fromKeyHash(hex: string) {
                seenPoolFromKeyHash.push(hex);
                return { kind: "PoolIdFromKeyHash", hex };
              },
            }
          : {},
      );
      return {
        Address: { fromBytes: (hex) => ({ toBytes: () => hex }) },
        RewardAccount: (bech32) => {
          seenRewardArgs.push(bech32);
          return { kind: "RewardAccount", bech32 };
        },
        PlutusData: { fromCbor: (hex) => ({ toCbor: () => hex }) },
        PolicyId: (hex) => hex,
        AssetName: (hex) => hex,
        AssetId: (hex) => hex,
        Ed25519KeyHashHex: (hex) => hex,
        TransactionId: (hex) => hex,
        Slot: (n) => n,
        PoolId: poolFn,
        Value: class {
          readonly c: bigint;
          readonly m?: Map<unknown, bigint>;
          constructor(c: bigint, m?: Map<unknown, bigint>) {
            this.c = c;
            this.m = m;
          }
          coin() {
            return this.c;
          }
          multiasset() {
            return this.m;
          }
        },
        TransactionInput: class {
          readonly t: unknown;
          readonly i: bigint;
          constructor(t: unknown, i: bigint) {
            this.t = t;
            this.i = i;
          }
          transactionId() {
            return String(this.t);
          }
          index() {
            return this.i;
          }
        },
        TransactionOutput: class {
          readonly a: unknown;
          readonly v: unknown;
          constructor(a: unknown, v: unknown) {
            this.a = a;
            this.v = v;
          }
          setScriptRef(s: unknown) {
            capturedScriptRef = s;
          }
          address() {
            return this.a;
          }
          amount() {
            return this.v;
          }
        },
        TransactionUnspentOutput: class {
          readonly i: unknown;
          readonly o: unknown;
          constructor(i: unknown, o: unknown) {
            this.i = i;
            this.o = o;
          }
          input() {
            return this.i;
          }
          output() {
            return this.o;
          }
        },
        Credential: { fromCore: (c) => ({ kind: "Credential", ...c }) },
        PlutusV3Script: class {
          readonly cborHex: string;
          constructor(h: string) {
            this.cborHex = h;
          }
        },
        Script: { newPlutusV3Script: (s) => ({ kind: "PlutusV3Wrapper", s }) },
        Metadata: {
          fromCore(map) {
            capturedMetaMap = map;
            return { kind: "Metadata", map };
          },
        },
        DRep: {
          fromCore(core) {
            return { kind: "DRep", core };
          },
        },
      };
    };

    const bridgeBech32Pool = createBlazeCoreBridge(makeCore(false));
    const bridgeKeyHashPool = createBlazeCoreBridge(makeCore(true));

    // RewardAccount Bech32 encoding: testnet -> stake_test1..., mainnet -> stake1...
    bridgeBech32Pool.rewardAccountFromHex("e0337b62cfff6403a06a3acbc34f8c46003c69fe79a3628cefa9c47251");
    bridgeBech32Pool.rewardAccountFromHex("e1337b62cfff6403a06a3acbc34f8c46003c69fe79a3628cefa9c47251");
    assert.deepEqual(seenRewardArgs, [
      "stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn",
      "stake1uyehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gh6ffgw",
    ]);

    // PoolId: prefers Core.PoolId.fromKeyHash, falls back to Core.PoolId("pool1...")
    const poolHex = "ab".repeat(28);
    bridgeBech32Pool.poolIdFromHex!(poolHex);
    assert.deepEqual(seenPoolArgs, [bech32Encode("pool", hexToBytes(poolHex))]);
    assert.ok(seenPoolArgs[0]!.startsWith("pool1"));
    bridgeKeyHashPool.poolIdFromHex!(poolHex.toUpperCase());
    assert.deepEqual(seenPoolFromKeyHash, [poolHex]);

    // makeMetadata: recursively converts plain objects -> Map, safe integer numbers -> bigint
    const rawBytes = new Uint8Array([0xde, 0xad]);
    bridgeBech32Pool.makeMetadata!({
      721: {
        version: 2,
        items: [10, "ok", rawBytes, { nestedNum: 42 }],
      },
    });
    assert.ok(capturedMetaMap instanceof Map);
    const meta721 = capturedMetaMap!.get(721n) as Map<unknown, unknown>;
    assert.ok(meta721 instanceof Map);
    assert.equal(meta721.get("version"), 2n);
    const items = meta721.get("items") as unknown[];
    assert.equal(items[0], 10n);
    assert.equal(items[1], "ok");
    assert.equal(items[2], rawBytes);
    assert.ok(items[3] instanceof Map);
    assert.equal((items[3] as Map<unknown, unknown>).get("nestedNum"), 42n);

    // makeTxUnspentOutput attaches referenceScriptCbor via out.setScriptRef
    const scriptCbor = "4e4d01000033222220051200120011";
    const scriptCborHash = blake2b224Hex(
      concatBytes([new Uint8Array([0x03]), hexToBytes(scriptCbor)]),
    );
    const refUtxoWithScript: Utxo = {
      ref: { transactionId: "a1".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(2_000_000n),
      datum: null,
      referenceScriptHash: scriptCborHash,
      referenceScriptCbor: scriptCbor,
    };
    bridgeBech32Pool.makeTxUnspentOutput(refUtxoWithScript, 0);
    const sr = capturedScriptRef as { kind: string; s: { cborHex: string } };
    assert.equal(sr.kind, "PlutusV3Wrapper");
    assert.equal(sr.s.cborHex, scriptCbor);

    // 2. BlazeTxAdapter behaviors: knownReferenceUtxos scriptRef bypass, addVoteDelegation,
    //    empty mint skip, collateral fail-closed, ExUnits fallback fix, case-insensitive txBodyHash
    const refUtxoMissingCbor: Utxo = {
      ref: { transactionId: "a2".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(2_000_000n),
      datum: null,
      referenceScriptHash: "dd".repeat(28),
      // intentionally missing referenceScriptCbor -> MUST resolve from provider!
    };
    const refUtxoDataOnly: Utxo = {
      ref: { transactionId: "a3".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(2_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const userIn: Utxo = {
      ref: { transactionId: "b1".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const resolvedRefIds: string[] = [];
    const builderCalls: string[] = [];
    let evaluateCallCount = 0;
    let completeMode: "no-redeemers" | "nonzero-exunits" | "zero-exunits" = "no-redeemers";
    let omitProvideCollateral = false;

    const customBlaze: BlazeInstanceLike = {
      provider: {
        async getParameters() {
          return {};
        },
        async resolveUnspentOutputs(inputs) {
          for (const i of inputs) {
            const inp = i as { transactionId(): string; index(): bigint };
            resolvedRefIds.push(`${inp.transactionId()}#${Number(inp.index())}`);
          }
          return inputs.map((i) => ({ resolved: i }));
        },
        async evaluateTransaction() {
          evaluateCallCount++;
          return { "withdraw:0": { mem: 123_456n, steps: 987_654n } };
        },
      },
      newTransaction(): BlazeTxBuilderLike {
        const b: BlazeTxBuilderLike = {
          addInput() {
            builderCalls.push("addInput");
            return b;
          },
          addReferenceInput() {
            builderCalls.push("addReferenceInput");
            return b;
          },
          payAssets() {
            builderCalls.push("payAssets");
            return b;
          },
          lockAssets() {
            builderCalls.push("lockAssets");
            return b;
          },
          addMint() {
            builderCalls.push("addMint");
            return b;
          },
          addWithdrawal() {
            builderCalls.push("addWithdrawal");
            return b;
          },
          addRequiredSigner() {
            builderCalls.push("addRequiredSigner");
            return b;
          },
          addVoteDelegation() {
            builderCalls.push("addVoteDelegation");
            return b;
          },
          addDelegateVote() {
            builderCalls.push("addDelegateVote");
            return b;
          },
          ...(omitProvideCollateral
            ? {}
            : {
                provideCollateral() {
                  builderCalls.push("provideCollateral");
                  return b;
                },
              }),
          async complete(): Promise<BlazeTransactionLike> {
            const redeemers: ConwayRedeemerEncodeInput[] =
              completeMode === "no-redeemers"
                ? []
                : completeMode === "nonzero-exunits"
                  ? [
                      {
                        tag: "withdraw",
                        index: 0,
                        data: { kind: "int", value: 0n },
                        exUnits: { mem: 777n, steps: 888n },
                      },
                    ]
                  : [
                      {
                        tag: "withdraw",
                        index: 0,
                        data: { kind: "int", value: 0n },
                        exUnits: { mem: 0n, steps: 0n },
                      },
                    ];
            const enc = encodeConwayTransaction({
              body: {
                networkId: 0,
                inputs: [userIn.ref],
                outputs: [{ address: VK_USER_ADDR, value: mkValue(9_650_000n) }],
                feeLovelace: 350_000n,
              },
              witnessSet: { redeemers },
            });
            return { toCbor: () => enc.txHex, getId: () => enc.txBodyHash };
          },
        };
        return b;
      },
      async signTransaction(tx) {
        return tx;
      },
      async submitTransaction(tx) {
        return tx.getId!();
      },
    };

    const customAdapter = new BlazeTxAdapter({
      blaze: customBlaze,
      core: bridgeBech32Pool,
      networkId: 0,
      knownReferenceUtxos: new Map([
        [`${refUtxoWithScript.ref.transactionId}#0`, refUtxoWithScript],
        [`${refUtxoMissingCbor.ref.transactionId}#0`, refUtxoMissingCbor],
        [`${refUtxoDataOnly.ref.transactionId}#0`, refUtxoDataOnly],
      ]),
    });

    const baseTestPlan: TxPlan = {
      intent: "Round2.Test",
      inputs: [userIn],
      referenceInputs: [refUtxoWithScript.ref, refUtxoMissingCbor.ref, refUtxoDataOnly.ref],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
      mints: [{ policy: H_USDM, tokens: { "01": 0n, "02": 0n }, redeemer: null }], // all-zero -> MUST skip addMint!
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [
        { kind: "DelegateVote", credential: { type: "VerificationKey", hash: VKH_USER }, drep: "always_abstain" },
      ],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };

    // Case A: 0 redeemers -> NO provider.evaluateTransaction call!
    completeMode = "no-redeemers";
    const evalNoRed = await customAdapter.buildAndEvaluate(baseTestPlan);
    assert.equal(evaluateCallCount, 0);
    // ONLY refUtxoMissingCbor (referenceScriptHash !== null && referenceScriptCbor === undefined) hit provider!
    assert.deepEqual(resolvedRefIds, [`${refUtxoMissingCbor.ref.transactionId}#0`]);
    // Preferred addVoteDelegation over addDelegateVote!
    assert.ok(builderCalls.includes("addVoteDelegation"));
    assert.ok(!builderCalls.includes("addDelegateVote"));
    // Skipped all-zero mint!
    assert.ok(!builderCalls.includes("addMint"));

    // Case B: Non-zero CBOR ExUnits -> NO provider.evaluateTransaction call!
    completeMode = "nonzero-exunits";
    const evalNonZero = await customAdapter.buildAndEvaluate(baseTestPlan);
    assert.equal(evaluateCallCount, 0);
    assert.deepEqual(evalNonZero.exUnits["withdraw:0"], { mem: 777n, steps: 888n });

    // Case C: Zero CBOR ExUnits -> DOES trigger provider.evaluateTransaction fallback!
    completeMode = "zero-exunits";
    const evalZero = await customAdapter.buildAndEvaluate(baseTestPlan);
    assert.equal(evaluateCallCount, 1);
    assert.deepEqual(evalZero.exUnits["withdraw:0"], { mem: 123_456n, steps: 987_654n });

    // Case D: Uppercase txBodyHash works in signTx, submitTx, and evict!
    const signedUpper = await customAdapter.signTx({
      ...evalNoRed,
      txBodyHash: evalNoRed.txBodyHash.toUpperCase(),
      txBodyHex: evalNoRed.txBodyHex.toUpperCase(),
    });
    const subHash = await customAdapter.submitTx(signedUpper);
    assert.equal(subHash, evalNoRed.txBodyHash);
    customAdapter.evict(evalNonZero.txBodyHash.toUpperCase());
    await assert.rejects(() => customAdapter.signTx(evalNonZero), /unknown or expired/);

    // Case E: Fail closed when collateralInputs.length > 0 && !tx.provideCollateral
    omitProvideCollateral = true;
    await assert.rejects(
      () => customAdapter.buildAndEvaluate({ ...baseTestPlan, collateralInputs: [userIn] }),
      /tx\.provideCollateral is unavailable/,
    );

    // Case F: BoundedTtlCache evicts `undefined` key properly without sticking!
    const undefCache = new BoundedTtlCache<string | undefined, number>(1, 10_000, () => 0);
    undefCache.set(undefined, 1);
    undefCache.set("next", 2);
    assert.equal(undefCache.size, 1);
    assert.equal(undefCache.get(undefined), undefined);
    assert.equal(undefCache.get("next"), 2);
  });
});

describe("@cvs/tx Milestone 5 Track 1: Reference Script Publishing, Withdraw Registration & Verifier", () => {
  const realValidator = [...bp.validators.values()].find((v) => !v.parameterized)!;
  assert.ok(realValidator, "Expected at least one non-parameterized validator in plutus.json");
  const realScriptHex = realValidator.compiledCodeHex;
  const realScriptHash = realValidator.hash;

  const secondValidator = [...bp.validators.values()].find(
    (v) => !v.parameterized && v.hash !== realScriptHash,
  )!;
  assert.ok(secondValidator, "Expected a second non-parameterized validator in plutus.json");
  const secondScriptHex = secondValidator.compiledCodeHex;
  const secondScriptHash = secondValidator.hash;

  it("buildPublishReferenceScriptTx: valid publication, exact min-UTxO convergence, override, hash mismatch, oversize, and insufficient ADA", async () => {
    const fundingUtxo: Utxo = {
      ref: { transactionId: "12".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(200_000_000n, { [USDM_KEY]: 500n }),
      datum: null,
      referenceScriptHash: null,
    };

    // Exact min-UTxO calculation matches 4310 * (160 + exactOutputCborLen)
    const minAda = computeReferenceScriptMinLovelace({
      address: VK_FEE_ADDR,
      scriptCborHex: realScriptHex,
      datum: null,
      coinsPerUtxoByte: 4_310n,
      networkId: 0,
    });
    const exactOutLen =
      encodeConwayTxOutputsCbor(0, [
        {
          address: VK_FEE_ADDR,
          value: mkValue(minAda),
          datum: null,
          referenceScript: { version: 3, bytes: hexToBytes(realScriptHex) },
        },
      ]).length - 1;
    assert.equal(minAda, 4_310n * BigInt(160 + exactOutLen));

    // Valid publication with change carrying native assets + auto-converged linear minFee
    const plan = buildPublishReferenceScriptTx({
      scriptHash: realScriptHash.toUpperCase(),
      scriptCborHex: realScriptHex.toUpperCase(),
      holderAddress: VK_FEE_ADDR,
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
      networkId: 0,
    });
    assert.equal(plan.intent, "Deploy.PublishReferenceScript");
    assert.equal(plan.outputs.length, 2);
    assert.equal(plan.outputs[0]!.value.lovelace, minAda);
    assert.equal(plan.outputs[0]!.referenceScriptHash, realScriptHash);
    assert.equal(plan.outputs[0]!.referenceScriptCbor, realScriptHex);
    assert.ok(plan.feeLovelace > 750_000n);
    assert.equal(plan.outputs[1]!.value.lovelace, 200_000_000n - minAda - plan.feeLovelace);
    assert.equal(plan.outputs[1]!.value.assets[USDM_KEY], 500n);
    assert.equal(plan.outputs[1]!.referenceScriptHash, null);

    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [fundingUtxo],
      keypairs: ALL_KEYPAIRS,
      networkId: 0,
    });
    const evaluated = await mockAdapter.buildAndEvaluate(plan);
    const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
    assert.equal(decoded.body.outputs[0]!.referenceScript?.version, 3);
    assert.equal(decoded.body.outputs[0]!.referenceScriptHash, realScriptHash);
    assert.equal(decoded.body.outputs[1]!.referenceScript, null);

    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      expectedMint: {},
      allowedSigners: [],
      allowReferenceScriptsOnOutputs: true,
      expectedReferenceScriptHashes: [realScriptHash],
      networkId: 0,
    });
    assert.equal(approval.userNetDeltas.lovelace, -(minAda + plan.feeLovelace));
    const signed = await mockAdapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed);

    // Valid with holderDatum + minLovelaceOverride >= minAda + exact zero change (no change output)
    const holderDatum: PlutusData = { kind: "int", value: 42n };
    const minAdaWithDatum = computeReferenceScriptMinLovelace({
      address: VK_FEE_ADDR,
      scriptCborHex: realScriptHex,
      datum: holderDatum,
      networkId: 0,
    });
    assert.ok(minAdaWithDatum > minAda);
    const exactOverride = minAdaWithDatum + 100_000n;
    const explicitLargeFee = 1_000_000n;
    const exactFunding: Utxo = {
      ref: { transactionId: "13".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(exactOverride + explicitLargeFee),
      datum: null,
      referenceScriptHash: null,
    };
    const exactPlan = buildPublishReferenceScriptTx({
      scriptHash: realScriptHash,
      scriptCborHex: realScriptHex,
      holderAddress: VK_FEE_ADDR,
      holderDatum,
      fundingInputs: [exactFunding],
      changeAddress: VK_ADMIN_ADDR,
      minLovelaceOverride: exactOverride,
      feeLovelace: explicitLargeFee,
      networkId: 0,
    });
    assert.equal(exactPlan.outputs.length, 1);
    assert.equal(exactPlan.outputs[0]!.value.lovelace, exactOverride);
    assert.deepEqual(exactPlan.outputs[0]!.datum, holderDatum);

    // Reject minLovelaceOverride below min-UTxO
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: realScriptHash,
          scriptCborHex: realScriptHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
          minLovelaceOverride: minAda - 1n,
        }),
      /below exact min-UTxO lovelace/,
    );

    // Reject hash mismatch
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: secondScriptHash,
          scriptCborHex: realScriptHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /does not match expected scriptHash/,
    );

    // Reject oversize canonical CBOR script (> 16,384 B including tx overhead + witness allowance)
    const hugePayloadLen = 16_300;
    const hugeScriptBytes = new Uint8Array(3 + hugePayloadLen);
    hugeScriptBytes[0] = 0x59;
    hugeScriptBytes[1] = (hugePayloadLen >>> 8) & 0xff;
    hugeScriptBytes[2] = hugePayloadLen & 0xff;
    hugeScriptBytes.fill(0xab, 3);
    const hugeScriptHex = bytesToHex(hugeScriptBytes);
    const hugeScriptHash = blake2b224Hex(concatBytes([new Uint8Array([0x03]), hugeScriptBytes]));
    const hugeFunding: Utxo = {
      ref: { transactionId: "14".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(200_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: hugeScriptHash,
          scriptCborHex: hugeScriptHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [hugeFunding],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /exceeds maxTxBytes/,
    );

    // Reject insufficient total ADA
    const tinyFunding: Utxo = {
      ref: { transactionId: "15".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(minAda), // misses fee!
      datum: null,
      referenceScriptHash: null,
    };
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: realScriptHash,
          scriptCborHex: realScriptHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [tinyFunding],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /insufficient funding lovelace/,
    );

    // Reject insufficient change min-ADA (computed dynamically via computeOutputMinLovelace)
    const pureMinChange = computeOutputMinLovelace({
      address: VK_ADMIN_ADDR,
      networkId: 0,
    });
    const dustChangePureAda: Utxo = {
      ref: { transactionId: "16".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(minAda + explicitLargeFee + pureMinChange - 1n),
      datum: null,
      referenceScriptHash: null,
    };
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: realScriptHash,
          scriptCborHex: realScriptHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [dustChangePureAda],
          changeAddress: VK_ADMIN_ADDR,
          feeLovelace: explicitLargeFee,
        }),
      /below change min-ADA/,
    );

    const usdmMinChange = computeOutputMinLovelace({
      address: VK_ADMIN_ADDR,
      assets: { [USDM_KEY]: 1n },
      networkId: 0,
    });
    assert.ok(usdmMinChange > pureMinChange);
    const dustChangeMultiAsset: Utxo = {
      ref: { transactionId: "17".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(minAda + explicitLargeFee + usdmMinChange - 1n, { [USDM_KEY]: 1n }),
      datum: null,
      referenceScriptHash: null,
    };
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: realScriptHash,
          scriptCborHex: realScriptHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [dustChangeMultiAsset],
          changeAddress: VK_ADMIN_ADDR,
          feeLovelace: explicitLargeFee,
        }),
      /below change min-ADA/,
    );
  });

  it("buildRegisterWithdrawScriptsTx: deduplication, N * 2 ADA + fee math, empty rejection, insufficient ADA, and Conway verification", async () => {
    const fundingUtxo: Utxo = {
      ref: { transactionId: "21".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(15_000_000n, { [USDM_KEY]: 777n }),
      datum: null,
      referenceScriptHash: null,
    };

    const h1 = realScriptHash;
    const h2 = secondScriptHash;
    const h3 = "ee".repeat(28);

    // Deduplicates preserving first-occurrence order (case-insensitive)
    const plan = buildRegisterWithdrawScriptsTx({
      scriptHashes: [h2.toUpperCase(), h1, h2, h3.toUpperCase(), h1.toUpperCase()],
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
    });
    assert.equal(plan.intent, "Deploy.RegisterWithdrawScripts");
    assert.equal(plan.certificates.length, 3);
    assert.deepEqual(plan.certificates, [
      { kind: "RegisterCredential", credential: { type: "Script", hash: h2 } },
      { kind: "RegisterCredential", credential: { type: "Script", hash: h1 } },
      { kind: "RegisterCredential", credential: { type: "Script", hash: h3 } },
    ]);
    // 3 * 2_000_000n + converged minFee -> exact change + 777 USDM
    assert.ok(plan.feeLovelace > 155_381n && plan.feeLovelace < 200_000n);
    assert.equal(plan.outputs.length, 1);
    assert.equal(plan.outputs[0]!.value.lovelace, 15_000_000n - 6_000_000n - plan.feeLovelace);
    assert.equal(plan.outputs[0]!.value.assets[USDM_KEY], 777n);

    // Full InMemoryMockTxAdapter + verifyWalletEffects + Ed25519 witness binding
    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [fundingUtxo],
      keypairs: ALL_KEYPAIRS,
      networkId: 0,
    });
    const evaluated = await mockAdapter.buildAndEvaluate(plan);
    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      expectedMint: {},
      allowedSigners: [],
      allowedCertificates: plan.certificates,
      networkId: 0,
    });
    assert.equal(approval.userNetDeltas.lovelace, -(6_000_000n + plan.feeLovelace));
    const signed = await mockAdapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed);

    // Reject empty scriptHashes
    assert.throws(
      () =>
        buildRegisterWithdrawScriptsTx({
          scriptHashes: [],
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /at least one script hash/,
    );

    // Reject insufficient ADA (need 2 * 2 ADA + 0.3 ADA = 4.3 ADA, have 4.0 ADA)
    const lowFunding: Utxo = {
      ref: { transactionId: "22".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(4_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    assert.throws(
      () =>
        buildRegisterWithdrawScriptsTx({
          scriptHashes: [h1, h2],
          fundingInputs: [lowFunding],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /insufficient funding lovelace/,
    );
  });

  it("BlazeTxAdapter ref-script dispatch via addOutput(core.makeTxOutput), deployScript fallback, and fail-closed on missing/mismatched/inconsistent referenceScriptCbor", async () => {
    interface CapturedOut {
      readonly addrHex: string;
      readonly value: { readonly c: bigint; readonly m?: Map<unknown, bigint> };
      datum?: unknown;
      scriptRef?: unknown;
    }

    const coreModule: BlazeCoreModuleLike = {
      Address: { fromBytes: (hex) => ({ toBytes: () => hex }) },
      RewardAccount: (bech32) => bech32,
      PlutusData: { fromCbor: (hex) => ({ toCbor: () => hex }) },
      PolicyId: (hex) => hex,
      AssetName: (hex) => hex,
      AssetId: (hex) => hex,
      Ed25519KeyHashHex: (hex) => hex,
      TransactionId: (hex) => hex,
      Value: class {
        readonly c: bigint;
        readonly m?: Map<unknown, bigint>;
        constructor(c: bigint, m?: Map<unknown, bigint>) {
          this.c = c;
          this.m = m;
        }
      },
      TransactionInput: class {
        readonly t: unknown;
        readonly i: bigint;
        constructor(t: unknown, i: bigint) {
          this.t = t;
          this.i = i;
        }
      },
      TransactionOutput: class {
        readonly addrHex: string;
        readonly value: { readonly c: bigint; readonly m?: Map<unknown, bigint> };
        datum?: unknown;
        scriptRef?: unknown;
        constructor(a: unknown, v: unknown) {
          this.addrHex = (a as { toBytes(): string }).toBytes();
          this.value = v as { readonly c: bigint; readonly m?: Map<unknown, bigint> };
        }
        setDatum(d: unknown) {
          this.datum = d;
        }
        setScriptRef(s: unknown) {
          this.scriptRef = s;
        }
      },
      TransactionUnspentOutput: class {
        readonly i: unknown;
        readonly o: unknown;
        constructor(i: unknown, o: unknown) {
          this.i = i;
          this.o = o;
        }
      },
      Datum: { newInlineData: (d) => ({ kind: "InlineDatum", d }) },
      PlutusV3Script: class {
        readonly cborHex: string;
        constructor(h: string) {
          this.cborHex = h;
        }
      },
      Script: { newPlutusV3Script: (s) => ({ kind: "PlutusV3Script", s }) },
    };

    const bridge = createBlazeCoreBridge(coreModule);
    const fundingUtxo: Utxo = {
      ref: { transactionId: "31".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(200_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const holderDatum: PlutusData = { kind: "int", value: 99n };
    const planWithDatum = buildPublishReferenceScriptTx({
      scriptHash: realScriptHash,
      scriptCborHex: realScriptHex,
      holderAddress: VK_FEE_ADDR,
      holderDatum,
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
      networkId: 0,
    });
    const planDatumless = buildPublishReferenceScriptTx({
      scriptHash: realScriptHash,
      scriptCborHex: realScriptHex,
      holderAddress: VK_FEE_ADDR,
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
      networkId: 0,
    });

    // 1. Dispatch via tx.addOutput(core.makeTxOutput(out, networkId))
    const addOutputCalls: CapturedOut[] = [];
    const deployScriptCalls: { readonly script: unknown; readonly address: unknown }[] = [];
    let enableAddOutput = true;
    let enableDeployScript = true;

    const makeAdapter = (customBridge: BlazeCoreBridge = bridge) => {
      const blaze: BlazeInstanceLike = {
        provider: {
          async getParameters() {
            return {};
          },
        },
        newTransaction(): BlazeTxBuilderLike {
          const b: BlazeTxBuilderLike = {
            addInput() {
              return b;
            },
            addReferenceInput() {
              return b;
            },
            payAssets() {
              return b;
            },
            lockAssets() {
              return b;
            },
            addMint() {
              return b;
            },
            addWithdrawal() {
              return b;
            },
            addRequiredSigner() {
              return b;
            },
            ...(enableAddOutput
              ? {
                  addOutput(output: unknown) {
                    addOutputCalls.push(output as CapturedOut);
                    return b;
                  },
                }
              : {}),
            ...(enableDeployScript
              ? {
                  deployScript(script: unknown, address?: unknown) {
                    deployScriptCalls.push({ script, address });
                    return b;
                  },
                }
              : {}),
            async complete(): Promise<BlazeTransactionLike> {
              const enc = encodeConwayTransaction({
                body: {
                  networkId: 0,
                  includeNetworkId: true,
                  inputs: [fundingUtxo.ref],
                  outputs: [
                    {
                      address: VK_FEE_ADDR,
                      value: mkValue(planDatumless.outputs[0]!.value.lovelace),
                      datum: null,
                      referenceScript: { version: 3, bytes: hexToBytes(realScriptHex) },
                    },
                    {
                      address: VK_ADMIN_ADDR,
                      value: planDatumless.outputs[1]!.value,
                      datum: null,
                    },
                  ],
                  feeLovelace: 350_000n,
                },
                isValid: true,
              });
              return { toCbor: () => enc.txHex, getId: () => enc.txBodyHash };
            },
          };
          return b;
        },
        async signTransaction(tx) {
          return tx;
        },
        async submitTransaction(tx) {
          return tx.getId!();
        },
      };
      return new BlazeTxAdapter({ blaze, core: customBridge, networkId: 0 });
    };

    // Case 1: addOutput + makeTxOutput (with inline datum + scriptRef)
    const adapter1 = makeAdapter();
    await adapter1.buildAndEvaluate(planWithDatum);
    assert.equal(addOutputCalls.length, 1);
    assert.equal(deployScriptCalls.length, 0);
    assert.equal(addOutputCalls[0]!.addrHex, encodeCardanoAddressHex(0, VK_FEE_ADDR));
    assert.equal(addOutputCalls[0]!.value.c, planWithDatum.outputs[0]!.value.lovelace);
    assert.ok(addOutputCalls[0]!.datum);
    const sRef = addOutputCalls[0]!.scriptRef as {
      readonly kind: string;
      readonly s: { readonly cborHex: string };
    };
    assert.equal(sRef.kind, "PlutusV3Script");
    assert.equal(sRef.s.cborHex, realScriptHex);

    // Case 2a: Fail closed when addOutput is unavailable and output has lovelace > 0n (deployScript ineligible!)
    enableAddOutput = false;
    enableDeployScript = true;
    const adapter2 = makeAdapter();
    await assert.rejects(
      () => adapter2.buildAndEvaluate(planDatumless),
      /neither tx\.addOutput\+core\.makeTxOutput nor eligible tx\.deployScript fallback/,
    );
    assert.equal(deployScriptCalls.length, 0);

    // Case 2b: Fallback to deployScript when addOutput is unavailable AND output is pure-ADA, datumless, lovelace === 0n
    const planDeployScriptEligible: TxPlan = {
      ...planDatumless,
      outputs: [
        {
          address: VK_FEE_ADDR,
          value: mkValue(0n),
          datum: null,
          referenceScriptHash: realScriptHash,
          referenceScriptCbor: realScriptHex,
        },
        planDatumless.outputs[1]!,
      ],
    };
    await adapter2.buildAndEvaluate(planDeployScriptEligible);
    assert.equal(deployScriptCalls.length, 1);
    const deployedScript = deployScriptCalls[0]!.script as {
      readonly kind: string;
      readonly s: { readonly cborHex: string };
    };
    assert.equal(deployedScript.kind, "PlutusV3Script");
    assert.equal(deployedScript.s.cborHex, realScriptHex);
    assert.equal(
      (deployScriptCalls[0]!.address as { toBytes(): string }).toBytes(),
      encodeCardanoAddressHex(0, VK_FEE_ADDR),
    );

    // Case 3: Fail closed when addOutput unavailable and output has datum (deployScript ineligible!)
    await assert.rejects(
      () => adapter2.buildAndEvaluate(planWithDatum),
      /neither tx\.addOutput\+core\.makeTxOutput nor eligible tx\.deployScript fallback/,
    );

    // Case 4: Fail closed when neither addOutput nor deployScript is available
    enableDeployScript = false;
    const adapter3 = makeAdapter();
    await assert.rejects(
      () => adapter3.buildAndEvaluate(planDatumless),
      /neither tx\.addOutput\+core\.makeTxOutput nor eligible tx\.deployScript fallback/,
    );

    // Case 5: Fail closed on missing referenceScriptCbor, mismatched hash, and inconsistent null-hash + cbor
    enableAddOutput = true;
    const adapterFailClosed = makeAdapter();
    const missingCborPlan: TxPlan = {
      ...planDatumless,
      outputs: [
        {
          address: VK_FEE_ADDR,
          value: planDatumless.outputs[0]!.value,
          datum: null,
          referenceScriptHash: realScriptHash,
          // referenceScriptCbor intentionally omitted
        },
      ],
    };
    await assert.rejects(
      () => adapterFailClosed.buildAndEvaluate(missingCborPlan),
      /missing referenceScriptCbor/,
    );

    const mismatchedCborPlan: TxPlan = {
      ...planDatumless,
      outputs: [
        {
          address: VK_FEE_ADDR,
          value: planDatumless.outputs[0]!.value,
          datum: null,
          referenceScriptHash: secondScriptHash,
          referenceScriptCbor: realScriptHex,
        },
      ],
    };
    await assert.rejects(
      () => adapterFailClosed.buildAndEvaluate(mismatchedCborPlan),
      /does not match referenceScriptHash/,
    );

    const inconsistentPlan: TxPlan = {
      ...planDatumless,
      outputs: [
        {
          address: VK_FEE_ADDR,
          value: planDatumless.outputs[0]!.value,
          datum: null,
          referenceScriptHash: null,
          referenceScriptCbor: realScriptHex,
        },
      ],
    };
    await assert.rejects(
      () => adapterFailClosed.buildAndEvaluate(inconsistentPlan),
      /referenceScriptCbor while referenceScriptHash is null/,
    );

    // Also verify createBlazeCoreBridge.makeTxOutput and InMemoryMockTxAdapter fail closed identically
    assert.throws(
      () => bridge.makeTxOutput!(missingCborPlan.outputs[0]!, 0),
      /missing referenceScriptCbor/,
    );
    assert.throws(
      () => bridge.makeTxOutput!(mismatchedCborPlan.outputs[0]!, 0),
      /does not match referenceScriptHash/,
    );
    assert.throws(
      () => bridge.makeTxOutput!(inconsistentPlan.outputs[0]!, 0),
      /referenceScriptCbor while referenceScriptHash is null/,
    );

    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [fundingUtxo],
      keypairs: ALL_KEYPAIRS,
      networkId: 0,
    });
    await assert.rejects(
      () => mockAdapter.buildAndEvaluate(missingCborPlan),
      /missing referenceScriptCbor/,
    );
    await assert.rejects(
      () => mockAdapter.buildAndEvaluate(mismatchedCborPlan),
      /does not match referenceScriptHash/,
    );
    await assert.rejects(
      () => mockAdapter.buildAndEvaluate(inconsistentPlan),
      /referenceScriptCbor while referenceScriptHash is null/,
    );
  });

  it("verifyWalletEffects: allowReferenceScriptsOnOutputs + expectedReferenceScriptHashes exact multiset verification & fail-closed checks", async () => {
    const fundingUtxo: Utxo = {
      ref: { transactionId: "41".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(300_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const minAda1 = computeReferenceScriptMinLovelace({
      address: VK_FEE_ADDR,
      scriptCborHex: realScriptHex,
      networkId: 0,
    });
    const minAda2 = computeReferenceScriptMinLovelace({
      address: VK_FEE_ADDR,
      scriptCborHex: secondScriptHex,
      networkId: 0,
    });

    const multiRefOutputs: PlannedOutput[] = [
      {
        address: VK_FEE_ADDR,
        value: mkValue(minAda1),
        datum: null,
        referenceScriptHash: realScriptHash,
        referenceScriptCbor: realScriptHex,
      },
      {
        address: VK_FEE_ADDR,
        value: mkValue(minAda2),
        datum: null,
        referenceScriptHash: secondScriptHash,
        referenceScriptCbor: secondScriptHex,
      },
      {
        address: VK_ADMIN_ADDR,
        value: mkValue(300_000_000n - minAda1 - minAda2 - 350_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];

    const multiRefPlan: TxPlan = {
      intent: "publish_two_reference_scripts",
      inputs: [fundingUtxo],
      referenceInputs: [],
      outputs: multiRefOutputs,
      mints: [],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };

    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [fundingUtxo],
      keypairs: ALL_KEYPAIRS,
      networkId: 0,
    });
    const evaluated = await mockAdapter.buildAndEvaluate(multiRefPlan);

    // 1. Exact match (order-independent, case-insensitive) passes
    const okApproval = verifyWalletEffects(evaluated, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      expectedMint: {},
      allowedSigners: [],
      allowReferenceScriptsOnOutputs: true,
      expectedReferenceScriptHashes: [secondScriptHash.toUpperCase(), realScriptHash],
      networkId: 0,
    });
    assert.ok(okApproval.verifiedChecks.includes("no_output_reference_scripts"));

    // 2. Tampered expected hash fails
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [VK_ADMIN_ADDR.paymentCredential],
          expectedMint: {},
          allowedSigners: [],
          allowReferenceScriptsOnOutputs: true,
          expectedReferenceScriptHashes: [realScriptHash, "ff".repeat(28)],
          networkId: 0,
        }),
      /output reference script hash mismatch/,
    );

    // 3. Missing expected hash (tx has extra output script) fails
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [VK_ADMIN_ADDR.paymentCredential],
          expectedMint: {},
          allowedSigners: [],
          allowReferenceScriptsOnOutputs: true,
          expectedReferenceScriptHashes: [realScriptHash],
          networkId: 0,
        }),
      /output reference script count mismatch/,
    );

    // 4. Extra expected hash (tx is missing an output script) fails
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [VK_ADMIN_ADDR.paymentCredential],
          expectedMint: {},
          allowedSigners: [],
          allowReferenceScriptsOnOutputs: true,
          expectedReferenceScriptHashes: [realScriptHash, secondScriptHash, "aa".repeat(28)],
          networkId: 0,
        }),
      /output reference script count mismatch/,
    );

    // 5. expectedReferenceScriptHashes without allowReferenceScriptsOnOutputs: true fails closed
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [VK_ADMIN_ADDR.paymentCredential],
          expectedMint: {},
          allowedSigners: [],
          expectedReferenceScriptHashes: [realScriptHash, secondScriptHash],
          networkId: 0,
        }),
      /expectedReferenceScriptHashes requires allowReferenceScriptsOnOutputs: true/,
    );
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [VK_ADMIN_ADDR.paymentCredential],
          expectedMint: {},
          allowedSigners: [],
          allowReferenceScriptsOnOutputs: false,
          expectedReferenceScriptHashes: [realScriptHash, secondScriptHash],
          networkId: 0,
        }),
      /expectedReferenceScriptHashes requires allowReferenceScriptsOnOutputs: true/,
    );

    // 6. Default (allowReferenceScriptsOnOutputs omitted/false) still blocks ref-script outputs
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [VK_ADMIN_ADDR.paymentCredential],
          expectedMint: {},
          allowedSigners: [],
          networkId: 0,
        }),
      /unauthorized reference script injected/,
    );
  });

  it("Milestone 5 Adversarial Remediation [HIGH-1/LOW-2]: batch_logic (15,416 B) auto-computes linear minFee (~845k), rejects feeLovelace: 350_000n, and supports omitChangeOutput", () => {
    const batchLogic = bp.validators.get("batch_logic.batch_logic");
    assert.ok(batchLogic, "Expected batch_logic.batch_logic in blueprint");
    assert.equal(batchLogic.compiledCodeHex.length / 2, 15_416);

    const fundingUtxo: Utxo = {
      ref: { transactionId: "51".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(200_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    // 1. Auto-computed linear minFee for batch_logic (~845k lovelace) matches exact 44 * bytes + 155_381
    const batchPlan = buildPublishReferenceScriptTx({
      scriptHash: batchLogic.hash,
      scriptCborHex: batchLogic.compiledCodeHex,
      holderAddress: VK_FEE_ADDR,
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
      networkId: 0,
    });
    assert.ok(
      batchPlan.feeLovelace >= 840_000n && batchPlan.feeLovelace <= 860_000n,
      `Expected batch_logic linear minFee ~845k, got ${batchPlan.feeLovelace}`,
    );
    const encodedBatch = encodeConwayTransaction({
      body: {
        networkId: 0,
        includeNetworkId: true,
        inputs: batchPlan.inputs.map((u) => u.ref),
        outputs: batchPlan.outputs.map((o) => ({
          address: o.address,
          value: o.value,
          datum: o.datum,
          referenceScript:
            o.referenceScriptCbor !== undefined
              ? { version: 3 as const, bytes: hexToBytes(o.referenceScriptCbor) }
              : null,
        })),
        feeLovelace: batchPlan.feeLovelace,
      },
      isValid: true,
    });
    const expectedMinFee = 44n * BigInt(encodedBatch.txBytes.length + (10 + 102 * 1)) + 155_381n;
    assert.equal(batchPlan.feeLovelace, expectedMinFee);

    // 2. Reject explicit feeLovelace: 350_000n (below linear minFee)
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: batchLogic.hash,
          scriptCborHex: batchLogic.compiledCodeHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
          feeLovelace: 350_000n,
          networkId: 0,
        }),
      /below required linear minFee/,
    );

    // 3. omitChangeOutput: true omits change output while enforcing minFee, funding, and maxTxBytes
    const omittedPlan = buildPublishReferenceScriptTx({
      scriptHash: batchLogic.hash,
      scriptCborHex: batchLogic.compiledCodeHex,
      holderAddress: VK_FEE_ADDR,
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
      omitChangeOutput: true,
      networkId: 0,
    });
    assert.equal(omittedPlan.outputs.length, 1);
    assert.equal(omittedPlan.outputs[0]!.referenceScriptHash, batchLogic.hash);
    assert.equal(omittedPlan.feeLovelace, batchPlan.feeLovelace);

    // omitChangeOutput: true still rejects feeLovelace below linear minFee
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: batchLogic.hash,
          scriptCborHex: batchLogic.compiledCodeHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
          omitChangeOutput: true,
          feeLovelace: 350_000n,
          networkId: 0,
        }),
      /below required linear minFee/,
    );

    // omitChangeOutput: true still validates totalIn.lovelace >= refLovelace + minFee
    const refMinAda = batchPlan.outputs[0]!.value.lovelace;
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: batchLogic.hash,
          scriptCborHex: batchLogic.compiledCodeHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [
            {
              ref: { transactionId: "52".repeat(32), outputIndex: 0 },
              address: VK_ADMIN_ADDR,
              value: mkValue(refMinAda + omittedPlan.feeLovelace - 1n),
              datum: null,
              referenceScriptHash: null,
            },
          ],
          changeAddress: VK_ADMIN_ADDR,
          omitChangeOutput: true,
          networkId: 0,
        }),
      /insufficient funding lovelace/,
    );

    // omitChangeOutput: true still enforces maxTxBytes (accounting for realistic change output size!)
    const txWithoutChangeBytes =
      encodeConwayTransaction({
        body: {
          networkId: 0,
          includeNetworkId: true,
          inputs: [fundingUtxo.ref],
          outputs: [
            {
              address: VK_FEE_ADDR,
              value: mkValue(refMinAda),
              datum: null,
              referenceScript: { version: 3, bytes: hexToBytes(batchLogic.compiledCodeHex) },
            },
          ],
          feeLovelace: omittedPlan.feeLovelace,
        },
        isValid: true,
      }).txBytes.length + 112;
    // Set maxTxBytes just above txWithoutChangeBytes but below txWithChangeBytes!
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: batchLogic.hash,
          scriptCborHex: batchLogic.compiledCodeHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
          omitChangeOutput: true,
          maxTxBytes: txWithoutChangeBytes + 5,
          networkId: 0,
        }),
      /exceeds maxTxBytes/,
    );

    // 4. [LOW-2] buildRegisterWithdrawScriptsTx: linear minFee, maxTxBytes, and omitChangeOutput
    const regOmitted = buildRegisterWithdrawScriptsTx({
      scriptHashes: [realScriptHash, secondScriptHash],
      fundingInputs: [fundingUtxo],
      changeAddress: VK_ADMIN_ADDR,
      omitChangeOutput: true,
      networkId: 0,
    });
    assert.equal(regOmitted.outputs.length, 0);
    assert.equal(regOmitted.certificates.length, 2);
    assert.ok(regOmitted.feeLovelace > 155_381n);

    // Reject too-low explicit feeLovelace on buildRegisterWithdrawScriptsTx
    assert.throws(
      () =>
        buildRegisterWithdrawScriptsTx({
          scriptHashes: [realScriptHash],
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
          feeLovelace: 100_000n,
        }),
      /below required linear minFee/,
    );

    // Reject maxTxBytes overflow on buildRegisterWithdrawScriptsTx
    assert.throws(
      () =>
        buildRegisterWithdrawScriptsTx({
          scriptHashes: [realScriptHash],
          fundingInputs: [fundingUtxo],
          changeAddress: VK_ADMIN_ADDR,
          maxTxBytes: 100,
        }),
      /exceeds maxTxBytes/,
    );
  });

  it("Milestone 5 Adversarial Remediation [MEDIUM-1]: dynamic Conway min-UTxO for multi-asset change outputs with 4+ policies (> 1.5 ADA)", () => {
    const multiPolicyAssets: Record<string, bigint> = {
      [assetKey("a1".repeat(28), bytesToHex(utf8ToBytes("TOKEN_ONE_LONG_NAME")))]: 100n,
      [assetKey("a2".repeat(28), bytesToHex(utf8ToBytes("TOKEN_TWO_LONG_NAME")))]: 200n,
      [assetKey("a3".repeat(28), bytesToHex(utf8ToBytes("TOKEN_THREE_LONG")))]: 300n,
      [assetKey("a4".repeat(28), bytesToHex(utf8ToBytes("TOKEN_FOUR_LONG")))]: 400n,
      [assetKey("a5".repeat(28), bytesToHex(utf8ToBytes("TOKEN_FIVE_LONG")))]: 500n,
    };

    const exactMinChange = computeOutputMinLovelace({
      address: VK_ADMIN_ADDR,
      assets: multiPolicyAssets,
      networkId: 0,
    });
    assert.ok(
      exactMinChange > 1_500_000n,
      `Expected 5-policy change output min-UTxO > 1_500_000n, got ${exactMinChange}`,
    );

    const stateGuard = bp.validators.get("state_guard.state_guard")!;
    const refMinAda = computeReferenceScriptMinLovelace({
      address: VK_FEE_ADDR,
      scriptCborHex: stateGuard.compiledCodeHex,
      networkId: 0,
    });
    const fee = 500_000n;

    // 1.55 ADA (or exactMinChange - 1n) is rejected even though it exceeded the old hardcoded 1.5 ADA constant!
    const underfundedMultiAssetUtxo: Utxo = {
      ref: { transactionId: "61".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(refMinAda + fee + exactMinChange - 1n, multiPolicyAssets),
      datum: null,
      referenceScriptHash: null,
    };
    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: stateGuard.hash,
          scriptCborHex: stateGuard.compiledCodeHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [underfundedMultiAssetUtxo],
          changeAddress: VK_ADMIN_ADDR,
          feeLovelace: fee,
          networkId: 0,
        }),
      /below change min-ADA/,
    );

    // Exact exactMinChange succeeds!
    const exactMultiAssetUtxo: Utxo = {
      ref: { transactionId: "62".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(refMinAda + fee + exactMinChange, multiPolicyAssets),
      datum: null,
      referenceScriptHash: null,
    };
    const okPlan = buildPublishReferenceScriptTx({
      scriptHash: stateGuard.hash,
      scriptCborHex: stateGuard.compiledCodeHex,
      holderAddress: VK_FEE_ADDR,
      fundingInputs: [exactMultiAssetUtxo],
      changeAddress: VK_ADMIN_ADDR,
      feeLovelace: fee,
      networkId: 0,
    });
    assert.equal(okPlan.outputs.length, 2);
    assert.equal(okPlan.outputs[1]!.value.lovelace, exactMinChange);

    // Same dynamic min-UTxO enforcement in buildRegisterWithdrawScriptsTx
    assert.throws(
      () =>
        buildRegisterWithdrawScriptsTx({
          scriptHashes: [stateGuard.hash],
          fundingInputs: [
            {
              ref: { transactionId: "63".repeat(32), outputIndex: 0 },
              address: VK_ADMIN_ADDR,
              value: mkValue(2_000_000n + fee + exactMinChange - 1n, multiPolicyAssets),
              datum: null,
              referenceScriptHash: null,
            },
          ],
          changeAddress: VK_ADMIN_ADDR,
          feeLovelace: fee,
          networkId: 0,
        }),
      /below change min-ADA/,
    );
  });

  it("Milestone 5 Adversarial Remediation [MEDIUM-2]: rejects script-locked fundingInputs and scales witness allowance by unique payment key count K (10 + 102 * K)", () => {
    const stateGuard = bp.validators.get("state_guard.state_guard")!;

    const scriptLockedFunding: Utxo = {
      ref: { transactionId: "71".repeat(32), outputIndex: 0 },
      address: PLB_USER_ADDR,
      value: mkValue(100_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    assert.throws(
      () =>
        buildPublishReferenceScriptTx({
          scriptHash: stateGuard.hash,
          scriptCborHex: stateGuard.compiledCodeHex,
          holderAddress: VK_FEE_ADDR,
          fundingInputs: [scriptLockedFunding],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /must have VerificationKey payment credential/,
    );

    assert.throws(
      () =>
        buildRegisterWithdrawScriptsTx({
          scriptHashes: [stateGuard.hash],
          fundingInputs: [scriptLockedFunding],
          changeAddress: VK_ADMIN_ADDR,
        }),
      /must have VerificationKey payment credential/,
    );

    // Multi-key fundingInputs: 2 inputs from SAME key (K=1) vs 2 inputs from 2 DISTINCT keys (K=2)
    // K=2 adds exactly 102 witness bytes -> 102 * 44 = 4,488 lovelace higher linear minFee!
    const sameKeyInputs: Utxo[] = [
      {
        ref: { transactionId: "72".repeat(32), outputIndex: 0 },
        address: VK_ADMIN_ADDR,
        value: mkValue(50_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "73".repeat(32), outputIndex: 0 },
        address: {
          paymentCredential: { type: "VerificationKey", hash: VKH_ADMIN.toUpperCase() },
          stakeCredential: null,
        },
        value: mkValue(50_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];
    const twoKeyInputs: Utxo[] = [
      sameKeyInputs[0]!,
      {
        ref: { transactionId: "73".repeat(32), outputIndex: 0 },
        address: VK_USER_ADDR,
        value: mkValue(50_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];

    const planK1 = buildPublishReferenceScriptTx({
      scriptHash: stateGuard.hash,
      scriptCborHex: stateGuard.compiledCodeHex,
      holderAddress: VK_FEE_ADDR,
      fundingInputs: sameKeyInputs,
      changeAddress: VK_ADMIN_ADDR,
    });
    const planK2 = buildPublishReferenceScriptTx({
      scriptHash: stateGuard.hash,
      scriptCborHex: stateGuard.compiledCodeHex,
      holderAddress: VK_FEE_ADDR,
      fundingInputs: twoKeyInputs,
      changeAddress: VK_ADMIN_ADDR,
    });
    assert.equal(planK2.feeLovelace - planK1.feeLovelace, 102n * 44n);

    const regK1 = buildRegisterWithdrawScriptsTx({
      scriptHashes: [stateGuard.hash],
      fundingInputs: sameKeyInputs,
      changeAddress: VK_ADMIN_ADDR,
    });
    const regK2 = buildRegisterWithdrawScriptsTx({
      scriptHashes: [stateGuard.hash],
      fundingInputs: twoKeyInputs,
      changeAddress: VK_ADMIN_ADDR,
    });
    assert.equal(regK2.feeLovelace - regK1.feeLovelace, 102n * 44n);
  });

  it("Milestone 5 Adversarial Remediation [LOW-1]: rejects raw FLAT and non-canonical CBOR byte-string framing on scriptCborHex", () => {
    const fundingUtxo: Utxo = {
      ref: { transactionId: "81".repeat(32), outputIndex: 0 },
      address: VK_ADMIN_ADDR,
      value: mkValue(50_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const badScripts: { readonly label: string; readonly hex: string }[] = [
      // Raw FLAT bytes (major type 0, not major type 2)
      { label: "raw FLAT", hex: "01010033222220051200120011" },
      // Empty CBOR byte string (0x40 -> payloadLen === 0)
      { label: "empty byte string", hex: "40" },
      // Non-minimal ai=24 for length 2 (< 24)
      { label: "non-minimal ai=24", hex: "5802aabb" },
      // Non-minimal ai=25 for length 255 (< 256)
      { label: "non-minimal ai=25", hex: `5900ff${"aa".repeat(255)}` },
      // Indefinite-length byte string (0x5f ... 0xff)
      { label: "indefinite byte string", hex: "5f42aabbff" },
      // Trailing bytes after valid CBOR byte string
      { label: "trailing bytes", hex: "42aabb00" },
      // Truncated payload
      { label: "truncated payload", hex: "44aabb" },
    ];

    for (const { label, hex } of badScripts) {
      assert.throws(
        () =>
          computeReferenceScriptMinLovelace({
            address: VK_FEE_ADDR,
            scriptCborHex: hex,
            networkId: 0,
          }),
        /CBOR byte string/,
        `computeReferenceScriptMinLovelace should reject ${label}`,
      );

      const scriptHash = blake2b224Hex(concatBytes([new Uint8Array([0x03]), hexToBytes(hex)]));
      assert.throws(
        () =>
          buildPublishReferenceScriptTx({
            scriptHash,
            scriptCborHex: hex,
            holderAddress: VK_FEE_ADDR,
            fundingInputs: [fundingUtxo],
            changeAddress: VK_ADMIN_ADDR,
          }),
        /CBOR byte string/,
        `buildPublishReferenceScriptTx should reject ${label}`,
      );
    }
  });

  it("Milestone 5 Adversarial Remediation [MEDIUM-4]: makeTxUnspentOutput fail-closed ref-script checks and case-normalized asset merging in makeValue & mergeValues", () => {
    const validScriptCbor = "4e4d01000033222220051200120011";
    const validScriptHash = blake2b224Hex(
      concatBytes([new Uint8Array([0x03]), hexToBytes(validScriptCbor)]),
    );

    const makeMockCore = (withSetScriptRef: boolean): BlazeCoreModuleLike => ({
      Address: { fromBytes: (hex) => ({ toBytes: () => hex }) },
      RewardAccount: (bech32) => bech32,
      PlutusData: { fromCbor: (hex) => ({ toCbor: () => hex }) },
      PolicyId: (hex) => hex,
      AssetName: (hex) => hex,
      AssetId: (hex) => hex,
      Ed25519KeyHashHex: (hex) => hex,
      TransactionId: (hex) => hex,
      Value: class {
        readonly c: bigint;
        readonly m?: Map<unknown, bigint>;
        constructor(c: bigint, m?: Map<unknown, bigint>) {
          this.c = c;
          this.m = m;
        }
      },
      TransactionInput: class {
        readonly t: unknown;
        readonly i: bigint;
        constructor(t: unknown, i: bigint) {
          this.t = t;
          this.i = i;
        }
      },
      TransactionOutput: withSetScriptRef
        ? class {
            scriptRef?: unknown;
            setScriptRef(s: unknown) {
              this.scriptRef = s;
            }
          }
        : class {},
      TransactionUnspentOutput: class {
        readonly i: unknown;
        readonly o: unknown;
        constructor(i: unknown, o: unknown) {
          this.i = i;
          this.o = o;
        }
      },
      PlutusV3Script: class {
        readonly cborHex: string;
        constructor(h: string) {
          this.cborHex = h;
        }
      },
      Script: { newPlutusV3Script: (s) => ({ kind: "PlutusV3Script", s }) },
    });

    const bridge = createBlazeCoreBridge(makeMockCore(true));
    const bridgeNoSetScriptRef = createBlazeCoreBridge(makeMockCore(false));

    // 1. Reject referenceScriptHash === null && referenceScriptCbor !== undefined
    assert.throws(
      () =>
        bridge.makeTxUnspentOutput(
          {
            ref: { transactionId: "91".repeat(32), outputIndex: 0 },
            address: VK_USER_ADDR,
            value: mkValue(2_000_000n),
            datum: null,
            referenceScriptHash: null,
            referenceScriptCbor: validScriptCbor,
          },
          0,
        ),
      /referenceScriptCbor while referenceScriptHash is null/,
    );

    // 2. Reject mismatched referenceScriptCbor hash
    assert.throws(
      () =>
        bridge.makeTxUnspentOutput(
          {
            ref: { transactionId: "92".repeat(32), outputIndex: 0 },
            address: VK_USER_ADDR,
            value: mkValue(2_000_000n),
            datum: null,
            referenceScriptHash: "ff".repeat(28),
            referenceScriptCbor: validScriptCbor,
          },
          0,
        ),
      /does not match referenceScriptHash/,
    );

    // 3. Reject when out.setScriptRef is unavailable (fail closed instead of silently dropping)
    assert.throws(
      () =>
        bridgeNoSetScriptRef.makeTxUnspentOutput(
          {
            ref: { transactionId: "93".repeat(32), outputIndex: 0 },
            address: VK_USER_ADDR,
            value: mkValue(2_000_000n),
            datum: null,
            referenceScriptHash: validScriptHash.toUpperCase(),
            referenceScriptCbor: validScriptCbor,
          },
          0,
        ),
      /setScriptRef is unavailable/,
    );

    // 4. Valid matching hash succeeds (case-insensitive)
    const okUtxo = bridge.makeTxUnspentOutput(
      {
        ref: { transactionId: "94".repeat(32), outputIndex: 0 },
        address: VK_USER_ADDR,
        value: mkValue(2_000_000n),
        datum: null,
        referenceScriptHash: validScriptHash.toUpperCase(),
        referenceScriptCbor: validScriptCbor,
      },
      0,
    ) as { o: { scriptRef?: unknown } };
    assert.ok(okUtxo.o.scriptRef);

    // 5. makeValue sums mixed-case duplicate asset keys instead of overwriting
    const upperKey = USDM_KEY.toUpperCase();
    const lowerKey = USDM_KEY.toLowerCase();
    const builtVal = bridge.makeValue({
      lovelace: 5_000_000n,
      assets: {
        [upperKey]: 150n,
        [lowerKey]: 250n,
      },
    }) as { c: bigint; m?: Map<string, bigint> };
    assert.equal(builtVal.c, 5_000_000n);
    assert.equal(builtVal.m?.size, 1);
    assert.equal(builtVal.m?.get(`${H_USDM}${USDM_NAME_HEX}`.toLowerCase()), 400n);

    // 6. mergeValues normalizes asset keys to lowercase and sums mixed-case duplicates
    const merged = mergeValues(
      { lovelace: 2_000_000n, assets: { [upperKey]: 100n, [lowerKey]: 50n } },
      { lovelace: 3_000_000n, assets: { [upperKey]: 250n } },
    );
    assert.equal(merged.lovelace, 5_000_000n);
    assert.deepEqual(Object.keys(merged.assets), [lowerKey]);
    assert.equal(merged.assets[lowerKey], 400n);
  });

  it("Preview E2E Remediation: BlazeTxAdapter sorts EvaluatedTx.sortedInputs, guards Plutus-only wallet.getCollateral(), routes VK+datum & Script+null via addOutput, and gates globalRefs.vaultMint", async () => {
    const scriptAddr: Address = {
      paymentCredential: { type: "Script", hash: "ab".repeat(28) },
      stakeCredential: null,
    };
    const refLow: OutputReference = { transactionId: "10".repeat(32), outputIndex: 0 };
    const refHigh: OutputReference = { transactionId: "90".repeat(32), outputIndex: 0 };
    const userUtxo: Utxo = {
      ref: refLow,
      address: VK_USER_ADDR,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const scriptUtxo: Utxo = {
      ref: refHigh,
      address: scriptAddr,
      value: mkValue(5_000_000n),
      datum: pdConstr(0, []),
      referenceScriptHash: null,
    };
    const colTokenUtxo: Utxo = {
      ref: { transactionId: "21".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(12_000_000n, { [USDM_KEY]: 100n }),
      datum: null,
      referenceScriptHash: null,
    };
    const colSmallAda: Utxo = {
      ref: { transactionId: "22".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(5_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colTenAda: Utxo = {
      ref: { transactionId: "23".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colTwentyAda: Utxo = {
      ref: { transactionId: "24".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const calls = {
      getCollateral: 0,
      resolveUnspentOutputs: 0,
      providedCollateral: [] as unknown[],
      addOutputCount: 0,
      lockAssetsCount: 0,
      payAssetsCount: 0,
    };
    let collateralMode: "filter" | "throw" | "small-skip" | "small-acc" | "dup" = "filter";
    const colTwoAda: Utxo = {
      ref: { transactionId: "25".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(2_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colThreeAdaA: Utxo = {
      ref: { transactionId: "26".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(3_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colThreeAdaB: Utxo = {
      ref: { transactionId: "27".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(3_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colRefScript: Utxo = {
      ref: { transactionId: "28".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(15_000_000n),
      datum: null,
      referenceScriptHash: "ee".repeat(28),
    };

    const mockCore: BlazeCoreBridge = {
      addressFromHex: (h) => h,
      rewardAccountFromHex: (h) => h,
      plutusDataFromCbor: (h) => h,
      policyIdFromHex: (h) => h,
      assetNameFromHex: (h) => h,
      keyHashFromHex: (h) => h,
      makeValue: (v) => v,
      makeTxInput: (r) => r,
      makeTxOutput: (o) => o,
      makeTxUnspentOutput: (u) => u,
      fromBlazeUnspentOutput: (u) => u as Utxo,
    };

    // Emit CBOR with inputs in UNSORTED wire order [refHigh, refLow] to verify BlazeTxAdapter sorts sortedInputs!
    const buildTxWithUnsortedWireInputs = (includeCollateral: boolean) => {
      const base = encodeConwayTransaction({
        body: {
          networkId: 0,
          includeNetworkId: true,
          inputs: [refLow, refHigh],
          outputs: [
            { address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []) },
            { address: scriptAddr, value: mkValue(5_000_000n), datum: null },
          ],
          feeLovelace: 300_000n,
          ...(includeCollateral ? { collateralInputs: [colTenAda.ref] } : {}),
        },
        witnessSet: {
          redeemers: includeCollateral
            ? [{ tag: "spend", index: 1, data: pdConstr(0, []), exUnits: { mem: 100n, steps: 200n } }]
            : [],
        },
        isValid: true,
      });
      const lowCbor = `825820${refLow.transactionId}00`;
      const highCbor = `825820${refHigh.transactionId}00`;
      const unsortedBodyHex = base.txBodyHex.replace(`${lowCbor}${highCbor}`, `${highCbor}${lowCbor}`);
      const unsortedTxHex = base.txHex.replace(base.txBodyHex, unsortedBodyHex);
      return { toCbor: () => unsortedTxHex };
    };

    let currentHasScripts = false;
    const fakeBlaze: BlazeInstanceLike = {
      provider: {
        getParameters: async () => ({
          minFeeCoefficient: 44,
          minFeeConstant: 155381,
          maxTxSize: 16384,
          collateralPercentage: 150,
          coinsPerUtxoByte: 4310,
        }),
        resolveUnspentOutputs: async () => {
          calls.resolveUnspentOutputs += 1;
          return [colTenAda];
        },
      },
      wallet: {
        getCollateral: async () => {
          calls.getCollateral += 1;
          if (collateralMode === "throw") throw new Error("CIP-30 user declined collateral");
          if (collateralMode === "small-skip") return [colTwoAda, colRefScript, colTokenUtxo];
          if (collateralMode === "small-acc") return [colTwoAda, colThreeAdaA, colThreeAdaB, colRefScript];
          if (collateralMode === "dup") return [colTenAda, { ...colTenAda }, colTwentyAda];
          return [colTokenUtxo, colRefScript, colSmallAda, colTwentyAda, colTenAda];
        },
      },
      newTransaction: () => {
        const b: BlazeTxBuilderLike = {
          addInput: () => b,
          addReferenceInput: () => b,
          payAssets: () => {
            calls.payAssetsCount += 1;
            return b;
          },
          lockAssets: () => {
            calls.lockAssetsCount += 1;
            return b;
          },
          addOutput: () => {
            calls.addOutputCount += 1;
            return b;
          },
          addMint: () => b,
          addWithdrawal: () => b,
          addRequiredSigner: () => b,
          provideCollateral: (u) => {
            calls.providedCollateral = [...u];
            return b;
          },
          complete: async () => buildTxWithUnsortedWireInputs(currentHasScripts),
        };
        return b;
      },
      signTransaction: async (tx) => tx,
      submitTransaction: async () => "aa".repeat(32),
    };

    const adapter = new BlazeTxAdapter({
      blaze: fakeBlaze,
      core: mockCore,
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preview,
    });

    // 1. Script-free plan: getCollateral() is NOT invoked; VK+datum and Script+null both route via addOutput!
    currentHasScripts = false;
    await adapter.buildAndEvaluate({
      intent: "non-script-plan",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [
        { address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null },
        { address: scriptAddr, value: mkValue(5_000_000n), datum: null, referenceScriptHash: null },
      ],
      mints: [],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.equal(calls.getCollateral, 0, "must not call wallet.getCollateral() on script-free plans");
    assert.equal(calls.addOutputCount, 2, "both VK+datum and Script+null must route through tx.addOutput");
    assert.equal(calls.lockAssetsCount, 0);
    assert.equal(calls.payAssetsCount, 0);

    // 2. Plutus plan: getCollateral() filters out token-bearing UTxO, prefers >= 10 ADA smallest-first,
    //    pre-seeds utxoByKey (no resolveUnspentOutputs needed!), and returns sortedInputs canonically sorted!
    currentHasScripts = true;
    const ev = await adapter.buildAndEvaluate({
      intent: "plutus-plan",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [
        { address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null },
        { address: scriptAddr, value: mkValue(5_000_000n), datum: null, referenceScriptHash: null },
      ],
      mints: [],
      withdrawals: [],
      spendRedeemers: [{ inputRef: scriptUtxo.ref, redeemer: pdConstr(0, []) }],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.equal(calls.getCollateral, 1);
    assert.equal(
      calls.resolveUnspentOutputs,
      0,
      "pre-seeding collateral into utxoByKey avoids extra provider.resolveUnspentOutputs RPC",
    );
    assert.deepEqual(
      (calls.providedCollateral as Utxo[]).map((u) => u.value.lovelace),
      [10_000_000n],
      "token/refScript UTxOs excluded and a SINGLE smallest >= 10 ADA UTxO is passed to provideCollateral",
    );
    assert.deepEqual(
      ev.sortedInputs.map((u) => u.ref.transactionId),
      [refLow.transactionId, refHigh.transactionId],
      "EvaluatedTx.sortedInputs must be canonically sorted to align with indexedSpendRedeemers",
    );

    // 2b. < 10 ADA fallback: single 2 ADA UTxO (< 5 ADA floor) skips provideCollateral so Blaze uses coin selection;
    //     [3 ADA, 3 ADA] accumulates largest-first to >= 5 ADA; duplicate OutRefs are deduplicated.
    calls.providedCollateral = [];
    collateralMode = "small-skip";
    await adapter.buildAndEvaluate({
      intent: "plutus-small-skip",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null }],
      mints: [],
      withdrawals: [],
      spendRedeemers: [{ inputRef: scriptUtxo.ref, redeemer: pdConstr(0, []) }],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.equal(
      calls.providedCollateral.length,
      0,
      "single 2 ADA UTxO (< 5 ADA total) must skip provideCollateral to avoid Blaze checkOutputMinAda crash",
    );

    calls.providedCollateral = [];
    collateralMode = "small-acc";
    await adapter.buildAndEvaluate({
      intent: "plutus-small-acc",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null }],
      mints: [],
      withdrawals: [],
      spendRedeemers: [{ inputRef: scriptUtxo.ref, redeemer: pdConstr(0, []) }],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.deepEqual(
      (calls.providedCollateral as Utxo[]).map((u) => u.value.lovelace),
      [3_000_000n, 3_000_000n, 2_000_000n],
      "largest-first < 10 ADA accumulation targets >= 10 ADA (up to 3 inputs, accepting >= 5 ADA floor)",
    );

    calls.providedCollateral = [];
    collateralMode = "dup";
    await adapter.buildAndEvaluate({
      intent: "plutus-dup-dedup",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null }],
      mints: [],
      withdrawals: [],
      spendRedeemers: [{ inputRef: scriptUtxo.ref, redeemer: pdConstr(0, []) }],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.deepEqual(
      (calls.providedCollateral as Utxo[]).map((u) => u.ref.transactionId),
      [colTenAda.ref.transactionId],
      "duplicate OutRefs returned by getCollateral() must be deduplicated",
    );

    // 2c. Native-script mint (redeemer: null) must NOT trigger wallet.getCollateral()
    const gcBeforeNative = calls.getCollateral;
    currentHasScripts = false;
    await adapter.buildAndEvaluate({
      intent: "native-mint-no-collateral",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null }],
      mints: [{ policy: "cc".repeat(28), tokens: { aa: 1n }, redeemer: null }],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.equal(calls.getCollateral, gcBeforeNative, "native-script mint (redeemer === null) must not request collateral");

    // 3. Throwing CIP-30 getCollateral() falls back cleanly without crashing buildAndEvaluate
    currentHasScripts = true;
    calls.providedCollateral = [];
    const resolveBeforeThrow = calls.resolveUnspentOutputs;
    collateralMode = "throw";
    const evFallback = await adapter.buildAndEvaluate({
      intent: "plutus-throw-collateral",
      inputs: [scriptUtxo, userUtxo],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [
        { address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: pdConstr(0, []), referenceScriptHash: null },
      ],
      mints: [],
      withdrawals: [],
      spendRedeemers: [{ inputRef: scriptUtxo.ref, redeemer: pdConstr(0, []) }],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      feeLovelace: 0n,
      collateralReturn: null,
      totalCollateral: null,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });
    assert.equal(evFallback.sortedInputs.length, 2);
    assert.equal(calls.providedCollateral.length, 0, "provideCollateral must be skipped when getCollateral throws");
    assert.equal(evFallback.resolvedCollateralInputs.length, 1);
    assert.equal(
      calls.resolveUnspentOutputs,
      resolveBeforeThrow + 1,
      "when wallet.getCollateral() throws, Blaze falls back cleanly and post-complete resolves wallet-picked collateral",
    );

    // 4. wireShareSupplyDelta & wireCompanionCustodyDelta vaultMint gating
    const vmRef: OutputReference = { transactionId: "ee".repeat(32), outputIndex: 0 };
    const refsZero: (OutputReference | undefined)[] = [];
    wireShareSupplyDelta({
      vaultId: "aa".repeat(28),
      shareProfile: { kind: "Cip68Default", label: "7376414441" },
      stateInputRef: refLow,
      delta: 0n,
      mints: [],
      withdrawals: [],
      refInputs: refsZero,
      vaultMintRef: vmRef,
    });
    assert.equal(refsZero.length, 0, "delta === 0n must NOT attach vaultMint ref script");

    const refsMint: (OutputReference | undefined)[] = [];
    wireShareSupplyDelta({
      vaultId: "aa".repeat(28),
      shareProfile: { kind: "Cip68Default", label: "7376414441" },
      stateInputRef: refLow,
      delta: 1_000_000n,
      mints: [],
      withdrawals: [],
      refInputs: refsMint,
      vaultMintRef: vmRef,
    });
    assert.deepEqual(refsMint, [vmRef], "Cip68Default non-zero delta MUST attach vaultMint ref script");

    const refsCompanion: (OutputReference | undefined)[] = [];
    const compProto = {
      programmableLogicBase: "cc".repeat(28),
      programmableLogicGlobal: "dd".repeat(28),
      protocolParamsPolicy: "ee".repeat(28),
      registryPolicy: "ff".repeat(28),
    };
    const compAddr: Address = {
      paymentCredential: { type: "Script", hash: compProto.programmableLogicBase },
      stakeCredential: { type: "Inline", credential: { type: "Script", hash: "aa".repeat(28) } },
    };
    wireCompanionCustodyDelta({
      underlyingCip113: compProto,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      vaultId: "aa".repeat(28),
      stateInputRef: refLow,
      underlyingDelta: 500_000n,
      companionCustodyInputs: [
        {
          ref: { transactionId: "77".repeat(32), outputIndex: 0 },
          address: compAddr,
          value: mkValue(2_000_000n, { [USDM_KEY]: 1_000_000n }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      inputs: [],
      outputs: [],
      withdrawals: [],
      refInputs: refsCompanion,
      vaultMintRef: vmRef,
      contextLabel: "test-companion",
    });
    assert.deepEqual(refsCompanion, [vmRef], "CIP-113 companion custody withdraw MUST attach vaultMint ref script");
  });
});

// ============================================================================
// Stage 1C.3 — Browser-Pure `read-bridge.ts` & `BlazeTxAdapter` Ref-Script Guard
// ============================================================================

describe("Stage 1C.3 — Browser-Pure read-bridge.ts & BlazeTxAdapter Ref-Script Protection", () => {
  it("parseOutRefString, decodeConfigFromRead, decodeStateFromRead, buildConfigRefFromRead, buildStateUtxoFromRead & resolveGlobalRefsFromRead", () => {
    // 1. parseOutRefString strict validation
    const parsed = parseOutRefString(`${"AB".repeat(32)}#42`);
    assert.deepEqual(parsed, { transactionId: "ab".repeat(32), outputIndex: 42 });
    assert.throws(() => parseOutRefString("bad#0"), /Invalid OutRef string/);
    assert.throws(() => parseOutRefString(`${"ab".repeat(32)}#01`), /Invalid OutRef string/);
    assert.throws(() => parseOutRefString(`${"ab".repeat(32)}#-1`), /Invalid OutRef string/);

    // 2. Build a ManagedVault ConfigDatum + StateDatum holding physical LP/receipt tokens
    const vaultId = "ee".repeat(28);
    const lpPolicy = "f1".repeat(28);
    const lpTokenName = bytesToHex(utf8ToBytes("SUNDAE_LP"));
    const lpKey = assetKey(lpPolicy, lpTokenName);
    const preset = cvsPresets.managedVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      shareLabel: "svMGD",
      modules: moduleSetFromBlueprint(bp, { enableManaged: true }),
      admin: { kind: "Key", vkh: VKH_ADMIN },
      manager: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: VK_FEE_ADDR,
      valuationValidator: "f2".repeat(28),
      allowedAdapters: ["f3".repeat(28)],
      vaultId,
    });
    const config: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId,
      factoryPolicy: null,
      seed: { transactionId: "11".repeat(32), outputIndex: 0 },
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 6_000_000n,
    };
    const state: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId,
      configVersion: 1n,
      sequence: 5n,
      idleAssets: 25_000_000n,
      economicSupply: 50_000_000n,
      storageLovelace: 6_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: null,
      managed: {
        strategyNonce: 2n,
        deployedValue: 25_000_000n,
        liabilities: 0n,
        navAnchorNum: 1n,
        navAnchorDen: 1_000n,
        positionSlots: [],
      },
      epoch: null,
    };

    const configCbor = encodePlutusDataHex(encodeConfigDatum(config));
    const stateCbor = encodePlutusDataHex(encodeStateDatum(state));
    const stateAddrHex = encodeCardanoAddressHex(0, expectedStateAddress(config));
    const stateAddrBech32 = bech32Encode("addr_test", hexToBytes(stateAddrHex));

    const readResp = {
      basis: { stateRef: `${"33".repeat(32)}#1` },
      snapshot: {
        config: { configCbor },
        state: { stateCbor },
      },
      context: {
        configUtxo: {
          utxoRef: `${"22".repeat(32)}#0`,
          lovelace: "6000000",
          datumCbor: configCbor,
        },
        stateUtxo: {
          utxoRef: `${"33".repeat(32)}#1`,
          address: stateAddrBech32,
          lovelace: "6500000",
          assets: {
            [assetKey(vaultId, TOKEN_STATE_HEX)]: "1",
            [USDM_KEY]: "25000000",
            [lpKey]: "777000",
          },
          datumCbor: stateCbor,
        },
        referenceScripts: {
          stateGuard: `${"a1".repeat(32)}#0`,
          syncLogic: `${"a2".repeat(32)}#0`,
          managedLogic: `${"a3".repeat(32)}#0`,
          vaultMint: `${"a4".repeat(32)}#2`,
          batchLogic: null,
        },
      },
    };

    assert.equal(decodeConfigFromRead(readResp).vaultId, vaultId);
    assert.equal(decodeStateFromRead(readResp).sequence, 5n);
    assert.deepEqual(buildConfigRefFromRead(readResp), {
      transactionId: "22".repeat(32),
      outputIndex: 0,
    });

    // Preserves ALL physical assets (including ManagedVault LP receipt token!) + exact lovelace
    const stateUtxo = buildStateUtxoFromRead(config, readResp);
    assert.deepEqual(stateUtxo.ref, { transactionId: "33".repeat(32), outputIndex: 1 });
    assert.equal(stateUtxo.value.lovelace, 6_500_000n);
    assert.equal(stateUtxo.value.assets[assetKey(vaultId, TOKEN_STATE_HEX)], 1n);
    assert.equal(stateUtxo.value.assets[USDM_KEY], 25_000_000n);
    assert.equal(stateUtxo.value.assets[lpKey], 777_000n, "ManagedVault LP receipt token MUST be preserved");
    assert.deepEqual(stateUtxo.address, expectedStateAddress(config));

    // DirectCustody fallback when context.stateUtxo.assets is omitted
    const fallbackUtxo = buildStateUtxoFromRead(config, {
      context: {
        stateUtxo: {
          utxoRef: `${"33".repeat(32)}#1`,
          lovelace: "6000000",
          datumCbor: stateCbor,
        },
      },
    });
    assert.equal(fallbackUtxo.value.assets[assetKey(vaultId, TOKEN_STATE_HEX)], 1n);
    assert.equal(fallbackUtxo.value.assets[USDM_KEY], 25_000_000n);
    assert.equal(fallbackUtxo.value.assets[lpKey], undefined);

    // resolveGlobalRefsFromRead maps context.referenceScripts (including vaultMint) & honors overrides
    const overrideSync: OutputReference = { transactionId: "ff".repeat(32), outputIndex: 9 };
    const resolvedRefs = resolveGlobalRefsFromRead(readResp, { syncLogic: overrideSync });
    assert.deepEqual(resolvedRefs.stateGuard, { transactionId: "a1".repeat(32), outputIndex: 0 });
    assert.deepEqual(resolvedRefs.syncLogic, overrideSync);
    assert.deepEqual(resolvedRefs.managedLogic, { transactionId: "a3".repeat(32), outputIndex: 0 });
    assert.deepEqual(resolvedRefs.vaultMint, { transactionId: "a4".repeat(32), outputIndex: 2 });
    assert.equal(resolvedRefs.batchLogic, undefined);

    // Stage 1 R1 [B-LOW-10]: buildStateUtxoFromRead rejects mismatched StateDatum.vaultId vs ConfigDatum.vaultId
    assert.throws(
      () => buildStateUtxoFromRead({ ...config, vaultId: "ef".repeat(28) }, readResp),
      /does not match ConfigDatum vaultId/,
    );
  });

  it("deriveWalletVerificationContextForPlan derives exact verification rules strictly from TxPlan and passes verifyWalletEffects", async () => {
    const scriptHash = MODS.syncLogic!;
    const policy = "ab".repeat(28);
    const tokenName = bytesToHex(utf8ToBytes("svADA"));
    const userUtxo: Utxo = {
      ref: { transactionId: "11".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(50_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colUtxo: Utxo = {
      ref: { transactionId: "12".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const plan: TxPlan = {
      intent: "Browser.SyncDeposit",
      inputs: [userUtxo],
      referenceInputs: [],
      outputs: [
        {
          address: VK_USER_ADDR,
          value: mkValue(49_500_000n, { [assetKey(policy, tokenName)]: 1_000_000n }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      mints: [{ policy, tokens: { [tokenName]: 1_000_000n }, redeemer: pdConstr(0, []) }],
      withdrawals: [
        { credential: { type: "Script", hash: scriptHash }, lovelace: 0n, redeemer: pdConstr(0, []) },
      ],
      spendRedeemers: [],
      requiredSigners: [VKH_USER],
      certificates: [{ kind: "RegisterCredential", credential: { type: "Script", hash: policy } }],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: { 721: { hello: "world" } },
      collateralInputs: [colUtxo],
      collateralReturn: {
        address: VK_USER_ADDR,
        value: mkValue(9_250_000n),
        datum: null,
        referenceScriptHash: null,
      },
      totalCollateral: 750_000n,
      feeLovelace: 500_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };

    const verifyCtx = deriveWalletVerificationContextForPlan(plan, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      networkId: 0,
      maxFeeLovelace: 2_000_000n,
    });
    assert.deepEqual(verifyCtx.expectedMint, { [assetKey(policy, tokenName)]: 1_000_000n });
    assert.deepEqual(verifyCtx.allowedWithdrawZeroScripts, [scriptHash.toLowerCase()]);
    assert.deepEqual(verifyCtx.allowedSigners, [VKH_USER.toLowerCase()]);
    assert.equal(verifyCtx.allowedCertificates?.length, 1);
    assert.equal(verifyCtx.allowReferenceScriptsOnOutputs, false);
    assert.deepEqual(verifyCtx.allowedAuxiliaryLabels, [721]);

    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [userUtxo, colUtxo],
      keypairs: [KP_USER],
      networkId: 0,
    });
    const evaluated = await mockAdapter.buildAndEvaluate(plan);
    const approval = verifyWalletEffects(evaluated, verifyCtx);
    assert.equal(approval.feeLovelace, 500_000n);
    assert.equal(approval.userNetDeltas[assetKey(policy, tokenName)], 1_000_000n);
  });

  it("BlazeTxAdapter fails closed when wallet/coin-selector injects a reference-script UTxO as a spend input, while allowing explicit plan.inputs", async () => {
    const userUtxo: Utxo = {
      ref: { transactionId: "11".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const publishedRefUtxo: Utxo = {
      ref: { transactionId: "99".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(45_000_000n),
      datum: null,
      referenceScriptHash: MODS.stateGuard,
    };
    const knownRefWithoutHashUtxo: Utxo = {
      ref: { transactionId: "98".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const byKey = new Map<string, Utxo>([
      [`${userUtxo.ref.transactionId}#0`, userUtxo],
      [`${publishedRefUtxo.ref.transactionId}#0`, publishedRefUtxo],
      [`${knownRefWithoutHashUtxo.ref.transactionId}#0`, knownRefWithoutHashUtxo],
    ]);

    let extraInjectedInput: Utxo | null = publishedRefUtxo;

    const core: BlazeCoreBridge = {
      addressFromHex: (hex) => hex,
      rewardAccountFromHex: (hex) => hex,
      plutusDataFromCbor: (hex) => hex,
      policyIdFromHex: (hex) => hex,
      assetNameFromHex: (hex) => hex,
      keyHashFromHex: (hex) => hex,
      makeValue: (v) => v,
      makeTxInput: (ref) => ref,
      makeTxUnspentOutput: (u) => u,
      fromBlazeUnspentOutput: (raw) => raw as Utxo,
    };

    const blaze: BlazeInstanceLike = {
      provider: {
        async getParameters() {
          return { minFeeCoefficient: 44, minFeeConstant: 155_381 };
        },
        async resolveUnspentOutputs(inputs) {
          return (inputs as OutputReference[]).map((r) => {
            const found = byKey.get(`${r.transactionId.toLowerCase()}#${r.outputIndex}`);
            if (!found) throw new Error(`Missing UTxO ${r.transactionId}#${r.outputIndex}`);
            return found;
          });
        },
      },
      newTransaction(): BlazeTxBuilderLike {
        const addedInputs: Utxo[] = [];
        const b: BlazeTxBuilderLike = {
          addInput(u) {
            addedInputs.push(u as Utxo);
            return b;
          },
          addReferenceInput() {
            return b;
          },
          payAssets() {
            return b;
          },
          lockAssets() {
            return b;
          },
          addMint() {
            return b;
          },
          addWithdrawal() {
            return b;
          },
          addRequiredSigner() {
            return b;
          },
          async complete(): Promise<BlazeTransactionLike> {
            const allInputs = extraInjectedInput
              ? [...addedInputs, extraInjectedInput]
              : [...addedInputs];
            const totalIn = allInputs.reduce((acc, u) => acc + u.value.lovelace, 0n);
            const enc = encodeConwayTransaction({
              body: {
                networkId: 0,
                includeNetworkId: true,
                inputs: allInputs.map((u) => u.ref),
                outputs: [{ address: VK_USER_ADDR, value: mkValue(totalIn - 200_000n) }],
                feeLovelace: 200_000n,
              },
              isValid: true,
            });
            return { toCbor: () => enc.txHex, getId: () => enc.txBodyHash };
          },
        };
        return b;
      },
      async signTransaction(tx) {
        return tx;
      },
      async submitTransaction() {
        return "00".repeat(32);
      },
    };

    const adapter = new BlazeTxAdapter({
      blaze,
      core,
      networkId: 0,
      knownReferenceUtxos: new Map([[`${knownRefWithoutHashUtxo.ref.transactionId}#0`, knownRefWithoutHashUtxo]]),
    });

    const basePlan: TxPlan = {
      intent: "RefScriptProtectionTest",
      inputs: [userUtxo],
      referenceInputs: [],
      outputs: [
        { address: VK_USER_ADDR, value: mkValue(5_000_000n), datum: null, referenceScriptHash: null },
      ],
      mints: [],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 200_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };

    // 1. Wallet/coin-selector injects a UTxO with referenceScriptHash !== null -> REJECTED!
    extraInjectedInput = publishedRefUtxo;
    await assert.rejects(
      () => adapter.buildAndEvaluate(basePlan),
      /BlazeTxAdapter: wallet\/coin-selector attempted to spend reference-script UTxO 9999/,
    );

    // 2. Wallet/coin-selector injects a UTxO listed in knownReferenceUtxos -> REJECTED!
    extraInjectedInput = knownRefWithoutHashUtxo;
    await assert.rejects(
      () => adapter.buildAndEvaluate(basePlan),
      /BlazeTxAdapter: wallet\/coin-selector attempted to spend reference-script UTxO 9898/,
    );

    // 3. Explicitly listed in plan.inputs -> ALLOWED!
    extraInjectedInput = null;
    const explicitEval = await adapter.buildAndEvaluate({
      ...basePlan,
      inputs: [userUtxo, publishedRefUtxo],
    });
    assert.equal(explicitEval.sortedInputs.length, 2);
  });

  it("Round 1B [@cvs/tx]: cert-before-withdrawal ordering, min-UTxO silent-inflation guard, redeemer-index mismatch guard, fromBlazeUnspentOutput Plutus version, network option, and config/metadata read-bridge", async () => {
    // 1. [P2-M2] fromBlazeUnspentOutput detects Plutus V1/V2/V3/Native via .asPlutusV*() methods
    const core = createBlazeCoreBridge({
      Address: { fromBytes: (h: string) => h },
      RewardAccount: (h: string) => h,
      PlutusData: { fromCbor: (h: string) => h },
      PolicyId: (h: string) => h,
      AssetName: (h: string) => h,
      Ed25519KeyHashHex: (h: string) => h,
      Credential: { fromCore: (c: unknown) => c },
      TransactionId: (h: string) => h,
      AssetId: { fromParts: (p: string, n: string) => `${p}${n}` },
      Value: class {
        c: bigint;
        m?: unknown;
        constructor(c: bigint, m?: unknown) {
          this.c = c;
          this.m = m;
        }
      },
      TransactionInput: class {
        tx: string;
        i: bigint;
        constructor(tx: string, i: bigint) {
          this.tx = tx;
          this.i = i;
        }
      },
      TransactionOutput: class {
        a: unknown;
        v: unknown;
        constructor(a: unknown, v: unknown) {
          this.a = a;
          this.v = v;
        }
      },
      TransactionUnspentOutput: class {
        i: unknown;
        o: unknown;
        constructor(i: unknown, o: unknown) {
          this.i = i;
          this.o = o;
        }
      },
    } as unknown as BlazeCoreModuleLike);
    const makeMockBlazeUtxo = (scriptRefObj: unknown) => ({
      input: () => ({ transactionId: () => "ab".repeat(32), index: () => 0n }),
      output: () => ({
        address: () => ({ toBytes: () => encodeCardanoAddressHex(0, VK_USER_ADDR) }),
        amount: () => ({ coin: () => 5_000_000n, multiasset: () => undefined }),
        datum: () => undefined,
        scriptRef: () => scriptRefObj,
      }),
    });
    assert.equal(
      core.fromBlazeUnspentOutput!(makeMockBlazeUtxo({ hash: () => "11".repeat(28), asPlutusV3: () => ({}) }))
        .referenceScriptVersion,
      3,
    );
    assert.equal(
      core.fromBlazeUnspentOutput!(makeMockBlazeUtxo({ hash: () => "22".repeat(28), asPlutusV2: () => ({}) }))
        .referenceScriptVersion,
      2,
    );
    assert.equal(
      core.fromBlazeUnspentOutput!(makeMockBlazeUtxo({ hash: () => "33".repeat(28), asPlutusV1: () => ({}) }))
        .referenceScriptVersion,
      1,
    );
    assert.equal(
      core.fromBlazeUnspentOutput!(makeMockBlazeUtxo({ hash: () => "44".repeat(28), asNative: () => ({}) }))
        .referenceScriptVersion,
      0,
    );

    // 2. [P0-4, P1-7, P1-8, P2-M1, P2-M3] BlazeTxAdapter ordering, wallet ref-script filter, min-UTxO & redeemer guards
    const callOrder: string[] = [];
    const userUtxo: Utxo = {
      ref: { transactionId: "11".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const colSmallA = makeMockBlazeUtxo(undefined);
    (colSmallA as { input: () => { transactionId: () => string; index: () => bigint } }).input = () => ({
      transactionId: () => "c1".repeat(32),
      index: () => 0n,
    });
    const colSmallB = makeMockBlazeUtxo(undefined);
    (colSmallB as { input: () => { transactionId: () => string; index: () => bigint } }).input = () => ({
      transactionId: () => "c2".repeat(32),
      index: () => 0n,
    });
    const colRefScript = makeMockBlazeUtxo({ hash: () => "77".repeat(28), asPlutusV3: () => ({}) });
    (colRefScript as { input: () => { transactionId: () => string; index: () => bigint } }).input = () => ({
      transactionId: () => "c3".repeat(32),
      index: () => 0n,
    });

    let providedCollateralCount = 0;
    let inflateOutput0 = false;
    let corruptSpendRedeemerIdx = false;

    const mockBlaze: BlazeInstanceLike = {
      provider: {
        async getParameters() {
          return { minFeeCoefficient: 44, minFeeConstant: 155381, maxTxSize: 16384, collateralPercentage: 150, coinsPerUtxoByte: 4310 };
        },
      },
      wallet: {
        async getCollateral() {
          return [];
        },
        async getUnspentOutputs() {
          return [colSmallA, colSmallB, colRefScript];
        },
      },
      newTransaction() {
        const addedInputs: OutputReference[] = [];
        const b: BlazeTxBuilderLike = {
          addInput(u: unknown) {
            const stub = u as { i: { tx: string; i: bigint } };
            addedInputs.push({ transactionId: stub.i.tx, outputIndex: Number(stub.i.i) });
            return b;
          },
          addReferenceInput() { return b; },
          payAssets() { return b; },
          lockAssets() { return b; },
          addOutput() { return b; },
          addMint() { return b; },
          addWithdrawal() {
            callOrder.push("withdrawal");
            return b;
          },
          addDeregisterStake() {
            callOrder.push("cert");
            return b;
          },
          addRequiredSigner() { return b; },
          provideCollateral(cols: readonly unknown[]) {
            providedCollateralCount = cols.length;
            return b;
          },
          setValidFrom() { return b; },
          setValidUntil() { return b; },
          async complete() {
            const out0Lovelace = inflateOutput0 ? 2_500_000n : 2_000_000n;
            const enc = encodeConwayTransaction({
              body: {
                networkId: 0,
                includeNetworkId: true,
                inputs: addedInputs,
                outputs: [
                  {
                    address: { paymentCredential: { type: "Script", hash: MODS.stateGuard }, stakeCredential: null },
                    value: mkValue(out0Lovelace),
                    datum: pdConstr(0, []),
                  },
                ],
                withdrawals: [
                  {
                    credential: { type: "Script", hash: MODS.syncLogic! },
                    lovelace: 0n,
                  },
                ],
                feeLovelace: 200_000n,
              },
              witnessSet: {
                redeemers: [
                  {
                    tag: "spend",
                    index: corruptSpendRedeemerIdx ? 1 : 0,
                    data: pdConstr(0, []),
                    exUnits: { mem: 100n, steps: 100n },
                  },
                  {
                    tag: "withdraw",
                    index: 0,
                    data: pdConstr(1, []),
                    exUnits: { mem: 100n, steps: 100n },
                  },
                  {
                    tag: "cert",
                    index: 0,
                    data: pdConstr(0, []),
                    exUnits: { mem: 100n, steps: 100n },
                  },
                ],
              },
              isValid: true,
            });
            return { toCbor: () => enc.txHex, getId: () => enc.txBodyHash };
          },
        };
        return b;
      },
      async signTransaction(tx) { return tx; },
      async submitTransaction() { return "00".repeat(32); },
    };

    // [P2-M3] network conflict rejected, network="preview" accepted
    assert.throws(
      () => new BlazeTxAdapter({ blaze: mockBlaze, core, networkId: 1, network: "preview" }),
      /requires networkId 0/,
    );
    const previewAdapter = new BlazeTxAdapter({ blaze: mockBlaze, core, networkId: 0, network: "preview" });
    const plan: TxPlan = {
      intent: "Round1B.CertOrderAndGuards",
      inputs: [userUtxo],
      referenceInputs: [],
      outputs: [
        {
          address: { paymentCredential: { type: "Script", hash: MODS.stateGuard }, stakeCredential: null },
          value: mkValue(2_000_000n),
          datum: pdConstr(0, []),
          referenceScriptHash: null,
        },
      ],
      mints: [],
      withdrawals: [{ credential: { type: "Script", hash: MODS.syncLogic! }, lovelace: 0n, redeemer: pdConstr(1, []) }],
      spendRedeemers: [{ inputRef: userUtxo.ref, redeemer: pdConstr(0, []) }],
      requiredSigners: [],
      certificates: [{ kind: "UnregisterCredential", credential: { type: "Script", hash: "aa".repeat(28) }, redeemer: pdConstr(0, []) }],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 200_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };

    await previewAdapter.buildAndEvaluate(plan);
    assert.deepEqual(callOrder, ["cert", "withdrawal"], "Certificates must be added BEFORE withdrawals");
    assert.equal(providedCollateralCount, 2, "Collateral fallback should pick both 5 ADA UTxOs to reach 10 ADA while skipping scriptRef UTxO");

    // [P1-8] Silent Blaze min-UTxO inflation on datum-bearing output fails closed
    inflateOutput0 = true;
    await assert.rejects(
      () => previewAdapter.buildAndEvaluate(plan),
      /lovelace was silently altered from 2000000 to 2500000/,
    );
    inflateOutput0 = false;

    // [P2-M1] Upstream spend redeemer index mismatch fails closed
    corruptSpendRedeemerIdx = true;
    await assert.rejects(
      () => previewAdapter.buildAndEvaluate(plan),
      /spend redeemer index mismatch/,
    );
    corruptSpendRedeemerIdx = false;

    // 3. [P0-1, P1-9] buildConfigUtxoFromRead, buildMetadataUtxoFromRead, resolveGlobalRefsFromRead (factoryMint/valuationValidator/cip113Issuance), and buildFinalizeCloseTx factoryMint wiring
    const bp = loadCvsBlueprint(readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"));
    const mods = moduleSetFromBlueprint(bp);
    const factoryPolicy = "52".repeat(28);
    const seedRef: OutputReference = { transactionId: "44".repeat(32), outputIndex: 0 };
    const vid = applyVaultMint(bp, seedRef).hash;
    const cfg: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId: vid,
      factoryPolicy,
      seed: seedRef,
      configVersion: 1n,
      terms: {
        networkDomain: "00".repeat(32),
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
        accountingProfile: { kind: "DirectCustody" },
        stakeRef: null,
        virtualShares: 1_000n,
        virtualAssets: 1n,
        maxBacking: null,
        fees: { entryBps: 0n, exitBps: 0n, managementBps: 0n, performanceBps: 0n, feeRecipient: VK_USER_ADDR },
        settlers: { kind: "OpenAnySettler" },
        executionModes: 15,
        maxBatch: 8,
        maxRequestTtlMs: 3_600_000n,
        maxTxValidityMs: 300_000n,
        epochDrainTimeoutMs: 0n,
        minPartialRemainder: 0n,
        descriptorHash: null,
      },
      modules: mods,
      governance: {
        admin: { kind: "Key", vkh: VKH_USER },
        pauseAuthority: null,
        manager: null,
        metadataAuthority: null,
        timelockDelayMs: 0n,
        maxPauseDurationMs: 86_400_000n,
        minReserveTopupLovelace: 2_000_000n,
      },
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    const cfgRead = {
      snapshot: { config: { configCbor: encodePlutusDataHex(encodeConfigDatum(cfg)) } },
      context: {
        configUtxo: { utxoRef: `${"c1".repeat(32)}#0`, lovelace: "2000000" },
        metadataUtxo: { utxoRef: `${"d1".repeat(32)}#2` },
        referenceScripts: {
          factoryMint: `${"f1".repeat(32)}#0`,
          valuationValidator: `${"f2".repeat(32)}#1`,
          cip113Issuance: `${"f3".repeat(32)}#2`,
        },
      },
    };
    const cfgUtxo = buildConfigUtxoFromRead(cfg, cfgRead);
    assert.equal(cfgUtxo.value.assets[assetKey(vid, TOKEN_CONFIG_HEX)], 1n);
    assert.equal(cfgUtxo.value.assets[assetKey(factoryPolicy, vid)], 1n);
    const metaUtxo = buildMetadataUtxoFromRead(cfg, cfgRead, { lovelace: 2_000_000n });
    assert.ok(metaUtxo !== null);
    assert.equal(metaUtxo.value.lovelace, 2_000_000n);
    const refs = resolveGlobalRefsFromRead(cfgRead);
    assert.deepEqual(refs.factoryMint, { transactionId: "f1".repeat(32), outputIndex: 0 });
    assert.deepEqual(refs.valuationValidator, { transactionId: "f2".repeat(32), outputIndex: 1 });
    assert.deepEqual(refs.cip113Issuance, { transactionId: "f3".repeat(32), outputIndex: 2 });

    const closeState: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId: vid,
      configVersion: 1n,
      sequence: 2n,
      idleAssets: 0n,
      economicSupply: 0n,
      storageLovelace: 2_000_000n,
      health: { kind: "Closing", closeAfter: 1_700_000_000_000n, insolvent: false },
      pause: null,
      fees: null,
      managed: null,
      epoch: null,
    };
    const closePlan = buildFinalizeCloseTx({
      config: cfg,
      configUtxo: cfgUtxo,
      stateUtxo: {
        ref: { transactionId: "e1".repeat(32), outputIndex: 1 },
        address: { paymentCredential: { type: "Script", hash: mods.stateGuard }, stakeCredential: null },
        value: mkValue(2_000_000n, { [assetKey(vid, TOKEN_STATE_HEX)]: 1n }),
        datum: encodeStateDatum(closeState),
        referenceScriptHash: null,
      },
      metadataUtxo: metaUtxo,
      sweepAddress: VK_USER_ADDR,
      adminSigners: [VKH_USER],
      txLower: 1_700_000_100_000n,
      txUpper: 1_700_000_300_000n,
      slotConfig: CARDANO_SLOT_CONFIGS.preview,
      globalRefs: refs,
      providedScripts: ["aa".repeat(16)],
    });
    assert.ok(
      closePlan.referenceInputs.some((r) => r.transactionId === "f1".repeat(32) && r.outputIndex === 0),
      "buildFinalizeCloseTx must include globalRefs.factoryMint when factoryPolicy != null",
    );
    assert.deepEqual(closePlan.providedScripts, ["aa".repeat(16)]);
  });

  it("Round 1-of-2 regressions: mixed VK+Script withdrawal sort, rejected getCollateral fallback, empty configCbor fallback, and globalRefs.factoryMint", async () => {
    // 1. Empty configCbor string falls back cleanly to encodeConfigDatum(config)
    const bp = loadCvsBlueprint(
      readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
    );
    const mods = moduleSetFromBlueprint(bp);
    const seedRef: OutputReference = { transactionId: "a2".repeat(32), outputIndex: 1 };
    const vid = applyVaultMint(bp, seedRef).hash;
    const cfg: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: 3,
      vaultId: vid,
      factoryPolicy: null,
      seed: seedRef,
      configVersion: 1n,
      terms: {
        networkDomain: "00".repeat(32),
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
        accountingProfile: { kind: "DirectCustody" },
        stakeRef: null,
        virtualShares: 1_000n,
        virtualAssets: 1n,
        maxBacking: null,
        fees: { entryBps: 0n, exitBps: 0n, managementBps: 0n, performanceBps: 0n, feeRecipient: VK_USER_ADDR },
        settlers: { kind: "OpenAnySettler" },
        executionModes: 15,
        maxBatch: 8,
        maxRequestTtlMs: 3_600_000n,
        maxTxValidityMs: 300_000n,
        epochDrainTimeoutMs: 0n,
        minPartialRemainder: 0n,
        descriptorHash: null,
      },
      modules: mods,
      governance: {
        admin: { kind: "Key", vkh: VKH_USER },
        pauseAuthority: null,
        manager: null,
        metadataAuthority: null,
        timelockDelayMs: 0n,
        maxPauseDurationMs: 86_400_000n,
        minReserveTopupLovelace: 2_000_000n,
      },
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    const emptyCfgUtxo = buildConfigUtxoFromRead(cfg, {
      snapshot: { config: { configCbor: "   " } },
      context: { configUtxo: { utxoRef: `${"c2".repeat(32)}#0`, lovelace: "2000000" } },
    });
    assert.ok(emptyCfgUtxo.datum !== null, "empty configCbor must fall back to encodeConfigDatum(cfg)");

    // 2. BlazeTxAdapter sorts withdrawals by Cardano Ledger Ord RewardAccount (Script < VerificationKey even when VK hash < Script hash)
    //    AND falls back to wallet.getUnspentOutputs() when wallet.getCollateral() returns only non-eligible UTxOs.
    const addedWithdrawals: string[] = [];
    let providedCollateralIds: string[] = [];
    const badCollateralUtxo = {
      input: () => ({ transactionId: () => "b1".repeat(32), index: () => 0n }),
      output: () => ({
        address: () => ({ toBytes: () => encodeCardanoAddressHex(0, VK_USER_ADDR) }),
        amount: () => ({ coin: () => 5_000_000n, multiasset: () => new Map([["x", 1n]]) }),
        scriptRef: () => undefined,
      }),
    };
    const goodWalletUtxo = {
      input: () => ({ transactionId: () => "b2".repeat(32), index: () => 0n }),
      output: () => ({
        address: () => ({ toBytes: () => encodeCardanoAddressHex(0, VK_USER_ADDR) }),
        amount: () => ({ coin: () => 12_000_000n, multiasset: () => undefined }),
        scriptRef: () => undefined,
      }),
    };
    const basePlan: TxPlan = {
      intent: "mixed_withdrawal_and_collateral_fallback",
      inputs: [
        {
          ref: { transactionId: "a1".repeat(32), outputIndex: 0 },
          address: VK_USER_ADDR,
          value: mkValue(5_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      referenceInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(2_000_000n), datum: null, referenceScriptHash: null }],
      mints: [],
      // Deliberately put VerificationKey ("00"...) BEFORE Script ("ff"...) to prove canonical sort!
      withdrawals: [
        { credential: { type: "VerificationKey", hash: "00".repeat(28) }, lovelace: 0n, redeemer: null },
        { credential: { type: "Script", hash: "ff".repeat(28) }, lovelace: 0n, redeemer: pdConstr(0, []) },
      ],
      spendRedeemers: [],
      certificates: [],
      requiredSigners: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 200_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };
    const fakeTxBuilder = {
      addInput() { return this; },
      addReferenceInput() { return this; },
      addOutput() { return this; },
      payLovelace() { return this; },
      payAssets() { return this; },
      addMint() { return this; },
      addWithdrawal(rewardAccount: unknown) {
        addedWithdrawals.push(String(rewardAccount));
        return this;
      },
      addRegisterStake() { return this; },
      addDeregisterStake() { return this; },
      addRequiredSigner() { return this; },
      provideScript() { return this; },
      provideCollateral(utxos: readonly { input(): { transactionId(): string } }[]) {
        providedCollateralIds = utxos.map((u) => u.input().transactionId());
        return this;
      },
      setValidFrom() { return this; },
      setValidUntil() { return this; },
      async complete() {
        const mockAdapter = new InMemoryMockTxAdapter({
          utxos: basePlan.inputs,
          networkId: 0,
        });
        const ev = await mockAdapter.buildAndEvaluate(basePlan);
        return { toCbor: () => ev.txHex };
      },
    };
    const fakeBlaze = {
      provider: {
        async getParameters() {
          return {
            minFeeCoefficient: 44,
            minFeeConstant: 155381,
            coinsPerUtxoByte: 4310,
            maxTxSize: 16384,
            maxExecutionUnitsPerTransaction: { memory: 14_000_000, steps: 10_000_000_000 },
          };
        },
        async getUnspentOutputs() { return []; },
        async resolveUnspentOutputs() { return []; },
      },
      wallet: {
        async getCollateral() { return [badCollateralUtxo]; },
        async getUnspentOutputs() { return [badCollateralUtxo, goodWalletUtxo]; },
      },
      newTransaction() { return fakeTxBuilder; },
      async signTransaction(tx: unknown) { return tx; },
      async submitTransaction() { return "00".repeat(32); },
    };
    const fakeCore: BlazeCoreModuleLike = {
      Address: { fromBytes: (hex) => ({ toBytes: () => hex }) },
      RewardAccount: (bech32) => bech32,
      PlutusData: { fromCbor: (hex) => ({ toCbor: () => hex }) },
      PolicyId: (hex) => hex,
      AssetName: (hex) => hex,
      AssetId: (hex) => hex,
      Ed25519KeyHashHex: (hex) => hex,
      TransactionId: (hex) => hex,
      Value: class {
        c: bigint;
        m?: Map<unknown, bigint>;
        constructor(c: bigint, m?: Map<unknown, bigint>) {
          this.c = c;
          this.m = m;
        }
      },
      TransactionInput: class {
        t: unknown;
        i: bigint;
        constructor(t: unknown, i: bigint) {
          this.t = t;
          this.i = i;
        }
      },
      TransactionOutput: class {
        a: unknown;
        v: unknown;
        constructor(a: unknown, v: unknown) {
          this.a = a;
          this.v = v;
        }
        setDatum() {}
        setScriptRef() {}
      },
      TransactionUnspentOutput: class {
        i: unknown;
        o: unknown;
        constructor(i: unknown, o: unknown) {
          this.i = i;
          this.o = o;
        }
      },
      Datum: { newInlineData: (d) => d },
      Script: { newPlutusV3Script: (s) => s },
      PlutusV3Script: class {
        s: string;
        constructor(s: string) {
          this.s = s;
        }
      },
      Credential: { fromCore: (c) => c },
    };
    const blazeAdapter = new BlazeTxAdapter({
      blaze: fakeBlaze as unknown as BlazeInstanceLike,
      core: createBlazeCoreBridge(fakeCore),
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preview,
    });
    await blazeAdapter.buildAndEvaluate(basePlan);
    // Script reward account (header 0xf0 -> "stake_test17...") must come BEFORE VerificationKey (header 0xe0 -> "stake_test1u...")
    assert.equal(addedWithdrawals.length, 2);
    assert.ok(
      addedWithdrawals[0]!.startsWith("stake_test17"),
      `Expected Script withdrawal first (Ord RewardAccount), got ${addedWithdrawals[0]}`,
    );
    assert.ok(
      addedWithdrawals[1]!.startsWith("stake_test1u"),
      `Expected VerificationKey withdrawal second, got ${addedWithdrawals[1]}`,
    );
    assert.deepEqual(
      providedCollateralIds,
      ["b2".repeat(32)],
      "When getCollateral() returns only non-eligible UTxOs, must fall back to wallet.getUnspentOutputs()",
    );
  });
});
