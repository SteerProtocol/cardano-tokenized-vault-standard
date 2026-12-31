// Provider-Agnostic `TxAdapter` Port, Canonical `TxPlan` IR, and Global Reference Script Registry (CVS-ECOSYSTEM §5.2).
// Blaze (`@blaze-cardano/sdk`), Mesh, Lucid Evolution, or institutional signers implement `TxAdapter`
// while delegating ExUnits evaluation to the configured provider (e.g., Ogmios evaluateTransaction).
// Browser/Edge-safe: zero Node built-ins.

import { ed25519 } from "@noble/curves/ed25519";
import {
  blake2b224Hex,
  bytesToHex,
  compareBytes,
  compareOutRef,
  concatBytes,
  hexToBytes,
  type Address,
  type Asset,
  type Credential,
  type Hash28,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import {
  CARDANO_SLOT_CONFIGS,
  attachVkeyWitnessesToConwayTx,
  compareLedgerRewardAccount,
  decodeConwayTransaction,
  encodeConwayTransaction,
  posixMsToSlot,
  snapValidityRangeToSlots,
  type CardanoNetworkId,
  type ConwayProposalProcedureEncodeInput,
  type ConwayRedeemerEncodeInput,
  type ConwayVotingProcedureEncodeInput,
  type DecodedVkeyWitness,
  type SlotConfig,
  type Value,
} from "./conway-cbor.ts";

export type { Value };

export type ReferenceScriptVersion = 0 | 1 | 2 | 3;

export interface Utxo {
  readonly ref: OutputReference;
  readonly address: Address;
  readonly value: Value;
  readonly datum: PlutusData | null;
  readonly referenceScriptHash: Hash28 | null;
  readonly referenceScriptCbor?: HexString;
  readonly referenceScriptVersion?: ReferenceScriptVersion;
}

export interface PlannedOutput {
  readonly address: Address;
  readonly value: Value;
  readonly datum: PlutusData | null;
  readonly referenceScriptHash: Hash28 | null;
  readonly referenceScriptCbor?: HexString;
  readonly referenceScriptVersion?: ReferenceScriptVersion;
}

export interface PlannedWithdrawal {
  readonly credential: Credential;
  readonly lovelace: bigint;
  readonly redeemer: PlutusData | null;
}

export type PlannedCertificate =
  | { readonly kind: "RegisterCredential"; readonly credential: Credential }
  | { readonly kind: "UnregisterCredential"; readonly credential: Credential; readonly redeemer: PlutusData | null }
  | { readonly kind: "DelegatePool"; readonly credential: Credential; readonly poolId: Hash28 }
  | { readonly kind: "DelegateVote"; readonly credential: Credential; readonly drep: string };

export interface PlannedMint {
  readonly policy: Hash28;
  readonly tokens: Readonly<Record<HexString, bigint>>; // assetNameHex -> signed delta
  readonly redeemer: PlutusData | null;
}

export interface SpendRedeemerEntry {
  readonly inputRef: OutputReference;
  readonly redeemer: PlutusData;
}

export interface TxPlan {
  readonly intent: string;
  readonly inputs: readonly Utxo[];
  readonly referenceInputs: readonly OutputReference[];
  readonly outputs: readonly PlannedOutput[];
  readonly mints: readonly PlannedMint[];
  readonly withdrawals: readonly PlannedWithdrawal[];
  readonly spendRedeemers: readonly SpendRedeemerEntry[];
  readonly requiredSigners: readonly Hash28[];
  readonly certificates: readonly PlannedCertificate[];
  readonly validityRange: { readonly validFrom: bigint | null; readonly validTo: bigint | null };
  readonly auxiliaryData: Readonly<Record<number, unknown>> | null;
  readonly collateralInputs: readonly Utxo[];
  readonly collateralReturn: PlannedOutput | null;
  readonly totalCollateral: bigint | null;
  readonly feeLovelace: bigint;
  readonly votingProcedures: readonly unknown[];
  readonly proposalProcedures: readonly unknown[];
  readonly donationLovelace: bigint;
  /** Optional Plutus V3 script CBOR hex strings to provide directly in the witness set. */
  readonly providedScripts?: readonly HexString[];
}

export interface GlobalReferenceScripts {
  readonly stateGuard?: OutputReference;
  readonly requestGuard?: OutputReference;
  readonly claimScript?: OutputReference;
  readonly configGuard?: OutputReference;
  readonly metadataGuard?: OutputReference;
  readonly lifecycleLogic?: OutputReference;
  readonly adminLogic?: OutputReference;
  readonly syncLogic?: OutputReference;
  readonly batchLogic?: OutputReference;
  readonly epochBatchLogic?: OutputReference;
  readonly managedLogic?: OutputReference;
  readonly epochLogic?: OutputReference;
  readonly cvsVaultPricer?: OutputReference;
  readonly registryGuard?: OutputReference;
  readonly cip113Global?: OutputReference;
  readonly cip113Base?: OutputReference;
  readonly cip113ProtocolParams?: OutputReference;
  readonly cip113RegistryNode?: OutputReference;
  /** Optional per-vault parameterized `vault_mint(seedOutRef)` reference script UTxO. */
  readonly vaultMint?: OutputReference;
  /** Optional parameterized `factory_mint(seedOutRef, registryGuard)` reference script UTxO (for `FinalizeClose`). */
  readonly factoryMint?: OutputReference;
  /** Optional custom ManagedVault `valuation_validator` reference script UTxO (e.g., adapter valuation script). */
  readonly valuationValidator?: OutputReference;
  /** Optional per-vault parameterized CIP-113 `issuance_logic` reference script UTxO. */
  readonly cip113Issuance?: OutputReference;
}

export interface ExUnits {
  readonly mem: bigint;
  readonly steps: bigint;
}

export interface EvaluatedTx {
  readonly plan: TxPlan;
  /** Canonical sorted inputs matching Conway #6.258 ordering */
  readonly sortedInputs: readonly Utxo[];
  /** Resolved collateral UTxOs corresponding to `tx.body.collateral_inputs` */
  readonly resolvedCollateralInputs: readonly Utxo[];
  /** Spend redeemers indexed strictly by position in `sortedInputs` */
  readonly indexedSpendRedeemers: readonly { readonly index: number; readonly redeemer: PlutusData }[];
  /** Full canonical Conway transaction CBOR hex (authoritative source of truth for verifier) */
  readonly txHex: HexString;
  readonly txBodyHex: HexString;
  readonly txBodyHash: HexString;
  readonly exUnits: Readonly<Record<string, ExUnits>>;
  readonly feeLovelace: bigint;
}

export interface SignedTx {
  readonly evaluated: EvaluatedTx;
  readonly vkeyWitnesses: readonly { readonly vkeyHex: HexString; readonly signatureHex: HexString }[];
  readonly txHex: HexString;
}

export interface ProtocolParameters {
  readonly minFeeA: bigint;
  readonly minFeeB: bigint;
  readonly maxTxSize: number;
  readonly collateralPercentage: number;
  readonly coinsPerUtxoByte: bigint;
}

/**
 * Provider-agnostic TxAdapter port (CVS-ECOSYSTEM §5.2).
 * Implementations (Blaze + Ogmios, Mesh, Lucid, institutional signers) plug into `@cvs/tx`
 * without altering any vault builder or Conway verifier logic.
 */
export interface TxAdapter {
  readonly name: string;
  getProtocolParameters(): Promise<ProtocolParameters>;
  getUtxosAt(address: Address): Promise<readonly Utxo[]>;
  buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx>;
  signTx(evaluated: EvaluatedTx): Promise<SignedTx>;
  submitTx(signed: SignedTx): Promise<HexString>;
}

// ----------------------------------------------------------------------------
// Value helpers
// ----------------------------------------------------------------------------

export function assetKey(policy: Hash28, nameHex: HexString): string {
  return `${policy}.${nameHex}`;
}

export function valueOfAsset(v: Value, asset: Asset): bigint {
  if (asset.kind === "Ada") return v.lovelace;
  return v.assets[assetKey(asset.policy, asset.name)] ?? 0n;
}

export function mkValue(
  lovelace: bigint,
  assets: Readonly<Record<string, bigint>> = {},
): Value {
  const clean: Record<string, bigint> = {};
  for (const [k, q] of Object.entries(assets)) {
    if (q !== 0n) clean[k] = q;
  }
  return { lovelace, assets: clean };
}

export function addAssetToValue(v: Value, asset: Asset, delta: bigint): Value {
  if (asset.kind === "Ada") {
    return { lovelace: v.lovelace + delta, assets: { ...v.assets } };
  }
  const key = assetKey(asset.policy, asset.name);
  const next = { ...v.assets };
  const qty = (next[key] ?? 0n) + delta;
  if (qty === 0n) delete next[key];
  else next[key] = qty;
  return { lovelace: v.lovelace, assets: next };
}

export function mergeValues(a: Value, b: Value): Value {
  const map = new Map<string, bigint>();
  for (const [k, q] of Object.entries(a.assets)) {
    const lk = k.toLowerCase();
    map.set(lk, (map.get(lk) ?? 0n) + q);
  }
  for (const [k, q] of Object.entries(b.assets)) {
    const lk = k.toLowerCase();
    map.set(lk, (map.get(lk) ?? 0n) + q);
  }
  const assets: Record<string, bigint> = {};
  for (const [k, q] of map.entries()) {
    if (q !== 0n) assets[k] = q;
  }
  return { lovelace: a.lovelace + b.lovelace, assets };
}

/**
 * Canonicalize a `TxPlan`'s inputs & Spend redeemers into Conway #6.258 order:
 * `(tx_id_bytes lexicographic ASC, output_index integer ASC)`.
 */
export function canonicalizePlanInputs(plan: TxPlan): {
  readonly sortedInputs: readonly Utxo[];
  readonly indexedSpendRedeemers: readonly { readonly index: number; readonly redeemer: PlutusData }[];
} {
  const sortedInputs = [...plan.inputs].sort((a, b) => compareOutRef(a.ref, b.ref));
  const indexByKey = new Map<string, number>();
  sortedInputs.forEach((u, i) => {
    indexByKey.set(`${u.ref.transactionId.toLowerCase()}#${u.ref.outputIndex}`, i);
  });

  const indexedSpendRedeemers = plan.spendRedeemers
    .map((entry) => {
      const idx = indexByKey.get(
        `${entry.inputRef.transactionId.toLowerCase()}#${entry.inputRef.outputIndex}`,
      );
      if (idx === undefined) {
        throw new Error(
          `Spend redeemer targets missing input ${entry.inputRef.transactionId}#${entry.inputRef.outputIndex}`,
        );
      }
      return { index: idx, redeemer: entry.redeemer };
    })
    .sort((a, b) => a.index - b.index);

  return { sortedInputs, indexedSpendRedeemers };
}

// ----------------------------------------------------------------------------
// Ed25519 Keypair Helper (`@noble/curves/ed25519`, Zero Node Globals)
// ----------------------------------------------------------------------------

export interface MockEd25519Keypair {
  /** 32-byte raw Ed25519 public key (64-char lowercase hex) */
  readonly vkeyHex: HexString;
  /** 28-byte Cardano verification key hash `blake2b224(vkey)` (56-char lowercase hex) */
  readonly vkh: Hash28;
  /** Sign a 32-byte message (typically `txBodyHash`) returning a 64-byte Ed25519 signature */
  sign(message32: Uint8Array): Promise<Uint8Array>;
}

/**
 * Generate a real Ed25519 keypair via `@noble/curves/ed25519`,
 * computing its exact Cardano Blake2b-224 key hash (`vkh`).
 */
export async function createMockEd25519Keypair(): Promise<MockEd25519Keypair> {
  const privateKey = ed25519.utils.randomPrivateKey();
  const publicKey = ed25519.getPublicKey(privateKey);
  const vkeyHex = bytesToHex(publicKey);
  const vkh = blake2b224Hex(publicKey);
  return {
    vkeyHex,
    vkh,
    async sign(message32: Uint8Array): Promise<Uint8Array> {
      return ed25519.sign(message32, privateKey);
    },
  };
}

// ----------------------------------------------------------------------------
// Deterministic In-Memory Conway Mock `TxAdapter` (Real CBOR + Real Ed25519)
// ----------------------------------------------------------------------------

export interface InMemoryMockTxAdapterOptions {
  readonly utxos?: readonly Utxo[];
  readonly keypairs?: readonly MockEd25519Keypair[];
  readonly networkId?: CardanoNetworkId;
  readonly slotConfig?: SlotConfig;
  /** Optional typed voting procedure synthesized when `plan.votingProcedures` carries untyped test markers. */
  readonly defaultVotingProcedure?: ConwayVotingProcedureEncodeInput;
  /** Optional typed proposal procedure synthesized when `plan.proposalProcedures` carries untyped test markers. */
  readonly defaultProposalProcedure?: ConwayProposalProcedureEncodeInput;
}

const ZERO_HASH_28 = bytesToHex(new Uint8Array(28));
const ZERO_HASH_32 = bytesToHex(new Uint8Array(32));

function isTypedVotingProcedure(entry: unknown): entry is ConwayVotingProcedureEncodeInput {
  if (typeof entry !== "object" || entry === null) return false;
  const v = entry as Record<string, unknown>;
  return (
    typeof v["voterKeyHash"] === "string" &&
    typeof v["govTxId"] === "string" &&
    typeof v["govIndex"] === "number" &&
    (v["vote"] === 0 || v["vote"] === 1 || v["vote"] === 2)
  );
}

function isTypedProposalProcedure(entry: unknown): entry is ConwayProposalProcedureEncodeInput {
  if (typeof entry !== "object" || entry === null) return false;
  const p = entry as Record<string, unknown>;
  const rc = p["rewardCredential"];
  return (
    typeof p["deposit"] === "bigint" &&
    typeof rc === "object" &&
    rc !== null &&
    ((rc as Record<string, unknown>)["type"] === "VerificationKey" ||
      (rc as Record<string, unknown>)["type"] === "Script") &&
    typeof (rc as Record<string, unknown>)["hash"] === "string"
  );
}

function addressesEqualIgnoreCase(a: Address, b: Address): boolean {
  if (
    a.paymentCredential.type !== b.paymentCredential.type ||
    a.paymentCredential.hash.toLowerCase() !== b.paymentCredential.hash.toLowerCase()
  ) {
    return false;
  }
  if (a.stakeCredential === null && b.stakeCredential === null) return true;
  if (a.stakeCredential === null || b.stakeCredential === null) return false;
  return (
    a.stakeCredential.credential.type === b.stakeCredential.credential.type &&
    a.stakeCredential.credential.hash.toLowerCase() ===
      b.stakeCredential.credential.hash.toLowerCase()
  );
}

/**
 * Deterministic in-memory mock `TxAdapter` for unit/integration testing without a live node.
 * Emits 100% canonical Conway CBOR transactions and signs `txBodyHash` with real registered
 * Ed25519 keypairs (failing closed if any required signer keypair is unregistered).
 */
export class InMemoryMockTxAdapter implements TxAdapter {
  readonly name = "in-memory-mock";
  private readonly utxos: Utxo[];
  private readonly keypairs = new Map<Hash28, MockEd25519Keypair>();
  private readonly networkId: CardanoNetworkId;
  private readonly slotConfig: SlotConfig;
  private readonly defaultVotingProcedure: ConwayVotingProcedureEncodeInput | undefined;
  private readonly defaultProposalProcedure: ConwayProposalProcedureEncodeInput | undefined;
  readonly submitted: SignedTx[] = [];

  constructor(utxosOrOptions: readonly Utxo[] | InMemoryMockTxAdapterOptions = []) {
    if (Array.isArray(utxosOrOptions)) {
      this.utxos = [...utxosOrOptions];
      this.networkId = 0;
      this.slotConfig = CARDANO_SLOT_CONFIGS.preprod;
    } else {
      const opts = utxosOrOptions as InMemoryMockTxAdapterOptions;
      this.utxos = [...(opts.utxos ?? [])];
      this.networkId = opts.networkId ?? 0;
      this.slotConfig =
        opts.slotConfig ??
        (this.networkId === 1 ? CARDANO_SLOT_CONFIGS.mainnet : CARDANO_SLOT_CONFIGS.preprod);
      this.defaultVotingProcedure = opts.defaultVotingProcedure;
      this.defaultProposalProcedure = opts.defaultProposalProcedure;
      for (const kp of opts.keypairs ?? []) {
        this.keypairs.set(kp.vkh.toLowerCase(), kp);
      }
    }
  }

  registerKeypair(kp: MockEd25519Keypair): void {
    this.keypairs.set(kp.vkh.toLowerCase(), kp);
  }

  async getProtocolParameters(): Promise<ProtocolParameters> {
    return {
      minFeeA: 44n,
      minFeeB: 155_381n,
      maxTxSize: 16_384,
      collateralPercentage: 150,
      coinsPerUtxoByte: 4_310n,
    };
  }

  async getUtxosAt(address: Address): Promise<readonly Utxo[]> {
    return this.utxos.filter((u) => addressesEqualIgnoreCase(u.address, address));
  }

  async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
    const { sortedInputs, indexedSpendRedeemers } = canonicalizePlanInputs(plan);
    const sortedCollateral = [...plan.collateralInputs].sort((a, b) => compareOutRef(a.ref, b.ref));
    const feeLovelace = plan.feeLovelace > 0n ? plan.feeLovelace : 350_000n;

    // Convert validity bounds: POSIX ms (>= zeroTimeMs) snap to exact slots; small unit-test ints pass through as slots
    let validFromSlot: bigint | null = null;
    let validToSlot: bigint | null = null;
    const rawFrom = plan.validityRange.validFrom;
    const rawTo = plan.validityRange.validTo;
    if (
      rawFrom !== null &&
      rawTo !== null &&
      rawFrom >= this.slotConfig.zeroTimeMs &&
      rawTo >= this.slotConfig.zeroTimeMs
    ) {
      const snapped = snapValidityRangeToSlots(rawFrom, rawTo, this.slotConfig);
      validFromSlot = snapped.validFromSlot;
      validToSlot = snapped.validToSlot;
    } else {
      if (rawFrom !== null) {
        validFromSlot =
          rawFrom >= this.slotConfig.zeroTimeMs
            ? posixMsToSlot(rawFrom, this.slotConfig, true)
            : rawFrom;
      }
      if (rawTo !== null) {
        validToSlot =
          rawTo >= this.slotConfig.zeroTimeMs
            ? posixMsToSlot(rawTo, this.slotConfig, false)
            : rawTo;
      }
    }

    // Assemble Conway redeemers in canonical tag/index order
    const redeemers: ConwayRedeemerEncodeInput[] = [];
    for (const sr of indexedSpendRedeemers) {
      redeemers.push({
        tag: "spend",
        index: sr.index,
        data: sr.redeemer,
        exUnits: { mem: 1_000_000n, steps: 300_000_000n },
      });
    }

    // Mint redeemers indexed by sorted non-zero mint policies
    const nonZeroMintPolicies = new Map<string, PlutusData | null>();
    for (const m of plan.mints) {
      const hasNonZero = Object.values(m.tokens).some((q) => q !== 0n);
      if (!hasNonZero) continue;
      const pol = m.policy.toLowerCase();
      if (!nonZeroMintPolicies.has(pol) || m.redeemer !== null) {
        nonZeroMintPolicies.set(pol, m.redeemer);
      }
    }
    const sortedMintPolicies = [...nonZeroMintPolicies.entries()]
      .map(([pol, redeemer]) => ({ polBytes: hexToBytes(pol), redeemer }))
      .sort((a, b) => compareBytes(a.polBytes, b.polBytes));
    sortedMintPolicies.forEach((entry, idx) => {
      if (entry.redeemer !== null) {
        redeemers.push({
          tag: "mint",
          index: idx,
          data: entry.redeemer,
          exUnits: { mem: 900_000n, steps: 280_000_000n },
        });
      }
    });

    // Certificate redeemers
    plan.certificates.forEach((cert, idx) => {
      if (cert.kind === "UnregisterCredential" && cert.redeemer !== null) {
        redeemers.push({
          tag: "cert",
          index: idx,
          data: cert.redeemer,
          exUnits: { mem: 600_000n, steps: 200_000_000n },
        });
      }
    });

    // Withdrawal redeemers indexed by exact Cardano Ledger `Ord RewardAccount`
    // (networkId ASC -> Script=0 before VerificationKey=1 -> hash bytes ASC)
    const sortedWithdrawals = plan.withdrawals
      .map((w) => ({
        w,
        networkId: this.networkId,
        credential: w.credential,
      }))
      .sort(compareLedgerRewardAccount);
    sortedWithdrawals.forEach((entry, idx) => {
      if (entry.w.redeemer !== null) {
        redeemers.push({
          tag: "withdraw",
          index: idx,
          data: entry.w.redeemer,
          exUnits: { mem: 1_200_000n, steps: 400_000_000n },
        });
      }
    });

    const encoded = encodeConwayTransaction({
      body: {
        networkId: this.networkId,
        includeNetworkId: true,
        inputs: sortedInputs.map((u) => u.ref),
        outputs: plan.outputs.map((o, idx) => {
          if (o.referenceScriptHash === null && o.referenceScriptCbor !== undefined) {
            throw new Error(
              `InMemoryMockTxAdapter.buildAndEvaluate: output[${idx}] specifies referenceScriptCbor while referenceScriptHash is null`,
            );
          }
          if (o.referenceScriptHash === null && o.referenceScriptVersion !== undefined) {
            throw new Error(
              `InMemoryMockTxAdapter.buildAndEvaluate: output[${idx}] specifies referenceScriptVersion while referenceScriptHash is null`,
            );
          }
          if (o.referenceScriptHash !== null) {
            if (o.referenceScriptCbor === undefined || o.referenceScriptCbor.length === 0) {
              throw new Error(
                `InMemoryMockTxAdapter.buildAndEvaluate: output[${idx}] has referenceScriptHash ${o.referenceScriptHash} but is missing referenceScriptCbor`,
              );
            }
            const version: ReferenceScriptVersion = o.referenceScriptVersion ?? 3;
            if (version !== 0 && version !== 1 && version !== 2 && version !== 3) {
              throw new Error(
                `InMemoryMockTxAdapter.buildAndEvaluate: output[${idx}] unsupported referenceScriptVersion ${String(version)}`,
              );
            }
            const scriptBytes = hexToBytes(o.referenceScriptCbor);
            const computedHash = blake2b224Hex(
              concatBytes([new Uint8Array([version]), scriptBytes]),
            );
            if (computedHash !== o.referenceScriptHash.toLowerCase()) {
              throw new Error(
                `InMemoryMockTxAdapter.buildAndEvaluate: output[${idx}] referenceScriptCbor hash (${computedHash}) does not match referenceScriptHash (${o.referenceScriptHash.toLowerCase()})`,
              );
            }
            return {
              address: o.address,
              value: o.value,
              datum: o.datum,
              referenceScript: { version, bytes: scriptBytes },
            };
          }
          return {
            address: o.address,
            value: o.value,
            datum: o.datum,
          };
        }),
        feeLovelace,
        ttl: validToSlot,
        certificates: plan.certificates,
        withdrawals: plan.withdrawals.map((w) => ({
          credential: w.credential,
          lovelace: w.lovelace,
        })),
        validityIntervalStart: validFromSlot,
        mints: plan.mints.map((m) => ({ policy: m.policy, tokens: m.tokens })),
        collateralInputs: sortedCollateral.map((u) => u.ref),
        requiredSigners: plan.requiredSigners,
        collateralReturn: plan.collateralReturn
          ? {
              address: plan.collateralReturn.address,
              value: plan.collateralReturn.value,
              datum: plan.collateralReturn.datum,
            }
          : null,
        totalCollateral: plan.totalCollateral,
        referenceInputs: plan.referenceInputs,
        votingProcedures:
          plan.votingProcedures.length > 0
            ? plan.votingProcedures.map((entry, idx) => {
                if (isTypedVotingProcedure(entry)) return entry;
                if (this.defaultVotingProcedure) return this.defaultVotingProcedure;
                const fallbackVkh = this.keypairs.keys().next().value ?? ZERO_HASH_28;
                return {
                  voterKeyHash: fallbackVkh,
                  govTxId: ZERO_HASH_32,
                  govIndex: idx,
                  vote: 1 as const,
                };
              })
            : undefined,
        proposalProcedures:
          plan.proposalProcedures.length > 0
            ? plan.proposalProcedures.map((entry, idx) => {
                if (isTypedProposalProcedure(entry)) return entry;
                if (this.defaultProposalProcedure) return this.defaultProposalProcedure;
                const fallbackVkh = this.keypairs.keys().next().value ?? ZERO_HASH_28;
                return {
                  deposit: 100_000_000n + BigInt(idx),
                  rewardCredential: { type: "VerificationKey" as const, hash: fallbackVkh },
                };
              })
            : undefined,
        donationLovelace: plan.donationLovelace > 0n ? plan.donationLovelace : null,
      },
      witnessSet: {
        redeemers,
        plutusV3Scripts: plan.providedScripts?.map(hexToBytes),
      },
      isValid: true,
      auxiliaryData: plan.auxiliaryData,
    });

    const exUnits: Record<string, ExUnits> = {};
    for (const r of redeemers) {
      exUnits[`${r.tag}:${r.index}`] = r.exUnits ?? { mem: 1_000_000n, steps: 300_000_000n };
    }

    return {
      plan: {
        ...plan,
        inputs: sortedInputs,
        collateralInputs: sortedCollateral,
        feeLovelace,
      },
      sortedInputs,
      resolvedCollateralInputs: sortedCollateral,
      indexedSpendRedeemers,
      txHex: encoded.txHex,
      txBodyHex: encoded.txBodyHex,
      txBodyHash: encoded.txBodyHash,
      exUnits,
      feeLovelace,
    };
  }

  async signTx(evaluated: EvaluatedTx): Promise<SignedTx> {
    const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
      strictCanonical: false,
    });
    if (decoded.body.txBodyHash !== evaluated.txBodyHash) {
      throw new Error("InMemoryMockTxAdapter.signTx: evaluated txHex does not match txBodyHash");
    }

    const requiredVkhs = new Set<Hash28>();
    for (const vkh of decoded.body.requiredSigners) {
      requiredVkhs.add(vkh.toLowerCase());
    }
    for (const inp of evaluated.sortedInputs) {
      if (inp.address.paymentCredential.type === "VerificationKey") {
        requiredVkhs.add(inp.address.paymentCredential.hash.toLowerCase());
      }
    }
    for (const col of evaluated.resolvedCollateralInputs) {
      if (col.address.paymentCredential.type === "VerificationKey") {
        requiredVkhs.add(col.address.paymentCredential.hash.toLowerCase());
      }
    }
    for (const wd of decoded.body.withdrawals) {
      if (wd.credential.type === "VerificationKey") {
        requiredVkhs.add(wd.credential.hash.toLowerCase());
      }
    }
    for (const cert of decoded.body.certificates) {
      if (
        (cert.kind === "UnregisterCredential" ||
          cert.kind === "DelegatePool" ||
          cert.kind === "DelegateVote" ||
          (cert.kind === "RegisterCredential" && cert.rawTag === 7)) &&
        cert.credential.type === "VerificationKey"
      ) {
        requiredVkhs.add(cert.credential.hash.toLowerCase());
      }
    }

    const msgBytes = hexToBytes(evaluated.txBodyHash);
    const vkeyWitnesses: DecodedVkeyWitness[] = [];
    for (const vkh of [...requiredVkhs].sort()) {
      const kp = this.keypairs.get(vkh);
      if (!kp) {
        throw new Error(
          `InMemoryMockTxAdapter.signTx: missing registered Ed25519 keypair for required signer ${vkh}`,
        );
      }
      const sigBytes = await kp.sign(msgBytes);
      vkeyWitnesses.push({
        vkeyHex: kp.vkeyHex,
        signatureHex: bytesToHex(sigBytes),
      });
    }

    const signedBytes = attachVkeyWitnessesToConwayTx(
      hexToBytes(evaluated.txHex),
      vkeyWitnesses,
    );

    return {
      evaluated,
      vkeyWitnesses,
      txHex: bytesToHex(signedBytes),
    };
  }

  async submitTx(signed: SignedTx): Promise<HexString> {
    this.submitted.push(signed);
    return signed.evaluated.txBodyHash;
  }
}
