// Opt-in Live Cardano Preview Integration Test: SundaeSwap V4 Order Cancel & Permissionless Post-Deadline Recovery
// Run via: LIVE_PREVIEW_E2E=1 node --conditions=@cvs/source --test adapters/sundaeswap-v4/test/live/order-cancel-and-recovery.live.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PAUSE_STRATEGY, type Hash28, type OutputReference } from "@cvs/core";
import {
  CARDANO_SLOT_CONFIGS,
  assetKey,
  buildConfigRefFromRead,
  buildSetPauseTx,
  buildStateUtxoFromRead,
} from "@cvs/tx";
import {
  buildVerifySubmit,
  ensureWalletFunded,
  fetchScriptUtxoFromKupo,
  getAnchoredNowMs,
  isLivePreviewEnabled,
  loadLivePreviewContext,
  reconcileVaultOnChain,
  waitUntilChainTimeMs,
  type LivePreviewContext,
} from "@cvs/testing/live";
import {
  PREVIEW_USDR_V4_ADAPTER_CONFIG,
  buildSundaeV4BuyOrderTx,
  buildSundaeV4CancelBuyTx,
} from "../../src/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PREVIEW_FIXTURE_PATH = resolve(TEST_DIR, "../fixtures/preview-v4-usdr.json");

const DEFAULT_SUNDAE_ADAPTER_HASH: Hash28 =
  "935378eec3ac1de18e1d255b474f56edfb5354207dbb8bea9cbc9969";
const DEFAULT_SUNDAE_ADAPTER_REF: OutputReference = {
  transactionId: "18539488a933f1f9b896c5150362b72ccc5cf3e71e0aa4c32073cc9b974fd338",
  outputIndex: 0,
};

const ORDER_DEPOSIT = 2_500_000n;
const SCOOPER_FEE = 1_280_000n;
const ALLOCATE_AMOUNT = 10_000_000n;
const UNFILLABLE_MIN_USDR = 500_000_000n;

function parseOptionalOutRef(raw: string | undefined, fallback: OutputReference): OutputReference {
  if (!raw) return fallback;
  const [txId, idxStr] = raw.split("#");
  assert.ok(txId && idxStr !== undefined, `Invalid OutputReference env value: ${raw}`);
  return { transactionId: txId.toLowerCase(), outputIndex: Number(idxStr) };
}

describe(
  "Live Preview: SundaeSwap V4 ManagedVault Order Cancel & Permissionless Post-Deadline Recovery",
  { skip: !isLivePreviewEnabled(), timeout: 900_000 },
  () => {
    let ctx: LivePreviewContext;
    let vaultId: Hash28;
    let vaultMintRef: OutputReference | undefined;
    let adapterHash: Hash28;
    let adapterRef: OutputReference;
    let orderScriptCborHex: string;

    before(async () => {
      ctx = await loadLivePreviewContext({ includeStranger: true });
      const fixture = JSON.parse(readFileSync(PREVIEW_FIXTURE_PATH, "utf8")) as {
        readonly orderScriptSingleCborHex: string;
      };
      orderScriptCborHex = fixture.orderScriptSingleCborHex;

      const managedVault = ctx.previewManifest.vaults.find(
        (v) => v.valuationValidatorRef !== undefined,
      );
      vaultId = ctx.env["LIVE_PREVIEW_SUNDAE_VAULT_ID"] ?? managedVault?.vaultId ?? "";
      assert.ok(
        vaultId.length === 56,
        "Requires a live Preview SundaeSwap V4 ManagedVault in deployments/preview.manifest.json or LIVE_PREVIEW_SUNDAE_VAULT_ID",
      );
      if (managedVault?.vaultMintRef) {
        vaultMintRef = {
          transactionId: managedVault.vaultMintRef.txHash,
          outputIndex: managedVault.vaultMintRef.outputIndex,
        };
      }
      adapterHash = ctx.env["LIVE_PREVIEW_SUNDAE_ADAPTER_HASH"] ?? DEFAULT_SUNDAE_ADAPTER_HASH;
      adapterRef = parseOptionalOutRef(
        ctx.env["LIVE_PREVIEW_SUNDAE_ADAPTER_REF"],
        DEFAULT_SUNDAE_ADAPTER_REF,
      );
    });

    after(async () => {
      if (ctx) await ctx.cleanup();
    });

    it("executes Manager Cancel co-executing real Preview order.spend (8a7ecdaf...)", async () => {
      const { client, operator } = ctx;
      const extraRefs = vaultMintRef ? { vaultMint: vaultMintRef } : {};
      const baseline = await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.ManagerCancel.Base", {
        openSlots: 0,
        pauseFlags: 0,
      });
      const initialIdle = baseline.onChainState.idleAssets;
      const managedLogic = baseline.onChainConfig.modules.managedLogic;
      assert.ok(managedLogic, "ManagedVault must configure managedLogic");

      const { nowMs } = await getAnchoredNowMs(client);
      const buy = buildSundaeV4BuyOrderTx({
        config: baseline.onChainConfig,
        configRef: buildConfigRefFromRead(baseline.readRes),
        stateUtxo: buildStateUtxoFromRead(baseline.onChainConfig, baseline.readRes),
        state: baseline.onChainState,
        adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
        adapterHash,
        adapterRefScript: adapterRef,
        amount: ALLOCATE_AMOUNT,
        minTargetOut: UNFILLABLE_MIN_USDR,
        orderDeposit: ORDER_DEPOSIT,
        scooperFee: SCOOPER_FEE,
        deadlinePosixMs: nowMs + 600_000n,
        globalRefs: ctx.mergedGlobalRefs(baseline.readRes, extraRefs),
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        txLower: nowMs - 15_000n,
        txUpper: nowMs + 100_000n,
        auth: { kind: "Key", vkh: operator.vkh },
        signers: [operator.vkh],
      });
      const buyTx = await buildVerifySubmit(ctx, operator, "SundaeV4.BuyHop1", buy.plan, {
        userCredentials: operator.wallet.userCredentials,
        allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
        allowedWithdrawZeroScripts: [managedLogic, adapterHash],
        managedLogicScriptHash: managedLogic,
        allowedAdapterScriptHashes: [adapterHash],
        expectedMint: { [assetKey(adapterHash, buy.slotId)]: 1n },
        allowedSigners: [operator.vkh],
        networkId: 0,
        maxFeeLovelace: 5_000_000n,
      });
      const afterBuy = await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.AfterBuy", {
        openSlots: 1,
        idleAssets: initialIdle - ALLOCATE_AMOUNT,
      });

      const orderUtxo = await fetchScriptUtxoFromKupo(
        ctx,
        buyTx.txHash,
        1,
        PREVIEW_USDR_V4_ADAPTER_CONFIG.orderScript,
      );
      const { nowMs: cancelNow } = await getAnchoredNowMs(client);
      const cancel = buildSundaeV4CancelBuyTx({
        config: afterBuy.onChainConfig,
        configRef: buildConfigRefFromRead(afterBuy.readRes),
        stateUtxo: buildStateUtxoFromRead(afterBuy.onChainConfig, afterBuy.readRes),
        state: afterBuy.onChainState,
        adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
        adapterHash,
        adapterRefScript: adapterRef,
        orderUtxo,
        providedScripts: [orderScriptCborHex],
        globalRefs: ctx.mergedGlobalRefs(afterBuy.readRes, extraRefs),
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        txLower: cancelNow - 15_000n,
        txUpper: cancelNow + 100_000n,
        auth: { kind: "Key", vkh: operator.vkh },
        signers: [operator.vkh],
      });
      await buildVerifySubmit(ctx, operator, "SundaeV4.ManagerCancel", cancel.plan, {
        userCredentials: operator.wallet.userCredentials,
        allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
        allowedWithdrawZeroScripts: [managedLogic, adapterHash],
        managedLogicScriptHash: managedLogic,
        allowedAdapterScriptHashes: [adapterHash],
        expectedMint: { [assetKey(adapterHash, buy.slotId)]: -1n },
        allowedSigners: [operator.vkh],
        networkId: 0,
        maxFeeLovelace: 5_000_000n,
      });
      await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.AfterManagerCancel", {
        openSlots: 0,
        idleAssets: initialIdle,
      });
    });

    it("executes Permissionless Post-Deadline Recovery via Stranger wallet under active PAUSE_STRATEGY with zero manager signatures", async () => {
      const { client, operator, stranger } = ctx;
      assert.ok(stranger, "Stranger wallet must be initialized for permissionless recovery test");
      await ensureWalletFunded(ctx, operator, stranger, 10_000_000n);

      const extraRefs = vaultMintRef ? { vaultMint: vaultMintRef } : {};
      const baseline = await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.PermRecovery.Base", {
        openSlots: 0,
        pauseFlags: 0,
      });
      const initialIdle = baseline.onChainState.idleAssets;
      const managedLogic = baseline.onChainConfig.modules.managedLogic;
      assert.ok(managedLogic, "ManagedVault must configure managedLogic");

      // 1. Allocate Buy Hop 1 with short 100s deadline
      const { nowMs } = await getAnchoredNowMs(client);
      const deadlinePosixMs = nowMs + 100_000n;
      const buy = buildSundaeV4BuyOrderTx({
        config: baseline.onChainConfig,
        configRef: buildConfigRefFromRead(baseline.readRes),
        stateUtxo: buildStateUtxoFromRead(baseline.onChainConfig, baseline.readRes),
        state: baseline.onChainState,
        adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
        adapterHash,
        adapterRefScript: adapterRef,
        amount: ALLOCATE_AMOUNT,
        minTargetOut: UNFILLABLE_MIN_USDR,
        orderDeposit: ORDER_DEPOSIT,
        scooperFee: SCOOPER_FEE,
        deadlinePosixMs,
        globalRefs: ctx.mergedGlobalRefs(baseline.readRes, extraRefs),
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        txLower: nowMs - 15_000n,
        txUpper: nowMs + 75_000n,
        auth: { kind: "Key", vkh: operator.vkh },
        signers: [operator.vkh],
      });
      const buyTx = await buildVerifySubmit(ctx, operator, "SundaeV4.PermBuyHop1", buy.plan, {
        userCredentials: operator.wallet.userCredentials,
        allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
        allowedWithdrawZeroScripts: [managedLogic, adapterHash],
        managedLogicScriptHash: managedLogic,
        allowedAdapterScriptHashes: [adapterHash],
        expectedMint: { [assetKey(adapterHash, buy.slotId)]: 1n },
        allowedSigners: [operator.vkh],
        networkId: 0,
        maxFeeLovelace: 5_000_000n,
      });
      const afterBuy = await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.AfterPermBuy", {
        openSlots: 1,
        idleAssets: initialIdle - ALLOCATE_AMOUNT,
      });

      // 2. Activate PAUSE_STRATEGY so manager operations are blocked
      const { nowMs: pauseNow } = await getAnchoredNowMs(client);
      await buildVerifySubmit(
        ctx,
        operator,
        "SundaeV4.SetPauseStrategy",
        buildSetPauseTx({
          config: afterBuy.onChainConfig,
          configRef: buildConfigRefFromRead(afterBuy.readRes),
          stateUtxo: buildStateUtxoFromRead(afterBuy.onChainConfig, afterBuy.readRes),
          state: afterBuy.onChainState,
          newFlags: PAUSE_STRATEGY,
          expiresAt: deadlinePosixMs + 300_000n,
          signers: [operator.vkh],
          txLower: pauseNow - 15_000n,
          txUpper: pauseNow + 100_000n,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(afterBuy.readRes, extraRefs),
        }),
        {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [afterBuy.onChainConfig.modules.adminLogic],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        },
      );
      const afterPause = await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.AfterSetPause", {
        openSlots: 1,
        pauseFlags: PAUSE_STRATEGY,
      });

      // 3. Wait past deadline, then Stranger wallet executes permissionless cancel with ZERO manager auth!
      const nowPerm = await waitUntilChainTimeMs(client, deadlinePosixMs, "SundaeV4.OrderDeadline");
      const orderUtxo = await fetchScriptUtxoFromKupo(
        ctx,
        buyTx.txHash,
        1,
        PREVIEW_USDR_V4_ADAPTER_CONFIG.orderScript,
      );
      const permCancel = buildSundaeV4CancelBuyTx({
        config: afterPause.onChainConfig,
        configRef: buildConfigRefFromRead(afterPause.readRes),
        stateUtxo: buildStateUtxoFromRead(afterPause.onChainConfig, afterPause.readRes),
        state: afterPause.onChainState,
        adapterConfig: PREVIEW_USDR_V4_ADAPTER_CONFIG,
        adapterHash,
        adapterRefScript: adapterRef,
        orderUtxo,
        providedScripts: [orderScriptCborHex],
        globalRefs: ctx.mergedGlobalRefs(afterPause.readRes, extraRefs),
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        txLower: deadlinePosixMs + 2_000n,
        txUpper: nowPerm + 100_000n,
        signers: [stranger.vkh],
      });
      await buildVerifySubmit(ctx, stranger, "SundaeV4.PermissionlessStrangerCancel", permCancel.plan, {
        userCredentials: stranger.wallet.userCredentials,
        allowedUserStakeCredentials: stranger.wallet.allowedUserStakeCredentials,
        allowedWithdrawZeroScripts: [managedLogic, adapterHash],
        managedLogicScriptHash: managedLogic,
        allowedAdapterScriptHashes: [adapterHash],
        expectedMint: { [assetKey(adapterHash, buy.slotId)]: -1n },
        allowedSigners: [stranger.vkh],
        networkId: 0,
        maxFeeLovelace: 5_000_000n,
      });
      const afterPerm = await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.AfterPermCancel", {
        openSlots: 0,
        idleAssets: initialIdle,
        pauseFlags: PAUSE_STRATEGY,
      });

      // 4. ClearPause to restore healthy unpaused vault state
      const { nowMs: clearNow } = await getAnchoredNowMs(client);
      await buildVerifySubmit(
        ctx,
        operator,
        "SundaeV4.ClearPause",
        buildSetPauseTx({
          config: afterPerm.onChainConfig,
          configRef: buildConfigRefFromRead(afterPerm.readRes),
          stateUtxo: buildStateUtxoFromRead(afterPerm.onChainConfig, afterPerm.readRes),
          state: afterPerm.onChainState,
          newFlags: 0,
          expiresAt: null,
          signers: [operator.vkh],
          txLower: clearNow - 15_000n,
          txUpper: clearNow + 100_000n,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(afterPerm.readRes, extraRefs),
        }),
        {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [afterPerm.onChainConfig.modules.adminLogic],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        },
      );
      await reconcileVaultOnChain(ctx, vaultId, "SundaeV4.AfterClearPause", {
        openSlots: 0,
        idleAssets: initialIdle,
        pauseFlags: 0,
      });
    });
  },
);
