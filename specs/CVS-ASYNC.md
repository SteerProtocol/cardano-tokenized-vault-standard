# CVS-ASYNC: Cardano Vault Standard Asynchronous Vault Specification (ERC-7540 / CVS-WIRE-3)

**Status:** Normative Specification — CVS-3 (CVS-WIRE-3)  
**Wire Version:** `CVS-WIRE-3` (`magic = 0x43545653`, `wire_version = 3`)  
**Dependencies:** [CVS-CORE.md](./CVS-CORE.md) | [CVS-MANAGED.md](./CVS-MANAGED.md) | [wire.cddl](./vectors/wire.cddl)

---

## 1. Scope & Two-Tier Async Architecture

`CVS-ASYNC` defines the normative ERC-7540 asynchronous deposit and redemption lifecycle for Cardano Vault Standard (`CVS-3`) vaults. It adapts ERC-7540's asynchronous request/claim model to Cardano's eUTxO architecture so users submit requests with **zero `State` UTxO contention**, retain **unconditional opaque-body recovery**, compose safely with **CIP-113 programmable tokens**, and settle deterministically via shared unparameterized Plutus V3 withdraw-zero logic modules.

### 1.1 Two-Tier Execution Model

CVS-3 separates asynchronous execution into two cleanly layered tiers so liquid vaults pay zero epoch/partial-fill overhead while illiquid managed vaults gain full pro-rata realization:

| Dimension | **Tier 1 (Default): Lean Full-Fill Async Batching** | **Tier 2 (Opt-In): Pro-Rata Epoch Realization** |
|---|---|---|
| **Activation** | `modules.epoch_logic == None` and `state.epoch == None`; `modules.batch_logic` binds global **`batch_logic`** | `modules.epoch_logic == Some(h)` and `state.epoch == Some(EpochState)`; `modules.batch_logic` binds separate global **`epoch_batch_logic` (`14,992 B`)** |
| **Target Vaults** | Liquid `DirectCustody` and liquid `ManagedVault` vaults (incl. hybrid sync+async) | Illiquid `ManagedVault` vaults requiring multi-block strategy unwinding & epoch NAV attestation |
| **Fill Semantics** | Strict full-fill (`allow_partial_fill == False`, `epoch_id == None`, `remainder_output == None`) | Full-fill or Sybil-proof floor-down pro-rata partial fill (`0 < fill_numerator <= fill_denominator`, `epoch_id == Some(min_epoch_id)`) |
| **Delivery Modes** | `FundedClaim (0)` (via merged `claim_script`) and `DirectDelivery (1)` (datum-tagged) | `FundedClaim (0)` and `DirectDelivery (1)` |
| **Lifecycle** | Continuous single-snapshot batching on `State` | Explicit `Open -> Sealed -> Realizing -> Ready -> Open` state machine with `AbortEpoch` (§7) |
| **ExUnit Profile** | Minimal — zero epoch state parsing, zero remainder UTxO validation | Bounded $O(N)$ draining batches at locked `(locked_epoch_x, locked_epoch_y)` with zero inter-batch drift |

### 1.2 Capability, Module Binding & Conway Ledger Invariants

Per [CVS-CORE.md §8](./CVS-CORE.md), `terms.execution_modes` uses bit `2` (`0x4`) for Async Entry (`DepositExactGross`) and bit `3` (`0x8`) for Async Exit (`RedeemExactShares`). Any vault with `(terms.execution_modes & 0xC) != 0` MUST satisfy:
- `modules.batch_logic == Some(batch_hash)` *(Tier-1 full-fill vaults bind global **`batch_logic`** when `modules.epoch_logic == None`; Tier-2 pro-rata epoch vaults bind the separate global validator **`epoch_batch_logic`** [`14,992 B`] into `ConfigDatum.modules.batch_logic` when `modules.epoch_logic == Some(_)`)*
- `modules.claim_script == Some(claim_hash)` *(merged multi-purpose `spend` + `withdraw` script; zero circular hashes)*
- `1 <= terms.max_batch <= 32` *(subject to realistic operational Conway envelopes in §4.8)*
- `terms.max_request_ttl_ms > 0`
- `terms.fees.management_bps > 0` $\implies$ `terms.max_tx_validity_ms > 0`
- **Tier 1 invariant:** `modules.epoch_logic == None` $\iff$ `state.epoch == None` (`modules.batch_logic` binds `batch_logic`).
- **Tier 2 invariant:** `modules.epoch_logic == Some(_)` $\iff$ `state.epoch == Some(_)` (`modules.batch_logic` binds `epoch_batch_logic`), `terms.settlers == AllowlistedSettlers(_)`, and `0 < terms.epoch_drain_timeout_ms <= terms.max_request_ttl_ms`.
- **Conway Anti-Poisoning & Registration ([CVS-CORE.md §2.3](./CVS-CORE.md)):** Every global withdraw-zero script (`batch_logic`, `epoch_batch_logic`, `claim_script`, `epoch_logic`, and `request_guard` when registered for CIP-113 companion escrow) MUST be registered via `RegCert` prior to use and MUST implement `publish(_redeemer, _cert, _tx) { False }` to permanently block unauthorized deregistration and reward-poisoning delegation.

---

## 2. Async `RequestDatum` & Economic Ownership Cutover

### 2.1 Wire Structure (Tag `2` / `#6.123`)

An async request is an independent eUTxO locked at `Script(modules.request_guard)` carrying an inline `RequestDatum` ([wire.cddl §3](./vectors/wire.cddl)):

```cddl
recovery_header = #6.121([
  vault_id: hash28,
  controller: role_auth,
  refund_address: address,
  deadline_posix_ms: posix_ms
])

request_kind  = #6.121([]) / #6.122([])          ; 0: DepositExactGross, 1: RedeemExactShares
delivery_mode = #6.121([]) / #6.122([])          ; 0: FundedClaim,       1: DirectDelivery

request_body = #6.121([
  config_version: uint,                          ; Expected config_version (or 0 to allow any compatible)
  kind: request_kind,
  offered: uqty_pos,
  minimum_output: uqty_pos,
  receiver: address,
  delivery_mode: delivery_mode,
  carry_lovelace: uqty,                          ; Simplified 2-field budget (min-ADA carried to claim/delivery)
  settler_fee: uqty,                             ; Explicit ADA reward paid to settler on settlement
  allow_partial_fill: bool_data,                 ; False for lean full-fill; True enables pro-rata remainder
  epoch_id: option<uqty>                         ; Tier 2: Some(min_epoch_id) required; Tier 1: None
])

request_datum = #6.123([
  magic: magic_bytes,                            ; h'43545653' ("CTVS")
  wire_version: wire_version,                    ; 3
  recovery: recovery_header,
  economic_body: any                             ; Opaque Plutus Data; decoded ONLY on Batch/Epoch settlement
])
```

**Contention-Free Creation:** Creating a `RequestDatum` UTxO is a standard user transaction paying to `Script(modules.request_guard)` (plus a paired CIP-113 companion escrow UTxO when escrowing a CIP-113 programmable asset; §2.3). It does **not** spend or reference `StateDatum`, allowing unlimited concurrent deposit and redemption requests per block.

### 2.2 Economic Ownership Cutover

Ownership cutover between a user's wallet and the vault's balance sheet occurs atomically at `Batch` settlement — **never** at request creation:

1. **Pending `DepositExactGross` (`kind == 0`):** Offered underlying assets locked at `request_guard` (or its CIP-113 companion escrow) are **strictly excluded** from `state.idle_assets`, net equity $E$, and `max_backing` until consumed by `batch_logic`. Pending deposits earn no vault yield and bear no vault loss prior to settlement.
2. **Pending `RedeemExactShares` (`kind == 1`):** Offered vault shares locked at `request_guard` (or its CIP-113 companion escrow) remain **strictly included** in circulating `state.economic_supply` ($S$) until consumed by `batch_logic`. Pending redemptions continue to track live NAV (both gains and losses) until the settlement snapshot.

### 2.3 Simplified 2-Field Budget, Physical Value Rules & CIP-113 Companion Escrow

CVS-3 uses a simplified 2-field ADA budget `(carry_lovelace, settler_fee)`:
- **`carry_lovelace` (`uqty`):** Minimum ADA carried forward into the user's resulting `ClaimDatum` or `DirectDelivery` output (and split pro-rata with any Tier 2 remainder UTxO).
- **`settler_fee` (`uqty`):** Explicit ADA reward paid to the settler upon settlement.

Let $(P_{\text{sh}}, N_{\text{sh}})$ denote the vault's fungible share asset per `terms.share_profile` ([wire.cddl §1](./vectors/wire.cddl), [CVS-CORE.md §2.2](./CVS-CORE.md)):
- **`Cip68Default(label)` (Tag `0`):** $P_{\text{sh}} = \text{vault\_id}$, $N_{\text{sh}} = \texttt{0x0014df10} \parallel \text{label}$.
- **`Cip113Programmable { label, share_policy, protocol, issuance_logic, transfer_validator, third_party_validator }` (Tag `1`):** $P_{\text{sh}} = \text{share\_policy}$ (**separate** CIP-113 `issuance_mint` policy, **NOT** `vault_id`!), $N_{\text{sh}} = \texttt{0x0014df10} \parallel \text{label}$.

Because request creation is unvalidated by `request_guard`, **`batch_logic` MUST branch explicitly on `terms.underlying_cip113` and `terms.share_profile` and verify exact physical value discipline on every settled request**:

#### Branch A — Standard (Non-CIP-113) Escrowed Asset
Applies to `DepositExactGross` when `terms.underlying_cip113 == None`, and to `RedeemExactShares` when `terms.share_profile == Cip68Default(_)`. All value sits directly on the `RequestDatum` UTxO at `Script(modules.request_guard)`:

| `kind` | `terms.underlying` / `share_profile` | Exact Required Physical Value $V_{\text{req}}$ on `RequestDatum` UTxO |
|---|---|---|
| `DepositExactGross (0)` | `Ada (0)` (`underlying_cip113 == None`) | $V_{\text{req}}(\text{ADA}) = \text{offered} + \text{carry\_lovelace} + \text{settler\_fee}$, zero non-ADA tokens |
| `DepositExactGross (0)` | `NativeAsset(u_p, u_n) (1)` (`underlying_cip113 == None`) | $V_{\text{req}}(u_p, u_n) = \text{offered}$, $V_{\text{req}}(\text{ADA}) = \text{carry\_lovelace} + \text{settler\_fee}$, zero other tokens |
| `RedeemExactShares (1)` | `Cip68Default(label)` | $V_{\text{req}}(\text{vault\_id}, N_{\text{sh}}) = \text{offered}$, $V_{\text{req}}(\text{ADA}) = \text{carry\_lovelace} + \text{settler\_fee}$, zero other tokens |

#### Branch B — CIP-113 Programmable Escrowed Asset (Companion Escrow UTxO Pattern)
Applies to `DepositExactGross` when `terms.underlying_cip113 == Some(u_ref)` (with `pl_base = u_ref.programmable_logic_base`, escrowed asset = `terms.underlying`), and to `RedeemExactShares` when `terms.share_profile == Cip113Programmable(sp)` (with `pl_base = sp.protocol.programmable_logic_base`, escrowed asset = `(sp.share_policy, N_sh)`). Because CIP-113 programmable tokens MUST remain at `Script(pl_base)`, a pending CIP-113 request consists of **two paired UTxOs created in the same transaction**:

1. **Request Datum UTxO** at `Script(modules.request_guard)`:
   - Carries inline `RequestDatum` (Tag `2` / `#6.123`).
   - Exact physical value: $V_{\text{req}}(\text{ADA}) = \text{carry\_lovelace} + \text{settler\_fee}$, **zero non-ADA tokens**.
2. **Companion CIP-113 Escrow UTxO** at `Address(Script(pl_base), Some(Inline(Script(modules.request_guard))))`:
   - Carries inline **`RequestEscrowDatum` (Tag `6` / `#6.127`, [wire.cddl §3](./vectors/wire.cddl))**:
     ```cddl
     request_escrow_datum = #6.127([
       magic: magic_bytes,                        ; h'43545653' ("CTVS")
       wire_version: wire_version,                ; 3
       pair_output_index: uint,                   ; Output index of paired RequestDatum in same creation tx
       recovery: recovery_header                  ; Guarantees standalone CancelRequest/ExpiryRefund if RequestDatum spent alone
     ])
     ```
   - **Zero-Circularity Same-Tx Pairing:** Pairs 1-to-1 with its `RequestDatum` UTxO `req` via **`e.out_ref.tx_id == req.out_ref.tx_id && e.pair_output_index == req.out_ref.output_index`** (with `e.recovery == req.recovery` for settlement and paired recovery), avoiding impossible same-tx `OutRef` circularity while embedding `recovery_header` so `e` is always independently recoverable even if `req` is spent alone.
   - Holds exact `offered` units of the CIP-113 escrowed asset (`terms.underlying` or `(sp.share_policy, N_sh)`), zero other non-ADA tokens, plus its companion min-ADA $V_e(\text{ADA})$ (pooled into $P_{\text{ada}}$ on settlement/split per §4.6 and §7.4, and preserved back on recovery per §3.4).
   - Spending this UTxO invokes `request_guard.withdraw(RequestWithdrawRedeemer)` ([wire.cddl §5.1](./vectors/wire.cddl)), which enforces **strict global conservation** across ALL spent PLB inputs carrying `Some(Inline(Script(request_guard)))` (§3.4, §6.1).

Requests whose physical UTxO value (or companion escrow pairing) deviates from these rules are **non-settleable** by `batch_logic` and remain 100% recoverable via `CancelRequest` or `ExpiryRefund` (§3).

### 2.4 `max_request_ttl_ms` Enforcement & Terminal Closure Guarantee

To guarantee that terminal vault closure (`SetHealth(Closing)` $\to$ `FinalizeClose`, [CVS-CORE.md §6.4](./CVS-CORE.md)) can never strand active requests without maintaining an on-chain global request counter, `batch_logic` MUST enforce **both** time bounds on every settled request:

1. **Pre-Expiry Settlement Bound:**
   $$\text{tx\_upper} \le \text{recovery.deadline\_posix\_ms}$$
2. **Maximum TTL Horizon Bound:**
   $$\text{recovery.deadline\_posix\_ms} \le \text{tx\_lower} + \text{terms.max\_request\_ttl\_ms}$$

**Closure Safety Theorem:** Any request with `deadline_posix_ms > tx_lower + max_request_ttl_ms` is permanently rejected by `batch_logic` (recoverable only via `CancelRequest`). When `SetHealth(Closing(close_after, insolvent))` transitions `State` with `close_after >= initiate_tx_upper + terms.max_request_ttl_ms`, `DepositExactGross` is immediately blocked and every previously settleable request has `deadline_posix_ms <= close_after`, guaranteeing that **100% of unsettled requests are expired and permissionlessly refundable before `FinalizeClose`**.

---

## 3. Guaranteed Opaque-Body Recovery & Anti-Hijack Guards at `request_guard`

`request_guard` is a globally shared, unparameterized multi-purpose Plutus V3 script (`spend` + `withdraw` + `publish { False }`). Its `spend` handler accepts three `guard_redeemer` variants ([wire.cddl §5.1](./vectors/wire.cddl)):
- `0` (`#6.121([logic_script])`): `DelegateToLogic` — delegates to vault's authorized `batch_logic` with 1-to-1 anti-hijack binding (§3.5, §6.1).
- `1` (`#6.122([refund_output])`): `CancelRequest` — controller-authorized fast-path recovery.
- `2` (`#6.123([refund_output])`): `ExpiryRefund` — permissionless post-deadline fast-path recovery.

### 3.1 The Opaque-Body Invariant (Normative)

On `CancelRequest (1)` and `ExpiryRefund (2)`, `request_guard.spend` MUST decode **ONLY** the outer `RequestDatum` envelope `#6.123([magic, wire_version, recovery, _economic_body])` and verify `magic == 0x43545653` and `wire_version == 3`.

**`request_guard` MUST NEVER decode, type-check, inspect, or bound-check `economic_body` during recovery.**

Consequently:
- A request with corrupted CBOR in `economic_body`, a mismatched `config_version`, an unsupported `kind`, stray foreign tokens, or un-settleable dust is **always unconditionally recoverable**.
- Recovery NEVER reads `ConfigDatum` or `StateDatum`, so vault pauses, impairment, insolvency, governance upgrades, or terminal closure can **never** block user recovery.

### 3.2 `CancelRequest(refund_output)` (Tag `1`)

1. **Authorization:** `recovery.controller` MUST be satisfied under `RoleAuth` ([CVS-CORE.md §3](./CVS-CORE.md): `Key`, `WithdrawScript`, or `CapabilityNft`).
2. **No Validity Interval Required:** `CancelRequest` MUST NOT require finite bounds on `tx.validity_range` (an unbounded validity interval is valid).
3. **Datum-Tagged Output, Value Preservation & CIP-113 Escrow Conservation:** See §3.4.

### 3.3 `ExpiryRefund(refund_output)` (Tag `2`)

1. **Permissionless Execution:** No signature or role authorization is required; the user, a wallet, or any keeper may execute `ExpiryRefund`.
2. **Half-Open Post-Deadline Guard:** `tx.validity_range` MUST carry a finite lower bound `tx_lower` (inclusive POSIX ms) satisfying:
   $$\text{tx\_lower} \ge \text{recovery.deadline\_posix\_ms}$$
   **Strict Half-Open Disjointness:** Because `batch_logic` requires a finite upper bound `tx_upper <= recovery.deadline_posix_ms` and every valid Cardano transaction satisfies `tx_lower < tx_upper`, the settleable domain $[-\infty, d)$ and the expiry-refundable domain $[d, +\infty)$ partition time with **zero overlap and zero gap**.
3. **Datum-Tagged Output, Value Preservation & CIP-113 Escrow Conservation:** See §3.4.

### 3.4 Mandatory Inline Datum Tagging, Full-Value Preservation & `request_guard.withdraw` Global CIP-113 Conservation

For every `CancelRequest(refund_output)` or `ExpiryRefund(refund_output)` spend of `RequestDatum` input `in_k` (with `OutRef` `own_out_ref`) at `request_guard`:

1. **No Cross-Mode Mixing:** No other input at `Script(own_hash)` in the same transaction may spend with `DelegateToLogic (0)` (prevents aliasing a recovery output with a `batch_logic` delivery or remainder output).
2. **Disjoint Refund Outputs:** Across all `request_guard` recovery inputs in `tx.inputs`, the `refund_output` indices MUST be pairwise distinct.
3. **Mandatory Cross-Script Double-Satisfaction Tag (`InlineDatum(own_out_ref)`):**
   `tx.outputs[refund_output]` MUST carry **`InlineDatum(own_out_ref)`** (where `own_out_ref` is the exact `OutRef` of spent input `in_k`). Because every spent `OutRef` on Cardano is globally unique, no unrelated foreign script spend or second recovery input can ever double-satisfy `tx.outputs[refund_output]`.
4. **Exact Recipient Address:** `tx.outputs[refund_output].address == recovery.refund_address` (supporting Base, Enterprise, and Script addresses, including CIP-113 PLB addresses `Address(Script(pl_base), Some(Inline(user_cred)))`).
5. **Componentwise Full-Value Preservation:**
   - **Standard (non-CIP-113):** Across **every** `(policy_id, asset_name)` present in `in_k.value` (ADA plus all native assets, including any surplus lovelace or accidentally attached dust):
     $$\forall (p, n), \qquad V_{\text{out}}[\text{refund\_output}](p, n) \ge V_{\text{in},k}(p, n)$$
   - **CIP-113 Companion Escrow (`request_guard.withdraw(RequestWithdrawRedeemer)` Strict Global Conservation):**
     Whenever ANY CIP-113 companion escrow UTxO at `Address(Script(pl_base), Some(Inline(Script(own_hash))))` is spent, `programmable_logic_base` requires `Withdraw(Script(own_hash))` in `tx.withdrawals` carrying `RequestWithdrawRedeemer` ([wire.cddl §5.1](./vectors/wire.cddl)):
     ```cddl
     request_withdraw_redeemer =
         #6.121([])                               ; 0: RecoveryConservation (paired OR standalone Cancel/ExpiryRefund!)
       / #6.122([batch_logic: hash28])            ; 1: SettlementConservation (1-to-1 bound to batch_logic!)
     ```
     Let $\mathcal{E}_{\text{req}}$ be the set of **ALL** inputs in `tx.inputs` carrying stake credential `Some(Inline(Script(own_hash)))`. Every $e \in \mathcal{E}_{\text{req}}$ MUST carry inline `RequestEscrowDatum` (Tag `6` / `#6.127`, `magic == MAGIC`, `wire_version == 3`), and **`request_guard.withdraw` MUST enforce strict global conservation across 100% of $\mathcal{E}_{\text{req}}$**:
     - **`RecoveryConservation (0)`** (zero `Script(own_hash)` spend inputs may use `DelegateToLogic`; all `Script(own_hash)` spend inputs, if any, MUST use `CancelRequest` or `ExpiryRefund`):
       Each $e \in \mathcal{E}_{\text{req}}$ MUST satisfy **EITHER**:
       1. **Paired Recovery:** `e` pairs **1-to-1** with a validated `RequestDatum` spend `in_k` at `Script(own_hash)` via `e.out_ref.tx_id == in_k.out_ref.tx_id && e.pair_output_index == in_k.out_ref.output_index` (with `e.recovery == in_k.recovery`), AND `tx.outputs[refund_output_k]` (at `in_k.recovery.refund_address` with `InlineDatum(in_k.out_ref)`) preserves the **combined** componentwise value:
          $$\forall (p, n), \qquad V_{\text{out}}[\text{refund\_output}_k](p, n) \ge V_{\text{in},k}(p, n) + V_{e}(p, n)$$
       2. **Standalone Recovery** *(eliminates permissionless `ExpiryRefund` orphaning if `in_k` was spent alone!)*: `e` is NOT paired with any spent `RequestDatum` input in `tx.inputs`, satisfies EITHER `e.recovery.controller` (`RoleAuth`, standalone `CancelRequest`, no finite validity interval required) OR finite `tx_lower >= e.recovery.deadline_posix_ms` (permissionless standalone `ExpiryRefund`), AND pays to a **disjoint** output at `e.recovery.refund_address` carrying **`InlineDatum(e.out_ref)`** that preserves componentwise value:
          $$\forall (p, n), \qquad V_{\text{out}}(p, n) \ge V_{e}(p, n)$$
       Any input in $\mathcal{E}_{\text{req}}$ failing both branches MUST cause `request_guard.withdraw` to **FAIL** (**zero unvalidated CIP-113 escrow drain possible!**).
     - **`SettlementConservation(batch_logic) (1)`** (all `Script(own_hash)` spend inputs MUST use `DelegateToLogic(batch_logic)`):
       - Verify `Withdraw(Script(batch_logic)) == 0` and every `Script(own_hash)` spend input delegates to the **same** authorized `batch_logic` hash (verified against `ConfigDatum` and `tx.redeemers[Withdraw(Script(batch_logic))][2] == vault_id`).
       - Every $e \in \mathcal{E}_{\text{req}}$ MUST pair **1-to-1** via `e.out_ref.tx_id == req.out_ref.tx_id && e.pair_output_index == req.out_ref.output_index` (with `e.recovery == req.recovery`) to a validated entry in `BatchLogicRedeemer.entries` whose escrowed asset is a CIP-113 token matching `e.address.payment == Script(pl_base)`. Any unmatched or foreign-vault input in $\mathcal{E}_{\text{req}}$ MUST cause `request_guard.withdraw` to **FAIL**!

### 3.5 `request_guard` Anti-Hijack Binding on `DelegateToLogic(h)` (Tag `0`)

On `GuardRedeemer::DelegateToLogic(h)` (Tag `0`), `request_guard.spend` MUST perform **1-to-1 guard-to-logic anti-hijack verification** using **partial `unConstrData` projection** over `ConfigDatum` (skipping full `terms` and `governance` decoding so 32 request inputs stay well below Conway's 14M memory budget):

1. Decode outer `RequestDatum` envelope `[magic, wire_version, recovery, _]` and verify `magic == 0x43545653`, `wire_version == 3`.
2. Locate the referenced `ConfigDatum` UTxO strictly in `tx.reference_inputs` carrying `1 (recovery.vault_id, "CONFIG")` (Role-Before-Datum check), and reject Conway PV10 reference-input overlap by asserting that no input in `tx.inputs` carries `1 (recovery.vault_id, "CONFIG")`.
3. Project only the required fields of `ConfigDatum` via `unConstrData`:
   - `config.vault_id == recovery.vault_id`
   - `config_ref.address.payment == Script(config.modules.config_guard)`
   - **`config.modules.request_guard == own_hash`** *(prevents a spoofed `ConfigDatum` from authorizing spends at this `request_guard`!)*
   - **`config.modules.batch_logic == Some(h)`**
4. Verify `Script(h)` is present in `tx.withdrawals` (`== 0`), look up `tx.redeemers[Withdraw(Script(h))]`, and project field index `[2]` (`vault_id` in the uniform `[magic, wire_version, vault_id, state_input_ref, ...]` prefix):
   - **`tx.redeemers[Withdraw(Script(h))][2] == recovery.vault_id`** *(prevents cross-vault hijacking where an attacker invokes global `batch_logic` for Vault A while spending Vault B's `RequestDatum` UTxOs!)*

---

## 4. Hardened `Batch` Settlement (`batch_logic` & `epoch_batch_logic`, Withdraw-Zero)

Tier-1 full-fill async vaults (`state.epoch == None`) bind global **`batch_logic`**, while Tier-2 pro-rata epoch vaults (`state.epoch == Some(_)`) bind the separate global validator **`epoch_batch_logic` (`14,992 B`)** into `ConfigDatum.modules.batch_logic`. Both are shared, unparameterized Plutus V3 withdraw-zero scripts (`withdraw` + `publish { False }`) sharing the identical `BatchLogicRedeemer` wire format and executing **once per transaction** via `Withdraw(Script(modules.batch_logic)) = 0` ([wire.cddl §5.5](./vectors/wire.cddl)):

```cddl
settle_entry = #6.121([
  request_ref: out_ref,
  output_index: uint,                             ; ClaimDatum output (FundedClaim) or datum-tagged receiver (DirectDelivery)
  remainder_output: option<uint>,                 ; Some(ix) ONLY for opt-in Pro-Rata Epoch partial fills
  topup_lovelace: uqty
])

batch_logic_redeemer = #6.121([
  magic: magic_bytes,                             ; h'43545653'
  wire_version: wire_version,                     ; 3
  vault_id: hash28,                               ; Field [2]: bound by state_guard & request_guard!
  state_input_ref: out_ref,                       ; Field [3]: bound 1-to-1 by state_guard!
  state_output: uint,
  entries: [* settle_entry],                      ; 1..max_batch canonically sorted by request_ref
  settler_reward_output: option<uint>             ; Supports Base OR Enterprise address! Zero fee_output on user batches
])
```

### 4.1 Transaction Anatomy & Input/Output Binding

1. **Reference Inputs:**
   - `ConfigDatum` UTxO at `Script(config.modules.config_guard)` holding `1 (vault_id, "CONFIG")` (Role-Before-Datum check). Require `config.modules.batch_logic == Some(own_script_hash)`.
   - Optional Valuation v1 provider reference inputs (when `accounting_profile == ManagedVault(...)` in Tier 1).
   - Optional CIP-113 `protocol_params` / `RegistryNode` / substandard reference inputs (when `underlying_cip113 == Some(_)` or `share_profile == Cip113Programmable(_)`).
2. **Spent Inputs:**
   - Singleton `StateDatum` UTxO at `state_input_ref` holding `1 (vault_id, "STATE")` at `Address(Script(modules.state_guard), terms.stake_ref)`, spent with `DelegateToLogic(own_script_hash)`.
   - $N$ `RequestDatum` UTxOs ($1 \le N \le \text{terms.max\_batch} \le 32$) at `Script(modules.request_guard)`, each spent with `DelegateToLogic(own_script_hash)`.
   - **Strict Canonical `OutRef` Ordering & Exact Coverage:** `entries` MUST be strictly ascending by `request_ref` (`entries[k].request_ref < entries[k+1].request_ref`), and `{e.request_ref | e ∈ entries}` MUST equal the exact set of all `Script(modules.request_guard)` inputs in `tx.inputs` (verified in a single $O(|I| + N)$ linear scan against Cardano's canonically sorted `tx.inputs`).
   - When CIP-113 escrowed assets are settled: the exact 1-to-1 paired companion PLB escrow UTxOs at `Address(Script(pl_base), Some(Inline(Script(modules.request_guard))))` (co-validated by `request_guard.withdraw`, §3.4), and when `terms.underlying_cip113 == Some(u_ref)` with non-zero vault underlying delta, the vault's companion custody UTxO(s) at `Address(Script(u_ref.programmable_logic_base), Some(Inline(Script(vault_id))))` (co-validated by `vault_mint.withdraw`, [CVS-CORE.md §4.2](./CVS-CORE.md)).
3. **Withdrawals:**
   - `Withdraw(Script(own_script_hash)) = 0`.
   - When `accounting_profile == ManagedVault(...)` and Tier 1 (`state.epoch == None`): `Withdraw(Script(valuation_validator)) = 0` carrying a valid `ValuationEnvelope`. *(In Tier 2 `Ready` phase, Valuation v1 is NOT required; §7.3.)*
   - When CIP-113 shares are minted/burned ($\Delta S \neq 0$): `Withdraw(Script(sp.issuance_logic)) = 0` (NOT `transfer_validator` for mint/burn!).
   - When CIP-113 tokens are spent from PLB: `programmable_logic_global`, the token's `transfer_validator`, and the corresponding stake-credential withdraw script (`request_guard` and/or `vault_id`).
   - Optional `RoleAuth::WithdrawScript` withdrawal for settler authorization.
4. **Disjoint Output Allocation:**
   Let $\mathcal{O}$ be the multiset of all referenced output indices:
   $$\mathcal{O} = \{\text{state\_output}\} \;\cup\; \{e.\text{output\_index}\}_{e \in \text{entries}} \;\cup\; \{r \mid e.\text{remainder\_output} = \text{Some}(r)\} \;\cup\; \text{settler\_reward\_output}$$
   Every index in $\mathcal{O}$ MUST be **pairwise distinct** and in bounds of `tx.outputs` (and disjoint from any CIP-113 companion custody or companion claim/remainder escrow outputs).

### 4.2 Pre-Validation Gates

Before pricing any request, `batch_logic` MUST verify:
1. **Header:** `redeemer.magic == MAGIC`, `redeemer.wire_version == 3`, `state.vault_id == config.vault_id == redeemer.vault_id`, `state.config_version == config.config_version`.
2. **Finite Validity Window & Management-Fee Width Cap:**
   - `tx.validity_range` MUST normalize to a finite half-open interval `[tx_lower, tx_upper)` with `tx_lower < tx_upper`.
   - **Validity-Width Evasion Guard ([CVS-CORE.md §5](./CVS-CORE.md)):** Whenever `terms.fees.management_bps > 0` and fee crystallization runs (Tier 1), MUST enforce:
     $$\text{tx\_upper} - \text{tx\_lower} \le \text{terms.max\_tx\_validity\_ms}$$
3. **Settler Authorization (`terms.settlers`):**
   - `OpenAnySettler (0)`: Permissionless (Tier 1 only).
   - `AllowlistedSettlers(allowed) (1)`: At least one `RoleAuth` in `allowed` is satisfied by the transaction.
4. **Effective Pause Flags & Mandatory Auto-Clear ([CVS-CORE.md §7.3](./CVS-CORE.md)):**
   - Inspect `state.pause: Option<PauseState { flags: 1..15, expires_at }>`:
     - If `state.pause == None`: `eff_flags = 0`, `state'.pause = None`.
     - If `state.pause == Some(p)` and `tx_lower >= p.expires_at`: treat `eff_flags = 0`, **AND** auto-clear on the continuing `StateDatum`: **`state'.pause = None`**.
     - Otherwise (`state.pause == Some(p)` with `tx_lower < p.expires_at`): `eff_flags = p.flags`, `state'.pause = Some(p)`.
   - Require `(eff_flags & 0x8) == 0` (`AsyncRequestPaused` blocks batch settlement).
   - If any entry is `DepositExactGross`, require `(eff_flags & 0x1) == 0` (`EntryPaused`) and `(terms.execution_modes & 0x4) != 0`.
   - If any entry is `RedeemExactShares`, require `(eff_flags & 0x2) == 0` (`ExitPaused`) and `(terms.execution_modes & 0x8) != 0`.
5. **Health State Rules (consistent with [CVS-CORE.md §6.2 & §6.4](./CVS-CORE.md)):**
   - **`Healthy (0)`:** Both `DepositExactGross` and `RedeemExactShares` permitted (`effective_exit_bps = terms.fees.exit_bps`).
   - **`Impaired (1)`:** `DepositExactGross` **BLOCKED**; `RedeemExactShares` permitted while $E_{\text{pre}} > 0$ (`effective_exit_bps = terms.fees.exit_bps`).
   - **`Insolvent (2)`:** `Batch` **BLOCKED** (shareholders use oracle-free `admin_logic::InsolventWipeoutRedeem`; pending requests recover via §3).
   - **`Closing(close_after, True) (3)`:** `Batch` **BLOCKED** (preserves oracle-free `admin_logic::InsolventWipeoutRedeem`; pending requests recover via §3).
   - **`Closing(close_after, False) (3)`:** `DepositExactGross` **BLOCKED**; exit-only `RedeemExactShares` batches permitted while $E_{\text{pre}} > 0$ with:
     - **Waived Exit Fee:** **`effective_exit_bps = 0`** unconditionally (prevents `exit_bps > 0` from deadlocking final share redemption!), AND
     - **No `tx_upper <= close_after` Cutoff:** Exit-only batches remain permitted **both before AND after `close_after`** so pure-async vaults (`execution_modes == 12`, `sync_logic == None`) can never deadlock on late exits prior to `FinalizeClose`! *(If residual virtual-offset dust makes `quote_redeem(S).a_net == 0` once `tx_lower >= close_after`, `admin_logic::InsolventWipeoutRedeem` burns final shares down to `S == 0`.)*
6. **Per-Request Structural & Tier Checks:** For each entry $k$, decode `request_datum` (verifying `magic == MAGIC`, `wire_version == 3`, `recovery.vault_id == vault_id`, `tx_upper <= recovery.deadline_posix_ms`, and `recovery.deadline_posix_ms <= tx_lower + terms.max_request_ttl_ms`) and decode `economic_body` as `request_body`:
   - `body.config_version == 0 || body.config_version == state.config_version`.
   - `body.offered >= 1`, `body.minimum_output >= 1`.
   - Exact physical value (or CIP-113 companion escrow pairing) satisfies §2.3.
   - **When Tier 1 (`state.epoch == None`):** Require `body.allow_partial_fill == False`, `body.epoch_id == None`, and `entry.remainder_output == None`.
   - **When Tier 2 (`state.epoch == Some(ep)`):** Require `ep.phase == Ready (3)` and apply the epoch draining rules in §7.3–§7.4.

### 4.3 Step 1 — Valuation, Circuit Breaker & Verbatim Fee Accrual

*(For Tier 2 `Ready` draining batches, management/performance fee accrual and Valuation v1 are **SKIPPED** here because they already executed once inside `LockEpochReady`; see §7.2–§7.3. The steps below apply to Tier 1 `batch_logic`.)*

1. **Compute Pre-Fee Net Equity $E_0$ (Zero Double-Subtraction of `ms.liabilities`!):**
   - **`DirectCustody (0)`:** `state.managed == None`, $E_0 = \text{state.idle\_assets}$.
   - **`ManagedVault (1)` (`state.managed == Some(ms)`):** Verify Valuation v1 `PortfolioNAV` claim (`claim.vault_id == vault_id`, `claim.denom_asset == terms.underlying`, `claim.net_equity == claim.gross_assets - claim.total_liabilities`, strict half-open validity containment, TTL $\le \text{max\_valuation\_age\_ms}$) per [CVS-MANAGED.md](./CVS-MANAGED.md) and [CVS-CORE.md §4.2](./CVS-CORE.md):
     - **Mode 1 (`OnChainSnapshot(state_input_ref)`):**
       $$E_0 = \text{claim.net\_equity}$$
     - **Mode 2 (`StrategyNonceExternal(ms.strategy_nonce)`):**
       $$E_0 = \text{state.idle\_assets} + \text{claim.net\_equity}$$
       *(External liabilities are ALREADY deducted inside `claim.net_equity = claim.gross_assets - claim.total_liabilities` — **NEVER** double-subtract `ms.liabilities`!)*
     - **Mode 3 (`EpochAttested`):** Rejected in Tier 1 `batch_logic` (reserved for Tier 2 `LockEpochReady`, §7.2).

2. **True Per-Share Virtual NAV Circuit Breaker (`max_nav_deviation_bps`, `ManagedVault`):**
   Let `owed_fees_0 = fs.owed_fees` when `state.fees == Some(fs)` else `0` (when `state.fees == None`), pre-fee holder equity be $E_{\text{hold},0} = E_0 - \text{owed\_fees}_0$, and $S_0 = \text{state.economic\_supply}$.
   If `accounting_profile.max_nav_deviation_bps > 0` and $S_0 > 0$: if $E_{\text{hold},0} \le 0$, `batch_logic` MUST fail closed and **reject** (until `CheckpointNAV` re-anchors or transitions to `Insolvent`); otherwise ($E_{\text{hold},0} > 0$), `batch_logic` MUST verify that live per-share virtual NAV $(E_{\text{hold},0} + V_a) / (S_0 + V_s)$ stays within `max_nav_deviation_bps` of the anchored per-share virtual NAV ratio `(ms.nav_anchor_num, ms.nav_anchor_den)` inside `state.managed == Some(ms)` *(immune to redemption amplification and deposit padding!)*:
   $$|(E_{\text{hold},0} + V_a) \cdot \text{ms.nav\_anchor\_den} - (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num}| \cdot 10{,}000 \le (S_0 + V_s) \cdot \text{ms.nav\_anchor\_num} \cdot \text{max\_nav\_deviation\_bps}$$
   If violated, `batch_logic` MUST **reject** (requiring `managed_logic::CheckpointNAV` / governance review).
   - **Anti-Salami-Walk Anchor Invariance:** `batch_logic` **MUST NOT mutate `state.managed`** (`state'.managed == state.managed` verbatim — preserving `ms.strategy_nonce`, `ms.deployed_value`, `ms.liabilities`, `ms.nav_anchor_num`, `ms.nav_anchor_den`, and `ms.position_slots` unchanged!). Keeping the per-share NAV anchor and book anchor immutable across user batches prevents a compromised oracle from walking NAV by `max_nav_deviation_bps` per transaction across multiple batches in a single block!

3. **Accrue Management & Performance Fees Into Unified `owed_fees` (Verbatim [CVS-CORE.md §5.1](./CVS-CORE.md), Zero `fee_output`, Zero Mint!):**
   Executed strictly **before** evaluating any request in `entries` with $t_{\text{now}} = \text{tx\_lower}$:
   - **Zero-Fee `Option` Fast-Path (`state.fees == None`):** Immediate $O(1)$ skip — `state'.fees = None`, $\text{owed\_fees}_{\text{pre}} = 0$, $E_{\text{pre}} = E_0$, $S_{\text{pre}} = S_0$.
   - **Active Fee State (`state.fees == Some(fs)`):**
     - **Fast-Path Skip:** If `management_bps == 0 && performance_bps == 0`: skip time/HWM accrual ($\text{owed\_fees}_{\text{pre}} = \text{fs.owed\_fees}$, $E_{\text{pre}} = E_0 - \text{fs.owed\_fees}$, $S_{\text{pre}} = S_0$, `fs'.fee_mgmt_rem = fs.fee_mgmt_rem`, `fs'.last_fee_timestamp = fs.last_fee_timestamp`, `(fs'.hwm_num, fs'.hwm_den) = (fs.hwm_num, fs.hwm_den)`).
     - **Holder Equity:** $E_{\text{hold},0} = E_0 - \text{fs.owed\_fees}$.
     - **Guard Skip:** Require finite `tx_lower >= fs.last_fee_timestamp`. If $S_0 == 0$ or $E_{\text{hold},0} \le 0$ or `state.health != Healthy`, skip accrual ($\text{owed\_fees}_{\text{pre}} = \text{fs.owed\_fees}$, $E_{\text{pre}} = E_{\text{hold},0}$, $S_{\text{pre}} = S_0$, `fs'.fee_mgmt_rem = fs.fee_mgmt_rem`, `fs'.last_fee_timestamp = tx_lower`, HWM unchanged).
     - **Management Fee Accrual (`management_bps > 0`, $\Delta t = \text{tx\_lower} - \text{fs.last\_fee\_timestamp} \ge 0$):**
       $$\text{num} = \text{fs.fee\_mgmt\_rem} + E_{\text{hold},0} \cdot \text{management\_bps} \cdot \Delta t$$
       $$F_{\text{mgmt,raw}} = \left\lfloor \frac{\text{num}}{\text{MGMT\_FEE\_DENOM}} \right\rfloor, \qquad \text{fs}'.\text{fee\_mgmt\_rem} = \text{num} \bmod \text{MGMT\_FEE\_DENOM}$$
       If $F_{\text{mgmt,raw}} \ge E_{\text{hold},0}$ (long-idle hyperbolic anti-brick cap):
       $$F_{\text{mgmt}} = \left\lfloor \frac{E_{\text{hold},0} \cdot \text{management\_bps} \cdot \Delta t}{\text{MGMT\_FEE\_DENOM} + \text{management\_bps} \cdot \Delta t} \right\rfloor < E_{\text{hold},0}, \qquad \text{fs}'.\text{fee\_mgmt\_rem} = 0$$
       Else $F_{\text{mgmt}} = F_{\text{mgmt,raw}}$. Let $E_1 = E_{\text{hold},0} - F_{\text{mgmt}} > 0$. *(If `management_bps == 0`: $F_{\text{mgmt}} = 0$, `fs'.fee_mgmt_rem = fs.fee_mgmt_rem`, $E_1 = E_{\text{hold},0}$.)*
     - **Virtual-Offset HWM Performance Fee:**
       Let $(H_{\text{num}}, H_{\text{den}}) = (\text{fs.hwm\_num}, \text{fs.hwm\_den})$. Only if `performance_bps > 0` AND $(E_1 + V_a) \cdot H_{\text{den}} > (S_0 + V_s) \cdot H_{\text{num}}$:
       $$X_{\text{hwm}} = \left\lceil \frac{(S_0 + V_s) \cdot H_{\text{num}}}{H_{\text{den}}} \right\rceil, \qquad \Pi = \min\!\Bigl(E_1,\; \max\bigl(0,\, (E_1 + V_a) - X_{\text{hwm}}\bigr)\Bigr), \qquad F_{\text{perf}} = \left\lfloor \frac{\Pi \cdot \text{performance\_bps}}{10{,}000} \right\rfloor$$
       *(Capping $\Pi \le E_1$ guarantees $F_{\text{perf}} \le \lfloor 5000 E_1 / 10000 \rfloor < E_1$, so $E_{\text{pre}} = E_1 - F_{\text{perf}} \ge 1$ unconditionally! Else $F_{\text{perf}} = 0$.)*
     - **Unified Accrual Into `owed_fees` (Zero `fee_output`, Zero Fee Share Minting!):**
       Let $F_{\text{total}} = F_{\text{mgmt}} + F_{\text{perf}}$ (strictly $< E_{\text{hold},0}$):
       $$\text{owed\_fees}_{\text{pre}} = \text{fs.owed\_fees} + F_{\text{total}}, \qquad E_{\text{pre}} = E_{\text{hold},0} - F_{\text{total}} > 0, \qquad S_{\text{pre}} = S_0$$
       *(No `fee_output` UTxO is emitted and zero fee shares are minted during user batches; `state.idle_assets` is untouched by management/performance fee accrual.)*
     - **Exact Post-Fee Virtual HWM Update:** If performance fee triggered (new high), set:
       $$(\text{fs}'.\text{hwm\_num},\; \text{fs}'.\text{hwm\_den}) = (E_{\text{pre}} + V_a,\; S_{\text{pre}} + V_s)$$
     - **Advance `fs'.last_fee_timestamp = tx_lower`.**

4. **Pre-Batch Solvency Precondition:** Require $E_{\text{pre}} > 0 \lor (E_{\text{pre}} = 0 \land S_{\text{pre}} = 0)$.

### 4.4 Step 2 — Single-Snapshot Pricing Invariant

Define the fixed crystallized conversion anchor shared by **every** request in the batch:
- **Tier 1 (`state.epoch == None`):** $X = E_{\text{pre}} + V_a$, $Y = S_{\text{pre}} + V_s$.
- **Tier 2 (`state.epoch == Some(ep)`, `ep.phase == Ready`):** $X = \text{ep.locked\_epoch\_x}$, $Y = \text{ep.locked\_epoch\_y}$ (§7.3).

where $V_a = \text{terms.virtual\_assets} \ge 1$ and $V_s = \text{terms.virtual\_shares} \ge 1$. Let $b_{\text{in}} = \text{terms.fees.entry\_bps}$ and $b_{\text{out}} = 0$ if `state.health == Closing(_, False)` else `terms.fees.exit_bps`.

Partition `entries` into deposits $D = \{i \mid \text{kind}_i = \text{DepositExactGross}\}$ and redemptions $W = \{j \mid \text{kind}_j = \text{RedeemExactShares}\}$:

- **For every deposit $i \in D$** with gross underlying $g_i = \text{offered}_i > 0$:
  $$f_{\text{in},i} = \text{feeTotal}(g_i, b_{\text{in}}) = \left\lceil \frac{g_i \cdot b_{\text{in}}}{10{,}000 + b_{\text{in}}} \right\rceil, \qquad a_{\text{net},i} = g_i - f_{\text{in},i}, \qquad s_{\text{out},i} = \left\lfloor \frac{a_{\text{net},i} \cdot Y}{X} \right\rfloor$$
  Require $a_{\text{net},i} > 0$ and $s_{\text{out},i} \ge \text{minimum\_output}_i \ge 1$.

- **For every redemption $j \in W$** with filled shares $s_j > 0$ ($s_j = \text{offered}_j$ in Tier 1; $s_j = \text{filled}_j$ in Tier 2 per §7.4):
  $$g_{\text{out},j} = \left\lfloor \frac{s_j \cdot X}{Y} \right\rfloor, \qquad f_{\text{out},j} = \text{feeTotal}(g_{\text{out},j}, b_{\text{out}}) = \left\lceil \frac{g_{\text{out},j} \cdot b_{\text{out}}}{10{,}000 + b_{\text{out}}} \right\rceil, \qquad a_{\text{net},j} = g_{\text{out},j} - f_{\text{out},j}$$
  Require $g_{\text{out},j} > 0$ and $a_{\text{net},j} \ge \text{min\_out\_req}_j \ge 1$ (where $\text{min\_out\_req}_j = \text{minimum\_output}_j$ in Tier 1, or scaled per §7.4 in Tier 2).

**Order-Independence & Non-Dilution Guarantee:** Because every $i \in D$ and $j \in W$ prices against the identical $(X, Y)$, batch settlement is **strictly order-independent** and immune to intra-batch sandwiching or ordering MEV. Because share issuance and asset redemption both round down while fees round up, post-batch NAV per share is strictly non-decreasing: $(E_{\text{post}} + V_a) / (S_{\text{post}} + V_s) \ge X / Y$.

### 4.5 Step 3 — Aggregate Accounting, Solvency, `UQty` Bounds, `max_backing` & Receipt Conservation

Let $U = 2^{128} - 1 = 340282366920938463463374607431768211455$. Define the batch aggregates:
$$G_{\text{in}} = \sum_{i \in D} g_i, \quad A_{\text{net,in}} = \sum_{i \in D} a_{\text{net},i}, \quad F_{\text{in}} = \sum_{i \in D} f_{\text{in},i}, \quad S_{\text{out}} = \sum_{i \in D} s_{\text{out},i}$$
$$S_{\text{in}} = \sum_{j \in W} s_j, \quad G_{\text{out}} = \sum_{j \in W} g_{\text{out},j}, \quad A_{\text{net,out}} = \sum_{j \in W} a_{\text{net},j}, \quad F_{\text{out}} = \sum_{j \in W} f_{\text{out},j}$$

1. **Redemption Supply Invariant:**
   $$S_{\text{in}} \le S_{\text{pre}}$$

2. **Unified Post-Batch Custody & Entry/Exit Fee Accrual (Zero `fee_output`, Zero Fee Share Minting):**
   All gross deposits land in `idle_assets`, only net payouts leave `idle_assets`, and all entry/exit fees add directly into `owed_fees`:
   $$\text{idle\_assets}_{\text{post}} = \text{state.idle\_assets} + G_{\text{in}} - A_{\text{net,out}}$$
   $$\text{owed\_fees}_{\text{post}} = \text{owed\_fees}_{\text{pre}} + F_{\text{in}} + F_{\text{out}}$$
   $$E_{\text{post}} = E_{\text{pre}} + A_{\text{net,in}} - G_{\text{out}}$$
   **Liquidity Invariant:** Require $\text{idle\_assets}_{\text{post}} \ge 0$, i.e. $A_{\text{net,out}} \le \text{state.idle\_assets} + G_{\text{in}}$. Incoming deposits in the same batch atomically net against outgoing redemptions, and the transaction MUST NEVER spend below `storage_lovelace`. *(On `DirectCustody`, $E_{\text{post}} = \text{idle\_assets}_{\text{post}} - \text{owed\_fees}_{\text{post}}$, so $E_{\text{post}} \ge 0$ automatically guarantees user exits never drain below `owed_fees_post`; on `ManagedVault`, spendable exit liquidity is `idle_assets` because any `owed_fees` exceeding `idle_assets` can always be claimed in bulk via `CheckpointNAV(Some(ClaimFeeShares(...)))` per [CVS-CORE.md §4.2 & §5.2](./CVS-CORE.md). When `state.fees == None`, $F_{\text{in}} = F_{\text{out}} = F_{\text{total}} = 0$ and `state'.fees = None` is preserved.)*

3. **Post-Batch Solvency, `UQty` Upper Bounds & Deposit Cap (`terms.max_backing`):**
   Let $\Delta S = S_{\text{out}} - S_{\text{in}}$ and $S_{\text{post}} = S_0 + \Delta S$ (**zero fee share minting!**):
   - **Hardened Post-Batch Solvency Invariant (Anti-Negative-Equity Drain):**
     $$E_{\text{post}} > 0 \;\lor\; (E_{\text{post}} == 0 \land S_{\text{post}} == 0)$$
     *(Prevents redemptions after heavy loss—where $V_a/V_s > E_{\text{pre}}/S_{\text{pre}}$—from draining equity to $\le 0$ while leaving positive circulating shares!)*
   - **Mandatory `UQty` Upper Bounds ($U = 2^{128} - 1$):**
     $$0 \le \text{idle\_assets}_{\text{post}} \le U, \quad 0 \le \text{owed\_fees}_{\text{post}} \le U, \quad 0 \le S_{\text{post}} \le U, \quad 0 \le E_{\text{post}} \le U, \quad \text{state.sequence} + 1 \le U$$
   - **Deposit Cap (`terms.max_backing`) — Never Blocks Exit-Only Batches:**
     - If `terms.max_backing == Some(cap)` **AND** $D \neq \emptyset$: require $E_{\text{post}} \le \text{cap}$.
     - If $D = \emptyset$ (exit-only batch): **`max_backing` is bypassed** so yield appreciation or governance cap reductions can never block shareholder exits.
   - **Full-Exit Accumulator Reset ([CVS-CORE.md §5.1 step 9](./CVS-CORE.md)):**
     On any batch reaching `S_post == 0`: when `state.fees == Some(fs)`, MUST reset **`fs'.fee_mgmt_rem = 0`** so stale fractional accumulators never carry into a fresh re-bootstrap, while **preserving `fs'.owed_fees = owed_fees_post`** for protocol `CollectFees(ClaimUnderlying)` sweep!
   - **Re-Entry Bootstrap HWM Ratchet ([CVS-CORE.md §5.1 step 9](./CVS-CORE.md)):**
     When `state.fees == Some(fs)`, if $S_0 == 0$ and $S_{\text{post}} > 0$ — **AND in Tier-2 `Ready` phase, ONLY when `ep.locked_epoch_y == V_s`** *(preventing 2x HWM corruption when redemptions drain to $S = 0$ before deposits in the same `Ready` epoch!)* — ratchet HWM to the exact post-batch virtual share price $(E_{\text{post}} + V_a, S_{\text{post}} + V_s)$ if higher (with $E_{\text{post}} + V_a \le U$ and $S_{\text{post}} + V_s \le U$):
     $$\text{if } (E_{\text{post}} + V_a) \cdot \text{fs}'.\text{hwm\_den} > (S_{\text{post}} + V_s) \cdot \text{fs}'.\text{hwm\_num} \implies (\text{fs}'.\text{hwm\_num},\; \text{fs}'.\text{hwm\_den}) = (E_{\text{post}} + V_a,\; S_{\text{post}} + V_s)$$

4. **Share Supply Update, CIP-113 Separate Policy & Zero-Net-Mint Proof:**
   - **When `terms.share_profile == Cip68Default(label)`:**
     - If $\Delta S \neq 0$: `tx.mint[vault_id]` MUST contain exact net quantity $\Delta S = S_{\text{out}} - S_{\text{in}}$ of `(vault_id, N_sh)` (and zero other asset names under `vault_id`), authorized by `vault_mint` with `DelegateSupplyUpdate(state_input_ref)`.
     - If $\Delta S == 0$ (exact intra-batch netting): `tx.mint[vault_id]` MUST be empty (`vault_mint` MUST NOT be invoked).
   - **When `terms.share_profile == Cip113Programmable(sp)`:**
     - **`tx.mint[vault_id]` MUST ALWAYS BE EMPTY** (vault policy $P$ never mints CIP-113 shares!).
     - If $\Delta S \neq 0$: `tx.mint[sp.share_policy]` MUST contain exact net quantity $\Delta S = S_{\text{out}} - S_{\text{in}}$ of `(sp.share_policy, N_sh)` (and zero other asset names under `sp.share_policy`), AND `Withdraw(Script(sp.issuance_logic)) = 0` MUST be present in `tx.withdrawals` (NOT `transfer_validator` for mint/burn!).
     - If $\Delta S == 0$: `tx.mint[sp.share_policy]` MUST be empty.
   - *Proof of Zero-Net-Mint Safety ($\Delta S = 0$):* Every redemption input $j \in W$ physically supplies $s_j$ vault shares (total $S_{\text{in}}$) to the transaction value balance, while every deposit delivery $i \in D$ consumes $S_{\text{out}} = S_{\text{in}}$ shares, and `State` holds zero vault shares. Cardano's ledger value preservation guarantees exact 1-for-1 transfer of the $S_{\text{in}}$ existing shares with $S_{\text{post}} = S_0$ unchanged and zero inflation.

5. **Continuation `StateDatum` (`tx.outputs[state_output]`), Physical Custody & Tier-1 Receipt Conservation:**
   - Locked at `Address(Script(modules.state_guard), terms.stake_ref)` carrying `1 (vault_id, "STATE")`.
   - Field transitions across all 13 top-level `StateDatum` fields:
     - `magic`, `wire_version`, `vault_id`, `config_version`, `storage_lovelace`, `health`: **strictly unchanged**.
     - **`managed`: strictly unchanged** (`state'.managed == state.managed` — `None` for `DirectCustody`; `Some(ms)` preserving `ms.strategy_nonce`, `ms.deployed_value`, `ms.liabilities`, `ms.nav_anchor_num`, `ms.nav_anchor_den`, and `ms.position_slots` verbatim; anti-salami-walk anchor invariance!).
     - `sequence' = state.sequence + 1`.
     - `idle_assets' = idle_assets_post`, `economic_supply' = S_post`.
     - `pause`: auto-cleared to `None` if `state.pause == Some(p)` and `tx_lower >= p.expires_at`, else strictly unchanged (§4.2).
     - `fees`: `None` preserved unchanged when `state.fees == None` (zero-fee fast-path); when `state.fees == Some(fs)`, `Some(fs')` (5 fields: `owed_fees`, `fee_mgmt_rem`, `last_fee_timestamp`, `hwm_num`, `hwm_den`) with `fs'.owed_fees = owed_fees_post` and `fs'.fee_mgmt_rem`, `fs'.last_fee_timestamp`, `fs'.hwm_num`, `fs'.hwm_den` updated per §4.3 & §4.5 step 3 (or preserving management/HWM fields in Tier 2 `Ready` per §7.3 while still adding $F_{\text{in}} + F_{\text{out}}$ to `fs'.owed_fees`).
     - `epoch`: `None` in Tier 1; `Some(ep')` updated per §7.3 in Tier 2.
   - **Physical Custody Partition ([CVS-CORE.md §4.2](./CVS-CORE.md)):**
     - If `terms.underlying_cip113 == None`: exact underlying/ADA partition on `tx.outputs[state_output]` (`V_state'(ADA) == idle_assets_post + storage_lovelace` for `Ada`; `V_state'(u_p, u_n) == idle_assets_post` and `V_state'(ADA) == storage_lovelace` for `NativeAsset`).
     - If `terms.underlying_cip113 == Some(u_ref)`: `V_state'(ADA) == storage_lovelace`; net underlying delta across all inputs/outputs at `Address(Script(u_ref.programmable_logic_base), Some(Inline(Script(vault_id))))` equals exact `idle_assets_post - state.idle_assets` (`= G_in - A_net_out`) with continuing companion ADA preserved (`V_custody_out(ADA) >= V_custody_in(ADA)`), and `Withdraw(Script(vault_id))` forbidden whenever underlying delta is `0`.
   - **Mandatory Tier-1 Receipt Conservation ([CVS-CORE.md §4.2](./CVS-CORE.md)):**
     $$\text{without\_underlying\_and\_ada}(V_{\text{state}'}) == \text{without\_underlying\_and\_ada}(V_{\text{state}})$$
     *(Guarantees Tier-1 receipts — `qTokens`, DEX LP tokens, child vault shares — can never be stolen, substituted, or mutated during `batch_logic`.)*

### 4.6 Step 4 — Dual Delivery Modes (`FundedClaim` vs. `DirectDelivery`), Datum Tagging & CIP-113 Branching

For each entry $k \in \{0, \dots, N-1\}$, define its entitlement:
- If `DepositExactGross (0)`: `ent_asset = (P_sh, N_sh)`, `ent_qty = s_out_k`, `ent_is_cip113 = (terms.share_profile == Cip113Programmable(sp))`.
- If `RedeemExactShares (1)`: `ent_asset = terms.underlying`, `ent_qty = a_net_k`, `ent_is_cip113 = (terms.underlying_cip113 == Some(u_ref))`.

Let $V_{e,k}(\text{ADA})$ be the ADA held on entry $k$'s spent companion `RequestEscrowDatum` UTxO (`0` if the escrowed input asset is non-CIP-113). Define the **unified carry-ADA pool** $P_{\text{ada},k}$:
- **Tier 1 (or Tier 2 full fill):** $P_{\text{ada},k} = \text{body.carry\_lovelace}_k + V_{e,k}(\text{ADA}) + \text{entry.topup\_lovelace}_k$.
- **Tier 2 partial fill split (§7.4):** $P_{\text{ada},k} = \text{carry\_out}_k + V_{e,\text{out},k}(\text{ADA})$.

Validate `out = tx.outputs[entry.output_index]` according to `body.delivery_mode` and `ent_is_cip113`:

1. **Mode `0` — `FundedClaim` (Merged Acyclic `claim_script`):**
   - `out.address == Address(Script(modules.claim_script), None)`.
   - `out` carries inline `ClaimDatum` (Tag `3` / `#6.124`, [wire.cddl §3](./vectors/wire.cddl)):
     ```cddl
     claim_datum = #6.124([
       magic: h'43545653',
       wire_version: 3,
       vault_id: vault_id,
       request_ref: entry.request_ref,
       state_ref: redeemer.state_input_ref,
       asset: ent_asset,
       economic_quantity: ent_qty,
       receiver: body.receiver,
       carried_lovelace: claim_carried_k
     ])
     ```
   - **Branch A (`ent_is_cip113 == False`):** Exact physical value on `out`:
     - If `ent_asset == Ada`: $V_{\text{claim}}(\text{ADA}) = \text{ent\_qty} + P_{\text{ada},k}$, $\text{claim.carried\_lovelace} = P_{\text{ada},k}$, zero non-ADA tokens.
     - If `ent_asset == NativeAsset(p, n)`: $V_{\text{claim}}(p, n) = \text{ent\_qty}$, $V_{\text{claim}}(\text{ADA}) = P_{\text{ada},k} = \text{claim.carried\_lovelace}$, zero other tokens.
   - **Branch B (`ent_is_cip113 == True`, with protocol `pl_base`):**
     - `out` at `Address(Script(modules.claim_script), None)` carries `ClaimDatum` (Tag `3`), **zero non-ADA tokens**, and **`claim.carried_lovelace == V_claim(ADA)`**.
     - A disjoint **companion CIP-113 claim escrow output** `esc_out` MUST be emitted at `Address(Script(pl_base), Some(Inline(Script(modules.claim_script))))` carrying:
       - exact `ent_qty` of `ent_asset` (zero other non-ADA tokens),
       - inline **`ClaimEscrowDatum` (Tag `7` / `#6.1280`, [wire.cddl §3](./vectors/wire.cddl))**:
         ```cddl
         claim_escrow_datum = #6.1280([
           magic: h'43545653',
           wire_version: 3,
           claim_output_index: entry.output_index,
           request_ref: entry.request_ref
         ])
         ```
         *(zero same-tx `OutRef` circularity — pairs at claim delivery via `e.out_ref.tx_id == c.out_ref.tx_id && e.claim_output_index == c.out_ref.output_index && e.request_ref == claim.request_ref`!)*, and
       - **Exact Unified Carry-ADA Conservation:**
         $$V_{\text{claim}}(\text{ADA}) + V_{\text{claim\_esc}}(\text{ADA}) = P_{\text{ada},k}, \qquad \text{claim.carried\_lovelace} = V_{\text{claim}}(\text{ADA})$$
   - **Insolvency & Repricing Isolation:** Once emitted, the `ClaimDatum` UTxO (and its companion CIP-113 escrow UTxO, if any) holds the user's exact physical entitlement detached from `State`; subsequent vault losses, pauses, or insolvency cannot affect it.

2. **Mode `1` — `DirectDelivery` (Mandatory Anti-Double-Satisfaction Datum Tag!):**
   - `out.address == body.receiver` (Base, Enterprise, or Script address; when `ent_is_cip113 == True`, `body.receiver` MUST be a CIP-113 programmable address `Address(Script(pl_base), Some(Inline(_)))`).
   - **Mandatory Inline Datum Tag:** `out` MUST carry **`InlineDatum(entry.request_ref)`** (eliminates cross-script double-satisfaction when `batch_logic` composes with foreign protocol spends in the same transaction!).
   - Physical value on `out`:
     - If `ent_asset == Ada`: $V_{\text{out}}(\text{ADA}) \ge P_{\text{ada},k} + \text{ent\_qty}$.
     - If `ent_asset == NativeAsset(p, n)` (standard or CIP-113): $V_{\text{out}}(p, n) \ge \text{ent\_qty}$ and $V_{\text{out}}(\text{ADA}) \ge P_{\text{ada},k}$.
   - **CIP-113 Freeze Isolation:** If a specific `receiver` is frozen or denylisted under CIP-113, the settler simply omits that request from the batch (preventing head-of-line blocking for all other users; the frozen user retains §3 recovery), or integrators choose `FundedClaim` to decouple settlement from final delivery.

### 4.7 Step 5 — Settler Reward Output (Zero User `fee_output`)

1. **Settler Reward (`settler_reward_output`):**
   Let $R_{\text{settler}} = \sum_{k=0}^{N-1} \text{settler\_fee\_earned}_k$ (where $\text{settler\_fee\_earned}_k = \text{body.settler\_fee}$ in Tier 1 / full fills, or pro-rata earned portion in Tier 2 per §7.4).
   - If $R_{\text{settler}} > 0$: `redeemer.settler_reward_output` MUST be `Some(rix)` (disjoint from all other tracked outputs), paying to **any valid Cardano `Address` — Base (`Some(Inline(_))`) OR Enterprise (`None`), `VerificationKey` OR `Script`**, with:
     $$V_{\text{out}}[rix](\text{ADA}) \ge R_{\text{settler}}$$
     (Settlers may coalesce change ADA into `tx.outputs[rix]` to meet ledger min-UTxO when $R_{\text{settler}}$ is small.)
   - If $R_{\text{settler}} == 0$: `redeemer.settler_reward_output` MUST be `None`.

2. **Zero User `fee_output`:** `batch_logic` NEVER emits a `fee_output` UTxO and NEVER mints fee shares. All entry, exit, management, and performance fees accrue purely inside `FeeState.owed_fees` and are claimed in bulk by the protocol via `admin_logic::CollectFees` or `managed_logic::CheckpointNAV` ([CVS-CORE.md §5.2](./CVS-CORE.md)).

### 4.8 Operational `max_batch` Envelopes Under Conway Limits

While `wire.cddl` permits `1 <= terms.max_batch <= 32` (protocol hard cap), Cardano Mainnet Conway's Plutus V3 execution memory ceiling (`maxTxExecutionUnits.mem = 14,000,000`, alongside `maxTxSize = 16,384 B` and `10B` CPU steps) governs practical per-transaction batch capacity. Measured against silent-trace compiled Plutus V3 UPLC (`contracts/BUDGETS.md`), operational batch envelopes are:

| Vault / Settlement Profile | Measured Max Inside `14M mem` | Recommended Production `max_batch` | Primary Conway Constraint |
|---|---|---|---|
| **Tier-1 Full-Fill (CIP-68 Standard Native / ADA, `batch_logic`)** | **Up to 12** mixed entries/tx (`13.28M mem` / `94.86%`; 16 exceeds `14M`) | **`8–10`** entries/tx | `14M` Plutus V3 execution memory |
| **Tier-2 Pro-Rata Partial Fills (CIP-68, `epoch_batch_logic`, `remainder_output == Some(_)`)** | **Up to 10** partial-fill redemptions/tx (`13.57M mem` / `96.92%`, 20 split outputs; 12 exceeds `14M`) | **`6–8`** entries/tx | `14M` Plutus V3 execution memory |
| **CIP-113 Programmable Assets — Tier-1 Full-Fill (`batch_logic`)** | **Up to 4** entries/tx (`9.67M mem` / `69.04%` before external transfer policies) | **`3–4`** entries/tx | `14M` mem (paired PLB escrows + external CIP-113 policies) |
| **CIP-113 Programmable Assets — Tier-2 Partial Fills (`epoch_batch_logic`)** | **Up to 4** partial-fill redemptions/tx (`11.45M mem` / `81.81%`, 16 split outputs; 5 exceeds `14M`) | **`2–3`** entries/tx | `14M` mem (paired PLB escrows + remainder escrows + CIP-113 policies) |

Vault deployers MAY configure `terms.max_batch` up to the protocol cap `32` (or directly to the recommended tier default) and rely on `@cvs/keeper` to dynamically pack batches within live Conway protocol budgets for each mixed transaction profile.

---

## 5. Merged Acyclic $O(N)$ Multi-Vault Claim Delivery (`claim_script`)

To eliminate mutual hash circularity between a separate claim spend guard and withdraw-zero delivery script, CVS-3 merges both roles into a single unparameterized multi-purpose Plutus V3 script **`claim_script`** (`modules.claim_script: option<hash28>`, implementing `spend`, `withdraw`, and `publish { False }`) with **dynamic `own_hash`** and **zero circular hashes**.

### 5.1 `claim_script.spend` — $O(1)$ Dynamic Self-Delegation

On every spend of a `ClaimDatum` UTxO locked at `Script(own_hash)`:
1. Extract `own_hash` dynamically from the spent input's own payment credential in `ScriptContext` (zero hardcoded peer hash!).
2. Redeemer MUST be `GuardRedeemer::DelegateToLogic(logic_script)` (Tag `0`) with **`logic_script == own_hash`**.
3. Verify `Script(own_hash)` appears in `tx.withdrawals` (`== 0`).

This executes in $O(1)$ per claim input with **zero `State` or `Config` reference contention**.

### 5.2 `claim_script.withdraw` — Single-Pass $O(N)$ Delivery, Datum Tagging & CIP-113 Global Conservation

`claim_script.withdraw` executes once per transaction via `Withdraw(Script(own_hash)) = 0` with `ClaimLogicRedeemer` ([wire.cddl §5.6](./vectors/wire.cddl)):

```cddl
deliver_entry = #6.121([
  claim_ref: out_ref,
  receiver_output: uint,                          ; MUST carry InlineDatum(claim_ref) (prevents cross-script double-satisfaction!)
  topup_lovelace: uqty
])

claim_logic_redeemer = #6.121([
  magic: magic_bytes,                             ; h'43545653'
  wire_version: wire_version,                     ; 3
  entries: [* deliver_entry]                      ; 1..32 claims across arbitrary vaults in O(N)!
])
```

Validation steps (strictly $O(|I| + N)$, using dynamic `own_hash` from `Withdraw(Script(own_hash))`):
1. **Header & Bounds:** `magic == MAGIC`, `wire_version == 3`, `1 <= len(entries) <= 32`.
2. **Permissionless & Multi-Vault:** No signatures, `StateDatum`, or `ConfigDatum` references are required; `entries` may freely mix `ClaimDatum` UTxOs from up to 32 distinct `vault_id`s.
3. **Canonical `OutRef` Ordering & Exact Claim Input Coverage:** `entries` MUST be strictly ascending by `claim_ref`. In a single linear scan over Cardano's canonically sorted `tx.inputs` and `entries`, verify that the set of ALL inputs whose payment credential is `Script(own_hash)` matches `{e.claim_ref | e ∈ entries}` 1-to-1.
4. **Strict Global Conservation & Anti-Orphaning for CIP-113 Companion Escrow Inputs:**
   Let $\mathcal{E}_{\text{claim}}$ be the set of **ALL** inputs in `tx.inputs` carrying stake credential `Some(Inline(Script(own_hash)))` (i.e. CIP-113 companion claim escrow UTxOs at `Address(Script(pl_base), Some(Inline(Script(own_hash))))`).
   - Every $e \in \mathcal{E}_{\text{claim}}$ MUST carry inline **`ClaimEscrowDatum` (Tag `7` / `#6.1280`, `magic == MAGIC`, `wire_version == 3`)** and pair **1-to-1** with a validated `ClaimDatum` input `c` in `entries` via:
     $$e.\text{out\_ref.tx\_id} == c.\text{out\_ref.tx\_id} \;\land\; e.\text{claim\_output\_index} == c.\text{out\_ref.output\_index} \;\land\; e.\text{request\_ref} == \text{claim.request\_ref}$$
   - Any input in $\mathcal{E}_{\text{claim}}$ without a unique matching validated entry in `entries` MUST cause `claim_script.withdraw` to **FAIL** (**zero unvalidated CIP-113 escrow drain possible!**).
   - **Mandatory Companion Presence (Anti-Orphaning Guard):** Conversely, for every validated `ClaimDatum` input `c` in `entries`, **whenever `V_claim(claim.asset) < claim.economic_quantity`**, `claim_script.withdraw` MUST **require** the unique paired `e_c ∈ E_claim` carrying `ClaimEscrowDatum` (`e_c.out_ref.tx_id == c.out_ref.tx_id && e_c.claim_output_index == c.out_ref.output_index && e_c.request_ref == claim.request_ref`) to be spent in `tx.inputs`! *(Prevents an attacker from delivering a CIP-113 `ClaimDatum` alone and permanently orphaning its paired `ClaimEscrowDatum` UTxO!)*
5. **Disjoint `receiver_output` Verification:** All `entry.receiver_output` indices across `entries` MUST be pairwise distinct and within bounds of `tx.outputs`.
6. **Per-Entry Datum-Tagged Componentwise Delivery & Surplus Preservation:** For each `entry`, its matched `claim_input`, and optional matched CIP-113 companion `escrow_input` ($V_{\text{esc}} = \text{escrow\_input.value}$ if present, else `0`):
   - Decode inline `ClaimDatum` (Tag `3` / `#6.124`): `magic == MAGIC`, `wire_version == 3`, `economic_quantity >= 1`.
   - Let `out = tx.outputs[entry.receiver_output]`.
   - Require `out.address == claim.receiver`.
   - **Mandatory Cross-Script Double-Satisfaction Tag:** `out` MUST carry **`InlineDatum(entry.claim_ref)`**!
   - **Componentwise Full-Value + Top-Up Preservation (Combined Claim + Companion Escrow):**
     - For every non-ADA asset $(p, n)$ present in `claim_input.value + V_esc`:
       $$V_{\text{out}}(p, n) \ge V_{\text{claim}}(p, n) + V_{\text{esc}}(p, n)$$
     - For ADA:
       $$V_{\text{out}}(\text{ADA}) \ge V_{\text{claim}}(\text{ADA}) + V_{\text{esc}}(\text{ADA}) + \text{entry.topup\_lovelace}$$
     - Defense-in-depth economic floor:
       - If `claim.asset == Ada`: $V_{\text{out}}(\text{ADA}) \ge \text{economic\_quantity} + \text{carried\_lovelace} + \text{entry.topup\_lovelace}$.
       - If `claim.asset == NativeAsset(p, n)`: $V_{\text{out}}(p, n) \ge \text{economic\_quantity}$ and $V_{\text{out}}(\text{ADA}) \ge \text{carried\_lovelace} + V_{\text{esc}}(\text{ADA}) + \text{entry.topup\_lovelace}$.
   - Any stray tokens or surplus lovelace attached to the claim UTxO (or companion escrow) are preserved 100% to `claim.receiver`, and keepers may supply `topup_lovelace` if protocol min-UTxO parameters increased after settlement.

---

## 6. Cross-Module Security & Compositional Invariants

### 6.1 `request_guard` Complete Dispatch Matrix (`spend` + `withdraw`)

| Handler / Tag | Variant | `ConfigDatum` Ref? | `economic_body` Decoded? | Authorization & Core Guards |
|---|---|---|---|---|
| `spend` Tag `0` | `DelegateToLogic(h)` | **Required** (`1 (recovery.vault_id, "CONFIG")` via partial `unConstrData`) | No (deferred to `batch_logic`) | `config.modules.request_guard == own_hash` $\land$ `config.modules.batch_logic == Some(h)` $\land$ `Withdraw(Script(h)) == 0` $\land$ **`tx.redeemers[Withdraw(Script(h))][2] == recovery.vault_id`**. |
| `spend` Tag `1` | `CancelRequest(ix)` | **None** | **NEVER** (opaque) | `recovery.controller` (`RoleAuth`), no finite validity range required, no `DelegateToLogic` on `request_guard`, disjoint `ix`, `out.address == recovery.refund_address`, **`InlineDatum(own_out_ref)`**, $V_{\text{out}} \ge V_{\text{in}}$ componentwise. |
| `spend` Tag `2` | `ExpiryRefund(ix)` | **None** | **NEVER** (opaque) | Permissionless, finite `tx_lower >= recovery.deadline_posix_ms`, no `DelegateToLogic` on `request_guard`, disjoint `ix`, `out.address == recovery.refund_address`, **`InlineDatum(own_out_ref)`**, $V_{\text{out}} \ge V_{\text{in}}$ componentwise. |
| `withdraw` | `RequestWithdrawRedeemer` (`0: RecoveryConservation`, `1: SettlementConservation(h)`) | Only in Tag `1` | No | **100% conservation** across ALL spent PLB inputs carrying `Some(Inline(Script(own_hash)))` (each carrying `RequestEscrowDatum`, Tag `6`): Tag `0` allows paired 1-to-1 OR standalone recovery (via `e.recovery` with `InlineDatum(e.out_ref)`); Tag `1` requires 1-to-1 pairing with validated `batch_logic` `entries`. Rejects any unmatched PLB input. |
| `publish` | Certifying | — | — | Always `False` (blocks deregistration & delegation poisoning). |

### 6.2 Hybrid Sync + Async Interleaving & Composability

- **Hybrid Vaults (`(modes & 0x3) != 0 && (modes & 0xC) != 0`):** Under Tier 1 (`state.epoch == None`), synchronous `sync_logic` transactions ([CVS-SYNC.md](./CVS-SYNC.md)) and asynchronous `batch_logic` transactions interleave freely on the singleton `StateDatum` sequence. Because pending requests live outside `State` and every `Batch` crystallizes fees and snapshots $(E_{\text{pre}}, S_{\text{pre}})$ atomically at execution time, sync and async flows share identical pricing fairness.
- **No Blanket Withdrawal Bans:** Neither `request_guard`, `claim_script`, `batch_logic`, nor `epoch_logic` may assert `tx.withdrawals == []`. Multi-script transactions combining Valuation v1 providers, CIP-113 `issuance_logic` / `transfer_validator` hooks, `RoleAuth::WithdrawScript` multisigs/DAOs, and `batch_logic` / `claim_script` are natively supported, with cross-script double-satisfaction structurally eliminated by mandatory unique `InlineDatum` tagging (`own_out_ref`, `request_ref`, `claim_ref`; and `state_input_ref` on protocol `CollectFees` / `CheckpointNAV` payouts).

---

## 7. Opt-In Pro-Rata Epoch Realization (`epoch_logic`, Withdraw-Zero)

Illiquid managed vaults whose external strategy positions require multi-block unwinding before fulfilling redemptions opt into Tier 2 Pro-Rata Epoch Realization by setting `modules.epoch_logic = Some(epoch_hash)`, `state.epoch = Some(EpochState { ... })`, `terms.settlers = AllowlistedSettlers(_)`, and `0 < terms.epoch_drain_timeout_ms <= terms.max_request_ttl_ms`.

### 7.1 `EpochState` & Lifecycle State Machine (with `AbortEpoch`)

```text
                       ┌────────────────[4: AbortEpoch]───────────────────┐
                       │  (manager/admin anytime OR Insolvent/post-TTL)   │
                       ▼                                                  │
  Open (0) ──[0: SealEpoch]──► Sealed (1) ──[1: BeginRealizing]──► Realizing (2)
     ▲                             │                                      │
     │                             └────[2: LockEpochReady]───────────────┘
     │                                  (accrues fees to owed_fees ONCE,  │
     │                                   locks (epoch_x, epoch_y), 0 mint)│
     │                                                ▼                   │
     └──────[3: CompleteEpoch]──────────────────── Ready (3) ◄──[epoch_batch_logic draining]──┐
      (drained OR ready_at + drain_timeout            └───────────────────────────────────────┘
       OR permissionless sealed_at + max_ttl)
```

`EpochState` ([wire.cddl §3](./vectors/wire.cddl)):
```cddl
epoch_phase =
    #6.121([])                                    ; 0: Open
  / #6.122([])                                    ; 1: Sealed (cutoff fixed; awaiting liquidity/NAV)
  / #6.123([])                                    ; 2: Realizing (curator unwinding liquidity)
  / #6.124([])                                    ; 3: Ready (NAV, (epoch_x, epoch_y) & liquidity locked; draining)

epoch_state = #6.121([
  epoch_id: uqty,
  phase: epoch_phase,
  sealed_at: option<posix_ms>,
  sealed_sequence: option<uqty>,
  ready_at: option<posix_ms>,                     ; Timestamp when LockEpochReady ran (bounds epoch_drain_timeout_ms)
  locked_epoch_x: uqty,                           ; Locked X = E_pre + V_a for ALL Ready draining batches (zero drift!)
  locked_epoch_y: uqty,                           ; Locked Y = S_pre + V_s for ALL Ready draining batches (zero drift!)
  total_sealed_deposits: uqty,                    ; Sum of offered underlying in sealed epoch
  total_sealed_redemptions: uqty,                 ; Sum of offered shares in sealed epoch
  realized_exit_liquidity: uqty,                  ; Available underlying allocated to epoch exits (owed_fees_post + realized_exit_liquidity <= idle_assets, <= E_pre)
  fill_numerator: uqty,                           ; Pro-rata fill ratio numerator (<= fill_denominator)
  fill_denominator: uqty_pos,                     ; Pro-rata fill ratio denominator
  settled_deposits: uqty,                         ; Cumulative deposits drained so far
  settled_redemptions: uqty                       ; Cumulative redemptions drained so far
])
```

**Genesis Initialization (Tier 2):** `epoch_id = 0`, `phase = Open (0)`, `sealed_at = None`, `sealed_sequence = None`, `ready_at = None`, `locked_epoch_x = 0`, `locked_epoch_y = 0`, `total_sealed_deposits = 0`, `total_sealed_redemptions = 0`, `realized_exit_liquidity = 0`, `fill_numerator = 0`, `fill_denominator = 1`, `settled_deposits = 0`, `settled_redemptions = 0`.

**Phase Isolation & Blind-Sealing Enforcement Rules:**
1. **Phase Isolation:** While `state.epoch == Some(ep)` and `ep.phase != Open (0)`, `sync_logic` entries/exits MUST be rejected (and `epoch_batch_logic`, bound in `ConfigDatum.modules.batch_logic`, is permitted ONLY during `ep.phase == Ready (3)`). Curator actions via `managed_logic` (`Allocate`, `Unwind`, `Harvest`, `Rebalance`, `CheckpointNAV`) are permitted during `Open`, `Sealed`, and `Realizing` (and strictly blocked during `Ready` so locked epoch liquidity and NAV cannot be mutated mid-drain).
2. **Plutus Input-Creation-Slot Blindness & Mandatory `AllowlistedSettlers`:** Because Plutus V3 validators cannot inspect the ledger slot in which an input `RequestDatum` UTxO was created, genesis and `ExecuteUpdate` MUST require `terms.settlers == AllowlistedSettlers(_)` whenever `modules.epoch_logic == Some(_)`. The allowlisted settler MUST enforce `utxo_creation_slot <= ep.sealed_at` off-chain before including any request in a `Ready` draining batch.
3. **Self-Declared Epoch Totals Safety:** `(sealed_deposits, sealed_redemptions)` are curator-declared accounting upper bounds. Over-reporting cannot cause insolvency (every draining `epoch_batch_logic` tx strictly enforces physical `idle_assets_post >= 0`, locked `(locked_epoch_x, locked_epoch_y)`, and Sybil-proof floor-down capping) and cannot deadlock the vault (`CompleteEpoch` unlocks at `ready_at + epoch_drain_timeout_ms` for manager/admin and permissionlessly at `sealed_at + max_request_ttl_ms`, and `AbortEpoch` recovers `Sealed`/`Realizing` deadlocks).

### 7.2 `epoch_logic` Transitions (`EpochLogicRedeemer`, [wire.cddl §5.10](./vectors/wire.cddl))

Every epoch transition executes once via `Withdraw(Script(epoch_logic)) = 0` (`epoch_logic` implements `publish { False }`) with:
```cddl
epoch_action =
    #6.121([sealed_deposits: uqty, sealed_redemptions: uqty]) ; 0: SealEpoch (Open -> Sealed)
  / #6.122([])                                                ; 1: BeginRealizing (Sealed -> Realizing)
  / #6.123([
      exit_liquidity: uqty,                       ; MUST satisfy owed_fees_post + exit_liquidity <= idle_assets && exit_liquidity <= E_pre (< E_pre unless full-drain)
      fill_num: uqty,
      fill_den: uqty_pos
    ])                                            ; 2: LockEpochReady (Sealed|Realizing -> Ready; accrues fees to owed_fees, zero mint!)
  / #6.124([])                                                ; 3: CompleteEpoch (Ready -> Open; drained OR post-drain-timeout)
  / #6.125([])                                                ; 4: AbortEpoch (Sealed|Realizing -> Open; manager/admin OR Insolvent/post-TTL)

epoch_logic_redeemer = #6.121([
  magic: magic_bytes,
  wire_version: wire_version,
  vault_id: hash28,
  state_input_ref: out_ref,
  state_output: uint,
  action: epoch_action
])
```

**Common Invariants Across All Five `epoch_logic` Transitions (`0..4`):**
- Spend `StateDatum` at `state_input_ref` with `DelegateToLogic(epoch_logic)`, reference `ConfigDatum` (`config.modules.epoch_logic == Some(own_hash)`), verify header (`magic`, `wire_version`, `vault_id`, `config_version`), increment `state.sequence' = state.sequence + 1` ($\le U$), preserve `storage_lovelace`, `health`, and inside `state.managed == Some(ms)` preserve `ms.strategy_nonce` and `ms.position_slots` (preserving `state.managed` verbatim on ops `0, 1, 3, 4` and updating book/anchor fields on `2: LockEpochReady`), enforce physical custody invariants ([CVS-CORE.md §4.2](./CVS-CORE.md)), and enforce **mandatory Tier-1 receipt conservation**:
  $$\text{without\_underlying\_and\_ada}(V_{\text{state}'}) == \text{without\_underlying\_and\_ada}(V_{\text{state}})$$
- **Auto-Clear Expired Pause State:** Whenever `state.pause == Some(p)` with finite `tx_lower >= p.expires_at`, auto-clear `state'.pause = None`.
- **Strict Zero-Mint Guard ([CVS-CORE.md §2.2](./CVS-CORE.md)):** Enforce **`tx.mint[vault_id] == empty`** (and **`tx.mint[share_policy] == empty`** for `Cip113Programmable`) across **ALL FIVE `epoch_action` variants (`0..4`: `SealEpoch`, `BeginRealizing`, `LockEpochReady`, `CompleteEpoch`, and `AbortEpoch`)**!

#### 1. `SealEpoch { sealed_deposits, sealed_redemptions }` (Tag `0`: `Open -> Sealed`)
- **Authorization:** `governance.manager` (for `ManagedVault`), or `governance.admin` / `terms.settlers` if `manager == None`.
- **Preconditions:**
  - `ep.phase == Open (0)`.
  - Finite validity window `[tx_lower, tx_upper)`.
  - `sealed_deposits + sealed_redemptions > 0` (rejects empty-epoch churn) and `sealed_deposits <= U`, `sealed_redemptions <= state.economic_supply`.
  - Effective pause & health rules: `(eff_flags & 0x8) == 0`; forbidden if `state.health == Insolvent` or `state.health == Closing(_, True)`; if `state.health != Healthy` (i.e. `Impaired` or `Closing(_, False)`) or `(eff_flags & 0x1) != 0`, require `sealed_deposits == 0`; if `(eff_flags & 0x2) != 0`, require `sealed_redemptions == 0`.
  - Zero-mint guard (`tx.mint[vault_id] == empty`, `tx.mint[share_policy] == empty`).
- **Post-State:**
  - `phase' = Sealed (1)`, `sealed_at' = Some(tx_lower)`, `sealed_sequence' = Some(state.sequence + 1)`, `ready_at' = None`, `locked_epoch_x' = 0`, `locked_epoch_y' = 0`.
  - `total_sealed_deposits' = sealed_deposits`, `total_sealed_redemptions' = sealed_redemptions`.
  - `realized_exit_liquidity' = 0`, `fill_numerator' = 0`, `fill_denominator' = 1`, `settled_deposits' = 0`, `settled_redemptions' = 0`.
  - All accounting fields (`idle_assets`, `economic_supply`, `state.fees`, `state.managed`) strictly unchanged.

#### 2. `BeginRealizing` (Tag `1`: `Sealed -> Realizing`)
- **Authorization:** `governance.manager` (required for `ManagedVault`).
- **Preconditions:** `ep.phase == Sealed (1)`, zero-mint guard.
- **Post-State:** `phase' = Realizing (2)` (all other `EpochState` and accounting fields unchanged).
- During `Realizing`, the curator executes `managed_logic` (`Unwind` / `Harvest`) to liquidate external positions and raise `state.idle_assets` (incrementing `ms.strategy_nonce` inside `state.managed = Some(ms)` on each capital movement). Vaults already holding sufficient `idle_assets` MAY transition directly from `Sealed` to `Ready`.

#### 3. `LockEpochReady { exit_liquidity, fill_num, fill_den }` (Tag `2`: `Sealed | Realizing -> Ready`)
- **Authorization:** `governance.manager` (for `ManagedVault`) or `governance.admin` / `terms.settlers` if `manager == None`.
- **Preconditions:**
  - `ep.phase ∈ {Sealed (1), Realizing (2)}`, `state.health ∉ {Insolvent, Closing(_, True)}`.
  - When `state.health == Impaired` (or `Closing(_, False)`), require **`ep.total_sealed_deposits == 0`** *(if deposits were sealed before transitioning to `Impaired`, the curator/admin MUST `AbortEpoch` first!)*.
  - Finite half-open validity window `[tx_lower, tx_upper)`; if `terms.fees.management_bps > 0`, require `tx_upper - tx_lower <= terms.max_tx_validity_ms`.
  - **Valuation v1 Binding (`ManagedVault`, `state.managed == Some(ms)`):** MUST include `Withdraw(Script(valuation_validator)) = 0` carrying a valid `PortfolioNAV` claim (`claim.vault_id == vault_id`, `claim.denom_asset == terms.underlying`, `claim.net_equity == claim.gross_assets - claim.total_liabilities`, freshness & `max_valuation_age_ms` enforced, true per-share virtual NAV `max_nav_deviation_bps` circuit breaker enforced against `(ms.nav_anchor_num, ms.nav_anchor_den)` per §4.3):
    - **Mode 3 — `EpochAttested(ep.epoch_id, sealed_seq, ms.strategy_nonce)`** (where `Some(sealed_seq) = ep.sealed_sequence` — cryptographically binds the attestation to the exact post-unwind `ms.strategy_nonce`, preventing pre-unwind attestation replay!):
      $$E_0 = \text{state.idle\_assets} + \text{claim.net\_equity}, \qquad \text{ms}'.\text{deployed\_value} = \text{claim.gross\_assets}, \qquad \text{ms}'.\text{liabilities} = \text{claim.total\_liabilities}$$
    - **OR Mode 1 — `OnChainSnapshot(state_input_ref)`** *(explicitly permitted **even when `ms.position_slots != []`** whenever supported by `valuation_validator`!)*:
      $$E_0 = \text{claim.net\_equity}, \qquad \text{ms}'.\text{deployed\_value} = \text{claim.gross\_assets} - \text{state.idle\_assets}, \qquad \text{ms}'.\text{liabilities} = \text{claim.total\_liabilities}$$
    - *(For `DirectCustody`: `state.managed == None`, $E_0 = \text{state.idle\_assets}$, `state'.managed = None`.)*
  - **Single-Shot Fee Accrual Into `owed_fees` (`CVS-CORE §5.1` Verbatim — Zero `fee_output`, Zero Mint!):**
    Accrue management and performance fees **ONCE** at `tx_lower` inside `LockEpochReady` (taking the $O(1)$ fast-path skip with `state'.fees = None` when `state.fees == None`; else updating `state.fees = Some(fs) -> Some(fs')` yielding `fs'.owed_fees = fs.owed_fees + F_total <= U`, $E_{\text{pre}} = E_{\text{hold},0} - F_{\text{total}}$, $S_{\text{pre}} = S_0$, `fs'.fee_mgmt_rem`, `fs'.hwm_num`, `fs'.hwm_den`, `fs'.last_fee_timestamp`):
    - **Zero Mint & Zero `fee_output`:** Enforce **`tx.mint[vault_id] == empty`** (and **`tx.mint[share_policy] == empty`** for `Cip113Programmable`); `state.idle_assets` is unchanged (`idle_assets' = state.idle_assets`).
  - **Solvency & Locked Epoch Anchor:**
    Require $E_{\text{pre}} > 0 \lor (E_{\text{pre}} = 0 \land S_{\text{pre}} = 0)$, $S_{\text{pre}} \le U$, and compute the **epoch-wide locked conversion pair**:
    $$X_{\text{lock}} = E_{\text{pre}} + V_a, \qquad Y_{\text{lock}} = S_{\text{pre}} + V_s$$
    Require **`X_lock <= U && Y_lock <= U`**.
  - **Hardened Ratio, Physical Liquidity & Anti-Drain Solvency Bounds (Zero Unverified `A_dep`!):**
    - `fill_den >= 1`.
    - If `total_sealed_redemptions == 0` (deposit-only epoch): require `exit_liquidity == 0`, `fill_num == 1`, `fill_den == 1`.
    - If `total_sealed_redemptions > 0`:
      - Require `total_sealed_redemptions <= S_pre` and `1 <= fill_num <= fill_den` (`fill_num == fill_den` when fully liquid).
      - Let $b_{\text{out}} = 0$ if `state.health == Closing(_, False)` else `terms.fees.exit_bps` (`effective_exit_bps`), let $\text{owed\_fees}_{\text{post}}$ be `fs'.owed_fees` after `LockEpochReady` accrual (or `0` when `state'.fees == None`), and let:
        $$S_{\text{fill,max}} = \left\lfloor \frac{\text{total\_sealed\_redemptions} \cdot \text{fill\_num}}{\text{fill\_den}} \right\rfloor, \qquad g = \left\lfloor \frac{S_{\text{fill,max}} \cdot X_{\text{lock}}}{Y_{\text{lock}}} \right\rfloor$$
      - Define the four exact full-drain conditions (`full_drain_ok`):
        1. `ep.total_sealed_redemptions == S_pre`,
        2. `fill_num == fill_den`,
        3. **`effective_exit_bps == 0`** (`b_out == 0`), AND
        4. $\left\lfloor \dfrac{(S_{\text{pre}} - 1) \cdot X_{\text{lock}}}{Y_{\text{lock}}} \right\rfloor < E_{\text{pre}}$.
      - **Mandatory Consensus-Critical Solvency & Anti-Drain Guards** (matching `valid_lock_exit_liquidity` on-chain):
        1. **Non-Zero Maximum Fill:** $S_{\text{fill,max}} \ge 1$.
        2. **Fee-Encumbered Physical Liquidity Bounds:**
           $$\text{owed\_fees}_{\text{post}} + \text{exit\_liquidity} \le \text{state.idle\_assets} \qquad \land \qquad \text{owed\_fees}_{\text{post}} + g \le \text{state.idle\_assets}$$
        3. **Equity & Anti-Drain Bounds (Both `exit_liquidity` and Gross `g`):**
           $$\text{exit\_liquidity} \le E_{\text{pre}}, \qquad \bigl(\text{exit\_liquidity} < E_{\text{pre}} \;\lor\; \text{full\_drain\_ok}\bigr), \qquad \bigl(g < E_{\text{pre}} \;\lor\; (g == E_{\text{pre}} \land \text{full\_drain\_ok})\bigr)$$
           *(Unsettled pending deposits `A_dep` are **STRICTLY EXCLUDED** because users can unilaterally cancel pending deposits via `CancelRequest` before draining; enforcing fee-encumbered liquidity and strict `< E_pre` on both `exit_liquidity` and gross `g` outside exact zero-fee full-drain eliminates both fee-encumbrance overcommitment and any multi-batch drain that could otherwise leave $E_{\text{post}} \le 0$ with $S_{\text{post}} > 0$.)*
        4. **Pro-Rata Net Payout Solvency Floor:**
           $$g - \text{feeTotal}(g, b_{\text{out}}) \le \text{exit\_liquidity}$$
           *(Because both $s \mapsto \lfloor s X / Y \rfloor$ and $g \mapsto g - \text{feeTotal}(g, b_{\text{out}}) = \lfloor 10{,}000\,g / (10{,}000 + b_{\text{out}}) \rfloor$ are superadditive on $\mathbb{Z}_{\ge 0}$, combined with Sybil-proof floor-down capping $\sum_j \text{filled}_j \le S_{\text{fill,max}}$, `exit_liquidity` is mathematically guaranteed to cover 100% of net payouts $A_{\text{net,out}}$ across all draining batches with **zero rounding deadlock**.)*
- **Post-State:**
  - `idle_assets' = state.idle_assets`, `economic_supply' = S_pre` (`= state.economic_supply`); `state'.fees = None` (when `state.fees == None`) or `Some(fs')` with updated `fs'.owed_fees`, `fs'.fee_mgmt_rem`, `fs'.hwm_num`, `fs'.hwm_den`, `fs'.last_fee_timestamp`; `state'.managed = None` (`DirectCustody`) or `Some(ms')` with updated `ms'.deployed_value`, `ms'.liabilities`, **`ms'.nav_anchor_num = E_pre + V_a`**, **`ms'.nav_anchor_den = S_pre + V_s`** (preserving `ms.strategy_nonce` and `ms.position_slots` unchanged).
  - `ep.phase' = Ready (3)`, **`ep.ready_at' = Some(tx_lower)`**, **`ep.locked_epoch_x' = X_lock`**, **`ep.locked_epoch_y' = Y_lock`**.
  - `ep.realized_exit_liquidity' = exit_liquidity`, `ep.fill_numerator' = fill_num`, `ep.fill_denominator' = fill_den`, `ep.settled_deposits' = 0`, `ep.settled_redemptions' = 0`.

#### 4. `CompleteEpoch` (Tag `3`: `Ready -> Open`) — Anti-Freeze Escape
- **Preconditions:** `ep.phase == Ready (3)`, zero-mint guard, AND at least one of:
  1. **Normal Full Drain (Permissionless):**
     $$\text{ep.settled\_deposits} == \text{ep.total\_sealed\_deposits} \;\land\; \text{ep.settled\_redemptions} == \text{ep.total\_sealed\_redemptions}$$
  2. **Manager/Admin Drain-Timeout Escape (Anti-Griefing):** Authorized by `governance.manager` OR `governance.admin` once `Some(t_ready) = ep.ready_at` and finite `tx_lower` satisfies:
     $$\text{tx\_lower} \ge t_{\text{ready}} + \text{terms.epoch\_drain\_timeout\_ms}$$
     *(Eliminates 1-unit `CancelRequest` griefing that would otherwise freeze the vault in `Ready` until `max_request_ttl_ms`!)*
  3. **Permissionless Post-TTL Liveness Escape:** Any caller (permissionless!) once `Some(t_seal) = ep.sealed_at` and finite `tx_lower` satisfies:
     $$\text{tx\_lower} \ge t_{\text{seal}} + \text{terms.max\_request\_ttl\_ms}$$
- **Post-State:**
  - `epoch_id' = ep.epoch_id + 1`, `phase' = Open (0)`, `sealed_at' = None`, `sealed_sequence' = None`, `ready_at' = None`, `locked_epoch_x' = 0`, `locked_epoch_y' = 0`, `total_sealed_deposits' = 0`, `total_sealed_redemptions' = 0`, `realized_exit_liquidity' = 0`, `fill_numerator' = 0`, `fill_denominator' = 1`, `settled_deposits' = 0`, `settled_redemptions' = 0`.

#### 5. `AbortEpoch` (Tag `4`: `Sealed | Realizing -> Open`) — Anti-Deadlock Escape
- **Preconditions:** `ep.phase ∈ {Sealed (1), Realizing (2)}`, zero-mint guard, AND at least one of:
  1. **Manager/Admin Abort (Anytime):** Authorized by `governance.manager` OR `governance.admin`.
  2. **Permissionless Emergency / Post-TTL Abort:** Any caller (permissionless!) whenever:
     - **`state.health == Insolvent || state.health == Closing(_, True)`** (unblocking immediate oracle-free `admin_logic::InsolventWipeoutRedeem`!), **OR**
     - `Some(t_seal) = ep.sealed_at` and finite `tx_lower >= t_seal + terms.max_request_ttl_ms`.
- **Post-State:**
  - `epoch_id' = ep.epoch_id + 1` *(invalidates any `EpochAttested(ep.epoch_id, ...)` proofs signed for the aborted epoch while keeping pending requests eligible via `ep.epoch_id' >= req_ep`!)*, `phase' = Open (0)`, `sealed_at' = None`, `sealed_sequence' = None`, `ready_at' = None`, `locked_epoch_x' = 0`, `locked_epoch_y' = 0`, `total_sealed_deposits' = 0`, `total_sealed_redemptions' = 0`, `realized_exit_liquidity' = 0`, `fill_numerator' = 0`, `fill_denominator' = 1`, `settled_deposits' = 0`, `settled_redemptions' = 0`.

### 7.3 Pro-Rata Draining Batches (`epoch_batch_logic` While `phase == Ready`)

While `state.epoch == Some(ep)` and `ep.phase == Ready (3)`, Tier-2 vaults execute the separate global validator **`epoch_batch_logic` (`14,992 B`, bound into `ConfigDatum.modules.batch_logic`)** to drain sealed requests in `1..max_batch` batches using the locked epoch parameters:
1. **Strict `min_epoch_id` Eligibility:** Every settled request MUST carry **`body.epoch_id == Some(req_ep)`** (rejecting `None` strictly in Tier 2) AND satisfy:
   $$\text{ep.epoch\_id} \ge \text{req\_ep}$$
   *(Prevents re-settling a same-epoch remainder whose `epoch_id == Some(ep.epoch_id + 1)` inside epoch `ep.epoch_id`, while ensuring a remainder or delayed request is **never stranded** if it misses one epoch.)*
2. **Zero Time/HWM Fee Accrual & Fixed Locked Anchor `(locked_epoch_x, locked_epoch_y)`:**
   - Every `Ready`-phase `epoch_batch_logic` tx **SKIPS** management & performance fee accrual (and NO Valuation v1 withdrawal is required): `state'.fees = None` when `state.fees == None`; when `state.fees == Some(fs)`, `fs.last_fee_timestamp`, `fs.fee_mgmt_rem`, `fs.hwm_num`, and `fs.hwm_den` are preserved unchanged from `LockEpochReady` — **EXCEPT** (a) entry and exit fees from the draining batch add directly into **`fs'.owed_fees = fs.owed_fees + F_in + F_out`** ($\le U$), (b) if $S_{\text{post}} == 0$, apply the full-exit accumulator reset **`fs'.fee_mgmt_rem = 0`** (preserving `fs'.owed_fees` for protocol `CollectFees(ClaimUnderlying)` sweep), and (c) apply the re-entry HWM ratchet `(fs'.hwm_num, fs'.hwm_den) = (E_post + V_a, S_post + V_s)` **ONLY** when $S_0 == 0 \land S_{\text{post}} > 0 \land \text{ep.locked\_epoch\_y} == V_s$ (preventing 2x HWM corruption when redemptions drain to $0$ before deposits in the same `Ready` epoch).
   - Every deposit and redemption in every draining batch prices strictly against `(X, Y) = (ep.locked_epoch_x, ep.locked_epoch_y)` (zero inter-batch price drift, zero rounding deadlock).
   - Current pre-batch holder equity for `max_backing` and post-batch solvency (`E_post > 0 || (E_post == 0 && S_post == 0)`) is $E_{\text{pre}} = \text{state.idle\_assets} + \text{deployed}_0 - \text{liabilities}_0 - \text{owed\_fees}_0$ (where `deployed_0 = ms.deployed_value`, `liabilities_0 = ms.liabilities` when `state.managed == Some(ms)` else `0`, and `owed_fees_0 = fs.owed_fees` when `state.fees == Some(fs)` else `0`), while `state.managed` (`ms.nav_anchor_num`, `ms.nav_anchor_den`, `ms.deployed_value`, `ms.liabilities`, `ms.strategy_nonce`, `ms.position_slots`) and `(ep.locked_epoch_x, ep.locked_epoch_y)` remain strictly unchanged across all draining batches.
3. **Deposits ($i \in D$):** Settled at 100% full fill (`filled_i = offered_i`, `rem_i = 0`, `entry.remainder_output == None`).
4. **Redemptions ($j \in W$):** Settled using the exact Sybil-proof pro-rata, floor-down capping, and remainder rules in §7.4.
5. **Epoch Counter & Liquidity Updates:**
   - $\text{ep.settled\_deposits}' = \text{ep.settled\_deposits} + \sum_{i \in D} \text{offered}_i \le \text{ep.total\_sealed\_deposits}$
   - $\text{ep.settled\_redemptions}' = \text{ep.settled\_redemptions} + \sum_{j \in W} \text{offered}_j \le \text{ep.total\_sealed\_redemptions}$
   - Require $A_{\text{net,out}} \le \text{ep.realized\_exit\_liquidity}$ and update:
     $$\text{ep.realized\_exit\_liquidity}' = \text{ep.realized\_exit\_liquidity} - A_{\text{net,out}}$$

### 7.4 Exact Pro-Rata Math, Sybil-Proof Floor-Down Capping & Anti-Griefing Remainder Rules

For every redemption $j \in W$ with `offered_j = body.offered`, `min_out_j = body.minimum_output`, and dust floor $D_{\min} = \text{terms.min\_partial\_remainder}$:

$$\text{filled}^{\text{raw}}_j = \left\lfloor \frac{\text{offered}_j \cdot \text{ep.fill\_numerator}}{\text{ep.fill\_denominator}} \right\rfloor, \qquad \text{rem}^{\text{raw}}_j = \text{offered}_j - \text{filled}^{\text{raw}}_j$$

#### Case 1 — Full Fill ($\text{rem}^{\text{raw}}_j = 0$, e.g. `fill_numerator == fill_denominator`)
- $\text{filled}_j = \text{offered}_j$, $\text{rem}_j = 0$.
- `entry.remainder_output` MUST be `None`.
- $\text{min\_out\_req}_j = \text{min\_out}_j$, $\text{settler\_fee\_earned}_j = \text{body.settler\_fee}$, $P_{\text{ada},j} = \text{body.carry\_lovelace} + V_{e,j}(\text{ADA}) + \text{entry.topup\_lovelace}$ (per §4.6).

#### Case 2 — Partial Fill ($\text{rem}^{\text{raw}}_j > 0$, so `fill_numerator < fill_denominator`)
- **Opt-In Gate:** Require `body.allow_partial_fill == True`. Requests with `allow_partial_fill == False` MUST NOT be partially filled (settler skips them; they remain intact for a full-fill epoch or §3 recovery).
- **Sybil-Proof Dust-Floor Rule ($D_{\min} = \text{terms.min\_partial\_remainder}$):**
  - **Subcase 2a ($0 < \text{rem}^{\text{raw}}_j < D_{\min}$ — Floor-Down Capping, Zero Sybil Promotion!):**
    `batch_logic` **MUST NEVER** round up a partial fill to 100% (which would enable Sybil splitting to jump the liquidity queue) and **MUST NEVER** emit a remainder $< D_{\min}$. Instead:
    1. **If $\text{offered}_j > D_{\min}$:** Cap the fill **down** so the remainder equals exactly $D_{\min}$:
       $$\text{filled}_j = \text{offered}_j - D_{\min}, \qquad \text{rem}_j = D_{\min}$$
       (Note $\text{filled}_j \ge 1$ and $\text{filled}_j < \text{filled}^{\text{raw}}_j$ strictly!) Proceed with the valid pro-rata split below.
    2. **If $\text{offered}_j \le D_{\min}$:** Partial fill MUST be **rejected** (settler skips request $j$; it stays intact for a full-fill epoch or §3 recovery).
  - **Subcase 2b ($\text{rem}^{\text{raw}}_j \ge D_{\min}$ — Standard Pro-Rata Split):**
    Require $\text{filled}_j = \text{filled}^{\text{raw}}_j \ge 1$ and $\text{rem}_j = \text{rem}^{\text{raw}}_j \ge D_{\min}$.

  **Sybil Resistance & Budget Solvency Proof:** In all subcases, $\text{filled}_j \le \text{filled}^{\text{raw}}_j = \lfloor \text{offered}_j \cdot \text{fill\_num} / \text{fill\_den} \rfloor$, so across all redeemers:
  $$\sum_{j} \text{filled}_j \le \sum_{j} \left\lfloor \frac{\text{offered}_j \cdot \text{fill\_num}}{\text{fill\_den}} \right\rfloor \le \left\lfloor \frac{\left(\sum_j \text{offered}_j\right) \cdot \text{fill\_num}}{\text{fill\_den}} \right\rfloor \le S_{\text{fill,max}}$$
  Splitting a large redemption into many smaller requests can only weakly *decrease* total filled shares and can never exhaust `realized_exit_liquidity`.

- **Split Accounting & Continuation Remainder UTxO (Both Subcase 2a with $\text{offered}_j > D_{\min}$ and Subcase 2b):**
  - **Exact Complementary Slippage Split:**
    $$\text{min\_out\_req}_j = \left\lceil \frac{\text{min\_out}_j \cdot \text{filled}_j}{\text{offered}_j} \right\rceil, \qquad \text{min\_out\_rem}_j = \max\!\left(1,\; \left\lfloor \frac{\text{min\_out}_j \cdot \text{rem}_j}{\text{offered}_j} \right\rfloor\right)$$
    Require $a_{\text{net},j} \ge \text{min\_out\_req}_j \ge 1$.
  - **Pro-Rata Settler Fee Split (Zero Overcharge Invariant):**
    $$\text{settler\_fee\_rem}_j = \left\lfloor \frac{\text{body.settler\_fee} \cdot \text{rem}_j}{\text{offered}_j} \right\rfloor, \qquad \text{settler\_fee\_earned}_j = \text{body.settler\_fee} - \text{settler\_fee\_rem}_j$$
  - **Continuation Remainder UTxO (`entry.remainder_output == Some(rem_ix)`):**
    - `rem_ix` MUST be disjoint from all other tracked outputs.
    - `rem_out = tx.outputs[rem_ix]` MUST have payment credential `Script(modules.request_guard)`.
    - `rem_out` MUST carry inline `RequestDatum` (Tag `2` / `#6.123`) with:
      - `magic = MAGIC`, `wire_version = 3`
      - **`recovery = original.recovery` verbatim** (preserving `vault_id`, `controller`, `refund_address`, and original `deadline_posix_ms` unchanged!)
      - `economic_body` decoded as `RequestBody`:
        - `config_version = body.config_version`
        - `kind = RedeemExactShares (1)`
        - `offered = rem_j` ($\ge D_{\min}$)
        - `minimum_output = min_out_rem_j`
        - `receiver = body.receiver`
        - `delivery_mode = body.delivery_mode`
        - `carry_lovelace = carry_rem_j` (subject to the Anti-Griefing Carry Split Rule below)
        - `settler_fee = settler_fee_rem_j`
        - `allow_partial_fill = True`
        - **`epoch_id = Some(ep.epoch_id + 1)`** *(Prevents re-settling inside `ep.epoch_id`, while `ep.epoch_id' >= req_ep` guarantees it is eligible in `ep.epoch_id + 1` and any subsequent epoch!)*
  - **Anti-Griefing `carry_lovelace` & Physical Value Split Rule:**
    Let `carry_rem_j` be the `carry_lovelace` field in `rem_out`'s `RequestBody`, `carry_out_j` be the non-escrow carry lovelace portion allocated to the delivery output (`output_index`), $V_{e,j}(\text{ADA})$ be the spent companion `RequestEscrowDatum` UTxO's ADA (`0` for non-CIP-113 shares), and $V_{e,\text{rem},j}(\text{ADA})$ be the remainder companion escrow UTxO's ADA (`0` for non-CIP-113 shares) with $V_{e,\text{out},j}(\text{ADA}) = V_{e,j}(\text{ADA}) - V_{e,\text{rem},j}(\text{ADA})$ (or equivalently pooling top-up into the unified carry pool $P_{\text{ada},j} = \text{carry\_out}_j + V_{e,\text{out},j}(\text{ADA})$). `batch_logic` MUST enforce:
    $$\text{carry\_rem}_j \ge \left\lfloor \frac{\text{body.carry\_lovelace} \cdot \text{rem}_j}{\text{offered}_j} \right\rfloor$$
    $$\underbrace{\text{carry\_out}_j + V_{e,\text{out},j}(\text{ADA})}_{P_{\text{ada},j}} + \text{carry\_rem}_j + V_{e,\text{rem},j}(\text{ADA}) = \text{body.carry\_lovelace} + V_{e,j}(\text{ADA}) + \text{entry.topup\_lovelace}, \qquad P_{\text{ada},j} \ge 0$$
    *(Prevents `carry_rem_j = 0` griefing where a malicious settler strips the remainder UTxO of carry ADA while conserving 100% of carry + companion escrow ADA into `P_ada_j` per §4.6!)*
    - **Standard Shares (`Cip68Default`):** $V_{e,j}(\text{ADA}) = V_{e,\text{out},j}(\text{ADA}) = V_{e,\text{rem},j}(\text{ADA}) = 0$, $P_{\text{ada},j} = \text{carry\_out}_j$, and exact physical value on `rem_out`:
      $$V_{\text{rem}}(P_{\text{sh}}, N_{\text{sh}}) = \text{rem}_j, \qquad V_{\text{rem}}(\text{ADA}) = \text{carry\_rem}_j + \text{settler\_fee\_rem}_j$$
      with zero other tokens.
    - **CIP-113 Shares (`Cip113Programmable(sp)`):** `rem_out` at `Script(modules.request_guard)` carries `RequestDatum` and exact $V_{\text{rem}}(\text{ADA}) = \text{carry\_rem}_j + \text{settler\_fee\_rem}_j$ (zero non-ADA tokens), paired with a disjoint companion CIP-113 escrow output at `Address(Script(sp.protocol.programmable_logic_base), Some(Inline(Script(modules.request_guard))))` holding exact `rem_j` of `(sp.share_policy, N_sh)` (zero other non-ADA tokens) and $V_{e,\text{rem},j}(\text{ADA})$, carrying inline **`RequestEscrowDatum` (Tag `6` / `#6.127`)** with `pair_output_index = rem_ix` and `recovery = original.recovery` verbatim!

---

## 8. Normative Conformance & Rejection Summary

Every compliant CVS-3 implementation (validators, `@cvs/tx` builders, `@cvs/keeper`, and conformance test suites) MUST enforce the following mandatory rejection rules:

| Module | Mandatory Rejection Conditions |
|---|---|
| **`request_guard`** (`spend` + `withdraw` + `publish`) | `DelegateToLogic(h)` without matching `(recovery.vault_id, "CONFIG")` strictly in `tx.reference_inputs` (rejecting Conway PV10 overlap with `tx.inputs`), OR `config.modules.request_guard != own_hash`, OR `config.modules.batch_logic != Some(h)` (`batch_logic` on Tier-1 vaults; `epoch_batch_logic` on Tier-2 vaults), OR `tx.redeemers[Withdraw(Script(h))][2] != recovery.vault_id`; decoding `economic_body` on `CancelRequest`/`ExpiryRefund`; requiring finite validity interval on `CancelRequest`; `ExpiryRefund` with `tx_lower < deadline_posix_ms` or missing `tx_lower`; mixing `DelegateToLogic` and recovery spends; duplicate `refund_output`; missing **`InlineDatum(own_out_ref)`** on refund output; missing componentwise $V_{\text{out}} \ge V_{\text{in}}$ (combined with companion escrow for CIP-113); wrong `refund_address`; in `request_guard.withdraw(RequestWithdrawRedeemer)`, ANY PLB input carrying `Some(Inline(Script(own_hash)))` missing valid `RequestEscrowDatum` (Tag `6`), failing both paired (`e.out_ref.tx_id == req.out_ref.tx_id && e.pair_output_index == req.out_ref.output_index`) and standalone (`e.recovery` + `InlineDatum(e.out_ref)`) recovery under `RecoveryConservation (0)`, or failing 1-to-1 pairing with validated batch entries under `SettlementConservation(h) (1)`; any certifying action (`publish` must return `False`). |
| **`batch_logic` (Tier 1) & `epoch_batch_logic` (Tier 2, `14,992 B`)** (`withdraw` + `publish`) | Non-canonical or duplicate `entries` `OutRef` order; unindexed `request_guard` inputs; pairwise colliding outputs; `tx_upper > deadline_posix_ms` or `deadline_posix_ms > tx_lower + max_request_ttl_ms`; `management_bps > 0` with `tx_upper - tx_lower > max_tx_validity_ms`; unauthorized settler; active un-expired `state.pause` flag or failing to auto-clear expired `state.pause = Some(p)` to `state'.pause = None`; deposits in `Impaired`/`Closing`; any batch in `Insolvent` or `Closing(_, True)`; charging `exit_bps > 0` or enforcing `tx_upper <= close_after` in `Closing(_, False)`; double-subtracting `ms.liabilities` in Mode 2; breaching the true per-share virtual NAV `max_nav_deviation_bps` circuit breaker against `(ms.nav_anchor_num, ms.nav_anchor_den)` or mutating `state.managed` (`ms.nav_anchor_num`/`ms.nav_anchor_den`/`ms.deployed_value`/`ms.liabilities`/`ms.strategy_nonce`/`ms.position_slots`); deviating from `CVS-CORE §5.1` unified `owed_fees` accrual (`state.fees = None` fast-path skip; or on `Some(fs)`: `fs.owed_fees`, `fs.fee_mgmt_rem`, hyperbolic cap, $\Pi \le E_1$ cap, virtual-offset HWM, adding $F_{\text{in}} + F_{\text{out}}$ into `fs'.owed_fees`, resetting `fs'.fee_mgmt_rem = 0` while preserving `fs'.owed_fees` on `S_post == 0`, re-entry ratchet to `(E_post + V_a, S_post + V_s)` gated on `ep.locked_epoch_y == V_s` in Tier-2 `Ready`); minting fee shares or emitting a user `fee_output`; `idle_assets_post != state.idle_assets + G_in - A_net_out` or `E_post != E_pre + A_net_in - G_out`; $S_{\text{in}} > S_{\text{pre}}$; $\text{idle\_assets}_{\text{post}} < 0$; violating **`E_post > 0 \|\| (E_post == 0 && S_post == 0)`** or `UQty` upper bounds ($> 2^{128}-1$); $E_{\text{post}} > \text{cap}$ when $D \neq \emptyset$; violating `without_underlying_and_ada(V_state') == without_underlying_and_ada(V_state)`; violating unified carry-ADA conservation `P_ada` or omitting canonical `ClaimEscrowDatum` (Tag `7` / `#6.1280`) on CIP-113 `FundedClaim`; minting CIP-113 shares under `vault_id` or invoking `transfer_validator` instead of `issuance_logic` on mint/burn; `tx.mint` delta != $S_{\text{out}} - S_{\text{in}}$, invoking mint policy when $\Delta S = 0$, or omitting it when $\Delta S \neq 0$; missing **`InlineDatum(entry.request_ref)`** on `DirectDelivery`; `settler_reward_output` rejecting valid Base addresses; Tier 1 (`batch_logic`) `state.epoch != None`, `remainder_output != None`, `epoch_id != None`, or `allow_partial_fill == True`. |
| **`claim_script`** (merged `spend` + `withdraw` + `publish`) | `spend` accepting any `logic_script != own_hash` or missing `Withdraw(Script(own_hash))`; `len(entries) == 0` or `> 32`; non-canonical `claim_ref` order; unindexed `Script(own_hash)` inputs; ANY unmatched PLB input carrying `Some(Inline(Script(own_hash)))` or missing valid `ClaimEscrowDatum` (Tag `7` / `#6.1280`) pairing via `e.out_ref.tx_id == c.out_ref.tx_id && e.claim_output_index == c.out_ref.output_index && e.request_ref == claim.request_ref`; delivering any `ClaimDatum` with `V_claim(claim.asset) < claim.economic_quantity` without spending its unique paired `ClaimEscrowDatum` input `e_c` (anti-orphaning); colliding `receiver_output`; wrong `claim.receiver`; missing **`InlineDatum(entry.claim_ref)`** on `receiver_output`; failing componentwise $V_{\text{out}} \ge V_{\text{claim}} + V_{\text{esc}}$ (+ `topup_lovelace` on ADA); any certifying action (`publish` must return `False`). |
| **`epoch_logic` & `epoch_batch_logic`** (`withdraw` + `publish`) | Enabling `epoch_logic == Some(_)` with `OpenAnySettler` or `epoch_drain_timeout_ms == 0`; non-empty `tx.mint[vault_id]` (or `tx.mint[share_policy]`) on **ANY** of the 5 `epoch_action` variants (`0..4`: `SealEpoch`, `BeginRealizing`, `LockEpochReady`, `CompleteEpoch`, `AbortEpoch`); violating Tier-1 receipt conservation or failing to auto-clear expired `state.pause = Some(p)` to `state'.pause = None`; `SealEpoch` with `sealed_deposits + sealed_redemptions == 0` or `sealed_redemptions > economic_supply`; `LockEpochReady` permitting `ep.total_sealed_deposits > 0` when `state.health == Impaired`, violating `X_lock <= U && Y_lock <= U`, failing to update `(ms'.nav_anchor_num, ms'.nav_anchor_den) = (E_pre + V_a, S_pre + V_s)` inside `state'.managed`, violating `S_fill_max >= 1`, `owed_fees_post + exit_liquidity <= state.idle_assets`, `owed_fees_post + g <= state.idle_assets`, `exit_liquidity <= E_pre`, `exit_liquidity < E_pre \|\| full_drain_ok`, or `g < E_pre \|\| (g == E_pre && full_drain_ok)` (where `full_drain_ok` requires `total_sealed_redemptions == S_pre`, `fill_num == fill_den`, `effective_exit_bps == 0`, `floor((S_pre - 1) * X_lock / Y_lock) < E_pre`), skipping management/performance fee accrual into `fs'.owed_fees`, omitting `ms.strategy_nonce` in Mode 3 `EpochAttested`, rejecting valid Mode 1 `OnChainSnapshot` when `ms.position_slots != []`, or underfunding `exit_liquidity` below net payout floor $g - \text{feeTotal}(g, b_{\text{out}})$; `epoch_batch_logic` re-accruing management/performance fees, omitting $F_{\text{in}} + F_{\text{out}}$ from `fs'.owed_fees`, ignoring `(locked_epoch_x, locked_epoch_y)`, or exceeding `ep.realized_exit_liquidity` with $A_{\text{net,out}}$ in `Ready`; accepting `body.epoch_id == None` or `ep.epoch_id < req_ep` in Tier 2; Sybil round-up promotion when $0 < \text{rem}^{\text{raw}}_j < D_{\min}$ instead of floor-down capping (`filled_j = offered_j - D_min` if `offered_j > D_min`, else skip); `carry_rem_j < floor(carry_lovelace * rem_j / offered_j)`; remainder mutating `RecoveryHeader`, omitting `RequestEscrowDatum` (Tag `6`) for CIP-113 shares, or setting `epoch_id != Some(ep.epoch_id + 1)`; `CompleteEpoch` before full drain (unless `manager`/`admin` at `ready_at + epoch_drain_timeout_ms`, or permissionless at `sealed_at + max_request_ttl_ms`); `AbortEpoch` outside `Sealed\|Realizing` or unauthorized prior to `Insolvent` / `Closing(_, True)` / `sealed_at + max_request_ttl_ms`. |
