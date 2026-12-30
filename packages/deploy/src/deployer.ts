// Idempotent CVS-WIRE-3 Deployment Orchestrator (`CvsDeployer`).
// Supports dry-run deployment planning, publishing global unparameterized Plutus V3 reference
// scripts (with per-tx checkpoints), registering withdraw-zero stake script credentials,
// bootstrapping the curated Factory Registry, and deploying CIP-68 or CIP-113 vaults.
//
// EVERY transaction unconditionally executes the 13-point Conway pre-signing verifier
// (`verifyWalletEffects`) AND cryptographic post-signing witness binding (`verifySignedWitnessBinding`).

import {
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  blake2b224Hex,
  bytesToHex,
  concatBytes,
  encodePlutusDataHex,
  hexToBytes,
  utf8ToBytes,
  type Address,
  type ApprovedTemplate,
  type Asset,
  type Cip113ProtocolRef,
  type ConfigDatum,
  type GovernanceConfig,
  type Hash28,
  type Hash32,
  type HexString,
  type ModuleSet,
  type OutputReference,
  type RoleAuth,
  type VaultTerms,
} from "@cvs/core";
import {
  applyCip113Issuance,
  applyFactoryMint,
  applyVaultMint,
  decodeConfigDatum,
  encodeConfigDatum,
  moduleSetFromBlueprint,
  requireValidatorHash,
  type Cip68VaultMetadata,
  type CvsBlueprintIndex,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  assetKey,
  buildInitRegistryTx,
  buildInitializeVaultTx,
  buildPublishReferenceScriptTx,
  buildRegisterWithdrawScriptsTx,
  companionCustodyAddress,
  computeNetworkDomain,
  computeOutputMinLovelace,
  computeReferenceScriptMinLovelace,
  cvsPresets,
  decodeConwayTransaction,
  encodeCardanoAddressHex,
  expectedStateAddress,
  mkValue,
  refNftNameOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type CardanoNetworkId,
  type Cip113TxContext,
  type DecodedTxOutput,
  type EvaluatedTx,
  type GlobalReferenceScripts,
  type PlannedCertificate,
  type PlannedOutput,
  type SignedTx,
  type SlotConfig,
  type TransactionApproval,
  type TxAdapter,
  type TxPlan,
  type Utxo,
  type WalletVerificationContext,
  type WitnessBindingOptions,
} from "@cvs/tx";
import {
  GLOBAL_REF_SCRIPT_SPECS,
  GLOBAL_WITHDRAW_ZERO_KEYS,
  createEmptyManifest,
  outRefKey,
  parseManifest,
  resolveUtxosByOutRef,
  saveManifest,
  toGlobalReferenceScripts,
  type DeploymentManifestV1,
  type DeploymentNetwork,
  type GlobalRefScriptKey,
  type GlobalRefScriptRecord,
  type GlobalWithdrawZeroKey,
  type RegisteredWithdrawScriptRecord,
  type VaultDeploymentRecord,
} from "./manifest.ts";

export { toGlobalReferenceScripts };

const DEFAULT_KEY_DEPOSIT_LOVELACE = 2_000_000n;
const DEFAULT_COINS_PER_UTXO_BYTE = 4_310n;
const DEFAULT_CHANGE_BUFFER_LOVELACE = 2_000_000n;
const DEFAULT_ESTIMATED_FEE_LOVELACE = 400_000n;
const MAX_REF_SCRIPT_OVERAGE_LOVELACE = 500_000n;

// ----------------------------------------------------------------------------
// Options & Result Types
// ----------------------------------------------------------------------------

export interface CvsDeployerOptions {
  readonly adapter: TxAdapter;
  readonly blueprint: CvsBlueprintIndex;
  readonly blueprintHash: Hash32;
  readonly compilerVersion?: string;
  readonly network: DeploymentNetwork;
  readonly networkId: CardanoNetworkId;
  /** Optional custom network magic used to derive normative `networkDomain` when `network === "custom"`. */
  readonly networkMagic?: number | bigint;
  /** Optional explicit 32-byte network domain override (required with or instead of `networkMagic` when `network === "custom"`). */
  readonly networkDomain?: Hash32;
  readonly slotConfig?: SlotConfig;
  readonly payerAddress: Address;
  readonly payerKeyHash: Hash28;
  readonly holderAddress: Address;
  readonly manifestPath?: string;
  readonly manifest?: DeploymentManifestV1;
  readonly keyDepositLovelace?: bigint;
  readonly coinsPerUtxoByte?: bigint;
  readonly onCheckpoint?: (manifest: DeploymentManifestV1) => void;
  readonly verifyEd25519?: WitnessBindingOptions["verifyEd25519"];
  readonly checkStakeRegistered?: (scriptHash: Hash28) => Promise<boolean>;
  readonly awaitConfirmation?: (txHash: Hash32) => Promise<void>;
}

export interface ExecutedPlanResult {
  readonly txHash: Hash32;
  readonly evaluated: EvaluatedTx;
  readonly signed: SignedTx;
  readonly approval: TransactionApproval;
}

export interface RefScriptPlanEntry {
  readonly key: GlobalRefScriptKey;
  readonly validatorId: string;
  readonly scriptHash: Hash28;
  readonly sizeBytes: number;
  readonly minLovelace: bigint;
  readonly withdrawZero: boolean;
  readonly alreadyPublished: boolean;
  readonly existingOutRef?: OutputReference;
}

export interface DeploymentPlanSummary {
  readonly network: DeploymentNetwork;
  readonly networkId: CardanoNetworkId;
  readonly blueprintHash: Hash32;
  readonly payerAvailableLovelace: bigint;
  readonly refScripts: readonly RefScriptPlanEntry[];
  readonly pendingRefScriptCount: number;
  readonly totalPendingRefScriptMinLovelace: bigint;
  readonly pendingWithdrawScripts: readonly {
    readonly key: GlobalWithdrawZeroKey;
    readonly scriptHash: Hash28;
  }[];
  readonly keyDepositLovelace: bigint;
  readonly totalCertDepositLovelace: bigint;
  readonly factoryDeployed: boolean;
  readonly pendingActions: readonly string[];
}

export interface PublishRefScriptsResult {
  readonly published: readonly {
    readonly key: GlobalRefScriptKey;
    readonly record: GlobalRefScriptRecord;
    readonly txHash: Hash32;
  }[];
  readonly skipped: readonly GlobalRefScriptKey[];
  readonly manifest: DeploymentManifestV1;
}

export interface RegisterWithdrawScriptsResult {
  readonly registered: readonly GlobalWithdrawZeroKey[];
  readonly skipped: readonly GlobalWithdrawZeroKey[];
  readonly txHash: Hash32 | null;
  readonly manifest: DeploymentManifestV1;
}

export interface BootstrapFactoryOptions {
  readonly admin?: RoleAuth;
  readonly deployer?: RoleAuth | null;
  readonly templateVersion?: bigint;
  readonly enableManaged?: boolean;
  readonly enableEpoch?: boolean;
  readonly moduleOverrides?: Partial<ModuleSet>;
  readonly approvedTemplates?: readonly ApprovedTemplate[];
  readonly metadataUri?: string;
  readonly registryLovelace?: bigint;
  readonly seedUtxo?: Utxo;
  /** When true, also publish the parameterized `factory_mint` reference script and store `factoryMintRef` in manifest.factory. */
  readonly publishFactoryMintRef?: boolean;
}

export interface BootstrapFactoryResult {
  readonly skipped: boolean;
  readonly txHash: Hash32;
  readonly factoryPolicy: Hash28;
  readonly registryOutRef: OutputReference;
  readonly factoryMintRef?: GlobalRefScriptRecord;
  readonly manifest: DeploymentManifestV1;
}

export interface PublishAndRegisterScriptOptions {
  readonly label: string;
  readonly compiledCodeHex: HexString;
  readonly expectedScriptHash?: Hash28;
  readonly registerWithdraw?: boolean;
  readonly excludeOutRefs?: ReadonlySet<string>;
}

export interface PublishAndRegisterScriptResult {
  readonly scriptHash: Hash28;
  readonly refScript: GlobalRefScriptRecord;
  readonly registerTxHash?: Hash32;
}

export interface ManagedVaultDeployOptions {
  readonly valuationValidator: Hash28;
  readonly maxValuationAgeMs: bigint;
  readonly maxNavDeviationBps: bigint;
  readonly allowedAdapters: readonly Hash28[];
  readonly initialDeployedValue?: bigint;
  readonly initialLiabilities?: bigint;
  readonly storageLovelace?: bigint;
}

export interface DeployVaultFeesOptions {
  readonly entryBps?: bigint;
  readonly exitBps?: bigint;
  readonly managementBps?: bigint;
  readonly performanceBps?: bigint;
  readonly feeRecipient?: Address;
}

export interface DeployVaultGovernanceOptions {
  readonly admin?: RoleAuth | null;
  readonly manager?: RoleAuth | null;
  readonly pauseAuthority?: RoleAuth | null;
  readonly metadataAuthority?: RoleAuth | null;
  readonly timelockDelayMs?: bigint;
  readonly maxPauseDurationMs?: bigint;
  readonly minReserveTopupLovelace?: bigint;
}

export interface DeployVaultOptions {
  readonly shareMode: "Cip68Default" | "Cip113Programmable";
  readonly vaultKind?: "sync" | "async" | "hybrid";
  readonly underlying?: Asset;
  /** Ergonomic alias for `underlying`. */
  readonly underlyingAsset?: Asset;
  readonly underlyingCip113?: Cip113ProtocolRef | null;
  readonly shareLabel?: string;
  readonly networkDomain?: Hash32;
  /** Optional custom network magic used to derive normative `networkDomain` when `network === "custom"`. */
  readonly networkMagic?: number | bigint;
  readonly admin?: RoleAuth | null;
  readonly feeRecipient?: Address;
  readonly entryBps?: bigint;
  readonly exitBps?: bigint;
  readonly managementBps?: bigint;
  readonly performanceBps?: bigint;
  readonly fees?: DeployVaultFeesOptions;
  readonly governance?: DeployVaultGovernanceOptions;
  readonly timelockDelayMs?: bigint;
  readonly maxTxValidityMs?: bigint;
  readonly maxRequestTtlMs?: bigint;
  readonly factoryRegistered?: boolean;
  readonly templateVersion?: bigint;
  readonly enableEpoch?: boolean;
  readonly allowlistedSettlers?: readonly RoleAuth[];
  /** Ergonomic alias for `allowlistedSettlers`. */
  readonly settlers?: readonly RoleAuth[];
  readonly epochDrainTimeoutMs?: bigint;
  readonly managed?: ManagedVaultDeployOptions;
  readonly metadata?: Omit<Cip68VaultMetadata, "vaultId" | "underlying" | "factoryPolicy">;
  readonly cip113Shares?: {
    readonly sharePolicy: Hash28;
    readonly protocol: Cip113ProtocolRef;
    readonly transferValidator: Hash28;
    readonly thirdPartyValidator?: Hash28 | null;
  };
  readonly cip113?: Cip113TxContext;
  readonly publishVaultMintRef?: boolean;
  readonly publishIssuanceRefScript?: boolean;
  readonly registerIssuanceLogic?: boolean;
  readonly atomicRegistryInsert?: boolean;
  readonly storageLovelace?: bigint;
  readonly metadataLovelace?: bigint;
  readonly companionLovelace?: bigint;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly seedUtxo?: Utxo;
  readonly extraGlobalRefs?: Partial<GlobalReferenceScripts>;
}

export interface DeployVaultResult {
  readonly txHash: Hash32;
  readonly vaultId: Hash28;
  readonly config: ConfigDatum;
  readonly configOutRef: OutputReference;
  readonly stateOutRef: OutputReference;
  readonly metadataOutRef?: OutputReference;
  readonly vaultMintRef?: GlobalRefScriptRecord;
  readonly issuanceScriptHash?: Hash28;
  readonly issuanceRefOutRef?: OutputReference;
  readonly record: VaultDeploymentRecord;
  readonly manifest: DeploymentManifestV1;
}

// ----------------------------------------------------------------------------
// Internal Helpers
// ----------------------------------------------------------------------------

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

function isPureAdaUtxo(u: Utxo): boolean {
  return (
    Object.keys(u.value.assets).length === 0 &&
    u.referenceScriptHash === null &&
    u.datum === null
  );
}

function assertZeroUnexpectedNativeOutflow(label: string, approval: TransactionApproval): void {
  for (const [asset, delta] of Object.entries(approval.userNetDeltas)) {
    if (asset !== "lovelace" && delta < 0n) {
      throw new Error(
        `${label}: unexpected native asset outflow (${asset}: ${delta}) rejected before signing`,
      );
    }
  }
}

function outputAssetQty(out: DecodedTxOutput, targetAssetKey: string): bigint {
  const lower = targetAssetKey.toLowerCase();
  for (const [k, q] of Object.entries(out.value.assets)) {
    if (k.toLowerCase() === lower) return q;
  }
  return 0n;
}

function upsertRegisteredWithdrawScripts(
  current: readonly RegisteredWithdrawScriptRecord[],
  updates: readonly RegisteredWithdrawScriptRecord[],
): RegisteredWithdrawScriptRecord[] {
  const updatedNames = new Set(updates.map((u) => u.scriptName));
  const kept = current.filter((r) => !updatedNames.has(r.scriptName));
  return [...kept, ...updates];
}

function dedupUtxosByOutRef(utxos: readonly Utxo[]): Utxo[] {
  const seen = new Set<string>();
  const unique: Utxo[] = [];
  for (const u of utxos) {
    const key = outRefKey(u.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(u);
  }
  return unique;
}

function selectCleanAdaInputs(
  utxos: readonly Utxo[],
  targetLovelace: bigint,
  excludeRefs?: ReadonlySet<string>,
): Utxo[] {
  const normalizedExcludes =
    excludeRefs !== undefined && excludeRefs.size > 0
      ? new Set([...excludeRefs].map((r) => r.toLowerCase()))
      : undefined;
  const clean = dedupUtxosByOutRef(utxos)
    .filter((u) => isPureAdaUtxo(u) && !normalizedExcludes?.has(outRefKey(u.ref)))
    .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : a.value.lovelace < b.value.lovelace ? 1 : 0));

  const selected: Utxo[] = [];
  let sum = 0n;
  for (const u of clean) {
    selected.push(u);
    sum += u.value.lovelace;
    if (sum >= targetLovelace) return selected;
  }

  throw new Error(
    `Insufficient pure-ADA payer UTxOs: need at least ${targetLovelace} lovelace, available ${sum} lovelace across ${clean.length} pure-ADA UTxO(s) (${utxos.length} total UTxO(s))`,
  );
}

function findSmallestAtLeast(descendingUtxos: readonly Utxo[], minLovelace: bigint): Utxo | undefined {
  for (let i = descendingUtxos.length - 1; i >= 0; i--) {
    const u = descendingUtxos[i]!;
    if (u.value.lovelace >= minLovelace) return u;
  }
  return undefined;
}

function pickSeedAndCollateral(
  utxos: readonly Utxo[],
  minTotalLovelace: bigint,
  explicitSeed?: Utxo,
  payerAddress?: Address,
): {
  readonly seedUtxo: Utxo;
  readonly extraFundingInputs: readonly Utxo[];
  readonly collateralUtxo?: Utxo;
} {
  const pureAda = dedupUtxosByOutRef(utxos)
    .filter(isPureAdaUtxo)
    .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : a.value.lovelace < b.value.lovelace ? 1 : 0));

  let seedUtxo: Utxo | undefined;
  if (explicitSeed !== undefined) {
    if (payerAddress !== undefined && !addressesEqualIgnoreCase(explicitSeed.address, payerAddress)) {
      throw new Error(
        `Explicit seedUtxo ${outRefKey(explicitSeed.ref)} does not belong to payerAddress`,
      );
    }
    if (explicitSeed.referenceScriptHash !== null) {
      throw new Error(
        `Explicit seedUtxo ${outRefKey(explicitSeed.ref)} must not carry a reference script`,
      );
    }
    if (explicitSeed.datum !== null) {
      throw new Error(
        `Explicit seedUtxo ${outRefKey(explicitSeed.ref)} must not carry a datum`,
      );
    }
    if (Object.keys(explicitSeed.value.assets).length > 0) {
      throw new Error(
        `Explicit seedUtxo ${outRefKey(explicitSeed.ref)} must be pure ADA (no native assets)`,
      );
    }
    seedUtxo = explicitSeed;
  } else {
    seedUtxo = pureAda[0];
  }

  if (!seedUtxo) {
    throw new Error(
      `No suitable pure-ADA funding/seed UTxO with >= ${minTotalLovelace} lovelace found at payer address`,
    );
  }

  const seedKey = outRefKey(seedUtxo.ref);
  const remainingPure = pureAda.filter((u) => outRefKey(u.ref) !== seedKey);

  // Reserve the SMALLEST qualifying pure-ADA collateral UTxO (>= 5 ADA preferred, else >= 3 ADA)
  // so larger UTxOs remain available to minimize funding input count.
  const preferredCol =
    findSmallestAtLeast(remainingPure, 5_000_000n) ??
    findSmallestAtLeast(remainingPure, 3_000_000n);
  const colKey = preferredCol ? outRefKey(preferredCol.ref) : null;

  const extraFundingInputs: Utxo[] = [];
  let totalLovelace = seedUtxo.value.lovelace;

  if (totalLovelace < minTotalLovelace) {
    for (const u of remainingPure) {
      if (colKey !== null && outRefKey(u.ref) === colKey) continue;
      extraFundingInputs.push(u);
      totalLovelace += u.value.lovelace;
      if (totalLovelace >= minTotalLovelace) break;
    }
  }
  if (totalLovelace < minTotalLovelace && preferredCol !== undefined) {
    extraFundingInputs.push(preferredCol);
    totalLovelace += preferredCol.value.lovelace;
  }

  if (totalLovelace < minTotalLovelace) {
    throw new Error(
      `Insufficient pure-ADA payer UTxOs for seed + funding: need >= ${minTotalLovelace} lovelace, available ${totalLovelace} lovelace across ${1 + extraFundingInputs.length} pure-ADA UTxO(s)`,
    );
  }

  const extraKeySet = new Set(extraFundingInputs.map((u) => outRefKey(u.ref)));
  const remainingUnused = remainingPure.filter((u) => !extraKeySet.has(outRefKey(u.ref)));
  const collateralUtxo =
    preferredCol !== undefined && !extraKeySet.has(outRefKey(preferredCol.ref))
      ? preferredCol
      : findSmallestAtLeast(remainingUnused, 5_000_000n) ??
        findSmallestAtLeast(remainingUnused, 3_000_000n);

  return { seedUtxo, extraFundingInputs, collateralUtxo };
}

function selectCollateralFallback(
  candidates: readonly Utxo[],
  minTotalLovelace: bigint,
  maxInputs = 3,
): readonly Utxo[] {
  const pure = dedupUtxosByOutRef(candidates)
    .filter(isPureAdaUtxo)
    .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : a.value.lovelace < b.value.lovelace ? 1 : 0));
  if (pure.length === 0) return [];
  const single = findSmallestAtLeast(pure, minTotalLovelace);
  if (single !== undefined) return [single];
  const picked: Utxo[] = [];
  let sum = 0n;
  for (const u of pure) {
    if (picked.length >= maxInputs) break;
    picked.push(u);
    sum += u.value.lovelace;
    if (sum >= minTotalLovelace) return picked;
  }
  return [];
}

function defaultSlotConfig(network: DeploymentNetwork, networkId: CardanoNetworkId): SlotConfig {
  if (network === "mainnet" || networkId === 1) return CARDANO_SLOT_CONFIGS.mainnet;
  if (network === "preprod") return CARDANO_SLOT_CONFIGS.preprod;
  return CARDANO_SLOT_CONFIGS.preview;
}

function defaultNetworkDomain(
  network: DeploymentNetwork,
  networkMagic?: number | bigint,
): Hash32 {
  if (network === "mainnet") return computeNetworkDomain(764824073);
  if (network === "preview") return computeNetworkDomain(2);
  if (network === "preprod") return computeNetworkDomain(1);
  if (networkMagic !== undefined) return computeNetworkDomain(networkMagic);
  throw new Error(
    'Deployment network "custom" requires an explicit networkDomain or networkMagic (pass opts.networkDomain, opts.networkMagic, or CvsDeployerOptions.networkMagic / networkDomain)',
  );
}

// ----------------------------------------------------------------------------
// CvsDeployer
// ----------------------------------------------------------------------------

export class CvsDeployer {
  private readonly adapter: TxAdapter;
  private readonly blueprint: CvsBlueprintIndex;
  private readonly blueprintHash: Hash32;
  private readonly compilerVersion: string;
  private readonly network: DeploymentNetwork;
  private readonly networkId: CardanoNetworkId;
  private readonly networkMagic?: number | bigint;
  private readonly networkDomain?: Hash32;
  private readonly slotConfig: SlotConfig;
  private readonly payerAddress: Address;
  private readonly payerKeyHash: Hash28;
  private readonly holderAddress: Address;
  private readonly manifestPath?: string;
  private readonly keyDepositLovelace: bigint;
  private readonly coinsPerUtxoByte: bigint;
  private readonly onCheckpoint?: (manifest: DeploymentManifestV1) => void;
  private readonly verifyEd25519?: WitnessBindingOptions["verifyEd25519"];
  private readonly checkStakeRegistered?: (scriptHash: Hash28) => Promise<boolean>;
  private readonly awaitConfirmation?: (txHash: Hash32) => Promise<void>;

  private manifest: DeploymentManifestV1;

  constructor(opts: CvsDeployerOptions) {
    this.adapter = opts.adapter;
    this.blueprint = opts.blueprint;
    this.blueprintHash = opts.blueprintHash.toLowerCase();
    this.compilerVersion = opts.compilerVersion ?? "Aiken PlutusV3";
    this.network = opts.network;
    this.networkId = opts.networkId;
    this.networkMagic = opts.networkMagic;
    this.networkDomain = opts.networkDomain;
    this.slotConfig = opts.slotConfig ?? defaultSlotConfig(opts.network, opts.networkId);
    this.payerAddress = opts.payerAddress;
    this.payerKeyHash = opts.payerKeyHash.toLowerCase();
    this.holderAddress = opts.holderAddress;
    this.manifestPath = opts.manifestPath;
    this.keyDepositLovelace = opts.keyDepositLovelace ?? DEFAULT_KEY_DEPOSIT_LOVELACE;
    this.coinsPerUtxoByte = opts.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;
    this.onCheckpoint = opts.onCheckpoint;
    this.verifyEd25519 = opts.verifyEd25519;
    this.checkStakeRegistered = opts.checkStakeRegistered;
    this.awaitConfirmation = opts.awaitConfirmation;

    const expectedHolderHex = encodeCardanoAddressHex(opts.networkId, opts.holderAddress).toLowerCase();
    if (opts.manifest) {
      const parsed = parseManifest(opts.manifest);
      if (parsed.network !== opts.network) {
        throw new Error(
          `Manifest network mismatch: manifest has "${parsed.network}", deployer configured for "${opts.network}"`,
        );
      }
      if (parsed.networkId !== opts.networkId) {
        throw new Error(
          `Manifest networkId mismatch: manifest has ${parsed.networkId}, deployer configured for ${opts.networkId}`,
        );
      }
      if (parsed.holderAddressHex.toLowerCase() !== expectedHolderHex) {
        throw new Error(
          `Manifest holderAddressHex mismatch: manifest has ${parsed.holderAddressHex}, expected ${expectedHolderHex}`,
        );
      }
      this.manifest = parsed;
    } else {
      this.manifest = createEmptyManifest({
        network: opts.network,
        networkId: opts.networkId,
        blueprintHash: this.blueprintHash,
        compilerVersion: this.compilerVersion,
        holderAddressHex: expectedHolderHex,
      });
    }
  }

  getManifest(): DeploymentManifestV1 {
    return this.manifest;
  }

  private getAllowedUserStakeCredentials(): readonly Address["paymentCredential"][] {
    return this.payerAddress.stakeCredential
      ? [this.payerAddress.stakeCredential.credential]
      : [this.payerAddress.paymentCredential];
  }

  /**
   * Mirrors `verifyWalletEffects` (`classifyAddressOwnership`) for direct user-payment addresses
   * with `allowEnterpriseUserAddresses = true` (default) and `allowedUserStakeCredentials = getAllowedUserStakeCredentials()`.
   */
  private isAddressCountedAsPayerUser(addr: Address): boolean {
    if (
      addr.paymentCredential.type !== this.payerAddress.paymentCredential.type ||
      addr.paymentCredential.hash.toLowerCase() !==
        this.payerAddress.paymentCredential.hash.toLowerCase()
    ) {
      return false;
    }
    if (addr.stakeCredential === null) {
      return true;
    }
    return this.getAllowedUserStakeCredentials().some(
      (c) =>
        c.type === addr.stakeCredential!.credential.type &&
        c.hash.toLowerCase() === addr.stakeCredential!.credential.hash.toLowerCase(),
    );
  }

  private checkpoint(): void {
    this.manifest = parseManifest({
      ...this.manifest,
      updatedAt: new Date().toISOString(),
    });
    if (this.manifestPath) {
      saveManifest(this.manifestPath, this.manifest);
    }
    this.onCheckpoint?.(this.manifest);
  }

  private attachChangeAndCollateral(
    plan: TxPlan,
    seedUtxo: Utxo,
    collateralUtxo: Utxo | undefined,
    extraDepositLovelace = 0n,
    extraFundingInputs: readonly Utxo[] = [],
    coinsPerUtxoByte = DEFAULT_COINS_PER_UTXO_BYTE,
    collateralPercentage = 150,
    availablePayerUtxos: readonly Utxo[] = [],
  ): TxPlan {
    const seenKeys = new Set(plan.inputs.map((u) => outRefKey(u.ref)));
    const addedFunding: Utxo[] = [];
    for (const u of extraFundingInputs) {
      const k = outRefKey(u.ref);
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      addedFunding.push(u);
    }
    const mergedInputs = addedFunding.length > 0 ? [...plan.inputs, ...addedFunding] : plan.inputs;
    const colPool = [
      ...(collateralUtxo ? [collateralUtxo] : []),
      ...availablePayerUtxos,
      seedUtxo,
      ...addedFunding,
    ];

    // Live BlazeTxAdapter handles fee balancing & change automatically in `.complete()`,
    // but we explicitly pass pure-ADA collateral sized for `collateralPercentage` & `coinsPerUtxoByte`
    // so Blaze's `prepareCollateral` never picks a multi-asset UTxO (which `verifyWalletEffects` Check 6 rejects).
    if (this.adapter.name === "blaze-cardano") {
      if (plan.collateralInputs.length > 0) {
        return addedFunding.length > 0 ? { ...plan, inputs: mergedInputs } : plan;
      }
      const minColRetAda = computeOutputMinLovelace({
        address: this.payerAddress,
        coinsPerUtxoByte,
        networkId: this.networkId,
      });
      const expectedBlazeCol = (2_000_000n * BigInt(collateralPercentage) + 99n) / 100n;
      const blazeColTarget =
        expectedBlazeCol + minColRetAda > 5_000_000n
          ? expectedBlazeCol + minColRetAda
          : 5_000_000n;
      const selectedCols =
        collateralUtxo !== undefined &&
        isPureAdaUtxo(collateralUtxo) &&
        collateralUtxo.value.lovelace >= blazeColTarget
          ? [collateralUtxo]
          : selectCollateralFallback(colPool, blazeColTarget, 3);
      return {
        ...plan,
        inputs: mergedInputs,
        ...(selectedCols.length > 0 ? { collateralInputs: selectedCols } : {}),
      };
    }

    const outputs: PlannedOutput[] = [...plan.outputs];
    const outputsLovelace = outputs.reduce((acc, o) => acc + o.value.lovelace, 0n);
    const baseFee = plan.feeLovelace > 0n ? plan.feeLovelace : DEFAULT_ESTIMATED_FEE_LOVELACE;
    const totalFundingLovelace =
      seedUtxo.value.lovelace + addedFunding.reduce((acc, u) => acc + u.value.lovelace, 0n);
    const changeLovelace = totalFundingLovelace - outputsLovelace - extraDepositLovelace - baseFee;
    if (changeLovelace < 0n) {
      throw new Error(
        `Insufficient funding lovelace for ${plan.intent}: inputs=${totalFundingLovelace}, outputs=${outputsLovelace}, deposits=${extraDepositLovelace}, fee=${baseFee}`,
      );
    }

    let finalFee = baseFee;
    const hasSeedAssets = Object.keys(seedUtxo.value.assets).length > 0;
    const minChangeAda = computeOutputMinLovelace({
      address: this.payerAddress,
      assets: seedUtxo.value.assets,
      coinsPerUtxoByte,
      networkId: this.networkId,
    });
    if (changeLovelace >= minChangeAda) {
      outputs.push({
        address: this.payerAddress,
        value: mkValue(changeLovelace, seedUtxo.value.assets),
        datum: null,
        referenceScriptHash: null,
      });
    } else if (hasSeedAssets) {
      throw new Error(
        `Insufficient change lovelace (${changeLovelace} < ${minChangeAda}) to return native assets on seedUtxo for ${plan.intent}`,
      );
    } else if (changeLovelace > 0n) {
      // Fold unspendable pure-ADA dust (< minUTxO) into fee to preserve exact Conway value conservation.
      finalFee += changeLovelace;
    }

    let collateralInputs = plan.collateralInputs;
    let collateralReturn = plan.collateralReturn;
    let totalCollateral = plan.totalCollateral;
    if (collateralInputs.length === 0) {
      const minRequiredCol = (finalFee * BigInt(collateralPercentage) + 99n) / 100n;
      const defaultMaxCol = minRequiredCol * 2n > 5_000_000n ? minRequiredCol * 2n : 5_000_000n;
      const minColRetAda = computeOutputMinLovelace({
        address: this.payerAddress,
        coinsPerUtxoByte,
        networkId: this.networkId,
      });
      const preferredColFee = minRequiredCol > 1_500_000n ? minRequiredCol : 1_500_000n;
      const minColInputTarget = preferredColFee > 3_000_000n ? preferredColFee : 3_000_000n;

      let selectedCols =
        collateralUtxo !== undefined &&
        isPureAdaUtxo(collateralUtxo) &&
        collateralUtxo.value.lovelace >= minColInputTarget
          ? [collateralUtxo]
          : selectCollateralFallback(colPool, minColInputTarget, 3);
      if (selectedCols.length === 0) {
        selectedCols = selectCollateralFallback(colPool, minRequiredCol, 3);
      }
      if (selectedCols.length === 0) {
        throw new Error(
          `Insufficient pure-ADA collateral for Plutus transaction ${plan.intent}: need >= ${minRequiredCol} lovelace across <= 3 pure-ADA UTxOs`,
        );
      }

      let colTotalIn = selectedCols.reduce((acc, u) => acc + u.value.lovelace, 0n);
      let effectiveColFee = preferredColFee;
      if (colTotalIn < effectiveColFee + minColRetAda) {
        if (colTotalIn >= minRequiredCol + minColRetAda) {
          // Lower collateral fee down to protocol minimum so collateralReturn fits cleanly
          effectiveColFee = minRequiredCol;
        } else if (colTotalIn > defaultMaxCol) {
          // Without collateralReturn, totalCollateral=colTotalIn would exceed Check 6 maxCollateralLovelace;
          // re-select targeting minRequiredCol + minColRetAda so a valid collateralReturn can be emitted.
          const withRetCols = selectCollateralFallback(colPool, minRequiredCol + minColRetAda, 3);
          if (withRetCols.length > 0) {
            selectedCols = withRetCols;
            colTotalIn = selectedCols.reduce((acc, u) => acc + u.value.lovelace, 0n);
            effectiveColFee = minRequiredCol;
          }
        }
      }

      collateralInputs = selectedCols;
      const actualMinColRetAda = computeOutputMinLovelace({
        address: selectedCols[0]!.address,
        coinsPerUtxoByte,
        networkId: this.networkId,
      });
      if (colTotalIn >= effectiveColFee + actualMinColRetAda) {
        collateralReturn = {
          address: selectedCols[0]!.address,
          value: mkValue(colTotalIn - effectiveColFee),
          datum: null,
          referenceScriptHash: null,
        };
        totalCollateral = effectiveColFee;
      } else {
        totalCollateral = colTotalIn;
      }
    }

    return {
      ...plan,
      inputs: mergedInputs,
      outputs,
      feeLovelace: finalFee,
      collateralInputs,
      collateralReturn,
      totalCollateral,
    };
  }

  /**
   * Build, evaluate, Conway-verify (`verifyWalletEffects`), run intent-specific pre-sign economic
   * and output-integrity assertions (`assertApproval`), sign, cryptographically check Ed25519
   * witness binding (`verifySignedWitnessBinding`), submit, and optionally await confirmation.
   */
  async executeVerifiedPlan(
    plan: TxPlan,
    verifyCtx: WalletVerificationContext,
    assertApproval: (approval: TransactionApproval, evaluated: EvaluatedTx) => void,
  ): Promise<ExecutedPlanResult> {
    const evaluated = await this.adapter.buildAndEvaluate(plan);
    // Defense-in-depth: never allow a deployment transaction to spend or collateralize a published
    // reference-script UTxO (e.g., when holderAddress === payerAddress).
    for (const u of [...evaluated.sortedInputs, ...evaluated.resolvedCollateralInputs]) {
      if (u.referenceScriptHash !== null) {
        throw new Error(
          `Refusing to sign tx that spends or collateralizes reference-script UTxO ${u.ref.transactionId}#${u.ref.outputIndex} (scriptHash=${u.referenceScriptHash})`,
        );
      }
    }
    const approval = verifyWalletEffects(evaluated, verifyCtx);
    assertApproval(approval, evaluated);
    const signed = await this.adapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed, {
      ...(this.verifyEd25519 ? { verifyEd25519: this.verifyEd25519 } : {}),
    });
    const txHash = (await this.adapter.submitTx(signed)).toLowerCase();
    if (this.awaitConfirmation) {
      await this.awaitConfirmation(txHash);
    }
    return { txHash, evaluated, signed, approval };
  }

  // --------------------------------------------------------------------------
  // Phase 0: Read-Only Dry-Run Deployment Planner
  // --------------------------------------------------------------------------

  async planDeployment(): Promise<DeploymentPlanSummary> {
    let coinsPerByte = this.coinsPerUtxoByte;
    try {
      const pparams = await this.adapter.getProtocolParameters();
      if (pparams.coinsPerUtxoByte > 0n) coinsPerByte = pparams.coinsPerUtxoByte;
    } catch {
      // keep configured default
    }

    let payerAvailableLovelace = 0n;
    try {
      const payerUtxos = await this.adapter.getUtxosAt(this.payerAddress);
      for (const u of payerUtxos) {
        payerAvailableLovelace += u.value.lovelace;
      }
    } catch {
      // dry-run may run offline without live UTxO query
    }

    const refScripts: RefScriptPlanEntry[] = [];
    let pendingRefScriptCount = 0;
    let totalPendingRefScriptMinLovelace = 0n;
    const pendingActions: string[] = [];

    for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
      const val = this.blueprint.validators.get(spec.validatorId);
      if (!val) {
        throw new Error(`Blueprint missing required global validator: ${spec.validatorId}`);
      }
      const minLovelace = computeReferenceScriptMinLovelace({
        address: this.holderAddress,
        scriptCborHex: val.compiledCodeHex,
        coinsPerUtxoByte: coinsPerByte,
        networkId: this.networkId,
      });
      const existing = this.manifest.globalRefScripts[spec.key];
      const alreadyPublished =
        existing !== undefined && existing.scriptHash.toLowerCase() === val.hash.toLowerCase();

      if (!alreadyPublished) {
        pendingRefScriptCount += 1;
        totalPendingRefScriptMinLovelace += minLovelace;
        pendingActions.push(`publish:${spec.key}`);
      }
      refScripts.push({
        key: spec.key,
        validatorId: spec.validatorId,
        scriptHash: val.hash,
        sizeBytes: val.sizeBytes,
        minLovelace,
        withdrawZero: spec.withdrawZero,
        alreadyPublished,
        ...(existing
          ? { existingOutRef: { transactionId: existing.txHash, outputIndex: existing.outputIndex } }
          : {}),
      });
    }

    const registeredSet = new Set(
      this.manifest.registeredWithdrawScripts.map((r) => r.scriptHash.toLowerCase()),
    );
    const pendingWithdrawScripts: {
      readonly key: GlobalWithdrawZeroKey;
      readonly scriptHash: Hash28;
    }[] = [];

    for (const key of GLOBAL_WITHDRAW_ZERO_KEYS) {
      const spec = GLOBAL_REF_SCRIPT_SPECS.find((s) => s.key === key)!;
      const val = this.blueprint.validators.get(spec.validatorId);
      if (!val) throw new Error(`Blueprint missing withdraw-zero validator: ${spec.validatorId}`);
      if (!registeredSet.has(val.hash.toLowerCase())) {
        pendingWithdrawScripts.push({ key, scriptHash: val.hash });
        pendingActions.push(`register:${key}`);
      }
    }

    const totalCertDepositLovelace =
      BigInt(pendingWithdrawScripts.length) * this.keyDepositLovelace;
    const factoryDeployed = this.manifest.factory !== undefined;
    if (!factoryDeployed) {
      pendingActions.push("bootstrap:factory");
    }

    return {
      network: this.network,
      networkId: this.networkId,
      blueprintHash: this.blueprintHash,
      payerAvailableLovelace,
      refScripts,
      pendingRefScriptCount,
      totalPendingRefScriptMinLovelace,
      pendingWithdrawScripts,
      keyDepositLovelace: this.keyDepositLovelace,
      totalCertDepositLovelace,
      factoryDeployed,
      pendingActions,
    };
  }

  // --------------------------------------------------------------------------
  // Publish All 14 Global Unparameterized Reference Scripts
  // --------------------------------------------------------------------------

  async publishGlobalRefScripts(): Promise<PublishRefScriptsResult> {
    const pparams = await this.adapter.getProtocolParameters();
    const coinsPerUtxoByte =
      pparams.coinsPerUtxoByte > 0n ? pparams.coinsPerUtxoByte : this.coinsPerUtxoByte;

    const published: {
      readonly key: GlobalRefScriptKey;
      readonly record: GlobalRefScriptRecord;
      readonly txHash: Hash32;
    }[] = [];
    const skipped: GlobalRefScriptKey[] = [];

    const holderCountedAsUser = this.isAddressCountedAsPayerUser(this.holderAddress);

    for (const spec of GLOBAL_REF_SCRIPT_SPECS) {
      const val = this.blueprint.validators.get(spec.validatorId);
      if (!val) {
        throw new Error(`Blueprint missing required global validator: ${spec.validatorId}`);
      }

      // Idempotent resume check: skip if recorded AND live on-chain with matching hash
      const existing = this.manifest.globalRefScripts[spec.key];
      if (existing && existing.scriptHash.toLowerCase() === val.hash.toLowerCase()) {
        const ref: OutputReference = {
          transactionId: existing.txHash,
          outputIndex: existing.outputIndex,
        };
        const liveMap = await resolveUtxosByOutRef(this.adapter, [
          { ref, address: this.holderAddress },
        ]);
        const liveUtxo = liveMap.get(outRefKey(ref));
        if (liveUtxo?.referenceScriptHash?.toLowerCase() === val.hash.toLowerCase()) {
          skipped.push(spec.key);
          continue;
        }
      }

      const minLovelace = computeReferenceScriptMinLovelace({
        address: this.holderAddress,
        scriptCborHex: val.compiledCodeHex,
        coinsPerUtxoByte,
        networkId: this.networkId,
      });

      const estimatedFeeLovelace =
        BigInt(pparams.minFeeA) * BigInt(val.sizeBytes + 500) +
        BigInt(pparams.minFeeB) +
        100_000n;
      const payerUtxos = await this.adapter.getUtxosAt(this.payerAddress);
      const fundingInputs = selectCleanAdaInputs(
        payerUtxos,
        minLovelace + estimatedFeeLovelace + DEFAULT_CHANGE_BUFFER_LOVELACE,
      );

      const plan = buildPublishReferenceScriptTx({
        scriptHash: val.hash,
        scriptCborHex: val.compiledCodeHex,
        holderAddress: this.holderAddress,
        fundingInputs,
        changeAddress: this.payerAddress,
        omitChangeOutput: this.adapter.name === "blaze-cardano",
        minFeeA: BigInt(pparams.minFeeA),
        minFeeB: BigInt(pparams.minFeeB),
        coinsPerUtxoByte,
        networkId: this.networkId,
      });

      const verifyCtx: WalletVerificationContext = {
        userCredentials: [this.payerAddress.paymentCredential],
        allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
        expectedMint: {},
        allowedSigners: [],
        allowReferenceScriptsOnOutputs: true,
        expectedReferenceScriptHashes: [val.hash],
        networkId: this.networkId,
        maxFeeLovelace: 5_000_000n,
      };

      let verifiedRefOutIndex = -1;
      let verifiedRefLovelace = 0n;
      const label = `PublishReferenceScript(${spec.key})`;

      const res = await this.executeVerifiedPlan(plan, verifyCtx, (approval, evaluated) => {
        assertZeroUnexpectedNativeOutflow(label, approval);

        const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
          strictCanonical: false,
        });
        const matchingIndices: number[] = [];
        for (let i = 0; i < decoded.body.outputs.length; i++) {
          if (decoded.body.outputs[i]!.referenceScriptHash?.toLowerCase() === val.hash.toLowerCase()) {
            matchingIndices.push(i);
          }
        }
        if (matchingIndices.length !== 1) {
          throw new Error(
            `${label}: expected exactly 1 output carrying script hash ${val.hash}, found ${matchingIndices.length}`,
          );
        }
        const refOutIndex = matchingIndices[0]!;
        const refOutput = decoded.body.outputs[refOutIndex]!;
        if (!addressesEqualIgnoreCase(refOutput.address, this.holderAddress)) {
          throw new Error(
            `${label}: reference script output[${refOutIndex}] address does not match configured holderAddress`,
          );
        }
        const maxRefLovelace = minLovelace + MAX_REF_SCRIPT_OVERAGE_LOVELACE;
        if (refOutput.value.lovelace < minLovelace || refOutput.value.lovelace > maxRefLovelace) {
          throw new Error(
            `${label}: output lovelace ${refOutput.value.lovelace} outside allowed range [${minLovelace}, ${maxRefLovelace}]`,
          );
        }

        const expectedNetDelta = holderCountedAsUser
          ? -approval.feeLovelace
          : -(refOutput.value.lovelace + approval.feeLovelace);
        const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
        if (actualNetDelta !== expectedNetDelta) {
          throw new Error(
            `${label}: expected exact payer net lovelace delta ${expectedNetDelta}, got ${actualNetDelta}`,
          );
        }
        const expectedNonUserOutputLovelace = holderCountedAsUser ? 0n : refOutput.value.lovelace;
        const totalNonUserOutputLovelace = decoded.body.outputs.reduce(
          (sum, out) =>
            this.isAddressCountedAsPayerUser(out.address) ? sum : sum + out.value.lovelace,
          0n,
        );
        if (totalNonUserOutputLovelace !== expectedNonUserOutputLovelace) {
          throw new Error(
            `${label}: total non-user output lovelace ${totalNonUserOutputLovelace} != expected ${expectedNonUserOutputLovelace}`,
          );
        }

        verifiedRefOutIndex = refOutIndex;
        verifiedRefLovelace = refOutput.value.lovelace;
      });

      const record: GlobalRefScriptRecord = {
        scriptHash: val.hash.toLowerCase(),
        txHash: res.txHash,
        outputIndex: verifiedRefOutIndex,
        sizeBytes: val.sizeBytes,
        lovelace: verifiedRefLovelace.toString(),
      };

      this.manifest = parseManifest({
        ...this.manifest,
        blueprintHash: this.blueprintHash,
        compilerVersion: this.compilerVersion,
        globalRefScripts: {
          ...this.manifest.globalRefScripts,
          [spec.key]: record,
        },
      });
      this.checkpoint();
      published.push({ key: spec.key, record, txHash: res.txHash });
    }

    return { published, skipped, manifest: this.manifest };
  }

  // --------------------------------------------------------------------------
  // Register All 11 Global Withdraw-Zero Stake Credentials
  // --------------------------------------------------------------------------

  async registerGlobalWithdrawScripts(): Promise<RegisterWithdrawScriptsResult> {
    const manifestByKey = new Map<string, RegisteredWithdrawScriptRecord>();
    for (const r of this.manifest.registeredWithdrawScripts) {
      manifestByKey.set(r.scriptName, r);
    }

    const pending: { readonly key: GlobalWithdrawZeroKey; readonly hash: Hash28 }[] = [];
    const skipped: GlobalWithdrawZeroKey[] = [];
    const backfilled: RegisteredWithdrawScriptRecord[] = [];

    for (const key of GLOBAL_WITHDRAW_ZERO_KEYS) {
      const spec = GLOBAL_REF_SCRIPT_SPECS.find((s) => s.key === key)!;
      const val = this.blueprint.validators.get(spec.validatorId);
      if (!val) {
        throw new Error(`Blueprint missing withdraw-zero validator: ${spec.validatorId}`);
      }
      const hashLower = val.hash.toLowerCase();
      const existingRec = manifestByKey.get(key);
      const inManifestWithMatchingHash =
        existingRec !== undefined && existingRec.scriptHash.toLowerCase() === hashLower;

      if (this.checkStakeRegistered) {
        // Always verify on-chain registration when a stake-registration checker is configured
        const isRegisteredOnChain = await this.checkStakeRegistered(hashLower);
        if (isRegisteredOnChain) {
          if (!inManifestWithMatchingHash) {
            backfilled.push({
              scriptName: key,
              scriptHash: hashLower,
              txHash: null,
            });
          }
          skipped.push(key);
          continue;
        }
        pending.push({ key, hash: hashLower });
        continue;
      }

      if (inManifestWithMatchingHash) {
        skipped.push(key);
        continue;
      }
      pending.push({ key, hash: hashLower });
    }

    if (backfilled.length > 0) {
      this.manifest = parseManifest({
        ...this.manifest,
        registeredWithdrawScripts: upsertRegisteredWithdrawScripts(
          this.manifest.registeredWithdrawScripts,
          backfilled,
        ),
      });
      this.checkpoint();
    }

    if (pending.length === 0) {
      return { registered: [], skipped, txHash: null, manifest: this.manifest };
    }

    const pparams = await this.adapter.getProtocolParameters();
    const coinsPerUtxoByte =
      pparams.coinsPerUtxoByte > 0n ? pparams.coinsPerUtxoByte : this.coinsPerUtxoByte;
    const totalDeposit = BigInt(pending.length) * this.keyDepositLovelace;
    const estimatedFeeLovelace =
      BigInt(pparams.minFeeA) * BigInt(pending.length * 40 + 500) +
      BigInt(pparams.minFeeB) +
      100_000n;

    const payerUtxos = await this.adapter.getUtxosAt(this.payerAddress);
    const fundingInputs = selectCleanAdaInputs(
      payerUtxos,
      totalDeposit + estimatedFeeLovelace + DEFAULT_CHANGE_BUFFER_LOVELACE,
    );

    const plan = buildRegisterWithdrawScriptsTx({
      scriptHashes: pending.map((p) => p.hash),
      fundingInputs,
      changeAddress: this.payerAddress,
      keyDepositLovelace: this.keyDepositLovelace,
      omitChangeOutput: this.adapter.name === "blaze-cardano",
      minFeeA: BigInt(pparams.minFeeA),
      minFeeB: BigInt(pparams.minFeeB),
      coinsPerUtxoByte,
      networkId: this.networkId,
    });

    const allowedCertificates: PlannedCertificate[] = pending.map((p) => ({
      kind: "RegisterCredential",
      credential: { type: "Script", hash: p.hash },
    }));

    const verifyCtx: WalletVerificationContext = {
      userCredentials: [this.payerAddress.paymentCredential],
      allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
      expectedMint: {},
      allowedSigners: [],
      allowedCertificates,
      networkId: this.networkId,
      maxFeeLovelace: 5_000_000n,
    };

    const res = await this.executeVerifiedPlan(plan, verifyCtx, (approval) => {
      assertZeroUnexpectedNativeOutflow("RegisterWithdrawScripts", approval);

      // Exact pre-sign economic assertion: user net lovelace delta == -(N * keyDeposit + fee)
      const expectedNetDelta = -(totalDeposit + approval.feeLovelace);
      const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
      if (actualNetDelta !== expectedNetDelta) {
        throw new Error(
          `RegisterWithdrawScripts: expected exact payer net lovelace delta ${expectedNetDelta}, got ${actualNetDelta}`,
        );
      }
    });

    const newlyRegistered: RegisteredWithdrawScriptRecord[] = pending.map((p) => ({
      scriptName: p.key,
      scriptHash: p.hash,
      txHash: res.txHash,
    }));

    this.manifest = parseManifest({
      ...this.manifest,
      registeredWithdrawScripts: upsertRegisteredWithdrawScripts(
        this.manifest.registeredWithdrawScripts,
        newlyRegistered,
      ),
    });
    this.checkpoint();

    return {
      registered: pending.map((p) => p.key),
      skipped,
      txHash: res.txHash,
      manifest: this.manifest,
    };
  }

  // --------------------------------------------------------------------------
  // Bootstrap Factory Registry (`factory_mint` + `registry_guard`)
  // --------------------------------------------------------------------------

  async bootstrapFactory(opts: BootstrapFactoryOptions = {}): Promise<BootstrapFactoryResult> {
    const registryGuardHash = requireValidatorHash(this.blueprint, "factory.registry_guard");

    // Idempotent check: skip if manifest.factory matches current registryGuardHash AND registry beacon is live
    if (
      this.manifest.factory &&
      this.manifest.factory.registryGuardHash.toLowerCase() === registryGuardHash.toLowerCase()
    ) {
      const existing = this.manifest.factory;
      const regAddr: Address = {
        paymentCredential: { type: "Script", hash: existing.registryGuardHash },
        stakeCredential: null,
      };
      const regKey = assetKey(existing.factoryPolicy, TOKEN_REGISTRY_HEX).toLowerCase();
      const hasRegistryBeacon = (u: Utxo | undefined): boolean =>
        u !== undefined &&
        Object.entries(u.value.assets).some(([k, q]) => k.toLowerCase() === regKey && q === 1n);

      const liveMap = await resolveUtxosByOutRef(this.adapter, [
        { ref: existing.registryOutRef, address: regAddr },
      ]);
      const liveUtxo = liveMap.get(outRefKey(existing.registryOutRef));
      let activeRegistryOutRef: OutputReference | null = hasRegistryBeacon(liveUtxo)
        ? existing.registryOutRef
        : null;
      let registryOutRefMoved = false;

      if (activeRegistryOutRef === null) {
        // Registry UTxO may have been updated (moved to a newer outRef); scan registryGuard address before bootstrapping a duplicate!
        const liveAtGuard = await this.adapter.getUtxosAt(regAddr);
        const movedUtxo = liveAtGuard.find((u) => hasRegistryBeacon(u));
        if (movedUtxo) {
          activeRegistryOutRef = movedUtxo.ref;
          registryOutRefMoved = true;
        }
      }

      if (activeRegistryOutRef !== null) {
        let factoryMintRef = existing.factoryMintRef;
        let publishedMintRef = false;
        if (opts.publishFactoryMintRef && factoryMintRef) {
          const fmrRef: OutputReference = {
            transactionId: factoryMintRef.txHash,
            outputIndex: factoryMintRef.outputIndex,
          };
          const fmrLiveMap = await resolveUtxosByOutRef(this.adapter, [
            { ref: fmrRef, address: this.holderAddress },
          ]);
          const fmrUtxo = fmrLiveMap.get(outRefKey(fmrRef));
          if (
            !fmrUtxo ||
            fmrUtxo.referenceScriptHash?.toLowerCase() !== existing.factoryPolicy.toLowerCase()
          ) {
            factoryMintRef = undefined;
          }
        }
        if (opts.publishFactoryMintRef && !factoryMintRef) {
          const factoryScript = applyFactoryMint(
            this.blueprint,
            existing.seedOutRef,
            existing.registryGuardHash,
          );
          if (factoryScript.hash.toLowerCase() !== existing.factoryPolicy.toLowerCase()) {
            throw new Error(
              `BootstrapFactory: blueprint factory_mint(seed, registryGuard) hash ${factoryScript.hash} does not match manifest factoryPolicy ${existing.factoryPolicy}`,
            );
          }
          const pubFactoryMint = await this.publishAndRegisterScript({
            label: `factory_mint(${existing.factoryPolicy.slice(0, 12)})`,
            compiledCodeHex: factoryScript.compiledCodeHex,
            expectedScriptHash: existing.factoryPolicy,
          });
          factoryMintRef = pubFactoryMint.refScript;
          publishedMintRef = true;
        }
        if (registryOutRefMoved || publishedMintRef) {
          this.manifest = parseManifest({
            ...this.manifest,
            factory: {
              ...existing,
              registryOutRef: activeRegistryOutRef,
              ...(factoryMintRef ? { factoryMintRef } : {}),
            },
          });
          this.checkpoint();
        }
        return {
          skipped: !publishedMintRef,
          txHash: existing.initTxHash,
          factoryPolicy: existing.factoryPolicy,
          registryOutRef: activeRegistryOutRef,
          ...(factoryMintRef ? { factoryMintRef } : {}),
          manifest: this.manifest,
        };
      }
    }

    const pparams = await this.adapter.getProtocolParameters();
    const coinsPerUtxoByte =
      pparams.coinsPerUtxoByte > 0n ? pparams.coinsPerUtxoByte : this.coinsPerUtxoByte;

    const baseModules = moduleSetFromBlueprint(this.blueprint, {
      ...(opts.enableManaged !== undefined ? { enableManaged: opts.enableManaged } : {}),
      ...(opts.enableEpoch !== undefined ? { enableEpoch: opts.enableEpoch } : {}),
    });
    const defaultModules: ModuleSet = {
      ...baseModules,
      ...(opts.moduleOverrides ?? {}),
    };
    const templateVersion =
      opts.templateVersion ?? opts.approvedTemplates?.[0]?.templateVersion ?? 1n;
    const admin: RoleAuth = opts.admin ?? { kind: "Key", vkh: this.payerKeyHash };
    const deployer: RoleAuth | null =
      opts.deployer !== undefined ? opts.deployer : { kind: "Key", vkh: this.payerKeyHash };
    const metadataUri = opts.metadataUri ?? "";
    const approvedTemplates: readonly ApprovedTemplate[] = opts.approvedTemplates ?? [
      { templateVersion, modules: defaultModules, active: true },
    ];
    let manifestModuleSet: ModuleSet = defaultModules;
    if (opts.approvedTemplates !== undefined && opts.approvedTemplates.length > 0) {
      const matchedTemplate = opts.approvedTemplates.find(
        (t) => t.templateVersion === templateVersion,
      );
      if (!matchedTemplate) {
        throw new Error(
          `BootstrapFactory: approvedTemplates does not contain templateVersion ${templateVersion.toString()}`,
        );
      }
      manifestModuleSet = matchedTemplate.modules;
    }

    // Compute exact Conway min-UTxO for the REGISTRY output (factoryPolicy is always 28 bytes).
    const probeSeedUtxo: Utxo = opts.seedUtxo ?? {
      ref: { transactionId: "00".repeat(32), outputIndex: 0 },
      address: this.payerAddress,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const probeRegPlan = buildInitRegistryTx({
      factoryPolicy: "00".repeat(28),
      factorySeedUtxo: probeSeedUtxo,
      registryGuardHash,
      admin,
      deployer,
      approvedTemplates,
      metadataUri,
      registryLovelace: 3_000_000n,
      globalRefs: toGlobalReferenceScripts(this.manifest),
    });
    const probeRegOut = probeRegPlan.outputs[0]!;
    const exactRegistryMinAda = computeOutputMinLovelace({
      address: probeRegOut.address,
      assets: probeRegOut.value.assets,
      datum: probeRegOut.datum,
      coinsPerUtxoByte,
      networkId: this.networkId,
    });
    if (opts.registryLovelace !== undefined && opts.registryLovelace < exactRegistryMinAda) {
      throw new Error(
        `BootstrapFactory: registryLovelace (${opts.registryLovelace}) is below Conway minimum UTxO requirement (${exactRegistryMinAda} lovelace at coinsPerUtxoByte=${coinsPerUtxoByte})`,
      );
    }
    const registryLovelace =
      opts.registryLovelace ??
      (exactRegistryMinAda > 3_000_000n ? exactRegistryMinAda : 3_000_000n);

    const payerMinChangeAda = computeOutputMinLovelace({
      address: this.payerAddress,
      coinsPerUtxoByte,
      networkId: this.networkId,
    });
    const changeBuffer =
      payerMinChangeAda > DEFAULT_CHANGE_BUFFER_LOVELACE
        ? payerMinChangeAda
        : DEFAULT_CHANGE_BUFFER_LOVELACE;
    const payerUtxos = await this.adapter.getUtxosAt(this.payerAddress);
    const { seedUtxo, extraFundingInputs, collateralUtxo } = pickSeedAndCollateral(
      payerUtxos,
      registryLovelace + DEFAULT_ESTIMATED_FEE_LOVELACE + changeBuffer,
      opts.seedUtxo,
      this.payerAddress,
    );

    const factoryScript = applyFactoryMint(this.blueprint, seedUtxo.ref, registryGuardHash);
    const factoryPolicy = factoryScript.hash;

    const basePlan = buildInitRegistryTx({
      factoryPolicy,
      factorySeedUtxo: seedUtxo,
      registryGuardHash,
      admin,
      deployer,
      approvedTemplates,
      metadataUri,
      registryLovelace,
      globalRefs: toGlobalReferenceScripts(this.manifest),
    });

    const collateralPercentage = pparams.collateralPercentage ?? 150;
    const plan = this.attachChangeAndCollateral(
      {
        ...basePlan,
        providedScripts: [factoryScript.compiledCodeHex],
      },
      seedUtxo,
      collateralUtxo,
      0n,
      extraFundingInputs,
      coinsPerUtxoByte,
      collateralPercentage,
      payerUtxos,
    );

    const regBeaconKey = assetKey(factoryPolicy, TOKEN_REGISTRY_HEX);
    const registryGuardAddr: Address = {
      paymentCredential: { type: "Script", hash: registryGuardHash },
      stakeCredential: null,
    };

    const verifyCtx: WalletVerificationContext = {
      userCredentials: [this.payerAddress.paymentCredential],
      allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
      expectedMint: { [regBeaconKey]: 1n },
      allowedSigners: [],
      networkId: this.networkId,
      maxFeeLovelace: 5_000_000n,
      collateralPercentage,
    };

    let verifiedRegistryOutIndex = 0;
    const res = await this.executeVerifiedPlan(plan, verifyCtx, (approval, evaluated) => {
      assertZeroUnexpectedNativeOutflow("BootstrapFactory", approval);

      const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
        strictCanonical: false,
      });
      const regIdx = decoded.body.outputs.findIndex(
        (o) =>
          addressesEqualIgnoreCase(o.address, registryGuardAddr) &&
          outputAssetQty(o, regBeaconKey) === 1n,
      );
      if (regIdx < 0) {
        throw new Error(
          `BootstrapFactory: decoded tx missing registry output at ${registryGuardHash} holding ${regBeaconKey} == 1`,
        );
      }
      const regOut = decoded.body.outputs[regIdx]!;
      if (regOut.value.lovelace !== registryLovelace) {
        throw new Error(
          `BootstrapFactory: registry output[${regIdx}] lovelace ${regOut.value.lovelace} != expected ${registryLovelace}`,
        );
      }
      if (regOut.referenceScriptHash !== null) {
        throw new Error(
          `BootstrapFactory: registry output[${regIdx}] must not attach a reference script`,
        );
      }
      if (regOut.inlineDatum === null) {
        throw new Error(
          `BootstrapFactory: registry output[${regIdx}] missing inline RegistryDatum`,
        );
      }

      const expectedFloor = -(registryLovelace + approval.feeLovelace);
      const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
      if (actualNetDelta < expectedFloor) {
        throw new Error(
          `BootstrapFactory: payer net lovelace delta ${actualNetDelta} below floor ${expectedFloor}`,
        );
      }
      verifiedRegistryOutIndex = regIdx;
    });
    const registryOutRef: OutputReference = {
      transactionId: res.txHash,
      outputIndex: verifiedRegistryOutIndex,
    };

    const factoryRecord = {
      factoryPolicy,
      registryGuardHash,
      seedOutRef: seedUtxo.ref,
      initTxHash: res.txHash,
      registryOutRef,
      templateVersion: Number(templateVersion),
      moduleSet: manifestModuleSet,
      metadataUri,
    };
    this.manifest = parseManifest({
      ...this.manifest,
      factory: factoryRecord,
    });
    this.checkpoint();

    let factoryMintRef: GlobalRefScriptRecord | undefined;
    if (opts.publishFactoryMintRef) {
      const spentInBootstrap = new Set<string>([outRefKey(seedUtxo.ref)]);
      for (const u of res.evaluated.sortedInputs) {
        spentInBootstrap.add(outRefKey(u.ref));
      }
      const pubFactoryMint = await this.publishAndRegisterScript({
        label: `factory_mint(${factoryPolicy.slice(0, 12)})`,
        compiledCodeHex: factoryScript.compiledCodeHex,
        expectedScriptHash: factoryPolicy,
        excludeOutRefs: spentInBootstrap,
      });
      factoryMintRef = pubFactoryMint.refScript;
      this.manifest = parseManifest({
        ...this.manifest,
        factory: {
          ...factoryRecord,
          factoryMintRef,
        },
      });
      this.checkpoint();
    }

    return {
      skipped: false,
      txHash: res.txHash,
      factoryPolicy,
      registryOutRef,
      ...(factoryMintRef ? { factoryMintRef } : {}),
      manifest: this.manifest,
    };
  }

  // --------------------------------------------------------------------------
  // Reusable Custom Plutus V3 Script Publisher & Withdraw-Zero Registrar
  // --------------------------------------------------------------------------

  async publishAndRegisterScript(
    opts: PublishAndRegisterScriptOptions,
  ): Promise<PublishAndRegisterScriptResult> {
    const compiledCodeHex = opts.compiledCodeHex.toLowerCase();
    const scriptBytes = hexToBytes(compiledCodeHex);
    if (scriptBytes.length === 0) {
      throw new Error(`PublishAndRegisterScript(${opts.label}): compiledCodeHex must be non-empty`);
    }
    const scriptHash = blake2b224Hex(
      concatBytes([new Uint8Array([3]), scriptBytes]),
    ).toLowerCase();
    if (
      opts.expectedScriptHash !== undefined &&
      scriptHash !== opts.expectedScriptHash.toLowerCase()
    ) {
      throw new Error(
        `PublishAndRegisterScript(${opts.label}): computed Plutus V3 hash ${scriptHash} does not match expectedScriptHash ${opts.expectedScriptHash.toLowerCase()}`,
      );
    }

    const pparams = await this.adapter.getProtocolParameters();
    const coinsPerUtxoByte =
      pparams.coinsPerUtxoByte > 0n ? pparams.coinsPerUtxoByte : this.coinsPerUtxoByte;
    const minLovelace = computeReferenceScriptMinLovelace({
      address: this.holderAddress,
      scriptCborHex: compiledCodeHex,
      coinsPerUtxoByte,
      networkId: this.networkId,
    });
    const estimatedFeeLovelace =
      BigInt(pparams.minFeeA) * BigInt(scriptBytes.length + 500) +
      BigInt(pparams.minFeeB) +
      100_000n;

    const payerUtxos = await this.adapter.getUtxosAt(this.payerAddress);
    const fundingInputs = selectCleanAdaInputs(
      payerUtxos,
      minLovelace + estimatedFeeLovelace + DEFAULT_CHANGE_BUFFER_LOVELACE,
      opts.excludeOutRefs,
    );

    const pubPlan = buildPublishReferenceScriptTx({
      scriptHash,
      scriptCborHex: compiledCodeHex,
      holderAddress: this.holderAddress,
      fundingInputs,
      changeAddress: this.payerAddress,
      omitChangeOutput: this.adapter.name === "blaze-cardano",
      minFeeA: BigInt(pparams.minFeeA),
      minFeeB: BigInt(pparams.minFeeB),
      coinsPerUtxoByte,
      networkId: this.networkId,
    });

    const holderCountedAsUser = this.isAddressCountedAsPayerUser(this.holderAddress);
    const label = `PublishReferenceScript(${opts.label})`;
    let verifiedRefOutIndex = -1;
    let verifiedRefLovelace = 0n;

    const pubRes = await this.executeVerifiedPlan(
      pubPlan,
      {
        userCredentials: [this.payerAddress.paymentCredential],
        allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
        expectedMint: {},
        allowedSigners: [],
        allowReferenceScriptsOnOutputs: true,
        expectedReferenceScriptHashes: [scriptHash],
        networkId: this.networkId,
        maxFeeLovelace: 5_000_000n,
      },
      (approval, evaluated) => {
        assertZeroUnexpectedNativeOutflow(label, approval);

        const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
          strictCanonical: false,
        });
        const matchingIndices: number[] = [];
        for (let i = 0; i < decoded.body.outputs.length; i++) {
          if (decoded.body.outputs[i]!.referenceScriptHash?.toLowerCase() === scriptHash) {
            matchingIndices.push(i);
          }
        }
        if (matchingIndices.length !== 1) {
          throw new Error(
            `${label}: expected exactly 1 output carrying script hash ${scriptHash}, found ${matchingIndices.length}`,
          );
        }
        const refOutIndex = matchingIndices[0]!;
        const refOutput = decoded.body.outputs[refOutIndex]!;
        if (!addressesEqualIgnoreCase(refOutput.address, this.holderAddress)) {
          throw new Error(
            `${label}: reference script output[${refOutIndex}] address does not match configured holderAddress`,
          );
        }
        const maxRefLovelace = minLovelace + MAX_REF_SCRIPT_OVERAGE_LOVELACE;
        if (refOutput.value.lovelace < minLovelace || refOutput.value.lovelace > maxRefLovelace) {
          throw new Error(
            `${label}: output lovelace ${refOutput.value.lovelace} outside allowed range [${minLovelace}, ${maxRefLovelace}]`,
          );
        }

        const expectedNetDelta = holderCountedAsUser
          ? -approval.feeLovelace
          : -(refOutput.value.lovelace + approval.feeLovelace);
        const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
        if (actualNetDelta !== expectedNetDelta) {
          throw new Error(
            `${label}: expected exact payer net lovelace delta ${expectedNetDelta}, got ${actualNetDelta}`,
          );
        }
        const expectedNonUserOutputLovelace = holderCountedAsUser ? 0n : refOutput.value.lovelace;
        const totalNonUserOutputLovelace = decoded.body.outputs.reduce(
          (sum, out) =>
            this.isAddressCountedAsPayerUser(out.address) ? sum : sum + out.value.lovelace,
          0n,
        );
        if (totalNonUserOutputLovelace !== expectedNonUserOutputLovelace) {
          throw new Error(
            `${label}: total non-user output lovelace ${totalNonUserOutputLovelace} != expected ${expectedNonUserOutputLovelace}`,
          );
        }

        verifiedRefOutIndex = refOutIndex;
        verifiedRefLovelace = refOutput.value.lovelace;
      },
    );

    const refScript: GlobalRefScriptRecord = {
      scriptHash,
      txHash: pubRes.txHash,
      outputIndex: verifiedRefOutIndex,
      sizeBytes: scriptBytes.length,
      lovelace: verifiedRefLovelace.toString(),
    };

    let registerTxHash: Hash32 | undefined;
    if (opts.registerWithdraw) {
      const alreadyRegistered = this.checkStakeRegistered
        ? await this.checkStakeRegistered(scriptHash)
        : false;
      if (!alreadyRegistered) {
        const regEstimatedFee =
          BigInt(pparams.minFeeA) * 540n + BigInt(pparams.minFeeB) + 100_000n;
        const freshUtxos = await this.adapter.getUtxosAt(this.payerAddress);
        const regExclude = new Set<string>(opts.excludeOutRefs ?? []);
        for (const u of fundingInputs) {
          regExclude.add(outRefKey(u.ref));
        }
        for (const u of pubRes.evaluated.sortedInputs) {
          regExclude.add(outRefKey(u.ref));
        }
        const regFundingInputs = selectCleanAdaInputs(
          freshUtxos,
          this.keyDepositLovelace + regEstimatedFee + DEFAULT_CHANGE_BUFFER_LOVELACE,
          regExclude,
        );
        const regPlan = buildRegisterWithdrawScriptsTx({
          scriptHashes: [scriptHash],
          fundingInputs: regFundingInputs,
          changeAddress: this.payerAddress,
          keyDepositLovelace: this.keyDepositLovelace,
          omitChangeOutput: this.adapter.name === "blaze-cardano",
          minFeeA: BigInt(pparams.minFeeA),
          minFeeB: BigInt(pparams.minFeeB),
          coinsPerUtxoByte,
          networkId: this.networkId,
        });
        const regLabel = `RegisterWithdrawScript(${opts.label})`;
        const regRes = await this.executeVerifiedPlan(
          regPlan,
          {
            userCredentials: [this.payerAddress.paymentCredential],
            allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
            expectedMint: {},
            allowedSigners: [],
            allowedCertificates: [
              {
                kind: "RegisterCredential",
                credential: { type: "Script", hash: scriptHash },
              },
            ],
            networkId: this.networkId,
            maxFeeLovelace: 5_000_000n,
          },
          (approval) => {
            assertZeroUnexpectedNativeOutflow(regLabel, approval);
            const expectedNetDelta = -(this.keyDepositLovelace + approval.feeLovelace);
            const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
            if (actualNetDelta !== expectedNetDelta) {
              throw new Error(
                `${regLabel}: expected exact payer net lovelace delta ${expectedNetDelta}, got ${actualNetDelta}`,
              );
            }
          },
        );
        registerTxHash = regRes.txHash;
      }
    }

    return {
      scriptHash,
      refScript,
      ...(registerTxHash !== undefined ? { registerTxHash } : {}),
    };
  }

  // --------------------------------------------------------------------------
  // Deploy CIP-68 or CIP-113 Vault (Standalone or Factory-Registered)
  // --------------------------------------------------------------------------

  async deployVault(opts: DeployVaultOptions): Promise<DeployVaultResult> {
    const globalRefs: GlobalReferenceScripts = {
      ...toGlobalReferenceScripts(this.manifest),
      ...(opts.extraGlobalRefs ?? {}),
    };
    const enableEpoch = opts.enableEpoch ?? false;
    const vaultKind = opts.vaultKind ?? "hybrid";
    if (enableEpoch && vaultKind === "sync") {
      throw new Error('deployVault: enableEpoch=true requires vaultKind "async" or "hybrid"');
    }
    if (opts.managed !== undefined) {
      if (
        opts.managed.initialDeployedValue !== undefined &&
        opts.managed.initialDeployedValue !== 0n
      ) {
        throw new Error(
          `deployVault: genesis ManagedVault requires initialDeployedValue === 0n (got ${opts.managed.initialDeployedValue})`,
        );
      }
      if (
        opts.managed.initialLiabilities !== undefined &&
        opts.managed.initialLiabilities !== 0n
      ) {
        throw new Error(
          `deployVault: genesis ManagedVault requires initialLiabilities === 0n (got ${opts.managed.initialLiabilities})`,
        );
      }
    }
    const baseModules = moduleSetFromBlueprint(this.blueprint, {
      ...(opts.managed ? { enableManaged: true } : {}),
      ...(enableEpoch ? { enableEpoch: true } : {}),
    });
    const modules: ModuleSet =
      opts.managed && this.manifest.globalRefScripts.managedLogic
        ? {
            ...baseModules,
            managedLogic: this.manifest.globalRefScripts.managedLogic.scriptHash,
          }
        : baseModules;
    const underlying: Asset = opts.underlying ?? opts.underlyingAsset ?? { kind: "Ada" };
    const shareLabel = opts.shareLabel ?? (underlying.kind === "Ada" ? "svADA" : "svTOKEN");
    const networkDomain =
      opts.networkDomain ??
      (opts.networkMagic !== undefined ? computeNetworkDomain(opts.networkMagic) : undefined) ??
      this.networkDomain ??
      defaultNetworkDomain(this.network, this.networkMagic);

    const factoryRegistered = opts.factoryRegistered ?? false;
    if (factoryRegistered && !this.manifest.factory) {
      throw new Error(
        "deployVault: factoryRegistered=true requires manifest.factory (run bootstrapFactory first)",
      );
    }
    if (opts.shareMode === "Cip113Programmable" && !opts.cip113Shares) {
      throw new Error(
        "deployVault: shareMode='Cip113Programmable' requires cip113Shares (sharePolicy, protocol, transferValidator)",
      );
    }

    const factoryPolicy = factoryRegistered ? this.manifest.factory!.factoryPolicy : null;
    const templateVersion =
      opts.templateVersion ??
      (this.manifest.factory ? BigInt(this.manifest.factory.templateVersion) : 1n);

    const pparams = await this.adapter.getProtocolParameters();
    const coinsPerUtxoByte =
      pparams.coinsPerUtxoByte > 0n ? pparams.coinsPerUtxoByte : this.coinsPerUtxoByte;

    const admin: RoleAuth | null =
      opts.governance?.admin !== undefined
        ? opts.governance.admin
        : opts.admin !== undefined
          ? opts.admin
          : { kind: "Key", vkh: this.payerKeyHash };
    const manager: RoleAuth | null =
      opts.governance?.manager !== undefined
        ? opts.governance.manager
        : opts.managed
          ? (admin ?? { kind: "Key", vkh: this.payerKeyHash })
          : null;
    if (opts.managed && manager === null) {
      throw new Error("deployVault: ManagedVault requires a non-null governance.manager");
    }
    const feeRecipient: Address =
      opts.fees?.feeRecipient ??
      opts.feeRecipient ??
      (opts.shareMode === "Cip113Programmable" && opts.cip113Shares
        ? {
            paymentCredential: {
              type: "Script",
              hash: opts.cip113Shares.protocol.programmableLogicBase,
            },
            stakeCredential: {
              type: "Inline",
              credential: { type: "VerificationKey", hash: this.payerKeyHash },
            },
          }
        : this.payerAddress);
    const entryBps = opts.fees?.entryBps ?? opts.entryBps ?? 0n;
    const exitBps = opts.fees?.exitBps ?? opts.exitBps ?? 0n;
    const managementBps = opts.fees?.managementBps ?? opts.managementBps ?? 0n;
    const performanceBps = opts.fees?.performanceBps ?? opts.performanceBps ?? 0n;
    const allowlistedSettlers: readonly RoleAuth[] | undefined =
      opts.allowlistedSettlers ??
      opts.settlers ??
      (enableEpoch ? [{ kind: "Key", vkh: this.payerKeyHash }] : undefined);
    const timelockDelayMs = opts.governance?.timelockDelayMs ?? opts.timelockDelayMs;
    const activeTimeFees = managementBps > 0n || performanceBps > 0n;
    const effectiveTxLower =
      opts.txLower !== undefined
        ? opts.txLower
        : activeTimeFees
          ? opts.txUpper !== undefined
            ? opts.txUpper > 60_000n
              ? opts.txUpper - 60_000n
              : 0n
            : BigInt(Date.now()) > 30_000n
              ? BigInt(Date.now()) - 30_000n
              : 0n
          : undefined;

    const buildPresetAndMetadata = (
      targetVaultId: Hash28,
      targetIssuanceHash: Hash28 | undefined,
    ): {
      readonly preset: {
        readonly terms: VaultTerms;
        readonly modules: ModuleSet;
        readonly governance: GovernanceConfig;
      };
      readonly cip68Metadata: Cip68VaultMetadata | undefined;
    } => {
      const basePresetParams = {
        networkDomain,
        underlying,
        underlyingCip113: opts.underlyingCip113 ?? null,
        shareLabel,
        ...(opts.shareMode === "Cip113Programmable" && opts.cip113Shares && targetIssuanceHash
          ? {
              cip113Shares: {
                sharePolicy: opts.cip113Shares.sharePolicy,
                protocol: opts.cip113Shares.protocol,
                issuanceLogic: targetIssuanceHash,
                transferValidator: opts.cip113Shares.transferValidator,
                thirdPartyValidator: opts.cip113Shares.thirdPartyValidator ?? null,
              },
            }
          : {}),
        modules,
        admin,
        ...(opts.governance?.pauseAuthority !== undefined
          ? { pauseAuthority: opts.governance.pauseAuthority }
          : {}),
        ...(opts.governance?.metadataAuthority !== undefined
          ? { metadataAuthority: opts.governance.metadataAuthority }
          : {}),
        ...(timelockDelayMs !== undefined ? { timelockDelayMs } : {}),
        ...(opts.governance?.maxPauseDurationMs !== undefined
          ? { maxPauseDurationMs: opts.governance.maxPauseDurationMs }
          : {}),
        ...(opts.governance?.minReserveTopupLovelace !== undefined
          ? { minReserveTopupLovelace: opts.governance.minReserveTopupLovelace }
          : {}),
        ...(opts.maxTxValidityMs !== undefined ? { maxTxValidityMs: opts.maxTxValidityMs } : {}),
        ...(opts.maxRequestTtlMs !== undefined ? { maxRequestTtlMs: opts.maxRequestTtlMs } : {}),
        feeRecipient,
        entryBps,
        exitBps,
        managementBps,
        performanceBps,
        vaultId: targetVaultId,
        factoryPolicy,
      };

      const asyncExtra = {
        ...(allowlistedSettlers !== undefined ? { allowlistedSettlers } : {}),
        ...(enableEpoch ? { enableProRataEpoch: true } : {}),
        ...(opts.epochDrainTimeoutMs !== undefined
          ? { epochDrainTimeoutMs: opts.epochDrainTimeoutMs }
          : {}),
      };

      const managedExecutionModes =
        vaultKind === "sync"
          ? MODE_SYNC_ENTRY | MODE_SYNC_EXIT
          : vaultKind === "async"
            ? MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT
            : MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT;

      const preset = opts.managed
        ? cvsPresets.managedVault({
            ...basePresetParams,
            ...asyncExtra,
            manager: manager!,
            valuationValidator: opts.managed.valuationValidator,
            maxValuationAgeMs: opts.managed.maxValuationAgeMs,
            maxNavDeviationBps: opts.managed.maxNavDeviationBps,
            allowedAdapters: opts.managed.allowedAdapters,
            executionModes: managedExecutionModes,
          })
        : vaultKind === "sync"
          ? cvsPresets.syncVault(basePresetParams)
          : vaultKind === "async"
            ? cvsPresets.asyncVault({ ...basePresetParams, ...asyncExtra, enableSyncFallback: false })
            : cvsPresets.asyncVault({ ...basePresetParams, ...asyncExtra, enableSyncFallback: true });

      const cip68Metadata: Cip68VaultMetadata | undefined =
        opts.shareMode === "Cip68Default"
          ? {
              name: opts.metadata?.name ?? `CVS ${shareLabel} Vault`,
              description: opts.metadata?.description ?? `CVS-WIRE-3 ${shareLabel} Vault`,
              ticker: opts.metadata?.ticker ?? shareLabel,
              decimals: opts.metadata?.decimals ?? 6,
              logo: opts.metadata?.logo ?? "",
              vaultId: targetVaultId,
              underlying,
              factoryPolicy,
            }
          : undefined;

      return { preset, cip68Metadata };
    };

    const resolveVaultInitPlan = (
      targetSeedUtxo: Utxo,
      targetVaultId: Hash28,
      targetIssuanceHash: Hash28 | undefined,
      cip113Context: Cip113TxContext | undefined,
      planProvidedScripts?: readonly HexString[],
    ): {
      readonly basePlan: TxPlan;
      readonly preset: {
        readonly terms: VaultTerms;
        readonly modules: ModuleSet;
        readonly governance: GovernanceConfig;
      };
      readonly cip68Metadata: Cip68VaultMetadata | undefined;
      readonly storageLovelace: bigint;
      readonly metadataLovelace: bigint;
      readonly companionLovelace: bigint;
    } => {
      const { preset, cip68Metadata } = buildPresetAndMetadata(targetVaultId, targetIssuanceHash);
      const DEFAULT_VAULT_OUTPUT_LOVELACE = 2_000_000n;
      const defaultStorageLovelace = opts.managed ? 6_000_000n : DEFAULT_VAULT_OUTPUT_LOVELACE;
      const explicitStorageLovelace = opts.storageLovelace ?? opts.managed?.storageLovelace;

      let storageLovelace =
        explicitStorageLovelace !== undefined
          ? explicitStorageLovelace > 0n
            ? explicitStorageLovelace
            : 1n
          : defaultStorageLovelace;
      let metadataLovelace =
        opts.metadataLovelace !== undefined
          ? opts.metadataLovelace > 0n
            ? opts.metadataLovelace
            : 1n
          : DEFAULT_VAULT_OUTPUT_LOVELACE;
      let companionLovelace =
        opts.companionLovelace !== undefined
          ? opts.companionLovelace > 0n
            ? opts.companionLovelace
            : 1n
          : DEFAULT_VAULT_OUTPUT_LOVELACE;

      let basePlan!: TxPlan;
      for (let iter = 0; iter < 5; iter++) {
        basePlan = buildInitializeVaultTx({
          vaultId: targetVaultId,
          seedUtxo: targetSeedUtxo,
          terms: preset.terms,
          modules: preset.modules,
          governance: preset.governance,
          ...(factoryRegistered && this.manifest.factory
            ? {
                factoryRegistration: {
                  factoryPolicy: this.manifest.factory.factoryPolicy,
                  templateVersion,
                  registryRef: this.manifest.factory.registryOutRef,
                  deployerSigner: this.payerKeyHash,
                },
              }
            : {}),
          ...(cip68Metadata ? { metadata: cip68Metadata } : {}),
          storageLovelace,
          metadataLovelace,
          companionLovelace,
          registerIssuanceLogic: opts.registerIssuanceLogic,
          atomicRegistryInsert: opts.atomicRegistryInsert,
          cip113: cip113Context,
          txLower: effectiveTxLower,
          txUpper: opts.txUpper,
          slotConfig: this.slotConfig,
          globalRefs,
          ...(planProvidedScripts && planProvidedScripts.length > 0
            ? { providedScripts: planProvidedScripts }
            : {}),
        });

        const cfgOut = basePlan.outputs[0]!;
        const stOut = basePlan.outputs[1]!;
        const exactConfigMinAda = computeOutputMinLovelace({
          address: cfgOut.address,
          assets: cfgOut.value.assets,
          datum: cfgOut.datum,
          coinsPerUtxoByte,
          networkId: this.networkId,
        });
        const exactStateMinAda = computeOutputMinLovelace({
          address: stOut.address,
          assets: stOut.value.assets,
          datum: stOut.datum,
          coinsPerUtxoByte,
          networkId: this.networkId,
        });
        const requiredStorageMinAda =
          exactConfigMinAda > exactStateMinAda ? exactConfigMinAda : exactStateMinAda;

        if (
          explicitStorageLovelace !== undefined &&
          explicitStorageLovelace < requiredStorageMinAda
        ) {
          throw new Error(
            `DeployVault: storageLovelace (${explicitStorageLovelace}) is below Conway minimum UTxO requirement (${requiredStorageMinAda} lovelace: config=${exactConfigMinAda}, state=${exactStateMinAda} at coinsPerUtxoByte=${coinsPerUtxoByte})`,
          );
        }

        let nextOutputIdx = 2;
        let requiredMetaMinAda = 0n;
        if (cip68Metadata) {
          const metaOut = basePlan.outputs[nextOutputIdx]!;
          nextOutputIdx += 1;
          requiredMetaMinAda = computeOutputMinLovelace({
            address: metaOut.address,
            assets: metaOut.value.assets,
            datum: metaOut.datum,
            coinsPerUtxoByte,
            networkId: this.networkId,
          });
          if (opts.metadataLovelace !== undefined && opts.metadataLovelace < requiredMetaMinAda) {
            throw new Error(
              `DeployVault: metadataLovelace (${opts.metadataLovelace}) is below Conway minimum UTxO requirement (${requiredMetaMinAda} lovelace at coinsPerUtxoByte=${coinsPerUtxoByte})`,
            );
          }
        }

        let requiredCompanionMinAda = 0n;
        if (opts.underlyingCip113) {
          const compOut = basePlan.outputs[nextOutputIdx]!;
          requiredCompanionMinAda = computeOutputMinLovelace({
            address: compOut.address,
            assets: compOut.value.assets,
            datum: compOut.datum,
            coinsPerUtxoByte,
            networkId: this.networkId,
          });
          if (
            opts.companionLovelace !== undefined &&
            opts.companionLovelace < requiredCompanionMinAda
          ) {
            throw new Error(
              `DeployVault: companionLovelace (${opts.companionLovelace}) is below Conway minimum UTxO requirement (${requiredCompanionMinAda} lovelace at coinsPerUtxoByte=${coinsPerUtxoByte})`,
            );
          }
        }

        const nextStorage =
          explicitStorageLovelace ??
          (requiredStorageMinAda > defaultStorageLovelace
            ? requiredStorageMinAda
            : defaultStorageLovelace);
        const nextMetadata = cip68Metadata
          ? (opts.metadataLovelace ??
            (requiredMetaMinAda > DEFAULT_VAULT_OUTPUT_LOVELACE
              ? requiredMetaMinAda
              : DEFAULT_VAULT_OUTPUT_LOVELACE))
          : metadataLovelace;
        const nextCompanion = opts.underlyingCip113
          ? (opts.companionLovelace ??
            (requiredCompanionMinAda > DEFAULT_VAULT_OUTPUT_LOVELACE
              ? requiredCompanionMinAda
              : DEFAULT_VAULT_OUTPUT_LOVELACE))
          : companionLovelace;

        if (
          nextStorage === storageLovelace &&
          nextMetadata === metadataLovelace &&
          nextCompanion === companionLovelace
        ) {
          return {
            basePlan,
            preset,
            cip68Metadata,
            storageLovelace,
            metadataLovelace,
            companionLovelace,
          };
        }

        storageLovelace = nextStorage;
        metadataLovelace = nextMetadata;
        companionLovelace = nextCompanion;
      }

      return {
        basePlan,
        preset,
        cip68Metadata,
        storageLovelace,
        metadataLovelace,
        companionLovelace,
      };
    };

    const payerMinChangeAda = computeOutputMinLovelace({
      address: this.payerAddress,
      coinsPerUtxoByte,
      networkId: this.networkId,
    });
    const changeBuffer =
      payerMinChangeAda > DEFAULT_CHANGE_BUFFER_LOVELACE
        ? payerMinChangeAda
        : DEFAULT_CHANGE_BUFFER_LOVELACE;
    const computeMinSeedNeeded = (sLov: bigint, mLov: bigint, cLov: bigint): bigint =>
      sLov * 2n +
      (opts.shareMode === "Cip68Default" ? mLov : 0n) +
      (opts.underlyingCip113 ? cLov + this.keyDepositLovelace : 0n) +
      (opts.registerIssuanceLogic ? this.keyDepositLovelace : 0n) +
      DEFAULT_ESTIMATED_FEE_LOVELACE +
      changeBuffer;

    const probeSeedUtxo: Utxo = opts.seedUtxo ?? {
      ref: { transactionId: "00".repeat(32), outputIndex: 0 },
      address: this.payerAddress,
      value: mkValue(50_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const prelimInit = resolveVaultInitPlan(
      probeSeedUtxo,
      "00".repeat(28),
      opts.shareMode === "Cip113Programmable" ? "00".repeat(28) : undefined,
      opts.cip113,
    );
    const prelimMinSeedNeeded = computeMinSeedNeeded(
      prelimInit.storageLovelace,
      prelimInit.metadataLovelace,
      prelimInit.companionLovelace,
    );

    let requiredMinSeedNeeded = prelimMinSeedNeeded;
    let activePayerUtxos: readonly Utxo[] = await this.adapter.getUtxosAt(this.payerAddress);
    let { seedUtxo, extraFundingInputs, collateralUtxo } = pickSeedAndCollateral(
      activePayerUtxos,
      requiredMinSeedNeeded,
      opts.seedUtxo,
      this.payerAddress,
    );

    // Re-check exact seed requirement if selected seed has a wider CBOR outputIndex (e.g. >= 24)
    if (opts.seedUtxo === undefined && seedUtxo.ref.outputIndex >= 24) {
      const actualSizing = resolveVaultInitPlan(
        seedUtxo,
        "00".repeat(28),
        opts.shareMode === "Cip113Programmable" ? "00".repeat(28) : undefined,
        opts.cip113,
      );
      requiredMinSeedNeeded = computeMinSeedNeeded(
        actualSizing.storageLovelace,
        actualSizing.metadataLovelace,
        actualSizing.companionLovelace,
      );
      const currentTotal =
        seedUtxo.value.lovelace + extraFundingInputs.reduce((acc, u) => acc + u.value.lovelace, 0n);
      if (currentTotal < requiredMinSeedNeeded) {
        ({ seedUtxo, extraFundingInputs, collateralUtxo } = pickSeedAndCollateral(
          activePayerUtxos,
          requiredMinSeedNeeded,
          opts.seedUtxo,
          this.payerAddress,
        ));
      }
    }

    // Parameterize vault_mint(seed)
    const vaultScript = applyVaultMint(this.blueprint, seedUtxo.ref);
    const vaultId = vaultScript.hash;

    const providedScripts: HexString[] = [vaultScript.compiledCodeHex];

    // If factory-registered, reconstruct parameterized factory_mint script from manifest.factory
    if (factoryRegistered && this.manifest.factory) {
      const factoryScript = applyFactoryMint(
        this.blueprint,
        this.manifest.factory.seedOutRef,
        this.manifest.factory.registryGuardHash,
      );
      if (factoryScript.hash.toLowerCase() !== this.manifest.factory.factoryPolicy.toLowerCase()) {
        throw new Error(
          `deployVault: reconstructed factoryPolicy ${factoryScript.hash} != manifest ${this.manifest.factory.factoryPolicy}`,
        );
      }
      providedScripts.push(factoryScript.compiledCodeHex);
    }

    // Parameterize cip113_issuance(vaultId) when shareMode === "Cip113Programmable"
    let issuanceScriptHash: Hash28 | undefined;
    let issuanceRefOutRef: OutputReference | undefined;
    let effectiveCip113: Cip113TxContext | undefined = opts.cip113;
    const spentInDeployVault = new Set<string>([outRefKey(seedUtxo.ref)]);

    if (opts.shareMode === "Cip113Programmable" && opts.cip113Shares) {
      const issuanceScript = applyCip113Issuance(this.blueprint, vaultId);
      issuanceScriptHash = issuanceScript.hash;

      if (opts.publishIssuanceRefScript) {
        // Publish per-vault cip113_issuance reference script using a non-seed UTxO
        const issuanceMinAda = computeReferenceScriptMinLovelace({
          address: this.holderAddress,
          scriptCborHex: issuanceScript.compiledCodeHex,
          coinsPerUtxoByte,
          networkId: this.networkId,
        });
        const estimatedFeeLovelace =
          BigInt(pparams.minFeeA) * BigInt(issuanceScript.sizeBytes + 500) +
          BigInt(pparams.minFeeB) +
          100_000n;
        const freshUtxos = await this.adapter.getUtxosAt(this.payerAddress);
        const excludeSeed = new Set<string>([outRefKey(seedUtxo.ref)]);
        const fundingInputs = selectCleanAdaInputs(
          freshUtxos,
          issuanceMinAda + estimatedFeeLovelace + DEFAULT_CHANGE_BUFFER_LOVELACE,
          excludeSeed,
        );
        const pubPlan = buildPublishReferenceScriptTx({
          scriptHash: issuanceScript.hash,
          scriptCborHex: issuanceScript.compiledCodeHex,
          holderAddress: this.holderAddress,
          fundingInputs,
          changeAddress: this.payerAddress,
          omitChangeOutput: this.adapter.name === "blaze-cardano",
          minFeeA: BigInt(pparams.minFeeA),
          minFeeB: BigInt(pparams.minFeeB),
          coinsPerUtxoByte,
          networkId: this.networkId,
        });

        const holderCountedAsUser = this.isAddressCountedAsPayerUser(this.holderAddress);
        let verifiedIssuanceOutIndex = -1;
        const pubRes = await this.executeVerifiedPlan(
          pubPlan,
          {
            userCredentials: [this.payerAddress.paymentCredential],
            allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
            expectedMint: {},
            allowedSigners: [],
            allowReferenceScriptsOnOutputs: true,
            expectedReferenceScriptHashes: [issuanceScript.hash],
            networkId: this.networkId,
            maxFeeLovelace: 5_000_000n,
          },
          (approval, evaluated) => {
            assertZeroUnexpectedNativeOutflow("PublishIssuanceRefScript", approval);
            const reservedSeedKey = outRefKey(seedUtxo.ref);
            if (evaluated.sortedInputs.some((u) => outRefKey(u.ref) === reservedSeedKey)) {
              throw new Error(
                `PublishIssuanceRefScript: adapter coin-selected reserved vault seedUtxo ${reservedSeedKey} — refusing to sign`,
              );
            }

            const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
              strictCanonical: false,
            });
            const matchingIndices: number[] = [];
            for (let i = 0; i < decoded.body.outputs.length; i++) {
              if (
                decoded.body.outputs[i]!.referenceScriptHash?.toLowerCase() ===
                issuanceScript.hash.toLowerCase()
              ) {
                matchingIndices.push(i);
              }
            }
            if (matchingIndices.length !== 1) {
              throw new Error(
                `PublishIssuanceRefScript: expected exactly 1 output carrying script hash ${issuanceScript.hash}, found ${matchingIndices.length}`,
              );
            }
            const refOutIndex = matchingIndices[0]!;
            const refOutput = decoded.body.outputs[refOutIndex]!;
            if (!addressesEqualIgnoreCase(refOutput.address, this.holderAddress)) {
              throw new Error(
                `PublishIssuanceRefScript: reference script output[${refOutIndex}] address does not match holderAddress`,
              );
            }
            const maxRefLovelace = issuanceMinAda + MAX_REF_SCRIPT_OVERAGE_LOVELACE;
            if (
              refOutput.value.lovelace < issuanceMinAda ||
              refOutput.value.lovelace > maxRefLovelace
            ) {
              throw new Error(
                `PublishIssuanceRefScript: output lovelace ${refOutput.value.lovelace} outside allowed range [${issuanceMinAda}, ${maxRefLovelace}]`,
              );
            }
            const expectedNetDelta = holderCountedAsUser
              ? -approval.feeLovelace
              : -(refOutput.value.lovelace + approval.feeLovelace);
            const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
            if (actualNetDelta !== expectedNetDelta) {
              throw new Error(
                `PublishIssuanceRefScript: expected exact payer net lovelace delta ${expectedNetDelta}, got ${actualNetDelta}`,
              );
            }
            const expectedNonUserOutputLovelace = holderCountedAsUser
              ? 0n
              : refOutput.value.lovelace;
            const totalNonUserOutputLovelace = decoded.body.outputs.reduce(
              (sum, out) =>
                this.isAddressCountedAsPayerUser(out.address) ? sum : sum + out.value.lovelace,
              0n,
            );
            if (totalNonUserOutputLovelace !== expectedNonUserOutputLovelace) {
              throw new Error(
                `PublishIssuanceRefScript: total non-user output lovelace ${totalNonUserOutputLovelace} != expected ${expectedNonUserOutputLovelace}`,
              );
            }
            verifiedIssuanceOutIndex = refOutIndex;
          },
        );
        issuanceRefOutRef = { transactionId: pubRes.txHash, outputIndex: verifiedIssuanceOutIndex };
        for (const u of pubRes.evaluated.sortedInputs) {
          spentInDeployVault.add(outRefKey(u.ref));
        }
        effectiveCip113 = {
          ...(opts.cip113 ?? {}),
          share: {
            transferValidator: opts.cip113Shares.transferValidator,
            ...(opts.cip113?.share ?? {}),
            issuanceLogicRef: issuanceRefOutRef,
          },
        };
        // Re-pick unspent extra funding & collateral UTxOs since `publishIssuanceRefScript` spent funding inputs
        const postPubUtxos = (await this.adapter.getUtxosAt(this.payerAddress)).filter(
          (u) => !spentInDeployVault.has(outRefKey(u.ref)) || outRefKey(u.ref) === outRefKey(seedUtxo.ref),
        );
        activePayerUtxos = postPubUtxos;
        const refreshed = pickSeedAndCollateral(
          postPubUtxos,
          requiredMinSeedNeeded,
          seedUtxo,
          this.payerAddress,
        );
        extraFundingInputs = refreshed.extraFundingInputs;
        collateralUtxo = refreshed.collateralUtxo;
      } else if (opts.atomicRegistryInsert) {
        providedScripts.push(issuanceScript.compiledCodeHex);
      }
    }

    const {
      basePlan,
      preset,
      cip68Metadata,
      storageLovelace,
      metadataLovelace,
      companionLovelace,
    } = resolveVaultInitPlan(seedUtxo, vaultId, issuanceScriptHash, effectiveCip113, providedScripts);

    const certDeposits =
      (opts.underlyingCip113 ? this.keyDepositLovelace : 0n) +
      (opts.registerIssuanceLogic ? this.keyDepositLovelace : 0n);

    const collateralPercentage = pparams.collateralPercentage ?? 150;
    const plan = this.attachChangeAndCollateral(
      basePlan,
      seedUtxo,
      collateralUtxo,
      certDeposits,
      extraFundingInputs,
      coinsPerUtxoByte,
      collateralPercentage,
      activePayerUtxos,
    );

    const expectedMint: Record<string, bigint> = {
      [assetKey(vaultId, TOKEN_CONFIG_HEX)]: 1n,
      [assetKey(vaultId, TOKEN_STATE_HEX)]: 1n,
    };
    if (cip68Metadata) {
      expectedMint[assetKey(vaultId, refNftNameOf(preset.terms.shareProfile))] = 1n;
    }
    if (factoryPolicy) {
      expectedMint[assetKey(factoryPolicy, vaultId)] = 1n;
    }

    const allowedCertificates: PlannedCertificate[] = [];
    if (opts.underlyingCip113) {
      allowedCertificates.push({
        kind: "RegisterCredential",
        credential: { type: "Script", hash: vaultId },
      });
    }
    if (opts.registerIssuanceLogic && issuanceScriptHash) {
      allowedCertificates.push({
        kind: "RegisterCredential",
        credential: { type: "Script", hash: issuanceScriptHash },
      });
    }

    const allowedWithdrawZeroScripts: Hash28[] = [preset.modules.configGuard];
    if (opts.atomicRegistryInsert && issuanceScriptHash) {
      allowedWithdrawZeroScripts.push(issuanceScriptHash);
    }

    const cip113PlBaseHashes: Hash28[] = [];
    if (opts.underlyingCip113) {
      cip113PlBaseHashes.push(opts.underlyingCip113.programmableLogicBase);
    }
    if (opts.cip113Shares) {
      cip113PlBaseHashes.push(opts.cip113Shares.protocol.programmableLogicBase);
    }

    const verifyCtx: WalletVerificationContext = {
      userCredentials: [this.payerAddress.paymentCredential],
      allowedUserStakeCredentials: this.getAllowedUserStakeCredentials(),
      cip113PlBaseHashes,
      allowedWithdrawZeroScripts,
      expectedMint,
      allowedSigners: factoryRegistered ? [this.payerKeyHash] : [],
      allowedCertificates,
      networkId: this.networkId,
      maxFeeLovelace: 5_000_000n,
      collateralPercentage,
    };

    const configGuardAddr: Address = {
      paymentCredential: { type: "Script", hash: preset.modules.configGuard },
      stakeCredential: null,
    };
    const metadataGuardAddr: Address = {
      paymentCredential: { type: "Script", hash: preset.modules.metadataGuard },
      stakeCredential: null,
    };
    const configBeaconKey = assetKey(vaultId, TOKEN_CONFIG_HEX);
    const stateBeaconKey = assetKey(vaultId, TOKEN_STATE_HEX);
    const refNftKey = cip68Metadata
      ? assetKey(vaultId, refNftNameOf(preset.terms.shareProfile))
      : null;
    const factoryBeaconKey = factoryPolicy ? assetKey(factoryPolicy, vaultId) : null;
    const expectedCustodyAddr = opts.underlyingCip113
      ? companionCustodyAddress(opts.underlyingCip113.programmableLogicBase, vaultId)
      : null;
    const expectedVaultOutputsLovelace =
      storageLovelace * 2n +
      (cip68Metadata ? metadataLovelace : 0n) +
      (expectedCustodyAddr ? companionLovelace : 0n);

    let verifiedConfig: ConfigDatum | undefined;
    let verifiedConfigOutIndex = 0;
    let verifiedStateOutIndex = 1;
    let verifiedMetadataOutIndex: number | undefined;

    const res = await this.executeVerifiedPlan(plan, verifyCtx, (approval, evaluated) => {
      assertZeroUnexpectedNativeOutflow("DeployVault", approval);

      const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
        strictCanonical: false,
      });

      const cfgIdx = decoded.body.outputs.findIndex(
        (o) =>
          addressesEqualIgnoreCase(o.address, configGuardAddr) &&
          outputAssetQty(o, configBeaconKey) === 1n,
      );
      if (cfgIdx < 0) {
        throw new Error(
          `DeployVault: decoded tx missing CONFIG output at ${preset.modules.configGuard} holding ${configBeaconKey} == 1`,
        );
      }
      const cfgOut = decoded.body.outputs[cfgIdx]!;
      if (cfgOut.value.lovelace !== storageLovelace) {
        throw new Error(
          `DeployVault: CONFIG output[${cfgIdx}] lovelace ${cfgOut.value.lovelace} != expected ${storageLovelace}`,
        );
      }
      if (cfgOut.referenceScriptHash !== null) {
        throw new Error(`DeployVault: CONFIG output[${cfgIdx}] must not attach a reference script`);
      }
      if (factoryBeaconKey && outputAssetQty(cfgOut, factoryBeaconKey) !== 1n) {
        throw new Error(
          `DeployVault: CONFIG output[${cfgIdx}] missing factory beacon ${factoryBeaconKey}`,
        );
      }
      if (!cfgOut.inlineDatum) {
        throw new Error(`DeployVault: CONFIG output[${cfgIdx}] missing inline ConfigDatum`);
      }
      const decodedCfg = decodeConfigDatum(cfgOut.inlineDatum);
      if (decodedCfg.vaultId.toLowerCase() !== vaultId.toLowerCase()) {
        throw new Error(
          `DeployVault: CONFIG inline datum vaultId ${decodedCfg.vaultId} != expected ${vaultId}`,
        );
      }

      const expectedStateAddr = expectedStateAddress(decodedCfg);
      const stIdx = decoded.body.outputs.findIndex(
        (o) =>
          addressesEqualIgnoreCase(o.address, expectedStateAddr) &&
          outputAssetQty(o, stateBeaconKey) === 1n,
      );
      if (stIdx < 0) {
        throw new Error(
          `DeployVault: decoded tx missing STATE output at expected vault state address holding ${stateBeaconKey} == 1`,
        );
      }
      const stOut = decoded.body.outputs[stIdx]!;
      if (stOut.value.lovelace !== storageLovelace) {
        throw new Error(
          `DeployVault: STATE output[${stIdx}] lovelace ${stOut.value.lovelace} != expected ${storageLovelace}`,
        );
      }
      if (stOut.referenceScriptHash !== null) {
        throw new Error(`DeployVault: STATE output[${stIdx}] must not attach a reference script`);
      }
      if (!stOut.inlineDatum) {
        throw new Error(`DeployVault: STATE output[${stIdx}] missing inline StateDatum`);
      }

      let metaIdx: number | undefined;
      if (refNftKey) {
        const idx = decoded.body.outputs.findIndex(
          (o) =>
            addressesEqualIgnoreCase(o.address, metadataGuardAddr) &&
            outputAssetQty(o, refNftKey) === 1n,
        );
        if (idx < 0) {
          throw new Error(
            `DeployVault: decoded tx missing CIP-68 metadata output at ${preset.modules.metadataGuard} holding ${refNftKey} == 1`,
          );
        }
        const metaOut = decoded.body.outputs[idx]!;
        if (metaOut.value.lovelace !== metadataLovelace) {
          throw new Error(
            `DeployVault: metadata output[${idx}] lovelace ${metaOut.value.lovelace} != expected ${metadataLovelace}`,
          );
        }
        if (metaOut.referenceScriptHash !== null) {
          throw new Error(
            `DeployVault: metadata output[${idx}] must not attach a reference script`,
          );
        }
        if (!metaOut.inlineDatum) {
          throw new Error(`DeployVault: metadata output[${idx}] missing inline CIP-68 datum`);
        }
        metaIdx = idx;
      }

      if (expectedCustodyAddr) {
        const custIdx = decoded.body.outputs.findIndex(
          (o) =>
            addressesEqualIgnoreCase(o.address, expectedCustodyAddr) &&
            o.value.lovelace === companionLovelace &&
            o.referenceScriptHash === null,
        );
        if (custIdx < 0) {
          throw new Error(
            `DeployVault: decoded tx missing CIP-113 companion custody output with ${companionLovelace} lovelace`,
          );
        }
      }

      const expectedFloor = -(expectedVaultOutputsLovelace + certDeposits + approval.feeLovelace);
      const actualNetDelta = approval.userNetDeltas.lovelace ?? 0n;
      if (actualNetDelta < expectedFloor) {
        throw new Error(
          `DeployVault: payer net lovelace delta ${actualNetDelta} below floor ${expectedFloor}`,
        );
      }

      verifiedConfig = decodedCfg;
      verifiedConfigOutIndex = cfgIdx;
      verifiedStateOutIndex = stIdx;
      verifiedMetadataOutIndex = metaIdx;
    });

    const config = verifiedConfig!;
    const configOutRef: OutputReference = {
      transactionId: res.txHash,
      outputIndex: verifiedConfigOutIndex,
    };
    const stateOutRef: OutputReference = {
      transactionId: res.txHash,
      outputIndex: verifiedStateOutIndex,
    };
    const metadataOutRef: OutputReference | undefined =
      verifiedMetadataOutIndex !== undefined
        ? { transactionId: res.txHash, outputIndex: verifiedMetadataOutIndex }
        : undefined;

    const vaultAddressHex = encodeCardanoAddressHex(this.networkId, expectedStateAddress(config));
    const sharePolicy =
      opts.shareMode === "Cip113Programmable" && opts.cip113Shares
        ? opts.cip113Shares.sharePolicy
        : vaultId;
    const configCbor = encodePlutusDataHex(encodeConfigDatum(config));

    let record: VaultDeploymentRecord = {
      vaultId,
      shareMode: opts.shareMode,
      factoryRegistered,
      factoryPolicy,
      ...(factoryRegistered ? { templateVersion: Number(templateVersion) } : {}),
      seedOutRef: seedUtxo.ref,
      initTxHash: res.txHash,
      vaultAddressHex,
      configOutRef,
      stateOutRef,
      ...(metadataOutRef ? { metadataOutRef } : {}),
      sharePolicy,
      shareLabelHex: bytesToHex(utf8ToBytes(shareLabel)),
      underlyingAsset: underlying,
      ...(issuanceScriptHash ? { cip113IssuancePolicy: issuanceScriptHash } : {}),
      ...(issuanceRefOutRef ? { cip113IssuanceRef: issuanceRefOutRef } : {}),
      ...(opts.cip113Shares ? { cip113Protocol: opts.cip113Shares.protocol } : {}),
      ...(opts.underlyingCip113 !== undefined
        ? { underlyingCip113Protocol: opts.underlyingCip113 }
        : {}),
      configCbor,
    };

    const vaultIdx = this.manifest.vaults.length;
    this.manifest = parseManifest({
      ...this.manifest,
      vaults: [...this.manifest.vaults, record],
    });
    this.checkpoint();

    let vaultMintRef: GlobalRefScriptRecord | undefined;
    if (opts.publishVaultMintRef) {
      for (const u of res.evaluated.sortedInputs) {
        spentInDeployVault.add(outRefKey(u.ref));
      }
      const pubMint = await this.publishAndRegisterScript({
        label: `vault_mint(${vaultId.slice(0, 12)})`,
        compiledCodeHex: vaultScript.compiledCodeHex,
        expectedScriptHash: vaultId,
        excludeOutRefs: spentInDeployVault,
      });
      vaultMintRef = pubMint.refScript;
      record = {
        ...record,
        vaultMintRef,
      };
      const updatedVaults = [...this.manifest.vaults];
      updatedVaults[vaultIdx] = record;
      this.manifest = parseManifest({
        ...this.manifest,
        vaults: updatedVaults,
      });
      this.checkpoint();
    }

    return {
      txHash: res.txHash,
      vaultId,
      config,
      configOutRef,
      stateOutRef,
      ...(metadataOutRef ? { metadataOutRef } : {}),
      ...(vaultMintRef ? { vaultMintRef } : {}),
      ...(issuanceScriptHash ? { issuanceScriptHash } : {}),
      ...(issuanceRefOutRef ? { issuanceRefOutRef } : {}),
      record,
      manifest: this.manifest,
    };
  }
}
