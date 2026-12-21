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

    it("deploys fee-bearing vault, verifies Pause/Impaired live Plutus rejects, timelocked Propose/ExecuteUpdate, FeeCollectorWorker, and 0%-fee Close", async () => {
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
        const { nowMs } = await getAnchoredNowMs(client);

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
            txLower: nowMs - 20_000n,
            txUpper: nowMs + 90_000n,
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
        const { nowMs: nowTop } = await getAnchoredNowMs(client);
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
            txLower: nowTop - 20_000n,
            txUpper: nowTop + 90_000n,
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
        const { nowMs } = await getAnchoredNowMs(client);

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
            expiresAt: nowMs + 480_000n,
            signers: [operator.vkh],
            txLower: nowMs - 20_000n,
            txUpper: nowMs + 90_000n,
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
        const { nowMs: nowNeg } = await getAnchoredNowMs(client);
        const illegalDepPlan = buildSyncTx({
          config: afterPause.onChainConfig,
          configRef: buildConfigRefFromRead(afterPause.readRes),
          stateUtxo: buildStateUtxoFromRead(afterPause.onChainConfig, afterPause.readRes),
          state: { ...afterPause.onChainState, pause: null },
          op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: pickAdaInputs(await operator.adapter.getUtxosAt(operator.address), 10_000_000n),
          txLower: nowNeg - 20_000n,
          txUpper: nowNeg + 90_000n,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(afterPause.readRes, extraRefs),
        });
        await assert.rejects(
          () => operator.adapter.buildAndEvaluate(illegalDepPlan),
          "Live Plutus evaluation must reject SyncDeposit while vault is paused",
        );

        // ClearPause
        const { nowMs: nowClr } = await getAnchoredNowMs(client);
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
            txLower: nowClr - 20_000n,
            txUpper: nowClr + 90_000n,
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
        await reconcileVaultOnChain(ctx, vaultId, "AfterClearPause", {
          sequence: 4n,
          pauseFlags: 0,
        });

        // Post-ClearPause SyncDeposit succeeds cleanly
        const qAfter = await client.verifiedSyncQuote(vaultId, "previewDeposit", 5_000_000n, {
          includeContext: true,
        });
        const cfgA = decodeConfigFromRead(qAfter.response);
        const stA = decodeStateFromRead(qAfter.response);
        const { nowMs: nowA } = await getAnchoredNowMs(client);
        await buildVerifySubmit(
          ctx,
          operator,
          "PostClearPauseSyncDeposit",
          buildSyncTx({
            config: cfgA,
            configRef: buildConfigRefFromRead(qAfter.response),
            stateUtxo: buildStateUtxoFromRead(cfgA, qAfter.response),
            state: stA,
            op: {
              kind: "Deposit",
              grossAssets: 5_000_000n,
              minShares: qAfter.local.shares > 5_000_000n ? qAfter.local.shares - 5_000_000n : 1n,
            },
            receiver: operator.address,
            receiverLovelace: 2_000_000n,
            userInputs: pickAdaInputs(await operator.adapter.getUtxosAt(operator.address), 10_000_000n),
            txLower: nowA - 20_000n,
            txUpper: nowA + 90_000n,
            slotConfig: CARDANO_SLOT_CONFIGS.preview,
            globalRefs: ctx.mergedGlobalRefs(qAfter.response, extraRefs),
          }),
          {
            userCredentials: operator.wallet.userCredentials,
            allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
            expectedMint: { [share.assetKey]: qAfter.local.shares },
            allowedSigners: [operator.vkh],
            allowedWithdrawZeroScripts: [syncLogic],
            networkId: 0,
            maxFeeLovelace: 5_000_000n,
          },
        );
        await reconcileVaultOnChain(ctx, vaultId, "AfterPostClearDeposit", { sequence: 5n });
      }

      // 3. Timelocked ProposeUpdate (auto-sized storageLovelace!) -> ExecuteUpdate (exitBps 25 -> 15)
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "PreProposeUpdate");
        const { nowMs } = await getAnchoredNowMs(client);
        const txLower = nowMs - 15_000n;
        const txUpper = nowMs + 100_000n;
        const executableAfter = txUpper + pre.onChainConfig.governance.timelockDelayMs + 5_000n;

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
            txLower,
            txUpper,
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

        const nowExec = await waitUntilChainTimeMs(client, executableAfter, "ExecuteUpdate");
        const rExec = await client.readVault(vaultId, { include: ["snapshot", "context"] });
        const cfgExec = decodeConfigFromRead(rExec);
        const stExec = decodeStateFromRead(rExec);
        const execLower = nowExec - 5_000n > executableAfter ? nowExec - 5_000n : executableAfter + 1_000n;

        await buildVerifySubmit(
          ctx,
          operator,
          "ExecuteUpdate",
          buildExecuteUpdateTx({
            configUtxo: buildConfigUtxoFromRead(cfgExec, rExec),
            config: cfgExec,
            stateUtxo: buildStateUtxoFromRead(cfgExec, rExec),
            state: stExec,
            txLower: execLower,
            txUpper: execLower + 110_000n,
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
        const { nowMs } = await getAnchoredNowMs(client);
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
            txLower: nowMs - 20_000n,
            txUpper: nowMs + 90_000n,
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

        // Deposit MUST fail live Plutus evaluation under Impaired
        const { nowMs: nowNeg } = await getAnchoredNowMs(client);
        await assert.rejects(
          async () =>
            operator.adapter.buildAndEvaluate(
              buildSyncTx({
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
                txLower: nowNeg - 20_000n,
                txUpper: nowNeg + 90_000n,
                slotConfig: CARDANO_SLOT_CONFIGS.preview,
                globalRefs: ctx.mergedGlobalRefs(afterImp.readRes, extraRefs),
              }),
            ),
          "Live Plutus evaluation must reject SyncDeposit under Impaired",
        );

        // SyncRedeem MUST succeed under Impaired
        const redeemShares = 5_000_000_000n;
        const qRed = await client.verifiedSyncQuote(vaultId, "previewRedeem", redeemShares, {
          includeContext: true,
        });
        const cfgRed = decodeConfigFromRead(qRed.response);
        const stRed = decodeStateFromRead(qRed.response);
        const { nowMs: nowRed } = await getAnchoredNowMs(client);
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
            txLower: nowRed - 20_000n,
            txUpper: nowRed + 90_000n,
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
        const { nowMs: nowH } = await getAnchoredNowMs(client);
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
            txLower: nowH - 20_000n,
            txUpper: nowH + 90_000n,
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
