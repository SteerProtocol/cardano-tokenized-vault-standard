import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CIP67_FT_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  PAUSE_ENTRY,
  POSIX_MS_MAX,
  TOKEN_STATE_HEX,
  UQTY_MAX,
  initialEpochState,
  pdConstr,
  type Address,
  type Cip113ProtocolRef,
  type ConfigDatum,
  type EpochState,
  type OutputReference,
  type PositionSlot,
  type RequestDatum,
  type StateDatum,
} from "@cvs/core";
import {
  decodeBatchLogicRedeemer,
  decodeClaimDatum,
  decodeClaimEscrowDatum,
  decodeEpochLogicRedeemer,
  decodeRequestDatum,
  decodeRequestEscrowDatum,
  decodeStateDatum,
  encodeBatchLogicRedeemer,
  encodeEpochLogicRedeemer,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeStateDatum,
  encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  InMemoryMockTxAdapter,
  addAssetToValue,
  assembleSignedValuationEnvelope,
  assetKey,
  buildAbortEpochTx,
  buildBeginRealizingTx,
  buildCompleteEpochTx,
  buildLockEpochReadyTx,
  buildMode1VovValuationEnvelope,
  buildSealEpochTx,
  buildSettleBatchTx,
  buildSubmitRequestTx,
  claimEscrowAddress,
  companionCustodyAddress,
  computeNetworkDomain,
  createMockEd25519Keypair,
  mkValue,
  requestEscrowAddress,
  shareAssetOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type GlobalReferenceScripts,
  type PortfolioNavClaim,
  type TxPlan,
  type Utxo,
} from "@cvs/tx";

const H_VAULT = "a0".repeat(28);
const H_STATE_GUARD = "a1".repeat(28);
const H_REQ_GUARD = "a2".repeat(28);
const H_CFG_GUARD = "a3".repeat(28);
const H_META_GUARD = "a4".repeat(28);
const H_LIFE = "a5".repeat(28);
const H_ADMIN_LOGIC = "a6".repeat(28);
const H_BATCH = "a8".repeat(28);
const H_CLAIM = "a9".repeat(28);
const H_MANAGED = "aa".repeat(28);
const H_EPOCH = "ae".repeat(28);
const H_VALUATION = "ab".repeat(28);
const H_ADAPTER_A = "b1".repeat(28);
const H_PL_BASE = "c1".repeat(28);
const H_PL_GLOBAL = "c2".repeat(28);
const H_PP_POL = "c3".repeat(28);
const H_REG_POL = "c4".repeat(28);
const H_U_POL = "d1".repeat(28);
const H_S_POL = "d2".repeat(28);
const H_S_ISS_LOGIC = "d3".repeat(28);
const H_S_TRANSFER = "d4".repeat(28);
const H_U_TRANSFER = "d5".repeat(28);
const USDM_NAME = "5553444d";
const SHARE_LABEL = "5641554c54";

const NET_DOMAIN = computeNetworkDomain(1);
const CONFIG_REF: OutputReference = { transactionId: "01".repeat(32), outputIndex: 0 };
const STATE_REF: OutputReference = { transactionId: "02".repeat(32), outputIndex: 0 };
const SLOT_1: PositionSlot = {
  slotId: "11".repeat(32),
  adapterHash: H_ADAPTER_A,
  deployedPrincipal: 50_000_000n,
  deadlinePosixMs: null,
};

const GLOBAL_REFS: GlobalReferenceScripts = {
  stateGuard: { transactionId: "f1".repeat(32), outputIndex: 0 },
  requestGuard: { transactionId: "f2".repeat(32), outputIndex: 0 },
  batchLogic: { transactionId: "f3".repeat(32), outputIndex: 0 },
  epochBatchLogic: { transactionId: "f4".repeat(32), outputIndex: 0 },
  epochLogic: { transactionId: "f5".repeat(32), outputIndex: 0 },
  cip113Base: { transactionId: "f6".repeat(32), outputIndex: 0 },
  cip113Global: { transactionId: "f7".repeat(32), outputIndex: 0 },
  cip113ProtocolParams: { transactionId: "f8".repeat(32), outputIndex: 0 },
  cip113RegistryNode: { transactionId: "f9".repeat(32), outputIndex: 0 },
};

const CIP113_PROTO: Cip113ProtocolRef = {
  programmableLogicBase: H_PL_BASE,
  programmableLogicGlobal: H_PL_GLOBAL,
  protocolParamsPolicy: H_PP_POL,
  registryPolicy: H_REG_POL,
};

function mkAddr(vkh: string): Address {
  return { paymentCredential: { type: "VerificationKey", hash: vkh }, stakeCredential: null };
}

function mkPlbAddr(vkh: string): Address {
  return {
    paymentCredential: { type: "Script", hash: H_PL_BASE },
    stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: vkh } },
  };
}

function mkScriptAddr(sh: string): Address {
  return { paymentCredential: { type: "Script", hash: sh }, stakeCredential: null };
}

function mkTier2Fixture(opts: {
  readonly managerVkh: string;
  readonly adminVkh: string;
  readonly settlerVkh: string;
  readonly feeRecipVkh: string;
  readonly managed?: boolean;
  readonly cip113?: boolean;
  readonly entryBps?: bigint;
  readonly exitBps?: bigint;
  readonly managementBps?: bigint;
  readonly performanceBps?: bigint;
  readonly minPartialRemainder?: bigint;
  readonly stateOverrides?: Partial<StateDatum>;
  readonly epochOverrides?: Partial<EpochState>;
  readonly managedOverrides?: Partial<NonNullable<StateDatum["managed"]>>;
}) {
  const isManaged = opts.managed ?? false;
  const isCip113 = opts.cip113 ?? false;
  const underlying = isCip113
    ? ({ kind: "NativeAsset", policy: H_U_POL, name: USDM_NAME } as const)
    : ({ kind: "Ada" } as const);
  const shareProfile = isCip113
    ? ({
        kind: "Cip113Programmable",
        label: SHARE_LABEL,
        sharePolicy: H_S_POL,
        protocol: CIP113_PROTO,
        issuanceLogic: H_S_ISS_LOGIC,
        transferValidator: H_S_TRANSFER,
        thirdPartyValidator: null,
      } as const)
    : ({ kind: "Cip68Default", label: SHARE_LABEL } as const);
  const feeRecipient = isCip113 ? mkPlbAddr(opts.feeRecipVkh) : mkAddr(opts.feeRecipVkh);

  const config: ConfigDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VAULT,
    factoryPolicy: null,
    seed: CONFIG_REF,
    configVersion: 1n,
    terms: {
      networkDomain: NET_DOMAIN,
      underlying,
      underlyingCip113: isCip113 ? CIP113_PROTO : null,
      shareProfile,
      accountingProfile: isManaged
        ? {
            kind: "ManagedVault",
            valuationValidator: H_VALUATION,
            maxValuationAgeMs: 600_000n,
            maxNavDeviationBps: 1_500n,
            allowedAdapters: [H_ADAPTER_A],
          }
        : { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1_000_000n,
      virtualAssets: 1_000_000n,
      maxBacking: null,
      fees: {
        entryBps: opts.entryBps ?? 0n,
        exitBps: opts.exitBps ?? 0n,
        managementBps: opts.managementBps ?? 0n,
        performanceBps: opts.performanceBps ?? 0n,
        feeRecipient,
      },
      settlers: {
        kind: "AllowlistedSettlers",
        allowed: [{ kind: "Key", vkh: opts.settlerVkh }],
      },
      executionModes: 12, // async entry + async exit
      maxBatch: 16,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      epochDrainTimeoutMs: 600_000n,
      minPartialRemainder: opts.minPartialRemainder ?? 100_000n,
      descriptorHash: null,
    },
    modules: {
      stateGuard: H_STATE_GUARD,
      requestGuard: H_REQ_GUARD,
      claimScript: H_CLAIM,
      configGuard: H_CFG_GUARD,
      metadataGuard: H_META_GUARD,
      lifecycleLogic: H_LIFE,
      adminLogic: H_ADMIN_LOGIC,
      syncLogic: null,
      batchLogic: H_BATCH,
      managedLogic: isManaged ? H_MANAGED : null,
      epochLogic: H_EPOCH,
    },
    governance: {
      admin: { kind: "Key", vkh: opts.adminVkh },
      pauseAuthority: { kind: "Key", vkh: opts.adminVkh },
      manager: { kind: "Key", vkh: opts.managerVkh },
      metadataAuthority: { kind: "Key", vkh: opts.adminVkh },
      timelockDelayMs: 60_000n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 1_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };

  const epoch: EpochState = {
    ...initialEpochState(),
    ...(opts.epochOverrides ?? {}),
  };
  const idleAssets = opts.stateOverrides?.idleAssets ?? 100_000_000n;
  const economicSupply = opts.stateOverrides?.economicSupply ?? 100_000_000n;
  const state: StateDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VAULT,
    configVersion: 1n,
    sequence: 5n,
    idleAssets,
    economicSupply,
    storageLovelace: 2_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: 1_700_000_000_000n,
      hwmNum: 101_000_000n,
      hwmDen: 101_000_000n,
    },
    managed: isManaged
      ? {
          strategyNonce: 3n,
          deployedValue: 50_000_000n,
          liabilities: 0n,
          navAnchorNum: 151_000_000n,
          navAnchorDen: 101_000_000n,
          positionSlots: [SLOT_1],
          ...(opts.managedOverrides ?? {}),
        }
      : null,
    epoch,
    ...(opts.stateOverrides ?? {}),
  };

  const stateVal = isCip113
    ? mkValue(state.storageLovelace, { [assetKey(H_VAULT, TOKEN_STATE_HEX)]: 1n })
    : mkValue(state.storageLovelace + state.idleAssets, {
        [assetKey(H_VAULT, TOKEN_STATE_HEX)]: 1n,
      });
  const stateUtxo: Utxo = {
    ref: STATE_REF,
    address: mkScriptAddr(H_STATE_GUARD),
    value: stateVal,
    datum: encodeStateDatum(state),
    referenceScriptHash: null,
  };

  const custodyUtxo: Utxo | null = isCip113
    ? {
        ref: { transactionId: "03".repeat(32), outputIndex: 0 },
        address: companionCustodyAddress(H_PL_BASE, H_VAULT),
        value: addAssetToValue(mkValue(2_000_000n), underlying, state.idleAssets),
        datum: null,
        referenceScriptHash: null,
      }
    : null;

  return { config, state, stateUtxo, custodyUtxo };
}

describe("@cvs/tx Tier-2 Epoch Lifecycle Builders (5 actions)", () => {
  it("runs DirectCustody Open -> Sealed -> Ready (exact full-drain exception) -> CompleteEpoch with pause auto-clear", async () => {
    const manager = await createMockEd25519Keypair();
    const admin = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const feeRecip = await createMockEd25519Keypair();

    const t0 = 1_700_000_010_000n;
    const fx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: feeRecip.vkh,
      stateOverrides: {
        // Expired pause MUST auto-clear on SealEpoch!
        pause: { flags: PAUSE_ENTRY, expiresAt: t0 },
      },
    });

    // 1. SealEpoch (Open -> Sealed)
    const sealPlan = buildSealEpochTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: fx.stateUtxo,
      state: fx.state,
      sealedDeposits: 0n,
      sealedRedemptions: 100_000_000n,
      txLower: t0,
      txUpper: t0 + 60_000n,
      auth: { kind: "Key", vkh: manager.vkh },
      globalRefs: GLOBAL_REFS,
    });
    assert.equal(sealPlan.mints.length, 0);
    assert.ok(sealPlan.referenceInputs.some((r) => r.transactionId === GLOBAL_REFS.epochLogic!.transactionId));
    const sealedState = decodeStateDatum(sealPlan.outputs[0]!.datum!);
    assert.equal(sealedState.pause, null);
    assert.equal(sealedState.sequence, 6n);
    assert.equal(sealedState.epoch!.phase, "EpochSealed");
    assert.equal(sealedState.epoch!.sealedAt, t0);
    assert.equal(sealedState.epoch!.sealedSequence, 6n);
    assert.equal(sealedState.epoch!.totalSealedRedemptions, 100_000_000n);
    const sealRed = decodeEpochLogicRedeemer(sealPlan.withdrawals[0]!.redeemer!);
    assert.equal(sealRed.action.kind, "SealEpoch");

    // 2. LockEpochReady (Sealed -> Ready) using exact 4-condition full-drain exception (exitLiquidity === ePre!)
    const sealedUtxo: Utxo = {
      ...fx.stateUtxo,
      ref: { transactionId: "04".repeat(32), outputIndex: 0 },
      datum: encodeStateDatum(sealedState),
    };
    const lockPlan = buildLockEpochReadyTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: sealedUtxo,
      state: sealedState,
      exitLiquidity: 100_000_000n, // === ePre, permitted because all 4 full-drain conditions hold!
      fillNum: 1n,
      fillDen: 1n,
      txLower: t0 + 10_000n,
      txUpper: t0 + 70_000n,
      auth: { kind: "Key", vkh: manager.vkh },
      globalRefs: GLOBAL_REFS,
    });
    assert.equal(lockPlan.mints.length, 0);
    const readyState = decodeStateDatum(lockPlan.outputs[0]!.datum!);
    assert.equal(readyState.epoch!.phase, "EpochReady");
    assert.equal(readyState.epoch!.readyAt, t0 + 10_000n);
    assert.equal(readyState.epoch!.lockedEpochX, 101_000_000n);
    assert.equal(readyState.epoch!.lockedEpochY, 101_000_000n);
    assert.equal(readyState.epoch!.realizedExitLiquidity, 100_000_000n);

    // 3. CompleteEpoch — permissionless full drain (auth: null)
    const drainedState: StateDatum = {
      ...readyState,
      epoch: { ...readyState.epoch!, settledRedemptions: 100_000_000n },
    };
    const completePlan = buildCompleteEpochTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: {
        ...sealedUtxo,
        ref: { transactionId: "05".repeat(32), outputIndex: 0 },
        datum: encodeStateDatum(drainedState),
      },
      state: drainedState,
      auth: null,
      globalRefs: GLOBAL_REFS,
    });
    const reopened = decodeStateDatum(completePlan.outputs[0]!.datum!);
    assert.equal(reopened.epoch!.epochId, 1n);
    assert.equal(reopened.epoch!.phase, "EpochOpen");
    assert.equal(reopened.epoch!.sealedAt, null);
    assert.equal(reopened.epoch!.lockedEpochX, 0n);
    assert.equal(reopened.epoch!.fillDenominator, 1n);
    assert.equal(completePlan.requiredSigners.length, 0);

    // End-to-end Conway verification + Ed25519 witness binding on LockEpochReady
    const adapter = new InMemoryMockTxAdapter({ keypairs: [manager] });
    const evalLock = await adapter.buildAndEvaluate(lockPlan);
    const approval = verifyWalletEffects(evalLock, {
      userCredentials: [{ type: "VerificationKey", hash: manager.vkh }],
      allowedWithdrawZeroScripts: [H_EPOCH],
      epochLogicScriptHash: H_EPOCH,
      expectedMint: {},
      allowedSigners: [manager.vkh],
      networkId: 0,
    });
    assert.ok(approval.verifiedChecks.includes("epoch_logic_redeemer_verified"));
    const signed = await adapter.signTx(evalLock);
    await verifySignedWitnessBinding(approval, signed);
  });

  it("runs ManagedVault SealEpoch -> BeginRealizing -> LockEpochReady (Mode 3 EpochAttested & Mode 1 OnChainSnapshot) with fee accrual", async () => {
    const manager = await createMockEd25519Keypair();
    const admin = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const feeRecip = await createMockEd25519Keypair();
    const oracle0 = await createMockEd25519Keypair();
    const oracle1 = await createMockEd25519Keypair();

    const t0 = 1_700_000_010_000n;
    const fx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: feeRecip.vkh,
      managed: true,
      managementBps: 200n,
      performanceBps: 1_000n,
      exitBps: 50n,
    });

    // SealEpoch
    const sealPlan = buildSealEpochTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: fx.stateUtxo,
      state: fx.state,
      sealedDeposits: 10_000_000n,
      sealedRedemptions: 40_000_000n,
      txLower: t0,
      txUpper: t0 + 60_000n,
      auth: { kind: "Key", vkh: manager.vkh },
      globalRefs: GLOBAL_REFS,
    });
    const sealedState = decodeStateDatum(sealPlan.outputs[0]!.datum!);
    const sealedUtxo: Utxo = {
      ...fx.stateUtxo,
      ref: { transactionId: "14".repeat(32), outputIndex: 0 },
      datum: encodeStateDatum(sealedState),
    };

    // BeginRealizing (Sealed -> Realizing)
    const realPlan = buildBeginRealizingTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: sealedUtxo,
      state: sealedState,
      txLower: t0 + 5_000n,
      txUpper: t0 + 65_000n,
      auth: { kind: "Key", vkh: manager.vkh },
      globalRefs: GLOBAL_REFS,
    });
    const realizingState = decodeStateDatum(realPlan.outputs[0]!.datum!);
    assert.equal(realizingState.epoch!.phase, "EpochRealizing");
    assert.equal(realizingState.epoch!.sealedSequence, 6n);
    const realizingUtxo: Utxo = {
      ...sealedUtxo,
      ref: { transactionId: "15".repeat(32), outputIndex: 0 },
      datum: encodeStateDatum(realizingState),
    };

    // LockEpochReady with Mode 3 EpochAttested signed ValuationEnvelope
    const tLock = t0 + 60_000n;
    const mode3Claim: PortfolioNavClaim = {
      kind: "PortfolioNAV",
      vaultId: H_VAULT,
      denomAsset: { kind: "Ada" },
      basis: {
        kind: "EpochAttested",
        epochId: 0n,
        sealedSeq: 6n,
        strategyNonce: realizingState.managed!.strategyNonce,
      },
      validity: { validFrom: tLock - 10_000n, validTo: tLock + 120_000n },
      grossAssets: 55_000_000n,
      totalLiabilities: 2_000_000n,
      netEquity: 53_000_000n,
    };
    const mode3Env = await assembleSignedValuationEnvelope({
      networkDomain: NET_DOMAIN,
      claims: [mode3Claim],
      signers: [
        { signerIndex: 0, sign: (d) => oracle0.sign(d) },
        { signerIndex: 1, sign: (d) => oracle1.sign(d) },
      ],
    });
    const lockPlan = buildLockEpochReadyTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: realizingUtxo,
      state: realizingState,
      exitLiquidity: 40_000_000n,
      fillNum: 1n,
      fillDen: 2n,
      txLower: tLock,
      txUpper: tLock + 60_000n,
      valuation: { envelope: mode3Env },
      auth: { kind: "Key", vkh: manager.vkh },
      globalRefs: GLOBAL_REFS,
    });
    const readyState = decodeStateDatum(lockPlan.outputs[0]!.datum!);
    assert.equal(readyState.epoch!.phase, "EpochReady");
    assert.ok(readyState.fees!.owedFees > 0n); // management + performance fees accrued!
    assert.equal(readyState.managed!.deployedValue, 55_000_000n);
    assert.equal(readyState.managed!.liabilities, 2_000_000n);
    assert.equal(readyState.managed!.navAnchorNum, readyState.epoch!.lockedEpochX);
    assert.equal(readyState.managed!.navAnchorDen, readyState.epoch!.lockedEpochY);
    assert.equal(readyState.managed!.strategyNonce, 3n); // preserved!
    assert.equal(readyState.managed!.positionSlots.length, 1); // preserved!

    // Verify via Conway Verifier (Checks 13d + 13e!)
    const adapter = new InMemoryMockTxAdapter({ keypairs: [manager] });
    const evalLock = await adapter.buildAndEvaluate(lockPlan);
    const approval = verifyWalletEffects(evalLock, {
      userCredentials: [{ type: "VerificationKey", hash: manager.vkh }],
      allowedWithdrawZeroScripts: [H_EPOCH, H_VALUATION],
      epochLogicScriptHash: H_EPOCH,
      valuationValidatorScriptHash: H_VALUATION,
      expectedMint: {},
      allowedSigners: [manager.vkh],
      networkId: 0,
    });
    assert.ok(approval.verifiedChecks.includes("valuation_envelope_verified"));
    assert.ok(approval.verifiedChecks.includes("epoch_logic_redeemer_verified"));

    // Also verify Mode 1 OnChainSnapshot is accepted even with non-empty positionSlots!
    const mode1Env = buildMode1VovValuationEnvelope({
      claims: [
        {
          kind: "PortfolioNAV",
          vaultId: H_VAULT,
          denomAsset: { kind: "Ada" },
          basis: { kind: "OnChainSnapshot", stateRef: realizingUtxo.ref },
          validity: { validFrom: tLock - 10_000n, validTo: tLock + 120_000n },
          grossAssets: 150_000_000n,
          totalLiabilities: 0n,
          netEquity: 150_000_000n,
        },
      ],
      childVaultIdsPerClaim: [[]],
    });
    const lockMode1 = buildLockEpochReadyTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: realizingUtxo,
      state: realizingState,
      exitLiquidity: 40_000_000n,
      fillNum: 1n,
      fillDen: 2n,
      txLower: tLock,
      txUpper: tLock + 60_000n,
      valuation: { envelope: mode1Env },
      auth: { kind: "Key", vkh: manager.vkh },
      globalRefs: GLOBAL_REFS,
    });
    const readyMode1 = decodeStateDatum(lockMode1.outputs[0]!.datum!);
    assert.equal(readyMode1.managed!.deployedValue, 50_000_000n); // grossAssets - idleAssets

    // Reject Mode 2 StrategyNonceExternal in LockEpochReady
    const mode2Env = await assembleSignedValuationEnvelope({
      networkDomain: NET_DOMAIN,
      claims: [
        {
          ...mode3Claim,
          basis: { kind: "StrategyNonceExternal", strategyNonce: realizingState.managed!.strategyNonce },
        },
      ],
      signers: [{ signerIndex: 0, sign: (d) => oracle0.sign(d) }],
    });
    assert.throws(
      () =>
        buildLockEpochReadyTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: realizingUtxo,
          state: realizingState,
          exitLiquidity: 40_000_000n,
          fillNum: 1n,
          fillDen: 2n,
          txLower: tLock,
          txUpper: tLock + 60_000n,
          valuation: { envelope: mode2Env },
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /requires Mode 3 \(EpochAttested\) or Mode 1 \(OnChainSnapshot\)/,
    );

    // Reject Impaired && totalSealedDeposits > 0n in LockEpochReady
    assert.throws(
      () =>
        buildLockEpochReadyTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: realizingUtxo,
          state: { ...realizingState, health: { kind: "Impaired" } },
          exitLiquidity: 40_000_000n,
          fillNum: 1n,
          fillDen: 2n,
          txLower: tLock,
          txUpper: tLock + 60_000n,
          valuation: { envelope: mode3Env },
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /totalSealedDeposits.*AbortEpoch/,
    );
  });

  it("enforces authorized vs permissionless CompleteEpoch and AbortEpoch paths", async () => {
    const manager = await createMockEd25519Keypair();
    const admin = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const feeRecip = await createMockEd25519Keypair();
    const tSeal = 1_700_000_000_000n;
    const tReady = tSeal + 100_000n;

    const readyFx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: feeRecip.vkh,
      epochOverrides: {
        epochId: 2n,
        phase: "EpochReady",
        sealedAt: tSeal,
        sealedSequence: 5n,
        readyAt: tReady,
        lockedEpochX: 101_000_000n,
        lockedEpochY: 101_000_000n,
        totalSealedDeposits: 10_000_000n,
        totalSealedRedemptions: 10_000_000n,
        realizedExitLiquidity: 10_000_000n,
        fillNumerator: 1n,
        fillDenominator: 1n,
        settledDeposits: 5_000_000n, // not fully drained
        settledRedemptions: 0n,
      },
    });

    // CompleteEpoch rejected before drain timeout
    assert.throws(
      () =>
        buildCompleteEpochTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          txLower: tReady + 599_999n,
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /requires full drain/,
    );

    // CompleteEpoch post-drainTimeout rejected WITHOUT manager/admin auth
    assert.throws(
      () =>
        buildCompleteEpochTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          txLower: tReady + 600_000n,
          auth: null,
        }),
      /requires manager or admin authorization/,
    );

    // CompleteEpoch post-drainTimeout succeeds WITH admin auth
    const authComplete = buildCompleteEpochTx({
      config: readyFx.config,
      configRef: CONFIG_REF,
      stateUtxo: readyFx.stateUtxo,
      state: readyFx.state,
      txLower: tReady + 600_000n,
      auth: { kind: "Key", vkh: admin.vkh },
    });
    assert.equal(decodeStateDatum(authComplete.outputs[0]!.datum!).epoch!.epochId, 3n);

    // CompleteEpoch post-maxRequestTtlMs succeeds permissionlessly (auth: null)
    const permComplete = buildCompleteEpochTx({
      config: readyFx.config,
      configRef: CONFIG_REF,
      stateUtxo: readyFx.stateUtxo,
      state: readyFx.state,
      txLower: tSeal + 3_600_000n,
      auth: null,
    });
    assert.equal(decodeStateDatum(permComplete.outputs[0]!.datum!).epoch!.epochId, 3n);
    assert.equal(permComplete.requiredSigners.length, 0);

    // AbortEpoch tests
    const sealedFx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: feeRecip.vkh,
      epochOverrides: {
        epochId: 4n,
        phase: "EpochSealed",
        sealedAt: tSeal,
        sealedSequence: 5n,
        totalSealedDeposits: 10_000_000n,
      },
    });

    // Unauthorized prior to emergency/TTL -> rejected
    assert.throws(
      () =>
        buildAbortEpochTx({
          config: sealedFx.config,
          configRef: CONFIG_REF,
          stateUtxo: sealedFx.stateUtxo,
          state: sealedFx.state,
          txLower: tSeal + 1_000n,
          auth: null,
        }),
      /AbortEpoch requires manager\/admin authorization/,
    );

    // Authorized operator abort on Impaired && totalSealedDeposits > 0n -> succeeds
    const impairedAbort = buildAbortEpochTx({
      config: sealedFx.config,
      configRef: CONFIG_REF,
      stateUtxo: sealedFx.stateUtxo,
      state: { ...sealedFx.state, health: { kind: "Impaired" } },
      auth: { kind: "Key", vkh: manager.vkh },
    });
    assert.equal(decodeStateDatum(impairedAbort.outputs[0]!.datum!).epoch!.epochId, 5n);

    // Permissionless Insolvent abort -> succeeds
    const insolvAbort = buildAbortEpochTx({
      config: sealedFx.config,
      configRef: CONFIG_REF,
      stateUtxo: sealedFx.stateUtxo,
      state: { ...sealedFx.state, health: { kind: "Insolvent" } },
      auth: null,
    });
    assert.equal(decodeStateDatum(insolvAbort.outputs[0]!.datum!).epoch!.epochId, 5n);

    // Permissionless Closing(insolvent=true) abort -> succeeds
    const closingAbort = buildAbortEpochTx({
      config: sealedFx.config,
      configRef: CONFIG_REF,
      stateUtxo: sealedFx.stateUtxo,
      state: { ...sealedFx.state, health: { kind: "Closing", closeAfter: tSeal, insolvent: true } },
      auth: null,
    });
    assert.equal(decodeStateDatum(closingAbort.outputs[0]!.datum!).epoch!.epochId, 5n);

    // Permissionless post-TTL abort -> succeeds
    const ttlAbort = buildAbortEpochTx({
      config: sealedFx.config,
      configRef: CONFIG_REF,
      stateUtxo: sealedFx.stateUtxo,
      state: sealedFx.state,
      txLower: tSeal + 3_600_000n,
      auth: null,
    });
    assert.equal(decodeStateDatum(ttlAbort.outputs[0]!.datum!).epoch!.epochId, 5n);
  });
});

describe("@cvs/tx Tier-2 SubmitRequest & SettleBatch (Pro-Rata, CIP-113 4-Output Split & Re-Entry HWM)", () => {
  it("buildSubmitRequestTx preserves Tier-1 defaults and supports Tier-2 allowPartialFill & epochId", async () => {
    const user = await createMockEd25519Keypair();
    const fx = mkTier2Fixture({
      managerVkh: user.vkh,
      adminVkh: user.vkh,
      settlerVkh: user.vkh,
      feeRecipVkh: user.vkh,
    });
    const userUtxo: Utxo = {
      ref: { transactionId: "30".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(50_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    // Tier-1 backward compatibility defaults (epochLogic === null)
    const tier1Config: ConfigDatum = {
      ...fx.config,
      modules: { ...fx.config.modules, epochLogic: null },
    };
    const t1Plan = buildSubmitRequestTx({
      config: tier1Config,
      controller: { kind: "Key", vkh: user.vkh },
      refundAddress: mkAddr(user.vkh),
      deadlinePosixMs: 1_700_001_000_000n,
      kind: "DepositExactGross",
      offered: 10_000_000n,
      minimumOutput: 9_000_000n,
      receiver: mkAddr(user.vkh),
      deliveryMode: "FundedClaim",
      carryLovelace: 2_000_000n,
      settlerFee: 300_000n,
      userInputs: [userUtxo],
    });
    const t1Datum = decodeRequestDatum(t1Plan.outputs[0]!.datum!);
    assert.equal(t1Datum.economicBody.allowPartialFill, false);
    assert.equal(t1Datum.economicBody.epochId, null);

    // Tier-2 request with allowPartialFill: true, epochId: 2n
    const t2Plan = buildSubmitRequestTx({
      config: fx.config,
      controller: { kind: "Key", vkh: user.vkh },
      refundAddress: mkAddr(user.vkh),
      deadlinePosixMs: 1_700_001_000_000n,
      kind: "RedeemExactShares",
      offered: 10_000_000n,
      minimumOutput: 9_000_000n,
      receiver: mkAddr(user.vkh),
      deliveryMode: "DirectDelivery",
      carryLovelace: 3_000_000n,
      settlerFee: 500_000n,
      allowPartialFill: true,
      epochId: 2n,
      userInputs: [userUtxo],
    });
    const t2Datum = decodeRequestDatum(t2Plan.outputs[0]!.datum!);
    assert.equal(t2Datum.economicBody.allowPartialFill, true);
    assert.equal(t2Datum.economicBody.epochId, 2n);
  });

  it("buildSettleBatchTx settles Tier-2 full-fill deposits and partial-fill redemptions with remainder RequestDatum", async () => {
    const manager = await createMockEd25519Keypair();
    const admin = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const user = await createMockEd25519Keypair();
    const tNow = 1_700_000_500_000n;

    const fx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: admin.vkh,
      managed: true,
      entryBps: 50n,
      exitBps: 50n,
      managementBps: 200n, // deliberately active — Tier-2 Ready batch MUST skip time-fee accrual & maxTxValidityMs!
      minPartialRemainder: 500_000n,
      epochOverrides: {
        epochId: 3n,
        phase: "EpochReady",
        sealedAt: tNow - 100_000n,
        sealedSequence: 4n,
        readyAt: tNow - 50_000n,
        lockedEpochX: 151_000_000n, // 1.5x per share
        lockedEpochY: 101_000_000n,
        totalSealedDeposits: 20_000_000n,
        totalSealedRedemptions: 10_000_000n,
        realizedExitLiquidity: 20_000_000n,
        fillNumerator: 1n,
        fillDenominator: 2n, // 50% fill
        settledDeposits: 0n,
        settledRedemptions: 0n,
      },
    });

    const shareAsset = shareAssetOf(H_VAULT, fx.config.terms.shareProfile);
    const depReq: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkAddr(user.vkh),
        deadlinePosixMs: tNow + 1_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "DepositExactGross",
        offered: 10_000_000n,
        minimumOutput: 6_000_000n,
        receiver: mkAddr(user.vkh),
        deliveryMode: "DirectDelivery",
        carryLovelace: 2_000_000n,
        settlerFee: 300_000n,
        allowPartialFill: false,
        epochId: 3n,
      },
    };
    const redReq: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkAddr(user.vkh),
        deadlinePosixMs: tNow + 1_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "RedeemExactShares",
        offered: 10_000_000n,
        minimumOutput: 10_000_000n,
        receiver: mkAddr(user.vkh),
        deliveryMode: "FundedClaim",
        carryLovelace: 4_000_000n,
        settlerFee: 400_000n,
        allowPartialFill: true,
        epochId: 2n, // <= ep.epochId (3n) -> eligible!
      },
    };
    const depUtxo: Utxo = {
      ref: { transactionId: "40".repeat(32), outputIndex: 0 },
      address: mkScriptAddr(H_REQ_GUARD),
      value: mkValue(12_300_000n),
      datum: encodeRequestDatum(depReq),
      referenceScriptHash: null,
    };
    const redUtxo: Utxo = {
      ref: { transactionId: "41".repeat(32), outputIndex: 0 },
      address: mkScriptAddr(H_REQ_GUARD),
      value: addAssetToValue(mkValue(4_400_000n), shareAsset, 10_000_000n),
      datum: encodeRequestDatum(redReq),
      referenceScriptHash: null,
    };

    // Note: NO valuation passed, validity window > maxTxValidityMs -> succeeds because Tier-2 Ready skips both!
    const plan = buildSettleBatchTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: fx.stateUtxo,
      state: fx.state,
      items: [
        { requestUtxo: redUtxo, request: redReq },
        { requestUtxo: depUtxo, request: depReq },
      ],
      settlerRewardAddress: mkAddr(settler.vkh),
      auth: { kind: "Key", vkh: settler.vkh },
      txLower: tNow,
      txUpper: tNow + 500_000n, // > maxTxValidityMs (300_000) — allowed in Tier-2 Ready!
      globalRefs: GLOBAL_REFS,
    });

    // Uses globalRefs.epochBatchLogic (f4...) instead of batchLogic (f3...)
    assert.ok(plan.referenceInputs.some((r) => r.transactionId === GLOBAL_REFS.epochBatchLogic!.transactionId));
    assert.ok(!plan.withdrawals.some((w) => w.credential.hash === H_VALUATION));

    const batchRed = decodeBatchLogicRedeemer(
      plan.withdrawals.find((w) => w.credential.hash === H_BATCH)!.redeemer!,
    );
    assert.equal(batchRed.entries.length, 2);
    assert.equal(batchRed.entries[0]!.remainderOutput, null); // deposit at index 0
    assert.notEqual(batchRed.entries[1]!.remainderOutput, null); // partial redemption has remainder!

    const remIx = batchRed.entries[1]!.remainderOutput!;
    const remDatum = decodeRequestDatum(plan.outputs[remIx]!.datum!);
    assert.equal(remDatum.economicBody.offered, 5_000_000n);
    assert.equal(remDatum.economicBody.epochId, 4n); // ep.epochId + 1n!
    assert.equal(remDatum.economicBody.carryLovelace, 2_000_000n);
    assert.equal(remDatum.economicBody.settlerFee, 200_000n);
    assert.equal(remDatum.economicBody.minimumOutput, 5_000_000n);
    assert.deepEqual(remDatum.recovery, redReq.recovery);

    const nextState = decodeStateDatum(plan.outputs[0]!.datum!);
    assert.equal(nextState.epoch!.settledDeposits, 10_000_000n);
    assert.equal(nextState.epoch!.settledRedemptions, 10_000_000n); // full offered counted!
    assert.ok(nextState.epoch!.realizedExitLiquidity < 20_000_000n);
    assert.ok(nextState.fees!.owedFees > 0n); // entry + exit fees added!
    assert.equal(nextState.fees!.lastFeeTimestamp, fx.state.fees!.lastFeeTimestamp); // NOT re-accrued!

    // Reject re-settling the remainder (epochId = 4 > ep.epochId = 3) inside epoch 3!
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: fx.state,
          items: [
            {
              requestUtxo: {
                ...redUtxo,
                ref: { transactionId: "42".repeat(32), outputIndex: 0 },
                datum: encodeRequestDatum(remDatum),
              },
              request: remDatum,
            },
          ],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: tNow,
          txUpper: tNow + 60_000n,
        }),
      /epochId \(4\) > current epochId \(3\)/,
    );

    // Conway Verifier passes on the Tier-2 partial-fill batch!
    const adapter = new InMemoryMockTxAdapter({ keypairs: [settler] });
    const evalBatch = await adapter.buildAndEvaluate(plan);
    const approval = verifyWalletEffects(evalBatch, {
      userCredentials: [{ type: "VerificationKey", hash: settler.vkh }],
      allowedWithdrawZeroScripts: [H_BATCH],
      batchLogicScriptHash: H_BATCH,
      expectedMint: {
        [assetKey(H_VAULT, `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL}`)]:
          nextState.economicSupply - fx.state.economicSupply,
      },
      allowedSigners: [settler.vkh],
      networkId: 0,
    });
    assert.ok(approval.verifiedChecks.includes("batch_logic_entries_ordered"));
  });

  it("emits exact CIP-113 4-output partial-fill split (ClaimDatum + ClaimEscrow + RemRequest + RemEscrow)", async () => {
    const manager = await createMockEd25519Keypair();
    const admin = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const user = await createMockEd25519Keypair();
    const tNow = 1_700_000_500_000n;

    const fx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: admin.vkh,
      cip113: true,
      minPartialRemainder: 1_000_000n,
      epochOverrides: {
        epochId: 1n,
        phase: "EpochReady",
        sealedAt: tNow - 100_000n,
        sealedSequence: 4n,
        readyAt: tNow - 50_000n,
        lockedEpochX: 101_000_000n,
        lockedEpochY: 101_000_000n,
        totalSealedDeposits: 0n,
        totalSealedRedemptions: 10_000_000n,
        realizedExitLiquidity: 10_000_000n,
        fillNumerator: 1n,
        fillDenominator: 2n,
        settledDeposits: 0n,
        settledRedemptions: 0n,
      },
    });

    const shareAsset = shareAssetOf(H_VAULT, fx.config.terms.shareProfile);
    const req: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkPlbAddr(user.vkh),
        deadlinePosixMs: tNow + 1_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "RedeemExactShares",
        offered: 10_000_000n,
        minimumOutput: 8_000_000n,
        receiver: mkPlbAddr(user.vkh),
        deliveryMode: "FundedClaim",
        carryLovelace: 6_000_000n,
        settlerFee: 500_000n,
        allowPartialFill: true,
        epochId: 1n,
      },
    };
    const reqUtxo: Utxo = {
      ref: { transactionId: "50".repeat(32), outputIndex: 0 },
      address: mkScriptAddr(H_REQ_GUARD),
      value: mkValue(6_500_000n),
      datum: encodeRequestDatum(req),
      referenceScriptHash: null,
    };
    const escUtxo: Utxo = {
      ref: { transactionId: "50".repeat(32), outputIndex: 1 },
      address: requestEscrowAddress(H_PL_BASE, H_REQ_GUARD),
      value: addAssetToValue(mkValue(2_000_000n), shareAsset, 10_000_000n),
      datum: encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: req.recovery,
      }),
      referenceScriptHash: null,
    };

    const plan = buildSettleBatchTx({
      config: fx.config,
      configRef: CONFIG_REF,
      stateUtxo: fx.stateUtxo,
      state: fx.state,
      companionCustodyInputs: [fx.custodyUtxo!],
      items: [{ requestUtxo: reqUtxo, request: req, pairedEscrowUtxo: escUtxo, topupLovelace: 1_000_000n }],
      settlerRewardAddress: mkAddr(settler.vkh),
      auth: { kind: "Key", vkh: settler.vkh },
      cip113: {
        underlying: { transferValidator: H_U_TRANSFER },
        share: { transferValidator: H_S_TRANSFER },
      },
      txLower: tNow,
      txUpper: tNow + 60_000n,
      globalRefs: GLOBAL_REFS,
    });

    const batchRed = decodeBatchLogicRedeemer(
      plan.withdrawals.find((w) => w.credential.hash === H_BATCH)!.redeemer!,
    );
    const entry = batchRed.entries[0]!;
    assert.equal(entry.outputIndex, 1);
    assert.equal(entry.remainderOutput, 3);

    // Verify all 4 split outputs (indices 1, 2, 3, 4)!
    const claimOut = plan.outputs[1]!;
    const claimEscOut = plan.outputs[2]!;
    const remReqOut = plan.outputs[3]!;
    const remEscOut = plan.outputs[4]!;

    const claimDatum = decodeClaimDatum(claimOut.datum!);
    const claimEscDatum = decodeClaimEscrowDatum(claimEscOut.datum!);
    const remReqDatum = decodeRequestDatum(remReqOut.datum!);
    const remEscDatum = decodeRequestEscrowDatum(remEscOut.datum!);

    assert.equal(claimEscDatum.claimOutputIndex, 1);
    assert.deepEqual(claimEscOut.address, claimEscrowAddress(H_PL_BASE, H_CLAIM));
    assert.equal(remReqDatum.economicBody.offered, 5_000_000n);
    assert.equal(remReqDatum.economicBody.epochId, 2n);
    assert.equal(remEscDatum.pairOutputIndex, 3);
    assert.deepEqual(remEscOut.address, requestEscrowAddress(H_PL_BASE, H_REQ_GUARD));
    assert.equal(remEscOut.value.assets[assetKey(H_S_POL, `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL}`)], 5_000_000n);

    // Verify exact unified ADA conservation: P_ada + carryRem + vERem == carry + vE + topup
    const pAda = claimOut.value.lovelace + claimEscOut.value.lovelace;
    assert.equal(claimDatum.carriedLovelace, claimOut.value.lovelace);
    assert.equal(
      pAda + remReqDatum.economicBody.carryLovelace + remEscOut.value.lovelace,
      req.economicBody.carryLovelace + escUtxo.value.lovelace + 1_000_000n,
    );
    // Verify CIP-113 issuance_logic + request_guard + vault_id + pl_global withdrawals are wired
    assert.ok(plan.withdrawals.some((w) => w.credential.hash === H_S_ISS_LOGIC));
    assert.ok(plan.withdrawals.some((w) => w.credential.hash === H_REQ_GUARD));
    assert.ok(plan.withdrawals.some((w) => w.credential.hash === H_VAULT));
    assert.ok(plan.withdrawals.some((w) => w.credential.hash === H_PL_GLOBAL));
  });

  it("applies re-entry HWM ratchet ONLY when ep.lockedEpochY === terms.virtualShares", async () => {
    const manager = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const user = await createMockEd25519Keypair();
    const tNow = 1_700_000_500_000n;

    const depReq: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkAddr(user.vkh),
        deadlinePosixMs: tNow + 1_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "DepositExactGross",
        offered: 10_000_000n,
        minimumOutput: 1_000_000n,
        receiver: mkAddr(user.vkh),
        deliveryMode: "DirectDelivery",
        carryLovelace: 2_000_000n,
        settlerFee: 0n,
        allowPartialFill: false,
        epochId: 1n,
      },
    };
    const depUtxo: Utxo = {
      ref: { transactionId: "60".repeat(32), outputIndex: 0 },
      address: mkScriptAddr(H_REQ_GUARD),
      value: mkValue(12_000_000n),
      datum: encodeRequestDatum(depReq),
      referenceScriptHash: null,
    };

    // Case A: lockedEpochY === virtualShares (1_000_000n) -> HWM ratchets!
    const fxA = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: manager.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: manager.vkh,
      stateOverrides: {
        idleAssets: 1_000_000n, // ePre = 1_000_000, S_0 = 0
        economicSupply: 0n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: tNow - 10_000n,
          hwmNum: 1n,
          hwmDen: 1n, // 1.0 < post-deposit (12M / 6M = 2.0)
        },
      },
      epochOverrides: {
        epochId: 1n,
        phase: "EpochReady",
        sealedAt: tNow - 50_000n,
        sealedSequence: 4n,
        readyAt: tNow - 20_000n,
        lockedEpochX: 2_000_000n,
        lockedEpochY: 1_000_000n, // === virtualShares!
        totalSealedDeposits: 10_000_000n,
        totalSealedRedemptions: 0n,
        realizedExitLiquidity: 0n,
        fillNumerator: 1n,
        fillDenominator: 1n,
      },
    });
    const planA = buildSettleBatchTx({
      config: fxA.config,
      configRef: CONFIG_REF,
      stateUtxo: fxA.stateUtxo,
      state: fxA.state,
      items: [{ requestUtxo: depUtxo, request: depReq }],
      auth: { kind: "Key", vkh: settler.vkh },
      txLower: tNow,
      txUpper: tNow + 60_000n,
    });
    const nextA = decodeStateDatum(planA.outputs[0]!.datum!);
    assert.equal(nextA.fees!.hwmNum, 12_000_000n);
    assert.equal(nextA.fees!.hwmDen, 6_000_000n);

    // Case B: lockedEpochY !== virtualShares (earlier redemption drained S to 0 mid-epoch!) -> HWM MUST NOT ratchet!
    const fxB = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: manager.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: manager.vkh,
      stateOverrides: {
        idleAssets: 1_000_000n,
        economicSupply: 0n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: tNow - 10_000n,
          hwmNum: 1n,
          hwmDen: 1n,
        },
      },
      epochOverrides: {
        epochId: 1n,
        phase: "EpochReady",
        sealedAt: tNow - 50_000n,
        sealedSequence: 4n,
        readyAt: tNow - 20_000n,
        lockedEpochX: 20_000_000n,
        lockedEpochY: 10_000_000n, // !== virtualShares (1_000_000n)!
        totalSealedDeposits: 10_000_000n,
        totalSealedRedemptions: 9_000_000n,
        realizedExitLiquidity: 0n,
        fillNumerator: 1n,
        fillDenominator: 1n,
      },
    });
    const planB = buildSettleBatchTx({
      config: fxB.config,
      configRef: CONFIG_REF,
      stateUtxo: fxB.stateUtxo,
      state: fxB.state,
      items: [{ requestUtxo: depUtxo, request: depReq }],
      auth: { kind: "Key", vkh: settler.vkh },
      txLower: tNow,
      txUpper: tNow + 60_000n,
    });
    const nextB = decodeStateDatum(planB.outputs[0]!.datum!);
    assert.equal(nextB.fees!.hwmNum, 1n);
    assert.equal(nextB.fees!.hwmDen, 1n);
  });
});

describe("@cvs/tx Conway Verifier Check 13e (Epoch Logic) & Check 13b (Remainder Output Tampering)", () => {
  it("Check 13e rejects vault/share minting, missing stateInputRef, out-of-bounds stateOutput, and missing valuation on LockEpochReady", async () => {
    const user = await createMockEd25519Keypair();
    const adapter = new InMemoryMockTxAdapter({ keypairs: [user] });
    const userIn: Utxo = {
      ref: { transactionId: "70".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const mkBaseEpochPlan = (overrides: Partial<TxPlan>): TxPlan => ({
      intent: "Epoch.Test",
      inputs: [userIn],
      referenceInputs: [],
      outputs: [
        { address: mkAddr(user.vkh), value: mkValue(9_650_000n), datum: null, referenceScriptHash: null },
      ],
      mints: [],
      withdrawals: [
        {
          credential: { type: "Script", hash: H_EPOCH },
          lovelace: 0n,
          redeemer: encodeEpochLogicRedeemer({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            vaultId: H_VAULT,
            stateInputRef: userIn.ref,
            stateOutput: 0,
            action: { kind: "SealEpoch", sealedDeposits: 100n, sealedRedemptions: 0n },
          }),
        },
      ],
      spendRedeemers: [],
      requiredSigners: [user.vkh],
      certificates: [],
      validityRange: { validFrom: 1_000n, validTo: 2_000n },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
      ...overrides,
    });

    const baseCtx = {
      userCredentials: [{ type: "VerificationKey" as const, hash: user.vkh }],
      allowedWithdrawZeroScripts: [H_EPOCH, H_VALUATION],
      epochLogicScriptHash: H_EPOCH,
      expectedMint: {} as Record<string, bigint>,
      allowedSigners: [user.vkh],
      networkId: 0 as const,
    };

    // 1. Vault policy minting rejected
    const vaultShareName = `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL}`;
    const mintVaultEval = await adapter.buildAndEvaluate(
      mkBaseEpochPlan({
        mints: [{ policy: H_VAULT, tokens: { [vaultShareName]: 100n }, redeemer: pdConstr(0, []) }],
        outputs: [
          {
            address: mkAddr(user.vkh),
            value: mkValue(9_650_000n, { [assetKey(H_VAULT, vaultShareName)]: 100n }),
            datum: null,
            referenceScriptHash: null,
          },
        ],
      }),
    );
    assert.throws(
      () =>
        verifyWalletEffects(mintVaultEval, {
          ...baseCtx,
          expectedMint: { [assetKey(H_VAULT, vaultShareName)]: 100n },
        }),
      /epoch_logic forbids vault\/share minting/,
    );

    // 2. CIP-113 share policy minting rejected
    const mintCip113Eval = await adapter.buildAndEvaluate(
      mkBaseEpochPlan({
        mints: [{ policy: H_S_POL, tokens: { [vaultShareName]: 50n }, redeemer: pdConstr(0, []) }],
        outputs: [
          {
            address: mkAddr(user.vkh),
            value: mkValue(9_650_000n, { [assetKey(H_S_POL, vaultShareName)]: 50n }),
            datum: null,
            referenceScriptHash: null,
          },
        ],
      }),
    );
    assert.throws(
      () =>
        verifyWalletEffects(mintCip113Eval, {
          ...baseCtx,
          expectedMint: { [assetKey(H_S_POL, vaultShareName)]: 50n },
        }),
      /epoch_logic forbids vault\/share minting/,
    );

    // 3. Missing stateInputRef rejected
    const missingRefEval = await adapter.buildAndEvaluate(
      mkBaseEpochPlan({
        withdrawals: [
          {
            credential: { type: "Script", hash: H_EPOCH },
            lovelace: 0n,
            redeemer: encodeEpochLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: { transactionId: "99".repeat(32), outputIndex: 0 },
              stateOutput: 0,
              action: { kind: "CompleteEpoch" },
            }),
          },
        ],
      }),
    );
    assert.throws(
      () => verifyWalletEffects(missingRefEval, baseCtx),
      /epoch_logic_redeemer\.stateInputRef.*is not in tx\.body\.inputs/,
    );

    // 4. Out-of-bounds stateOutput rejected
    const badStateOutEval = await adapter.buildAndEvaluate(
      mkBaseEpochPlan({
        withdrawals: [
          {
            credential: { type: "Script", hash: H_EPOCH },
            lovelace: 0n,
            redeemer: encodeEpochLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: userIn.ref,
              stateOutput: 5,
              action: { kind: "AbortEpoch" },
            }),
          },
        ],
      }),
    );
    assert.throws(
      () => verifyWalletEffects(badStateOutEval, baseCtx),
      /epoch_logic_redeemer\.stateOutput \(5\) out of bounds/,
    );

    // 5. LockEpochReady missing valuationValidatorScriptHash withdrawal rejected for ManagedVault
    const stateBeaconKey = assetKey(H_VAULT, TOKEN_STATE_HEX);
    const inStateForLock: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VAULT,
      configVersion: 1n,
      sequence: 5n,
      idleAssets: 100_000_000n,
      economicSupply: 100_000_000n,
      storageLovelace: 2_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: null,
      managed: {
        strategyNonce: 1n,
        deployedValue: 0n,
        liabilities: 0n,
        navAnchorNum: 101_000_000n,
        navAnchorDen: 101_000_000n,
        positionSlots: [],
      },
      epoch: { ...initialEpochState(), phase: "EpochSealed", sealedAt: 500n, sealedSequence: 5n },
    };
    const outStateForLock: StateDatum = {
      ...inStateForLock,
      sequence: 6n,
      epoch: {
        ...inStateForLock.epoch!,
        phase: "EpochReady",
        readyAt: 1_000n,
        lockedEpochX: 101_000_000n,
        lockedEpochY: 101_000_000n,
        fillNumerator: 1n,
        fillDenominator: 1n,
      },
    };
    const stateInUtxo: Utxo = {
      ref: { transactionId: "71".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(10_000_000n, { [stateBeaconKey]: 1n }),
      datum: encodeStateDatum(inStateForLock),
      referenceScriptHash: null,
    };
    const missingValEval = await adapter.buildAndEvaluate(
      mkBaseEpochPlan({
        inputs: [stateInUtxo],
        outputs: [
          {
            address: mkAddr(user.vkh),
            value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
            datum: encodeStateDatum(outStateForLock),
            referenceScriptHash: null,
          },
        ],
        withdrawals: [
          {
            credential: { type: "Script", hash: H_EPOCH },
            lovelace: 0n,
            redeemer: encodeEpochLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: stateInUtxo.ref,
              stateOutput: 0,
              action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 1n, fillDen: 1n },
            }),
          },
        ],
      }),
    );
    assert.throws(
      () =>
        verifyWalletEffects(missingValEval, {
          ...baseCtx,
          valuationValidatorScriptHash: H_VALUATION,
        }),
      /LockEpochReady requires valuation_validator/,
    );
  });

  it("Check 13b rejects out-of-bounds, colliding, and duplicate remainderOutput indices", async () => {
    const user = await createMockEd25519Keypair();
    const adapter = new InMemoryMockTxAdapter({ keypairs: [user] });
    const origReqDatum: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkAddr(user.vkh),
        deadlinePosixMs: 1_700_005_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "RedeemExactShares",
        offered: 10_000_000n,
        minimumOutput: 9_000_000n,
        receiver: mkAddr(user.vkh),
        deliveryMode: "FundedClaim",
        carryLovelace: 3_000_000n,
        settlerFee: 500_000n,
        allowPartialFill: true,
        epochId: 0n,
      },
    };
    const validRemDatum: RequestDatum = {
      ...origReqDatum,
      economicBody: {
        ...origReqDatum.economicBody,
        offered: 5_000_000n,
        minimumOutput: 4_500_000n,
        carryLovelace: 1_500_000n,
        settlerFee: 250_000n,
        epochId: 1n,
      },
    };
    const reqA: Utxo = {
      ref: { transactionId: "80".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(5_000_000n),
      datum: encodeRequestDatum(origReqDatum),
      referenceScriptHash: null,
    };
    const reqB: Utxo = {
      ref: { transactionId: "81".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(5_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const mkBatchEval = (
      entries: readonly {
        readonly requestRef: OutputReference;
        readonly outputIndex: number;
        readonly remainderOutput: number | null;
        readonly topupLovelace: bigint;
      }[],
      settlerRewardOutput: number | null,
    ) =>
      adapter.buildAndEvaluate({
        intent: "Epoch.BatchTamper",
        inputs: [reqA, reqB],
        referenceInputs: [],
        outputs: [
          { address: mkAddr(user.vkh), value: mkValue(2_000_000n), datum: null, referenceScriptHash: null }, // 0: state
          { address: mkAddr(user.vkh), value: mkValue(2_000_000n), datum: null, referenceScriptHash: null }, // 1: outA
          { address: mkAddr(user.vkh), value: mkValue(2_000_000n), datum: null, referenceScriptHash: null }, // 2: outB
          { address: mkAddr(user.vkh), value: mkValue(2_000_000n), datum: encodeRequestDatum(validRemDatum), referenceScriptHash: null }, // 3: remA
          { address: mkAddr(user.vkh), value: mkValue(1_650_000n), datum: null, referenceScriptHash: null }, // 4: settler
        ],
        mints: [],
        withdrawals: [
          {
            credential: { type: "Script", hash: H_BATCH },
            lovelace: 0n,
            redeemer: encodeBatchLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: reqA.ref,
              stateOutput: 0,
              entries,
              settlerRewardOutput,
            }),
          },
        ],
        spendRedeemers: [],
        requiredSigners: [user.vkh],
        certificates: [],
        validityRange: { validFrom: 1_000n, validTo: 2_000n },
        auxiliaryData: null,
        collateralInputs: [],
        collateralReturn: null,
        totalCollateral: null,
        feeLovelace: 350_000n,
        votingProcedures: [],
        proposalProcedures: [],
        donationLovelace: 0n,
      });

    const ctx = {
      userCredentials: [{ type: "VerificationKey" as const, hash: user.vkh }],
      allowedWithdrawZeroScripts: [H_BATCH],
      batchLogicScriptHash: H_BATCH,
      expectedMint: {},
      allowedSigners: [user.vkh],
      networkId: 0 as const,
    };

    // Valid disjoint remainderOutput = 3 passes
    const validEval = await mkBatchEval(
      [
        { requestRef: reqA.ref, outputIndex: 1, remainderOutput: 3, topupLovelace: 0n },
        { requestRef: reqB.ref, outputIndex: 2, remainderOutput: null, topupLovelace: 0n },
      ],
      4,
    );
    assert.ok(verifyWalletEffects(validEval, ctx).verifiedChecks.includes("batch_logic_entries_ordered"));

    // Out-of-bounds remainderOutput = 5 rejected
    const oobEval = await mkBatchEval(
      [{ requestRef: reqA.ref, outputIndex: 1, remainderOutput: 5, topupLovelace: 0n }],
      4,
    );
    assert.throws(() => verifyWalletEffects(oobEval, ctx), /remainderOutput \(5\) out of bounds/);

    // Colliding with stateOutput = 0 rejected
    const stateColEval = await mkBatchEval(
      [{ requestRef: reqA.ref, outputIndex: 1, remainderOutput: 0, topupLovelace: 0n }],
      4,
    );
    assert.throws(() => verifyWalletEffects(stateColEval, ctx), /collides with stateOutput/);

    // Colliding with settlerRewardOutput = 4 rejected
    const settlerColEval = await mkBatchEval(
      [{ requestRef: reqA.ref, outputIndex: 1, remainderOutput: 4, topupLovelace: 0n }],
      4,
    );
    assert.throws(() => verifyWalletEffects(settlerColEval, ctx), /collides with stateOutput, settlerRewardOutput/);

    // Colliding with another entry's outputIndex = 2 rejected
    const entryColEval = await mkBatchEval(
      [
        { requestRef: reqA.ref, outputIndex: 1, remainderOutput: 2, topupLovelace: 0n },
        { requestRef: reqB.ref, outputIndex: 2, remainderOutput: null, topupLovelace: 0n },
      ],
      4,
    );
    assert.throws(() => verifyWalletEffects(entryColEval, ctx), /collides with stateOutput, settlerRewardOutput, or an entry outputIndex/);

    // Duplicate remainderOutput = 3 across two entries rejected
    const dupRemEval = await mkBatchEval(
      [
        { requestRef: reqA.ref, outputIndex: 1, remainderOutput: 3, topupLovelace: 0n },
        { requestRef: reqB.ref, outputIndex: 2, remainderOutput: 3, topupLovelace: 0n },
      ],
      4,
    );
    assert.throws(() => verifyWalletEffects(dupRemEval, ctx), /duplicate batch_logic_redeemer\.entries\[1\]\.remainderOutput \(3\)/);
  });

  it("Round-1 Remediation [H-1]/[M-2]: Check 13e deep stateOutput, beacon, phase, sequence, window, fillNum>=1, and Mode-2 ban", async () => {
    const user = await createMockEd25519Keypair();
    const attacker = await createMockEd25519Keypair();
    const oracle0 = await createMockEd25519Keypair();
    const adapter = new InMemoryMockTxAdapter({ keypairs: [user] });
    const stateBeaconKey = assetKey(H_VAULT, TOKEN_STATE_HEX);

    const mkStateDatum = (overrides: Partial<StateDatum> = {}): StateDatum => ({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VAULT,
      configVersion: 1n,
      sequence: 5n,
      idleAssets: 100_000_000n,
      economicSupply: 100_000_000n,
      storageLovelace: 2_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: null,
      managed: null,
      epoch: initialEpochState(),
      ...overrides,
    });

    const baseInState = mkStateDatum({ sequence: 5n, epoch: { ...initialEpochState(), phase: "EpochOpen" } });
    const baseOutSealed = mkStateDatum({
      sequence: 6n,
      epoch: { ...initialEpochState(), phase: "EpochSealed", sealedAt: 1_000n, sealedSequence: 6n, totalSealedDeposits: 100n },
    });
    const baseStateIn: Utxo = {
      ref: { transactionId: "90".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(10_000_000n, { [stateBeaconKey]: 1n }),
      datum: encodeStateDatum(baseInState),
      referenceScriptHash: null,
    };

    const mkPlan = (overrides: Partial<TxPlan> = {}): TxPlan => ({
      intent: "Epoch.13eDeep",
      inputs: [baseStateIn],
      referenceInputs: [],
      outputs: [
        {
          address: mkAddr(user.vkh),
          value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
          datum: encodeStateDatum(baseOutSealed),
          referenceScriptHash: null,
        },
      ],
      mints: [],
      withdrawals: [
        {
          credential: { type: "Script", hash: H_EPOCH },
          lovelace: 0n,
          redeemer: encodeEpochLogicRedeemer({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            vaultId: H_VAULT,
            stateInputRef: baseStateIn.ref,
            stateOutput: 0,
            action: { kind: "SealEpoch", sealedDeposits: 100n, sealedRedemptions: 0n },
          }),
        },
      ],
      spendRedeemers: [],
      requiredSigners: [user.vkh],
      certificates: [],
      validityRange: { validFrom: 1_000n, validTo: 2_000n },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
      ...overrides,
    });

    const baseCtx = {
      userCredentials: [{ type: "VerificationKey" as const, hash: user.vkh }],
      allowedWithdrawZeroScripts: [H_EPOCH, H_VALUATION],
      epochLogicScriptHash: H_EPOCH,
      expectedMint: {} as Record<string, bigint>,
      allowedSigners: [user.vkh],
      networkId: 0 as const,
    };

    // Baseline valid SealEpoch passes
    const okEval = await adapter.buildAndEvaluate(mkPlan());
    assert.ok(verifyWalletEffects(okEval, baseCtx).verifiedChecks.includes("epoch_logic_redeemer_verified"));

    // Fail closed if epochSharePolicyId is set without epochLogicScriptHash
    assert.throws(
      () =>
        verifyWalletEffects(okEval, {
          ...baseCtx,
          epochLogicScriptHash: undefined,
          epochSharePolicyId: H_S_POL,
        }),
      /epochSharePolicyId requires epochLogicScriptHash/,
    );

    // Missing inline datum on stateOutput rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [{ address: mkAddr(user.vkh), value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }), datum: null, referenceScriptHash: null }],
            }),
          ),
          baseCtx,
        ),
      /missing inline StateDatum/,
    );

    // Wrong vaultId in outState rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum({ ...baseOutSealed, vaultId: "ff".repeat(28) }),
                  referenceScriptHash: null,
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /stateOutput vaultId mismatch/,
    );

    // Null epoch in outState rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum({ ...baseOutSealed, epoch: null }),
                  referenceScriptHash: null,
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /must have non-null epoch state/,
    );

    // Address redirect on stateOutput rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(attacker.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum(baseOutSealed),
                  referenceScriptHash: null,
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /stateOutput address does not match stateInput/,
    );

    // Missing STATE beacon on stateOutput rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n),
                  datum: encodeStateDatum(baseOutSealed),
                  referenceScriptHash: null,
                },
                {
                  address: mkAddr(attacker.vkh),
                  value: mkValue(1_000_000n, { [stateBeaconKey]: 1n }),
                  datum: null,
                  referenceScriptHash: null,
                },
              ],
              inputs: [
                { ...baseStateIn, value: mkValue(11_000_000n, { [stateBeaconKey]: 1n }) },
              ],
            }),
          ),
          baseCtx,
        ),
      /stateOutput missing exact 1 STATE beacon/,
    );

    // Wrong phase for action (SealEpoch -> EpochOpen instead of EpochSealed) rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum({ ...baseOutSealed, epoch: { ...baseOutSealed.epoch!, phase: "EpochOpen" } }),
                  referenceScriptHash: null,
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /does not match action SealEpoch/,
    );

    // Sequence jump (5 -> 7 instead of 6) rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum({ ...baseOutSealed, sequence: 7n }),
                  referenceScriptHash: null,
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /stateOutput sequence \(7\) !== stateInput\.sequence \+ 1 \(6\)/,
    );

    // SealEpoch with 0 deposits + 0 redemptions rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              withdrawals: [
                {
                  credential: { type: "Script", hash: H_EPOCH },
                  lovelace: 0n,
                  redeemer: encodeEpochLogicRedeemer({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: H_VAULT,
                    stateInputRef: baseStateIn.ref,
                    stateOutput: 0,
                    action: { kind: "SealEpoch", sealedDeposits: 0n, sealedRedemptions: 0n },
                  }),
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /SealEpoch requires sealedDeposits \+ sealedRedemptions > 0/,
    );

    // SealEpoch with infinite validity window rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(mkPlan({ validityRange: { validFrom: 1_000n, validTo: null } })),
          baseCtx,
        ),
      /SealEpoch requires finite validity window/,
    );

    // LockEpochReady with fillNum === 0n rejected
    const outReadyDirect = mkStateDatum({
      sequence: 6n,
      epoch: { ...initialEpochState(), phase: "EpochReady", readyAt: 1_000n, lockedEpochX: 101n, lockedEpochY: 101n, fillNumerator: 0n, fillDenominator: 1n },
    });
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum(outReadyDirect),
                  referenceScriptHash: null,
                },
              ],
              withdrawals: [
                {
                  credential: { type: "Script", hash: H_EPOCH },
                  lovelace: 0n,
                  redeemer: encodeEpochLogicRedeemer({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: H_VAULT,
                    stateInputRef: baseStateIn.ref,
                    stateOutput: 0,
                    action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 0n, fillDen: 1n },
                  }),
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /LockEpochReady invalid fill ratio/,
    );

    // LockEpochReady with infinite validity window rejected
    await assert.rejects(
      async () =>
        verifyWalletEffects(
          await adapter.buildAndEvaluate(
            mkPlan({
              validityRange: { validFrom: null, validTo: 2_000n },
              outputs: [
                {
                  address: mkAddr(user.vkh),
                  value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
                  datum: encodeStateDatum({
                    ...outReadyDirect,
                    epoch: { ...outReadyDirect.epoch!, fillNumerator: 1n },
                  }),
                  referenceScriptHash: null,
                },
              ],
              withdrawals: [
                {
                  credential: { type: "Script", hash: H_EPOCH },
                  lovelace: 0n,
                  redeemer: encodeEpochLogicRedeemer({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: H_VAULT,
                    stateInputRef: baseStateIn.ref,
                    stateOutput: 0,
                    action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 1n, fillDen: 1n },
                  }),
                },
              ],
            }),
          ),
          baseCtx,
        ),
      /LockEpochReady requires finite validity window/,
    );

    // LockEpochReady on ManagedVault without ctx.valuationValidatorScriptHash rejected!
    const outReadyManaged = mkStateDatum({
      sequence: 6n,
      managed: {
        strategyNonce: 1n,
        deployedValue: 0n,
        liabilities: 0n,
        navAnchorNum: 101_000_000n,
        navAnchorDen: 101_000_000n,
        positionSlots: [],
      },
      epoch: { ...initialEpochState(), phase: "EpochReady", readyAt: 1_000n, lockedEpochX: 101_000_000n, lockedEpochY: 101_000_000n, fillNumerator: 1n, fillDenominator: 1n },
    });
    const managedLockEval = await adapter.buildAndEvaluate(
      mkPlan({
        outputs: [
          {
            address: mkAddr(user.vkh),
            value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
            datum: encodeStateDatum(outReadyManaged),
            referenceScriptHash: null,
          },
        ],
        withdrawals: [
          {
            credential: { type: "Script", hash: H_EPOCH },
            lovelace: 0n,
            redeemer: encodeEpochLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: baseStateIn.ref,
              stateOutput: 0,
              action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 1n, fillDen: 1n },
            }),
          },
        ],
      }),
    );
    assert.throws(
      () => verifyWalletEffects(managedLockEval, baseCtx),
      /LockEpochReady on ManagedVault requires valuationValidatorScriptHash/,
    );

    // LockEpochReady with Mode 2 (StrategyNonceExternal) ValuationEnvelope rejected in Check 13e!
    const mode2Env = await assembleSignedValuationEnvelope({
      networkDomain: NET_DOMAIN,
      claims: [
        {
          kind: "PortfolioNAV",
          vaultId: H_VAULT,
          denomAsset: { kind: "Ada" },
          basis: { kind: "StrategyNonceExternal", strategyNonce: 1n },
          validity: { validFrom: 500n, validTo: 5_000n },
          grossAssets: 10_000_000n,
          totalLiabilities: 0n,
          netEquity: 10_000_000n,
        },
      ],
      signers: [{ signerIndex: 0, sign: (d) => oracle0.sign(d) }],
    });
    const mode2LockEval = await adapter.buildAndEvaluate(
      mkPlan({
        outputs: [
          {
            address: mkAddr(user.vkh),
            value: mkValue(9_650_000n, { [stateBeaconKey]: 1n }),
            datum: encodeStateDatum(outReadyManaged),
            referenceScriptHash: null,
          },
        ],
        withdrawals: [
          {
            credential: { type: "Script", hash: H_EPOCH },
            lovelace: 0n,
            redeemer: encodeEpochLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: baseStateIn.ref,
              stateOutput: 0,
              action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 1n, fillDen: 1n },
            }),
          },
          {
            credential: { type: "Script", hash: H_VALUATION },
            lovelace: 0n,
            redeemer: encodeValuationEnvelope(mode2Env),
          },
        ],
      }),
    );
    assert.throws(
      () =>
        verifyWalletEffects(mode2LockEval, {
          ...baseCtx,
          valuationValidatorScriptHash: H_VALUATION,
        }),
      /LockEpochReady forbids Mode 2 \(StrategyNonceExternal\)/,
    );
  });

  it("Round-1 Remediation [H-2]: Check 13b rejects non-zero batch withdrawal, missing stateInputRef, colliding outputs, and tampered remainder RequestDatum", async () => {
    const user = await createMockEd25519Keypair();
    const attacker = await createMockEd25519Keypair();
    const adapter = new InMemoryMockTxAdapter({ keypairs: [user] });

    const origDatum: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkAddr(user.vkh),
        deadlinePosixMs: 1_700_005_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "RedeemExactShares",
        offered: 10_000_000n,
        minimumOutput: 9_000_000n,
        receiver: mkAddr(user.vkh),
        deliveryMode: "FundedClaim",
        carryLovelace: 3_000_000n,
        settlerFee: 500_000n,
        allowPartialFill: true,
        epochId: 1n,
      },
    };
    const validRem: RequestDatum = {
      ...origDatum,
      economicBody: {
        ...origDatum.economicBody,
        offered: 4_000_000n,
        minimumOutput: 3_600_000n,
        carryLovelace: 1_200_000n,
        settlerFee: 200_000n,
        epochId: 2n,
      },
    };
    const stateIn: Utxo = {
      ref: { transactionId: "84".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(5_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const reqIn: Utxo = {
      ref: { transactionId: "85".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(5_000_000n),
      datum: encodeRequestDatum(origDatum),
      referenceScriptHash: null,
    };

    const mk13bEval = (opts: {
      readonly batchLovelace?: bigint;
      readonly stateInputRef?: OutputReference;
      readonly stateOutput?: number;
      readonly outputIndex?: number;
      readonly settlerRewardOutput?: number | null;
      readonly remDatum?: RequestDatum | null;
      readonly remAddress?: Address;
    } = {}) =>
      adapter.buildAndEvaluate({
        intent: "Epoch.13bDeep",
        inputs: [stateIn, reqIn],
        referenceInputs: [],
        outputs: [
          { address: mkAddr(user.vkh), value: mkValue(3_000_000n), datum: null, referenceScriptHash: null }, // 0: state
          { address: mkAddr(user.vkh), value: mkValue(3_000_000n), datum: null, referenceScriptHash: null }, // 1: delivery
          {
            address: opts.remAddress ?? mkAddr(user.vkh),
            value: mkValue(2_000_000n),
            datum: opts.remDatum === undefined ? encodeRequestDatum(validRem) : opts.remDatum === null ? null : encodeRequestDatum(opts.remDatum),
            referenceScriptHash: null,
          }, // 2: remainder
          { address: mkAddr(user.vkh), value: mkValue(1_650_000n + (opts.batchLovelace ?? 0n)), datum: null, referenceScriptHash: null }, // 3: settler
        ],
        mints: [],
        withdrawals: [
          {
            credential: { type: "Script", hash: H_BATCH },
            lovelace: opts.batchLovelace ?? 0n,
            redeemer: encodeBatchLogicRedeemer({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: H_VAULT,
              stateInputRef: opts.stateInputRef ?? stateIn.ref,
              stateOutput: opts.stateOutput ?? 0,
              entries: [
                { requestRef: reqIn.ref, outputIndex: opts.outputIndex ?? 1, remainderOutput: 2, topupLovelace: 0n },
              ],
              settlerRewardOutput: opts.settlerRewardOutput === undefined ? 3 : opts.settlerRewardOutput,
            }),
          },
        ],
        spendRedeemers: [],
        requiredSigners: [user.vkh],
        certificates: [],
        validityRange: { validFrom: 1_000n, validTo: 2_000n },
        auxiliaryData: null,
        collateralInputs: [],
        collateralReturn: null,
        totalCollateral: null,
        feeLovelace: 350_000n,
        votingProcedures: [],
        proposalProcedures: [],
        donationLovelace: 0n,
      });

    const ctx = {
      userCredentials: [{ type: "VerificationKey" as const, hash: user.vkh }],
      allowedWithdrawZeroScripts: [H_BATCH],
      batchLogicScriptHash: H_BATCH,
      expectedMint: {},
      allowedSigners: [user.vkh],
      networkId: 0 as const,
    };

    // Baseline passes
    assert.ok(verifyWalletEffects(await mk13bEval(), ctx).verifiedChecks.includes("batch_logic_entries_ordered"));

    // Non-zero batch withdrawal rejected even if allowed in allowedRoleAuthWithdrawScripts
    await assert.rejects(
      async () =>
        verifyWalletEffects(await mk13bEval({ batchLovelace: 500_000n }), {
          ...ctx,
          allowedWithdrawZeroScripts: [],
          allowedRoleAuthWithdrawScripts: [H_BATCH],
        }),
      /batch_logic script .* must be withdrawn at 0 lovelace/,
    );

    // Missing stateInputRef rejected
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ stateInputRef: { transactionId: "99".repeat(32), outputIndex: 0 } }), ctx),
      /batch_logic_redeemer\.stateInputRef .* is not in tx\.body\.inputs/,
    );

    // Colliding settlerRewardOutput === stateOutput rejected
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ settlerRewardOutput: 0 }), ctx),
      /settlerRewardOutput \(0\) collides with stateOutput/,
    );

    // Colliding entry.outputIndex === stateOutput rejected
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ outputIndex: 0 }), ctx),
      /entries\[0\]\.outputIndex \(0\) collides/,
    );

    // Tampered remainderOutput cases:
    await assert.rejects(async () => verifyWalletEffects(await mk13bEval({ remDatum: null }), ctx), /missing inline RequestDatum/);
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, recovery: { ...validRem.recovery, vaultId: "ff".repeat(28) } } }), ctx),
      /remainderOutput vaultId mismatch/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, economicBody: { ...validRem.economicBody, kind: "DepositExactGross" } } }), ctx),
      /must have kind RedeemExactShares/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, economicBody: { ...validRem.economicBody, allowPartialFill: false } } }), ctx),
      /allowPartialFill === true/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, economicBody: { ...validRem.economicBody, epochId: null } } }), ctx),
      /non-null epochId/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remAddress: mkAddr(attacker.vkh) }), ctx),
      /payment credential does not match request input/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, recovery: { ...validRem.recovery, controller: { kind: "Key", vkh: attacker.vkh } } } }), ctx),
      /recovery fields do not match/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, recovery: { ...validRem.recovery, refundAddress: mkAddr(attacker.vkh) } } }), ctx),
      /recovery fields do not match/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, recovery: { ...validRem.recovery, deadlinePosixMs: 1_700_005_000_001n } } }), ctx),
      /recovery fields do not match/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, economicBody: { ...validRem.economicBody, receiver: mkAddr(attacker.vkh) } } }), ctx),
      /receiver does not match/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, economicBody: { ...validRem.economicBody, offered: 10_000_000n } } }), ctx),
      /must be strictly less than original/,
    );
    await assert.rejects(
      async () => verifyWalletEffects(await mk13bEval({ remDatum: { ...validRem, economicBody: { ...validRem.economicBody, epochId: 1n } } }), ctx),
      /must be strictly greater than original/,
    );
  });

  it("Round-1 Remediation [H-3]/[M-3]/[L-1]/[L-2] & Track A parity across SubmitRequest, Epoch builders, and Epoch SettleBatch", async () => {
    const manager = await createMockEd25519Keypair();
    const admin = await createMockEd25519Keypair();
    const settler = await createMockEd25519Keypair();
    const user = await createMockEd25519Keypair();
    const attacker = await createMockEd25519Keypair();
    const t0 = 1_700_000_100_000n;

    const fx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: admin.vkh,
      exitBps: 50n,
    });
    const userUtxo: Utxo = {
      ref: { transactionId: "39".repeat(32), outputIndex: 0 },
      address: mkAddr(user.vkh),
      value: mkValue(50_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    // [H-3] buildSubmitRequestTx checks
    const baseSub = {
      config: fx.config,
      controller: { kind: "Key" as const, vkh: user.vkh },
      refundAddress: mkAddr(user.vkh),
      deadlinePosixMs: t0 + 500_000n,
      kind: "DepositExactGross" as const,
      offered: 10_000_000n,
      minimumOutput: 9_000_000n,
      receiver: mkAddr(user.vkh),
      deliveryMode: "FundedClaim" as const,
      carryLovelace: 2_000_000n,
      settlerFee: 300_000n,
      epochId: 0n,
      userInputs: [userUtxo],
    };
    assert.throws(
      () => buildSubmitRequestTx({ ...baseSub, config: { ...fx.config, modules: { ...fx.config.modules, batchLogic: null } } }),
      /requires config\.modules\.batchLogic != null/,
    );
    assert.throws(
      () => buildSubmitRequestTx({ ...baseSub, config: { ...fx.config, terms: { ...fx.config.terms, executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_EXIT } } }),
      /async entry is disabled/,
    );
    assert.throws(
      () => buildSubmitRequestTx({ ...baseSub, kind: "RedeemExactShares", config: { ...fx.config, terms: { ...fx.config.terms, executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY } } }),
      /async exit is disabled/,
    );
    assert.throws(
      () => buildSubmitRequestTx({ ...baseSub, epochId: null }),
      /epoch-enabled vault requires a non-null epochId/,
    );
    const tier1Cfg: ConfigDatum = { ...fx.config, modules: { ...fx.config.modules, epochLogic: null } };
    assert.throws(
      () => buildSubmitRequestTx({ ...baseSub, config: tier1Cfg, epochId: 0n }),
      /full-fill async vault .* does not support/,
    );
    assert.throws(
      () => buildSubmitRequestTx({ ...baseSub, config: tier1Cfg, epochId: null, allowPartialFill: true }),
      /full-fill async vault .* does not support/,
    );
    const cip113Fx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: admin.vkh,
      cip113: true,
    });
    const plbUserAddr: Address = {
      paymentCredential: { type: "Script", hash: H_PL_BASE },
      stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: user.vkh } },
    };
    assert.throws(
      () =>
        buildSubmitRequestTx({
          ...baseSub,
          config: cip113Fx.config,
          refundAddress: plbUserAddr,
          receiver: plbUserAddr,
          escrowLovelace: 0n,
        }),
      /escrowLovelace must be positive UQty/,
    );

    // [L-1] assertStateConfigAndSequence rejects mismatched state.vaultId !== config.vaultId
    assert.throws(
      () =>
        buildSealEpochTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: { ...fx.state, vaultId: "ff".repeat(28) },
          sealedDeposits: 1_000_000n,
          sealedRedemptions: 0n,
          txLower: t0,
          txUpper: t0 + 60_000n,
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /StateDatum\.vaultId .* does not match ConfigDatum\.vaultId/,
    );

    // Track A [L-1] parity: SealEpoch enforces MODE_ASYNC_ENTRY / MODE_ASYNC_EXIT and operator auth
    assert.throws(
      () =>
        buildSealEpochTx({
          config: { ...fx.config, terms: { ...fx.config.terms, executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_EXIT } },
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: fx.state,
          sealedDeposits: 1_000_000n,
          sealedRedemptions: 0n,
          txLower: t0,
          txUpper: t0 + 60_000n,
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /async entry disabled/,
    );
    assert.throws(
      () =>
        buildSealEpochTx({
          config: { ...fx.config, terms: { ...fx.config.terms, executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY } },
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: fx.state,
          sealedDeposits: 0n,
          sealedRedemptions: 1_000_000n,
          txLower: t0,
          txUpper: t0 + 60_000n,
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /async exit disabled/,
    );
    // When governance.manager != null, admin/attacker rejected on SealEpoch
    assert.throws(
      () =>
        buildSealEpochTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: fx.state,
          sealedDeposits: 1_000_000n,
          sealedRedemptions: 0n,
          txLower: t0,
          txUpper: t0 + 60_000n,
          auth: { kind: "Key", vkh: admin.vkh },
        }),
      /do not satisfy epoch operator role/,
    );
    // When governance.manager == null (DirectCustody), settler/admin accepted, attacker rejected
    const noMgrCfg: ConfigDatum = { ...fx.config, governance: { ...fx.config.governance, manager: null } };
    assert.doesNotThrow(() =>
      buildSealEpochTx({
        config: noMgrCfg,
        configRef: CONFIG_REF,
        stateUtxo: fx.stateUtxo,
        state: fx.state,
        sealedDeposits: 1_000_000n,
        sealedRedemptions: 0n,
        txLower: t0,
        txUpper: t0 + 60_000n,
        auth: { kind: "Key", vkh: settler.vkh },
      }),
    );
    assert.throws(
      () =>
        buildSealEpochTx({
          config: noMgrCfg,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: fx.state,
          sealedDeposits: 1_000_000n,
          sealedRedemptions: 0n,
          txLower: t0,
          txUpper: t0 + 60_000n,
          auth: { kind: "Key", vkh: attacker.vkh },
        }),
      /do not satisfy epoch operator role/,
    );

    // BeginRealizing rejects wrong auth and invalid posix_ms txLower/txUpper
    const sealedState: StateDatum = {
      ...fx.state,
      sequence: 6n,
      epoch: { ...fx.state.epoch!, phase: "EpochSealed", sealedAt: t0, sealedSequence: 6n, totalSealedRedemptions: 80_000_000n },
    };
    assert.throws(
      () =>
        buildBeginRealizingTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: sealedState,
          auth: { kind: "Key", vkh: admin.vkh },
        }),
      /do not satisfy governance\.manager/,
    );
    assert.throws(
      () =>
        buildBeginRealizingTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: sealedState,
          txLower: -1n,
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /txLower out of posix_ms bounds/,
    );
    assert.throws(
      () =>
        buildAbortEpochTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: sealedState,
          txUpper: POSIX_MS_MAX + 1n,
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /txUpper out of posix_ms bounds/,
    );
    assert.throws(
      () =>
        buildCompleteEpochTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: { ...sealedState, epoch: { ...sealedState.epoch!, phase: "EpochReady", settledRedemptions: 80_000_000n } },
          txLower: -5n,
        }),
      /txLower out of posix_ms bounds/,
    );

    // Track A [H-1] parity: buildLockEpochReadyTx passes owedFeesPost into validateLockEpochReadyBounds!
    // idleAssets = 100M, owedFees = 65M => ePre = 35M, sPre = 100M.
    // Wait: set idleAssets = 50M, owedFees = 15M (ePre = 35M), sPre = 35M, va=1M, vs=1M, totalSealedRedemptions = 35M, fillNum = 1, fillDen = 1, exitBps = 50n:
    // Actually test owedFeesPost + maxGrossOut > idleAssets:
    // idleAssets = 45M, owedFees = 5_100_000n => ePre = 39_900_000n, sPre = 39_900_000n, totalSealedRedemptions = 39_900_000n, exitBps = 50n:
    // Even simpler: idleAssets = 45_000_000n, owedFees = 5_100_000n => ePre = 39_900_000n, sPre = 39_900_000n,
    // seal 39_900_000n, fill 1/1 -> maxGrossOut = 39_900_000n -> owedFeesPost + maxGrossOut = 45_000_000n (exact).
    // With owedFees = 5_100_001n, ePre = 39_899_999n; let's use idleAssets = 100M, owedFees = 50M, ePre = 50M, sPre = 50M,
    // seal 49M, fill 1/1 -> maxGrossOut = 49M; owedFeesPost + maxGrossOut = 99M <= 100M (ok).
    // Now set idleAssets = 100M, owedFees = 51M, ePre = 49M? Wait: in DirectCustody e0 = idleAssets, so ePre = idleAssets - owedFeesPost => owedFeesPost + ePre === idleAssets,
    // meaning owedFeesPost + exitLiquidity <= idleAssets triggers whenever exitLiquidity > ePre (already caught), EXCEPT on ManagedVault where ePre > idleAssets - owedFeesPost!
    // Let's test ManagedVault where deployedValue = 100M, idleAssets = 45M, owedFees = 5_100_000n, exitLiquidity = 39_603_960n (fill 1/2 of 80M = 40M gross)!
    const mgrFx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: admin.vkh,
      managed: true,
      exitBps: 100n,
      stateOverrides: {
        idleAssets: 45_000_000n,
        economicSupply: 100_000_000n,
        managed: {
          strategyNonce: 3n,
          deployedValue: 60_100_000n,
          liabilities: 0n,
          navAnchorNum: 101_000_000n,
          navAnchorDen: 101_000_000n,
          positionSlots: [SLOT_1],
        },
        fees: {
          owedFees: 5_100_000n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: t0,
          hwmNum: 101_000_000n,
          hwmDen: 101_000_000n,
        },
      },
      epochOverrides: {
        epochId: 0n,
        phase: "EpochSealed",
        sealedAt: t0,
        sealedSequence: 5n,
        totalSealedRedemptions: 80_000_000n,
      },
    });
    const oracle = await createMockEd25519Keypair();
    // Net external equity = 60_100_000n => e0 = 45M + 60.1M = 105.1M => ePre = 105.1M - 5.1M = 100M!
    // xLock = 101M, yLock = 101M, maxFillShares = 40M => maxGrossOut = 40M, netFloor = 39_603_960n.
    // owedFeesPost (5.1M) + exitLiquidity (39_603_960n) = 44_703_960n <= idleAssets (45M),
    // YET owedFeesPost (5.1M) + maxGrossOut (40M) = 45.1M > idleAssets (45M) -> MUST REJECT!
    const navEnv = await assembleSignedValuationEnvelope({
      networkDomain: NET_DOMAIN,
      claims: [
        {
          kind: "PortfolioNAV",
          vaultId: H_VAULT,
          denomAsset: { kind: "Ada" },
          basis: { kind: "EpochAttested", epochId: 0n, sealedSeq: 5n, strategyNonce: mgrFx.state.managed!.strategyNonce },
          validity: { validFrom: t0, validTo: t0 + 120_000n },
          grossAssets: 60_100_000n,
          totalLiabilities: 0n,
          netEquity: 60_100_000n,
        },
      ],
      signers: [{ signerIndex: 0, sign: (d) => oracle.sign(d) }],
    });
    assert.throws(
      () =>
        buildLockEpochReadyTx({
          config: mgrFx.config,
          configRef: CONFIG_REF,
          stateUtxo: mgrFx.stateUtxo,
          state: mgrFx.state,
          exitLiquidity: 39_603_960n,
          fillNum: 1n,
          fillDen: 2n,
          txLower: t0 + 10_000n,
          txUpper: t0 + 70_000n,
          valuation: { envelope: navEnv },
          auth: { kind: "Key", vkh: manager.vkh },
        }),
      /owedFeesPost \+ maxGrossOut exceeds idleAssets/,
    );
    // LockEpochReady also rejects wrong operator auth
    assert.throws(
      () =>
        buildLockEpochReadyTx({
          config: mgrFx.config,
          configRef: CONFIG_REF,
          stateUtxo: mgrFx.stateUtxo,
          state: mgrFx.state,
          exitLiquidity: 39_603_960n,
          fillNum: 1n,
          fillDen: 2n,
          txLower: t0 + 10_000n,
          txUpper: t0 + 70_000n,
          valuation: { envelope: navEnv },
          auth: { kind: "Key", vkh: attacker.vkh },
        }),
      /do not satisfy epoch operator role/,
    );

    // [M-3] & [L-2] buildSettleBatchTx & buildEpochSettleBatchTx checks
    const redReq: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VAULT,
        controller: { kind: "Key", vkh: user.vkh },
        refundAddress: mkAddr(user.vkh),
        deadlinePosixMs: t0 + 1_000_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "RedeemExactShares",
        offered: 10_000_000n,
        minimumOutput: 9_000_000n,
        receiver: mkAddr(user.vkh),
        deliveryMode: "FundedClaim",
        carryLovelace: 3_000_000n,
        settlerFee: 500_000n,
        allowPartialFill: true,
        epochId: 0n,
      },
    };
    const redUtxo: Utxo = {
      ref: { transactionId: "44".repeat(32), outputIndex: 0 },
      address: { paymentCredential: { type: "Script", hash: H_REQ_GUARD }, stakeCredential: null },
      value: addAssetToValue(mkValue(3_500_000n), shareAssetOf(H_VAULT, fx.config.terms.shareProfile), 10_000_000n),
      datum: encodeRequestDatum(redReq),
      referenceScriptHash: null,
    };

    // Tier-2 config with state.epoch === null MUST throw instead of falling through to Tier-1
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: fx.config,
          configRef: CONFIG_REF,
          stateUtxo: fx.stateUtxo,
          state: { ...fx.state, epoch: null },
          items: [{ requestUtxo: redUtxo, request: redReq }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /epoch-enabled vault .* requires state\.epoch != null/,
    );

    const readyFx = mkTier2Fixture({
      managerVkh: manager.vkh,
      adminVkh: admin.vkh,
      settlerVkh: settler.vkh,
      feeRecipVkh: admin.vkh,
      epochOverrides: {
        epochId: 0n,
        phase: "EpochReady",
        sealedAt: t0 - 50_000n,
        sealedSequence: 5n,
        readyAt: t0 - 10_000n,
        lockedEpochX: 101_000_000n,
        lockedEpochY: 101_000_000n,
        totalSealedRedemptions: 10_000_000n,
        realizedExitLiquidity: 10_000_000n,
        fillNumerator: 1n,
        fillDenominator: 1n,
      },
    });

    // Invalid epochDrainTimeoutMs (0n or > maxRequestTtlMs) rejected
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: { ...readyFx.config, terms: { ...readyFx.config.terms, epochDrainTimeoutMs: 0n } },
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          items: [{ requestUtxo: redUtxo, request: redReq }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /0 < epochDrainTimeoutMs <= maxRequestTtlMs/,
    );

    // Out-of-UQty body.epochId / carryLovelace / settlerFee rejected
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          items: [{ requestUtxo: redUtxo, request: { ...redReq, economicBody: { ...redReq.economicBody, epochId: -1n } } }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /epochId out of UQty bounds/,
    );
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          items: [{ requestUtxo: redUtxo, request: { ...redReq, economicBody: { ...redReq.economicBody, carryLovelace: UQTY_MAX + 1n } } }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /carryLovelace and settlerFee must be valid UQty/,
    );
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          items: [{ requestUtxo: redUtxo, request: { ...redReq, economicBody: { ...redReq.economicBody, settlerFee: -1n } } }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /carryLovelace and settlerFee must be valid UQty/,
    );

    // Full-fill redemption with remainderCarryLovelace or remainderEscrowLovelace rejected
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          items: [{ requestUtxo: redUtxo, request: redReq, remainderCarryLovelace: 1_500_000n }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /full-fill redemptions cannot specify remainder fields/,
    );
    assert.throws(
      () =>
        buildSettleBatchTx({
          config: readyFx.config,
          configRef: CONFIG_REF,
          stateUtxo: readyFx.stateUtxo,
          state: readyFx.state,
          items: [{ requestUtxo: redUtxo, request: redReq, remainderEscrowLovelace: 2_000_000n }],
          settlerRewardAddress: mkAddr(settler.vkh),
          auth: { kind: "Key", vkh: settler.vkh },
          txLower: t0,
          txUpper: t0 + 60_000n,
        }),
      /full-fill redemptions cannot specify remainder fields/,
    );
  });
});
