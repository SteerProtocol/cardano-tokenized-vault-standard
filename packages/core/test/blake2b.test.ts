import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  blake2b,
  blake2b224,
  blake2b224Hex,
  blake2b256,
  blake2b256Hex,
  bytesToHex,
  utf8ToBytes,
} from "@cvs/core";

describe("@cvs/core TypeScript RFC 7693 Blake2b", () => {
  it("matches official RFC 7693 test vectors for Blake2b-224, Blake2b-256, and Blake2b-512", () => {
    const empty = new Uint8Array(0);
    const abc = utf8ToBytes("abc");

    // RFC 7693 Appendix A: BLAKE2b-512("abc")
    assert.equal(
      bytesToHex(blake2b(empty, 64)),
      "786a02f742015903c6c6fd852552d272912f4740e15847618a86e217f71f5419d25e1031afee585313896444934eb04b903a685b1448b755d56f701afe9be2ce",
    );
    assert.equal(
      bytesToHex(blake2b(abc, 64)),
      "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
    );

    // Standard BLAKE2b-256 vectors
    assert.equal(
      blake2b256Hex(empty),
      "0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8",
    );
    assert.equal(
      blake2b256Hex(abc),
      "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319",
    );
    assert.equal(blake2b256(abc).length, 32);

    // Standard BLAKE2b-224 vectors (Cardano script / credential hash length)
    assert.equal(
      blake2b224Hex(empty),
      "836cc68931c2e4e3e838602eca1902591d216837bafddfe6f0c8cb07",
    );
    assert.equal(
      blake2b224Hex(abc),
      "9bd237b02a29e43bdd6738afa5b53ff0eee178d6210b618e4511aec8",
    );
    assert.equal(blake2b224(abc).length, 28);
  });

  it("matches OpenSSL/Node crypto across 128-byte multi-block boundaries (0, 1, 127, 128, 129, 255, 256, 257)", () => {
    const lengths = [0, 1, 127, 128, 129, 255, 256, 257];
    for (const len of lengths) {
      const msg = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        msg[i] = (i * 37 + 13) & 0xff;
      }
      // Cross-verify BLAKE2b-512 against Node's OpenSSL blake2b512
      const expected512 = createHash("blake2b512").update(msg).digest("hex");
      assert.equal(
        bytesToHex(blake2b(msg, 64)),
        expected512,
        `BLAKE2b-512 mismatch at length=${len}`,
      );

      // Verify 224 and 256 output lengths and determinism across boundaries
      const h224 = blake2b224(msg);
      const h256 = blake2b256(msg);
      assert.equal(h224.length, 28);
      assert.equal(h256.length, 32);
      assert.equal(bytesToHex(h224), blake2b224Hex(msg));
      assert.equal(bytesToHex(h256), blake2b256Hex(msg));
    }

    // Reference multi-block BLAKE2b-224 & BLAKE2b-256 vectors at 128/129/256/257 boundaries
    const ref224: Record<number, string> = {
      128: "f12264e40f66b2cc1de2de77e44fa4f86b954ebe021e83757fe085c1",
      129: "facaad3049beca6ffa8524c9d569f09a321a7ff2576f6e4bd55f50c8",
      256: "c482c2260c289719f82623de6c33d87258a9bf66119ef69fe0e118a6",
      257: "9068e34c0f83d546fc081061394f71549d31af25ec7448edeb343b03",
    };
    const ref256: Record<number, string> = {
      128: "413844fe51ff601def9c5fdf698d94659f2d9561f6f30897752037040bfff4d4",
      129: "9c37290c60554a1eb3aa08c6dbd058747a31b61e6f3a36607d33797eeb5522a3",
      256: "7b6180945f523adbf740d3122680d5d162b6b2f94a065543d7215166beb2992a",
      257: "de8fb23fb762eb90a92326926c4b2df2771baf062c809e090f1f00be84ea2da6",
    };
    for (const len of [128, 129, 256, 257]) {
      const msg = new Uint8Array(len);
      for (let i = 0; i < len; i++) msg[i] = (i * 37 + 13) & 0xff;
      assert.equal(blake2b224Hex(msg), ref224[len], `BLAKE2b-224 mismatch at length=${len}`);
      assert.equal(blake2b256Hex(msg), ref256[len], `BLAKE2b-256 mismatch at length=${len}`);
    }
  });

  it("handles subarrays with non-zero byteOffset and does not mutate input buffers", () => {
    const backing = new Uint8Array(320);
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 19 + 5) & 0xff;

    const sub = backing.subarray(23, 23 + 150); // non-zero byteOffset, crosses 128-byte boundary
    assert.equal(sub.byteOffset, 23);
    const copy = sub.slice();
    const snapshot = backing.slice();

    assert.equal(blake2b224Hex(sub), blake2b224Hex(copy));
    assert.equal(blake2b256Hex(sub), blake2b256Hex(copy));
    assert.equal(bytesToHex(blake2b(sub, 64)), bytesToHex(blake2b(copy, 64)));

    // Input buffer strictly unmutated
    assert.deepEqual(backing, snapshot);
  });

  it("rejects invalid output byte lengths", () => {
    const data = utf8ToBytes("test");
    for (const badLen of [0, -1, 65, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => blake2b(data, badLen), /Invalid Blake2b output length/);
    }
  });
});
