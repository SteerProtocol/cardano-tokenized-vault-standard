// Opt-in Live Cardano Preview Integration Test: Tier-2 Pro-Rata Epochs & Permissionless Post-TTL AbortEpoch
// Run via: LIVE_PREVIEW_E2E=1 node --conditions=@cvs/source --test packages/testing/test/live/tier2-pro-rata-epochs.live.test.ts

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ConfigDatum, OutputReference } from "@cvs/core";
import type { VaultReadResponse } from "@cvs/client";
import {
  buildRecoverRequestTx,
  buildSubmitRequestTx,
  decodeConfigFromRead,
} from "@cvs/tx";
import {
  ClaimDeliveryWorker,
  EpochKeeperWorker,
  SettleBatchWorker,
  type VaultKeeperConfig,
} from "@cvs/keeper";
import {
  buildVerifySubmit,
  closeAndFinalizeVault,
  ensureWalletFunded,
  fetchScriptUtxoFromKupo,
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
  "Live Preview: Tier-2 Pro-Rata Epochs & Permissionless Post-TTL AbortEpoch",
  { skip: !isLivePreviewEnabled(), timeout: 1_500_000 },
  () => {
    let ctx: LivePreviewContext;

    before(async () => {
      ctx = await loadLivePreviewContext({ includeStranger: true });
    });

    after(async () => {
      if (ctx) await ctx.cleanup();
    });

    it("executes Epoch 0 Deposit, Epoch 1 Full Redeem, Stranger Post-TTL AbortEpoch, CancelRequest, and FinalizeClose", async () => {
      const { client, operator, stranger } = ctx;
      assert.ok(stranger, "Stranger wallet must be initialized for permissionless AbortEpoch test");
      await ensureWalletFunded(ctx, operator, stranger, 10_000_000n);

      const deployer = ctx.createDeployer("tier2-epochs.manifest.json");
      const deployRes = await deployer.deployVault({
        shareMode: "Cip68Default",
        vaultKind: "async",
        enableEpoch: true,
        factoryRegistered: false,
        underlying: { kind: "Ada" },
        shareLabel: "svEPOCH",
        maxTxValidityMs: 120_000n,
        maxRequestTtlMs: 180_000n,
        epochDrainTimeoutMs: 120_000n,
        settlers: [{ kind: "Key", vkh: operator.vkh }],
        governance: {
          admin: { kind: "Key", vkh: operator.vkh },
          pauseAuthority: { kind: "Key", vkh: operator.vkh },
          metadataAuthority: { kind: "Key", vkh: operator.vkh },
          timelockDelayMs: 60_000n,
          maxPauseDurationMs: 600_000n,
          minReserveTopupLovelace: 1_000_000n,
        },
        publishVaultMintRef: true,
        metadata: {
          name: "Live Tier-2 Epoch Vault",
          ticker: "svEPOCH",
          decimals: 6,
          description: "Ephemeral Tier-2 pro-rata epoch vault live on Cardano Preview",
          logo: "https://steer.finance/logo.png",
        },
      });
      const vaultId = deployRes.vaultId;
      assert.ok(deployRes.record.vaultMintRef, "Expected vaultMintRef published during deploy");
      const vaultMintRef: OutputReference = {
        transactionId: deployRes.record.vaultMintRef.txHash,
        outputIndex: deployRes.record.vaultMintRef.outputIndex,
      };
      const extraRefs = {
        vaultMint: vaultMintRef,
        batchLogic: ctx.baseGlobalRefs.epochBatchLogic,
        epochBatchLogic: ctx.baseGlobalRefs.epochBatchLogic,
        epochLogic: ctx.baseGlobalRefs.epochLogic,
      };
      const deployConf = await waitForTxConfirmedOnKupo(ctx, deployRes.txHash, 0);
      await waitForIndexerSlot(client, deployConf.slot);

      const share = shareAssetKeyParts(vaultId, deployRes.config.terms.shareProfile);
      await reconcileVaultOnChain(ctx, vaultId, "Epoch.Deploy", {
        epochPhase: "EpochOpen",
        epochId: 0n,
        idleAssets: 0n,
        supply: 0n,
        openRequests: 0,
        unclaimedClaims: 0,
      });

      const epochWorker = new EpochKeeperWorker({
        client,
        adapter: operator.adapter,
        wallet: operator.wallet,
      });
      const strangerEpochWorker = new EpochKeeperWorker({
        client,
        adapter: stranger.adapter,
        wallet: stranger.wallet,
      });
      const batchWorker = new SettleBatchWorker({
        client,
        adapter: operator.adapter,
        wallet: operator.wallet,
      });
      const claimWorker = new ClaimDeliveryWorker({
        client,
        adapter: operator.adapter,
        wallet: operator.wallet,
      });

      const mkKeeperCfg = (
        cfg: ConfigDatum,
        readRes: VaultReadResponse,
        validityWindowMs: bigint,
        nowMs?: () => bigint,
      ): VaultKeeperConfig => ({
        vaultId,
        config: cfg,
        globalRefs: ctx.mergedGlobalRefs(readRes, extraRefs),
        validityWindowMs,
        epochKeeper: {
          enabled: true,
          minRequestsToSeal: 1,
          sealIntervalMs: 0n,
        },
        ...(nowMs ? { nowMs } : {}),
      });

      const depositGross = 20_000_000n;
      const carryLovelace = 3_500_000n;
      const settlerFee = 2_000_000n;

      // 1. Epoch 0 Deposit Happy Path: Submit -> Seal -> LockReady -> BatchSettle -> DeliverClaims -> Complete
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "Epoch0.Pre", {
          epochPhase: "EpochOpen",
          epochId: 0n,
        });
        const { nowMs } = await getAnchoredNowMs(client);
        await buildVerifySubmit(
          ctx,
          operator,
          "Epoch0.SubmitDeposit",
          buildSubmitRequestTx({
            config: pre.onChainConfig,
            kind: "DepositExactGross",
            offered: depositGross,
            minimumOutput: 19_000_000_000n,
            receiver: operator.address,
            deliveryMode: "FundedClaim",
            carryLovelace,
            settlerFee,
            controller: { kind: "Key", vkh: operator.vkh },
            refundAddress: operator.address,
            deadlinePosixMs: nowMs + 175_000n,
            epochId: 0n,
            allowPartialFill: false,
            userInputs: pickAdaInputs(
              await operator.adapter.getUtxosAt(operator.address),
              depositGross + carryLovelace + settlerFee + 3_000_000n,
            ),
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
        await reconcileVaultOnChain(ctx, vaultId, "Epoch0.AfterSubmit", {
          epochPhase: "EpochOpen",
          epochId: 0n,
          openRequests: 1,
        });

        await runWorkerAndConfirm(ctx, "Epoch0.SealEpoch", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 75_000n, () => n));
        });
        await reconcileVaultOnChain(ctx, vaultId, "Epoch0.AfterSeal", {
          epochPhase: "EpochSealed",
          epochId: 0n,
        });

        await runWorkerAndConfirm(ctx, "Epoch0.LockEpochReady", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n, () => n));
        });
        await reconcileVaultOnChain(ctx, vaultId, "Epoch0.AfterLockReady", {
          epochPhase: "EpochReady",
          epochId: 0n,
        });

        await runWorkerAndConfirm(ctx, "Epoch0.BatchSettle", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return batchWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 75_000n, () => n));
        });
        await reconcileVaultOnChain(ctx, vaultId, "Epoch0.AfterBatchSettle", {
          epochPhase: "EpochReady",
          epochId: 0n,
          idleAssets: depositGross,
          supply: 20_000_000_000n,
          openRequests: 0,
          unclaimedClaims: 1,
        });

        await runWorkerAndConfirm(ctx, "Epoch0.DeliverClaims", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          return claimWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n));
        });
        await reconcileVaultOnChain(ctx, vaultId, "Epoch0.AfterDeliverClaims", {
          epochPhase: "EpochReady",
          epochId: 0n,
          unclaimedClaims: 0,
          operatorShares: 20_000_000_000n,
        });

        await runWorkerAndConfirm(ctx, "Epoch0.CompleteEpoch", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n, () => n));
        });
        await reconcileVaultOnChain(ctx, vaultId, "Epoch0.AfterComplete", {
          epochPhase: "EpochOpen",
          epochId: 1n,
          idleAssets: depositGross,
          supply: 20_000_000_000n,
        });
      }

      // 2. Epoch 1 Full Redeem Happy Path
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "Epoch1.Pre", {
          epochPhase: "EpochOpen",
          epochId: 1n,
        });
        const allShares = pre.onChainState.economicSupply;
        const { nowMs } = await getAnchoredNowMs(client);
        const allUtxos = await operator.adapter.getUtxosAt(operator.address);
        await buildVerifySubmit(
          ctx,
          operator,
          "Epoch1.SubmitRedeem",
          buildSubmitRequestTx({
            config: pre.onChainConfig,
            kind: "RedeemExactShares",
            offered: allShares,
            minimumOutput: depositGross,
            receiver: operator.address,
            deliveryMode: "FundedClaim",
            carryLovelace,
            settlerFee,
            controller: { kind: "Key", vkh: operator.vkh },
            refundAddress: operator.address,
            deadlinePosixMs: nowMs + 175_000n,
            epochId: 1n,
            allowPartialFill: true,
            userInputs: [
              ...pickAssetInputs(allUtxos, share.dotKey, allShares),
              ...pickAdaInputs(allUtxos, carryLovelace + settlerFee + 3_000_000n),
            ],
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
        await reconcileVaultOnChain(ctx, vaultId, "Epoch1.AfterSubmit", {
          epochPhase: "EpochOpen",
          epochId: 1n,
          openRequests: 1,
        });

        await runWorkerAndConfirm(ctx, "Epoch1.SealEpoch", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 75_000n, () => n));
        });
        await runWorkerAndConfirm(ctx, "Epoch1.LockEpochReady", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n, () => n));
        });
        await runWorkerAndConfirm(ctx, "Epoch1.BatchSettle", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return batchWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 75_000n, () => n));
        });
        await runWorkerAndConfirm(ctx, "Epoch1.DeliverClaims", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          return claimWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n));
        });
        await runWorkerAndConfirm(ctx, "Epoch1.CompleteEpoch", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n, () => n));
        });
        await reconcileVaultOnChain(ctx, vaultId, "Epoch1.AfterComplete", {
          epochPhase: "EpochOpen",
          epochId: 2n,
          idleAssets: 0n,
          supply: 0n,
          operatorShares: 0n,
          openRequests: 0,
          unclaimedClaims: 0,
        });
      }

      // 3. Epoch 2 Permissionless Post-TTL AbortEpoch by Stranger Wallet under real Preview block lag
      {
        const pre = await reconcileVaultOnChain(ctx, vaultId, "Epoch2.PreAbort", {
          epochPhase: "EpochOpen",
          epochId: 2n,
        });
        const { nowMs } = await getAnchoredNowMs(client);
        const abortReqTx = await buildVerifySubmit(
          ctx,
          operator,
          "Epoch2.SubmitDepositForAbort",
          buildSubmitRequestTx({
            config: pre.onChainConfig,
            kind: "DepositExactGross",
            offered: 10_000_000n,
            minimumOutput: 9_000_000_000n,
            receiver: operator.address,
            deliveryMode: "FundedClaim",
            carryLovelace,
            settlerFee,
            controller: { kind: "Key", vkh: operator.vkh },
            refundAddress: operator.address,
            deadlinePosixMs: nowMs + 170_000n,
            epochId: 2n,
            allowPartialFill: false,
            userInputs: pickAdaInputs(
              await operator.adapter.getUtxosAt(operator.address),
              10_000_000n + carryLovelace + settlerFee + 3_000_000n,
            ),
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

        await runWorkerAndConfirm(ctx, "Epoch2.SealEpoch", async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
          const { nowMs: n } = await getAnchoredNowMs(client);
          return epochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 75_000n, () => n));
        });
        const afterSeal = await reconcileVaultOnChain(ctx, vaultId, "Epoch2.AfterSeal", {
          epochPhase: "EpochSealed",
          epochId: 2n,
        });
        assert.ok(afterSeal.onChainState.epoch?.sealedAt != null, "Sealed epoch must have sealedAt");
        const abortFloor =
          afterSeal.onChainState.epoch.sealedAt + afterSeal.onChainConfig.terms.maxRequestTtlMs;
        await waitUntilChainTimeMs(client, abortFloor, "Epoch2.AbortEpochFloor");

        // Stranger wallet runs with real Date.now() to verify minLowerFloor clamping under Preview lag
        const abortSummary = await runWorkerAndConfirm(
          ctx,
          "Epoch2.StrangerPermissionlessAbortEpoch",
          async () => {
            const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
            return strangerEpochWorker.runVault(mkKeeperCfg(decodeConfigFromRead(r), r, 110_000n));
          },
        );
        assert.equal(abortSummary.action, "AbortEpoch");
        const afterAbort = await reconcileVaultOnChain(ctx, vaultId, "Epoch2.AfterAbort", {
          epochPhase: "EpochOpen",
          epochId: 3n,
          idleAssets: 0n,
          supply: 0n,
          openRequests: 1,
        });

        // Cancel the un-settled request to reclaim deposit ADA
        const reqGuard = afterAbort.onChainConfig.modules.requestGuard;
        assert.ok(reqGuard, "Async epoch vault must configure requestGuard");
        const reqUtxo = await fetchScriptUtxoFromKupo(ctx, abortReqTx.txHash, 0, reqGuard);
        await buildVerifySubmit(
          ctx,
          operator,
          "Epoch2.CancelAbortedRequest",
          buildRecoverRequestTx({
            requestGuardHash: reqGuard,
            requestUtxo: reqUtxo,
            refundAddress: operator.address,
            mode: "Cancel",
            controllerSigner: operator.vkh,
            globalRefs: ctx.mergedGlobalRefs(afterAbort.readRes, extraRefs),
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
        await reconcileVaultOnChain(ctx, vaultId, "Epoch2.AfterCancel", {
          openRequests: 0,
          unclaimedClaims: 0,
        });
      }

      // 4. Cleanly close & finalize ephemeral Tier-2 vault
      await closeAndFinalizeVault(ctx, vaultId, { globalRefsExtra: extraRefs });
    });
  },
);
