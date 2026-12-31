// Opt-in Live Cardano Preview Integration Test: Governance, Pause, Active Fees, Health Transitions & Close
// Run via: LIVE_PREVIEW_E2E=1 node --conditions=@cvs/source --test packages/testing/test/live/governance-fees-lifecycle.live.test.ts

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  PAUSE_ASYNC_REQUEST,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  PAUSE_STRATEGY,
  type OutputReference,
} from "@cvs/core";
import {
  CARDANO_SLOT_CONFIGS,
  buildConfigRefFromRead,
  buildConfigUtxoFromRead,
  buildExecuteUpdateTx,
  buildProposeUpdateTx,
  buildSetHealthTx,
  buildSetPauseTx,
  buildStateUtxoFromRead,
  buildSyncTx,
  buildTopUpReserveTx,
  buildUpdateMetadataTx,
  decodeConfigFromRead,
  decodeStateFromRead,
} from "@cvs/tx";
import { FeeCollectorWorker } from "@cvs/keeper";
import {
  buildVerifySubmit,
  closeAndFinalizeVault,
  fetchLiveMetadataUtxo,
  getAnchoredNowMs,
  isLivePreviewEnabled,
  loadLivePreviewContext,
  pickAdaInputs,
  pickAssetInputs,
  reconcileVaultOnChain,
  runWorkerAndConfirm,
  shareAssetKeyParts,
  waitForIndexerSlot,
  waitForTxConfirmedOnKupo,
  waitUntilChainTimeMs,
  type LivePreviewContext,
} from "../../src/live/harness.ts";

function anchoredWindow(
  nowMs: bigint,
  upperAnchorMs: bigint,
  opts: {
    readonly minLower?: bigint;
    readonly maxWidthMs?: bigint;
    readonly upperLeadMs?: bigint;
    readonly alignLowerToSecond?: boolean;
  } = {},
): { readonly txLower: bigint; readonly txUpper: bigint } {
  const upperLeadMs = opts.upperLeadMs ?? 120_000n;
  let txLower = upperAnchorMs > nowMs ? nowMs : nowMs - 15_000n;
  if (opts.minLower !== undefined && txLower < opts.minLower) {
    txLower = opts.minLower;
  }
  if (opts.maxWidthMs !== undefined) {
    const minLowerForHeadroom = upperAnchorMs + 30_000n - opts.maxWidthMs;
    if (txLower < minLowerForHeadroom && minLowerForHeadroom <= upperAnchorMs) {
      txLower = minLowerForHeadroom;
    }
  }
  if (opts.alignLowerToSecond) {
    // Round UP to whole second so aligned lower never drops below minLower
    txLower = ((txLower + 999n) / 1_000n) * 1_000n;
  }
  const baseUpper = upperAnchorMs > txLower ? upperAnchorMs : txLower;
  let txUpper = baseUpper + upperLeadMs;
  if (opts.maxWidthMs !== undefined && txUpper - txLower > opts.maxWidthMs) {
    txUpper = txLower + opts.maxWidthMs;
  }
  return { txLower, txUpper };
}

describe(
  "Live Preview: Governance, Pause, Fees, Health Transitions & Lifecycle Close",
  { skip: !isLivePreviewEnabled(), timeout: 1_200_000 },
  () => {
    let ctx: LivePreviewContext;

    before(async () => {
      ctx = await loadLivePreviewContext();
    });

    after(async () => {
      if (ctx) await ctx.cleanup();
    });

    it("deploys a fee-bearing vault, verifies Pause and Impaired live Plutus rejections, executes timelocked ProposeUpdate and ExecuteUpdate, runs FeeCollectorWorker, and closes with exit fees waived", async () => {
      const { client, operator } = ctx;
      const deployer = ctx.createDeployer("governance-fees.manifest.json");

      const deployRes = await deployer.deployVault({
        shareMode: "Cip68Default",
        vaultKind: "hybrid",
        factoryRegistered: false,
        underlying: { kind: "Ada" },
        shareLabel: "svGOVFEE",
        fees: {
          entryBps: 50n,
          exitBps: 25n,
          managementBps: 500n,
          performanceBps: 1_000n,
          feeRecipient: operator.address,
        },
        governance: {
          admin: { kind: "Key", vkh: operator.vkh },
          pauseAuthority: { kind: "Key", vkh: operator.vkh },
          metadataAuthority: { kind: "Key", vkh: operator.vkh },
          timelockDelayMs: 60_000n,
          maxPauseDurationMs: 600_000n,
          minReserveTopupLovelace: 2_000_000n,
        },
        maxTxValidityMs: 120_000n,
        maxRequestTtlMs: 60_000n,
        publishVaultMintRef: true,
        metadata: {
          name: "Live Governance & Fee Vault v1",
          ticker: "svGOVFEE",
          decimals: 6,
          description: "Ephemeral Preview governance, fee, and lifecycle integration vault",
          logo: "https://steer.finance/logo.png",
        },
      });

      const vaultId = deployRes.vaultId;
      assert.ok(deployRes.record.vaultMintRef, "Expected vaultMintRef published during deploy");
      const vaultMintRef: OutputReference = {
        transactionId: deployRes.record.vaultMintRef.txHash,
        outputIndex: deployRes.record.vaultMintRef.outputIndex,
      };
      const extraRefs = { vaultMint: vaultMintRef };
      const deployConf = await waitForTxConfirmedOnKupo(ctx, deployRes.txHash, 0);
      await waitForIndexerSlot(client, deployConf.slot);

      const share = shareAssetKeyParts(vaultId, deployRes.config.terms.shareProfile);
      const afterDeploy = await reconcileVaultOnChain(ctx, vaultId, "Deploy", {
        sequence: 0n,
        configVersion: 1n,
        healthKind: "Healthy",
        exitBps: 25n,
      });
      const initStorage = afterDeploy.onChainState.storageLovelace;
      const syncLogic = deployRes.config.modules.syncLogic;
      assert.ok(syncLogic, "Hybrid vault must configure syncLogic");

      // 1. SyncDeposit (30 tADA -> entry fee accrued) + TopUpReserve (+2 tADA) + UpdateMetadata
      {
        const depGross = 30_000_000n;
        const qDep = await client.verifiedSyncQuote(vaultId, "previewDeposit", depGross, {
          includeContext: true,
        });
        const cfgDep = decodeConfigFromRead(qDep.response);
        const stDep = decodeStateFromRead(qDep.response);
        const { nowMs, upperAnchorMs } = await getAnchoredNowMs(client);
        const depWin = anchoredWindow(nowMs, upperAnchorMs, {
          minLower: stDep.fees?.lastFeeTimestamp,
          maxWidthMs: 115_000n,
        });

        await buildVerifySubmit(
          ctx,
          operator,
          "SyncDeposit (30 tADA)",
          buildSyncTx({
            config: cfgDep,
            configRef: buildConfigRefFromRead(qDep.response),
            stateUtxo: buildStateUtxoFromRead(cfgDep, qDep.response),
            state: stDep,
            op: { kind: "Deposit", grossAssets: depGross, minShares: qDep.local.shares },
            receiver: operator.address,
            receiverLovelace: 2_000_000n,
            userInputs: pickAdaInputs(
              await operator.adapter.getUtxosAt(operator.address),
              depGross + 5_000_000n,
            ),
            txLower: depWin.txLower,
            txUpper: depWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(qDep.response, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: { [share.assetKey]: qDep.local.shares },
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [syncLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const afterDep = await reconcileVaultOnChain(ctx, vaultId, "AfterSyncDeposit", {
          sequence: 1n,
          owedFeesGtZero: true,
        });

        // TopUpReserve (+2 tADA)
        const topupAdded = 2_000_000n;
        const { nowMs: nowTop, upperAnchorMs: upperTop } = await getAnchoredNowMs(client);
        const topWin = anchoredWindow(nowTop, upperTop);
        await buildVerifySubmit(
          ctx,
          operator,
          "TopUpReserve (+2 tADA)",
          buildTopUpReserveTx({
            config: afterDep.onChainConfig,
            configRef: buildConfigRefFromRead(afterDep.readRes),
            stateUtxo: buildStateUtxoFromRead(afterDep.onChainConfig, afterDep.readRes),
            state: afterDep.onChainState,
            addedLovelace: topupAdded,
            txLower: topWin.txLower,
            txUpper: topWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(afterDep.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [],
            allowedWithdrawZeroScripts: [afterDep.onChainConfig.modules.adminLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const afterTop = await reconcileVaultOnChain(ctx, vaultId, "AfterTopUpReserve", {
          sequence: 2n,
        });
        assert.equal(afterTop.onChainState.storageLovelace, initStorage + topupAdded);

        // UpdateMetadata (uniform `signers`)
        const metaUtxo = await fetchLiveMetadataUtxo(ctx, vaultId, afterTop.onChainConfig);
        await buildVerifySubmit(
          ctx,
          operator,
          "UpdateMetadata",
          buildUpdateMetadataTx({
            config: afterTop.onChainConfig,
            configRef: buildConfigRefFromRead(afterTop.readRes),
            metadataUtxo: metaUtxo,
            newMetadata: {
              name: "Live Governance & Fee Vault v2",
              ticker: "svGOVFEE",
              decimals: 6,
              description: "Updated CIP-68 metadata live on Cardano Preview",
              logo: "https://steer.finance/logo-v2.png",
              vaultId,
              underlying: { kind: "Ada" },
              factoryPolicy: null,
            },
            signers: [operator.vkh],
            globalRefs: ctx.mergedGlobalRefs(afterTop.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const detail = await client.getVault(vaultId);
        assert.equal(detail.metadata?.name, "Live Governance & Fee Vault v2");
      }

      // 2. SetPause(All) -> Live Plutus Rejection of SyncDeposit -> ClearPause -> SyncDeposit
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "PrePause");
        const allFlags = PAUSE_ENTRY | PAUSE_EXIT | PAUSE_STRATEGY | PAUSE_ASYNC_REQUEST;
        const { nowMs, upperAnchorMs } = await getAnchoredNowMs(client);
        const pauseWin = anchoredWindow(nowMs, upperAnchorMs);

        await buildVerifySubmit(
          ctx,
          operator,
          "SetPause(All)",
          buildSetPauseTx({
            config: pre.onChainConfig,
            configRef: buildConfigRefFromRead(pre.readRes),
            stateUtxo: buildStateUtxoFromRead(pre.onChainConfig, pre.readRes),
            state: pre.onChainState,
            newFlags: allFlags,
            expiresAt: pauseWin.txUpper + 390_000n,
            signers: [operator.vkh],
            txLower: pauseWin.txLower,
            txUpper: pauseWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(pre.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [pre.onChainConfig.modules.adminLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const afterPause = await reconcileVaultOnChain(ctx, vaultId, "AfterSetPause", {
          sequence: 3n,
          pauseFlags: allFlags,
        });

        // Negative live Plutus evaluation: deposit MUST fail while paused
        const { nowMs: nowNeg, upperAnchorMs: upperNeg } = await getAnchoredNowMs(client);
        const negPauseWin = anchoredWindow(nowNeg, upperNeg, {
          minLower: afterPause.onChainState.fees?.lastFeeTimestamp,
          maxWidthMs: 115_000n,
        });
        const illegalDepPlan = buildSyncTx({
          config: afterPause.onChainConfig,
          configRef: buildConfigRefFromRead(afterPause.readRes),
          stateUtxo: buildStateUtxoFromRead(afterPause.onChainConfig, afterPause.readRes),
          state: { ...afterPause.onChainState, pause: null },
          op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: pickAdaInputs(await operator.adapter.getUtxosAt(operator.address), 10_000_000n),
          txLower: negPauseWin.txLower,
          txUpper: negPauseWin.txUpper,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(afterPause.readRes, extraRefs),
        });
        await assert.rejects(
          () => operator.adapter.buildAndEvaluate(illegalDepPlan),
          "Live Plutus evaluation must reject SyncDeposit while vault is paused",
        );

        // ClearPause
        const { nowMs: nowClr, upperAnchorMs: upperClr } = await getAnchoredNowMs(client);
        const clrWin = anchoredWindow(nowClr, upperClr);
        await buildVerifySubmit(
          ctx,
          operator,
          "ClearPause",
          buildSetPauseTx({
            config: afterPause.onChainConfig,
            configRef: buildConfigRefFromRead(afterPause.readRes),
            stateUtxo: buildStateUtxoFromRead(afterPause.onChainConfig, afterPause.readRes),
            state: afterPause.onChainState,
            newFlags: 0,
            expiresAt: null,
            signers: [operator.vkh],
            txLower: clrWin.txLower,
            txUpper: clrWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(afterPause.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [afterPause.onChainConfig.modules.adminLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const afterClear = await reconcileVaultOnChain(ctx, vaultId, "AfterClearPause", {
          sequence: 4n,
          pauseFlags: 0,
        });

        // Post-ClearPause SyncDeposit succeeds cleanly (anchor quote asOfPosixMs to txLower to prevent management-fee drift)
        const { nowMs: nowA, upperAnchorMs: upperA } = await getAnchoredNowMs(client);
        const postClearWin = anchoredWindow(nowA, upperA, {
          minLower: afterClear.onChainState.fees?.lastFeeTimestamp,
          maxWidthMs: 115_000n,
          alignLowerToSecond: true,
        });
        const qAfter = await client.verifiedSyncQuote(vaultId, "previewDeposit", 5_000_000n, {
          includeContext: true,
          asOfPosixMs: Number(postClearWin.txLower),
        });
        const cfgA = decodeConfigFromRead(qAfter.response);
        const stA = decodeStateFromRead(qAfter.response);
        const minPostClearShares =
          qAfter.local.shares > 5_000_000n ? qAfter.local.shares - 5_000_000n : 1n;
        const postClearPlan = buildSyncTx({
          config: cfgA,
          configRef: buildConfigRefFromRead(qAfter.response),
          stateUtxo: buildStateUtxoFromRead(cfgA, qAfter.response),
          state: stA,
          op: {
            kind: "Deposit",
            grossAssets: 5_000_000n,
            minShares: minPostClearShares,
          },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: pickAdaInputs(await operator.adapter.getUtxosAt(operator.address), 10_000_000n),
          txLower: postClearWin.txLower,
          txUpper: postClearWin.txUpper,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(qAfter.response, extraRefs),
        });
        const mintedPostClear = postClearPlan.mints[0]?.tokens[share.name] ?? 0n;
        assert.ok(
          mintedPostClear >= minPostClearShares,
          `Minted shares (${mintedPostClear}) must meet minShares (${minPostClearShares})`,
        );
        await buildVerifySubmit(ctx, operator, "PostClearPauseSyncDeposit", postClearPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: { [share.assetKey]: mintedPostClear },
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [syncLogic],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });
        await reconcileVaultOnChain(ctx, vaultId, "AfterPostClearDeposit", { sequence: 5n });
      }

      // 3. Timelocked ProposeUpdate (auto-sized storageLovelace!) -> ExecuteUpdate (exitBps 25 -> 15)
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "PreProposeUpdate");
        const { nowMs, upperAnchorMs } = await getAnchoredNowMs(client);
        const propWin = anchoredWindow(nowMs, upperAnchorMs);
        const executableAfter = propWin.txUpper + pre.onChainConfig.governance.timelockDelayMs + 5_000n;

        await buildVerifySubmit(
          ctx,
          operator,
          "ProposeUpdate",
          buildProposeUpdateTx({
            configUtxo: buildConfigUtxoFromRead(pre.onChainConfig, pre.readRes),
            config: pre.onChainConfig,
            update: {
              proposedTerms: {
                ...pre.onChainConfig.terms,
                fees: { ...pre.onChainConfig.terms.fees, exitBps: 15n },
              },
              proposedModules: pre.onChainConfig.modules,
              proposedGovernance: pre.onChainConfig.governance,
              executableAfter,
            },
            signers: [operator.vkh],
            txLower: propWin.txLower,
            txUpper: propWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(pre.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        await reconcileVaultOnChain(ctx, vaultId, "AfterProposeUpdate", {
          sequence: 5n,
          configVersion: 1n,
        });

        await waitUntilChainTimeMs(client, executableAfter, "ExecuteUpdate");
        const { nowMs: nowExec, upperAnchorMs: upperExec } = await getAnchoredNowMs(client);
        const rExec = await client.readVault(vaultId, { include: ["snapshot", "context"] });
        const cfgExec = decodeConfigFromRead(rExec);
        const stExec = decodeStateFromRead(rExec);
        const execWin = anchoredWindow(nowExec, upperExec, {
          minLower: executableAfter + 1_000n,
        });

        await buildVerifySubmit(
          ctx,
          operator,
          "ExecuteUpdate",
          buildExecuteUpdateTx({
            configUtxo: buildConfigUtxoFromRead(cfgExec, rExec),
            config: cfgExec,
            stateUtxo: buildStateUtxoFromRead(cfgExec, rExec),
            state: stExec,
            txLower: execWin.txLower,
            txUpper: execWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(rExec, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [],
            allowedWithdrawZeroScripts: [cfgExec.modules.lifecycleLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        await reconcileVaultOnChain(ctx, vaultId, "AfterExecuteUpdate", {
          sequence: 6n,
          configVersion: 2n,
          exitBps: 15n,
        });
      }

      // 4. FeeCollectorWorker (autonomous ClaimUnderlying)
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "PreFeeCollect", {
          owedFeesGtZero: true,
        });
        const feeWorker = new FeeCollectorWorker({
          client,
          adapter: operator.adapter,
          wallet: operator.wallet,
        });
        await runWorkerAndConfirm(ctx, "FeeCollectorWorker", () =>
          feeWorker.runVault({
            vaultId,
            config: pre.onChainConfig,
            globalRefs: ctx.mergedGlobalRefs(pre.readRes, extraRefs),
            feeCollector: {
              enabled: true,
              mode: "ClaimUnderlying",
              minFeeCollectAmount: 1n,
            },
          }),
        );
        await reconcileVaultOnChain(ctx, vaultId, "AfterFeeCollect", {
          sequence: 7n,
          owedFees: 0n,
        });
      }

      // 5. SetHealth(Impaired) -> Reject Deposit & Allow SyncRedeem -> SetHealth(Healthy)
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "PreImpaired");
        const { nowMs, upperAnchorMs } = await getAnchoredNowMs(client);
        const impWin = anchoredWindow(nowMs, upperAnchorMs);
        await buildVerifySubmit(
          ctx,
          operator,
          "SetHealth(Impaired)",
          buildSetHealthTx({
            config: pre.onChainConfig,
            configRef: buildConfigRefFromRead(pre.readRes),
            stateUtxo: buildStateUtxoFromRead(pre.onChainConfig, pre.readRes),
            state: pre.onChainState,
            newHealth: { kind: "Impaired" },
            signers: [operator.vkh],
            txLower: impWin.txLower,
            txUpper: impWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(pre.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [pre.onChainConfig.modules.adminLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const afterImp = await reconcileVaultOnChain(ctx, vaultId, "AfterImpaired", {
          sequence: 8n,
          healthKind: "Impaired",
        });

        // Deposit MUST fail live Plutus evaluation under Impaired (build plan OUTSIDE assert.rejects)
        const { nowMs: nowNeg, upperAnchorMs: upperNeg } = await getAnchoredNowMs(client);
        const negImpWin = anchoredWindow(nowNeg, upperNeg, {
          minLower: afterImp.onChainState.fees?.lastFeeTimestamp,
          maxWidthMs: 115_000n,
        });
        const illegalImpDepPlan = buildSyncTx({
          config: afterImp.onChainConfig,
          configRef: buildConfigRefFromRead(afterImp.readRes),
          stateUtxo: buildStateUtxoFromRead(afterImp.onChainConfig, afterImp.readRes),
          state: { ...afterImp.onChainState, health: { kind: "Healthy" } },
          op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: pickAdaInputs(
            await operator.adapter.getUtxosAt(operator.address),
            10_000_000n,
          ),
          txLower: negImpWin.txLower,
          txUpper: negImpWin.txUpper,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(afterImp.readRes, extraRefs),
        });
        await assert.rejects(
          () => operator.adapter.buildAndEvaluate(illegalImpDepPlan),
          "Live Plutus evaluation must reject SyncDeposit under Impaired",
        );

        // SyncRedeem MUST succeed under Impaired
        const redeemShares = 5_000_000_000n;
        const qRed = await client.verifiedSyncQuote(vaultId, "previewRedeem", redeemShares, {
          includeContext: true,
        });
        const cfgRed = decodeConfigFromRead(qRed.response);
        const stRed = decodeStateFromRead(qRed.response);
        const { nowMs: nowRed, upperAnchorMs: upperRed } = await getAnchoredNowMs(client);
        const redWin = anchoredWindow(nowRed, upperRed, {
          minLower: stRed.fees?.lastFeeTimestamp,
          maxWidthMs: 115_000n,
        });
        await buildVerifySubmit(
          ctx,
          operator,
          "ImpairedSyncRedeem",
          buildSyncTx({
            config: cfgRed,
            configRef: buildConfigRefFromRead(qRed.response),
            stateUtxo: buildStateUtxoFromRead(cfgRed, qRed.response),
            state: stRed,
            op: {
              kind: "Redeem",
              exactShares: redeemShares,
              minAssets: qRed.local.net > 5_000n ? qRed.local.net - 5_000n : 1n,
            },
            receiver: operator.address,
            userInputs: pickAssetInputs(
              await operator.adapter.getUtxosAt(operator.address),
              share.dotKey,
              redeemShares,
            ),
            txLower: redWin.txLower,
            txUpper: redWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(qRed.response, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: { [share.assetKey]: -redeemShares },
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [syncLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        const afterImpRed = await reconcileVaultOnChain(ctx, vaultId, "AfterImpairedRedeem", {
          sequence: 9n,
          healthKind: "Impaired",
        });

        // Restore Healthy
        const { nowMs: nowH, upperAnchorMs: upperH } = await getAnchoredNowMs(client);
        const healthyWin = anchoredWindow(nowH, upperH, {
          minLower: afterImpRed.onChainState.fees?.lastFeeTimestamp,
          maxWidthMs: 115_000n,
        });
        await buildVerifySubmit(
          ctx,
          operator,
          "SetHealth(Healthy)",
          buildSetHealthTx({
            config: afterImpRed.onChainConfig,
            configRef: buildConfigRefFromRead(afterImpRed.readRes),
            stateUtxo: buildStateUtxoFromRead(afterImpRed.onChainConfig, afterImpRed.readRes),
            state: afterImpRed.onChainState,
            newHealth: { kind: "Healthy" },
            signers: [operator.vkh],
            txLower: healthyWin.txLower,
            txUpper: healthyWin.txUpper,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(afterImpRed.readRes, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: {},
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [afterImpRed.onChainConfig.modules.adminLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        await reconcileVaultOnChain(ctx, vaultId, "AfterRestoreHealthy", {
          sequence: 10n,
          healthKind: "Healthy",
        });
      }

      // 6. BeginClose (0% exit fee waiver) -> Full Drain -> FinalizeClose (3/3 beacons burned)
      await closeAndFinalizeVault(ctx, vaultId, { globalRefsExtra: extraRefs });
    });
  },
);
