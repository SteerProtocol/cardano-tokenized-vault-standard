import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CIP67_FT_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  UQTY_MAX,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  encodePlutusDataHex,
  pdConstr,
  pdInt,
  utf8ToBytes,
  type ConfigDatum,
  type RegistryDatum,
  type RequestDatum,
  type StateDatum,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  decodeCip68MetadataDatum,
  decodeClaimEscrowDatum,
  decodeConfigDatum,
  decodeOutputReference,
  decodeRegistryDatum,
  decodeStateDatum,
  decodeValuationEnvelope,
  encodeCip68MetadataDatum,
  encodeConfigDatum,
  encodeRegistryDatum,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeStateDatum,
  loadCvsBlueprint,
  moduleSetFromBlueprint,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  applyRoleAuthWitness,
  assetKey,
  buildCancelUpdateTx,
  buildCollectFeesTx,
  buildDeliverClaimsTx,
  buildExecuteUpdateTx,
  buildFinalizeCloseTx,
  buildInitRegistryTx,
  buildInitializeVaultTx,
  buildInsolventWipeoutRedeemTx,
  buildProposeUpdateTx,
  buildRecapitalizeTx,
  buildRecoverRequestEscrowTx,
  buildRecoverRequestTx,
  buildSetHealthTx,
  buildSetPauseTx,
  buildSettleBatchTx,
  buildSubmitRequestTx,
  buildSyncTx,
  buildTopUpReserveTx,
  buildUpdateMetadataTx,
  buildUpdateRegistryTx,
  claimEscrowAddress,
  companionCustodyAddress,
  computeOutputMinLovelace,
  computeProposeUpdateMinAddedLovelace,
  createMockEd25519Keypair,
  cvsPresets,
  expectedStateAddress,
  mergeSignerLists,
  mkValue,
  plGlobalTransferRedeemer,
  posixMsToSlot,
  refNftNameOf,
  requestEscrowAddress,
  resolveFeeOutputAddress,
  slotToPosixMs,
  validCip113Recipient,
  validPlbAddress,
  validatePresetConfig,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type CollectFeesParams,
  type DeliverClaimsParams,
  type FinalizeCloseParams,
  type InsolventWipeoutRedeemParams,
  type ProposeUpdateParams,
  type RoleAuthWitness,
  type SetHealthParams,
  type Utxo,
} from "@cvs/tx";

const bp = loadCvsBlueprint(
  readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
);
const MODS = moduleSetFromBlueprint(bp);
const H_VID = "aa".repeat(28);
const H_FAC = "ff".repeat(28);
const H_DOMAIN = "01".repeat(32);
const H_PLB = "c1".repeat(28);
const H_PLG = "c2".repeat(28);
const H_PP = "c3".repeat(28);
const H_REG = "c4".repeat(28);
const H_SHARE_POL = "c5".repeat(28);
const H_ISSUE = "c6".repeat(28);
const H_XFER = "c7".repeat(28);
const H_USDM = "d1".repeat(28);
const H_MANAGED = "d2".repeat(28);
const H_EPOCH = "d3".repeat(28);
const H_VAL = "d4".repeat(28);
const H_ADAPTER = "d5".repeat(28);
const H_REG_GUARD = "d6".repeat(28);
const H_ROLE_SCRIPT = "d7".repeat(28);
const H_CAP_NFT_POL = "d8".repeat(28);
const H_CAP_NFT_NAME = bytesToHex(utf8ToBytes("ADMIN_CAP"));

// Real WebCrypto Ed25519 keypairs for every signing role
const KP_ADMIN = await createMockEd25519Keypair();
const KP_USER = await createMockEd25519Keypair();
const KP_SETTLER = await createMockEd25519Keypair();
const KP_FEE = await createMockEd25519Keypair();
const ALL_KEYPAIRS = [KP_ADMIN, KP_USER, KP_SETTLER, KP_FEE];

const VKH_ADMIN = KP_ADMIN.vkh;
const VKH_USER = KP_USER.vkh;
const VKH_SETTLER = KP_SETTLER.vkh;
const VKH_FEE = KP_FEE.vkh;

const VK_USER_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_USER },
  stakeCredential: null,
};
const VK_ADMIN_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_ADMIN },
  stakeCredential: null,
};
const VK_SETTLER_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_SETTLER },
  stakeCredential: null,
};
const VK_FEE_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: VKH_FEE },
  stakeCredential: null,
};
const PLB_USER_ADDR = {
  paymentCredential: { type: "Script" as const, hash: H_PLB },
  stakeCredential: {
    type: "Inline" as const,
    credential: { type: "VerificationKey" as const, hash: VKH_USER },
  },
};
const PLB_ADMIN_ADDR = {
  paymentCredential: { type: "Script" as const, hash: H_PLB },
  stakeCredential: {
    type: "Inline" as const,
    credential: { type: "VerificationKey" as const, hash: VKH_ADMIN },
  },
};
const PLB_FEE_ADDR = {
  paymentCredential: { type: "Script" as const, hash: H_PLB },
  stakeCredential: {
    type: "Inline" as const,
    credential: { type: "VerificationKey" as const, hash: VKH_FEE },
  },
};

const CIP113_REF = {
  programmableLogicBase: H_PLB,
  programmableLogicGlobal: H_PLG,
  protocolParamsPolicy: H_PP,
  registryPolicy: H_REG,
};

const USDM_NAME_HEX = bytesToHex(utf8ToBytes("USDM"));
const USDM_KEY = assetKey(H_USDM, USDM_NAME_HEX);
const SV_USDM_SHARE_KEY = assetKey(
  H_SHARE_POL,
  CIP67_FT_PREFIX_HEX + bytesToHex(utf8ToBytes("svUSDM")),
);

function mkUtxo(
  txByte: string,
  idx: number,
  address: Utxo["address"],
  value: Utxo["value"],
  datum: Utxo["datum"] = null,
): Utxo {
  return {
    ref: { transactionId: txByte.repeat(32), outputIndex: idx },
    address,
    value,
    datum,
    referenceScriptHash: null,
  };
}

function makeAdaSyncConfig(): { cfg: ConfigDatum; st0: StateDatum; stateAddr: Utxo["address"] } {
  const preset = cvsPresets.syncVault({
    networkDomain: H_DOMAIN,
    underlying: { kind: "Ada" },
    shareLabel: "svADA",
    modules: MODS,
    admin: { kind: "Key", vkh: VKH_ADMIN },
    feeRecipient: VK_FEE_ADDR,
    entryBps: 50n,
    exitBps: 25n,
    managementBps: 200n,
  });
  const cfg: ConfigDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VID,
    factoryPolicy: null,
    seed: { transactionId: "01".repeat(32), outputIndex: 0 },
    configVersion: 1n,
    terms: preset.terms,
    modules: preset.modules,
    governance: preset.governance,
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };
  const st0: StateDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VID,
    configVersion: 1n,
    sequence: 0n,
    idleAssets: 1_000_000_000n,
    economicSupply: 1_000_000_000n,
    storageLovelace: 2_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 10_000_000n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: 1_700_000_000_000n,
      hwmNum: 1n,
      hwmDen: 1n,
    },
    managed: null,
    epoch: null,
  };
  return { cfg, st0, stateAddr: expectedStateAddress(cfg) };
}

describe("@cvs/tx presets, CIP-113 builders, and Conway Pre-Signing Verifier", () => {
  it("enforces CIP-113 validPlbAddress & validCip113Recipient (rejects Enterprise PLB & custody_addr aliasing)", () => {
    assert.ok(validPlbAddress(PLB_USER_ADDR, H_PLB, H_VID));
    assert.ok(validCip113Recipient(PLB_USER_ADDR, H_PLB, H_VID));
    assert.ok(validCip113Recipient(VK_FEE_ADDR, H_PLB, H_VID));
    // Enterprise PLB rejected
    const entPlb = { paymentCredential: { type: "Script" as const, hash: H_PLB }, stakeCredential: null };
    assert.ok(!validPlbAddress(entPlb, H_PLB, H_VID));
    assert.ok(!validCip113Recipient(entPlb, H_PLB, H_VID));
    // Custody_addr alias rejected
    assert.ok(!validPlbAddress(companionCustodyAddress(H_PLB, H_VID), H_PLB, H_VID));
    assert.ok(!validCip113Recipient(companionCustodyAddress(H_PLB, H_VID), H_PLB, H_VID));
    // Payment credential aliasing forbiddenVaultId rejected by validCip113Recipient
    assert.ok(
      !validCip113Recipient(
        { paymentCredential: { type: "Script", hash: H_VID }, stakeCredential: null },
        H_PLB,
        H_VID,
      ),
    );
    // Vault-of-Vaults parent vault_B != vault_A permitted!
    assert.ok(validPlbAddress(companionCustodyAddress(H_PLB, "bb".repeat(28)), H_PLB, H_VID));

    // resolveFeeOutputAddress routes non-PLB treasury cleanly to PLB staked to treasury credential
    const routed = resolveFeeOutputAddress(
      VK_FEE_ADDR,
      false,
      CIP113_REF,
      { kind: "Cip68Default", label: "7376414441" },
      H_VID,
    );
    assert.equal(routed.paymentCredential.hash, H_PLB);
    assert.equal(routed.stakeCredential?.credential.hash, VKH_FEE);
  });

  it("builds CIP-113 Vault Genesis via syncVault preset + verifies via Conway verifier with real Ed25519", async () => {
    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic: H_ISSUE,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
      entryBps: 50n,
      exitBps: 25n,
    });

    const seedUtxo = mkUtxo("01", 0, VK_ADMIN_ADDR, mkValue(15_000_000n));
    const plan = buildInitializeVaultTx({
      vaultId: H_VID,
      seedUtxo,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      factoryRegistration: {
        factoryPolicy: H_FAC,
        templateVersion: 1n,
        registryRef: { transactionId: "99".repeat(32), outputIndex: 0 },
        deployerSigner: VKH_ADMIN,
      },
    });

    assert.equal(plan.outputs.length, 3); // Config, State, CIP-113 companion custody
    assert.equal(plan.certificates.length, 1); // RegCert(Script(vault_id))
    assert.equal(plan.withdrawals[0]?.credential.hash, MODS.configGuard);

    const adapter = new InMemoryMockTxAdapter({ keypairs: ALL_KEYPAIRS });
    const evaluated = await adapter.buildAndEvaluate(plan);
    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawalScripts: [MODS.configGuard],
      expectedMint: {
        [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n,
        [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n,
        [assetKey(H_FAC, H_VID)]: 1n,
      },
      allowedSigners: [VKH_ADMIN],
      allowedCertificates: [{ kind: "RegisterCredential", credential: { type: "Script", hash: H_VID } }],
    });
    assert.equal(approval.userNetDeltas.lovelace, -15_000_000n);
    assert.deepEqual(approval.requiredKeyHashes, [VKH_ADMIN]);

    const signed = await adapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed);
    const txHash = await adapter.submitTx(signed);
    assert.equal(txHash.length, 64);
  });

  it("builds full CIP-113 sync deposit, async funded-claim batch settlement, DeliverClaims, CollectFees, wipeout, and FinalizeClose with Conway verification", async () => {
    const adapter = new InMemoryMockTxAdapter({ keypairs: ALL_KEYPAIRS });
    const preset = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic: H_ISSUE,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
      enableSyncFallback: true,
    });
    const cfg: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      factoryPolicy: null,
      seed: { transactionId: "01".repeat(32), outputIndex: 0 },
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    const st0: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      configVersion: 1n,
      sequence: 0n,
      idleAssets: 0n,
      economicSupply: 0n,
      storageLovelace: 2_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: null,
      managed: null,
      epoch: null,
    };
    const stateAddr = expectedStateAddress(cfg);
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );
    const custUtxo = mkUtxo("03", 0, companionCustodyAddress(H_PLB, H_VID), mkValue(2_000_000n));
    const userIn = mkUtxo(
      "04",
      0,
      PLB_USER_ADDR,
      mkValue(5_000_000n, { [USDM_KEY]: 1_000_000n }),
    );
    const userCol = mkUtxo("0e", 0, VK_USER_ADDR, mkValue(5_000_000n));

    // 1. CIP-113 Sync Deposit + full verifyWalletEffects (with real userNetDeltas!) + Ed25519 witness binding
    const syncPlan = buildSyncTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo,
      state: st0,
      op: { kind: "Deposit", grossAssets: 1_000_000n, minShares: 1_000_000_000n },
      receiver: PLB_USER_ADDR,
      userInputs: [userIn],
      companionCustodyInputs: [custUtxo],
    });
    assert.equal(syncPlan.outputs.length, 3); // State, Receiver PLB shares, Companion Custody USDM (ZERO fee_output!)
    const nextSt = decodeStateDatum(syncPlan.outputs[0]!.datum!);
    assert.equal(nextSt.idleAssets, 1_000_000n);
    assert.equal(nextSt.economicSupply, 1_000_000_000n);

    const evalSync = await adapter.buildAndEvaluate({
      ...syncPlan,
      collateralInputs: [userCol],
      collateralReturn: { address: VK_USER_ADDR, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
      totalCollateral: 1_000_000n,
    });
    const syncApproval = verifyWalletEffects(evalSync, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawZeroScripts: [MODS.syncLogic!, H_VID, H_PLG, H_ISSUE],
      expectedMint: { [SV_USDM_SHARE_KEY]: 1_000_000_000n },
      allowedSigners: [],
    });
    // Real non-zero userNetDeltas for USDM (-1M) and CIP-113 shares (+1B)!
    assert.equal(syncApproval.userNetDeltas[USDM_KEY], -1_000_000n);
    assert.equal(syncApproval.userNetDeltas[SV_USDM_SHARE_KEY], 1_000_000_000n);
    assert.equal(syncApproval.userNetDeltas.lovelace, -3_000_000n);
    const signedSync = await adapter.signTx(evalSync);
    await verifySignedWitnessBinding(syncApproval, signedSync);

    // 2. CIP-113 Async SubmitRequest (CIP-113 paired-escrow: RequestDatum + RequestEscrowDatum)
    const subPlan = buildSubmitRequestTx({
      config: cfg,
      controller: { kind: "Key", vkh: VKH_USER },
      refundAddress: PLB_USER_ADDR,
      deadlinePosixMs: 50_000n,
      kind: "DepositExactGross",
      offered: 5_000_000n,
      minimumOutput: 1n,
      receiver: PLB_USER_ADDR,
      deliveryMode: "FundedClaim",
      carryLovelace: 2_000_000n,
      settlerFee: 1_000_000n, // >= 1_000_000n Cardano min-UTxO
      userInputs: [userIn],
    });
    assert.equal(subPlan.outputs.length, 2); // RequestDatum + RequestEscrowDatum!

    // 3. Paired Recovery (CancelRequest + RecoveryConservation)
    const reqUtxo = mkUtxo(
      "10",
      0,
      subPlan.outputs[0]!.address,
      subPlan.outputs[0]!.value,
      subPlan.outputs[0]!.datum,
    );
    const reqEscUtxo = mkUtxo(
      "10",
      1,
      subPlan.outputs[1]!.address,
      subPlan.outputs[1]!.value,
      subPlan.outputs[1]!.datum,
    );
    const cancelPlan = buildRecoverRequestTx({
      requestGuardHash: MODS.requestGuard,
      requestUtxo: reqUtxo,
      pairedEscrowUtxo: reqEscUtxo,
      refundAddress: PLB_USER_ADDR,
      mode: "Cancel",
      controllerSigner: VKH_USER,
      cip113Protocol: CIP113_REF,
    });
    assert.equal(cancelPlan.withdrawals.length, 2); // requestGuard + pl_global
    assert.equal(cancelPlan.outputs[0]!.value.lovelace, 5_000_000n);

    // 4. CIP-113 Async SettleBatch (CIP-113 paired-escrow ClaimDatum + ClaimEscrowDatum #6.1280 + SettlementConservation)
    const reqDatum: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: {
        vaultId: H_VID,
        controller: { kind: "Key", vkh: VKH_USER },
        refundAddress: PLB_USER_ADDR,
        deadlinePosixMs: 50_000n,
      },
      economicBody: {
        configVersion: 1n,
        kind: "DepositExactGross",
        offered: 5_000_000n,
        minimumOutput: 1n,
        receiver: PLB_USER_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_000_000n,
        settlerFee: 1_000_000n, // >= 1_000_000n Cardano min-UTxO
        allowPartialFill: false,
        epochId: null,
      },
    };
    const batchPlan = buildSettleBatchTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo,
      state: st0,
      items: [
        {
          requestUtxo: mkUtxo(
            "20",
            0,
            { paymentCredential: { type: "Script", hash: MODS.requestGuard }, stakeCredential: null },
            mkValue(3_000_000n),
            encodeRequestDatum(reqDatum),
          ),
          request: reqDatum,
          pairedEscrowUtxo: mkUtxo(
            "20",
            1,
            requestEscrowAddress(H_PLB, MODS.requestGuard),
            mkValue(2_000_000n, { [USDM_KEY]: 5_000_000n }),
            encodeRequestEscrowDatum({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              pairOutputIndex: 0,
              recovery: reqDatum.recovery,
            }),
          ),
        },
      ],
      settlerRewardAddress: VK_SETTLER_ADDR,
      companionCustodyInputs: [custUtxo],
      txLower: 10_000n,
      txUpper: 11_000n,
    });
    // Outputs: 0=State, 1=ClaimDatum, 2=ClaimEscrowDatum, 3=SettlerReward, 4=CompanionCustody
    assert.equal(batchPlan.outputs.length, 5);
    assert.equal(batchPlan.outputs[3]!.value.lovelace, 1_000_000n);
    const decodedClaimEsc = decodeClaimEscrowDatum(batchPlan.outputs[2]!.datum!);
    assert.equal(decodedClaimEsc.claimOutputIndex, 1);

    // 5. DeliverClaims (O(N) claim_script.withdraw)
    const deliverPlan = buildDeliverClaimsTx({
      claimScriptHash: MODS.claimScript!,
      items: [
        {
          claimUtxo: mkUtxo(
            "30",
            1,
            batchPlan.outputs[1]!.address,
            batchPlan.outputs[1]!.value,
            batchPlan.outputs[1]!.datum,
          ),
          pairedEscrowUtxo: mkUtxo(
            "30",
            2,
            batchPlan.outputs[2]!.address,
            batchPlan.outputs[2]!.value,
            batchPlan.outputs[2]!.datum,
          ),
          receiver: PLB_USER_ADDR,
          cip113Protocol: CIP113_REF,
        },
      ],
    });
    assert.equal(deliverPlan.outputs[0]!.value.lovelace, 4_000_000n);

    // 6. CollectFees (share-based ClaimFeeShares with HWM max-ratchet)
    const stWithFees: StateDatum = {
      ...st0,
      idleAssets: 1_200_000_000n,
      economicSupply: 1_000_000_000n,
      fees: {
        owedFees: 44_799_800n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: 8_889_400_000n,
        hwmNum: 1_155_200_201n,
        hwmDen: 1_000_001_000n,
      },
    };
    const feePlan = buildCollectFeesTx({
      config: {
        ...cfg,
        terms: {
          ...cfg.terms,
          underlying: { kind: "Ada" },
          underlyingCip113: null,
          shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
        },
      },
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo: mkUtxo(
        "02",
        0,
        stateAddr,
        mkValue(1_202_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
        encodeStateDatum(stWithFees),
      ),
      state: stWithFees,
      mode: "ClaimFeeShares",
      amount: 44_799_800n,
    });
    const stPostFee = decodeStateDatum(feePlan.outputs[0]!.datum!);
    assert.equal(stPostFee.economicSupply, 1_038_781_022n);
    assert.equal(stPostFee.fees!.hwmNum, 1_200_000_001n);
    assert.equal(stPostFee.fees!.hwmDen, 1_038_782_022n);

    // 7a. Solvent Closing(_, False) dust wipeout preserves owedFees!
    const stClosingDust: StateDatum = {
      ...st0,
      idleAssets: 1_000n,
      economicSupply: 100n,
      health: { kind: "Closing", closeAfter: 50_000n, insolvent: false },
      fees: { owedFees: 1_000n, feeMgmtRem: 55n, lastFeeTimestamp: 1000n, hwmNum: 1n, hwmDen: 1000n },
    };
    const wipeDustPlan = buildInsolventWipeoutRedeemTx({
      config: {
        ...cfg,
        terms: {
          ...cfg.terms,
          underlying: { kind: "Ada" },
          underlyingCip113: null,
          shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("svADA")) },
        },
      },
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo: mkUtxo("02", 0, stateAddr, mkValue(2_001_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n })),
      state: stClosingDust,
      exactShares: 100n,
      userInputs: [userIn],
      txLower: 60_000n,
    });
    const stPostDust = decodeStateDatum(wipeDustPlan.outputs[0]!.datum!);
    assert.equal(stPostDust.economicSupply, 0n);
    assert.equal(stPostDust.fees!.owedFees, 1_000n);
    assert.equal(stPostDust.fees!.feeMgmtRem, 0n);

    // 7b. CIP-113 InsolventWipeoutRedeem with companionCustodyInputs + verifyWalletEffects!
    const stInsolvent: StateDatum = {
      ...st0,
      idleAssets: 500_000n,
      economicSupply: 1_000n,
      health: { kind: "Insolvent" },
      fees: { owedFees: 50_000n, feeMgmtRem: 10n, lastFeeTimestamp: 1_000n, hwmNum: 1n, hwmDen: 1n },
    };
    const custInsolvent = mkUtxo(
      "07",
      0,
      companionCustodyAddress(H_PLB, H_VID),
      mkValue(2_000_000n, { [USDM_KEY]: 500_000n }),
    );
    const userSharesIn = mkUtxo(
      "08",
      0,
      PLB_USER_ADDR,
      mkValue(2_000_000n, { [SV_USDM_SHARE_KEY]: 500n }),
    );
    const cip113WipePlan = buildInsolventWipeoutRedeemTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo: mkUtxo(
        "02",
        0,
        stateAddr,
        mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
        encodeStateDatum(stInsolvent),
      ),
      state: stInsolvent,
      exactShares: 500n,
      receiver: PLB_USER_ADDR,
      userInputs: [userSharesIn],
      companionCustodyInputs: [custInsolvent],
    });
    const stPostCip113Wipe = decodeStateDatum(cip113WipePlan.outputs[0]!.datum!);
    assert.equal(stPostCip113Wipe.idleAssets, 250_000n);
    assert.equal(stPostCip113Wipe.economicSupply, 500n);
    assert.equal(stPostCip113Wipe.fees!.owedFees, 0n);

    const evalWipe = await adapter.buildAndEvaluate({
      ...cip113WipePlan,
      collateralInputs: [userCol],
      collateralReturn: { address: VK_USER_ADDR, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
      totalCollateral: 1_000_000n,
    });
    const wipeApproval = verifyWalletEffects(evalWipe, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawZeroScripts: [MODS.adminLogic, H_VID, H_PLG, H_ISSUE, H_XFER],
      expectedMint: { [SV_USDM_SHARE_KEY]: -500n },
      allowedSigners: [],
    });
    assert.equal(wipeApproval.userNetDeltas[USDM_KEY], 250_000n);
    assert.equal(wipeApproval.userNetDeltas[SV_USDM_SHARE_KEY], -500n);
    const signedWipe = await adapter.signTx(evalWipe);
    await verifySignedWitnessBinding(wipeApproval, signedWipe);

    // 8. CIP-113 FinalizeClose (companion custody sweep to PLB_ADMIN_ADDR + UnRegCert + verifyWalletEffects!)
    const closePlan = buildFinalizeCloseTx({
      config: cfg,
      configUtxo: mkUtxo(
        "05",
        0,
        { paymentCredential: { type: "Script", hash: MODS.configGuard }, stakeCredential: null },
        mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n }),
        encodeConfigDatum(cfg),
      ),
      stateUtxo,
      companionCustodyInputs: [custUtxo],
      sweepAddress: PLB_ADMIN_ADDR,
      adminSigners: [VKH_ADMIN],
      txLower: 200_000n,
      txUpper: 201_000n,
    });
    assert.equal(closePlan.certificates[0]?.kind, "UnregisterCredential");
    assert.equal(closePlan.outputs[0]!.value.lovelace, 6_000_000n);
    assert.equal(refNftNameOf({ kind: "Cip68Default", label: "aa" }), "000643b0aa");

    const evalClose = await adapter.buildAndEvaluate(closePlan);
    const closeApproval = verifyWalletEffects(evalClose, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawZeroScripts: [MODS.lifecycleLogic, H_VID, H_PLG],
      expectedMint: {
        [assetKey(H_VID, TOKEN_STATE_HEX)]: -1n,
        [assetKey(H_VID, TOKEN_CONFIG_HEX)]: -1n,
      },
      allowedSigners: [VKH_ADMIN],
      allowedCertificates: [
        { kind: "UnregisterCredential", credential: { type: "Script", hash: H_VID }, redeemer: null },
      ],
    });
    assert.equal(closeApproval.userNetDeltas.lovelace, 6_000_000n);
    const signedClose = await adapter.signTx(evalClose);
    await verifySignedWitnessBinding(closeApproval, signedClose);
  });

  it("Conway Pre-Signing Verifier rejects governance, donation, bad collateral, rogue certs, rogue withdrawals, and mutated txBodyHash", async () => {
    const adapter = new InMemoryMockTxAdapter({ keypairs: ALL_KEYPAIRS });
    const userCol = mkUtxo("01", 0, VK_USER_ADDR, mkValue(5_000_000n));
    const userIn = mkUtxo("02", 0, VK_USER_ADDR, mkValue(10_000_000n));
    const basePlan = {
      intent: "Sync.Deposit",
      inputs: [userIn],
      referenceInputs: [],
      outputs: [
        {
          address: VK_USER_ADDR,
          value: mkValue(9_650_000n, { [assetKey(H_VID, CIP67_FT_PREFIX_HEX + "aa")]: 100n }),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      mints: [{ policy: H_VID, tokens: { [CIP67_FT_PREFIX_HEX + "aa"]: 100n }, redeemer: null }],
      withdrawals: [{ credential: { type: "Script" as const, hash: MODS.syncLogic! }, lovelace: 0n, redeemer: null }],
      spendRedeemers: [],
      requiredSigners: [VKH_USER],
      certificates: [],
      validityRange: { validFrom: 1000n, validTo: 2000n },
      auxiliaryData: null,
      collateralInputs: [userCol],
      collateralReturn: { address: VK_USER_ADDR, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
      totalCollateral: 1_000_000n,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    };
    const ctx = {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      allowedWithdrawalScripts: [MODS.syncLogic!],
      expectedMint: { [assetKey(H_VID, CIP67_FT_PREFIX_HEX + "aa")]: 100n },
      allowedSigners: [VKH_USER],
    };

    const goodEval = await adapter.buildAndEvaluate(basePlan);
    const approval = verifyWalletEffects(goodEval, ctx);
    assert.equal(approval.userNetDeltas.lovelace, -350_000n);
    assert.equal(approval.userNetDeltas[assetKey(H_VID, CIP67_FT_PREFIX_HEX + "aa")], 100n);

    // Rejects governance votes (decoded directly from Conway CBOR!)
    const voteEval = await adapter.buildAndEvaluate({ ...basePlan, votingProcedures: [{}] });
    assert.throws(() => verifyWalletEffects(voteEval, ctx), /voting_procedures/);

    // Rejects treasury donation
    const donEval = await adapter.buildAndEvaluate({ ...basePlan, donationLovelace: 1n });
    assert.throws(() => verifyWalletEffects(donEval, ctx), /donation/);

    // Rejects attacker collateral return address
    const badColRetEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralReturn: { address: VK_ADMIN_ADDR, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
    });
    assert.throws(() => verifyWalletEffects(badColRetEval, ctx), /collateral_return/);

    // Rejects native assets in collateral input
    const badColInEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralInputs: [mkUtxo("01", 0, VK_USER_ADDR, mkValue(5_000_000n, { [assetKey(H_USDM, "01")]: 1n }))],
    });
    assert.throws(() => verifyWalletEffects(badColInEval, ctx), /pure ADA/);

    // Rejects undeclared certificate
    const rogueCertEval = await adapter.buildAndEvaluate({
      ...basePlan,
      certificates: [{ kind: "DelegatePool", credential: VK_USER_ADDR.paymentCredential, poolId: "12".repeat(28) }],
    });
    assert.throws(() => verifyWalletEffects(rogueCertEval, ctx), /certificate/);

    // Rejects unauthorized withdrawal script
    const rogueWdEval = await adapter.buildAndEvaluate({
      ...basePlan,
      withdrawals: [{ credential: { type: "Script", hash: "ee".repeat(28) }, lovelace: 0n, redeemer: null }],
    });
    assert.throws(() => verifyWalletEffects(rogueWdEval, ctx), /unauthorized withdrawal script/);

    // Rejects mutated txBodyHash on witness binding (real WebCrypto Ed25519!)
    const signed = await adapter.signTx(goodEval);
    await verifySignedWitnessBinding(approval, signed);
    await assert.rejects(
      () =>
        verifySignedWitnessBinding(approval, {
          ...signed,
          evaluated: { ...signed.evaluated, txBodyHash: "ff".repeat(32) },
        }),
      /txBodyHash mutated/,
    );
  });

  it("builds governance, metadata, registry, request, and lifecycle builders end-to-end with Conway verification", async () => {
    const adapter = new InMemoryMockTxAdapter({ keypairs: ALL_KEYPAIRS });
    const { cfg, st0, stateAddr } = makeAdaSyncConfig();
    const configAddr = {
      paymentCredential: { type: "Script" as const, hash: MODS.configGuard },
      stakeCredential: null,
    };
    const configUtxo = mkUtxo(
      "05",
      0,
      configAddr,
      mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n }),
      encodeConfigDatum(cfg),
    );
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(1_002_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );

    // 1. buildExecuteUpdateTx (via ProposeUpdate -> matured timelock ExecuteUpdate)
    const proposedTerms = {
      ...cfg.terms,
      fees: { ...cfg.terms.fees, entryBps: 75n, managementBps: 100n },
    };
    const executableAfter = 1_700_000_000_000n + cfg.governance.timelockDelayMs + 10_000n;
    const proposePlan = buildProposeUpdateTx({
      configUtxo,
      config: cfg,
      update: {
        executableAfter,
        proposedTerms,
        proposedModules: cfg.modules,
        proposedGovernance: cfg.governance,
      },
      adminSigners: [VKH_ADMIN],
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_005_000n,
    });
    const cfgPending = decodeConfigDatum(proposePlan.outputs[0]!.datum!);
    assert.ok(cfgPending.pendingUpdate !== null);
    const pendingConfigUtxo = mkUtxo(
      "06",
      0,
      configAddr,
      proposePlan.outputs[0]!.value,
      proposePlan.outputs[0]!.datum,
    );

    const execPlan = buildExecuteUpdateTx({
      configUtxo: pendingConfigUtxo,
      config: cfgPending,
      stateUtxo,
      state: { ...st0, pause: { flags: PAUSE_ENTRY, expiresAt: executableAfter } },
      txLower: executableAfter + 1_000n,
      txUpper: executableAfter + 60_000n,
    });
    // Reference-input mutual exclusion: configUtxo spent in inputs, never in referenceInputs
    assert.equal(execPlan.inputs.length, 2);
    assert.ok(!execPlan.referenceInputs.some((r) => r.transactionId === pendingConfigUtxo.ref.transactionId));
    const execCfg = decodeConfigDatum(execPlan.outputs[0]!.datum!);
    const execState = decodeStateDatum(execPlan.outputs[1]!.datum!);
    assert.equal(execCfg.configVersion, 2n);
    assert.equal(execCfg.pendingUpdate, null);
    assert.equal(execCfg.terms.fees.entryBps, 75n);
    assert.equal(execState.configVersion, 2n);
    assert.equal(execState.pause, null); // expired pause auto-cleared!
    const evalExec = await adapter.buildAndEvaluate(execPlan);
    const execApproval = verifyWalletEffects(evalExec, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.lifecycleLogic],
      expectedMint: {},
      allowedSigners: [],
    });
    await verifySignedWitnessBinding(execApproval, await adapter.signTx(evalExec));

    // 2. buildCancelUpdateTx
    const cancelUpdPlan = buildCancelUpdateTx({
      configUtxo: pendingConfigUtxo,
      config: cfgPending,
      adminSigners: [VKH_ADMIN],
    });
    const cancelledCfg = decodeConfigDatum(cancelUpdPlan.outputs[0]!.datum!);
    assert.equal(cancelledCfg.pendingUpdate, null);
    const evalCancelUpd = await adapter.buildAndEvaluate(cancelUpdPlan);
    const cancelUpdApproval = verifyWalletEffects(evalCancelUpd, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [VKH_ADMIN],
    });
    await verifySignedWitnessBinding(cancelUpdApproval, await adapter.signTx(evalCancelUpd));

    // 3. buildTopUpReserveTx
    const topUpPlan = buildTopUpReserveTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state: st0,
      addedLovelace: 3_000_000n,
    });
    const toppedState = decodeStateDatum(topUpPlan.outputs[0]!.datum!);
    assert.equal(toppedState.storageLovelace, 5_000_000n);
    assert.equal(topUpPlan.outputs[0]!.value.lovelace, 1_005_000_000n);
    const evalTopUp = await adapter.buildAndEvaluate(topUpPlan);
    const topUpApproval = verifyWalletEffects(evalTopUp, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.adminLogic],
      expectedMint: {},
      allowedSigners: [],
    });
    await verifySignedWitnessBinding(topUpApproval, await adapter.signTx(evalTopUp));

    // 4. buildSetPauseTx (set pause AND clear pause)
    const setPausePlan = buildSetPauseTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state: st0,
      newFlags: PAUSE_ENTRY | PAUSE_EXIT,
      expiresAt: 1_700_001_000_000n,
      pauseSigners: [VKH_ADMIN],
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_010_000n,
    });
    const pausedState = decodeStateDatum(setPausePlan.outputs[0]!.datum!);
    assert.deepEqual(pausedState.pause, { flags: PAUSE_ENTRY | PAUSE_EXIT, expiresAt: 1_700_001_000_000n });
    const evalPauseSet = await adapter.buildAndEvaluate(setPausePlan);
    const pauseSetApproval = verifyWalletEffects(evalPauseSet, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.adminLogic],
      expectedMint: {},
      allowedSigners: [VKH_ADMIN],
    });
    await verifySignedWitnessBinding(pauseSetApproval, await adapter.signTx(evalPauseSet));

    const clearPausePlan = buildSetPauseTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state: pausedState,
      newFlags: 0,
      expiresAt: null,
      pauseSigners: [VKH_ADMIN],
    });
    assert.equal(decodeStateDatum(clearPausePlan.outputs[0]!.datum!).pause, null);

    // 5. buildRecapitalizeTx (on Impaired vault)
    const impairedState: StateDatum = { ...st0, health: { kind: "Impaired" } };
    const donorIn = mkUtxo("09", 0, VK_USER_ADDR, mkValue(55_000_000n));
    const recapPlan = buildRecapitalizeTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo: mkUtxo("02", 0, stateAddr, stateUtxo.value, encodeStateDatum(impairedState)),
      state: impairedState,
      amount: 50_000_000n,
      donorInputs: [donorIn],
    });
    const recappedState = decodeStateDatum(recapPlan.outputs[0]!.datum!);
    assert.equal(recappedState.idleAssets, 1_050_000_000n);
    assert.equal(recapPlan.outputs[0]!.value.lovelace, 1_052_000_000n);
    const evalRecap = await adapter.buildAndEvaluate(recapPlan);
    const recapApproval = verifyWalletEffects(evalRecap, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.adminLogic],
      expectedMint: {},
      allowedSigners: [],
    });
    await verifySignedWitnessBinding(recapApproval, await adapter.signTx(evalRecap));

    // 6. buildUpdateMetadataTx (valid update + rejects immutable key mutation)
    const refName = refNftNameOf(cfg.terms.shareProfile);
    const initialMeta = {
      name: "Steer ADA Vault",
      description: "Initial description",
      ticker: "svADA",
      decimals: 6,
      logo: "ipfs://QmOldLogo",
      vaultId: H_VID,
      underlying: { kind: "Ada" as const },
      factoryPolicy: null,
    };
    const metaUtxo = mkUtxo(
      "0a",
      0,
      { paymentCredential: { type: "Script", hash: MODS.metadataGuard }, stakeCredential: null },
      mkValue(2_000_000n, { [assetKey(H_VID, refName)]: 1n }),
      encodeCip68MetadataDatum(initialMeta),
    );
    const updMetaPlan = buildUpdateMetadataTx({
      config: cfg,
      configRef: configUtxo.ref,
      metadataUtxo: metaUtxo,
      newMetadata: { ...initialMeta, name: "Steer ADA Vault v2", description: "Updated!" },
      metadataSigners: [VKH_ADMIN],
    });
    const decodedMeta = decodeCip68MetadataDatum(updMetaPlan.outputs[0]!.datum!);
    assert.equal(decodedMeta.name, "Steer ADA Vault v2");
    assert.equal(decodedMeta.decimals, 6);
    const evalUpdMeta = await adapter.buildAndEvaluate(updMetaPlan);
    const updMetaApproval = verifyWalletEffects(evalUpdMeta, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [VKH_ADMIN],
    });
    await verifySignedWitnessBinding(updMetaApproval, await adapter.signTx(evalUpdMeta));
    assert.throws(
      () =>
        buildUpdateMetadataTx({
          config: cfg,
          configRef: configUtxo.ref,
          metadataUtxo: metaUtxo,
          newMetadata: { ...initialMeta, decimals: 8 },
          metadataSigners: [VKH_ADMIN],
        }),
      /immutable CIP-68 key 'decimals'/,
    );

    // 7. buildRecoverRequestEscrowTx (standalone orphaned CIP-113 RequestEscrowDatum recovery)
    const orphanEscrow = mkUtxo(
      "0b",
      1,
      requestEscrowAddress(H_PLB, MODS.requestGuard),
      mkValue(2_000_000n, { [USDM_KEY]: 3_000_000n }),
      encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: H_VID,
          controller: { kind: "Key", vkh: VKH_USER },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: 50_000n,
        },
      }),
    );
    const recEscPlan = buildRecoverRequestEscrowTx({
      requestGuardHash: MODS.requestGuard,
      items: [{ escrowUtxo: orphanEscrow, refundAddress: PLB_USER_ADDR, cip113Protocol: CIP113_REF }],
      mode: "Cancel",
      controllerSigners: [VKH_USER],
    });
    assert.deepEqual(decodeOutputReference(recEscPlan.outputs[0]!.datum!), orphanEscrow.ref);
    assert.equal(recEscPlan.spendRedeemers.length, 1); // plBaseSpendRedeemer attached!
    const evalRecEsc = await adapter.buildAndEvaluate(recEscPlan);
    const recEscApproval = verifyWalletEffects(evalRecEsc, {
      userCredentials: [VK_USER_ADDR.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      allowedWithdrawZeroScripts: [MODS.requestGuard, H_PLG],
      expectedMint: {},
      allowedSigners: [VKH_USER],
    });
    assert.equal(recEscApproval.userNetDeltas[USDM_KEY], 3_000_000n);
    await verifySignedWitnessBinding(recEscApproval, await adapter.signTx(evalRecEsc));

    // 8. buildInitRegistryTx
    const facSeedUtxo = mkUtxo("0c", 0, VK_ADMIN_ADDR, mkValue(5_000_000n));
    const initRegPlan = buildInitRegistryTx({
      factoryPolicy: H_FAC,
      factorySeedUtxo: facSeedUtxo,
      registryGuardHash: H_REG_GUARD,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      deployer: { kind: "Key", vkh: VKH_SETTLER },
      approvedTemplates: [{ templateVersion: 1n, modules: MODS, active: true }],
      metadataUri: "ipfs://QmSteerRegistryV1",
    });
    const decodedReg = decodeRegistryDatum(initRegPlan.outputs[0]!.datum!);
    assert.equal(decodedReg.factoryPolicy, H_FAC);
    assert.equal(decodedReg.approvedTemplates.length, 1);
    const evalInitReg = await adapter.buildAndEvaluate(initRegPlan);
    const initRegApproval = verifyWalletEffects(evalInitReg, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [],
      expectedMint: { [assetKey(H_FAC, TOKEN_REGISTRY_HEX)]: 1n },
      allowedSigners: [],
    });
    await verifySignedWitnessBinding(initRegApproval, await adapter.signTx(evalInitReg));

    // 9. buildUpdateRegistryTx (UpdateTemplates, RotateAdmin, RotateDeployer)
    const regUtxo = mkUtxo(
      "0d",
      0,
      initRegPlan.outputs[0]!.address,
      initRegPlan.outputs[0]!.value,
      encodeRegistryDatum(decodedReg),
    );
    const updTplPlan = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: decodedReg,
      action: {
        kind: "UpdateTemplates",
        approvedTemplates: [
          { templateVersion: 1n, modules: MODS, active: true },
          { templateVersion: 2n, modules: MODS, active: true },
        ],
        metadataUri: "ipfs://QmSteerRegistryV2",
      },
      adminSigners: [VKH_ADMIN],
    });
    const regV2: RegistryDatum = decodeRegistryDatum(updTplPlan.outputs[0]!.datum!);
    assert.equal(regV2.approvedTemplates.length, 2);
    assert.equal(regV2.metadataUri, "ipfs://QmSteerRegistryV2");
    const evalUpdTpl = await adapter.buildAndEvaluate(updTplPlan);
    const updTplApproval = verifyWalletEffects(evalUpdTpl, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [VKH_ADMIN],
    });
    await verifySignedWitnessBinding(updTplApproval, await adapter.signTx(evalUpdTpl));

    const rotAdminPlan = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: decodedReg,
      action: { kind: "RotateAdmin", newAdmin: { kind: "WithdrawScript", scriptHash: H_ROLE_SCRIPT } },
      adminSigners: [VKH_ADMIN],
    });
    assert.deepEqual(decodeRegistryDatum(rotAdminPlan.outputs[0]!.datum!).admin, {
      kind: "WithdrawScript",
      scriptHash: H_ROLE_SCRIPT,
    });

    const rotDeployerPlan = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: decodedReg,
      action: { kind: "RotateDeployer", newDeployer: null },
      adminSigners: [VKH_ADMIN],
    });
    assert.equal(decodeRegistryDatum(rotDeployerPlan.outputs[0]!.datum!).deployer, null);
  });

  it("supports all 3 RoleAuthWitness kinds (Key, WithdrawScript, CapabilityNft appending return output at END)", async () => {
    const adapter = new InMemoryMockTxAdapter({ keypairs: ALL_KEYPAIRS });
    const { cfg, st0, stateAddr } = makeAdaSyncConfig();
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(1_002_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );
    const configRef = { transactionId: "05".repeat(32), outputIndex: 0 };

    // 1. Key witness
    const keyAuth: RoleAuthWitness = { kind: "Key", vkh: VKH_ADMIN };
    const keyPlan = buildCollectFeesTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: st0,
      mode: "ClaimUnderlying",
      amount: 5_000_000n,
      auth: keyAuth,
    });
    assert.deepEqual(keyPlan.requiredSigners, [VKH_ADMIN]);
    assert.equal(keyPlan.outputs.length, 2); // 0=State, 1=FeeOutput

    // 2. WithdrawScript witness (with redeemer, refScript, extraSigners)
    const roleRefScript = { transactionId: "77".repeat(32), outputIndex: 0 };
    const wsAuth: RoleAuthWitness = {
      kind: "WithdrawScript",
      scriptHash: H_ROLE_SCRIPT,
      redeemer: pdConstr(0, [pdInt(42)]),
      refScript: roleRefScript,
      extraSigners: [VKH_ADMIN],
    };
    const wsPlan = buildCollectFeesTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: st0,
      mode: "ClaimUnderlying",
      amount: 5_000_000n,
      auth: wsAuth,
    });
    assert.ok(wsPlan.withdrawals.some((w) => w.credential.hash === H_ROLE_SCRIPT));
    assert.ok(wsPlan.referenceInputs.some((r) => r.transactionId === roleRefScript.transactionId));
    assert.deepEqual(wsPlan.requiredSigners, [VKH_ADMIN]);
    const evalWs = await adapter.buildAndEvaluate(wsPlan);
    const wsApproval = verifyWalletEffects(evalWs, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.adminLogic],
      allowedRoleAuthWithdrawScripts: [H_ROLE_SCRIPT],
      expectedMint: {},
      allowedSigners: [VKH_ADMIN],
    });
    await verifySignedWitnessBinding(wsApproval, await adapter.signTx(evalWs));

    // 3. CapabilityNft witness — return output MUST be appended at the END (index 2) so stateOutput=0 & feeOutput=1 do NOT shift!
    const capNftKey = assetKey(H_CAP_NFT_POL, H_CAP_NFT_NAME);
    const capNftUtxo = mkUtxo("88", 0, VK_ADMIN_ADDR, mkValue(2_000_000n, { [capNftKey]: 1n }));
    const capAuth: RoleAuthWitness = {
      kind: "CapabilityNft",
      nftUtxo: capNftUtxo,
      returnAddress: VK_ADMIN_ADDR,
    };
    const capPlan = buildCollectFeesTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: st0,
      mode: "ClaimUnderlying",
      amount: 5_000_000n,
      auth: capAuth,
    });
    assert.equal(capPlan.outputs.length, 3);
    // Index 0 is STILL StateDatum, Index 1 is STILL fee output, Index 2 is the appended CapabilityNft return!
    assert.equal(decodeStateDatum(capPlan.outputs[0]!.datum!).idleAssets, 995_000_000n);
    assert.equal(capPlan.outputs[1]!.address.paymentCredential.hash, VKH_FEE);
    assert.equal(capPlan.outputs[1]!.value.lovelace, 5_000_000n);
    assert.equal(capPlan.outputs[2]!.address.paymentCredential.hash, VKH_ADMIN);
    assert.equal(capPlan.outputs[2]!.value.assets[capNftKey], 1n);

    const evalCap = await adapter.buildAndEvaluate(capPlan);
    const capApproval = verifyWalletEffects(evalCap, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.adminLogic],
      expectedMint: {},
      allowedSigners: [],
    });
    assert.equal(capApproval.userNetDeltas[capNftKey], undefined); // NFT returned cleanly!
    await verifySignedWitnessBinding(capApproval, await adapter.signTx(evalCap));
  });

  it("wires ManagedVault ValuationTxInput on buildSyncTx and buildSetHealthTx(Healthy)", async () => {
    const adapter = new InMemoryMockTxAdapter({ keypairs: ALL_KEYPAIRS });
    const managedMods = { ...MODS, managedLogic: H_MANAGED };
    const preset = cvsPresets.managedVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "mvADA",
      modules: managedMods,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      manager: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: VK_FEE_ADDR,
      valuationValidator: H_VAL,
      allowedAdapters: [H_ADAPTER],
      maxValuationAgeMs: 120_000n,
      maxNavDeviationBps: 500n,
      managementBps: 0n,
      performanceBps: 0n,
    });
    const cfg: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      factoryPolicy: null,
      seed: { transactionId: "01".repeat(32), outputIndex: 0 },
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    const stateAddr = expectedStateAddress(cfg);
    // idle = 400_000n, external gross = 800_000n, liabilities = 200_000n -> net external = 600_000n -> eTotal = 1_000_000n
    const stManaged: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      configVersion: 1n,
      sequence: 5n,
      idleAssets: 400_000n,
      economicSupply: 1_000_000_000n,
      storageLovelace: 2_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: {
        owedFees: 100_000n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: 1_700_000_000_000n,
        hwmNum: 1n,
        hwmDen: 1n,
      },
      managed: {
        strategyNonce: 3n,
        deployedValue: 800_000n,
        liabilities: 200_000n,
        navAnchorNum: 900_001n,
        navAnchorDen: 1_000_001_000n,
        positionSlots: [],
      },
      epoch: null,
    };
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(2_400_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(stManaged),
    );
    const txLower = 1_700_000_010_000n;
    const txUpper = 1_700_000_020_000n;
    const valRefScript = { transactionId: "66".repeat(32), outputIndex: 0 };
    const oracleRef = { transactionId: "67".repeat(32), outputIndex: 1 };
    const envelope: ValuationEnvelope = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [
        {
          kind: "PortfolioNAV",
          vaultId: H_VID,
          denomAsset: { kind: "Ada" },
          basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
          grossAssets: 800_000n,
          totalLiabilities: 200_000n,
          netEquity: 600_000n,
          validity: { validFrom: txLower - 5_000n, validTo: txUpper + 5_000n },
        },
      ],
      evidence: pdConstr(0, []),
    };
    const valuation = { envelope, refScript: valRefScript, oracleRefs: [oracleRef] };

    // 1. ManagedVault buildSyncTx uses ValuationTxInput & attaches valuationValidator withdrawal
    const userIn = mkUtxo("04", 0, VK_USER_ADDR, mkValue(10_000_000n));
    const syncPlan = buildSyncTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo,
      state: stManaged,
      op: { kind: "Deposit", grossAssets: 900_000n, minShares: 1n },
      receiver: VK_USER_ADDR,
      userInputs: [userIn],
      valuation,
      txLower,
      txUpper,
    });
    const valWdSync = syncPlan.withdrawals.find((w) => w.credential.hash === H_VAL);
    assert.ok(valWdSync && valWdSync.redeemer !== null);
    assert.deepEqual(decodeValuationEnvelope(valWdSync.redeemer), envelope);
    assert.ok(syncPlan.referenceInputs.some((r) => r.transactionId === valRefScript.transactionId));
    assert.ok(syncPlan.referenceInputs.some((r) => r.transactionId === oracleRef.transactionId));
    // Verify share calculation used ePre = eTotal (1_000_000) - owed0 (100_000) = 900_000 (not idle 400_000)!
    // shares = floor(900_000 * (1_000_000_000 + 1_000) / (900_000 + 1)) = 999_999_888n
    const stAfterSync = decodeStateDatum(syncPlan.outputs[0]!.datum!);
    assert.equal(stAfterSync.economicSupply - stManaged.economicSupply, 999_999_888n);

    // 2. ManagedVault buildSetHealthTx(Healthy) from Impaired updates state.managed verbatim
    const impairedManaged: StateDatum = {
      ...stManaged,
      health: { kind: "Impaired" },
      managed: {
        ...stManaged.managed!,
        deployedValue: 500_000n,
        liabilities: 50_000n,
        navAnchorNum: 1n,
        navAnchorDen: 1n,
      },
    };
    const healPlan = buildSetHealthTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo: mkUtxo("02", 0, stateAddr, stateUtxo.value, encodeStateDatum(impairedManaged)),
      state: impairedManaged,
      newHealth: { kind: "Healthy" },
      signers: [VKH_ADMIN],
      valuation,
      txLower,
      txUpper,
    });
    const valWdHeal = healPlan.withdrawals.find((w) => w.credential.hash === H_VAL);
    assert.ok(valWdHeal && valWdHeal.redeemer !== null);
    assert.deepEqual(decodeValuationEnvelope(valWdHeal.redeemer), envelope);

    const healedState = decodeStateDatum(healPlan.outputs[0]!.datum!);
    assert.equal(healedState.health.kind, "Healthy");
    // eTotal = 1_000_000, idle = 400_000, liabilities = 200_000 -> deployedValue = 1_000_000 - 400_000 + 200_000 = 800_000
    assert.equal(healedState.managed!.deployedValue, 800_000n);
    assert.equal(healedState.managed!.liabilities, 200_000n);
    // eHold = eTotal (1_000_000) - owed0 (100_000) = 900_000 -> navAnchorNum = 900_000 + virtualAssets(1) = 900_001
    assert.equal(healedState.managed!.navAnchorNum, 900_001n);
    // navAnchorDen = economicSupply(1_000_000_000) + virtualShares(1_000) = 1_000_001_000
    assert.equal(healedState.managed!.navAnchorDen, 1_000_001_000n);

    const evalHeal = await adapter.buildAndEvaluate(healPlan);
    const healApproval = verifyWalletEffects(evalHeal, {
      userCredentials: [VK_ADMIN_ADDR.paymentCredential],
      allowedWithdrawZeroScripts: [MODS.adminLogic, H_VAL],
      expectedMint: {},
      allowedSigners: [VKH_ADMIN],
    });
    await verifySignedWitnessBinding(healApproval, await adapter.signTx(evalHeal));
  });

  it("auto-clears expired pause via evalPause in buildCollectFeesTx, buildInsolventWipeoutRedeemTx, and buildSetHealthTx", () => {
    const { cfg, st0, stateAddr } = makeAdaSyncConfig();
    const configRef = { transactionId: "05".repeat(32), outputIndex: 0 };
    const expiredPause = { flags: PAUSE_ENTRY, expiresAt: 50_000n };
    const stateWithPause: StateDatum = { ...st0, pause: expiredPause };
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(1_002_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(stateWithPause),
    );

    // 1. buildCollectFeesTx: clears when txLower >= expiresAt, preserves when txLower < expiresAt
    const feeCleared = buildCollectFeesTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: stateWithPause,
      mode: "ClaimUnderlying",
      amount: 2_000_000n,
      txLower: 60_000n,
    });
    assert.equal(decodeStateDatum(feeCleared.outputs[0]!.datum!).pause, null);

    const feePreserved = buildCollectFeesTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: stateWithPause,
      mode: "ClaimUnderlying",
      amount: 2_000_000n,
      txLower: 40_000n,
    });
    assert.deepEqual(decodeStateDatum(feePreserved.outputs[0]!.datum!).pause, expiredPause);

    // 2. buildInsolventWipeoutRedeemTx: clears expired pause
    const insolventPaused: StateDatum = {
      ...stateWithPause,
      health: { kind: "Insolvent" },
      idleAssets: 10_000_000n,
      economicSupply: 1_000n,
    };
    const wipeCleared = buildInsolventWipeoutRedeemTx({
      config: cfg,
      configRef,
      stateUtxo: mkUtxo("02", 0, stateAddr, mkValue(12_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n })),
      state: insolventPaused,
      exactShares: 500n,
      receiver: VK_USER_ADDR,
      userInputs: [mkUtxo("04", 0, VK_USER_ADDR, mkValue(3_000_000n))],
      txLower: 60_000n,
    });
    assert.equal(decodeStateDatum(wipeCleared.outputs[0]!.datum!).pause, null);

    // 3. buildSetHealthTx: clears expired pause (and preserves unexpired pause)
    const healthCleared = buildSetHealthTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: stateWithPause,
      newHealth: { kind: "Impaired" },
      signers: [VKH_ADMIN],
      txLower: 60_000n,
    });
    assert.equal(decodeStateDatum(healthCleared.outputs[0]!.datum!).pause, null);

    const healthPreserved = buildSetHealthTx({
      config: cfg,
      configRef,
      stateUtxo,
      state: stateWithPause,
      newHealth: { kind: "Impaired" },
      signers: [VKH_ADMIN],
      txLower: 40_000n,
    });
    assert.deepEqual(decodeStateDatum(healthPreserved.outputs[0]!.datum!).pause, expiredPause);
  });

  it("snaps unaligned millisecond timestamps via slotConfig (ceil validFrom, floor validTo, 0ms drift)", () => {
    const { cfg, st0, stateAddr } = makeAdaSyncConfig();
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(1_002_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );
    const userIn = mkUtxo("04", 0, VK_USER_ADDR, mkValue(10_000_000n));
    const slotCfg = CARDANO_SLOT_CONFIGS.preprod;

    const plan = buildSyncTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo,
      state: st0,
      op: { kind: "Deposit", grossAssets: 5_000_000n, minShares: 1n },
      receiver: VK_USER_ADDR,
      userInputs: [userIn],
      txLower: 1_700_000_001_357n,
      txUpper: 1_700_000_600_888n,
      slotConfig: slotCfg,
    });

    assert.equal(plan.validityRange.validFrom, 1_700_000_002_000n);
    assert.equal(plan.validityRange.validTo, 1_700_000_600_000n);
    // Exact 0ms drift round-trip through slot conversion!
    assert.equal(
      slotToPosixMs(posixMsToSlot(plan.validityRange.validFrom!, slotCfg, true), slotCfg),
      1_700_000_002_000n,
    );
    assert.equal(
      slotToPosixMs(posixMsToSlot(plan.validityRange.validTo!, slotCfg, false), slotCfg),
      1_700_000_600_000n,
    );
    // Off-chain fee accrual timestamp matches snapped slot start with 0ms drift!
    const nextState = decodeStateDatum(plan.outputs[0]!.datum!);
    assert.equal(nextState.fees!.lastFeeTimestamp, 1_700_000_002_000n);
  });

  it("validatePresetConfig rejects invalid combinations (Ada+CIP113, epoch without settlers, empty shareLabel, duplicate policies)", () => {
    const validBase = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic: H_ISSUE,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
    });

    // 1. Ada + underlyingCip113 != null
    assert.throws(
      () =>
        validatePresetConfig({
          ...validBase,
          terms: { ...validBase.terms, underlying: { kind: "Ada" }, underlyingCip113: CIP113_REF },
        }),
      /underlying == Ada cannot have underlyingCip113/,
    );

    // 2. enableProRataEpoch without allowlistedSettlers (both preset & validatePresetConfig)
    assert.throws(
      () =>
        cvsPresets.asyncVault({
          networkDomain: H_DOMAIN,
          underlying: { kind: "Ada" },
          shareLabel: "svADA",
          modules: { ...MODS, epochLogic: H_EPOCH },
          admin: { kind: "Key", vkh: VKH_ADMIN },
          feeRecipient: VK_FEE_ADDR,
          enableProRataEpoch: true,
        }),
      /allowlistedSettlers/,
    );
    const asyncBase = cvsPresets.asyncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: VK_FEE_ADDR,
    });
    assert.throws(
      () =>
        validatePresetConfig({
          ...asyncBase,
          terms: { ...asyncBase.terms, epochDrainTimeoutMs: 3_600_000n },
          modules: { ...asyncBase.modules, epochLogic: H_EPOCH },
        }),
      /AllowlistedSettlers/,
    );

    // 3. Empty shareLabel
    assert.throws(
      () =>
        cvsPresets.syncVault({
          networkDomain: H_DOMAIN,
          underlying: { kind: "Ada" },
          shareLabel: "",
          modules: MODS,
          admin: { kind: "Key", vkh: VKH_ADMIN },
          feeRecipient: VK_FEE_ADDR,
        }),
      /shareProfile\.label/,
    );

    // 4. Duplicate policy separations
    assert.throws(
      () =>
        validatePresetConfig({
          ...validBase,
          terms: {
            ...validBase.terms,
            underlying: { kind: "NativeAsset", policy: H_SHARE_POL, name: USDM_NAME_HEX },
          },
        }),
      /Policy collision: underlying\.policy must differ from sharePolicy/,
    );
    assert.throws(
      () =>
        validatePresetConfig({
          ...validBase,
          vaultId: H_SHARE_POL,
        }),
      /Policy collision: sharePolicy must differ from vaultId/,
    );
    assert.throws(
      () =>
        validatePresetConfig({
          ...validBase,
          vaultId: H_FAC,
          factoryPolicy: H_FAC,
        }),
      /Policy collision: factoryPolicy must differ from vaultId/,
    );
    assert.throws(
      () =>
        validatePresetConfig({
          ...validBase,
          factoryPolicy: H_USDM,
        }),
      /Policy collision: underlying\.policy must differ from factoryPolicy/,
    );
  });

  it("prevents cross-asset proofs, transferValidator, and reference leaks on shared-plBase CIP-113 Deposit and Wipeout(0)", () => {
    const H_U_XFER = "e1".repeat(28);
    const H_S_XFER = "e2".repeat(28);
    const REF_U_REG = { transactionId: "a1".repeat(32), outputIndex: 0 };
    const REF_U_TV = { transactionId: "a2".repeat(32), outputIndex: 0 };
    const REF_S_REG = { transactionId: "b1".repeat(32), outputIndex: 0 };
    const REF_S_TV = { transactionId: "b2".repeat(32), outputIndex: 0 };
    const REF_PLB = { transactionId: "c0".repeat(32), outputIndex: 0 };
    const REF_PLG = { transactionId: "c1".repeat(32), outputIndex: 0 };
    const REF_PP = { transactionId: "c2".repeat(32), outputIndex: 0 };

    const preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF, // SAME global plBase as underlying!
        issuanceLogic: H_ISSUE,
        transferValidator: H_S_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
    });
    const cfg: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      factoryPolicy: null,
      seed: { transactionId: "01".repeat(32), outputIndex: 0 },
      configVersion: 1n,
      terms: preset.terms,
      modules: preset.modules,
      governance: preset.governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    const stateAddr = expectedStateAddress(cfg);
    const st0: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      configVersion: 1n,
      sequence: 0n,
      idleAssets: 0n,
      economicSupply: 0n,
      storageLovelace: 2_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: null,
      managed: null,
      epoch: null,
    };
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );
    const custUtxo = mkUtxo("03", 0, companionCustodyAddress(H_PLB, H_VID), mkValue(2_000_000n));
    const userUsdmIn = mkUtxo("04", 0, PLB_USER_ADDR, mkValue(5_000_000n, { [USDM_KEY]: 1_000_000n }));

    const bothCtx = {
      underlying: {
        transferValidator: H_U_XFER,
        tokenProofs: [{ kind: "TokenExists" as const, nodeIdx: 1 }],
        plBaseRef: REF_PLB,
        plGlobalRef: REF_PLG,
        protocolParamsRef: REF_PP,
        registryNodeRef: REF_U_REG,
        transferValidatorRef: REF_U_TV,
      },
      share: {
        transferValidator: H_S_XFER,
        tokenProofs: [{ kind: "TokenExists" as const, nodeIdx: 9 }],
        plGlobalRedeemer: pdConstr(0, [pdInt(999)]), // Must NOT leak on Deposit!
        plBaseRef: REF_PLB,
        plGlobalRef: REF_PLG,
        protocolParamsRef: REF_PP,
        registryNodeRef: REF_S_REG,
        transferValidatorRef: REF_S_TV,
      },
    };

    // 1. Deposit spends ONLY USDM PLB inputs (shares are minted, never spent)
    const depPlan = buildSyncTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo,
      state: st0,
      op: { kind: "Deposit", grossAssets: 1_000_000n, minShares: 1n },
      receiver: PLB_USER_ADDR,
      userInputs: [userUsdmIn],
      companionCustodyInputs: [custUtxo],
      cip113: bothCtx,
    });
    assert.ok(depPlan.withdrawals.some((w) => w.credential.hash === H_U_XFER));
    assert.ok(!depPlan.withdrawals.some((w) => w.credential.hash === H_S_XFER));
    const depPlg = depPlan.withdrawals.find((w) => w.credential.hash === H_PLG);
    assert.ok(depPlg && depPlg.redeemer !== null);
    // Exact underlying proof only — share proof (nodeIdx 9) and share custom plGlobalRedeemer did NOT leak!
    assert.equal(
      encodePlutusDataHex(depPlg.redeemer),
      encodePlutusDataHex(plGlobalTransferRedeemer([{ kind: "TokenExists", nodeIdx: 1 }])),
    );
    assert.ok(depPlan.referenceInputs.some((r) => r.transactionId === REF_U_REG.transactionId));
    assert.ok(depPlan.referenceInputs.some((r) => r.transactionId === REF_U_TV.transactionId));
    assert.ok(!depPlan.referenceInputs.some((r) => r.transactionId === REF_S_TV.transactionId));

    // 2. Wipeout(0) spends ONLY share PLB inputs (assetsOut === 0n, NO underlying spent!)
    const stInsolvZero: StateDatum = {
      ...st0,
      idleAssets: 0n,
      economicSupply: 1_000n,
      health: { kind: "Insolvent" },
    };
    const userSharesIn = mkUtxo(
      "08",
      0,
      PLB_USER_ADDR,
      mkValue(2_000_000n, { [SV_USDM_SHARE_KEY]: 1_000n }),
    );
    const wipeZeroPlan = buildInsolventWipeoutRedeemTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      stateUtxo: mkUtxo(
        "02",
        0,
        stateAddr,
        mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
        encodeStateDatum(stInsolvZero),
      ),
      state: stInsolvZero,
      exactShares: 1_000n,
      userInputs: [userSharesIn],
      cip113: {
        underlying: {
          ...bothCtx.underlying,
          plGlobalRedeemer: pdConstr(0, [pdInt(777)]), // Must NOT leak on Wipeout(0)!
        },
        share: {
          transferValidator: H_S_XFER,
          tokenProofs: [{ kind: "TokenExists" as const, nodeIdx: 9 }],
          plBaseRef: REF_PLB,
          plGlobalRef: REF_PLG,
          protocolParamsRef: REF_PP,
          registryNodeRef: REF_S_REG,
          transferValidatorRef: REF_S_TV,
        },
      },
    });
    assert.ok(wipeZeroPlan.withdrawals.some((w) => w.credential.hash === H_S_XFER));
    assert.ok(!wipeZeroPlan.withdrawals.some((w) => w.credential.hash === H_U_XFER));
    assert.ok(!wipeZeroPlan.withdrawals.some((w) => w.credential.hash === H_VID));
    const wipePlg = wipeZeroPlan.withdrawals.find((w) => w.credential.hash === H_PLG);
    assert.ok(wipePlg && wipePlg.redeemer !== null);
    assert.equal(
      encodePlutusDataHex(wipePlg.redeemer),
      encodePlutusDataHex(plGlobalTransferRedeemer([{ kind: "TokenExists", nodeIdx: 9 }])),
    );
    assert.ok(!wipeZeroPlan.referenceInputs.some((r) => r.transactionId === REF_U_REG.transactionId));
    assert.ok(!wipeZeroPlan.referenceInputs.some((r) => r.transactionId === REF_U_TV.transactionId));
    assert.ok(wipeZeroPlan.referenceInputs.some((r) => r.transactionId === REF_S_REG.transactionId));
    assert.ok(wipeZeroPlan.referenceInputs.some((r) => r.transactionId === REF_S_TV.transactionId));
  });

  it("fails closed when cip113Protocol is missing on escrow spends and forwards cip113Asset and cip113 context cleanly", () => {
    const H_TV = "e3".repeat(28);
    const REF_TV = { transactionId: "f1".repeat(32), outputIndex: 0 };
    const reqUtxo = mkUtxo(
      "10",
      0,
      { paymentCredential: { type: "Script", hash: MODS.requestGuard }, stakeCredential: null },
      mkValue(3_000_000n),
    );
    const reqEscUtxo = mkUtxo(
      "10",
      1,
      requestEscrowAddress(H_PLB, MODS.requestGuard),
      mkValue(2_000_000n, { [USDM_KEY]: 5_000_000n }),
    );
    const claimUtxo = mkUtxo(
      "30",
      1,
      { paymentCredential: { type: "Script", hash: MODS.claimScript! }, stakeCredential: null },
      mkValue(2_000_000n),
    );
    const claimEscUtxo = mkUtxo(
      "30",
      2,
      claimEscrowAddress(H_PLB, MODS.claimScript!),
      mkValue(2_000_000n, { [SV_USDM_SHARE_KEY]: 500n }),
    );

    // 1. RecoverRequest fails closed when pairedEscrowUtxo lacks cip113Protocol
    assert.throws(
      () =>
        buildRecoverRequestTx({
          requestGuardHash: MODS.requestGuard,
          requestUtxo: reqUtxo,
          pairedEscrowUtxo: reqEscUtxo,
          refundAddress: PLB_USER_ADDR,
          mode: "Cancel",
          controllerSigner: VKH_USER,
        }),
      /requires cip113Protocol/,
    );
    // Also fails closed if cip113Protocol.programmableLogicBase does NOT match pairedEscrowUtxo!
    assert.throws(
      () =>
        buildRecoverRequestTx({
          requestGuardHash: MODS.requestGuard,
          requestUtxo: reqUtxo,
          pairedEscrowUtxo: reqEscUtxo,
          refundAddress: PLB_USER_ADDR,
          mode: "Cancel",
          controllerSigner: VKH_USER,
          cip113Protocol: { ...CIP113_REF, programmableLogicBase: "99".repeat(28) },
        }),
      /Missing Cip113ProtocolRef/,
    );

    // 2. RecoverRequestEscrow fails closed when cip113Protocol is missing
    assert.throws(
      () =>
        buildRecoverRequestEscrowTx({
          requestGuardHash: MODS.requestGuard,
          items: [{ escrowUtxo: reqEscUtxo, refundAddress: PLB_USER_ADDR }],
          controllerSigners: [VKH_USER],
        }),
      /Missing Cip113ProtocolRef/,
    );

    // RecoverRequestEscrow forwards cip113Asset AND cip113.underlying cleanly when cip113Protocol supplied
    const recAssetPlan = buildRecoverRequestEscrowTx({
      requestGuardHash: MODS.requestGuard,
      items: [{ escrowUtxo: reqEscUtxo, refundAddress: PLB_USER_ADDR }],
      controllerSigners: [VKH_USER],
      cip113Protocol: CIP113_REF,
      cip113Asset: {
        transferValidator: H_TV,
        tokenProofs: [{ kind: "TokenExists", nodeIdx: 4 }],
        transferValidatorRef: REF_TV,
      },
    });
    assert.ok(recAssetPlan.withdrawals.some((w) => w.credential.hash === H_TV));
    assert.ok(recAssetPlan.referenceInputs.some((r) => r.transactionId === REF_TV.transactionId));
    const recPlg = recAssetPlan.withdrawals.find((w) => w.credential.hash === H_PLG);
    assert.equal(
      encodePlutusDataHex(recPlg!.redeemer!),
      encodePlutusDataHex(plGlobalTransferRedeemer([{ kind: "TokenExists", nodeIdx: 4 }])),
    );

    const recTxCtxPlan = buildRecoverRequestEscrowTx({
      requestGuardHash: MODS.requestGuard,
      items: [{ escrowUtxo: reqEscUtxo, refundAddress: PLB_USER_ADDR }],
      controllerSigners: [VKH_USER],
      cip113Protocol: CIP113_REF,
      cip113: {
        underlying: {
          transferValidator: H_TV,
          tokenProofs: [{ kind: "TokenExists", nodeIdx: 7 }],
          transferValidatorRef: REF_TV,
        },
      },
    });
    assert.ok(recTxCtxPlan.withdrawals.some((w) => w.credential.hash === H_TV));
    assert.equal(
      encodePlutusDataHex(recTxCtxPlan.withdrawals.find((w) => w.credential.hash === H_PLG)!.redeemer!),
      encodePlutusDataHex(plGlobalTransferRedeemer([{ kind: "TokenExists", nodeIdx: 7 }])),
    );

    // 3. DeliverClaims fails closed when pairedEscrowUtxo lacks cip113Protocol & forwards cip113 context cleanly
    assert.throws(
      () =>
        buildDeliverClaimsTx({
          claimScriptHash: MODS.claimScript!,
          items: [{ claimUtxo, pairedEscrowUtxo: claimEscUtxo, receiver: PLB_USER_ADDR }],
        }),
      /requires cip113Protocol/,
    );
    const delivParams: DeliverClaimsParams = {
      claimScriptHash: MODS.claimScript!,
      items: [{ claimUtxo, pairedEscrowUtxo: claimEscUtxo, receiver: PLB_USER_ADDR }],
      cip113Protocol: CIP113_REF,
      cip113: {
        share: {
          transferValidator: H_TV,
          tokenProofs: [{ kind: "TokenExists", nodeIdx: 5 }],
          transferValidatorRef: REF_TV,
        },
      },
    };
    const delivPlan = buildDeliverClaimsTx(delivParams);
    assert.ok(delivPlan.withdrawals.some((w) => w.credential.hash === H_TV));
    assert.ok(delivPlan.referenceInputs.some((r) => r.transactionId === REF_TV.transactionId));
    assert.equal(
      encodePlutusDataHex(delivPlan.withdrawals.find((w) => w.credential.hash === H_PLG)!.redeemer!),
      encodePlutusDataHex(plGlobalTransferRedeemer([{ kind: "TokenExists", nodeIdx: 5 }])),
    );
  });

  it("rejects duplicate escrowUtxo, deduplicates identical CapabilityNft, and rejects colliding or mismatched CapabilityNft", () => {
    const reqEscUtxo = mkUtxo(
      "10",
      1,
      requestEscrowAddress(H_PLB, MODS.requestGuard),
      mkValue(2_000_000n, { [USDM_KEY]: 5_000_000n }),
    );
    // 1. Duplicate escrowUtxo in RecoverRequestEscrow
    assert.throws(
      () =>
        buildRecoverRequestEscrowTx({
          requestGuardHash: MODS.requestGuard,
          items: [
            { escrowUtxo: reqEscUtxo, refundAddress: PLB_USER_ADDR, cip113Protocol: CIP113_REF },
            { escrowUtxo: reqEscUtxo, refundAddress: PLB_USER_ADDR, cip113Protocol: CIP113_REF },
          ],
          controllerSigners: [VKH_USER],
        }),
      /Duplicate escrowUtxo/,
    );

    const capNftKey = assetKey(H_CAP_NFT_POL, H_CAP_NFT_NAME);
    const vkNftUtxo = mkUtxo("88", 0, VK_ADMIN_ADDR, mkValue(2_000_000n, { [capNftKey]: 1n }));
    const scriptNftUtxo = mkUtxo(
      "89",
      0,
      { paymentCredential: { type: "Script", hash: H_ROLE_SCRIPT }, stakeCredential: null },
      mkValue(2_000_000n, { [capNftKey]: 1n }),
    );
    const plbNftUtxo = mkUtxo("8a", 0, PLB_ADMIN_ADDR, mkValue(2_000_000n, { [capNftKey]: 1n }));

    // 2. Identical CapabilityNft repeated -> single input + single return output (no duplicate!)
    const target1 = {
      inputs: [] as Utxo[],
      outputs: [] as any[],
      withdrawals: [] as any[],
      spendRedeemers: [] as any[],
      requiredSigners: [] as string[],
      refInputs: [] as any[],
    };
    const capW: RoleAuthWitness = { kind: "CapabilityNft", nftUtxo: vkNftUtxo, returnAddress: VK_ADMIN_ADDR };
    applyRoleAuthWitness(target1, [capW, capW]);
    assert.equal(target1.inputs.length, 1);
    assert.equal(target1.outputs.length, 1);

    // 3. Conflicting duplicate CapabilityNft witness (different returnAddress) -> throws!
    const targetConflict = {
      inputs: [] as Utxo[],
      outputs: [] as any[],
      withdrawals: [] as any[],
      spendRedeemers: [] as any[],
      requiredSigners: [] as string[],
      refInputs: [] as any[],
    };
    assert.throws(
      () =>
        applyRoleAuthWitness(targetConflict, [
          { kind: "CapabilityNft", nftUtxo: vkNftUtxo, returnAddress: VK_ADMIN_ADDR },
          { kind: "CapabilityNft", nftUtxo: vkNftUtxo, returnAddress: VK_USER_ADDR },
        ]),
      /Conflicting duplicate CapabilityNft/,
    );

    // 4. CapabilityNft colliding with existing non-auth input -> throws!
    const targetCollision = {
      inputs: [vkNftUtxo],
      outputs: [] as any[],
      withdrawals: [] as any[],
      spendRedeemers: [] as any[],
      requiredSigners: [] as string[],
      refInputs: [] as any[],
    };
    assert.throws(() => applyRoleAuthWitness(targetCollision, capW), /collides with an existing non-auth/);

    // 5. VerificationKey-locked CapabilityNft with spendRedeemer -> throws!
    assert.throws(
      () =>
        applyRoleAuthWitness(
          { inputs: [], outputs: [], withdrawals: [], spendRedeemers: [], requiredSigners: [], refInputs: [] },
          { kind: "CapabilityNft", nftUtxo: vkNftUtxo, spendRedeemer: pdConstr(0, []) },
        ),
      /VerificationKey payment credential and must not specify spendRedeemer/,
    );

    // 6. Script-locked CapabilityNft without spendRedeemer (and not PLB) -> throws!
    assert.throws(
      () =>
        applyRoleAuthWitness(
          { inputs: [], outputs: [], withdrawals: [], spendRedeemers: [], requiredSigners: [], refInputs: [] },
          { kind: "CapabilityNft", nftUtxo: scriptNftUtxo },
        ),
      /Script-locked CapabilityNft.*requires spendRedeemer/,
    );

    // 7. PLB-locked CapabilityNft without spendRedeemer permitted ONLY when plbScriptHashes explicitly covers it
    const targetPlb = {
      inputs: [] as Utxo[],
      outputs: [] as any[],
      withdrawals: [] as any[],
      spendRedeemers: [] as any[],
      requiredSigners: [] as string[],
      refInputs: [] as any[],
      plbScriptHashes: [H_PLB],
    };
    applyRoleAuthWitness(targetPlb, { kind: "CapabilityNft", nftUtxo: plbNftUtxo });
    assert.equal(targetPlb.inputs.length, 1);
    assert.equal(targetPlb.outputs.length, 1);
  });

  it("rejects registerIssuanceLogic with atomicRegistryInsert, supports metadataLovelace and addedLovelace, and validates init metadata", () => {
    const cip113Preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic: H_ISSUE,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
    });
    const seedUtxo = mkUtxo("01", 0, VK_ADMIN_ADDR, mkValue(15_000_000n));

    // registerIssuanceLogic + atomicRegistryInsert in the same tx must throw
    assert.throws(
      () =>
        buildInitializeVaultTx({
          vaultId: H_VID,
          seedUtxo,
          terms: cip113Preset.terms,
          modules: cip113Preset.modules,
          governance: cip113Preset.governance,
          registerIssuanceLogic: true,
          atomicRegistryInsert: true,
        }),
      /StakeKeyNotRegistered/,
    );

    // Independently, each succeeds cleanly
    const regOnly = buildInitializeVaultTx({
      vaultId: H_VID,
      seedUtxo,
      terms: cip113Preset.terms,
      modules: cip113Preset.modules,
      governance: cip113Preset.governance,
      registerIssuanceLogic: true,
    });
    assert.ok(regOnly.certificates.some((c) => c.credential.hash === H_ISSUE));
    const atomicOnly = buildInitializeVaultTx({
      vaultId: H_VID,
      seedUtxo,
      terms: cip113Preset.terms,
      modules: cip113Preset.modules,
      governance: cip113Preset.governance,
      atomicRegistryInsert: true,
    });
    assert.ok(atomicOnly.withdrawals.some((w) => w.credential.hash === H_ISSUE));

    // InitializeVault metadataLovelace and metadata identity checks
    const adaPreset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "Ada" },
      shareLabel: "svADA",
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: VK_FEE_ADDR,
    });
    const validMeta = {
      name: "Steer ADA Vault",
      description: "Desc",
      ticker: "svADA",
      decimals: 6,
      logo: "ipfs://QmLogo",
      vaultId: H_VID,
      underlying: { kind: "Ada" as const },
      factoryPolicy: null,
    };
    const initWithMetaAda = buildInitializeVaultTx({
      vaultId: H_VID,
      seedUtxo,
      terms: adaPreset.terms,
      modules: adaPreset.modules,
      governance: adaPreset.governance,
      metadata: validMeta,
      metadataLovelace: 3_500_000n,
    });
    assert.equal(initWithMetaAda.outputs[2]!.value.lovelace, 3_500_000n);

    assert.throws(
      () =>
        buildInitializeVaultTx({
          vaultId: H_VID,
          seedUtxo,
          terms: adaPreset.terms,
          modules: adaPreset.modules,
          governance: adaPreset.governance,
          metadata: { ...validMeta, vaultId: "bb".repeat(28) },
        }),
      /metadata\.vaultId must match vaultId/,
    );
    assert.throws(
      () =>
        buildInitializeVaultTx({
          vaultId: H_VID,
          seedUtxo,
          terms: adaPreset.terms,
          modules: adaPreset.modules,
          governance: adaPreset.governance,
          metadata: { ...validMeta, underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX } },
        }),
      /metadata\.underlying must match terms\.underlying/,
    );
    assert.throws(
      () =>
        buildInitializeVaultTx({
          vaultId: H_VID,
          seedUtxo,
          terms: adaPreset.terms,
          modules: adaPreset.modules,
          governance: adaPreset.governance,
          metadata: { ...validMeta, factoryPolicy: H_FAC },
        }),
      /metadata\.factoryPolicy must match/,
    );

    // UpdateMetadata addedLovelace (positive adds, negative throws)
    const { cfg } = makeAdaSyncConfig();
    const refName = refNftNameOf(cfg.terms.shareProfile);
    const metaUtxo = mkUtxo(
      "0a",
      0,
      { paymentCredential: { type: "Script", hash: MODS.metadataGuard }, stakeCredential: null },
      mkValue(2_000_000n, { [assetKey(H_VID, refName)]: 1n }),
      encodeCip68MetadataDatum(validMeta),
    );
    const updMetaPlus = buildUpdateMetadataTx({
      config: cfg,
      configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
      metadataUtxo: metaUtxo,
      newMetadata: { ...validMeta, description: "Much longer CIP-68 description!" },
      addedLovelace: 1_500_000n,
      metadataSigners: [VKH_ADMIN],
    });
    assert.equal(updMetaPlus.outputs[0]!.value.lovelace, 3_500_000n);
    assert.throws(
      () =>
        buildUpdateMetadataTx({
          config: cfg,
          configRef: { transactionId: "05".repeat(32), outputIndex: 0 },
          metadataUtxo: metaUtxo,
          newMetadata: validMeta,
          addedLovelace: -1n,
          metadataSigners: [VKH_ADMIN],
        }),
      /addedLovelace must be >= 0/,
    );

    // InitRegistry excludes unused registryGuard ref; UpdateRegistry validates addedLovelace
    const facSeedUtxo = mkUtxo("0c", 0, VK_ADMIN_ADDR, mkValue(5_000_000n));
    const initReg = buildInitRegistryTx({
      factoryPolicy: H_FAC,
      factorySeedUtxo: facSeedUtxo,
      registryGuardHash: H_REG_GUARD,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      deployer: null,
      approvedTemplates: [{ templateVersion: 1n, modules: MODS, active: true }],
      metadataUri: "ipfs://QmV1",
      globalRefs: { registryGuard: { transactionId: "ee".repeat(32), outputIndex: 0 } },
    });
    // InitRegistry must NOT include unused globalRefs.registryGuard in referenceInputs!
    assert.equal(initReg.referenceInputs.length, 0);

    const decodedReg = decodeRegistryDatum(initReg.outputs[0]!.datum!);
    const regUtxo = mkUtxo("0d", 0, initReg.outputs[0]!.address, initReg.outputs[0]!.value, initReg.outputs[0]!.datum);
    const updRegPlus = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: decodedReg,
      action: { kind: "RotateDeployer", newDeployer: { kind: "Key", vkh: VKH_SETTLER } },
      addedLovelace: 2_500_000n,
      adminSigners: [VKH_ADMIN],
    });
    assert.equal(updRegPlus.outputs[0]!.value.lovelace, 4_500_000n);
    assert.throws(
      () =>
        buildUpdateRegistryTx({
          registryUtxo: regUtxo,
          registry: decodedReg,
          action: { kind: "RotateDeployer", newDeployer: null },
          addedLovelace: -10n,
          adminSigners: [VKH_ADMIN],
        }),
      /addedLovelace must be >= 0/,
    );
  });

  it("enforces companionCustody address, addWithdrawalDedup conflicts, admin_logic version and sequence, null metadata datum, admin checks, and validPlbAddress", () => {
    const { cfg, st0, stateAddr } = makeAdaSyncConfig();
    const configRef = { transactionId: "05".repeat(32), outputIndex: 0 };
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(1_002_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );
    const configUtxo = mkUtxo(
      "05",
      0,
      { paymentCredential: { type: "Script", hash: MODS.configGuard }, stakeCredential: null },
      mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n }),
      encodeConfigDatum(cfg),
    );

    // 1. companionCustodyAddress mismatch rejected in Sync & FinalizeClose
    const cip113Preset = cvsPresets.syncVault({
      networkDomain: H_DOMAIN,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: H_SHARE_POL,
        protocol: CIP113_REF,
        issuanceLogic: H_ISSUE,
        transferValidator: H_XFER,
      },
      modules: MODS,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      feeRecipient: PLB_FEE_ADDR,
    });
    const cip113Cfg: ConfigDatum = { ...cfg, terms: cip113Preset.terms, modules: cip113Preset.modules };
    const wrongCustUtxo = mkUtxo("03", 0, PLB_USER_ADDR, mkValue(2_000_000n)); // NOT companionCustodyAddress!
    assert.throws(
      () =>
        buildSyncTx({
          config: cip113Cfg,
          configRef,
          stateUtxo: mkUtxo("02", 0, expectedStateAddress(cip113Cfg), mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n })),
          state: { ...st0, idleAssets: 0n, economicSupply: 0n, fees: null },
          op: { kind: "Deposit", grossAssets: 1_000_000n, minShares: 1n },
          receiver: PLB_USER_ADDR,
          userInputs: [mkUtxo("04", 0, PLB_USER_ADDR, mkValue(5_000_000n, { [USDM_KEY]: 1_000_000n }))],
          companionCustodyInputs: [wrongCustUtxo],
        }),
      /does not match companionCustodyAddress/,
    );
    const closeBadCustParams: FinalizeCloseParams = {
      config: cip113Cfg,
      configUtxo,
      stateUtxo: mkUtxo("02", 0, expectedStateAddress(cip113Cfg), mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n })),
      companionCustodyInputs: [wrongCustUtxo],
      sweepAddress: PLB_ADMIN_ADDR,
      adminSigners: [VKH_ADMIN],
      txLower: 200_000n,
      txUpper: 201_000n,
    };
    assert.throws(() => buildFinalizeCloseTx(closeBadCustParams), /does not match companionCustodyAddress/);

    // 2. addWithdrawalDedup rejects conflicting redeemers (via WithdrawScript colliding with adminLogic)
    const conflictFeeParams: CollectFeesParams = {
      config: cfg,
      configRef,
      stateUtxo,
      state: st0,
      mode: "ClaimUnderlying",
      amount: 1_000_000n,
      auth: {
        kind: "WithdrawScript",
        scriptHash: MODS.adminLogic,
        redeemer: pdConstr(9, [pdInt(123)]), // Conflicts with AdminLogicRedeemer!
      },
    };
    assert.throws(() => buildCollectFeesTx(conflictFeeParams), /Conflicting withdrawal redeemer/);

    // 3. All 6 admin_logic builders reject configVersion mismatch & sequence overflow
    const badVerState: StateDatum = { ...st0, configVersion: 99n };
    const maxSeqState: StateDatum = { ...st0, sequence: UQTY_MAX };
    assert.throws(
      () =>
        buildCollectFeesTx({
          config: cfg,
          configRef,
          stateUtxo,
          state: badVerState,
          mode: "ClaimUnderlying",
          amount: 1_000_000n,
        }),
      /configVersion/,
    );
    assert.throws(
      () =>
        buildTopUpReserveTx({
          config: cfg,
          configRef,
          stateUtxo,
          state: badVerState,
          addedLovelace: 3_000_000n,
        }),
      /configVersion/,
    );
    assert.throws(
      () =>
        buildTopUpReserveTx({
          config: cfg,
          configRef,
          stateUtxo,
          state: maxSeqState,
          addedLovelace: 3_000_000n,
        }),
      /sequence \+ 1 overflowed UQty/,
    );
    assert.throws(
      () =>
        buildSetPauseTx({
          config: cfg,
          configRef,
          stateUtxo,
          state: badVerState,
          newFlags: PAUSE_ENTRY,
          expiresAt: 1_700_001_000_000n,
          txLower: 1_700_000_000_000n,
          txUpper: 1_700_000_010_000n,
        }),
      /configVersion/,
    );
    const badVerWipeParams: InsolventWipeoutRedeemParams = {
      config: cfg,
      configRef,
      stateUtxo,
      state: { ...badVerState, health: { kind: "Insolvent" } },
      exactShares: 100n,
      receiver: VK_USER_ADDR,
      userInputs: [],
    };
    assert.throws(() => buildInsolventWipeoutRedeemTx(badVerWipeParams), /configVersion/);
    assert.throws(
      () =>
        buildRecapitalizeTx({
          config: cfg,
          configRef,
          stateUtxo,
          state: { ...badVerState, health: { kind: "Impaired" } },
          amount: 1_000_000n,
        }),
      /configVersion/,
    );
    const badVerHealthParams: SetHealthParams = {
      config: cfg,
      configRef,
      stateUtxo,
      state: badVerState,
      newHealth: { kind: "Impaired" },
    };
    assert.throws(() => buildSetHealthTx(badVerHealthParams), /configVersion/);

    // 4. SetHealth & FinalizeClose check governance.admin !== null (and admin || manager for Impaired)
    const noAdminCfg: ConfigDatum = {
      ...cfg,
      governance: { ...cfg.governance, admin: null, manager: null },
    };
    const managerOnlyCfg: ConfigDatum = {
      ...cfg,
      governance: { ...cfg.governance, admin: null, manager: { kind: "Key", vkh: VKH_ADMIN } },
    };
    assert.throws(
      () =>
        buildSetHealthTx({
          config: noAdminCfg,
          configRef,
          stateUtxo,
          state: st0,
          newHealth: { kind: "Impaired" },
        }),
      /governance\.admin != null or governance\.manager != null/,
    );
    // Manager-only vault CAN set Impaired, but CANNOT set Closing!
    const mgrImpaired = buildSetHealthTx({
      config: managerOnlyCfg,
      configRef,
      stateUtxo,
      state: st0,
      newHealth: { kind: "Impaired" },
      signers: [VKH_ADMIN],
    });
    assert.equal(decodeStateDatum(mgrImpaired.outputs[0]!.datum!).health.kind, "Impaired");
    assert.throws(
      () =>
        buildSetHealthTx({
          config: managerOnlyCfg,
          configRef,
          stateUtxo,
          state: st0,
          newHealth: { kind: "Closing", closeAfter: 1_800_000_000_000n, insolvent: false },
          txLower: 1_700_000_000_000n,
          txUpper: 1_700_000_010_000n,
        }),
      /SetHealth\(Closing\) requires governance\.admin != null/,
    );
    assert.throws(
      () =>
        buildFinalizeCloseTx({
          config: noAdminCfg,
          configUtxo,
          stateUtxo,
          metadataUtxo: mkUtxo(
            "0a",
            0,
            { paymentCredential: { type: "Script", hash: MODS.metadataGuard }, stakeCredential: null },
            mkValue(2_000_000n, { [assetKey(H_VID, refNftNameOf(cfg.terms.shareProfile))]: 1n }),
          ),
          sweepAddress: VK_ADMIN_ADDR,
          txLower: 200_000n,
          txUpper: 201_000n,
        }),
      /FinalizeClose requires governance\.admin != null/,
    );

    // 5. UpdateMetadata rejects metadataUtxo.datum === null
    const refName = refNftNameOf(cfg.terms.shareProfile);
    const nullDatumMetaUtxo = mkUtxo(
      "0a",
      0,
      { paymentCredential: { type: "Script", hash: MODS.metadataGuard }, stakeCredential: null },
      mkValue(2_000_000n, { [assetKey(H_VID, refName)]: 1n }),
      null,
    );
    assert.throws(
      () =>
        buildUpdateMetadataTx({
          config: cfg,
          configRef,
          metadataUtxo: nullDatumMetaUtxo,
          newMetadata: {
            name: "Steer ADA Vault",
            description: "Desc",
            ticker: "svADA",
            decimals: 6,
            logo: "ipfs://QmLogo",
            vaultId: H_VID,
            underlying: { kind: "Ada" },
            factoryPolicy: null,
          },
          metadataSigners: [VKH_ADMIN],
        }),
      /metadataUtxo\.datum != null/,
    );

    // 6. ProposeUpdateParams exported type smoke check
    const proposeCheck: ProposeUpdateParams = {
      configUtxo,
      config: cfg,
      update: {
        executableAfter: 1_700_000_000_000n + cfg.governance.timelockDelayMs + 10_000n,
        proposedTerms: cfg.terms,
        proposedModules: cfg.modules,
        proposedGovernance: cfg.governance,
      },
      adminSigners: [VKH_ADMIN],
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_005_000n,
    };
    assert.equal(buildProposeUpdateTx(proposeCheck).intent, "Config.ProposeUpdate");

    // 7. cip113.ts::validPlbAddress runtime guard rejects non-Inline stakeCredential (e.g. Pointer)
    const pointerPlbAddr = {
      paymentCredential: { type: "Script" as const, hash: H_PLB },
      stakeCredential: {
        type: "Pointer" as unknown as "Inline",
        credential: { type: "VerificationKey" as const, hash: VKH_USER },
      },
    };
    assert.equal(validPlbAddress(pointerPlbAddr, H_PLB, H_VID), false);
  });

  it("auto-sizes ProposeUpdate storageLovelace to Conway min-UTxO and supports uniform signers aliases across admin builders", () => {
    const { cfg, st0, stateAddr } = makeAdaSyncConfig();
    const configAddr = {
      paymentCredential: { type: "Script" as const, hash: MODS.configGuard },
      stakeCredential: null,
    };
    const configUtxo = mkUtxo(
      "05",
      0,
      configAddr,
      mkValue(2_000_000n, { [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n }),
      encodeConfigDatum(cfg),
    );
    const stateUtxo = mkUtxo(
      "02",
      0,
      stateAddr,
      mkValue(1_002_000_000n, { [assetKey(H_VID, TOKEN_STATE_HEX)]: 1n }),
      encodeStateDatum(st0),
    );
    const executableAfter = 1_700_000_000_000n + cfg.governance.timelockDelayMs + 10_000n;
    const update = {
      executableAfter,
      proposedTerms: {
        ...cfg.terms,
        fees: { ...cfg.terms.fees, entryBps: 75n, managementBps: 100n },
      },
      proposedModules: cfg.modules,
      proposedGovernance: cfg.governance,
    };

    // 1. Auto-sizing when addedStorageLovelace is omitted satisfies Conway min-UTxO
    const minAdded = computeProposeUpdateMinAddedLovelace({
      configUtxo,
      config: cfg,
      update,
      coinsPerUtxoByte: 4_310n,
      networkId: 0,
    });
    assert.ok(minAdded > 0n, `Expected positive minAdded for doubled ConfigDatum, got ${minAdded}`);

    const autoPlan = buildProposeUpdateTx({
      configUtxo,
      config: cfg,
      update,
      signers: [VKH_ADMIN],
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_005_000n,
    });
    const autoOut = autoPlan.outputs[0]!;
    const autoNextCfg = decodeConfigDatum(autoOut.datum!);
    assert.equal(autoNextCfg.storageLovelace, cfg.storageLovelace + minAdded);
    assert.equal(autoOut.value.lovelace, configUtxo.value.lovelace + minAdded);
    const actualOutMin = computeOutputMinLovelace({
      address: autoOut.address,
      assets: autoOut.value.assets,
      datum: autoOut.datum,
      coinsPerUtxoByte: 4_310n,
      networkId: 0,
    });
    assert.ok(
      autoOut.value.lovelace >= actualOutMin,
      `Auto-sized CONFIG output (${autoOut.value.lovelace}) must satisfy Conway min-UTxO (${actualOutMin})`,
    );
    assert.deepEqual(autoPlan.requiredSigners, [VKH_ADMIN]);

    // 2. Explicit addedStorageLovelace: 0n stays 0n without coinsPerUtxoByte (legacy/synthetic compat)
    const zeroPlan = buildProposeUpdateTx({
      configUtxo,
      config: cfg,
      update,
      addedStorageLovelace: 0n,
      signers: [VKH_ADMIN],
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_005_000n,
    });
    assert.equal(zeroPlan.outputs[0]!.value.lovelace, configUtxo.value.lovelace);
    assert.equal(decodeConfigDatum(zeroPlan.outputs[0]!.datum!).storageLovelace, cfg.storageLovelace);

    // 3. Explicit under-funded addedStorageLovelace throws (both with coinsPerUtxoByte AND positive without it)
    assert.throws(
      () =>
        buildProposeUpdateTx({
          configUtxo,
          config: cfg,
          update,
          addedStorageLovelace: 0n,
          coinsPerUtxoByte: 4_310n,
          networkId: 0,
          signers: [VKH_ADMIN],
          txLower: 1_700_000_000_000n,
          txUpper: 1_700_000_005_000n,
        }),
      /below Conway min-UTxO requirement/,
    );
    assert.throws(
      () =>
        buildProposeUpdateTx({
          configUtxo,
          config: cfg,
          update,
          addedStorageLovelace: 100n,
          signers: [VKH_ADMIN],
          txLower: 1_700_000_000_000n,
          txUpper: 1_700_000_005_000n,
        }),
      /below Conway min-UTxO requirement/,
    );
    assert.throws(
      () =>
        buildProposeUpdateTx({
          configUtxo,
          config: cfg,
          update,
          addedStorageLovelace: -1n,
          signers: [VKH_ADMIN],
          txLower: 1_700_000_000_000n,
          txUpper: 1_700_000_005_000n,
        }),
      /addedStorageLovelace out of bounds/,
    );

    // 3b. Pre-padded configUtxo returns minAdded=0n; extra asset + stake cred & invalid coinsPerUtxoByte<=0n
    const paddedConfigUtxo = mkUtxo(
      "05",
      0,
      {
        paymentCredential: configAddr.paymentCredential,
        stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: VKH_ADMIN } },
      },
      mkValue(20_000_000n, {
        [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n,
        [assetKey(H_FAC, H_VID)]: 1n,
      }),
      encodeConfigDatum(cfg),
    );
    assert.equal(
      computeProposeUpdateMinAddedLovelace({ configUtxo: paddedConfigUtxo, config: cfg, update }),
      0n,
    );
    assert.throws(
      () =>
        computeProposeUpdateMinAddedLovelace({
          configUtxo,
          config: cfg,
          update,
          coinsPerUtxoByte: 0n,
        }),
      /coinsPerUtxoByte/,
    );
    const explicitValidPlan = buildProposeUpdateTx({
      configUtxo,
      config: cfg,
      update,
      addedStorageLovelace: minAdded + 500_000n,
      coinsPerUtxoByte: 4_310n,
      signers: [VKH_ADMIN.toUpperCase()],
      adminSigners: [VKH_ADMIN, VKH_SETTLER],
      auth: { kind: "Key", vkh: VKH_ADMIN },
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_005_000n,
    });
    assert.equal(explicitValidPlan.outputs[0]!.value.lovelace, configUtxo.value.lovelace + minAdded + 500_000n);
    assert.deepEqual(explicitValidPlan.requiredSigners, [VKH_ADMIN, VKH_SETTLER]);

    // 3c. Direct mergeSignerLists dedup (case-insensitive) & large-lovelace CBOR width convergence
    assert.deepEqual(
      mergeSignerLists([VKH_ADMIN.toUpperCase(), VKH_SETTLER], [VKH_ADMIN, VKH_SETTLER.toUpperCase()]),
      [VKH_ADMIN, VKH_SETTLER],
    );
    const largeConfigUtxo = mkUtxo(
      "05",
      1,
      configAddr,
      mkValue(5_000_000_000n, { [assetKey(H_VID, TOKEN_CONFIG_HEX)]: 1n }),
      encodeConfigDatum({ ...cfg, storageLovelace: 5_000_000_000n }),
    );
    const largeMinAdded = computeProposeUpdateMinAddedLovelace({
      configUtxo: largeConfigUtxo,
      config: { ...cfg, storageLovelace: 5_000_000_000n },
      update,
      coinsPerUtxoByte: 4_310n,
    });
    assert.equal(largeMinAdded, 0n);

    // 4. Uniform `signers` / `adminSigners` aliases across all admin/role & async builders
    const pendingConfigUtxo = mkUtxo("06", 0, configAddr, autoOut.value, autoOut.datum);

    const cancelPlan = buildCancelUpdateTx({
      configUtxo: pendingConfigUtxo,
      config: autoNextCfg,
      signers: [VKH_ADMIN],
    });
    assert.deepEqual(cancelPlan.requiredSigners, [VKH_ADMIN]);

    const pausePlan = buildSetPauseTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state: st0,
      newFlags: PAUSE_ENTRY,
      expiresAt: 1_700_001_000_000n,
      signers: [VKH_ADMIN],
      pauseSigners: [VKH_ADMIN.toUpperCase(), VKH_SETTLER],
      txLower: 1_700_000_000_000n,
      txUpper: 1_700_000_010_000n,
    });
    assert.deepEqual(pausePlan.requiredSigners, [VKH_ADMIN, VKH_SETTLER]);

    const healthPlan = buildSetHealthTx({
      config: cfg,
      configRef: configUtxo.ref,
      stateUtxo,
      state: st0,
      newHealth: { kind: "Impaired" },
      adminSigners: [VKH_ADMIN],
    });
    assert.deepEqual(healthPlan.requiredSigners, [VKH_ADMIN]);

    const refName = refNftNameOf(cfg.terms.shareProfile);
    const metaUtxo = mkUtxo(
      "0a",
      0,
      { paymentCredential: { type: "Script", hash: MODS.metadataGuard }, stakeCredential: null },
      mkValue(2_000_000n, { [assetKey(H_VID, refName)]: 1n }),
      encodeCip68MetadataDatum({
        name: "Steer ADA Vault",
        description: "Desc",
        ticker: "svADA",
        decimals: 6,
        logo: "ipfs://QmLogo",
        vaultId: H_VID,
        underlying: { kind: "Ada" },
        factoryPolicy: null,
      }),
    );
    const metaPlan = buildUpdateMetadataTx({
      config: cfg,
      configRef: configUtxo.ref,
      metadataUtxo: metaUtxo,
      newMetadata: {
        name: "Steer ADA Vault v2",
        description: "Desc",
        ticker: "svADA",
        decimals: 6,
        logo: "ipfs://QmLogo",
        vaultId: H_VID,
        underlying: { kind: "Ada" },
        factoryPolicy: null,
      },
      signers: [VKH_ADMIN],
    });
    assert.deepEqual(metaPlan.requiredSigners, [VKH_ADMIN]);

    const closePlan = buildFinalizeCloseTx({
      config: cfg,
      configUtxo,
      stateUtxo,
      metadataUtxo: metaUtxo,
      sweepAddress: VK_ADMIN_ADDR,
      signers: [VKH_ADMIN],
      txLower: 200_000n,
      txUpper: 201_000n,
    });
    assert.deepEqual(closePlan.requiredSigners, [VKH_ADMIN]);

    const regDatum: RegistryDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      factoryPolicy: H_FAC,
      admin: { kind: "Key", vkh: VKH_ADMIN },
      deployer: null,
      approvedTemplates: [{ templateVersion: 1n, modules: MODS, active: true }],
      metadataUri: "ipfs://QmReg",
    };
    const regUtxo = mkUtxo(
      "0d",
      0,
      { paymentCredential: { type: "Script", hash: H_REG_GUARD }, stakeCredential: null },
      mkValue(2_000_000n, { [assetKey(H_FAC, TOKEN_REGISTRY_HEX)]: 1n }),
      encodeRegistryDatum(regDatum),
    );
    const regPlan = buildUpdateRegistryTx({
      registryUtxo: regUtxo,
      registry: regDatum,
      action: { kind: "RotateDeployer", newDeployer: { kind: "Key", vkh: VKH_SETTLER } },
      signers: [VKH_ADMIN],
    });
    assert.deepEqual(regPlan.requiredSigners, [VKH_ADMIN]);

    // 4b. Async recovery builders accept uniform `signers` alias too
    const reqUtxo = mkUtxo(
      "0e",
      0,
      { paymentCredential: { type: "Script", hash: MODS.requestGuard }, stakeCredential: null },
      mkValue(5_000_000n),
    );
    const recReqPlan = buildRecoverRequestTx({
      requestGuardHash: MODS.requestGuard,
      requestUtxo: reqUtxo,
      refundAddress: VK_USER_ADDR,
      mode: "Cancel",
      signers: [VKH_USER],
    });
    assert.deepEqual(recReqPlan.requiredSigners, [VKH_USER]);

    const orphanEscrow = mkUtxo(
      "0f",
      0,
      requestEscrowAddress(H_PLB, MODS.requestGuard),
      mkValue(2_000_000n, { [USDM_KEY]: 1_000_000n }),
    );
    const recEscPlan = buildRecoverRequestEscrowTx({
      requestGuardHash: MODS.requestGuard,
      items: [{ escrowUtxo: orphanEscrow, refundAddress: PLB_USER_ADDR, cip113Protocol: CIP113_REF }],
      mode: "Cancel",
      signers: [VKH_USER],
    });
    assert.deepEqual(recEscPlan.requiredSigners, [VKH_USER]);
  });
});
