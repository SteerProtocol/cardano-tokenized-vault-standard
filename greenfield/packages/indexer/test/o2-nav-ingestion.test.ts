import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { CvsClient, CvsHttpError, type PublishNavSnapshotRequest } from "@cvs/client";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  decodePlutusData,
  encodePlutusData,
  hexToBytes,
  pdConstr,
  pdList,
  type Address,
  type ConfigDatum,
  type Hash28,
  type Hash32,
  type ModuleSet,
  type StateDatum,
} from "@cvs/core";
import {
  encodeConfigDatum,
  encodePositionSlotDatum,
  encodeStateDatum,
  encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  assembleSignedValuationEnvelope,
  computeNetworkDomain,
  encodeCardanoAddressHex,
  signEd25519Raw,
  slotToPosixMs,
  type PortfolioNavClaim,
} from "@cvs/tx";
import {
  CvsBlockIngestor,
  CvsIndexerDb,
  createFetchHandler,
  createIndexerRouter,
} from "../src/index.ts";

// ----------------------------------------------------------------------------
// Fixtures
// ----------------------------------------------------------------------------

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const NETWORK_MAGIC = 1;
const NETWORK_DOMAIN = computeNetworkDomain(NETWORK_MAGIC);

const FACTORY_POLICY: Hash28 = "f1".repeat(28);
const VAULT_MANAGED: Hash28 = "c3".repeat(28);
const VAULT_DIRECT: Hash28 = "b2".repeat(28);
const VAL_VALIDATOR: Hash28 = "61".repeat(28);
const ADAPTER_HASH: Hash28 = "62".repeat(28);
const ADMIN_VKH: Hash28 = "41".repeat(28);
const FEE_VKH: Hash28 = "53".repeat(28);
const ALICE_VKH: Hash28 = "51".repeat(28);

const MODULES: ModuleSet = {
  stateGuard: "21".repeat(28),
  requestGuard: "22".repeat(28),
  claimScript: "23".repeat(28),
  configGuard: "24".repeat(28),
  metadataGuard: "25".repeat(28),
  lifecycleLogic: "26".repeat(28),
  adminLogic: "27".repeat(28),
  syncLogic: "28".repeat(28),
  batchLogic: "29".repeat(28),
  managedLogic: "2a".repeat(28),
  epochLogic: null,
};

const scriptAddr = (hash: Hash28): Address => ({
  paymentCredential: { type: "Script", hash },
  stakeCredential: null,
});

const feeAddr: Address = {
  paymentCredential: { type: "VerificationKey", hash: FEE_VKH },
  stakeCredential: null,
};

const aliceAddr: Address = {
  paymentCredential: { type: "VerificationKey", hash: ALICE_VKH },
  stakeCredential: null,
};

async function makeManagedAndDirectFixture(): Promise<{
  readonly db: CvsIndexerDb;
  readonly ingestor: CvsBlockIngestor;
  readonly slot0: number;
  readonly t0Ms: bigint;
}> {
  const db = new CvsIndexerDb(":memory:");
  const ingestor = new CvsBlockIngestor({
    db,
    networkId: 0,
    networkMagic: NETWORK_MAGIC,
    slotConfig: SLOT_CFG,
    trackedFactories: [FACTORY_POLICY],
    trackAllVaults: true,
  });

  const slot0 = 200_000;
  const t0Ms = slotToPosixMs(BigInt(slot0), SLOT_CFG);

  const managedConfig: ConfigDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: VAULT_MANAGED,
    factoryPolicy: FACTORY_POLICY,
    seed: { transactionId: "10".repeat(32), outputIndex: 0 },
    configVersion: 1n,
    terms: {
      networkDomain: NETWORK_DOMAIN,
      underlying: { kind: "Ada" },
      underlyingCip113: null,
      shareProfile: { kind: "Cip68Default", label: "6d435653" },
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: VAL_VALIDATOR,
        maxValuationAgeMs: 300_000n,
        maxNavDeviationBps: 500n,
        allowedAdapters: [ADAPTER_HASH],
      },
      stakeRef: null,
      virtualShares: 1n,
      virtualAssets: 1n,
      maxBacking: 1_000_000_000_000n,
      fees: {
        entryBps: 0n,
        exitBps: 0n,
        managementBps: 0n,
        performanceBps: 0n,
        feeRecipient: feeAddr,
      },
      settlers: { kind: "OpenAnySettler" },
      executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
      maxBatch: 16,
      maxRequestTtlMs: 86_400_000n,
      maxTxValidityMs: 600_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: 0n,
      descriptorHash: null,
    },
    modules: MODULES,
    governance: {
      admin: { kind: "Key", vkh: ADMIN_VKH },
      pauseAuthority: { kind: "Key", vkh: ADMIN_VKH },
      manager: { kind: "Key", vkh: ADMIN_VKH },
      metadataAuthority: { kind: "Key", vkh: ADMIN_VKH },
      timelockDelayMs: 60_000n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 3_000_000n,
  };

  const managedState: StateDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: VAULT_MANAGED,
    configVersion: 1n,
    sequence: 1n,
    idleAssets: 1_000_000_000n,
    economicSupply: 4_000_000_000n,
    storageLovelace: 3_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: t0Ms,
      hwmNum: 1n,
      hwmDen: 1n,
    },
    managed: {
      strategyNonce: 7n,
      deployedValue: 3_000_000_000n,
      liabilities: 0n,
      navAnchorNum: 4_000_000_001n,
      navAnchorDen: 4_000_000_001n,
      positionSlots: [],
    },
    epoch: null,
  };

  const directConfig: ConfigDatum = {
    ...managedConfig,
    vaultId: VAULT_DIRECT,
    seed: { transactionId: "11".repeat(32), outputIndex: 0 },
    terms: {
      ...managedConfig.terms,
      shareProfile: { kind: "Cip68Default", label: "64435653" },
      accountingProfile: { kind: "DirectCustody" },
    },
  };

  const directState: StateDatum = {
    ...managedState,
    vaultId: VAULT_DIRECT,
    managed: null,
  };

  await ingestor.applyBlock({
    slot: slot0,
    blockHash: "b0".repeat(32),
    height: 1,
    transactions: [
      {
        txId: "a0".repeat(32),
        inputs: [],
        outputs: [
          {
            address: scriptAddr(MODULES.configGuard),
            value: {
              lovelace: 3_000_000n,
              assets: {
                [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
              },
            },
            inlineDatumCbor: bytesToHex(encodePlutusData(encodeConfigDatum(managedConfig))),
          },
          {
            address: scriptAddr(MODULES.stateGuard),
            value: {
              lovelace: 1_003_000_000n,
              assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
            },
            inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(managedState))),
          },
          {
            address: scriptAddr(MODULES.configGuard),
            value: {
              lovelace: 3_000_000n,
              assets: {
                [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
              },
            },
            inlineDatumCbor: bytesToHex(encodePlutusData(encodeConfigDatum(directConfig))),
          },
          {
            address: scriptAddr(MODULES.stateGuard),
            value: {
              lovelace: 1_003_000_000n,
              assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n },
            },
            inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(directState))),
          },
        ],
      },
    ],
  });

  return { db, ingestor, slot0, t0Ms };
}

function makeEd25519Signer(): { readonly seed: Uint8Array; readonly pubKeyHex: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  // Ed25519 SPKI ends with 32-byte raw public key; PKCS8 ends with 32-byte raw seed
  const pubKeyBytes = new Uint8Array(spki.subarray(spki.length - 32));
  const seed = new Uint8Array(pkcs8.subarray(pkcs8.length - 32));
  return { seed, pubKeyHex: bytesToHex(pubKeyBytes) };
}

function buildUnsignedEnvelopeHex(claim: PortfolioNavClaim): string {
  return bytesToHex(
    encodePlutusData(
      encodeValuationEnvelope({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        claims: [claim],
        evidence: pdList([pdList([])]),
      }),
    ),
  );
}

function buildMode2Request(
  slot: number,
  t0Ms: bigint,
  overrides: Partial<PublishNavSnapshotRequest> = {},
  claimOverrides: Partial<PortfolioNavClaim> = {},
): PublishNavSnapshotRequest {
  const validFrom = t0Ms - 10_000n;
  const validTo = t0Ms + 250_000n;
  const claim: PortfolioNavClaim = {
    kind: "PortfolioNAV",
    vaultId: VAULT_MANAGED,
    denomAsset: { kind: "Ada" },
    basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
    validity: { validFrom, validTo },
    grossAssets: 3_200_000_000n,
    totalLiabilities: 100_000_000n,
    netEquity: 3_100_000_000n,
    ...claimOverrides,
  };
  return {
    vaultId: VAULT_MANAGED,
    basisKind: "STRATEGY_NONCE",
    basisKey: "7",
    strategyNonce: "7",
    asOfSlot: slot,
    validFrom: claim.validity.validFrom.toString(),
    validTo: claim.validity.validTo.toString(),
    grossAssets: claim.grossAssets.toString(),
    totalLiabilities: claim.totalLiabilities.toString(),
    netEquity: claim.netEquity.toString(),
    provenance: "pull_oracle",
    envelopeCbor: buildUnsignedEnvelopeHex(claim),
    positions: [
      {
        slotIndex: 0,
        protocolId: "liqwid-v2",
        positionType: "supply",
        assetValue: "3200000000",
        debtValue: "100000000",
        metadata: { market: "ADA" },
      },
    ],
    ...overrides,
  };
}

// ----------------------------------------------------------------------------
// O2 Test Suite
// ----------------------------------------------------------------------------

describe("O2: Authenticated NAV Snapshot Ingestion, Hono Layer & Rollback-Safe External-UTxO Invalidation", () => {
  it("fails closed when internalAuth is unconfigured, enforces Bearer & HMAC-SHA256 + clock skew, and supports CvsClient.publishNavSnapshot", async () => {
    const { db, ingestor, slot0, t0Ms } = await makeManagedAndDirectFixture();
    try {
      const payload = buildMode2Request(slot0, t0Ms);

      // 1. Fail-closed when internalAuth omitted
      const unconfiguredRouter = createIndexerRouter(ingestor);
      const rUnconf = await unconfiguredRouter.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: { authorization: "Bearer anything" },
        body: payload,
      });
      assert.equal(rUnconf.status, 401);
      assert.equal((rUnconf.body as { error: string }).error, "UNAUTHORIZED");

      // 2. Configured Bearer + HMAC-SHA256 (default secret + keyed secrets) + deterministic clock
      const fixedNowSec = 1_765_000_000;
      const router = createIndexerRouter(ingestor, {
        corsOrigin: "https://app.steer.finance",
        internalAuth: {
          bearerTokens: ["secret-bearer-token-1"],
          hmacSecret: "default-hmac-secret",
          hmacKeys: { "keeper-prod-1": "keyed-hmac-secret-1" },
          maxClockSkewSec: 60,
          nowSec: () => fixedNowSec,
        },
      });
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      // CORS preflight OPTIONS runs before 405 and advertises X-CVS-* headers
      const rCors = await router.handleRequest({
        method: "OPTIONS",
        url: "/v1/internal/nav-snapshots",
      });
      assert.equal(rCors.status, 204);
      assert.ok(rCors.headers["access-control-allow-headers"]?.includes("x-cvs-signature"));
      assert.ok(rCors.headers["access-control-allow-headers"]?.includes("x-cvs-timestamp"));
      assert.ok(rCors.headers["access-control-allow-headers"]?.includes("x-cvs-key-id"));

      // Multiple trailing slashes collapse cleanly
      const rSlashes = await router.handleRequest({ method: "GET", url: "/v1/status///" });
      assert.equal(rSlashes.status, 200);

      // 405 Method Not Allowed on GET /v1/internal/nav-snapshots
      const r405 = await router.handleRequest({ method: "GET", url: "/v1/internal/nav-snapshots" });
      assert.equal(r405.status, 405);
      assert.equal(r405.headers["allow"], "POST");

      // Invalid bearer -> 401
      await assert.rejects(
        () => client.publishNavSnapshot(payload, { bearerToken: "wrong-token" }),
        (err: unknown) => err instanceof CvsHttpError && err.status === 401,
      );

      // Expired HMAC timestamp (> 60s skew) -> 401
      await assert.rejects(
        () =>
          client.publishNavSnapshot(payload, {
            hmacSecret: "keyed-hmac-secret-1",
            keyId: "keeper-prod-1",
            timestampSec: fixedNowSec - 120,
          }),
        (err: unknown) => err instanceof CvsHttpError && err.status === 401,
      );

      // Unknown HMAC keyId -> 401
      await assert.rejects(
        () =>
          client.publishNavSnapshot(payload, {
            hmacSecret: "keyed-hmac-secret-1",
            keyId: "unknown-key",
            timestampSec: fixedNowSec,
          }),
        (err: unknown) => err instanceof CvsHttpError && err.status === 401,
      );

      // Tampered HMAC body after signing -> 401
      const rawSignedBody = JSON.stringify(payload);
      const bodyHash = createHash("sha256").update(rawSignedBody, "utf8").digest("hex");
      const sig = createHmac("sha256", "default-hmac-secret")
        .update(`POST\n/v1/internal/nav-snapshots\n${fixedNowSec}\n${bodyHash}`, "utf8")
        .digest("hex");
      const rTampered = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: {
          "x-cvs-timestamp": String(fixedNowSec),
          "x-cvs-signature": `sha256=${sig}`,
        },
        body: rawSignedBody.replace('"pull_oracle"', '"tampered_src"'),
      });
      assert.equal(rTampered.status, 401);

      // Valid keyed HMAC-SHA256 via CvsClient.publishNavSnapshot -> 201 Created
      const dep1 = `${"d1".repeat(32)}#0`;
      const dep2 = `${"d2".repeat(32)}#1`;
      const pub1 = await client.publishNavSnapshot(
        { ...payload, dependsOnUtxos: [dep1] },
        {
          hmacSecret: "keyed-hmac-secret-1",
          keyId: "keeper-prod-1",
          timestampSec: fixedNowSec,
        },
      );
      assert.equal(pub1.vaultId, VAULT_MANAGED);
      assert.equal(pub1.deduplicated, false);
      assert.equal(pub1.dependsOnUtxosCount, 1);

      // Identical replay via Bearer auth with an additional dep UTxO -> 200 OK & merged deps
      const rReplay = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: { authorization: "Bearer secret-bearer-token-1" },
        body: { ...payload, dependsOnUtxos: [dep1, dep2] },
      });
      assert.equal(rReplay.status, 200);
      const replayBody = rReplay.body as {
        id: number;
        deduplicated: boolean;
        dependsOnUtxosCount: number;
      };
      assert.equal(replayBody.id, pub1.id);
      assert.equal(replayBody.deduplicated, true);
      assert.equal(replayBody.dependsOnUtxosCount, 2);

      // Default HMAC secret (no keyId) works cleanly too
      const pubDefault = await client.publishNavSnapshot(payload, {
        hmacSecret: "default-hmac-secret",
        timestampSec: fixedNowSec,
      });
      assert.equal(pubDefault.id, pub1.id);
      assert.equal(pubDefault.deduplicated, true);
    } finally {
      await db.close();
    }
  });

  it("enforces mandatory ValuationEnvelope CBOR parity, vault checks, TTL ceiling, and Ed25519 committee verification", async () => {
    const { db, ingestor, slot0, t0Ms } = await makeManagedAndDirectFixture();
    try {
      const s0 = makeEd25519Signer();
      const s1 = makeEd25519Signer();
      const s2 = makeEd25519Signer();
      const authHeaders = { authorization: "Bearer committee-token" };

      const router = createIndexerRouter(ingestor, {
        internalAuth: { bearerTokens: ["committee-token"] },
        navCommittees: {
          [VAULT_MANAGED]: {
            threshold: 2,
            committeePubKeys: [s0.pubKeyHex, s1.pubKeyHex, s2.pubKeyHex],
          },
        },
        requireCommitteeVerification: true,
      });

      // Unknown vault -> 404 VAULT_NOT_FOUND
      const r404 = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(slot0, t0Ms, { vaultId: "00".repeat(28) }),
      });
      assert.equal(r404.status, 404);
      assert.equal((r404.body as { error: string }).error, "VAULT_NOT_FOUND");

      // DirectCustody vault -> 400 VAULT_NOT_MANAGED
      const rDirect = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(slot0, t0Ms, { vaultId: VAULT_DIRECT }),
      });
      assert.equal(rDirect.status, 400);
      assert.equal((rDirect.body as { error: string }).error, "VAULT_NOT_MANAGED");

      // Malformed CBOR -> 400 INVALID_ENVELOPE_CBOR
      const rBadCbor = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(slot0, t0Ms, { envelopeCbor: "deadbeef" }),
      });
      assert.equal(rBadCbor.status, 400);
      assert.equal((rBadCbor.body as { error: string }).error, "INVALID_ENVELOPE_CBOR");

      // Claim mismatch (DTO totals diverge from CBOR claim) -> 400 ENVELOPE_CLAIM_MISMATCH
      const rMismatch = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(slot0, t0Ms, {
          grossAssets: "9999000000",
          totalLiabilities: "100000000",
          netEquity: "9899000000",
        }),
      });
      assert.equal(rMismatch.status, 400);
      assert.equal((rMismatch.body as { error: string }).error, "ENVELOPE_CLAIM_MISMATCH");

      // TTL exceeded (validTo - validFrom = 600_000 > maxValuationAgeMs = 300_000) -> 400 ENVELOPE_TTL_EXCEEDED
      const rTtl = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(
          slot0,
          t0Ms,
          {},
          { validity: { validFrom: t0Ms, validTo: t0Ms + 600_000n } },
        ),
      });
      assert.equal(rTtl.status, 400);
      assert.equal((rTtl.body as { error: string }).error, "ENVELOPE_TTL_EXCEEDED");

      // Unsigned envelope rejected by 2-of-3 committee -> 400 INVALID_ENVELOPE_SIGNATURE
      const rUnsigned = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(slot0, t0Ms),
      });
      assert.equal(rUnsigned.status, 400);
      assert.equal((rUnsigned.body as { error: string }).error, "INVALID_ENVELOPE_SIGNATURE");

      // 1-of-3 signature (below threshold=2) -> 400 INVALID_ENVELOPE_SIGNATURE
      const validFrom = t0Ms - 5_000n;
      const validTo = t0Ms + 250_000n;
      const signedClaim: PortfolioNavClaim = {
        kind: "PortfolioNAV",
        vaultId: VAULT_MANAGED,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
        validity: { validFrom, validTo },
        grossAssets: 3_150_000_000n,
        totalLiabilities: 50_000_000n,
        netEquity: 3_100_000_000n,
      };
      const oneSigEnv = await assembleSignedValuationEnvelope({
        networkDomain: NETWORK_DOMAIN,
        claims: [signedClaim],
        signers: [{ signerIndex: 0, sign: (d) => signEd25519Raw(d, s0.seed) }],
      });
      const rBelowThreshold = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(
          slot0,
          t0Ms,
          { envelopeCbor: bytesToHex(encodePlutusData(encodeValuationEnvelope(oneSigEnv))) },
          signedClaim,
        ),
      });
      assert.equal(rBelowThreshold.status, 400);
      assert.equal((rBelowThreshold.body as { error: string }).error, "INVALID_ENVELOPE_SIGNATURE");

      // Valid 2-of-3 Ed25519 committee signatures -> 201 Created!
      const twoSigEnv = await assembleSignedValuationEnvelope({
        networkDomain: NETWORK_DOMAIN,
        claims: [signedClaim],
        signers: [
          { signerIndex: 0, sign: (d) => signEd25519Raw(d, s0.seed) },
          { signerIndex: 2, sign: (d) => signEd25519Raw(d, s2.seed) },
        ],
      });
      const rSignedOk = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(
          slot0,
          t0Ms,
          { envelopeCbor: bytesToHex(encodePlutusData(encodeValuationEnvelope(twoSigEnv))) },
          signedClaim,
        ),
      });
      assert.equal(rSignedOk.status, 201);
      assert.equal((rSignedOk.body as { deduplicated: boolean }).deduplicated, false);

      // Missing committee when requireCommitteeVerification=true -> 400 INVALID_ENVELOPE_SIGNATURE
      const strictNoCommitteeRouter = createIndexerRouter(ingestor, {
        internalAuth: { bearerTokens: ["committee-token"] },
        requireCommitteeVerification: true,
      });
      const rNoCommittee = await strictNoCommitteeRouter.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(
          slot0,
          t0Ms,
          { envelopeCbor: bytesToHex(encodePlutusData(encodeValuationEnvelope(twoSigEnv))) },
          signedClaim,
        ),
      });
      assert.equal(rNoCommittee.status, 400);
      assert.equal((rNoCommittee.body as { error: string }).error, "INVALID_ENVELOPE_SIGNATURE");
    } finally {
      await db.close();
    }
  });

  it("invalidates dependent NAV snapshots on external UTxO spend (without falling back to older snapshots) and restores + re-arms cleanly on rollback", async () => {
    const { db, ingestor, slot0, t0Ms } = await makeManagedAndDirectFixture();
    try {
      const router = createIndexerRouter(ingestor, {
        internalAuth: { bearerTokens: ["inval-token"] },
      });
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const extPoolUtxo = `${"ee".repeat(32)}#2`;
      const otherExtUtxo = `${"ef".repeat(32)}#0`;

      // Seed an OLDER uninvalidated snapshot first (with NO deps) to prove invalidating the
      // newer snapshot NEVER silently falls back to the older snapshot!
      await client.publishNavSnapshot(
        buildMode2Request(
          slot0,
          t0Ms,
          { dependsOnUtxos: [] },
          { grossAssets: 2_900_000_000n, totalLiabilities: 0n, netEquity: 2_900_000_000n },
        ),
        { bearerToken: "inval-token" },
      );

      // Publish the LATEST snapshot depending on `extPoolUtxo`
      const latestReq = buildMode2Request(
        slot0,
        t0Ms,
        { dependsOnUtxos: [extPoolUtxo] },
        { grossAssets: 3_200_000_000n, totalLiabilities: 100_000_000n, netEquity: 3_100_000_000n },
      );
      const published = await client.publishNavSnapshot(latestReq, { bearerToken: "inval-token" });
      assert.equal(published.deduplicated, false);
      assert.equal(published.dependsOnUtxosCount, 1);
      assert.ok(ingestor.getActiveNavDepUtxos().has(extPoolUtxo));

      // Before external UTxO spend: fresh, non-null envelopeCbor, non-zero maxLimits
      const beforeRead = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(t0Ms + 5_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(beforeRead.nav?.staleness.isStale, false);
      assert.equal(beforeRead.nav?.staleness.invalidatedAtSlot, undefined);
      assert.equal(beforeRead.nav?.totals.netEquity, "4100000000"); // 1B idle + 3.1B external
      assert.equal(beforeRead.context?.valuationEnvelopeCbor, latestReq.envelopeCbor);
      assert.notEqual(beforeRead.maxLimits?.maxDeposit, "0");

      // Block slot0 + 5 spends `extPoolUtxo` in an unrelated external DeFi transaction!
      const spendSlot = slot0 + 5;
      await ingestor.applyBlock({
        slot: spendSlot,
        blockHash: "b5".repeat(32),
        height: 2,
        transactions: [
          {
            txId: "e5".repeat(32),
            inputs: [extPoolUtxo],
            outputs: [{ address: aliceAddr, value: { lovelace: 10_000_000n } }],
          },
        ],
      });

      // Latest snapshot is invalidated -> isStale=true, invalidatedAtSlot=spendSlot, envelope=null, maxLimits="0"
      assert.equal(ingestor.getActiveNavDepUtxos().has(extPoolUtxo), false);
      const afterSpendNav = await client.getNav(VAULT_MANAGED);
      assert.equal(afterSpendNav.staleness.isStale, true);
      assert.equal(afterSpendNav.staleness.invalidatedAtSlot, spendSlot);
      // Confirm it did NOT fall back to the older 2.9B snapshot!
      assert.equal(afterSpendNav.totals.netEquity, "4100000000");

      const afterSpendRead = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(t0Ms + 10_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(afterSpendRead.nav?.staleness.isStale, true);
      assert.equal(afterSpendRead.nav?.staleness.invalidatedAtSlot, spendSlot);
      assert.equal(afterSpendRead.context?.valuationEnvelopeCbor, null);
      assert.equal(afterSpendRead.maxLimits?.maxDeposit, "0");
      assert.equal(afterSpendRead.maxLimits?.maxMint, "0");
      assert.equal(afterSpendRead.maxLimits?.maxWithdraw.effectiveSync, "0");
      assert.equal(afterSpendRead.maxLimits?.maxRedeem.effectiveSync, "0");

      // Also publish a post-fork snapshot at `spendSlot` depending on `otherExtUtxo` to verify
      // orphan `nav_snapshot_deps` pruning on rollback!
      const postForkPub = await client.publishNavSnapshot(
        buildMode2Request(
          spendSlot,
          t0Ms,
          { dependsOnUtxos: [otherExtUtxo] },
          { grossAssets: 3_300_000_000n, totalLiabilities: 100_000_000n, netEquity: 3_200_000_000n },
        ),
        { bearerToken: "inval-token" },
      );
      assert.ok(ingestor.getActiveNavDepUtxos().has(otherExtUtxo));

      // Chain reorg: roll back to `slot0`!
      const rb = await ingestor.rollbackToSlot(slot0);
      assert.equal(rb.prunedNavSnapshots, 1);

      // Orphan dep for pruned post-fork snapshot is deleted from SQLite & cache
      const orphanDeps = db.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM nav_snapshot_deps WHERE snapshot_id = ?")
        .get(postForkPub.id) as { cnt: number };
      assert.equal(orphanDeps.cnt, 0);
      assert.equal(ingestor.getActiveNavDepUtxos().has(otherExtUtxo), false);

      // Undo log restored `invalidated_slot = NULL` AND `rebuildCachesFromDb()` re-armed `extPoolUtxo`!
      assert.ok(ingestor.getActiveNavDepUtxos().has(extPoolUtxo));
      const afterRollbackRead = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(t0Ms + 10_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(afterRollbackRead.nav?.staleness.isStale, false);
      assert.equal(afterRollbackRead.nav?.staleness.invalidatedAtSlot, undefined);
      assert.equal(afterRollbackRead.context?.valuationEnvelopeCbor, latestReq.envelopeCbor);
      assert.notEqual(afterRollbackRead.maxLimits?.maxDeposit, "0");

      // Re-armed dep UTxO triggers invalidation again on the new fork!
      const forkSpendSlot = slot0 + 7;
      await ingestor.applyBlock({
        slot: forkSpendSlot,
        blockHash: "b7".repeat(32),
        height: 2,
        transactions: [
          {
            txId: "e7".repeat(32),
            inputs: [extPoolUtxo],
            outputs: [{ address: aliceAddr, value: { lovelace: 10_000_000n } }],
          },
        ],
      });
      const forkRead = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(t0Ms + 15_000n),
        include: ["nav", "maxLimits"],
      });
      assert.equal(forkRead.nav?.staleness.isStale, true);
      assert.equal(forkRead.nav?.staleness.invalidatedAtSlot, forkSpendSlot);
      assert.equal(forkRead.maxLimits?.maxDeposit, "0");
    } finally {
      await db.close();
    }
  });

  it("idempotently upgrades a pre-O2 SQLite database lacking nav_snapshots.invalidated_slot and nav_snapshot_deps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cvs-o2-migrate-"));
    const dbFile = join(dir, "legacy.sqlite");
    try {
      // Simulate a pre-O2 database with the old 14-table nav_snapshots DDL (no invalidated_slot)
      const legacy = new DatabaseSync(dbFile);
      legacy.exec(`
        CREATE TABLE nav_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vault_id TEXT NOT NULL,
          basis_kind TEXT NOT NULL,
          basis_key TEXT NOT NULL,
          strategy_nonce TEXT NOT NULL,
          as_of_slot INTEGER NOT NULL,
          valid_from INTEGER,
          valid_to INTEGER,
          gross_assets TEXT NOT NULL,
          total_liabilities TEXT NOT NULL,
          net_equity TEXT NOT NULL,
          idle_assets TEXT NOT NULL,
          economic_supply TEXT NOT NULL,
          provenance TEXT NOT NULL,
          positions_json TEXT,
          envelope_cbor TEXT,
          created_at TEXT NOT NULL
        );
      `);
      legacy.close();

      // Opening with CvsIndexerDb upgrades idempotently
      const upgraded = new CvsIndexerDb(dbFile);
      try {
        const cols = upgraded.sqlite
          .prepare("PRAGMA table_info(nav_snapshots)")
          .all() as { name: string }[];
        assert.ok(cols.some((c) => c.name === "invalidated_slot"));
        const depTable = upgraded.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='nav_snapshot_deps'")
          .get() as { name?: string } | undefined;
        assert.equal(depTable?.name, "nav_snapshot_deps");
      } finally {
        await upgraded.close();
      }

      // Opening a second time remains idempotent
      const reopened = new CvsIndexerDb(dbFile);
      await reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Round-1 O2 remediation invariants (H1, H2, H3, H4, H5, M1, M2, M4, L3)", async () => {
    const { db, ingestor, slot0, t0Ms } = await makeManagedAndDirectFixture();
    try {
      const fixedNowSec = 1_765_000_000;
      const router = createIndexerRouter(ingestor, {
        internalAuth: {
          bearerTokens: ["r1-bearer"],
          hmacSecret: "r1-default-secret",
          hmacKeys: { "keeper-1": "r1-keyed-secret" },
          maxClockSkewSec: 60,
          nowSec: () => fixedNowSec,
        },
      });
      const authHeaders = { authorization: "Bearer r1-bearer" };

      // [H1] basisKey aliasing dedup ("7" vs "strategy_nonce:7") & canonical CBOR enforcement
      const basePayload = buildMode2Request(slot0, t0Ms);
      const rAlias1 = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, basisKey: "strategy_nonce:7" },
      });
      assert.equal(rAlias1.status, 201);
      const bAlias1 = rAlias1.body as { id: number; basisKey: string; deduplicated: boolean };
      assert.equal(bAlias1.basisKey, "7");
      assert.equal(bAlias1.deduplicated, false);

      const rAlias2 = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, basisKey: "7" },
      });
      assert.equal(rAlias2.status, 200);
      const bAlias2 = rAlias2.body as { id: number; basisKey: string; deduplicated: boolean };
      assert.equal(bAlias2.id, bAlias1.id);
      assert.equal(bAlias2.deduplicated, true);

      // Non-canonical CBOR (definite-length array encoding of the exact same ValuationEnvelope) -> 400 INVALID_ENVELOPE_CBOR
      const nonCanonicalEnvHex = bytesToHex(
        encodePlutusData(
          encodeValuationEnvelope({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            claims: [
              {
                kind: "PortfolioNAV",
                vaultId: VAULT_MANAGED,
                denomAsset: { kind: "Ada" },
                basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
                validity: { validFrom: t0Ms - 10_000n, validTo: t0Ms + 250_000n },
                grossAssets: 3_200_000_000n,
                totalLiabilities: 100_000_000n,
                netEquity: 3_100_000_000n,
              },
            ],
            evidence: pdList([pdList([])]),
          }),
          { definiteArrays: true },
        ),
      );
      assert.notEqual(nonCanonicalEnvHex, basePayload.envelopeCbor);
      const rNonCanon = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, envelopeCbor: nonCanonicalEnvHex },
      });
      assert.equal(rNonCanon.status, 400);
      assert.equal((rNonCanon.body as { error: string }).error, "INVALID_ENVELOPE_CBOR");

      // [H5] Duplicate PortfolioNAV claims for the same vaultId -> 400 ENVELOPE_CLAIM_MISMATCH
      const dupClaim: PortfolioNavClaim = {
        kind: "PortfolioNAV",
        vaultId: VAULT_MANAGED,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
        validity: { validFrom: t0Ms - 10_000n, validTo: t0Ms + 250_000n },
        grossAssets: 3_200_000_000n,
        totalLiabilities: 100_000_000n,
        netEquity: 3_100_000_000n,
      };
      const dupEnvHex = bytesToHex(
        encodePlutusData(
          encodeValuationEnvelope({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            claims: [dupClaim, { ...dupClaim, grossAssets: 3_300_000_000n, netEquity: 3_200_000_000n }],
            evidence: pdList([pdList([]), pdList([])]),
          }),
        ),
      );
      const rDupClaims = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, envelopeCbor: dupEnvHex },
      });
      assert.equal(rDupClaims.status, 400);
      assert.equal((rDupClaims.body as { error: string }).error, "ENVELOPE_CLAIM_MISMATCH");

      // [H3] Future asOfSlot (> indexed tip) rejected with 400 INVALID_NAV_SNAPSHOT
      const rFutureSlot = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, asOfSlot: slot0 + 1 },
      });
      assert.equal(rFutureSlot.status, 400);
      assert.equal((rFutureSlot.body as { error: string }).error, "INVALID_NAV_SNAPSHOT");

      // [L3] Strict provenance enum & basisKind parity
      const rBadProv1 = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, provenance: "epoch_attested" },
      });
      assert.equal(rBadProv1.status, 400);
      assert.equal((rBadProv1.body as { error: string }).error, "INVALID_NAV_SNAPSHOT");

      const rBadProv2 = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...basePayload, provenance: "custom_oracle" as unknown as "pull_oracle" },
      });
      assert.equal(rBadProv2.status, 400);
      assert.equal((rBadProv2.body as { error: string }).error, "INVALID_NAV_SNAPSHOT");

      const epochClaim: PortfolioNavClaim = {
        kind: "PortfolioNAV",
        vaultId: VAULT_MANAGED,
        denomAsset: { kind: "Ada" },
        basis: { kind: "EpochAttested", epochId: 2n, sealedSeq: 1n, strategyNonce: 7n },
        validity: { validFrom: t0Ms - 5_000n, validTo: t0Ms + 250_000n },
        grossAssets: 3_100_000_000n,
        totalLiabilities: 0n,
        netEquity: 3_100_000_000n,
      };
      const epochEnvHex = buildUnsignedEnvelopeHex(epochClaim);
      const rEpochMismatch = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: {
          ...basePayload,
          basisKind: "EPOCH_ID",
          basisKey: "2:1:7",
          validFrom: epochClaim.validity.validFrom.toString(),
          validTo: epochClaim.validity.validTo.toString(),
          grossAssets: "3100000000",
          totalLiabilities: "0",
          netEquity: "3100000000",
          provenance: "pull_oracle",
          envelopeCbor: epochEnvHex,
        },
      });
      assert.equal(rEpochMismatch.status, 400);
      assert.equal((rEpochMismatch.body as { error: string }).error, "INVALID_NAV_SNAPSHOT");

      const rEpochOk = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: {
          ...basePayload,
          basisKind: "EPOCH_ID",
          basisKey: "2:1:7",
          validFrom: epochClaim.validity.validFrom.toString(),
          validTo: epochClaim.validity.validTo.toString(),
          grossAssets: "3100000000",
          totalLiabilities: "0",
          netEquity: "3100000000",
          provenance: "epoch_attested",
          envelopeCbor: epochEnvHex,
        },
      });
      assert.equal(rEpochOk.status, 201);

      // [M4] Uniform "Invalid HMAC credentials" (no keyId reflection/enumeration) + auth before body buffering
      const probeKeyId = "secret-probe-key-id-never-reflect";
      const validSigFormat = `sha256=${"ab".repeat(32)}`;
      const rUnknownKey = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: {
          "x-cvs-timestamp": String(fixedNowSec),
          "x-cvs-signature": validSigFormat,
          "x-cvs-key-id": probeKeyId,
        },
        body: basePayload,
      });
      assert.equal(rUnknownKey.status, 401);
      assert.equal((rUnknownKey.body as { message: string }).message, "Invalid HMAC credentials");
      assert.equal(JSON.stringify(rUnknownKey.body).includes(probeKeyId), false);

      const rLongKey = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: {
          "x-cvs-timestamp": String(fixedNowSec),
          "x-cvs-signature": validSigFormat,
          "x-cvs-key-id": "k".repeat(200),
        },
        body: basePayload,
      });
      assert.equal(rLongKey.status, 401);
      assert.equal((rLongKey.body as { message: string }).message, "Invalid HMAC credentials");

      const rBadSigKnownKey = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: {
          "x-cvs-timestamp": String(fixedNowSec),
          "x-cvs-signature": validSigFormat,
          "x-cvs-key-id": "keeper-1",
        },
        body: basePayload,
      });
      assert.equal(rBadSigKnownKey.status, 401);
      assert.equal((rBadSigKnownKey.body as { message: string }).message, "Invalid HMAC credentials");

      // Auth fails BEFORE reading streaming body when unauthenticated or bad bearer
      let streamPulled = false;
      const hostileStream = new ReadableStream<Uint8Array>(
        {
          pull() {
            streamPulled = true;
            throw new Error("Body stream should NOT be read before auth!");
          },
        },
        { highWaterMark: 0 },
      );
      const noCredReq = new Request("http://indexer.local/v1/internal/nav-snapshots", {
        method: "POST",
        body: hostileStream,
        duplex: "half",
      } as RequestInit);
      const rNoCredStream = await router.fetch!(noCredReq);
      assert.equal(rNoCredStream.status, 401);
      assert.equal(noCredReq.bodyUsed, false);
      assert.equal(streamPulled, false);

      const hostileStream2 = new ReadableStream<Uint8Array>(
        {
          pull() {
            streamPulled = true;
            throw new Error("Body stream should NOT be read on invalid bearer!");
          },
        },
        { highWaterMark: 0 },
      );
      const badBearerReq = new Request("http://indexer.local/v1/internal/nav-snapshots", {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" },
        body: hostileStream2,
        duplex: "half",
      } as RequestInit);
      const rBadBearerStream = await router.fetch!(badBearerReq);
      assert.equal(rBadBearerStream.status, 401);
      assert.equal(badBearerReq.bodyUsed, false);
      assert.equal(streamPulled, false);

      // [M1] createFetchHandler preserves raw non-UTF-8 Uint8Array body bytes verbatim for HMAC verification
      const rawNonUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0x00, 0xc3, 0x28]);
      const nonUtf8Hash = createHash("sha256").update(rawNonUtf8).digest("hex");
      const nonUtf8Sig = createHmac("sha256", "r1-default-secret")
        .update(`POST\n/v1/internal/nav-snapshots\n${fixedNowSec}\n${nonUtf8Hash}`, "utf8")
        .digest("hex");
      const fetchHandler = createFetchHandler(router);
      const rRawBytes = await fetchHandler("http://indexer.local/v1/internal/nav-snapshots", {
        method: "POST",
        headers: {
          "x-cvs-timestamp": String(fixedNowSec),
          "x-cvs-signature": `sha256=${nonUtf8Sig}`,
        },
        body: rawNonUtf8,
      });
      // Must pass HMAC verification (NOT 401!) and fail JSON parsing with 400 INVALID_JSON!
      assert.equal(rRawBytes.status, 400);
      const rawBytesBody = (await rRawBytes.json()) as { error: string };
      assert.equal(rawBytesBody.error, "INVALID_JSON");

      // [M2] Path-prefixed reverse-proxied baseUrl HMAC signing + HMAC/Bearer precedence
      const seenHeaders: Record<string, string>[] = [];
      const proxyFetch: typeof fetch = async (input, init) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        assert.ok(rawUrl.startsWith("https://proxy.example.com/cvs-prefix/v1/internal/nav-snapshots"));
        const strippedUrl = rawUrl.replace("https://proxy.example.com/cvs-prefix", "http://indexer.local");
        const hdrs: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
        seenHeaders.push(hdrs);
        return fetchHandler(strippedUrl, init);
      };
      const proxiedClient = new CvsClient({
        baseUrl: "https://proxy.example.com/cvs-prefix",
        fetchFn: proxyFetch,
      });
      const rProxied = await proxiedClient.publishNavSnapshot(basePayload, {
        hmacSecret: "r1-keyed-secret",
        keyId: "keeper-1",
        bearerToken: "r1-bearer", // must NOT be sent alongside HMAC headers!
        timestampSec: fixedNowSec,
      });
      assert.equal(rProxied.id, bAlias1.id);
      assert.equal(rProxied.deduplicated, true);
      assert.equal(seenHeaders[0]!["authorization"], undefined);
      assert.ok(seenHeaders[0]!["x-cvs-signature"]?.startsWith("sha256="));

      // [H4] positions -> markedBySlot reflection (both by explicit slotId and by slotIndex)
      const slotA: Hash32 = "11".repeat(32);
      const slotB: Hash32 = "22".repeat(32);
      const slot1 = slot0 + 1;
      const stateWith2Slots: StateDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_MANAGED,
        configVersion: 1n,
        sequence: 2n,
        idleAssets: 1_000_000_000n,
        economicSupply: 4_000_000_000n,
        storageLovelace: 3_000_000n,
        health: { kind: "Healthy" },
        pause: null,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: t0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 8n,
          deployedValue: 3_000_000_000n,
          liabilities: 0n,
          navAnchorNum: 4_000_000_001n,
          navAnchorDen: 4_000_000_001n,
          positionSlots: [
            { slotId: slotB, adapterHash: ADAPTER_HASH, deployedPrincipal: 1_000_000_000n, deadlinePosixMs: null },
            { slotId: slotA, adapterHash: ADAPTER_HASH, deployedPrincipal: 2_000_000_000n, deadlinePosixMs: null },
          ],
        },
        epoch: null,
      };
      await ingestor.applyBlock({
        slot: slot1,
        blockHash: "b1".repeat(32),
        height: 2,
        transactions: [
          {
            txId: "a1".repeat(32),
            inputs: [`${"a0".repeat(32)}#1`],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 1_003_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(stateWith2Slots))),
              },
            ],
          },
        ],
      });

      const posPayload = buildMode2Request(
        slot1,
        t0Ms,
        {
          basisKey: "8",
          strategyNonce: "8",
          positions: [
            {
              // Mapped by slotIndex=1 -> authoritative StateDatum.managed.positionSlots[1] -> slotA!
              slotIndex: 1,
              protocolId: "liqwid-v2",
              positionType: "supply",
              assetValue: "2150000000",
              debtValue: "50000000",
            },
            {
              // Mapped by explicit slotId -> slotB!
              slotId: slotB,
              slotIndex: 99,
              protocolId: "minswap-v2",
              positionType: "lp",
              assetValue: "1050000000",
              debtValue: "50000000",
            },
          ],
        },
        { basis: { kind: "StrategyNonceExternal", strategyNonce: 8n } },
      );
      const rPos = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: posPayload,
      });
      assert.equal(rPos.status, 201);

      const client = new CvsClient({ baseUrl: "http://indexer.local", fetchFn: fetchHandler });
      const navAfterPos = await client.getNav(VAULT_MANAGED);
      assert.equal(navAfterPos.positions.length, 2);
      assert.equal(navAfterPos.positions[0]!.slotId, slotA);
      assert.equal(navAfterPos.positions[0]!.markedValue, "2100000000"); // 2.15B - 0.05B
      assert.equal(navAfterPos.positions[1]!.slotId, slotB);
      assert.equal(navAfterPos.positions[1]!.markedValue, "1000000000"); // 1.05B - 0.05B

      const detailAfterPos = await client.getVault(VAULT_MANAGED);
      assert.equal(detailAfterPos.nav.positions[0]!.markedValue, "2100000000");
      assert.equal(detailAfterPos.nav.positions[1]!.markedValue, "1000000000");

      const readAfterPos = await client.readVault(VAULT_MANAGED, { include: ["nav"] });
      assert.equal(readAfterPos.nav?.positions[0]?.markedValue, "2100000000");
      assert.equal(readAfterPos.nav?.positions[1]?.markedValue, "1000000000");

      // [H2] + [H3] Already-spent external UTxO race + reorg recovery + backdated asOfSlot clamp
      const racedExtUtxo = `${"f9".repeat(32)}#0`;
      const rSnapBeforeSpend = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: buildMode2Request(
          slot1,
          t0Ms,
          { basisKey: "8", strategyNonce: "8", dependsOnUtxos: [racedExtUtxo] },
          {
            basis: { kind: "StrategyNonceExternal", strategyNonce: 8n },
            grossAssets: 3_120_000_000n,
            totalLiabilities: 20_000_000n,
            netEquity: 3_100_000_000n,
          },
        ),
      });
      assert.equal(rSnapBeforeSpend.status, 201);
      const snapBeforeId = (rSnapBeforeSpend.body as { id: number }).id;

      // Block slot1 + 5 spends racedExtUtxo -> invalidates snapBeforeId AND records spent_nav_dep_utxos
      const spendSlot = slot1 + 5;
      await ingestor.applyBlock({
        slot: spendSlot,
        blockHash: "b6".repeat(32),
        height: 3,
        transactions: [
          {
            txId: "e6".repeat(32),
            inputs: [racedExtUtxo],
            outputs: [{ address: aliceAddr, value: { lovelace: 5_000_000n } }],
          },
        ],
      });
      const spentRow = db.sqlite
        .prepare("SELECT spent_slot FROM spent_nav_dep_utxos WHERE utxo_ref = ?")
        .get(racedExtUtxo) as { spent_slot: number } | undefined;
      assert.equal(spentRow?.spent_slot, spendSlot);

      // Delayed racing snapshot arrives with backdated asOfSlot = slot0 (< spendSlot) referencing already-spent racedExtUtxo!
      const racingPayload = buildMode2Request(
        slot0, // backdated!
        t0Ms,
        { basisKey: "8", strategyNonce: "8", dependsOnUtxos: [racedExtUtxo] },
        {
          basis: { kind: "StrategyNonceExternal", strategyNonce: 8n },
          grossAssets: 3_180_000_000n,
          totalLiabilities: 30_000_000n,
          netEquity: 3_150_000_000n,
        },
      );
      const rRacing = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: racingPayload,
      });
      assert.equal(rRacing.status, 201);
      // [H3] Backdated asOfSlot clamped to tipSlot (spendSlot)!
      assert.equal((rRacing.body as { asOfSlot: number }).asOfSlot, spendSlot);
      // [H2] Immediately marked invalidated at spendSlot & NOT added to activeNavDepUtxos!
      assert.equal(ingestor.getActiveNavDepUtxos().has(racedExtUtxo), false);
      const navAfterRace = await client.getNav(VAULT_MANAGED);
      assert.equal(navAfterRace.staleness.isStale, true);
      assert.equal(navAfterRace.staleness.invalidatedAtSlot, spendSlot);

      // Replaying an already-invalidated snapshot NEVER un-invalidates it or adds deps to activeNavDepUtxos
      const rReplayInvalid = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: { ...racingPayload, dependsOnUtxos: [racedExtUtxo, `${"fa".repeat(32)}#1`] },
      });
      assert.equal(rReplayInvalid.status, 200);
      assert.equal(ingestor.getActiveNavDepUtxos().has(`${"fa".repeat(32)}#1`), false);

      // Reorg back to slot1: prunes the clamped racing snapshot, deletes spent_nav_dep_utxos, and restores snapBeforeId!
      const rb = await ingestor.rollbackToSlot(slot1);
      assert.ok(rb.prunedNavSnapshots >= 1);
      const spentAfterRb = db.sqlite
        .prepare("SELECT spent_slot FROM spent_nav_dep_utxos WHERE utxo_ref = ?")
        .get(racedExtUtxo) as { spent_slot: number } | undefined;
      assert.equal(spentAfterRb, undefined);
      const snapRowAfterRb = db.sqlite
        .prepare("SELECT invalidated_slot FROM nav_snapshots WHERE id = ?")
        .get(snapBeforeId) as { invalidated_slot: number | null };
      assert.equal(snapRowAfterRb.invalidated_slot, null);
      assert.ok(ingestor.getActiveNavDepUtxos().has(racedExtUtxo));
    } finally {
      await db.close();
    }
  });

  it("Stage 1A: Pass 8 skips cloning existing O2 NAV envelopes (preserving deps & invalidation) and context.stateUtxo exposes physical assets + address", async () => {
    const { db, ingestor, slot0, t0Ms } = await makeManagedAndDirectFixture();
    try {
      const router = createIndexerRouter(ingestor, {
        internalAuth: { bearerTokens: ["stage1a-bearer"] },
      });
      const authHeaders = { authorization: "Bearer stage1a-bearer" };
      const fetchHandler = createFetchHandler(router);
      const client = new CvsClient({ baseUrl: "http://indexer.local", fetchFn: fetchHandler });

      // 1. Update ManagedVault state with a secondary Tier-1 receipt token physically locked on STATE UTxO
      const receiptAsset = `${"77".repeat(28)}.71414441`;
      const stateSlot = slot0 + 5;
      const stateWithReceipt: StateDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_MANAGED,
        configVersion: 1n,
        sequence: 2n,
        idleAssets: 1_000_000_000n,
        economicSupply: 3_000_000_000n,
        storageLovelace: 3_000_000n,
        health: { kind: "Healthy" },
        pause: null,
        fees: null,
        managed: {
          strategyNonce: 7n,
          deployedValue: 2_000_000_000n,
          liabilities: 0n,
          navAnchorNum: 3_000_000_001n,
          navAnchorDen: 3_000_000_001n,
          positionSlots: [],
        },
        epoch: null,
      };
      await ingestor.applyBlock({
        slot: stateSlot,
        blockHash: "b1".repeat(32),
        height: 2,
        transactions: [
          {
            txId: "e1".repeat(32),
            inputs: [`${"a0".repeat(32)}#1`],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 1_003_000_000n,
                  assets: {
                    [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n,
                    [receiptAsset]: 42_000_000n,
                  },
                },
                inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(stateWithReceipt))),
              },
            ],
          },
        ],
      });

      const readCtx = await client.readVault(VAULT_MANAGED, { include: ["context"] });
      assert.ok(readCtx.context?.stateUtxo.address, "context.stateUtxo.address must be populated");
      assert.equal(
        readCtx.context?.stateUtxo.assets?.[receiptAsset],
        "42000000",
        "context.stateUtxo.assets must preserve physical Tier-1 receipt tokens on ManagedVault STATE UTxO",
      );

      // 2. Publish O2 Mode 2 NAV snapshot with external dependency UTxO
      const depUtxo = `${"d4".repeat(32)}#0`;
      const payload = buildMode2Request(
        stateSlot,
        t0Ms,
        {
          basisKey: "7",
          strategyNonce: "7",
          dependsOnUtxos: [depUtxo],
          positions: [{ slotIndex: 0, protocolId: "liqwid-v2", positionType: "supply", assetValue: "2000000000", debtValue: "0" }],
        },
        { basis: { kind: "StrategyNonceExternal", strategyNonce: 7n } },
      );
      const postRes = await router.handleRequest({
        method: "POST",
        url: "/v1/internal/nav-snapshots",
        headers: authHeaders,
        body: payload,
      });
      assert.equal(postRes.status, 201);

      // 3. On-chain tx invokes valuationValidator with the SAME ValuationEnvelope CBOR (Pass 8!)
      const useSlot = stateSlot + 10;
      await ingestor.applyBlock({
        slot: useSlot,
        blockHash: "b2".repeat(32),
        height: 3,
        transactions: [
          {
            txId: "e2".repeat(32),
            inputs: [`${"f9".repeat(32)}#0`],
            outputs: [],
            redeemers: [{ tag: "withdraw", scriptHash: VAL_VALIDATOR, dataCbor: payload.envelopeCbor }],
          },
        ],
      });

      // Verify Pass 8 did NOT clone a duplicate row lacking nav_snapshot_deps!
      const snapCount = db.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM nav_snapshots WHERE vault_id = ?")
        .get(VAULT_MANAGED) as { cnt: number };
      assert.equal(snapCount.cnt, 1, "Pass 8 must skip cloning an existing O2 ValuationEnvelope");

      // 4. Spend external dependency UTxO -> Pass 9 MUST invalidate the O2 snapshot cleanly!
      const invSlot = useSlot + 10;
      await ingestor.applyBlock({
        slot: invSlot,
        blockHash: "b3".repeat(32),
        height: 4,
        transactions: [
          {
            txId: "e3".repeat(32),
            inputs: [depUtxo],
            outputs: [],
          },
        ],
      });
      const navAfterSpend = await client.getNav(VAULT_MANAGED);
      assert.equal(navAfterSpend.staleness.isStale, true, "Pass 9 invalidation must not be shadowed by Pass 8");
      assert.equal(navAfterSpend.staleness.invalidatedAtSlot, invSlot);

      // 5. Replaying the already-invalidated envelope on-chain in Pass 8 must NOT resurrect it as fresh!
      await ingestor.applyBlock({
        slot: invSlot + 10,
        blockHash: "b4".repeat(32),
        height: 5,
        transactions: [
          {
            txId: "e4".repeat(32),
            inputs: [`${"f8".repeat(32)}#0`],
            outputs: [],
            redeemers: [{ tag: "withdraw", scriptHash: VAL_VALIDATOR, dataCbor: payload.envelopeCbor }],
          },
        ],
      });
      const navAfterReplay = await client.getNav(VAULT_MANAGED);
      assert.equal(navAfterReplay.staleness.isStale, true, "On-chain replay of invalidated envelope must not resurrect it");

      // 6. Stage 1 R1 [A-HIGH-1]: Multi-claim envelope (Mode 2 + Mode 3 for SAME vault) inserts BOTH claims without dropping #2!
      const multiClaimEnv = bytesToHex(
        encodePlutusData(
          encodeValuationEnvelope({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            claims: [
              {
                kind: "PortfolioNAV",
                vaultId: VAULT_MANAGED,
                denomAsset: { kind: "Ada" },
                basis: { kind: "StrategyNonceExternal", strategyNonce: 9n },
                validity: { validFrom: t0Ms, validTo: t0Ms + 240_000n },
                grossAssets: 3_100_000_000n,
                totalLiabilities: 0n,
                netEquity: 3_100_000_000n,
              },
              {
                kind: "PortfolioNAV",
                vaultId: VAULT_MANAGED,
                denomAsset: { kind: "Ada" },
                basis: { kind: "EpochAttested", epochId: 1n, sealedSeq: 2n, strategyNonce: 9n },
                validity: { validFrom: t0Ms, validTo: t0Ms + 240_000n },
                grossAssets: 3_100_000_000n,
                totalLiabilities: 0n,
                netEquity: 3_100_000_000n,
              },
            ],
            evidence: pdList([pdList([])]),
          }),
        ),
      );
      await ingestor.applyBlock({
        slot: invSlot + 20,
        blockHash: "b5".repeat(32),
        height: 6,
        transactions: [
          {
            txId: "e5".repeat(32),
            inputs: [`${"f7".repeat(32)}#0`],
            outputs: [],
            redeemers: [{ tag: "withdraw", scriptHash: VAL_VALIDATOR, dataCbor: multiClaimEnv }],
          },
        ],
      });
      const multiRows = db.sqlite
        .prepare("SELECT basis_kind, basis_key FROM nav_snapshots WHERE vault_id = ? AND envelope_cbor = ? ORDER BY basis_kind ASC")
        .all(VAULT_MANAGED, multiClaimEnv.toLowerCase()) as { basis_kind: string; basis_key: string }[];
      assert.equal(multiRows.length, 2, "Both distinct claims inside one multi-claim envelope must be indexed");
      assert.deepEqual(
        multiRows.map((r) => r.basis_kind),
        ["epoch_attested", "strategy_nonce_external"],
      );

      // 7. Stage 1 R1 [A-HIGH-2]: setChainTip() must NOT advance lastBlockAppliedAtMs
      const prevAppliedAt = ingestor.getLastBlockAppliedAtMs();
      assert.ok(prevAppliedAt !== null);
      ingestor.setChainTip({ slot: invSlot + 20, blockHash: "b5".repeat(32), height: 6 });
      assert.equal(ingestor.getLastBlockAppliedAtMs(), prevAppliedAt, "setChainTip must not reset lastBlockAppliedAtMs");

      // 8. Stage 1 R2 [A2]: Definite-length CBOR re-encoding of an already-invalidated envelope must NOT resurrect it
      const defLenReencodedEnv = bytesToHex(
        encodePlutusData(decodePlutusData(hexToBytes(payload.envelopeCbor))),
      );
      // Rewrite top-level Constr indefinite array (9f...ff) into equivalent definite-length array (84...)
      // ValuationEnvelope is Constr 0 [magic, wireVersion, claims, evidence] -> 4 fields: d8 79 9f ... ff -> d8 79 84 ...
      assert.ok(defLenReencodedEnv.startsWith("d8799f") && defLenReencodedEnv.endsWith("ff"));
      const definiteVariantHex = `d87984${defLenReencodedEnv.slice(6, -2)}`;
      assert.notEqual(definiteVariantHex, payload.envelopeCbor.toLowerCase());
      await ingestor.applyBlock({
        slot: invSlot + 30,
        blockHash: "b6".repeat(32),
        height: 7,
        transactions: [
          {
            txId: "e6".repeat(32),
            inputs: [`${"f6".repeat(32)}#0`],
            outputs: [],
            redeemers: [{ tag: "withdraw", scriptHash: VAL_VALIDATOR, dataCbor: definiteVariantHex }],
          },
        ],
      });
      const navAfterDefiniteReplay = await client.getNav(VAULT_MANAGED);
      assert.equal(
        navAfterDefiniteReplay.staleness.isStale,
        true,
        "Definite-length CBOR re-encoding of invalidated envelope must be canonicalized and deduplicated",
      );

      // 9. Stage 1 R2 [A1]: Active-standby same-slot fork (block_hash change) & rollback-to-origin trigger cache rebuild
      const replicaB = new CvsBlockIngestor({ db, networkId: 0 });
      await replicaB.ensureInitialized();
      const tipBeforeFork = await db.getLatestCursor();
      assert.ok(tipBeforeFork !== null);
      // Simulate Replica A rolling back tip slot and writing a winning fork at the SAME slot with a different block_hash
      const liveSnapRow = db.sqlite
        .prepare("SELECT MAX(id) AS id FROM nav_snapshots WHERE invalidated_slot IS NULL")
        .get() as { id: number | null };
      assert.ok(liveSnapRow.id !== null);
      const forkDepRef = `${"c9".repeat(32)}#0`;
      await ingestor.rollbackToSlot(tipBeforeFork.slot - 1);
      await db.upsertBlockCursor(tipBeforeFork.slot, "f9".repeat(32), 7, false);
      await db.loggedInsert(tipBeforeFork.slot, "f9".repeat(32), "nav_snapshot_deps", {
        snapshot_id: liveSnapRow.id,
        utxo_ref: forkDepRef,
      });
      assert.equal(replicaB.getActiveNavDepUtxos().has(forkDepRef), false);
      await replicaB.applyBlock({
        slot: tipBeforeFork.slot + 10,
        blockHash: "fa".repeat(32),
        height: 8,
        transactions: [],
      });
      assert.equal(
        replicaB.getActiveNavDepUtxos().has(forkDepRef),
        true,
        "Same-slot fork with different block_hash must trigger rebuildCachesFromDb()",
      );
      // Simulate Replica A rolling back all the way to origin (block_cursors empty)
      await ingestor.rollbackToSlot(0);
      assert.equal(await db.getLatestCursor(), null);
      await replicaB.applyBlock({
        slot: 1,
        blockHash: "fb".repeat(32),
        height: 1,
        transactions: [],
      });
      assert.equal(
        replicaB.getActiveNavDepUtxos().has(forkDepRef),
        false,
        "Rollback-to-origin by another replica must trigger rebuildCachesFromDb()",
      );
    } finally {
      await db.close();
    }
  });

  it("Round 1B [@cvs/indexer]: 2-hop scooper PositionSlotDatum beacon authorization, full configUtxo DTO, and checkpoint pruning", async () => {
    const { db, ingestor, slot0 } = await makeManagedAndDirectFixture();
    try {
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({ baseUrl: "http://indexer.local", fetchFn: createFetchHandler(router) });

      // Verify full configUtxo DTO (address + CONFIG beacon)
      const read1 = await client.readVault(VAULT_MANAGED, { include: ["context"] });
      assert.ok(read1.context?.configUtxo.address, "context.configUtxo.address must be populated");
      assert.equal(read1.context?.configUtxo.assets?.[`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`], "1");

      // Open a 2-hop ManagedVault slot via STATE update (slot_utxo_ref = null, order locked at external order.spend)
      const adapterHash = ADAPTER_HASH;
      const slotId = "55".repeat(32);
      const stWithSlot: StateDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_MANAGED,
        configVersion: 1n,
        sequence: 2n,
        idleAssets: 1_000_000_000n,
        economicSupply: 3_000_000_000n,
        storageLovelace: 3_000_000n,
        health: { kind: "Healthy" },
        pause: null,
        fees: null,
        managed: {
          strategyNonce: 8n,
          deployedValue: 2_000_000_000n,
          liabilities: 0n,
          navAnchorNum: 3_000_000_001n,
          navAnchorDen: 3_000_000_001n,
          positionSlots: [
            {
              slotId,
              adapterHash,
              deployedPrincipal: 10_000_000n,
              deadlinePosixMs: null,
            },
          ],
        },
        epoch: null,
      };

      await ingestor.applyBlock({
        slot: slot0 + 10,
        blockHash: "d1".repeat(32),
        height: 2,
        transactions: [
          {
            txId: "11".repeat(32),
            inputs: [`${"a0".repeat(32)}#1`],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 1_003_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(stWithSlot))),
              },
            ],
          },
        ],
      });

      const slotDatumCbor = bytesToHex(
        encodePlutusData(
          encodePositionSlotDatum({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            vaultId: VAULT_MANAGED,
            slotId,
            adapterHash,
            adapterState: pdConstr(0, []),
          }),
        ),
      );

      // Block 3: Spoofed PositionSlotDatum WITHOUT adapter slot beacon NFT -> REJECTED!
      await ingestor.applyBlock({
        slot: slot0 + 20,
        blockHash: "d2".repeat(32),
        height: 3,
        transactions: [
          {
            txId: "22".repeat(32),
            inputs: [`${"f1".repeat(32)}#0`],
            outputs: [
              {
                address: scriptAddr(adapterHash),
                value: { lovelace: 2_000_000n, assets: {} },
                inlineDatumCbor: slotDatumCbor,
              },
            ],
          },
        ],
      });
      const rowAfterSpoof = db.sqlite
        .prepare("SELECT slot_utxo_ref FROM position_slots WHERE vault_id = ? AND slot_id = ?")
        .get(VAULT_MANAGED, slotId) as { slot_utxo_ref: string | null };
      assert.equal(rowAfterSpoof.slot_utxo_ref, null, "Spoofed receipt without slot beacon NFT must be ignored");

      // Block 3b: Unrelated STATE-continuing tx (e.g. sync_logic::Deposit, no adapter withdraw, slot already open)
      // attaching a spoofed beaconless PositionSlotDatum MUST BE REJECTED so it cannot poison a 2-hop open slot!
      const stUnrelatedDeposit: StateDatum = {
        ...stWithSlot,
        sequence: 10n,
        idleAssets: 1_010_000_000n,
        economicSupply: 3_010_000_000n,
      };
      await ingestor.applyBlock({
        slot: slot0 + 25,
        blockHash: "d5".repeat(32),
        height: 4,
        transactions: [
          {
            txId: "25".repeat(32),
            inputs: [`${"11".repeat(32)}#0`],
            redeemers: [
              {
                tag: "withdraw",
                index: 0,
                scriptHash: MODULES.syncLogic!,
                dataCbor: "d87980",
              },
            ],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 1_013_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(stUnrelatedDeposit))),
              },
              {
                address: scriptAddr(adapterHash),
                value: { lovelace: 2_000_000n, assets: {} },
                inlineDatumCbor: slotDatumCbor,
              },
            ],
          },
        ],
      });
      const rowAfterStateSpoof = db.sqlite
        .prepare("SELECT slot_utxo_ref FROM position_slots WHERE vault_id = ? AND slot_id = ?")
        .get(VAULT_MANAGED, slotId) as { slot_utxo_ref: string | null };
      assert.equal(
        rowAfterStateSpoof.slot_utxo_ref,
        null,
        "Unrelated STATE-continuing tx without adapter withdraw or beacon must NOT poison open 2-hop slot_utxo_ref",
      );

      // Block 4: Legitimate SundaeSwap scooper receipt WITH unforgeable (adapterHash, slotId) = 1 beacon (no STATE spend!) -> INDEXED!
      await ingestor.applyBlock({
        slot: slot0 + 30,
        blockHash: "d3".repeat(32),
        height: 5,
        transactions: [
          {
            txId: "33".repeat(32),
            inputs: [`${"f2".repeat(32)}#0`],
            outputs: [
              {
                address: scriptAddr(adapterHash),
                value: { lovelace: 2_000_000n, assets: { [`${adapterHash}.${slotId}`]: 1n } },
                inlineDatumCbor: slotDatumCbor,
              },
            ],
          },
        ],
      });
      const rowAfterScoop = db.sqlite
        .prepare("SELECT slot_utxo_ref FROM position_slots WHERE vault_id = ? AND slot_id = ?")
        .get(VAULT_MANAGED, slotId) as { slot_utxo_ref: string | null };
      assert.equal(
        rowAfterScoop.slot_utxo_ref,
        `${"33".repeat(32)}#0`,
        "Scooper receipt carrying unforgeable adapter slot beacon NFT must populate slot_utxo_ref",
      );

      // [Round 1-of-2] Staked CONFIG UTxO persists real config_address_hex (never fabricated stakeCredential: null)
      const stakedStakeHash = "ee".repeat(28);
      const stakedConfigAddr: Address = {
        paymentCredential: { type: "Script", hash: MODULES.configGuard },
        stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: stakedStakeHash } },
      };
      const expectedStakedConfigHex = encodeCardanoAddressHex(0, stakedConfigAddr);
      await ingestor.applyBlock({
        slot: slot0 + 35,
        blockHash: "d6".repeat(32),
        height: 6,
        transactions: [
          {
            txId: "35".repeat(32),
            inputs: [`${"a0".repeat(32)}#0`],
            outputs: [
              {
                address: stakedConfigAddr,
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                  },
                },
                inlineDatumCbor: read1.context!.configUtxo.datumCbor!,
              },
            ],
          },
        ],
      });
      const readAfterStaked = await client.readVault(VAULT_MANAGED, { include: ["context"] });
      assert.equal(
        readAfterStaked.context?.configUtxo.address,
        expectedStakedConfigHex,
        "context.configUtxo.address must preserve the actual staked CONFIG UTxO address",
      );

      // [Round 2-of-2] Closing and re-opening the same slot_id in a 1-hop tx (with spend-only redeemers)
      // must reset stale slot_utxo_ref and accept the new 1-hop PositionSlotDatum output!
      const stClosedSlot: StateDatum = {
        ...stUnrelatedDeposit,
        sequence: 11n,
        managed: {
          ...stUnrelatedDeposit.managed!,
          strategyNonce: 9n,
          positionSlots: [],
        },
      };
      await ingestor.applyBlock({
        slot: slot0 + 36,
        blockHash: "d7".repeat(32),
        height: 7,
        transactions: [
          {
            txId: "36".repeat(32),
            inputs: [`${"25".repeat(32)}#0`, `${"33".repeat(32)}#0`],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 1_013_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(stClosedSlot))),
              },
            ],
          },
        ],
      });
      const stReopenedSlot: StateDatum = {
        ...stClosedSlot,
        sequence: 12n,
        managed: {
          ...stClosedSlot.managed!,
          strategyNonce: 10n,
          positionSlots: [
            {
              slotId,
              adapterHash,
              deployedPrincipal: 15_000_000n,
              deadlinePosixMs: null,
            },
          ],
        },
      };
      await ingestor.applyBlock({
        slot: slot0 + 37,
        blockHash: "d8".repeat(32),
        height: 8,
        transactions: [
          {
            txId: "37".repeat(32),
            inputs: [`${"36".repeat(32)}#0`],
            // Spend-only redeemer (no withdraw redeemers) — must NOT falsely reject freshly opened 1-hop slot
            redeemers: [{ tag: "spend", index: 0, dataCbor: "d87980" }],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 998_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: bytesToHex(encodePlutusData(encodeStateDatum(stReopenedSlot))),
              },
              {
                address: scriptAddr(adapterHash),
                value: { lovelace: 2_000_000n, assets: {} },
                inlineDatumCbor: slotDatumCbor,
              },
            ],
          },
        ],
      });
      const rowAfterReopen = db.sqlite
        .prepare("SELECT status, slot_utxo_ref, opened_slot FROM position_slots WHERE vault_id = ? AND slot_id = ?")
        .get(VAULT_MANAGED, slotId) as { status: string; slot_utxo_ref: string | null; opened_slot: number };
      assert.equal(rowAfterReopen.status, "open");
      assert.equal(
        rowAfterReopen.slot_utxo_ref,
        `${"37".repeat(32)}#1`,
        "Re-opened 1-hop slot must reset stale slot_utxo_ref and accept the new PositionSlotDatum output",
      );
      assert.equal(rowAfterReopen.opened_slot, slot0 + 37);

      // [P2-L2] pruneFinalizedCheckpoints removes superseded is_checkpoint=1 rows
      await db.pruneFinalizedCheckpoints(1);
      await ingestor.applyBlock({ slot: slot0 + 40, blockHash: "d4".repeat(32), height: 9, transactions: [] });
      await db.pruneFinalizedCheckpoints(1);
      const checkpoints = db.sqlite
        .prepare("SELECT slot FROM block_cursors WHERE is_checkpoint = 1")
        .all() as { slot: number }[];
      assert.equal(checkpoints.length, 1, "Superseded finalized checkpoints must be pruned");
      assert.equal(checkpoints[0]!.slot, slot0 + 37);
    } finally {
      await db.close();
    }
  });
});
