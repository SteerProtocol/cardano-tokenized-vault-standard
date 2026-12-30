// Opt-in Live Cardano Preview Integration Test: NativeAsset Underlying (tUSDM) Lifecycle & CIP-113 Preflight
// Run via: LIVE_PREVIEW_E2E=1 node --conditions=@cvs/source --test packages/testing/test/live/native-asset-underlying.live.test.ts

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { OutputReference } from "@cvs/core";
import {
  CARDANO_SLOT_CONFIGS,
  buildConfigRefFromRead,
  buildStateUtxoFromRead,
  buildSyncTx,
  decodeConfigFromRead,
  decodeStateFromRead,
} from "@cvs/tx";
import {
  buildVerifySubmit,
  closeAndFinalizeVault,
  getAnchoredNowMs,
  isLivePreviewEnabled,
  kupoAssetQty,
  kupoJson,
  loadLivePreviewContext,
  mintNativeTestToken,
  pickAdaInputs,
  pickAssetInputs,
  reconcileVaultOnChain,
  shareAssetKeyParts,
  waitForIndexerSlot,
  waitForTxConfirmedOnKupo,
  type KupoMatchDto,
  type LivePreviewContext,
} from "../../src/live/harness.ts";

describe(
  "Live Preview: NativeAsset Underlying Vault Lifecycle & CIP-113 Preflight",
  { skip: !isLivePreviewEnabled(), timeout: 1_200_000 },
  () => {
    let ctx: LivePreviewContext;

    before(async () => {
      ctx = await loadLivePreviewContext();
    });

    after(async () => {
      if (ctx) await ctx.cleanup();
    });

    it("mints test tUSDM, deploys NativeAsset Cip68Default Sync Vault, verifies ADA storageLovelace separation across SyncDeposit/SyncRedeem, and closes cleanly", async () => {
      const { client, operator } = ctx;
      const tusdm = await mintNativeTestToken(ctx, "tUSDM", 1_000_000n);
      const startTusdm = tusdm.balance;

      const deployer = ctx.createDeployer("native-asset-underlying.manifest.json");
      const deployRes = await deployer.deployVault({
        shareMode: "Cip68Default",
        vaultKind: "sync",
        factoryRegistered: false,
        underlying: { kind: "NativeAsset", policy: tusdm.policyId, name: tusdm.nameHex },
        shareLabel: "svTUSDM",
        storageLovelace: 5_000_000n,
        maxRequestTtlMs: 30_000n,
        maxTxValidityMs: 120_000n,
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
          name: "Live NativeAsset tUSDM Vault",
          ticker: "svTUSDM",
          decimals: 6,
          description: "Ephemeral NativeAsset tUSDM vault live on Cardano Preview",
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
      const syncLogic = deployRes.config.modules.syncLogic;
      assert.ok(syncLogic, "Sync vault must configure syncLogic");

      await reconcileVaultOnChain(ctx, vaultId, "NativeAsset.Deploy", {
        sequence: 0n,
        idleAssets: 0n,
        supply: 0n,
        healthKind: "Healthy",
        operatorUnderlying: startTusdm,
        operatorShares: 0n,
      });

      // 1. SyncDeposit (500,000 tUSDM -> 500,000,000 shares)
      const depGross = 500_000n;
      const qDep = await client.verifiedSyncQuote(vaultId, "previewDeposit", depGross, {
        includeContext: true,
      });
      const cfgDep = decodeConfigFromRead(qDep.response);
      const stDep = decodeStateFromRead(qDep.response);
      const depUtxos = await operator.adapter.getUtxosAt(operator.address);
      const { nowMs: depNow, upperAnchorMs: depUpper } = await getAnchoredNowMs(client);

      await buildVerifySubmit(
        ctx,
        operator,
        "NativeAsset.SyncDeposit",
        buildSyncTx({
          config: cfgDep,
          configRef: buildConfigRefFromRead(qDep.response),
          stateUtxo: buildStateUtxoFromRead(cfgDep, qDep.response),
          state: stDep,
          op: { kind: "Deposit", grossAssets: depGross, minShares: qDep.local.shares },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: [
            ...pickAssetInputs(depUtxos, tusdm.dotKey, depGross),
            ...pickAdaInputs(depUtxos, 5_000_000n),
          ],
          txLower: depUpper > depNow ? depNow : depNow - 15_000n,
          txUpper: depUpper + 120_000n,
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
      await reconcileVaultOnChain(ctx, vaultId, "NativeAsset.AfterSyncDeposit", {
        sequence: 1n,
        idleAssets: depGross,
        supply: qDep.local.shares,
        operatorUnderlying: startTusdm - depGross,
        operatorShares: qDep.local.shares,
      });

      // 2. SyncRedeem (200,000,000 shares -> 200,000 tUSDM)
      const redShares = 200_000_000n;
      const qRed = await client.verifiedSyncQuote(vaultId, "previewRedeem", redShares, {
        includeContext: true,
      });
      const cfgRed = decodeConfigFromRead(qRed.response);
      const stRed = decodeStateFromRead(qRed.response);
      const redUtxos = await operator.adapter.getUtxosAt(operator.address);
      const { nowMs: redNow, upperAnchorMs: redUpper } = await getAnchoredNowMs(client);

      await buildVerifySubmit(
        ctx,
        operator,
        "NativeAsset.SyncRedeem",
        buildSyncTx({
          config: cfgRed,
          configRef: buildConfigRefFromRead(qRed.response),
          stateUtxo: buildStateUtxoFromRead(cfgRed, qRed.response),
          state: stRed,
          op: { kind: "Redeem", exactShares: redShares, minAssets: qRed.local.net },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: [
            ...pickAssetInputs(redUtxos, share.dotKey, redShares),
            ...pickAdaInputs(redUtxos, 5_000_000n),
          ],
          txLower: redUpper > redNow ? redNow : redNow - 15_000n,
          txUpper: redUpper + 120_000n,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(qRed.response, extraRefs),
        }),
        {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: { [share.assetKey]: -redShares },
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [syncLogic],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        },
      );
      await reconcileVaultOnChain(ctx, vaultId, "NativeAsset.AfterSyncRedeem", {
        sequence: 2n,
        idleAssets: depGross - qRed.local.net,
        supply: qDep.local.shares - redShares,
        operatorUnderlying: startTusdm - depGross + qRed.local.net,
        operatorShares: qDep.local.shares - redShares,
      });

      // 3. BeginClose -> Full Drain (recovers 100% of tUSDM) -> FinalizeClose (3/3 beacons burned)
      await closeAndFinalizeVault(ctx, vaultId, { globalRefsExtra: extraRefs });

      // Verify 100% of tUSDM returned to operator wallet after FinalizeClose
      const postCloseUtxos = await kupoJson<KupoMatchDto[]>(
        ctx,
        `/matches/${ctx.operatorAddrBech32}?unspent`,
      );
      const postCloseTusdm = postCloseUtxos.reduce(
        (acc, u) => acc + kupoAssetQty(u.value.assets, tusdm.policyId, tusdm.nameHex),
        0n,
      );
      assert.equal(
        postCloseTusdm,
        startTusdm,
        `Post-close operator tUSDM balance (${postCloseTusdm}) must equal initial balance (${startTusdm})`,
      );
    });

    it("validates CIP-113 Preview core protocol reference OutRefs when configured", (t) => {
      const cip113RefVars = [
        "CIP113_GLOBAL_REF",
        "CIP113_BASE_REF",
        "CIP113_PROTOCOL_PARAMS_REF",
        "CIP113_REGISTRY_NODE_REF",
      ] as const;
      const missingVars = cip113RefVars.filter((key) => !ctx.env[key]);
      if (missingVars.length > 0) {
        t.skip(
          `CIP-113 Preview core protocol refs not configured in .env (missing: ${missingVars.join(", ")})`,
        );
        return;
      }
      const outRefPattern = /^[0-9a-f]{64}#[0-9]+$/;
      for (const key of cip113RefVars) {
        const raw = ctx.env[key]!.trim();
        assert.match(
          raw,
          outRefPattern,
          `${key} must match canonical txHash#outputIndex OutRef format (got "${raw}")`,
        );
      }
    });
  },
);
