import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bech32, bech32m } from "@scure/base";
import { bech32Decode, bech32Encode, bytesToHex, hexToBytes } from "@cvs/core";

describe("@cvs/core BIP-173 / CIP-19 Bech32 (backed by @scure/base)", () => {
  it("round-trips Cardano CIP-19 base addresses (> 90 chars), empty payloads, and CIP-5 pool/stake IDs", () => {
    const baseAddrBytes = new Uint8Array(57);
    baseAddrBytes[0] = 0x01; // mainnet base address header
    for (let i = 1; i < 57; i++) baseAddrBytes[i] = i;

    const encoded = bech32Encode("addr", baseAddrBytes);
    assert.ok(encoded.startsWith("addr1"));
    assert.ok(encoded.length > 90, `Expected CIP-19 base address > 90 chars, got ${encoded.length}`);

    const decoded = bech32Decode(encoded);
    assert.equal(decoded.hrp, "addr");
    assert.equal(bytesToHex(decoded.bytes), bytesToHex(baseAddrBytes));

    // Uppercase BIP-173 form must also decode cleanly to lowercase HRP
    const decodedUpper = bech32Decode(encoded.toUpperCase());
    assert.equal(decodedUpper.hrp, "addr");
    assert.equal(bytesToHex(decodedUpper.bytes), bytesToHex(baseAddrBytes));

    // Empty payload round-trip
    const emptyEncoded = bech32Encode("addr", new Uint8Array(0));
    const emptyDecoded = bech32Decode(emptyEncoded);
    assert.equal(emptyDecoded.hrp, "addr");
    assert.equal(emptyDecoded.bytes.length, 0);

    // CIP-5 pool hash (28 bytes) and CIP-19 stake reward addresses (29 bytes)
    const poolBytes = hexToBytes("ab".repeat(28));
    const poolBech32 = bech32Encode("pool", poolBytes);
    assert.equal(bytesToHex(bech32Decode(poolBech32).bytes), "ab".repeat(28));

    const stakeBytes = new Uint8Array(29);
    stakeBytes[0] = 0xe1; // mainnet reward address header
    stakeBytes.fill(0xcd, 1);
    const stakeBech32 = bech32Encode("stake", stakeBytes);
    assert.ok(stakeBech32.startsWith("stake1"));
    assert.equal(bytesToHex(bech32Decode(stakeBech32).bytes), bytesToHex(stakeBytes));

    const stakeTestBytes = new Uint8Array(29);
    stakeTestBytes[0] = 0xe0; // testnet reward address header
    stakeTestBytes.fill(0xef, 1);
    const stakeTestBech32 = bech32Encode("stake_test", stakeTestBytes);
    assert.ok(stakeTestBech32.startsWith("stake_test1"));
    assert.equal(bytesToHex(bech32Decode(stakeTestBech32).bytes), bytesToHex(stakeTestBytes));
  });

  it("enforces exact 1023-char length ceiling (accepts 1023, rejects 1024)", () => {
    // 1023 = hrp(4) + sep(1) + data5(1012) + checksum(6); 632 bytes -> ceil(632*8/5)=1012 5-bit words -> 1023 chars
    const maxBytes = new Uint8Array(632).fill(0x55);
    const maxEncoded = bech32Encode("addr", maxBytes);
    assert.equal(maxEncoded.length, 1023);
    assert.equal(bytesToHex(bech32Decode(maxEncoded).bytes), bytesToHex(maxBytes));

    // 633 bytes -> 1013 5-bit words -> 1024 chars -> must reject
    assert.throws(() => bech32Encode("addr", new Uint8Array(633).fill(0x55)));
  });

  it("rejects Unicode case-fold chars (U+212A Kelvin), Bech32m, mixed-case, bad checksums, bad padding, and control chars", () => {
    const valid = bech32Encode("addr_test", new Uint8Array(29).fill(0x42));
    // Corrupt last character (checksum)
    const last = valid.at(-1) === "q" ? "p" : "q";
    assert.throws(() => bech32Decode(valid.slice(0, -1) + last));
    // Mixed case
    assert.throws(() => bech32Decode(valid[0]!.toUpperCase() + valid.slice(1)));
    // Too short
    assert.throws(() => bech32Decode("a1qqqq"));
    // Invalid HRP length & control/space chars
    assert.throws(() => bech32Encode("", new Uint8Array([1])));
    assert.throws(() => bech32Encode("a".repeat(84), new Uint8Array([1])));
    assert.throws(() => bech32Encode("ad dr", new Uint8Array([1])));
    assert.throws(() => bech32Encode("ad\x1fr", new Uint8Array([1])));
    // Non-ASCII Unicode Kelvin sign U+212A (case-folds to ASCII 'k') must fail closed in BOTH encode and decode
    assert.throws(() => bech32Encode("\u212a", new Uint8Array([1, 2, 3])));
    assert.throws(() => bech32Decode("\u212a1QYPQXE6WFJR"));
    // Bech32m encoding must be rejected by BIP-173 Bech32 decoder
    const bech32mStr = bech32m.encode("addr", bech32m.toWords(new Uint8Array([1, 2, 3])), 1023);
    assert.throws(() => bech32Decode(bech32mStr));
    // Non-zero trailing padding bits & excess padding bits (>= 5 bits) with VALID BIP-173 checksums must be rejected
    const excessPadding = bech32.encode("a", [0]); // 5 trailing zero padding bits (>= 5)
    assert.throws(() => bech32Decode(excessPadding), /Excess padding|padding/i);
    const nonZeroPadding = bech32.encode("a", [0, 1]); // 10 bits -> 1 byte + 2 non-zero trailing bits
    assert.throws(() => bech32Decode(nonZeroPadding), /Non-zero padding|padding/i);
  });
});
