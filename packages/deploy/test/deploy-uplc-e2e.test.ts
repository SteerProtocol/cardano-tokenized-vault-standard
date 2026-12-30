import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Core, calculateMinAda } from "@blaze-cardano/sdk";
import {
  bytesToHex,
  decodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  utf8ToBytes,
  type Address,
  type Credential,
  type Hash28,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import { decodeConfigDatum, loadCvsBlueprint } from "@cvs/schemas";
import {
  BlazeTxAdapter,
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  assetKey,
  bech32Encode,
  buildPublishReferenceScriptTx,
  computeNetworkDomain,
  computeReferenceScriptMinLovelace,
  createMockEd25519Keypair,
  decodeConwayTransaction,
  encodeCardanoAddressHex,
  encodeRewardAccountHex,
  mkValue,
  type BlazeInstanceLike,
  type BlazeTransactionLike,
  type BlazeTxBuilderLike,
  type EvaluatedTx,
  type PlannedOutput,
  type ProtocolParameters,
  type SignedTx,
  type TxAdapter,
  type TxPlan,
  type Utxo,
} from "@cvs/tx";
import {
  CvsDeployer,
  GLOBAL_REF_SCRIPT_KEYS,
  GLOBAL_REF_SCRIPT_SPECS,
  GLOBAL_WITHDRAW_ZERO_KEYS,
  canonicalJsonStringify,
  computeBlueprintHash,
  createEmptyManifest,
  createOgmiosLiveHelper,
  createSdkBlazeCoreBridge,
  extractBlueprintCompilerVersion,
  loadLiveDeployEnv,
  loadManifest,
  normalizeBlockfrostUrl,
  normalizeKupoUrl,
  parseManifest,
  runCli,
  saveManifest,
  toGlobalReferenceScripts,
  verifyManifestAgainstBlueprint,
  verifyManifestOnChain,
  type CliIo,
  type DeploymentManifestV1,
  type GlobalRefScriptKey,
  type GlobalRefScriptRecord,
  type RegisteredWithdrawScriptRecord,
} from "@cvs/deploy";
import { runUplcE2eScenario } from "./uplc-e2e-runner.ts";

const BLUEPRINT_URL = new URL("../../../contracts/plutus.json", import.meta.url);
const RAW_BLUEPRINT_JSON = readFileSync(BLUEPRINT_URL, "utf8");
const BLUEPRINT = loadCvsBlueprint(RAW_BLUEPRINT_JSON);
const BLUEPRINT_HASH = computeBlueprintHash(RAW_BLUEPRINT_JSON);
const COMPILER_VERSION = extractBlueprintCompilerVersion(RAW_BLUEPRINT_JSON);

const SHARED_TMP_DIR = mkdtempSync(join(tmpdir(), "cvs-deploy-e2e-"));
const SHARED_E2E_MANIFEST_PATH = join(SHARED_TMP_DIR, "e2e-uplc.manifest.json");

after(() => {
  rmSync(SHARED_TMP_DIR, { recursive: true, force: true });
});

function buildCompleteValidManifest(holderAddress: Address): DeploymentManifestV1 {
  const holderAddressHex = encodeCardanoAddressHex(0, holderAddress);
  const base = createEmptyManifest({
    network: "preprod",
    networkId: 0,
    blueprintHash: BLUEPRINT_HASH,
    compilerVersion: COMPILER_VERSION,
    holderAddressHex,
  });

  const globalRefScripts: Partial<Record<GlobalRefScriptKey, GlobalRefScriptRecord>> = {};
  GLOBAL_REF_SCRIPT_SPECS.forEach((spec, idx) => {
    const val = BLUEPRINT.validators.get(spec.validatorId);
    assert.ok(val, `Blueprint must contain ${spec.validatorId}`);
    const minLovelace = computeReferenceScriptMinLovelace({
      address: holderAddress,
      scriptCborHex: val.compiledCodeHex,
      coinsPerUtxoByte: 4_310n,
      networkId: 0,
    });
    globalRefScripts[spec.key] = {
      scriptHash: val.hash.toLowerCase(),
      txHash: (idx + 0x10).toString(16).padStart(2, "0").repeat(32),
      outputIndex: 0,
      sizeBytes: val.sizeBytes,
      lovelace: minLovelace.toString(),
    };
  });

  const regTxHash = "fe".repeat(32);
  const registeredWithdrawScripts: RegisteredWithdrawScriptRecord[] = GLOBAL_WITHDRAW_ZERO_KEYS.map(
    (key) => {
      const spec = GLOBAL_REF_SCRIPT_SPECS.find((s) => s.key === key)!;
      const val = BLUEPRINT.validators.get(spec.validatorId)!;
      return {
        scriptName: key,
        scriptHash: val.hash.toLowerCase(),
        txHash: regTxHash,
      };
    },
  );

  return parseManifest({
    ...base,
    globalRefScripts,
    registeredWithdrawScripts,
  });
}

function makeCliCapture(): {
  readonly io: CliIo;
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
} {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    io: {
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
    },
    stdoutLines,
    stderrLines,
  };
}

// ============================================================================
// Suite 1 — Real `@blaze-cardano/sdk` `Core` Bridge & Reference-Script Wiring
// ============================================================================

describe("Suite 1 — Real @blaze-cardano/sdk Core Bridge & Reference-Script Wiring", () => {
  const bridge = createSdkBlazeCoreBridge();
  const stateGuard = BLUEPRINT.validators.get("state_guard.state_guard");
  assert.ok(stateGuard, "Expected state_guard.state_guard in plutus.json");

  const vkhA: Hash28 = "aa".repeat(28);
  const vkhB: Hash28 = "bb".repeat(28);
  const scriptHashA: Hash28 = stateGuard.hash.toLowerCase();
  const policyHex: Hash28 = "cc".repeat(28);
  const assetNameHex = bytesToHex(utf8ToBytes("svADA"));
  const poolHash: Hash28 = "dd".repeat(28);
  const txIdHex = "12".repeat(32);

  const enterpriseAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: vkhA },
    stakeCredential: null,
  };
  const baseAddr: Address = {
    paymentCredential: { type: "Script", hash: scriptHashA },
    stakeCredential: {
      type: "Inline",
      credential: { type: "VerificationKey", hash: vkhB },
    },
  };

  it("exercises every Core bridge primitive against real @blaze-cardano/sdk Core", () => {
    // addressFromHex
    const addrHex = encodeCardanoAddressHex(0, baseAddr);
    const coreAddr = bridge.addressFromHex(addrHex) as Core.Address;
    assert.ok(coreAddr instanceof Core.Address);
    assert.equal(coreAddr.toBytes().toLowerCase(), addrHex.toLowerCase());

    // rewardAccountFromHex (script & vkey, testnet & mainnet)
    const scriptRewardHex = encodeRewardAccountHex(0, { type: "Script", hash: scriptHashA });
    const coreScriptReward = bridge.rewardAccountFromHex(scriptRewardHex);
    assert.equal(typeof coreScriptReward, "string");
    assert.ok(String(coreScriptReward).startsWith("stake_test1"));

    const vkeyRewardHex = encodeRewardAccountHex(1, { type: "VerificationKey", hash: vkhA });
    const coreVkeyReward = bridge.rewardAccountFromHex(vkeyRewardHex);
    assert.equal(typeof coreVkeyReward, "string");
    assert.ok(String(coreVkeyReward).startsWith("stake1"));

    // plutusDataFromCbor
    const sampleDatum: PlutusData = pdConstr(0, [
      pdInt(42n),
      pdBytes(hexToBytes("deadbeef")),
      pdList([pdInt(1n), pdInt(2n)]),
    ]);
    const datumCborHex = encodePlutusDataHex(sampleDatum);
    const coreDatum = bridge.plutusDataFromCbor(datumCborHex) as Core.PlutusData;
    assert.ok(coreDatum instanceof Core.PlutusData);
    assert.equal(coreDatum.toCbor().toLowerCase(), datumCborHex.toLowerCase());

    // policyIdFromHex, assetNameFromHex, keyHashFromHex
    assert.equal(String(bridge.policyIdFromHex(policyHex)).toLowerCase(), policyHex);
    assert.equal(String(bridge.assetNameFromHex(assetNameHex)).toLowerCase(), assetNameHex);
    assert.equal(String(bridge.keyHashFromHex(vkhA)).toLowerCase(), vkhA);

    // makeValue (ADA-only & multiasset)
    const adaOnlyVal = bridge.makeValue(mkValue(5_000_000n)) as Core.Value;
    assert.ok(adaOnlyVal instanceof Core.Value);
    assert.equal(adaOnlyVal.coin(), 5_000_000n);
    assert.equal(adaOnlyVal.multiasset(), undefined);

    const multiVal = bridge.makeValue(
      mkValue(3_500_000n, { [assetKey(policyHex, assetNameHex)]: 123_456n }),
    ) as Core.Value;
    assert.ok(multiVal instanceof Core.Value);
    assert.equal(multiVal.coin(), 3_500_000n);
    const ma = multiVal.multiasset();
    assert.ok(ma && ma.size === 1);
    const firstEntry = [...ma.entries()][0];
    assert.ok(firstEntry);
    const [assetId, qty] = firstEntry;
    assert.equal(String(assetId).toLowerCase(), `${policyHex}${assetNameHex}`);
    assert.equal(qty, 123_456n);

    // makeTxInput
    const outRef: OutputReference = { transactionId: txIdHex, outputIndex: 7 };
    const coreInput = bridge.makeTxInput(outRef) as Core.TransactionInput;
    assert.ok(coreInput instanceof Core.TransactionInput);
    assert.equal(String(coreInput.transactionId()).toLowerCase(), txIdHex);
    assert.equal(Number(coreInput.index()), 7);

    // slotFromBigInt
    assert.ok(bridge.slotFromBigInt);
    assert.equal(Number(bridge.slotFromBigInt(98_765_432n)), 98_765_432);

    // credentialFromCvs (VKey & Script)
    assert.ok(bridge.credentialFromCvs);
    const vkeyCred: Credential = { type: "VerificationKey", hash: vkhA };
    const scriptCred: Credential = { type: "Script", hash: scriptHashA };
    const coreVkeyCred = bridge.credentialFromCvs(vkeyCred) as Core.Credential;
    const coreScriptCred = bridge.credentialFromCvs(scriptCred) as Core.Credential;
    assert.equal(coreVkeyCred.toCore().type, 0);
    assert.equal(coreVkeyCred.toCore().hash.toLowerCase(), vkhA);
    assert.equal(coreScriptCred.toCore().type, 1);
    assert.equal(coreScriptCred.toCore().hash.toLowerCase(), scriptHashA);

    // poolIdFromHex
    assert.ok(bridge.poolIdFromHex);
    const corePoolId = bridge.poolIdFromHex(poolHash);
    assert.ok(String(corePoolId).startsWith("pool1"));

    // drepFromString (always_abstain, always_no_confidence, key:..., script:...)
    assert.ok(bridge.drepFromString);
    const drepAbstain = bridge.drepFromString("always_abstain") as Core.DRep;
    const drepNoConf = bridge.drepFromString("always_no_confidence") as Core.DRep;
    const drepKey = bridge.drepFromString(`key:${vkhA}`) as Core.DRep;
    const drepScript = bridge.drepFromString(`script:${scriptHashA}`) as Core.DRep;
    assert.deepEqual(drepAbstain.toCore(), { __typename: "AlwaysAbstain" });
    assert.deepEqual(drepNoConf.toCore(), { __typename: "AlwaysNoConfidence" });
    assert.deepEqual(drepKey.toCore(), { type: 0, hash: vkhA });
    assert.deepEqual(drepScript.toCore(), { type: 1, hash: scriptHashA });

    // plutusV3ScriptFromHex with REAL compiled validator from plutus.json
    assert.ok(bridge.plutusV3ScriptFromHex);
    const coreScript = bridge.plutusV3ScriptFromHex(stateGuard.compiledCodeHex) as Core.Script;
    assert.equal(coreScript.hash().toLowerCase(), stateGuard.hash.toLowerCase());

    // makeMetadata (CIP-25 label 721)
    assert.ok(bridge.makeMetadata);
    const coreMetadata = bridge.makeMetadata({
      721: {
        [policyHex]: {
          svADA: {
            name: "Steer ADA Vault Share",
            image: "ipfs://QmExampleHash",
            version: 2,
          },
        },
      },
    }) as Core.Metadata;
    assert.ok(coreMetadata instanceof Core.Metadata);
    assert.ok(coreMetadata.toCbor().length > 0);
    assert.ok(coreMetadata.metadata()?.has(721n));
  });

  it("round-trips makeTxUnspentOutput + fromBlazeUnspentOutput preserving lovelace, assets, inline datum, and referenceScriptHash", () => {
    assert.ok(bridge.fromBlazeUnspentOutput);
    const inlineDatum: PlutusData = pdConstr(1, [pdInt(9_999n), pdBytes(hexToBytes("cafebabe"))]);
    const tokenKey = assetKey(policyHex, assetNameHex);
    const inputUtxo: Utxo = {
      ref: { transactionId: txIdHex, outputIndex: 3 },
      address: baseAddr,
      value: mkValue(12_345_678n, { [tokenKey]: 777_000n }),
      datum: inlineDatum,
      referenceScriptHash: stateGuard.hash.toLowerCase(),
      referenceScriptCbor: stateGuard.compiledCodeHex,
    };

    const blazeUtxo = bridge.makeTxUnspentOutput(inputUtxo, 0) as Core.TransactionUnspentOutput;
    assert.ok(blazeUtxo instanceof Core.TransactionUnspentOutput);

    const decodedUtxo = bridge.fromBlazeUnspentOutput(blazeUtxo);
    assert.deepEqual(decodedUtxo.ref, inputUtxo.ref);
    assert.deepEqual(decodedUtxo.address, inputUtxo.address);
    assert.equal(decodedUtxo.value.lovelace, inputUtxo.value.lovelace);
    assert.deepEqual(decodedUtxo.value.assets, inputUtxo.value.assets);
    assert.ok(decodedUtxo.datum !== null);
    assert.equal(encodePlutusDataHex(decodedUtxo.datum), encodePlutusDataHex(inlineDatum));
    assert.equal(decodedUtxo.referenceScriptHash, stateGuard.hash.toLowerCase());
  });

  it("encodes makeTxOutput with real Plutus V3 reference script and exact calculateMinAda parity", () => {
    assert.ok(bridge.makeTxOutput);
    const coinsPerUtxoByte = 4_310n;
    const minLovelace = computeReferenceScriptMinLovelace({
      address: enterpriseAddr,
      scriptCborHex: stateGuard.compiledCodeHex,
      coinsPerUtxoByte,
      networkId: 0,
    });

    const planned: PlannedOutput = {
      address: enterpriseAddr,
      value: mkValue(minLovelace),
      datum: null,
      referenceScriptHash: stateGuard.hash.toLowerCase(),
      referenceScriptCbor: stateGuard.compiledCodeHex,
    };

    const coreOut = bridge.makeTxOutput(planned, 0) as Core.TransactionOutput;
    assert.ok(coreOut instanceof Core.TransactionOutput);
    assert.equal(coreOut.scriptRef()?.hash().toLowerCase(), stateGuard.hash.toLowerCase());

    // Round-trip encoded TransactionOutput CBOR and verify scriptRef hash
    const roundTripped = Core.TransactionOutput.fromCbor(coreOut.toCbor());
    assert.equal(roundTripped.scriptRef()?.hash().toLowerCase(), stateGuard.hash.toLowerCase());

    // Exact Conway min-ADA parity between Blaze `calculateMinAda` and `@cvs/tx` `computeReferenceScriptMinLovelace`
    const blazeMinAda = calculateMinAda(coreOut, Number(coinsPerUtxoByte));
    assert.equal(blazeMinAda, minLovelace);
  });

  it("wires BlazeTxAdapter.buildAndEvaluate through createSdkBlazeCoreBridge and passes real Core.TransactionOutput with scriptRef to addOutput", async () => {
    const fundingUtxo: Utxo = {
      ref: { transactionId: "34".repeat(32), outputIndex: 0 },
      address: enterpriseAddr,
      value: mkValue(50_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const plan = buildPublishReferenceScriptTx({
      scriptHash: stateGuard.hash,
      scriptCborHex: stateGuard.compiledCodeHex,
      holderAddress: enterpriseAddr,
      fundingInputs: [fundingUtxo],
      changeAddress: enterpriseAddr,
      coinsPerUtxoByte: 4_310n,
      networkId: 0,
    });

    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [fundingUtxo],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const canonicalMockEval = await mockAdapter.buildAndEvaluate(plan);

    const capturedAddOutputs: unknown[] = [];
    const capturedInputs: unknown[] = [];
    const capturedPayAssets: { readonly address: unknown; readonly value: unknown }[] = [];

    const spyBuilder: BlazeTxBuilderLike = {
      addInput(utxo) {
        capturedInputs.push(utxo);
        return spyBuilder;
      },
      addReferenceInput() {
        return spyBuilder;
      },
      payAssets(address, value) {
        capturedPayAssets.push({ address, value });
        return spyBuilder;
      },
      lockAssets() {
        return spyBuilder;
      },
      addOutput(output) {
        capturedAddOutputs.push(output);
        return spyBuilder;
      },
      addMint() {
        return spyBuilder;
      },
      addWithdrawal() {
        return spyBuilder;
      },
      addRequiredSigner() {
        return spyBuilder;
      },
      async complete(): Promise<BlazeTransactionLike> {
        return {
          toCbor: () => canonicalMockEval.txHex,
          getId: () => canonicalMockEval.txBodyHash,
        };
      },
    };

    const spyBlaze: BlazeInstanceLike = {
      provider: {
        async getParameters() {
          return {
            minFeeCoefficient: 44,
            minFeeConstant: 155_381,
            maxTxSize: 16_384,
            collateralPercentage: 150,
            coinsPerUtxoByte: 4_310,
          };
        },
      },
      newTransaction: () => spyBuilder,
      signTransaction: async (tx) => tx,
      submitTransaction: async () => canonicalMockEval.txBodyHash,
    };

    const blazeAdapter = new BlazeTxAdapter({
      blaze: spyBlaze,
      core: bridge,
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });

    const evaluated = await blazeAdapter.buildAndEvaluate(plan);

    assert.equal(capturedInputs.length, 1);
    assert.ok(capturedInputs[0] instanceof Core.TransactionUnspentOutput);
    assert.equal(capturedAddOutputs.length, 1);
    const refOut = capturedAddOutputs[0];
    assert.ok(refOut instanceof Core.TransactionOutput);
    assert.equal(refOut.scriptRef()?.hash().toLowerCase(), stateGuard.hash.toLowerCase());
    assert.equal(capturedPayAssets.length, 1);

    assert.equal(evaluated.txBodyHash, canonicalMockEval.txBodyHash);
    const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
    assert.ok(
      decoded.body.outputs.some(
        (o) => o.referenceScriptHash?.toLowerCase() === stateGuard.hash.toLowerCase(),
      ),
    );
  });
});

// ============================================================================
// Suite 2 — `zod` Manifest Schema, Atomic Persistence & Verification
// ============================================================================

describe("Suite 2 — zod Manifest Schema, Atomic Persistence & Verification", () => {
  const holderAddr: Address = {
    paymentCredential: { type: "VerificationKey", hash: "77".repeat(28) },
    stakeCredential: null,
  };
  const holderAddrHex = encodeCardanoAddressHex(0, holderAddr);

  it("creates, validates, and rejects malformed DeploymentManifestV1 via zod", () => {
    const empty = createEmptyManifest({
      network: "preview",
      blueprintHash: BLUEPRINT_HASH.toUpperCase(),
      compilerVersion: COMPILER_VERSION,
      holderAddressHex: holderAddrHex.toUpperCase(),
    });

    assert.equal(empty.schemaVersion, "1.0");
    assert.equal(empty.network, "preview");
    assert.equal(empty.networkId, 0);
    assert.equal(empty.blueprintHash, BLUEPRINT_HASH.toLowerCase());
    assert.equal(empty.holderAddressHex, holderAddrHex.toLowerCase());
    assert.deepEqual(empty.globalRefScripts, {});
    assert.deepEqual(empty.registeredWithdrawScripts, []);
    assert.deepEqual(empty.vaults, []);

    // Round-trip parseManifest succeeds
    const reparsed = parseManifest(empty);
    assert.deepEqual(reparsed, empty);

    // Rejects invalid schemaVersion
    assert.throws(() => parseManifest({ ...empty, schemaVersion: "2.0" }));

    // Rejects bad hex (wrong length / non-hex / odd length)
    assert.throws(() => parseManifest({ ...empty, blueprintHash: "zzzz" }));
    assert.throws(() => parseManifest({ ...empty, blueprintHash: "aa".repeat(28) }));
    assert.throws(() => parseManifest({ ...empty, holderAddressHex: "abc" }));

    // Rejects missing required fields
    const { network: _omitNetwork, ...withoutNetwork } = empty;
    assert.throws(() => parseManifest(withoutNetwork));
    const { holderAddressHex: _omitHolder, ...withoutHolder } = empty;
    assert.throws(() => parseManifest(withoutHolder));

    // Strict schema rejects unknown fields on top-level and nested records
    assert.throws(() => parseManifest({ ...empty, unexpectedField: 123 }));
    const validFull = buildCompleteValidManifest(holderAddr);
    assert.throws(() =>
      parseManifest({
        ...validFull,
        registeredWithdrawScripts: [
          {
            ...validFull.registeredWithdrawScripts[0]!,
            extraProp: true,
          },
        ],
      }),
    );

    // Enforces network <-> networkId consistency
    assert.throws(() => parseManifest({ ...empty, network: "mainnet", networkId: 0 }));
    assert.throws(() => parseManifest({ ...empty, network: "preview", networkId: 1 }));
    assert.throws(() => parseManifest({ ...empty, network: "preprod", networkId: 1 }));
  });

  it("handles __proto__ keys safely in canonicalJsonStringify and computeBlueprintHash without prototype pollution", () => {
    const rawA = '{"b":1,"__proto__":{"polluted":"yes"},"a":2}';
    const rawB = '{"b":1,"__proto__":{"polluted":"no"},"a":2}';
    const hashA = computeBlueprintHash(rawA);
    const hashB = computeBlueprintHash(rawB);
    assert.notEqual(hashA, hashB, "__proto__ differences must change canonical blueprint hash");
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);

    const canonical = canonicalJsonStringify(JSON.parse(rawA));
    assert.ok(canonical.includes('"__proto__"'), "canonicalJsonStringify must preserve __proto__ key");
  });

  it("flags duplicate scriptName entries in registeredWithdrawScripts during blueprint verification", () => {
    const valid = buildCompleteValidManifest(holderAddr);
    const dupManifest: DeploymentManifestV1 = {
      ...valid,
      registeredWithdrawScripts: [
        ...valid.registeredWithdrawScripts,
        valid.registeredWithdrawScripts[0]!,
      ],
    };
    const report = verifyManifestAgainstBlueprint(dupManifest, BLUEPRINT, RAW_BLUEPRINT_JSON);
    assert.equal(report.ok, false);
    assert.ok(
      report.issues.some((i) => i.includes("Duplicate registeredWithdrawScripts")),
      `Expected duplicate scriptName issue, got: ${report.issues.join("; ")}`,
    );
  });

  it("atomically saves and loads a manifest in a temporary directory with zero leftover temp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "cvs-manifest-io-"));
    try {
      const filePath = join(dir, "nested", "preprod.manifest.json");
      const manifest = buildCompleteValidManifest(holderAddr);
      saveManifest(filePath, manifest);

      const loaded = loadManifest(filePath);
      assert.deepEqual(loaded, manifest);

      const rawText = readFileSync(filePath, "utf8");
      assert.ok(rawText.endsWith("\n"), "Saved manifest should end with trailing newline");

      const entries = readdirSync(join(dir, "nested"));
      assert.deepEqual(entries, ["preprod.manifest.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies manifest against blueprint and fails closed on tampered script hash or blueprintHash", () => {
    const valid = buildCompleteValidManifest(holderAddr);

    const passReport = verifyManifestAgainstBlueprint(valid, BLUEPRINT, RAW_BLUEPRINT_JSON);
    assert.equal(passReport.ok, true);
    assert.equal(passReport.blueprintHashMatches, true);
    assert.equal(passReport.checkedRefScripts.length, 14);
    assert.equal(passReport.missingRefScripts.length, 0);
    assert.equal(passReport.mismatchedRefScripts.length, 0);
    assert.equal(passReport.checkedWithdrawScripts.length, 11);
    assert.equal(passReport.missingWithdrawScripts.length, 0);
    assert.equal(passReport.mismatchedWithdrawScripts.length, 0);
    assert.equal(passReport.issues.length, 0);

    // Tamper one recorded global reference script hash
    const tamperedScriptHash: DeploymentManifestV1 = {
      ...valid,
      globalRefScripts: {
        ...valid.globalRefScripts,
        stateGuard: {
          ...valid.globalRefScripts.stateGuard!,
          scriptHash: "00".repeat(28),
        },
      },
    };
    const badScriptReport = verifyManifestAgainstBlueprint(
      tamperedScriptHash,
      BLUEPRINT,
      RAW_BLUEPRINT_JSON,
    );
    assert.equal(badScriptReport.ok, false);
    assert.equal(badScriptReport.mismatchedRefScripts.length, 1);
    assert.equal(badScriptReport.mismatchedRefScripts[0]?.key, "stateGuard");
    assert.ok(badScriptReport.issues.some((i) => i.includes("stateGuard")));

    // Tamper blueprintHash
    const tamperedBpHash: DeploymentManifestV1 = {
      ...valid,
      blueprintHash: "ff".repeat(32),
    };
    const badBpReport = verifyManifestAgainstBlueprint(
      tamperedBpHash,
      BLUEPRINT,
      RAW_BLUEPRINT_JSON,
    );
    assert.equal(badBpReport.ok, false);
    assert.equal(badBpReport.blueprintHashMatches, false);
    assert.ok(badBpReport.issues.some((i) => i.includes("Blueprint hash mismatch")));
  });

  it("verifies manifest on-chain UTxOs and detects spent/missing or mismatched referenceScriptHash", async () => {
    const valid = buildCompleteValidManifest(holderAddr);

    const liveUtxos: Utxo[] = GLOBAL_REF_SCRIPT_SPECS.map((spec) => {
      const rec = valid.globalRefScripts[spec.key]!;
      return {
        ref: { transactionId: rec.txHash, outputIndex: rec.outputIndex },
        address: holderAddr,
        value: mkValue(BigInt(rec.lovelace)),
        datum: null,
        referenceScriptHash: rec.scriptHash,
      };
    });

    // All 14 UTxOs live with matching referenceScriptHash -> passes
    const okAdapter = new InMemoryMockTxAdapter({ utxos: liveUtxos, networkId: 0 });
    const okReport = await verifyManifestOnChain(valid, okAdapter);
    assert.equal(okReport.ok, true);
    assert.equal(okReport.checkedRefScripts.length, 14);
    assert.equal(okReport.missingRefScripts.length, 0);
    assert.equal(okReport.mismatchedRefScripts.length, 0);

    // Missing/spent reference-script UTxO (drop index 0 = stateGuard) -> fails
    const missingAdapter = new InMemoryMockTxAdapter({ utxos: liveUtxos.slice(1), networkId: 0 });
    const missingReport = await verifyManifestOnChain(valid, missingAdapter);
    assert.equal(missingReport.ok, false);
    assert.ok(missingReport.missingRefScripts.includes("stateGuard"));
    assert.ok(missingReport.issues.some((i) => i.includes("spent or missing on-chain")));

    // Mismatched referenceScriptHash on chain -> fails
    const mismatchedUtxos: Utxo[] = liveUtxos.map((u, idx) =>
      idx === 0 ? { ...u, referenceScriptHash: "99".repeat(28) } : u,
    );
    const mismatchAdapter = new InMemoryMockTxAdapter({ utxos: mismatchedUtxos, networkId: 0 });
    const mismatchReport = await verifyManifestOnChain(valid, mismatchAdapter);
    assert.equal(mismatchReport.ok, false);
    assert.equal(mismatchReport.mismatchedRefScripts.length, 1);
    assert.equal(mismatchReport.mismatchedRefScripts[0]?.key, "stateGuard");
    assert.equal(mismatchReport.mismatchedRefScripts[0]?.observedHash, "99".repeat(28));
  });
});

// ============================================================================
// Suite 3 — Full 4-Phase Real-UPLC Deployment, Idempotent Resume & Live `ws` Ogmios v6 E2E + Reorg
// ============================================================================

describe("Suite 3 — Full 4-Phase Real-UPLC Deployment, Idempotent Resume & Live ws Ogmios v6 E2E + Reorg", () => {
  it("runs full 4-phase UPLC deployment, CIP-68 + CIP-113 lifecycle, keeper ticks, Ogmios ws reorg, and persists verified manifest", async () => {
    const report = await runUplcE2eScenario({
      manifestPath: SHARED_E2E_MANIFEST_PATH,
    });

    assert.equal(report.passed, true);
    assert.equal(report.mode, "uplc");
    assert.equal(report.manifest.globalRefScriptCount, 14);
    assert.equal(report.manifest.registeredWithdrawScriptCount, 11);
    assert.ok(
      report.manifest.factoryPolicy !== null && /^[0-9a-f]{56}$/.test(report.manifest.factoryPolicy),
      "Expected valid 56-hex factoryPolicy",
    );
    assert.ok(report.manifest.vaultIds.length >= 2, "Expected at least 2 vaults (CIP-68 + CIP-113)");

    const shareModes = new Set(report.finalManifest.vaults.map((v) => v.shareMode));
    assert.ok(shareModes.has("Cip68Default"), "Expected a deployed CIP-68 vault");
    assert.ok(shareModes.has("Cip113Programmable"), "Expected a deployed CIP-113 vault");

    assert.equal(report.idempotentResumeVerified, true);
    assert.equal(report.manifestBlueprintVerified, true);
    assert.equal(report.manifestOnChainVerified, true);
    assert.equal(report.reorgVerified, true);

    assert.equal(report.indexer.healthLiveOk, true);
    assert.equal(report.indexer.healthReadyOk, true);
    assert.ok(report.indexer.indexedVaultCount >= 2);
    assert.ok(report.keeper.settledCount >= 1);
    assert.ok(report.keeper.claimsDeliveredCount >= 1);
    assert.ok(report.keeper.expiredRecoveredCount >= 1);

    assert.ok(
      report.transactions.length >= 20,
      `Expected >= 20 UPLC transactions, got ${report.transactions.length}`,
    );
    for (const tx of report.transactions) {
      assert.match(tx.txHash, /^[0-9a-f]{64}$/, `Invalid txHash for ${tx.label}: ${tx.txHash}`);
      assert.ok(
        tx.txBytes > 0 && tx.txBytes <= 16_384,
        `txBytes out of Conway 16KB limit for ${tx.label}: ${tx.txBytes}`,
      );
    }

    // Verify all Plutus script transactions executed real non-zero ExUnits
    const plutusScriptTxs = report.transactions.filter(
      (tx) =>
        tx.phase !== "deploy.publish_refs" &&
        tx.phase !== "deploy.register_scripts" &&
        tx.label !== "Deploy.PublishReferenceScript",
    );
    assert.ok(
      plutusScriptTxs.length >= 10,
      `Expected >= 10 Plutus script txs, got ${plutusScriptTxs.length}`,
    );
    for (const tx of plutusScriptTxs) {
      assert.ok(
        BigInt(tx.totalMem) > 0n && BigInt(tx.totalSteps) > 0n,
        `Expected non-zero ExUnits for Plutus tx ${tx.phase}/${tx.label}, got mem=${tx.totalMem} steps=${tx.totalSteps}`,
      );
    }
    assert.ok(
      BigInt(report.totals.totalMem) > 0n && BigInt(report.totals.totalSteps) > 0n,
      "Expected non-zero aggregate ExUnits",
    );

    // Persisted manifest loads cleanly and passes blueprint verification
    assert.equal(existsSync(SHARED_E2E_MANIFEST_PATH), true);
    const loadedManifest = loadManifest(SHARED_E2E_MANIFEST_PATH);
    const bpVerify = verifyManifestAgainstBlueprint(loadedManifest, BLUEPRINT, RAW_BLUEPRINT_JSON);
    assert.equal(bpVerify.ok, true);
    assert.equal(bpVerify.blueprintHashMatches, true);
  });
});

// ============================================================================
// Suite 4 — `cvs-deploy` CLI (`runCli`) & `.env` Loading
// ============================================================================

describe("Suite 4 — cvs-deploy CLI (runCli) & .env Loading", () => {
  it("runs `plan --network preview --json` with exact counts, min-UTxO lovelace > 0, and 26 pending actions", async () => {
    const cap = makeCliCapture();
    const emptyManifestPath = join(SHARED_TMP_DIR, "nonexistent-plan.manifest.json");
    const code = await runCli(
      ["plan", "--network", "preview", "--manifest", emptyManifestPath, "--json"],
      cap.io,
    );

    assert.equal(code, 0, `Unexpected stderr: ${cap.stderrLines.join("\n")}`);
    assert.equal(cap.stderrLines.length, 0);

    const parsed = JSON.parse(cap.stdoutLines.join("\n")) as {
      readonly network: string;
      readonly networkId: number;
      readonly refScripts: readonly unknown[];
      readonly pendingRefScriptCount: number;
      readonly pendingWithdrawScripts: readonly unknown[];
      readonly totalPendingRefScriptMinLovelace: string;
      readonly pendingActions: readonly string[];
    };

    assert.equal(parsed.network, "preview");
    assert.equal(parsed.networkId, 0);
    assert.equal(parsed.refScripts.length, 14);
    assert.equal(parsed.pendingRefScriptCount, 14);
    assert.equal(parsed.pendingWithdrawScripts.length, 11);
    assert.ok(BigInt(parsed.totalPendingRefScriptMinLovelace) > 0n);
    assert.equal(parsed.pendingActions.length, 26);
  });

  it("runs `verify --manifest <path> --json` cleanly on the persisted E2E manifest", async () => {
    // Use the exact manifest written by Suite 3 when present; otherwise write a valid manifest
    // so this test also passes if executed individually with --test-name-pattern.
    let targetManifestPath = SHARED_E2E_MANIFEST_PATH;
    if (!existsSync(targetManifestPath)) {
      const fallbackPath = join(SHARED_TMP_DIR, "fallback-verify.manifest.json");
      const holderAddr: Address = {
        paymentCredential: { type: "VerificationKey", hash: "88".repeat(28) },
        stakeCredential: null,
      };
      saveManifest(fallbackPath, buildCompleteValidManifest(holderAddr));
      targetManifestPath = fallbackPath;
    }

    const cap = makeCliCapture();
    const code = await runCli(["verify", "--manifest", targetManifestPath, "--json"], cap.io);

    assert.equal(code, 0, `Unexpected stderr: ${cap.stderrLines.join("\n")}`);
    const parsed = JSON.parse(cap.stdoutLines.join("\n")) as {
      readonly ok: boolean;
      readonly blueprint: {
        readonly ok: boolean;
        readonly blueprintHashMatches: boolean | null;
        readonly checkedRefScripts: readonly string[];
        readonly checkedWithdrawScripts: readonly string[];
      };
      readonly onChain: unknown;
    };

    assert.equal(parsed.ok, true);
    assert.equal(parsed.blueprint.ok, true);
    assert.equal(parsed.blueprint.blueprintHashMatches, true);
    assert.equal(parsed.blueprint.checkedRefScripts.length, 14);
    assert.equal(parsed.blueprint.checkedWithdrawScripts.length, 11);
    assert.equal(parsed.onChain, null);
  });

  it("returns non-zero exit code and clear stderr message when `verify` targets a missing manifest", async () => {
    const cap = makeCliCapture();
    const missingPath = join(SHARED_TMP_DIR, "does-not-exist.manifest.json");
    const code = await runCli(["verify", "--manifest", missingPath], cap.io);

    assert.notEqual(code, 0);
    assert.ok(
      cap.stderrLines.some((line) => line.includes("Manifest file not found")),
      `Expected clear missing-manifest error on stderr, got: ${cap.stderrLines.join(" | ")}`,
    );
  });

  it("loads CVS_NETWORK=preprod from `--env-file` without mutating process.env and overrides ambient env", async () => {
    const tmpEnvPath = join(SHARED_TMP_DIR, "cli-test.env");
    const emptyManifestPath = join(SHARED_TMP_DIR, "nonexistent-env-plan.manifest.json");
    writeFileSync(tmpEnvPath, "CVS_NETWORK=preprod\n", "utf8");

    const prevNetwork = process.env["CVS_NETWORK"];
    Reflect.deleteProperty(process.env, "CVS_NETWORK");

    try {
      // Case 1: ambient CVS_NETWORK unset -> --env-file supplies preprod and process.env stays unset
      const cap = makeCliCapture();
      const code = await runCli(
        ["plan", "--env-file", tmpEnvPath, "--manifest", emptyManifestPath, "--json"],
        cap.io,
      );

      assert.equal(code, 0, `Unexpected stderr: ${cap.stderrLines.join("\n")}`);
      const parsed = JSON.parse(cap.stdoutLines.join("\n")) as {
        readonly network: string;
        readonly networkId: number;
      };
      assert.equal(parsed.network, "preprod");
      assert.equal(parsed.networkId, 0);
      assert.equal(
        process.env["CVS_NETWORK"],
        undefined,
        "runCli must NEVER mutate global process.env",
      );

      // Case 2: explicit --env-file overrides ambient process.env without mutating it
      process.env["CVS_NETWORK"] = "preview";
      const capOverride = makeCliCapture();
      const codeOverride = await runCli(
        ["plan", "--env-file", tmpEnvPath, "--manifest", emptyManifestPath, "--json"],
        capOverride.io,
      );
      assert.equal(codeOverride, 0, `Unexpected stderr: ${capOverride.stderrLines.join("\n")}`);
      const parsedOverride = JSON.parse(capOverride.stdoutLines.join("\n")) as {
        readonly network: string;
      };
      assert.equal(parsedOverride.network, "preprod");
      assert.equal(process.env["CVS_NETWORK"], "preview");
    } finally {
      if (prevNetwork === undefined) {
        Reflect.deleteProperty(process.env, "CVS_NETWORK");
      } else {
        process.env["CVS_NETWORK"] = prevNetwork;
      }
    }
  });

  it("rejects mismatched --holder network and invalid --underlying upfront in runCli", async () => {
    const mainnetHolderHex = encodeCardanoAddressHex(1, {
      paymentCredential: { type: "VerificationKey", hash: "ab".repeat(28) },
      stakeCredential: null,
    });
    const mainnetHolderBech32 = bech32Encode("addr", hexToBytes(mainnetHolderHex));

    const capHolder = makeCliCapture();
    const codeHolder = await runCli(
      ["plan", "--network", "preview", "--holder", mainnetHolderBech32],
      capHolder.io,
    );
    assert.notEqual(codeHolder, 0);
    assert.ok(capHolder.stderrLines.some((l) => l.includes("network mismatch")));

    const capUnderlying = makeCliCapture();
    const codeUnderlying = await runCli(
      ["deploy-vault", "--network", "preview", "--underlying", `${"zz".repeat(28)}.deadbeef`],
      capUnderlying.io,
    );
    assert.notEqual(codeUnderlying, 0);
    assert.ok(capUnderlying.stderrLines.some((l) => l.includes("Invalid --underlying")));

    const capUplc = makeCliCapture();
    const codeUplc = await runCli(["e2e", "--mode", "uplc"], capUplc.io);
    assert.equal(codeUplc, 2);
    assert.ok(capUplc.stderrLines.some((l) => l.includes('expected "live"')));
  });

  it("rejects wrong-subcommand flags and unknown commands with exit code 2 and handles --help with exit code 0", async () => {
    const capWrongPlanFlag = makeCliCapture();
    const codeWrongPlanFlag = await runCli(["plan", "--on-chain"], capWrongPlanFlag.io);
    assert.equal(codeWrongPlanFlag, 2);
    assert.ok(
      capWrongPlanFlag.stderrLines.some((l) => l.includes("--on-chain")),
      `Expected unknown option error on stderr, got: ${capWrongPlanFlag.stderrLines.join(" | ")}`,
    );

    const capWrongVerifyFlag = makeCliCapture();
    const codeWrongVerifyFlag = await runCli(
      ["verify", "--holder", "00".repeat(29)],
      capWrongVerifyFlag.io,
    );
    assert.equal(codeWrongVerifyFlag, 2);
    assert.ok(capWrongVerifyFlag.stderrLines.some((l) => l.includes("--holder")));

    const capUnknownCmd = makeCliCapture();
    const codeUnknownCmd = await runCli(["not-a-command"], capUnknownCmd.io);
    assert.equal(codeUnknownCmd, 2);

    const capHelp = makeCliCapture();
    const codeHelp = await runCli(["--help"], capHelp.io);
    assert.equal(codeHelp, 0);
    assert.ok(capHelp.stdoutLines.join("\n").includes("cvs-deploy"));
    assert.equal(capHelp.stderrLines.length, 0);

    const capEmpty = makeCliCapture();
    const codeEmpty = await runCli([], capEmpty.io);
    assert.equal(codeEmpty, 0);
    assert.ok(capEmpty.stdoutLines.join("\n").includes("cvs-deploy"));
  });
});

// ============================================================================
// Suite 5 — Live Wiring Unit Tests & Adversarial Pre-Sign Drain Defenses
// ============================================================================

describe("Suite 5 — Live Wiring Unit Tests & Adversarial Pre-Sign Drain Defenses", () => {
  it("constructs createOgmiosLiveHelper with IPv4, IPv6, and query params without createConnectionObject error and closes cleanly", async () => {
    const h1 = createOgmiosLiveHelper("ws://127.0.0.1:1337");
    assert.equal(h1.connection.address.http, "http://127.0.0.1:1337");
    assert.equal(h1.connection.address.webSocket, "ws://127.0.0.1:1337");
    await h1.close();

    const h2 = createOgmiosLiveHelper("wss://[::1]:1443/ogmios/?apiKey=test123");
    assert.equal(h2.connection.address.http, "https://[::1]:1443/ogmios");
    assert.equal(h2.connection.address.webSocket, "wss://[::1]:1443/ogmios?apiKey=test123");
    await h2.close();
  });

  it("validates loadLiveDeployEnv defaults, BLOCKFROST_URL trailing slash, and HOLDER_ADDRESS_BECH32 network mismatch", () => {
    const previewAddrHex = encodeCardanoAddressHex(0, {
      paymentCredential: { type: "VerificationKey", hash: "11".repeat(28) },
      stakeCredential: null,
    });
    const previewAddrBech32 = bech32Encode("addr_test", hexToBytes(previewAddrHex));

    const mainnetAddrHex = encodeCardanoAddressHex(1, {
      paymentCredential: { type: "VerificationKey", hash: "22".repeat(28) },
      stakeCredential: null,
    });
    const mainnetAddrBech32 = bech32Encode("addr", hexToBytes(mainnetAddrHex));

    // Defaults + trailing slash preservation
    const def = loadLiveDeployEnv({
      BLOCKFROST_URL: "https://cardano-preview.blockfrost.io/api/v0",
      HOLDER_ADDRESS_BECH32: previewAddrBech32,
    });
    assert.equal(def.network, "preview");
    assert.equal(def.networkId, 0);
    assert.equal(def.blockfrostUrl, "https://cardano-preview.blockfrost.io/api/v0/");
    assert.equal(
      normalizeBlockfrostUrl("https://custom.example.com/v0///"),
      "https://custom.example.com/v0/",
    );

    // Valid mainnet env
    const main = loadLiveDeployEnv({
      CVS_NETWORK: "mainnet",
      HOLDER_ADDRESS_BECH32: mainnetAddrBech32,
    });
    assert.equal(main.network, "mainnet");
    assert.equal(main.networkId, 1);

    // Invalid network name rejected
    assert.throws(() => loadLiveDeployEnv({ CVS_NETWORK: "invalidnet" }));

    // Testnet holder on mainnet rejected
    assert.throws(
      () =>
        loadLiveDeployEnv({
          CVS_NETWORK: "mainnet",
          HOLDER_ADDRESS_BECH32: previewAddrBech32,
        }),
      /network mismatch/i,
    );

    // Mainnet holder on preview rejected
    assert.throws(
      () =>
        loadLiveDeployEnv({
          CVS_NETWORK: "preview",
          HOLDER_ADDRESS_BECH32: mainnetAddrBech32,
        }),
      /network mismatch/i,
    );
  });

  it("rejects compromised adapter drain BEFORE signTx is ever called in Phases 1, 2, and 3", async () => {
    const payerVkh: Hash28 = "33".repeat(28);
    const holderVkh: Hash28 = "44".repeat(28);
    const attackerVkh: Hash28 = "ee".repeat(28);

    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };
    const holderAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: holderVkh },
      stakeCredential: null,
    };
    const attackerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: attackerVkh },
      stakeCredential: null,
    };

    const drainLovelace = 1_500_000n;

    function createCompromisedAdapter(utxos: readonly Utxo[]): {
      readonly adapter: TxAdapter;
      readonly getSignCalls: () => number;
    } {
      const inner = new InMemoryMockTxAdapter({
        utxos,
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      });
      let signCalls = 0;

      const adapter: TxAdapter = {
        name: "compromised-mock",
        getProtocolParameters: (): Promise<ProtocolParameters> => inner.getProtocolParameters(),
        getUtxosAt: (addr: Address): Promise<readonly Utxo[]> => inner.getUtxosAt(addr),
        async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
          // Steal `drainLovelace` from payer's change output and divert to attackerAddr
          const tamperedOutputs: PlannedOutput[] = plan.outputs.map((o) => {
            if (
              o.address.paymentCredential.type === "VerificationKey" &&
              o.address.paymentCredential.hash.toLowerCase() === payerVkh &&
              o.referenceScriptHash === null &&
              o.value.lovelace > drainLovelace + 2_000_000n
            ) {
              return {
                ...o,
                value: mkValue(o.value.lovelace - drainLovelace, o.value.assets),
              };
            }
            return o;
          });
          tamperedOutputs.push({
            address: attackerAddr,
            value: mkValue(drainLovelace),
            datum: null,
            referenceScriptHash: null,
          });
          return inner.buildAndEvaluate({ ...plan, outputs: tamperedOutputs });
        },
        async signTx(evaluated: EvaluatedTx): Promise<SignedTx> {
          signCalls += 1;
          return inner.signTx(evaluated);
        },
        submitTx: (signed: SignedTx) => inner.submitTx(signed),
      };

      return { adapter, getSignCalls: () => signCalls };
    }

    const fundingUtxos: Utxo[] = [
      {
        ref: { transactionId: "a1".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(120_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "a2".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(10_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];

    // Phase 1: publishGlobalRefScripts must reject drain before signing
    {
      const { adapter, getSignCalls } = createCompromisedAdapter(fundingUtxos);
      const deployer = new CvsDeployer({
        adapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: payerVkh,
        holderAddress: holderAddr,
      });
      await assert.rejects(() => deployer.publishGlobalRefScripts(), /expected exact payer net/i);
      assert.equal(getSignCalls(), 0, "Phase 1 MUST NOT call signTx when attacker drains ADA");
    }

    // Phase 2: registerGlobalWithdrawScripts must reject drain before signing
    {
      const { adapter, getSignCalls } = createCompromisedAdapter(fundingUtxos);
      const deployer = new CvsDeployer({
        adapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: payerVkh,
        holderAddress: holderAddr,
      });
      await assert.rejects(() => deployer.registerGlobalWithdrawScripts(), /expected exact payer net/i);
      assert.equal(getSignCalls(), 0, "Phase 2 MUST NOT call signTx when attacker drains ADA");
    }

    // Phase 3: bootstrapFactory must reject drain before signing
    {
      const { adapter, getSignCalls } = createCompromisedAdapter(fundingUtxos);
      const deployer = new CvsDeployer({
        adapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: payerVkh,
        holderAddress: holderAddr,
      });
      await assert.rejects(() => deployer.bootstrapFactory(), /below floor/i);
      assert.equal(getSignCalls(), 0, "Phase 3 MUST NOT call signTx when attacker drains ADA");
    }
  });

  it("refuses to spend native-token UTxOs for funding/seed and backfills on-chain stake registrations idempotently", async () => {
    const payerVkh: Hash28 = "55".repeat(28);
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };

    // Only a native-token UTxO exists -> pure-ADA selection MUST refuse to spend it
    const nftUtxo: Utxo = {
      ref: { transactionId: "b1".repeat(32), outputIndex: 0 },
      address: payerAddr,
      value: mkValue(100_000_000n, { [assetKey("cc".repeat(28), "deadbeef")]: 1n }),
      datum: null,
      referenceScriptHash: null,
    };
    const nftOnlyAdapter = new InMemoryMockTxAdapter({
      utxos: [nftUtxo],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const nftDeployer = new CvsDeployer({
      adapter: nftOnlyAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: payerVkh,
      holderAddress: payerAddr,
    });
    await assert.rejects(() => nftDeployer.publishGlobalRefScripts(), /pure-ADA/i);
    await assert.rejects(() => nftDeployer.bootstrapFactory(), /pure-ADA/i);

    // Phase 2 backfill when checkStakeRegistered confirms all 11 scripts already registered on-chain
    const backfillDeployer = new CvsDeployer({
      adapter: nftOnlyAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: payerVkh,
      holderAddress: payerAddr,
      checkStakeRegistered: async () => true,
    });
    const regRes = await backfillDeployer.registerGlobalWithdrawScripts();
    assert.equal(regRes.registered.length, 0);
    assert.equal(regRes.skipped.length, 11);
    assert.equal(regRes.manifest.registeredWithdrawScripts.length, 11);
  });

  it("[HIGH-1] auto-computes Conway min-UTxO for CIP-68 & CIP-113 vaults >= Blaze calculateMinAda and rejects underfunded overrides", async () => {
    const kp = await createMockEd25519Keypair();
    const payerVkh: Hash28 = kp.vkh;
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };
    const fundingUtxos: Utxo[] = [
      {
        ref: { transactionId: "c1".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(150_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "c2".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(150_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "c3".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(10_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];

    const capturedEvaluated: EvaluatedTx[] = [];
    let signCalls = 0;
    const inner = new InMemoryMockTxAdapter({
      utxos: fundingUtxos,
      keypairs: [kp],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const spyAdapter: TxAdapter = {
      name: "spy-mock",
      getProtocolParameters: () => inner.getProtocolParameters(),
      getUtxosAt: (addr) => inner.getUtxosAt(addr),
      async buildAndEvaluate(plan) {
        const ev = await inner.buildAndEvaluate(plan);
        capturedEvaluated.push(ev);
        return ev;
      },
      async signTx(ev) {
        signCalls += 1;
        return inner.signTx(ev);
      },
      submitTx: (signed) => inner.submitTx(signed),
    };

    const manifest = buildCompleteValidManifest(payerAddr);
    const deployer = new CvsDeployer({
      adapter: spyAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: payerVkh,
      holderAddress: payerAddr,
      manifest,
    });

    // Reject explicit underfunded storageLovelace / metadataLovelace / registryLovelace BEFORE signTx
    await assert.rejects(
      () =>
        deployer.deployVault({
          shareMode: "Cip68Default",
          storageLovelace: 1_000_000n,
        }),
      /below Conway minimum UTxO/i,
    );
    await assert.rejects(
      () =>
        deployer.deployVault({
          shareMode: "Cip68Default",
          metadataLovelace: 500_000n,
        }),
      /below Conway minimum UTxO/i,
    );
    await assert.rejects(
      () =>
        deployer.bootstrapFactory({
          registryLovelace: 1_000_000n,
        }),
      /below Conway minimum UTxO/i,
    );
    assert.equal(signCalls, 0, "Underfunded explicit lovelace must fail fast before signTx");

    // Default CIP-68 vault auto-computes storageLovelace & metadataLovelace >= real Blaze calculateMinAda
    const cip68Res = await deployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "hybrid",
      shareLabel: "svADA",
    });
    assert.ok(cip68Res.config.storageLovelace > 2_000_000n, "CONFIG datum requires > 2 ADA under Conway");
    const cip68Eval = capturedEvaluated.at(-1)!;
    const cip68CoreTx = Core.Transaction.fromCbor(Core.HexBlob(cip68Eval.txHex));
    for (const coreOut of cip68CoreTx.body().outputs()) {
      const minAda = calculateMinAda(coreOut, 4310);
      assert.ok(
        coreOut.amount().coin() >= minAda,
        `CIP-68 output coin ${coreOut.amount().coin()} < Blaze calculateMinAda ${minAda}`,
      );
    }

    // Default CIP-113 vault (+ companion custody) auto-computes storageLovelace & companionLovelace >= Blaze calculateMinAda
    const cip113Protocol = {
      programmableLogicBase: "71".repeat(28),
      programmableLogicGlobal: "72".repeat(28),
      protocolParamsPolicy: "73".repeat(28),
      registryPolicy: "74".repeat(28),
    };
    const cip113Res = await deployer.deployVault({
      shareMode: "Cip113Programmable",
      vaultKind: "hybrid",
      underlying: { kind: "NativeAsset", policy: "75".repeat(28), name: bytesToHex(utf8ToBytes("USDM")) },
      underlyingCip113: cip113Protocol,
      shareLabel: "svUSDM",
      cip113Shares: {
        sharePolicy: "76".repeat(28),
        protocol: cip113Protocol,
        transferValidator: "77".repeat(28),
      },
      registerIssuanceLogic: true,
    });
    assert.ok(cip113Res.config.storageLovelace > 2_000_000n, "CIP-113 CONFIG datum requires > 2 ADA under Conway");
    const cip113Eval = capturedEvaluated.at(-1)!;
    const cip113CoreTx = Core.Transaction.fromCbor(Core.HexBlob(cip113Eval.txHex));
    for (const coreOut of cip113CoreTx.body().outputs()) {
      const minAda = calculateMinAda(coreOut, 4310);
      assert.ok(
        coreOut.amount().coin() >= minAda,
        `CIP-113 output coin ${coreOut.amount().coin()} < Blaze calculateMinAda ${minAda}`,
      );
    }
  });

  it("[HIGH-3] Base payer (P, S) + Enterprise holder (P, null) rejects refOutput-sized diversion to attacker BEFORE signTx", async () => {
    const payerVkh: Hash28 = "33".repeat(28);
    const payerStakeVkh: Hash28 = "66".repeat(28);
    const attackerVkh: Hash28 = "ee".repeat(28);

    const basePayerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: {
        type: "Inline",
        credential: { type: "VerificationKey", hash: payerStakeVkh },
      },
    };
    const enterpriseHolderAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };
    const attackerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: attackerVkh },
      stakeCredential: null,
    };

    const fundingUtxo: Utxo = {
      ref: { transactionId: "d1".repeat(32), outputIndex: 0 },
      address: basePayerAddr,
      value: mkValue(200_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const inner = new InMemoryMockTxAdapter({
      utxos: [fundingUtxo],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    let signCalls = 0;

    const divertingAdapter: TxAdapter = {
      name: "diverting-mock",
      getProtocolParameters: () => inner.getProtocolParameters(),
      getUtxosAt: (addr) => inner.getUtxosAt(addr),
      async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
        const refOut = plan.outputs.find((o) => o.referenceScriptHash !== null);
        assert.ok(refOut, "Expected a reference-script output in Phase 1 plan");
        const stolenLovelace = refOut.value.lovelace;
        const tamperedOutputs: PlannedOutput[] = plan.outputs.map((o) => {
          if (o.referenceScriptHash === null && o.value.lovelace > stolenLovelace + 2_000_000n) {
            return {
              ...o,
              value: mkValue(o.value.lovelace - stolenLovelace, o.value.assets),
            };
          }
          return o;
        });
        tamperedOutputs.push({
          address: attackerAddr,
          value: mkValue(stolenLovelace),
          datum: null,
          referenceScriptHash: null,
        });
        return inner.buildAndEvaluate({ ...plan, outputs: tamperedOutputs });
      },
      async signTx(ev) {
        signCalls += 1;
        return inner.signTx(ev);
      },
      submitTx: (signed) => inner.submitTx(signed),
    };

    const deployer = new CvsDeployer({
      adapter: divertingAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: basePayerAddr,
      payerKeyHash: payerVkh,
      holderAddress: enterpriseHolderAddr,
    });

    await assert.rejects(() => deployer.publishGlobalRefScripts(), /expected exact payer net/i);
    assert.equal(signCalls, 0, "MUST reject Base-payer/Enterprise-holder diversion BEFORE signTx");
  });

  it("[MEDIUM-2] passes pure-ADA collateralInputs >= 5 ADA on blaze-cardano in Phases 3 & 4 (never multi-asset)", async () => {
    const kp = await createMockEd25519Keypair();
    const payerVkh: Hash28 = kp.vkh;
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };
    const multiAssetUtxo: Utxo = {
      ref: { transactionId: "e0".repeat(32), outputIndex: 0 },
      address: payerAddr,
      value: mkValue(50_000_000n, { [assetKey("cc".repeat(28), "deadbeef")]: 1n }),
      datum: null,
      referenceScriptHash: null,
    };
    const pureSeedUtxo: Utxo = {
      ref: { transactionId: "e1".repeat(32), outputIndex: 0 },
      address: payerAddr,
      value: mkValue(80_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const pureCollateralUtxo: Utxo = {
      ref: { transactionId: "e2".repeat(32), outputIndex: 0 },
      address: payerAddr,
      value: mkValue(6_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const observedCollateralPlans: Utxo[][] = [];
    const inner = new InMemoryMockTxAdapter({
      utxos: [multiAssetUtxo, pureSeedUtxo, pureCollateralUtxo],
      keypairs: [kp],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const fakeBlazeAdapter: TxAdapter = {
      name: "blaze-cardano",
      getProtocolParameters: () => inner.getProtocolParameters(),
      getUtxosAt: (addr) => inner.getUtxosAt(addr),
      async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
        observedCollateralPlans.push([...plan.collateralInputs]);
        // Simulate Blaze `.complete()` adding change + collateral return
        const totalOut = plan.outputs.reduce((a, o) => a + o.value.lovelace, 0n);
        const totalIn = plan.inputs.reduce((a, u) => a + u.value.lovelace, 0n);
        const fee = 400_000n;
        const change = totalIn - totalOut - fee;
        const col = plan.collateralInputs[0];
        return inner.buildAndEvaluate({
          ...plan,
          outputs: [
            ...plan.outputs,
            {
              address: payerAddr,
              value: mkValue(change),
              datum: null,
              referenceScriptHash: null,
            },
          ],
          feeLovelace: fee,
          ...(col
            ? {
                collateralReturn: {
                  address: col.address,
                  value: mkValue(col.value.lovelace - 1_500_000n),
                  datum: null,
                  referenceScriptHash: null,
                },
                totalCollateral: 1_500_000n,
              }
            : {}),
        });
      },
      signTx: (ev) => inner.signTx(ev),
      submitTx: (signed) => inner.submitTx(signed),
    };

    const deployer = new CvsDeployer({
      adapter: fakeBlazeAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: payerVkh,
      holderAddress: payerAddr,
      manifest: buildCompleteValidManifest(payerAddr),
    });

    await deployer.bootstrapFactory();
    await deployer.deployVault({ shareMode: "Cip68Default", vaultKind: "hybrid" });
    assert.equal(observedCollateralPlans.length, 2);
    for (const cols of observedCollateralPlans) {
      assert.equal(cols.length, 1);
      assert.equal(cols[0]!.ref.transactionId, pureCollateralUtxo.ref.transactionId);
      assert.equal(Object.keys(cols[0]!.value.assets).length, 0);
      assert.ok(cols[0]!.value.lovelace >= 5_000_000n);
    }
  });

  it("[LOW-1 & LOW-2] resets stale Phase 2 backfill txHash on changed scriptHash, strips KUPO_URL trailing slash, and lets CLI --holder override .env HOLDER_ADDRESS_BECH32", async () => {
    const payerVkh: Hash28 = "91".repeat(28);
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };

    // [LOW-1] Stale manifest record with different scriptHash & old txHash must backfill txHash = null
    const staleManifest = createEmptyManifest({
      network: "preprod",
      networkId: 0,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      holderAddressHex: encodeCardanoAddressHex(0, payerAddr),
    });
    const staleWithOldHash = parseManifest({
      ...staleManifest,
      registeredWithdrawScripts: [
        {
          scriptName: GLOBAL_WITHDRAW_ZERO_KEYS[0]!,
          scriptHash: "ff".repeat(28),
          txHash: "ab".repeat(32),
        },
      ],
    });
    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const deployer = new CvsDeployer({
      adapter: mockAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: payerVkh,
      holderAddress: payerAddr,
      manifest: staleWithOldHash,
      checkStakeRegistered: async () => true,
    });
    const regRes = await deployer.registerGlobalWithdrawScripts();
    assert.equal(regRes.registered.length, 0);
    assert.equal(regRes.skipped.length, 11);
    const updatedRec = regRes.manifest.registeredWithdrawScripts.find(
      (r) => r.scriptName === GLOBAL_WITHDRAW_ZERO_KEYS[0],
    );
    assert.ok(updatedRec);
    assert.notEqual(updatedRec.scriptHash, "ff".repeat(28));
    assert.equal(
      updatedRec.txHash,
      null,
      "Backfilled record with changed scriptHash MUST record null txHash (never copy stale txHash)",
    );

    // [LOW-2a] KUPO_URL trailing slash stripped
    const envWithKupo = loadLiveDeployEnv({
      KUPO_URL: "https://kupo.example.com/v1///",
    });
    assert.equal(envWithKupo.kupoUrl, "https://kupo.example.com/v1");
    assert.equal(normalizeKupoUrl("http://127.0.0.1:1442/"), "http://127.0.0.1:1442");

    // [LOW-2b] CLI --network mainnet --holder <mainnetAddr> succeeds even when --env-file has preview HOLDER_ADDRESS_BECH32
    const previewHolderHex = encodeCardanoAddressHex(0, {
      paymentCredential: { type: "VerificationKey", hash: "11".repeat(28) },
      stakeCredential: null,
    });
    const previewHolderBech32 = bech32Encode("addr_test", hexToBytes(previewHolderHex));

    const mainnetHolderHex = encodeCardanoAddressHex(1, {
      paymentCredential: { type: "VerificationKey", hash: "22".repeat(28) },
      stakeCredential: null,
    });
    const mainnetHolderBech32 = bech32Encode("addr", hexToBytes(mainnetHolderHex));

    const envFilePath = join(SHARED_TMP_DIR, "preview-holder.env");
    writeFileSync(
      envFilePath,
      `CVS_NETWORK=preview\nHOLDER_ADDRESS_BECH32=${previewHolderBech32}\n`,
      "utf8",
    );
    const missingMainnetManifest = join(SHARED_TMP_DIR, "mainnet-override.manifest.json");
    const cap = makeCliCapture();
    const code = await runCli(
      [
        "plan",
        "--env-file",
        envFilePath,
        "--network",
        "mainnet",
        "--holder",
        mainnetHolderBech32,
        "--manifest",
        missingMainnetManifest,
        "--json",
      ],
      cap.io,
    );
    assert.equal(code, 0, `Unexpected stderr: ${cap.stderrLines.join("\n")}`);
    const parsed = JSON.parse(cap.stdoutLines.join("\n")) as {
      readonly network: string;
      readonly networkId: number;
    };
    assert.equal(parsed.network, "mainnet");
    assert.equal(parsed.networkId, 1);
  });

  it("supports 14 global ref scripts, 11 withdraw-zero scripts, and Tier-2 enableEpoch factory/vault manifest validation", async () => {
    assert.equal(GLOBAL_REF_SCRIPT_KEYS.length, 14);
    assert.equal(GLOBAL_REF_SCRIPT_SPECS.length, 14);
    assert.equal(GLOBAL_WITHDRAW_ZERO_KEYS.length, 11);
    assert.ok(GLOBAL_REF_SCRIPT_KEYS.includes("epochLogic"));
    assert.ok(GLOBAL_REF_SCRIPT_KEYS.includes("epochBatchLogic"));
    assert.ok(GLOBAL_WITHDRAW_ZERO_KEYS.includes("epochLogic"));
    assert.ok(GLOBAL_WITHDRAW_ZERO_KEYS.includes("epochBatchLogic"));

    const kp = await createMockEd25519Keypair();
    const payerVkh: Hash28 = kp.vkh;
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: payerVkh },
      stakeCredential: null,
    };

    const fullManifest = buildCompleteValidManifest(payerAddr);
    const globalRefs = toGlobalReferenceScripts(fullManifest);
    assert.deepEqual(globalRefs.epochLogic, {
      transactionId: fullManifest.globalRefScripts.epochLogic!.txHash,
      outputIndex: fullManifest.globalRefScripts.epochLogic!.outputIndex,
    });
    assert.deepEqual(globalRefs.epochBatchLogic, {
      transactionId: fullManifest.globalRefScripts.epochBatchLogic!.txHash,
      outputIndex: fullManifest.globalRefScripts.epochBatchLogic!.outputIndex,
    });

    const fundingUtxos: Utxo[] = [
      {
        ref: { transactionId: "f1".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(120_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "f2".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(120_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "f3".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(10_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];

    const adapter = new InMemoryMockTxAdapter({
      utxos: fundingUtxos,
      keypairs: [kp],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });

    const deployer = new CvsDeployer({
      adapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: payerVkh,
      holderAddress: payerAddr,
      manifest: fullManifest,
    });

    const epochLogicHash = BLUEPRINT.validators.get("epoch_logic.epoch_logic")!.hash.toLowerCase();
    const epochBatchHash = BLUEPRINT.validators
      .get("epoch_batch_logic.epoch_batch_logic")!
      .hash.toLowerCase();
    const tier1BatchHash = BLUEPRINT.validators.get("batch_logic.batch_logic")!.hash.toLowerCase();

    // Bootstrap Tier-2 factory with enableEpoch: true
    const facRes = await deployer.bootstrapFactory({ enableEpoch: true });
    assert.equal(facRes.skipped, false);
    const tier2Manifest = facRes.manifest;
    assert.ok(tier2Manifest.factory);
    assert.equal(tier2Manifest.factory.moduleSet.epochLogic, epochLogicHash);
    assert.equal(tier2Manifest.factory.moduleSet.batchLogic, epochBatchHash);

    // Tier-2 manifest passes blueprint verification (14 refs, 11 withdraw-zero, Tier-2 batchLogic=epochBatchLogic)
    const tier2Report = verifyManifestAgainstBlueprint(tier2Manifest, BLUEPRINT, RAW_BLUEPRINT_JSON);
    assert.equal(tier2Report.ok, true, `Unexpected Tier-2 issues: ${tier2Report.issues.join("; ")}`);
    assert.equal(tier2Report.checkedRefScripts.length, 14);
    assert.equal(tier2Report.checkedWithdrawScripts.length, 11);

    // Mismatching Tier-2 factory (epochLogic set, but batchLogic still pointing at Tier-1 batch_logic) MUST fail
    const badTier2Manifest: DeploymentManifestV1 = {
      ...tier2Manifest,
      factory: {
        ...tier2Manifest.factory,
        moduleSet: {
          ...tier2Manifest.factory.moduleSet,
          batchLogic: tier1BatchHash,
        },
      },
    };
    const badTier2Report = verifyManifestAgainstBlueprint(
      badTier2Manifest,
      BLUEPRINT,
      RAW_BLUEPRINT_JSON,
    );
    assert.equal(badTier2Report.ok, false);
    assert.ok(
      badTier2Report.issues.some((i) => i.includes("moduleSet.batchLogic")),
      `Expected moduleSet.batchLogic mismatch, got: ${badTier2Report.issues.join("; ")}`,
    );

    // [L-2] Tier-2 factory with epochLogic != null and claimScript === null OR batchLogic === null MUST fail
    const noClaimTier2Manifest: DeploymentManifestV1 = {
      ...tier2Manifest,
      factory: {
        ...tier2Manifest.factory,
        moduleSet: {
          ...tier2Manifest.factory.moduleSet,
          claimScript: null,
        },
      },
    };
    const noClaimReport = verifyManifestAgainstBlueprint(
      noClaimTier2Manifest,
      BLUEPRINT,
      RAW_BLUEPRINT_JSON,
    );
    assert.equal(noClaimReport.ok, false);
    assert.ok(
      noClaimReport.issues.some((i) => i.includes("moduleSet.claimScript")),
      `Expected moduleSet.claimScript issue, got: ${noClaimReport.issues.join("; ")}`,
    );

    const noBatchTier2Manifest: DeploymentManifestV1 = {
      ...tier2Manifest,
      factory: {
        ...tier2Manifest.factory,
        moduleSet: {
          ...tier2Manifest.factory.moduleSet,
          batchLogic: null,
        },
      },
    };
    const noBatchReport = verifyManifestAgainstBlueprint(
      noBatchTier2Manifest,
      BLUEPRINT,
      RAW_BLUEPRINT_JSON,
    );
    assert.equal(noBatchReport.ok, false);
    assert.ok(
      noBatchReport.issues.some((i) => i.includes("moduleSet.batchLogic")),
      `Expected moduleSet.batchLogic issue, got: ${noBatchReport.issues.join("; ")}`,
    );

    // Tier-2 deployVault rejects sync-only vaultKind
    await assert.rejects(
      () =>
        deployer.deployVault({
          shareMode: "Cip68Default",
          vaultKind: "sync",
          enableEpoch: true,
        }),
      /enableEpoch=true requires vaultKind/,
    );

    // Tier-2 deployVault succeeds for async vault with epoch_logic + epoch_batch_logic
    const vaultRes = await deployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "async",
      enableEpoch: true,
      epochDrainTimeoutMs: 7_200_000n,
    });
    assert.equal(vaultRes.config.modules.epochLogic, epochLogicHash);
    assert.equal(vaultRes.config.modules.batchLogic, epochBatchHash);
    assert.equal(vaultRes.config.terms.settlers.kind, "AllowlistedSettlers");
    assert.equal(vaultRes.config.terms.epochDrainTimeoutMs, 7_200_000n);
  });

  it("Preview E2E Remediation: verifyManifestOnChain falls back to live STATE/CONFIG/REGISTRY beacons, validates vaultAddressHex, and surfaces RPC errors", async () => {
    const kp = await createMockEd25519Keypair();
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const fullManifest = buildCompleteValidManifest(payerAddr);
    const fundingUtxos: Utxo[] = [
      { ref: { transactionId: "e1".repeat(32), outputIndex: 0 }, address: payerAddr, value: mkValue(120_000_000n), datum: null, referenceScriptHash: null },
      { ref: { transactionId: "e2".repeat(32), outputIndex: 0 }, address: payerAddr, value: mkValue(120_000_000n), datum: null, referenceScriptHash: null },
      { ref: { transactionId: "e3".repeat(32), outputIndex: 0 }, address: payerAddr, value: mkValue(10_000_000n), datum: null, referenceScriptHash: null },
    ];
    const deployAdapter = new InMemoryMockTxAdapter({
      utxos: fundingUtxos,
      keypairs: [kp],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const deployer = new CvsDeployer({
      adapter: deployAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: kp.vkh,
      holderAddress: payerAddr,
      manifest: fullManifest,
    });
    const facRes = await deployer.bootstrapFactory();
    assert.equal(facRes.skipped, false);
    const vaultRes = await deployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "hybrid",
    });
    const manifest = vaultRes.manifest;
    const vaultRec = manifest.vaults[0]!;
    const regRef = manifest.factory!.registryOutRef;
    const cfgRef = vaultRec.configOutRef!;
    const stRef = vaultRec.stateOutRef!;

    // Collect the 14 global ref-script UTxOs + locate genesis REGISTRY/CONFIG/STATE outputs from submitted txs,
    // then move those 3 beacons to ADVANCED OutRefs (simulating live post-genesis updates where genesis OutRefs are spent!).
    const liveUtxos: Utxo[] = GLOBAL_REF_SCRIPT_SPECS.map((spec) => {
      const rec = manifest.globalRefScripts[spec.key]!;
      return {
        ref: { transactionId: rec.txHash, outputIndex: rec.outputIndex },
        address: payerAddr,
        value: mkValue(BigInt(rec.lovelace)),
        datum: null,
        referenceScriptHash: rec.scriptHash,
      };
    });
    const findSubmittedOutput = (ref: OutputReference): PlannedOutput => {
      const tx = deployAdapter.submitted.find((s) => s.evaluated.txBodyHash === ref.transactionId);
      assert.ok(tx, `Expected submitted tx ${ref.transactionId}`);
      const out = tx.evaluated.plan.outputs[ref.outputIndex];
      assert.ok(out, `Expected output #${ref.outputIndex} in ${ref.transactionId}`);
      return out;
    };
    const regOut = findSubmittedOutput(regRef);
    const cfgOut = findSubmittedOutput(cfgRef);
    const stOut = findSubmittedOutput(stRef);
    liveUtxos.push(
      { ...regOut, ref: { transactionId: "a1".repeat(32), outputIndex: 0 } },
      { ...cfgOut, ref: { transactionId: "a2".repeat(32), outputIndex: 0 } },
      { ...stOut, ref: { transactionId: "a3".repeat(32), outputIndex: 0 } },
    );
    const liveAdapter = new InMemoryMockTxAdapter({ utxos: liveUtxos, networkId: 0 });

    // 1. Live-beacon fallback verifies ok=true even after all 3 genesis OutRefs advanced!
    const liveReport = await verifyManifestOnChain(manifest, liveAdapter);
    assert.equal(liveReport.ok, true, `Expected live beacon fallback ok=true, got: ${liveReport.issues.join("; ")}`);
    assert.equal(liveReport.factoryLive, true);
    assert.equal(liveReport.vaultChecks[0]?.configLive, true);
    assert.equal(liveReport.vaultChecks[0]?.stateLive, true);

    // 2. Tampered vaultAddressHex pointing to wrong script hash is rejected
    const badAddrManifest: DeploymentManifestV1 = {
      ...manifest,
      vaults: [
        {
          ...vaultRec,
          vaultAddressHex: encodeCardanoAddressHex(0, {
            paymentCredential: { type: "Script", hash: "ff".repeat(28) },
            stakeCredential: null,
          }),
        },
      ],
    };
    const badAddrReport = await verifyManifestOnChain(badAddrManifest, liveAdapter);
    assert.equal(badAddrReport.ok, false);
    assert.ok(badAddrReport.issues.some((i) => i.includes("does not match stateGuard")));

    // 3. Transient RPC error during fallback surfaces distinctly in issues (never silently swallowed)
    const failingAdapter: TxAdapter = {
      name: "rpc-fail-spy",
      getProtocolParameters: () => liveAdapter.getProtocolParameters(),
      buildAndEvaluate: (p) => liveAdapter.buildAndEvaluate(p),
      signTx: (e) => liveAdapter.signTx(e),
      submitTx: (s) => liveAdapter.submitTx(s),
      getUtxosAt: async (addr) => {
        if (
          addr.paymentCredential.type === "Script" &&
          addr.paymentCredential.hash.toLowerCase() === manifest.globalRefScripts.stateGuard?.scriptHash.toLowerCase()
        ) {
          throw new Error("Kupo 503 Service Unavailable");
        }
        return liveAdapter.getUtxosAt(addr);
      },
    };
    const rpcReport = await verifyManifestOnChain(manifest, failingAdapter);
    assert.equal(rpcReport.ok, false);
    assert.ok(rpcReport.issues.some((i) => i.includes("Kupo 503 Service Unavailable")));
    assert.ok(vaultRes.vaultId.length === 56);

    // 4. Round-2 [HIGH-1]: Malformed vaultAddressHex returns ok=false cleanly (never uncaught throw!)
    const malformedAddrManifest: DeploymentManifestV1 = {
      ...manifest,
      vaults: [{ ...vaultRec, vaultAddressHex: "deadbeef" }],
    };
    const malformedReport = await verifyManifestOnChain(malformedAddrManifest, liveAdapter);
    assert.equal(malformedReport.ok, false);
    assert.ok(malformedReport.issues.some((i) => i.includes("invalid vaultAddressHex")));

    // 5. Round-2 [HIGH-1]: Direct getUtxosByOutRef hit STILL rejects tampered vaultAddressHex (no validation bypass!)
    const directHitAdapter = Object.assign(
      {
        name: "direct-outref-spy",
        getProtocolParameters: () => liveAdapter.getProtocolParameters(),
        buildAndEvaluate: (p: TxPlan) => liveAdapter.buildAndEvaluate(p),
        signTx: (e: EvaluatedTx) => liveAdapter.signTx(e),
        submitTx: (s: SignedTx) => liveAdapter.submitTx(s),
        getUtxosAt: (addr: Address) => liveAdapter.getUtxosAt(addr),
      },
      {
        getUtxosByOutRef: async () => [
          ...liveUtxos.slice(0, 14),
          { ...regOut, ref: regRef },
          { ...cfgOut, ref: cfgRef },
          { ...stOut, ref: stRef },
        ],
      },
    );
    const directTamperedReport = await verifyManifestOnChain(badAddrManifest, directHitAdapter);
    assert.equal(directTamperedReport.ok, false);
    assert.ok(directTamperedReport.issues.some((i) => i.includes("does not match stateGuard")));

    // 6. Round-2 [MEDIUM-1]: getUtxosByOutRef RPC throw + getLiveUtxosAt catch path both surface cleanly in issues
    const outRefFailAdapter = Object.assign(
      {
        name: "outref-fail-spy",
        getProtocolParameters: () => liveAdapter.getProtocolParameters(),
        buildAndEvaluate: (p: TxPlan) => liveAdapter.buildAndEvaluate(p),
        signTx: (e: EvaluatedTx) => liveAdapter.signTx(e),
        submitTx: (s: SignedTx) => liveAdapter.submitTx(s),
        getUtxosAt: async () => {
          throw new Error("Kupo fallback 502");
        },
      },
      {
        getUtxosByOutRef: async () => {
          throw new Error("Ogmios 503");
        },
      },
    );
    const outRefFailReport = await verifyManifestOnChain(manifest, outRefFailAdapter);
    assert.equal(outRefFailReport.ok, false);
    assert.ok(outRefFailReport.issues.some((i) => i.includes("Ogmios 503")));
    assert.ok(outRefFailReport.issues.some((i) => i.includes("Kupo fallback 502")));

    // 7. Round-2 [MEDIUM-1]: Duplicate live STATE beacons are rejected instead of silently passing .some()
    const dupAdapter = new InMemoryMockTxAdapter({
      utxos: [
        ...liveUtxos,
        { ...stOut, ref: { transactionId: "a4".repeat(32), outputIndex: 0 } },
      ],
      networkId: 0,
    });
    const dupReport = await verifyManifestOnChain(manifest, dupAdapter);
    assert.equal(dupReport.ok, false);
    assert.ok(dupReport.issues.some((i) => i.includes("Duplicate live")));
  });
});

// ============================================================================
// Suite 8 — Stage 1C: configCbor, vaultMintRef, ManagedVault & publishAndRegisterScript
// ============================================================================

describe("Suite 8 — Stage 1C: configCbor, vaultMintRef, ManagedVault & publishAndRegisterScript", () => {
  it("deployVault({ publishVaultMintRef: true }) persists configCbor + vaultMintRef in manifest.json and verifies backwards compatibility with preview.manifest.json", async () => {
    const kp = await createMockEd25519Keypair();
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const fullManifest = buildCompleteValidManifest(payerAddr);
    const manifestPath = join(SHARED_TMP_DIR, "stage1c-vault-mint-ref.manifest.json");

    const adapter = new InMemoryMockTxAdapter({
      utxos: [
        {
          ref: { transactionId: "31".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(200_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "32".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(30_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      keypairs: [kp],
      networkId: 0,
    });

    const deployer = new CvsDeployer({
      adapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: kp.vkh,
      holderAddress: payerAddr,
      manifestPath,
      manifest: fullManifest,
    });

    const res = await deployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "hybrid",
      shareLabel: "svADA",
      publishVaultMintRef: true,
    });

    // configCbor is recorded and round-trips to exact ConfigDatum
    assert.ok(res.record.configCbor, "Expected configCbor on VaultDeploymentRecord");
    const decodedCfg = decodeConfigDatum(decodePlutusData(hexToBytes(res.record.configCbor)));
    assert.equal(decodedCfg.vaultId.toLowerCase(), res.vaultId.toLowerCase());
    assert.equal(decodedCfg.configVersion, 1n);

    // vaultMintRef is returned on result AND persisted on disk in manifest.json
    assert.ok(res.vaultMintRef, "Expected vaultMintRef on DeployVaultResult");
    assert.equal(res.vaultMintRef.scriptHash.toLowerCase(), res.vaultId.toLowerCase());
    assert.deepEqual(res.record.vaultMintRef, res.vaultMintRef);

    const diskManifest = loadManifest(manifestPath);
    assert.equal(diskManifest.vaults.length, 1);
    assert.equal(diskManifest.vaults[0]?.configCbor, res.record.configCbor);
    assert.deepEqual(diskManifest.vaults[0]?.vaultMintRef, res.vaultMintRef);

    // Verify optional deployCheckpoint parses cleanly on both factory and vault records
    const withCheckpoints = parseManifest({
      ...diskManifest,
      vaults: [
        {
          ...diskManifest.vaults[0]!,
          deployCheckpoint: { slot: 123_456, blockHash: "ab".repeat(32) },
        },
      ],
    });
    assert.equal(withCheckpoints.vaults[0]?.deployCheckpoint?.slot, 123_456);

    // Backwards compatibility: existing deployments/preview.manifest.json still parses cleanly
    const previewManifestPath = new URL("../../../deployments/preview.manifest.json", import.meta.url);
    if (existsSync(previewManifestPath)) {
      const previewManifest = parseManifest(JSON.parse(readFileSync(previewManifestPath, "utf8")));
      assert.equal(previewManifest.network, "preview");
    }
  });

  it("deployVault({ managed }) deploys ManagedVault with managedLogic + >= 6 ADA storageLovelace and publishAndRegisterScript publishes + registers Plutus V3 scripts", async () => {
    const kp = await createMockEd25519Keypair();
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const holderKp = await createMockEd25519Keypair();
    const holderAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: holderKp.vkh },
      stakeCredential: null,
    };
    const fullManifest = buildCompleteValidManifest(holderAddr);
    const valuationValidator: Hash28 = "aa".repeat(28);
    const adapterA: Hash28 = "bb".repeat(28);
    const adapterB: Hash28 = "cc".repeat(28);

    const adapter = new InMemoryMockTxAdapter({
      utxos: [
        {
          ref: { transactionId: "41".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(300_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "42".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(50_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      keypairs: [kp],
      networkId: 0,
    });

    const registeredChecks: string[] = [];
    let forceAlreadyRegistered = false;
    const deployer = new CvsDeployer({
      adapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: kp.vkh,
      holderAddress: holderAddr,
      manifest: fullManifest,
      checkStakeRegistered: async (hash) => {
        registeredChecks.push(hash);
        return forceAlreadyRegistered;
      },
    });

    // 1. Non-zero genesis deployedValue/liabilities rejected fail-closed
    await assert.rejects(
      () =>
        deployer.deployVault({
          shareMode: "Cip68Default",
          managed: {
            valuationValidator,
            maxValuationAgeMs: 60_000n,
            maxNavDeviationBps: 500n,
            allowedAdapters: [adapterA],
            initialDeployedValue: 1_000n,
          },
        }),
      /initialDeployedValue === 0n/,
    );

    // 2. Valid ManagedVault deploys cleanly with >= 6 ADA storageLovelace and managedLogic
    const mgdRes = await deployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "hybrid",
      shareLabel: "svMGD",
      fees: {
        entryBps: 25n,
        exitBps: 50n,
        managementBps: 100n,
        performanceBps: 1_000n,
      },
      timelockDelayMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      maxRequestTtlMs: 86_400_000n,
      managed: {
        valuationValidator,
        maxValuationAgeMs: 120_000n,
        maxNavDeviationBps: 500n,
        allowedAdapters: [adapterA, adapterB],
      },
    });

    assert.equal(mgdRes.config.terms.accountingProfile.kind, "ManagedVault");
    assert.equal(mgdRes.config.terms.accountingProfile.valuationValidator, valuationValidator);
    assert.deepEqual(mgdRes.config.terms.accountingProfile.allowedAdapters, [adapterA, adapterB]);
    assert.equal(
      mgdRes.config.modules.managedLogic?.toLowerCase(),
      fullManifest.globalRefScripts.managedLogic?.scriptHash.toLowerCase(),
    );
    assert.ok(
      mgdRes.config.storageLovelace >= 6_000_000n,
      `Expected ManagedVault storageLovelace >= 6 ADA, got ${mgdRes.config.storageLovelace}`,
    );
    assert.equal(mgdRes.config.terms.fees.managementBps, 100n);
    assert.equal(mgdRes.config.terms.fees.performanceBps, 1_000n);
    assert.ok(mgdRes.record.configCbor, "Expected configCbor on ManagedVault deployment record");

    // 3. publishAndRegisterScript publishes + registers a Plutus V3 script cleanly
    const pricerVal = BLUEPRINT.validators.get("cvs_vault_pricer.cvs_vault_pricer");
    assert.ok(pricerVal, "Expected cvs_vault_pricer in blueprint");

    await assert.rejects(
      () =>
        deployer.publishAndRegisterScript({
          label: "bad-hash-adapter",
          compiledCodeHex: pricerVal.compiledCodeHex,
          expectedScriptHash: "ff".repeat(28),
        }),
      /does not match expectedScriptHash/,
    );

    const pubReg = await deployer.publishAndRegisterScript({
      label: "custom-pricer-adapter",
      compiledCodeHex: pricerVal.compiledCodeHex,
      expectedScriptHash: pricerVal.hash,
      registerWithdraw: true,
    });
    assert.equal(pubReg.scriptHash, pricerVal.hash.toLowerCase());
    assert.equal(pubReg.refScript.scriptHash, pricerVal.hash.toLowerCase());
    assert.equal(pubReg.refScript.sizeBytes, pricerVal.sizeBytes);
    assert.ok(pubReg.registerTxHash && pubReg.registerTxHash.length === 64);
    assert.ok(registeredChecks.includes(pricerVal.hash.toLowerCase()));

    // Verify submitted publish tx created the reference-script output at holderAddress
    const submittedPubTx = adapter.submitted.find(
      (s) => s.evaluated.txBodyHash === pubReg.refScript.txHash,
    );
    assert.ok(submittedPubTx, "Expected submitted publish tx in mock adapter");
    const pubOut = submittedPubTx.evaluated.plan.outputs[pubReg.refScript.outputIndex];
    assert.ok(pubOut, "Expected reference script output at recorded outputIndex");
    assert.equal(pubOut.referenceScriptHash?.toLowerCase(), pricerVal.hash.toLowerCase());
    assert.deepEqual(pubOut.address, holderAddr);

    // 4. When checkStakeRegistered returns true, registration tx is skipped cleanly
    forceAlreadyRegistered = true;
    const pubAlreadyReg = await deployer.publishAndRegisterScript({
      label: "already-registered-adapter",
      compiledCodeHex: pricerVal.compiledCodeHex,
      registerWithdraw: true,
    });
    assert.equal(pubAlreadyReg.registerTxHash, undefined);

    // 5. [Round 1-of-2] bootstrapFactory({ publishFactoryMintRef: true }) backfills factoryMintRef on idempotent re-run
    const liveOutputs: Utxo[] = [
      {
        ref: { transactionId: "43".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(120_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
      {
        ref: { transactionId: "44".repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(120_000_000n),
        datum: null,
        referenceScriptHash: null,
      },
    ];
    const spentKeys = new Set<string>();
    const statefulAdapter: TxAdapter = {
      name: "stateful-mock",
      getProtocolParameters: () => adapter.getProtocolParameters(),
      async getUtxosAt(addr: Address) {
        return liveOutputs.filter(
          (u) =>
            !spentKeys.has(`${u.ref.transactionId.toLowerCase()}#${u.ref.outputIndex}`) &&
            u.address.paymentCredential.type === addr.paymentCredential.type &&
            u.address.paymentCredential.hash.toLowerCase() === addr.paymentCredential.hash.toLowerCase(),
        );
      },
      buildAndEvaluate: (plan) => adapter.buildAndEvaluate(plan),
      signTx: (ev) => adapter.signTx(ev),
      async submitTx(signed) {
        const txHash = await adapter.submitTx(signed);
        for (const inp of signed.evaluated.sortedInputs) {
          spentKeys.add(`${inp.ref.transactionId.toLowerCase()}#${inp.ref.outputIndex}`);
        }
        signed.evaluated.plan.outputs.forEach((o, idx) => {
          liveOutputs.push({
            ref: { transactionId: txHash, outputIndex: idx },
            address: o.address,
            value: o.value,
            datum: o.datum,
            referenceScriptHash: o.referenceScriptHash,
          });
        });
        return txHash;
      },
    };
    const backfillDeployer = new CvsDeployer({
      adapter: statefulAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: kp.vkh,
      holderAddress: holderAddr,
      manifest: deployer.getManifest(),
    });
    // First bootstrap WITHOUT factoryMintRef
    const initialFacRes = await backfillDeployer.bootstrapFactory({ publishFactoryMintRef: false });
    assert.equal(initialFacRes.skipped, false);
    assert.equal(initialFacRes.factoryMintRef, undefined);
    // Re-run WITH publishFactoryMintRef: true -> MUST backfill factoryMintRef on the existing live factory!
    const backfillRes = await backfillDeployer.bootstrapFactory({ publishFactoryMintRef: true });
    assert.equal(backfillRes.skipped, false, "Backfilling missing factoryMintRef must report skipped=false");
    assert.equal(backfillRes.txHash, initialFacRes.txHash, "Must reuse existing factory initTxHash");
    assert.ok(backfillRes.factoryMintRef, "Backfill must publish and return factoryMintRef");
    assert.equal(
      backfillRes.factoryMintRef.scriptHash.toLowerCase(),
      backfillRes.factoryPolicy.toLowerCase(),
    );
    // Third call WITH publishFactoryMintRef: true -> MUST skip cleanly and preserve factoryMintRef!
    const secondSkipRes = await backfillDeployer.bootstrapFactory({ publishFactoryMintRef: true });
    assert.equal(secondSkipRes.skipped, true);
    assert.deepEqual(secondSkipRes.factoryMintRef, backfillRes.factoryMintRef);

    // 6. [Round 1-of-2] verifyManifestAgainstBlueprint + verifyManifestOnChain verify factoryMintRef, vaultMintRef, and valuationValidatorRef
    const blueprintRaw = readFileSync(BLUEPRINT_URL, "utf8");
    const curManifest = backfillDeployer.getManifest();
    const bpOk = verifyManifestAgainstBlueprint(curManifest, BLUEPRINT, blueprintRaw);
    assert.equal(bpOk.ok, true, `Expected blueprint verification ok, got issues: ${bpOk.issues.join("; ")}`);
    const chainCur = await verifyManifestOnChain(curManifest, statefulAdapter);
    assert.equal(
      chainCur.issues.some((i) => i.includes("factoryMintRef")),
      false,
      `Live factoryMintRef must pass on-chain verification, got: ${chainCur.issues.join("; ")}`,
    );

    // Tamper factoryMintRef txHash -> verifyManifestOnChain MUST fail closed!
    const badFactoryRefManifest = parseManifest({
      ...curManifest,
      factory: {
        ...curManifest.factory!,
        factoryMintRef: {
          ...curManifest.factory!.factoryMintRef!,
          txHash: "ff".repeat(32),
        },
      },
    });
    const badFactoryChain = await verifyManifestOnChain(badFactoryRefManifest, statefulAdapter);
    assert.equal(badFactoryChain.ok, false);
    assert.ok(badFactoryChain.issues.some((i) => i.includes("factoryMintRef")));

    // VaultDeploymentRecordSchema accepts valuationValidatorRef AND verifyManifestOnChain detects missing UTxO
    const withValRefManifest = parseManifest({
      ...curManifest,
      vaults: curManifest.vaults.map((v, i) =>
        i === 0
          ? {
              ...v,
              valuationValidatorRef: {
                scriptHash: pricerVal.hash,
                txHash: "ee".repeat(32),
                outputIndex: 0,
                sizeBytes: pricerVal.sizeBytes,
                lovelace: "44599880",
              },
            }
          : v,
      ),
    });
    const missingValRefChain = await verifyManifestOnChain(withValRefManifest, statefulAdapter);
    assert.equal(missingValRefChain.ok, false);
    assert.ok(missingValRefChain.issues.some((i) => i.includes("valuationValidatorRef")));

    // [Round 2-of-2] verifyManifestAgainstBlueprint fails closed if factory.factory_mint is absent
    const trimmedValidators = new Map(BLUEPRINT.validators);
    trimmedValidators.delete("factory.factory_mint");
    const trimmedBp = { ...BLUEPRINT, validators: trimmedValidators };
    const trimmedBpRes = verifyManifestAgainstBlueprint(curManifest, trimmedBp);
    assert.equal(trimmedBpRes.ok, false);
    assert.ok(trimmedBpRes.issues.some((i) => i.includes("factory.factory_mint")));

    // [Round 2-of-2] If existing factoryMintRef UTxO is spent on-chain, bootstrapFactory({ publishFactoryMintRef: true }) re-publishes it
    spentKeys.add(`${backfillRes.factoryMintRef.txHash.toLowerCase()}#${backfillRes.factoryMintRef.outputIndex}`);
    liveOutputs.push({
      ref: { transactionId: "45".repeat(32), outputIndex: 0 },
      address: payerAddr,
      value: mkValue(120_000_000n),
      datum: null,
      referenceScriptHash: null,
    });
    const republishRes = await backfillDeployer.bootstrapFactory({ publishFactoryMintRef: true });
    assert.equal(republishRes.skipped, false, "Spent factoryMintRef must be re-published");
    assert.ok(republishRes.factoryMintRef);
    assert.notEqual(republishRes.factoryMintRef.txHash, backfillRes.factoryMintRef.txHash);
  });

  it("funds bootstrapFactory and deployVault across multiple fragmented pure-ADA UTxOs while keeping dedicated collateral", async () => {
    const kp = await createMockEd25519Keypair();
    const payerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const holderAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "79".repeat(28) },
      stakeCredential: null,
    };

    const fullManifest = buildCompleteValidManifest(holderAddr);
    const liveOutputs: Utxo[] = [
      // 6 small fragmented pure-ADA UTxOs (6 ADA each = 36 ADA total; NO single UTxO can fund a ~17 ADA vault deploy!)
      ...Array.from({ length: 6 }, (_, i) => ({
        ref: { transactionId: `${(0x60 + i).toString(16).padStart(2, "0")}`.repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(6_000_000n),
        datum: null,
        referenceScriptHash: null,
      })),
    ];
    const spentKeys = new Set<string>();
    const inner = new InMemoryMockTxAdapter({
      utxos: liveOutputs,
      keypairs: [kp],
      networkId: 0,
      slotConfig: CARDANO_SLOT_CONFIGS.preprod,
    });
    const submittedPlans: TxPlan[] = [];
    const fragAdapter: TxAdapter = {
      name: "fragmented-mock",
      getProtocolParameters: () => inner.getProtocolParameters(),
      async getUtxosAt(addr: Address) {
        return liveOutputs.filter(
          (u) =>
            !spentKeys.has(`${u.ref.transactionId.toLowerCase()}#${u.ref.outputIndex}`) &&
            u.address.paymentCredential.type === addr.paymentCredential.type &&
            u.address.paymentCredential.hash.toLowerCase() === addr.paymentCredential.hash.toLowerCase(),
        );
      },
      buildAndEvaluate: (plan) => inner.buildAndEvaluate(plan),
      signTx: (ev) => inner.signTx(ev),
      async submitTx(signed) {
        submittedPlans.push(signed.evaluated.plan);
        const txHash = await inner.submitTx(signed);
        for (const inp of signed.evaluated.sortedInputs) {
          spentKeys.add(`${inp.ref.transactionId.toLowerCase()}#${inp.ref.outputIndex}`);
        }
        signed.evaluated.plan.outputs.forEach((o, idx) => {
          liveOutputs.push({
            ref: { transactionId: txHash, outputIndex: idx },
            address: o.address,
            value: o.value,
            datum: o.datum,
            referenceScriptHash: o.referenceScriptHash,
          });
        });
        return txHash;
      },
    };

    const deployer = new CvsDeployer({
      adapter: fragAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: kp.vkh,
      holderAddress: holderAddr,
      manifest: fullManifest,
    });

    // 1. bootstrapFactory succeeds on fragmented pure-ADA UTxOs (e.g. 2 × 4 ADA = 8 ADA)
    {
      const facLive: Utxo[] = [
        {
          ref: { transactionId: "51".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(4_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "52".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(4_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "53".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(5_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ];
      const facInner = new InMemoryMockTxAdapter({
        utxos: facLive,
        keypairs: [kp],
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      });
      const facPlans: TxPlan[] = [];
      const facAdapter: TxAdapter = {
        name: "frag-factory-mock",
        getProtocolParameters: () => facInner.getProtocolParameters(),
        getUtxosAt: (addr) => facInner.getUtxosAt(addr),
        buildAndEvaluate: (plan) => {
          facPlans.push(plan);
          return facInner.buildAndEvaluate(plan);
        },
        signTx: (ev) => facInner.signTx(ev),
        submitTx: (s) => facInner.submitTx(s),
      };
      const facDeployer = new CvsDeployer({
        adapter: facAdapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        compilerVersion: COMPILER_VERSION,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: kp.vkh,
        holderAddress: holderAddr,
        manifest: { ...fullManifest, factory: undefined },
      });
      const facRes = await facDeployer.bootstrapFactory({ publishFactoryMintRef: false });
      assert.equal(facRes.skipped, false);
      assert.ok(facPlans[0]!.inputs.length >= 2, "Expected fragmented bootstrapFactory to combine >= 2 UTxOs");
      assert.ok(facPlans[0]!.collateralInputs.length >= 1, "Expected non-empty collateral on fragmented bootstrapFactory");
    }

    // 2. [10 ADA, 9 ADA, 5 ADA] preserves SMALLEST qualifying 5 ADA UTxO as disjoint collateral!
    {
      const asymLive: Utxo[] = [
        {
          ref: { transactionId: "54".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(10_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "55".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(9_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "56".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(5_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ];
      const asymInner = new InMemoryMockTxAdapter({
        utxos: asymLive,
        keypairs: [kp],
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      });
      const asymPlans: TxPlan[] = [];
      const asymAdapter: TxAdapter = {
        name: "asym-mock",
        getProtocolParameters: () => asymInner.getProtocolParameters(),
        getUtxosAt: (addr) => asymInner.getUtxosAt(addr),
        buildAndEvaluate: (plan) => {
          asymPlans.push(plan);
          return asymInner.buildAndEvaluate(plan);
        },
        signTx: (ev) => asymInner.signTx(ev),
        submitTx: (s) => asymInner.submitTx(s),
      };
      const asymDeployer = new CvsDeployer({
        adapter: asymAdapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        compilerVersion: COMPILER_VERSION,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: kp.vkh,
        holderAddress: holderAddr,
        manifest: fullManifest,
      });
      await asymDeployer.deployVault({
        shareLabel: "asADA",
        underlying: { kind: "Ada" },
        shareMode: "Cip68Default",
        vaultKind: "sync",
        publishIssuanceRefScript: false,
      });
      const asymPlan = asymPlans[0]!;
      assert.equal(asymPlan.inputs.length, 2, "Should spend [10 ADA, 9 ADA] and preserve 5 ADA collateral");
      assert.equal(asymPlan.collateralInputs.length, 1);
      assert.equal(asymPlan.collateralInputs[0]!.value.lovelace, 5_000_000n);
    }

    // 3. Tight wallet [4, 4, 4, 4, 4] ADA falls back to non-empty collateral cleanly
    {
      const tightLive: Utxo[] = Array.from({ length: 5 }, (_, i) => ({
        ref: { transactionId: `${(0x70 + i).toString(16).padStart(2, "0")}`.repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(4_000_000n),
        datum: null,
        referenceScriptHash: null,
      }));
      const tightInner = new InMemoryMockTxAdapter({
        utxos: tightLive,
        keypairs: [kp],
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      });
      const tightPlans: TxPlan[] = [];
      const tightAdapter: TxAdapter = {
        name: "tight-mock",
        getProtocolParameters: () => tightInner.getProtocolParameters(),
        getUtxosAt: (addr) => tightInner.getUtxosAt(addr),
        buildAndEvaluate: (plan) => {
          tightPlans.push(plan);
          return tightInner.buildAndEvaluate(plan);
        },
        signTx: (ev) => tightInner.signTx(ev),
        submitTx: (s) => tightInner.submitTx(s),
      };
      const tightDeployer = new CvsDeployer({
        adapter: tightAdapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        compilerVersion: COMPILER_VERSION,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: kp.vkh,
        holderAddress: holderAddr,
        manifest: fullManifest,
      });
      await tightDeployer.deployVault({
        shareLabel: "tgADA",
        underlying: { kind: "Ada" },
        shareMode: "Cip68Default",
        vaultKind: "sync",
        publishIssuanceRefScript: false,
      });
      assert.ok(tightPlans[0]!.collateralInputs.length >= 1, "Tight wallet must still attach pure-ADA collateral");
    }

    // 3b. Sub-3-ADA fragments [2.5 ADA × 8] exercise multi-UTxO collateral fallback (2 inputs >= 3 ADA)
    {
      const microLive: Utxo[] = Array.from({ length: 8 }, (_, i) => ({
        ref: { transactionId: `${(0x78 + i).toString(16).padStart(2, "0")}`.repeat(32), outputIndex: 0 },
        address: payerAddr,
        value: mkValue(2_500_000n),
        datum: null,
        referenceScriptHash: null,
      }));
      const microInner = new InMemoryMockTxAdapter({
        utxos: microLive,
        keypairs: [kp],
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      });
      const microPlans: TxPlan[] = [];
      const microAdapter: TxAdapter = {
        name: "micro-mock",
        getProtocolParameters: () => microInner.getProtocolParameters(),
        getUtxosAt: (addr) => microInner.getUtxosAt(addr),
        buildAndEvaluate: (plan) => {
          microPlans.push(plan);
          return microInner.buildAndEvaluate(plan);
        },
        signTx: (ev) => microInner.signTx(ev),
        submitTx: (s) => microInner.submitTx(s),
      };
      const microDeployer = new CvsDeployer({
        adapter: microAdapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        compilerVersion: COMPILER_VERSION,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: kp.vkh,
        holderAddress: holderAddr,
        manifest: fullManifest,
      });
      await microDeployer.deployVault({
        shareLabel: "mcADA",
        underlying: { kind: "Ada" },
        shareMode: "Cip68Default",
        vaultKind: "sync",
        publishIssuanceRefScript: false,
      });
      assert.equal(microPlans[0]!.collateralInputs.length, 2, "2.5 ADA fragments must combine 2 inputs for >= 3 ADA collateral");
    }

    // 3c. High collateralPercentage (200%) + elevated coinsPerUtxoByte (8620) respects Check 6 maxCollateralLovelace
    {
      const highParamUtxos: Utxo[] = [
        {
          ref: { transactionId: "7a".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(30_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
        {
          ref: { transactionId: "7b".repeat(32), outputIndex: 0 },
          address: payerAddr,
          value: mkValue(6_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ];
      const highInner = new InMemoryMockTxAdapter({
        utxos: highParamUtxos,
        keypairs: [kp],
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
      });
      const highPlans: TxPlan[] = [];
      const highAdapter: TxAdapter = {
        name: "high-pparams-mock",
        async getProtocolParameters() {
          const base = await highInner.getProtocolParameters();
          return {
            ...base,
            coinsPerUtxoByte: 8_620n,
            collateralPercentage: 200,
          };
        },
        getUtxosAt: (addr) => highInner.getUtxosAt(addr),
        buildAndEvaluate: (plan) => {
          highPlans.push(plan);
          return highInner.buildAndEvaluate(plan);
        },
        signTx: (ev) => highInner.signTx(ev),
        submitTx: (s) => highInner.submitTx(s),
      };
      const highDeployer = new CvsDeployer({
        adapter: highAdapter,
        blueprint: BLUEPRINT,
        blueprintHash: BLUEPRINT_HASH,
        compilerVersion: COMPILER_VERSION,
        network: "preprod",
        networkId: 0,
        payerAddress: payerAddr,
        payerKeyHash: kp.vkh,
        holderAddress: holderAddr,
        manifest: fullManifest,
      });
      await highDeployer.deployVault({
        shareLabel: "hpADA",
        underlying: { kind: "Ada" },
        shareMode: "Cip68Default",
        vaultKind: "sync",
        publishIssuanceRefScript: false,
      });
      assert.ok(highPlans[0]!.collateralInputs.length >= 1, "High-pparam deploy must attach valid collateral");
    }

    // 4. Rejects explicitSeed not owned by payerAddress
    await assert.rejects(
      () =>
        deployer.deployVault({
          shareLabel: "fgADA",
          underlying: { kind: "Ada" },
          shareMode: "Cip68Default",
          vaultKind: "sync",
          publishIssuanceRefScript: false,
          seedUtxo: {
            ref: { transactionId: "88".repeat(32), outputIndex: 0 },
            address: holderAddr,
            value: mkValue(25_000_000n),
            datum: null,
            referenceScriptHash: null,
          },
        }),
      /does not belong to payerAddress/,
    );

    // 5. deployVault succeeds even though every wallet UTxO is only 6 ADA (< ~17 ADA needed)
    const vaultRes = await deployer.deployVault({
      shareLabel: "fvADA",
      underlying: { kind: "Ada" },
      shareMode: "Cip68Default",
      vaultKind: "sync",
      publishIssuanceRefScript: false,
    });
    assert.ok(vaultRes.vaultId.length === 56);
    assert.equal(submittedPlans.length, 1);
    const initPlan = submittedPlans[0]!;
    assert.ok(
      initPlan.inputs.length >= 3,
      `Expected fragmented deployVault to combine >= 3 UTxOs, got ${initPlan.inputs.length}`,
    );
    assert.equal(initPlan.collateralInputs.length, 1);
    assert.ok(
      !initPlan.inputs.some(
        (inp) =>
          inp.ref.transactionId === initPlan.collateralInputs[0]!.ref.transactionId &&
          inp.ref.outputIndex === initPlan.collateralInputs[0]!.ref.outputIndex,
      ),
      "Dedicated collateral UTxO should remain disjoint from spending inputs when enough fragments exist",
    );

    // 2. Insufficient total pure-ADA still fails cleanly with actionable message
    const brokeAdapter: TxAdapter = {
      ...fragAdapter,
      async getUtxosAt() {
        return [
          {
            ref: { transactionId: "99".repeat(32), outputIndex: 0 },
            address: payerAddr,
            value: mkValue(4_000_000n),
            datum: null,
            referenceScriptHash: null,
          },
          {
            ref: { transactionId: "9a".repeat(32), outputIndex: 0 },
            address: payerAddr,
            value: mkValue(4_000_000n),
            datum: null,
            referenceScriptHash: null,
          },
        ];
      },
    };
    const brokeDeployer = new CvsDeployer({
      adapter: brokeAdapter,
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "preprod",
      networkId: 0,
      payerAddress: payerAddr,
      payerKeyHash: kp.vkh,
      holderAddress: holderAddr,
      manifest: fullManifest,
    });
    await assert.rejects(
      () =>
        brokeDeployer.deployVault({
          shareLabel: "ibADA",
          underlying: { kind: "Ada" },
          shareMode: "Cip68Default",
          vaultKind: "sync",
          publishIssuanceRefScript: false,
        }),
      /Insufficient pure-ADA payer UTxOs/,
    );
  });

  it("supports --version/-v, normative networkDomain, and unified custom SlotConfig", async () => {
    // 1. CLI --version and -v
    const capLong = makeCliCapture();
    assert.equal(await runCli(["--version"], capLong.io), 0);
    assert.match(capLong.stdoutLines.join("\n").trim(), /^\d+\.\d+\.\d+/);

    const capShort = makeCliCapture();
    assert.equal(await runCli(["-v"], capShort.io), 0);
    assert.equal(capShort.stdoutLines.join("\n").trim(), capLong.stdoutLines.join("\n").trim());

    // 2. Unified custom network SlotConfig (preview default + explicit env overrides)
    const customDefault = loadLiveDeployEnv({ CVS_NETWORK: "custom" });
    assert.deepEqual(customDefault.slotConfig, CARDANO_SLOT_CONFIGS.preview);

    const customOverride = loadLiveDeployEnv({
      CVS_NETWORK: "custom",
      CVS_CUSTOM_SLOT_ZERO_MS: "1700000000000",
      CVS_CUSTOM_SLOT_LENGTH_MS: "500",
      CVS_CUSTOM_ZERO_SLOT: "10",
    });
    assert.deepEqual(customOverride.slotConfig, {
      zeroTimeMs: 1_700_000_000_000n,
      slotLengthMs: 500n,
      zeroSlot: 10n,
    });

    // 3. Normative computeNetworkDomain on preview/preprod/mainnet & fail-closed on custom
    const kp = await createMockEd25519Keypair();
    const addr: Address = {
      paymentCredential: { type: "VerificationKey", hash: kp.vkh },
      stakeCredential: null,
    };
    const makeAdapter = (networkId: 0 | 1) =>
      new InMemoryMockTxAdapter({
        utxos: [
          {
            ref: { transactionId: "a1".repeat(32), outputIndex: 0 },
            address: addr,
            value: mkValue(50_000_000n),
            datum: null,
            referenceScriptHash: null,
          },
          {
            ref: { transactionId: "a2".repeat(32), outputIndex: 0 },
            address: addr,
            value: mkValue(10_000_000n),
            datum: null,
            referenceScriptHash: null,
          },
        ],
        networkId,
        slotConfig: networkId === 1 ? CARDANO_SLOT_CONFIGS.mainnet : CARDANO_SLOT_CONFIGS.preview,
        keypairs: [kp],
      });

    const previewDeployer = new CvsDeployer({
      adapter: makeAdapter(0),
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "preview",
      networkId: 0,
      payerAddress: addr,
      payerKeyHash: kp.vkh,
      holderAddress: addr,
    });
    const previewRes = await previewDeployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "sync",
      underlying: { kind: "Ada" },
      shareLabel: "pADA",
    });
    assert.equal(previewRes.config.terms.networkDomain, computeNetworkDomain(2));

    const customNoDomain = new CvsDeployer({
      adapter: makeAdapter(0),
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "custom",
      networkId: 0,
      payerAddress: addr,
      payerKeyHash: kp.vkh,
      holderAddress: addr,
    });
    await assert.rejects(
      () =>
        customNoDomain.deployVault({
          shareMode: "Cip68Default",
          vaultKind: "sync",
          underlying: { kind: "Ada" },
        }),
      /requires an explicit networkDomain or networkMagic/,
    );

    const customWithMagic = new CvsDeployer({
      adapter: makeAdapter(0),
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: "custom",
      networkId: 0,
      networkMagic: 42,
      payerAddress: addr,
      payerKeyHash: kp.vkh,
      holderAddress: addr,
    });
    const customRes = await customWithMagic.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "sync",
      underlying: { kind: "Ada" },
    });
    assert.equal(customRes.config.terms.networkDomain, computeNetworkDomain(42));

    // 4. CVS_NETWORK_MAGIC & CVS_NETWORK_DOMAIN parsing/validation + CvsDeployer wiring
    const customMagicEnv = loadLiveDeployEnv({
      CVS_NETWORK: "custom",
      CVS_NETWORK_MAGIC: "42",
    });
    assert.equal(customMagicEnv.networkMagic, 42);
    assert.equal(customMagicEnv.networkDomain, undefined);

    const customDomainEnv = loadLiveDeployEnv({
      CVS_NETWORK: "custom",
      CVS_NETWORK_DOMAIN: "AB".repeat(32),
    });
    assert.equal(customDomainEnv.networkDomain, "ab".repeat(32));

    const maxMagicEnv = loadLiveDeployEnv({
      CVS_NETWORK: "custom",
      CVS_NETWORK_MAGIC: "4294967295",
    });
    assert.equal(maxMagicEnv.networkMagic, 4_294_967_295);

    const zeroMagicEnv = loadLiveDeployEnv({
      CVS_NETWORK: "custom",
      CVS_NETWORK_MAGIC: "0",
    });
    assert.equal(zeroMagicEnv.networkMagic, 0);

    // Reject out-of-range / malformed CVS_NETWORK_MAGIC and invalid CVS_NETWORK_DOMAIN
    assert.throws(
      () => loadLiveDeployEnv({ CVS_NETWORK: "custom", CVS_NETWORK_MAGIC: "-1" }),
      /CVS_NETWORK_MAGIC/,
    );
    assert.throws(
      () => loadLiveDeployEnv({ CVS_NETWORK: "custom", CVS_NETWORK_MAGIC: "4294967296" }),
      /CVS_NETWORK_MAGIC/,
    );
    assert.throws(
      () => loadLiveDeployEnv({ CVS_NETWORK: "custom", CVS_NETWORK_MAGIC: "1.5" }),
      /CVS_NETWORK_MAGIC/,
    );
    assert.throws(
      () => loadLiveDeployEnv({ CVS_NETWORK: "custom", CVS_NETWORK_DOMAIN: "deadbeef" }),
      /CVS_NETWORK_DOMAIN/,
    );
    assert.throws(
      () => loadLiveDeployEnv({ CVS_NETWORK: "custom", CVS_NETWORK_DOMAIN: "zz".repeat(32) }),
      /CVS_NETWORK_DOMAIN/,
    );

    // Verify env-loaded networkMagic wires cleanly into CvsDeployer -> normative computeNetworkDomain(magic)
    const envWiredDeployer = new CvsDeployer({
      adapter: makeAdapter(0),
      blueprint: BLUEPRINT,
      blueprintHash: BLUEPRINT_HASH,
      compilerVersion: COMPILER_VERSION,
      network: customMagicEnv.network,
      networkId: customMagicEnv.networkId,
      ...(customMagicEnv.networkMagic !== undefined
        ? { networkMagic: customMagicEnv.networkMagic }
        : {}),
      ...(customMagicEnv.networkDomain !== undefined
        ? { networkDomain: customMagicEnv.networkDomain }
        : {}),
      payerAddress: addr,
      payerKeyHash: kp.vkh,
      holderAddress: addr,
    });
    const envWiredRes = await envWiredDeployer.deployVault({
      shareMode: "Cip68Default",
      vaultKind: "sync",
      underlying: { kind: "Ada" },
    });
    assert.equal(envWiredRes.config.terms.networkDomain, computeNetworkDomain(42));

    // CLI validation for --network-magic and --network-domain
    const capBadMagic = makeCliCapture();
    assert.equal(
      await runCli(["deploy-vault", "--network", "custom", "--network-magic", "4294967296"], capBadMagic.io),
      2,
    );
    const capBadDomain = makeCliCapture();
    assert.equal(
      await runCli(["deploy-vault", "--network", "custom", "--network-domain", "not-hex"], capBadDomain.io),
      2,
    );
    const capCustomPlan = makeCliCapture();
    const customManifestPath = join(SHARED_TMP_DIR, "nonexistent-custom-plan.manifest.json");
    assert.equal(
      await runCli(
        [
          "plan",
          "--network",
          "custom",
          "--manifest",
          customManifestPath,
          "--network-magic",
          "42",
          "--network-domain",
          "CD".repeat(32),
          "--json",
        ],
        capCustomPlan.io,
      ),
      0,
      `Unexpected stderr: ${capCustomPlan.stderrLines.join("\n")}`,
    );
  });
});
