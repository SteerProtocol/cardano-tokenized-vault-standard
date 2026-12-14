#!/usr/bin/env node
// CVS-WIRE-3 Deployment CLI (`cvs-deploy`) — Zero-dep Node 24 CLI using `node:util` `parseArgs`
// and scoped `parseEnv()` (never mutates global `process.env`).

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { Core } from "@blaze-cardano/sdk";
import type { Address, Asset, Cip113ProtocolRef } from "@cvs/core";
import { loadCvsBlueprint } from "@cvs/schemas";
import {
  InMemoryMockTxAdapter,
  decodeCardanoAddressHex,
  encodeCardanoAddressHex,
  type CardanoNetworkId,
} from "@cvs/tx";
import {
  createLiveBlazeTxAdapter,
  createReadOnlyLiveBlazeAdapter,
  loadLiveDeployEnv,
  slotConfigForNetwork,
  type LiveDeployEnvConfig,
} from "./blaze-live.ts";
import { CvsDeployer } from "./deployer.ts";
import { runCvsE2eScenario } from "./live-e2e.ts";
import {
  Cip113ProtocolRecordSchema,
  DeploymentNetworkSchema,
  GLOBAL_REF_SCRIPT_SPECS,
  GLOBAL_WITHDRAW_ZERO_KEYS,
  Hash28Schema,
  UnderlyingAssetRecordSchema,
  canonicalJsonStringify,
  computeBlueprintHash,
  createEmptyManifest,
  extractBlueprintCompilerVersion,
  loadManifest,
  networkIdForDeploymentNetwork,
  verifyManifestAgainstBlueprint,
  verifyManifestOnChain,
  type DeploymentManifestV1,
  type DeploymentNetwork,
} from "./manifest.ts";

export interface CliIo {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

const DEFAULT_BLUEPRINT_URL = new URL("../../../contracts/plutus.json", import.meta.url);
const PLACEHOLDER_ADDRESS: Address = {
  paymentCredential: { type: "VerificationKey", hash: "00".repeat(28) },
  stakeCredential: null,
};

function formatAda(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac} ADA` : `${whole} ADA`;
}

function buildScopedEnv(explicitPath?: string): NodeJS.ProcessEnv {
  if (explicitPath) {
    const raw = readFileSync(resolve(explicitPath), "utf8");
    const fileEnv = parseEnv(raw);
    // Explicit --env-file overrides ambient process.env without mutating process.env
    return { ...process.env, ...fileEnv };
  }

  const defaultEnvPath = resolve(".env");
  if (existsSync(defaultEnvPath)) {
    const raw = readFileSync(defaultEnvPath, "utf8");
    const fileEnv = parseEnv(raw);
    // Default .env yields to ambient process.env without mutating process.env
    return { ...fileEnv, ...process.env };
  }

  return { ...process.env };
}

function readBlueprintWithMeta(blueprintPath?: string) {
  if (!blueprintPath && !existsSync(DEFAULT_BLUEPRINT_URL)) {
    throw new Error(
      "Default monorepo plutus.json not found; pass --blueprint <path-to-plutus.json>",
    );
  }
  const rawJson = blueprintPath
    ? readFileSync(resolve(blueprintPath), "utf8")
    : readFileSync(DEFAULT_BLUEPRINT_URL, "utf8");
  const blueprint = loadCvsBlueprint(rawJson);
  const blueprintHash = computeBlueprintHash(rawJson);
  const compilerVersion = extractBlueprintCompilerVersion(rawJson);
  return { rawJson, blueprint, blueprintHash, compilerVersion };
}

function parseUnderlyingArg(raw?: string): Asset {
  if (!raw || raw.toLowerCase() === "ada" || raw.toLowerCase() === "lovelace") {
    return { kind: "Ada" };
  }
  const dot = raw.indexOf(".");
  if (dot !== 56) {
    throw new Error(
      `Invalid --underlying value "${raw}": expected "ada" or "<56-hex-policy>.<assetNameHex>"`,
    );
  }
  const policy = raw.slice(0, 56);
  const name = raw.slice(57);
  const parsed = UnderlyingAssetRecordSchema.safeParse({
    kind: "NativeAsset",
    policy,
    name,
  });
  if (!parsed.success) {
    const reason = parsed.error.issues.map((i) => i.message).join("; ");
    throw new Error(
      `Invalid --underlying value "${raw}": ${reason} (expected "<56-hex-policy>.<0..64-even-hex-name>")`,
    );
  }
  return parsed.data;
}

function resolveAddressFromBech32OrHex(
  raw: string,
  expectedNetworkId: CardanoNetworkId,
  networkLabel?: string,
): Address {
  const trimmed = raw.trim();
  const decoded = /^[0-9a-fA-F]+$/.test(trimmed)
    ? decodeCardanoAddressHex(trimmed.toLowerCase())
    : decodeCardanoAddressHex(Core.Address.fromBech32(trimmed).toBytes());
  if (decoded.networkId !== expectedNetworkId) {
    const label = networkLabel ? ` for network "${networkLabel}"` : "";
    throw new Error(
      `Address network mismatch: decoded networkId=${decoded.networkId}, expected ${expectedNetworkId}${label}`,
    );
  }
  return decoded.address;
}

function defaultManifestPathForNetwork(network: DeploymentNetwork): string {
  return resolve(`deployments/${network}.manifest.json`);
}

function printUsage(write: (s: string) => void): void {
  write(
    [
      "CVS-WIRE-3 Deployment CLI (cvs-deploy)",
      "",
      "Usage:",
      "  cvs-deploy <command> [options]",
      "",
      "Commands:",
      "  plan              Read-only dry-run: script sizes, Conway min-UTxO ADA, cert deposits, pending actions",
      `  publish-refs      Phase 1: publish all ${GLOBAL_REF_SCRIPT_SPECS.length} global unparameterized Plutus V3 reference scripts`,
      `  register-scripts  Phase 2: register all ${GLOBAL_WITHDRAW_ZERO_KEYS.length} global withdraw-zero stake script credentials`,
      "  init-factory      Phase 3: bootstrap curated Factory Registry (factory_mint + registry_guard)",
      "  deploy-vault      Phase 4: deploy a CIP-68 or CIP-113 vault (standalone or factory-registered)",
      "  verify            Verify manifest hashes against plutus.json (and live UTxOs with --on-chain)",
      "  e2e               Run live end-to-end deployment + on-chain verification scenario",
      "",
      "Common options:",
      "  --env-file <path>   Load environment variables from .env file",
      "  --blueprint <path>  Path to compiled plutus.json (default: greenfield/contracts/plutus.json)",
      "  --manifest <path>   Path to deployment manifest JSON",
      "  --network <name>    preview | preprod | mainnet | custom",
      "  --json              Emit structured JSON output",
      "  --help, -h          Show this help message",
      "",
      "Subcommand options:",
      "  deploy-vault: --mode cip68|cip113 --factory --underlying ada|<policy>.<nameHex>",
      "                --share-label <ticker> --vault-kind sync|async|hybrid",
      "  verify:       --on-chain",
      "  e2e:          --mode live --report <path>",
    ].join("\n"),
  );
}

function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        json: { type: "boolean", default: false },
        "env-file": { type: "string" },
        blueprint: { type: "string" },
        manifest: { type: "string" },
        network: { type: "string" },
        holder: { type: "string" },
        mode: { type: "string" },
        factory: { type: "boolean", default: false },
        underlying: { type: "string" },
        "share-label": { type: "string" },
        "vault-kind": { type: "string" },
        "metadata-uri": { type: "string" },
        "on-chain": { type: "boolean", default: false },
        report: { type: "string" },
        "cip113-protocol-json": { type: "string" },
        "cip113-share-policy": { type: "string" },
        "cip113-transfer-validator": { type: "string" },
      },
    });
  } catch (err) {
    stderr(`CLI argument error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const command = parsed.positionals[0];
  const values = parsed.values;

  if (values.help || !command || command === "help") {
    printUsage(stdout);
    return 0;
  }

  try {
    const scopedEnv = buildScopedEnv(
      typeof values["env-file"] === "string" ? values["env-file"] : undefined,
    );
    if (typeof values.network === "string") {
      // Ensure loadLiveDeployEnv validates HOLDER_ADDRESS_BECH32 against the effective CLI --network
      scopedEnv["CVS_NETWORK"] = values.network;
    }
    if (typeof values.holder === "string") {
      // CLI --holder overrides ambient/.env HOLDER_ADDRESS_BECH32 so a different-network env value does not fail validation
      Reflect.deleteProperty(scopedEnv, "HOLDER_ADDRESS_BECH32");
    }
    const envCfg = loadLiveDeployEnv(scopedEnv);
    const network: DeploymentNetwork =
      typeof values.network === "string"
        ? DeploymentNetworkSchema.parse(values.network.toLowerCase())
        : envCfg.network;
    const networkId = networkIdForDeploymentNetwork(network);
    const slotConfig = slotConfigForNetwork(network, networkId);
    const effectiveEnv: LiveDeployEnvConfig = {
      ...envCfg,
      network,
      networkId,
      slotConfig,
    };

    const blueprintPath = typeof values.blueprint === "string" ? values.blueprint : undefined;
    const manifestPath =
      typeof values.manifest === "string"
        ? resolve(values.manifest)
        : effectiveEnv.manifestPath
          ? resolve(effectiveEnv.manifestPath)
          : defaultManifestPathForNetwork(network);
    const asJson = Boolean(values.json);

    // ------------------------------------------------------------------------
    // Command: plan (read-only dry-run, works offline OR against live provider)
    // ------------------------------------------------------------------------
    if (command === "plan") {
      const { blueprint, blueprintHash, compilerVersion } = readBlueprintWithMeta(blueprintPath);
      const existingManifest: DeploymentManifestV1 | undefined = existsSync(manifestPath)
        ? loadManifest(manifestPath)
        : undefined;

      let holderAddress: Address = PLACEHOLDER_ADDRESS;
      if (typeof values.holder === "string") {
        holderAddress = resolveAddressFromBech32OrHex(values.holder, networkId, network);
      } else if (existingManifest) {
        const decodedExisting = decodeCardanoAddressHex(existingManifest.holderAddressHex);
        if (decodedExisting.networkId !== networkId) {
          throw new Error(
            `Manifest holderAddressHex network mismatch: decoded networkId=${decodedExisting.networkId}, expected ${networkId} for network "${network}"`,
          );
        }
        holderAddress = decodedExisting.address;
      } else if (effectiveEnv.holderAddressBech32) {
        holderAddress = resolveAddressFromBech32OrHex(
          effectiveEnv.holderAddressBech32,
          networkId,
          network,
        );
      }

      const adapter = new InMemoryMockTxAdapter({ networkId, slotConfig });
      const manifest =
        existingManifest ??
        createEmptyManifest({
          network,
          networkId,
          blueprintHash,
          compilerVersion,
          holderAddressHex: encodeCardanoAddressHex(networkId, holderAddress),
        });

      const deployer = new CvsDeployer({
        adapter,
        blueprint,
        blueprintHash,
        compilerVersion,
        network,
        networkId,
        slotConfig,
        payerAddress: holderAddress,
        payerKeyHash: holderAddress.paymentCredential.hash,
        holderAddress,
        manifest,
      });

      const summary = await deployer.planDeployment();
      if (asJson) {
        stdout(JSON.stringify(summary, bigIntReplacer, 2));
      } else {
        stdout(`CVS-WIRE-3 Deployment Plan (${summary.network}, networkId=${summary.networkId})`);
        stdout(`Blueprint SHA-256: ${summary.blueprintHash}`);
        stdout(`Pending global ref scripts: ${summary.pendingRefScriptCount}/${GLOBAL_REF_SCRIPT_SPECS.length}`);
        for (const s of summary.refScripts) {
          const status = s.alreadyPublished ? "PUBLISHED" : "PENDING";
          stdout(
            `  - ${s.key.padEnd(16)} ${String(s.sizeBytes).padStart(6)} B  min=${formatAda(s.minLovelace).padEnd(14)} [${status}] ${s.scriptHash}`,
          );
        }
        stdout(
          `Total pending ref-script min-UTxO: ${formatAda(summary.totalPendingRefScriptMinLovelace)}`,
        );
        stdout(
          `Pending withdraw-zero cert registrations: ${summary.pendingWithdrawScripts.length}/${GLOBAL_WITHDRAW_ZERO_KEYS.length} (${formatAda(summary.totalCertDepositLovelace)})`,
        );
        stdout(`Factory deployed: ${summary.factoryDeployed ? "yes" : "no"}`);
        stdout(
          `Pending actions (${summary.pendingActions.length}): ${summary.pendingActions.join(", ") || "none"}`,
        );
      }
      return 0;
    }

    // ------------------------------------------------------------------------
    // Command: verify (blueprint verification + optional --on-chain verification)
    // ------------------------------------------------------------------------
    if (command === "verify") {
      if (!existsSync(manifestPath)) {
        stderr(`Manifest file not found: ${manifestPath}`);
        return 1;
      }
      const { rawJson, blueprint } = readBlueprintWithMeta(blueprintPath);
      const manifest = loadManifest(manifestPath);
      const bpReport = verifyManifestAgainstBlueprint(manifest, blueprint, rawJson);

      let onChainReport: Awaited<ReturnType<typeof verifyManifestOnChain>> | null = null;
      if (values["on-chain"]) {
        const live = await createReadOnlyLiveBlazeAdapter(effectiveEnv);
        try {
          onChainReport = await verifyManifestOnChain(manifest, live.adapter);
        } finally {
          await live.cleanup();
        }
      }

      const ok = bpReport.ok && (onChainReport === null || onChainReport.ok);
      if (asJson) {
        stdout(
          JSON.stringify(
            { ok, blueprint: bpReport, onChain: onChainReport },
            bigIntReplacer,
            2,
          ),
        );
      } else {
        stdout(`Manifest verification (${manifestPath}): ${ok ? "PASS" : "FAIL"}`);
        stdout(
          `  Blueprint hash match: ${String(bpReport.blueprintHashMatches)} (${bpReport.recordedBlueprintHash})`,
        );
        stdout(
          `  Ref scripts checked=${bpReport.checkedRefScripts.length}, missing=${bpReport.missingRefScripts.length}, mismatched=${bpReport.mismatchedRefScripts.length}`,
        );
        stdout(
          `  Withdraw scripts checked=${bpReport.checkedWithdrawScripts.length}, missing=${bpReport.missingWithdrawScripts.length}, mismatched=${bpReport.mismatchedWithdrawScripts.length}`,
        );
        if (onChainReport) {
          stdout(
            `  On-chain live ref scripts missing=${onChainReport.missingRefScripts.length}, mismatched=${onChainReport.mismatchedRefScripts.length}, factoryLive=${String(onChainReport.factoryLive)}`,
          );
        }
        for (const issue of [...bpReport.issues, ...(onChainReport?.issues ?? [])]) {
          stderr(`  ISSUE: ${issue}`);
        }
      }
      return ok ? 0 : 1;
    }

    // ------------------------------------------------------------------------
    // Command: e2e (--mode live --report <path>)
    // ------------------------------------------------------------------------
    if (command === "e2e") {
      const modeRaw = typeof values.mode === "string" ? values.mode.toLowerCase() : "live";
      if (modeRaw === "uplc") {
        stderr(
          'UPLC E2E simulation is a workspace test harness and is not bundled in @cvs/deploy. Run it from the monorepo via: node --conditions=@cvs/source --test packages/deploy/test/deploy-uplc-e2e.test.ts',
        );
        return 2;
      }
      if (modeRaw !== "live") {
        stderr(`Invalid --mode "${modeRaw}": expected "live"`);
        return 2;
      }
      const report = await runCvsE2eScenario({
        mode: "live",
        ...(blueprintPath ? { blueprintPath } : {}),
        ...(typeof values.manifest === "string" ? { manifestPath } : {}),
        network,
        envConfig: effectiveEnv,
      });

      if (typeof values.report === "string") {
        const reportPath = resolve(values.report);
        mkdirSync(dirname(reportPath), { recursive: true });
        writeFileSync(reportPath, `${canonicalJsonStringify(report, 2)}\n`, "utf8");
      }

      if (asJson) {
        stdout(JSON.stringify(report, bigIntReplacer, 2));
      } else {
        stdout(
          `CVS-WIRE-3 E2E (${report.mode}/${report.network}): ${report.passed ? "PASS" : "FAIL"} (${report.durationMs}ms)`,
        );
        stdout(
          `  Txs=${report.totals.txCount} mem=${report.totals.totalMem} steps=${report.totals.totalSteps}`,
        );
        stdout(
          `  Manifest refs=${report.manifest.globalRefScriptCount}/${GLOBAL_REF_SCRIPT_SPECS.length} withdraw=${report.manifest.registeredWithdrawScriptCount}/${GLOBAL_WITHDRAW_ZERO_KEYS.length} vaults=${report.manifest.vaultIds.length}`,
        );
        stdout(
          `  Resume=${report.idempotentResumeVerified} Blueprint=${report.manifestBlueprintVerified} OnChain=${report.manifestOnChainVerified} Reorg=${report.reorgVerified}`,
        );
      }
      return report.passed ? 0 : 1;
    }

    // ------------------------------------------------------------------------
    // Live Deployment Commands: publish-refs, register-scripts, init-factory, deploy-vault
    // ------------------------------------------------------------------------
    if (
      command === "publish-refs" ||
      command === "register-scripts" ||
      command === "init-factory" ||
      command === "deploy-vault"
    ) {
      // Validate deploy-vault CLI arguments upfront before opening live provider connections
      let vaultArgs:
        | {
            readonly shareMode: "Cip68Default" | "Cip113Programmable";
            readonly vaultKind: "sync" | "async" | "hybrid";
            readonly underlying: Asset;
            readonly cip113Shares?: {
              readonly sharePolicy: string;
              readonly protocol: Cip113ProtocolRef;
              readonly transferValidator: string;
            };
          }
        | undefined;

      if (command === "deploy-vault") {
        const modeRaw = typeof values.mode === "string" ? values.mode.toLowerCase() : "cip68";
        if (modeRaw !== "cip68" && modeRaw !== "cip113") {
          stderr(`Invalid --mode "${modeRaw}": expected "cip68" or "cip113"`);
          return 2;
        }
        const vaultKindRaw =
          typeof values["vault-kind"] === "string" ? values["vault-kind"].toLowerCase() : "hybrid";
        if (vaultKindRaw !== "sync" && vaultKindRaw !== "async" && vaultKindRaw !== "hybrid") {
          stderr(`Invalid --vault-kind "${vaultKindRaw}": expected "sync", "async", or "hybrid"`);
          return 2;
        }

        const underlying = parseUnderlyingArg(
          typeof values.underlying === "string" ? values.underlying : undefined,
        );

        let cip113Shares:
          | {
              readonly sharePolicy: string;
              readonly protocol: Cip113ProtocolRef;
              readonly transferValidator: string;
            }
          | undefined;
        if (modeRaw === "cip113") {
          if (
            typeof values["cip113-protocol-json"] !== "string" ||
            typeof values["cip113-share-policy"] !== "string" ||
            typeof values["cip113-transfer-validator"] !== "string"
          ) {
            stderr(
              "deploy-vault --mode cip113 requires --cip113-protocol-json, --cip113-share-policy, and --cip113-transfer-validator",
            );
            return 2;
          }
          const rawProtocol = JSON.parse(
            readFileSync(resolve(values["cip113-protocol-json"]), "utf8"),
          ) as unknown;
          const protocol = Cip113ProtocolRecordSchema.parse(rawProtocol);
          const sharePolicy = Hash28Schema.parse(values["cip113-share-policy"]);
          const transferValidator = Hash28Schema.parse(values["cip113-transfer-validator"]);
          cip113Shares = {
            sharePolicy,
            protocol,
            transferValidator,
          };
        }

        vaultArgs = {
          shareMode: modeRaw === "cip113" ? "Cip113Programmable" : "Cip68Default",
          vaultKind: vaultKindRaw,
          underlying,
          ...(cip113Shares ? { cip113Shares } : {}),
        };
      }

      const explicitHolderAddress =
        typeof values.holder === "string"
          ? resolveAddressFromBech32OrHex(values.holder, networkId, network)
          : undefined;

      const { blueprint, blueprintHash, compilerVersion } = readBlueprintWithMeta(blueprintPath);
      const live = await createLiveBlazeTxAdapter(effectiveEnv);
      try {
        const existingManifest = existsSync(manifestPath)
          ? loadManifest(manifestPath)
          : undefined;

        const deployer = new CvsDeployer({
          adapter: live.adapter,
          blueprint,
          blueprintHash,
          compilerVersion,
          network,
          networkId,
          slotConfig,
          payerAddress: live.payerAddress,
          payerKeyHash: live.payerKeyHash,
          holderAddress: explicitHolderAddress ?? live.holderAddress,
          manifestPath,
          ...(existingManifest ? { manifest: existingManifest } : {}),
          awaitConfirmation: (txHash) => live.awaitConfirmation(txHash, 180_000),
          ...(live.ogmios
            ? {
                checkStakeRegistered: (h) => live.ogmios!.isStakeCredentialRegistered(h),
              }
            : {}),
        });

        if (command === "publish-refs") {
          const res = await deployer.publishGlobalRefScripts();
          if (asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(
              `Published ${res.published.length} ref script(s), skipped ${res.skipped.length}. Manifest saved to ${manifestPath}`,
            );
          }
          return 0;
        }

        if (command === "register-scripts") {
          const res = await deployer.registerGlobalWithdrawScripts();
          if (asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(
              `Registered ${res.registered.length} withdraw-zero script(s), skipped ${res.skipped.length} (tx=${res.txHash ?? "none"}).`,
            );
          }
          return 0;
        }

        if (command === "init-factory") {
          const res = await deployer.bootstrapFactory({
            ...(typeof values["metadata-uri"] === "string"
              ? { metadataUri: values["metadata-uri"] }
              : {}),
          });
          if (asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(
              `Factory ${res.skipped ? "already live" : "bootstrapped"}: policy=${res.factoryPolicy} tx=${res.txHash}`,
            );
          }
          return 0;
        }

        // command === "deploy-vault"
        const res = await deployer.deployVault({
          shareMode: vaultArgs!.shareMode,
          vaultKind: vaultArgs!.vaultKind,
          underlying: vaultArgs!.underlying,
          ...(typeof values["share-label"] === "string"
            ? { shareLabel: values["share-label"] }
            : {}),
          factoryRegistered: Boolean(values.factory),
          ...(vaultArgs!.cip113Shares
            ? { cip113Shares: vaultArgs!.cip113Shares, registerIssuanceLogic: true }
            : {}),
        });

        if (asJson) {
          stdout(JSON.stringify(res, bigIntReplacer, 2));
        } else {
          stdout(`Deployed vault ${res.vaultId} (${res.record.shareMode}) tx=${res.txHash}`);
        }
        return 0;
      } finally {
        await live.cleanup();
      }
    }

    stderr(`Unknown command: ${command}`);
    printUsage(stderr);
    return 2;
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function main(): Promise<void> {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}

function isDirectCliInvocation(): boolean {
  if (
    typeof process === "undefined" ||
    !Array.isArray(process.argv) ||
    typeof process.argv[1] !== "string"
  ) {
    return false;
  }
  const argPath = resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(argPath).href) return true;
  try {
    return realpathSync(argPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  void main();
}
