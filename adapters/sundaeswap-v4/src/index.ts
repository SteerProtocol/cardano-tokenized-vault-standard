// @cvs/adapter-sundaeswap-v4 — Isolated CVS-3 SundaeSwap V4 Tier-2 PositionSlot Reference Adapter
// Browser/edge-compatible ESM using `@cvs/schemas` UPLC parameterization (`applyUplcParams`) and optional Node `fs` blueprint loading.

export {
  SUNDAE_V4_ADAPTER_VALIDATOR_ID,
  SUNDAE_V4_BLUEPRINT_URL,
  SUNDAE_V4_VALUATION_VALIDATOR_ID,
  applySundaeV4Adapter,
  applySundaeV4Scripts,
  applySundaeV4Valuation,
  loadDefaultSundaeV4Blueprint,
  loadSundaeV4Blueprint,
  normalizeSundaeV4PlutusV3Script,
  type SundaeV4BlueprintInput,
} from "./blueprint.ts";

export {
  buildSundaeV4BuyOrderTx,
  buildSundaeV4CancelBuyTx,
  buildSundaeV4CancelSellTx,
  buildSundaeV4LiquidateBuyReceiptTx,
  buildSundaeV4Mode1ValuationEnvelope,
  buildSundaeV4ReconcileBuyTx,
  buildSundaeV4ReconcileSellTx,
  buildSundaeV4RepostSellTx,
  buildSundaeV4SellOrderTx,
  type BuildSundaeV4BuyOrderTxParams,
  type BuildSundaeV4CancelBuyTxParams,
  type BuildSundaeV4CancelSellTxParams,
  type BuildSundaeV4LiquidateBuyReceiptTxParams,
  type BuildSundaeV4ReconcileBuyTxParams,
  type BuildSundaeV4ReconcileSellTxParams,
  type BuildSundaeV4RepostSellTxParams,
  type BuildSundaeV4SellOrderTxParams,
  type BuildSundaeV4ValuationEnvelopeParams,
  type SundaeV4AssetPriceClaimInput,
  type SundaeV4PortfolioNavClaimInput,
  type SundaeV4PriceQuery,
  type SundaeV4StrategyBaseParams,
  type SundaeV4ValuationClaimSpec,
} from "./builders.ts";

export {
  applyClmmFeeCeil,
  clmmInvariant,
  decodeSundaeToken,
  decodeSundaeV4BasicOrder,
  decodeSundaeV4PoolDatum,
  decodeSundaeV4PositionSlotDatum,
  decodeSundaeV4SlotState,
  deriveSundaeV4SlotId,
  encodeSundaeToken,
  encodeSundaeV4AdapterRedeemer,
  encodeSundaeV4BasicOrder,
  encodeSundaeV4Config,
  encodeSundaeV4PoolConfig,
  encodeSundaeV4PositionSlotDatum,
  encodeSundaeV4SlotState,
  encodeSundaeV4ValuationEvidence,
  normalizeSundaeV4Config,
  normalizeSundaeV4PoolConfig,
  quoteClmmAToB,
  quoteClmmBToA,
  quoteClmmTargetToUnderlying,
  quoteClmmUnderlyingToTarget,
  solveClmmCounter,
  verifyClmmCounter,
} from "./datums.ts";

export {
  SUNDAESWAP_V4_PREVIEW_PRESETS,
  type SundaeV4PreviewMarketPreset,
} from "./preview-presets.ts";

export {
  SUNDAE_V4_CANCEL_REDEEMER,
  SUNDAE_V4_POOL_NFT_PREFIX,
  SUNDAE_V4_UNIT_REDEEMER,
  type DecodedSundaeV4BasicOrder,
  type SundaeV4AdapterRedeemer,
  type SundaeV4Config,
  type SundaeV4OrderDirection,
  type SundaeV4PoolConfig,
  type SundaeV4PoolDatum,
  type SundaeV4SlotState,
  type SundaeV4ValuationEvidence,
} from "./types.ts";
