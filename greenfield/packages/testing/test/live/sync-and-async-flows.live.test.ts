// Opt-in Live Cardano Preview Integration Test: Sync & Async Deposit/Redeem, Cancel, Expiry & Self-Claim
// Run via: LIVE_PREVIEW_E2E=1 node --conditions=@cvs/source --test packages/testing/test/live/sync-and-async-flows.live.test.ts

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { decodePlutusData, hexToBytes, type Hash28 } from "@cvs/core";
import {
  CARDANO_SLOT_CONFIGS,
  assetKey,
  buildConfigRefFromRead,
  buildDeliverClaimsTx,
  buildRecoverRequestTx,
  buildStateUtxoFromRead,
  buildSubmitRequestTx,
  buildSyncTx,
  decodeConfigFromRead,
  decodeStateFromRead,
} from "@cvs/tx";
import { parseAddress, parseOutRef } from "@cvs/keeper";
import {
  buildVerifySubmit,
  getAnchoredNowMs,
  isLivePreviewEnabled,
  loadLivePreviewContext,
  parseFlatUtxoValue,
  pickAdaInputs,
  pickAssetInputs,
  reconcileVaultOnChain,
  shareAssetKeyParts,
  type LivePreviewContext,
} from "../../src/live/harness.ts";

describe(
  "Live Preview: Sync & Async Deposit/Redeem, User Cancel, Keeper Expiry & Self-Claim",
  { skip: !isLivePreviewEnabled(), timeout: 900_000 },
  () => {
    let ctx: LivePreviewContext;
    let vaultId: Hash28;

    before(async () => {
      ctx = await loadLivePreviewContext();
      const hybridVault = ctx.previewManifest.vaults.find(
        (v) => v.shareMode === "Cip68Default" && v.valuationValidatorRef === undefined,
      );
      vaultId =
        ctx.env["LIVE_PREVIEW_HYBRID_VAULT_ID"] ??
        hybridVault?.vaultId ??
        "";
      assert.ok(
        vaultId.length === 56,
        "Requires a live Preview hybrid vault in deployments/preview.manifest.json or LIVE_PREVIEW_HYBRID_VAULT_ID",
      );
    });

    after(async () => {
      if (ctx) await ctx.cleanup();
    });

    it("executes SyncMint -> SyncWithdraw with single-call verifiedSyncQuote({ includeContext: true })", async () => {
      const { client, operator } = ctx;
      const base = await reconcileVaultOnChain(ctx, vaultId, "Sync.Baseline", {
        openRequests: 0,
        unclaimedClaims: 0,
      });
      const share = shareAssetKeyParts(vaultId, base.onChainConfig.terms.shareProfile);
      const syncLogic = base.onChainConfig.modules.syncLogic;
      assert.ok(syncLogic, "Hybrid vault must configure syncLogic");

      let curSeq = base.onChainState.sequence;
      let curIdle = base.onChainState.idleAssets;
      let curSupply = base.onChainState.economicSupply;
      let curShares = base.operatorShares;

      // 1. SyncMint (exact 5 svADA)
      const exactShares = 5_000_000_000n;
      const mintQuote = await client.verifiedSyncQuote(vaultId, "previewMint", exactShares, {
        includeContext: true,
      });
      const mintRead = mintQuote.response;
      const mintCfg = decodeConfigFromRead(mintRead);
      const mintState = decodeStateFromRead(mintRead);
      const { nowMs: mintNow } = await getAnchoredNowMs(client);

      const mintPlan = buildSyncTx({
        config: mintCfg,
        configRef: buildConfigRefFromRead(mintRead),
        stateUtxo: buildStateUtxoFromRead(mintCfg, mintRead),
        state: mintState,
        op: { kind: "Mint", exactShares, maxAssets: mintQuote.local.gross },
        receiver: operator.address,
        receiverLovelace: 2_000_000n,
        userInputs: pickAdaInputs(
          await operator.adapter.getUtxosAt(operator.address),
          mintQuote.local.gross + 5_000_000n,
        ),
        txLower: mintNow - 30_000n,
        txUpper: mintNow + 180_000n,
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        globalRefs: ctx.mergedGlobalRefs(mintRead),
      });

      await buildVerifySubmit(ctx, operator, "SyncMint", mintPlan, {
        userCredentials: operator.wallet.userCredentials,
        allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
        expectedMint: { [share.assetKey]: exactShares },
        allowedSigners: [operator.vkh],
        allowedWithdrawZeroScripts: [syncLogic],
        networkId: 0,
        maxFeeLovelace: 5_000_000n,
      });

      curSeq += 1n;
      curIdle += mintQuote.local.gross;
      curSupply += exactShares;
      curShares += exactShares;
      await reconcileVaultOnChain(ctx, vaultId, "SyncMint.Reconcile", {
        sequence: curSeq,
        idleAssets: curIdle,
        supply: curSupply,
        operatorShares: curShares,
        openRequests: 0,
        unclaimedClaims: 0,
      });

      // 2. SyncWithdraw (exact 5 tADA)
      const netAssets = 5_000_000n;
      const wdQuote = await client.verifiedSyncQuote(vaultId, "previewWithdraw", netAssets, {
        includeContext: true,
      });
      const wdRead = wdQuote.response;
      const wdCfg = decodeConfigFromRead(wdRead);
      const wdState = decodeStateFromRead(wdRead);
      const { nowMs: wdNow } = await getAnchoredNowMs(client);

      const wdPlan = buildSyncTx({
        config: wdCfg,
        configRef: buildConfigRefFromRead(wdRead),
        stateUtxo: buildStateUtxoFromRead(wdCfg, wdRead),
        state: wdState,
        op: { kind: "Withdraw", netAssets, maxShares: wdQuote.local.shares },
        receiver: operator.address,
        userInputs: pickAssetInputs(
          await operator.adapter.getUtxosAt(operator.address),
          share.dotKey,
          wdQuote.local.shares,
        ),
        txLower: wdNow - 30_000n,
        txUpper: wdNow + 180_000n,
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        globalRefs: ctx.mergedGlobalRefs(wdRead),
      });

      await buildVerifySubmit(ctx, operator, "SyncWithdraw", wdPlan, {
        userCredentials: operator.wallet.userCredentials,
        allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
        expectedMint: { [share.assetKey]: -wdQuote.local.shares },
        allowedSigners: [operator.vkh],
        allowedWithdrawZeroScripts: [syncLogic],
        networkId: 0,
        maxFeeLovelace: 5_000_000n,
      });

      curSeq += 1n;
      curIdle -= netAssets;
      curSupply -= wdQuote.local.shares;
      curShares -= wdQuote.local.shares;
      await reconcileVaultOnChain(ctx, vaultId, "SyncWithdraw.Reconcile", {
        sequence: curSeq,
        idleAssets: curIdle,
        supply: curSupply,
        operatorShares: curShares,
        openRequests: 0,
        unclaimedClaims: 0,
      });
    });

    it("executes DirectDelivery autonomous keeper settlement, User CancelRequest, autonomous ExpiryRecovery, and User Self-Claim", async () => {
      const { client, operator } = ctx;
      const base = await reconcileVaultOnChain(ctx, vaultId, "Async.Baseline", {
        openRequests: 0,
        unclaimedClaims: 0,
      });
      let curSeq = base.onChainState.sequence;
      let curIdle = base.onChainState.idleAssets;
      let curSupply = base.onChainState.economicSupply;
      let curShares = base.operatorShares;

      // 1. DirectDelivery Async Deposit settled autonomously by running cvs-keeper
      {
        const offered = 10_000_000n;
        const quote = await client.verifiedSyncQuote(vaultId, "previewDeposit", offered, {
          includeContext: true,
        });
        const cfg = decodeConfigFromRead(quote.response);
        const { nowMs } = await getAnchoredNowMs(client);
        const submitPlan = buildSubmitRequestTx({
          config: cfg,
          controller: { kind: "Key", vkh: operator.vkh },
          refundAddress: operator.address,
          deadlinePosixMs: nowMs + 600_000n,
          kind: "DepositExactGross",
          offered,
          minimumOutput: quote.local.shares,
          receiver: operator.address,
          deliveryMode: "DirectDelivery",
          carryLovelace: 2_000_000n,
          settlerFee: 1_500_000n,
          userInputs: pickAdaInputs(
            await operator.adapter.getUtxosAt(operator.address),
            offered + 6_000_000n,
          ),
          globalRefs: ctx.mergedGlobalRefs(quote.response),
        });
        await buildVerifySubmit(ctx, operator, "Async.DirectDeliverySubmit", submitPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });

        const settleDeadline = Date.now() + 180_000;
        let settled = false;
        while (Date.now() < settleDeadline) {
          const r = await client.readVault(vaultId, { include: ["snapshot"] });
          if (decodeStateFromRead(r).sequence > curSeq) {
            settled = true;
            break;
          }
          await new Promise((res) => setTimeout(res, 3_000));
        }
        assert.equal(settled, true, "Timed out waiting for live cvs-keeper DirectDelivery settlement");

        curSeq += 1n;
        curIdle += offered;
        curSupply += quote.local.shares;
        curShares += quote.local.shares;
        await reconcileVaultOnChain(ctx, vaultId, "Async.DirectDeliverySettled", {
          sequence: curSeq,
          idleAssets: curIdle,
          supply: curSupply,
          operatorShares: curShares,
          openRequests: 0,
          unclaimedClaims: 0,
        });
      }

      // 2. User CancelRequest (unfillable minimumOutput skipped by keeper -> cancelled by user)
      {
        const offered = 10_000_000n;
        const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
        const cfg = decodeConfigFromRead(r);
        const { nowMs } = await getAnchoredNowMs(client);
        const submitPlan = buildSubmitRequestTx({
          config: cfg,
          controller: { kind: "Key", vkh: operator.vkh },
          refundAddress: operator.address,
          deadlinePosixMs: nowMs + 600_000n,
          kind: "DepositExactGross",
          offered,
          minimumOutput: 999_999_999_999n,
          receiver: operator.address,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_500_000n,
          settlerFee: 1_500_000n,
          userInputs: pickAdaInputs(
            await operator.adapter.getUtxosAt(operator.address),
            offered + 6_000_000n,
          ),
          globalRefs: ctx.mergedGlobalRefs(r),
        });
        await buildVerifySubmit(ctx, operator, "Async.CancelSubmit", submitPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });

        const afterSubmit = await reconcileVaultOnChain(ctx, vaultId, "Async.AfterCancelSubmit", {
          sequence: curSeq,
          openRequests: 1,
          unclaimedClaims: 0,
        });
        const reqDto = afterSubmit.openReqs[0];
        assert.ok(reqDto, "Expected open request in cvs-indexer");
        const requestGuard = cfg.modules.requestGuard;
        assert.ok(requestGuard, "Hybrid vault must configure requestGuard");

        const cancelPlan = buildRecoverRequestTx({
          requestGuardHash: requestGuard,
          requestUtxo: {
            ref: parseOutRef(reqDto.requestRef),
            address: {
              paymentCredential: { type: "Script", hash: requestGuard },
              stakeCredential: null,
            },
            value: parseFlatUtxoValue(reqDto.utxoValue),
            datum: reqDto.rawDatumCbor ? decodePlutusData(hexToBytes(reqDto.rawDatumCbor)) : null,
            referenceScriptHash: null,
          },
          refundAddress: parseAddress(reqDto.recovery.refundAddress),
          mode: "Cancel",
          controllerSigner: operator.vkh,
          globalRefs: ctx.mergedGlobalRefs(afterSubmit.readRes),
        });
        await buildVerifySubmit(ctx, operator, "Async.UserCancelRequest", cancelPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });
        await reconcileVaultOnChain(ctx, vaultId, "Async.AfterUserCancel", {
          sequence: curSeq,
          openRequests: 0,
          unclaimedClaims: 0,
        });
      }

      // 3. Autonomous Permissionless ExpiryRecovery (short 90s TTL swept by live keeper)
      {
        const offered = 10_000_000n;
        const r = await client.readVault(vaultId, { include: ["snapshot", "context"] });
        const cfg = decodeConfigFromRead(r);
        const { nowMs } = await getAnchoredNowMs(client);
        const submitPlan = buildSubmitRequestTx({
          config: cfg,
          controller: { kind: "Key", vkh: operator.vkh },
          refundAddress: operator.address,
          deadlinePosixMs: nowMs + 90_000n,
          kind: "DepositExactGross",
          offered,
          minimumOutput: 999_999_999_999n,
          receiver: operator.address,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_500_000n,
          settlerFee: 1_500_000n,
          userInputs: pickAdaInputs(
            await operator.adapter.getUtxosAt(operator.address),
            offered + 6_000_000n,
          ),
          globalRefs: ctx.mergedGlobalRefs(r),
        });
        await buildVerifySubmit(ctx, operator, "Async.ExpirySubmit", submitPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });

        const afterSubmit = await reconcileVaultOnChain(ctx, vaultId, "Async.AfterExpirySubmit", {
          sequence: curSeq,
          openRequests: 1,
        });
        const reqRefStr = afterSubmit.openReqs[0]!.requestRef;

        const expiryDeadline = Date.now() + 260_000;
        let expired = false;
        while (Date.now() < expiryDeadline) {
          const allExpired = await client.listRequests(vaultId, { status: "expired_refunded" });
          if (allExpired.items.some((item) => item.requestRef === reqRefStr)) {
            expired = true;
            break;
          }
          await new Promise((res) => setTimeout(res, 5_000));
        }
        assert.equal(expired, true, "Timed out waiting for autonomous ExpiryRecoveryWorker");
        await reconcileVaultOnChain(ctx, vaultId, "Async.AfterExpiryRecovery", {
          sequence: curSeq,
          openRequests: 0,
          unclaimedClaims: 0,
        });
      }

      // 4. FundedClaim Settled by Keeper -> User Self-Claim (DeliverClaims)
      {
        const offered = 10_000_000n;
        const quote = await client.verifiedSyncQuote(vaultId, "previewDeposit", offered, {
          includeContext: true,
        });
        const cfg = decodeConfigFromRead(quote.response);
        const { nowMs } = await getAnchoredNowMs(client);
        const submitPlan = buildSubmitRequestTx({
          config: cfg,
          controller: { kind: "Key", vkh: operator.vkh },
          refundAddress: operator.address,
          deadlinePosixMs: nowMs + 600_000n,
          kind: "DepositExactGross",
          offered,
          minimumOutput: quote.local.shares,
          receiver: operator.address,
          deliveryMode: "FundedClaim",
          carryLovelace: 3_000_000n,
          settlerFee: 1_500_000n,
          userInputs: pickAdaInputs(
            await operator.adapter.getUtxosAt(operator.address),
            offered + 7_000_000n,
          ),
          globalRefs: ctx.mergedGlobalRefs(quote.response),
        });
        await buildVerifySubmit(ctx, operator, "Async.FundedClaimSubmit", submitPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });

        const waitDeadline = Date.now() + 180_000;
        let claimDto = null;
        while (Date.now() < waitDeadline) {
          const claims = await client.listClaims(vaultId, { status: "unclaimed" });
          if (claims.items.length > 0) {
            claimDto = claims.items[0]!;
            break;
          }
          await new Promise((res) => setTimeout(res, 1_000));
        }
        assert.ok(claimDto, "Timed out waiting for FundedClaim UTxO from live keeper settlement");

        const claimVal = claimDto.utxoValue
          ? parseFlatUtxoValue(claimDto.utxoValue, BigInt(claimDto.carriedLovelace))
          : {
              lovelace: BigInt(claimDto.carriedLovelace),
              assets:
                claimDto.assetPolicy !== null && claimDto.assetName !== null
                  ? {
                      [assetKey(claimDto.assetPolicy, claimDto.assetName)]: BigInt(
                        claimDto.economicQuantity,
                      ),
                    }
                  : {},
            };
        const claimScript = cfg.modules.claimScript;
        assert.ok(claimScript, "Hybrid vault must configure claimScript");
        const claimPlan = buildDeliverClaimsTx({
          claimScriptHash: claimScript,
          items: [
            {
              claimUtxo: {
                ref: parseOutRef(claimDto.claimRef),
                address: {
                  paymentCredential: { type: "Script", hash: claimScript },
                  stakeCredential: null,
                },
                value: claimVal,
                datum: claimDto.rawDatumCbor
                  ? decodePlutusData(hexToBytes(claimDto.rawDatumCbor))
                  : null,
                referenceScriptHash: null,
              },
              receiver: parseAddress(claimDto.receiver),
            },
          ],
          globalRefs: ctx.mergedGlobalRefs(quote.response),
        });
        await buildVerifySubmit(ctx, operator, "Async.UserSelfClaim", claimPlan, {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [],
          allowedWithdrawZeroScripts: [claimScript],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        });

        curSeq += 1n;
        curIdle += offered;
        curSupply += quote.local.shares;
        curShares += quote.local.shares;
        await reconcileVaultOnChain(ctx, vaultId, "Async.AfterSelfClaim", {
          sequence: curSeq,
          idleAssets: curIdle,
          supply: curSupply,
          operatorShares: curShares,
          openRequests: 0,
          unclaimedClaims: 0,
        });
      }
    });
  },
);
