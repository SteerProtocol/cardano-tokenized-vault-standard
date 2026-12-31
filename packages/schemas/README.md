# `@cvs/schemas`

`CVS-WIRE-3` PlutusData datum/redeemer codecs (Tags `0..7`, `wire.cddl` §5.1–§5.10), CIP-68 metadata codecs, and CIP-57 blueprint loader with UPLC parameterization.

## Runtime Profile & Bundler Notes

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only, zero server-only Node APIs, `"sideEffects": false`).
- **Bundler / Edge Setup (`@lucid-evolution/uplc` WASM):** UPLC parameterization (`applyUplcParams` / `applyVaultMint` / `applyFactoryMint` / `applyCip113Issuance` / `applyPullOracleValuation`) is backed by `@lucid-evolution/uplc` (Aiken Rust/WASM, synchronous API with automatic Node `-O3` and Browser/Edge `-Oz` conditional exports). Enable standard WebAssembly support in browser/edge bundlers:
  - **Next.js:** `config.experiments = { ...config.experiments, asyncWebAssembly: true, layers: true }`
  - **Vite:** `vite-plugin-wasm` + `vite-plugin-top-level-await`
  - **Cloudflare Workers:** native `.wasm` ESM imports work out of the box (add `compatibility_flags = ["nodejs_compat"]` if pairing with `@cvs/tx`).

## Install

```bash
npm install @cvs/schemas @cvs/core
```

## Key Exports

- **Datum & Redeemer Codecs:** Exact encode/decode helpers for `ConfigDatum`, `StateDatum` (DirectCustody & ManagedVault + `EpochState`), `RequestDatum`, `ClaimDatum`, `RegistryDatum`, `ValuationEnvelope` (Valuation v1), and all withdraw-zero / spend / mint redeemers (`SyncLogicRedeemer`, `BatchLogicRedeemer`, `EpochLogicRedeemer`, `ManagedLogicRedeemer`, `AdminLogicRedeemer`, `LifecycleLogicRedeemer`, `VaultMintRedeemer`).
- **CIP-68 Metadata:** Reference `(100)` / fungible `(333)` token name helpers and CIP-68 datum codecs.
- **CIP-57 Blueprint & Parameterization:** `loadCvsBlueprint`, `moduleSetFromBlueprint(index, { enableSync?, enableAsync?, enableManaged?, enableEpoch?, batchLogic?, managedLogic?, epochLogic? })`, `applyVaultMint`, `applyCip113Issuance`, `applyFactoryMint`, `applyPullOracleValuation`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
