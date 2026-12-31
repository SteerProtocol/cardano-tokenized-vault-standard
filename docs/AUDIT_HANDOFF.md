# Cardano Tokenized Vault Standard (CVS-3) — External Security Audit Handoff

This document freezes the audit scope, deterministic Plutus V3 build artifacts, critical security invariants, and reproducible verification steps for the **CVS-3** implementation.

---

## 1. Audit Scope & Architecture Freeze

- **Protocol Wire Standard:** `CVS-WIRE-3` (`specs/CVS-CORE.md`, `specs/CVS-SYNC.md`, `specs/CVS-ASYNC.md`, `specs/CVS-MANAGED.md`, `specs/CVS-ECOSYSTEM.md`, `specs/vectors/wire.cddl`, `specs/vectors/schema.json`, `specs/openapi/cvs-api-v1.yaml`).
- **Compiler Toolchain:** **Aiken `v1.1.22+39d6b04`** (`plutusVersion: v3`, `Apache-2.0`), built with `aiken build --trace-level silent`.
- **On-Chain Scope (`22` Unique Compiled Plutus V3 Validators across `3` Isolated Projects, `758` Aiken Unit/Property Checks):**
  1. **Core CVS-3 (`contracts/`, `18` validators / `54` handlers / `705` checks):**
     - Guards & Policies: `vault_mint`, `state_guard`, `config_guard`, `request_guard`, `claim_script`, `metadata_guard`, `cip113_issuance`, `factory.factory_mint`, `factory.registry_guard`.
     - Core Logic Modules: `sync_logic`, `batch_logic`, `admin_logic`, `lifecycle_logic`.
     - Managed Vaults & Valuation v1: `managed_logic`, `pull_oracle_valuation`, `cvs_vault_pricer`.
     - Tier-2 Pro-Rata Epochs: `epoch_logic`, `epoch_batch_logic`.
  2. **Liqwid V2 `qToken` Reference Adapter (`adapters/liqwid/contracts/`, `2` validators / `6` handlers / `31` checks):**
     - `liqwid_adapter` (custody & withdraw-zero adapter pinned to `expected_managed_logic`), `liqwid_valuation` (Mode 1 `AssetPrice` + `PortfolioNAV`).
  3. **SundaeSwap V4 Tier-2 `PositionSlot` Reference Adapter (`adapters/sundaeswap-v4/contracts/`, `2` validators / `8` handlers / `22` checks):**
     - `sundaeswap_v4_adapter` (multi-purpose `withdraw`/`mint`/`spend`/`publish` Slot Beacon NFT adapter covering all 8 Buy/Sell/Cancel/Repost/Liquidate flows + permissionless post-deadline recovery), `sundaeswap_v4_valuation` (orientation-safe single-band CLMM Mode 1 `AssetPrice` + cumulative multi-slot `PortfolioNAV`).
- **Off-Chain Scope (`10` Workspace Packages: `9` Publishable + `1` Private UPLC Harness):**
  - Browser/Edge SDKs (zero server-only Node APIs): `@cvs/core` & `@cvs/client` (pure zero-WASM TypeScript), `@cvs/schemas` (UPLC parameterization via `@lucid-evolution/uplc` WASM), and `@cvs/tx` (`@laceio/cardano/core` Conway CBOR + 13-check pre-signing verifier).
  - Node 24 Daemons & Deployment CLI: `@cvs/indexer` (`cvs-indexer`), `@cvs/keeper` (`cvs-keeper`), `@cvs/deploy` (`cvs-deploy`).
  - Isolated Adapter SDKs: `@cvs/adapter-liqwid`, `@cvs/adapter-sundaeswap-v4`.
  - Private Verification Harness: `@cvs/testing` (`private: true`).

---

## 2. Deterministic Blueprint Integrity Table

All blueprints below are reproducible byte-for-byte with `aiken build --trace-level silent` under Aiken `v1.1.22` and fit strictly below Cardano's `16,384 B` transaction size ceiling (and CI's `< 16,000 B` gate).

### 2.1 Core CVS-3 (`contracts/plutus.json`)

- **Raw File SHA-256 (`shasum -a 256 contracts/plutus.json`):** `849aa61c74b45beb293bd09d7d86f6cb6fbd7a14f527a44db51bfa945b29a495`
- **Canonical `blueprintHash` (`@cvs/deploy` `computeBlueprintHash()`, sorted-key minified JSON):** `21277b547db72786fed502b3ad99a78d7b8e0ea87d6fc1d4127dedb8cbb133ba` (differs from the raw-file SHA-256 because `@cvs/deploy` canonicalizes JSON key ordering and strips pretty-print whitespace before hashing).
- **Validators:** `18` (`54` handlers) | **Aiken Checks:** `705`

| Validator | Params | Handlers | Silent Size | Script Hash (Unparameterized) |
|---|---:|---|---:|---|
| `admin_logic.admin_logic` | 0 | `withdraw, publish, else` | `14,688 B` | `5bc0eb9a3b7dded6c3e0932fe8ccce9f1f37b0894e21725756cb0c4a` |
| `batch_logic.batch_logic` | 0 | `withdraw, publish, else` | `15,416 B` | `a8a490f9541a07327d02b1df02893d9b7d093dd1c4a99f68b9f69b54` |
| `cip113_issuance.cip113_issuance` | 1 | `withdraw, publish, else` | `1,142 B` | `205b3e7305780dc8857930cdf21e7b0919c29ccd04168d7c6049af3a` |
| `claim_script.claim_script` | 0 | `spend, withdraw, publish, else` | `3,997 B` | `a545f2d03e5296002762114eaaad370a6ab24125fd00fca9022f8213` |
| `config_guard.config_guard` | 0 | `spend, withdraw, publish, else` | `13,679 B` | `e1760d44aea4f2e4b1e5489916556b8d7f95772cd4781657bd2d9198` |
| `cvs_vault_pricer.cvs_vault_pricer` | 0 | `withdraw, publish, else` | `10,110 B` | `3fd188e5ac8eb6197c1209ea808a1a3bf2535ad24ba55b35064e6dd8` |
| `epoch_batch_logic.epoch_batch_logic` | 0 | `withdraw, publish, else` | `14,992 B` | `cd2d1c309f94874100afa76e0ee3215356358af521de6b2ea883e6dc` |
| `epoch_logic.epoch_logic` | 0 | `withdraw, publish, else` | `12,363 B` | `58584d0448409c207b21231906546c221ed8b53e1074b590f5a72af0` |
| `factory.factory_mint` | 2 | `mint, else` | `4,423 B` | `af49b37fc517e684aa81ab1fda1f4c8258e3ae59b69be947ff8c452b` |
| `factory.registry_guard` | 0 | `spend, else` | `3,132 B` | `163c356b360e3fc67cce6e0edf8044ef399d54837acae8b505f2b769` |
| `lifecycle_logic.lifecycle_logic` | 0 | `withdraw, publish, else` | `13,185 B` | `2005fcc5b04f3341911e3b535a528ce41515b1449e3be8eabd64cff5` |
| `managed_logic.managed_logic` | 0 | `withdraw, publish, else` | `15,406 B` | `59e537d4ca359573398cab205e4e501d80b14b20555ff486ad95827b` |
| `metadata_guard.metadata_guard` | 0 | `spend, else` | `4,642 B` | `c93b575c97112510173b18019c389fcba0e4866b4a80d47d5191e318` |
| `pull_oracle_valuation.pull_oracle_valuation` | 2 | `withdraw, publish, else` | `2,746 B` | `5670ee9406413454d1661c71951fd5aa65cfbb2be33d1137e85370b6` |
| `request_guard.request_guard` | 0 | `spend, withdraw, publish, else` | `6,923 B` | `03a7387455ba408278ae842e57f927944892492635b3b4024ed00052` |
| `state_guard.state_guard` | 0 | `spend, else` | `2,146 B` | `dc412c4a049d645300322c8dc4448bcc1da9be9478b9fb73b30aa973` |
| `sync_logic.sync_logic` | 0 | `withdraw, publish, else` | `11,427 B` | `1a610c5dc96607487c111abe90cef380e7dbe9819cb5edf52f27b7ac` |
| `vault_mint.vault_mint` | 1 | `mint, withdraw, publish, else` | `2,474 B` | `a0c146eeaccc4229dab4a1e1b7d1101b4d573593f2ef3e0a3829d792` |

### 2.2 Liqwid V2 Reference Adapter (`adapters/liqwid/contracts/plutus.json`)

- **Raw File SHA-256:** `65318ae632648e9436bf2f04c46d8ee120322025a1cb08b9f793f334ad3f2436`
- **Validators:** `2` (`6` handlers) | **Aiken Checks:** `31`

| Validator | Params | Handlers | Silent Size | Script Hash (Unparameterized) |
|---|---:|---|---:|---|
| `liqwid_adapter.liqwid_adapter` | 2 | `withdraw, publish, else` | `5,183 B` | `1257ae0083854066ed7ec78fb23fe5753455239492b62319bc7ce3c1` |
| `liqwid_valuation.liqwid_valuation` | 1 | `withdraw, publish, else` | `4,860 B` | `0ebb866a12ca764ff48281e783193d7c6cbfe45e0e68e9c1e9197fa0` |

### 2.3 SundaeSwap V4 Reference Adapter (`adapters/sundaeswap-v4/contracts/plutus.json`)

- **Raw File SHA-256:** `afa03df9d38b4348755e3075a22d489f8ec3a40042bc457de9f2d4f04fc854c5`
- **Validators:** `2` (`8` handlers) | **Aiken Checks:** `22`

| Validator | Params | Handlers | Silent Size | Script Hash (Unparameterized) |
|---|---:|---|---:|---|
| `sundaeswap_v4_adapter.sundaeswap_v4_adapter` | 2 | `withdraw, mint, spend, publish, else` | `9,963 B` | `10b552557c6efb783f49ec29cf347b98d160e40c5ad522fb349beb40` |
| `sundaeswap_v4_valuation.sundaeswap_v4_valuation` | 1 | `withdraw, publish, else` | `11,093 B` | `90e932bc52f673c25b6bbb633127502f02190f332721b25754984fc0` |

---

## 3. Worst-Case ExUnits Budgets & Batch Caps

See [contracts/BUDGETS.md](../contracts/BUDGETS.md) for full real-UPLC (`aiken tx simulate`) per-transaction memory and CPU measurements against Cardano mainnet limits (`14,000,000` mem / `10,000,000,000` steps):

- **Reference-Script Headroom:** Largest validator is `batch_logic.ak` (`15,416 B`, leaving `661 B` Base+Base / `717 B` Enterprise tx-size headroom under `16,384 B`); second largest is `managed_logic.ak` (`15,406 B`), third is `epoch_batch_logic.ak` (`14,992 B`).
- **Safe Batch Caps:** CIP-68 Tier-1/Tier-2 max safe batch is `12` / `10` requests respectively (recommended operational cap `8–10` Tier-1, `6–8` Tier-2); CIP-113 programmable share batches should be capped at `3–4` Tier-1 / `2–3` Tier-2 requests per transaction due to companion programmable-logic overhead.

---

## 4. Trust Boundaries & Critical Invariants Checklist

Auditors should pay highest attention to the following cross-validator and off-chain boundaries:

1. **Beacon & Policy Authenticity (`vault_mint`, `config_guard`, `state_guard`, `request_guard`, `claim_script`):**
   - Exactly one `STATE` NFT and one `CONFIG` NFT exist per `vault_id` (genesis seed UTxO consumed once via `vault_mint(seed)`).
   - Every `spend` guard delegates strictly to the vault's configured withdraw-zero module hashes from the authentic `CONFIG` UTxO (`vault_id` policy check + datum magic/version tag check).
2. **Withdraw-Zero Module & Adapter Pinning (`managed_logic`, `liqwid_adapter`, `sundaeswap_v4_adapter`):**
   - `managed_logic` enforces `strategy_nonce` monotonic increment, `PositionSlot` custody preservation, per-share virtual NAV circuit breaker, and authorized curator `RoleAuth`.
   - Both protocol adapters pin `expected_managed_logic` at compile-time parameterization so an adapter's withdraw-zero/spend/mint handlers cannot be invoked outside a legitimate `managed_logic` transaction (except explicitly bounded permissionless post-deadline recovery / liquidation paths).
3. **Accounting, Rounding & Solvency (`lib/cvs/math.ak`, `sync_logic`, `batch_logic`, `epoch_logic`, `epoch_batch_logic`):**
   - Virtual-offset ERC-4626 rounding always favors the vault (deposits/mints round against user; withdrawals/redemptions round against user).
   - `LockEpochReady` enforces fee-protected solvency (`owed_fees_post + g <= idle_assets`) and Mode 1/3 valuation freshness + `strategy_nonce` binding.
   - `epoch_batch_logic` enforces exact pro-rata scaling (`floor(requested * fill_num / fill_den)`) and preserves remainder UTxOs (including CIP-113 4-output escrow splits).
4. **Valuation v1 Freshness & External Dependency Invalidation (`pull_oracle_valuation`, `cvs_vault_pricer`, `@cvs/indexer`):**
   - Mode 2/3 **Valuation v1** (`ValuationEnvelope`) preimages are domain-separated (`CVS/NAV/EXT/v3\0` and `CVS/NAV/EPOCH/v3\0`, bound to `terms.network_domain` derived with `CVS/NET/v3\0`), bound to `vault_id`, `strategy_nonce`, `valid_from`/`valid_to`, and threshold Ed25519 committee keys.
   - `@cvs/indexer` tracks `nav_snapshot_deps` and `spent_nav_dep_utxos` rollback-safely so any external UTxO movement immediately invalidates cached snapshots.
   - `sundaeswap_v4_valuation` enforces orientation-safe CLMM math, cumulative multi-slot liquidation impact capped by reserves, `band_config_hash`/`fee_config_hash` pinning, and `uqty_max` cumulative overflow protection.
5. **Permissionless Liveness & Anti-Deadlock Guarantees:**
   - `request_guard`: permissionless post-deadline expiry recovery (`ExpiryRefund` + CIP-113 escrow recovery).
   - `managed_logic` (`CheckpointNAV`): permissionless circuit-breaker (`Healthy -> Impaired`) and insolvency (`-> Insolvent`) downgrades when live virtual NAV breaches configured bounds or turns non-positive, alongside `admin_logic` (`InsolventWipeoutRedeem`) for permissionless oracle-free cash redemptions once `Insolvent`.
   - `epoch_logic`: permissionless `AbortEpoch` anti-deadlock path when an epoch exceeds its realization deadline.
   - `sundaeswap_v4_adapter`: permissionless post-deadline order cancellation/recovery (Flow 7) and `Impaired`/`Closing` Buy-receipt liquidation (Flow 7b), resilient to filler dust and `reference_script` attachment DoS.
6. **Pre-Signing Client & Keeper Protection (`@cvs/tx` `verifier.ts`, `@cvs/keeper`):**
   - All wallet and keeper builders pass through the 13-check Conway CBOR pre-signing verifier (`verifyWalletEffects`) and cryptographic post-signing witness binding (`verifySignedWitnessBinding`).
   - Browser/edge SDKs (`@cvs/core`, `@cvs/schemas`, `@cvs/client`, `@cvs/tx`) contain zero server-only Node.js built-ins (enforced in CI by Biome `noNodejsModules` and `tsconfig.build.json` `"types": []`). `@cvs/core` and `@cvs/client` are pure zero-WASM TypeScript; `@cvs/schemas` uses `@lucid-evolution/uplc` WASM for blueprint parameterization, and `@cvs/tx` builds on `@cvs/schemas` and `@laceio/cardano/core`.

---

## 5. Reproducible Verification Commands

Run all commands from the repository root with **Node.js 24 LTS** and **Aiken `v1.1.22`**:

```bash
# 1. Install pinned dependencies without executing package lifecycle scripts
npm ci --ignore-scripts --no-audit --no-fund

# 2. Verify all 3 Plutus V3 projects (758 checks) + zero blueprint drift
aiken check contracts && aiken build --trace-level silent contracts
aiken check adapters/liqwid/contracts && aiken build --trace-level silent adapters/liqwid/contracts
aiken check adapters/sundaeswap-v4/contracts && aiken build --trace-level silent adapters/sundaeswap-v4/contracts
git diff --exit-code contracts/plutus.json adapters/liqwid/contracts/plutus.json adapters/sundaeswap-v4/contracts/plutus.json

# 3. Verify SHA-256 hashes match Section 2
shasum -a 256 contracts/plutus.json adapters/liqwid/contracts/plutus.json adapters/sundaeswap-v4/contracts/plutus.json

# 4. Build, typecheck, Biome lint, and run dual-mode test suites (compiled dist/ + dev src/)
npm run build && npm run build:adapters
npm run typecheck && npm run typecheck:adapters
npm run lint && npm run lint:adapters
npm run test:dist && npm test
npm run test:adapters:dist && npm run test:adapters

# 5. Verify all 9 publishable npm tarballs (npm pack + publint --strict + attw --profile esm-only)
npm run verify:publish
```

Optional PostgreSQL integration verification (in addition to in-process `@electric-sql/pglite` tests that always run):
```bash
CVS_TEST_POSTGRES_URL="postgres://postgres:cvs_ci_password@127.0.0.1:5432/cvs_test" npm test
```
