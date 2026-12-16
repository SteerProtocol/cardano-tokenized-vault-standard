# Cardano Vault Standard (CVS-3) — Implementation Roadmap

This document tracks completed milestones, the 3 release trains, all 18 work items (18/18 done — including live Cardano Preview deployment, live `cvs-indexer` + `cvs-keeper` autonomous settlement/claim delivery, and live ManagedVault + SundaeSwap V4 Preview scooper round-trip), and cross-workstream dependencies for `greenfield/`.

---

## Completed Baseline

| Milestone | Commits | Summary |
|---|---|---|
| **Milestone 1 — Spec & Core Contracts** | `47dd321` | 5-part CVS-3 specification suite, canonical wire CDDL / JSON Schema / math vectors, and 13 Plutus V3 validators (12 validator modules, `461` Aiken checks in `47dd321`, expanded to `467` with `parity_test.ak` in Milestone 2) covering Direct Custody, Sync (ERC-4626), Tier-1 Full-Fill Async (ERC-7540), Claims, Recovery, Factory/Registry, CIP-68, CIP-113, Admin, and Lifecycle. |
| **Milestone 2 — TypeScript SDK** | `aea5400`, `1eb52e3` | Dual-typed ESM TypeScript SDK (`@cvs/core`, `@cvs/schemas`, `@cvs/client`, `@cvs/tx`) with zero Node built-ins / zero WASM, Conway CBOR encoding, WebCrypto Ed25519 verification, Blaze bridge, CIP-113 companion routing, and 13-check pre-signing verifier. |
| **Milestone 3 — Indexer, Keeper & OpenAPI v1** | `cf2daff` | DB-backed `@cvs/indexer` (SQLite + `k=2160` rollback undo log + Ogmios v6 + OpenAPI v1 HTTP router), `@cvs/keeper` (Tier-1 batch settler, $O(N)$ claim delivery, expiry/CIP-113 escrow recovery, fault-isolated runner), and normative [cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) (`128/128` TS tests). |
| **Milestone 4 — Budgets, Real UPLC & CI (`V1`, `V2`, `Q1`)** | `e1b18a4` | Silent-trace script sizes & real mainnet ExUnits ([BUDGETS.md](./contracts/BUDGETS.md)), zero-WASM `@cvs/testing` real Plutus V3 UPLC harness (`aiken tx simulate`), standalone GitHub Actions CI ([greenfield.yml](../.github/workflows/greenfield.yml)), schema-driven OpenAPI/CDDL/purity drift checks, and property fuzzers (`174/174` TS tests). |
| **Milestone 5 — Deploy CLI, Live Adapters & Biome (`V3`, `V4` code)** | `d6708f3`, `69c63da` | `@cvs/deploy` idempotent deployment orchestrator & `cvs-deploy` CLI (`zod`-validated manifests, `deployments/README.md`), live `@blaze-cardano/sdk` `BlazeTxAdapter`, live `@cardano-ogmios/client` + `ws` Ogmios v6 E2E harness, `@biomejs/biome` lint gate in CI, and updated browser/edge vs Node OSS dependency policy. *(Live Cardano Preview execution & verification completed under `V3`/`V4` below.)* |
| **Milestone 6 — Managed Vaults, Valuation v1 & Builders (`C1`, `C2`, `K1`)** | `59aa637` | Compiled `managed_logic.ak` (`15,406 B`), `pull_oracle_valuation.ak` (`2,746 B`), and `cvs_vault_pricer.ak` (`10,110 B`) in [plutus.json](./contracts/plutus.json) (`534` Aiken checks, `13/13` unchanged Milestone 1–5 baseline validator hashes), browser/edge-safe `@cvs/tx` managed (`buildAllocateTx`..`buildCheckpointNavTx`) and Mode 2/3 valuation builders/verifier rules, real Plutus V3 UPLC test coverage, and `@cvs/deploy` alignment (`12` global ref scripts, `9` withdraw-zero registrations). |
| **Milestone 7 — NAV Ingestion, Keeper Workers & Liqwid V2 Adapter (`O2`, `K3`, `A1`)** | `2b50a4d` | Completed Train 2: migrated `@cvs/indexer` HTTP layer to `hono` + `@hono/node-server` + `zod` with fail-closed Bearer/HMAC-SHA256 `POST /v1/internal/nav-snapshots`, rollback-safe external-UTxO invalidation (`nav_snapshot_deps` + `spent_nav_dep_utxos`, 16 tables), OpenAPI 3.1 (`11` paths / `76` schemas), browser/edge-pure `@cvs/client.publishNavSnapshot`, and `yaml` + `Ajv2020` `spec-drift.test.ts`; shipped `@cvs/keeper` `PullOracleNavPublisher` & `FeeCollectorWorker`; shipped isolated [adapters/liqwid/](./adapters/liqwid/) (`liqwid_adapter.ak` `5,183 B`, `liqwid_valuation.ak` `4,860 B`, `31` Aiken checks, `@cvs/adapter-liqwid`, and real Mainnet Plutus V2 + CVS-3 Plutus V3 UPLC co-execution via `aiken tx simulate`, `ci-adapters` CI job). |
| **Milestone 8 — Tier-2 Pro-Rata Epochs End-to-End (`C3`, `K2`, `K4`)** | `85b8eae` | Completed Train 3 Part 1: added zero-drift `epoch_logic.ak` (`12,363 B`) & `epoch_batch_logic.ak` (`14,992 B`) in [plutus.json](./contracts/plutus.json) (`705` Aiken checks, `16/16` unchanged baseline validator hashes), browser/edge-pure `@cvs/core` pro-rata/lock-bound helpers, `@cvs/schemas` `moduleSetFromBlueprint(index, { enableEpoch })`, `@cvs/tx` `builders/epoch.ts` + `builders/epoch-batch.ts` + Conway verifier Checks `13e`/`13b`, `@cvs/deploy` alignment (`14` global ref scripts, `11` withdraw-zero registrations), `@cvs/keeper` `EpochKeeperWorker` + Tier-2 `SettleBatchWorker`, and real Plutus V3 `epoch-uplc-e2e.test.ts` + [BUDGETS.md](./contracts/BUDGETS.md) benchmarks. |
| **Milestone 9 — Postgres Indexer & Production Daemons (`O1`, `O3`)** | `c50c181` | Completed Train 3 Part 2: unified async `IndexerStore` with Drizzle + `postgres` (`postgres.js`) backend (`16` tables, `NUMERIC(39,0)`/`BIGINT`, `REPEATABLE READ` snapshots, advisory-locked write serialization, rollback-safe undo log, in-process `@electric-sql/pglite` + GitHub Actions `postgres:16-alpine` CI testing); runnable `cvs-indexer` (`@cvs/indexer`, `@cardano-ogmios/client` reconnect supervisor, `pino`, `prom-client`, `/metrics`, graceful shutdown) and `cvs-keeper` (`@cvs/keeper`, live `@blaze-cardano/sdk` + `@cardano-ogmios/client` adapter, `hono` `/health/live`, `/health/ready`, `/metrics`, `pino`, `prom-client`, race-free `stopAndDrain()`). |
| **Milestone 10A — SundaeSwap V4 Reference Adapter (`A2`)** | `fa2d447` | Completed Train 3 Part 3 (`A2`): isolated [adapters/sundaeswap-v4/](./adapters/sundaeswap-v4/) (`sundaeswap_v4_adapter.ak` `9,963 B` multi-purpose `withdraw`/`mint`/`spend`/`publish`, `sundaeswap_v4_valuation.ak` `11,093 B` Mode 1 orientation-safe CLMM valuator with cumulative multi-slot impact & reserve capping, `22` Aiken checks, zero drift on core `plutus.json`), pure-TS `@cvs/adapter-sundaeswap-v4` SDK covering all 8 lifecycle flows (including Flow 7b `Impaired`/`Closing` Buy-receipt liquidation & permissionless post-deadline recovery), real Preview `order.spend` (`8a7ecdaf...`) Plutus V3 UPLC co-execution in `aiken tx simulate`, and `ci-adapters` CI gate. |
| **Milestone 10B — Docs, OSS Crypto Dedup, npm Publish Readiness & Audit Handoff (`Q2`)** | `Q2` (Train 3 final) | Completed Train 3 Part 4 (`Q2`): replaced hand-rolled Blake2b & 3x-duplicated Bech32 with `@noble/hashes` + `@scure/base` centralized in `@cvs/core`; decoupled `@cvs/deploy` from private `@cvs/testing` & test-only deps; added Apache-2.0 `LICENSE`, standardized npm metadata & `"files": ["dist", "src"]` across all 9 publishable packages; initialized `@changesets/cli`, `scripts/verify-publish.mjs` (`npm pack` + `publint --strict` + `attw --profile esm-only` + CLI symlink smoke) and wired it into CI; refreshed [README.md](./README.md), added 8 per-package READMEs, and authored [AUDIT_HANDOFF.md](./AUDIT_HANDOFF.md) (legacy root promotion deferred cleanly per Option A). |

> [!IMPORTANT]
> **`V1` Silent-Trace Size Finding (Historical Milestone 4 Baseline, Now Extended to 18 Core Validators):**
> At Milestone 4 (`V1`), all 13 baseline validators in [plutus.json](./contracts/plutus.json) fit strictly below Cardano's `16,384 B` max transaction size (and CI's `16,000 B` gate), with [batch_logic.ak](./contracts/validators/batch_logic.ak) at **`15,416 B`** (~`688 B` ref-script publish headroom). Guided by that finding, **`C3`** (Milestone 8) isolated Tier-2 pro-rata logic into `epoch_logic.ak` (`12,363 B`) and `epoch_batch_logic.ak` (`14,992 B`), keeping all 18 compiled core validators under `16,000 B`. See [contracts/BUDGETS.md](./contracts/BUDGETS.md) and [AUDIT_HANDOFF.md](./AUDIT_HANDOFF.md).

---

## Release Trains

1. **Train 1 — CVS-3 Core v1 Proof & Ship:** `V1`, `V2`, `Q1`, `V3`, `V4`
   - Proves the entire Milestone 1–3 stack with silent-trace sizes & ExUnits budgets, real Plutus V3 UPLC evaluation (`aiken tx simulate`), standalone GitHub Actions CI + spec-drift/fuzz gates, testnet deployment CLI, and live Preview/Preprod E2E with Cardano Foundation's CIP-113 scripts.
2. **Train 2 — Managed Vaults & First Adapter:** `C1`, `C2`, `K1`, `O2`, `K3`, `A1`
   - Adds `managed_logic.ak`, reference Valuation v1 providers (`pull_oracle_valuation.ak`, `cvs_vault_pricer.ak`), `@cvs/tx` managed/valuation builders, authenticated HTTP NAV ingestion, autonomous oracle/fee keepers, and the Liqwid V2 `qToken` reference adapter on Preview.
3. **Train 3 — Tier-2 Pro-Rata Epochs, Postgres & Release:** `C3`, `K2`, `K4`, `O1`, `O3`, `A2`, `Q2`
   - Completes `epoch_logic.ak` + Tier-2 pro-rata draining, `@cvs/tx` epoch builders, `EpochKeeperWorker`, `@cvs/indexer` PostgreSQL backend, production daemon CLIs & `/metrics`, SundaeSwap V4 `PositionSlot` adapter, npm publish readiness, and legacy repo cleanup.

---

## Dependency & OSS Reuse Policy

> [!NOTE]
> **`greenfield/` prioritizes minimizing hand-rolled code to maintain** (especially ahead of future Cardano hard forks such as **Dijkstra**). Prefer proven open-source libraries over handwriting infrastructure, network protocols, CLI parsing, crypto, serialization, or test validators.

- **Browser/Edge SDKs (`@cvs/core`, `@cvs/schemas`, `@cvs/client`, `@cvs/tx`):**
  - Must remain free of **server-only** Node APIs (`node:fs`, `node:net`, `node:http`, `node:child_process`, `node:sqlite`, etc.) and Node-service workspace imports (`@cvs/indexer`, `@cvs/keeper`, `@cvs/deploy`, `@cvs/testing`).
  - **Relaxed WASM & Polyfill Policy:** Standard WASM modules and Node polyfills (`Buffer`, etc.) are **permitted** when they eliminate high-maintenance custom serialization/UPLC code, provided clear **Next.js**, **Vite**, and **Cloudflare Workers** bundler/edge setup notes are documented in the READMEs. Built-in tooling enforces these boundaries cleanly: Biome `correctness.noUndeclaredDependencies` (all packages/adapters) + `correctness.noNodejsModules` (browser SDKs), `tsconfig.build.json` `"types": []` (blocking Node globals in browser SDKs), and `spec-drift.test.ts`'s `package.json` publishability manifest gate.
  - **OSS Modernization Phase 2 (Complete — Track A + Track B Option B2):**
    - **Track A (`@cvs/schemas`):** Replaced the custom FLAT UPLC bitstream transcoder in `packages/schemas/src/uplc.ts` with **`@lucid-evolution/uplc@0.5.3`** (Aiken Rust/WASM `uplc 1.1.24`, synchronous isomorphic Node/Browser/Edge exports, exact byte-for-byte parity with `aiken blueprint apply`).
    - **Track B2 (`@cvs/tx`):** Replaced the custom Conway CBOR encoder/decoder in `packages/tx/src/conway-cbor.ts` with **`@laceio/cardano@0.2.0-canary.6`** (`/core`, from `input-output-hk/lace-sdk` — includes the RFC 8949 `#6.3` `NegativeBigNum` fix and Dijkstra-era `TransactionBody` fields), paired with a focused iterative CBOR pre-validator & canonicality guard (`packages/tx/src/cbor-guard.ts`). `@cvs/core` and `@cvs/client` remain lightweight pure JS (zero WASM). *(Upgrade `@laceio/cardano` from `0.2.0-canary.6` to `^0.2.0` once `0.2.0` ships stable.)*
- **Node CLIs, Services, Adapters & Test Harnesses (`@cvs/deploy`, `@cvs/indexer`, `@cvs/keeper`, `@cvs/testing`, `adapters/*`):** Freely use vetted OSS npm packages pinned via `greenfield/package-lock.json` (`npm ci` in CI), including `@blaze-cardano/sdk`, `@cardano-ogmios/client`, `hono`, `drizzle-orm`, `postgres`, `pino`, `prom-client`, `zod`, `commander`, `write-file-atomic`, `safe-stable-stringify`, `fast-check`, and `openapi-typescript`. Plutus V3 UPLC evaluation in `@cvs/testing` runs native `aiken tx simulate`.

### Target OSS Stack by Workstream (Avoid Reinventing the Wheel)

| Work Items | Recommended Vetted OSS & Built-Ins | Replaces Hand-Rolled... |
|---|---|---|
| **`V3` / `V4`** | `@blaze-cardano/sdk` (`Core`, `@blaze-cardano/wallet` `HotWallet` BIP-39/CIP-1852, `@blaze-cardano/query` `Kupmios` / self-hosted Blockfrost-compatible emulators like Dolos/Yaci Store), `@cardano-ogmios/client`, `ws`, `zod`, `commander`, `write-file-atomic`, `safe-stable-stringify`, Node 24 `node:util` `parseEnv()`, Cardano Foundation `cip113-programmable-tokens` artifacts, **Yaci DevKit** (local Conway devnet), `@biomejs/biome` | Custom Kupo/Ogmios clients, custom RFC 6455 WS server, custom BIP-39/1852 key derivation, custom CLI/env/manifest parsers |
| **`O1`** | `drizzle-orm` + `postgres` (`postgres.js`) | Custom SQLite/Postgres dialect switcher & migration runner |
| **`O2` / `O3`** | `hono`, `@cardano-ogmios/client` or `@utxorpc/sdk` (+ Dolos), `pino`, `prom-client`, `zod` | Custom `node:http` router/middleware, custom WS reconnect, custom Prometheus/JSON logging |
| **`A1` / `A2`** | Official Liqwid & SundaeSwap TypeScript SDKs/datum definitions (isolated inside `greenfield/adapters/*`) | Hand-coded external DeFi protocol datum/pool codecs |
| **`Q1` / `Q2`** | `@biomejs/biome`, dev-only `yaml` + `ajv` + `fast-check` + `ts.createScanner`, `publint`, `@arethetypeswrong/cli` (`attw`), `@changesets/cli`; optional `@noble/hashes` + `@scure/base` cleanup | Custom YAML/JSON-Schema/TS lexers, custom PRNG without shrinking, duplicated `bech32Decode` / Blake2b |

---

## Master Work-Item Registry (18 Items)

| ID | Train | Status | Work Item & Deliverables | Hard Blockers | Soft Blockers | Target / Spec Files |
|---|---|---|---|---|---|---|
| **`V1`** | Train 1 | `Done` | **Silent-Trace Script-Size & ExUnits Audit:** `aiken build --trace-level silent` size verification (all 13 validators `< 16,384 B`; `batch_logic` at `15,416 B` / `661–688 B` ref-script tx headroom) and real worst-case ExUnits benchmarks (`<= 14M` mem / `<= 10B` steps; safe CIP-68 batch cap `12`, recommended `8–10`; CIP-113 `3–4`). | — | — | [plutus.json](./contracts/plutus.json), [batch_logic.ak](./contracts/validators/batch_logic.ak), [BUDGETS.md](./contracts/BUDGETS.md) |
| **`V2`** | Train 1 | `Done` | **`@cvs/testing` Real Plutus V3 UPLC Evaluator:** Bridge `@cvs/tx` Conway CBOR directly into `aiken tx simulate` executing compiled `plutus.json` validators on positive, negative-tamper, and closed-loop keeper E2E flows. | `V1` | — | [packages/testing/](./packages/testing/), [builders.ts](./packages/tx/src/builders.ts), [plutus.json](./contracts/plutus.json) |
| **`Q1`** | Train 1 | `Done` | **Standalone CI, Spec-Drift Checks & TS Fuzzing:** GitHub Actions workflow (`greenfield.yml` with `npm ci` + `@biomejs/biome` lint gate), `wire.cddl`/`schema.json`/OpenAPI v1 drift + live response validation, browser-safe purity & zero-WASM gates, and deterministic TS property fuzzers. *(Optional follow-up: swap hand-rolled test parsers for `yaml`/`ajv`/`fast-check`/`ts.createScanner` as needed.)* | — | `V2` | [greenfield.yml](../.github/workflows/greenfield.yml), [biome.json](./biome.json), [wire.cddl](./specs/vectors/wire.cddl), [schema.json](./specs/vectors/schema.json), [cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) |
| **`V3`** | Train 1 | `Done` | **Testnet Deployment CLI & Ref-Script Publisher (`@cvs/deploy`):** Idempotent `CvsDeployer` publishing all `14` global Plutus V3 reference scripts, registering `11` withdraw-zero stake credentials, bootstrapping Factory/Registry, and emitting `zod`/AJV-validated, `write-file-atomic` + `safe-stable-stringify` deployment manifests (`preview` / `preprod` / `mainnet`) via `@blaze-cardano/sdk` (`Kupmios`), `@cardano-ogmios/client`, and `commander` CLI + Node 24 `parseEnv()`. **Executed & on-chain verified live on Cardano Preview** (`deployments/preview.manifest.json`: `14/14` ref scripts, `11/11` withdraw-zero credentials, Factory `52d85d85...`, CIP-68 hybrid ADA vault `f2ceca9d...`, `verify --on-chain` passing). | `V1` | — | [packages/deploy/](./packages/deploy/), [preview.manifest.json](./deployments/preview.manifest.json), [deployments/README.md](./deployments/README.md), [CVS-CORE.md](./specs/CVS-CORE.md) |
| **`V4`** | Train 1 | `Done` | **Live Preview/Preprod & Local Devnet E2E Suite:** Live `BlazeTxAdapter` (`@blaze-cardano/sdk`), `ws` Ogmios v6 CI harness + live `OgmiosChainSyncAdapter`, **Yaci DevKit** local Conway devnet guide, and Cardano Foundation `cip113-programmable-tokens` integration. **Executed & verified end-to-end live on Cardano Preview** ([preview.e2e-report.json](./deployments/preview.e2e-report.json)): Track 1 Hybrid ADA Vault Sync Deposit/Redeem + Async Requests, Track 2 live `cvs-indexer` (`OGMIOS_INITIAL_POINT`) + `cvs-keeper` autonomous `batch_logic` settlement (`d5238169...`) & `claim_script` delivery (`2f3a4bbd...`), and Track 3 live ManagedVault (`8d82fd45...`) + **SundaeSwap V4 Preview Scooper full round-trip** (Buy `15 tADA -> 36.198757 USDr` scooped in `97.2s`, live Mode 1 `CheckpointNAV`, Reconcile Buy, Sell scooped in `0.1s`, Reconcile Sell back to `59.701973 tADA` idle with `0` open slots). | `V2`, `V3` | `O3` | [packages/deploy/](./packages/deploy/), [preview.e2e-report.json](./deployments/preview.e2e-report.json), [blaze.ts](./packages/tx/src/blaze.ts), [ogmios.ts](./packages/indexer/src/ogmios.ts), [deployments/README.md](./deployments/README.md) |
| **`C1`** | Train 2 | `Done` | **`managed_logic.ak`:** Withdraw-zero curator actions (`Allocate`, `Unwind`, `Harvest`, `Rebalance`, `CheckpointNAV`), `strategy_nonce` increment, `PositionSlot` custody, and per-share virtual NAV circuit breaker (`15,406 B` silent-trace). | `V1` | `C2`, `V2` | [managed_logic.ak](./contracts/validators/managed_logic.ak), [CVS-MANAGED.md](./specs/CVS-MANAGED.md) |
| **`C2`** | Train 2 | `Done` | **Reference Valuation v1 Providers:** Deployable `pull_oracle_valuation.ak` (`2,746 B`, Mode 2/3 Ed25519 Blake2b-256 preimage + `Config` beacon auth) and `cvs_vault_pricer.ak` (`10,110 B`, Mode 1 Vault-of-Vaults pricer + health/circuit-breaker propagation). | `V1` | — | [pull_oracle_valuation.ak](./contracts/validators/pull_oracle_valuation.ak), [cvs_vault_pricer.ak](./contracts/validators/cvs_vault_pricer.ak), [CVS-MANAGED.md](./specs/CVS-MANAGED.md), [valuation.ak](./contracts/lib/cvs/valuation.ak) |
| **`K1`** | Train 2 | `Done` | **`@cvs/tx` Managed & Valuation Builders:** `buildAllocateTx`..`buildCheckpointNavTx`, Mode 2/3 domain-separated `ValuationEnvelope` signing/assembly helpers, and pre-signing verifier rules (browser/edge-safe, zero WASM). | `C1`, `C2` | `V2` | [managed.ts](./packages/tx/src/builders/managed.ts), [valuation.ts](./packages/tx/src/builders/valuation.ts), [verifier.ts](./packages/tx/src/verifier.ts) |
| **`O2`** | Train 2 | `Done` | **Authenticated HTTP NAV Ingestion & Dependency Invalidation:** Modular `hono` + `@hono/node-server` + `zod` HTTP layer, fail-closed Bearer/HMAC-SHA256 `POST /v1/internal/nav-snapshots` (CBOR parity, unique `PortfolioNAV`, optional Ed25519 committee check, idempotent dedup), rollback-safe external-UTxO invalidation (`nav_snapshot_deps` + `spent_nav_dep_utxos`), OpenAPI 3.1 (`11` paths / `76` schemas), pure WebCrypto `@cvs/client.publishNavSnapshot`, and `yaml` + `Ajv2020` `spec-drift.test.ts`. | — | `O1` | [server.ts](./packages/indexer/src/server.ts), [internal.ts](./packages/indexer/src/http/routes/internal.ts), [ingestor.ts](./packages/indexer/src/ingestor.ts) |
| **`K3`** | Train 2 | `Done` | **`@cvs/keeper` `PullOracleNavPublisher` & `FeeCollectorWorker`:** Pure browser/edge-safe `PullOracleNavPublisher` (Mode 2/3 switching, WebCrypto Ed25519 committee signing, `CvsClient.publishNavSnapshot`, external-UTxO refresh) and `FeeCollectorWorker` (DirectCustody + ManagedVault permissionless CB/insolvency downgrades, zero-oracle sweeps, Conway CBOR `feeRecipient` & economic gate hardening) wired into `KeeperRunner`. | `K1`, `O2` | — | [nav-publisher.ts](./packages/keeper/src/nav-publisher.ts), [fee-collector.ts](./packages/keeper/src/fee-collector.ts), [runner.ts](./packages/keeper/src/runner.ts) |
| **`A1`** | Train 2 | `Done` | **Liqwid V2 `qToken` Reference Adapter:** Isolated Plutus V3 adapter (`liqwid_adapter.ak` `5,183 B`, `expected_managed_logic`-pinned; `liqwid_valuation.ak` `4,860 B`, Mode 1 `AssetPrice` + `PortfolioNAV`, `31` Aiken checks), `@cvs/adapter-liqwid` (v6 registry single-CBOR normalizer, `minValue` unwind planner, `buildLiqwidAllocateTx`/`buildLiqwidUnwindTx`), real Mainnet Plutus V2 + CVS-3 Plutus V3 UPLC co-execution in `aiken tx simulate`, and `ci-adapters` CI job. | `C1`, `C2`, `K1`, `V4` | `O2` | [adapters/liqwid/](./adapters/liqwid/), [CVS-MANAGED.md](./specs/CVS-MANAGED.md) |
| **`C3`** | Train 3 | `Done` | **`epoch_logic.ak` + `epoch_batch_logic.ak` (Tier-2 Pro-Rata Draining):** `SealEpoch`, `BeginRealizing`, `LockEpochReady` (Mode 1/3 valuation + fee-protected `owed_fees_post + g <= idle_assets` solvency bound), `CompleteEpoch`, `AbortEpoch` (`epoch_logic.ak` `12,363 B`), plus Tier-2 `EpochReady` pro-rata draining & CIP-68/CIP-113 remainder UTxOs (`epoch_batch_logic.ak` `14,992 B`, zero hash drift on all 16 baseline validators). | `V1`, `C1` | `C2`, `V2` | [CVS-ASYNC.md](./specs/CVS-ASYNC.md), [epoch_logic.ak](./contracts/validators/epoch_logic.ak), [epoch_batch_logic.ak](./contracts/validators/epoch_batch_logic.ak) |
| **`K2`** | Train 3 | `Done` | **`@cvs/tx` Tier-2 Epoch Builders:** `buildSealEpochTx`..`buildAbortEpochTx`, Tier-2 `buildSubmitRequestTx` & `buildEpochSettleBatchTx` (`builders/epoch-batch.ts` remainder & CIP-113 4-output splits), Conway verifier Checks `13e` & `13b`, `@cvs/core` `calcPartialFillSplit`/`validateLockEpochReadyBounds`, `@cvs/schemas` `moduleSetFromBlueprint(index, { enableEpoch })`, and `@cvs/deploy` (`14` global ref scripts / `11` withdraw-zero). | `C3` | `V2` | [epoch.ts](./packages/tx/src/builders/epoch.ts), [epoch-batch.ts](./packages/tx/src/builders/epoch-batch.ts), [verifier.ts](./packages/tx/src/verifier.ts) |
| **`K4`** | Train 3 | `Done` | **`@cvs/keeper` `EpochKeeperWorker`:** Autonomous state machine (`epoch-keeper.ts`, `epoch-settler.ts`, `epoch-verify.ts`) driving `Open -> Sealed -> Realizing -> Ready -> Open` (plus `AbortEpoch` anti-deadlock & gross cash-shortfall realization) and Tier-2 pro-rata batch settlement inside `KeeperRunner` with Conway CBOR verification. | `K2` | `K3` | [epoch-keeper.ts](./packages/keeper/src/epoch-keeper.ts), [epoch-settler.ts](./packages/keeper/src/epoch-settler.ts), [runner.ts](./packages/keeper/src/runner.ts) |
| **`O1`** | Train 3 | `Done` | **`@cvs/indexer` PostgreSQL Production Backend:** Unified async `IndexerStore` (`SqliteIndexerStore` + `PostgresIndexerStore`) using **`drizzle-orm` + `postgres` (`postgres.js`)** (`16`-table `pg-schema.ts`, `NUMERIC(39,0)`/`BIGINT`, idempotent advisory-locked DDL bootstrap, `AsyncLocalStorage` `REPEATABLE READ READ ONLY` snapshots & nested savepoints, reentrant write serialization, `k=2160` undo log) verified against in-process `@electric-sql/pglite` and GitHub Actions `postgres:16-alpine`. | — | — | [CVS-ECOSYSTEM.md](./specs/CVS-ECOSYSTEM.md), [db.ts](./packages/indexer/src/db.ts), [postgres-store.ts](./packages/indexer/src/storage/postgres-store.ts), [pg-schema.ts](./packages/indexer/src/storage/pg-schema.ts) |
| **`O3`** | Train 3 | `Done` | **Production Daemon CLIs & Ops Hardening:** Runnable `cvs-indexer` (`@cvs/indexer`, `@cardano-ogmios/client` reconnect supervisor, `hono`, `pino` redacted logging, `prom-client` `/metrics`, Node 24 `parseArgs`/`parseEnv` + `zod`, bounded `SIGINT`/`SIGTERM`) and `cvs-keeper` (`@cvs/keeper`, live `@blaze-cardano/sdk` + `@cardano-ogmios/client` adapter, `hono` `/health/live`, `/health/ready`, `/metrics`, `pino`, `prom-client`, race-free `stopAndDrain()`). | `O1`, `O2` | — | [cli.ts](./packages/indexer/src/cli.ts), [ogmios-supervisor.ts](./packages/indexer/src/ogmios-supervisor.ts), [cli.ts](./packages/keeper/src/cli.ts), [live-adapter.ts](./packages/keeper/src/daemon/live-adapter.ts) |
| **`A2`** | Train 3 | `Done` | **SundaeSwap V4 Reference Adapter:** Isolated Plutus V3 Tier-2 `PositionSlot` multi-purpose adapter (`sundaeswap_v4_adapter.ak` `9,963 B`, Slot Beacon NFT `(adapter_hash, slot_id)`, `expected_managed_logic`-pinned, all 8 Buy/Sell/Cancel/Repost/Liquidate flows + permissionless post-deadline recovery + dust/`reference_script` resilience; `sundaeswap_v4_valuation.ak` `11,093 B`, orientation-safe CLMM Mode 1 `AssetPrice` + cumulative multi-slot `PortfolioNAV`, `22` Aiken checks), pure-TS `@cvs/adapter-sundaeswap-v4`, real Preview `order.spend` (`8a7ecdaf...`) UPLC co-execution in `aiken tx simulate`, and `ci-adapters` CI job. | `C1`, `K1`, `V4` | — | [adapters/sundaeswap-v4/](./adapters/sundaeswap-v4/), [CVS-MANAGED.md](./specs/CVS-MANAGED.md) |
| **`Q2`** | Train 3 | `Done` | **Docs, OSS Crypto Dedup, npm Publish Readiness & Audit Handoff:** Replaced custom Blake2b & 3x Bech32 with `@noble/hashes` + `@scure/base` in `@cvs/core`; decoupled `@cvs/deploy` from private `@cvs/testing`; added per-package READMEs, Apache-2.0 `LICENSE`, standardized npm metadata, `@changesets/cli`, `scripts/verify-publish.mjs` (`npm pack` + `publint --strict` + `attw --profile esm-only`) in CI, and [AUDIT_HANDOFF.md](./AUDIT_HANDOFF.md) (legacy root promotion deferred cleanly per Option A). | `V4`, `K4`, `O3` | `A1` | [README.md](./README.md), [AUDIT_HANDOFF.md](./AUDIT_HANDOFF.md), [verify-publish.mjs](./scripts/verify-publish.mjs) |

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
