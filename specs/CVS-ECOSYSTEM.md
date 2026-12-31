# CVS-ECOSYSTEM: Factory/Registry, Token Standards, Off-Chain SDK & Indexer Specification (CVS-WIRE-3)

**Status:** Normative Specification — CVS-3 (CVS-WIRE-3)  
**Wire Version:** `CVS-WIRE-3` (`magic = 0x43545653`, `wire_version = 3`)  
**Canonical Schema:** [wire.cddl](./vectors/wire.cddl) | [CVS-CORE.md](./CVS-CORE.md) | [cvs-api-v1.yaml](./openapi/cvs-api-v1.yaml)

---

## 1. Scope & Ecosystem Architecture

`CVS-ECOSYSTEM` specifies the surrounding on-chain and off-chain infrastructure that makes `CVS-CORE` vaults discoverable, wallet-compatible, compliance-capable, safe to sign, and fast to index without introducing central monopolies or heavy runtime dependencies:

1. **Per-Protocol / Curator Factory & Registry Blueprint (§2):** Open, contention-free vault deployment registries with anti-spoofing `deployer` authorization, $O(1)$ chain-tip discovery, and full permissionless standalone support.
2. **CIP-68 `(333)` & CIP-25 v2 Metadata Standard (§3):** Canonical fungible share metadata (`logo` primary, immutable `decimals` & CVS identity keys), governed updates at `metadata_guard`, `config_guard.withdraw(InitVaultRedeemer)` genesis validation, and CIP-25 v2 binary-key emission.
3. **CIP-113 Programmable Token Integration (§4):** Real `cardano-foundation/cip113` architecture supporting both CIP-113 regulated underlying assets (`underlying_cip113: option<cip113_protocol_ref>`) with strict companion custody/escrow conservation AND `Cip113Programmable` vault shares under a separate CIP-113 `share_policy` (`issuance_mint` -> `issuance_logic`), plus frozen/blacklisted receiver isolation on async settlement.
4. **Off-Chain SDK (`@cvs/*`), Blaze Reference Adapter & Generalized Conway Wallet-Effects Verifier (§5):** Clean publishable ESM packages, exact `CVS-WIRE-3` CBOR rules, provider-agnostic transaction assembly with `@blaze-cardano/sdk`, and hardened Conway pre-signing verification.
5. **DB-Backed Indexer & NAV Server (`@cvs/indexer` — OpenAPI `v1`, [cvs-api-v1.yaml](./openapi/cvs-api-v1.yaml)) (§6):** Scoped streaming Ogmios/Oura ingestion, exponential intersection locators, bounded `k = 2160` rollback undo logs, complete 16-table normalized SQLite/PostgreSQL schema (`factory_registries`, `share_utxos`, `cip113_custody_utxos`, `nav_snapshot_deps`, `spent_nav_dep_utxos`, historical guard tracking), and coherent multi-query HTTP API.
6. **Adapter Boundary Policy (§7):** Strict quarantine of protocol-specific adapters outside core packages and CI.

All constructor tags, field orders, byte lengths, and domain constants in this document normatively follow [wire.cddl](./vectors/wire.cddl), [schema.json](./vectors/schema.json), [math-vectors.json](./vectors/math-vectors.json), and [CVS-CORE.md](./CVS-CORE.md) verbatim.

---

## 2. Per-Protocol / Curator Factory & Registry Blueprint

CVS-3 explicitly rejects a single global factory monopoly. Any protocol, DAO, institutional curator, or developer MAY deploy an independent `FactoryRegistry` — or deploy standalone vaults with `config.factory_policy == None`.

### 2.1 Script Topology

| Component | Parameterization | Role |
|---|---|---|
| **`factory_mint(factory_seed: OutputReference, registry_guard_hash: ByteArray)`** | Parameterized by 2 args: one-shot `factory_seed` and `registry_guard_hash` | Per-curator minting policy $F = \text{hash}(\text{factory\_mint}(\text{factory\_seed}, \text{registry\_guard\_hash}))$. Mints `1 (F, "REGISTRY")` at genesis locked to `Script(registry_guard_hash)`, mints `1 (F, vault_id)` per registered vault (enforcing `registry.deployer` when `Some`), and permits burning `-1 (F, vault_id)` ONLY on `FinalizeClose` alongside `-1 (vault_id, "STATE") && -1 (vault_id, "CONFIG")`. |
| **`registry_guard`** | Unparameterized (global shared ref script) | Locks `RegistryDatum` (Tag `4`, `#6.125`) carrying `1 (F, "REGISTRY")`. Authorizes `UpdateTemplates`, `RotateAdmin`, and `RotateDeployer` strictly via `registry.admin` (`RoleAuth`). |

**Domain Constant ([wire.cddl](./vectors/wire.cddl)):**
- `TOKEN_REGISTRY = 0x5245474953545259` (`"REGISTRY"`)

### 2.2 `InitRegistry` (`factory_mint_redeemer` Tag `0`)

```cddl
; Tag 0 (#6.121): InitRegistry
#6.121([registry_output: uint])
```

Creates a new curator `FactoryRegistry` UTxO in a single one-shot transaction. `factory_mint(factory_seed, registry_guard_hash)` MUST enforce:

1. **One-Shot Seed Consumption:** `factory_seed` appears in `tx.inputs`.
2. **Exact Mint:** Under policy $F$, `tx.mint` mints strictly `1 (F, "REGISTRY")` and zero other asset names.
3. **Target Output (`tx.outputs[registry_output]`):**
   - Payment credential is `Script(registry_guard)`.
   - Value carries `1 (F, "REGISTRY")` and zero foreign tokens other than ADA.
   - Inline datum decodes as `RegistryDatum` (Tag `4`, `#6.125`, [wire.cddl §3](./vectors/wire.cddl)):
     ```cddl
     approved_template = #6.121([
       template_version: uint,
       modules: module_set,
       active: bool_data
     ])

     registry_datum = #6.125([
       magic:              h'43545653',          ; "CTVS"
       wire_version:       3,
       factory_policy:     hash28,               ; Must equal F
       admin:              role_auth,
       deployer:           option<role_auth>,    ; Some(auth) = curated registry; None = open/unverified factory
       approved_templates: [* approved_template],; 1..16 versioned approved module sets
       metadata_uri:       bounded_bytes         ; Optional curator URI / CIP-57 ref (chunked <= 64 B if > 64 B)
     ])
     ```
   - `approved_templates` has length in `[1, 16]`, strictly unique `template_version` integers, and at least one entry with `active == True`.
   - Each `ApprovedTemplate` has valid 28-byte script hashes in `modules: module_set`.
   - `metadata_uri` conforms to Plutus `bounded_bytes` (definite-length `0..64` bytes, or indefinite-length chunks each `<= 64` bytes when `> 64` bytes).

#### Anti-Spoofing Rationale (`deployer: option<role_auth>`)
Because `factory_mint` cannot inspect the compiled UPLC source code of an arbitrary minting policy hash `vault_id`, an unguarded `RegisterVault` would allow an attacker to compile a backdoored `vault_mint_EVIL` policy, mint `+1 (vault_mint_EVIL, "CONFIG")` alongside `+1 (F, vault_mint_EVIL)`, and inject a scam vault directly into an institutional curator's registry.
- **`deployer == Some(auth)` (RECOMMENDED for curated / institutional registries):** `RegisterVault` MUST verify `verify_role_auth(auth, tx)` (`Key`, `WithdrawScript`, or `CapabilityNft`), guaranteeing that only curator-vetted `vault_mint(seed)` deployments can obtain a `(F, vault_id)` beacon.
- **`deployer == None` (Open / Unverified Community Factory):** Explicitly signals on-chain that registration is permissionless and uncurated. Wallets, aggregators, and `@cvs/indexer` MUST display `deployer == None` registries as unverified open factories rather than curator-endorsed registries.

### 2.3 `RegisterVault` (`factory_mint_redeemer` Tag `1`) & `BurnVaultBeacon` (Tag `2`)

```cddl
; Tag 1 (#6.122): RegisterVault
#6.122([
  vault_id: hash28,
  template_version: uint,
  config_output: uint
])
```

Atomically couples vault genesis (`vault_mint::InitializeVault` + `config_guard.withdraw(InitVaultRedeemer)`, [CVS-CORE.md §2.4](./CVS-CORE.md)) with curator registry attestation — with **zero deployment contention**:

1. **Read-Only Reference Input (Parallel Block Deployment):**
   - The transaction MUST include the `RegistryDatum` UTxO carrying `1 (F, "REGISTRY")` at `Script(registry_guard)` in **`tx.reference_inputs`** (NEVER in `tx.inputs`).
   - Because `RegistryDatum` is never spent during vault creation, an unbounded number of vaults can be deployed in parallel in the same slot and block with zero UTxO contention.
2. **Deployer Authorization (Anti-Spoofing Gate):**
   - If `registry.deployer == Some(auth)`: MUST satisfy `verify_role_auth(auth, tx)`.
   - If `registry.deployer == None`: permissionless open-factory registration.
3. **Active Template Match:**
   - Look up `template` in `registry.approved_templates` where `template.template_version == template_version`.
   - MUST exist and satisfy `template.active == True`.
4. **Exact Beacon Mint (`qty == +1`):**
   - Under policy $F$, `tx.mint` mints strictly `+1 (F, vault_id)` (28-byte asset name equal to the new vault's `vault_id` policy hash $P$; MUST NOT equal `"REGISTRY"`).
5. **Atomic Genesis & `config_guard.withdraw(InitVaultRedeemer)` Binding:**
   - `tx.mint` MUST simultaneously mint `+1 (vault_id, "CONFIG")` (`0x434f4e464947`) AND `+1 (vault_id, "STATE")` (`0x5354415445`), binding registration atomically to `vault_mint::InitializeVault`.
   - `factory_mint` MUST ALSO verify `Withdraw(Script(template.modules.config_guard)) == 0` is present in `tx.withdrawals` AND read `tx.redeemers[Withdraw(Script(template.modules.config_guard))]` (`InitVaultRedeemer`, [wire.cddl §5.7](./vectors/wire.cddl)) to enforce **`vault_id == vault_id && config_output == config_output`**. This guarantees that even open factories with `registry.deployer == None` cannot mint `(F, vault_id)` without executing the approved `template.modules.config_guard` genesis validator against the exact registered `vault_id` and `config_output`.
6. **Config Output Verification (`tx.outputs[config_output]`):**
   - Locked at `Script(template.modules.config_guard)`.
   - Value holds both `1 (vault_id, "CONFIG")` AND `1 (F, vault_id)`.
   - Inline datum decodes as `ConfigDatum` (Tag `0`, `#6.121`) satisfying:
     - `config.magic == 0x43545653` and `config.wire_version == 3`,
     - `config.vault_id == vault_id`,
     - `config.factory_policy == Some(F)`,
     - `config.modules == template.modules`.

#### Terminal Factory Beacon Burn (`factory_mint_redeemer` Tag `2`: `BurnVaultBeacon`)
```cddl
; Tag 2 (#6.123): BurnVaultBeacon
#6.123([vault_id: hash28])
```
To honor [CVS-CORE.md §6.4](./CVS-CORE.md) cleanly without ever permitting a beacon to be burned on a live vault, `factory_mint` Tag `2` (`BurnVaultBeacon(vault_id)`) MUST enforce:
- Under policy $F$, `tx.mint` burns strictly **`-1 (F, vault_id)`** and zero other asset names.
- `tx.mint` MUST simultaneously burn **`-1 (vault_id, "STATE")`** AND **`-1 (vault_id, "CONFIG")`** (which `vault_mint` Tag `2` `BurnTerminalBeacons` permits ONLY when `lifecycle_logic::FinalizeClose` terminal invariants hold).
- `RegistryDatum` does NOT need to be referenced on `FinalizeClose`.

#### Governed Config Migration Binding (`ExecuteUpdate`)
Per [CVS-CORE.md §7.2](./CVS-CORE.md), when a factory-registered vault (`config.factory_policy == Some(F)`) executes `lifecycle_logic::ExecuteUpdate` (paired with `config_guard` Tag `2` `DelegateExecuteUpdate`), the validator MUST require the `RegistryDatum` carrying `1 (F, "REGISTRY")` strictly in `tx.reference_inputs` (rejecting PV10 overlap) and verify that `proposed_modules` equals `template.modules` for some entry with `template.active == True`. The factory beacon `1 (F, vault_id)` MUST be preserved on the continuing `ConfigDatum` UTxO.

### 2.4 `UpdateTemplates`, `RotateAdmin` & `RotateDeployer` (`registry_spend_redeemer` Tags `0..2`)

```cddl
registry_spend_redeemer =
    #6.121([registry_output: uint]) ; 0: UpdateTemplates
  / #6.122([registry_output: uint]) ; 1: RotateAdmin
  / #6.123([registry_output: uint]) ; 2: RotateDeployer
```

Executed at `registry_guard` when spending the `RegistryDatum` UTxO ([wire.cddl §5.3](./vectors/wire.cddl)):
1. **Role-Before-Datum:** Confirm spent input carries `1 (factory_policy, "REGISTRY")` matching `datum.factory_policy`.
2. **Authorization:** MUST satisfy `verify_role_auth(datum.admin, tx)` (`Key`, `WithdrawScript`, or `CapabilityNft`).
3. **Preserved Invariants on `tx.outputs[registry_output]`:**
   - Returned to `Script(registry_guard)` with `1 (factory_policy, "REGISTRY")`.
   - `magic`, `wire_version`, and `factory_policy` MUST remain unchanged.
4. **`UpdateTemplates` (Tag `0`):**
   - `admin` and `deployer` MUST remain unchanged.
   - `approved_templates'` MUST have `1..16` entries with strictly unique `template_version` values.
   - Setting `active = False` on an older template immediately blocks new `RegisterVault` deployments and `ExecuteUpdate` upgrades onto that template **without breaking, pausing, or invalidating any existing vault** already running that `module_set`.
   - `metadata_uri` (`bounded_bytes`, chunked `<= 64 B` if `> 64 B`) MAY be updated.
5. **`RotateAdmin` (Tag `1`):**
   - `deployer`, `approved_templates`, and `metadata_uri` MUST remain unchanged.
   - Updates `admin` to the new `RoleAuth` credential.
6. **`RotateDeployer` (Tag `2`):**
   - `admin`, `approved_templates`, and `metadata_uri` MUST remain unchanged.
   - Updates `deployer` to the new `option<role_auth>` (rotating curator deployment authority or switching between curated `Some(auth)` and open `None`).

### 2.5 $O(1)$ Vault Discovery & Permissionless Standalone Support

```text
  Query all UTxOs carrying policy F (factory_policy)
    ├── AssetName == "REGISTRY"   ──► RegistryDatum (admin, deployer, approved_templates, metadata_uri)
    └── AssetName == vault_id (28B) ─► ConfigDatum UTxO at config_guard
                                         ├── terms, modules, governance, share_profile
                                         └── Query 1 (vault_id, "STATE") at state_guard ──► Live StateDatum
```

- **$O(1)$ Discovery From Any Chain Tip:** Given any curator's `factory_policy` $F$, wallets and indexers enumerate every active vault deployed by that curator in a single policy-indexed UTxO lookup — no genesis scanning or centralized off-chain directory required. Every non-`"REGISTRY"` asset name under $F$ is directly the 28-byte `vault_id`, and the UTxO holding it *is* the vault's live `ConfigDatum`.
- **Permissionless Standalone Vaults (`factory_policy == None`):** Vaults deployed without a factory remain first-class citizens of CVS-3. Indexers discover and track standalone vaults via explicit `vault_id` configuration, genesis `"CONFIG"` + `"STATE"` mint observation, or on-demand share-asset lookup (`GET /v1/discover?share=...`).

---

## 3. CIP-68 `(333)` & CIP-25 v2 Metadata Standard

### 3.1 `Cip68Default(label)` (`share_token_profile` Tag `0`)

```cddl
; Tag 0 (#6.121): Cip68Default
#6.121([label: share_label]) ; share_label = bytes .size (1..28)
```

Under `Cip68Default(label)`, a vault with policy $P = \text{vault\_id}$ uses CIP-67 4-byte prefixes ([wire.cddl](./vectors/wire.cddl)):
- **Reference NFT `(100)`:** `(P, 0x000643b0 ++ label)` — non-fungible, exact quantity `1`.
- **Fungible Share Token `(333)`:** `(P, 0x0014df10 ++ label)` — fungible supply tracked in `StateDatum.economic_supply`.
- Because `1 <= len(label) <= 28`, the combined asset name length is strictly `5..32` bytes (always valid under Cardano's 32-byte `AssetName` limit).

#### Genesis Rules (`vault_mint::InitializeVault` Delegated to `config_guard.withdraw(InitVaultRedeemer)`)
To keep per-vault `vault_mint(seed)` compact ([CVS-CORE.md §2.4](./CVS-CORE.md)), `vault_mint` Tag `0` (`InitializeVault(config_output, state_output, metadata_output)`) verifies ONLY the exact mint quantities (`+1 (P, "CONFIG")`, `+1 (P, "STATE")`, and `+1 (P, 0x000643b0 ++ label)` when `metadata_output == Some(_)`, with **zero `(333)` share tokens** minted at genesis) and **delegates all structural CIP-68 datum validation to global withdraw-zero `config_guard.withdraw(InitVaultRedeemer)`**!

When `terms.share_profile == Cip68Default(label)` (or whenever `metadata_output == Some(ix)` on `Cip113Programmable`), `config_guard.withdraw(InitVaultRedeemer)` MUST require:
1. For `Cip68Default`: `metadata_output == Some(ix)` (mandatory).
2. `tx.outputs[ix]` has valid address with payment credential `Script(config.modules.metadata_guard)`, `reference_script == None`, carries `1 (P, 0x000643b0 ++ label)` (and zero other non-ADA tokens), and carries a structurally valid duplicate-key-free inline CIP-68 datum:
   ```text
   Constr 0 [
     metadata_map: Map<ByteArray, Data>,
     version:      1,
     extra:        Data   ; Canonical Constr 0 [] (#6.121([])) when unused
   ]
   ```
3. `metadata_map` has strictly unique `ByteArray` keys and contains all REQUIRED keys below, with `decimals` in `0..18`, `cvs_standard == "CVS-3"`, and lowercase-hex `vault_id`, `underlying_policy`, `underlying_name`, `factory_policy` matching `ConfigDatum`.

#### Canonical CIP-68 `(333)` Fungible Token Metadata Map Keys
Keys in `metadata_map` are UTF-8 encoded `ByteArray`s (values `> 64` bytes MUST use indefinite-length `<= 64`-byte `bounded_bytes` chunks). Per the official CIP-68 `(333)` Fungible Token standard, **`logo`** is the primary icon key:

| Key (UTF-8) | Plutus Data Type | Requirement | Description |
|---|---|---|---|
| `name` | `ByteArray` (UTF-8) | **REQUIRED** | Human-readable vault share name (e.g., `"Example ADA Yield Vault"`). |
| `ticker` | `ByteArray` (UTF-8) | **REQUIRED** | Short uppercase share ticker (e.g., `"svADA"`). |
| `decimals` | `Int` (`0..18`) | **REQUIRED (Immutable)** | Display decimal places for share quantities. **Locked immutable** after genesis to block $10^{12}\times$ decimal-spoofing attacks. |
| `description` | `ByteArray` (UTF-8) | **REQUIRED** | Concise vault strategy / share description. |
| `logo` | `ByteArray` (UTF-8 URI) | **REQUIRED** | Primary CIP-68 `(333)` FT display icon URI (`ipfs://...`, `https://...`, or `data:image/...`). |
| `image` | `ByteArray` (UTF-8 URI) | Optional | Optional compatibility alias for NFT-style wallet parsers; if present, MUST match `logo`. |
| `url` | `ByteArray` (UTF-8 URI) | Optional | Project or vault dashboard URL. |
| `cvs_standard` | `ByteArray` (UTF-8) | **REQUIRED (Immutable)** | Literal UTF-8 string `"CVS-3"` (`0x4356532d33`). |
| `vault_id` | `ByteArray` (UTF-8 hex) | **REQUIRED (Immutable)** | Lowercase 56-char hex of 28-byte `vault_id` $P$. |
| `underlying_policy` | `ByteArray` (UTF-8 hex) | **REQUIRED (Immutable)** | Lowercase 56-char hex of `underlying` policy, or `""` (empty bytes) for `Ada`. |
| `underlying_name` | `ByteArray` (UTF-8 hex) | **REQUIRED (Immutable)** | Lowercase hex of `underlying` asset name, or `""` (empty bytes) for `Ada`. |
| `factory_policy` | `ByteArray` (UTF-8 hex) | **REQUIRED (Immutable)** | Lowercase 56-char hex of `F` when `Some(F)`, or `""` when standalone (`None`). |

> **Source-of-Truth Rule:** Cryptographic verification by validators and SDKs MUST always read `vault_id`, `underlying`, and `factory_policy` from `ConfigDatum`. The CIP-68 extension keys exist for wallet/explorer attribution and consistency checks.

#### Governed Metadata Updates (`metadata_guard`, `metadata_action` Tags `0..1`)
`metadata_guard` is an unparameterized global spend validator whose spend redeemer is `metadata_action` ([wire.cddl §5.9](./vectors/wire.cddl)):
```cddl
metadata_action =
    #6.121([metadata_output: uint])    ; 0: UpdateMetadata
  / #6.122([state_input_ref: out_ref]) ; 1: BurnOnClose
```
- **`UpdateMetadata(metadata_output)` (Tag `0`):**
  1. Extract `(P, 0x000643b0 ++ label)` from the spent input (Role-Before-Datum).
  2. Locate `ConfigDatum` carrying `1 (P, "CONFIG")` at `Script(config.modules.config_guard)` in `tx.reference_inputs` (verifying `config.modules.metadata_guard == own_hash`).
  3. Require `config.governance.metadata_authority == Some(auth)` and `verify_role_auth(auth, tx)`. (If `metadata_authority == None`, updates are **permanently rejected** — metadata is immutable.)
  4. Enforce `zero_vault_mint` (no vault mint/burn during metadata updates), and verify `tx.outputs[metadata_output]` preserves the **exact input address** (`out.address == own_in.output.address`, preserving both `Script(metadata_guard)` and any stake credential), has **`out.reference_script == None`**, carries exact `1 (P, 0x000643b0 ++ label)` (and zero other non-ADA tokens), and carries a structurally valid **duplicate-key-free** inline datum `Constr 0 [metadata_map', 1, extra']` (canonical `extra' = Constr 0 []` when unused), preserving **all six immutable keys**:
     - **`decimals`** (preventing compromised metadata keys from spoofing display scale by $10^{12}\times$), AND
     - the five CVS-3 identity keys (`cvs_standard`, `vault_id`, `underlying_policy`, `underlying_name`, `factory_policy`).
  5. Verify required mutable keys (`name`, `ticker`, `description`, `logo`) remain present in `metadata_map'`.
- **`BurnOnClose(state_input_ref)` (Tag `1`) — Terminal Reference NFT Burn (`FinalizeClose`):**
  1. Permitted ONLY when `state_input_ref` (carrying `1 (P, "STATE")`) is spent in `tx.inputs` AND `tx.mint` simultaneously burns **`-1 (P, "STATE")`** AND **`-1 (P, "CONFIG")`** AND **`-1 (P, 0x000643b0 ++ label)`**.
  2. Allows clean reclamation of the metadata UTxO min-ADA during `FinalizeClose` even when `metadata_authority == None`.

### 3.2 Optional CIP-25 v2 Transaction Metadata (`label 721`)

Because the CIP-67 `(333)` fungible prefix `0x0014df10` contains byte `0xdf` — which is **invalid UTF-8** — CIP-25 v1 text keys cannot encode binary CIP-67 share asset names. Any optional CIP-25 fallback metadata under CBOR auxiliary-data label `721` **MUST use CIP-25 v2 (`"version": 2`)** with **raw CBOR `bytes` keys** for policy ID and asset name, and **`<= 64`-byte chunked text arrays** for any string value exceeding Cardano's 64-byte metadata string limit:

```cddl
; CBOR Auxiliary Data label 721 (CIP-25 v2 — raw bytes keys!)
{
  721: {
    h'<28-byte-policy-id>': {
      h'<raw-binary-asset-name>': {         ; e.g., h'000643b0' || label OR h'0014df10' || label
        "name":        "Example ADA Yield Vault",
        "ticker":      "svADA",
        "decimals":    6,
        "image":       "ipfs://...",        ; Chunked array ["ipfs://...", "..."] if > 64 bytes
        "description": ["Chunk 1 (<=64B)", "Chunk 2 (<=64B)"],
        "cvs_standard": "CVS-3"
      }
    },
    "version": 2
  }
}
```

- **Attachment Timing (Zero Shares Minted at Genesis):** Because `InitializeVault` mints `0` fungible `(333)` shares (`economic_supply == 0`), deployers attaching CIP-25 v2 metadata SHOULD:
  1. Target the `(100)` reference NFT `(vault_id, 0x000643b0 ++ label)` in the `InitializeVault` genesis transaction, **and/or**
  2. Attach CIP-25 v2 metadata targeting the `(333)` share token (`(vault_id, 0x0014df10 ++ label)` for `Cip68Default`, or `(share_policy, 0x0014df10 ++ label)` for `Cip113Programmable`) in the **first share-minting transaction** (`economic_supply: 0 -> >0`) so legacy CIP-25 indexers that bind label `721` strictly to minting transactions pick it up.
- **Strictly Non-Authoritative:** CIP-25 v2 metadata is display-only. Indexers and SDKs MUST treat `ConfigDatum` and the CIP-68 `(100)` datum as authoritative and MUST NEVER derive economic terms from label `721`.
- **Verifier Compatibility:** The Generalized Conway Pre-Signing Wallet-Effects Verifier (§5.3) explicitly permits declared `auxiliary_data` carrying verified label `721`.

---

## 4. CIP-113 Programmable Token Integration (Real CIP-113 Architecture & Escrow Security)

### 4.1 CIP-113 Protocol Reference & Regulated Underlying Custody (`underlying_cip113`)

Under Cardano's `cardano-foundation/cip113` Programmable Tokens standard, circulating programmable tokens MUST remain locked at the global **`programmable_logic_base`** (`pl_base`) payment script, with each holder's credential placed in the inline **staking credential** (`Address(Script(pl_base), Some(Inline(holder_cred)))`). Every spend from `pl_base` requires the global coordinator **`programmable_logic_global`** (`pl_global`) in `tx.withdrawals`, which resolves the token's substandard validators from CIP-113's `RegistryNode` linked list (`registry_policy`) and `protocol_params` NFT (`protocol_params_policy`).

```cddl
; Full CIP-113 protocol reference (wire.cddl §1)
cip113_protocol_ref = #6.121([
  programmable_logic_base:   hash28,
  programmable_logic_global: hash28,
  protocol_params_policy:    hash28,
  registry_policy:           hash28
])
```

Because [CVS-CORE.md §1.1](./CVS-CORE.md) prohibits blanket `tx.withdrawals == []` and `key_input`-only bans, **every CVS-3 vault natively supports CIP-113 programmable tokens (regulated stablecoins, tokenized T-bills, compliant RWAs) as `terms.underlying`** by setting `terms.underlying_cip113 = Some(ref)`:

#### 1. Vault Companion Custody Conservation (`vault_mint.withdraw` / `vault_mint.publish` + Active Logic Module)
- `StateDatum` (carrying `1 (P, "STATE")` + `V_state(ADA) == storage_lovelace` + any non-CIP-113 Tier-1 receipts) stays at `Address(Script(state_guard), terms.stake_ref)`.
- The vault's CIP-113 underlying balance (`idle_assets`) — and any CIP-113 Tier-1 receipt tokens held by a `ManagedVault` — lives in companion custody UTxO(s) at:
  $$\text{Address}(\text{Script}(\text{ref.programmable\_logic\_base}),\; \text{Some}(\text{Inline}(\text{Script}(\text{vault\_id}))))$$
- **Canonical Per-Vault Withdraw & Publish Redeemers ([wire.cddl §5.2](./vectors/wire.cddl)):**
  ```cddl
  vault_withdraw_redeemer = #6.121([
    state_input_ref: out_ref ; Verifies 1 (P, "STATE") spent; logic module enforces companion PLB conservation
  ])

  vault_publish_redeemer = #6.121([]) ; Allows UnRegCert ONLY when burning -1 STATE && -1 CONFIG on FinalizeClose
  ```
- **Conway Registration, `fee_recipient` & Certifying Lifecycle ([CVS-CORE.md §2.3–§2.4, §7.2](./CVS-CORE.md)):**
  - At `InitializeVault`, `config_guard.withdraw(InitVaultRedeemer)` verifies `custody_output == Some(c_ix)` anchors an initial companion UTxO at `Address(Script(pl_base), Some(Inline(Script(P))))` with `reference_script == None` holding `0` underlying and zero non-ADA tokens, and `RegCert(Script(P))` is registered on-chain.
  - **CIP-113 `fee_recipient` Routing (`ClaimUnderlying`):** When claiming CIP-113 underlying fees via `FeeClaimMode::ClaimUnderlying` (`admin_logic::CollectFees` or `managed_logic::CheckpointNAV`), if `terms.fees.fee_recipient` is not already a valid non-aliasing PLB address (`Address(Script(ref.programmable_logic_base), Some(Inline(cred)))` with `cred != Script(P)`), the payout routes to `Address(Script(ref.programmable_logic_base), Some(Inline(fee_recipient.payment)))`.
  - `vault_mint.publish(VaultPublishRedeemer)` MUST reject ALL delegation/vote certificates (preventing staking rewards from poisoning `Withdraw(Script(P)) == 0`) and permit `UnRegCert(Script(P))` **ONLY** in a `FinalizeClose` transaction burning `-1 (P, "STATE") && -1 (P, "CONFIG")`.
- **Strict Custody Conservation Invariants:** Whenever `terms.underlying_cip113 == Some(ref)`, `vault_mint.withdraw(VaultWithdrawRedeemer(state_input_ref))` checks that `1 (P, "STATE")` is spent at `state_input_ref`, and the active `State`-mutating logic module MUST enforce across all inputs and outputs at `custody_addr = Address(Script(pl_base), Some(Inline(Script(P))))`:
  1. **Exact Underlying Delta & Tier-1 Receipt Conservation:** Let $\Delta_{\text{u}} = \text{idle\_assets}' - \text{idle\_assets}$. Net change in `terms.underlying` across all companion custody UTxOs at `custody_addr` MUST equal exact $\Delta_{\text{u}}$, continuing outputs MUST have `reference_script == None`, non-underlying CIP-113 Tier-1 receipts MUST be strictly conserved (`other_out == other_in` on non-strategy ops), and no non-`StateDatum` `Script(_)` input staked to `Script(P)` outside `custody_addr` may be spent.
  2. **Companion ADA Preservation:** Continuing companion custody ADA MUST satisfy:
     $$V_{\text{custody\_out}}(\text{ADA}) \ge V_{\text{custody\_in}}(\text{ADA})$$
     (on `FinalizeClose`, replaced by grief-proof `verify_cip113_companion_sweep`: `sum_in_u >= idle_assets && sum_in_ada > 0 && sum_out == 0`).
  3. **Zero-Delta Withdrawal Prohibition & Normative Carve-Outs ([CVS-CORE.md §4.2](./CVS-CORE.md)):** `Withdraw(Script(P)) = 0` is **strictly forbidden** whenever `terms.underlying_cip113 == None` or $\Delta_{\text{u}} == 0$ (blocking attacks that trigger `Withdraw(Script(P))` during zero-underlying-delta transitions such as `SetPause`, `TopUpReserve`, `CheckpointNAV` without `ClaimUnderlying`, or `a_out == 0` wipeouts to manipulate companion UTxOs), **EXCEPT** on:
     - **`lifecycle_logic::FinalizeClose`:** permits `Withdraw(Script(P)) = 0` when $\Delta_{\text{u}} == 0$ so the residual companion UTxO sweeps cleanly to `sweep_output` alongside `UnRegCert(Script(P))` in the same Conway transaction (where withdrawals execute before certificates); and
     - **`managed_logic` Tier-1 receipt burn/swap operations `Unwind(None, _)` and `Rebalance` only (`receipt_mode == 0`, `allow_zero_delta_withdraw = True`):** permits `Withdraw(Script(P)) = 0` when $\Delta_{\text{u}} == 0$ to move CIP-113 Tier-1 receipt tokens held at `Address(Script(pl_base), Some(Inline(Script(P))))` (still enforcing exact underlying delta $\Delta_{\text{u}}$ and `V_custody_out(ADA) >= V_custody_in(ADA)`). Zero-delta `Withdraw(Script(P))` is **strictly forbidden** on `Allocate`, `Harvest`, `Unwind(Some(_), _)`, and `CheckpointNAV`.
  4. **CIP-113 Global Coordination:** Every transaction spending a companion custody UTxO includes `Withdraw(Script(P)) = 0` (`VaultWithdrawRedeemer`) + `Withdraw(Script(ref.programmable_logic_global)) = 0` + the token's transfer substandard withdrawal + required `protocol_params` / `RegistryNode` reference inputs.

#### 2. Request & Claim Escrow Datums & Conservation (Global Conservation & Anti-Orphaning)
Because `request_guard` and `claim_script` are globally shared scripts across all users and vaults, a naive "minimal withdraw handler" checking only that *some* datum UTxO is spent would allow an attacker to pair a trivial 1-ADA request/claim of their own with **every victim's** CIP-113 escrow UTxO at `Address(Script(pl_base), Some(Inline(Script(own_hash))))` and drain 100% of escrowed CIP-113 funds in one transaction. Conversely, if a paired `RequestDatum` UTxO is spent alone during `ExpiryRefund` or `CancelRequest`, an escrow UTxO carrying only an `OutRef` pointer would become permanently orphaned.

CVS-3 **eliminates both exploits completely** via canonical companion escrow datums (`RequestEscrowDatum` Tag `6` and `ClaimEscrowDatum` Tag `7`), typed `RequestWithdrawRedeemer` dispatch, and strict global escrow conservation in BOTH `request_guard.withdraw` and `claim_script.withdraw`:

1. **Canonical Companion Escrow Datums & `RequestWithdrawRedeemer` ([wire.cddl §3, §5.1](./vectors/wire.cddl)):**
   ```cddl
   ; Tag 6 (#6.127): RequestEscrowDatum at Address(Script(pl_base), Some(Inline(Script(request_guard))))
   request_escrow_datum = #6.127([
     magic:             magic_bytes,
     wire_version:      wire_version,
     pair_output_index: uint,            ; Output index of paired RequestDatum in same creation tx
     recovery:          recovery_header  ; Enables standalone CancelRequest/ExpiryRefund if RequestDatum spent alone!
   ])

   ; Tag 7 (#6.1280): ClaimEscrowDatum at Address(Script(pl_base), Some(Inline(Script(claim_script))))
   claim_escrow_datum = #6.1280([
     magic:              magic_bytes,
     wire_version:       wire_version,
     claim_output_index: uint,           ; Output index of paired ClaimDatum in same settlement tx
     request_ref:        out_ref         ; Matches ClaimDatum.request_ref
   ])

   ; Request guard CIP-113 companion escrow withdraw-zero redeemer (wire.cddl §5.1)
   request_withdraw_redeemer =
       #6.121([])                        ; 0: RecoveryConservation (paired OR standalone Cancel/ExpiryRefund!)
     / #6.122([batch_logic: hash28])     ; 1: SettlementConservation (1-to-1 bound to batch_logic!)
   ```
   - **`RequestEscrowDatum` (Tag `6`, `#6.127`):** Pairs deterministically to its `RequestDatum` via same-tx `(escrow_in.out_ref.tx_id, pair_output_index)` (zero Blake2b-256 `OutRef` circularity) **AND** embeds `recovery: recovery_header` so an escrow UTxO is **always** independently recoverable via `CancelRequest` or `ExpiryRefund` even if its paired `RequestDatum` was spent alone!
   - **`ClaimEscrowDatum` (Tag `7`, `#6.1280`):** Pairs deterministically 1-to-1 to its `ClaimDatum` via `(escrow_in.out_ref.tx_id, claim_output_index) == claim_in.out_ref` **AND** `escrow.request_ref == claim.request_ref`.
2. **Exhaustive Global Conservation Across Every Spent Escrow Input:**
   - `request_guard.withdraw(RequestWithdrawRedeemer)` and `claim_script.withdraw(ClaimLogicRedeemer)` MUST scan **EVERY** spent input in `tx.inputs` whose stake credential is `Some(Inline(Script(own_hash)))` (no partial scans) and enforce:
     - **`request_guard.withdraw(RecoveryConservation)` (Tag `0`):** Rejects if any `request_guard` spend uses `DelegateToLogic`. For every spent `RequestEscrowDatum` input $e$:
       - **Paired Recovery:** If the paired `RequestDatum` at `req_ref = (e.out_ref.tx_id, e.pair_output_index)` is co-spent in `tx.inputs` (with matching `recovery`), 100% of combined `RequestDatum` + escrow value ($V_{\text{req}} + V_e$, componentwise) MUST arrive at `recovery.refund_address` in the datum-tagged `refund_output` carrying `InlineDatum(req_ref)`.
       - **Standalone Recovery (Zero-Orphan Guarantee):** If `req_ref` is NOT in `tx.inputs` (e.g., previously spent alone by `ExpiryRefund` or `CancelRequest`), `request_guard.withdraw` authorizes directly against `e.recovery` (`verify_role_auth(e.recovery.controller, tx)` OR finite `tx_lower >= e.recovery.deadline_posix_ms`) and requires a disjoint output at `e.recovery.refund_address` carrying `InlineDatum(e.out_ref)` preserving 100% of $V_e$ componentwise!
     - **`request_guard.withdraw(SettlementConservation(batch_logic))` (Tag `1`):** Bound 1-to-1 to `Withdraw(Script(batch_logic)) = 0`; every spent `RequestEscrowDatum` input $e$ MUST pair 1-to-1 via `(e.out_ref.tx_id, e.pair_output_index)` to a validated `entry.request_ref` in `batch_logic_redeemer.entries` (any unmatched or foreign-vault escrow input immediately fails the transaction).
       - **Unified Carry-ADA Pool (aligned with [CVS-ASYNC.md §4.6](./CVS-ASYNC.md)):** During `batch_logic` settlement, each paired escrow's `offered` CIP-113 tokens flow into the validated settlement outputs (vault PLB custody, burned/netted shares, `ClaimEscrowDatum` / `DirectDelivery` outputs, or Tier-2 remainder `RequestEscrowDatum`), while its companion ADA $V_e(\text{ADA})$ joins the entry's **unified carry pool**:
         $$P_{\text{ada}} = \text{carry\_lovelace} + V_e(\text{ADA}) + \text{topup\_lovelace}$$
         which funds the user's resulting `ClaimDatum` + paired `ClaimEscrowDatum` outputs (or `DirectDelivery` output, and any Tier-2 pro-rata remainder `RequestDatum` + `RequestEscrowDatum` split) cleanly without double-counting or stranding $V_e(\text{ADA})$.
     - **`claim_script.withdraw` (`ClaimLogicRedeemer`):** Every spent `ClaimEscrowDatum` input $e$ MUST pair 1-to-1 via `(e.out_ref.tx_id, e.claim_output_index) == entry.claim_ref && e.request_ref == claim.request_ref` to a validated `ClaimDatum` input in `entries` (any unmatched escrow input fails the tx). Conversely (reverse anti-orphaning guard), for every validated `ClaimDatum` input `c` in `entries`, whenever `V_claim(claim.asset) < claim.economic_quantity`, `claim_script.withdraw` MUST require its unique paired `ClaimEscrowDatum` input `e_c` to be co-spent in `tx.inputs` (preventing standalone delivery of a CIP-113 `ClaimDatum` from permanently orphaning its paired `ClaimEscrowDatum`). Across every entry, 100% of combined `V_claim + V_esc + entry.topup_lovelace` (including `claim.economic_quantity`) MUST arrive at `claim.receiver` in the validated `entry.receiver_output` carrying `InlineDatum(entry.claim_ref)`.
3. **Conway `publish` Hardening:** Both `request_guard` and `claim_script` implement `publish(_redeemer, _cert, _tx) { False }` ([CVS-CORE.md §2.3](./CVS-CORE.md)) so their registered stake credentials can never be deregistered or poisoned with staking rewards.
4. **Custody Script Allowlisting:** For CIP-113 assets enforcing sender/receiver allowlists, the issuer allowlists `Script(vault_id)`, `Script(request_guard)`, and `Script(claim_script)`.

### 4.2 Real CIP-113 Programmable Share Profile (`Cip113Programmable`, Tag `1`)

In real CIP-113, every programmable token policy MUST be an instance of CIP-113's **`issuance_mint(pl_base, issuance_logic)`** policy, which enforces that every minted unit under that policy lands at `programmable_logic_base`. Reusing `vault_id` ($P$) as the share policy would be incompatible with real CIP-113 because `CONFIG`, `STATE`, and `(100)` beacons MUST reside at `config_guard`, `state_guard`, and `metadata_guard` — NOT `pl_base`.

CVS-3 therefore uses a **separate CIP-113 `share_policy`** ([wire.cddl §1](./vectors/wire.cddl)):

```cddl
; Tag 1 (#6.122): Cip113Programmable
#6.122([
  label:                 share_label,
  share_policy:          hash28,              ; Separate CIP-113 issuance_mint(pl_base, issuance_logic) policy!
  protocol:              cip113_protocol_ref,
  issuance_logic:        hash28,              ; Spec role cvs_substandard_issue_logic (reference validator: cip113_issuance)
  transfer_validator:    hash28,              ; Substandard transfer_logic_script (invoked on PLB spends)
  third_party_validator: option<hash28>       ; Optional third_party_transfer_logic_script
])
```

1. **Strict Policy Separation (Beacons vs. Shares):**
   - **`vault_id` ($P = \text{hash}(\text{vault\_mint}(\text{seed}))$):** Mints **ONLY** the vault beacons `(P, "CONFIG")`, `(P, "STATE")`, and optional CIP-68 `(100)` reference NFT `(P, 0x000643b0 ++ label)` at `metadata_guard`. `vault_mint::DelegateSupplyUpdate` is never invoked for `Cip113Programmable` (`tx.mint[P]` MUST be empty on all supply-updating transitions).
   - **`share_policy` (`hash(issuance_mint(protocol.programmable_logic_base, issuance_logic))`):** Separate CIP-113 minting policy for fungible shares **`(share_policy, 0x0014df10 ++ label)`**, registered in CIP-113's global `RegistryNode` linked list (`protocol.registry_policy`) pointing to `(transfer_validator, third_party_validator)`.
   - All circulating shares sit exclusively at `Address(Script(protocol.programmable_logic_base), Some(Inline(holder_cred)))` (for user receivers, `fee_recipient`, and paired `request_guard` / `claim_script` escrow).

2. **Mint / Burn Flow (`issuance_mint` -> `issuance_logic`, NOT `transfer_validator`!):**
   - On every transaction with non-zero share supply delta ($\Delta S \neq 0$) in `sync_logic`, `batch_logic`, `admin_logic::CollectFees(ClaimFeeShares)` (`DirectCustody`), `admin_logic::InsolventWipeoutRedeem`, and `managed_logic::CheckpointNAV(Some(ClaimFeeShares))` (NOT `lifecycle_logic::ExecuteUpdate` or `epoch_logic::LockEpochReady`, which accrue fees purely into `FeeState.owed_fees` and never mint shares!):
     - `tx.mint[share_policy]` executes CIP-113's `issuance_mint(pl_base, issuance_logic)`, which verifies minted outputs target `Script(protocol.programmable_logic_base)` and invokes **`Withdraw(Script(issuance_logic)) = 0`** (spec role `cvs_substandard_issue_logic`, implemented by the reference validator **`cip113_issuance`**).
     - **`issuance_logic` (spec role `cvs_substandard_issue_logic`; reference validator `cip113_issuance`, parameterized by `vault_id` $P$):**
       - **Cryptographic `ConfigDatum` Binding:** MUST project `ConfigDatum` (`terms.share_profile == Cip113Programmable { share_policy, issuance_logic == own_hash }`) so unbound or `Cip68Default` vaults can never spoof `issuance_logic`.
       - **Genesis CIP-113 `RegistryInsert` Path:** When `1 (P, "STATE")` is NOT spent in `tx.inputs`, reads `ConfigDatum` from `tx.outputs` and permits atomic CIP-113 `RegistryNode` insertion during `InitializeVault` ONLY when **`tx.mint[P]["STATE"] == +1 && tx.mint[P]["CONFIG"] == +1 && tx.mint[share_policy] == empty`** (guaranteeing strictly zero tokens minted under `share_policy` at genesis).
       - **Normal Supply Updates:** When `1 (P, "STATE")` IS spent in `tx.inputs`, reads `ConfigDatum` strictly from `tx.reference_inputs` (rejecting PV10 overlap) and enforces `tx.mint[P]["STATE"] == 0` (defense-in-depth rejection on `FinalizeClose`!).
     - The active CVS logic module verifies `tx.mint[share_policy]` equals exact $\Delta S$ `(share_policy, 0x0014df10 ++ label)`, `tx.mint[P] == empty`, and `Withdraw(Script(issuance_logic))` is present whenever $\Delta S \neq 0$.
     - **CIP-113 `fee_recipient` Routing (`FeeClaimMode`, [CVS-CORE.md §2.4, §5.2](./CVS-CORE.md)):** When claiming a CIP-113 asset via bulk `FeeClaimMode` — `0: ClaimUnderlying` (when `underlying_cip113 == Some(u_ref)`, `pl_base = u_ref.programmable_logic_base`) or `1: ClaimFeeShares` (when `share_profile == Cip113Programmable(sp)`, `pl_base = sp.protocol.programmable_logic_base`) — if `terms.fees.fee_recipient` is not already a PLB address (`Address(Script(pl_base), Some(Inline(_)))`), route the payout to `Address(Script(pl_base), Some(Inline(fee_recipient.payment)))`.
     - **Important:** Pure share mints (where no existing PLB share UTxOs are spent) invoke **`issuance_logic`** — they do **NOT** invoke `transfer_validator`!

3. **Transfer / Spend Flow (`programmable_logic_base` -> `programmable_logic_global` -> `transfer_validator` / `third_party_validator`):**
   - Whenever existing PLB share UTxOs are spent (secondary wallet transfers, `Withdraw`/`Redeem` spending user shares, `Request` creation locking shares at `request_guard`, `Batch` spending shares from `request_guard` including $\Delta S = 0$ intra-batch netting, or `Claim` delivery from `claim_script`), `programmable_logic_base` invokes **`Withdraw(Script(protocol.programmable_logic_global)) = 0`**.
   - `programmable_logic_global` reads `share_policy`'s `RegistryNode` (`protocol.registry_policy`) and invokes **`Withdraw(Script(transfer_validator)) = 0`** (holder-authorized transfer rules) OR **`Withdraw(Script(third_party_validator)) = 0`** (regulatory freeze, seizure, or court-ordered forced transfer between holder addresses without altering `economic_supply` or touching `StateDatum`).

### 4.3 Handling Frozen or Blacklisted Receivers on Async Settlement

In regulated vaults, a user's `receiver` address (`Address(Script(pl_base), Some(Inline(user_cred)))`) may become frozen or blacklisted *after* submitting an async `Request` and *before* batch settlement. A single non-compliant receiver MUST NEVER halt vault batch processing for compliant users.

| Async Path | Behavior When `receiver` Is Frozen / Blacklisted | Liveness & Recovery Guarantee |
|---|---|---|
| **`FundedClaim` (`delivery_mode = 0`, RECOMMENDED for `Cip113Programmable`)** | `batch_logic` mints shares via `issuance_mint` -> `issuance_logic` (or extracts redeemed CIP-113 underlying via `pl_global` -> `transfer_validator`) into a paired `ClaimDatum` + CIP-113 escrow UTxO locked at `Address(Script(pl_base), Some(Inline(Script(claim_script))))` (an allowlisted protocol escrow credential, NOT the user's address). **Settlement succeeds cleanly.** | **Full batch isolation.** `State` advances and all other requests settle normally. Subsequent `claim_script.withdraw` delivery invokes `pl_global` -> `transfer_validator`, blocking ONLY that individual `Claim` until the receiver is unfrozen or reassigned via `third_party_validator`. |
| **`DirectDelivery` (`delivery_mode = 1`)** | `batch_logic` outputs directly to `receiver`; `issuance_logic` (on mint) or `transfer_validator` (on PLB transfer) rejects paying a frozen/blacklisted `receiver`. | **Deterministic Keeper Skipping.** `@cvs/keeper` MUST pre-filter candidate requests against CIP-113 compliance state (and UPLC simulation), skipping non-compliant `DirectDelivery` requests so compliant requests settle without stalling. UIs/SDKs SHOULD default `Cip113Programmable` vaults to `FundedClaim`. |
| **`CancelRequest` (`guard_redeemer` Tag `1`) & `ExpiryRefund` (`guard_redeemer` Tag `2`)** | Unsettled/skipped requests remain locked at `request_guard` (+ paired PLB escrow) completely decoupled from `StateDatum`. | `controller` MAY cancel at any time (`CancelRequest`), and anyone MAY refund to `recovery.refund_address` after `deadline_posix_ms` (`ExpiryRefund`). If a frozen CIP-113 escrow cannot move to a frozen `refund_address`, funds stay safely isolated at `request_guard` (zero impact on `State` or `FinalizeClose` once past `deadline_posix_ms`) until unfrozen or recovered via `third_party_validator`. |

---

## 5. Off-Chain SDK Architecture (`@cvs/*`), Blaze Adapter & Conway Verifier

### 5.1 Workspace Package Graph (10 Packages: 9 Publishable + Private `@cvs/testing`)

All publishable SDK and adapter packages ship as dual-typed **ESM (`.js` + `.d.ts`)** modules with strict separation between pure zero-WASM portable libraries (`@cvs/core`, `@cvs/client`), blueprint/codec packages (`@cvs/schemas`), transaction & operational packages (`@cvs/tx`, `@cvs/indexer`, `@cvs/keeper`, `@cvs/deploy`), and isolated protocol adapters (`@cvs/adapter-liqwid`, `@cvs/adapter-sundaeswap-v4`):

```text
  @cvs/core                  (STRICT: pure TS, 0 Node globals, 0 WASM — browser/edge/Node)
     ▲
     ├── @cvs/schemas        (0 Node globals; @lucid-evolution/uplc WASM for UPLC parameterization)
     │      ▲
     │      ├── @cvs/tx      (TxAdapter port, Blaze ref adapter [delegated ExUnits], presets, Verifier)
     │      │      ▲
     │      │      ├── @cvs/indexer            (Ogmios ChainSync, 16-table SQLite/PG, OpenAPI v1 server)
     │      │      ├── @cvs/deploy             (idempotent deployment orchestrator, manifest verifier, CLI)
     │      │      ├── @cvs/adapter-liqwid     (isolated Liqwid V2 qToken reference adapter)
     │      │      └── @cvs/adapter-sundaeswap-v4 (isolated SundaeSwap V4 CLMM Tier-2 reference adapter)
     │      │
     ├── @cvs/client         (STRICT: pure TS, 0 Node globals, 0 WASM — browser/edge OpenAPI v1 client)
     │      ▲      ▲
     │      └───┬──┘
     │          └── @cvs/keeper   (async batch packer, Tier-2 epoch keeper, NAV publisher, claim/harvest daemon)
     │
     └── @cvs/testing        (private: native aiken tx simulate UPLC harness, Aiken-vs-TS parity, spec-drift)
```

### 5.2 Package Responsibilities & Constraints

1. **`@cvs/core` (Strict Zero-Node-Globals, Zero-WASM):**
   - MUST NOT import Node built-ins (`fs`, `path`, `crypto`, `Buffer`, `process`) or WASM modules; MUST execute identically in browsers, Cloudflare Workers/Deno/Bun, and Node.js.
   - **128-Bit Exact Math:** Implements all [CVS-CORE.md §4–§5](./CVS-CORE.md) equations in native `BigInt` with explicit range checks (`UQty` $\in [0, 2^{128}-1]$, `SQty` $\in [-(2^{128}-1), 2^{128}-1]$): `convertToSharesDown/Up`, `convertToAssetsDown/Up`, `feeRaw`, `feeTotal`, `previewDeposit`, `previewMint`, `previewWithdraw`, `previewRedeem`, zero-griefing remainder-preserving management fee + virtual-offset HWM accrual into unified `FeeState.owed_fees` + bulk `FeeClaimMode` (`0: ClaimUnderlying` / `1: ClaimFeeShares` ceil-settled) + re-entry bootstrap ratchet, `InsolventWipeoutRedeem`, and NAV-vs-liquidity `maxDeposit`/`maxMint`/`maxWithdraw`/`maxRedeem`/`maxWipeoutRedeem`.
   - **Canonical `CVS-WIRE-3` Iterative Bounded PlutusData CBOR Engine:**
     - Non-recursive (explicit stack) CBOR encoder/decoder enforcing configurable maximum nesting depth (`default: 64`) and maximum node count (`default: 8192`) to eliminate stack-overflow and CBOR-bomb DoS.
     - **Canonical Constructor Tags:** `Constr 0..6` $\to$ `#6.121..#6.127` (e.g., `admin_action` Tags `0..5` $\to$ `#6.121..#6.126` with `Recapitalize = Tag 5 / #6.126`, `lifecycle_action` Tags `0..1` $\to$ `#6.121..#6.122`, `init_vault_redeemer` = `#6.121([...])`); **`Constr 7..127` $\to$ `#6.1280..#6.1400`** (`1280 + (t - 7)`, e.g., `claim_escrow_datum` Tag `7` = `#6.1280([...])`); `Constr t >= 128` $\to$ `#6.102([t, [...]])` (accepting `#6.102` on decode for any `t >= 0`).
     - **128-Bit / Arbitrary-Precision `big_int` Encoding:** Values in `[-2^64, 2^64 - 1]` use CBOR major types 0/1; values `>= 2^64` use **`#6.2(unsigned_be_bytes)`**; values `< -2^64` use **`#6.3(n_bytes)`** representing **`-1 - unsigned_be(n_bytes)`** (RFC 8949 negative bignum semantics).
     - **Bounded 64-Byte Chunks (`bounded_bytes`):** Byte strings `<= 64` bytes encode as definite-length byte strings; byte strings **`> 64` bytes MUST encode as indefinite-length CBOR chunks each `<= 64` bytes** (`0x5f ... 0xff`).
     - **Native Plutus V3 `Address`:** Encodes/decodes native `Address = Constr 0 [payment: Credential, stake: Option<StakeCredential>]` (`VerificationKey = 0`, `Script = 1`; `Inline = 0`; rejecting legacy `Pointer` stake references).
   - **Opaque-Body Recovery Projector:** Exposes `projectRequestRecovery(cbor)` (decodes ONLY `[magic, wire_version, recovery]` from `RequestDatum` Tag `2`, keeping `economic_body` raw opaque bytes) and `projectValuationClaims(cbor)` (decodes ONLY `[magic, wire_version, claims]` from `valuation_envelope`, never walking opaque `evidence`).
   - **Canonical Ordering:** Immutable typed models plus canonical Cardano comparator `compareOutRef` sorting by **`(tx_id_bytes lexicographic ASC, output_index integer ASC)`**.

2. **`@cvs/schemas` (Zero-Node-Globals; UPLC Parameterization via `@lucid-evolution/uplc`):**
   - Exact encoders/decoders for every `CVS-WIRE-3` datum (Tags `0..7`, including `request_escrow_datum` Tag `6` and `claim_escrow_datum` Tag `7` / `#6.1280`), every redeemer in **[wire.cddl §5.1–§5.10](./vectors/wire.cddl)** (including `request_withdraw_redeemer`, `vault_withdraw_redeemer`, `vault_publish_redeemer`, `init_vault_redeemer` for `config_guard.withdraw`, `lifecycle_logic_redeemer` [`0: ExecuteUpdate`, `1: FinalizeClose`], `admin_logic_redeemer` [Tags `0..5`, with `Recapitalize = Tag 5 / #6.126`], `epoch_logic_redeemer`, `claim_logic_redeemer`, `config_action`, and `metadata_action`), `valuation_envelope`, and CIP-68 `(100)` metadata datum.
   - CIP-57 `plutus.json` blueprint loader, script-hash verifier, and UPLC parameter application (via `@lucid-evolution/uplc` WASM) for `vault_mint(seed)`, `factory_mint(factory_seed, registry_guard_hash)`, `cip113_issuance(vault_id)`, and `pull_oracle_valuation(threshold, committee)`.
   - Golden vector verification suite validating CBOR byte-equality and math outputs against [wire.cddl](./vectors/wire.cddl), [schema.json](./vectors/schema.json), and [math-vectors.json](./vectors/math-vectors.json).

3. **`@cvs/tx`:**
   - **Provider-Agnostic `TxAdapter` Port:** Clean TypeScript interface abstracting UTxO lookup, protocol parameters, transaction assembly, **remote/provider ExUnits evaluation**, CIP-30/key signing, and submission. Third-party adapters (Mesh, Lucid Evolution, custom institutional signers) implement `TxAdapter` without modifying core builders.
   - **Blaze (`@blaze-cardano/sdk`) Primary Reference Adapter:** Ships as the first-class reference `TxAdapter` implementation for transaction construction, **delegating ExUnits evaluation to the configured `TxAdapter` provider (e.g., Ogmios `evaluateTransaction`)** rather than bundling a WASM UPLC evaluator into `@cvs/core` or `@cvs/client`.
   - **Shared Global Reference-Script Attachment (All 14 Global Modules):** Automatically resolves and attaches deployed global reference-script UTxOs across all **14** unparameterized global validators (`state_guard`, `request_guard`, `claim_script`, `config_guard`, `metadata_guard`, `registry_guard`, `lifecycle_logic`, `admin_logic`, `sync_logic`, `batch_logic`, `epoch_batch_logic`, `managed_logic`, `epoch_logic`, `cvs_vault_pricer` — where Tier-1 full-fill async vaults bind `batch_logic` and Tier-2 pro-rata epoch vaults bind `epoch_batch_logic` [`14,992 B`] into `ConfigDatum.modules.batch_logic`), plus active parameterized Valuation v1 and CIP-113 scripts (`pl_base`, `pl_global`, `issuance_logic`, `transfer_validator`).
   - **Ergonomic Preset Builders & Conformance Tiers:** Exposes high-level vault deployment & transaction presets — **`cvsPresets.syncVault`** (`DirectCustody` sync ERC-4626), **`cvsPresets.asyncVault`** (lean full-fill async ERC-7540, with optional Pro-Rata Epoch upgrade), and **`cvsPresets.managedVault`** (`ManagedVault` + Hybrid Custody + Unified Valuation v1) — aligned with the three CVS-3 conformance tiers: **Level 1** (Core + CIP-68 + CIP-113), **Level 2** (`ManagedVault` + Valuation v1), and **Level 3** (Pro-Rata Epochs).
   - **Zero User `fee_output` & Zero Min-ADA Fee Tax:** User `deposit`, `mint`, `withdraw`, `redeem`, and `batch` transactions emit **zero `fee_output` UTxO** and impose **zero min-ADA fee-output tax** on Cardano users — all entry, exit, management, and performance fees accrue purely inside `FeeState.owed_fees` and are claimed in bulk by the protocol via `FeeClaimMode` (`0: ClaimUnderlying` / `1: ClaimFeeShares`) on `admin_logic::CollectFees` or `managed_logic::CheckpointNAV`.
   - **Vault-Aware Coin Selection:** Preserves `storage_lovelace`, `carry_lovelace`, `settler_fee`, pure-ADA collateral isolation, and CIP-113 companion custody/escrow UTxOs while enforcing canonical `(tx_id_bytes lexicographic ASC, output_index integer ASC)` sorting of `tx.body.inputs` and `batch_logic_redeemer.entries`.
   - **Generalized Conway Pre-Signing Wallet-Effects Verifier (§5.3).**

4. **`@cvs/client` (Strict Zero-Node-Globals, Zero-WASM):**
   - Typed `fetch`-based HTTP client for `@cvs/indexer` OpenAPI `v1` ([cvs-api-v1.yaml](./openapi/cvs-api-v1.yaml), §6.3).
   - Supports `expectedBasis` optimistic concurrency retries on `POST /v1/vaults/{vaultId}/read`, typed cursor pagination iterators, and optional local cross-checking of server quotes via `@cvs/core`.

5. **`@cvs/indexer`:**
   - DB-backed streaming Ogmios ChainSync indexer and OpenAPI `v1` HTTP/NAV server (§6) supporting SQLite (development/testing) and PostgreSQL (production) stores, bounded `k = 2160` rollback undo logs, CIP-113 custody/escrow tracking, and authenticated internal NAV snapshot ingestion.

6. **`@cvs/keeper`:**
   - **Budget-Aware Async Batch Packer & Tier-2 Epoch Keeper:** Queries open requests from `@cvs/client`, filters out expired, `bodyValid == false`, `valueValid == false`, or CIP-113-blocked `DirectDelivery` requests, packs up to `min(terms.max_batch, budget_limit)` entries within Cardano tx size & ExUnits limits, sorts `entries` canonically by `request_ref`, and submits `batch_logic` / `epoch_batch_logic` and `epoch_logic` lifecycle transactions.
   - **Pull-Oracle NAV Reporter:** Collects Valuation v1 provider attestations (Mode 2 `StrategyNonceExternal` / Mode 3 `EpochAttested`), publishes them to `POST /v1/internal/nav-snapshots`, checks staleness/circuit-breaker bounds, and submits `CheckpointNAV` or inline valuation withdrawals.
   - **$O(N)$ Claim Delivery & Maintenance Runner:** Batches up to 32 `ClaimDatum` UTxOs across arbitrary vaults into a single `claim_script.withdraw` transaction, and runs permissionless `ExpiryRefund`, bulk `CollectFees` (`ClaimUnderlying` / `ClaimFeeShares`), and scheduled `Harvest` jobs.

7. **`@cvs/deploy`:**
   - Idempotent deployment orchestrator, global reference-script publisher and stake-credential registrar (`RegCert`), network manifest verifier, Blaze/Ogmios wiring, and deployment CLI.

8. **`@cvs/testing` (`"private": true`):**
   - **Native Plutus V3 UPLC Evaluator (`aiken tx simulate`):** Evaluates real Aiken-compiled Plutus V3 scripts with exact Conway PV10 ExUnits memory/CPU accounting against synthetic and live-preview ledger contexts.
   - **Aiken-vs-TypeScript Parity & Spec-Drift Suite:** Property-based, golden-vector, and cross-artifact verification proving `@cvs/core` math, `@cvs/schemas` codecs, [wire.cddl](./vectors/wire.cddl), [cvs-api-v1.yaml](./openapi/cvs-api-v1.yaml), and compiled Aiken validators stay synchronized across all boundary values.

9. **Isolated Protocol Adapters (`@cvs/adapter-liqwid`, `@cvs/adapter-sundaeswap-v4`):**
   - Live under `adapters/liqwid` and `adapters/sundaeswap-v4` (§7), exporting typed datum/redeemer codecs, deterministic valuation envelope builders, and `TxPlan` builders composing cleanly with `@cvs/tx`.

### 5.3 Generalized Conway Pre-Signing Wallet-Effects Verifier

Every user-facing transaction built by `@cvs/tx` MUST pass through `verifyWalletEffects(unsignedTx, intent, context)` before signing, and `verifySignedWitnessBinding(unsignedTx, witnessSet)` after CIP-30 / hardware-wallet `signTx`:

1. **`TransactionApproval`, Hardware-Wallet Canonical CBOR Pre-Check & Ed25519 Witness Binding:**
   - **Canonical CBOR Pre-Check (Hardware-Wallet Safety):** Before hashing or signing, verifies canonical Conway CBOR serialization (no duplicate map keys, valid Conway `#6.258` nonempty-set tags for input/collateral/required-signer sets, canonical Plutus Data tags `#6.121..127` / `#6.1280..1400`, `<= 64`-byte chunked `bounded_bytes`) so Ledger/Trezor hardware wallets never re-encode the body and invalidate witness binding.
   - Computes deterministic net balance deltas per asset for all user-controlled credentials, exact ADA network fee, validity interval `[valid_from, valid_to)`, and semantic action summary (`Deposit`, `Mint`, `Withdraw`, `Redeem`, `SubmitRequest`, `CancelRequest`, etc.).
   - Computes `txBodyHash = Blake2b-256(cbor(unsignedTx.body))` before signing. After wallet signing, verifies every returned Ed25519 VKey witness signature validates against `txBodyHash` and that the transaction body bytes were NOT mutated between approval and submission.

2. **Mandatory Conway & Composability Verification Matrix (Normative):**

| Verification Dimension | Normative Rule | Security Invariant Enforced |
|---|---|---|
| **Collateral (`collateral_inputs`, `collateral_return`, `total_collateral`)** | Every UTxO in `tx.body.collateral_inputs` MUST be **user-owned pure-ADA only** (zero native assets, zero vault/script UTxOs). If `tx.body.collateral_return` is present, **`collateral_return.address` MUST be user-owned**. Verify `tx.body.total_collateral == sum(collateral_inputs.ada) - collateral_return.ada` within protocol collateral percentage bounds. | Prevents collateral-return theft to an attacker address on Phase-2 failure and protects user native tokens from collateral seizure. |
| **Certificates (`tx.body.certificates`)** | **REJECT** any unexpected or undeclared certificates (stake pool delegations, deregistrations, DRep delegations, committee certs). Allow ONLY certificates explicitly required by the declared `intent` (e.g., `RegCert(Script(vault_id))` at CIP-113 `InitializeVault` or `UnRegCert(Script(vault_id))` at `FinalizeClose`). | Blocks silent staking-reward redirection, stake deregistration deposit theft, and DRep hijacking. |
| **Conway Governance (`voting_procedures`, `proposal_procedures`)** | **UNCONDITIONALLY REJECT** any transaction carrying non-empty `tx.body.voting_procedures` or `tx.body.proposal_procedures`. | Prevents dApp tx builders from smuggling Conway governance votes or governance actions into vault transactions. |
| **Treasury Donation (`tx.body.donation`)** | **UNCONDITIONALLY REJECT** any transaction with non-zero `tx.body.donation`. | Prevents silent ADA draining into the Cardano treasury. |
| **Exact `tx.body.mint` & `required_signers`** | `tx.body.mint` MUST match the exact expected `(policy, asset_name, qty)` map for the `intent` (zero unexpected mints/burns). `tx.body.required_signers` MUST contain ONLY the expected key hashes for the user's `intent` / `RoleAuth::Key`. | Blocks hidden token minting/burning and unauthorized `extra_signatories` escalation across unrelated scripts. |
| **Withdrawals (`tx.body.withdrawals`)** | **EXPLICITLY PERMITTED** when every script credential belongs to the intent's authorized allowlist: active `config.modules.*_logic` / `claim_script` (`amt == 0`), `accounting_profile.valuation_validator` (`amt == 0`), `allowed_adapters` (`amt == 0`), CIP-113 `programmable_logic_global` / `issuance_logic` / `transfer_validator` / `third_party_validator` / `vault_mint` / `request_guard` (`amt == 0`), `RoleAuth::WithdrawScript` authorities (`amt >= 0`), or explicitly user-authorized staking reward withdrawal. | Rejects any unknown, unapproved, or unexpected withdrawal script or reward drain. |
| **Auxiliary Data (`CIP-25 v2`)** | **EXPLICITLY PERMITTED** for declared labels (e.g., CIP-25 v2 label `721`). MUST confirm `tx.body.auxiliary_data_hash == Blake2b-256(cbor(tx.auxiliary_data))` and zero undeclared labels. | Prevents unhashed or silently substituted auxiliary metadata payloads. |
| **Staking Credentials** | **EXPLICITLY PERMITTED** (`None` Enterprise AND `Some(Inline(cred))` Base; `Pointer` rejected) on `StateDatum` (`terms.stake_ref`), `receiver`, `refund_address`, `fee_recipient`, and `settler_reward_output`. | Verifies exact `(payment, stake)` equality against `ConfigDatum` / user intent so stake-credential hijacking on outputs is impossible. |
| **Script Controllers & Non-Key Inputs** | **EXPLICITLY PERMITTED.** Supports `RoleAuth::WithdrawScript`, `RoleAuth::CapabilityNft`, multisig/smart-wallet inputs, CIP-113 `pl_base` inputs, and vault/adapter script inputs (never enforces `key_input`-only bans). | Enforces exact net value conservation across all user-owned credentials regardless of key or script control. |
| **Exact Plutus Spend Redeemer Ordering (Conway `#6.258`)** | Verifier MUST validate that `tx.body.inputs` (Conway `#6.258` set) is sorted by **`(tx_id_bytes lexicographic ASC, output_index integer ASC)`** (so output index `2` precedes `10`), that every `Spend` redeemer's `index` maps to this exact sorted position, and that `batch_logic_redeemer.entries` are strictly ascending in the identical order. | Eliminates redeemer-index mismatch attacks and deterministic serialization drift across wallets and adapters. |

---

## 6. DB-Backed Indexer & NAV Server (`@cvs/indexer` — OpenAPI `v1`)

### 6.1 Ingestion, Rollback & Scoping Architecture

1. **Streaming Chain-Sync:** Consumes blocks incrementally via **Ogmios** (ChainSync WebSocket) or **Oura** (N2C/N2N pipeline).
2. **Exponential Intersection Locators:**
   - Persists block headers in `block_cursors` and builds chain-sync intersection point sets at exponential backward offsets from tip: **`1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, k = 2160`**, anchored by the latest finalized checkpoint.
   - Enables $O(\log k)$ intersection recovery on restart or deep Ouroboros rollbacks without rescanning from genesis.
3. **Single-Pass Transaction Decoding:**
   - Each block is processed in a single atomic DB transaction. For each tx, the decoder parses `tx.body.inputs`, `tx.body.outputs`, `tx.body.mint`, `Spend` + `Mint` + `Withdraw` redeemers, and `auxiliary_data` (CIP-25 v2) in **one pass** using `@cvs/core`'s bounded iterative CBOR decoder and opaque-body recovery projector.
4. **Strict Scope Filtering & Historical Guard Retention (Zero Bloat, Zero RAM Cloning):**
   - Because `ExecuteUpdate` can rotate `state_guard` or `config_guard` (and rollbacks can revert upgrades), the indexer derives and caches a **`historical_guards`** set from **ALL rows in `vault_configs`** across every `config_version` (covering current and historical `state_guard`, `config_guard`, `request_guard`, `claim_script`, `metadata_guard`, plus `registry_guard` and active `programmable_logic_base` scripts). Because `historical_guards` is derived from `vault_configs`, it stays automatically synchronized across upgrades and chain rollbacks so pre-upgrade open requests, claims, and prior state/config UTxOs are never orphaned.
   - The indexer MUST ONLY persist UTxOs and events matching:
     - Configured `factory_policy` policies (`"REGISTRY"` and vault beacons -> `factory_registries`),
     - Discovered or explicitly configured `vault_id` policies (`"CONFIG"`, `"STATE"`, CIP-68 `(100)` / `(333)`) and CIP-113 `share_policy` assets (`share_utxos` -> `share_holders`),
     - Active and historical vault guards in `historical_guards` tagged with a tracked `vault_id`,
     - CIP-113 companion custody & escrow UTxOs at `Address(Script(pl_base), Some(Inline(Script(h))))` where `h ∈ {vault_id, request_guard, claim_script}` (`cip113_custody_utxos`),
     - Registered adapter `position_slot_datum` UTxOs for tracked vaults.
   - The indexer MUST **NEVER** store unrelated Cardano chain UTxOs and MUST **NEVER** snapshot or `structuredClone` in-memory state per block.
5. **Bounded `k = 2160` Rollback Undo Log, In-Place Config Edits & NAV Pruning:**
   - Every `INSERT`, `UPDATE`, or `DELETE` performed during block `slot` appends a compact reverse diff row (storing full `prev_row_json` on `UPDATE`/`DELETE`) to `rollback_log` inside the same DB transaction.
   - **`ProposeUpdate` & `CancelUpdate` (`vault_configs`):** Because these actions spend and recreate the `ConfigDatum` UTxO without incrementing `config_version`, the indexer performs an **in-place `UPDATE`** on `vault_configs(vault_id, config_version)` while logging the complete `prev_row_json` to `rollback_log`, ensuring exact lossless reversal on rollback.
   - **`FinalizeClose`:** Marks `vaults.status = 'closed'`, `metadata_cip68.status = 'burned'`, and clears `is_current` on the burned `vault_configs`/`vault_states` rows — all logged in `rollback_log` so a reorg over a closure cleanly reopens the vault.
   - **Rollback Execution:** On chain rollback to slot $S_{\text{target}}$, inside one atomic DB transaction the indexer:
     1. Replays `rollback_log` rows where `block_slot > S_target` in descending `id` order (restoring `factory_registries`, `vaults`, `vault_configs`, `vault_states`, `requests`, `claims`, `share_utxos`, `share_holders`, `cip113_custody_utxos`, `position_slots`, `metadata_cip68`, `nav_snapshots`, `nav_snapshot_deps`, and `spent_nav_dep_utxos`),
     2. **Prunes off-chain/cached `nav_snapshots` where `as_of_slot > S_target`** (so post-fork pull-oracle snapshots can never be served after a reorg!),
     3. Deletes rolled-back `block_cursors`, refreshes `historical_guards` from `vault_configs`, and resumes sync.
   - A periodic background pruner marks `block_cursors` older than `tip_height - 2160` as finalized checkpoints and purges superseded `rollback_log` entries, bounding storage overhead strictly to the $k = 2160$ finality window.

### 6.2 Normalized Relational Schema (16 Normative Tables — SQLite Dev / PostgreSQL Prod)

All 128-bit economic quantities (`uqty`, `sqty`) MUST be stored losslessly as canonical base-10 strings (`TEXT` in SQLite / `NUMERIC(39,0)` or `TEXT` in PostgreSQL) — NEVER as 64-bit floats or 53-bit IEEE-754 integers.

#### Normative `holder_credential` Definition
To maintain `share_utxos` and `share_holders` unambiguously across both token standards:
- **`Cip68Default` vaults:** `holder_credential` is the **payment credential** (`vk:<56-hex>` or `sc:<56-hex>`) of the UTxO holding `(vault_id, 0x0014df10 ++ label)`.
- **`Cip113Programmable` vaults:** Because every circulating share UTxO shares the global payment script `Script(protocol.programmable_logic_base)`, `holder_credential` MUST be the **inline stake credential** (`vk:<56-hex>` or `sc:<56-hex>`) of the UTxO at `Address(Script(protocol.programmable_logic_base), Some(Inline(cred)))`.

| Table | Primary Key | Key Columns & Purpose |
|---|---|---|
| **`block_cursors`** | `slot` | `block_hash`, `block_height`, `is_checkpoint`, `created_at`. Tracks chain tip, exponential intersection locators, and finalized checkpoints. |
| **`rollback_log`** | `id` (auto-inc) | `block_slot`, `block_hash`, `table_name`, `row_pk`, `op` (`INSERT\|UPDATE\|DELETE`), `prev_row_json`. Bounded `k = 2160` undo log; indexed on `block_slot`. |
| **`factory_registries`** | `factory_policy` | `utxo_tx_id`, `utxo_index`, `admin_json`, `deployer_json` (`NULL` = open/unverified factory), `approved_templates_json`, `metadata_uri`, `registry_cbor`, `created_slot`, `updated_slot`. Tracks `RegistryDatum` lifecycle (`InitRegistry`, `UpdateTemplates`, `RotateAdmin`, `RotateDeployer`). |
| **`vaults`** | `vault_id` | `factory_policy`, `template_version`, `seed_tx_id`, `seed_index`, `underlying_policy`, `underlying_name`, `underlying_cip113_json` (nullable `cip113_protocol_ref`), `share_profile_kind`, `share_asset_policy`, `share_asset_name`, `ref_nft_name` (nullable — optional for `Cip113Programmable`), `accounting_profile_kind`, `execution_modes`, `status` (`active\|closed`), `created_slot`, `updated_slot`. Indexed on `factory_policy`, `(underlying_policy, underlying_name)`, and `(share_asset_policy, share_asset_name)` for $O(1)$ `/v1/discover`. |
| **`vault_configs`** | `(vault_id, config_version)` | `utxo_tx_id`, `utxo_index`, `terms_json`, `modules_json`, `governance_json`, `pending_update_json`, `storage_lovelace`, `config_cbor`, `is_current`, `slot`. Updated in-place (with full `prev_row_json` in `rollback_log`) on `ProposeUpdate`/`CancelUpdate`; drives `historical_guards` across `ExecuteUpdate`. |
| **`vault_states`** | `(vault_id, sequence)` | Core columns: `config_version`, `utxo_tx_id`, `utxo_index`, `idle_assets`, `economic_supply`, `storage_lovelace`, `health_kind`, `close_after` (nullable), `health_insolvent` (nullable). Maps `StateDatum`'s 4 grouped `Option` blocks cleanly onto nullable columns / JSON (`NULL` whenever the corresponding on-chain block is `None`): **`pause`** (`pause_flags`, `pause_expires_at`), **`fees`** (5-field `FeeState`: `owed_fees`, `fee_mgmt_rem`, `last_fee_timestamp`, `hwm_num`, `hwm_den` — or `fees_json`), **`managed`** (`strategy_nonce`, `deployed_value`, `liabilities`, `nav_anchor_num`, `nav_anchor_den` — or `managed_json`), and **`epoch`** (`epoch_json`). Plus `state_cbor`, `is_current`, `slot`. |
| **`requests`** | `request_ref` | `vault_id`, `parent_request_ref` (nullable: links Tier-2 pro-rata remainder to parent request), `status` (`open\|settled\|cancelled\|expired_refunded`), `controller_json`, `refund_address`, `deadline_posix_ms`, `body_valid`, `value_valid`, `utxo_value_json`, `config_version` (nullable when `body_valid == false`; from `request_body.config_version`), `kind`, `offered`, `minimum_output`, `receiver`, `delivery_mode`, `carry_lovelace`, `settler_fee`, `allow_partial_fill`, `epoch_id`, `created_slot`, `resolved_slot`, `resolved_tx_id`, `raw_datum_cbor`. Indexed on `(vault_id, status)`, `(vault_id, controller_json)`, `(vault_id, receiver)`, `(vault_id, epoch_id)`, `parent_request_ref`. |
| **`claims`** | `claim_ref` | `vault_id`, `request_ref`, `state_ref`, `status` (`unclaimed\|delivered`), `asset_policy`, `asset_name`, `economic_quantity`, `receiver`, `carried_lovelace`, `created_slot`, `delivered_slot`, `delivered_tx_id`. Indexed on `(vault_id, status)` and `(vault_id, receiver)`. |
| **`share_utxos`** | `(utxo_ref, vault_id)` | `holder_credential`, `share_policy`, `share_asset_name`, `quantity`, `address_bech32`, `created_slot`, `spent_slot` (nullable). Composite primary key `(utxo_ref, vault_id)` supports multi-vault wallet UTxOs without key collisions. **Required** because Ogmios/Oura blocks provide spent `TxIn` refs only (not spent `TxOut` balances), enabling exact debit lookup on spend and lossless rollback of `share_holders`. Indexed on `(vault_id, holder_credential)` and `spent_slot`. |
| **`share_holders`** | `(vault_id, holder_credential)` | `balance`, `updated_slot`. Incrementally maintained from `share_utxos` strictly for tracked vault share tokens. Protocol escrow share UTxOs (`sc:<own_request_guard>` / `sc:<own_claim_script>`) remain tracked in `share_utxos` and `share_holders` so $\sum \text{share\_holders.balance} = \text{economic\_supply}$ is conserved losslessly across settlement, delivery, and rollback. |
| **`cip113_custody_utxos`** | `utxo_ref` | `vault_id`, `role` (`vault_custody\|request_escrow\|claim_escrow`), `paired_ref` (nullable `request_ref`/`claim_ref`), `programmable_logic_base`, `stake_script_hash`, `asset_policy`, `asset_name`, `quantity`, `lovelace`, `status` (`unspent\|spent`), `created_slot`, `spent_slot`. Tracks live CIP-113 companion custody (both `underlying_cip113` AND CIP-113 Tier-1 receipt tokens) and escrow UTxOs for tx building (`context`), `/requests` & `/claims`, and `requests.value_valid` verification. |
| **`position_slots`** | `(vault_id, slot_id)` | `adapter_hash`, `deployed_principal`, `deadline_posix_ms`, `slot_utxo_ref`, `adapter_state_cbor`, `status` (`open\|closed`), `opened_slot`, `closed_slot`. |
| **`nav_snapshots`** | `id` (auto-inc) | `vault_id`, `basis_kind` (stored enum `onchain_snapshot\|strategy_nonce_external\|epoch_attested`; maps from OpenAPI `NavBasisKind` `STRATEGY_NONCE\|EPOCH_ID` on `POST /v1/internal/nav-snapshots`), `basis_key`, `strategy_nonce`, `as_of_slot`, `valid_from`, `valid_to`, `gross_assets`, `total_liabilities`, `net_equity`, `idle_assets`, `economic_supply`, `provenance` (`direct\|onchain_valuation\|pull_oracle\|epoch_attested`), `positions_json`, `envelope_cbor`, `invalidated_slot` (nullable), `created_at`. For Mode 2 (`strategy_nonce_external`) and Mode 3 (`epoch_attested`), `gross_assets`, `total_liabilities`, and `net_equity` store the **raw external-only `PortfolioNAV` claim values** (`claim.gross_assets`, `claim.total_liabilities`, `claim.net_equity`); `GET /v1/vaults/{vaultId}/nav` and `POST /v1/vaults/{vaultId}/read` dynamically combine cached external `claim.net_equity` with **live** `vault_states.idle_assets`. Pruned for `as_of_slot > S_target` on every rollback. |
| **`metadata_cip68`** | `vault_id` | `ref_utxo_ref`, `status` (`active\|burned`), `version`, `name`, `ticker`, `decimals`, `description`, `logo`, `image`, `url`, `raw_metadata_json`, `cip25_fallback_json`, `updated_slot`. Set to `status = 'burned'` on `FinalizeClose`. |
| **`nav_snapshot_deps`** | `(snapshot_id, utxo_ref)` | Maps each ingested `nav_snapshots.id` to any external on-chain UTxO reference (`dependsOnUtxos`) that the cached valuation depends on; indexed on `utxo_ref` so spending a dependency invalidates dependent snapshots (`nav_snapshots.invalidated_slot`). |
| **`spent_nav_dep_utxos`** | `utxo_ref` | `spent_slot` (indexed). Records spent external dependency UTxOs inside the rollback window so late-arriving NAV snapshot submissions referencing already-spent UTxOs are rejected or invalidated deterministically across rollbacks. |

### 6.3 OpenAPI `v1` HTTP Endpoints ([cvs-api-v1.yaml](./openapi/cvs-api-v1.yaml))

**Conventions:**
- All 128-bit quantities (`uqty`, `sqty`) are serialized as **canonical base-10 decimal strings** (e.g., `"1000000000000000000"`).
- All hashes and asset names are lowercase hex strings; `OutRef` strings use `<txIdHex>#<outputIndex>`.
- **Coherent `basis` Object:** Every state-bearing response returns a `basis` object identifying the exact atomic chain snapshot:
  ```json
  {
    "slot": 74829104,
    "blockHash": "a1b2...",
    "stateRef": "9f8e...#1",
    "sequence": "42",
    "configVersion": 1,
    "strategyNonce": "7"
  }
  ```
  - **Closed-Vault & `DirectCustody` `basis` Semantics:** For `DirectCustody` vaults (`StateDatum.managed == None`, `vault_states.strategy_nonce IS NULL`), `basis.strategyNonce` serializes as `"0"`. After `FinalizeClose` (`vault.status == "closed"`), `(P, "STATE")` has been burned so `basis.stateRef` is `null`, while `basis.sequence`, `basis.configVersion`, and `basis.strategyNonce` report the final terminal values and `basis.slot`/`basis.blockHash` report the indexed tip (with `vault.closedSlot` recording the closure slot).
- **Cursor Pagination:** List endpoints accept `?cursor=<opaque>&limit=<1..100>` (default `25`) and return `{ "items": [...], "nextCursor": "<opaque>|null", "tip": { "slot", "blockHash" } }`.

#### Endpoint Catalog

| Method & Path | Purpose & Normative Contract |
|---|---|
| **`GET /v1/health/live`** | Process liveness probe. Returns `200 OK` `{ "status": "ok" }` whenever the HTTP server is responsive. |
| **`GET /v1/health/ready`** | Readiness probe. Returns `200 OK` only when DB connections are healthy and `chain_tip_slot - indexed_slot <= max_ready_lag_slots`; otherwise `503 Service Unavailable`. |
| **`GET /v1/status`** | Returns `{ "wireVersion": "CVS-WIRE-3", "serverVersion", "networkMagic", "chainTip": { "slot", "blockHash", "height" }, "indexedTip": { "slot", "blockHash", "height", "lagSlots" }, "finalizedCheckpointSlot", "rollbackWindowDepth", "trackedFactories", "activeVaults" }`. |
| **`GET /v1/vaults`** | Cursor-paginated list of tracked vaults. Filters: `factory` (hex policy or `"none"`), `underlying` (`"ada"` or `<policy>.<assetNameHex>`), `profile` (`direct_custody\|managed_vault\|cip68_default\|cip113_programmable`), `status` (`active\|closed`), `health` (`healthy\|impaired\|insolvent\|closing`), `modes` (integer bitmask or comma-separated `sync_entry,sync_exit,async_entry,async_exit`). |
| **`GET /v1/vaults/{vaultId}`** | Coherent single-block snapshot (executed inside one repeatable-read DB snapshot) returning `{ "basis", "vault", "config", "state", "metadata", "nav" }`. Returns `404` if `vaultId` is unknown. |
| **`POST /v1/vaults/{vaultId}/read`** | Atomic multi-query read endpoint (§6.3.1 below) with optional-field `expectedBasis` optimistic concurrency (`409 Conflict` on mismatch). |
| **`GET /v1/vaults/{vaultId}/requests`** | Cursor-paginated async `RequestDatum` list. Filters: `status` (`open\|settled\|cancelled\|expired_refunded`), `controller` (encoded `RoleAuth`), `receiver` (Bech32 or hex address), `epochId`, `kind` (`deposit\|redeem`), `deliveryMode` (`funded_claim\|direct_delivery`). Always includes `recovery` header, `configVersion`, `parentRequestRef`, `utxoValue`, `bodyValid`, `valueValid`, and paired **`cip113EscrowUtxo`** (`cip113_custody_utxos` `request_escrow` object or `null`) so malformed, invalid-value, or CIP-113 escrowed requests remain directly actionable for `CancelRequest`/`ExpiryRefund` and `batch_logic` keepers. |
| **`GET /v1/vaults/{vaultId}/claims`** | Cursor-paginated `ClaimDatum` list. Filters: `status` (`unclaimed\|delivered`), `receiver` (Bech32 or hex address), `requestRef`. Includes paired **`cip113EscrowUtxo`** (`cip113_custody_utxos` `claim_escrow` object or `null`), unblocking $O(N)$ `claim_script.withdraw` delivery bots and user claim UIs across both standard and CIP-113 vaults. |
| **`GET /v1/vaults/{vaultId}/nav`** | Detailed NAV & valuation report (§6.3.2 below): position breakdown, `basis`, `strategyNonce`, `asOfSlot`, `staleness`, and `provenance`. |
| **`GET /v1/discover?share={policy}.{assetName}`** | Instant $O(1)$ lookup by CIP-68 `(333)` fungible share asset, CIP-113 programmable share asset (`share_policy`), or CIP-68 `(100)` reference NFT. Returns `{ "vaultId", "factoryPolicy", "shareProfile", "configUtxo", "stateUtxo", "metadata", "basis" }`, or `404` if unrecognized. |
| **`POST /v1/internal/nav-snapshots`** | Authenticated internal endpoint (Bearer token or HMAC-SHA256 via `X-CVS-Signature` / `X-CVS-Timestamp`) for ingesting Mode 2 (`NavBasisKind = "STRATEGY_NONCE"`) or Mode 3 (`"EPOCH_ID"`) external `PortfolioNAV` `ValuationEnvelope`s. Enforces fail-closed auth, authoritative managed-vault lookup, mandatory CBOR parity & TTL checks, optional Ed25519 committee signature verification, idempotent deduplication (`201 Created` on insert / `200 OK` on identical replay), and rollback-safe external UTxO dependency registration (`dependsOnUtxos` $\to$ `nav_snapshot_deps`). |

#### 6.3.1 `POST /v1/vaults/{vaultId}/read` Contract

Executes any combination of read queries against **one atomic DB snapshot** so UIs, routers, and tx builders never observe torn state between `nav`, `preview*`, `max*`, and `context`:

**Request Body:**
```json
{
  "expectedBasis": {
    "stateRef": "9f8e...#1",
    "sequence": "42",
    "configVersion": 1,
    "strategyNonce": "7"
  },
  "asOfPosixMs": 1765000000000,
  "include": ["snapshot", "nav", "maxLimits", "ownership", "context"],
  "owner": "addr1...",
  "receiver": "addr1...",
  "quotes": [
    { "op": "convertToShares", "amount": "10000000" },
    { "op": "convertToAssets", "amount": "10000000" },
    { "op": "previewDeposit",  "amount": "10000000" },
    { "op": "previewMint",     "amount": "10000000" },
    { "op": "previewWithdraw", "amount": "10000000" },
    { "op": "previewRedeem",   "amount": "10000000" }
  ]
}
```

**Normative Response Rules:**
1. **Optimistic Concurrency (`expectedBasis`):**
   - **All 6 fields** (`slot`, `blockHash`, `stateRef`, `sequence`, `configVersion`, `strategyNonce`) are **individually optional**; the server compares ONLY the fields explicitly present in `expectedBasis`.
   - If any supplied field differs from the current snapshot, the server MUST return HTTP **`409 Conflict`** with `{ "error": "BASIS_MISMATCH", "expectedBasis": ..., "currentBasis": ... }`.
   - **Recommendation:** Clients and tx builders SHOULD specify vault-scoped fields **`(stateRef, sequence, configVersion, strategyNonce)`** rather than volatile chain-tip fields `slot` or `blockHash`, avoiding spurious `409 Conflict` retries on every new Cardano block where the vault itself did not transition.
2. **Exact Fee Accrual & Live Mode 2/3 NAV Composition:** For Mode 2 (`strategy_nonce_external`) and Mode 3 (`epoch_attested`) managed vaults, the server dynamically combines the cached external-only `nav_snapshots` claim (`claim.net_equity`, matched on live `vault_states.strategy_nonce`) with **live** `vault_states.idle_assets` (`E_0 = live_idle_assets + claim.net_equity`, never reusing stale cached `idle_assets` or double-subtracting liabilities). All 6 quote operations (`convertToShares`, `convertToAssets`, `previewDeposit`, `previewMint`, `previewWithdraw`, `previewRedeem`) MUST then compute results using `@cvs/core` after accruing management (`fee_mgmt_rem`) and virtual-offset HWM performance fees into unified `owed_fees` up to `asOfPosixMs` (defaulting to current tip POSIX ms, pricing against holder equity `E_hold = E_0 - owed_fees`).
3. **Separated `max*` Limits (NAV vs. Idle Liquidity):**
   - On `closed` vaults (`vault.status == "closed"`), all `max*` quantities return `"0"` and `asyncAvailable: false`.
   - `maxDeposit` & `maxMint`: bounded by `terms.max_backing`, `health == Healthy`, entry pause flags (`state.pause`, respecting `pause.expires_at` auto-clear), and `execution_modes`.
   - `maxWithdraw` & `maxRedeem`: MUST return explicit decomposed fields so frontends and aggregators distinguish economic entitlement from immediate sync liquidity, alongside optional `maxWipeoutRedeem` reporting maximum shares eligible for `admin_logic::InsolventWipeoutRedeem` (non-zero under `Insolvent`, `Closing(_, True)`, or post-`close_after` solvent `Closing(_, False)` when `e_hold <= 0 || quote_redeem(S).a_net == 0`):
     ```json
     "maxLimits": {
       "maxDeposit": "500000000000",
       "maxMint": "495049504950",
       "maxWithdraw": {
         "effectiveSync": "1200000000",
         "byNav": "2500000000",
         "byIdleLiquidity": "1200000000",
         "asyncAvailable": true
       },
       "maxRedeem": {
         "effectiveSync": "1188118811",
         "byNav": "2475247524",
         "byIdleLiquidity": "1188118811",
         "asyncAvailable": true
       },
       "maxWipeoutRedeem": "0"
     }
     ```
4. **`ownership`, `"owner"` Address Mapping & Optional `"receiver"` Field:**
   - `"owner"` accepts either a canonical credential string (`vk:<56-hex>` or `sc:<56-hex>`) OR a Cardano Bech32/hex address:
     - On **`Cip68Default`** vaults: an address maps to `holder_credential = address.payment` (`vk:...` or `sc:...`).
     - On **`Cip113Programmable`** vaults: an address MUST target `address.payment == Script(protocol.programmable_logic_base)` with `address.stake == Some(Inline(cred))`, mapping to `holder_credential = cred` (returning `400 Bad Request` for non-PLB or enterprise addresses; callers holding only a user credential pass `vk:<56-hex>`/`sc:<56-hex>` directly so payment vs. stake keys are never conflated).
   - `"receiver"` (optional): Cardano Bech32/hex address used for contextual async request/claim lookups when the payout receiver differs from `"owner"`.
   - Returns holder's current `share_holders.balance`, implied net asset value (`convertToAssetsDown`), open `requests[]`, and unclaimed `claims[]`.
5. **`context`:** Returns ready-to-build UTxO references (`configUtxo`, `stateUtxo`, `metadataUtxo`, optional `registryUtxo`, live `cip113CustodyUtxos` covering **both** `underlying_cip113` companion custody UTxOs **and** any CIP-113 Tier-1 receipt custody UTxOs held at `Address(Script(pl_base), Some(Inline(Script(vault_id))))` on `ManagedVault`s, active global reference-script `OutRef`s across the 14 global modules [`state_guard`, `request_guard`, `claim_script`, `config_guard`, `metadata_guard`, `registry_guard`, `lifecycle_logic`, `admin_logic`, `sync_logic`, `batch_logic`, `epoch_batch_logic`, `managed_logic`, `epoch_logic`, `cvs_vault_pricer`], and cached `valuationEnvelopeCbor` when managed). Returns `null` for `closed` vaults.

#### 6.3.2 `GET /v1/vaults/{vaultId}/nav` Contract

Returns full valuation telemetry and provenance:
```json
{
  "vaultId": "3f9a...",
  "basis": {
    "slot": 74829104,
    "blockHash": "a1b2...",
    "stateRef": "9f8e...#1",
    "sequence": "42",
    "configVersion": 1,
    "strategyNonce": "7"
  },
  "asOfSlot": 74829104,
  "strategyNonce": "7",
  "provenance": "pull_oracle",
  "staleness": {
    "ageMs": 14000,
    "maxValuationAgeMs": 300000,
    "isStale": false
  },
  "totals": {
    "idleAssets": "1200000000",
    "deployedValue": "8800000000",
    "liabilities": "0",
    "grossAssets": "10000000000",
    "netEquity": "10000000000",
    "owedFees": "0",
    "economicSupply": "9900000000",
    "sharePrice": { "num": "10000000001", "den": "9900000001" }
  },
  "positions": [
    {
      "slotId": "7c12...",
      "adapterHash": "5e44...",
      "deployedPrincipal": "8500000000",
      "markedValue": "8800000000",
      "deadlinePosixMs": null
    }
  ]
}
```
Allowed `provenance` enum values:
- `"direct"` — `DirectCustody` vault (`netEquity == idleAssets`, zero external valuation dependency).
- `"onchain_valuation"` — `ManagedVault` Mode 1 (`nav_basis` Tag `0` `OnChainSnapshot` evaluated deterministically from on-chain protocol UTxOs).
- `"pull_oracle"` — `ManagedVault` Mode 2 (`nav_basis` Tag `1` `StrategyNonceExternal` attested by signed pull-oracle `ValuationEnvelope`).
- `"epoch_attested"` — `ManagedVault` Mode 3 (`nav_basis` Tag `2` `EpochAttested` bound to `(epoch_id, sealed_seq, strategy_nonce)`).

> **Normative Mode 2 / Mode 3 Dynamic Composition Rule:** `nav_snapshots` stores the raw external-only `PortfolioNAV` claim values (`claim.gross_assets`, `claim.total_liabilities`, `claim.net_equity`) for Mode 2 (`pull_oracle`) and Mode 3 (`epoch_attested`). On every `GET /v1/vaults/{vaultId}/nav` and `POST /v1/vaults/{vaultId}/read` request, the server dynamically computes `totals.deployedValue = claim.gross_assets`, `totals.liabilities = claim.total_liabilities`, `totals.grossAssets = live_idle_assets + claim.gross_assets`, and **`totals.netEquity = live_idle_assets + claim.net_equity`** using **live** `vault_states.idle_assets` from the atomic snapshot.

---

## 7. Adapter Boundary Policy

To keep CVS-3 core lean, auditable, portable, and fast to test:

1. **Strict Isolation (`adapters/`):** All protocol-specific strategy adapters, DEX/lending valuation modules, and oracle bridges (e.g., Liqwid, Minswap, Splash, SundaeSwap, Charli3/Orcfax/Pyth) MUST live as plain Aiken + TypeScript packages under isolated `adapters/<protocol>/` directories with a **separate CI lane** (`ci-adapters`).
2. **Minimal Runtime Footprint in Core:**
   - `@cvs/core` and `@cvs/client` MUST remain pure browser/edge-safe ESM packages with **strictly no WASM** and **no Node globals**.
   - `@cvs/schemas` avoids Node globals and uses `@lucid-evolution/uplc` WASM strictly for CIP-57 UPLC blueprint parameterization.
   - `@cvs/tx` (Blaze adapter), `@cvs/keeper`, `@cvs/indexer`, `@cvs/deploy`, and core CI MUST NOT bundle WASM UPLC evaluators (ExUnits evaluation delegates via `TxAdapter` to Ogmios/provider RPCs) and MUST contain **no Kupo-startup or external binary sidecar wrappers**.
3. **Narrow Wire & Composition Contract:** Adapters integrate with core exclusively through:
   - **On-chain:** `CVS-WIRE-3` `valuation_envelope` (withdraw-zero), `position_slot` / `position_slot_datum` (Tag `5`), and `accounting_profile.allowed_adapters`.
   - **Off-chain:** Typed datum/redeemer codecs, Mode 1/2/3 valuation envelope builders, and `TxPlan` builders exported by each adapter package that compose directly with `@cvs/tx` (`TxAdapter`), `@cvs/keeper`, and `@cvs/indexer` at application composition time.
