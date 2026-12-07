# Cardano Vault Standard (CVS-3) — Implementation Roadmap

This document tracks completed milestones, the 3 upcoming release trains, all 18 work items (3 done, 15 pending), and cross-workstream dependencies for `greenfield/`.

---

## Completed Baseline

| Milestone | Commits | Summary |
|---|---|---|
| **Milestone 1 — Spec & Core Contracts** | `47dd321` | 5-part CVS-3 specification suite, canonical wire CDDL / JSON Schema / math vectors, and 13 Plutus V3 validators (12 validator modules, `461` Aiken checks in `47dd321`, expanded to `467` with `parity_test.ak` in Milestone 2) covering Direct Custody, Sync (ERC-4626), Tier-1 Full-Fill Async (ERC-7540), Claims, Recovery, Factory/Registry, CIP-68, CIP-113, Admin, and Lifecycle. |
| **Milestone 2 — TypeScript SDK** | `aea5400`, `1eb52e3` | Dual-typed ESM TypeScript SDK (`@cvs/core`, `@cvs/schemas`, `@cvs/client`, `@cvs/tx`) with zero Node built-ins / zero WASM, Conway CBOR encoding, WebCrypto Ed25519 verification, Blaze bridge, CIP-113 companion routing, and 13-check pre-signing verifier. |
| **Milestone 3 — Indexer, Keeper & OpenAPI v1** | `cf2daff` | DB-backed `@cvs/indexer` (SQLite + `k=2160` rollback undo log + Ogmios v6 + OpenAPI v1 HTTP router), `@cvs/keeper` (Tier-1 batch settler, $O(N)$ claim delivery, expiry/CIP-113 escrow recovery, fault-isolated runner), and normative [cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) (`128/128` TS tests). |

> [!IMPORTANT]
> **`V1` Silent-Trace Size Finding (`aiken build --trace-level silent`):**
> All 13 compiled validators in [plutus.json](./contracts/plutus.json) fit strictly below Cardano's `16,384 B` max transaction size (and below CI's `16,000 B` gate). However, [batch_logic.ak](./contracts/validators/batch_logic.ak) already compiles to **`15,416 B`** (leaving ~`688 B` of reference-script publication tx headroom). Consequently, **`C3`** (Tier-2 pro-rata draining) should live in `epoch_logic.ak` or optimize shared helpers in `batch_logic.ak` before adding new logic. See [contracts/BUDGETS.md](./contracts/BUDGETS.md) for the full byte-size and ExUnits report.

---

## Release Trains

1. **Train 1 — CVS-3 Core v1 Proof & Ship:** `V1`, `V2`, `Q1`, `V3`, `V4`
   - Proves the entire Milestone 1–3 stack with silent-trace sizes & ExUnits budgets, real Plutus V3 UPLC evaluation (`aiken tx simulate`), standalone GitHub Actions CI + spec-drift/fuzz gates, testnet deployment CLI, and live Preview/Preprod E2E with Cardano Foundation's CIP-113 scripts.
2. **Train 2 — Managed Vaults & First Adapter:** `C1`, `C2`, `K1`, `O2`, `K3`, `A1`
   - Adds `managed_logic.ak`, reference Valuation v2 providers (`pull_oracle_valuation.ak`, `cvs_vault_pricer.ak`), `@cvs/tx` managed/valuation builders, authenticated HTTP NAV ingestion, autonomous oracle/fee keepers, and the Liqwid V2 `qToken` reference adapter on Preview.
3. **Train 3 — Tier-2 Pro-Rata Epochs, Postgres & Release:** `C3`, `K2`, `K4`, `O1`, `O3`, `A2`, `Q2`
   - Completes `epoch_logic.ak` + Tier-2 pro-rata draining, `@cvs/tx` epoch builders, `EpochKeeperWorker`, `@cvs/indexer` PostgreSQL backend, production daemon CLIs & `/metrics`, SundaeSwap V4 `PositionSlot` adapter, npm publish readiness, and legacy repo cleanup.

---

## Master Work-Item Registry (18 Items)

| ID | Train | Status | Work Item & Deliverables | Hard Blockers | Soft Blockers | Target / Spec Files |
|---|---|---|---|---|---|---|
| **`V1`** | Train 1 | `Done` | **Silent-Trace Script-Size & ExUnits Audit:** `aiken build --trace-level silent` size verification (all 13 validators `< 16,384 B`; `batch_logic` at `15,416 B` / `661–688 B` ref-script tx headroom) and real worst-case ExUnits benchmarks (`<= 14M` mem / `<= 10B` steps; safe CIP-68 batch cap `12`, recommended `8–10`; CIP-113 `3–4`). | — | — | [plutus.json](./contracts/plutus.json), [batch_logic.ak](./contracts/validators/batch_logic.ak), [BUDGETS.md](./contracts/BUDGETS.md) |
| **`V2`** | Train 1 | `Done` | **`@cvs/testing` Real Plutus V3 UPLC Evaluator:** Bridge `@cvs/tx` Conway CBOR directly into `aiken tx simulate` executing compiled `plutus.json` validators on positive, negative-tamper, and closed-loop keeper E2E flows. | `V1` | — | [packages/testing/](./packages/testing/), [builders.ts](./packages/tx/src/builders.ts), [plutus.json](./contracts/plutus.json) |
| **`Q1`** | Train 1 | `Done` | **Standalone CI, Spec-Drift Checks & TS Fuzzing:** GitHub Actions workflow (`greenfield.yml`), `wire.cddl`/`schema.json`/OpenAPI v1 drift + live response validation, zero-Node/WASM purity gates, and deterministic TS property fuzzers. | — | `V2` | [greenfield.yml](../.github/workflows/greenfield.yml), [wire.cddl](./specs/vectors/wire.cddl), [schema.json](./specs/vectors/schema.json), [cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) |
| **`V3`** | Train 1 | `Pending` | **Testnet Deployment CLI & Ref-Script Publisher:** Publish global guards + logic reference scripts, register withdraw-zero stake credentials, bootstrap Factory/Registry, and emit deterministic network deployment manifests (`preview` / `preprod` / `mainnet`). | `V1` | — | [CVS-CORE.md](./specs/CVS-CORE.md), [CVS-ECOSYSTEM.md](./specs/CVS-ECOSYSTEM.md) |
| **`V4`** | Train 1 | `Pending` | **Live Preview/Preprod E2E Suite:** End-to-end testnet verification with real `BlazeTxAdapter`, live `OgmiosChainSyncAdapter`, and Cardano Foundation's deployed CIP-113 `programmable_logic_base` / `global` / `registry`. | `V2`, `V3` | `O3` | [blaze.ts](./packages/tx/src/blaze.ts), [ogmios.ts](./packages/indexer/src/ogmios.ts) |
| **`C1`** | Train 2 | `Pending` | **`managed_logic.ak`:** Withdraw-zero curator actions (`Allocate`, `Unwind`, `Harvest`, `Rebalance`, `CheckpointNAV`), `strategy_nonce` increment, `PositionSlot` custody, and per-share virtual NAV circuit breaker (`< 14 KB`). | `V1` | `C2`, `V2` | [CVS-MANAGED.md](./specs/CVS-MANAGED.md) |
| **`C2`** | Train 2 | `Pending` | **Reference Valuation v2 Providers:** Deployable `pull_oracle_valuation.ak` (Mode 2/3 Ed25519 Blake2b-256 preimage + `Config` beacon auth) and `cvs_vault_pricer.ak` (Mode 1 Vault-of-Vaults pricer + health/circuit-breaker propagation). | `V1` | — | [CVS-MANAGED.md](./specs/CVS-MANAGED.md), [valuation.ak](./contracts/lib/cvs/valuation.ak) |
| **`K1`** | Train 2 | `Pending` | **`@cvs/tx` Managed & Valuation Builders:** `buildAllocateTx`..`buildCheckpointNavTx`, Mode 2/3 domain-separated `ValuationEnvelope` signing/assembly helpers, and pre-signing verifier rules (zero Node globals / zero WASM). | `C1`, `C2` | `V2` | [builders.ts](./packages/tx/src/builders.ts), [verifier.ts](./packages/tx/src/verifier.ts) |
| **`O2`** | Train 2 | `Pending` | **Authenticated HTTP NAV Ingestion & Dependency Invalidation:** Authenticated `POST /v1/internal/nav-snapshots` ingestion endpoint and external-UTxO-move invalidation hooks for cached Mode 2 NAV. | — | `O1` | [server.ts](./packages/indexer/src/server.ts), [ingestor.ts](./packages/indexer/src/ingestor.ts) |
| **`K3`** | Train 2 | `Pending` | **`@cvs/keeper` `PullOracleNavPublisher` & `FeeCollectorWorker`:** Off-chain external NAV computation, Mode 2/3 Ed25519 signing, HTTP publication to `@cvs/indexer`, and automated `CollectFees` / `CheckpointNAV` worker. | `K1`, `O2` | — | [packages/keeper/src/index.ts](./packages/keeper/src/index.ts) |
| **`A1`** | Train 2 | `Pending` | **Liqwid V2 `qToken` Reference Adapter:** Isolated Tier-1 receipt adapter (`greenfield/adapters/liqwid/`) + deterministic Mode 1 Valuation v2 provider + off-chain TS reader/builder proven end-to-end on Preview. | `C1`, `C2`, `K1`, `V4` | `O2` | [CVS-MANAGED.md](./specs/CVS-MANAGED.md) |
| **`C3`** | Train 3 | `Pending` | **`epoch_logic.ak` + Tier-2 Pro-Rata Draining:** `SealEpoch`, `BeginRealizing`, `LockEpochReady`, `CompleteEpoch`, `AbortEpoch`, plus Tier-2 `EpochReady` pro-rata draining & remainder UTxOs (placed in `epoch_logic.ak` or after helper optimization due to `batch_logic.ak`'s `15,416 B` footprint). | `V1`, `C1` | `C2`, `V2` | [CVS-ASYNC.md](./specs/CVS-ASYNC.md), [batch_logic.ak](./contracts/validators/batch_logic.ak) |
| **`K2`** | Train 3 | `Pending` | **`@cvs/tx` Tier-2 Epoch Builders:** `buildSealEpochTx`, `buildBeginRealizingTx`, `buildLockEpochReadyTx`, `buildCompleteEpochTx`, `buildAbortEpochTx`, and pro-rata partial-fill / remainder UTxO extensions to `buildSettleBatchTx`. | `C3` | `V2` | [builders.ts](./packages/tx/src/builders.ts), [CVS-ASYNC.md](./specs/CVS-ASYNC.md) |
| **`K4`** | Train 3 | `Pending` | **`@cvs/keeper` `EpochKeeperWorker`:** Autonomous state machine driving `Open -> Sealed -> Realizing -> Ready -> Open` (plus `AbortEpoch` anti-deadlock) and Tier-2 pro-rata batch settlement inside `KeeperRunner`. | `K2` | `K3` | [runner.ts](./packages/keeper/src/runner.ts) |
| **`O1`** | Train 3 | `Pending` | **`@cvs/indexer` PostgreSQL Production Backend:** Storage port (`DbPort`) supporting SQLite dev and PostgreSQL prod (connection pool, migrations, `NUMERIC(39,0)`/`TEXT`, `k=2160` undo log, repeatable-read snapshots). | — | — | [CVS-ECOSYSTEM.md](./specs/CVS-ECOSYSTEM.md), [db.ts](./packages/indexer/src/db.ts) |
| **`O3`** | Train 3 | `Pending` | **Production Daemon CLIs & Ops Hardening:** Runnable `cvs-indexer` and `cvs-keeper` CLIs, env/config validation, Ogmios exponential-backoff reconnect, structured JSON logs, Prometheus `/metrics`, and graceful `SIGINT`/`SIGTERM`. | `O1`, `O2` | — | [ogmios.ts](./packages/indexer/src/ogmios.ts), [server.ts](./packages/indexer/src/server.ts) |
| **`A2`** | Train 3 | `Pending` | **SundaeSwap V4 Reference Adapter:** Isolated Tier-2 `PositionSlot` order-lineage guard (`greenfield/adapters/sundaeswap-v4/`, `ORDER` NFT + deadline recovery) + off-chain TS builder proven on Preview. | `C1`, `K1`, `V4` | — | [CVS-MANAGED.md](./specs/CVS-MANAGED.md) |
| **`Q2`** | Train 3 | `Pending` | **Docs, npm Publish Readiness & Repo Promotion:** Per-package READMEs, npm `files`/`exports`/`license` polish, audit handoff package, and retirement/archiving of legacy `reference/`, `docs/`, and root V0 Aiken files. | `V4`, `K4`, `O3` | `A1` | [README.md](./README.md) |

---

## Cross-Dependency DAG

Solid arrows (`-->`) denote **hard blocking dependencies**; dashed arrows (`-.->`) denote **soft / enabling dependencies**.

```mermaid
flowchart LR
    subgraph S1["S1: Verification & UPLC"]
        V1["V1: Silent-Trace Sizes & ExUnits"]
        V2["V2: @cvs/testing Real UPLC Evaluator"]
        V3["V3: Testnet Deploy CLI & Ref Scripts"]
        V4["V4: Live Preview/Preprod E2E + CF CIP-113"]
    end

    subgraph S2["S2: On-Chain Managed & Epoch Contracts"]
        C1["C1: managed_logic.ak"]
        C2["C2: pull_oracle_valuation & cvs_vault_pricer"]
        C3["C3: epoch_logic.ak + Tier-2 Pro-Rata"]
    end

    subgraph S3["S3: Off-Chain Builders & Keepers"]
        K1["K1: @cvs/tx Managed & Valuation Builders"]
        K2["K2: @cvs/tx Epoch Tier-2 Builders"]
        K3["K3: PullOracleNavPublisher & FeeCollector"]
        K4["K4: EpochKeeperWorker"]
    end

    subgraph S4["S4: Production Indexer & Ops"]
        O1["O1: Indexer PostgreSQL Backend"]
        O2["O2: HTTP NAV Ingestion & Dep Invalidation"]
        O3["O3: Daemon CLIs, Reconnect & /metrics"]
    end

    subgraph S5["S5: Reference Protocol Adapters"]
        A1["A1: Liqwid V2 qToken Adapter"]
        A2["A2: SundaeSwap V4 PositionSlot Adapter"]
    end

    subgraph S6["S6: CI, Fuzzing & Packaging"]
        Q1["Q1: CI Pipeline, Drift Checks & TS Fuzzing"]
        Q2["Q2: Docs, npm Publish & Legacy Cleanup"]
    end

    %% S1 internal
    V1 --> V2
    V1 --> V3
    V2 --> V4
    V3 --> V4

    %% S1 -> S2
    V1 --> C1
    V1 --> C2
    V1 --> C3

    %% S2 internal
    C1 --> C3
    C2 -.-> C1
    C2 -.-> C3

    %% S2 -> S3
    C1 --> K1
    C2 --> K1
    C3 --> K2
    K1 --> K3
    K2 --> K4
    K3 -.-> K4

    %% S2/S3 -> S1 UPLC validation loop
    V2 -.-> C1
    V2 -.-> C3
    V2 -.-> K1
    V2 -.-> K2

    %% S4 internal & cross-links
    O1 -.-> O2
    O1 --> O3
    O2 --> O3
    O2 --> K3
    O3 -.-> V4

    %% S5 adapters
    C1 --> A1
    C2 --> A1
    K1 --> A1
    V4 --> A1
    C1 --> A2
    K1 --> A2
    V4 --> A2
    O2 -.-> A1

    %% S6 quality & release
    V2 -.-> Q1
    V4 --> Q2
    K4 --> Q2
    O3 --> Q2
    A1 -.-> Q2
```
