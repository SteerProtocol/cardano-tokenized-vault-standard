// CBOR / PlutusData Codecs & Exact Integer Math for Liqwid V2 Markets.
// Verified 1-to-1 against Mainnet Liqwid V2 captures & `contracts/lib/liqwid/{types,market}.ak`.
// Browser/edge-compatible ESM (no Node built-ins).

import {
  decodePlutusData,
  decodePlutusDataHex,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  validPosixMs,
  type HexString,
  type PlutusData,
} from "@cvs/core";
import {
  assertHex28,
  assertUInt,
  decodeAsset,
  decodeOutputReference,
  encodeAsset,
  encodeOutputReference,
  expectBytesHex,
  expectConstr,
  expectInt,
  expectList,
  expectUInt,
} from "@cvs/schemas";
import {
  LIQWID_EMPTY_ASSET_NAME,
  LiqwidDatumError,
  type LiqwidActionDatum,
  type LiqwidAdapterRedeemer,
  type LiqwidMarketConfig,
  type LiqwidMarketParams,
  type LiqwidMarketState,
} from "./types.ts";

const MARKET_STATE_FIELD_COUNT = 11;
const MARKET_PARAMS_FIELD_COUNT = 36;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-f]{2}){0,32}$/;

function toPlutusData(
  input: PlutusData | HexString | Uint8Array,
  kind: "MarketState" | "MarketParams" | "Action" | "MarketConfig" | "AdapterRedeemer",
): PlutusData {
  if (typeof input === "string") {
    try {
      return decodePlutusDataHex(input);
    } catch (err) {
      throw new LiqwidDatumError(kind, `failed to decode CBOR hex: ${String(err)}`);
    }
  }
  if (input instanceof Uint8Array) {
    try {
      return decodePlutusData(input);
    } catch (err) {
      throw new LiqwidDatumError(kind, `failed to decode CBOR bytes: ${String(err)}`);
    }
  }
  return input;
}

/** Validate and normalize a `LiqwidMarketConfig` against on-chain `load_liqwid_market` invariants. */
export function normalizeLiqwidMarketConfig(config: LiqwidMarketConfig): LiqwidMarketConfig {
  const qtokenPolicy = assertHex28(config.qtokenPolicy, "LiqwidMarketConfig.qtokenPolicy");
  const actionTokenPolicy = assertHex28(
    config.actionTokenPolicy,
    "LiqwidMarketConfig.actionTokenPolicy",
  );
  const stateScript = assertHex28(config.stateScript, "LiqwidMarketConfig.stateScript");
  const stateTokenPolicy = assertHex28(
    config.stateTokenPolicy,
    "LiqwidMarketConfig.stateTokenPolicy",
  );
  const paramsScript = assertHex28(config.paramsScript, "LiqwidMarketConfig.paramsScript");
  const paramsTokenPolicy = assertHex28(
    config.paramsTokenPolicy,
    "LiqwidMarketConfig.paramsTokenPolicy",
  );
  if (
    stateTokenPolicy === paramsTokenPolicy ||
    qtokenPolicy === stateTokenPolicy ||
    qtokenPolicy === paramsTokenPolicy
  ) {
    throw new LiqwidDatumError(
      "MarketConfig",
      "qtokenPolicy, stateTokenPolicy, and paramsTokenPolicy must be pairwise distinct",
    );
  }
  let underlying: LiqwidMarketConfig["underlying"];
  if (config.underlying.kind === "Ada") {
    underlying = config.underlying;
  } else {
    const policy = assertHex28(config.underlying.policy, "LiqwidMarketConfig.underlying.policy");
    const name = config.underlying.name.toLowerCase();
    if (!ASSET_NAME_HEX_RE.test(name)) {
      throw new LiqwidDatumError(
        "MarketConfig",
        `underlying.name must be 0..32 bytes of valid hex (got "${config.underlying.name}")`,
      );
    }
    underlying = { kind: "NativeAsset" as const, policy, name };
  }
  if (
    underlying.kind === "NativeAsset" &&
    underlying.policy === qtokenPolicy &&
    underlying.name === LIQWID_EMPTY_ASSET_NAME
  ) {
    throw new LiqwidDatumError("MarketConfig", "underlying must not equal qToken");
  }
  return {
    underlying,
    qtokenPolicy,
    actionTokenPolicy,
    stateScript,
    stateTokenPolicy,
    paramsScript,
    paramsTokenPolicy,
  };
}

/** Encode `LiqwidMarketConfig` as Plutus `Constr 0 [underlying, qtoken_policy, ...]`. */
export function encodeLiqwidMarketConfig(config: LiqwidMarketConfig): PlutusData {
  const c = normalizeLiqwidMarketConfig(config);
  return pdConstr(0, [
    encodeAsset(c.underlying),
    pdBytes(c.qtokenPolicy),
    pdBytes(c.actionTokenPolicy),
    pdBytes(c.stateScript),
    pdBytes(c.stateTokenPolicy),
    pdBytes(c.paramsScript),
    pdBytes(c.paramsTokenPolicy),
  ]);
}

/** Decode `LiqwidMarketConfig` from PlutusData / CBOR. */
export function decodeLiqwidMarketConfig(
  input: PlutusData | HexString | Uint8Array,
): LiqwidMarketConfig {
  const pd = toPlutusData(input, "MarketConfig");
  try {
    const { fields } = expectConstr(pd, 0, 7);
    return normalizeLiqwidMarketConfig({
      underlying: decodeAsset(fields[0]!),
      qtokenPolicy: expectBytesHex(fields[1]!, 28),
      actionTokenPolicy: expectBytesHex(fields[2]!, 28),
      stateScript: expectBytesHex(fields[3]!, 28),
      stateTokenPolicy: expectBytesHex(fields[4]!, 28),
      paramsScript: expectBytesHex(fields[5]!, 28),
      paramsTokenPolicy: expectBytesHex(fields[6]!, 28),
    });
  } catch (err) {
    if (err instanceof LiqwidDatumError) throw err;
    throw new LiqwidDatumError("MarketConfig", String(err));
  }
}

/** Encode `LiqwidAdapterRedeemer` as Plutus `Constr 0 [vault_id, action_input_ref, action_output]`. */
export function encodeLiqwidAdapterRedeemer(redeemer: LiqwidAdapterRedeemer): PlutusData {
  return pdConstr(0, [
    pdBytes(assertHex28(redeemer.vaultId, "LiqwidAdapterRedeemer.vaultId")),
    encodeOutputReference(redeemer.actionInputRef),
    pdInt(assertUInt(redeemer.actionOutput, "LiqwidAdapterRedeemer.actionOutput")),
  ]);
}

/** Decode `LiqwidAdapterRedeemer` from PlutusData / CBOR. */
export function decodeLiqwidAdapterRedeemer(
  input: PlutusData | HexString | Uint8Array,
): LiqwidAdapterRedeemer {
  const pd = toPlutusData(input, "AdapterRedeemer");
  try {
    const { fields } = expectConstr(pd, 0, 3);
    return {
      vaultId: expectBytesHex(fields[0]!, 28),
      actionInputRef: decodeOutputReference(fields[1]!),
      actionOutput: expectUInt(fields[2]!),
    };
  } catch (err) {
    throw new LiqwidDatumError("AdapterRedeemer", String(err));
  }
}

/**
 * Decode a Mainnet Liqwid V2 `MarketState` datum (`ListData` len 11):
 * `[8] = last_batch_ms`, `[9] = ListData [rate_num, rate_den]`, `[10] = min_ada`.
 */
export function decodeLiqwidMarketState(
  input: PlutusData | HexString | Uint8Array,
): LiqwidMarketState {
  const pd = toPlutusData(input, "MarketState");
  let fields: readonly PlutusData[];
  try {
    fields = expectList(pd);
  } catch (err) {
    throw new LiqwidDatumError("MarketState", String(err));
  }
  if (fields.length !== MARKET_STATE_FIELD_COUNT) {
    throw new LiqwidDatumError(
      "MarketState",
      `expected ListData of length ${MARKET_STATE_FIELD_COUNT}, got ${fields.length}`,
    );
  }
  let lastBatchMs: bigint;
  let rateNum: bigint;
  let rateDen: bigint;
  let minAda: bigint;
  try {
    lastBatchMs = expectInt(fields[8]!);
    const ratePair = expectList(fields[9]!);
    if (ratePair.length !== 2) {
      throw new Error(`expected [rate_num, rate_den] of length 2, got ${ratePair.length}`);
    }
    rateNum = expectInt(ratePair[0]!);
    rateDen = expectInt(ratePair[1]!);
    minAda = expectInt(fields[10]!);
  } catch (err) {
    throw new LiqwidDatumError("MarketState", String(err));
  }
  if (!validPosixMs(lastBatchMs)) {
    throw new LiqwidDatumError("MarketState", `lastBatchMs out of posix_ms range: ${lastBatchMs}`);
  }
  if (rateNum <= 0n || rateDen <= 0n) {
    throw new LiqwidDatumError(
      "MarketState",
      `exchange rate must be strictly positive (got ${rateNum}/${rateDen})`,
    );
  }
  if (minAda < 0n) {
    throw new LiqwidDatumError("MarketState", `minAda must be >= 0 (got ${minAda})`);
  }
  return { lastBatchMs, rateNum, rateDen, minAda };
}

/**
 * Decode a Mainnet Liqwid V2 `MarketParams` datum (`ListData` len 36):
 * `[1] = minValue`, `[3] = maxBatchTime` (ms), `[20] = action_script` (28-byte ByteArray).
 */
export function decodeLiqwidMarketParams(
  input: PlutusData | HexString | Uint8Array,
): LiqwidMarketParams {
  const pd = toPlutusData(input, "MarketParams");
  let fields: readonly PlutusData[];
  try {
    fields = expectList(pd);
  } catch (err) {
    throw new LiqwidDatumError("MarketParams", String(err));
  }
  if (fields.length !== MARKET_PARAMS_FIELD_COUNT) {
    throw new LiqwidDatumError(
      "MarketParams",
      `expected ListData of length ${MARKET_PARAMS_FIELD_COUNT}, got ${fields.length}`,
    );
  }
  let minValue: bigint;
  let maxBatchMs: bigint;
  let actionScript: string;
  try {
    minValue = expectInt(fields[1]!);
    maxBatchMs = expectInt(fields[3]!);
    actionScript = expectBytesHex(fields[20]!, 28);
  } catch (err) {
    throw new LiqwidDatumError("MarketParams", String(err));
  }
  if (minValue < 0n) {
    throw new LiqwidDatumError("MarketParams", `minValue must be >= 0 (got ${minValue})`);
  }
  if (maxBatchMs <= 0n) {
    throw new LiqwidDatumError("MarketParams", `maxBatchMs must be > 0 (got ${maxBatchMs})`);
  }
  return { minValue, maxBatchMs, actionScript };
}

/**
 * Decode a Mainnet Liqwid V2 `Action` datum (`ListData` len 2: `[[cash_delta, q_delta, a, b, c], marker]`).
 */
export function decodeLiqwidActionDatum(
  input: PlutusData | HexString | Uint8Array,
): LiqwidActionDatum {
  const pd = toPlutusData(input, "Action");
  try {
    const top = expectList(pd);
    if (top.length !== 2) {
      throw new Error(`expected top-level ListData of length 2, got ${top.length}`);
    }
    const deltas = expectList(top[0]!);
    if (deltas.length !== 5) {
      throw new Error(`expected deltas ListData of length 5, got ${deltas.length}`);
    }
    return {
      cashDelta: expectInt(deltas[0]!),
      qDelta: expectInt(deltas[1]!),
      a: expectInt(deltas[2]!),
      b: expectInt(deltas[3]!),
      c: expectInt(deltas[4]!),
      marker: expectInt(top[1]!),
    };
  } catch (err) {
    throw new LiqwidDatumError("Action", String(err));
  }
}

/**
 * Encode a Mainnet Liqwid V2 `Action` datum preserving exact `ListData` structure:
 * `[[cash_delta, q_delta, a, b, c], marker]`.
 */
export function encodeLiqwidActionDatum(datum: LiqwidActionDatum): PlutusData {
  return pdList([
    pdList([
      pdInt(datum.cashDelta),
      pdInt(datum.qDelta),
      pdInt(datum.a),
      pdInt(datum.b),
      pdInt(datum.c),
    ]),
    pdInt(datum.marker),
  ]);
}

/** Apply signed `(cashDelta, qDelta)` to a Liqwid `Action` datum while preserving `[a, b, c]` and `marker`. */
export function applyActionDelta(
  datum: LiqwidActionDatum,
  cashDelta: bigint,
  qDelta: bigint,
): LiqwidActionDatum {
  return {
    ...datum,
    cashDelta: datum.cashDelta + cashDelta,
    qDelta: datum.qDelta + qDelta,
  };
}

/** Exact integer floor division `floor(amount * rateDen / rateNum)` for supplying underlying -> qTokens. */
export function calcQTokensForSupply(amount: bigint, rateNum: bigint, rateDen: bigint): bigint {
  if (amount < 0n) throw new Error(`calcQTokensForSupply: amount must be >= 0 (got ${amount})`);
  if (rateNum <= 0n || rateDen <= 0n) {
    throw new Error(`calcQTokensForSupply: invalid rate ${rateNum}/${rateDen}`);
  }
  return (amount * rateDen) / rateNum;
}

/** Exact integer floor division `floor(qAmount * rateNum / rateDen)` for redeeming qTokens -> underlying. */
export function calcUnderlyingForRedeem(
  qAmount: bigint,
  rateNum: bigint,
  rateDen: bigint,
): bigint {
  if (qAmount < 0n) {
    throw new Error(`calcUnderlyingForRedeem: qAmount must be >= 0 (got ${qAmount})`);
  }
  if (rateNum <= 0n || rateDen <= 0n) {
    throw new Error(`calcUnderlyingForRedeem: invalid rate ${rateNum}/${rateDen}`);
  }
  return (qAmount * rateNum) / rateDen;
}
