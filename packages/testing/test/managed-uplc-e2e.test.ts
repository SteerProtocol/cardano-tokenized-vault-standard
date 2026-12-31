import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
  TOKEN_CONFIG_HEX, TOKEN_STATE_HEX, convertToAssetsDown, hexToBytes, initialEpochState,
  pdBytes, pdConstr, pdInt, pdList, quoteRedeem,
  type Address, type ConfigDatum, type HealthState, type OutputReference, type PositionSlot, type StateDatum, type ValuationEnvelope,
} from "@cvs/core";
import {
  applyPullOracleValuation, applyUplcParams, decodeConfigDatum, decodeManagedLogicRedeemer, decodeStateDatum,
  encodeManagedLogicRedeemer, encodeStateDatum, encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS, addAssetToValue, assembleSignedValuationEnvelope, assetKey,
  buildAllocateTx, buildCheckpointNavTx, buildHarvestTx, buildInitializeVaultTx,
  buildMode1VovValuationEnvelope, buildRebalanceTx, buildSetHealthTx, buildSyncTx, buildUnwindTx,
  compareLedgerRewardAccount, computeNetworkDomain, createMockEd25519Keypair, cvsPresets,
  decodePullOracleEvidence, mkValue, refNftNameOf, shareAssetOf, verifySignedWitnessBinding,
  verifyWalletEffects, type CheckpointNavFeeClaimInput, type PortfolioNavClaim, type PullOracleSigner,
  type TxPlan, type Utxo, type ValuationTxInput, type WalletVerificationContext,
} from "@cvs/tx";
import {
  AikenUplcEvaluationError, CvsBlueprintRig, MAINNET_MAX_TX_BYTES, MAINNET_MAX_TX_EX_MEM,
  MAINNET_MAX_TX_EX_STEPS, UplcTxAdapter, makeAlwaysSucceedsV3Script, type UplcEvaluationRecord,
} from "@cvs/testing";

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const NOW_MS = 1_765_000_000_000n;
const NET_DOMAIN = computeNetworkDomain(1n);
const WRONG_DOMAIN = computeNetworkDomain(2n);

const RIG = new CvsBlueprintRig();
const MODS = RIG.modules;
const MANAGED_MODS = RIG.managedModuleSet;
const GLOBAL_REFS = RIG.globalRefScripts;
assert.ok(RIG.managedLogicHash && RIG.managedLogicRef && RIG.cvsVaultPricerHash && RIG.cvsVaultPricerRef);
const MANAGED_LOGIC_HASH = RIG.managedLogicHash;
const VOV_PRICER_HASH = RIG.cvsVaultPricerHash;
const VOV_PRICER_REF = RIG.cvsVaultPricerRef;

const [KP_ADMIN, KP_MANAGER, KP_USER, KP_FEE, KP_KEEPER, KP_ORC_0, KP_ORC_1, KP_ORC_2] = await Promise.all(
  Array.from({ length: 8 }, () => createMockEd25519Keypair()),
);
const ALL_KEYPAIRS = [KP_ADMIN!, KP_MANAGER!, KP_USER!, KP_FEE!, KP_KEEPER!];

const PULL_ORACLE = applyPullOracleValuation(RIG.blueprint, 2n, [KP_ORC_0!.vkeyHex, KP_ORC_1!.vkeyHex, KP_ORC_2!.vkeyHex]);
const PULL_ORACLE_REF = RIG.publishScriptRef(PULL_ORACLE).ref;
const ADAPTER_A = makeAlwaysSucceedsV3Script(101n);
const ADAPTER_B = makeAlwaysSucceedsV3Script(102n);
const BAD_ADAPTER = makeAlwaysSucceedsV3Script(103n);
const ADAPTER_A_REF = RIG.publishScriptRef(ADAPTER_A).ref;
const ADAPTER_B_REF = RIG.publishScriptRef(ADAPTER_B).ref;
const BAD_ADAPTER_REF = RIG.publishScriptRef(BAD_ADAPTER).ref;

const vkAddr = (vkh: string): Address => ({ paymentCredential: { type: "VerificationKey", hash: vkh }, stakeCredential: null });
const [VK_ADMIN, VK_MANAGER, VK_USER, VK_FEE, VK_KEEPER] = [KP_ADMIN!, KP_MANAGER!, KP_USER!, KP_FEE!, KP_KEEPER!].map((k) => vkAddr(k.vkh)) as [Address, Address, Address, Address, Address];
const ADAPTER_A_ADDR: Address = { paymentCredential: { type: "Script", hash: ADAPTER_A.hash }, stakeCredential: null };
const [ORC_0, ORC_1, ORC_2]: [PullOracleSigner, PullOracleSigner, PullOracleSigner] = [
  { signerIndex: 0, sign: (d) => KP_ORC_0!.sign(d) },
  { signerIndex: 1, sign: (d) => KP_ORC_1!.sign(d) },
  { signerIndex: 2, sign: (d) => KP_ORC_2!.sign(d) },
];

const mkUtxo = (tag: number, idx: number, address: Address, value: Utxo["value"], datum: Utxo["datum"] = null): Utxo => ({
  ref: { transactionId: tag.toString(16).padStart(2, "0").repeat(32), outputIndex: idx },
  address, value, datum, referenceScriptHash: null,
});
const makeAdapter = (utxos: readonly Utxo[]) =>
  new UplcTxAdapter({ rig: RIG, utxos, keypairs: ALL_KEYPAIRS, networkId: 0, slotConfig: SLOT_CFG, trackLedgerState: true });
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
  assert.ok(rec.totalMem <= MAINNET_MAX_TX_EX_MEM && rec.totalSteps <= MAINNET_MAX_TX_EX_STEPS && rec.txBytes <= MAINNET_MAX_TX_BYTES);
  BENCHMARKS.set(bench, rec);
  const approval = verifyWalletEffects(evaluated, ctx);
  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  await adapter.submitTx(signed);
  const produced = evaluated.plan.outputs.map((_, i) => adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: i })!);
  return { produced, checks: approval.verifiedChecks };
}

async function deployVault(adapter: UplcTxAdapter, bench: string, seed: Utxo, col: Utxo, preset: ReturnType<typeof cvsPresets.syncVault>, ticker = "vADA") {
  const vs = RIG.instantiateVaultMint(seed.ref);
  const metadata = { name: `CVS ${ticker}`, description: `CVS ${ticker} test vault`, ticker, decimals: 6, logo: `ipfs://${ticker}`, vaultId: vs.hash, underlying: { kind: "Ada" as const }, factoryPolicy: null };
  const plan = buildInitializeVaultTx({ vaultId: vs.hash, seedUtxo: seed, terms: preset.terms, modules: preset.modules, governance: preset.governance, metadata, ...win(NOW_MS) });
  const expectedMint: Record<string, bigint> = {
    [assetKey(vs.hash, TOKEN_CONFIG_HEX)]: 1n, [assetKey(vs.hash, TOKEN_STATE_HEX)]: 1n,
    [assetKey(vs.hash, refNftNameOf(preset.terms.shareProfile))]: 1n,
  };
  const { produced } = await verifyAndExec(adapter, bench, plan, col, { userCredentials: [col.address.paymentCredential], allowedWithdrawZeroScripts: [MODS.configGuard], expectedMint, allowedSigners: [] });
  const cfg = decodeConfigDatum(produced[0]!.datum!);
  const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
  assert.equal(shareAsset.kind, "NativeAsset");
  return { cfgUtxo: produced[0]!, cfg, stateUtxo: produced[1]!, state: decodeStateDatum(produced[1]!.datum!), shareAsset, shareKey: assetKey(shareAsset.policy, shareAsset.name) };
}

async function runSyncDeposit(
  adapter: UplcTxAdapter, bench: string, cfg: ConfigDatum, cfgRef: OutputReference, stateUtxo: Utxo, state: StateDatum,
  shareKey: string, grossAssets: bigint, userFunds: Utxo, col: Utxo, t: bigint, val?: { readonly hash: string; readonly input: ValuationTxInput },
) {
  const plan = buildSyncTx({ config: cfg, configRef: cfgRef, stateUtxo, state, op: { kind: "Deposit", grossAssets, minShares: 1n }, receiver: VK_USER, userInputs: [userFunds], ...(val ? { valuation: val.input } : {}), ...win(t) });
  const minted = decodeStateDatum(plan.outputs[0]!.datum!).economicSupply - state.economicSupply;
  const { produced, checks } = await verifyAndExec(adapter, bench, plan, col, {
    userCredentials: [VK_USER.paymentCredential], allowedWithdrawZeroScripts: val ? [MODS.syncLogic!, val.hash] : [MODS.syncLogic!],
    ...(val ? { valuationValidatorScriptHash: val.hash } : {}), expectedMint: { [shareKey]: minted }, allowedSigners: [],
  });
  if (val) assert.ok(checks.includes("valuation_envelope_verified"));
  return { stateUtxo: produced[0]!, state: decodeStateDatum(produced[0]!.datum!), shareUtxo: produced[1]!, minted };
}

async function execStrat(adapter: UplcTxAdapter, bench: string, plan: TxPlan, col: Utxo, adapters: readonly string[], allowedAdapters: readonly string[], signers: readonly string[], extraCreds: readonly Address["paymentCredential"][] = []) {
  const { produced, checks } = await verifyAndExec(adapter, bench, plan, col, {
    userCredentials: [col.address.paymentCredential, ...extraCreds], allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, ...adapters],
    managedLogicScriptHash: MANAGED_LOGIC_HASH, allowedAdapterScriptHashes: allowedAdapters, expectedMint: {}, allowedSigners: signers,
  });
  assert.ok(checks.includes("managed_logic_redeemer_verified"));
  return { stateUtxo: produced[0]!, state: decodeStateDatum(produced[0]!.datum!) };
}

async function runCheckpoint(
  adapter: UplcTxAdapter, bench: string, cfg: ConfigDatum, cfgRef: OutputReference, stateUtxo: Utxo, state: StateDatum,
  valHash: string, valuation: ValuationTxInput, t: bigint, col: Utxo,
  opts: { readonly signer?: string; readonly feeClaim?: CheckpointNavFeeClaimInput; readonly shareKey?: string } = {},
) {
  const plan = buildCheckpointNavTx({ config: cfg, configRef: cfgRef, stateUtxo, state, valuation, ...(opts.feeClaim ? { feeClaim: opts.feeClaim } : {}), ...(opts.signer ? { auth: { kind: "Key", vkh: opts.signer } } : {}), ...win(t) });
  const minted = decodeStateDatum(plan.outputs[0]!.datum!).economicSupply - state.economicSupply;
  const { produced, checks } = await verifyAndExec(adapter, bench, plan, col, {
    userCredentials: [col.address.paymentCredential], allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, valHash],
    managedLogicScriptHash: MANAGED_LOGIC_HASH, valuationValidatorScriptHash: valHash,
    expectedMint: minted > 0n && opts.shareKey ? { [opts.shareKey]: minted } : {}, allowedSigners: opts.signer ? [opts.signer] : [],
  });
  assert.ok(checks.includes("managed_logic_redeemer_verified") && checks.includes("valuation_envelope_verified"));
  return { stateUtxo: produced[0]!, state: decodeStateDatum(produced[0]!.datum!), minted };
}

async function runSetHealth(
  adapter: UplcTxAdapter, bench: string, cfg: ConfigDatum, cfgRef: OutputReference, stateUtxo: Utxo, state: StateDatum,
  newHealth: HealthState, t: bigint, col: Utxo, val?: { readonly hash: string; readonly input: ValuationTxInput },
) {
  const plan = buildSetHealthTx({ config: cfg, configRef: cfgRef, stateUtxo, state, newHealth, auth: { kind: "Key", vkh: KP_ADMIN!.vkh }, ...(val ? { valuation: val.input } : {}), ...win(t) });
  const { produced } = await verifyAndExec(adapter, bench, plan, col, {
    userCredentials: [col.address.paymentCredential], allowedWithdrawZeroScripts: val ? [MODS.adminLogic, val.hash] : [MODS.adminLogic],
    ...(val ? { valuationValidatorScriptHash: val.hash } : {}), expectedMint: {}, allowedSigners: [KP_ADMIN!.vkh],
  });
  return { stateUtxo: produced[0]!, state: decodeStateDatum(produced[0]!.datum!) };
}

const signMode2 = (
  vaultId: string, strategyNonce: bigint, validFrom: bigint, validTo: bigint, grossAssets: bigint, totalLiabilities: bigint,
  signers: readonly PullOracleSigner[] = [ORC_0, ORC_2], domain = NET_DOMAIN,
): Promise<ValuationEnvelope> =>
  assembleSignedValuationEnvelope({
    networkDomain: domain, signers,
    claims: [{ kind: "PortfolioNAV", vaultId, denomAsset: { kind: "Ada" }, basis: { kind: "StrategyNonceExternal", strategyNonce }, validity: { validFrom, validTo }, grossAssets, totalLiabilities, netEquity: grossAssets - totalLiabilities }],
  });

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

after(() => {
  if (process.env.BENCH_DUMP === "1") {
    const rows = [...BENCHMARKS.entries()].map(([name, r]) => ({
      name, redeemers: r.redeemers.length, mem: r.totalMem.toString(),
      memPct: `${((Number(r.totalMem) / Number(MAINNET_MAX_TX_EX_MEM)) * 100).toFixed(2)}%`,
      steps: r.totalSteps.toString(), stepsPct: `${((Number(r.totalSteps) / Number(MAINNET_MAX_TX_EX_STEPS)) * 100).toFixed(2)}%`, txBytes: r.txBytes,
    }));
    console.log("\n=== MANAGED_UPLC_BENCHMARKS_JSON ===\n" + JSON.stringify(rows, null, 2));
  }
});

// ============================================================================
// ManagedVault + Real pull_oracle_valuation (2-of-3) + managed_logic
// ============================================================================

describe("Real Plutus V3 UPLC E2E — ManagedVault + Pull-Oracle Full Lifecycle", () => {
  it("executes full ManagedVault lifecycle through real managed_logic + pull_oracle_valuation + admin_logic", async () => {
    const [seed, colAdmin, colMgr, colUser, colKeeper, userFunds] = [
      mkUtxo(0x40, 0, VK_ADMIN, mkValue(20_000_000n)), mkUtxo(0x40, 1, VK_ADMIN, mkValue(5_000_000n)),
      mkUtxo(0x40, 2, VK_MANAGER, mkValue(5_000_000n)), mkUtxo(0x40, 3, VK_USER, mkValue(5_000_000n)),
      mkUtxo(0x40, 4, VK_KEEPER, mkValue(5_000_000n)), mkUtxo(0x40, 5, VK_USER, mkValue(250_000_000n)),
    ];
    const adapter = makeAdapter([seed, colAdmin, colMgr, colUser, colKeeper, userFunds]);
    const allowedAdapters = [ADAPTER_A.hash, ADAPTER_B.hash];

    // 1. Genesis + 2. SyncDeposit (Mode 2, 2-of-3 Ed25519 committee)
    const preset = cvsPresets.managedVault({
      networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "mvADA", modules: MANAGED_MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, manager: { kind: "Key", vkh: KP_MANAGER!.vkh }, feeRecipient: VK_FEE,
      valuationValidator: PULL_ORACLE.hash, allowedAdapters, maxValuationAgeMs: 120_000n, maxNavDeviationBps: 500n,
      managementBps: 200n, performanceBps: 1_000n,
    });
    const { cfgUtxo, cfg, shareKey, ...init } = await deployVault(adapter, "Managed.Genesis", seed, colAdmin, preset, "mvADA");
    const t1 = NOW_MS + 10_000n;
    let cur = await runSyncDeposit(
      adapter, "Managed.SyncDeposit(Mode2)", cfg, cfgUtxo.ref, init.stateUtxo, init.state, shareKey, 100_000_000n,
      userFunds, colUser, t1, { hash: PULL_ORACLE.hash, input: { envelope: await signMode2(cfg.vaultId, 0n, t1, t1 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF } },
    );

    // 3. Allocate (Tier-2 PositionSlot + deadline + addedStorageLovelace)
    const slot1: PositionSlot = { slotId: "11".repeat(32), adapterHash: ADAPTER_A.hash, deployedPrincipal: 60_000_000n, deadlinePosixMs: NOW_MS + 500_000n };
    cur = { ...cur, ...(await execStrat(adapter, "Managed.Allocate", buildAllocateTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: cur.stateUtxo, state: cur.state, adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF,
      amount: 60_000_000n, newSlot: slot1, adapterOutputAddress: ADAPTER_A_ADDR, addedStorageLovelace: 1_000_000n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 20_000n),
    }), colMgr, [ADAPTER_A.hash], allowedAdapters, [KP_MANAGER!.vkh])) };
    assert.equal(cur.state.storageLovelace, 3_000_000n);

    // 4. Harvest (isNewYield: true) — deployedValue > 0 preserves navAnchor unchanged
    const preHarvestAnchorNum = cur.state.managed!.navAnchorNum;
    const preHarvestAnchorDen = cur.state.managed!.navAnchorDen;
    cur = { ...cur, ...(await execStrat(adapter, "Managed.Harvest(NewYield)", buildHarvestTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: cur.stateUtxo, state: cur.state, adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF,
      harvestedAssets: 4_000_000n, isNewYield: true, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 30_000n),
    }), colMgr, [ADAPTER_A.hash], allowedAdapters, [KP_MANAGER!.vkh])) };
    assert.equal(cur.state.managed!.navAnchorNum, preHarvestAnchorNum);
    assert.equal(cur.state.managed!.navAnchorDen, preHarvestAnchorDen);

    // 5. Rebalance (cross-adapter adapterA -> adapterB, both withdrawn-zero)
    const slot2: PositionSlot = { slotId: "22".repeat(32), adapterHash: ADAPTER_B.hash, deployedPrincipal: 60_000_000n, deadlinePosixMs: NOW_MS + 500_000n };
    cur = { ...cur, ...(await execStrat(adapter, "Managed.Rebalance(CrossAdapter)", buildRebalanceTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: cur.stateUtxo, state: cur.state, adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF,
      closedSlotId: slot1.slotId, newSlot: slot2, destAdapterRefScript: ADAPTER_B_REF, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 40_000n),
    }), colMgr, [ADAPTER_A.hash, ADAPTER_B.hash], allowedAdapters, [KP_MANAGER!.vkh])) };
    assert.equal(cur.state.managed!.positionSlots[0]!.adapterHash, ADAPTER_B.hash);

    // 6a. Unwind (partial) + 6b. Permissionless post-deadline recovery (NO manager signature!)
    const slot2Part: PositionSlot = { ...slot2, deployedPrincipal: 25_000_000n };
    cur = { ...cur, ...(await execStrat(adapter, "Managed.Unwind(Partial)", buildUnwindTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: cur.stateUtxo, state: cur.state, adapterHash: ADAPTER_B.hash, adapterRefScript: ADAPTER_B_REF,
      returnedAssets: 35_000_000n, closedSlotId: slot2.slotId, newOrUpdatedSlot: slot2Part, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(NOW_MS + 50_000n),
    }), colMgr, [ADAPTER_B.hash], allowedAdapters, [KP_MANAGER!.vkh])) };

    cur = { ...cur, ...(await execStrat(adapter, "Managed.Unwind(PostDeadline)", buildUnwindTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: cur.stateUtxo, state: cur.state, adapterHash: ADAPTER_B.hash, adapterRefScript: ADAPTER_B_REF,
      returnedAssets: 25_000_000n, closedSlotId: slot2Part.slotId, newOrUpdatedSlot: null, ...win(NOW_MS + 500_000n),
    }), colKeeper, [ADAPTER_B.hash], allowedAdapters, [])) };
    assert.equal(cur.state.managed!.positionSlots.length, 0);
    assert.equal(cur.state.managed!.strategyNonce, 5n);

    // 7a. CheckpointNAV Routine (ClaimUnderlying) + 7b. ClaimFeeShares (real CIP-68 share mint!)
    const t7 = NOW_MS + 86_400_000n;
    const cp1 = await runCheckpoint(adapter, "Managed.CheckpointNAV(ClaimCash)", cfg, cfgUtxo.ref, cur.stateUtxo, cur.state, PULL_ORACLE.hash,
      { envelope: await signMode2(cfg.vaultId, 5n, t7, t7 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF }, t7, colMgr,
      { signer: KP_MANAGER!.vkh, feeClaim: { mode: "ClaimUnderlying", amount: 200_000n } });
    assert.equal(cp1.state.idleAssets, 103_800_000n);

    const t8 = t7 + 120_000n;
    const cp2 = await runCheckpoint(adapter, "Managed.CheckpointNAV(ClaimShares)", cfg, cfgUtxo.ref, cp1.stateUtxo, cp1.state, PULL_ORACLE.hash,
      { envelope: await signMode2(cfg.vaultId, 5n, t8, t8 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF }, t8, colMgr,
      { signer: KP_MANAGER!.vkh, feeClaim: { mode: "ClaimFeeShares", amount: 100_000n }, shareKey });
    assert.ok(cp2.minted > 0n);

    // 8. Permissionless Circuit-Breaker Trip (Healthy -> Impaired) + 9. Admin SetHealth(Healthy) Re-anchor
    const t9 = t8 + 120_000n;
    const cpCb = await runCheckpoint(adapter, "Managed.CheckpointNAV(CircuitBreaker)", cfg, cfgUtxo.ref, cp2.stateUtxo, cp2.state, PULL_ORACLE.hash,
      { envelope: await signMode2(cfg.vaultId, 5n, t9, t9 + 60_000n, 0n, 20_000_000n), refScript: PULL_ORACLE_REF }, t9, colKeeper);
    assert.equal(cpCb.state.health.kind, "Impaired");
    assert.equal(cpCb.state.managed!.deployedValue, cp2.state.managed!.deployedValue);
    assert.equal(cpCb.state.managed!.liabilities, cp2.state.managed!.liabilities);
    assert.equal(cpCb.state.managed!.liabilities, 0n);

    const t10 = t9 + 120_000n;
    const sh = await runSetHealth(adapter, "Managed.SetHealth(HealthyReanchor)", cfg, cfgUtxo.ref, cpCb.stateUtxo, cpCb.state, { kind: "Healthy" }, t10, colAdmin,
      { hash: PULL_ORACLE.hash, input: { envelope: await signMode2(cfg.vaultId, 5n, t10, t10 + 60_000n, 0n, 20_000_000n), refScript: PULL_ORACLE_REF } });
    assert.equal(sh.state.health.kind, "Healthy");

    // 10. Mode 3 EpochAttested CheckpointNAV on EpochSealed state
    const t11 = t10 + 120_000n;
    const sealedState: StateDatum = { ...sh.state, epoch: { ...initialEpochState(), epochId: 7n, phase: "EpochSealed", sealedAt: t10, sealedSequence: sh.state.sequence } };
    const sealedUtxo = mkUtxo(0x55, 0, sh.stateUtxo.address, sh.stateUtxo.value, encodeStateDatum(sealedState));
    adapter.registerUtxo(sealedUtxo);
    const mode3Claim: PortfolioNavClaim = {
      kind: "PortfolioNAV", vaultId: cfg.vaultId, denomAsset: { kind: "Ada" },
      basis: { kind: "EpochAttested", epochId: 7n, sealedSeq: sh.state.sequence, strategyNonce: 5n },
      validity: { validFrom: t11, validTo: t11 + 60_000n }, grossAssets: 0n, totalLiabilities: 20_000_000n, netEquity: -20_000_000n,
    };
    const envMode3 = await assembleSignedValuationEnvelope({ networkDomain: NET_DOMAIN, claims: [mode3Claim], signers: [ORC_1, ORC_2] });
    await runCheckpoint(adapter, "Managed.CheckpointNAV(Mode3Epoch)", cfg, cfgUtxo.ref, sealedUtxo, sealedState, PULL_ORACLE.hash,
      { envelope: envMode3, refScript: PULL_ORACLE_REF }, t11, colMgr, { signer: KP_MANAGER!.vkh });

    // 11. Permissionless Insolvency (Healthy -> Insolvent)
    const t12 = t11 + 120_000n;
    const cpIns = await runCheckpoint(adapter, "Managed.CheckpointNAV(Insolvent)", cfg, cfgUtxo.ref, sh.stateUtxo, sh.state, PULL_ORACLE.hash,
      { envelope: await signMode2(cfg.vaultId, 5n, t12, t12 + 60_000n, 0n, 120_000_000n), refScript: PULL_ORACLE_REF }, t12, colKeeper);
    assert.equal(cpIns.state.health.kind, "Insolvent");
    assert.equal(cpIns.state.fees!.owedFees, 0n);
  });
});

// ============================================================================
// 1-tx Vault-of-Vaults (`cvs_vault_pricer.ak` Mode 1 AssetPrice + Vault-of-Vaults)
// ============================================================================

describe("Real Plutus V3 UPLC E2E — 1-tx Vault-of-Vaults (cvs_vault_pricer)", () => {
  it("prices Parent ManagedVault B holding Child DirectCustody Vault A shares across Healthy, Impaired, Closing, and Insolvent", async () => {
    const [seedC, seedP, colAdmin, colMgr, colUser] = [
      mkUtxo(0x60, 0, VK_ADMIN, mkValue(20_000_000n)), mkUtxo(0x60, 1, VK_ADMIN, mkValue(20_000_000n)),
      mkUtxo(0x60, 2, VK_ADMIN, mkValue(5_000_000n)), mkUtxo(0x60, 3, VK_MANAGER, mkValue(5_000_000n)), mkUtxo(0x60, 4, VK_USER, mkValue(5_000_000n)),
    ];
    const uFunds = [5, 6, 7].map((i) => mkUtxo(0x60, i, VK_USER, mkValue(150_000_000n)));
    const adapter = makeAdapter([seedC, seedP, colAdmin, colMgr, colUser, ...uFunds]);

    // 1. Deploy Child A (exitBps = 50 so Closing exit-fee waiver is proven on-chain!) & deposit 100 ADA
    const c = await deployVault(adapter, "VaultOfVaults.ChildGenesis", seedC, colAdmin, cvsPresets.syncVault({
      networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "cvADA", modules: MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, feeRecipient: VK_FEE, exitBps: 50n,
    }));
    const cDep = await runSyncDeposit(adapter, "VaultOfVaults.ChildDeposit", c.cfg, c.cfgUtxo.ref, c.stateUtxo, c.state, c.shareKey, 100_000_000n, uFunds[0]!, colUser, NOW_MS + 10_000n);
    let cStUtxo = cDep.stateUtxo;
    let cSt = cDep.state;

    // 2. Deploy Parent B (valuationValidator = cvs_vault_pricer), seed 100 ADA, Allocate 50 ADA -> 50B Child A shares
    const p = await deployVault(adapter, "VaultOfVaults.ParentGenesis", seedP, colAdmin, cvsPresets.managedVault({
      networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "pvADA", modules: MANAGED_MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, manager: { kind: "Key", vkh: KP_MANAGER!.vkh }, feeRecipient: VK_FEE,
      valuationValidator: VOV_PRICER_HASH, allowedAdapters: [ADAPTER_A.hash], maxValuationAgeMs: 120_000n,
      maxNavDeviationBps: 500n, managementBps: 0n, performanceBps: 0n,
    }));
    const t1 = NOW_MS + 20_000n;
    const initVovEnv = buildMode1VovValuationEnvelope({
      claims: [{ kind: "PortfolioNAV", vaultId: p.cfg.vaultId, denomAsset: { kind: "Ada" }, basis: { kind: "OnChainSnapshot", stateRef: p.stateUtxo.ref }, validity: { validFrom: t1, validTo: t1 + 60_000n }, grossAssets: 0n, totalLiabilities: 0n, netEquity: 0n }],
      childVaultIdsPerClaim: [[]],
    });
    const pInit = await runSyncDeposit(
      adapter, "VaultOfVaults.ParentInitDeposit", p.cfg, p.cfgUtxo.ref, p.stateUtxo, p.state, p.shareKey, 100_000_000n,
      uFunds[1]!, colUser, t1, { hash: VOV_PRICER_HASH, input: { envelope: initVovEnv, refScript: VOV_PRICER_REF } },
    );
    const heldShares = 50_000_000_000n;
    let pCur = await execStrat(adapter, "VaultOfVaults.ParentAllocateChildShares", buildAllocateTx({
      config: p.cfg, configRef: p.cfgUtxo.ref, stateUtxo: pInit.stateUtxo, state: pInit.state,
      adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF, amount: 50_000_000n, newSlot: null,
      adapterOutputAddress: ADAPTER_A_ADDR, stateReceiptDelta: { [c.shareKey]: heldShares },
      extraInputs: [cDep.shareUtxo],
      extraOutputs: [{ address: VK_USER, value: addAssetToValue(mkValue(2_000_000n), c.shareAsset, cDep.minted - heldShares), datum: null, referenceScriptHash: null }],
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, txLower: NOW_MS + 30_000n, txUpper: NOW_MS + 90_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    }), colMgr, [ADAPTER_A.hash], [ADAPTER_A.hash], [KP_MANAGER!.vkh], [VK_USER.paymentCredential]);

    const mkVovVal = (t: bigint, childVal: bigint, convVal: bigint, cRef: OutputReference): ValuationTxInput => ({
      refScript: VOV_PRICER_REF, oracleRefs: [c.cfgUtxo.ref, cRef],
      envelope: buildMode1VovValuationEnvelope({
        claims: [
          {
            kind: "AssetPrice", marketId: { kind: "NativeAsset", policy: c.cfg.vaultId, name: TOKEN_STATE_HEX },
            subjectAsset: c.shareAsset, denomAsset: { kind: "Ada" }, validity: { validFrom: t, validTo: t + 60_000n },
            assertions: [{ kind: "ConvertToAssets", sharesIn: heldShares, assetsOut: convVal }, { kind: "PreviewRedeem", sharesIn: heldShares, netOut: childVal }],
          },
          {
            kind: "PortfolioNAV", vaultId: p.cfg.vaultId, denomAsset: { kind: "Ada" },
            basis: { kind: "OnChainSnapshot", stateRef: pCur.stateUtxo.ref }, validity: { validFrom: t, validTo: t + 60_000n },
            grossAssets: pCur.state.idleAssets + childVal, totalLiabilities: 0n, netEquity: pCur.state.idleAssets + childVal,
          },
        ],
        childVaultIdsPerClaim: [[], [c.cfg.vaultId]],
      }),
    });

    // 3. Parent B 1-tx SyncDeposit & 4. 1-tx CheckpointNAV (Child A Healthy, exitBps = 50 -> 49,751,243 lovelace)
    const convHealthy = convertToAssetsDown(heldShares, cSt.idleAssets, cSt.economicSupply, 1n, 1_000n);
    const vAHealthy = quoteRedeem(cSt.idleAssets, cSt.economicSupply, 1n, 1_000n, 50n, heldShares).net;
    assert.equal(vAHealthy, 49_751_243n);
    const t3 = NOW_MS + 40_000n;
    pCur = await runSyncDeposit(adapter, "VaultOfVaults.ParentSyncDeposit(1tx)", p.cfg, p.cfgUtxo.ref, pCur.stateUtxo, pCur.state, p.shareKey, 20_000_000n,
      uFunds[2]!, colUser, t3, { hash: VOV_PRICER_HASH, input: mkVovVal(t3, vAHealthy, convHealthy, cStUtxo.ref) });

    const t4 = NOW_MS + 50_000n;
    pCur = await runCheckpoint(adapter, "VaultOfVaults.ParentCheckpointNAV(Healthy)", p.cfg, p.cfgUtxo.ref, pCur.stateUtxo, pCur.state, VOV_PRICER_HASH,
      mkVovVal(t4, vAHealthy, convHealthy, cStUtxo.ref), t4, colMgr, { signer: KP_MANAGER!.vkh });
    assert.equal(pCur.state.managed!.deployedValue, vAHealthy);

    // 5a. Child A Impaired -> priced via cvs_vault_pricer
    const t5 = NOW_MS + 60_000n;
    ({ stateUtxo: cStUtxo, state: cSt } = await runSetHealth(adapter, "VaultOfVaults.ChildSetImpaired", c.cfg, c.cfgUtxo.ref, cStUtxo, cSt, { kind: "Impaired" }, t5, colAdmin));
    pCur = await runCheckpoint(adapter, "VaultOfVaults.ParentCheckpointNAV(ChildImpaired)", p.cfg, p.cfgUtxo.ref, pCur.stateUtxo, pCur.state, VOV_PRICER_HASH,
      mkVovVal(t5, vAHealthy, convHealthy, cStUtxo.ref), t5, colMgr, { signer: KP_MANAGER!.vkh });

    // 5b. Child A Closing(insolvent: false) -> exit fee waived (exitBps = 0 => 50_000_000n!)
    const t6 = NOW_MS + 70_000n;
    ({ stateUtxo: cStUtxo, state: cSt } = await runSetHealth(adapter, "VaultOfVaults.ChildSetClosing", c.cfg, c.cfgUtxo.ref, cStUtxo, cSt, { kind: "Closing", closeAfter: t6 + 100_000_000n, insolvent: false }, t6, colAdmin));
    const vAClosing = quoteRedeem(cSt.idleAssets, cSt.economicSupply, 1n, 1_000n, 0n, heldShares).net;
    assert.equal(vAClosing, 50_000_000n);
    pCur = await runCheckpoint(adapter, "VaultOfVaults.ParentCheckpointNAV(ChildClosing)", p.cfg, p.cfgUtxo.ref, pCur.stateUtxo, pCur.state, VOV_PRICER_HASH,
      mkVovVal(t6, vAClosing, convHealthy, cStUtxo.ref), t6, colMgr, { signer: KP_MANAGER!.vkh });
    assert.equal(pCur.state.managed!.deployedValue, 50_000_000n);

    // 5c. Child A Insolvent -> WipeoutMode pro-rata pricing (40M idle * 50B / 100B = 20_000_000n)
    const t7 = NOW_MS + 80_000n;
    const childInsUtxo = mkUtxo(0x69, 0, cStUtxo.address, mkValue(42_000_000n, { [assetKey(c.cfg.vaultId, TOKEN_STATE_HEX)]: 1n }), encodeStateDatum({ ...cSt, idleAssets: 40_000_000n, health: { kind: "Insolvent" } }));
    adapter.registerUtxo(childInsUtxo);
    pCur = await runCheckpoint(adapter, "VaultOfVaults.ParentCheckpointNAV(ChildInsolvent)", p.cfg, p.cfgUtxo.ref, pCur.stateUtxo, pCur.state, VOV_PRICER_HASH,
      mkVovVal(t7, 20_000_000n, 20_000_000n, childInsUtxo.ref), t7, colAdmin, { signer: KP_ADMIN!.vkh });
    assert.equal(pCur.state.managed!.deployedValue, 20_000_000n);
  });
});

// ============================================================================
// Negative Tamper Real-UPLC Rejection Tests
// ============================================================================

describe("Real Plutus V3 UPLC E2E — Negative Tamper Real-UPLC Rejections", () => {
  it("rejects tampered signatures, duplicate signers, wrong network domains, non-allowlisted adapters, circuit-breaker breaches keeping Healthy status, impaired manager circuit-breaker bypasses, and duplicate committee public keys", async () => {
    const [seed, seedDup, colAdmin, colMgr, colUser, userFunds] = [
      mkUtxo(0x70, 0, VK_ADMIN, mkValue(20_000_000n)), mkUtxo(0x70, 5, VK_ADMIN, mkValue(20_000_000n)),
      mkUtxo(0x70, 1, VK_ADMIN, mkValue(5_000_000n)), mkUtxo(0x70, 2, VK_MANAGER, mkValue(5_000_000n)),
      mkUtxo(0x70, 3, VK_USER, mkValue(5_000_000n)), mkUtxo(0x70, 4, VK_USER, mkValue(150_000_000n)),
    ];
    const adapter = makeAdapter([seed, seedDup, colAdmin, colMgr, colUser, userFunds]);

    const v = await deployVault(adapter, "ManagedNeg.Genesis", seed, colAdmin, cvsPresets.managedVault({
      networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "nvADA", modules: MANAGED_MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, manager: { kind: "Key", vkh: KP_MANAGER!.vkh }, feeRecipient: VK_FEE,
      valuationValidator: PULL_ORACLE.hash, allowedAdapters: [ADAPTER_A.hash], maxValuationAgeMs: 120_000n,
      maxNavDeviationBps: 500n, managementBps: 100n, performanceBps: 0n,
    }));
    const t1 = NOW_MS + 10_000n;
    const dep = await runSyncDeposit(
      adapter, "ManagedNeg.Deposit", v.cfg, v.cfgUtxo.ref, v.stateUtxo, v.state, v.shareKey, 100_000_000n,
      userFunds, colUser, t1, { hash: PULL_ORACLE.hash, input: { envelope: await signMode2(v.cfg.vaultId, 0n, t1, t1 + 60_000n, 0n, 0n), refScript: PULL_ORACLE_REF } },
    );

    const t2 = NOW_MS + 30_000n;
    const validEnv = await signMode2(v.cfg.vaultId, 0n, t2, t2 + 60_000n, 0n, 0n);
    const baseCp = buildCheckpointNavTx({ config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo: dep.stateUtxo, state: dep.state, valuation: { envelope: validEnv, refScript: PULL_ORACLE_REF }, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(t2) });
    const swapOracleEnv = (plan: TxPlan, env: ValuationEnvelope): TxPlan => ({
      ...plan,
      withdrawals: plan.withdrawals.map((w) =>
        w.credential.type === "Script" && w.credential.hash.toLowerCase() === PULL_ORACLE.hash.toLowerCase() ? { ...w, redeemer: encodeValuationEnvelope(env) } : w,
      ),
    });

    // 1. Tampered Ed25519 signature | 2. Duplicate signer [0,0] | 3. Wrong network_domain
    const sigs = decodePullOracleEvidence(validEnv.evidence)[0]!;
    const sig0 = hexToBytes(sigs[0]!.signatureHex);
    const badSig0 = new Uint8Array(sig0);
    badSig0[0] = (badSig0[0] ?? 0) ^ 0xff;
    const sig2 = hexToBytes(sigs[1]!.signatureHex);
    const badSigPlan = swapOracleEnv(baseCp, { ...validEnv, evidence: pdList([pdList([pdConstr(0, [pdInt(0n), pdBytes(badSig0)]), pdConstr(0, [pdInt(2n), pdBytes(sig2)])])]) });
    await assertScriptRejected(() => adapter.buildAndEvaluate(addCollateral(badSigPlan, colMgr)), `Withdraw[${withdrawIndexOf(badSigPlan, PULL_ORACLE.hash)}]`, "tampered Ed25519 sig");

    const dupPlan = swapOracleEnv(baseCp, { ...validEnv, evidence: pdList([pdList([pdConstr(0, [pdInt(0n), pdBytes(sig0)]), pdConstr(0, [pdInt(0n), pdBytes(sig0)])])]) });
    await assertScriptRejected(() => adapter.buildAndEvaluate(addCollateral(dupPlan, colMgr)), `Withdraw[${withdrawIndexOf(dupPlan, PULL_ORACLE.hash)}]`, "duplicate signer [0,0]");

    const wrongDomPlan = swapOracleEnv(baseCp, await signMode2(v.cfg.vaultId, 0n, t2, t2 + 60_000n, 0n, 0n, [ORC_0, ORC_2], WRONG_DOMAIN));
    await assertScriptRejected(() => adapter.buildAndEvaluate(addCollateral(wrongDomPlan, colMgr)), `Withdraw[${withdrawIndexOf(wrongDomPlan, PULL_ORACLE.hash)}]`, "wrong network_domain");

    // 4. managed_logic Allocate with non-allowlisted adapter
    const validAlloc = buildAllocateTx({ config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo: dep.stateUtxo, state: dep.state, adapterHash: ADAPTER_A.hash, adapterRefScript: ADAPTER_A_REF, amount: 10_000_000n, newSlot: null, adapterOutputAddress: ADAPTER_A_ADDR, auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(t2) });
    const badAdapterPlan: TxPlan = {
      ...validAlloc,
      referenceInputs: validAlloc.referenceInputs.map((r) => (r.transactionId === ADAPTER_A_REF.transactionId && r.outputIndex === ADAPTER_A_REF.outputIndex ? BAD_ADAPTER_REF : r)),
      withdrawals: validAlloc.withdrawals.map((w) => {
        if (w.credential.type === "Script" && w.credential.hash.toLowerCase() === ADAPTER_A.hash.toLowerCase()) return { ...w, credential: { type: "Script" as const, hash: BAD_ADAPTER.hash } };
        if (w.credential.type === "Script" && w.credential.hash.toLowerCase() === MANAGED_LOGIC_HASH.toLowerCase()) {
          const dec = decodeManagedLogicRedeemer(w.redeemer!);
          assert.equal(dec.action.kind, "Allocate");
          return { ...w, redeemer: encodeManagedLogicRedeemer({ ...dec, action: { ...dec.action, adapterHash: BAD_ADAPTER.hash } }) };
        }
        return w;
      }),
    };
    await assertScriptRejected(() => adapter.buildAndEvaluate(addCollateral(badAdapterPlan, colMgr)), `Withdraw[${withdrawIndexOf(badAdapterPlan, MANAGED_LOGIC_HASH)}]`, "non-allowlisted adapter");

    // 5. managed_logic CheckpointNAV staying Healthy on CB_BREACH without admin signature
    const adminCbPlan = buildCheckpointNavTx({ config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo: dep.stateUtxo, state: dep.state, valuation: { envelope: await signMode2(v.cfg.vaultId, 0n, t2, t2 + 60_000n, 0n, 20_000_000n), refScript: PULL_ORACLE_REF }, auth: { kind: "Key", vkh: KP_ADMIN!.vkh }, ...win(t2) });
    const noAdminCbPlan: TxPlan = { ...adminCbPlan, requiredSigners: [KP_MANAGER!.vkh] };
    await assertScriptRejected(() => adapter.buildAndEvaluate(addCollateral(noAdminCbPlan, colMgr)), `Withdraw[${withdrawIndexOf(noAdminCbPlan, MANAGED_LOGIC_HASH)}]`, "CB_BREACH staying Healthy without admin");

    // 6. managed_logic CheckpointNAV in Impaired on CB_BREACH by manager (without admin)
    const impaired = await runCheckpoint(
      adapter, "ManagedNeg.TripImpaired", v.cfg, v.cfgUtxo.ref, dep.stateUtxo, dep.state,
      PULL_ORACLE.hash,
      { envelope: await signMode2(v.cfg.vaultId, 0n, t2, t2 + 60_000n, 0n, 20_000_000n), refScript: PULL_ORACLE_REF },
      t2, colUser,
    );
    assert.equal(impaired.state.health.kind, "Impaired");
    assert.equal(impaired.state.managed!.deployedValue, dep.state.managed!.deployedValue);
    assert.equal(impaired.state.managed!.liabilities, dep.state.managed!.liabilities);
    const t3 = t2 + 120_000n;
    const impairedAdminCbPlan = buildCheckpointNavTx({
      config: v.cfg, configRef: v.cfgUtxo.ref, stateUtxo: impaired.stateUtxo, state: impaired.state,
      valuation: { envelope: await signMode2(v.cfg.vaultId, 0n, t3, t3 + 60_000n, 0n, 20_000_000n), refScript: PULL_ORACLE_REF },
      auth: { kind: "Key", vkh: KP_ADMIN!.vkh }, ...win(t3),
    });
    const impairedMgrCbPlan: TxPlan = { ...impairedAdminCbPlan, requiredSigners: [KP_MANAGER!.vkh] };
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(impairedMgrCbPlan, colMgr)),
      `Withdraw[${withdrawIndexOf(impairedMgrCbPlan, MANAGED_LOGIC_HASH)}]`,
      "Impaired manager-only CheckpointNAV on CB_BREACH",
    );

    // 7. pull_oracle_valuation parameterized directly via raw applyUplcParams with duplicate pubkey [pk0, pk0]
    const pullOracleVal = RIG.blueprint.validators.get("pull_oracle_valuation.pull_oracle_valuation")!;
    const dupCommitteeOracle = applyUplcParams(pullOracleVal.compiledBytes, [
      pdInt(2n),
      pdList([pdBytes(hexToBytes(KP_ORC_0!.vkeyHex)), pdBytes(hexToBytes(KP_ORC_0!.vkeyHex))]),
    ]);
    const dupCommitteeRef = RIG.publishScriptRef(dupCommitteeOracle).ref;
    const dupV = await deployVault(adapter, "ManagedNeg.DupCommitteeGenesis", seedDup, colAdmin, cvsPresets.managedVault({
      networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "dvADA", modules: MANAGED_MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, manager: { kind: "Key", vkh: KP_MANAGER!.vkh }, feeRecipient: VK_FEE,
      valuationValidator: dupCommitteeOracle.hash, allowedAdapters: [ADAPTER_A.hash], maxValuationAgeMs: 120_000n,
      maxNavDeviationBps: 500n, managementBps: 0n, performanceBps: 0n,
    }), "dvADA");
    const dupEnv = await signMode2(dupV.cfg.vaultId, 0n, t3, t3 + 60_000n, 0n, 0n, [
      { signerIndex: 0, sign: (d) => KP_ORC_0!.sign(d) },
      { signerIndex: 1, sign: (d) => KP_ORC_0!.sign(d) },
    ]);
    const dupCommitteePlan = buildCheckpointNavTx({
      config: dupV.cfg, configRef: dupV.cfgUtxo.ref, stateUtxo: dupV.stateUtxo, state: dupV.state,
      valuation: { envelope: dupEnv, refScript: dupCommitteeRef },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, ...win(t3),
    });
    await assertScriptRejected(
      () => adapter.buildAndEvaluate(addCollateral(dupCommitteePlan, colMgr)),
      `Withdraw[${withdrawIndexOf(dupCommitteePlan, dupCommitteeOracle.hash)}]`,
      "duplicate pubkey committee [pk0, pk0]",
    );
  });
});
