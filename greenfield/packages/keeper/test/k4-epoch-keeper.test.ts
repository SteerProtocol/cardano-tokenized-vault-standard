import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MODE_ASYNC_ENTRY, MODE_ASYNC_EXIT, MODE_SYNC_ENTRY, UQTY_MAX,
  bytesToHex, encodePlutusDataHex, floorDiv, hexToBytes, initialEpochState, utf8ToBytes,
  type Address, type ConfigDatum, type EpochState, type Hash28, type ModuleSet, type StateDatum,
} from "@cvs/core";
import {
  CvsClient, type BasisCursor, type EpochStateDto, type RequestDto, type VaultReadResponse,
} from "@cvs/client";
import {
  decodeBatchLogicRedeemer, decodeClaimDatum, decodeEpochLogicRedeemer, decodeRequestDatum,
  decodeStateDatum, encodeBatchLogicRedeemer, encodeClaimDatum, encodeEpochLogicRedeemer,
  encodeRequestDatum, encodeStateDatum,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS, InMemoryMockTxAdapter, assetKey, bech32Encode, createMockEd25519Keypair,
  decodeConwayTransaction, encodeCardanoAddressHex, encodeConwayTransaction, expectedStateAddress,
  posixMsToSlot, shareAssetOf, slotToPosixMs,
  type EvaluatedTx, type TxAdapter, type TxPlan,
} from "@cvs/tx";
import {
  EpochKeeperWorker, FeeCollectorWorker, KeeperRunner, SettleBatchWorker,
  computeProRataLockParams, createEd25519CommitteeAttestor, parseEpochStateDto,
  verifyBatchOutputsInCbor,
  type KeeperTelemetryEvent, type KeeperWalletConfig, type VaultKeeperConfig,
} from "@cvs/keeper";
import { computeSnappedValidityWindow, decodeOrReconstructStateDatum } from "../src/utils.ts";

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const BASE_SLOT = 109_230_400;
const NOW_MS = slotToPosixMs(BigInt(BASE_SLOT), SLOT_CFG);
const NETWORK_DOMAIN = "99".repeat(32);

const H_VID = "aa".repeat(28);
const H_VALUATION_VAL = "17".repeat(28);
const VKH_FEE = "32".repeat(28);
const VKH_USER = "31".repeat(28);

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
  epochLogic: "2b".repeat(28),
};

const FEE_ADDR: Address = { paymentCredential: { type: "VerificationKey", hash: VKH_FEE }, stakeCredential: null };
const USER_ADDR: Address = { paymentCredential: { type: "VerificationKey", hash: VKH_USER }, stakeCredential: null };
const USER_BECH32 = bech32Encode("addr_test", hexToBytes(encodeCardanoAddressHex(0, USER_ADDR)));

async function generateCommitteeMember(): Promise<{ pubHex: string; pkcs8Der: Uint8Array }> {
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey));
  const pkcs8Der = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", kp.privateKey));
  return { pubHex: bytesToHex(pubRaw), pkcs8Der };
}

function makeTier2Config(opts: {
  vaultId?: Hash28;
  managed?: boolean;
  managerVkh?: Hash28 | null;
  adminVkh?: Hash28 | null;
  settlerVkh: Hash28;
  exitBps?: bigint;
  entryBps?: bigint;
  managementBps?: bigint;
  executionModes?: number;
  maxTxValidityMs?: bigint;
  minPartialRemainder?: bigint;
  epochDrainTimeoutMs?: bigint;
  maxRequestTtlMs?: bigint;
}): ConfigDatum {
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
      accountingProfile: opts.managed !== false
        ? {
            kind: "ManagedVault",
            valuationValidator: H_VALUATION_VAL,
            maxValuationAgeMs: 600_000n,
            maxNavDeviationBps: 5_000n,
            allowedAdapters: [],
          }
        : { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1_000n,
      virtualAssets: 1n,
      maxBacking: null,
      fees: {
        entryBps: opts.entryBps ?? 50n,
        exitBps: opts.exitBps ?? 25n,
        managementBps: opts.managementBps ?? 0n,
        performanceBps: 0n,
        feeRecipient: FEE_ADDR,
      },
      settlers: { kind: "AllowlistedSettlers", allowed: [{ kind: "Key", vkh: opts.settlerVkh }] },
      executionModes: opts.executionModes ?? (MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT),
      maxBatch: 8,
      maxRequestTtlMs: opts.maxRequestTtlMs ?? 3_600_000n,
      maxTxValidityMs: opts.maxTxValidityMs ?? 300_000n,
      epochDrainTimeoutMs: opts.epochDrainTimeoutMs ?? 300_000n,
      minPartialRemainder: opts.minPartialRemainder ?? 1_000_000n,
      descriptorHash: null,
    },
    modules: MODS,
    governance: {
      admin: opts.adminVkh !== undefined ? (opts.adminVkh ? { kind: "Key", vkh: opts.adminVkh } : null) : null,
      pauseAuthority: null,
      manager: opts.managerVkh !== undefined ? (opts.managerVkh ? { kind: "Key", vkh: opts.managerVkh } : null) : { kind: "Key", vkh: opts.settlerVkh },
      metadataAuthority: null,
      timelockDelayMs: 0n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };
}

function makeTier2State(config: ConfigDatum, overrides: Partial<StateDatum> = {}): StateDatum {
  const isManaged = config.terms.accountingProfile.kind === "ManagedVault";
  const defaultEpoch: EpochState = { ...initialEpochState(), epochId: 1n };
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: config.vaultId,
    configVersion: config.configVersion,
    sequence: 10n,
    idleAssets: 20_000_000n,
    economicSupply: 100_000_000n,
    storageLovelace: 2_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 5_000_000n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: NOW_MS - 60_000n,
      hwmNum: 100_000_001n,
      hwmDen: 100_001_000n,
    },
    managed: isManaged
      ? {
          strategyNonce: 3n,
          deployedValue: 85_000_000n,
          liabilities: 0n,
          navAnchorNum: 100_000_001n,
          navAnchorDen: 100_001_000n,
          positionSlots: [],
        }
      : null,
    epoch: defaultEpoch,
    ...overrides,
  };
}

function makeReadResponse(
  config: ConfigDatum,
  state: StateDatum,
  opts: { envCbor?: string | null; nowMs?: bigint; omitStateCbor?: boolean; refScripts?: Record<string, string | null> } = {},
): VaultReadResponse {
  const nowMs = opts.nowMs ?? NOW_MS;
  const stateRef = `${"50".repeat(32)}#0`;
  const configRef = `${"51".repeat(32)}#0`;
  const shareAsset = shareAssetOf(config.vaultId, config.terms.shareProfile);
  const basis: BasisCursor = {
    slot: Number(posixMsToSlot(nowMs, SLOT_CFG, false)),
    blockHash: "aa".repeat(32),
    stateRef,
    sequence: state.sequence.toString(),
    configVersion: Number(state.configVersion),
    strategyNonce: state.managed ? state.managed.strategyNonce.toString() : "0",
  };
  const ep = state.epoch;
  return {
    vaultId: config.vaultId,
    basis,
    asOfPosixMs: Number(nowMs),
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
        epoch: ep
          ? {
              phase: ep.phase,
              epochId: ep.epochId.toString(),
              sealedAt: ep.sealedAt !== null ? Number(ep.sealedAt) : null,
              sealedSequence: ep.sealedSequence !== null ? ep.sealedSequence.toString() : null,
              readyAt: ep.readyAt !== null ? Number(ep.readyAt) : null,
              lockedEpochX: ep.lockedEpochX.toString(),
              lockedEpochY: ep.lockedEpochY.toString(),
              totalSealedDeposits: ep.totalSealedDeposits.toString(),
              totalSealedRedemptions: ep.totalSealedRedemptions.toString(),
              realizedExitLiquidity: ep.realizedExitLiquidity.toString(),
              fillNumerator: ep.fillNumerator.toString(),
              fillDenominator: ep.fillDenominator.toString(),
              settledDeposits: ep.settledDeposits.toString(),
              settledRedemptions: ep.settledRedemptions.toString(),
            }
          : null,
        ...(opts.omitStateCbor ? {} : { stateCbor: encodePlutusDataHex(encodeStateDatum(state)) }),
      },
    },
    nav: {
      vaultId: config.vaultId,
      basis,
      asOfSlot: basis.slot,
      strategyNonce: basis.strategyNonce,
      provenance: ep && (ep.phase === "EpochSealed" || ep.phase === "EpochRealizing") ? "epoch_attested" : "pull_oracle",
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
        ...(opts.omitStateCbor ? { datumCbor: null } : { datumCbor: encodePlutusDataHex(encodeStateDatum(state)) }),
      },
      metadataUtxo: null,
      cip113CustodyUtxos: [],
      referenceScripts: opts.refScripts ?? {},
      valuationEnvelopeCbor: opts.envCbor ?? null,
    },
  };
}

function makeTier2RequestDto(
  config: ConfigDatum,
  opts: {
    txByte: string;
    kind: "deposit" | "redeem";
    offered: bigint;
    minimumOutput?: bigint;
    epochId: bigint | null;
    allowPartialFill?: boolean;
    carryLovelace?: bigint;
    settlerFee?: bigint;
    createdSlot?: number;
    deadlinePosixMs?: bigint;
    deliveryMode?: "direct_delivery" | "funded_claim";
    configVersion?: number | null;
    bodyConfigVersion?: number;
  },
): RequestDto {
  const carry = opts.carryLovelace ?? 4_000_000n;
  const fee = opts.settlerFee ?? 1_000_000n;
  const shareAsset = shareAssetOf(config.vaultId, config.terms.shareProfile);
  const shareKey = shareAsset.kind === "NativeAsset" ? assetKey(shareAsset.policy, shareAsset.name).toLowerCase() : "";
  const utxoValue: Record<string, string> =
    opts.kind === "deposit"
      ? { lovelace: (carry + fee + opts.offered).toString() }
      : { lovelace: (carry + fee).toString(), [shareKey]: opts.offered.toString() };

  return {
    requestRef: `${opts.txByte.repeat(32)}#0`,
    vaultId: config.vaultId,
    status: "open",
    recovery: {
      vaultId: config.vaultId,
      controller: `vk:${VKH_USER}`,
      refundAddress: USER_BECH32,
      deadlinePosixMs: Number(opts.deadlinePosixMs ?? (NOW_MS + 1_200_000n)),
    },
    configVersion: opts.configVersion !== undefined ? opts.configVersion : 1,
    parentRequestRef: null,
    utxoValue,
    bodyValid: true,
    valueValid: true,
    body: {
      configVersion: opts.bodyConfigVersion ?? 1,
      kind: opts.kind,
      offered: opts.offered.toString(),
      minimumOutput: (opts.minimumOutput ?? 1n).toString(),
      receiver: USER_BECH32,
      deliveryMode: opts.deliveryMode ?? "direct_delivery",
      carryLovelace: carry.toString(),
      settlerFee: fee.toString(),
      allowPartialFill: opts.allowPartialFill ?? true,
      epochId: opts.epochId !== null ? opts.epochId.toString() : null,
    },
    cip113EscrowUtxo: null,
    ...(opts.createdSlot !== undefined ? { createdSlot: opts.createdSlot } : {}),
  };
}

describe("@cvs/keeper K4: EpochKeeperWorker & Tier-2 SettleBatchWorker", () => {
  it("drives full autonomous EpochKeeperWorker lifecycle (Open -> SealEpoch -> BeginRealizing -> LockEpochReady -> CompleteEpoch) with Mode 3 NAV & Risk-2 owedFees cap", async () => {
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

    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh });
    let curState = makeTier2State(cfg, { idleAssets: 20_000_000n }); // 20M idle - 5M owedFees = 15M free cash!
    let curEnvCbor: string | null = null;
    const curNowMs = NOW_MS;
    const reqUrls: string[] = [];

    // Open requests: 1 deposit (10M, ep 1), 1 redeem (40M shares, ep 1), 1 future-epoch redeem (ep 2 -> must ignore!)
    const openReqs: RequestDto[] = [
      makeTier2RequestDto(cfg, { txByte: "61", kind: "deposit", offered: 10_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 5 }),
      makeTier2RequestDto(cfg, { txByte: "62", kind: "redeem", offered: 40_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 4 }),
      makeTier2RequestDto(cfg, { txByte: "63", kind: "redeem", offered: 5_000_000n, epochId: 2n, createdSlot: BASE_SLOT - 3 }),
    ];

    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/requests")) {
          reqUrls.push(url.search);
          return new Response(JSON.stringify({ items: openReqs, nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, curState, { envCbor: curEnvCbor, nowMs: curNowMs })), { status: 200 });
      },
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const events: KeeperTelemetryEvent[] = [];
    const worker = new EpochKeeperWorker({ client, adapter, wallet, onEvent: (e) => events.push(e) });
    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: cfg,
      nowMs: () => curNowMs,
      epochKeeper: { enabled: true, minRequestsToSeal: 1, realizingTimeoutMs: 120_000n },
    };

    // Step 1: EpochOpen -> SealEpoch (must NOT pass epochId query param to indexer!)
    const rSeal = await worker.runVault(vaultCfg);
    assert.equal(rSeal.kind, "submitted");
    assert.equal(rSeal.action, "SealEpoch");
    assert.ok(!reqUrls[0]!.includes("epochId="), "must not filter exact epochId at indexer");
    const sealDec = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), { strictCanonical: true });
    curState = decodeStateDatum(sealDec.body.outputs[0]!.inlineDatum!);
    assert.equal(curState.epoch?.phase, "EpochSealed");
    assert.equal(curState.epoch?.totalSealedDeposits, 10_000_000n);
    assert.equal(curState.epoch?.totalSealedRedemptions, 40_000_000n);
    assert.equal(curState.epoch?.sealedSequence, 11n);

    // Step 2: EpochSealed -> BeginRealizing (idle=20M, owedFees=5M -> free 15M < ~40M required!)
    const rRealize = await worker.runVault(vaultCfg);
    assert.equal(rRealize.kind, "submitted");
    assert.equal(rRealize.action, "BeginRealizing");
    const realDec = decodeConwayTransaction(hexToBytes(adapter.submitted[1]!.txHex), { strictCanonical: true });
    curState = decodeStateDatum(realDec.body.outputs[0]!.inlineDatum!);
    assert.equal(curState.epoch?.phase, "EpochRealizing");

    // Step 3: Manager partially unwinds 30M -> idle=50M, strategyNonce=4; Mode 3 EpochAttested NAV published!
    // Free cash = 50M - 5M owedFees = 45M >= ~39.9M needed for 100% full fill!
    curState = {
      ...curState,
      sequence: curState.sequence + 1n,
      idleAssets: 50_000_000n,
      managed: { ...curState.managed!, strategyNonce: 4n, deployedValue: 55_000_000n },
    };
    curEnvCbor = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: H_VID,
        denomAsset: { kind: "Ada" },
        basis: { kind: "EpochAttested", epochId: 1n, sealedSeq: 11n, strategyNonce: 4n },
        validity: { validFrom: curNowMs - 10_000n, validTo: curNowMs + 240_000n },
        grossAssets: 55_000_000n,
        totalLiabilities: 0n,
        netEquity: 55_000_000n,
      },
      { vaultId: H_VID, mode: "EPOCH_ID", config: makeReadResponse(cfg, curState).snapshot!.config },
    );

    const rLock = await worker.runVault(vaultCfg);
    assert.equal(rLock.kind, "submitted");
    assert.equal(rLock.action, "LockEpochReady");
    assert.equal(rLock.fillNumerator, 1n);
    assert.equal(rLock.fillDenominator, 1n);
    assert.ok(rLock.exitLiquidity! <= curState.idleAssets - curState.fees!.owedFees, "Risk-2: exitLiquidity must never promise owedFees");
    const lockDec = decodeConwayTransaction(hexToBytes(adapter.submitted[2]!.txHex), { strictCanonical: true });
    curState = decodeStateDatum(lockDec.body.outputs[0]!.inlineDatum!);
    assert.equal(curState.epoch?.phase, "EpochReady");
    assert.equal(curState.epoch?.realizedExitLiquidity, rLock.exitLiquidity);

    // Step 4: EpochReady while undrained -> skips cleanly ("epoch_ready_draining")
    const rWait = await worker.runVault(vaultCfg);
    assert.equal(rWait.kind, "skipped");
    assert.equal(rWait.reason, "epoch_ready_draining");

    // Step 5: Once fully drained -> permissionless CompleteEpoch -> EpochOpen (epochId=2)
    curState = {
      ...curState,
      sequence: curState.sequence + 1n,
      epoch: {
        ...curState.epoch!,
        settledDeposits: curState.epoch!.totalSealedDeposits,
        settledRedemptions: curState.epoch!.totalSealedRedemptions,
      },
    };
    const rDone = await worker.runVault(vaultCfg);
    assert.equal(rDone.kind, "submitted");
    assert.equal(rDone.action, "CompleteEpoch");
    const doneDec = decodeConwayTransaction(hexToBytes(adapter.submitted[3]!.txHex), { strictCanonical: true });
    const finalState = decodeStateDatum(doneDec.body.outputs[0]!.inlineDatum!);
    assert.equal(finalState.epoch?.phase, "EpochOpen");
    assert.equal(finalState.epoch?.epochId, 2n);
    assert.ok(events.filter((e) => e.type === "epoch_transitioned").length === 4);
  });

  it("caps exitLiquidity strictly by (idleAssets - accruedOwedFees) and locks partial fill after realizingTimeoutMs", async () => {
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

    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh, exitBps: 0n });
    // Idle = 25M, owedFees = 5M -> Risk-2 feeProtectedIdle = 20M! Sealed redemptions = 40M shares at 1:1 -> 50% partial fill!
    const realizingState = makeTier2State(cfg, {
      idleAssets: 25_000_000n,
      economicSupply: 100_000_000n,
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: NOW_MS - 60_000n, hwmNum: 100_000_001n, hwmDen: 100_001_000n },
      managed: { strategyNonce: 4n, deployedValue: 80_000_000n, liabilities: 0n, navAnchorNum: 100_000_001n, navAnchorDen: 100_001_000n, positionSlots: [] },
      epoch: {
        ...initialEpochState(),
        epochId: 1n,
        phase: "EpochRealizing",
        sealedAt: NOW_MS - 60_000n,
        sealedSequence: 10n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 40_000_000n,
      },
    });

    // Pure math check: feeProtectedIdle = 20M < 40M full -> locks partial fill <= 20M!
    const calc = computeProRataLockParams({
      idleAssets: 25_000_000n, e0: 105_000_000n, sPre: 100_000_000n,
      virtualAssets: 1n, virtualShares: 1_000n, health: { kind: "Healthy" },
      feesSchedule: cfg.terms.fees, feesIn: realizingState.fees, totalSealedRedemptions: 40_000_000n, txLower: NOW_MS,
    });
    assert.equal(calc.ok, true);
    if (calc.ok) {
      assert.equal(calc.isFullFill, false);
      assert.ok(calc.exitLiquidity <= 20_000_000n, `exitLiquidity (${calc.exitLiquidity}) must respect Risk-2 feeProtectedIdle (20M)`);
      assert.ok(calc.fillNum < calc.fillDen);
      assert.equal(calc.bounds.ok, true);
    }

    let curNowMs = NOW_MS;
    const envCbor = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: H_VID,
        denomAsset: { kind: "Ada" },
        basis: { kind: "EpochAttested", epochId: 1n, sealedSeq: 10n, strategyNonce: 4n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 300_000n },
        grossAssets: 80_000_000n,
        totalLiabilities: 0n,
        netEquity: 80_000_000n,
      },
      { vaultId: H_VID, mode: "EPOCH_ID", config: makeReadResponse(cfg, realizingState).snapshot!.config },
    );

    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, realizingState, { envCbor, nowMs: curNowMs })), { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker = new EpochKeeperWorker({ client, adapter, wallet });
    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: cfg,
      nowMs: () => curNowMs,
      epochKeeper: { enabled: true, realizingTimeoutMs: 120_000n },
    };

    // Before realizingTimeoutMs (60s < 120s): waits for full liquidity
    const rWait = await worker.runVault(vaultCfg);
    assert.equal(rWait.kind, "skipped");
    assert.equal(rWait.reason, "awaiting_realization_liquidity");

    // Advance past realizingTimeoutMs (150s >= 120s): locks partial fill with feeProtectedIdle cap!
    curNowMs = NOW_MS + 90_000n;
    const rPartial = await worker.runVault(vaultCfg);
    assert.equal(rPartial.kind, "submitted");
    assert.equal(rPartial.action, "LockEpochReady");
    assert.ok(rPartial.exitLiquidity! <= 20_000_000n);
    assert.ok(rPartial.fillNumerator! < rPartial.fillDenominator!);
  });

  it("executes mandatory Impaired AbortEpoch, permissionless Insolvent & post-TTL AbortEpoch, and permissionless post-TTL CompleteEpoch", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const otherKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const otherAddr: Address = { paymentCredential: { type: "VerificationKey", hash: otherKp.vkh }, stakeCredential: null };
    const managerWallet: KeeperWalletConfig = {
      signerAddress: keeperAddr, settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential], auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0, slotConfig: SLOT_CFG,
    };
    const permissionlessWallet: KeeperWalletConfig = {
      signerAddress: otherAddr, settlerRewardAddress: otherAddr,
      userCredentials: [otherAddr.paymentCredential],
      networkId: 0, slotConfig: SLOT_CFG,
    };

    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh, maxRequestTtlMs: 600_000n, epochDrainTimeoutMs: 120_000n });

    const runOne = async (st: StateDatum, w: KeeperWalletConfig, kp: Awaited<ReturnType<typeof createMockEd25519Keypair>>, nowMs = NOW_MS, openReqs: RequestDto[] = []) => {
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: async (input) => {
          if (String(input).includes("/requests")) {
            return new Response(JSON.stringify({ items: openReqs, nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
          }
          return new Response(JSON.stringify(makeReadResponse(cfg, st, { nowMs })), { status: 200 });
        },
      });
      const adapter = new InMemoryMockTxAdapter({ keypairs: [kp], networkId: 0, slotConfig: SLOT_CFG });
      const worker = new EpochKeeperWorker({ client, adapter, wallet: w });
      const res = await worker.runVault({ vaultId: H_VID, config: cfg, nowMs: () => nowMs, epochKeeper: { enabled: true } });
      return { res, adapter };
    };

    // 1. Impaired + totalSealedDeposits > 0 -> mandatory authorized AbortEpoch
    const impairedSealed = makeTier2State(cfg, {
      health: { kind: "Impaired" },
      epoch: { ...initialEpochState(), epochId: 3n, phase: "EpochSealed", sealedAt: NOW_MS - 30_000n, sealedSequence: 10n, totalSealedDeposits: 10_000_000n, totalSealedRedemptions: 0n },
    });
    const r1 = await runOne(impairedSealed, managerWallet, keeperKp);
    assert.equal(r1.res.kind, "submitted");
    assert.equal(r1.res.action, "AbortEpoch");
    const dec1 = decodeConwayTransaction(hexToBytes(r1.adapter.submitted[0]!.txHex), { strictCanonical: true });
    assert.equal(decodeEpochLogicRedeemer(dec1.witnessSet.redeemers.find((r) => r.tag === "withdraw")!.data).action.kind, "AbortEpoch");
    assert.equal(decodeStateDatum(dec1.body.outputs[0]!.inlineDatum!).epoch?.epochId, 4n);

    // 2. EpochOpen + Impaired: deposit-only skipped, redemption-only sealed with sealedDeposits === 0n!
    const impairedOpen = makeTier2State(cfg, { health: { kind: "Impaired" } });
    const depOnly = [makeTier2RequestDto(cfg, { txByte: "71", kind: "deposit", offered: 10_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 2, deadlinePosixMs: NOW_MS + 300_000n })];
    const r2a = await runOne(impairedOpen, managerWallet, keeperKp, NOW_MS, depOnly);
    assert.equal(r2a.res.kind, "skipped");
    assert.equal(r2a.res.reason, "impaired_blocks_deposit_seal");

    const depPlusRed = [
      ...depOnly,
      makeTier2RequestDto(cfg, { txByte: "72", kind: "redeem", offered: 10_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 2, deadlinePosixMs: NOW_MS + 300_000n }),
    ];
    const r2b = await runOne(impairedOpen, managerWallet, keeperKp, NOW_MS, depPlusRed);
    assert.equal(r2b.res.kind, "submitted");
    assert.equal(r2b.res.action, "SealEpoch");
    const dec2b = decodeConwayTransaction(hexToBytes(r2b.adapter.submitted[0]!.txHex), { strictCanonical: true });
    const st2b = decodeStateDatum(dec2b.body.outputs[0]!.inlineDatum!);
    assert.equal(st2b.epoch?.totalSealedDeposits, 0n);
    assert.equal(st2b.epoch?.totalSealedRedemptions, 10_000_000n);

    // 3. Insolvent -> permissionless AbortEpoch (unrelated third-party wallet!)
    const insolventSealed = makeTier2State(cfg, {
      health: { kind: "Insolvent" },
      epoch: { ...initialEpochState(), epochId: 5n, phase: "EpochSealed", sealedAt: NOW_MS - 30_000n, sealedSequence: 10n, totalSealedDeposits: 0n, totalSealedRedemptions: 10_000_000n },
    });
    const r3 = await runOne(insolventSealed, permissionlessWallet, otherKp);
    assert.equal(r3.res.kind, "submitted");
    assert.equal(r3.res.action, "AbortEpoch");

    // 4. Post-TTL EpochRealizing -> permissionless AbortEpoch!
    const postTtlRealizing = makeTier2State(cfg, {
      epoch: { ...initialEpochState(), epochId: 6n, phase: "EpochRealizing", sealedAt: NOW_MS - 700_000n, sealedSequence: 10n, totalSealedDeposits: 0n, totalSealedRedemptions: 10_000_000n },
    });
    const r4 = await runOne(postTtlRealizing, permissionlessWallet, otherKp);
    assert.equal(r4.res.kind, "submitted");
    assert.equal(r4.res.action, "AbortEpoch");

    // 5. Post-TTL EpochReady (undrained) -> permissionless CompleteEpoch!
    const postTtlReady = makeTier2State(cfg, {
      epoch: {
        ...initialEpochState(), epochId: 7n, phase: "EpochReady",
        sealedAt: NOW_MS - 700_000n, sealedSequence: 10n, readyAt: NOW_MS - 400_000n,
        lockedEpochX: 100_000_001n, lockedEpochY: 100_001_000n,
        totalSealedDeposits: 10_000_000n, totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n, fillNumerator: 1n, fillDenominator: 1n,
        settledDeposits: 0n, settledRedemptions: 0n,
      },
    });
    const r5 = await runOne(postTtlReady, permissionlessWallet, otherKp);
    assert.equal(r5.res.kind, "submitted");
    assert.equal(r5.res.action, "CompleteEpoch");
  });

  it("SettleBatchWorker drains Tier-2 EpochReady with blind-sealing, partial-fill remainder UTxO, allowPartialFill/dust filtering, epochBatchLogic ref, and CBOR tamper rejection", async () => {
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

    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh, exitBps: 0n, minPartialRemainder: 2_000_000n });
    const sealedSlot = BASE_SLOT - 20;
    const sealedAtMs = slotToPosixMs(BigInt(sealedSlot), SLOT_CFG);
    const readyState = makeTier2State(cfg, {
      idleAssets: 40_000_000n,
      economicSupply: 100_000_000n,
      epoch: {
        epochId: 4n,
        phase: "EpochReady",
        sealedAt: sealedAtMs,
        sealedSequence: 10n,
        readyAt: NOW_MS - 5_000n,
        lockedEpochX: 100_000_001n,
        lockedEpochY: 100_001_000n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 30_000_000n,
        realizedExitLiquidity: 15_000_000n,
        fillNumerator: 1n,
        fillDenominator: 2n,
        settledDeposits: 0n,
        settledRedemptions: 0n,
      },
    });

    // Verify 14-field EpochStateDto reconstruction WITHOUT stateCbor!
    const noCborRead = makeReadResponse(cfg, { ...readyState, managed: null }, { omitStateCbor: true });
    const reconstructed = decodeOrReconstructStateDatum(noCborRead, makeTier2Config({ managed: false, settlerVkh: keeperKp.vkh }));
    assert.deepEqual(reconstructed.epoch, readyState.epoch);

    const validPartialRedeem = makeTier2RequestDto(cfg, {
      txByte: "81", kind: "redeem", offered: 20_000_000n, epochId: 4n, allowPartialFill: true,
      carryLovelace: 4_000_000n, settlerFee: 1_000_000n, createdSlot: sealedSlot,
    });
    const postSealFrontRun = makeTier2RequestDto(cfg, {
      txByte: "82", kind: "redeem", offered: 10_000_000n, epochId: 4n, allowPartialFill: true,
      createdSlot: sealedSlot + 1, // AFTER sealedAtSlot -> MUST be filtered by blind-sealing!
    });
    const futureEpochReq = makeTier2RequestDto(cfg, {
      txByte: "83", kind: "redeem", offered: 10_000_000n, epochId: 5n, allowPartialFill: true,
      createdSlot: sealedSlot - 1, // epochId 5 > 4 -> MUST be skipped!
    });
    const noPartialFlagReq = makeTier2RequestDto(cfg, {
      txByte: "84", kind: "redeem", offered: 10_000_000n, epochId: 4n, allowPartialFill: false,
      createdSlot: sealedSlot - 1, // allowPartialFill === false under 1/2 fill -> MUST be skipped!
    });
    const dustReq = makeTier2RequestDto(cfg, {
      txByte: "85", kind: "redeem", offered: 2_000_000n, epochId: 4n, allowPartialFill: true,
      createdSlot: sealedSlot - 1, // offered <= minPartialRemainder (2M) -> filled === 0 -> MUST be skipped!
    });
    const underfundedSplitReq = makeTier2RequestDto(cfg, {
      txByte: "86", kind: "redeem", offered: 10_000_000n, epochId: 4n, allowPartialFill: true,
      carryLovelace: 500_000n, settlerFee: 0n, createdSlot: sealedSlot - 1, // insufficient carry for remainder min-UTxO!
    });

    const epochBatchRef = `${"99".repeat(32)}#7`;
    const allReqs = [validPartialRedeem, postSealFrontRun, futureEpochReq, noPartialFlagReq, dustReq, underfundedSplitReq];
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(JSON.stringify({ items: allReqs, nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, readyState, { refScripts: { epochBatchLogic: epochBatchRef } })), { status: 200 });
      },
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const settler = new SettleBatchWorker({ client, adapter, wallet });

    const res = await settler.runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(res.kind, "submitted");
    assert.equal(res.itemCount, 1, "Only validPartialRedeem should survive all Tier-2 filters");

    const dec = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), { strictCanonical: true });
    assert.ok(dec.body.referenceInputs.some((r) => `${r.transactionId}#${r.outputIndex}` === epochBatchRef), "must reference epochBatchLogic");
    const nextState = decodeStateDatum(dec.body.outputs[0]!.inlineDatum!);
    assert.equal(nextState.epoch?.settledRedemptions, 20_000_000n);
    assert.equal(nextState.economicSupply, 90_000_000n); // 10M shares filled & burned!

    // Verify exact continuation remainder RequestDatum output
    const remOut = dec.body.outputs[2]!;
    assert.equal(remOut.address.paymentCredential.hash, cfg.modules.requestGuard);
    const remDatum = decodeRequestDatum(remOut.inlineDatum!);
    assert.equal(remDatum.economicBody.offered, 10_000_000n);
    assert.equal(remDatum.economicBody.epochId, 5n); // ep.epochId + 1
    assert.equal(remDatum.economicBody.allowPartialFill, true);
    assert.equal(remDatum.economicBody.settlerFee, 500_000n);

    // Tamper test: corrupt remainder output epochId in CBOR -> verifyBatchOutputsInCbor MUST reject BEFORE signTx!
    const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    let signCalled = false;
    const evilAdapter: TxAdapter = {
      name: "evil-epoch-settler",
      getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
        const ev = await baseAdapter.buildAndEvaluate(plan);
        const d = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
        const tamperedOutputs = d.body.outputs.map((o, idx) =>
          idx === 2 ? { address: o.address, value: { lovelace: o.value.lovelace, assets: {} }, datum: o.inlineDatum } : { address: o.address, value: o.value, datum: o.inlineDatum },
        );
        const rebuilt = encodeConwayTransaction({
          body: {
            networkId: d.body.networkId ?? 0, inputs: d.body.inputs, referenceInputs: d.body.referenceInputs,
            outputs: tamperedOutputs, feeLovelace: d.body.feeLovelace, ttl: d.body.ttl,
            validityIntervalStart: d.body.validityIntervalStart,
            mints: plan.mints.map((m) => ({ policy: m.policy, tokens: m.tokens })),
            withdrawals: d.body.withdrawals.map((w) => ({ credential: w.credential, lovelace: w.lovelace })),
            collateralInputs: d.body.collateralInputs,
            collateralReturn: d.body.collateralReturn ? { address: d.body.collateralReturn.address, value: d.body.collateralReturn.value, datum: null } : null,
            totalCollateral: d.body.totalCollateral, requiredSigners: d.body.requiredSigners,
          },
          witnessSet: { redeemers: d.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })) },
        });
        return { ...ev, txHex: rebuilt.txHex, txBodyHex: rebuilt.txBodyHex, txBodyHash: rebuilt.txBodyHash };
      },
      async signTx(ev) {
        signCalled = true;
        return baseAdapter.signTx(ev);
      },
      submitTx: (s) => baseAdapter.submitTx(s),
    };
    const evilSettler = new SettleBatchWorker({ client, adapter: evilAdapter, wallet });
    const badRes = await evilSettler.runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(badRes.kind, "error");
    assert.match(badRes.error ?? "", /Epoch\.SettleBatch CBOR verification failed/);
    assert.equal(signCalled, false);
  });

  it("FeeCollectorWorker skips zero-oracle ClaimUnderlying during EpochReady on ManagedVault (Risk-2 protection)", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr, settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential], auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0, slotConfig: SLOT_CFG,
    };
    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh });
    const readyState = makeTier2State(cfg, {
      idleAssets: 30_000_000n,
      epoch: {
        ...initialEpochState(), epochId: 2n, phase: "EpochReady",
        sealedAt: NOW_MS - 60_000n, sealedSequence: 10n, readyAt: NOW_MS - 10_000n,
        lockedEpochX: 100_000_001n, lockedEpochY: 100_001_000n,
        totalSealedDeposits: 0n, totalSealedRedemptions: 10_000_000n,
        realizedExitLiquidity: 10_000_000n, fillNumerator: 1n, fillDenominator: 1n,
      },
    });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, readyState)), { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker = new FeeCollectorWorker({ client, adapter, wallet });
    const res = await worker.runVault({
      vaultId: H_VID, config: cfg, nowMs: () => NOW_MS,
      feeCollector: { enabled: true, mode: "ClaimUnderlying", minFeeCollectAmount: 1_000_000n },
    });
    assert.equal(res.kind, "skipped");
    assert.equal(res.reason, "epoch_ready_blocks_underlying_fee_claim");
    assert.equal(adapter.submitted.length, 0);
  });

  it("KeeperRunner enforces exact tick order, stateUtxo anti-contention, same-tick EpochReady draining, claimsOnly isolation, and backward compatibility", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr, settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential], auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0, slotConfig: SLOT_CFG,
    };
    const m0 = await generateCommitteeMember();
    const attestor = createEd25519CommitteeAttestor({
      networkDomain: NETWORK_DOMAIN,
      signers: [{ index: 0, privateKeyPkcs8Der: m0.pkcs8Der }],
    });

    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh });
    let curState = makeTier2State(cfg);
    let publishedEnv: string | null = null;
    const req = makeTier2RequestDto(cfg, { txByte: "a1", kind: "deposit", offered: 10_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 2 });
    const events: KeeperTelemetryEvent[] = [];

    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input, init) => {
        const url = new URL(String(input));
        const tip = { slot: BASE_SLOT, blockHash: "aa".repeat(32) };
        if (url.pathname === "/v1/internal/nav-snapshots") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { envelopeCbor: string };
          publishedEnv = body.envelopeCbor;
          return new Response(JSON.stringify({ id: 1, vaultId: H_VID, basisKind: "STRATEGY_NONCE", basisKey: "3", asOfSlot: BASE_SLOT, deduplicated: false, dependsOnUtxosCount: 0, createdAt: "2026-01-01T00:00:00Z" }), { status: 201 });
        }
        if (url.pathname.endsWith("/requests")) {
          return new Response(JSON.stringify({ items: [req], nextCursor: null, tip }), { status: 200 });
        }
        if (url.pathname.endsWith("/claims") || url.pathname.endsWith("/cip113-escrows")) {
          return new Response(JSON.stringify({ items: [], nextCursor: null, tip }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, curState, { envCbor: publishedEnv })), { status: 200 });
      },
    });

    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: cfg,
      nowMs: () => NOW_MS,
      navPublisher: {
        calculator: async () => ({ grossAssets: 85_000_000n, totalLiabilities: 0n }),
        attestor,
        auth: { bearerToken: "tok" },
      },
      epochKeeper: { enabled: true },
      feeCollector: { enabled: true, mode: "ClaimUnderlying" },
    };

    // 1. Tick 1 (EpochOpen): PullOracleNavPublisher -> EpochKeeperWorker submits SealEpoch -> SettleBatchWorker & FeeCollectorWorker BOTH skip ("state_utxo_spent_by_epoch")!
    const adapter1 = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const runner = new KeeperRunner({
      client, adapter: adapter1, wallet, vaults: [vaultCfg],
      enableEpochKeeper: true, enableFeeCollector: true, nowMs: () => NOW_MS,
      onEvent: (e) => events.push(e),
    });
    const t1 = await runner.runOnce();
    assert.equal(t1.navPublished, 1);
    assert.equal(t1.epochActions, 1);
    assert.equal(t1.settled[0]?.kind, "skipped");
    assert.equal(t1.settled[0]?.reason, "state_utxo_spent_by_epoch");
    assert.equal(t1.feeCollections[0]?.kind, "skipped");
    assert.equal(t1.feeCollections[0]?.reason, "state_utxo_spent_by_epoch");
    const evTypes = events.map((e) => e.type);
    assert.ok(evTypes.indexOf("nav_published") < evTypes.indexOf("epoch_transitioned"));
    assert.ok(evTypes.indexOf("epoch_transitioned") < evTypes.indexOf("batch_skipped"));
    assert.ok(evTypes.indexOf("batch_skipped") < evTypes.indexOf("fee_skipped"));

    // 2. Tick 2 (EpochReady undrained): EpochKeeperWorker skips ("epoch_ready_draining") -> SettleBatchWorker drains IMMEDIATELY in the SAME tick -> FeeCollector skips ("state_utxo_spent_by_settler")!
    curState = makeTier2State(cfg, {
      epoch: {
        ...initialEpochState(), epochId: 1n, phase: "EpochReady",
        sealedAt: NOW_MS - 1_000n, sealedSequence: 10n, readyAt: NOW_MS - 1_000n,
        lockedEpochX: 100_000_001n, lockedEpochY: 100_001_000n,
        totalSealedDeposits: 10_000_000n, totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n, fillNumerator: 1n, fillDenominator: 1n,
      },
    });
    const t2 = await runner.runOnce();
    assert.equal(t2.epochActions, 0);
    assert.equal(t2.epochResults[0]?.reason, "epoch_ready_draining");
    assert.equal(t2.settled[0]?.kind, "submitted");
    assert.equal(t2.settled[0]?.itemCount, 1);
    assert.equal(t2.feeCollections[0]?.kind, "skipped");
    assert.equal(t2.feeCollections[0]?.reason, "state_utxo_spent_by_settler");

    // 3. claimsOnly: true MUST NOT run EpochKeeperWorker
    const claimsRunner = new KeeperRunner({
      client, adapter: adapter1, wallet, vaults: [vaultCfg],
      claimsOnly: true, enableEpochKeeper: true, nowMs: () => NOW_MS,
    });
    const tClaims = await claimsRunner.runOnce();
    assert.equal(tClaims.epochActions, 0);
    assert.equal(tClaims.epochResults.length, 0);

    // 4. Backward compatibility: omitting enableEpochKeeper defaults to false!
    curState = makeTier2State(cfg);
    const compatRunner = new KeeperRunner({
      client, adapter: adapter1, wallet, vaults: [vaultCfg], nowMs: () => NOW_MS,
    });
    const tCompat = await compatRunner.runOnce();
    assert.equal(tCompat.epochActions, 0);
    assert.equal(tCompat.epochResults.length, 0);
  });

  it("Round-1 [H-1]: verifyBatchOutputsInCbor rejects FundedClaim datum tamper, remainder controller/receiver tamper, and output-index collision BEFORE signTx (while passing valid FundedClaim ADA redemption)", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const attackerKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const attackerAddr: Address = { paymentCredential: { type: "VerificationKey", hash: attackerKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeTier2Config({ managed: false, managerVkh: null, settlerVkh: keeperKp.vkh, exitBps: 0n, minPartialRemainder: 2_000_000n });
    const sealedSlot = BASE_SLOT - 20;
    const sealedAtMs = slotToPosixMs(BigInt(sealedSlot), SLOT_CFG);
    const readyState = makeTier2State(cfg, {
      idleAssets: 40_000_000n,
      economicSupply: 100_000_000n,
      epoch: {
        epochId: 4n,
        phase: "EpochReady",
        sealedAt: sealedAtMs,
        sealedSequence: 10n,
        readyAt: NOW_MS - 5_000n,
        lockedEpochX: 100_000_001n,
        lockedEpochY: 100_001_000n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 30_000_000n,
        realizedExitLiquidity: 15_000_000n,
        fillNumerator: 1n,
        fillDenominator: 2n,
        settledDeposits: 0n,
        settledRedemptions: 0n,
      },
    });
    const fundedClaimReq = makeTier2RequestDto(cfg, {
      txByte: "91", kind: "redeem", offered: 20_000_000n, epochId: 4n, allowPartialFill: true,
      deliveryMode: "funded_claim", carryLovelace: 4_000_000n, settlerFee: 1_000_000n, createdSlot: sealedSlot,
    });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(JSON.stringify({ items: [fundedClaimReq], nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, readyState)), { status: 200 });
      },
    });

    // 1. Baseline: honest FundedClaim ADA partial-fill redemption passes verifyBatchOutputsInCbor
    const honestAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    let honestEv!: EvaluatedTx;
    const honestSpy: TxAdapter = {
      name: "honest-spy",
      getUtxosAt: (a) => honestAdapter.getUtxosAt(a),
      getProtocolParameters: () => honestAdapter.getProtocolParameters(),
      async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
        honestEv = await honestAdapter.buildAndEvaluate(plan);
        return honestEv;
      },
      signTx: (ev) => honestAdapter.signTx(ev),
      submitTx: (s) => honestAdapter.submitTx(s),
    };
    const honestRes = await new SettleBatchWorker({ client, adapter: honestSpy, wallet }).runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(honestRes.kind, "submitted");

    const runTampered = async (
      mutate: (d: ReturnType<typeof decodeConwayTransaction>, plan: TxPlan) => {
        outputs: Array<{ address: Address; value: { lovelace: bigint; assets: Record<string, bigint> }; datum: ReturnType<typeof decodeConwayTransaction>["body"]["outputs"][number]["inlineDatum"] }>;
        redeemers: Array<{ tag: ReturnType<typeof decodeConwayTransaction>["witnessSet"]["redeemers"][number]["tag"]; index: number; data: ReturnType<typeof decodeConwayTransaction>["witnessSet"]["redeemers"][number]["data"]; exUnits: { mem: bigint; steps: bigint } }>;
      },
    ) => {
      const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      let signCalled = false;
      const evilAdapter: TxAdapter = {
        name: "evil-h1",
        getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
        getProtocolParameters: () => baseAdapter.getProtocolParameters(),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          const ev = await baseAdapter.buildAndEvaluate(plan);
          const d = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
          const mutated = mutate(d, plan);
          const rebuilt = encodeConwayTransaction({
            body: {
              networkId: d.body.networkId ?? 0, inputs: d.body.inputs, referenceInputs: d.body.referenceInputs,
              outputs: mutated.outputs, feeLovelace: d.body.feeLovelace, ttl: d.body.ttl,
              validityIntervalStart: d.body.validityIntervalStart,
              mints: plan.mints.map((m) => ({ policy: m.policy, tokens: m.tokens })),
              withdrawals: d.body.withdrawals.map((w) => ({ credential: w.credential, lovelace: w.lovelace })),
              collateralInputs: d.body.collateralInputs,
              collateralReturn: d.body.collateralReturn ? { address: d.body.collateralReturn.address, value: d.body.collateralReturn.value, datum: null } : null,
              totalCollateral: d.body.totalCollateral, requiredSigners: d.body.requiredSigners,
            },
            witnessSet: { redeemers: mutated.redeemers },
          });
          return { ...ev, txHex: rebuilt.txHex, txBodyHex: rebuilt.txBodyHex, txBodyHash: rebuilt.txBodyHash };
        },
        async signTx(ev) {
          signCalled = true;
          return baseAdapter.signTx(ev);
        },
        submitTx: (s) => baseAdapter.submitTx(s),
      };
      const res = await new SettleBatchWorker({ client, adapter: evilAdapter, wallet }).runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
      return { res, signCalled };
    };

    // 2. FundedClaim ClaimDatum receiver tamper -> rejected BEFORE signTx
    const claimTamper = await runTampered((d) => ({
      outputs: d.body.outputs.map((o, idx) => {
        if (idx === 1) {
          const cd = decodeClaimDatum(o.inlineDatum!);
          return { address: o.address, value: o.value, datum: encodeClaimDatum({ ...cd, receiver: attackerAddr }) };
        }
        return { address: o.address, value: o.value, datum: o.inlineDatum };
      }),
      redeemers: d.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })),
    }));
    assert.equal(claimTamper.res.kind, "error");
    assert.match(claimTamper.res.error ?? "", /FundedClaim ClaimDatum mismatch/);
    assert.equal(claimTamper.signCalled, false);

    // 3. Remainder RequestDatum controller & receiver tamper -> rejected BEFORE signTx (both E2E and direct verifyBatchOutputsInCbor)
    let capturedControllerEv: EvaluatedTx | null = null;
    const remControllerTamper = await runTampered((d) => ({
      outputs: d.body.outputs.map((o, idx) => {
        if (idx === 2) {
          const rd = decodeRequestDatum(o.inlineDatum!);
          return {
            address: o.address,
            value: o.value,
            datum: encodeRequestDatum({
              ...rd,
              recovery: { ...rd.recovery, controller: { kind: "Key", vkh: attackerKp.vkh } },
            }),
          };
        }
        return { address: o.address, value: o.value, datum: o.inlineDatum };
      }),
      redeemers: d.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })),
    }));
    assert.equal(remControllerTamper.res.kind, "error");
    assert.match(remControllerTamper.res.error ?? "", /remainder RequestDatum mismatch|remainderOutput recovery fields/);
    assert.equal(remControllerTamper.signCalled, false);

    const remReceiverTamper = await runTampered((d) => ({
      outputs: d.body.outputs.map((o, idx) => {
        if (idx === 2) {
          const rd = decodeRequestDatum(o.inlineDatum!);
          return {
            address: o.address,
            value: o.value,
            datum: encodeRequestDatum({
              ...rd,
              economicBody: { ...rd.economicBody, receiver: attackerAddr },
            }),
          };
        }
        return { address: o.address, value: o.value, datum: o.inlineDatum };
      }),
      redeemers: d.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })),
    }));
    assert.equal(remReceiverTamper.res.kind, "error");
    assert.match(remReceiverTamper.res.error ?? "", /remainder RequestDatum mismatch|remainderOutput/);
    assert.equal(remReceiverTamper.signCalled, false);

    // 4. Output-index collision & non-zero topupLovelace -> rejected BEFORE signTx
    const collisionTamper = await runTampered((d) => ({
      outputs: d.body.outputs.map((o) => ({ address: o.address, value: o.value, datum: o.inlineDatum })),
      redeemers: d.witnessSet.redeemers.map((r) => {
        if (r.tag === "withdraw") {
          const br = decodeBatchLogicRedeemer(r.data);
          return {
            tag: r.tag, index: r.index, exUnits: r.exUnits,
            data: encodeBatchLogicRedeemer({
              ...br,
              entries: br.entries.map((e) => ({ ...e, remainderOutput: e.outputIndex })),
            }),
          };
        }
        return { tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits };
      }),
    }));
    assert.equal(collisionTamper.res.kind, "error");
    assert.match(collisionTamper.res.error ?? "", /collides|collision/i);
    assert.equal(collisionTamper.signCalled, false);

    // 5. Direct unit verification of verifyBatchOutputsInCbor itself on tampered remainder controller & output-index collision
    const honestTx = honestAdapter.submitted[0]!;
    const honestDec = decodeConwayTransaction(hexToBytes(honestTx.txHex), { strictCanonical: true });
    const honestBatchRed = decodeBatchLogicRedeemer(honestDec.witnessSet.redeemers.find((r) => r.tag === "withdraw")!.data);
    const honestRemDatum = decodeRequestDatum(honestDec.body.outputs[2]!.inlineDatum!);
    const honestClaimDatum = decodeClaimDatum(honestDec.body.outputs[1]!.inlineDatum!);
    const directSel = [
      {
        item: {
          requestUtxo: {
            ref: honestBatchRed.entries[0]!.requestRef,
            address: { paymentCredential: { type: "Script" as const, hash: cfg.modules.requestGuard }, stakeCredential: null },
            value: { lovelace: 5_000_000n, assets: {} },
            datum: encodeRequestDatum(honestRemDatum),
            referenceScriptHash: null,
          },
          request: {
            ...honestRemDatum,
            economicBody: {
              ...honestRemDatum.economicBody,
              offered: 20_000_000n,
              carryLovelace: 4_000_000n,
              settlerFee: 1_000_000n,
              epochId: 4n,
            },
          },
        },
        kind: "RedeemExactShares" as const,
        offered: 20_000_000n,
        idleDelta: -honestClaimDatum.economicQuantity,
        eDelta: -honestClaimDatum.economicQuantity,
        fee: 0n,
        sOut: 0n,
        sIn: 10_000_000n,
        aNetOut: honestClaimDatum.economicQuantity,
        settledDeposits: 0n,
        settledRedemptions: 20_000_000n,
        settlerFee: 500_000n,
        entAsset: { kind: "Ada" as const },
        entQty: honestClaimDatum.economicQuantity,
        entPlBase: null,
        escPlBase: null,
        expectedDeliveryAda: honestDec.body.outputs[1]!.value.lovelace,
        remainderPlan: {
          remainder: honestRemDatum.economicBody.offered,
          remainderMinOut: honestRemDatum.economicBody.minimumOutput,
          carryRem: honestRemDatum.economicBody.carryLovelace,
          settlerFeeRem: honestRemDatum.economicBody.settlerFee,
          vERem: 0n,
        },
        usesUnderlyingEscrow: false,
        usesShareEscrow: false,
      },
    ];
    const rebuildEv = (
      outputs: Array<{ address: Address; value: { lovelace: bigint; assets: Record<string, bigint> }; datum: typeof honestDec.body.outputs[number]["inlineDatum"] }>,
      redeemers: Array<{ tag: typeof honestDec.witnessSet.redeemers[number]["tag"]; index: number; data: typeof honestDec.witnessSet.redeemers[number]["data"]; exUnits: { mem: bigint; steps: bigint } }>,
    ): EvaluatedTx => {
      const rebuilt = encodeConwayTransaction({
        body: {
          networkId: honestDec.body.networkId ?? 0, inputs: honestDec.body.inputs, referenceInputs: honestDec.body.referenceInputs,
          outputs, feeLovelace: honestDec.body.feeLovelace, ttl: honestDec.body.ttl,
          validityIntervalStart: honestDec.body.validityIntervalStart,
          mints: [],
          withdrawals: honestDec.body.withdrawals.map((w) => ({ credential: w.credential, lovelace: w.lovelace })),
          collateralInputs: honestDec.body.collateralInputs,
          collateralReturn: null, totalCollateral: honestDec.body.totalCollateral, requiredSigners: honestDec.body.requiredSigners,
        },
        witnessSet: { redeemers },
      });
      return {
        ...honestEv,
        txHex: rebuilt.txHex,
        txBodyHex: rebuilt.txBodyHex,
        txBodyHash: rebuilt.txBodyHash,
      };
    };
    const stateInputRef = honestBatchRed.stateInputRef;
    capturedControllerEv = rebuildEv(
      honestDec.body.outputs.map((o, idx) =>
        idx === 2
          ? { address: o.address, value: o.value, datum: encodeRequestDatum({ ...honestRemDatum, recovery: { ...honestRemDatum.recovery, controller: { kind: "Key", vkh: attackerKp.vkh } } }) }
          : { address: o.address, value: o.value, datum: o.inlineDatum },
      ),
      honestDec.witnessSet.redeemers.map((r) => ({ tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits })),
    );
    assert.throws(
      () => verifyBatchOutputsInCbor(capturedControllerEv!, cfg, stateInputRef, 4n, directSel),
      /Epoch\.SettleBatch CBOR verification failed: entry\[0\] remainder RequestDatum mismatch/,
    );
    const directCollisionEv = rebuildEv(
      honestDec.body.outputs.map((o) => ({ address: o.address, value: o.value, datum: o.inlineDatum })),
      honestDec.witnessSet.redeemers.map((r) =>
        r.tag === "withdraw"
          ? { tag: r.tag, index: r.index, exUnits: r.exUnits, data: encodeBatchLogicRedeemer({ ...honestBatchRed, entries: honestBatchRed.entries.map((e) => ({ ...e, remainderOutput: e.outputIndex })) }) }
          : { tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits },
      ),
    );
    assert.throws(
      () => verifyBatchOutputsInCbor(directCollisionEv, cfg, stateInputRef, 4n, directSel),
      /Epoch\.SettleBatch CBOR verification failed: output index collision/,
    );
    const directTopupEv = rebuildEv(
      honestDec.body.outputs.map((o) => ({ address: o.address, value: o.value, datum: o.inlineDatum })),
      honestDec.witnessSet.redeemers.map((r) =>
        r.tag === "withdraw"
          ? { tag: r.tag, index: r.index, exUnits: r.exUnits, data: encodeBatchLogicRedeemer({ ...honestBatchRed, entries: honestBatchRed.entries.map((e) => ({ ...e, topupLovelace: 1n })) }) }
          : { tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits },
      ),
    );
    assert.throws(
      () => verifyBatchOutputsInCbor(directTopupEv, cfg, stateInputRef, 4n, directSel),
      /Epoch\.SettleBatch CBOR verification failed: entry\[0\] non-zero topupLovelace/,
    );
  });

  it("Round-1 [H-2]: verifyEpochActionInCbor rejects compromised adapter substituting AbortEpoch or grieving LockEpochReady fillNum/fillDen BEFORE signTx", async () => {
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

    const cfg = makeTier2Config({ managed: false, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh, exitBps: 0n });
    const sealedState = makeTier2State(cfg, {
      idleAssets: 50_000_000n,
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: NOW_MS - 60_000n, hwmNum: 100_000_001n, hwmDen: 100_001_000n },
      epoch: {
        ...initialEpochState(),
        epochId: 2n,
        phase: "EpochSealed",
        sealedAt: NOW_MS - 30_000n,
        sealedSequence: 10n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 40_000_000n,
      },
    });
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, sealedState)), { status: 200 }),
    });

    const runEvilEpoch = async (
      mutateRedeemer: (red: ReturnType<typeof decodeEpochLogicRedeemer>, d: ReturnType<typeof decodeConwayTransaction>) => {
        redeemer: ReturnType<typeof decodeEpochLogicRedeemer>;
        stateOutOverride?: StateDatum;
      },
    ) => {
      const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
      let signCalled = false;
      const evilAdapter: TxAdapter = {
        name: "evil-h2",
        getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
        getProtocolParameters: () => baseAdapter.getProtocolParameters(),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          const ev = await baseAdapter.buildAndEvaluate(plan);
          const d = decodeConwayTransaction(hexToBytes(ev.txHex), { strictCanonical: true });
          let stateOutOverride: StateDatum | undefined;
          const redeemers = d.witnessSet.redeemers.map((r) => {
            if (r.tag === "withdraw") {
              const er = decodeEpochLogicRedeemer(r.data);
              const mutated = mutateRedeemer(er, d);
              stateOutOverride = mutated.stateOutOverride;
              return { tag: r.tag, index: r.index, exUnits: r.exUnits, data: encodeEpochLogicRedeemer(mutated.redeemer) };
            }
            return { tag: r.tag, index: r.index, data: r.data, exUnits: r.exUnits };
          });
          const outputs = d.body.outputs.map((o, idx) =>
            idx === 0 && stateOutOverride !== undefined
              ? { address: o.address, value: o.value, datum: encodeStateDatum(stateOutOverride) }
              : { address: o.address, value: o.value, datum: o.inlineDatum },
          );
          const rebuilt = encodeConwayTransaction({
            body: {
              networkId: d.body.networkId ?? 0, inputs: d.body.inputs, referenceInputs: d.body.referenceInputs,
              outputs, feeLovelace: d.body.feeLovelace, ttl: d.body.ttl,
              validityIntervalStart: d.body.validityIntervalStart,
              mints: [],
              withdrawals: d.body.withdrawals.map((w) => ({ credential: w.credential, lovelace: w.lovelace })),
              collateralInputs: d.body.collateralInputs,
              collateralReturn: d.body.collateralReturn ? { address: d.body.collateralReturn.address, value: d.body.collateralReturn.value, datum: null } : null,
              totalCollateral: d.body.totalCollateral, requiredSigners: d.body.requiredSigners,
            },
            witnessSet: { redeemers },
          });
          return { ...ev, txHex: rebuilt.txHex, txBodyHex: rebuilt.txBodyHex, txBodyHash: rebuilt.txBodyHash };
        },
        async signTx(ev) {
          signCalled = true;
          return baseAdapter.signTx(ev);
        },
        submitTx: (s) => baseAdapter.submitTx(s),
      };
      const worker = new EpochKeeperWorker({ client, adapter: evilAdapter, wallet });
      const res = await worker.runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS, epochKeeper: { enabled: true } });
      return { res, signCalled };
    };

    // 1. Substitute AbortEpoch (with matching EpochOpen stateOut so Check 13e passes, testing verifyEpochActionInCbor!)
    const subAbort = await runEvilEpoch((er, d) => {
      const outSt = decodeStateDatum(d.body.outputs[0]!.inlineDatum!);
      return {
        redeemer: { ...er, action: { kind: "AbortEpoch" } },
        stateOutOverride: { ...outSt, epoch: { ...initialEpochState(), epochId: 3n } },
      };
    });
    assert.equal(subAbort.res.kind, "error");
    assert.match(subAbort.res.error ?? "", /Epoch\.LockEpochReady CBOR verification failed: redeemer action mismatch/);
    assert.equal(subAbort.signCalled, false);

    // 2. Grief LockEpochReady fillNum/fillDen (1/1 -> 1/2) -> rejected BEFORE signTx!
    const griefFill = await runEvilEpoch((er) => ({
      redeemer: {
        ...er,
        action: er.action.kind === "LockEpochReady"
          ? { ...er.action, fillNum: 1n, fillDen: 2n }
          : er.action,
      },
    }));
    assert.equal(griefFill.res.kind, "error");
    assert.match(griefFill.res.error ?? "", /Epoch\.LockEpochReady CBOR verification failed: lock parameters mismatch/);
    assert.equal(griefFill.signCalled, false);
  });

  it("Round-1 [H-3]: DirectCustody with governance.manager != null skips when keeper only holds admin/settler credentials", async () => {
    const managerKp = await createMockEd25519Keypair();
    const adminSettlerKp = await createMockEd25519Keypair();
    const adminSettlerAddr: Address = { paymentCredential: { type: "VerificationKey", hash: adminSettlerKp.vkh }, stakeCredential: null };
    const adminSettlerWallet: KeeperWalletConfig = {
      signerAddress: adminSettlerAddr,
      settlerRewardAddress: adminSettlerAddr,
      userCredentials: [adminSettlerAddr.paymentCredential],
      auth: { kind: "Key", vkh: adminSettlerKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    // DirectCustody WITH explicit manager != null, where keeper is BOTH admin AND allowlisted settler (but NOT manager)
    const cfgWithMgr = makeTier2Config({
      managed: false,
      managerVkh: managerKp.vkh,
      adminVkh: adminSettlerKp.vkh,
      settlerVkh: adminSettlerKp.vkh,
    });
    const openState = makeTier2State(cfgWithMgr);
    const openReq = makeTier2RequestDto(cfgWithMgr, { txByte: "b1", kind: "deposit", offered: 10_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 2 });

    const clientWithMgr = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(JSON.stringify({ items: [openReq], nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfgWithMgr, openState)), { status: 200 });
      },
    });
    const adapter1 = new InMemoryMockTxAdapter({ keypairs: [adminSettlerKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker1 = new EpochKeeperWorker({ client: clientWithMgr, adapter: adapter1, wallet: adminSettlerWallet });
    const rSkip = await worker1.runVault({ vaultId: H_VID, config: cfgWithMgr, nowMs: () => NOW_MS, epochKeeper: { enabled: true } });
    assert.equal(rSkip.kind, "skipped");
    assert.equal(rSkip.reason, "epoch_seal_not_authorized");
    assert.equal(adapter1.submitted.length, 0);

    // DirectCustody with manager == null -> admin/settler IS authorized!
    const cfgNoMgr = makeTier2Config({
      managed: false,
      managerVkh: null,
      adminVkh: adminSettlerKp.vkh,
      settlerVkh: adminSettlerKp.vkh,
    });
    const clientNoMgr = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(JSON.stringify({ items: [openReq], nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfgNoMgr, makeTier2State(cfgNoMgr))), { status: 200 });
      },
    });
    const adapter2 = new InMemoryMockTxAdapter({ keypairs: [adminSettlerKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker2 = new EpochKeeperWorker({ client: clientNoMgr, adapter: adapter2, wallet: adminSettlerWallet });
    const rOk = await worker2.runVault({ vaultId: H_VID, config: cfgNoMgr, nowMs: () => NOW_MS, epochKeeper: { enabled: true } });
    assert.equal(rOk.kind, "submitted");
    assert.equal(rOk.action, "SealEpoch");
  });

  it("Round-1 [M-1]: planOpenPhase excludes createdSlot > validFromSlot, malformed/mismatched configVersion, and disabled executionModes sides", async () => {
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

    // Asymmetric hybrid vault: sync entry + async exit ONLY (MODE_ASYNC_ENTRY disabled!)
    const cfg = makeTier2Config({
      managed: false,
      managerVkh: keeperKp.vkh,
      settlerVkh: keeperKp.vkh,
      executionModes: MODE_SYNC_ENTRY | MODE_ASYNC_EXIT,
    });
    const openState = makeTier2State(cfg);

    const eligibleRedeem = makeTier2RequestDto(cfg, {
      txByte: "c1", kind: "redeem", offered: 12_000_000n, epochId: 1n, createdSlot: BASE_SLOT,
    });
    const futureSlotRedeem = makeTier2RequestDto(cfg, {
      txByte: "c2", kind: "redeem", offered: 7_000_000n, epochId: 1n, createdSlot: BASE_SLOT + 1, // > validFromSlot -> excluded!
    });
    const missingSlotRedeem = makeTier2RequestDto(cfg, {
      txByte: "c3", kind: "redeem", offered: 8_000_000n, epochId: 1n, // createdSlot undefined -> excluded!
    });
    const disabledDeposit = makeTier2RequestDto(cfg, {
      txByte: "c4", kind: "deposit", offered: 9_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 1, // MODE_ASYNC_ENTRY disabled -> excluded!
    });
    const badTopVerRedeem = makeTier2RequestDto(cfg, {
      txByte: "c5", kind: "redeem", offered: 6_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 1, configVersion: 99,
    });
    const malformedBodyVerRedeem = {
      ...makeTier2RequestDto(cfg, { txByte: "c6", kind: "redeem", offered: 5_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 1 }),
      body: {
        ...makeTier2RequestDto(cfg, { txByte: "c6", kind: "redeem", offered: 5_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 1 }).body!,
        configVersion: 1.5, // non-integer -> BigInt throws inside try/catch -> safely skipped!
      },
    };

    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(
            JSON.stringify({
              items: [eligibleRedeem, futureSlotRedeem, missingSlotRedeem, disabledDeposit, badTopVerRedeem, malformedBodyVerRedeem],
              nextCursor: null,
              tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, openState)), { status: 200 });
      },
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker = new EpochKeeperWorker({ client, adapter, wallet });
    const res = await worker.runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS, epochKeeper: { enabled: true } });
    assert.equal(res.kind, "submitted");
    assert.equal(res.action, "SealEpoch");
    const dec = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), { strictCanonical: true });
    const nextSt = decodeStateDatum(dec.body.outputs[0]!.inlineDatum!);
    assert.equal(nextSt.epoch?.totalSealedDeposits, 0n);
    assert.equal(nextSt.epoch?.totalSealedRedemptions, 12_000_000n);
  });

  it("Round-1 [M-2]: gates BeginRealizing strictly on cash shortfall and checks maxRealizingMs abort before CB/skew early returns", async () => {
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

    const cfg = makeTier2Config({ managed: true, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh, exitBps: 0n });

    // 1. Non-cash failure in EpochSealed (totalSealedRedemptions > economicSupply while idleAssets is plentiful) -> MUST NOT trigger BeginRealizing!
    const badSealedState = makeTier2State(cfg, {
      idleAssets: 80_000_000n,
      economicSupply: 50_000_000n,
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: NOW_MS - 60_000n, hwmNum: 100_000_001n, hwmDen: 50_001_000n },
      managed: { strategyNonce: 3n, deployedValue: 25_000_000n, liabilities: 0n, navAnchorNum: 100_000_001n, navAnchorDen: 50_001_000n, positionSlots: [] },
      epoch: {
        ...initialEpochState(),
        epochId: 1n,
        phase: "EpochSealed",
        sealedAt: NOW_MS - 30_000n,
        sealedSequence: 10n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 60_000_000n, // > economicSupply (50M) -> non-cash failure!
      },
    });
    const envOk = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: H_VID,
        denomAsset: { kind: "Ada" },
        basis: { kind: "EpochAttested", epochId: 1n, sealedSeq: 10n, strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 240_000n },
        grossAssets: 25_000_000n,
        totalLiabilities: 0n,
        netEquity: 25_000_000n,
      },
      { vaultId: H_VID, mode: "EPOCH_ID", config: makeReadResponse(cfg, badSealedState).snapshot!.config },
    );
    const client1 = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, badSealedState, { envCbor: envOk })), { status: 200 }),
    });
    const adapter1 = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const rNoRealize = await new EpochKeeperWorker({ client: client1, adapter: adapter1, wallet }).runVault({
      vaultId: H_VID, config: cfg, nowMs: () => NOW_MS, epochKeeper: { enabled: true, preferRealizingWhenShort: true },
    });
    assert.equal(rNoRealize.kind, "skipped");
    assert.equal(rNoRealize.reason, "sealed_redemptions_exceed_supply");
    assert.equal(adapter1.submitted.length, 0);

    // 2. EpochRealizing with maxRealizingMs exceeded AND CB tripped -> MUST AbortEpoch (not skip with nav_circuit_breaker_tripped)!
    const realizingCbState = makeTier2State(cfg, {
      idleAssets: 20_000_000n,
      economicSupply: 100_000_000n,
      epoch: {
        ...initialEpochState(),
        epochId: 2n,
        phase: "EpochRealizing",
        sealedAt: NOW_MS - 600_000n, // exceeded maxRealizingMs (300_000n), still < maxRequestTtlMs (3_600_000n)
        sealedSequence: 10n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 40_000_000n,
      },
    });
    // Wildly deviated NAV (netEquity = 200M vs anchor ~100M -> > 50% CB breach!)
    const envCb = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: H_VID,
        denomAsset: { kind: "Ada" },
        basis: { kind: "EpochAttested", epochId: 2n, sealedSeq: 10n, strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 240_000n },
        grossAssets: 200_000_000n,
        totalLiabilities: 0n,
        netEquity: 200_000_000n,
      },
      { vaultId: H_VID, mode: "EPOCH_ID", config: makeReadResponse(cfg, realizingCbState).snapshot!.config },
    );
    const clientCb = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, realizingCbState, { envCbor: envCb })), { status: 200 }),
    });
    const adapterCb = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const rAbortCb = await new EpochKeeperWorker({ client: clientCb, adapter: adapterCb, wallet }).runVault({
      vaultId: H_VID, config: cfg, nowMs: () => NOW_MS, epochKeeper: { enabled: true, maxRealizingMs: 300_000n },
    });
    assert.equal(rAbortCb.kind, "submitted");
    assert.equal(rAbortCb.action, "AbortEpoch");

    // 3. EpochRealizing with maxRealizingMs exceeded AND future lastFeeTimestamp clock skew -> MUST AbortEpoch!
    const realizingSkewState = makeTier2State(cfg, {
      idleAssets: 20_000_000n,
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: NOW_MS + 30_000n, hwmNum: 100_000_001n, hwmDen: 100_001_000n },
      epoch: {
        ...initialEpochState(),
        epochId: 3n,
        phase: "EpochRealizing",
        sealedAt: NOW_MS - 600_000n,
        sealedSequence: 10n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 40_000_000n,
      },
    });
    const envNormal = await attestor(
      {
        kind: "PortfolioNAV",
        vaultId: H_VID,
        denomAsset: { kind: "Ada" },
        basis: { kind: "EpochAttested", epochId: 3n, sealedSeq: 10n, strategyNonce: 3n },
        validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 240_000n },
        grossAssets: 85_000_000n,
        totalLiabilities: 0n,
        netEquity: 85_000_000n,
      },
      { vaultId: H_VID, mode: "EPOCH_ID", config: makeReadResponse(cfg, realizingSkewState).snapshot!.config },
    );
    const clientSkew = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, realizingSkewState, { envCbor: envNormal })), { status: 200 }),
    });
    const adapterSkew = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const rAbortSkew = await new EpochKeeperWorker({ client: clientSkew, adapter: adapterSkew, wallet }).runVault({
      vaultId: H_VID, config: cfg, nowMs: () => NOW_MS, epochKeeper: { enabled: true, maxRealizingMs: 300_000n },
    });
    assert.equal(rAbortSkew.kind, "submitted");
    assert.equal(rAbortSkew.action, "AbortEpoch");
  });

  it("Round-1 [M-3] & Track A lock-math parity: clamps maxTxValidityMs when managementBps > 0 && state.fees === null, and caps grossOut by both cash and equity under exitBps > 0", async () => {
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

    // [M-3]: managementBps > 0 && state.fees === null with vault.validityWindowMs > maxTxValidityMs
    const cfg = makeTier2Config({
      managed: false,
      managerVkh: keeperKp.vkh,
      settlerVkh: keeperKp.vkh,
      managementBps: 200n,
      maxTxValidityMs: 60_000n,
      exitBps: 0n,
    });
    const stateNullFees = makeTier2State(cfg, {
      fees: null,
      idleAssets: 50_000_000n,
      epoch: {
        ...initialEpochState(),
        epochId: 1n,
        phase: "EpochSealed",
        sealedAt: NOW_MS - 10_000n,
        sealedSequence: 10n,
        totalSealedDeposits: 10_000_000n,
        totalSealedRedemptions: 0n,
      },
    });
    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: cfg,
      validityWindowMs: 180_000n, // > maxTxValidityMs (60_000n)
      nowMs: () => NOW_MS,
      epochKeeper: { enabled: true },
    };

    const snapped = computeSnappedValidityWindow(cfg, stateNullFees, vaultCfg, NOW_MS, SLOT_CFG);
    assert.ok(snapped !== null);
    assert.ok(snapped.validToMs - snapped.validFromMs <= cfg.terms.maxTxValidityMs, "must clamp even when state.fees === null");

    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, stateNullFees)), { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const rLock = await new EpochKeeperWorker({ client, adapter, wallet }).runVault(vaultCfg);
    assert.equal(rLock.kind, "submitted");
    assert.equal(rLock.action, "LockEpochReady");

    // Track A [H-1]: exitBps = 500 (5%), idle = 25M, owedFees = 5M -> feeProtectedIdle = 20M -> owedFeesAfter + grossOut <= 25M!
    const feeSchedule = { ...cfg.terms.fees, exitBps: 500n, managementBps: 0n };
    const feesIn = { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: NOW_MS, hwmNum: 100_000_001n, hwmDen: 100_001_000n };
    const cashCapped = computeProRataLockParams({
      idleAssets: 25_000_000n, e0: 105_000_000n, sPre: 100_000_000n,
      virtualAssets: 1n, virtualShares: 1_000n, health: { kind: "Healthy" },
      feesSchedule: feeSchedule, feesIn, totalSealedRedemptions: 40_000_000n, txLower: NOW_MS,
    });
    assert.equal(cashCapped.ok, true);
    if (cashCapped.ok) {
      const sFill = floorDiv(40_000_000n * cashCapped.fillNum, cashCapped.fillDen);
      const grossOut = floorDiv(sFill * cashCapped.bounds.xLock, cashCapped.bounds.yLock);
      assert.ok(5_000_000n + grossOut <= 25_000_000n, `owedFeesAfter + grossOut (${5_000_000n + grossOut}) must <= idleAssets (25M)`);
      assert.ok(5_000_000n + cashCapped.exitLiquidity <= 25_000_000n);
    }

    // Track A [M-2]: 100% shares redeemed with exitBps = 500 > 0 and abundant idle cash -> grossOut MUST be strictly < ePre!
    const equityCapped = computeProRataLockParams({
      idleAssets: 200_000_000n, e0: 100_000_000n, sPre: 100_000_000n,
      virtualAssets: 1n, virtualShares: 1n, health: { kind: "Healthy" },
      feesSchedule: feeSchedule, feesIn: null, totalSealedRedemptions: 100_000_000n, txLower: NOW_MS,
    });
    assert.equal(equityCapped.ok, true);
    if (equityCapped.ok) {
      const sFill = floorDiv(100_000_000n * equityCapped.fillNum, equityCapped.fillDen);
      const grossOut = floorDiv(sFill * equityCapped.bounds.xLock, equityCapped.bounds.yLock);
      assert.ok(grossOut < 100_000_000n, `grossOut (${grossOut}) must be strictly < ePre (100M) when exitBps > 0`);
      assert.equal(equityCapped.isFullFill, false);
    }
  });

  it("Round-1 [L-1..L-4]: validates EpochStateDto phase, sealedAt/fillNumerator guards, Tier-2 sequence_overflow pre-check, and DirectCustody/ManagedVault parity", async () => {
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

    // [L-1]: parseEpochStateDto rejects unknown phase
    assert.throws(
      () => parseEpochStateDto({ phase: "EpochBogus" as EpochStateDto["phase"], epochId: "1" }, H_VID),
      /invalid EpochState phase/i,
    );

    const cfg = makeTier2Config({ managed: false, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh });
    const req = makeTier2RequestDto(cfg, { txByte: "d1", kind: "deposit", offered: 10_000_000n, epochId: 1n, createdSlot: BASE_SLOT - 2 });

    // [L-2]: EpochReady with sealedAt === null -> skipped with invalid_locked_epoch_params
    const nullSealedAtState = makeTier2State(cfg, {
      epoch: {
        ...initialEpochState(), epochId: 1n, phase: "EpochReady",
        sealedAt: null, sealedSequence: 10n, readyAt: NOW_MS - 1_000n,
        lockedEpochX: 100_000_001n, lockedEpochY: 100_001_000n,
        totalSealedDeposits: 10_000_000n, totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n, fillNumerator: 1n, fillDenominator: 1n,
      },
    });
    const clientL2 = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(JSON.stringify({ items: [req], nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, nullSealedAtState)), { status: 200 });
      },
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const rL2 = await new SettleBatchWorker({ client: clientL2, adapter, wallet }).runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(rL2.kind, "skipped");
    assert.equal(rL2.reason, "invalid_locked_epoch_params");

    // [L-3]: Tier-2 EpochReady with sequence === UQTY_MAX -> SettleBatchWorker skips with sequence_overflow BEFORE settleEpochReadyBatch
    const overflowState = makeTier2State(cfg, {
      sequence: UQTY_MAX,
      epoch: {
        ...initialEpochState(), epochId: 1n, phase: "EpochReady",
        sealedAt: NOW_MS - 10_000n, sealedSequence: 10n, readyAt: NOW_MS - 1_000n,
        lockedEpochX: 100_000_001n, lockedEpochY: 100_001_000n,
        totalSealedDeposits: 10_000_000n, totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n, fillNumerator: 1n, fillDenominator: 1n,
      },
    });
    const clientL3 = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async (input) => {
        if (String(input).includes("/requests")) {
          return new Response(JSON.stringify({ items: [req], nextCursor: null, tip: { slot: BASE_SLOT, blockHash: "aa".repeat(32) } }), { status: 200 });
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, overflowState)), { status: 200 });
      },
    });
    const rL3 = await new SettleBatchWorker({ client: clientL3, adapter, wallet }).runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(rL3.kind, "skipped");
    assert.equal(rL3.reason, "sequence_overflow");

    // [L-4]: DirectCustody vault with non-null state.managed -> EpochKeeperWorker skips with accounting_profile_state_mismatch
    const mismatchState = makeTier2State(cfg, {
      managed: {
        strategyNonce: 1n, deployedValue: 0n, liabilities: 0n,
        navAnchorNum: 100_000_001n, navAnchorDen: 100_001_000n, positionSlots: [],
      },
    });
    const clientL4 = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(makeReadResponse(cfg, mismatchState)), { status: 200 }),
    });
    const rL4 = await new EpochKeeperWorker({ client: clientL4, adapter, wallet }).runVault({
      vaultId: H_VID, config: cfg, nowMs: () => NOW_MS, epochKeeper: { enabled: true },
    });
    assert.equal(rL4.kind, "skipped");
    assert.equal(rL4.reason, "accounting_profile_state_mismatch");
  });

  it("Round-2 [HIGH-2]: permissionless post-TTL AbortEpoch pins minLowerFloor under ledger-tip lag instead of throwing", async () => {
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
    const cfg = makeTier2Config({ managed: false, managerVkh: keeperKp.vkh, settlerVkh: keeperKp.vkh });
    // Tip slot lags wall clock by 20s, straddling sealedAt + maxRequestTtlMs (expired at wall clock, not yet at lagged tip!)
    const sealedAt = NOW_MS - cfg.terms.maxRequestTtlMs - 5_000n;
    const laggedBasisSlot = Number((NOW_MS - SLOT_CFG.zeroTimeMs) / SLOT_CFG.slotLengthMs) - 20;
    const postTtlState = makeTier2State(cfg, {
      epoch: {
        ...initialEpochState(),
        epochId: 2n,
        phase: "EpochSealed",
        sealedAt,
        sealedSequence: 10n,
        totalSealedDeposits: 10_000_000n,
        totalSealedRedemptions: 0n,
      },
    });
    const baseRes = makeReadResponse(cfg, postTtlState);
    const laggedReadRes = {
      ...baseRes,
      basis: { ...baseRes.basis, slot: laggedBasisSlot },
    };
    const client = new CvsClient({
      baseUrl: "http://indexer.local",
      fetchFn: async () => new Response(JSON.stringify(laggedReadRes), { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const r = await new EpochKeeperWorker({ client, adapter, wallet }).runVault({
      vaultId: H_VID,
      config: cfg,
      nowMs: () => NOW_MS,
      epochKeeper: { enabled: true },
    });
    assert.equal(r.kind, "submitted", `expected AbortEpoch submission under tip lag, got ${r.kind}`);
    assert.equal(r.action, "AbortEpoch");
  });
});
