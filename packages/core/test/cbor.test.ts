import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_BYTES,
  CVS_WIRE_VERSION,
  DATUM_TAGS,
  POSIX_MS_MAX,
  UQTY_MAX,
  bytesEqual,
  bytesToHex,
  compareOutRef,
  concatBytes,
  cvsMagicBytes,
  decodePlutusData,
  decodePlutusDataWithOffset,
  encodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  pdMap,
  projectRequestRecovery,
  projectValuationClaims,
  skipCborItemRaw,
  type PlutusData,
} from "@cvs/core";

describe("@cvs/core iterative bounded PlutusData CBOR engine", () => {
  it("encodes canonical Constr tags 0..6 (#6.121..127), 7..127 (#6.1280..1400), and >=128 (#6.102)", () => {
    // Constr 0 [] -> #6.121([]) = d87980
    assert.equal(encodePlutusDataHex(pdConstr(0, [])), "d87980");
    // Constr 6 [] -> #6.127([]) = d87f80
    assert.equal(encodePlutusDataHex(pdConstr(6, [])), "d87f80");
    // Constr 7 [] -> #6.1280([]) = d9050080 (ClaimEscrowDatum Tag 7!)
    assert.equal(encodePlutusDataHex(pdConstr(7, [])), "d9050080");
    // Constr 127 [] -> #6.1400([]) = d9057880
    assert.equal(encodePlutusDataHex(pdConstr(127, [])), "d9057880");
    // Constr 128 [] -> #6.102([128, []]) = d86682188080
    assert.equal(encodePlutusDataHex(pdConstr(128, [])), "d86682188080");

    for (const tag of [0, 1, 6, 7, 8, 127, 128, 999]) {
      const node = pdConstr(tag, [pdInt(42n)]);
      const dec = decodePlutusData(encodePlutusData(node));
      assert.deepEqual(dec, node);
    }
  });

  it("round-trips 64-bit boundary and 128-bit #6.2/#6.3 bignums exactly (RFC 8949)", () => {
    const cases: bigint[] = [
      0n,
      1n,
      -1n,
      23n,
      24n,
      -24n,
      -25n,
      (1n << 64n) - 1n,
      1n << 64n, // #6.2 unsigned bignum
      -(1n << 64n), // major 1 max (-2^64)
      -(1n << 64n) - 1n, // #6.3 negative bignum
      UQTY_MAX,
      -UQTY_MAX,
    ];
    for (const n of cases) {
      const bytes = encodePlutusData(pdInt(n));
      const dec = decodePlutusData(bytes);
      assert.deepEqual(dec, pdInt(n), `Failed for ${n.toString()}`);
    }
    // Verify exact RFC 8949 #6.2 tag (0xc2) for 2^64 and #6.3 tag (0xc3) for -2^64 - 1
    assert.equal(encodePlutusData(pdInt(1n << 64n))[0], 0xc2);
    assert.equal(encodePlutusData(pdInt(-(1n << 64n) - 1n))[0], 0xc3);
  });

  it("encodes <= 64B definite and > 64B indefinite chunked bounded_bytes (0x5f...0xff)", () => {
    const b64 = new Uint8Array(64).fill(0xab);
    const enc64 = encodePlutusData(pdBytes(b64));
    assert.notEqual(enc64[0], 0x5f);
    assert.deepEqual(decodePlutusData(enc64), pdBytes(b64));

    const b150 = new Uint8Array(150);
    for (let i = 0; i < b150.length; i++) b150[i] = i & 0xff;
    const enc150 = encodePlutusData(pdBytes(b150));
    assert.equal(enc150[0], 0x5f);
    assert.equal(enc150[enc150.length - 1], 0xff);
    const dec150 = decodePlutusData(enc150);
    assert.equal(dec150.kind, "bytes");
    if (dec150.kind === "bytes") {
      assert.ok(bytesEqual(dec150.value, b150));
    }

    // Reject illegal non-chunked 65-byte definite byte string on decode
    const bad65 = new Uint8Array(67);
    bad65[0] = 0x58; // major 2, 1-byte length
    bad65[1] = 65;
    assert.throws(() => decodePlutusData(bad65), /exceeds 64 bytes/);
  });

  it("enforces maxDepth and maxNodes bounds iteratively without overflowing the JavaScript call stack", () => {
    // Build a 100-deep nested list CBOR (0x81 repeated 100 times + 0x00)
    const deep = new Uint8Array(101);
    deep.fill(0x81, 0, 100);
    deep[100] = 0x00;
    assert.throws(() => decodePlutusData(deep), /maxDepth/);
    // Succeeds when maxDepth is raised cleanly (zero recursion!)
    const ok = decodePlutusData(deep, { maxDepth: 128 });
    assert.equal(ok.kind, "list");

    // Node bomb
    const many = pdList(Array.from({ length: 50 }, (_, i) => pdInt(i)));
    const encMany = encodePlutusData(many);
    assert.throws(() => decodePlutusData(encMany, { maxNodes: 20 }), /maxNodes/);
  });

  it("sorts OutputReferences canonically by (tx_id bytes ASC, output_index integer ASC)", () => {
    const a = { transactionId: "01".repeat(32), outputIndex: 2 };
    const b = { transactionId: "01".repeat(32), outputIndex: 10 };
    const c = { transactionId: "02".repeat(32), outputIndex: 0 };
    const sorted = [c, b, a].sort(compareOutRef);
    assert.deepEqual(sorted, [a, b, c]);
  });

  it("projects RequestDatum recovery even with corrupted economic_body and skips opaque Valuation evidence", () => {
    const vid = "aa".repeat(28);
    const vkh = "0b".repeat(28);
    const recPd: PlutusData = pdConstr(0, [
      pdBytes(vid),
      pdConstr(0, [pdBytes(vkh)]),
      pdConstr(0, [pdConstr(0, [pdBytes(vkh)]), pdConstr(1, [])]),
      pdInt(50_000n),
    ]);
    // Corrupted economic_body: arbitrary map + weird int!
    const garbageBody = pdMap([[pdInt(999n), pdBytes(new Uint8Array([1, 2, 3]))]]);
    const reqCbor = encodePlutusData(
      pdConstr(DATUM_TAGS.RequestDatum, [
        pdBytes(cvsMagicBytes()),
        pdInt(CVS_WIRE_VERSION),
        recPd,
        garbageBody,
      ]),
    );
    const proj = projectRequestRecovery(reqCbor);
    assert.equal(proj.recovery.vaultId, vid);
    assert.equal(proj.recovery.deadlinePosixMs, 50_000n);
    assert.equal(bytesToHex(proj.rawEconomicBody), encodePlutusDataHex(garbageBody));

    // ValuationEnvelope with opaque evidence
    const claimPd = pdConstr(1, [pdBytes(vid)]);
    const opaqueEv = pdBytes(hexToBytes("deadbeef"));
    const envCbor = encodePlutusData(
      pdConstr(0, [
        pdBytes(cvsMagicBytes()),
        pdInt(CVS_WIRE_VERSION),
        pdList([claimPd]),
        opaqueEv,
      ]),
    );
    const vProj = projectValuationClaims(envCbor);
    assert.equal(vProj.claims.length, 1);
    assert.equal(bytesToHex(vProj.rawEvidence), encodePlutusDataHex(opaqueEv));

    // CVS_MAGIC_BYTES is frozen and cvsMagicBytes() returns independent mutable copies
    assert.ok(Object.isFrozen(CVS_MAGIC_BYTES));
    const m1 = cvsMagicBytes();
    const m2 = cvsMagicBytes();
    m1[0] = 0x00;
    assert.equal(m2[0], 0x43);
  });

  it("rejects malformed CBOR framing, stray 0xff, odd indefinite maps, 0xdf, and invalid major 7 in skipCborItemRaw & decodePlutusData", () => {
    // Stray 0xff at root, inside definite array, and after tag
    assert.throws(() => skipCborItemRaw(new Uint8Array([0xff]), 0), /0xff|break/i);
    assert.throws(() => skipCborItemRaw(new Uint8Array([0x81, 0xff]), 0), /0xff|break/i);
    assert.throws(() => skipCborItemRaw(new Uint8Array([0xd8, 0x79, 0xff]), 0), /0xff|break/i);

    // Odd-length indefinite map: 0xbf 0x01 0xff
    assert.throws(() => skipCborItemRaw(new Uint8Array([0xbf, 0x01, 0xff]), 0), /0xff|break/i);
    assert.throws(() => decodePlutusData(new Uint8Array([0xbf, 0x01, 0xff])));
    // Valid empty & even indefinite maps succeed in skipCborItemRaw
    assert.equal(skipCborItemRaw(new Uint8Array([0xbf, 0xff]), 0).nextOffset, 2);
    assert.equal(skipCborItemRaw(new Uint8Array([0xbf, 0x01, 0x02, 0xff]), 0).nextOffset, 4);
    assert.equal(skipCborItemRaw(new Uint8Array([0xbf, 0x81, 0x01, 0x02, 0xff]), 0).nextOffset, 5);

    // Indefinite tag 0xdf rejected in both decode and skip
    assert.throws(() => decodePlutusData(new Uint8Array([0xdf, 0x00, 0xff])), /0xdf|indefinite/i);
    assert.throws(() => skipCborItemRaw(new Uint8Array([0xdf, 0x00, 0xff]), 0), /0xdf|indefinite/i);

    // Invalid major-7 ai=24 with arg < 32 (e.g., 0xf8 0x1f) rejected in skipCborItemRaw
    assert.throws(() => skipCborItemRaw(new Uint8Array([0xf8, 0x1f]), 0), /simple value/i);
    assert.equal(skipCborItemRaw(new Uint8Array([0xf8, 0x20]), 0).nextOffset, 2);

    // Oversized definite container lengths exceeding remaining input rejected cleanly
    assert.throws(() => decodePlutusData(hexToBytes("9bffffffffffffffff")), /exceeds remaining/i);
    assert.throws(() => decodePlutusData(hexToBytes("bbffffffffffffffff")), /exceeds remaining/i);
    assert.throws(() => skipCborItemRaw(hexToBytes("9bffffffffffffffff"), 0), /exceeds remaining/i);
    assert.throws(() => skipCborItemRaw(hexToBytes("bbffffffffffffffff"), 0), /exceeds remaining/i);
    assert.throws(() => skipCborItemRaw(hexToBytes("5bffffffffffffffff"), 0), /Unexpected end/i);
  });

  it("enforces maxNodes on indefinite byte/text chunks and validates options & startOffset", () => {
    // 20 single-byte chunks inside indefinite byte string: 0x5f (0x41 0xaa)*20 0xff
    const chunksBytes = new Uint8Array(2 + 20 * 2);
    chunksBytes[0] = 0x5f;
    for (let i = 0; i < 20; i++) {
      chunksBytes[1 + i * 2] = 0x41;
      chunksBytes[2 + i * 2] = 0xaa;
    }
    chunksBytes[chunksBytes.length - 1] = 0xff;
    assert.throws(() => decodePlutusData(chunksBytes, { maxNodes: 10 }), /maxNodes/);
    assert.throws(() => skipCborItemRaw(chunksBytes, 0, { maxNodes: 10 }), /maxNodes/);

    // #6.2 bignum wrapping indefinite byte string with 20 chunks
    const bignumChunks = concatBytes([new Uint8Array([0xc2]), chunksBytes]);
    assert.throws(() => decodePlutusData(bignumChunks, { maxNodes: 10 }), /maxNodes/);

    // Indefinite text string chunks in skipCborItemRaw: 0x7f (0x61 0x61)*20 0xff
    const textChunks = new Uint8Array(2 + 20 * 2);
    textChunks[0] = 0x7f;
    for (let i = 0; i < 20; i++) {
      textChunks[1 + i * 2] = 0x61;
      textChunks[2 + i * 2] = 0x61;
    }
    textChunks[textChunks.length - 1] = 0xff;
    assert.throws(() => skipCborItemRaw(textChunks, 0, { maxNodes: 10 }), /maxNodes/);

    // Invalid startOffset values
    const sample = encodePlutusData(pdInt(1n));
    assert.throws(() => decodePlutusDataWithOffset(sample, -1), /startOffset/);
    assert.throws(() => decodePlutusDataWithOffset(sample, sample.length), /Unexpected end/);
    assert.throws(() => decodePlutusDataWithOffset(sample, sample.length + 1), /startOffset/);
    assert.throws(() => decodePlutusDataWithOffset(sample, Number.NaN), /startOffset/);
    assert.throws(() => decodePlutusDataWithOffset(sample, 0.5), /startOffset/);
    assert.throws(() => skipCborItemRaw(sample, -1), /startOffset/);
    assert.throws(() => skipCborItemRaw(sample, sample.length), /Unexpected end/);
    assert.throws(() => skipCborItemRaw(sample, Number.NaN), /startOffset/);

    // Invalid maxDepth / maxNodes options
    for (const badOpts of [
      { maxDepth: Number.NaN },
      { maxDepth: -1 },
      { maxDepth: 1.5 },
      { maxDepth: Number.POSITIVE_INFINITY },
      { maxNodes: Number.NaN },
      { maxNodes: 0 },
      { maxNodes: -5 },
      { maxNodes: 2.5 },
    ]) {
      assert.throws(() => encodePlutusData(pdInt(1n), badOpts), /Invalid CBOR max/);
      assert.throws(() => decodePlutusDataWithOffset(sample, 0, badOpts), /Invalid CBOR max/);
      assert.throws(() => skipCborItemRaw(sample, 0, badOpts), /Invalid CBOR max/);
    }
  });

  it("enforces #6.102 safe integer tag bounds and supports #6.102 & strict framing in projectors", () => {
    // Reject > MAX_SAFE_INTEGER tag in pdConstr, encodePlutusData, and #6.102 decode
    const unsafeTag = Number.MAX_SAFE_INTEGER + 1;
    assert.throws(() => pdConstr(unsafeTag, []), /Invalid constr tag/);
    assert.throws(
      () => encodePlutusData({ kind: "constr", tag: unsafeTag, fields: [] }),
      /Invalid PlutusData constr tag/,
    );
    // #6.102([2^53, []]) = d866 82 1b0020000000000000 80
    const badTag102 = hexToBytes("d866821b002000000000000080");
    assert.throws(() => decodePlutusData(badTag102), /MAX_SAFE_INTEGER/);
    assert.throws(() => projectValuationClaims(badTag102), /MAX_SAFE_INTEGER/);

    const vid = "aa".repeat(28);
    const vkh = "0b".repeat(28);
    const recPd: PlutusData = pdConstr(0, [
      pdBytes(vid),
      pdConstr(0, [pdBytes(vkh)]),
      pdConstr(0, [pdConstr(0, [pdBytes(vkh)]), pdConstr(1, [])]),
      pdInt(50_000n),
    ]);
    const body = pdInt(7n);

    // #6.102 encoding for RequestDatum (tag 2) and ValuationEnvelope (tag 0) — both definite & indefinite fields
    const reqFields = concatBytes([
      encodePlutusData(pdBytes(cvsMagicBytes())),
      encodePlutusData(pdInt(CVS_WIRE_VERSION)),
      encodePlutusData(recPd),
      encodePlutusData(body),
    ]);
    const req102Def = concatBytes([hexToBytes("d866820284"), reqFields]);
    assert.equal(projectRequestRecovery(req102Def).recovery.vaultId, vid);
    const req102Indef = concatBytes([hexToBytes("d86682029f"), reqFields, new Uint8Array([0xff])]);
    assert.equal(projectRequestRecovery(req102Indef).recovery.vaultId, vid);

    const valFields = concatBytes([
      encodePlutusData(pdBytes(cvsMagicBytes())),
      encodePlutusData(pdInt(CVS_WIRE_VERSION)),
      encodePlutusData(pdList([])),
      encodePlutusData(pdBytes(hexToBytes("cafe"))),
    ]);
    const val102Def = concatBytes([hexToBytes("d866820084"), valFields]);
    assert.equal(projectValuationClaims(val102Def).claims.length, 0);
    const val102Indef = concatBytes([hexToBytes("d86682009f"), valFields, new Uint8Array([0xff])]);
    assert.equal(projectValuationClaims(val102Indef).claims.length, 0);

    // Truncated 3-field RequestDatum / ValuationEnvelope
    const req3Fields = encodePlutusData(
      pdConstr(DATUM_TAGS.RequestDatum, [pdBytes(cvsMagicBytes()), pdInt(CVS_WIRE_VERSION), recPd]),
    );
    assert.throws(() => projectRequestRecovery(req3Fields));
    const val3Fields = encodePlutusData(
      pdConstr(0, [pdBytes(cvsMagicBytes()), pdInt(CVS_WIRE_VERSION), pdList([])]),
      { definiteArrays: true },
    );
    assert.throws(() => projectValuationClaims(val3Fields), /Expected 4 fields/);

    // Extra 5th field (indefinite & definite)
    const req5Indef = encodePlutusData(
      pdConstr(DATUM_TAGS.RequestDatum, [
        pdBytes(cvsMagicBytes()),
        pdInt(CVS_WIRE_VERSION),
        recPd,
        body,
        pdInt(99n),
      ]),
    );
    assert.throws(() => projectRequestRecovery(req5Indef), /0xff/);
    const val5Def = encodePlutusData(
      pdConstr(0, [pdBytes(cvsMagicBytes()), pdInt(CVS_WIRE_VERSION), pdList([]), body, pdInt(1n)]),
      { definiteArrays: true },
    );
    assert.throws(() => projectValuationClaims(val5Def), /Expected 4 fields/);

    // Missing closing 0xff on indefinite Constr
    assert.throws(
      () => projectRequestRecovery(concatBytes([hexToBytes("d87b9f"), reqFields])),
      /0xff/,
    );
    assert.throws(
      () => projectValuationClaims(concatBytes([hexToBytes("d8799f"), valFields])),
      /0xff/,
    );

    // Trailing bytes after valid definite or indefinite Constr
    const validReqDef = encodePlutusData(
      pdConstr(DATUM_TAGS.RequestDatum, [pdBytes(cvsMagicBytes()), pdInt(CVS_WIRE_VERSION), recPd, body]),
      { definiteArrays: true },
    );
    assert.throws(
      () => projectRequestRecovery(concatBytes([validReqDef, new Uint8Array([0x00])])),
      /Trailing CBOR bytes/,
    );
    assert.throws(
      () => projectValuationClaims(concatBytes([val102Indef, new Uint8Array([0x00])])),
      /Trailing CBOR bytes/,
    );

    // Non-matching huge BigInt wire_version (2^64 + 3)
    const badVerReq = encodePlutusData(
      pdConstr(DATUM_TAGS.RequestDatum, [
        pdBytes(cvsMagicBytes()),
        pdInt((1n << 64n) + 3n),
        recPd,
        body,
      ]),
    );
    assert.throws(() => projectRequestRecovery(badVerReq), /wire_version/);
  });

  it("enforces exact byte lengths and validPosixMs in decodeRoleAuthPd & decodeRecoveryHeaderPd", () => {
    const vid = "aa".repeat(28);
    const vkh = "0b".repeat(28);
    const mkReq = (vaultIdHex: string, roleAuth: PlutusData, deadline: bigint) =>
      encodePlutusData(
        pdConstr(DATUM_TAGS.RequestDatum, [
          pdBytes(cvsMagicBytes()),
          pdInt(CVS_WIRE_VERSION),
          pdConstr(0, [
            pdBytes(vaultIdHex),
            roleAuth,
            pdConstr(0, [pdConstr(0, [pdBytes(vkh)]), pdConstr(1, [])]),
            pdInt(deadline),
          ]),
          pdInt(0n),
        ]),
      );

    // Bad vaultId length (27 bytes)
    assert.throws(
      () => projectRequestRecovery(mkReq("aa".repeat(27), pdConstr(0, [pdBytes(vkh)]), 1000n)),
      /vaultId length/,
    );
    // Negative deadline and > POSIX_MS_MAX deadline
    assert.throws(
      () => projectRequestRecovery(mkReq(vid, pdConstr(0, [pdBytes(vkh)]), -1n)),
      /deadlinePosixMs/,
    );
    assert.throws(
      () => projectRequestRecovery(mkReq(vid, pdConstr(0, [pdBytes(vkh)]), POSIX_MS_MAX + 1n)),
      /deadlinePosixMs/,
    );
    // RoleAuth.Key wrong length
    assert.throws(
      () => projectRequestRecovery(mkReq(vid, pdConstr(0, [pdBytes("0b".repeat(27))]), 1000n)),
      /vkh length/,
    );
    // RoleAuth.WithdrawScript wrong length
    assert.throws(
      () => projectRequestRecovery(mkReq(vid, pdConstr(1, [pdBytes("0b".repeat(29))]), 1000n)),
      /scriptHash length/,
    );
    // RoleAuth.CapabilityNft wrong policy length and >32B name length
    assert.throws(
      () =>
        projectRequestRecovery(
          mkReq(vid, pdConstr(2, [pdBytes("0c".repeat(20)), pdBytes("01")]), 1000n),
        ),
      /policy length/,
    );
    assert.throws(
      () =>
        projectRequestRecovery(
          mkReq(vid, pdConstr(2, [pdBytes("0c".repeat(28)), pdBytes("01".repeat(33))]), 1000n),
        ),
      /name length/,
    );
    // Valid CapabilityNft with 32B name succeeds
    const okCap = projectRequestRecovery(
      mkReq(vid, pdConstr(2, [pdBytes("0c".repeat(28)), pdBytes("01".repeat(32))]), POSIX_MS_MAX),
    );
    assert.equal(okCap.recovery.controller.kind, "CapabilityNft");

    // allowUnboundedRecoveryHeader: true relaxes vaultId length & deadlinePosixMs bounds
    // so emergency CancelRequest tooling can project any UTxO that request_guard.ak allows cancelling,
    // while still enforcing structural types, RoleAuth, and Address validity!
    const shortVidReq = mkReq("ab".repeat(12), pdConstr(0, [pdBytes(vkh)]), -999n);
    const hugeDeadlineReq = mkReq("", pdConstr(0, [pdBytes(vkh)]), POSIX_MS_MAX + 123_456n);
    const projShort = projectRequestRecovery(shortVidReq, { allowUnboundedRecoveryHeader: true });
    assert.equal(projShort.recovery.vaultId, "ab".repeat(12));
    assert.equal(projShort.recovery.deadlinePosixMs, -999n);
    assert.deepEqual(projShort.recovery.controller, { kind: "Key", vkh });

    const projHuge = projectRequestRecovery(hugeDeadlineReq, {
      allowUnboundedRecoveryHeader: true,
    });
    assert.equal(projHuge.recovery.vaultId, "");
    assert.equal(projHuge.recovery.deadlinePosixMs, POSIX_MS_MAX + 123_456n);

    // Even with allowUnboundedRecoveryHeader: true, malformed RoleAuth / Address / field types still throw!
    assert.throws(
      () =>
        projectRequestRecovery(mkReq("ab".repeat(12), pdConstr(0, [pdBytes("0b".repeat(27))]), -1n), {
          allowUnboundedRecoveryHeader: true,
        }),
      /vkh length/,
    );
    assert.throws(
      () =>
        projectRequestRecovery(
          encodePlutusData(
            pdConstr(DATUM_TAGS.RequestDatum, [
              pdBytes(cvsMagicBytes()),
              pdInt(CVS_WIRE_VERSION),
              pdConstr(0, [
                pdInt(1n), // wrong type for vaultId (int instead of bytes)
                pdConstr(0, [pdBytes(vkh)]),
                pdConstr(0, [pdConstr(0, [pdBytes(vkh)]), pdConstr(1, [])]),
                pdInt(1000n),
              ]),
              pdInt(0n),
            ]),
          ),
          { allowUnboundedRecoveryHeader: true },
        ),
      /Invalid RecoveryHeader field types/,
    );
  });
});
