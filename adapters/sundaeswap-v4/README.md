# `@cvs/adapter-sundaeswap-v4` — Isolated CVS-3 SundaeSwap V4 Reference Adapter

Isolated Plutus V3 Tier-2 `PositionSlot` strategy adapter and Mode 1 CLMM valuation provider for **SundaeSwap V4** on Cardano, keeping `contracts/plutus.json` and the core browser/edge SDKs completely protocol-agnostic (see [`CVS-MANAGED.md`](../../specs/CVS-MANAGED.md) and [`CVS-ECOSYSTEM.md`](../../specs/CVS-ECOSYSTEM.md)).

## Runtime Profile & Bundler Notes

- **Environment:** Node.js `>= 24.0.0` (ESM-only, `"sideEffects": false`). Uses `@cvs/core`, `@cvs/schemas` (`@lucid-evolution/uplc` WASM for UPLC blueprint parameterization), and `@cvs/tx` (`@laceio/cardano/core` Conway CBOR).
- **Bundled Blueprint:** Ships compiled silent-trace Plutus V3 `contracts/plutus.json` (`sundaeswap_v4_adapter.ak` `9,963 B`, `sundaeswap_v4_valuation.ak` `11,093 B`, `22` Aiken checks). In browser/edge bundlers, pass imported `plutus.json` to the blueprint loader and enable standard WASM + Node polyfill bundling (`asyncWebAssembly` in Next.js, `vite-plugin-wasm` + `vite-plugin-node-polyfills` in Vite, or `nodejs_compat` in Cloudflare Workers).

## Install

```bash
npm install @cvs/adapter-sundaeswap-v4 @cvs/tx @cvs/schemas @cvs/core
```

## Architecture

### 1. Multi-Purpose Plutus V3 Adapter (`sundaeswap_v4_adapter.ak`, `9,963 B` silent-trace)
Parameterized strictly by `(SundaeV4Config, expected_managed_logic)` (never `vault_id`), a single script hash `H_adapter` simultaneously acts as:
- **CVS-3 `adapter_hash`** (`Withdraw(Script(H_adapter)) == 0`), pinned to `expected_managed_logic`
- **SundaeSwap V4 `BasicOrder.owner`** (`MultisigScript.Script(H_adapter)` = `Constr 6 [H_adapter]`), natively authorizing SundaeSwap V4 `order.spend` Cancel (`Constr 0 []`) with zero extra withdrawals
- **Slot Beacon NFT policy** `(H_adapter, slot_id)` where `slot_id = blake2b_256(cbor(state_in.output_reference))`
- **Scoop Receipt Escrow Guard** at `Address(Script(H_adapter), None)` receiving scooped proceeds + forwarded beacon NFT + normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5 / `#6.126`), resilient against permissionless filler dust/`reference_script` griefing

| Flow | CVS-3 Action | Health States | Auth | What Happens |
|---|---|---|---|---|
| **1. Buy Hop 1** | `Allocate` | `Healthy` | Manager | Locks `underlying` at SundaeSwap V4 `order.spend` + mints `+1 (H_adapter, slot_id)` |
| **2. Buy Hop 2a** | `Rebalance(Some(sid), None)` | `Healthy` | Manager | Spends scooped Buy receipt at `Script(H_adapter)`, burns `-1`, credits `target_asset` to `StateDatum` |
| **3. Buy Hop 2b** | `Unwind(ret, Some(sid), None)` | All 4 | Manager **or permissionless post-deadline** | Cancels unscooped Buy order at `order.spend` (`Constr 0 []`), burns `-1`, returns `>= offered` to `StateDatum.idleAssets` |
| **4. Sell Hop 1** | `Unwind(0, None, Some(slot))` | All 4 | Manager | Debits `target_asset` from `StateDatum` -> Sell `BasicOrder` at `order.spend`, mints `+1` |
| **5. Sell Hop 2a** | `Unwind(ret, Some(sid), None)` | All 4 | Manager **or permissionless post-deadline** | Sweeps scooped Sell receipt (`>= minOut`) into `StateDatum.idleAssets`, burns `-1` |
| **6. Sell Hop 2b** | `Rebalance(Some(sid), None)` | `Healthy` | Manager | Cancels unscooped Sell order (`Constr 0 []`), burns `-1`, returns `target_asset` to `StateDatum` |
| **7a. Sell Hop 2c** | `Unwind(0, Some(old), Some(new))` | All 4 | Manager | Cancels unscooped Sell order (`Constr 0 []`) & atomically re-posts with strictly lower `minOut` (`Impaired`/`Closing` recovery) |
| **7b. Buy Receipt Liquidation** | `Unwind(0, Some(old), Some(new))` | All 4 | Manager | Consumes scooped Buy receipt & atomically posts Sell order (`minOut < old.offeredQty`) — prevents lockups in `Impaired`/`Insolvent`/`Closing` |

### 2. Mode 1 CLMM Valuation Provider (`sundaeswap_v4_valuation.ak`, `11,093 B` silent-trace)
Authenticates a SundaeSwap V4 single-band CLMM `Pool` reference input (Pool NFT `000de140 + pool_id`, action `100` enabled, both `band_config_hash` & `fee_config_hash` commitments, canonical `(res0, res1)` orientation, physical reserves >= datum balances) and emits both:
- **`AssetPrice` (Tag 0):** Orientation-safe `ConvertToShares`, `ConvertToAssets`, `PreviewRedeem`
- **`PortfolioNAV` (Tag 1, `OnChainSnapshot`):** Exhaustively prices `idle_assets` + Tier-1 `target_asset` + **all 4 active Tier-2 `PositionSlot` states** via each slot's `(adapter_hash, slot_id)` beacon reference input using **cumulative CLMM price impact** (caps liquidation at physical reserve and prevents multi-slot splitting inflation).

## Preview & PV11 Notes

- **Real Preview `order.spend` (`8a7ecdaf...`):** Does not use PV11 builtin `#88` (`dropList`), so **real Preview `order.spend` Cancel co-executes natively inside `aiken v1.1.22` `aiken tx simulate`** alongside CVS-3 `managed_logic` + `state_guard` + `sundaeswap_v4_adapter`.
- **Full 7-Script Preview Pool Scoop:** SundaeSwap V4's pool action-100 modules (`concentrated_liquidity`, `fee_split`, `fairness`) use PV11 `dropList` (builtin `#88`). On Preview testnet, public SundaeSwap V4 scoopers fill orders asynchronously; for local full-scoop simulation, use a PV11 node (e.g. Yaci DevKit PV11 / Cardano node `11.2.2` + Aiken `>= 1.1.24`).

## Verification Commands

```bash
# Aiken checks + silent-trace build (22 checks)
aiken check adapters/sundaeswap-v4/contracts
aiken build --trace-level silent adapters/sundaeswap-v4/contracts

# Build, typecheck, lint & run all adapter tests (dist/ and src/)
npm run build
npm run build:adapters
npm run typecheck:adapters
npm run lint:adapters
npm run test:adapters:dist
npm run test:adapters
```

## License

Apache-2.0 — see [LICENSE](./LICENSE).
