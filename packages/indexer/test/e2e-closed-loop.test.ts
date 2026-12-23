import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CIP67_FT_PREFIX_HEX,
  CIP67_REF_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  DATUM_TAGS,
  bytesToHex,
  encodePlutusDataHex,
  hexToBytes,
  pdConstr,
  pdInt,
  pdMap,
  utf8ToBytes,
  type ConfigDatum,
  type RecoveryHeader,
} from "@cvs/core";
import {
  applyCip113Issuance,
  applyVaultMint,
  encodeRecoveryHeader,
  encodeRequestEscrowDatum,
  loadCvsBlueprint,
  moduleSetFromBlueprint,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  assetKey,
  buildInitializeVaultTx,
  buildSubmitRequestTx,
  createMockEd25519Keypair,
  cvsPresets,
  decodeConwayTransaction,
  mkValue,
  requestEscrowAddress,
  shareAssetOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type SignedTx,
  type Utxo,
} from "@cvs/tx";
import { CvsClient } from "@cvs/client";
import {
  CvsBlockIngestor,
  CvsIndexerDb,
  createFetchHandler,
  createIndexerRouter,
  type ChainTx,
} from "@cvs/indexer";
import { KeeperRunner, SettleBatchWorker, type KeeperTelemetryEvent } from "@cvs/keeper";

const bp = loadCvsBlueprint(
  readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
);
const MODS = moduleSetFromBlueprint(bp);
const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const H_DOMAIN = "01".repeat(32);
const H_PLB = "c1".repeat(28);
const H_PLG = "c2".repeat(28);
const H_PP = "c3".repeat(28);
const H_REG = "c4".repeat(28);
const H_SHARE_POL = "c5".repeat(28);
const H_XFER = "c7".repeat(28);
const H_USDM = "d1".repeat(28);
const USDM_NAME = bytesToHex(utf8ToBytes("USDM"));
const CIP113_REF = {
  programmableLogicBase: H_PLB,
  programmableLogicGlobal: H_PLG,
  protocolParamsPolicy: H_PP,
  registryPolicy: H_REG,
};

function signedToChainTx(signed: SignedTx): ChainTx {
  return {
    txId: signed.evaluated.txBodyHash,
    inputs: [],
    outputs: [],
    rawTxCborHex: signed.txHex,
  };
}

describe("Milestone 3 Closed-Loop E2E: @cvs/indexer ↔ @cvs/client ↔ @cvs/keeper ↔ @cvs/tx (Conway CBOR + Ed25519 + Reorg)", () => {
  it("runs full CIP-113 async vault lifecycle: Genesis -> Submit -> Keeper Settle & Malformed ExpiryRefund -> Claim Delivery -> Rollback Reorg", async () => {
    const kpAdmin = await createMockEd25519Keypair();
    const kpUser = await createMockEd25519Keypair();
    const kpKeeper = await createMockEd25519Keypair();
    const kpFee = await createMockEd25519Keypair();

    const adminAddr = {
      paymentCredential: { type: "VerificationKey" as const, hash: kpAdmin.vkh },
      stakeCredential: null,
    };
    const keeperAddr = {
      paymentCredential: { type: "VerificationKey" as const, hash: kpKeeper.vkh },
      stakeCredential: null,
    };
    const plbUserAddr = {
      paymentCredential: { type: "Script" as const, hash: H_PLB },
      stakeCredential: {
        type: "Inline" as const,
        credential: { type: "VerificationKey" as const, hash: kpUser.vkh },
      },
    };
    const plbFeeAddr = {
      paymentCredential: { type: "Script" as const, hash: H_PLB },
      stakeCredential: {
        type: "Inline" as const,
        credential: { type: "VerificationKey" as const, hash: kpFee.vkh },
      },
    };

    // 1. Boot real SQLite :memory: @cvs/indexer + OpenAPI v1 router + real @cvs/client
    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({
      db,
      networkId: 0,
      networkMagic: 1,
      slotConfig: SLOT_CFG,
      trackAllVaults: true,
      maxReadyLagSlots: 20,
    });
    const router = createIndexerRouter(ingestor, {
      serverVersion: "0.1.0-e2e",
    });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: createFetchHandler(router),
    });

    // 2. Build & sign real CIP-113 Vault Genesis with UPLC-derived vaultId & cip113_issuance
    const seedUtxo: Utxo = {
      ref: { transactionId: "10".repeat(32), outputIndex: 0 },
      address: adminAddr,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const vaultId = applyVaultMint(bp, seedUtxo.ref).hash;
    const issuanceLogic = applyCip113Issuance(bp, vaultId).hash;

    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: kpAdmin.vkh },
      feeRecipient: plbFeeAddr,
      entryBps: 0n,
      exitBps: 0n,
      enableSyncFallback: false,
    });

    const configDatum: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId,
      factoryPolicy: null,
      seed: seedUtxo.ref,
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };

    const adapter = new InMemoryMockTxAdapter({
      networkId: 0,
      slotConfig: SLOT_CFG,
      keypairs: [kpAdmin, kpUser, kpKeeper, kpFee],
    });

    const initPlan = buildInitializeVaultTx({
      vaultId,
      seedUtxo,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
    });
    const initEval = await adapter.buildAndEvaluate(initPlan);
    const initApproval = verifyWalletEffects(initEval, {
      userCredentials: [adminAddr.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.configGuard],
      expectedMint: {
        [assetKey(vaultId, "434f4e464947")]: 1n,
        [assetKey(vaultId, "5354415445")]: 1n,
      },
      allowedSigners: [],
      allowedCertificates: [
        { kind: "RegisterCredential", credential: { type: "Script", hash: vaultId } },
      ],
    });
    const initSigned = await adapter.signTx(initEval);
    await verifySignedWitnessBinding(initApproval, initSigned);
    await adapter.submitTx(initSigned);

    // Block 1: Ingest Genesis Conway CBOR directly into @cvs/indexer
    const baseSlot = 100_000;
    const basePosixMs = SLOT_CFG.zeroTimeMs + BigInt(baseSlot - Number(SLOT_CFG.zeroSlot)) * 1000n;
    await ingestor.applyBlock({
      slot: baseSlot,
      blockHash: "b1".repeat(32),
      height: 1,
      transactions: [signedToChainTx(initSigned)],
    });

    // Verify @cvs/client sees vault cleanly across /health, /vaults/{id}, and /discover
    const live = await client.healthLive();
    assert.equal(live.status, "ok");
    const detail = await client.getVault(vaultId);
    assert.equal(detail.vault.vaultId, vaultId);
    assert.equal(detail.vault.status, "active");
    assert.equal(detail.basis.sequence, "0");
    const discovered = await client.discoverByShare(
      H_SHARE_POL,
      `${CIP67_FT_PREFIX_HEX}${bytesToHex(utf8ToBytes("svUSDM"))}`,
    );
    assert.equal(discovered.vaultId, vaultId);

    // 3. Block 2: Submit ONE valid CIP-113 Branch-B Deposit AND ONE malformed expired CIP-113 Request
    const userDepositUtxo: Utxo = {
      ref: { transactionId: "21".repeat(32), outputIndex: 0 },
      address: plbUserAddr,
      value: mkValue(10_000_000n, { [assetKey(H_USDM, USDM_NAME)]: 5_000_000n }),
      datum: null,
      referenceScriptHash: null,
    };
    const submitPlan = buildSubmitRequestTx({
      config: configDatum,
      userInputs: [userDepositUtxo],
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: plbUserAddr,
      receiver: plbUserAddr,
      kind: "DepositExactGross",
      offered: 5_000_000n,
      minimumOutput: 4_000_000_000n,
      deliveryMode: "FundedClaim",
      carryLovelace: 2_000_000n,
      escrowLovelace: 2_000_000n,
      settlerFee: 1_000_000n,
      deadlinePosixMs: basePosixMs + 600_000n,
      cip113: {
        underlying: { transferValidator: H_XFER },
      },
    });
    const submitEval = await adapter.buildAndEvaluate(submitPlan);
    const submitSigned = await adapter.signTx(submitEval);
    await adapter.submitTx(submitSigned);

    // Malformed opaque-body RequestDatum + paired RequestEscrowDatum (already expired!)
    const expiredDeadline = basePosixMs - 10_000n;
    const badRec: RecoveryHeader = {
      vaultId,
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: plbUserAddr,
      deadlinePosixMs: expiredDeadline,
    };
    const malformedReqCbor = encodePlutusDataHex(
      pdConstr(DATUM_TAGS.RequestDatum, [
        { kind: "bytes", value: new Uint8Array([0x43, 0x54, 0x56, 0x53]) },
        pdInt(3n),
        encodeRecoveryHeader(badRec),
        pdMap([[pdInt(999n), pdInt(42n)]]), // corrupted non-RequestBody economic_body!
      ]),
    );
    const badEscrowCbor = encodePlutusDataHex(
      encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: badRec,
      }),
    );

    const badReqTxId = "22".repeat(32);
    await ingestor.applyBlock({
      slot: baseSlot + 10,
      blockHash: "b2".repeat(32),
      height: 2,
      transactions: [
        signedToChainTx(submitSigned),
        {
          txId: badReqTxId,
          inputs: [{ transactionId: "23".repeat(32), outputIndex: 0 }],
          outputs: [
            {
              address: {
                paymentCredential: { type: "Script", hash: MODS.requestGuard },
                stakeCredential: null,
              },
              value: { lovelace: 2_000_000n },
              inlineDatumCbor: malformedReqCbor,
            },
            {
              address: requestEscrowAddress(H_PLB, MODS.requestGuard),
              value: {
                lovelace: 2_000_000n,
                assets: { [assetKey(H_USDM, USDM_NAME)]: 1_000_000n },
              },
              inlineDatumCbor: badEscrowCbor,
            },
          ],
        },
      ],
    });

    // Verify @cvs/client lists both open requests WITH paired CIP-113 RequestEscrow objects!
    const openReqs = await client.listRequests(vaultId, { status: "open" });
    assert.equal(openReqs.items.length, 2);
    const validReq = openReqs.items.find((r) => r.bodyValid);
    const malformedReq = openReqs.items.find((r) => !r.bodyValid);
    assert.ok(validReq && validReq.valueValid && validReq.cip113EscrowUtxo !== null);
    assert.ok(malformedReq && malformedReq.cip113EscrowUtxo !== null);

    // 4. Tick 1: Run REAL @cvs/keeper KeeperRunner against live @cvs/client -> @cvs/indexer!
    const keeperEvents: KeeperTelemetryEvent[] = [];
    const keeperNowMs = basePosixMs + 30_000n;
    const keeper = new KeeperRunner({
      client,
      adapter,
      wallet: {
        signerAddress: keeperAddr,
        settlerRewardAddress: keeperAddr,
        userCredentials: [keeperAddr.paymentCredential],
        cip113PlBaseHashes: [H_PLB],
        networkId: 0,
        slotConfig: SLOT_CFG,
      },
      vaults: [
        {
          vaultId,
          config: configDatum,
          cip113: {
            underlying: { transferValidator: H_XFER },
            share: { transferValidator: H_XFER },
          },
          minSettlerProfitLovelace: 1_000_000n,
          validityWindowMs: 120_000n,
        },
      ],
      nowMs: () => keeperNowMs,
      onEvent: (ev) => keeperEvents.push(ev),
    });

    const submittedBeforeTick1 = adapter.submitted.length;
    const tick1 = await keeper.runOnce();
    assert.equal(tick1.circuitBreakerOpen, false);
    assert.equal(
      tick1.settled[0]?.kind,
      "submitted",
      `Expected settle submitted, got: ${JSON.stringify({ settled: tick1.settled, recoveries: tick1.recoveries, events: keeperEvents }, (_k, v) => typeof v === "bigint" ? v.toString() : v)}`,
    );
    assert.equal(tick1.settled[0]?.itemCount, 1);
    assert.equal(tick1.recoveries[0]?.kind, "submitted");
    assert.equal(tick1.recoveries[0]?.itemCount, 1);

    const tick1Submitted = adapter.submitted.slice(submittedBeforeTick1);
    assert.equal(tick1Submitted.length, 2); // SettleBatch + ExpiryRefund!

    // 5. Block 3: Ingest Keeper's real Conway CBOR SettleBatch + ExpiryRefund into @cvs/indexer!
    await ingestor.applyBlock({
      slot: baseSlot + 40,
      blockHash: "b3".repeat(32),
      height: 3,
      transactions: tick1Submitted.map(signedToChainTx),
    });

    // Verify indexer state advanced cleanly: sequence == 1, 1 settled + 1 expired_refunded, 1 unclaimed CIP-113 Claim!
    const afterSettle = await client.getVault(vaultId);
    assert.equal(afterSettle.basis.sequence, "1");
    assert.equal(afterSettle.state.idleAssets, "5000000");
    assert.equal(afterSettle.state.economicSupply, "5000000000");
    const openAfterSettle = await client.listRequests(vaultId, { status: "open" });
    assert.equal(openAfterSettle.items.length, 0);
    const unclaimed = await client.listClaims(vaultId, { status: "unclaimed" });
    assert.equal(unclaimed.items.length, 1);
    assert.ok(unclaimed.items[0]!.cip113EscrowUtxo !== null);

    // 6. Tick 2: Keeper ClaimDeliveryWorker automatically delivers the unclaimed CIP-113 FundedClaim!
    const submittedBeforeTick2 = adapter.submitted.length;
    const tick2 = await keeper.runOnce();
    assert.equal(tick2.claims[0]?.kind, "submitted");
    assert.equal(tick2.claims[0]?.itemCount, 1);
    const tick2Submitted = adapter.submitted.slice(submittedBeforeTick2);
    assert.equal(tick2Submitted.length, 1);

    // 7. Block 4: Ingest Keeper's DeliverClaims Conway CBOR into @cvs/indexer!
    await ingestor.applyBlock({
      slot: baseSlot + 60,
      blockHash: "b4".repeat(32),
      height: 4,
      transactions: tick2Submitted.map(signedToChainTx),
    });

    const claimsAfterDeliver = await client.listClaims(vaultId, { status: "delivered" });
    assert.equal(claimsAfterDeliver.items.length, 1);
    // Verify CIP-113 inline-stake share_holders balance via atomic POST /read ownership!
    const readOwn = await client.readVault(vaultId, {
      include: ["ownership"],
      owner: `vk:${kpUser.vkh}`,
    });
    assert.equal(readOwn.ownership?.balance, "5000000000");
    assert.equal(readOwn.ownership?.claims.length, 0);

    // 8. Chain Rollback Reorg back to Block 3 (undoing DeliverClaims cleanly!)
    const rb = await ingestor.rollbackToSlot(baseSlot + 40);
    assert.ok(rb.replayedEntries > 0);
    const unclaimedAfterReorg = await client.listClaims(vaultId, { status: "unclaimed" });
    assert.equal(unclaimedAfterReorg.items.length, 1);
    const readOwnAfterReorg = await client.readVault(vaultId, {
      include: ["ownership"],
      owner: `vk:${kpUser.vkh}`,
    });
    assert.equal(readOwnAfterReorg.ownership?.balance, "0");
    assert.equal(readOwnAfterReorg.ownership?.claims.length, 1);

    await db.close();
  });

  it("C9: runs real ADA vault closed-loop E2E: Genesis -> Deposit 50 ADA -> SettleBatch (52 ADA state) -> Redeem 20 ADA -> SettleBatch (32 ADA state) -> Rollback Reorg", async () => {
    const kpAdmin = await createMockEd25519Keypair();
    const kpUser = await createMockEd25519Keypair();
    const kpKeeper = await createMockEd25519Keypair();
    const kpFee = await createMockEd25519Keypair();

    const adminAddr = {
      paymentCredential: { type: "VerificationKey" as const, hash: kpAdmin.vkh },
      stakeCredential: null,
    };
    const userAddr = {
      paymentCredential: { type: "VerificationKey" as const, hash: kpUser.vkh },
      stakeCredential: null,
    };
    const keeperAddr = {
      paymentCredential: { type: "VerificationKey" as const, hash: kpKeeper.vkh },
      stakeCredential: null,
    };
    const feeAddr = {
      paymentCredential: { type: "VerificationKey" as const, hash: kpFee.vkh },
      stakeCredential: null,
    };

    // 1. Boot real SQLite :memory: @cvs/indexer + OpenAPI v1 router + real @cvs/client
    const db = new CvsIndexerDb(":memory:");
    const ingestor = new CvsBlockIngestor({
      db,
      networkId: 0,
      networkMagic: 1,
      slotConfig: SLOT_CFG,
      trackAllVaults: true,
      maxReadyLagSlots: 20,
    });
    const router = createIndexerRouter(ingestor, {
      serverVersion: "0.1.0-e2e-ada",
    });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: createFetchHandler(router),
    });

    // 2. Build & sign real CIP-68 ADA Async Vault Genesis (storageLovelace = 2 ADA)
    const seedUtxo: Utxo = {
      ref: { transactionId: "30".repeat(32), outputIndex: 0 },
      address: adminAddr,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const vaultId = applyVaultMint(bp, seedUtxo.ref).hash;

    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      underlyingCip113: null,
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: kpAdmin.vkh },
      feeRecipient: feeAddr,
      entryBps: 0n,
      exitBps: 0n,
      enableSyncFallback: false,
    });

    const configDatum: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId,
      factoryPolicy: null,
      seed: seedUtxo.ref,
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };

    const shareAsset = shareAssetOf(vaultId, configDatum.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name).toLowerCase();

    const adapter = new InMemoryMockTxAdapter({
      networkId: 0,
      slotConfig: SLOT_CFG,
      keypairs: [kpAdmin, kpUser, kpKeeper, kpFee],
    });

    const initPlan = buildInitializeVaultTx({
      vaultId,
      seedUtxo,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      metadata: {
        name: "Steer ADA Vault",
        ticker: "svADA",
        decimals: 6,
        description: "Real ADA async vault E2E test",
        logo: "https://steer.finance/svada.png",
        vaultId,
        underlying: { kind: "Ada" },
        factoryPolicy: null,
      },
    });
    const refNftName = `${CIP67_REF_PREFIX_HEX}${bytesToHex(utf8ToBytes("svADA"))}`;
    const initEval = await adapter.buildAndEvaluate(initPlan);
    const initApproval = verifyWalletEffects(initEval, {
      userCredentials: [adminAddr.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.configGuard],
      expectedMint: {
        [assetKey(vaultId, "434f4e464947")]: 1n,
        [assetKey(vaultId, "5354415445")]: 1n,
        [assetKey(vaultId, refNftName)]: 1n,
      },
      allowedSigners: [],
      allowedCertificates: [],
    });
    const initSigned = await adapter.signTx(initEval);
    await verifySignedWitnessBinding(initApproval, initSigned);
    await adapter.submitTx(initSigned);

    // Block 1: Ingest ADA Vault Genesis Conway CBOR
    const baseSlot = 200_000;
    const basePosixMs = SLOT_CFG.zeroTimeMs + BigInt(baseSlot - Number(SLOT_CFG.zeroSlot)) * 1000n;
    await ingestor.applyBlock({
      slot: baseSlot,
      blockHash: "a1".repeat(32),
      height: 1,
      transactions: [signedToChainTx(initSigned)],
    });

    const genesisRead = await client.readVault(vaultId, { include: ["snapshot", "context"] });
    assert.equal(genesisRead.basis.sequence, "0");
    assert.equal(genesisRead.snapshot?.state.idleAssets, "0");
    assert.equal(genesisRead.context?.stateUtxo?.lovelace, "2000000");

    // 3. Block 2: User submits Deposit of 50 ADA (DirectDelivery)
    const userDepositUtxo: Utxo = {
      ref: { transactionId: "31".repeat(32), outputIndex: 0 },
      address: userAddr,
      value: mkValue(60_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const depPlan = buildSubmitRequestTx({
      config: configDatum,
      userInputs: [userDepositUtxo],
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: userAddr,
      receiver: userAddr,
      kind: "DepositExactGross",
      offered: 50_000_000n,
      minimumOutput: 40_000_000_000n,
      deliveryMode: "DirectDelivery",
      carryLovelace: 2_000_000n,
      settlerFee: 1_000_000n,
      deadlinePosixMs: basePosixMs + 600_000n,
    });
    const depEval = await adapter.buildAndEvaluate(depPlan);
    const depSigned = await adapter.signTx(depEval);
    await adapter.submitTx(depSigned);

    await ingestor.applyBlock({
      slot: baseSlot + 10,
      blockHash: "a2".repeat(32),
      height: 2,
      transactions: [signedToChainTx(depSigned)],
    });

    const openAfterDep = await client.listRequests(vaultId, { status: "open" });
    assert.equal(openAfterDep.items.length, 1);
    assert.equal(openAfterDep.items[0]!.bodyValid, true);
    assert.equal(openAfterDep.items[0]!.valueValid, true);

    // 4. Settle Deposit 50 ADA via real SettleBatchWorker -> verify stateUtxo.value.lovelace === 52 ADA!
    const settler = new SettleBatchWorker({
      client,
      adapter,
      wallet: {
        signerAddress: keeperAddr,
        settlerRewardAddress: keeperAddr,
        userCredentials: [keeperAddr.paymentCredential],
        auth: { kind: "Key", vkh: kpKeeper.vkh },
        networkId: 0,
        slotConfig: SLOT_CFG,
      },
    });

    const submittedBeforeDepSettle = adapter.submitted.length;
    const settleDepRes = await settler.runVault({
      vaultId,
      config: configDatum,
      minSettlerProfitLovelace: 500_000n,
      validityWindowMs: 120_000n,
      nowMs: () => basePosixMs + 20_000n,
    });
    assert.equal(settleDepRes.kind, "submitted");
    assert.equal(settleDepRes.itemCount, 1);

    const settleDepSigned = adapter.submitted[submittedBeforeDepSettle]!;
    const settleDepDecoded = decodeConwayTransaction(hexToBytes(settleDepSigned.txHex), {
      strictCanonical: true,
    });
    const stateOutAfterDep = settleDepDecoded.body.outputs.find(
      (o) => o.address.paymentCredential.type === "Script" && o.address.paymentCredential.hash === MODS.stateGuard,
    );
    assert.ok(stateOutAfterDep, "continuing state output must exist in Deposit SettleBatch CBOR");
    assert.equal(
      stateOutAfterDep.value.lovelace,
      52_000_000n,
      "stateUtxo.value.lovelace must equal storageLovelace (2 ADA) + idleAssets (50 ADA) = 52 ADA",
    );

    const userShareOutIdx = settleDepDecoded.body.outputs.findIndex(
      (o) =>
        o.address.paymentCredential.type === "VerificationKey" &&
        o.address.paymentCredential.hash === kpUser.vkh &&
        (o.value.assets[shareKey] ?? 0n) === 50_000_000_000n,
    );
    assert.ok(userShareOutIdx >= 0, "user must receive 50_000_000_000 svADA shares");
    const userShareOut = settleDepDecoded.body.outputs[userShareOutIdx]!;

    // Block 3: Ingest Deposit SettleBatch Conway CBOR
    await ingestor.applyBlock({
      slot: baseSlot + 20,
      blockHash: "a3".repeat(32),
      height: 3,
      transactions: [signedToChainTx(settleDepSigned)],
    });

    const afterDepRead = await client.readVault(vaultId, {
      include: ["snapshot", "context", "ownership"],
      owner: `vk:${kpUser.vkh}`,
    });
    assert.equal(afterDepRead.basis.sequence, "1");
    assert.equal(afterDepRead.snapshot?.state.idleAssets, "50000000");
    assert.equal(afterDepRead.snapshot?.state.economicSupply, "50000000000");
    assert.equal(afterDepRead.context?.stateUtxo?.lovelace, "52000000");
    assert.equal(afterDepRead.ownership?.balance, "50000000000");

    // 5. Block 4: User submits Redeem of 20 ADA (20_000_000_000 shares, DirectDelivery)
    const userShareUtxo: Utxo = {
      ref: { transactionId: settleDepSigned.evaluated.txBodyHash, outputIndex: userShareOutIdx },
      address: userAddr,
      value: mkValue(userShareOut.value.lovelace, { [shareKey]: 50_000_000_000n }),
      datum: null,
      referenceScriptHash: null,
    };
    const userFeeUtxo: Utxo = {
      ref: { transactionId: "32".repeat(32), outputIndex: 0 },
      address: userAddr,
      value: mkValue(5_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const redeemPlanBase = buildSubmitRequestTx({
      config: configDatum,
      userInputs: [userShareUtxo, userFeeUtxo],
      controller: { kind: "Key", vkh: kpUser.vkh },
      refundAddress: userAddr,
      receiver: userAddr,
      kind: "RedeemExactShares",
      offered: 20_000_000_000n,
      minimumOutput: 19_000_000n,
      deliveryMode: "DirectDelivery",
      carryLovelace: 2_000_000n,
      settlerFee: 1_000_000n,
      deadlinePosixMs: basePosixMs + 600_000n,
    });
    // Include 30B share change output back to userAddr so indexer share_holders balance stays exact
    const redeemPlan = {
      ...redeemPlanBase,
      outputs: [
        ...redeemPlanBase.outputs,
        {
          address: userAddr,
          value: mkValue(2_000_000n, { [shareKey]: 30_000_000_000n }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
    };
    const redeemEval = await adapter.buildAndEvaluate(redeemPlan);
    const redeemSigned = await adapter.signTx(redeemEval);
    await adapter.submitTx(redeemSigned);

    await ingestor.applyBlock({
      slot: baseSlot + 30,
      blockHash: "a4".repeat(32),
      height: 4,
      transactions: [signedToChainTx(redeemSigned)],
    });

    const openAfterRedeemSub = await client.listRequests(vaultId, { status: "open" });
    assert.equal(openAfterRedeemSub.items.length, 1);
    assert.equal(openAfterRedeemSub.items[0]!.bodyValid, true);
    assert.equal(openAfterRedeemSub.items[0]!.valueValid, true);

    // 6. Settle Redeem 20 ADA via real SettleBatchWorker -> verify continuing stateUtxo.value.lovelace === 32 ADA!
    const submittedBeforeRedSettle = adapter.submitted.length;
    const settleRedRes = await settler.runVault({
      vaultId,
      config: configDatum,
      minSettlerProfitLovelace: 500_000n,
      validityWindowMs: 120_000n,
      nowMs: () => basePosixMs + 40_000n,
    });
    assert.equal(settleRedRes.kind, "submitted");
    assert.equal(settleRedRes.itemCount, 1);

    const settleRedSigned = adapter.submitted[submittedBeforeRedSettle]!;
    const settleRedDecoded = decodeConwayTransaction(hexToBytes(settleRedSigned.txHex), {
      strictCanonical: true,
    });
    const stateOutAfterRed = settleRedDecoded.body.outputs.find(
      (o) => o.address.paymentCredential.type === "Script" && o.address.paymentCredential.hash === MODS.stateGuard,
    );
    assert.ok(stateOutAfterRed, "continuing state output must exist in Redeem SettleBatch CBOR");
    assert.equal(
      stateOutAfterRed.value.lovelace,
      32_000_000n,
      "continuing stateUtxo.value.lovelace must equal storageLovelace (2 ADA) + 30 ADA = 32 ADA",
    );
    const userPayoutOut = settleRedDecoded.body.outputs.find(
      (o) =>
        o.address.paymentCredential.type === "VerificationKey" &&
        o.address.paymentCredential.hash === kpUser.vkh,
    );
    assert.ok(userPayoutOut);
    assert.equal(
      userPayoutOut.value.lovelace,
      22_000_000n,
      "user payout must equal carryLovelace (2 ADA) + redeemed 20 ADA = 22 ADA",
    );

    // Block 5: Ingest Redeem SettleBatch Conway CBOR
    await ingestor.applyBlock({
      slot: baseSlot + 40,
      blockHash: "a5".repeat(32),
      height: 5,
      transactions: [signedToChainTx(settleRedSigned)],
    });

    const afterRedRead = await client.readVault(vaultId, {
      include: ["snapshot", "context", "ownership"],
      owner: `vk:${kpUser.vkh}`,
    });
    assert.equal(afterRedRead.basis.sequence, "2");
    assert.equal(afterRedRead.snapshot?.state.idleAssets, "30000000");
    assert.equal(afterRedRead.snapshot?.state.economicSupply, "30000000000");
    assert.equal(afterRedRead.context?.stateUtxo?.lovelace, "32000000");
    assert.equal(afterRedRead.ownership?.balance, "30000000000");

    // 7. Rollback Reorg back to Block 3 (pre-redeem state cleanly restored!)
    const rb = await ingestor.rollbackToSlot(baseSlot + 20);
    assert.ok(rb.replayedEntries > 0);
    const restoredRead = await client.readVault(vaultId, {
      include: ["snapshot", "context", "ownership"],
      owner: `vk:${kpUser.vkh}`,
    });
    assert.equal(restoredRead.basis.sequence, "1");
    assert.equal(restoredRead.snapshot?.state.idleAssets, "50000000");
    assert.equal(restoredRead.snapshot?.state.economicSupply, "50000000000");
    assert.equal(restoredRead.context?.stateUtxo?.lovelace, "52000000");
    assert.equal(restoredRead.ownership?.balance, "50000000000");
    const openAfterReorg = await client.listRequests(vaultId, { status: "open" });
    assert.equal(openAfterReorg.items.length, 0);

    await db.close();
  });
});
