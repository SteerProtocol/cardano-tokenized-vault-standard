import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  POSIX_MS_MAX,
  SQTY_MAX,
  SQTY_MIN,
  UQTY_MAX,
  bytesToHex,
  decodePlutusData,
  encodePlutusData,
  initialEpochState,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  pdMap,
  utf8ToBytes,
  type ClaimDatum,
  type ClaimEscrowDatum,
  type ConfigDatum,
  type PositionSlotDatum,
  type RegistryDatum,
  type RequestDatum,
  type RequestEscrowDatum,
  type StateDatum,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  applyUplcParams,
  assertBlueprintUnderCardanoLimit,
  decodeAdminLogicRedeemer,
  decodeBatchLogicRedeemer,
  decodeCip68MetadataDatum,
  decodeClaimDatum,
  decodeClaimEscrowDatum,
  decodeClaimLogicRedeemer,
  decodeConfigAction,
  decodeConfigDatum,
  decodeEpochLogicRedeemer,
  decodeFactoryMintRedeemer,
  decodeGuardRedeemer,
  decodeInitVaultRedeemer,
  decodeLifecycleLogicRedeemer,
  decodeManagedLogicRedeemer,
  decodeMetadataAction,
  decodePositionSlotDatum,
  decodeRegistryDatum,
  decodeRegistrySpendRedeemer,
  decodeRequestDatum,
  decodeRequestEscrowDatum,
  decodeRequestWithdrawRedeemer,
  decodeStateDatum,
  decodeSyncLogicRedeemer,
  decodeValuationEnvelope,
  decodeVaultMintRedeemer,
  decodeVaultPublishRedeemer,
  decodeVaultWithdrawRedeemer,
  encodeAdminLogicRedeemer,
  encodeBatchLogicRedeemer,
  encodeCip68MetadataDatum,
  encodeClaimDatum,
  encodeClaimEscrowDatum,
  encodeClaimLogicRedeemer,
  encodeConfigAction,
  encodeConfigDatum,
  encodeDatumCbor,
  encodeEpochLogicRedeemer,
  encodeFactoryMintRedeemer,
  encodeGuardRedeemer,
  encodeInitVaultRedeemer,
  encodeLifecycleLogicRedeemer,
  encodeManagedLogicRedeemer,
  encodeMetadataAction,
  encodePositionSlotDatum,
  encodeRegistryDatum,
  encodeRegistrySpendRedeemer,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeRequestWithdrawRedeemer,
  encodeStateDatum,
  encodeSyncLogicRedeemer,
  encodeValuationEnvelope,
  encodeVaultMintRedeemer,
  encodeVaultPublishRedeemer,
  encodeVaultWithdrawRedeemer,
  hashPlutusV3Script,
  loadCvsBlueprint,
  moduleSetFromBlueprint,
  wrapCborByteString,
  type Cip57Blueprint,
} from "@cvs/schemas";

const blueprintPath = new URL("../../../contracts/plutus.json", import.meta.url);
const H_VID = "aa".repeat(28);
const H_FAC = "ff".repeat(28);
const H_VKH = "0a".repeat(28);
const H_PLB = "c1".repeat(28);
const H_DOM = "de".repeat(32);
const H_SLOT_1 = "a1".repeat(32);
const H_SLOT_2 = "b2".repeat(32);
const REF_1 = { transactionId: "11".repeat(32), outputIndex: 0 };
const REF_2 = { transactionId: "22".repeat(32), outputIndex: 3 };
const VK_ADDR = {
  paymentCredential: { type: "VerificationKey" as const, hash: H_VKH },
  stakeCredential: null,
};
const PLB_ADDR = {
  paymentCredential: { type: "Script" as const, hash: H_PLB },
  stakeCredential: {
    type: "Inline" as const,
    credential: { type: "VerificationKey" as const, hash: H_VKH },
  },
};

function makeSampleConfig(mods: ReturnType<typeof moduleSetFromBlueprint>): ConfigDatum {
  const terms: ConfigDatum["terms"] = {
    networkDomain: H_DOM,
    underlying: { kind: "NativeAsset", policy: "dd".repeat(28), name: "5553444d" },
    underlyingCip113: {
      programmableLogicBase: H_PLB,
      programmableLogicGlobal: "c2".repeat(28),
      protocolParamsPolicy: "c3".repeat(28),
      registryPolicy: "c4".repeat(28),
    },
    shareProfile: {
      kind: "Cip113Programmable",
      label: "7376555344",
      sharePolicy: "c5".repeat(28),
      protocol: {
        programmableLogicBase: H_PLB,
        programmableLogicGlobal: "c2".repeat(28),
        protocolParamsPolicy: "c3".repeat(28),
        registryPolicy: "c4".repeat(28),
      },
      issuanceLogic: "c6".repeat(28),
      transferValidator: "c7".repeat(28),
      thirdPartyValidator: null,
    },
    accountingProfile: {
      kind: "ManagedVault",
      valuationValidator: "e1".repeat(28),
      maxValuationAgeMs: 60_000n,
      maxNavDeviationBps: 500n,
      allowedAdapters: ["e2".repeat(28)],
    },
    stakeRef: { type: "Inline", credential: { type: "Script", hash: "e3".repeat(28) } },
    virtualShares: 1000n,
    virtualAssets: 1n,
    maxBacking: UQTY_MAX,
    fees: {
      entryBps: 50n,
      exitBps: 25n,
      managementBps: 200n,
      performanceBps: 2000n,
      feeRecipient: PLB_ADDR,
    },
    settlers: { kind: "AllowlistedSettlers", allowed: [{ kind: "Key", vkh: H_VKH }] },
    executionModes: 15,
    maxBatch: 32,
    maxRequestTtlMs: 86_400_000n,
    maxTxValidityMs: 600_000n,
    epochDrainTimeoutMs: 3_600_000n,
    minPartialRemainder: 100_000n,
    descriptorHash: H_DOM,
  };
  const governance: ConfigDatum["governance"] = {
    admin: { kind: "Key", vkh: H_VKH },
    pauseAuthority: { kind: "WithdrawScript", scriptHash: "e4".repeat(28) },
    manager: { kind: "CapabilityNft", policy: "e5".repeat(28), name: "4d4752" },
    metadataAuthority: null,
    timelockDelayMs: 86_400_000n,
    maxPauseDurationMs: 604_800_000n,
    minReserveTopupLovelace: 1_000_000n,
  };
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VID,
    factoryPolicy: H_FAC,
    seed: REF_1,
    configVersion: 1n,
    terms,
    modules: mods,
    governance,
    pendingUpdate: {
      proposedTerms: terms,
      proposedModules: mods,
      proposedGovernance: governance,
      executableAfter: 1_800_000_000_000n,
    },
    storageLovelace: 2_000_000n,
  };
}

describe("@cvs/schemas datums, redeemers, CIP-68, and real plutus.json blueprint", () => {
  it("loads greenfield/contracts/plutus.json with all 18 validators (54 handlers) strictly verified & < 15,500 B", () => {
    const rawText = readFileSync(blueprintPath, "utf8");
    const raw: Cip57Blueprint = JSON.parse(rawText);
    assert.equal(raw.validators.length, 54);

    const bp = loadCvsBlueprint(rawText);
    assert.equal(bp.plutusVersion, "v3");
    assert.equal(bp.validators.size, 18);
    assertBlueprintUnderCardanoLimit(bp, 15_500);
    // Exact boundary (=== maxSizeBytes) must pass; maxSizeBytes - 1 must throw!
    assertBlueprintUnderCardanoLimit(bp, bp.maxSizeBytes);
    assert.throws(() => assertBlueprintUnderCardanoLimit(bp, bp.maxSizeBytes - 1), /exceeds ceiling/);

    const tier1Batch = bp.validators.get("batch_logic.batch_logic");
    const epochLogicVal = bp.validators.get("epoch_logic.epoch_logic");
    const epochBatchVal = bp.validators.get("epoch_batch_logic.epoch_batch_logic");
    assert.ok(tier1Batch && !tier1Batch.parameterized);
    assert.ok(epochLogicVal && !epochLogicVal.parameterized);
    assert.ok(epochBatchVal && !epochBatchVal.parameterized);
    assert.notEqual(tier1Batch.hash, epochBatchVal.hash);

    // Default (enableEpoch omitted) & explicit enableEpoch: false resolve Tier-1 batch_logic & epochLogic=null
    const mods = moduleSetFromBlueprint(bp);
    assert.equal(mods.stateGuard.length, 56);
    assert.equal(mods.configGuard.length, 56);
    assert.equal(mods.lifecycleLogic.length, 56);
    assert.equal(mods.adminLogic.length, 56);
    assert.equal(mods.syncLogic?.length, 56);
    assert.equal(mods.batchLogic, tier1Batch.hash);
    assert.equal(mods.claimScript?.length, 56);
    assert.equal(mods.epochLogic, null);
    assert.deepEqual(moduleSetFromBlueprint(bp, { enableEpoch: false }), mods);

    // Tier-2 enableEpoch: true resolves epoch_logic + epoch_batch_logic
    const modsTier2 = moduleSetFromBlueprint(bp, { enableEpoch: true });
    assert.equal(modsTier2.epochLogic, epochLogicVal.hash);
    assert.equal(modsTier2.batchLogic, epochBatchVal.hash);
    assert.equal(modsTier2.claimScript, mods.claimScript);
    assert.equal(modsTier2.syncLogic, mods.syncLogic);

    // Explicit overrides on enableEpoch: true are honored and normalized to lowercase
    const modsTier2Override = moduleSetFromBlueprint(bp, {
      enableEpoch: true,
      batchLogic: "12".repeat(28).toUpperCase(),
      epochLogic: "34".repeat(28).toUpperCase(),
    });
    assert.equal(modsTier2Override.batchLogic, "12".repeat(28));
    assert.equal(modsTier2Override.epochLogic, "34".repeat(28));

    // Optional hashes normalized to lowercase; [M-1] custom epochLogic automatically selects epoch_batch_logic!
    const modsUpper = moduleSetFromBlueprint(bp, {
      managedLogic: "AB".repeat(28),
      epochLogic: "CD".repeat(28),
    });
    assert.equal(modsUpper.managedLogic, "ab".repeat(28));
    assert.equal(modsUpper.epochLogic, "cd".repeat(28));
    assert.equal(modsUpper.batchLogic, epochBatchVal.hash);

    // [M-1] Regression: passing only { epochLogic: customHash } automatically selects epoch_batch_logic
    const customEpochHash = "ef".repeat(28);
    const modsCustomEpochOnly = moduleSetFromBlueprint(bp, { epochLogic: customEpochHash });
    assert.equal(modsCustomEpochOnly.epochLogic, customEpochHash);
    assert.equal(modsCustomEpochOnly.batchLogic, epochBatchVal.hash);
    assert.notEqual(modsCustomEpochOnly.batchLogic, tier1Batch.hash);

    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableSync: false, enableAsync: false }),
      /at least one rail/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableSync: true, enableAsync: false, enableEpoch: true }),
      /enableEpoch requires enableAsync/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableSync: true, enableAsync: false, epochLogic: "aa".repeat(28) }),
      /epochLogic requires enableAsync/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableEpoch: true, epochLogic: null }),
      /enableEpoch=true contradicts epochLogic=null/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableEpoch: false, epochLogic: "aa".repeat(28) }),
      /enableEpoch=false contradicts non-null epochLogic/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableAsync: false, batchLogic: "aa".repeat(28) }),
      /batchLogic requires enableAsync/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { enableAsync: true, batchLogic: null }),
      /enableAsync=true contradicts batchLogic=null/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { managedLogic: "aa".repeat(27) }),
      /must be 28 bytes/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(bp, { epochLogic: "zz".repeat(28) }),
      /Invalid hex/,
    );
  });

  it("rejects tampered blueprint hashes, bad titles, duplicates, and multi-purpose mismatches", () => {
    const raw: Cip57Blueprint = JSON.parse(readFileSync(blueprintPath, "utf8"));

    // Tampered hash
    const tamperedHash: Cip57Blueprint = {
      ...raw,
      validators: raw.validators.map((v, i) =>
        i === 0 ? { ...v, hash: "00".repeat(28) } : v,
      ),
    };
    assert.throws(() => loadCvsBlueprint(tamperedHash), /Mismatched hash|hash mismatch/);

    // Tampered single-entry validator hash
    const first = raw.validators[0]!;
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [{ ...first, hash: "00".repeat(28) }],
        }),
      /Plutus V3 script hash mismatch/,
    );

    // Invalid title (< 2 segments)
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [{ ...first, title: "only_one_part" }],
        }),
      /Invalid CIP-57 validator title/,
    );

    // Duplicate (id, purpose)
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [first, { ...first }],
        }),
      /Duplicate CIP-57 validator purpose entry/,
    );

    // Mismatched compiledCode across purposes of same validator ID
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [
            { ...first, title: "foo.bar.spend" },
            { ...first, title: "foo.bar.else", compiledCode: first.compiledCode + "00" },
          ],
        }),
      /Mismatched compiledCode/,
    );

    // Mismatched parameter count across purposes of same validator ID
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [
            { ...first, title: "foo.bar.spend", parameters: [] },
            { ...first, title: "foo.bar.else", parameters: [{ title: "seed" }] },
          ],
        }),
      /Mismatched parameter count/,
    );

    // Non-array `parameters` field rejected eagerly
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [
            { ...first, title: "foo.bar.spend", parameters: "bad" as unknown as [] },
          ],
        }),
      /expected array/,
    );

    // Malformed non-CBOR compiledCode rejected at load time EVEN WHEN its hash matches!
    const nonCborHex = "00deadbeef";
    assert.throws(
      () =>
        loadCvsBlueprint({
          preamble: raw.preamble,
          validators: [
            {
              title: "foo.bar.spend",
              compiledCode: nonCborHex,
              hash: hashPlutusV3Script(nonCborHex),
            },
          ],
        }),
      /Expected CBOR byte string/,
    );
  });

  it("rejects hostile 0x81... VLQ UPLC version headers in O(1) without DoS", () => {
    // 64 KiB of 0x81 continuation bytes would cause O(n^2) BigInt shift DoS if parsed via unbounded readVlqNat()
    const hostileFlat = new Uint8Array(65_536);
    hostileFlat.fill(0x81);
    hostileFlat[hostileFlat.length - 1] = 0x00;
    const wrappedHostile = wrapCborByteString(hostileFlat);
    const t0 = performance.now();
    assert.throws(() => applyUplcParams(wrappedHostile, []), /Unsupported UPLC version/);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 200, `Expected O(1) rejection, took ${elapsedMs}ms`);
    // Also reject < 3 byte FLAT streams cleanly
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x01])), []),
      /Unsupported UPLC version/,
    );
  });

  it("round-trips ALL 8 CVS-WIRE-3 Datums (Tags 0..7, incl. ClaimEscrowDatum #6.1280 & definiteArrays option)", () => {
    const bp = loadCvsBlueprint(readFileSync(blueprintPath, "utf8"));
    const mods = moduleSetFromBlueprint(bp);
    const cfg = makeSampleConfig(mods);

    const cfgDefCbor = encodeDatumCbor(encodeConfigDatum(cfg), { definiteArrays: true });
    assert.deepEqual(decodeConfigDatum(decodePlutusData(cfgDefCbor)), cfg);
    assert.deepEqual(decodeConfigDatum(decodePlutusData(encodePlutusData(encodeConfigDatum(cfg)))), cfg);

    const state: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      configVersion: 1n,
      sequence: 42n,
      idleAssets: 100_000_000n,
      economicSupply: 99_000_000n,
      storageLovelace: 2_000_000n,
      health: { kind: "Closing", closeAfter: 999_000n, insolvent: false },
      pause: { flags: 5, expiresAt: 500_000n },
      fees: {
        owedFees: 123_456n,
        feeMgmtRem: 789n,
        lastFeeTimestamp: 100_000n,
        hwmNum: 100_000_001n,
        hwmDen: 99_001_000n,
      },
      managed: {
        strategyNonce: 7n,
        deployedValue: -50_000n, // negative SQty!
        liabilities: 10_000n,
        navAnchorNum: 1n,
        navAnchorDen: 1000n,
        positionSlots: [
          {
            slotId: H_SLOT_1,
            adapterHash: "e2".repeat(28),
            deployedPrincipal: 500_000n,
            deadlinePosixMs: 900_000n,
          },
        ],
      },
      epoch: initialEpochState(),
    };
    assert.deepEqual(decodeStateDatum(decodePlutusData(encodePlutusData(encodeStateDatum(state)))), state);

    const rec = {
      vaultId: H_VID,
      controller: { kind: "Key" as const, vkh: H_VKH },
      refundAddress: PLB_ADDR,
      deadlinePosixMs: 88_000n,
    };
    const req: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: rec,
      economicBody: {
        configVersion: 0n,
        kind: "DepositExactGross",
        offered: 10_000_000n,
        minimumOutput: 9_000_000n,
        receiver: PLB_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_000_000n,
        settlerFee: 500_000n,
        allowPartialFill: false,
        epochId: null,
      },
    };
    assert.deepEqual(decodeRequestDatum(decodePlutusData(encodePlutusData(encodeRequestDatum(req)))), req);

    const claim: ClaimDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      requestRef: REF_1,
      stateRef: REF_2,
      asset: { kind: "Ada" },
      economicQuantity: 5_000_000n,
      receiver: VK_ADDR,
      carriedLovelace: 2_000_000n,
    };
    assert.deepEqual(decodeClaimDatum(decodePlutusData(encodePlutusData(encodeClaimDatum(claim)))), claim);

    const reg: RegistryDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      factoryPolicy: H_FAC,
      admin: { kind: "Key", vkh: H_VKH },
      deployer: null,
      approvedTemplates: [{ templateVersion: 1n, modules: mods, active: true }],
      metadataUri: "https://steer.finance/cvs-registry/" + "a".repeat(80), // tests >64B chunking!
    };
    assert.deepEqual(decodeRegistryDatum(decodePlutusData(encodePlutusData(encodeRegistryDatum(reg)))), reg);

    const slot: PositionSlotDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      slotId: H_SLOT_2,
      adapterHash: "e2".repeat(28),
      adapterState: pdConstr(0, [pdInt(99n)]),
    };
    assert.deepEqual(
      decodePositionSlotDatum(decodePlutusData(encodePlutusData(encodePositionSlotDatum(slot)))),
      slot,
    );

    const reqEsc: RequestEscrowDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      pairOutputIndex: 0,
      recovery: rec,
    };
    assert.deepEqual(
      decodeRequestEscrowDatum(decodePlutusData(encodePlutusData(encodeRequestEscrowDatum(reqEsc)))),
      reqEsc,
    );

    const claimEsc: ClaimEscrowDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claimOutputIndex: 1,
      requestRef: REF_1,
    };
    const claimEscCbor = encodePlutusData(encodeClaimEscrowDatum(claimEsc));
    // Verify canonical Tag 7 -> #6.1280 (0xd9 0x05 0x00)!
    assert.equal(bytesToHex(claimEscCbor.subarray(0, 3)), "d90500");
    assert.deepEqual(decodeClaimEscrowDatum(decodePlutusData(claimEscCbor)), claimEsc);
  });

  it("round-trips ALL wire.cddl §5.1–§5.10 Redeemers and ValuationEnvelope", () => {
    const rt = <T>(
      val: T,
      enc: (v: T) => ReturnType<typeof pdConstr>,
      dec: (pd: ReturnType<typeof pdConstr>) => T,
    ) => {
      assert.deepEqual(dec(decodePlutusData(encodePlutusData(enc(val)))), val);
    };

    rt({ kind: "DelegateToLogic", logicScript: H_VID }, encodeGuardRedeemer, decodeGuardRedeemer);
    rt({ kind: "CancelRequest", refundOutput: 1 }, encodeGuardRedeemer, decodeGuardRedeemer);
    rt({ kind: "ExpiryRefund", refundOutput: 2 }, encodeGuardRedeemer, decodeGuardRedeemer);
    rt({ kind: "RecoveryConservation" }, encodeRequestWithdrawRedeemer, decodeRequestWithdrawRedeemer);
    rt({ kind: "SettlementConservation", batchLogic: H_VID }, encodeRequestWithdrawRedeemer, decodeRequestWithdrawRedeemer);
    rt({ kind: "InitializeVaultMint", configOutput: 0, stateOutput: 1, metadataOutput: 2 }, encodeVaultMintRedeemer, decodeVaultMintRedeemer);
    rt({ kind: "DelegateSupplyUpdate", stateInputRef: REF_1 }, encodeVaultMintRedeemer, decodeVaultMintRedeemer);
    rt({ kind: "BurnTerminalBeacons", stateInputRef: REF_1 }, encodeVaultMintRedeemer, decodeVaultMintRedeemer);
    rt({ stateInputRef: REF_1 }, encodeVaultWithdrawRedeemer, decodeVaultWithdrawRedeemer);
    assert.deepEqual(
      decodeVaultPublishRedeemer(decodePlutusData(encodePlutusData(encodeVaultPublishRedeemer()))),
      {},
    );
    rt({ kind: "RegisterVault", vaultId: H_VID, templateVersion: 1n, configOutput: 0 }, encodeFactoryMintRedeemer, decodeFactoryMintRedeemer);
    rt({ kind: "RotateDeployer", registryOutput: 0 }, encodeRegistrySpendRedeemer, decodeRegistrySpendRedeemer);
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: 0,
        receiverOutput: 1,
        op: { kind: "Withdraw", netAssets: 5_000_000n, maxShares: 4_812_101n },
      },
      encodeSyncLogicRedeemer,
      decodeSyncLogicRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: 0,
        entries: [{ requestRef: REF_2, outputIndex: 1, remainderOutput: null, topupLovelace: 0n }],
        settlerRewardOutput: 2,
      },
      encodeBatchLogicRedeemer,
      decodeBatchLogicRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        entries: [{ claimRef: REF_1, receiverOutput: 0, topupLovelace: 100_000n }],
      },
      encodeClaimLogicRedeemer,
      decodeClaimLogicRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        seed: REF_1,
        configOutput: 0,
        stateOutput: 1,
        metadataOutput: 2,
        custodyOutput: 3,
      },
      encodeInitVaultRedeemer,
      decodeInitVaultRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: null,
        action: { kind: "FinalizeClose", sweepOutput: 0 },
      },
      encodeLifecycleLogicRedeemer,
      decodeLifecycleLogicRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: 0,
        action: { kind: "CollectFees", claim: { kind: "ClaimFeeShares", amount: 44_799_800n, feeOutput: 1 } },
      },
      encodeAdminLogicRedeemer,
      decodeAdminLogicRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: 0,
        action: { kind: "SetPause", newFlags: 0, expiresAt: null },
      },
      encodeAdminLogicRedeemer,
      decodeAdminLogicRedeemer,
    );
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: 0,
        action: { kind: "CheckpointNAV", feeClaim: null },
      },
      encodeManagedLogicRedeemer,
      decodeManagedLogicRedeemer,
    );
    rt({ kind: "DelegateExecuteUpdate", stateInputRef: REF_1 }, encodeConfigAction, decodeConfigAction);
    rt({ kind: "UpdateMetadata", metadataOutput: 0 }, encodeMetadataAction, decodeMetadataAction);
    rt(
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF_1,
        stateOutput: 0,
        action: { kind: "LockEpochReady", exitLiquidity: 10_000_000n, fillNum: 1n, fillDen: 2n },
      },
      encodeEpochLogicRedeemer,
      decodeEpochLogicRedeemer,
    );

    const valEnv: ValuationEnvelope = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [
        {
          kind: "PortfolioNAV",
          vaultId: H_VID,
          denomAsset: { kind: "Ada" },
          basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
          validity: { validFrom: 1000n, validTo: 2000n },
          grossAssets: 50_000_000n,
          totalLiabilities: 10_000_000n,
          netEquity: 40_000_000n,
        },
      ],
      evidence: pdConstr(0, []),
    };
    rt(valEnv, encodeValuationEnvelope, decodeValuationEnvelope);
  });

  it("enforces CVS header magic/version and wire.cddl range/byte-length bounds on BOTH encode and decode", () => {
    const bp = loadCvsBlueprint(readFileSync(blueprintPath, "utf8"));
    const mods = moduleSetFromBlueprint(bp);
    const cfg = makeSampleConfig(mods);

    // Header magic / wireVersion enforcement (encode + decode)
    assert.throws(() => encodeConfigDatum({ ...cfg, magic: "00000000" }), /invalid magic/);
    assert.throws(() => encodeConfigDatum({ ...cfg, wireVersion: 2 }), /invalid wireVersion/);
    const cfgPd = encodeConfigDatum(cfg);
    if (cfgPd.kind !== "constr") throw new Error("expected constr");
    assert.throws(
      () => decodeConfigDatum(pdConstr(0, [pdBytes("deadbeef"), ...cfgPd.fields.slice(1)])),
      /invalid magic/,
    );
    assert.throws(
      () => decodeConfigDatum(pdConstr(0, [cfgPd.fields[0]!, pdInt(4), ...cfgPd.fields.slice(2)])),
      /invalid wireVersion/,
    );

    const syncR = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      stateInputRef: REF_1,
      stateOutput: 0,
      receiverOutput: 1,
      op: { kind: "Deposit" as const, grossAssets: 100n, minShares: 1n },
    };
    assert.throws(() => encodeSyncLogicRedeemer({ ...syncR, wireVersion: 99 }), /invalid wireVersion/);
    const syncPd = encodeSyncLogicRedeemer(syncR);
    if (syncPd.kind !== "constr") throw new Error("expected constr");
    assert.throws(
      () => decodeSyncLogicRedeemer(pdConstr(0, [pdBytes("01020304"), ...syncPd.fields.slice(1)])),
      /invalid magic/,
    );

    // Numeric range bounds: uqty, uqty_pos, sqty, posix_ms, bps
    assert.throws(
      () => encodeSyncLogicRedeemer({ ...syncR, op: { kind: "Deposit", grossAssets: 0n, minShares: 1n } }),
      /uqty_pos/,
    );
    assert.throws(
      () => encodeSyncLogicRedeemer({ ...syncR, op: { kind: "Deposit", grossAssets: UQTY_MAX + 1n, minShares: 1n } }),
      /uqty_pos/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, fees: { ...cfg.terms.fees, entryBps: 10_000n } },
        }),
      /bps range/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, fees: { ...cfg.terms.fees, managementBps: 2_001n } },
        }),
      /bps range/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, fees: { ...cfg.terms.fees, performanceBps: 5_001n } },
        }),
      /bps range/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, executionModes: 5 }, // entry-only (no exit bit!)
        }),
      /executionModes/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, maxBatch: 33 },
        }),
      /maxBatch/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, settlers: { kind: "AllowlistedSettlers", allowed: [] } },
        }),
      /SettlerConfig\.allowed/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, shareProfile: { kind: "Cip68Default", label: "" } },
        }),
      /ShareTokenProfile\.label/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, shareProfile: { kind: "Cip68Default", label: "aa".repeat(29) } },
        }),
      /ShareTokenProfile\.label/,
    );
    assert.throws(
      () =>
        encodeConfigDatum({
          ...cfg,
          terms: { ...cfg.terms, underlying: { kind: "NativeAsset", policy: "dd".repeat(28), name: "aa".repeat(33) } },
        }),
      /Asset\.name/,
    );

    // slot_id exact 32B (both PositionSlotDatum & ManagedAction.Unwind.closedSlotId)
    assert.throws(
      () =>
        encodePositionSlotDatum({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          slotId: "beef",
          adapterHash: "e2".repeat(28),
          adapterState: pdConstr(0, []),
        }),
      /32 bytes/,
    );
    assert.throws(
      () =>
        encodeManagedLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          stateInputRef: REF_1,
          stateOutput: 0,
          action: {
            kind: "Unwind",
            adapterHash: "e2".repeat(28),
            returnedAssets: 0n,
            closedSlotId: "0102",
            newOrUpdatedSlot: null,
          },
        }),
      /32 bytes/,
    );

    // StateDatum PauseState, SQty, posix_ms
    const baseState: StateDatum = {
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
    assert.throws(
      () => encodeStateDatum({ ...baseState, pause: { flags: 0, expiresAt: 1000n } }),
      /PauseState\.flags/,
    );
    assert.throws(
      () => encodeStateDatum({ ...baseState, pause: { flags: 1, expiresAt: POSIX_MS_MAX + 1n } }),
      /posix_ms/,
    );
    assert.throws(
      () =>
        encodeStateDatum({
          ...baseState,
          managed: {
            strategyNonce: 0n,
            deployedValue: SQTY_MIN - 1n,
            liabilities: 0n,
            navAnchorNum: 1n,
            navAnchorDen: 1n,
            positionSlots: [],
          },
        }),
      /sqty range/,
    );
    assert.throws(
      () =>
        encodeStateDatum({
          ...baseState,
          managed: {
            strategyNonce: 0n,
            deployedValue: SQTY_MAX + 1n,
            liabilities: 0n,
            navAnchorNum: 1n,
            navAnchorDen: 1n,
            positionSlots: [],
          },
        }),
      /sqty range/,
    );

    // SetPause invariant: 0 => expiresAt === null; 1..15 => expiresAt !== null
    assert.throws(
      () =>
        encodeAdminLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          stateInputRef: REF_1,
          stateOutput: 0,
          action: { kind: "SetPause", newFlags: 0, expiresAt: 1000n },
        }),
      /expiresAt === null/,
    );
    assert.throws(
      () =>
        encodeAdminLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          stateInputRef: REF_1,
          stateOutput: 0,
          action: { kind: "SetPause", newFlags: 3, expiresAt: null },
        }),
      /requires non-null expiresAt/,
    );

    // Registry metadataUri > 1024 B and empty templates
    assert.throws(
      () =>
        encodeRegistryDatum({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          factoryPolicy: H_FAC,
          admin: { kind: "Key", vkh: H_VKH },
          deployer: null,
          approvedTemplates: [],
          metadataUri: "",
        }),
      /approvedTemplates/,
    );
    assert.throws(
      () =>
        encodeRegistryDatum({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          factoryPolicy: H_FAC,
          admin: { kind: "Key", vkh: H_VKH },
          deployer: null,
          approvedTemplates: [{ templateVersion: 1n, modules: mods, active: true }],
          metadataUri: "x".repeat(1025),
        }),
      /exceeds 1024 bytes/,
    );

    // ValuationEnvelope: validFrom >= validTo, netEquity mismatch, empty claims
    assert.throws(
      () =>
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [],
          evidence: pdConstr(0, []),
        }),
      /ValuationEnvelope\.claims/,
    );
    assert.throws(
      () =>
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: H_VID,
              denomAsset: { kind: "Ada" },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 1n },
              validity: { validFrom: 2000n, validTo: 2000n },
              grossAssets: 100n,
              totalLiabilities: 10n,
              netEquity: 90n,
            },
          ],
          evidence: pdConstr(0, []),
        }),
      /validFrom < validTo/,
    );
    assert.throws(
      () =>
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: H_VID,
              denomAsset: { kind: "Ada" },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 1n },
              validity: { validFrom: 1000n, validTo: 2000n },
              grossAssets: 100n,
              totalLiabilities: 10n,
              netEquity: 95n,
            },
          ],
          evidence: pdConstr(0, []),
        }),
      /netEquity/,
    );

    // Batch/Claim empty entries & LockEpochReady fillNum > fillDen
    assert.throws(
      () =>
        encodeBatchLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          stateInputRef: REF_1,
          stateOutput: 0,
          entries: [],
          settlerRewardOutput: null,
        }),
      /BatchLogicRedeemer\.entries/,
    );
    assert.throws(
      () =>
        encodeClaimLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          entries: [],
        }),
      /ClaimLogicRedeemer\.entries/,
    );
    assert.throws(
      () =>
        encodeEpochLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          stateInputRef: REF_1,
          stateOutput: 0,
          action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 5n, fillDen: 4n },
        }),
      /exceeds fillDen/,
    );
    assert.throws(
      () =>
        encodeEpochLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: H_VID,
          stateInputRef: REF_1,
          stateOutput: 0,
          action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 0n, fillDen: 0n },
        }),
      /uqty_pos/,
    );
    // Decode-side empty claims check
    assert.throws(
      () =>
        decodeValuationEnvelope(
          pdConstr(0, [pdBytes(CVS_MAGIC_HEX), pdInt(CVS_WIRE_VERSION), pdList([]), pdConstr(0, [])]),
        ),
      /ValuationEnvelope\.claims/,
    );
  });

  it("validates CIP-68 metadata keys, strict lowercase hex, lossless extraEntries, and optional property omission", () => {
    const meta = {
      name: "Steer ADA Vault",
      ticker: "svADA",
      decimals: 6,
      description: "Greenfield CVS-3 Vault",
      logo: "ipfs://QmLogo",
      image: "ipfs://QmLogo",
      url: "https://steer.finance",
      vaultId: H_VID,
      underlying: { kind: "Ada" as const },
      factoryPolicy: null,
      extra: pdConstr(0, []),
      extraEntries: [
        ["curator", pdBytes(utf8ToBytes("Steer"))],
        ["tier", pdInt(2n)],
      ] as const,
    };
    const dec = decodeCip68MetadataDatum(
      decodePlutusData(encodePlutusData(encodeCip68MetadataDatum(meta))),
    );
    assert.deepEqual(dec, meta);

    // Optional properties omitted cleanly when absent (no `undefined` keys!)
    const minimalMeta = {
      name: "Minimal Vault",
      ticker: "svMIN",
      decimals: 6,
      description: "No optional keys",
      logo: "ipfs://QmMin",
      vaultId: H_VID,
      underlying: { kind: "NativeAsset" as const, policy: "dd".repeat(28), name: "5553444d" },
      factoryPolicy: H_FAC,
      extra: pdConstr(0, []),
    };
    const decMinimal = decodeCip68MetadataDatum(
      decodePlutusData(encodePlutusData(encodeCip68MetadataDatum(minimalMeta))),
    );
    assert.deepEqual(decMinimal, minimalMeta);
    assert.equal("image" in decMinimal, false);
    assert.equal("url" in decMinimal, false);
    assert.equal("extraEntries" in decMinimal, false);
    assert.equal("extraRawEntries" in decMinimal, false);

    // Lossless round-trip of non-UTF-8 binary extension keys via extraRawEntries (cip68.ak:83-102)
    const rawKey1 = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
    const rawKey2 = new Uint8Array([0xc0, 0xaf]); // overlong invalid UTF-8
    const metaWithRaw = {
      ...minimalMeta,
      extraEntries: [["curator", pdBytes(utf8ToBytes("Steer"))]] as const,
      extraRawEntries: [
        [rawKey1, pdInt(42n)],
        [rawKey2, pdBytes(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))],
      ] as const,
    };
    const decWithRaw = decodeCip68MetadataDatum(
      decodePlutusData(encodePlutusData(encodeCip68MetadataDatum(metaWithRaw))),
    );
    assert.deepEqual(decWithRaw, metaWithRaw);

    // extraRawEntries collisions with reserved keys, extraEntries, and internal duplicates rejected
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          extraRawEntries: [[utf8ToBytes("vault_id"), pdBytes(utf8ToBytes(H_VID))]],
        }),
      /extraRawEntries cannot collide with reserved key/,
    );
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          extraEntries: [["custom", pdInt(1)]],
          extraRawEntries: [[utf8ToBytes("custom"), pdInt(2)]],
        }),
      /Duplicate or colliding key in CIP-68 extraRawEntries/,
    );
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          extraRawEntries: [
            [rawKey1, pdInt(1)],
            [new Uint8Array([0xff, 0xfe, 0x00, 0x80]), pdInt(2)],
          ],
        }),
      /Duplicate or colliding key in CIP-68 extraRawEntries/,
    );

    // Duplicate binary non-UTF-8 key rejected on decode
    const dupRaw = pdConstr(0, [
      pdMap([
        [pdBytes(rawKey1), pdInt(1)],
        [pdBytes(rawKey1), pdInt(2)],
      ]),
      pdInt(1),
      pdConstr(0, []),
    ]);
    assert.throws(() => decodeCip68MetadataDatum(dupRaw), /Duplicate CIP-68 metadata key/);

    // Strict lowercase hex enforced on encode
    assert.throws(
      () => encodeCip68MetadataDatum({ ...minimalMeta, vaultId: "AA".repeat(28) }),
      /56 lowercase hex/,
    );
    assert.throws(
      () => encodeCip68MetadataDatum({ ...minimalMeta, factoryPolicy: "FF".repeat(28) }),
      /56 lowercase hex/,
    );
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          underlying: { kind: "NativeAsset", policy: "", name: "" },
        }),
      /56 lowercase hex/,
    );
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          underlying: { kind: "NativeAsset", policy: "dd".repeat(28), name: "555" },
        }),
      /even-length/,
    );
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          underlying: { kind: "NativeAsset", policy: "dd".repeat(28), name: "AA" },
        }),
      /lowercase hex/,
    );

    // extraEntries collisions & duplicates rejected on encode
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          extraEntries: [["decimals", pdInt(0)]],
        }),
      /collide with reserved key/,
    );
    assert.throws(
      () =>
        encodeCip68MetadataDatum({
          ...minimalMeta,
          extraEntries: [
            ["custom", pdInt(1)],
            ["custom", pdInt(2)],
          ],
        }),
      /Duplicate key in CIP-68 extraEntries/,
    );

    // Strict lowercase hex & Ada/NativeAsset consistency enforced on decode
    const badUpperVid = pdConstr(0, [
      pdMap([
        [pdBytes(utf8ToBytes("name")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("ticker")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("decimals")), pdInt(6)],
        [pdBytes(utf8ToBytes("description")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("logo")), pdBytes(utf8ToBytes("L"))],
        [pdBytes(utf8ToBytes("cvs_standard")), pdBytes(utf8ToBytes("CVS-3"))],
        [pdBytes(utf8ToBytes("vault_id")), pdBytes(utf8ToBytes("AA".repeat(28)))],
        [pdBytes(utf8ToBytes("underlying_policy")), pdBytes(utf8ToBytes(""))],
        [pdBytes(utf8ToBytes("underlying_name")), pdBytes(utf8ToBytes(""))],
        [pdBytes(utf8ToBytes("factory_policy")), pdBytes(utf8ToBytes(""))],
      ]),
      pdInt(1),
      pdConstr(0, []),
    ]);
    assert.throws(() => decodeCip68MetadataDatum(badUpperVid), /56 lowercase hex/);

    const badEmptyPolicyNonEmptyName = pdConstr(0, [
      pdMap([
        [pdBytes(utf8ToBytes("name")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("ticker")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("decimals")), pdInt(6)],
        [pdBytes(utf8ToBytes("description")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("logo")), pdBytes(utf8ToBytes("L"))],
        [pdBytes(utf8ToBytes("cvs_standard")), pdBytes(utf8ToBytes("CVS-3"))],
        [pdBytes(utf8ToBytes("vault_id")), pdBytes(utf8ToBytes(H_VID))],
        [pdBytes(utf8ToBytes("underlying_policy")), pdBytes(utf8ToBytes(""))],
        [pdBytes(utf8ToBytes("underlying_name")), pdBytes(utf8ToBytes("5553444d"))],
        [pdBytes(utf8ToBytes("factory_policy")), pdBytes(utf8ToBytes(""))],
      ]),
      pdInt(1),
      pdConstr(0, []),
    ]);
    assert.throws(() => decodeCip68MetadataDatum(badEmptyPolicyNonEmptyName), /56 lowercase hex/);

    // Duplicate key rejected on decode!
    const dup = pdConstr(0, [
      pdMap([
        [pdBytes(utf8ToBytes("name")), pdBytes(utf8ToBytes("A"))],
        [pdBytes(utf8ToBytes("name")), pdBytes(utf8ToBytes("B"))],
      ]),
      pdInt(1),
      pdConstr(0, []),
    ]);
    assert.throws(() => decodeCip68MetadataDatum(dup), /Duplicate CIP-68 metadata key/);
  });
});
