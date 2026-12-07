# Cardano Vault Standard (CVS-3) — Greenfield Specification & Implementation

A clean-slate, Cardano-native vault standard unifying **synchronous (ERC-4626)**, **asynchronous (ERC-7540)**, **hybrid**, and **managed strategy** vaults on Plutus V3.

---

## Architecture Highlights

- **Modular Plutus V3 Withdraw-Zero Topology:** Thin, unparameterized global spend guards (`state`, `request`, `config`, `metadata`), merged multi-purpose `claim_script` (`spend` + `withdraw`), and shared global withdraw-zero logic modules (`admin_logic` required on all vaults — handling genesis init, maintenance, governance, wipeout, recapitalization, and closure — plus optional `sync`, `batch`, `managed`, `epoch`), paired with a tiny per-vault identity mint policy (`< 1.2 KB`, also serving as CIP-113 companion custody stake credential). `StateDatum` uses compact typed `Option` blocks (`pause`, `fees`, `managed`, `epoch`) so simple vaults stay lean while keeping invalid cross-field states unrepresentable. Every vault shares global reference scripts and stays well below Cardano's 16,384 B transaction size limit.
- **Per-Protocol / Curator Factory & Registry Blueprint:** Open, non-monopolistic factory/registry standard enabling $O(1)$ vault discovery from any chain tip and cryptographic verification of approved module sets.
- **Unified Valuation v2 (3 Composable Modes):**
  1. **Deterministic On-Chain Valuation v2** (`AssetPrice` & `PortfolioNAV` withdraw-zero, single-pass consumer decode, supporting Vault-of-Vaults),
  2. **Pull-Oracle Signed External NAV** (`strategy_nonce`-bound external deployed valuation for 1-tx sync composability without concurrent deposit races), and
  3. **Epoch-Gated Attested NAV** (async 7540 settlement boundaries for illiquid or slow-moving strategies).
- **First-Class Cardano Standards:** **CIP-68 `(100)`/`(333)`** share tokens by default, optional **CIP-25** metadata, optional **CIP-113** programmable share profile, and unconditional compatibility with **CIP-113 underlying assets** and **ADA staking** on vault state.
- **Standardized Core Economics:** Virtual-offset ERC-4626 rounding, entry/exit bps, time-based management fee, high-water-mark performance fee, signed equity with health states (`Healthy` / `Impaired` / `Insolvent` / `Closing`), lean full-fill async batching, and opt-in pro-rata epoch realization.

---

## Specification Suite (`specs/`)

| Document | Scope |
|---|---|
| [CVS-CORE.md](./specs/CVS-CORE.md) | Core accounting kernel, 128-bit integer bounds, fee crystallization, `Credential`/`RoleAuth` governance, ADA staking, signed equity & insolvency/closure state machine, and Plutus V3 withdraw-zero script topology. |
| [CVS-SYNC.md](./specs/CVS-SYNC.md) | ERC-4626 synchronous `Deposit`/`Mint`/`Withdraw`/`Redeem`, hybrid-mode lifecycle rules, `max*` bounds, and 1-tx Valuation v2 composition. |
| [CVS-ASYNC.md](./specs/CVS-ASYNC.md) | ERC-7540 opaque-body `Request` & recovery, lean full-fill `Batch` settlement, $O(N)$ `FundedClaim` & `DirectDelivery`, and opt-in Pro-Rata Epoch Realization. |
| [CVS-MANAGED.md](./specs/CVS-MANAGED.md) | Hybrid custody, `strategy_nonce`, curator `Allocate`/`Unwind`/`Harvest`/`Rebalance`, Unified Valuation v2 (all 3 modes), Vault-of-Vaults, and protocol adapter contracts. |
| [CVS-ECOSYSTEM.md](./specs/CVS-ECOSYSTEM.md) | Per-curator Factory & Registry blueprint, CIP-68 / CIP-25 / CIP-113 integration, Blaze-backed `@cvs/tx` & generalized Wallet-Effects verifier, and DB-backed `@cvs/indexer` OpenAPI `v1`. |
| [vectors/wire.cddl](./specs/vectors/wire.cddl) | Single-source-of-truth CDDL for all `CVS-WIRE-3` datums, redeemers, and `ValuationEnvelope` v2. |
| [vectors/schema.json](./specs/vectors/schema.json) | Canonical JSON Schema strictly synchronized with `wire.cddl`. |
| [vectors/math-vectors.json](./specs/vectors/math-vectors.json) | Machine-verified exact BigInt test vectors for rounding, fees, managed NAV, insolvency, and pro-rata epochs. |

---

## Roadmap

- **Phase 0 (Current):** Complete, cross-checked 5-part specification + canonical wire schemas & verified math vectors.
- **Phase 1:** Aiken Plutus V3 core (`contracts/core`, `factory`, `vault-guards`, `logic-sync`, `logic-async`, `cip113`).
- **Phase 2:** Managed accounting & Valuation v2 (`logic-managed`, `logic-epoch`, plus first end-to-end Preview adapter).
- **Phase 3:** Publishable ESM TypeScript SDK (`@cvs/core`, `@cvs/schemas`, `@cvs/tx` with Blaze adapter, `@cvs/client`, `@cvs/keeper`) + DB-backed `@cvs/indexer` (SQLite/PostgreSQL, `k = 2160` rollback undo log).
