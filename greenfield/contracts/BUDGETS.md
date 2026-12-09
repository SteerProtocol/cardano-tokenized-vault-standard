# CVS-3 Plutus V3 Script-Size & ExUnits Budget Report (`V1` + `V2` + `M6 ManagedVault`)

Measured against compiled **silent-trace** Plutus V3 UPLC (`greenfield/contracts/plutus.json`, built with `aiken v1.1.22+39d6b04`, `--trace-level silent`) using native `aiken tx simulate` (Conway PV10 CEK machine & mainnet cost models) via [`@cvs/testing`](../packages/testing/src/aiken-evaluator.ts), [`uplc-e2e.test.ts`](../packages/testing/test/uplc-e2e.test.ts), and [`managed-uplc-e2e.test.ts`](../packages/testing/test/managed-uplc-e2e.test.ts).

**Cardano Mainnet Conway Protocol Limits:**
- Max transaction size: **`16,384 B`**
- Max transaction execution memory: **`14,000,000`** (`14M mem`)
- Max transaction execution CPU steps: **`10,000,000,000`** (`10B steps`)

---

## Table 1 — Compiled Silent-Trace Validator Sizes & Reference-Script Publish Headroom (All 16 Validators)

> **Methodology:** `Script Size` is exact single-CBOR-wrapped FLAT UPLC byte length from `plutus.json` (for parameterized templates — `factory.factory_mint`, `pull_oracle_valuation.pull_oracle_valuation`, `vault_mint.vault_mint`, `cip113_issuance.cip113_issuance` — this is the unapplied blueprint template size; applying UPLC parameters adds ~35–140 B depending on parameter payloads, e.g., a 2-of-3 Ed25519 committee on `pull_oracle_valuation`). `Est. Publish Tx` is an exact signed canonical Conway transaction carrying 1 input, 1 Post-Alonzo reference-script output (Base address + `#6.24([3, scriptBytes])`), 1 Base-address change output, and 1 Ed25519 VKey witness (`+307 B` Base+Base overhead; `+279 B` with Enterprise publisher + Base change; `+251–257 B` with Enterprise publisher + Enterprise change). All 13 Milestone 1–4 validator hashes remained **100% unchanged** in Milestone 6.

| Validator (`plutus.json`) | Mode | Params | Script Size (B) | Est. Publish Tx (B) | Headroom vs `16,384 B` | Script Hash (`blake2b_224(0x03 \|\| cbor)`) |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `batch_logic.batch_logic` | Global Ref | 0 | **15,416** | **15,723** | **661 B** (`689 B` Ent.+Base / `717 B` Ent.) | `a8a490f9541a07327d02b1df02893d9b7d093dd1c4a99f68b9f69b54` |
| `managed_logic.managed_logic` | Global Ref | 0 | **15,406** | **15,713** | **671 B** (`721 B` Ent. publish) | `59e537d4ca359573398cab205e4e501d80b14b20555ff486ad95827b` |
| `admin_logic.admin_logic` | Global Ref | 0 | 14,688 | 14,995 | 1,389 B | `5bc0eb9a3b7dded6c3e0932fe8ccce9f1f37b0894e21725756cb0c4a` |
| `config_guard.config_guard` | Global Ref | 0 | 13,679 | 13,986 | 2,398 B | `e1760d44aea4f2e4b1e5489916556b8d7f95772cd4781657bd2d9198` |
| `lifecycle_logic.lifecycle_logic` | Global Ref | 0 | 13,185 | 13,492 | 2,892 B | `2005fcc5b04f3341911e3b535a528ce41515b1449e3be8eabd64cff5` |
| `sync_logic.sync_logic` | Global Ref | 0 | 11,427 | 11,734 | 4,650 B | `1a610c5dc96607487c111abe90cef380e7dbe9819cb5edf52f27b7ac` |
| `cvs_vault_pricer.cvs_vault_pricer` | Global Ref | 0 | 10,110 | 10,417 | 5,967 B (`6,017 B` Ent. publish) | `3fd188e5ac8eb6197c1209ea808a1a3bf2535ad24ba55b35064e6dd8` |
| `request_guard.request_guard` | Global Ref | 0 | 6,923 | 7,230 | 9,154 B | `03a7387455ba408278ae842e57f927944892492635b3b4024ed00052` |
| `metadata_guard.metadata_guard` | Global Ref | 0 | 4,642 | 4,949 | 11,435 B | `c93b575c97112510173b18019c389fcba0e4866b4a80d47d5191e318` |
| `factory.factory_mint` | Parameterized (template) | 2 | 4,423 | 4,730 | 11,654 B | `af49b37fc517e684aa81ab1fda1f4c8258e3ae59b69be947ff8c452b` |
| `claim_script.claim_script` | Global Ref | 0 | 3,997 | 4,304 | 12,080 B | `a545f2d03e5296002762114eaaad370a6ab24125fd00fca9022f8213` |
| `factory.registry_guard` | Global Ref | 0 | 3,132 | 3,439 | 12,945 B | `163c356b360e3fc67cce6e0edf8044ef399d54837acae8b505f2b769` |
| `pull_oracle_valuation.pull_oracle_valuation` | Parameterized (template) | 2 | 2,746 | 3,053 | 13,331 B (`13,381 B` Ent. publish) | `5670ee9406413454d1661c71951fd5aa65cfbb2be33d1137e85370b6` |
| `vault_mint.vault_mint` | Parameterized (template) | 1 | 2,474 | 2,781 | 13,603 B | `a0c146eeaccc4229dab4a1e1b7d1101b4d573593f2ef3e0a3829d792` |
| `state_guard.state_guard` | Global Ref | 0 | 2,146 | 2,453 | 13,931 B | `dc412c4a049d645300322c8dc4448bcc1da9be9478b9fb73b30aa973` |
| `cip113_issuance.cip113_issuance` | Parameterized (template) | 1 | 1,142 | 1,449 | 14,935 B | `205b3e7305780dc8857930cdf21e7b0919c29ccd04168d7c6049af3a` |

> [!NOTE]
> **Milestone 6 Hash Stability & Size Verification:**
> All 13 Milestone 1–4 validator hashes remained **100% unchanged**. The 3 new Level-2 ManagedVault & Valuation v2 validators (`managed_logic.ak` at `15,406 B` / `721 B` Enterprise publish headroom, `cvs_vault_pricer.ak` at `10,110 B` / `6,017 B` headroom, and `pull_oracle_valuation.ak` at `2,746 B` / `13,381 B` headroom) all deploy cleanly as single-transaction Conway reference-script UTxOs well below `16,384 B`.

> [!IMPORTANT]
> **`C3` Architectural Guidance (`batch_logic.ak`):**
> `batch_logic.ak` compiles to **`15,416 B`** silent-trace (`661 B` Base+Base / `689 B` Ent.+Base / `717 B` Ent.+Ent. publish headroom below `16,384 B`). All 13 Milestone 1 validators deploy cleanly on mainnet today, **however `batch_logic.ak` cannot absorb substantial Tier-2 Epoch pro-rata draining logic without either exceeding `16,384 B` or first optimizing shared helper inlining**. For `C3` (Tier-2 Epoch vaults), implement Epoch seal/realize/ready and pro-rata draining inside the dedicated `epoch_logic.ak` module (already reserved in `ModuleSet.epoch_logic`) rather than expanding `batch_logic.ak`.

---

## Table 2 — Measured Real Plutus V3 ExUnits (`aiken tx simulate`)

> **Methodology:** Captured directly from `BENCH_DUMP=1 node --conditions=development --test packages/testing/test/uplc-e2e.test.ts` using global Plutus V3 reference-script UTxOs for all unparameterized modules and witness-attached parameterized scripts (`vault_mint`, `factory_mint`, `cip113_issuance`). `Tx Size (B)` reports the Pass-2 canonical unsigned Conway transaction size with exact measured ExUnits prior to attaching Ed25519 VKey witnesses, `script_data_hash`, and collateral inputs/return (on-chain signed transactions add approximately **+220–350 B** for 1–2 VKey witnesses, `script_data_hash`, and collateral). External CIP-113 `programmable_logic_base`, `programmable_logic_global`, `transfer_validator`, and `sharePolicy` scripts use minimal Plutus V3 stubs (~800 mem / 112K steps each, without external CIP-113 user stake-signer checks); production CIP-113 deployments should add external programmable-token validator overhead on top of the CVS-3 costs below.

### Factory & Vault Genesis

| Operation | Redeemers | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Tx Size (B) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Factory.InitRegistry` | 1 | 262,866 | 1.88% | 89,676,159 | 0.90% | 5,243 | PASS |
| `Factory.UpdateTemplates` | 1 | 491,976 | 3.51% | 167,135,492 | 1.67% | 918 | PASS |
| `Factory.RotateAdmin` | 1 | 399,143 | 2.85% | 139,193,842 | 1.39% | 918 | PASS |
| `Genesis.AdaSyncStandalone` (CIP-68) | 2 | 2,180,349 | 15.57% | 855,159,850 | 8.55% | 4,120 | PASS |
| `Genesis.NativeAssetSync` (CIP-68) | 2 | 2,491,150 | 17.79% | 945,012,937 | 9.45% | 4,220 | PASS |
| `Genesis.Cip68FactoryVault` | 3 | 2,930,918 | 20.94% | 1,103,591,593 | 11.04% | 8,958 | PASS |
| `Genesis.Cip113Sync` (standalone) | 3 | 1,614,671 | 11.53% | 575,932,181 | 5.76% | 4,437 | PASS |
| `Genesis.Cip113FactoryVault` (+ `cip113_issuance`) | 4 | 2,209,963 | 15.79% | 785,034,569 | 7.85% | 9,218 | PASS |
| `Genesis.Cip113BranchB` (CIP-113 asset / CIP-68 share) | 2 | 2,613,726 | 18.67% | 992,941,317 | 9.93% | 4,475 | PASS |
| `Genesis.Cip113BranchC` (ADA asset / CIP-113 share) | 3 | 1,444,634 | 10.32% | 519,804,068 | 5.20% | 4,170 | PASS |

### Synchronous Vault (ERC-4626 — `sync_logic` + `state_guard` + `vault_mint` / `cip113_issuance`)

| Operation | Redeemers | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Tx Size (B) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Sync.Deposit(ADA)` | 3 | 1,305,200 | 9.32% | 454,011,424 | 4.54% | 3,407 | PASS |
| `Sync.Mint(ADA)` | 3 | 1,328,411 | 9.49% | 461,665,654 | 4.62% | 3,336 | PASS |
| `Sync.Withdraw(ADA)` | 3 | 1,324,202 | 9.46% | 455,160,717 | 4.55% | 3,284 | PASS |
| `Sync.Redeem(ADA)` | 3 | 1,329,494 | 9.50% | 460,668,390 | 4.61% | 3,280 | PASS |
| `Sync.Deposit(NativeAsset)` | 3 | 1,402,278 | 10.02% | 477,483,278 | 4.77% | 3,355 | PASS |
| `Sync.Redeem(NativeAsset)` | 3 | 1,412,703 | 10.09% | 473,737,984 | 4.74% | 3,349 | PASS |
| `Sync.Deposit(CIP-113)` | 9 | 2,199,179 | 15.71% | 730,804,032 | 7.31% | 4,054 | PASS |
| `Sync.Mint(CIP-113)` | 9 | 2,235,351 | 15.97% | 740,037,379 | 7.40% | 3,975 | PASS |
| `Sync.Withdraw(CIP-113)` | 9 | 2,232,948 | 15.95% | 738,367,298 | 7.38% | 3,965 | PASS |
| `Sync.Redeem(CIP-113)` | 9 | 2,257,414 | 16.12% | 749,328,711 | 7.49% | 3,961 | PASS |
| `Sync.Deposit(Branch-C)` (ADA / CIP-113 share) | 4 | 1,677,616 | 11.98% | 564,509,493 | 5.65% | 974 | PASS |

### Asynchronous Tier-1 Vault (ERC-7540 — `batch_logic` + `request_guard` + `claim_script` + `state_guard`)

| Operation | Redeemers | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Tx Size (B) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Async.SubmitRequest(ADA)` (pure pubkey) | 0 | 0 | 0.00% | 0 | 0.00% | 304 | PASS |
| `Async.SettleBatch(1, CIP-68)` | 4 | 2,054,259 | 14.67% | 719,838,672 | 7.20% | 3,704 | PASS |
| `Async.SettleBatch(4, mixed Deposit+Redeem)` | 7 | 4,552,663 | 32.52% | 1,605,376,206 | 16.05% | 4,543 | PASS |
| `Async.SettleBatch(8, mixed Deposit+Redeem)` | 11 | 8,464,899 | 60.46% | 3,022,728,981 | 30.23% | 6,642 | PASS |
| `Async.SettleBatch(12, mixed Deposit+Redeem)` | 15 | 13,280,977 | 94.86% | 4,771,160,538 | 47.71% | 8,335 | PASS |
| `Async.SettleBatch(16, mixed Deposit+Redeem)` | 19 | **19,001,167** | **135.72%** | 6,879,156,865 | 68.79% | 10,012 | **OVER 14M MEM** |
| `Async.SettleBatch(1, CIP-113 Branch-A Redeem)` | 11 | 4,319,055 | 30.85% | 1,519,163,637 | 15.19% | 4,316 | PASS |
| `Async.SettleBatch(2, CIP-113 Branch-A)` | 13 | 5,976,559 | 42.69% | 2,167,811,906 | 21.68% | 4,993 | PASS |
| `Async.SettleBatch(4, CIP-113 Branch-A)` | 17 | 9,665,933 | 69.04% | 3,625,470,686 | 36.25% | 6,011 | PASS |
| `Async.SettleBatch(1, CIP-113 Branch-B)` | 10 | 3,777,951 | 26.99% | 1,354,834,592 | 13.55% | 4,374 | PASS |
| `Async.DeliverClaims(1, CIP-68)` | 2 | 431,144 | 3.08% | 144,446,645 | 1.44% | 389 | PASS |
| `Async.DeliverClaims(8, CIP-68)` | 9 | 3,897,265 | 27.84% | 1,397,702,819 | 13.98% | 2,144 | PASS |
| `Async.DeliverClaims(12, CIP-68)` | 13 | 6,640,399 | 47.43% | 2,418,412,499 | 24.18% | 3,160 | PASS |
| `Async.DeliverClaims(16, CIP-68)` | 17 | 9,930,877 | 70.93% | 3,658,406,643 | 36.58% | 4,168 | PASS |
| `Async.DeliverClaims(1, CIP-113)` | 5 | 547,014 | 3.91% | 189,480,817 | 1.89% | 748 | PASS |

### Recovery (`request_guard`)

| Operation | Redeemers | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Tx Size (B) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Recovery.Cancel(CIP-68)` | 1 | 214,658 | 1.53% | 74,246,193 | 0.74% | 239 | PASS |
| `Recovery.ExpiryRefund(CIP-68)` | 1 | 221,811 | 1.58% | 77,100,556 | 0.77% | 210 | PASS |
| `Recovery.OpaqueMalformedExpiry` | 1 | 221,811 | 1.58% | 77,100,556 | 0.77% | 210 | PASS |
| `KeeperE2E.Async.ExpiryRefund` (CIP-113 paired) | 5 | 675,473 | 4.82% | 238,219,502 | 2.38% | 663 | PASS |
| `Recovery.RecoverRequestEscrow(CIP-113)` | 4 | 249,283 | 1.78% | 84,573,267 | 0.85% | 607 | PASS |

### Admin, Metadata, Governance & Lifecycle (`admin_logic` / `config_guard` / `metadata_guard` / `lifecycle_logic`)

| Operation | Redeemers | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Tx Size (B) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Admin.CollectFees(Cash)` | 2 | 1,105,188 | 7.89% | 382,442,529 | 3.82% | 677 | PASS |
| `Admin.CollectFees(Shares)` (Option B, CIP-68) | 3 | 1,302,759 | 9.31% | 454,371,979 | 4.54% | 3,356 | PASS |
| `Admin.CollectFees(Shares, Branch-C)` (CIP-113) | 4 | 1,698,950 | 12.14% | 579,262,176 | 5.79% | 1,018 | PASS |
| `Admin.TopUpReserve` | 2 | 1,008,029 | 7.20% | 346,633,386 | 3.47% | 552 | PASS |
| `Admin.SetPause` | 2 | 1,054,829 | 7.53% | 364,050,444 | 3.64% | 611 | PASS |
| `Admin.Recapitalize` | 2 | 1,073,341 | 7.67% | 370,536,156 | 3.71% | 588 | PASS |
| `Admin.InsolventWipeoutRedeem(CIP-68)` | 3 | 1,226,340 | 8.76% | 417,947,101 | 4.18% | 3,243 | PASS |
| `Admin.InsolventWipeoutRedeem(CIP-113)` | 9 | 2,213,465 | 15.81% | 728,924,419 | 7.29% | 3,940 | PASS |
| `Metadata.UpdateMetadata` | 1 | 1,620,842 | 11.58% | 703,434,998 | 7.03% | 520 | PASS |
| `Config.ProposeUpdate` | 1 | 869,449 | 6.21% | 329,410,835 | 3.29% | 2,072 | PASS |
| `Config.CancelUpdate` | 1 | 336,363 | 2.40% | 124,026,269 | 1.24% | 900 | PASS |
| `Lifecycle.ExecuteUpdate` | 3 | 1,693,193 | 12.09% | 598,672,939 | 5.99% | 1,426 | PASS |
| `Lifecycle.ExecuteUpdate(Factory)` | 3 | 1,878,404 | 13.42% | 658,375,183 | 6.58% | 1,549 | PASS |
| `Lifecycle.SetHealth(Impaired)` | 2 | 1,054,744 | 7.53% | 365,947,367 | 3.66% | 585 | PASS |
| `Lifecycle.SetHealth(Healthy)` | 2 | 1,132,421 | 8.09% | 394,411,393 | 3.94% | 593 | PASS |
| `Lifecycle.SetHealth(Closing)` | 2 | 1,086,741 | 7.76% | 378,070,246 | 3.78% | 611 | PASS |
| `Lifecycle.FinalizeClose(CIP-68)` | 5 | 1,667,896 | 11.91% | 545,656,805 | 5.46% | 3,308 | PASS |
| `Lifecycle.FinalizeClose(Factory)` (`BurnVaultBeacon`) | 6 | 1,798,511 | 12.85% | 591,253,550 | 5.91% | 7,923 | PASS |
| `Lifecycle.FinalizeClose(CIP-113)` | 8 | 1,823,890 | 13.03% | 608,573,343 | 6.09% | 3,548 | PASS |
| `Lifecycle.FinalizeClose(CIP-113 + Metadata)` | 9 | 2,141,452 | 15.30% | 723,477,206 | 7.23% | 3,695 | PASS |

### Level-2 ManagedVault & 1-tx Vault-of-Vaults (`managed_logic` + `pull_oracle_valuation` + `cvs_vault_pricer`)

> **Capture Command:** `BENCH_DUMP=1 node --conditions=development --test packages/testing/test/managed-uplc-e2e.test.ts` (real compiled `managed_logic.ak`, parameterized 2-of-3 Ed25519 `pull_oracle_valuation.ak`, and unparameterized Mode-1 `cvs_vault_pricer.ak` executed via native `aiken tx simulate` with global Plutus V3 reference-script UTxOs).

| Operation | Redeemers | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Tx Size (B) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Managed.SyncDeposit(Mode2)` (`sync_logic` + `pull_oracle_valuation`) | 4 | 1,870,904 | 13.36% | 750,847,886 | 7.51% | 3,725 | PASS |
| `Managed.Allocate` (`managed_logic` + Tier-2 `PositionSlot`) | 3 | 1,105,583 | 7.90% | 392,499,073 | 3.92% | 1,028 | PASS |
| `Managed.Harvest(NewYield)` (`managed_logic`) | 3 | 1,043,465 | 7.45% | 373,201,612 | 3.73% | 906 | PASS |
| `Managed.Rebalance(CrossAdapter)` (`managed_logic` + 2 adapters) | 4 | 1,142,418 | 8.16% | 413,346,671 | 4.13% | 1,111 | PASS |
| `Managed.Unwind(Partial)` (`managed_logic`) | 3 | 1,086,853 | 7.76% | 390,132,626 | 3.90% | 1,031 | PASS |
| `Managed.Unwind(PostDeadline)` (permissionless recovery) | 3 | 1,029,476 | 7.35% | 368,343,905 | 3.68% | 818 | PASS |
| `Managed.CheckpointNAV(ClaimCash)` (`managed_logic` + `pull_oracle_valuation`) | 3 | 1,780,019 | 12.71% | 733,241,255 | 7.33% | 1,122 | PASS |
| `Managed.CheckpointNAV(ClaimShares)` (+ `vault_mint` fee share mint) | 4 | 1,909,983 | 13.64% | 781,249,945 | 7.81% | 3,801 | PASS |
| `Managed.CheckpointNAV(CircuitBreaker)` (permissionless `Healthy -> Impaired`) | 3 | 1,571,381 | 11.22% | 659,562,808 | 6.60% | 1,003 | PASS |
| `Managed.SetHealth(HealthyReanchor)` (`admin_logic` + `pull_oracle_valuation`) | 3 | 1,684,277 | 12.03% | 689,434,565 | 6.89% | 1,042 | PASS |
| `Managed.CheckpointNAV(Mode3Epoch)` (`EpochAttested` in `EpochSealed`) | 3 | 1,729,335 | 12.35% | 720,995,476 | 7.21% | 1,079 | PASS |
| `Managed.CheckpointNAV(Insolvent)` (permissionless `Healthy -> Insolvent`) | 3 | 1,566,042 | 11.19% | 658,403,343 | 6.58% | 991 | PASS |
| `VoV.ParentSyncDeposit(1tx)` (`sync_logic` + `cvs_vault_pricer` Mode 1) | 4 | 3,505,089 | 25.04% | 1,173,477,783 | 11.73% | 3,916 | PASS |
| `VoV.ParentCheckpointNAV(Healthy)` (`managed_logic` + `cvs_vault_pricer`) | 3 | 3,267,772 | 23.34% | 1,112,303,627 | 11.12% | 1,195 | PASS |
| `VoV.ParentCheckpointNAV(ChildImpaired)` (`managed_logic` + `cvs_vault_pricer`) | 3 | 3,213,510 | 22.95% | 1,091,232,653 | 10.91% | 1,195 | PASS |
| `VoV.ParentCheckpointNAV(ChildClosing)` (exit-fee waiver verified) | 3 | 3,229,456 | 23.07% | 1,095,294,705 | 10.95% | 1,195 | PASS |
| `VoV.ParentCheckpointNAV(ChildInsolvent)` (`WipeoutMode` pro-rata pricing) | 3 | 3,117,702 | 22.27% | 1,056,128,879 | 10.56% | 1,195 | PASS |

---

## Operational Takeaways

1. **All Sync, Genesis, Recovery, Admin, Metadata, Governance, and Lifecycle flows** operate well below `21%` of mainnet `mem` and `11.1%` of mainnet `steps` (typically `7–16% mem`, `3–8% steps`).
2. **Async `SettleBatch` Mainnet Batch-Size Ceilings:**
   - **CIP-68 vaults:** Up to **12 mixed requests** fit inside Cardano's `14M mem` ceiling (`13.28M mem` / `94.86%`, `4.77B steps` / `47.71%`, `8,335 B`). At 16 requests (`19.00M mem` / `135.72%`), `mem` exceeds mainnet's `14M` ceiling while CPU (`68.79%`) and tx size (`10,012 B`) remain within bounds. Recommended production `maxBatch` default for CIP-68 vaults: **`8–10`** (giving 25–40% safety margin).
   - **CIP-113 Branch-A vaults:** **4 deposit requests** (2 `FundedClaim` + 2 `DirectDelivery`) consume `9.67M mem` (`69.04%`) before real external `programmable_logic_global` / `transfer_validator` scripts. Recommended production `maxBatch` default for CIP-113 vaults: **`3–4`** (leaving headroom for external CIP-113 transfer policies).
3. **`DeliverClaims` scales cleanly (protocol cap `MAX_CLAIMS_PER_TX = 32`):** 16 CIP-68 claims deliver in a single transaction at `9.93M mem` (`70.93%`), `3.66B steps` (`36.58%`), and `4,168 B` (leaving headroom to batch up to ~20–22 claims per mainnet tx inside `14M mem`, below the on-chain hard cap `MAX_CLAIMS_PER_TX = 32`).
4. **Real UPLC Execution Bug Caught & Fixed (`@cvs/tx`):**
   - `buildFinalizeCloseTx` previously attached `globalRefs.metadataGuard` unconditionally in `referenceInputs` even when closing a CIP-113 vault with no CIP-68 metadata UTxO, causing Conway PV10 / `aiken tx simulate` to reject the transaction for carrying an unexpected unused validator script (`c93b575c...`). Fixed to attach `metadataGuard` only when `params.metadataUtxo` is present.
   - `wireCip113PlbSpend` previously attached `plBaseRef` unconditionally on `mintedOrBurnedShares` even when no PLB input was spent; fixed so `plBaseRef` is attached strictly when spending a PLB input.
5. **Level-2 ManagedVault & 1-tx VoV Architecture (Milestone 6):**
   - `managed_logic.ak` (`15,291 B`) handles all 5 strategy & checkpoint actions (`Allocate`, `Unwind`, `Harvest`, `Rebalance`, `CheckpointNAV`) inside a single global reference script with `836 B` Enterprise publish headroom (`786 B` Base+Base), leaving all 13 Milestone 1–4 validator hashes untouched.
   - `pull_oracle_valuation.ak` (`2,632 B` template, `13,495 B` Enterprise publish headroom) is acyclic (never parameterized by `vault_id`), so one deployed M-of-N Ed25519 committee reference script serves unlimited ManagedVaults across both Mode 2 (`StrategyNonceExternal`) and Mode 3 (`EpochAttested`) valuations.
   - `cvs_vault_pricer.ak` (`10,217 B`, `5,910 B` Enterprise publish headroom) prices both `AssetPrice` and 1-tx Mode 1 Vault-of-Vaults `PortfolioNAV(OnChainSnapshot)` claims deterministically across all 4 child health states (`Healthy`, `Impaired`, `Closing`, `Insolvent`) with zero oracle committees.
