# CVS-3 Isolated Protocol Reference Adapters

This directory contains protocol-specific **ManagedVault** strategy adapters and **Mode 1 deterministic on-chain valuation providers** for **Cardano Tokenized Vault Standard (`CVS-WIRE-3`)**.

Per [`specs/CVS-ECOSYSTEM.md`](../specs/CVS-ECOSYSTEM.md) and [`specs/CVS-MANAGED.md`](../specs/CVS-MANAGED.md), every adapter lives in its own isolated workspace package and Aiken project so that core `contracts/` and `@cvs/{core,schemas,client,tx,indexer,keeper,deploy}` remain strictly protocol-agnostic.

## Included Reference Adapters

| Package | Path | Aiken Project (`--trace-level silent`) | Scope |
|---|---|---|---|
| **`@cvs/adapter-liqwid`** | [`adapters/liqwid/`](./liqwid/README.md) | `2` validators (`31` checks): `liqwid_adapter.ak` (`5,183 B`), `liqwid_valuation.ak` (`4,860 B`) | Tier-1 `qToken` lending market adapter (`Allocate`/`Unwind` atomic Plutus V2 + V3 co-execution), official v6 registry verification, and Mode 1 `AssetPrice` + `PortfolioNAV` valuation. |
| **`@cvs/adapter-sundaeswap-v4`** | [`adapters/sundaeswap-v4/`](./sundaeswap-v4/README.md) | `2` validators (`22` checks): `sundaeswap_v4_adapter.ak` (`9,963 B`), `sundaeswap_v4_valuation.ak` (`11,093 B`) | Tier-2 `PositionSlot` CLMM order lifecycle adapter (all 8 Buy/Sell/Cancel/Repost/Liquidate flows + permissionless post-deadline recovery) and Mode 1 orientation-safe CLMM `AssetPrice` + multi-slot `PortfolioNAV` valuation. |

## Verification Commands

Run from the repository root:

```bash
# Aiken unit/property checks & silent-trace blueprints
aiken check adapters/liqwid/contracts
aiken build --trace-level silent adapters/liqwid/contracts
aiken check adapters/sundaeswap-v4/contracts
aiken build --trace-level silent adapters/sundaeswap-v4/contracts

# TypeScript build, typecheck, lint & dual-mode test suites (dist/ and src/)
npm run build
npm run build:adapters
npm run typecheck:adapters
npm run lint:adapters
npm run test:adapters:dist
npm run test:adapters
```

## License

Apache-2.0 — see [LICENSE](../LICENSE).
