// Advisory Liqwid V2 GraphQL Reader (Strictly Off-Chain Discovery / UX Metadata).
// SECURITY INVARIANT: GraphQL output is NEVER trusted for transaction pricing, exchange rates,
// or script hashes — callers MUST authenticate on-chain `MarketState` and `MarketParams` datums!
// Browser/edge-compatible ESM (no Node built-ins).

import type { Hash28, HexString } from "@cvs/core";

export const LIQWID_MAINNET_GRAPHQL_URL = "https://v2.api.liqwid.finance/graphql";
export const LIQWID_PREVIEW_GRAPHQL_URL = "https://v2.preview.api.liqwid.finance/graphql";

/** Advisory-only market metadata returned by Liqwid's GraphQL API. */
export interface LiqwidAdvisoryMarketMetadata {
  /** Explicit tag reminding callers that this object is advisory and never bypasses on-chain datums. */
  readonly advisoryOnly: true;
  readonly marketId: string;
  readonly symbol: string;
  readonly displayName: string;
  readonly assetPolicy: Hash28 | null;
  readonly assetName: HexString | null;
  readonly qTokenPolicy: Hash28 | null;
  readonly supplyApy: number | null;
  readonly utilization: number | null;
  readonly availableLiquidity: string | null;
  readonly exchangeRate: string | null;
  readonly minValue: string | null;
  readonly fetchedAtMs: number;
}

export interface FetchLiqwidMarketMetadataOptions {
  readonly marketId: string;
  readonly url?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
}

const MARKET_METADATA_QUERY = `
query CvsLiqwidMarketMetadata($ids: [String!]) {
  liqwid {
    data {
      markets(input: { ids: $ids }) {
        results {
          id
          symbol
          displayName
          supplyAPY
          utilization
          liquidity
          exchangeRate
          minValue
          asset {
            policyId
            assetName
          }
          qTokenPolicyId
        }
      }
    }
  }
}
`;

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStringOrNull(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function asNumberOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.length > 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Fetch advisory market metadata from Liqwid's GraphQL API.
 * Strictly advisory: never use returned rates or parameters to bypass on-chain `MarketState` / `MarketParams` datums.
 */
export async function fetchLiqwidMarketMetadata(
  opts: FetchLiqwidMarketMetadataOptions,
): Promise<LiqwidAdvisoryMarketMetadata> {
  const marketId = opts.marketId.trim();
  if (marketId.length === 0) {
    throw new Error("fetchLiqwidMarketMetadata: marketId must be non-empty");
  }
  const url = opts.url ?? LIQWID_MAINNET_GRAPHQL_URL;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("fetchLiqwidMarketMetadata: no fetch implementation available");
  }

  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      query: MARKET_METADATA_QUERY,
      variables: { ids: [marketId] },
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Liqwid GraphQL request failed (${url}): HTTP ${response.status} ${response.statusText}`,
    );
  }

  const body = asRecord(await response.json());
  if (!body) {
    throw new Error("Liqwid GraphQL response was not a JSON object");
  }
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const firstErr = asRecord(body.errors[0]);
    const msg = typeof firstErr?.message === "string" ? firstErr.message : JSON.stringify(body.errors[0]);
    throw new Error(`Liqwid GraphQL returned error: ${msg}`);
  }

  const data = asRecord(body.data);
  const liqwid = asRecord(data?.liqwid);
  const innerData = asRecord(liqwid?.data);
  const markets = asRecord(innerData?.markets);
  const results = Array.isArray(markets?.results) ? markets.results : [];
  const rawMarket = results
    .map(asRecord)
    .find(
      (m) =>
        m !== null &&
        (String(m.id ?? "").toLowerCase() === marketId.toLowerCase() ||
          String(m.symbol ?? "").toLowerCase() === marketId.toLowerCase()),
    );

  if (!rawMarket) {
    throw new Error(`Liqwid GraphQL returned no market matching "${marketId}"`);
  }

  const assetObj = asRecord(rawMarket.asset);
  return {
    advisoryOnly: true,
    marketId: asStringOrNull(rawMarket.id) ?? marketId,
    symbol: asStringOrNull(rawMarket.symbol) ?? marketId,
    displayName: asStringOrNull(rawMarket.displayName) ?? asStringOrNull(rawMarket.symbol) ?? marketId,
    assetPolicy: asStringOrNull(assetObj?.policyId)?.toLowerCase() ?? null,
    assetName: asStringOrNull(assetObj?.assetName)?.toLowerCase() ?? null,
    qTokenPolicy: asStringOrNull(rawMarket.qTokenPolicyId)?.toLowerCase() ?? null,
    supplyApy: asNumberOrNull(rawMarket.supplyAPY),
    utilization: asNumberOrNull(rawMarket.utilization),
    availableLiquidity: asStringOrNull(rawMarket.liquidity),
    exchangeRate: asStringOrNull(rawMarket.exchangeRate),
    minValue: asStringOrNull(rawMarket.minValue),
    fetchedAtMs: Date.now(),
  };
}
