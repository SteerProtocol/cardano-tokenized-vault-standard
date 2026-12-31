// Authenticated internal NAV ingestion route (`POST /v1/internal/nav-snapshots`).
// Enforces fail-closed auth, Zod schema checks, authoritative vault lookup, mandatory
// `decodeValuationEnvelope` CBOR parity, TTL bounds, optional Ed25519 committee
// verification, idempotent deduplication, and external UTxO dependency registration.

import type { PublishNavSnapshotResponse } from "@cvs/client";
import {
  bytesToHex,
  decodePlutusData,
  encodePlutusData,
  hexToBytes,
  validPosixMs,
  validSQty,
  validUQty,
  type Hash28,
  type ValuationClaim,
  type ValuationEnvelope,
} from "@cvs/core";
import { decodeValuationEnvelope, encodeValuationEnvelope } from "@cvs/schemas";
import { hexEq, verifySignedValuationEnvelope } from "@cvs/tx";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { CvsReadEngine, ReadEngineHttpError } from "../../read-engine.ts";
import type { VaultConfigRow, VaultRow } from "../../schema.ts";
import type { CompiledInternalAuth } from "../auth.ts";
import type { IndexerMetrics } from "../../ops/metrics.ts";
import type { VaultRouteHelpers } from "./vaults.ts";

export interface NavCommitteeConfig {
  readonly threshold: number;
  readonly committeePubKeys: readonly string[];
}

export interface InternalNavRouteOptions {
  readonly auth: CompiledInternalAuth;
  readonly navCommittees?: Readonly<Record<string, NavCommitteeConfig>>;
  readonly requireCommitteeVerification?: boolean;
  readonly metrics?: IndexerMetrics;
}

const UQTY_RE = /^(0|[1-9][0-9]*)$/;
const SQTY_RE = /^(0|-?[1-9][0-9]*)$/;
const HEX28_RE = /^[0-9a-fA-F]{56}$/;
const HEX32_RE = /^[0-9a-fA-F]{64}$/;
const NON_EMPTY_HEX_RE = /^([0-9a-fA-F]{2})+$/;
const OUTREF_RE = /^[0-9a-fA-F]{64}#(0|[1-9][0-9]*)$/;
const EMPTY_BYTES = new Uint8Array(0);

const uqtyStringSchema = z
  .string()
  .max(39)
  .regex(UQTY_RE, "Expected canonical non-negative base-10 integer string")
  .refine((s) => validUQty(BigInt(s)), "Value out of 128-bit UQty bounds");

const sqtyStringSchema = z
  .string()
  .max(40)
  .regex(SQTY_RE, "Expected canonical signed base-10 integer string")
  .refine((s) => validSQty(BigInt(s)), "Value out of 128-bit SQty bounds");

const posixMsStringSchema = z
  .string()
  .max(16)
  .regex(UQTY_RE, "Expected canonical non-negative POSIX ms string")
  .refine((s) => validPosixMs(BigInt(s)), "Timestamp out of posix_ms bounds");

const PublishNavPositionSchema = z
  .object({
    slotId: z
      .string()
      .regex(HEX32_RE, "slotId must be a 64-char hex string")
      .transform((s) => s.toLowerCase())
      .optional(),
    slotIndex: z.number().int().nonnegative().refine(Number.isSafeInteger),
    protocolId: z.string().min(1),
    positionType: z.string().min(1),
    assetValue: sqtyStringSchema,
    debtValue: uqtyStringSchema,
    metadata: z.record(z.unknown()).optional(),
  })
  .superRefine((pos, ctx) => {
    const marked = BigInt(pos.assetValue) - BigInt(pos.debtValue);
    if (!validSQty(marked)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["assetValue"],
        message: "position assetValue - debtValue out of 128-bit SQty bounds",
      });
    }
  });

const PublishNavSnapshotRequestSchema = z
  .object({
    vaultId: z
      .string()
      .regex(HEX28_RE, "vaultId must be a 56-char hex string")
      .transform((s) => s.toLowerCase()),
    basisKind: z.enum(["STRATEGY_NONCE", "EPOCH_ID"]),
    basisKey: z.string().min(1).max(256),
    strategyNonce: uqtyStringSchema.optional(),
    asOfSlot: z.number().int().nonnegative().refine(Number.isSafeInteger),
    validFrom: posixMsStringSchema,
    validTo: posixMsStringSchema,
    grossAssets: uqtyStringSchema,
    totalLiabilities: uqtyStringSchema,
    netEquity: sqtyStringSchema,
    provenance: z.enum(["pull_oracle", "epoch_attested"]),
    envelopeCbor: z
      .string()
      .min(2)
      .regex(NON_EMPTY_HEX_RE, "envelopeCbor must be a non-empty even-length hex string")
      .transform((s) => s.toLowerCase()),
    positions: z.array(PublishNavPositionSchema).max(64).optional(),
    dependsOnUtxos: z
      .array(
        z
          .string()
          .regex(OUTREF_RE, 'dependsOnUtxos items must match "<64-hex>#<index>"')
          .transform((s) => s.toLowerCase()),
      )
      .max(256)
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (BigInt(val.validFrom) >= BigInt(val.validTo)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["validTo"],
        message: "validFrom must be strictly less than validTo",
      });
    }
    const expectedNet = BigInt(val.grossAssets) - BigInt(val.totalLiabilities);
    if (BigInt(val.netEquity) !== expectedNet) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["netEquity"],
        message: "netEquity must equal grossAssets - totalLiabilities",
      });
    }
    const expectedProvenance =
      val.basisKind === "STRATEGY_NONCE" ? "pull_oracle" : "epoch_attested";
    if (val.provenance !== expectedProvenance) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provenance"],
        message: `provenance must be "${expectedProvenance}" for basisKind=${val.basisKind}`,
      });
    }
  });

const utf8Decoder = new TextDecoder();

type PortfolioNavClaim = Extract<ValuationClaim, { readonly kind: "PortfolioNAV" }>;

interface StoredManagedTerms {
  readonly networkDomain: string;
  readonly accountingProfile?:
    | { readonly kind: "DirectCustody" }
    | {
        readonly kind: "ManagedVault";
        readonly valuationValidator: string;
        readonly maxValuationAgeMs: string;
      };
}

function normalizeCommittees(
  raw: Readonly<Record<string, NavCommitteeConfig>> | undefined,
): ReadonlyMap<string, NavCommitteeConfig> {
  const map = new Map<string, NavCommitteeConfig>();
  if (!raw) return map;
  for (const [k, v] of Object.entries(raw)) {
    map.set(k.toLowerCase(), v);
  }
  return map;
}

export function registerInternalRoutes(
  app: Hono,
  engine: CvsReadEngine,
  helpers: VaultRouteHelpers,
  opts: InternalNavRouteOptions,
): void {
  const committeeMap = normalizeCommittees(opts.navCommittees);
  const requireCommittee = opts.requireCommitteeVerification ?? false;

  app.post("/v1/internal/nav-snapshots", async (c: Context) => {
    if (!opts.auth.configured) {
      return helpers.json(c, 401, {
        error: "UNAUTHORIZED",
        message: "Internal NAV ingestion authentication is not configured",
      });
    }

    const reqHeaders = c.req.raw.headers;
    const preflightResult = opts.auth.preflight ? opts.auth.preflight(reqHeaders) : null;
    if (preflightResult !== null && !preflightResult.ok) {
      return helpers.json(c, preflightResult.status, {
        error: preflightResult.error,
        message: preflightResult.message,
      });
    }

    const hasHmacHeaders =
      reqHeaders.get("x-cvs-signature") !== null ||
      reqHeaders.get("x-cvs-timestamp") !== null ||
      reqHeaders.get("x-cvs-key-id") !== null;
    const hasAuthHeader = reqHeaders.get("authorization") !== null;
    if (!hasHmacHeaders && !hasAuthHeader) {
      return helpers.json(c, 401, {
        error: "UNAUTHORIZED",
        message: "Missing authentication credentials",
      });
    }
    if (!hasHmacHeaders && preflightResult === null) {
      const bearerResult = opts.auth.verify({
        method: "POST",
        pathname: "/v1/internal/nav-snapshots",
        headers: reqHeaders,
        rawBodyBytes: EMPTY_BYTES,
      });
      if (!bearerResult.ok) {
        return helpers.json(c, bearerResult.status, {
          error: bearerResult.error,
          message: bearerResult.message,
        });
      }
    }

    const rawBytes = await helpers.readRawBodyBytes(c.req.raw);

    if (preflightResult === null) {
      const authResult = opts.auth.verify({
        method: "POST",
        pathname: "/v1/internal/nav-snapshots",
        headers: reqHeaders,
        rawBodyBytes: rawBytes,
      });
      if (!authResult.ok) {
        return helpers.json(c, authResult.status, {
          error: authResult.error,
          message: authResult.message,
        });
      }
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(utf8Decoder.decode(rawBytes));
    } catch {
      throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body is not valid JSON");
    }
    if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
      throw new ReadEngineHttpError(400, "INVALID_JSON", "Request body must be a JSON object");
    }

    const parsedBody = PublishNavSnapshotRequestSchema.safeParse(rawJson);
    if (!parsedBody.success) {
      const firstIssue = parsedBody.error.issues[0];
      const pathStr = firstIssue?.path.length ? `${firstIssue.path.join(".")}: ` : "";
      throw new ReadEngineHttpError(
        400,
        "INVALID_NAV_SNAPSHOT",
        `${pathStr}${firstIssue?.message ?? "Invalid NAV snapshot request"}`,
      );
    }
    const body = parsedBody.data;
    const vaultId: Hash28 = body.vaultId;

    // Authoritative vault, config, and indexed tip lookup inside a coherent read snapshot
    const vaultContext = await engine.ingestor.db.readSnapshot(async () => {
      const tipSlot = (await engine.ingestor.db.getLatestCursor())?.slot ?? 0;
      const vault = await engine.ingestor.db.queryOne<VaultRow>(
        "SELECT * FROM vaults WHERE vault_id = ?",
        [vaultId],
      );
      if (!vault) return null;
      const cfg =
        (await engine.ingestor.db.queryOne<VaultConfigRow>(
          "SELECT * FROM vault_configs WHERE vault_id = ? AND is_current = 1 LIMIT 1",
          [vaultId],
        )) ??
        (await engine.ingestor.db.queryOne<VaultConfigRow>(
          "SELECT * FROM vault_configs WHERE vault_id = ? ORDER BY config_version DESC LIMIT 1",
          [vaultId],
        ));
      return cfg ? { vault, cfg, tipSlot } : null;
    });

    if (!vaultContext) {
      return helpers.json(c, 404, {
        error: "VAULT_NOT_FOUND",
        message: `Unknown vault ${vaultId}`,
        details: { vaultId },
      });
    }

    const { vault, cfg, tipSlot } = vaultContext;
    if (tipSlot > 0 && body.asOfSlot > tipSlot) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_NAV_SNAPSHOT",
        "asOfSlot cannot exceed indexed chain tip slot",
      );
    }
    const storedTerms = JSON.parse(cfg.terms_json) as StoredManagedTerms;
    if (
      vault.status !== "active" ||
      vault.accounting_profile_kind !== "managed_vault" ||
      storedTerms.accountingProfile?.kind !== "ManagedVault"
    ) {
      throw new ReadEngineHttpError(
        400,
        "VAULT_NOT_MANAGED",
        `Vault ${vaultId} is not an active ManagedVault`,
      );
    }

    const managedProfile = storedTerms.accountingProfile;
    const maxValuationAgeMs = BigInt(managedProfile.maxValuationAgeMs);

    // Mandatory ValuationEnvelope CBOR decoding & canonical encoding enforcement
    let envelope: ValuationEnvelope;
    let canonicalEnvelopeCbor: string;
    try {
      envelope = decodeValuationEnvelope(decodePlutusData(hexToBytes(body.envelopeCbor)));
      canonicalEnvelopeCbor = bytesToHex(encodePlutusData(encodeValuationEnvelope(envelope)));
    } catch (err) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_ENVELOPE_CBOR",
        err instanceof Error ? `Invalid ValuationEnvelope CBOR: ${err.message}` : "Invalid ValuationEnvelope CBOR",
      );
    }
    if (body.envelopeCbor.toLowerCase() !== canonicalEnvelopeCbor) {
      throw new ReadEngineHttpError(
        400,
        "INVALID_ENVELOPE_CBOR",
        "ValuationEnvelope CBOR is not canonically encoded",
      );
    }

    const matchingClaims = envelope.claims.filter(
      (cl): cl is PortfolioNavClaim =>
        cl.kind === "PortfolioNAV" && cl.vaultId.toLowerCase() === vaultId,
    );
    if (matchingClaims.length !== 1) {
      throw new ReadEngineHttpError(
        400,
        "ENVELOPE_CLAIM_MISMATCH",
        matchingClaims.length === 0
          ? `ValuationEnvelope contains no PortfolioNAV claim for vault ${vaultId}`
          : `ValuationEnvelope contains ${matchingClaims.length} duplicate PortfolioNAV claims for vault ${vaultId}`,
      );
    }
    const claim = matchingClaims[0]!;

    // Denomination parity against authoritative vault underlying
    const denomMatches =
      vault.underlying_policy === null
        ? claim.denomAsset.kind === "Ada"
        : claim.denomAsset.kind === "NativeAsset" &&
          hexEq(claim.denomAsset.policy, vault.underlying_policy) &&
          hexEq(claim.denomAsset.name, vault.underlying_name ?? "");
    if (!denomMatches) {
      throw new ReadEngineHttpError(
        400,
        "ENVELOPE_CLAIM_MISMATCH",
        "PortfolioNAV claim denomAsset does not match vault underlying asset",
      );
    }

    // Basis parity (Mode 2 STRATEGY_NONCE vs Mode 3 EPOCH_ID)
    let dbBasisKind: "strategy_nonce_external" | "epoch_attested";
    let dbBasisKey: string;
    let dbProvenance: "pull_oracle" | "epoch_attested";
    let resolvedStrategyNonce: string;

    if (body.basisKind === "STRATEGY_NONCE") {
      if (claim.basis.kind !== "StrategyNonceExternal") {
        throw new ReadEngineHttpError(
          400,
          "ENVELOPE_CLAIM_MISMATCH",
          `Expected StrategyNonceExternal claim basis for basisKind=STRATEGY_NONCE, got ${claim.basis.kind}`,
        );
      }
      const claimNonce = claim.basis.strategyNonce.toString();
      if (body.strategyNonce !== undefined && body.strategyNonce !== claimNonce) {
        throw new ReadEngineHttpError(
          400,
          "ENVELOPE_CLAIM_MISMATCH",
          `Request strategyNonce (${body.strategyNonce}) does not match envelope (${claimNonce})`,
        );
      }
      if (body.basisKey !== claimNonce && body.basisKey !== `strategy_nonce:${claimNonce}`) {
        throw new ReadEngineHttpError(
          400,
          "ENVELOPE_CLAIM_MISMATCH",
          `Request basisKey (${body.basisKey}) does not match envelope strategyNonce (${claimNonce})`,
        );
      }
      dbBasisKind = "strategy_nonce_external";
      dbBasisKey = claimNonce;
      dbProvenance = "pull_oracle";
      resolvedStrategyNonce = claimNonce;
    } else {
      if (claim.basis.kind !== "EpochAttested") {
        throw new ReadEngineHttpError(
          400,
          "ENVELOPE_CLAIM_MISMATCH",
          `Expected EpochAttested claim basis for basisKind=EPOCH_ID, got ${claim.basis.kind}`,
        );
      }
      const claimEpochId = claim.basis.epochId.toString();
      const claimNonce = claim.basis.strategyNonce.toString();
      const expectedEpochKey = `${claimEpochId}:${claim.basis.sealedSeq.toString()}:${claimNonce}`;
      if (body.strategyNonce !== undefined && body.strategyNonce !== claimNonce) {
        throw new ReadEngineHttpError(
          400,
          "ENVELOPE_CLAIM_MISMATCH",
          `Request strategyNonce (${body.strategyNonce}) does not match envelope (${claimNonce})`,
        );
      }
      if (body.basisKey !== expectedEpochKey && body.basisKey !== claimEpochId) {
        throw new ReadEngineHttpError(
          400,
          "ENVELOPE_CLAIM_MISMATCH",
          `Request basisKey (${body.basisKey}) does not match envelope epoch basis (${expectedEpochKey})`,
        );
      }
      dbBasisKind = "epoch_attested";
      dbBasisKey = expectedEpochKey;
      dbProvenance = "epoch_attested";
      resolvedStrategyNonce = claimNonce;
    }

    // Validity window & accounting totals parity
    if (
      claim.validity.validFrom !== BigInt(body.validFrom) ||
      claim.validity.validTo !== BigInt(body.validTo)
    ) {
      throw new ReadEngineHttpError(
        400,
        "ENVELOPE_CLAIM_MISMATCH",
        "Request validFrom/validTo does not match ValuationEnvelope validity window",
      );
    }
    if (claim.validity.validTo - claim.validity.validFrom > maxValuationAgeMs) {
      throw new ReadEngineHttpError(
        400,
        "ENVELOPE_TTL_EXCEEDED",
        `Envelope validity window (${(claim.validity.validTo - claim.validity.validFrom).toString()} ms) exceeds vault maxValuationAgeMs (${maxValuationAgeMs.toString()} ms)`,
      );
    }
    if (
      claim.grossAssets !== BigInt(body.grossAssets) ||
      claim.totalLiabilities !== BigInt(body.totalLiabilities) ||
      claim.netEquity !== BigInt(body.netEquity)
    ) {
      throw new ReadEngineHttpError(
        400,
        "ENVELOPE_CLAIM_MISMATCH",
        "Request grossAssets/totalLiabilities/netEquity does not match ValuationEnvelope claim",
      );
    }

    // Optional / required Ed25519 committee signature verification
    const committee =
      committeeMap.get(vaultId) ?? committeeMap.get(managedProfile.valuationValidator.toLowerCase());
    if (committee !== undefined || requireCommittee) {
      if (committee === undefined) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_ENVELOPE_SIGNATURE",
          `Committee signature verification is required but no committee is configured for vault ${vaultId}`,
        );
      }
      try {
        await verifySignedValuationEnvelope({
          envelope,
          networkDomain: storedTerms.networkDomain,
          committeePubKeys: committee.committeePubKeys,
          threshold: committee.threshold,
        });
      } catch (err) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_ENVELOPE_SIGNATURE",
          err instanceof Error ? err.message : "ValuationEnvelope Ed25519 committee signature verification failed",
        );
      }
    }

    const enrichedPositionsJson =
      body.positions !== undefined
        ? JSON.stringify(
            body.positions.map((p) => ({
              ...(p.slotId !== undefined ? { slotId: p.slotId } : {}),
              slotIndex: p.slotIndex,
              protocolId: p.protocolId,
              positionType: p.positionType,
              assetValue: p.assetValue,
              debtValue: p.debtValue,
              markedValue: (BigInt(p.assetValue) - BigInt(p.debtValue)).toString(),
              ...(p.metadata !== undefined ? { metadata: p.metadata } : {}),
            })),
          )
        : null;

    // Atomically re-verify tipSlot, active ManagedVault status, and config_version together with
    // idempotent ingestion inside ONE serialized write transaction to close any concurrent
    // block/rollback/ExecuteUpdate TOCTOU window on both SQLite & PostgreSQL.
    const txOutcome = await engine.ingestor.withWriteTransaction(async () => {
      const postAwaitTipSlot = (await engine.ingestor.db.getLatestCursor())?.slot ?? 0;
      if (postAwaitTipSlot > 0 && body.asOfSlot > postAwaitTipSlot) {
        throw new ReadEngineHttpError(
          400,
          "INVALID_NAV_SNAPSHOT",
          "asOfSlot cannot exceed indexed chain tip slot",
        );
      }
      const postAwaitVault = await engine.ingestor.db.queryOne<{
        status: string;
        accounting_profile_kind: string;
      }>("SELECT status, accounting_profile_kind FROM vaults WHERE vault_id = ?", [vaultId]);
      if (!postAwaitVault) {
        return { found: false as const };
      }
      if (
        postAwaitVault.status !== "active" ||
        postAwaitVault.accounting_profile_kind !== "managed_vault"
      ) {
        throw new ReadEngineHttpError(
          400,
          "VAULT_NOT_MANAGED",
          `Vault ${vaultId} is not an active ManagedVault`,
        );
      }
      const postAwaitCfg =
        (await engine.ingestor.db.queryOne<{ config_version: number }>(
          "SELECT config_version FROM vault_configs WHERE vault_id = ? AND is_current = 1 LIMIT 1",
          [vaultId],
        )) ??
        (await engine.ingestor.db.queryOne<{ config_version: number }>(
          "SELECT config_version FROM vault_configs WHERE vault_id = ? ORDER BY config_version DESC LIMIT 1",
          [vaultId],
        ));
      if (!postAwaitCfg || postAwaitCfg.config_version !== cfg.config_version) {
        throw new ReadEngineHttpError(
          409,
          "CONFIG_VERSION_CHANGED",
          `Vault ${vaultId} configuration changed during verification (expected config_version ${cfg.config_version}, found ${postAwaitCfg?.config_version ?? "none"})`,
        );
      }

      const ingested = await engine.ingestor.ingestNavSnapshotIdempotent({
        vaultId,
        basisKind: dbBasisKind,
        basisKey: dbBasisKey,
        strategyNonce: resolvedStrategyNonce,
        asOfSlot: body.asOfSlot,
        validFrom: Number(claim.validity.validFrom),
        validTo: Number(claim.validity.validTo),
        grossAssets: claim.grossAssets,
        totalLiabilities: claim.totalLiabilities,
        netEquity: claim.netEquity,
        provenance: dbProvenance,
        rawPositionsJson: enrichedPositionsJson,
        envelopeCbor: canonicalEnvelopeCbor,
        dependsOnUtxos: body.dependsOnUtxos,
      });
      return { found: true as const, ingested };
    });

    if (!txOutcome.found) {
      return helpers.json(c, 404, {
        error: "VAULT_NOT_FOUND",
        message: `Unknown vault ${vaultId}`,
        details: { vaultId },
      });
    }
    const { ingested } = txOutcome;
    opts.metrics?.recordNavSnapshotIngested(dbProvenance, ingested.deduplicated);

    const responseBody: PublishNavSnapshotResponse = {
      id: ingested.id,
      vaultId,
      basisKind: body.basisKind,
      basisKey: dbBasisKey,
      asOfSlot: ingested.asOfSlot,
      deduplicated: ingested.deduplicated,
      dependsOnUtxosCount: ingested.dependsOnUtxosCount,
      createdAt: ingested.createdAt,
    };

    return helpers.json(c, ingested.deduplicated ? 200 : 201, responseBody);
  });

  app.all("/v1/internal/nav-snapshots", helpers.methodNotAllowed(["POST"]));
}
