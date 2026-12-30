# `@cvs/indexer`

Production DB-backed Cardano Vault Indexer, OpenAPI 3.1 HTTP server, Ogmios v6 ChainSync supervisor, and `cvs-indexer` CLI for **CVS-WIRE-3**.

## Runtime Profile

- **Environment:** Node.js `>= 24.0.0` (ESM-only; inherits `@lucid-evolution/uplc` WASM transitively via `@cvs/schemas` / `@cvs/tx`).
- **Storage Backends:** Unified async `IndexerStore` supporting both **SQLite** (built-in `node:sqlite`, dev/local) and **PostgreSQL** (`drizzle-orm` + `postgres.js`, `16` normalized tables, `NUMERIC(39,0)`/`BIGINT`, `REPEATABLE READ READ ONLY` snapshot reads, advisory-locked writes, bounded `k=2160` rollback undo log).

## Install

```bash
npm install @cvs/indexer
```

## Key Features

- **Chain Ingestion (`ingestor.ts`, `ogmios.ts`, `ogmios-supervisor.ts`):** Tracks vault `STATE`/`CONFIG`, async `REQUEST`/`CLAIM` UTxOs, CIP-68 & CIP-113 share holders/escrows, managed `PositionSlot`s, Tier-2 epochs, and rollback-safe external-UTxO NAV dependency invalidation (`nav_snapshot_deps` / `spent_nav_dep_utxos`). Reconnects automatically with exponential backoff and cursor checkpointing.
- **OpenAPI 3.1 HTTP Server (`server.ts`, `http/`):** Powered by `hono` + `@hono/node-server` + `zod`, serving all 11 normative `cvs-api-v1.yaml` endpoints including fail-closed Bearer/HMAC-SHA256 authenticated `POST /v1/internal/nav-snapshots`. When configured with single-secret `INTERNAL_NAV_HMAC_SECRET` (no `INTERNAL_NAV_HMAC_KEYS_JSON` map), requests must omit `X-CVS-Key-Id` (unknown key IDs fail closed with `401`).
- **Operations (`cli.ts`, `ops/`):** Structured `pino` logging with secret redaction, Prometheus `prom-client` `/metrics`, `/v1/health/live`, `/v1/health/ready` (plus optional dedicated `METRICS_PORT` server serving `/metrics` and `/health/live`), and bounded `SIGINT`/`SIGTERM` shutdown.

## CLI Usage

```bash
cvs-indexer --help
# Example: PostgreSQL + Ogmios v6 (all runtime settings are passed via env vars or --env-file)
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/cvs \
OGMIOS_URL=ws://127.0.0.1:1337 \
CVS_NETWORK=preview \
PORT=8080 \
cvs-indexer
```

## License

Apache-2.0 — see [LICENSE](./LICENSE).
