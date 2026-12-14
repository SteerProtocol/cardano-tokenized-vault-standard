# `@cvs/client`

Browser/edge-safe typed OpenAPI 3.1 HTTP client (`CvsClient`) for `@cvs/indexer`, featuring `expectedBasis` optimistic concurrency retries, local `@cvs/core` quote cross-verification, and WebCrypto-authenticated NAV snapshot publishing.

## Runtime Profile

- **Environment:** Browser, Edge Workers, Deno, Bun, and Node.js (ESM-only).
- **Guarantees:** Zero Node built-ins, zero WASM, `"sideEffects": false`.

## Install

```bash
npm install @cvs/client @cvs/core
```

## Key Exports

- **`CvsClient`:** Typed methods covering all 11 normative `cvs-api-v1.yaml` endpoints:
  - Health & Status: `healthLive()`, `healthReady()`, `getStatus()`
  - Discovery & Vault Details: `listVaults(query?)`, `getVault(vaultId)`, `discoverByShare(sharePolicy, shareAssetNameHex, opts?)`
  - Atomic Reads, Quotes & NAV: `readVault(vaultId, req?, opts?)` (with `expectedBasis` optimistic concurrency retries), `verifiedSyncQuote(vaultId, op, amount, opts?)` (local `@cvs/core` cross-check), `getNav(vaultId, opts?)`
  - Async Requests & Claims: `listRequests(vaultId, query?)`, `listClaims(vaultId, query?)`, `iterateOpenRequests(...)`, `iterateOpenClaims(...)`
  - Internal Valuation Ingestion: `publishNavSnapshot(request, auth, opts?)` (supports Bearer token or WebCrypto HMAC-SHA256 request signing).
- **DTO & Error Types:** Strict TypeScript DTOs synchronized with `specs/openapi/cvs-api-v1.yaml`, plus `CvsHttpError` and `CvsBasisMismatchError`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
