// Production reconnectable Ogmios v6 ChainSync supervisor backed by `@cardano-ogmios/client` (O3).
// Reuses `translateOgmiosBlock`, exponential intersection locators, atomic `applyBlock`/`rollbackToSlot`,
// exponential backoff with jitter, stale-connection watchdog, and in-flight DB transaction drain on stop.

import {
  createChainSynchronizationClient,
  createInteractionContext,
  type ChainSynchronization,
  type ConnectionConfig,
  type InteractionContext,
} from "@cardano-ogmios/client";
import type { ChainBlock, ChainTip, CvsBlockIngestor } from "./ingestor.ts";
import { translateOgmiosBlock, type OgmiosBlock, type OgmiosPoint, type OgmiosTip } from "./ogmios.ts";
import type { Logger } from "./ops/logger.ts";
import { redactDatabaseUrl, redactUrlCredentialsInText } from "./ops/logger.ts";
import type { IndexerMetrics } from "./ops/metrics.ts";

export interface ParsedOgmiosUrl {
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly path: string;
  readonly connection: ConnectionConfig;
}

export interface OgmiosChainSyncSupervisorOptions {
  readonly ingestor: CvsBlockIngestor;
  readonly ogmiosUrl: string;
  /** Number of pipelined `nextBlock` requests kept in flight (default `100`). */
  readonly inFlight?: number;
  /** Fallback intersection points appended after DB exponential locators (default `["origin"]`). */
  readonly initialPoints?: readonly OgmiosPoint[];
  /** Initial reconnect backoff in ms (default `500`). */
  readonly initialBackoffMs?: number;
  /** Maximum reconnect backoff in ms (default `30_000`). */
  readonly maxBackoffMs?: number;
  /** Exponential multiplier per failed attempt (default `2`). */
  readonly backoffFactor?: number;
  /** Fractional random jitter `±jitterRatio` applied to backoff delay (default `0.25`). */
  readonly jitterRatio?: number;
  /** Duration of stable sync after which reconnect backoff resets to initial (default `10_000`). */
  readonly stableResetMs?: number;
  /** Maximum time in ms to wait for Ogmios handshake + ChainSync intersection resume (default `15_000`). */
  readonly connectTimeoutMs?: number;
  /** Optional stale-connection watchdog timeout in ms; forces reconnect if idle longer than this. */
  readonly staleTimeoutMs?: number;
  /** Prune finalized rollback checkpoints every N blocks (default `100`). */
  readonly pruneIntervalBlocks?: number;
  readonly metrics?: IndexerMetrics;
  readonly logger?: Logger;
  readonly onConnected?: (intersection: OgmiosPoint, tip: ChainTip | null) => void;
  readonly onDisconnected?: (reason: string) => void;
  readonly onBlock?: (block: ChainBlock, tip: ChainTip | null) => void;
  readonly onRollback?: (targetSlot: number, replayedEntries: number) => void;
  readonly onError?: (err: unknown) => void;
}

const VALID_OGMIOS_PROTOCOLS: ReadonlySet<string> = new Set(["ws:", "wss:", "http:", "https:"]);

/**
 * Parse a `ws://`, `wss://`, `http://`, or `https://` Ogmios URL into `@cardano-ogmios/client`
 * `ConnectionConfig`, supporting optional custom paths and TLS.
 */
export function parseOgmiosUrlToConnectionConfig(ogmiosUrl: string): ParsedOgmiosUrl {
  let parsed: URL;
  try {
    parsed = new URL(ogmiosUrl);
  } catch {
    throw new Error(`Invalid Ogmios URL: ${redactDatabaseUrl(ogmiosUrl)}`);
  }
  if (!VALID_OGMIOS_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported Ogmios URL protocol "${parsed.protocol}" (expected ws:, wss:, http:, or https:)`,
    );
  }
  if (parsed.search.length > 0) {
    throw new Error(
      `Ogmios URL must not contain query parameters: ${redactDatabaseUrl(ogmiosUrl)}`,
    );
  }
  const tls = parsed.protocol === "wss:" || parsed.protocol === "https:";
  const port = parsed.port.length > 0 ? Number(parsed.port) : tls ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Ogmios URL port: ${parsed.port}`);
  }
  const host = parsed.hostname;
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const hasAuth = parsed.username.length > 0 || parsed.password.length > 0;
  const authPrefix = hasAuth
    ? `${parsed.username}${parsed.password.length > 0 ? `:${parsed.password}` : ""}@`
    : "";
  const isIpv6 = host.includes(":");

  const connection: ConnectionConfig =
    cleanPath.length > 0 || hasAuth || isIpv6
      ? {
          address: {
            http: `${tls ? "https" : "http"}://${authPrefix}${parsed.host}${cleanPath}`,
            webSocket: `${tls ? "wss" : "ws"}://${authPrefix}${parsed.host}${cleanPath}`,
          },
        }
      : { host, port, tls };

  return { host, port, tls, path: cleanPath || "/", connection };
}

function toChainTip(tip: OgmiosTip | "origin" | undefined): ChainTip | null {
  if (!tip || tip === "origin") return null;
  return {
    slot: tip.slot,
    blockHash: tip.id.toLowerCase(),
    height: tip.height,
  };
}

function closeSocketSafely(
  client: ChainSynchronization.ChainSynchronizationClient | null,
  context: InteractionContext | null,
): void {
  const socket = client?.context.socket ?? context?.socket ?? null;
  if (!socket) return;
  try {
    if (socket.readyState === socket.OPEN) {
      socket.close(1000, "supervisor-stop");
    } else if (typeof (socket as { terminate?: () => void }).terminate === "function") {
      (socket as { terminate: () => void }).terminate();
    } else if (socket.readyState === socket.CONNECTING) {
      socket.close();
    }
  } catch {
    // ignore close race
  }
}

export class OgmiosChainSyncSupervisor {
  private readonly ingestor: CvsBlockIngestor;
  private readonly parsedUrl: ParsedOgmiosUrl;
  private readonly safeUrlLabel: string;
  private readonly inFlight: number;
  private readonly initialPoints: readonly OgmiosPoint[];
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffFactor: number;
  private readonly jitterRatio: number;
  private readonly stableResetMs: number;
  private readonly connectTimeoutMs: number;
  private readonly staleTimeoutMs: number | undefined;
  private readonly pruneIntervalBlocks: number;
  private readonly metrics?: IndexerMetrics;
  private readonly logger?: Logger;
  private readonly onConnected?: (intersection: OgmiosPoint, tip: ChainTip | null) => void;
  private readonly onDisconnected?: (reason: string) => void;
  private readonly onBlock?: (block: ChainBlock, tip: ChainTip | null) => void;
  private readonly onRollback?: (targetSlot: number, replayedEntries: number) => void;
  private readonly onError?: (err: unknown) => void;

  private running = false;
  private stopped = false;
  private connected = false;
  private generation = 0;
  private attempt = 0;
  private blocksSincePrune = 0;
  private currentClient: ChainSynchronization.ChainSynchronizationClient | null = null;
  private currentContext: InteractionContext | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelPendingConnect: (() => void) | null = null;
  private stopPromise: Promise<void> | null = null;
  private workQueue: Promise<void> = Promise.resolve();
  private readonly connectWaiters = new Set<{
    resolve: () => void;
    reject: (err: Error) => void;
  }>();

  constructor(opts: OgmiosChainSyncSupervisorOptions) {
    this.ingestor = opts.ingestor;
    this.parsedUrl = parseOgmiosUrlToConnectionConfig(opts.ogmiosUrl);
    this.safeUrlLabel = redactDatabaseUrl(opts.ogmiosUrl);
    this.inFlight = Math.max(1, opts.inFlight ?? 100);
    this.initialPoints = opts.initialPoints && opts.initialPoints.length > 0 ? opts.initialPoints : ["origin"];
    this.initialBackoffMs = Math.max(10, opts.initialBackoffMs ?? 500);
    this.maxBackoffMs = Math.max(this.initialBackoffMs, opts.maxBackoffMs ?? 30_000);
    this.backoffFactor = Math.max(1, opts.backoffFactor ?? 2);
    this.jitterRatio = Math.min(0.5, Math.max(0, opts.jitterRatio ?? 0.25));
    this.stableResetMs = Math.max(100, opts.stableResetMs ?? 10_000);
    this.connectTimeoutMs = Math.max(10, opts.connectTimeoutMs ?? 15_000);
    this.staleTimeoutMs =
      opts.staleTimeoutMs !== undefined && opts.staleTimeoutMs > 0 ? opts.staleTimeoutMs : undefined;
    this.pruneIntervalBlocks = Math.max(0, opts.pruneIntervalBlocks ?? 100);
    this.metrics = opts.metrics;
    this.logger = opts.logger;
    this.onConnected = opts.onConnected;
    this.onDisconnected = opts.onDisconnected;
    this.onBlock = opts.onBlock;
    this.onRollback = opts.onRollback;
    this.onError = opts.onError;
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** Start the background ChainSync supervisor reconnect loop (idempotent). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.stopPromise = null;
    this.generation += 1;
    const gen = this.generation;
    void this.connectOnce(gen);
  }

  /** Wait until the supervisor completes an intersection and begins streaming, or timeout/stop. */
  waitUntilConnected(timeoutMs = 15_000): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.stopped) {
      return Promise.reject(new Error("OgmiosChainSyncSupervisor is stopped"));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          this.connectWaiters.delete(waiter);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          this.connectWaiters.delete(waiter);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        waiter.reject(new Error(`Timed out waiting for Ogmios connection after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.connectWaiters.add(waiter);
    });
  }

  /**
   * Stop the supervisor cleanly: cancels reconnect/watchdog timers, shuts down the active
   * `@cardano-ogmios/client` socket, and awaits any in-flight `rollForward`/`rollBackward` DB tx.
   */
  stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    this.stopped = true;
    this.running = false;
    this.generation += 1;
    this.clearTimers();

    const cancelConnect = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    cancelConnect?.();

    const client = this.currentClient;
    const context = this.currentContext;
    this.currentClient = null;
    this.currentContext = null;

    if (this.connected) {
      this.connected = false;
      this.metrics?.setOgmiosConnected(false);
    }

    for (const waiter of [...this.connectWaiters]) {
      waiter.reject(new Error("OgmiosChainSyncSupervisor stopped before connecting"));
    }

    this.stopPromise = (async () => {
      await this.shutdownClient(client, context);
      await this.workQueue.catch(() => undefined);
    })();
    return this.stopPromise;
  }

  private async shutdownClient(
    client: ChainSynchronization.ChainSynchronizationClient | null,
    context: InteractionContext | null,
  ): Promise<void> {
    const socket = client?.context.socket ?? context?.socket ?? null;
    if (!socket) return;

    if (client !== null && socket.readyState === socket.OPEN) {
      let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        client.shutdown().catch(() => {
          closeSocketSafely(client, context);
        }),
        new Promise<void>((resolve) => {
          shutdownTimer = setTimeout(() => {
            shutdownTimer = null;
            closeSocketSafely(client, context);
            resolve();
          }, 1_000);
          shutdownTimer.unref?.();
        }),
      ]).finally(() => {
        if (shutdownTimer !== null) {
          clearTimeout(shutdownTimer);
          shutdownTimer = null;
        }
      });
      return;
    }

    closeSocketSafely(client, context);
  }

  private invokeCallback<Args extends unknown[]>(
    cb: ((...args: Args) => void) | undefined,
    ...args: Args
  ): void {
    if (cb === undefined) return;
    try {
      cb(...args);
    } catch (err) {
      const message = redactUrlCredentialsInText(err instanceof Error ? err.message : String(err));
      this.logger?.warn({ err: message }, "ogmios supervisor callback threw");
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private armWatchdog(gen: number): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.staleTimeoutMs === undefined || this.stopped || gen !== this.generation) {
      return;
    }
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      this.handleDisconnect(gen, `stale connection watchdog exceeded ${this.staleTimeoutMs}ms`);
    }, this.staleTimeoutMs);
    this.watchdogTimer.unref?.();
  }

  private enqueueWork<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.workQueue.then(fn, fn);
    this.workQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async buildIntersectionPoints(): Promise<OgmiosPoint[]> {
    const locators = await this.ingestor.db.getExponentialIntersectionLocators(
      this.ingestor.rollbackWindowDepth,
    );
    const points: OgmiosPoint[] = locators.map((l) => ({ slot: l.slot, id: l.blockHash }));
    for (const fallback of this.initialPoints) {
      points.push(fallback);
    }
    return points;
  }

  private async connectOnce(gen: number): Promise<void> {
    if (this.stopped || gen !== this.generation) return;

    let context: InteractionContext | null = null;
    let client: ChainSynchronization.ChainSynchronizationClient | null = null;
    let releaseResumeGate!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResumeGate = resolve;
    });

    let rejectConnectAbort!: (err: Error) => void;
    const connectAbortPromise = new Promise<never>((_resolve, reject) => {
      rejectConnectAbort = reject;
    });
    connectAbortPromise.catch(() => undefined);

    const cancelThisConnect = () => {
      rejectConnectAbort(new Error("connect cancelled"));
    };
    this.cancelPendingConnect = cancelThisConnect;

    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const thisConnectTimer = setTimeout(() => {
      if (this.connectTimer === thisConnectTimer) {
        this.connectTimer = null;
      }
      if (this.stopped || gen !== this.generation) return;
      this.handleDisconnect(gen, "connect timeout");
      rejectConnectAbort(new Error("connect timeout"));
    }, this.connectTimeoutMs);
    thisConnectTimer.unref?.();
    this.connectTimer = thisConnectTimer;

    const clearConnectAttempt = () => {
      if (this.connectTimer === thisConnectTimer) {
        clearTimeout(thisConnectTimer);
        this.connectTimer = null;
      } else {
        clearTimeout(thisConnectTimer);
      }
      if (this.cancelPendingConnect === cancelThisConnect) {
        this.cancelPendingConnect = null;
      }
    };

    try {
      this.logger?.info({ ogmiosUrl: this.safeUrlLabel, attempt: this.attempt }, "connecting to ogmios");

      const contextPromise = createInteractionContext(
        (err) => {
          if (this.stopped || gen !== this.generation) {
            return;
          }
          const safeMsg = redactUrlCredentialsInText(err.message);
          this.invokeCallback(this.onError, err);
          this.logger?.warn({ err: safeMsg }, "ogmios websocket error");
          this.handleDisconnect(gen, `websocket error: ${safeMsg}`);
        },
        (code, reason) => {
          const safeReason = redactUrlCredentialsInText(reason || "none");
          this.handleDisconnect(gen, `websocket closed (code=${code}, reason=${safeReason})`);
        },
        { connection: this.parsedUrl.connection },
      );
      contextPromise.then(
        (lateCtx) => {
          if (this.stopped || gen !== this.generation) {
            closeSocketSafely(null, lateCtx);
          }
        },
        () => undefined,
      );

      context = await Promise.race([contextPromise, connectAbortPromise]);

      if (this.stopped || gen !== this.generation) {
        clearConnectAttempt();
        closeSocketSafely(null, context);
        releaseResumeGate();
        return;
      }
      this.currentContext = context;
      const activeContext = context;

      const clientPromise = createChainSynchronizationClient(
        activeContext,
        {
          rollForward: async ({ block, tip }, requestNext) => {
            await resumeGate;
            if (this.stopped || gen !== this.generation) return;
            this.armWatchdog(gen);
            try {
              await this.enqueueWork(async () => {
                if (this.stopped || gen !== this.generation) return;
                await this.handleRollForward(
                  block as unknown as OgmiosBlock,
                  tip as unknown as OgmiosTip | "origin",
                );
              });
              if (
                !this.stopped &&
                gen === this.generation &&
                activeContext.socket.readyState === activeContext.socket.OPEN
              ) {
                requestNext();
              }
            } catch (err) {
              const safeMsg = redactUrlCredentialsInText(
                err instanceof Error ? err.message : String(err),
              );
              this.invokeCallback(this.onError, err);
              this.logger?.error(
                { err: safeMsg },
                "ogmios rollForward failed; scheduling reconnect",
              );
              this.handleDisconnect(gen, `rollForward error: ${safeMsg}`);
            }
          },
          rollBackward: async ({ point, tip }, requestNext) => {
            await resumeGate;
            if (this.stopped || gen !== this.generation) return;
            this.armWatchdog(gen);
            try {
              await this.enqueueWork(async () => {
                if (this.stopped || gen !== this.generation) return;
                await this.handleRollBackward(
                  point as unknown as OgmiosPoint,
                  tip as unknown as OgmiosTip | "origin",
                );
              });
              if (
                !this.stopped &&
                gen === this.generation &&
                activeContext.socket.readyState === activeContext.socket.OPEN
              ) {
                requestNext();
              }
            } catch (err) {
              const safeMsg = redactUrlCredentialsInText(
                err instanceof Error ? err.message : String(err),
              );
              this.invokeCallback(this.onError, err);
              this.logger?.error(
                { err: safeMsg },
                "ogmios rollBackward failed; scheduling reconnect",
              );
              this.handleDisconnect(gen, `rollBackward error: ${safeMsg}`);
            }
          },
        },
        { sequential: true },
      );
      clientPromise.then(
        (lateClient) => {
          if (this.stopped || gen !== this.generation) {
            closeSocketSafely(lateClient, activeContext);
          }
        },
        () => undefined,
      );

      client = await Promise.race([clientPromise, connectAbortPromise]);

      if (this.stopped || gen !== this.generation) {
        clearConnectAttempt();
        await this.shutdownClient(client, activeContext);
        releaseResumeGate();
        return;
      }
      this.currentClient = client;

      const points = await this.enqueueWork(async () => {
        if (this.stopped || gen !== this.generation) return null;
        return this.buildIntersectionPoints();
      });

      if (points === null || this.stopped || gen !== this.generation) {
        clearConnectAttempt();
        releaseResumeGate();
        await this.shutdownClient(client, activeContext);
        return;
      }

      const resumePromise = client.resume(points, this.inFlight);
      resumePromise.catch(() => undefined);
      const resumed = await Promise.race([resumePromise, connectAbortPromise]);

      clearConnectAttempt();

      if (this.stopped || gen !== this.generation) {
        releaseResumeGate();
        await this.shutdownClient(client, activeContext);
        return;
      }

      const intersection = resumed.intersection as OgmiosPoint;
      const tip = toChainTip(resumed.tip as unknown as OgmiosTip | "origin");

      // Reconcile DB tip if Ogmios intersected at an earlier slot than our local tip
      const intersectionSlot = intersection === "origin" ? 0 : intersection.slot;
      await this.enqueueWork(async () => {
        if (this.stopped || gen !== this.generation) return;
        const latest = await this.ingestor.db.getLatestCursor();
        if (latest !== null && latest.slot > intersectionSlot) {
          const rb = await this.ingestor.rollbackToSlot(intersectionSlot);
          if (tip !== null) {
            this.ingestor.setChainTip(tip);
          }
          const postCursor = await this.ingestor.db.getLatestCursor();
          this.metrics?.recordRollback(
            rb.replayedEntries,
            tip?.slot ?? postCursor?.slot ?? 0,
            postCursor?.slot ?? 0,
            postCursor?.block_height ?? 0,
          );
          this.invokeCallback(this.onRollback, intersectionSlot, rb.replayedEntries);
        } else {
          if (tip !== null) {
            this.ingestor.setChainTip(tip);
          }
          if (latest !== null || tip !== null) {
            this.metrics?.setChainState(
              tip?.slot ?? latest?.slot ?? 0,
              latest?.slot ?? 0,
              latest?.block_height ?? 0,
            );
          }
        }
      });

      if (this.stopped || gen !== this.generation) {
        releaseResumeGate();
        await this.shutdownClient(client, activeContext);
        return;
      }

      this.connected = true;
      this.metrics?.setOgmiosConnected(true);
      this.armWatchdog(gen);

      if (this.stableTimer !== null) {
        clearTimeout(this.stableTimer);
      }
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        if (!this.stopped && gen === this.generation && this.connected) {
          this.attempt = 0;
        }
      }, this.stableResetMs);
      this.stableTimer.unref?.();

      this.logger?.info(
        {
          ogmiosUrl: this.safeUrlLabel,
          intersectionSlot,
          tipSlot: tip?.slot ?? 0,
        },
        "ogmios chain-sync connected",
      );

      releaseResumeGate();
      for (const waiter of [...this.connectWaiters]) {
        waiter.resolve();
      }
      this.invokeCallback(this.onConnected, intersection, tip);
    } catch (err) {
      clearConnectAttempt();
      releaseResumeGate();
      closeSocketSafely(client, context);
      if (this.stopped || gen !== this.generation) {
        return;
      }
      this.invokeCallback(this.onError, err);
      const message = redactUrlCredentialsInText(err instanceof Error ? err.message : String(err));
      this.logger?.warn({ ogmiosUrl: this.safeUrlLabel, err: message }, "ogmios connect attempt failed");
      this.handleDisconnect(gen, message);
    }
  }

  private async handleRollForward(block: OgmiosBlock, rawTip: OgmiosTip | "origin"): Promise<void> {
    const tip = toChainTip(rawTip);
    if (tip !== null) {
      this.ingestor.setChainTip(tip);
    }
    if (block.type === "ebb" || block.slot === undefined) {
      return;
    }

    const chainBlock = translateOgmiosBlock(block);
    await this.ingestor.applyBlock(chainBlock);

    this.blocksSincePrune += 1;
    if (this.pruneIntervalBlocks > 0 && this.blocksSincePrune >= this.pruneIntervalBlocks) {
      this.blocksSincePrune = 0;
      await this.ingestor.pruneFinalizedCheckpoints(this.ingestor.rollbackWindowDepth);
    }

    this.metrics?.recordBlock(tip?.slot ?? chainBlock.slot, chainBlock.slot, chainBlock.height);
    this.invokeCallback(this.onBlock, chainBlock, tip);
  }

  private async handleRollBackward(
    point: OgmiosPoint,
    rawTip: OgmiosTip | "origin",
  ): Promise<void> {
    const targetSlot = point === "origin" ? 0 : point.slot;
    const rb = await this.ingestor.rollbackToSlot(targetSlot);
    const tip = toChainTip(rawTip);
    if (tip !== null) {
      this.ingestor.setChainTip(tip);
    }
    const postCursor = await this.ingestor.db.getLatestCursor();
    const indexedSlot = postCursor?.slot ?? 0;
    const indexedHeight = postCursor?.block_height ?? 0;

    const didRollback =
      rb.deletedCursors > 0 || rb.replayedEntries > 0 || rb.prunedNavSnapshots > 0;
    if (didRollback) {
      this.metrics?.recordRollback(
        rb.replayedEntries,
        tip?.slot ?? indexedSlot,
        indexedSlot,
        indexedHeight,
      );
      this.logger?.warn(
        {
          targetSlot,
          replayedEntries: rb.replayedEntries,
          deletedCursors: rb.deletedCursors,
          prunedNavSnapshots: rb.prunedNavSnapshots,
        },
        "ogmios rollback applied",
      );
      this.invokeCallback(this.onRollback, targetSlot, rb.replayedEntries);
    } else {
      this.logger?.debug(
        { targetSlot, tipSlot: tip?.slot ?? indexedSlot },
        "ogmios rollBackward no-op (initial intersection sync)",
      );
    }
  }

  private handleDisconnect(gen: number, reason: string): void {
    if (this.stopped || gen !== this.generation) return;
    this.generation += 1;
    const nextGen = this.generation;

    this.clearTimers();

    const safeReason = redactUrlCredentialsInText(reason);

    const client = this.currentClient;
    const context = this.currentContext;
    this.currentClient = null;
    this.currentContext = null;
    closeSocketSafely(client, context);

    const wasConnected = this.connected;
    this.connected = false;
    this.metrics?.setOgmiosConnected(false);
    this.metrics?.incOgmiosReconnect();

    if (wasConnected) {
      this.invokeCallback(this.onDisconnected, safeReason);
    }

    const base = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * this.backoffFactor ** this.attempt,
    );
    const jitter = base * this.jitterRatio * (Math.random() * 2 - 1);
    const delayMs = Math.max(10, Math.round(base + jitter));
    this.attempt += 1;

    this.logger?.warn(
      { ogmiosUrl: this.safeUrlLabel, reason: safeReason, attempt: this.attempt, delayMs },
      "scheduling ogmios reconnect",
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && nextGen === this.generation) {
        void this.connectOnce(nextGen);
      }
    }, delayMs);
  }
}
