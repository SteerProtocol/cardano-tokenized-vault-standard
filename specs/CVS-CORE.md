# CVS-CORE: Cardano Vault Standard Core Specification (CVS-WIRE-3)

**Status:** Normative Specification — CVS-3 (CVS-WIRE-3)  
**Wire Version:** `CVS-WIRE-3` (`magic = 0x43545653`, `wire_version = 3`; `"CTVS"` ASCII prefix retained from the standard's original *Cardano Tokenized Vault Standard* working title for wire compatibility)  
**Canonical Schema:** [wire.cddl](./vectors/wire.cddl) | [schema.json](./vectors/schema.json) | [math-vectors.json](./vectors/math-vectors.json)

---

## 1. Scope & Design Philosophy

`CVS-CORE` defines the shared economic kernel, Plutus V3 script topology, Conway ledger registration/certifying rules, role authorization model, zero-griefing fee crystallization, health/insolvency/closure state machine, and governance invariants common to every Cardano Vault Standard (CVS-3) vault.

Companion specifications:
- [CVS-SYNC.md](./CVS-SYNC.md) — ERC-4626 synchronous operations (`Deposit`, `Mint`, `Withdraw`, `Redeem`) and hybrid-mode rules.
- [CVS-ASYNC.md](./CVS-ASYNC.md) — ERC-7540 asynchronous `Request`, recovery, lean full-fill `Batch`, merged $O(N)$ `claim_script` / `DirectDelivery`, and opt-in Pro-Rata Epoch Realization.
- [CVS-MANAGED.md](./CVS-MANAGED.md) — Hybrid custody, `strategy_nonce`, curator actions, and Unified Valuation v1 (all 3 composable modes).
- [CVS-ECOSYSTEM.md](./CVS-ECOSYSTEM.md) — Per-curator Factory & Registry blueprint, CIP-68 / CIP-25 v2 / CIP-113 tokens, `@cvs/tx` (Blaze) & Conway Wallet-Effects verifier, and DB-backed `@cvs/indexer` OpenAPI `v1`.

### 1.1 Core Architectural Principles
1. **No 16 KB Monoliths & Zero Circular Hashes:** Heavy validation executes in **shared, unparameterized Plutus V3 withdraw-zero logic modules**, allowing all vaults to reuse global reference scripts. `claim_script` merges claim spend+withdraw into a single multi-purpose script (eliminating mutual hash circularity).
2. **Composability Without Double-Satisfaction:** Validators NEVER enforce blanket bans on `tx.withdrawals == []`, non-key inputs, or auxiliary data. Instead, security is enforced via:
   - **Strict 1-to-1 guard-to-redeemer binding** (`state_guard` and `request_guard` read `tx.redeemers[Withdraw(Script(h))]`),
   - **Unique inline datum tagging** on every payout output (`InlineDatum(claim_ref)` / `InlineDatum(own_out_ref)` / `InlineDatum(request_ref)` / `InlineDatum(state_input_ref)`),
   - **Strict physical custody & Tier-1 receipt conservation**, and
   - **Explicit module allowlists in `ConfigDatum`**.
3. **Single Source of Truth:** All constructor tags, field orders, canonical CBOR rules (`#6.1280..#6.1400` for tags `7..127`, `#6.2`/`#6.3` for `>= 2^64`, chunked `<= 64 B` `bounded_bytes`), and native Plutus V3 `Address` types are normatively defined in [wire.cddl](./vectors/wire.cddl).

---

## 2. Plutus V3 Script Topology, Identity & Conway Ledger Rules

### 2.1 Global Unparameterized Scripts + Tiny Per-Vault Identity Mint Policy

Every CVS-3 vault is identified by its 28-byte **`vault_id`** (`PolicyId` $P$ of its lightweight per-vault identity minting policy):

| Component | Parameterization | Role & Binding Invariants |
|---|---|---|
| **`vault_mint(seed: OutRef)`** | Parameterized ONLY by genesis `seed` (`OutRef`) | Per-vault identity policy $P$ (`~2.5 KB`). Delegates `InitializeVault` validation to global **`config_guard.withdraw(InitVaultRedeemer)`**; delegates `Cip68Default` share mints/burns (`DelegateSupplyUpdate`) to the spent `STATE` UTxO's active logic module; allows `BurnTerminalBeacons` ONLY when `tx.mint[P]` equals **exact** `{"STATE": -1, "CONFIG": -1}` (+ optional `{(100)++label: -1}`, zero other assets!). When `underlying_cip113 == Some(_)`, `vault_mint.withdraw(VaultWithdrawRedeemer(state_input_ref))` checks `1 (P, "STATE")` is spent at `state_input_ref`, delegating exact companion PLB conservation to every `State`-mutating logic module. |
| **`state_guard`** | Unparameterized (global shared ref script) | Locks `StateDatum` carrying `1 (P, "STATE")` at `Address(Script(state_guard), terms.stake_ref)`. Role-Before-Datum checks `1 (P, "STATE")`, locates `ConfigDatum` (`1 (P, "CONFIG")` at `Script(config.modules.config_guard)`) strictly exclusively in `tx.reference_inputs` (for read-only ops) OR `tx.inputs` (ONLY when delegating to `lifecycle_logic` for `ExecuteUpdate` / `FinalizeClose`, rejecting Conway PV10 overlap!), verifies `config.modules.state_guard == own_hash`, verifies `DelegateToLogic(h)` matches one of the **6 state-operating logic modules** (`lifecycle_logic`, `admin_logic`, `sync_logic`, `batch_logic`, `managed_logic`, `epoch_logic` — never `claim_script`), AND reads `tx.redeemers[Withdraw(Script(h))]` to enforce **`fields[2] == P && fields[3] == own_out_ref`** (1-to-1 anti-hijack binding). |
| **`request_guard`** | Unparameterized (global shared ref script) | Locks async `RequestDatum`. On `DelegateToLogic(h)`, reads `ConfigDatum` strictly from `tx.reference_inputs` (rejecting PV10 overlap), verifies `config.modules.request_guard == own_hash`, `config.modules.batch_logic == Some(h)` (binding `batch_logic` on Tier-1 full-fill vaults or `epoch_batch_logic` on Tier-2 pro-rata epoch vaults), AND `tx.redeemers[Withdraw(Script(h))][2] == recovery.vault_id`. Also handles fast-path `CancelRequest`/`ExpiryRefund` with `InlineDatum(own_out_ref)` payout outputs, and `request_guard.withdraw(RequestWithdrawRedeemer)` enforces strict 1-to-1 global CIP-113 companion escrow conservation (both paired and standalone recovery via `RequestEscrowDatum`, Tag `6`, and `pl_base`-verified Branch-B `SettlementConservation`). |
| **`claim_script`** | Unparameterized multi-purpose (`spend` + `withdraw`) | Merged global Claim guard & $O(N)$ delivery module (zero hash circularity!). `spend` reads dynamic `own_hash` and asserts `Script(own_hash) ∈ tx.withdrawals`; `withdraw` validates `1..32` Claims across arbitrary vaults in $O(N)$ with `InlineDatum(claim_ref)` payout outputs and enforces paired `ClaimEscrowDatum` (Tag `7`, `#6.1280`) CIP-113 companion escrow conservation whenever `V_claim(claim.asset) < claim.economic_quantity`. |
| **`config_guard`** | Unparameterized multi-purpose (`spend` + `withdraw`) | Locks `ConfigDatum` carrying `1 (P, "CONFIG")` (+ optional factory beacon `(F, P)`). `withdraw(InitVaultRedeemer)` validates all vault genesis invariants (sharing `valid_config_bundle` with `ProposeUpdate`!). `spend` handles `ProposeUpdate`, `CancelUpdate`, `DelegateExecuteUpdate(state_input_ref)` (verifies `config.modules.config_guard == own_hash`, `Withdraw(Script(config.modules.lifecycle_logic)) == 0`, `state_input_ref` carries `1 (P, "STATE")` in `tx.inputs`, AND `tx.redeemers[Withdraw(Script(lifecycle_logic))]` satisfies **`fields[2] == P && fields[3] == state_input_ref && fields[5] == Constr 0 [own_out_ref, _]`**!), and `BurnOnClose` (requires `-1 (P, "STATE") && -1 (P, "CONFIG")` in `tx.mint`). |
| **`metadata_guard`** | Unparameterized (global shared ref script) | Locks CIP-68 `(100)` ref NFT (`0x000643b0 ++ label`). Handles `UpdateMetadata` (`governance.metadata_authority`, preserving exact address, `reference_script == None`, rejecting duplicate map keys, and locking `decimals` & all 5 CVS identity keys immutable) and `BurnOnClose` (requires `-1 (P, "STATE") && -1 (P, "CONFIG")` in `tx.mint`). |
| **Withdraw-Zero Logic Modules** | Unparameterized (global shared ref scripts) | `lifecycle_logic` (required on ALL vaults — Config-spending `0: ExecuteUpdate`, `1: FinalizeClose`), `admin_logic` (required on ALL vaults — read-only Config runtime ops `0..5`: `CollectFees`, `TopUpReserve`, `SetPause`, `SetHealth`, `InsolventWipeoutRedeem`, `Recapitalize`), `sync_logic`, `batch_logic` (Tier-1 full-fill async, `epoch == None`) / `epoch_batch_logic` (`14,992 B`, separate global validator bound into `ConfigDatum.modules.batch_logic` on Tier-2 pro-rata epoch vaults), `managed_logic`, `epoch_logic`. All share the uniform redeemer prefix `[magic, wire_version, vault_id, state_input_ref, ...]`. |

### 2.2 Beacon & Share Tokens
- **`(P, "CONFIG")` (`0x434f4e464947`):** Quantity `1` at `config_guard` until `FinalizeClose`.
- **`(P, "STATE")` (`0x5354415445`):** Quantity `1` at `Address(Script(state_guard), terms.stake_ref)` until `FinalizeClose`.
- **Share Tokens (per `terms.share_profile`):**
  - **`Cip68Default(label)` (Tag `0`):** Genesis mints `1` reference NFT `(P, 0x000643b0 ++ label)` at `metadata_guard`. Fungible shares are `(P, 0x0014df10 ++ label)` minted/burned under policy `P`.
  - **`Cip113Programmable(...)` (Tag `1`):** Policy `P` mints ONLY `CONFIG`, `STATE`, and CIP-68 `(100)` ref NFT (so beacons NEVER enter CIP-113's `programmable_logic_base`!). Shares are minted/burned under a **separate** CIP-113 `share_policy` (`issuance_mint(pl_base, issuance_logic)`), where `issuance_logic` checks `1 (P, "STATE")` is spent in `tx.inputs` (delegating exact supply delta to the active vault logic module). See [CVS-ECOSYSTEM.md §4](./CVS-ECOSYSTEM.md).
- **Zero-Mint Guard on Non-Supply Transitions:** Every `State`-spending transition that does NOT mint/burn shares (`admin_logic` ops `1, 2, 3, 5`, `CollectFees(ClaimUnderlying)`, `lifecycle_logic::ExecuteUpdate`, `managed_logic` ops `0..3`, `CheckpointNAV` when `fee_claim != Some(ClaimFeeShares(_))`, and ALL `epoch_logic` ops `0..4`) MUST explicitly enforce **`tx.mint[P] == empty`** (and **`tx.mint[share_policy] == empty`** for CIP-113 shares). On `FinalizeClose`, `tx.mint[P]` MUST equal **exact** `{"STATE": -1, "CONFIG": -1}` (+ mandatory `{(100)++label: -1}` for `Cip68Default`, optional for `Cip113Programmable`), and `tx.mint[share_policy]` MUST be **empty** (and CIP-113 `issuance_logic` also rejects whenever `tx.mint[P]["STATE"] == -1`).

### 2.3 Conway Ledger Registration, Certifying (`publish`) & Staking Rules
1. **Withdraw-Zero Registration:** On Cardano Conway, every script invoked via `tx.withdrawals` (`config_guard`, `lifecycle_logic`, `admin_logic`, `sync_logic`, `batch_logic`, `claim_script`, `managed_logic`, `epoch_logic`, `valuation_validator`, adapters, `request_guard`/`vault_mint`/`cip113_issuance` under CIP-113, `RoleAuth::WithdrawScript`) MUST have its stake credential registered on-chain via Conway `RegCert` (`keyDeposit` = 2 ADA) prior to use.
2. **Mandatory `publish` Anti-Poisoning & Anti-Deregistration Handler:**
   - Every global withdraw-zero script MUST implement **`publish(_redeemer, _cert, _tx) { False }`** (rejecting ALL `UnRegCert`, `StakeDelegCert`, `VoteDelegCert`, etc.; Conway `RegCert` does not invoke the script).
   - This permanently prevents (a) attackers deregistering global logic scripts to steal the 2 ADA deposit and brick all vaults, AND (b) attackers delegating a logic script to a pool to accrue `> 0` staking rewards that would permanently break `Withdraw(Script(h)) == 0`!
   - For per-vault `vault_mint(seed)` (when registered for CIP-113 custody), `publish` MUST reject all delegation certs and allow `UnRegCert` **ONLY** in a `FinalizeClose` transaction burning `-1 (P, "STATE") && -1 (P, "CONFIG")` (reclaiming the 2 ADA deposit cleanly).
3. **Staking Credentials on Vault State (`terms.stake_ref`):**
   - `StateDatum` lives at native Plutus V3 `Address(Script(state_guard), terms.stake_ref)` where `stake_ref = Option<Inline(Credential)>` (rejecting legacy `Pointer` addresses).
   - When `terms.stake_ref == Some(Inline(cred))`, `cred` SHOULD be delegated to a pool AND delegated to a Conway DRep (e.g. `VoteDelegCert(AlwaysAbstain)`) so staking rewards are withdrawable.
   - Under `ManagedVault`, staking rewards withdrawn into `State` are accounted via `managed_logic::Harvest(ada_staking_adapter, amount, is_new_yield = True)`. Under `DirectCustody`, `Some(Inline(cred))` rewards accrue to `cred`'s external reward recipient (they MUST NOT be injected into `State` without updating accounting).

### 2.4 Normative Genesis (`vault_mint::InitializeVault` + `config_guard.withdraw(InitVaultRedeemer)`)
To keep `vault_mint(seed)` compact without duplicating config validation across multiple scripts, `vault_mint` on `InitializeVault(config_output, state_output, metadata_output)` verifies:
1. `seed` is spent in `tx.inputs`.
2. `tx.mint[P]` contains **EXACTLY** `+1 (P, "CONFIG")`, `+1 (P, "STATE")`, and (if `metadata_output == Some(_)`) `+1 (P, 0x000643b0 ++ label)` — **zero share tokens (`(333)`)** and zero other assets!
3. `config_out = tx.outputs[config_output]` holds `1 (P, "CONFIG")` and valid `ConfigDatum` with `vault_id == P`; `Script(config.modules.config_guard)` is present in `tx.withdrawals` with `InitVaultRedeemer` satisfying `vault_id == P`, `seed == seed`, `config_output`, `state_output`, and `metadata_output`.

Global withdraw-zero **`config_guard.withdraw(InitVaultRedeemer)`** validates all genesis invariants:
- Pairwise disjoint output indices (`config_output`, `state_output`, optional `metadata_output`, optional `custody_output`), `reference_script == None` on all persistent singleton/custody outputs (CIP-119 anti-griefing), and `seed` does NOT carry `1 (P, "STATE")`.
- `ConfigDatum`: `magic == 0x43545653`, `wire_version == 3`, `vault_id == P`, `seed` matches spent input, **`config_version == 1`** (reserving `RequestBody.config_version == 0` as wildcard), `pending_update == None`, locked at valid `Address(Script(modules.config_guard), _)`, `V_config(ADA) == config.storage_lovelace`. If `factory_policy == Some(F)`, MUST verify `value_of(config_out, (F, P)) == 1` (proving factory beacon co-mint!).
- **`StateDatum` (13 compact fields with 4 typed `Option` blocks):**
  - Core fields: `sequence == 0`, `idle_assets == 0`, `economic_supply == 0`, `health == Healthy`, `pause == None` (`PauseState` is unrepresentable with `flags == 0`!).
  - **`fees: option<FeeState>`:** `None` if `entry_bps == 0 && exit_bps == 0 && management_bps == 0 && performance_bps == 0`; else `Some(FeeState { owed_fees: 0, fee_mgmt_rem: 0, last_fee_timestamp, hwm_num: terms.virtual_assets, hwm_den: terms.virtual_shares })`, where `last_fee_timestamp == 0` if `management_bps == 0 && performance_bps == 0` else `tx_lower` (`0 <= tx_lower <= posix_ms_max`).
  - **`managed: option<ManagedState>`:** `None` iff `accounting_profile == DirectCustody (0)`; `Some(ManagedState { strategy_nonce: 0, deployed_value: 0, liabilities: 0, nav_anchor_num: terms.virtual_assets, nav_anchor_den: terms.virtual_shares, position_slots: [] })` iff `accounting_profile == ManagedVault (_)`.
  - **`epoch: option<EpochState>`:** `Some(open_epoch_0)` (with `fill_denominator == 1`, `uqty_pos`) iff `modules.epoch_logic == Some(_)` else `None`.
  - Locked at `Address(Script(modules.state_guard), terms.stake_ref)`.
- **Configuration Safety Invariants:**
  - Execution modes valid (§8), 32-byte `terms.network_domain`, `1 <= terms.max_batch <= 32`, `governance.min_reserve_topup_lovelace >= 1`, `terms.max_backing` in `None | Some(>= 0)` (`Some(0)` permits deposit freeze), pairwise distinct policies across `{P, underlying_policy?, share_policy?, factory_policy?}`, unique `allowed_adapters` and `AllowlistedSettlers.allowed`, `terms.max_tx_validity_ms > 0` whenever `management_bps > 0`.
  - If `accounting_profile == ManagedVault(mp)`: `mp.max_nav_deviation_bps <= 9999`, and if `mp.max_nav_deviation_bps > 0`, **`governance.admin` MUST be `Some(_)`** (so `Impaired` is always recoverable!).
  - If `share_profile == Cip113Programmable(sp)`: `sp.share_policy != P`, `tx.mint[sp.share_policy] == empty` at genesis.
  - If `underlying_cip113 == Some(ref)`: `custody_output == Some(c_ix)` anchors initial companion UTxO at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(P))))` holding `0` underlying, `reference_script == None`, and zero non-ADA tokens, and `RegCert(Script(P))` is registered on-chain. If `underlying_cip113 == None`, `custody_output` MUST be `None`.
  - *(Note: When claiming CIP-113 fees via `ClaimUnderlying` or `ClaimFeeShares`, the payout routes to `terms.fees.fee_recipient` if already a valid non-aliasing PLB address, or `Address(Script(pl_base), Some(Inline(fee_recipient.payment)))`; Enterprise PLB and `custody_addr` aliasing `Script(P)` are strictly forbidden at genesis, `ProposeUpdate`, and runtime!)*
  - If `metadata_output == Some(m_ix)`: `tx.outputs[m_ix]` sits at valid `Address(Script(modules.metadata_guard), _)` with `reference_script == None` holding `1 (P, 0x000643b0 ++ label)` with structurally valid duplicate-key-free CIP-68 inline datum `Constr 0 [map, 1, extra]` containing all required mutable fields and all 5 lowercase-hex CVS-3 identity keys (see [CVS-ECOSYSTEM.md §3](./CVS-ECOSYSTEM.md)).

---

## 3. Generalized Role Authorization (`RoleAuth`)

Every authority field (`admin`, `deployer`, `pause_authority`, `manager`, `metadata_authority`, `controller`, and `settlers` entries) uses the bounded, non-recursive `RoleAuth` enum ([wire.cddl §1](./vectors/wire.cddl)):

| Tag | Variant | On-Chain Verification Predicate |
|---:|---|---|
| `0` | `Key(vkh)` | `vkh` appears in `tx.extra_signatories`. |
| `1` | `WithdrawScript(script_hash)` | `Script(script_hash)` appears as a key in `tx.withdrawals` (`>= 0`). Supports native multisigs, timelocked scripts, and Plutus DAOs. |
| `2` | `CapabilityNft(policy, name)` | At least `1` unit of `(policy, name)` is present in at least one input in `tx.inputs`. |

---

## 4. Core Economic Kernel & Precision

### 4.1 Quantity Domain & Arithmetic Precision
- **Stored / wire non-negative quantities (`UQty`):** $[0, 2^{128} - 1]$ (CBOR `#6.2` for $\ge 2^{64}$).
- **Stored / wire signed quantities (`SQty`):** $[-(2^{128} - 1), 2^{128} - 1]$ (CBOR `#6.3` for $< -2^{64}$).
- **Timestamps (`posix_ms`):** $[0, 2^{53} - 1]$ (`9007199254740991`, safe across JS/JSON & Plutus).
- **Intermediate math:** Unbounded arbitrary-precision integers (Plutus `Int` / JS `BigInt`).
- **Constants:** $\text{BPS} = 10{,}000$, $\text{MS\_PER\_YEAR} = 31{,}557{,}600{,}000$, $\text{MGMT\_FEE\_DENOM} = 315{,}576{,}000{,}000{,}000$.

### 4.2 Physical Custody Partition & Mandatory Tier-1 Receipt Conservation
Let `StateDatum` hold core fields `(idle_assets, economic_supply, storage_lovelace)`, optional `fees: Option<FeeState>` (defaulting all fee counters to `0` when `None`), and optional `managed: Option<ManagedState>` (`None` for `DirectCustody`; `Some(m)` for `ManagedVault`):

1. **Physical Custody Invariant (Unified `idle_assets` — No Separate Physical Fee Bucket):**
   - **Standard Native/ADA Underlying (`terms.underlying_cip113 == None`):**
     - If `terms.underlying == Ada`:
       $$V_{\text{state}}(\text{ADA}) = \text{idle\_assets} + \text{storage\_lovelace}$$
     - If `terms.underlying == NativeAsset(u_p, u_n)`:
       $$V_{\text{state}}(u_p, u_n) = \text{idle\_assets}, \qquad V_{\text{state}}(\text{ADA}) = \text{storage\_lovelace}$$
     - Plus `1 (P, "STATE")`, zero foreign tokens under `DirectCustody`, and allowlisted Tier-1 receipt tokens under `ManagedVault`.
   - **CIP-113 Programmable Underlying (`terms.underlying_cip113 == Some(ref)`):**
     - `StateDatum` UTxO holds `1 (P, "STATE")` + `V_state(ADA) == storage_lovelace` (+ Tier-1 non-CIP-113 receipts if `ManagedVault`).
     - Underlying tokens (`idle_assets`) live in companion custody UTxO(s) at `Address(Script(ref.programmable_logic_base), Some(Inline(Script(P))))`.
     - **Companion Conservation Rule:** Every `State`-mutating logic module MUST enforce that across all inputs and outputs at `custody_addr = Address(Script(ref.programmable_logic_base), Some(Inline(Script(P))))`, net underlying change equals exact `idle_assets' - idle_assets`, continuing companion ADA is preserved (`V_custody_out(ADA) >= V_custody_in(ADA)`), non-underlying CIP-113 Tier-1 receipts are strictly conserved (`other_out == other_in`), continuing custody outputs have `reference_script == None`, and no non-`StateDatum` `Script(_)` input staked to `Script(P)` outside `custody_addr` is spent (blocking cross-`pl_base` drain). On `FinalizeClose`, the terminal sweep rule instead requires `sum_in_u >= idle_assets && sum_in_ada > 0 && sum_out == 0` (grief-proof against 1-lovelace/dust donations!). When `terms.underlying_cip113 == None` (or whenever underlying delta is `0` outside `lifecycle_logic::FinalizeClose` and `managed_logic` Tier-1 receipt burn/swap operations **`Unwind(None, _)` and `Rebalance` only** — `allow_zero_delta_withdraw = True`, strictly forbidden on `Allocate`, `Harvest`, `Unwind(Some(_), _)`, and `CheckpointNAV`), `Withdraw(Script(P))` is **strictly forbidden**.
2. **Mandatory Tier-1 Receipt Conservation (Non-Strategy Transitions):**
   - For **EVERY** non-strategy `State` transition (`sync_logic`, `batch_logic`, `admin_logic`, `epoch_logic`, `CheckpointNAV`, `ExecuteUpdate`), validators MUST enforce:
     $$\text{without\_underlying\_and\_ada}(V_{\text{state}'}) == \text{without\_underlying\_and\_ada}(V_{\text{state}})$$
     so Tier-1 receipts (Liqwid `qTokens`, LP tokens, child vault shares) can NEVER be stolen or mutated outside an authorized `managed_logic` strategy action.
3. **Net Equity ($E_{\text{total}}$) & Holder Equity ($E_{\text{hold}}$):**
   - **`DirectCustody`:** `managed == None` $\implies E_{\text{total}} = \text{idle\_assets} \ge 0$.
   - **`ManagedVault`:** Using Unified Valuation v1 ([CVS-MANAGED.md §4](./CVS-MANAGED.md)), where `claim.net_equity == claim.gross_assets - claim.total_liabilities` identically across all 3 modes:
     - Mode 1 (`OnChainSnapshot`): $E_{\text{total}} = \text{claim.net\_equity}$.
     - Mode 2 (`StrategyNonceExternal`) & Mode 3 (`EpochAttested`): $E_{\text{total}} = \text{state.idle\_assets} + \text{claim.net\_equity}$ (external liabilities are ALREADY deducted inside `claim.net_equity` — NEVER double-subtract `ms.liabilities`!).
   - **Unified Fee Deduction:** Let `owed_fees` be `fs.owed_fees` when `state.fees == Some(fs)` else `0`. Holder-attributable equity is ALWAYS:
     $$E_{\text{hold}} = E_{\text{total}} - \text{owed\_fees}$$
     *(On `DirectCustody`, $E_{\text{hold}} = \text{idle\_assets} - \text{owed\_fees}$, so user exits can never drain below `owed_fees`. On `ManagedVault`, spendable exit liquidity is `idle_assets`, because any `owed_fees` exceeding `idle_assets` can always be claimed in bulk as minted fee shares!)*

### 4.3 Virtual Offsets & Conversion Equations (When $E > 0$ or $(E = 0 \land S = 0)$)
Given $E \ge 0$ (with $E = 0 \implies S = 0$), circulating supply $S \ge 0$, and configured offsets $V_a \ge 1, V_s \ge 1$:
$$X = E + V_a, \qquad Y = S + V_s$$

**Pure conversions:**
$$\text{convertToSharesDown}(a) = \left\lfloor \frac{a \cdot Y}{X} \right\rfloor, \qquad \text{convertToSharesUp}(a) = \left\lceil \frac{a \cdot Y}{X} \right\rceil$$
$$\text{convertToAssetsDown}(s) = \left\lfloor \frac{s \cdot X}{Y} \right\rfloor, \qquad \text{convertToAssetsUp}(s) = \left\lceil \frac{s \cdot X}{Y} \right\rceil$$

**Entry / Exit markup fee helpers** ($b \in [0, 9999]$):
$$\text{feeRaw}(n, b) = \left\lceil \frac{n \cdot b}{10{,}000} \right\rceil, \qquad \text{feeTotal}(g, b) = \left\lceil \frac{g \cdot b}{10{,}000 + b} \right\rceil$$

**Fee-bearing ERC-4626 previews** (vault-favorable rounding):
1. **Deposit** ($g > 0$, $b_{\text{in}}$): $f = \text{feeTotal}(g, b_{\text{in}})$, $a_{\text{net}} = g - f$, $s_{\text{out}} = \lfloor a_{\text{net}} \cdot Y / X \rfloor$.
2. **Mint** ($s > 0$, $b_{\text{in}}$): $a_{\text{net}} = \lceil s \cdot X / Y \rceil$, $f = \text{feeRaw}(a_{\text{net}}, b_{\text{in}})$, $g_{\text{in}} = a_{\text{net}} + f$.
3. **Withdraw** ($a_{\text{net}} > 0$, $b_{\text{out}}$): $f = \text{feeRaw}(a_{\text{net}}, b_{\text{out}})$, $g_{\text{req}} = a_{\text{net}} + f$, $s_{\text{in}} = \lceil g_{\text{req}} \cdot Y / X \rceil$.
4. **Redeem** ($s > 0$, $b_{\text{out}}$): $g_{\text{out}} = \lfloor s \cdot X / Y \rfloor$, $f = \text{feeTotal}(g_{\text{out}}, b_{\text{out}})$, $a_{\text{net}} = g_{\text{out}} - f$.

**Zero-Output Rejection Invariant:** For all normal (`Healthy` / `Impaired`) executions, economic input and output MUST be strictly positive ($> 0$). Pure view functions (`convertTo*`) may return `0`. The sole zero-output carve-out is `admin_logic::InsolventWipeoutRedeem` (§6.3–§6.4).

---

## 5. Unified `owed_fees` Architecture & Virtual-Offset HWM Crystallization

All four fees live in `terms.fees` (`FeeSchedule`) and default cleanly to `0 bps`. To eliminate the Cardano ~1.4 ADA min-UTxO tax on users and unify Direct & Managed vaults, **ALL fees (entry, exit, management, and HWM performance) accrue purely inside `FeeState.owed_fees` on `StateDatum` during user operations — zero `fee_output` UTxOs on user transactions!**

Whenever `management_bps > 0`, every fee-crystallizing transaction MUST enforce a finite half-open validity interval with **`tx_upper - tx_lower <= terms.max_tx_validity_ms`** (eliminating `DirectCustody` validity-width fee evasion!).

### 5.1 Deterministic Fee Accrual Ordering (Normative, Zero User `fee_output`!)
Executed strictly **before** pricing/settling user operations (`sync_logic`, Tier-1 `batch_logic`, Tier-2 `LockEpochReady`, `managed_logic::CheckpointNAV`, `DirectCustody` `CollectFees`, and fee-changing `ExecuteUpdate`):

1. **Fast-Path Skip:** If `state.fees == None` (or `management_bps == 0 && performance_bps == 0`), skip time/HWM accrual completely (`owed_fees_pre = owed_fees`, $E_{\text{pre}} = E_0 - \text{owed\_fees}$, $S_{\text{pre}} = S_0$).
2. **Verify Valuation:** Compute total pre-fee equity $E_0$ and pre-fee holder equity $E_{\text{hold},0} = E_0 - \text{fs.owed\_fees}$.
3. **Guard Skip:** Require finite `tx_lower >= fs.last_fee_timestamp`. If $S_0 == 0$ or $E_{\text{hold},0} \le 0$ or `state.health != Healthy`, skip accrual (advance `last_fee_timestamp' = tx_lower`, preserve `owed_fees`, `fee_mgmt_rem`, and HWM).
4. **Zero-Griefing Management Fee Accrual** (`management_bps > 0`, $\Delta t = \text{tx\_lower} - \text{fs.last\_fee\_timestamp} \ge 0$):
   - Exact remainder-preserving numerator:
     $$\text{num} = \text{fs.fee\_mgmt\_rem} + E_{\text{hold},0} \cdot \text{management\_bps} \cdot \Delta t$$
     $$F_{\text{mgmt,raw}} = \left\lfloor \frac{\text{num}}{\text{MGMT\_FEE\_DENOM}} \right\rfloor, \qquad \text{fee\_mgmt\_rem}' = \text{num} \bmod \text{MGMT\_FEE\_DENOM}$$
   - **Long-Idle Anti-Brick Cap:** If $F_{\text{mgmt,raw}} \ge E_{\text{hold},0}$:
     $$F_{\text{mgmt}} = \left\lfloor \frac{E_{\text{hold},0} \cdot \text{management\_bps} \cdot \Delta t}{\text{MGMT\_FEE\_DENOM} + \text{management\_bps} \cdot \Delta t} \right\rfloor < E_{\text{hold},0}, \qquad \text{fee\_mgmt\_rem}' = 0$$
     Else $F_{\text{mgmt}} = F_{\text{mgmt,raw}}$. Let $E_1 = E_{\text{hold},0} - F_{\text{mgmt}} > 0$.
5. **Virtual-Offset High-Water-Mark Performance Fee** (guaranteed $F_{\text{perf}} < E_1$):
   - Trigger strictly over **virtual-offset price** $(E_1 + V_a) / (S_0 + V_s)$:
     Only if `performance_bps > 0` AND $(E_1 + V_a) \cdot H_{\text{den}} > (S_0 + V_s) \cdot H_{\text{num}}$:
     $$X_{\text{hwm}} = \left\lceil \frac{(S_0 + V_s) \cdot H_{\text{num}}}{H_{\text{den}}} \right\rceil, \qquad \Pi = \min\!\Bigl(E_1,\; \max\bigl(0,\, (E_1 + V_a) - X_{\text{hwm}}\bigr)\Bigr), \qquad F_{\text{perf}} = \left\lfloor \frac{\Pi \cdot \text{performance\_bps}}{10{,}000} \right\rfloor$$
6. **Unified Accrual Into `owed_fees` (Zero Mint, Zero `fee_output`!):**
   Let $F_{\text{total}} = F_{\text{mgmt}} + F_{\text{perf}}$ (strictly $< E_{\text{hold},0}$):
   $$\text{owed\_fees}_{\text{pre}} = \text{fs.owed\_fees} + F_{\text{total}} \le U, \qquad E_{\text{pre}} = E_{\text{hold},0} - F_{\text{total}} > 0, \qquad S_{\text{pre}} = S_0$$
   - Entry fee $f_{\text{in}}$ on `Deposit`/`Mint`: adds `gross` to `idle_assets`, adds $f_{\text{in}}$ to `owed_fees'` ($\implies E_{\text{hold}}' = E_{\text{pre}} + a_{\text{net}}$); pure share mint `+s_out`.
   - Exit fee $f_{\text{out}}$ on `Withdraw`/`Redeem`: deducts `a_net` from `idle_assets`, adds $f_{\text{out}}$ to `owed_fees'` ($\implies E_{\text{hold}}' = E_{\text{pre}} - g_{\text{out}}$); pure share burn `-s_in`.
7. **Exact Post-Fee Virtual HWM Update:**
   If step 5 triggered (new high): update HWM to the exact post-fee virtual share price:
   $$H'_{\text{num}} = E_{\text{pre}} + V_a, \qquad H'_{\text{den}} = S_{\text{pre}} + V_s$$
8. **Advance `last_fee_timestamp' = tx_lower`.**
9. **Re-Entry Bootstrap HWM Ratchet ($S_0 = 0 \to S' > 0$) & Full-Exit Accumulator Reset:**
   - Whenever ANY exit reaches `economic_supply' == 0` (or `CheckpointNAV` transitions `health` to `Insolvent` / `Closing(_, True)`), reset `fee_mgmt_rem' = 0` (and on `Insolvent` / `InsolventWipeoutRedeem`, reset `owed_fees' = 0` so residual cash goes 100% pro-rata to wiped-out shareholders!).
   - Whenever a `Deposit`/`Mint`/`Batch` transitions from $S_0 = 0$ to $S' > 0$ (in Tier-2 `Ready`, ONLY when `ep.locked_epoch_y == V_s`), ratchet HWM to `(E' + V_a, S' + V_s)` if higher.

### 5.2 Bulk Protocol Fee Claim (`FeeClaimMode` — Cash OR Shares at Claim Time!)
The protocol claims accumulated `owed_fees` in bulk via `admin_logic::CollectFees(claim)` or `managed_logic::CheckpointNAV(Some(claim))` (with `InlineDatum(state_input_ref)` on `fee_output`):
- **`0: ClaimUnderlying(amount, fee_output)`:**
  - Requires `state.health ∈ {Healthy, Impaired, Closing(_, False)}` (rejected on `Insolvent` and `Closing(_, True)`!), `1 <= amount <= min(owed_fees, state.idle_assets)`, and `tx.mint[P] == empty`, `tx.mint[share_policy] == empty`.
  - Sweeps `amount` underlying directly to `fee_recipient` (or valid non-aliasing PLB address if `underlying_cip113 == Some(_)`), updating `idle_assets' = idle_assets - amount`, `owed_fees' = owed_fees - amount`. Leaves $E_{\text{hold}}$ and $S$ **100% unchanged** — requires **zero Valuation v1** on both `DirectCustody` and `ManagedVault`!
- **`1: ClaimFeeShares(amount, fee_output)`:**
  - Requires **`state.health == Healthy`** strictly, `S_0 > 0`, `1 <= amount <= owed_fees`, live holder equity $E_{\text{hold}} = E_0 - \text{owed\_fees} > 0$ (verified via Valuation v1 on `ManagedVault`!), and `state.epoch == None || ep.phase != Ready`.
  - Computes bulk minted shares and **`ceil`-settled** fee reduction on the exact ERC-4626 virtual-offset curve $(E_{\text{hold}} + V_a,\, S_0 + V_s)$ (mathematically guaranteeing zero holder dilution even post-drawdown, zero protocol arbitrage, and zero infinite `dt = 0` retry loop!):
    $$s_{\text{fee}} = \left\lfloor \frac{\text{amount} \cdot (S_0 + V_s)}{E_{\text{hold}} + V_a} \right\rfloor \ge 1, \qquad F_{\text{settled}} = \left\lceil \frac{s_{\text{fee}} \cdot (E_{\text{hold}} + V_a)}{S_0 + V_s} \right\rceil \le \text{amount}$$
  - Mints `s_fee` shares to `fee_output` (`InlineDatum(state_input_ref)`), sets `owed_fees' = owed_fees - F_settled`, `economic_supply' = S_0 + s_fee`, AND max-ratchets `(hwm_num', hwm_den')` to $(E_{\text{hold}}' + V_a,\, S' + V_s)$ if higher (preventing `dt = 0` phantom performance-fee loops; works even when `idle_assets == 0` on 100%-deployed managed vaults!).

---

## 6. Health, Loss, Insolvency, Recapitalization & Terminal Closure

```text
  ┌──────────[SetHealth(Healthy) + Valuation E > 0]──────────┐
  ▼                                                          │
Healthy (0) ────[SetHealth(Impaired) / CB]────► Impaired (1) ┘
  ▲   │                                              │
  │   ├──[CheckpointNAV: E_hold <= 0 && S > 0]──► Insolvent (2) ◄──(from Impaired)
  │   │                                              │   │
  └───┼──[Recapitalize + SetHealth(Healthy), E > 0]──┘   │
      │                                                  │
      └──[SetHealth(Closing) from Healthy/Impaired/──────┘
          Insolvent]
                            │
                            ▼
             Closing(close_after, insolvent) (3)
                            │
       [lower >= close_after && S == 0 && slots == []]
                            ▼
                      FinalizeClose
```

### 6.1 Loss Waterfall & Signed Equity
1. Uncrystallized gains above HWM evaporate first (HWM never lowers on drawdowns — automatic loss carryforward).
2. Remaining losses reduce `deployed_value` / net equity $E$ pro-rata across `economic_supply`.
3. `deployed_value` is a signed `SQty` and MUST NEVER be clamped to `0`. Whenever holder equity $E_{\text{hold},0} = E_0 - \text{owed\_fees} \le 0$ and $S > 0$, `health` MUST transition to `Insolvent` (resetting `owed_fees' = 0` and `fee_mgmt_rem' = 0`, and never treating it as a fresh bootstrap!).

### 6.2 Health-State Capabilities Matrix

| Health State | Sync/Async Entry | Normal Exit | `admin_logic::InsolventWipeoutRedeem` | Curator Strategy |
|---|---|---|---|---|
| **`Healthy (0)`** | Allowed (unless paused) | Allowed (unless paused) | Forbidden | Allowed |
| **`Impaired (1)`** | **Blocked** | Allowed (if $E > 0$) | Forbidden | **Unwind / Harvest only** |
| **`Insolvent (2)`** | **Blocked** | **Blocked** | **Allowed (oracle-free!)** | **Unwind only** |
| **`Closing(t, ins)` (3)** | **Blocked** | Allowed if `!ins && E > 0` (`exit_bps = 0`!) | Allowed if `ins` (oracle-free!) OR (`lower >= t && (e_hold <= 0 \|\| quote_redeem(S).a_net == 0)`) | **Unwind only** |

### 6.3 `admin_logic::InsolventWipeoutRedeem` (Tag `4`) & `Recapitalize` (Tag `5`)
Because `InsolventWipeoutRedeem` lives inside **`admin_logic`** (mandatory on **ALL** vaults, including pure-async vaults with `sync_logic == None`):
- **Epoch Isolation & Config Lookup:** ALL 6 `admin_logic` ops (`0..5`) MUST read `ConfigDatum` **strictly from `tx.reference_inputs`** (never `tx.inputs`!). Both `InsolventWipeoutRedeem` and `Recapitalize` require **`state.epoch == None || ep.phase == Open (0)`** (use `AbortEpoch` first if a Tier-2 epoch is in `Sealed`/`Realizing`, or `CompleteEpoch` if in `Ready`).
- **Permitted Health Branches:**
  1. `health == Insolvent` (oracle-free insolvent mode), OR
  2. `health == Closing(_, insolvent = True)` (oracle-free insolvent mode), OR
  3. `health == Closing(close_after, insolvent = False)` (solvent dust-burn mode): requires `tx_lower >= close_after` AND `e_hold <= 0 || quote_redeem(e_hold, S, Va, Vs, 0, S).net == 0` (for `ManagedVault`, oracle-free `e_0 = idle_assets` is permitted ONLY when `deployed_value == 0 && liabilities == 0 && position_slots == [] && underlying_cip113 == None` and zero Tier-1 receipts; otherwise requires Valuation v1!).
- **Wipeout Formula, Outputs & Fee Preservation:** Zero fees ($f = 0$), zero virtual offsets, exact share burn `-exact_shares` (`1 <= exact_shares <= S`), Tier-1 receipt conservation, and CIP-113 companion delta `-a_out` (forbidding `Withdraw(Script(P))` when `a_out == 0`):
  - Let $\text{distributable\_idle} = \text{idle\_assets}$ in insolvent mode (`Insolvent` / `Closing(_, True)`, resetting `owed_fees' = 0, fee_mgmt_rem' = 0`), OR $\max(0,\; \text{idle\_assets} - \text{owed\_fees})$ in solvent `Closing(_, False)` mode (**preserving `fs.owed_fees`** intact and resetting `fee_mgmt_rem' = 0` only when `S' == 0`!):
  $$a_{\text{out}} = \left\lfloor \frac{\text{exact\_shares} \cdot \text{distributable\_idle}}{\text{state.economic\_supply}} \right\rfloor$$
  - If $a_{\text{out}} > 0$: `receiver_output` MUST be `Some(r_ix)` (`r_ix != state_output`) with `value_of(tx.outputs[r_ix], terms.underlying) >= a_out` (and valid non-aliasing PLB address if `underlying_cip113 == Some(_)`).
  - **Zero-Output Carve-Out:** When $a_{\text{out}} == 0$, `receiver_output` MUST be `None` so worthless/dust shares can ALWAYS burn down to `economic_supply == 0`.
- **`admin_logic::Recapitalize(amount)` (Tag `5`):** Requires `state.epoch == None || ep.phase == Open (0)`, `health ∈ {Impaired, Insolvent}` (permissionless or `admin`), adds `amount > 0` underlying directly into `idle_assets` (+ CIP-113 companion custody if `underlying_cip113 == Some(_)`), updates `(nav_anchor_num', nav_anchor_den')` on `ManagedVault` if $E_{\text{anchor}}' > 0$, and enforces **zero share minting** (`tx.mint[P] == empty`, `tx.mint[share_policy] == empty`).

### 6.4 Terminal Vault Closure (`SetHealth(Closing)` -> `FinalizeClose`)
1. **`InitiateClose` (`admin_logic::SetHealth(Closing(close_after, insolvent))`):** Authorized by `governance.admin`. Requires `epoch == None || ep.phase == Open`, `close_after >= tx_upper + terms.max_request_ttl_ms`, and sets `insolvent = (state.health == Insolvent)`.
   - Immutable vaults (`governance.admin == None`) cannot enter `Closing` and remain permanently live.
2. **Terminal Exit Window:** While `health == Closing(close_after, _)`, **`effective_exit_bps = 0`** unconditionally across `sync_logic` and `batch_logic` (preventing `exit_bps > 0` from deadlocking final share redemption!). If `e_hold <= 0` or residual virtual-offset dust makes `quote_redeem(S).a_net == 0` after `close_after`, `admin_logic::InsolventWipeoutRedeem` burns the final shares to `S == 0`.
3. **`FinalizeClose` (`lifecycle_logic` Tag `1`):** Authorized by `governance.admin`. Requires `health == Closing(close_after, _)`, `tx_lower >= close_after`, `economic_supply == 0`, `position_slots == []`, and `epoch == None || ep.phase == Open`.
   - Reads `ConfigDatum` strictly from `tx.inputs` (spent with `ConfigAction::BurnOnClose(state_input_ref)`).
   - Burns **exact** `tx.mint[P] == {"STATE": -1, "CONFIG": -1}` (+ mandatory `{(100)++label: -1}` for `Cip68Default`, optional for `Cip113Programmable`, spent at `metadata_guard` with `MetadataAction::BurnOnClose(state_input_ref)`), enforces `tx.mint[sp.share_policy] == empty` (for `Cip113Programmable`), and (if `factory_policy == Some(F)`) burns **`-1 (F, P)`** via `factory_mint::BurnVaultBeacon(P)`.
   - If `underlying_cip113 == Some(_)`, verifies `verify_cip113_companion_sweep` (`sum_in_u >= idle_assets && sum_in_ada > 0 && sum_out == 0`, grief-proof against dust donations!), sweeps all companion custody UTxOs cleanly to `sweep_output`, and deregisters `Script(P)` (`UnRegCert`, valid in the same Conway tx since withdrawals execute before certs!).
   - Sweeps all residual dust + `owed_fees` + `storage_lovelace` to `tx.outputs[sweep_output]`.

---

## 7. Governance, Timelocks, Pause Safety & Anti-DoS (`admin_logic`)

### 7.1 `admin_logic::SetHealth` Transition Table (Tag `3`)
Requires `state.epoch == None || ep.phase == Open (0)` (except `Healthy -> Impaired` in `Sealed`/`Realizing`, or `AbortEpoch` first):
- `Healthy -> Impaired`: `admin` or `manager` (blocked during `ep.phase == Ready`; permissionless via `CheckpointNAV` circuit breaker).
- `Impaired -> Healthy` / `Insolvent -> Healthy`: `admin`, requires `epoch == None || ep.phase == Open`, finite `tx_lower >= fs.last_fee_timestamp` (advances **`last_fee_timestamp' = tx_lower`** so downtime is NEVER billed retroactively!), and proves holder equity $E_0 - \text{owed\_fees} > 0$ (for `ManagedVault`, via fresh Valuation v1, atomically re-anchoring `deployed_value'`, `liabilities'`, and **`(nav_anchor_num', nav_anchor_den') = (E_0 - owed_fees + V_a, S_0 + V_s)`** so the circuit breaker never ping-pongs back to `Impaired`!).
- `Healthy | Impaired | Insolvent -> Closing(close_after, insolvent)`: `admin` AND `epoch == None || ep.phase == Open` AND `close_after >= tx_upper + terms.max_request_ttl_ms`.
- `* -> Insolvent`: **Rejected on-chain** (`SetHealth(Insolvent)` always fails; `Insolvent` is entered exclusively via `managed_logic::CheckpointNAV` when holder equity $E_{\text{hold},0} = E_0 - \text{owed\_fees}_0 \le 0$ and $S_0 > 0$).
- `Closing -> *`: **Forbidden** (irreversible once initiated).

### 7.2 Governed Timelocked `Config` Updates (`ProposeUpdate` -> `ExecuteUpdate`)
- If `governance.admin == None`, `ConfigDatum` is **permanently immutable**.
- If `governance.admin == Some(auth)`:
  1. **`ProposeUpdate(update, config_output, added_storage_lovelace)` (`config_guard` Tag `0`):** Requires `auth`, `executable_after >= tx_upper + governance.timelock_delay_ms`, allows `config.storage_lovelace' = config.storage_lovelace + added_storage_lovelace`, and **forbids mutating**: `vault_id`, `seed`, `factory_policy`, `terms.network_domain`, `terms.underlying`, `terms.underlying_cip113`, `terms.share_profile`, `terms.virtual_shares`, `terms.virtual_assets`, `modules.metadata_guard`, `modules.request_guard`, `modules.claim_script`.
  2. **`CancelUpdate(config_output)` (`config_guard` Tag `1`):** Requires `auth`; clears `pending_update = None`.
  3. **`ExecuteUpdate(config_input_ref, config_output)` (`lifecycle_logic` Tag `0` + `config_guard` Tag `2`):**
     - Requires **`state.epoch == None || ep.phase == Open (0)`** unconditionally, and enforces **`tx.mint[P] == empty && tx.mint[share_policy] == empty`** (zero share minting on config updates!).
     - Spends `ConfigDatum` (`config_in.out_ref == config_input_ref`) AND `StateDatum` atomically once `tx_lower >= pending.executable_after` (`0 <= tx_lower <= posix_ms_max`; permissionless or `auth`).
     - **Fee Sync & Anti-Retroactivity Invariant:** Whenever any of `(management_bps, performance_bps, fee_recipient, accounting_profile)` changes:
       - If `(old.management_bps > 0 || old.performance_bps > 0) && state.fees != None`: enforce `tx_upper - tx_lower <= old.max_tx_validity_ms` when `old.management_bps > 0`, and accrue old management/performance fees into `owed_fees'` at `tx_lower` (requiring Valuation v1 on `ManagedVault` only when `state.health == Healthy && S > 0`; zero `fee_output`!).
       - If `state.fees == None` and any proposed fee rate is non-zero (`new.entry_bps > 0 || new.exit_bps > 0 || new.management_bps > 0 || new.performance_bps > 0`): initialize **`state'.fees = Some(FeeState { owed_fees: 0, fee_mgmt_rem: 0, last_fee_timestamp: init_ts, hwm_num: hn, hwm_den: hd })`**, where `init_ts = tx_lower` when `new.management_bps > 0 || new.performance_bps > 0` (else `0`), and `(hn, hd) = (E_pre + V_a, S + V_s)` (requiring `state.health == Healthy && E_pre > 0`) when `new.performance_bps > 0 && S > 0` (else `(V_a, V_s)`). Whenever `old.management_bps == 0 && new.management_bps > 0`, enforce `tx_upper - tx_lower <= new.max_tx_validity_ms` (both on `None -> Some` initialization and on `Some -> Some` updates).
       - If `state.fees == Some(fs)` and `(old.management_bps == 0 && new.management_bps > 0) || (old.management_bps == 0 && old.performance_bps == 0 && new.performance_bps > 0)`: require `tx_lower >= fs.last_fee_timestamp`, and explicitly set **`last_fee_timestamp' = tx_lower`** (so enabling fees never bills retroactively or bricks). If `new.management_bps == 0`, clear `fee_mgmt_rem' = 0`.
       - If `old.performance_bps == 0 && new.performance_bps > 0 && S > 0`: resolve live $E_0$ (via Valuation v1 on `ManagedVault` even if old fees were `0`), require $E_{\text{pre}} > 0$ (`state.health == Healthy`), and set `(hwm_num', hwm_den') = (E_pre + V_a, S_pre + V_s)` (`valid_uqty_pos`).
     - **Safety Preconditions:**
       - Switching `ManagedVault -> DirectCustody`: requires `ms.deployed_value == 0 && ms.liabilities == 0 && ms.position_slots == []` AND **`without_underlying_and_ada(V_state) == {(P, "STATE"): 1}`** (zero residual Tier-1 receipt tokens!), setting `state'.managed = None`.
       - Proposed `terms`/`governance` MUST satisfy all genesis safety invariants (§2.4: `max_nav_deviation_bps > 0 => admin == Some(_)`, valid modes).
       - If `factory_policy == Some(F)`, MUST reference `RegistryDatum` proving `proposed_modules` matches an active `approved_template`.
     - Increments `config_version + 1` in both `ConfigDatum'` and `StateDatum'`; delivers `StateDatum'` to `Address(Script(proposed_modules.state_guard), proposed_terms.stake_ref)` and `ConfigDatum'` to `Address(Script(proposed_modules.config_guard), config_in.address.stake_credential)` (preserving stake credential and `reference_script == None`!).

### 7.3 Bounded Pause & Auto-Clear (`SetPause`, Tag `2`)
- `StateDatum.pause: Option<PauseState { flags: 1..15, expires_at: posix_ms }>` makes unbounded pause or `Some(flags == 0)` **unrepresentable at the type level**: `1 = EntryPaused`, `2 = ExitPaused`, `4 = StrategyPaused`, `8 = AsyncRequestPaused`.
- `SetPause(new_flags, expires_at)` requires `governance.pause_authority`, rejects no-op transitions, enforces zero mint:
  - When `new_flags == 0`: requires `expires_at == None` and sets `state'.pause = None`.
  - When `new_flags in 1..15`: requires `expires_at == Some(exp)` with `tx_upper < exp <= tx_upper + governance.max_pause_duration_ms`, and sets `state'.pause = Some(PauseState { flags: new_flags, expires_at: exp })`.
- **Automatic Expiry & Auto-Clear:** Whenever `state.pause == Some(p)` and `tx_lower >= p.expires_at`, effective pause flags evaluate to `0` AND any `State`-mutating logic module MUST auto-clear `state'.pause = None`.

### 7.4 Anti-DoS Maintenance Rules (`TopUpReserve` Tag `1`, `CollectFees` Tag `0`)
- **`TopUpReserve(added_lovelace)`:** Permissionless; requires `added_lovelace >= governance.min_reserve_topup_lovelace` and `tx.mint[P] == empty` (and `tx.mint[share_policy] == empty`).
- **`CollectFees(claim: FeeClaimMode)`:**
  - `ClaimUnderlying(amount, fee_output)`: sweeps `1 <= amount <= min(owed_fees, idle_assets)` underlying directly to `fee_recipient` with `InlineDatum(state_input_ref)` (zero oracle needed on BOTH `DirectCustody` and `ManagedVault`; enforces zero share mint; permissionless when `amount == min(owed_fees, idle_assets)`, or `manager`/`admin` for partial claims!).
  - `ClaimFeeShares(amount, fee_output)`: on **`DirectCustody`** vaults (when `epoch == None || ep.phase != Ready`), accrues any pending time/HWM fees and mints `s_fee >= 1` shares (`ceil`-settled!) to `fee_recipient` with `InlineDatum(state_input_ref)`. On **`ManagedVault`**, `ClaimFeeShares` runs exclusively via `managed_logic::CheckpointNAV(Some(ClaimFeeShares(...)))` (which validates Valuation v1).

---

## 8. Execution Mode Validation Rule

`terms.execution_modes` (`3..15`): bit `0` (`1`) = Sync Entry, bit `1` (`2`) = Sync Exit, bit `2` (`4`) = Async Entry, bit `3` (`8`) = Async Exit.

**Genesis & `ExecuteUpdate` Invariant:**
$$(\text{modes} \mathbin{\&} \texttt{0x5}) \neq 0 \;\land\; (\text{modes} \mathbin{\&} \texttt{0xA}) \neq 0$$
Module bindings MUST match:
- `modules.lifecycle_logic`: ALWAYS required (handles `ConfigDatum`-spending `0: ExecuteUpdate` and `1: FinalizeClose`; vault genesis lives on `config_guard.withdraw(InitVaultRedeemer)`).
- `modules.admin_logic`: ALWAYS required (handles read-only `ConfigDatum` runtime admin/emergency ops `0..5`: `CollectFees`, `TopUpReserve`, `SetPause`, `SetHealth`, `InsolventWipeoutRedeem`, `Recapitalize`).
- `(modes & 0x3) != 0` $\implies$ `modules.sync_logic == Some(_)`.
- `(modes & 0xC) != 0` $\implies$ `modules.batch_logic == Some(_)` (binding `batch_logic` for Tier-1 full-fill async vaults when `modules.epoch_logic == None`, or the separate global validator `epoch_batch_logic` (`14,992 B`) for Tier-2 pro-rata epoch vaults when `modules.epoch_logic == Some(_)`) and `modules.claim_script == Some(_)`.
- `accounting_profile == ManagedVault(_)` $\implies$ `modules.managed_logic == Some(_)` and `governance.manager == Some(_)`.
- `management_bps > 0` $\implies$ `terms.max_tx_validity_ms > 0`.
