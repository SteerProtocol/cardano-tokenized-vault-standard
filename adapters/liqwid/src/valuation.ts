// Mode 1 Deterministic Valuation Envelope Builder for `liqwid_valuation.ak`.
// Supports both `AssetPrice` (Tag 0) and `PortfolioNAV(OnChainSnapshot)` (Tag 1).
// Browser/edge-compatible ESM (no Node built-ins).

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_VALUATION_CLAIMS,
  pdList,
  validPosixMs,
  validUQty,
  type Hash28,
  type OutputReference,
  type PriceAssertion,
  type ValuationClaim,
  type ValuationEnvelope,
} from "@cvs/core";
import { assertHex28 } from "@cvs/schemas";
import {
  calcQTokensForSupply,
  calcUnderlyingForRedeem,
  normalizeLiqwidMarketConfig,
} from "./datums.ts";
import {
  LIQWID_EMPTY_ASSET_NAME,
  type LiqwidMarketConfig,
  type LiqwidMarketParams,
  type LiqwidMarketState,
} from "./types.ts";

export type LiqwidPriceQuery =
  | { readonly kind: "ConvertToShares"; readonly assetsIn: bigint }
  | { readonly kind: "ConvertToAssets"; readonly sharesIn: bigint }
  | { readonly kind: "PreviewRedeem"; readonly sharesIn: bigint };

export interface LiqwidPortfolioNavClaimInput {
  readonly kind: "PortfolioNAV";
  readonly vaultId: Hash28;
  readonly stateRef: OutputReference;
  readonly idleAssets: bigint;
  readonly qHeld: bigint;
  readonly maxValuationAgeMs?: bigint;
}

export interface LiqwidAssetPriceClaimInput {
  readonly kind: "AssetPrice";
  readonly queries: readonly LiqwidPriceQuery[];
}

export type LiqwidValuationClaimSpec = LiqwidPortfolioNavClaimInput | LiqwidAssetPriceClaimInput;

export interface BuildLiqwidValuationEnvelopeParams {
  readonly config: LiqwidMarketConfig;
  readonly marketState: LiqwidMarketState;
  readonly marketParams: LiqwidMarketParams;
  readonly validFrom: bigint;
  /** Optional upper validity bound; defaults to `lastBatchMs + maxBatchMs` and fails if `> marketDeadlineMs`. */
  readonly validTo?: bigint;
  readonly claim?: LiqwidValuationClaimSpec;
  readonly claims?: readonly LiqwidValuationClaimSpec[];
}

/**
 * Build a Mode 1 deterministic CVS-WIRE-3 `ValuationEnvelope` accepted by `liqwid_valuation.ak`
 * for `PortfolioNAV(OnChainSnapshot(stateRef))`, `AssetPrice`, or a combined claim list.
 */
export function buildLiqwidMode1ValuationEnvelope(
  params: BuildLiqwidValuationEnvelopeParams,
): ValuationEnvelope {
  const normConfig = normalizeLiqwidMarketConfig(params.config);
  const { marketState, marketParams } = params;
  if (!validPosixMs(marketState.lastBatchMs)) {
    throw new Error(
      `buildLiqwidMode1ValuationEnvelope: marketState.lastBatchMs out of posix_ms bounds (${marketState.lastBatchMs})`,
    );
  }
  if (marketParams.maxBatchMs <= 0n) {
    throw new Error(
      `buildLiqwidMode1ValuationEnvelope: marketParams.maxBatchMs must be > 0 (got ${marketParams.maxBatchMs})`,
    );
  }
  const marketDeadlineMs = marketState.lastBatchMs + marketParams.maxBatchMs;
  if (!validPosixMs(marketDeadlineMs)) {
    throw new Error(
      `buildLiqwidMode1ValuationEnvelope: Liqwid market deadline out of posix_ms bounds (${marketDeadlineMs})`,
    );
  }
  const validFrom = params.validFrom;
  const validTo = params.validTo ?? marketDeadlineMs;

  if (!validPosixMs(validFrom) || !validPosixMs(validTo) || validFrom >= validTo) {
    throw new Error(
      `buildLiqwidMode1ValuationEnvelope: invalid validity window [${validFrom}, ${validTo})`,
    );
  }
  if (validTo > marketDeadlineMs) {
    throw new Error(
      `buildLiqwidMode1ValuationEnvelope: validTo (${validTo}) exceeds Liqwid market deadline (${marketDeadlineMs})`,
    );
  }

  const specs: readonly LiqwidValuationClaimSpec[] =
    params.claims !== undefined
      ? params.claims
      : params.claim !== undefined
        ? [params.claim]
        : [];
  if (specs.length < 1 || specs.length > MAX_VALUATION_CLAIMS) {
    throw new Error(
      `buildLiqwidMode1ValuationEnvelope: claims count must be 1..${MAX_VALUATION_CLAIMS} (got ${specs.length})`,
    );
  }

  const claims: ValuationClaim[] = specs.map((spec, idx) => {
    if (spec.kind === "PortfolioNAV") {
      const vaultId = assertHex28(spec.vaultId, `claims[${idx}].vaultId`);
      if (vaultId === normConfig.qtokenPolicy) {
        throw new Error(`claims[${idx}]: vaultId must not equal qtokenPolicy`);
      }
      if (spec.maxValuationAgeMs !== undefined && validTo - validFrom > spec.maxValuationAgeMs) {
        throw new Error(
          `claims[${idx}]: validity width (${validTo - validFrom}) exceeds maxValuationAgeMs (${spec.maxValuationAgeMs})`,
        );
      }
      if (!validUQty(spec.idleAssets) || !validUQty(spec.qHeld)) {
        throw new Error(`claims[${idx}]: idleAssets and qHeld must be valid UQty`);
      }
      const qValue = calcUnderlyingForRedeem(spec.qHeld, marketState.rateNum, marketState.rateDen);
      const grossAssets = spec.idleAssets + qValue;
      if (!validUQty(grossAssets)) {
        throw new Error(`claims[${idx}]: grossAssets overflow (${grossAssets})`);
      }
      return {
        kind: "PortfolioNAV",
        vaultId,
        denomAsset: normConfig.underlying,
        basis: { kind: "OnChainSnapshot", stateRef: spec.stateRef },
        validity: { validFrom, validTo },
        grossAssets,
        totalLiabilities: 0n,
        netEquity: grossAssets,
      };
    }

    if (spec.queries.length < 1 || spec.queries.length > MAX_VALUATION_CLAIMS) {
      throw new Error(
        `claims[${idx}]: AssetPrice queries count must be 1..${MAX_VALUATION_CLAIMS} (got ${spec.queries.length})`,
      );
    }
    const seen = new Set<string>();
    const assertions: PriceAssertion[] = spec.queries.map((q, qi) => {
      if (q.kind === "ConvertToShares") {
        if (!validUQty(q.assetsIn)) throw new Error(`claims[${idx}].queries[${qi}] invalid assetsIn`);
        const key = `0:${q.assetsIn}`;
        if (seen.has(key)) throw new Error(`claims[${idx}]: duplicate AssetPrice query ${key}`);
        seen.add(key);
        const sharesOut = calcQTokensForSupply(q.assetsIn, marketState.rateNum, marketState.rateDen);
        if (!validUQty(sharesOut)) {
          throw new Error(
            `claims[${idx}].queries[${qi}]: sharesOut out of UQty bounds (${sharesOut})`,
          );
        }
        return {
          kind: "ConvertToShares",
          assetsIn: q.assetsIn,
          sharesOut,
        };
      }
      if (!validUQty(q.sharesIn)) throw new Error(`claims[${idx}].queries[${qi}] invalid sharesIn`);
      const tag = q.kind === "ConvertToAssets" ? 1 : 5;
      const key = `${tag}:${q.sharesIn}`;
      if (seen.has(key)) throw new Error(`claims[${idx}]: duplicate AssetPrice query ${key}`);
      seen.add(key);
      const out = calcUnderlyingForRedeem(q.sharesIn, marketState.rateNum, marketState.rateDen);
      if (!validUQty(out)) {
        throw new Error(`claims[${idx}].queries[${qi}]: computed output out of UQty bounds (${out})`);
      }
      return q.kind === "ConvertToAssets"
        ? { kind: "ConvertToAssets", sharesIn: q.sharesIn, assetsOut: out }
        : { kind: "PreviewRedeem", sharesIn: q.sharesIn, netOut: out };
    });

    return {
      kind: "AssetPrice",
      marketId: {
        kind: "NativeAsset",
        policy: normConfig.stateTokenPolicy,
        name: LIQWID_EMPTY_ASSET_NAME,
      },
      subjectAsset: {
        kind: "NativeAsset",
        policy: normConfig.qtokenPolicy,
        name: LIQWID_EMPTY_ASSET_NAME,
      },
      denomAsset: normConfig.underlying,
      validity: { validFrom, validTo },
      assertions,
    };
  });

  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    claims,
    evidence: pdList(claims.map(() => pdList([]))),
  };
}
