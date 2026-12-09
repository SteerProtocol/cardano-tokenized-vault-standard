# `@cvs/adapter-liqwid` — Isolated CVS-3 Liqwid V2 `qToken` Reference Adapter

Zero-leakage Tier-1 strategy adapter and Mode 1 deterministic valuation provider connecting any CVS-3 `ManagedVault` to **Liqwid V2 `qToken` lending markets** (`qADA`, `qUSDM`, `qUSDC`, etc.) in a single atomic Conway transaction.

## Architecture & Zero-Leakage Guarantee

- **Strict Isolation (`CVS-ECOSYSTEM.md §7`):** All Liqwid-specific Plutus V3 Aiken validators (`contracts/`), pure-TS datum codecs, official v6 registry verification, GraphQL advisory reader, and ManagedVault tx builders live exclusively inside `greenfield/adapters/liqwid/`. Neither `greenfield/contracts/` nor `greenfield/packages/` contains any Liqwid-specific code or dependencies.
- **Acyclic Market Parameterization:** `liqwid_adapter.ak` is parameterized by `(LiqwidMarketConfig, expected_managed_logic)` and `liqwid_valuation.ak` by `LiqwidMarketConfig` (never `vault_id`), so a single deployed reference script pair serves every CVS-3 `ManagedVault` allocating into that Liqwid market while binding `liqwid_adapter` 1-to-1 to the canonical global `managed_logic`.
- **Atomic Plutus V2 + V3 Co-Execution:**
  - `buildLiqwidAllocateTx` composes directly over `@cvs/tx`'s `buildAllocateTx`, executing CVS-3 Plutus V3 (`state_guard` + `managed_logic` + `liqwid_adapter`) alongside Liqwid's live Plutus V2 (`Action` spend + `QToken` mint) in **one Conway transaction**.
  - `buildLiqwidUnwindTx` composes directly over `@cvs/tx`'s `buildUnwindTx`, executing CVS-3 Plutus V3 (`state_guard` + `managed_logic` + `liqwid_adapter`) alongside Liqwid's live Plutus V2 (`Action` spend + `QToken` burn) in **one Conway transaction**.
  - `liqwid_valuation.ak` prices both `AssetPrice` (`ConvertToShares`, `ConvertToAssets`, `PreviewRedeem`) and Mode 1 `PortfolioNAV(OnChainSnapshot(state_ref))` directly from Liqwid's on-chain `MarketState` + `MarketParams` reference inputs, enforcing strict token exhaustiveness on `StateDatum` (rejecting any unpriced stray token).

## Liqwid V2 Operational Constraints

1. **`MarketParams[1]` (`minValue`) Floor:** Every continuing Liqwid `Action` UTxO MUST retain `>= minValue` of the market's underlying asset (e.g., `81_000_000` lovelace = 81 ADA on Mainnet).
   - Use `selectActionUtxoForRedeem` to pick a continuing `Action` UTxO with headroom above `minValue`; throws `LiqwidInsufficientLiquidityError` when 100% utilized.
   - Use `planLiqwidFullUnwind` to automatically select a `"direct"` 1-tx unwind, a `"partial-unwind"`, or an explicit `"top-up-then-unwind"` plan when `minValue` blocks a full single-step drain.
2. **`MarketParams[3]` (`maxBatchTime`) Freshness Window:** Both Liqwid's Plutus V2 `QToken` script and CVS-3's Plutus V3 `liqwid_adapter` / `liqwid_valuation` enforce `tx_upper <= MarketState[8] (last_batch_ms) + MarketParams[3] (max_batch_ms)`. All builders automatically cap `ttl` to `<= lastBatchMs + maxBatchMs`.
3. **Official v6 Registry Verification:** `fetchLiqwidRegistry` / `parseLiqwidRegistry` normalize both single-CBOR and double-CBOR Plutus V2 scripts (`normalizePlutusV2CborHex`) and fail closed (`LiqwidRegistryVerificationError`) if `hashPlutusV2Script(normalized) !== entry.scriptHash`.
4. **Advisory GraphQL Only:** `fetchLiqwidMarketMetadata` is explicitly tagged `advisoryOnly: true` for off-chain discovery and UI telemetry; it never bypasses on-chain `MarketState` / `MarketParams` datum verification.

## Mainnet / Preview / Yaci DevKit Runbook

1. **Fetch & Verify Liqwid Scripts:**
   - Mainnet: `await fetchLiqwidRegistry()` (`https://public.liqwid.finance/v6/registry.json`) and `extractLiqwidMarketScripts(registry, "ADA")`.
   - Preview / Yaci DevKit: supply your Preview or local Yaci DevKit registry JSON to `parseLiqwidRegistry(...)` and publish the normalized Plutus V2 `Action` and `QToken` reference scripts.
2. **Instantiate Parameterized CVS-3 Plutus V3 Validators:**
   - `const bp = await loadDefaultLiqwidBlueprint();` (or `loadLiqwidBlueprint(plutusJson)` in browsers).
   - `const { adapter, valuation } = applyLiqwidScripts(bp, marketConfig, managedLogicHash);`
   - Publish `adapter` and `valuation` as Plutus V3 reference scripts and register their withdraw-zero staking credentials once per market.
3. **Configure ManagedVault:**
   - Include `adapter.hash` in `AccountingProfile::ManagedVault.allowedAdapters` and set `valuationValidator = valuation.hash`.
4. **Operate:**
   - Read live `MarketState`, `MarketParams`, and `Action` UTxOs on-chain (`decodeLiqwidMarketState`, `decodeLiqwidMarketParams`, `decodeLiqwidActionDatum`).
   - Run `buildLiqwidAllocateTx`, `buildLiqwidMode1ValuationEnvelope` (for `Sync` / `CheckpointNAV`), and `buildLiqwidUnwindTx`.

## Verification Commands

```bash
npm --prefix greenfield run build:adapters
npm --prefix greenfield run typecheck:adapters
npm --prefix greenfield run lint:adapters
npm --prefix greenfield run test:adapters
npm --prefix greenfield run test:adapters:dist
```
