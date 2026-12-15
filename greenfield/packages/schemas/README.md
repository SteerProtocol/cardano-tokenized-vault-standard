# `@cvs/schemas`

`CVS-WIRE-3` PlutusData datum/redeemer codecs (Tags `0..7`, `wire.cddl` §5.1–§5.10), CIP-68 metadata codecs, and CIP-57 blueprint loader with UPLC parameterization.

## Runtime Profile & Bundler Notes

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only, zero server-only Node APIs, `"sideEffects": false`).
- **Bundler / Edge Setup:** Works out of the box in modern bundlers today; if paired with WASM/polyfill-backed Cardano libraries (e.g. `@lucid-evolution/uplc`, `@laceio/cardano`, CML), enable standard WASM + Node polyfill config (**Next.js:** `experiments.asyncWebAssembly = true`; **Vite:** `vite-plugin-wasm` + `vite-plugin-top-level-await` + `vite-plugin-node-polyfills`; **Cloudflare Workers:** `compatibility_flags = ["nodejs_compat"]`).

## Install

```bash
npm install @cvs/schemas @cvs/core
```

## Key Exports

- **Datum & Redeemer Codecs:** Exact encode/decode helpers for `ConfigDatum`, `StateDatum` (DirectCustody & ManagedVault + `EpochState`), `RequestDatum`, `ClaimDatum`, `RegistryDatum`, `ValuationEnvelope` v2, and all withdraw-zero / spend / mint redeemers (`SyncLogicRedeemer`, `BatchLogicRedeemer`, `EpochLogicRedeemer`, `ManagedLogicRedeemer`, `AdminLogicRedeemer`, `LifecycleLogicRedeemer`, `VaultMintRedeemer`).
- **CIP-68 Metadata:** Reference `(100)` / fungible `(333)` token name helpers and CIP-68 datum codecs.
- **CIP-57 Blueprint & Parameterization:** `loadCvsBlueprint`, `moduleSetFromBlueprint(index, { enableEpoch })`, `applyVaultMint`, `applyCip113Issuance`, `applyFactoryMint`, `applyPullOracleValuation`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
