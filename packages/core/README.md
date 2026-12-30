# `@cvs/core`

Foundational SDK kernel for the **Cardano Vault Standard (`CVS-WIRE-3`)**: 128-bit exact vault & Tier-2 pro-rata epoch math, bounded `PlutusData` CBOR engine, audited Blake2b / SHA-256 / HMAC-SHA256 / hex & Bech32 codecs, and opaque-body / opaque-evidence projectors.

## Runtime Profile & Bundler Notes

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only, zero server-only Node APIs, `"sideEffects": false`).
- **Dependencies:** `@noble/hashes` (RFC 7693 Blake2b-224/256, SHA-256, HMAC-SHA256, hex) and `@scure/base` (BIP-173 / CIP-5 / CIP-19 Bech32).
- **Bundler / Edge Setup:** Works out of the box in modern bundlers today; if paired with WASM/polyfill-backed Cardano libraries (e.g. `@blaze-cardano/sdk`, `@laceio/cardano`, `@lucid-evolution/uplc`, CML), enable standard WASM + Node polyfill config (**Next.js:** `experiments.asyncWebAssembly = true`; **Vite:** `vite-plugin-wasm` + `vite-plugin-top-level-await` + `vite-plugin-node-polyfills`; **Cloudflare Workers:** `compatibility_flags = ["nodejs_compat"]`).

## Install

```bash
npm install @cvs/core
```

## Key Exports

- **Vault Accounting & Math (`math.ts`):** Exact `bigint` virtual-offset ERC-4626 conversions (`quoteDeposit`, `quoteMint`, `quoteWithdraw`, `quoteRedeem`), management/performance fee crystallization, signed equity / insolvency math, and Tier-2 pro-rata epoch scaling (`calcPartialFillSplit`, `validateLockEpochReadyBounds`).
- **Bounded CBOR (`cbor.ts`):** Non-recursive `PlutusData` encoder/decoder (`encodePlutusData`, `decodePlutusData`, `encodePlutusDataHex`, `decodePlutusDataHex`, `pdConstr`, `pdInt`, `pdBytes`, `pdList`, `pdMap`) and hex utilities (`bytesToHex`, `hexToBytes` backed by `@noble/hashes/utils.js`).
- **Crypto & Encoding (`blake2b.ts`, `hash.ts`, `bech32.ts`):** `blake2b`, `blake2b224`, `blake2b224Hex`, `blake2b256`, `blake2b256Hex`, `sha256`, `sha256Hex`, `hmacSha256`, `hmacSha256Hex`, `bech32Encode`, `bech32Decode` (supports Cardano CIP-19 addresses `> 90` chars up to a bounded `1023`-char ceiling).
- **Opaque Projectors (`projections.ts`):** `projectRequestRecovery` (opaque-body `RequestDatum` recovery projection matching `CVS-ASYNC.md`) and `projectValuationClaims` (opaque-evidence `ValuationEnvelope` claim projection for Valuation v1).
- **Domain Types & Constants (`types.ts`, `constants.ts`):** `CVS_MAGIC_HEX`, `CVS_WIRE_VERSION`, `StateDatum`, `ConfigDatum`, `EpochState`, `ValuationEnvelope`, `RoleAuth`, and 128-bit bounds validators (`validUQty`, `validSQty`, `validPosixMs`).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
