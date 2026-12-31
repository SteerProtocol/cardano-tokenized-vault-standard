// Mode 1 Deterministic Valuation Envelope Builder for `sundaeswap_v4_valuation.ak`.
// Mirrors every on-chain check: Pool NFT / action 100 / band & fee config hashes / canonical
// `(res0, res1, underlyingIsTok0)` orientation / effectiveMaxAge / Tier-1 exhaustiveness /
// duplicate slotId rejection / cumulative CLMM price impact across all 4 Tier-2 slot states.
// Browser/edge-compatible ESM (no Node built-ins).

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  TOKEN_STATE_HEX,
  encodePlutusDataHex,
  validPosixMs,
  validUQty,
  type Asset,
  type ConfigDatum,
  type Hash28,
  type Hash32,
  type OutputReference,
  type PriceAssertion,
  type StateDatum,
  type ValuationClaim,
  type ValuationEnvelope,
} from "@cvs/core";
import { encodeAddress } from "@cvs/schemas";
import {
  expectedStateAddress,
  type PortfolioNavClaim,
  type Utxo,
  type ValuationTxInput,
} from "@cvs/tx";
import {
  decodeSundaeV4BasicOrder,
  decodeSundaeV4PoolDatum,
  decodeSundaeV4PositionSlotDatum,
  encodeSundaeV4ValuationEvidence,
  normalizeSundaeV4PoolConfig,
  quoteClmmTargetToUnderlying,
  quoteClmmUnderlyingToTarget,
  solveClmmCounter,
} from "./datums.ts";
import { SUNDAE_V4_POOL_NFT_PREFIX, type SundaeV4PoolConfig } from "./types.ts";

export interface SundaeV4PriceQuery {
  readonly kind: "ConvertToShares" | "ConvertToAssets" | "PreviewRedeem";
  readonly inputQty: bigint;
}

export interface SundaeV4AssetPriceClaimInput {
  readonly kind: "AssetPrice";
  readonly queries: readonly SundaeV4PriceQuery[];
}

export interface SundaeV4PortfolioNavClaimInput {
  readonly kind: "PortfolioNAV";
  readonly config: ConfigDatum;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  /**
   * Reference UTxOs for every active `PositionSlot` in `state.managed.positionSlots`,
   * each carrying its unique `(poolConfig.adapterHash, slotId)` beacon NFT.
   */
  readonly slotBeaconRefs?: readonly Utxo[];
  readonly configRef?: OutputReference;
}

export type SundaeV4ValuationClaimSpec =
  | SundaeV4AssetPriceClaimInput
  | SundaeV4PortfolioNavClaimInput;

export interface BuildSundaeV4ValuationEnvelopeParams {
  readonly poolConfig: SundaeV4PoolConfig;
  readonly valuationRefScript?: OutputReference;
  readonly poolUtxo: Utxo;
  readonly validFrom: bigint;
  readonly validTo: bigint;
  readonly claims: readonly SundaeV4ValuationClaimSpec[];
}

function assetsEqual(a: Asset, b: Asset): boolean {
  if (a.kind === "Ada" && b.kind === "Ada") return true;
  if (a.kind === "NativeAsset" && b.kind === "NativeAsset") {
    return (
      a.policy.toLowerCase() === b.policy.toLowerCase() &&
      a.name.toLowerCase() === b.name.toLowerCase()
    );
  }
  return false;
}

/** Case-insensitive asset quantity lookup across `utxo.value.assets`. */
function tokenQtyOf(utxo: Utxo, policy: string, name: string): bigint {
  const targetKey = `${policy.toLowerCase()}.${name.toLowerCase()}`;
  let sum = 0n;
  for (const [k, v] of Object.entries(utxo.value.assets)) {
    if (k.toLowerCase() === targetKey) sum += v;
  }
  return sum;
}

function underlyingQtyOf(utxo: Utxo, underlying: Asset): bigint {
  return underlying.kind === "Ada"
    ? utxo.value.lovelace
    : tokenQtyOf(utxo, underlying.policy, underlying.name);
}

function addressesEqual(a: Utxo["address"], b: Utxo["address"]): boolean {
  return encodePlutusDataHex(encodeAddress(a)) === encodePlutusDataHex(encodeAddress(b));
}

function extractPoolReserves(
  poolUtxo: Utxo,
  config: SundaeV4PoolConfig,
): {
  readonly res0: bigint;
  readonly res1: bigint;
  readonly underlyingIsTok0: boolean;
  readonly counter: bigint;
} {
  const poolNftName = `${SUNDAE_V4_POOL_NFT_PREFIX}${config.poolId}`;
  if (tokenQtyOf(poolUtxo, config.poolPolicy, poolNftName) !== 1n) {
    throw new Error(
      `SundaeV4 valuation: poolUtxo missing exact 1 Pool NFT (${config.poolPolicy}.${poolNftName})`,
    );
  }
  if (
    poolUtxo.address.paymentCredential.type !== "Script" ||
    poolUtxo.address.paymentCredential.hash.toLowerCase() !== config.poolScript
  ) {
    throw new Error(
      `SundaeV4 valuation: poolUtxo payment credential does not match poolScript (${config.poolScript})`,
    );
  }
  if (poolUtxo.datum === null) {
    throw new Error("SundaeV4 valuation: poolUtxo must carry an inline Pool datum");
  }
  const pool = decodeSundaeV4PoolDatum(poolUtxo.datum);
  if (pool.id !== config.poolId) {
    throw new Error(`SundaeV4 valuation: pool id mismatch (${pool.id} !== ${config.poolId})`);
  }
  // Verify Action 100 enabled with exact module hashes
  const swapActions = pool.actions.filter((a) => a.actionTag === 100n);
  if (swapActions.length !== 1 || !swapActions[0]!.enabled) {
    throw new Error("SundaeV4 valuation: Pool action 100 must be uniquely present and enabled");
  }
  const expectedMods = [config.bandModule, config.feeModule, config.fairnessModule];
  const actualMods = swapActions[0]!.modules;
  if (
    actualMods.length !== expectedMods.length ||
    actualMods.some((m, i) => m.toLowerCase() !== expectedMods[i])
  ) {
    throw new Error("SundaeV4 valuation: Pool action 100 module list mismatch");
  }
  // Verify band_module & fee_module commitment hashes
  const bandMods = pool.modules.filter((m) => m.moduleHash.toLowerCase() === config.bandModule);
  if (bandMods.length !== 1 || bandMods[0]!.commitment.toLowerCase() !== config.bandConfigHash) {
    throw new Error("SundaeV4 valuation: Pool band_module commitment hash mismatch");
  }
  const feeMods = pool.modules.filter((m) => m.moduleHash.toLowerCase() === config.feeModule);
  if (feeMods.length !== 1 || feeMods[0]!.commitment.toLowerCase() !== config.feeConfigHash) {
    throw new Error("SundaeV4 valuation: Pool fee_module commitment hash mismatch");
  }

  const target: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };
  if (pool.balances.length !== 2) {
    throw new Error(`SundaeV4 valuation: expected 2 pool balances, got ${pool.balances.length}`);
  }
  const b0 = pool.balances[0]!;
  const b1 = pool.balances[1]!;
  let underlyingIsTok0: boolean;
  let resU: bigint;
  let resT: bigint;
  if (assetsEqual(b0.asset, config.underlying) && assetsEqual(b1.asset, target)) {
    underlyingIsTok0 = true;
    resU = b0.amount;
    resT = b1.amount;
  } else if (assetsEqual(b0.asset, target) && assetsEqual(b1.asset, config.underlying)) {
    underlyingIsTok0 = false;
    resU = b1.amount;
    resT = b0.amount;
  } else {
    throw new Error("SundaeV4 valuation: pool balances do not match (underlying, target_asset)");
  }
  if (pool.minimumAda < 0n || b0.amount <= 0n || b1.amount <= 0n) {
    throw new Error("SundaeV4 valuation: pool reserves must be positive and minimumAda >= 0");
  }
  const expectedUPhys = config.underlying.kind === "Ada" ? resU + pool.minimumAda : resU;
  if (underlyingQtyOf(poolUtxo, config.underlying) < expectedUPhys) {
    throw new Error("SundaeV4 valuation: pool physical underlying reserve < datum balance");
  }
  if (tokenQtyOf(poolUtxo, config.targetPolicy, config.targetName) < resT) {
    throw new Error("SundaeV4 valuation: pool physical target reserve < datum balance");
  }
  if (config.underlying.kind === "NativeAsset" && poolUtxo.value.lovelace < pool.minimumAda) {
    throw new Error("SundaeV4 valuation: pool physical lovelace < minimumAda");
  }
  const counter = solveClmmCounter(
    b0.amount,
    b1.amount,
    config.bandLo,
    config.bandHi,
    config.bandScale,
  );
  return { res0: b0.amount, res1: b1.amount, underlyingIsTok0, counter };
}

function marginalTargetQuote(params: {
  readonly res0: bigint;
  readonly res1: bigint;
  readonly underlyingIsTok0: boolean;
  readonly counter: bigint;
  readonly config: SundaeV4PoolConfig;
  readonly cumTarget: bigint;
  readonly cumQuote: bigint;
  readonly targetDelta: bigint;
}): { readonly nextCumTarget: bigint; readonly nextCumQuote: bigint; readonly marginal: bigint } {
  const nextCumTarget = params.cumTarget + params.targetDelta;
  const nextCumQuote = quoteClmmTargetToUnderlying({
    res0: params.res0,
    res1: params.res1,
    underlyingIsTok0: params.underlyingIsTok0,
    counter: params.counter,
    targetQty: nextCumTarget,
    bandLo: params.config.bandLo,
    bandHi: params.config.bandHi,
    bandScale: params.config.bandScale,
    feeBps: params.config.feeBps,
    capToReserve: true,
  });
  const marginal = nextCumQuote >= params.cumQuote ? nextCumQuote - params.cumQuote : 0n;
  return { nextCumTarget, nextCumQuote, marginal };
}

function valuePositionSlotFromBeacon(params: {
  readonly beaconUtxo: Utxo;
  readonly config: SundaeV4PoolConfig;
  readonly vaultId: Hash28;
  readonly slotId: Hash32;
  readonly expectedDeadline: bigint;
  readonly res0: bigint;
  readonly res1: bigint;
  readonly underlyingIsTok0: boolean;
  readonly counter: bigint;
  readonly cumTarget: bigint;
  readonly cumQuote: bigint;
}): { readonly slotValue: bigint; readonly nextCumTarget: bigint; readonly nextCumQuote: bigint } {
  const {
    beaconUtxo,
    config,
    vaultId,
    slotId,
    expectedDeadline,
    res0,
    res1,
    underlyingIsTok0,
    counter,
    cumTarget,
    cumQuote,
  } = params;
  if (tokenQtyOf(beaconUtxo, config.adapterHash, slotId) !== 1n) {
    throw new Error(`SundaeV4 valuation: beacon UTxO missing exact 1 (${config.adapterHash}.${slotId})`);
  }
  if (beaconUtxo.datum === null) {
    throw new Error(`SundaeV4 valuation: beacon UTxO for slot ${slotId} missing inline datum`);
  }
  if (
    beaconUtxo.address.paymentCredential.type !== "Script" ||
    beaconUtxo.address.stakeCredential !== null
  ) {
    throw new Error(
      `SundaeV4 valuation: beacon UTxO for slot ${slotId} must sit at enterprise script address`,
    );
  }
  const payHash = beaconUtxo.address.paymentCredential.hash.toLowerCase();
  const target: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };
  if (payHash === config.orderScript) {
    const order = decodeSundaeV4BasicOrder(beaconUtxo.datum);
    const st = order.slotState;
    if (
      order.ownerScript !== config.adapterHash ||
      order.destScript !== config.adapterHash ||
      order.vaultId !== vaultId ||
      order.slotId !== slotId ||
      order.adapterHash !== config.adapterHash ||
      st.deadlinePosixMs !== expectedDeadline
    ) {
      throw new Error(`SundaeV4 valuation: unscooped order metadata mismatch for slot ${slotId}`);
    }
    if (st.direction === "Buy") {
      if (!assetsEqual(order.offeredAsset, config.underlying) || !assetsEqual(order.minOutAsset, target)) {
        throw new Error(`SundaeV4 valuation: Buy order asset mismatch for slot ${slotId}`);
      }
      const minPhys =
        config.underlying.kind === "Ada"
          ? st.offeredQty + st.orderDeposit + st.scooperFee
          : st.offeredQty;
      if (underlyingQtyOf(beaconUtxo, config.underlying) < minPhys) {
        throw new Error(`SundaeV4 valuation: Buy order physical underlying < offered for slot ${slotId}`);
      }
      const m = marginalTargetQuote({
        res0,
        res1,
        underlyingIsTok0,
        counter,
        config,
        cumTarget,
        cumQuote,
        targetDelta: st.minOutQty,
      });
      return {
        slotValue: st.offeredQty <= m.marginal ? st.offeredQty : m.marginal,
        nextCumTarget: m.nextCumTarget,
        nextCumQuote: m.nextCumQuote,
      };
    }
    if (!assetsEqual(order.offeredAsset, target) || !assetsEqual(order.minOutAsset, config.underlying)) {
      throw new Error(`SundaeV4 valuation: Sell order asset mismatch for slot ${slotId}`);
    }
    if (tokenQtyOf(beaconUtxo, config.targetPolicy, config.targetName) < st.offeredQty) {
      throw new Error(`SundaeV4 valuation: Sell order physical target < offered for slot ${slotId}`);
    }
    const m = marginalTargetQuote({
      res0,
      res1,
      underlyingIsTok0,
      counter,
      config,
      cumTarget,
      cumQuote,
      targetDelta: st.offeredQty,
    });
    return {
      slotValue: st.minOutQty <= m.marginal ? st.minOutQty : m.marginal,
      nextCumTarget: m.nextCumTarget,
      nextCumQuote: m.nextCumQuote,
    };
  }
  if (payHash === config.adapterHash) {
    const rec = decodeSundaeV4PositionSlotDatum(beaconUtxo.datum);
    const st = rec.slotState;
    if (
      rec.vaultId !== vaultId ||
      rec.slotId !== slotId ||
      rec.adapterHash !== config.adapterHash ||
      st.deadlinePosixMs !== expectedDeadline
    ) {
      throw new Error(`SundaeV4 valuation: scooped receipt metadata mismatch for slot ${slotId}`);
    }
    if (st.direction === "Buy") {
      const filledTarget = tokenQtyOf(beaconUtxo, config.targetPolicy, config.targetName);
      if (filledTarget < st.minOutQty) {
        throw new Error(
          `SundaeV4 valuation: Buy receipt target qty (${filledTarget}) < minOut (${st.minOutQty})`,
        );
      }
      const m = marginalTargetQuote({
        res0,
        res1,
        underlyingIsTok0,
        counter,
        config,
        cumTarget,
        cumQuote,
        targetDelta: filledTarget,
      });
      return {
        slotValue: m.marginal,
        nextCumTarget: m.nextCumTarget,
        nextCumQuote: m.nextCumQuote,
      };
    }
    if (config.underlying.kind === "Ada") {
      if (beaconUtxo.value.lovelace < st.orderDeposit + st.minOutQty) {
        throw new Error("SundaeV4 valuation: Sell receipt lovelace < orderDeposit + minOut");
      }
      return {
        slotValue: beaconUtxo.value.lovelace - st.orderDeposit,
        nextCumTarget: cumTarget,
        nextCumQuote: cumQuote,
      };
    }
    const qtyU = tokenQtyOf(beaconUtxo, config.underlying.policy, config.underlying.name);
    if (qtyU < st.minOutQty) {
      throw new Error("SundaeV4 valuation: Sell receipt underlying qty < minOut");
    }
    return { slotValue: qtyU, nextCumTarget: cumTarget, nextCumQuote: cumQuote };
  }
  throw new Error(
    `SundaeV4 valuation: beacon UTxO for slot ${slotId} at unexpected script ${payHash}`,
  );
}

function assertStateTokensExhaustive(
  stateUtxo: Utxo,
  vaultId: Hash28,
  config: SundaeV4PoolConfig,
): bigint {
  const stateKey = `${vaultId.toLowerCase()}.${TOKEN_STATE_HEX}`;
  const targetKey = `${config.targetPolicy}.${config.targetName}`;
  const underlyingKey =
    config.underlying.kind === "NativeAsset"
      ? `${config.underlying.policy}.${config.underlying.name}`
      : null;
  let stateNftCount = 0n;
  let targetQty = 0n;
  for (const [k, qty] of Object.entries(stateUtxo.value.assets)) {
    if (qty === 0n) continue;
    const lk = k.toLowerCase();
    if (lk === stateKey) {
      stateNftCount += qty;
    } else if (lk === targetKey) {
      targetQty += qty;
    } else if (underlyingKey !== null && lk === underlyingKey) {
      // Underlying asset allowed on StateDatum
    } else {
      throw new Error(`SundaeV4 valuation: unpriced stray token on StateDatum (${k}: ${qty})`);
    }
  }
  if (stateNftCount !== 1n) {
    throw new Error(`SundaeV4 valuation: StateDatum missing exact 1 STATE NFT (${stateKey})`);
  }
  return targetQty;
}

/**
 * Build a Mode 1 `ValuationTxInput` for `sundaeswap_v4_valuation.ak` supporting both
 * `AssetPrice` and `PortfolioNAV` (idle + Tier-1 `target_asset` + all active Tier-2 slots
 * with cumulative CLMM price impact and full on-chain pre-flight parity).
 */
export function buildSundaeV4Mode1ValuationEnvelope(
  params: BuildSundaeV4ValuationEnvelopeParams,
): {
  readonly valuationInput: ValuationTxInput;
  readonly envelope: ValuationEnvelope;
  readonly clmmCounter: bigint;
  readonly grossAssetsByVault: Readonly<Record<string, bigint>>;
} {
  const config = normalizeSundaeV4PoolConfig(params.poolConfig);
  if (!validPosixMs(params.validFrom) || !validPosixMs(params.validTo)) {
    throw new Error("SundaeV4 valuation: validFrom/validTo out of posix_ms bounds");
  }
  if (params.validFrom >= params.validTo) {
    throw new Error("SundaeV4 valuation: validFrom must be < validTo");
  }
  if (params.validTo - params.validFrom > config.maxQuoteWindowMs) {
    throw new Error(
      `SundaeV4 valuation: validity window exceeds maxQuoteWindowMs (${config.maxQuoteWindowMs})`,
    );
  }
  if (params.claims.length < 1 || params.claims.length > 16) {
    throw new Error(`SundaeV4 valuation: claims length must be 1..16 (got ${params.claims.length})`);
  }

  const { res0, res1, underlyingIsTok0, counter } = extractPoolReserves(params.poolUtxo, config);
  const oracleRefs: OutputReference[] = [params.poolUtxo.ref];
  const seenRefs = new Set<string>([
    `${params.poolUtxo.ref.transactionId.toLowerCase()}#${params.poolUtxo.ref.outputIndex}`,
  ]);
  const addRef = (ref: OutputReference) => {
    const key = `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
    if (!seenRefs.has(key)) {
      seenRefs.add(key);
      oracleRefs.push(ref);
    }
  };

  const claims: ValuationClaim[] = [];
  const grossAssetsByVault: Record<string, bigint> = {};
  const poolNftName = `${SUNDAE_V4_POOL_NFT_PREFIX}${config.poolId}`;
  const marketId: Asset = { kind: "NativeAsset", policy: config.poolPolicy, name: poolNftName };
  const subjectAsset: Asset = {
    kind: "NativeAsset",
    policy: config.targetPolicy,
    name: config.targetName,
  };

  for (const spec of params.claims) {
    if (spec.kind === "AssetPrice") {
      if (spec.queries.length < 1 || spec.queries.length > 16) {
        throw new Error("SundaeV4 valuation: AssetPrice requires 1..16 queries");
      }
      const seen = new Set<string>();
      const assertions: PriceAssertion[] = spec.queries.map((q) => {
        if (!validUQty(q.inputQty)) {
          throw new Error(`SundaeV4 valuation: query inputQty out of UQty bounds (${q.inputQty})`);
        }
        const dedupKey = `${q.kind}:${q.inputQty}`;
        if (seen.has(dedupKey)) {
          throw new Error(`SundaeV4 valuation: duplicate AssetPrice query ${dedupKey}`);
        }
        seen.add(dedupKey);
        if (q.kind === "ConvertToShares") {
          const sharesOut = quoteClmmUnderlyingToTarget({
            res0,
            res1,
            underlyingIsTok0,
            counter,
            underlyingQty: q.inputQty,
            bandLo: config.bandLo,
            bandHi: config.bandHi,
            bandScale: config.bandScale,
            feeBps: config.feeBps,
            capToReserve: false,
          });
          return { kind: "ConvertToShares", assetsIn: q.inputQty, sharesOut };
        }
        const assetsOut = quoteClmmTargetToUnderlying({
          res0,
          res1,
          underlyingIsTok0,
          counter,
          targetQty: q.inputQty,
          bandLo: config.bandLo,
          bandHi: config.bandHi,
          bandScale: config.bandScale,
          feeBps: config.feeBps,
          capToReserve: false,
        });
        return q.kind === "ConvertToAssets"
          ? { kind: "ConvertToAssets", sharesIn: q.inputQty, assetsOut }
          : { kind: "PreviewRedeem", sharesIn: q.inputQty, netOut: assetsOut };
      });
      claims.push({
        kind: "AssetPrice",
        marketId,
        subjectAsset,
        denomAsset: config.underlying,
        validity: { validFrom: params.validFrom, validTo: params.validTo },
        assertions,
      });
    } else {
      const { state, stateUtxo, config: vaultConfig } = spec;
      const vaultId = vaultConfig.vaultId.toLowerCase();
      if (
        vaultId === config.targetPolicy ||
        vaultId === config.adapterHash ||
        vaultId === config.poolPolicy ||
        vaultId === config.orderScript
      ) {
        throw new Error(`SundaeV4 valuation: vaultId collides with SundaeSwap V4 config policy`);
      }
      if (vaultConfig.terms.underlyingCip113 !== null) {
        throw new Error("SundaeV4 valuation: CIP-113 underlying is not supported");
      }
      if (!assetsEqual(vaultConfig.terms.underlying, config.underlying)) {
        throw new Error("SundaeV4 valuation: vault underlying does not match poolConfig.underlying");
      }
      if (vaultConfig.terms.accountingProfile.kind !== "ManagedVault") {
        throw new Error("SundaeV4 valuation: vault accountingProfile must be ManagedVault");
      }
      const vaultMaxAge = vaultConfig.terms.accountingProfile.maxValuationAgeMs;
      const effectiveMaxAge =
        vaultMaxAge <= config.maxQuoteWindowMs ? vaultMaxAge : config.maxQuoteWindowMs;
      if (params.validTo - params.validFrom > effectiveMaxAge) {
        throw new Error(
          `SundaeV4 valuation: validity window (${params.validTo - params.validFrom}) exceeds effectiveMaxAge (${effectiveMaxAge})`,
        );
      }
      if (
        state.vaultId.toLowerCase() !== vaultId ||
        state.configVersion !== vaultConfig.configVersion
      ) {
        throw new Error("SundaeV4 valuation: StateDatum vaultId/configVersion mismatch");
      }
      if (!addressesEqual(stateUtxo.address, expectedStateAddress(vaultConfig))) {
        throw new Error("SundaeV4 valuation: stateUtxo address mismatch");
      }
      if (state.managed === null) {
        throw new Error("SundaeV4 valuation: PortfolioNAV requires ManagedVault state");
      }
      if (state.managed.liabilities !== 0n) {
        throw new Error("SundaeV4 valuation: Mode 1 requires liabilities === 0");
      }
      if (state.managed.positionSlots.length > 16) {
        throw new Error("SundaeV4 valuation: positionSlots exceeds max 16");
      }
      if (spec.configRef !== undefined) addRef(spec.configRef);
      const targetQty = assertStateTokensExhaustive(stateUtxo, vaultId, config);
      const tier1Value = quoteClmmTargetToUnderlying({
        res0,
        res1,
        underlyingIsTok0,
        counter,
        targetQty,
        bandLo: config.bandLo,
        bandHi: config.bandHi,
        bandScale: config.bandScale,
        feeBps: config.feeBps,
        capToReserve: true,
      });
      const beacons = spec.slotBeaconRefs ?? [];
      const seenSlots = new Set<string>();
      let cumTarget = targetQty;
      let cumQuote = tier1Value;
      let tier2Value = 0n;
      for (const slot of state.managed.positionSlots) {
        const sid = slot.slotId.toLowerCase();
        if (seenSlots.has(sid)) {
          throw new Error(`SundaeV4 valuation: duplicate positionSlot ${sid}`);
        }
        seenSlots.add(sid);
        if (slot.adapterHash.toLowerCase() !== config.adapterHash) {
          throw new Error(`SundaeV4 valuation: foreign adapter slot ${sid} (${slot.adapterHash})`);
        }
        if (slot.deadlinePosixMs === null) {
          throw new Error(`SundaeV4 valuation: slot ${sid} missing deadlinePosixMs`);
        }
        // Check across poolUtxo + beacons with `!== 0n` to mirror on-chain uniqueness check
        const candidatePool = [params.poolUtxo, ...beacons];
        const matches = candidatePool.filter(
          (u) => tokenQtyOf(u, config.adapterHash, sid) !== 0n,
        );
        if (matches.length !== 1) {
          throw new Error(
            `SundaeV4 valuation: expected 1 unique beacon ref UTxO for slot ${sid}, found ${matches.length}`,
          );
        }
        const beaconUtxo = matches[0]!;
        addRef(beaconUtxo.ref);
        const res = valuePositionSlotFromBeacon({
          beaconUtxo,
          config,
          vaultId,
          slotId: sid,
          expectedDeadline: slot.deadlinePosixMs,
          res0,
          res1,
          underlyingIsTok0,
          counter,
          cumTarget,
          cumQuote,
        });
        tier2Value += res.slotValue;
        cumTarget = res.nextCumTarget;
        cumQuote = res.nextCumQuote;
      }
      const grossAssets = state.idleAssets + tier1Value + tier2Value;
      if (!validUQty(grossAssets)) {
        throw new Error(`SundaeV4 valuation: grossAssets out of UQty bounds (${grossAssets})`);
      }
      grossAssetsByVault[vaultId] = grossAssets;
      const claim: PortfolioNavClaim = {
        kind: "PortfolioNAV",
        vaultId,
        denomAsset: config.underlying,
        basis: { kind: "OnChainSnapshot", stateRef: stateUtxo.ref },
        validity: { validFrom: params.validFrom, validTo: params.validTo },
        grossAssets,
        totalLiabilities: 0n,
        netEquity: grossAssets,
      };
      claims.push(claim);
    }
  }

  const envelope: ValuationEnvelope = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    claims,
    evidence: encodeSundaeV4ValuationEvidence({
      poolRef: params.poolUtxo.ref,
      clmmCounter: counter,
    }),
  };

  const valuationInput: ValuationTxInput = {
    envelope,
    ...(params.valuationRefScript !== undefined ? { refScript: params.valuationRefScript } : {}),
    oracleRefs,
  };

  return { valuationInput, envelope, clmmCounter: counter, grossAssetsByVault };
}
