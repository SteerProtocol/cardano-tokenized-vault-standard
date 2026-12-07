import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CIP67_FT_PREFIX_HEX,
  CVS_MAGIC_HEX,
  TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  compareBytes,
  compareOutRef,
  decodePlutusData,
  hexToBytes,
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
  encodeStateDatum,
  loadCvsBlueprint,
  moduleSetFromBlueprint,
} from "@cvs/schemas";
import {
  BlazeTxAdapter,
  BoundedTtlCache,
  CARDANO_SLOT_CONFIGS,
  assetKey,
  attachVkeyWitnessesToConwayTx,
  bech32Encode,
  buildInitializeVaultTx,
  buildSyncTx,
  companionCustodyAddress,
  compareLedgerRewardAccount,
  createBlazeCoreBridge,
  createMockEd25519Keypair,
  cvsPresets,
  decodeCardanoAddressHex,
  decodeConwayTransaction,
  decodeRewardAccountHex,
  encodeCardanoAddressHex,
  encodeConwayTransaction,
  encodeRewardAccountHex,
  expectedStateAddress,
  mkValue,
  posixMsToSlot,
  verifySignedWitnessBinding,
  verifyWalletEffects,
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
    const refUtxoWithScript: Utxo = {
      ref: { transactionId: "a1".repeat(32), outputIndex: 0 },
      address: VK_USER_ADDR,
      value: mkValue(2_000_000n),
      datum: null,
      referenceScriptHash: "cc".repeat(28),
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
