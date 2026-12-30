# CVS-SYNC: Synchronous ERC-4626 Vault Specification (CVS-WIRE-3)

**Status:** Normative Specification — CVS-3 (CVS-WIRE-3)  
**Wire Version:** `CVS-WIRE-3` (`magic = 0x43545653`, `wire_version = 3`)  
**Core Dependency:** [CVS-CORE.md](./CVS-CORE.md) | [wire.cddl](./vectors/wire.cddl)  
**Companion Specs:** [CVS-ASYNC.md](./CVS-ASYNC.md) | [CVS-MANAGED.md](./CVS-MANAGED.md) | [CVS-ECOSYSTEM.md](./CVS-ECOSYSTEM.md)

---

## 1. Scope & Relationship to CVS-CORE / Hybrid Modes

`CVS-SYNC` normatively specifies the global unparameterized Plutus V3 withdraw-zero logic module **`sync_logic`**, which implements single-transaction ERC-4626 synchronous share issuance and redemption (`Deposit`, `Mint`, `Withdraw`, `Redeem`) over the shared `CVS-CORE` economic kernel.

> **Insolvent Wipeout Redemption (`admin_logic` Tag `4`):** `InsolventWipeoutRedeem` lives in **`admin_logic`** (not `sync_logic`), making oracle-free insolvency wipeout and residual-dust closure burns universally available on **all** CVS-3 vaults—including pure-async vaults where `modules.sync_logic == None`. See [CVS-CORE.md §6.3](./CVS-CORE.md).

### 1.1 Execution Modes & Hybrid Vault Composition

Per [CVS-CORE.md §8](./CVS-CORE.md), `ConfigDatum.terms.execution_modes` is a 4-bit capability mask (`0x1` = Sync Entry, `0x2` = Sync Exit, `0x4` = Async Entry, `0x8` = Async Exit) subject to `(modes & 0x5) != 0 && (modes & 0xA) != 0`. Any vault with `(modes & 0x3) != 0` MUST bind `ConfigDatum.modules.sync_logic = Some(h_sync)`.

| `execution_modes` | Binary | Profile | Sync Entry (`0`, `1`) | Sync Exit (`2`, `3`) | Async (`batch_logic`) | Typical Use Case |
|---:|---|---|---|---|---|---|
| **`3`** | `0011` | **Pure Sync** | Enabled | Enabled | Disabled | Direct-custody or instant-liquidity ERC-4626 vaults |
| **`6`** | `0110` | **Hybrid** | Disabled | Enabled | Entry only | Queued/KYC-gated intake with instant liquid exits |
| **`7`** | `0111` | **Hybrid** | Enabled | Enabled | Entry | Sync vault with optional async deposit queue |
| **`9`** | `1001` | **Hybrid** | Enabled | Disabled | Exit only | RWA / managed vaults: instant deposit, queued redemption |
| **`11`** | `1011` | **Hybrid** | Enabled | Enabled | Exit | Instant exits up to `idle_assets`, async queue fallback |
| **`12`** | `1100` | **Pure Async** | Disabled | Disabled | Entry & Exit | Full ERC-7540 vault (`sync_logic = None`; wipeout via `admin_logic`) |
| **`13`** | `1101` | **Hybrid** | Enabled | Disabled | Entry & Exit | Dual-mode entry with queued/epoch exits |
| **`14`** | `1110` | **Hybrid** | Disabled | Enabled | Entry & Exit | Async intake with dual-mode exits |
| **`15`** | `1111` | **Quad-Mode** | Enabled | Enabled | Entry & Exit | Full ERC-4626 + ERC-7540 composable vault |

> **Per-Operation Mode Gates:**
> - `Deposit` (tag `0`) and `Mint` (tag `1`) MUST require `(terms.execution_modes & 0x1) != 0`.
> - `Withdraw` (tag `2`) and `Redeem` (tag `3`) MUST require `(terms.execution_modes & 0x2) != 0`.
> - Insolvency wipeout (`admin_logic::InsolventWipeoutRedeem`, tag `4`) is always available on every vault via `modules.admin_logic` independent of `execution_modes` and `modules.sync_logic` ([CVS-CORE.md §6.3](./CVS-CORE.md)).

### 1.2 Pause-Flag Evaluation & Automatic `PauseState` Auto-Clear

Per [CVS-CORE.md §7.3](./CVS-CORE.md), `StateDatum.pause: Option<PauseState { flags: 1..15, expires_at: posix_ms }>` uses bitmask `1 = EntryPaused`, `2 = ExitPaused`, `4 = StrategyPaused`, `8 = AsyncRequestPaused` (making unbounded pause or `flags == 0` inside `Some` unrepresentable at the type level).

Given the transaction's normalized lower validity bound `tx_lower` (§5.2):

$$\text{pause\_expired}(\text{state}, \text{tx\_lower}) \iff \text{state.pause} = \text{Some}(p) \;\land\; \text{tx\_lower is finite} \;\land\; \text{tx\_lower} \ge p.\text{expires\_at}$$

$$\text{effective\_pause\_flags}(\text{state}, \text{tx\_lower}) = \begin{cases} 0 & \text{if } \text{state.pause} = \text{None} \;\lor\; \text{pause\_expired}(\text{state}, \text{tx\_lower}) \\ p.\text{flags} & \text{if } \text{state.pause} = \text{Some}(p) \;\land\; \neg\text{pause\_expired}(\text{state}, \text{tx\_lower}) \end{cases}$$

- **Entry ops (`Deposit`, `Mint`):** MUST require `(eff_pause & 0x1) == 0`.
- **Exit ops (`Withdraw`, `Redeem`):** MUST require `(eff_pause & 0x2) == 0`.
- **Ignored bits:** `StrategyPaused` (`0x4`) and `AsyncRequestPaused` (`0x8`) do NOT affect `sync_logic`.
- **Mandatory On-Chain Auto-Clear:** Whenever `pause_expired(state_in, tx_lower)` holds (i.e. `state_in.pause == Some(p)` and `tx_lower >= p.expires_at`), effective pause flags evaluate to `0` **AND** `sync_logic` MUST auto-clear `state_out.pause = None` on the continuing `StateDatum'` so lost pause keys never leave stale flags on-chain ([CVS-CORE.md §7.3](./CVS-CORE.md)). Otherwise, `sync_logic` preserves `state_out.pause == state_in.pause` unchanged.
- **Unbounded Lower Bound Rule:** If a transaction omits a finite lower validity bound (`tx_lower = -∞`), expiry cannot be proven, so `Some(p)` remains active and unchanged.

### 1.3 Health-State Gates

Per [CVS-CORE.md §6.2](./CVS-CORE.md), `sync_logic` enforces the following health gates on `state_in.health` (with pre-fee verified equity $E_0$ and post-crystallization equity $E_{\text{pre}}$):

| `state_in.health` | `Deposit (0)` / `Mint (1)` | `Withdraw (2)` / `Redeem (3)` | Fee Crystallization & Exit Fee |
|---|---|---|---|
| **`Healthy (0)`** | Allowed if $E_{\text{pre}} > 0 \lor (E_{\text{pre}} = 0 \land S_0 = 0)$ | Allowed if $E_{\text{pre}} > 0 \land S_0 > 0$ | Active per [CVS-CORE.md §5.1](./CVS-CORE.md); $b_{\text{out,eff}} = b_{\text{out}}$ |
| **`Impaired (1)`** | **Blocked** | Allowed if $E_{\text{pre}} > 0 \land S_0 > 0$ | Skipped (if `state_in.fees == Some(fs)` and not fast-path skipped: `fs'.last_fee_timestamp = tx_lower`, HWM/`fee_mgmt_rem`/`owed_fees` unchanged; `None` stays `None`); $b_{\text{out,eff}} = b_{\text{out}}$ |
| **`Insolvent (2)`** | **Blocked** | **Blocked** *(use `admin_logic::InsolventWipeoutRedeem`, [CVS-CORE.md §6.3](./CVS-CORE.md))* | N/A |
| **`Closing(close_after, False)` (3)** | **Blocked** | Allowed if $E_{\text{pre}} > 0 \land S_0 > 0$ | Skipped; **`effective_exit_bps = 0` unconditionally** (eliminates `exit_bps > 0` closure deadlock!) |
| **`Closing(close_after, True)` (3)** | **Blocked** | **Blocked** *(use oracle-free `admin_logic::InsolventWipeoutRedeem`, [CVS-CORE.md §6.3](./CVS-CORE.md))* | N/A |

> **Dynamic Solvency Guard:** Let $\text{owed}_0 = \text{fs.owed\_fees}$ when `state_in.fees == Some(fs)` (else `0`). If `state_in.health` is `Healthy`, `Impaired`, or `Closing(_, False)` and pre-fee holder equity $E_{\text{hold},0} = E_0 - \text{owed}_0 \le 0$ while $S_0 > 0$ (or $E_{\text{hold},0} < 0$ while $S_0 == 0$)—e.g. from a `ManagedVault`'s fresh Valuation v1 `PortfolioNAV`—`sync_logic` MUST reject all operations (`0..3`). A permissionless `CheckpointNAV` transaction via `managed_logic` transitions `state.health -> Insolvent` (resetting `fs'.owed_fees = 0` and `fs'.fee_mgmt_rem = 0` when `state.fees == Some(fs)`), after which `admin_logic::InsolventWipeoutRedeem` provides oracle-free share burning.

---

## 2. Transaction Anatomy (Plutus V3 Withdraw-Zero Flow)

A synchronous vault transaction executes all economic validation **once** inside `sync_logic` via a Plutus V3 withdraw-zero withdrawal, keeping `state_guard` and `vault_mint` minimal and allowing arbitrary foreign protocol composition.

### 2.1 Transaction Layout

```text
Reference Inputs:
  [ref] ConfigDatum UTxO @ Address(Script(config_guard), _)  -- carries 1 (P, "CONFIG")
  [ref] Global ref scripts (state_guard, sync_logic, valuation_validator, CIP-113, ...)
  [ref] Optional oracle / DEX / child-vault State & Config UTxOs (for Valuation v1)

Inputs:
  [in @ state_input_ref] StateDatum UTxO @ Address(Script(state_guard), terms.stake_ref)
      • carries 1 (P, "STATE")
      • spending redeemer: GuardRedeemer::DelegateToLogic(h_sync)  [Constr 0]
  [in ...] Optional CIP-113 companion custody UTxO(s) @ Address(Script(pl_base), Some(Inline(Script(P))))
           (when terms.underlying_cip113 == Some(ref))
  [in ...] Arbitrary caller inputs (key, multisig, script, CIP-113 wallets; underlying or shares)

Withdrawals (tx.withdrawals):
  [w0] Script(h_sync) -> 0
      • redeemer: SyncLogicRedeemer [Constr 0]
  [w1] (ManagedVault required) Script(valuation_validator) -> 0
      • redeemer: ValuationEnvelope [Constr 0] (Mode 1 OnChainSnapshot or Mode 2 StrategyNonceExternal)
  [w2] (If terms.underlying_cip113 == Some(ref)) Script(P) -> 0 & Script(ref.programmable_logic_global) -> 0
  [w3] (If share_profile == Cip113Programmable) Script(issuance_logic) -> 0
       (+ Script(transfer_validator) / Script(protocol.programmable_logic_global) on PLB spends)
  [w4..] Optional: Vault-of-Vaults AssetPrice adapters, foreign protocol scripts

Mint (tx.mint):
  • If Cip68Default:
      [policy P = vault_id]
        • redeemer: VaultMintRedeemer::DelegateSupplyUpdate(state_input_ref)  [Constr 1]
        • asset map under P: EXACTLY { 0x0014df10 ++ label: +s_out } (Deposit/Mint)
                          or EXACTLY { 0x0014df10 ++ label: -s_in  } (Withdraw/Redeem)
        • zero beacon mint/burn!
  • If Cip113Programmable:
      [policy P = vault_id]: MUST BE EMPTY (zero beacons or shares under P!)
      [policy share_policy]:
        • asset map under share_policy: EXACTLY { 0x0014df10 ++ label: +s_out } (Deposit/Mint)
                                     or EXACTLY { 0x0014df10 ++ label: -s_in  } (Withdraw/Redeem)
        • validated by CIP-113 issuance_mint + withdraw-zero issuance_logic (NOT transfer_validator!)

Outputs (pairwise disjoint indexed slots — ZERO fee_output on user txs!):
  [out @ state_output]     Updated StateDatum' @ Address(Script(state_guard), terms.stake_ref)
                           (all accrued entry/exit/mgmt/perf fees tracked in FeeState.owed_fees)
  [out @ receiver_output]  User shares (Deposit/Mint) or underlying payout (Withdraw/Redeem)
  [out ...]                Updated CIP-113 companion custody UTxO(s) (if underlying_cip113 == Some)
  [out ...]                Caller change / foreign protocol outputs
```

### 2.2 Canonical Wire Layout (`SyncLogicRedeemer`)

Matches [wire.cddl §5.4](./vectors/wire.cddl) verbatim:

```cddl
sync_op =
    #6.121([gross_assets: uqty_pos, min_shares: uqty_pos])       ; 0: Deposit
  / #6.122([exact_shares: uqty_pos, max_assets: uqty_pos])       ; 1: Mint
  / #6.123([net_assets: uqty_pos, max_shares: uqty_pos])         ; 2: Withdraw
  / #6.124([exact_shares: uqty_pos, min_assets: uqty_pos])       ; 3: Redeem

sync_logic_redeemer = #6.121([
  magic: magic_bytes,                  ; 0x43545653 ("CTVS")
  wire_version: wire_version,          ; 3
  vault_id: hash28,                    ; PolicyId P
  state_input_ref: out_ref,            ; OutRef of spent StateDatum UTxO
  state_output: uint,                  ; Index of continuing StateDatum' UTxO
  receiver_output: uint,               ; Always present (pairwise disjoint from state_output)
  op: sync_op                          ; Zero fee_output on user txs! All fees accrue into FeeState.owed_fees
])
```

### 2.3 Cross-Script Delegation & 1-to-1 Guard Binding

1. **`state_guard` (Thin Spend Guard — 1-to-1 Anti-Hijack Binding):**
   - Enforces Role-Before-Datum Dispatch: verifies the spent input (`own_out_ref`) carries `1 (P, "STATE")` before decoding `StateDatum`.
   - Locates `ConfigDatum` carrying `1 (P, "CONFIG")` at `Script(config.modules.config_guard)` strictly exclusively in `tx.reference_inputs` (or `tx.inputs` ONLY when delegating to `lifecycle_logic` for `ExecuteUpdate` / `FinalizeClose`, rejecting Conway PV10 overlap!) and verifies `config.modules.state_guard == own_hash`.
   - Decodes `GuardRedeemer::DelegateToLogic(h)` (tag `0`), verifies `h` matches one of the **6 state-operating logic modules** enumerated in `ConfigDatum.modules` (`lifecycle_logic`, `admin_logic`, `sync_logic`, `batch_logic` [binding `batch_logic` for Tier-1 full-fill vaults or the separate global validator `epoch_batch_logic` (`14,992 B`) for Tier-2 pro-rata epoch vaults], `managed_logic`, `epoch_logic` — never `claim_script`; for sync: `modules.sync_logic == Some(h)`), and verifies `Script(h)` is present in `tx.withdrawals`.
   - **Mandatory 1-to-1 Redeemer Binding ([CVS-CORE.md §2.1](./CVS-CORE.md), [wire.cddl §5](./vectors/wire.cddl)):** Reads `tx.redeemers[Withdraw(Script(h))]` and enforces the uniform state-logic prefix:
     $$\text{redeemer\_fields}[2] == P \quad (\texttt{vault\_id}) \qquad \land \qquad \text{redeemer\_fields}[3] == \text{own\_out\_ref} \quad (\texttt{state\_input\_ref})$$
     This eliminates cross-vault delegation hijack where an attacker spends Vault B's `StateDatum` alongside Vault A's valid `sync_logic` withdrawal.
2. **Share Minting Policy (`Cip68Default` vs. `Cip113Programmable`):**
   - Under the unified `owed_fees` architecture ([CVS-CORE.md §5](./CVS-CORE.md)), `sync_logic` NEVER mints fee shares on user transactions: `Deposit`/`Mint` ALWAYS execute a **pure share mint** (`+s_out > 0` / `+exact_shares > 0`), and `Withdraw`/`Redeem` ALWAYS execute a **pure share burn** (`-s_in < 0` / `-exact_shares < 0`).
   - **`Cip68Default(label)`:** Per-vault `vault_mint` policy `P` handles `VaultMintRedeemer::DelegateSupplyUpdate(state_input_ref)` (tag `1`), verifies `state_input_ref` is spent in `tx.inputs` carrying `1 (P, "STATE")` and that **zero** beacon tokens (`"CONFIG"`, `"STATE"`, CIP-68 `(100)` ref NFT) appear in `tx.mint[P]`, delegating exact supply delta validation to `sync_logic`.
   - **`Cip113Programmable(...)`:** Policy `P` mints **zero** tokens during `sync_logic` (`tx.mint[P] == empty`). Fungible shares live under a **separate** CIP-113 `share_policy` (`issuance_mint(protocol.programmable_logic_base, issuance_logic)`). CIP-113's `issuance_mint` invokes the withdraw-zero **`issuance_logic`** script (NOT `transfer_validator`!), which verifies `1 (P, "STATE")` is spent in `tx.inputs`, delegating exact supply delta enforcement to `sync_logic`. Meanwhile, `transfer_validator` is invoked by CIP-113's `programmable_logic_global` on spends from `programmable_logic_base` (e.g., when a redeemer spends existing CIP-113 shares). See [CVS-ECOSYSTEM.md §4](./CVS-ECOSYSTEM.md).
3. **`sync_logic` (Withdraw-Zero Module):**
   - Verifies `tx.withdrawals[Script(own_hash)] == 0`.
   - Verifies `redeemer.magic == 0x43545653`, `redeemer.wire_version == 3`.
   - Resolves `state_in` at `redeemer.state_input_ref` (verifying `1 (P, "STATE")` before decoding `StateDatum`, `state_in.vault_id == P`, `state_in.magic == 0x43545653`, `state_in.wire_version == 3`) and `config` in `tx.reference_inputs` (verifying `1 (P, "CONFIG")` at `Script(config.modules.config_guard)`, `config.vault_id == P`, `config.config_version == state_in.config_version`, `config.modules.sync_logic == Some(own_hash)`).
   - Verifies `state_in` address equals native Plutus V3 `Address(Script(config.modules.state_guard), config.terms.stake_ref)` where `terms.stake_ref` is `Option<Inline(Credential)>` (rejecting legacy `Pointer` addresses).
   - Enforces `tx.mint[P] == empty` whenever `terms.share_profile == Cip113Programmable(...)`.
   - Note: Each `Script(h_sync)` withdrawal key appears at most once per transaction, validating one vault state transition per transaction for that `h_sync` (while other vaults may be priced read-only in the same transaction via Valuation v1; see §5.3).

### 2.4 Pairwise Disjoint Indexed Outputs & Double-Satisfaction Prevention

Let `s_ix = redeemer.state_output` and `r_ix = redeemer.receiver_output`. Both indices MUST be in bounds (`< len(tx.outputs)`) and **strictly pairwise distinct**:

- `s_ix != r_ix` (always).

Because all entry, exit, management, and performance fees accrue purely inside `FeeState.owed_fees` on `StateDatum'`, user `sync_logic` transactions carry **zero `fee_output` UTxO** (saving users Cardano's ~1.4 ADA min-UTxO overhead; protocol fee claims happen in bulk via `admin_logic::CollectFees` or `managed_logic::CheckpointNAV` with `InlineDatum(state_input_ref)` per [CVS-CORE.md §5.2](./CVS-CORE.md)).

**Why this prevents double-satisfaction without banning foreign scripts:**
1. **`state_output != receiver_output`:** The continuing `State` UTxO and user payout cannot alias one another inside the vault transition, while `receiver_output` remains untagged so callers can route minted shares or redeemed underlying directly into foreign DeFi protocol datums in the same transaction.
2. **Closed Local Conservation & Tier-1 Receipt Lock:** `state_output` enforces exact physical custody delta (`V_state'` or CIP-113 companion custody), strict non-underlying/non-ADA receipt conservation (`without_underlying_and_ada(V_state') == without_underlying_and_ada(V_state)`), and exact pure share-policy mint/burn delta (`+s_out` or `-s_in`), so foreign script inputs, DEX swaps, multisig withdrawals, Valuation v1 withdrawals, and CIP-113 transfer hooks compose safely in the same transaction.

---

## 3. Normative Execution Semantics for All 4 `SyncOp` Variants

Let $U = 2^{128} - 1 = 340282366920938463463374607431768211455$ (`UQTY_MAX`), $V_a = \text{terms.virtual\_assets} \ge 1$, $V_s = \text{terms.virtual\_shares} \ge 1$, $b_{\text{in}} = \text{terms.fees.entry\_bps}$, and define the **effective exit fee rate**:

$$b_{\text{out,eff}} = \begin{cases} 0 & \text{if } \text{state\_in.health} == \texttt{Closing(\_, False)} \\ \text{terms.fees.exit\_bps} & \text{otherwise} \end{cases}$$

*(Waiving $b_{\text{out,eff}} = 0$ unconditionally during solvent `Closing(_, False)` eliminates `exit_bps > 0` closure deadlocks; see [CVS-CORE.md §6.4](./CVS-CORE.md).)*

Let `(active_share_policy, share_asset)` be:
- **`Cip68Default(label)`:** `active_share_policy = P`, `share_asset = (P, 0x0014df10 ++ label)`.
- **`Cip113Programmable { label, share_policy, ... }`:** `active_share_policy = share_policy`, `share_asset = (share_policy, 0x0014df10 ++ label)` (and `tx.mint[P]` MUST be empty).

### 3.1 Pre-Operation Valuation, Anchored Circuit Breaker & Hardened Fee Crystallization

Before dispatching `SyncOp` variants `0..3`:

1. **Resolve Pre-Fee Equity $E_0$ & True Per-Share Virtual NAV Circuit Breaker:**
   - **`DirectCustody`:** Requires `state_in.managed == None` (strictly preserved `state_out.managed == None`); $E_0 = \text{state\_in.idle\_assets}$.
   - **`ManagedVault`:** Requires `state_in.managed == Some(ms)`. Verify Valuation v1 `PortfolioNAV` (§5) to obtain $E_0$:
     - **Mode 1 (`OnChainSnapshot(state_input_ref)`):** $E_0 = \text{claim.net\_equity}$.
     - **Mode 2 (`StrategyNonceExternal(ms.strategy_nonce)`):** $E_0 = \text{state\_in.idle\_assets} + \text{claim.net\_equity}$ (**NEVER** subtract `ms.liabilities` a second time—external liabilities are already deducted inside `claim.net_equity = claim.gross_assets - claim.total_liabilities`).
   - **Strict Anchor Preservation:** `sync_logic` MUST **NEVER** mutate `state.managed` (`state_out.managed == state_in.managed` verbatim — preserving `ms.strategy_nonce`, `ms.deployed_value`, `ms.liabilities`, `ms.nav_anchor_num`, `ms.nav_anchor_den`, and `ms.position_slots` strictly unchanged), keeping the managed sub-block anchored to the last `CheckpointNAV` / `SetHealth(Healthy)` / `Recapitalize` / strategy action.
   - **True Per-Share Virtual NAV Circuit Breaker (`ManagedVault`, ops `0..3`):**
     Let $\text{owed}_0 = \text{fs.owed\_fees}$ if `state_in.fees == Some(fs)` else `0`, pre-fee holder equity $E_{\text{hold},0} = E_0 - \text{owed}_0$, and $S_0 = \text{state\_in.economic\_supply}$.
     If `max_nav_deviation_bps > 0` and $S_0 > 0$:
     - Require $E_{\text{hold},0} > 0$ (if $E_{\text{hold},0} \le 0$, reject per §1.3 Dynamic Solvency Guard until `CheckpointNAV` transitions `health` to `Insolvent`).
     - Compare live virtual share price $p_0 = \frac{E_{\text{hold},0} + V_a}{S_0 + V_s}$ against the anchored per-share virtual NAV ratio $p_{\text{anchor}} = \frac{\text{ms.nav\_anchor\_num}}{\text{ms.nav\_anchor\_den}}$ via the exact division-free predicate:
       $$|(E_{\text{hold},0} + V_a) \cdot \text{ms.nav\_anchor\_den} - (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num}| \cdot 10{,}000 \le (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num} \cdot \text{max\_nav\_deviation\_bps}$$
     - If violated, `sync_logic` MUST fail (requiring permissionless `CheckpointNAV` / governance review). Anchoring the true per-share virtual NAV ratio `(ms.nav_anchor_num, ms.nav_anchor_den)` instead of a raw dollar book value eliminates **redemption amplification** (where legitimate redemptions shrink total equity and falsely shrink the CB denominator), eliminates **deposit-padding CB distortion** (where fresh deposits inflate total equity to mask an external loss), and—because `sync_logic` preserves `state_out.managed == state_in.managed` verbatim—stops single-block chained-tx salami attacks.
2. **Unified `owed_fees` Management & Performance Fee Crystallization ([CVS-CORE.md §5.1](./CVS-CORE.md) verbatim — Zero Mint, Zero `fee_output`):**
   - Let $S_0 = \text{state\_in.economic\_supply}$. Because time/HWM crystallization accrues purely into `FeeState.owed_fees` without minting fee shares or moving `idle_assets`, pre-operation supply is ALWAYS $S_{\text{pre}} = S_0$.
   - **Zero-Cost Fast-Path Skip (`state_in.fees == None`):** When `state_in.fees == None` (all four fee rates are `0` and `owed_fees == 0`), skip crystallization completely with zero `FeeState` decode/re-encode overhead: set $(\text{owed\_fees}_{\text{pre}}, E_{\text{pre}}) = (0, E_0)$ and preserve `state_out.fees = None`.
   - **Active Fee State (`state_in.fees == Some(fs)` — 5 fields: `owed_fees`, `fee_mgmt_rem`, `last_fee_timestamp`, `hwm_num`, `hwm_den`):**
     - **Mandatory Validity-Width Cap (`management_bps > 0`):** Whenever `terms.fees.management_bps > 0`, `sync_logic` MUST enforce a finite half-open transaction validity window $[\text{tx\_lower}, \text{tx\_upper})$ (§5.2) satisfying:
       $$\text{tx\_upper} - \text{tx\_lower} \le \text{terms.max\_tx\_validity\_ms}$$
       *(Eliminates `DirectCustody` validity-width fee evasion where a caller backdates `tx_lower` across an arbitrarily wide validity range.)*
     - **No-Op Time/HWM Skip (within `Some(fs)`):** If `management_bps == 0 && performance_bps == 0`, skip time/HWM accrual completely:
       $$(\text{owed\_fees}_{\text{pre}}, E_{\text{pre}}, \text{fs'.fee\_mgmt\_rem}, H'_{\text{num}}, H'_{\text{den}}, t'_{\text{fee}}) = (\text{fs.owed\_fees}, E_0 - \text{fs.owed\_fees}, \text{fs.fee\_mgmt\_rem}, \text{fs.hwm\_num}, \text{fs.hwm\_den}, \text{fs.last\_fee\_timestamp})$$
     - **Pre-Fee Holder Equity:** Otherwise (`management_bps > 0 || performance_bps > 0`), require finite `tx_lower >= fs.last_fee_timestamp` and compute $E_{\text{hold},0} = E_0 - \text{fs.owed\_fees}$.
     - **Guard Skip:** If `state_in.health != Healthy` OR $S_0 == 0$ OR $E_{\text{hold},0} \le 0$, skip accrual: set $\text{owed\_fees}_{\text{pre}} = \text{fs.owed\_fees}$, $E_{\text{pre}} = E_{\text{hold},0}$, $\text{fs'.fee\_mgmt\_rem} = \text{fs.fee\_mgmt\_rem}$, $(H'_{\text{num}}, H'_{\text{den}}) = (\text{fs.hwm\_num}, \text{fs.hwm\_den})$, and advance $t'_{\text{fee}} = \text{tx\_lower}$.
     - **Active Crystallization (`state_in.health == Healthy`, $S_0 > 0$, $E_{\text{hold},0} > 0$):**
       1. **Zero-Griefing Management Fee (`management_bps > 0`):** Let $\Delta t = \text{tx\_lower} - \text{fs.last\_fee\_timestamp} \ge 0$ and $\text{MGMT\_FEE\_DENOM} = 315{,}576{,}000{,}000{,}000$:
          $$\text{num} = \text{fs.fee\_mgmt\_rem} + E_{\text{hold},0} \cdot \text{management\_bps} \cdot \Delta t$$
          $$F_{\text{mgmt,raw}} = \left\lfloor \frac{\text{num}}{\text{MGMT\_FEE\_DENOM}} \right\rfloor, \qquad \text{fs'.fee\_mgmt\_rem} = \text{num} \bmod \text{MGMT\_FEE\_DENOM}$$
          - **Long-Idle Anti-Brick Hyperbolic Cap** (never reverts even after 5+ idle years):
            If $F_{\text{mgmt,raw}} \ge E_{\text{hold},0}$:
            $$F_{\text{mgmt}} = \left\lfloor \frac{E_{\text{hold},0} \cdot \text{management\_bps} \cdot \Delta t}{\text{MGMT\_FEE\_DENOM} + \text{management\_bps} \cdot \Delta t} \right\rfloor < E_{\text{hold},0}, \qquad \text{fs'.fee\_mgmt\_rem} = 0$$
            Else $F_{\text{mgmt}} = F_{\text{mgmt,raw}}$.
          - (If `management_bps == 0`: $F_{\text{mgmt}} = 0$, $\text{fs'.fee\_mgmt\_rem} = \text{fs.fee\_mgmt\_rem}$.)
          - Let $E_1 = E_{\text{hold},0} - F_{\text{mgmt}} > 0$.
       2. **Virtual-Offset HWM Performance Fee:** Let $(H_{\text{num}}, H_{\text{den}}) = (\text{fs.hwm\_num}, \text{fs.hwm\_den})$. Trigger strictly over virtual-offset share price $(E_1 + V_a) / (S_0 + V_s)$. Only if `performance_bps > 0` AND $(E_1 + V_a) \cdot H_{\text{den}} > (S_0 + V_s) \cdot H_{\text{num}}$:
          $$X_{\text{hwm}} = \left\lceil \frac{(S_0 + V_s) \cdot H_{\text{num}}}{H_{\text{den}}} \right\rceil, \qquad \Pi = \min\!\Bigl(E_1,\; \max\bigl(0,\, (E_1 + V_a) - X_{\text{hwm}}\bigr)\Bigr), \qquad F_{\text{perf}} = \left\lfloor \frac{\Pi \cdot \text{performance\_bps}}{10{,}000} \right\rfloor$$
          *(Else $F_{\text{perf}} = 0$. Capping $\Pi \le E_1$ guarantees $F_{\text{perf}} \le \lfloor 5000 E_1 / 10000 \rfloor < E_1$, so $E_{\text{pre}} = E_1 - F_{\text{perf}} \ge 1$ unconditionally for all inputs!)*
       3. **Unified Accrual Into `owed_fees` (Zero Mint, Zero `fee_output`!):**
          Let $F_{\text{total}} = F_{\text{mgmt}} + F_{\text{perf}}$ (strictly $< E_{\text{hold},0}$). Require $\text{owed\_fees}_{\text{pre}} = \text{fs.owed\_fees} + F_{\text{total}} \le U$, and set:
          $$E_{\text{pre}} = E_{\text{hold},0} - F_{\text{total}} > 0, \qquad S_{\text{pre}} = S_0$$
       4. **Exact Post-Fee Virtual HWM Update:**
          If step 2 triggered (new high): set exact post-crystallization virtual share price
          $$(\text{fs'.hwm\_num}, \text{fs'.hwm\_den}) = (H'_{\text{num}}, H'_{\text{den}}) = (E_{\text{pre}} + V_a,\; S_0 + V_s)$$
          Otherwise preserve $(\text{fs'.hwm\_num}, \text{fs'.hwm\_den}) = (H_{\text{num}}, H_{\text{den}})$.
       5. **Advance $\text{fs'.last\_fee\_timestamp} = t'_{\text{fee}} = \text{tx\_lower}$.**
     - **Re-Entry Bootstrap HWM Ratchet ($S_0 = 0 \to S' > 0$) & Full-Exit Accumulator Reset (`economic_supply' == 0`):**
       - Whenever `Deposit` or `Mint` transitions a vault with `state_in.fees == Some(fs)` from $S_0 = 0$ to $S' > 0$ (e.g., after a full exit left residual virtual-offset dust $E_{\text{pre}} \ge 1$), ratchet `(fs'.hwm_num, fs'.hwm_den)` to the **exact post-deposit virtual share price** if higher ([CVS-CORE.md §5.1 step 9](./CVS-CORE.md)):
         $$\text{if } (E_{\text{hold}}' + V_a) \cdot H_{\text{den}} > (S' + V_s) \cdot H_{\text{num}} \implies (\text{fs'.hwm\_num}, \text{fs'.hwm\_den}) = (E_{\text{hold}}' + V_a,\, S' + V_s)$$
       - Whenever `Withdraw` or `Redeem` reaches **`economic_supply' == 0`** on a vault with `state_in.fees == Some(fs)`, `sync_logic` MUST reset **`fs'.fee_mgmt_rem = 0`** while **preserving `fs'.owed_fees = owed_fees_pre + f_out`** so stale fractional management remainders never carry into a fresh re-bootstrap and the protocol can still sweep accumulated `owed_fees` via `admin_logic::CollectFees(ClaimUnderlying)` ([CVS-CORE.md §5.1 step 9](./CVS-CORE.md))!
3. **Working Pricing Basis, Epoch Phase Isolation & Spendable Sync Liquidity:**
   - **Epoch Phase Isolation Gate (aligned with [CVS-ASYNC.md §7](./CVS-ASYNC.md)):** If `state_in.epoch == Some(ep)` and `ep.phase != Open (0)`, all `sync_logic` operations (`0..3`) MUST be rejected so sealed/realizing/ready epoch NAV and liquidity remain isolated until `CompleteEpoch` returns the vault to `Open (0)`.
   - $X = E_{\text{pre}} + V_a$, $Y = S_0 + V_s$.
   - **Spendable Sync Liquidity ($L$):**
     $$L = \text{state\_in.idle\_assets}$$
     *(On `DirectCustody`, $E_{\text{pre}} = \text{idle\_assets} - \text{owed\_fees}_{\text{pre}}$, so requiring $E_{\text{hold}}' = E_{\text{pre}} - g_{\text{out}} \ge 0$ automatically guarantees `idle_assets' = idle_assets - a_net >= owed_fees_pre + f_out = owed_fees'` — user exits can NEVER drain below `owed_fees`! On `ManagedVault`, spendable exit liquidity is the full `idle_assets`, because any `owed_fees` exceeding `idle_assets` can always be claimed in bulk as minted fee shares via `managed_logic::CheckpointNAV(Some(ClaimFeeShares(...)))`! Sync exits may NEVER consume `storage_lovelace`.)*

### 3.2 Unified Entry / Exit Fee Accounting (Zero `fee_output`!)

Across all four `SyncOp` variants, all fees accrue into `FeeState.owed_fees` (`None` when all fee rates are `0` and `owed_fees == 0`, in which case $f = 0$ and `state_out.fees = None`):

| Operation Direction | `idle_assets'` | `fs'.owed_fees` (if `Some(fs)`) | Holder Equity $E_{\text{hold}}'$ | Share Supply Delta (`tx.mint`) | `fee_output` |
|---|---|---|---|---|---|
| **Entry (`Deposit` / `Mint`)** | `idle_assets + g_in` | `owed_fees_pre + f_in` | $E_{\text{pre}} + a_{\text{net}}$ | **Pure mint:** `+s_out` (`> 0`) | **NONE** |
| **Exit (`Withdraw` / `Redeem`)** | `idle_assets - a_net` | `owed_fees_pre + f_out` | $E_{\text{pre}} - g_{\text{out}}$ *(where $g_{\text{out}} = a_{\text{net}} + f_{\text{out}}$)* | **Pure burn:** `-s_in` (`< 0`) | **NONE** |

> **Share-Price Non-Dilution Proof (Unified `owed_fees`):**
> - **Entry (`Deposit`):** $s_{\text{out}} = \lfloor a_{\text{net}} Y / X \rfloor \le \frac{a_{\text{net}} Y}{X} \implies \frac{X'}{Y'} = \frac{X + a_{\text{net}}}{Y + s_{\text{out}}} \ge \frac{X}{Y}$.
> - **Entry (`Mint`):** $a_{\text{net}} = \lceil s_{\text{out}} X / Y \rceil \ge \frac{s_{\text{out}} X}{Y} \implies \frac{X'}{Y'} = \frac{X + a_{\text{net}}}{Y + s_{\text{out}}} \ge \frac{X}{Y}$.
> - **Exit (`Withdraw`):** $s_{\text{in}} = \lceil g_{\text{req}} Y / X \rceil \ge \frac{g_{\text{req}} Y}{X} \implies \frac{X'}{Y'} = \frac{X - g_{\text{req}}}{Y - s_{\text{in}}} \ge \frac{X}{Y}$.
> - **Exit (`Redeem`):** $g_{\text{out}} = \lfloor s_{\text{in}} X / Y \rfloor \le \frac{s_{\text{in}} X}{Y} \implies \frac{X'}{Y'} = \frac{X - g_{\text{out}}}{Y - s_{\text{in}}} \ge \frac{X}{Y}$.

---

### 3.3 Op `0`: `Deposit(gross_assets, min_shares)`

1. **Gates:** `(execution_modes & 0x1) != 0`, `(eff_pause & 0x1) == 0`, `state_in.health == Healthy`, `gross_assets >= 1`, `min_shares >= 1`, and $(E_{\text{pre}} > 0 \lor (E_{\text{pre}} == 0 \land S_0 == 0))$.
2. **Quote (`quote_deposit`):**
   $$f_{\text{in}} = \left\lceil \frac{\text{gross\_assets} \cdot b_{\text{in}}}{10{,}000 + b_{\text{in}}} \right\rceil, \qquad a_{\text{net}} = \text{gross\_assets} - f_{\text{in}}, \qquad s_{\text{out}} = \left\lfloor \frac{a_{\text{net}} \cdot Y}{X} \right\rfloor$$
3. **Output & Slippage Checks:**
   - Zero-output rejection: $a_{\text{net}} > 0 \land s_{\text{out}} > 0$.
   - Slippage protection: $s_{\text{out}} \ge \text{min\_shares}$.
4. **State Accounting, Re-Entry HWM Ratchet & `max_backing` Check (Entry ONLY):**
   - `idle_assets' = state_in.idle_assets + gross_assets`.
   - `fs'.owed_fees = owed_fees_pre + f_in` (when `state_in.fees == Some(fs)`; else `state_out.fees = None`).
   - $E_{\text{hold}}' = E_{\text{pre}} + a_{\text{net}}$, `economic_supply' = S_0 + s_out`.
   - If $S_0 == 0$ and `state_in.fees == Some(fs)`, apply the Re-Entry Bootstrap HWM Ratchet to exact post-deposit virtual share price `(E_hold' + V_a, economic_supply' + V_s)` if higher (§3.1 step 2).
   - **Deposit Cap:** If `terms.max_backing == Some(cap)`, MUST satisfy $E_{\text{hold}}' \le \text{cap}$.
   - **Domain Ceilings:** `idle_assets' <= U`, `fs'.owed_fees <= U` (if `Some(fs)`), `economic_supply' <= U`, $E_{\text{hold}}' \le U$.
5. **Physical Custody, Pure Mint & Output:**
   - Physical underlying delta on `state_output` (or CIP-113 companion custody UTxO(s) if `terms.underlying_cip113 == Some(_)`): `+(gross_assets)`.
   - Pure share mint under `active_share_policy`: `+(s_out)` (`> 0`; and `tx.mint[P] == empty` if `Cip113Programmable`).
   - `receiver_output = r_ix` (disjoint from `state_output`): `value_of(tx.outputs[r_ix], share_asset) >= s_out`. **Zero `fee_output`.**

---

### 3.4 Op `1`: `Mint(exact_shares, max_assets)`

1. **Gates:** `(execution_modes & 0x1) != 0`, `(eff_pause & 0x1) == 0`, `state_in.health == Healthy`, `exact_shares >= 1`, `max_assets >= 1`, and $(E_{\text{pre}} > 0 \lor (E_{\text{pre}} == 0 \land S_0 == 0))$.
2. **Quote (`quote_mint`):**
   $$a_{\text{net}} = \left\lceil \frac{\text{exact\_shares} \cdot X}{Y} \right\rceil, \qquad f_{\text{in}} = \left\lceil \frac{a_{\text{net}} \cdot b_{\text{in}}}{10{,}000} \right\rceil, \qquad g_{\text{in}} = a_{\text{net}} + f_{\text{in}}$$
3. **Output & Slippage Checks:**
   - Zero-output rejection: $a_{\text{net}} > 0 \land g_{\text{in}} > 0$.
   - Slippage protection: $g_{\text{in}} \le \text{max\_assets}$ (and $g_{\text{in}} \le U$).
4. **State Accounting, Re-Entry HWM Ratchet & `max_backing` Check (Entry ONLY):**
   - `idle_assets' = state_in.idle_assets + g_in`.
   - `fs'.owed_fees = owed_fees_pre + f_in` (when `state_in.fees == Some(fs)`; else `state_out.fees = None`).
   - $E_{\text{hold}}' = E_{\text{pre}} + a_{\text{net}}$, `economic_supply' = S_0 + exact_shares`.
   - If $S_0 == 0$ and `state_in.fees == Some(fs)`, apply the Re-Entry Bootstrap HWM Ratchet to exact post-deposit virtual share price `(E_hold' + V_a, economic_supply' + V_s)` if higher (§3.1 step 2).
   - **Deposit Cap:** If `terms.max_backing == Some(cap)`, MUST satisfy $E_{\text{hold}}' \le \text{cap}$.
   - **Domain Ceilings:** `idle_assets' <= U`, `fs'.owed_fees <= U` (if `Some(fs)`), `economic_supply' <= U`, $E_{\text{hold}}' \le U$.
5. **Physical Custody, Pure Mint & Output:**
   - Physical underlying delta on `state_output` (or CIP-113 companion custody UTxO(s)): `+(g_in)`.
   - Pure share mint under `active_share_policy`: `+(exact_shares)` (`> 0`; and `tx.mint[P] == empty` if `Cip113Programmable`).
   - `receiver_output = r_ix` (disjoint from `state_output`): `value_of(tx.outputs[r_ix], share_asset) >= exact_shares`. **Zero `fee_output`.**

---

### 3.5 Op `2`: `Withdraw(net_assets, max_shares)`

1. **Gates:** `(execution_modes & 0x2) != 0`, `(eff_pause & 0x2) == 0`, `state_in.health ∈ {Healthy, Impaired, Closing(_, False)}`, `net_assets >= 1`, `max_shares >= 1`, $E_{\text{pre}} > 0$, $S_0 > 0$. **`terms.max_backing` is NEVER checked.**
2. **Quote (`quote_withdraw`, using $b_{\text{out,eff}}$ — `0` when `Closing(_, False)`):**
   $$f_{\text{out}} = \left\lceil \frac{\text{net\_assets} \cdot b_{\text{out,eff}}}{10{,}000} \right\rceil, \qquad g_{\text{req}} = \text{net\_assets} + f_{\text{out}}, \qquad s_{\text{in}} = \left\lceil \frac{g_{\text{req}} \cdot Y}{X} \right\rceil$$
3. **Slippage, Supply, Liquid Exit & Solvency Checks:**
   - Slippage & supply bounds: $1 \le s_{\text{in}} \le \text{max\_shares}$ and $s_{\text{in}} \le S_0$.
   - **Liquid Exit Constraint** (enforces `idle_assets' >= 0`): $\text{net\_assets} \le L$ (`state_in.idle_assets`).
   - **State Accounting & Post-Exit Equity Solvency:**
     - `idle_assets' = state_in.idle_assets - net_assets` ($\ge 0$).
     - `fs'.owed_fees = owed_fees_pre + f_out` (when `state_in.fees == Some(fs)`; else `state_out.fees = None`).
     - $E_{\text{hold}}' = E_{\text{pre}} - g_{\text{req}}$, `economic_supply' = S_0 - s_in`.
     - MUST satisfy $E_{\text{hold}}' > 0 \lor (E_{\text{hold}}' == 0 \land \text{economic\_supply}' == 0)$ (on `DirectCustody`, since $E_{\text{pre}} = \text{idle\_assets} - \text{owed\_fees}_{\text{pre}}$, $E_{\text{hold}}' \ge 0$ automatically guarantees `idle_assets' >= owed_fees'`; also prevents leaving circulating shares backed by zero equity when $V_a/V_s > E_{\text{pre}}/S_0$ after heavy loss).
     - **Full-Exit Accumulator Reset:** If `economic_supply' == 0` and `state_in.fees == Some(fs)`, reset **`fs'.fee_mgmt_rem = 0`** while **preserving `fs'.owed_fees = owed_fees_pre + f_out`** so the protocol can sweep `owed_fees` via `admin_logic::CollectFees(ClaimUnderlying)` (§3.1 step 2 / [CVS-CORE.md §5.1 step 9](./CVS-CORE.md)).
     - **Domain Ceilings:** `fs'.owed_fees <= U` (if `Some(fs)`).
4. **Physical Custody, Pure Burn & Output:**
   - Physical underlying delta on `state_output` (or CIP-113 companion custody UTxO(s)): `-(net_assets)`.
   - Pure share burn under `active_share_policy`: `-(s_in)` (`< 0`; and `tx.mint[P] == empty` if `Cip113Programmable`).
   - `receiver_output = r_ix` (disjoint from `state_output`): `value_of(tx.outputs[r_ix], terms.underlying) >= net_assets`. **Zero `fee_output`.**

---

### 3.6 Op `3`: `Redeem(exact_shares, min_assets)`

1. **Gates:** `(execution_modes & 0x2) != 0`, `(eff_pause & 0x2) == 0`, `state_in.health ∈ {Healthy, Impaired, Closing(_, False)}`, `exact_shares >= 1`, `min_assets >= 1`, $E_{\text{pre}} > 0$, $S_0 > 0$, `exact_shares <= S_0`. **`terms.max_backing` is NEVER checked.**
2. **Quote (`quote_redeem`, using $b_{\text{out,eff}}$ — `0` when `Closing(_, False)`):**
   $$g_{\text{out}} = \left\lfloor \frac{\text{exact\_shares} \cdot X}{Y} \right\rfloor, \qquad f_{\text{out}} = \left\lceil \frac{g_{\text{out}} \cdot b_{\text{out,eff}}}{10{,}000 + b_{\text{out,eff}}} \right\rceil, \qquad a_{\text{net}} = g_{\text{out}} - f_{\text{out}}$$
3. **Output, Slippage, Liquid Exit & Solvency Checks:**
   - Zero-output rejection: $g_{\text{out}} > 0 \land a_{\text{net}} > 0$.
   - Slippage protection: $a_{\text{net}} \ge \text{min\_assets}$.
   - **Liquid Exit Constraint** (enforces `idle_assets' >= 0`): $a_{\text{net}} \le L$ (`state_in.idle_assets`).
   - **State Accounting & Post-Exit Equity Solvency:**
     - `idle_assets' = state_in.idle_assets - a_net` ($\ge 0$).
     - `fs'.owed_fees = owed_fees_pre + f_out` (when `state_in.fees == Some(fs)`; else `state_out.fees = None`).
     - $E_{\text{hold}}' = E_{\text{pre}} - g_{\text{out}}$, `economic_supply' = S_0 - exact_shares`.
     - MUST satisfy $E_{\text{hold}}' > 0 \lor (E_{\text{hold}}' == 0 \land \text{economic\_supply}' == 0)$ (on `DirectCustody`, automatically guarantees `idle_assets' >= owed_fees'`).
     - **Full-Exit Accumulator Reset:** If `economic_supply' == 0` and `state_in.fees == Some(fs)`, reset **`fs'.fee_mgmt_rem = 0`** while **preserving `fs'.owed_fees = owed_fees_pre + f_out`** so the protocol can sweep `owed_fees` via `admin_logic::CollectFees(ClaimUnderlying)` (§3.1 step 2 / [CVS-CORE.md §5.1 step 9](./CVS-CORE.md)).
     - **Domain Ceilings:** `fs'.owed_fees <= U` (if `Some(fs)`).
4. **Physical Custody, Pure Burn & Output:**
   - Physical underlying delta on `state_output` (or CIP-113 companion custody UTxO(s)): `-(a_net)`.
   - Pure share burn under `active_share_policy`: `-(exact_shares)` (`< 0`; and `tx.mint[P] == empty` if `Cip113Programmable`).
   - `receiver_output = r_ix` (disjoint from `state_output`): `value_of(tx.outputs[r_ix], terms.underlying) >= a_net`. **Zero `fee_output`.**

---

### 3.7 Invariant `StateDatum` Fields & Mandatory Custody / Receipt Conservation

Every `sync_logic` transition MUST enforce on `state_out` at `tx.outputs[state_output]`:

| Field / Asset Invariant | Normative Transition |
|---|---|
| `magic`, `wire_version`, `vault_id`, `config_version` | Strictly unchanged |
| `sequence` | `state_in.sequence + 1` (MUST be $\le U$) |
| `idle_assets`, `economic_supply` | Updated per §3.1–§3.6 (`idle_assets' = idle_assets + g_in` on Entry, `idle_assets - a_net` on Exit; pure mint `+s_out` / pure burn `-s_in`) |
| `storage_lovelace` | **Strictly unchanged** (`V_state'(ADA)` preserves `storage_lovelace` exactly) |
| `health` | Strictly unchanged |
| `pause: Option<PauseState>` | **Auto-cleared to `None`** when `pause_expired(state_in, tx_lower)` (`state_in.pause == Some(p)` and `tx_lower >= p.expires_at`); otherwise **strictly unchanged** (`state_out.pause == state_in.pause`) |
| `fees: Option<FeeState>` | **`None` remains `None`** (zero-cost fast-path skip). When `Some(fs)` (5 fields): `fs'.owed_fees`, `fs'.fee_mgmt_rem`, `fs'.last_fee_timestamp`, `fs'.hwm_num`, and `fs'.hwm_den` updated per §3.1–§3.6 (unified accrual of entry/exit/mgmt/perf fees into `fs'.owed_fees`; exact post-fee virtual HWM & re-entry bootstrap HWM ratchet `(E_hold' + V_a, S' + V_s)` when $S_0 = 0 \to S' > 0$; `fs'.fee_mgmt_rem = 0` while preserving `fs'.owed_fees` on any normal full exit reaching `economic_supply' == 0`) |
| `managed: Option<ManagedState>` | **Strictly unchanged** (`state_out.managed == state_in.managed`: `None` for `DirectCustody`; `Some(ms)` for `ManagedVault`, preserving `ms.strategy_nonce`, `ms.deployed_value`, `ms.liabilities`, `ms.nav_anchor_num`, `ms.nav_anchor_den`, and `ms.position_slots` verbatim — preserving Mode 2 Pull-Oracle NAV validity and eliminating redemption amplification, deposit-padding CB distortion, and chained-tx salami attacks!) |
| `epoch: Option<EpochState>` | Strictly unchanged (`None` or `Some(ep)` with `ep.phase == Open (0)`) |
| **Mandatory Tier-1 Receipt Conservation** | **`without_underlying_and_ada(V_state') == without_underlying_and_ada(V_state)`** (preserves `1 (P, "STATE")` and all Tier-1 `qTokens` / LP tokens / child vault shares verbatim; zero foreign tokens under `DirectCustody`) |
| **Standard Physical Custody (`underlying_cip113 == None`)** | Exact match to [CVS-CORE.md §4.2](./CVS-CORE.md) on `tx.outputs[state_output]`: `V_state'(ADA) = idle_assets' + storage_lovelace` (if `Ada`) or `V_state'(u) = idle_assets'`, `V_state'(ADA) = storage_lovelace` (if `NativeAsset(u)`) |
| **CIP-113 Companion Custody (`underlying_cip113 == Some(ref)`)** | `tx.outputs[state_output]` holds `V_state'(ADA) == storage_lovelace` (+ `1 (P, "STATE")` & conserved Tier-1 receipts). Across all inputs and outputs at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(P))))`, net underlying change equals exact `idle_assets' - idle_assets` (`+g_in` on Entry, `-a_net` on Exit), continuing companion ADA satisfies `V_custody_out(ADA) >= V_custody_in(ADA)`, and `Withdraw(Script(P))` co-enforces global companion conservation ([CVS-CORE.md §4.2](./CVS-CORE.md)) |

---

## 4. Normative ERC-4626 Limit Functions (`maxDeposit`, `maxMint`, `maxWithdraw`, `maxRedeem`)

CVS-3 defines **exact, total, $O(1)$ closed-form, deterministic** limit functions matching on-chain `sync_logic` acceptance boundaries to the single base unit under the unified `owed_fees` model.

### 4.1 Shared Pre-Computation (At Query Time $t_{\text{now}}$)

Given `(config, state, t_now)` (and fresh valuation $E_0$ for `ManagedVault`):
1. If **`state.sequence == U`** (`2^128 - 1`), return **`0`** for all four functions (next `sequence' = state.sequence + 1` would overflow `UQty`).
2. Compute `eff_pause = effective_pause_flags(state, t_now)` (§1.2).
3. If `state.epoch == Some(ep)` and `ep.phase != Open (0)` (Tier-2 epoch locked), or if `ManagedVault` true per-share virtual NAV circuit breaker fails (§3.1 step 1), return **`0`** for all four functions.
4. If `state.fees == Some(fs)` AND `(terms.fees.management_bps > 0 || terms.fees.performance_bps > 0)` AND `t_now < fs.last_fee_timestamp`, return **`0`** for all four functions (mirrors the on-chain `tx_lower >= fs.last_fee_timestamp` requirement in §3.1 step 2; when `state.fees == None`, skip step 5 with `owed_fees_pre = 0`).
5. Run deterministic fee crystallization (§3.1 step 2 / [CVS-CORE.md §5.1](./CVS-CORE.md)) at $t_{\text{now}}$. Note that the hyperbolic long-idle cap and $\Pi \le E_1$ cap ensure $F_{\text{total}} < E_{\text{hold},0}$ unconditionally. If $\text{owed\_fees}_{\text{pre}} > U$, return **`0`** for all four functions.
6. Let $E = E_{\text{pre}}$, $S = S_0$, $I = \text{state.idle\_assets}$, $L = I$, $O_{\text{fee}} = \text{owed\_fees}_{\text{pre}}$, $X = E + V_a$, $Y = S + V_s$, $U = 2^{128} - 1$, and $b_{\text{out,eff}} = 0$ if `state.health == Closing(_, False)` else `terms.fees.exit_bps`.

> **Exact Algebraic Identities Used Below** (for integer $n, g, a, B = 10{,}000$, $b \in [0, 9999]$):
> - $g - \text{feeTotal}(g, b) = \left\lfloor \frac{g \cdot B}{B + b} \right\rfloor \le k \iff g \le \left\lfloor \frac{(k + 1)(B + b) - 1}{B} \right\rfloor$
> - $a + \text{feeRaw}(a, b) = \left\lceil \frac{a \cdot (B + b)}{B} \right\rceil \le k \iff a \le \left\lfloor \frac{k \cdot B}{B + b} \right\rfloor$
> - $\left\lfloor \frac{n \cdot P}{Q} \right\rfloor \le k \iff n \le \left\lfloor \frac{(k + 1) Q - 1}{P} \right\rfloor$, and $\left\lceil \frac{n \cdot P}{Q} \right\rceil \le k \iff n \le \left\lfloor \frac{k \cdot Q}{P} \right\rfloor$.

### 4.2 `maxDeposit(receiver) -> UQty`

Returns the exact maximum `gross_assets` accepted by `SyncOp::Deposit`.

1. **Zero-Gates:** Return `0` if `(execution_modes & 0x1) == 0`, OR `(eff_pause & 0x1) != 0`, OR `state.health != Healthy`, OR **$\neg(E > 0 \lor (E == 0 \land S == 0))$** (i.e. $E < 0 \lor (E == 0 \land S > 0)$), OR **$E \ge U$**, OR (`max_backing == Some(cap)` and $E \ge \text{cap}$) (equivalently $E_{\text{room}} \le 0$, ensuring Mode-2 $E > U$ never produces a negative `UQty`!).
2. Let $E_{\text{room}} = \min(U, \text{cap}) - E$ if `max_backing == Some(cap)` else $U - E$, and $S_{\text{room}} = U - S$.
3. **Max Net Assets from Backing & Supply Ceilings:**
   $$a_{\text{sup}} = \left\lfloor \frac{(S_{\text{room}} + 1) X - 1}{Y} \right\rfloor, \qquad a_{\max} = \min(E_{\text{room}}, a_{\text{sup}})$$
   Invert $a_{\text{net}}(g) = g - \text{feeTotal}(g, b_{\text{in}}) \le a_{\max}$:
   $$g_1 = \left\lfloor \frac{(a_{\max} + 1)(10{,}000 + b_{\text{in}}) - 1}{10{,}000} \right\rfloor$$
4. **Idle Custody & Unified `owed_fees` Ceilings (`idle_assets' = I + g <= U` and `owed_fees' = O_fee + f_in(g) <= U`):**
   $$g_2 = \begin{cases} \left\lfloor \dfrac{(U - O_{\text{fee}})(10{,}000 + b_{\text{in}})}{b_{\text{in}}} \right\rfloor & \text{if } b_{\text{in}} > 0 \\ U & \text{if } b_{\text{in}} = 0 \end{cases}, \qquad g^* = \min(U - I,\; g_1,\; g_2)$$
5. **Zero-Output Boundary Check:** If $g^* \le 0$ or `quote_deposit(g*).s_out == 0` or `quote_deposit(g*).a_net == 0`, return **`0`**; else return **$g^*$**.

### 4.3 `maxMint(receiver) -> UQty`

Returns the exact maximum `exact_shares` accepted by `SyncOp::Mint`.

1. **Zero-Gates:** Identical to `maxDeposit` (§4.2 step 1, including $\neg(E > 0 \lor (E == 0 \land S == 0))$ and **$E \ge U$** / $E_{\text{room}} \le 0$ so Mode-2 $E > U$ never produces a negative `UQty`). Let $E_{\text{room}}$ and $S_{\text{room}} = U - S$ be as above.
2. **Max Net Assets from Idle Custody (`I + g_in <= U`), Backing Cap (`E + a_net <= min(U, cap)`), and `owed_fees` Ceiling (`O_fee + f_in <= U`):**
   $$a_{\text{idle}} = \left\lfloor \frac{(U - I) \cdot 10{,}000}{10{,}000 + b_{\text{in}}} \right\rfloor, \qquad a_{\text{fee}} = \begin{cases} \left\lfloor \dfrac{(U - O_{\text{fee}}) \cdot 10{,}000}{b_{\text{in}}} \right\rfloor & \text{if } b_{\text{in}} > 0 \\ U & \text{if } b_{\text{in}} = 0 \end{cases}$$
   $$a_{\max} = \min(a_{\text{idle}},\; E_{\text{room}},\; a_{\text{fee}})$$
3. **Invert $a_{\text{net}}(s) = \lceil s X / Y \rceil \le a_{\max}$ in Exact Closed Form:**
   $$s^* = \min\!\left(S_{\text{room}},\; \left\lfloor \frac{a_{\max} \cdot Y}{X} \right\rfloor\right)$$
4. Return **$s^*$** (guaranteed: `s* > 0 => a_net(s*) >= 1`, `Mint(s*, g_in(s*))` succeeds, and `Mint(s* + 1, ...)` fails).

### 4.4 `maxWithdraw(owner_shares) -> UQty`

Returns the exact maximum `net_assets` accepted by `SyncOp::Withdraw` for a holder with `owner_shares` ($s_{\text{bal}}$), using effective exit fee $b_{\text{out,eff}}$ (`0` when `Closing(_, False)`). **Explicitly separates holder equity $E$ from spendable liquidity $L = \text{idle\_assets}$!**

1. **Zero-Gates:** Return `0` if `(execution_modes & 0x2) == 0`, OR `(eff_pause & 0x2) != 0`, OR `state.health ∈ {Insolvent, Closing(_, True)}`, OR $E \le 0$, OR $S == 0$, OR $L == 0$, OR $s_{\text{bal}} == 0$.
2. Let $s_{\text{eff}} = \min(s_{\text{bal}}, S)$ and compute the owner's maximum gross asset entitlement:
   $$g_{\text{owner}} = \left\lfloor \frac{s_{\text{eff}} \cdot X}{Y} \right\rfloor$$
3. **Combine Share Entitlement, Holder Equity ($g_{\text{req}} \le E$), Spendable Liquidity ($a_{\text{net}} \le L$), and `owed_fees` Ceiling ($O_{\text{fee}} + f_{\text{out}} \le U$):**
   $$g_{\text{lim}} = \min(g_{\text{owner}}, E), \qquad a_1 = \left\lfloor \frac{g_{\text{lim}} \cdot 10{,}000}{10{,}000 + b_{\text{out,eff}}} \right\rfloor, \qquad a_2 = \begin{cases} \left\lfloor \dfrac{(U - O_{\text{fee}}) \cdot 10{,}000}{b_{\text{out,eff}}} \right\rfloor & \text{if } b_{\text{out,eff}} > 0 \\ U & \text{if } b_{\text{out,eff}} = 0 \end{cases}$$
   $$a^* = \min(a_1,\; L,\; a_2)$$
   *(Note: on `DirectCustody`, $E = I - O_{\text{fee}} \le L$, so $g_{\text{lim}} \le E$ automatically keeps `idle_assets' >= owed_fees'`; on `ManagedVault`, $a_{\text{net}} \le L$ caps cash payout at `idle_assets` while $f_{\text{out}}$ accrues into `owed_fees'`.)*
4. **Solvency Tie-Break:** If $a^* > 0$ and $E - g_{\text{req}}(a^*) == 0$ while $S - s_{\text{in}}(a^*) > 0$, decrement $a^* \leftarrow a^* - 1$.
5. Return **$a^*$**.

### 4.5 `maxRedeem(owner_shares) -> UQty` (and `maxWipeoutRedeem`)

Returns the exact maximum `exact_shares` accepted by `SyncOp::Redeem` for a holder with `owner_shares` ($s_{\text{bal}}$), using effective exit fee $b_{\text{out,eff}}$ (`0` when `Closing(_, False)`).

1. **Zero-Gates:** Return `0` if `(execution_modes & 0x2) == 0`, OR `(eff_pause & 0x2) != 0`, OR `state.health ∈ {Insolvent, Closing(_, True)}`, OR $E \le 0$, OR $S == 0$, OR $L == 0$, OR $s_{\text{bal}} == 0$.
2. **Compute Maximum Gross Output $g_{\max}$ (Holder Equity $g_{\text{out}} \le E$, Spendable Liquidity $a_{\text{net}}(g_{\text{out}}) \le L$, and `owed_fees` Ceiling $O_{\text{fee}} + f_{\text{out}}(g_{\text{out}}) \le U$):**
   $$g_{\text{liq}} = \left\lfloor \frac{(L + 1)(10{,}000 + b_{\text{out,eff}}) - 1}{10{,}000} \right\rfloor, \qquad g_{\text{fee}} = \begin{cases} \left\lfloor \dfrac{(U - O_{\text{fee}})(10{,}000 + b_{\text{out,eff}})}{b_{\text{out,eff}}} \right\rfloor & \text{if } b_{\text{out,eff}} > 0 \\ U & \text{if } b_{\text{out,eff}} = 0 \end{cases}$$
   $$g_{\max} = \min(E,\; g_{\text{liq}},\; g_{\text{fee}})$$
3. **Invert $g_{\text{out}}(s) = \lfloor s X / Y \rfloor \le g_{\max}$ in Exact Closed Form:**
   $$s_{\text{lim}}(g) = \left\lfloor \frac{(g + 1) Y - 1}{X} \right\rfloor, \qquad s^* = \min(s_{\text{bal}},\; S,\; s_{\text{lim}}(g_{\max}))$$
4. **Solvency Tie-Break ($O(1)$ Step-Down):**
   If $s^* > 0$ and $E - g_{\text{out}}(s^*) == 0$ while $S - s^* > 0$: recompute $s^* = \min(s_{\text{bal}}, S, s_{\text{lim}}(E - 1))$ (or `0` if $E == 1$).
5. **Zero-Output Boundary Check:** If $s^* == 0$ or `quote_redeem(s*).a_net == 0`, return **`0`**; else return **$s^*$**.

> **Insolvent Wipeout Limit (`maxWipeoutRedeem(owner_shares)` via `admin_logic` Tag `4`):**  
> When `state.health == Insolvent` or `Closing(_, True)` (or `Closing(t, False)` with $t_{\text{now}} \ge t$ and `(e_hold <= 0 || quote_redeem(S).a_net == 0)`), normal `sync_logic` exits (`maxWithdraw`, `maxRedeem`) return `0`. Off-chain SDKs and `@cvs/indexer` expose `maxWipeoutRedeem` targeting **`admin_logic::InsolventWipeoutRedeem`** ([CVS-CORE.md §6.3](./CVS-CORE.md)), which is universally available on **all** vaults regardless of `modules.sync_logic` and returns $\min(s_{\text{bal}}, S_0)$ when eligible (and `state.sequence < U`), else `0`.

> **Conformance Equivalence & Binary-Search Verification Note:**  
> For any returned value $v > 0$, executing the corresponding `SyncOp` at $v$ MUST succeed and executing at $v + 1$ MUST fail. When cross-checking closed-form outputs against a 128-bit binary search, implementations MUST apply binary search **ONLY to the monotonic upper-bound predicate** (ignoring lower-bound zero-output floors such as `s_out > 0` / `a_net > 0`, which are non-monotonic near `0`, and checking the zero-output floor once at the resulting candidate $v^*$), AND for `maxWithdraw` / `maxRedeem` MUST **check full exit $s = S$ separately whenever $s_{\text{bal}} \ge S$** (because post-exit solvency $E' > 0 \lor (E' == 0 \land S' == 0)$ is discontinuous at $s = S$: partial exits with $E' == 0, S' > 0$ fail while a full exit with $E' == 0, S' == 0$ succeeds).

---

## 5. 1-Tx Composable Valuation v1 & Vault-of-Vaults Composition

When `terms.accounting_profile == ManagedVault { valuation_validator, max_valuation_age_ms, max_nav_deviation_bps, allowed_adapters }`, `sync_logic` consumes live portfolio NAV in the **same single transaction** using Unified Valuation v1 ([wire.cddl §4](./vectors/wire.cddl), [CVS-MANAGED.md](./CVS-MANAGED.md)).

### 5.1 Single-Pass `ValuationEnvelope` Decoding (Zero Evidence Re-Validation)

```cddl
valuation_envelope = #6.121([
  magic: magic_bytes,                  ; 0x43545653
  wire_version: wire_version,          ; 3
  claims: [* valuation_claim],         ; 1..16 claims
  evidence: any                        ; Opaque provider proof — NEVER inspected by sync_logic!
])
```

`sync_logic` performs **strict single-pass consumer decoding**:
1. Look up the redeemer entry in `tx.redeemers` for key `Withdraw(Script(valuation_validator))`. (Its presence in `tx.withdrawals` guarantees the Cardano ledger executes `valuation_validator`, which bears sole responsibility for verifying `evidence`.)
2. Decode **only** the outer `Constr 0` 4-tuple `[magic, wire_version, claims, _evidence]`, immediately discarding `_evidence` as opaque Plutus `Data`. `sync_logic` MUST NEVER traverse, hash, or run bounded-data checks over `_evidence`.
3. Verify `magic == 0x43545653`, `wire_version == 3`, and `1 <= len(claims) <= 16`.
4. Locate a `ValuationClaim::PortfolioNAV` (Tag `1`) matching:
   - `claim.vault_id == state_in.vault_id`
   - `claim.denom_asset == terms.underlying`
   - Exact signed consistency: `claim.net_equity == claim.gross_assets - claim.total_liabilities` and `claim.net_equity` within `SQty` (`[-(2^128 - 1), 2^128 - 1]`).
5. **Accepted `NavBasis` Modes in `sync_logic` (Zero Overwrite of Anchored Book Fields):**
   - **Mode 1 — `OnChainSnapshot(state_ref)` (Tag `0`):**
     - MUST satisfy `state_ref == redeemer.state_input_ref` (exact UTxO binding, single-use replay-proof).
     - `claim.net_equity` represents **total portfolio net equity** (including `state_in.idle_assets` plus all on-chain positions minus `claim.total_liabilities`):
       $$E_0 = \text{claim.net\_equity}$$
   - **Mode 2 — `StrategyNonceExternal(nonce)` (Tag `1`):**
     - Requires `state_in.managed == Some(ms)` and MUST satisfy `nonce == ms.strategy_nonce` (binds external valuation to the exact custody epoch; remains valid across concurrent sync deposits/withdrawals that do not move external capital, and automatically invalidates on `Allocate`/`Unwind`/`Harvest`/`Rebalance`).
     - `claim.net_equity` represents **net external equity** (`gross_external - total_external_liabilities`, excluding `state_in.idle_assets`):
       $$E_0 = \text{state\_in.idle\_assets} + \text{claim.net\_equity}$$
       *(**NEVER** subtract `ms.liabilities` a second time—all external liabilities are already netted inside `claim.net_equity`!)*
   - **Mode 3 — `EpochAttested(epoch_id, sealed_seq, strategy_nonce)` (Tag `2`):** Strictly **rejected** by `sync_logic` (reserved for `epoch_logic` / `batch_logic`).
   - **Anchored State Rule:** In BOTH Mode 1 and Mode 2, `sync_logic` MUST preserve `state_out.managed == state_in.managed` strictly unchanged (keeping `ms.strategy_nonce`, `ms.deployed_value`, `ms.liabilities`, `ms.nav_anchor_num`, `ms.nav_anchor_den`, and `ms.position_slots` verbatim), and MUST enforce the true per-share virtual NAV circuit breaker (§3.1 step 1) comparing live virtual price $p_0 = (E_{\text{hold},0} + V_a) / (S_0 + V_s)$ against anchored ratio $p_{\text{anchor}} = \text{ms.nav\_anchor\_num} / \text{ms.nav\_anchor\_den}$ via $|(E_{\text{hold},0} + V_a) \cdot \text{ms.nav\_anchor\_den} - (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num}| \cdot 10{,}000 \le (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num} \cdot \text{max\_nav\_deviation\_bps}$ (eliminating redemption amplification and deposit-padding CB distortion).

### 5.2 Strict `[valid_from, valid_to)` Validity Containment & Freshness

Normalize Plutus V3's `tx.validity_range` (`Interval(LowerBound(Finite(l), inc_l), UpperBound(Finite(u), inc_u))`) to a strictly half-open millisecond interval $[\text{tx\_lower}, \text{tx\_upper})$:
- Require BOTH bounds to be finite (`Finite`).
- $\text{tx\_lower} = l$ if `inc_l` else $l + 1$.
- $\text{tx\_upper} = u + 1$ if `inc_u` else $u$.
- Require $\text{tx\_lower} < \text{tx\_upper}$ (non-empty interval).

Verify against `claim.validity = ValidityWindow { valid_from, valid_to }`:
1. **Valid Half-Open Claim Window:** $\text{valid\_from} < \text{valid\_to}$.
2. **Containment ($\text{tx\_validity} \subseteq \text{claim.validity}$):**
   $$\text{valid\_from} \le \text{tx\_lower} \;\land\; \text{tx\_upper} \le \text{valid\_to}$$
3. **Max Age Bound:**
   $$\text{valid\_to} - \text{valid\_from} \le \text{accounting\_profile.max\_valuation\_age\_ms}$$

Because $\text{valid\_from} \le \text{tx\_lower} < \text{tx\_upper} \le \text{valid\_to}$, bounding the claim's total width by `max_valuation_age_ms` guarantees that the valuation is never older than `max_valuation_age_ms` at any execution instant within the transaction's validity window. (Whenever `management_bps > 0`, `tx_upper - tx_lower <= terms.max_tx_validity_ms` is ALSO enforced per §3.1 step 2.)

### 5.3 Vault-of-Vaults 1-Tx Atomic Composition Walkthrough

Consider **Vault B** (a `ManagedVault` running `sync_logic` with underlying `ADA`) holding $q_A$ shares of **Vault A** (a CVS-3 vault with underlying `ADA`) as a Tier-1 receipt position on Vault B's `StateDatum` UTxO. A user deposits into or redeems from Vault B in **one atomic transaction with zero UTxO contention on Vault A**:

```text
Reference Inputs (Read-Only):
  • Vault A ConfigDatum (1 (P_A, "CONFIG")) & Vault A StateDatum (1 (P_A, "STATE"))  [NOT SPENT!]
  • Vault B ConfigDatum (1 (P_B, "CONFIG"))

Withdraw-Zero Dependency Chain (All in ONE Transaction):
  1. Withdraw(Script(va_price_adapter)) -> 0
     • Reads Vault A's referenced Config + State (and Vault A's own PortfolioNAV if ManagedVault)
     • Enforces child health & circuit-breaker propagation per CVS-MANAGED §4.5.C
     • Crystallizes Vault A's fees at tx_lower, computes PreviewRedeem(q_A -> a_A_net)
       (or ConvertToAssets(q_A -> a_A_val) per Vault B's valuation policy)
     • Emits ValuationEnvelope containing ValuationClaim::AssetPrice [Constr 0]:
         { market_id: (P_A, "STATE"), subject_asset: share_A, denom_asset: ADA,
           validity: [v_from, v_to), assertions: [PreviewRedeem(q_A, a_A_net)] }

  2. Withdraw(Script(vb_valuation_validator)) -> 0
     • Single-pass decodes va_price_adapter's AssetPrice claim (never re-validating Vault A evidence)
     • Verifies Vault B holds q_A of share_A (in Vault B's State UTxO or PositionSlot)
     • Sums Vault B's idle_assets + a_A_net (+ any other positions - liabilities) -> E_B
     • Emits ValuationEnvelope containing ValuationClaim::PortfolioNAV [Constr 1]:
         { vault_id: P_B, denom_asset: ADA, basis: OnChainSnapshot(state_B_ref),
           validity: [v_from, v_to), gross_assets, total_liabilities, net_equity: E_B }

  3. Withdraw(Script(sync_logic)) -> 0
     • Single-pass decodes vb_valuation_validator's PortfolioNAV claim
     • Verifies containment [tx_lower, tx_upper) ⊆ [v_from, v_to), age <= max_valuation_age_ms,
       and true per-share virtual NAV circuit breaker vs. Vault B's anchored state.managed (nav_anchor_num, nav_anchor_den)
     • Executes Vault B's Deposit / Mint / Withdraw / Redeem at live atomic NAV E_B
     • Spends Vault B's StateDatum -> StateDatum' (preserving Tier-1 share_A receipts verbatim)
       and mints/burns Vault B's shares via Vault B's active share policy
```

**Properties & Practical Conway Limits:**
- **Zero Contention on Child Vault A:** Vault A's `State` UTxO is referenced read-only, so arbitrary parent vaults can price Vault A concurrently in the same block.
- **Child Health & Circuit-Breaker Propagation:** Child vault `Insolvent` / `Impaired` status and circuit-breaker propagation across nested vaults MUST follow [CVS-MANAGED.md §4.5.C](./CVS-MANAGED.md) so a distressed child vault cannot silently misprice its parent.
- **Realistic Single-Tx Depth:** Under Cardano Conway's **14M memory units / 16 KB** per-transaction limits, realistic single-transaction Mode-1 Vault-of-Vaults nesting depth is **2–3 levels** (e.g., leaf vault $\to$ meta-vault $\to$ index vault). Deeper hierarchies SHOULD compose via Mode 2 (`StrategyNonceExternal`) or Mode 3 (`EpochAttested`).
- **No Double Fee/Evidence Cost:** Every consumer performs single-pass header decoding on upstream `ValuationEnvelope`s.

---

## 6. Security & Composition Invariants

1. **1-to-1 Guard Binding & Double-Satisfaction Immunity Without Compositional Bans:**
   - `state_guard` reads `tx.redeemers[Withdraw(Script(h_sync))]` to bind `fields[2] == vault_id && fields[3] == own_out_ref`, eliminating cross-vault delegation hijack.
   - Pairwise disjoint output indices (`state_output != receiver_output`), singleton beacon threading (`1 (P, "STATE")`), exact physical custody deltas, exact pure share-policy mint/burn deltas (`+s_out` / `-s_in`), and zero user `fee_output` eliminate double-satisfaction across arbitrary foreign scripts while allowing `receiver_output` to carry arbitrary DeFi datums.
   - `sync_logic` and `state_guard` MUST NEVER reject transactions for containing extra inputs, extra outputs, extra `tx.withdrawals`, or auxiliary metadata.
2. **Mandatory Tier-1 Receipt & CIP-113 Custody Conservation:**
   - Every `sync_logic` transition enforces `without_underlying_and_ada(V_state') == without_underlying_and_ada(V_state)`, preventing theft or injection of Tier-1 receipt tokens (`qTokens`, LP tokens, child vault shares).
   - When `terms.underlying_cip113 == Some(ref)`, companion custody UTxO(s) at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(P))))` enforce exact underlying delta `idle_assets' - idle_assets` (`+g_in` on Entry, `-a_net` on Exit) and continuing ADA preservation.
   - When `share_profile == Cip113Programmable(...)`, `tx.mint[P]` MUST be empty and share supply changes occur solely on the separate CIP-113 `share_policy` validated via withdraw-zero `issuance_logic` (not `transfer_validator`).
3. **`max_backing` Never Blocks Exits & Closure Never Deadlocks:**
   - `terms.max_backing` is enforced **only** on `Deposit` (`0`) and `Mint` (`1`). `Withdraw` (`2`) and `Redeem` (`3`) MUST succeed even when $E_{\text{pre}} > \text{max\_backing}$ or $E_{\text{hold}}' > \text{max\_backing}$.
   - During `Closing(_, False)`, `effective_exit_bps = 0` unconditionally so exit fees can never deadlock final share redemption; when insolvent (`Insolvent` or `Closing(_, True)`) or when residual dust yields zero redeem output after `close_after`, `admin_logic::InsolventWipeoutRedeem` ([CVS-CORE.md §6.3](./CVS-CORE.md)) provides universal share burning on all vaults.
4. **Unified `owed_fees`, Zero-Griefing Crystallization, Solvency Precondition & Anti-Salami Anchor:**
   - `state.fees: Option<FeeState>` (5 fields: `owed_fees`, `fee_mgmt_rem`, `last_fee_timestamp`, `hwm_num`, `hwm_den`) enables a zero-cost fast-path skip when `None` (zero-fee vaults); when `Some(fs)`, `tx_upper - tx_lower <= terms.max_tx_validity_ms` when `management_bps > 0` blocks validity-width fee evasion.
   - All four fees (entry, exit, management, and HWM performance) accrue purely into `fs.owed_fees` with zero user `fee_output` UTxO and zero per-tx fee-share minting (claimed in bulk via `admin_logic::CollectFees` or `managed_logic::CheckpointNAV` as `ClaimUnderlying` or `ClaimFeeShares`). Within `Some(fs)`, `fs.fee_mgmt_rem`, hyperbolic long-idle cap, virtual-offset HWM with $\Pi \le E_1$ cap, exact post-fee virtual HWM, post-deposit re-entry bootstrap HWM ratchet `(E_hold' + V_a, S' + V_s)`, and full-exit `fs'.fee_mgmt_rem = 0` reset (while preserving `fs'.owed_fees` for protocol sweep) eliminate rounding griefing, dust loss, 5-year idle bricking, and HWM poisoning.
   - Entry solvency strictly requires $E_{\text{pre}} > 0 \lor (E_{\text{pre}} == 0 \land S_0 == 0)$ (preventing $X = 0$ division-by-zero when $E = -V_a, S = 0$), Dynamic Solvency Guard checks $E_{\text{hold},0} = E_0 - \text{owed}_0 \le 0 \land S_0 > 0$ (where $\text{owed}_0 = \text{fs.owed\_fees}$ for `state_in.fees == Some(fs)`, else `0`), and post-exit solvency requires $E_{\text{hold}}' > 0 \lor (E_{\text{hold}}' == 0 \land S' == 0)$ (automatically guaranteeing `idle_assets' >= owed_fees'` on `DirectCustody`).
   - Preserving `state.managed: Option<ManagedState>` strictly unchanged (`state_out.managed == state_in.managed`, anchoring `ms.nav_anchor_num`, `ms.nav_anchor_den`, `ms.deployed_value`, `ms.liabilities`, `ms.strategy_nonce`, and `ms.position_slots`) during `sync_logic` and checking `max_nav_deviation_bps` on the true per-share virtual NAV ratio `(E_hold_0 + V_a)/(S_0 + V_s)` vs. `ms.nav_anchor_num / ms.nav_anchor_den` eliminates redemption amplification, deposit-padding CB distortion, and single-block chained-tx salami attacks.
5. **Non-Key, Multisig, DAO & Native Plutus V3 Address Compatibility:**
   - `StateDatum` uses native Plutus V3 `Address(Script(state_guard), terms.stake_ref)` (`Option<Inline(Credential)>`, rejecting legacy `Pointer` addresses).
   - `sync_logic` imposes zero restrictions on caller input credentials or on `receiver_output` address shapes (Enterprise, Base, Script, Native Multisig, DAO, or CIP-113 programmable addresses are all natively supported).
6. **Replay, Staleness & Auto-Clearing Pause Safety:**
   - `SyncLogicRedeemer.state_input_ref` (bound 1-to-1 by `state_guard`), `sequence' = sequence + 1 <= U`, and strictly preserved `state.managed` (including `ms.strategy_nonce`) prevent replay while preserving Mode 2 external NAV validity across concurrent sync user traffic.
   - Bounded `state.pause: Option<PauseState { flags: 1..15, expires_at }>` both evaluates to `0` AND auto-clears `state_out.pause = None` once `tx_lower >= p.expires_at`, guaranteeing no lost or malicious `pause_authority` can permanently halt exits or leave stale pause state on-chain.
