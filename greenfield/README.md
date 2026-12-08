# Cardano Vault Standard (CVS-3) — Greenfield Specification & Implementation

A clean-slate, Cardano-native vault standard unifying **synchronous (ERC-4626)**, **asynchronous (ERC-7540)**, **hybrid**, and **managed strategy** vaults on Plutus V3.

---

## Architecture Highlights

- **Modular Plutus V3 Withdraw-Zero Topology:** Thin, unparameterized global spend guards (`state_guard`, `request_guard`, `metadata_guard`), multi-purpose `config_guard` (`spend` for timelocked proposals/delegation + `withdraw` for genesis `InitializeVault`) and `claim_script` (`spend` + `withdraw`), and shared global withdraw-zero logic modules (`lifecycle_logic` required for governed `ExecuteUpdate` and terminal `FinalizeClose`, `admin_logic` required for runtime maintenance, pause, health transitions, wipeout, and recapitalization — plus optional `sync_logic`, `batch_logic`, `managed_logic`, `epoch_logic`), paired with a tiny per-vault identity mint policy (`< 2.5 KB`, also serving as CIP-113 companion custody stake credential). `StateDatum` uses compact typed `Option` blocks (`pause`, `fees`, `managed`, `epoch`) so simple vaults stay lean while keeping invalid cross-field states unrepresentable. Every compiled validator stays below Cardano's `16,384 B` transaction size limit.
- **Per-Protocol / Curator Factory & Registry Blueprint:** Open, non-monopolistic factory/registry standard enabling $O(1)$ vault discovery from any chain tip and cryptographic verification of approved module sets.
- **Unified Valuation v2 (3 Composable Modes):**
  1. **Deterministic On-Chain Valuation v2** (`AssetPrice` & `PortfolioNAV` withdraw-zero, single-pass consumer decode, supporting Vault-of-Vaults),
  2. **Pull-Oracle Signed External NAV** (`strategy_nonce`-bound external deployed valuation for 1-tx sync composability without concurrent deposit races), and
  3. **Epoch-Gated Attested NAV** (async 7540 settlement boundaries for illiquid or slow-moving strategies).
- **First-Class Cardano Standards:** **CIP-68 `(100)`/`(333)`** share tokens by default, optional **CIP-25** metadata, optional **CIP-113** programmable share profile, and unconditional compatibility with **CIP-113 underlying assets** and **ADA staking** on vault state.
- **Standardized Core Economics:** Virtual-offset ERC-4626 rounding, entry/exit bps, time-based management fee, high-water-mark performance fee, signed equity with health states (`Healthy` / `Impaired` / `Insolvent` / `Closing`), lean full-fill async batching, and opt-in pro-rata epoch realization.

---

## Workspace & Package Overview

| Component | Path | Runtime Purity | Scope |
|---|---|---|---|
| **Plutus V3 Contracts** | [contracts/](./contracts/) | Aiken `v1.1.22` / Plutus V3 | 13 compiled validators (`467` Aiken checks) covering Sync (4626), Tier-1 Async (7540), Claims, Recovery, Factory/Registry, CIP-68, CIP-113, Admin, and Lifecycle. See [contracts/BUDGETS.md](./contracts/BUDGETS.md). |
| **`@cvs/core`** | [packages/core/](./packages/core/) | Browser/Edge-safe · Zero Node built-ins · Zero WASM | 128-bit exact vault math, bounded iterative `PlutusData` CBOR engine, and opaque-body recovery projectors. |
| **`@cvs/schemas`** | [packages/schemas/](./packages/schemas/) | Browser/Edge-safe · Zero Node built-ins · Zero WASM | `CVS-WIRE-3` datum/redeemer codecs (Tags `0..7`), CIP-68 metadata codecs, and CIP-57 blueprint loader with pure-TS UPLC parameterization. |
| **`@cvs/client`** | [packages/client/](./packages/client/) | Browser/Edge-safe · Zero Node built-ins · Zero WASM | OpenAPI v1 HTTP client with `expectedBasis` optimistic concurrency retries and local `@cvs/core` quote cross-verification. |
| **`@cvs/tx`** | [packages/tx/](./packages/tx/) | Browser/Edge-safe · Zero Node built-ins · Zero WASM | Provider-agnostic `TxAdapter`, Conway CBOR builder, Blaze bridge, WebCrypto Ed25519 verification, CIP-113 companion custody/escrow routing, ergonomic presets, and 13-check pre-signing verifier. |
| **`@cvs/keeper`** | [packages/keeper/](./packages/keeper/) | Browser/Edge-safe · Zero Node built-ins · Zero WASM | Automated Tier-1 async batch settler, $O(N)$ claim delivery bot, expiry & CIP-113 escrow recovery worker, and fault-isolated runner. |
| **`@cvs/indexer`** | [packages/indexer/](./packages/indexer/) | Node 24 · Standard OSS deps · Zero WASM | DB-backed vault indexer & OpenAPI v1 NAV server (SQLite dev / PostgreSQL port, `k=2160` rollback undo log, Ogmios v6 chain-sync adapter). |
| **`@cvs/deploy`** | [packages/deploy/](./packages/deploy/) | Node 24 (`@blaze-cardano/sdk`, `@cardano-ogmios/client`, `ws`, `zod`) · Zero WASM | Idempotent ref-script publisher, stake-credential registrar, Factory/Registry bootstrapper, `zod`-validated deployment manifests, live Blaze/Ogmios wiring, and `cvs-deploy` CLI. |
| **`@cvs/testing`** *(private)* | [packages/testing/](./packages/testing/) | Node 24 + `aiken tx simulate` · Zero WASM | Real Plutus V3 UPLC evaluation harness (`UplcTxAdapter`) and automated `wire.cddl` / `schema.json` / OpenAPI v1 spec-drift & runtime-purity checks. |
| **OpenAPI v1 Contract** | [specs/openapi/cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) | OpenAPI 3.1.0 | Normative 10-endpoint, 71-schema HTTP JSON contract for `@cvs/indexer` and `@cvs/client`. |

### Dependency & Runtime Policy

- **Browser/Edge SDKs (`@cvs/core`, `@cvs/schemas`, `@cvs/client`, `@cvs/tx`, `@cvs/keeper`):** Must remain strictly browser/edge-safe — no Node built-ins (`node:*`, `fs`, `crypto`, `Buffer`, `process`, etc.), no native/WASM bindings, and no Node-only workspace imports. Vetted pure-JS npm dependencies (e.g., `@noble/hashes`, `@scure/base`, `zod`, `@blaze-cardano/core`) are welcome whenever they avoid reinventing primitives.
- **Node CLIs, Services & Tests (`@cvs/deploy`, `@cvs/indexer`, `@cvs/testing`):** Freely use standard OSS npm packages (`@blaze-cardano/sdk`, `@cardano-ogmios/client`, `ws`, `zod`, `hono`, `drizzle-orm`, `postgres`, `pino`, `prom-client`, etc.) pinned in [package-lock.json](./package-lock.json) while keeping Plutus V3 evaluation on native `aiken tx simulate` (zero WASM).

---

## Specification Suite (`specs/`)

| Document | Scope |
|---|---|
| [CVS-CORE.md](./specs/CVS-CORE.md) | Core accounting kernel, 128-bit integer bounds, fee crystallization, `Credential`/`RoleAuth` governance, ADA staking, signed equity & insolvency/closure state machine, and Plutus V3 withdraw-zero script topology. |
| [CVS-SYNC.md](./specs/CVS-SYNC.md) | ERC-4626 synchronous `Deposit`/`Mint`/`Withdraw`/`Redeem`, hybrid-mode lifecycle rules, `max*` bounds, and 1-tx Valuation v2 composition. |
| [CVS-ASYNC.md](./specs/CVS-ASYNC.md) | ERC-7540 opaque-body `Request` & recovery, lean full-fill `Batch` settlement, $O(N)$ `FundedClaim` & `DirectDelivery`, and opt-in Pro-Rata Epoch Realization. |
| [CVS-MANAGED.md](./specs/CVS-MANAGED.md) | Hybrid custody, `strategy_nonce`, curator `Allocate`/`Unwind`/`Harvest`/`Rebalance`, Unified Valuation v2 (all 3 modes), Vault-of-Vaults, and protocol adapter contracts. |
| [CVS-ECOSYSTEM.md](./specs/CVS-ECOSYSTEM.md) | Per-curator Factory & Registry blueprint, CIP-68 / CIP-25 / CIP-113 integration, Blaze-backed `@cvs/tx` & generalized Wallet-Effects verifier, and DB-backed `@cvs/indexer` OpenAPI `v1`. |
| [openapi/cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) | Normative OpenAPI 3.1.0 contract for `@cvs/indexer` and `@cvs/client`. |
| [vectors/wire.cddl](./specs/vectors/wire.cddl) | Single-source-of-truth CDDL for all `CVS-WIRE-3` datums, redeemers, and `ValuationEnvelope` v2. |
| [vectors/schema.json](./specs/vectors/schema.json) | Canonical JSON Schema strictly synchronized with `wire.cddl`. |
| [vectors/math-vectors.json](./specs/vectors/math-vectors.json) | Machine-verified exact BigInt test vectors for rounding, fees, managed NAV, insolvency, and pro-rata epochs. |

---

## Quick Build & Test

Requirements: **Node.js 24 LTS** and **Aiken `v1.1.22`**. Standalone CI is enforced via [.github/workflows/greenfield.yml](../.github/workflows/greenfield.yml) with zero dependency on `reference/`.

```bash
# 1. Install pinned workspace dependencies and verify build, lint, and tests
cd greenfield
npm ci
npm run build
npm run typecheck
npm run lint
npm run test:dist
npm test

# 2. Verify Plutus V3 validators and silent-trace blueprint freshness
aiken check contracts
aiken build --trace-level silent contracts
git diff --exit-code contracts/plutus.json
```

---

## Roadmap & Status

- **Completed (Milestones 1–3):** Full 5-part specification & canonical vectors, 13 Plutus V3 core validators (`467` Aiken checks), dual-typed ESM TypeScript SDK (`@cvs/{core,schemas,client,tx}`), DB-backed `@cvs/indexer` + OpenAPI v1 spec, and `@cvs/keeper` workers.
- **Completed (Milestone 4 / Train 1):** Silent-trace script-size & real ExUnits budget audit (`V1`, see [contracts/BUDGETS.md](./contracts/BUDGETS.md)), real Plutus V3 UPLC evaluation harness (`V2`, `@cvs/testing` via native `aiken tx simulate`), and standalone GitHub Actions CI + spec-drift/property fuzzing (`Q1`).
- **Completed Code & E2E (Milestone 5 / Train 1):** `@cvs/deploy` idempotent deployment orchestrator & `cvs-deploy` CLI (`V3`), live `@blaze-cardano/sdk` + `@cardano-ogmios/client` / `ws` adapters & Yaci DevKit guide (`V4`), and `@biomejs/biome` lint gate in CI. Live Preview/Preprod execution is ready via `cvs-deploy` + [deployments/README.md](./deployments/README.md) once funded testnet keys & Blockfrost/Ogmios credentials are provided.
- **Next Up:**
  - **Train 1 (credentialed live run):** Execute `cvs-deploy` and live E2E smoke test on Preview/Preprod with funded testnet keys & Cardano Foundation CIP-113 scripts (`V3`/`V4`).
  - **Train 2:** Managed vaults (`managed_logic.ak`, Valuation v2 reference providers, `@cvs/tx` builders, HTTP NAV ingestion, oracle/fee keepers) and Liqwid V2 `qToken` reference adapter (`A1`).
  - **Train 3:** Tier-2 pro-rata epochs (`epoch_logic.ak`), `@cvs/indexer` PostgreSQL backend + daemon CLIs, SundaeSwap V4 `PositionSlot` adapter (`A2`), and npm/release promotion (`Q2`).

See **[ROADMAP.md](./ROADMAP.md)** for the full 18-item work-item registry, release trains, and cross-dependency DAG, and **[contracts/BUDGETS.md](./contracts/BUDGETS.md)** for validator sizes and ExUnits budgets.
