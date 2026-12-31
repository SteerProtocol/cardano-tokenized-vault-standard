import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bytesToHex, hexToBytes, hmacSha256, hmacSha256Hex, sha256, sha256Hex } from "@cvs/core";

describe("@cvs/core SHA-256 & HMAC-SHA256 (backed by @noble/hashes)", () => {
  it("matches FIPS 180-4 SHA-256 vectors for empty, ASCII, UTF-8, and subarray inputs", () => {
    assert.equal(
      sha256Hex(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(
      sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assert.equal(
      bytesToHex(sha256(new TextEncoder().encode("abc"))),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    // Multi-byte UTF-8
    assert.equal(
      sha256Hex("CVS-3 Ω"),
      sha256Hex(new TextEncoder().encode("CVS-3 Ω")),
    );
    // Subarray with non-zero byteOffset
    const padded = new Uint8Array([0xff, 0x61, 0x62, 0x63, 0xee]);
    assert.equal(
      sha256Hex(padded.subarray(1, 4)),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("matches RFC 4231 HMAC-SHA256 test vectors", () => {
    // RFC 4231 Test Case 1
    const key1 = hexToBytes("0b".repeat(20));
    const data1 = "Hi There";
    assert.equal(
      hmacSha256Hex(key1, data1),
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );
    assert.equal(
      bytesToHex(hmacSha256(key1, new TextEncoder().encode(data1))),
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );

    // RFC 4231 Test Case 2
    assert.equal(
      hmacSha256Hex("Jefe", "what do ya want for nothing?"),
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });
});
