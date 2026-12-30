# Cardano Vault Standard (CVS-3) — Specification, Contracts & TypeScript Stack

A clean-slate, Cardano-native vault standard unifying **synchronous (ERC-4626)**, **asynchronous (ERC-7540)**, **hybrid**, **managed strategy**, and **Tier-2 pro-rata epoch** vaults on **Plutus V3**.

---

## Architecture Highlights

- **Modular Plutus V3 Withdraw-Zero Topology (`18` Core Validators + `4` Isolated Reference Adapter Validators):**
  - Thin, unparameterized global spend guards (`state_guard`, `metadata_guard`, `factory.registry_guard`), multi-purpose guards (`config_guard`, `request_guard`, `claim_script` with `spend` + `withdraw`), and global withdraw-zero logic modules (`sync_logic`, `batch_logic`, `epoch_logic`, `epoch_batch_logic`, `managed_logic`, `admin_logic`, `lifecycle_logic`, `cvs_vault_pricer`), paired with tiny per-vault policies (`vault_mint` `2,474 B`, `cip113_issuance` `1,142 B`, `pull_oracle_valuation` `2,746 B`, `factory_mint` `4,423 B`).
  - All **22 compiled Plutus V3 validators** (`758` Aiken checks across core + Liqwid V2 + SundaeSwap V4) compile strictly below Cardano's `16,384 B` transaction size ceiling (and CI's `< 16,000 B` gate) under `aiken build --trace-level silent`.
- **Unified Valuation v1 (3 Composable Modes):**
  1. **Deterministic On-Chain Valuation v1** (`AssetPrice` & `PortfolioNAV` withdraw-zero, single-pass decode, Vault-of-Vaults via `cvs_vault_pricer.ak`, plus isolated protocol valuators),
  2. **Pull-Oracle Signed External NAV** (`pull_oracle_valuation.ak`, `strategy_nonce`-bound Ed25519 committee envelopes, authenticated `POST /v1/internal/nav-snapshots`), and
  3. **Epoch-Gated Attested NAV** (`epoch_logic.ak` + `epoch_batch_logic.ak`, fee-protected solvency bounds & Tier-2 pro-rata draining).
- **First-Class Cardano Standards:** **CIP-68 `(100)`/`(333)`** share tokens by default, optional **CIP-25** metadata, optional **CIP-113** programmable share profile, unconditional **CIP-113 underlying asset** support, and **ADA staking** on vault state.
- **Production Operations Stack:** Dual-backend `@cvs/indexer` (SQLite dev + PostgreSQL via Drizzle/`postgres.js`, `k=2160` rollback undo log, Ogmios v6 reconnect supervisor, Hono OpenAPI 3.1 HTTP server, `pino`, `prom-client` `/metrics`), autonomous `@cvs/keeper` (`cvs-keeper` daemon CLI + 6 workers + `/health/live`, `/health/ready`, `/metrics`), and idempotent `@cvs/deploy` (`cvs-deploy` CLI).

---

## Workspace & Package Overview

| Component | Path | Runtime Profile | Scope |
|---|---|---|---|
| **Core Plutus V3 Contracts** | [contracts/](./contracts/) | Aiken `v1.1.22` / Plutus V3 | `18` compiled validators (`54` handlers, `705` Aiken checks) covering Direct Custody, Sync (4626), Tier-1 Async (7540), Tier-2 Pro-Rata Epochs, Managed Vaults, Valuation v1, Claims, Recovery, Factory/Registry, CIP-68, CIP-113, Admin, and Lifecycle. See [contracts/BUDGETS.md](./contracts/BUDGETS.md). |
| **`@cvs/core`** | [packages/core/](./packages/core/) | Browser/Edge SDK (pure TS, zero WASM, zero server-only Node APIs) | 128-bit exact vault & Tier-2 pro-rata math, bounded `PlutusData` CBOR engine, `@noble/hashes` Blake2b/SHA-256/HMAC-SHA256/hex, `@scure/base` Bech32, and opaque-body recovery projectors. |
| **`@cvs/schemas`** | [packages/schemas/](./packages/schemas/) | Browser/Edge SDK (`@lucid-evolution/uplc` WASM, zero server-only Node APIs) | `CVS-WIRE-3` datum/redeemer codecs (Tags `0..7`), CIP-68 metadata codecs, and CIP-57 blueprint loader with `@lucid-evolution/uplc` WASM parameterization (`moduleSetFromBlueprint`). |
| **`@cvs/client`** | [packages/client/](./packages/client/) | Browser/Edge SDK (pure TS, zero WASM, zero server-only Node APIs) | Typed OpenAPI v1 HTTP client (`CvsClient`) backed by `openapi-typescript` generated schemas, `expectedBasis` optimistic concurrency retries, local `@cvs/core` quote cross-verification, and `@noble/hashes` HMAC/Bearer `publishNavSnapshot`. |
| **`@cvs/tx`** | [packages/tx/](./packages/tx/) | Browser/Edge SDK (`@laceio/cardano/core` + `@cvs/schemas`, zero server-only Node APIs) | Provider-agnostic `TxAdapter`, `@laceio/cardano/core` Conway/Dijkstra CBOR codec + `cbor-guard.ts` pre-validator, Blaze bridge, `@noble/curves/ed25519` signing/verification, builders for Sync/Async/Managed/Valuation/Epoch/CIP-113/Admin/Lifecycle, and 13-check pre-signing verifier. |
| **`@cvs/indexer`** | [packages/indexer/](./packages/indexer/) | Node 24 (`cvs-indexer` CLI) | Unified async `IndexerStore` (SQLite + PostgreSQL via Drizzle/`postgres.js` with `drizzle-kit` migrations, `16` tables, `k=2160` undo log), `@cardano-ogmios/client` ChainSync & reconnect supervisor, Hono OpenAPI 3.1 server (`11` paths, `76` schemas, `hono/cors`, `hono/route`, authenticated `POST /v1/internal/nav-snapshots`), `pino` `redact.censor`, `/metrics`. |
| **`@cvs/keeper`** | [packages/keeper/](./packages/keeper/) | Node 24 (`cvs-keeper` CLI) | Autonomous workers (`SettleBatchWorker`, `ClaimDeliveryWorker`, `ExpiryRecoveryWorker`, `PullOracleNavPublisher`, `FeeCollectorWorker`, `EpochKeeperWorker`), fault-isolated `KeeperRunner`, live `@blaze-cardano/sdk` + `@cardano-ogmios/client` daemon CLI, `/health/live`, `/health/ready`, `/metrics`. |
| **`@cvs/deploy`** | [packages/deploy/](./packages/deploy/) | Node 24 (`cvs-deploy` CLI) | Idempotent 4-phase deployer (`14` global ref scripts, `11` withdraw-zero stake credentials, Factory/Registry, CIP-68/CIP-113 vaults), `write-file-atomic` + `safe-stable-stringify` + `zod` manifests, `commander` CLI, live `@blaze-cardano/sdk` + `@cardano-ogmios/client` wiring. |
| **`@cvs/adapter-liqwid`** | [adapters/liqwid/](./adapters/liqwid/) | Isolated Plutus V3 (`31` checks) + TypeScript SDK | Liqwid V2 `qToken` reference adapter (`liqwid_adapter.ak` `5,183 B`, `liqwid_valuation.ak` `4,860 B`), v6 registry loader, ManagedVault `Allocate`/`Unwind` builders, Mainnet Plutus V2 + CVS-3 Plutus V3 UPLC co-execution. |
| **`@cvs/adapter-sundaeswap-v4`** | [adapters/sundaeswap-v4/](./adapters/sundaeswap-v4/) | Isolated Plutus V3 (`22` checks) + TypeScript SDK | SundaeSwap V4 Tier-2 `PositionSlot` reference adapter (`sundaeswap_v4_adapter.ak` `9,963 B`, `sundaeswap_v4_valuation.ak` `11,093 B`), 2-hop order lifecycle (all 8 flows incl. permissionless post-deadline recovery), Preview `order.spend` Plutus V3 UPLC co-execution. |
| **`@cvs/testing`** *(private)* | [packages/testing/](./packages/testing/) | Node 24 + native `aiken tx simulate` | Real Plutus V3 UPLC evaluation harness (`CvsBlueprintRig`, `UplcTxAdapter`), `wire.cddl`/`schema.json`/OpenAPI v1/deployment-manifest drift checks (`yaml` + `Ajv2020`), publishability manifest gates, and property fuzzers. |
| **OpenAPI v1 Contract** | [specs/openapi/cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) | OpenAPI 3.1.0 | Normative `11`-path, `76`-schema HTTP JSON contract for `@cvs/indexer` and `@cvs/client`. |

### Dependency, Bundler & Runtime Policy

- **Browser/Edge SDKs (`@cvs/core`, `@cvs/schemas`, `@cvs/client`, `@cvs/tx`):** Stay free of **server-only** Node APIs (`node:fs`, `node:net`, `node:http`, `node:child_process`, `node:sqlite`, etc.) and Node-service workspace imports. Standard WASM modules and Node polyfills (`Buffer`, etc.) are permitted when adopting maintained Cardano ecosystem libraries (e.g. `@laceio/cardano`, `@lucid-evolution/uplc`, CML) to minimize hand-rolled serialization ahead of future hard forks such as **Dijkstra**.
- **Node CLIs, Services, Adapters & Tests (`@cvs/indexer`, `@cvs/keeper`, `@cvs/deploy`, `@cvs/testing`, `adapters/*`):** Use vetted OSS npm packages pinned in [package-lock.json](./package-lock.json) (`@blaze-cardano/sdk`, `@cardano-ogmios/client`, `hono`, `drizzle-orm`, `postgres`, `pino`, `prom-client`, `zod`, `commander`, `write-file-atomic`, `safe-stable-stringify`, `fast-check`, `openapi-typescript`).

#### Bundler & Edge Setup (Next.js, Vite, Cloudflare Workers)

If you bundle `@cvs/*` SDKs alongside WASM or Node-polyfill-backed Cardano libraries (such as `@blaze-cardano/sdk`, `@laceio/cardano`, `@lucid-evolution/uplc`, or CML), enable standard WASM + Node polyfills:

- **Next.js (`next.config.mjs`):**
  ```js
  export default {
    webpack(config, { isServer }) {
      config.experiments = { ...config.experiments, asyncWebAssembly: true, layers: true };
      if (!isServer) {
        config.resolve.fallback = { ...config.resolve.fallback, fs: false, net: false, tls: false };
      }
      return config;
    },
  };
  ```
- **Vite (`vite.config.ts`):**
  ```ts
  import wasm from "vite-plugin-wasm";
  import topLevelAwait from "vite-plugin-top-level-await";
  import { nodePolyfills } from "vite-plugin-node-polyfills";

  export default {
    plugins: [wasm(), topLevelAwait(), nodePolyfills({ globals: { Buffer: true, process: true } })],
  };
  ```
- **Cloudflare Workers (`wrangler.toml`):**
  ```toml
  compatibility_flags = ["nodejs_compat"]
  ```

---

## Specification, Budgets & Audit Documentation

| Document | Scope |
|---|---|
| [whitepaper/README.md](./whitepaper/README.md) | Unified CVS-3 (Sync / Async / Managed) technical whitepaper, vector figures, and reproducible PDF build pipeline ([CVS-Whitepaper.pdf](./whitepaper/output/CVS-Whitepaper.pdf)). |
| [WORKING_GROUP.md](./WORKING_GROUP.md) | Open Working Group governance, contribution process, and community participation channels. |
| [docs/AUDIT_HANDOFF.md](./docs/AUDIT_HANDOFF.md) | External security audit handoff: scope freeze, SHA-256 blueprint hashes & all 22 validator hashes/sizes, threat model & invariant checklist, and reproducible verification commands. |
| [contracts/BUDGETS.md](./contracts/BUDGETS.md) | Silent-trace compiled script sizes and worst-case Plutus V3 ExUnits benchmarks across Core, Managed, Valuation v1, and Tier-2 Epoch flows. |
| [deployments/README.md](./deployments/README.md) | Preview, Preprod, Mainnet, CIP-113, and local Yaci DevKit deployment runbook for `cvs-deploy`. |
| [adapters/README.md](./adapters/README.md) | Isolated protocol adapter index covering the Liqwid V2 `qToken` and SundaeSwap V4 CLMM reference adapters. |
| [specs/CVS-CORE.md](./specs/CVS-CORE.md) | Core accounting kernel, 128-bit integer bounds, fees, `Credential`/`RoleAuth` governance, ADA staking, insolvency/closure state machine, and withdraw-zero topology. |
| [specs/CVS-SYNC.md](./specs/CVS-SYNC.md) | ERC-4626 synchronous `Deposit`/`Mint`/`Withdraw`/`Redeem`, hybrid-mode rules, `max*` bounds, and 1-tx Valuation v1 composition. |
| [specs/CVS-ASYNC.md](./specs/CVS-ASYNC.md) | ERC-7540 opaque-body `Request` & recovery, lean full-fill `Batch` settlement, $O(N)$ `FundedClaim`/`DirectDelivery`, and Tier-2 Pro-Rata Epoch Realization. |
| [specs/CVS-MANAGED.md](./specs/CVS-MANAGED.md) | Hybrid custody, `strategy_nonce`, curator `Allocate`/`Unwind`/`Harvest`/`Rebalance`, Unified Valuation v1 (all 3 modes), Vault-of-Vaults, and protocol adapter contracts. |
| [specs/CVS-ECOSYSTEM.md](./specs/CVS-ECOSYSTEM.md) | Per-curator Factory & Registry blueprint, CIP-68/CIP-25/CIP-113 integration, `@cvs/tx` verifier, and `@cvs/indexer` OpenAPI `v1`. |
| [specs/openapi/cvs-api-v1.yaml](./specs/openapi/cvs-api-v1.yaml) | Normative OpenAPI 3.1.0 contract (`11` paths, `76` schemas). |
| [specs/vectors/wire.cddl](./specs/vectors/wire.cddl) | Single-source-of-truth CDDL for all `CVS-WIRE-3` datums, redeemers, and `ValuationEnvelope` (Valuation v1). |
| [specs/vectors/schema.json](./specs/vectors/schema.json) | Canonical JSON Schema synchronized with `wire.cddl`. |
| [specs/vectors/math-vectors.json](./specs/vectors/math-vectors.json) | Machine-verified exact BigInt test vectors for rounding, fees, managed NAV, insolvency, and pro-rata epochs. |

---

## Quick Build, Test & Publish Verification

Requirements: **Node.js 24 LTS** and **Aiken `v1.1.22`**. CI is enforced via [.github/workflows/ci.yml](./.github/workflows/ci.yml).

```bash
# 1. Install pinned workspace dependencies
npm ci --ignore-scripts

# 2. Verify all 3 Plutus V3 projects (758 Aiken checks) & silent-trace determinism
aiken check contracts
aiken build --trace-level silent contracts
aiken check adapters/liqwid/contracts
aiken build --trace-level silent adapters/liqwid/contracts
aiken check adapters/sundaeswap-v4/contracts
aiken build --trace-level silent adapters/sundaeswap-v4/contracts
git diff --exit-code contracts/plutus.json adapters/liqwid/contracts/plutus.json adapters/sundaeswap-v4/contracts/plutus.json

# 3. Build, typecheck, lint, and test core + adapter packages (dist/ and src/)
npm run build
npm run build:adapters
npm run typecheck
npm run typecheck:adapters
npm run lint
npm run lint:adapters
npm run test:dist
npm test
npm run test:adapters:dist
npm run test:adapters

# 4. Verify npm publish readiness across all 9 publishable tarballs (npm pack + publint --strict + attw)
npm run verify:publish
```

---

## Running Production Daemons & Deployment CLI

```bash
# Plan or execute CVS-3 testnet/mainnet deployment (from repo root or installed @cvs/deploy)
npx cvs-deploy plan --network preview --blueprint ./contracts/plutus.json

# Start the CVS-3 indexer daemon (SQLite or PostgreSQL + Ogmios v6 + Hono OpenAPI v1 + /metrics)
npx cvs-indexer --help

# Start the CVS-3 autonomous keeper daemon (live Blaze/Ogmios + /health/live, /health/ready, /metrics)
npx cvs-keeper --help
```

---

## License

Licensed under the **Apache License 2.0** — see [LICENSE](./LICENSE).
