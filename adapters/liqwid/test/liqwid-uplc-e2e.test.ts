import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import {
  TOKEN_CONFIG_HEX, TOKEN_STATE_HEX, bytesToHex, decodePlutusDataHex, encodePlutusDataHex,
  hexToBytes, pdInt, pdList,
  type Address, type ConfigDatum, type Hash28, type StateDatum, type ValuationEnvelope,
} from "@cvs/core";
import {
  decodeConfigDatum, decodeStateDatum, encodeStateDatum, encodeValuationEnvelope,
  hashPlutusV2Script, wrapCborByteString,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS, addAssetToValue, assetKey, buildCheckpointNavTx, buildInitializeVaultTx,
  buildSyncTx, compareLedgerRewardAccount, computeNetworkDomain, createMockEd25519Keypair,
  cvsPresets, decodeCardanoAddressHex, mkValue, refNftNameOf, shareAssetOf,
  verifySignedWitnessBinding, verifyWalletEffects,
  type TxPlan, type Utxo, type WalletVerificationContext,
} from "@cvs/tx";
import {
  AikenUplcEvaluationError, CvsBlueprintRig, MAINNET_MAX_TX_BYTES, MAINNET_MAX_TX_EX_MEM,
  MAINNET_MAX_TX_EX_STEPS, UplcTxAdapter, type UplcEvaluationRecord,
} from "@cvs/testing";
import {
  LIQWID_EMPTY_ASSET_NAME, LIQWID_V2_UNIT_REDEEMER, LiqwidDatumError,
  LiqwidInsufficientLiquidityError, LiqwidRegistryVerificationError, applyActionDelta,
  applyLiqwidAdapter, applyLiqwidScripts, buildLiqwidAllocateTx, buildLiqwidMode1ValuationEnvelope,
  buildLiqwidUnwindTx, calcQTokensForSupply, calcUnderlyingForRedeem, decodeLiqwidActionDatum,
  decodeLiqwidMarketConfig, decodeLiqwidMarketParams, decodeLiqwidMarketState,
  encodeLiqwidActionDatum, encodeLiqwidAdapterRedeemer, encodeLiqwidMarketConfig,
  extractLiqwidMarketScripts, fetchLiqwidMarketMetadata, fetchLiqwidRegistry,
  filterValidActionUtxos, loadDefaultLiqwidBlueprint, normalizeLiqwidMarketConfig,
  normalizePlutusV2CborHex, parseLiqwidRegistry, planLiqwidFullUnwind,
  selectActionUtxoForRedeem, verifyLiqwidRegistryEntry,
  type LiqwidMarketConfig,
} from "@cvs/adapter-liqwid";

interface CaptureUtxo {
  readonly address: string;
  readonly assets: readonly (readonly [string, string, string])[];
  readonly datum: string | null;
  readonly lovelace: number;
  readonly out_ref: readonly [string, number];
}
interface CaptureTx {
  readonly inputs: readonly CaptureUtxo[];
  readonly outputs: readonly CaptureUtxo[];
  readonly ref_inputs: readonly CaptureUtxo[];
}

const CAPTURES = JSON.parse(
  readFileSync(new URL("./fixtures/liqwid-captures.json", import.meta.url), "utf8"),
) as { readonly supply_ada: CaptureTx; readonly redeem_ada: CaptureTx };

const REF_SCRIPTS = JSON.parse(
  readFileSync(new URL("./fixtures/liqwid-reference-scripts.json", import.meta.url), "utf8"),
) as Record<string, { readonly ref_script: string; readonly ref_script_type: string }>;

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function decodeMainnetBech32(bech32: string): Address {
  const data = bech32.slice(bech32.lastIndexOf("1") + 1, -6);
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const ch of data) {
    const idx = BECH32_CHARSET.indexOf(ch);
    assert.ok(idx >= 0);
    acc = (acc << 5) | idx;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  const decoded = decodeCardanoAddressHex(bytesToHex(new Uint8Array(out)));
  assert.equal(decoded.networkId, 1);
  return decoded.address;
}

function captureToUtxo(c: CaptureUtxo): Utxo {
  const assets: Record<string, bigint> = {};
  for (const [pol, name, qty] of c.assets) assets[assetKey(pol.toLowerCase(), name.toLowerCase())] = BigInt(qty);
  return {
    ref: { transactionId: c.out_ref[0].toLowerCase(), outputIndex: c.out_ref[1] },
    address: decodeMainnetBech32(c.address),
    value: mkValue(BigInt(c.lovelace), assets),
    datum: c.datum ? decodePlutusDataHex(c.datum) : null,
    referenceScriptHash: null,
  };
}

// Real Mainnet ADA Market UTxOs & Plutus V2 Scripts loaded strictly from adapter fixtures
const SUPPLY_ACTION_UTXO = captureToUtxo(CAPTURES.supply_ada.inputs[1]!);
const SUPPLY_STATE_UTXO = captureToUtxo(CAPTURES.supply_ada.ref_inputs[1]!);
const SUPPLY_PARAMS_UTXO = captureToUtxo(CAPTURES.supply_ada.ref_inputs[2]!);
const REDEEM_STATE_UTXO = captureToUtxo(CAPTURES.redeem_ada.ref_inputs[0]!);
const ACTION_SCRIPT_CBOR = REF_SCRIPTS["70b23fa72b7da87997d971f916150e17fbe2c4adfc209123338e1060a8f1ea4b#0"]!.ref_script;
const QTOKEN_SCRIPT_CBOR = REF_SCRIPTS["fc08d1ad4c5c700008ab72e8ecb9d4f7e09bd0e6a172f77cd4d5135b823c2e96#1"]!.ref_script;
const SUPPLY_M_STATE = decodeLiqwidMarketState(SUPPLY_STATE_UTXO.datum!);
const SUPPLY_M_PARAMS = decodeLiqwidMarketParams(SUPPLY_PARAMS_UTXO.datum!);
const REDEEM_M_STATE = decodeLiqwidMarketState(REDEEM_STATE_UTXO.datum!);

const ADA_MARKET_CONFIG: LiqwidMarketConfig = {
  underlying: { kind: "Ada" },
  qtokenPolicy: hashPlutusV2Script(QTOKEN_SCRIPT_CBOR),
  actionTokenPolicy: "7807209cec9f79c9f6cf5bea2ab7826e6e46b6a7583a337b7e20fb36",
  stateScript: SUPPLY_STATE_UTXO.address.paymentCredential.hash,
  stateTokenPolicy: "5a3cb4f52fb3a00ab5abe62080618623811ccafab9c760d0b686e44c",
  paramsScript: SUPPLY_PARAMS_UTXO.address.paymentCredential.hash,
  paramsTokenPolicy: "24f51a8308b4e47b9d1438ec1e91da4ee063c38c704b530cba4adc5b",
};
const QADA_KEY = assetKey(ADA_MARKET_CONFIG.qtokenPolicy, LIQWID_EMPTY_ASSET_NAME);

// Real Plutus V2 + Plutus V3 Rig (`aiken tx simulate`)
const SLOT_CFG = CARDANO_SLOT_CONFIGS.mainnet;
const NET_DOMAIN = computeNetworkDomain(764824073n);
const RIG = new CvsBlueprintRig();
const MANAGED_MODS = RIG.managedModuleSet;
const GLOBAL_REFS = RIG.globalRefScripts;
assert.ok(RIG.managedLogicHash && RIG.managedLogicRef);
const MANAGED_LOGIC_HASH = RIG.managedLogicHash;

const LIQWID_BLUEPRINT = await loadDefaultLiqwidBlueprint();
const V2_ACTION_REF = RIG.publishV2ScriptRef(ACTION_SCRIPT_CBOR).ref;
const V2_QTOKEN_REF = RIG.publishV2ScriptRef(QTOKEN_SCRIPT_CBOR).ref;
const { adapter: LIQWID_ADAPTER, valuation: LIQWID_VALUATION } = applyLiqwidScripts(
  LIQWID_BLUEPRINT,
  ADA_MARKET_CONFIG,
  MANAGED_LOGIC_HASH,
);
const LIQWID_ADAPTER_REF = RIG.publishScriptRef(LIQWID_ADAPTER).ref;
const LIQWID_VALUATION_REF = RIG.publishScriptRef(LIQWID_VALUATION).ref;
const WRONG_ML_ADAPTER = applyLiqwidAdapter(LIQWID_BLUEPRINT, ADA_MARKET_CONFIG, "99".repeat(28));
const WRONG_ML_ADAPTER_REF = RIG.publishScriptRef(WRONG_ML_ADAPTER).ref;

const [KP_ADMIN, KP_MANAGER, KP_USER, KP_FEE] = await Promise.all(
  Array.from({ length: 4 }, () => createMockEd25519Keypair()),
);
const ALL_KEYPAIRS = [KP_ADMIN!, KP_MANAGER!, KP_USER!, KP_FEE!];
const vkAddr = (vkh: Hash28): Address => ({ paymentCredential: { type: "VerificationKey", hash: vkh }, stakeCredential: null });
const [VK_ADMIN, VK_MANAGER, VK_USER, VK_FEE] = ALL_KEYPAIRS.map((k) => vkAddr(k.vkh)) as [Address, Address, Address, Address];

const mkUtxo = (tag: number, idx: number, address: Address, value: Utxo["value"], datum: Utxo["datum"] = null): Utxo => ({
  ref: { transactionId: tag.toString(16).padStart(2, "0").repeat(32), outputIndex: idx },
  address, value, datum, referenceScriptHash: null,
});
const makeAdapter = (utxos: readonly Utxo[]) =>
  new UplcTxAdapter({
    rig: RIG, utxos: [SUPPLY_STATE_UTXO, SUPPLY_PARAMS_UTXO, REDEEM_STATE_UTXO, ...utxos],
    keypairs: ALL_KEYPAIRS, networkId: 1, slotConfig: SLOT_CFG, trackLedgerState: true,
    registeredStakeCredentials: [LIQWID_ADAPTER.hash, WRONG_ML_ADAPTER.hash, LIQWID_VALUATION.hash, MANAGED_LOGIC_HASH, RIG.modules.syncLogic!, RIG.modules.configGuard],
  });
const addCollateral = (plan: TxPlan, col: Utxo): TxPlan => ({
  ...plan, collateralInputs: [col], totalCollateral: 1_000_000n,
  collateralReturn: { address: col.address, value: mkValue(col.value.lovelace - 1_000_000n), datum: null, referenceScriptHash: null },
});
const withdrawIndexOf = (plan: TxPlan, scriptHash: Hash28): number => {
  const sorted = plan.withdrawals.map((w) => ({ w, networkId: 1 as const, credential: w.credential })).sort(compareLedgerRewardAccount);
  const idx = sorted.findIndex((e) => e.credential.type === "Script" && e.credential.hash.toLowerCase() === scriptHash.toLowerCase());
  assert.ok(idx >= 0, `withdrawIndexOf: ${scriptHash} not found`);
  return idx;
};

const BENCHMARKS = new Map<string, UplcEvaluationRecord>();

async function verifyAndExec(adapter: UplcTxAdapter, bench: string, plan: TxPlan, col: Utxo, ctx: WalletVerificationContext) {
  const evaluated = await adapter.buildAndEvaluate(addCollateral(plan, col));
  const rec = adapter.evaluations[adapter.evaluations.length - 1]!;
  assert.equal(rec.accepted, true, `Expected UPLC acceptance for ${bench}`);
  assert.ok(rec.totalMem > 0n && rec.totalSteps > 0n);
  assert.ok(rec.totalMem <= MAINNET_MAX_TX_EX_MEM && rec.totalSteps <= MAINNET_MAX_TX_EX_STEPS && rec.txBytes <= MAINNET_MAX_TX_BYTES);
  BENCHMARKS.set(bench, rec);
  const approval = verifyWalletEffects(evaluated, { ...ctx, networkId: 1 });
  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  await adapter.submitTx(signed);
  const produced = evaluated.plan.outputs.map((_, i) => adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: i })!);
  return { produced, rec };
}

const INFRA_ERR_RE = /(EPERM|ENOENT|ETIMEDOUT|spawnSync|Failed to parse|Unexpected non-array|Mainnet budget exceeded|Missing resolved UTxO|Missing script|DisjointRefInputs)/i;
async function assertUplcRejected(fn: () => Promise<unknown>, desc: string, expectedMarker?: string): Promise<void> {
  let caught: unknown;
  try { await fn(); } catch (err) { caught = err; }
  assert.ok(caught instanceof AikenUplcEvaluationError, `${desc}: expected AikenUplcEvaluationError, got ${String(caught)}`);
  const stderr = caught.record.stderr ?? "";
  const errMsg = caught.record.error ?? "";
  assert.ok(!INFRA_ERR_RE.test(errMsg) && !INFRA_ERR_RE.test(stderr), `${desc}: infra error:\n${errMsg}\n${stderr}`);
  assert.match(stderr, /Error\s+failed script execution/i, `${desc}: missing script failure:\n${stderr}`);
  if (expectedMarker) {
    assert.ok(stderr.includes(expectedMarker), `${desc}: expected "${expectedMarker}" in stderr:\n${stderr}`);
  }
}

async function bootstrapAllocatedVault(tag: number, labelPrefix: string, depositLovelace = 250_000_000n) {
  const t0 = SUPPLY_M_STATE.lastBatchMs + 10_000n;
  const [seed, colAdmin, colMgr, colUser, userFunds1, userFunds2] = [
    mkUtxo(tag, 0, VK_ADMIN, mkValue(20_000_000n)), mkUtxo(tag, 1, VK_ADMIN, mkValue(5_000_000n)),
    mkUtxo(tag, 2, VK_MANAGER, mkValue(5_000_000n)), mkUtxo(tag, 3, VK_USER, mkValue(5_000_000n)),
    mkUtxo(tag, 4, VK_USER, mkValue(depositLovelace + 50_000_000n)), mkUtxo(tag, 5, VK_USER, mkValue(100_000_000n)),
  ];
  const adapter = makeAdapter([SUPPLY_ACTION_UTXO, seed, colAdmin, colMgr, colUser, userFunds1, userFunds2]);
  const vs = RIG.instantiateVaultMint(seed.ref);
  const preset = cvsPresets.managedVault({
    networkDomain: NET_DOMAIN, underlying: { kind: "Ada" }, shareLabel: "lqADA", modules: MANAGED_MODS,
    admin: { kind: "Key", vkh: KP_ADMIN!.vkh }, manager: { kind: "Key", vkh: KP_MANAGER!.vkh }, feeRecipient: VK_FEE,
    valuationValidator: LIQWID_VALUATION.hash, allowedAdapters: [LIQWID_ADAPTER.hash],
    maxValuationAgeMs: 120_000n, maxNavDeviationBps: 500n, managementBps: 0n, performanceBps: 0n,
  });
  const genPlan = buildInitializeVaultTx({
    vaultId: vs.hash, seedUtxo: seed, terms: preset.terms, modules: preset.modules, governance: preset.governance,
    metadata: { name: "CVS Liqwid ADA", description: "Isolated Liqwid V2 Vault", ticker: "lqADA", decimals: 6, logo: "ipfs://lqADA", vaultId: vs.hash, underlying: { kind: "Ada" }, factoryPolicy: null },
    txLower: t0, txUpper: t0 + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
  });
  const genRes = await verifyAndExec(adapter, `${labelPrefix}.Genesis`, genPlan, colAdmin, {
    userCredentials: [VK_ADMIN.paymentCredential], allowedWithdrawZeroScripts: [RIG.modules.configGuard],
    expectedMint: { [assetKey(vs.hash, TOKEN_CONFIG_HEX)]: 1n, [assetKey(vs.hash, TOKEN_STATE_HEX)]: 1n, [assetKey(vs.hash, refNftNameOf(preset.terms.shareProfile))]: 1n },
    allowedSigners: [],
  });
  const cfgUtxo = genRes.produced[0]!;
  const cfg: ConfigDatum = decodeConfigDatum(cfgUtxo.datum!);
  let stateUtxo = genRes.produced[1]!;
  let state: StateDatum = decodeStateDatum(stateUtxo.datum!);
  const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
  assert.equal(shareAsset.kind, "NativeAsset");
  const shareKey = assetKey(shareAsset.policy, shareAsset.name);

  const t1 = t0 + 10_000n;
  const env1 = buildLiqwidMode1ValuationEnvelope({
    config: ADA_MARKET_CONFIG, marketState: SUPPLY_M_STATE, marketParams: SUPPLY_M_PARAMS,
    validFrom: t1, validTo: t1 + 60_000n,
    claim: { kind: "PortfolioNAV", vaultId: cfg.vaultId, stateRef: stateUtxo.ref, idleAssets: 0n, qHeld: 0n, maxValuationAgeMs: 120_000n },
  });
  const depPlan = buildSyncTx({
    config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, op: { kind: "Deposit", grossAssets: depositLovelace, minShares: 1n },
    receiver: VK_USER, userInputs: [userFunds1],
    valuation: { envelope: env1, refScript: LIQWID_VALUATION_REF, oracleRefs: [SUPPLY_STATE_UTXO.ref, SUPPLY_PARAMS_UTXO.ref] },
    txLower: t1, txUpper: t1 + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
  });
  const depMinted = decodeStateDatum(depPlan.outputs[0]!.datum!).economicSupply;
  const depRes = await verifyAndExec(adapter, `${labelPrefix}.SyncDeposit(Initial)`, depPlan, colUser, {
    userCredentials: [VK_USER.paymentCredential], allowedWithdrawZeroScripts: [RIG.modules.syncLogic!, LIQWID_VALUATION.hash],
    valuationValidatorScriptHash: LIQWID_VALUATION.hash, expectedMint: { [shareKey]: depMinted }, allowedSigners: [],
  });
  stateUtxo = depRes.produced[0]!;
  state = decodeStateDatum(stateUtxo.datum!);

  const t2 = t1 + 10_000n;
  const allocAmount = 100_000_000n;
  const qMinted = calcQTokensForSupply(allocAmount, SUPPLY_M_STATE.rateNum, SUPPLY_M_STATE.rateDen);
  assert.equal(qMinted, 4_720_706_638n);
  const allocPlan = buildLiqwidAllocateTx({
    config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
    marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
    adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
    actionUtxo: SUPPLY_ACTION_UTXO, amount: allocAmount, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
    txLower: t2, txUpper: t2 + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
  });
  const allocRes = await verifyAndExec(adapter, `${labelPrefix}.Allocate(V2+V3)`, allocPlan, colMgr, {
    userCredentials: [VK_MANAGER.paymentCredential], allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, LIQWID_ADAPTER.hash],
    managedLogicScriptHash: MANAGED_LOGIC_HASH, allowedAdapterScriptHashes: [LIQWID_ADAPTER.hash],
    expectedMint: { [QADA_KEY]: qMinted }, allowedSigners: [KP_MANAGER!.vkh],
  });
  assert.equal(allocRes.rec.redeemers.length, 5);
  return {
    adapter, cfgUtxo, cfg, shareKey, colMgr, colUser, userFunds2, allocAmount, qMinted, tNext: t2 + 10_000n,
    stateUtxo: allocRes.produced[0]!, state: decodeStateDatum(allocRes.produced[0]!.datum!), actionUtxo: allocRes.produced[1]!,
  };
}

after(() => {
  if (process.env.BENCH_DUMP === "1") {
    const rows = [...BENCHMARKS.entries()].map(([name, r]) => ({
      name, redeemers: r.redeemers.length, mem: r.totalMem.toString(),
      memPct: `${((Number(r.totalMem) / Number(MAINNET_MAX_TX_EX_MEM)) * 100).toFixed(2)}%`,
      steps: r.totalSteps.toString(), stepsPct: `${((Number(r.totalSteps) / Number(MAINNET_MAX_TX_EX_STEPS)) * 100).toFixed(2)}%`, txBytes: r.txBytes,
    }));
    console.log("\n=== LIQWID_UPLC_BENCHMARKS_JSON ===\n" + JSON.stringify(rows, null, 2));
  }
});

// ----------------------------------------------------------------------------
// Suite 1: Full Lifecycle Real Mainnet Plutus V2 + CVS-3 Plutus V3 Co-Execution
// ----------------------------------------------------------------------------

describe("Liqwid V2 + CVS-3 V3 UPLC Co-Execution — Suite 1: Full ADA/qADA Lifecycle", () => {
  it("executes Genesis -> SyncDeposit -> Allocate (V2+V3) -> SyncDeposit (qADA priced) -> CheckpointNAV -> Unwind (V2+V3)", async () => {
    const b = await bootstrapAllocatedVault(0x10, "Liqwid", 250_000_000n);
    assert.equal(b.state.idleAssets, 150_000_000n);
    assert.equal(b.stateUtxo.value.assets[QADA_KEY], b.qMinted);
    assert.deepEqual(decodeLiqwidActionDatum(b.actionUtxo.datum!), decodeLiqwidActionDatum(CAPTURES.supply_ada.outputs[0]!.datum!));

    // SyncDeposit #2 priced live by `liqwid_valuation.ak` with BOTH PortfolioNAV + AssetPrice
    const env2 = buildLiqwidMode1ValuationEnvelope({
      config: ADA_MARKET_CONFIG, marketState: SUPPLY_M_STATE, marketParams: SUPPLY_M_PARAMS,
      validFrom: b.tNext, validTo: b.tNext + 60_000n,
      claims: [
        { kind: "PortfolioNAV", vaultId: b.cfg.vaultId, stateRef: b.stateUtxo.ref, idleAssets: b.state.idleAssets, qHeld: b.qMinted, maxValuationAgeMs: 120_000n },
        { kind: "AssetPrice", queries: [{ kind: "ConvertToShares", assetsIn: 100_000_000n }, { kind: "ConvertToAssets", sharesIn: b.qMinted }, { kind: "PreviewRedeem", sharesIn: b.qMinted }] },
      ],
    });
    const dep2Plan = buildSyncTx({
      config: b.cfg, configRef: b.cfgUtxo.ref, stateUtxo: b.stateUtxo, state: b.state,
      op: { kind: "Deposit", grossAssets: 50_000_000n, minShares: 1n }, receiver: VK_USER, userInputs: [b.userFunds2],
      valuation: { envelope: env2, refScript: LIQWID_VALUATION_REF, oracleRefs: [SUPPLY_STATE_UTXO.ref, SUPPLY_PARAMS_UTXO.ref] },
      txLower: b.tNext, txUpper: b.tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    const dep2Minted = decodeStateDatum(dep2Plan.outputs[0]!.datum!).economicSupply - b.state.economicSupply;
    const dep2Res = await verifyAndExec(b.adapter, "Liqwid.SyncDeposit(PortfolioNAV+AssetPrice)", dep2Plan, b.colUser, {
      userCredentials: [VK_USER.paymentCredential], allowedWithdrawZeroScripts: [RIG.modules.syncLogic!, LIQWID_VALUATION.hash],
      valuationValidatorScriptHash: LIQWID_VALUATION.hash, expectedMint: { [b.shareKey]: dep2Minted }, allowedSigners: [],
    });
    let stateUtxo = dep2Res.produced[0]!;
    let state = decodeStateDatum(stateUtxo.datum!);
    assert.equal(state.idleAssets, 200_000_000n);

    // CheckpointNAV priced live against later Mainnet MarketState (accrued interest!)
    const t4 = REDEEM_M_STATE.lastBatchMs + 10_000n;
    const env3 = buildLiqwidMode1ValuationEnvelope({
      config: ADA_MARKET_CONFIG, marketState: REDEEM_M_STATE, marketParams: SUPPLY_M_PARAMS,
      validFrom: t4, validTo: t4 + 60_000n,
      claim: { kind: "PortfolioNAV", vaultId: b.cfg.vaultId, stateRef: stateUtxo.ref, idleAssets: state.idleAssets, qHeld: b.qMinted, maxValuationAgeMs: 120_000n },
    });
    const cpRes = await verifyAndExec(b.adapter, "Liqwid.CheckpointNAV(LiveRate)", buildCheckpointNavTx({
      config: b.cfg, configRef: b.cfgUtxo.ref, stateUtxo, state,
      valuation: { envelope: env3, refScript: LIQWID_VALUATION_REF, oracleRefs: [REDEEM_STATE_UTXO.ref, SUPPLY_PARAMS_UTXO.ref] },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, txLower: t4, txUpper: t4 + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    }), b.colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential], allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, LIQWID_VALUATION.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH, valuationValidatorScriptHash: LIQWID_VALUATION.hash, expectedMint: {}, allowedSigners: [KP_MANAGER!.vkh],
    });
    stateUtxo = cpRes.produced[0]!;
    state = decodeStateDatum(stateUtxo.datum!);
    const accruedVal = calcUnderlyingForRedeem(b.qMinted, REDEEM_M_STATE.rateNum, REDEEM_M_STATE.rateDen);
    assert.equal(state.managed!.deployedValue, accruedVal);
    assert.ok(accruedVal >= b.allocAmount);

    // Atomic 1-tx Unwind (burn all qADA -> redeem ADA via real Mainnet Plutus V2 + V3!)
    const t5 = t4 + 10_000n;
    const unwindRes = await verifyAndExec(b.adapter, "Liqwid.Unwind(V2+V3)", buildLiqwidUnwindTx({
      config: b.cfg, configRef: b.cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
      marketStateRef: REDEEM_STATE_UTXO.ref, marketState: REDEEM_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
      adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
      actionUtxos: [b.actionUtxo], qBurned: b.qMinted, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      txLower: t5, txUpper: t5 + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    }), b.colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential], allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, LIQWID_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH, allowedAdapterScriptHashes: [LIQWID_ADAPTER.hash],
      expectedMint: { [QADA_KEY]: -b.qMinted }, allowedSigners: [KP_MANAGER!.vkh],
    });
    assert.equal(unwindRes.rec.redeemers.length, 5);
    const finalState = decodeStateDatum(unwindRes.produced[0]!.datum!);
    assert.equal(finalState.idleAssets, 200_000_000n + accruedVal);
    assert.equal(unwindRes.produced[0]!.value.assets[QADA_KEY] ?? 0n, 0n);
    assert.equal(finalState.managed!.deployedValue, 0n);
  });
});

// ----------------------------------------------------------------------------
// Suite 2: Negative UPLC Co-Execution Tests (Real `aiken tx simulate`)
// ----------------------------------------------------------------------------

describe("Liqwid V2 + CVS-3 V3 UPLC Co-Execution — Suite 2: Negative Invariants", () => {
  it("rejects sub-minValue drain, past-deadline ttl, tampered q_minted, short-changed unwind, foreign-receipt theft, stale market, and stray StateDatum token in real UPLC", async () => {
    const b = await bootstrapAllocatedVault(0x20, "Neg", 200_000_000n);
    const { adapter, cfgUtxo, cfg, stateUtxo, state, actionUtxo, qMinted, colMgr, tNext } = b;

    // 1. Sub-minValue Action output (150 ADA Action drained by 100 ADA -> 50 ADA < 81 ADA minValue)
    const lowActionUtxo: Utxo = { ...SUPPLY_ACTION_UTXO, ref: { transactionId: "aa".repeat(32), outputIndex: 0 }, value: mkValue(150_000_000n, SUPPLY_ACTION_UTXO.value.assets) };
    adapter.registerUtxo(lowActionUtxo);
    const validUnwind = buildLiqwidUnwindTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
      marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
      adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
      actionUtxo, qBurned: qMinted, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    const retFull = calcUnderlyingForRedeem(qMinted, SUPPLY_M_STATE.rateNum, SUPPLY_M_STATE.rateDen);
    const isActionRef = (r: { readonly transactionId: string; readonly outputIndex: number }) =>
      r.transactionId === actionUtxo.ref.transactionId && r.outputIndex === actionUtxo.ref.outputIndex;
    await assertUplcRejected(() => adapter.buildAndEvaluate(addCollateral({
      ...validUnwind,
      inputs: validUnwind.inputs.map((u) => (isActionRef(u.ref) ? lowActionUtxo : u)),
      spendRedeemers: validUnwind.spendRedeemers.map((sr) => (isActionRef(sr.inputRef) ? { ...sr, inputRef: lowActionUtxo.ref } : sr)),
      withdrawals: validUnwind.withdrawals.map((w) =>
        w.credential.hash === LIQWID_ADAPTER.hash
          ? { ...w, redeemer: encodeLiqwidAdapterRedeemer({ vaultId: cfg.vaultId, actionInputRef: lowActionUtxo.ref, actionOutput: 1 }) }
          : w,
      ),
      outputs: [
        validUnwind.outputs[0]!,
        { ...validUnwind.outputs[1]!, value: addAssetToValue(lowActionUtxo.value, { kind: "Ada" }, -retFull), datum: encodeLiqwidActionDatum(applyActionDelta(decodeLiqwidActionDatum(lowActionUtxo.datum!), -retFull, -qMinted)) },
      ],
    }, colMgr)), "sub-minValue Action output");

    // 2. Past-deadline ttl (> last_batch_ms + max_batch_ms)
    const pastDeadline = SUPPLY_M_STATE.lastBatchMs + SUPPLY_M_PARAMS.maxBatchMs + 60_000n;
    await assertUplcRejected(
      () => adapter.buildAndEvaluate(addCollateral({ ...validUnwind, validityRange: { validFrom: pastDeadline - 30_000n, validTo: pastDeadline } }, colMgr)),
      "past-deadline ttl on Unwind",
    );

    // 3. Tampered q_minted (+1 extra qADA minted during 100 ADA Allocate)
    const baseAlloc = buildLiqwidAllocateTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
      marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
      adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
      actionUtxo, amount: 100_000_000n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    const qAlloc = calcQTokensForSupply(100_000_000n, SUPPLY_M_STATE.rateNum, SUPPLY_M_STATE.rateDen);
    await assertUplcRejected(() => adapter.buildAndEvaluate(addCollateral({
      ...baseAlloc,
      mints: [{ policy: ADA_MARKET_CONFIG.qtokenPolicy, tokens: { "": qAlloc + 1n }, redeemer: LIQWID_V2_UNIT_REDEEMER }],
      outputs: [
        { ...baseAlloc.outputs[0]!, value: addAssetToValue(baseAlloc.outputs[0]!.value, { kind: "NativeAsset", policy: ADA_MARKET_CONFIG.qtokenPolicy, name: "" }, 1n) },
        { ...baseAlloc.outputs[1]!, datum: encodeLiqwidActionDatum(applyActionDelta(decodeLiqwidActionDatum(actionUtxo.datum!), 100_000_000n, qAlloc + 1n)) },
      ],
    }, colMgr)), "tampered q_minted (+1)");

    // 4. Short-changed returned_assets during Unwind (-1 lovelace)
    const shortState: StateDatum = {
      ...decodeStateDatum(validUnwind.outputs[0]!.datum!),
      idleAssets: state.idleAssets + retFull - 1n,
      managed: { ...state.managed!, strategyNonce: state.managed!.strategyNonce + 1n, deployedValue: state.managed!.deployedValue - (retFull - 1n) },
    };
    await assertUplcRejected(() => adapter.buildAndEvaluate(addCollateral({
      ...validUnwind,
      outputs: [
        { ...validUnwind.outputs[0]!, value: addAssetToValue(validUnwind.outputs[0]!.value, { kind: "Ada" }, -1n), datum: encodeStateDatum(shortState) },
        { ...validUnwind.outputs[1]!, value: addAssetToValue(validUnwind.outputs[1]!.value, { kind: "Ada" }, 1n) },
      ],
    }, colMgr)), "short-changed returned_assets");

    // 5. Foreign-receipt theft (dropping non-governed foreign token from StateDatum during Unwind,
    //    where managed_logic permits arbitrary receipt deltas and ONLY liqwid_adapter stops theft!)
    const foreignAsset = { kind: "NativeAsset" as const, policy: "bb".repeat(28), name: "464f52" };
    const stateWithForeign: Utxo = { ...stateUtxo, ref: { transactionId: "bb".repeat(32), outputIndex: 0 }, value: addAssetToValue(stateUtxo.value, foreignAsset, 5n) };
    adapter.registerUtxo(stateWithForeign);
    const freshActionCopy: Utxo = { ...SUPPLY_ACTION_UTXO, ref: { transactionId: "cc".repeat(32), outputIndex: 0 } };
    adapter.registerUtxo(freshActionCopy);
    const theftUnwind = buildLiqwidUnwindTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: stateWithForeign, state, marketConfig: ADA_MARKET_CONFIG,
      marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
      adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
      actionUtxo: freshActionCopy, qBurned: qMinted, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    await assertUplcRejected(() => adapter.buildAndEvaluate(addCollateral({
      ...theftUnwind,
      outputs: [
        { ...theftUnwind.outputs[0]!, value: addAssetToValue(theftUnwind.outputs[0]!.value, foreignAsset, -5n) },
        theftUnwind.outputs[1]!,
        { address: VK_MANAGER, value: addAssetToValue(mkValue(2_000_000n), foreignAsset, 5n), datum: null, referenceScriptHash: null },
      ],
    }, colMgr)), "foreign-receipt theft on StateDatum during Unwind", `Withdraw[${withdrawIndexOf(theftUnwind, LIQWID_ADAPTER.hash)}]`);

    // 6. Stale market rejected specifically by `liqwid_valuation`
    const staleUpper = SUPPLY_M_STATE.lastBatchMs + SUPPLY_M_PARAMS.maxBatchMs + 30_000n;
    const staleLower = staleUpper - 60_000n;
    const grossNow = state.idleAssets + calcUnderlyingForRedeem(qMinted, SUPPLY_M_STATE.rateNum, SUPPLY_M_STATE.rateDen);
    const staleEnv: ValuationEnvelope = {
      ...buildLiqwidMode1ValuationEnvelope({
        config: ADA_MARKET_CONFIG, marketState: SUPPLY_M_STATE, marketParams: SUPPLY_M_PARAMS,
        validFrom: tNext, validTo: tNext + 60_000n,
        claim: { kind: "PortfolioNAV", vaultId: cfg.vaultId, stateRef: stateUtxo.ref, idleAssets: state.idleAssets, qHeld: qMinted },
      }),
      claims: [{ kind: "PortfolioNAV", vaultId: cfg.vaultId, denomAsset: { kind: "Ada" }, basis: { kind: "OnChainSnapshot", stateRef: stateUtxo.ref }, validity: { validFrom: staleLower, validTo: staleUpper }, grossAssets: grossNow, totalLiabilities: 0n, netEquity: grossNow }],
    };
    const staleCp = buildCheckpointNavTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state,
      valuation: { envelope: staleEnv, refScript: LIQWID_VALUATION_REF, oracleRefs: [SUPPLY_STATE_UTXO.ref, SUPPLY_PARAMS_UTXO.ref] },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, txLower: staleLower, txUpper: staleUpper, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    await assertUplcRejected(() => adapter.buildAndEvaluate(addCollateral(staleCp, colMgr)), "stale Liqwid market", `Withdraw[${withdrawIndexOf(staleCp, LIQWID_VALUATION.hash)}]`);

    // 7. Stray unpriced token on StateDatum rejected specifically by `liqwid_valuation`
    const strayEnv = buildLiqwidMode1ValuationEnvelope({
      config: ADA_MARKET_CONFIG, marketState: SUPPLY_M_STATE, marketParams: SUPPLY_M_PARAMS,
      validFrom: tNext, validTo: tNext + 60_000n,
      claim: { kind: "PortfolioNAV", vaultId: cfg.vaultId, stateRef: stateWithForeign.ref, idleAssets: state.idleAssets, qHeld: qMinted },
    });
    const strayCp = buildCheckpointNavTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: stateWithForeign, state,
      valuation: { envelope: strayEnv, refScript: LIQWID_VALUATION_REF, oracleRefs: [SUPPLY_STATE_UTXO.ref, SUPPLY_PARAMS_UTXO.ref] },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    await assertUplcRejected(() => adapter.buildAndEvaluate(addCollateral(strayCp, colMgr)), "stray unpriced token on StateDatum", `Withdraw[${withdrawIndexOf(strayCp, LIQWID_VALUATION.hash)}]`);
    assert.equal(encodeValuationEnvelope(strayEnv).kind, "constr");

    // 8. [C-1] Decoy / mismatched expected_managed_logic rejected specifically by `liqwid_adapter`
    //    All 5 canonical scripts pass, while WRONG_ML_ADAPTER (expected_managed_logic = 99..99 != cfg.managed_logic) fails!
    const decoyAdapterPlan: TxPlan = {
      ...validUnwind,
      referenceInputs: [...validUnwind.referenceInputs, WRONG_ML_ADAPTER_REF],
      withdrawals: [
        ...validUnwind.withdrawals,
        {
          credential: { type: "Script", hash: WRONG_ML_ADAPTER.hash },
          lovelace: 0n,
          redeemer: encodeLiqwidAdapterRedeemer({ vaultId: cfg.vaultId, actionInputRef: actionUtxo.ref, actionOutput: 1 }),
        },
      ],
    };
    await assertUplcRejected(
      () => adapter.buildAndEvaluate(addCollateral(decoyAdapterPlan, colMgr)),
      "[C-1] mismatched expected_managed_logic rejected by liqwid_adapter",
      `Withdraw[${withdrawIndexOf(decoyAdapterPlan, WRONG_ML_ADAPTER.hash)}]`,
    );

    // 9. [M-1] Non-zero ManagedState.liabilities rejected specifically by `liqwid_valuation`
    const stateWithLiabDatum: StateDatum = {
      ...state,
      managed: { ...state.managed!, liabilities: 1_000_000n },
    };
    const stateWithLiabUtxo: Utxo = {
      ...stateUtxo,
      ref: { transactionId: "dd".repeat(32), outputIndex: 0 },
      datum: encodeStateDatum(stateWithLiabDatum),
    };
    adapter.registerUtxo(stateWithLiabUtxo);
    const liabEnv = buildLiqwidMode1ValuationEnvelope({
      config: ADA_MARKET_CONFIG, marketState: SUPPLY_M_STATE, marketParams: SUPPLY_M_PARAMS,
      validFrom: tNext, validTo: tNext + 60_000n,
      claim: { kind: "PortfolioNAV", vaultId: cfg.vaultId, stateRef: stateWithLiabUtxo.ref, idleAssets: state.idleAssets, qHeld: qMinted },
    });
    const liabCp = buildCheckpointNavTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo: stateWithLiabUtxo, state: stateWithLiabDatum,
      valuation: { envelope: liabEnv, refScript: LIQWID_VALUATION_REF, oracleRefs: [SUPPLY_STATE_UTXO.ref, SUPPLY_PARAMS_UTXO.ref] },
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh }, txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    await assertUplcRejected(
      () => adapter.buildAndEvaluate(addCollateral(liabCp, colMgr)),
      "[M-1] non-zero ManagedState.liabilities rejected by liqwid_valuation",
      `Withdraw[${withdrawIndexOf(liabCp, LIQWID_VALUATION.hash)}]`,
    );

    // 10. [H-1] Decoy UTxO at actionScript with higher balance is skipped cleanly by buildLiqwidUnwindTx(actionUtxos)
    //     while explicit actionUtxo fails closed!
    const decoyActionUtxo: Utxo = {
      ref: { transactionId: "ee".repeat(32), outputIndex: 0 },
      address: SUPPLY_ACTION_UTXO.address,
      value: mkValue(99_000_000_000_000n), // Higher ADA than real Action UTxO, but missing actionToken!
      datum: SUPPLY_ACTION_UTXO.datum,
      referenceScriptHash: null,
    };
    const filteredPlan = buildLiqwidUnwindTx({
      config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
      marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
      adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
      actionUtxos: [decoyActionUtxo, actionUtxo], qBurned: qMinted, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
    });
    assert.ok(filteredPlan.inputs.some((u) => u.ref.transactionId === actionUtxo.ref.transactionId));
    assert.ok(!filteredPlan.inputs.some((u) => u.ref.transactionId === decoyActionUtxo.ref.transactionId));
    assert.throws(
      () => buildLiqwidUnwindTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
        marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE, marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
        adapterHash: LIQWID_ADAPTER.hash, adapterRefScript: LIQWID_ADAPTER_REF, actionRefScript: V2_ACTION_REF, qtokenRefScript: V2_QTOKEN_REF,
        actionUtxo: decoyActionUtxo, qBurned: qMinted, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
        txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
      }),
      /missing authentication token/i,
    );

    // 11. [L-2] Bounds validation in builders (lastBatchMs, maxBatchMs, minValue, negative capped txUpper)
    assert.throws(
      () => buildLiqwidAllocateTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
        marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: { ...SUPPLY_M_STATE, lastBatchMs: -1n },
        marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
        adapterHash: LIQWID_ADAPTER.hash, actionUtxo, amount: 100_000_000n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
        txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
      }),
      /lastBatchMs/i,
    );
    assert.throws(
      () => buildLiqwidAllocateTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
        marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE,
        marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: { ...SUPPLY_M_PARAMS, maxBatchMs: 0n },
        adapterHash: LIQWID_ADAPTER.hash, actionUtxo, amount: 100_000_000n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
        txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
      }),
      /maxBatchMs/i,
    );
    assert.throws(
      () => buildLiqwidAllocateTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
        marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE,
        marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: { ...SUPPLY_M_PARAMS, minValue: -1n },
        adapterHash: LIQWID_ADAPTER.hash, actionUtxo, amount: 100_000_000n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
        txLower: tNext, txUpper: tNext + 60_000n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
      }),
      /minValue/i,
    );
    assert.throws(
      () => buildLiqwidAllocateTx({
        config: cfg, configRef: cfgUtxo.ref, stateUtxo, state, marketConfig: ADA_MARKET_CONFIG,
        marketStateRef: SUPPLY_STATE_UTXO.ref, marketState: SUPPLY_M_STATE,
        marketParamsRef: SUPPLY_PARAMS_UTXO.ref, marketParams: SUPPLY_M_PARAMS,
        adapterHash: LIQWID_ADAPTER.hash, actionUtxo, amount: 100_000_000n, auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
        txUpper: -5n, slotConfig: SLOT_CFG, globalRefs: GLOBAL_REFS,
      }),
      /capped txUpper/i,
    );
  });
});

// ----------------------------------------------------------------------------
// Suite 3: Pure-TS Unit Tests (NativeAsset Codecs, v6 Registry, GraphQL, Liquidity)
// ----------------------------------------------------------------------------

describe("Liqwid Adapter Unit Tests — Suite 3: Codecs, v6 Registry, GraphQL & minValue Planning", () => {
  it("round-trips NativeAsset (USDM/USDC) LiqwidMarketConfig, Action datums, and Mainnet supply/redeem PlutusData", () => {
    const usdmConfig: LiqwidMarketConfig = {
      underlying: { kind: "NativeAsset", policy: "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad", name: "0014df105553444d" },
      qtokenPolicy: "11".repeat(28), actionTokenPolicy: "22".repeat(28), stateScript: "33".repeat(28),
      stateTokenPolicy: "44".repeat(28), paramsScript: "55".repeat(28), paramsTokenPolicy: "66".repeat(28),
    };
    assert.deepEqual(decodeLiqwidMarketConfig(encodeLiqwidMarketConfig(usdmConfig)), usdmConfig);

    const supplyOut = applyActionDelta(decodeLiqwidActionDatum(CAPTURES.supply_ada.inputs[1]!.datum!), 100_000_000n, 4_720_706_638n);
    assert.deepEqual(decodePlutusDataHex(encodePlutusDataHex(encodeLiqwidActionDatum(supplyOut))), decodePlutusDataHex(CAPTURES.supply_ada.outputs[0]!.datum!));
    const redeemOut = applyActionDelta(decodeLiqwidActionDatum(CAPTURES.redeem_ada.inputs[0]!.datum!), -99_999_998n, -4_720_665_976n);
    assert.deepEqual(decodePlutusDataHex(encodePlutusDataHex(encodeLiqwidActionDatum(redeemOut))), decodePlutusDataHex(CAPTURES.redeem_ada.outputs[0]!.datum!));

    assert.equal(calcQTokensForSupply(1_000_000_000n, 10_525n, 10_000n), 950_118_764n);
    assert.equal(calcUnderlyingForRedeem(950_118_764n, 10_525n, 10_000n), 999_999_999n);
    assert.throws(() => decodeLiqwidMarketState(pdList([pdInt(1n)])), LiqwidDatumError);
    assert.throws(() => decodeLiqwidMarketParams(pdList([pdInt(1n)])), LiqwidDatumError);

    // [C-1] applyLiqwidAdapter validates 56-hex expectedManagedLogicHash
    assert.throws(() => applyLiqwidAdapter(LIQWID_BLUEPRINT, ADA_MARKET_CONFIG, "not-56-hex"));

    // [L-4] underlying.name hex validation in normalizeLiqwidMarketConfig
    const usdmPolicy = "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad";
    const normUpper = normalizeLiqwidMarketConfig({
      ...usdmConfig,
      underlying: { kind: "NativeAsset", policy: usdmPolicy, name: "0014DF105553444D" },
    });
    assert.deepEqual(normUpper.underlying, { kind: "NativeAsset", policy: usdmPolicy, name: "0014df105553444d" });
    assert.throws(
      () => normalizeLiqwidMarketConfig({ ...usdmConfig, underlying: { kind: "NativeAsset", policy: usdmPolicy, name: "abc" } }),
      LiqwidDatumError,
    );
    assert.throws(
      () => normalizeLiqwidMarketConfig({ ...usdmConfig, underlying: { kind: "NativeAsset", policy: usdmPolicy, name: "zzzz" } }),
      LiqwidDatumError,
    );
    assert.throws(
      () => normalizeLiqwidMarketConfig({ ...usdmConfig, underlying: { kind: "NativeAsset", policy: usdmPolicy, name: "aa".repeat(33) } }),
      LiqwidDatumError,
    );

    // [L-3] valuation.ts bounds & AssetPrice output UQty overflow checks
    assert.throws(
      () => buildLiqwidMode1ValuationEnvelope({
        config: ADA_MARKET_CONFIG,
        marketState: { ...SUPPLY_M_STATE, lastBatchMs: -1n },
        marketParams: SUPPLY_M_PARAMS,
        validFrom: 1_000n,
        validTo: 2_000n,
        claim: { kind: "AssetPrice", queries: [{ kind: "ConvertToShares", assetsIn: 100n }] },
      }),
      /lastBatchMs/i,
    );
    assert.throws(
      () => buildLiqwidMode1ValuationEnvelope({
        config: ADA_MARKET_CONFIG,
        marketState: SUPPLY_M_STATE,
        marketParams: { ...SUPPLY_M_PARAMS, maxBatchMs: 0n },
        validFrom: SUPPLY_M_STATE.lastBatchMs,
        validTo: SUPPLY_M_STATE.lastBatchMs + 1_000n,
        claim: { kind: "AssetPrice", queries: [{ kind: "ConvertToShares", assetsIn: 100n }] },
      }),
      /maxBatchMs/i,
    );
    const uqtyMax = (1n << 128n) - 1n;
    assert.throws(
      () => buildLiqwidMode1ValuationEnvelope({
        config: ADA_MARKET_CONFIG,
        marketState: { ...SUPPLY_M_STATE, rateNum: 1n, rateDen: 10n },
        marketParams: SUPPLY_M_PARAMS,
        validFrom: SUPPLY_M_STATE.lastBatchMs,
        validTo: SUPPLY_M_STATE.lastBatchMs + 1_000n,
        claim: { kind: "AssetPrice", queries: [{ kind: "ConvertToShares", assetsIn: uqtyMax }] },
      }),
      /UQty bounds/i,
    );
    assert.throws(
      () => buildLiqwidMode1ValuationEnvelope({
        config: ADA_MARKET_CONFIG,
        marketState: { ...SUPPLY_M_STATE, rateNum: 10n, rateDen: 1n },
        marketParams: SUPPLY_M_PARAMS,
        validFrom: SUPPLY_M_STATE.lastBatchMs,
        validTo: SUPPLY_M_STATE.lastBatchMs + 1_000n,
        claim: { kind: "AssetPrice", queries: [{ kind: "ConvertToAssets", sharesIn: uqtyMax }] },
      }),
      /UQty bounds/i,
    );
  });

  it("normalizes single-CBOR & double-CBOR Plutus V2 registry scripts, verifies hashes, and fails closed on tampering", async () => {
    const doubleActionHex = bytesToHex(wrapCborByteString(hexToBytes(ACTION_SCRIPT_CBOR)));
    const normSingle = normalizePlutusV2CborHex(ACTION_SCRIPT_CBOR, "action-single");
    const normDouble = normalizePlutusV2CborHex(doubleActionHex, "action-double");
    assert.equal(normSingle.wasDoubleCbor, false);
    assert.equal(normDouble.wasDoubleCbor, true);
    assert.equal(normDouble.cborHex, normSingle.cborHex);
    assert.equal(normDouble.scriptHash, SUPPLY_M_PARAMS.actionScript);

    const qTokenHash = hashPlutusV2Script(QTOKEN_SCRIPT_CBOR);
    const mockRegistry = {
      markets: {
        ADA: {
          scripts: {
            action: { scriptHash: SUPPLY_M_PARAMS.actionScript, cborHex: doubleActionHex, plutusVersion: "PlutusV2" },
            qToken: { scriptHash: qTokenHash, cborHex: QTOKEN_SCRIPT_CBOR, plutusVersion: "PlutusV2" },
            marketState: { scriptHash: SUPPLY_M_PARAMS.actionScript, cborHex: ACTION_SCRIPT_CBOR, plutusVersion: 2 },
            marketParams: { scriptHash: qTokenHash, cborHex: QTOKEN_SCRIPT_CBOR, plutusVersion: 2 },
          },
        },
      },
    };
    const fetched = await fetchLiqwidRegistry({ fetch: (async () => new Response(JSON.stringify(mockRegistry), { status: 200 })) as typeof fetch });
    // [L-1] Verified parseLiqwidRegistry stores normalized single-CBOR cborHex back onto entries
    const storedAction = fetched.byMarket.get("ADA")!.get("action")!;
    assert.equal(storedAction.cborHex, ACTION_SCRIPT_CBOR);
    assert.equal(normalizePlutusV2CborHex(storedAction.cborHex, "stored").wasDoubleCbor, false);

    const adaScripts = extractLiqwidMarketScripts(fetched, "ada");
    assert.equal(adaScripts.actionScript.wasDoubleCbor, true);
    assert.equal(adaScripts.actionScript.cborHex, ACTION_SCRIPT_CBOR);
    assert.equal(adaScripts.actionScript.scriptHash, SUPPLY_M_PARAMS.actionScript);
    assert.equal(adaScripts.qTokenScript.scriptHash, qTokenHash);
    assert.throws(() => verifyLiqwidRegistryEntry({ name: "tampered", scriptHash: "00".repeat(28), cborHex: doubleActionHex, plutusVersion: 2 }), LiqwidRegistryVerificationError);
    assert.throws(() => parseLiqwidRegistry({}), LiqwidRegistryVerificationError);

    // [L-1] Fail closed on malformed rawJson.scripts entries, bad plutusVersion, and invalid UPLC header
    assert.throws(
      () => parseLiqwidRegistry({
        scripts: [
          { name: "action", scriptHash: SUPPLY_M_PARAMS.actionScript, cborHex: ACTION_SCRIPT_CBOR, plutusVersion: 2 },
          { name: "incomplete-entry" },
        ],
      }),
      LiqwidRegistryVerificationError,
    );
    assert.throws(
      () => parseLiqwidRegistry([
        { name: "bad-ver", scriptHash: SUPPLY_M_PARAMS.actionScript, cborHex: ACTION_SCRIPT_CBOR, plutusVersion: "PlutusV99" },
      ]),
      LiqwidRegistryVerificationError,
    );
    assert.throws(
      () => normalizePlutusV2CborHex(bytesToHex(wrapCborByteString(new Uint8Array([0x02, 0x00, 0x00, 0xff]))), "bad-uplc-header"),
      LiqwidRegistryVerificationError,
    );
  });

  it("reads advisory Liqwid GraphQL metadata with explicit advisoryOnly marker", async () => {
    const mockGraphql = {
      data: { liqwid: { data: { markets: { results: [{ id: "ADA", symbol: "ADA", displayName: "Cardano", supplyAPY: 0.0245, utilization: 0.62, liquidity: "5397212761227", exchangeRate: "0.021183", minValue: "81000000", asset: { policyId: "", assetName: "" }, qTokenPolicyId: ADA_MARKET_CONFIG.qtokenPolicy }] } } } },
    };
    const meta = await fetchLiqwidMarketMetadata({ marketId: "ADA", fetch: (async () => new Response(JSON.stringify(mockGraphql), { status: 200 })) as typeof fetch });
    assert.equal(meta.advisoryOnly, true);
    assert.equal(meta.qTokenPolicy, ADA_MARKET_CONFIG.qtokenPolicy);
    assert.equal(meta.supplyApy, 0.0245);
  });

  it("handles selectActionUtxoForRedeem and planLiqwidFullUnwind across direct, partial, top-up, and 100%-utilized markets", () => {
    const minValue = 81_000_000n;
    const rateState = { lastBatchMs: 1_000_000n, rateNum: 1n, rateDen: 50n, minAda: 3_000_000n };
    const params = { minValue, maxBatchMs: 15_000_000n, actionScript: SUPPLY_M_PARAMS.actionScript };
    const [uSmall, uMed, uLarge] = [
      mkUtxo(0x31, 0, SUPPLY_ACTION_UTXO.address, mkValue(81_000_000n)),
      mkUtxo(0x32, 0, SUPPLY_ACTION_UTXO.address, mkValue(121_000_000n)),
      mkUtxo(0x33, 0, SUPPLY_ACTION_UTXO.address, mkValue(200_000_000n)),
    ];

    assert.equal(selectActionUtxoForRedeem([uSmall, uMed, uLarge], { kind: "Ada" }, 50_000_000n, minValue).ref.transactionId, uLarge.ref.transactionId);
    assert.throws(
      () => selectActionUtxoForRedeem([uSmall], { kind: "Ada" }, 10_000_000n, minValue),
      (err: unknown) => err instanceof LiqwidInsufficientLiquidityError && err.maxAvailableHeadroom === 0n && err.requestedAmount === 10_000_000n && err.minValue === minValue,
    );

    const direct = planLiqwidFullUnwind({ qHeld: 5_000_000_000n, marketState: rateState, marketParams: params, underlying: { kind: "Ada" }, actionUtxos: [uSmall, uLarge] });
    assert.equal(direct.strategy, "direct");
    assert.equal(direct.returnedAssets, 100_000_000n);
    assert.equal(direct.remainingActionUnderlying, 100_000_000n);

    const topUp = planLiqwidFullUnwind({ qHeld: 5_000_000_000n, marketState: rateState, marketParams: params, underlying: { kind: "Ada" }, actionUtxos: [uSmall, uMed] });
    assert.equal(topUp.strategy, "top-up-then-unwind");
    assert.equal(topUp.availableHeadroom, 40_000_000n);
    assert.equal(topUp.requiredTopUp, 60_000_000n);
    assert.equal(topUp.maxSingleStepReturn, 40_000_000n);
    // [M-2] Exact minimum qBurn achieving 40_000_000n at rate 1/50 (zero wasted qTokens: 2_000_000_000n, not 2_000_000_049n)
    assert.equal(topUp.maxSingleStepQBurn, 2_000_000_000n);

    const partial = planLiqwidFullUnwind({ qHeld: 5_000_000_000n, marketState: rateState, marketParams: params, underlying: { kind: "Ada" }, actionUtxos: [uMed], preferPartial: true });
    assert.equal(partial.strategy, "partial-unwind");
    assert.equal(partial.executableReturn, 40_000_000n);
    assert.equal(partial.executableQBurn, 2_000_000_000n);
    assert.equal(partial.remainingQHeld, 3_000_000_000n);
    assert.equal(partial.remainingActionUnderlying, minValue);
    assert.equal(calcUnderlyingForRedeem(partial.executableQBurn, rateState.rateNum, rateState.rateDen), 40_000_000n);
    assert.ok(calcUnderlyingForRedeem(partial.executableQBurn - 1n, rateState.rateNum, rateState.rateDen) < 40_000_000n);

    // [H-1] Decoy UTxOs with higher balance are filtered out by filterValidActionUtxos, selectActionUtxoForRedeem, and planLiqwidFullUnwind
    const actionTokenKey = assetKey(ADA_MARKET_CONFIG.actionTokenPolicy, LIQWID_EMPTY_ASSET_NAME);
    const validAction = mkUtxo(0x34, 0, SUPPLY_ACTION_UTXO.address, mkValue(200_000_000n, { [actionTokenKey]: 1n }), SUPPLY_ACTION_UTXO.datum);
    const decoyNoToken = mkUtxo(0x35, 0, SUPPLY_ACTION_UTXO.address, mkValue(9_999_000_000n), SUPPLY_ACTION_UTXO.datum);
    const decoyBadDatum = mkUtxo(0x36, 0, SUPPLY_ACTION_UTXO.address, mkValue(9_999_000_000n, { [actionTokenKey]: 1n }), pdInt(42n));
    const decoyWrongAddr = mkUtxo(0x37, 0, VK_USER, mkValue(9_999_000_000n, { [actionTokenKey]: 1n }), SUPPLY_ACTION_UTXO.datum);
    const mixedPool = [decoyNoToken, decoyBadDatum, decoyWrongAddr, validAction];
    assert.deepEqual(filterValidActionUtxos(mixedPool, ADA_MARKET_CONFIG, params).map((u) => u.ref.transactionId), [validAction.ref.transactionId]);
    assert.equal(
      selectActionUtxoForRedeem(mixedPool, { kind: "Ada" }, 50_000_000n, minValue, ADA_MARKET_CONFIG).ref.transactionId,
      validAction.ref.transactionId,
    );
    assert.equal(
      selectActionUtxoForRedeem(mixedPool, { kind: "Ada" }, 50_000_000n, minValue, ADA_MARKET_CONFIG, params).ref.transactionId,
      validAction.ref.transactionId,
    );
    const planFiltered = planLiqwidFullUnwind({
      qHeld: 5_000_000_000n, marketState: rateState, marketParams: params,
      underlying: { kind: "Ada" }, actionUtxos: mixedPool, marketConfig: ADA_MARKET_CONFIG,
    });
    assert.equal(planFiltered.strategy, "direct");
    assert.equal(planFiltered.actionUtxo.ref.transactionId, validAction.ref.transactionId);
  });
});
