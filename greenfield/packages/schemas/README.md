# `@cvs/schemas`

Browser/edge-safe `CVS-WIRE-3` PlutusData datum/redeemer codecs (Tags `0..7`, `wire.cddl` §5.1–§5.10), CIP-68 metadata codecs, and CIP-57 blueprint loader with pure-TS UPLC parameterization.

## Runtime Profile

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only).
- **Guarantees:** Zero Node built-ins, zero WASM, `"sideEffects": false`.

## Install

```bash
npm install @cvs/schemas @cvs/core
```

## Key Exports

- **Datum & Redeemer Codecs:** Exact encode/decode helpers for `ConfigDatum`, `StateDatum` (DirectCustody & ManagedVault + `EpochState`), `RequestDatum`, `ClaimDatum`, `RegistryDatum`, `ValuationEnvelope` v2, and all withdraw-zero / spend / mint redeemers (`SyncLogicRedeemer`, `BatchLogicRedeemer`, `EpochLogicRedeemer`, `ManagedLogicRedeemer`, `AdminLogicRedeemer`, `LifecycleLogicRedeemer`, `VaultMintRedeemer`).
- **CIP-68 Metadata:** Reference `(100)` / fungible `(333)` token name helpers and CIP-68 datum codecs.
- **CIP-57 Blueprint & Pure-TS Parameterization:** `loadCvsBlueprint`, `moduleSetFromBlueprint(index, { enableEpoch })`, `applyVaultMint`, `applyCip113Issuance`, `applyFactoryMint`, `applyPullOracleValuation` — deterministically apply Plutus V3 script parameters and derive Blake2b-224 script hashes without WASM.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
