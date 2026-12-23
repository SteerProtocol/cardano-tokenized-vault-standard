// Isolated Prometheus metrics registry & route-cardinality normalizer for `@cvs/indexer` (O3).
// Each `createIndexerMetrics()` instance owns a dedicated `prom-client` `Registry`.

import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { IndexerStore } from "../storage/store.ts";

export interface CreateIndexerMetricsOptions {
  /** Enable Node.js default process/runtime metrics on this isolated registry (default `false`). */
  readonly collectDefaultMetrics?: boolean;
}

export interface IndexerMetrics {
  readonly registry: Registry;
  readonly contentType: string;
  recordBlock(tipSlot: number, indexedSlot: number, indexedHeight: number): void;
  setChainState(tipSlot: number, indexedSlot: number, indexedHeight: number): void;
  recordRollback(
    entriesReplayed: number,
    tipSlot?: number,
    indexedSlot?: number,
    indexedHeight?: number,
  ): void;
  setOgmiosConnected(connected: boolean): void;
  incOgmiosReconnect(): void;
  recordHttpRequest(method: string, route: string, status: number, durationSec: number): void;
  recordNavSnapshotIngested(provenance: string, deduplicated: boolean): void;
  refreshNavStaleness(store: IndexerStore, nowMs?: number): Promise<void>;
  renderMetrics(): Promise<string>;
}

const EXACT_ROUTES: ReadonlySet<string> = new Set([
  "/metrics",
  "/health/live",
  "/v1/health/live",
  "/v1/health/ready",
  "/v1/status",
  "/v1/vaults",
  "/v1/discover",
  "/v1/internal/nav-snapshots",
]);

const ALLOWED_METRICS_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * Normalize HTTP method names into a bounded-cardinality Prometheus label set so arbitrary
 * WebDAV/custom methods (e.g. `PROPFIND`, `FOOBAR`) map to `"OTHER"`.
 */
export function normalizeMetricsMethod(method: string): string {
  const upper = method.trim().toUpperCase();
  return ALLOWED_METRICS_METHODS.has(upper) ? upper : "OTHER";
}

const VAULT_SUBROUTES: ReadonlySet<string> = new Set(["read", "requests", "claims", "nav"]);

/**
 * Normalize a raw HTTP pathname or Hono route template into a bounded-cardinality Prometheus
 * route label (`recordHttpRequest` always enforces this defense-in-depth).
 */
export function normalizeMetricsRoute(pathname: string): string {
  const cleanPath = pathname.split("?")[0]?.replace(/\/+$/, "") || "/";
  if (EXACT_ROUTES.has(cleanPath)) {
    return cleanPath;
  }
  const parts = cleanPath.split("/");
  if (parts[1] === "v1" && parts[2] === "vaults" && parts[3]) {
    if (parts.length === 4) {
      return "/v1/vaults/:vaultId";
    }
    if (parts.length === 5 && parts[4] && VAULT_SUBROUTES.has(parts[4])) {
      return `/v1/vaults/:vaultId/${parts[4]}`;
    }
  }
  return "/unmatched";
}

interface ManagedVaultNavStalenessRow {
  readonly vault_id: string;
  readonly latest_valid_from: number | string | null;
  readonly latest_created_at: string | null;
}

function resolveSnapshotTimestampMs(row: ManagedVaultNavStalenessRow): number | null {
  if (row.latest_valid_from !== null && row.latest_valid_from !== undefined) {
    const n = Number(row.latest_valid_from);
    if (Number.isFinite(n) && n > 0) {
      return n;
    }
  }
  if (typeof row.latest_created_at === "string" && row.latest_created_at.length > 0) {
    const parsed = Date.parse(row.latest_created_at);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export function createIndexerMetrics(opts: CreateIndexerMetricsOptions = {}): IndexerMetrics {
  const registry = new Registry();

  if (opts.collectDefaultMetrics === true) {
    collectDefaultMetrics({ register: registry });
  }

  const chainTipSlot = new Gauge({
    name: "cvs_indexer_chain_tip_slot",
    help: "Latest observed Cardano chain tip slot",
    registers: [registry],
  });

  const indexedSlot = new Gauge({
    name: "cvs_indexer_indexed_slot",
    help: "Latest Cardano slot indexed into the CVS store",
    registers: [registry],
  });

  const indexedHeight = new Gauge({
    name: "cvs_indexer_indexed_height",
    help: "Latest Cardano block height indexed into the CVS store",
    registers: [registry],
  });

  const slotLag = new Gauge({
    name: "cvs_indexer_slot_lag",
    help: "Slot lag between observed Cardano chain tip and latest indexed slot",
    registers: [registry],
  });

  const blocksProcessedTotal = new Counter({
    name: "cvs_indexer_blocks_processed_total",
    help: "Total Cardano blocks processed by the CVS ingestor",
    registers: [registry],
  });

  const rollbacksTotal = new Counter({
    name: "cvs_indexer_rollbacks_total",
    help: "Total Cardano ChainSync rollbacks applied",
    registers: [registry],
  });

  const rollbackEntriesReplayedTotal = new Counter({
    name: "cvs_indexer_rollback_entries_replayed_total",
    help: "Total rollback undo-log entries replayed across rollbacks",
    registers: [registry],
  });

  const ogmiosConnected = new Gauge({
    name: "cvs_indexer_ogmios_connected",
    help: "Whether the Ogmios ChainSync supervisor is currently connected (1=connected, 0=disconnected)",
    registers: [registry],
  });

  const ogmiosReconnectsTotal = new Counter({
    name: "cvs_indexer_ogmios_reconnects_total",
    help: "Total Ogmios ChainSync reconnection attempts scheduled",
    registers: [registry],
  });

  const httpRequestsTotal = new Counter({
    name: "cvs_indexer_http_requests_total",
    help: "Total HTTP requests served by the CVS indexer",
    labelNames: ["method", "route", "status"] as const,
    registers: [registry],
  });

  const httpRequestDurationSeconds = new Histogram({
    name: "cvs_indexer_http_request_duration_seconds",
    help: "HTTP request latency in seconds",
    labelNames: ["method", "route", "status"] as const,
    buckets: HTTP_DURATION_BUCKETS,
    registers: [registry],
  });

  const navStalenessSeconds = new Gauge({
    name: "cvs_indexer_nav_staleness_seconds",
    help: "Age in seconds of the latest valid NAV snapshot per active ManagedVault",
    labelNames: ["vault_id"] as const,
    registers: [registry],
  });

  const navSnapshotsIngestedTotal = new Counter({
    name: "cvs_indexer_nav_snapshots_ingested_total",
    help: "Total internal NAV snapshots ingested by provenance and deduplication outcome",
    labelNames: ["provenance", "deduplicated"] as const,
    registers: [registry],
  });

  // Initialize connection gauge explicitly to 0
  ogmiosConnected.set(0);

  return {
    registry,
    contentType: registry.contentType,

    recordBlock(tipSlot: number, currentIndexedSlot: number, currentIndexedHeight: number): void {
      const effectiveTip = Math.max(tipSlot, currentIndexedSlot);
      chainTipSlot.set(effectiveTip);
      indexedSlot.set(currentIndexedSlot);
      indexedHeight.set(currentIndexedHeight);
      slotLag.set(Math.max(0, effectiveTip - currentIndexedSlot));
      blocksProcessedTotal.inc(1);
    },

    setChainState(tipSlot: number, currentIndexedSlot: number, currentIndexedHeight: number): void {
      const effectiveTip = Math.max(tipSlot, currentIndexedSlot);
      chainTipSlot.set(effectiveTip);
      indexedSlot.set(currentIndexedSlot);
      indexedHeight.set(currentIndexedHeight);
      slotLag.set(Math.max(0, effectiveTip - currentIndexedSlot));
    },

    recordRollback(
      entriesReplayed: number,
      tipSlot?: number,
      currentIndexedSlot?: number,
      currentIndexedHeight?: number,
    ): void {
      rollbacksTotal.inc(1);
      if (entriesReplayed > 0) {
        rollbackEntriesReplayedTotal.inc(entriesReplayed);
      }
      if (currentIndexedSlot !== undefined) {
        indexedSlot.set(currentIndexedSlot);
        if (currentIndexedHeight !== undefined) {
          indexedHeight.set(currentIndexedHeight);
        }
        if (tipSlot !== undefined) {
          const effectiveTip = Math.max(tipSlot, currentIndexedSlot);
          chainTipSlot.set(effectiveTip);
          slotLag.set(Math.max(0, effectiveTip - currentIndexedSlot));
        }
      }
    },

    setOgmiosConnected(connected: boolean): void {
      ogmiosConnected.set(connected ? 1 : 0);
    },

    incOgmiosReconnect(): void {
      ogmiosReconnectsTotal.inc(1);
    },

    recordHttpRequest(method: string, route: string, status: number, durationSec: number): void {
      const labels = {
        method: normalizeMetricsMethod(method),
        route: normalizeMetricsRoute(route),
        status: String(status),
      };
      httpRequestsTotal.inc(labels, 1);
      httpRequestDurationSeconds.observe(labels, Math.max(0, durationSec));
    },

    recordNavSnapshotIngested(provenance: string, deduplicated: boolean): void {
      navSnapshotsIngestedTotal.inc(
        {
          provenance,
          deduplicated: deduplicated ? "true" : "false",
        },
        1,
      );
    },

    async refreshNavStaleness(store: IndexerStore, nowMs?: number): Promise<void> {
      if (!store.isOpen()) {
        return;
      }
      const effectiveNowMs = nowMs ?? Date.now();
      const rows = await store.queryAll<ManagedVaultNavStalenessRow>(
        `SELECT v.vault_id,
                (SELECT s.valid_from
                 FROM nav_snapshots s
                 WHERE s.vault_id = v.vault_id AND s.invalidated_slot IS NULL
                 ORDER BY s.as_of_slot DESC, s.id DESC
                 LIMIT 1) AS latest_valid_from,
                (SELECT s.created_at
                 FROM nav_snapshots s
                 WHERE s.vault_id = v.vault_id AND s.invalidated_slot IS NULL
                 ORDER BY s.as_of_slot DESC, s.id DESC
                 LIMIT 1) AS latest_created_at
         FROM vaults v
         WHERE v.status = 'active' AND v.accounting_profile_kind = 'managed_vault'`,
      );
      navStalenessSeconds.reset();
      for (const row of rows) {
        const tsMs = resolveSnapshotTimestampMs(row);
        if (tsMs !== null) {
          const stalenessSec = Math.max(0, (effectiveNowMs - tsMs) / 1000);
          navStalenessSeconds.set({ vault_id: row.vault_id.toLowerCase() }, stalenessSec);
        }
      }
    },

    renderMetrics(): Promise<string> {
      return registry.metrics();
    },
  };
}
