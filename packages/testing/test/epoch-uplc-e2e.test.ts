import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
  TOKEN_CONFIG_HEX, TOKEN_STATE_HEX, bytesToHex, calcPartialFillSplit, feeTotal, floorDiv,
  initialEpochState, utf8ToBytes,
  type Address, type ConfigDatum, type OutputReference, type PositionSlot, type StateDatum,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  applyPullOracleValuation, decodeClaimDatum, decodeClaimEscrowDatum, decodeConfigDatum,
  decodeEpochLogicRedeemer, decodeRequestDatum, decodeRequestEscrowDatum, decodeStateDatum,
  encodeEpochLogicRedeemer, encodeRequestDatum, encodeStateDatum, encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS, assembleSignedValuationEnvelope, assetKey, buildAbortEpochTx,
  buildAllocateTx, buildBeginRealizingTx, buildCheckpointNavTx, buildCompleteEpochTx,
  buildDeliverClaimsTx, buildInitializeVaultTx, buildLockEpochReadyTx, buildSealEpochTx,
  buildSetHealthTx, buildSettleBatchTx, buildSubmitRequestTx, buildSyncTx, buildUnwindTx,
  claimEscrowAddress, companionCustodyAddress, compareLedgerRewardAccount, computeNetworkDomain,
  createMockEd25519Keypair, cvsPresets, mkValue, refNftNameOf, requestEscrowAddress, shareAssetOf,
  verifySignedWitnessBinding, verifyWalletEffects,
  type BatchRequestItem, type PortfolioNavClaim, type PullOracleSigner, type TxPlan, type Utxo,
  type ValuationTxInput, type WalletVerificationContext,
} from "@cvs/tx";
import {
  AikenUplcEvaluationError, CvsBlueprintRig, MAINNET_MAX_TX_BYTES, MAINNET_MAX_TX_EX_MEM,
  MAINNET_MAX_TX_EX_STEPS, UplcTxAdapter, makeAlwaysSucceedsV3Script, type UplcEvaluationRecord,
} from "@cvs/testing";

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const NOW_MS = 1_765_000_000_000n;
const NET_DOMAIN = computeNetworkDomain(1n);
const H_USDM = "d1".repeat(28);
const USDM_NAME_HEX = bytesToHex(utf8ToBytes("USDM"));
const USDM_ASSET = { kind: "NativeAsset" as const, policy: H_USDM, name: USDM_NAME_HEX };
const USDM_KEY = assetKey(H_USDM, USDM_NAME_HEX);

const RIG = new CvsBlueprintRig();
const EPOCH_MODS = RIG.epochModuleSet;
const MANAGED_EPOCH_MODS = RIG.managedEpochModuleSet;
const GLOBAL_REFS = RIG.globalRefScripts;
assert.ok(
  RIG.managedLogicHash && RIG.managedLogicRef &&
  RIG.epochLogicHash && RIG.epochLogicRef &&
  RIG.epochBatchLogicHash && RIG.epochBatchLogicRef,
  "Blueprint must include managed_logic, epoch_logic, and epoch_batch_logic",
);
const MANAGED_LOGIC_HASH = RIG.managedLogicHash;
const EPOCH_LOGIC_HASH = RIG.epochLogicHash;
const EPOCH_BATCH_LOGIC_HASH = RIG.epochBatchLogicHash;
const REQUEST_GUARD_HASH = RIG.modules.requestGuard;
const CLAIM_SCRIPT_HASH = RIG.modules.claimScript!;

const [KP_ADMIN, KP_MANAGER, KP_SETTLER, KP_USER, KP_FEE, KP_KEEPER, KP_ORC_0, KP_ORC_1, KP_ORC_2] =
  await Promise.all(Array.from({ length: 9 }, () => createMockEd25519Keypair()));
const ALL_KEYPAIRS = [KP_ADMIN!, KP_MANAGER!, KP_SETTLER!, KP_USER!, KP_FEE!, KP_KEEPER!];

const PULL_ORACLE = applyPullOracleValuation(RIG.blueprint, 2n, [
  KP_ORC_0!.vkeyHex, KP_ORC_1!.vkeyHex, KP_ORC_2!.vkeyHex,
]);
const PULL_ORACLE_REF = RIG.publishScriptRef(PULL_ORACLE).ref;
const ADAPTER_A = makeAlwaysSucceedsV3Script(201n);
const ADAPTER_A_REF = RIG.publishScriptRef(ADAPTER_A).ref;
const ADAPTER_A_ADDR: Address = { paymentCredential: { type: "Script", hash: ADAPTER_A.hash }, stakeCredential: null };

const vkAddr = (vkh: string): Address => ({
  paymentCredential: { type: "VerificationKey", hash: vkh }, stakeCredential: null,
});
const plbAddr = (vkh: string): Address => ({
  paymentCredential: { type: "Script", hash: RIG.cip113.protocol.programmableLogicBase },
  stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: vkh } },
});
const [VK_ADMIN, VK_MANAGER, VK_SETTLER, VK_USER, VK_FEE, VK_KEEPER] =
  [KP_ADMIN!, KP_MANAGER!, KP_SETTLER!, KP_USER!, KP_FEE!, KP_KEEPER!].map((k) => vkAddr(k.vkh)) as
  [Address, Address, Address, Address, Address, Address];
const [PLB_USER, PLB_FEE] = [plbAddr(KP_USER!.vkh), plbAddr(KP_FEE!.vkh)];

const [ORC_0, ORC_1, ORC_2]: [PullOracleSigner, PullOracleSigner, PullOracleSigner] = [
  { signerIndex: 0, sign: (d) => KP_ORC_0!.sign(d) },
  { signerIndex: 1, sign: (d) => KP_ORC_1!.sign(d) },
  { signerIndex: 2, sign: (d) => KP_ORC_2!.sign(d) },
];

const mkUtxo = (tag: number, idx: number, address: Address, value: Utxo["value"], datum: Utxo["datum"] = null): Utxo => ({
  ref: { transactionId: tag.toString(16).padStart(2, "0").repeat(32), outputIndex: idx },
  address, value, datum, referenceScriptHash: null,
});
const makeAdapter = (utxos: readonly Utxo[], enforceMainnetLimits = true) =>
  new UplcTxAdapter({ rig: RIG, utxos, keypairs: ALL_KEYPAIRS, networkId: 0, slotConfig: SLOT_CFG, trackLedgerState: true, enforceMainnetLimits });
const addCollateral = (plan: TxPlan, col: Utxo): TxPlan => ({
  ...plan, collateralInputs: [col], totalCollateral: 1_000_000n,
  collateralReturn: { address: col.address, value: mkValue(col.value.lovelace - 1_000_000n), datum: null, referenceScriptHash: null },
});
const win = (t: bigint) => ({ txLower: t, txUpper: t + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS });
const BENCHMARKS = new Map<string, UplcEvaluationRecord>();

async function verifyAndExec(adapter: UplcTxAdapter, bench: string, plan: TxPlan, col: Utxo, ctx: WalletVerificationContext) {
  const evaluated = await adapter.buildAndEvaluate(addCollateral(plan, col));
  const rec = adapter.evaluations[adapter.evaluations.length - 1]!;
  assert.equal(rec.accepted, true, `Expected UPLC acceptance for ${rec.label}`);
  if (rec.redeemers.length > 0) assert.ok(rec.totalMem > 0n && rec.totalSteps > 0n);
  if (adapter.enforceMainnetLimits) {
    assert.ok(rec.totalMem <= MAINNET_MAX_TX_EX_MEM && rec.totalSteps <= MAINNET_MAX_TX_EX_STEPS && rec.txBytes <= MAINNET_MAX_TX_BYTES);
  }
  BENCHMARKS.set(bench, rec);
  const approval = verifyWalletEffects(evaluated, ctx);
  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  await adapter.submitTx(signed);
  const produced = evaluated.plan.outputs.map((_, i) => adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: i })!);
  return { produced, checks: approval.verifiedChecks, evalRec: rec };
}

async function execRaw(adapter: UplcTxAdapter, bench: string, plan: TxPlan, col?: Utxo) {
  const evaluated = await adapter.buildAndEvaluate(col ? addCollateral(plan, col) : plan);
  const rec = adapter.evaluations[adapter.evaluations.length - 1]!;
  assert.equal(rec.accepted, true, `Expected UPLC acceptance for ${rec.label}`);
  if (adapter.enforceMainnetLimits) {
    assert.ok(rec.totalMem <= MAINNET_MAX_TX_EX_MEM && rec.totalSteps <= MAINNET_MAX_TX_EX_STEPS && rec.txBytes <= MAINNET_MAX_TX_BYTES);
  }
  BENCHMARKS.set(bench, rec);
  const signed = await adapter.signTx(evaluated);
  await adapter.submitTx(signed);
  const produced = evaluated.plan.outputs.map((_, i) => adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: i })!);
  return { produced, evalRec: rec };
}

const signMode2 = (
  vaultId: string, strategyNonce: bigint, validFrom: bigint, validTo: bigint, grossAssets: bigint, totalLiabilities: bigint,
  signers: readonly PullOracleSigner[] = [ORC_0, ORC_2],
): Promise<ValuationEnvelope> =>
  assembleSignedValuationEnvelope({
    networkDomain: NET_DOMAIN, signers,
    claims: [{
      kind: "PortfolioNAV", vaultId, denomAsset: { kind: "Ada" },
      basis: { kind: "StrategyNonceExternal", strategyNonce },
      validity: { validFrom, validTo }, grossAssets, totalLiabilities, netEquity: grossAssets - totalLiabilities,
    }],
  });

const signMode3 = (
  vaultId: string, epochId: bigint, sealedSeq: bigint, strategyNonce: bigint, validFrom: bigint, validTo: bigint,
  grossAssets: bigint, totalLiabilities: bigint, signers: readonly PullOracleSigner[] = [ORC_0, ORC_1],
): Promise<ValuationEnvelope> => {
  const claim: PortfolioNavClaim = {
    kind: "PortfolioNAV", vaultId, denomAsset: { kind: "Ada" },
    basis: { kind: "EpochAttested", epochId, sealedSeq, strategyNonce },
    validity: { validFrom, validTo }, grossAssets, totalLiabilities, netEquity: grossAssets - totalLiabilities,
  };
  return assembleSignedValuationEnvelope({ networkDomain: NET_DOMAIN, signers, claims: [claim] });
};

const withdrawIndexOf = (plan: TxPlan, scriptHash: string): number => {
  const sorted = plan.withdrawals.map((w) => ({ w, networkId: 0 as const, credential: w.credential })).sort(compareLedgerRewardAccount);
  const idx = sorted.findIndex((e) => e.credential.type === "Script" && e.credential.hash.toLowerCase() === scriptHash.toLowerCase());
  assert.ok(idx >= 0, `withdrawIndexOf: ${scriptHash} not found`);
  return idx;
};

const INFRA_ERR_RE = /(EPERM|ENOENT|ETIMEDOUT|spawnSync|Failed to parse|Unexpected non-array|Mainnet budget exceeded|Missing resolved UTxO|missing and\/or unexpected validator|Unexpected\s+[0-9a-fA-F]{56}|extraneous|unused|Missing script|DisjointRefInputs)/i;

async function assertScriptRejected(fn: () => Promise<unknown>, marker: string, desc: string): Promise<void> {
  let caught: unknown;
  try { await fn(); } catch (err) { caught = err; }
  assert.ok(caught instanceof AikenUplcEvaluationError, `${desc}: expected AikenUplcEvaluationError, got ${String(caught)}`);
  const stderr = caught.record.stderr ?? "";
  const errMsg = caught.record.error ?? "";
  assert.ok(!INFRA_ERR_RE.test(errMsg) && !INFRA_ERR_RE.test(stderr), `${desc}: infra error:\n${errMsg}\n${stderr}`);
  assert.ok(stderr.includes(`Evaluating ${marker}`), `${desc}: missing Evaluating ${marker}:\n${stderr}`);
  const esc = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.ok(new RegExp(`Error\\s+failed script execution\\s+${esc}\\s+\\S`).test(stderr), `${desc}: missing failure on ${marker}:\n${stderr}`);
}

async function deployManagedEpochVault(
  adapter: UplcTxAdapter, bench: string, seed: Utxo, col: Utxo,
  opts: { readonly entryBps?: bigint; readonly exitBps?: bigint; readonly managementBps?: bigint; readonly ticker?: string; readonly maxBatch?: number } = {},
) {
  const ticker = opts.ticker ?? "epADA";
  const vs = RIG.instantiateVaultMint(seed.ref);
  const preset = cvsPresets.managedVault({
    networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: ticker, modules: MANAGED_EPOCH_MODS,
    admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, manager: { kind: "Key", vkh: KP_MANAGER!.vkh }, feeRecipient: VK_FEE,
    valuationValidator: PULL_ORACLE.hash, allowedAdapters: [ADAPTER_A.hash], maxValuationAgeMs: 120_000n,
    maxNavDeviationBps: 500n, entryBps: opts.entryBps ?? 50n, exitBps: opts.exitBps ?? 25n,
    managementBps: opts.managementBps ?? 100n, performanceBps: 0n,
    allowlistedSettlers: [{ kind: "Key", vkh: KP_SETTLER!.vkh }],
    enableProRataEpoch: true, epochDrainTimeoutMs: 3_600_000n, maxRequestTtlMs: 86_400_000n,
    maxBatch: opts.maxBatch ?? 12,
  });
  const metadata = {
    name: `CVS ${ticker}`, description: `Tier-2 Epoch ${ticker}`, ticker, decimals: 6,
    logo: `ipfs://${ticker}`, vaultId: vs.hash, underlying: { kind: "Ada" as const }, factoryPolicy: null,
  };
  const plan = buildInitializeVaultTx({
    vaultId: vs.hash, seedUtxo: seed, terms: preset.terms, modules: preset.modules, governance: preset.governance,
    metadata, ...win(NOW_MS),
  });
  const expectedMint: Record<string, bigint> = {
    [assetKey(vs.hash, TOKEN_CONFIG_HEX)]: 1n,
    [assetKey(vs.hash, TOKEN_STATE_HEX)]: 1n,
    [assetKey(vs.hash, refNftNameOf(preset.terms.shareProfile))]: 1n,
  };
  const { produced } = await verifyAndExec(adapter, bench, plan, col, {
    userCredentials: [col.address.paymentCredential],
    allowedWithdrawZeroScripts: [RIG.modules.configGuard],
    expectedMint, allowedSigners: [],
  });
  const cfg = decodeConfigDatum(produced[0]!.datum!);
  const state = decodeStateDatum(produced[1]!.datum!);
  assert.deepEqual(state.epoch, initialEpochState());
  const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
  assert.equal(shareAsset.kind, "NativeAsset");
  return { cfgUtxo: produced[0]!, cfg, stateUtxo: produced[1]!, state, shareAsset, shareKey: assetKey(shareAsset.policy, shareAsset.name) };
}

async function runSyncDepositAda(
  adapter: UplcTxAdapter, bench: string, cfg: ConfigDatum, cfgRef: OutputReference, stateUtxo: Utxo, state: StateDatum,
  shareKey: string, grossAssets: bigint, userFunds: Utxo, col: Utxo, t: bigint, val?: ValuationTxInput,
) {
  const plan = buildSyncTx({
    config: cfg, configRef: cfgRef, stateUtxo, state, op: { kind: "Deposit", grossAssets, minShares: 1n },
    receiver: VK_USER, userInputs: [userFunds], ...(val ? { valuation: val } : {}), ...win(t),
  });
  const minted = decodeStateDatum(plan.outputs[0]!.datum!).economicSupply - state.economicSupply;
  const { produced } = await verifyAndExec(adapter, bench, plan, col, {
    userCredentials: [VK_USER.paymentCredential],
    allowedWithdrawZeroScripts: val ? [RIG.modules.syncLogic!, PULL_ORACLE.hash] : [RIG.modules.syncLogic!],
    ...(val ? { valuationValidatorScriptHash: PULL_ORACLE.hash } : {}),
    expectedMint: { [shareKey]: minted }, allowedSigners: [],
  });
  return { stateUtxo: produced[0]!, state: decodeStateDatum(produced[0]!.datum!), shareUtxo: produced[1]!, minted };
}

after(() => {
  if (process.env.BENCH_DUMP === "1") {
    const rows = [...BENCHMARKS.entries()].map(([name, r]) => ({
      name, redeemers: r.redeemers.length, mem: r.totalMem.toString(),
      memPct: `${((Number(r.totalMem) / Number(MAINNET_MAX_TX_EX_MEM)) * 100).toFixed(2)}%`,
      steps: r.totalSteps.toString(),
      stepsPct: `${((Number(r.totalSteps) / Number(MAINNET_MAX_TX_EX_STEPS)) * 100).toFixed(2)}%`,
      txBytes: r.txBytes,
    }));
    console.log("\n=== EPOCH_UPLC_BENCHMARKS_JSON ===\n" + JSON.stringify(rows, null, 2));
  }
});

// ============================================================================
// Suite 1: ManagedVault + CIP-68 Full Tier-2 Pro-Rata Epoch Lifecycle
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 1: ManagedVault + CIP-68 Full Tier-2 Pro-Rata Lifecycle", () => {
  it("executes the full Tier-2 pro-rata epoch lifecycle from vault genesis through allocation, sealing, unwinding, partial-fill settlement, epoch completion, and claim delivery", async () => {
    const [seed, colAdmin, colMgr, colSettler, colUser, colKeeper, uSyncFunds, uDepFunds] = [
      mkUtxo(0x80, 0, VK_ADMIN, mkValue(20_000_000n)),
      mkUtxo(0x80, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0x80, 2, VK_MANAGER, mkValue(5_000_000n)),
      mkUtxo(0x80, 3, VK_SETTLER, mkValue(5_000_000n)),
      mkUtxo(0x80, 4, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0x80, 5, VK_KEEPER, mkValue(5_000_000n)),
      mkUtxo(0x80, 6, VK_USER, mkValue(150_000_000n)),
      mkUtxo(0x80, 7, VK_USER, mkValue(40_000_000n)),
    ];
    const adapter = makeAdapter([seed, colAdmin, colMgr, colSettler, colUser, colKeeper, uSyncFunds, uDepFunds]);

    // 1. Genesis (Tier-2 ManagedVault, initial EpochOpen epochId: 0n) + initial SyncDeposit (100 ADA)
    const v = await deployManagedEpochVault(adapter, "Epoch.Genesis(Managed)", seed, colAdmin);
    const t1 = NOW_MS + 10_000n;
    const depInit = await runSyncDepositAda(
      adapter, "Epoch.InitSyncDeposit", v.cfg, v.cfgUtxo.ref, v.stateUtxo, v.state, v.shareKey,
      100_000_000n, uSyncFunds, colUser, t1,
      { envelope: await signMode2(v.cfg.vaultId, 0n, t1, t1 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF },
    );
    let stateUtxo = depInit.stateUtxo;
    let state = depInit.state;

    // 2. Allocate 70 ADA into ADAPTER_A (leaving 30 ADA idle < 80B share redemption!)
    const slot1: PositionSlot = {
      slotId: "aa".repeat(32), adapterHash: ADAPTER_A.hash, deployedPrincipal: 70_000_000n, deadlinePosixMs: NOW_MS + 1_000_000n,
    };
    const allocOut = await verifyAndExec(
      adapter, "Epoch.Allocate",
      buildAllocateTx({
        config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, adapterHash: ADAPTER_A.hash,
        adapterRefScript: ADAPTER_A_REF, amount: 70_000_000n, newSlot: slot1, adapterOutputAddress: ADAPTER_A_ADDR,
        auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 20_000n),
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, ADAPTER_A.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [ADAPTER_A.hash],
        expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    stateUtxo = allocOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.idleAssets, 30_000_000n);
    assert.equal(state.managed!.strategyNonce, 1n);

    // 3. Submit AsyncDeposit (20 ADA, epochId: 0n) + AsyncRedeem (80% of shares, allowPartialFill: true, epochId: 0n)
    const depOffered = 20_000_000n;
    const redOffered = (depInit.minted * 4n) / 5n; // ~80% of shares (~80 ADA value)
    const reqDeadline = NOW_MS + 10_000_000n;
    const { produced: depSubOut } = await execRaw(
      adapter, "Epoch.SubmitDeposit",
      buildSubmitRequestTx({
        config: v.cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: VK_USER,
        deadlinePosixMs: reqDeadline, kind: "DepositExactGross", offered: depOffered, minimumOutput: 1n,
        receiver: VK_USER, deliveryMode: "FundedClaim", carryLovelace: 2_500_000n, settlerFee: 500_000n,
        allowPartialFill: false, epochId: 0n, userInputs: [uDepFunds], globalRefs: GLOBAL_REFS,
      }),
    );
    const depItem: BatchRequestItem = { requestUtxo: depSubOut[0]!, request: decodeRequestDatum(depSubOut[0]!.datum!) };

    const { produced: redSubOut } = await execRaw(
      adapter, "Epoch.SubmitRedeem",
      buildSubmitRequestTx({
        config: v.cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: VK_USER,
        deadlinePosixMs: reqDeadline, kind: "RedeemExactShares", offered: redOffered, minimumOutput: 70_000_000n,
        receiver: VK_USER, deliveryMode: "FundedClaim", carryLovelace: 4_000_000n, settlerFee: 1_000_000n,
        allowPartialFill: true, epochId: 0n, userInputs: [depInit.shareUtxo], globalRefs: GLOBAL_REFS,
      }),
    );
    const redItem: BatchRequestItem = { requestUtxo: redSubOut[0]!, request: decodeRequestDatum(redSubOut[0]!.datum!) };

    // 4. buildSealEpochTx (EpochOpen -> EpochSealed) — verify epoch state transition invariants
    const tSeal = NOW_MS + 30_000n;
    const sealOut = await verifyAndExec(
      adapter, "Epoch.SealEpoch(Managed)",
      buildSealEpochTx({
        config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
        sealedDeposits: depOffered, sealedRedemptions: redOffered,
        auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tSeal),
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
        epochLogicScriptHash: EPOCH_LOGIC_HASH,
        expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    assert.ok(sealOut.checks.includes("epoch_logic_redeemer_verified"));
    stateUtxo = sealOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochSealed");
    const sealedSeq = state.epoch!.sealedSequence!;

    // 5. buildBeginRealizingTx (EpochSealed -> EpochRealizing) — verify epoch state transition invariants
    const tReal = NOW_MS + 40_000n;
    const realOut = await verifyAndExec(
      adapter, "Epoch.BeginRealizing",
      buildBeginRealizingTx({
        config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
        auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tReal),
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
        epochLogicScriptHash: EPOCH_LOGIC_HASH,
        expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    assert.ok(realOut.checks.includes("epoch_logic_redeemer_verified"));
    stateUtxo = realOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochRealizing");

    // 6. buildUnwindTx (partial unwind returning 20 ADA -> idle=50 ADA, deployed=50 ADA, strategyNonce=2n!)
    const slot1After: PositionSlot = { ...slot1, deployedPrincipal: 50_000_000n };
    const unwindOut = await verifyAndExec(
      adapter, "Epoch.UnwindDuringRealizing",
      buildUnwindTx({
        config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, adapterHash: ADAPTER_A.hash,
        adapterRefScript: ADAPTER_A_REF, returnedAssets: 20_000_000n, closedSlotId: slot1.slotId,
        newOrUpdatedSlot: slot1After, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 50_000n),
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, ADAPTER_A.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [ADAPTER_A.hash],
        expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    stateUtxo = unwindOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.idleAssets, 50_000_000n);
    assert.equal(state.managed!.strategyNonce, 2n);

    // 7. Mode 3 EpochAttested ValuationEnvelope (post-unwind strategyNonce=2n) -> buildLockEpochReadyTx (fill 1/2)
    const tLock = NOW_MS + 60_000n;
    const mode3Env = await signMode3(v.cfg.vaultId, 0n, sealedSeq, 2n, tLock, tLock + 60_000n, 50_000_000n, 0n);
    const lockOut = await verifyAndExec(
      adapter, "Epoch.LockEpochReady(ManagedMode3)",
      buildLockEpochReadyTx({
        config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
        exitLiquidity: 40_000_000n, fillNum: 1n, fillDen: 2n,
        valuation: { envelope: mode3Env, refScript: PULL_ORACLE_REF },
        auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tLock),
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH, PULL_ORACLE.hash],
        epochLogicScriptHash: EPOCH_LOGIC_HASH,
        valuationValidatorScriptHash: PULL_ORACLE.hash,
        expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    assert.ok(lockOut.checks.includes("epoch_logic_redeemer_verified"));
    assert.ok(lockOut.checks.includes("valuation_envelope_verified"));
    stateUtxo = lockOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochReady");
    assert.equal(state.epoch!.fillNumerator, 1n);
    assert.equal(state.epoch!.fillDenominator, 2n);

    // 8. buildSettleBatchTx in EpochReady: full-fill AsyncDeposit + pro-rata partial-fill AsyncRedeem
    const tSettle = NOW_MS + 70_000n;
    const settlePlan = buildSettleBatchTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      items: [depItem, redItem], settlerRewardAddress: VK_SETTLER,
      settlerSigners: [KP_SETTLER!.vkh], ...win(tSettle),
    });
    const deltaS = decodeStateDatum(settlePlan.outputs[0]!.datum!).economicSupply - state.economicSupply;
    const settleOut = await verifyAndExec(
      adapter, "Epoch.SettleBatch(CIP68,1Dep+1PartialRed)",
      settlePlan, colSettler,
      {
        userCredentials: [VK_SETTLER.paymentCredential],
        allowedWithdrawZeroScripts: [EPOCH_BATCH_LOGIC_HASH],
        batchLogicScriptHash: EPOCH_BATCH_LOGIC_HASH,
        expectedMint: deltaS !== 0n ? { [v.shareKey]: deltaS } : {},
        allowedSigners: [KP_SETTLER!.vkh],
      },
    );
    assert.ok(settleOut.checks.includes("batch_logic_entries_ordered"));
    stateUtxo = settleOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.settledDeposits, depOffered);
    assert.equal(state.epoch!.settledRedemptions, redOffered);

    // Verify exact remainder RequestDatum & both ClaimDatums emitted!
    const remUtxo = settleOut.produced.find((u) => u.address.paymentCredential.hash === REQUEST_GUARD_HASH);
    assert.ok(remUtxo, "Expected continuation remainder RequestDatum output");
    const remDatum = decodeRequestDatum(remUtxo.datum!);
    const expectedSplit = calcPartialFillSplit({
      offered: redOffered, minimumOutput: 70_000_000n, carryLovelace: 4_000_000n, settlerFee: 1_000_000n,
      fillNumerator: 1n, fillDenominator: 2n, minPartialRemainder: 0n,
    });
    assert.equal(remDatum.economicBody.epochId, 1n);
    assert.equal(remDatum.economicBody.offered, expectedSplit.remainder);
    assert.equal(remDatum.economicBody.minimumOutput, expectedSplit.remainderMinOut);
    assert.equal(remDatum.economicBody.carryLovelace, expectedSplit.minCarryRem);
    assert.equal(remDatum.economicBody.settlerFee, expectedSplit.settlerFeeRem);
    assert.equal(remDatum.economicBody.allowPartialFill, true);

    const claimUtxos = settleOut.produced.filter((u) => u.address.paymentCredential.hash === CLAIM_SCRIPT_HASH);
    assert.equal(claimUtxos.length, 2, "Expected 2 ClaimDatum outputs (deposit shares + partial redeem ADA)");

    // 9. buildCompleteEpochTx (EpochReady -> EpochOpen, epochId: 1n, permissionless full drain!)
    const tComp = NOW_MS + 80_000n;
    const compOut = await verifyAndExec(
      adapter, "Epoch.CompleteEpoch(FullDrain)",
      buildCompleteEpochTx({ config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, ...win(tComp) }),
      colKeeper,
      {
        userCredentials: [VK_KEEPER.paymentCredential],
        allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
        epochLogicScriptHash: EPOCH_LOGIC_HASH,
        expectedMint: {}, allowedSigners: [],
      },
    );
    assert.ok(compOut.checks.includes("epoch_logic_redeemer_verified"));
    const finalState = decodeStateDatum(compOut.produced[0]!.datum!);
    assert.equal(finalState.epoch!.phase, "EpochOpen");
    assert.equal(finalState.epoch!.epochId, 1n);

    // 10. buildDeliverClaimsTx delivering both claims!
    const { produced: delivered } = await execRaw(
      adapter, "Epoch.DeliverClaims(CIP68,2)",
      buildDeliverClaimsTx({
        claimScriptHash: CLAIM_SCRIPT_HASH,
        items: claimUtxos.map((cu) => ({ claimUtxo: cu, receiver: VK_USER })),
        globalRefs: GLOBAL_REFS,
      }),
      colKeeper,
    );
    assert.equal(delivered.length, 2);
  });
});

// ============================================================================
// Suite 2: CIP-113 Regulated Share Tier-2 4-Output Partial-Fill Split
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 2: CIP-113 Regulated Share Tier-2 4-Output Partial-Fill Split", () => {
  it("executes a CIP-113 regulated-share partial redemption emitting Claim, ClaimEscrow, remainder Request, and remainder RequestEscrow with settlement conservation", async () => {
    const [seed, colAdmin, colSettler, colUser, colKeeper, uSyncFunds] = [
      mkUtxo(0x90, 0, VK_ADMIN, mkValue(25_000_000n)),
      mkUtxo(0x90, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0x90, 2, VK_SETTLER, mkValue(5_000_000n)),
      mkUtxo(0x90, 3, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0x90, 4, VK_KEEPER, mkValue(5_000_000n)),
      mkUtxo(0x90, 5, PLB_USER, mkValue(15_000_000n, { [USDM_KEY]: 100_000_000n })),
    ];
    const adapter = makeAdapter([seed, colAdmin, colSettler, colUser, colKeeper, uSyncFunds]);

    const vs = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vs.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();
    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };

    const preset = cvsPresets.asyncVault({
      networkDomain: NET_DOMAIN, underlying: USDM_ASSET, underlyingCip113: RIG.cip113.protocol,
      shareLabel: "epUSDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy, protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash, transferValidator: RIG.cip113.transferValidator,
      },
      modules: EPOCH_MODS, admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, feeRecipient: PLB_FEE,
      entryBps: 0n, exitBps: 25n, maxBatch: 8, enableSyncFallback: true,
      allowlistedSettlers: [{ kind: "Key", vkh: KP_SETTLER!.vkh }],
      enableProRataEpoch: true, epochDrainTimeoutMs: 3_600_000n, maxRequestTtlMs: 86_400_000n,
    });

    const { produced: genOut } = await execRaw(
      adapter, "Epoch.Genesis(CIP113)",
      buildInitializeVaultTx({
        vaultId: vs.hash, seedUtxo: seed, terms: preset.terms, modules: preset.modules, governance: preset.governance,
        atomicRegistryInsert: true, cip113: cip113Ctx, ...win(NOW_MS),
      }),
      colAdmin,
    );
    const cfgUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(cfgUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    let custodyUtxo = genOut[2]!;
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);
    const custodyAddr = companionCustodyAddress(RIG.cip113.protocol.programmableLogicBase, cfg.vaultId);

    // 1. Seed 100 USDM via SyncDeposit so user holds CIP-113 programmable shares
    const { produced: syncOut } = await execRaw(
      adapter, "Epoch.Cip113SeedDeposit",
      buildSyncTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
        op: { kind: "Deposit", grossAssets: 100_000_000n, minShares: 1n },
        receiver: PLB_USER, userInputs: [uSyncFunds], companionCustodyInputs: [custodyUtxo],
        cip113: cip113Ctx, ...win(NOW_MS + 10_000n),
      }),
      colUser,
    );
    stateUtxo = syncOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const userShareUtxo = syncOut[1]!;
    custodyUtxo = syncOut.find(
      (u) => u.address.paymentCredential.hash === custodyAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === custodyAddr.stakeCredential!.credential.hash,
    )!;
    const redOffered = userShareUtxo.value.assets[shareKey]! / 2n; // 50% of supply

    // 2. Submit CIP-113 RedeemExactShares (allowPartialFill: true, FundedClaim, epochId: 0n)
    const { produced: subOut } = await execRaw(
      adapter, "Epoch.Cip113SubmitRedeem",
      buildSubmitRequestTx({
        config: cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: PLB_USER,
        deadlinePosixMs: NOW_MS + 10_000_000n, kind: "RedeemExactShares", offered: redOffered, minimumOutput: 40_000_000n,
        receiver: PLB_USER, deliveryMode: "FundedClaim", carryLovelace: 6_000_000n, settlerFee: 1_000_000n,
        escrowLovelace: 2_000_000n, allowPartialFill: true, epochId: 0n,
        userInputs: [userShareUtxo], cip113: cip113Ctx, globalRefs: GLOBAL_REFS,
      }),
      colUser,
    );
    const reqUtxo = subOut[0]!;
    const reqEscrowUtxo = subOut[1]!;

    // 3. SealEpoch -> LockEpochReady (DirectCustody, partial fill 1/2, exitLiquidity = 25M < idle 100M)
    const { produced: sealOut } = await execRaw(
      adapter, "Epoch.SealEpoch(DirectCustody,CIP113)",
      buildSealEpochTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
        sealedDeposits: 0n, sealedRedemptions: redOffered,
        auth: { kind: "Key", vkh: KP_SETTLER!.vkh }, cip113: cip113Ctx, ...win(NOW_MS + 20_000n),
      }),
      colSettler,
    );
    stateUtxo = sealOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const { produced: lockOut } = await execRaw(
      adapter, "Epoch.LockEpochReady(DirectCustody,CIP113)",
      buildLockEpochReadyTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
        exitLiquidity: 25_000_000n, fillNum: 1n, fillDen: 2n,
        auth: { kind: "Key", vkh: KP_SETTLER!.vkh }, cip113: cip113Ctx, ...win(NOW_MS + 30_000n),
      }),
      colSettler,
    );
    stateUtxo = lockOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // 4. SettleBatch (EpochReady) -> 4-output partial-fill split + request_guard SettlementConservation!
    const settlePlan = buildSettleBatchTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      items: [{
        requestUtxo: reqUtxo, request: decodeRequestDatum(reqUtxo.datum!),
        pairedEscrowUtxo: reqEscrowUtxo, topupLovelace: 1_000_000n,
      }],
      settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh],
      companionCustodyInputs: [custodyUtxo], cip113: cip113Ctx, ...win(NOW_MS + 40_000n),
    });
    const deltaS = decodeStateDatum(settlePlan.outputs[0]!.datum!).economicSupply - state.economicSupply;
    const settleOut = await verifyAndExec(
      adapter, "Epoch.SettleBatch(CIP113,1PartialRed,4Out)",
      settlePlan, colSettler,
      {
        userCredentials: [VK_SETTLER.paymentCredential],
        allowedWithdrawZeroScripts: [
          EPOCH_BATCH_LOGIC_HASH, REQUEST_GUARD_HASH, cfg.vaultId, issuanceScript.hash,
          RIG.cip113.protocol.programmableLogicGlobal, RIG.cip113.transferValidator,
        ],
        batchLogicScriptHash: EPOCH_BATCH_LOGIC_HASH,
        expectedMint: { [shareKey]: deltaS },
        allowedSigners: [KP_SETTLER!.vkh],
      },
    );
    assert.ok(settleOut.checks.includes("batch_logic_entries_ordered"));
    stateUtxo = settleOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // Verify ALL 4 split outputs!
    const claimEscrowAddr = claimEscrowAddress(RIG.cip113.protocol.programmableLogicBase, CLAIM_SCRIPT_HASH);
    const reqEscrowAddr = requestEscrowAddress(RIG.cip113.protocol.programmableLogicBase, REQUEST_GUARD_HASH);

    const claimUtxo = settleOut.produced.find((u) => u.address.paymentCredential.hash === CLAIM_SCRIPT_HASH)!;
    const claimEscrowUtxo = settleOut.produced.find(
      (u) => u.address.paymentCredential.hash === claimEscrowAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === claimEscrowAddr.stakeCredential!.credential.hash,
    )!;
    const remReqIdx = settleOut.produced.findIndex((u) => u.address.paymentCredential.hash === REQUEST_GUARD_HASH);
    const remReqUtxo = settleOut.produced[remReqIdx]!;
    const remEscrowUtxo = settleOut.produced.find(
      (u) => u.address.paymentCredential.hash === reqEscrowAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === reqEscrowAddr.stakeCredential!.credential.hash,
    )!;
    assert.ok(claimUtxo && claimEscrowUtxo && remReqUtxo && remEscrowUtxo, "All 4 CIP-113 split outputs must exist");

    const claimDatum = decodeClaimDatum(claimUtxo.datum!);
    const claimEscDatum = decodeClaimEscrowDatum(claimEscrowUtxo.datum!);
    const remReqDatum = decodeRequestDatum(remReqUtxo.datum!);
    const remEscDatum = decodeRequestEscrowDatum(remEscrowUtxo.datum!);

    assert.equal(claimEscDatum.claimOutputIndex, settleOut.produced.indexOf(claimUtxo));
    assert.equal(claimEscrowUtxo.value.assets[USDM_KEY], claimDatum.economicQuantity);
    assert.equal(remReqDatum.economicBody.epochId, 1n);
    assert.equal(remEscDatum.pairOutputIndex, remReqIdx);
    assert.equal(remEscrowUtxo.value.assets[shareKey], remReqDatum.economicBody.offered);

    // 5. CompleteEpoch + DeliverClaims (CIP-113 Claim + ClaimEscrow)
    await execRaw(
      adapter, "Epoch.CompleteEpoch(CIP113)",
      buildCompleteEpochTx({ config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, cip113: cip113Ctx, ...win(NOW_MS + 50_000n) }),
      colKeeper,
    );
    const { produced: delOut } = await execRaw(
      adapter, "Epoch.DeliverClaims(CIP113,1)",
      buildDeliverClaimsTx({
        claimScriptHash: CLAIM_SCRIPT_HASH,
        items: [{ claimUtxo, pairedEscrowUtxo: claimEscrowUtxo, receiver: PLB_USER }],
        cip113Protocol: RIG.cip113.protocol, cip113Asset: RIG.cip113.underlyingContext(), globalRefs: GLOBAL_REFS,
      }),
      colKeeper,
    );
    assert.equal(delOut[0]!.value.assets[USDM_KEY], claimDatum.economicQuantity);
  });
});

// ============================================================================
// Suite 3: Recovery, Timeouts & Negative Real-UPLC Rejections
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 3: Recovery, Timeouts & Negative UPLC Rejections", () => {
  it("executes AbortEpoch (Impaired authorized, post-TTL permissionless, Insolvent permissionless) and CompleteEpoch timeouts (drain-timeout authorized, post-TTL permissionless)", async () => {
    const [seed, colAdmin, colMgr, colUser, colKeeper, uFunds] = [
      mkUtxo(0xa0, 0, VK_ADMIN, mkValue(20_000_000n)),
      mkUtxo(0xa0, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0xa0, 2, VK_MANAGER, mkValue(5_000_000n)),
      mkUtxo(0xa0, 3, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0xa0, 4, VK_KEEPER, mkValue(5_000_000n)),
      mkUtxo(0xa0, 5, VK_USER, mkValue(150_000_000n)),
    ];
    const adapter = makeAdapter([seed, colAdmin, colMgr, colUser, colKeeper, uFunds]);

    const v = await deployManagedEpochVault(adapter, "EpochRec.Genesis", seed, colAdmin, {
      entryBps: 0n, exitBps: 25n, managementBps: 0n, ticker: "erADA",
    });
    const t1 = NOW_MS + 10_000n;
    const dep = await runSyncDepositAda(
      adapter, "EpochRec.SyncDeposit", v.cfg, v.cfgUtxo.ref, v.stateUtxo, v.state, v.shareKey,
      100_000_000n, uFunds, colUser, t1,
      { envelope: await signMode2(v.cfg.vaultId, 0n, t1, t1 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF },
    );
    let stateUtxo = dep.stateUtxo;
    let state = dep.state;

    // 1. Authorized AbortEpoch on Impaired && totalSealedDeposits > 0n
    const t2 = NOW_MS + 20_000n;
    const seal1 = await execRaw(adapter, "EpochRec.Seal1", buildSealEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 10_000_000n, sealedRedemptions: 0n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(t2),
    }), colMgr);
    stateUtxo = seal1.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const impOut = await execRaw(adapter, "EpochRec.SetImpaired", buildSetHealthTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, newHealth: { kind: "Impaired" },
      auth: { kind: "Key", vkh: KP_ADMIN!.vkh }, ...win(NOW_MS + 30_000n),
    }), colAdmin);
    stateUtxo = impOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const abortImp = await verifyAndExec(adapter, "Epoch.AbortEpoch(ImpairedAuth)", buildAbortEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 40_000n),
    }), colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential], allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
      epochLogicScriptHash: EPOCH_LOGIC_HASH, expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
    });
    assert.ok(abortImp.checks.includes("epoch_logic_redeemer_verified"));
    stateUtxo = abortImp.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochOpen");
    assert.equal(state.epoch!.epochId, 1n);

    // Re-anchor Healthy before next epochs
    const tHealthy = NOW_MS + 50_000n;
    const healthyOut = await execRaw(adapter, "EpochRec.SetHealthy", buildSetHealthTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, newHealth: { kind: "Healthy" },
      auth: { kind: "Key", vkh: KP_ADMIN!.vkh },
      valuation: { envelope: await signMode2(v.cfg.vaultId, 0n, tHealthy, tHealthy + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF },
      ...win(tHealthy),
    }), colAdmin);
    stateUtxo = healthyOut.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    // 2. Permissionless AbortEpoch post-maxRequestTtlMs (NO manager/admin signer!)
    const tSeal2 = NOW_MS + 60_000n;
    const seal2 = await execRaw(adapter, "EpochRec.Seal2", buildSealEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 5_000_000n, sealedRedemptions: 0n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tSeal2),
    }), colMgr);
    stateUtxo = seal2.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const tPostTtl = tSeal2 + v.cfg.terms.maxRequestTtlMs + 10_000n;
    const abortTtl = await verifyAndExec(adapter, "Epoch.AbortEpoch(PostTtlPerm)", buildAbortEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, ...win(tPostTtl),
    }), colKeeper, {
      userCredentials: [VK_KEEPER.paymentCredential], allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
      epochLogicScriptHash: EPOCH_LOGIC_HASH, expectedMint: {}, allowedSigners: [],
    });
    stateUtxo = abortTtl.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochOpen");
    assert.equal(state.epoch!.epochId, 2n);

    // 3. Authorized post-epochDrainTimeoutMs CompleteEpoch (un-drained!)
    const tSeal3 = tPostTtl + 100_000n;
    const seal3 = await execRaw(adapter, "EpochRec.Seal3", buildSealEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 5_000_000n, sealedRedemptions: 0n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tSeal3),
    }), colMgr);
    stateUtxo = seal3.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const tLock3 = tSeal3 + 10_000n;
    const lock3 = await execRaw(adapter, "EpochRec.Lock3", buildLockEpochReadyTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, exitLiquidity: 0n, fillNum: 1n, fillDen: 1n,
      valuation: { envelope: await signMode3(v.cfg.vaultId, 2n, state.epoch!.sealedSequence!, 0n, tLock3, tLock3 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tLock3),
    }), colMgr);
    stateUtxo = lock3.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const tDrainTo = tLock3 + v.cfg.terms.epochDrainTimeoutMs + 10_000n;
    const compDrain = await verifyAndExec(adapter, "Epoch.CompleteEpoch(DrainTimeoutAuth)", buildCompleteEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tDrainTo),
    }), colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential], allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
      epochLogicScriptHash: EPOCH_LOGIC_HASH, expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
    });
    stateUtxo = compDrain.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochOpen");
    assert.equal(state.epoch!.epochId, 3n);

    // 4. Permissionless post-TTL CompleteEpoch (un-drained, NO manager/admin signer!)
    const tSeal4 = tDrainTo + 100_000n;
    const seal4 = await execRaw(adapter, "EpochRec.Seal4", buildSealEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 5_000_000n, sealedRedemptions: 0n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tSeal4),
    }), colMgr);
    stateUtxo = seal4.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const tLock4 = tSeal4 + 10_000n;
    const lock4 = await execRaw(adapter, "EpochRec.Lock4", buildLockEpochReadyTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, exitLiquidity: 0n, fillNum: 1n, fillDen: 1n,
      valuation: { envelope: await signMode3(v.cfg.vaultId, 3n, state.epoch!.sealedSequence!, 0n, tLock4, tLock4 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tLock4),
    }), colMgr);
    stateUtxo = lock4.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const tCompTtl = tSeal4 + v.cfg.terms.maxRequestTtlMs + 10_000n;
    const compTtl = await verifyAndExec(adapter, "Epoch.CompleteEpoch(PostTtlPerm)", buildCompleteEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, ...win(tCompTtl),
    }), colKeeper, {
      userCredentials: [VK_KEEPER.paymentCredential], allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
      epochLogicScriptHash: EPOCH_LOGIC_HASH, expectedMint: {}, allowedSigners: [],
    });
    stateUtxo = compTtl.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.epoch!.phase, "EpochOpen");
    assert.equal(state.epoch!.epochId, 4n);

    // 5. Permissionless AbortEpoch on Insolvent (trip Insolvent via CheckpointNAV, then permissionless AbortEpoch!)
    const tSeal5 = tCompTtl + 100_000n;
    const seal5 = await execRaw(adapter, "EpochRec.Seal5", buildSealEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 0n, sealedRedemptions: dep.minted / 2n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tSeal5),
    }), colMgr);
    stateUtxo = seal5.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);

    const tIns = tSeal5 + 10_000n;
    const cpIns = await execRaw(adapter, "EpochRec.TripInsolvent", buildCheckpointNavTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      valuation: { envelope: await signMode3(v.cfg.vaultId, 4n, state.epoch!.sealedSequence!, 0n, tIns, tIns + 60_000n, 0n, 150_000_000n), refScript: PULL_ORACLE_REF },
      ...win(tIns),
    }), colKeeper);
    stateUtxo = cpIns.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.health.kind, "Insolvent");

    const abortIns = await verifyAndExec(adapter, "Epoch.AbortEpoch(InsolventPerm)", buildAbortEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, ...win(tIns + 10_000n),
    }), colKeeper, {
      userCredentials: [VK_KEEPER.paymentCredential], allowedWithdrawZeroScripts: [EPOCH_LOGIC_HASH],
      epochLogicScriptHash: EPOCH_LOGIC_HASH, expectedMint: {}, allowedSigners: [],
    });
    const afterIns = decodeStateDatum(abortIns.produced[0]!.datum!);
    assert.equal(afterIns.epoch!.phase, "EpochOpen");
    assert.equal(afterIns.epoch!.epochId, 5n);
  });

  it("rejects stale Mode 3 strategy nonces, Mode 2 valuations on LockEpochReady, non-full-drain exit liquidity equal to pre-epoch equity, tampered remainder epoch IDs, and disallowed partial fills in real UPLC", async () => {
    const [seed, colAdmin, colMgr, colSettler, colUser, uFunds] = [
      mkUtxo(0xb0, 0, VK_ADMIN, mkValue(20_000_000n)),
      mkUtxo(0xb0, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0xb0, 2, VK_MANAGER, mkValue(5_000_000n)),
      mkUtxo(0xb0, 3, VK_SETTLER, mkValue(5_000_000n)),
      mkUtxo(0xb0, 4, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0xb0, 5, VK_USER, mkValue(150_000_000n)),
    ];
    const adapter = makeAdapter([seed, colAdmin, colMgr, colSettler, colUser, uFunds]);
    const v = await deployManagedEpochVault(adapter, "EpochNeg.Genesis", seed, colAdmin, {
      entryBps: 0n, exitBps: 25n, managementBps: 0n, ticker: "enADA",
    });

    const t1 = NOW_MS + 10_000n;
    const dep = await runSyncDepositAda(
      adapter, "EpochNeg.SyncDeposit", v.cfg, v.cfgUtxo.ref, v.stateUtxo, v.state, v.shareKey,
      100_000_000n, uFunds, colUser, t1,
      { envelope: await signMode2(v.cfg.vaultId, 0n, t1, t1 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF },
    );
    let stateUtxo = dep.stateUtxo;
    let state = dep.state;

    // Allocate 20 ADA then Unwind 20 ADA so strategyNonce == 2n and idle == 100 ADA == E_pre
    const slot1: PositionSlot = { slotId: "bb".repeat(32), adapterHash: ADAPTER_A.hash, deployedPrincipal: 20_000_000n, deadlinePosixMs: NOW_MS + 1_000_000n };
    let out = await execRaw(adapter, "EpochNeg.Alloc", buildAllocateTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF,
      amount: 20_000_000n, newSlot: slot1, adapterOutputAddress: ADAPTER_A_ADDR, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 20_000n),
    }), colMgr);
    stateUtxo = out.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);

    out = await execRaw(adapter, "EpochNeg.Unwind", buildUnwindTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF,
      returnedAssets: 20_000_000n, closedSlotId: slot1.slotId, newOrUpdatedSlot: null, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 30_000n),
    }), colMgr);
    stateUtxo = out.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.managed!.strategyNonce, 2n);
    assert.equal(state.idleAssets, 100_000_000n);

    // Submit 2 redemption requests: one with allowPartialFill=true, one with allowPartialFill=false
    const slice1 = mkUtxo(0xb1, 0, VK_USER, mkValue(5_000_000n, { [v.shareKey]: dep.minted / 4n }));
    const slice2 = mkUtxo(0xb1, 1, VK_USER, mkValue(5_000_000n, { [v.shareKey]: dep.minted / 4n }));
    adapter.registerUtxos([slice1, slice2]);
    const reqAllow = (await execRaw(adapter, "EpochNeg.SubAllow", buildSubmitRequestTx({
      config: v.cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: VK_USER,
      deadlinePosixMs: NOW_MS + 10_000_000n, kind: "RedeemExactShares", offered: dep.minted / 4n, minimumOutput: 1n,
      receiver: VK_USER, deliveryMode: "FundedClaim", carryLovelace: 4_000_000n, settlerFee: 1_000_000n,
      allowPartialFill: true, epochId: 0n, userInputs: [slice1], globalRefs: GLOBAL_REFS,
    }))).produced[0]!;
    const reqNoPf = (await execRaw(adapter, "EpochNeg.SubNoPf", buildSubmitRequestTx({
      config: v.cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: VK_USER,
      deadlinePosixMs: NOW_MS + 10_000_000n, kind: "RedeemExactShares", offered: dep.minted / 4n, minimumOutput: 1n,
      receiver: VK_USER, deliveryMode: "FundedClaim", carryLovelace: 4_000_000n, settlerFee: 1_000_000n,
      allowPartialFill: false, epochId: 0n, userInputs: [slice2], globalRefs: GLOBAL_REFS,
    }))).produced[0]!;

    // Seal half of supply
    const totalRed = (dep.minted / 4n) * 2n;
    out = await execRaw(adapter, "EpochNeg.Seal", buildSealEpochTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 0n, sealedRedemptions: totalRed, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 40_000n),
    }), colMgr);
    stateUtxo = out.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);
    const sealedSeq = state.epoch!.sealedSequence!;

    // Build baseline valid LockEpochReady (fill 1/2, exitLiquidity 30M < E_pre 100M)
    const tLock = NOW_MS + 50_000n;
    const validMode3 = await signMode3(v.cfg.vaultId, 0n, sealedSeq, 2n, tLock, tLock + 60_000n, 0n, 0n);
    const baseLock = buildLockEpochReadyTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state, exitLiquidity: 30_000_000n, fillNum: 1n, fillDen: 2n,
      valuation: { envelope: validMode3, refScript: PULL_ORACLE_REF },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(tLock),
    });
    const swapOracleEnv = (plan: TxPlan, env: ValuationEnvelope): TxPlan => ({
      ...plan,
      withdrawals: plan.withdrawals.map((w) =>
        w.credential.type === "Script" && w.credential.hash.toLowerCase() === PULL_ORACLE.hash.toLowerCase()
          ? { ...w, redeemer: encodeValuationEnvelope(env) } : w,
      ),
    });

    // Neg 1: Stale Mode 3 strategy_nonce (1n instead of 2n) — pull_oracle accepts, epoch_logic rejects!
    const staleMode3 = await signMode3(v.cfg.vaultId, 0n, sealedSeq, 1n, tLock, tLock + 60_000n, 0n, 0n);
    const stalePlan = swapOracleEnv(baseLock, staleMode3);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(stalePlan, colMgr)),
      `Withdraw[${withdrawIndexOf(stalePlan, EPOCH_LOGIC_HASH)}]`,
      "stale Mode 3 strategy_nonce",
    );

    // Neg 2: Mode 2 StrategyNonceExternal on LockEpochReady — pull_oracle accepts, epoch_logic rejects!
    const mode2Env = await signMode2(v.cfg.vaultId, 2n, tLock, tLock + 60_000n, 0n, 0n);
    const mode2Plan = swapOracleEnv(baseLock, mode2Env);
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(mode2Plan, colMgr)),
      `Withdraw[${withdrawIndexOf(mode2Plan, EPOCH_LOGIC_HASH)}]`,
      "Mode 2 StrategyNonceExternal on LockEpochReady",
    );

    // Neg 3: LockEpochReady violating exit_liquidity < E_pre when 4 full-drain conditions don't hold
    // (totalSealedRedemptions < s0 and exitBps = 25 > 0, tamper exitLiquidity = 100M == E_pre)
    const badLiqState = decodeStateDatum(baseLock.outputs[0]!.datum!);
    const badLiqPlan: TxPlan = {
      ...baseLock,
      outputs: [
        { ...baseLock.outputs[0]!, datum: encodeStateDatum({ ...badLiqState, epoch: { ...badLiqState.epoch!, realizedExitLiquidity: 100_000_000n } }) },
        ...baseLock.outputs.slice(1),
      ],
      withdrawals: baseLock.withdrawals.map((w) => {
        if (w.credential.type === "Script" && w.credential.hash.toLowerCase() === EPOCH_LOGIC_HASH.toLowerCase()) {
          const dec = decodeEpochLogicRedeemer(w.redeemer!);
          assert.equal(dec.action.kind, "LockEpochReady");
          return { ...w, redeemer: encodeEpochLogicRedeemer({ ...dec, action: { ...dec.action, exitLiquidity: 100_000_000n } }) };
        }
        return w;
      }),
    };
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(badLiqPlan, colMgr)),
      `Withdraw[${withdrawIndexOf(badLiqPlan, EPOCH_LOGIC_HASH)}]`,
      "LockEpochReady exit_liquidity == E_pre without full-drain",
    );

    // Execute valid LockEpochReady so we can test epoch_batch_logic negative rejections in EpochReady!
    out = await execRaw(adapter, "EpochNeg.LockValid", baseLock, colMgr);
    stateUtxo = out.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);

    // Neg 4: Partial-fill remainder epoch_id tampered (0n instead of ep.epoch_id + 1 = 1n)
    const tSet = NOW_MS + 60_000n;
    const validSettle = buildSettleBatchTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      items: [{ requestUtxo: reqAllow, request: decodeRequestDatum(reqAllow.datum!) }],
      settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh], ...win(tSet),
    });
    const remOutIdx = validSettle.outputs.findIndex((o) => o.address.paymentCredential.hash === REQUEST_GUARD_HASH);
    assert.ok(remOutIdx > 0);
    const remDec = decodeRequestDatum(validSettle.outputs[remOutIdx]!.datum!);
    const tamperedRemPlan: TxPlan = {
      ...validSettle,
      outputs: validSettle.outputs.map((o, idx) =>
        idx === remOutIdx
          ? { ...o, datum: encodeRequestDatum({ ...remDec, economicBody: { ...remDec.economicBody, epochId: 0n } }) }
          : o,
      ),
    };
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(tamperedRemPlan, colSettler)),
      `Withdraw[${withdrawIndexOf(tamperedRemPlan, EPOCH_BATCH_LOGIC_HASH)}]`,
      "partial-fill remainder epoch_id tampered != ep.epoch_id + 1",
    );

    // Neg 5: !allow_partial_fill redemption with fill_num < fill_den rejected by epoch_batch_logic
    // On-chain reqNoPf has allowPartialFill=false; pass allowPartialFill=true to builder so tx builds cleanly,
    // while UplcTxAdapter resolves the authoritative on-chain reqNoPf datum (allowPartialFill=false)!
    const noPfDecoded = decodeRequestDatum(reqNoPf.datum!);
    const noPfPlan = buildSettleBatchTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo, state,
      items: [{
        requestUtxo: reqNoPf,
        request: { ...noPfDecoded, economicBody: { ...noPfDecoded.economicBody, allowPartialFill: true } },
      }],
      settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh], ...win(tSet),
    });
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(noPfPlan, colSettler)),
      `Withdraw[${withdrawIndexOf(noPfPlan, EPOCH_BATCH_LOGIC_HASH)}]`,
      "!allow_partial_fill redemption with fill_num < fill_den",
    );
  });
});

// ============================================================================
// Suite 4: ExUnits Benchmarking — CIP-68 & CIP-113 Partial-Fill Batch Scaling
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Suite 4: Tier-2 Partial-Fill Batch ExUnits Benchmarking", () => {
  it("benchmarks CIP-68 partial-fill batches (1, 4, 6, 8, 10, 12) and identifies mainnet 14M mem ceiling", async () => {
    const [seed, colAdmin, colSettler, colUser, uSyncFunds] = [
      mkUtxo(0xc0, 0, VK_ADMIN, mkValue(20_000_000n)),
      mkUtxo(0xc0, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0xc0, 2, VK_SETTLER, mkValue(5_000_000n)),
      mkUtxo(0xc0, 3, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0xc0, 4, VK_USER, mkValue(600_000_000n)),
    ];
    const adapter = makeAdapter([seed, colAdmin, colSettler, colUser, uSyncFunds]);

    // DirectCustody Tier-2 CIP-68 vault for clean batch scaling measurement
    const vs = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.asyncVault({
      networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "bmADA", modules: EPOCH_MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, feeRecipient: VK_FEE, exitBps: 25n, maxBatch: 16,
      enableSyncFallback: true, allowlistedSettlers: [{ kind: "Key", vkh: KP_SETTLER!.vkh }],
      enableProRataEpoch: true, epochDrainTimeoutMs: 3_600_000n, maxRequestTtlMs: 86_400_000n,
    });
    const metadata = {
      name: "CVS bmADA", description: "Bench Tier-2", ticker: "bmADA", decimals: 6,
      logo: "ipfs://bmADA", vaultId: vs.hash, underlying: { kind: "Ada" as const }, factoryPolicy: null,
    };
    const { produced: genOut } = await execRaw(adapter, "EpochBench.Genesis68", buildInitializeVaultTx({
      vaultId: vs.hash, seedUtxo: seed, terms: preset.terms, modules: preset.modules, governance: preset.governance,
      metadata, ...win(NOW_MS),
    }), colAdmin);
    const cfgUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(cfgUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);

    const depOut = await runSyncDepositAda(adapter, "EpochBench.Seed68", cfg, cfgUtxo.ref, stateUtxo, state, shareKey, 500_000_000n, uSyncFunds, colUser, NOW_MS + 10_000n);
    stateUtxo = depOut.stateUtxo;
    state = depOut.state;

    const perReqShares = 10_000_000_000n; // ~10 ADA each
    const totalCount = 1 + 4 + 6 + 8 + 10 + 12;
    const allItems: BatchRequestItem[] = [];
    for (let i = 0; i < totalCount; i++) {
      const su = mkUtxo(0xc1 + Math.floor(i / 10), i % 10, VK_USER, mkValue(6_000_000n, { [shareKey]: perReqShares }));
      adapter.registerUtxo(su);
      const { produced } = await execRaw(adapter, `EpochBench.Sub68.${i}`, buildSubmitRequestTx({
        config: cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: VK_USER,
        deadlinePosixMs: NOW_MS + 10_000_000n, kind: "RedeemExactShares", offered: perReqShares, minimumOutput: 1n,
        receiver: VK_USER, deliveryMode: "FundedClaim", carryLovelace: 4_000_000n, settlerFee: 500_000n,
        allowPartialFill: true, epochId: 0n, userInputs: [su], globalRefs: GLOBAL_REFS,
      }));
      allItems.push({ requestUtxo: produced[0]!, request: decodeRequestDatum(produced[0]!.datum!) });
    }

    const totalSealedRed = perReqShares * BigInt(totalCount);
    const sealOut = await execRaw(adapter, "Epoch.SealEpoch(DirectCustody)", buildSealEpochTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 0n, sealedRedemptions: totalSealedRed,
      auth: { kind: "Key", vkh: KP_SETTLER!.vkh }, ...win(NOW_MS + 20_000n),
    }), colSettler);
    stateUtxo = sealOut.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);

    const lockOut = await execRaw(adapter, "Epoch.LockEpochReady(DirectCustody)", buildLockEpochReadyTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      exitLiquidity: 250_000_000n, fillNum: 1n, fillDen: 2n,
      auth: { kind: "Key", vkh: KP_SETTLER!.vkh }, ...win(NOW_MS + 30_000n),
    }), colSettler);
    stateUtxo = lockOut.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);

    let cursor = 0;
    for (const [kIdx, batchSize] of ([1, 4, 6, 8, 10] as const).entries()) {
      const slice = allItems.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      const out = await execRaw(
        adapter, `Epoch.SettleBatch(CIP68,${batchSize}PartialRed)`,
        buildSettleBatchTx({
          config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
          items: slice, settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh],
          ...win(NOW_MS + 40_000n + BigInt(kIdx) * 10_000n),
        }),
        colSettler,
      );
      stateUtxo = out.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);
    }

    // Measure 12-item CIP-68 partial-fill batch (exceeds mainnet 14M mem ceiling!)
    const slice12 = allItems.slice(cursor, cursor + 12);
    const plan12 = buildSettleBatchTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      items: slice12, settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh],
      ...win(NOW_MS + 100_000n),
    });
    try {
      await execRaw(adapter, "Epoch.SettleBatch(CIP68,12PartialRed)", plan12, colSettler);
    } catch (err) {
      assert.ok(err instanceof AikenUplcEvaluationError);
      assert.ok(err.record.totalMem > MAINNET_MAX_TX_EX_MEM, `Expected 12-item partial fill to only fail on 14M mem: ${err.message}`);
      BENCHMARKS.set("Epoch.SettleBatch(CIP68,12PartialRed,OVER_14M)", err.record);
    }
  });

  it("benchmarks CIP-113 4-output partial-fill batches of 2 to 5 items to identify the mainnet ExUnits ceiling", async () => {
    const [seed, colAdmin, colSettler, colUser, uSyncFunds] = [
      mkUtxo(0xd0, 0, VK_ADMIN, mkValue(25_000_000n)),
      mkUtxo(0xd0, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0xd0, 2, VK_SETTLER, mkValue(5_000_000n)),
      mkUtxo(0xd0, 3, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0xd0, 4, PLB_USER, mkValue(15_000_000n, { [USDM_KEY]: 400_000_000n })),
    ];
    const adapter = makeAdapter([seed, colAdmin, colSettler, colUser, uSyncFunds]);

    const vs = RIG.instantiateVaultMint(seed.ref);
    const issuanceScript = RIG.instantiateCip113Issuance(vs.hash);
    const issuanceRef = RIG.publishScriptRef(issuanceScript);
    adapter.syncRigRefUtxos();
    const cip113Ctx = {
      underlying: RIG.cip113.underlyingContext(),
      share: RIG.cip113.shareContext({ issuanceLogicRef: issuanceRef.ref }),
    };
    const preset = cvsPresets.asyncVault({
      networkDomain: NET_DOMAIN, underlying: USDM_ASSET, underlyingCip113: RIG.cip113.protocol,
      shareLabel: "b113USDM",
      cip113Shares: {
        sharePolicy: RIG.cip113.sharePolicy, protocol: RIG.cip113.protocol,
        issuanceLogic: issuanceScript.hash, transferValidator: RIG.cip113.transferValidator,
      },
      modules: EPOCH_MODS, admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, feeRecipient: PLB_FEE,
      exitBps: 25n, maxBatch: 8, enableSyncFallback: true,
      allowlistedSettlers: [{ kind: "Key", vkh: KP_SETTLER!.vkh }],
      enableProRataEpoch: true, epochDrainTimeoutMs: 3_600_000n, maxRequestTtlMs: 86_400_000n,
    });
    const { produced: genOut } = await execRaw(adapter, "EpochBench.Genesis113", buildInitializeVaultTx({
      vaultId: vs.hash, seedUtxo: seed, terms: preset.terms, modules: preset.modules, governance: preset.governance,
      atomicRegistryInsert: true, cip113: cip113Ctx, ...win(NOW_MS),
    }), colAdmin);
    const cfgUtxo = genOut[0]!;
    const cfg = decodeConfigDatum(cfgUtxo.datum!);
    let stateUtxo = genOut[1]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    let custodyUtxo = genOut[2]!;
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    const shareKey = assetKey(shareAsset.policy, shareAsset.name);
    const custodyAddr = companionCustodyAddress(RIG.cip113.protocol.programmableLogicBase, cfg.vaultId);

    const { produced: syncOut } = await execRaw(adapter, "EpochBench.Seed113", buildSyncTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      op: { kind: "Deposit", grossAssets: 400_000_000n, minShares: 1n },
      receiver: PLB_USER, userInputs: [uSyncFunds], companionCustodyInputs: [custodyUtxo],
      cip113: cip113Ctx, ...win(NOW_MS + 10_000n),
    }), colUser);
    stateUtxo = syncOut[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    custodyUtxo = syncOut.find(
      (u) => u.address.paymentCredential.hash === custodyAddr.paymentCredential.hash &&
        u.address.stakeCredential?.credential.hash === custodyAddr.stakeCredential!.credential.hash,
    )!;

    const perReqShares = 20_000_000_000n;
    const totalCount = 2 + 3 + 4 + 5;
    const items: BatchRequestItem[] = [];
    for (let i = 0; i < totalCount; i++) {
      const su = mkUtxo(0xd1 + Math.floor(i / 8), i % 8, PLB_USER, mkValue(12_000_000n, { [shareKey]: perReqShares }));
      adapter.registerUtxo(su);
      const { produced } = await execRaw(adapter, `EpochBench.Sub113.${i}`, buildSubmitRequestTx({
        config: cfg, controller: { kind: "Key", vkh: KP_USER!.vkh }, refundAddress: PLB_USER,
        deadlinePosixMs: NOW_MS + 10_000_000n, kind: "RedeemExactShares", offered: perReqShares, minimumOutput: 1n,
        receiver: PLB_USER, deliveryMode: "FundedClaim", carryLovelace: 6_000_000n, settlerFee: 500_000n,
        escrowLovelace: 2_000_000n, allowPartialFill: true, epochId: 0n,
        userInputs: [su], cip113: cip113Ctx, globalRefs: GLOBAL_REFS,
      }), colUser);
      items.push({
        requestUtxo: produced[0]!, request: decodeRequestDatum(produced[0]!.datum!),
        pairedEscrowUtxo: produced[1]!, topupLovelace: 1_000_000n,
      });
    }

    const sealedRed = perReqShares * BigInt(totalCount);
    const sealOut = await execRaw(adapter, "EpochBench.Seal113", buildSealEpochTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      sealedDeposits: 0n, sealedRedemptions: sealedRed,
      auth: { kind: "Key", vkh: KP_SETTLER!.vkh }, cip113: cip113Ctx, ...win(NOW_MS + 20_000n),
    }), colSettler);
    stateUtxo = sealOut.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);

    const gOutTotal = floorDiv((sealedRed / 2n) * (state.idleAssets + 1n), state.economicSupply + 1_000n);
    const exitLiq = gOutTotal - feeTotal(gOutTotal, 25n) + 1_000_000n;
    const lockOut = await execRaw(adapter, "EpochBench.Lock113", buildLockEpochReadyTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      exitLiquidity: exitLiq, fillNum: 1n, fillDen: 2n,
      auth: { kind: "Key", vkh: KP_SETTLER!.vkh }, cip113: cip113Ctx, ...win(NOW_MS + 30_000n),
    }), colSettler);
    stateUtxo = lockOut.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);

    let cursor = 0;
    for (const [kIdx, batchSize] of ([2, 3, 4] as const).entries()) {
      const slice = items.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      const out = await execRaw(adapter, `Epoch.SettleBatch(CIP113,${batchSize}PartialRed,${batchSize * 4}Out)`, buildSettleBatchTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, items: slice,
        settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh],
        companionCustodyInputs: [custodyUtxo], cip113: cip113Ctx, ...win(NOW_MS + 40_000n + BigInt(kIdx) * 10_000n),
      }), colSettler);
      stateUtxo = out.produced[0]!; state = decodeStateDatum(stateUtxo.datum!);
      custodyUtxo = out.produced.find(
        (u) => u.address.paymentCredential.hash === custodyAddr.paymentCredential.hash &&
          u.address.stakeCredential?.credential.hash === custodyAddr.stakeCredential!.credential.hash,
      )!;
    }

    // 5-item CIP-113 4-output partial-fill batch (check mainnet ceiling!)
    const plan5 = buildSettleBatchTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, items: items.slice(cursor, cursor + 5),
      settlerRewardAddress: VK_SETTLER, settlerSigners: [KP_SETTLER!.vkh],
      companionCustodyInputs: [custodyUtxo], cip113: cip113Ctx, ...win(NOW_MS + 80_000n),
    });
    try {
      await execRaw(adapter, "Epoch.SettleBatch(CIP113,5PartialRed,20Out)", plan5, colSettler);
    } catch (err) {
      assert.ok(err instanceof AikenUplcEvaluationError);
      assert.ok(err.record.totalMem > MAINNET_MAX_TX_EX_MEM, `Expected 5-item CIP-113 partial fill to only fail on 14M mem: ${err.message}`);
      BENCHMARKS.set("Epoch.SettleBatch(CIP113,5PartialRed,20Out,OVER_14M)", err.record);
    }
  });
});
