# `@cvs/core`

Browser/edge-safe foundational kernel for the **Cardano Vault Standard (`CVS-WIRE-3`)**: 128-bit exact vault & Tier-2 pro-rata epoch math, iterative bounded `PlutusData` CBOR engine, audited Blake2b & Bech32 codecs, and opaque-body / opaque-evidence projectors.

## Runtime Profile

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only).
- **Guarantees:** Zero Node built-ins (`node:*`, `fs`, `Buffer`, `process`), zero WASM, `"sideEffects": false`.
- **Dependencies:** `@noble/hashes` (RFC 7693 Blake2b-224/256) and `@scure/base` (BIP-173 / CIP-5 / CIP-19 Bech32).

## Install

```bash
npm install @cvs/core
```

## Key Exports

- **Vault Accounting & Math (`math.ts`):** Exact `bigint` virtual-offset ERC-4626 conversions (`quoteDeposit`, `quoteMint`, `quoteWithdraw`, `quoteRedeem`), management/performance fee crystallization, signed equity / insolvency math, and Tier-2 pro-rata epoch scaling (`calcPartialFillSplit`, `validateLockEpochReadyBounds`).
- **Iterative Bounded CBOR (`cbor.ts`):** Non-recursive `PlutusData` encoder/decoder (`encodePlutusData`, `decodePlutusData`, `encodePlutusDataHex`, `decodePlutusDataHex`, `pdConstr`, `pdInt`, `pdBytes`, `pdList`, `pdMap`) with depth & node ceilings.
- **Crypto & Encoding (`blake2b.ts`, `bech32.ts`):** `blake2b`, `blake2b224`, `blake2b224Hex`, `blake2b256`, `blake2b256Hex`, `bech32Encode`, `bech32Decode` (supports Cardano CIP-19 addresses `> 90` chars up to a bounded `1023`-char ceiling).
- **Opaque Projectors (`projections.ts`):** `projectRequestRecovery` (opaque-body `RequestDatum` recovery projection matching `CVS-ASYNC.md`) and `projectValuationClaims` (opaque-evidence `ValuationEnvelope` v2 claim projection).
- **Domain Types & Constants (`types.ts`, `constants.ts`):** `CVS_MAGIC_HEX`, `CVS_WIRE_VERSION`, `StateDatum`, `ConfigDatum`, `EpochState`, `ValuationEnvelope`, `RoleAuth`, and 128-bit bounds validators (`validUQty`, `validSQty`, `validPosixMs`).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
