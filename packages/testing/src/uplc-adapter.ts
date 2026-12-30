// Real Plutus V3 `TxAdapter` & `CvsBlueprintRig` for executing `@cvs/tx` plans
// directly against compiled `contracts/plutus.json` validators via `aiken tx simulate`.

import { readFileSync } from "node:fs";
import {
  blake2b224Hex,
  bytesToHex,
  compareBytes,
  compareOutRef,
  concatBytes,
  encodePlutusDataHex,
  hexToBytes,
  pdConstr,
  pdInt,
  type Address,
  type Cip113ProtocolRef,
  type Hash28,
  type Hash32,
  type HexString,
  type ModuleSet,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import {
  applyCip113Issuance,
  applyFactoryMint,
  applyPullOracleValuation,
  applyUplcParams,
  applyVaultMint,
  hashPlutusScript,
  hashPlutusV3Script,
  loadCvsBlueprint,
  moduleSetFromBlueprint,
  requireValidatorHash,
  unwrapCborByteString,
  wrapCborByteString,
  type AppliedScript,
  type CvsBlueprintIndex,
  type PlutusScriptVersion,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  attachVkeyWitnessesToConwayTx,
  canonicalizePlanInputs,
  compareLedgerRewardAccount,
  decodeConwayTransaction,
  encodeConwayTransaction,
  mkValue,
  posixMsToSlot,
  snapValidityRangeToSlots,
  type CardanoNetworkId,
  type Cip113AssetContext,
  type ConwayRedeemerEncodeInput,
  type DecodedVkeyWitness,
  type EvaluatedTx,
  type GlobalReferenceScripts,
  type MockEd25519Keypair,
  type PlannedCertificate,
  type ProtocolParameters,
  type ReferenceScriptVersion,
  type SignedTx,
  type SlotConfig,
  type TxAdapter,
  type TxPlan,
  type Utxo,
  type Value,
} from "@cvs/tx";
import {
  AikenUplcEvaluationError,
  AikenUplcEvaluator,
  MAINNET_MAX_TX_BYTES,
  type AikenUplcEvaluatorOptions,
  type UplcEvaluationRecord,
} from "./aiken-evaluator.ts";

// ----------------------------------------------------------------------------
// Minimal Plutus V3 Always-Succeeds Mock Script Factory
// ----------------------------------------------------------------------------

// Plutus V3 1.1.0 2-argument always-succeeds: (program 1.1.0 (lam tag (lam ctx (con unit ()))))
// FLAT bits: 01 01 00 | 0010 (LamAbs) | 0010 (LamAbs) | 0100 (Constant) | 1 0011 0 (Unit) | 000001 (filler)
const ALWAYS_SUCCEEDS_2ARG_COMPILED = wrapCborByteString(hexToBytes("010100224981"));

/**
 * Create a distinct, minimal Plutus V3 always-succeeds script keyed by `tag`
 * via `@cvs/schemas` `applyUplcParams` UPLC parameterization, suitable for mocking external CIP-113 / valuation / role scripts.
 */
export function makeAlwaysSucceedsV3Script(tag: bigint): AppliedScript {
  return applyUplcParams(ALWAYS_SUCCEEDS_2ARG_COMPILED, [pdInt(tag)]);
}

// ----------------------------------------------------------------------------
// CVS Blueprint Rig (Real Compiled Validators + Global Ref-Script UTxOs)
// ----------------------------------------------------------------------------

const DEFAULT_PLUTUS_JSON_URL = new URL("../../../contracts/plutus.json", import.meta.url);

// Publisher address for global reference-script UTxOs (unspendable key hash)
const REF_PUBLISHER_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: "de".repeat(28) },
  stakeCredential: null,
};

export interface Cip113MockRig {
  readonly protocol: Cip113ProtocolRef;
  readonly plBaseScript: AppliedScript;
  /**
   * Minimal Plutus V3 always-succeeds stub for CIP-113 `programmable_logic_global`.
   *
   * **Boundary:** Unlike the real CIP-113 programmable-token protocol, this stub does NOT enforce
   * external CIP-113 user stake-signer authorization, registry-node membership proofs, or external
   * transfer-validator policies. Real CVS-3 validators (`state_guard`, `sync_logic`, `batch_logic`,
   * `admin_logic`, `lifecycle_logic`, `cip113_issuance`, `request_guard`, `claim_script`, etc.)
   * execute verbatim compiled UPLC here; full external CIP-113 user stake-signer checks are
   * verified against live CIP-113 deployments on Preview/Preprod in live integration tests.
   */
  readonly plGlobalScript: AppliedScript;
  readonly transferValidatorScript: AppliedScript;
  readonly sharePolicyScript: AppliedScript;
  readonly valuationValidatorScript: AppliedScript;
  readonly roleAuthWithdrawScript: AppliedScript;
  readonly sharePolicy: Hash28;
  readonly transferValidator: Hash28;
  readonly valuationValidator: Hash28;
  readonly roleAuthWithdrawHash: Hash28;
  readonly plBaseRef: OutputReference;
  readonly plGlobalRef: OutputReference;
  readonly transferValidatorRef: OutputReference;
  readonly sharePolicyRef: OutputReference;
  readonly protocolParamsRef: OutputReference;
  readonly registryNodeRef: OutputReference;
  readonly valuationValidatorRef: OutputReference;
  readonly roleAuthWithdrawRef: OutputReference;
  /** Build a ready-to-use `Cip113AssetContext` for underlying programmable tokens. */
  underlyingContext(overrides?: Partial<Cip113AssetContext>): Cip113AssetContext;
  /** Build a ready-to-use `Cip113AssetContext` for programmable share tokens. */
  shareContext(overrides?: Partial<Cip113AssetContext>): Cip113AssetContext;
}

export interface CvsBlueprintRigOptions {
  readonly blueprint?: CvsBlueprintIndex;
  readonly blueprintPath?: string | URL;
  readonly refTxId?: HexString;
}

function outRefKey(ref: OutputReference): string {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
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

function valuesEqualNormalized(a: Value, b: Value): boolean {
  if (a.lovelace !== b.lovelace) return false;
  const aAssets = new Map<string, bigint>();
  for (const [k, q] of Object.entries(a.assets)) {
    if (q !== 0n) {
      const lk = k.toLowerCase();
      aAssets.set(lk, (aAssets.get(lk) ?? 0n) + q);
    }
  }
  const bAssets = new Map<string, bigint>();
  for (const [k, q] of Object.entries(b.assets)) {
    if (q !== 0n) {
      const lk = k.toLowerCase();
      bAssets.set(lk, (bAssets.get(lk) ?? 0n) + q);
    }
  }
  if (aAssets.size !== bAssets.size) return false;
  for (const [k, q] of aAssets.entries()) {
    if (bAssets.get(k) !== q) return false;
  }
  return true;
}

function datumsEqual(a: PlutusData | null, b: PlutusData | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return encodePlutusDataHex(a) === encodePlutusDataHex(b);
}

function hashReferenceScript(version: ReferenceScriptVersion, bytes: Uint8Array): Hash28 {
  if (version === 0) {
    return blake2b224Hex(concatBytes([new Uint8Array([0]), bytes]));
  }
  return hashPlutusScript(version, bytes);
}

function utxosMatchForLedger(stored: Utxo, supplied: Utxo): boolean {
  const hashA = stored.referenceScriptHash?.toLowerCase() ?? null;
  const hashB = supplied.referenceScriptHash?.toLowerCase() ?? null;
  if (hashA !== hashB) return false;
  if (hashA !== null) {
    const verA = stored.referenceScriptVersion ?? 3;
    const verB = supplied.referenceScriptVersion ?? 3;
    if (verA !== verB) return false;
  }
  const cborA = stored.referenceScriptCbor?.toLowerCase() ?? null;
  const cborB = supplied.referenceScriptCbor?.toLowerCase() ?? null;
  if (cborA !== null && cborB !== null && cborA !== cborB) return false;
  return (
    addressesEqualIgnoreCase(stored.address, supplied.address) &&
    valuesEqualNormalized(stored.value, supplied.value) &&
    datumsEqual(stored.datum, supplied.datum)
  );
}

function certificateDedupKey(cert: PlannedCertificate): string {
  const credKey = `${cert.credential.type}:${cert.credential.hash.toLowerCase()}`;
  switch (cert.kind) {
    case "RegisterCredential":
      return `RegisterCredential:${credKey}`;
    case "UnregisterCredential":
      return `UnregisterCredential:${credKey}`;
    case "DelegatePool":
      return `DelegatePool:${credKey}:${cert.poolId.toLowerCase()}`;
    case "DelegateVote":
      return `DelegateVote:${credKey}:${cert.drep.toLowerCase()}`;
  }
}

function extractRefScriptPayload(
  innerCborHex: HexString,
): { readonly version: ReferenceScriptVersion; readonly cborHex: HexString } | undefined {
  try {
    const innerBytes = hexToBytes(innerCborHex);
    // Post-Alonzo #6.24 script_ref payload is a 2-element CBOR array `[version, payload]` -> 0x82 <0..3> <payload>
    if (innerBytes.length < 3 || innerBytes[0] !== 0x82) {
      return undefined;
    }
    const ver = innerBytes[1]!;
    if (ver === 0) {
      return { version: 0, cborHex: bytesToHex(innerBytes.subarray(2)) };
    }
    if (ver === 1 || ver === 2 || ver === 3) {
      return { version: ver, cborHex: bytesToHex(unwrapCborByteString(innerBytes.subarray(2))) };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Complete real-UPLC test rig built directly from compiled `contracts/plutus.json`:
 * - Publishes real global Plutus V3 reference-script UTxOs for every unparameterized guard & logic module.
 * - Instantiates parameterized scripts (`vault_mint`, `factory_mint`, `cip113_issuance`, `pull_oracle_valuation`) via `@cvs/schemas` `applyUplcParams` UPLC parameterization.
 * - Supplies distinct Plutus V3 always-succeeds mock scripts for external CIP-113 / valuation / role hooks.
 */
export class CvsBlueprintRig {
  readonly blueprint: CvsBlueprintIndex;
  readonly modules: ModuleSet;
  readonly managedModuleSet: ModuleSet;
  readonly epochModuleSet: ModuleSet;
  readonly managedEpochModuleSet: ModuleSet;
  readonly managedLogicHash: Hash28 | null;
  readonly managedLogicRef: OutputReference | null;
  readonly cvsVaultPricerHash: Hash28 | null;
  readonly cvsVaultPricerRef: OutputReference | null;
  readonly epochLogicHash: Hash28 | null;
  readonly epochLogicRef: OutputReference | null;
  readonly epochBatchLogicHash: Hash28 | null;
  readonly epochBatchLogicRef: OutputReference | null;
  readonly registryGuardHash: Hash28;
  readonly globalRefScripts: GlobalReferenceScripts;
  readonly refScriptUtxos: Utxo[];
  readonly scriptsByHash: Map<Hash28, AppliedScript>;
  readonly scriptVersionsByHash: Map<Hash28, PlutusScriptVersion>;
  readonly cip113: Cip113MockRig;
  private nextCustomRefIdx = 100;
  private readonly refTxId: HexString;

  constructor(options: CvsBlueprintRigOptions = {}) {
    if (options.blueprint) {
      this.blueprint = options.blueprint;
    } else {
      const pathOrUrl = options.blueprintPath ?? DEFAULT_PLUTUS_JSON_URL;
      this.blueprint = loadCvsBlueprint(readFileSync(pathOrUrl, "utf8"));
    }

    this.refTxId = (options.refTxId ?? "fa".repeat(32)).toLowerCase();
    this.modules = moduleSetFromBlueprint(this.blueprint);
    this.registryGuardHash = requireValidatorHash(this.blueprint, "factory.registry_guard");
    this.scriptsByHash = new Map();
    this.scriptVersionsByHash = new Map();
    this.refScriptUtxos = [];

    let idx = 0;
    const publishFromBlueprint = (id: string): OutputReference => {
      const v = this.blueprint.validators.get(id);
      if (!v) throw new Error(`Missing validator ${id} in blueprint`);
      const applied: AppliedScript = {
        compiledCodeHex: v.compiledCodeHex,
        compiledBytes: v.compiledBytes,
        sizeBytes: v.sizeBytes,
        hash: v.hash,
      };
      return this.publishScriptUtxo(applied, idx++).ref;
    };

    const publishOptionalFromBlueprint = (
      id: string,
    ): { readonly hash: Hash28; readonly ref: OutputReference } | null => {
      const v = this.blueprint.validators.get(id);
      if (!v) return null;
      const applied: AppliedScript = {
        compiledCodeHex: v.compiledCodeHex,
        compiledBytes: v.compiledBytes,
        sizeBytes: v.sizeBytes,
        hash: v.hash,
      };
      return { hash: v.hash, ref: this.publishScriptUtxo(applied, idx++).ref };
    };

    const publishApplied = (script: AppliedScript): OutputReference => {
      return this.publishScriptUtxo(script, idx++).ref;
    };

    // 1. Publish all 10 unparameterized core CVS-3 compiled validators as real Plutus V3 script_ref UTxOs
    const stateGuard = publishFromBlueprint("state_guard.state_guard");
    const requestGuard = publishFromBlueprint("request_guard.request_guard");
    const claimScript = publishFromBlueprint("claim_script.claim_script");
    const configGuard = publishFromBlueprint("config_guard.config_guard");
    const metadataGuard = publishFromBlueprint("metadata_guard.metadata_guard");
    const lifecycleLogic = publishFromBlueprint("lifecycle_logic.lifecycle_logic");
    const adminLogic = publishFromBlueprint("admin_logic.admin_logic");
    const syncLogic = publishFromBlueprint("sync_logic.sync_logic");
    const batchLogic = publishFromBlueprint("batch_logic.batch_logic");
    const registryGuard = publishFromBlueprint("factory.registry_guard");

    // 2. Publish distinct minimal Plutus V3 always-succeeds mocks for external CIP-113 / valuation / role scripts
    const plBaseScript = makeAlwaysSucceedsV3Script(1n);
    const plGlobalScript = makeAlwaysSucceedsV3Script(2n);
    const transferValidatorScript = makeAlwaysSucceedsV3Script(3n);
    const sharePolicyScript = makeAlwaysSucceedsV3Script(4n);
    const valuationValidatorScript = makeAlwaysSucceedsV3Script(5n);
    const roleAuthWithdrawScript = makeAlwaysSucceedsV3Script(6n);
    const protocolParamsPolicy = blake2b224Hex(new Uint8Array([0x11, 0x30, 0x01]));
    const registryPolicy = blake2b224Hex(new Uint8Array([0x11, 0x30, 0x02]));

    const plBaseRef = publishApplied(plBaseScript);
    const plGlobalRef = publishApplied(plGlobalScript);
    const transferValidatorRef = publishApplied(transferValidatorScript);
    const sharePolicyRef = publishApplied(sharePolicyScript);
    const valuationValidatorRef = publishApplied(valuationValidatorScript);
    const roleAuthWithdrawRef = publishApplied(roleAuthWithdrawScript);

    // 3. Publish mock CIP-113 protocol-params & registry-node reference UTxOs
    const protocolParamsRef: OutputReference = { transactionId: this.refTxId, outputIndex: idx++ };
    this.refScriptUtxos.push({
      ref: protocolParamsRef,
      address: REF_PUBLISHER_ADDR,
      value: mkValue(2_000_000n, { [`${protocolParamsPolicy}.`]: 1n }),
      datum: pdConstr(0, []),
      referenceScriptHash: null,
    });

    const registryNodeRef: OutputReference = { transactionId: this.refTxId, outputIndex: idx++ };
    this.refScriptUtxos.push({
      ref: registryNodeRef,
      address: REF_PUBLISHER_ADDR,
      value: mkValue(2_000_000n, { [`${registryPolicy}.`]: 1n }),
      datum: pdConstr(0, []),
      referenceScriptHash: null,
    });

    // 4. Publish optional ManagedVault (`managed_logic`), Vault-of-Vaults (`cvs_vault_pricer`), and Pro-Rata Epoch (`epoch_logic`, `epoch_batch_logic`) validators when present in blueprint
    const managedLogicPub = publishOptionalFromBlueprint("managed_logic.managed_logic");
    const cvsVaultPricerPub = publishOptionalFromBlueprint("cvs_vault_pricer.cvs_vault_pricer");
    const epochLogicPub = publishOptionalFromBlueprint("epoch_logic.epoch_logic");
    const epochBatchLogicPub = publishOptionalFromBlueprint("epoch_batch_logic.epoch_batch_logic");
    this.managedLogicHash = managedLogicPub?.hash ?? null;
    this.managedLogicRef = managedLogicPub?.ref ?? null;
    this.cvsVaultPricerHash = cvsVaultPricerPub?.hash ?? null;
    this.cvsVaultPricerRef = cvsVaultPricerPub?.ref ?? null;
    this.epochLogicHash = epochLogicPub?.hash ?? null;
    this.epochLogicRef = epochLogicPub?.ref ?? null;
    this.epochBatchLogicHash = epochBatchLogicPub?.hash ?? null;
    this.epochBatchLogicRef = epochBatchLogicPub?.ref ?? null;
    this.managedModuleSet = {
      ...this.modules,
      managedLogic: this.managedLogicHash,
    };
    this.epochModuleSet = {
      ...this.modules,
      batchLogic: this.epochBatchLogicHash ?? this.modules.batchLogic,
      epochLogic: this.epochLogicHash,
    };
    this.managedEpochModuleSet = {
      ...this.managedModuleSet,
      batchLogic: this.epochBatchLogicHash ?? this.modules.batchLogic,
      epochLogic: this.epochLogicHash,
    };

    this.globalRefScripts = {
      stateGuard,
      requestGuard,
      claimScript,
      configGuard,
      metadataGuard,
      lifecycleLogic,
      adminLogic,
      syncLogic,
      batchLogic,
      ...(epochBatchLogicPub ? { epochBatchLogic: epochBatchLogicPub.ref } : {}),
      ...(managedLogicPub ? { managedLogic: managedLogicPub.ref } : {}),
      ...(epochLogicPub ? { epochLogic: epochLogicPub.ref } : {}),
      ...(cvsVaultPricerPub ? { cvsVaultPricer: cvsVaultPricerPub.ref } : {}),
      registryGuard,
      cip113Base: plBaseRef,
      cip113Global: plGlobalRef,
      cip113ProtocolParams: protocolParamsRef,
      cip113RegistryNode: registryNodeRef,
    };

    const protocol: Cip113ProtocolRef = {
      programmableLogicBase: plBaseScript.hash,
      programmableLogicGlobal: plGlobalScript.hash,
      protocolParamsPolicy,
      registryPolicy,
    };

    this.cip113 = {
      protocol,
      plBaseScript,
      plGlobalScript,
      transferValidatorScript,
      sharePolicyScript,
      valuationValidatorScript,
      roleAuthWithdrawScript,
      sharePolicy: sharePolicyScript.hash,
      transferValidator: transferValidatorScript.hash,
      valuationValidator: valuationValidatorScript.hash,
      roleAuthWithdrawHash: roleAuthWithdrawScript.hash,
      plBaseRef,
      plGlobalRef,
      transferValidatorRef,
      sharePolicyRef,
      protocolParamsRef,
      registryNodeRef,
      valuationValidatorRef,
      roleAuthWithdrawRef,
      underlyingContext(overrides: Partial<Cip113AssetContext> = {}): Cip113AssetContext {
        return {
          transferValidator: transferValidatorScript.hash,
          plBaseRef,
          plGlobalRef,
          transferValidatorRef,
          protocolParamsRef,
          registryNodeRef,
          ...overrides,
        };
      },
      shareContext(overrides: Partial<Cip113AssetContext> = {}): Cip113AssetContext {
        return {
          transferValidator: transferValidatorScript.hash,
          plBaseRef,
          plGlobalRef,
          transferValidatorRef,
          issuanceMintRef: sharePolicyRef,
          protocolParamsRef,
          registryNodeRef,
          ...overrides,
        };
      },
    };
  }

  private publishScriptUtxo(
    script: AppliedScript,
    outputIndex: number,
    version: PlutusScriptVersion = 3,
    ownerAddress: Address = REF_PUBLISHER_ADDR,
  ): Utxo {
    const hash = script.hash.toLowerCase();
    this.scriptsByHash.set(hash, script);
    this.scriptVersionsByHash.set(hash, version);
    const utxo: Utxo = {
      ref: { transactionId: this.refTxId, outputIndex },
      address: ownerAddress,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: hash,
      referenceScriptCbor: script.compiledCodeHex,
      referenceScriptVersion: version,
    };
    this.refScriptUtxos.push(utxo);
    return utxo;
  }

  /** Derive a `ModuleSet` from this rig's loaded blueprint (opt-in `enableManaged` and/or `enableEpoch`). */
  makeModuleSet(opts?: {
    readonly enableSync?: boolean;
    readonly enableAsync?: boolean;
    readonly enableManaged?: boolean;
    readonly enableEpoch?: boolean;
  }): ModuleSet {
    const enableEpoch = opts?.enableEpoch ?? false;
    const base = moduleSetFromBlueprint(this.blueprint, {
      ...(opts?.enableSync !== undefined ? { enableSync: opts.enableSync } : {}),
      ...(opts?.enableAsync !== undefined ? { enableAsync: opts.enableAsync } : {}),
      ...(opts?.enableManaged !== undefined ? { enableManaged: opts.enableManaged } : {}),
      ...(enableEpoch
        ? { epochLogic: requireValidatorHash(this.blueprint, "epoch_logic.epoch_logic") }
        : {}),
    });
    if (!enableEpoch) return base;
    return {
      ...base,
      batchLogic: requireValidatorHash(this.blueprint, "epoch_batch_logic.epoch_batch_logic"),
    };
  }

  /**
   * Publish an additional Plutus script (V1/V2/V3) as a reference-script UTxO.
   * Accepts either a pre-computed `AppliedScript` or raw single-CBOR compiled code hex.
   */
  publishScriptRef(
    scriptOrCborHex: AppliedScript | HexString,
    version: PlutusScriptVersion = 3,
    ownerAddress: Address = REF_PUBLISHER_ADDR,
  ): Utxo {
    let script: AppliedScript;
    if (typeof scriptOrCborHex === "string") {
      const normHex = scriptOrCborHex.toLowerCase();
      const compiledBytes = hexToBytes(normHex);
      script = {
        compiledCodeHex: normHex,
        compiledBytes,
        sizeBytes: compiledBytes.length,
        hash: hashPlutusScript(version, compiledBytes),
      };
    } else {
      const computed = hashPlutusScript(version, scriptOrCborHex.compiledBytes);
      if (computed !== scriptOrCborHex.hash.toLowerCase()) {
        throw new Error(
          `CvsBlueprintRig.publishScriptRef: Plutus V${version} hash mismatch ` +
            `(declared ${scriptOrCborHex.hash.toLowerCase()}, computed ${computed})`,
        );
      }
      script = scriptOrCborHex;
    }
    return this.publishScriptUtxo(script, this.nextCustomRefIdx++, version, ownerAddress);
  }

  /**
   * Publish a Plutus V2 script (single-CBOR compiled code hex, e.g. real Mainnet DeFi scripts)
   * as a reference-script UTxO in one line.
   */
  publishV2ScriptRef(cborHex: HexString, ownerAddress: Address = REF_PUBLISHER_ADDR): Utxo {
    return this.publishScriptRef(cborHex, 2, ownerAddress);
  }

  /** Instantiate `vault_mint(seed)` via `@cvs/schemas` `applyUplcParams` UPLC parameterization and register it. */
  instantiateVaultMint(seed: OutputReference): AppliedScript {
    const applied = applyVaultMint(this.blueprint, seed);
    this.scriptsByHash.set(applied.hash.toLowerCase(), applied);
    this.scriptVersionsByHash.set(applied.hash.toLowerCase(), 3);
    return applied;
  }

  /** Instantiate `factory_mint(factorySeed, registryGuardHash)` via `@cvs/schemas` `applyUplcParams` UPLC parameterization and register it. */
  instantiateFactoryMint(factorySeed: OutputReference): AppliedScript {
    const applied = applyFactoryMint(this.blueprint, factorySeed, this.registryGuardHash);
    this.scriptsByHash.set(applied.hash.toLowerCase(), applied);
    this.scriptVersionsByHash.set(applied.hash.toLowerCase(), 3);
    return applied;
  }

  /** Instantiate `cip113_issuance(vaultId)` via `@cvs/schemas` `applyUplcParams` UPLC parameterization and register it. */
  instantiateCip113Issuance(vaultId: Hash28): AppliedScript {
    const applied = applyCip113Issuance(this.blueprint, vaultId);
    this.scriptsByHash.set(applied.hash.toLowerCase(), applied);
    this.scriptVersionsByHash.set(applied.hash.toLowerCase(), 3);
    return applied;
  }

  /** Instantiate `pull_oracle_valuation(threshold, committeePubKeys)` via `@cvs/schemas` `applyUplcParams` UPLC parameterization and register it. */
  instantiatePullOracleValuation(
    threshold: bigint,
    committeePubKeys: readonly HexString[],
  ): AppliedScript {
    const applied = applyPullOracleValuation(this.blueprint, threshold, committeePubKeys);
    this.scriptsByHash.set(applied.hash.toLowerCase(), applied);
    this.scriptVersionsByHash.set(applied.hash.toLowerCase(), 3);
    return applied;
  }
}

// ----------------------------------------------------------------------------
// `UplcTxAdapter` — Real Plutus V3 Evaluation + Real Ed25519 Signing
// ----------------------------------------------------------------------------

export interface UplcTxAdapterOptions {
  readonly rig: CvsBlueprintRig;
  readonly utxos?: readonly Utxo[];
  readonly keypairs?: readonly MockEd25519Keypair[];
  readonly networkId?: CardanoNetworkId;
  readonly slotConfig?: SlotConfig;
  readonly evaluator?: AikenUplcEvaluator;
  readonly evaluatorOptions?: AikenUplcEvaluatorOptions;
  readonly enforceMainnetLimits?: boolean;
  /** When true, `submitTx` removes spent inputs and adds newly produced outputs to the UTxO store. */
  readonly trackLedgerState?: boolean;
  /** Optional pre-registered stake credential hashes (28-byte hex) for idempotent registration checks. */
  readonly registeredStakeCredentials?: readonly Hash28[];
}

/**
 * `TxAdapter` implementation backed by native `aiken tx simulate` and real compiled `plutus.json`
 * Plutus V3 validators:
 * - Resolves spent, collateral, and reference-script UTxOs (with full Post-Alonzo `script_ref` CBOR).
 * - Automatically attaches parameterized `plutusV3Scripts` in `witnessSet` when not supplied by a `reference_input`.
 * - Runs two-pass Conway encoding: evaluates real Plutus V3 UPLC to obtain exact ExUnits, then re-encodes
 *   the final Conway transaction with actual measured ExUnits before WebCrypto Ed25519 signing.
 */
export class UplcTxAdapter implements TxAdapter {
  readonly name = "aiken-uplc";
  readonly rig: CvsBlueprintRig;
  readonly evaluator: AikenUplcEvaluator;
  readonly networkId: CardanoNetworkId;
  readonly slotConfig: SlotConfig;
  readonly enforceMainnetLimits: boolean;
  readonly trackLedgerState: boolean;
  readonly submitted: SignedTx[] = [];
  readonly evaluations: UplcEvaluationRecord[] = [];

  private readonly utxosByRef = new Map<string, Utxo>();
  private readonly keypairs = new Map<Hash28, MockEd25519Keypair>();
  private readonly extraScripts = new Map<
    Hash28,
    { readonly cborHex: HexString; readonly version: PlutusScriptVersion }
  >();
  private readonly submittedTxBodyHashes = new Set<Hash32>();
  private readonly registeredStakeCredentials = new Set<string>();
  private syncedRigRefCount = 0;

  constructor(options: UplcTxAdapterOptions) {
    this.rig = options.rig;
    this.networkId = options.networkId ?? 0;
    this.slotConfig =
      options.slotConfig ??
      (this.networkId === 1 ? CARDANO_SLOT_CONFIGS.mainnet : CARDANO_SLOT_CONFIGS.preprod);
    this.enforceMainnetLimits = options.enforceMainnetLimits ?? true;
    this.trackLedgerState = options.trackLedgerState ?? false;
    this.evaluator =
      options.evaluator ??
      new AikenUplcEvaluator({
        slotConfig: this.slotConfig,
        enforceMainnetLimits: this.enforceMainnetLimits,
        ...options.evaluatorOptions,
      });

    this.syncRigRefUtxos();
    for (const u of options.utxos ?? []) {
      this.utxosByRef.set(outRefKey(u.ref), u);
    }
    for (const kp of options.keypairs ?? []) {
      this.keypairs.set(kp.vkh.toLowerCase(), kp);
    }
    for (const credHash of options.registeredStakeCredentials ?? []) {
      this.registeredStakeCredentials.add(`Script:${credHash.toLowerCase()}`);
    }
  }

  registerKeypair(kp: MockEd25519Keypair): void {
    this.keypairs.set(kp.vkh.toLowerCase(), kp);
  }

  registerUtxo(u: Utxo): void {
    this.utxosByRef.set(outRefKey(u.ref), u);
  }

  registerUtxos(utxos: readonly Utxo[]): void {
    for (const u of utxos) this.registerUtxo(u);
  }

  removeUtxo(ref: OutputReference): void {
    this.utxosByRef.delete(outRefKey(ref));
  }

  getUtxo(ref: OutputReference): Utxo | undefined {
    return this.utxosByRef.get(outRefKey(ref));
  }

  registerScript(
    hash: Hash28,
    compiledCodeHex: HexString,
    version: PlutusScriptVersion = 3,
  ): void {
    const expectedHash = hash.toLowerCase();
    const normHex = compiledCodeHex.toLowerCase();
    const computedHash = hashPlutusScript(version, hexToBytes(normHex));
    if (computedHash !== expectedHash) {
      throw new Error(
        `UplcTxAdapter.registerScript: Plutus V${version} script hash mismatch: declared ${expectedHash}, computed ${computedHash}`,
      );
    }
    this.extraScripts.set(expectedHash, { cborHex: normHex, version });
  }

  registerAppliedScript(script: AppliedScript, version: PlutusScriptVersion = 3): void {
    this.registerScript(script.hash, script.compiledCodeHex, version);
  }

  /** Returns true if the given 28-byte stake credential hash is currently registered in tracked ledger state. */
  isStakeCredentialRegistered(scriptHash: Hash28): boolean {
    return this.registeredStakeCredentials.has(`Script:${scriptHash.toLowerCase()}`);
  }

  /** Sync only newly published ref-script UTxOs from `this.rig` without resurrecting removed UTxOs. */
  syncRigRefUtxos(): void {
    while (this.syncedRigRefCount < this.rig.refScriptUtxos.length) {
      const u = this.rig.refScriptUtxos[this.syncedRigRefCount]!;
      this.utxosByRef.set(outRefKey(u.ref), u);
      this.syncedRigRefCount++;
    }
  }

  async getProtocolParameters(): Promise<ProtocolParameters> {
    return {
      minFeeA: 44n,
      minFeeB: 155_381n,
      maxTxSize: MAINNET_MAX_TX_BYTES,
      collateralPercentage: 150,
      coinsPerUtxoByte: 4_310n,
    };
  }

  async getUtxosAt(address: Address): Promise<readonly Utxo[]> {
    const out: Utxo[] = [];
    for (const u of this.utxosByRef.values()) {
      if (addressesEqualIgnoreCase(u.address, address)) out.push(u);
    }
    return out;
  }

  private lookupScript(
    hash: Hash28,
  ): { readonly cborHex: HexString; readonly version: PlutusScriptVersion } | undefined {
    const norm = hash.toLowerCase();
    const extra = this.extraScripts.get(norm);
    if (extra) return extra;
    const rigScript = this.rig.scriptsByHash.get(norm);
    if (rigScript) {
      return {
        cborHex: rigScript.compiledCodeHex,
        version: this.rig.scriptVersionsByHash.get(norm) ?? 3,
      };
    }
    return undefined;
  }

  async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
    // Ensure any newly published rig ref-script UTxOs are visible
    this.syncRigRefUtxos();

    const { sortedInputs, indexedSpendRedeemers } = canonicalizePlanInputs(plan);
    const sortedCollateral = [...plan.collateralInputs].sort((a, b) => compareOutRef(a.ref, b.ref));
    const feeLovelace = plan.feeLovelace > 0n ? plan.feeLovelace : 350_000n;

    // Conway PV10 DisjointRefInputs: `inputs ∩ referenceInputs` MUST be empty unconditionally.
    const spentKeys = new Set<string>();
    for (const u of sortedInputs) {
      spentKeys.add(outRefKey(u.ref));
    }
    for (const ref of plan.referenceInputs) {
      const key = outRefKey(ref);
      if (spentKeys.has(key)) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: Conway PV10 DisjointRefInputs violation — ` +
            `OutputReference ${key} appears in both inputs and referenceInputs`,
        );
      }
    }

    // Tracked ledger state double-spend & UTxO authenticity checks
    if (this.trackLedgerState) {
      for (const u of sortedInputs) {
        const key = outRefKey(u.ref);
        const stored = this.utxosByRef.get(key);
        if (!stored) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: spent input ${key} is not unspent in tracked ledger state`,
          );
        }
        if (!utxosMatchForLedger(stored, u)) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: spent input ${key} does not match tracked ledger state`,
          );
        }
      }
      for (const c of sortedCollateral) {
        const key = outRefKey(c.ref);
        const stored = this.utxosByRef.get(key);
        if (!stored) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: collateral input ${key} is not unspent in tracked ledger state`,
          );
        }
        if (!utxosMatchForLedger(stored, c)) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: collateral input ${key} does not match tracked ledger state`,
          );
        }
      }
    }

    // Resolve validity bounds using exact slotConfig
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

    // Resolve all UTxOs referenced by the transaction (spent + collateral + referenceInputs)
    const resolvedByKey = new Map<string, Utxo>();
    const putResolved = (u: Utxo): void => {
      const key = outRefKey(u.ref);
      const authoritative = this.trackLedgerState ? (this.utxosByRef.get(key) ?? u) : u;
      const existing = resolvedByKey.get(key);
      if (existing && !utxosMatchForLedger(existing, authoritative)) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: conflicting UTxO definitions for ${key}`,
        );
      }
      resolvedByKey.set(key, authoritative);
    };
    for (const u of sortedInputs) putResolved(u);
    for (const u of sortedCollateral) putResolved(u);

    const refProvidedScriptHashes = new Set<Hash28>();
    for (const ref of plan.referenceInputs) {
      const key = outRefKey(ref);
      const found = resolvedByKey.get(key) ?? this.utxosByRef.get(key);
      if (!found) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: missing reference input UTxO ${key}`,
        );
      }
      resolvedByKey.set(key, found);
      if (found.referenceScriptHash && found.referenceScriptCbor) {
        refProvidedScriptHashes.add(found.referenceScriptHash.toLowerCase());
      }
    }

    // Determine every script hash required for execution in this tx
    const requiredScriptHashes = new Set<Hash28>();
    for (const u of sortedInputs) {
      if (u.address.paymentCredential.type === "Script") {
        requiredScriptHashes.add(u.address.paymentCredential.hash.toLowerCase());
      }
    }

    // Aggregate net non-zero mints by (policy, tokenName) identically to `encodeConwayTxBody`
    // before computing required witness scripts and canonical `mint` redeemer indices.
    const mergedMintTokens = new Map<string, Map<string, bigint>>();
    const mintRedeemersByPolicy = new Map<string, PlutusData | null>();
    for (const m of plan.mints) {
      const pol = m.policy.toLowerCase();
      let hasAnyDelta = false;
      for (const [name, qty] of Object.entries(m.tokens)) {
        if (qty === 0n) continue;
        hasAnyDelta = true;
        let tokMap = mergedMintTokens.get(pol);
        if (!tokMap) {
          tokMap = new Map();
          mergedMintTokens.set(pol, tokMap);
        }
        const normName = name.toLowerCase();
        const next = (tokMap.get(normName) ?? 0n) + qty;
        if (next === 0n) tokMap.delete(normName);
        else tokMap.set(normName, next);
      }
      if (hasAnyDelta) {
        const prevRedeemer = mintRedeemersByPolicy.get(pol);
        if (
          prevRedeemer !== undefined &&
          prevRedeemer !== null &&
          m.redeemer !== null &&
          !datumsEqual(prevRedeemer, m.redeemer)
        ) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: conflicting mint redeemers for policy ${pol}`,
          );
        }
        if (prevRedeemer === undefined || prevRedeemer === null) {
          mintRedeemersByPolicy.set(pol, m.redeemer);
        }
      }
    }
    const nonZeroMintPolicies = new Map<string, PlutusData | null>();
    for (const [pol, tokMap] of mergedMintTokens.entries()) {
      if (tokMap.size === 0) continue;
      requiredScriptHashes.add(pol);
      nonZeroMintPolicies.set(pol, mintRedeemersByPolicy.get(pol) ?? null);
    }

    // Withdrawal scripts
    for (const w of plan.withdrawals) {
      if (w.credential.type === "Script") {
        requiredScriptHashes.add(w.credential.hash.toLowerCase());
      }
    }

    // Deduplicate identical certificates in semantic first-occurrence order identically to `encodeConwayTxBody`
    const dedupedCerts: PlannedCertificate[] = [];
    const seenCertByKey = new Map<string, PlannedCertificate>();
    for (const cert of plan.certificates) {
      const key = certificateDedupKey(cert);
      const prev = seenCertByKey.get(key);
      if (prev !== undefined) {
        if (
          prev.kind === "UnregisterCredential" &&
          cert.kind === "UnregisterCredential" &&
          !datumsEqual(prev.redeemer, cert.redeemer)
        ) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: conflicting redeemers for duplicate certificate ${key}`,
          );
        }
        continue;
      }
      seenCertByKey.set(key, cert);
      dedupedCerts.push(cert);
    }

    // Certificate scripts (Conway: UnregisterCredential / DelegatePool / DelegateVote execute script)
    for (const cert of dedupedCerts) {
      if (cert.kind !== "RegisterCredential" && cert.credential.type === "Script") {
        requiredScriptHashes.add(cert.credential.hash.toLowerCase());
      }
    }

    // Assemble witnessSet Plutus V1/V2/V3 script sets (map keys 3, 6, 7):
    // include explicit `plan.providedScripts` (excluding any already satisfied by `referenceInputs`)
    // plus any required script NOT satisfied by `referenceInputs`, routed to its exact language version.
    const witnessV1HexSet = new Set<HexString>();
    const witnessV2HexSet = new Set<HexString>();
    const witnessV3HexSet = new Set<HexString>();
    for (const s of plan.providedScripts ?? []) {
      const normHex = s.toLowerCase();
      const sHash = hashPlutusV3Script(hexToBytes(normHex));
      if (refProvidedScriptHashes.has(sHash)) continue;
      witnessV3HexSet.add(normHex);
    }
    for (const hash of requiredScriptHashes) {
      if (refProvidedScriptHashes.has(hash)) continue;
      const found = this.lookupScript(hash);
      if (found) {
        if (found.version === 1) witnessV1HexSet.add(found.cborHex);
        else if (found.version === 2) witnessV2HexSet.add(found.cborHex);
        else witnessV3HexSet.add(found.cborHex);
      }
    }
    const witnessPlutusV1Scripts = [...witnessV1HexSet].map(hexToBytes);
    const witnessPlutusV2Scripts = [...witnessV2HexSet].map(hexToBytes);
    const witnessPlutusV3Scripts = [...witnessV3HexSet].map(hexToBytes);

    // Assemble Conway redeemers in canonical tag/index order (Pass 1 placeholder ExUnits)
    const initialRedeemers: ConwayRedeemerEncodeInput[] = [];
    for (const sr of indexedSpendRedeemers) {
      initialRedeemers.push({
        tag: "spend",
        index: sr.index,
        data: sr.redeemer,
        exUnits: { mem: 2_000_000n, steps: 800_000_000n },
      });
    }

    const sortedMintPolicies = [...nonZeroMintPolicies.entries()]
      .map(([pol, redeemer]) => ({ polBytes: hexToBytes(pol), redeemer }))
      .sort((a, b) => compareBytes(a.polBytes, b.polBytes));
    sortedMintPolicies.forEach((entry, idx) => {
      if (entry.redeemer !== null) {
        initialRedeemers.push({
          tag: "mint",
          index: idx,
          data: entry.redeemer,
          exUnits: { mem: 2_000_000n, steps: 800_000_000n },
        });
      }
    });

    dedupedCerts.forEach((cert, idx) => {
      if (cert.kind === "UnregisterCredential" && cert.redeemer !== null) {
        initialRedeemers.push({
          tag: "cert",
          index: idx,
          data: cert.redeemer,
          exUnits: { mem: 1_000_000n, steps: 400_000_000n },
        });
      }
    });

    const sortedWithdrawals = plan.withdrawals
      .map((w) => ({
        w,
        networkId: this.networkId,
        credential: w.credential,
      }))
      .sort(compareLedgerRewardAccount);
    sortedWithdrawals.forEach((entry, idx) => {
      if (entry.w.redeemer !== null) {
        initialRedeemers.push({
          tag: "withdraw",
          index: idx,
          data: entry.w.redeemer,
          exUnits: { mem: 3_000_000n, steps: 1_200_000_000n },
        });
      }
    });

    const encodedOutputs = plan.outputs.map((o) => {
      if (o.referenceScriptHash === null && o.referenceScriptCbor !== undefined) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: output specifies referenceScriptCbor without referenceScriptHash`,
        );
      }
      if (o.referenceScriptHash === null && o.referenceScriptVersion !== undefined) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: output specifies referenceScriptVersion without referenceScriptHash`,
        );
      }
      let referenceScript: {
        readonly version: ReferenceScriptVersion;
        readonly bytes: Uint8Array;
      } | null = null;
      if (o.referenceScriptHash !== null) {
        const expectedRefHash = o.referenceScriptHash.toLowerCase();
        const explicitRefCbor = o.referenceScriptCbor?.toLowerCase();
        const lookedUp =
          explicitRefCbor === undefined ? this.lookupScript(expectedRefHash) : undefined;
        const refScriptHex = explicitRefCbor ?? lookedUp?.cborHex;
        if (!refScriptHex) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: output declares referenceScriptHash ` +
              `${o.referenceScriptHash} without registered script CBOR`,
          );
        }
        const refVersion: ReferenceScriptVersion =
          o.referenceScriptVersion ?? lookedUp?.version ?? 3;
        if (refVersion !== 0 && refVersion !== 1 && refVersion !== 2 && refVersion !== 3) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: unsupported referenceScriptVersion ${String(refVersion)}`,
          );
        }
        const refScriptBytes = hexToBytes(refScriptHex);
        const computedRefHash = hashReferenceScript(refVersion, refScriptBytes);
        if (computedRefHash !== expectedRefHash) {
          throw new Error(
            `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: output referenceScriptCbor hash mismatch ` +
              `(declared ${expectedRefHash}, computed ${computedRefHash})`,
          );
        }
        referenceScript = { version: refVersion, bytes: refScriptBytes };
      }
      return {
        address: o.address,
        value: o.value,
        datum: o.datum,
        referenceScript,
      };
    });

    const bodyInput = {
      networkId: this.networkId,
      includeNetworkId: true,
      inputs: sortedInputs.map((u) => u.ref),
      outputs: encodedOutputs,
      feeLovelace,
      ttl: validToSlot,
      certificates: dedupedCerts,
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
          ? [
              {
                voterKeyHash: "11".repeat(28),
                govTxId: "22".repeat(32),
                govIndex: 0,
                vote: 1 as const,
              },
            ]
          : undefined,
      proposalProcedures:
        plan.proposalProcedures.length > 0
          ? [
              {
                deposit: 100_000_000n,
                rewardCredential: { type: "VerificationKey" as const, hash: "11".repeat(28) },
              },
            ]
          : undefined,
      donationLovelace: plan.donationLovelace > 0n ? plan.donationLovelace : null,
    };

    // Pass 1: encode Conway CBOR & execute REAL Plutus UPLC via `aiken tx simulate`
    const pass1 = encodeConwayTransaction({
      body: bodyInput,
      witnessSet: {
        redeemers: initialRedeemers,
        ...(witnessPlutusV1Scripts.length > 0 ? { plutusV1Scripts: witnessPlutusV1Scripts } : {}),
        ...(witnessPlutusV2Scripts.length > 0 ? { plutusV2Scripts: witnessPlutusV2Scripts } : {}),
        plutusV3Scripts: witnessPlutusV3Scripts,
      },
      isValid: true,
      auxiliaryData: plan.auxiliaryData,
    });

    const evalRecord = this.evaluator.evaluate({
      label: plan.intent,
      txHex: pass1.txHex,
      networkId: this.networkId,
      resolvedUtxos: [...resolvedByKey.values()],
      slotConfig: this.slotConfig,
      enforceMainnetLimits: this.enforceMainnetLimits,
    });

    // Map measured ExUnits strictly back onto every redeemer (zero silent placeholder fallback!)
    const measuredByKey = new Map<string, { readonly mem: bigint; readonly steps: bigint }>();
    for (const r of evalRecord.redeemers) {
      const k = `${r.tag}:${r.index}`;
      if (measuredByKey.has(k)) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: duplicate measured ExUnits for redeemer ${k}`,
        );
      }
      measuredByKey.set(k, { mem: r.mem, steps: r.steps });
    }
    if (measuredByKey.size !== initialRedeemers.length) {
      throw new Error(
        `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: measured redeemer count (${measuredByKey.size}) ` +
          `does not match transaction redeemer count (${initialRedeemers.length})`,
      );
    }

    const finalRedeemers: ConwayRedeemerEncodeInput[] = initialRedeemers.map((r) => {
      const k = `${r.tag}:${r.index}`;
      const m = measuredByKey.get(k);
      if (m === undefined) {
        throw new Error(
          `UplcTxAdapter.buildAndEvaluate [${plan.intent}]: missing measured ExUnits for redeemer ${k}`,
        );
      }
      return {
        ...r,
        exUnits: m,
      };
    });

    // Pass 2: re-encode canonical Conway CBOR with exact measured ExUnits
    const pass2 = encodeConwayTransaction({
      body: bodyInput,
      witnessSet: {
        redeemers: finalRedeemers,
        ...(witnessPlutusV1Scripts.length > 0 ? { plutusV1Scripts: witnessPlutusV1Scripts } : {}),
        ...(witnessPlutusV2Scripts.length > 0 ? { plutusV2Scripts: witnessPlutusV2Scripts } : {}),
        plutusV3Scripts: witnessPlutusV3Scripts,
      },
      isValid: true,
      auxiliaryData: plan.auxiliaryData,
    });

    // Re-check mainnet maxTxBytes on Pass-2 encoded transaction
    if (this.enforceMainnetLimits && pass2.txBytes.length > MAINNET_MAX_TX_BYTES) {
      const msg =
        `Mainnet budget exceeded for [${plan.intent}] (Pass 2): ` +
        `txBytes ${pass2.txBytes.length} > mainnet limit ${MAINNET_MAX_TX_BYTES}`;
      const overLimitRecord: UplcEvaluationRecord = {
        ...evalRecord,
        txBodyHash: pass2.txBodyHash,
        txBytes: pass2.txBytes.length,
        accepted: false,
        error: msg,
      };
      if (this.evaluator.records.length > 0 && this.evaluator.records[this.evaluator.records.length - 1] === evalRecord) {
        this.evaluator.records[this.evaluator.records.length - 1] = overLimitRecord;
      } else {
        this.evaluator.records.push(overLimitRecord);
      }
      this.evaluations.push(overLimitRecord);
      throw new AikenUplcEvaluationError(msg, overLimitRecord);
    }

    const finalRecord: UplcEvaluationRecord = {
      ...evalRecord,
      txBodyHash: pass2.txBodyHash,
      txBytes: pass2.txBytes.length,
    };
    if (this.evaluator.records.length > 0 && this.evaluator.records[this.evaluator.records.length - 1] === evalRecord) {
      this.evaluator.records[this.evaluator.records.length - 1] = finalRecord;
    }
    this.evaluations.push(finalRecord);

    const exUnits: Record<string, { readonly mem: bigint; readonly steps: bigint }> = {};
    for (const r of finalRedeemers) {
      exUnits[`${r.tag}:${r.index}`] = r.exUnits!;
    }

    return {
      plan: {
        ...plan,
        inputs: sortedInputs,
        collateralInputs: sortedCollateral,
        certificates: dedupedCerts,
        feeLovelace,
      },
      sortedInputs,
      resolvedCollateralInputs: sortedCollateral,
      indexedSpendRedeemers,
      txHex: pass2.txHex,
      txBodyHex: pass2.txBodyHex,
      txBodyHash: pass2.txBodyHash,
      exUnits,
      feeLovelace,
    };
  }

  async signTx(evaluated: EvaluatedTx): Promise<SignedTx> {
    const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
      strictCanonical: false,
    });
    if (decoded.body.txBodyHash !== evaluated.txBodyHash) {
      throw new Error("UplcTxAdapter.signTx: evaluated txHex does not match txBodyHash");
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
          `UplcTxAdapter.signTx: missing registered Ed25519 keypair for required signer ${vkh}`,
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

    if (this.enforceMainnetLimits && signedBytes.length > MAINNET_MAX_TX_BYTES) {
      throw new Error(
        `UplcTxAdapter.signTx: signed transaction size ${signedBytes.length} B exceeds mainnet limit ${MAINNET_MAX_TX_BYTES} B`,
      );
    }

    return {
      evaluated,
      vkeyWitnesses,
      txHex: bytesToHex(signedBytes),
    };
  }

  /** Apply a submitted transaction's input spends & new outputs to this adapter's in-memory UTxO map. */
  applySignedTxToLedger(signed: SignedTx): readonly Utxo[] {
    const decoded = decodeConwayTransaction(hexToBytes(signed.txHex), { strictCanonical: false });
    if (!decoded.isValid) {
      throw new Error(
        `UplcTxAdapter.applySignedTxToLedger: transaction ${decoded.body.txBodyHash} has isValid=false`,
      );
    }
    const txHash = decoded.body.txBodyHash.toLowerCase();
    if (txHash !== signed.evaluated.txBodyHash.toLowerCase()) {
      throw new Error(
        `UplcTxAdapter.applySignedTxToLedger: txBodyHash mismatch (${txHash} !== ${signed.evaluated.txBodyHash})`,
      );
    }
    if (this.submittedTxBodyHashes.has(txHash)) {
      throw new Error(
        `UplcTxAdapter.applySignedTxToLedger: duplicate transaction submission for txBodyHash ${txHash}`,
      );
    }

    // Validate Conway PV10 DisjointRefInputs and unspent input/reference-input/collateral existence atomically
    // BEFORE mutating any tracked ledger state.
    const spentKeys = new Set<string>();
    for (const inp of decoded.body.inputs) {
      const key = outRefKey(inp);
      if (!this.utxosByRef.has(key)) {
        throw new Error(
          `UplcTxAdapter.applySignedTxToLedger: spent input ${key} does not exist or was already spent`,
        );
      }
      spentKeys.add(key);
    }
    for (const ref of decoded.body.referenceInputs) {
      const key = outRefKey(ref);
      if (spentKeys.has(key)) {
        throw new Error(
          `UplcTxAdapter.applySignedTxToLedger: Conway PV10 DisjointRefInputs violation for ${key}`,
        );
      }
      if (!this.utxosByRef.has(key)) {
        throw new Error(
          `UplcTxAdapter.applySignedTxToLedger: reference input ${key} does not exist or was already spent`,
        );
      }
    }
    for (const col of decoded.body.collateralInputs) {
      const key = outRefKey(col);
      if (!this.utxosByRef.has(key)) {
        throw new Error(
          `UplcTxAdapter.applySignedTxToLedger: collateral input ${key} does not exist or was already spent`,
        );
      }
    }

    // Stage all produced outputs & newly discovered reference scripts BEFORE mutating state.
    const stagedExtraScripts = new Map<
      Hash28,
      { readonly cborHex: HexString; readonly version: PlutusScriptVersion }
    >();
    const produced: Utxo[] = decoded.body.outputs.map((out, outputIndex) => {
      let referenceScriptCbor: HexString | undefined;
      let referenceScriptVersion: ReferenceScriptVersion | undefined;
      if (out.referenceScriptHash !== null) {
        const expectedHash = out.referenceScriptHash.toLowerCase();
        if (out.referenceScript !== null) {
          referenceScriptVersion = out.referenceScript.version;
          const extracted = extractRefScriptPayload(out.referenceScript.cborHex);
          if (extracted && extracted.version === out.referenceScript.version) {
            referenceScriptCbor = extracted.cborHex.toLowerCase();
          } else {
            const lookedUp = this.lookupScript(expectedHash);
            if (lookedUp && lookedUp.version === out.referenceScript.version) {
              referenceScriptCbor = lookedUp.cborHex.toLowerCase();
            }
          }
        } else {
          const lookedUp = this.lookupScript(expectedHash);
          if (lookedUp) {
            referenceScriptCbor = lookedUp.cborHex.toLowerCase();
            referenceScriptVersion = lookedUp.version;
          }
        }

        if (referenceScriptCbor !== undefined) {
          const version: ReferenceScriptVersion = referenceScriptVersion ?? 3;
          const computedHash = hashReferenceScript(version, hexToBytes(referenceScriptCbor));
          if (computedHash !== expectedHash) {
            throw new Error(
              `UplcTxAdapter.applySignedTxToLedger: output[${outputIndex}] referenceScript (v${version}) hash mismatch ` +
                `(declared ${expectedHash}, computed ${computedHash})`,
            );
          }
          if (
            (version === 1 || version === 2 || version === 3) &&
            !this.lookupScript(expectedHash) &&
            !stagedExtraScripts.has(expectedHash)
          ) {
            stagedExtraScripts.set(expectedHash, { cborHex: referenceScriptCbor, version });
          }
        }
      }
      return {
        ref: { transactionId: decoded.body.txBodyHash, outputIndex },
        address: out.address,
        value: out.value,
        datum: out.inlineDatum,
        referenceScriptHash: out.referenceScriptHash,
        ...(referenceScriptCbor !== undefined ? { referenceScriptCbor } : {}),
        ...(referenceScriptVersion !== undefined ? { referenceScriptVersion } : {}),
      };
    });

    // Stage and enforce Conway DELEG stake credential preconditions atomically BEFORE mutating state.
    const stagedStakeCredentials = new Set<string>(this.registeredStakeCredentials);
    for (const cert of decoded.body.certificates) {
      if (cert.kind === "RegisterCredential") {
        const credKey = `${cert.credential.type}:${cert.credential.hash.toLowerCase()}`;
        if (stagedStakeCredentials.has(credKey)) {
          throw new Error(
            `UplcTxAdapter.applySignedTxToLedger: StakeKeyRegisteredDELEG — stake credential ${credKey} is already registered`,
          );
        }
        stagedStakeCredentials.add(credKey);
      } else if (cert.kind === "UnregisterCredential") {
        const credKey = `${cert.credential.type}:${cert.credential.hash.toLowerCase()}`;
        if (!stagedStakeCredentials.has(credKey)) {
          throw new Error(
            `UplcTxAdapter.applySignedTxToLedger: StakeKeyNotRegisteredDELEG — stake credential ${credKey} is not registered`,
          );
        }
        stagedStakeCredentials.delete(credKey);
      }
    }

    // Commit all staged ledger mutations atomically.
    for (const key of spentKeys) {
      this.utxosByRef.delete(key);
    }
    for (const [hash, entry] of stagedExtraScripts) {
      this.extraScripts.set(hash, entry);
    }
    for (const u of produced) {
      this.utxosByRef.set(outRefKey(u.ref), u);
    }
    this.registeredStakeCredentials.clear();
    for (const credKey of stagedStakeCredentials) {
      this.registeredStakeCredentials.add(credKey);
    }
    this.submittedTxBodyHashes.add(txHash);
    return produced;
  }

  async submitTx(signed: SignedTx): Promise<HexString> {
    if (this.trackLedgerState) {
      this.applySignedTxToLedger(signed);
    }
    this.submitted.push(signed);
    return signed.evaluated.txBodyHash;
  }
}
