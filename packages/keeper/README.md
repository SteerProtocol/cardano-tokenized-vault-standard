# `@cvs/keeper`

Autonomous keeper workers, fault-isolated `KeeperRunner`, and production `cvs-keeper` daemon CLI for **CVS-WIRE-3** vaults.

## Runtime Profile

- **Environment:** Node.js `>= 24.0.0` (ESM-only; uses `@cvs/schemas` / `@cvs/tx` and `@blaze-cardano/sdk` for live transaction building and UPLC parameterization).
- **Architecture:** Connects to `@cvs/indexer` via `@cvs/client` (zero direct DB access) and submits transactions through `@cvs/tx`'s `TxAdapter` (live `@blaze-cardano/sdk` + `@cardano-ogmios/client` in daemon mode), enforcing pre-signing Conway CBOR verification on every action.

## Install

```bash
npm install @cvs/keeper
```

## Included Workers

- **`SettleBatchWorker`:** Settles Tier-1 full-fill async batches and Tier-2 `EpochReady` pro-rata batches.
- **`ClaimDeliveryWorker`:** $O(N)$ `FundedClaim` and `DirectDelivery` payout automation.
- **`ExpiryRecoveryWorker`:** Permissionless post-deadline request & CIP-113 escrow recovery.
- **`PullOracleNavPublisher`:** Signs Mode 2/3 `ValuationEnvelope` (Valuation v1) payloads (via `@noble/curves/ed25519` for raw 32-byte keys or WebCrypto `SubtleCrypto` for `CryptoKey`/PKCS#8 keys) and publishes via `CvsClient.publishNavSnapshot`, refreshing on external-UTxO invalidations.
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

### Operational Sizing Notes
- **`validityWindowMs` vs. short `maxRequestTtlMs`:** `EpochKeeperWorker` and `SettleBatchWorker` filter out requests whose `deadlinePosixMs <= snapped.validToMs`. On vaults with short `maxRequestTtlMs` (e.g. `180_000n` = 3 min), set `validityWindowMs` to `60_000n–90_000n` so requests retain ample confirmation margin while still avoiding mempool TTL expiry during slower testnet block intervals.
- **HMAC `keyId`:** Omit `navPublisher.auth.keyId` when the target `cvs-indexer` uses single-secret `INTERNAL_NAV_HMAC_SECRET`; set `keyId` only when the indexer has that key ID configured in `INTERNAL_NAV_HMAC_KEYS_JSON`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
