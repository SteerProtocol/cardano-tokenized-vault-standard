// Fail-closed authentication verifier for `POST /v1/internal/nav-snapshots`.
// Supports constant-time SHA-256 Bearer tokens and HMAC-SHA256 signed requests.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface InternalNavAuthConfig {
  /** Allowed static bearer tokens (compared via constant-time SHA-256 digest equality). */
  readonly bearerTokens?: readonly string[];
  /** Keyed HMAC-SHA256 secrets (`X-CVS-Key-Id` -> secret). */
  readonly hmacKeys?: Readonly<Record<string, string>>;
  /** Default HMAC-SHA256 secret when `X-CVS-Key-Id` is omitted. */
  readonly hmacSecret?: string;
  /** Maximum permitted `|nowSec - X-CVS-Timestamp|` skew in seconds (default `300`). */
  readonly maxClockSkewSec?: number;
  /** Clock override returning current Unix timestamp in seconds (for deterministic tests). */
  readonly nowSec?: () => number;
}

export type AuthVerifyResult =
  | { readonly ok: true; readonly scheme: "bearer" | "hmac"; readonly keyId?: string }
  | { readonly ok: false; readonly status: 401 | 403; readonly error: string; readonly message: string };

export interface AuthVerifyInput {
  readonly method: string;
  readonly pathname: string;
  readonly headers: Headers;
  readonly rawBodyBytes: Uint8Array;
}

const DEFAULT_MAX_CLOCK_SKEW_SEC = 300;
const MAX_KEY_ID_LENGTH = 128;
const TIMESTAMP_RE = /^(0|[1-9][0-9]*)$/;
const SIGNATURE_RE = /^sha256=([0-9a-fA-F]{64})$/;
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const INVALID_HMAC_CREDENTIALS_MSG = "Invalid HMAC credentials";

function sha256Digest(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

export interface CompiledInternalAuth {
  readonly configured: boolean;
  /**
   * Optional header-only preflight run BEFORE buffering the request body:
   * - Returns `{ ok: false, ... }` when auth is unconfigured, credentials are missing,
   *   Bearer auth fails, or HMAC headers are malformed/expired.
   * - Returns `{ ok: true, scheme: "bearer" }` when Bearer auth succeeds immediately.
   * - Returns `null` when HMAC headers look structurally valid and body bytes must be verified.
   */
  preflight?(headers: Headers): AuthVerifyResult | null;
  verify(input: AuthVerifyInput): AuthVerifyResult;
}

/** Pre-compile bearer digests and HMAC key table once per router instance. */
export function compileInternalAuth(
  config: InternalNavAuthConfig | undefined,
): CompiledInternalAuth {
  if (config === undefined) {
    const unconfiguredResult: AuthVerifyResult = {
      ok: false,
      status: 401,
      error: "UNAUTHORIZED",
      message: "Internal NAV ingestion authentication is not configured",
    };
    return {
      configured: false,
      preflight: () => unconfiguredResult,
      verify: () => unconfiguredResult,
    };
  }

  const bearerDigests: Buffer[] = [];
  if (config.bearerTokens) {
    for (const token of config.bearerTokens) {
      if (typeof token === "string" && token.length > 0) {
        bearerDigests.push(sha256Digest(token));
      }
    }
  }

  const hmacKeysMap = new Map<string, string>();
  if (config.hmacKeys) {
    for (const [k, v] of Object.entries(config.hmacKeys)) {
      if (k.length > 0 && typeof v === "string" && v.length > 0) {
        hmacKeysMap.set(k, v);
      }
    }
  }
  const defaultHmacSecret =
    typeof config.hmacSecret === "string" && config.hmacSecret.length > 0
      ? config.hmacSecret
      : undefined;

  const hasHmac = hmacKeysMap.size > 0 || defaultHmacSecret !== undefined;
  const hasBearer = bearerDigests.length > 0;
  const configured = hasHmac || hasBearer;

  const maxClockSkewSec =
    config.maxClockSkewSec !== undefined &&
    Number.isSafeInteger(config.maxClockSkewSec) &&
    config.maxClockSkewSec >= 0
      ? config.maxClockSkewSec
      : DEFAULT_MAX_CLOCK_SKEW_SEC;

  const nowSecFn = config.nowSec ?? (() => Math.floor(Date.now() / 1000));

  const verifyBearerHeader = (authHeader: string): AuthVerifyResult => {
    const match = BEARER_RE.exec(authHeader.trim());
    if (!match) {
      return {
        ok: false,
        status: 401,
        error: "UNAUTHORIZED",
        message: "Invalid Authorization header (expected Bearer token)",
      };
    }
    if (!hasBearer) {
      return {
        ok: false,
        status: 401,
        error: "UNAUTHORIZED",
        message: "Bearer token authentication is not enabled",
      };
    }

    const providedDigest = sha256Digest(match[1]!);
    let matched = 0;
    for (const digest of bearerDigests) {
      if (timingSafeEqual(digest, providedDigest)) {
        matched |= 1;
      }
    }
    if (matched === 1) {
      return { ok: true, scheme: "bearer" };
    }
    return {
      ok: false,
      status: 401,
      error: "UNAUTHORIZED",
      message: "Invalid bearer token",
    };
  };

  const validateHmacHeaders = (
    sigHeader: string | null,
    tsHeader: string | null,
  ):
    | { readonly ok: true; readonly tsTrimmed: string; readonly providedSigBuf: Buffer }
    | { readonly ok: false; readonly result: AuthVerifyResult } => {
    if (!hasHmac) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "HMAC authentication is not enabled",
        },
      };
    }
    if (tsHeader === null || sigHeader === null) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "Both X-CVS-Timestamp and X-CVS-Signature headers are required for HMAC auth",
        },
      };
    }

    const tsTrimmed = tsHeader.trim();
    if (!TIMESTAMP_RE.test(tsTrimmed)) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "Invalid X-CVS-Timestamp header (expected integer Unix seconds)",
        },
      };
    }
    const tsNum = Number(tsTrimmed);
    if (!Number.isSafeInteger(tsNum)) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "X-CVS-Timestamp out of safe integer range",
        },
      };
    }

    const skew = Math.abs(nowSecFn() - tsNum);
    if (skew > maxClockSkewSec) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: `Request timestamp skew (${skew}s) exceeds maximum allowed (${maxClockSkewSec}s)`,
        },
      };
    }

    const sigMatch = SIGNATURE_RE.exec(sigHeader.trim());
    if (!sigMatch) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "Invalid X-CVS-Signature format (expected sha256=<64-hex>)",
        },
      };
    }

    return {
      ok: true,
      tsTrimmed,
      providedSigBuf: Buffer.from(sigMatch[1]!, "hex"),
    };
  };

  return {
    configured,
    preflight(headers: Headers): AuthVerifyResult | null {
      if (!configured) {
        return {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "Internal NAV ingestion authentication is not configured",
        };
      }

      const sigHeader = headers.get("x-cvs-signature");
      const tsHeader = headers.get("x-cvs-timestamp");
      const keyIdHeader = headers.get("x-cvs-key-id");
      const authHeader = headers.get("authorization");

      if (sigHeader !== null || tsHeader !== null || keyIdHeader !== null) {
        const check = validateHmacHeaders(sigHeader, tsHeader);
        if (!check.ok) {
          return check.result;
        }
        return null;
      }

      if (authHeader !== null) {
        return verifyBearerHeader(authHeader);
      }

      return {
        ok: false,
        status: 401,
        error: "UNAUTHORIZED",
        message: "Missing authentication credentials",
      };
    },
    verify(input: AuthVerifyInput): AuthVerifyResult {
      if (!configured) {
        return {
          ok: false,
          status: 401,
          error: "UNAUTHORIZED",
          message: "Internal NAV ingestion authentication is not configured",
        };
      }

      const sigHeader = input.headers.get("x-cvs-signature");
      const tsHeader = input.headers.get("x-cvs-timestamp");
      const keyIdHeader = input.headers.get("x-cvs-key-id");
      const authHeader = input.headers.get("authorization");

      // Prefer HMAC verification whenever any X-CVS-* HMAC header is present
      if (sigHeader !== null || tsHeader !== null || keyIdHeader !== null) {
        const headerCheck = validateHmacHeaders(sigHeader, tsHeader);
        if (!headerCheck.ok) {
          return headerCheck.result;
        }
        const { tsTrimmed, providedSigBuf } = headerCheck;

        let secret: string | undefined;
        let resolvedKeyId: string | undefined;
        if (keyIdHeader !== null && keyIdHeader.trim().length > 0) {
          resolvedKeyId = keyIdHeader.trim();
          if (resolvedKeyId.length > MAX_KEY_ID_LENGTH) {
            return {
              ok: false,
              status: 401,
              error: "UNAUTHORIZED",
              message: INVALID_HMAC_CREDENTIALS_MSG,
            };
          }
          secret = hmacKeysMap.get(resolvedKeyId);
          if (secret === undefined) {
            return {
              ok: false,
              status: 401,
              error: "UNAUTHORIZED",
              message: INVALID_HMAC_CREDENTIALS_MSG,
            };
          }
        } else {
          secret = defaultHmacSecret ?? hmacKeysMap.get("default");
          if (secret === undefined) {
            return {
              ok: false,
              status: 401,
              error: "UNAUTHORIZED",
              message: INVALID_HMAC_CREDENTIALS_MSG,
            };
          }
        }

        const bodyHashHex = sha256Digest(input.rawBodyBytes).toString("hex");
        const canonical = `${input.method.toUpperCase()}\n${input.pathname}\n${tsTrimmed}\n${bodyHashHex}`;
        const expectedSigBuf = createHmac("sha256", secret).update(canonical, "utf8").digest();

        if (
          expectedSigBuf.length !== providedSigBuf.length ||
          !timingSafeEqual(expectedSigBuf, providedSigBuf)
        ) {
          return {
            ok: false,
            status: 401,
            error: "UNAUTHORIZED",
            message: INVALID_HMAC_CREDENTIALS_MSG,
          };
        }

        return {
          ok: true,
          scheme: "hmac",
          ...(resolvedKeyId !== undefined ? { keyId: resolvedKeyId } : {}),
        };
      }

      if (authHeader !== null) {
        return verifyBearerHeader(authHeader);
      }

      return {
        ok: false,
        status: 401,
        error: "UNAUTHORIZED",
        message: "Missing authentication credentials",
      };
    },
  };
}
