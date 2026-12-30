import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  bytesToHex,
  encodePlutusDataHex,
  utf8ToBytes,
  type Address,
  type ConfigDatum,
  type Hash28,
  type ModuleSet,
} from "@cvs/core";
import { CvsClient, type VaultReadResponse } from "@cvs/client";
import { encodeConfigDatum } from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  createMockEd25519Keypair,
  slotToPosixMs,
} from "@cvs/tx";
import {
  KeeperRunner,
  buildWalletFromConfig,
  createKeeperLogger,
  createKeeperMetrics,
  createKeeperOpsServer,
  createLiveKeeperAdapter,
  formatKeeperUsage,
  parseKeeperCliArgs,
  parseKeeperCliConfig,
  redactKeeperConfig,
  redactUrlSecrets,
  resolveVaultKeeperConfigs,
  resolveVaultKeeperConfigsWithIndexer,
  runKeeperCli,
  runKeeperDaemon,
  withTimeout,
  type ExternalNavCalculator,
  type KeeperWalletConfig,
  type ValuationAttestor,
  type VaultKeeperConfig,
} from "@cvs/keeper";

const H_VID: Hash28 = "aa".repeat(28);
const H_FEE_VKH: Hash28 = "32".repeat(28);
const H_SETTLER_VKH: Hash28 = "44".repeat(28);
const SLOT_CFG = CARDANO_SLOT_CONFIGS.preview;
const NOW_MS = slotToPosixMs(50_000_000n, SLOT_CFG);

const MODS: ModuleSet = {
  stateGuard: "21".repeat(28),
  requestGuard: "22".repeat(28),
  claimScript: "23".repeat(28),
  configGuard: "24".repeat(28),
  metadataGuard: "25".repeat(28),
  lifecycleLogic: "26".repeat(28),
  adminLogic: "27".repeat(28),
  syncLogic: null,
  batchLogic: "29".repeat(28),
  managedLogic: null,
  epochLogic: null,
};

function makeSampleConfigDatum(vaultId: Hash28 = H_VID): ConfigDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    factoryPolicy: null,
    seed: { transactionId: "01".repeat(32), outputIndex: 0 },
    configVersion: 1n,
    terms: {
      networkDomain: "99".repeat(32),
      underlying: { kind: "Ada" },
      underlyingCip113: null,
      shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
      accountingProfile: { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1_000n,
      virtualAssets: 1n,
      maxBacking: null,
      fees: {
        entryBps: 0n,
        exitBps: 0n,
        managementBps: 0n,
        performanceBps: 0n,
        feeRecipient: {
          paymentCredential: { type: "VerificationKey", hash: H_FEE_VKH },
          stakeCredential: null,
        },
      },
      settlers: { kind: "AllowlistedSettlers", allowed: [{ kind: "Key", vkh: H_SETTLER_VKH }] },
      executionModes: MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
      maxBatch: 8,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: 1_000_000n,
      descriptorHash: null,
    },
    modules: MODS,
    governance: {
      admin: { kind: "Key", vkh: H_SETTLER_VKH },
      pauseAuthority: { kind: "Key", vkh: H_SETTLER_VKH },
      manager: { kind: "Key", vkh: H_SETTLER_VKH },
      metadataAuthority: { kind: "Key", vkh: H_SETTLER_VKH },
      timelockDelayMs: 60_000n,
      maxPauseDurationMs: 300_000n,
      minReserveTopupLovelace: 1_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };
}

function makeIdleMockClient(opts: { readonly delayMs?: number; onCall?: () => void } = {}): CvsClient {
  const fetchFn: typeof fetch = async (input) => {
    opts.onCall?.();
    if (opts.delayMs !== undefined && opts.delayMs > 0) {
      await new Promise((r) => setTimeout(r, opts.delayMs));
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/claims") || url.includes("/requests")) {
      return new Response(
        JSON.stringify({
          items: [],
          nextCursor: null,
          tip: { slot: 50_000_000, blockHash: "bb".repeat(32) },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const readResp: VaultReadResponse = {
      vaultId: H_VID,
      basis: {
        slot: 50_000_000,
        blockHash: "bb".repeat(32),
        stateRef: `${"cc".repeat(32)}#0`,
        sequence: "1",
        configVersion: 1,
        strategyNonce: "0",
      },
      config: {
        vaultId: H_VID,
        configRef: `${"cd".repeat(32)}#0`,
        configVersion: 1,
        executionModes: MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
        maxBatch: 8,
        maxRequestTtlMs: "3600000",
        maxTxValidityMs: "300000",
        minPartialRemainder: "1000000",
        virtualAssets: "1",
        virtualShares: "1000",
        maxBacking: null,
        underlying: { kind: "Ada" },
        shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
        accountingProfile: { kind: "DirectCustody" },
        fees: {
          entryBps: "0",
          exitBps: "0",
          managementBps: "0",
          performanceBps: "0",
          feeRecipient: H_FEE_VKH,
        },
        settlers: { kind: "AllowlistedSettlers", allowed: [{ kind: "Key", vkh: H_SETTLER_VKH }] },
      },
      state: {
        stateRef: `${"cc".repeat(32)}#0`,
        sequence: "1",
        configVersion: 1,
        health: { kind: "Healthy" },
        pause: { flags: 0, expiresAt: "0" },
        totalShares: "0",
        feeState: {
          owedFees: "0",
          feeMgmtRem: "0",
          lastFeeTimestamp: NOW_MS.toString(),
          hwmNum: "1",
          hwmDen: "1",
        },
        managed: null,
        epoch: null,
        stateLovelace: "2000000",
        stateUnderlying: "0",
      },
      requests: [],
      claims: [],
    } as unknown as VaultReadResponse;
    return new Response(JSON.stringify(readResp), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return new CvsClient({ baseUrl: "http://127.0.0.1:9999", fetchFn });
}

describe("cvs-keeper Daemon CLI, Ops Server, Metrics & Graceful Drain", () => {
  it("1. parseKeeperCliConfig parses --env-file without mutating process.env and enforces strict validation", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cvs-keeper-o3-"));
    try {
      const cfgDatum = makeSampleConfigDatum(H_VID);
      const cfgCbor = encodePlutusDataHex(encodeConfigDatum(cfgDatum));
      const vaultsFile = join(tmpDir, "vaults.json");
      writeFileSync(
        vaultsFile,
        JSON.stringify({
          vaults: [
            {
              vaultId: H_VID.toUpperCase(),
              configCbor: cfgCbor,
              feeCollector: { enabled: true, mode: "ClaimUnderlying", minFeeCollectAmount: "500" },
              epochKeeper: { enabled: false, minRequestsToSeal: 2 },
              navPublisher: {
                enabled: true,
                auth: { bearerToken: "super-secret-bearer", hmacSecret: "super-secret-hmac" },
              },
            },
          ],
        }),
        "utf8",
      );

      const envFile = join(tmpDir, "keeper.env");
      writeFileSync(
        envFile,
        [
          "INDEXER_URL=http://127.0.0.1:8787",
          "CVS_NETWORK=preprod",
          "KUPO_URL=http://127.0.0.1:1442",
          "OGMIOS_URL=ws://127.0.0.1:1337",
          `KEEPER_PRIVATE_KEY_HEX=${"12".repeat(32)}`,
          `KEEPER_VAULTS_CONFIG=${vaultsFile}`,
          "POLL_INTERVAL_MS=2500",
          "MAX_BACKOFF_MS=20000",
          "CLAIMS_ONLY=true",
          "METRICS_PORT=0",
          "LOG_LEVEL=debug",
        ].join("\n"),
        "utf8",
      );

      const envSnapshot = { ...process.env };
      const { args, config } = parseKeeperCliConfig(
        ["--env-file", envFile, "--once"],
        { INDEXER_URL: "http://ambient.example.com" },
      );

      // process.env must remain untouched
      assert.deepEqual({ ...process.env }, envSnapshot);
      assert.equal(args.once, true);
      assert.equal(args.help, false);
      assert.equal(config.indexerUrl, "http://127.0.0.1:8787");
      assert.equal(config.network, "preprod");
      assert.equal(config.networkId, 0);
      assert.equal(config.pollIntervalMs, 2_500);
      assert.equal(config.maxBackoffMs, 20_000);
      assert.equal(config.claimsOnly, true);
      assert.equal(config.metricsPort, 0);
      assert.equal(config.logLevel, "debug");
      assert.equal(config.vaults.length, 1);
      assert.equal(config.vaults[0]!.vaultId, H_VID);

      // resolveVaultKeeperConfigs fails closed when navPublisher is enabled without bindings,
      // and decodes ConfigDatum CBOR + wires navPublisher cleanly when bindings are supplied.
      assert.throws(
        () => resolveVaultKeeperConfigs(config.vaults),
        /navPublisherBindings/i,
      );
      const dummyCalc: ExternalNavCalculator = async () => null;
      const dummyAttestor: ValuationAttestor = async () => "aa".repeat(64);
      const resolved = resolveVaultKeeperConfigs(config.vaults, {
        expectedNetworkId: config.networkId,
        navPublisherBindings: {
          [H_VID]: { calculator: dummyCalc, attestor: dummyAttestor },
        },
      });
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0]!.config.vaultId, H_VID);
      assert.equal(resolved[0]!.feeCollector?.minFeeCollectAmount, 500n);
      assert.ok(resolved[0]!.navPublisher !== undefined);
      assert.equal(resolved[0]!.navPublisher.auth.bearerToken, "super-secret-bearer");
      assert.equal(resolved[0]!.navPublisher.auth.hmacSecret, "super-secret-hmac");

      // redactKeeperConfig strips every secret
      const redactedJson = JSON.stringify(redactKeeperConfig(config));
      assert.equal(redactedJson.includes("12".repeat(32)), false);
      assert.equal(redactedJson.includes("super-secret-bearer"), false);
      assert.equal(redactedJson.includes("super-secret-hmac"), false);
      assert.equal(redactedJson.includes("[REDACTED]"), true);

      // --help parsing
      const helpArgs = parseKeeperCliArgs(["-h"]);
      assert.equal(helpArgs.help, true);

      // Mutual-exclusion: seed phrase + private key hex
      assert.throws(
        () =>
          parseKeeperCliConfig([], {
            INDEXER_URL: "http://127.0.0.1:8787",
            BLOCKFROST_PROJECT_ID: "preview123",
            KEEPER_SEED_PHRASE: "abandon abandon abandon",
            KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
          }),
        /mutually exclusive/i,
      );

      // Partial Kupmios config (KUPO_URL without OGMIOS_URL)
      assert.throws(
        () =>
          parseKeeperCliConfig([], {
            INDEXER_URL: "http://127.0.0.1:8787",
            KUPO_URL: "http://127.0.0.1:1442",
            KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
          }),
        /KUPO_URL and OGMIOS_URL/i,
      );

      // Missing provider credentials in live mode
      assert.throws(
        () =>
          parseKeeperCliConfig([], {
            INDEXER_URL: "http://127.0.0.1:8787",
            KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
          }),
        /KUPO_URL \+ OGMIOS_URL|BLOCKFROST_PROJECT_ID/,
      );

      // Invalid private key length
      assert.throws(
        () =>
          parseKeeperCliConfig([], {
            INDEXER_URL: "http://127.0.0.1:8787",
            BLOCKFROST_PROJECT_ID: "preview123",
            KEEPER_PRIVATE_KEY_HEX: "deadbeef",
          }),
        /64 hex chars/,
      );

      // MAX_BACKOFF_MS < POLL_INTERVAL_MS
      assert.throws(
        () =>
          parseKeeperCliConfig([], {
            INDEXER_URL: "http://127.0.0.1:8787",
            BLOCKFROST_PROJECT_ID: "preview123",
            KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
            POLL_INTERVAL_MS: "10000",
            MAX_BACKOFF_MS: "5000",
          }),
        /MAX_BACKOFF_MS/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("1b. CLI main handles --help (exit 0) and invalid config (exit 2)", async () => {
    const outLines: string[] = [];
    const errLines: string[] = [];
    const helpCode = await runKeeperCli(["--help"], {}, {
      stdout: (s) => outLines.push(s),
      stderr: (s) => errLines.push(s),
    });
    assert.equal(helpCode, 0);
    assert.match(outLines.join("\n"), /cvs-keeper/);
    assert.equal(errLines.length, 0);

    const badCode = await runKeeperCli([], {}, {
      stdout: (s) => outLines.push(s),
      stderr: (s) => errLines.push(s),
    });
    assert.equal(badCode, 2);
    assert.match(errLines.join("\n"), /Configuration error/);
  });

  it("2. pino logger automatically redacts all secret fields in serialized JSON output", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createKeeperLogger({ level: "info", destination: stream });

    const secrets = {
      seedPhrase: "test twelve word secret seed phrase never leak",
      privateKeyHex: "ab".repeat(32),
      blockfrostProjectId: "mainnet_secret_bf_token_999",
      bearerToken: "bearer_secret_token_xyz",
      hmacSecret: "hmac_secret_key_abc",
    };

    logger.info(
      {
        ...secrets,
        nested: { ...secrets },
        req: {
          headers: {
            authorization: "Bearer header_secret_bearer",
            "x-cvs-signature": "sha256=header_secret_sig",
          },
        },
        safeField: "visible-ok",
      },
      "secret_redaction_check",
    );

    const serialized = chunks.join("");
    assert.ok(serialized.length > 0);
    for (const val of [
      secrets.seedPhrase,
      secrets.privateKeyHex,
      secrets.blockfrostProjectId,
      secrets.bearerToken,
      secrets.hmacSecret,
      "header_secret_bearer",
      "header_secret_sig",
    ]) {
      assert.equal(serialized.includes(val), false, `Secret leaked into pino output: ${val}`);
    }
    const parsed = JSON.parse(serialized.trim()) as Record<string, unknown>;
    assert.equal(parsed["seedPhrase"], "[REDACTED]");
    assert.equal(parsed["privateKeyHex"], "[REDACTED]");
    assert.equal(parsed["bearerToken"], "[REDACTED]");
    assert.equal(parsed["hmacSecret"], "[REDACTED]");
    assert.equal(parsed["safeField"], "visible-ok");
  });

  it("3. KeeperTelemetryEvent -> prom-client /metrics exposition covers all required metrics", async () => {
    const metrics = createKeeperMetrics();
    const logChunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createKeeperLogger({ level: "debug", destination: stream });
    const hook = metrics.createTelemetryHook(logger);

    hook({
      type: "batch_settled",
      vaultId: H_VID,
      txHash: "11".repeat(32),
      itemCount: 3,
      settlerFeeLovelace: 1_500_000n,
      timestampMs: NOW_MS,
    });
    hook({
      type: "claims_delivered",
      vaultIds: [H_VID],
      claimScriptHash: "23".repeat(28),
      txHash: "22".repeat(32),
      itemCount: 2,
      timestampMs: NOW_MS,
    });
    hook({
      type: "nav_published",
      vaultId: H_VID,
      mode: "STRATEGY_NONCE",
      basisKey: "1",
      snapshotId: 7,
      deduplicated: false,
      grossAssets: 100_000_000n,
      totalLiabilities: 0n,
      netEquity: 100_000_000n,
      timestampMs: NOW_MS,
    });
    hook({
      type: "worker_error",
      worker: "settler",
      vaultId: H_VID,
      error: "boom",
      timestampMs: NOW_MS,
    });
    hook({
      type: "basis_conflict_retry",
      vaultId: H_VID,
      attempt: 1,
      maxRetries: 3,
      expectedBasis: { sequence: "1" },
      currentBasis: {
        slot: 1,
        blockHash: "aa".repeat(32),
        stateRef: `${"cc".repeat(32)}#0`,
        sequence: "2",
        configVersion: 1,
        strategyNonce: "0",
      },
      timestampMs: NOW_MS,
    });
    hook({
      type: "circuit_breaker_open",
      vaultId: H_VID,
      consecutiveFailures: 5,
      cooldownMs: 30_000,
      cooldownUntilMs: NOW_MS + 30_000n,
      timestampMs: NOW_MS,
    });

    metrics.recordTick(
      {
        timestampMs: NOW_MS,
        circuitBreakerOpen: false,
        navPublished: 1,
        epochActions: 0,
        feesCollected: 0,
        navPublications: [],
        epochResults: [],
        settled: [],
        claims: [],
        recoveries: [],
        feeCollections: [],
        consecutiveFailures: 0,
      },
      0.125,
    );

    const textOpen = await metrics.registry.metrics();
    assert.match(textOpen, /cvs_keeper_ticks_total\{outcome="ok"\} 1/);
    assert.match(textOpen, /cvs_keeper_tick_duration_seconds_count 1/);
    assert.match(
      textOpen,
      new RegExp(`cvs_keeper_txs_submitted_total\\{worker="settler",vault_id="${H_VID}"\\} 1`),
    );
    assert.match(
      textOpen,
      new RegExp(`cvs_keeper_txs_submitted_total\\{worker="claims",vault_id="${H_VID}"\\} 1`),
    );
    assert.match(
      textOpen,
      new RegExp(
        `cvs_keeper_nav_publications_total\\{vault_id="${H_VID}",mode="STRATEGY_NONCE",deduplicated="false"\\} 1`,
      ),
    );
    assert.match(
      textOpen,
      new RegExp(`cvs_keeper_errors_total\\{worker="settler",vault_id="${H_VID}"\\} 1`),
    );
    assert.match(textOpen, new RegExp(`cvs_keeper_basis_conflicts_total\\{vault_id="${H_VID}"\\} 1`));
    assert.match(textOpen, new RegExp(`cvs_keeper_circuit_breaker_open\\{vault_id="${H_VID}"\\} 1`));
    assert.match(
      textOpen,
      new RegExp(`cvs_keeper_consecutive_failures\\{vault_id="${H_VID}"\\} 5`),
    );

    // Transition circuit breaker back to closed
    metrics.setVaultCircuitState(H_VID, false, 0);
    const textClosed = await metrics.registry.metrics();
    assert.match(textClosed, new RegExp(`cvs_keeper_circuit_breaker_open\\{vault_id="${H_VID}"\\} 0`));
    assert.match(
      textClosed,
      new RegExp(`cvs_keeper_consecutive_failures\\{vault_id="${H_VID}"\\} 0`),
    );
    assert.ok(logChunks.join("").includes("nav_published"));
  });

  it("4. Ops HTTP server serves /health/live, /health/ready (200 -> 503 on shutdown), and /metrics on port 0", async () => {
    const metrics = createKeeperMetrics();
    metrics.ticksTotal.inc({ outcome: "ok" });
    const ops = createKeeperOpsServer({ metrics });
    const bound = await ops.start("127.0.0.1", 0);
    try {
      assert.ok(bound.port > 0);

      const liveRes = await fetch(`${bound.url}/health/live`);
      assert.equal(liveRes.status, 200);
      assert.deepEqual(await liveRes.json(), { status: "ok", service: "cvs-keeper" });

      const readyRes = await fetch(`${bound.url}/health/ready`);
      assert.equal(readyRes.status, 200);
      assert.deepEqual(await readyRes.json(), { status: "ok", service: "cvs-keeper" });

      const metricsRes = await fetch(`${bound.url}/metrics`);
      assert.equal(metricsRes.status, 200);
      assert.match(metricsRes.headers.get("content-type") ?? "", /text\/plain; version=0\.0\.4/);
      const body = await metricsRes.text();
      assert.match(body, /cvs_keeper_ticks_total\{outcome="ok"\} 1/);

      // Mark shutting down -> /health/ready transitions to 503 while /health/live remains 200
      ops.setShuttingDown("shutting_down");
      const shuttingReady = await fetch(`${bound.url}/health/ready`);
      assert.equal(shuttingReady.status, 503);
      const shuttingJson = (await shuttingReady.json()) as { status: string; reason: string };
      assert.equal(shuttingJson.status, "not_ready");
      assert.equal(shuttingJson.reason, "shutting_down");

      const stillLive = await fetch(`${bound.url}/health/live`);
      assert.equal(stillLive.status, 200);
    } finally {
      await ops.close();
    }
  });

  it("5. runKeeperDaemon(--once + SIGTERM daemon mode) and KeeperRunner.stopAndDrain() wait cleanly for slow in-flight tick", async () => {
    const kp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: kp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const adapter = new InMemoryMockTxAdapter({ networkId: 0, slotConfig: SLOT_CFG });
    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: makeSampleConfigDatum(H_VID),
      nowMs: () => NOW_MS,
    };

    // Part A: runKeeperDaemon({ once: true }) executes a real tick & cleans up
    let clientCalls = 0;
    let cleanupCalled = 0;
    const { config } = parseKeeperCliConfig(
      [],
      {
        INDEXER_URL: "http://127.0.0.1:9999",
        LOG_LEVEL: "silent",
      },
      { requireLiveCredentials: false },
    );

    const onceRes = await runKeeperDaemon({
      config,
      once: true,
      client: makeIdleMockClient({ onCall: () => { clientCalls += 1; } }),
      adapter,
      wallet,
      vaults: [vaultCfg],
      nowMs: () => NOW_MS,
      cleanupLive: async () => {
        cleanupCalled += 1;
      },
    });
    assert.equal(onceRes.exitCode, 0);
    assert.ok(onceRes.tick !== undefined);
    assert.ok(clientCalls >= 1);
    assert.equal(cleanupCalled, 1);
    const onceMetrics = await onceRes.metrics.registry.metrics();
    assert.match(onceMetrics, /cvs_keeper_ticks_total\{outcome="ok"\} 1/);

    // Part B: KeeperRunner.stopAndDrain() awaits slow in-flight tick before resolving (and is idempotent)
    let tickFinished = false;
    let notifyTickStarted!: () => void;
    const tickStarted = new Promise<void>((r) => {
      notifyTickStarted = r;
    });
    let releaseTick!: () => void;
    const tickGate = new Promise<void>((r) => {
      releaseTick = r;
    });
    const gatedClient = new CvsClient({
      baseUrl: "http://127.0.0.1:9999",
      fetchFn: async () => {
        notifyTickStarted();
        await tickGate;
        return new Response(
          JSON.stringify({
            items: [],
            nextCursor: null,
            tip: { slot: 50_000_000, blockHash: "bb".repeat(32) },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const runner = new KeeperRunner({
      client: gatedClient,
      adapter,
      wallet,
      vaults: [vaultCfg],
      pollIntervalMs: 5_000,
      enableSettler: false,
      enableClaims: true,
      enableRecovery: false,
      nowMs: () => NOW_MS,
      onTick: () => {
        tickFinished = true;
      },
    });

    // Idempotent when idle
    await runner.stopAndDrain();
    assert.equal(runner.isRunning, false);

    runner.start();
    try {
      await tickStarted;
      assert.equal(tickFinished, false, "Slow tick should still be in flight before stopAndDrain()");

      // Call stopAndDrain() twice concurrently — both must wait for the in-flight tick to finish cleanly
      const drainPromise = Promise.all([runner.stopAndDrain(), runner.stopAndDrain()]);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(tickFinished, false, "stopAndDrain() must not resolve before in-flight tick completes");
      releaseTick();
      await drainPromise;
      assert.equal(tickFinished, true, "stopAndDrain() must await completion of in-flight tick");
      assert.equal(runner.isRunning, false);
    } finally {
      releaseTick();
      await runner.stopAndDrain();
    }

    // Part C: Continuous daemon mode with ops HTTP server on port 0 + SIGTERM graceful shutdown
    const signalBus = new EventEmitter();
    let daemonCleanupCount = 0;
    const { config: daemonCfg } = parseKeeperCliConfig(
      [],
      {
        INDEXER_URL: "http://127.0.0.1:9999",
        METRICS_PORT: "0",
        POLL_INTERVAL_MS: "50",
        SHUTDOWN_TIMEOUT_MS: "5000",
        LOG_LEVEL: "silent",
      },
      { requireLiveCredentials: false },
    );

    let readyDuringRun = 0;
    const daemonRes = await runKeeperDaemon({
      config: daemonCfg,
      client: makeIdleMockClient({ delayMs: 10 }),
      adapter,
      wallet,
      vaults: [vaultCfg],
      nowMs: () => NOW_MS,
      signalTarget: signalBus,
      cleanupLive: async () => {
        daemonCleanupCount += 1;
      },
      onReady: async (handle) => {
        assert.ok(handle.opsUrl !== undefined);
        const r = await fetch(`${handle.opsUrl}/health/ready`);
        readyDuringRun = r.status;
        // Wait briefly for at least one tick, then trigger SIGTERM
        await new Promise((res) => setTimeout(res, 35));
        signalBus.emit("SIGTERM");
      },
    });

    assert.equal(readyDuringRun, 200);
    assert.equal(daemonRes.exitCode, 0);
    assert.equal(daemonCleanupCount, 1);
  });

  it("6. [C-1] buildWalletFromConfig derives real HotWallet with KEEPER_SEED_PHRASE + addressIndex=1, checks provider network, and enforces addressIndex <= 0x7fffffff", async () => {
    const testMnemonic =
      "test walk nut penalty hip pave soap entry language right filter choice";
    const { config: cfg0 } = parseKeeperCliConfig(
      [],
      {
        INDEXER_URL: "http://127.0.0.1:8787",
        CVS_NETWORK: "preview",
        BLOCKFROST_PROJECT_ID: "preview_test_proj",
        KEEPER_SEED_PHRASE: testMnemonic,
        KEEPER_ADDRESS_INDEX: "0",
      },
    );
    const { config: cfg1 } = parseKeeperCliConfig(
      [],
      {
        INDEXER_URL: "http://127.0.0.1:8787",
        CVS_NETWORK: "preview",
        BLOCKFROST_PROJECT_ID: "preview_test_proj",
        KEEPER_SEED_PHRASE: testMnemonic,
        KEEPER_ADDRESS_INDEX: "1",
      },
    );

    const mockPreviewProvider = { network: 0 } as unknown as Parameters<
      typeof buildWalletFromConfig
    >[1];
    const mockMainnetProvider = { network: 1 } as unknown as Parameters<
      typeof buildWalletFromConfig
    >[1];

    // Deriving index 1 FIRST (before index 0) verifies Core.initCrypto() is awaited directly
    const derived1 = await buildWalletFromConfig(cfg1, mockPreviewProvider);
    const derived0 = await buildWalletFromConfig(cfg0, mockPreviewProvider);
    assert.ok(derived1.addressBytesHex.length > 0);
    assert.ok(derived0.addressBytesHex.length > 0);
    assert.notEqual(
      derived1.addressBytesHex,
      derived0.addressBytesHex,
      "addressIndex=1 must derive a distinct address from addressIndex=0",
    );

    // Provider network mismatch must fail closed on addressIndex > 0
    await assert.rejects(
      () => buildWalletFromConfig(cfg1, mockMainnetProvider),
      /networkId/i,
    );

    // Hardened range (>= 0x8000_0000) must be rejected by Zod config schema
    assert.throws(
      () =>
        parseKeeperCliConfig([], {
          INDEXER_URL: "http://127.0.0.1:8787",
          BLOCKFROST_PROJECT_ID: "preview_test_proj",
          KEEPER_SEED_PHRASE: testMnemonic,
          KEEPER_ADDRESS_INDEX: String(0x8000_0000),
        }),
      /2147483647|<=|less than or equal/i,
    );
  });

  it("7. [H-1][H-2] deep pino redaction covers nested vault navPublisher auth & blockfrostProjectId; URL userinfo/query & Ogmios stdout are redacted", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createKeeperLogger({ level: "info", destination: stream });

    const deepSecrets = [
      "deep_vault_bearer_1",
      "deep_vault_hmac_1",
      "deep_bf_project_id_2",
      "deep_custom_auth_3",
      "deep_custom_sig_4",
      "four_level_bearer_5",
      "four_level_hmac_6",
    ] as const;

    logger.info(
      {
        config: {
          vaults: [
            {
              vaultId: H_VID,
              navPublisher: {
                auth: {
                  bearerToken: deepSecrets[0],
                  hmacSecret: deepSecrets[1],
                },
              },
            },
          ],
        },
        outer: {
          inner: {
            blockfrostProjectId: deepSecrets[2],
          },
        },
        upstream: {
          headers: {
            authorization: `Bearer ${deepSecrets[3]}`,
            "x-cvs-signature": deepSecrets[4],
          },
        },
        a: { b: { c: { d: { bearerToken: deepSecrets[5], hmacSecret: deepSecrets[6] } } } },
        ogmiosUrl: "wss://pino_og_u:pino_og_p@ogmios.example.com:1337/ws?token=pino_og_tok",
        url: "http://127.0.0.1:9090",
      },
      "deep_redaction_check",
    );

    const serialized = chunks.join("");
    for (const secret of [...deepSecrets, "pino_og_u", "pino_og_p", "pino_og_tok"]) {
      assert.equal(serialized.includes(secret), false, `Deep secret leaked into pino log: ${secret}`);
    }
    const parsedLog = JSON.parse(serialized.trim()) as Record<string, unknown>;
    assert.match(String(parsedLog["ogmiosUrl"]), /REDACTED/);
    assert.equal(parsedLog["url"], "http://127.0.0.1:9090");

    // [H-2] redactKeeperConfig redacts userinfo and query strings on all 4 URL fields
    const { config } = parseKeeperCliConfig(
      [],
      {
        INDEXER_URL: "https://idx_user:idx_pass@indexer.example.com/v1?apiKey=idx_secret",
        KUPO_URL: "https://kupo_user:kupo_pass@kupo.example.com:1442?token=kupo_secret",
        OGMIOS_URL: "wss://og_user:og_pass@ogmios.example.com:1337/ws?key=og_secret",
        BLOCKFROST_URL: "https://bf_user:bf_pass@bf.example.com/api/v0?project=bf_secret",
        BLOCKFROST_PROJECT_ID: "bf_proj_secret",
        KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
      },
    );
    const redacted = redactKeeperConfig(config);
    const redactedText = JSON.stringify(redacted);
    for (const leaked of [
      "idx_user",
      "idx_pass",
      "idx_secret",
      "kupo_user",
      "kupo_pass",
      "kupo_secret",
      "og_user",
      "og_pass",
      "og_secret",
      "bf_user",
      "bf_pass",
      "bf_secret",
      "bf_proj_secret",
    ]) {
      assert.equal(redactedText.includes(leaked), false, `URL secret leaked: ${leaked}`);
    }
    assert.match(String(redacted["indexerUrl"]), /REDACTED/);
    assert.match(String(redacted["ogmiosUrl"]), /\?REDACTED/);
    // Malformed URL fallback redaction
    const malformed = redactUrlSecrets("not a valid url //u:p@host/p?tok=abc123");
    assert.equal(malformed?.includes("u:p"), false);
    assert.equal(malformed?.includes("abc123"), false);

    // [H-2] Guard around Unwrapped.Ogmios.new suppresses @blaze-cardano/ogmios console.log("url", url)
    const loggedArgs: unknown[][] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => {
      loggedArgs.push(args);
    };
    console.error = () => {};
    try {
      const { config: badOgmiosCfg } = parseKeeperCliConfig([], {
        INDEXER_URL: "http://127.0.0.1:8787",
        KUPO_URL: "http://127.0.0.1:1442",
        OGMIOS_URL: "ws://og_secret_user:og_secret_pass@127.0.0.1:1?token=og_qs_secret",
        KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
      });
      await assert.rejects(() => createLiveKeeperAdapter(badOgmiosCfg));
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    const stdoutCombined = JSON.stringify(loggedArgs);
    assert.equal(stdoutCombined.includes("og_secret_pass"), false);
    assert.equal(stdoutCombined.includes("og_qs_secret"), false);
  });

  it("8. [H-3][M-3][M-7][L-1] navPublisher wiring & fail-closed, strict manifestPath validation, secret-safe JSON errors, and custom Blockfrost URL check", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cvs-keeper-h3-m3-"));
    try {
      const cfgDatum = makeSampleConfigDatum(H_VID);
      const cfgCbor = encodePlutusDataHex(encodeConfigDatum(cfgDatum));
      const dummyCalc: ExternalNavCalculator = async () => null;
      const dummyAttestor: ValuationAttestor = async () => "bb".repeat(64);

      // [H-3] Missing auth fails closed even when bindings are provided
      assert.throws(
        () =>
          resolveVaultKeeperConfigs(
            [
              {
                vaultId: H_VID,
                configCbor: cfgCbor,
                navPublisher: { enabled: true },
              },
            ],
            { navPublisherBindings: { [H_VID]: { calculator: dummyCalc, attestor: dummyAttestor } } },
          ),
        /auth/i,
      );

      // [H-3] Full navPublisher wiring when enabled + binding + auth provided
      const wired = resolveVaultKeeperConfigs(
        [
          {
            vaultId: H_VID,
            configCbor: cfgCbor,
            navPublisher: {
              enabled: true,
              refreshThresholdRatio: 0.8,
              ttlMs: 120_000n,
              provenance: "pull_oracle",
              auth: { hmacSecret: "hmac-k", keyId: "kid-1", canonicalPath: "/v1/internal/nav-snapshots" },
            },
          },
        ],
        { navPublisherBindings: { [H_VID.toUpperCase()]: { calculator: dummyCalc, attestor: dummyAttestor } } },
      );
      assert.equal(wired[0]!.navPublisher?.calculator, dummyCalc);
      assert.equal(wired[0]!.navPublisher?.attestor, dummyAttestor);
      assert.equal(wired[0]!.navPublisher?.refreshThresholdRatio, 0.8);
      assert.equal(wired[0]!.navPublisher?.ttlMs, 120_000n);
      assert.equal(wired[0]!.navPublisher?.auth.keyId, "kid-1");

      // [H-3] runKeeperDaemon fails closed when ENABLE_NAV_PUBLISHER=true with zero navPublisher vaults
      const { config: navEnabledNoVaultsCfg } = parseKeeperCliConfig(
        [],
        {
          INDEXER_URL: "http://127.0.0.1:9999",
          ENABLE_NAV_PUBLISHER: "true",
          LOG_LEVEL: "silent",
        },
        { requireLiveCredentials: false },
      );
      const kp = await createMockEd25519Keypair();
      const keeperAddr: Address = {
        paymentCredential: { type: "VerificationKey", hash: kp.vkh },
        stakeCredential: null,
      };
      const wallet: KeeperWalletConfig = {
        signerAddress: keeperAddr,
        settlerRewardAddress: keeperAddr,
        userCredentials: [keeperAddr.paymentCredential],
        auth: { kind: "Key", vkh: kp.vkh },
        networkId: 0,
        slotConfig: SLOT_CFG,
      };
      const adapter = new InMemoryMockTxAdapter({ networkId: 0, slotConfig: SLOT_CFG });
      await assert.rejects(
        () =>
          runKeeperDaemon({
            config: navEnabledNoVaultsCfg,
            once: true,
            client: makeIdleMockClient(),
            adapter,
            wallet,
          }),
        /ENABLE_NAV_PUBLISHER/,
      );

      // [M-3] Valid manifestPath loads configCbor and globalRefScripts and checks networkId
      const validManifest = join(tmpDir, "valid-manifest.json");
      writeFileSync(
        validManifest,
        JSON.stringify({
          schemaVersion: "1.0",
          network: "preview",
          networkId: 0,
          vaults: [{ vaultId: H_VID, configCbor: cfgCbor }],
          globalRefScripts: {
            stateGuard: { txHash: "aa".repeat(32), outputIndex: 0 },
            batchLogic: { txHash: "bb".repeat(32), outputIndex: 2, scriptHash: "cc".repeat(28) },
          },
        }),
        "utf8",
      );
      const fromManifest = resolveVaultKeeperConfigs(
        [{ vaultId: H_VID, manifestPath: validManifest }],
        { expectedNetworkId: 0 },
      );
      assert.equal(fromManifest[0]!.config.vaultId, H_VID);
      assert.equal(fromManifest[0]!.globalRefs?.stateGuard?.transactionId, "aa".repeat(32));
      assert.equal(fromManifest[0]!.globalRefs?.batchLogic?.outputIndex, 2);

      // [M-3] Network mismatch rejected
      assert.throws(
        () =>
          resolveVaultKeeperConfigs([{ vaultId: H_VID, manifestPath: validManifest }], {
            expectedNetworkId: 1,
          }),
        /networkId/i,
      );

      // [M-3] Unknown globalRefScripts key rejected
      const unknownKeyManifest = join(tmpDir, "bad-key-manifest.json");
      writeFileSync(
        unknownKeyManifest,
        JSON.stringify({
          networkId: 0,
          vaults: [{ vaultId: H_VID, configCbor: cfgCbor }],
          globalRefScripts: { unknownRefKey: { txHash: "aa".repeat(32), outputIndex: 0 } },
        }),
        "utf8",
      );
      assert.throws(() =>
        resolveVaultKeeperConfigs([{ vaultId: H_VID, manifestPath: unknownKeyManifest }]),
      );

      // [M-3] Malformed txHash or configCbor rejected
      const badHexManifest = join(tmpDir, "bad-hex-manifest.json");
      writeFileSync(
        badHexManifest,
        JSON.stringify({
          networkId: 0,
          vaults: [{ vaultId: H_VID, configCbor: "not_hex!" }],
        }),
        "utf8",
      );
      assert.throws(() =>
        resolveVaultKeeperConfigs([{ vaultId: H_VID, manifestPath: badHexManifest }]),
      );

      // [M-7] Malformed KEEPER_VAULTS_JSON must NOT leak secrets from raw JSON text
      const leakedToken = "super_secret_json_bearer_9999";
      assert.throws(
        () =>
          parseKeeperCliConfig(
            [],
            {
              INDEXER_URL: "http://127.0.0.1:8787",
              KEEPER_VAULTS_JSON: `{"vaults":[{"navPublisher":{"auth":{"bearerToken":"${leakedToken}"}} broken`,
            },
            { requireLiveCredentials: false },
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Invalid JSON in KEEPER_VAULTS_JSON/);
          assert.equal(err.message.includes(leakedToken), false);
          return true;
        },
      );

      // [L-1] CVS_NETWORK=custom + BLOCKFROST_PROJECT_ID requires BLOCKFROST_URL
      assert.throws(
        () =>
          parseKeeperCliConfig([], {
            INDEXER_URL: "http://127.0.0.1:8787",
            CVS_NETWORK: "custom",
            BLOCKFROST_PROJECT_ID: "custom_proj_1",
            KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
          }),
        /BLOCKFROST_URL/,
      );
      const customOk = parseKeeperCliConfig([], {
        INDEXER_URL: "http://127.0.0.1:8787",
        CVS_NETWORK: "custom",
        BLOCKFROST_PROJECT_ID: "custom_proj_1",
        BLOCKFROST_URL: "http://127.0.0.1:3000",
        KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
      });
      assert.equal(customOk.config.network, "custom");
      assert.equal(customOk.config.blockfrostUrl, "http://127.0.0.1:3000");
      assert.deepEqual(customOk.config.slotConfig, CARDANO_SLOT_CONFIGS.preview);

      const customSlotOk = parseKeeperCliConfig([], {
        INDEXER_URL: "http://127.0.0.1:8787",
        CVS_NETWORK: "custom",
        CVS_CUSTOM_SLOT_ZERO_MS: "1700000000000",
        CVS_CUSTOM_SLOT_LENGTH_MS: "500",
        CVS_CUSTOM_ZERO_SLOT: "10",
        BLOCKFROST_PROJECT_ID: "custom_proj_1",
        BLOCKFROST_URL: "http://127.0.0.1:3000",
        KEEPER_PRIVATE_KEY_HEX: "12".repeat(32),
      });
      assert.deepEqual(customSlotOk.config.slotConfig, {
        zeroTimeMs: 1_700_000_000_000n,
        slotLengthMs: 500n,
        zeroSlot: 10n,
      });

      // --version / -v and complete --help env var coverage
      const versionOut: string[] = [];
      assert.equal(await runKeeperCli(["--version"], {}, { stdout: (l) => versionOut.push(l) }), 0);
      assert.match(versionOut.join("\n").trim(), /^\d+\.\d+\.\d+/);

      const shortVersionOut: string[] = [];
      assert.equal(await runKeeperCli(["-v"], {}, { stdout: (l) => shortVersionOut.push(l) }), 0);
      assert.equal(shortVersionOut.join("\n").trim(), versionOut.join("\n").trim());

      const usage = formatKeeperUsage();
      for (const envVar of [
        "INDEXER_URL",
        "CVS_NETWORK",
        "CVS_CUSTOM_SLOT_ZERO_MS",
        "KUPO_URL",
        "OGMIOS_URL",
        "BLOCKFROST_PROJECT_ID",
        "BLOCKFROST_URL",
        "KEEPER_SEED_PHRASE",
        "KEEPER_PRIVATE_KEY_HEX",
        "KEEPER_ADDRESS_INDEX",
        "MANIFEST_PATH",
        "KEEPER_VAULTS_CONFIG",
        "KEEPER_VAULTS_JSON",
        "POLL_INTERVAL_MS",
        "MAX_BACKOFF_MS",
        "MAX_CONSECUTIVE_FAILURES",
        "COOLDOWN_MS",
        "PENDING_STATE_TTL_MS",
        "CLAIMS_ONLY",
        "ENABLE_SETTLER",
        "ENABLE_CLAIMS",
        "ENABLE_RECOVERY",
        "ENABLE_FEE_COLLECTOR",
        "ENABLE_EPOCH_KEEPER",
        "ENABLE_NAV_PUBLISHER",
        "HOST",
        "METRICS_PORT",
        "SHUTDOWN_TIMEOUT_MS",
        "LOG_LEVEL",
      ]) {
        assert.ok(usage.includes(envVar), `formatKeeperUsage() missing ${envVar}`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("9. [M-1][M-2][M-6][H-4] single-counted errorsTotal, global circuit breaker reset, no-store ops headers & initialReady:false, and leak-free startup failure cleanup", async () => {
    // [M-1] nav_error / epoch_error / fee_error + worker_error increment errorsTotal ONCE (not twice)
    const metrics = createKeeperMetrics();
    const hook = metrics.createTelemetryHook();
    hook({ type: "nav_error", vaultId: H_VID, error: "calc failed", timestampMs: NOW_MS });
    hook({
      type: "worker_error",
      worker: "nav-publisher",
      vaultId: H_VID,
      error: "calc failed",
      timestampMs: NOW_MS,
    });
    hook({ type: "epoch_error", vaultId: H_VID, error: "epoch failed", timestampMs: NOW_MS });
    hook({
      type: "worker_error",
      worker: "epoch",
      vaultId: H_VID,
      error: "epoch failed",
      timestampMs: NOW_MS,
    });
    hook({ type: "fee_error", vaultId: H_VID, error: "fee failed", timestampMs: NOW_MS });
    hook({
      type: "worker_error",
      worker: "fee-collector",
      vaultId: H_VID,
      error: "fee failed",
      timestampMs: NOW_MS,
    });
    const mText = await metrics.registry.metrics();
    assert.match(mText, new RegExp(`cvs_keeper_errors_total\\{worker="nav-publisher",vault_id="${H_VID}"\\} 1`));
    assert.match(mText, new RegExp(`cvs_keeper_errors_total\\{worker="epoch",vault_id="${H_VID}"\\} 1`));
    assert.match(mText, new RegExp(`cvs_keeper_errors_total\\{worker="fee-collector",vault_id="${H_VID}"\\} 1`));

    // [M-6] Ops server returns cache-control: no-store and respects initialReady: false
    const ops = createKeeperOpsServer({ metrics, initialReady: false });
    const bound = await ops.start("127.0.0.1", 0);
    try {
      const rNotReady = await fetch(`${bound.url}/health/ready`);
      assert.equal(rNotReady.status, 503);
      assert.equal(rNotReady.headers.get("cache-control"), "no-store");

      ops.setReady(true);
      const rReady = await fetch(`${bound.url}/health/ready`);
      assert.equal(rReady.status, 200);
      assert.equal(rReady.headers.get("cache-control"), "no-store");

      const rLive = await fetch(`${bound.url}/health/live`);
      assert.equal(rLive.status, 200);
      assert.equal(rLive.headers.get("cache-control"), "no-store");

      const rMetrics = await fetch(`${bound.url}/metrics`);
      assert.equal(rMetrics.status, 200);
      assert.equal(rMetrics.headers.get("cache-control"), "no-store");
    } finally {
      await ops.close();
    }

    // [M-2] Global circuit breaker gauge resets to 0 after recovery tick
    const kp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: kp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const adapter = new InMemoryMockTxAdapter({ networkId: 0, slotConfig: SLOT_CFG });
    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: makeSampleConfigDatum(H_VID),
      nowMs: () => NOW_MS,
    };

    const recoveryMetrics = createKeeperMetrics();
    // Simulate a previously opened global circuit breaker
    recoveryMetrics.setVaultCircuitState("global", true, 3);
    assert.match(
      await recoveryMetrics.registry.metrics(),
      /cvs_keeper_circuit_breaker_open\{vault_id="global"\} 1/,
    );
    const { config: onceCfg } = parseKeeperCliConfig(
      [],
      { INDEXER_URL: "http://127.0.0.1:9999", LOG_LEVEL: "silent" },
      { requireLiveCredentials: false },
    );
    await runKeeperDaemon({
      config: onceCfg,
      once: true,
      client: makeIdleMockClient(),
      adapter,
      wallet,
      vaults: [vaultCfg],
      metrics: recoveryMetrics,
      nowMs: () => NOW_MS,
    });
    const afterRecovery = await recoveryMetrics.registry.metrics();
    assert.match(afterRecovery, /cvs_keeper_circuit_breaker_open\{vault_id="global"\} 0/);
    assert.match(afterRecovery, /cvs_keeper_consecutive_failures\{vault_id="global"\} 0/);

    // [H-4][M-5][M-6] Startup error cleans up live adapter once, detaches signals, and closes opsServer
    let cleanupCalls = 0;
    const signalBus = new EventEmitter();
    const { config: failStartCfg } = parseKeeperCliConfig(
      [],
      {
        INDEXER_URL: "http://127.0.0.1:9999",
        METRICS_PORT: "0",
        LOG_LEVEL: "silent",
      },
      { requireLiveCredentials: false },
    );

    let capturedOpsUrl: string | undefined;
    await assert.rejects(
      () =>
        runKeeperDaemon({
          config: failStartCfg,
          client: makeIdleMockClient(),
          adapter,
          wallet,
          vaults: [vaultCfg],
          nowMs: () => NOW_MS,
          signalTarget: signalBus,
          cleanupLive: async () => {
            cleanupCalls += 1;
          },
          onReady: async (handle) => {
            capturedOpsUrl = handle.opsUrl;
            throw new Error("internal_secret_startup_failure_detail");
          },
        }),
      /internal_secret_startup_failure_detail/,
    );
    assert.equal(cleanupCalls, 1, "cleanupLive must run exactly once on startup error");
    assert.equal(signalBus.listenerCount("SIGINT"), 0, "SIGINT listener must be detached");
    assert.equal(signalBus.listenerCount("SIGTERM"), 0, "SIGTERM listener must be detached");
    assert.ok(capturedOpsUrl !== undefined);
    // Ops server must have been closed (connection refused)
    await assert.rejects(() => fetch(`${capturedOpsUrl}/health/live`));
  });

  it("10. Stage 1B.3 & 1B.4: manifest vaultMintRef, resolveVaultKeeperConfigsWithIndexer, withTimeout, config_reloaded warn log, and /health/ready 503 on tick_stalled", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cvs-keeper-1b-"));
    try {
      const cfgDatum = makeSampleConfigDatum(H_VID);
      const cfgCbor = encodePlutusDataHex(encodeConfigDatum(cfgDatum));
      const vaultMintTx = "ee".repeat(32);
      const overrideMintTx = "ff".repeat(32);

      // 1. manifest.vaults[i].vaultMintRef merges into globalRefs.vaultMint, overridable by entry.globalRefs.vaultMint
      const manifestWithVaultMint = join(tmpDir, "vault-mint-manifest.json");
      writeFileSync(
        manifestWithVaultMint,
        JSON.stringify({
          networkId: 0,
          globalRefScripts: {
            stateGuard: { txHash: "aa".repeat(32), outputIndex: 0 },
          },
          vaults: [
            {
              vaultId: H_VID,
              configCbor: cfgCbor,
              vaultMintRef: { txHash: vaultMintTx, outputIndex: 3, scriptHash: H_VID },
            },
          ],
        }),
        "utf8",
      );

      const resolvedFromManifest = resolveVaultKeeperConfigs(
        [{ vaultId: H_VID, manifestPath: manifestWithVaultMint }],
        { expectedNetworkId: 0 },
      );
      assert.equal(resolvedFromManifest[0]!.globalRefs?.vaultMint?.transactionId, vaultMintTx);
      assert.equal(resolvedFromManifest[0]!.globalRefs?.vaultMint?.outputIndex, 3);
      assert.equal(resolvedFromManifest[0]!.globalRefs?.stateGuard?.transactionId, "aa".repeat(32));

      const resolvedWithOverride = resolveVaultKeeperConfigs(
        [
          {
            vaultId: H_VID,
            manifestPath: manifestWithVaultMint,
            globalRefs: { vaultMint: `${overrideMintTx}#7` },
          },
        ],
        { expectedNetworkId: 0 },
      );
      assert.equal(resolvedWithOverride[0]!.globalRefs?.vaultMint?.transactionId, overrideMintTx);
      assert.equal(resolvedWithOverride[0]!.globalRefs?.vaultMint?.outputIndex, 7);

      // 2. resolveVaultKeeperConfigsWithIndexer auto-fetches missing configCbor from INDEXER_URL
      const manifestNoConfig = join(tmpDir, "no-config-manifest.json");
      writeFileSync(
        manifestNoConfig,
        JSON.stringify({
          networkId: 0,
          vaults: [{ vaultId: H_VID, vaultMintRef: { txHash: vaultMintTx, outputIndex: 1 } }],
        }),
        "utf8",
      );
      // Synchronous resolver still throws when configCbor is absent
      assert.throws(() =>
        resolveVaultKeeperConfigs([{ vaultId: H_VID, manifestPath: manifestNoConfig }]),
      );

      let readCalls = 0;
      const indexerClient = new CvsClient({
        baseUrl: "http://127.0.0.1:9999",
        fetchFn: async () => {
          readCalls += 1;
          return new Response(
            JSON.stringify({
              vaultId: H_VID,
              basis: {
                slot: 50_000_000,
                blockHash: "bb".repeat(32),
                stateRef: `${"cc".repeat(32)}#0`,
                sequence: "1",
                configVersion: 1,
                strategyNonce: "0",
              },
              asOfPosixMs: Number(NOW_MS),
              snapshot: {
                config: { configCbor: cfgCbor },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      const fetchedVaults = await resolveVaultKeeperConfigsWithIndexer(
        [{ vaultId: H_VID, manifestPath: manifestNoConfig }],
        indexerClient,
        { expectedNetworkId: 0 },
      );
      assert.equal(readCalls, 1);
      assert.equal(fetchedVaults[0]!.config.vaultId, H_VID);
      assert.equal(fetchedVaults[0]!.globalRefs?.vaultMint?.transactionId, vaultMintTx);

      // Mismatched vaultId in indexer-returned configCbor must fail closed
      const wrongVidCbor = encodePlutusDataHex(encodeConfigDatum(makeSampleConfigDatum("bb".repeat(28))));
      const mismatchClient = new CvsClient({
        baseUrl: "http://127.0.0.1:9999",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              vaultId: H_VID,
              basis: {
                slot: 50_000_000,
                blockHash: "bb".repeat(32),
                stateRef: `${"cc".repeat(32)}#0`,
                sequence: "1",
                configVersion: 1,
                strategyNonce: "0",
              },
              asOfPosixMs: Number(NOW_MS),
              context: {
                configUtxo: { utxoRef: `${"cd".repeat(32)}#0`, datumCbor: wrongVidCbor },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });
      await assert.rejects(
        () => resolveVaultKeeperConfigsWithIndexer([{ vaultId: H_VID }], mismatchClient),
        /vaultId mismatch/i,
      );

      // 3. withTimeout resolves promptly and rejects stalled promises with clear label
      assert.equal(await withTimeout(Promise.resolve(42), 500, "fastOp"), 42);
      await assert.rejects(
        () => withTimeout(new Promise(() => {}), 25, "Ogmios evaluateTransaction"),
        /Ogmios evaluateTransaction timed out after 25ms/,
      );

      // 4. config_reloaded telemetry event is logged at warn level (40)
      const logLines: string[] = [];
      const logStream = new Writable({
        write(chunk, _enc, cb) {
          logLines.push(chunk.toString("utf8"));
          cb();
        },
      });
      const warnLogger = createKeeperLogger({ level: "warn", destination: logStream });
      const metrics = createKeeperMetrics();
      const hook = metrics.createTelemetryHook(warnLogger);
      hook({
        type: "config_reloaded",
        vaultId: H_VID,
        previousConfigVersion: 1n,
        newConfigVersion: 2n,
        triggerWorker: "settler",
        timestampMs: NOW_MS,
      });
      const parsedWarn = JSON.parse(logLines.join("").trim()) as Record<string, unknown>;
      assert.equal(parsedWarn["level"], 40, "config_reloaded must be logged at warn level");
      assert.equal(parsedWarn["msg"], "config_reloaded");
      assert.equal(parsedWarn["previousConfigVersion"], "1");
      assert.equal(parsedWarn["newConfigVersion"], "2");

      // 5. KeeperOpsServer /health/ready returns 503 (reason: "tick_stalled") when ticks stall
      let fakeNow = 1_000_000;
      let isRunning = true;
      let lastTickAt: number | null = 1_000_000;
      const startedAt = 1_000_000;
      const ops = createKeeperOpsServer({
        metrics,
        initialReady: true,
        liveness: {
          isRunning: () => isRunning,
          getLastTickCompletedAtMs: () => lastTickAt,
          getStartedAtMs: () => startedAt,
          maxTickStalenessMs: 120_000,
          nowMs: () => fakeNow,
        },
      });

      // Fresh tick -> 200 ok
      const rFresh = await ops.app.request("/health/ready");
      assert.equal(rFresh.status, 200);
      assert.deepEqual(await rFresh.json(), { status: "ok", service: "cvs-keeper" });

      // Stalled beyond 120s -> 503 tick_stalled
      fakeNow += 125_000;
      const rStalled = await ops.app.request("/health/ready");
      assert.equal(rStalled.status, 503);
      assert.deepEqual(await rStalled.json(), {
        status: "not_ready",
        service: "cvs-keeper",
        reason: "tick_stalled",
      });

      // New tick completes -> immediately returns 200 ok again
      lastTickAt = fakeNow;
      const rRecovered = await ops.app.request("/health/ready");
      assert.equal(rRecovered.status, 200);

      // Never completed first tick & started > 120s ago -> 503 tick_stalled
      lastTickAt = null;
      const rNeverTicked = await ops.app.request("/health/ready");
      assert.equal(rNeverTicked.status, 503);
      assert.equal(((await rNeverTicked.json()) as { reason: string }).reason, "tick_stalled");

      // Stopped runner does not trip tick_stalled
      isRunning = false;
      const rStopped = await ops.app.request("/health/ready");
      assert.equal(rStopped.status, 200);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("11. Round 1B [@cvs/keeper daemon]: resolveVaultKeeperConfigsWithIndexer merges context.referenceScripts, supports MANIFEST_PATH fallback, and fails fast on missing Cip68Default vaultMintRef", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cvs-keeper-1b-r2-"));
    try {
      const cfgDatum = makeSampleConfigDatum(H_VID);
      const cfgCbor = encodePlutusDataHex(encodeConfigDatum(cfgDatum));
      const idxReqRef = `${"11".repeat(32)}#0`;
      const idxClaimRef = `${"22".repeat(32)}#1`;
      const idxMintRef = `${"33".repeat(32)}#2`;

      // [P0-2] Minimal KEEPER_VAULTS_JSON without manifestPath merges context.referenceScripts from indexer!
      const indexerWithRefs = new CvsClient({
        baseUrl: "https://indexer.test",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              vaultId: H_VID,
              basis: { slot: 100, blockHash: "aa".repeat(32), stateRef: `${"44".repeat(32)}#0`, sequence: "1", configVersion: 1, strategyNonce: "0" },
              asOfPosixMs: Number(NOW_MS),
              snapshot: { config: { configCbor: cfgCbor } },
              context: {
                configUtxo: { utxoRef: `${"45".repeat(32)}#0`, datumCbor: cfgCbor },
                referenceScripts: {
                  requestGuard: idxReqRef,
                  claimScript: idxClaimRef,
                  vaultMint: idxMintRef,
                },
              },
            }),
            { status: 200 },
          ),
      });
      const resolved = await resolveVaultKeeperConfigsWithIndexer(
        [{ vaultId: H_VID }],
        indexerWithRefs,
        { expectedNetworkId: 0, requireVaultMintRef: true },
      );
      assert.equal(resolved[0]?.globalRefs?.requestGuard?.transactionId, "11".repeat(32));
      assert.equal(resolved[0]?.globalRefs?.claimScript?.transactionId, "22".repeat(32));
      assert.equal(resolved[0]?.globalRefs?.vaultMint?.transactionId, "33".repeat(32));

      // [P0-1] Fail fast when requireVaultMintRef=true and Cip68Default vault has no vaultMint ref
      const indexerNoMint = new CvsClient({
        baseUrl: "https://indexer.test",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              vaultId: H_VID,
              basis: { slot: 100, blockHash: "aa".repeat(32), stateRef: `${"44".repeat(32)}#0`, sequence: "1", configVersion: 1, strategyNonce: "0" },
              asOfPosixMs: Number(NOW_MS),
              snapshot: { config: { configCbor: cfgCbor } },
              context: {
                configUtxo: { utxoRef: `${"45".repeat(32)}#0`, datumCbor: cfgCbor },
                referenceScripts: { requestGuard: idxReqRef },
              },
            }),
            { status: 200 },
          ),
      });
      await assert.rejects(
        () =>
          resolveVaultKeeperConfigsWithIndexer([{ vaultId: H_VID }], indexerNoMint, {
            expectedNetworkId: 0,
            requireVaultMintRef: true,
          }),
        /uses Cip68Default shares but has no vaultMint reference script/,
      );

      // [P0-2] Top-level MANIFEST_PATH env fallback populates entry.manifestPath
      const manifestPath = join(tmpDir, "preview.manifest.json");
      writeFileSync(manifestPath, JSON.stringify({ networkId: 0, globalRefScripts: {}, vaults: [] }));
      const parsed = parseKeeperCliConfig(
        [],
        {
          INDEXER_URL: "http://127.0.0.1:8080",
          MANIFEST_PATH: manifestPath,
          KEEPER_VAULTS_JSON: JSON.stringify([{ vaultId: H_VID }]),
        },
        { requireLiveCredentials: false },
      );
      assert.equal(parsed.config.manifestPath, manifestPath);
      assert.equal(parsed.config.vaults[0]?.manifestPath, manifestPath);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
