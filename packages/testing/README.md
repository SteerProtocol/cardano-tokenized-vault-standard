# `@cvs/testing` *(Private Workspace Harness)*

Private internal verification package (`"private": true`, never published to npm) for the **CVS-3** monorepo.

## Responsibilities

- **Real Plutus V3 UPLC Evaluator (`CvsBlueprintRig`, `UplcTxAdapter`):** Executes `@cvs/tx`-built Conway CBOR transactions directly against compiled `contracts/plutus.json` (and adapter blueprints) using native `aiken tx simulate` — zero WASM, real Plutus V3 ExUnits metering.
- **Local Ogmios v6 ChainSync Test Server (`OgmiosWsTestServer`):** `ws`-backed JSON-RPC ChainSync harness supporting `findIntersection`, `nextBlock` (`rollForward`), and live `rollBackward` reorg simulation for `@cvs/indexer` and `@cvs/deploy` E2E tests.
- **Spec-Drift & Purity Gates (`test/spec-drift.test.ts`):**
  - Verifies `specs/vectors/wire.cddl`, `specs/vectors/schema.json`, `specs/vectors/math-vectors.json`, and `specs/openapi/cvs-api-v1.yaml` via `yaml` + `Ajv2020`.
  - Enforces browser/edge purity (zero Node built-ins, zero WASM, zero phantom imports) across `@cvs/{core,schemas,client,tx}`.
  - Enforces npm publishability metadata, `LICENSE`/`README.md`, and zero private runtime dependencies across all 9 publishable workspace packages.
- **Property & Fuzz Suites:** Deterministic randomized testing for vault math, CBOR codecs, and transaction verifiers.

## Running From Repository Root

```bash
npm run test:dist
npm test
```

## License

Apache-2.0.
