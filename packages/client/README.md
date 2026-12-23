# `@cvs/client`

Typed OpenAPI 3.1 HTTP client (`CvsClient`) for `@cvs/indexer`, backed by `openapi-typescript`-generated schemas, featuring `expectedBasis` optimistic concurrency retries, local `@cvs/core` quote cross-verification, and `@noble/hashes` HMAC-SHA256 / Bearer NAV snapshot publishing.

## Runtime Profile & Bundler Notes

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only, zero server-only Node APIs, `"sideEffects": false`).
- **Bundler / Edge Setup:** Works out of the box in Next.js, Vite, and Cloudflare Workers (HMAC-SHA256 signing uses synchronous `@noble/hashes` via `@cvs/core`, so it works even on non-HTTPS local dev origins). If paired with WASM/polyfill-backed Cardano libraries, enable **Next.js** `experiments.asyncWebAssembly = true`, **Vite** `vite-plugin-wasm` + `vite-plugin-node-polyfills`, or **Cloudflare Workers** `compatibility_flags = ["nodejs_compat"]`.

## Install

```bash
npm install @cvs/client @cvs/core
```

## Key Exports

- **`CvsClient`:** Typed methods covering all 11 normative `cvs-api-v1.yaml` endpoints:
  - Health & Status: `healthLive()`, `healthReady()`, `getStatus()`
  - Discovery & Vault Details: `listVaults(query?)`, `getVault(vaultId)`, `discoverByShare(sharePolicy, shareAssetNameHex, opts?)`
  - Atomic Reads, Quotes & NAV: `readVault(vaultId, req?, opts?)` (with `expectedBasis` optimistic concurrency retries), `verifiedSyncQuote(vaultId, op, amount, opts?)` (local `@cvs/core` cross-check; pass `{ includeContext: true }` to receive `response.context` for zero-round-trip tx building), `getNav(vaultId, opts?)`
  - Async Requests & Claims: `listRequests(vaultId, query?)`, `listClaims(vaultId, query?)`, `iterateOpenRequests(...)`, `iterateOpenClaims(...)`
  - Internal Valuation Ingestion: `publishNavSnapshot(request, auth, opts?)` (supports Bearer token or `@noble/hashes` HMAC-SHA256 request signing). Note: omit `auth.keyId` when authenticating against an indexer configured with only a single `INTERNAL_NAV_HMAC_SECRET`; sending `X-CVS-Key-Id` fails closed (`401`) unless that key ID is registered in `INTERNAL_NAV_HMAC_KEYS_JSON`.
- **DTO, OpenAPI & Error Types:** `OpenApiComponents`, `OpenApiPaths` (generated directly from `specs/openapi/cvs-api-v1.yaml`), strict TypeScript DTOs, `CvsHttpError`, and `CvsBasisMismatchError`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
