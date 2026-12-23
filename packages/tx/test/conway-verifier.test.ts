import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  blake2b224Hex,
  blake2b256Hex,
  bytesToHex,
  concatBytes,
  encodePlutusData,
  hexToBytes,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  pdMap,
  type Address,
  type Credential,
  type OutputReference,
} from "@cvs/core";
import { encodeBatchLogicRedeemer } from "@cvs/schemas";
import {
  BlazeTxAdapter,
  BoundedTtlCache,
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  assetKey,
  assertCanonicalPlutusDataCbor,
  attachVkeyWitnessesToConwayTx,
  bech32Encode,
  compareLedgerRewardAccount,
  createBlazeCoreBridge,
  createMockEd25519Keypair,
  decodeCardanoAddressHex,
  decodeConwayTransaction,
  decodeConwayTxBody,
  decodeRewardAccountHex,
  encodeCardanoAddressHex,
  encodeConwayTransaction,
  encodeConwayTxBody,
  encodeRewardAccountHex,
  mkValue,
  posixMsToSlot,
  slotToPosixMs,
  snapValidityRangeToSlots,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type BlazeCoreModuleLike,
  type BlazeInstanceLike,
  type BlazeRedeemersLike,
  type BlazeTransactionLike,
  type BlazeTxBuilderLike,
  type EvaluatedTx,
  type TxPlan,
  type Utxo,
} from "@cvs/tx";

const H_PLB = "c1".repeat(28);
const H_ATTACKER_PLB = "e1".repeat(28);
const H_SYNC = "a1".repeat(28);
const H_BATCH = "a2".repeat(28);
const H_ROLE = "a3".repeat(28);
const H_VAULT = "b1".repeat(28);
const H_USDM = "d1".repeat(28);
const H_STATE_GUARD = "d2".repeat(28);
const H_POOL = "f1".repeat(28);

function mkUtxo(
  txByte: string,
  idx: number,
  address: Address,
  lovelace: bigint,
  assets: Readonly<Record<string, bigint>> = {},
): Utxo {
  return {
    ref: { transactionId: txByte.repeat(32), outputIndex: idx },
    address,
    value: mkValue(lovelace, assets),
    datum: null,
    referenceScriptHash: null,
  };
}

function emptyPlan(overrides: Partial<TxPlan> = {}): TxPlan {
  return {
    intent: "Test.Intent",
    inputs: [],
    referenceInputs: [],
    outputs: [],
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
    ...overrides,
  };
}

// ============================================================================
// 1. Conway CBOR Codec & Hardware-Wallet Canonicality
// ============================================================================

describe("Conway CBOR codec (conway-cbor.ts)", () => {
  it("encodes and decodes CIP-19 Base/Enterprise addresses and Reward accounts; rejects Pointer/Byron/bad net", () => {
    const vk: Credential = { type: "VerificationKey", hash: "11".repeat(28) };
    const sc: Credential = { type: "Script", hash: "22".repeat(28) };

    const cases: { net: 0 | 1; addr: Address }[] = [
      { net: 0, addr: { paymentCredential: vk, stakeCredential: null } },
      { net: 1, addr: { paymentCredential: sc, stakeCredential: null } },
      { net: 0, addr: { paymentCredential: vk, stakeCredential: { type: "Inline", credential: vk } } },
      { net: 1, addr: { paymentCredential: sc, stakeCredential: { type: "Inline", credential: vk } } },
      { net: 0, addr: { paymentCredential: vk, stakeCredential: { type: "Inline", credential: sc } } },
      { net: 1, addr: { paymentCredential: sc, stakeCredential: { type: "Inline", credential: sc } } },
    ];
    for (const c of cases) {
      const hex = encodeCardanoAddressHex(c.net, c.addr);
      const dec = decodeCardanoAddressHex(hex);
      assert.equal(dec.networkId, c.net);
      assert.deepEqual(dec.address, c.addr);
    }

    // Reward accounts
    const creds: readonly Credential[] = [vk, sc];
    for (const net of [0, 1] as const) {
      for (const cred of creds) {
        const rHex = encodeRewardAccountHex(net, cred);
        const dec = decodeRewardAccountHex(rHex);
        assert.equal(dec.networkId, net);
        assert.deepEqual(dec.credential, cred);
      }
    }

    // Reject Pointer (0x40, 0x51), Byron (0x80), Reward-as-payment (0xe0), bad net (0x62), wrong len
    assert.throws(() => decodeCardanoAddressHex(`40${"11".repeat(28)}000000`), /Pointer/);
    assert.throws(() => decodeCardanoAddressHex(`51${"11".repeat(28)}000000`), /Pointer/);
    assert.throws(() => decodeCardanoAddressHex(`80${"11".repeat(28)}`), /Byron/);
    assert.throws(() => decodeCardanoAddressHex(`e0${"11".repeat(28)}`), /reward account/);
    assert.throws(() => decodeCardanoAddressHex(`62${"11".repeat(28)}`), /network ID/);
    assert.throws(() => decodeCardanoAddressHex(`60${"11".repeat(27)}`), /Enterprise address length/);
    assert.throws(() => decodeCardanoAddressHex(`00${"11".repeat(28)}`), /Base address length/);
    assert.throws(() => decodeRewardAccountHex(`e2${"11".repeat(28)}`), /network ID/);
    assert.throws(() => encodeCardanoAddressHex(2 as 0 | 1, cases[0]!.addr), /networkId/);
    assert.throws(() => encodeRewardAccountHex(2 as 0 | 1, vk), /networkId/);
  });

  it("enforces hardware-wallet canonical PlutusData CBOR rules", () => {
    // Valid canonical PlutusData: Constr 0, Constr 7 (#6.1280), Constr 128 (#6.102), >64B chunked bytes, >64-bit bignums
    const valid = pdConstr(0, [
      pdConstr(7, [pdInt((1n << 64n) + 5n), pdInt(-(1n << 64n) - 5n)]),
      pdConstr(128, [pdBytes(new Uint8Array(70).fill(0xab))]),
      pdMap([[pdInt(1), pdInt(2)], [pdInt(3), pdInt(4)]]),
    ]);
    assert.doesNotThrow(() => assertCanonicalPlutusDataCbor(encodePlutusData(valid)));

    // Reject #6.102 for tag < 128: d866 82 05 80 -> #6.102([5, []])
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("d866820580")),
      /Non-canonical #6\.102/,
    );
    // Reject non-minimal integer head: 18 05 (uint 5 encoded with ai=24)
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("1805")),
      /Non-minimal CBOR integer head/,
    );
    // Reject #6.2 bignum that fits in uint64: c2 41 05
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("c24105")),
      /Non-minimal PlutusData bignum/,
    );
    // Reject #6.2 bignum with leading zero byte: c2 4a 00 01 00 00 00 00 00 00 00 00
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("c24a00010000000000000000")),
      /leading zero/,
    );
    // Reject >64B definite byte string (65 bytes: 58 41 + 65x00)
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes(`5841${"00".repeat(65)}`)),
      /exceeds 64 bytes/,
    );
    // Reject duplicate map keys: a2 01 02 01 03
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("a201020103")),
      /Duplicate key/,
    );
  });

  it("round-trips canonical Conway tx with Post-Alonzo outputs, script_ref hashing, Conway map & Alonzo array redeemers, and all 3 aux formats", () => {
    const userAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "11".repeat(28) },
      stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: "11".repeat(28) } },
    };
    const v3ScriptBytes = hexToBytes("4e4d01000033222220051200120011");
    const expectedV3Hash = blake2b224Hex(concatBytes([new Uint8Array([3]), v3ScriptBytes]));
    const nativeScriptCbor = hexToBytes(`8200581c${"22".repeat(28)}`); // [0, hash28] sig script
    const expectedNativeHash = blake2b224Hex(concatBytes([new Uint8Array([0]), nativeScriptCbor]));

    const encoded = encodeConwayTransaction({
      body: {
        networkId: 0,
        includeNetworkId: true,
        inputs: [
          { transactionId: "bb".repeat(32), outputIndex: 1 },
          { transactionId: "aa".repeat(32), outputIndex: 2 },
        ],
        outputs: [
          {
            address: userAddr,
            value: mkValue(5_000_000n, { [assetKey(H_USDM, "5553444d")]: 1_000_000n }),
            datum: pdConstr(0, [pdInt(42)]),
            referenceScript: { version: 3, bytes: v3ScriptBytes },
          },
          {
            address: userAddr,
            value: mkValue(2_000_000n),
            referenceScript: { version: 0, bytes: nativeScriptCbor },
          },
        ],
        feeLovelace: 300_000n,
        validityIntervalStart: 100n,
        ttl: 200n,
        certificates: [
          { kind: "RegisterCredential", credential: { type: "Script", hash: H_VAULT }, deposit: 2_000_000n },
          { kind: "DelegatePool", credential: { type: "VerificationKey", hash: "11".repeat(28) }, poolId: H_POOL },
          { kind: "DelegateVote", credential: { type: "VerificationKey", hash: "11".repeat(28) }, drep: "always_abstain" },
        ],
        withdrawals: [
          { credential: { type: "Script", hash: H_SYNC }, lovelace: 0n },
        ],
        mints: [{ policy: H_VAULT, tokens: { "0014df10aa": 500n } }],
        requiredSigners: ["11".repeat(28)],
        referenceInputs: [{ transactionId: "cc".repeat(32), outputIndex: 0 }],
      },
      witnessSet: {
        nativeScriptsCbor: [nativeScriptCbor],
        plutusV3Scripts: [v3ScriptBytes],
        redeemers: [
          { tag: "spend", index: 0, data: pdConstr(0, []), exUnits: { mem: 100n, steps: 200n } },
          { tag: "withdraw", index: 0, data: pdConstr(1, [pdInt(7)]), exUnits: { mem: 300n, steps: 400n } },
        ],
      },
      isValid: true,
      auxiliaryData: { 721: { version: 2, name: "CVS Vault" } },
    });

    const dec = decodeConwayTransaction(encoded.txBytes, { strictCanonical: true });
    assert.equal(dec.body.txBodyHash, encoded.txBodyHash);
    assert.equal(dec.body.inputs[0]!.transactionId, "aa".repeat(32)); // sorted!
    assert.equal(dec.body.inputs[1]!.transactionId, "bb".repeat(32));
    assert.equal(dec.body.outputs[0]!.referenceScriptHash, expectedV3Hash);
    assert.equal(dec.body.outputs[1]!.referenceScriptHash, expectedNativeHash);
    assert.equal(dec.body.outputs[0]!.inlineDatum?.kind, "constr");
    assert.equal(dec.body.certificates.length, 3);
    assert.equal(dec.body.certificates[0]!.kind, "RegisterCredential");
    assert.equal(dec.body.certificates[1]!.kind, "DelegatePool");
    assert.equal(dec.body.certificates[2]!.kind, "DelegateVote");
    assert.deepEqual(dec.witnessSet.nativeScriptHashes, [expectedNativeHash]);
    assert.deepEqual(dec.witnessSet.plutusV3ScriptHashes, [expectedV3Hash]);
    assert.equal(dec.auxiliaryData?.format, "conway-259");
    assert.deepEqual(dec.auxiliaryData?.labels, [721]);
    assert.equal(dec.auxiliaryData?.hasAuxiliaryScripts, false);
    assert.equal(dec.body.auxiliaryDataHash, dec.auxiliaryData?.computedAuxiliaryDataHash);

    // Build equivalent transaction with ALONZO-ARRAY redeemers + untagged witness arrays and prove IDENTICAL fingerprint!
    // Witness map: { 1: [nativeScript], 5: [[0, 0, #6.121([]), [100, 200]], [3, 0, #6.122([7]), [300, 400]]], 7: [v3Script] }
    const rd0 = bytesToHex(encodePlutusData(pdConstr(0, [])));
    const rd1 = bytesToHex(encodePlutusData(pdConstr(1, [pdInt(7)])));
    const alonzoWitnessHex =
      "a3" +
      `0181${bytesToHex(nativeScriptCbor)}` +
      `0582840000${rd0}82186418c8840300${rd1}8219012c190190` +
      `07814f${bytesToHex(v3ScriptBytes)}`;
    const alonzoTxBytes = hexToBytes(
      `84${encoded.txBodyHex}${alonzoWitnessHex}f5${dec.auxiliaryData!.rawAuxiliaryDataHex}`,
    );
    const decAlonzo = decodeConwayTransaction(alonzoTxBytes, { strictCanonical: true });
    assert.equal(decAlonzo.witnessSet.fingerprint, dec.witnessSet.fingerprint);

    // Mutate ExUnits by 1 -> fingerprint MUST change!
    const mutatedWitnessHex =
      "a3" +
      `0181${bytesToHex(nativeScriptCbor)}` +
      `0582840000${rd0}82186518c8840300${rd1}8219012c190190` +
      `07814f${bytesToHex(v3ScriptBytes)}`;
    const mutatedTxBytes = hexToBytes(
      `84${encoded.txBodyHex}${mutatedWitnessHex}f5${dec.auxiliaryData!.rawAuxiliaryDataHex}`,
    );
    const decMut = decodeConwayTransaction(mutatedTxBytes, { strictCanonical: true });
    assert.notEqual(decMut.witnessSet.fingerprint, dec.witnessSet.fingerprint);

    // Shelley array output [address, coin, datum_hash] + Shelley map aux data & Shelley-MA aux data
    const shelleyAddrHex = encodeCardanoAddressHex(0, userAddr);
    const datumHashHex = "77".repeat(32);
    const shelleyBodyHex =
      "a3" +
      `00d9010281825820${"aa".repeat(32)}00` +
      `0181835839${shelleyAddrHex}1a001e84805820${datumHashHex}` +
      "021a000493e0";
    const decShelleyBody = decodeConwayTxBody(hexToBytes(shelleyBodyHex), { strictCanonical: true });
    assert.equal(decShelleyBody.outputs[0]!.format, "shelley");
    assert.equal(decShelleyBody.outputs[0]!.datumHash, datumHashHex);
    assert.equal(decShelleyBody.outputs[0]!.value.lovelace, 2_000_000n);

    // Shelley map aux data: { 674: "hi" }
    const shelleyAuxHex = "a11902a2626869";
    const decShelleyAuxTx = decodeConwayTransaction(
      hexToBytes(`84${shelleyBodyHex}a0f5${shelleyAuxHex}`),
      { strictCanonical: true },
    );
    assert.equal(decShelleyAuxTx.auxiliaryData?.format, "shelley");
    assert.deepEqual(decShelleyAuxTx.auxiliaryData?.labels, [674]);
    assert.equal(decShelleyAuxTx.auxiliaryData?.hasAuxiliaryScripts, false);

    // Shelley-MA tuple aux data: [{ 721: "ok" }, [nativeScript]]
    const shelleyMaAuxHex = `82a11902d1626f6b81${bytesToHex(nativeScriptCbor)}`;
    const decShelleyMaTx = decodeConwayTransaction(
      hexToBytes(`84${shelleyBodyHex}a0f5${shelleyMaAuxHex}`),
      { strictCanonical: true },
    );
    assert.equal(decShelleyMaTx.auxiliaryData?.format, "shelley-ma");
    assert.deepEqual(decShelleyMaTx.auxiliaryData?.labels, [721]);
    assert.equal(decShelleyMaTx.auxiliaryData?.hasAuxiliaryScripts, true);

    // Reject trailing bytes, missing #6.258 on body.inputs, deprecated body key 6, donation = 0n, duplicate body keys
    assert.throws(
      () => decodeConwayTransaction(concatBytes([encoded.txBytes, new Uint8Array([0x00])])),
      /Trailing bytes/,
    );
    const missingSetTagBody =
      `a30081825820${"aa".repeat(32)}000180021a000493e0`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(missingSetTagBody), { strictCanonical: true }),
      /#6\.258/,
    );
    const deprecatedKey6Body =
      `a400d9010281825820${"aa".repeat(32)}00018002010600`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(deprecatedKey6Body), { strictCanonical: true }),
      /Deprecated or invalid/,
    );
    const zeroDonationBody =
      `a400d9010281825820${"aa".repeat(32)}00018002011600`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(zeroDonationBody), { strictCanonical: true }),
      /positive_coin/,
    );
    const dupBodyKey =
      `a400d9010281825820${"aa".repeat(32)}00018002010202`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(dupBodyKey), { strictCanonical: true }),
      /Duplicate CBOR map key/,
    );
  });
});

// ============================================================================
// 2. Real WebCrypto Ed25519 + InMemoryMockTxAdapter + verifySignedWitnessBinding
// ============================================================================

describe("WebCrypto Ed25519, InMemoryMockTxAdapter & verifySignedWitnessBinding", () => {
  it("matches both payment and stake credentials (case-insensitive) in getUtxosAt and enforces real Ed25519 signing", async () => {
    const userKp = await createMockEd25519Keypair();
    const otherKp = await createMockEd25519Keypair();

    const plbUser: Address = {
      paymentCredential: { type: "Script", hash: H_PLB },
      stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: userKp.vkh } },
    };
    const plbOther: Address = {
      paymentCredential: { type: "Script", hash: H_PLB },
      stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: otherKp.vkh } },
    };
    const userVkAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: userKp.vkh },
      stakeCredential: null,
    };

    const u1 = mkUtxo("01", 0, plbUser, 3_000_000n);
    const u2 = mkUtxo("02", 0, plbOther, 4_000_000n);
    const u3 = mkUtxo("03", 0, userVkAddr, 10_000_000n);

    // Backward-compatible array constructor works
    const legacyMock = new InMemoryMockTxAdapter([u1, u2, u3]);
    const foundUpper = await legacyMock.getUtxosAt({
      paymentCredential: { type: "Script", hash: H_PLB.toUpperCase() },
      stakeCredential: {
        type: "Inline",
        credential: { type: "VerificationKey", hash: userKp.vkh.toUpperCase() },
      },
    });
    assert.equal(foundUpper.length, 1);
    assert.equal(foundUpper[0]!.ref.transactionId, "01".repeat(32));

    // Fails closed if required signer keypair is unregistered
    const plan = emptyPlan({
      inputs: [u3],
      outputs: [{ address: userVkAddr, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
      requiredSigners: [userKp.vkh],
    });
    const evalUnsigned = await legacyMock.buildAndEvaluate(plan);
    await assert.rejects(() => legacyMock.signTx(evalUnsigned), /missing registered Ed25519 keypair/);

    // Real Ed25519 signing + full witness binding verification
    const adapter = new InMemoryMockTxAdapter({ utxos: [u3], keypairs: [userKp] });
    const evaluated = await adapter.buildAndEvaluate(plan);
    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [{ type: "VerificationKey", hash: userKp.vkh }],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [userKp.vkh],
    });
    const signed = await adapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed);

    // 1. Rejects body byte mutation
    const otherPlan = emptyPlan({
      inputs: [u3],
      outputs: [{ address: userVkAddr, value: mkValue(9_500_000n), datum: null, referenceScriptHash: null }],
      requiredSigners: [userKp.vkh],
      feeLovelace: 500_000n,
    });
    const otherSigned = await adapter.signTx(await adapter.buildAndEvaluate(otherPlan));
    await assert.rejects(
      () => verifySignedWitnessBinding(approval, { ...signed, txHex: otherSigned.txHex }),
      /txBody CBOR bytes mutated/,
    );

    // 2. Rejects witness set keys 1..7 mutation (e.g., injecting a rogue Plutus V3 script)
    const decSigned = decodeConwayTransaction(hexToBytes(signed.txHex));
    const tamperedWsTx = encodeConwayTransaction({
      body: {
        networkId: 0,
        includeNetworkId: true,
        inputs: [u3.ref],
        outputs: [{ address: userVkAddr, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        requiredSigners: [userKp.vkh],
      },
      witnessSet: {
        vkeyWitnesses: decSigned.witnessSet.vkeyWitnesses,
        plutusV3Scripts: [hexToBytes("4e4d01000033222220051200120011")],
      },
      isValid: true,
    });
    await assert.rejects(
      () => verifySignedWitnessBinding(approval, { ...signed, txHex: tamperedWsTx.txHex }),
      /witness set keys 1\.\.7/,
    );

    // 3. Rejects is_valid = false
    const invalidFlagTx = encodeConwayTransaction({
      body: {
        networkId: 0,
        includeNetworkId: true,
        inputs: [u3.ref],
        outputs: [{ address: userVkAddr, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        requiredSigners: [userKp.vkh],
      },
      witnessSet: { vkeyWitnesses: decSigned.witnessSet.vkeyWitnesses },
      isValid: false,
    });
    await assert.rejects(
      () => verifySignedWitnessBinding(approval, { ...signed, txHex: invalidFlagTx.txHex }),
      /is_valid = false/,
    );

    // 4. Rejects corrupted Ed25519 signature
    const badSig = hexToBytes(signed.vkeyWitnesses[0]!.signatureHex);
    badSig[0] = badSig[0]! ^ 0xff;
    const badSigBytes = attachVkeyWitnessesToConwayTx(hexToBytes(evaluated.txHex), [
      { vkeyHex: signed.vkeyWitnesses[0]!.vkeyHex, signatureHex: bytesToHex(badSig) },
    ]);
    await assert.rejects(
      () => verifySignedWitnessBinding(approval, { ...signed, txHex: bytesToHex(badSigBytes) }),
      /invalid Ed25519 signature/,
    );

    // 5. Rejects missing required signer coverage (signed by otherKp instead of userKp)
    const wrongSig = await otherKp.sign(hexToBytes(evaluated.txBodyHash));
    const wrongSignerTx = attachVkeyWitnessesToConwayTx(hexToBytes(evaluated.txHex), [
      { vkeyHex: otherKp.vkeyHex, signatureHex: bytesToHex(wrongSig) },
    ]);
    await assert.rejects(
      () => verifySignedWitnessBinding(approval, { ...signed, txHex: bytesToHex(wrongSignerTx) }),
      /missing valid Ed25519 VKey witness/,
    );

    // 6. Partial signing succeeds when allowPartialSign + requiredSignerSubset matches
    const multiPlan = emptyPlan({
      inputs: [u3],
      outputs: [{ address: userVkAddr, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
      requiredSigners: [userKp.vkh, otherKp.vkh],
    });
    const multiEval = await adapter.buildAndEvaluate(multiPlan);
    const multiApproval = verifyWalletEffects(multiEval, {
      userCredentials: [{ type: "VerificationKey", hash: userKp.vkh }],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [userKp.vkh, otherKp.vkh],
    });
    const partialSig = await userKp.sign(hexToBytes(multiEval.txBodyHash));
    const partialTxBytes = attachVkeyWitnessesToConwayTx(hexToBytes(multiEval.txHex), [
      { vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(partialSig) },
    ]);
    const partialSigned = {
      evaluated: multiEval,
      vkeyWitnesses: [{ vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(partialSig) }],
      txHex: bytesToHex(partialTxBytes),
    };
    await assert.rejects(
      () => verifySignedWitnessBinding(multiApproval, partialSigned),
      /missing valid Ed25519 VKey witness/,
    );
    await verifySignedWitnessBinding(multiApproval, partialSigned, {
      allowPartialSign: true,
      requiredSignerSubset: [userKp.vkh],
    });
  });
});

// ============================================================================
// 3. All 13 Normative `verifyWalletEffects` Security Checks
// ============================================================================

describe("verifyWalletEffects — all 13 normative Conway checks", () => {
  it("enforces every check directly from CBOR (ignoring spoofed evaluated.plan)", async () => {
    const userKp = await createMockEd25519Keypair();
    const attackerKp = await createMockEd25519Keypair();

    const userCred: Credential = { type: "VerificationKey", hash: userKp.vkh };
    const attackerCred: Credential = { type: "VerificationKey", hash: attackerKp.vkh };
    const userBase: Address = {
      paymentCredential: userCred,
      stakeCredential: { type: "Inline", credential: userCred },
    };
    const userEnt: Address = { paymentCredential: userCred, stakeCredential: null };
    const hijackedAddr: Address = {
      paymentCredential: userCred,
      stakeCredential: { type: "Inline", credential: attackerCred },
    };
    const attackerAddr: Address = { paymentCredential: attackerCred, stakeCredential: null };
    const userPlbAddr: Address = {
      paymentCredential: { type: "Script", hash: H_PLB },
      stakeCredential: { type: "Inline", credential: userCred },
    };
    const attackerPlbAddr: Address = {
      paymentCredential: { type: "Script", hash: H_ATTACKER_PLB },
      stakeCredential: { type: "Inline", credential: userCred },
    };

    const userIn = mkUtxo("02", 0, userBase, 10_000_000n);
    const colIn = mkUtxo("01", 0, userBase, 3_000_000n);

    const adapter = new InMemoryMockTxAdapter({ keypairs: [userKp], networkId: 0 });
    const basePlan = emptyPlan({
      inputs: [userIn],
      outputs: [{ address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
      requiredSigners: [userKp.vkh],
      collateralInputs: [colIn],
      collateralReturn: { address: userBase, value: mkValue(2_000_000n), datum: null, referenceScriptHash: null },
      totalCollateral: 1_000_000n,
      validityRange: { validFrom: 1_000n, validTo: 1_600n },
    });
    const baseCtx = {
      userCredentials: [userCred],
      allowedWithdrawZeroScripts: [H_SYNC],
      expectedMint: {},
      allowedSigners: [userKp.vkh],
      networkId: 0 as const,
      maxValidityWindowSlots: 1_000n,
    };

    const goodEval = await adapter.buildAndEvaluate(basePlan);
    const okApproval = verifyWalletEffects(goodEval, baseCtx);
    assert.equal(okApproval.userNetDeltas.lovelace, -350_000n);
    assert.ok(okApproval.verifiedChecks.includes("governance_empty"));
    assert.ok(okApproval.verifiedChecks.includes("collateral_safe"));

    // Helper to build an EvaluatedTx from custom encodeConwayTransaction while keeping a clean `plan`
    // (proving verifier inspects CBOR, NOT `evaluated.plan`!)
    const wrapRawTx = (
      txEnc: ReturnType<typeof encodeConwayTransaction>,
      inputs: readonly Utxo[],
      collateral: readonly Utxo[] = [],
      fee = 350_000n,
    ): EvaluatedTx => ({
      plan: basePlan, // intentionally benign plan!
      sortedInputs: inputs,
      resolvedCollateralInputs: collateral,
      indexedSpendRedeemers: [],
      txHex: txEnc.txHex,
      txBodyHex: txEnc.txBodyHex,
      txBodyHash: txEnc.txBodyHash,
      exUnits: {},
      feeLovelace: fee,
    });

    // Check 1: Governance ban (voting_procedures & proposal_procedures)
    const voteEval = await adapter.buildAndEvaluate({ ...basePlan, votingProcedures: [{}] });
    assert.throws(() => verifyWalletEffects({ ...voteEval, plan: basePlan }, baseCtx), /voting_procedures/);
    const propEval = await adapter.buildAndEvaluate({ ...basePlan, proposalProcedures: [{}] });
    assert.throws(() => verifyWalletEffects({ ...propEval, plan: basePlan }, baseCtx), /proposal_procedures/);

    // Check 2: Treasury donation (22) & current_treasury_value (21) ban
    const donEval = await adapter.buildAndEvaluate({ ...basePlan, donationLovelace: 1_000_000n });
    assert.throws(() => verifyWalletEffects({ ...donEval, plan: basePlan }, baseCtx), /donation/);
    const ctvEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        currentTreasuryValue: 1_000_000n,
      },
    });
    assert.throws(() => verifyWalletEffects(wrapRawTx(ctvEnc, [userIn]), baseCtx), /current_treasury_value/);

    // Check 3: Network ID mismatch
    assert.throws(() => verifyWalletEffects(goodEval, { ...baseCtx, networkId: 1 }), /network_id/);

    // Check 4: Fee & validity sanity
    assert.throws(
      () => verifyWalletEffects(goodEval, { ...baseCtx, maxFeeLovelace: 100_000n }),
      /maxFeeLovelace/,
    );
    assert.throws(
      () => verifyWalletEffects(goodEval, { ...baseCtx, maxValidityWindowSlots: 100n }),
      /maxValidityWindowSlots/,
    );
    const invRangeEval = await adapter.buildAndEvaluate({
      ...basePlan,
      validityRange: { validFrom: 2_000n, validTo: 1_000n },
    });
    assert.throws(() => verifyWalletEffects(invRangeEval, baseCtx), /invalid validity range/);

    // Check 5a: Stake-credential hijacking [H-4] rejected!
    const hijackEval = await adapter.buildAndEvaluate({
      ...basePlan,
      outputs: [{ address: hijackedAddr, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
    });
    assert.throws(() => verifyWalletEffects(hijackEval, baseCtx), /stake-credential hijacking/);

    // Check 5b: CIP-113 PLB user ownership vs attacker PLB
    const usdmKey = assetKey(H_USDM, "5553444d");
    const plbIn = mkUtxo("03", 0, userPlbAddr, 3_000_000n, { [usdmKey]: 1_000n });
    const plbEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [plbIn],
        spendRedeemers: [{ inputRef: plbIn.ref, redeemer: pdConstr(0, []) }],
        outputs: [
          { address: userPlbAddr, value: mkValue(2_650_000n, { [usdmKey]: 1_000n }), datum: null, referenceScriptHash: null },
        ],
        requiredSigners: [userKp.vkh],
        validityRange: { validFrom: 1_000n, validTo: 1_600n },
      }),
    );
    const plbApproval = verifyWalletEffects(plbEval, {
      ...baseCtx,
      cip113PlBaseHashes: [H_PLB],
    });
    assert.equal(plbApproval.userNetDeltas.lovelace, -350_000n);
    assert.equal(plbApproval.userNetDeltas[usdmKey], undefined); // conserved!

    // Attacker PLB output is NOT counted as user-owned -> userNetDeltas exposes full theft!
    const attackerPlbEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [plbIn],
        spendRedeemers: [{ inputRef: plbIn.ref, redeemer: pdConstr(0, []) }],
        outputs: [
          { address: attackerPlbAddr, value: mkValue(2_650_000n, { [usdmKey]: 1_000n }), datum: null, referenceScriptHash: null },
        ],
        requiredSigners: [userKp.vkh],
        validityRange: { validFrom: 1_000n, validTo: 1_600n },
      }),
    );
    const attackerPlbApproval = verifyWalletEffects(attackerPlbEval, {
      ...baseCtx,
      cip113PlBaseHashes: [H_PLB],
    });
    assert.equal(attackerPlbApproval.userNetDeltas[usdmKey], -1_000n); // exposed as stolen!

    // Check 6: Unconditional collateral bounds (even when totalCollateral === null!)
    const hugeCol = mkUtxo("04", 0, userBase, 100_000_000n);
    const drainColEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralInputs: [hugeCol],
      collateralReturn: null,
      totalCollateral: null,
    });
    assert.throws(() => verifyWalletEffects(drainColEval, baseCtx), /maxCollateralLovelace/);

    const tinyCol = mkUtxo("04", 0, userBase, 100_000n);
    const tinyColEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralInputs: [tinyCol],
      collateralReturn: null,
      totalCollateral: null,
    });
    assert.throws(() => verifyWalletEffects(tinyColEval, baseCtx), /collateralPercentage/);

    const scriptCol = mkUtxo("04", 0, userPlbAddr, 3_000_000n);
    const scriptColEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralInputs: [scriptCol],
      collateralReturn: null,
      totalCollateral: null,
    });
    assert.throws(
      () => verifyWalletEffects(scriptColEval, { ...baseCtx, cip113PlBaseHashes: [H_PLB] }),
      /VerificationKey-controlled/,
    );

    const tokenCol = mkUtxo("04", 0, userBase, 3_000_000n, { [usdmKey]: 1n });
    const tokenColEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralInputs: [tokenCol],
      collateralReturn: null,
      totalCollateral: null,
    });
    assert.throws(() => verifyWalletEffects(tokenColEval, baseCtx), /pure ADA/);

    const rogueRetEval = await adapter.buildAndEvaluate({
      ...basePlan,
      collateralReturn: { address: attackerAddr, value: mkValue(2_000_000n), datum: null, referenceScriptHash: null },
    });
    assert.throws(() => verifyWalletEffects(rogueRetEval, baseCtx), /collateral_return address/);

    // Check 7: Reference-script injection ban on outputs
    const refScriptEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [
          {
            address: userBase,
            value: mkValue(9_650_000n),
            referenceScript: { version: 3, bytes: hexToBytes("4e4d01000033222220051200120011") },
          },
        ],
        feeLovelace: 350_000n,
        validityIntervalStart: 1_000n,
        ttl: 1_600n,
      },
    });
    assert.throws(
      () => verifyWalletEffects(wrapRawTx(refScriptEnc, [userIn]), baseCtx),
      /reference script injected/,
    );
    assert.doesNotThrow(() =>
      verifyWalletEffects(wrapRawTx(refScriptEnc, [userIn]), {
        ...baseCtx,
        allowReferenceScriptsOnOutputs: true,
      }),
    );

    // Check 8: Exact 1-to-1 multiset certificate matching (rejects extra, missing, or mismatched)
    const regCert = { kind: "RegisterCredential" as const, credential: { type: "Script" as const, hash: H_VAULT } };
    const delCert = { kind: "DelegatePool" as const, credential: { type: "Script" as const, hash: H_VAULT }, poolId: H_POOL };
    const extraCertEval = await adapter.buildAndEvaluate({
      ...basePlan,
      certificates: [regCert, delCert],
    });
    assert.throws(
      () => verifyWalletEffects(extraCertEval, { ...baseCtx, allowedCertificates: [regCert] }),
      /certificate count mismatch/,
    );
    assert.throws(
      () => verifyWalletEffects(goodEval, { ...baseCtx, allowedCertificates: [regCert] }),
      /certificate count mismatch/,
    );

    // Check 9 & 10: Strict mint & required signers
    const extraMintEval = await adapter.buildAndEvaluate({
      ...basePlan,
      mints: [{ policy: H_VAULT, tokens: { "0014df10aa": 1n }, redeemer: null }],
    });
    assert.throws(() => verifyWalletEffects(extraMintEval, baseCtx), /mint mismatch/);
    const rogueSignerEval = await adapter.buildAndEvaluate({
      ...basePlan,
      requiredSigners: [userKp.vkh, attackerKp.vkh],
    });
    assert.throws(() => verifyWalletEffects(rogueSignerEval, baseCtx), /unauthorized required_signer/);

    // Check 11: 3-way withdrawal accounting
    // 11a: Reject non-zero withdraw-zero script
    const nonZeroWdEval = await adapter.buildAndEvaluate({
      ...basePlan,
      withdrawals: [{ credential: { type: "Script", hash: H_SYNC }, lovelace: 1n, redeemer: pdConstr(0, []) }],
    });
    assert.throws(() => verifyWalletEffects(nonZeroWdEval, baseCtx), /non-zero withdrawal/);

    // 11b: Permit RoleAuth::WithdrawScript with lovelace > 0n
    const roleWdEval = await adapter.buildAndEvaluate({
      ...basePlan,
      withdrawals: [{ credential: { type: "Script", hash: H_ROLE }, lovelace: 500_000n, redeemer: pdConstr(0, []) }],
    });
    assert.doesNotThrow(() =>
      verifyWalletEffects(roleWdEval, { ...baseCtx, allowedRoleAuthWithdrawScripts: [H_ROLE] }),
    );

    // 11c: Reject unauthorized key withdrawal reward theft; deduct authorized key withdrawal from userNetDeltas
    const keyWdEval = await adapter.buildAndEvaluate({
      ...basePlan,
      withdrawals: [{ credential: userCred, lovelace: 2_000_000n, redeemer: null }],
      outputs: [
        { address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null },
        { address: attackerAddr, value: mkValue(2_000_000n), datum: null, referenceScriptHash: null },
      ],
    });
    assert.throws(() => verifyWalletEffects(keyWdEval, baseCtx), /unauthorized key reward withdrawal/);
    const keyWdApproval = verifyWalletEffects(keyWdEval, {
      ...baseCtx,
      allowedUserKeyWithdrawals: [userKp.vkh],
    });
    // User spent 10M + 2M staking rewards = 12M, received 9.65M -> true delta = -2_350_000n!
    assert.equal(keyWdApproval.userNetDeltas.lovelace, -2_350_000n);

    // Check 12: Auxiliary data hash binding, label allowlist, and auxiliary script ban
    const cip25Eval = await adapter.buildAndEvaluate({
      ...basePlan,
      auxiliaryData: { 721: { version: 2 } },
    });
    assert.throws(() => verifyWalletEffects(cip25Eval, baseCtx), /undeclared auxiliary_data label 721/);
    assert.doesNotThrow(() =>
      verifyWalletEffects(cip25Eval, { ...baseCtx, allowedAuxiliaryLabels: [721] }),
    );

    // Mismatched auxiliary_data_hash
    const badAuxHashEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        validityIntervalStart: 1_000n,
        ttl: 1_600n,
        auxiliaryDataHash: "ff".repeat(32),
      },
      auxiliaryData: { 721: { version: 2 } },
    });
    assert.throws(
      () => verifyWalletEffects(wrapRawTx(badAuxHashEnc, [userIn]), { ...baseCtx, allowedAuxiliaryLabels: [721] }),
      /auxiliary_data_hash mismatch/,
    );

    // Embedded auxiliary scripts rejected by default
    const auxScriptEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        validityIntervalStart: 1_000n,
        ttl: 1_600n,
      },
      auxiliaryData: { 721: { version: 2 } },
      auxiliaryScripts: { plutusV3Scripts: [hexToBytes("4e4d01000033222220051200120011")] },
    });
    assert.throws(
      () => verifyWalletEffects(wrapRawTx(auxScriptEnc, [userIn]), { ...baseCtx, allowedAuxiliaryLabels: [721] }),
      /scripts embedded inside auxiliary_data/,
    );

    // Check 13a: 1-to-1 Script-input <-> Spend-redeemer binding
    const stateIn = mkUtxo("05", 0, { paymentCredential: { type: "Script", hash: H_STATE_GUARD }, stakeCredential: null }, 3_000_000n);
    const missingSpendRedEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userEnt ? mkUtxo("02", 0, userEnt, 10_000_000n) : userIn, stateIn],
        outputs: [{ address: userBase, value: mkValue(12_650_000n), datum: null, referenceScriptHash: null }],
        spendRedeemers: [], // missing Spend redeemer for stateIn!
        validityRange: { validFrom: 1_000n, validTo: 1_600n },
      }),
    );
    assert.throws(() => verifyWalletEffects(missingSpendRedEval, baseCtx), /missing Spend redeemer/);

    const vkSpendRedEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
        spendRedeemers: [{ inputRef: userIn.ref, redeemer: pdConstr(0, []) }], // Spend redeemer on VK input!
        validityRange: { validFrom: 1_000n, validTo: 1_600n },
      }),
    );
    assert.throws(() => verifyWalletEffects(vkSpendRedEval, baseCtx), /Spend redeemer attached to non-Plutus/);

    // Check 13b: batch_logic_redeemer.entries ascending OutRef check
    const reqA = mkUtxo("10", 0, { paymentCredential: { type: "Script", hash: H_STATE_GUARD }, stakeCredential: null }, 2_000_000n);
    const reqB = mkUtxo("20", 0, { paymentCredential: { type: "Script", hash: H_STATE_GUARD }, stakeCredential: null }, 2_000_000n);
    const makeBatchEval = (reversed: boolean) =>
      adapter.buildAndEvaluate(
        emptyPlan({
          inputs: [userIn, reqA, reqB],
          spendRedeemers: [
            { inputRef: reqA.ref, redeemer: pdConstr(0, []) },
            { inputRef: reqB.ref, redeemer: pdConstr(0, []) },
          ],
          outputs: [
            { address: userBase, value: mkValue(5_650_000n), datum: null, referenceScriptHash: null },
            { address: userBase, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
            { address: userBase, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
          ],
          validityRange: { validFrom: 1_000n, validTo: 1_600n },
          withdrawals: [
            {
              credential: { type: "Script", hash: H_BATCH },
              lovelace: 0n,
              redeemer: encodeBatchLogicRedeemer({
                magic: CVS_MAGIC_HEX,
                wireVersion: CVS_WIRE_VERSION,
                vaultId: H_VAULT,
                stateInputRef: userIn.ref,
                stateOutput: 0,
                entries: reversed
                  ? [
                      { requestRef: reqB.ref, outputIndex: 1, remainderOutput: null, topupLovelace: 0n },
                      { requestRef: reqA.ref, outputIndex: 2, remainderOutput: null, topupLovelace: 0n },
                    ]
                  : [
                      { requestRef: reqA.ref, outputIndex: 1, remainderOutput: null, topupLovelace: 0n },
                      { requestRef: reqB.ref, outputIndex: 2, remainderOutput: null, topupLovelace: 0n },
                    ],
                settlerRewardOutput: null,
              }),
            },
          ],
        }),
      );

    const sortedBatchApproval = verifyWalletEffects(await makeBatchEval(false), {
      ...baseCtx,
      allowedWithdrawZeroScripts: [H_BATCH],
      batchLogicScriptHash: H_BATCH,
    });
    assert.ok(sortedBatchApproval.verifiedChecks.includes("batch_logic_entries_ordered"));

    await assert.rejects(
      async () =>
        verifyWalletEffects(await makeBatchEval(true), {
          ...baseCtx,
          allowedWithdrawZeroScripts: [H_BATCH],
          batchLogicScriptHash: H_BATCH,
        }),
      /batch_logic_redeemer\.entries are not strictly sorted/,
    );
  });
});

// ============================================================================
// 4. BlazeTxAdapter, Slot Snapping, Core Bridge & BoundedTtlCache
// ============================================================================

describe("BlazeTxAdapter, slot snapping, createBlazeCoreBridge & BoundedTtlCache", () => {
  it("snaps POSIX validity ranges inward to exact slot boundaries with 0ms drift", () => {
    const cfg = CARDANO_SLOT_CONFIGS.preprod;
    // lowerMs = zeroTime + 1500ms -> ceil = zeroSlot + 2 (zeroTime + 2000ms)
    // upperMs = zeroTime + 5900ms -> floor = zeroSlot + 5 (zeroTime + 5000ms)
    const lowerMs = cfg.zeroTimeMs + 1_500n;
    const upperMs = cfg.zeroTimeMs + 5_900n;
    assert.equal(posixMsToSlot(lowerMs, cfg, false), cfg.zeroSlot + 1n);
    assert.equal(posixMsToSlot(lowerMs, cfg, true), cfg.zeroSlot + 2n);
    assert.equal(slotToPosixMs(cfg.zeroSlot + 2n, cfg), cfg.zeroTimeMs + 2_000n);

    const snapped = snapValidityRangeToSlots(lowerMs, upperMs, cfg);
    assert.equal(snapped.validFromSlot, cfg.zeroSlot + 2n);
    assert.equal(snapped.validToSlot, cfg.zeroSlot + 5n);
    assert.ok(snapped.validFromMs >= lowerMs);
    assert.ok(snapped.validToMs <= upperMs);

    // Rejects empty snapped interval
    assert.throws(
      () => snapValidityRangeToSlots(cfg.zeroTimeMs + 1_500n, cfg.zeroTimeMs + 2_100n, cfg),
      /Snapped validity range is empty/,
    );
  });

  it("createBlazeCoreBridge round-trips TransactionUnspentOutput, Slot, PlutusV3Script, and Credential", () => {
    const fakeCore: BlazeCoreModuleLike = {
      Address: { fromBytes: (hex) => ({ toBytes: () => hex }) },
      RewardAccount: (hex) => ({ kind: "RewardAccount", hex }),
      PlutusData: { fromCbor: (hex) => ({ toCbor: () => hex }) },
      PolicyId: (hex) => hex,
      AssetName: (hex) => hex,
      AssetId: (hex) => hex,
      Ed25519KeyHashHex: (hex) => hex,
      TransactionId: (hex) => hex,
      Slot: (n) => ({ kind: "Slot", n }),
      PoolId: (hex) => ({ kind: "PoolId", hex }),
      Value: class FakeVal {
        readonly coinVal: bigint;
        readonly ma?: Map<unknown, bigint>;
        constructor(c: bigint, m?: Map<unknown, bigint>) {
          this.coinVal = c;
          this.ma = m;
        }
        coin() {
          return this.coinVal;
        }
        multiasset() {
          return this.ma;
        }
      },
      TransactionInput: class FakeIn {
        readonly txId: unknown;
        readonly idx: bigint;
        constructor(t: unknown, i: bigint) {
          this.txId = t;
          this.idx = i;
        }
        transactionId() {
          return String(this.txId);
        }
        index() {
          return this.idx;
        }
      },
      TransactionOutput: class FakeOut {
        readonly addr: unknown;
        readonly amt: unknown;
        dat?: unknown;
        constructor(a: unknown, v: unknown) {
          this.addr = a;
          this.amt = v;
        }
        setDatum(d: unknown) {
          this.dat = d;
        }
        address() {
          return this.addr;
        }
        amount() {
          return this.amt;
        }
        datum() {
          return this.dat;
        }
      },
      TransactionUnspentOutput: class FakeUtxo {
        readonly i: unknown;
        readonly o: unknown;
        constructor(i: unknown, o: unknown) {
          this.i = i;
          this.o = o;
        }
        input() {
          return this.i;
        }
        output() {
          return this.o;
        }
      },
      Datum: { newInlineData: (d) => ({ asInlineData: () => d }) },
      Credential: { fromCore: (c) => ({ kind: "Credential", ...c }) },
      PlutusV3Script: class FakeV3 {
        readonly hex: string;
        constructor(h: string) {
          this.hex = h;
        }
      },
      Script: { newPlutusV3Script: (s) => ({ kind: "ScriptV3", s }) },
    };

    const bridge = createBlazeCoreBridge(fakeCore);
    assert.deepEqual(bridge.slotFromBigInt!(12345n), { kind: "Slot", n: 12345 });
    assert.deepEqual(
      bridge.credentialFromCvs!({ type: "Script", hash: H_VAULT }),
      { kind: "Credential", hash: H_VAULT, type: 1 },
    );

    const origUtxo: Utxo = {
      ref: { transactionId: "ab".repeat(32), outputIndex: 3 },
      address: {
        paymentCredential: { type: "Script", hash: H_PLB },
        stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: "11".repeat(28) } },
      },
      value: mkValue(4_500_000n, { [assetKey(H_USDM, "5553444d")]: 999n }),
      datum: pdConstr(0, [pdInt(77), pdList([pdBytes("cafe")])]),
      referenceScriptHash: null,
    };
    const blazeUtxo = bridge.makeTxUnspentOutput(origUtxo, 0);
    const roundTripped = bridge.fromBlazeUnspentOutput!(blazeUtxo);
    assert.deepEqual(roundTripped, origUtxo);
  });

  it("parses post-complete CBOR (catching injected evil outputs/collateral), dispatches real Blaze methods, and enforces slot alignment", async () => {
    const userKp = await createMockEd25519Keypair();
    const attackerKp = await createMockEd25519Keypair();
    const userAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: userKp.vkh },
      stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: userKp.vkh } },
    };
    const attackerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: attackerKp.vkh },
      stakeCredential: null,
    };

    const planIn = mkUtxo("02", 0, userAddr, 10_000_000n);
    const coinSelectedIn = mkUtxo("03", 0, userAddr, 8_000_000n);
    const coinSelectedCol = mkUtxo("01", 0, userAddr, 3_000_000n);

    const calls: string[] = [];
    let injectEvilOutput = false;
    let dropResolvedRef = false;

    const core = createBlazeCoreBridge({
      Address: { fromBytes: (hex) => ({ toBytes: () => hex }) },
      RewardAccount: (hex) => ({ hex }),
      PlutusData: { fromCbor: (hex) => ({ toCbor: () => hex }) },
      PolicyId: (hex) => hex,
      AssetName: (hex) => hex,
      AssetId: (hex) => hex,
      Ed25519KeyHashHex: (hex) => hex,
      TransactionId: (hex) => hex,
      Slot: (n) => n,
      PoolId: (hex) => hex,
      Value: class {
        readonly c: bigint;
        readonly m?: Map<unknown, bigint>;
        constructor(c: bigint, m?: Map<unknown, bigint>) {
          this.c = c;
          this.m = m;
        }
        coin() {
          return this.c;
        }
        multiasset() {
          return this.m;
        }
      },
      TransactionInput: class {
        readonly t: unknown;
        readonly i: bigint;
        constructor(t: unknown, i: bigint) {
          this.t = t;
          this.i = i;
        }
        transactionId() {
          return String(this.t);
        }
        index() {
          return this.i;
        }
      },
      TransactionOutput: class {
        readonly a: unknown;
        readonly v: unknown;
        constructor(a: unknown, v: unknown) {
          this.a = a;
          this.v = v;
        }
        address() {
          return this.a;
        }
        amount() {
          return this.v;
        }
      },
      TransactionUnspentOutput: class {
        readonly i: unknown;
        readonly o: unknown;
        constructor(i: unknown, o: unknown) {
          this.i = i;
          this.o = o;
        }
        input() {
          return this.i;
        }
        output() {
          return this.o;
        }
      },
      Credential: { fromCore: (c) => c },
      PlutusV3Script: class {
        readonly h: string;
        constructor(h: string) {
          this.h = h;
        }
      },
      Script: { newPlutusV3Script: (s) => s },
    });

    const providerUtxos = new Map<string, Utxo>([
      [`${coinSelectedIn.ref.transactionId}#0`, coinSelectedIn],
      [`${coinSelectedCol.ref.transactionId}#0`, coinSelectedCol],
    ]);

    const blaze: BlazeInstanceLike = {
      provider: {
        async getParameters() {
          return { minFeeCoefficient: 44, minFeeConstant: 155_381 };
        },
        async resolveUnspentOutputs(inputs) {
          if (dropResolvedRef) return [];
          return inputs.map((inp) => {
            const raw = inp as { transactionId(): string; index(): bigint };
            const u = providerUtxos.get(`${raw.transactionId()}#${Number(raw.index())}`);
            return core.makeTxUnspentOutput(u ?? mkUtxo("99", 0, userAddr, 2_000_000n), 0);
          });
        },
        async evaluateTransaction(): Promise<BlazeRedeemersLike> {
          return {
            values: () => [
              { tag: () => 3, index: () => 0n, exUnits: () => ({ mem: () => 500_000n, steps: () => 150_000_000n }) },
              { tag: () => 0, index: () => 1, exUnits: () => ({ mem: () => 250_000n, steps: () => 80_000_000n }) },
            ],
          };
        },
      },
      newTransaction(): BlazeTxBuilderLike {
        const b: BlazeTxBuilderLike = {
          addInput() {
            calls.push("addInput");
            return b;
          },
          addReferenceInput() {
            calls.push("addReferenceInput");
            return b;
          },
          payAssets() {
            calls.push("payAssets");
            return b;
          },
          lockAssets() {
            calls.push("lockAssets");
            return b;
          },
          addMint() {
            calls.push("addMint");
            return b;
          },
          addWithdrawal() {
            calls.push("addWithdrawal");
            return b;
          },
          addRequiredSigner() {
            calls.push("addRequiredSigner");
            return b;
          },
          provideScript() {
            calls.push("provideScript");
            return b;
          },
          provideCollateral() {
            calls.push("provideCollateral");
            return b;
          },
          addRegisterStake() {
            calls.push("addRegisterStake");
            return b;
          },
          addDeregisterStake() {
            calls.push("addDeregisterStake");
            return b;
          },
          setValidFrom() {
            calls.push("setValidFrom");
            return b;
          },
          setValidUntil() {
            calls.push("setValidUntil");
            return b;
          },
          async complete(): Promise<BlazeTransactionLike> {
            // Blaze coin-selects coinSelectedIn & coinSelectedCol during complete()!
            const outputs = injectEvilOutput
              ? [
                  { address: userAddr, value: mkValue(9_650_000n) },
                  { address: attackerAddr, value: mkValue(8_000_000n) },
                ]
              : [{ address: userAddr, value: mkValue(17_650_000n) }];
            const enc = encodeConwayTransaction({
              body: {
                networkId: 0,
                includeNetworkId: true,
                inputs: [planIn.ref, coinSelectedIn.ref],
                outputs,
                feeLovelace: 350_000n,
                validityIntervalStart: 86_405n,
                ttl: 86_500n,
                certificates: [
                  { kind: "RegisterCredential", credential: { type: "Script", hash: H_VAULT } },
                  { kind: "UnregisterCredential", credential: { type: "Script", hash: H_VAULT } },
                ],
                collateralInputs: [coinSelectedCol.ref],
                collateralReturn: { address: userAddr, value: mkValue(2_000_000n) },
                totalCollateral: 1_000_000n,
                requiredSigners: [userKp.vkh],
              },
              witnessSet: {
                // Zero-ExUnits placeholder triggers provider.evaluateTransaction fallback & numeric tag normalization!
                redeemers: [
                  { tag: "cert", index: 1, data: pdConstr(0, []), exUnits: { mem: 0n, steps: 0n } },
                ],
              },
            });
            return { toCbor: () => enc.txHex, getId: () => enc.txBodyHash };
          },
        };
        return b;
      },
      async signTransaction(tx): Promise<BlazeTransactionLike> {
        const dec = decodeConwayTransaction(hexToBytes(tx.toCbor()));
        const sig = await userKp.sign(hexToBytes(dec.body.txBodyHash));
        const signedBytes = attachVkeyWitnessesToConwayTx(hexToBytes(tx.toCbor()), [
          { vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(sig) },
        ]);
        return { toCbor: () => bytesToHex(signedBytes), getId: () => dec.body.txBodyHash };
      },
      async submitTransaction(tx) {
        return tx.getId!();
      },
    };

    const cfg = CARDANO_SLOT_CONFIGS.preprod;
    let now = 1_000;
    const adapter = new BlazeTxAdapter({
      blaze,
      core,
      networkId: 0,
      slotConfig: cfg,
      maxPendingTxs: 2,
      pendingTxTtlMs: 5_000,
      now: () => now,
    });

    // Rejects unaligned ms timestamps!
    await assert.rejects(
      () =>
        adapter.buildAndEvaluate(
          emptyPlan({
            inputs: [planIn],
            validityRange: { validFrom: cfg.zeroTimeMs + 500n, validTo: cfg.zeroTimeMs + 5_000n },
          }),
        ),
      /not aligned to slotLengthMs/,
    );

    // Rejects inverted slot range (fromSlot >= toSlot)
    await assert.rejects(
      () =>
        adapter.buildAndEvaluate(
          emptyPlan({
            inputs: [planIn],
            validityRange: { validFrom: cfg.zeroTimeMs + 5_000n, validTo: cfg.zeroTimeMs + 5_000n },
          }),
        ),
      /invalid validity range/,
    );

    // Rejects incomplete provider.resolveUnspentOutputs on referenceInputs
    dropResolvedRef = true;
    await assert.rejects(
      () =>
        adapter.buildAndEvaluate(
          emptyPlan({
            inputs: [planIn],
            referenceInputs: [{ transactionId: "ee".repeat(32), outputIndex: 0 }],
          }),
        ),
      /returned 0 of 1 reference inputs/,
    );
    dropResolvedRef = false;

    // Full aligned build with real Blaze methods + numeric RedeemerTag normalization + post-complete resolution
    const fullPlan = emptyPlan({
      inputs: [planIn],
      outputs: [{ address: userAddr, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
      certificates: [
        { kind: "RegisterCredential", credential: { type: "Script", hash: H_VAULT } },
        { kind: "UnregisterCredential", credential: { type: "Script", hash: H_VAULT }, redeemer: pdConstr(0, []) },
      ],
      collateralInputs: [coinSelectedCol],
      providedScripts: ["4e4d01000033222220051200120011"],
      requiredSigners: [userKp.vkh],
      validityRange: { validFrom: cfg.zeroTimeMs + 5_000n, validTo: cfg.zeroTimeMs + 100_000n },
    });

    const evaluated = await adapter.buildAndEvaluate(fullPlan);
    assert.ok(calls.includes("provideScript"));
    assert.ok(calls.includes("provideCollateral"));
    assert.ok(calls.includes("addRegisterStake"));
    assert.ok(calls.includes("addDeregisterStake"));
    // Numeric RedeemerTag 3 -> "withdraw", 0 -> "spend"
    assert.deepEqual(evaluated.exUnits["withdraw:0"], { mem: 500_000n, steps: 150_000_000n });
    assert.deepEqual(evaluated.exUnits["spend:1"], { mem: 250_000n, steps: 80_000_000n });
    // Post-complete coin-selected input & collateral resolved automatically!
    assert.equal(evaluated.sortedInputs.length, 2);
    assert.equal(evaluated.resolvedCollateralInputs.length, 1);

    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [{ type: "VerificationKey", hash: userKp.vkh }],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [userKp.vkh],
      allowedCertificates: fullPlan.certificates,
      networkId: 0,
    });
    assert.equal(approval.userNetDeltas.lovelace, -350_000n);
    const signed = await adapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed);

    // Post-complete CBOR parsing catches evil attacker output injected during complete()!
    injectEvilOutput = true;
    const evilEval = await adapter.buildAndEvaluate(fullPlan);
    const evilApproval = verifyWalletEffects(evilEval, {
      userCredentials: [{ type: "VerificationKey", hash: userKp.vkh }],
      allowedWithdrawZeroScripts: [],
      expectedMint: {},
      allowedSigners: [userKp.vkh],
      allowedCertificates: fullPlan.certificates,
      networkId: 0,
    });
    // User actually lost 8_350_000n lovelace (8 ADA stolen to attacker + 0.35 ADA fee), NOT just 350_000n!
    assert.equal(evilApproval.userNetDeltas.lovelace, -8_350_000n);

    // BoundedTtlCache TTL expiration + evict/clear on BlazeTxAdapter
    now += 6_000; // past 5_000ms TTL
    await assert.rejects(() => adapter.signTx(evilEval), /unknown or expired/);
    adapter.evict(evaluated.txBodyHash);
    adapter.clear();

    // Direct BoundedTtlCache FIFO eviction check
    let t = 0;
    const cache = new BoundedTtlCache<string, number>(2, 100, () => t);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3); // evicts "a"
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b"), 2);
    assert.equal(cache.get("c"), 3);
    t = 150;
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.size, 0);
  });
});

// ============================================================================
// 5. Round-2 Security & Canonicality Regression Tests (C-1, H-1..H-5, M-1..M-4)
// ============================================================================

describe("Round-2 Conway CBOR & Verifier security regressions", () => {
  it("[C-1] uses exact Cardano Ledger Ord RewardAccount (Script before Key) for batch_logic redeemer index while keeping RFC 8949 wire map order", async () => {
    const userKp = await createMockEd25519Keypair();
    const userCred: Credential = { type: "VerificationKey", hash: userKp.vkh };
    const batchCred: Credential = { type: "Script", hash: H_BATCH };

    // Unit-check compareLedgerRewardAccount directly:
    // 1. networkId 0 < 1
    assert.ok(
      compareLedgerRewardAccount(
        { networkId: 0, credential: userCred },
        { networkId: 1, credential: batchCred },
      ) < 0,
    );
    // 2. Same network: Script (0) sorts BEFORE VerificationKey (1) even if raw wire bytes have 0xe0 < 0xf0!
    assert.ok(
      compareLedgerRewardAccount(
        { networkId: 0, credential: batchCred },
        { networkId: 0, credential: userCred },
      ) < 0,
    );
    assert.ok(
      compareLedgerRewardAccount(
        { networkId: 0, credential: userCred },
        { networkId: 0, credential: batchCred },
      ) > 0,
    );

    const userBase: Address = {
      paymentCredential: userCred,
      stakeCredential: { type: "Inline", credential: userCred },
    };
    const userIn = mkUtxo("02", 0, userBase, 10_000_000n);
    const reqA = mkUtxo("10", 0, { paymentCredential: { type: "Script", hash: H_STATE_GUARD }, stakeCredential: null }, 2_000_000n);
    const reqB = mkUtxo("20", 0, { paymentCredential: { type: "Script", hash: H_STATE_GUARD }, stakeCredential: null }, 2_000_000n);

    const adapter = new InMemoryMockTxAdapter({ keypairs: [userKp], networkId: 0 });
    const batchRedeemer = encodeBatchLogicRedeemer({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VAULT,
      stateInputRef: userIn.ref,
      stateOutput: 0,
      entries: [
        { requestRef: reqA.ref, outputIndex: 1, remainderOutput: null, topupLovelace: 0n },
        { requestRef: reqB.ref, outputIndex: 2, remainderOutput: null, topupLovelace: 0n },
      ],
      settlerRewardOutput: null,
    });

    // Co-withdraw Key (0xe0...) AND batch_logic Script (0xf0...) in the same tx!
    const evalTx = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn, reqA, reqB],
        spendRedeemers: [
          { inputRef: reqA.ref, redeemer: pdConstr(0, []) },
          { inputRef: reqB.ref, redeemer: pdConstr(0, []) },
        ],
        outputs: [
          { address: userBase, value: mkValue(6_650_000n), datum: null, referenceScriptHash: null },
          { address: userBase, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
          { address: userBase, value: mkValue(4_000_000n), datum: null, referenceScriptHash: null },
        ],
        withdrawals: [
          { credential: userCred, lovelace: 1_000_000n, redeemer: null },
          { credential: batchCred, lovelace: 0n, redeemer: batchRedeemer },
        ],
      }),
    );

    // Wire CBOR body.withdrawals map STILL has Key (0xe0...) BEFORE Script (0xf0...) per RFC 8949!
    const dec = decodeConwayTransaction(hexToBytes(evalTx.txHex), { strictCanonical: true });
    assert.equal(dec.body.withdrawals[0]!.credential.type, "VerificationKey");
    assert.equal(dec.body.withdrawals[1]!.credential.type, "Script");
    // Yet Cardano Ledger Withdraw redeemer index for batch_logic Script MUST be 0 (Script before Key)!
    const wdRedeemers = dec.witnessSet.redeemers.filter((r) => r.tag === "withdraw");
    assert.equal(wdRedeemers.length, 1);
    assert.equal(wdRedeemers[0]!.index, 0);

    // Verifier Check 13b locates batch_logic at index 0 and validates strictly ascending entries!
    const approval = verifyWalletEffects(evalTx, {
      userCredentials: [userCred],
      allowedWithdrawZeroScripts: [H_BATCH],
      allowedUserKeyWithdrawals: [userKp.vkh],
      batchLogicScriptHash: H_BATCH,
      expectedMint: {},
      allowedSigners: [],
      networkId: 0,
    });
    assert.ok(approval.verifiedChecks.includes("batch_logic_entries_ordered"));
  });

  it("[H-3/H-5/M-3] rejects indefinite CBOR under strictCanonical, non-canonical PlutusData chunking/maps/semantic dup keys, duplicate set elements, int64 overflow, bad attachVkeyWitnesses, and non-minimal witness key 0", () => {
    // 1. PlutusData canonicality hardening:
    // Reject empty indefinite byte string (5f ff)
    assert.throws(() => assertCanonicalPlutusDataCbor(hexToBytes("5fff")), /Empty indefinite/);
    // Reject empty chunk inside indefinite byte string (5f 40 ff)
    assert.throws(() => assertCanonicalPlutusDataCbor(hexToBytes("5f40ff")), /Empty chunk/);
    // Reject indefinite byte string with totalLen <= 64 (5f 41 aa ff)
    assert.throws(() => assertCanonicalPlutusDataCbor(hexToBytes("5f41aaff")), /must exceed 64 bytes/);
    // Reject indefinite byte string with leading chunk != 64 bytes (63 + 2 = 65 bytes)
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes(`5f583f${"aa".repeat(63)}42bbbbff`)),
      /leading chunk length 63/,
    );
    // Accept valid 64 + 1 = 65 byte indefinite byte string
    assert.doesNotThrow(() =>
      assertCanonicalPlutusDataCbor(hexToBytes(`5f5840${"aa".repeat(64)}41bbff`)),
    );
    // Reject empty indefinite list (9f ff) and empty indefinite Constr fields (d8 79 9f ff)
    assert.throws(() => assertCanonicalPlutusDataCbor(hexToBytes("9fff")), /Empty indefinite/);
    assert.throws(() => assertCanonicalPlutusDataCbor(hexToBytes("d8799fff")), /Empty indefinite/);
    // Reject indefinite PlutusData map (bf 01 02 ff)
    assert.throws(() => assertCanonicalPlutusDataCbor(hexToBytes("bf0102ff")), /Indefinite PlutusData CBOR map/);
    // Reject semantically duplicate PlutusData map keys: { [1]: 1, [_ 1]: 2 } -> a2 81 01 01 9f 01 ff 02
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("a28101019f01ff02")),
      /Duplicate key/,
    );

    // 2. Under strictCanonical: true, reject indefinite-length maps, arrays, byte strings, text strings in tx body & aux
    const baseOutRef = `825820${"aa".repeat(32)}00`;
    const indefBodyMap = `bf00d9010281${baseOutRef}01800201ff`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(indefBodyMap), { strictCanonical: true }),
      /Indefinite-length/,
    );
    const indefOutputs = `a300d9010281${baseOutRef}019fff0201`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(indefOutputs), { strictCanonical: true }),
      /Indefinite-length/,
    );
    const indefInputs = `a300d901029f${baseOutRef}ff01800201`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(indefInputs), { strictCanonical: true }),
      /Indefinite-length/,
    );
    const indefBytesTxId = `a300d9010281825f5820${"aa".repeat(32)}ff0001800201`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(indefBytesTxId), { strictCanonical: true }),
      /Indefinite-length/,
    );
    const canonicalMinBody = `a300d9010281${baseOutRef}01800201`;
    // Indefinite text string in auxiliary_data: { 674: (_ "hi") } -> a1 19 02a2 7f 62 6869 ff
    const indefAuxText = "a11902a27f626869ff";
    assert.throws(
      () =>
        decodeConwayTransaction(hexToBytes(`84${canonicalMinBody}a0f5${indefAuxText}`), {
          strictCanonical: true,
        }),
      /Indefinite-length/,
    );

    // 3. Reject duplicate elements in body.certificates, body.proposal_procedures, witness keys 0..4, 6, 7
    const certHex = `82008201581c${H_VAULT}`;
    const dupCertBody = `a400d9010281${baseOutRef}0180020104d9010282${certHex}${certHex}`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(dupCertBody), { strictCanonical: true }),
      /Duplicate certificate/,
    );
    const dupPropBody = `a400d9010281${baseOutRef}0180020114d90102820101`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(dupPropBody), { strictCanonical: true }),
      /Duplicate proposal_procedure/,
    );
    const vkeyEntry = `825820${"11".repeat(32)}5840${"22".repeat(64)}`;
    const dupVkeyWs = `a100d9010282${vkeyEntry}${vkeyEntry}`;
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${canonicalMinBody}${dupVkeyWs}f5f6`)),
      /Duplicate vkeywitness/,
    );
    const dupV3Ws = "a107d90102824301020343010203";
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${canonicalMinBody}${dupV3Ws}f5f6`)),
      /Duplicate element in witness\.plutus_v3_script/,
    );
    const dupPdWs = "a104d90102820101";
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${canonicalMinBody}${dupPdWs}f5f6`)),
      /Duplicate element in witness\.plutus_data/,
    );

    // 4. Witness key 0 rejects non-minimal heads & indefinite byte strings EVEN when strictCanonical: false
    const nonMinimalVkeyWs = `a1008182590020${"11".repeat(32)}5840${"22".repeat(64)}`; // 59 00 20 is non-minimal for 32!
    assert.throws(
      () =>
        decodeConwayTransaction(hexToBytes(`84${canonicalMinBody}${nonMinimalVkeyWs}f5f6`), {
          strictCanonical: false,
        }),
      /Non-minimal CBOR integer head/,
    );
    const indefSigWs = `a10081825820${"11".repeat(32)}5f5840${"22".repeat(64)}ff`;
    assert.throws(
      () =>
        decodeConwayTransaction(hexToBytes(`84${canonicalMinBody}${indefSigWs}f5f6`), {
          strictCanonical: false,
        }),
      /Indefinite-length CBOR byte string/,
    );

    // 5. RFC 8949 length-first asset-name ordering ("ff" 1-byte sorts BEFORE "0000" 2-byte!)
    const userAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "11".repeat(28) },
      stakeCredential: null,
    };
    const encodedOrder = encodeConwayTxBody({
      networkId: 0,
      inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
      outputs: [
        {
          address: userAddr,
          value: mkValue(2_000_000n, {
            [assetKey(H_USDM, "0000")]: 1n,
            [assetKey(H_USDM, "ff")]: 2n,
          }),
        },
      ],
      feeLovelace: 200_000n,
      mints: [{ policy: H_USDM, tokens: { "0000": 1n, ff: 2n } }],
    });
    const encodedHex = bytesToHex(encodedOrder);
    // "41ff" (1-byte bstr 0xff) MUST appear before "420000" (2-byte bstr 0x0000) in both output & mint!
    const firstFf = encodedHex.indexOf("41ff02");
    const first0000 = encodedHex.indexOf("42000001");
    assert.ok(firstFf > 0 && first0000 > firstFf);
    const secondFf = encodedHex.indexOf("41ff02", first0000);
    const second0000 = encodedHex.indexOf("42000001", first0000 + 1);
    assert.ok(secondFf > 0 && second0000 > secondFf);

    // 6. Conway nonZeroInt64 bounds on body.mint (2^63 rejected on encode & decode)
    assert.throws(
      () =>
        encodeConwayTxBody({
          networkId: 0,
          inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
          outputs: [],
          feeLovelace: 200_000n,
          mints: [{ policy: H_USDM, tokens: { "01": 1n << 63n } }],
        }),
      /nonZeroInt64/,
    );
    // Raw CBOR mint with uint 2^63 (0x1b 8000000000000000)
    const overflowMintBody =
      `a400d9010281${baseOutRef}0180020109a1581c${H_USDM}a141011b8000000000000000`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(overflowMintBody), { strictCanonical: true }),
      /nonZeroInt64/,
    );

    // 7. attachVkeyWitnessesToConwayTx rejects invalid is_valid byte (0xf6) and duplicate witness map keys
    assert.throws(
      () => attachVkeyWitnessesToConwayTx(hexToBytes(`84${canonicalMinBody}a0f6f6`), []),
      /Expected CBOR boolean/,
    );
    assert.throws(
      () =>
        attachVkeyWitnessesToConwayTx(
          hexToBytes(`84${canonicalMinBody}a20781410107814102f5f6`),
          [],
        ),
      /Duplicate transaction_witness_set key/,
    );
  });

  it("binds exact raw wire bytes of witness keys 4 and 5 in witnessSet.fingerprint whenever scriptDataHash !== null", async () => {
    const userKp = await createMockEd25519Keypair();
    const userAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: userKp.vkh },
      stakeCredential: null,
    };
    const sdh = "99".repeat(32);
    const rd0 = pdConstr(0, []);
    const enc = encodeConwayTransaction({
      body: {
        networkId: 0,
        includeNetworkId: true,
        inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
        outputs: [{ address: userAddr, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        scriptDataHash: sdh,
      },
      witnessSet: {
        plutusData: [pdInt(1), pdInt(2)],
        redeemers: [{ tag: "withdraw", index: 0, data: rd0, exUnits: { mem: 100n, steps: 200n } }],
      },
      isValid: true,
    });
    const decConway = decodeConwayTransaction(enc.txBytes, { strictCanonical: true });

    // Re-encode witness key 5 as Alonzo array instead of Conway map -> breaks script_data_hash!
    const rd0Hex = bytesToHex(encodePlutusData(rd0));
    const alonzoWsHex =
      "a2" +
      "04d90102820102" +
      `0581840300${rd0Hex}82186418c8`;
    const alonzoTx = hexToBytes(`84${enc.txBodyHex}${alonzoWsHex}f5f6`);
    const decAlonzo = decodeConwayTransaction(alonzoTx, { strictCanonical: false });
    assert.notEqual(decAlonzo.witnessSet.fingerprint, decConway.witnessSet.fingerprint);

    // Reorder witness key 4 (plutus_data: [2, 1] instead of [1, 2]) -> breaks script_data_hash!
    const reorderedPdWsHex =
      "a2" +
      "04d90102820201" +
      `05a182030082${rd0Hex}82186418c8`;
    const reorderedPdTx = hexToBytes(`84${enc.txBodyHex}${reorderedPdWsHex}f5f6`);
    const decReordered = decodeConwayTransaction(reorderedPdTx, { strictCanonical: false });
    assert.notEqual(decReordered.witnessSet.fingerprint, decConway.witnessSet.fingerprint);

    // End-to-end: verifySignedWitnessBinding catches the wire-re-encoded Alonzo redeemer!
    const sig = await userKp.sign(hexToBytes(enc.txBodyHash));
    const signedReencoded = attachVkeyWitnessesToConwayTx(alonzoTx, [
      { vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(sig) },
    ]);
    const evaluated: EvaluatedTx = {
      plan: emptyPlan(),
      sortedInputs: [mkUtxo("aa", 0, userAddr, 10_000_000n)],
      resolvedCollateralInputs: [],
      indexedSpendRedeemers: [],
      txHex: enc.txHex,
      txBodyHex: enc.txBodyHex,
      txBodyHash: enc.txBodyHash,
      exUnits: {},
      feeLovelace: 350_000n,
    };
    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [userAddr.paymentCredential],
      expectedMint: {},
      allowedSigners: [],
      networkId: 0,
    });
    await assert.rejects(
      () =>
        verifySignedWitnessBinding(approval, {
          evaluated,
          vkeyWitnesses: [{ vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(sig) }],
          txHex: bytesToHex(signedReencoded),
        }),
      /witness set keys 1\.\.7/,
    );
  });

  it("[H-1/H-2/H-4/M-1/M-2/M-4] enforces hijacked input accounting, collateralReturn VK/no-datum, partial-sign & subset binding, maxValidityWindowSlots bounds, reg_cert tag 7, and M-4 hardenings", async () => {
    const userKp = await createMockEd25519Keypair();
    const stakeKp = await createMockEd25519Keypair();
    const attackerKp = await createMockEd25519Keypair();

    const userCred: Credential = { type: "VerificationKey", hash: userKp.vkh };
    const stakeCred: Credential = { type: "VerificationKey", hash: stakeKp.vkh };
    const attackerCred: Credential = { type: "VerificationKey", hash: attackerKp.vkh };

    const userBase: Address = {
      paymentCredential: userCred,
      stakeCredential: { type: "Inline", credential: stakeCred },
    };
    const hijackedAddr: Address = {
      paymentCredential: userCred,
      stakeCredential: { type: "Inline", credential: attackerCred },
    };
    const plbWithStakeCred: Address = {
      paymentCredential: { type: "Script", hash: H_PLB },
      stakeCredential: { type: "Inline", credential: stakeCred },
    };
    const usdmKey = assetKey(H_USDM, "5553444d");

    const adapter = new InMemoryMockTxAdapter({ keypairs: [userKp, stakeKp], networkId: 0 });
    const baseCtx = {
      userCredentials: [userCred],
      allowedUserStakeCredentials: [stakeCred],
      cip113PlBaseHashes: [H_PLB],
      expectedMint: {},
      allowedSigners: [userKp.vkh, stakeKp.vkh],
      networkId: 0 as const,
    };

    // [H-1] Spending a "hijacked" input (userPayCred, attackerStakeCred) MUST be deducted from userNetDeltas!
    const hijackedIn = mkUtxo("0a", 0, hijackedAddr, 5_000_000n, { [usdmKey]: 250n });
    const hijackInEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [hijackedIn],
        outputs: [
          {
            address: userBase,
            value: mkValue(4_650_000n, { [usdmKey]: 250n }),
            datum: null,
            referenceScriptHash: null,
          },
        ],
      }),
    );
    const hijackInApproval = verifyWalletEffects(hijackInEval, baseCtx);
    assert.equal(hijackInApproval.userNetDeltas.lovelace, -350_000n);
    assert.equal(hijackInApproval.userNetDeltas[usdmKey], undefined); // 250 in - 250 out = 0!

    // [H-2] Reject collateralReturn to user's PLB Script address AND reject collateralReturn with datumHash/inlineDatum!
    const userIn = mkUtxo("0b", 0, userBase, 10_000_000n);
    const colIn = mkUtxo("0c", 0, userBase, 3_000_000n);
    const plbColRetEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
        collateralInputs: [colIn],
        collateralReturn: { address: plbWithStakeCred, value: mkValue(2_000_000n), datum: null, referenceScriptHash: null },
        totalCollateral: 1_000_000n,
      }),
    );
    assert.throws(
      () => verifyWalletEffects(plbColRetEval, baseCtx),
      /collateral_return address must be VerificationKey-controlled/,
    );
    const datumHashColRetEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
        collateralInputs: [colIn.ref],
        collateralReturn: {
          address: userBase,
          value: mkValue(2_000_000n),
          datumHash: "77".repeat(32),
        },
        totalCollateral: 1_000_000n,
      },
    });
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            plan: emptyPlan(),
            sortedInputs: [userIn],
            resolvedCollateralInputs: [colIn],
            indexedSpendRedeemers: [],
            txHex: datumHashColRetEnc.txHex,
            txBodyHex: datumHashColRetEnc.txBodyHex,
            txBodyHash: datumHashColRetEnc.txBodyHash,
            exUnits: {},
            feeLovelace: 350_000n,
          },
          baseCtx,
        ),
      /datumHash or inlineDatum forbidden on collateral_return/,
    );

    // [H-4] verifySignedWitnessBinding:
    // 1. allowPartialSign: true with no requiredSignerSubset rejects rogue-key-only signature!
    const multiEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
        requiredSigners: [userKp.vkh, stakeKp.vkh],
      }),
    );
    const multiApproval = verifyWalletEffects(multiEval, baseCtx);
    const rogueSig = await attackerKp.sign(hexToBytes(multiEval.txBodyHash));
    const rogueTx = attachVkeyWitnessesToConwayTx(hexToBytes(multiEval.txHex), [
      { vkeyHex: attackerKp.vkeyHex, signatureHex: bytesToHex(rogueSig) },
    ]);
    await assert.rejects(
      () =>
        verifySignedWitnessBinding(
          multiApproval,
          {
            evaluated: multiEval,
            vkeyWitnesses: [{ vkeyHex: attackerKp.vkeyHex, signatureHex: bytesToHex(rogueSig) }],
            txHex: bytesToHex(rogueTx),
          },
          { allowPartialSign: true },
        ),
      /matching approval\.requiredKeyHashes/,
    );
    // 2. allowPartialSign: false with requiredSignerSubset CANNOT downgrade approval.requiredKeyHashes!
    const onlyUserSig = await userKp.sign(hexToBytes(multiEval.txBodyHash));
    const onlyUserTx = attachVkeyWitnessesToConwayTx(hexToBytes(multiEval.txHex), [
      { vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(onlyUserSig) },
    ]);
    await assert.rejects(
      () =>
        verifySignedWitnessBinding(
          multiApproval,
          {
            evaluated: multiEval,
            vkeyWitnesses: [{ vkeyHex: userKp.vkeyHex, signatureHex: bytesToHex(onlyUserSig) }],
            txHex: bytesToHex(onlyUserTx),
          },
          { allowPartialSign: false, requiredSignerSubset: [userKp.vkh] },
        ),
      /missing valid Ed25519 VKey witness/,
    );

    // [M-1] maxValidityWindowSlots rejects omitting validFrom or ttl!
    const noTtlEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
        validityRange: { validFrom: 1_000n, validTo: null },
      }),
    );
    assert.throws(
      () => verifyWalletEffects(noTtlEval, { ...baseCtx, maxValidityWindowSlots: 500n }),
      /maxValidityWindowSlots requires both/,
    );
    const noFromEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: userBase, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
        validityRange: { validFrom: null, validTo: 1_500n },
      }),
    );
    assert.throws(
      () => verifyWalletEffects(noFromEval, { ...baseCtx, maxValidityWindowSlots: 500n }),
      /maxValidityWindowSlots requires both/,
    );

    // [M-2] Conway reg_cert (tag 7, deposit !== null) requires VK witness; Shelley tag 0 does NOT!
    const regTag7Enc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(7_650_000n) }],
        feeLovelace: 350_000n,
        certificates: [{ kind: "RegisterCredential", credential: stakeCred, deposit: 2_000_000n }],
      },
    });
    const regTag7Eval: EvaluatedTx = {
      plan: emptyPlan(),
      sortedInputs: [userIn],
      resolvedCollateralInputs: [],
      indexedSpendRedeemers: [],
      txHex: regTag7Enc.txHex,
      txBodyHex: regTag7Enc.txBodyHex,
      txBodyHash: regTag7Enc.txBodyHash,
      exUnits: {},
      feeLovelace: 350_000n,
    };
    const regTag7Approval = verifyWalletEffects(regTag7Eval, {
      ...baseCtx,
      allowedCertificates: [{ kind: "RegisterCredential", credential: stakeCred }],
    });
    assert.ok(regTag7Approval.requiredKeyHashes.includes(stakeKp.vkh));
    const regTag7Signed = await adapter.signTx(regTag7Eval);
    await verifySignedWitnessBinding(regTag7Approval, regTag7Signed);

    // [M-2] trustedReferenceNativeScriptHashes exempts referenced native script inputs from Spend redeemer requirement
    const refNativeHash = "ab".repeat(28);
    const refNativeIn = mkUtxo(
      "0d",
      0,
      { paymentCredential: { type: "Script", hash: refNativeHash }, stakeCredential: null },
      2_000_000n,
    );
    const refNativeEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn, refNativeIn],
        outputs: [{ address: userBase, value: mkValue(11_650_000n), datum: null, referenceScriptHash: null }],
      }),
    );
    assert.throws(() => verifyWalletEffects(refNativeEval, baseCtx), /missing Spend redeemer/);
    assert.doesNotThrow(() =>
      verifyWalletEffects(refNativeEval, {
        ...baseCtx,
        trustedReferenceNativeScriptHashes: [refNativeHash],
      }),
    );

    // [M-4] CIP-113 PLB stake cred matched against allowedUserStakeCredentials
    const plbStakeEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: plbWithStakeCred, value: mkValue(9_650_000n), datum: null, referenceScriptHash: null }],
      }),
    );
    const plbStakeApproval = verifyWalletEffects(plbStakeEval, baseCtx);
    assert.equal(plbStakeApproval.userNetDeltas.lovelace, -350_000n);

    // [M-4] RoleAuth::WithdrawScript matching userCredentials/allowedUserStakeCredentials deducted from userNetDeltas
    const roleUserCred: Credential = { type: "Script", hash: H_ROLE };
    const roleUserWdEval = await adapter.buildAndEvaluate(
      emptyPlan({
        inputs: [userIn],
        outputs: [{ address: userBase, value: mkValue(10_150_000n), datum: null, referenceScriptHash: null }],
        withdrawals: [{ credential: roleUserCred, lovelace: 500_000n, redeemer: pdConstr(0, []) }],
      }),
    );
    const roleUserApproval = verifyWalletEffects(roleUserWdEval, {
      ...baseCtx,
      allowedUserStakeCredentials: [stakeCred, roleUserCred],
      allowedRoleAuthWithdrawScripts: [H_ROLE],
    });
    // Spent 10M input + 0.5M script reward withdrawal, received 10.15M -> net -350_000n!
    assert.equal(roleUserApproval.userNetDeltas.lovelace, -350_000n);

    // [M-4] Validate input UTxO lovelace >= 0n, qty > 0n, and consistency across sortedInputs & resolvedCollateralInputs
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            ...hijackInEval,
            sortedInputs: [{ ...hijackedIn, value: mkValue(-1n) }],
          },
          baseCtx,
        ),
      /negative lovelace/,
    );
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            ...hijackInEval,
            sortedInputs: [{ ...hijackedIn, value: { lovelace: 5_000_000n, assets: { [usdmKey]: -5n } } }],
          },
          baseCtx,
        ),
      /non-positive asset quantity/,
    );
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            ...hijackInEval,
            resolvedCollateralInputs: [{ ...hijackedIn, value: mkValue(999_999n) }],
          },
          baseCtx,
        ),
      /inconsistent UTxO metadata/,
    );

    // [M-4] Reject bootstrap_witness (witness key 2), rogue vote/propose redeemers, and empty {} auxiliary data
    const minBodyEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
      },
    });
    const validBootstrapWitness = `845820${"11".repeat(32)}5840${"22".repeat(64)}5820${"33".repeat(32)}41a0`;
    const bootstrapTxHex = `84${minBodyEnc.txBodyHex}a102d9010281${validBootstrapWitness}f5f6`;
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            plan: emptyPlan(),
            sortedInputs: [userIn],
            resolvedCollateralInputs: [],
            indexedSpendRedeemers: [],
            txHex: bootstrapTxHex,
            txBodyHex: minBodyEnc.txBodyHex,
            txBodyHash: minBodyEnc.txBodyHash,
            exUnits: {},
            feeLovelace: 350_000n,
          },
          baseCtx,
        ),
      /bootstrap_witness/,
    );
    const voteRedEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
      },
      witnessSet: {
        redeemers: [{ tag: "vote", index: 0, data: pdConstr(0, []) }],
      },
    });
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            plan: emptyPlan(),
            sortedInputs: [userIn],
            resolvedCollateralInputs: [],
            indexedSpendRedeemers: [],
            txHex: voteRedEnc.txHex,
            txBodyHex: voteRedEnc.txBodyHex,
            txBodyHash: voteRedEnc.txBodyHash,
            exUnits: {},
            feeLovelace: 350_000n,
          },
          baseCtx,
        ),
      /rogue governance redeemer/,
    );
    const emptyAuxEnc = encodeConwayTransaction({
      body: {
        networkId: 0,
        inputs: [userIn.ref],
        outputs: [{ address: userBase, value: mkValue(9_650_000n) }],
        feeLovelace: 350_000n,
      },
      auxiliaryData: {},
    });
    assert.throws(
      () =>
        verifyWalletEffects(
          {
            plan: emptyPlan(),
            sortedInputs: [userIn],
            resolvedCollateralInputs: [],
            indexedSpendRedeemers: [],
            txHex: emptyAuxEnc.txHex,
            txBodyHex: emptyAuxEnc.txBodyHex,
            txBodyHash: emptyAuxEnc.txBodyHash,
            exUnits: {},
            feeLovelace: 350_000n,
          },
          baseCtx,
        ),
      /empty auxiliary_data/,
    );
  });

  it("encodes CIP-19 / CIP-5 Bech32 test vectors accurately via pure bech32Encode", () => {
    // Official CIP-19 reward account test vectors:
    assert.equal(
      bech32Encode(
        "stake_test",
        hexToBytes("e0337b62cfff6403a06a3acbc34f8c46003c69fe79a3628cefa9c47251"),
      ),
      "stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn",
    );
    assert.equal(
      bech32Encode(
        "stake",
        hexToBytes("e1337b62cfff6403a06a3acbc34f8c46003c69fe79a3628cefa9c47251"),
      ),
      "stake1uyehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gh6ffgw",
    );
  });

  it("Phase 2 adversarial guard regressions: duplicate value/withdrawal keys, Dijkstra key-14 guards, unknown keys, 4-elem Shelley output, #6.259 desync, uint64 slots, cumulative maxNodes, empty sets, deprecated certs, and encoder canonicality", () => {
    const baseOutRef = `825820${"aa".repeat(32)}00`;
    const minBody = `a300d9010281${baseOutRef}01800201`;
    const addrHex = encodeCardanoAddressHex(0, {
      paymentCredential: { type: "VerificationKey", hash: "11".repeat(28) },
      stakeCredential: null,
    });
    const rewardHex = encodeRewardAccountHex(0, { type: "Script", hash: "22".repeat(28) });

    // [C-1] Duplicate asset name & duplicate policy in output value + duplicate reward account in withdrawals
    const dupAssetOut = `a200581d${addrHex}01821a001e8480a1581c${H_USDM}a241011a000f4240410101`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010281${baseOutRef}0181${dupAssetOut}0201`)),
      /Duplicate asset name/,
    );
    const dupPolOut = `a200581d${addrHex}01821a001e8480a2581c${H_USDM}a141011a000f4240581c${H_USDM}a1410101`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010281${baseOutRef}0181${dupPolOut}0201`)),
      /Duplicate policy/,
    );
    const dupWdBody = `a400d9010281${baseOutRef}0180020105a2581d${rewardHex}1a000f4240581d${rewardHex}00`;
    assert.throws(() => decodeConwayTxBody(hexToBytes(dupWdBody)), /Duplicate withdrawal reward account/);

    // [C-2] Dijkstra credential-form guard in body[14] MUST NOT hide requiredSigners
    const dijkstraGuardBody = `a400d9010281${baseOutRef}018002010ed90102818200581c${"11".repeat(28)}`;
    assert.throws(() => decodeConwayTxBody(hexToBytes(dijkstraGuardBody)), /Expected CBOR byte string/);

    // [C-3] Unknown body[10]/output[4], 4-element Shelley output, #6.259 desync/dup/unknown keys, dup metadata labels
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a400d9010281${baseOutRef}018002010a00`)),
      /Deprecated or invalid/,
    );
    const badOutKey4 = `a300581d${addrHex}011a001e84800400`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010281${baseOutRef}0181${badOutKey4}0201`)),
      /Invalid body\.output map key: 4/,
    );
    const fourElemShelley = `84581d${addrHex}1a001e84805820${"77".repeat(32)}00`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010281${baseOutRef}0181${fourElemShelley}0201`)),
      /Invalid Shelley body\.output length/,
    );
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${minBody}a0f5d90103a20600a101616106`)),
      /Invalid Conway #6\.259 auxiliary_data map key/,
    );
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${minBody}a0f5a2016161016162`)),
      /Duplicate metadata label/,
    );
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${minBody}a0f583a10161618000`)),
      /Shelley-MA auxiliary_data must be a 2-element array/,
    );

    // [H-4] Lossless uint64 slots (> 2^53) on encode+decode & reject negative fee/ttl/outputIndex
    const bigSlot = (1n << 53n) + 1n;
    const bigSlotEnc = encodeConwayTxBody({
      networkId: 0,
      inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
      outputs: [],
      feeLovelace: 200_000n,
      validityIntervalStart: bigSlot,
      ttl: bigSlot + 100n,
    });
    const bigSlotDec = decodeConwayTxBody(bigSlotEnc);
    assert.equal(bigSlotDec.validityIntervalStart, bigSlot);
    assert.equal(bigSlotDec.ttl, bigSlot + 100n);
    assert.throws(
      () =>
        encodeConwayTxBody({
          networkId: 0,
          inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
          outputs: [],
          feeLovelace: 200_000n,
          ttl: -1n,
        }),
      /uint64 bounds/,
    );
    // Negative fee (-1 = 0x20) & negative ttl (-1 = 0x20) rejected on decode
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010281${baseOutRef}01800220`)),
      /Expected unsigned integer/,
    );
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a400d9010281${baseOutRef}018002010320`)),
      /Expected unsigned integer/,
    );

    // [H-5] Cumulative maxNodes enforced across body inputs & witness_set plutus_data
    const twentyInputs = Array.from({ length: 20 }, (_, i) => `825820${"aa".repeat(32)}${i.toString(16).padStart(2, "0")}`).join("");
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010294${twentyInputs}01800201`), { maxNodes: 10 }),
      /maxNodes=10/,
    );
    const twentyPd = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${minBody}a104d9010294${twentyPd}f5f6`), { maxNodes: 15 }),
      /maxNodes=15/,
    );

    // [M-6] Empty nonempty_set/maps, short txId, trailing script_ref bytes, deprecated Shelley certs (5, 6)
    assert.throws(
      () => decodeConwayTxBody(hexToBytes("a300d901028001800201")),
      /must not be empty/,
    );
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a400d9010281${baseOutRef}0180020109a0`)),
      /body\.mint map must not be empty/,
    );
    assert.throws(
      () => decodeConwayTxBody(hexToBytes("a300d90102818244deadbeef0001800201")),
      /expected 32/,
    );
    const trailingRefOut = `a300581d${addrHex}011a001e848003d81849820345440101006100`;
    assert.throws(
      () => decodeConwayTxBody(hexToBytes(`a300d9010281${baseOutRef}0181${trailingRefOut}0201`)),
      /Trailing bytes inside output script_ref/,
    );
    const mirCertBody = `a400d9010281${baseOutRef}0180020104d90102818206820001`;
    assert.throws(() => decodeConwayTxBody(hexToBytes(mirCertBody)), /Deprecated Shelley certificate tag 6/);

    // [M-7] Odd indefinite map in attachVkeyWitnesses & RFC 8949 invalid simple value 0xf8 0x18
    assert.throws(
      () => attachVkeyWitnessesToConwayTx(hexToBytes(`84${minBody}a0f5bf01ff`), []),
      /Odd number of elements/,
    );
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(`84${minBody}a0f5a101f818`), { strictCanonical: false }),
      /Invalid CBOR simple value/,
    );

    // [M-8] Same-voter multi-vote grouping, duplicate certs, and non-canonical metadata label keys
    const multiVoteBody = encodeConwayTxBody({
      networkId: 0,
      inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
      outputs: [],
      feeLovelace: 200_000n,
      votingProcedures: [
        { voterKeyHash: "11".repeat(28), govTxId: "aa".repeat(32), govIndex: 0, vote: 1 },
        { voterKeyHash: "11".repeat(28), govTxId: "bb".repeat(32), govIndex: 1, vote: 0 },
      ],
    });
    assert.equal(decodeConwayTxBody(multiVoteBody).votingProceduresCount, 2);
    assert.throws(
      () =>
        encodeConwayTransaction({
          body: {
            networkId: 0,
            inputs: [{ transactionId: "aa".repeat(32), outputIndex: 0 }],
            outputs: [],
            feeLovelace: 200_000n,
          },
          auxiliaryData: { "01": "a", "1": "b" } as unknown as Record<number, unknown>,
        }),
      /Invalid auxiliary metadata label/,
    );

    // [L-9] #6.102 Constr tag > MAX_SAFE_INTEGER rejected consistently
    assert.throws(
      () => assertCanonicalPlutusDataCbor(hexToBytes("d866821bffffffffffffffff80")),
      /MAX_SAFE_INTEGER/,
    );
  });

  it("Preview E2E Remediation: accepts unsorted Conway #6.258 inputs with canonical Spend redeemer, rejects wire-order redeemer & duplicate inputs", () => {
    const userVkh = "11".repeat(28);
    const scriptHash = "aa".repeat(28);
    const userAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: userVkh },
      stakeCredential: null,
    };
    const scriptAddr: Address = {
      paymentCredential: { type: "Script", hash: scriptHash },
      stakeCredential: null,
    };
    const refLow: OutputReference = { transactionId: "11".repeat(32), outputIndex: 0 };
    const refHigh: OutputReference = { transactionId: "99".repeat(32), outputIndex: 0 };
    const userUtxo: Utxo = {
      ref: refLow,
      address: userAddr,
      value: mkValue(20_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const scriptUtxo: Utxo = {
      ref: refHigh,
      address: scriptAddr,
      value: mkValue(5_000_000n),
      datum: pdConstr(0, []),
      referenceScriptHash: null,
    };
    const colUtxo: Utxo = {
      ref: { transactionId: "55".repeat(32), outputIndex: 0 },
      address: userAddr,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    // Build canonical body with both inputs, then splice CBOR inputs set to UNSORTED [refHigh, refLow]
    const buildUnsortedTx = (spendRedeemerIndex: number, duplicate = false) => {
      const baseEnc = encodeConwayTransaction({
        body: {
          networkId: 0,
          includeNetworkId: true,
          inputs: [refLow, refHigh],
          outputs: [{ address: userAddr, value: mkValue(24_500_000n) }],
          feeLovelace: 500_000n,
          collateralInputs: [colUtxo.ref],
          collateralReturn: { address: userAddr, value: mkValue(9_250_000n) },
          totalCollateral: 750_000n,
        },
        witnessSet: {
          redeemers: [
            { tag: "spend", index: spendRedeemerIndex, data: pdConstr(0, []), exUnits: { mem: 100n, steps: 200n } },
          ],
        },
        isValid: true,
      });
      const lowCbor = `825820${refLow.transactionId}00`;
      const highCbor = `825820${refHigh.transactionId}00`;
      const sortedPair = `${lowCbor}${highCbor}`;
      const replacementPair = duplicate ? `${highCbor}${highCbor}` : `${highCbor}${lowCbor}`;
      assert.ok(baseEnc.txBodyHex.includes(sortedPair), "expected sorted inputs in base body");
      const mutatedBodyHex = baseEnc.txBodyHex.replace(sortedPair, replacementPair);
      const mutatedTxHex = baseEnc.txHex.replace(baseEnc.txBodyHex, mutatedBodyHex);
      const mutatedBodyHash = blake2b256Hex(hexToBytes(mutatedBodyHex));
      const evaluated: EvaluatedTx = {
        plan: {
          intent: "unsorted-input-test",
          inputs: [userUtxo, scriptUtxo],
          referenceInputs: [],
          collateralInputs: [colUtxo],
          outputs: [{ address: userAddr, value: mkValue(24_500_000n), datum: null, referenceScriptHash: null }],
          mints: [],
          withdrawals: [],
          spendRedeemers: [{ inputRef: scriptUtxo.ref, redeemer: pdConstr(0, []) }],
          requiredSigners: [],
          certificates: [],
          validityRange: { validFrom: null, validTo: null },
          auxiliaryData: null,
          feeLovelace: 500_000n,
          collateralReturn: null,
          totalCollateral: null,
          votingProcedures: [],
          proposalProcedures: [],
          donationLovelace: 0n,
        },
        sortedInputs: [userUtxo, scriptUtxo],
        resolvedCollateralInputs: [colUtxo],
        indexedSpendRedeemers: [{ index: spendRedeemerIndex, redeemer: pdConstr(0, []) }],
        txHex: mutatedTxHex,
        txBodyHex: mutatedBodyHex,
        txBodyHash: mutatedBodyHash,
        exUnits: { [`spend:${spendRedeemerIndex}`]: { mem: 100n, steps: 200n } },
        feeLovelace: 500_000n,
      };
      return evaluated;
    };

    const verifyCtx = {
      userCredentials: [userAddr.paymentCredential],
      expectedMint: {},
      allowedSigners: [],
      networkId: 0 as const,
    };

    // 1. Unsorted CBOR [refHigh(script), refLow(user)] + Spend redeemer at canonical index 1 (refHigh) -> PASSES
    const approval = verifyWalletEffects(buildUnsortedTx(1), verifyCtx);
    assert.equal(approval.txBodyHash.length, 64);
    assert.equal(approval.feeLovelace, 500_000n);

    // 2. Unsorted CBOR [refHigh(script), refLow(user)] + Spend redeemer at raw wire index 0 -> FAILS
    assert.throws(
      () => verifyWalletEffects(buildUnsortedTx(0), verifyCtx),
      /Spend redeemer attached to non-Plutus input\[0\]/,
    );

    // 3. Duplicate input in tx.body.inputs -> FAILS
    assert.throws(
      () => verifyWalletEffects(buildUnsortedTx(0, true), verifyCtx),
      /[Dd]uplicate/,
    );
  });

  it("Stage 1C Golden Fixture: decodes & Conway-verifies real @blaze-cardano/sdk Conway #6.258 serialized transaction CBOR (unsorted inputs, mixed Babbage/Shelley outputs, inline datum, mint, withdraw-zero, map redeemers, collateral)", () => {
    // Authentic Conway-era CBOR bytes serialized by `@blaze-cardano/sdk` (`Core.setInConwayEra(true)` +
    // `Core.Transaction.toCbor()`) — NOT produced by `encodeConwayTransaction`, breaking self-round-trip bias.
    const REAL_BLAZE_CONWAY_TX_HEX =
      "84ad00d90102828258209999999999999999999999999999999999999999999999999999999999999999018258202222222222222222222222222222222222222222222222222222222222222222000182a300581d70dc412c4a049d645300322c8dc4448bcc1da9be9478b9fb73b30aa97301821a00b71b00a1581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa145535441544501028201d81843d8798082581d6011111111111111111111111111111111111111111111111111111111821a010b0760a1581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1490014df1073764144411a00989680021a0007a120031a07270ff405a1581df01a610c5dc96607487c111abe90cef380e7dbe9819cb5edf52f27b7ac00081a07270e0009a1581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1490014df1073764144411a009896800dd90102818258205555555555555555555555555555555555555555555555555555555555555555000ed9010281581c111111111111111111111111111111111111111111111111111111110f001082581d60111111111111111111111111111111111111111111111111111111111a008d24d0111a000b71b012d9010281825820777777777777777777777777777777777777777777777777777777777777777700a105a382000182d87980821a000186a01a017d784082010082d87a80821a0001d4c01a01c9c38082030082d87980821a00030d401a02faf080f5f6";
    const EXPECTED_BLAZE_CONWAY_TX_ID =
      "7c8c59113d17fbad7cc46bd0731c9eeef0fa11de02dad54368f4a953a7753fa7";

    // Authentic Babbage-era (untagged sets, list redeemers) Blaze CBOR — must fail strictCanonical
    // and decode cleanly under strictCanonical: false.
    const REAL_BLAZE_BABBAGE_TX_HEX =
      "84ad00828258209999999999999999999999999999999999999999999999999999999999999999018258202222222222222222222222222222222222222222222222222222222222222222000182a300581d70dc412c4a049d645300322c8dc4448bcc1da9be9478b9fb73b30aa97301821a00b71b00a1581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa145535441544501028201d81843d8798082581d6011111111111111111111111111111111111111111111111111111111821a010b0760a1581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1490014df1073764144411a00989680021a0007a120031a07270ff405a1581df01a610c5dc96607487c111abe90cef380e7dbe9819cb5edf52f27b7ac00081a07270e0009a1581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1490014df1073764144411a009896800d818258205555555555555555555555555555555555555555555555555555555555555555000e81581c111111111111111111111111111111111111111111111111111111110f001082581d60111111111111111111111111111111111111111111111111111111111a008d24d0111a000b71b01281825820777777777777777777777777777777777777777777777777777777777777777700a10583840001d87980821a000186a01a017d7840840100d87a80821a0001d4c01a01c9c380840300d87980821a00030d401a02faf080f5f6";
    assert.throws(
      () => decodeConwayTransaction(hexToBytes(REAL_BLAZE_BABBAGE_TX_HEX), { strictCanonical: true }),
      /Missing Conway #6\.258 set tag/,
    );
    const decodedBabbage = decodeConwayTransaction(hexToBytes(REAL_BLAZE_BABBAGE_TX_HEX), {
      strictCanonical: false,
    });
    assert.equal(
      decodedBabbage.body.txBodyHash,
      "1594a7df8fc2dd034280c8aea8e5db7ad21398c14f53f4d4ac4dffa81911d0e3",
    );

    const userVkh = "11".repeat(28);
    const stateGuardHash = "dc412c4a049d645300322c8dc4448bcc1da9be9478b9fb73b30aa973";
    const syncLogicHash = "1a610c5dc96607487c111abe90cef380e7dbe9819cb5edf52f27b7ac";
    const vaultId = "aa".repeat(28);
    const shareAssetName = "0014df107376414441";
    const shareAssetKey = assetKey(vaultId, shareAssetName);
    const stateBeaconKey = assetKey(vaultId, "5354415445");

    const decoded = decodeConwayTransaction(hexToBytes(REAL_BLAZE_CONWAY_TX_HEX), {
      strictCanonical: true,
    });
    assert.equal(decoded.isValid, true);
    assert.equal(decoded.body.txBodyHash, EXPECTED_BLAZE_CONWAY_TX_ID);
    assert.equal(decoded.body.feeLovelace, 500_000n);
    assert.equal(decoded.body.networkId, 0);
    assert.equal(decoded.body.validityIntervalStart, 120_000_000n);
    assert.equal(decoded.body.ttl, 120_000_500n);
    assert.equal(decoded.body.totalCollateral, 750_000n);
    // Blaze serialized inputs unsorted inside #6.258 set: [99..#1, 22..#0]
    assert.deepEqual(decoded.body.inputs, [
      { transactionId: "99".repeat(32), outputIndex: 1 },
      { transactionId: "22".repeat(32), outputIndex: 0 },
    ]);
    assert.deepEqual(decoded.body.referenceInputs, [{ transactionId: "77".repeat(32), outputIndex: 0 }]);
    assert.equal(decoded.body.outputs.length, 2);
    assert.ok(decoded.body.outputs[0]!.inlineDatum !== null, "Expected Babbage map inline datum on STATE output");
    assert.equal(decoded.body.outputs[1]!.inlineDatum, null);
    assert.equal(decoded.body.mint[shareAssetKey], 10_000_000n);
    assert.equal(decoded.body.withdrawals.length, 1);
    assert.equal(decoded.body.withdrawals[0]!.credential.hash, syncLogicHash);
    assert.equal(decoded.body.withdrawals[0]!.lovelace, 0n);
    assert.equal(decoded.witnessSet.redeemers.length, 3);

    const userAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: userVkh },
      stakeCredential: null,
    };
    const stateAddr: Address = {
      paymentCredential: { type: "Script", hash: stateGuardHash },
      stakeCredential: null,
    };

    const userIn: Utxo = {
      ref: { transactionId: "22".repeat(32), outputIndex: 0 },
      address: userAddr,
      value: mkValue(28_000_000n),
      datum: null,
      referenceScriptHash: null,
    };
    const stateIn: Utxo = {
      ref: { transactionId: "99".repeat(32), outputIndex: 1 },
      address: stateAddr,
      value: mkValue(2_000_000n, { [stateBeaconKey]: 1n }),
      datum: pdConstr(0, []),
      referenceScriptHash: null,
    };
    const colIn: Utxo = {
      ref: { transactionId: "55".repeat(32), outputIndex: 0 },
      address: userAddr,
      value: mkValue(10_000_000n),
      datum: null,
      referenceScriptHash: null,
    };

    const evaluated: EvaluatedTx = {
      plan: emptyPlan({ intent: "BlazeGolden.SyncDeposit" }),
      sortedInputs: [userIn, stateIn],
      resolvedCollateralInputs: [colIn],
      indexedSpendRedeemers: [{ index: 1, redeemer: pdConstr(0, []) }],
      txHex: REAL_BLAZE_CONWAY_TX_HEX,
      txBodyHex: decoded.body.rawBodyHex,
      txBodyHash: decoded.body.txBodyHash,
      exUnits: {
        "spend:1": { mem: 100_000n, steps: 25_000_000n },
        "mint:0": { mem: 120_000n, steps: 30_000_000n },
        "withdraw:0": { mem: 200_000n, steps: 50_000_000n },
      },
      feeLovelace: 500_000n,
    };

    const approval = verifyWalletEffects(evaluated, {
      userCredentials: [userAddr.paymentCredential],
      allowedWithdrawZeroScripts: [syncLogicHash],
      expectedMint: { [shareAssetKey]: 10_000_000n },
      allowedSigners: [userVkh],
      networkId: 0,
      maxFeeLovelace: 2_000_000n,
      maxValidityWindowSlots: 1_000n,
    });
    assert.equal(approval.txBodyHash, EXPECTED_BLAZE_CONWAY_TX_ID);
    assert.equal(approval.feeLovelace, 500_000n);
    assert.equal(approval.userNetDeltas.lovelace, -10_500_000n);
    assert.equal(approval.userNetDeltas[shareAssetKey], 10_000_000n);

    // Fail-closed: omitting syncLogic from allowedWithdrawZeroScripts must reject
    assert.throws(
      () =>
        verifyWalletEffects(evaluated, {
          userCredentials: [userAddr.paymentCredential],
          allowedWithdrawZeroScripts: [],
          expectedMint: { [shareAssetKey]: 10_000_000n },
          allowedSigners: [userVkh],
          networkId: 0,
        }),
      /unauthorized withdrawal script/,
    );
  });
});
