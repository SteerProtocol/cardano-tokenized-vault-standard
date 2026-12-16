---
title: "The Cardano Vault Standard (CVS-1, CVS-2, and CVS-3)"
shorttitle: "CVS"
subtitle: "A Unified Standard for Synchronous, Asynchronous, Epoch-Based, and Managed Tokenized Vaults on Cardano"
version: "Draft 3.4 (CVS-WIRE-3)"
date: "December 2026"
authors: "Steer Protocol"
lang: en-US
---

# Abstract

A tokenized vault pools deposits of a single asset behind a fungible share token. As the vault earns yield or absorbs losses, the value of each share moves automatically with the pool's net equity. On Ethereum, standards like ERC-4626 and ERC-7540 turned vaults into universal building blocks that wallets, lending markets, and institutional funds can integrate once and reuse everywhere.

Cardano cannot copy those contracts directly. In Cardano's Extended UTxO (eUTxO) ledger, smart contracts cannot exceed a 16,384-byte transaction size ceiling when published as reference scripts, concurrent users spending the same vault UTxO collide in the same block, and wallets must verify explicit inputs, outputs, mints, and withdrawals before signing.

This paper introduces the **Cardano Vault Standard (CVS)**: one cohesive Plutus V3 standard uniting three composable profiles on a single wire format (`CVS-WIRE-3`):

- **CVS-1 (Synchronous Vaults):** Instant single-transaction deposits and redemptions for liquid pools, bringing ERC-4626 semantics natively to Cardano.
- **CVS-2 (Asynchronous Queues and Pro-Rata Epochs):** Contention-free request queues, single-price batch settlement, unconditional user recovery, and fair partial-fill epochs for high-traffic or illiquid strategies (Cardano's equivalent of ERC-7540).
- **CVS-3 (Managed Strategies and Unified Valuation):** Controlled capital deployment into external DeFi protocols, pluggable on-chain and pull-oracle pricing, circuit breakers, and single-transaction Vault-of-Vaults composition.

Across all three profiles, CVS supports native CIP-68 shares, regulated CIP-113 programmable assets, native ADA staking, unified management and high-water-mark performance fees, and a 13-check pre-signing wallet verifier. All core modules and two reference protocol adapters (Liqwid V2 and SundaeSwap V4) compile under Plutus V3 below Cardano's 16 KB script ceiling and are benchmarked directly against Cardano mainnet execution budgets.

# 1. Why Cardano needs a native vault standard

## 1.1 What a tokenized vault does

Think of a tokenized vault like an on-chain exchange-traded fund (ETF). Suppose Alice deposits 100 USDM into a lending vault and receives 100 vault share tokens. Over the next quarter, the vault lends that USDM out and earns 10 USDM in interest. Alice still holds the same 100 share tokens, but when she redeems them, she receives her proportional slice of the larger pool.

Because the share token is a standard Cardano native asset, any wallet can display it, any decentralized exchange can trade it, and any lending protocol can accept it as collateral. Without a shared vault standard, however, every protocol invents its own datum layout, fee rules, redemption queues, and safety assumptions. Integrators have to write custom code for each vault, and auditors have to re-verify basic accounting invariants from scratch every time.

CVS establishes one shared accounting, custody, and verification boundary so wallets, aggregators, institutional issuers, and auditors can treat every compliant Cardano vault through a single predictable model.

## 1.2 Why account-based vault designs break on Cardano

Trying to translate an Ethereum vault contract line-for-line onto Cardano runs into three structural obstacles:

1. **The 16 KB script ceiling.** Cardano caps any single transaction at 16,384 bytes. Packing synchronous deposits, asynchronous batching, epoch accounting, strategy management, timelocked governance, and emergency wind-down into one monolithic Plutus script produces a binary too large to publish on-chain as a **reference script** (a script stored once inside a UTxO so later transactions can execute it by reference without re-uploading its bytecode).
2. **Single-UTxO contention.** On Ethereum, dozens of users can deposit into one vault contract in the same block. On Cardano, a vault's live state lives in a single UTxO that can only be spent once per block. Without a separate request queue, popular vaults stall under concurrent traffic.
3. **Blind signing and stale quotes.** Because eUTxO transactions specify exact inputs and outputs ahead of time, a quote fetched from a web server can go stale before the user signs, and a compromised frontend could hide unexpected token drains or governance actions inside a complex transaction unless the wallet independently inspects the raw transaction bytes.

CVS solves all three problems using Cardano's native strengths: thin UTxO guards paired with shared global logic scripts, contention-free request queues with guaranteed user recovery, optimistic state checks on every quote, and deterministic client-side verification before a wallet ever signs.

## 1.3 Three profiles, one unified standard: CVS-1, CVS-2, and CVS-3

Different financial products have different operational needs. A simple stablecoin reserve needs instant atomic swaps. A popular retail yield vault needs to absorb hundreds of deposits in the same minute without contention. An institutional credit fund needs weekly settlement epochs, external portfolio valuation, and regulatory transfer controls.

Rather than forcing every vault into the heaviest design, CVS organizes capabilities into three progressive profiles that share the exact same vault identity, datum structure, token rules, fee engine, and wallet verification boundary (Table 1).

| Profile | Best Suited For | How Users Enter and Exit | Key Guarantees |
| :--- | :--- | :--- | :--- |
| **CVS-1** *(Synchronous)* | Liquid reserves, simple yield pools, low-contention vaults | Single atomic transaction directly against the vault state (ERC-4626 style) | Virtual-offset anti-inflation math, directional rounding, unified fees, CIP-68 & CIP-113 shares, ADA staking |
| **CVS-2** *(Async & Epochs)* | High-traffic vaults, illiquid credit, RWAs, multi-hop strategies | Submit independent request UTxOs in parallel; settle in single-price batches or pro-rata epochs (ERC-7540 style) | Zero-MEV single-snapshot pricing, intra-batch netting, insulated claim tickets, unconditional user recovery, Sybil-proof partial fills |
| **CVS-3** *(Managed & Valuation)* | Active DeFi strategies, lending/AMM allocators, Vault-of-Vaults | Layers on top of CVS-1, CVS-2, or hybrid vaults while capital deploys to external venues | Hybrid custody, strategy nonce replay protection, allowlisted adapters, virtual NAV circuit breaker, 3-mode Valuation v2 |

*Table 1: The three composable profiles unified under the Cardano Vault Standard.*

Vault creators mix and match these profiles freely without changing standards. A vault can run pure **CVS-1** (instant in and out), pure **CVS-2** (queued in and out), a **hybrid** mode (for example, instant deposits with queued redemptions), or layer **CVS-3** managed strategy custody on top of any of those configurations. Table 2 shows how four common institutional and DeFi products map directly onto these building blocks.

| Vault Archetype | CVS Profile | Custody & Shares | Valuation & Settlement |
| :--- | :--- | :--- | :--- |
| **Liquid Retail Lending** *(e.g., Liqwid V2)* | Hybrid CVS-1/2 + CVS-3 | Tier-1 `qToken` receipts; CIP-68 shares | Mode 1 on-chain lending oracle; instant sync entry or Tier-1 async batches |
| **Regulated Institutional RWA / Treasury** | CVS-2 Tier-2 + CVS-3 | Off-chain custody; CIP-113 shares (allowlist & freeze) | Mode 3 epoch-attested committee NAV; weekly pro-rata epochs with funded claims |
| **Active DeFi AMM Strategy** *(e.g., SundaeSwap V4)* | CVS-2 Tier-1 + CVS-3 | Tier-2 Slot Beacon orders; CIP-68 shares | Mode 1 CLMM on-chain valuator; permissionless overdue unwinds |
| **Composable Vault-of-Vaults** | CVS-1 or CVS-2 + CVS-3 | Tier-1 child vault shares; CIP-68 or CIP-113 | Mode 1 atomic child-vault pricer (zero oracle committees, zero child contention) |

*Table 2: Four real-world vault archetypes mapped onto CVS profiles.*

## 1.4 Actors and trust boundaries

In any pooled investment product, the most important question is not what happens when everything works, but what happens when an operator disappears, an oracle malfunctions, or a key is compromised. CVS separates operational duties from user custody so no single actor can steal funds or trap withdrawals indefinitely (Table 3).

| Actor | Role in the Protocol | What Happens If They Turn Malicious or Go Offline |
| :--- | :--- | :--- |
| **Depositor / Shareholder** | Deposits underlying assets, holds fungible vault shares, redeems or submits async requests | Cannot inflate share price or dilute other holders; cannot extract extra liquidity by splitting redemptions across many UTxOs |
| **Request Controller** | User (or delegated agent) authorized to cancel a pending async request before settlement | Refunds route strictly to the immutable refund address set at creation; if the controller goes offline, anyone can trigger a full refund once the deadline passes |
| **Settler / Keeper** | Off-chain bot that clears async batches, delivers claims, and runs routine maintenance | Cannot alter share prices (fixed single snapshot), cannot divert payouts (unique output tagging), and cannot trap funds (users can always cancel or expire-refund) |
| **Strategy Manager (Curator)** | Deploys vault capital into allowlisted DeFi protocols and harvests yield | Restricted to pre-approved adapter scripts; cannot fabricate profit or bypass the NAV circuit breaker; if offline, overdue external positions can be unwound permissionlessly |
| **Valuation Committee** | Threshold Ed25519 signers attesting off-chain or multi-venue asset values | Bounded per update by the circuit breaker (which halts new deposits if NAV jumps abnormally); signatures cannot be replayed across networks or after capital moves |
| **Vault Admin** | Proposes configuration updates, sets temporary pauses, manages recovery and closure | Cannot alter 12 permanently locked trust anchors (such as underlying asset, share rules, or virtual offsets); cannot pause past a hard maximum duration; upgrades expose a public timelock so users can exit first |
| **Indexer / Frontend** | Serves vault state, quotes, and transaction payloads to wallets | Zero custody authority; clients cross-check every quote with local math and audit the raw transaction bytes through the 13-check pre-signing verifier |

*Table 3: Protocol actors, responsibilities, and worst-case blast radius.*

# 2. How a CVS vault works under the hood

## 2.1 Modular architecture: thin guards and shared logic

To stay below Cardano's 16,384-byte transaction limit while supporting rich vault features, CVS splits on-chain validation into **thin UTxO guards** and **shared global logic modules** using Plutus V3's **withdraw-zero** pattern (a Cardano technique that invokes a heavy validation script once per transaction via a zero-ADA staking withdrawal instead of repeating its logic on every spent input).

Here is the intuition. Imagine a bank vault door with a very simple lock: the door does not contain the entire accounting rulebook. Instead, when someone tries to open the door, the lock checks that the vault's authentic badge is present and that the approved accounting department signed off on the transaction. On Cardano, the thin **State Guard** (just 2,146 bytes) locks the vault's state UTxO and checks that one of the vault's approved global logic modules executed in the same transaction via a zero-value stake withdrawal.

Because the heavy accounting logic lives in shared, unparameterized global scripts published once as reference scripts on Cardano, every vault on the network reuses the same audited bytecode without paying per-vault deployment overhead. Of the 18 core scripts, 11 global withdraw-zero scripts are registered once on-chain at a 2 ADA refundable stake deposit each (22 ADA total across the entire network, amortized over every vault). Each global logic script permanently forbids stake delegation or deregistration, preventing two attacks: deregistration denial-of-service, and reward poisoning (Cardano requires withdrawing a stake credential's full reward balance, so even 1 lovelace of accrued staking rewards would permanently break a zero-value withdrawal check).

Because one shared logic script serves thousands of independent vaults, checking merely that the script ran in the transaction is not enough. CVS enforces four structural guard invariants across every spend:

1. **Badge before datum:** Before reading any datum fields, every guard authenticates the vault's unique singleton State or Configuration NFT, so decoy UTxOs parked at global script addresses are ignored.
2. **One-to-one guard-to-redeemer binding:** Each spend guard reads the executing logic module's transaction redeemer directly and binds it one-to-one to the exact vault identity and spent input UTxO. An attacker cannot trigger a shared logic script legitimately for a dummy vault while spending a victim vault's UTxOs in the same transaction.
3. **Zero-mint guard on non-supply actions:** Because share minting delegates to transactions that spend the live vault state, every non-supply transition (such as pauses, strategy allocations, fee sweeps in cash, or configuration upgrades) explicitly requires zero share minting or burning under both default and regulated share policies.
4. **Conway reference-vs-spend mutual exclusion:** In Cardano's Conway era (Protocol Version 10), a transaction can list the same UTxO as both a spent input and a read-only **reference input** (a UTxO inspected without consuming it). Every CVS guard enforces strict mutual exclusion on the vault's Configuration Beacon: routine deposits, batches, and admin actions require it strictly as a read-only reference input, while spending it unlocks only the dedicated lifecycle upgrade and closure module.

Across the entire core standard, 18 modular Plutus V3 scripts divide into four layers:

1. **Three thin spend guards** that lock vault state, share metadata, and curated factory registries.
2. **Three multi-purpose guards** that govern vault configuration and genesis, asynchronous request queues and user recovery, and batched multi-vault claim delivery.
3. **Eight global logic and valuation modules** handling synchronous swaps (CVS-1), Tier-1 async batching and Tier-2 pro-rata epochs (CVS-2), managed strategy actions and Vault-of-Vaults pricing (CVS-3), runtime administration, and timelocked lifecycle upgrades.
4. **Four lightweight templates** parameterized per vault or curator for unique identity minting, programmable share issuance, pull-oracle committees, and curated factories.

Every single core validator compiles below 15,500 bytes with traces silenced, leaving clean single-transaction headroom to publish each one on Cardano mainnet.

![How CVS breaks the 16 KB limit: thin UTxO guards delegate accounting to shared global logic modules published once on Cardano, while one-shot genesis derives a unique vault identity with zero circular hashes.](figures/svg/fig01-topology-genesis.svg)

## 2.2 Permanent identity, genesis, and curated factories

Every CVS vault receives a globally unique 28-byte **Vault ID** derived from spending a single-use genesis UTxO. Because a UTxO can only be spent once on the Cardano ledger, no one can ever forge a second vault with the same identity.

In one atomic genesis transaction, the vault mints two permanent singleton beacons: a **Configuration Beacon** (locked at the configuration guard) and a **State Beacon** (locked at the state guard), plus a reference metadata NFT for default shares. Zero share tokens are minted at genesis, so every vault starts with zero supply.

Institutional curators and platforms can also deploy an optional **Factory Registry**. When a vault launches through a factory, the factory reads its approved module registry strictly as a reference input (causing zero contention even if hundreds of vaults deploy simultaneously) and stamps an authentic factory beacon directly onto the vault's configuration UTxO. Wallets and aggregators distinguish three launch tiers in a single lookup: **curated factory** vaults (where a verified deployer pins audited module and adapter templates), **open factory** vaults (permissionless launches sharing a registry), and **standalone** vaults deployed independently without any factory.

Because CVS is a public protocol rather than a hosted platform, vault creators retain full sovereignty over their compliance rules, oracles, and infrastructure (Table 4).

| Layer | Standardized by CVS (Shared Across All Vaults) | Controlled by Vault Creator / Curator |
| :--- | :--- | :--- |
| **Accounting & Math** | Virtual-offset share math, directional rounding, 128-bit integer bounds, unified fee accrual | Underlying asset, virtual offsets, fee rates (within protocol ceilings), backing caps |
| **Vault Deployment** | One-shot Vault ID, singleton State and Config beacons, global withdraw-zero modules | Curated factory, open factory, or standalone launch; admin, pause, and manager roles |
| **Compliance & Shares** | CIP-68 metadata locks, CIP-113 companion custody and dual-escrow enforcement | Choice of CIP-68 vs. CIP-113; custom KYC, allowlist, freeze, or transfer-restriction logic |
| **Strategies & Pricing** | Strategy nonce, Tier-1/Tier-2 custody rules, Valuation v2 envelope, NAV circuit breaker | Allowlisted strategy adapters, M-of-N oracle committee keys, Mode 1/2/3 valuation choice |
| **Off-Chain Stack** | OpenAPI 3.1 contract, 13-check Conway CBOR pre-signing verifier, client quote math | Self-hosted or third-party indexer, open settler market vs. curator-subsidized keepers |

*Table 4: Separation of protocol invariants standardized by CVS versus operational choices controlled by vault creators.*

## 2.3 Compact on-chain state and flexible authorization

A vault's live state stores its core accounting balances (liquid cash on the vault, circulating share supply, health status, and **min-ADA** reserve, the refundable ADA deposit Cardano requires every UTxO to carry based on its byte size) alongside four optional feature blocks: temporary pauses, continuous fees, managed strategy state, and pro-rata epoch state. A simple direct-custody vault with zero fees leaves all four optional blocks empty, paying zero extra datum bytes or execution cost for features it does not turn on.

Every privileged role in CVS (admin, strategy manager, pause authority, metadata authority, settlers, and request controllers) uses a generalized role model supporting three credential types: a standard wallet key, a script withdrawal (for multisigs, DAOs, or timelock contracts), or a transferable capability NFT.

Because the vault's state lives at a standard Plutus V3 address with an optional stake credential, idle ADA held inside a vault can be delegated to a Cardano stake pool. Staking reward routing differs by custody model:

- **Direct Custody vaults** delegate idle ADA to an external reward credential (such as a treasury or foundation account), leaving vault share accounting untouched.
- **Managed vaults** can route staking rewards back into vault equity through a staking adapter's harvest action so accrued ADA yield compounds directly for shareholders.

Under Cardano's Conway governance rules, withdrawing accrued staking rewards requires the stake credential to be delegated to a Delegated Representative (DRep); vaults that do not participate in on-chain governance simply delegate to Cardano's built-in `AlwaysAbstain` option so reward withdrawals stay unblocked.

## 2.4 Cardano-native shares and regulated CIP-113 assets

CVS supports Cardano's native token standards out of the box without forcing wrappers:

- **CIP-68 default shares:** Standard vault shares follow Cardano's CIP-68 metadata model, pairing a fungible user share token with an on-chain reference NFT holding display metadata (name, ticker, description, logo). Six core identity fields, including **token decimals**, vault ID, and underlying asset identity, are permanently locked at genesis so no operator can ever spoof decimals in user wallets after launch. Optional CIP-25 v2 transaction metadata is supported for legacy explorers.
- **CIP-113 programmable assets:** Regulated stablecoins, tokenized treasuries, and permissioned institutional shares on Cardano enforce transfer rules (such as allowlists or freeze controls) by keeping tokens locked inside a shared programmable-logic script. CVS supports CIP-113 on the underlying asset, on the vault share token, or on both at once.

To keep core vault beacons clean while honoring CIP-113 rules, CVS uses **companion custody** and **dual escrow**:

1. **Companion custody for regulated underlying assets:** The vault's state beacon stays at the standard state guard, while the regulated underlying tokens sit in a dedicated companion UTxO staked to the vault's identity policy. Every state update verifies that the net token change in companion custody matches the vault's accounting change to the base unit.
2. **Policy separation for programmable shares:** Regulated share tokens are minted under their own CIP-113 issuance policy linked back to the vault's identity, so secondary transfers between users invoke regulatory transfer checks directly without ever touching or contending on the vault's state UTxO.
3. **Dual escrow for asynchronous queues:** When a user submits an async request or receives a settled claim involving a CIP-113 asset, the regulated tokens sit in a paired escrow UTxO guarded by the request or claim script. If a single user's wallet is frozen by an issuer, batch settlement for every other user continues uninterrupted without head-of-line blocking.

Because the shared request and claim guards span all vaults on Cardano, naive CIP-113 escrow handling would introduce severe drain, orphaning, and custody-loop hazards. CVS closes four specific regulated-token attack vectors on-chain:

- **Exhaustive one-to-one escrow conservation (anti-drain):** Whenever regulated escrows are spent, the guard scans *every* input in the transaction staked to its script hash and requires a strict one-to-one pairing to a validated request or claim (checking the exact programmable-logic script for deposits versus redemptions). An attacker cannot attach victims' escrow UTxOs to a trivial request of their own.
- **Standalone recovery and mandatory claim co-spend (anti-orphaning):** Every request escrow embeds its own copy of the immutable recovery header, so it remains independently refundable even if its companion request ticket was already spent. On claim delivery, if the claim ticket itself does not hold the full payout quantity, the claim script refuses to spend the ticket unless its paired token escrow is co-spent and delivered in the same transaction.
- **Inline-credential anti-aliasing:** Every CIP-113 payout destination (redemption receiver, protocol fee recipient, or strategy allocation) must carry a valid inline holder stake credential (rejecting unspendable stake-less Enterprise and legacy pointer addresses) and is forbidden from matching the vault's own custody credential. This blocks circular payouts that would double-count funds back inside vault custody while still allowing transfers into a *different* vault for Vault-of-Vaults composition.
- **Zero-delta companion withdrawal ban:** All state-mutating modules forbid invoking the vault's companion custody withdrawal on any transaction where the underlying cash balance does not change (with narrow exceptions only for terminal closure sweeps and manager-authorized receipt rebalances), and reject spending unrelated script UTxOs staked to the vault's identity outside its configured programmable-logic address.

![Companion custody and dual escrow for CIP-113 programmable assets: vault accounting stays clean while regulated underlying cash and async request/claim escrows enforce transfer and freeze policies without head-of-line blocking.](figures/svg/fig02-cip113-custody.svg)

# 3. Share pricing, fees, and protection against dilution

## 3.1 Virtual-offset share math

All vault accounting uses exact 128-bit integer arithmetic that executes identically on-chain in Plutus V3 and off-chain in client SDKs. Let $E$ be the vault's shareholder-attributable net equity and $S$ be the circulating supply of vault shares.

A classic attack on naive tokenized vaults is the **first-depositor inflation attack**: an attacker deposits 1 tiny base unit into an empty vault, donates a large sum directly to the vault to push the price of 1 share above the next depositor's entire deposit, and causes integer rounding to award the victim zero shares.

CVS neutralizes this attack permanently without locking dead seed capital by adding two small immutable **virtual offsets** $(v_a, v_s)$ chosen at genesis (for example, 1.00 USDM of virtual assets and 1.00 virtual share for a 6-decimal stablecoin vault). Effective virtual reserves are $X = E + v_a$ and $Y = S + v_s$, giving a smooth virtual share price $p = X / Y$.

Every conversion rounds strictly in favor of the vault:

$$\text{shares minted on deposit} = \left\lfloor \frac{a_{\text{net}} \cdot Y}{X} \right\rfloor, \qquad \text{assets paid on redeem} = \left\lfloor \frac{s \cdot X}{Y} \right\rfloor$$

When a user specifies an exact target output instead (minting exact shares or withdrawing exact net assets), the required input rounds up via ceiling division ($\lceil \cdot \rceil$). Because entry always rounds against the depositor and exit always rounds against the withdrawer, no sequence of deposit-then-redeem or mint-then-withdraw round trips can ever extract a profit from the vault.

Three boundary rules keep virtual-offset accounting predictable at the extremes:

- **Zero-output rejection:** For all normal (`Healthy` or `Impaired`) operations, CVS strictly rejects any transaction that would mint 0 shares or pay out 0 underlying assets (pure off-chain preview helpers may still return 0). The sole zero-output carve-out is insolvent or post-close dust wipeout (§7.1), ensuring worthless shares can always burn down to zero supply.
- **Post-exit solvency and full exits:** During severe drawdowns, virtual offsets gently pull share price toward $v_a / v_s$. Every normal exit requires post-exit holder equity to stay strictly positive ($E' > 0$), unless the exit burns the final remaining shares ($E' = 0$ and $S' = 0$). On a full exit to zero supply, the fractional management-fee remainder resets to zero while accumulated unpaid fees stay intact on the vault for cash sweep.
- **Virtual-offset sizing:** Because virtual shares behave like a tiny permanent reserve, they absorb a fraction $v_s / (S + v_s)$ of net vault yield. Sizing offsets modestly relative to target liquidity (such as 1.00 USDM on a 6-decimal pool) keeps this drag below 0.001% at 100,000 USDM TVL while explaining why a tiny 100 USDM worked example exhibits a small `1/101` virtual-offset effect.

## 3.2 Unified fees without per-user bloat

Tokenized vaults commonly charge up to four kinds of fees: entry fees, exit fees, ongoing annualized management fees, and high-water-mark (HWM) performance fees on new profits. On an eUTxO ledger, minting fee shares or creating a separate fee payout output on every single user deposit would bloat transaction sizes, increase min-ADA costs, and waste execution memory.

CVS solves this by unifying all four fee streams into a single on-chain liability counter called **owed fees** (`owed_fees`). Hard protocol ceilings enforced at genesis and every upgrade cap entry and exit fees at **99.99%** (`9,999` bps), management fees at **20% per year** (`2,000` bps), and performance fees at **50%** (`5,000` bps). User transactions never mint fee shares and never build an extra fee output. Instead:

- **Entry and exit fees** use symmetric gross and net markup formulas (for fee rate $b$ in basis points):
  $$f_{\text{exact-net}}(n, b) = \left\lceil \frac{n \cdot b}{10{,}000} \right\rceil, \qquad f_{\text{exact-gross}}(g, b) = \left\lceil \frac{g \cdot b}{10{,}000 + b} \right\rceil$$
  Depositing gross assets (for example, 100.50 USDM at 0.50%, where $\lceil 100.50 \times 50 / 10050 \rceil = 0.50$ USDM) and minting exact shares yield identical economics. If a solvent vault enters wind-down (`Closing`), exit fees automatically drop to zero so remaining shareholders can exit without penalty.
- **Management fees** accrue smoothly by elapsed time $\Delta t$ (in milliseconds since the last accrual) at annualized basis-point rate $b_{\text{mgmt}}$ over an exact 365.25-day Julian year ($D_{\text{mgmt}} = 3.15576 \times 10^{14}$ ms-bps), carrying fractional sub-unit remainders forward so frequent transactions never lose precision. Because Cardano transactions carry a validity window rather than a single block timestamp, fees accrue at the window's lower bound (`tx_lower`); whenever management fees are enabled, CVS caps the window's total width (`tx_upper - tx_lower <= max_tx_validity_ms`) so callers on direct-custody vaults cannot backdate `tx_lower` to evade management fees. To guarantee that an abandoned or long-idle vault can never accrue a management fee exceeding 100% of pre-fee holder equity $E_{\text{hold}}$ (which would falsely trigger insolvency and lock exits), CVS applies a **hyperbolic cap** whenever linear accrual would reach holder equity:
  $$f_{\text{mgmt}} = \left\lfloor \frac{E_{\text{hold}} \cdot b_{\text{mgmt}} \cdot \Delta t}{D_{\text{mgmt}} + b_{\text{mgmt}} \cdot \Delta t} \right\rfloor < E_{\text{hold}}$$
  For any finite period of inactivity, post-fee equity always stays strictly positive.
- **Performance fees** track the vault's peak virtual share price as an exact rational high-water mark. Fees accrue only on net new gains strictly above that high-water mark, after management fees are deducted, and immediately raise the high-water mark to the post-fee virtual share price so the same profit is never charged twice. The high-water mark never decreases during drawdowns (automatic loss carryforward), and both time and performance accrual pause whenever the vault is empty ($S = 0$) or non-Healthy (advancing the fee clock upon recovery or fee-schedule updates so downtime is never billed retroactively). Re-entry from zero supply and bulk fee-share claims ratchet the high-water mark upward if higher so neither event can trigger phantom performance fees.

Fee seniority follows each vault's custody model. On Direct Custody vaults, user exits cannot consume `owed_fees`, reserving accrued protocol fees in liquid cash. On Managed vaults, users may redeem up to full liquid cash (`idle_assets`) because any remaining `owed_fees` above idle cash can still be claimed in shares. If a vault becomes `Insolvent`, unpaid `owed_fees` forfeit to zero so 100% of residual cash goes pro-rata to shareholders. Operators claim accumulated `owed_fees` in bulk whenever convenient using one of two paths (a full cash sweep of available fees is permissionless, while partial cash claims and share claims require admin or manager authorization):

1. **Claim in underlying cash:** Withdraw up to the lesser of `owed_fees` and available liquid cash on the vault. Because holder equity and share supply do not change, this requires zero external valuation.
2. **Claim in vault shares:** Mint newly issued fee shares priced at the vault's current virtual share price, even when 100% of vault capital is deployed in strategies and idle cash is zero. Minted shares round down while the settled fee debt rounds up:
   $$s_{\text{fee}} = \left\lfloor \frac{\text{amount} \cdot Y}{X} \right\rfloor, \qquad f_{\text{settled}} = \left\lceil \frac{s_{\text{fee}} \cdot X}{Y} \right\rceil \le \text{amount}$$
   This guarantees that claiming fees in shares **never dilutes existing shareholders** (virtual share price stays equal or ticks up slightly) and always reduces `owed_fees` by at least 1 base unit.

## 3.3 Worked example: Alice's 90-day vault journey

To see the entire economic engine working together, follow a 6-decimal USDM managed vault configured with 1.00 USDM virtual offsets ($v_a = v_s = 1{,}000{,}000$), a 0.50% entry fee, a 0.25% exit fee, a 2.00% annual management fee, and a 10.00% performance fee. Every integer below matches the compiled Plutus V3 contracts bit-for-bit.

1. **Day 0 (Alice deposits 100.50 USDM into the empty vault):**
   The 0.50% markup fee adds **0.50 USDM** (`500,000` units) to `owed_fees`, leaving **100.00 USDM** net. Alice receives exactly **100.00 vault shares**. The vault holds 100.50 USDM in cash, shareholder equity is 100.00 USDM, and the high-water mark starts at `1.000000`.
2. **After one exact Julian quarter (91.3125 days, the strategy earns 10.00 USDM):**
   The manager had deployed 80.00 USDM into an external lending pool, which grew to 90.00 USDM (putting total vault assets at 110.50 USDM and pre-fee shareholder equity at 110.00 USDM). During a NAV checkpoint:
   - One exact quarter of the 2.00% management fee on 110.00 USDM accrues **0.55 USDM**, bringing equity to 109.45 USDM.
   - The 9.45 USDM of profit above the `1.000000` high-water mark incurs the 10.00% performance fee of **0.945 USDM**.
   - Total accrued fees rise by 1.495 USDM to **1.995 USDM**, post-fee shareholder equity stands at **108.505 USDM**, and the high-water mark ratchets up to `1.084208` USDM per virtual share.
3. **Same quarter-end (Alice redeems 10.00 shares, 10% of her position):**
   Her gross redemption value is **10.842079 USDM** (reflecting the tiny `1/101` virtual-offset reserve on this 100 USDM pool). The 0.25% exit fee adds **0.027038 USDM** to `owed_fees`, and Alice receives **10.815041 USDM** directly from the vault's liquid cash. Circulating supply drops to 90.00 shares, and shareholder equity becomes **97.662921 USDM**.
4. **Same quarter-end (the operator claims 1.00 USDM of accrued fees in shares):**
   Instead of pulling cash out of the vault, the operator converts 1.00 USDM of `owed_fees` into **0.922332 newly minted fee shares**, reducing `owed_fees` to 1.022038 USDM and raising shareholder equity to 98.662921 USDM. Virtual share price moves from `1.0842079231` to `1.0842079268`, confirming zero dilution to Alice's remaining 90 shares.

# 4. CVS-1: Instant synchronous vaults

**CVS-1** is Cardano's native counterpart to ERC-4626. When a vault enables synchronous execution, users interact directly with the vault state in a single atomic transaction:

- **Deposit / Mint:** A user sends underlying assets into the vault (or its CIP-113 companion custody) and receives freshly minted share tokens in the same transaction. Synchronous entries run only when the vault is healthy, entry is unpaused, no pro-rata epoch is active, and the post-deposit equity stays within the vault's configured backing cap.
- **Withdraw / Redeem:** A user burns vault shares and receives underlying cash immediately from the vault's liquid balance. Synchronous exits remain open even if a vault is impaired or winding down (with exit fees waived during wind-down), and never check deposit caps so users can always leave.

A single 4-bit mode configuration governs which entry and exit paths are active, guaranteeing every vault has at least one entry path and one exit path while enabling all nine valid combinations: pure synchronous (CVS-1), pure asynchronous (CVS-2), or hybrid (such as instant synchronous deposits paired with queued asynchronous redemptions).

On a managed vault, CVS-1 can consume a fresh Valuation v2 attestation inside the same transaction so instant deposits and redemptions still price off live strategy equity. When traffic grows beyond one user transaction per block, or when underlying strategies cannot be unwound instantly, vaults activate CVS-2.

# 5. CVS-2: High-concurrency queues and pro-rata epochs

## 5.1 Tier-1 asynchronous queues and unconditional recovery

**CVS-2 Tier-1** solves Cardano's single-UTxO bottleneck by decoupling *user intent* from *vault settlement*, following the ERC-7540 pattern natively in eUTxO:

1. **Contention-free submission:** To deposit or redeem, a user locks their offered assets (plus a small min-ADA carry budget and an optional settler fee) into an independent **Request UTxO** at the request guard. Because this transaction never touches the vault's state UTxO, hundreds of users can submit requests in the exact same block with zero contention and zero script execution cost. Each request can specify a strict **slippage floor** (`minimum_output`) so it refuses to settle below the user's minimum acceptable shares or cash, an optional **configuration-version pin** (`config_version`) so queued requests cannot be settled under a surprise post-upgrade fee schedule or adapter list, and a bounded deadline capped by `max_request_ttl_ms` (which guarantees all open requests expire naturally before terminal vault closure without tracking a global counter). Economic exposure changes only when the request settles: pending deposits do not earn or lose vault yield, and pending redemptions still share in vault P&L until burned.
2. **MEV-free single-snapshot batch clearing:** A settler collects a batch of pending requests (sorted canonically by input reference) and settles them against the vault state in one transaction. Management and performance fees accrue once up front, and **every deposit and redemption in the batch clears at the exact same share price snapshot**. Because transaction order inside the batch has no effect on price, settlers cannot reorder user requests for MEV.
3. **Zero-net-mint intra-batch netting:** When a batch mixes deposits and redemptions, the batch module nets newly minted shares against burned shares inside the transaction. If deposits and redemptions offset each other exactly, the share minting policy is skipped altogether and redeemed shares flow directly to depositors.
4. **Two delivery options:** Each user chooses how to receive their settled payout:
   - **Direct delivery** sends the shares or underlying assets straight to the user's wallet inside the settlement transaction.
   - **Funded claim tickets** place each user's payout into an isolated, self-custodied Claim UTxO permanently insulated from any future vault pause or insolvency. Any relayer can later deliver up to a protocol cap of 32 claims (16 to 20 CIP-68 claims within mainnet memory budgets) across arbitrary vaults in a single $O(N)$ transaction. Regulated CIP-113 vaults default to funded claim tickets and keepers pre-filter frozen wallets, ensuring one frozen account never stalls a batch for other holders.

**Anti-double-satisfaction and asymmetric bloat defense.** Cardano's eUTxO model requires explicit protection against double-satisfaction (where a single output satisfies payment checks for two separate inputs or protocols simultaneously). CVS closes this across *every* payout path (direct deliveries, claim deliveries, cancellations, expiry refunds, and protocol fee sweeps) through four rules: every payout output must carry an inline datum tagging the exact spent input reference being satisfied, all credited output indices in a transaction must be pairwise disjoint, request recovery can never be mixed with batch settlement in the same transaction, and batch or claim scripts must account exhaustively for every input spent from their guard. CVS also enforces an asymmetric defense against UTxO bloat and dust griefing: persistent protocol outputs (State, Configuration, Metadata, and CIP-113 companion custody UTxOs) strictly forbid attached reference scripts and stray tokens so nobody can inflate min-ADA costs, whereas user exits (refunds and claim deliveries), external DEX receipt sweeps, and terminal closure sweeps accept and pass along any unsolicited dust or filler-attached reference scripts rather than failing on brittle exact-equality checks.

**Unconditional opaque-body recovery.** Every async request separates its immutable **recovery header** (vault ID, controller, refund address, and deadline) from its economic payload. The user's controller can cancel a pending request at any time, and **anyone can permissionlessly refund it once the deadline arrives**. Neither recovery path reads the vault's configuration, reads the vault's state, or even decodes the request's economic body. Even if a vault is paused, compromised, or a frontend wrote a malformed request body, the user recovers 100% of their locked tokens and ADA.

Cardano's normalized **half-open validity intervals** `[tx_lower, tx_upper)` (meaning a transaction is valid starting at `tx_lower` and strictly before `tx_upper`) partition time at the deadline $d$: batch settlement requires `tx_upper <= d` (valid strictly before $d$), while permissionless expiry recovery requires `tx_lower >= d` (valid at or after $d$). The two windows never overlap and leave zero unrecoverable gap at $d$.

Table 5 summarizes who pays network fees and refundable ADA deposits across the vault lifecycle. Vaults support two keeper operating models: an **open settler bounty market** (where users attach a small `settler_fee` so independent bots compete to clear batches) or **curator-subsidized allowlisted keepers** (where institutional vaults set `settler_fee = 0` and absorb Cardano transaction fees operationally). Claim deliveries and expiry refunds always enforce 100% value return with zero fee skim, so users can always self-execute or rely on subsidized keepers.

| Action | Who Pays | Cost / Refundable Deposit | Reclamation & Incentive Rule |
| :--- | :--- | :--- | :--- |
| **Network Setup** *(once per chain)* | Protocol deployer | 22 ADA stake deposit (11 withdraw-zero scripts) + reference-script publish fees | Shared permanently across every vault on Cardano |
| **Vault Creation** | Vault creator | `storage_lovelace` + min-ADA reserves (+ 2 ADA if CIP-113 underlying) | Expandable via reserve top-up; 100% reclaimed upon terminal closure |
| **Sync Swap (CVS-1)** | End user | Standard Cardano transaction fee only | Zero extra ADA locked |
| **Async Request (CVS-2)** | End user | Refundable `carry_lovelace` + optional `settler_fee` | `carry_lovelace` returns 100% on payout/refund; `settler_fee` pays batch settler |
| **Claim Delivery / Expiry Refund** | User or subsidized keeper | Standard Cardano transaction fee only | 100% of claim payout or locked request tokens & ADA returned |

*Table 5: ADA fees, refundable min-ADA deposits, and keeper economics across the CVS lifecycle.*

![CVS-2 Tier-1 asynchronous lifecycle: contention-free request submission, MEV-free single-price batch settlement, direct delivery versus insulated claim tickets, and unconditional user recovery.](figures/svg/fig03-tier1-async.svg)

## 5.2 Tier-2 pro-rata draining epochs

Tier-1 queues assume full-fill execution: every selected redemption must be paid 100% from current cash. For real-world assets, term lending, or deep DEX positions that take time to unwind, full-fill queues under tight liquidity create unfair races where small redemptions empty the vault while large holders wait indefinitely.

**CVS-2 Tier-2** introduces an opt-in **pro-rata epoch** mechanism built as a dedicated pair of global epoch management and epoch batching modules, progressing through four phases:

1. **Open:** Normal operation; users submit epoch-tagged deposit and redemption requests freely.
2. **Sealed:** The operator seals the epoch, committing to the aggregate queued deposit and redemption totals and pausing synchronous swaps while the epoch clears. Because Plutus V3 cannot inspect an input UTxO's creation slot on-chain, Tier-2 epochs mandate **allowlisted settlers** who enforce the blind-sealing cutoff off-chain (admitting only requests created at or before the seal slot) so latecomers cannot front-run an announced epoch price.
3. **Realizing *(optional)*:** If the vault needs to unwind external positions to raise cash for redemptions, the manager moves the epoch into Realizing while executing strategy unwinds and harvests. Liquid vaults can skip straight from Sealed to Ready.
4. **Ready (pro-rata draining):** The operator presents a fresh valuation, accrues fees once, and locks the epoch's exchange rate along with a **pro-rata fill ratio** $p / r \in (0, 1]$ and reserved exit cash (`exit_liquidity`). Unsettled pending deposits are strictly excluded from exit liquidity because depositors retain the unconditional right to cancel at any time. Before locking, the validator enforces **fee-protected solvency bounds**:
   $$\text{owed\_fees} + \max(g,\; \text{exit\_liquidity}) \le \text{idle\_assets}, \qquad a_{\text{net,floor}} \le \text{exit\_liquidity} < E_{\text{pre}}$$
   where $g$ is the gross pro-rata redemption obligation and $a_{\text{net,floor}}$ is the minimum net payout floor. This guarantees liquid cash covers both accrued protocol fees and the entire redemption commitment so draining can never stall partway through or eat into unpaid fees. While the epoch stays in Ready, curator strategy moves and NAV checkpoints are blocked so locked prices and reserved cash cannot mutate mid-drain.

While the epoch is Ready, allowlisted settlers drain queued requests at the locked exchange rate without re-running valuations or re-accruing fees. Deposits fill 100%, while each opt-in partial-fill redemption of $q$ shares fills proportionally:

$$\text{filled} = \left\lfloor \frac{q \cdot p}{r} \right\rfloor, \qquad \text{remainder} = q - \text{filled}$$

For any partial fill, the settlement transaction atomically emits **both** the settled payout for `filled` shares and a **continuation request** for the `remainder` rolled automatically into the next epoch (`epoch_id + 1`). The continuation preserves the user's exact original recovery header and deadline while scaling economic parameters safely: the user's slippage floor rounds up (ceiling division), whereas the settler fee and carry ADA round down (floor division). (For CIP-113 programmable shares, each partial redemption atomically creates four paired outputs covering both the claim and continuation escrows.)

**Sybil-proof dust protection.** If a tiny remainder falls below the vault's minimum dust threshold $d_{\min}$, CVS **floors the fill down** (`filled = q - d_min`, `remainder = d_min`) rather than rounding up to 100%. Because the floor function is superadditive, splitting one large redemption across ten small UTxOs can never extract more cash than keeping it in one request.

*Worked example (60% fill ratio, 1.00 share dust floor):* A user redeeming **10.00 shares** receives immediate settlement for **6.00 shares** and an automatic continuation request for **4.00 shares** in the next epoch. A user redeeming **2.00 shares** would leave a 0.80-share remainder below the 1.00-share dust floor, so the floor-down rule fills **1.00 share** now and rolls **1.00 share** forward.

**Anti-deadlock exit.** Once all sealed requests drain, anyone can complete the epoch and return the vault to Open. If a user cancels a sealed request mid-epoch, the manager can still complete the epoch after a bounded drain timeout; and if an operator stalls altogether, anyone can permissionlessly abort or complete the epoch once the request TTL expires.

![CVS-2 Tier-2 pro-rata epoch cycle and partial-fill splitting: four-stage epoch loop with anti-deadlock timeouts and a concrete 60% partial-fill example rolling remaining shares forward automatically.](figures/svg/fig04-tier2-epochs.svg)

> **Institutional curator cadence (weekly Tier-2 regulated fund).**
> On **Day 0**, the curator launches a CIP-113 managed vault through a curated factory, publishes its compliance rules, and enables Mode 3 committee valuation with allowlisted keepers (`settler_fee = 0`). Each week follows one repeatable loop: **Monday to Thursday**, investors submit epoch-tagged deposits and partial-fill redemption requests (defaulting to funded claim tickets) with zero state contention; **Friday 16:00 UTC**, the curator seals the epoch (locking the blind cutoff), enters Realizing if external Treasury or lending positions need unwinding, obtains an M-of-N Mode 3 NAV attestation, and locks the epoch's exchange rate and pro-rata fill ratio; **Friday evening**, the curator's keeper drains all sealed requests in batches, issues insulated claim tickets, rolls unfilled redemption remainders automatically into next week's epoch, and returns the vault to Open.

# 6. CVS-3: Managed strategies, Valuation v2, and Vault-of-Vaults

## 6.1 Managed custody without blind trust

In a **Direct Custody** vault, every unit of underlying capital stays on the vault itself. In a **CVS-3 Managed Vault**, an appointed strategy manager can deploy capital into external DeFi protocols while on-chain guardrails strictly bound what the manager can touch and how equity is measured.

A managed vault always separates **on-vault cash liquidity** (cash immediately available for withdrawals) from **signed net equity** (cash plus deployed external assets minus external liabilities). Net equity is tracked as a signed integer and never silently clamped to zero: if external losses ever wipe out shareholder equity, the vault detects insolvency explicitly and switches to pro-rata cash wipeout.

Four on-chain mechanisms keep managed custody safe and scalable:

1. **The monotonic strategy nonce:** Every managed vault maintains an incrementing counter (`strategy_nonce`) that advances by `+1` **only** when the manager moves capital (`Allocate`, `Unwind`, `Harvest`, or `Rebalance`). Routine user deposits, redemptions, and NAV checkpoints leave the counter unchanged (`+0`). This unlocks high concurrency: unlimited user transactions can share a single fresh external NAV attestation until it expires, while any capital move by the manager immediately invalidates every prior external attestation.
2. **Hybrid two-tier custody:** External strategy positions follow one of two custody models:
   - **Tier-1 fungible receipts:** Protocols that issue fungible receipt tokens (such as Liqwid lending `qTokens` or LP tokens) return those receipts directly onto the vault's state UTxO, where receipt balances are conserved automatically on every non-strategy transaction.
   - **Tier-2 position slots:** Protocols whose state lives in external UTxOs (such as asynchronous AMM orders or collateralized debt positions) are tracked as explicit position slots on the vault state, authenticated by an adapter-minted **Slot Beacon NFT** or protocol lineage token. Unauthenticated datum-only custody is forbidden: because an adapter escrow address is public, anyone could otherwise park a fake 2-ADA UTxO carrying a forged slot datum to trick permissionless post-deadline recovery into closing a real slot prematurely or poisoning on-chain valuation. Each slot can carry a deadline after which **anyone can permissionlessly unwind** an overdue position back into the vault, even if the manager has vanished or strategy pauses are active.
3. **Strict book neutrality, yield accounting, and bidirectional adapter pinning:** Manager allocations and unwinds are strictly book-equity neutral with no arbitrary "realized profit" knob. If a profitable unwind returns more cash than the original deployed cost basis, recorded deployed book value can legitimately turn negative until a Valuation v2 checkpoint reconciles book value against live external equity. Similarly, harvests distinguish book-neutral conversions (turning internal receipt value into cash) from truly new external cash yield (such as harvested ADA staking rewards, which lift equity directly). Every strategy call requires the adapter to appear in the vault's allowlist, while every adapter pins the core managed-strategy logic hash at compile time so it can serve unlimited vaults without ever being hijacked outside a valid vault transaction.
4. **Per-share virtual NAV circuit breaker:** To stop oracle glitches, flash-loan manipulation, or sudden strategy losses from mispricing shares, the vault stores a reference virtual share price anchor $A_{\text{num}} / A_{\text{den}}$. Routine user deposits, allocations, and unwinds never move that anchor, preventing an attacker from padding TVL or walking the threshold slowly. Whenever a live valuation deviates from the anchor by more than the configured basis-point limit $b_{\text{cb}}$:
   $$\left|(E_{\text{hold}} + v_a) \cdot A_{\text{den}} - (S + v_s) \cdot A_{\text{num}}\right| \cdot 10{,}000 > (S + v_s) \cdot A_{\text{num}} \cdot b_{\text{cb}}$$
   user deposits and epoch locks reject atomically (without persisting breached state), and any caller can permissionlessly execute a safety checkpoint that transitions the vault to **Impaired** (halting new inflows while keeping exits and unwinds open). Enabling a circuit breaker requires an admin role to be configured at genesis or upgrade so an immutable vault can never brick itself permanently in Impaired; only an admin co-signature or 100%-cash realized profit can lift the anchor past a breach.

This split establishes a clear **curator-versus-adapter trust boundary**. Assuming audited allowlisted adapters, even a compromised curator cannot divert vault cash to a personal wallet: each adapter enforces exact external protocol destinations, bounded fees and deadlines, and mandatory return custody to the vault state, while core vault logic forbids removing existing Tier-1 receipt tokens during allocations or routine transitions. Conversely, because adapters control external custody rules, every allowlisted adapter is security-critical for capital routed through it. Adding or swapping an adapter therefore requires the admin's public timelocked configuration upgrade so shareholders can inspect the new adapter and exit before it activates.

![CVS-3 managed strategy custody, strategy nonce, and on-chain guardrails: concurrent user pricing stays separated from curator capital moves across Tier-1 fungible receipts and Tier-2 external position slots.](figures/svg/fig05-managed-custody.svg)

## 6.2 Unified Valuation v2

Different strategies require different sources of truth. A vault holding Liqwid `qTokens` or child CVS vault shares can be priced deterministically on-chain from Cardano reference inputs. A vault deploying capital across off-chain venues or multi-chain treasuries needs a cryptographic attestation from an oracle committee.

CVS unifies both worlds through **Valuation v2**: a single withdraw-zero interface where an authorized valuation validator attaches a signed or on-chain-verified **Valuation Envelope** containing net equity claims and opaque proof evidence. Consumer vaults scan only their own matching claim in a single pass and skip the opaque evidence entirely, keeping execution costs low even when multiple vaults share one transaction.

Valuation v2 supports three composable modes without ever double-counting external liabilities:

- **Mode 1 (Deterministic On-Chain Snapshot):** Reads live Cardano reference UTxOs (lending markets, AMM pools, or child vaults) to compute total vault net equity directly with zero off-chain trust.
- **Mode 2 (Signed External NAV via Pull Oracle):** An M-of-N Ed25519 committee signs the **external-only** net equity of deployed positions (already net of external liabilities), bound via domain-separated **Blake2b-256** (Cardano's native cryptographic hash function) preimages to the vault's network domain, vault ID, underlying asset, and current `strategy_nonce`. Live vault equity equals on-vault cash plus that signed external equity. Because Plutus scripts cannot directly query which Cardano network they are running on, the pull-oracle validator reads the immutable network domain only after authenticating the vault's singleton Configuration Beacon on-chain, stopping spoofed testnet datums from replaying testnet signatures on mainnet. Committee signatures must also appear in strictly ascending signer-index order against a deduplicated key set so a single compromised oracle key can never repeat its signature to forge quorum. To limit intra-window latency arbitrage, Mode 2 vaults keep `max_valuation_age_ms` short (for example, 30 to 120 seconds) and calibrate entry and exit fees above short-window price volatility ($\sigma\sqrt{\text{TTL}}$), or use Mode 1 on-chain pricing or Mode 3 blind pro-rata epochs instead.
- **Mode 3 (Epoch-Attested NAV):** Extends Mode 2 by binding the committee signature to the active Tier-2 epoch ID and sealed sequence number for locking pro-rata epoch prices.

Every mode enforces **dual freshness** (the executing transaction's validity window must lie completely inside the claim's validity window, and the claim window itself cannot exceed the vault's maximum valuation age) and **fail-closed semantics**: if any required feed or reference UTxO is missing or stale, validation fails rather than substituting zero.

## 6.3 Single-transaction Vault-of-Vaults

Because Valuation v2 is acyclic (valuation scripts are never parameterized by a consumer vault's ID), CVS ships a native **Vault-of-Vaults pricer**. A parent vault holding child CVS share tokens simply references each child vault's Configuration and State UTxOs as **read-only reference inputs**, creating zero write contention on the child vaults.

Inside a single atomic transaction, the pricer reproduces each child's exact liquidation value across all four health states: accruing pending child fees and applying child exit fees when healthy or impaired, applying the exit-fee waiver when closing, and computing oracle-free pro-rata wipeout value if a child becomes insolvent. If any child vault's own valuation feed is stale or breaches its circuit breaker, the pricer fails closed and intersects all child validity windows so stale or anomalous child NAV can never leak into a parent vault. Because valuing child shares net of exit fees creates an immediate day-0 mark-to-liquidation spread whenever a parent allocates into a fee-bearing child, parent operators calibrate their circuit-breaker limit above $w_{\max} \cdot (b_{\text{child,in}} + b_{\text{child,out}})$, where $w_{\max}$ is the maximum child allocation weight. Measured Conway simulations show a 1-level parent deposit or checkpoint consumes only 22% to 25% of Cardano's 14M memory limit, leaving headroom for two-to-three-level composable vault trees in a single transaction with zero oracle committees.

![Unified Valuation v2 and single-transaction Vault-of-Vaults: three pluggable pricing modes converge into one fail-closed envelope, enabling zero-contention funds of funds in a single atomic transaction.](figures/svg/fig06-valuation-vov.svg)

## 6.4 Proven with real Cardano DeFi protocols

Core CVS contracts contain zero third-party protocol code. To prove that CVS-3 composes directly with live Cardano DeFi without altering core validator hashes, two isolated reference adapters accompany the standard:

- **Liqwid V2 (`qToken` lending, Tier-1 custody):** Supplies vault capital into Liqwid lending markets to hold `qTokens` directly on the vault state, and prices them deterministically on-chain from Liqwid's `MarketState` and `MarketParams` reference UTxOs with stray-token checks and freshness bounds. Automated **UPLC** (Untyped Plutus Core, Cardano's on-chain virtual machine bytecode) tests execute real **Mainnet Plutus V2** Liqwid scripts atomically alongside **Plutus V3** CVS contracts, and the adapter SDK includes an unwind planner respecting Liqwid's 81 ADA mainnet minimum-supply floor.
- **SundaeSwap V4 (asynchronous AMM, Tier-2 custody):** Uses a single multi-purpose script hash as the CVS adapter, SundaeSwap order owner, Slot Beacon NFT policy, and scoop receipt escrow guard across all eight Buy, Sell, Cancel, Repost, and Liquidation flows, including permissionless post-deadline order cancellation and receipt sweeps resilient to dust and reference-script attachment attacks. Its Mode 1 **CLMM** (concentrated-liquidity market maker) valuator prices multiple open slots with cumulative reserve-capped liquidation impact, and automated tests co-execute real Preview SundaeSwap V4 order scripts atomically with CVS's core managed-strategy logic.

# 7. Governance, emergencies, and safe wind-down

## 7.1 Bounded pauses and the four-state health lifecycle

Operational controls in CVS are designed so emergencies can be contained quickly without ever handing an admin an indefinite freeze switch:

- **Bounded auto-expiring pauses:** Pause authorities can temporarily block entries, exits, strategy allocations, or async submissions, but every pause carries an explicit expiration timestamp capped by `max_pause_duration_ms`. Once that time passes, the pause dissolves automatically on-chain without needing an admin transaction to lift it.
- **Four-state health machine:**
  1. **Healthy:** All configured operations run normally.
  2. **Impaired:** Entered manually by an admin or automatically when a NAV checkpoint breaches the circuit breaker. Blocks all new inflows and strategy allocations while keeping withdrawals, unwinds, and cash fee claims open. Returning to Healthy requires admin approval, proof of positive shareholder equity, and a fresh NAV anchor.
  3. **Insolvent:** Losses follow a deterministic waterfall: uncrystallized gains above the high-water mark evaporate first (preserving loss carryforward), and further losses reduce net equity pro-rata across circulating shares. A vault transitions to Insolvent exclusively through a NAV checkpoint when holder equity drops to zero or below with positive share supply ($E_0 - \text{owed\_fees} \le 0$ and $S > 0$). Admins are forbidden from manually forcing Insolvency: because Insolvent zeroes unpaid fees and switches to cash-only wipeouts that ignore deployed external positions, blocking manual insolvency stops a rogue admin from forcing discounted cash-only exits on a solvent, heavily deployed vault to capture external positions via recapitalization. Once insolvent, any shareholder can execute **oracle-free wipeout redemptions** (hosted inside the mandatory runtime admin module, making wipeouts available even on pure-async vaults) with zero fees and zero virtual offsets:
     $$a_{\text{wipeout}} = \left\lfloor \frac{s \cdot \text{distributable\_idle}}{S} \right\rfloor$$
     using full `idle_assets` when insolvent (including a zero-output carve-out to burn worthless shares down to zero supply). Anyone may also call zero-mint **Recapitalize** (adding fresh underlying cash directly to equity without minting shares, available on every vault) before an admin restores the vault to Healthy.
  4. **Closing:** An irreversible wind-down state with a mandatory buffer period (`close_after`) at least as long as the maximum async request lifetime so every open request can settle or expire. While solvent, closing automatically waives exit fees to `0`.

## 7.2 Timelocked upgrades and full min-ADA reclamation

Configuration changes follow a transparent two-phase timelock: an admin submits a proposed update publicly on-chain, waits for the configured timelock delay (giving dissatisfied shareholders ample time to exit under existing rules, while open async requests that pinned their creation `config_version` refuse settlement under surprise post-upgrade terms), and only then executes the update.

Twelve core **trust anchors are permanently immutable** across every upgrade: the vault's identity, genesis seed, and factory policy; its network domain, underlying asset, CIP-113 underlying reference, share token profile, and virtual offsets; and its metadata, request, and claim guard script hashes. Operational parameters such as fee rates, pause limits, request lifetimes, staking credentials, and adapter allowlists can evolve safely through the timelock.

Once a closing vault's grace period has elapsed, share supply reaches zero, and all external position slots are closed, **terminal closure** burns all vault and factory beacons in one atomic transaction, sweeps all CIP-113 companion custody UTxOs (tolerating any unsolicited dust donations so a 1-lovelace transfer can never block closure), deregisters the per-vault CIP-113 companion stake credential (which forbids delegation and voting permanently, permitting deregistration strictly in this closure transaction), and returns 100% of locked min-ADA and stake deposits.

![Vault health states, bounded pauses, timelocked upgrades, and safe wind-down: four operational health states, 12 permanently locked trust anchors, and full min-ADA reclamation upon terminal closure.](figures/svg/fig07-health-governance.svg)

# 8. Wallet safety, indexing, and autonomous operations

On Cardano, smart contracts alone are only half of user safety. Wallets and aggregators also need reliable reads, autonomous settlement bots, and cryptographic protection against tampered transaction payloads.

## 8.1 Zero-trust indexing and autonomous keepers

CVS defines a standard **OpenAPI 3.1.0** contract (11 endpoints, lossless base-10 strings for 128-bit integers) decoupling chain indexing from user interfaces:

- **Instant share discovery:** Wallets resolve any CIP-68 or CIP-113 vault share token directly to its vault configuration and factory verification status in $O(1)$ time without scanning the blockchain.
- **Optimistic concurrency checks:** Every quote and transaction-preparation call accepts a 6-field on-chain state snapshot (slot, block hash, state UTxO, sequence, config version, and strategy nonce). If the vault advanced on-chain while the user was reviewing their quote, the API rejects with `409 Conflict` instead of building a doomed transaction, and the client SDK independently re-verifies every quote locally using exact 128-bit math.
- **Rollback-safe indexing and NAV invalidation:** The reference indexer streams Cardano blocks via Ogmios ChainSync into a normalized relational store backed by a `k = 2160` block reverse-diff undo log (matching Cardano's 2,160-block finality window, approximately 12 hours). Cached pull-oracle NAV snapshots register their dependent external UTxOs so any external position change immediately invalidates stale off-chain quotes across both chain advances and rollbacks.
- **Autonomous keepers and oracle-outage liveness:** Six fault-isolated worker loops automate ongoing vault operations: settling Tier-1 and Tier-2 batches, delivering claim tickets, refunding expired requests and CIP-113 escrows, publishing signed Mode 2/3 oracle valuations, claiming fees or triggering permissionless safety downgrades, and driving Tier-2 epoch transitions. Even during a complete indexer or oracle committee outage, user exit liveness never freezes: async request cancellation, post-deadline expiry refunds, funded claim delivery, direct-custody exits, and overdue Tier-2 slot unwinds all run completely oracle-free.

A third-party wallet or DeFi aggregator integrates any compliant CVS vault in five deterministic steps:

1. **Discover:** Resolve a CIP-68 or CIP-113 share asset ID in $O(1)$ time to its immutable configuration, live health state, and factory trust badge (curated, open, or standalone).
2. **Quote with separated liquidity limits:** Fetch live balances and separate instant liquidity (`effectiveSync`) from queued capacity (`asyncAvailable`), bound to the vault's 6-field optimistic state snapshot.
3. **Local cross-check and build:** Recompute exact expected shares or cash locally in 128-bit integer math inside the client SDK and build the unsigned transaction against that exact vault snapshot (`409 Conflict` if the vault moved).
4. **Raw CBOR verification:** Run the serialized transaction through the 13-check pre-signing shield before prompting the user.
5. **Sign and bind witnesses:** Sign via a CIP-30 or hardware wallet and run post-signing witness binding before network submission.

## 8.2 The 13-check pre-signing verification shield

Neither end-users nor autonomous keepers should blindly trust a transaction builder or web API. Before any key signs a transaction, the CVS client SDK passes the raw serialized **Conway CBOR** (Concise Binary Object Representation, Cardano's binary transaction wire format) bytes through a **13-check pre-signing verifier**, ignoring any builder-supplied summary metadata.

Raw CBOR inspection closes attacks that summary-based wallet prompts miss:

- **Parser-differential and parser-bomb defense:** Rejecting duplicate CBOR map keys and trailing bytes eliminates parser-differential attacks (where a verifier reads a benign first entry while the Cardano node executes a malicious duplicate). Enforcing canonical Conway encoding guarantees hardware wallets never silently re-encode or reject the body, while iterative depth (`64`) and shared node (`100,000`) budgets prevent hostile payloads from crashing browser wallets or keepers.
- **No hidden Conway actions:** Blocks unexpected governance votes, proposals, treasury donations, or cross-network replays.
- **Asset, CIP-113, stake, and collateral protection:** Confirms sane fees and validity windows, verifies CIP-113 user outputs strictly against allowlisted programmable-logic script hashes (blocking an attacker from spoofing user ownership with a malicious payment script carrying the user's stake credential), blocks stake-credential hijacking, requires both collateral inputs and any collateral-return output to be user-owned pure ADA (preventing Phase-2 failure from seizing native tokens or diverting collateral change), and blocks unexpected reference scripts or unapproved certificates.
- **Exact economic intent:** Confirms exact share mints and burns, allowlisted signers, exact three-way withdrawal accounting, auxiliary metadata integrity, canonical ascending input order, and deep structural alignment across async batches, managed curator actions, Valuation v2 envelopes, and Tier-2 epoch transitions.

Because Cardano stores scripts, redeemers, datums, auxiliary metadata, and the Phase-2 validity flag (`is_valid`) *outside* the transaction body, verifying only the transaction body hash after signing is not enough. CVS's post-signing witness check re-parses the signed transaction bytes to confirm exact raw body-byte equality, valid Ed25519 signatures covering every required signer, an intact `is_valid = true` flag (preventing forced collateral seizure), and an unchanged cryptographic fingerprint across all non-signature witness fields and auxiliary metadata.

![Off-chain ecosystem and pre-signing verification shield: rollback-safe OpenAPI 3.1 indexing, six autonomous keeper workers, client SDK quote verification, and the mandatory 13-check Conway CBOR verifier before signing.](figures/svg/fig08-offchain-architecture.svg)

# 9. Tradeoffs and measured performance

## 9.1 Engineering tradeoffs versus EVM vault standards

Building natively on Cardano's eUTxO model involves clear, deliberate tradeoffs compared to Ethereum's ERC-4626 and ERC-7540 standards (Table 6).

| Dimension | EVM Vaults (ERC-4626 / 7540) | Cardano CVS (Plutus V3 / Conway) | Practical Takeaway |
| :--- | :--- | :--- | :--- |
| **Throughput vs. Latency** | Sequential state updates inside one block | CVS-1 updates once per block; CVS-2 queues unlimited parallel requests and settles in batches | Vaults choose low-latency sync, high-concurrency async, or hybrid without changing standards |
| **Modularity vs. Setup Cost** | Proxies or 24 KB monolithic contracts | 18 modular scripts (11 global withdraw-zero modules at 2 ADA each, all < 15.5 KB) | Eliminates the 16 KB publish cap; 22 ADA total registration is amortized across every vault on Cardano |
| **Time Model** | Single `block.timestamp` | Finite half-open validity windows `[tx_lower, tx_upper)` | Enables strict zero-overlap settlement vs. expiry partitions, requiring wallets to set bounded TTLs |
| **Min-ADA Deposits** | Zero ETH locked per user balance | Explicit `storage_lovelace` and `carry_lovelace` budgets | Guarantees ledger min-UTxO compliance while reclaiming 100% of ADA on delivery, refund, or close |
| **Regulated Token Overhead** | Inline ERC-20 transfer hooks | CIP-113 companion custody & dual escrows reduce max batch size (`3 to 4` vs. `8 to 10` for CIP-68) | Isolates frozen accounts from head-of-line blocking while keeping compliance fully on-chain |

*Table 6: Key design tradeoffs between account-based EVM vaults and Cardano CVS.*

## 9.2 Measured Conway sizes and execution budgets

All 22 compiled Plutus V3 validators (18 core CVS modules plus the Liqwid V2 and SundaeSwap V4 adapters) compile deterministically under Aiken `v1.1.22` (`--trace-level silent`) well below Cardano's 16,384-byte transaction limit. The three largest global scripts are the Tier-1 batch module (`batch_logic`, 15,416 B; 661 to 717 B publish headroom), the managed-strategy module (`managed_logic`, 15,406 B; 671 to 721 B headroom), and the Tier-2 epoch batch module (`epoch_batch_logic`, 14,992 B; 1,085 to 1,135 B headroom).

Table 7 highlights representative execution budgets measured directly on the compiled blueprints using native `aiken tx simulate` (running Cardano's Protocol Version 10 CEK virtual machine and mainnet cost models with global reference scripts) against Cardano's mainnet limits of **14,000,000 memory units** and **10,000,000,000 CPU steps**. Full 22-validator size tables and all 103 benchmark scenarios reside in `contracts/BUDGETS.md`.

| Operation | Memory (`mem`) | `% of 14M` | CPU (`steps`) | `% of 10B` | Status |
| :--- | ---: | ---: | ---: | ---: | :--- |
| Factory Vault Genesis (CIP-68) | 2,930,918 | 20.94% | 1,103,591,593 | 11.04% | PASS |
| Sync Deposit (Native Asset, CVS-1) | 1,402,278 | 10.02% | 477,483,278 | 4.77% | PASS |
| Sync Redeem (CIP-113 Programmable) | 2,257,414 | 16.12% | 749,328,711 | 7.49% | PASS |
| Opaque-Body Expiry Recovery | 221,811 | 1.58% | 77,100,556 | 0.77% | PASS |
| Terminal Vault Closure (CIP-113 + Metadata) | 2,141,452 | 15.30% | 723,477,206 | 7.23% | PASS |
| Managed Sync Deposit (2-of-3 Ed25519 Oracle) | 1,870,904 | 13.36% | 750,847,886 | 7.51% | PASS |
| 1-tx Vault-of-Vaults Deposit (`cvs_vault_pricer`) | 3,505,089 | 25.04% | 1,173,477,783 | 11.73% | PASS |
| Tier-1 Async Batch: 12 Mixed Requests (CIP-68) | 13,280,977 | 94.86% | 4,771,160,538 | 47.71% | PASS |
| Tier-1 Async Batch: 4 Requests (CIP-113) | 9,665,933 | 69.04% | 3,625,470,686 | 36.25% | PASS |
| Multi-Vault Claim Delivery: 16 Claims (CIP-68) | 9,930,877 | 70.93% | 3,658,406,643 | 36.58% | PASS |
| Tier-2 Epoch Lock Ready (Managed, Mode 3) | 1,857,539 | 13.27% | 764,539,259 | 7.65% | PASS |
| Tier-2 Partial-Fill Batch: 10 Redemptions (CIP-68) | 13,568,293 | 96.92% | 4,784,464,638 | 47.84% | PASS |
| Tier-2 Partial-Fill Batch: 4 Redemptions (CIP-113) | 11,452,854 | 81.81% | 4,491,355,380 | 44.91% | PASS |

*Table 7: Representative Conway PV10 `aiken tx simulate` execution budgets against Cardano mainnet limits.*

Memory is consistently the binding constraint while CPU stays below 58% across all passing workloads. Based on these measurements, production vaults should set `max_batch` to **8 to 10** for Tier-1 CIP-68 vaults (**6 to 8** for Tier-2 partial-fill CIP-68) and **3 to 4** for Tier-1 CIP-113 vaults (**2 to 3** for Tier-2 partial-fill CIP-113), preserving 25% to 45% safety headroom for external compliance validators. Claim delivery batches **16 to 20** CIP-68 claims per transaction.

# 10. Conclusion

Tokenized vaults unlock real ecosystem liquidity only when wallets, DEXs, lending markets, and institutional issuers can rely on one shared standard. By uniting **CVS-1** (instant synchronous vaults), **CVS-2** (contention-free async queues and pro-rata draining epochs), and **CVS-3** (managed strategy custody, Valuation v2, and 1-tx Vault-of-Vaults) onto a single modular Plutus V3 architecture, the Cardano Vault Standard resolves Cardano's eUTxO bottlenecks without compromising security or user exit rights.

Every piece of the standard is built around verifiable guarantees rather than operator promises: virtual-offset math and hyperbolic fee caps prevent dilution and inactivity bricking; opaque-body recovery and post-deadline unwinds guarantee liveness even when operators fail; CIP-113 companion custody brings regulated assets on-chain; and client-side Conway CBOR verification protects every signature. With deterministic blueprints, measured mainnet budgets, and working cross-protocol adapters, CVS lays an auditable foundation for real-world assets, yield-bearing collateral, and composable asset management on Cardano.

# Appendix A. Companion specification and reference index

This whitepaper focuses on architecture, economics, and security intuition. Engineers implementing contracts, indexers, or wallet integrations should treat the versioned normative specifications and reference packages below as authoritative (Table 8).

| Resource | Path | Contents |
| :--- | :--- | :--- |
| Core Specification | `specs/CVS-CORE.md` | Exact accounting kernel, 128-bit bounds, fees, role auth, staking, health/closure, withdraw-zero topology |
| CVS-1 Sync Profile | `specs/CVS-SYNC.md` | Synchronous ERC-4626 operations, execution mode rules, closed-form `max*` bounds |
| CVS-2 Async & Epochs | `specs/CVS-ASYNC.md` | Opaque-body requests & recovery, Tier-1 batching, $O(N)$ claims, Tier-2 pro-rata epochs |
| CVS-3 Managed & Valuation | `specs/CVS-MANAGED.md` | Hybrid custody, `strategy_nonce`, curator actions, circuit breaker, Valuation v2 Modes 1 to 3, VoV, adapters |
| Ecosystem & Security | `specs/CVS-ECOSYSTEM.md` | Factory/Registry, CIP-68/CIP-25/CIP-113 details, 13-check Conway verifier, indexer & keeper specs |
| Wire & Math Vectors | `specs/vectors/wire.cddl`, `schema.json`, `math-vectors.json` | Canonical CBOR datum/redeemer definitions (`CVS-WIRE-3`, Tags 0 to 7), JSON Schema, exact BigInt vectors |
| OpenAPI 3.1 Contract | `specs/openapi/cvs-api-v1.yaml` | Normative 11-path, 76-schema HTTP indexing and authenticated NAV ingestion contract |
| Budgets & Audit Handoff | `contracts/BUDGETS.md`, `AUDIT_HANDOFF.md` | All 22 validator sizes & SHA-256 hashes, 103 ExUnits benchmarks, frozen audit checklist |
| Reference Stack | `contracts/`, `adapters/`, `packages/` | 3 Aiken Plutus V3 projects and 9 TypeScript ESM packages (`@cvs/core`, `schemas`, `client`, `tx`, `indexer`, `keeper`, `deploy`, and Liqwid/SundaeSwap adapters) |

*Table 8: Authoritative companion specifications, wire schemas, and reference implementation artifacts.*

# References

1. **ERC-4626:** J. Santoro et al., *Tokenized Vault Standard*, Ethereum Improvement Proposals, EIP-4626, 2022.
2. **ERC-7540:** J. Santoro et al., *Asynchronous ERC-4626 Tokenized Vaults*, Ethereum Improvement Proposals, EIP-7540, 2024.
3. **CIP-25:** A. K. et al., *Media NFT Metadata Standard (v2)*, Cardano Improvement Proposals, CIP-0025.
4. **CIP-57:** M. Benkort et al., *Plutus Smart Contract Blueprint*, Cardano Improvement Proposals, CIP-0057.
5. **CIP-68:** A. K. et al., *Datum Metadata Standard*, Cardano Improvement Proposals, CIP-0068.
6. **CIP-113:** Cardano Foundation, *Programmable Tokens Standard*, Cardano Improvement Proposals, CIP-0113.
7. **CIP-121:** K. Hammond et al., *Integer to ByteString Conversions*, Cardano Improvement Proposals, CIP-0121.
8. **RFC 8949:** C. Bormann and P. Hoffman, *Concise Binary Object Representation (CBOR)*, IETF RFC 8949, 2020.
9. **Cardano Conway Ledger Specification:** Input Output Global, *A Formal Specification of the Cardano Ledger for the Conway Era (Plutus V3 / Protocol Version 10)*, 2024.
10. **Aiken Language & UPLC Toolchain:** Aiken Contributors, *Aiken v1.1.22 Plutus V3 Compiler and `aiken tx simulate` Evaluator*, https://aiken-lang.org.
