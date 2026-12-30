import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import {
  TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  decodePlutusDataHex,
  hexToBytes,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  type Address,
  type ConfigDatum,
  type Hash28,
  type StateDatum,
} from "@cvs/core";
import {
  decodeConfigDatum,
  decodeStateDatum,
  encodeStateDatum,
  wrapCborByteString,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  addAssetToValue,
  assetKey,
  buildCheckpointNavTx,
  buildInitializeVaultTx,
  buildSetHealthTx,
  buildSetPauseTx,
  buildSyncTx,
  computeNetworkDomain,
  createMockEd25519Keypair,
  cvsPresets,
  decodeCardanoAddressHex,
  mkValue,
  refNftNameOf,
  shareAssetOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type TxPlan,
  type Utxo,
  type WalletVerificationContext,
} from "@cvs/tx";
import {
  AikenUplcEvaluationError,
  CvsBlueprintRig,
  MAINNET_MAX_TX_BYTES,
  MAINNET_MAX_TX_EX_MEM,
  MAINNET_MAX_TX_EX_STEPS,
  UplcTxAdapter,
  type UplcEvaluationRecord,
} from "@cvs/testing";
import {
  SUNDAESWAP_V4_PREVIEW_PRESETS,
  SUNDAE_V4_CANCEL_REDEEMER,
  applySundaeV4Adapter,
  applySundaeV4Scripts,
  buildSundaeV4BuyOrderTx,
  buildSundaeV4CancelBuyTx,
  buildSundaeV4CancelSellTx,
  buildSundaeV4LiquidateBuyReceiptTx,
  buildSundaeV4Mode1ValuationEnvelope,
  buildSundaeV4ReconcileBuyTx,
  buildSundaeV4ReconcileSellTx,
  buildSundaeV4RepostSellTx,
  buildSundaeV4SellOrderTx,
  decodeSundaeV4BasicOrder,
  decodeSundaeV4PoolDatum,
  deriveSundaeV4SlotId,
  encodeSundaeToken,
  encodeSundaeV4BasicOrder,
  encodeSundaeV4Config,
  encodeSundaeV4PositionSlotDatum,
  loadDefaultSundaeV4Blueprint,
  normalizeSundaeV4Config,
  normalizeSundaeV4PlutusV3Script,
  quoteClmmTargetToUnderlying,
  solveClmmCounter,
  type SundaeV4Config,
  type SundaeV4PoolConfig,
  type SundaeV4SlotState,
} from "@cvs/adapter-sundaeswap-v4";

interface PreviewFixture {
  readonly network: string;
  readonly protocol: {
    readonly poolPolicy: string;
    readonly poolScriptHash: string;
    readonly orderScriptHash: string;
    readonly poolId: string;
    readonly usdrPolicy: string;
    readonly usdrAssetName: string;
    readonly scooperFeeLovelace: number;
  };
  readonly orderScriptSingleCborHex: string;
  readonly pool: {
    readonly txHash: string;
    readonly outputIndex: number;
    readonly address: string;
    readonly lovelace: string;
    readonly assetList: readonly {
      readonly policyId: string;
      readonly assetName: string;
      readonly quantity: string;
    }[];
    readonly inlineDatumHex: string;
  };
  readonly band: {
    readonly lo: string;
    readonly hi: string;
    readonly scale: string;
    readonly feeBps: number;
    readonly verifiedCounter: string;
    readonly reserveLovelace: string;
    readonly reserveUsdrBaseUnits: string;
    readonly historicalPayoutUnits: string;
    readonly equivalentLovelaceAtCheckedState: string;
  };
}

const {
  adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
  poolBaseConfig: PREVIEW_USDR_V4_POOL_BASE_CONFIG,
} = SUNDAESWAP_V4_PREVIEW_PRESETS.usdrAda;

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/preview-v4-usdr.json", import.meta.url), "utf8"),
) as PreviewFixture;

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function decodePreviewBech32(bech32: string): Address {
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
  assert.equal(decoded.networkId, 0);
  return decoded.address;
}

const PREVIEW_POOL_UTXO: Utxo = {
  ref: { transactionId: FIXTURE.pool.txHash, outputIndex: FIXTURE.pool.outputIndex },
  address: decodePreviewBech32(FIXTURE.pool.address),
  value: mkValue(
    BigInt(FIXTURE.pool.lovelace),
    Object.fromEntries(
      FIXTURE.pool.assetList.map((a) => [assetKey(a.policyId, a.assetName), BigInt(a.quantity)]),
    ),
  ),
  datum: decodePlutusDataHex(FIXTURE.pool.inlineDatumHex),
  referenceScriptHash: null,
};

const ORDER_SCRIPT = normalizeSundaeV4PlutusV3Script(
  FIXTURE.orderScriptSingleCborHex,
  FIXTURE.protocol.orderScriptHash,
);

const USDR_KEY = assetKey(
  PREVIEW_USDR_V4_ADAPTER_CONFIG.targetPolicy,
  PREVIEW_USDR_V4_ADAPTER_CONFIG.targetName,
);

// Real Plutus V3 Rig (`aiken tx simulate`) with real Preview SundaeSwap V4 `order.spend`
const SLOT_CFG = CARDANO_SLOT_CONFIGS.preview;
const NET_DOMAIN = computeNetworkDomain(2n);
const RIG = new CvsBlueprintRig();
const MANAGED_MODS = RIG.managedModuleSet;
const GLOBAL_REFS = RIG.globalRefScripts;
assert.ok(RIG.managedLogicHash && RIG.managedLogicRef);
const MANAGED_LOGIC_HASH = RIG.managedLogicHash;

const SUNDAE_BLUEPRINT = await loadDefaultSundaeV4Blueprint();
const ORDER_SCRIPT_REF = RIG.publishScriptRef(ORDER_SCRIPT.compiledHex, 3).ref;
const {
  adapter: SUNDAE_ADAPTER,
  valuation: SUNDAE_VALUATION,
  poolConfig: PREVIEW_POOL_CONFIG,
} = applySundaeV4Scripts(
  SUNDAE_BLUEPRINT,
  PREVIEW_USDR_V4_ADAPTER_CONFIG,
  PREVIEW_USDR_V4_POOL_BASE_CONFIG,
  MANAGED_LOGIC_HASH,
);
const SUNDAE_ADAPTER_REF = RIG.publishScriptRef(SUNDAE_ADAPTER).ref;
const SUNDAE_VALUATION_REF = RIG.publishScriptRef(SUNDAE_VALUATION).ref;
const WRONG_ML_ADAPTER = applySundaeV4Adapter(
  SUNDAE_BLUEPRINT,
  PREVIEW_USDR_V4_ADAPTER_CONFIG,
  "99".repeat(28),
);
const WRONG_ML_ADAPTER_REF = RIG.publishScriptRef(WRONG_ML_ADAPTER).ref;

const [KP_ADMIN, KP_MANAGER, KP_USER, KP_STRANGER, KP_FEE] = await Promise.all(
  Array.from({ length: 5 }, () => createMockEd25519Keypair()),
);
const ALL_KEYPAIRS = [KP_ADMIN!, KP_MANAGER!, KP_USER!, KP_STRANGER!, KP_FEE!];
const vkAddr = (vkh: Hash28): Address => ({
  paymentCredential: { type: "VerificationKey", hash: vkh },
  stakeCredential: null,
});
const [VK_ADMIN, VK_MANAGER, VK_USER, VK_STRANGER, VK_FEE] = ALL_KEYPAIRS.map((k) =>
  vkAddr(k.vkh),
) as [Address, Address, Address, Address, Address];

const mkUtxo = (
  tag: number,
  idx: number,
  address: Address,
  value: Utxo["value"],
  datum: Utxo["datum"] = null,
): Utxo => ({
  ref: { transactionId: tag.toString(16).padStart(2, "0").repeat(32), outputIndex: idx },
  address,
  value,
  datum,
  referenceScriptHash: null,
});

const makeAdapter = (utxos: readonly Utxo[]) =>
  new UplcTxAdapter({
    rig: RIG,
    utxos: [PREVIEW_POOL_UTXO, ...utxos],
    keypairs: ALL_KEYPAIRS,
    networkId: 0,
    slotConfig: SLOT_CFG,
    trackLedgerState: true,
    registeredStakeCredentials: [
      SUNDAE_ADAPTER.hash,
      WRONG_ML_ADAPTER.hash,
      SUNDAE_VALUATION.hash,
      MANAGED_LOGIC_HASH,
      RIG.modules.syncLogic!,
      RIG.modules.adminLogic!,
      RIG.modules.lifecycleLogic!,
      RIG.modules.configGuard,
    ],
  });

const addCollateral = (plan: TxPlan, col: Utxo): TxPlan => ({
  ...plan,
  collateralInputs: [col],
  totalCollateral: 1_000_000n,
  collateralReturn: {
    address: col.address,
    value: mkValue(col.value.lovelace - 1_000_000n),
    datum: null,
    referenceScriptHash: null,
  },
});

const BENCHMARKS = new Map<string, UplcEvaluationRecord>();

async function verifyAndExec(
  adapter: UplcTxAdapter,
  bench: string,
  plan: TxPlan,
  col: Utxo,
  ctx: WalletVerificationContext,
) {
  const evaluated = await adapter.buildAndEvaluate(addCollateral(plan, col));
  const rec = adapter.evaluations[adapter.evaluations.length - 1]!;
  assert.equal(rec.accepted, true, `Expected UPLC acceptance for ${bench}`);
  assert.ok(rec.totalMem > 0n && rec.totalSteps > 0n);
  assert.ok(
    rec.totalMem <= MAINNET_MAX_TX_EX_MEM &&
      rec.totalSteps <= MAINNET_MAX_TX_EX_STEPS &&
      rec.txBytes <= MAINNET_MAX_TX_BYTES,
  );
  BENCHMARKS.set(bench, rec);
  const approval = verifyWalletEffects(evaluated, { ...ctx, networkId: 0 });
  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  await adapter.submitTx(signed);
  const produced = evaluated.plan.outputs.map(
    (_, i) => adapter.getUtxo({ transactionId: evaluated.txBodyHash, outputIndex: i })!,
  );
  return { produced, rec };
}

const INFRA_ERR_RE =
  /(EPERM|ENOENT|ETIMEDOUT|spawnSync|Failed to parse|Unexpected non-array|Mainnet budget exceeded|Missing resolved UTxO|Missing script|DisjointRefInputs)/i;

async function assertUplcRejected(
  fn: () => Promise<unknown>,
  desc: string,
  expectedMarker?: string,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof AikenUplcEvaluationError,
    `${desc}: expected AikenUplcEvaluationError, got ${String(caught)}`,
  );
  const stderr = caught.record.stderr ?? "";
  const errMsg = caught.record.error ?? "";
  assert.ok(
    !INFRA_ERR_RE.test(errMsg) && !INFRA_ERR_RE.test(stderr),
    `${desc}: infra error:\n${errMsg}\n${stderr}`,
  );
  assert.match(
    stderr,
    /Error\s+failed script execution/i,
    `${desc}: missing script failure:\n${stderr}`,
  );
  if (expectedMarker) {
    assert.ok(
      stderr.includes(expectedMarker) || errMsg.includes(expectedMarker),
      `${desc}: missing marker ${expectedMarker} in:\n${stderr}`,
    );
  }
}

const BASE_TIME = 1_760_000_000_000n;
const ORDER_DEPOSIT = 2_500_000n;
const SCOOPER_FEE = 1_280_000n;

async function bootstrapManagedVault(seedTag: number, adapterHashOverride?: Hash28) {
  const activeAdapterHash = adapterHashOverride ?? SUNDAE_ADAPTER.hash;
  const seed = mkUtxo(seedTag, 0, VK_ADMIN, mkValue(20_000_000n));
  const colAdmin = mkUtxo(seedTag, 1, VK_ADMIN, mkValue(5_000_000n));
  const colMgr = mkUtxo(seedTag, 2, VK_MANAGER, mkValue(5_000_000n));
  const colUser = mkUtxo(seedTag, 3, VK_USER, mkValue(5_000_000n));
  const colStranger = mkUtxo(seedTag, 4, VK_STRANGER, mkValue(5_000_000n));
  const userFund1 = mkUtxo(seedTag, 5, VK_USER, mkValue(120_000_000n));
  const userFund2 = mkUtxo(seedTag, 6, VK_USER, mkValue(50_000_000n));
  const mgrFund = mkUtxo(seedTag, 7, VK_MANAGER, mkValue(100_000_000n));
  const strangerFund = mkUtxo(seedTag, 8, VK_STRANGER, mkValue(50_000_000n));
  const adminFund = mkUtxo(seedTag, 9, VK_ADMIN, mkValue(50_000_000n));

  const adapter = makeAdapter([
    seed,
    colAdmin,
    colMgr,
    colUser,
    colStranger,
    userFund1,
    userFund2,
    mgrFund,
    strangerFund,
    adminFund,
  ]);
  const vaultMint = RIG.instantiateVaultMint(seed.ref);
  const vaultId = vaultMint.hash;

  const preset = cvsPresets.managedVault({
    networkDomain: NET_DOMAIN,
    underlying: { kind: "Ada" },
    shareLabel: "sv4ADA",
    modules: MANAGED_MODS,
    admin: { kind: "Key", vkh: KP_ADMIN!.vkh },
    manager: { kind: "Key", vkh: KP_MANAGER!.vkh },
    feeRecipient: VK_FEE,
    valuationValidator: SUNDAE_VALUATION.hash,
    allowedAdapters: [activeAdapterHash],
    maxValuationAgeMs: 300_000n,
    maxNavDeviationBps: 5_000n,
    managementBps: 0n,
    performanceBps: 0n,
  });

  const genPlan = buildInitializeVaultTx({
    vaultId,
    seedUtxo: seed,
    terms: preset.terms,
    modules: preset.modules,
    governance: preset.governance,
    metadata: {
      name: "CVS SundaeSwap V4 ADA",
      description: "Isolated SundaeSwap V4 Tier-2 PositionSlot Vault",
      ticker: "sv4ADA",
      decimals: 6,
      logo: "ipfs://sv4ADA",
      vaultId,
      underlying: { kind: "Ada" },
      factoryPolicy: null,
    },
    txLower: BASE_TIME,
    txUpper: BASE_TIME + 60_000n,
    slotConfig: SLOT_CFG,
    globalRefs: GLOBAL_REFS,
  });
  const genRes = await verifyAndExec(adapter, "SundaeV4.Genesis", genPlan, colAdmin, {
    userCredentials: [VK_ADMIN.paymentCredential],
    allowedWithdrawZeroScripts: [RIG.modules.configGuard],
    expectedMint: {
      [assetKey(vaultId, TOKEN_CONFIG_HEX)]: 1n,
      [assetKey(vaultId, TOKEN_STATE_HEX)]: 1n,
      [assetKey(vaultId, refNftNameOf(preset.terms.shareProfile))]: 1n,
    },
    allowedSigners: [],
  });
  const configUtxo = genRes.produced[0]!;
  const stateUtxo0 = genRes.produced[1]!;
  const config: ConfigDatum = decodeConfigDatum(configUtxo.datum!);
  const state0: StateDatum = decodeStateDatum(stateUtxo0.datum!);
  const shareAsset = shareAssetOf(config.vaultId, config.terms.shareProfile);
  assert.equal(shareAsset.kind, "NativeAsset");
  const shareKey = assetKey(shareAsset.policy, shareAsset.name);

  // Initial SyncDeposit of 60 ADA (idle vault priced by Mode 1 CLMM valuator)
  const { valuationInput: val0 } = buildSundaeV4Mode1ValuationEnvelope({
    poolConfig: PREVIEW_POOL_CONFIG,
    valuationRefScript: SUNDAE_VALUATION_REF,
    poolUtxo: PREVIEW_POOL_UTXO,
    validFrom: BASE_TIME,
    validTo: BASE_TIME + 120_000n,
    claims: [
      {
        kind: "PortfolioNAV",
        config,
        stateUtxo: stateUtxo0,
        state: state0,
        configRef: configUtxo.ref,
      },
    ],
  });
  const depPlan = buildSyncTx({
    config,
    configRef: configUtxo.ref,
    stateUtxo: stateUtxo0,
    state: state0,
    op: { kind: "Deposit", grossAssets: 60_000_000n, minShares: 1n },
    receiver: VK_USER,
    userInputs: [userFund1],
    valuation: val0,
    globalRefs: GLOBAL_REFS,
    slotConfig: SLOT_CFG,
    txLower: BASE_TIME + 10_000n,
    txUpper: BASE_TIME + 60_000n,
  });
  const depMinted = decodeStateDatum(depPlan.outputs[0]!.datum!).economicSupply;
  const depRes = await verifyAndExec(adapter, "SundaeV4.SyncDeposit(Initial)", depPlan, colUser, {
    userCredentials: [VK_USER.paymentCredential],
    allowedWithdrawZeroScripts: [RIG.modules.syncLogic!, SUNDAE_VALUATION.hash],
    valuationValidatorScriptHash: SUNDAE_VALUATION.hash,
    expectedMint: { [shareKey]: depMinted },
    allowedSigners: [],
  });
  const stateUtxo1 = depRes.produced[0]!;
  const state1 = decodeStateDatum(stateUtxo1.datum!);
  assert.equal(state1.idleAssets, 60_000_000n);

  return {
    adapter,
    config,
    configUtxo,
    stateUtxo: stateUtxo1,
    state: state1,
    colAdmin,
    colMgr,
    colUser,
    colStranger,
    userFund2,
    mgrFund,
    strangerFund,
    adminFund,
    vaultId,
    shareKey,
  };
}

/**
 * Simulate an asynchronous Preview SundaeSwap V4 scooper filling an order UTxO
 * and delivering the exact `destination` output (`Address(Script(adapterHash), None)`,
 * forwarded beacon NFT, inline `PositionSlotDatum`, and swap proceeds).
 */
function simulateScoopReceiptUtxo(params: {
  readonly adapter: UplcTxAdapter;
  readonly txTag: number;
  readonly orderUtxo: Utxo;
  readonly filledAsset: "USDr" | "Ada";
  readonly filledQty: bigint;
  readonly griefDust?: boolean;
  readonly griefRefScript?: { readonly hash: Hash28; readonly cborHex: string };
}): Utxo {
  const order = decodeSundaeV4BasicOrder(params.orderUtxo.datum!);
  const receiptDatum = encodeSundaeV4PositionSlotDatum({
    vaultId: order.vaultId,
    slotId: order.slotId,
    adapterHash: order.adapterHash,
    slotState: order.slotState,
  });
  let val = mkValue(order.slotState.orderDeposit);
  val = addAssetToValue(
    val,
    { kind: "NativeAsset", policy: order.adapterHash, name: order.slotId },
    1n,
  );
  val =
    params.filledAsset === "USDr"
      ? addAssetToValue(
          val,
          {
            kind: "NativeAsset",
            policy: PREVIEW_USDR_V4_ADAPTER_CONFIG.targetPolicy,
            name: PREVIEW_USDR_V4_ADAPTER_CONFIG.targetName,
          },
          params.filledQty,
        )
      : addAssetToValue(val, { kind: "Ada" }, params.filledQty);
  if (params.griefDust) {
    val = addAssetToValue(
      val,
      { kind: "NativeAsset", policy: "77".repeat(28), name: "dead" },
      1n,
    );
  }
  const receipt: Utxo = {
    ...mkUtxo(
      params.txTag,
      0,
      { paymentCredential: { type: "Script", hash: order.destScript }, stakeCredential: null },
      val,
      receiptDatum,
    ),
    ...(params.griefRefScript
      ? {
          referenceScriptHash: params.griefRefScript.hash,
          referenceScriptCbor: params.griefRefScript.cborHex,
          referenceScriptVersion: 3 as const,
        }
      : {}),
  };
  params.adapter.removeUtxo(params.orderUtxo.ref);
  params.adapter.registerUtxo(receipt);
  return receipt;
}

describe("SundaeSwap V4 + CVS-3 V3 UPLC Co-Execution — Suite 1: Full 2-Hop Buy -> Live Valuation -> Reconcile -> Sell -> Permissionless Sweep", () => {
  it("executes Genesis -> SyncDeposit -> Buy Hop 1 -> Live Slot Valuations -> Reconcile Buy -> CheckpointNAV -> Sell Hop 1 -> Permissionless Sell Sweep in real UPLC", async () => {
    const env = await bootstrapManagedVault(0x10);
    const { adapter, config, configUtxo, colMgr, colUser, colStranger, shareKey } = env;

    // 1. Buy Hop 1 (`Allocate`): Lock 10 ADA into real Preview SundaeSwap V4 `order.spend` (`8a7ecdaf...`)
    const buyDeadline = BASE_TIME + 300_000n;
    const { plan: buyPlan, slotId: buySlotId } = buildSundaeV4BuyOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: env.stateUtxo,
      state: env.state,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      amount: 10_000_000n,
      minTargetOut: 24_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: buyDeadline,
      addedStorageLovelace: 1_000_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 70_000n,
      txUpper: BASE_TIME + 120_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const buyRes = await verifyAndExec(adapter, "SundaeV4.BuyHop1(Allocate)", buyPlan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
      expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buySlotId)]: 1n },
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const stateUtxo2 = buyRes.produced[0]!;
    const buyOrderUtxo = buyRes.produced[1]!;
    const state2 = decodeStateDatum(stateUtxo2.datum!);
    assert.equal(state2.idleAssets, 50_000_000n);
    assert.equal(state2.managed?.positionSlots.length, 1);
    assert.equal(state2.managed?.positionSlots[0]?.slotId, buySlotId);
    assert.equal(buyOrderUtxo.address.paymentCredential.hash, ORDER_SCRIPT.hash);
    assert.equal(buyOrderUtxo.value.lovelace, 10_000_000n + ORDER_DEPOSIT + SCOOPER_FEE);
    assert.equal(buyOrderUtxo.value.assets[assetKey(SUNDAE_ADAPTER.hash, buySlotId)], 1n);

    // 2. Live SyncDeposit while Buy order is UNSCOPED (Mode 1 prices pending Buy order at `order.spend`)
    const { valuationInput: valPendingBuy, grossAssetsByVault: grossPending } =
      buildSundaeV4Mode1ValuationEnvelope({
        poolConfig: PREVIEW_POOL_CONFIG,
        valuationRefScript: SUNDAE_VALUATION_REF,
        poolUtxo: PREVIEW_POOL_UTXO,
        validFrom: BASE_TIME + 130_000n,
        validTo: BASE_TIME + 250_000n,
        claims: [
          {
            kind: "PortfolioNAV",
            config,
            stateUtxo: stateUtxo2,
            state: state2,
            slotBeaconRefs: [buyOrderUtxo],
            configRef: configUtxo.ref,
          },
        ],
      });
    assert.ok(grossPending[env.vaultId]! > 59_000_000n && grossPending[env.vaultId]! <= 60_000_000n);
    const depPendingPlan = buildSyncTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stateUtxo2,
      state: state2,
      op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
      receiver: VK_USER,
      userInputs: [env.userFund2],
      valuation: valPendingBuy,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 140_000n,
      txUpper: BASE_TIME + 190_000n,
    });
    const depPendingMinted =
      decodeStateDatum(depPendingPlan.outputs[0]!.datum!).economicSupply - state2.economicSupply;
    const depPendingRes = await verifyAndExec(
      adapter,
      "SundaeV4.SyncDeposit(UnscoopedBuySlot)",
      depPendingPlan,
      colUser,
      {
        userCredentials: [VK_USER.paymentCredential],
        allowedWithdrawZeroScripts: [RIG.modules.syncLogic!, SUNDAE_VALUATION.hash],
        valuationValidatorScriptHash: SUNDAE_VALUATION.hash,
        expectedMint: { [shareKey]: depPendingMinted },
        allowedSigners: [],
      },
    );
    const stateUtxo3 = depPendingRes.produced[0]!;
    const state3 = decodeStateDatum(stateUtxo3.datum!);
    assert.equal(state3.idleAssets, 55_000_000n);

    // 3. Simulate Preview Scooper filling the Buy order -> Griefed receipt (dust token, C-3!)
    const buyReceiptUtxo = simulateScoopReceiptUtxo({
      adapter,
      txTag: 0xa1,
      orderUtxo: buyOrderUtxo,
      filledAsset: "USDr",
      filledQty: 24_162_192n,
      griefDust: true,
    });

    // 3b. CheckpointNAV pricing live SCOOPED BUY RECEIPT (Slot State #2)
    const { valuationInput: valScoopedBuy } = buildSundaeV4Mode1ValuationEnvelope({
      poolConfig: PREVIEW_POOL_CONFIG,
      valuationRefScript: SUNDAE_VALUATION_REF,
      poolUtxo: PREVIEW_POOL_UTXO,
      validFrom: BASE_TIME + 185_000n,
      validTo: BASE_TIME + 260_000n,
      claims: [
        {
          kind: "PortfolioNAV",
          config,
          stateUtxo: stateUtxo3,
          state: state3,
          slotBeaconRefs: [buyReceiptUtxo],
          configRef: configUtxo.ref,
        },
      ],
    });
    const cpScoopedBuyRes = await verifyAndExec(
      adapter,
      "SundaeV4.CheckpointNAV(ScoopedBuyReceipt)",
      buildCheckpointNavTx({
        config,
        configRef: configUtxo.ref,
        stateUtxo: stateUtxo3,
        state: state3,
        valuation: valScoopedBuy,
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: BASE_TIME + 190_000n,
        txUpper: BASE_TIME + 198_000n,
        signers: [KP_MANAGER!.vkh],
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_VALUATION.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        valuationValidatorScriptHash: SUNDAE_VALUATION.hash,
        expectedMint: {},
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stateUtxo3b = cpScoopedBuyRes.produced[0]!;
    const state3b = decodeStateDatum(stateUtxo3b.datum!);

    // 4. Buy Hop 2a (`Rebalance`): Reconcile griefed Buy receipt into `StateDatum` (dust swept externally!)
    const { plan: recBuyPlan } = buildSundaeV4ReconcileBuyTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stateUtxo3b,
      state: state3b,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      receiptUtxo: buyReceiptUtxo,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 200_000n,
      txUpper: BASE_TIME + 240_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const recBuyRes = await verifyAndExec(
      adapter,
      "SundaeV4.BuyHop2a(ReconcileRebalance)",
      recBuyPlan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buySlotId)]: -1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stateUtxo4 = recBuyRes.produced[0]!;
    const state4 = decodeStateDatum(stateUtxo4.datum!);
    assert.equal(state4.managed?.positionSlots.length, 0);
    assert.equal(stateUtxo4.value.assets[USDR_KEY], 24_162_192n);

    // 5. CheckpointNAV with Mode 1 CLMM pricing (Tier-1 24,162,192 USDr == 9,801,185 lovelace!)
    const { valuationInput: valTier1, grossAssetsByVault: grossTier1 } =
      buildSundaeV4Mode1ValuationEnvelope({
        poolConfig: PREVIEW_POOL_CONFIG,
        valuationRefScript: SUNDAE_VALUATION_REF,
        poolUtxo: PREVIEW_POOL_UTXO,
        validFrom: BASE_TIME + 240_000n,
        validTo: BASE_TIME + 360_000n,
        claims: [
          {
            kind: "AssetPrice",
            queries: [
              { kind: "ConvertToShares", inputQty: 10_000_000n },
              { kind: "ConvertToAssets", inputQty: 24_162_192n },
              { kind: "PreviewRedeem", inputQty: 24_162_192n },
            ],
          },
          {
            kind: "PortfolioNAV",
            config,
            stateUtxo: stateUtxo4,
            state: state4,
            configRef: configUtxo.ref,
          },
        ],
      });
    assert.equal(grossTier1[env.vaultId], 55_000_000n + 9_801_185n);
    const cpPlan = buildCheckpointNavTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stateUtxo4,
      state: state4,
      valuation: valTier1,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 250_000n,
      txUpper: BASE_TIME + 290_000n,
      signers: [KP_MANAGER!.vkh],
    });
    const cpRes = await verifyAndExec(adapter, "SundaeV4.CheckpointNAV(Tier1)", cpPlan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_VALUATION.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      valuationValidatorScriptHash: SUNDAE_VALUATION.hash,
      expectedMint: {},
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const stateUtxo5 = cpRes.produced[0]!;
    const state5 = decodeStateDatum(stateUtxo5.datum!);

    // 6. Sell Hop 1 (`Unwind(0, None, Some(sellSlot))`): Post Sell order for all 24,162,192 USDr -> >= 9,500,000 lovelace
    const sellDeadline = BASE_TIME + 500_000n;
    const { plan: sellPlan, slotId: sellSlotId } = buildSundaeV4SellOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stateUtxo5,
      state: state5,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      sellTargetQty: 24_162_192n,
      minUnderlyingOut: 9_500_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: sellDeadline,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 300_000n,
      txUpper: BASE_TIME + 350_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const sellRes = await verifyAndExec(
      adapter,
      "SundaeV4.SellHop1(UnwindOpenSlot)",
      sellPlan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, sellSlotId)]: 1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stateUtxo6 = sellRes.produced[0]!;
    const sellOrderUtxo = sellRes.produced[1]!;
    const state6 = decodeStateDatum(stateUtxo6.datum!);
    assert.equal(stateUtxo6.value.assets[USDR_KEY] ?? 0n, 0n);
    assert.equal(state6.managed?.positionSlots[0]?.slotId, sellSlotId);
    assert.equal(sellOrderUtxo.value.assets[USDR_KEY], 24_162_192n);

    // 6b. CheckpointNAV pricing live UNSCOPED SELL ORDER (Slot State #3)
    const { valuationInput: valPendingSell } = buildSundaeV4Mode1ValuationEnvelope({
      poolConfig: PREVIEW_POOL_CONFIG,
      valuationRefScript: SUNDAE_VALUATION_REF,
      poolUtxo: PREVIEW_POOL_UTXO,
      validFrom: BASE_TIME + 355_000n,
      validTo: BASE_TIME + 450_000n,
      claims: [
        {
          kind: "PortfolioNAV",
          config,
          stateUtxo: stateUtxo6,
          state: state6,
          slotBeaconRefs: [sellOrderUtxo],
          configRef: configUtxo.ref,
        },
      ],
    });
    const cpPendingSellRes = await verifyAndExec(
      adapter,
      "SundaeV4.CheckpointNAV(UnscoopedSellSlot)",
      buildCheckpointNavTx({
        config,
        configRef: configUtxo.ref,
        stateUtxo: stateUtxo6,
        state: state6,
        valuation: valPendingSell,
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: BASE_TIME + 360_000n,
        txUpper: BASE_TIME + 400_000n,
        signers: [KP_MANAGER!.vkh],
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_VALUATION.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        valuationValidatorScriptHash: SUNDAE_VALUATION.hash,
        expectedMint: {},
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stateUtxo6b = cpPendingSellRes.produced[0]!;
    const state6b = decodeStateDatum(stateUtxo6b.datum!);

    // 7. Simulate Preview Scooper filling Sell order -> Receipt at `Script(SUNDAE_ADAPTER.hash)` with 9,801,185 lovelace proceeds
    const sellReceiptUtxo = simulateScoopReceiptUtxo({
      adapter,
      txTag: 0xa2,
      orderUtxo: sellOrderUtxo,
      filledAsset: "Ada",
      filledQty: 9_801_185n,
      griefDust: true,
    });

    // 7b. CheckpointNAV pricing live SCOOPED SELL RECEIPT (Slot State #4)
    const { valuationInput: valScoopedSell } = buildSundaeV4Mode1ValuationEnvelope({
      poolConfig: PREVIEW_POOL_CONFIG,
      valuationRefScript: SUNDAE_VALUATION_REF,
      poolUtxo: PREVIEW_POOL_UTXO,
      validFrom: BASE_TIME + 405_000n,
      validTo: BASE_TIME + 495_000n,
      claims: [
        {
          kind: "PortfolioNAV",
          config,
          stateUtxo: stateUtxo6b,
          state: state6b,
          slotBeaconRefs: [sellReceiptUtxo],
          configRef: configUtxo.ref,
        },
      ],
    });
    const cpScoopedSellRes = await verifyAndExec(
      adapter,
      "SundaeV4.CheckpointNAV(ScoopedSellReceipt)",
      buildCheckpointNavTx({
        config,
        configRef: configUtxo.ref,
        stateUtxo: stateUtxo6b,
        state: state6b,
        valuation: valScoopedSell,
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: BASE_TIME + 410_000n,
        txUpper: BASE_TIME + 450_000n,
        signers: [KP_MANAGER!.vkh],
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_VALUATION.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        valuationValidatorScriptHash: SUNDAE_VALUATION.hash,
        expectedMint: {},
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stateUtxo6c = cpScoopedSellRes.produced[0]!;
    const state6c = decodeStateDatum(stateUtxo6c.datum!);

    // 8. Sell Hop 2a (`Unwind`) — PERMISSIONLESS POST-DEADLINE sweep of griefed Sell receipt by Stranger!
    const { plan: sweepSellPlan } = buildSundaeV4ReconcileSellTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stateUtxo6c,
      state: state6c,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      receiptUtxo: sellReceiptUtxo,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: sellDeadline + 5_000n,
      txUpper: sellDeadline + 40_000n,
      signers: [KP_STRANGER!.vkh],
    });
    const sweepRes = await verifyAndExec(
      adapter,
      "SundaeV4.SellHop2a(PermissionlessSweep)",
      sweepSellPlan,
      colStranger,
      {
        userCredentials: [VK_STRANGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, sellSlotId)]: -1n },
        allowedSigners: [KP_STRANGER!.vkh],
      },
    );
    const stateFinal = decodeStateDatum(sweepRes.produced[0]!.datum!);
    assert.equal(stateFinal.managed?.positionSlots.length, 0);
    assert.equal(stateFinal.idleAssets, 55_000_000n + 9_801_185n);
  });
});

describe("SundaeSwap V4 + CVS-3 V3 UPLC Co-Execution — Suite 2: Real Preview order.spend (8a7ecdaf...) Cancel & Permissionless Post-Deadline Recovery", () => {
  it("co-executes real Preview order.spend Constr 0 [] on Manager Cancel, Permissionless Paused Post-Deadline Cancel, Healthy Sell Cancel, and Impaired Sell Re-Post", async () => {
    const env = await bootstrapManagedVault(0x20);
    const { adapter, config, configUtxo, colAdmin, colMgr, colStranger } = env;

    // A. Buy Hop 1 -> Manager Cancel co-executing REAL Preview `order.spend` (`8a7ecdaf...`)
    const dl1 = BASE_TIME + 300_000n;
    const buy1 = buildSundaeV4BuyOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: env.stateUtxo,
      state: env.state,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      amount: 12_000_000n,
      minTargetOut: 28_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: dl1,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 70_000n,
      txUpper: BASE_TIME + 120_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const buy1Res = await verifyAndExec(adapter, "SundaeV4.BuyHop1(CancelSetup)", buy1.plan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
      expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy1.slotId)]: 1n },
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const cancel1 = buildSundaeV4CancelBuyTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: buy1Res.produced[0]!,
      state: decodeStateDatum(buy1Res.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo: buy1Res.produced[1]!,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 130_000n,
      txUpper: BASE_TIME + 170_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const cancel1Res = await verifyAndExec(
      adapter,
      "SundaeV4.RealOrderSpend.ManagerCancel",
      cancel1.plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy1.slotId)]: -1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stAfterCancel1 = decodeStateDatum(cancel1Res.produced[0]!.datum!);
    assert.equal(stAfterCancel1.idleAssets, 60_000_000n);
    assert.equal(stAfterCancel1.managed?.positionSlots.length, 0);

    // B. Buy Hop 1 -> Pause Strategy (`PAUSE_STRATEGY`) -> Permissionless Stranger Cancel after deadline!
    const dl2 = BASE_TIME + 400_000n;
    const buy2 = buildSundaeV4BuyOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: cancel1Res.produced[0]!,
      state: stAfterCancel1,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      amount: 15_000_000n,
      minTargetOut: 35_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: dl2,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 180_000n,
      txUpper: BASE_TIME + 230_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const buy2Res = await verifyAndExec(
      adapter,
      "SundaeV4.BuyHop1(PermRecoverySetup)",
      buy2.plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy2.slotId)]: 1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    // Guardian pauses strategy (flag 8 = PAUSE_STRATEGY) until well after deadline
    const pausePlan = buildSetPauseTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: buy2Res.produced[0]!,
      state: decodeStateDatum(buy2Res.produced[0]!.datum!),
      newFlags: 8,
      expiresAt: dl2 + 500_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 240_000n,
      txUpper: BASE_TIME + 280_000n,
      auth: { kind: "Key", vkh: KP_ADMIN!.vkh },
    });
    const pauseRes = await verifyAndExec(adapter, "SundaeV4.SetPause(Strategy)", pausePlan, colAdmin, {
      userCredentials: [VK_ADMIN.paymentCredential],
      allowedWithdrawZeroScripts: [RIG.modules.adminLogic!],
      expectedMint: {},
      allowedSigners: [KP_ADMIN!.vkh],
    });
    // Stranger (ZERO manager signature, strategy PAUSED) cancels real Preview `order.spend` after deadline!
    const permCancel = buildSundaeV4CancelBuyTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: pauseRes.produced[0]!,
      state: decodeStateDatum(pauseRes.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo: buy2Res.produced[1]!,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: dl2 + 10_000n,
      txUpper: dl2 + 60_000n,
      signers: [KP_STRANGER!.vkh],
    });
    const permRes = await verifyAndExec(
      adapter,
      "SundaeV4.RealOrderSpend.PermissionlessRecovery",
      permCancel.plan,
      colStranger,
      {
        userCredentials: [VK_STRANGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy2.slotId)]: -1n },
        allowedSigners: [KP_STRANGER!.vkh],
      },
    );
    const stAfterPerm = decodeStateDatum(permRes.produced[0]!.datum!);
    assert.equal(stAfterPerm.idleAssets, 60_000_000n);
    assert.equal(stAfterPerm.managed?.positionSlots.length, 0);

    // Clear pause so we can test Sell Cancel (Healthy) & Sell Re-Post (Impaired)
    const unpausePlan = buildSetPauseTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: permRes.produced[0]!,
      state: stAfterPerm,
      newFlags: 0,
      expiresAt: null,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: dl2 + 70_000n,
      txUpper: dl2 + 110_000n,
      auth: { kind: "Key", vkh: KP_ADMIN!.vkh },
    });
    const unpauseRes = await verifyAndExec(adapter, "SundaeV4.ClearPause", unpausePlan, colAdmin, {
      userCredentials: [VK_ADMIN.paymentCredential],
      allowedWithdrawZeroScripts: [RIG.modules.adminLogic!],
      expectedMint: {},
      allowedSigners: [KP_ADMIN!.vkh],
    });

    // Acquire 24,162,192 USDr on StateDatum via Buy Hop 1 -> Simulated Scoop -> Reconcile Buy
    const t0 = dl2 + 120_000n;
    const buy3 = buildSundaeV4BuyOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: unpauseRes.produced[0]!,
      state: decodeStateDatum(unpauseRes.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      amount: 10_000_000n,
      minTargetOut: 24_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: t0 + 300_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: t0,
      txUpper: t0 + 40_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const buy3Res = await verifyAndExec(adapter, "SundaeV4.BuyHop1(SellSetup)", buy3.plan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
      expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy3.slotId)]: 1n },
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const rec3 = simulateScoopReceiptUtxo({
      adapter,
      txTag: 0xa3,
      orderUtxo: buy3Res.produced[1]!,
      filledAsset: "USDr",
      filledQty: 24_162_192n,
    });
    const rec3Res = await verifyAndExec(
      adapter,
      "SundaeV4.ReconcileBuy(SellSetup)",
      buildSundaeV4ReconcileBuyTx({
        config,
        configRef: configUtxo.ref,
        stateUtxo: buy3Res.produced[0]!,
        state: decodeStateDatum(buy3Res.produced[0]!.datum!),
        adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
        adapterHash: SUNDAE_ADAPTER.hash,
        adapterRefScript: SUNDAE_ADAPTER_REF,
        receiptUtxo: rec3,
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: t0 + 50_000n,
        txUpper: t0 + 90_000n,
        auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
        signers: [KP_MANAGER!.vkh],
      }).plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy3.slotId)]: -1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );

    // C. Sell Hop 1 -> Healthy Cancel (`Rebalance` co-executing REAL Preview `order.spend` `Constr 0 []`)
    const sell1 = buildSundaeV4SellOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: rec3Res.produced[0]!,
      state: decodeStateDatum(rec3Res.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      sellTargetQty: 24_162_192n,
      minUnderlyingOut: 9_600_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: t0 + 400_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: t0 + 100_000n,
      txUpper: t0 + 140_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const sell1Res = await verifyAndExec(adapter, "SundaeV4.SellHop1(CancelSetup)", sell1.plan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
      expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, sell1.slotId)]: 1n },
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const cancelSell = buildSundaeV4CancelSellTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: sell1Res.produced[0]!,
      state: decodeStateDatum(sell1Res.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo: sell1Res.produced[1]!,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: t0 + 150_000n,
      txUpper: t0 + 190_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const cancelSellRes = await verifyAndExec(
      adapter,
      "SundaeV4.RealOrderSpend.HealthySellCancel",
      cancelSell.plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, sell1.slotId)]: -1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    assert.equal(cancelSellRes.produced[0]!.value.assets[USDR_KEY], 24_162_192n);

    // D. Sell Hop 1 -> SetHealth(Impaired) -> Atomic Sell Re-Post (`Unwind(0, Some, Some)` while Impaired!)
    const sell2 = buildSundaeV4SellOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: cancelSellRes.produced[0]!,
      state: decodeStateDatum(cancelSellRes.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      sellTargetQty: 24_162_192n,
      minUnderlyingOut: 9_600_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: t0 + 500_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: t0 + 200_000n,
      txUpper: t0 + 240_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const sell2Res = await verifyAndExec(adapter, "SundaeV4.SellHop1(ImpairedSetup)", sell2.plan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
      expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, sell2.slotId)]: 1n },
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const impairRes = await verifyAndExec(
      adapter,
      "SundaeV4.SetHealth(Impaired)",
      buildSetHealthTx({
        config,
        configRef: configUtxo.ref,
        stateUtxo: sell2Res.produced[0]!,
        state: decodeStateDatum(sell2Res.produced[0]!.datum!),
        newHealth: { kind: "Impaired" },
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: t0 + 250_000n,
        txUpper: t0 + 290_000n,
        auth: { kind: "Key", vkh: KP_ADMIN!.vkh },
      }),
      colAdmin,
      {
        userCredentials: [VK_ADMIN.paymentCredential],
        allowedWithdrawZeroScripts: [RIG.modules.adminLogic!],
        expectedMint: {},
        allowedSigners: [KP_ADMIN!.vkh],
      },
    );
    const repost = buildSundaeV4RepostSellTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: impairRes.produced[0]!,
      state: decodeStateDatum(impairRes.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo: sell2Res.produced[1]!,
      newMinUnderlyingOut: 9_100_000n,
      newDeadlinePosixMs: t0 + 700_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: t0 + 300_000n,
      txUpper: t0 + 340_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const repostRes = await verifyAndExec(
      adapter,
      "SundaeV4.RealOrderSpend.ImpairedSellRepost",
      repost.plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: {
          [assetKey(SUNDAE_ADAPTER.hash, sell2.slotId)]: -1n,
          [assetKey(SUNDAE_ADAPTER.hash, repost.newSlotId)]: 1n,
        },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stRepost = decodeStateDatum(repostRes.produced[0]!.datum!);
    assert.equal(stRepost.health.kind, "Impaired");
    assert.equal(stRepost.managed?.positionSlots.length, 1);
    assert.equal(stRepost.managed?.positionSlots[0]?.slotId, repost.newSlotId);
    assert.equal(stRepost.managed?.positionSlots[0]?.deployedPrincipal, 9_100_000n);

    // E. Flow 7b (C-2 regression): Scooped Buy Receipt Liquidated Directly to Sell Order while `Impaired`!
    // First sweep reposted Sell order, restore Healthy, open Buy order, set Impaired, scoop Buy, then liquidate!
    const envC2 = await bootstrapManagedVault(0x21);
    const c2Buy = buildSundaeV4BuyOrderTx({
      config: envC2.config,
      configRef: envC2.configUtxo.ref,
      stateUtxo: envC2.stateUtxo,
      state: envC2.state,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      amount: 10_000_000n,
      minTargetOut: 24_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: BASE_TIME + 400_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 70_000n,
      txUpper: BASE_TIME + 120_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const c2BuyRes = await verifyAndExec(
      envC2.adapter,
      "SundaeV4.BuyHop1(C2LiquidateSetup)",
      c2Buy.plan,
      envC2.colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, c2Buy.slotId)]: 1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const c2ImpairRes = await verifyAndExec(
      envC2.adapter,
      "SundaeV4.SetHealth(ImpairedC2)",
      buildSetHealthTx({
        config: envC2.config,
        configRef: envC2.configUtxo.ref,
        stateUtxo: c2BuyRes.produced[0]!,
        state: decodeStateDatum(c2BuyRes.produced[0]!.datum!),
        newHealth: { kind: "Impaired" },
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: BASE_TIME + 130_000n,
        txUpper: BASE_TIME + 170_000n,
        auth: { kind: "Key", vkh: KP_ADMIN!.vkh },
      }),
      envC2.colAdmin,
      {
        userCredentials: [VK_ADMIN.paymentCredential],
        allowedWithdrawZeroScripts: [RIG.modules.adminLogic!],
        expectedMint: {},
        allowedSigners: [KP_ADMIN!.vkh],
      },
    );
    const c2BuyReceipt = simulateScoopReceiptUtxo({
      adapter: envC2.adapter,
      txTag: 0xa6,
      orderUtxo: c2BuyRes.produced[1]!,
      filledAsset: "USDr",
      filledQty: 24_162_192n,
      griefDust: true,
      griefRefScript: { hash: SUNDAE_ADAPTER.hash, cborHex: SUNDAE_ADAPTER.compiledCodeHex },
    });
    const c2Liq = buildSundaeV4LiquidateBuyReceiptTx({
      config: envC2.config,
      configRef: envC2.configUtxo.ref,
      stateUtxo: c2ImpairRes.produced[0]!,
      state: decodeStateDatum(c2ImpairRes.produced[0]!.datum!),
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      receiptUtxo: c2BuyReceipt,
      minUnderlyingOut: 9_500_000n,
      deadlinePosixMs: BASE_TIME + 500_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 180_000n,
      txUpper: BASE_TIME + 220_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const c2LiqRes = await verifyAndExec(
      envC2.adapter,
      "SundaeV4.ImpairedBuyReceiptLiquidateToSell",
      c2Liq.plan,
      envC2.colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
        expectedMint: {
          [assetKey(SUNDAE_ADAPTER.hash, c2Buy.slotId)]: -1n,
          [assetKey(SUNDAE_ADAPTER.hash, c2Liq.newSlotId)]: 1n,
        },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const stC2 = decodeStateDatum(c2LiqRes.produced[0]!.datum!);
    assert.equal(stC2.health.kind, "Impaired");
    assert.equal(stC2.managed?.positionSlots[0]?.slotId, c2Liq.newSlotId);
    assert.equal(stC2.managed?.positionSlots[0]?.deployedPrincipal, 9_500_000n);
  });
});

describe("SundaeSwap V4 + CVS-3 V3 UPLC Co-Execution — Suite 3: Adversarial Negative Invariants", () => {
  it("rejects pre-deadline permissionless cancel, skimmed refund, tampered owner, decoy managed_logic, sibling escrow drain, and missing beacon ref in real UPLC", async () => {
    const env = await bootstrapManagedVault(0x30);
    const { adapter, config, configUtxo, colMgr, colUser, colStranger } = env;

    // 1. Place valid Buy order first
    const dl = BASE_TIME + 300_000n;
    const buy = buildSundaeV4BuyOrderTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: env.stateUtxo,
      state: env.state,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      amount: 10_000_000n,
      minTargetOut: 24_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: dl,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 70_000n,
      txUpper: BASE_TIME + 120_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });

    // Negative 1: Tamper `BasicOrder.owner` to attacker VKH -> rejected by `sundaeswap_v4_adapter`
    const tamperedOwnerOrder = {
      ...buy.plan.outputs[1]!,
      datum: pdConstr(0, [
        pdConstr(0, [pdBytes(KP_STRANGER!.vkh)]),
        ...(buy.plan.outputs[1]!.datum!.kind === "constr"
          ? buy.plan.outputs[1]!.datum!.fields.slice(1)
          : []),
      ]),
    };
    await assertUplcRejected(
      () =>
        adapter.buildAndEvaluate(
          addCollateral(
            { ...buy.plan, outputs: [buy.plan.outputs[0]!, tamperedOwnerOrder] },
            colMgr,
          ),
        ),
      "Tampered BasicOrder.owner",
    );

    // Execute valid Buy order so we can attack cancel & valuation
    const buyRes = await verifyAndExec(adapter, "SundaeV4.NegSetup.BuyHop1", buy.plan, colMgr, {
      userCredentials: [VK_MANAGER.paymentCredential],
      allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, SUNDAE_ADAPTER.hash],
      managedLogicScriptHash: MANAGED_LOGIC_HASH,
      allowedAdapterScriptHashes: [SUNDAE_ADAPTER.hash],
      expectedMint: { [assetKey(SUNDAE_ADAPTER.hash, buy.slotId)]: 1n },
      allowedSigners: [KP_MANAGER!.vkh],
    });
    const stUtxo = buyRes.produced[0]!;
    const stDatum = decodeStateDatum(stUtxo.datum!);
    const orderUtxo = buyRes.produced[1]!;

    // Negative 2: Pre-deadline permissionless cancel (stranger before deadline, no manager sig)
    const preDlCancel = buildSundaeV4CancelBuyTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stUtxo,
      state: stDatum,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: dl - 50_000n,
      txUpper: dl - 10_000n,
      signers: [KP_STRANGER!.vkh],
    });
    await assertUplcRejected(
      () => adapter.buildAndEvaluate(addCollateral(preDlCancel.plan, colStranger)),
      "Pre-deadline permissionless cancel",
    );

    // Negative 3: Skimmed cancel refund (return 9,000,000 instead of 10,000,000 offered)
    const validCancel = buildSundaeV4CancelBuyTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stUtxo,
      state: stDatum,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: dl + 10_000n,
      txUpper: dl + 50_000n,
      signers: [KP_STRANGER!.vkh],
    });
    const skimmedState = {
      ...decodeStateDatum(validCancel.plan.outputs[0]!.datum!),
      idleAssets: stDatum.idleAssets + 9_000_000n,
      managed: {
        ...decodeStateDatum(validCancel.plan.outputs[0]!.datum!).managed!,
        deployedValue: stDatum.managed!.deployedValue - 9_000_000n,
      },
    };
    const skimmedMlRed = validCancel.plan.withdrawals.map((w) => {
      if (w.credential.hash !== MANAGED_LOGIC_HASH || !w.redeemer || w.redeemer.kind !== "constr") {
        return w;
      }
      const act = w.redeemer.fields[5]!;
      assert.equal(act.kind, "constr");
      const newAct = pdConstr(act.tag, [
        act.fields[0]!,
        { kind: "int", value: 9_000_000n },
        act.fields[2]!,
        act.fields[3]!,
      ]);
      return {
        ...w,
        redeemer: pdConstr(0, [...w.redeemer.fields.slice(0, 5), newAct]),
      };
    });
    await assertUplcRejected(
      () =>
        adapter.buildAndEvaluate(
          addCollateral(
            {
              ...validCancel.plan,
              outputs: [
                {
                  ...validCancel.plan.outputs[0]!,
                  value: addAssetToValue(
                    validCancel.plan.outputs[0]!.value,
                    { kind: "Ada" },
                    -1_000_000n,
                  ),
                  datum: encodeStateDatum(skimmedState),
                },
              ],
              withdrawals: skimmedMlRed,
            },
            colStranger,
          ),
        ),
      "Skimmed cancel refund",
    );

    // Negative 3b: Wrong `order.spend` redeemer (`Constr 1 [0]` Scoop instead of Cancel `Constr 0 []`)
    await assertUplcRejected(
      () =>
        adapter.buildAndEvaluate(
          addCollateral(
            {
              ...validCancel.plan,
              spendRedeemers: validCancel.plan.spendRedeemers.map((sr) =>
                sr.inputRef.transactionId === orderUtxo.ref.transactionId &&
                sr.inputRef.outputIndex === orderUtxo.ref.outputIndex
                  ? { ...sr, redeemer: pdConstr(1, [pdInt(0n)]) }
                  : sr,
              ),
            },
            colStranger,
          ),
        ),
      "Wrong order.spend redeemer Constr 1 [0] on cancel",
    );

    // Negative 4: Missing beacon reference input during Mode 1 valuation
    const { valuationInput: validVal } = buildSundaeV4Mode1ValuationEnvelope({
      poolConfig: PREVIEW_POOL_CONFIG,
      valuationRefScript: SUNDAE_VALUATION_REF,
      poolUtxo: PREVIEW_POOL_UTXO,
      validFrom: BASE_TIME + 130_000n,
      validTo: BASE_TIME + 250_000n,
      claims: [
        {
          kind: "PortfolioNAV",
          config,
          stateUtxo: stUtxo,
          state: stDatum,
          slotBeaconRefs: [orderUtxo],
          configRef: configUtxo.ref,
        },
      ],
    });
    const depWithMissingBeacon = buildSyncTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stUtxo,
      state: stDatum,
      op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
      receiver: VK_USER,
      userInputs: [env.userFund2],
      valuation: {
        ...validVal,
        oracleRefs: [PREVIEW_POOL_UTXO.ref],
      },
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 140_000n,
      txUpper: BASE_TIME + 190_000n,
    });
    await assertUplcRejected(
      () => adapter.buildAndEvaluate(addCollateral(depWithMissingBeacon, colUser)),
      "Missing slot beacon ref during Mode 1 valuation",
    );

    // Negative 4b: Wrong `clmmCounter` (`k + 1`) rejected by `sundaeswap_v4_valuation`
    const badCounterEv = pdConstr(0, [
      validVal.envelope.evidence.kind === "constr" ? validVal.envelope.evidence.fields[0]! : pdInt(0n),
      pdInt(BigInt(FIXTURE.band.verifiedCounter) + 1n),
    ]);
    await assertUplcRejected(
      () =>
        adapter.buildAndEvaluate(
          addCollateral(
            buildSyncTx({
              config,
              configRef: configUtxo.ref,
              stateUtxo: stUtxo,
              state: stDatum,
              op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
              receiver: VK_USER,
              userInputs: [env.userFund2],
              valuation: {
                ...validVal,
                envelope: { ...validVal.envelope, evidence: badCounterEv },
              },
              globalRefs: GLOBAL_REFS,
              slotConfig: SLOT_CFG,
              txLower: BASE_TIME + 140_000n,
              txUpper: BASE_TIME + 190_000n,
            }),
            colUser,
          ),
        ),
      "Tampered clmmCounter (k + 1)",
    );

    // Negative 5: Sibling escrow UTxO drain during Buy receipt reconcile
    const rec = simulateScoopReceiptUtxo({
      adapter,
      txTag: 0xa4,
      orderUtxo,
      filledAsset: "USDr",
      filledQty: 24_162_192n,
    });
    const siblingEscrow = mkUtxo(
      0xa5,
      0,
      { paymentCredential: { type: "Script", hash: SUNDAE_ADAPTER.hash }, stakeCredential: null },
      mkValue(5_000_000n),
      null,
    );
    adapter.registerUtxo(siblingEscrow);
    const recPlan = buildSundaeV4ReconcileBuyTx({
      config,
      configRef: configUtxo.ref,
      stateUtxo: stUtxo,
      state: stDatum,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: SUNDAE_ADAPTER.hash,
      adapterRefScript: SUNDAE_ADAPTER_REF,
      receiptUtxo: rec,
      extraInputs: [siblingEscrow],
      extraSpendRedeemers: [{ inputRef: siblingEscrow.ref, redeemer: SUNDAE_V4_CANCEL_REDEEMER }],
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 150_000n,
      txUpper: BASE_TIME + 190_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    await assertUplcRejected(
      () => adapter.buildAndEvaluate(addCollateral(recPlan.plan, colMgr)),
      "Sibling escrow UTxO drain",
    );

    // Negative 6: Adapter parameterized with wrong `expected_managed_logic` fails closed
    const badEnv = await bootstrapManagedVault(0x31, WRONG_ML_ADAPTER.hash);
    const wrongMlBuy = buildSundaeV4BuyOrderTx({
      config: badEnv.config,
      configRef: badEnv.configUtxo.ref,
      stateUtxo: badEnv.stateUtxo,
      state: badEnv.state,
      adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
      adapterHash: WRONG_ML_ADAPTER.hash,
      adapterRefScript: WRONG_ML_ADAPTER_REF,
      amount: 10_000_000n,
      minTargetOut: 24_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: BASE_TIME + 300_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 70_000n,
      txUpper: BASE_TIME + 120_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    await assertUplcRejected(
      () => badEnv.adapter.buildAndEvaluate(addCollateral(wrongMlBuy.plan, badEnv.colMgr)),
      "Decoy expected_managed_logic adapter",
    );
  });
});

describe("SundaeSwap V4 Adapter Unit Tests — Suite 4: Preview Fixture Parity, CLMM Math & NativeAsset Codecs", () => {
  it("normalizes single-CBOR & double-CBOR Preview order.spend bytes, verifies hash 8a7ecdaf..., and fails closed on tampering", () => {
    const single = normalizeSundaeV4PlutusV3Script(
      FIXTURE.orderScriptSingleCborHex,
      FIXTURE.protocol.orderScriptHash,
    );
    assert.equal(single.hash, FIXTURE.protocol.orderScriptHash);
    const doubleHex = bytesToHex(wrapCborByteString(hexToBytes(FIXTURE.orderScriptSingleCborHex)));
    const unwrapped = normalizeSundaeV4PlutusV3Script(doubleHex, FIXTURE.protocol.orderScriptHash);
    assert.equal(unwrapped.compiledHex, single.compiledHex);
    assert.equal(unwrapped.hash, single.hash);
    assert.throws(
      () => normalizeSundaeV4PlutusV3Script(FIXTURE.orderScriptSingleCborHex, "00".repeat(28)),
      /hash mismatch/i,
    );
    // Reject empty payloads, non-canonical headers, and triple-CBOR
    assert.throws(() => normalizeSundaeV4PlutusV3Script("40"), /non-empty canonical/i);
    assert.throws(() => normalizeSundaeV4PlutusV3Script("4140"), /empty/i);
    assert.throws(() => normalizeSundaeV4PlutusV3Script("5801aa"), /non-empty canonical/i);
    const tripleHex = bytesToHex(wrapCborByteString(hexToBytes(doubleHex)));
    assert.throws(() => normalizeSundaeV4PlutusV3Script(tripleHex), /triple-or-more/i);
  });

  it("decodes real Preview Pool datum (edf8c9ca...), solves exact CLMM counter 17570157132, and matches 24,162,192 USDr -> 9,801,185 lovelace", () => {
    const pool = decodeSundaeV4PoolDatum(PREVIEW_POOL_UTXO.datum!);
    assert.equal(pool.id, FIXTURE.protocol.poolId);
    assert.equal(pool.balances.length, 2);
    assert.equal(pool.balances[0]!.amount, BigInt(FIXTURE.band.reserveLovelace));
    assert.equal(pool.balances[1]!.amount, BigInt(FIXTURE.band.reserveUsdrBaseUnits));
    const k = solveClmmCounter(
      pool.balances[0]!.amount,
      pool.balances[1]!.amount,
      BigInt(FIXTURE.band.lo),
      BigInt(FIXTURE.band.hi),
      BigInt(FIXTURE.band.scale),
    );
    assert.equal(k, BigInt(FIXTURE.band.verifiedCounter));
    const lovelaceOut = quoteClmmTargetToUnderlying({
      res0: pool.balances[0]!.amount,
      res1: pool.balances[1]!.amount,
      underlyingIsTok0: true,
      counter: k,
      targetQty: BigInt(FIXTURE.band.historicalPayoutUnits),
      bandLo: BigInt(FIXTURE.band.lo),
      bandHi: BigInt(FIXTURE.band.hi),
      bandScale: BigInt(FIXTURE.band.scale),
      feeBps: BigInt(FIXTURE.band.feeBps),
    });
    assert.equal(lovelaceOut, BigInt(FIXTURE.band.equivalentLovelaceAtCheckedState));
  });

  it("round-trips NativeAsset (USDM -> USDr) codecs and enforces strict decodeSundaeV4BasicOrder invariants", () => {
    const nativeCfg: SundaeV4Config = normalizeSundaeV4Config({
      ...PREVIEW_USDR_V4_ADAPTER_CONFIG,
      underlying: {
        kind: "NativeAsset",
        policy: "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad",
        name: "0014df105553444d",
      },
    });
    const encodedCfg = encodeSundaeV4Config(nativeCfg);
    assert.equal(encodedCfg.kind, "constr");
    const slotId = deriveSundaeV4SlotId({ transactionId: "ab".repeat(32), outputIndex: 2 });
    assert.equal(slotId.length, 64);
    const st: SundaeV4SlotState = {
      direction: "Buy",
      offeredQty: 500_000_000n,
      minOutQty: 490_000_000n,
      orderDeposit: 2_500_000n,
      scooperFee: 1_280_000n,
      deadlinePosixMs: BASE_TIME + 600_000n,
    };
    const pd = encodeSundaeV4BasicOrder({
      config: nativeCfg,
      adapterHash: SUNDAE_ADAPTER.hash,
      vaultId: "11".repeat(28),
      slotId,
      slotState: st,
    });
    const dec = decodeSundaeV4BasicOrder(pd);
    assert.deepEqual(dec.slotState, st);
    assert.deepEqual(dec.offeredAsset, nativeCfg.underlying);
    assert.equal(dec.ownerScript, SUNDAE_ADAPTER.hash);
    assert.equal(dec.destScript, SUNDAE_ADAPTER.hash);
    assert.equal(dec.basicOrderScript, nativeCfg.basicOrderScript);
    assert.equal(dec.feeConstraintScript, nativeCfg.feeConstraintScript);

    // Tightened decodeSundaeV4BasicOrder rejects fee != maxFee and non-unit extension
    assert.equal(pd.kind, "constr");
    const badFee = pdConstr(0, [
      pd.fields[0]!,
      pd.fields[1]!,
      pdInt(1_000_000n),
      pd.fields[3]!,
      pd.fields[4]!,
      pd.fields[5]!,
      pd.fields[6]!,
    ]);
    assert.throws(() => decodeSundaeV4BasicOrder(badFee), /fee invariant/i);
    const badExt = pdConstr(0, [...pd.fields.slice(0, 6), pdConstr(1, [])]);
    assert.throws(() => decodeSundaeV4BasicOrder(badExt), /Expected Constr tag 0/i);
  });
});

describe("SundaeSwap V4 + CVS-3 V3 UPLC Co-Execution — Suite 5: NativeAsset Underlying & Reversed Pool Orientation (C-1)", () => {
  it("executes NativeAsset (USDM) Genesis -> SyncDeposit -> Buy Hop 1 -> Reversed-Pool Mode 1 Valuation -> Real Preview order.spend Cancel in real UPLC", async () => {
    const USDM_POLICY = "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad";
    const USDM_NAME = "5553444d";
    const USDM_ASSET = { kind: "NativeAsset" as const, policy: USDM_POLICY, name: USDM_NAME };
    const USDR_ASSET = {
      kind: "NativeAsset" as const,
      policy: PREVIEW_USDR_V4_ADAPTER_CONFIG.targetPolicy,
      name: PREVIEW_USDR_V4_ADAPTER_CONFIG.targetName,
    };
    const nativeAdapterCfg: SundaeV4Config = {
      ...PREVIEW_USDR_V4_ADAPTER_CONFIG,
      underlying: USDM_ASSET,
    };
    const nativePoolBase: Omit<SundaeV4PoolConfig, "adapterHash"> = {
      ...PREVIEW_USDR_V4_POOL_BASE_CONFIG,
      underlying: USDM_ASSET,
    };
    const {
      adapter: nativeAdapterScript,
      valuation: nativeValScript,
      poolConfig: nativePoolCfg,
    } = applySundaeV4Scripts(SUNDAE_BLUEPRINT, nativeAdapterCfg, nativePoolBase, MANAGED_LOGIC_HASH);
    const nativeAdapterRef = RIG.publishScriptRef(nativeAdapterScript).ref;
    const nativeValRef = RIG.publishScriptRef(nativeValScript).ref;

    // Reversed canonical pool balances: balances[0] = USDr (target), balances[1] = USDM (underlying)!
    const poolNftName = `000de140${nativePoolCfg.poolId}`;
    const revPoolDatum = pdConstr(0, [
      pdList([
        pdList([encodeSundaeToken(USDR_ASSET), pdInt(BigInt(FIXTURE.band.reserveLovelace))]),
        pdList([encodeSundaeToken(USDM_ASSET), pdInt(BigInt(FIXTURE.band.reserveUsdrBaseUnits))]),
      ]),
      pdInt(17_570_082_212n),
      pdInt(17_570_007_295n),
      pdInt(17_570_007_295n),
      pdBytes(nativePoolCfg.poolId),
      pdList([
        pdConstr(0, [
          pdInt(100n),
          pdConstr(1, []),
          pdList([
            pdBytes(nativePoolCfg.bandModule),
            pdBytes(nativePoolCfg.feeModule),
            pdBytes(nativePoolCfg.fairnessModule),
          ]),
        ]),
      ]),
      pdList([
        pdList([pdBytes(nativePoolCfg.bandModule), pdBytes(nativePoolCfg.bandConfigHash)]),
        pdList([pdBytes(nativePoolCfg.feeModule), pdBytes(nativePoolCfg.feeConfigHash)]),
      ]),
      pdInt(5_000_000n),
      pdConstr(0, []),
    ]);
    const revPoolUtxo: Utxo = {
      ref: { transactionId: "55".repeat(32), outputIndex: 0 },
      address: {
        paymentCredential: { type: "Script", hash: nativePoolCfg.poolScript },
        stakeCredential: null,
      },
      value: mkValue(5_000_000n, {
        [USDR_KEY]: BigInt(FIXTURE.band.reserveLovelace),
        [assetKey(USDM_POLICY, USDM_NAME)]: BigInt(FIXTURE.band.reserveUsdrBaseUnits),
        [assetKey(nativePoolCfg.poolPolicy, poolNftName)]: 1n,
      }),
      datum: revPoolDatum,
      referenceScriptHash: null,
    };

    const seed = mkUtxo(0x50, 0, VK_ADMIN, mkValue(20_000_000n));
    const colAdmin = mkUtxo(0x50, 1, VK_ADMIN, mkValue(5_000_000n));
    const colMgr = mkUtxo(0x50, 2, VK_MANAGER, mkValue(5_000_000n));
    const colUser = mkUtxo(0x50, 3, VK_USER, mkValue(5_000_000n));
    const userFund = mkUtxo(
      0x50,
      4,
      VK_USER,
      mkValue(20_000_000n, { [assetKey(USDM_POLICY, USDM_NAME)]: 100_000_000n }),
    );
    const mgrFund = mkUtxo(0x50, 5, VK_MANAGER, mkValue(50_000_000n));
    const natAdapter = new UplcTxAdapter({
      rig: RIG,
      utxos: [revPoolUtxo, seed, colAdmin, colMgr, colUser, userFund, mgrFund],
      keypairs: ALL_KEYPAIRS,
      networkId: 0,
      slotConfig: SLOT_CFG,
      trackLedgerState: true,
      registeredStakeCredentials: [
        nativeAdapterScript.hash,
        nativeValScript.hash,
        MANAGED_LOGIC_HASH,
        RIG.modules.syncLogic!,
        RIG.modules.configGuard,
      ],
    });
    const vm = RIG.instantiateVaultMint(seed.ref);
    const preset = cvsPresets.managedVault({
      networkDomain: NET_DOMAIN,
      underlying: USDM_ASSET,
      shareLabel: "sv4USDM",
      modules: MANAGED_MODS,
      admin: { kind: "Key", vkh: KP_ADMIN!.vkh },
      manager: { kind: "Key", vkh: KP_MANAGER!.vkh },
      feeRecipient: VK_FEE,
      valuationValidator: nativeValScript.hash,
      allowedAdapters: [nativeAdapterScript.hash],
      maxValuationAgeMs: 300_000n,
      maxNavDeviationBps: 5_000n,
      managementBps: 0n,
      performanceBps: 0n,
    });
    const genRes = await verifyAndExec(
      natAdapter,
      "SundaeV4.NativeAsset.Genesis",
      buildInitializeVaultTx({
        vaultId: vm.hash,
        seedUtxo: seed,
        terms: preset.terms,
        modules: preset.modules,
        governance: preset.governance,
        metadata: {
          name: "CVS SundaeSwap V4 USDM",
          description: "NativeAsset Reversed-Pool SundaeSwap V4 Vault",
          ticker: "sv4USDM",
          decimals: 6,
          logo: "ipfs://sv4USDM",
          vaultId: vm.hash,
          underlying: USDM_ASSET,
          factoryPolicy: null,
        },
        txLower: BASE_TIME,
        txUpper: BASE_TIME + 60_000n,
        slotConfig: SLOT_CFG,
        globalRefs: GLOBAL_REFS,
      }),
      colAdmin,
      {
        userCredentials: [VK_ADMIN.paymentCredential],
        allowedWithdrawZeroScripts: [RIG.modules.configGuard],
        expectedMint: {
          [assetKey(vm.hash, TOKEN_CONFIG_HEX)]: 1n,
          [assetKey(vm.hash, TOKEN_STATE_HEX)]: 1n,
          [assetKey(vm.hash, refNftNameOf(preset.terms.shareProfile))]: 1n,
        },
        allowedSigners: [],
      },
    );
    const cfgUtxo = genRes.produced[0]!;
    const cfg = decodeConfigDatum(cfgUtxo.datum!);
    const st0Utxo = genRes.produced[1]!;
    const st0 = decodeStateDatum(st0Utxo.datum!);
    const shareA = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareA.kind, "NativeAsset");
    const shareK = assetKey(shareA.policy, shareA.name);

    const { valuationInput: v0 } = buildSundaeV4Mode1ValuationEnvelope({
      poolConfig: nativePoolCfg,
      valuationRefScript: nativeValRef,
      poolUtxo: revPoolUtxo,
      validFrom: BASE_TIME,
      validTo: BASE_TIME + 120_000n,
      claims: [{ kind: "PortfolioNAV", config: cfg, stateUtxo: st0Utxo, state: st0, configRef: cfgUtxo.ref }],
    });
    const depPlan = buildSyncTx({
      config: cfg,
      configRef: cfgUtxo.ref,
      stateUtxo: st0Utxo,
      state: st0,
      op: { kind: "Deposit", grossAssets: 60_000_000n, minShares: 1n },
      receiver: VK_USER,
      userInputs: [userFund],
      valuation: v0,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 10_000n,
      txUpper: BASE_TIME + 60_000n,
    });
    const depRes = await verifyAndExec(natAdapter, "SundaeV4.NativeAsset.SyncDeposit", depPlan, colUser, {
      userCredentials: [VK_USER.paymentCredential],
      allowedWithdrawZeroScripts: [RIG.modules.syncLogic!, nativeValScript.hash],
      valuationValidatorScriptHash: nativeValScript.hash,
      expectedMint: { [shareK]: decodeStateDatum(depPlan.outputs[0]!.datum!).economicSupply },
      allowedSigners: [],
    });
    const st1Utxo = depRes.produced[0]!;
    const st1 = decodeStateDatum(st1Utxo.datum!);

    // Buy Hop 1 (NativeAsset USDM -> USDr)
    const natBuy = buildSundaeV4BuyOrderTx({
      config: cfg,
      configRef: cfgUtxo.ref,
      stateUtxo: st1Utxo,
      state: st1,
      adapterConfig: nativeAdapterCfg,
      adapterHash: nativeAdapterScript.hash,
      adapterRefScript: nativeAdapterRef,
      amount: 25_000_000n,
      minTargetOut: 10_000_000n,
      orderDeposit: ORDER_DEPOSIT,
      scooperFee: SCOOPER_FEE,
      deadlinePosixMs: BASE_TIME + 300_000n,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 70_000n,
      txUpper: BASE_TIME + 120_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const natBuyRes = await verifyAndExec(
      natAdapter,
      "SundaeV4.NativeAsset.BuyHop1",
      natBuy.plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, nativeAdapterScript.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [nativeAdapterScript.hash],
        expectedMint: { [assetKey(nativeAdapterScript.hash, natBuy.slotId)]: 1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    const st2Utxo = natBuyRes.produced[0]!;
    const st2 = decodeStateDatum(st2Utxo.datum!);
    const natOrderUtxo = natBuyRes.produced[1]!;

    // Live Mode 1 CheckpointNAV on Reversed Pool Orientation (C-1!)
    const { valuationInput: vRev } = buildSundaeV4Mode1ValuationEnvelope({
      poolConfig: nativePoolCfg,
      valuationRefScript: nativeValRef,
      poolUtxo: revPoolUtxo,
      validFrom: BASE_TIME + 130_000n,
      validTo: BASE_TIME + 250_000n,
      claims: [
        {
          kind: "PortfolioNAV",
          config: cfg,
          stateUtxo: st2Utxo,
          state: st2,
          slotBeaconRefs: [natOrderUtxo],
          configRef: cfgUtxo.ref,
        },
      ],
    });
    const cpRevRes = await verifyAndExec(
      natAdapter,
      "SundaeV4.NativeAsset.CheckpointNAV(ReversedPool)",
      buildCheckpointNavTx({
        config: cfg,
        configRef: cfgUtxo.ref,
        stateUtxo: st2Utxo,
        state: st2,
        valuation: vRev,
        globalRefs: GLOBAL_REFS,
        slotConfig: SLOT_CFG,
        txLower: BASE_TIME + 140_000n,
        txUpper: BASE_TIME + 180_000n,
        signers: [KP_MANAGER!.vkh],
      }),
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, nativeValScript.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        valuationValidatorScriptHash: nativeValScript.hash,
        expectedMint: {},
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );

    // Real Preview `order.spend` Cancel (`Constr 0 []`) on NativeAsset USDM order!
    const natCancel = buildSundaeV4CancelBuyTx({
      config: cfg,
      configRef: cfgUtxo.ref,
      stateUtxo: cpRevRes.produced[0]!,
      state: decodeStateDatum(cpRevRes.produced[0]!.datum!),
      adapterConfig: nativeAdapterCfg,
      adapterHash: nativeAdapterScript.hash,
      adapterRefScript: nativeAdapterRef,
      orderScriptRef: ORDER_SCRIPT_REF,
      orderUtxo: natOrderUtxo,
      globalRefs: GLOBAL_REFS,
      slotConfig: SLOT_CFG,
      txLower: BASE_TIME + 190_000n,
      txUpper: BASE_TIME + 230_000n,
      auth: { kind: "Key", vkh: KP_MANAGER!.vkh },
      signers: [KP_MANAGER!.vkh],
    });
    const natCancelRes = await verifyAndExec(
      natAdapter,
      "SundaeV4.NativeAsset.RealOrderSpend.Cancel",
      natCancel.plan,
      colMgr,
      {
        userCredentials: [VK_MANAGER.paymentCredential],
        allowedWithdrawZeroScripts: [MANAGED_LOGIC_HASH, nativeAdapterScript.hash],
        managedLogicScriptHash: MANAGED_LOGIC_HASH,
        allowedAdapterScriptHashes: [nativeAdapterScript.hash],
        expectedMint: { [assetKey(nativeAdapterScript.hash, natBuy.slotId)]: -1n },
        allowedSigners: [KP_MANAGER!.vkh],
      },
    );
    assert.equal(decodeStateDatum(natCancelRes.produced[0]!.datum!).idleAssets, 60_000_000n);
  });
});

after(() => {
  if (BENCHMARKS.size > 0) {
    console.log("\n=== SundaeSwap V4 + CVS-3 V3 Real UPLC Co-Execution Benchmarks ===");
    for (const [name, r] of BENCHMARKS.entries()) {
      console.log(
        `  ${name.padEnd(50)} ${String(r.txBytes).padStart(5)} B | mem=${String(r.totalMem).padStart(9)} | steps=${String(r.totalSteps).padStart(11)}`,
      );
    }
  }
});
