import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, PAUSE_STRATEGY, TOKEN_CONFIG_HEX, TOKEN_STATE_HEX,
  blake2b224Hex, blake2b256Hex, bytesToHex, concatBytes, hexToBytes, pdBytes, pdConstr, pdInt, pdList, utf8ToBytes,
  type Address, type ConfigDatum, type EpochState, type OutputReference, type PositionSlot, type StateDatum,
} from "@cvs/core";
import {
  applyPullOracleValuation, decodeManagedLogicRedeemer, decodeStateDatum, encodeManagedLogicRedeemer,
  encodeValuationEnvelope, hashPlutusScript, hashPlutusV2Script, hashPlutusV3Script, loadCvsBlueprint, moduleSetFromBlueprint,
  type Cip57Blueprint,
} from "@cvs/schemas";
import {
  BlazeTxAdapter, InMemoryMockTxAdapter, assembleSignedValuationEnvelope, assetKey,
  buildAllocateTx, buildCheckpointNavTx, buildHarvestTx, buildMode1AssetPriceEnvelope,
  buildMode1VovValuationEnvelope, buildRebalanceTx, buildUnwindTx, computeNetworkDomain,
  createBlazeCoreBridge, createMockEd25519Keypair, decodeConwayTransaction, decodePullOracleEvidence,
  encodeAssetForPreimage, encodeConwayTransaction, encodeMode2NavPreimage, encodeMode3NavPreimage,
  encodePullOracleEvidence, hashMode2NavClaim, hashMode3NavClaim, mkValue, shareAssetOf,
  signEd25519Raw, verifyEd25519Raw, verifySignedValuationEnvelope, verifySignedWitnessBinding,
  verifyWalletEffects, type EvaluatedTx, type GlobalReferenceScripts, type PortfolioNavClaim, type TxPlan, type Utxo,
} from "@cvs/tx";

const H_VAULT = "a0".repeat(28);
const H_STATE_GUARD = "a1".repeat(28);
const H_REQ_GUARD = "a2".repeat(28);
const H_CFG_GUARD = "a3".repeat(28);
const H_META_GUARD = "a4".repeat(28);
const H_LIFE = "a5".repeat(28);
const H_ADMIN_LOGIC = "a6".repeat(28);
const H_SYNC = "a7".repeat(28);
const H_BATCH = "a8".repeat(28);
const H_CLAIM = "a9".repeat(28);
const H_MANAGED = "aa".repeat(28);
const H_VALUATION = "ab".repeat(28);
const H_ADAPTER_A = "b1".repeat(28);
const H_ADAPTER_B = "b2".repeat(28);
const H_ADAPTER_EVIL = "be".repeat(28);
const H_QTOKEN_POL = "c1".repeat(28);
const H_LP_POL = "c2".repeat(28);
const H_USDM_POL = "d1".repeat(28);
const USDM_NAME = "5553444d";
const SLOT_1 = "11".repeat(32);
const SLOT_2 = "22".repeat(32);
const CONFIG_REF: OutputReference = { transactionId: "01".repeat(32), outputIndex: 0 };
const STATE_REF: OutputReference = { transactionId: "02".repeat(32), outputIndex: 0 };
const NET_DOMAIN = computeNetworkDomain(1); // Preprod

function mkAddr(vkh: string): Address {
  return { paymentCredential: { type: "VerificationKey", hash: vkh }, stakeCredential: null };
}

function mkScriptAddr(sh: string): Address {
  return { paymentCredential: { type: "Script", hash: sh }, stakeCredential: null };
}

function mkManagedFixture(
  managerVkh: string,
  adminVkh: string,
  feeRecipVkh: string,
  overrides: {
    readonly state?: Partial<StateDatum>;
    readonly managed?: Partial<NonNullable<StateDatum["managed"]>>;
    readonly fees?: StateDatum["fees"];
    readonly underlying?: ConfigDatum["terms"]["underlying"];
    readonly underlyingCip113?: ConfigDatum["terms"]["underlyingCip113"];
    readonly governance?: Partial<ConfigDatum["governance"]>;
    readonly maxNavDeviationBps?: bigint;
    readonly managementBps?: bigint;
    readonly performanceBps?: bigint;
    readonly stateExtraAssets?: Readonly<Record<string, bigint>>;
    readonly shareProfile?: ConfigDatum["terms"]["shareProfile"];
  } = {},
): { readonly config: ConfigDatum; readonly state: StateDatum; readonly stateUtxo: Utxo } {
  const underlying = overrides.underlying ?? { kind: "Ada" };
  const config: ConfigDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VAULT,
    factoryPolicy: null,
    seed: CONFIG_REF,
    configVersion: 1n,
    terms: {
      networkDomain: NET_DOMAIN,
      underlying,
      underlyingCip113: overrides.underlyingCip113 ?? null,
      shareProfile: overrides.shareProfile ?? { kind: "Cip68Default", label: "5641554c54" },
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: H_VALUATION,
        maxValuationAgeMs: 600_000n,
        maxNavDeviationBps: overrides.maxNavDeviationBps ?? 1_000n, // 10%
        allowedAdapters: [H_ADAPTER_A, H_ADAPTER_B],
      },
      stakeRef: null,
      virtualShares: 1_000_000n,
      virtualAssets: 1_000_000n,
      maxBacking: null,
      fees: {
        entryBps: 0n,
        exitBps: 0n,
        managementBps: overrides.managementBps ?? 200n,
        performanceBps: overrides.performanceBps ?? 1_000n,
        feeRecipient: mkAddr(feeRecipVkh),
      },
      settlers: { kind: "OpenAnySettler" },
      executionModes: 3,
      maxBatch: 8,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      epochDrainTimeoutMs: 86_400_000n,
      minPartialRemainder: 1n,
      descriptorHash: null,
    },
    modules: {
      stateGuard: H_STATE_GUARD,
      requestGuard: H_REQ_GUARD,
      claimScript: H_CLAIM,
      configGuard: H_CFG_GUARD,
      metadataGuard: H_META_GUARD,
      lifecycleLogic: H_LIFE,
      adminLogic: H_ADMIN_LOGIC,
      syncLogic: H_SYNC,
      batchLogic: H_BATCH,
      managedLogic: H_MANAGED,
      epochLogic: null,
    },
    governance: {
      admin: { kind: "Key", vkh: adminVkh },
      pauseAuthority: { kind: "Key", vkh: adminVkh },
      manager: { kind: "Key", vkh: managerVkh },
      metadataAuthority: null,
      timelockDelayMs: 60_000n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 1_000_000n,
      ...overrides.governance,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };

  const idleAssets = overrides.state?.idleAssets ?? 100_000_000n;
  const storageLovelace = overrides.state?.storageLovelace ?? 2_000_000n;
  const state: StateDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: H_VAULT,
    configVersion: 1n,
    sequence: 5n,
    idleAssets,
    economicSupply: 100_000_000n,
    storageLovelace,
    health: { kind: "Healthy" },
    pause: null,
    fees: overrides.fees !== undefined ? overrides.fees : {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: 1_700_000_000_000n,
      hwmNum: 101_000_000n,
      hwmDen: 101_000_000n,
    },
    managed: {
      strategyNonce: 0n,
      deployedValue: 0n,
      liabilities: 0n,
      navAnchorNum: 101_000_000n,
      navAnchorDen: 101_000_000n,
      positionSlots: [],
      ...overrides.managed,
    },
    epoch: null,
    ...overrides.state,
  };

  const assets: Record<string, bigint> = {
    [assetKey(H_VAULT, TOKEN_STATE_HEX)]: 1n,
    ...(overrides.stateExtraAssets ?? {}),
  };
  let lovelace = storageLovelace;
  if (underlying.kind === "Ada") {
    lovelace += idleAssets;
  } else {
    assets[assetKey(underlying.policy, underlying.name)] = idleAssets;
  }

  const stateUtxo: Utxo = {
    ref: STATE_REF,
    address: mkScriptAddr(H_STATE_GUARD),
    value: mkValue(lovelace, assets),
    datum: null,
    referenceScriptHash: null,
  };
  return { config, state, stateUtxo };
}

async function evalSignAndVerify(
  plan: TxPlan,
  keypairs: readonly Awaited<ReturnType<typeof createMockEd25519Keypair>>[],
  allowedSigners: readonly string[],
  allowedWithdrawZeroScripts: readonly string[],
  expectedMint: Readonly<Record<string, bigint>> = {},
) {
  const kp0 = keypairs[0]!;
  const collateral: Utxo = {
    ref: { transactionId: "ff".repeat(32), outputIndex: 0 },
    address: mkAddr(kp0.vkh),
    value: mkValue(5_000_000n),
    datum: null,
    referenceScriptHash: null,
  };
  const adapter = new InMemoryMockTxAdapter({
    utxos: [...plan.inputs, collateral],
    keypairs,
  });
  const evaluated = await adapter.buildAndEvaluate({
    ...plan,
    collateralInputs: [collateral],
    feeLovelace: 300_000n,
  });
  const approval = verifyWalletEffects(evaluated, {
    userCredentials: [{ type: "VerificationKey", hash: kp0.vkh }],
    allowedWithdrawZeroScripts,
    expectedMint,
    allowedSigners,
    managedLogicScriptHash: H_MANAGED,
    allowedAdapterScriptHashes: [H_ADAPTER_A, H_ADAPTER_B],
    valuationValidatorScriptHash: H_VALUATION,
  });
  const signed = await adapter.signTx(evaluated);
  await verifySignedWitnessBinding(approval, signed);
  return { evaluated, approval, signed };
}

// ============================================================================
// 1. Schemas Blueprint & UPLC Pull-Oracle Parameter Applier
// ============================================================================

describe("@cvs/schemas blueprint & pull_oracle_valuation applier", () => {
  // Minimal valid Plutus V3 1.1.0 FLAT script: version 1.1.0 + Error (0110) + filler (0001) -> 01010061, CBOR wrapped: 4401010061
  const MINI_SCRIPT = "4401010061";
  const MINI_HASH = hashPlutusV3Script(MINI_SCRIPT);
  const mkEntry = (title: string, paramCount = 0) => ({
    title,
    compiledCode: MINI_SCRIPT,
    hash: MINI_HASH,
    ...(paramCount > 0 ? { parameters: Array.from({ length: paramCount }, (_, i) => ({ title: `p${i}` })) } : {}),
  });
  const bp: Cip57Blueprint = {
    preamble: { title: "cvs-test", version: "3.0.0", plutusVersion: "v3" },
    validators: [
      mkEntry("state_guard.state_guard.spend"),
      mkEntry("request_guard.request_guard.spend"),
      mkEntry("claim_script.claim_script.spend"),
      mkEntry("config_guard.config_guard.spend"),
      mkEntry("metadata_guard.metadata_guard.spend"),
      mkEntry("lifecycle_logic.lifecycle_logic.withdraw"),
      mkEntry("admin_logic.admin_logic.withdraw"),
      mkEntry("sync_logic.sync_logic.withdraw"),
      mkEntry("batch_logic.batch_logic.withdraw"),
      mkEntry("managed_logic.managed_logic.withdraw"),
      mkEntry("pull_oracle_valuation.pull_oracle_valuation.withdraw", 2),
    ],
  };

  it("moduleSetFromBlueprint supports optional enableManaged with backward-compatible default", () => {
    const idx = loadCvsBlueprint(bp);
    assert.equal(moduleSetFromBlueprint(idx).managedLogic, null);
    assert.equal(moduleSetFromBlueprint(idx, { enableManaged: true }).managedLogic, MINI_HASH);
    assert.equal(
      moduleSetFromBlueprint(idx, { enableManaged: true, managedLogic: H_MANAGED }).managedLogic,
      H_MANAGED,
    );
    assert.equal(
      moduleSetFromBlueprint(idx, { enableManaged: false, managedLogic: null }).managedLogic,
      null,
    );
    assert.equal(moduleSetFromBlueprint(idx, { managedLogic: H_MANAGED }).managedLogic, H_MANAGED);
    // [L-3] Reject contradictory enableManaged vs managedLogic options
    assert.throws(
      () => moduleSetFromBlueprint(idx, { enableManaged: true, managedLogic: null }),
      /contradicts/,
    );
    assert.throws(
      () => moduleSetFromBlueprint(idx, { enableManaged: false, managedLogic: H_MANAGED }),
      /contradicts/,
    );
  });

  it("applyPullOracleValuation applies (threshold, committeePubKeys) and validates bounds", () => {
    const idx = loadCvsBlueprint(bp);
    const keys = ["11".repeat(32), "22".repeat(32), "33".repeat(32)];
    const applied = applyPullOracleValuation(idx, 2n, keys);
    assert.equal(applied.hash, hashPlutusV3Script(applied.compiledBytes));
    assert.notEqual(applied.hash, MINI_HASH);
    assert.throws(() => applyPullOracleValuation(idx, 0n, keys), /threshold must be >= 1/);
    assert.throws(() => applyPullOracleValuation(idx, 4n, keys), /committeePubKeys length/);
    assert.throws(() => applyPullOracleValuation(idx, 1n, ["deadbeef"]), /32 bytes/);
    // [M-1] Reject duplicate 32-byte committeePubKeys (including mixed case)
    assert.throws(
      () => applyPullOracleValuation(idx, 2n, ["aa".repeat(32), "AA".repeat(32)]),
      /duplicate committeePubKeys/i,
    );
  });
});

// ============================================================================
// 2. Valuation v2 Preimages, WebCrypto Ed25519 & Mode 1 VoV Helpers
// ============================================================================

describe("Valuation v2 preimages, Ed25519 committee signing & Mode 1 VoV", () => {
  it("computes exact networkDomain, Mode 2 (157B Ada) and Mode 3 (191B Ada) preimages", () => {
    const expected = blake2b256Hex(concatBytes([utf8ToBytes("CVS/NET/v3\0"), new Uint8Array([0, 0, 0, 1])]));
    assert.equal(computeNetworkDomain(1), expected);
    assert.equal(computeNetworkDomain(764824073).length, 64);
    assert.throws(() => computeNetworkDomain(-1), /uint32/);
    assert.throws(() => computeNetworkDomain(0x1_0000_0000n), /uint32/);

    assert.deepEqual(encodeAssetForPreimage({ kind: "Ada" }), new Uint8Array([0x00]));
    const natEnc = encodeAssetForPreimage({ kind: "NativeAsset", policy: H_USDM_POL, name: USDM_NAME });
    assert.equal(natEnc.length, 30 + 4);
    assert.equal(natEnc[0], 0x01);
    assert.equal(natEnc[29], 4);

    const claimM2: PortfolioNavClaim = {
      kind: "PortfolioNAV",
      vaultId: H_VAULT,
      denomAsset: { kind: "Ada" },
      basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
      validity: { validFrom: 1_000n, validTo: 61_000n },
      grossAssets: 50n,
      totalLiabilities: 80n,
      netEquity: -30n,
    };
    const preM2 = encodeMode2NavPreimage(NET_DOMAIN, claimM2);
    assert.equal(preM2.length, 157);
    assert.equal(bytesToHex(preM2.subarray(0, 15)), bytesToHex(utf8ToBytes("CVS/NAV/EXT/v3\0")));
    assert.equal(preM2[140], 0x01); // negative sign byte for s128be(-30n)
    assert.equal(preM2[156], 30);

    const claimM3: PortfolioNavClaim = {
      ...claimM2,
      basis: { kind: "EpochAttested", epochId: 3n, sealedSeq: 9n, strategyNonce: 7n },
      grossAssets: 100n,
      totalLiabilities: 20n,
      netEquity: 80n,
    };
    const preM3 = encodeMode3NavPreimage(NET_DOMAIN, claimM3);
    assert.equal(preM3.length, 191);
    assert.equal(bytesToHex(preM3.subarray(0, 17)), bytesToHex(utf8ToBytes("CVS/NAV/EPOCH/v3\0")));
    assert.equal(preM3[174], 0x00); // non-negative sign byte
    assert.equal(preM3[190], 80);
  });

  it("signs & verifies 2-of-3 Ed25519 committee envelopes (Mode 2 & Mode 3) and rejects tampering", async () => {
    const k0 = await createMockEd25519Keypair();
    const k1 = await createMockEd25519Keypair();
    const k2 = await createMockEd25519Keypair();
    const pubKeys = [k0.vkeyHex, k1.vkeyHex, k2.vkeyHex];

    // Also exercise signEd25519Raw with raw 32-byte seed
    const seed = new Uint8Array(32).fill(7);
    const rawSig = await signEd25519Raw(new Uint8Array(32).fill(9), seed);
    assert.equal(rawSig.length, 64);

    const claimM2: PortfolioNavClaim = {
      kind: "PortfolioNAV",
      vaultId: H_VAULT,
      denomAsset: { kind: "Ada" },
      basis: { kind: "StrategyNonceExternal", strategyNonce: 2n },
      validity: { validFrom: 1_700_000_000_000n, validTo: 1_700_000_300_000n },
      grossAssets: 55_000_000n,
      totalLiabilities: 5_000_000n,
      netEquity: 50_000_000n,
    };
    const claimM3: PortfolioNavClaim = {
      ...claimM2,
      basis: { kind: "EpochAttested", epochId: 1n, sealedSeq: 5n, strategyNonce: 2n },
    };

    // Pass signers out-of-order [2, 0] -> sorted ascending automatically
    const env = await assembleSignedValuationEnvelope({
      networkDomain: NET_DOMAIN,
      claims: [claimM2, claimM3],
      signers: [
        { signerIndex: 2, sign: (d) => k2.sign(d) },
        { signerIndex: 0, sign: (d) => k0.sign(d) },
      ],
    });
    const decodedEv = decodePullOracleEvidence(env.evidence);
    assert.deepEqual(decodedEv[0]!.map((s) => s.signerIndex), [0, 2]);
    await verifySignedValuationEnvelope({ envelope: env, networkDomain: NET_DOMAIN, committeePubKeys: pubKeys, threshold: 2 });

    // Direct verifyEd25519Raw check
    assert.equal(
      await verifyEd25519Raw(hexToBytes(k0.vkeyHex), hexToBytes(decodedEv[0]![0]!.signatureHex), hashMode2NavClaim(NET_DOMAIN, claimM2)),
      true,
    );
    assert.equal(
      await verifyEd25519Raw(hexToBytes(k2.vkeyHex), hexToBytes(decodedEv[1]![1]!.signatureHex), hashMode3NavClaim(NET_DOMAIN, claimM3)),
      true,
    );

    // Reject duplicate signers
    await assert.rejects(
      assembleSignedValuationEnvelope({
        networkDomain: NET_DOMAIN,
        claims: [claimM2],
        signers: [{ signerIndex: 1, sign: (d) => k1.sign(d) }, { signerIndex: 1, sign: (d) => k1.sign(d) }],
      }),
      /Duplicate signerIndex/,
    );
    assert.throws(
      () => encodePullOracleEvidence([[{ signerIndex: 2, signatureHex: "aa".repeat(64) }, { signerIndex: 1, signatureHex: "bb".repeat(64) }]]),
      /strictly ascending/,
    );
    // Reject below threshold
    await assert.rejects(
      verifySignedValuationEnvelope({ envelope: env, networkDomain: NET_DOMAIN, committeePubKeys: pubKeys, threshold: 3 }),
      /below threshold/,
    );
    // Reject wrong network domain (anti-testnet-replay)
    await assert.rejects(
      verifySignedValuationEnvelope({ envelope: env, networkDomain: computeNetworkDomain(764824073), committeePubKeys: pubKeys, threshold: 2 }),
      /invalid Ed25519 signature/,
    );
    // Reject tampered claim
    const tampered = { ...env, claims: [{ ...claimM2, grossAssets: 56_000_000n, netEquity: 51_000_000n }, claimM3] };
    await assert.rejects(
      verifySignedValuationEnvelope({ envelope: tampered, networkDomain: NET_DOMAIN, committeePubKeys: pubKeys, threshold: 2 }),
      /invalid Ed25519 signature/,
    );
    // Reject corrupted signature byte
    const badSigHex = (decodedEv[0]![0]!.signatureHex.startsWith("00") ? "ff" : "00") + decodedEv[0]![0]!.signatureHex.slice(2);
    const badEnv = {
      ...env,
      evidence: encodePullOracleEvidence([
        [{ signerIndex: 0, signatureHex: badSigHex }, decodedEv[0]![1]!],
        decodedEv[1]!,
      ]),
    };
    await assert.rejects(
      verifySignedValuationEnvelope({ envelope: badEnv, networkDomain: NET_DOMAIN, committeePubKeys: pubKeys, threshold: 2 }),
      /invalid Ed25519 signature/,
    );

    // [M-1] Reject duplicate committeePubKeys in verifySignedValuationEnvelope (including mixed case)
    await assert.rejects(
      verifySignedValuationEnvelope({
        envelope: env,
        networkDomain: NET_DOMAIN,
        committeePubKeys: [k0.vkeyHex, k0.vkeyHex.toUpperCase(), k2.vkeyHex],
        threshold: 2,
      }),
      /Duplicate committeePubKeys/i,
    );

    // Mode 1 AssetPrice + VoV envelopes ([M-5] strict validation)
    const validApClaim = {
      kind: "AssetPrice" as const,
      marketId: { kind: "NativeAsset" as const, policy: H_VAULT, name: TOKEN_STATE_HEX },
      subjectAsset: { kind: "NativeAsset" as const, policy: H_QTOKEN_POL, name: "7141" },
      denomAsset: { kind: "Ada" as const },
      validity: { validFrom: 10n, validTo: 20n },
      assertions: [{ kind: "PreviewRedeem" as const, sharesIn: 100n, netOut: 105n }],
    };
    const apEnv = buildMode1AssetPriceEnvelope([validApClaim]);
    assert.equal(apEnv.evidence.kind, "list");
    // [M-5] AssetPrice validation: duplicate (kind, input), bad posix_ms, validFrom >= validTo
    assert.throws(
      () =>
        buildMode1AssetPriceEnvelope([
          {
            ...validApClaim,
            assertions: [
              { kind: "PreviewRedeem", sharesIn: 100n, netOut: 105n },
              { kind: "PreviewRedeem", sharesIn: 100n, netOut: 106n },
            ],
          },
        ]),
      /duplicate assertion/,
    );
    assert.throws(
      () => buildMode1AssetPriceEnvelope([{ ...validApClaim, validity: { validFrom: -1n, validTo: 20n } }]),
      /posix_ms/,
    );
    assert.throws(
      () => buildMode1AssetPriceEnvelope([{ ...validApClaim, validity: { validFrom: 20n, validTo: 20n } }]),
      /validFrom < validTo/,
    );

    const validVovClaim: PortfolioNavClaim = {
      kind: "PortfolioNAV",
      vaultId: H_VAULT,
      denomAsset: { kind: "Ada" },
      basis: { kind: "OnChainSnapshot", stateRef: STATE_REF },
      validity: { validFrom: 1_700_000_000_000n, validTo: 1_700_000_300_000n },
      grossAssets: 55_000_000n,
      totalLiabilities: 0n,
      netEquity: 55_000_000n,
    };
    const vovEnv = buildMode1VovValuationEnvelope({
      claims: [validApClaim, validVovClaim],
      childVaultIdsPerClaim: [[], [H_QTOKEN_POL]],
    });
    assert.equal(vovEnv.evidence.kind, "list");

    // [M-5] Mode 1 VoV validation failures
    assert.throws(
      () => buildMode1VovValuationEnvelope({ claims: [claimM2], childVaultIdsPerClaim: [[H_QTOKEN_POL]] }),
      /OnChainSnapshot/,
    );
    assert.throws(
      () =>
        buildMode1VovValuationEnvelope({
          claims: [{ ...validVovClaim, totalLiabilities: 1n, netEquity: 54_999_999n }],
          childVaultIdsPerClaim: [[H_QTOKEN_POL]],
        }),
      /totalLiabilities === 0n/,
    );
    assert.throws(
      () => buildMode1VovValuationEnvelope({ claims: [validApClaim], childVaultIdsPerClaim: [[H_QTOKEN_POL]] }),
      /empty childVaultIds/,
    );
    assert.throws(
      () => buildMode1VovValuationEnvelope({ claims: [validVovClaim], childVaultIdsPerClaim: [[H_VAULT]] }),
      /self-referencing/,
    );
    assert.throws(
      () =>
        buildMode1VovValuationEnvelope({
          claims: [validVovClaim],
          childVaultIdsPerClaim: [[H_QTOKEN_POL, H_QTOKEN_POL.toUpperCase()]],
        }),
      /duplicate childVaultId/,
    );
    assert.throws(
      () =>
        buildMode1VovValuationEnvelope({
          claims: [validVovClaim],
          childVaultIdsPerClaim: [Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(2, "0").repeat(28))],
        }),
      /exceeds max 16/,
    );

    // [M-4] GlobalReferenceScripts includes cvsVaultPricer
    const gRefs: GlobalReferenceScripts = { managedLogic: CONFIG_REF, cvsVaultPricer: STATE_REF };
    assert.equal(gRefs.cvsVaultPricer, STATE_REF);
  });

  it("[A-H-1] rejects Ed25519 small-order torsion, non-canonical encodings, and invalid lengths across verifyEd25519Raw, envelopes, and witness binding", async () => {
    const msg = new Uint8Array(32).fill(0x42);
    const zeroKeyHex = "00".repeat(32);
    const zeroSigHex = "00".repeat(64);
    const identityPointHex = `01${"00".repeat(31)}`;
    const identitySigHex = `${identityPointHex}${"00".repeat(32)}`;
    const order2TorsionKeyHex = `ec${"ff".repeat(30)}7f`;
    const nonCanonicalYGePKeyHex = `ed${"ff".repeat(30)}7f`;

    // 1. Direct verifyEd25519Raw must return false (never throw) for torsion/non-canonical/malformed inputs
    assert.equal(await verifyEd25519Raw(hexToBytes(zeroKeyHex), hexToBytes(zeroSigHex), msg), false);
    assert.equal(
      await verifyEd25519Raw(hexToBytes(identityPointHex), hexToBytes(identitySigHex), msg),
      false,
    );
    assert.equal(
      await verifyEd25519Raw(hexToBytes(order2TorsionKeyHex), hexToBytes(zeroSigHex), msg),
      false,
    );
    assert.equal(
      await verifyEd25519Raw(hexToBytes(nonCanonicalYGePKeyHex), hexToBytes(zeroSigHex), msg),
      false,
    );

    const validKp = await createMockEd25519Keypair();
    const validKeyBytes = hexToBytes(validKp.vkeyHex);
    const validSigBytes = await validKp.sign(msg);
    assert.equal(await verifyEd25519Raw(validKeyBytes, validSigBytes, msg), true);

    // Invalid key/signature byte lengths (31B, 33B, 63B, 65B) must return false without throwing
    assert.equal(await verifyEd25519Raw(new Uint8Array(31), validSigBytes, msg), false);
    assert.equal(await verifyEd25519Raw(new Uint8Array(33), validSigBytes, msg), false);
    assert.equal(await verifyEd25519Raw(validKeyBytes, new Uint8Array(63), msg), false);
    assert.equal(await verifyEd25519Raw(validKeyBytes, new Uint8Array(65), msg), false);

    // 2. verifySignedValuationEnvelope rejects all-zero & identity-point torsion committee signatures
    const claim: PortfolioNavClaim = {
      kind: "PortfolioNAV",
      vaultId: H_VAULT,
      denomAsset: { kind: "Ada" },
      basis: { kind: "StrategyNonceExternal", strategyNonce: 1n },
      validity: { validFrom: 1_700_000_000_000n, validTo: 1_700_000_300_000n },
      grossAssets: 50_000_000n,
      totalLiabilities: 0n,
      netEquity: 50_000_000n,
    };
    const zeroEnvelope = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [claim],
      evidence: encodePullOracleEvidence([[{ signerIndex: 0, signatureHex: zeroSigHex }]]),
    };
    await assert.rejects(
      verifySignedValuationEnvelope({
        envelope: zeroEnvelope,
        networkDomain: NET_DOMAIN,
        committeePubKeys: [zeroKeyHex],
        threshold: 1,
      }),
      /invalid Ed25519 signature/,
    );
    const identityEnvelope = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [claim],
      evidence: encodePullOracleEvidence([[{ signerIndex: 0, signatureHex: identitySigHex }]]),
    };
    await assert.rejects(
      verifySignedValuationEnvelope({
        envelope: identityEnvelope,
        networkDomain: NET_DOMAIN,
        committeePubKeys: [identityPointHex],
        threshold: 1,
      }),
      /invalid Ed25519 signature/,
    );

    // 3. verifySignedWitnessBinding rejects witnesses signed with all-zero or identity-point torsion keys
    for (const [vkeyHex, signatureHex] of [
      [zeroKeyHex, zeroSigHex],
      [identityPointHex, identitySigHex],
    ] as const) {
      const vkh = blake2b224Hex(hexToBytes(vkeyHex));
      const inp: Utxo = {
        ref: { transactionId: "ee".repeat(32), outputIndex: 0 },
        address: mkAddr(vkh),
        value: mkValue(5_000_000n),
        datum: null,
        referenceScriptHash: null,
      };
      const body = {
        networkId: 0 as const,
        inputs: [inp.ref],
        outputs: [
          {
            address: mkAddr(vkh),
            value: mkValue(4_700_000n),
            datum: null,
            referenceScriptHash: null,
          },
        ],
        feeLovelace: 300_000n,
        requiredSigners: [vkh],
      };
      const unsignedEnc = encodeConwayTransaction({ body, witnessSet: {} });
      const plan: TxPlan = {
        intent: "TorsionWitnessRejectTest",
        inputs: [inp],
        referenceInputs: [],
        outputs: [
          {
            address: mkAddr(vkh),
            value: mkValue(4_700_000n),
            datum: null,
            referenceScriptHash: null,
          },
        ],
        mints: [],
        withdrawals: [],
        certificates: [],
        spendRedeemers: [],
        requiredSigners: [vkh],
        validityRange: { validFrom: null, validTo: null },
        auxiliaryData: null,
        collateralInputs: [],
        collateralReturn: null,
        totalCollateral: null,
        feeLovelace: 300_000n,
        votingProcedures: [],
        proposalProcedures: [],
        donationLovelace: 0n,
      };
      const evaluated: EvaluatedTx = {
        plan,
        txHex: unsignedEnc.txHex,
        txBodyHex: unsignedEnc.txBodyHex,
        txBodyHash: unsignedEnc.txBodyHash,
        feeLovelace: 300_000n,
        exUnits: {},
        sortedInputs: [inp],
        resolvedCollateralInputs: [],
        indexedSpendRedeemers: [],
      };
      const approval = verifyWalletEffects(evaluated, {
        userCredentials: [{ type: "VerificationKey", hash: vkh }],
        expectedMint: {},
        allowedSigners: [vkh],
      });
      const forgedEnc = encodeConwayTransaction({
        body,
        witnessSet: { vkeyWitnesses: [{ vkeyHex, signatureHex }] },
      });
      await assert.rejects(
        verifySignedWitnessBinding(approval, {
          evaluated,
          txHex: forgedEnc.txHex,
          vkeyWitnesses: [{ vkeyHex, signatureHex }],
        }),
        /invalid Ed25519 signature/,
      );
    }
  });
});

// ============================================================================
// 3. All 5 Managed Builders End-to-End via Conway Verifier
// ============================================================================

describe("Managed vault builders (Allocate, Unwind, Harvest, Rebalance, CheckpointNAV)", () => {
  it("Allocate, Unwind (4 transitions + permissionless post-deadline), Harvest (both modes), Rebalance (single & cross-adapter)", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const qKey = assetKey(H_QTOKEN_POL, "7141");
    const lpKey = assetKey(H_LP_POL, "6c70");
    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh);

    // 1. Allocate Tier-2 slot + addedStorageLovelace + Tier-1 receipt delta
    const slot1: PositionSlot = {
      slotId: SLOT_1,
      adapterHash: H_ADAPTER_A,
      deployedPrincipal: 40_000_000n,
      deadlinePosixMs: 1_700_001_000_000n,
    };
    const allocPlan = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 40_000_000n, newSlot: slot1,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A), addedStorageLovelace: 500_000n,
      stateReceiptDelta: { [qKey]: 1000n },
      txLower: 1_700_000_000_000n, txUpper: 1_700_000_100_000n,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const allocState = decodeStateDatum(allocPlan.outputs[0]!.datum!);
    assert.equal(allocState.idleAssets, 60_000_000n);
    assert.equal(allocState.storageLovelace, 2_500_000n);
    assert.equal(allocState.managed!.strategyNonce, 1n);
    assert.equal(allocState.managed!.deployedValue, 40_000_000n);
    assert.equal(allocState.managed!.positionSlots.length, 1);
    assert.equal(allocPlan.outputs[0]!.value.assets[qKey], 1000n);
    await evalSignAndVerify(allocPlan, [mgr], [mgr.vkh], [H_MANAGED, H_ADAPTER_A]);

    // Reject disallowed adapter & PAUSE_STRATEGY
    assert.throws(() => buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state, adapterHash: H_ADAPTER_EVIL,
      amount: 10_000_000n, adapterOutputAddress: mkScriptAddr(H_ADAPTER_EVIL),
    }), /not in allowedAdapters/);
    assert.throws(() => buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo,
      state: { ...state, pause: { flags: PAUSE_STRATEGY, expiresAt: 1_700_005_000_000n } },
      adapterHash: H_ADAPTER_A, amount: 10_000_000n, adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      txLower: 1_700_000_000_000n,
    }), /PAUSE_STRATEGY/);

    // 2a. Unwind partial slot reduction (Some(sid), Some(upd))
    const stateWithSlot: StateDatum = { ...allocState, sequence: 6n };
    const uSlot: Utxo = { ...stateUtxo, value: allocPlan.outputs[0]!.value };
    const unwindPartial = buildUnwindTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot, state: stateWithSlot,
      adapterHash: H_ADAPTER_A, returnedAssets: 15_000_000n,
      closedSlotId: SLOT_1, newOrUpdatedSlot: { ...slot1, deployedPrincipal: 25_000_000n },
      txLower: 1_700_000_200_000n, txUpper: 1_700_000_300_000n,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stPartial = decodeStateDatum(unwindPartial.outputs[0]!.datum!);
    assert.equal(stPartial.managed!.deployedValue, 25_000_000n);
    assert.equal(stPartial.managed!.positionSlots[0]!.deployedPrincipal, 25_000_000n);
    await evalSignAndVerify(unwindPartial, [mgr], [mgr.vkh], [H_MANAGED, H_ADAPTER_A]);

    // 2b. Unwind permissionless post-deadline recovery (PAUSE_STRATEGY set, NO manager auth, 0 returnedAssets, Insolvent!)
    const pausedInsolvent: StateDatum = {
      ...stateWithSlot,
      health: { kind: "Insolvent" },
      pause: { flags: PAUSE_STRATEGY, expiresAt: 1_700_009_000_000n },
    };
    const unwindPerm = buildUnwindTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot, state: pausedInsolvent,
      adapterHash: H_ADAPTER_A, returnedAssets: 0n, closedSlotId: SLOT_1, newOrUpdatedSlot: null,
      txLower: 1_700_001_000_000n, txUpper: 1_700_001_100_000n,
    });
    assert.equal(decodeStateDatum(unwindPerm.outputs[0]!.datum!).managed!.positionSlots.length, 0);
    assert.equal(unwindPerm.requiredSigners.length, 0);

    // 2c. Unwind Tier-1 -> Tier-2 async withdraw order (None, Some(newS)) under Impaired
    const unwindT1ToT2 = buildUnwindTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot,
      state: { ...stateWithSlot, health: { kind: "Impaired" } },
      adapterHash: H_ADAPTER_B, returnedAssets: 0n,
      newOrUpdatedSlot: { slotId: SLOT_2, adapterHash: H_ADAPTER_B, deployedPrincipal: 10_000_000n, deadlinePosixMs: null },
      stateReceiptDelta: { [qKey]: -500n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(decodeStateDatum(unwindT1ToT2.outputs[0]!.datum!).managed!.positionSlots.length, 2);

    // 2d. Unwind Tier-1 atomic (None, None) with profit -> negative deployedValue preserved (never clamped!)
    const unwindAtomic = buildUnwindTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot, state: stateWithSlot,
      adapterHash: H_ADAPTER_A, returnedAssets: 45_000_000n,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(decodeStateDatum(unwindAtomic.outputs[0]!.datum!).managed!.deployedValue, -5_000_000n);

    // 3. Harvest isNewYield=true (preserves anchor when deployedValue != 0; updates anchor when deployedValue == 0 && liabilities == 0 && Healthy) & isNewYield=false (decrements deployedValue)
    const harvNew = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot, state: stateWithSlot,
      adapterHash: H_ADAPTER_A, harvestedAssets: 5_000_000n, isNewYield: true,
      stakingRewardWithdrawal: { credential: { type: "Script", hash: H_ADAPTER_B }, lovelace: 5_000_000n, redeemer: pdConstr(0, []) },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stHarvNew = decodeStateDatum(harvNew.outputs[0]!.datum!);
    assert.equal(stHarvNew.managed!.deployedValue, 40_000_000n);
    assert.equal(stHarvNew.managed!.navAnchorNum, stateWithSlot.managed!.navAnchorNum); // deployedValue != 0 -> preserved
    assert.equal(stHarvNew.managed!.navAnchorDen, stateWithSlot.managed!.navAnchorDen);

    // 100%-cash Healthy harvest (deployedValue == 0 && liabilities == 0) DOES advance navAnchor
    const harvCashNew = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, harvestedAssets: 5_000_000n, isNewYield: true,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stHarvCashNew = decodeStateDatum(harvCashNew.outputs[0]!.datum!);
    assert.equal(stHarvCashNew.managed!.deployedValue, 0n);
    assert.equal(stHarvCashNew.managed!.navAnchorNum, 106_000_000n); // idle 105M + va 1M
    assert.equal(stHarvCashNew.managed!.navAnchorDen, 101_000_000n); // supply 100M + vs 1M

    const harvOld = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot, state: stateWithSlot,
      adapterHash: H_ADAPTER_A, harvestedAssets: 5_000_000n, isNewYield: false,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stHarvOld = decodeStateDatum(harvOld.outputs[0]!.datum!);
    assert.equal(stHarvOld.managed!.deployedValue, 35_000_000n);
    assert.equal(stHarvOld.managed!.navAnchorNum, stateWithSlot.managed!.navAnchorNum);

    // 4. Rebalance cross-adapter migration (adapterA -> adapterB + receipt swap)
    const rebalPlan = buildRebalanceTx({
      config, configRef: CONFIG_REF, stateUtxo: uSlot, state: stateWithSlot,
      adapterHash: H_ADAPTER_A, closedSlotId: SLOT_1,
      newSlot: { slotId: SLOT_2, adapterHash: H_ADAPTER_B, deployedPrincipal: 40_000_000n, deadlinePosixMs: null },
      stateReceiptDelta: { [qKey]: -1000n, [lpKey]: 500n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stRebal = decodeStateDatum(rebalPlan.outputs[0]!.datum!);
    assert.equal(stRebal.idleAssets, stateWithSlot.idleAssets);
    assert.equal(stRebal.managed!.positionSlots[0]!.adapterHash, H_ADAPTER_B);
    assert.equal(rebalPlan.outputs[0]!.value.assets[lpKey], 500n);
    assert.equal(rebalPlan.outputs[0]!.value.assets[qKey], undefined);
    await evalSignAndVerify(rebalPlan, [mgr], [mgr.vkh], [H_MANAGED, H_ADAPTER_A, H_ADAPTER_B]);
  });

  it("CheckpointNAV: routine, ClaimUnderlying, ClaimFeeShares, CB Impaired, CB_EXEMPT, Insolvent, Mode 3 EpochAttested", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const ora = await createMockEd25519Keypair();
    const t0 = 1_700_000_000_000n;
    const t1 = t0 + 100_000n;
    const t2 = t1 + 100_000n;

    const mkNav = async (gross: bigint, liab: bigint, basis: PortfolioNavClaim["basis"]) => {
      const claim: PortfolioNavClaim = {
        kind: "PortfolioNAV", vaultId: H_VAULT, denomAsset: { kind: "Ada" }, basis,
        validity: { validFrom: t1, validTo: t1 + 200_000n },
        grossAssets: gross, totalLiabilities: liab, netEquity: gross - liab,
      };
      if (basis.kind === "OnChainSnapshot") {
        return { envelope: { magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, claims: [claim], evidence: pdList([pdList([])]) } };
      }
      return {
        envelope: await assembleSignedValuationEnvelope({
          networkDomain: NET_DOMAIN, claims: [claim], signers: [{ signerIndex: 0, sign: (d) => ora.sign(d) }],
        }),
      };
    };

    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 50_000_000n },
      managed: { strategyNonce: 3n, deployedValue: 50_000_000n },
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: t0, hwmNum: 101_000_000n, hwmDen: 101_000_000n },
    });

    // A. Routine + ClaimUnderlying (Mode 2)
    const navRoutine = await mkNav(55_000_000n, 0n, { kind: "StrategyNonceExternal", strategyNonce: 3n });
    const cpCash = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state, valuation: navRoutine,
      txLower: t1, txUpper: t2, feeClaim: { mode: "ClaimUnderlying", amount: 2_000_000n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stCash = decodeStateDatum(cpCash.outputs[0]!.datum!);
    assert.equal(stCash.managed!.strategyNonce, 3n); // +0!
    assert.equal(stCash.idleAssets, 48_000_000n);
    assert.equal(cpCash.outputs.length, 2);
    await evalSignAndVerify(cpCash, [mgr], [mgr.vkh], [H_MANAGED, H_VALUATION]);

    // B. Routine + ClaimFeeShares (Mode 2, mints shares + HWM ratchet!)
    const cpShares = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state, valuation: navRoutine,
      txLower: t1, txUpper: t2, feeClaim: { mode: "ClaimFeeShares", amount: 3_000_000n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stShares = decodeStateDatum(cpShares.outputs[0]!.datum!);
    const mintedShares = stShares.economicSupply - state.economicSupply;
    assert.ok(mintedShares > 0n);
    const shareAsset = shareAssetOf(H_VAULT, config.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    await evalSignAndVerify(
      cpShares, [mgr], [mgr.vkh], [H_MANAGED, H_VALUATION],
      { [assetKey(shareAsset.policy, shareAsset.name)]: mintedShares },
    );

    // C. Circuit-Breaker Trip (Healthy -> Impaired, permissionless! [F-02] preserves deployedValue & liabilities!)
    const navCrash = await mkNav(20_000_000n, 5_000_000n, { kind: "StrategyNonceExternal", strategyNonce: 3n });
    const cpCb = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state, valuation: navCrash, txLower: t1, txUpper: t2,
    });
    const stCb = decodeStateDatum(cpCb.outputs[0]!.datum!);
    assert.equal(stCb.health.kind, "Impaired");
    assert.deepEqual(stCb.fees, state.fees);
    assert.equal(stCb.managed!.deployedValue, state.managed!.deployedValue);
    assert.equal(stCb.managed!.liabilities, state.managed!.liabilities);
    assert.equal(stCb.managed!.navAnchorNum, state.managed!.navAnchorNum);
    assert.equal(stCb.managed!.navAnchorDen, state.managed!.navAnchorDen);

    // D. CB_EXEMPT via admin co-auth stays Healthy
    const cpAdmExempt = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state, valuation: navCrash, txLower: t1, txUpper: t2,
      auth: { kind: "Key", vkh: adm.vkh },
    });
    assert.equal(decodeStateDatum(cpAdmExempt.outputs[0]!.datum!).health.kind, "Healthy");

    // E. CB_EXEMPT via 100%-cash realized profit (deployed=0, liab=0, e0=idleAssets > anchor) stays Healthy!
    const cashFix = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 150_000_000n },
      managed: { strategyNonce: 3n, deployedValue: -50_000_000n, navAnchorNum: 101_000_000n, navAnchorDen: 101_000_000n },
      fees: null,
    });
    const navCashProfit = await mkNav(0n, 0n, { kind: "StrategyNonceExternal", strategyNonce: 3n });
    const cpCashProfit = buildCheckpointNavTx({
      config: cashFix.config, configRef: CONFIG_REF, stateUtxo: cashFix.stateUtxo, state: cashFix.state,
      valuation: navCashProfit, txLower: t1, txUpper: t2, auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(decodeStateDatum(cpCashProfit.outputs[0]!.datum!).health.kind, "Healthy");

    // F. Insolvency transition resets owedFees & feeMgmtRem (Healthy -> Insolvent & Closing(false) -> Closing(true))
    const navInsolv = await mkNav(0n, 60_000_000n, { kind: "StrategyNonceExternal", strategyNonce: 3n });
    const cpInsolv = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state, valuation: navInsolv, txLower: t1, txUpper: t2,
    });
    const stInsolv = decodeStateDatum(cpInsolv.outputs[0]!.datum!);
    assert.equal(stInsolv.health.kind, "Insolvent");
    assert.equal(stInsolv.fees!.owedFees, 0n);
    assert.equal(stInsolv.fees!.feeMgmtRem, 0n);

    const cpClosingInsolv = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo,
      state: { ...state, health: { kind: "Closing", closeAfter: t2 + 10_000n, insolvent: false } },
      valuation: navInsolv, txLower: t1, txUpper: t2,
    });
    assert.deepEqual(decodeStateDatum(cpClosingInsolv.outputs[0]!.datum!).health, {
      kind: "Closing", closeAfter: t2 + 10_000n, insolvent: true,
    });

    // G. Mode 3 EpochAttested during EpochRealizing (and blocked during EpochReady!)
    const realizingEp: EpochState = {
      epochId: 2n, phase: "EpochRealizing", sealedAt: t0, sealedSequence: 5n, readyAt: null,
      lockedEpochX: 0n, lockedEpochY: 0n, totalSealedDeposits: 0n, totalSealedRedemptions: 10n,
      realizedExitLiquidity: 0n, fillNumerator: 0n, fillDenominator: 1n, settledDeposits: 0n, settledRedemptions: 0n,
    };
    const navM3 = await mkNav(52_000_000n, 0n, { kind: "EpochAttested", epochId: 2n, sealedSeq: 5n, strategyNonce: 3n });
    const cpM3 = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state: { ...state, epoch: realizingEp },
      valuation: navM3, txLower: t1, txUpper: t2, auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(decodeStateDatum(cpM3.outputs[0]!.datum!).managed!.deployedValue, 52_000_000n);
    assert.throws(() => buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state: { ...state, epoch: { ...realizingEp, phase: "EpochReady" } },
      valuation: navM3, txLower: t1, txUpper: t2,
    }), /EpochReady/);

    // H. Mode 1 OnChainSnapshot computes deployedNext = grossAssets - idleAssets
    const navM1 = await mkNav(102_000_000n, 0n, { kind: "OnChainSnapshot", stateRef: STATE_REF });
    const cpM1 = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state, valuation: navM1,
      txLower: t1, txUpper: t2, auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(decodeStateDatum(cpM1.outputs[0]!.datum!).managed!.deployedValue, 52_000_000n);

    // I. CIP-113 ClaimFeeShares wires sharePolicy mint + issuance_logic withdraw-zero!
    const H_PLB = "e1".repeat(28);
    const H_PLG = "e2".repeat(28);
    const H_SH_POL = "e3".repeat(28);
    const H_ISS_LOGIC = "e4".repeat(28);
    const H_XFER_VAL = "e5".repeat(28);
    const cip113Fix = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 50_000_000n },
      managed: { strategyNonce: 3n, deployedValue: 50_000_000n },
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: t0, hwmNum: 101_000_000n, hwmDen: 101_000_000n },
      shareProfile: {
        kind: "Cip113Programmable",
        label: "5641554c54",
        sharePolicy: H_SH_POL,
        protocol: { programmableLogicBase: H_PLB, programmableLogicGlobal: H_PLG, protocolParamsPolicy: "e6".repeat(28), registryPolicy: "e7".repeat(28) },
        issuanceLogic: H_ISS_LOGIC,
        transferValidator: H_XFER_VAL,
        thirdPartyValidator: null,
      },
    });
    const cpCip113Shares = buildCheckpointNavTx({
      config: cip113Fix.config, configRef: CONFIG_REF, stateUtxo: cip113Fix.stateUtxo, state: cip113Fix.state,
      valuation: navRoutine, txLower: t1, txUpper: t2,
      feeClaim: { mode: "ClaimFeeShares", amount: 2_000_000n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(cpCip113Shares.mints[0]!.policy, H_SH_POL);
    assert.ok(cpCip113Shares.withdrawals.some((w) => w.credential.type === "Script" && w.credential.hash === H_ISS_LOGIC));
    const cip113ShareAsset = shareAssetOf(H_VAULT, cip113Fix.config.terms.shareProfile);
    assert.equal(cip113ShareAsset.kind, "NativeAsset");
    const cip113Minted = decodeStateDatum(cpCip113Shares.outputs[0]!.datum!).economicSupply - cip113Fix.state.economicSupply;
    await evalSignAndVerify(
      cpCip113Shares, [mgr], [mgr.vkh], [H_MANAGED, H_VALUATION, H_ISS_LOGIC],
      { [assetKey(cip113ShareAsset.policy, cip113ShareAsset.name)]: cip113Minted },
    );
  });
});

// ============================================================================
// 4. Conway Verifier Defense-in-Depth Tamper Rejection Tests
// ============================================================================

describe("Conway verifier defense-in-depth (managed_logic & ValuationEnvelope)", () => {
  function tamperRedeemer(
    evaluated: EvaluatedTx,
    mutator: (
      redeemers: {
        tag: "spend" | "mint" | "cert" | "withdraw";
        index: number;
        data: any;
        exUnits: { mem: bigint; steps: bigint };
      }[],
      body: any,
    ) => void,
  ): EvaluatedTx {
    const dec = decodeConwayTransaction(hexToBytes(evaluated.txHex));
    const redeemers = dec.witnessSet.redeemers.map((r) => ({
      tag: r.tag as "spend" | "mint" | "cert" | "withdraw",
      index: r.index,
      data: r.data,
      exUnits: r.exUnits,
    }));
    const body = { ...dec.body, withdrawals: [...dec.body.withdrawals] };
    mutator(redeemers, body);
    const mintsByPolicy = new Map<string, Record<string, bigint>>();
    for (const [k, qty] of Object.entries(body.mint)) {
      const dot = k.indexOf(".");
      const pol = k.slice(0, dot);
      const nameHex = k.slice(dot + 1);
      const rec = mintsByPolicy.get(pol) ?? {};
      rec[nameHex] = qty;
      mintsByPolicy.set(pol, rec);
    }
    const reEncoded = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: body.inputs,
        referenceInputs: body.referenceInputs,
        outputs: body.outputs.map((o) => ({
          address: o.address,
          value: o.value,
          datum: o.inlineDatum,
        })),
        feeLovelace: body.feeLovelace,
        validityIntervalStart: body.validityIntervalStart,
        ttl: body.ttl,
        mints: [...mintsByPolicy.entries()].map(([policy, tokens]) => ({ policy, tokens })),
        withdrawals: body.withdrawals,
        requiredSigners: body.requiredSigners,
        collateralInputs: body.collateralInputs,
        collateralReturn: null,
        totalCollateral: body.totalCollateral,
        certificates: [],
        votingProcedures: [],
        proposalProcedures: [],
        donationLovelace: 0n,
      },
      witnessSet: { redeemers },
    });
    return { ...evaluated, txHex: reEncoded.txHex, txBodyHex: reEncoded.txBodyHex, txBodyHash: reEncoded.txBodyHash };
  }

  it("rejects non-allowlisted adapter, missing adapter withdrawal, Allocate adapterOutput === stateOutput, and bad ValuationEnvelope", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh);
    const allocPlan = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 20_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const { evaluated } = await evalSignAndVerify(allocPlan, [mgr], [mgr.vkh], [H_MANAGED, H_ADAPTER_A]);
    const baseCtx = {
      userCredentials: [{ type: "VerificationKey" as const, hash: mgr.vkh }],
      allowedWithdrawZeroScripts: [H_MANAGED, H_ADAPTER_A, H_ADAPTER_EVIL, H_VALUATION],
      expectedMint: {},
      allowedSigners: [mgr.vkh],
      managedLogicScriptHash: H_MANAGED,
      allowedAdapterScriptHashes: [H_ADAPTER_A],
      valuationValidatorScriptHash: H_VALUATION,
    };

    // 1. Non-allowlisted adapter in ManagedLogicRedeemer
    const evilAdapterTx = tamperRedeemer(evaluated, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            if (m.action.kind === "Allocate") {
              r.data = encodeManagedLogicRedeemer({ ...m, action: { ...m.action, adapterHash: H_ADAPTER_EVIL } });
            }
          } catch { /* not managed redeemer */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(evilAdapterTx, baseCtx), /not in allowedAdapterScriptHashes/);

    // 2. Allocate.adapterOutput === stateOutput
    const collidingOutTx = tamperRedeemer(evaluated, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            if (m.action.kind === "Allocate") {
              r.data = encodeManagedLogicRedeemer({ ...m, action: { ...m.action, adapterOutput: m.stateOutput } });
            }
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(collidingOutTx, baseCtx), /collides with stateOutput/);

    // 3. Missing adapter withdrawal (remove H_ADAPTER_A from body.withdrawals, keeping H_MANAGED at wd index 0)
    const missingAdapterWdTx = tamperRedeemer(evaluated, (redeemers, body) => {
      body.withdrawals = body.withdrawals.filter((w: any) => w.credential.hash.toLowerCase() !== H_ADAPTER_A);
      // Re-index remaining withdraw redeemer to 0
      const keep = redeemers.filter((r) => {
        if (r.tag !== "withdraw") return true;
        try { decodeManagedLogicRedeemer(r.data); return true; } catch { return false; }
      });
      for (const r of keep) if (r.tag === "withdraw") r.index = 0;
      redeemers.splice(0, redeemers.length, ...keep);
    });
    assert.throws(() => verifyWalletEffects(missingAdapterWdTx, baseCtx), /must be withdrawn at 0 lovelace/);

    // 4. Tampered ValuationEnvelope: netEquity !== gross - liab AND validFrom >= validTo
    const t1 = 1_700_000_100_000n;
    const cpPlan = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      valuation: {
        envelope: {
          magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION,
          claims: [{
            kind: "PortfolioNAV", vaultId: H_VAULT, denomAsset: { kind: "Ada" },
            basis: { kind: "OnChainSnapshot", stateRef: STATE_REF },
            validity: { validFrom: t1, validTo: t1 + 200_000n },
            grossAssets: 100_000_000n, totalLiabilities: 0n, netEquity: 100_000_000n,
          }],
          evidence: pdList([pdList([])]),
        },
      },
      txLower: t1, txUpper: t1 + 100_000n, auth: { kind: "Key", vkh: mgr.vkh },
    });
    const cpEval = (await evalSignAndVerify(cpPlan, [mgr], [mgr.vkh], [H_MANAGED, H_VALUATION])).evaluated;
    const badNetEqTx = tamperRedeemer(cpEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw" && r.data.kind === "constr" && r.data.fields.length === 4) {
          const badClaim = pdConstr(1, [
            pdBytes(H_VAULT), pdConstr(0, []),
            pdConstr(0, [pdConstr(0, [pdBytes(STATE_REF.transactionId), pdInt(0n)])]),
            pdConstr(0, [pdInt(t1), pdInt(t1 + 200_000n)]),
            pdInt(100_000_000n), pdInt(10_000_000n), pdInt(100_000_000n), // wrong netEquity!
          ]);
          r.data = pdConstr(0, [pdBytes(CVS_MAGIC_HEX), pdInt(3n), pdList([badClaim]), pdList([])]);
        }
      }
    });
    assert.throws(() => verifyWalletEffects(badNetEqTx, baseCtx), /netEquity/);

    const badWindowTx = tamperRedeemer(cpEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw" && r.data.kind === "constr" && r.data.fields.length === 4) {
          const badClaim = pdConstr(1, [
            pdBytes(H_VAULT), pdConstr(0, []),
            pdConstr(0, [pdConstr(0, [pdBytes(STATE_REF.transactionId), pdInt(0n)])]),
            pdConstr(0, [pdInt(t1 + 200_000n), pdInt(t1)]), // validFrom >= validTo!
            pdInt(100_000_000n), pdInt(0n), pdInt(100_000_000n),
          ]);
          r.data = pdConstr(0, [pdBytes(CVS_MAGIC_HEX), pdInt(3n), pdList([badClaim]), pdList([])]);
        }
      }
    });
    assert.throws(() => verifyWalletEffects(badWindowTx, baseCtx), /validFrom|ValidityWindow/);

    // Sanity: encodeValuationEnvelope import exercised
    assert.ok(encodeValuationEnvelope(cpPlan.withdrawals[0] ? {
      magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION,
      claims: [{ kind: "PortfolioNAV", vaultId: H_VAULT, denomAsset: { kind: "Ada" }, basis: { kind: "OnChainSnapshot", stateRef: STATE_REF }, validity: { validFrom: 1n, validTo: 2n }, grossAssets: 10n, totalLiabilities: 0n, netEquity: 10n }],
      evidence: pdList([]),
    } : undefined as never));
  });

  it("Round-1 remediation [H-1, M-2]: Check 13c/13d fail-closed guards, zero lovelace, withdraw redeemers, slot/no-op/feeClaim/OnChainSnapshot/AssetPrice checks", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 50_000_000n },
      managed: { strategyNonce: 3n, deployedValue: 50_000_000n },
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: 1_700_000_000_000n, hwmNum: 101_000_000n, hwmDen: 101_000_000n },
    });

    const slot1: PositionSlot = {
      slotId: SLOT_1,
      adapterHash: H_ADAPTER_A,
      deployedPrincipal: 20_000_000n,
      deadlinePosixMs: null,
    };
    const allocPlan = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 20_000_000n, newSlot: slot1,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const { evaluated: allocEval } = await evalSignAndVerify(allocPlan, [mgr], [mgr.vkh], [H_MANAGED, H_ADAPTER_A]);
    const baseCtx = {
      userCredentials: [{ type: "VerificationKey" as const, hash: mgr.vkh }],
      allowedWithdrawZeroScripts: [H_MANAGED, H_ADAPTER_A, H_ADAPTER_B, H_VALUATION],
      expectedMint: {},
      allowedSigners: [mgr.vkh],
      managedLogicScriptHash: H_MANAGED,
      allowedAdapterScriptHashes: [H_ADAPTER_A, H_ADAPTER_B],
      valuationValidatorScriptHash: H_VALUATION,
    };

    // 1. Fail-closed: allowedAdapterScriptHashes without managedLogicScriptHash
    assert.throws(
      () =>
        verifyWalletEffects(allocEval, {
          ...baseCtx,
          managedLogicScriptHash: undefined,
          allowedAdapterScriptHashes: [H_ADAPTER_A],
        }),
      /allowedAdapterScriptHashes requires managedLogicScriptHash/,
    );

    // 2. Non-zero managed_logic withdrawal lovelace (bypassing Check 11 via allowedRoleAuthWithdrawScripts)
    const nonZeroManagedTx = tamperRedeemer(allocEval, (_redeemers, body) => {
      body.withdrawals = body.withdrawals.map((w: any) =>
        w.credential.hash.toLowerCase() === H_MANAGED ? { ...w, lovelace: 100n } : w,
      );
    });
    assert.throws(
      () =>
        verifyWalletEffects(nonZeroManagedTx, {
          ...baseCtx,
          allowedRoleAuthWithdrawScripts: [H_MANAGED],
        }),
      /managed_logic script .* must be withdrawn at 0 lovelace/,
    );

    // 3. stateInputRef not in tx.body.inputs
    const bogusStateRefTx = tamperRedeemer(allocEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            r.data = encodeManagedLogicRedeemer({
              ...m,
              stateInputRef: { transactionId: "99".repeat(32), outputIndex: 7 },
            });
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(bogusStateRefTx, baseCtx), /stateInputRef .* not in tx\.body\.inputs/);

    // 4. Adapter present in body.withdrawals at 0 lovelace, but its withdraw redeemer is missing
    const missingAdapterRedeemerTx = tamperRedeemer(allocEval, (redeemers) => {
      const keep = redeemers.filter((r) => {
        if (r.tag !== "withdraw") return true;
        try { decodeManagedLogicRedeemer(r.data); return true; } catch { return false; }
      });
      redeemers.splice(0, redeemers.length, ...keep);
    });
    assert.throws(() => verifyWalletEffects(missingAdapterRedeemerTx, baseCtx), /missing Withdraw redeemer for Allocate adapter/);

    // 5. Allocate.newSlot.adapterHash !== Allocate.adapterHash
    const allocSlotMismatchTx = tamperRedeemer(allocEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            if (m.action.kind === "Allocate" && m.action.newSlot !== null) {
              r.data = encodeManagedLogicRedeemer({
                ...m,
                action: { ...m.action, newSlot: { ...m.action.newSlot, adapterHash: H_ADAPTER_B } },
              });
            }
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(allocSlotMismatchTx, baseCtx), /Allocate\.newSlot\.adapterHash/);

    // 6. Unwind no-op AND Unwind.newOrUpdatedSlot.adapterHash mismatch
    const unwindNoOpTx = tamperRedeemer(allocEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            r.data = encodeManagedLogicRedeemer({
              ...m,
              action: { kind: "Unwind", adapterHash: H_ADAPTER_A, returnedAssets: 0n, closedSlotId: null, newOrUpdatedSlot: null },
            });
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(unwindNoOpTx, baseCtx), /Unwind no-op rejected/);

    const unwindSlotMismatchTx = tamperRedeemer(allocEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            r.data = encodeManagedLogicRedeemer({
              ...m,
              action: {
                kind: "Unwind",
                adapterHash: H_ADAPTER_A,
                returnedAssets: 0n,
                closedSlotId: null,
                newOrUpdatedSlot: { ...slot1, adapterHash: H_ADAPTER_B },
              },
            });
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(unwindSlotMismatchTx, baseCtx), /Unwind\.newOrUpdatedSlot\.adapterHash/);

    // 7. CheckpointNAV: feeClaim.feeOutput collides with stateOutput / OOB, and missing valuation_validator withdrawal
    const t1 = 1_700_000_100_000n;
    const cpPlan = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      valuation: {
        envelope: {
          magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION,
          claims: [{
            kind: "PortfolioNAV", vaultId: H_VAULT, denomAsset: { kind: "Ada" },
            basis: { kind: "OnChainSnapshot", stateRef: STATE_REF },
            validity: { validFrom: t1, validTo: t1 + 200_000n },
            grossAssets: 100_000_000n, totalLiabilities: 0n, netEquity: 100_000_000n,
          }],
          evidence: pdList([pdList([])]),
        },
      },
      txLower: t1, txUpper: t1 + 100_000n,
      feeClaim: { mode: "ClaimUnderlying", amount: 2_000_000n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const { evaluated: cpEval } = await evalSignAndVerify(cpPlan, [mgr], [mgr.vkh], [H_MANAGED, H_VALUATION]);

    const cpFeeCollisionTx = tamperRedeemer(cpEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            if (m.action.kind === "CheckpointNAV" && m.action.feeClaim !== null) {
              r.data = encodeManagedLogicRedeemer({
                ...m,
                action: { ...m.action, feeClaim: { ...m.action.feeClaim, feeOutput: m.stateOutput } },
              });
            }
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(cpFeeCollisionTx, baseCtx), /feeClaim\.feeOutput/);

    const cpFeeOobTx = tamperRedeemer(cpEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw") {
          try {
            const m = decodeManagedLogicRedeemer(r.data);
            if (m.action.kind === "CheckpointNAV" && m.action.feeClaim !== null) {
              r.data = encodeManagedLogicRedeemer({
                ...m,
                action: { ...m.action, feeClaim: { ...m.action.feeClaim, feeOutput: 99 } },
              });
            }
          } catch { /* ignore */ }
        }
      }
    });
    assert.throws(() => verifyWalletEffects(cpFeeOobTx, baseCtx), /feeClaim\.feeOutput/);

    // Strip valuation_validator withdrawal from CheckpointNAV tx
    const cpNoValWdTx = tamperRedeemer(cpEval, (redeemers, body) => {
      body.withdrawals = body.withdrawals.filter((w: any) => w.credential.hash.toLowerCase() !== H_VALUATION);
      const keep = redeemers.filter((r) => {
        if (r.tag !== "withdraw") return true;
        try { decodeManagedLogicRedeemer(r.data); return true; } catch { return false; }
      });
      for (const r of keep) if (r.tag === "withdraw") r.index = 0;
      redeemers.splice(0, redeemers.length, ...keep);
    });
    assert.throws(() => verifyWalletEffects(cpNoValWdTx, baseCtx), /CheckpointNAV requires valuation_validator/);

    // 8. Check 13d: non-zero valuation_validator withdrawal lovelace
    const nonZeroValTx = tamperRedeemer(cpEval, (_redeemers, body) => {
      body.withdrawals = body.withdrawals.map((w: any) =>
        w.credential.hash.toLowerCase() === H_VALUATION ? { ...w, lovelace: 50n } : w,
      );
    });
    assert.throws(
      () =>
        verifyWalletEffects(nonZeroValTx, {
          ...baseCtx,
          allowedRoleAuthWithdrawScripts: [H_VALUATION],
        }),
      /valuation_validator .* withdrawn at 0 lovelace/,
    );

    // 9. Check 13d: AssetPrice duplicate (kind, firstInput) assertions rejected
    const dupApTx = tamperRedeemer(cpEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw" && r.data.kind === "constr" && r.data.fields.length === 4) {
          r.data = encodeValuationEnvelope({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            claims: [{
              kind: "AssetPrice",
              marketId: { kind: "NativeAsset", policy: H_VAULT, name: TOKEN_STATE_HEX },
              subjectAsset: { kind: "NativeAsset", policy: H_QTOKEN_POL, name: "7141" },
              denomAsset: { kind: "Ada" },
              validity: { validFrom: t1, validTo: t1 + 200_000n },
              assertions: [
                { kind: "PreviewRedeem", sharesIn: 100n, netOut: 105n },
                { kind: "PreviewRedeem", sharesIn: 100n, netOut: 106n },
              ],
            }],
            evidence: pdList([pdList([])]),
          });
        }
      }
    });
    assert.throws(() => verifyWalletEffects(dupApTx, baseCtx), /duplicate PriceAssertion key/);

    // 10. Check 13d: OnChainSnapshot stateRef not in tx.body.inputs or tx.body.referenceInputs rejected
    const bogusSnapshotRefTx = tamperRedeemer(cpEval, (redeemers) => {
      for (const r of redeemers) {
        if (r.tag === "withdraw" && r.data.kind === "constr" && r.data.fields.length === 4) {
          r.data = encodeValuationEnvelope({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            claims: [{
              kind: "PortfolioNAV",
              vaultId: H_VAULT,
              denomAsset: { kind: "Ada" },
              basis: { kind: "OnChainSnapshot", stateRef: { transactionId: "88".repeat(32), outputIndex: 4 } },
              validity: { validFrom: t1, validTo: t1 + 200_000n },
              grossAssets: 100_000_000n,
              totalLiabilities: 0n,
              netEquity: 100_000_000n,
            }],
            evidence: pdList([pdList([])]),
          });
        }
      }
    });
    assert.throws(
      () => verifyWalletEffects(bogusSnapshotRefTx, baseCtx),
      /OnChainSnapshot stateRef .* not in tx\.body\.inputs or tx\.body\.referenceInputs/,
    );
  });
});

// ============================================================================
// 5. Round-1 Adversarial Remediation Builder Regressions ([H-2, H-3, F-02, M-3, L-1, L-2])
// ============================================================================

describe("Round-1 remediation managed builder guards ([H-2, H-3, F-02, M-3, L-1, L-2])", () => {
  it("[H-2] buildAllocateTx enforces validPlbAddress when underlyingCip113 is set", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const H_PLB = "e1".repeat(28);
    const cip113Proto = {
      programmableLogicBase: H_PLB,
      programmableLogicGlobal: "e2".repeat(28),
      protocolParamsPolicy: "e6".repeat(28),
      registryPolicy: "e7".repeat(28),
    };
    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      underlying: { kind: "NativeAsset", policy: H_USDM_POL, name: USDM_NAME },
      underlyingCip113: cip113Proto,
    });
    const companionUtxo: Utxo = {
      ref: { transactionId: "09".repeat(32), outputIndex: 0 },
      address: {
        paymentCredential: { type: "Script", hash: H_PLB },
        stakeCredential: { type: "Inline", credential: { type: "Script", hash: H_VAULT } },
      },
      value: mkValue(2_000_000n, { [assetKey(H_USDM_POL, USDM_NAME)]: 100_000_000n }),
      datum: null,
      referenceScriptHash: null,
    };

    // Reject non-PLB address
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          companionCustodyInputs: [companionUtxo],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /valid CIP-113 PLB address/,
    );
    // Reject Enterprise PLB (stakeCredential: null)
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_PLB),
          companionCustodyInputs: [companionUtxo],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /valid CIP-113 PLB address/,
    );
    // Reject vault companion custody alias (Script(plb) + Inline(Script(vaultId)))
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: companionUtxo.address,
          companionCustodyInputs: [companionUtxo],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /valid CIP-113 PLB address/,
    );
    // Accept valid PLB adapter address
    const validPlbAdapterAddr: Address = {
      paymentCredential: { type: "Script", hash: H_PLB },
      stakeCredential: { type: "Inline", credential: { type: "Script", hash: H_ADAPTER_A } },
    };
    const okPlan = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 10_000_000n,
      adapterOutputAddress: validPlbAdapterAddr,
      companionCustodyInputs: [companionUtxo],
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.deepEqual(okPlan.outputs[1]!.address, validPlbAdapterAddr);
  });

  it("[H-3, F-02, M-3] CheckpointNAV ClaimUnderlying health gate, CB enforcement on Impaired/Closing, Harvest Impaired anchor preservation, and role witness checks", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const ora = await createMockEd25519Keypair();
    const t0 = 1_700_000_000_000n;
    const t1 = t0 + 100_000n;
    const t2 = t1 + 100_000n;

    const mkSignedNav = async (gross: bigint, liab = 0n) => ({
      envelope: await assembleSignedValuationEnvelope({
        networkDomain: NET_DOMAIN,
        claims: [{
          kind: "PortfolioNAV", vaultId: H_VAULT, denomAsset: { kind: "Ada" },
          basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
          validity: { validFrom: t1, validTo: t1 + 200_000n },
          grossAssets: gross, totalLiabilities: liab, netEquity: gross - liab,
        }],
        signers: [{ signerIndex: 0, sign: (d) => ora.sign(d) }],
      }),
    });

    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 50_000_000n },
      managed: { strategyNonce: 3n, deployedValue: 50_000_000n },
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: t0, hwmNum: 101_000_000n, hwmDen: 101_000_000n },
    });
    const navRoutine = await mkSignedNav(50_000_000n);
    const navCrash = await mkSignedNav(20_000_000n);

    // [H-3] ClaimUnderlying rejected when Insolvent or Closing(insolvent: true) (even with s0 = 0 so !isInsolvent)
    assert.throws(
      () =>
        buildCheckpointNavTx({
          config, configRef: CONFIG_REF, stateUtxo,
          state: { ...state, economicSupply: 0n, health: { kind: "Insolvent" } },
          valuation: navRoutine, txLower: t1, txUpper: t2,
          feeClaim: { mode: "ClaimUnderlying", amount: 1_000_000n },
          auth: { kind: "Key", vkh: adm.vkh },
        }),
      /ClaimUnderlying forbidden/,
    );
    assert.throws(
      () =>
        buildCheckpointNavTx({
          config, configRef: CONFIG_REF, stateUtxo,
          state: { ...state, economicSupply: 0n, health: { kind: "Closing", closeAfter: t2 + 10_000n, insolvent: true } },
          valuation: navRoutine, txLower: t1, txUpper: t2,
          feeClaim: { mode: "ClaimUnderlying", amount: 1_000_000n },
          auth: { kind: "Key", vkh: adm.vkh },
        }),
      /ClaimUnderlying forbidden/,
    );

    // [F-02] Routine (else) branch rejects breaching NAV without cbExempt under Impaired and Closing(false)
    assert.throws(
      () =>
        buildCheckpointNavTx({
          config, configRef: CONFIG_REF, stateUtxo,
          state: { ...state, health: { kind: "Impaired" } },
          valuation: navCrash, txLower: t1, txUpper: t2,
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /breaches circuit breaker/,
    );
    assert.throws(
      () =>
        buildCheckpointNavTx({
          config, configRef: CONFIG_REF, stateUtxo,
          state: { ...state, health: { kind: "Closing", closeAfter: t2 + 10_000n, insolvent: false } },
          valuation: navCrash, txLower: t1, txUpper: t2,
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /breaches circuit breaker/,
    );
    // Admin co-auth (cbExempt) still succeeds on Impaired with breaching NAV
    const cpImpairedAdm = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo,
      state: { ...state, health: { kind: "Impaired" } },
      valuation: navCrash, txLower: t1, txUpper: t2,
      auth: { kind: "Key", vkh: adm.vkh },
    });
    assert.equal(decodeStateDatum(cpImpairedAdm.outputs[0]!.datum!).managed!.deployedValue, 20_000_000n);

    // [F-02] buildHarvestTx(isNewYield: true) under Impaired preserves (navAnchorNum, navAnchorDen) even when deployedValue == 0 && liabilities == 0
    const harvImpaired = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo,
      state: { ...state, health: { kind: "Impaired" }, managed: { ...state.managed!, deployedValue: 0n, liabilities: 0n } },
      adapterHash: H_ADAPTER_A, harvestedAssets: 5_000_000n, isNewYield: true,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const stHarvImp = decodeStateDatum(harvImpaired.outputs[0]!.datum!);
    assert.equal(stHarvImp.managed!.navAnchorNum, state.managed!.navAnchorNum);
    assert.equal(stHarvImp.managed!.navAnchorDen, state.managed!.navAnchorDen);

    // [M-3] Non-downgrade CheckpointNAV without admin or manager auth throws (both routine & already-Insolvent)
    assert.throws(
      () =>
        buildCheckpointNavTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          valuation: navRoutine, txLower: t1, txUpper: t2,
        }),
      /requires admin or manager authorization/,
    );
    const navInsolv = await mkSignedNav(0n, 60_000_000n);
    assert.throws(
      () =>
        buildCheckpointNavTx({
          config, configRef: CONFIG_REF, stateUtxo,
          state: { ...state, health: { kind: "Insolvent" } },
          valuation: navInsolv, txLower: t1, txUpper: t2,
        }),
      /requires admin or manager authorization/,
    );

    // [M-3] Key role satisfied via extraSigners on WithdrawScript witness (both admin cbExempt & manager non-downgrade)
    const cpExtraSignerAdmin = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      valuation: navCrash, txLower: t1, txUpper: t2,
      auth: { kind: "WithdrawScript", scriptHash: H_ADAPTER_B, extraSigners: [adm.vkh] },
    });
    assert.equal(decodeStateDatum(cpExtraSignerAdmin.outputs[0]!.datum!).health.kind, "Healthy");

    const cpExtraSignerMgr = buildCheckpointNavTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      valuation: navRoutine, txLower: t1, txUpper: t2,
      auth: { kind: "WithdrawScript", scriptHash: H_ADAPTER_B, extraSigners: [mgr.vkh] },
    });
    assert.equal(decodeStateDatum(cpExtraSignerMgr.outputs[0]!.datum!).health.kind, "Healthy");

    // [M-3] CapabilityNft role satisfied via p.extraInputs
    const capPol = "f1".repeat(28);
    const capName = "4d4752";
    const capFix = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 50_000_000n },
      managed: { strategyNonce: 3n, deployedValue: 50_000_000n },
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: t0, hwmNum: 101_000_000n, hwmDen: 101_000_000n },
      governance: { manager: { kind: "CapabilityNft", policy: capPol, name: capName } },
    });
    const capUtxo: Utxo = {
      ref: { transactionId: "77".repeat(32), outputIndex: 0 },
      address: mkAddr(mgr.vkh),
      value: mkValue(2_000_000n, { [assetKey(capPol, capName)]: 1n }),
      datum: null,
      referenceScriptHash: null,
    };
    const cpCapExtra = buildCheckpointNavTx({
      config: capFix.config, configRef: CONFIG_REF, stateUtxo: capFix.stateUtxo, state: capFix.state,
      valuation: navRoutine, txLower: t1, txUpper: t2,
      extraInputs: [capUtxo],
    });
    assert.equal(decodeStateDatum(cpCapExtra.outputs[0]!.datum!).health.kind, "Healthy");
  });

  it("[L-1, L-2] Harvest stakingRewardWithdrawal redeemer rules, stateReceiptDelta key format, and non-positive lovelace guards", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      fees: { owedFees: 5_000_000n, feeMgmtRem: 0n, lastFeeTimestamp: 1_700_000_000_000n, hwmNum: 101_000_000n, hwmDen: 101_000_000n },
    });

    // [L-1] VerificationKey staking withdrawal with non-null redeemer rejected
    assert.throws(
      () =>
        buildHarvestTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, harvestedAssets: 1_000_000n, isNewYield: true,
          stakingRewardWithdrawal: {
            credential: { type: "VerificationKey", hash: mgr.vkh },
            lovelace: 1_000_000n,
            redeemer: pdConstr(0, []),
          },
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /VerificationKey credential must not specify a redeemer/,
    );
    // [L-1] VerificationKey with omitted redeemer succeeds with null redeemer
    const harvVk = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, harvestedAssets: 1_000_000n, isNewYield: true,
      stakingRewardWithdrawal: { credential: { type: "VerificationKey", hash: mgr.vkh }, lovelace: 1_000_000n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const vkWd = harvVk.withdrawals.find((w) => w.credential.type === "VerificationKey");
    assert.equal(vkWd?.redeemer, null);

    // [L-1] Script staking withdrawal with omitted or null redeemer defaults to pdConstr(0, [])
    const harvScriptDefault = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, harvestedAssets: 1_000_000n, isNewYield: true,
      stakingRewardWithdrawal: { credential: { type: "Script", hash: H_ADAPTER_B }, lovelace: 1_000_000n, redeemer: null },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const scriptWd = harvScriptDefault.withdrawals.find(
      (w) => w.credential.type === "Script" && w.credential.hash === H_ADAPTER_B,
    );
    assert.deepEqual(scriptWd?.redeemer, pdConstr(0, []));

    // [L-2] stateReceiptDelta strict <56-hex>.<0..64-even-hex> format validation
    for (const badKey of [
      "not-a-key",
      `${"c1".repeat(27)}.7141`, // 54 hex policy
      `${H_QTOKEN_POL}.abc`, // odd hex asset name
      `${H_QTOKEN_POL}.${"aa".repeat(33)}`, // > 32 bytes
      `${H_QTOKEN_POL}.zz`, // non-hex
    ]) {
      assert.throws(
        () =>
          buildAllocateTx({
            config, configRef: CONFIG_REF, stateUtxo, state,
            adapterHash: H_ADAPTER_A, amount: 1_000_000n,
            adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
            stateReceiptDelta: { [badKey]: 10n },
            auth: { kind: "Key", vkh: mgr.vkh },
          }),
        /strict <56-hex>\.<0\.\.64-even-hex> format/,
      );
    }
    // Valid empty asset-name receipt key succeeds
    const emptyNameAlloc = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 1_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      stateReceiptDelta: { [`${H_QTOKEN_POL}.`]: 5n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(emptyNameAlloc.outputs[0]!.value.assets[`${H_QTOKEN_POL}.`], 5n);

    // [L-2] Non-positive adapterOutputLovelace rejected
    for (const badAda of [0n, -1_000_000n]) {
      assert.throws(
        () =>
          buildAllocateTx({
            config, configRef: CONFIG_REF, stateUtxo, state,
            adapterHash: H_ADAPTER_A, amount: 1_000_000n,
            adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
            adapterOutputLovelace: badAda,
            auth: { kind: "Key", vkh: mgr.vkh },
          }),
        /adapterOutputLovelace .* must be > 0/,
      );
    }

    // [L-2] Non-positive feeOutputLovelace rejected (both ClaimUnderlying & ClaimFeeShares)
    const t1 = 1_700_000_100_000n;
    const t2 = t1 + 100_000n;
    const navM1 = {
      envelope: {
        magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION,
        claims: [{
          kind: "PortfolioNAV" as const, vaultId: H_VAULT, denomAsset: { kind: "Ada" as const },
          basis: { kind: "OnChainSnapshot" as const, stateRef: STATE_REF },
          validity: { validFrom: t1, validTo: t1 + 200_000n },
          grossAssets: 100_000_000n, totalLiabilities: 0n, netEquity: 100_000_000n,
        }],
        evidence: pdList([pdList([])]),
      },
    };
    for (const mode of ["ClaimUnderlying", "ClaimFeeShares"] as const) {
      assert.throws(
        () =>
          buildCheckpointNavTx({
            config, configRef: CONFIG_REF, stateUtxo, state,
            valuation: navM1, txLower: t1, txUpper: t2,
            feeClaim: { mode, amount: 1_000_000n, feeOutputLovelace: 0n },
            auth: { kind: "Key", vkh: mgr.vkh },
          }),
        /feeOutputLovelace .* must be > 0/,
      );
    }
  });

  it("Round-2 alignment: Harvest anchor gating (deployedValue/liabilities == 0) & stateReceiptDelta mode guards", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const qKey = assetKey(H_QTOKEN_POL, "7141");
    const slot1: PositionSlot = {
      slotId: SLOT_1,
      adapterHash: H_ADAPTER_A,
      deployedPrincipal: 40_000_000n,
      deadlinePosixMs: null,
    };
    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      state: { idleAssets: 60_000_000n },
      managed: { deployedValue: 40_000_000n, liabilities: 0n, positionSlots: [slot1] },
      stateExtraAssets: { [qKey]: 1_000n },
    });

    // 1. buildAllocateTx ("non-decreasing") rejects negative stateReceiptDelta even when state holds ample balance
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          stateReceiptDelta: { [qKey]: -100n },
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /must be >= 0/,
    );
    // Zero delta is accepted as a no-op
    const allocZeroDelta = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 10_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      stateReceiptDelta: { [qKey]: 0n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(allocZeroDelta.outputs[0]!.value.assets[qKey], 1_000n);

    // 2. buildHarvestTx ("preserved") rejects both positive and negative non-zero stateReceiptDelta
    for (const delta of [100n, -100n]) {
      assert.throws(
        () =>
          buildHarvestTx({
            config, configRef: CONFIG_REF, stateUtxo, state,
            adapterHash: H_ADAPTER_A, harvestedAssets: 1_000_000n, isNewYield: true,
            stateReceiptDelta: { [qKey]: delta },
            auth: { kind: "Key", vkh: mgr.vkh },
          }),
        /receipt tokens must be preserved/,
      );
    }

    // 3. Tier-2 buildUnwindTx (closedSlotId !== null -> "preserved") rejects non-zero stateReceiptDelta
    for (const delta of [100n, -100n]) {
      assert.throws(
        () =>
          buildUnwindTx({
            config, configRef: CONFIG_REF, stateUtxo, state,
            adapterHash: H_ADAPTER_A, returnedAssets: 40_000_000n,
            closedSlotId: SLOT_1, newOrUpdatedSlot: null,
            stateReceiptDelta: { [qKey]: delta },
            auth: { kind: "Key", vkh: mgr.vkh },
          }),
        /receipt tokens must be preserved/,
      );
      assert.throws(
        () =>
          buildUnwindTx({
            config, configRef: CONFIG_REF, stateUtxo, state,
            adapterHash: H_ADAPTER_A, returnedAssets: 10_000_000n,
            closedSlotId: SLOT_1, newOrUpdatedSlot: { ...slot1, deployedPrincipal: 30_000_000n },
            stateReceiptDelta: { [qKey]: delta },
            auth: { kind: "Key", vkh: mgr.vkh },
          }),
        /receipt tokens must be preserved/,
      );
    }
    // Tier-1 buildUnwindTx (closedSlotId === null / omitted -> "arbitrary") accepts negative & positive stateReceiptDelta
    const unwindTier1 = buildUnwindTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, returnedAssets: 5_000_000n,
      closedSlotId: null,
      stateReceiptDelta: { [qKey]: -250n },
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(unwindTier1.outputs[0]!.value.assets[qKey], 750n);

    // 4. buildHarvestTx(isNewYield: true) anchor gating:
    //    - non-zero deployedValue (positive or negative) preserves navAnchor
    //    - non-zero liabilities preserves navAnchor
    //    - Healthy && deployedValue === 0n && liabilities === 0n updates navAnchor
    for (const [deployedValue, liabilities] of [
      [40_000_000n, 0n],
      [-5_000_000n, 0n],
      [0n, 2_000_000n],
    ] as const) {
      const stCase: StateDatum = {
        ...state,
        managed: { ...state.managed!, deployedValue, liabilities },
      };
      const plan = buildHarvestTx({
        config, configRef: CONFIG_REF, stateUtxo, state: stCase,
        adapterHash: H_ADAPTER_A, harvestedAssets: 5_000_000n, isNewYield: true,
        auth: { kind: "Key", vkh: mgr.vkh },
      });
      const out = decodeStateDatum(plan.outputs[0]!.datum!);
      assert.equal(out.managed!.navAnchorNum, state.managed!.navAnchorNum);
      assert.equal(out.managed!.navAnchorDen, state.managed!.navAnchorDen);
    }

    const stZeroCash: StateDatum = {
      ...state,
      idleAssets: 100_000_000n,
      managed: { ...state.managed!, deployedValue: 0n, liabilities: 0n },
    };
    const harvUpdate = buildHarvestTx({
      config, configRef: CONFIG_REF, stateUtxo, state: stZeroCash,
      adapterHash: H_ADAPTER_A, harvestedAssets: 5_000_000n, isNewYield: true,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    const outUpdate = decodeStateDatum(harvUpdate.outputs[0]!.datum!);
    assert.equal(outUpdate.managed!.navAnchorNum, 106_000_000n);
    assert.equal(outUpdate.managed!.navAnchorDen, 101_000_000n);
  });
});

// ============================================================================
// Milestone 7 Track 1: Plutus V2 Ref Scripts, extraMints & adapterOutputValue
// ============================================================================

describe("Milestone 7 Track 1: Plutus V2 hashing/ref-scripts & managed ergonomic enablers", () => {
  it("hashPlutusV2Script & hashPlutusScript compute exact 0x01/0x02/0x03 blake2b-224 hashes", () => {
    const sampleCbor = "4401000061";
    const sampleBytes = hexToBytes(sampleCbor);

    const h1 = hashPlutusScript(1, sampleCbor);
    const h2 = hashPlutusV2Script(sampleCbor);
    const h3 = hashPlutusV3Script(sampleCbor);

    assert.equal(h1, blake2b224Hex(concatBytes([new Uint8Array([0x01]), sampleBytes])));
    assert.equal(h2, blake2b224Hex(concatBytes([new Uint8Array([0x02]), sampleBytes])));
    assert.equal(h2, hashPlutusScript(2, sampleBytes));
    assert.equal(h3, hashPlutusScript(3, sampleBytes));
    assert.notEqual(h1, h2);
    assert.notEqual(h2, h3);

    assert.throws(() => hashPlutusScript(4 as unknown as 3, sampleCbor), /Unsupported Plutus script version/);
    assert.throws(() => hashPlutusScript(0 as unknown as 3, sampleCbor), /Unsupported Plutus script version/);

    // [L2] Reject empty input, empty CBOR payload, raw unwrapped FLAT bytes, trailing bytes, non-canonical CBOR
    assert.throws(() => hashPlutusScript(2, ""), /Empty CBOR script/);
    assert.throws(() => hashPlutusScript(3, new Uint8Array(0)), /Empty CBOR script/);
    assert.throws(() => hashPlutusV2Script("01000061"), /Expected CBOR byte string/);
    assert.throws(() => hashPlutusV3Script("01010061"), /Expected CBOR byte string/);
    assert.throws(() => hashPlutusV3Script("40"), /Empty CBOR script payload/);
    assert.throws(() => hashPlutusV3Script("4401000061ff"), /length mismatch/);
    assert.throws(() => hashPlutusV3Script("580401000061"), /Non-canonical CBOR byte string/);
  });

  it("InMemoryMockTxAdapter & createBlazeCoreBridge preserve referenceScriptVersion (V1/V2/V3)", async () => {
    const kp = await createMockEd25519Keypair();
    const scriptCbor = "4401000061";
    const v1Hash = hashPlutusScript(1, scriptCbor);
    const v2Hash = hashPlutusV2Script(scriptCbor);
    const v3Hash = hashPlutusV3Script(scriptCbor);

    const inputUtxo: Utxo = {
      ref: { transactionId: "33".repeat(32), outputIndex: 0 },
      address: mkAddr(kp.vkh),
      value: mkValue(30_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const adapter = new InMemoryMockTxAdapter({ utxos: [inputUtxo], keypairs: [kp] });
    const evaluated = await adapter.buildAndEvaluate({
      intent: "PublishV2RefScript",
      inputs: [inputUtxo],
      referenceInputs: [],
      outputs: [
        {
          address: mkAddr(kp.vkh),
          value: mkValue(10_000_000n),
          datum: null,
          referenceScriptHash: v2Hash,
          referenceScriptCbor: scriptCbor,
          referenceScriptVersion: 2,
        },
        {
          address: mkAddr(kp.vkh),
          value: mkValue(19_650_000n),
          datum: null,
          referenceScriptHash: v3Hash,
          referenceScriptCbor: scriptCbor,
        },
      ],
      mints: [],
      withdrawals: [],
      spendRedeemers: [],
      requiredSigners: [],
      certificates: [],
      validityRange: { validFrom: null, validTo: null },
      auxiliaryData: null,
      collateralInputs: [],
      collateralReturn: null,
      totalCollateral: null,
      feeLovelace: 350_000n,
      votingProcedures: [],
      proposalProcedures: [],
      donationLovelace: 0n,
    });

    const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex));
    assert.equal(decoded.body.outputs[0]!.referenceScript?.version, 2);
    assert.equal(decoded.body.outputs[0]!.referenceScriptHash, v2Hash);
    assert.equal(decoded.body.outputs[1]!.referenceScript?.version, 3);
    assert.equal(decoded.body.outputs[1]!.referenceScriptHash, v3Hash);

    // Reject V2 hash paired with default V3 version
    await assert.rejects(
      adapter.buildAndEvaluate({
        ...evaluated.plan,
        outputs: [
          {
            address: mkAddr(kp.vkh),
            value: mkValue(10_000_000n),
            datum: null,
            referenceScriptHash: v2Hash,
            referenceScriptCbor: scriptCbor,
          },
        ],
      }),
      /does not match referenceScriptHash/,
    );

    // createBlazeCoreBridge routes V1/V2/V3 to matching Core.Script constructor
    const scriptRefsCaptured: unknown[] = [];
    const bridge = createBlazeCoreBridge({
      Address: { fromBytes: (hex) => hex },
      RewardAccount: (b) => b,
      PlutusData: { fromCbor: (hex) => hex },
      PolicyId: (hex) => hex,
      AssetName: (hex) => hex,
      Ed25519KeyHashHex: (hex) => hex,
      TransactionId: (hex) => hex,
      Value: class {
        coin: bigint;
        ma?: Map<unknown, bigint>;
        constructor(coin: bigint, ma?: Map<unknown, bigint>) {
          this.coin = coin;
          this.ma = ma;
        }
      },
      TransactionInput: class {
        txId: unknown;
        idx: bigint;
        constructor(txId: unknown, idx: bigint) {
          this.txId = txId;
          this.idx = idx;
        }
      },
      TransactionOutput: class {
        setScriptRef(s: unknown) {
          scriptRefsCaptured.push(s);
        }
      },
      TransactionUnspentOutput: class {
        inp: unknown;
        out: unknown;
        constructor(inp: unknown, out: unknown) {
          this.inp = inp;
          this.out = out;
        }
      },
      PlutusV1Script: class {
        cbor: string;
        constructor(cbor: string) {
          this.cbor = cbor;
        }
      },
      PlutusV2Script: class {
        cbor: string;
        constructor(cbor: string) {
          this.cbor = cbor;
        }
      },
      PlutusV3Script: class {
        cbor: string;
        constructor(cbor: string) {
          this.cbor = cbor;
        }
      },
      Script: {
        newPlutusV1Script: (s) => ({ kind: "V1", s }),
        newPlutusV2Script: (s) => ({ kind: "V2", s }),
        newPlutusV3Script: (s) => ({ kind: "V3", s }),
      },
    });

    bridge.makeTxOutput!(
      {
        address: mkAddr(kp.vkh),
        value: mkValue(5_000_000n),
        datum: null,
        referenceScriptHash: v1Hash,
        referenceScriptCbor: scriptCbor,
        referenceScriptVersion: 1,
      },
      0,
    );
    bridge.makeTxOutput!(
      {
        address: mkAddr(kp.vkh),
        value: mkValue(5_000_000n),
        datum: null,
        referenceScriptHash: v2Hash,
        referenceScriptCbor: scriptCbor,
        referenceScriptVersion: 2,
      },
      0,
    );
    bridge.makeTxUnspentOutput(
      {
        ref: { transactionId: "44".repeat(32), outputIndex: 1 },
        address: mkAddr(kp.vkh),
        value: mkValue(5_000_000n),
        datum: null,
        referenceScriptHash: v2Hash,
        referenceScriptCbor: scriptCbor,
        referenceScriptVersion: 2,
      },
      0,
    );
    bridge.makeTxOutput!(
      {
        address: mkAddr(kp.vkh),
        value: mkValue(5_000_000n),
        datum: null,
        referenceScriptHash: v3Hash,
        referenceScriptCbor: scriptCbor,
      },
      0,
    );

    assert.deepEqual(
      scriptRefsCaptured.map((x) => (x as { kind: string }).kind),
      ["V1", "V2", "V2", "V3"],
    );
  });

  it("managed builders merge extraMints and fail closed on vaultId/sharePolicy/duplicate collisions", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const H_CUSTOM_SHARE = "e1".repeat(28);
    const H_PLB = "e2".repeat(28);
    const H_PLG = "e3".repeat(28);

    const { config, state, stateUtxo } = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      shareProfile: {
        kind: "Cip113Programmable",
        label: "5641554c54",
        sharePolicy: H_CUSTOM_SHARE,
        issuanceLogic: "e4".repeat(28),
        transferValidator: "e5".repeat(28),
        thirdPartyValidator: null,
        protocol: {
          programmableLogicBase: H_PLB,
          programmableLogicGlobal: H_PLG,
          protocolParamsPolicy: "e6".repeat(28),
          registryPolicy: "e7".repeat(28),
        },
      },
    });

    const qMint = {
      policy: H_QTOKEN_POL,
      tokens: { "7141": 1_000n },
      redeemer: pdConstr(0, []),
    };
    const lpMint = {
      policy: H_LP_POL,
      tokens: { "6c70": 500n },
      redeemer: pdConstr(1, []),
    };

    // Merge extraMints cleanly on Allocate without spuriously triggering CIP-113 share issuance wiring
    const allocWithMints = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 25_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      stateReceiptDelta: { [assetKey(H_QTOKEN_POL, "7141")]: 1_000n },
      extraMints: [qMint, lpMint],
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(allocWithMints.mints.length, 2);
    assert.equal(allocWithMints.mints[0]!.policy, H_QTOKEN_POL);
    assert.equal(allocWithMints.mints[1]!.policy, H_LP_POL);
    // Confirm CIP-113 share issuanceLogic was NOT spuriously added to withdrawals
    assert.equal(
      allocWithMints.withdrawals.some((w) => w.credential.hash === "e4".repeat(28)),
      false,
    );

    // Fail closed: vaultId collision (case-insensitive)
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          extraMints: [{ policy: H_VAULT.toUpperCase(), tokens: { "01": 1n }, redeemer: pdConstr(0, []) }],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /collides with vaultId/,
    );

    // Fail closed: sharePolicy collision (case-insensitive)
    assert.throws(
      () =>
        buildUnwindTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, returnedAssets: 5_000_000n,
          extraMints: [{ policy: H_CUSTOM_SHARE.toUpperCase(), tokens: { "01": 1n }, redeemer: pdConstr(0, []) }],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /collides with sharePolicy/,
    );

    // Fail closed: duplicate policy inside extraMints (case-insensitive)
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          extraMints: [
            qMint,
            { policy: H_QTOKEN_POL.toUpperCase(), tokens: { "7142": 1n }, redeemer: pdConstr(0, []) },
          ],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /duplicate mint policy collision/,
    );

    // [L1] Validate extraMints policy/token hex, normalize & sum case-aliased names, reject net-zero
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          extraMints: [{ policy: "not-hex", tokens: { "01": 1n }, redeemer: pdConstr(0, []) }],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /56-char hex/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          extraMints: [{ policy: H_QTOKEN_POL, tokens: { "abc": 1n }, redeemer: pdConstr(0, []) }],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /0\.\.32-byte even hex/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config, configRef: CONFIG_REF, stateUtxo, state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          extraMints: [
            { policy: H_QTOKEN_POL, tokens: { ab: 100n, AB: -100n }, redeemer: pdConstr(0, []) },
          ],
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /no non-zero net token quantities/,
    );
    const mergedCasePlan = buildAllocateTx({
      config, configRef: CONFIG_REF, stateUtxo, state,
      adapterHash: H_ADAPTER_A, amount: 10_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      extraMints: [
        { policy: H_QTOKEN_POL.toUpperCase(), tokens: { ab: 100n, AB: 50n, cd: 0n }, redeemer: pdConstr(0, []) },
      ],
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.equal(mergedCasePlan.mints[0]!.policy, H_QTOKEN_POL);
    assert.deepEqual(mergedCasePlan.mints[0]!.tokens, { ab: 150n });

    // [L1] BlazeTxAdapter mint token aggregation lowercases & sums case-aliased token names cleanly
    const capturedMints: { policy: unknown; assets: ReadonlyMap<unknown, bigint> }[] = [];
    const dummyInput: Utxo = {
      ref: { transactionId: "99".repeat(32), outputIndex: 0 },
      address: mkAddr(mgr.vkh),
      value: mkValue(5_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const dummyTxCborHex = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [dummyInput.ref],
        outputs: [{ address: mkAddr(mgr.vkh), value: mkValue(4_800_000n), datum: null }],
        feeLovelace: 200_000n,
        mints: [{ policy: H_QTOKEN_POL, tokens: { ab: 150n } }],
      },
    }).txHex;
    const txBuilderMock = {
      addInput() { return this; },
      addReferenceInput() { return this; },
      payAssets() { return this; },
      lockAssets() { return this; },
      addMint(policy: unknown, assets: ReadonlyMap<unknown, bigint>) {
        capturedMints.push({ policy, assets });
        return this;
      },
      addWithdrawal() { return this; },
      addRequiredSigner() { return this; },
      complete: async () => ({ toCbor: () => dummyTxCborHex }),
    };
    const blazeAdapter = new BlazeTxAdapter({
      networkId: 0,
      knownUtxos: new Map([[`${dummyInput.ref.transactionId}#0`, dummyInput]]),
      blaze: {
        provider: {
          getParameters: async () => ({}),
          getUnspentOutputs: async () => [],
        },
        newTransaction: () => txBuilderMock,
        signTransaction: async () => ({ toCbor: () => dummyTxCborHex }),
        submitTransaction: async () => "aa".repeat(32),
      },
      core: {
        makeTxInput: (r) => r,
        makeTxUnspentOutput: (u) => u,
        makeValue: (v) => v,
        addressFromHex: (h) => h,
        policyIdFromHex: (h) => h,
        assetNameFromHex: (h) => h,
        rewardAccountFromHex: (h) => h,
        keyHashFromHex: (h) => h,
        plutusDataFromCbor: (h) => h,
      },
    });
    await blazeAdapter.buildAndEvaluate({
      ...mergedCasePlan,
      intent: "BlazeMintCaseNormalize",
      inputs: [dummyInput],
      referenceInputs: [],
      outputs: [],
      mints: [
        { policy: H_QTOKEN_POL.toUpperCase(), tokens: { ab: 100n, AB: 50n, ef: 10n, EF: -10n }, redeemer: null },
      ],
      withdrawals: [],
      certificates: [],
      spendRedeemers: [],
      requiredSigners: [],
      validityRange: { validFrom: null, validTo: null },
    });
    assert.equal(capturedMints.length, 1);
    assert.equal(capturedMints[0]!.policy, H_QTOKEN_POL);
    assert.deepEqual([...capturedMints[0]!.assets.entries()], [["ab", 150n]]);
  });

  it("buildAllocateTx supports adapterOutputValue and rejects insufficient underlying or invalid Value", async () => {
    const mgr = await createMockEd25519Keypair();
    const adm = await createMockEd25519Keypair();
    const feeRec = await createMockEd25519Keypair();
    const usdmKey = assetKey(H_USDM_POL, USDM_NAME);
    const poolNftKey = assetKey(H_LP_POL, "706f6f6c");

    // 1. NativeAsset underlying: continuing protocol UTxO carries existing reserves + pool NFT + allocated amount
    const natFix = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh, {
      underlying: { kind: "NativeAsset", policy: H_USDM_POL, name: USDM_NAME },
    });
    const customNatVal = mkValue(3_500_000n, {
      [usdmKey]: 150_000_000n, // existing 110M + allocated 40M
      [poolNftKey]: 1n,
    });
    const allocNat = buildAllocateTx({
      config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
      adapterHash: H_ADAPTER_A, amount: 40_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      adapterOutputValue: customNatVal,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.deepEqual(allocNat.outputs[1]!.value, customNatVal);

    // Reject insufficient underlying NativeAsset
    assert.throws(
      () =>
        buildAllocateTx({
          config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
          adapterHash: H_ADAPTER_A, amount: 40_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: mkValue(3_500_000n, { [usdmKey]: 39_999_999n, [poolNftKey]: 1n }),
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /less than allocate amount/,
    );

    // 2. Ada underlying: continuing protocol UTxO carries existing ADA + extra token
    const adaFix = mkManagedFixture(mgr.vkh, adm.vkh, feeRec.vkh);
    const customAdaVal = mkValue(120_000_000n, { [poolNftKey]: 1n });
    const allocAda = buildAllocateTx({
      config: adaFix.config, configRef: CONFIG_REF, stateUtxo: adaFix.stateUtxo, state: adaFix.state,
      adapterHash: H_ADAPTER_A, amount: 40_000_000n,
      adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
      adapterOutputValue: customAdaVal,
      auth: { kind: "Key", vkh: mgr.vkh },
    });
    assert.deepEqual(allocAda.outputs[1]!.value, customAdaVal);

    // Reject insufficient Ada, 0/negative lovelace, negative native asset quantity, beacons, and mutual exclusion
    assert.throws(
      () =>
        buildAllocateTx({
          config: adaFix.config, configRef: CONFIG_REF, stateUtxo: adaFix.stateUtxo, state: adaFix.state,
          adapterHash: H_ADAPTER_A, amount: 40_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: mkValue(39_999_999n, { [poolNftKey]: 1n }),
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /less than allocate amount/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: { lovelace: -1n, assets: { [usdmKey]: 10_000_000n } },
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /must be > 0/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: { lovelace: 0n, assets: { [usdmKey]: 10_000_000n } },
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /must be > 0/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config: adaFix.config, configRef: CONFIG_REF, stateUtxo: adaFix.stateUtxo, state: adaFix.state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: { lovelace: 20_000_000n, assets: { [poolNftKey]: -1n } },
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /must be >= 0/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: mkValue(2_000_000n, {
            [usdmKey]: 10_000_000n,
            [assetKey(H_VAULT, TOKEN_STATE_HEX).toUpperCase()]: 1n,
          }),
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /STATE beacon/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputValue: mkValue(2_000_000n, {
            [usdmKey]: 10_000_000n,
            [assetKey(H_VAULT, TOKEN_CONFIG_HEX)]: 1n,
          }),
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /CONFIG beacon/,
    );
    assert.throws(
      () =>
        buildAllocateTx({
          config: natFix.config, configRef: CONFIG_REF, stateUtxo: natFix.stateUtxo, state: natFix.state,
          adapterHash: H_ADAPTER_A, amount: 10_000_000n,
          adapterOutputAddress: mkScriptAddr(H_ADAPTER_A),
          adapterOutputLovelace: 3_000_000n,
          adapterOutputValue: customNatVal,
          auth: { kind: "Key", vkh: mgr.vkh },
        }),
      /mutually exclusive/,
    );
  });
});
