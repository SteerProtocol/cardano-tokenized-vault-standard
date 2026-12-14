// Shared End-to-End CVS-WIRE-3 Deployment + Protocol + Ogmios ChainSync + Keeper Runner.
// Supports:
// - `mode: "uplc"`: 100% real Plutus V3 UPLC (`UplcTxAdapter` + `CvsBlueprintRig`) + local `ws`
//   Ogmios v6 ChainSync server (`OgmiosWsTestServer`) + real `OgmiosChainSyncAdapter` +
//   `CvsBlockIngestor` + `CvsClient` + `KeeperRunner` (`SettleBatchWorker`, `ClaimDeliveryWorker`,
//   `ExpiryRecoveryWorker`) + live `rollBackward` reorg & fork recovery!
// - `mode: "live"`: live `@blaze-cardano/sdk` (`createLiveBlazeTxAdapter`) + live Ogmios v6
//   (`createOgmiosLiveHelper` / `OgmiosChainSyncAdapter`) against Preview/Preprod/Yaci DevKit.

import { existsSync, readFileSync } from "node:fs";
import {
  bytesToHex,
  utf8ToBytes,
  type Address,
  type Hash28,
  type Hash32,
  type OutputReference,
  type StateDatum,
} from "@cvs/core";
import {
  applyCip113Issuance,
  applyVaultMint,
  decodeStateDatum,
  loadCvsBlueprint,
  type CvsBlueprintIndex,
} from "@cvs/schemas";
import {
  assetKey,
  buildFinalizeCloseTx,
  buildSetHealthTx,
  buildSubmitRequestTx,
  buildSyncTx,
  createMockEd25519Keypair,
  mkValue,
  posixMsToSlot,
  shareAssetOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type CardanoNetworkId,
  type GlobalReferenceScripts,
  type SignedTx,
  type SlotConfig,
  type TxPlan,
  type Utxo,
  type WalletVerificationContext,
} from "@cvs/tx";
import { CvsClient } from "@cvs/client";
import {
  CvsBlockIngestor,
  CvsIndexerDb,
  OgmiosChainSyncAdapter,
  createFetchHandler,
  createIndexerRouter,
  type OgmiosSyncStepOutcome,
} from "@cvs/indexer";
import { KeeperRunner } from "@cvs/keeper";
import { CvsBlueprintRig, UplcTxAdapter } from "@cvs/testing";
import {
  createLiveBlazeTxAdapter,
  loadLiveDeployEnv,
  slotConfigForNetwork,
  type LiveDeployEnvConfig,
} from "./blaze-live.ts";
import { CvsDeployer, toGlobalReferenceScripts } from "./deployer.ts";
import {
  computeBlueprintHash,
  extractBlueprintCompilerVersion,
  loadManifest,
  networkIdForDeploymentNetwork,
  verifyManifestAgainstBlueprint,
  verifyManifestOnChain,
  type DeploymentManifestV1,
  type DeploymentNetwork,
} from "./manifest.ts";
import { OgmiosWsTestServer } from "./ogmios-ws-server.ts";

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export interface RunCvsE2eScenarioOptions {
  readonly mode: "uplc" | "live";
  readonly blueprintPath?: string | URL;
  readonly manifestPath?: string;
  readonly network?: DeploymentNetwork;
  readonly envConfig?: LiveDeployEnvConfig;
}

export interface E2eTxEvidence {
  readonly phase: string;
  readonly label: string;
  readonly txHash: Hash32;
  readonly txBytes: number;
  readonly totalMem: string;
  readonly totalSteps: string;
}

export interface CvsE2eEvidenceReport {
  readonly mode: "uplc" | "live";
  readonly network: DeploymentNetwork;
  readonly passed: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly manifest: {
    readonly blueprintHash: Hash32;
    readonly compilerVersion: string;
    readonly globalRefScriptCount: number;
    readonly registeredWithdrawScriptCount: number;
    readonly factoryPolicy: Hash28 | null;
    readonly vaultIds: readonly Hash28[];
  };
  readonly idempotentResumeVerified: boolean;
  readonly manifestBlueprintVerified: boolean;
  readonly manifestOnChainVerified: boolean;
  readonly transactions: readonly E2eTxEvidence[];
  readonly totals: {
    readonly txCount: number;
    readonly totalMem: string;
    readonly totalSteps: string;
  };
  readonly indexer: {
    readonly latestSlot: number;
    readonly latestHeight: number;
    readonly indexedVaultCount: number;
    readonly healthLiveOk: boolean;
    readonly healthReadyOk: boolean;
  };
  readonly keeper: {
    readonly settledCount: number;
    readonly claimsDeliveredCount: number;
    readonly expiredRecoveredCount: number;
  };
  readonly reorgVerified: boolean;
  readonly finalManifest: DeploymentManifestV1;
}

// ----------------------------------------------------------------------------
// Internal Helpers
// ----------------------------------------------------------------------------

const DEFAULT_PLUTUS_JSON_URL = new URL("../../../contracts/plutus.json", import.meta.url);

function loadBlueprintFile(pathOrUrl?: string | URL): {
  readonly rawJson: string;
  readonly blueprint: CvsBlueprintIndex;
  readonly blueprintHash: Hash32;
  readonly compilerVersion: string;
} {
  const target = pathOrUrl ?? DEFAULT_PLUTUS_JSON_URL;
  const rawJson = readFileSync(target, "utf8");
  const blueprint = loadCvsBlueprint(rawJson);
  const blueprintHash = computeBlueprintHash(rawJson);
  const compilerVersion = extractBlueprintCompilerVersion(rawJson);
  return { rawJson, blueprint, blueprintHash, compilerVersion };
}

function mkUtxo(
  txHexByte: number,
  outputIndex: number,
  address: Address,
  value: Utxo["value"],
): Utxo {
  return {
    ref: { transactionId: txHexByte.toString(16).padStart(2, "0").repeat(32), outputIndex },
    address,
    value,
    datum: null,
    referenceScriptHash: null,
  };
}

function addCollateral(plan: TxPlan, colUtxo: Utxo): TxPlan {
  const colFee = 1_500_000n;
  return {
    ...plan,
    collateralInputs: [colUtxo],
    collateralReturn: {
      address: colUtxo.address,
      value: mkValue(colUtxo.value.lovelace - colFee),
      datum: null,
      referenceScriptHash: null,
    },
    totalCollateral: colFee,
  };
}

class SyncOutcomeWaiter {
  private readonly history: OgmiosSyncStepOutcome[] = [];
  private readonly waiters: {
    readonly predicate: (ev: OgmiosSyncStepOutcome) => boolean;
    readonly resolve: (ev: OgmiosSyncStepOutcome) => void;
    readonly reject: (err: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }[] = [];

  push(ev: OgmiosSyncStepOutcome): void {
    this.history.push(ev);
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i]!;
      if (w.predicate(ev)) {
        clearTimeout(w.timer);
        this.waiters.splice(i, 1);
        w.resolve(ev);
      }
    }
  }

  failAll(err: unknown): void {
    const error =
      err instanceof Error
        ? err
        : typeof err === "object" && err !== null && "error" in err && (err as { error?: unknown }).error instanceof Error
          ? ((err as { error: Error }).error)
          : typeof err === "object" && err !== null && "message" in err && typeof (err as { message?: unknown }).message === "string" && (err as { message: string }).message.length > 0
            ? new Error((err as { message: string }).message)
            : new Error(String(err));
    while (this.waiters.length > 0) {
      const w = this.waiters.pop()!;
      clearTimeout(w.timer);
      w.reject(error);
    }
  }

  clearAll(): void {
    while (this.waiters.length > 0) {
      const w = this.waiters.pop()!;
      clearTimeout(w.timer);
    }
  }

  waitFor(
    predicate: (ev: OgmiosSyncStepOutcome) => boolean,
    timeoutMs = 10_000,
    label = "ChainSync outcome",
  ): Promise<OgmiosSyncStepOutcome> {
    const existing = this.history.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }
}

async function execUplcVerifiedTx(
  adapter: UplcTxAdapter,
  plan: TxPlan,
  verifyCtx: WalletVerificationContext,
): Promise<{ readonly signed: SignedTx; readonly txHash: Hash32 }> {
  const evaluated = await adapter.buildAndEvaluate(plan);
  const approval = verifyWalletEffects(evaluated, verifyCtx);
  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  const txHash = (await adapter.submitTx(signed)).toLowerCase();
  return { signed, txHash };
}

// ----------------------------------------------------------------------------
// UPLC Full-Stack E2E Runner
// ----------------------------------------------------------------------------

async function runUplcE2eScenario(opts: RunCvsE2eScenarioOptions): Promise<CvsE2eEvidenceReport> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const network: DeploymentNetwork = opts.network ?? "preprod";
  if (network === "mainnet") {
    throw new Error(
      'runUplcE2eScenario does not support network="mainnet"; use "preview", "preprod", or "custom"',
    );
  }
  const networkId: CardanoNetworkId = networkIdForDeploymentNetwork(network);
  const slotConfig: SlotConfig = slotConfigForNetwork(network, networkId);
  const networkMagic = network === "preview" ? 2 : 1;
  const nowMs = 1_765_000_000_000n; // Exact testnet slot boundary
  const baseSlot = Number(posixMsToSlot(nowMs, slotConfig, false));

  const { rawJson, blueprint, blueprintHash, compilerVersion } = loadBlueprintFile(
    opts.blueprintPath,
  );
  const rig = new CvsBlueprintRig({ blueprint });

  // Real WebCrypto Ed25519 keypairs
  const kpDeployer = await createMockEd25519Keypair();
  const kpUser = await createMockEd25519Keypair();
  const kpSettler = await createMockEd25519Keypair();
  const kpFee = await createMockEd25519Keypair();
  const kpHolder = await createMockEd25519Keypair();

  const deployerAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: kpDeployer.vkh },
    stakeCredential: null,
  };
  const holderAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: kpHolder.vkh },
    stakeCredential: null,
  };
  const userAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: kpUser.vkh },
    stakeCredential: null,
  };
  const settlerAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: kpSettler.vkh },
    stakeCredential: null,
  };
  const feeAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: kpFee.vkh },
    stakeCredential: null,
  };
  const plbUserAddr: Address = {
    paymentCredential: { type: "Script", hash: rig.cip113.protocol.programmableLogicBase },
    stakeCredential: {
      type: "Inline",
      credential: { type: "VerificationKey", hash: kpUser.vkh },
    },
  };
  const plbFeeAddr: Address = {
    paymentCredential: { type: "Script", hash: rig.cip113.protocol.programmableLogicBase },
    stakeCredential: {
      type: "Inline",
      credential: { type: "VerificationKey", hash: kpFee.vkh },
    },
  };

  // Seed clean UTxO pool for deployer, user, and settler
  const usdmPolicy = "d1".repeat(28);
  const usdmNameHex = bytesToHex(utf8ToBytes("USDM"));
  const usdmAsset = { kind: "NativeAsset" as const, policy: usdmPolicy, name: usdmNameHex };
  const usdmKey = assetKey(usdmPolicy, usdmNameHex);

  const initialUtxos: Utxo[] = [];
  for (let i = 0; i < 18; i++) {
    initialUtxos.push(mkUtxo(0xa0, i, deployerAddr, mkValue(80_000_000n)));
  }
  const userAdaUtxo = mkUtxo(0xa1, 0, userAddr, mkValue(120_000_000n));
  const userColUtxo = mkUtxo(0xa1, 1, userAddr, mkValue(10_000_000n));
  const userUsdm1 = mkUtxo(0xa2, 0, plbUserAddr, mkValue(15_000_000n, { [usdmKey]: 100_000_000n }));
  const userUsdm2 = mkUtxo(0xa2, 1, plbUserAddr, mkValue(15_000_000n, { [usdmKey]: 25_000_000n }));
  const userUsdm3 = mkUtxo(0xa2, 2, plbUserAddr, mkValue(15_000_000n, { [usdmKey]: 10_000_000n }));
  const settlerColUtxo = mkUtxo(0xa3, 0, settlerAddr, mkValue(10_000_000n));
  const deployerColUtxo = mkUtxo(0xa3, 1, deployerAddr, mkValue(10_000_000n));
  initialUtxos.push(
    userAdaUtxo,
    userColUtxo,
    userUsdm1,
    userUsdm2,
    userUsdm3,
    settlerColUtxo,
    deployerColUtxo,
  );

  const adapter = new UplcTxAdapter({
    rig,
    utxos: initialUtxos,
    keypairs: [kpDeployer, kpUser, kpSettler, kpFee, kpHolder],
    networkId,
    slotConfig,
    trackLedgerState: true,
  });

  let ogmiosServer: OgmiosWsTestServer | null = null;
  let db: CvsIndexerDb | null = null;
  let syncAdapter: OgmiosChainSyncAdapter | null = null;
  let waiter: SyncOutcomeWaiter | null = null;

  try {
    // Start local `ws` Ogmios v6 ChainSync server + real `OgmiosChainSyncAdapter` + SQLite Indexer
    ogmiosServer = new OgmiosWsTestServer({ initialSlot: baseSlot, slotStep: 10 });
    const wsUrl = await ogmiosServer.start();
    db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({
      db,
      networkId,
      networkMagic,
      slotConfig,
      trackAllFactories: true,
      trackAllVaults: true,
      maxReadyLagSlots: 200,
    });
    const router = createIndexerRouter(ingestor, { serverVersion: "0.1.0-deploy-e2e" });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: createFetchHandler(router),
    });

    waiter = new SyncOutcomeWaiter();
    const activeWaiter = waiter;
    const activeOgmiosServer = ogmiosServer;
    syncAdapter = new OgmiosChainSyncAdapter(ingestor, { url: wsUrl });
    syncAdapter.start(
      (ev) => activeWaiter.push(ev),
      (err) => activeWaiter.failAll(err),
    );

    const txEvidence: E2eTxEvidence[] = [];
    let submittedCursor = 0;
    let evalCursor = 0;
    let currentSlot = baseSlot;

    const collectAndPushBlock = async (phase: string, explicitSlot?: number) => {
      const newSubmitted = adapter.submitted.slice(submittedCursor);
      submittedCursor = adapter.submitted.length;
      const newEvals = adapter.evaluations.slice(evalCursor);
      evalCursor = adapter.evaluations.length;

      const evalByHash = new Map(newEvals.map((e) => [e.txBodyHash.toLowerCase(), e]));
      for (const s of newSubmitted) {
        const h = s.evaluated.txBodyHash.toLowerCase();
        const rec = evalByHash.get(h);
        txEvidence.push({
          phase,
          label: rec?.label ?? s.evaluated.plan.intent,
          txHash: h,
          txBytes: rec?.txBytes ?? s.txHex.length / 2,
          totalMem: (rec?.totalMem ?? 0n).toString(),
          totalSteps: (rec?.totalSteps ?? 0n).toString(),
        });
      }

      const slot = explicitSlot ?? (currentSlot += 10);
      if (slot > currentSlot) currentSlot = slot;
      const block = activeOgmiosServer.pushBlock(
        newSubmitted.map((s) => s.txHex),
        { slot },
      );
      await activeWaiter.waitFor(
        (ev) => ev.action === "rollForward" && ev.slot === slot,
        10_000,
        `rollForward slot=${slot}`,
      );
      return block;
    };

    await activeWaiter.waitFor(
      (ev) => ev.action === "intersectionFound",
      10_000,
      "findIntersection",
    );

    // ------------------------------------------------------------------------
    // Step 1: 4-Phase Deployment (`CvsDeployer`)
    // ------------------------------------------------------------------------
    const deployer = new CvsDeployer({
      adapter,
      blueprint,
      blueprintHash,
      compilerVersion,
      network,
      networkId,
      slotConfig,
      payerAddress: deployerAddr,
      payerKeyHash: kpDeployer.vkh,
      holderAddress: holderAddr,
      ...(opts.manifestPath ? { manifestPath: opts.manifestPath } : {}),
    });

    // Phase 0: Dry-run plan
    const plan0 = await deployer.planDeployment();
    if (plan0.pendingRefScriptCount !== 14 || plan0.pendingWithdrawScripts.length !== 11) {
      throw new Error(
        `Phase 0 plan unexpected counts: refs=${plan0.pendingRefScriptCount}, withdraw=${plan0.pendingWithdrawScripts.length}`,
      );
    }

    // Phase 1: Publish all 14 global unparameterized reference scripts
    const pub1 = await deployer.publishGlobalRefScripts();
    if (pub1.published.length !== 14 || pub1.skipped.length !== 0) {
      throw new Error(`Phase 1 expected 14 published, got ${pub1.published.length}`);
    }
    await collectAndPushBlock("deploy.publish_refs");

    // Phase 2: Register all 11 global withdraw-zero scripts
    const reg1 = await deployer.registerGlobalWithdrawScripts();
    if (reg1.registered.length !== 11 || reg1.txHash === null) {
      throw new Error(`Phase 2 expected 11 registered, got ${reg1.registered.length}`);
    }
    await collectAndPushBlock("deploy.register_scripts");

    // Phase 3: Bootstrap Factory Registry
    const fac1 = await deployer.bootstrapFactory({
      admin: { kind: "Key", vkh: kpDeployer.vkh },
      deployer: { kind: "Key", vkh: kpDeployer.vkh },
      metadataUri: "ipfs://cvs-e2e-factory-v1",
    });
    if (fac1.skipped) {
      throw new Error("Phase 3 expected fresh factory bootstrap");
    }
    await collectAndPushBlock("deploy.bootstrap_factory");

    // Idempotent resume check: re-running Phases 1–3 MUST skip 100% of already-deployed steps!
    const pubResume = await deployer.publishGlobalRefScripts();
    const regResume = await deployer.registerGlobalWithdrawScripts();
    const facResume = await deployer.bootstrapFactory();
    const idempotentResumeVerified =
      pubResume.published.length === 0 &&
      pubResume.skipped.length === 14 &&
      regResume.registered.length === 0 &&
      regResume.skipped.length === 11 &&
      regResume.txHash === null &&
      facResume.skipped === true;

    if (!idempotentResumeVerified) {
      throw new Error("Idempotent deployment resume check failed");
    }

    // Phase 4a: Deploy factory-registered CIP-68 hybrid ADA vault
    const cip68Deploy = await deployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "hybrid",
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      factoryRegistered: true,
      feeRecipient: feeAddr,
      txLower: nowMs,
      txUpper: nowMs + 60_000n,
    });
    await collectAndPushBlock("deploy.vault_cip68");

    // Phase 4b: Deploy factory-registered CIP-113 async USDM vault
    // Pre-select seed UTxO so we can register parameterized cip113_issuance script on UplcTxAdapter
    const deployerUtxosBefore113 = await adapter.getUtxosAt(deployerAddr);
    const seed113 = deployerUtxosBefore113.find(
      (u) =>
        Object.keys(u.value.assets).length === 0 &&
        u.referenceScriptHash === null &&
        u.value.lovelace >= 40_000_000n,
    );
    if (!seed113) {
      throw new Error("E2E setup: missing seed UTxO for CIP-113 vault deployment");
    }
    const vault113Applied = applyVaultMint(blueprint, seed113.ref);
    const issuance113Applied = applyCip113Issuance(blueprint, vault113Applied.hash);
    adapter.registerAppliedScript(vault113Applied);
    adapter.registerAppliedScript(issuance113Applied);

    const extraCip113GlobalRefs: Partial<GlobalReferenceScripts> = {
      cip113Base: rig.cip113.plBaseRef,
      cip113Global: rig.cip113.plGlobalRef,
      cip113ProtocolParams: rig.cip113.protocolParamsRef,
      cip113RegistryNode: rig.cip113.registryNodeRef,
    };
    const cip113Deploy = await deployer.deployVault({
      shareMode: "Cip113Programmable",
      vaultKind: "hybrid",
      underlying: usdmAsset,
      underlyingCip113: rig.cip113.protocol,
      shareLabel: "svUSDM",
      factoryRegistered: true,
      feeRecipient: plbFeeAddr,
      cip113Shares: {
        sharePolicy: rig.cip113.sharePolicy,
        protocol: rig.cip113.protocol,
        transferValidator: rig.cip113.transferValidator,
      },
      cip113: {
        underlying: rig.cip113.underlyingContext(),
        share: rig.cip113.shareContext(),
      },
      publishIssuanceRefScript: true,
      atomicRegistryInsert: true,
      seedUtxo: seed113,
      extraGlobalRefs: extraCip113GlobalRefs,
      txLower: nowMs,
      txUpper: nowMs + 60_000n,
    });
    await collectAndPushBlock("deploy.vault_cip113");

    // Verify manifest against blueprint AND live on-chain UTxO set
    const manifestAfterDeploy = deployer.getManifest();
    const bpVerify = verifyManifestAgainstBlueprint(manifestAfterDeploy, blueprint, rawJson);
    if (!bpVerify.ok) {
      throw new Error(`Manifest blueprint verification failed: ${bpVerify.issues.join("; ")}`);
    }
    const onChainVerify = await verifyManifestOnChain(manifestAfterDeploy, adapter);
    if (!onChainVerify.ok) {
      throw new Error(`Manifest on-chain verification failed: ${onChainVerify.issues.join("; ")}`);
    }

    const deployedGlobalRefs: GlobalReferenceScripts = {
      ...toGlobalReferenceScripts(manifestAfterDeploy),
      ...extraCip113GlobalRefs,
    };

    // ------------------------------------------------------------------------
    // Step 2: Sync Deposit -> Sync Redeem -> SetHealth(Closing) -> FinalizeClose (CIP-68 Vault)
    // ------------------------------------------------------------------------
    const cfg68 = cip68Deploy.config;
    const share68 = shareAssetOf(cfg68.vaultId, cfg68.terms.shareProfile);
    if (share68.kind !== "NativeAsset") throw new Error("Expected NativeAsset share");
    const share68Key = assetKey(share68.policy, share68.name);

    let state68Utxo = adapter.getUtxo(cip68Deploy.stateOutRef)!;
    let state68: StateDatum = decodeStateDatum(state68Utxo.datum!);

    // Sync Deposit 50 ADA
    const depPlan = buildSyncTx({
      config: cfg68,
      configRef: cip68Deploy.configOutRef,
      stateUtxo: state68Utxo,
      state: state68,
      op: { kind: "Deposit", grossAssets: 50_000_000n, minShares: 1n },
      receiver: userAddr,
      userInputs: [userAdaUtxo],
      txLower: nowMs + 10_000n,
      txUpper: nowMs + 70_000n,
      slotConfig,
      globalRefs: deployedGlobalRefs,
    });
    const nextSupplyAfterDep = decodeStateDatum(depPlan.outputs[0]!.datum!).economicSupply;
    const depExec = await execUplcVerifiedTx(
      adapter,
      addCollateral(
        { ...depPlan, providedScripts: [applyVaultMint(blueprint, cip68Deploy.record.seedOutRef).compiledCodeHex] },
        userColUtxo,
      ),
      {
        userCredentials: [userAddr.paymentCredential],
        allowedWithdrawZeroScripts: [cfg68.modules.syncLogic!],
        expectedMint: { [share68Key]: nextSupplyAfterDep },
        allowedSigners: [],
        networkId,
      },
    );
    await collectAndPushBlock("protocol.sync_deposit");

    state68Utxo = adapter.getUtxo({ transactionId: depExec.txHash, outputIndex: 0 })!;
    state68 = decodeStateDatum(state68Utxo.datum!);
    const userShare68Utxo = adapter.getUtxo({ transactionId: depExec.txHash, outputIndex: 1 })!;
    const mintedShares68 = userShare68Utxo.value.assets[share68Key]!;

    // Sync Redeem 100% of shares back to 0 supply so FinalizeClose can burn beacons cleanly
    const redPlan = buildSyncTx({
      config: cfg68,
      configRef: cip68Deploy.configOutRef,
      stateUtxo: state68Utxo,
      state: state68,
      op: { kind: "Redeem", exactShares: mintedShares68, minAssets: 1n },
      receiver: userAddr,
      userInputs: [userShare68Utxo],
      txLower: nowMs + 20_000n,
      txUpper: nowMs + 80_000n,
      slotConfig,
      globalRefs: deployedGlobalRefs,
    });
    const redExec = await execUplcVerifiedTx(
      adapter,
      addCollateral(
        { ...redPlan, providedScripts: [applyVaultMint(blueprint, cip68Deploy.record.seedOutRef).compiledCodeHex] },
        userColUtxo,
      ),
      {
        userCredentials: [userAddr.paymentCredential],
        allowedWithdrawZeroScripts: [cfg68.modules.syncLogic!],
        expectedMint: { [share68Key]: -mintedShares68 },
        allowedSigners: [],
        networkId,
      },
    );
    await collectAndPushBlock("protocol.sync_redeem");

    state68Utxo = adapter.getUtxo({ transactionId: redExec.txHash, outputIndex: 0 })!;
    state68 = decodeStateDatum(state68Utxo.datum!);

    // SetHealth(Closing) + FinalizeClose on CIP-68 vault
    const closeAfterMs = nowMs + 100_000n + cfg68.terms.maxRequestTtlMs + 60_000n;
    const setClosingPlan = buildSetHealthTx({
      config: cfg68,
      configRef: cip68Deploy.configOutRef,
      stateUtxo: state68Utxo,
      state: state68,
      newHealth: { kind: "Closing", closeAfter: closeAfterMs, insolvent: false },
      signers: [kpDeployer.vkh],
      txLower: nowMs + 40_000n,
      txUpper: nowMs + 90_000n,
      slotConfig,
      globalRefs: deployedGlobalRefs,
    });
    const setClosingExec = await execUplcVerifiedTx(
      adapter,
      addCollateral(setClosingPlan, deployerColUtxo),
      {
        userCredentials: [deployerAddr.paymentCredential],
        allowedWithdrawZeroScripts: [cfg68.modules.adminLogic],
        expectedMint: {},
        allowedSigners: [kpDeployer.vkh],
        networkId,
      },
    );
    await collectAndPushBlock("protocol.set_health_closing");

    state68Utxo = adapter.getUtxo({ transactionId: setClosingExec.txHash, outputIndex: 0 })!;
    const cfg68Utxo = adapter.getUtxo(cip68Deploy.configOutRef)!;
    const meta68Utxo = adapter.getUtxo(cip68Deploy.metadataOutRef!)!;

    const finalizePlan = buildFinalizeCloseTx({
      config: cfg68,
      configUtxo: cfg68Utxo,
      stateUtxo: state68Utxo,
      metadataUtxo: meta68Utxo,
      sweepAddress: deployerAddr,
      adminSigners: [kpDeployer.vkh],
      txLower: closeAfterMs + 10_000n,
      txUpper: closeAfterMs + 60_000n,
      slotConfig,
      globalRefs: deployedGlobalRefs,
    });
    const factoryMintApplied = adapter.rig.instantiateFactoryMint(
      manifestAfterDeploy.factory!.seedOutRef,
    );
    const finalizeMintExpected: Record<string, bigint> = {};
    for (const m of finalizePlan.mints) {
      for (const [k, q] of Object.entries(m.tokens)) {
        if (q !== 0n) finalizeMintExpected[assetKey(m.policy, k)] = q;
      }
    }
    await execUplcVerifiedTx(
      adapter,
      addCollateral(
        {
          ...finalizePlan,
          providedScripts: [
            applyVaultMint(blueprint, cip68Deploy.record.seedOutRef).compiledCodeHex,
            factoryMintApplied.compiledCodeHex,
          ],
        },
        deployerColUtxo,
      ),
      {
        userCredentials: [deployerAddr.paymentCredential],
        allowedWithdrawZeroScripts: [cfg68.modules.lifecycleLogic],
        expectedMint: finalizeMintExpected,
        allowedSigners: [kpDeployer.vkh],
        networkId,
      },
    );
    await collectAndPushBlock("protocol.finalize_close");

    // ------------------------------------------------------------------------
    // Step 3: Async SubmitRequest + Keeper SettleBatch + ClaimDelivery + ExpiryRecovery (CIP-113 Vault)
    // ------------------------------------------------------------------------
    const cfg113 = cip113Deploy.config;
    const cip113Ctx = {
      underlying: rig.cip113.underlyingContext(),
      share: rig.cip113.shareContext({ issuanceLogicRef: cip113Deploy.issuanceRefOutRef! }),
    };

    // Submit active FundedClaim request + short-deadline expiring request
    const subActivePlan = buildSubmitRequestTx({
      config: cfg113,
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: plbUserAddr,
      deadlinePosixMs: nowMs + 3_000_000n,
      kind: "DepositExactGross",
      offered: 100_000_000n,
      minimumOutput: 1n,
      receiver: plbUserAddr,
      deliveryMode: "FundedClaim",
      carryLovelace: 2_500_000n,
      settlerFee: 1_000_000n,
      escrowLovelace: 2_000_000n,
      userInputs: [userUsdm1],
      cip113: cip113Ctx,
      globalRefs: deployedGlobalRefs,
    });
    await execUplcVerifiedTx(adapter, addCollateral(subActivePlan, userColUtxo), {
      userCredentials: [userAddr.paymentCredential],
      cip113PlBaseHashes: [rig.cip113.protocol.programmableLogicBase],
      allowedWithdrawZeroScripts: [
        rig.cip113.protocol.programmableLogicGlobal,
        rig.cip113.transferValidator,
      ],
      expectedMint: {},
      allowedSigners: [],
      networkId,
    });

    const subExpiringPlan = buildSubmitRequestTx({
      config: cfg113,
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: plbUserAddr,
      deadlinePosixMs: nowMs + 100_000n,
      kind: "DepositExactGross",
      offered: 25_000_000n,
      minimumOutput: 1n,
      receiver: plbUserAddr,
      deliveryMode: "FundedClaim",
      carryLovelace: 2_500_000n,
      settlerFee: 1_000_000n,
      escrowLovelace: 2_000_000n,
      userInputs: [userUsdm2],
      cip113: cip113Ctx,
      globalRefs: deployedGlobalRefs,
    });
    await execUplcVerifiedTx(adapter, addCollateral(subExpiringPlan, userColUtxo), {
      userCredentials: [userAddr.paymentCredential],
      cip113PlBaseHashes: [rig.cip113.protocol.programmableLogicBase],
      allowedWithdrawZeroScripts: [
        rig.cip113.protocol.programmableLogicGlobal,
        rig.cip113.transferValidator,
      ],
      expectedMint: {},
      allowedSigners: [],
      networkId,
    });
    await collectAndPushBlock("protocol.submit_requests");

    // Advance chain time past req2's deadline (+150s) while req1 remains active (+3000s)
    const keeperNowMs = nowMs + 150_000n;
    const keeperSlot = Math.max(
      currentSlot + 10,
      Number(posixMsToSlot(keeperNowMs, slotConfig, false)),
    );
    await collectAndPushBlock("chain.advance_time", keeperSlot);

    const keeper = new KeeperRunner({
      client,
      adapter,
      wallet: {
        signerAddress: settlerAddr,
        settlerRewardAddress: settlerAddr,
        userCredentials: [settlerAddr.paymentCredential],
        cip113PlBaseHashes: [rig.cip113.protocol.programmableLogicBase],
        networkId,
        slotConfig,
      },
      vaults: [
        {
          vaultId: cfg113.vaultId,
          config: cfg113,
          globalRefs: deployedGlobalRefs,
          cip113: cip113Ctx,
          minSettlerProfitLovelace: 1_000_000n,
          validityWindowMs: 120_000n,
        },
      ],
      nowMs: () => keeperNowMs,
    });

    // Keeper Tick 1: SettleBatchWorker settles active req1 + ExpiryRecoveryWorker recovers expired req2
    const tick1 = await keeper.runOnce();
    if (tick1.settled[0]?.kind !== "submitted" || tick1.recoveries[0]?.kind !== "submitted") {
      throw new Error(
        `Keeper Tick 1 failed: settled=${JSON.stringify(tick1.settled)} recoveries=${JSON.stringify(tick1.recoveries)}`,
      );
    }
    const settledCount = tick1.settled[0].itemCount;
    const expiredRecoveredCount = tick1.recoveries[0].itemCount;
    await collectAndPushBlock("keeper.settle_and_expiry");

    // Keeper Tick 2: ClaimDeliveryWorker delivers the FundedClaim
    const tick2 = await keeper.runOnce();
    if (tick2.claims[0]?.kind !== "submitted") {
      throw new Error(`Keeper Tick 2 ClaimDelivery failed: ${JSON.stringify(tick2.claims)}`);
    }
    const claimsDeliveredCount = tick2.claims[0].itemCount;
    const preReorgBlock = await collectAndPushBlock("keeper.deliver_claims");

    // ------------------------------------------------------------------------
    // Step 4: Live Ogmios v6 `rollBackward` Chain Reorg + Fork Recovery Verification
    // ------------------------------------------------------------------------
    const preReorgOpenReqs = await client.listRequests(cfg113.vaultId, { status: "open" });
    if (preReorgOpenReqs.items.length !== 0) {
      throw new Error(
        `Expected 0 open requests before reorg test, got ${preReorgOpenReqs.items.length}`,
      );
    }

    // Submit a real request and include it on an orphan branch block
    const orphanReqPlan = buildSubmitRequestTx({
      config: cfg113,
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: plbUserAddr,
      deadlinePosixMs: keeperNowMs + 3_000_000n,
      kind: "DepositExactGross",
      offered: 10_000_000n,
      minimumOutput: 1n,
      receiver: plbUserAddr,
      deliveryMode: "FundedClaim",
      carryLovelace: 2_500_000n,
      settlerFee: 1_000_000n,
      escrowLovelace: 2_000_000n,
      userInputs: [userUsdm3],
      cip113: cip113Ctx,
      globalRefs: deployedGlobalRefs,
    });
    await execUplcVerifiedTx(adapter, addCollateral(orphanReqPlan, userColUtxo), {
      userCredentials: [userAddr.paymentCredential],
      cip113PlBaseHashes: [rig.cip113.protocol.programmableLogicBase],
      allowedWithdrawZeroScripts: [
        rig.cip113.protocol.programmableLogicGlobal,
        rig.cip113.transferValidator,
      ],
      expectedMint: {},
      allowedSigners: [],
      networkId,
    });
    await collectAndPushBlock("reorg.orphan_branch");

    const orphanOpenReqs = await client.listRequests(cfg113.vaultId, { status: "open" });
    if (orphanOpenReqs.items.length !== 1) {
      throw new Error(
        `Expected 1 open request on orphan branch, got ${orphanOpenReqs.items.length}`,
      );
    }

    // Trigger real Ogmios v6 `direction: "backward"` rollback to preReorgBlock
    activeOgmiosServer.rollbackTo(preReorgBlock.slot!, preReorgBlock.id);
    await activeWaiter.waitFor(
      (ev) => ev.action === "rollBackward" && ev.slot === preReorgBlock.slot,
      10_000,
      `rollBackward slot=${preReorgBlock.slot}`,
    );

    const postRollbackReqs = await client.listRequests(cfg113.vaultId, { status: "open" });
    if (postRollbackReqs.items.length !== 0) {
      throw new Error(
        `Expected 0 open requests after Ogmios rollback, got ${postRollbackReqs.items.length}`,
      );
    }

    // Emit canonical fork block at same slot height with different block hash and verify re-convergence
    const canonicalForkSlot = preReorgBlock.slot! + 10;
    const canonicalForkBlock = activeOgmiosServer.pushBlock([], { slot: canonicalForkSlot });
    await activeWaiter.waitFor(
      (ev) =>
        ev.action === "rollForward" &&
        ev.slot === canonicalForkSlot &&
        ev.tip?.blockHash.toLowerCase() === canonicalForkBlock.id.toLowerCase(),
      10_000,
      `canonical fork rollForward slot=${canonicalForkSlot}`,
    );

    const latestCursor = await db.getLatestCursor();
    const reorgVerified =
      latestCursor !== null &&
      latestCursor.slot === canonicalForkSlot &&
      latestCursor.block_hash.toLowerCase() === canonicalForkBlock.id.toLowerCase();

    if (!reorgVerified) {
      throw new Error("Chain reorg canonical fork convergence verification failed");
    }

    const healthLive = await client.healthLive();
    const healthReady = await client.healthReady();
    const indexedVaults = await client.listVaults();

    let totalMem = 0n;
    let totalSteps = 0n;
    for (const tx of txEvidence) {
      totalMem += BigInt(tx.totalMem);
      totalSteps += BigInt(tx.totalSteps);
    }

    const finalManifest = deployer.getManifest();
    const completedMs = Date.now();
    return {
      mode: "uplc",
      network,
      passed: true,
      startedAt,
      completedAt: new Date(completedMs).toISOString(),
      durationMs: completedMs - startedMs,
      manifest: {
        blueprintHash: finalManifest.blueprintHash,
        compilerVersion: finalManifest.compilerVersion,
        globalRefScriptCount: Object.keys(finalManifest.globalRefScripts).length,
        registeredWithdrawScriptCount: finalManifest.registeredWithdrawScripts.length,
        factoryPolicy: finalManifest.factory?.factoryPolicy ?? null,
        vaultIds: finalManifest.vaults.map((v) => v.vaultId),
      },
      idempotentResumeVerified,
      manifestBlueprintVerified: bpVerify.ok,
      manifestOnChainVerified: onChainVerify.ok,
      transactions: txEvidence,
      totals: {
        txCount: txEvidence.length,
        totalMem: totalMem.toString(),
        totalSteps: totalSteps.toString(),
      },
      indexer: {
        latestSlot: latestCursor.slot,
        latestHeight: latestCursor.block_height,
        indexedVaultCount: indexedVaults.items.length,
        healthLiveOk: healthLive.status === "ok",
        healthReadyOk: healthReady.status === "ok",
      },
      keeper: {
        settledCount,
        claimsDeliveredCount,
        expiredRecoveredCount,
      },
      reorgVerified,
      finalManifest,
    };
  } finally {
    waiter?.clearAll();
    syncAdapter?.stop();
    if (ogmiosServer) {
      await ogmiosServer.close();
    }
    await db?.close();
  }
}

// ----------------------------------------------------------------------------
// Live Preview / Preprod / Yaci DevKit Runner
// ----------------------------------------------------------------------------

async function runLiveE2eScenario(opts: RunCvsE2eScenarioOptions): Promise<CvsE2eEvidenceReport> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const envCfg = opts.envConfig ?? loadLiveDeployEnv();
  const { rawJson, blueprint, blueprintHash, compilerVersion } = loadBlueprintFile(
    opts.blueprintPath,
  );
  const live = await createLiveBlazeTxAdapter(envCfg);

  try {
    if (live.ogmios) {
      await live.ogmios.healthCheck();
    }

    const resolvedManifestPath = opts.manifestPath ?? envCfg.manifestPath;
    const existingManifest =
      resolvedManifestPath && existsSync(resolvedManifestPath)
        ? loadManifest(resolvedManifestPath)
        : undefined;

    const deployer = new CvsDeployer({
      adapter: live.adapter,
      blueprint,
      blueprintHash,
      compilerVersion,
      network: envCfg.network,
      networkId: envCfg.networkId,
      slotConfig: envCfg.slotConfig,
      payerAddress: live.payerAddress,
      payerKeyHash: live.payerKeyHash,
      holderAddress: live.holderAddress,
      ...(resolvedManifestPath ? { manifestPath: resolvedManifestPath } : {}),
      ...(existingManifest ? { manifest: existingManifest } : {}),
      awaitConfirmation: (txHash) => live.awaitConfirmation(txHash, 180_000),
      ...(live.ogmios
        ? {
            checkStakeRegistered: (h) => live.ogmios!.isStakeCredentialRegistered(h),
          }
        : {}),
    });

    const txEvidence: E2eTxEvidence[] = [];

    const pub = await deployer.publishGlobalRefScripts();
    for (const p of pub.published) {
      txEvidence.push({
        phase: "deploy.publish_refs",
        label: `PublishRefScript.${p.key}`,
        txHash: p.txHash,
        txBytes: p.record.sizeBytes,
        totalMem: "0",
        totalSteps: "0",
      });
    }

    const reg = await deployer.registerGlobalWithdrawScripts();
    if (reg.txHash) {
      txEvidence.push({
        phase: "deploy.register_scripts",
        label: "RegisterWithdrawScripts",
        txHash: reg.txHash,
        txBytes: 0,
        totalMem: "0",
        totalSteps: "0",
      });
    }

    const fac = await deployer.bootstrapFactory();
    if (!fac.skipped) {
      txEvidence.push({
        phase: "deploy.bootstrap_factory",
        label: "Factory.InitRegistry",
        txHash: fac.txHash,
        txBytes: 0,
        totalMem: "0",
        totalSteps: "0",
      });
    }

    const pubResume = await deployer.publishGlobalRefScripts();
    const regResume = await deployer.registerGlobalWithdrawScripts();
    const facResume = await deployer.bootstrapFactory();
    const idempotentResumeVerified =
      pubResume.published.length === 0 &&
      regResume.registered.length === 0 &&
      facResume.skipped === true;

    const finalManifest = deployer.getManifest();
    const bpVerify = verifyManifestAgainstBlueprint(finalManifest, blueprint, rawJson);
    const onChainVerify = await verifyManifestOnChain(finalManifest, live.adapter);

    const completedMs = Date.now();
    return {
      mode: "live",
      network: envCfg.network,
      passed: bpVerify.ok && onChainVerify.ok && idempotentResumeVerified,
      startedAt,
      completedAt: new Date(completedMs).toISOString(),
      durationMs: completedMs - startedMs,
      manifest: {
        blueprintHash: finalManifest.blueprintHash,
        compilerVersion: finalManifest.compilerVersion,
        globalRefScriptCount: Object.keys(finalManifest.globalRefScripts).length,
        registeredWithdrawScriptCount: finalManifest.registeredWithdrawScripts.length,
        factoryPolicy: finalManifest.factory?.factoryPolicy ?? null,
        vaultIds: finalManifest.vaults.map((v) => v.vaultId),
      },
      idempotentResumeVerified,
      manifestBlueprintVerified: bpVerify.ok,
      manifestOnChainVerified: onChainVerify.ok,
      transactions: txEvidence,
      totals: {
        txCount: txEvidence.length,
        totalMem: "0",
        totalSteps: "0",
      },
      indexer: {
        latestSlot: 0,
        latestHeight: 0,
        indexedVaultCount: finalManifest.vaults.length,
        healthLiveOk: false,
        healthReadyOk: false,
      },
      keeper: {
        settledCount: 0,
        claimsDeliveredCount: 0,
        expiredRecoveredCount: 0,
      },
      reorgVerified: false,
      finalManifest,
    };
  } finally {
    await live.cleanup();
  }
}

/**
 * Execute the shared CVS-WIRE-3 End-to-End deployment, protocol, indexer, keeper, and reorg scenario.
 */
export async function runCvsE2eScenario(
  opts: RunCvsE2eScenarioOptions,
): Promise<CvsE2eEvidenceReport> {
  if (opts.mode === "uplc") {
    return runUplcE2eScenario(opts);
  }
  return runLiveE2eScenario(opts);
}
