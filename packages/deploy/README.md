# `@cvs/deploy`

Idempotent 4-phase deployment orchestrator (`CvsDeployer`), `zod`-validated deployment manifest verifier, live `@blaze-cardano/sdk` + `@cardano-ogmios/client` wiring, and `cvs-deploy` CLI for **CVS-WIRE-3**.

## Runtime Profile

- **Environment:** Node.js `>= 24.0.0` (ESM-only; uses `@cvs/schemas` / `@cvs/tx` and `@blaze-cardano/sdk`, zero dependency on private workspace packages).

## Install

```bash
npm install @cvs/deploy
```

## Deployment Phases

1. **`plan`:** Read-only offline dry-run computing script byte sizes, exact Conway `coinsPerUtxoByte` reference-script min-ADA, stake registration deposits, and pending actions.
2. **`publish-refs`:** Publishes all `14` global unparameterized Plutus V3 reference scripts (`state_guard`, `config_guard`, `request_guard`, `claim_script`, `metadata_guard`, `registry_guard`, `sync_logic`, `batch_logic`, `admin_logic`, `lifecycle_logic`, `managed_logic`, `cvs_vault_pricer`, `epoch_logic`, `epoch_batch_logic`), atomically checkpointing the manifest after each transaction.
3. **`register-scripts`:** Registers all `11` global withdraw-zero stake script credentials idempotently.
4. **`init-factory`:** Bootstraps a curated Factory Registry (`factory_mint` + `registry_guard`).
5. **`deploy-vault`:** Deploys a standalone or factory-registered `CIP-68` or `CIP-113` vault (`sync`, `async`, or `hybrid`).
6. **`verify` / `e2e`:** Verifies manifest hashes against `plutus.json` (and live UTxOs with `--on-chain`), or runs live end-to-end deployment verification (`e2e --mode live`).

## CLI Usage

When installed standalone from npm, pass `--blueprint <path-to-plutus.json>` (inside the monorepo it defaults to `contracts/plutus.json`):

```bash
cvs-deploy --help
cvs-deploy plan --network preview --blueprint ./plutus.json
cvs-deploy publish-refs --network preview --blueprint ./plutus.json
cvs-deploy register-scripts --network preview --blueprint ./plutus.json
cvs-deploy init-factory --network preview --blueprint ./plutus.json
cvs-deploy verify --network preview --blueprint ./plutus.json --on-chain
```

See [deployments/README.md](https://github.com/SteerProtocol/cardano-tokenized-vault-standard/blob/main/deployments/README.md) for `.env` configuration, CIP-113 protocol setup, and local Yaci DevKit instructions.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
