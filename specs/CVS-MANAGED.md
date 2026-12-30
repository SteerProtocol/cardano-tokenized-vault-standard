# CVS-MANAGED: Managed Vault Accounting, Strategy Custody & Unified Valuation v1 Specification (CVS-WIRE-3)

**Status:** Normative Specification — CVS-3 (CVS-WIRE-3)  
**Wire Version:** `CVS-WIRE-3` (`magic = 0x43545653`, `wire_version = 3`)  
**Canonical Schema:** [wire.cddl](./vectors/wire.cddl) | [CVS-CORE.md](./CVS-CORE.md)

---

## 1. Scope, Accounting Perimeter & Hybrid Custody

`CVS-MANAGED` normatively specifies how a Cardano Vault Standard (CVS-3) vault configured with `terms.accounting_profile == ManagedVault(...)` deploys capital into external Cardano protocols (or off-chain/cross-chain venues), accounts for strategy cash flows without manipulable manual PnL, prevents UTxO custody collisions, enforces an anchored per-share NAV circuit breaker, and computes live Net Asset Value (NAV) via **Unified Valuation v1**.

A vault enables the managed profile in `ConfigDatum.terms.accounting_profile` ([wire.cddl §1](./vectors/wire.cddl)):

```text
accounting_profile = Constr 1 [
  valuation_validator   : hash28,     ; Withdraw-zero Unified Valuation v1 provider script
  max_valuation_age_ms  : posix_ms,   ; Mandatory upper bound on claim.validity TTL
  max_nav_deviation_bps : bps,        ; 0 = disabled; >0 = per-share virtual NAV circuit breaker vs anchor
  allowed_adapters      : [* hash28]  ; 0..16 allowlisted strategy adapter withdraw-zero scripts
]
```

**Genesis & Upgrade Preconditions (per [CVS-CORE.md §2.4 & §8](./CVS-CORE.md)):**
- `StateDatum.managed` MUST be `Some(ms)` (`ManagedState`, [wire.cddl §3](./vectors/wire.cddl)) for `ManagedVault` and `None` for `DirectCustody`, making `DirectCustody` with non-zero managed fields unrepresentable at the type level.
- `ConfigDatum.modules.managed_logic` MUST be `Some(managed_hash)`.
- `ConfigDatum.governance.manager` MUST be `Some(manager_auth)`.
- `len(allowed_adapters) <= 16` with no duplicate script hashes.
- `max_valuation_age_ms > 0`.
- If `mp.max_nav_deviation_bps > 0`, **`ConfigDatum.governance.admin` MUST be `Some(_)`** (so a circuit-breaker trip to `Impaired` is always recoverable and can never permanently brick an immutable vault; per [CVS-CORE.md §2.4](./CVS-CORE.md)).
- If `terms.fees.management_bps > 0`, **`terms.max_tx_validity_ms > 0`** (blocking validity-width fee evasion).

---

### 1.1 Formal Accounting Identity, Physical Custody Parity & Liquidity Separation

CVS-3 strictly separates **Net Asset Value (NAV / Net Equity $E$)**, which governs share pricing, from **Spendable Liquidity (`idle_assets` $L$)**, which governs immediate redemptions and capital allocations.

For a `ManagedVault`, `StateDatum` carries core fields `(idle_assets, economic_supply, storage_lovelace)`, mandatory `state.managed == Some(ms)` (`ManagedState { strategy_nonce, deployed_value, liabilities, nav_anchor_num, nav_anchor_den, position_slots }`), optional `state.fees: Option<FeeState>` (`owed_fees, fee_mgmt_rem, last_fee_timestamp, hwm_num, hwm_den`, defaulting all fee counters to `0` when `None`), and optional `state.pause: Option<PauseState { flags: 1..15, expires_at }>`:

1. **Physical Custody Partition (Unified `idle_assets`, Parity with [CVS-CORE.md §4.2](./CVS-CORE.md)):**
   - **Standard Native / ADA Underlying (`terms.underlying_cip113 == None`):**
     - If `terms.underlying == Ada`:
       $$V_{\text{state}}(\text{ADA}) = \text{idle\_assets} + \text{storage\_lovelace}$$
     - If `terms.underlying == NativeAsset(u_p, u_n)`:
       $$V_{\text{state}}(u_p, u_n) = \text{idle\_assets}, \qquad V_{\text{state}}(\text{ADA}) = \text{storage\_lovelace}$$
     - `StateDatum` MUST hold exactly `1 (vault_id, "STATE")`. Under `ManagedVault`, `StateDatum` MAY additionally hold non-CIP-113 **Tier-1 fungible receipt tokens** placed there by allowlisted strategy adapters (see §1.2).
   - **CIP-113 Programmable Underlying (`terms.underlying_cip113 == Some(ref)`):**
     - `StateDatum` UTxO holds `1 (vault_id, "STATE")`, `V_state(ADA) == storage_lovelace`, and any non-CIP-113 Tier-1 receipt tokens.
     - Physical underlying (`idle_assets`) resides in companion custody UTxO(s) at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(vault_id))))` (using `vault_mint(seed)` as the vault's CIP-113 custody stake credential).
     - **Companion Conservation Rule:** Every `managed_logic` transition AND `vault_mint`'s `withdraw` handler MUST enforce that across all inputs and outputs at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(vault_id))))`, the net underlying change equals exact `idle_assets' - idle_assets` and continuing companion ADA is preserved (`V_custody_out(ADA) >= V_custody_in(ADA)`). `Withdraw(Script(vault_id))` is **forbidden** whenever the underlying delta is `0` (and on non-CIP-113 underlying) **EXCEPT** on (a) `lifecycle_logic::FinalizeClose` (per [CVS-CORE.md §4.2](./CVS-CORE.md)), and (b) manager-authorized Tier-1 receipt burn/swap ops `Unwind(None, _)` and `Rebalance` (`receipt_mode == 0`, `allow_zero_delta_withdraw = True`, while still strictly enforcing exact underlying delta and `V_custody_out(ADA) >= V_custody_in(ADA)`). `Allocate`, `Harvest`, `Unwind(Some(_), _)` (including permissionless post-deadline recovery), and `CheckpointNAV` ALL run with `allow_zero_delta_withdraw = False`, blocking unauthenticated CIP-113 Tier-1 receipt drains.
     - *(CIP-113 Tier-1 Receipts: If a vault holds CIP-113 programmable receipt tokens such as a child vault's `Cip113Programmable` shares, those receipts likewise reside at `Address(Script(child_pl_base), Some(Inline(Script(vault_id))))` and follow the same companion conservation invariant.)*
   - **Mandatory Tier-1 Receipt Isolation:**
     - On `CheckpointNAV` (and every non-strategy transition per [CVS-CORE.md §4.2](./CVS-CORE.md)), validators MUST enforce exact preservation of all non-underlying, non-ADA balances on `StateDatum`:
       $$\text{without\_underlying\_and\_ada}(V_{\text{state}'}) == \text{without\_underlying\_and\_ada}(V_{\text{state}})$$
     - On strategy transitions (`Allocate`, `Unwind`, `Harvest`, `Rebalance`), every non-underlying, non-ADA asset policy on `StateDatum` **not** explicitly governed by the participating `adapter_hash` MUST remain strictly unchanged, and `1 (vault_id, "STATE")` is ALWAYS preserved.

2. **Unified Net Equity Identity ($E \in \text{SQty}$) — Zero Double-Counting of Liabilities:**
   Across **all three** Unified Valuation v1 modes (§4.4), every `PortfolioNAV` claim satisfies:
   $$\text{claim.net\_equity} == \text{claim.gross\_assets} - \text{claim.total\_liabilities}$$
   and live equity $E$ is defined unambiguously with **zero double-counting of `ms.liabilities`**:
   - **Mode 1 (`OnChainSnapshot(state_ref)`):** `claim.gross_assets` is total vault gross (idle + Tier-1 receipts + Tier-2 slots, excluding `storage_lovelace`); `claim.total_liabilities` is all external liabilities:
     $$E_{\text{live}} = \text{claim.net\_equity}$$
   - **Mode 2 (`StrategyNonceExternal(strategy_nonce)`) & Mode 3 (`EpochAttested(epoch_id, sealed_seq, strategy_nonce)`):** `claim.gross_assets` is **ALL external deployed gross** (both Tier-1 receipts on `StateDatum` AND Tier-2 `ms.position_slots`, strictly excluding `idle_assets` and `storage_lovelace`); `claim.total_liabilities` is all external liabilities:
     $$E_{\text{live}} = \text{state.idle\_assets} + \text{claim.net\_equity}$$
     *(Consumers MUST NEVER subtract `ms.liabilities` a second time — all external liabilities are already deducted inside `claim.net_equity`!)*
   - **Anchored Book Identity & Per-Share Virtual NAV Anchor (`ms.nav_anchor_num`, `ms.nav_anchor_den`):** `ms.deployed_value` stores anchored **gross** external deployed value and `ms.liabilities` stores anchored external liabilities inside `state.managed == Some(ms)`, so across all three modes updating `(ms'.deployed_value, ms'.liabilities)` on `CheckpointNAV` (or `LockEpochReady`) satisfies $\text{state.idle\_assets} + \text{ms}'.\text{deployed\_value} - \text{ms}'.\text{liabilities} == E_0$ identically (and after an optional `ClaimUnderlying(amount, _)` sweep on `CheckpointNAV`, $\text{state}'.\text{idle\_assets} + \text{ms}'.\text{deployed\_value} - \text{ms}'.\text{liabilities} == E_0 - \text{amount}$ while holder equity $E_{\text{hold}}$ remains invariant). For circuit-breaker enforcement (§3.7), `ManagedState` additionally stores the exact rational per-share virtual NAV anchor `(ms.nav_anchor_num, ms.nav_anchor_den)` (`uqty_pos`, initialized at genesis to `(terms.virtual_assets, terms.virtual_shares)`), which is strictly decoupled from `idle_assets` — making the circuit breaker immune to both deposit padding and redemption amplification.
   - **Signed Domain, Unified `owed_fees` Deduction & Holder Insolvency:** $E$ and `ms.deployed_value` are signed `SQty` values ($[-(2^{128}-1),\, 2^{128}-1]$) and MUST NEVER be silently clamped to `0`. Letting `owed_fees` denote `fs.owed_fees` when `state.fees == Some(fs)` (and `0` when `state.fees == None`), net holder-attributable equity is ALWAYS $E_{\text{hold},0} = E_0 - \text{owed\_fees}$ ([CVS-CORE.md §4.2 & §5.1](./CVS-CORE.md)). Whenever holder equity $E_{\text{hold},0} \le 0$ while `economic_supply > 0`, the vault MUST transition to `health = Insolvent` (or `Closing(close_after, True)` if already `Closing`) and, when `state.fees == Some(fs)`, reset **`fs'.owed_fees = 0` and `fs'.fee_mgmt_rem = 0`** ([CVS-CORE.md §5.1 & §6](./CVS-CORE.md)).
   - **Liquidity Bound:** Any user `Withdraw`/`Redeem`/`Batch` or curator `Allocate` MUST satisfy:
     $$\text{cash\_outflow} \le \text{idle\_assets}$$
     and MUST NEVER encroach upon `storage_lovelace` *(on `ManagedVault`, spendable liquidity is `idle_assets` because any `owed_fees` exceeding `idle_assets` can always be claimed in bulk as fee shares via `CheckpointNAV(Some(ClaimFeeShares(...)))` — eliminating cash-starvation deadlocks!)*.

---

### 1.2 Hybrid Custody Topology

Cardano DeFi protocols fall into two fundamentally different custody classes. Attempting to force both into a single UTxO model causes either validator bloat or unrecoverable script collisions. CVS-3 adopts a **Hybrid Custody Topology**:

| Custody Tier | Where Assets Live | Tracked In | Intended Instruments |
|---|---|---|---|
| **Tier 1: Direct State Custody** | Directly inside the singleton `StateDatum` UTxO at `(Script(state_guard), terms.stake_ref)` (or CIP-113 companion custody UTxO for CIP-113 tokens) | `idle_assets`, `storage_lovelace` + fungible receipt balances on `State` | Underlying asset, fungible receipt tokens (`qTokens`, DEX LP tokens, child CVS-3 vault shares) with no external spend-script datum conflicts |
| **Tier 2: Delegated External Custody** | External protocol UTxOs or adapter escrow guard UTxOs carrying NFT/lineage-authenticated `PositionSlotDatum` (Tag 5, `#6.126`) | `ms.position_slots` (inside `state.managed == Some(ms)`, `0..16` `PositionSlot` records) + `allowed_adapters` withdraw-zero scripts | Async DEX orders & escrow (SundaeSwap V4, Minswap V2), CDPs & Stability Pools (Indigo V2), non-fungible lending positions, off-chain/cross-chain custodial venues |

#### Data Structures ([wire.cddl §3](./vectors/wire.cddl))
- **`PositionSlot` (embedded in `ManagedState.position_slots` inside `state.managed == Some(ms)`, `0..16` entries):**
  ```text
  position_slot = Constr 0 [
    slot_id            : hash32,            ; Unique slot ID (e.g. Blake2b-256 of allocation OutRef)
    adapter_hash       : hash28,            ; MUST be in accounting_profile.allowed_adapters
    deployed_principal : uqty,              ; Remaining principal allocated in underlying units
    deadline_posix_ms  : option<posix_ms>   ; Optional permissionless recovery deadline
  ]
  ```
- **`PositionSlotDatum` (Tag 5 / `#6.126` of `cvs_datum`, NFT/lineage-authenticated external UTxO):**
  ```text
  position_slot_datum = Constr 5 [
    magic         : h'43545653',
    wire_version  : 3,
    vault_id      : hash28,
    slot_id       : hash32,
    adapter_hash  : hash28,
    adapter_state : any                     ; Opaque adapter-specific Plutus Data
  ]
  ```

#### Why Hybrid Custody Solves Two Fundamental Cardano eUTxO Failure Modes
1. **Eliminates SundaeSwap V3-Style `count_orders` Script Collisions:**
   Many Cardano DEX and lending order validators count inputs or enforce strict datum/address exclusivity at their order script credential. By keeping `StateDatum` permanently isolated at `state_guard` and routing external orders through an allowlisted `Adapter` withdraw-zero script into a separate `adapter_output` (at the target protocol's order script or dedicated adapter escrow guard), `StateDatum` never shares a payment credential with external order UTxOs and never collides with external batcher/scooper invariants.
2. **Eliminates Global Deposit & Withdrawal Freezes While Orders Are In Flight:**
   Under Hybrid Custody, external async orders sit in tracked `position_slots` while `idle_assets` remains continuously spendable on `StateDatum`. Combined with the `strategy_nonce` invariant (§2), users can `Deposit`, `Mint`, `Withdraw`, `Redeem`, and settle `Batch` requests against `idle_assets` without waiting for in-flight external orders to scoop.

---

## 2. The `strategy_nonce` Invariant

`ManagedState.strategy_nonce` (`ms.strategy_nonce: uqty`, inside `state.managed == Some(ms)`) is the core synchronization primitive that decouples external portfolio valuation from concurrent user cash flows.

### 2.1 Normative Transition Rule
- **Genesis Value:** `ms.strategy_nonce == 0`.
- **Increment Rule (`+1`):** `ms'.strategy_nonce == ms.strategy_nonce + 1` **IF AND ONLY IF** `managed_logic` executes one of the four **capital-moving curator actions**:
  1. `0: Allocate`
  2. `1: Unwind`
  3. `2: Harvest`
  4. `3: Rebalance`
- **Strict Invariance Rule (`+0`):** `ms'.strategy_nonce == ms.strategy_nonce` on **ALL** other `StateDatum` transitions, including without exception:
  - User sync ops (`sync_logic`): `Deposit`, `Mint`, `Withdraw`, `Redeem`.
  - User async ops (`batch_logic`): `Batch`.
  - Core runtime admin & emergency ops (`admin_logic`): `CollectFees`, `TopUpReserve`, `SetPause`, `SetHealth`, `InsolventWipeoutRedeem`, `Recapitalize`; and lifecycle ops (`lifecycle_logic`): `ExecuteUpdate`.
  - Valuation checkpoint (`managed_logic`): `CheckpointNAV`.
  - Epoch lifecycle (`epoch_logic`): `SealEpoch`, `BeginRealizing`, `LockEpochReady`, `CompleteEpoch`, `AbortEpoch`.

### 2.2 Mathematical Proof of Cash-Flow Decoupling

Binding off-chain NAV attestations directly to the `StateDatum` `OutRef` fails under Cardano eUTxO concurrency: every user `Deposit`, `Withdraw`, or `Batch` consumes `StateDatum` and creates a new `OutRef`, immediately invalidating in-flight valuation proofs.

`strategy_nonce` eliminates this race mathematically:

> **Theorem (Exact External Portfolio Invariance Across Equal `strategy_nonce`).**  
> Let $\mathcal{P}_{\text{ext}}(\Sigma)$ denote the complete external portfolio in vault state $\Sigma$: ALL Tier-1 fungible receipt token balances held on `StateDatum` (or its CIP-113 companion custody UTxO), ALL Tier-2 `position_slots`, and ALL external protocol obligations (explicitly excluding `idle_assets` and `storage_lovelace`).  
> Let $\Sigma_0 \to \Sigma_1 \to \dots \to \Sigma_k$ be any valid sequence of CVS-3 state transitions.
>
> 1. **External Portfolio Constancy:** Every non-strategy CVS-3 logic module (`sync_logic`, `batch_logic`, `epoch_logic`, `admin_logic`, and `managed_logic::CheckpointNAV`) enforces strict token conservation `without_underlying_and_ada(V_state') == without_underlying_and_ada(V_state)` (and CIP-113 receipt conservation) and requires `ms'.position_slots == ms.position_slots`. None of these modules can move capital across the `idle_assets` $\leftrightarrow \mathcal{P}_{\text{ext}}$ boundary or invoke a strategy adapter. Therefore, if $\Sigma_0.\text{strategy\_nonce} = \Sigma_k.\text{strategy\_nonce} = n$, then:
>    $$\mathcal{P}_{\text{ext}}(\Sigma_0) = \mathcal{P}_{\text{ext}}(\Sigma_1) = \dots = \mathcal{P}_{\text{ext}}(\Sigma_k)$$
> 2. **Exact Live Equity Decomposition (Zero Liability Double-Counting):** Since $\mathcal{P}_{\text{ext}}$ is physically identical across $\Sigma_0, \dots, \Sigma_k$, its mark-to-market net value $\text{claim.net\_equity}(n, t) = \text{claim.gross\_assets}(n, t) - \text{claim.total\_liabilities}(n, t)$ at time $t$ depends *only* on external market prices at $t$ (bounded by `ValidityWindow`) and is completely independent of intervening user cash flows. Because $\Sigma_i.\text{idle\_assets}$ is exact on-chain at every state $\Sigma_i$ and all external liabilities are already netted inside $\text{claim.net\_equity}(n, t)$, live equity at every $\Sigma_i$ is exact with zero delta replay:
>    $$E_{\text{live}}(\Sigma_i, t) = \Sigma_i.\text{idle\_assets} + \text{claim.net\_equity}(n, t)$$
> 3. **Atomic Invalidation on Capital Movement:** The instant a curator executes `Allocate`, `Unwind`, `Harvest`, or `Rebalance`, `ms.strategy_nonce` advances from $n$ to $n + 1$. Any Mode 2 `StrategyNonceExternal(n)` or Mode 3 `EpochAttested(_, _, n)` valuation claim is immediately rejected (`n != ms.strategy_nonce`), making it structurally impossible to double-count assets transitioning between `idle_assets` and $\mathcal{P}_{\text{ext}}$. $\blacksquare$

---

## 3. Curator Strategy Actions (`managed_logic`, Withdraw-Zero)

All curator strategy actions and NAV checkpoints execute inside the shared, unparameterized withdraw-zero script `ConfigDatum.modules.managed_logic` (`Withdraw(Script(managed_logic))` with amount `0`).

### 3.1 Common Preconditions, Isolation & Health Gate

`managed_logic` redeemer ([wire.cddl §5.8](./vectors/wire.cddl)):
```text
managed_logic_redeemer = Constr 0 [
  magic           : h'43545653',
  wire_version    : 3,
  vault_id        : hash28,
  state_input_ref : out_ref,
  state_output    : uint,
  action          : managed_action
]
```

For all five strategy & NAV actions (`0..4`), `managed_logic` MUST verify:
1. **Header & 1-to-1 Guard/Module Binding:** `magic == 0x43545653`, `wire_version == 3`, referenced `ConfigDatum` carries `1 (vault_id, "CONFIG")` at `Script(config.modules.config_guard)`, `config.modules.managed_logic == Some(own_script_hash)`, and `config.terms.accounting_profile == ManagedVault(mp)`. (`state_guard` binds `fields[2] == vault_id && fields[3] == own_out_ref` 1-to-1 per [CVS-CORE.md §2.1](./CVS-CORE.md).)
2. **State Threading & Mandatory `ManagedState`:** `state_input_ref` is spent from `Address(Script(config.modules.state_guard), terms.stake_ref)` carrying `1 (vault_id, "STATE")`, `state.config_version == config.config_version`, `state.managed == Some(ms)`, `so_ix = redeemer.state_output`, and `tx.outputs[so_ix]` returns `1 (vault_id, "STATE")` to the exact same address with `state'.managed == Some(ms')`, `state'.sequence == state.sequence + 1`, and unchanged `(magic, wire_version, vault_id, config_version, epoch)`.
3. **Physical Custody & Receipt Isolation Invariants:**
   - `tx.outputs[so_ix]` (and the CIP-113 companion custody UTxO at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(vault_id))))` when `terms.underlying_cip113 == Some(ref)`) MUST strictly satisfy §1.1 / [CVS-CORE.md §4.2](./CVS-CORE.md). `managed_logic` scopes `receipt_mode` and CIP-113 companion `allow_zero_delta_withdraw = (receipt_mode == 0)` strictly per action:
     - `0: Allocate` (`receipt_mode = 1`, `allow_zero_delta_withdraw = False`): enforces `receipts_ge(out_r, in_r)` (manager-authorized; may add new Tier-1 receipt tokens, never remove existing ones).
     - `1: Unwind(Some(_), _)` (both full/permissionless post-deadline recovery and partial Tier-2 unwinds) and `2: Harvest` (`receipt_mode = 2`, `allow_zero_delta_withdraw = False`): enforce exact Tier-1 receipt preservation `out_r == in_r` and forbid zero-delta `Withdraw(Script(vault_id))`, blocking both junk-token injection on `StateDatum` and unauthenticated CIP-113 Tier-1 receipt drains.
     - `1: Unwind(None, _)` and `3: Rebalance` (`receipt_mode = 0`, `allow_zero_delta_withdraw = True`): manager-authorized Tier-1 receipt burn/swap (all non-governed policies still preserved by the participating adapter; exact underlying delta and `V_custody_out(ADA) >= V_custody_in(ADA)` always enforced).
     - `4: CheckpointNAV` (`receipt_mode = 2`, `allow_zero_delta_withdraw = False`): enforces exact Tier-1 receipt preservation `out_r == in_r`, forbids `Withdraw(Script(vault_id))` whenever `fee_claim != Some(ClaimUnderlying(_))` (underlying delta `0`), and when `fee_claim == Some(ClaimUnderlying(amount, _))` enforces companion custody net underlying delta `-amount` and `V_custody_out(ADA) >= V_custody_in(ADA)`.
   - On actions `0..3`, `state'.fees == state.fees` MUST remain completely unchanged; on `CheckpointNAV`, when `state.fees == None`, `state'.fees == None` (and when `state.fees == Some(fs)`, `fs'` updates strictly per §3.6).
   - `storage_lovelace` MUST remain strictly unchanged on actions `1..4`, and MAY only increase additively (`storage_lovelace' = storage_lovelace + added_storage_lovelace`) on `0: Allocate`.
4. **Zero-Mint Guard ([CVS-CORE.md §2.2](./CVS-CORE.md)):**
   - Actions `0..3` (`Allocate`, `Unwind`, `Harvest`, `Rebalance`) — and `4: CheckpointNAV` whenever `fee_claim != Some(ClaimFeeShares(_))` — MUST enforce **`tx.mint[vault_id] == empty`** AND (when `share_profile == Cip113Programmable(sp)`) **`tx.mint[sp.share_policy] == empty`**.
5. **Effective Pause Evaluation & Auto-Clear ([CVS-CORE.md §7.3](./CVS-CORE.md)):**
   - `StateDatum.pause: Option<PauseState { flags: 1..15, expires_at: posix_ms }>` makes unbounded pause or `Some(flags == 0)` unrepresentable at the type level. If `state.pause == Some(p)` and finite `tx_lower >= p.expires_at`: `effective_pause = 0` AND `managed_logic` MUST auto-clear `state'.pause = None`. Otherwise, `effective_pause = p.flags` when `state.pause == Some(p)` (else `0`) and `state'.pause = state.pause` remains unchanged.
   - Strategy actions `0..3` require `(effective_pause & 4) == 0` (`StrategyPaused` clear), except the permissionless post-deadline `Unwind` recovery path (§3.3).
6. **Epoch `Ready` Phase Isolation:**
   - **ALL five `managed_logic` actions (`0..4`, including `CheckpointNAV`) MUST be rejected whenever `state.epoch == Some(ep) && ep.phase == Ready (3)`** so locked epoch pricing `(locked_epoch_x, locked_epoch_y)` and `realized_exit_liquidity` cannot mutate mid-drain. For emergencies during `Sealed` or `Realizing`, use `epoch_logic::AbortEpoch` ([wire.cddl §5.10](./vectors/wire.cddl)).
7. **Health Gate Matrix** (aligned with [CVS-CORE.md §6.2](./CVS-CORE.md)):

| Action Tag | Action | Allowed `state.health` | Increments `strategy_nonce`? | Share Mint/Burn Allowed? |
|---:|---|---|:---:|:---:|
| `0` | `Allocate` | `Healthy` | **Yes (`+1`)** | **Forbidden** (`tx.mint` empty) |
| `1` | `Unwind` | `Healthy`, `Impaired`, `Insolvent`, `Closing(_)` | **Yes (`+1`)** | **Forbidden** (`tx.mint` empty) |
| `2` | `Harvest` | `Healthy`, `Impaired` | **Yes (`+1`)** | **Forbidden** (`tx.mint` empty) |
| `3` | `Rebalance` | `Healthy` | **Yes (`+1`)** | **Forbidden** (`tx.mint` empty) |
| `4` | `CheckpointNAV` | `Healthy`, `Impaired`, `Insolvent`, `Closing(_)` | **No (`+0`)** | Only on `Some(ClaimFeeShares(_))` |

*(Core runtime admin & emergency actions `0: CollectFees`, `1: TopUpReserve`, `2: SetPause`, `3: SetHealth`, `4: InsolventWipeoutRedeem`, `5: Recapitalize` live in `admin_logic`, Config-spending `0: ExecuteUpdate` and `1: FinalizeClose` live in `lifecycle_logic`, and genesis `InitVaultRedeemer` lives on `config_guard.withdraw` — [wire.cddl §5.7](./vectors/wire.cddl), [CVS-CORE.md §2.4, §6–§7](./CVS-CORE.md) — and NEVER increment `ms.strategy_nonce`.)*

---

### 3.2 Action `0`: `Allocate(adapter_hash, amount, new_slot, adapter_output, added_storage_lovelace)`

Moves liquid underlying from `StateDatum.idle_assets` (or the CIP-113 companion custody UTxO) into an external protocol or Tier-1 fungible receipt position via an allowlisted adapter, optionally topping up `storage_lovelace` to cover increased min-ADA requirements from new receipt tokens or `PositionSlot` datum growth.

**Normative Rules:**
1. **Authorization, Epoch Isolation & Health:** `satisfies(governance.manager, tx)`, `(effective_pause & 4) == 0`, `state.health == Healthy`, and `!(state.epoch == Some(ep) && ep.phase == Ready)`.
2. **Adapter Binding:** `adapter_hash ∈ mp.allowed_adapters` AND `Withdraw(Script(adapter_hash))` is present in `tx.withdrawals`.
3. **Liquidity Bounds:** `amount >= 1` (`uqty_pos`) AND `amount <= state.idle_assets`.
4. **Additive Min-ADA Storage Top-Up (`added_storage_lovelace: uqty`):**
   - `storage_lovelace' = state.storage_lovelace + added_storage_lovelace` (checked within `UQty`; strictly non-decreasing, eliminating `OutputTooSmallUTxO` / min-ADA starvation when adding new Tier-1 receipt policies or Tier-2 `PositionSlot` entries!).
   - Physical `V_state'(ADA)` reflects `storage_lovelace'` per §1.1 (for `Ada` underlying: `idle_assets' + storage_lovelace'`; for `NativeAsset` or CIP-113 underlying: `V_state'(ADA) == storage_lovelace'`).
5. **Disjoint Output Delivery:** `adapter_output != so_ix`, and `tx.outputs[adapter_output]` MUST receive at least `amount` of `terms.underlying` (exact target address, datum, slot lineage/NFT, and Tier-1 receipt verification are co-enforced by `adapter_hash`). When `terms.underlying_cip113 == Some(ref)`, companion custody UTxO net underlying delta MUST equal `-amount`.
6. **Slot Update:**
   - If `new_slot == Some(slot)`:
     - `len(ms.position_slots) < 16`.
     - `slot.adapter_hash == adapter_hash` and `slot.deployed_principal == amount`.
     - `slot.slot_id` MUST NOT already exist in `ms.position_slots`.
     - If `slot.deadline_posix_ms == Some(dl)`, require finite `tx_upper < dl`.
     - `ms'.position_slots == append(ms.position_slots, slot)`.
   - If `new_slot == None`: `ms'.position_slots == ms.position_slots` (Tier-1 fungible receipt mode; `adapter_hash` verifies the corresponding receipt tokens land on `tx.outputs[so_ix]` or CIP-113 companion custody).
7. **Accounting, Bounds & Nonce Transition (Book-Equity & Anchor Neutral):**
   Let $U = 2^{128} - 1 = 340282366920938463463374607431768211455$:
   $$\text{idle\_assets}' = \text{idle\_assets} - \text{amount}$$
   $$\text{ms}'.\text{deployed\_value} = \text{ms.deployed\_value} + \text{amount} \le 2^{128} - 1 \quad (\text{SQty upper bound})$$
   $$\text{ms}'.\text{strategy\_nonce} = \text{ms.strategy\_nonce} + 1 \le U$$
   `(ms'.nav_anchor_num, ms'.nav_anchor_den) == (ms.nav_anchor_num, ms.nav_anchor_den)` (unchanged), `ms'.liabilities == ms.liabilities`, `state'.economic_supply == state.economic_supply`, `state'.fees == state.fees`, `state'.health == Healthy`.
8. **Zero-Mint Guard:** `tx.mint[vault_id] == empty` (and `tx.mint[share_policy] == empty` for CIP-113 shares).

---

### 3.3 Action `1`: `Unwind(adapter_hash, returned_assets, closed_slot_id, new_or_updated_slot)`

Returns capital from an external position or Tier-1 fungible receipt back into `StateDatum.idle_assets`, performs a partial slot unwind, or transitions a Tier-1 receipt (such as an async DEX LP token) into a tracked Tier-2 async withdraw order (`PositionSlot`) across **all** health states.

> **Neutral Cash-vs-Book Transfer Invariant:**  
> `Unwind` takes **NO `realized_pnl` parameter**. It executes a strictly neutral cash-vs-book transfer (`idle_assets' = idle_assets + returned_assets`, `ms'.deployed_value = ms.deployed_value - returned_assets`, preserving anchored book equity $E' == E_{\text{prev}}$). This prevents book-equity manipulation by a compromised manager or permissionless post-deadline recoverer; objective mark-to-market P&L, circuit-breaker `Impaired` trips, and `Insolvent` transitions are settled exclusively by Unified Valuation v1 (`CheckpointNAV` or `LockEpochReady`).

**Normative Rules:**
1. **Health, Epoch Isolation & Adapter Binding:**
   - `state.health ∈ {Healthy, Impaired, Insolvent, Closing(_)}` (allowed across **ALL** health states so vaults can always liquidate positions during impairment, insolvency, or terminal closure).
   - Blocked when `state.epoch == Some(ep) && ep.phase == Ready` (permitted during `Open`, `Sealed`, and `Realizing`; use `epoch_logic::AbortEpoch` to exit a stalled `Sealed`/`Realizing` epoch).
   - `adapter_hash ∈ mp.allowed_adapters` AND `Withdraw(Script(adapter_hash))` is present in `tx.withdrawals`.
2. **Authorization & Permissionless Post-Deadline Recovery Rule:**
   - **Standard Path:** `satisfies(governance.manager, tx)` AND `(effective_pause & 4) == 0`.
   - **Permissionless Post-Deadline Recovery Path:** If `closed_slot_id == Some(sid)` AND `new_or_updated_slot == None`, let `slot` be the unique entry in `ms.position_slots` with `slot.slot_id == sid`. Whenever `slot.deadline_posix_ms == Some(dl)` and the transaction has a finite lower validity bound satisfying:
     $$\text{tx\_lower} \ge \text{dl}$$
     **ANY caller** MAY execute `Unwind` for `sid` **without** `governance.manager` authorization and **even when `StrategyPaused` is set**. The allowlisted `adapter_hash` verifies that the expired external order/position (or externally liquidated CDP per §5.1) is cancelled/settled with full recoverable proceeds (`returned_assets >= 0`) returned strictly to `StateDatum` (or CIP-113 companion custody). Because `Unwind` accepts zero arbitrary `realized_pnl`, and every Tier-2 slot unwind `Unwind(Some(_), _)` enforces `receipt_mode = 2` (`out_r == in_r`) with `allow_zero_delta_withdraw = False`, permissionless recovery cannot distort anchored NAV, forge health transitions, inject junk tokens onto `StateDatum`, or invoke `Withdraw(Script(vault_id))` to drain CIP-113 Tier-1 receipts. Only manager-authorized Tier-1 unwinds `Unwind(None, _)` execute with `receipt_mode = 0` (`allow_zero_delta_withdraw = True`).
3. **Slot Update (`closed_slot_id`, `new_or_updated_slot`) & No-Op Guard:**
   Require `returned_assets > 0 || closed_slot_id != None || new_or_updated_slot != None` (rejects empty nonce-churn spam), and validate one of the four legal transitions (always enforcing `len(ms'.position_slots) <= 16`):
   - **Full Tier-2 Slot Closure `(Some(sid), None)`:** `sid` MUST exist in `ms.position_slots` with `slot.adapter_hash == adapter_hash`; `ms'.position_slots` removes `sid` while preserving all other slots. (`returned_assets >= 0` — permits `0` when an Indigo CDP was fully liquidated or an order suffered 100% external loss as verified by `adapter_hash`.)
   - **Partial Tier-2 Slot Unwind `(Some(sid), Some(upd))`:** `sid` MUST exist with `slot.adapter_hash == adapter_hash`; `upd.adapter_hash == adapter_hash`; `upd.deployed_principal < slot.deployed_principal` (strict principal reduction verified by `adapter_hash`); if `upd.deadline_posix_ms == Some(dl)`, require finite `tx_upper < dl`; `upd.slot_id` either equals `sid` (in-place decrement) or is unique among remaining slots; `ms'.position_slots` replaces `sid` with `upd`.
   - **Tier-1 Receipt $\to$ Tier-2 Async Withdraw Order `(None, Some(new_s))`:** Enables unwinding Tier-1 DEX LP tokens (e.g., SundaeSwap V4 / Minswap V2) into an async withdraw order (`returned_assets == 0` permitted!) under **ALL** health states (`Healthy`, `Impaired`, `Insolvent`, `Closing`), where `Allocate`/`Rebalance` are disabled! Require `len(ms.position_slots) < 16`, `new_s.adapter_hash == adapter_hash`, `new_s.slot_id` unique in `ms.position_slots`, finite `tx_upper < dl` if `new_s.deadline_posix_ms == Some(dl)`, and `ms'.position_slots == append(ms.position_slots, new_s)`.
   - **Tier-1 Atomic Unwind `(None, None)`:** `ms'.position_slots == ms.position_slots` and `returned_assets >= 1` (e.g., atomic Liqwid `qToken` or child vault share redemption directly into `idle_assets`).
4. **Accounting & Nonce Transition (Strictly Book-Equity Neutral):**
   $$\text{idle\_assets}' = \text{idle\_assets} + \text{returned\_assets}$$
   $$\text{ms}'.\text{deployed\_value} = \text{ms.deployed\_value} - \text{returned\_assets}$$
   $$\text{ms}'.\text{strategy\_nonce} = \text{ms.strategy\_nonce} + 1$$
   - `ms'.deployed_value` is checked within signed `SQty` bounds ($[-(2^{128} - 1),\, 2^{128} - 1]$) and MUST NOT be clamped to `0` (if an unwind returns cash exceeding prior anchored gross due to realized profit, `ms'.deployed_value` temporarily goes negative until the next Valuation v1 mark reconciles actual external gross); `idle_assets' <= U` and `ms'.strategy_nonce <= U`.
   - Book equity is strictly preserved: $E' = \text{idle\_assets}' + \text{ms}'.\text{deployed\_value} - \text{ms}'.\text{liabilities} == E_{\text{prev}}$.
   - `(ms'.nav_anchor_num, ms'.nav_anchor_den) == (ms.nav_anchor_num, ms.nav_anchor_den)` (unchanged), `ms'.liabilities == ms.liabilities`, `state'.economic_supply == state.economic_supply`, `state'.fees == state.fees`, `state'.storage_lovelace == state.storage_lovelace`, `state'.health == state.health`.
   - Physical custody on `tx.outputs[so_ix]` (or CIP-113 companion custody UTxO) increases by exact `+returned_assets` of `terms.underlying`.
5. **Zero-Mint Guard:** `tx.mint[vault_id] == empty` (and `tx.mint[share_policy] == empty` for CIP-113 shares).

---

### 3.4 Action `2`: `Harvest(adapter_hash, harvested_assets, is_new_yield)`

Realizes external yield (lending interest, liquidity mining rewards converted to `terms.underlying`, or native Cardano ADA staking rewards withdrawn from `terms.stake_ref`) into `StateDatum.idle_assets` without closing a `PositionSlot`.

**Normative Rules:**
1. **Authorization, Epoch Isolation & Health:** `satisfies(governance.manager, tx)`, `(effective_pause & 4) == 0`, `state.health ∈ {Healthy, Impaired}`, and `!(state.epoch == Some(ep) && ep.phase == Ready)`.
2. **Adapter Binding, Positive Harvest Floor & Mandatory Adapter Enforcement:**
   - `adapter_hash ∈ mp.allowed_adapters` AND `Withdraw(Script(adapter_hash))` is present in `tx.withdrawals`.
   - **`harvested_assets >= 1`** (`uqty_pos` — prevents 0-asset nonce-bump spam).
   - **Mandatory Harvest Adapter Verification (§5.1 item 6):** Every Harvest-capable adapter MUST decode `managed_logic_redeemer.action` from `tx.redeemers[Withdraw(Script(config.modules.managed_logic))]` and verify:
     1. `harvested_assets` matches the exact protocol-verified yield inflow credited to `StateDatum` (or CIP-113 companion custody), AND
     2. `is_new_yield == True` **iff** the yield source is provably excluded from `valuation_validator`'s `PortfolioNAV` (`False` for any previously marked yield converted from external positions into `idle_assets`).
   - *ADA Staking Rewards:* When `terms.underlying == Ada` and `terms.stake_ref == Some(Inline(cred))`, an allowlisted staking-harvest adapter verifies the exact reward withdrawal from `cred` in `tx.withdrawals`, enforces `is_new_yield == True`, and matches `harvested_assets` to the withdrawn lovelace credited into `tx.outputs[so_ix]` (fulfilling [CVS-CORE.md §2.3](./CVS-CORE.md)).
3. **Accounting, Anchor & Nonce Transition (`is_new_yield: bool_data`):**
   $$\text{idle\_assets}' = \text{idle\_assets} + \text{harvested\_assets} \le U, \qquad \text{ms}'.\text{strategy\_nonce} = \text{ms.strategy\_nonce} + 1 \le U$$
   - **If `is_new_yield == True (1)`** (previously unaccrued yield verified on-chain by `adapter_hash` as provably excluded from `PortfolioNAV`, e.g., ADA staking rewards or freshly claimed protocol farm rewards):
     $$\text{ms}'.\text{deployed\_value} = \text{ms.deployed\_value}$$
     Let `owed_fees` denote `fs.owed_fees` when `state.fees == Some(fs)` (else `0`), post-harvest holder cash equity be $E_{\text{pre}} = \text{idle\_assets}' - \text{owed\_fees}$, and $S_{\text{pre}} = \text{state.economic\_supply}$. Strictly when **`state.health == Healthy && ms.deployed_value == 0 && ms.liabilities == 0`** (100%-cash vault with zero stale book value) AND $(E_{\text{pre}} > 0 \lor (E_{\text{pre}} == 0 \land S_{\text{pre}} == 0))$, update the per-share NAV anchor (checked within `UQtyPos`):
     $$(\text{ms}'.\text{nav\_anchor\_num},\, \text{ms}'.\text{nav\_anchor\_den}) = (E_{\text{pre}} + V_a,\; S_{\text{pre}} + V_s)$$
     *(Whenever `state.health != Healthy`, OR `ms.deployed_value != 0`, OR `ms.liabilities != 0`, OR $E_{\text{pre}} \le 0 \land S_{\text{pre}} > 0$, preserve `(ms'.nav_anchor_num, ms'.nav_anchor_den) == (ms.nav_anchor_num, ms.nav_anchor_den)` unchanged so stale `deployed_value` or an impaired-state harvest can never corrupt `nav_anchor` or bypass `max_nav_deviation_bps` — let `CheckpointNAV` re-anchor against live Valuation v1!)*
   - **If `is_new_yield == False (0)`** (previously marked-up accrued yield converted from external position into liquid cash):
     $$\text{ms}'.\text{deployed\_value} = \text{ms.deployed\_value} - \text{harvested\_assets}$$
     `ms'.nav_anchor_num == ms.nav_anchor_num`, `ms'.nav_anchor_den == ms.nav_anchor_den` *(signed `SQty`, never clamped to `0`; anchored book equity and per-share NAV anchor remain strictly neutral with zero double-counting)*.
   - `ms'.position_slots == ms.position_slots`, `ms'.liabilities == ms.liabilities`, `state'.economic_supply == state.economic_supply`, `state'.fees == state.fees`, `state'.storage_lovelace == state.storage_lovelace`, `state'.health == state.health`.
   - Physical custody on `tx.outputs[so_ix]` (or CIP-113 companion custody UTxO) increases by exact `+harvested_assets` of `terms.underlying`.
4. **Zero-Mint Guard:** `tx.mint[vault_id] == empty` (and `tx.mint[share_policy] == empty` for CIP-113 shares).

---

### 3.5 Action `3`: `Rebalance(adapter_hash, closed_slot_id, new_slot)`

Atomically swaps Tier-1 fungible receipts on `StateDatum`, rolls an external position, or migrates a `PositionSlot` across allowlisted adapters without extracting `idle_assets` or minting/burning vault shares.

**Normative Rules:**
1. **Authorization, Epoch Isolation & Health:** `satisfies(governance.manager, tx)`, `(effective_pause & 4) == 0`, `state.health == Healthy`, and `!(state.epoch == Some(ep) && ep.phase == Ready)`.
2. **Adapter Binding:** `adapter_hash ∈ mp.allowed_adapters` AND `Withdraw(Script(adapter_hash))` is present in `tx.withdrawals`.
   - If `new_slot == Some(ns)` and `ns.adapter_hash != adapter_hash`: `ns.adapter_hash ∈ mp.allowed_adapters` AND `Withdraw(Script(ns.adapter_hash))` MUST ALSO be present in `tx.withdrawals` so both source and destination adapters co-validate the migration.
3. **Slot Transition:**
   - If `closed_slot_id == Some(sid)`: `sid` MUST exist in `ms.position_slots` with `slot.adapter_hash == adapter_hash` and is removed.
   - If `new_slot == Some(ns)`: `ns.slot_id` MUST NOT collide with any remaining slot, `ns.deadline_posix_ms` (if `Some(dl)`) satisfies finite `tx_upper < dl`, total resulting slots $\le 16$, and `ns` is appended.
4. **Cash Conservation & Nonce Transition:**
   - `state'.idle_assets == state.idle_assets`
   - `state'.fees == state.fees`
   - `state'.storage_lovelace == state.storage_lovelace`
   - `state'.economic_supply == state.economic_supply`
   - `ms'.deployed_value == ms.deployed_value`, `ms'.liabilities == ms.liabilities`, `(ms'.nav_anchor_num, ms'.nav_anchor_den) == (ms.nav_anchor_num, ms.nav_anchor_den)` (subsequent Valuation v1 mark updates NAV and anchor).
   - `ms'.strategy_nonce == ms.strategy_nonce + 1 <= U`.
   - Value conservation and slippage bounds across external legs are enforced by the participating allowlisted adapter(s).
5. **Zero-Mint Guard:** `tx.mint[vault_id] == empty` (and `tx.mint[share_policy] == empty` for CIP-113 shares).

---

### 3.6 Action `4`: `CheckpointNAV(fee_claim: option<fee_claim_mode>)`

Synchronizes anchored book accounting (`ms.deployed_value`, `ms.liabilities`, `ms.nav_anchor_num`, `ms.nav_anchor_den`, `state.health`) with a fresh Unified Valuation v1 `PortfolioNAV` claim, enforces the true per-share virtual NAV circuit breaker (§3.7), accrues pending management/performance fees into `FeeState.owed_fees` per [CVS-CORE.md §5.1](./CVS-CORE.md), and optionally executes a bulk protocol fee claim (`ClaimUnderlying` or `ClaimFeeShares`, [CVS-CORE.md §5.2](./CVS-CORE.md)).

**Normative Rules:**
1. **Epoch Isolation:** MUST be rejected whenever `state.epoch == Some(ep) && ep.phase == Ready (3)`.
2. **Valuation Verification (Modes 1, 2, AND Mode 3 During `Sealed`/`Realizing`):** MUST verify a fresh `PortfolioNAV` claim from `Withdraw(Script(mp.valuation_validator))` (§4.1–§4.4) with `claim.vault_id == state.vault_id`, `claim.denom_asset == terms.underlying`, `claim.net_equity == claim.gross_assets - claim.total_liabilities`, strict `ValidityWindow` containment & TTL ceiling, and `claim.basis` equal to one of:
   - `OnChainSnapshot(state_input_ref)` (Mode 1), OR
   - `StrategyNonceExternal(ms.strategy_nonce)` (Mode 2), OR
   - `EpochAttested(ep.epoch_id, sealed_seq, ms.strategy_nonce)` (Mode 3) **whenever `state.epoch == Some(ep) && ep.phase ∈ {Sealed (1), Realizing (2)}`** (where `Some(sealed_seq) = ep.sealed_sequence` — eliminating permanent Mode-3-only circuit-breaker & insolvency deadlocks!).
3. **Anchored Book Equity Update (Unified — Zero Double-Counting):**
   - **Mode 1 (`OnChainSnapshot(state_input_ref)`):**
     $$\text{ms}'.\text{deployed\_value} = \text{claim.gross\_assets} - \text{state.idle\_assets}, \qquad \text{ms}'.\text{liabilities} = \text{claim.total\_liabilities}, \qquad E_0 = \text{claim.net\_equity}$$
   - **Mode 2 (`StrategyNonceExternal(ms.strategy_nonce)`) & Mode 3 (`EpochAttested(ep.epoch_id, sealed_seq, ms.strategy_nonce)`):**
     $$\text{ms}'.\text{deployed\_value} = \text{claim.gross\_assets}, \qquad \text{ms}'.\text{liabilities} = \text{claim.total\_liabilities}, \qquad E_0 = \text{state.idle\_assets} + \text{claim.net\_equity}$$
   In **all three** modes, `ms'.deployed_value` is checked within signed `SQty`, `ms'.liabilities` within `UQty`, and the pre-sweep anchored identity $\text{state.idle\_assets} + \text{ms}'.\text{deployed\_value} - \text{ms}'.\text{liabilities} == E_0$ holds identically (and after an optional `ClaimUnderlying(amount, _)` sweep, $\text{state}'.\text{idle\_assets} + \text{ms}'.\text{deployed\_value} - \text{ms}'.\text{liabilities} == E_0 - \text{amount}$).
4. **Holder Insolvency, Per-Share Virtual NAV Circuit Breaker, Realized-Cash-Profit Exception & Health Transition (§3.7):**
   Let `owed_fees_0` denote `fs.owed_fees` when `state.fees == Some(fs)` (else `0`), pre-accrual holder-attributable equity be $E_{\text{hold},0} = E_0 - \text{owed\_fees}_0$, and $S_0 = \text{state.economic\_supply}$. Evaluate $\text{CB\_BREACH}(E_{\text{hold},0}, S_0, \text{ms.nav\_anchor\_num}, \text{ms.nav\_anchor\_den}, V_a, V_s, \text{mp.max\_nav\_deviation\_bps})$ per §3.7, and define the **`CheckpointNAV` Realized 100%-Cash Profit & Admin Exception**:
   $$\text{CB\_EXEMPT} \iff \text{satisfies}(\text{governance.admin}, \text{tx}) \;\lor\; \Bigl(\text{ms}'.\text{deployed\_value} == 0 \;\land\; \text{ms}'.\text{liabilities} == 0 \;\land\; E_0 == \text{state.idle\_assets} \;\land\; (E_{\text{hold},0} + V_a) \cdot \text{ms.nav\_anchor\_den} > (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num}\Bigr)$$
   *(Do NOT trip `Impaired` on an objective 100%-cash realized profit reconciliation with zero external positions remaining, OR when `CheckpointNAV` is explicitly co-authorized by `governance.admin`!)*
   - **If $E_{\text{hold},0} \le 0$ and $S_0 > 0$** *(strictly on holder equity $E_{\text{hold},0} = E_0 - \text{owed\_fees}_0 \le 0$, eliminating any $0 < E_0 \le \text{owed\_fees}_0$ limbo deadlock!)*:
     - If `state.health == Closing(close_after, _)`: `state'.health` MUST transition to `Closing(close_after, True)` (unlocking oracle-free `InsolventWipeoutRedeem` while preserving the terminal `close_after` window).
     - Else: `state'.health` MUST transition to `Insolvent (2)`.
     - **Mandatory Accumulator Reset:** If `state.fees == Some(fs)`, reset **`fs'.owed_fees = 0` and `fs'.fee_mgmt_rem = 0`** (preserving `fs'.last_fee_timestamp`, `fs'.hwm_num`, `fs'.hwm_den`; if `state.fees == None`, preserve `state'.fees = None`, matching [CVS-CORE.md §5.1 step 9 & §6.1](./CVS-CORE.md)).
     - Require `fee_claim == None`, `tx.mint[vault_id] == empty` (and `tx.mint[sp.share_policy] == empty` for `Cip113Programmable`), `state'.idle_assets == state.idle_assets`, `state'.economic_supply == S_0`, and preserve `(ms'.nav_anchor_num, ms'.nav_anchor_den) == (ms.nav_anchor_num, ms.nav_anchor_den)` unchanged; fee accrual is skipped.
   - **Else if $\text{CB\_BREACH} \land \neg \text{CB\_EXEMPT}$ and `state.health == Healthy`:**
     - `state'.health` MUST transition to `Impaired (1)`.
     - Require `fee_claim == None`, `tx.mint[vault_id] == empty` (and `tx.mint[sp.share_policy] == empty` for `Cip113Programmable`), `state'.idle_assets == state.idle_assets`, `state'.economic_supply == S_0`, and preserve `ms'.deployed_value == ms.deployed_value`, `ms'.liabilities == ms.liabilities`, `state'.fees == state.fees`, and `(ms'.nav_anchor_num, ms'.nav_anchor_den) == (ms.nav_anchor_num, ms.nav_anchor_den)` completely unchanged (do NOT persist breaching `dep_next`/`liab_next` on a CB trip); fee accrual is skipped.
   - **Else (`state'.health == state.health`):**
     - Require **`¬CB_BREACH ∨ CB_EXEMPT`** (so even under `Impaired`, `Closing(_)`, or `Insolvent`, a breaching NAV CANNOT overwrite `ms.deployed_value`, `ms.liabilities`, or `(ms.nav_anchor_num, ms.nav_anchor_den)` without `governance.admin` co-authorization or objective 100%-cash realized profit).
     - Execute unified fee accrual and optional bulk `fee_claim` (item 6, yielding final post-claim $(E_{\text{hold}}', S')$).
     - Whenever $E_{\text{hold}}' > 0 \lor (E_{\text{hold}}' == 0 \land S' == 0)$, update the per-share virtual NAV anchor (checked within `UQtyPos`):
       $$(\text{ms}'.\text{nav\_anchor\_num},\, \text{ms}'.\text{nav\_anchor\_den}) = (E_{\text{hold}}' + V_a,\; S' + V_s)$$
       *(Otherwise, preserve `(ms'.nav_anchor_num, ms'.nav_anchor_den)` unchanged.)*
5. **Authorization:**
   - Routine `CheckpointNAV` (`state'.health == state.health`) requires `(satisfies(governance.manager, tx) ∨ satisfies(governance.admin, tx))` AND `(¬CB_BREACH ∨ CB_EXEMPT)` (preventing sequence-churn DoS and blocking manager-only CB-bypass overwrites across all health states). When $\text{CB\_BREACH}$ holds and the 100%-cash realized profit condition does not hold, any routine `CheckpointNAV` (whether `Healthy`, `Impaired`, or `Closing`) requires `satisfies(governance.admin, tx)` per $\text{CB\_EXEMPT}$.
   - **Permissionless Safety Trigger:** ANY party MAY invoke `CheckpointNAV(None)` *without* manager/admin authorization whenever the fresh valuation objectively forces a health downgrade (`Healthy -> Impaired` via $\text{CB\_BREACH} \land \neg \text{CB\_EXEMPT}$, `Healthy | Impaired -> Insolvent`, or `Closing(t, False) -> Closing(t, True)` via $E_{\text{hold},0} \le 0 \land S_0 > 0$).
6. **Unified `owed_fees` Accrual & Optional Bulk Fee Claim (`fee_claim: option<fee_claim_mode>`, [CVS-CORE.md §5.1–§5.2](./CVS-CORE.md)):**
   - **Step 6a — Management & HWM Performance Fee Accrual Into `owed_fees'`:**
     - If `management_bps > 0`, MUST enforce a finite half-open validity window with `tx_upper - tx_lower <= terms.max_tx_validity_ms`.
     - When `state'.health == Healthy`, `state.fees == Some(fs)`, `S_0 > 0`, $E_{\text{hold},0} > 0$, and `(management_bps > 0 || performance_bps > 0)`:
       - Execute exact [CVS-CORE.md §5.1](./CVS-CORE.md) accrual at $t_{\text{now}} = \text{tx\_lower}$ (`tx_lower >= fs.last_fee_timestamp`) over $E_{\text{hold},0} = E_0 - \text{fs.owed\_fees}$: update `fs'.fee_mgmt_rem`, apply the long-idle hyperbolic cap if needed, evaluate virtual-offset HWM $(E_1 + V_a)/(S_0 + V_s)$, and accrue $F_{\text{total}} = F_{\text{mgmt}} + F_{\text{perf}} < E_{\text{hold},0}$ into:
         $$\text{owed\_fees}' = \text{fs.owed\_fees} + F_{\text{total}} \le U, \qquad E_{\text{hold}} = E_0 - \text{owed\_fees}' = E_{\text{hold},0} - F_{\text{total}} > 0$$
       - If the performance fee triggered, update exact post-accrual virtual HWM $(H'_{\text{num}}, H'_{\text{den}}) = (E_{\text{hold}} + V_a,\, S_0 + V_s)$; advance `fs'.last_fee_timestamp = tx_lower`.
     - Otherwise (fast-path skip when `state.fees == None` or `management_bps == 0 && performance_bps == 0`, or guard skip when `S_0 == 0` or `state'.health != Healthy`):
       - Set $\text{owed\_fees}' = \text{owed\_fees}_0$ (or `0` after the insolvency reset in item 4), $E_{\text{hold}} = E_0 - \text{owed\_fees}'$, preserving `fee_mgmt_rem` and HWM (advancing `fs'.last_fee_timestamp = tx_lower` on guard skip per [CVS-CORE.md §5.1 step 3](./CVS-CORE.md) when `state.fees == Some(fs)` and `state'.health == state.health` and `(management_bps > 0 || performance_bps > 0)`).
   - **Step 6b — Optional Bulk Fee Claim (`fee_claim`):**
     Let `fee_dest(asset)` denote `terms.fees.fee_recipient` if `asset` is non-CIP-113 or `fee_recipient.payment` is already that asset's `programmable_logic_base`, else `Address(Script(pl_base), Some(Inline(fee_recipient.payment)))` ([CVS-CORE.md §2.4](./CVS-CORE.md)).
     - **`fee_claim == None`:**
       - Enforces **`tx.mint[vault_id] == empty`** (and **`tx.mint[sp.share_policy] == empty`** for `Cip113Programmable`) — zero mint, zero `fee_output`!
       - Sets `state'.idle_assets = state.idle_assets`, `state'.economic_supply = S_0`, `fs'.owed_fees = owed_fees'` (when `state.fees == Some(fs)`), $E_{\text{hold}}' = E_{\text{hold}}$, $S' = S_0$.
     - **`fee_claim == Some(ClaimUnderlying(amount, fee_output))` (Tag `0`):**
       - Requires `state'.health == state.health` (no safety downgrade), `state.fees == Some(fs)`, **`1 <= amount <= min(owed_fees', state.idle_assets)`**, and `fee_output != so_ix`.
       - Enforces **`tx.mint[vault_id] == empty`** (and **`tx.mint[sp.share_policy] == empty`** for `Cip113Programmable`) — zero share mint!
       - Verifies `tx.outputs[fee_output]` pays at least `amount` of `terms.underlying` to `fee_dest(terms.underlying)` carrying **`InlineDatum(state_input_ref)`** (anti-double-satisfaction datum tag; when `terms.underlying_cip113 == Some(ref)`, companion custody net underlying delta equals `-amount` with `V_custody_out(ADA) >= V_custody_in(ADA)`).
       - Sets `state'.idle_assets = state.idle_assets - amount`, `fs'.owed_fees = owed_fees' - amount`, `state'.economic_supply = S_0`; holder equity is strictly invariant ($E_{\text{hold}}' = (E_0 - \text{amount}) - (\text{owed\_fees}' - \text{amount}) = E_{\text{hold}}$, $S' = S_0$).
     - **`fee_claim == Some(ClaimFeeShares(amount, fee_output))` (Tag `1`):**
       - Requires `state.health == Healthy && state'.health == Healthy` (no safety downgrade), `state.fees == Some(fs)`, **`S_0 > 0`**, **`1 <= amount <= owed_fees'`**, **`E_hold > 0`**, and `fee_output != so_ix`.
       - Computes bulk minted fee shares and **`ceil`-settled** fee reduction on the exact ERC-4626 virtual-offset curve $(E_{\text{hold}} + V_a,\, S_0 + V_s)$ (mathematically guaranteeing zero holder dilution, zero arbitrage, and zero infinite $\Delta t = 0$ loop, and working even at `idle_assets == 0`!):
         $$s_{\text{fee}} = \left\lfloor \frac{\text{amount} \cdot (S_0 + V_s)}{E_{\text{hold}} + V_a} \right\rfloor \ge 1, \qquad F_{\text{settled}} = \left\lceil \frac{s_{\text{fee}} \cdot (E_{\text{hold}} + V_a)}{S_0 + V_s} \right\rceil \le \text{amount}$$
       - Verifies exact share mint **`+s_fee`** under `vault_id` (or `sp.share_policy` for `Cip113Programmable`, with zero other mints), and verifies `tx.outputs[fee_output]` pays at least `s_fee` shares to `fee_dest(share_asset)` carrying **`InlineDatum(state_input_ref)`**.
       - Sets `state'.idle_assets = state.idle_assets`, `fs'.owed_fees = owed_fees' - F_settled`, `state'.economic_supply = S_0 + s_fee <= U`, AND max-ratchets `(fs'.hwm_num, fs'.hwm_den)` to $(E_{\text{hold}}' + V_a,\, S' + V_s)$ if higher; post-claim holder equity and supply are $E_{\text{hold}}' = E_{\text{hold}} + F_{\text{settled}}$, $S' = S_0 + s_{\text{fee}}$.
7. **Strict Tier-1 Receipt & Nonce Invariance:**
   - $\text{without\_underlying\_and\_ada}(V_{\text{state}'}) == \text{without\_underlying\_and\_ada}(V_{\text{state}})$.
   - `ms'.strategy_nonce == ms.strategy_nonce`, `ms'.position_slots == ms.position_slots`, `state'.storage_lovelace == state.storage_lovelace`.

---

### 3.7 True Per-Share Virtual NAV Circuit Breaker (`ms.nav_anchor_num`, `ms.nav_anchor_den`) & Anti-Salami Guarantee

To prevent compromised oracles, flash-manipulated feeds, chained user transactions, deposit padding, or redemption amplification from walking or falsely tripping a vault's `accounting_profile.max_nav_deviation_bps` circuit breaker, CVS-3 enforces two coupled invariants across **`sync_logic`**, **`batch_logic`**, **`managed_logic::CheckpointNAV`**, **`epoch_logic::LockEpochReady`**, and **`admin_logic`**:

1. **Strict Per-Share Anchor Discipline:**
   - `state.managed == Some(ms)` (`ManagedState`) stores the persistent rational per-share virtual NAV anchor `(ms.nav_anchor_num: uqty_pos, ms.nav_anchor_den: uqty_pos)`, initialized at genesis to `(terms.virtual_assets, terms.virtual_shares)`.
   - **`Allocate`, `Unwind`, `Rebalance`, `sync_logic` (`Deposit`, `Mint`, `Withdraw`, `Redeem`), and `batch_logic` (`Batch`) MUST NEVER overwrite `(ms.nav_anchor_num, ms.nav_anchor_den)`** (and `sync_logic` / `batch_logic` MUST preserve `state'.managed == state.managed` completely unchanged, never overwriting `ms.deployed_value` or `ms.liabilities`).
   - `(ms.nav_anchor_num, ms.nav_anchor_den)` is updated to the resulting post-transition virtual NAV $(E_{\text{hold}}' + V_a,\, S' + V_s)$ **exclusively** on:
     - `managed_logic::CheckpointNAV` (non-breaching or `CB_EXEMPT`, and solvent),
     - `epoch_logic::LockEpochReady`,
     - `admin_logic::SetHealth(Healthy)` (re-anchoring from `Impaired` / `Insolvent` per [CVS-CORE.md §7.1](./CVS-CORE.md)),
     - `admin_logic::Recapitalize` (if post-recapitalization holder equity $E' > 0$ per [CVS-CORE.md §6.3](./CVS-CORE.md)), and
     - `managed_logic::Harvest(is_new_yield = True)` (strictly when `state.health == Healthy && ms.deployed_value == 0 && ms.liabilities == 0` and post-harvest holder cash equity $E' > 0$ or $(E' == 0 \land S_0 == 0)$, §3.4).
   - Whenever `mp.max_nav_deviation_bps > 0`, genesis and `ExecuteUpdate` MUST require `governance.admin == Some(_)` (§1, [CVS-CORE.md §2.4](./CVS-CORE.md)) so a circuit-breaker trip to `Impaired` can never permanently brick an immutable vault.
2. **Exact Per-Share Virtual NAV Circuit Breaker Predicate:**
   Given current `state` (`state.managed == Some(ms)`) with $S_0 = \text{state.economic\_supply}$, virtual offsets $(V_a, V_s)$, persisted anchor $(\text{ms.nav\_anchor\_num}, \text{ms.nav\_anchor\_den}) \in \text{UQtyPos}^2$, and live holder-attributable equity (where `owed_fees` denotes `fs.owed_fees` for `state.fees == Some(fs)`, else `0`):
   $$E_{\text{hold},0} = E_0 - \text{owed\_fees}$$
   define live and anchored per-share virtual NAVs:
   $$p_0 = \frac{E_{\text{hold},0} + V_a}{S_0 + V_s}, \qquad p_{\text{anchor}} = \frac{\text{ms.nav\_anchor\_num}}{\text{ms.nav\_anchor\_den}}$$
   Cross-multiplying the relative deviation check $|p_0 - p_{\text{anchor}}| / p_{\text{anchor}} > \text{mp.max\_nav\_deviation\_bps} / 10{,}000$ yields the exact division-free integer predicate:
   $$\text{CB\_BREACH} \iff \text{mp.max\_nav\_deviation\_bps} > 0 \;\land\; S_0 > 0 \;\land\; \bigl|(E_{\text{hold},0} + V_a) \cdot \text{ms.nav\_anchor\_den} - (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num}\bigr| \cdot 10{,}000 > (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num} \cdot \text{mp.max\_nav\_deviation\_bps}$$
   - **On `sync_logic` / `batch_logic` / `LockEpochReady`:** If $\text{CB\_BREACH}$ holds, the transaction MUST **reject** (halting user pricing or epoch locking at anomalous NAV).
   - **On `CheckpointNAV`:** If $\text{CB\_BREACH}$ holds while `state.health == Healthy`, `CheckpointNAV` MUST transition `state'.health = Impaired (1)` (permissionlessly triggerable by any observer, pausing new entries while preserving controlled `Unwind` and exits once live NAV is within `max_nav_deviation_bps`) **unless** the §3.6 `CB_EXEMPT` condition holds (100%-cash realized profit with `ms'.deployed_value == 0 && ms'.liabilities == 0 && E_0 == state.idle_assets` and strictly higher live virtual price, OR explicit `governance.admin` co-authorization).

> **Anti-Salami, Anti-Deposit-Padding & Anti-Redemption-Amplification Guarantee:**
> - **Eliminates Single-Block Salami Walks:** Because `sync_logic` and `batch_logic` NEVER overwrite `(ms.nav_anchor_num, ms.nav_anchor_den)` (or `ms.deployed_value`/`ms.liabilities`), every chained user transaction compares live $p_0$ against the **same** persisted rational anchor; total cumulative drift beyond `max_nav_deviation_bps` is hard-blocked until an authorized `CheckpointNAV` / `LockEpochReady` updates the anchor.
> - **Eliminates Deposit Padding & Redemption Amplification:** Because `(ms.nav_anchor_num, ms.nav_anchor_den)` stores an immutable per-share ratio completely decoupled from `state.idle_assets`, large deposits at fair NAV cannot pad a dollar denominator to hide an external loss, and large redemptions at fair NAV cannot shrink a dollar denominator to amplify normal external volatility into a false-positive `Impaired` trip.

---

## 4. Unified Valuation v1 (`ValuationEnvelope`, Withdraw-Zero)

Unified Valuation v1 provides a single composable withdraw-zero interface supporting **all three valuation paradigms** (`OnChainSnapshot` / `AssetPrice`, `StrategyNonceExternal`, and `EpochAttested`) under one uniform accounting scope.

### 4.1 Wire Format & Single-Pass Consumer Rule

A valuation provider executes as a withdraw-zero script (`Withdraw(Script(provider_hash))` with withdrawal amount `0`) whose redeemer is a `ValuationEnvelope` ([wire.cddl §4](./vectors/wire.cddl)):

```text
valuation_envelope = Constr 0 [
  magic        : h'43545653',
  wire_version : 3,
  claims       : [* valuation_claim],   ; 1..16 claims
  evidence     : any                    ; Provider-private proof (opaque to consumers!)
]
```

**Single-Pass Consumer Rule (Normative):**
Every vault consumer (`sync_logic`, `batch_logic`, `managed_logic`, `epoch_logic`, `admin_logic`) MUST read valuations as follows:
1. Verify `Script(mp.valuation_validator)` is present as a key in `tx.withdrawals` (proving the Plutus ledger executed the provider validator and it succeeded).
2. Retrieve the redeemer for `Withdraw(Script(mp.valuation_validator))` from `tx.redeemers`.
3. Decode **ONLY** the top-level 4-field constructor `[magic, wire_version, claims, _ignored]`:
   - Verify `magic == 0x43545653` and `wire_version == 3`.
   - Verify `1 <= len(claims) <= 16`.
   - Locate and validate the required `ValuationClaim`.
4. **MUST NEVER inspect, decode, or run `valid_bounded_data(evidence)` over the 4th field (`evidence`).**

*(Every `valuation_validator` script MUST also implement the mandatory Conway `publish(_r, _c, _tx) { False }` anti-poisoning & anti-deregistration handler per [CVS-CORE.md §2.3](./CVS-CORE.md).)*

---

### 4.2 Acyclic Identity Binding

CVS-3 enforces a strict directed acyclic graph (DAG) between vaults and valuation providers:

```text
  Vault ConfigDatum  ──(pins hash)──►  valuation_validator  ──(reads ref inputs / verifies sigs)──►  External Market / Sub-Vault
```

- `ConfigDatum` pins `accounting_profile.valuation_validator` (upgradeable via timelocked `Config` governance in [CVS-CORE.md §7.2](./CVS-CORE.md)).
- A `valuation_validator` script MUST NEVER take a consumer vault's `vault_id` policy hash as a compile-time script parameter. Instead, the provider authenticates the vault or market dynamically via `claim.vault_id` (for `PortfolioNAV`) or `(claim.market_id, claim.subject_asset, claim.denom_asset)` (for `AssetPrice`).
- **Result:** Zero circular hash dependencies; a single global `valuation_validator` reference script can serve thousands of independent vaults and multi-level **Vault-of-Vaults** hierarchies.

---

### 4.3 Mandatory Freshness Contract (`ValidityWindow`)

Every `ValuationClaim` carries `validity: ValidityWindow = Constr 0 [valid_from, valid_to]`, denoting the strictly half-open interval $[\text{valid\_from},\, \text{valid\_to})$ with $\text{valid\_from} < \text{valid\_to}$.

Normalize Plutus V3's `tx.validity_range` (`Interval(LowerBound(Finite(l), inc_l), UpperBound(Finite(u), inc_u))`) to a strictly half-open millisecond interval $[\text{tx\_lower},\, \text{tx\_upper})$ (consumers MUST reject transactions with unbounded `-∞` or `+∞` validity endpoints whenever valuation is required):
- $\text{tx\_lower} = l$ if `inc_l` else $l + 1$.
- $\text{tx\_upper} = u + 1$ if `inc_u` else $u$.
- Require $\text{tx\_lower} < \text{tx\_upper}$ (non-empty interval).

Every consumer MUST enforce **BOTH** freshness inequalities:
1. **Strict Half-Open Containment ($[\text{tx\_lower},\, \text{tx\_upper}) \subseteq [\text{claim.valid\_from},\, \text{claim.valid\_to})$):**
   $$\text{claim.valid\_from} \le \text{tx\_lower} \qquad \land \qquad \text{tx\_upper} \le \text{claim.valid\_to}$$
2. **Bounded TTL Ceiling:**
   $$\text{claim.valid\_to} - \text{claim.valid\_from} \le \text{accounting\_profile.max\_valuation\_age\_ms}$$

---

### 4.4 Unified `PortfolioNAV` Basis Semantics (Zero Liability Double-Counting)

All three modes emit `PortfolioNAV` (`Constr 1` of `valuation_claim`, [wire.cddl §4](./vectors/wire.cddl)):
```text
PortfolioNAV = Constr 1 [
  vault_id          : hash28,
  denom_asset       : asset,
  basis             : nav_basis,
  validity          : validity_window,
  gross_assets      : uqty,       ; Mode 1: total gross; Mode 2 & 3: ALL external Tier-1+Tier-2 gross
  total_liabilities : uqty,       ; All external liabilities
  net_equity        : sqty        ; Always gross_assets - total_liabilities (never double-counted!)
]
```
Every consumer MUST verify `claim.vault_id == state.vault_id`, `claim.denom_asset == terms.underlying`, and the exact signed algebraic identity:
$$\text{claim.net\_equity} == \text{claim.gross\_assets} - \text{claim.total\_liabilities}$$

| Mode | `nav_basis` Variant & Tag | Scope of `claim.gross_assets` & `claim.total_liabilities` | Consumer Live Equity Formula | Anchored Storage (`CheckpointNAV` / `LockEpochReady`) | Bound To |
|---|---|---|---|---|---|
| **Mode 1** | `0: OnChainSnapshot(state_ref)` | `gross_assets` = total vault gross (`idle_assets` + Tier-1 receipts + Tier-2 slots); `total_liabilities` = all external liabilities | $E_{\text{live}} = \text{claim.net\_equity}$ | `ms'.deployed_value = claim.gross_assets - state.idle_assets`<br>`ms'.liabilities = claim.total_liabilities` | `state_ref == state_input_ref` |
| **Mode 2** | `1: StrategyNonceExternal(n)` | `gross_assets` = **ALL external deployed gross** (Tier-1 receipts on `State` + Tier-2 `ms.position_slots`, strictly excluding `idle_assets` and `storage_lovelace`); `total_liabilities` = all external liabilities | $E_{\text{live}} = \text{state.idle\_assets} + \text{claim.net\_equity}$ | `ms'.deployed_value = claim.gross_assets`<br>`ms'.liabilities = claim.total_liabilities` | `n == ms.strategy_nonce` |
| **Mode 3** | `2: EpochAttested(epoch_id, sealed_seq, n)` | Identical to Mode 2: `gross_assets` = **ALL external deployed gross** (Tier-1 receipts + Tier-2 `ms.position_slots`, excluding `idle_assets` and `storage_lovelace`); `total_liabilities` = all external liabilities | $E_{\text{epoch}} = \text{state.idle\_assets} + \text{claim.net\_equity}$ | `ms'.deployed_value = claim.gross_assets`<br>`ms'.liabilities = claim.total_liabilities` | `epoch_id == ep.epoch_id && sealed_seq == ep.sealed_sequence && n == ms.strategy_nonce` |

**Invariant Check:** Across **all three modes**, consumers NEVER subtract `ms.liabilities` a second time, and before any optional `ClaimUnderlying` sweep on `CheckpointNAV` / `LockEpochReady`:
$$\text{state.idle\_assets} + \text{ms}'.\text{deployed\_value} - \text{ms}'.\text{liabilities} == E_0$$
holds with exact algebraic identity (and when solvent and non-breaching/exempt, `(ms'.nav_anchor_num, ms'.nav_anchor_den) = (E_hold' + V_a, S' + V_s)`).

---

### 4.5 Mode 1 — Deterministic On-Chain Valuation v1 (1-tx Sync & Async + Vault-of-Vaults)

Mode 1 values positions purely from on-chain Cardano reference inputs in a **single transaction** with zero off-chain oracle signers.

#### A. `AssetPrice` Claim (`Constr 0` of `valuation_claim`)
```text
AssetPrice = Constr 0 [
  market_id     : asset,
  subject_asset : asset,
  denom_asset   : asset,
  validity      : validity_window,
  assertions    : [* price_assertion]   ; 1..16 entries
]
```
Where `price_assertion` tags `0..5` mirror ERC-4626 conversion & preview functions ([wire.cddl §4](./vectors/wire.cddl)):
- `0: ConvertToShares(assets_in, shares_out)`
- `1: ConvertToAssets(shares_in, assets_out)`
- `2: PreviewDeposit(gross_in, shares_out)`
- `3: PreviewMint(shares_out, gross_in)`
- `4: PreviewWithdraw(net_out, shares_in)`
- `5: PreviewRedeem(shares_in, net_out)`

**Normative `AssetPrice` Invariants:**
1. **Unique `(tag, input)` Pair:** Within a single `AssetPrice.assertions` list, no two assertions may share the same `(constructor_tag, first_field_input)`.
2. **Exact Deterministic Math:** For a CVS-3 vault provider (`cvs_vault_pricer`), each assertion MUST match the exact equations in [CVS-CORE.md §4.3 & §5.1](./CVS-CORE.md) and the child health-state rules in §4.5.C below. For external markets (e.g., Liqwid `qTokens`, AMM LP tokens), the provider computes the exact protocol exchange rate from referenced market state UTxOs using vault-conservative rounding.

#### B. `PortfolioNAV` with `basis = OnChainSnapshot(state_ref)`
The provider reads `StateDatum` (`state.managed == Some(ms)`) at `state_ref`, enumerates every Tier-1 fungible receipt balance on `StateDatum` (and CIP-113 companion custody UTxO if applicable) and every active `PositionSlot` in `ms.position_slots`, values each leg via on-chain reference inputs (or co-present `AssetPrice` claims in `tx.withdrawals`), sums `gross_assets = state.idle_assets + external_gross` and `total_liabilities`, and asserts `net_equity == gross_assets - total_liabilities`.

Consumers (`sync_logic`, `batch_logic`, `managed_logic`) enforce `state_ref == state_input_ref`, `ValidityWindow` freshness, and the §3.7 anchored per-share circuit breaker.

#### C. Normative `cvs_vault_pricer` & Vault-of-Vaults Health / CB Propagation

Consider a **Parent Meta-Vault (Vault B, `vault_id = P_B`)** whose strategy allocates underlying `U` into a **Child Vault (Vault A, `vault_id = P_A`)**, holding $q_A$ units of Vault A's fungible shares (CIP-68 `(333)` on Vault B's `StateDatum`, or CIP-113 shares in Vault B's companion custody UTxO).

A user executes a synchronous 1-tx `Deposit` or `Redeem` on Vault B:
1. **Read-Only Reference Inputs (Zero Contention on Child Vault A):** The transaction attaches Vault A's authentic `ConfigDatum` (`1 (P_A, "CONFIG")` at `Script(config_A.modules.config_guard)`) and `StateDatum` (`1 (P_A, "STATE")` at `Address(Script(config_A.modules.state_guard), terms_A.stake_ref)`) as **read-only reference inputs**. Vault A's singleton `State` UTxO is never spent, allowing unlimited parent vaults to price Vault A concurrently in the same block.
2. **Normative `cvs_vault_pricer` Behavior Across ALL 4 Child Health States:**
   Let `owed_fees_{0,A}` denote `fs_A.owed_fees` when `state_A.fees == Some(fs_A)` (and `0` when `state_A.fees == None`). `cvs_vault_pricer` MUST evaluate Child Vault A's `state_A.health` (`health_state`, [wire.cddl §1](./vectors/wire.cddl)) as follows:
   - **`Healthy (0)`:**
     - Resolve Child A's pre-fee total equity $E_{0,A}$ and pre-accrual holder equity $E_{\text{hold},0,A} = E_{0,A} - \text{owed\_fees}_{0,A}$ (if Child A is itself a `ManagedVault`, require Child A's `PortfolioNAV` from `Withdraw(Script(mp_A.valuation_validator))`, enforcing Child A's `max_valuation_age_ms` AND Child A's §3.7 per-share virtual NAV `max_nav_deviation_bps` circuit breaker — fail-closed on breach; if $E_{\text{hold},0,A} \le 0 \land S_A > 0$, fail-closed so Child A transitions to `Insolvent` first).
     - Run exact [CVS-CORE.md §5.1](./CVS-CORE.md) unified `owed_fees` accrual on Child A at `tx_lower` (including `fee_mgmt_rem` and `owed_fees` from `state_A.fees`) to obtain $\text{owed\_fees}'_A$ and post-accrual child holder equity $E_{\text{hold},A} = E_{0,A} - \text{owed\_fees}'_A$ with unchanged $S_A$ (zero share minting and zero cash-starvation freeze possible!).
     - Price $q_A$ shares via **`PreviewRedeem(q_A, v_A)`** against $(E_{\text{hold},A}, S_A)$ (net of Child A's `exit_bps`; `ConvertToAssets` MAY only be used when `exit_bps == 0` or explicitly requested by non-liquidation consumers).
   - **`Impaired (1)`:**
     - **Skip child fee accrual** (per [CVS-CORE.md §5.1 & §6.2](./CVS-CORE.md); $\text{owed\_fees}'_A = \text{owed\_fees}_{0,A}$).
     - Resolve $E_{0,A}$ and child holder equity $E_{\text{hold},A} = E_{0,A} - \text{owed\_fees}'_A$ (if Child A is managed, still enforce Child A's `max_valuation_age_ms` and fail-closed on stale/missing feed or CB breach; if $E_{\text{hold},A} \le 0 \land S_A > 0$, fail-closed so Child A transitions to `Insolvent` first).
     - Price $q_A$ via `PreviewRedeem(q_A, v_A)` against $(E_{\text{hold},A}, S_A)$.
   - **`Insolvent (2)`:**
     - **Skip child fee accrual** and require **zero child oracle/valuation** (oracle-free!).
     - Price $q_A$ using the exact `admin_logic::InsolventWipeoutRedeem` residual formula ([CVS-CORE.md §6.3](./CVS-CORE.md), zero fees, zero virtual offsets):
       $$v_A = \begin{cases} \left\lfloor \dfrac{q_A \cdot \text{state}_A.\text{idle\_assets}}{\text{state}_A.\text{economic\_supply}} \right\rfloor & \text{if } \text{state}_A.\text{economic\_supply} > 0 \\ 0 & \text{otherwise} \end{cases}$$
   - **`Closing(close_after, insolvent) (3)`:**
     - **Skip child fee accrual** ($\text{owed\_fees}'_A = \text{owed\_fees}_{0,A}$).
     - If `insolvent == True` (or `tx_lower >= close_after && quote_redeem_A(S_A).a_net == 0`): price $q_A$ via the exact oracle-free wipeout formula $v_A = \lfloor q_A \cdot \text{state}_A.\text{idle\_assets} / \text{state}_A.\text{economic\_supply} \rfloor$.
     - If `insolvent == False`: let $E_{\text{hold},A} = E_{0,A} - \text{owed\_fees}'_A$; if $E_{\text{hold},A} \le 0 \land S_A > 0$, fail-closed so Child A transitions to `Closing(close_after, True)` first; if $E_{\text{hold},A} > 0$, price $q_A$ via `PreviewRedeem(q_A, v_A)` against $(E_{\text{hold},A}, S_A)$ with **`effective_exit_bps = 0`** (matching [CVS-CORE.md §6.2 & §6.4](./CVS-CORE.md)).
3. **Mandatory Child CB & `max_valuation_age_ms` Propagation:**
   - Whenever Child Vault A is a `ManagedVault`, `cvs_vault_pricer` MUST enforce Child A's `max_nav_deviation_bps` circuit breaker and Child A's `max_valuation_age_ms`, and emit `AssetPrice.validity` equal to the **intersection** of all constituent claim validity windows.
   - Parent Vault B's `valuation_validator` intersects Child A's `AssetPrice.validity` into Parent B's `PortfolioNAV.validity`, enforcing `valid_to - valid_from <= min(child.max_valuation_age_ms, parent.max_valuation_age_ms)`. If Child A's valuation fails its CB or freshness check, `cvs_vault_pricer` MUST fail closed so stale or anomalous child NAV can never silently leak into Parent B.
   - `cvs_vault_pricer` emits:
     ```text
     AssetPrice {
       market_id     : NativeAsset(P_A, "STATE"),
       subject_asset : child_share_asset,       ; CIP-68 (333) or CIP-113 share asset
       denom_asset   : U,
       validity      : [t_from, t_to),
       assertions    : [PreviewRedeem(q_A, v_A)]
     }
     ```
4. **Parent `PortfolioNAV` & Atomic Execution:**
   Vault B's Mode 1 `valuation_validator` reads `q_A` from Vault B's `StateDatum` (or companion custody), verifies Child A's `AssetPrice` claim in a single pass, emits `PortfolioNAV { vault_id: P_B, denom_asset: U, basis: OnChainSnapshot(state_ref_B), gross_assets: idle_B + v_A, total_liabilities: 0, net_equity: idle_B + v_A }`, and Vault B's `sync_logic` settles the user's `Deposit`/`Redeem` atomically in **one transaction**.
5. **Conway Execution Budget & Circuit-Breaker Calibration Notes (Normative Operational Guidance):**
   - **Realistic 1-Tx Depth:** Under Cardano Conway's **14,000,000 memory unit (14M mem)** and 10B CPU per-transaction execution budget (plus 16 KB transaction size), synchronous 1-tx Mode 1 Vault-of-Vaults nesting is realistically bounded to **2–3 levels** (e.g., Parent $\to$ Child $\to$ Base Market). Deeper hierarchies MUST aggregate via Mode 2 (`StrategyNonceExternal`) or Mode 3 (`EpochAttested`).
   - **Spread-vs-CB Calibration:** Because `Allocate` books cost at `amount` while immediate `PreviewRedeem` marks Child A shares net of `child.entry_bps + child.exit_bps`, curators deploying a Parent Vault MUST configure:
     $$\text{parent.max\_nav\_deviation\_bps} > \text{child.entry\_bps} + \text{child.exit\_bps}$$
     (scaled by maximum permitted allocation weight, or strictly greater than `child.entry_bps + child.exit_bps` for full allocation) so routine allocation into a fee-bearing child vault does not immediately trip Parent B's circuit breaker!

---

### 4.6 Mode 2 — Pull-Oracle Signed External NAV (`StrategyNonceExternal`)

Mode 2 supports arbitrary external strategies—multi-protocol DeFi portfolios, complex CDPs, leveraged loops, or cross-chain/RWA positions—without hitting Cardano's per-transaction reference-input or 14M-mem execution-unit limits, while preserving full concurrent user throughput via `strategy_nonce`.

**Scope:** `claim.gross_assets` covers **ALL external deployed gross** (both Tier-1 receipts on `StateDatum`/companion custody AND Tier-2 `position_slots`, strictly excluding `idle_assets` and `storage_lovelace`); `claim.total_liabilities` covers all external liabilities; `claim.net_equity == claim.gross_assets - claim.total_liabilities`.

#### A. Canonical Signing Preimage (Domain-Separated Blake2b-256)

Every off-chain valuator / threshold committee member signs the 32-byte digest:
$$m = \text{Blake2b-256}\!\left(\begin{aligned}
&\texttt{"CVS/NAV/EXT/v3\textbackslash 0"} &&\text{(15 bytes, ASCII + NUL)}\\
&\|\; \text{network\_domain} &&\text{(32 bytes, } \text{Blake2b-256}(\texttt{"CVS/NET/v3\textbackslash 0"} \parallel \text{u32be}(\text{network\_magic}))\text{, 4-byte big-endian)}\\
&\|\; \text{vault\_id} &&\text{(28 bytes)}\\
&\|\; \text{enc\_asset}(\text{denom\_asset}) &&\text{(1 B } \texttt{0x00} \text{ for Ada; or } \texttt{0x01} \parallel \text{policy}_{28} \parallel \text{u8}(\text{len}) \parallel \text{name}\text{)}\\
&\|\; \text{u128be}(\text{strategy\_nonce}) &&\text{(16 bytes, big-endian unsigned)}\\
&\|\; \text{u64be}(\text{valid\_from}) &&\text{(8 bytes, big-endian POSIX ms)}\\
&\|\; \text{u64be}(\text{valid\_to}) &&\text{(8 bytes, big-endian POSIX ms)}\\
&\|\; \text{u128be}(\text{gross\_assets}) &&\text{(16 bytes, ALL external Tier-1 + Tier-2 gross assets)}\\
&\|\; \text{u128be}(\text{total\_liabilities}) &&\text{(16 bytes, all external liabilities)}\\
&\|\; \text{s128be}(\text{net\_equity}) &&\text{(17 bytes: } \texttt{0x00} \text{ if } \ge 0 \text{ else } \texttt{0x01} \text{, then } \text{u128be}(|\text{net\_equity}|)\text{)}
\end{aligned}\right)$$

*(Fixed-width big-endian serialization eliminates CBOR encoding malleability and requires trivial byte-level construction in both Aiken and TypeScript.)*

#### B. Provider Verification (`valuation_validator`) — Mandatory Config Beacon Authentication
1. **MANDATORY Config Beacon Check (Anti-Testnet-Replay):** Before reading `terms.network_domain`, `valuation_validator` MUST locate the referenced `ConfigDatum` UTxO in `tx.reference_inputs` (or `tx.inputs` during `ExecuteUpdate`) and verify it carries **`1 (claim.vault_id, "CONFIG")`** (Role-Before-Datum check, at `Script(config.modules.config_guard)`).
   - *Security Rationale:* Without authenticating `1 (claim.vault_id, "CONFIG")` on the reference input, an attacker could attach a spoofed `ConfigDatum` containing a Preprod/Preview `network_domain` on Mainnet and replay testnet committee signatures against a Mainnet vault!
2. Reconstructs digest $m$ directly from the `PortfolioNAV` claim fields and authenticated `config.terms.network_domain`.
3. Asserts `claim.valid_from < claim.valid_to` and `claim.net_equity == claim.gross_assets - claim.total_liabilities`.
4. Decodes provider-private `evidence` as a nested `List<List<SignerSig>>` aligned 1-to-1 with `envelope.claims`, where each per-claim entry is `SignerSig = Constr 0 [signer_index: Int, signature: ByteArray (64 B)]` against the provider's configured $M$-of-$N$ Ed25519 committee public keys.
5. Enforces **strictly increasing `signer_index`** (preventing duplicate-signer replay), verifies at least $M$ valid `verify_ed25519_signature(pk[signer_index], m, signature_64B)`, and succeeds.

#### C. Vault Consumer Verification (`sync_logic`, `batch_logic`, `managed_logic`)
1. Single-pass decode of `ValuationEnvelope` from `Withdraw(Script(mp.valuation_validator))` (ignoring `evidence`).
2. Locate `PortfolioNAV` with `claim.vault_id == state.vault_id`, `claim.denom_asset == terms.underlying`, and `claim.basis == StrategyNonceExternal(n)`.
3. Enforce **`n == ms.strategy_nonce`** (where `state.managed == Some(ms)`).
4. Enforce `ValidityWindow` containment and TTL ceiling (`claim.valid_to - claim.valid_from <= mp.max_valuation_age_ms`).
5. Enforce `claim.net_equity == claim.gross_assets - claim.total_liabilities`.
6. Compute live net equity (**ZERO double-subtraction of `ms.liabilities`!**):
   $$E_{\text{live}} = \text{state.idle\_assets} + \text{claim.net\_equity}$$
7. Enforce the §3.7 true per-share virtual NAV circuit breaker on holder equity $E_{\text{hold},0} = E_0 - \text{owed\_fees}$ (where `owed_fees` is `fs.owed_fees` for `state.fees == Some(fs)`, else `0`) against persisted `(ms.nav_anchor_num, ms.nav_anchor_den)` (reject on `sync_logic`/`batch_logic`; trip `Impaired` on `CheckpointNAV` unless §3.6 `CB_EXEMPT` holds). `sync_logic` and `batch_logic` MUST preserve `state'.managed == state.managed` (`ms` completely unchanged); `CheckpointNAV` updates anchored `ms'.deployed_value = claim.gross_assets`, `ms'.liabilities = claim.total_liabilities`, and (when non-breaching/exempt and solvent) `(ms'.nav_anchor_num, ms'.nav_anchor_den) = (E_hold' + V_a, S' + V_s)`.

#### D. Security Analysis & Threat Mitigations

| Threat Vector | Attack Mechanism | Normative CVS-3 Mitigation |
|---|---|---|
| **Intra-TTL Latency Arbitrage** | Attacker holds a freshly signed NAV for up to `max_valuation_age_ms` and selectively submits `Deposit` or `Redeem` only if spot price moves favorably before `valid_to`. | 1. Short `max_valuation_age_ms` (e.g., 30–120 s for volatile assets; 5–15 min for low-volatility yield).<br>2. Configure `entry_bps` / `exit_bps` spread exceeding expected intra-TTL drift ($\text{spread} > \sigma \sqrt{\text{TTL}}$).<br>3. For zero-latency-arb requirements, use Mode 1 (deterministic on-chain) or Mode 3 (blind-sealed Epoch). |
| **Compromised / Outlier Oracle Key or Salami Walk** | Malicious or buggy valuator signs an inflated/crashed `net_equity` or tries to step a circuit breaker across chained user txs in one block. | 1. $M$-of-$N$ threshold Ed25519 committee across independent operators.<br>2. **True per-share virtual NAV CB (§3.7):** `sync_logic` & `batch_logic` NEVER overwrite `(ms.nav_anchor_num, ms.nav_anchor_den)` or `ms.deployed_value`/`ms.liabilities`, defeating single-block salami walks, deposit padding, and redemption amplification; abnormal jumps reject user pricing and allow permissionless `CheckpointNAV` to trip `Impaired` or `Insolvent`. |
| **Capital-Movement Double-Counting** | Attacker replays a `StrategyNonceExternal(n)` claim *after* curator executes `Allocate` (or `Unwind`) to double-count assets moved between `idle_assets` and external positions. | **Eliminated structurally by `strategy_nonce`:** `Allocate`, `Unwind`, `Harvest`, and `Rebalance` increment `ms.strategy_nonce` to $n+1$, atomically invalidating all `n`-signed claims. |
| **Liability Double-Counting** | Subtracting `ms.liabilities` on top of `claim.net_equity` (which already deducts `claim.total_liabilities`) under-prices shares and enables cheap dilution. | **Eliminated structurally (§4.4):** Across Mode 2 & Mode 3, consumer ALWAYS computes $E_{\text{live}} = \text{state.idle\_assets} + \text{claim.net\_equity}$; `CheckpointNAV` stores `ms'.deployed_value = claim.gross_assets` and `ms'.liabilities = claim.total_liabilities`. |
| **Testnet-to-Mainnet Signature Replay** | Attacker attaches a fake `ConfigDatum` reference input with Preprod `network_domain` on Mainnet to replay testnet signatures. | **Eliminated structurally (§4.6.B):** Mode 2 & Mode 3 `valuation_validator` MUST verify **`1 (claim.vault_id, "CONFIG")`** on the referenced `ConfigDatum` before reading `network_domain`. |
| **Concurrent User Throughput Race** | User A's deposit changes `StateDatum`'s `OutRef`, invalidating User B's oracle proof before it hits the chain. | **Eliminated structurally by `strategy_nonce`:** User `Deposit`/`Mint`/`Withdraw`/`Redeem`/`Batch` NEVER increment `ms.strategy_nonce`; one fresh signed claim serves unlimited concurrent user transactions inside `[valid_from, valid_to)`. |

---

### 4.7 Mode 3 — Epoch-Gated Attested NAV (`EpochAttested`)

Mode 3 pairs with the opt-in Pro-Rata Epoch lifecycle (`ConfigDatum.modules.epoch_logic`, [wire.cddl §5.10](./vectors/wire.cddl) and [CVS-ASYNC.md §7](./CVS-ASYNC.md)) for **illiquid, looped, lockup-bearing, or slow-unwinding strategies** that require multi-block curator unwinding and **strictly zero intra-TTL arbitrage exposure** (enforced via mandatory `AllowlistedSettlers` filtering `utxo_creation_slot <= ep.sealed_at`).

**Unified Scope (Identical to Mode 2):** `claim.gross_assets` covers **ALL external deployed gross** (Tier-1 receipts on `StateDatum`/companion custody AND Tier-2 `ms.position_slots`, strictly excluding `idle_assets` and `storage_lovelace`); `claim.total_liabilities` covers all external liabilities; `claim.net_equity == claim.gross_assets - claim.total_liabilities`; and `epoch_logic` computes:
$$E_{\text{epoch}} = \text{state.idle\_assets} + \text{claim.net\_equity}$$
(NEVER double-subtracting `ms.liabilities`!).

#### Epoch Realization Flow
```text
  Open (0) ──[0: SealEpoch]──► Sealed (1) ──[1: BeginRealizing]──► Realizing (2)
     ▲                             │    │                                │   │
     │           [4: AbortEpoch]───┘    └──────[2: LockEpochReady]───────┘   │
     │◄────────────────────────────────────────────[4: AbortEpoch]───────────┘
     │                                               │
     │                                               ▼
     └──────[3: CompleteEpoch (drained/timeout)]── Ready (3) ◄──[epoch_batch_logic]──┐
                                                     └───────────────────────────────┘
```

1. **Blind Batch Cutoff (`0: SealEpoch`):** Fixes `epoch_id`, `sealed_at`, `sealed_sequence = state.sequence + 1`, `total_sealed_deposits`, and `total_sealed_redemptions`. Users commit requests *before* the epoch NAV is attested, reducing intra-TTL front-running arbitrage to **zero**.
2. **Liquidity Realization (`1: BeginRealizing` + Curator `Unwind`/`Harvest` + Optional Mode-3 `CheckpointNAV`):** Curator unwinds external positions across as many transactions and blocks as needed to raise liquid `idle_assets`. Each `Unwind`/`Harvest` increments `ms.strategy_nonce`, without disturbing `epoch.sealed_sequence`. During `Sealed` or `Realizing`, `managed_logic::CheckpointNAV` ALSO accepts Mode 3 `EpochAttested(ep.epoch_id, sealed_seq, ms.strategy_nonce)` (§3.6), ensuring Mode-3-only vaults can always trip `Impaired`/`Insolvent` or re-anchor without deadlock. (If realization fails or becomes insolvent, `4: AbortEpoch` returns `Sealed | Realizing -> Open`.)
3. **NAV Lock & Single-Shot Fee Accrual (`2: LockEpochReady(exit_liquidity, fill_num, fill_den)`):**
   - `epoch_logic` verifies a fresh `PortfolioNAV` claim from `Withdraw(Script(mp.valuation_validator))` accepting **either**:
     - **Mode 3 — `EpochAttested(ep.epoch_id, sealed_seq, ms.strategy_nonce)`** (with **`strategy_nonce` bound directly in `nav_basis`** per [wire.cddl §4](./vectors/wire.cddl), preventing a stale pre-unwind Mode 3 attestation from being replayed after additional `Unwind`/`Harvest` cash movements; giving $E_{\text{epoch}} = \text{state.idle\_assets} + \text{claim.net\_equity}$, `ms'.deployed_value = claim.gross_assets`, `ms'.liabilities = claim.total_liabilities`), **OR**
     - **Mode 1 — `OnChainSnapshot(state_input_ref)`** *(explicitly accepted alongside Mode 3 even when `ms.position_slots != []`, matching [CVS-ASYNC.md §7.2](./CVS-ASYNC.md); giving $E_{\text{epoch}} = \text{claim.net\_equity}$, `ms'.deployed_value = claim.gross_assets - state.idle_assets`, `ms'.liabilities = claim.total_liabilities`)*.
   - Enforces `ValidityWindow` containment, `max_valuation_age_ms`, `claim.net_equity == claim.gross_assets - claim.total_liabilities`, and the §3.7 true per-share virtual NAV circuit breaker against `(ms.nav_anchor_num, ms.nav_anchor_den)`.
   - Updates anchored `ms'.deployed_value` and `ms'.liabilities` (so `state.idle_assets + ms'.deployed_value - ms'.liabilities == E_epoch` identically!).
   - Accrues management & performance fees **ONCE** into `owed_fees'` inside `LockEpochReady` per [CVS-CORE.md §5.1](./CVS-CORE.md) (**zero share mint, zero `fee_output`!**), updates **`(ms'.nav_anchor_num, ms'.nav_anchor_den) = (E_pre + V_a, S_0 + V_s)`**, and locks `locked_epoch_x = E_pre + V_a`, `locked_epoch_y = S_0 + V_s`, and `ready_at = Some(tx_lower)` so every subsequent `Ready` draining batch sees zero drift.
   - Verifies **`owed_fees_post + exit_liquidity <= state.idle_assets`**, **`owed_fees_post + g <= state.idle_assets`**, **`exit_liquidity <= E_pre`**, and the full `LockEpochReady` solvency and anti-drain guards in [CVS-ASYNC.md §7.2](./CVS-ASYNC.md) (strictly backed by on-chain physical liquidity and holder equity, never relying on unverified `A_dep`), locks `realized_exit_liquidity = exit_liquidity` and `fill_numerator / fill_denominator` ($\le 1$), and transitions `phase = Ready (3)`.
   - **Mode 3 Canonical Signing Preimage (Domain-Separated Blake2b-256):**
     When backed by an off-chain $M$-of-$N$ Ed25519 threshold committee, Mode 3 `valuation_validator` MUST verify **`1 (claim.vault_id, "CONFIG")`** on the referenced `ConfigDatum` before reading `network_domain` (identical to §4.6.B) and signs the 32-byte digest:
     $$m_{\text{epoch}} = \text{Blake2b-256}\!\left(\begin{aligned}
     &\texttt{"CVS/NAV/EPOCH/v3\textbackslash 0"} &&\text{(17 bytes, ASCII + NUL)}\\
     &\|\; \text{network\_domain} &&\text{(32 bytes, from authenticated ConfigDatum)}\\
     &\|\; \text{vault\_id} &&\text{(28 bytes)}\\
     &\|\; \text{enc\_asset}(\text{denom\_asset}) &&\text{(1 B } \texttt{0x00} \text{ for Ada; or } \texttt{0x01} \parallel \text{policy}_{28} \parallel \text{u8}(\text{len}) \parallel \text{name}\text{)}\\
     &\|\; \text{u128be}(\text{epoch\_id}) &&\text{(16 bytes, big-endian unsigned)}\\
     &\|\; \text{u128be}(\text{sealed\_seq}) &&\text{(16 bytes, big-endian unsigned)}\\
     &\|\; \text{u128be}(\text{strategy\_nonce}) &&\text{(16 bytes, big-endian unsigned)}\\
     &\|\; \text{u64be}(\text{valid\_from}) &&\text{(8 bytes, big-endian POSIX ms)}\\
     &\|\; \text{u64be}(\text{valid\_to}) &&\text{(8 bytes, big-endian POSIX ms)}\\
     &\|\; \text{u128be}(\text{gross\_assets}) &&\text{(16 bytes, ALL external Tier-1 + Tier-2 gross assets)}\\
     &\|\; \text{u128be}(\text{total\_liabilities}) &&\text{(16 bytes, all external liabilities)}\\
     &\|\; \text{s128be}(\text{net\_equity}) &&\text{(17 bytes: } \texttt{0x00} \text{ if } \ge 0 \text{ else } \texttt{0x01} \text{, then } \text{u128be}(|\text{net\_equity}|)\text{)}
     \end{aligned}\right)$$
     *(Mode 3 providers MAY equally compute `EpochAttested` deterministically from on-chain reference inputs.)*
4. **Deterministic Drain (`epoch_batch_logic`) & Rollover (`3: CompleteEpoch`):** Settlers invoke the separate global validator **`epoch_batch_logic` (`14,992 B`, bound into `ConfigDatum.modules.batch_logic` on Tier-2 pro-rata epoch vaults)** to drain sealed deposits and redemptions against `(locked_epoch_x, locked_epoch_y)` and `realized_exit_liquidity` until fully drained (or past `ready_at + epoch_drain_timeout_ms`), then transition `Ready -> Open` (`epoch_id + 1`).

---

### 4.8 Multi-Mode Composability

Because `valuation_validator` is a pluggable withdraw-zero script pinned in `ConfigDatum`, a single vault or curator ecosystem can compose modes seamlessly:
- A composite `valuation_validator` can emit Mode 1 `OnChainSnapshot` by aggregating deterministic `AssetPrice` claims across liquid Tier-1 receipts (e.g., Liqwid `qTokens` + CVS sub-vault shares) while supporting Mode 3 `EpochAttested` during epoch realization.
- A vault can migrate from Mode 2 (pull-oracle) to Mode 1 (deterministic on-chain) as on-chain protocol integrations mature via a timelocked `Config` update ([CVS-CORE.md §7.2](./CVS-CORE.md)) with zero migration of user shares or `vault_id`.

---

## 5. Protocol Adapter Capability Matrix & Real-Protocol Security Contracts

Every allowlisted strategy adapter (`adapter_hash ∈ accounting_profile.allowed_adapters`) is an unparameterized (or protocol-parameterized) Plutus V3 withdraw-zero script (`Withdraw(Script(adapter_hash))` with amount `0`, implementing `publish { False }` per [CVS-CORE.md §2.3](./CVS-CORE.md)). Because `managed_logic` delegates external protocol mechanics to the adapter, every compliant adapter package (shipped reference adapters `adapters/liqwid` and `adapters/sundaeswap-v4`, as well as illustrative/future integrations such as `adapters/minswap-v2`, `adapters/indigo-v2`, `adapters/cvs-subvault`, and `adapters/ada-staking`) MUST enforce the following security contracts on-chain.

### 5.1 Mandatory On-Chain Adapter Security Contracts

1. **Explicit Custody Tier & Address Isolation:**
   - Declares whether positions are **Tier-1 (fungible receipt on `StateDatum` / CIP-113 companion custody, `new_slot = None`)** or **Tier-2 (external/escrow script + `PositionSlot` / `PositionSlotDatum`)**.
   - Tier-2 adapters MUST guarantee that external order/position/escrow UTxOs NEVER share the `state_guard` payment credential, preventing batcher/scooper `count_orders` collisions and preventing unvalidated outputs from stranding at `state_guard`.

2. **Mandatory 2-Hop Escrow Pattern for Async DEXs (SundaeSwap V4 / Minswap V2):**
   Real Cardano DEX scoopers/batchers execute swap and LP orders against pool UTxOs **without** spending the vault's singleton `StateDatum` UTxO or executing `managed_logic`. Therefore, any async DEX adapter MUST implement the **2-Hop Escrow Pattern**:
   ```text
   Hop 1 (managed_logic)                       Scooper / Batcher (Async)              Hop 2 (managed_logic)
   StateDatum ──[Allocate / Unwind]──► DEX Order Script ──[Pool Fill]──► Adapter Escrow Guard ──[Unwind / Rebalance]──► StateDatum
                                       (dest = Escrow Guard)            (PositionSlotDatum)
   ```
   - **Hop 1 (Order Submission):**
     - *Entry (`Allocate`):* Sends underlying from `StateDatum` to the DEX Order Script with the order's **destination/receiver address locked strictly to the Adapter Escrow Guard** (and attached/expected `PositionSlotDatum` binding `(vault_id, slot_id)`), and records `new_slot` (with mandatory `deadline_posix_ms`) in `ms.position_slots` (`state.managed == Some(ms)`).
     - *Tier-1 LP Exit (`Unwind` in ALL health states!):* Sends Tier-1 DEX LP tokens from `StateDatum` to the DEX Withdraw Order Script via `Unwind(adapter_hash, returned_assets = 0, closed_slot_id = None, new_or_updated_slot = Some(withdraw_slot))` with order destination locked strictly to the Adapter Escrow Guard. Because this uses `Unwind`, Tier-1 LP positions remain unwindable even when the vault is `Impaired`, `Insolvent`, or `Closing`!
   - **Scooper Fill (Off-Vault):** The DEX scooper executes the order normally against the DEX pool and delivers the resulting LP tokens or underlying proceeds to the **Adapter Escrow Guard** (never touching `StateDatum` directly).
   - **Hop 2 (Escrow Sweep):** `managed_logic::Rebalance` (to settle LP tokens onto `StateDatum` and close the deposit `PositionSlot`) or `managed_logic::Unwind` (to sweep underlying proceeds into `StateDatum.idle_assets` and close the withdraw `PositionSlot`) spends the escrowed UTxO from the Adapter Escrow Guard atomically back into `StateDatum`.
   - **Order Timeout Recovery:** If the DEX order is never scooped before `slot.deadline_posix_ms`, ANY caller can permissionlessly invoke `Unwind` (`tx_lower >= dl`) to cancel the DEX Order UTxO directly back to `StateDatum`!

3. **Mandatory `PositionSlotDatum` NFT / Lineage Authentication (Anti-Spoofing):**
   Because an unparameterized Adapter Escrow Guard address can receive unsolicited UTxOs bearing forged inline `PositionSlotDatum`s from arbitrary third parties, **no adapter, valuation provider, or `@cvs/indexer` instance may trust `PositionSlotDatum` by datum contents alone**. Every Tier-2 adapter MUST cryptographically authenticate every `PositionSlotDatum` UTxO using one of two normative mechanisms:
   - **Adapter Slot Beacon NFT:** The adapter's paired minting policy mints `1 (adapter_beacon_policy, slot_id)` exclusively inside a validated `managed_logic` Hop-1 transition (`Allocate`/`Unwind`/`Rebalance`), attaches it to the DEX order / escrow UTxO (carried forward by the DEX scooper or escrow guard), and burns `-1 (adapter_beacon_policy, slot_id)` exclusively upon slot closure (`closed_slot_id == Some(slot_id)`).
   - **Protocol-Enforced Lineage Token:** For protocols whose own authentic NFT binds exact position identity (e.g., an Indigo V2 CDP NFT or protocol-minted Order NFT), the adapter commits that exact `(policy, name)` inside `slot_id = Blake2b-256(vault_id || nft_policy || nft_name)` or authenticates the protocol's minting policy on-chain.
   - *Anti-Spoofing Guarantee:* Prevents attackers from injecting counterfeit `PositionSlotDatum` UTxOs to mislead `@cvs/indexer`, poison Mode 1/Mode 2 NAV valuations, or divert permissionless post-deadline `Unwind` recovery onto a fake empty UTxO to prematurely close a real `PositionSlot`!

4. **Mandatory NFT-Receipt & Liquidation-Proof Lineage for Indigo V2 CDPs:**
   - **CDP Ownership & Lineage:** Every Indigo V2 CDP managed by a vault is identified by its unique on-chain Indigo CDP token (`(indigo_cdp_policy, cdp_asset_name)`). The `adapters/indigo-v2` adapter MUST verify the authentic Indigo CDP token policy on every `Allocate`, `Rebalance`, and `Unwind`, commit the CDP identifier in `PositionSlotDatum.adapter_state`, and ensure CDP collateral adjustments can withdraw collateral **only** to `StateDatum` (or CIP-113 companion custody).
   - **Liquidation-Proof Lineage (Anti-Brick Guarantee):** Because Indigo V2 CDPs can be liquidated externally by Stability Pool / redemption liquidators *without* spending `StateDatum`, an external liquidation destroys the CDP position while leaving its `PositionSlot` recorded in `ms.position_slots`. The Indigo V2 adapter MUST support **liquidation-proof slot closure** during `Unwind(indigo_adapter, returned_assets, Some(sid), None)` (including permissionless post-deadline recovery and `Impaired`/`Insolvent`/`Closing` unwinds): by verifying on-chain proof of external CDP liquidation (e.g., authentic Indigo CDP/protocol state showing the CDP is closed/liquidated + sweeping any residual liquidated collateral back to `StateDatum`, permitting `returned_assets == 0` on total liquidation), the dead `PositionSlot` is cleanly removed so `ms.position_slots` can always reach `[]` and never permanently brick `FinalizeClose`.

5. **Permissionless Post-Deadline Recovery Enforcement:**
   - Every async or time-lockable adapter MUST require `slot.deadline_posix_ms == Some(dl)` on `Allocate`/`Unwind(None, Some(_))`/`Rebalance` (bounded by the adapter's max order horizon) and MUST allow `Unwind` (`closed_slot_id == Some(sid)`, `new_or_updated_slot == None`) to cancel/recover the position permissionlessly whenever `tx_lower >= dl`, with all recoverable proceeds returning strictly to `StateDatum` (or CIP-113 companion custody).

6. **Strict Output-Allocation Disjointness, Vault Binding & Mandatory `Harvest` Verification:**
   - Each adapter takes explicit input/output index parameters in its withdraw-zero redeemer and MUST verify every credited output index is pairwise disjoint from `state_output` and any other output claimed by the same or another adapter.
   - Every adapter MUST read the vault's `StateDatum` (authenticated via `1 (vault_id, "STATE")`) and verify `Withdraw(Script(config.modules.managed_logic))` is present in `tx.withdrawals` (matching `vault_id` and `state_input_ref`) so the adapter cannot be invoked outside a valid `managed_logic` transition.
   - **Mandatory `Harvest` Redeemer & `is_new_yield` Verification:** Every Harvest-capable adapter MUST decode `managed_logic_redeemer.action` from `tx.redeemers[Withdraw(Script(config.modules.managed_logic))]` and verify (a) `harvested_assets` matches the exact protocol-verified yield inflow credited to `StateDatum` (or CIP-113 companion custody), and (b) `is_new_yield == True` **iff** the yield source is provably excluded from `valuation_validator`'s `PortfolioNAV` (`False` for any previously marked yield converted from external positions into `idle_assets`).

7. **Real-World Cardano Oracle Liveness & Fail-Closed Safeguards:**
   - **Heartbeat / Freshness Propagation:** Reject any oracle reference input (Charli3, Orcfax, Pyth, protocol interest index) whose on-chain timestamp exceeds its configured heartbeat (`oracle_max_age_ms`), and intersect all constituent oracle windows into `ValuationClaim.validity`.
   - **Multi-Source / Deviation Cross-Check:** Where multiple feeds or on-chain pool TWAPs exist, cross-check primary vs. secondary sources and reject if divergence exceeds configured tolerance.
   - **Fail-Closed Circuit Breaker — NEVER Silent Zero:** If an oracle feed stalls, disappears, or produces an out-of-bounds reading, the valuation provider MUST fail-closed (blocking user entries/exits at corrupted prices) and permit `CheckpointNAV` / `SetHealth` to trip `health = Impaired`. **A valuation provider or adapter MUST NEVER substitute `0` for a missing, stale, or unpriced external position or oracle feed** — substituting `0` artificially depresses NAV and lets attackers mint shares for pennies to steal the external portfolio once the feed recovers.

---

### 5.2 Reference Protocol Adapter Capability Matrix

| Adapter Package | Custody Tier | Allocate / Unwind Atomicity | Async Lineage, Escrow & Recovery | Valuation Mode(s) | Oracle / Pricing Source & Safeguards |
|---|---|---|---|---|---|
| **`adapters/liqwid`** *(shipped reference adapter)* | **Tier 1** (`qTokens` held directly on `StateDatum`) | **Atomic 1-tx** supply & redeem | N/A (atomic; fallback to liquidity-wait if utilization is 100%) | **Mode 1** (`AssetPrice` / `OnChainSnapshot`) | On-chain Liqwid `MarketParams` + `MarketState` `qTokenRate` ref inputs; fail-closed if interest index stale |
| **`adapters/sundaeswap-v4`** *(shipped reference adapter)* | **Tier 2** (`PositionSlot` + Escrow Guard + Slot Beacon NFT) for **spot-swap CLMM `underlying <-> target_asset`** positions | **2-Hop Async Spot Swap** (`Allocate` $\to$ SundaeSwap V4 swap order $\to$ Escrow Guard holding `target_asset`; `Unwind` $\to$ reverse swap order $\to$ Escrow Guard $\to$ `Unwind` proceeds back to `idle_assets`) | Mandatory **2-Hop Escrow Guard** (`PositionSlotDatum` authenticated by Slot Beacon NFT `(adapter_hash, slot_id)`); mandatory `deadline_posix_ms` enabling permissionless order cancel directly to `StateDatum` | **Mode 1** (`sundaeswap_v4_valuation` deterministic CLMM pricing) | On-chain SundaeSwap V4 pool UTxO reserves, pool NFT, band/fee config hashes & cumulative CLMM price-impact across all active Tier-2 slot states (no external Charli3/Orcfax oracle) |
| **`adapters/minswap-v2`** *(illustrative/future example)* | **Tier 2** for orders & escrow (`PositionSlot` + Escrow Guard); **Tier 1** for settled LP tokens on `StateDatum` | **2-Hop Async** (`Allocate` $\to$ Order $\to$ Escrow $\to$ `Rebalance` LP; LP exit via `Unwind(0, None, Some(slot))` in ALL health states $\to$ Order $\to$ Escrow $\to$ `Unwind` proceeds) | Mandatory **2-Hop Escrow Guard** (`PositionSlotDatum` authenticated by Slot Beacon NFT); mandatory `deadline_posix_ms` enabling permissionless order cancel directly to `StateDatum` | **Mode 1** (LP reserves via pool ref input) or **Mode 2** | Pool reserve ratio + anti-manipulation cross-check vs. external oracle (Charli3/Orcfax); rejects flash-manipulated spot reserves |
| **`adapters/indigo-v2`** *(illustrative/future example)* | **Tier 2** (`PositionSlot` + authenticated `PositionSlotDatum` for CDP / Stability Pool) | **Atomic 1-tx** (CDP adjust / SP deposit) or **Mode 3 Epoch** for leveraged loops | Authentic **Indigo CDP NFT lineage**; debt accounted in `claim.total_liabilities`; **liquidation-proof `Unwind` closure** removes dead slot if externally liquidated | **Mode 1** (single CDP) or **Mode 2 / Mode 3** (multi-CDP) | Indigo on-chain Oracle UTxO (Charli3/Orcfax) with strict heartbeat TTL; fail-closed on stale iAsset feed; never zeroes collateral |
| **`adapters/cvs-subvault`** *(Vault-of-Vaults, illustrative/future example)* | **Tier 1** (child CIP-68 `(333)` shares on `StateDatum`, or CIP-113 companion custody) | **Atomic 1-tx** (child `sync_logic`) or **Async 2-tx** (child `batch_logic` via `PositionSlot`) | For async child requests: `RequestDatum.recovery.refund_address` locked to parent escrow/state + `deadline_posix_ms` permissionless refund | **Mode 1** (`cvs_vault_pricer` `PreviewRedeem` across all 4 health states + CB/TTL propagation; 2–3 levels max in 1 tx) or **Mode 2 / Mode 3** | 100% deterministic child `StateDatum` + `ConfigDatum` ref inputs; `parent.max_nav_deviation_bps > child.entry_bps + child.exit_bps` |
| **`adapters/ada-staking`** *(illustrative/future example)* | **Tier 1** (native ADA via `terms.stake_ref == Some(Inline(cred))`) | **Atomic 1-tx** `Harvest(adapter, amount, is_new_yield = True)` | N/A (stake never leaves `StateDatum` custody; Conway DRep delegation required to withdraw rewards) | Native `idle_assets` (zero external oracle required) | Exact `tx.withdrawals[cred]` reward amount verified directly from ledger context |

---

## 6. Normative Conformance Checklist

An implementation is **CVS-MANAGED conformant** iff it satisfies all of the following invariants:

1. **Typed `StateDatum` Blocks, Unified `owed_fees` Accounting & Holder Insolvency:** `state.managed == Some(ms)` (`ManagedState`) is mandatory for `ManagedVault` (and `None` for `DirectCustody`, making non-zero managed fields on `DirectCustody` unrepresentable at the type level), and `state.fees: Option<FeeState>` uses the unified 5-field `FeeState` (`owed_fees, fee_mgmt_rem, last_fee_timestamp, hwm_num, hwm_den`). Across all 3 modes, `claim.net_equity == claim.gross_assets - claim.total_liabilities`. Mode 1 uses $E_{\text{live}} = \text{claim.net\_equity}$; Mode 2 & Mode 3 (both covering ALL Tier-1 + Tier-2 external gross) use $E_{\text{live}} = \text{state.idle\_assets} + \text{claim.net\_equity}$ (NEVER double-subtracting `ms.liabilities`). `CheckpointNAV(fee_claim)` accepts Mode 1, Mode 2, AND Mode 3 `EpochAttested` during `Sealed`/`Realizing`, always accrues pending fees into `owed_fees'`, supports `None` (zero mint, zero `fee_output`), `Some(ClaimUnderlying(amount, fee_output))` (direct cash sweep $\le \min(\text{owed\_fees}', \text{idle\_assets})$, zero mint), and `Some(ClaimFeeShares(amount, fee_output))` (bulk `ceil`-settled share mint, works even at `idle_assets == 0`); `LockEpochReady` accepts both Mode 3 `EpochAttested` and Mode 1 `OnChainSnapshot` and accrues fees into `owed_fees'` with zero mint. Insolvency is evaluated strictly on holder equity $E_{\text{hold},0} = E_0 - \text{owed\_fees}_0 \le 0 \land S_0 > 0$, resetting `fs'.owed_fees = 0` and `fs'.fee_mgmt_rem = 0` (when `state.fees == Some(fs)`) upon transitioning to `Insolvent` or `Closing(_, True)`.
2. **Physical Custody Parity, CIP-113 Carve-Out & Tier-1 Receipt Isolation:** Enforces [CVS-CORE.md §4.2](./CVS-CORE.md) (`idle_assets` + `storage_lovelace` for ADA; `idle_assets` for native/CIP-113 underlying, with no separate physical fee bucket) for both standard native/ADA underlying and CIP-113 companion custody UTxOs (`terms.underlying_cip113 == Some(ref)`), limiting the CIP-113 zero-underlying-delta `Withdraw(Script(vault_id))` carve-out (`allow_zero_delta_withdraw = True`, `receipt_mode == 0`) strictly to manager-authorized Tier-1 receipt burn/swap operations **`Unwind(None, _)` and `Rebalance` only** (forbidding zero-delta `Withdraw(Script(vault_id))` on `Allocate`, `Harvest`, `Unwind(Some(_), _)`, and `CheckpointNAV`, while preserving exact underlying delta `idle_assets' - idle_assets` and `V_custody_out(ADA) >= V_custody_in(ADA)`, and handling `-amount` on `CheckpointNAV(Some(ClaimUnderlying(amount, _)))`). `CheckpointNAV`, `Harvest`, and `Unwind(Some(_), _)` enforce `without_underlying_and_ada(V_state') == without_underlying_and_ada(V_state)`; `Allocate` enforces `receipts_ge(out_r, in_r)`; `Unwind(None, _)` and `Rebalance` preserve all non-adapter receipt policies.
3. **No Arbitrary `realized_pnl`, Full-Health Async Unwinds & `Allocate`/`Harvest` Guards:** `Unwind` has zero `realized_pnl` field (neutral cash-vs-book transfer) and supports `new_or_updated_slot` for both partial slot unwinds and Tier-1 DEX LP $\to$ Tier-2 async withdraw orders across **all** health states (`Healthy`, `Impaired`, `Insolvent`, `Closing`). `Allocate` enforces `ms'.deployed_value <= 2^128 - 1`, `ms'.strategy_nonce <= U`, and additive `added_storage_lovelace`. `Harvest` enforces `harvested_assets >= 1`, explicit `is_new_yield: bool_data`, and mandatory adapter decoding/verification of `harvested_assets` and `is_new_yield`.
4. **True Per-Share Virtual NAV Anchor (`ms.nav_anchor_num`, `ms.nav_anchor_den`) & Realized-Cash-Profit Exception:** `mp.max_nav_deviation_bps > 0` requires `governance.admin == Some(_)`. `Allocate`, `Unwind`, `Rebalance`, `sync_logic`, and `batch_logic` / `epoch_batch_logic` NEVER overwrite `(ms.nav_anchor_num, ms.nav_anchor_den)` (and `sync_logic`/`batch_logic`/`epoch_batch_logic` preserve `state'.managed == state.managed` completely unchanged). `CheckpointNAV`, `LockEpochReady`, `SetHealth(Healthy)`, `Recapitalize` (if $E' > 0$), and `Harvest(is_new_yield = True)` (strictly when **`state.health == Healthy && ms.deployed_value == 0 && ms.liabilities == 0`**) update `(ms'.nav_anchor_num, ms'.nav_anchor_den) = (E_hold' + V_a, S' + V_s)`. All consumers evaluate `CB_BREACH` over holder equity $E_{\text{hold},0} = E_0 - \text{owed\_fees}$ against `(ms.nav_anchor_num, ms.nav_anchor_den)`, with `CheckpointNAV` exempting objective 100%-cash realized profits (`ms'.deployed_value == 0 && ms'.liabilities == 0 && E_0 == state.idle_assets` strictly above anchor) and explicit `governance.admin` co-authorization.
5. **`strategy_nonce` Discipline, Bounded Pause Auto-Clear & Zero-Mint Guard:** `ms.strategy_nonce` increments by `+1` *exclusively* on `Allocate`, `Unwind`, `Harvest`, and `Rebalance` (and is bound inside Mode 2 `StrategyNonceExternal(n)` and Mode 3 `EpochAttested(epoch_id, sealed_seq, n)`). `state.pause: Option<PauseState { flags: 1..15, expires_at }>` auto-clears to `None` whenever `tx_lower >= p.expires_at`. Actions `0..3` — and `CheckpointNAV` whenever `fee_claim != Some(ClaimFeeShares(_))` — enforce `tx.mint[vault_id] == empty` (and `tx.mint[share_policy] == empty`). All actions `0..4` are blocked when `epoch == Some(Ready)`.
6. **Authenticated Config Domain & Anti-Replay:** Mode 2 and Mode 3 `valuation_validator` scripts MUST authenticate **`1 (claim.vault_id, "CONFIG")`** on the referenced `ConfigDatum` before reading `terms.network_domain`, and Mode 3's `"CVS/NAV/EPOCH/v3\0"` preimage commits `u128be(epoch_id) || u128be(sealed_seq) || u128be(strategy_nonce)`.
7. **Single-Pass Valuation Consumer & Dual Freshness:** Consumers verify `Withdraw(Script(mp.valuation_validator))`, decode ONLY `[magic, wire_version, claims, _ignored]` (never traversing `evidence`), and enforce both `[tx_lower, tx_upper) ⊆ [valid_from, valid_to)` and `valid_to - valid_from <= mp.max_valuation_age_ms`.
8. **Vault-of-Vaults & Real Protocol Adapter Safety:** `cvs_vault_pricer` handles all 4 child health states (`Healthy`, `Impaired`, `Insolvent`, `Closing`), computes child holder equity $E_{\text{hold},A} = E_{0,A} - \text{owed\_fees}'_A$ (zero cash-starvation freeze possible!), checks child insolvency strictly on holder equity $E_{\text{hold},0,A} \le 0 \land S_A > 0$, and propagates child CB + `max_valuation_age_ms`. Async DEX adapters implement the 2-Hop Escrow Pattern with NFT/lineage-authenticated `PositionSlotDatum`, permissionless post-deadline recovery (`tx_lower >= deadline_posix_ms`), and Indigo V2 CDP adapters enforce NFT lineage + liquidation-proof slot closure. Missing or stale oracles MUST fail closed and NEVER default to `0`.
