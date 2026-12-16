import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MODE_ASYNC_ENTRY, MODE_ASYNC_EXIT, TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX, bytesToHex, encodePlutusData, encodePlutusDataHex, hexToBytes, utf8ToBytes,
  type Address, type ConfigDatum, type Hash28, type ModuleSet, type PlutusData, type StateDatum,
} from "@cvs/core";
import { CvsClient, type BasisCursor, type RequestDto, type VaultReadResponse } from "@cvs/client";
import {
  decodeOutputReference, decodeStateDatum, encodeConfigDatum, encodeStateDatum, encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS, InMemoryMockTxAdapter, assetKey, bech32Encode, createMockEd25519Keypair,
  decodeConwayTransaction, encodeCardanoAddressHex, encodeConwayTransaction, expectedStateAddress,
  mkValue, shareAssetOf, slotToPosixMs,
  type EvaluatedTx, type TxAdapter, type TxPlan, type Utxo,
} from "@cvs/tx";
import {
  CvsBlockIngestor, CvsIndexerDb, createFetchHandler, createIndexerRouter,
} from "@cvs/indexer";
import {
  FeeCollectorWorker, KeeperRunner, PullOracleNavPublisher, createEd25519CommitteeAttestor,
  type KeeperTelemetryEvent, type KeeperWalletConfig, type ValuationAttestor, type VaultKeeperConfig,
} from "@cvs/keeper";

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const BASE_SLOT = 109_230_400;
const NOW_MS = slotToPosixMs(BigInt(BASE_SLOT), SLOT_CFG);
const NETWORK_DOMAIN = "99".repeat(32);

const H_VID = "aa".repeat(28);
const H_VID_2 = "bb".repeat(28);
const H_VALUATION_VAL = "17".repeat(28);
const VKH_FEE = "32".repeat(28);
const VKH_USER = "31".repeat(28);
const VKH_ATTACKER = "9f".repeat(28);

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
  managedLogic: "2a".repeat(28),
  epochLogic: null,
};

const FEE_ADDR: Address = { paymentCredential: { type: "VerificationKey", hash: VKH_FEE }, stakeCredential: null };
const USER_ADDR: Address = { paymentCredential: { type: "VerificationKey", hash: VKH_USER }, stakeCredential: null };
const ATTACKER_ADDR: Address = { paymentCredential: { type: "VerificationKey", hash: VKH_ATTACKER }, stakeCredential: null };

function makeConfig(opts: {
  vaultId?: Hash28;
  managed?: boolean;
  adminVkh?: Hash28 | null;
  managerVkh?: Hash28 | null;
  maxValuationAgeMs?: bigint;
  maxNavDeviationBps?: bigint;
  managementBps?: bigint;
} = {}): ConfigDatum {
  const vaultId = opts.vaultId ?? H_VID;
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    factoryPolicy: null,
    seed: { transactionId: "01".repeat(32), outputIndex: 0 },
    configVersion: 1n,
    terms: {
      networkDomain: NETWORK_DOMAIN,
      underlying: { kind: "Ada" },
      underlyingCip113: null,
      shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
      accountingProfile: opts.managed
        ? {
            kind: "ManagedVault",
            valuationValidator: H_VALUATION_VAL,
            maxValuationAgeMs: opts.maxValuationAgeMs ?? 600_000n,
            maxNavDeviationBps: opts.maxNavDeviationBps ?? 500n,
            allowedAdapters: [],
          }
        : { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1_000n,
      virtualAssets: 1n,
      maxBacking: null,
      fees: {
        entryBps: 50n,
        exitBps: 25n,
        managementBps: opts.managementBps ?? 0n,
        performanceBps: 0n,
        feeRecipient: FEE_ADDR,
      },
      settlers: { kind: "OpenAnySettler" },
      executionModes: MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
      maxBatch: 8,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: 0n,
      descriptorHash: null,
    },
    modules: MODS,
    governance: {
      admin: opts.adminVkh ? { kind: "Key", vkh: opts.adminVkh } : null,
      pauseAuthority: null,
      manager: opts.managerVkh ? { kind: "Key", vkh: opts.managerVkh } : null,
      metadataAuthority: null,
      timelockDelayMs: 0n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };
}

function makeState(config: ConfigDatum, overrides: Partial<StateDatum> = {}): StateDatum {
  const isManaged = config.terms.accountingProfile.kind === "ManagedVault";
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: config.vaultId,
    configVersion: config.configVersion,
    sequence: 10n,
    idleAssets: 50_000_000n,
    economicSupply: 50_000_000n,
    storageLovelace: 2_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 5_000_000n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: NOW_MS - 60_000n,
      hwmNum: 70_000_001n,
      hwmDen: 50_001_000n,
    },
    managed: isManaged
      ? {
          strategyNonce: 3n,
          deployedValue: 20_000_000n,
          liabilities: 0n,
          navAnchorNum: 65_000_001n,
          navAnchorDen: 50_001_000n,
          positionSlots: [],
        }
      : null,
    epoch: null,
    ...overrides,
  };
}

async function generateCommitteeMember(): Promise<{ pubHex: string; pkcs8Der: Uint8Array; cryptoKey: CryptoKey }> {
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey));
  const pkcs8Der = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", kp.privateKey));
  return { pubHex: bytesToHex(pubRaw), pkcs8Der, cryptoKey: kp.privateKey };
}

async function seedManagedVaultInIndexer(
  ingestor: CvsBlockIngestor,
  config: ConfigDatum,
  state: StateDatum,
  slot: number,
  txId: string,
): Promise<void> {
  const cfgAddr = { paymentCredential: { type: "Script" as const, hash: config.modules.configGuard }, stakeCredential: null };
  const stAddr = expectedStateAddress(config);
  await ingestor.applyBlock({
    slot,
    blockHash: "b1".repeat(32),
    height: 1,
    transactions: [
      {
        txId,
        inputs: [`${config.seed.transactionId}#${config.seed.outputIndex}`],
        outputs: [
          {
            address: cfgAddr,
            value: { lovelace: 2_000_000n, assets: { [`${config.vaultId}.${TOKEN_CONFIG_HEX}`]: 1n } },
            inlineDatumCbor: encodePlutusData(encodeConfigDatum(config)),
          },
          {
            address: stAddr,
            value: { lovelace: state.storageLovelace + state.idleAssets, assets: { [`${config.vaultId}.${TOKEN_STATE_HEX}`]: 1n } },
            inlineDatumCbor: encodePlutusData(encodeStateDatum(state)),
          },
        ],
        mint: {
          [`${config.vaultId}.${TOKEN_CONFIG_HEX}`]: 1n,
          [`${config.vaultId}.${TOKEN_STATE_HEX}`]: 1n,
        },
      },
    ],
  });
}

function makeReadResponse(config: ConfigDatum, state: StateDatum, envCbor?: string | null): VaultReadResponse {
  const stateRef = `${"50".repeat(32)}#0`;
  const configRef = `${"51".repeat(32)}#0`;
  const shareAsset = shareAssetOf(config.vaultId, config.terms.shareProfile);
  const basis: BasisCursor = {
    slot: BASE_SLOT,
    blockHash: "aa".repeat(32),
    stateRef,
    sequence: state.sequence.toString(),
    configVersion: Number(state.configVersion),
    strategyNonce: state.managed ? state.managed.strategyNonce.toString() : "0",
  };
  return {
    vaultId: config.vaultId,
    basis,
    asOfPosixMs: Number(NOW_MS),
    snapshot: {
      basis,
      vault: {
        vaultId: config.vaultId,
        factoryPolicy: null,
        underlyingPolicy: null,
        underlyingName: null,
        shareProfileKind: "cip68_default",
        sharePolicy: shareAsset.kind === "NativeAsset" ? shareAsset.policy : config.vaultId,
        shareAssetName: shareAsset.kind === "NativeAsset" ? shareAsset.name : "",
        accountingProfileKind: config.terms.accountingProfile.kind === "ManagedVault" ? "managed_vault" : "direct_custody",
        status: "active",
      },
      config: {
        configVersion: Number(config.configVersion),
        utxoRef: configRef,
        entryBps: config.terms.fees.entryBps.toString(),
        exitBps: config.terms.fees.exitBps.toString(),
        managementBps: config.terms.fees.managementBps.toString(),
        performanceBps: config.terms.fees.performanceBps.toString(),
        virtualAssets: config.terms.virtualAssets.toString(),
        virtualShares: config.terms.virtualShares.toString(),
        maxBacking: null,
        executionModes: config.terms.executionModes,
        accountingProfile:
          config.terms.accountingProfile.kind === "ManagedVault"
            ? {
                kind: "ManagedVault",
                valuationValidator: config.terms.accountingProfile.valuationValidator,
                maxValuationAgeMs: Number(config.terms.accountingProfile.maxValuationAgeMs),
                maxNavDeviationBps: config.terms.accountingProfile.maxNavDeviationBps.toString(),
              }
            : { kind: "DirectCustody" },
      },
      state: {
        sequence: state.sequence.toString(),
        configVersion: Number(state.configVersion),
        utxoRef: stateRef,
        idleAssets: state.idleAssets.toString(),
        economicSupply: state.economicSupply.toString(),
        storageLovelace: state.storageLovelace.toString(),
        health: state.health.kind === "Closing"
          ? { kind: "Closing", closeAfter: Number(state.health.closeAfter), insolvent: state.health.insolvent }
          : { kind: state.health.kind },
        pause: null,
        fees: state.fees
          ? {
              owedFees: state.fees.owedFees.toString(),
              feeMgmtRem: state.fees.feeMgmtRem.toString(),
              lastFeeTimestamp: Number(state.fees.lastFeeTimestamp),
              hwmNum: state.fees.hwmNum.toString(),
              hwmDen: state.fees.hwmDen.toString(),
            }
          : null,
        managed: state.managed
          ? {
              strategyNonce: state.managed.strategyNonce.toString(),
              deployedValue: state.managed.deployedValue.toString(),
              liabilities: state.managed.liabilities.toString(),
              navAnchorNum: state.managed.navAnchorNum.toString(),
              navAnchorDen: state.managed.navAnchorDen.toString(),
            }
          : null,
        epoch: state.epoch ? { phase: state.epoch.phase, epochId: state.epoch.epochId.toString() } : null,
        stateCbor: encodePlutusDataHex(encodeStateDatum(state)),
      },
    },
    nav: {
      vaultId: config.vaultId,
      basis,
      asOfSlot: BASE_SLOT,
      strategyNonce: basis.strategyNonce,
      provenance: config.terms.accountingProfile.kind === "ManagedVault" ? "pull_oracle" : "direct",
      staleness: { ageMs: 0, maxValuationAgeMs: null, isStale: false },
      totals: { idleAssets: state.idleAssets.toString(), deployedValue: "0", liabilities: "0", netEquity: state.idleAssets.toString() },
      positions: [],
    },
    context: {
      configUtxo: { utxoRef: configRef },
      stateUtxo: {
        utxoRef: stateRef,
        address: encodeCardanoAddressHex(0, expectedStateAddress(config)),
        lovelace: (state.storageLovelace + state.idleAssets).toString(),
        datumCbor: encodePlutusDataHex(encodeStateDatum(state)),
      },
      metadataUtxo: null,
      cip113CustodyUtxos: [],
      referenceScripts: {},
      valuationEnvelopeCbor: envCbor ?? null,
    },
  };
}

describe("@cvs/keeper K3: PullOracleNavPublisher, FeeCollectorWorker & KeeperRunner", () => {
  it("closed-loop E2E against live O2 indexer: WebCrypto Ed25519 committee + HMAC auth -> TTL refresh -> external-UTxO invalidation -> FeeCollectorWorker", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const m0 = await generateCommitteeMember();
    const m1 = await generateCommitteeMember();
    const m2 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [
        { index: 0, privateKeyPkcs8Der: m0.pkcs8Der },
        { index: 2, privateKeyPkcs8Der: m2.cryptoKey },
      ],
    });

    const cfg = makeConfig({ managed: true, managerVkh: keeperKp.vkh, maxValuationAgeMs: 200_000n });
    const st = makeState(cfg);
    const extDepRef = `${"ee".repeat(32)}#0`;
    let curNowMs = NOW_MS;

    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        networkMagic: 1,
        slotConfig: SLOT_CFG,
        trackedVaults: [H_VID],
        trackAllVaults: true,
      });
      await seedManagedVaultInIndexer(ingestor, cfg, st, BASE_SLOT, "a1".repeat(32));

      const router = createIndexerRouter(ingestor, {
        serverVersion: "0.1.0-k3-e2e",
        internalAuth: {
          hmacKeys: { "keeper-1": "super-secret-hmac-key" },
          nowSec: () => Math.floor(Number(curNowMs) / 1000),
        },
        navCommittees: {
          [H_VID]: { threshold: 2, committeePubKeys: [m0.pubHex, m1.pubHex, m2.pubHex] },
        },
        requireCommitteeVerification: true,
      });

      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });
      const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

      const events: KeeperTelemetryEvent[] = [];
      let grossAssets = 22_000_000n;
      let currentExtDepRef = extDepRef;
      const vaultCfg: VaultKeeperConfig = {
        vaultId: H_VID,
        config: cfg,
        nowMs: () => curNowMs,
        navPublisher: {
          calculator: async () => ({
            grossAssets,
            totalLiabilities: 1_000_000n,
            dependsOnUtxos: [currentExtDepRef],
            positions: [{ slotIndex: 0, protocolId: "liqwid", positionType: "supply", assetValue: grossAssets, debtValue: 1_000_000n }],
            // Intentionally request > maxValuationAgeMs to verify clean capping!
            validFromMs: curNowMs,
            validToMs: curNowMs + 999_000n,
          }),
          attestor,
          auth: { hmacSecret: "super-secret-hmac-key", keyId: "keeper-1", timestampSec: Math.floor(Number(curNowMs) / 1000) },
          refreshThresholdRatio: 0.7,
        },
        feeCollector: { enabled: true, mode: "ClaimFeeShares", minFeeCollectAmount: 1_000_000n },
      };

      const publisher = new PullOracleNavPublisher({ client, slotConfig: SLOT_CFG, adapter, onEvent: (e) => events.push(e) });

      // 1. Initial publish -> 201 Created, verified by real O2 HMAC + 2-of-3 Ed25519 committee check!
      const p1 = await publisher.runVault(vaultCfg);
      assert.equal(p1.kind, "submitted");
      assert.equal(p1.mode, "STRATEGY_NONCE");
      assert.equal(p1.basisKey, "3");
      assert.equal(p1.deduplicated, false);

      // 2. Immediate re-run -> skipped ("nav_fresh")
      const p2 = await publisher.runVault(vaultCfg);
      assert.equal(p2.kind, "skipped");
      assert.equal(p2.reason, "nav_fresh");

      // 3. Advance time past refreshThresholdRatio (0.7 * 200_000ms = 140_000ms) -> proactive refresh!
      curNowMs = NOW_MS + 150_000n;
      grossAssets = 23_000_000n;
      const vaultCfgRefresh: VaultKeeperConfig = {
        ...vaultCfg,
        navPublisher: {
          ...vaultCfg.navPublisher!,
          auth: { hmacSecret: "super-secret-hmac-key", keyId: "keeper-1", timestampSec: Math.floor(Number(curNowMs) / 1000) },
        },
      };
      const p3 = await publisher.runVault(vaultCfgRefresh);
      assert.equal(p3.kind, "submitted");
      assert.equal(p3.deduplicated, false);

      // 4. External-UTxO invalidation on chain -> invalidatedAtSlot != null -> immediate republish!
      await ingestor.applyBlock({
        slot: BASE_SLOT + 160,
        blockHash: "b2".repeat(32),
        height: 2,
        transactions: [{ txId: "c2".repeat(32), inputs: [extDepRef], outputs: [] }],
      });
      const navAfterSpend = await client.getNav(H_VID);
      assert.equal(navAfterSpend.staleness.isStale, true);
      assert.equal(navAfterSpend.staleness.invalidatedAtSlot, BASE_SLOT + 160);

      currentExtDepRef = `${"c2".repeat(32)}#0`;
      grossAssets = 21_500_000n;
      const p4 = await publisher.runVault(vaultCfgRefresh);
      assert.equal(p4.kind, "submitted");
      assert.equal(p4.deduplicated, false);

      // 5. Closed-loop FeeCollectorWorker consumes the live O2-served valuationEnvelopeCbor for CheckpointNAV(ClaimFeeShares)!
      const feeWorker = new FeeCollectorWorker({ client, adapter, wallet, onEvent: (e) => events.push(e) });
      const fcRes = await feeWorker.runVault(vaultCfgRefresh);
      assert.equal(fcRes.kind, "submitted");
      assert.equal(fcRes.action, "fee_collected");
      assert.equal(fcRes.mode, "ClaimFeeShares");
      assert.equal(adapter.submitted.length, 1);

      const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), { strictCanonical: true });
      const feeOut = decoded.body.outputs[1]!;
      assert.deepEqual(feeOut.address, FEE_ADDR);
      assert.ok(feeOut.inlineDatum !== null);
      const tagRef = decodeOutputReference(feeOut.inlineDatum);
      assert.equal(tagRef.transactionId, "a1".repeat(32));
      assert.equal(tagRef.outputIndex, 1);
      assert.ok(events.some((e) => e.type === "nav_published"));
      assert.ok(events.some((e) => e.type === "fee_collected" && e.mode === "ClaimFeeShares"));
    } finally {
      await db.close();
    }
  });

  it("PullOracleNavPublisher switches automatically to Mode 3 (EPOCH_ID) during EpochSealed/EpochRealizing and fails closed on null/throwing calculator", async () => {
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    const cfg = makeConfig({ managed: true });
    const sealedState = makeState(cfg, {
      epoch: {
        epochId: 7n,
        phase: "EpochSealed",
        sealedAt: NOW_MS - 30_000n,
        sealedSequence: 10n,
        readyAt: null,
        lockedEpochX: 0n,
        lockedEpochY: 0n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n,
        fillNumerator: 1n,
        fillDenominator: 1n,
        settledDeposits: 0n,
        settledRedemptions: 0n,
      },
    });

    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        networkMagic: 1,
        slotConfig: SLOT_CFG,
        trackedVaults: [H_VID],
        trackAllVaults: true,
      });
      await seedManagedVaultInIndexer(ingestor, cfg, sealedState, BASE_SLOT, "a2".repeat(32));
      const router = createIndexerRouter(ingestor, {
        internalAuth: { bearerTokens: ["mode3-token"] },
        navCommittees: { [H_VID]: { threshold: 1, committeePubKeys: [m0.pubHex] } },
        requireCommitteeVerification: true,
      });
      let postCalls = 0;
      const baseFetch = createFetchHandler(router);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async (input, init) => {
          if (String(input).includes("/v1/internal/nav-snapshots")) postCalls += 1;
          return baseFetch(input, init);
        },
      });
      const events: KeeperTelemetryEvent[] = [];
      const publisher = new PullOracleNavPublisher({ client, slotConfig: SLOT_CFG, onEvent: (e) => events.push(e) });

      // Fail-closed 1: calculator returns null -> skipped, 0 POSTs (never 0n!)
      const nullRes = await publisher.runVault({
        vaultId: H_VID,
        config: cfg,
        nowMs: () => NOW_MS,
        navPublisher: { calculator: async () => null, attestor, auth: { bearerToken: "mode3-token" } },
      });
      assert.equal(nullRes.kind, "skipped");
      assert.equal(nullRes.reason, "calculator_returned_null");
      assert.equal(postCalls, 0);

      // Fail-closed 2: calculator throws -> error, 0 POSTs (never 0n!)
      const errRes = await publisher.runVault({
        vaultId: H_VID,
        config: cfg,
        nowMs: () => NOW_MS,
        navPublisher: {
          calculator: async () => { throw new Error("upstream price feed down"); },
          attestor,
          auth: { bearerToken: "mode3-token" },
        },
      });
      assert.equal(errRes.kind, "error");
      assert.match(errRes.error ?? "", /upstream price feed down/);
      assert.equal(postCalls, 0);
      assert.ok(events.some((e) => e.type === "nav_error"));

      // Mode 3 automatic EpochSealed publication verified by real O2 committee check!
      const mode3Res = await publisher.runVault({
        vaultId: H_VID,
        config: cfg,
        nowMs: () => NOW_MS,
        navPublisher: {
          calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 500_000n }),
          attestor,
          auth: { bearerToken: "mode3-token" },
        },
      });
      assert.equal(mode3Res.kind, "submitted");
      assert.equal(mode3Res.mode, "EPOCH_ID");
      assert.equal(mode3Res.basisKey, "7:10:3");
      assert.equal(postCalls, 1);
    } finally {
      await db.close();
    }
  });

  it("FeeCollectorWorker handles DirectCustody ClaimUnderlying/ClaimFeeShares, ManagedVault permissionless CB & Insolvency downgrades, and zero-oracle ClaimUnderlying", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    const runScenario = async (
      cfg: ConfigDatum,
      st: StateDatum,
      feeCfg: VaultKeeperConfig["feeCollector"],
      envCbor?: string | null,
    ) => {
      const readRes = makeReadResponse(cfg, st, envCbor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
      });
      const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      const events: KeeperTelemetryEvent[] = [];
      const worker = new FeeCollectorWorker({ client, adapter, wallet, onEvent: (e) => events.push(e) });
      const res = await worker.runVault({ vaultId: cfg.vaultId, config: cfg, nowMs: () => NOW_MS, feeCollector: feeCfg });
      return { res, adapter, events };
    };

    // 1. DirectCustody ClaimUnderlying (permissionless)
    const dcCfg = makeConfig({ managed: false });
    const dcSt = makeState(dcCfg);
    const r1 = await runScenario(dcCfg, dcSt, { enabled: true, mode: "ClaimUnderlying", minFeeCollectAmount: 1_000_000n });
    assert.equal(r1.res.kind, "submitted");
    assert.equal(r1.res.mode, "ClaimUnderlying");

    // 2. DirectCustody ClaimFeeShares (authorized)
    const dcAuthCfg = makeConfig({ managed: false, managerVkh: keeperKp.vkh });
    const r2 = await runScenario(dcAuthCfg, makeState(dcAuthCfg), { enabled: true, mode: "ClaimFeeShares", minFeeCollectAmount: 1_000_000n });
    assert.equal(r2.res.kind, "submitted");
    assert.equal(r2.res.mode, "ClaimFeeShares");

    // 3. ManagedVault zero-oracle permissionless ClaimUnderlying (NO valuationEnvelopeCbor, NO admin/manager!)
    const mvOpenCfg = makeConfig({ managed: true, adminVkh: null, managerVkh: null });
    const r3 = await runScenario(mvOpenCfg, makeState(mvOpenCfg), { enabled: true, mode: "ClaimUnderlying", minFeeCollectAmount: 1_000_000n }, null);
    assert.equal(r3.res.kind, "submitted");
    assert.equal(r3.res.mode, "ClaimUnderlying");

    // 4. ManagedVault permissionless CB breach downgrade (Healthy -> Impaired, no manager/admin!)
    const mvCbEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mvOpenCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 5_000_000n, // huge drawdown vs anchor 65M -> trips 500bps CB!
        totalLiabilities: 0n,
        netEquity: 5_000_000n,
      },
      { vaultId: mvOpenCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mvOpenCfg, makeState(mvOpenCfg)).snapshot!.config },
    );
    const r4 = await runScenario(mvOpenCfg, makeState(mvOpenCfg), { enabled: true, mode: "ClaimUnderlying" }, mvCbEnv);
    assert.equal(r4.res.kind, "submitted");
    assert.equal(r4.res.action, "safety_checkpoint");
    assert.equal(r4.res.safetyReason, "circuit_breaker");
    const cbDec = decodeConwayTransaction(hexToBytes(r4.adapter.submitted[0]!.txHex), { strictCanonical: true });
    assert.equal(decodeStateDatum(cbDec.body.outputs[0]!.inlineDatum!).health.kind, "Impaired");

    // 5. ManagedVault permissionless Insolvency downgrade (Healthy -> Insolvent, no manager/admin!)
    const mvInsEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mvOpenCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 1_000_000n,
        totalLiabilities: 60_000_000n, // netEquity = -59M -> eHold0 < 0!
        netEquity: -59_000_000n,
      },
      { vaultId: mvOpenCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mvOpenCfg, makeState(mvOpenCfg)).snapshot!.config },
    );
    const r5 = await runScenario(mvOpenCfg, makeState(mvOpenCfg), { enabled: true, mode: "ClaimUnderlying" }, mvInsEnv);
    assert.equal(r5.res.kind, "submitted");
    assert.equal(r5.res.action, "safety_checkpoint");
    assert.equal(r5.res.safetyReason, "insolvency");
    const insDec = decodeConwayTransaction(hexToBytes(r5.adapter.submitted[0]!.txHex), { strictCanonical: true });
    const insNext = decodeStateDatum(insDec.body.outputs[0]!.inlineDatum!);
    assert.equal(insNext.health.kind, "Insolvent");
    assert.equal(insNext.fees?.owedFees, 0n);
  });

  it("FeeCollectorWorker rejects tampered feeRecipient address or stripped anti-double-satisfaction datum tag in Conway CBOR BEFORE signTx", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeConfig({ managed: false });
    const st = makeState(cfg);
    const readRes = makeReadResponse(cfg, st);
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
    });

    for (const tamperKind of ["spoof_address", "strip_datum_tag", "reduce_amount"] as const) {
      const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      let signCalled = false;
      const evilAdapter: TxAdapter = {
        name: "evil-mock",
        getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
        getProtocolParameters: () => baseAdapter.getProtocolParameters(),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          const ev = await baseAdapter.buildAndEvaluate(plan);
          const dec = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
          const tamperedOutputs = dec.body.outputs.map((o, idx) =>
            idx === 1
              ? {
                  address: tamperKind === "spoof_address" ? ATTACKER_ADDR : o.address,
                  value:
                    tamperKind === "reduce_amount"
                      ? { lovelace: o.value.lovelace - 1_000_000n, assets: o.value.assets }
                      : o.value,
                  datum: tamperKind === "strip_datum_tag" ? null : o.inlineDatum,
                }
              : { address: o.address, value: o.value, datum: o.inlineDatum },
          );
          const rebuilt = encodeConwayTransaction({
            body: {
              networkId: dec.body.networkId ?? 0,
              inputs: dec.body.inputs,
              referenceInputs: dec.body.referenceInputs,
              outputs: tamperedOutputs,
              feeLovelace: dec.body.feeLovelace,
              ttl: dec.body.ttl,
              validityIntervalStart: dec.body.validityIntervalStart,
              withdrawals: dec.body.withdrawals.map((w) => ({ credential: w.credential, lovelace: w.lovelace })),
              collateralInputs: dec.body.collateralInputs,
              collateralReturn: dec.body.collateralReturn
                ? { address: dec.body.collateralReturn.address, value: dec.body.collateralReturn.value, datum: null }
                : null,
              totalCollateral: dec.body.totalCollateral,
              requiredSigners: dec.body.requiredSigners,
            },
            witnessSet: {
              redeemers: dec.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })),
            },
          });
          return { ...ev, txHex: rebuilt.txHex, txBodyHex: rebuilt.txBodyHex, txBodyHash: rebuilt.txBodyHash };
        },
        async signTx(ev) {
          signCalled = true;
          return baseAdapter.signTx(ev);
        },
        submitTx: (s) => baseAdapter.submitTx(s),
      };

      const worker = new FeeCollectorWorker({ client, adapter: evilAdapter, wallet });
      const res = await worker.runVault({ vaultId: cfg.vaultId, config: cfg, nowMs: () => NOW_MS, feeCollector: { enabled: true, mode: "ClaimUnderlying" } });
      assert.equal(res.kind, "error", `Expected fail-closed error for ${tamperKind}`);
      assert.match(res.error ?? "", /FeeCollector CBOR verification failed/);
      assert.equal(signCalled, false, `signTx MUST NOT be called when ${tamperKind} is detected`);
    }
  });

  it("KeeperRunner enforces exact tick order, skips FeeCollector when SettleBatch spent stateUtxo, respects claimsOnly, and preserves backward compatibility", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    const cfg1 = makeConfig({ vaultId: H_VID, managed: true });
    const st1 = makeState(cfg1);
    const cfg2 = makeConfig({ vaultId: H_VID_2, managed: false });
    const st2 = makeState(cfg2);

    const openReqV1: RequestDto = {
      requestRef: `${"61".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: bech32Encode("addr_test", hexToBytes(encodeCardanoAddressHex(0, USER_ADDR))),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "13000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "10000000",
        minimumOutput: "1",
        receiver: bech32Encode("addr_test", hexToBytes(encodeCardanoAddressHex(0, USER_ADDR))),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const callOrder: string[] = [];
    let publishedEnvV1: string | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const tip = { slot: BASE_SLOT, blockHash: "aa".repeat(32) };
      if (url.pathname === "/v1/internal/nav-snapshots") {
        callOrder.push("nav-publisher");
        const body = JSON.parse(String(init?.body)) as { envelopeCbor: string; basisKind: string; basisKey: string; asOfSlot: number };
        publishedEnvV1 = body.envelopeCbor;
        return new Response(
          JSON.stringify({ id: 1, vaultId: H_VID, basisKind: body.basisKind, basisKey: body.basisKey, asOfSlot: body.asOfSlot, deduplicated: false, dependsOnUtxosCount: 0, createdAt: "2026-01-01T00:00:00Z" }),
          { status: 201 },
        );
      }
      if (url.pathname === `/v1/vaults/${H_VID}/requests`) {
        callOrder.push(callOrder.includes("claims") ? "recovery:v1" : "settler:v1");
        return new Response(JSON.stringify({ items: [openReqV1], nextCursor: null, tip }), { status: 200 });
      }
      if (url.pathname === `/v1/vaults/${H_VID_2}/requests`) {
        callOrder.push(callOrder.includes("claims") ? "recovery:v2" : "settler:v2");
        return new Response(JSON.stringify({ items: [], nextCursor: null, tip }), { status: 200 });
      }
      if (url.pathname.endsWith("/claims")) {
        if (!callOrder.includes("claims")) callOrder.push("claims");
        return new Response(JSON.stringify({ items: [], nextCursor: null, tip }), { status: 200 });
      }
      if (url.pathname === `/v1/vaults/${H_VID}/read`) {
        return new Response(JSON.stringify(makeReadResponse(cfg1, st1, publishedEnvV1)), { status: 200 });
      }
      if (url.pathname === `/v1/vaults/${H_VID_2}/read`) {
        callOrder.push("fee-collector:v2");
        return new Response(JSON.stringify(makeReadResponse(cfg2, st2)), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new CvsClient({ baseUrl: "http://indexer.local", fetchFn: mockFetch });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const vaults: VaultKeeperConfig[] = [
      {
        vaultId: H_VID,
        config: cfg1,
        nowMs: () => NOW_MS,
        navPublisher: {
          calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
          attestor,
          auth: { bearerToken: "runner-tok" },
        },
        feeCollector: { enabled: true, mode: "ClaimUnderlying" },
      },
      {
        vaultId: H_VID_2,
        config: cfg2,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "ClaimUnderlying" },
      },
    ];

    // 1. Full tick with enableFeeCollector: true -> exact order + V1 fee-collector skipped after settler spent stateUtxo!
    const runner = new KeeperRunner({ client, adapter, wallet, vaults, enableFeeCollector: true, nowMs: () => NOW_MS });
    const tick = await runner.runOnce();
    assert.equal(tick.navPublished, 1);
    assert.equal(tick.settled.find((s) => s.vaultId === H_VID)?.kind, "submitted");
    assert.equal(tick.feeCollections.find((f) => f.vaultId === H_VID)?.kind, "skipped");
    assert.equal(tick.feeCollections.find((f) => f.vaultId === H_VID)?.reason, "state_utxo_spent_by_settler");
    assert.equal(tick.feeCollections.find((f) => f.vaultId === H_VID_2)?.kind, "submitted");
    assert.equal(tick.feesCollected, 1);
    assert.deepEqual(callOrder, ["nav-publisher", "settler:v1", "settler:v2", "claims", "recovery:v1", "recovery:v2", "fee-collector:v2"]);

    // 2. claimsOnly: true -> neither nav-publisher nor fee-collector runs!
    callOrder.length = 0;
    publishedEnvV1 = null;
    const claimsOnlyRunner = new KeeperRunner({ client, adapter, wallet, vaults, claimsOnly: true, enableFeeCollector: true, enableNavPublisher: true, nowMs: () => NOW_MS });
    const claimsTick = await claimsOnlyRunner.runOnce();
    assert.equal(claimsTick.navPublished, 0);
    assert.equal(claimsTick.feesCollected, 0);
    assert.deepEqual(callOrder, ["claims"]);

    // 3. Backward compatibility: enableFeeCollector omitted (false) -> FeeCollector never runs!
    callOrder.length = 0;
    const compatRunner = new KeeperRunner({ client, adapter, wallet, vaults: [vaults[1]!], nowMs: () => NOW_MS });
    const compatTick = await compatRunner.runOnce();
    assert.equal(compatTick.feesCollected, 0);
    assert.equal(compatTick.feeCollections.length, 0);
    assert.ok(!callOrder.includes("fee-collector:v2"));
  });

  it("FeeCollectorWorker retries CvsBasisMismatchError via refreshPinnedExpectedBasis, gates unauthorized ClaimFeeShares, and honors checkpointIntervalMs", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    // 1. Unauthorized DirectCustody ClaimFeeShares skips cleanly
    const otherAdminCfg = makeConfig({ managed: false, adminVkh: VKH_USER });
    const otherAdminRead = makeReadResponse(otherAdminCfg, makeState(otherAdminCfg));
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const unauthClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(otherAdminRead), { status: 200 }),
    });
    const worker1 = new FeeCollectorWorker({ client: unauthClient, adapter, wallet });
    const unauthRes = await worker1.runVault({
      vaultId: otherAdminCfg.vaultId,
      config: otherAdminCfg,
      nowMs: () => NOW_MS,
      feeCollector: { enabled: true, mode: "ClaimFeeShares" },
    });
    assert.equal(unauthRes.kind, "skipped");
    assert.equal(unauthRes.reason, "fee_collector_not_authorized");

    // 2. CvsBasisMismatchError retry succeeds on 2nd attempt
    const dcCfg = makeConfig({ managed: false });
    const dcSt = makeState(dcCfg, { sequence: 11n });
    const dcRead = makeReadResponse(dcCfg, dcSt);
    let readAttempts = 0;
    const retryEvents: KeeperTelemetryEvent[] = [];
    const retryClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => {
        readAttempts += 1;
        if (readAttempts === 1) {
          return new Response(
            JSON.stringify({
              error: "BASIS_MISMATCH",
              expectedBasis: { sequence: "10" },
              currentBasis: dcRead.basis,
            }),
            { status: 409 },
          );
        }
        return new Response(JSON.stringify(dcRead), { status: 200 });
      },
    });
    const worker2 = new FeeCollectorWorker({ client: retryClient, adapter, wallet, onEvent: (e) => retryEvents.push(e) });
    const retryRes = await worker2.runVault(
      { vaultId: dcCfg.vaultId, config: dcCfg, nowMs: () => NOW_MS, feeCollector: { enabled: true, mode: "ClaimUnderlying" } },
      { expectedBasis: { sequence: "10" } },
    );
    assert.equal(retryRes.kind, "submitted");
    assert.equal(readAttempts, 2);
    assert.ok(retryEvents.some((e) => e.type === "basis_conflict_retry"));

    // 3. ManagedVault CheckpointOnly honors checkpointIntervalMs
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });
    const mvCfg = makeConfig({ managed: true, managerVkh: keeperKp.vkh });
    const mvSt = makeState(mvCfg);
    const mvEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mvCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 20_000_000n,
        totalLiabilities: 0n,
        netEquity: 20_000_000n,
      },
      { vaultId: mvCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mvCfg, mvSt).snapshot!.config },
    );
    const mvRead = makeReadResponse(mvCfg, mvSt, mvEnv);
    const mvClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(mvRead), { status: 200 }),
    });
    const mvWorker = new FeeCollectorWorker({ client: mvClient, adapter, wallet });
    const tooEarly = await mvWorker.runVault({
      vaultId: mvCfg.vaultId,
      config: mvCfg,
      nowMs: () => NOW_MS,
      feeCollector: { enabled: true, mode: "CheckpointOnly", checkpointIntervalMs: 300_000n },
    });
    assert.equal(tooEarly.kind, "skipped");
    assert.equal(tooEarly.reason, "checkpoint_interval_not_elapsed");

    const due = await mvWorker.runVault({
      vaultId: mvCfg.vaultId,
      config: mvCfg,
      nowMs: () => NOW_MS,
      feeCollector: { enabled: true, mode: "CheckpointOnly", checkpointIntervalMs: 30_000n },
    });
    assert.equal(due.kind, "submitted");
    assert.equal(due.mode, "CheckpointOnly");
  });

  it("H1: FeeCollectorWorker rejects feeTopupLovelace siphoning, external input recycling, and keeper-owned token/fee-share recycling BEFORE signTx", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const rebuildWithOutputsAndInputs = (
      ev: EvaluatedTx,
      outputs: { address: Address; value: { lovelace: bigint; assets: Readonly<Record<string, bigint>> }; datum: PlutusData | null }[],
      extraInputs: readonly Utxo[] = [],
    ): EvaluatedTx => {
      const dec = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
      const allInputs = [...dec.body.inputs, ...extraInputs.map((i) => i.ref)];
      const mintByPolicy = new Map<string, Record<string, bigint>>();
      for (const [k, qty] of Object.entries(dec.body.mint)) {
        const dot = k.indexOf(".");
        const policy = dot >= 0 ? k.slice(0, dot) : k;
        const name = dot >= 0 ? k.slice(dot + 1) : "";
        const entry = mintByPolicy.get(policy) ?? {};
        entry[name] = qty;
        mintByPolicy.set(policy, entry);
      }
      const mints = [...mintByPolicy.entries()].map(([policy, tokens]) => ({ policy, tokens }));
      const rebuilt = encodeConwayTransaction({
        body: {
          networkId: dec.body.networkId ?? 0,
          inputs: allInputs,
          referenceInputs: dec.body.referenceInputs,
          outputs,
          feeLovelace: dec.body.feeLovelace,
          ttl: dec.body.ttl,
          validityIntervalStart: dec.body.validityIntervalStart,
          ...(mints.length > 0 ? { mints } : {}),
          withdrawals: dec.body.withdrawals.map((w) => ({ credential: w.credential, lovelace: w.lovelace })),
          collateralInputs: dec.body.collateralInputs,
          collateralReturn: dec.body.collateralReturn
            ? { address: dec.body.collateralReturn.address, value: dec.body.collateralReturn.value, datum: null }
            : null,
          totalCollateral: dec.body.totalCollateral,
          requiredSigners: dec.body.requiredSigners,
        },
        witnessSet: {
          redeemers: dec.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })),
        },
      });
      return {
        ...ev,
        txHex: rebuilt.txHex,
        txBodyHex: rebuilt.txBodyHex,
        txBodyHash: rebuilt.txBodyHash,
        sortedInputs: [...ev.sortedInputs, ...extraInputs],
      };
    };

    // 1. feeTopupLovelace siphoning on external feeRecipient during ClaimFeeShares
    {
      const cfg = makeConfig({ managed: false, managerVkh: keeperKp.vkh });
      const st = makeState(cfg);
      const readRes = makeReadResponse(cfg, st);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
      });
      const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      let signCalled = false;
      const siphonAdapter: TxAdapter = {
        name: "siphon-topup",
        getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
        getProtocolParameters: () => baseAdapter.getProtocolParameters(),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          const ev = await baseAdapter.buildAndEvaluate(plan);
          const dec = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
          const outputs = dec.body.outputs.map((o, idx) =>
            idx === 1
              ? { address: o.address, value: { lovelace: o.value.lovelace - 1_000_000n, assets: o.value.assets }, datum: o.inlineDatum }
              : { address: o.address, value: o.value, datum: o.inlineDatum },
          );
          // Siphon 1 ADA from keeper's 2 ADA token fee output top-up to attacker!
          outputs.push({ address: ATTACKER_ADDR, value: { lovelace: 1_000_000n, assets: {} }, datum: null });
          return rebuildWithOutputsAndInputs(ev, outputs);
        },
        async signTx(ev) {
          signCalled = true;
          return baseAdapter.signTx(ev);
        },
        submitTx: (s) => baseAdapter.submitTx(s),
      };
      const worker = new FeeCollectorWorker({ client, adapter: siphonAdapter, wallet });
      const res = await worker.runVault({
        vaultId: cfg.vaultId,
        config: cfg,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "ClaimFeeShares" },
      });
      assert.equal(res.kind, "error");
      assert.match(res.error ?? "", /FeeCollector CBOR verification failed/);
      assert.equal(signCalled, false);
    }

    // 2. External feeRecipient input recycling (tagged output carries 5M, but 5M spent from FEE_ADDR!)
    {
      const cfg = makeConfig({ managed: false });
      const st = makeState(cfg);
      const readRes = makeReadResponse(cfg, st);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
      });
      const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      let signCalled = false;
      const recycleExternalAdapter: TxAdapter = {
        name: "recycle-external-fee",
        getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
        getProtocolParameters: () => baseAdapter.getProtocolParameters(),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          const ev = await baseAdapter.buildAndEvaluate(plan);
          const dec = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
          const outputs = [
            ...dec.body.outputs.map((o) => ({ address: o.address, value: o.value, datum: o.inlineDatum })),
            { address: ATTACKER_ADDR, value: { lovelace: 5_000_000n, assets: {} }, datum: null },
          ];
          const stolenFeeUtxo = {
            ref: { transactionId: "77".repeat(32), outputIndex: 0 },
            address: FEE_ADDR,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          return rebuildWithOutputsAndInputs(ev, outputs, [stolenFeeUtxo]);
        },
        async signTx(ev) {
          signCalled = true;
          return baseAdapter.signTx(ev);
        },
        submitTx: (s) => baseAdapter.submitTx(s),
      };
      const worker = new FeeCollectorWorker({ client, adapter: recycleExternalAdapter, wallet });
      const res = await worker.runVault({
        vaultId: cfg.vaultId,
        config: cfg,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "ClaimUnderlying" },
      });
      assert.equal(res.kind, "error");
      assert.match(res.error ?? "", /net feeRecipient/);
      assert.equal(signCalled, false);
    }

    // 3. Keeper-owned feeRecipient token/fee-share recycling theft (feeOwned === true)
    {
      const baseCfg = makeConfig({ managed: false, managerVkh: keeperKp.vkh });
      const cfg: ConfigDatum = {
        ...baseCfg,
        terms: { ...baseCfg.terms, fees: { ...baseCfg.terms.fees, feeRecipient: keeperAddr } },
      };
      const st = makeState(cfg);
      const readRes = makeReadResponse(cfg, st);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
      });
      const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
      assert.equal(shareAsset.kind, "NativeAsset");
      const shareKey = assetKey(shareAsset.policy, shareAsset.name).toLowerCase();

      const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      let signCalled = false;
      const recycleSharesAdapter: TxAdapter = {
        name: "recycle-keeper-shares",
        getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
        getProtocolParameters: () => baseAdapter.getProtocolParameters(),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          const ev = await baseAdapter.buildAndEvaluate(plan);
          const dec = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
          const feeOut = dec.body.outputs[1]!;
          const mintedShares = feeOut.value.assets[shareKey] ?? 0n;
          assert.ok(mintedShares > 0n);
          // Spend keeper's existing share UTxO and redirect the newly minted feeShares to attacker,
          // so tagged keeperAddr output still holds mintedShares while keeper userNetDeltas[shareKey] == 0n!
          const keeperExistingShares = {
            ref: { transactionId: "88".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(2_000_000n, { [shareKey]: mintedShares }),
            datum: null,
            referenceScriptHash: null,
          };
          const outputs = [
            ...dec.body.outputs.map((o) => ({ address: o.address, value: o.value, datum: o.inlineDatum })),
            { address: ATTACKER_ADDR, value: mkValue(2_000_000n, { [shareKey]: mintedShares }), datum: null },
          ];
          // Give keeper back the 2M ADA from keeperExistingShares so ADA delta stays valid
          outputs[outputs.length - 2] = {
            ...outputs[outputs.length - 2]!,
            value: {
              lovelace: outputs[outputs.length - 2]!.value.lovelace + 2_000_000n,
              assets: outputs[outputs.length - 2]!.value.assets,
            },
          };
          // Deduct 2M from the attacker output so tx balances isn't needed by mock, keep keeper ADA delta >= -fee
          outputs[outputs.length - 1] = {
            address: ATTACKER_ADDR,
            value: mkValue(1_500_000n, { [shareKey]: mintedShares }),
            datum: null,
          };
          return rebuildWithOutputsAndInputs(ev, outputs, [keeperExistingShares]);
        },
        async signTx(ev) {
          signCalled = true;
          return baseAdapter.signTx(ev);
        },
        submitTx: (s) => baseAdapter.submitTx(s),
      };

      const worker = new FeeCollectorWorker({ client, adapter: recycleSharesAdapter, wallet });
      const res = await worker.runVault({
        vaultId: cfg.vaultId,
        config: cfg,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "ClaimFeeShares" },
      });
      assert.equal(res.kind, "error");
      assert.match(res.error ?? "", /keeper-owned feeRecipient net asset delta/);
      assert.equal(signCalled, false);

      // 4. Legitimate keeper-owned feeRecipient (both ADA ClaimUnderlying and ClaimFeeShares) succeeds cleanly!
      const okWorker = new FeeCollectorWorker({ client, adapter: baseAdapter, wallet });
      const okShares = await okWorker.runVault({
        vaultId: cfg.vaultId,
        config: cfg,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "ClaimFeeShares" },
      });
      assert.equal(okShares.kind, "submitted");
      const okAda = await okWorker.runVault({
        vaultId: cfg.vaultId,
        config: cfg,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "ClaimUnderlying" },
      });
      assert.equal(okAda.kind, "submitted");
    }
  });

  it("H2: PullOracleNavPublisher anchors validFromMs to slot start & lagging tip, skips when tip lag >= ttl, caps asOfSlot to tip, and enforces provenance parity", async () => {
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });
    const cfg = makeConfig({ managed: true, maxValuationAgeMs: 200_000n });
    const st = makeState(cfg);

    // 1. Non-slot-aligned wall-clock now (NOW_MS + 750n) -> validFrom anchored to slot start NOW_MS
    let postedBody: Record<string, unknown> | null = null;
    const readAligned = makeReadResponse(cfg, st, null);
    const mockClient = (readObj: VaultReadResponse) =>
      new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/internal/nav-snapshots") {
            postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return new Response(
              JSON.stringify({
                id: 1,
                vaultId: cfg.vaultId,
                basisKind: postedBody["basisKind"],
                basisKey: postedBody["basisKey"],
                asOfSlot: postedBody["asOfSlot"],
                deduplicated: false,
                dependsOnUtxosCount: 0,
                createdAt: "2026-01-01T00:00:00Z",
              }),
              { status: 201 },
            );
          }
          return new Response(JSON.stringify(readObj), { status: 200 });
        },
      });

    const pub1 = new PullOracleNavPublisher({ client: mockClient(readAligned), slotConfig: SLOT_CFG });
    const res1 = await pub1.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS + 750n,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
        attestor,
        auth: { bearerToken: "tok" },
        ttlMs: 120_000n,
      },
    });
    assert.equal(res1.kind, "submitted");
    assert.equal(postedBody!["validFrom"], NOW_MS.toString());
    assert.equal(postedBody!["validTo"], (NOW_MS + 120_000n).toString());
    assert.equal(postedBody!["asOfSlot"], BASE_SLOT);
    assert.equal(postedBody!["provenance"], "pull_oracle");

    // 2. Lagging indexer tip (30s behind wall clock, nav.asOfSlot > basis.slot) -> anchored to tip, asOfSlot capped to basis.slot
    postedBody = null;
    const laggingRead: VaultReadResponse = {
      ...readAligned,
      basis: { ...readAligned.basis, slot: BASE_SLOT - 30 },
      asOfPosixMs: Number(NOW_MS - 30_000n),
      nav: { ...readAligned.nav!, asOfSlot: BASE_SLOT + 50 },
    };
    const pub2 = new PullOracleNavPublisher({ client: mockClient(laggingRead), slotConfig: SLOT_CFG });
    const res2 = await pub2.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS + 500n,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
        attestor,
        auth: { bearerToken: "tok" },
        ttlMs: 120_000n,
      },
    });
    assert.equal(res2.kind, "submitted");
    assert.equal(postedBody!["validFrom"], (NOW_MS - 30_000n).toString());
    assert.equal(postedBody!["validTo"], (NOW_MS + 90_000n).toString());
    assert.equal(postedBody!["asOfSlot"], BASE_SLOT - 30);

    // 3. Severe indexer tip lag (>= ttl) -> skip cleanly with indexer_tip_lag_exceeds_ttl without attesting/posting
    let attestorCalls = 0;
    const severeLagRead: VaultReadResponse = {
      ...readAligned,
      basis: { ...readAligned.basis, slot: BASE_SLOT - 150 },
      asOfPosixMs: Number(NOW_MS - 150_000n),
    };
    const pub3 = new PullOracleNavPublisher({ client: mockClient(severeLagRead), slotConfig: SLOT_CFG });
    const res3 = await pub3.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
        attestor: async (cl, ctx) => {
          attestorCalls += 1;
          return attestor(cl, ctx);
        },
        auth: { bearerToken: "tok" },
        ttlMs: 120_000n,
      },
    });
    assert.equal(res3.kind, "skipped");
    assert.equal(res3.reason, "indexer_tip_lag_exceeds_ttl");
    assert.equal(attestorCalls, 0);

    // 4. Mismatched explicit provenance fails fast BEFORE calling attestor
    const pub4 = new PullOracleNavPublisher({ client: mockClient(readAligned), slotConfig: SLOT_CFG });
    const res4 = await pub4.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n, provenance: "epoch_attested" }),
        attestor: async (cl, ctx) => {
          attestorCalls += 1;
          return attestor(cl, ctx);
        },
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(res4.kind, "error");
    assert.match(res4.error ?? "", /Invalid provenance/);
    assert.equal(attestorCalls, 0);
  });

  it("H3: FeeCollectorWorker selects adminAuth (not managerAuth) on dual-role vault CB breach checkpoint", async () => {
    const managerKp = await createMockEd25519Keypair();
    const adminKp = await createMockEd25519Keypair();
    const managerAddr: Address = { paymentCredential: { type: "VerificationKey", hash: managerKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: managerAddr,
      settlerRewardAddress: managerAddr,
      userCredentials: [managerAddr.paymentCredential, { type: "VerificationKey", hash: adminKp.vkh }],
      auth: [
        { kind: "Key", vkh: managerKp.vkh },
        { kind: "Key", vkh: adminKp.vkh },
      ],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });
    const cfg = makeConfig({ managed: true, managerVkh: managerKp.vkh, adminVkh: adminKp.vkh });
    const st = makeState(cfg, { health: { kind: "Impaired" } });
    const cbEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: cfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 5_000_000n, // huge drawdown -> CB breach
        totalLiabilities: 0n,
        netEquity: 5_000_000n,
      },
      { vaultId: cfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(cfg, st).snapshot!.config },
    );
    const readRes = makeReadResponse(cfg, st, cbEnv);
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [managerKp, adminKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker = new FeeCollectorWorker({ client, adapter, wallet });
    const res = await worker.runVault(
      {
        vaultId: cfg.vaultId,
        config: cfg,
        nowMs: () => NOW_MS,
        feeCollector: { enabled: true, mode: "CheckpointOnly", allowPermissionlessSafetyDowngrade: false },
      },
      { forceCheckpoint: true },
    );
    assert.equal(res.kind, "submitted");
    assert.equal(res.mode, "CheckpointOnly");
    const dec = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), { strictCanonical: true });
    assert.ok(
      dec.body.requiredSigners.some((s) => s.toLowerCase() === adminKp.vkh.toLowerCase()),
      "CB breach checkpoint on dual-role vault MUST include adminKp.vkh in requiredSigners",
    );
  });

  it("M1: Strict opt-in VaultFeeCollectorConfig.enabled isolates multi-vault Runner and direct FeeCollectorWorker", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const H_VID_3 = "cc".repeat(28);
    const cfg1 = makeConfig({ vaultId: H_VID, managed: false });
    const cfg2 = makeConfig({ vaultId: H_VID_2, managed: false });
    const cfg3 = makeConfig({ vaultId: H_VID_3, managed: false });
    const reads = new Map<string, VaultReadResponse>([
      [H_VID, makeReadResponse(cfg1, makeState(cfg1))],
      [H_VID_2, makeReadResponse(cfg2, makeState(cfg2))],
      [H_VID_3, makeReadResponse(cfg3, makeState(cfg3))],
    ]);
    const readVaults: string[] = [];
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        const m = /^\/v1\/vaults\/([0-9a-f]{56})\/read$/.exec(url.pathname);
        if (m) {
          readVaults.push(m[1]!);
          return new Response(JSON.stringify(reads.get(m[1]!)), { status: 200 });
        }
        return new Response(JSON.stringify({ items: [], nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
      },
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

    // Direct worker rejects omitted feeCollector and omitted enabled
    const worker = new FeeCollectorWorker({ client, adapter, wallet });
    const skip1 = await worker.runVault({ vaultId: H_VID_2, config: cfg2, nowMs: () => NOW_MS });
    assert.equal(skip1.kind, "skipped");
    assert.equal(skip1.reason, "fee_collector_disabled");
    const skip2 = await worker.runVault({ vaultId: H_VID_3, config: cfg3, nowMs: () => NOW_MS, feeCollector: { mode: "ClaimUnderlying" } });
    assert.equal(skip2.kind, "skipped");
    assert.equal(skip2.reason, "fee_collector_disabled");
    assert.equal(readVaults.length, 0);

    // Runner with enableFeeCollector: true ONLY runs vault 1 (explicit enabled: true), never vaults 2 or 3!
    const runner = new KeeperRunner({
      client,
      adapter,
      wallet,
      enableNavPublisher: false,
      enableSettler: false,
      enableClaims: false,
      enableRecovery: false,
      enableFeeCollector: true,
      nowMs: () => NOW_MS,
      vaults: [
        { vaultId: H_VID, config: cfg1, feeCollector: { enabled: true, mode: "ClaimUnderlying" } },
        { vaultId: H_VID_2, config: cfg2 },
        { vaultId: H_VID_3, config: cfg3, feeCollector: { mode: "ClaimUnderlying" } },
      ],
    });
    const tick = await runner.runOnce();
    assert.equal(tick.feesCollected, 1);
    assert.equal(tick.feeCollections.length, 1);
    assert.equal(tick.feeCollections[0]?.vaultId, H_VID);
    assert.deepEqual(readVaults, [H_VID]);
  });

  it("M2: PullOracleNavPublisher skips EpochReady with epoch_ready_nav_locked unless forced", async () => {
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });
    const cfg = makeConfig({ managed: true });
    const readyState = makeState(cfg, {
      epoch: {
        epochId: 4n,
        phase: "EpochReady",
        sealedAt: NOW_MS - 60_000n,
        sealedSequence: 9n,
        readyAt: NOW_MS - 10_000n,
        lockedEpochX: 50_000_000n,
        lockedEpochY: 50_000_000n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n,
        fillNumerator: 1n,
        fillDenominator: 1n,
        settledDeposits: 0n,
        settledRedemptions: 0n,
      },
    });
    const readRes = makeReadResponse(cfg, readyState, null);
    let calcCalls = 0;
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/internal/nav-snapshots") {
          return new Response(
            JSON.stringify({ id: 1, vaultId: cfg.vaultId, basisKind: "STRATEGY_NONCE", basisKey: "3", asOfSlot: BASE_SLOT, deduplicated: false, dependsOnUtxosCount: 0, createdAt: "2026-01-01T00:00:00Z" }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify(readRes), { status: 200 });
      },
    });
    const publisher = new PullOracleNavPublisher({ client, slotConfig: SLOT_CFG });
    const vaultCfg: VaultKeeperConfig = {
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => {
          calcCalls += 1;
          return { grossAssets: 20_000_000n, totalLiabilities: 0n };
        },
        attestor,
        auth: { bearerToken: "tok" },
      },
    };
    const skipped = await publisher.runVault(vaultCfg);
    assert.equal(skipped.kind, "skipped");
    assert.equal(skipped.reason, "epoch_ready_nav_locked");
    assert.equal(calcCalls, 0);

    const forced = await publisher.runVault(vaultCfg, { force: true });
    assert.equal(forced.kind, "submitted");
    assert.equal(calcCalls, 1);
  });

  it("M3 & M4: FeeCollectorWorker allows zero-oracle ClaimUnderlying in Impaired/Closing, blocks fee claims on insolvency, and requires checkpointDue for CheckpointOnly", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    const runOne = async (
      cfg: ConfigDatum,
      st: StateDatum,
      feeCfg: VaultKeeperConfig["feeCollector"],
      envCbor: string | null = null,
      forceCheckpoint?: boolean,
    ) => {
      const readRes = makeReadResponse(cfg, st, envCbor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
      });
      const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      const worker = new FeeCollectorWorker({ client, adapter, wallet });
      return worker.runVault(
        { vaultId: cfg.vaultId, config: cfg, nowMs: () => NOW_MS, feeCollector: feeCfg },
        forceCheckpoint ? { forceCheckpoint } : {},
      );
    };

    // M3.1: ManagedVault Impaired + zero-oracle ClaimUnderlying succeeds permissionlessly!
    const openMvCfg = makeConfig({ managed: true, adminVkh: null, managerVkh: null });
    const impRes = await runOne(openMvCfg, makeState(openMvCfg, { health: { kind: "Impaired" } }), { enabled: true, mode: "ClaimUnderlying" }, null);
    assert.equal(impRes.kind, "submitted");
    assert.equal(impRes.mode, "ClaimUnderlying");

    // M3.2: ManagedVault Closing(insolvent: false) + zero-oracle ClaimUnderlying succeeds permissionlessly!
    const closingRes = await runOne(
      openMvCfg,
      makeState(openMvCfg, { health: { kind: "Closing", closeAfter: NOW_MS + 600_000n, insolvent: false } }),
      { enabled: true, mode: "ClaimUnderlying" },
      null,
    );
    assert.equal(closingRes.kind, "submitted");
    assert.equal(closingRes.mode, "ClaimUnderlying");

    // M3.3: Oracle reports insolvency + allowPermissionlessSafetyDowngrade: false -> blocks ClaimUnderlying & ClaimFeeShares cleanly
    const mgrCfg = makeConfig({ managed: true, managerVkh: keeperKp.vkh });
    const mgrSt = makeState(mgrCfg);
    const insEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mgrCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 1_000_000n,
        totalLiabilities: 60_000_000n,
        netEquity: -59_000_000n,
      },
      { vaultId: mgrCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mgrCfg, mgrSt).snapshot!.config },
    );
    const insUnderlying = await runOne(
      mgrCfg,
      mgrSt,
      { enabled: true, mode: "ClaimUnderlying", allowPermissionlessSafetyDowngrade: false },
      insEnv,
    );
    assert.equal(insUnderlying.kind, "skipped");
    assert.equal(insUnderlying.reason, "vault_insolvent_blocks_fee_claim");

    const insShares = await runOne(
      mgrCfg,
      mgrSt,
      { enabled: true, mode: "ClaimFeeShares", allowPermissionlessSafetyDowngrade: false },
      insEnv,
    );
    assert.equal(insShares.kind, "skipped");
    assert.equal(insShares.reason, "vault_insolvent_blocks_fee_claim");

    // With forceCheckpoint: true on insolvency, submits CheckpointOnly (no fee claim)
    const insForced = await runOne(
      mgrCfg,
      mgrSt,
      { enabled: true, mode: "ClaimFeeShares", allowPermissionlessSafetyDowngrade: false },
      insEnv,
      true,
    );
    assert.equal(insForced.kind, "submitted");
    assert.equal(insForced.mode, "CheckpointOnly");

    // M4: CheckpointOnly without checkpointIntervalMs skips cleanly with checkpoint_interval_not_elapsed, succeeds with forceCheckpoint
    const healthyEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mgrCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 20_000_000n,
        totalLiabilities: 0n,
        netEquity: 20_000_000n,
      },
      { vaultId: mgrCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mgrCfg, mgrSt).snapshot!.config },
    );
    const m4Skip = await runOne(mgrCfg, mgrSt, { enabled: true, mode: "CheckpointOnly" }, healthyEnv);
    assert.equal(m4Skip.kind, "skipped");
    assert.equal(m4Skip.reason, "checkpoint_interval_not_elapsed");

    const m4Forced = await runOne(mgrCfg, mgrSt, { enabled: true, mode: "CheckpointOnly" }, healthyEnv, true);
    assert.equal(m4Forced.kind, "submitted");
    assert.equal(m4Forced.mode, "CheckpointOnly");
  });

  it("L1: Minor clock skew (lastFeeTimestamp > currentSlotMs) does NOT block safety downgrades or zero-oracle ClaimUnderlying, but skips accrueFees paths", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    const runSkewed = async (cfg: ConfigDatum, feeCfg: VaultKeeperConfig["feeCollector"], envCbor: string | null) => {
      const baseSt = makeState(cfg);
      const skewedSt = makeState(cfg, {
        fees: { ...baseSt.fees!, lastFeeTimestamp: NOW_MS + 10_000n },
      });
      const readRes = makeReadResponse(cfg, skewedSt, envCbor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async () => new Response(JSON.stringify(readRes), { status: 200 }),
      });
      const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      const worker = new FeeCollectorWorker({ client, adapter, wallet });
      return worker.runVault({ vaultId: cfg.vaultId, config: cfg, nowMs: () => NOW_MS, feeCollector: feeCfg });
    };

    const mvCfg = makeConfig({ managed: true, managerVkh: keeperKp.vkh });
    const cbEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mvCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 5_000_000n,
        totalLiabilities: 0n,
        netEquity: 5_000_000n,
      },
      { vaultId: mvCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mvCfg, makeState(mvCfg)).snapshot!.config },
    );
    // 1. Permissionless safety downgrade succeeds under clock skew!
    const safetyRes = await runSkewed(mvCfg, { enabled: true, mode: "ClaimFeeShares" }, cbEnv);
    assert.equal(safetyRes.kind, "submitted");
    assert.equal(safetyRes.action, "safety_checkpoint");

    // 2. Zero-oracle ClaimUnderlying succeeds under clock skew!
    const zeroOracleRes = await runSkewed(mvCfg, { enabled: true, mode: "ClaimUnderlying" }, null);
    assert.equal(zeroOracleRes.kind, "submitted");
    assert.equal(zeroOracleRes.mode, "ClaimUnderlying");

    // 3. Authorized non-downgrade CheckpointNAV skips cleanly with last_fee_timestamp_in_future
    const healthyEnv = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: mvCfg.vaultId,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 200_000n },
        grossAssets: 20_000_000n,
        totalLiabilities: 0n,
        netEquity: 20_000_000n,
      },
      { vaultId: mvCfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(mvCfg, makeState(mvCfg)).snapshot!.config },
    );
    const mvClaimRes = await runSkewed(mvCfg, { enabled: true, mode: "ClaimFeeShares" }, healthyEnv);
    assert.equal(mvClaimRes.kind, "skipped");
    assert.equal(mvClaimRes.reason, "last_fee_timestamp_in_future");

    // 4. DirectCustody ClaimFeeShares skips cleanly with last_fee_timestamp_in_future
    const dcCfg = makeConfig({ managed: false, managerVkh: keeperKp.vkh });
    const dcClaimRes = await runSkewed(dcCfg, { enabled: true, mode: "ClaimFeeShares" }, null);
    assert.equal(dcClaimRes.kind, "skipped");
    assert.equal(dcClaimRes.reason, "last_fee_timestamp_in_future");
  });

  it("L2: Attestor validation & defensive seed copy, future validFrom refresh, configVersion mismatch skip, pre-attestor validation, and validPosixMs check", async () => {
    const m0 = await generateCommitteeMember();

    // 1. createEd25519CommitteeAttestor rejects duplicate signer index & invalid networkDomain
    assert.throws(
      () =>
        createEd25519CommitteeAttestor({
          networkDomain: NETWORK_DOMAIN,
          signers: [
            { index: 1, privateKeyPkcs8Der: m0.pkcs8Der },
            { index: 1, privateKeyPkcs8Der: m0.cryptoKey },
          ],
        }),
      /Duplicate committee signer index/,
    );
    assert.throws(
      () =>
        createEd25519CommitteeAttestor({
          networkDomain: "not-a-hash32",
          signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
        }),
      /Invalid networkDomain/,
    );

    // 2. Defensively copies 32-byte seed so mutating caller buffer does not alter signing
    const seed = new Uint8Array(32);
    for (let i = 0; i < 32; i++) seed[i] = (i + 7) & 0xff;
    const seedAttestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: seed }],
    });
    const cfg = makeConfig({ managed: true, maxValuationAgeMs: 200_000n });
    const st = makeState(cfg);
    const sampleClaim = {
      kind: "PortfolioNAV" as const,
      vaultId: cfg.vaultId,
      denomAsset: { kind: "Ada" as const },
      basis: { kind: "StrategyNonceExternal" as const, strategyNonce: 3n },
      validity: { validFrom: NOW_MS, validTo: NOW_MS + 100_000n },
      grossAssets: 20_000_000n,
      totalLiabilities: 0n,
      netEquity: 20_000_000n,
    };
    const envBeforeMut = await seedAttestor(sampleClaim, { vaultId: cfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(cfg, st).snapshot!.config });
    seed.fill(0); // wipe caller's seed buffer
    const envAfterMut = await seedAttestor(sampleClaim, { vaultId: cfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(cfg, st).snapshot!.config });
    assert.equal(envAfterMut, envBeforeMut, "Mutating caller 32B seed buffer must not corrupt attestor");

    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    // 3. configVersion mismatch in PullOracleNavPublisher skips cleanly
    const v2State = makeState(cfg, { configVersion: 2n });
    const v2Read = makeReadResponse(cfg, v2State, null);
    const v2Client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(v2Read), { status: 200 }),
    });
    const pubV2 = new PullOracleNavPublisher({ client: v2Client, slotConfig: SLOT_CFG });
    const v2Res = await pubV2.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
        attestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(v2Res.kind, "skipped");
    assert.equal(v2Res.reason, "config_version_mismatch");

    // 4. Future validFrom (> nowMs) triggers refresh instead of skipping as nav_fresh
    const futureEnv = await attestor(
      { ...sampleClaim, validity: { validFrom: NOW_MS + 5_000n, validTo: NOW_MS + 105_000n } },
      { vaultId: cfg.vaultId, mode: "STRATEGY_NONCE", config: makeReadResponse(cfg, st).snapshot!.config },
    );
    const futureRead = makeReadResponse(cfg, st, futureEnv);
    let postCount = 0;
    const futureClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/internal/nav-snapshots") {
          postCount += 1;
          return new Response(
            JSON.stringify({ id: 2, vaultId: cfg.vaultId, basisKind: "STRATEGY_NONCE", basisKey: "3", asOfSlot: BASE_SLOT, deduplicated: false, dependsOnUtxosCount: 0, createdAt: "2026-01-01T00:00:00Z" }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify(futureRead), { status: 200 });
      },
    });
    const pubFuture = new PullOracleNavPublisher({ client: futureClient, slotConfig: SLOT_CFG });
    const futureRes = await pubFuture.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
        attestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(futureRes.kind, "submitted");
    assert.equal(postCount, 1);

    // 5. dependsOnUtxos & positions validation fails BEFORE calling attestor
    const baseRead = makeReadResponse(cfg, st, null);
    const baseClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(baseRead), { status: 200 }),
    });
    const pubVal = new PullOracleNavPublisher({ client: baseClient, slotConfig: SLOT_CFG });
    let attestorCalls = 0;
    const countingAttestor: ValuationAttestor = async (cl, ctx) => {
      attestorCalls += 1;
      return attestor(cl, ctx);
    };

    const badDep = await pubVal.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n, dependsOnUtxos: ["not-an-outref"] }),
        attestor: countingAttestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(badDep.kind, "error");
    assert.equal(attestorCalls, 0);

    const dupPos = await pubVal.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({
          grossAssets: 20_000_000n,
          totalLiabilities: 0n,
          positions: [
            { slotIndex: 0, protocolId: "liqwid", positionType: "supply", assetValue: 10_000_000n, debtValue: 0n },
            { slotIndex: 0, protocolId: "minswap", positionType: "lp", assetValue: 10_000_000n, debtValue: 0n },
          ],
        }),
        attestor: countingAttestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(dupPos.kind, "error");
    assert.match(dupPos.error ?? "", /Duplicate positions slotIndex/);
    assert.equal(attestorCalls, 0);

    const emptyProto = await pubVal.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({
          grossAssets: 20_000_000n,
          totalLiabilities: 0n,
          positions: [
            { slotIndex: 0, protocolId: "   ", positionType: "supply", assetValue: 10_000_000n, debtValue: 0n },
          ],
        }),
        attestor: countingAttestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(emptyProto.kind, "error");
    assert.match(emptyProto.error ?? "", /protocolId/);
    assert.equal(attestorCalls, 0);

    // >256 unique dependsOnUtxos and >64 positions fail BEFORE calling attestor
    const tooManyDeps = await pubVal.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({
          grossAssets: 20_000_000n,
          totalLiabilities: 0n,
          dependsOnUtxos: Array.from({ length: 257 }, (_, i) => `${"ab".repeat(32)}#${i}`),
        }),
        attestor: countingAttestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(tooManyDeps.kind, "error");
    assert.match(tooManyDeps.error ?? "", /dependsOnUtxos count/);
    assert.equal(attestorCalls, 0);

    const tooManyPos = await pubVal.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({
          grossAssets: 20_000_000n,
          totalLiabilities: 0n,
          positions: Array.from({ length: 65 }, (_, i) => ({
            slotIndex: i,
            protocolId: "liqwid",
            positionType: "supply",
            assetValue: 1_000_000n,
            debtValue: 0n,
          })),
        }),
        attestor: countingAttestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(tooManyPos.kind, "error");
    assert.match(tooManyPos.error ?? "", /positions count/);
    assert.equal(attestorCalls, 0);

    // Oversized existing windowMs (> maxValuationAgeMs) triggers refresh
    const oversizedEnv = encodePlutusDataHex(
      encodeValuationEnvelope({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        claims: [{ ...sampleClaim, validity: { validFrom: NOW_MS, validTo: NOW_MS + 500_000n } }],
        evidence: { kind: "list", items: [] },
      }),
    );
    const oversizedRead = makeReadResponse(cfg, st, oversizedEnv);
    let oversizedPosts = 0;
    const oversizedClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/internal/nav-snapshots") {
          oversizedPosts += 1;
          return new Response(
            JSON.stringify({ id: 3, vaultId: cfg.vaultId, basisKind: "STRATEGY_NONCE", basisKey: "3", asOfSlot: BASE_SLOT, deduplicated: false, dependsOnUtxosCount: 0, createdAt: "2026-01-01T00:00:00Z" }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify(oversizedRead), { status: 200 });
      },
    });
    const pubOversized = new PullOracleNavPublisher({ client: oversizedClient, slotConfig: SLOT_CFG });
    const oversizedRes = await pubOversized.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 20_000_000n, totalLiabilities: 0n }),
        attestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(oversizedRes.kind, "submitted");
    assert.equal(oversizedPosts, 1);

    // Rejected subtle.importKey clears cachedKey so a subsequent call recovers cleanly
    const origImportKey = globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle);
    let failOnce = true;
    const retryAttestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });
    globalThis.crypto.subtle.importKey = (async (...args: Parameters<typeof origImportKey>) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient subtle.importKey failure");
      }
      return origImportKey(...args);
    }) as typeof origImportKey;
    try {
      await assert.rejects(
        () => retryAttestor(sampleClaim, { vaultId: cfg.vaultId, mode: "STRATEGY_NONCE", config: baseRead.snapshot!.config }),
        /transient subtle\.importKey failure/,
      );
      const recoveredHex = await retryAttestor(sampleClaim, { vaultId: cfg.vaultId, mode: "STRATEGY_NONCE", config: baseRead.snapshot!.config });
      assert.ok(recoveredHex.length > 0);
    } finally {
      globalThis.crypto.subtle.importKey = origImportKey;
    }

    // 6. parseManagedValuationFromRead rejects out-of-bounds validFrom/validTo (e.g. negative validFrom)
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const oobCfg = makeConfig({ managed: true, managerVkh: keeperKp.vkh, maxValuationAgeMs: 10n ** 15n });
    const oobSt = makeState(oobCfg);
    const baseOobPlutus = encodeValuationEnvelope({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [{ ...sampleClaim, vaultId: oobCfg.vaultId, validity: { validFrom: NOW_MS, validTo: NOW_MS + 100_000n } }],
      evidence: { kind: "list", items: [] },
    });
    assert.equal(baseOobPlutus.kind, "constr");
    const claimsList = baseOobPlutus.fields[2]!;
    assert.equal(claimsList.kind, "list");
    const claimConstr = claimsList.items[0]!;
    assert.equal(claimConstr.kind, "constr");
    const tamperedClaimFields = claimConstr.fields.map((f, idx) =>
      idx === 3
        ? { kind: "constr" as const, tag: 0, fields: [{ kind: "int" as const, value: -1000n }, { kind: "int" as const, value: NOW_MS + 100_000n }] }
        : f,
    );
    const oobEnv = encodePlutusDataHex({
      kind: "constr",
      tag: baseOobPlutus.tag,
      fields: baseOobPlutus.fields.map((f, idx) =>
        idx === 2
          ? { kind: "list" as const, items: [{ kind: "constr" as const, tag: claimConstr.tag, fields: tamperedClaimFields }] }
          : f,
      ),
    });
    const oobRead = makeReadResponse(oobCfg, oobSt, oobEnv);
    const oobClient = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(oobRead), { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const oobWorker = new FeeCollectorWorker({ client: oobClient, adapter, wallet });
    const oobRes = await oobWorker.runVault({
      vaultId: oobCfg.vaultId,
      config: oobCfg,
      nowMs: () => NOW_MS,
      feeCollector: { enabled: true, mode: "ClaimFeeShares" },
    });
    assert.equal(oobRes.kind, "skipped");
    assert.equal(oobRes.reason, "invalid_valuation_envelope");
  });

  it("Stage 1B.5: PullOracleNavPublisher emits slotId in serialized positions (from state.managed.positionSlots or explicit override) and validates slotId hex", async () => {
    const seed = new Uint8Array(32).fill(0x5a);
    const cfg = makeConfig({ managed: true });
    const slotIdA = "aa".repeat(32);
    const slotIdB = "bb".repeat(32);
    const explicitSlotId = "cc".repeat(32);
    const st = makeState(cfg, {
      managed: {
        strategyNonce: 4n,
        deployedValue: 30_000_000n,
        liabilities: 0n,
        navAnchorNum: 80_000_001n,
        navAnchorDen: 50_001_000n,
        positionSlots: [
          { slotId: slotIdA, adapterHash: "41".repeat(28), deployedPrincipal: 20_000_000n, deadlinePosixMs: null },
          { slotId: slotIdB, adapterHash: "42".repeat(28), deployedPrincipal: 10_000_000n, deadlinePosixMs: null },
        ],
      },
    });
    const readResp = makeReadResponse(cfg, st);
    const postedBodies: Record<string, unknown>[] = [];
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/internal/nav-snapshots") {
          postedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              id: 42,
              vaultId: cfg.vaultId,
              basisKind: "STRATEGY_NONCE",
              basisKey: "4",
              asOfSlot: BASE_SLOT,
              deduplicated: false,
              dependsOnUtxosCount: 0,
              createdAt: "2026-01-01T00:00:00Z",
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify(readResp), { status: 200 });
      },
    });
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: seed }],
    });
    const pub = new PullOracleNavPublisher({ client, slotConfig: SLOT_CFG });

    // 1. Auto-populates slotId from state.managed.positionSlots[slotIndex] & honors explicit slotId override
    const res = await pub.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({
          grossAssets: 32_000_000n,
          totalLiabilities: 0n,
          positions: [
            { slotIndex: 0, protocolId: "liqwid", positionType: "supply", assetValue: 21_000_000n, debtValue: 0n },
            {
              slotIndex: 1,
              slotId: explicitSlotId.toUpperCase(),
              protocolId: "minswap",
              positionType: "lp",
              assetValue: 11_000_000n,
              debtValue: 0n,
            },
          ],
        }),
        attestor,
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(res.kind, "submitted");
    assert.equal(postedBodies.length, 1);
    const positions = postedBodies[0]!["positions"] as Array<Record<string, unknown>>;
    assert.equal(positions.length, 2);
    assert.equal(positions[0]!["slotIndex"], 0);
    assert.equal(positions[0]!["slotId"], slotIdA, "slotId must be derived from state.managed.positionSlots[0]");
    assert.equal(positions[1]!["slotIndex"], 1);
    assert.equal(positions[1]!["slotId"], explicitSlotId, "explicit slotId must be normalized to lowercase");

    // 2. Malformed slotId fails closed before calling attestor
    let attestorCalls = 0;
    const badRes = await pub.runVault({
      vaultId: cfg.vaultId,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({
          grossAssets: 32_000_000n,
          totalLiabilities: 0n,
          positions: [
            { slotIndex: 0, slotId: "not_a_hash32", protocolId: "liqwid", positionType: "supply", assetValue: 10_000n, debtValue: 0n },
          ],
        }),
        attestor: async (c, ctx) => {
          attestorCalls += 1;
          return attestor(c, ctx);
        },
        auth: { bearerToken: "tok" },
      },
    });
    assert.equal(badRes.kind, "error");
    assert.match(badRes.error ?? "", /slotId/);
    assert.equal(attestorCalls, 0);
  });
});
