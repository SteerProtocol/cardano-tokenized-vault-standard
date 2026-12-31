#!/usr/bin/env node
// CVS-WIRE-3 Deployment CLI (`cvs-deploy`) — Subcommand CLI powered by `commander`
// and Node 24 scoped `parseEnv()` (never mutates global `process.env`).

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Core } from "@blaze-cardano/sdk";
import type { Address, Asset, Cip113ProtocolRef, Hash32 } from "@cvs/core";
import { loadCvsBlueprint } from "@cvs/schemas";
import {
  InMemoryMockTxAdapter,
  decodeCardanoAddressHex,
  encodeCardanoAddressHex,
  type CardanoNetworkId,
} from "@cvs/tx";
import { Command, CommanderError, InvalidArgumentError } from "commander";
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

interface CommonCliOptions {
  readonly envFile?: string;
  readonly blueprint?: string;
  readonly manifest?: string;
  readonly network?: DeploymentNetwork;
  readonly networkMagic?: number;
  readonly networkDomain?: Hash32;
  readonly json?: boolean;
}

interface HolderCliOptions extends CommonCliOptions {
  readonly holder?: string;
}

interface InitFactoryCliOptions extends HolderCliOptions {
  readonly metadataUri?: string;
  readonly enableEpoch?: boolean;
  readonly enableManaged?: boolean;
  readonly publishFactoryMintRef?: boolean;
}

interface DeployVaultCliOptions extends HolderCliOptions {
  readonly mode: "cip68" | "cip113";
  readonly factory: boolean;
  readonly underlying?: Asset;
  readonly shareLabel?: string;
  readonly vaultKind: "sync" | "async" | "hybrid";
  readonly enableEpoch?: boolean;
  readonly publishVaultMintRef?: boolean;
  readonly cip113ProtocolJson?: string;
  readonly cip113SharePolicy?: string;
  readonly cip113TransferValidator?: string;
}

interface VerifyCliOptions extends CommonCliOptions {
  readonly onChain: boolean;
}

interface E2eCliOptions extends CommonCliOptions {
  readonly mode: "live";
  readonly report?: string;
}

const DEFAULT_BLUEPRINT_URL = new URL("../../../contracts/plutus.json", import.meta.url);
const DEPLOY_CLI_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      readonly version?: string;
    };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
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
      "Blueprint file not found; pass --blueprint <path-to-plutus.json>",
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

function parseNetworkArg(raw: string): DeploymentNetwork {
  const parsed = DeploymentNetworkSchema.safeParse(raw.toLowerCase());
  if (!parsed.success) {
    throw new InvalidArgumentError(
      `Invalid --network "${raw}": expected preview, preprod, mainnet, or custom`,
    );
  }
  return parsed.data;
}

function parseNetworkMagicArg(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed)) {
    throw new InvalidArgumentError(
      `Invalid --network-magic "${raw}": expected uint32 integer 0..4294967295`,
    );
  }
  const value = BigInt(trimmed);
  if (value < 0n || value > 4_294_967_295n) {
    throw new InvalidArgumentError(
      `Invalid --network-magic "${raw}": expected uint32 integer 0..4294967295`,
    );
  }
  return Number(value);
}

function parseNetworkDomainArg(raw: string): Hash32 {
  const trimmed = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new InvalidArgumentError(
      `Invalid --network-domain "${raw}": expected 64-character hex string (Hash32)`,
    );
  }
  return trimmed.toLowerCase();
}

function parseVaultModeArg(raw: string): "cip68" | "cip113" {
  const lower = raw.toLowerCase();
  if (lower !== "cip68" && lower !== "cip113") {
    throw new InvalidArgumentError(`Invalid --mode "${raw}": expected "cip68" or "cip113"`);
  }
  return lower;
}

function parseVaultKindArg(raw: string): "sync" | "async" | "hybrid" {
  const lower = raw.toLowerCase();
  if (lower !== "sync" && lower !== "async" && lower !== "hybrid") {
    throw new InvalidArgumentError(
      `Invalid --vault-kind "${raw}": expected "sync", "async", or "hybrid"`,
    );
  }
  return lower;
}

function parseE2eModeArg(raw: string): "live" {
  const lower = raw.toLowerCase();
  if (lower !== "live") {
    throw new InvalidArgumentError(`Invalid --mode "${raw}": expected "live"`);
  }
  return "live";
}

function parseUnderlyingArg(raw?: string): Asset {
  if (!raw || raw.toLowerCase() === "ada" || raw.toLowerCase() === "lovelace") {
    return { kind: "Ada" };
  }
  const dot = raw.indexOf(".");
  if (dot !== 56) {
    throw new InvalidArgumentError(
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
    throw new InvalidArgumentError(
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

function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

interface ResolvedRuntimeContext {
  readonly effectiveEnv: LiveDeployEnvConfig;
  readonly network: DeploymentNetwork;
  readonly networkId: CardanoNetworkId;
  readonly networkMagic?: number;
  readonly networkDomain?: Hash32;
  readonly slotConfig: ReturnType<typeof slotConfigForNetwork>;
  readonly blueprintPath?: string;
  readonly manifestPath: string;
  readonly explicitManifest: boolean;
  readonly asJson: boolean;
}

function resolveRuntimeContext(opts: HolderCliOptions): ResolvedRuntimeContext {
  const scopedEnv = buildScopedEnv(opts.envFile);
  if (opts.network !== undefined) {
    // Ensure loadLiveDeployEnv validates HOLDER_ADDRESS_BECH32 against the effective CLI --network
    scopedEnv["CVS_NETWORK"] = opts.network;
  }
  if (opts.holder !== undefined) {
    // CLI --holder overrides ambient/.env HOLDER_ADDRESS_BECH32 so a different-network env value does not fail validation
    Reflect.deleteProperty(scopedEnv, "HOLDER_ADDRESS_BECH32");
  }
  if (opts.networkMagic !== undefined) {
    Reflect.deleteProperty(scopedEnv, "CVS_NETWORK_MAGIC");
  }
  if (opts.networkDomain !== undefined) {
    Reflect.deleteProperty(scopedEnv, "CVS_NETWORK_DOMAIN");
  }
  const envCfg = loadLiveDeployEnv(scopedEnv);
  const network: DeploymentNetwork = opts.network ?? envCfg.network;
  const networkId = networkIdForDeploymentNetwork(network);
  const networkMagic = opts.networkMagic ?? envCfg.networkMagic;
  const networkDomain =
    opts.networkDomain ?? (opts.networkMagic !== undefined ? undefined : envCfg.networkDomain);
  const slotConfig = envCfg.slotConfig;
  const effectiveEnv: LiveDeployEnvConfig = {
    ...envCfg,
    network,
    networkId,
    ...(networkMagic !== undefined ? { networkMagic } : {}),
    ...(networkDomain !== undefined ? { networkDomain } : {}),
    slotConfig,
  };
  const explicitManifest = opts.manifest !== undefined;
  const manifestPath =
    opts.manifest !== undefined
      ? resolve(opts.manifest)
      : effectiveEnv.manifestPath
        ? resolve(effectiveEnv.manifestPath)
        : defaultManifestPathForNetwork(network);

  return {
    effectiveEnv,
    network,
    networkId,
    ...(networkMagic !== undefined ? { networkMagic } : {}),
    ...(networkDomain !== undefined ? { networkDomain } : {}),
    slotConfig,
    ...(opts.blueprint !== undefined ? { blueprintPath: opts.blueprint } : {}),
    manifestPath,
    explicitManifest,
    asJson: Boolean(opts.json),
  };
}

function addCommonOptions(cmd: Command): Command {
  return cmd
    .option("--env-file <path>", "Load environment variables from .env file (overrides ambient env)")
    .option("--blueprint <path>", "Path to compiled plutus.json blueprint")
    .option("--manifest <path>", "Path to deployment manifest JSON")
    .option("--network <name>", "preview | preprod | mainnet | custom", parseNetworkArg)
    .option(
      "--network-magic <u32>",
      "Custom Cardano network magic uint32 (overrides CVS_NETWORK_MAGIC)",
      parseNetworkMagicArg,
    )
    .option(
      "--network-domain <hash32>",
      "Explicit 64-hex networkDomain override (overrides CVS_NETWORK_DOMAIN)",
      parseNetworkDomainArg,
    )
    .option("--json", "Emit structured JSON output");
}

function trimSingleTrailingNewline(s: string): string {
  return s.endsWith("\n") ? s.slice(0, -1) : s;
}

async function runLiveDeploymentCommand(
  opts: HolderCliOptions,
  execute: (
    deployer: CvsDeployer,
    ctx: ResolvedRuntimeContext,
  ) => Promise<number>,
): Promise<number> {
  const ctx = resolveRuntimeContext(opts);
  const explicitHolderAddress =
    opts.holder !== undefined
      ? resolveAddressFromBech32OrHex(opts.holder, ctx.networkId, ctx.network)
      : undefined;

  const { blueprint, blueprintHash, compilerVersion } = readBlueprintWithMeta(ctx.blueprintPath);
  const live = await createLiveBlazeTxAdapter(ctx.effectiveEnv);
  try {
    const existingManifest = existsSync(ctx.manifestPath)
      ? loadManifest(ctx.manifestPath)
      : undefined;

    const deployer = new CvsDeployer({
      adapter: live.adapter,
      blueprint,
      blueprintHash,
      compilerVersion,
      network: ctx.network,
      networkId: ctx.networkId,
      ...(ctx.networkMagic !== undefined ? { networkMagic: ctx.networkMagic } : {}),
      ...(ctx.networkDomain !== undefined ? { networkDomain: ctx.networkDomain } : {}),
      slotConfig: ctx.slotConfig,
      payerAddress: live.payerAddress,
      payerKeyHash: live.payerKeyHash,
      holderAddress: explicitHolderAddress ?? live.holderAddress,
      manifestPath: ctx.manifestPath,
      ...(existingManifest ? { manifest: existingManifest } : {}),
      awaitConfirmation: (txHash) => live.awaitConfirmation(txHash, 180_000),
      ...(live.ogmios
        ? {
            checkStakeRegistered: (h) => live.ogmios!.isStakeCredentialRegistered(h),
          }
        : {}),
    });

    return await execute(deployer, ctx);
  } finally {
    await live.cleanup();
  }
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  let exitCode = 0;

  const program = new Command("cvs-deploy");
  program
    .description("CVS-WIRE-3 Deployment CLI (cvs-deploy)")
    .version(DEPLOY_CLI_VERSION, "-v, --version", "Output the CLI version")
    .exitOverride()
    .showHelpAfterError(false)
    .configureOutput({
      writeOut: (s) => stdout(trimSingleTrailingNewline(s)),
      writeErr: (s) => stderr(trimSingleTrailingNewline(s)),
    });
  addCommonOptions(program);

  // --------------------------------------------------------------------------
  // Command: plan (read-only dry-run, works offline OR against live provider)
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("plan")
      .description(
        "Read-only dry-run: script sizes, Conway min-UTxO ADA, cert deposits, pending actions",
      )
      .option("--holder <address>", "Reference script holder address (bech32 or hex)")
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<HolderCliOptions>();
        const ctx = resolveRuntimeContext(opts);
        const { blueprint, blueprintHash, compilerVersion } = readBlueprintWithMeta(
          ctx.blueprintPath,
        );
        const existingManifest: DeploymentManifestV1 | undefined = existsSync(ctx.manifestPath)
          ? loadManifest(ctx.manifestPath)
          : undefined;

        let holderAddress: Address = PLACEHOLDER_ADDRESS;
        if (opts.holder !== undefined) {
          holderAddress = resolveAddressFromBech32OrHex(opts.holder, ctx.networkId, ctx.network);
        } else if (existingManifest) {
          const decodedExisting = decodeCardanoAddressHex(existingManifest.holderAddressHex);
          if (decodedExisting.networkId !== ctx.networkId) {
            throw new Error(
              `Manifest holderAddressHex network mismatch: decoded networkId=${decodedExisting.networkId}, expected ${ctx.networkId} for network "${ctx.network}"`,
            );
          }
          holderAddress = decodedExisting.address;
        } else if (ctx.effectiveEnv.holderAddressBech32) {
          holderAddress = resolveAddressFromBech32OrHex(
            ctx.effectiveEnv.holderAddressBech32,
            ctx.networkId,
            ctx.network,
          );
        }

        const adapter = new InMemoryMockTxAdapter({
          networkId: ctx.networkId,
          slotConfig: ctx.slotConfig,
        });
        const manifest =
          existingManifest ??
          createEmptyManifest({
            network: ctx.network,
            networkId: ctx.networkId,
            blueprintHash,
            compilerVersion,
            holderAddressHex: encodeCardanoAddressHex(ctx.networkId, holderAddress),
          });

        const deployer = new CvsDeployer({
          adapter,
          blueprint,
          blueprintHash,
          compilerVersion,
          network: ctx.network,
          networkId: ctx.networkId,
          ...(ctx.networkMagic !== undefined ? { networkMagic: ctx.networkMagic } : {}),
          ...(ctx.networkDomain !== undefined ? { networkDomain: ctx.networkDomain } : {}),
          slotConfig: ctx.slotConfig,
          payerAddress: holderAddress,
          payerKeyHash: holderAddress.paymentCredential.hash,
          holderAddress,
          manifest,
        });

        const summary = await deployer.planDeployment();
        if (ctx.asJson) {
          stdout(JSON.stringify(summary, bigIntReplacer, 2));
        } else {
          stdout(`CVS-WIRE-3 Deployment Plan (${summary.network}, networkId=${summary.networkId})`);
          stdout(`Blueprint SHA-256: ${summary.blueprintHash}`);
          stdout(
            `Pending global ref scripts: ${summary.pendingRefScriptCount}/${GLOBAL_REF_SCRIPT_SPECS.length}`,
          );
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
        exitCode = 0;
      }),
  );

  // --------------------------------------------------------------------------
  // Command: publish-refs
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("publish-refs")
      .description(
        `Publish all ${GLOBAL_REF_SCRIPT_SPECS.length} global unparameterized Plutus V3 reference scripts`,
      )
      .option("--holder <address>", "Reference script holder address (bech32 or hex)")
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<HolderCliOptions>();
        exitCode = await runLiveDeploymentCommand(opts, async (deployer, ctx) => {
          const res = await deployer.publishGlobalRefScripts();
          if (ctx.asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(
              `Published ${res.published.length} ref script(s), skipped ${res.skipped.length}. Manifest saved to ${ctx.manifestPath}`,
            );
          }
          return 0;
        });
      }),
  );

  // --------------------------------------------------------------------------
  // Command: register-scripts
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("register-scripts")
      .description(
        `Register all ${GLOBAL_WITHDRAW_ZERO_KEYS.length} global withdraw-zero stake script credentials`,
      )
      .option("--holder <address>", "Reference script holder address (bech32 or hex)")
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<HolderCliOptions>();
        exitCode = await runLiveDeploymentCommand(opts, async (deployer, ctx) => {
          const res = await deployer.registerGlobalWithdrawScripts();
          if (ctx.asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(
              `Registered ${res.registered.length} withdraw-zero script(s), skipped ${res.skipped.length} (tx=${res.txHash ?? "none"}).`,
            );
          }
          return 0;
        });
      }),
  );

  // --------------------------------------------------------------------------
  // Command: init-factory
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("init-factory")
      .description("Bootstrap curated Factory Registry (factory_mint + registry_guard)")
      .option("--holder <address>", "Reference script holder address (bech32 or hex)")
      .option("--metadata-uri <uri>", "Optional factory registry metadata URI")
      .option("--enable-epoch", "Enable pro-rata epoch settlement module in factory template", false)
      .option("--enable-managed", "Enable ManagedVault module in factory template", false)
      .option(
        "--publish-factory-mint-ref",
        "Publish parameterized factory_mint(seed, registryGuard) as a reference script and record factoryMintRef in manifest",
        false,
      )
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<InitFactoryCliOptions>();
        exitCode = await runLiveDeploymentCommand(opts, async (deployer, ctx) => {
          const res = await deployer.bootstrapFactory({
            ...(opts.metadataUri !== undefined ? { metadataUri: opts.metadataUri } : {}),
            ...(opts.enableEpoch ? { enableEpoch: true } : {}),
            ...(opts.enableManaged ? { enableManaged: true } : {}),
            ...(opts.publishFactoryMintRef ? { publishFactoryMintRef: true } : {}),
          });
          if (ctx.asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(
              `Factory ${res.skipped ? "already live" : "bootstrapped"}: policy=${res.factoryPolicy} tx=${res.txHash}`,
            );
          }
          return 0;
        });
      }),
  );

  // --------------------------------------------------------------------------
  // Command: deploy-vault
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("deploy-vault")
      .description("Deploy a CIP-68 or CIP-113 vault (standalone or factory-registered)")
      .option("--holder <address>", "Reference script holder address (bech32 or hex)")
      .option("--mode <mode>", "Vault share mode: cip68 | cip113", parseVaultModeArg, "cip68")
      .option("--factory", "Register vault in curated Factory Registry", false)
      .option("--underlying <asset>", "ada | <56-hex-policy>.<assetNameHex>", parseUnderlyingArg)
      .option("--share-label <ticker>", "Vault share token ticker label")
      .option(
        "--vault-kind <kind>",
        "Vault execution kind: sync | async | hybrid",
        parseVaultKindArg,
        "hybrid",
      )
      .option("--enable-epoch", "Enable pro-rata epoch settlement mode on vault", false)
      .option(
        "--publish-vault-mint-ref",
        "Publish parameterized vault_mint(seed) as a reference script and record vaultMintRef in manifest",
        false,
      )
      .option("--cip113-protocol-json <path>", "Path to CIP-113 protocol reference JSON")
      .option("--cip113-share-policy <hash28>", "28-byte hex CIP-113 share policy ID")
      .option("--cip113-transfer-validator <hash28>", "28-byte hex CIP-113 transfer validator hash")
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<DeployVaultCliOptions>();
        const underlying: Asset = opts.underlying ?? { kind: "Ada" };

        let cip113Shares:
          | {
              readonly sharePolicy: string;
              readonly protocol: Cip113ProtocolRef;
              readonly transferValidator: string;
            }
          | undefined;
        if (opts.mode === "cip113") {
          if (
            opts.cip113ProtocolJson === undefined ||
            opts.cip113SharePolicy === undefined ||
            opts.cip113TransferValidator === undefined
          ) {
            stderr(
              "deploy-vault --mode cip113 requires --cip113-protocol-json, --cip113-share-policy, and --cip113-transfer-validator",
            );
            exitCode = 2;
            return;
          }
          const rawProtocol = JSON.parse(
            readFileSync(resolve(opts.cip113ProtocolJson), "utf8"),
          ) as unknown;
          const protocol = Cip113ProtocolRecordSchema.parse(rawProtocol);
          const sharePolicy = Hash28Schema.parse(opts.cip113SharePolicy);
          const transferValidator = Hash28Schema.parse(opts.cip113TransferValidator);
          cip113Shares = {
            sharePolicy,
            protocol,
            transferValidator,
          };
        }

        const shareMode = opts.mode === "cip113" ? "Cip113Programmable" : "Cip68Default";

        exitCode = await runLiveDeploymentCommand(opts, async (deployer, ctx) => {
          const res = await deployer.deployVault({
            shareMode,
            vaultKind: opts.vaultKind,
            underlying,
            ...(ctx.networkMagic !== undefined ? { networkMagic: ctx.networkMagic } : {}),
            ...(ctx.networkDomain !== undefined ? { networkDomain: ctx.networkDomain } : {}),
            ...(opts.shareLabel !== undefined ? { shareLabel: opts.shareLabel } : {}),
            factoryRegistered: Boolean(opts.factory),
            ...(opts.enableEpoch ? { enableEpoch: true } : {}),
            ...(opts.publishVaultMintRef ? { publishVaultMintRef: true } : {}),
            ...(cip113Shares ? { cip113Shares, registerIssuanceLogic: true } : {}),
          });

          if (ctx.asJson) {
            stdout(JSON.stringify(res, bigIntReplacer, 2));
          } else {
            stdout(`Deployed vault ${res.vaultId} (${res.record.shareMode}) tx=${res.txHash}`);
          }
          return 0;
        });
      }),
  );

  // --------------------------------------------------------------------------
  // Command: verify (blueprint verification + optional --on-chain verification)
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("verify")
      .description("Verify manifest hashes against plutus.json (and live UTxOs with --on-chain)")
      .option("--on-chain", "Verify live UTxOs on-chain via configured provider", false)
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<VerifyCliOptions>();
        const ctx = resolveRuntimeContext(opts);
        if (!existsSync(ctx.manifestPath)) {
          stderr(`Manifest file not found: ${ctx.manifestPath}`);
          exitCode = 1;
          return;
        }
        const { rawJson, blueprint } = readBlueprintWithMeta(ctx.blueprintPath);
        const manifest = loadManifest(ctx.manifestPath);
        const bpReport = verifyManifestAgainstBlueprint(manifest, blueprint, rawJson);

        let onChainReport: Awaited<ReturnType<typeof verifyManifestOnChain>> | null = null;
        if (opts.onChain) {
          const live = await createReadOnlyLiveBlazeAdapter(ctx.effectiveEnv);
          try {
            onChainReport = await verifyManifestOnChain(manifest, live.adapter);
          } finally {
            await live.cleanup();
          }
        }

        const ok = bpReport.ok && (onChainReport === null || onChainReport.ok);
        if (ctx.asJson) {
          stdout(
            JSON.stringify({ ok, blueprint: bpReport, onChain: onChainReport }, bigIntReplacer, 2),
          );
        } else {
          stdout(`Manifest verification (${ctx.manifestPath}): ${ok ? "PASS" : "FAIL"}`);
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
        exitCode = ok ? 0 : 1;
      }),
  );

  // --------------------------------------------------------------------------
  // Command: e2e (--mode live --report <path>)
  // --------------------------------------------------------------------------
  addCommonOptions(
    program
      .command("e2e")
      .description("Run live end-to-end deployment + on-chain verification scenario")
      .option("--mode <mode>", "E2E execution mode: live", parseE2eModeArg, "live")
      .option("--report <path>", "Write canonical JSON E2E report to file path")
      .allowExcessArguments(false)
      .action(async (_opts, cmd: Command) => {
        const opts = cmd.optsWithGlobals<E2eCliOptions>();
        const ctx = resolveRuntimeContext(opts);

        const report = await runCvsE2eScenario({
          mode: opts.mode,
          ...(ctx.blueprintPath ? { blueprintPath: ctx.blueprintPath } : {}),
          ...(ctx.explicitManifest ? { manifestPath: ctx.manifestPath } : {}),
          network: ctx.network,
          envConfig: ctx.effectiveEnv,
        });

        if (opts.report !== undefined) {
          const reportPath = resolve(opts.report);
          mkdirSync(dirname(reportPath), { recursive: true });
          writeFileSync(reportPath, `${canonicalJsonStringify(report, 2)}\n`, "utf8");
        }

        if (ctx.asJson) {
          stdout(JSON.stringify(report, bigIntReplacer, 2));
        } else {
          stdout(
            `CVS-WIRE-3 E2E (${report.mode}/${report.network}): ${report.passed ? "PASS" : "FAIL"} (${report.durationMs}ms)`,
          );
          const exUnitsSuffix =
            report.totals.totalMem !== undefined && report.totals.totalSteps !== undefined
              ? ` mem=${report.totals.totalMem} steps=${report.totals.totalSteps}`
              : "";
          stdout(`  Txs=${report.totals.txCount}${exUnitsSuffix}`);
          stdout(
            `  Manifest refs=${report.manifest.globalRefScriptCount}/${GLOBAL_REF_SCRIPT_SPECS.length} withdraw=${report.manifest.registeredWithdrawScriptCount}/${GLOBAL_WITHDRAW_ZERO_KEYS.length} vaults=${report.manifest.vaultIds.length}`,
          );
          const reorgSuffix =
            report.reorgVerified !== undefined ? ` Reorg=${report.reorgVerified}` : "";
          stdout(
            `  Resume=${report.idempotentResumeVerified} Blueprint=${report.manifestBlueprintVerified} OnChain=${report.manifestOnChainVerified}${reorgSuffix}`,
          );
        }
        exitCode = report.passed ? 0 : 1;
      }),
  );

  if (argv.length === 0) {
    program.outputHelp();
    return 0;
  }

  try {
    await program.parseAsync([...argv], { from: "user" });
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.exitCode === 0 ? 0 : 2;
    }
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
