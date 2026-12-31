// Live End-to-End CVS-WIRE-3 Deployment + On-Chain Verification Runner.
// Uses `@blaze-cardano/sdk` (`createLiveBlazeTxAdapter`) + live Ogmios v6 (`createOgmiosLiveHelper`)
// against Preview, Preprod, Mainnet, or local Yaci DevKit with ZERO test-only dependencies.

import { existsSync, readFileSync } from "node:fs";
import type { Hash28, Hash32 } from "@cvs/core";
import { loadCvsBlueprint, type CvsBlueprintIndex } from "@cvs/schemas";
import {
  createLiveBlazeTxAdapter,
  loadLiveDeployEnv,
  type LiveDeployEnvConfig,
} from "./blaze-live.ts";
import { CvsDeployer } from "./deployer.ts";
import {
  computeBlueprintHash,
  extractBlueprintCompilerVersion,
  loadManifest,
  verifyManifestAgainstBlueprint,
  verifyManifestOnChain,
  type DeploymentManifestV1,
  type DeploymentNetwork,
} from "./manifest.ts";

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export interface RunCvsE2eScenarioOptions {
  readonly mode?: "live";
  readonly blueprintPath?: string | URL;
  readonly manifestPath?: string;
  readonly network?: DeploymentNetwork;
  readonly envConfig?: LiveDeployEnvConfig;
}

export interface E2eTxEvidence {
  readonly phase: string;
  readonly label: string;
  readonly txHash: Hash32;
  readonly txBytes?: number;
  readonly totalMem?: string;
  readonly totalSteps?: string;
}

export interface CvsE2eEvidenceReport {
  readonly mode: "live";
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
    readonly totalMem?: string;
    readonly totalSteps?: string;
  };
  readonly indexer?: {
    readonly latestSlot: number;
    readonly latestHeight: number;
    readonly indexedVaultCount: number;
    readonly healthLiveOk: boolean;
    readonly healthReadyOk: boolean;
  };
  readonly keeper?: {
    readonly settledCount: number;
    readonly claimsDeliveredCount: number;
    readonly expiredRecoveredCount: number;
  };
  readonly reorgVerified?: boolean;
  readonly finalManifest: DeploymentManifestV1;
}

// ----------------------------------------------------------------------------
// Blueprint Helper
// ----------------------------------------------------------------------------

const DEFAULT_BLUEPRINT_URL = new URL("../../../contracts/plutus.json", import.meta.url);

function loadBlueprintFile(pathOrUrl?: string | URL): {
  readonly rawJson: string;
  readonly blueprint: CvsBlueprintIndex;
  readonly blueprintHash: Hash32;
  readonly compilerVersion: string;
} {
  if (pathOrUrl === undefined && !existsSync(DEFAULT_BLUEPRINT_URL)) {
    throw new Error(
      "Blueprint file not found; pass --blueprint <path-to-plutus.json> (or blueprintPath option)",
    );
  }
  const target = pathOrUrl ?? DEFAULT_BLUEPRINT_URL;
  const rawJson = readFileSync(target, "utf8");
  const blueprint = loadCvsBlueprint(rawJson);
  const blueprintHash = computeBlueprintHash(rawJson);
  const compilerVersion = extractBlueprintCompilerVersion(rawJson);
  return { rawJson, blueprint, blueprintHash, compilerVersion };
}

// ----------------------------------------------------------------------------
// Live Preview / Preprod / Yaci DevKit Runner
// ----------------------------------------------------------------------------

export async function runLiveE2eScenario(
  opts: RunCvsE2eScenarioOptions = {},
): Promise<CvsE2eEvidenceReport> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const envCfg =
    opts.envConfig ??
    loadLiveDeployEnv(
      opts.network !== undefined ? { ...process.env, CVS_NETWORK: opts.network } : process.env,
    );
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
      });
    }

    const reg = await deployer.registerGlobalWithdrawScripts();
    if (reg.txHash) {
      txEvidence.push({
        phase: "deploy.register_scripts",
        label: "RegisterWithdrawScripts",
        txHash: reg.txHash,
      });
    }

    const fac = await deployer.bootstrapFactory();
    if (!fac.skipped) {
      txEvidence.push({
        phase: "deploy.bootstrap_factory",
        label: "Factory.InitRegistry",
        txHash: fac.txHash,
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
      },
      finalManifest,
    };
  } finally {
    await live.cleanup();
  }
}

/**
 * Execute the live CVS-WIRE-3 end-to-end deployment and on-chain verification scenario.
 */
export async function runCvsE2eScenario(
  opts: RunCvsE2eScenarioOptions = {},
): Promise<CvsE2eEvidenceReport> {
  if (opts.mode !== undefined && opts.mode !== "live") {
    throw new Error(`Unsupported e2e mode "${String(opts.mode)}": expected "live"`);
  }
  return runLiveE2eScenario(opts);
}
