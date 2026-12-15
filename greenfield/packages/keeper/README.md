# `@cvs/keeper`

Autonomous keeper workers, fault-isolated `KeeperRunner`, and production `cvs-keeper` daemon CLI for **CVS-WIRE-3** vaults.

## Runtime Profile

- **Environment:** Node.js `>= 24.0.0` (ESM-only, zero WASM).
- **Architecture:** Connects to `@cvs/indexer` via `@cvs/client` (zero direct DB access) and submits transactions through `@cvs/tx`'s `TxAdapter` (live `@blaze-cardano/sdk` + `@cardano-ogmios/client` in daemon mode), enforcing pre-signing Conway CBOR verification on every action.

## Install

```bash
npm install @cvs/keeper
```

## Included Workers

- **`SettleBatchWorker`:** Settles Tier-1 full-fill async batches and Tier-2 `EpochReady` pro-rata batches.
- **`ClaimDeliveryWorker`:** $O(N)$ `FundedClaim` and `DirectDelivery` payout automation.
- **`ExpiryRecoveryWorker`:** Permissionless post-deadline request & CIP-113 escrow recovery.
- **`PullOracleNavPublisher`:** Signs Mode 2/3 `ValuationEnvelope` v2 payloads (WebCrypto Ed25519) and publishes via `CvsClient.publishNavSnapshot`, refreshing on external-UTxO invalidations.
- **`FeeCollectorWorker`:** Sweeps accrued fees and executes permissionless circuit-breaker / insolvency downgrades when virtual NAV breaches bounds.
- **`EpochKeeperWorker`:** Drives Tier-2 epoch transitions (`Open -> Sealed -> Realizing -> Ready -> Open`, plus permissionless `AbortEpoch` anti-deadlock).
- **`KeeperRunner`:** Fault-isolated tick scheduler with race-free `stopAndDrain()`.

## CLI Usage

```bash
cvs-keeper --help
# Example: run keeper daemon against live indexer + Kupmios (Ogmios + Kupo)
# (Configure runtime settings via env vars or --env-file; also supply KEEPER_SEED_PHRASE or KEEPER_PRIVATE_KEY_HEX)
INDEXER_URL=http://127.0.0.1:8080 \
OGMIOS_URL=ws://127.0.0.1:1337 \
KUPO_URL=http://127.0.0.1:1442 \
CVS_NETWORK=preview \
METRICS_PORT=9091 \
cvs-keeper
```

Exposes `/health/live`, `/health/ready`, and Prometheus `/metrics` (`prom-client`) with redacted `pino` structured logs.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
