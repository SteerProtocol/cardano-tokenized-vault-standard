import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  DATUM_TAGS,
  PAUSE_ENTRY,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  compareOutRef,
  pdBytes,
  pdConstr,
  pdInt,
  pdMap,
  utf8ToBytes,
  type Address,
  type DeliveryMode,
  type OutputReference,
  type PendingConfigUpdate,
  type RecoveryHeader,
  type RegistryDatum,
  type VaultTerms,
} from "@cvs/core";
import {
  decodeConfigDatum,
  decodeRegistryDatum,
  decodeRequestDatum,
  decodeStateDatum,
  encodeBatchLogicRedeemer,
  encodeRecoveryHeader,
  encodeRequestEscrowDatum,
  encodeStateDatum,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  addAssetToValue,
  assetKey,
  buildCancelUpdateTx,
  buildCollectFeesTx,
  buildDeliverClaimsTx,
  buildExecuteUpdateTx,
  buildFinalizeCloseTx,
  buildInitRegistryTx,
  buildInitializeVaultTx,
  buildInsolventWipeoutRedeemTx,
  buildProposeUpdateTx,
  buildRecapitalizeTx,
  buildRecoverRequestEscrowTx,
  buildRecoverRequestTx,
  buildSetHealthTx,
  buildSetPauseTx,
  buildSettleBatchTx,
  buildSubmitRequestTx,
  buildSyncTx,
  buildTopUpReserveTx,
  buildUpdateMetadataTx,
  buildUpdateRegistryTx,
  claimEscrowAddress,
  compareLedgerRewardAccount,
  companionCustodyAddress,
  createMockEd25519Keypair,
  cvsPresets,
  mkValue,
  refNftNameOf,
  requestEscrowAddress,
  shareAssetOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type BatchRequestItem,
  type ClaimDeliveryItem,
  type SignedTx,
  type TxPlan,
  type Utxo,
} from "@cvs/tx";
import { CvsClient } from "@cvs/client";
import {
  CvsBlockIngestor,
  CvsIndexerDb,
  createFetchHandler,
  createIndexerRouter,
  type ChainTx,
} from "@cvs/indexer";
import { KeeperRunner, type KeeperTelemetryEvent } from "@cvs/keeper";
import {
  AikenUplcEvaluationError,
  AikenUplcEvaluator,
  CvsBlueprintRig,
  MAINNET_MAX_TX_BYTES,
  MAINNET_MAX_TX_EX_MEM,
  MAINNET_MAX_TX_EX_STEPS,
  UplcTxAdapter,
  makeAlwaysSucceedsV3Script,
  type UplcEvaluationRecord,
} from "@cvs/testing";

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const NOW_MS = 1_765_000_000_000n; // Exact preprod slot boundary (1000ms slots from 1655769600000n)
const H_DOMAIN = "01".repeat(32);
const H_USDM = "d1".repeat(28);
const USDM_NAME_HEX = bytesToHex(utf8ToBytes("USDM"));
const USDM_ASSET = { kind: "NativeAsset" as const, policy: H_USDM, name: USDM_NAME_HEX };
const USDM_KEY = assetKey(H_USDM, USDM_NAME_HEX);

const RIG = new CvsBlueprintRig();
const MODS = RIG.modules;
const GLOBAL_REFS = RIG.globalRefScripts;

// Real WebCrypto Ed25519 keypairs for every signing role
const KP_ADMIN = await createMockEd25519Keypair();
const KP_ADMIN_2 = await createMockEd25519Keypair();
const KP_USER = await createMockEd25519Keypair();
const KP_SETTLER = await createMockEd25519Keypair();
const KP_FEE = await createMockEd25519Keypair();
const KP_DEPLOYER = await createMockEd25519Keypair();
const ALL_KEYPAIRS = [KP_ADMIN, KP_ADMIN_2, KP_USER, KP_SETTLER, KP_FEE, KP_DEPLOYER];

const VK_ADMIN_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: KP_ADMIN.vkh },
  stakeCredential: null,
};
const VK_USER_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: KP_USER.vkh },
  stakeCredential: null,
};
const VK_SETTLER_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: KP_SETTLER.vkh },
  stakeCredential: null,
};
const VK_FEE_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: KP_FEE.vkh },
  stakeCredential: null,
};
const VK_DEPLOYER_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: KP_DEPLOYER.vkh },
  stakeCredential: null,
};

const PLB_USER_ADDR: Address = {
  paymentCredential: { type: "Script", hash: RIG.cip113.protocol.programmableLogicBase },
  stakeCredential: {
    type: "Inline",
    credential: { type: "VerificationKey", hash: KP_USER.vkh },
  },
};
const PLB_FEE_ADDR: Address = {
  paymentCredential: { type: "Script", hash: RIG.cip113.protocol.programmableLogicBase },
  stakeCredential: {
    type: "Inline",
    credential: { type: "VerificationKey", hash: KP_FEE.vkh },
  },
};
const PLB_SETTLER_ADDR: Address = {
  paymentCredential: { type: "Script", hash: RIG.cip113.protocol.programmableLogicBase },
  stakeCredential: {
    type: "Inline",
    credential: { type: "VerificationKey", hash: KP_SETTLER.vkh },
  },
};
const PLB_ADMIN_ADDR: Address = {
  paymentCredential: { type: "Script", hash: RIG.cip113.protocol.programmableLogicBase },
  stakeCredential: {
    type: "Inline",
    credential: { type: "VerificationKey", hash: KP_ADMIN.vkh },
  },
};

function mkTxId(tag: number): string {
  return tag.toString(16).padStart(2, "0").repeat(32);
}

function mkCip68Meta(
  vaultId: string,
  ticker: string,
  underlying: { readonly kind: "Ada" } | { readonly kind: "NativeAsset"; readonly policy: string; readonly name: string },
  factoryPolicy: string | null = null,
) {
  return {
    name: `CVS ${ticker} Vault`,
    description: `Real Plutus V3 ${ticker} vault`,
    ticker,
    decimals: 6,
    logo: `ipfs://${ticker.toLowerCase()}-logo`,
    vaultId,
    underlying,
    factoryPolicy,
  };
}

function mkUtxo(
  txTag: number,
  outputIndex: number,
  address: Address,
  value: Utxo["value"],
  datum: Utxo["datum"] = null,
): Utxo {
  return {
    ref: { transactionId: mkTxId(txTag), outputIndex },
    address,
    value,
    datum,
    referenceScriptHash: null,
  };
}

function makeAdapter(extraUtxos: readonly Utxo[] = [], trackLedgerState = true): UplcTxAdapter {
  return new UplcTxAdapter({
    rig: RIG,
    utxos: extraUtxos,
    keypairs: ALL_KEYPAIRS,
    networkId: 0,
    slotConfig: SLOT_CFG,
    trackLedgerState,
  });
}

function signedToChainTx(signed: SignedTx): ChainTx {
  return {
    txId: signed.evaluated.txBodyHash,
    inputs: [],
    outputs: [],
    rawTxCborHex: signed.txHex,
  };
}

function addCollateral(plan: TxPlan, colUtxo: Utxo): TxPlan {
  return {
    ...plan,
    collateralInputs: [colUtxo],
    collateralReturn: {
      address: colUtxo.address,
      value: mkValue(colUtxo.value.lovelace - 1_000_000n),
      datum: null,
      referenceScriptHash: null,
    },
    totalCollateral: 1_000_000n,
  };
}

function assertWithinMainnetBudget(rec: UplcEvaluationRecord): void {
  assert.equal(rec.accepted, true, `Expected UPLC acceptance for ${rec.label}`);
  if (rec.redeemers.length > 0) {
    assert.ok(rec.totalMem > 0n, `Expected positive mem ExUnits for ${rec.label}`);
    assert.ok(rec.totalSteps > 0n, `Expected positive steps ExUnits for ${rec.label}`);
  }
  assert.ok(
    rec.totalMem <= MAINNET_MAX_TX_EX_MEM,
    `${rec.label} mem ${rec.totalMem} > ${MAINNET_MAX_TX_EX_MEM}`,
  );
  assert.ok(
    rec.totalSteps <= MAINNET_MAX_TX_EX_STEPS,
    `${rec.label} steps ${rec.totalSteps} > ${MAINNET_MAX_TX_EX_STEPS}`,
  );
  assert.ok(
    rec.txBytes <= MAINNET_MAX_TX_BYTES,
    `${rec.label} txBytes ${rec.txBytes} > ${MAINNET_MAX_TX_BYTES}`,
  );
}

const INFRA_ERROR_REGEX =
  /(EPERM|ENOENT|ETIMEDOUT|spawnSync|Failed to parse|Unexpected non-array|Mainnet budget exceeded|Missing resolved UTxO|missing and\/or unexpected validator|Unexpected\s+[0-9a-fA-F]{56}|extraneous|unused|Missing script|DisjointRefInputs)/i;

function spendIndexOf(plan: TxPlan, targetRef: OutputReference): number {
  const sorted = [...plan.inputs].sort((a, b) => compareOutRef(a.ref, b.ref));
  const idx = sorted.findIndex((u) => compareOutRef(u.ref, targetRef) === 0);
  assert.ok(idx >= 0, `spendIndexOf: target input ${targetRef.transactionId}#${targetRef.outputIndex} not in plan`);
  return idx;
}

function withdrawIndexOf(plan: TxPlan, scriptHash: string, networkId: 0 | 1 = 0): number {
  const sorted = plan.withdrawals
    .map((w) => ({ w, networkId, credential: w.credential }))
    .sort(compareLedgerRewardAccount);
  const target = scriptHash.toLowerCase();
  const idx = sorted.findIndex(
    (entry) => entry.credential.type === "Script" && entry.credential.hash.toLowerCase() === target,
  );
  assert.ok(idx >= 0, `withdrawIndexOf: target script ${target} not in plan withdrawals`);
  return idx;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strictly verify that a negative tamper transaction is rejected by the EXACT targeted Plutus V3
 * validator (`Evaluating <Tag>[<idx>]` + `Error failed script execution` on `<Tag>[<idx>]`) rather
 * than by an infrastructure, parse, timeout, unused-ref-script, or budget-limit error.
 */
async function assertScriptRejected(
  fn: () => Promise<unknown>,
  expectedMarker: string,
  description: string,
): Promise<UplcEvaluationRecord> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof AikenUplcEvaluationError,
    `${description}: expected AikenUplcEvaluationError, got ${String(caught)}`,
  );
  const stderr = caught.record.stderr ?? "";
  const errMsg = caught.record.error ?? "";
  assert.ok(
    !INFRA_ERROR_REGEX.test(errMsg) && !INFRA_ERROR_REGEX.test(stderr),
    `${description}: rejected by infrastructure/non-script error instead of validator:\nerror=${errMsg}\nstderr=${stderr}`,
  );
  assert.ok(
    stderr.includes(`Evaluating ${expectedMarker}`),
    `${description}: expected stderr to evaluate ${expectedMarker}, got:\n${stderr}`,
  );
  const failurePattern = new RegExp(
    `Error\\s+failed script execution\\s+${escapeRegExp(expectedMarker)}\\s+\\S`,
  );
  assert.ok(
    failurePattern.test(stderr),
    `${description}: expected ${expectedMarker} script execution failure, got:\n${stderr}`,
  );
  return caught.record;
}

// Collect named benchmark records across suites (printed when BENCH_DUMP=1)
const BENCHMARKS = new Map<string, UplcEvaluationRecord>();

async function execAndRecord(
  adapter: UplcTxAdapter,
  benchName: string,
  plan: TxPlan,
): Promise<{ readonly signed: SignedTx; readonly produced: readonly Utxo[]; readonly evalRec: UplcEvaluationRecord }> {
  const evaluated = await adapter.buildAndEvaluate(plan);
  const evalRec = adapter.evaluations[adapter.evaluations.length - 1]!;
  assertWithinMainnetBudget(evalRec);
  BENCHMARKS.set(benchName, evalRec);
  const signed = await adapter.signTx(evaluated);
  await adapter.submitTx(signed);
  const produced: Utxo[] = adapter.trackLedgerState
    ? evaluated.plan.outputs.map((_, i) => adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: i })!)
    : evaluated.plan.outputs.map((o, i) => ({
        ref: { transactionId: evaluated.txBodyHash, outputIndex: i },
        address: o.address,
        value: o.value,
        datum: o.datum,
        referenceScriptHash: o.referenceScriptHash,
      }));
  return { signed, produced, evalRec };
}

// ============================================================================
// Suite 1: Factory & Registry + CIP-68 & CIP-113 Vault Genesis
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 1: Factory, Registry & Genesis", () => {
  it("executes InitRegistry, UpdateTemplates, RotateAdmin, and factory-registered CIP-68 & CIP-113 Vault Genesis", async () => {
    const adapter = makeAdapter();
    const factorySeed = mkUtxo(0x10, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const colAdmin = mkUtxo(0x10, 1, VK_ADMIN_ADDR, mkValue(5_000_000n));
    adapter.registerUtxos([factorySeed, colAdmin]);

    const factoryScript = RIG.instantiateFactoryMint(factorySeed.ref);
    const factoryPolicy = factoryScript.hash;

    // 1. InitRegistry (`factory_mint`)
    const initRegPlan = buildInitRegistryTx({
      factoryPolicy,
      factorySeedUtxo: factorySeed,
      registryGuardHash: RIG.registryGuardHash,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      deployer: { kind: "Key", vkh: KP_DEPLOYER.vkh },
      approvedTemplates: [{ templateVersion: 1n, modules: MODS, active: true }],
      metadataUri: "ipfs://cvs-factory-v1",
      registryLovelace: 3_000_000n,
      globalRefs: GLOBAL_REFS,
    });

    const evalInitReg = await adapter.buildAndEvaluate(addCollateral(initRegPlan, colAdmin));
    const initRegRec = adapter.evaluations[adapter.evaluations.length - 1]!;
    assertWithinMainnetBudget(initRegRec);
    BENCHMARKS.set("Factory.InitRegistry", initRegRec);

    const initRegApproval = verifyWalletEffects(evalInitReg, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      expectedMint: { [assetKey(factoryPolicy, TOKEN_REGISTRY_HEX)]: 1n },
      allowedSigners: [],
    });
    const signedInitReg = await adapter.signTx(evalInitReg);
    await verifySignedWitnessBinding(initRegApproval, signedInitReg);
    await adapter.submitTx(signedInitReg);

    let regUtxo = adapter.getUtxo({ transactionId: evalInitReg.txBodyHash, outputIndex: 0 })!;
    let regDatum: RegistryDatum = decodeRegistryDatum(regUtxo.datum!);
    assert.equal(regDatum.approvedTemplates.length, 1);

    // 2. UpdateTemplates (`registry_guard`)
    const modsSyncOnly = { ...MODS, batchLogic: null, claimScript: null };
    const updTplPlan = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: regDatum,
      action: {
        kind: "UpdateTemplates",
        approvedTemplates: [
          { templateVersion: 1n, modules: MODS, active: true },
          { templateVersion: 2n, modules: modsSyncOnly, active: true },
        ],
      },
      adminSigners: [KP_ADMIN.vkh],
      globalRefs: GLOBAL_REFS,
    });
    const { produced: updTplOut } = await execAndRecord(adapter, "Factory.UpdateTemplates", updTplPlan);
    regUtxo = updTplOut[0]!;
    regDatum = decodeRegistryDatum(regUtxo.datum!);
    assert.equal(regDatum.approvedTemplates.length, 2);

    // 3. RotateAdmin (`registry_guard`)
    const rotAdminPlan = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: regDatum,
      action: { kind: "RotateAdmin", newAdmin: { kind: "Key", vkh: KP_ADMIN_2.vkh } },
      adminSigners: [KP_ADMIN.vkh],
      globalRefs: GLOBAL_REFS,
    });
    const { produced: rotOut } = await execAndRecord(adapter, "Factory.RotateAdmin", rotAdminPlan);
    regUtxo = rotOut[0]!;
    regDatum = decodeRegistryDatum(regUtxo.datum!);
    assert.deepEqual(regDatum.admin, { kind: "Key", vkh: KP_ADMIN_2.vkh });

    // 4. Factory-registered CIP-68 InitializeVault (`vault_mint` + `config_guard` + `factory_mint`)
    const seed68 = mkUtxo(0x11, 0, VK_DEPLOYER_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed68);
    const vault68Script = RIG.instantiateVaultMint(seed68.ref);
    const preset68 = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
      managementBps: 200n,
    });
    const init68Plan = buildInitializeVaultTx({
      vaultId: vault68Script.hash,
      seedUtxo: seed68,
      terms: preset68.terms,
      modules: preset68.modules,
      governance: preset68.governance,
      factoryRegistration: {
        factoryPolicy,
        templateVersion: 1n,
        registryRef: regUtxo.ref,
        deployerSigner: KP_DEPLOYER.vkh,
      },
      metadata: {
        name: "CVS ADA Vault",
        description: "Real Plutus V3 CIP-68 vault",
        ticker: "svADA",
        decimals: 6,
        logo: "ipfs://svada-logo",
        vaultId: vault68Script.hash,
        underlying: { kind: "Ada" },
        factoryPolicy,
      },
      txLower: NOW_MS,
      txUpper: NOW_MS + 60_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const { produced: out68 } = await execAndRecord(adapter, "Genesis.Cip68FactoryVault", init68Plan);
    assert.equal(out68.length, 3); // Config, State, Metadata
    let facCfgUtxo = out68[0]!;
    let cfg68 = decodeConfigDatum(facCfgUtxo.datum!);
    let facStateUtxo = out68[1]!;
    let facState = decodeStateDatum(facStateUtxo.datum!);
    const facMetaUtxo = out68[2]!;
    assert.equal(cfg68.factoryPolicy, factoryPolicy);

    // 4b. Factory-registered ExecuteUpdate (verifying active template in RegistryDatum) + FinalizeClose (BurnVaultBeacon)
    const facPending: PendingConfigUpdate = {
      proposedTerms: { ...cfg68.terms, fees: { ...cfg68.terms.fees, entryBps: 75n } },
      proposedModules: cfg68.modules, // Active Template v1 verified against RegistryDatum
      proposedGovernance: cfg68.governance,
      executableAfter: NOW_MS + cfg68.governance.timelockDelayMs + 70_000n,
    };
    const { produced: facPropOut } = await execAndRecord(
      adapter,
      "Factory.ProposeUpdate",
      buildProposeUpdateTx({
        configUtxo: facCfgUtxo,
        config: cfg68,
        update: facPending,
        adminSigners: [KP_ADMIN.vkh],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    facCfgUtxo = facPropOut[0]!;
    cfg68 = decodeConfigDatum(facCfgUtxo.datum!);

    const { produced: facExecOut } = await execAndRecord(
      adapter,
      "Lifecycle.ExecuteUpdate(Factory)",
      buildExecuteUpdateTx({
        configUtxo: facCfgUtxo,
        config: cfg68,
        stateUtxo: facStateUtxo,
        state: facState,
        registryRef: regUtxo.ref,
        txLower: facPending.executableAfter + 10_000n,
        txUpper: facPending.executableAfter + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    facCfgUtxo = facExecOut[0]!;
    cfg68 = decodeConfigDatum(facCfgUtxo.datum!);
    facStateUtxo = facExecOut[1]!;
    facState = decodeStateDatum(facStateUtxo.datum!);
    assert.equal(cfg68.configVersion, 2n);
    assert.equal(cfg68.terms.fees.entryBps, 75n);

    const facCloseAfter = facPending.executableAfter + 130_000n + cfg68.terms.maxRequestTtlMs + 60_000n;
    const { produced: facClosingOut } = await execAndRecord(
      adapter,
      "Factory.SetHealth(Closing)",
      buildSetHealthTx({
        config: cfg68,
        configRef: facCfgUtxo.ref,
        stateUtxo: facStateUtxo,
        state: facState,
        newHealth: { kind: "Closing", closeAfter: facCloseAfter, insolvent: false },
        signers: [KP_ADMIN.vkh],
        txLower: facPending.executableAfter + 70_000n,
        txUpper: facPending.executableAfter + 120_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    facStateUtxo = facClosingOut[0]!;

    await execAndRecord(
      adapter,
      "Lifecycle.FinalizeClose(Factory)",
      buildFinalizeCloseTx({
        config: cfg68,
        configUtxo: facCfgUtxo,
        stateUtxo: facStateUtxo,
        metadataUtxo: facMetaUtxo,
        sweepAddress: VK_ADMIN_ADDR,
        adminSigners: [KP_ADMIN.vkh],
        txLower: facCloseAfter + 10_000n,
        txUpper: facCloseAfter + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // 5. Factory-registered CIP-113 InitializeVault (`vault_mint` + `config_guard` + `factory_mint` + `cip113_issuance`)
    const seed113 = mkUtxo(0x12, 0, VK_DEPLOYER_ADDR, mkValue(25_000_000n));
    adapter.registerUtxo(seed113);
    const vault113Script = RIG.instantiateVaultMint(seed113.ref);
    const issuance113Script = RIG.instantiateCip113Issuance(vault113Script.hash);
    const issuance113RefUtxo = RIG.publishScriptRef(issuance113Script);
    adapter.syncRigRefUtxos();

    const preset113 = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuance113Script.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
      enableSyncFallback: true,
    });

    const init113Plan = buildInitializeVaultTx({
      vaultId: vault113Script.hash,
      seedUtxo: seed113,
      terms: preset113.terms,
      modules: preset113.modules,
      governance: preset113.governance,
      factoryRegistration: {
        factoryPolicy,
        templateVersion: 1n,
        registryRef: regUtxo.ref,
        deployerSigner: KP_DEPLOYER.vkh,
      },
      atomicRegistryInsert: true,
      cip113: {
        underlying: RIG.cip113.underlyingContext(),
        share: RIG.cip113.shareContext({ issuanceLogicRef: issuance113RefUtxo.ref }),
      },
      txLower: NOW_MS,
      txUpper: NOW_MS + 60_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const { produced: out113 } = await execAndRecord(adapter, "Genesis.Cip113FactoryVault", init113Plan);
    assert.equal(out113.length, 3); // Config, State, Companion Custody
    const cfg113 = decodeConfigDatum(out113[0]!.datum!);
    assert.equal(cfg113.terms.shareProfile.kind, "Cip113Programmable");
  });
});

// ============================================================================
// Suite 2: Sync Vault (4626) — ADA, NativeAsset (CIP-68), and CIP-113
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 2: Sync Vault (4626)", () => {
  it("executes ADA Sync Deposit -> Mint -> Withdraw -> Redeem through real sync_logic + state_guard + vault_mint", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x20, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const colUser = mkUtxo(0x20, 1, VK_USER_ADDR, mkValue(5_000_000n));
    const userFunds1 = mkUtxo(0x20, 2, VK_USER_ADDR, mkValue(500_000_000n));
    const userFunds2 = mkUtxo(0x20, 3, VK_USER_ADDR, mkValue(500_000_000n));
    adapter.registerUtxos([seed, colUser, userFunds1, userFunds2]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
      managementBps: 100n,
    });

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.AdaSyncStandalone",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(vaultScript.hash, "svADA", { kind: "Ada" }),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // 1. Deposit 100 ADA
    const depPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Deposit", grossAssets: 100_000_000n, minShares: 1n },
      receiver: VK_USER_ADDR,
      userInputs: [userFunds1],
      txLower: NOW_MS + 10_000n,
      txUpper: NOW_MS + 70_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const evalDep = await adapter.buildAndEvaluate(addCollateral(depPlan, colUser));
    const depRec = adapter.evaluations[adapter.evaluations.length - 1]!;
    assertWithinMainnetBudget(depRec);
    BENCHMARKS.set("Sync.Deposit(ADA)", depRec);
    const depApproval = verifyWalletEffects(evalDep, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.syncLogic!],
      expectedMint: { [shareKey]: decodeStateDatum(depPlan.outputs[0]!.datum!).economicSupply },
      allowedSigners: [],
    });
    const signedDep = await adapter.signTx(evalDep);
    await verifySignedWitnessBinding(depApproval, signedDep);
    await adapter.submitTx(signedDep);

    stateUtxo = adapter.getUtxo({ transactionId: evalDep.txBodyHash, outputIndex: 0 })!;
    state = decodeStateDatum(stateUtxo.datum!);
    const userShareUtxo1 = adapter.getUtxo({ transactionId: evalDep.txBodyHash, outputIndex: 1 })!;
    const sharesFromDep = userShareUtxo1.value.assets[shareKey]!;
    assert.ok(sharesFromDep > 0n);

    // 2. Mint 50_000_000_000 exact shares (note: default virtualShares=1000, virtualAssets=1 -> ~1000 shares/asset)
    const mintPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Mint", exactShares: 50_000_000_000n, maxAssets: 200_000_000n },
      receiver: VK_USER_ADDR,
      userInputs: [userFunds2],
      txLower: NOW_MS + 20_000n,
      txUpper: NOW_MS + 80_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const { produced: mintOut } = await execAndRecord(adapter, "Sync.Mint(ADA)", mintPlan);
    stateUtxo = mintOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const userShareUtxo2 = mintOut[1]!;

    // 3. Withdraw 25 ADA exact net assets
    const wdPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Withdraw", netAssets: 25_000_000n, maxShares: 50_000_000_000n },
      receiver: VK_USER_ADDR,
      userInputs: [userShareUtxo2],
      txLower: NOW_MS + 30_000n,
      txUpper: NOW_MS + 90_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const { produced: wdOut } = await execAndRecord(adapter, "Sync.Withdraw(ADA)", wdPlan);
    stateUtxo = wdOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // 4. Redeem sharesFromDep / 2 exact shares
    const redeemPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Redeem", exactShares: sharesFromDep / 2n, minAssets: 1n },
      receiver: VK_USER_ADDR,
      userInputs: [userShareUtxo1],
      txLower: NOW_MS + 40_000n,
      txUpper: NOW_MS + 100_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const { produced: redOut } = await execAndRecord(adapter, "Sync.Redeem(ADA)", redeemPlan);
    state = decodeStateDatum(redOut[0]!.datum!);
    assert.equal(state.sequence, 4n);
  });

  it("executes NativeAsset (CIP-68) Sync Deposit & Redeem through real Plutus V3", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x21, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const userUsdm = mkUtxo(0x21, 1, VK_USER_ADDR, mkValue(10_000_000n, { [USDM_KEY]: 100_000_000n }));
    adapter.registerUtxos([seed, userUsdm]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      shareLabel: "svUSDM",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
    });

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.NativeAssetSync",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(vaultScript.hash, "svUSDM", USDM_ASSET),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    const { produced: depOut } = await execAndRecord(
      adapter,
      "Sync.Deposit(NativeAsset)",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Deposit", grossAssets: 50_000_000n, minShares: 1n },
        receiver: VK_USER_ADDR,
        userInputs: [userUsdm],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = depOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const shareUtxo = depOut[1]!;
    const mintedShares = shareUtxo.value.assets[shareKey]!;

    await execAndRecord(
      adapter,
      "Sync.Redeem(NativeAsset)",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Redeem", exactShares: mintedShares / 2n, minAssets: 1n },
        receiver: VK_USER_ADDR,
        userInputs: [shareUtxo],
        txLower: NOW_MS + 20_000n,
        txUpper: NOW_MS + 80_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });

  it("executes CIP-113 underlying and CIP-113 programmable share sync Deposit, Mint, Withdraw, and Redeem through real Plutus V3", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x22, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const userUsdm1 = mkUtxo(0x22, 1, PLB_USER_ADDR, mkValue(5_000_000n, { [USDM_KEY]: 200_000_000n }));
    const userUsdm2 = mkUtxo(0x22, 2, PLB_USER_ADDR, mkValue(5_000_000n, { [USDM_KEY]: 200_000_000n }));
    const colUser = mkUtxo(0x22, 3, VK_USER_ADDR, mkValue(5_000_000n));
    adapter.registerUtxos([seed, userUsdm1, userUsdm2, colUser]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vaultScript.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();

    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
    });

    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.Cip113Sync",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        atomicRegistryInsert: true,
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );

    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    let custodyUtxo = genOut[2]!;
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // 1. CIP-113 Sync Deposit
    const depPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Deposit", grossAssets: 100_000_000n, minShares: 1n },
      receiver: PLB_USER_ADDR,
      userInputs: [userUsdm1],
      companionCustodyInputs: [custodyUtxo],
      cip113: cip113Ctx,
      txLower: NOW_MS + 10_000n,
      txUpper: NOW_MS + 70_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const evalDep = await adapter.buildAndEvaluate(addCollateral(depPlan, colUser));
    const depRec = adapter.evaluations[adapter.evaluations.length - 1]!;
    assertWithinMainnetBudget(depRec);
    BENCHMARKS.set("Sync.Deposit(CIP-113)", depRec);
    const depApproval = verifyWalletEffects(evalDep, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      cip113PlBaseHashes: [RIG.cip113.protocol.programmableLogicBase],
      allowedWithdrawZeroScripts: [
        MODS.syncLogic!,
        cfg.vaultId,
        RIG.cip113.protocol.programmableLogicGlobal,
        issuanceScript.hash,
        RIG.cip113.transferValidator,
      ],
      expectedMint: { [shareKey]: decodeStateDatum(depPlan.outputs[0]!.datum!).economicSupply },
      allowedSigners: [],
    });
    const signedDep = await adapter.signTx(evalDep);
    await verifySignedWitnessBinding(depApproval, signedDep);
    await adapter.submitTx(signedDep);

    stateUtxo = adapter.getUtxo({ transactionId: evalDep.txBodyHash, outputIndex: 0 })!;
    state = decodeStateDatum(stateUtxo.datum!);
    const userShare1 = adapter.getUtxo({ transactionId: evalDep.txBodyHash, outputIndex: 1 })!;
    custodyUtxo = adapter.getUtxo({ transactionId: evalDep.txBodyHash, outputIndex: 2 })!;

    // 2. CIP-113 Sync Mint (50_000_000_000 shares)
    const { produced: mintOut } = await execAndRecord(
      adapter,
      "Sync.Mint(CIP-113)",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Mint", exactShares: 50_000_000_000n, maxAssets: 200_000_000n },
        receiver: PLB_USER_ADDR,
        userInputs: [userUsdm2],
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 20_000n,
        txUpper: NOW_MS + 80_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = mintOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const userShare2 = mintOut[1]!;
    custodyUtxo = mintOut[2]!;

    // 3. CIP-113 Sync Withdraw
    const { produced: wdOut } = await execAndRecord(
      adapter,
      "Sync.Withdraw(CIP-113)",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Withdraw", netAssets: 20_000_000n, maxShares: 50_000_000_000n },
        receiver: PLB_USER_ADDR,
        userInputs: [userShare2],
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 30_000n,
        txUpper: NOW_MS + 90_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = wdOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    custodyUtxo = wdOut[2]!;

    // 4. CIP-113 Sync Redeem
    const shares1 = userShare1.value.assets[shareKey]!;
    await execAndRecord(
      adapter,
      "Sync.Redeem(CIP-113)",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Redeem", exactShares: shares1 / 2n, minAssets: 1n },
        receiver: PLB_USER_ADDR,
        userInputs: [userShare1],
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 40_000n,
        txUpper: NOW_MS + 100_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });

  it("executes ADA underlying with CIP-113 programmable share sync Deposit and ClaimFeeShares without attaching an unused plBaseRef", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x25, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const userAda = mkUtxo(0x25, 1, VK_USER_ADDR, mkValue(250_000_000n));
    adapter.registerUtxos([seed, userAda]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vaultScript.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();

    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA113",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 500n, // 5% entry fee so ClaimFeeShares has owedFees > 0
      exitBps: 0n,
    });
    const cip113Ctx = {
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.Cip113BranchC",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        atomicRegistryInsert: true,
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // 1. ADA underlying + CIP-113 programmable shares Sync Deposit (VK ADA input -> PLB CIP-113 share output; ZERO PLB inputs spent!)
    const depPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Deposit", grossAssets: 100_000_000n, minShares: 1n },
      receiver: PLB_USER_ADDR,
      userInputs: [userAda],
      cip113: cip113Ctx,
      txLower: NOW_MS + 10_000n,
      txUpper: NOW_MS + 70_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    assert.ok(
      !depPlan.referenceInputs.some((r) => compareOutRef(r, RIG.cip113.plBaseRef) === 0),
      "ADA-to-CIP-113 Deposit must NOT attach unused plBaseRef when no PLB input is spent",
    );
    const { produced: depOut } = await execAndRecord(adapter, "Sync.Deposit(ADA+CIP113Shares)", depPlan);
    stateUtxo = depOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.ok((depOut[1]!.value.assets[shareKey] ?? 0n) > 0n);
    assert.ok(state.fees!.owedFees >= 4_500_000n);

    // 2. ADA underlying + CIP-113 programmable shares CollectFees(ClaimFeeShares) (mints CIP-113 fee shares to PLB_FEE_ADDR; ZERO PLB inputs spent!)
    const feeSharesPlan = buildCollectFeesTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      mode: "ClaimFeeShares",
      amount: 2_000_000n,
      signers: [KP_ADMIN.vkh],
      cip113: cip113Ctx,
      txLower: NOW_MS + 20_000n,
      txUpper: NOW_MS + 80_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    assert.ok(
      !feeSharesPlan.referenceInputs.some((r) => compareOutRef(r, RIG.cip113.plBaseRef) === 0),
      "ADA-to-CIP-113 CollectFees(Shares) must NOT attach unused plBaseRef when no PLB input is spent",
    );
    const { produced: cfOut } = await execAndRecord(adapter, "Admin.CollectFees(Shares,ADA+CIP113)", feeSharesPlan);
    assert.ok((cfOut[1]!.value.assets[shareKey] ?? 0n) > 0n);
  });
});

// ============================================================================
// Suite 3: Async Tier-1 (7540) — Submit, SettleBatch (1/4/8), DeliverClaims, Recovery
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 3: Async Tier-1 (7540) & Recovery", () => {
  it("executes CIP-68 SubmitRequest, SettleBatch (1, 4, and 8 mixed Deposit/Redeem), DeliverClaims (1 & 8), Cancel, Expired, and Malformed Opaque-Body Recovery", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x30, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
      maxBatch: 16,
      enableSyncFallback: false,
    });

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.AdaAsync",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(vaultScript.hash, "svADA", { kind: "Ada" }),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // Helper: submit a deposit request via real buildSubmitRequestTx
    let nextTag = 0x31;
    const submitDeposit = async (
      offered: bigint,
      deliveryMode: DeliveryMode,
      deadline: bigint,
      benchLabel?: string,
    ): Promise<BatchRequestItem> => {
      const tag = nextTag++;
      const funding = mkUtxo(tag, 0, VK_USER_ADDR, mkValue(offered + 10_000_000n));
      adapter.registerUtxo(funding);
      const subPlan = buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: VK_USER_ADDR,
        deadlinePosixMs: deadline,
        kind: "DepositExactGross",
        offered,
        minimumOutput: 1n,
        receiver: VK_USER_ADDR,
        deliveryMode,
        carryLovelace: 2_500_000n,
        settlerFee: 500_000n,
        userInputs: [funding],
        globalRefs: GLOBAL_REFS,
      });
      const evaluated = await adapter.buildAndEvaluate(subPlan);
      if (benchLabel) {
        BENCHMARKS.set(benchLabel, adapter.evaluations[adapter.evaluations.length - 1]!);
      }
      const signed = await adapter.signTx(evaluated);
      await adapter.submitTx(signed);
      const reqUtxo = adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: 0 })!;
      return { requestUtxo: reqUtxo, request: decodeRequestDatum(reqUtxo.datum!) };
    };

    const submitRedeem = async (
      shareUtxo: Utxo,
      offeredShares: bigint,
      deliveryMode: DeliveryMode,
      deadline: bigint,
    ): Promise<BatchRequestItem> => {
      const subPlan = buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: VK_USER_ADDR,
        deadlinePosixMs: deadline,
        kind: "RedeemExactShares",
        offered: offeredShares,
        minimumOutput: 1n,
        receiver: VK_USER_ADDR,
        deliveryMode,
        carryLovelace: 2_500_000n,
        settlerFee: 500_000n,
        userInputs: [shareUtxo],
        globalRefs: GLOBAL_REFS,
      });
      const evaluated = await adapter.buildAndEvaluate(subPlan);
      const signed = await adapter.signTx(evaluated);
      await adapter.submitTx(signed);
      const reqUtxo = adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: 0 })!;
      return { requestUtxo: reqUtxo, request: decodeRequestDatum(reqUtxo.datum!) };
    };

    // 1. SettleBatch (1 item — FundedClaim Deposit) -> DeliverClaims (1 item)
    const req1 = await submitDeposit(
      100_000_000n,
      "FundedClaim",
      NOW_MS + 3_000_000n,
      "Async.SubmitRequest(ADA)",
    );
    const { produced: sb1Out } = await execAndRecord(
      adapter,
      "Async.SettleBatch(1,CIP-68)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: [req1],
        settlerRewardAddress: VK_SETTLER_ADDR,
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = sb1Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const claim1 = sb1Out[1]!;

    const { produced: dc1Out } = await execAndRecord(
      adapter,
      "Async.DeliverClaims(1,CIP-68)",
      buildDeliverClaimsTx({
        claimScriptHash: MODS.claimScript!,
        items: [{ claimUtxo: claim1, receiver: VK_USER_ADDR }],
        globalRefs: GLOBAL_REFS,
      }),
    );
    const deliveredShares1 = dc1Out[0]!;
    const shareBal1 = deliveredShares1.value.assets[shareKey]!;
    assert.ok(shareBal1 > 0n);

    // 2. SettleBatch (4 mixed Deposit/Redeem across FundedClaim + DirectDelivery)
    const r4a = await submitDeposit(40_000_000n, "FundedClaim", NOW_MS + 3_000_000n);
    const r4b = await submitDeposit(30_000_000n, "DirectDelivery", NOW_MS + 3_000_000n);
    const shareSliceA = mkUtxo(0x41, 0, VK_USER_ADDR, mkValue(5_000_000n, { [shareKey]: shareBal1 / 4n }));
    const shareSliceB = mkUtxo(0x41, 1, VK_USER_ADDR, mkValue(5_000_000n, { [shareKey]: shareBal1 / 4n }));
    adapter.registerUtxos([shareSliceA, shareSliceB]);
    const r4c = await submitRedeem(shareSliceA, shareBal1 / 4n, "FundedClaim", NOW_MS + 3_000_000n);
    const r4d = await submitRedeem(shareSliceB, shareBal1 / 4n, "DirectDelivery", NOW_MS + 3_000_000n);

    const { produced: sb4Out } = await execAndRecord(
      adapter,
      "Async.SettleBatch(4,mixed)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: [r4a, r4b, r4c, r4d],
        settlerRewardAddress: VK_SETTLER_ADDR,
        txLower: NOW_MS + 20_000n,
        txUpper: NOW_MS + 80_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = sb4Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // 3. SettleBatch (8 mixed Deposit/Redeem, all FundedClaim so we can benchmark DeliverClaims(8))
    const batch8Items: BatchRequestItem[] = [];
    for (let i = 0; i < 6; i++) {
      batch8Items.push(await submitDeposit(10_000_000n + BigInt(i) * 1_000_000n, "FundedClaim", NOW_MS + 3_000_000n));
    }
    for (let i = 0; i < 2; i++) {
      const su = mkUtxo(0x42 + i, 0, VK_USER_ADDR, mkValue(5_000_000n, { [shareKey]: 5_000_000n }));
      adapter.registerUtxo(su);
      batch8Items.push(await submitRedeem(su, 5_000_000n, "FundedClaim", NOW_MS + 3_000_000n));
    }

    const { produced: sb8Out } = await execAndRecord(
      adapter,
      "Async.SettleBatch(8,mixed)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: batch8Items,
        settlerRewardAddress: VK_SETTLER_ADDR,
        txLower: NOW_MS + 30_000n,
        txUpper: NOW_MS + 90_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = sb8Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // Deliver all 8 claims in one tx (`claim_script`)
    const claim8Items: ClaimDeliveryItem[] = sb8Out
      .slice(1, 9)
      .map((cu) => ({ claimUtxo: cu, receiver: VK_USER_ADDR }));
    await execAndRecord(
      adapter,
      "Async.DeliverClaims(8,CIP-68)",
      buildDeliverClaimsTx({
        claimScriptHash: MODS.claimScript!,
        items: claim8Items,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // 3b. SettleBatch (12 mixed Deposit/Redeem — safe mainnet ceiling test) + DeliverClaims (12 claims)
    const batch12Items: BatchRequestItem[] = [];
    for (let i = 0; i < 9; i++) {
      batch12Items.push(await submitDeposit(5_000_000n + BigInt(i) * 500_000n, "FundedClaim", NOW_MS + 3_000_000n));
    }
    for (let i = 0; i < 3; i++) {
      const su = mkUtxo(0x45 + i, 0, VK_USER_ADDR, mkValue(5_000_000n, { [shareKey]: 2_000_000n }));
      adapter.registerUtxo(su);
      batch12Items.push(await submitRedeem(su, 2_000_000n, "FundedClaim", NOW_MS + 3_000_000n));
    }

    const { produced: sb12Out } = await execAndRecord(
      adapter,
      "Async.SettleBatch(12,mixed)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: batch12Items,
        settlerRewardAddress: VK_SETTLER_ADDR,
        txLower: NOW_MS + 40_000n,
        txUpper: NOW_MS + 100_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = sb12Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const claim12Items: ClaimDeliveryItem[] = sb12Out
      .slice(1, 13)
      .map((cu) => ({ claimUtxo: cu, receiver: VK_USER_ADDR }));
    await execAndRecord(
      adapter,
      "Async.DeliverClaims(12,CIP-68)",
      buildDeliverClaimsTx({
        claimScriptHash: MODS.claimScript!,
        items: claim12Items,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // 3c. Diagnostic 16-item ceiling test: verify UPLC logic passes while mainnet 14M mem limit rejects it,
    // and verify DeliverClaims(16) fits comfortably inside mainnet budget!
    const batch16Items: BatchRequestItem[] = [];
    for (let i = 0; i < 12; i++) {
      batch16Items.push(await submitDeposit(4_000_000n + BigInt(i) * 250_000n, "FundedClaim", NOW_MS + 3_000_000n));
    }
    for (let i = 0; i < 4; i++) {
      const su = mkUtxo(0x49 + i, 0, VK_USER_ADDR, mkValue(5_000_000n, { [shareKey]: 1_000_000n }));
      adapter.registerUtxo(su);
      batch16Items.push(await submitRedeem(su, 1_000_000n, "FundedClaim", NOW_MS + 3_000_000n));
    }
    const sb16Plan = buildSettleBatchTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      items: batch16Items,
      settlerRewardAddress: VK_SETTLER_ADDR,
      txLower: NOW_MS + 50_000n,
      txUpper: NOW_MS + 110_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    // Strict mainnet adapter MUST reject 16-item SettleBatch due to >14M mem ceiling
    await assert.rejects(
      () => adapter.buildAndEvaluate(sb16Plan),
      (err: unknown) => {
        assert.ok(err instanceof AikenUplcEvaluationError);
        assert.ok(err.record.totalMem > MAINNET_MAX_TX_EX_MEM);
        BENCHMARKS.set("Async.SettleBatch(16,mixed,OVER_14M)", err.record);
        return true;
      },
    );
    // Evaluate 16-item SettleBatch with enforceMainnetLimits=false to produce 16 claims for DeliverClaims(16)
    const uncappedAdapter = new UplcTxAdapter({
      rig: RIG,
      utxos: [configUtxo, stateUtxo, ...batch16Items.map((b) => b.requestUtxo)],
      keypairs: ALL_KEYPAIRS,
      networkId: 0,
      slotConfig: SLOT_CFG,
      enforceMainnetLimits: false,
      trackLedgerState: true,
    });
    const eval16 = await uncappedAdapter.buildAndEvaluate(sb16Plan);
    const signed16 = await uncappedAdapter.signTx(eval16);
    await uncappedAdapter.submitTx(signed16);
    const claims16: ClaimDeliveryItem[] = [];
    for (let i = 1; i <= 16; i++) {
      const cu = uncappedAdapter.getUtxo({ transactionId: eval16.txBodyHash, outputIndex: i })!;
      adapter.registerUtxo(cu);
      claims16.push({ claimUtxo: cu, receiver: VK_USER_ADDR });
    }
    await execAndRecord(
      adapter,
      "Async.DeliverClaims(16,CIP-68)",
      buildDeliverClaimsTx({
        claimScriptHash: MODS.claimScript!,
        items: claims16,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // 4. RecoverRequest — Cancel (by controller signature)
    const reqCancel = await submitDeposit(15_000_000n, "FundedClaim", NOW_MS + 3_000_000n);
    await execAndRecord(
      adapter,
      "Recovery.Cancel(CIP-68)",
      buildRecoverRequestTx({
        requestGuardHash: MODS.requestGuard,
        requestUtxo: reqCancel.requestUtxo,
        refundAddress: VK_USER_ADDR,
        mode: "Cancel",
        controllerSigner: KP_USER.vkh,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // 5. RecoverRequest — ExpiryRefund (valid request past deadline)
    const reqExpired = await submitDeposit(15_000_000n, "FundedClaim", NOW_MS + 60_000n);
    await execAndRecord(
      adapter,
      "Recovery.ExpiryRefund(CIP-68)",
      buildRecoverRequestTx({
        requestGuardHash: MODS.requestGuard,
        requestUtxo: reqExpired.requestUtxo,
        refundAddress: VK_USER_ADDR,
        mode: "ExpiryRefund",
        txLower: NOW_MS + 120_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // 6. RecoverRequest — Malformed opaque-body ExpiryRefund (`request_guard.ak` opaque-body carve-out!)
    const malformedHeader: RecoveryHeader = {
      vaultId: cfg.vaultId,
      controller: { kind: "Key", vkh: KP_USER.vkh },
      refundAddress: VK_USER_ADDR,
      deadlinePosixMs: NOW_MS + 60_000n,
    };
    const malformedDatum = pdConstr(DATUM_TAGS.RequestDatum, [
      pdBytes(CVS_MAGIC_HEX),
      pdInt(BigInt(CVS_WIRE_VERSION)),
      encodeRecoveryHeader(malformedHeader),
      pdMap([[pdInt(999n), pdBytes("deadbeef")]]), // Corrupted opaque economic_body!
    ]);
    const malformedReqUtxo = mkUtxo(
      0x4f,
      0,
      { paymentCredential: { type: "Script", hash: MODS.requestGuard }, stakeCredential: null },
      mkValue(12_000_000n),
      malformedDatum,
    );
    adapter.registerUtxo(malformedReqUtxo);

    await execAndRecord(
      adapter,
      "Recovery.OpaqueMalformedExpiry",
      buildRecoverRequestTx({
        requestGuardHash: MODS.requestGuard,
        requestUtxo: malformedReqUtxo,
        refundAddress: VK_USER_ADDR,
        mode: "ExpiryRefund",
        txLower: NOW_MS + 120_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });

  it("executes CIP-113 async SettleBatch, DeliverClaims, and RecoverRequestEscrow for CIP-113 underlying and CIP-113 shares", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x50, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vaultScript.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();

    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
      maxBatch: 8,
      enableSyncFallback: false,
    });

    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.Cip113Async",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        atomicRegistryInsert: true,
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    let custodyUtxo = genOut[2]!;
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // Submit 2 CIP-113 deposit requests (1 FundedClaim + 1 DirectDelivery)
    const submitCip113Dep = async (tag: number, offered: bigint, deliveryMode: DeliveryMode) => {
      const userFunding = mkUtxo(tag, 0, PLB_USER_ADDR, mkValue(10_000_000n, { [USDM_KEY]: offered }));
      adapter.registerUtxo(userFunding);
      const subPlan = buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: PLB_USER_ADDR,
        deadlinePosixMs: NOW_MS + 3_000_000n,
        kind: "DepositExactGross",
        offered,
        minimumOutput: 1n,
        receiver: PLB_USER_ADDR,
        deliveryMode,
        carryLovelace: 2_500_000n,
        settlerFee: 500_000n,
        escrowLovelace: 2_000_000n,
        userInputs: [userFunding],
        cip113: cip113Ctx,
        globalRefs: GLOBAL_REFS,
      });
      const { produced } = await execAndRecord(adapter, `Async.SubmitRequest(CIP-113,${deliveryMode})`, subPlan);
      return {
        requestUtxo: produced[0]!,
        request: decodeRequestDatum(produced[0]!.datum!),
        pairedEscrowUtxo: produced[1]!,
      };
    };

    const depFunded = await submitCip113Dep(0x51, 100_000_000n, "FundedClaim");
    const depDirect = await submitCip113Dep(0x52, 50_000_000n, "DirectDelivery");

    // SettleBatch for CIP-113 underlying + CIP-113 shares (2 deposits: FundedClaim + DirectDelivery)
    const { produced: sbOut } = await execAndRecord(
      adapter,
      "Async.SettleBatch(2,CIP-113-BranchA)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: [depFunded, depDirect],
        settlerRewardAddress: PLB_SETTLER_ADDR,
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = sbOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // Locate Claim UTxO + paired ClaimEscrow UTxO and updated Companion Custody UTxO
    const claimAddrHash = MODS.claimScript!;
    const claimEscrowAddr = claimEscrowAddress(RIG.cip113.protocol.programmableLogicBase, MODS.claimScript!);
    const custodyAddr = companionCustodyAddress(RIG.cip113.protocol.programmableLogicBase, cfg.vaultId);
    const claimUtxo = sbOut.find((u) => u.address.paymentCredential.hash === claimAddrHash)!;
    const pairedClaimEscrow = sbOut.find(
      (u) =>
        u.address.paymentCredential.hash === claimEscrowAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === claimEscrowAddr.stakeCredential!.credential.hash,
    )!;
    custodyUtxo = sbOut.find(
      (u) =>
        u.address.paymentCredential.hash === custodyAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === custodyAddr.stakeCredential!.credential.hash,
    )!;
    assert.ok(claimUtxo && pairedClaimEscrow && custodyUtxo);

    // DeliverClaims (CIP-113 paired Claim + ClaimEscrow)
    const { produced: dcOut } = await execAndRecord(
      adapter,
      "Async.DeliverClaims(1,CIP-113)",
      buildDeliverClaimsTx({
        claimScriptHash: MODS.claimScript!,
        items: [
          {
            claimUtxo,
            pairedEscrowUtxo: pairedClaimEscrow,
            receiver: PLB_USER_ADDR,
          },
        ],
        cip113Protocol: RIG.cip113.protocol,
        cip113Asset: RIG.cip113.shareContext(),
        globalRefs: GLOBAL_REFS,
      }),
    );
    const deliveredShareUtxo = dcOut[0]!;
    const shareBal = deliveredShareUtxo.value.assets[shareKey]!;
    assert.ok(shareBal > 0n);

    // CIP-113 Redeem + SettleBatch (Redeem DirectDelivery)
    const redFunding = mkUtxo(0x53, 0, PLB_USER_ADDR, mkValue(10_000_000n, { [shareKey]: shareBal / 2n }));
    adapter.registerUtxo(redFunding);
    const redSubPlan = buildSubmitRequestTx({
      config: cfg,
      controller: { kind: "Key", vkh: KP_USER.vkh },
      refundAddress: PLB_USER_ADDR,
      deadlinePosixMs: NOW_MS + 3_000_000n,
      kind: "RedeemExactShares",
      offered: shareBal / 2n,
      minimumOutput: 1n,
      receiver: PLB_USER_ADDR,
      deliveryMode: "DirectDelivery",
      carryLovelace: 2_500_000n,
      settlerFee: 500_000n,
      escrowLovelace: 2_000_000n,
      userInputs: [redFunding],
      cip113: cip113Ctx,
      globalRefs: GLOBAL_REFS,
    });
    const { produced: redSubOut } = await execAndRecord(adapter, "Async.SubmitRedeem(CIP-113)", redSubPlan);
    const { produced: redSbOut } = await execAndRecord(
      adapter,
      "Async.SettleBatch(1,CIP-113-Redeem)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: [
          {
            requestUtxo: redSubOut[0]!,
            request: decodeRequestDatum(redSubOut[0]!.datum!),
            pairedEscrowUtxo: redSubOut[1]!,
          },
        ],
        settlerRewardAddress: PLB_SETTLER_ADDR,
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 20_000n,
        txUpper: NOW_MS + 80_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = redSbOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    custodyUtxo = redSbOut.find(
      (u) =>
        u.address.paymentCredential.hash === custodyAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === custodyAddr.stakeCredential!.credential.hash,
    )!;

    // Benchmark 4-item CIP-113 underlying + CIP-113 shares SettleBatch
    const c4a = await submitCip113Dep(0x54, 10_000_000n, "FundedClaim");
    const c4b = await submitCip113Dep(0x55, 11_000_000n, "DirectDelivery");
    const c4c = await submitCip113Dep(0x56, 12_000_000n, "FundedClaim");
    const c4d = await submitCip113Dep(0x57, 13_000_000n, "DirectDelivery");
    const { produced: sb4Cip113Out } = await execAndRecord(
      adapter,
      "Async.SettleBatch(4,CIP-113-BranchA)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: [c4a, c4b, c4c, c4d],
        settlerRewardAddress: PLB_SETTLER_ADDR,
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 30_000n,
        txUpper: NOW_MS + 90_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = sb4Cip113Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // Standalone RecoverRequestEscrow (orphaned CIP-113 companion escrow past deadline)
    const orphanEscrowUtxo = mkUtxo(
      0x59,
      0,
      requestEscrowAddress(RIG.cip113.protocol.programmableLogicBase, MODS.requestGuard),
      mkValue(2_000_000n, { [USDM_KEY]: 10_000_000n }),
      encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: cfg.vaultId,
          controller: { kind: "Key", vkh: KP_USER.vkh },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: NOW_MS + 60_000n,
        },
      }),
    );
    adapter.registerUtxo(orphanEscrowUtxo);

    await execAndRecord(
      adapter,
      "Recovery.RecoverRequestEscrow(CIP-113)",
      buildRecoverRequestEscrowTx({
        requestGuardHash: MODS.requestGuard,
        items: [{ escrowUtxo: orphanEscrowUtxo, refundAddress: PLB_USER_ADDR }],
        mode: "ExpiryRefund",
        cip113Protocol: RIG.cip113.protocol,
        cip113Asset: RIG.cip113.underlyingContext(),
        txLower: NOW_MS + 120_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });

  it("executes CIP-113 async SettleBatch for CIP-113 underlying with CIP-68 default shares", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x5a, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM68",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
      enableSyncFallback: false,
    });
    const cip113Ctx = { underlying: RIG.cip113.underlyingContext() };

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.Cip113BranchB",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(vaultScript.hash, "svUSDM68", USDM_ASSET),
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    const stateUtxo = genOut[1]!;
    const state = decodeStateDatum(stateUtxo.datum!);
    const custodyUtxo = genOut[3]!; // Output 2 is CIP-68 metadata, Output 3 is companion custody!

    const userFunding = mkUtxo(0x5b, 0, PLB_USER_ADDR, mkValue(10_000_000n, { [USDM_KEY]: 80_000_000n }));
    adapter.registerUtxo(userFunding);
    const { produced: subOut } = await execAndRecord(
      adapter,
      "Async.SubmitRequest(CIP-113-BranchB)",
      buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: PLB_USER_ADDR,
        deadlinePosixMs: NOW_MS + 3_000_000n,
        kind: "DepositExactGross",
        offered: 80_000_000n,
        minimumOutput: 1n,
        receiver: VK_USER_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_500_000n,
        settlerFee: 500_000n,
        escrowLovelace: 2_000_000n,
        userInputs: [userFunding],
        cip113: cip113Ctx,
        globalRefs: GLOBAL_REFS,
      }),
    );

    await execAndRecord(
      adapter,
      "Async.SettleBatch(1,CIP-113-BranchB)",
      buildSettleBatchTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        items: [
          {
            requestUtxo: subOut[0]!,
            request: decodeRequestDatum(subOut[0]!.datum!),
            pairedEscrowUtxo: subOut[1]!,
          },
        ],
        settlerRewardAddress: VK_SETTLER_ADDR,
        companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });
});

// ============================================================================
// Suite 4: Admin & Lifecycle — Fees, Reserve, Pause, Health, Insolvency, Config Timelock, Metadata, Close
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 4: Admin, Governance & Lifecycle", () => {
  it("executes CollectFees (underlying and fee shares), TopUpReserve, SetPause, governance updates, UpdateMetadata, SetHealth, Recapitalize, InsolventWipeoutRedeem, and FinalizeClose", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x60, 0, VK_ADMIN_ADDR, mkValue(25_000_000n));
    const userDepositAda = mkUtxo(0x60, 1, VK_USER_ADDR, mkValue(500_000_000n));
    adapter.registerUtxos([seed, userDepositAda]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      pauseAuthority: { kind: "Key", vkh: KP_ADMIN.vkh },
      metadataAuthority: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
      entryBps: 500n, // 5% so fees accrue cleanly on deposit
      exitBps: 0n,
      managementBps: 0n,
      timelockDelayMs: 100_000n,
    });

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.AdminLifecycleVault",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: {
          name: "Admin Vault",
          description: "v1",
          ticker: "svADA",
          decimals: 6,
          logo: "ipfs://admin-v1",
          vaultId: vaultScript.hash,
          underlying: { kind: "Ada" },
          factoryPolicy: null,
        },
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    let configUtxo = genOut[0]!;
    let cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    let metadataUtxo = genOut[2]!;
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // Deposit 200 ADA to accrue 10 ADA owedFees
    const { produced: depOut } = await execAndRecord(
      adapter,
      "Admin.PrepDeposit",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Deposit", grossAssets: 200_000_000n, minShares: 1n },
        receiver: VK_USER_ADDR,
        userInputs: [userDepositAda],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = depOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const userShareUtxo = depOut[1]!;
    assert.ok(state.fees!.owedFees >= 9_000_000n);

    // 1. CollectFees — Cash (ClaimUnderlying, partial claim authorized by admin)
    const { produced: cfCashOut } = await execAndRecord(
      adapter,
      "Admin.CollectFees(Cash)",
      buildCollectFeesTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        mode: "ClaimUnderlying",
        amount: 4_000_000n,
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 20_000n,
        txUpper: NOW_MS + 80_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = cfCashOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // 2. CollectFees — ClaimFeeShares (partial claim authorized by admin)
    const { produced: cfSharesOut } = await execAndRecord(
      adapter,
      "Admin.CollectFees(Shares)",
      buildCollectFeesTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        mode: "ClaimFeeShares",
        amount: 4_000_000n,
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 30_000n,
        txUpper: NOW_MS + 90_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = cfSharesOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const feeShareUtxo = cfSharesOut[1]!;
    assert.ok((feeShareUtxo.value.assets[shareKey] ?? 0n) > 0n);

    // 3. TopUpReserve (permissionless)
    const { produced: topOut } = await execAndRecord(
      adapter,
      "Admin.TopUpReserve",
      buildTopUpReserveTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        addedLovelace: 2_000_000n,
        txLower: NOW_MS + 40_000n,
        txUpper: NOW_MS + 100_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = topOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // 4. SetPause (pause entries for 120s)
    const { produced: pauseOut } = await execAndRecord(
      adapter,
      "Admin.SetPause",
      buildSetPauseTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        newFlags: PAUSE_ENTRY,
        expiresAt: NOW_MS + 300_000n,
        pauseSigners: [KP_ADMIN.vkh],
        txLower: NOW_MS + 50_000n,
        txUpper: NOW_MS + 110_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = pauseOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.pause?.flags, PAUSE_ENTRY);

    // 5. UpdateMetadata (`metadata_guard`)
    const { produced: metaOut } = await execAndRecord(
      adapter,
      "Metadata.UpdateMetadata",
      buildUpdateMetadataTx({
        config: cfg,
        configRef: configUtxo.ref,
        metadataUtxo,
        newMetadata: {
          name: "Admin Vault v2",
          description: "Updated on-chain",
          ticker: "svADA",
          decimals: 6,
          logo: "ipfs://admin-v2",
          vaultId: cfg.vaultId,
          underlying: { kind: "Ada" },
          factoryPolicy: null,
        },
        metadataSigners: [KP_ADMIN.vkh],
        globalRefs: GLOBAL_REFS,
      }),
    );
    metadataUtxo = metaOut[0]!;

    // 6. ProposeUpdate -> CancelUpdate -> ProposeUpdate -> ExecuteUpdate (`config_guard` + `lifecycle_logic`)
    const newTerms: VaultTerms = {
      ...cfg.terms,
      fees: { ...cfg.terms.fees, entryBps: 100n },
    };
    const pending1: PendingConfigUpdate = {
      proposedTerms: newTerms,
      proposedModules: cfg.modules,
      proposedGovernance: cfg.governance,
      executableAfter: NOW_MS + 250_000n,
    };
    const { produced: prop1Out } = await execAndRecord(
      adapter,
      "Config.ProposeUpdate",
      buildProposeUpdateTx({
        configUtxo,
        config: cfg,
        update: pending1,
        adminSigners: [KP_ADMIN.vkh],
        txLower: NOW_MS + 60_000n,
        txUpper: NOW_MS + 120_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    configUtxo = prop1Out[0]!;
    cfg = decodeConfigDatum(configUtxo.datum!);
    assert.ok(cfg.pendingUpdate !== null);

    const { produced: cancelOut } = await execAndRecord(
      adapter,
      "Config.CancelUpdate",
      buildCancelUpdateTx({
        configUtxo,
        config: cfg,
        adminSigners: [KP_ADMIN.vkh],
        globalRefs: GLOBAL_REFS,
      }),
    );
    configUtxo = cancelOut[0]!;
    cfg = decodeConfigDatum(configUtxo.datum!);
    assert.equal(cfg.pendingUpdate, null);

    const pending2: PendingConfigUpdate = {
      proposedTerms: newTerms,
      proposedModules: cfg.modules,
      proposedGovernance: cfg.governance,
      executableAfter: NOW_MS + 300_000n,
    };
    const { produced: prop2Out } = await execAndRecord(
      adapter,
      "Config.ProposeUpdate2",
      buildProposeUpdateTx({
        configUtxo,
        config: cfg,
        update: pending2,
        adminSigners: [KP_ADMIN.vkh],
        txLower: NOW_MS + 70_000n,
        txUpper: NOW_MS + 130_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    configUtxo = prop2Out[0]!;
    cfg = decodeConfigDatum(configUtxo.datum!);

    const { produced: execUpdOut } = await execAndRecord(
      adapter,
      "Lifecycle.ExecuteUpdate",
      buildExecuteUpdateTx({
        configUtxo,
        config: cfg,
        stateUtxo,
        state,
        txLower: NOW_MS + 350_000n,
        txUpper: NOW_MS + 410_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    configUtxo = execUpdOut[0]!;
    cfg = decodeConfigDatum(configUtxo.datum!);
    stateUtxo = execUpdOut[1]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(cfg.configVersion, 2n);
    assert.equal(state.configVersion, 2n);
    assert.equal(cfg.terms.fees.entryBps, 100n);

    // 7. SetHealth -> Impaired -> Recapitalize -> Insolvent -> InsolventWipeoutRedeem -> Closing -> FinalizeClose
    const { produced: impOut } = await execAndRecord(
      adapter,
      "Lifecycle.SetHealth(Impaired)",
      buildSetHealthTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        newHealth: { kind: "Impaired" },
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 420_000n,
        txUpper: NOW_MS + 480_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = impOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.health.kind, "Impaired");

    const donorUtxo = mkUtxo(0x61, 0, VK_ADMIN_ADDR, mkValue(50_000_000n));
    adapter.registerUtxo(donorUtxo);
    const { produced: recapOut } = await execAndRecord(
      adapter,
      "Admin.Recapitalize",
      buildRecapitalizeTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        amount: 5_000_000n,
        donorInputs: [donorUtxo],
        txLower: NOW_MS + 430_000n,
        txUpper: NOW_MS + 490_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = recapOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // Unpause, return Impaired -> Healthy, redeem all shares, then transition to Closing -> FinalizeClose
    const { produced: healthyOut } = await execAndRecord(
      adapter,
      "Lifecycle.SetHealth(Healthy)",
      buildSetHealthTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        newHealth: { kind: "Healthy" },
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 440_000n,
        txUpper: NOW_MS + 500_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = healthyOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.health.kind, "Healthy");

    const userShares = userShareUtxo.value.assets[shareKey]!;
    const feeShares = feeShareUtxo.value.assets[shareKey]!;
    assert.equal(userShares + feeShares, state.economicSupply);

    const { produced: red1Out } = await execAndRecord(
      adapter,
      "Admin.RedeemUserShares",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Redeem", exactShares: userShares, minAssets: 1n },
        receiver: VK_USER_ADDR,
        userInputs: [userShareUtxo],
        txLower: NOW_MS + 450_000n,
        txUpper: NOW_MS + 510_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = red1Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const { produced: red2Out } = await execAndRecord(
      adapter,
      "Admin.RedeemFeeShares",
      buildSyncTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        op: { kind: "Redeem", exactShares: feeShares, minAssets: 1n },
        receiver: VK_FEE_ADDR,
        userInputs: [feeShareUtxo],
        txLower: NOW_MS + 460_000n,
        txUpper: NOW_MS + 520_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = red2Out[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.economicSupply, 0n);

    // Transition to Closing (closeAfter >= txUpper + maxRequestTtlMs!)
    const closeAfter = NOW_MS + 530_000n + cfg.terms.maxRequestTtlMs + 60_000n;
    const { produced: closeHealthOut } = await execAndRecord(
      adapter,
      "Lifecycle.SetHealth(Closing)",
      buildSetHealthTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        newHealth: { kind: "Closing", closeAfter, insolvent: false },
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 470_000n,
        txUpper: NOW_MS + 530_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = closeHealthOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.health.kind, "Closing");

    // FinalizeClose (burns STATE, CONFIG, and CIP-68 metadata ref NFT!)
    await execAndRecord(
      adapter,
      "Lifecycle.FinalizeClose(CIP-68)",
      buildFinalizeCloseTx({
        config: cfg,
        configUtxo,
        stateUtxo,
        metadataUtxo,
        sweepAddress: VK_ADMIN_ADDR,
        adminSigners: [KP_ADMIN.vkh],
        txLower: closeAfter + 10_000n,
        txUpper: closeAfter + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });

  it("executes InsolventWipeoutRedeem (CIP-68 & CIP-113) through real admin_logic", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x63, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed);
    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
    });
    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.InsolventPrep",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(vaultScript.hash, "svADA", { kind: "Ada" }),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    const baseState = decodeStateDatum(genOut[1]!.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    // Construct an Insolvent vault state UTxO (e.g. post-loss wipeout) with 10 ADA residual & 1000 shares
    const insolventState = {
      ...baseState,
      sequence: 5n,
      idleAssets: 10_000_000n,
      economicSupply: 1_000_000n,
      health: { kind: "Insolvent" as const },
    };
    const insolventStateUtxo = mkUtxo(
      0x64,
      0,
      genOut[1]!.address,
      mkValue(insolventState.storageLovelace + insolventState.idleAssets, {
        [assetKey(cfg.vaultId, TOKEN_STATE_HEX)]: 1n,
      }),
      encodeStateDatum(insolventState),
    );
    const userShares = mkUtxo(0x64, 1, VK_USER_ADDR, mkValue(5_000_000n, { [shareKey]: 500_000n }));
    adapter.registerUtxos([insolventStateUtxo, userShares]);

    const { produced: wipeOut } = await execAndRecord(
      adapter,
      "Admin.InsolventWipeoutRedeem(CIP-68)",
      buildInsolventWipeoutRedeemTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo: insolventStateUtxo,
        state: insolventState,
        exactShares: 500_000n,
        receiver: VK_USER_ADDR,
        userInputs: [userShares],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const afterWipe = decodeStateDatum(wipeOut[0]!.datum!);
    assert.equal(afterWipe.economicSupply, 500_000n);
    assert.equal(afterWipe.idleAssets, 5_000_000n);

    // Part B: Actual CIP-113 InsolventWipeoutRedeem (CIP-113 underlying + CIP-113 shares)
    const seed113 = mkUtxo(0x66, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed113);
    const vault113Script = RIG.instantiateVaultMint(seed113.ref);
    const issuance113Script = RIG.instantiateCip113Issuance(vault113Script.hash);
    const issuance113Ref = RIG.publishScriptRef(issuance113Script);
    adapter.syncRigRefUtxos();

    const preset113 = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuance113Script.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
    });
    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuance113Ref.ref }),
    };

    const { produced: gen113Out } = await execAndRecord(
      adapter,
      "Genesis.InsolventCip113Prep",
      buildInitializeVaultTx({
        vaultId: vault113Script.hash,
        seedUtxo: seed113,
        terms: preset113.terms,
        modules: preset113.modules,
        governance: preset113.governance,
        atomicRegistryInsert: true,
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const cfg113Utxo = gen113Out[0]!;
    const cfg113 = decodeConfigDatum(cfg113Utxo.datum!);
    const baseState113 = decodeStateDatum(gen113Out[1]!.datum!);
    const shareAsset113 = shareAssetOf(cfg113.vaultId, cfg113.terms.shareProfile);
    assert.equal(shareAsset113.kind, "NativeAsset");
    const shareKey113 = assetKey(shareAsset113.policy, shareAsset113.name);

    const insolvent113State = {
      ...baseState113,
      sequence: 5n,
      idleAssets: 10_000_000n,
      economicSupply: 1_000_000n,
      health: { kind: "Insolvent" as const },
    };
    const insolvent113StateUtxo = mkUtxo(
      0x67,
      0,
      gen113Out[1]!.address,
      mkValue(insolvent113State.storageLovelace, {
        [assetKey(cfg113.vaultId, TOKEN_STATE_HEX)]: 1n,
      }),
      encodeStateDatum(insolvent113State),
    );
    const insolvent113CustodyUtxo = mkUtxo(
      0x67,
      1,
      companionCustodyAddress(RIG.cip113.protocol.programmableLogicBase, cfg113.vaultId),
      mkValue(2_000_000n, { [USDM_KEY]: insolvent113State.idleAssets }),
    );
    const userShares113 = mkUtxo(
      0x67,
      2,
      PLB_USER_ADDR,
      mkValue(5_000_000n, { [shareKey113]: 500_000n }),
    );
    adapter.registerUtxos([insolvent113StateUtxo, insolvent113CustodyUtxo, userShares113]);

    const { produced: wipe113Out } = await execAndRecord(
      adapter,
      "Admin.InsolventWipeoutRedeem(CIP-113)",
      buildInsolventWipeoutRedeemTx({
        config: cfg113,
        configRef: cfg113Utxo.ref,
        stateUtxo: insolvent113StateUtxo,
        state: insolvent113State,
        exactShares: 500_000n,
        receiver: PLB_USER_ADDR,
        userInputs: [userShares113],
        companionCustodyInputs: [insolvent113CustodyUtxo],
        cip113: cip113Ctx,
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const afterWipe113 = decodeStateDatum(wipe113Out[0]!.datum!);
    assert.equal(afterWipe113.economicSupply, 500_000n);
    assert.equal(afterWipe113.idleAssets, 5_000_000n);
  });

  it("executes CIP-113 FinalizeClose (both without and with optional CIP-68 (100) metadata) with companion custody sweep & UnregisterCredential publish guard", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x65, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vaultScript.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();

    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      timelockDelayMs: 60_000n,
    });
    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Genesis.Cip113ClosePrep",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        atomicRegistryInsert: true,
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    const state = decodeStateDatum(stateUtxo.datum!);
    const custodyUtxo = genOut[2]!;

    // SetHealth -> Closing (closeAfter >= txUpper + maxRequestTtlMs!)
    const closeAfter = NOW_MS + 70_000n + cfg.terms.maxRequestTtlMs + 60_000n;
    const { produced: clOut } = await execAndRecord(
      adapter,
      "Lifecycle.SetHealth(Closing,CIP-113)",
      buildSetHealthTx({
        config: cfg,
        configRef: configUtxo.ref,
        stateUtxo,
        state,
        newHealth: { kind: "Closing", closeAfter, insolvent: false },
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    stateUtxo = clOut[0]!;

    // FinalizeClose (CIP-113 without metadata: no metadataGuard refScript, companion custody sweep + UnregisterCredential)
    await execAndRecord(
      adapter,
      "Lifecycle.FinalizeClose(CIP-113)",
      buildFinalizeCloseTx({
        config: cfg,
        configUtxo,
        stateUtxo,
        companionCustodyInputs: [custodyUtxo],
        sweepAddress: PLB_ADMIN_ADDR,
        adminSigners: [KP_ADMIN.vkh],
        cip113: cip113Ctx,
        txLower: closeAfter + 10_000n,
        txUpper: closeAfter + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );

    // Part B: CIP-113 vault WITH optional (100) CIP-68 metadata UTxO -> FinalizeClose (burns ref NFT + attaches metadataGuard!)
    const seedMeta = mkUtxo(0x68, 0, VK_ADMIN_ADDR, mkValue(25_000_000n));
    adapter.registerUtxo(seedMeta);
    const vaultMetaScript = RIG.instantiateVaultMint(seedMeta.ref);
    const issuanceMetaScript = RIG.instantiateCip113Issuance(vaultMetaScript.hash);
    const issuanceMetaRef = RIG.publishScriptRef(issuanceMetaScript);
    adapter.syncRigRefUtxos();

    const presetMeta = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDMM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceMetaScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      timelockDelayMs: 60_000n,
    });
    const cip113MetaCtx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceMetaRef.ref }),
    };

    const { produced: genMetaOut } = await execAndRecord(
      adapter,
      "Genesis.Cip113WithMetadataPrep",
      buildInitializeVaultTx({
        vaultId: vaultMetaScript.hash,
        seedUtxo: seedMeta,
        terms: presetMeta.terms,
        modules: presetMeta.modules,
        governance: presetMeta.governance,
        metadata: mkCip68Meta(vaultMetaScript.hash, "svUSDMM", USDM_ASSET),
        atomicRegistryInsert: true,
        cip113: cip113MetaCtx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    assert.equal(genMetaOut.length, 4); // Config, State, Optional Metadata, Companion Custody
    const metaCfgUtxo = genMetaOut[0]!;
    const metaCfg = decodeConfigDatum(metaCfgUtxo.datum!);
    const metaUtxo = genMetaOut[2]!;
    const metaCustodyUtxo = genMetaOut[3]!;

    const metaCloseAfter = NOW_MS + 70_000n + metaCfg.terms.maxRequestTtlMs + 60_000n;
    const { produced: metaClOut } = await execAndRecord(
      adapter,
      "Lifecycle.SetHealth(Closing,CIP-113+Meta)",
      buildSetHealthTx({
        config: metaCfg,
        configRef: metaCfgUtxo.ref,
        stateUtxo: genMetaOut[1]!,
        state: decodeStateDatum(genMetaOut[1]!.datum!),
        newHealth: { kind: "Closing", closeAfter: metaCloseAfter, insolvent: false },
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );

    await execAndRecord(
      adapter,
      "Lifecycle.FinalizeClose(CIP-113+Meta)",
      buildFinalizeCloseTx({
        config: metaCfg,
        configUtxo: metaCfgUtxo,
        stateUtxo: metaClOut[0]!,
        metadataUtxo: metaUtxo,
        companionCustodyInputs: [metaCustodyUtxo],
        sweepAddress: PLB_ADMIN_ADDR,
        adminSigners: [KP_ADMIN.vkh],
        cip113: cip113MetaCtx,
        txLower: metaCloseAfter + 10_000n,
        txUpper: metaCloseAfter + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
  });
});

// ============================================================================
// Suite 5: Negative UPLC Tamper Tests (Real Plutus V3 Rejection!)
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 5: Negative UPLC Tamper Tests", () => {
  it("rejects tampered state value, stolen fees, wrong rounding, wrong claimOutputIndex, missing withdraw-zero, unburned beacons, unauthorized cip113_issuance mints, and timelock bypasses in real Plutus V3", async () => {
    const adapter = makeAdapter();
    const seed = mkUtxo(0x70, 0, VK_ADMIN_ADDR, mkValue(25_000_000n));
    const userDeposit = mkUtxo(0x70, 1, VK_USER_ADDR, mkValue(200_000_000n));
    adapter.registerUtxos([seed, userDeposit]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
      entryBps: 500n,
      exitBps: 0n,
      timelockDelayMs: 60_000n,
      enableSyncFallback: true,
    });

    const { produced: genOut } = await execAndRecord(
      adapter,
      "Tamper.Genesis",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(vaultScript.hash, "svADA", { kind: "Ada" }),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const configUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(configUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");

    // Baseline valid deposit plan
    const validDepPlan = buildSyncTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      op: { kind: "Deposit", grossAssets: 100_000_000n, minShares: 1n },
      receiver: VK_USER_ADDR,
      userInputs: [userDeposit],
      txLower: NOW_MS + 10_000n,
      txUpper: NOW_MS + 70_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });

    // NEGATIVE 1: Tampered state output value (steal 1 ADA from vault state UTxO) -> sync_logic rejects!
    const tamperedStateValuePlan: TxPlan = {
      ...validDepPlan,
      intent: "Tamper.StateOutputValue",
      outputs: [
        {
          ...validDepPlan.outputs[0]!,
          value: addAssetToValue(validDepPlan.outputs[0]!.value, { kind: "Ada" }, -1_000_000n),
        },
        ...validDepPlan.outputs.slice(1),
      ],
    };
    const syncWdIdx1 = withdrawIndexOf(tamperedStateValuePlan, MODS.syncLogic!);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(tamperedStateValuePlan),
      `Withdraw[${syncWdIdx1}]`,
      "sync_logic MUST reject state output missing 1 ADA",
    );

    // NEGATIVE 2: Wrong rounding (+1 extra share minted beyond floor) -> sync_logic rejects!
    const origMinted = Object.values(validDepPlan.mints[0]!.tokens)[0]!;
    const origNextState = decodeStateDatum(validDepPlan.outputs[0]!.datum!);
    const badRoundingPlan: TxPlan = {
      ...validDepPlan,
      intent: "Tamper.WrongRounding",
      mints: [
        {
          ...validDepPlan.mints[0]!,
          tokens: { [shareAsset.name]: origMinted + 1n },
        },
      ],
      outputs: [
        {
          ...validDepPlan.outputs[0]!,
          datum: encodeStateDatum({
            ...origNextState,
            economicSupply: origNextState.economicSupply + 1n,
          }),
        },
        {
          ...validDepPlan.outputs[1]!,
          value: addAssetToValue(validDepPlan.outputs[1]!.value, shareAsset, 1n),
        },
      ],
    };
    const syncWdIdx2 = withdrawIndexOf(badRoundingPlan, MODS.syncLogic!);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(badRoundingPlan),
      `Withdraw[${syncWdIdx2}]`,
      "sync_logic MUST reject +1 share rounding violation",
    );

    // NEGATIVE 3: Missing withdraw-zero logic (drop syncLogic withdrawal AND remove syncLogic from
    // referenceInputs so Conway does NOT fail on an unused ref script -> state_guard genuinely rejects!)
    const missingWithdrawPlan: TxPlan = {
      ...validDepPlan,
      intent: "Tamper.MissingWithdrawZero",
      withdrawals: [],
      referenceInputs: validDepPlan.referenceInputs.filter(
        (r) => compareOutRef(r, GLOBAL_REFS.syncLogic!) !== 0,
      ),
    };
    const stateSpendIdx3 = spendIndexOf(missingWithdrawPlan, stateUtxo.ref);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(missingWithdrawPlan),
      `Spend[${stateSpendIdx3}]`,
      "state_guard MUST reject spend without matching withdraw-zero logic script",
    );

    // Execute the legitimate deposit so we have owedFees > 0
    const { produced: depOut } = await execAndRecord(adapter, "Tamper.LegitDeposit", validDepPlan);
    stateUtxo = depOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // NEGATIVE 4: Stolen fees (redirect CollectFees output to attacker address!) -> admin_logic rejects!
    const validFeePlan = buildCollectFeesTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      mode: "ClaimUnderlying",
      amount: 2_000_000n,
      signers: [KP_ADMIN.vkh],
      txLower: NOW_MS + 20_000n,
      txUpper: NOW_MS + 80_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const stolenFeePlan: TxPlan = {
      ...validFeePlan,
      intent: "Tamper.StolenFees",
      outputs: [
        validFeePlan.outputs[0]!,
        {
          ...validFeePlan.outputs[1]!,
          address: VK_USER_ADDR, // Redirected from VK_FEE_ADDR to attacker!
        },
      ],
    };
    const adminWdIdx4 = withdrawIndexOf(stolenFeePlan, MODS.adminLogic);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(stolenFeePlan),
      `Withdraw[${adminWdIdx4}]`,
      "admin_logic MUST reject fee output redirected away from feeRecipient",
    );

    // NEGATIVE 5: Wrong `claimOutputIndex` in SettleBatch -> batch_logic rejects!
    const reqFund = mkUtxo(0x72, 0, VK_USER_ADDR, mkValue(25_000_000n));
    adapter.registerUtxo(reqFund);
    const { produced: reqOut } = await execAndRecord(
      adapter,
      "Tamper.PrepRequest",
      buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: VK_USER_ADDR,
        deadlinePosixMs: NOW_MS + 3_000_000n,
        kind: "DepositExactGross",
        offered: 15_000_000n,
        minimumOutput: 1n,
        receiver: VK_USER_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_500_000n,
        settlerFee: 500_000n,
        userInputs: [reqFund],
        globalRefs: GLOBAL_REFS,
      }),
    );
    const validBatchPlan = buildSettleBatchTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state,
      items: [{ requestUtxo: reqOut[0]!, request: decodeRequestDatum(reqOut[0]!.datum!) }],
      settlerRewardAddress: VK_SETTLER_ADDR,
      txLower: NOW_MS + 30_000n,
      txUpper: NOW_MS + 90_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const wrongClaimIdxPlan: TxPlan = {
      ...validBatchPlan,
      intent: "Tamper.WrongClaimOutputIndex",
      withdrawals: validBatchPlan.withdrawals.map((w) =>
        w.credential.hash === MODS.batchLogic
          ? {
              ...w,
              redeemer: encodeBatchLogicRedeemer({
                magic: CVS_MAGIC_HEX,
                wireVersion: CVS_WIRE_VERSION,
                vaultId: cfg.vaultId,
                stateInputRef: stateUtxo.ref,
                stateOutput: 0,
                entries: [
                  {
                    requestRef: reqOut[0]!.ref,
                    outputIndex: 2, // Points to settler reward output instead of claim output 1!
                    remainderOutput: null,
                    topupLovelace: 0n,
                  },
                ],
                settlerRewardOutput: 2,
              }),
            }
          : w,
      ),
    };
    const batchWdIdx5 = withdrawIndexOf(wrongClaimIdxPlan, MODS.batchLogic!);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(wrongClaimIdxPlan),
      `Withdraw[${batchWdIdx5}]`,
      "batch_logic MUST reject wrong claimOutputIndex",
    );

    // NEGATIVE 6: Unburned STATE beacon on FinalizeClose (keep [refName]: -1n intact to cleanly
    // isolate the missing STATE beacon burn!) -> config_guard rejects!
    const seedClose = mkUtxo(0x75, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seedClose);
    const closeVaultScript = RIG.instantiateVaultMint(seedClose.ref);
    const { produced: closeGen } = await execAndRecord(
      adapter,
      "Tamper.CloseVaultGenesis",
      buildInitializeVaultTx({
        vaultId: closeVaultScript.hash,
        seedUtxo: seedClose,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(closeVaultScript.hash, "svADA", { kind: "Ada" }),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const closeCfgUtxo = closeGen[0]!;
    const closeCfg = decodeConfigDatum(closeCfgUtxo.datum!);
    const closeAfter = NOW_MS + 70_000n + closeCfg.terms.maxRequestTtlMs + 60_000n;
    const { produced: closingStOut } = await execAndRecord(
      adapter,
      "Tamper.SetClosing",
      buildSetHealthTx({
        config: closeCfg,
        configRef: closeCfgUtxo.ref,
        stateUtxo: closeGen[1]!,
        state: decodeStateDatum(closeGen[1]!.datum!),
        newHealth: { kind: "Closing", closeAfter, insolvent: false },
        signers: [KP_ADMIN.vkh],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const validClosePlan = buildFinalizeCloseTx({
      config: closeCfg,
      configUtxo: closeCfgUtxo,
      stateUtxo: closingStOut[0]!,
      metadataUtxo: closeGen[2]!,
      sweepAddress: VK_ADMIN_ADDR,
      adminSigners: [KP_ADMIN.vkh],
      txLower: closeAfter + 10_000n,
      txUpper: closeAfter + 70_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const closeRefName = refNftNameOf(closeCfg.terms.shareProfile);
    const unburnedBeaconPlan: TxPlan = {
      ...validClosePlan,
      intent: "Tamper.UnburnedBeacons",
      mints: [
        {
          ...validClosePlan.mints[0]!,
          tokens: {
            [TOKEN_CONFIG_HEX]: -1n,
            [closeRefName]: -1n, // Keep (100) ref NFT burned to isolate ONLY unburned STATE beacon!
          },
        },
      ],
      outputs: [
        {
          ...validClosePlan.outputs[0]!,
          value: addAssetToValue(
            validClosePlan.outputs[0]!.value,
            { kind: "NativeAsset", policy: closeCfg.vaultId, name: TOKEN_STATE_HEX },
            1n,
          ),
        },
      ],
    };
    const cfgSpendIdx6 = spendIndexOf(unburnedBeaconPlan, closeCfgUtxo.ref);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(unburnedBeaconPlan),
      `Spend[${cfgSpendIdx6}]`,
      "config_guard MUST reject FinalizeClose with unburned STATE beacon",
    );

    // NEGATIVE 7: `cip113_issuance.ak` rejects unauthorized share minting during atomic genesis
    // (carve-out requires ZERO tokens minted under share_policy!) AND without vault STATE spend
    const seed113Tamper = mkUtxo(0x76, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(seed113Tamper);
    const vault113TamperScript = RIG.instantiateVaultMint(seed113Tamper.ref);
    const issuanceTamperScript = RIG.instantiateCip113Issuance(vault113TamperScript.hash);
    const issuanceTamperRef = RIG.publishScriptRef(issuanceTamperScript);
    adapter.syncRigRefUtxos();

    const preset113Tamper = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svTAMP",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceTamperScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
    });
    const cip113TamperCtx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceTamperRef.ref }),
    };
    const shareAsset113Tamper = shareAssetOf(vault113TamperScript.hash, preset113Tamper.terms.shareProfile);
    assert.equal(shareAsset113Tamper.kind, "NativeAsset");

    // 7a: Sneak +1 share mint into atomic genesis InitializeVault -> cip113_issuance rejects!
    const validInit113 = buildInitializeVaultTx({
      vaultId: vault113TamperScript.hash,
      seedUtxo: seed113Tamper,
      terms: preset113Tamper.terms,
      modules: preset113Tamper.modules,
      governance: preset113Tamper.governance,
      atomicRegistryInsert: true,
      cip113: cip113TamperCtx,
      txLower: NOW_MS,
      txUpper: NOW_MS + 60_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const rogueGenesisShareMintPlan: TxPlan = {
      ...validInit113,
      intent: "Tamper.Cip113IssuanceGenesisShareMint",
      mints: [
        ...validInit113.mints,
        {
          policy: RIG.cip113.sharePolicy,
          tokens: { [shareAsset113Tamper.name]: 1_000n },
          redeemer: pdConstr(0, []),
        },
      ],
      outputs: [
        ...validInit113.outputs,
        {
          address: PLB_USER_ADDR,
          value: mkValue(2_000_000n, {
            [assetKey(RIG.cip113.sharePolicy, shareAsset113Tamper.name)]: 1_000n,
          }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
    };
    const issuanceWdIdx7a = withdrawIndexOf(rogueGenesisShareMintPlan, issuanceTamperScript.hash);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(rogueGenesisShareMintPlan),
      `Withdraw[${issuanceWdIdx7a}]`,
      "cip113_issuance MUST reject non-zero share_policy mint during genesis RegistryInsert",
    );

    // 7b: Standalone unauthorized cip113_issuance withdraw-zero without spending vault STATE UTxO
    const rogueStandalonePlan: TxPlan = {
      intent: "Tamper.Cip113IssuanceStandalone",
      inputs: [seed113Tamper],
      referenceInputs: [issuanceTamperRef.ref],
      outputs: [
        {
          address: PLB_USER_ADDR,
          value: mkValue(18_000_000n, {
            [assetKey(RIG.cip113.sharePolicy, shareAsset113Tamper.name)]: 1_000n,
          }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      mints: [
        {
          policy: RIG.cip113.sharePolicy,
          tokens: { [shareAsset113Tamper.name]: 1_000n },
          redeemer: pdConstr(0, []),
        },
      ],
      withdrawals: [
        {
          credential: { type: "Script", hash: issuanceTamperScript.hash },
          lovelace: 0n,
          redeemer: pdConstr(0, []),
        },
      ],
      spendRedeemers: [],
      requiredSigners: [KP_ADMIN.vkh],
      certificates: [],
      validityRange: { validFrom: NOW_MS, validTo: NOW_MS + 60_000n },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };
    const issuanceWdIdx7b = withdrawIndexOf(rogueStandalonePlan, issuanceTamperScript.hash);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(rogueStandalonePlan),
      `Withdraw[${issuanceWdIdx7b}]`,
      "cip113_issuance MUST reject unauthorized standalone share mint without STATE spend",
    );

    // NEGATIVE 8: Timelock bypass — attempt ExecuteUpdate with validityRange BEFORE executableAfter!
    const tlSeed = mkUtxo(0x77, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    adapter.registerUtxo(tlSeed);
    const tlVaultScript = RIG.instantiateVaultMint(tlSeed.ref);
    const { produced: tlGen } = await execAndRecord(
      adapter,
      "Tamper.TimelockGenesis",
      buildInitializeVaultTx({
        vaultId: tlVaultScript.hash,
        seedUtxo: tlSeed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: mkCip68Meta(tlVaultScript.hash, "svADA", { kind: "Ada" }),
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const tlCfg0Utxo = tlGen[0]!;
    const tlCfg0 = decodeConfigDatum(tlCfg0Utxo.datum!);
    const tlStateUtxo = tlGen[1]!;
    const tlState = decodeStateDatum(tlStateUtxo.datum!);
    const executableAfter = NOW_MS + 300_000n;
    const { produced: tlPropOut } = await execAndRecord(
      adapter,
      "Tamper.TimelockPropose",
      buildProposeUpdateTx({
        configUtxo: tlCfg0Utxo,
        config: tlCfg0,
        update: {
          proposedTerms: { ...tlCfg0.terms, fees: { ...tlCfg0.terms.fees, entryBps: 100n } },
          proposedModules: tlCfg0.modules,
          proposedGovernance: tlCfg0.governance,
          executableAfter,
        },
        adminSigners: [KP_ADMIN.vkh],
        txLower: NOW_MS + 10_000n,
        txUpper: NOW_MS + 70_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const tlCfgPendingUtxo = tlPropOut[0]!;
    const tlCfgPending = decodeConfigDatum(tlCfgPendingUtxo.datum!);
    const validExecPlan = buildExecuteUpdateTx({
      configUtxo: tlCfgPendingUtxo,
      config: tlCfgPending,
      stateUtxo: tlStateUtxo,
      state: tlState,
      txLower: executableAfter + 10_000n,
      txUpper: executableAfter + 70_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const prematureExecPlan: TxPlan = {
      ...validExecPlan,
      intent: "Tamper.TimelockBypass",
      validityRange: {
        validFrom: executableAfter - 60_000n, // Strictly BEFORE executableAfter!
        validTo: executableAfter - 10_000n,
      },
    };
    const lifecycleWdIdx8 = withdrawIndexOf(prematureExecPlan, MODS.lifecycleLogic);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(prematureExecPlan),
      `Withdraw[${lifecycleWdIdx8}]`,
      "lifecycle_logic MUST reject ExecuteUpdate before pendingUpdate.executableAfter",
    );
  });
});

// ============================================================================
// Suite 6: Real-UPLC Closed-Loop Keeper E2E (@cvs/indexer + @cvs/client + @cvs/keeper + UplcTxAdapter)
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 6: Closed-Loop Keeper Pipeline", () => {
  it("runs @cvs/indexer + @cvs/client + KeeperRunner (SettleBatchWorker + ClaimDeliveryWorker + ExpiryRecoveryWorker) backed by real Plutus V3 UPLC", async () => {
    const adapter = makeAdapter();
    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({
      db,
      networkId: 0,
      networkMagic: 1,
      slotConfig: SLOT_CFG,
      trackAllVaults: true,
      maxReadyLagSlots: 20,
    });
    const router = createIndexerRouter(ingestor, { serverVersion: "0.1.0-uplc-e2e" });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: createFetchHandler(router),
    });

    // 1. Genesis of CIP-113 async vault (real Plutus V3)
    const seed = mkUtxo(0x80, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const keeperCol = mkUtxo(0x80, 1, VK_SETTLER_ADDR, mkValue(5_000_000n));
    adapter.registerUtxos([seed, keeperCol]);

    const vaultScript = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vaultScript.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();

    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: USDM_ASSET,
      underlyingCip113: RIG.cip113.protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy,
        protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash,
        transferValidator: RIG.cip113.transferValidator,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 0n,
      exitBps: 0n,
      enableSyncFallback: false,
    });

    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };

    const { signed: signedGen, produced: genOut } = await execAndRecord(
      adapter,
      "KeeperE2E.Genesis",
      buildInitializeVaultTx({
        vaultId: vaultScript.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        atomicRegistryInsert: true,
        cip113: cip113Ctx,
        txLower: NOW_MS,
        txUpper: NOW_MS + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const cfg = decodeConfigDatum(genOut[0]!.datum!);
    let slot = Number((NOW_MS - SLOT_CFG.zeroTimeMs) / SLOT_CFG.slotLengthMs + SLOT_CFG.zeroSlot);

    await ingestor.applyBlock({
      slot,
      blockHash: "b1".repeat(32),
      height: 1,
      transactions: [signedToChainTx(signedGen)],
    });

    // 2. Submit 2 user requests: one active (FundedClaim) and one short-deadline (for ExpiryRecoveryWorker)
    const userUtxo1 = mkUtxo(0x81, 0, PLB_USER_ADDR, mkValue(10_000_000n, { [USDM_KEY]: 100_000_000n }));
    const userUtxo2 = mkUtxo(0x82, 0, PLB_USER_ADDR, mkValue(10_000_000n, { [USDM_KEY]: 25_000_000n }));
    adapter.registerUtxos([userUtxo1, userUtxo2]);

    const { signed: signedReq1 } = await execAndRecord(
      adapter,
      "KeeperE2E.SubmitActive",
      buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: PLB_USER_ADDR,
        deadlinePosixMs: NOW_MS + 3_000_000n,
        kind: "DepositExactGross",
        offered: 100_000_000n,
        minimumOutput: 1n,
        receiver: PLB_USER_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_500_000n,
        settlerFee: 1_000_000n,
        escrowLovelace: 2_000_000n,
        userInputs: [userUtxo1],
        cip113: cip113Ctx,
        globalRefs: GLOBAL_REFS,
      }),
    );
    const { signed: signedReq2 } = await execAndRecord(
      adapter,
      "KeeperE2E.SubmitExpiring",
      buildSubmitRequestTx({
        config: cfg,
        controller: { kind: "Key", vkh: KP_USER.vkh },
        refundAddress: PLB_USER_ADDR,
        deadlinePosixMs: NOW_MS + 100_000n,
        kind: "DepositExactGross",
        offered: 25_000_000n,
        minimumOutput: 1n,
        receiver: PLB_USER_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_500_000n,
        settlerFee: 1_000_000n,
        escrowLovelace: 2_000_000n,
        userInputs: [userUtxo2],
        cip113: cip113Ctx,
        globalRefs: GLOBAL_REFS,
      }),
    );

    slot += 20;
    await ingestor.applyBlock({
      slot,
      blockHash: "b2".repeat(32),
      height: 2,
      transactions: [signedToChainTx(signedReq1), signedToChainTx(signedReq2)],
    });

    // Advance chain time past req2's deadline (+150s) while req1 remains active (+3000s)
    const keeperNowMs = NOW_MS + 150_000n;
    slot = Number((keeperNowMs - SLOT_CFG.zeroTimeMs) / SLOT_CFG.slotLengthMs + SLOT_CFG.zeroSlot);
    await ingestor.applyBlock({
      slot,
      blockHash: "b3".repeat(32),
      height: 3,
      transactions: [],
    });

    const events: KeeperTelemetryEvent[] = [];
    const keeper = new KeeperRunner({
      client,
      adapter,
      wallet: {
        signerAddress: VK_SETTLER_ADDR,
        settlerRewardAddress: VK_SETTLER_ADDR,
        userCredentials: [VK_SETTLER_ADDR.paymentCredential],
        cip113PlBaseHashes: [RIG.cip113.protocol.programmableLogicBase],
        networkId: 0,
        slotConfig: SLOT_CFG,
      },
      vaults: [
        {
          vaultId: cfg.vaultId,
          config: cfg,
          globalRefs: GLOBAL_REFS,
          cip113: cip113Ctx,
          minSettlerProfitLovelace: 1_000_000n,
          validityWindowMs: 120_000n,
        },
      ],
      nowMs: () => keeperNowMs,
      onEvent: (ev) => events.push(ev),
    });

    // 3. Tick 1: SettleBatchWorker settles active req1 + ExpiryRecoveryWorker refunds expired req2 (REAL Plutus V3!)
    const beforeTick1 = adapter.submitted.length;
    const evalsBeforeTick1 = adapter.evaluations.length;
    const tick1 = await keeper.runOnce();
    assert.equal(tick1.circuitBreakerOpen, false);
    assert.equal(
      tick1.settled[0]?.kind,
      "submitted",
      `Expected SettleBatch submitted, got ${JSON.stringify(tick1, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`,
    );
    assert.equal(tick1.settled[0]?.itemCount, 1);
    assert.equal(
      tick1.recoveries[0]?.kind,
      "submitted",
      `Expected ExpiryRecovery submitted, got ${JSON.stringify(tick1.recoveries, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`,
    );
    assert.equal(tick1.recoveries[0]?.itemCount, 1);

    const tick1Submitted = adapter.submitted.slice(beforeTick1);
    assert.equal(tick1Submitted.length, 2);
    const tick1Evals = adapter.evaluations.slice(evalsBeforeTick1);
    for (const ev of tick1Evals) {
      assertWithinMainnetBudget(ev);
      BENCHMARKS.set(`KeeperE2E.${ev.label}`, ev);
    }

    slot += 10;
    await ingestor.applyBlock({
      slot,
      blockHash: "b4".repeat(32),
      height: 4,
      transactions: tick1Submitted.map(signedToChainTx),
    });

    // 4. Tick 2: ClaimDeliveryWorker delivers the unclaimed CIP-113 FundedClaim (REAL Plutus V3!)
    const beforeTick2 = adapter.submitted.length;
    const evalsBeforeTick2 = adapter.evaluations.length;
    const tick2 = await keeper.runOnce();
    assert.equal(
      tick2.claims[0]?.kind,
      "submitted",
      `Expected ClaimDelivery submitted, got ${JSON.stringify(tick2.claims, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`,
    );
    assert.equal(tick2.claims[0]?.itemCount, 1);

    const tick2Submitted = adapter.submitted.slice(beforeTick2);
    assert.equal(tick2Submitted.length, 1);
    for (const ev of adapter.evaluations.slice(evalsBeforeTick2)) {
      assertWithinMainnetBudget(ev);
      BENCHMARKS.set(`KeeperE2E.${ev.label}`, ev);
    }

    slot += 10;
    await ingestor.applyBlock({
      slot,
      blockHash: "b5".repeat(32),
      height: 5,
      transactions: tick2Submitted.map(signedToChainTx),
    });

    // 5. Verify indexer converged: 0 open requests, 0 unclaimed claims, sequence == 1, idleAssets == 100_000_000
    const finalVault = await client.getVault(cfg.vaultId);
    assert.equal(finalVault.basis.sequence, "1");
    assert.equal(finalVault.state.idleAssets, "100000000");
    const remReqs = await client.listRequests(cfg.vaultId, { status: "open" });
    assert.equal(remReqs.items.length, 0);
    const remClaims = await client.listClaims(cfg.vaultId, { status: "unclaimed" });
    assert.equal(remClaims.items.length, 0);

    if (process.env.BENCH_DUMP === "1") {
      const rows = [...BENCHMARKS.entries()].map(([name, rec]) => ({
        name,
        mem: rec.totalMem.toString(),
        memPct: ((Number(rec.totalMem) / Number(MAINNET_MAX_TX_EX_MEM)) * 100).toFixed(2) + "%",
        steps: rec.totalSteps.toString(),
        stepsPct: ((Number(rec.totalSteps) / Number(MAINNET_MAX_TX_EX_STEPS)) * 100).toFixed(2) + "%",
        txBytes: rec.txBytes,
        redeemers: rec.redeemers.length,
      }));
      console.log("\n=== UPLC_BENCHMARKS_JSON ===");
      console.log(JSON.stringify(rows, null, 2));
      console.log("=== END_UPLC_BENCHMARKS_JSON ===");
    }
  });
});

// ============================================================================
// Evaluator & Adapter Guardrail Invariants
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Evaluator and Adapter Guardrails", () => {
  it("validates evaluator inputs fail-closed for slotLengthMs, scriptOverrides, duplicate UTxOs, and reference-script CBOR hashes", async () => {
    assert.throws(
      () => new AikenUplcEvaluator({ slotConfig: { ...SLOT_CFG, slotLengthMs: 0n } }),
      /slotLengthMs must be > 0/,
    );
    assert.throws(
      () => new AikenUplcEvaluator({ scriptOverrides: { nothex: "aa".repeat(28) } }),
      /invalid scriptOverride/,
    );

    const adapter = makeAdapter();
    const u1 = mkUtxo(0x90, 0, VK_USER_ADDR, mkValue(10_000_000n));
    adapter.registerUtxo(u1);
    const simplePlan: TxPlan = {
      intent: "Guardrail.SimpleSend",
      inputs: [u1],
      referenceInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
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
    const ev = await adapter.buildAndEvaluate(simplePlan);

    // Conflicting duplicate OutputReference in resolvedUtxos
    const evaluator = new AikenUplcEvaluator({ slotConfig: SLOT_CFG });
    const u1Conflict = { ...u1, value: mkValue(9_000_000n) };
    assert.throws(
      () =>
        evaluator.evaluate({
          label: "DupConflict",
          txHex: ev.txHex,
          networkId: 0,
          resolvedUtxos: [u1, u1Conflict],
        }),
      (err: unknown) =>
        err instanceof AikenUplcEvaluationError && /Conflicting duplicate resolved UTxO/.test(err.message),
    );

    // Missing referenceScriptCbor when referenceScriptHash != null
    const badRefNoCbor: Utxo = { ...u1, referenceScriptHash: "aa".repeat(28) };
    assert.throws(
      () =>
        evaluator.evaluate({
          label: "MissingRefCbor",
          txHex: ev.txHex,
          networkId: 0,
          resolvedUtxos: [badRefNoCbor],
        }),
      (err: unknown) =>
        err instanceof AikenUplcEvaluationError && /without referenceScriptCbor/.test(err.message),
    );

    // Mismatched referenceScriptCbor hash
    const dummyScript = makeAlwaysSucceedsV3Script(999n);
    const badRefHash: Utxo = {
      ...u1,
      referenceScriptHash: "bb".repeat(28),
      referenceScriptCbor: dummyScript.compiledCodeHex,
    };
    assert.throws(
      () =>
        evaluator.evaluate({
          label: "BadRefHash",
          txHex: ev.txHex,
          networkId: 0,
          resolvedUtxos: [badRefHash],
        }),
      (err: unknown) =>
        err instanceof AikenUplcEvaluationError && /Reference script hash mismatch/.test(err.message),
    );

    // registerScript hash verification
    assert.throws(
      () => adapter.registerScript("cc".repeat(28), dummyScript.compiledCodeHex),
      /script hash mismatch/,
    );
  });

  it("enforces Conway PV10 DisjointRefInputs, tracked double-spend and duplicate-submit rejection, reference-script preservation, and merged mint/cert normalization", async () => {
    const adapter = makeAdapter([], true);
    const u1 = mkUtxo(0x91, 0, VK_USER_ADDR, mkValue(20_000_000n));
    const u2 = mkUtxo(0x91, 1, VK_USER_ADDR, mkValue(15_000_000n));
    adapter.registerUtxos([u1, u2]);

    // Conway PV10 DisjointRefInputs (inputs ∩ referenceInputs != ∅)
    const overlapPlan: TxPlan = {
      intent: "Guardrail.Overlap",
      inputs: [u1],
      referenceInputs: [u1.ref],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(19_650_000n), datum: null, referenceScriptHash: null }],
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
    await assert.rejects(() => adapter.buildAndEvaluate(overlapPlan), /DisjointRefInputs/);

    // Publish a Plutus V3 ref-script output -> applySignedTxToLedger preserves referenceScriptCbor
    const customScript = makeAlwaysSucceedsV3Script(777n);
    adapter.registerAppliedScript(customScript);
    const publishPlan: TxPlan = {
      ...overlapPlan,
      intent: "Guardrail.PublishRefScript",
      referenceInputs: [],
      outputs: [
        {
          address: VK_USER_ADDR,
          value: mkValue(19_650_000n),
          datum: null,
          referenceScriptHash: customScript.hash,
        },
      ],
    };
    const evPub = await adapter.buildAndEvaluate(publishPlan);
    const signedPub = await adapter.signTx(evPub);
    await adapter.submitTx(signedPub);

    const trackedPubOut = adapter.getUtxo({ transactionId: evPub.txBodyHash, outputIndex: 0 });
    assert.ok(trackedPubOut);
    assert.equal(trackedPubOut.referenceScriptHash, customScript.hash);
    assert.equal(trackedPubOut.referenceScriptCbor, customScript.compiledCodeHex);

    // Duplicate submitTx rejected
    await assert.rejects(() => adapter.submitTx(signedPub), /duplicate transaction submission/);

    // Double-spend of already-spent u1 rejected in buildAndEvaluate
    await assert.rejects(() => adapter.buildAndEvaluate(publishPlan), /not unspent in tracked ledger state/);

    // Canceling net-zero mints & duplicate RegisterCredential certs produce 0 redeemers and 1 cert
    const cancelingMintAndDupCertPlan: TxPlan = {
      intent: "Guardrail.MergedMintZeroAndDupCert",
      inputs: [u2],
      referenceInputs: [],
      outputs: [{ address: VK_USER_ADDR, value: mkValue(14_650_000n), datum: null, referenceScriptHash: null }],
      mints: [
        { policy: customScript.hash, tokens: { aa: 5n }, redeemer: pdConstr(0, []) },
        { policy: customScript.hash, tokens: { aa: -5n }, redeemer: pdConstr(0, []) },
      ],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [
        { kind: "RegisterCredential", credential: { type: "Script", hash: customScript.hash } },
        { kind: "RegisterCredential", credential: { type: "Script", hash: customScript.hash } },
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
    const evZero = await adapter.buildAndEvaluate(cancelingMintAndDupCertPlan);
    assert.equal(evZero.plan.certificates.length, 1);
    assert.equal(Object.keys(evZero.exUnits).length, 0);

    // Net non-zero merged mints (+5 + -2 = +3) + duplicate UnregisterCredential certs +
    // providedScripts already satisfied by trackedPubOut reference input (excluded without unused-script error!)
    const mergedNonZeroMintAndDupCertPlan: TxPlan = {
      intent: "Guardrail.MergedMintNonZeroAndRefProvided",
      inputs: [u2],
      referenceInputs: [trackedPubOut.ref],
      outputs: [
        {
          address: VK_USER_ADDR,
          value: mkValue(14_650_000n, { [assetKey(customScript.hash, "aa")]: 3n }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      mints: [
        { policy: customScript.hash, tokens: { aa: 5n }, redeemer: pdConstr(0, []) },
        { policy: customScript.hash, tokens: { aa: -2n }, redeemer: pdConstr(0, []) },
      ],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [
        {
          kind: "UnregisterCredential",
          credential: { type: "Script", hash: customScript.hash },
          redeemer: pdConstr(0, []),
        },
        {
          kind: "UnregisterCredential",
          credential: { type: "Script", hash: customScript.hash },
          redeemer: pdConstr(0, []),
        },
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
      providedScripts: [customScript.compiledCodeHex], // Already provided by trackedPubOut -> must be excluded!
    };
    const evNorm = await adapter.buildAndEvaluate(mergedNonZeroMintAndDupCertPlan);
    assert.equal(evNorm.plan.certificates.length, 1);
    assert.ok(evNorm.exUnits["mint:0"] && evNorm.exUnits["mint:0"].mem > 0n);
    assert.ok(evNorm.exUnits["cert:0"] && evNorm.exUnits["cert:0"].mem > 0n);
  });

  it("rejects a metadataUtxo that is not locked at config.modules.metadataGuard in buildFinalizeCloseTx", () => {
    const dummySeed = mkUtxo(0x92, 0, VK_ADMIN_ADDR, mkValue(20_000_000n));
    const vaultScript = RIG.instantiateVaultMint(dummySeed.ref);
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN.vkh },
      feeRecipient: VK_FEE_ADDR,
    });
    const initPlan = buildInitializeVaultTx({
      vaultId: vaultScript.hash,
      seedUtxo: dummySeed,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      metadata: mkCip68Meta(vaultScript.hash, "svADA", { kind: "Ada" }),
      txLower: NOW_MS,
      txUpper: NOW_MS + 60_000n,
      slotConfig: SLOT_CFG,
      globalRefs: GLOBAL_REFS,
    });
    const cfg = decodeConfigDatum(initPlan.outputs[0]!.datum!);
    const fakeCfgUtxo = mkUtxo(0x92, 1, initPlan.outputs[0]!.address, initPlan.outputs[0]!.value, initPlan.outputs[0]!.datum);
    const fakeStateUtxo = mkUtxo(0x92, 2, initPlan.outputs[1]!.address, initPlan.outputs[1]!.value, initPlan.outputs[1]!.datum);
    const badMetaUtxo = mkUtxo(0x92, 3, VK_USER_ADDR, initPlan.outputs[2]!.value, initPlan.outputs[2]!.datum);

    assert.throws(
      () =>
        buildFinalizeCloseTx({
          config: cfg,
          configUtxo: fakeCfgUtxo,
          stateUtxo: fakeStateUtxo,
          metadataUtxo: badMetaUtxo,
          sweepAddress: VK_ADMIN_ADDR,
          adminSigners: [KP_ADMIN.vkh],
          txLower: NOW_MS + 100_000n,
          txUpper: NOW_MS + 160_000n,
          slotConfig: SLOT_CFG,
          globalRefs: GLOBAL_REFS,
        }),
      /metadataUtxo is not locked at config\.modules\.metadataGuard/,
    );
  });
});
