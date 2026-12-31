#!/usr/bin/env node
// CVS-WIRE-3 Production Keeper Daemon CLI (`cvs-keeper`).
// Orchestrates `KeeperRunner` with live `@blaze-cardano/sdk` + Ogmios adapter, structured `pino`
// logging with secret redaction, isolated `prom-client` metrics, `hono` ops server, and graceful drain.

import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CvsClient } from "@cvs/client";
import type { TxAdapter } from "@cvs/tx";
import type { Logger } from "pino";
import { KeeperRunner } from "./runner.ts";
import type {
  KeeperTelemetryHook,
  KeeperTickResult,
  KeeperWalletConfig,
  VaultKeeperConfig,
} from "./types.ts";
import {
  parseKeeperCliArgs,
  parseKeeperCliConfig,
  redactKeeperConfig,
  resolveVaultKeeperConfigsWithIndexer,
  type KeeperCliConfig,
  type VaultNavPublisherBinding,
} from "./daemon/config.ts";
import { createLiveKeeperAdapter } from "./daemon/live-adapter.ts";
import {
  createKeeperLogger,
  createKeeperMetrics,
  createKeeperOpsServer,
  flushKeeperLogger,
  tickHasErrors,
  type KeeperMetrics,
  type KeeperOpsServerHandle,
  type VaultCircuitSnapshot,
} from "./daemon/ops.ts";
import { formatError } from "./utils.ts";

export interface KeeperSignalTarget {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface KeeperDaemonHandle {
  readonly runner: KeeperRunner;
  readonly metrics: KeeperMetrics;
  readonly logger: Logger;
  readonly opsServer?: KeeperOpsServerHandle;
  readonly opsUrl?: string;
  readonly opsPort?: number;
  shutdown(signal?: string): Promise<void>;
}

export interface RunKeeperDaemonOptions {
  readonly config: KeeperCliConfig;
  readonly once?: boolean;
  readonly client?: CvsClient;
  readonly adapter?: TxAdapter;
  readonly wallet?: KeeperWalletConfig;
  readonly vaults?: readonly VaultKeeperConfig[];
  readonly navPublisherBindings?: Readonly<Record<string, VaultNavPublisherBinding>>;
  readonly logger?: Logger;
  readonly metrics?: KeeperMetrics;
  readonly nowMs?: () => bigint;
  readonly onEvent?: KeeperTelemetryHook;
  readonly signalTarget?: KeeperSignalTarget;
  readonly onReady?: (handle: KeeperDaemonHandle) => void | Promise<void>;
  readonly cleanupLive?: () => Promise<void>;
}

export interface RunKeeperDaemonResult {
  readonly exitCode: number;
  readonly tick?: KeeperTickResult;
  readonly metrics: KeeperMetrics;
}

export interface KeeperCliIo {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

export const KEEPER_CLI_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      readonly version?: string;
    };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export function formatKeeperUsage(): string {
  return [
    "CVS-WIRE-3 Keeper Daemon CLI (cvs-keeper)",
    "",
    "Usage:",
    "  cvs-keeper [options]",
    "",
    "Options:",
    "  --env-file <path>   Load environment variables from a .env file (overrides ambient env)",
    "  --once              Execute a single deterministic keeper tick and exit",
    "  --version, -v       Show the CLI version",
    "  --help, -h          Show this help message",
    "",
    "Environment variables:",
    "  INDEXER_URL                  Indexer base URL (http:// or https://, required)",
    "  CVS_NETWORK                  preview | preprod | mainnet | custom (default: preview)",
    "  CVS_CUSTOM_SLOT_ZERO_MS      Optional POSIX ms at zeroSlot when CVS_NETWORK=custom (default: preview zeroTimeMs)",
    "  CVS_CUSTOM_SLOT_LENGTH_MS    Optional slot length in ms when CVS_NETWORK=custom (default: 1000)",
    "  CVS_CUSTOM_ZERO_SLOT         Optional Shelley zeroSlot when CVS_NETWORK=custom (default: 0)",
    "  KUPO_URL                     Kupo HTTP endpoint (must be paired with OGMIOS_URL)",
    "  OGMIOS_URL                   Ogmios v6 endpoint (ws/wss/http/https, paired with KUPO_URL)",
    "  BLOCKFROST_PROJECT_ID        Blockfrost API key (alternative to Kupmios)",
    "  BLOCKFROST_URL               Custom Blockfrost base URL (required with BLOCKFROST_PROJECT_ID on custom)",
    "  KEEPER_SEED_PHRASE           BIP-39 mnemonic (mutually exclusive with KEEPER_PRIVATE_KEY_HEX)",
    "  KEEPER_PRIVATE_KEY_HEX       64-hex Ed25519 private key (mutually exclusive with KEEPER_SEED_PHRASE)",
    "  KEEPER_ADDRESS_INDEX         HD derivation address index (default: 0)",
    "  MANIFEST_PATH                Default deployment manifest JSON path for vault ref scripts",
    "  KEEPER_VAULTS_CONFIG         Path to vault config JSON (mutually exclusive with KEEPER_VAULTS_JSON)",
    "  KEEPER_VAULTS_JSON           Inline JSON array or { vaults: [...] } vault config",
    "  POLL_INTERVAL_MS             Polling cadence in ms (default: 5000)",
    "  MAX_BACKOFF_MS               Max exponential backoff in ms, >= POLL_INTERVAL_MS (default: 60000)",
    "  MAX_CONSECUTIVE_FAILURES     Circuit-breaker failure threshold per worker (default: 5)",
    "  COOLDOWN_MS                  Circuit-breaker cooldown duration in ms (default: 30000)",
    "  PENDING_STATE_TTL_MS         Pending STATE UTxO confirmation guard TTL in ms (default: 45000)",
    "  CLAIMS_ONLY                  Run only ClaimDeliveryWorker (default: false)",
    "  ENABLE_SETTLER               Enable async batch settler worker (default: true)",
    "  ENABLE_CLAIMS                Enable claim delivery worker (default: true)",
    "  ENABLE_RECOVERY              Enable expired request & escrow recovery worker (default: true)",
    "  ENABLE_FEE_COLLECTOR         Enable fee collector & safety checkpoint worker (default: false)",
    "  ENABLE_EPOCH_KEEPER          Enable pro-rata epoch lifecycle worker (default: false)",
    "  ENABLE_NAV_PUBLISHER         Enable pull-oracle NAV publisher worker (default: false)",
    "  HOST                         Ops HTTP server bind host (default: 127.0.0.1)",
    "  METRICS_PORT                 Optional ops HTTP server port (/health/live, /health/ready, /metrics)",
    "  SHUTDOWN_TIMEOUT_MS          Graceful drain timeout in ms (default: 10000)",
    "  LOG_LEVEL                    fatal | error | warn | info | debug | trace | silent (default: info)",
  ].join("\n");
}

function collectVaultCircuitSnapshots(
  runner: KeeperRunner,
  vaults: readonly VaultKeeperConfig[],
  nowMs: bigint,
): VaultCircuitSnapshot[] {
  return [
    {
      vaultId: "global",
      open: runner.hasAnyCircuitOpen(nowMs),
      consecutiveFailures: runner.getConsecutiveFailures(),
    },
    ...vaults.map((v) => ({
      vaultId: v.vaultId,
      open: runner.hasAnyCircuitOpen(nowMs, v.vaultId),
      consecutiveFailures: runner.getConsecutiveFailures(v.vaultId),
    })),
  ];
}

export async function runKeeperDaemon(opts: RunKeeperDaemonOptions): Promise<RunKeeperDaemonResult> {
  const { config } = opts;
  const logger = opts.logger ?? createKeeperLogger({ level: config.logLevel });
  const metrics = opts.metrics ?? createKeeperMetrics();
  const cleanups: (() => Promise<void>)[] = [];
  let cleanupsRan = false;

  const runLiveCleanups = async (): Promise<void> => {
    if (cleanupsRan) return;
    cleanupsRan = true;
    for (const fn of cleanups) {
      try {
        await fn();
      } catch (err) {
        logger.error({ error: formatError(err) }, "cleanup_failed");
      }
    }
  };

  if (opts.cleanupLive !== undefined) {
    cleanups.push(opts.cleanupLive);
  }

  let vaults: readonly VaultKeeperConfig[];
  let client: CvsClient;
  try {
    client = opts.client ?? new CvsClient({ baseUrl: config.indexerUrl });
    vaults =
      opts.vaults ??
      (await resolveVaultKeeperConfigsWithIndexer(config.vaults, client, {
        expectedNetworkId: config.networkId,
        requireVaultMintRef:
          opts.adapter === undefined &&
          !config.claimsOnly &&
          (config.enableSettler || config.enableFeeCollector),
        ...(opts.navPublisherBindings !== undefined
          ? { navPublisherBindings: opts.navPublisherBindings }
          : {}),
      }));
    if (
      opts.vaults === undefined &&
      config.enableNavPublisher === true &&
      !vaults.some((v) => v.navPublisher !== undefined && v.navPublisher.enabled !== false)
    ) {
      throw new Error(
        "ENABLE_NAV_PUBLISHER=true requires at least one vault with navPublisher enabled and bound",
      );
    }
  } catch (err) {
    await runLiveCleanups();
    await flushKeeperLogger(logger);
    throw err;
  }

  let adapter = opts.adapter;
  let wallet = opts.wallet;
  if (adapter === undefined || wallet === undefined) {
    try {
      const live = await createLiveKeeperAdapter(config);
      cleanups.push(() => live.cleanup());
      adapter = adapter ?? live.adapter;
      wallet = wallet ?? live.wallet;
    } catch (err) {
      await runLiveCleanups();
      await flushKeeperLogger(logger);
      throw err;
    }
  }

  const metricsHook = metrics.createTelemetryHook(logger);
  const combinedHook: KeeperTelemetryHook = (ev) => {
    metricsHook(ev);
    opts.onEvent?.(ev);
  };

  let runnerRef: KeeperRunner | null = null;
  let runner: KeeperRunner;
  try {
    runner = new KeeperRunner({
      client,
      adapter,
      wallet,
      vaults,
      pollIntervalMs: config.pollIntervalMs,
      maxBackoffMs: config.maxBackoffMs,
      maxConsecutiveFailures: config.maxConsecutiveFailures,
      cooldownMs: config.cooldownMs,
      pendingStateTtlMs: config.pendingStateTtlMs,
      claimsOnly: config.claimsOnly,
      enableSettler: config.enableSettler,
      enableClaims: config.enableClaims,
      enableRecovery: config.enableRecovery,
      enableFeeCollector: config.enableFeeCollector,
      enableEpochKeeper: config.enableEpochKeeper,
      enableNavPublisher: config.enableNavPublisher,
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      onEvent: combinedHook,
      onTick: (tick, durationMs) => {
        const vaultStates =
          runnerRef !== null
            ? collectVaultCircuitSnapshots(runnerRef, vaults, tick.timestampMs)
            : undefined;
        metrics.recordTick(tick, durationMs / 1_000, vaultStates);
      },
    });
    runnerRef = runner;
  } catch (err) {
    await runLiveCleanups();
    await flushKeeperLogger(logger);
    throw err;
  }

  logger.info(
    {
      mode: opts.once === true ? "once" : "daemon",
      config: redactKeeperConfig(config),
      vaultCount: vaults.length,
    },
    "keeper_starting",
  );

  // Single-tick mode (--once)
  if (opts.once === true) {
    try {
      const tick = await runner.runOnce();
      const hasErrors = tickHasErrors(tick);
      logger.info(
        {
          settled: tick.settled.length,
          claims: tick.claims.length,
          recoveries: tick.recoveries.length,
          navPublished: tick.navPublished,
          epochActions: tick.epochActions,
          feesCollected: tick.feesCollected,
          hasErrors,
        },
        "keeper_once_complete",
      );
      return { exitCode: hasErrors ? 1 : 0, tick, metrics };
    } catch (err) {
      metrics.ticksTotal.inc({ outcome: "error" });
      logger.error({ error: formatError(err) }, "keeper_once_failed");
      return { exitCode: 1, metrics };
    } finally {
      await runLiveCleanups();
      await flushKeeperLogger(logger);
    }
  }

  // Continuous daemon mode
  let opsServer: KeeperOpsServerHandle | undefined;
  let opsUrl: string | undefined;
  let opsPort: number | undefined;

  const signalTarget: KeeperSignalTarget = opts.signalTarget ?? process;
  let sigIntAttached = false;
  let sigTermAttached = false;
  let shutdownPromise: Promise<void> | null = null;
  let resolveDaemonDone!: () => void;
  const daemonDone = new Promise<void>((res) => {
    resolveDaemonDone = res;
  });

  const onSigInt = () => {
    void shutdown("SIGINT");
  };
  const onSigTerm = () => {
    void shutdown("SIGTERM");
  };

  const detachSignals = (): void => {
    if (sigIntAttached) {
      sigIntAttached = false;
      signalTarget.off("SIGINT", onSigInt);
    }
    if (sigTermAttached) {
      sigTermAttached = false;
      signalTarget.off("SIGTERM", onSigTerm);
    }
  };

  const shutdown = (signal = "manual"): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        logger.info({ signal, shutdownTimeoutMs: config.shutdownTimeoutMs }, "keeper_shutting_down");
        opsServer?.setShuttingDown("shutting_down");

        // Drain in-flight tick with a bounded timeout so shutdown never hangs indefinitely.
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const drainTimedOut = await Promise.race([
          runner.stopAndDrain().then(() => false),
          new Promise<boolean>((resolveTimeout) => {
            timeoutId = setTimeout(() => resolveTimeout(true), config.shutdownTimeoutMs);
            timeoutId.unref?.();
          }),
        ]);
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (drainTimedOut) {
          logger.warn({ shutdownTimeoutMs: config.shutdownTimeoutMs }, "keeper_drain_timeout_aborting");
          runner.stop();
        }

        if (opsServer !== undefined) {
          try {
            await opsServer.close();
          } catch (err) {
            logger.error({ error: formatError(err) }, "keeper_ops_close_failed");
          }
        }
        await runLiveCleanups();
        logger.info({ signal }, "keeper_stopped");
        await flushKeeperLogger(logger);
      } finally {
        detachSignals();
        resolveDaemonDone();
      }
    })();
    return shutdownPromise;
  };

  try {
    if (config.metricsPort !== undefined) {
      const maxTickStalenessMs = Math.max(
        120_000,
        config.pollIntervalMs * 6,
        config.maxBackoffMs + Math.max(30_000, config.pollIntervalMs * 2),
      );
      opsServer = createKeeperOpsServer({
        metrics,
        initialReady: false,
        liveness: {
          isRunning: () => runner.isRunning,
          getLastTickCompletedAtMs: () => runner.lastTickCompletedAtMs,
          getStartedAtMs: () => runner.startedAtMs,
          maxTickStalenessMs,
        },
      });
      const bound = await opsServer.start(config.host, config.metricsPort);
      opsUrl = bound.url;
      opsPort = bound.port;
      logger.info({ host: bound.host, port: bound.port, url: bound.url }, "keeper_ops_listening");
    }

    signalTarget.on("SIGINT", onSigInt);
    sigIntAttached = true;
    signalTarget.on("SIGTERM", onSigTerm);
    sigTermAttached = true;

    runner.start();
    opsServer?.setReady(true);

    const handle: KeeperDaemonHandle = {
      runner,
      metrics,
      logger,
      ...(opsServer !== undefined ? { opsServer } : {}),
      ...(opsUrl !== undefined ? { opsUrl } : {}),
      ...(opsPort !== undefined ? { opsPort } : {}),
      shutdown,
    };

    if (opts.onReady !== undefined) {
      await opts.onReady(handle);
    }
  } catch (err) {
    logger.error({ error: formatError(err) }, "keeper_fatal_error");
    opsServer?.setFatalError("fatal_error");
    if (runner.isRunning) {
      await shutdown("startup_error");
    } else {
      detachSignals();
      if (opsServer !== undefined) {
        try {
          await opsServer.close();
        } catch (closeErr) {
          logger.error({ error: formatError(closeErr) }, "keeper_ops_close_failed");
        }
      }
      await runLiveCleanups();
      await flushKeeperLogger(logger);
    }
    throw err;
  }

  await daemonDone;
  return { exitCode: 0, metrics };
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: KeeperCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  let cliArgs: ReturnType<typeof parseKeeperCliArgs>;
  try {
    cliArgs = parseKeeperCliArgs(argv);
  } catch (err) {
    stderr(`CLI argument error: ${formatError(err)}`);
    return 2;
  }

  if (cliArgs.help) {
    stdout(formatKeeperUsage());
    return 0;
  }

  if (cliArgs.version) {
    stdout(KEEPER_CLI_VERSION);
    return 0;
  }

  let config: KeeperCliConfig;
  try {
    ({ config } = parseKeeperCliConfig(argv, env));
  } catch (err) {
    stderr(`Configuration error: ${formatError(err)}`);
    return 2;
  }

  try {
    const result = await runKeeperDaemon({ config, once: cliArgs.once });
    return result.exitCode;
  } catch (err) {
    stderr(`Keeper fatal error: ${formatError(err)}`);
    return 1;
  }
}

function isDirectCliInvocation(): boolean {
  if (typeof process === "undefined" || !Array.isArray(process.argv) || typeof process.argv[1] !== "string") {
    return false;
  }
  const argPath = resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(argPath).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(argPath)).href;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
