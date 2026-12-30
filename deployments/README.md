# CVS-WIRE-3 Deployment Runbook (Preview, Preprod, Mainnet & Yaci DevKit)

This directory holds versioned `DeploymentManifestV1` files conforming to [`manifest.schema.json`](./manifest.schema.json) and produced atomically by `@cvs/deploy` (`cvs-deploy`).

Every transaction built by `CvsDeployer` unconditionally runs:
1. Full 13-point Conway CBOR pre-signing wallet-effects verification (`verifyWalletEffects`)
2. Cryptographic post-signing Ed25519 witness binding (`verifySignedWitnessBinding`)
3. Atomic manifest checkpointing after each submitted transaction (safe idempotent resume on interruption)

---

## 1. Environment Variables & `.env` Support

`cvs-deploy` loads `.env` automatically using Node 24's built-in `node:util` `parseEnv()` into a scoped config (never mutating global `process.env`; override with `--env-file /path/to/.env`):

```bash
# Network: preview | preprod | mainnet | custom
CVS_NETWORK=preview

# Primary Provider (Recommended): Kupmios (Kupo + Ogmios v6 — Demeter.run, self-hosted, or Yaci DevKit)
OGMIOS_URL=ws://127.0.0.1:1337
KUPO_URL=http://127.0.0.1:1442

# Alternative Provider: Blockfrost-compatible API (Blockfrost, Dolos, Yaci Store, Ryo)
# BLOCKFROST_URL=http://localhost:8080/api/v1
# BLOCKFROST_PROJECT_ID=local-emulator

# Deployer Wallet (set ONE of the following — keep in gitignored .env!)
DEPLOYER_SEED_PHRASE="word1 word2 ... word24"
# DEPLOYER_PRIVATE_KEY_HEX=<64-hex-char Ed25519 normal signing key>

# Optional dedicated reference-script holder address (defaults to deployer address)
HOLDER_ADDRESS_BECH32=addr_test1...

# Optional manifest path override (defaults to deployments/<CVS_NETWORK>.manifest.json)
MANIFEST_PATH=deployments/preview.manifest.json
```

> **Funding Checklist (Preview / Preprod):**
> Run `cvs-deploy plan` first to compute exact Conway `coinsPerUtxoByte` reference-script min-ADA (across all 14 global scripts, including `managed_logic`, `cvs_vault_pricer`, `epoch_logic`, and `epoch_batch_logic`), 11 × 2 ADA = 22 ADA stake-script registration deposits, factory/vault storage deposits, and tx fees. Fund the deployer address with **≥ 700 tADA** across at least 3 clean pure-ADA UTxOs (keeping one ≥ 5 tADA pure-ADA UTxO free for Plutus V3 collateral).

---

## 2. Step-by-Step Deployment Pipeline

Run from the repository root. Either build once (`npm run build`) and invoke `npx cvs-deploy ...`, or run directly from TypeScript source with Node 24's workspace source condition (`node --conditions=@cvs/source packages/deploy/src/cli.ts ...`):

```bash
# Phase 0 — Read-only dry-run (works completely offline without keys!)
node --conditions=@cvs/source packages/deploy/src/cli.ts plan --network preview

# Phase 1 — Publish all 14 global unparameterized Plutus V3 reference scripts
# (including managed_logic, cvs_vault_pricer, epoch_logic, and epoch_batch_logic)
# Checkpoints manifest after every script; re-running skips already-live scripts.
node --conditions=@cvs/source packages/deploy/src/cli.ts publish-refs --network preview

# Phase 2 — Register all 11 global withdraw-zero stake credentials
# (configGuard, requestGuard, claimScript, syncLogic, batchLogic, adminLogic, lifecycleLogic, managedLogic, cvsVaultPricer, epochLogic, epochBatchLogic)
node --conditions=@cvs/source packages/deploy/src/cli.ts register-scripts --network preview

# Phase 3 — Bootstrap curated Factory Registry (factory_mint + registry_guard)
node --conditions=@cvs/source packages/deploy/src/cli.ts init-factory --network preview --metadata-uri ipfs://cvs-factory-v1

# Phase 4a — Deploy a factory-registered CIP-68 hybrid ADA vault
node --conditions=@cvs/source packages/deploy/src/cli.ts deploy-vault \
  --network preview \
  --mode cip68 \
  --vault-kind hybrid \
  --underlying ada \
  --share-label svADA \
  --factory

# Phase 5 — Verify manifest hashes against plutus.json AND live on-chain UTxOs
node --conditions=@cvs/source packages/deploy/src/cli.ts verify --network preview --on-chain

# Phase 6 — Run live end-to-end deployment & on-chain verification
node --conditions=@cvs/source packages/deploy/src/cli.ts e2e --mode live --network preview --report deployments/preview.e2e-report.json
# (For offline full-stack Plutus V3 UPLC + Ogmios WS + Indexer + Keeper + reorg simulation, run the workspace test file:)
node --conditions=@cvs/source --test packages/deploy/test/deploy-uplc-e2e.test.ts
```

> **Blueprint Hash & Preview Manifest Notes:**
> - **Canonical `blueprintHash` vs. Raw File SHA-256:** `DeploymentManifestV1.blueprintHash` is computed by `@cvs/deploy`'s `computeBlueprintHash()` as the SHA-256 digest of the canonical sorted-key minified JSON of `contracts/plutus.json` (`21277b547db72786fed502b3ad99a78d7b8e0ea87d6fc1d4127dedb8cbb133ba`). This intentionally differs from the raw file digest produced by `shasum -a 256 contracts/plutus.json` (`849aa61c74b45beb293bd09d7d86f6cb6fbd7a14f527a44db51bfa945b29a495`), which includes pretty-printing whitespace and original key order.
> - **Preview Vault `networkDomain` Historical Note:** The existing hybrid ADA vault recorded in [`preview.manifest.json`](./preview.manifest.json) was deployed on Preview prior to the normative `computeNetworkDomain` update and therefore carries the legacy `02..02` 32-byte domain in its on-chain `configCbor`. All new vaults deployed by `CvsDeployer` derive `terms.networkDomain` normatively via `computeNetworkDomain()` (`CVS/NET/v3\0` + `networkMagic`).

---

## 3. Live Cardano Foundation CIP-113 Integration (Preview / Preprod)

To deploy a `Cip113Programmable` vault wired against an existing Cardano Foundation CIP-113 deployment on Preview or Preprod:

1. **Collect the 4 CIP-113 protocol hashes** from the target network's published CIP-113 manifest into a JSON file (e.g. `deployments/preview.cip113-protocol.json`):
   ```json
   {
     "programmableLogicBase": "<56-hex-char script hash of programmable_logic_base>",
     "programmableLogicGlobal": "<56-hex-char script hash of programmable_logic_global>",
     "protocolParamsPolicy": "<56-hex-char policy id of CIP-113 protocol_params NFT>",
     "registryPolicy": "<56-hex-char policy id of CIP-113 registry_node NFT>"
   }
   ```
2. **Ensure CIP-113 global scripts & reference UTxOs are published and registered:**
   - `programmable_logic_base` (reference script UTxO)
   - `programmable_logic_global` (reference script UTxO + registered stake credential)
   - `protocol_params` NFT UTxO & `registry_node` linked-list UTxOs
   - Your vault's chosen `transferValidator` (reference script UTxO + registered stake credential) and programmable `sharePolicy` minting script (e.g. CIP-113 `issuance_mint` parameterized with `cip113_issuance(vaultId)`).
3. **Deploy the CIP-113 vault:**
   ```bash
   node --conditions=@cvs/source packages/deploy/src/cli.ts deploy-vault \
     --network preview \
     --mode cip113 \
     --vault-kind async \
     --underlying <policy56>.<assetNameHex> \
     --share-label svUSDM \
     --factory \
     --cip113-protocol-json deployments/preview.cip113-protocol.json \
     --cip113-share-policy <56-hex-char sharePolicy> \
     --cip113-transfer-validator <56-hex-char transferValidator>
   ```
   - `CvsDeployer.deployVault` deterministically parameterizes `vault_mint(seed)` and `cip113_issuance(vaultId)` via `@cvs/schemas` (`@lucid-evolution/uplc` WASM), registers `cip113_issuance` (and `vaultId` stake credential if `underlyingCip113` is set), and records `cip113IssuancePolicy`, `cip113IssuanceRef`, and `cip113Protocol` in the manifest.
   - Note: Cardano evaluates withdrawals before certificates in a single transaction, so if using `atomicRegistryInsert: true` during genesis, pre-register the deterministic `cip113_issuance(vaultId)` stake credential in a prior transaction (or use `registerIssuanceLogic: true` at genesis followed by registry insertion).

---

## 4. Local Full-Node Conway Testing with Yaci DevKit

For 100% realistic local Conway node + ledger rules + Ogmios + Kupo + Blockfrost-compatible API testing with zero testnet faucet waits:

1. **Start Yaci DevKit** (Docker required):
   ```bash
   # Install Yaci DevKit CLI (https://devkit.yaci.xyz)
   devkit start
   # Inside the devkit prompt, start a Conway devnet with Ogmios + Kupo + Yaci Store:
   create-node -o --start --enable-ogmios --enable-kupo
   ```
2. **Fund your local deployer address** using Yaci's built-in faucet (`topup <addr_test1...> 10000` in the devkit CLI or `POST http://localhost:10000/local-cluster/api/addresses/topup`).
3. **Point `cvs-deploy` at Yaci DevKit** via `.env`:
   ```bash
   CVS_NETWORK=custom
   OGMIOS_URL=ws://127.0.0.1:1337
   KUPO_URL=http://127.0.0.1:1442
   # Or via Yaci Store's Blockfrost-compatible endpoint:
   # BLOCKFROST_PROJECT_ID=yaci-local
   # BLOCKFROST_URL=http://127.0.0.1:8080/api/v1
   DEPLOYER_SEED_PHRASE="test walk nut penalty hip pave soap entry language right filter choice"
   MANIFEST_PATH=deployments/yaci-local.manifest.json
   ```
4. **Run the full live pipeline locally:**
   ```bash
   node --conditions=@cvs/source packages/deploy/src/cli.ts plan --network custom
   node --conditions=@cvs/source packages/deploy/src/cli.ts e2e --mode live --network custom --report deployments/yaci-e2e.json
   node --conditions=@cvs/source packages/deploy/src/cli.ts verify --network custom --on-chain
   ```
