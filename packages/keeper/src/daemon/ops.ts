// Structured `pino` logging (with secret redaction), isolated `prom-client` metrics registry,
// and `hono` + `@hono/node-server` operational HTTP server (`/health/live`, `/health/ready`, `/metrics`).

import type { AddressInfo } from "node:net";
import { createAdaptorServer, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import pino, { type DestinationStream, type Logger } from "pino";
import { Counter, Gauge, Histogram, Registry } from "prom-client";
import type {
  KeeperTelemetryEvent,
  KeeperTelemetryHook,
  KeeperTickResult,
} from "../types.ts";
import { redactUrlSecrets, type KeeperLogLevel } from "./config.ts";

const URL_REDACT_KEYS = new Set<string>([
  "indexerUrl",
  "kupoUrl",
  "ogmiosUrl",
  "blockfrostUrl",
  "url",
]);

export const KEEPER_LOG_REDACT_PATHS: readonly string[] = [
  "seedPhrase",
  "privateKeyHex",
  "blockfrostProjectId",
  "bearerToken",
  "hmacSecret",
  "indexerUrl",
  "kupoUrl",
  "ogmiosUrl",
  "blockfrostUrl",
  "url",
  "*.seedPhrase",
  "*.privateKeyHex",
  "*.blockfrostProjectId",
  "*.bearerToken",
  "*.hmacSecret",
  "*.indexerUrl",
  "*.kupoUrl",
  "*.ogmiosUrl",
  "*.blockfrostUrl",
  "*.url",
  "*.*.seedPhrase",
  "*.*.privateKeyHex",
  "*.*.blockfrostProjectId",
  "*.*.bearerToken",
  "*.*.hmacSecret",
  "*.*.indexerUrl",
  "*.*.kupoUrl",
  "*.*.ogmiosUrl",
  "*.*.blockfrostUrl",
  "*.*.url",
  "vaults[*].navPublisher.auth.bearerToken",
  "vaults[*].navPublisher.auth.hmacSecret",
  "*.vaults[*].navPublisher.auth.bearerToken",
  "*.vaults[*].navPublisher.auth.hmacSecret",
  "*.*.*.bearerToken",
  "*.*.*.hmacSecret",
  "*.*.*.*.bearerToken",
  "*.*.*.*.hmacSecret",
  "req.headers.authorization",
  'req.headers["x-cvs-signature"]',
  "headers.authorization",
  'headers["x-cvs-signature"]',
  "*.headers.authorization",
  '*.headers["x-cvs-signature"]',
];

export function keeperLogRedactCensor(value: unknown, path: string[]): unknown {
  if (value === undefined) return undefined;
  const leafKey = path[path.length - 1];
  if (leafKey !== undefined && URL_REDACT_KEYS.has(leafKey) && typeof value === "string") {
    return redactUrlSecrets(value);
  }
  return "[REDACTED]";
}

export interface CreateKeeperLoggerOptions {
  readonly level?: KeeperLogLevel;
  readonly name?: string;
  readonly destination?: DestinationStream;
}

export function createKeeperLogger(opts: CreateKeeperLoggerOptions = {}): Logger {
  const pinoOpts: pino.LoggerOptions = {
    name: opts.name ?? "cvs-keeper",
    level: opts.level ?? "info",
    redact: {
      paths: [...KEEPER_LOG_REDACT_PATHS],
      censor: keeperLogRedactCensor,
    },
  };
  return opts.destination !== undefined ? pino(pinoOpts, opts.destination) : pino(pinoOpts);
}

export async function flushKeeperLogger(logger: Logger): Promise<void> {
  await new Promise<void>((resolveFlush) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveFlush();
    };
    const timer = setTimeout(done, 100);
    timer.unref?.();
    try {
      logger.flush(done);
    } catch {
      done();
    }
  });
}

export interface CreateKeeperMetricsOptions {
  readonly registry?: Registry;
}

export interface VaultCircuitSnapshot {
  readonly vaultId: string;
  readonly open: boolean;
  readonly consecutiveFailures: number;
}

export interface KeeperMetrics {
  readonly registry: Registry;
  readonly ticksTotal: Counter<"outcome">;
  readonly tickDurationSeconds: Histogram<string>;
  readonly txsSubmittedTotal: Counter<"worker" | "vault_id">;
  readonly navPublicationsTotal: Counter<"vault_id" | "mode" | "deduplicated">;
  readonly errorsTotal: Counter<"worker" | "vault_id">;
  readonly basisConflictsTotal: Counter<"vault_id">;
  readonly circuitBreakerOpen: Gauge<"vault_id">;
  readonly consecutiveFailures: Gauge<"vault_id">;
  setVaultCircuitState(vaultId: string, open: boolean, consecutiveFailures: number): void;
  recordTick(
    tick: KeeperTickResult,
    durationSeconds: number,
    vaultStates?: readonly VaultCircuitSnapshot[],
    hadFatalError?: boolean,
  ): void;
  createTelemetryHook(logger?: Logger): KeeperTelemetryHook;
}

export function tickHasErrors(tick: KeeperTickResult): boolean {
  return (
    tick.navPublications.some((r) => r.kind === "error") ||
    tick.epochResults.some((r) => r.kind === "error") ||
    tick.settled.some((r) => r.kind === "error") ||
    tick.claims.some((r) => r.kind === "error") ||
    tick.recoveries.some((r) => r.kind === "error") ||
    tick.feeCollections.some((r) => r.kind === "error")
  );
}

function serializeTelemetryEvent(ev: KeeperTelemetryEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ev)) {
    out[k] = typeof v === "bigint" ? v.toString() : v;
  }
  return out;
}

export function createKeeperMetrics(opts: CreateKeeperMetricsOptions = {}): KeeperMetrics {
  const registry = opts.registry ?? new Registry();

  const ticksTotal = new Counter({
    name: "cvs_keeper_ticks_total",
    help: "Total keeper polling ticks executed, labeled by outcome.",
    labelNames: ["outcome"] as const,
    registers: [registry],
  });

  const tickDurationSeconds = new Histogram({
    name: "cvs_keeper_tick_duration_seconds",
    help: "Wall-clock duration of keeper polling ticks in seconds.",
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });

  const txsSubmittedTotal = new Counter({
    name: "cvs_keeper_txs_submitted_total",
    help: "Total Cardano transactions submitted by keeper workers.",
    labelNames: ["worker", "vault_id"] as const,
    registers: [registry],
  });

  const navPublicationsTotal = new Counter({
    name: "cvs_keeper_nav_publications_total",
    help: "Total off-chain NAV snapshots published to the indexer.",
    labelNames: ["vault_id", "mode", "deduplicated"] as const,
    registers: [registry],
  });

  const errorsTotal = new Counter({
    name: "cvs_keeper_errors_total",
    help: "Total keeper worker errors recorded.",
    labelNames: ["worker", "vault_id"] as const,
    registers: [registry],
  });

  const basisConflictsTotal = new Counter({
    name: "cvs_keeper_basis_conflicts_total",
    help: "Total HTTP 409 BASIS_MISMATCH retries encountered per vault.",
    labelNames: ["vault_id"] as const,
    registers: [registry],
  });

  const circuitBreakerOpen = new Gauge({
    name: "cvs_keeper_circuit_breaker_open",
    help: "Whether the per-vault circuit breaker is currently open (1) or closed (0).",
    labelNames: ["vault_id"] as const,
    registers: [registry],
  });

  const consecutiveFailures = new Gauge({
    name: "cvs_keeper_consecutive_failures",
    help: "Current consecutive failure count per vault.",
    labelNames: ["vault_id"] as const,
    registers: [registry],
  });

  const setVaultCircuitState = (vaultId: string, open: boolean, failures: number): void => {
    const vid = vaultId.toLowerCase();
    circuitBreakerOpen.set({ vault_id: vid }, open ? 1 : 0);
    consecutiveFailures.set({ vault_id: vid }, failures);
  };

  const recordTick = (
    tick: KeeperTickResult,
    durationSeconds: number,
    vaultStates?: readonly VaultCircuitSnapshot[],
    hadFatalError = false,
  ): void => {
    const outcome = hadFatalError || tickHasErrors(tick) ? "error" : "ok";
    ticksTotal.inc({ outcome });
    tickDurationSeconds.observe(Math.max(0, durationSeconds));
    if (vaultStates !== undefined) {
      for (const st of vaultStates) {
        setVaultCircuitState(st.vaultId, st.open, st.consecutiveFailures);
      }
    }
  };

  const createTelemetryHook = (logger?: Logger): KeeperTelemetryHook => {
    return (ev: KeeperTelemetryEvent): void => {
      const payload = serializeTelemetryEvent(ev);
      switch (ev.type) {
        case "nav_published":
          navPublicationsTotal.inc({
            vault_id: ev.vaultId.toLowerCase(),
            mode: ev.mode,
            deduplicated: String(ev.deduplicated),
          });
          logger?.info(payload, "nav_published");
          break;
        case "nav_skipped":
          logger?.debug(payload, "nav_skipped");
          break;
        case "nav_error":
          logger?.error(payload, "nav_error");
          break;
        case "epoch_transitioned":
          txsSubmittedTotal.inc({ worker: "epoch", vault_id: ev.vaultId.toLowerCase() });
          logger?.info(payload, "epoch_transitioned");
          break;
        case "epoch_skipped":
          logger?.debug(payload, "epoch_skipped");
          break;
        case "epoch_error":
          logger?.error(payload, "epoch_error");
          break;
        case "batch_settled":
          txsSubmittedTotal.inc({ worker: "settler", vault_id: ev.vaultId.toLowerCase() });
          logger?.info(payload, "batch_settled");
          break;
        case "batch_skipped":
          logger?.debug(payload, "batch_skipped");
          break;
        case "claims_delivered": {
          const vaultLabel =
            ev.vaultIds.length === 1
              ? ev.vaultIds[0]!.toLowerCase()
              : ev.vaultIds.length > 1
                ? "multi"
                : "global";
          txsSubmittedTotal.inc({ worker: "claims", vault_id: vaultLabel });
          logger?.info(payload, "claims_delivered");
          break;
        }
        case "claims_skipped":
          logger?.debug(payload, "claims_skipped");
          break;
        case "expiry_recovered":
          txsSubmittedTotal.inc({ worker: "recovery", vault_id: ev.vaultId.toLowerCase() });
          logger?.info(payload, "expiry_recovered");
          break;
        case "escrow_recovered":
          txsSubmittedTotal.inc({ worker: "recovery", vault_id: ev.vaultId.toLowerCase() });
          logger?.info(payload, "escrow_recovered");
          break;
        case "fee_collected":
          txsSubmittedTotal.inc({ worker: "fee-collector", vault_id: ev.vaultId.toLowerCase() });
          logger?.info(payload, "fee_collected");
          break;
        case "safety_checkpoint":
          txsSubmittedTotal.inc({ worker: "fee-collector", vault_id: ev.vaultId.toLowerCase() });
          logger?.warn(payload, "safety_checkpoint");
          break;
        case "fee_skipped":
          logger?.debug(payload, "fee_skipped");
          break;
        case "fee_error":
          logger?.error(payload, "fee_error");
          break;
        case "basis_conflict_retry":
          basisConflictsTotal.inc({ vault_id: ev.vaultId.toLowerCase() });
          logger?.warn(payload, "basis_conflict_retry");
          break;
        case "worker_error":
          errorsTotal.inc({
            worker: ev.worker,
            vault_id: ev.vaultId !== undefined ? ev.vaultId.toLowerCase() : "global",
          });
          logger?.error(payload, "worker_error");
          break;
        case "circuit_breaker_open": {
          const vid = ev.vaultId !== undefined ? ev.vaultId.toLowerCase() : "global";
          setVaultCircuitState(vid, true, ev.consecutiveFailures);
          logger?.warn(payload, "circuit_breaker_open");
          break;
        }
        case "config_reloaded":
          logger?.warn(payload, "config_reloaded");
          break;
      }
    };
  };

  return {
    registry,
    ticksTotal,
    tickDurationSeconds,
    txsSubmittedTotal,
    navPublicationsTotal,
    errorsTotal,
    basisConflictsTotal,
    circuitBreakerOpen,
    consecutiveFailures,
    setVaultCircuitState,
    recordTick,
    createTelemetryHook,
  };
}

export interface KeeperTickLivenessProbe {
  readonly isRunning: () => boolean;
  readonly getLastTickCompletedAtMs: () => number | null;
  readonly getStartedAtMs?: () => number | null;
  readonly maxTickStalenessMs: number;
  readonly nowMs?: () => number;
}

export interface CreateKeeperOpsServerOptions {
  readonly metrics: KeeperMetrics;
  readonly initialReady?: boolean;
  /** Optional tick liveness monitor; when ticks stall past `maxTickStalenessMs`, `/health/ready` returns 503. */
  readonly liveness?: KeeperTickLivenessProbe;
}

export interface KeeperOpsServerHandle {
  readonly app: Hono;
  start(host: string, port: number): Promise<{ readonly host: string; readonly port: number; readonly url: string }>;
  close(): Promise<void>;
  setReady(ready: boolean, reason?: string): void;
  setShuttingDown(reason?: string): void;
  setFatalError(reason: string): void;
}

export function createKeeperOpsServer(opts: CreateKeeperOpsServerOptions): KeeperOpsServerHandle {
  let ready = opts.initialReady ?? true;
  let shuttingDown = false;
  let fatalError: string | null = null;
  let notReadyReason = "initializing";
  let server: ServerType | null = null;

  const app = new Hono();

  app.get("/health/live", (c) => {
    return c.json(
      { status: "ok", service: "cvs-keeper" },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.get("/health/ready", (c) => {
    if (shuttingDown || fatalError !== null || !ready) {
      const reason = shuttingDown
        ? notReadyReason || "shutting_down"
        : fatalError !== null
          ? fatalError
          : notReadyReason;
      return c.json(
        { status: "not_ready", service: "cvs-keeper", reason },
        503,
        { "cache-control": "no-store" },
      );
    }
    if (opts.liveness !== undefined && opts.liveness.isRunning()) {
      const now = opts.liveness.nowMs ? opts.liveness.nowMs() : Date.now();
      const lastTick = opts.liveness.getLastTickCompletedAtMs();
      const startedAt = opts.liveness.getStartedAtMs ? opts.liveness.getStartedAtMs() : null;
      const stalled =
        (lastTick !== null && now - lastTick > opts.liveness.maxTickStalenessMs) ||
        (lastTick === null && startedAt !== null && now - startedAt > opts.liveness.maxTickStalenessMs);
      if (stalled) {
        return c.json(
          { status: "not_ready", service: "cvs-keeper", reason: "tick_stalled" },
          503,
          { "cache-control": "no-store" },
        );
      }
    }
    return c.json(
      { status: "ok", service: "cvs-keeper" },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.get("/metrics", async (c) => {
    const body = await opts.metrics.registry.metrics();
    return c.body(body, 200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  return {
    app,

    setReady(nextReady: boolean, reason?: string): void {
      ready = nextReady;
      if (reason !== undefined) notReadyReason = reason;
    },

    setShuttingDown(reason = "shutting_down"): void {
      shuttingDown = true;
      ready = false;
      notReadyReason = reason;
    },

    setFatalError(reason: string): void {
      fatalError = reason;
      ready = false;
      notReadyReason = reason;
    },

    async start(
      host: string,
      port: number,
    ): Promise<{ readonly host: string; readonly port: number; readonly url: string }> {
      if (server !== null) {
        throw new Error("Keeper ops server is already started");
      }
      const srv = createAdaptorServer({ fetch: app.fetch });
      server = srv;
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (err: Error) => {
          srv.off("listening", onListening);
          server = null;
          rejectListen(err);
        };
        const onListening = () => {
          srv.off("error", onError);
          resolveListen();
        };
        srv.once("error", onError);
        srv.once("listening", onListening);
        srv.listen(port, host);
      });
      const addr = srv.address() as AddressInfo | null;
      const boundPort = addr?.port ?? port;
      const urlHost = host.includes(":") ? `[${host}]` : host;
      return { host, port: boundPort, url: `http://${urlHost}:${boundPort}` };
    },

    async close(): Promise<void> {
      const srv = server;
      server = null;
      if (srv === null) return;
      await new Promise<void>((resolveClose) => {
        const maybeCloseAll = (srv as { closeAllConnections?: () => void }).closeAllConnections;
        srv.close(() => resolveClose());
        maybeCloseAll?.call(srv);
      });
    },
  };
}
