import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { after, describe, it } from "node:test";
import { OgmiosWsTestServer } from "@cvs/testing";
import {
  CvsBlockIngestor,
  CvsIndexerDb,
  CvsReadEngine,
  OgmiosChainSyncAdapter,
  OgmiosChainSyncSupervisor,
  createIndexerApp,
  createIndexerLogger,
  createIndexerMetrics,
  normalizeMetricsMethod,
  normalizeMetricsRoute,
  parseIndexerCliConfig,
  parseOgmiosUrlToConnectionConfig,
  redactDatabaseUrl,
  redactIndexerConfig,
  redactUrlCredentialsInText,
  runIndexerDaemon,
  type OgmiosSyncStepOutcome,
} from "@cvs/indexer";

const TMP_DIR = mkdtempSync(join(tmpdir(), "cvs-indexer-o3-"));
after(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 8_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function getMetricValue(metricsText: string, metricName: string): number | null {
  const re = new RegExp(`^${metricName}(?:\\{[^}]*\\})?\\s+([0-9eE.+\\-]+)$`, "m");
  const match = re.exec(metricsText);
  return match ? Number(match[1]) : null;
}

describe("cvs-indexer CLI Config, Env Loading & Pino Secret Redaction", () => {
  it("loads --env-file via Node parseEnv without mutating process.env and supports env overrides", () => {
    const envPath = join(TMP_DIR, "indexer.env");
    const factoryA = "aa".repeat(28);
    const vaultA = "bb".repeat(28);
    const vaultB = "CC".repeat(28);
    const pubKey = "dd".repeat(32);

    writeFileSync(
      envPath,
      [
        "# CVS Indexer O3 test env",
        "CVS_O3_CANARY_KEY=should-not-touch-process-env",
        "DATABASE_URL=postgres://cvs_user:super_secret_pw@db.local:5432/cvs",
        "PG_POOL_MAX=25",
        "PG_IDLE_TIMEOUT_SEC=45",
        "PG_CONNECT_TIMEOUT_SEC=15",
        "OGMIOS_URL=ws://127.0.0.1:1337",
        "OGMIOS_IN_FLIGHT=40",
        "OGMIOS_RECONNECT_MAX_MS=12000",
        "CVS_NETWORK=preprod",
        "HOST=127.0.0.1",
        "PORT=9090",
        "EXPOSE_METRICS=true",
        `TRACKED_FACTORIES=${factoryA}`,
        `TRACKED_VAULTS=${vaultA}, ${vaultB}`,
        "TRACK_ALL_VAULTS=true",
        "TRACK_ALL_FACTORIES=false",
        "MAX_READY_LAG_SLOTS=120",
        "ROLLBACK_WINDOW_DEPTH=1000",
        "INTERNAL_NAV_BEARER_TOKENS=tok-secret-1,tok-secret-2",
        "INTERNAL_NAV_HMAC_SECRET=hmac-top-secret",
        'INTERNAL_NAV_HMAC_KEYS_JSON={"k1":"key-secret-1"}',
        `NAV_COMMITTEES_JSON={"${vaultA}":{"threshold":1,"committeePubKeys":["${pubKey}"]}}`,
        "REQUIRE_COMMITTEE_VERIFICATION=true",
        "SHUTDOWN_TIMEOUT_MS=5000",
        "LOG_LEVEL=debug",
      ].join("\n"),
      "utf8",
    );

    const parsed = parseIndexerCliConfig({
      argv: ["--env-file", envPath],
      env: { PORT: "9191", LOG_LEVEL: "warn", CORS_ORIGIN: "https://ambient.example.org" },
    });

    assert.equal(parsed.help, false);
    assert.equal(parsed.version, false);
    assert.equal(process.env["CVS_O3_CANARY_KEY"], undefined, "process.env must never be mutated");
    assert.equal(parsed.config.databaseUrl, "postgres://cvs_user:super_secret_pw@db.local:5432/cvs");
    assert.equal(parsed.config.pgPoolMax, 25);
    assert.equal(parsed.config.port, 9090, "explicit --env-file must override ambient env");
    assert.equal(parsed.config.logLevel, "debug", "explicit --env-file must override ambient env");
    assert.equal(
      parsed.config.corsOrigin,
      "https://ambient.example.org",
      "ambient env keys absent from --env-file are preserved",
    );
    assert.equal(parsed.config.network, "preprod");
    assert.equal(parsed.config.exposeMetrics, true);
    assert.deepEqual(parsed.config.trackedFactories, [factoryA]);
    assert.deepEqual(parsed.config.trackedVaults, [vaultA, vaultB.toLowerCase()]);
    assert.equal(parsed.config.trackAllVaults, true);
    assert.equal(parsed.config.requireCommitteeVerification, true);
    assert.deepEqual(parsed.config.internalNavBearerTokens, ["tok-secret-1", "tok-secret-2"]);
    assert.equal(parsed.config.internalNavHmacSecret, "hmac-top-secret");
    assert.deepEqual(parsed.config.internalNavHmacKeys, { k1: "key-secret-1" });
    assert.deepEqual(parsed.config.navCommittees?.[vaultA], {
      threshold: 1,
      committeePubKeys: [pubKey],
    });

    const helpResult = parseIndexerCliConfig({ argv: ["--help"] });
    assert.equal(helpResult.help, true);
    assert.ok(helpResult.helpText.includes("cvs-indexer"));

    const versionResult = parseIndexerCliConfig({ argv: ["--version"] });
    assert.equal(versionResult.help, false);
    assert.equal(versionResult.version, true);
    assert.match(versionResult.versionText, /^\d+\.\d+\.\d+/);

    const shortVersionResult = parseIndexerCliConfig({ argv: ["-v"] });
    assert.equal(shortVersionResult.version, true);
    assert.equal(shortVersionResult.versionText, versionResult.versionText);
  });

  it("rejects invalid CLI config values strictly via Zod", () => {
    assert.throws(
      () => parseIndexerCliConfig({ env: { PORT: "70000" } }),
      /Invalid cvs-indexer configuration/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { OGMIOS_URL: "ftp://invalid.local" } }),
      /OGMIOS_URL/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { TRACKED_VAULTS: "not-a-56-hex-hash" } }),
      /TRACKED_VAULTS/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { CVS_NETWORK: "testnet99" } }),
      /CVS_NETWORK/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { PG_POOL_MAX: "0" } }),
      /PG_POOL_MAX/,
    );
    assert.throws(
      () =>
        parseIndexerCliConfig({
          env: {
            NAV_COMMITTEES_JSON: JSON.stringify({
              ["aa".repeat(28)]: { threshold: 2, committeePubKeys: ["bb".repeat(32)] },
            }),
          },
        }),
      /NAV_COMMITTEES_JSON/,
    );
  });

  it("redacts DB credentials, bearer tokens, HMAC secrets, and auth headers in Pino logs and config clones", () => {
    assert.equal(
      redactDatabaseUrl("postgres://alice:ultraSecret123@db.prod.local:5432/cvs?password=qSecret"),
      "postgres://alice:***@db.prod.local:5432/cvs?password=***",
    );
    assert.equal(redactDatabaseUrl(":memory:"), ":memory:");
    assert.equal(redactDatabaseUrl("./local.sqlite"), "./local.sqlite");

    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createIndexerLogger({
      level: "debug",
      service: "cvs-indexer-test",
      network: "preview",
      destination: sink,
    });

    const parsed = parseIndexerCliConfig({
      env: {
        DATABASE_URL: "postgres://cvs:MyDbSecret99@pg.internal:5432/cvs",
        INTERNAL_NAV_BEARER_TOKENS: "BearerSecretTokenXYZ",
        INTERNAL_NAV_HMAC_SECRET: "HmacMasterSecret999",
        INTERNAL_NAV_HMAC_KEYS_JSON: '{"k1":"HmacKeySecret777"}',
      },
    });
    assert.equal(parsed.help, false);
    assert.equal(parsed.version, false);

    // Verify redactIndexerConfig masks DB password and redacts auth secrets
    const redactedCfg = redactIndexerConfig(parsed.config);
    assert.equal(redactedCfg["databaseUrl"], "postgres://cvs:***@pg.internal:5432/cvs");
    assert.equal(redactedCfg["internalNavBearerTokens"], "[REDACTED]");
    assert.equal(redactedCfg["internalNavHmacSecret"], "[REDACTED]");
    assert.equal(redactedCfg["internalNavHmacKeys"], "[REDACTED]");

    // Log both redacted config and raw sensitive fields to verify Pino redaction paths
    logger.info({ config: redactedCfg }, "startup config");
    logger.info(
      {
        databaseUrl: "postgres://cvs:RawDbPassword111@pg.internal:5432/cvs",
        bearerTokens: ["RawBearerSecret222"],
        hmacSecret: "RawHmacSecret333",
        hmacKeys: { primary: "RawHmacKey444" },
        req: {
          headers: {
            authorization: "Bearer RawHeaderToken555",
            "x-cvs-signature": "sha256=RawSigSecret666",
          },
        },
        headers: {
          authorization: "Bearer RawTopAuth777",
          "x-cvs-signature": "sha256=RawTopSig888",
        },
      },
      "sensitive payload check",
    );

    const combined = lines.join("");
    for (const leaked of [
      "MyDbSecret99",
      "BearerSecretTokenXYZ",
      "HmacMasterSecret999",
      "HmacKeySecret777",
      "RawDbPassword111",
      "RawBearerSecret222",
      "RawHmacSecret333",
      "RawHmacKey444",
      "RawHeaderToken555",
      "RawSigSecret666",
      "RawTopAuth777",
      "RawTopSig888",
    ]) {
      assert.equal(combined.includes(leaked), false, `Secret "${leaked}" leaked into logs!`);
    }
    assert.ok(combined.includes("[REDACTED]"));
  });

  it("normalizes Prometheus route labels and parses Ogmios URLs cleanly", () => {
    const vid = "ab".repeat(28);
    assert.equal(normalizeMetricsRoute(`/v1/vaults/${vid}`), "/v1/vaults/:vaultId");
    assert.equal(normalizeMetricsRoute(`/v1/vaults/${vid}/read`), "/v1/vaults/:vaultId/read");
    assert.equal(normalizeMetricsRoute(`/v1/vaults/${vid}/requests?status=open`), "/v1/vaults/:vaultId/requests");
    assert.equal(normalizeMetricsRoute(`/v1/vaults/${vid}/claims`), "/v1/vaults/:vaultId/claims");
    assert.equal(normalizeMetricsRoute(`/v1/vaults/${vid}/nav`), "/v1/vaults/:vaultId/nav");
    assert.equal(normalizeMetricsRoute("/v1/status"), "/v1/status");
    assert.equal(normalizeMetricsRoute(`/random/path/${vid}`), "/unmatched");

    const wsParsed = parseOgmiosUrlToConnectionConfig("ws://127.0.0.1:1337");
    assert.equal(wsParsed.host, "127.0.0.1");
    assert.equal(wsParsed.port, 1337);
    assert.equal(wsParsed.tls, false);

    const wssPathParsed = parseOgmiosUrlToConnectionConfig("wss://ogmios.example.com:8443/v6/sync/");
    assert.equal(wssPathParsed.tls, true);
    assert.equal(wssPathParsed.path, "/v6/sync");
    assert.deepEqual(wssPathParsed.connection.address, {
      http: "https://ogmios.example.com:8443/v6/sync",
      webSocket: "wss://ogmios.example.com:8443/v6/sync",
    });
  });
});

describe("Real @cardano-ogmios/client OgmiosChainSyncSupervisor E2E", () => {
  it("syncs blocks, auto-reconnects with intersection resume after disconnect, handles rollbacks, and stops cleanly", async () => {
    const ogmiosServer = new OgmiosWsTestServer({ initialSlot: 100, slotStep: 20 });
    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    const metrics = createIndexerMetrics();
    const logger = createIndexerLogger({ level: "silent" });

    let supervisor: OgmiosChainSyncSupervisor | null = null;
    try {
      const wsUrl = await ogmiosServer.start();

      // Verify Ogmios /health preflight responder works for @cardano-ogmios/client
      const healthRes = await fetch(`http://127.0.0.1:${ogmiosServer.port}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthJson["version"], "v6.11.0");
      assert.equal(healthJson["network"], "preview");
      assert.ok(typeof healthJson["lastTipUpdate"] === "string");

      supervisor = new OgmiosChainSyncSupervisor({
        ingestor,
        ogmiosUrl: wsUrl,
        inFlight: 10,
        initialBackoffMs: 40,
        maxBackoffMs: 200,
        stableResetMs: 500,
        metrics,
        logger,
      });

      // Push initial blocks before connect + live after connect
      ogmiosServer.pushBlock([], { slot: 100 });
      supervisor.start();
      await supervisor.waitUntilConnected(5_000);

      ogmiosServer.pushBlock([], { slot: 120 });
      await waitForCondition(async () => (await db.getLatestCursor())?.slot === 120);

      assert.equal(supervisor.isConnected(), true);
      let rendered = await metrics.renderMetrics();
      assert.equal(getMetricValue(rendered, "cvs_indexer_ogmios_connected"), 1);
      assert.equal(getMetricValue(rendered, "cvs_indexer_blocks_processed_total"), 2);
      assert.equal(getMetricValue(rendered, "cvs_indexer_indexed_slot"), 120);
      assert.equal(getMetricValue(rendered, "cvs_indexer_indexed_height"), 2);

      // Force disconnect all WS clients, push block 3, and verify automatic reconnect + resume
      ogmiosServer.disconnectAllClients();
      await waitForCondition(() => !supervisor!.isConnected());

      ogmiosServer.pushBlock([], { slot: 140 });
      await waitForCondition(
        async () => supervisor!.isConnected() && (await db.getLatestCursor())?.slot === 140,
      );

      rendered = await metrics.renderMetrics();
      assert.ok((getMetricValue(rendered, "cvs_indexer_ogmios_reconnects_total") ?? 0) >= 1);
      assert.equal(getMetricValue(rendered, "cvs_indexer_blocks_processed_total"), 3);
      assert.equal(getMetricValue(rendered, "cvs_indexer_indexed_slot"), 140);

      // Live ChainSync rollback + replacement fork block
      ogmiosServer.rollbackTo(120);
      ogmiosServer.pushBlock([], { slot: 130 });
      await waitForCondition(async () => (await db.getLatestCursor())?.slot === 130);

      rendered = await metrics.renderMetrics();
      assert.ok((getMetricValue(rendered, "cvs_indexer_rollbacks_total") ?? 0) >= 1);
      assert.equal(getMetricValue(rendered, "cvs_indexer_blocks_processed_total"), 4);
      assert.equal(getMetricValue(rendered, "cvs_indexer_indexed_slot"), 130);

      // Clean idempotent stop
      await supervisor.stop();
      await supervisor.stop();
      assert.equal(supervisor.isConnected(), false);
      rendered = await metrics.renderMetrics();
      assert.equal(getMetricValue(rendered, "cvs_indexer_ogmios_connected"), 0);
    } finally {
      if (supervisor) await supervisor.stop();
      await ogmiosServer.close();
      await db.close();
    }
  });

  it("reconnects after full server restart, reconciles rollback at intersection, and triggers stale watchdog", async () => {
    const ogmios1 = new OgmiosWsTestServer({ initialSlot: 500, slotStep: 20 });
    const wsUrl = await ogmios1.start();
    const port = ogmios1.port;

    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    const metrics = createIndexerMetrics();
    const logger = createIndexerLogger({ level: "silent" });

    let ogmios2: OgmiosWsTestServer | null = null;
    const supervisor = new OgmiosChainSyncSupervisor({
      ingestor,
      ogmiosUrl: wsUrl,
      inFlight: 5,
      initialBackoffMs: 40,
      maxBackoffMs: 120,
      staleTimeoutMs: 250,
      metrics,
      logger,
    });

    try {
      const b1 = ogmios1.pushBlock([], { slot: 500 });
      ogmios1.pushBlock([], { slot: 520 });
      supervisor.start();
      await supervisor.waitUntilConnected(5_000);
      await waitForCondition(async () => (await db.getLatestCursor())?.slot === 520);

      // Wait for stale-connection watchdog (250ms) to force at least one reconnect
      await waitForCondition(async () => {
        const m = await metrics.renderMetrics();
        return (getMetricValue(m, "cvs_indexer_ogmios_reconnects_total") ?? 0) >= 1;
      });

      // Completely close server 1 and restart server 2 on the same port with fork after slot 500
      await ogmios1.close();
      await waitForCondition(() => !supervisor.isConnected());

      ogmios2 = new OgmiosWsTestServer({ port, initialSlot: 500, slotStep: 20 });
      ogmios2.pushBlock([], { slot: 500, blockId: b1.id });
      ogmios2.pushBlock([], { slot: 515 }); // fork block at slot 515 (< old tip 520)
      await ogmios2.start();

      // Supervisor must reconnect, intersect at b1 (slot 500), roll back slot 520, and apply fork slot 515
      await waitForCondition(
        async () => supervisor.isConnected() && (await db.getLatestCursor())?.slot === 515,
      );

      const mText = await metrics.renderMetrics();
      assert.ok((getMetricValue(mText, "cvs_indexer_rollbacks_total") ?? 0) >= 1);
      assert.equal(getMetricValue(mText, "cvs_indexer_indexed_slot"), 515);
    } finally {
      await supervisor.stop();
      await ogmios1.close();
      if (ogmios2) await ogmios2.close();
      await db.close();
    }
  });
});

describe("runIndexerDaemon E2E (Dedicated & Mounted /metrics + Graceful Shutdown)", () => {
  it("runs daemon with dedicated METRICS_PORT=0, live Ogmios sync, cardinality-safe labels, and idempotent shutdown", async () => {
    const ogmiosServer = new OgmiosWsTestServer({ initialSlot: 200, slotStep: 20 });
    const wsUrl = await ogmiosServer.start();
    ogmiosServer.pushBlock([], { slot: 200 });

    const parsed = parseIndexerCliConfig({
      env: {
        DATABASE_URL: ":memory:",
        HOST: "127.0.0.1",
        PORT: "0",
        METRICS_PORT: "0",
        OGMIOS_URL: wsUrl,
        CVS_NETWORK: "preview",
        LOG_LEVEL: "silent",
      },
    });
    assert.equal(parsed.help, false);
    assert.equal(parsed.version, false);

    const daemon = await runIndexerDaemon({
      config: parsed.config,
      supervisorOptions: { initialBackoffMs: 40, maxBackoffMs: 200, inFlight: 8 },
    });

    try {
      assert.ok(daemon.port > 0);
      assert.ok(daemon.metricsPort !== null && daemon.metricsPort > 0);
      assert.ok(daemon.supervisor !== null);

      await daemon.supervisor.waitUntilConnected(5_000);
      await waitForCondition(async () => (await daemon.store.getLatestCursor())?.slot === 200);

      // Hit OpenAPI v1 endpoints on main server
      const liveRes = await fetch(`http://127.0.0.1:${daemon.port}/v1/health/live`);
      assert.equal(liveRes.status, 200);

      const statusRes = await fetch(`http://127.0.0.1:${daemon.port}/v1/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        chainTip: { slot: number };
        indexedTip: { slot: number };
      };
      assert.equal(statusBody.indexedTip.slot, 200);
      assert.equal(statusBody.chainTip.slot, 200);

      // Hit parameterized vault routes with raw 56-hex vaultId (must NEVER leak into Prometheus labels)
      const rawVaultId = "ef".repeat(28);
      const vaultRes = await fetch(`http://127.0.0.1:${daemon.port}/v1/vaults/${rawVaultId}`);
      assert.equal(vaultRes.status, 404);
      const navRes = await fetch(`http://127.0.0.1:${daemon.port}/v1/vaults/${rawVaultId}/nav`);
      assert.equal(navRes.status, 404);

      // Main server must NOT expose /metrics when dedicated METRICS_PORT is active
      const mainMetricsRes = await fetch(`http://127.0.0.1:${daemon.port}/metrics`);
      assert.equal(mainMetricsRes.status, 404);

      // Dedicated metrics server serves /health/live and /metrics
      const mLiveRes = await fetch(`http://127.0.0.1:${daemon.metricsPort}/health/live`);
      assert.equal(mLiveRes.status, 200);

      const mRes = await fetch(`http://127.0.0.1:${daemon.metricsPort}/metrics`);
      assert.equal(mRes.status, 200);
      assert.ok((mRes.headers.get("content-type") ?? "").includes("text/plain"));
      assert.equal(mRes.headers.get("cache-control"), "no-store");
      const mText = await mRes.text();

      assert.ok(mText.includes('route="/v1/status"'));
      assert.ok(mText.includes('route="/v1/vaults/:vaultId"'));
      assert.ok(mText.includes('route="/v1/vaults/:vaultId/nav"'));
      assert.equal(
        mText.includes(rawVaultId),
        false,
        "Raw 56-hex vaultId must never appear as a Prometheus HTTP route label",
      );
      assert.equal(getMetricValue(mText, "cvs_indexer_ogmios_connected"), 1);
      assert.equal(getMetricValue(mText, "cvs_indexer_indexed_slot"), 200);

      // Seed a ManagedVault + NAV snapshot and verify refreshNavStaleness emits staleness metric
      const managedVaultId = "12".repeat(28);
      const nowMs = 1_750_000_000_000;
      await daemon.store.execute(
        `INSERT INTO vaults (
          vault_id, seed_tx_id, seed_index, share_profile_kind, share_asset_policy,
          share_asset_name, accounting_profile_kind, execution_modes, status, created_slot, updated_slot
        ) VALUES (?, ?, 0, 'cip68_default', ?, '7368617265', 'managed_vault', 15, 'active', 200, 200)`,
        [managedVaultId, "34".repeat(32), "56".repeat(28)],
      );
      await daemon.store.execute(
        `INSERT INTO nav_snapshots (
          vault_id, basis_kind, basis_key, strategy_nonce, as_of_slot, valid_from, valid_to,
          gross_assets, total_liabilities, net_equity, idle_assets, economic_supply, provenance, created_at
        ) VALUES (?, 'strategy_nonce_external', '1', '1', 200, ?, ?, '1000', '0', '1000', '0', '1000', 'pull_oracle', ?)`,
        [managedVaultId, nowMs - 42_000, nowMs + 60_000, new Date(nowMs - 42_000).toISOString()],
      );
      await daemon.metrics.refreshNavStaleness(daemon.store, nowMs);
      const staleText = await daemon.metrics.renderMetrics();
      assert.ok(
        staleText.includes(`cvs_indexer_nav_staleness_seconds{vault_id="${managedVaultId}"} 42`),
      );

      // Concurrent idempotent graceful shutdown drains HTTP + supervisor + DB cleanly
      await Promise.all([daemon.shutdown("test-1"), daemon.shutdown("test-2")]);
      assert.equal(daemon.store.isOpen(), false);
      assert.equal(daemon.server.listening, false);
      assert.equal(daemon.metricsServer?.listening ?? false, false);
    } finally {
      await daemon.shutdown("cleanup");
      await ogmiosServer.close();
    }
  });

  it("runs API-only daemon with mounted GET /metrics when EXPOSE_METRICS=true and no OGMIOS_URL", async () => {
    const parsed = parseIndexerCliConfig({
      env: {
        DATABASE_URL: ":memory:",
        HOST: "127.0.0.1",
        PORT: "0",
        EXPOSE_METRICS: "true",
        LOG_LEVEL: "silent",
      },
    });
    assert.equal(parsed.help, false);
    assert.equal(parsed.version, false);

    const daemon = await runIndexerDaemon({ config: parsed.config });
    try {
      assert.equal(daemon.supervisor, null);
      assert.equal(daemon.metricsServer, null);

      const liveRes = await fetch(`http://127.0.0.1:${daemon.port}/v1/health/live`);
      assert.equal(liveRes.status, 200);

      const metricsRes = await fetch(`http://127.0.0.1:${daemon.port}/metrics`);
      assert.equal(metricsRes.status, 200);
      assert.ok((metricsRes.headers.get("content-type") ?? "").includes("text/plain"));
      assert.equal(metricsRes.headers.get("cache-control"), "no-store");
      const text = await metricsRes.text();
      assert.ok(text.includes("cvs_indexer_http_requests_total"));
      assert.ok(text.includes('route="/v1/health/live"'));

      const postMetrics = await fetch(`http://127.0.0.1:${daemon.port}/metrics`, {
        method: "POST",
      });
      assert.equal(postMetrics.status, 405);
      assert.equal(postMetrics.headers.get("allow"), "GET");
    } finally {
      await daemon.shutdown("test-end");
    }
    assert.equal(daemon.store.isOpen(), false);
  });
});

describe("cvs-indexer Daemon Hardening & Regression Tests", () => {
  it("[HIGH-2] redacts internalNav* & ogmiosUrl at all nesting depths, URL creds in text, and arrays/mixed-case keys in config", () => {
    // redactUrlCredentialsInText covers user:pass, :pass, and case-insensitive sensitive query params
    const rawText =
      'connect failed for postgres://admin:PgPass123@db.local:5432/cvs?PassWord=QPass1&Api_Key=KeyVal2 and wss://:TokenOnlySecret@ogmios.local:8443/v6?TOKEN=TokVal3&auth=AuthVal4&secret=SecVal5&pwd=PwdVal6&passwd=PasswdVal7&apikey=ApiVal8&key=KeyVal9&safe=ok';
    const redactedText = redactUrlCredentialsInText(rawText);
    for (const secret of [
      "PgPass123",
      "QPass1",
      "KeyVal2",
      "TokenOnlySecret",
      "TokVal3",
      "AuthVal4",
      "SecVal5",
      "PwdVal6",
      "PasswdVal7",
      "ApiVal8",
      "KeyVal9",
    ]) {
      assert.equal(redactedText.includes(secret), false, `Secret "${secret}" leaked in text`);
    }
    assert.ok(redactedText.includes("postgres://admin:***@db.local:5432/cvs"));
    assert.ok(redactedText.includes("wss://:***@ogmios.local:8443/v6"));
    assert.ok(redactedText.includes("safe=ok"));

    // redactDatabaseUrl covers password-only URLs and sensitive query params
    assert.equal(
      redactDatabaseUrl("wss://:SoloSecret99@ogmios.internal:8443/sync?API_KEY=LeakKey&ok=1"),
      "wss://:***@ogmios.internal:8443/sync?API_KEY=***&ok=1",
    );

    // redactIndexerConfig handles arrays of objects and case-insensitive Authorization / X-CVS-Signature
    const cfgClone = redactIndexerConfig({
      ogmiosUrl: "wss://:OgmiosPass42@ogmios.local:8443/v6",
      nestedList: [
        {
          Authorization: "Bearer MixedCaseBearer",
          "X-CVS-Signature": "sha256=MixedCaseSig",
          inner: { hmacSecret: "NestedHmacSecret" },
        },
        "postgres://u:ArrayUrlPass@db:5432/cvs",
      ],
    });
    assert.equal(cfgClone["ogmiosUrl"], "wss://:***@ogmios.local:8443/v6");
    const list = cfgClone["nestedList"] as unknown[];
    const first = list[0] as Record<string, unknown>;
    assert.equal(first["Authorization"], "[REDACTED]");
    assert.equal(first["X-CVS-Signature"], "[REDACTED]");
    assert.equal((first["inner"] as Record<string, unknown>)["hmacSecret"], "[REDACTED]");
    assert.equal(list[1], "postgres://u:***@db:5432/cvs");

    // Pino INDEXER_REDACT_PATHS covers top-level, *. and *.*. for internalNav* and ogmiosUrl
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createIndexerLogger({ level: "info", destination: sink });
    logger.info(
      {
        ogmiosUrl: "wss://:TopOgmiosSecret@ogmios.local",
        internalNavBearerTokens: ["TopNavBearer"],
        internalNavHmacSecret: "TopNavHmac",
        internalNavHmacKeys: { k: "TopNavKey" },
        cfg: {
          ogmiosUrl: "wss://:OneLevelOgmios@ogmios.local",
          internalNavBearerTokens: ["OneLevelBearer"],
          internalNavHmacSecret: "OneLevelHmac",
          internalNavHmacKeys: { k: "OneLevelKey" },
          deep: {
            ogmiosUrl: "wss://:TwoLevelOgmios@ogmios.local",
            internalNavBearerTokens: ["TwoLevelBearer"],
            internalNavHmacSecret: "TwoLevelHmac",
            internalNavHmacKeys: { k: "TwoLevelKey" },
          },
        },
      },
      "deep redaction check",
    );
    const out = lines.join("");
    for (const secret of [
      "TopOgmiosSecret",
      "TopNavBearer",
      "TopNavHmac",
      "TopNavKey",
      "OneLevelOgmios",
      "OneLevelBearer",
      "OneLevelHmac",
      "OneLevelKey",
      "TwoLevelOgmios",
      "TwoLevelBearer",
      "TwoLevelHmac",
      "TwoLevelKey",
    ]) {
      assert.equal(out.includes(secret), false, `Pino leaked "${secret}"`);
    }
  });

  it("[MEDIUM-3] preserves password-only Ogmios URL auth and fails closed on query strings with redacted error", () => {
    const pwOnly = parseOgmiosUrlToConnectionConfig("wss://:mySecretToken@ogmios.example.com:8443/v6");
    assert.equal(pwOnly.tls, true);
    assert.deepEqual(pwOnly.connection.address, {
      http: "https://:mySecretToken@ogmios.example.com:8443/v6",
      webSocket: "wss://:mySecretToken@ogmios.example.com:8443/v6",
    });

    let thrown: Error | null = null;
    try {
      parseOgmiosUrlToConnectionConfig("wss://:UrlPassLeak@ogmios.example.com:8443/v6?token=QueryLeak");
    } catch (err) {
      thrown = err as Error;
    }
    assert.ok(thrown !== null, "Expected query-string Ogmios URL to throw");
    assert.match(thrown.message, /must not contain query parameters/);
    assert.equal(thrown.message.includes("UrlPassLeak"), false);
    assert.equal(thrown.message.includes("QueryLeak"), false);
  });

  it("[MEDIUM-4] validates METRICS_PORT collision, duplicate committee pubkeys/keys, OGMIOS_URL port 0 & query, invalid JSON, CRLF CORS, and HOST whitespace", () => {
    // METRICS_PORT === PORT (> 0) rejected; both 0 allowed
    assert.throws(
      () => parseIndexerCliConfig({ env: { PORT: "8080", METRICS_PORT: "8080" } }),
      /Invalid cvs-indexer configuration:.*METRICS_PORT/,
    );
    const ephemeralOk = parseIndexerCliConfig({ env: { PORT: "0", METRICS_PORT: "0" } });
    assert.equal(ephemeralOk.help, false);
    assert.equal(ephemeralOk.version, false);

    // OGMIOS_CONNECT_TIMEOUT_MS default and override
    assert.equal(ephemeralOk.config.ogmiosConnectTimeoutMs, 15_000);
    const customTimeout = parseIndexerCliConfig({ env: { OGMIOS_CONNECT_TIMEOUT_MS: "2500" } });
    assert.equal(customTimeout.help, false);
    assert.equal(customTimeout.version, false);
    assert.equal(customTimeout.config.ogmiosConnectTimeoutMs, 2500);

    // Duplicate committeePubKeys (case-insensitive) rejected
    const pk = "ab".repeat(32);
    assert.throws(
      () =>
        parseIndexerCliConfig({
          env: {
            NAV_COMMITTEES_JSON: JSON.stringify({
              ["aa".repeat(28)]: { threshold: 1, committeePubKeys: [pk, pk.toUpperCase()] },
            }),
          },
        }),
      /Invalid cvs-indexer configuration:.*duplicate public keys/i,
    );

    // Case-colliding duplicate NAV_COMMITTEES_JSON map keys rejected; single uppercase key normalized
    const vid = "cd".repeat(28);
    assert.throws(
      () =>
        parseIndexerCliConfig({
          env: {
            NAV_COMMITTEES_JSON: JSON.stringify({
              [vid]: { threshold: 1, committeePubKeys: [pk] },
              [vid.toUpperCase()]: { threshold: 1, committeePubKeys: [pk] },
            }),
          },
        }),
      /Invalid cvs-indexer configuration:.*Duplicate committee key/i,
    );
    const upperKeyParsed = parseIndexerCliConfig({
      env: {
        NAV_COMMITTEES_JSON: JSON.stringify({
          [vid.toUpperCase()]: { threshold: 1, committeePubKeys: [pk.toUpperCase()] },
        }),
      },
    });
    assert.equal(upperKeyParsed.help, false);
    assert.equal(upperKeyParsed.version, false);
    assert.deepEqual(upperKeyParsed.config.navCommittees?.[vid], {
      threshold: 1,
      committeePubKeys: [pk],
    });

    // OGMIOS_URL port 0 & query string rejected at startup with secrets redacted
    assert.throws(
      () => parseIndexerCliConfig({ env: { OGMIOS_URL: "ws://127.0.0.1:0" } }),
      /Invalid cvs-indexer configuration:.*OGMIOS_URL/,
    );
    let queryErr: Error | null = null;
    try {
      parseIndexerCliConfig({
        env: { OGMIOS_URL: "wss://:HideMe1@ogmios.local:1337?api_key=HideMe2" },
      });
    } catch (err) {
      queryErr = err as Error;
    }
    assert.ok(queryErr !== null);
    assert.match(queryErr.message, /Invalid cvs-indexer configuration:.*OGMIOS_URL/);
    assert.equal(queryErr.message.includes("HideMe1"), false);
    assert.equal(queryErr.message.includes("HideMe2"), false);

    // Invalid JSON returns standard Zod wrapper (does not throw raw inside z.preprocess)
    assert.throws(
      () => parseIndexerCliConfig({ env: { NAV_COMMITTEES_JSON: "{not-json" } }),
      /Invalid cvs-indexer configuration:.*NAV_COMMITTEES_JSON is not valid JSON/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { INTERNAL_NAV_HMAC_KEYS_JSON: "{broken" } }),
      /Invalid cvs-indexer configuration:.*INTERNAL_NAV_HMAC_KEYS_JSON is not valid JSON/,
    );

    // CRLF in CORS_ORIGIN and whitespace/control chars in HOST rejected
    assert.throws(
      () => parseIndexerCliConfig({ env: { CORS_ORIGIN: "https://a.test\r\nX-Injected: 1" } }),
      /Invalid cvs-indexer configuration:.*CORS_ORIGIN/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { HOST: "127.0.0.1 extra" } }),
      /Invalid cvs-indexer configuration:.*HOST/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { HOST: "127.0.0.1\x00" } }),
      /Invalid cvs-indexer configuration:.*HOST/,
    );
  });

  it("[MEDIUM-1] & [LOW-2] normalizes Prometheus HTTP method labels, logs redacted 500s, and records metrics on early 400/413", async () => {
    assert.equal(normalizeMetricsMethod("get"), "GET");
    assert.equal(normalizeMetricsMethod("POST"), "POST");
    assert.equal(normalizeMetricsMethod("OPTIONS"), "OPTIONS");
    assert.equal(normalizeMetricsMethod("PROPFIND"), "OTHER");
    assert.equal(normalizeMetricsMethod("CUSTOM_VERB"), "OTHER");

    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    const engine = new CvsReadEngine(ingestor);
    const metrics = createIndexerMetrics();

    const logLines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createIndexerLogger({ level: "error", destination: sink });
    const app = createIndexerApp(engine, { metrics, logger });

    try {
      // Custom HTTP method -> mapped to OTHER
      const propfindRes = await app.fetch(
        new Request("http://indexer.local/v1/status", { method: "PROPFIND" }),
      );
      assert.equal(propfindRes.status, 405);

      // Early 400 malformed percent-encoding -> recorded under route="/unmatched"
      const badUrlRes = await app.fetch(new Request("http://indexer.local/v1/vaults/%ZZ"));
      assert.equal(badUrlRes.status, 400);

      // Early 413 oversized content-length -> recorded under route="/unmatched"
      const tooLargeRes = await app.fetch(
        new Request("http://indexer.local/v1/internal/nav-snapshots", {
          method: "POST",
          headers: { "content-length": String(2 * 1024 * 1024) },
        }),
      );
      assert.equal(tooLargeRes.status, 413);

      const rendered = await metrics.renderMetrics();
      assert.equal(rendered.includes("PROPFIND"), false);
      assert.ok(rendered.includes('method="OTHER",route="/v1/status",status="405"'));
      assert.ok(rendered.includes('method="GET",route="/unmatched",status="400"'));
      assert.ok(rendered.includes('method="POST",route="/unmatched",status="413"'));

      // Non-ReadEngineHttpError 500 -> logged with redacted credentials
      const origStatus = engine.getStatus.bind(engine);
      engine.getStatus = async () => {
        throw new Error("boom talking to postgres://u:SuperSecret500@pg:5432/cvs?token=Tok500");
      };
      const errRes = await app.fetch(new Request("http://indexer.local/v1/status"));
      engine.getStatus = origStatus;
      assert.equal(errRes.status, 500);

      const logged = logLines.join("");
      assert.ok(logged.includes("unhandled http error"));
      assert.equal(logged.includes("SuperSecret500"), false);
      assert.equal(logged.includes("Tok500"), false);
      assert.ok(logged.includes("postgres://u:***@pg:5432/cvs?token=***"));
    } finally {
      await db.close();
    }
  });

  it("[HIGH-1] & [HIGH-3] post-reconciliation guard aborts connect if stopped during rollback and memoizes concurrent stop()", async () => {
    const ogmios = new OgmiosWsTestServer({ initialSlot: 500, slotStep: 20 });
    const b1 = ogmios.pushBlock([], { slot: 500 });
    const wsUrl = await ogmios.start();

    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    // Seed local DB ahead of server tip (slot 520 > intersection slot 500) so connectOnce reconciles via rollbackToSlot
    await db.upsertBlockCursor(500, b1.id, 1);
    await db.upsertBlockCursor(520, "ff".repeat(32), 2);

    const metrics = createIndexerMetrics();
    let onConnectedCalled = false;
    let stopPromises: [Promise<void>, Promise<void>] | null = null;
    let releaseRollback!: () => void;
    let rollbackEntered!: () => void;
    const rollbackEnteredPromise = new Promise<void>((r) => {
      rollbackEntered = r;
    });
    const rollbackGate = new Promise<void>((r) => {
      releaseRollback = r;
    });

    const origRollback = ingestor.rollbackToSlot.bind(ingestor);
    ingestor.rollbackToSlot = async (targetSlot: number) => {
      rollbackEntered();
      await rollbackGate;
      return origRollback(targetSlot);
    };

    const supervisor = new OgmiosChainSyncSupervisor({
      ingestor,
      ogmiosUrl: wsUrl,
      inFlight: 4,
      initialBackoffMs: 40,
      maxBackoffMs: 100,
      metrics,
      logger: createIndexerLogger({ level: "silent" }),
      onConnected: () => {
        onConnectedCalled = true;
      },
    });

    try {
      supervisor.start();
      await rollbackEnteredPromise;

      // Trigger two concurrent stop() calls while rollbackToSlot is paused in workQueue
      let p1Done = false;
      let p2Done = false;
      const p1 = supervisor.stop().then(() => {
        p1Done = true;
      });
      const p2 = supervisor.stop().then(() => {
        p2Done = true;
      });
      stopPromises = [p1, p2];

      // Neither stop() caller may resolve before workQueue drains!
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(p1Done, false, "First stop() must await in-flight workQueue");
      assert.equal(p2Done, false, "Concurrent second stop() must share memoized stopPromise");

      releaseRollback();
      await Promise.all(stopPromises);

      assert.equal(p1Done, true);
      assert.equal(p2Done, true);
      assert.equal(supervisor.isConnected(), false);
      assert.equal(onConnectedCalled, false, "Post-reconciliation guard must prevent onConnected after stop()");
      const mText = await metrics.renderMetrics();
      assert.equal(getMetricValue(mText, "cvs_indexer_ogmios_connected"), 0);
    } finally {
      releaseRollback();
      await supervisor.stop();
      await ogmios.close();
      await db.close();
    }
  });

  it("[HIGH-4] connectTimeoutMs breaks half-open TCP hangs and schedules reconnect", async () => {
    const hangSockets = new Set<import("node:net").Socket>();
    const hangServer = createNetServer((socket) => {
      hangSockets.add(socket);
      socket.on("close", () => hangSockets.delete(socket));
      // Intentionally never respond (simulates half-open TCP / stalled /health or WS upgrade)
    });
    await new Promise<void>((resolve) => hangServer.listen(0, "127.0.0.1", () => resolve()));
    const hangPort = (hangServer.address() as AddressInfo).port;

    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    const metrics = createIndexerMetrics();
    const logLines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createIndexerLogger({ level: "warn", destination: sink });

    const supervisor = new OgmiosChainSyncSupervisor({
      ingestor,
      ogmiosUrl: `ws://127.0.0.1:${hangPort}`,
      connectTimeoutMs: 120,
      initialBackoffMs: 40,
      maxBackoffMs: 100,
      metrics,
      logger,
    });

    try {
      supervisor.start();
      await waitForCondition(async () => {
        const m = await metrics.renderMetrics();
        return (getMetricValue(m, "cvs_indexer_ogmios_reconnects_total") ?? 0) >= 1;
      }, 3_000);

      const combinedLogs = logLines.join("");
      assert.ok(combinedLogs.includes("connect timeout"));
      assert.equal(supervisor.isConnected(), false);
    } finally {
      await supervisor.stop();
      for (const s of hangSockets) s.destroy();
      await new Promise<void>((resolve) => hangServer.close(() => resolve()));
      await db.close();
    }
  });

  it("[MEDIUM-2] & [LOW-1] preserves chain tip after intersection rollback, suppresses zero-op rollBackward, and isolates throwing callbacks", async () => {
    const ogmios = new OgmiosWsTestServer({ initialSlot: 500, slotStep: 20 });
    const b1 = ogmios.pushBlock([], { slot: 500 });
    ogmios.pushBlock([], { slot: 540 });
    const wsUrl = await ogmios.start();

    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    // Seed local DB with stale fork block at slot 520 after shared slot 500
    await db.upsertBlockCursor(500, b1.id, 1);
    await db.upsertBlockCursor(520, "ee".repeat(32), 2);

    const metrics = createIndexerMetrics();
    let rollbackEvents = 0;
    const tipAtRollbackPromises: Promise<{ readonly slot: number }>[] = [];

    const supervisor = new OgmiosChainSyncSupervisor({
      ingestor,
      ogmiosUrl: wsUrl,
      inFlight: 8,
      initialBackoffMs: 40,
      maxBackoffMs: 120,
      metrics,
      logger: createIndexerLogger({ level: "silent" }),
      onConnected: () => {
        throw new Error("callback boom onConnected");
      },
      onBlock: () => {
        throw new Error("callback boom onBlock");
      },
      onRollback: () => {
        rollbackEvents += 1;
        tipAtRollbackPromises.push(ingestor.getChainTip());
        throw new Error("callback boom onRollback");
      },
      onDisconnected: () => {
        throw new Error("callback boom onDisconnected");
      },
    });

    try {
      supervisor.start();
      await supervisor.waitUntilConnected(5_000);
      await waitForCondition(async () => (await db.getLatestCursor())?.slot === 540);

      // Intersection rollback at slot 500 must NOT have clobbered observed chain tip (slot 540)
      assert.equal(tipAtRollbackPromises.length, 1);
      assert.equal((await tipAtRollbackPromises[0]!).slot, 540);
      assert.equal(rollbackEvents, 1);
      let rendered = await metrics.renderMetrics();
      const rollbacksAfterIntersection = getMetricValue(rendered, "cvs_indexer_rollbacks_total") ?? 0;
      assert.equal(rollbacksAfterIntersection, 1);

      // Emit a zero-op rollBackward to current slot 540 (mimics Ogmios v6 initial backward at intersection)
      ogmios.rollbackTo(540);
      // Push a new block at slot 560 so we know the zero-op backward was processed in order
      ogmios.pushBlock([], { slot: 560 });
      await waitForCondition(async () => (await db.getLatestCursor())?.slot === 560);

      rendered = await metrics.renderMetrics();
      assert.equal(
        getMetricValue(rendered, "cvs_indexer_rollbacks_total"),
        rollbacksAfterIntersection,
        "Zero-op rollBackward must not increment cvs_indexer_rollbacks_total",
      );
      assert.equal(rollbackEvents, 1, "Zero-op rollBackward must not fire onRollback");

      // Throwing callbacks must not kill reconnect loop
      ogmios.disconnectAllClients();
      await waitForCondition(() => !supervisor.isConnected());
      ogmios.pushBlock([], { slot: 580 });
      await waitForCondition(
        async () => supervisor.isConnected() && (await db.getLatestCursor())?.slot === 580,
      );
    } finally {
      await supervisor.stop();
      await ogmios.close();
      await db.close();
    }
  });

  it("[HIGH-5] & [LOW-2] dedicated metrics 405 and bounded HTTP grace sub-timeout closes store even with open keep-alive request", async () => {
    const parsed = parseIndexerCliConfig({
      env: {
        DATABASE_URL: ":memory:",
        HOST: "127.0.0.1",
        PORT: "0",
        METRICS_PORT: "0",
        SHUTDOWN_TIMEOUT_MS: "600",
        LOG_LEVEL: "silent",
      },
    });
    assert.equal(parsed.help, false);
    assert.equal(parsed.version, false);

    const daemon = await runIndexerDaemon({ config: parsed.config });
    const rawSockets: import("node:net").Socket[] = [];
    try {
      assert.ok(daemon.metricsPort !== null && daemon.metricsPort > 0);

      // [LOW-2] Dedicated metrics server returns 405 + Allow: GET on POST /metrics
      const postMetrics = await fetch(`http://127.0.0.1:${daemon.metricsPort}/metrics`, {
        method: "POST",
      });
      assert.equal(postMetrics.status, 405);
      assert.equal(postMetrics.headers.get("allow"), "GET");
      assert.equal(postMetrics.headers.get("cache-control"), "no-store");
      const errBody = (await postMetrics.json()) as { error: string };
      assert.equal(errBody.error, "METHOD_NOT_ALLOWED");

      // [LOW-2] Dedicated metrics server returns JSON 500 + cache-control: no-store on handler error
      const origHealthLive = daemon.readEngine.healthLive.bind(daemon.readEngine);
      daemon.readEngine.healthLive = async () => {
        throw new Error("metrics health boom postgres://u:SecretM@pg/db");
      };
      const metricsErrRes = await fetch(`http://127.0.0.1:${daemon.metricsPort}/health/live`);
      daemon.readEngine.healthLive = origHealthLive;
      assert.equal(metricsErrRes.status, 500);
      assert.equal(metricsErrRes.headers.get("cache-control"), "no-store");
      const metricsErrBody = (await metricsErrRes.json()) as { error: string };
      assert.equal(metricsErrBody.error, "INTERNAL_ERROR");

      // [HIGH-5] Open an active in-flight HTTP/1.1 keep-alive request that stalls until closed
      let statusEntered!: () => void;
      const statusEnteredPromise = new Promise<void>((r) => {
        statusEntered = r;
      });
      daemon.readEngine.getStatus = async () => {
        statusEntered();
        return new Promise(() => {
          // Intentionally stay in-flight so closeIdleConnections() cannot close the socket
        });
      };

      const sock = createConnection({ host: "127.0.0.1", port: daemon.port });
      rawSockets.push(sock);
      await new Promise<void>((resolve, reject) => {
        sock.once("connect", () => resolve());
        sock.once("error", reject);
      });
      sock.on("error", () => undefined);
      sock.write(
        "GET /v1/status HTTP/1.1\r\n" +
          `Host: 127.0.0.1:${daemon.port}\r\n` +
          "Connection: keep-alive\r\n\r\n",
      );
      await statusEnteredPromise;

      // Shutdown must forcibly drop the open connection at the HTTP grace sub-timeout (~360ms)
      // and STILL finish activeStore.close() BEFORE shutdown() resolves!
      await daemon.shutdown("open-keepalive-test");
      assert.equal(
        daemon.store.isOpen(),
        false,
        "activeStore.close() must complete before shutdown() resolves despite open HTTP connection",
      );
      assert.equal(daemon.server.listening, false);
      assert.equal(daemon.metricsServer?.listening ?? false, false);
    } finally {
      for (const s of rawSockets) s.destroy();
      await daemon.shutdown("cleanup");
    }
  });

  it("streams live ChainSync via @cardano-ogmios/client OgmiosChainSyncAdapter, applies hono/cors + hono/route metrics, and masks URLs via Pino censor", async () => {
    // 1. Live OgmiosChainSyncAdapter over OgmiosWsTestServer via @cardano-ogmios/client
    const ogmios = new OgmiosWsTestServer({ initialSlot: 900, slotStep: 10 });
    ogmios.pushBlock([], { slot: 900 });
    const wsUrl = await ogmios.start();
    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({ db, trackAllVaults: true, trackAllFactories: true });
    await ingestor.init();
    const adapter = new OgmiosChainSyncAdapter(ingestor, { url: wsUrl });
    const outcomes: OgmiosSyncStepOutcome[] = [];
    const errors: unknown[] = [];

    try {
      adapter.start(
        (ev) => outcomes.push(ev),
        (err) => errors.push(err),
      );
      await waitForCondition(() => outcomes.some((o) => o.action === "rollForward" && o.slot === 900));
      assert.equal(outcomes[0]?.action, "intersectionFound");

      ogmios.pushBlock([], { slot: 910 });
      await waitForCondition(() => outcomes.some((o) => o.action === "rollForward" && o.slot === 910));

      ogmios.rollbackTo(900);
      await waitForCondition(() => outcomes.some((o) => o.action === "rollBackward" && o.slot === 900));
      assert.equal(errors.length, 0);
      assert.equal((await db.getLatestCursor())?.slot, 900);
    } finally {
      adapter.stop();
      await ogmios.close();
    }

    // 2. Hono built-in cors + routePath(c, -1) Prometheus labels across 200/404/405/OPTIONS
    const engine = new CvsReadEngine(ingestor);
    const metrics = createIndexerMetrics();
    const app = createIndexerApp(engine, {
      corsOrigin: "https://vaults.steer.finance",
      metrics,
    });
    const vid = "cd".repeat(28);
    try {
      const r200 = await app.fetch(new Request("http://indexer.local/v1/status"));
      assert.equal(r200.status, 200);
      assert.equal(r200.headers.get("access-control-allow-origin"), "https://vaults.steer.finance");

      const r404 = await app.fetch(new Request("http://indexer.local/no/such/route"));
      assert.equal(r404.status, 404);
      assert.equal(r404.headers.get("access-control-allow-origin"), "https://vaults.steer.finance");

      const r405 = await app.fetch(new Request("http://indexer.local/v1/status", { method: "DELETE" }));
      assert.equal(r405.status, 405);
      assert.equal(r405.headers.get("access-control-allow-origin"), "https://vaults.steer.finance");

      const rOpt = await app.fetch(
        new Request("http://indexer.local/v1/internal/nav-snapshots", { method: "OPTIONS" }),
      );
      assert.equal(rOpt.status, 204);
      assert.equal(rOpt.headers.get("access-control-allow-origin"), "https://vaults.steer.finance");

      await app.fetch(new Request(`http://indexer.local/v1/vaults/${vid}`));

      const rendered = await metrics.renderMetrics();
      assert.ok(rendered.includes('method="GET",route="/v1/vaults/:vaultId",status="404"'));
      assert.ok(rendered.includes('method="GET",route="/unmatched",status="404"'));
      assert.equal(rendered.includes(vid), false);
    } finally {
      await db.close();
    }

    // 3. Pino redact.censor dynamically masks URL passwords while keeping host/path intact
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createIndexerLogger({ level: "info", destination: sink });
    logger.info(
      {
        databaseUrl: "postgres://cvs:CensorSecret9@pg.internal:5432/cvs",
        ogmiosUrl: "wss://:OgmiosSecret9@ogmios.internal:1337/v6",
        hmacSecret: "HmacSecret9",
      },
      "censor verification",
    );
    const parsedLine = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    assert.equal(parsedLine["databaseUrl"], "postgres://cvs:***@pg.internal:5432/cvs");
    assert.equal(parsedLine["ogmiosUrl"], "wss://:***@ogmios.internal:1337/v6");
    assert.equal(parsedLine["hmacSecret"], "[REDACTED]");
  });

  it("OGMIOS_INITIAL_POINT parses slot:hash (incl. slot 0) and rejects malformed checkpoints", () => {
    const validHash = "AB".repeat(32);
    const parsed = parseIndexerCliConfig({
      env: {
        OGMIOS_INITIAL_POINT: `130722248:${validHash}`,
      },
    });
    assert.equal(parsed.help, false);
    assert.equal(parsed.version, false);
    if (!parsed.help && !parsed.version) {
      assert.deepEqual(parsed.config.ogmiosInitialPoint, {
        slot: 130722248,
        id: validHash.toLowerCase(),
      });
    }

    // Slot 0 and empty string edge cases
    const parsedZero = parseIndexerCliConfig({
      env: { OGMIOS_INITIAL_POINT: `0:${validHash}` },
    });
    assert.equal(parsedZero.help, false);
    assert.equal(parsedZero.version, false);
    if (!parsedZero.help) {
      assert.deepEqual(parsedZero.config.ogmiosInitialPoint, { slot: 0, id: validHash.toLowerCase() });
    }
    const parsedEmpty = parseIndexerCliConfig({
      env: { OGMIOS_INITIAL_POINT: "   " },
    });
    assert.equal(parsedEmpty.help, false);
    assert.equal(parsedEmpty.version, false);
    if (!parsedEmpty.help) {
      assert.equal(parsedEmpty.config.ogmiosInitialPoint, undefined);
    }

    // Rejects malformed hex, negative slot, leading-zero slot, and > MAX_SAFE_INTEGER
    assert.throws(
      () => parseIndexerCliConfig({ env: { OGMIOS_INITIAL_POINT: "12345:nothex" } }),
      /OGMIOS_INITIAL_POINT/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { OGMIOS_INITIAL_POINT: `-1:${"aa".repeat(32)}` } }),
      /OGMIOS_INITIAL_POINT/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { OGMIOS_INITIAL_POINT: `0123:${"aa".repeat(32)}` } }),
      /OGMIOS_INITIAL_POINT/,
    );
    assert.throws(
      () => parseIndexerCliConfig({ env: { OGMIOS_INITIAL_POINT: `9007199254740992:${"aa".repeat(32)}` } }),
      /OGMIOS_INITIAL_POINT/,
    );
  });

  it("runIndexerDaemon forwards OGMIOS_INITIAL_POINT (stripping undefined supervisorOptions) and warns on origin fallback", async () => {
    const ogmiosServer = new OgmiosWsTestServer({ initialSlot: 200, slotStep: 20 });
    const wsUrl = await ogmiosServer.start();
    const b200 = ogmiosServer.pushBlock([], { slot: 200 });
    const b220 = ogmiosServer.pushBlock([], { slot: 220 });

    // 1. Matching OGMIOS_INITIAL_POINT intersects at b200 without origin-fallback warning and syncs b220
    const matchedLogs: string[] = [];
    const matchedSink = new Writable({
      write(chunk, _enc, cb) {
        matchedLogs.push(chunk.toString("utf8"));
        cb();
      },
    });
    const parsedMatch = parseIndexerCliConfig({
      env: {
        DATABASE_URL: ":memory:",
        HOST: "127.0.0.1",
        PORT: "0",
        OGMIOS_URL: wsUrl,
        OGMIOS_INITIAL_POINT: `${b200.slot}:${b200.id}`,
        CVS_NETWORK: "preview",
        LOG_LEVEL: "warn",
      },
    });
    assert.equal(parsedMatch.help, false);
    assert.equal(parsedMatch.version, false);
    if (parsedMatch.help) return;

    const daemonMatch = await runIndexerDaemon({
      config: parsedMatch.config,
      logger: createIndexerLogger({ level: "warn", destination: matchedSink }),
      supervisorOptions: { initialBackoffMs: 40, maxBackoffMs: 200, initialPoints: undefined },
    });
    try {
      await daemonMatch.supervisor?.waitUntilConnected(5_000);
      await waitForCondition(async () => (await daemonMatch.store.getLatestCursor())?.slot === b220.slot);
      assert.ok(
        !matchedLogs.some((l) => l.includes("OGMIOS_INITIAL_POINT was not found on chain")),
        `Did not expect fallback warning for matching checkpoint, got: ${matchedLogs.join("\n")}`,
      );
    } finally {
      await daemonMatch.shutdown();
    }

    // 2. Non-matching OGMIOS_INITIAL_POINT falls back to origin and logs a warning
    const fallbackLogs: string[] = [];
    const fallbackSink = new Writable({
      write(chunk, _enc, cb) {
        fallbackLogs.push(chunk.toString("utf8"));
        cb();
      },
    });
    const parsedMiss = parseIndexerCliConfig({
      env: {
        DATABASE_URL: ":memory:",
        HOST: "127.0.0.1",
        PORT: "0",
        OGMIOS_URL: wsUrl,
        OGMIOS_INITIAL_POINT: `999999:${"cc".repeat(32)}`,
        CVS_NETWORK: "preview",
        LOG_LEVEL: "warn",
      },
    });
    assert.equal(parsedMiss.help, false);
    assert.equal(parsedMiss.version, false);
    if (parsedMiss.help) return;

    const daemonMiss = await runIndexerDaemon({
      config: parsedMiss.config,
      logger: createIndexerLogger({ level: "warn", destination: fallbackSink }),
      supervisorOptions: { initialBackoffMs: 40, maxBackoffMs: 200, initialPoints: undefined },
    });
    try {
      await daemonMiss.supervisor?.waitUntilConnected(5_000);
      await waitForCondition(async () => (await daemonMiss.store.getLatestCursor())?.slot === b220.slot);
      assert.ok(
        fallbackLogs.some((l) => l.includes("OGMIOS_INITIAL_POINT was not found on chain")),
        `Expected fallback warning log, got: ${fallbackLogs.join("\n")}`,
      );
    } finally {
      await daemonMiss.shutdown();
      await ogmiosServer.close();
    }
  });

  it("Stage 1A: MANIFEST_PATH populates ingestor.referenceScripts and /v1/health/ready returns 503 when Ogmios disconnects", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cvs-stage1a-manifest-"));
    try {
      const manifestPath = join(tmpDir, "test.manifest.json");
      const sampleVaultId = "aa".repeat(28);
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: "1.0",
          network: "preview",
          networkId: 0,
          globalRefScripts: {
            stateGuard: { txHash: "11".repeat(32), outputIndex: 0 },
            syncLogic: { txHash: "22".repeat(32), outputIndex: 1 },
          },
          vaults: [
            {
              vaultId: sampleVaultId,
              vaultMintRef: { txHash: "33".repeat(32), outputIndex: 0 },
            },
          ],
        }),
        "utf8",
      );

      const ogmiosServer = new OgmiosWsTestServer({ initialSlot: 200, slotStep: 20 });
      const wsUrl = await ogmiosServer.start();
      ogmiosServer.pushBlock([], { slot: 200 });

      const parsed = parseIndexerCliConfig({
        env: {
          DATABASE_URL: ":memory:",
          HOST: "127.0.0.1",
          PORT: "0",
          OGMIOS_URL: wsUrl,
          MANIFEST_PATH: manifestPath,
          CVS_NETWORK: "preview",
          LOG_LEVEL: "silent",
        },
      });
      assert.equal(parsed.help, false);
      assert.equal(parsed.version, false);
      if (parsed.help || parsed.version) return;
      assert.equal(parsed.config.ogmiosStaleTimeoutMs, 180_000, "OGMIOS_URL defaults stale timeout to 180s");

      // [A4] OGMIOS_STALE_TIMEOUT_MS=0 disables watchdog; 1000..3600000 accepted; 1..999 rejected
      const staleDisabled = parseIndexerCliConfig({
        env: { OGMIOS_URL: wsUrl, OGMIOS_STALE_TIMEOUT_MS: "0" },
      });
      assert.equal(staleDisabled.help, false);
      assert.equal(staleDisabled.version, false);
      if (!staleDisabled.help) {
        assert.equal(staleDisabled.config.ogmiosStaleTimeoutMs, undefined);
      }
      const staleMin = parseIndexerCliConfig({
        env: { OGMIOS_URL: wsUrl, OGMIOS_STALE_TIMEOUT_MS: "1000" },
      });
      assert.equal(staleMin.help, false);
      assert.equal(staleMin.version, false);
      if (!staleMin.help) {
        assert.equal(staleMin.config.ogmiosStaleTimeoutMs, 1000);
      }
      assert.throws(
        () => parseIndexerCliConfig({ env: { OGMIOS_URL: wsUrl, OGMIOS_STALE_TIMEOUT_MS: "180" } }),
        /OGMIOS_STALE_TIMEOUT_MS/,
      );

      const daemon = await runIndexerDaemon({
        config: parsed.config,
        supervisorOptions: { initialBackoffMs: 2_000, maxBackoffMs: 4_000 },
      });
      try {
        await daemon.supervisor?.waitUntilConnected(5_000);
        await waitForCondition(async () => (await daemon.store.getLatestCursor())?.slot === 200);

        // Verify MANIFEST_PATH populated referenceScripts + per-vault vaultMintRef
        assert.equal(daemon.ingestor.referenceScripts["stateGuard"], `${"11".repeat(32)}#0`);
        assert.equal(daemon.ingestor.referenceScripts["syncLogic"], `${"22".repeat(32)}#1`);
        assert.equal(
          daemon.ingestor.vaultReferenceScripts[sampleVaultId]?.["vaultMint"],
          `${"33".repeat(32)}#0`,
        );

        // Ready while Ogmios is connected
        const readyOk = await fetch(`http://127.0.0.1:${daemon.port}/v1/health/ready`);
        assert.equal(readyOk.status, 200);
        const readyOkBody = (await readyOk.json()) as { status: string; upstreamConnected?: boolean };
        assert.equal(readyOkBody.status, "ok");
        assert.equal(readyOkBody.upstreamConnected, true);

        // Close Ogmios -> /v1/health/ready MUST return 503 with upstreamConnected=false!
        await ogmiosServer.close();
        await waitForCondition(() => daemon.supervisor?.isConnected() === false);
        const readyDown = await fetch(`http://127.0.0.1:${daemon.port}/v1/health/ready`);
        assert.equal(readyDown.status, 503);
        const readyDownBody = (await readyDown.json()) as { status: string; upstreamConnected?: boolean };
        assert.equal(readyDownBody.status, "not_ready");
        assert.equal(readyDownBody.upstreamConnected, false);
      } finally {
        await daemon.shutdown();
        await ogmiosServer.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
