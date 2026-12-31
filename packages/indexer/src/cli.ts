#!/usr/bin/env node
// Production `cvs-indexer` CLI entrypoint & testable daemon lifecycle orchestrator.

import { realpathSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import {
  buildInternalAuthFromConfig,
  loadReferenceScriptsFromManifest,
  parseIndexerCliConfig,
  resolveNetworkParams,
  type IndexerCliConfig,
} from "./cli-config.ts";
import { createIndexerStore, type IndexerStore } from "./db.ts";
import { CvsBlockIngestor } from "./ingestor.ts";
import {
  OgmiosChainSyncSupervisor,
  type OgmiosChainSyncSupervisorOptions,
} from "./ogmios-supervisor.ts";
import {
  createIndexerLogger,
  redactIndexerConfig,
  redactUrlCredentialsInText,
  type Logger,
} from "./ops/logger.ts";
import { createIndexerMetrics, type IndexerMetrics } from "./ops/metrics.ts";
import { CvsReadEngine } from "./read-engine.ts";
import { createIndexerRouter, createNodeHttpServer, type IndexerRouter } from "./server.ts";

export interface RunIndexerDaemonOptions {
  readonly config: IndexerCliConfig;
  readonly logger?: Logger;
  readonly metrics?: IndexerMetrics;
  readonly collectDefaultMetrics?: boolean;
  /** Install `SIGINT` / `SIGTERM` handlers that invoke `shutdown()` (default `false`; enabled in `main()`). */
  readonly installSignalHandlers?: boolean;
  readonly supervisorOptions?: Partial<
    Omit<OgmiosChainSyncSupervisorOptions, "ingestor" | "ogmiosUrl" | "metrics" | "logger">
  >;
}

export interface IndexerDaemonHandle {
  readonly config: IndexerCliConfig;
  readonly store: IndexerStore;
  readonly ingestor: CvsBlockIngestor;
  readonly readEngine: CvsReadEngine;
  readonly router: IndexerRouter;
  readonly server: HttpServer;
  readonly port: number;
  readonly metricsServer: HttpServer | null;
  readonly metricsPort: number | null;
  readonly supervisor: OgmiosChainSyncSupervisor | null;
  readonly metrics: IndexerMetrics;
  readonly logger: Logger;
  shutdown(reason?: string): Promise<void>;
}

function listenServer(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to resolve listening TCP port"));
        return;
      }
      resolvePort(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeHttpServer(server: HttpServer, graceTimeoutMs?: number): Promise<void> {
  return new Promise<void>((resolveClose) => {
    if (!server.listening) {
      server.closeIdleConnections?.();
      resolveClose();
      return;
    }
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      resolveClose();
    };
    server.close(() => finish());
    server.closeIdleConnections?.();
    if (graceTimeoutMs !== undefined && graceTimeoutMs > 0) {
      graceTimer = setTimeout(() => {
        graceTimer = null;
        server.closeAllConnections?.();
      }, graceTimeoutMs);
      graceTimer.unref?.();
    }
  });
}

function flushLogger(logger: Logger): Promise<void> {
  return new Promise<void>((resolveFlush) => {
    try {
      logger.flush(() => resolveFlush());
    } catch {
      resolveFlush();
    }
  });
}

function createDedicatedMetricsServer(
  metrics: IndexerMetrics,
  readEngine: CvsReadEngine,
  logger?: Logger,
): HttpServer {
  const app = new Hono({ strict: false });

  app.get("/metrics", async () => {
    await metrics.refreshNavStaleness(readEngine.ingestor.db).catch(() => undefined);
    const body = await metrics.renderMetrics();
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": metrics.contentType,
        "cache-control": "no-store",
      },
    });
  });

  app.all("/metrics", () => {
    return new Response(
      JSON.stringify({
        error: "METHOD_NOT_ALLOWED",
        message: "Method not allowed; expected GET",
        details: { allowed: ["GET"] },
      }),
      {
        status: 405,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          allow: "GET",
        },
      },
    );
  });

  app.get("/health/live", async () => {
    const res = await readEngine.healthLive();
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  });

  app.all("/health/live", () => {
    return new Response(
      JSON.stringify({
        error: "METHOD_NOT_ALLOWED",
        message: "Method not allowed; expected GET",
        details: { allowed: ["GET"] },
      }),
      {
        status: 405,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          allow: "GET",
        },
      },
    );
  });

  app.notFound(() => {
    return new Response(JSON.stringify({ error: "NOT_FOUND", message: "Route not found" }), {
      status: 404,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  });

  app.onError((err: Error) => {
    logger?.error(
      { err: redactUrlCredentialsInText(err.message) },
      "dedicated metrics server error",
    );
    return new Response(
      JSON.stringify({ error: "INTERNAL_ERROR", message: "Internal server error" }),
      {
        status: 500,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  });

  return createAdaptorServer({
    fetch: (request: Request) => app.fetch(request),
  }) as HttpServer;
}

/**
 * Boot a complete `cvs-indexer` runtime (DB store, block ingestor, OpenAPI v1 HTTP server,
 * optional dedicated Prometheus metrics server, and optional Ogmios ChainSync supervisor).
 */
export async function runIndexerDaemon(
  opts: RunIndexerDaemonOptions,
): Promise<IndexerDaemonHandle> {
  const { config } = opts;
  const logger =
    opts.logger ??
    createIndexerLogger({
      level: config.logLevel,
      service: "cvs-indexer",
      network: config.network,
    });
  const metrics =
    opts.metrics ??
    createIndexerMetrics({
      collectDefaultMetrics: opts.collectDefaultMetrics ?? false,
    });

  logger.info({ config: redactIndexerConfig(config) }, "starting cvs-indexer");

  let store: IndexerStore | null = null;
  let server: HttpServer | null = null;
  let metricsServer: HttpServer | null = null;
  let supervisor: OgmiosChainSyncSupervisor | null = null;

  try {
    store = await createIndexerStore({
      url: config.databaseUrl,
      poolMax: config.pgPoolMax,
      idleTimeoutSec: config.pgIdleTimeoutSec,
      connectTimeoutSec: config.pgConnectTimeoutSec,
      rollbackWindowDepth: config.rollbackWindowDepth,
    });

    const net = resolveNetworkParams(config.network, config.customSlotConfig);
    const manifestRefs =
      config.manifestPath !== undefined
        ? loadReferenceScriptsFromManifest(config.manifestPath)
        : undefined;
    const ingestor = new CvsBlockIngestor({
      db: store,
      networkId: net.networkId,
      networkMagic: net.networkMagic,
      slotConfig: net.slotConfig,
      trackedFactories: config.trackedFactories,
      trackedVaults: config.trackedVaults,
      trackAllFactories: config.trackAllFactories,
      trackAllVaults: config.trackAllVaults,
      maxReadyLagSlots: config.maxReadyLagSlots,
      maxReadyTipAgeMs: config.maxReadyTipAgeMs,
      rollbackWindowDepth: config.rollbackWindowDepth,
      ...(manifestRefs !== undefined
        ? {
            referenceScripts: manifestRefs.referenceScripts,
            vaultReferenceScripts: manifestRefs.vaultReferenceScripts,
          }
        : {}),
    });
    await ingestor.init();

    if (config.ogmiosUrl !== undefined) {
      // Wire readiness upstream guard BEFORE binding the HTTP listener so /v1/health/ready never
      // returns a false 200 OK during startup before ChainSync connects.
      ingestor.setUpstreamConnectedProvider(() => supervisor?.isConnected() ?? false);
    }

    const readEngine = new CvsReadEngine(ingestor);
    const exposeMetricsOnMain = config.metricsPort === undefined && config.exposeMetrics;
    const router = createIndexerRouter(readEngine, {
      corsOrigin: config.corsOrigin,
      internalAuth: buildInternalAuthFromConfig(config),
      navCommittees: config.navCommittees,
      requireCommitteeVerification: config.requireCommitteeVerification,
      metrics,
      logger,
      exposeMetricsEndpoint: exposeMetricsOnMain,
    });

    server = createNodeHttpServer(router);
    const boundPort = await listenServer(server, config.port, config.host);

    let boundMetricsPort: number | null = null;
    if (config.metricsPort !== undefined) {
      metricsServer = createDedicatedMetricsServer(metrics, readEngine, logger);
      boundMetricsPort = await listenServer(metricsServer, config.metricsPort, config.host);
    }

    if (config.ogmiosUrl !== undefined) {
      const definedSupervisorOpts: Partial<
        Omit<OgmiosChainSyncSupervisorOptions, "ingestor" | "ogmiosUrl" | "metrics" | "logger">
      > = {};
      if (opts.supervisorOptions !== undefined) {
        for (const [k, v] of Object.entries(opts.supervisorOptions)) {
          if (v !== undefined) {
            (definedSupervisorOpts as Record<string, unknown>)[k] = v;
          }
        }
      }
      const userOnConnected = definedSupervisorOpts.onConnected;
      supervisor = new OgmiosChainSyncSupervisor({
        ingestor,
        ogmiosUrl: config.ogmiosUrl,
        inFlight: config.ogmiosInFlight,
        ...(config.ogmiosInitialPoint !== undefined
          ? { initialPoints: [config.ogmiosInitialPoint, "origin"] as const }
          : {}),
        maxBackoffMs: config.ogmiosReconnectMaxMs,
        connectTimeoutMs: config.ogmiosConnectTimeoutMs,
        staleTimeoutMs: config.ogmiosStaleTimeoutMs,
        metrics,
        logger,
        ...definedSupervisorOpts,
        onConnected: (intersection, tip) => {
          if (config.ogmiosInitialPoint !== undefined && intersection === "origin") {
            logger.warn(
              {
                configuredInitialPoint: config.ogmiosInitialPoint,
                tipSlot: tip?.slot ?? 0,
              },
              "OGMIOS_INITIAL_POINT was not found on chain; fell back to origin",
            );
          }
          userOnConnected?.(intersection, tip);
        },
      });
      supervisor.start();
    }

    const activeStore = store;
    const activeServer = server;
    const activeMetricsServer = metricsServer;
    const activeSupervisor = supervisor;

    let shutdownPromise: Promise<void> | null = null;
    const removeSignalHandlers = (): void => {
      if (onSigInt !== null) {
        process.off("SIGINT", onSigInt);
        onSigInt = null;
      }
      if (onSigTerm !== null) {
        process.off("SIGTERM", onSigTerm);
        onSigTerm = null;
      }
    };

    const shutdown = (reason = "shutdown"): Promise<void> => {
      if (shutdownPromise !== null) {
        return shutdownPromise;
      }
      removeSignalHandlers();
      logger.info({ reason }, "shutting down cvs-indexer");

      const httpGraceMs = Math.min(
        Math.max(100, Math.floor(config.shutdownTimeoutMs * 0.6)),
        Math.max(50, config.shutdownTimeoutMs - 50),
      );

      const runShutdown = async (): Promise<void> => {
        // 1. Stop Ogmios intake concurrently with closing HTTP servers so no new blocks ingest during HTTP drain
        const drainTasks: Promise<void>[] = [
          closeHttpServer(activeServer, httpGraceMs).catch(() => undefined),
        ];
        if (activeSupervisor !== null) {
          drainTasks.push(activeSupervisor.stop().catch(() => undefined));
        }
        if (activeMetricsServer !== null) {
          drainTasks.push(closeHttpServer(activeMetricsServer, httpGraceMs).catch(() => undefined));
        }
        await Promise.all(drainTasks);
        // 2. Drain DB pool / close SQLite store
        await activeStore.close().catch(() => undefined);
        // 3. Flush Pino logger
        logger.info({ reason }, "cvs-indexer shutdown complete");
        await flushLogger(logger);
      };

      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const bounded = Promise.race([
        runShutdown(),
        new Promise<void>((resolveTimeout) => {
          timeoutHandle = setTimeout(() => {
            activeServer.closeAllConnections?.();
            activeMetricsServer?.closeAllConnections?.();
            resolveTimeout();
          }, config.shutdownTimeoutMs);
          timeoutHandle.unref?.();
        }),
      ]).finally(() => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      });

      shutdownPromise = bounded;
      return shutdownPromise;
    };

    let onSigInt: (() => void) | null = null;
    let onSigTerm: (() => void) | null = null;
    if (opts.installSignalHandlers === true) {
      onSigInt = () => {
        void shutdown("SIGINT");
      };
      onSigTerm = () => {
        void shutdown("SIGTERM");
      };
      process.once("SIGINT", onSigInt);
      process.once("SIGTERM", onSigTerm);
    }

    logger.info(
      {
        host: config.host,
        port: boundPort,
        metricsPort: boundMetricsPort,
        exposeMetricsOnMain,
        ogmiosEnabled: activeSupervisor !== null,
      },
      "cvs-indexer listening",
    );

    return {
      config,
      store: activeStore,
      ingestor,
      readEngine,
      router,
      server: activeServer,
      port: boundPort,
      metricsServer: activeMetricsServer,
      metricsPort: boundMetricsPort,
      supervisor: activeSupervisor,
      metrics,
      logger,
      shutdown,
    };
  } catch (err) {
    if (supervisor !== null) {
      await supervisor.stop().catch(() => undefined);
    }
    if (metricsServer !== null) {
      await closeHttpServer(metricsServer).catch(() => undefined);
    }
    if (server !== null) {
      await closeHttpServer(server).catch(() => undefined);
    }
    if (store !== null) {
      await store.close().catch(() => undefined);
    }
    throw err;
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<IndexerDaemonHandle | null> {
  const parsed = parseIndexerCliConfig({ argv, env });
  if (parsed.help) {
    process.stdout.write(parsed.helpText);
    return null;
  }
  if (parsed.version) {
    process.stdout.write(`${parsed.versionText}\n`);
    return null;
  }
  return runIndexerDaemon({
    config: parsed.config,
    collectDefaultMetrics: true,
    installSignalHandlers: true,
  });
}

function isCliEntrypoint(): boolean {
  if (typeof process === "undefined" || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isCliEntrypoint()) {
  main().catch((err) => {
    const message = redactUrlCredentialsInText(err instanceof Error ? err.message : String(err));
    process.stderr.write(`cvs-indexer fatal error: ${message}\n`);
    process.exitCode = 1;
  });
}
