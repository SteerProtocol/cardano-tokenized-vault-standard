// Opt-in Live Cardano Preview Integration Test: Mode 2 Pull-Oracle ManagedVault & Authenticated NAV Snapshots
// Run via: LIVE_PREVIEW_E2E=1 node --conditions=@cvs/source --test packages/testing/test/live/managed-pull-oracle-nav.live.test.ts

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { bytesToHex, decodePlutusData, hexToBytes, type OutputReference } from "@cvs/core";
import { applyPullOracleValuation, decodeValuationEnvelope } from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  buildCheckpointNavTx,
  buildConfigRefFromRead,
  buildStateUtxoFromRead,
  buildSyncTx,
  computeNetworkDomain,
  decodeConfigFromRead,
  decodeStateFromRead,
  type TxPlan,
} from "@cvs/tx";
import { PullOracleNavPublisher, createEd25519CommitteeAttestor } from "@cvs/keeper";
import {
  buildVerifySubmit,
  closeAndFinalizeVault,
  ensureWalletFunded,
  getAnchoredNowMs,
  isLivePreviewEnabled,
  loadLivePreviewContext,
  pickAdaInputs,
  reconcileVaultOnChain,
  shareAssetKeyParts,
  waitForIndexerSlot,
  waitForTxConfirmedOnKupo,
  type LivePreviewContext,
} from "../../src/live/harness.ts";

function generateCommitteeMember(): { readonly pubKeyHex: string; readonly pkcs8Der: Uint8Array } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const pkcs8Der = privateKey.export({ type: "pkcs8", format: "der" });
  const rawPub32 = new Uint8Array(spkiDer.subarray(spkiDer.length - 32));
  return {
    pubKeyHex: bytesToHex(rawPub32),
    pkcs8Der: new Uint8Array(pkcs8Der),
  };
}

function fitWindowToValidity(
  nowMs: bigint,
  upperAnchorMs: bigint,
  validity: { readonly validFrom: bigint; readonly validTo: bigint },
  maxTxWindowMs = 100_000n,
): { readonly txLower: bigint; readonly txUpper: bigint } {
  const rawLower = upperAnchorMs > nowMs ? nowMs : nowMs - 15_000n;
  const txLower = rawLower < validity.validFrom ? validity.validFrom : rawLower;
  const rawUpper = upperAnchorMs + maxTxWindowMs;
  const cappedUpper = rawUpper - txLower > maxTxWindowMs ? txLower + maxTxWindowMs : rawUpper;
  const txUpper = cappedUpper > validity.validTo ? validity.validTo : cappedUpper;
  assert.ok(
    txLower < txUpper,
    `Cannot fit tx validity inside envelope [${validity.validFrom}, ${validity.validTo}] at now=${nowMs}`,
  );
  return { txLower, txUpper };
}

describe(
  "Live Preview: Mode 2 Pull-Oracle ManagedVault & Authenticated NAV Snapshots",
  { skip: !isLivePreviewEnabled(), timeout: 1_200_000 },
  () => {
    let ctx: LivePreviewContext;

    before(async () => {
      ctx = await loadLivePreviewContext({ includeStranger: true });
    });

    after(async () => {
      if (ctx) await ctx.cleanup();
    });

    it("publishes a 2-of-3 Ed25519 pull-oracle valuation validator, enforces 401 auth and HMAC NAV pushes, executes SyncDeposit and CheckpointNAV, invalidates on external UTxO spends, and closes the vault", async () => {
      const { client, operator, stranger } = ctx;
      assert.ok(stranger, "Stranger wallet must be initialized to isolate external dependency UTxO");
      await ensureWalletFunded(ctx, operator, stranger, 10_000_000n);
      const deployer = ctx.createDeployer("managed-pull-oracle.manifest.json");

      // 1. Parameterize, publish & register 2-of-3 Ed25519 pull_oracle_valuation validator
      const m0 = generateCommitteeMember();
      const m1 = generateCommitteeMember();
      const m2 = generateCommitteeMember();
      const applied = applyPullOracleValuation(ctx.blueprint, 2n, [
        m0.pubKeyHex,
        m1.pubKeyHex,
        m2.pubKeyHex,
      ]);
      const pubOracle = await deployer.publishAndRegisterScript({
        label: "pull-oracle-2of3-live",
        compiledCodeHex: applied.compiledCodeHex,
        expectedScriptHash: applied.hash,
        registerWithdraw: true,
      });
      const pullOracleHash = pubOracle.scriptHash;
      const pullOracleRef: OutputReference = {
        transactionId: pubOracle.refScript.txHash,
        outputIndex: pubOracle.refScript.outputIndex,
      };

      // 2. Deploy ephemeral Mode 2 ManagedVault (explicit Preview networkDomain = computeNetworkDomain(2))
      const previewNetworkDomain = computeNetworkDomain(2);
      const deployRes = await deployer.deployVault({
        shareMode: "Cip68Default",
        vaultKind: "sync",
        factoryRegistered: false,
        underlying: { kind: "Ada" },
        shareLabel: "svMGDPO",
        networkDomain: previewNetworkDomain,
        maxTxValidityMs: 120_000n,
        maxRequestTtlMs: 30_000n,
        managed: {
          valuationValidator: pullOracleHash,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [],
        },
        governance: {
          admin: { kind: "Key", vkh: operator.vkh },
          manager: { kind: "Key", vkh: operator.vkh },
          pauseAuthority: { kind: "Key", vkh: operator.vkh },
          metadataAuthority: { kind: "Key", vkh: operator.vkh },
          timelockDelayMs: 60_000n,
          maxPauseDurationMs: 600_000n,
          minReserveTopupLovelace: 1_000_000n,
        },
        publishVaultMintRef: true,
        metadata: {
          name: "Live Pull-Oracle ManagedVault",
          ticker: "svMGDPO",
          decimals: 6,
          description: "Ephemeral Mode 2 Pull-Oracle ManagedVault live on Cardano Preview",
          logo: "https://steer.finance/logo.png",
        },
      });
      const vaultId = deployRes.vaultId;
      assert.ok(deployRes.record.vaultMintRef, "Expected vaultMintRef published during deploy");
      const extraRefs = {
        vaultMint: {
          transactionId: deployRes.record.vaultMintRef.txHash,
          outputIndex: deployRes.record.vaultMintRef.outputIndex,
        },
        valuationValidator: pullOracleRef,
      };
      const deployConf = await waitForTxConfirmedOnKupo(ctx, deployRes.txHash, 0);
      await waitForIndexerSlot(client, deployConf.slot);

      const share = shareAssetKeyParts(vaultId, deployRes.config.terms.shareProfile);
      const syncLogic = deployRes.config.modules.syncLogic;
      const managedLogic = deployRes.config.modules.managedLogic;
      assert.ok(syncLogic && managedLogic, "ManagedVault must configure syncLogic and managedLogic");

      // 3. Prove unauthenticated POST /v1/internal/nav-snapshots fails closed with 401
      const unauthRes = await fetch(`${ctx.indexerUrl}/v1/internal/nav-snapshots`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vaultId }),
      });
      assert.equal(unauthRes.status, 401, "Unauthenticated NAV snapshot push must return 401");

      // 4. Create a dedicated external dependency UTxO (2 tADA) on stranger.address so operator
      //    Blaze coin selection during SyncDeposit/CheckpointNAV can NEVER accidentally spend it!
      const createDepPlan: TxPlan = {
        intent: "ManagedPullOracle.CreateExternalDep",
        inputs: [],
        spendRedeemers: [],
        referenceInputs: [],
        outputs: [
          {
            address: stranger.address,
            value: { lovelace: 2_000_000n, assets: {} },
            datum: null,
            referenceScriptHash: null,
          },
        ],
        mints: [],
        withdrawals: [],
        certificates: [],
        requiredSigners: [operator.vkh],
        validityRange: { validFrom: null, validTo: null },
        auxiliaryData: null,
        collateralInputs: [],
        collateralReturn: null,
        totalCollateral: null,
        feeLovelace: 0n,
        votingProcedures: [],
        proposalProcedures: [],
        donationLovelace: 0n,
      };
      const depTxSummary = await buildVerifySubmit(
        ctx,
        operator,
        "Managed.CreateExternalDep",
        createDepPlan,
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
      const depOutRefStr = `${depTxSummary.txHash.toLowerCase()}#0`;

      // 5. Publish signed 2-of-3 ValuationEnvelope via PullOracleNavPublisher -> HMAC-SHA256
      const attestor = createEd25519CommitteeAttestor({
        networkDomain: deployRes.config.terms.networkDomain,
        signers: [
          { index: 0, privateKeyPkcs8Der: m0.pkcs8Der },
          { index: 2, privateKeyPkcs8Der: m2.pkcs8Der },
        ],
      });
      const navPublisher = new PullOracleNavPublisher({
        client,
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
      });

      const afterDeploy = await reconcileVaultOnChain(ctx, vaultId, "Managed.Baseline", {
        sequence: 0n,
        idleAssets: 0n,
      });
      const { nowMs: pubNow } = await getAnchoredNowMs(client);
      const pubRes = await navPublisher.runVault(
        {
          vaultId,
          config: afterDeploy.onChainConfig,
          globalRefs: ctx.mergedGlobalRefs(afterDeploy.readRes, extraRefs),
          navPublisher: {
            enabled: true,
            // Single-secret INTERNAL_NAV_HMAC_SECRET omits keyId (fail-closed keyId verification)
            auth: { hmacSecret: ctx.hmacSecret },
            attestor,
            ttlMs: 240_000n,
            calculator: async () => ({
              grossAssets: 0n,
              totalLiabilities: 0n,
              dependsOnUtxos: [depOutRefStr],
              positions: [],
            }),
          },
        },
        { nowMs: pubNow },
      );
      assert.equal(pubRes.kind, "submitted", `Expected submitted NAV snapshot, got ${JSON.stringify(pubRes)}`);

      const navAfterPub = await client.getNav(vaultId);
      assert.equal(navAfterPub.provenance, "pull_oracle");
      assert.equal(navAfterPub.staleness?.isStale, false);

      // 6. Mode 2 SyncDeposit (20 tADA) consuming the signed ValuationEnvelope
      const depGross = 20_000_000n;
      const qDep = await client.verifiedSyncQuote(vaultId, "previewDeposit", depGross, {
        includeContext: true,
      });
      assert.ok(qDep.response.context?.valuationEnvelopeCbor, "Expected valuationEnvelopeCbor in read context");
      const envDep = decodeValuationEnvelope(
        decodePlutusData(hexToBytes(qDep.response.context.valuationEnvelopeCbor)),
      );
      const { nowMs: depNow, upperAnchorMs: depUpper } = await getAnchoredNowMs(client);
      const depWin = fitWindowToValidity(depNow, depUpper, envDep.claims[0]!.validity);

      await buildVerifySubmit(
        ctx,
        operator,
        "Managed.Mode2SyncDeposit",
        buildSyncTx({
          config: decodeConfigFromRead(qDep.response),
          configRef: buildConfigRefFromRead(qDep.response),
          stateUtxo: buildStateUtxoFromRead(decodeConfigFromRead(qDep.response), qDep.response),
          state: decodeStateFromRead(qDep.response),
          op: { kind: "Deposit", grossAssets: depGross, minShares: qDep.local.shares },
          receiver: operator.address,
          receiverLovelace: 2_000_000n,
          userInputs: pickAdaInputs(
            await operator.adapter.getUtxosAt(operator.address),
            depGross + 5_000_000n,
          ),
          valuation: { envelope: envDep, refScript: pullOracleRef },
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
          allowedWithdrawZeroScripts: [syncLogic, pullOracleHash],
          valuationValidatorScriptHash: pullOracleHash,
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        },
      );
      const afterDep = await reconcileVaultOnChain(ctx, vaultId, "Managed.AfterSyncDeposit", {
        sequence: 1n,
        idleAssets: depGross,
      });

      // 7. CheckpointNAV consuming the signed ValuationEnvelope
      const rCp = afterDep.readRes;
      assert.ok(rCp.context?.valuationEnvelopeCbor, "Expected valuationEnvelopeCbor for CheckpointNAV");
      const envCp = decodeValuationEnvelope(
        decodePlutusData(hexToBytes(rCp.context.valuationEnvelopeCbor)),
      );
      const { nowMs: cpNow, upperAnchorMs: cpUpper } = await getAnchoredNowMs(client);
      const cpWin = fitWindowToValidity(cpNow, cpUpper, envCp.claims[0]!.validity);

      await buildVerifySubmit(
        ctx,
        operator,
        "Managed.CheckpointNAV",
        buildCheckpointNavTx({
          config: afterDep.onChainConfig,
          configRef: buildConfigRefFromRead(rCp),
          stateUtxo: buildStateUtxoFromRead(afterDep.onChainConfig, rCp),
          state: afterDep.onChainState,
          valuation: { envelope: envCp, refScript: pullOracleRef },
          signers: [operator.vkh],
          txLower: cpWin.txLower,
          txUpper: cpWin.txUpper,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          globalRefs: ctx.mergedGlobalRefs(rCp, extraRefs),
        }),
        {
          userCredentials: operator.wallet.userCredentials,
          allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [operator.vkh],
          allowedWithdrawZeroScripts: [managedLogic, pullOracleHash],
          managedLogicScriptHash: managedLogic,
          valuationValidatorScriptHash: pullOracleHash,
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        },
      );
      await reconcileVaultOnChain(ctx, vaultId, "Managed.AfterCheckpointNAV", { sequence: 2n });

      // 8. Spend the external dependency UTxO from stranger wallet -> prove immediate indexer invalidation (`isStale === true`)
      const strangerUtxos = await stranger.adapter.getUtxosAt(stranger.address);
      const depUtxo = strangerUtxos.find(
        (u) => `${u.ref.transactionId.toLowerCase()}#${u.ref.outputIndex}` === depOutRefStr,
      );
      assert.ok(depUtxo, `Expected external dependency UTxO ${depOutRefStr} on stranger wallet`);
      await buildVerifySubmit(
        ctx,
        stranger,
        "Managed.SpendExternalDep",
        {
          ...createDepPlan,
          intent: "ManagedPullOracle.SpendExternalDep",
          inputs: [depUtxo],
          outputs: [],
          requiredSigners: [stranger.vkh],
        },
        {
          userCredentials: stranger.wallet.userCredentials,
          allowedUserStakeCredentials: stranger.wallet.allowedUserStakeCredentials,
          expectedMint: {},
          allowedSigners: [stranger.vkh],
          allowedWithdrawZeroScripts: [],
          networkId: 0,
          maxFeeLovelace: 5_000_000n,
        },
      );

      const navInvalidated = await client.getNav(vaultId);
      assert.equal(
        navInvalidated.staleness?.isStale,
        true,
        "Spending dependent external UTxO must immediately mark NAV snapshot stale",
      );
      assert.ok(
        navInvalidated.staleness?.invalidatedAtSlot !== null &&
          navInvalidated.staleness?.invalidatedAtSlot !== undefined,
        "Expected invalidatedAtSlot populated after external UTxO spend",
      );

      // 9. Auto-refresh NAV snapshot and cleanly close + finalize the ephemeral vault
      await closeAndFinalizeVault(ctx, vaultId, {
        globalRefsExtra: extraRefs,
        valuation: async () => {
          const r = await client.readVault(vaultId, { include: ["snapshot", "context", "nav"] });
          const { nowMs: refNow } = await getAnchoredNowMs(client);
          const refPub = await navPublisher.runVault(
            {
              vaultId,
              config: decodeConfigFromRead(r),
              globalRefs: ctx.mergedGlobalRefs(r, extraRefs),
              navPublisher: {
                enabled: true,
                auth: { hmacSecret: ctx.hmacSecret },
                attestor,
                ttlMs: 240_000n,
                calculator: async () => ({
                  grossAssets: 0n,
                  totalLiabilities: 0n,
                  dependsOnUtxos: [],
                  positions: [],
                }),
              },
            },
            { nowMs: refNow },
          );
          assert.equal(
            refPub.kind,
            "submitted",
            `Expected refreshed NAV snapshot to submit, got ${JSON.stringify(refPub)}`,
          );
          const fresh = await client.readVault(vaultId, { include: ["snapshot", "context", "nav"] });
          assert.ok(fresh.context?.valuationEnvelopeCbor, "Expected refreshed valuationEnvelopeCbor");
          const env = decodeValuationEnvelope(
            decodePlutusData(hexToBytes(fresh.context.valuationEnvelopeCbor)),
          );
          const { nowMs: n, upperAnchorMs: u } = await getAnchoredNowMs(client);
          const win = fitWindowToValidity(n, u, env.claims[0]!.validity);
          return {
            valuation: { envelope: env, refScript: pullOracleRef },
            validatorHash: pullOracleHash,
            txLower: win.txLower,
            txUpper: win.txUpper,
          };
        },
      });
    });
  },
);
