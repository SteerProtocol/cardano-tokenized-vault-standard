# `@cvs/testing` *(Private Workspace Harness)*

Private internal verification package (`"private": true`, never published to npm) for the **CVS-3** monorepo.

## Responsibilities

- **Real Plutus V3 UPLC Evaluator (`CvsBlueprintRig`, `UplcTxAdapter`):** Executes `@cvs/tx`-built Conway CBOR transactions directly against compiled `contracts/plutus.json` (and adapter blueprints) using native `aiken tx simulate` for real Plutus V3 ExUnits metering (blueprint parameterization is handled by `@cvs/schemas` via `@lucid-evolution/uplc`).
- **Local Ogmios v6 ChainSync Test Server (`OgmiosWsTestServer`):** `ws`-backed JSON-RPC ChainSync harness supporting `findIntersection`, `nextBlock` (`rollForward`), and live `rollBackward` reorg simulation for `@cvs/indexer` and `@cvs/deploy` E2E tests.
- **Spec-Drift & Manifest Gates (`test/spec-drift.test.ts`):**
  - Verifies `specs/vectors/wire.cddl`, `specs/vectors/schema.json`, `specs/vectors/math-vectors.json`, `specs/openapi/cvs-api-v1.yaml`, and `deployments/preview.manifest.json` against `deployments/manifest.schema.json` and `contracts/plutus.json` via `yaml` + `Ajv2020`.
  - Enforces npm publishability metadata, `LICENSE`/`README.md`, and zero private runtime dependencies across all 9 publishable workspace packages (server-only Node API isolation across `@cvs/{core,schemas,client,tx}` is enforced by Biome `noNodejsModules` and `tsconfig.build.json` `"types": []`).
- **Property & Fuzz Suites:** Deterministic randomized testing for vault math, CBOR codecs, and transaction verifiers.

## Running From Repository Root

```bash
npm run test:dist
npm test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE).
