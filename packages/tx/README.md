# `@cvs/tx`

Transaction builder suite, Conway CBOR canonical encoder/decoder, Blaze adapter bridge, CIP-113 companion custody/escrow router, ergonomic presets, `@noble/curves/ed25519` signing/verification, and 13-check pre-signing wallet-effects verifier for **CVS-WIRE-3**.

## Runtime Profile & Bundler Notes

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only, zero server-only Node APIs, `"sideEffects": false`).
- **Bundler / Edge Setup (`@laceio/cardano` + `@lucid-evolution/uplc`):** Conway/Dijkstra CBOR serialization is backed by `@laceio/cardano/core` (paired with `cbor-guard.ts` for iterative DoS/canonicality checks), UPLC parameterization comes via `@cvs/schemas` (`@lucid-evolution/uplc`), and Ed25519 signing/verification uses pure-JS `@noble/curves/ed25519`. Configure standard WASM + polyfill bundling:
  - **Next.js:** enable `config.experiments = { ...config.experiments, asyncWebAssembly: true, layers: true }` and client `resolve.fallback` for `{ fs: false, net: false, tls: false }`.
  - **Vite:** enable `vite-plugin-wasm`, `vite-plugin-top-level-await`, and `vite-plugin-node-polyfills`.
  - **Cloudflare Workers:** set `compatibility_flags = ["nodejs_compat"]` in `wrangler.toml`.
- **`@laceio/cardano` Version Pin:** `@cvs/tx` intentionally pins `"@laceio/cardano": "0.2.0-canary.6"` because npm `latest` is still `0.1.1` and `0.2.0` stable (which adds Conway/Dijkstra CBOR support used by `@laceio/cardano/core`) has not yet been published. Once `@laceio/cardano@0.2.0` stable is released, this pin will be promoted to the stable semver range.

## Install

```bash
npm install @cvs/tx @cvs/schemas @cvs/core
```

## Key Exports

- **Transaction Builders (`builders.ts`, `builders/managed.ts`, `builders/valuation.ts`, `builders/epoch.ts`, `builders/epoch-batch.ts`):**
  - Genesis & Factory: `buildPublishReferenceScriptTx`, `buildRegisterWithdrawScriptsTx`, `buildInitRegistryTx`, `buildInitializeVaultTx`, `buildUpdateRegistryTx`
  - Core Vault Flows: `buildSyncTx`, `buildSubmitRequestTx`, `buildSettleBatchTx`, `buildDeliverClaimsTx`, `buildRecoverRequestTx`, `buildRecoverRequestEscrowTx`
  - Managed & Valuation v1: `buildAllocateTx`, `buildUnwindTx`, `buildHarvestTx`, `buildRebalanceTx`, `buildCheckpointNavTx`, `assembleSignedValuationEnvelope`, `verifySignedValuationEnvelope`, `signEd25519Raw`, `encodeMode2NavPreimage`, `encodeMode3NavPreimage`
  - Tier-2 Pro-Rata Epochs: `buildSealEpochTx`, `buildBeginRealizingTx`, `buildLockEpochReadyTx`, `buildCompleteEpochTx`, `buildAbortEpochTx`, `buildEpochSettleBatchTx`
  - Admin & Lifecycle: `buildCollectFeesTx`, `buildSetPauseTx`, `buildSetHealthTx`, `buildProposeUpdateTx`, `buildExecuteUpdateTx`, `buildFinalizeCloseTx`
- **Provider-Agnostic Adapter & Blaze Bridge (`adapter.ts`, `blaze.ts`):** `TxAdapter` interface, `BlazeTxAdapter`, `createBlazeCoreBridge`, `InMemoryMockTxAdapter`, `CARDANO_SLOT_CONFIGS`.
- **13-Check Pre-Signing Verifier (`verifier.ts`, `conway-cbor.ts`):** `verifyWalletEffects` (validates Conway CBOR body, outputs, reference scripts, withdraw-zero hooks, CIP-113 companion routing, managed/epoch invariants, and net wallet balance delta) + `verifySignedWitnessBinding` (`@noble/curves/ed25519` signature verification).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
