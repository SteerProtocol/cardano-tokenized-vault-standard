# `@cvs/tx`

Browser/edge-safe transaction builder suite, Conway CBOR canonical encoder/decoder, Blaze adapter bridge, CIP-113 companion custody/escrow router, ergonomic presets, and 13-check pre-signing wallet-effects verifier for **CVS-WIRE-3**.

## Runtime Profile

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only).
- **Guarantees:** Zero Node built-ins, zero WASM, `"sideEffects": false`.

## Install

```bash
npm install @cvs/tx @cvs/schemas @cvs/core
```

## Key Exports

- **Transaction Builders (`builders.ts`, `builders/managed.ts`, `builders/valuation.ts`, `builders/epoch.ts`, `builders/epoch-batch.ts`):**
  - Genesis & Factory: `buildPublishReferenceScriptTx`, `buildRegisterWithdrawScriptsTx`, `buildInitRegistryTx`, `buildInitializeVaultTx`, `buildUpdateRegistryTx`
  - Core Vault Flows: `buildSyncTx`, `buildSubmitRequestTx`, `buildSettleBatchTx`, `buildDeliverClaimsTx`, `buildRecoverRequestTx`, `buildRecoverRequestEscrowTx`
  - Managed & Valuation v2: `buildAllocateTx`, `buildUnwindTx`, `buildHarvestTx`, `buildRebalanceTx`, `buildCheckpointNavTx`, `assembleSignedValuationEnvelope`, `verifySignedValuationEnvelope`, `signEd25519Raw`, `encodeMode2NavPreimage`, `encodeMode3NavPreimage`
  - Tier-2 Pro-Rata Epochs: `buildSealEpochTx`, `buildBeginRealizingTx`, `buildLockEpochReadyTx`, `buildCompleteEpochTx`, `buildAbortEpochTx`, `buildEpochSettleBatchTx`
  - Admin & Lifecycle: `buildCollectFeesTx`, `buildSetPauseTx`, `buildSetHealthTx`, `buildProposeUpdateTx`, `buildExecuteUpdateTx`, `buildFinalizeCloseTx`
- **Provider-Agnostic Adapter & Blaze Bridge (`adapter.ts`, `blaze.ts`):** `TxAdapter` interface, `BlazeTxAdapter`, `createBlazeCoreBridge`, `InMemoryMockTxAdapter`, `CARDANO_SLOT_CONFIGS`.
- **13-Check Pre-Signing Verifier (`verifier.ts`, `conway-cbor.ts`):** `verifyWalletEffects` (validates Conway CBOR body, outputs, reference scripts, withdraw-zero hooks, CIP-113 companion routing, managed/epoch invariants, and net wallet balance delta) + `verifySignedWitnessBinding` (WebCrypto Ed25519 signature verification).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
