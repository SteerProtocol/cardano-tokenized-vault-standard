// Pure-TS SundaeSwap V4 PlutusData codecs (`BasicOrder`, `Pool`, `PositionSlotDatum`),
// deterministic `slot_id` derivation, and orientation-safe single-band CLMM math + solver.
// STRICT: Zero Node globals, zero WASM.

import {
  blake2b256,
  bytesToHex,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  encodePlutusData,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  validPosixMs,
  validUQty,
  type Asset,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import {
  assertAssetNameHex,
  assertHex28,
  assertHex32,
  decodePositionSlotDatum,
  encodeAddress,
  encodeAsset,
  encodeOption,
  encodeOutputReference,
  encodePositionSlotDatum,
} from "@cvs/schemas";
import type {
  DecodedSundaeV4BasicOrder,
  SundaeV4AdapterRedeemer,
  SundaeV4Config,
  SundaeV4OrderDirection,
  SundaeV4PoolConfig,
  SundaeV4PoolDatum,
  SundaeV4SlotState,
  SundaeV4ValuationEvidence,
} from "./types.ts";

function expectConstr(
  pd: PlutusData,
  expectedTag?: number,
  expectedLen?: number,
): {
  readonly tag: number;
  readonly fields: readonly PlutusData[];
} {
  if (pd.kind !== "constr") {
    throw new Error(`Expected PlutusData Constr, got ${pd.kind}`);
  }
  if (expectedTag !== undefined && pd.tag !== expectedTag) {
    throw new Error(`Expected Constr tag ${expectedTag}, got ${pd.tag}`);
  }
  if (expectedLen !== undefined && pd.fields.length !== expectedLen) {
    throw new Error(
      `Expected Constr(${pd.tag}) with ${expectedLen} fields, got ${pd.fields.length}`,
    );
  }
  return { tag: pd.tag, fields: pd.fields };
}

function expectList(pd: PlutusData, label: string): readonly PlutusData[] {
  if (pd.kind !== "list") {
    throw new Error(`Expected PlutusData List for ${label}, got ${pd.kind}`);
  }
  return pd.items;
}

function expectInt(pd: PlutusData, label: string): bigint {
  if (pd.kind !== "int") {
    throw new Error(`Expected PlutusData Int for ${label}, got ${pd.kind}`);
  }
  return pd.value;
}

function expectBytesHex(pd: PlutusData, label: string, exactLen?: number): HexString {
  if (pd.kind !== "bytes") {
    throw new Error(`Expected PlutusData Bytes for ${label}, got ${pd.kind}`);
  }
  if (exactLen !== undefined && pd.value.length !== exactLen) {
    throw new Error(`Expected ${exactLen} bytes for ${label}, got ${pd.value.length}`);
  }
  return bytesToHex(pd.value);
}

/** Normalize and validate `SundaeV4Config` invariants before UPLC application or tx construction. */
export function normalizeSundaeV4Config(config: SundaeV4Config): SundaeV4Config {
  const underlying: Asset =
    config.underlying.kind === "Ada"
      ? { kind: "Ada" }
      : {
          kind: "NativeAsset",
          policy: assertHex28(config.underlying.policy, "SundaeV4Config.underlying.policy"),
          name: assertAssetNameHex(config.underlying.name, "SundaeV4Config.underlying.name"),
        };
  const targetPolicy = assertHex28(config.targetPolicy, "SundaeV4Config.targetPolicy");
  const targetName = assertAssetNameHex(config.targetName, "SundaeV4Config.targetName");
  if (
    underlying.kind === "NativeAsset" &&
    underlying.policy === targetPolicy &&
    underlying.name === targetName
  ) {
    throw new Error("SundaeV4Config: underlying and target asset must be distinct");
  }
  const orderScript = assertHex28(config.orderScript, "SundaeV4Config.orderScript");
  const basicOrderScript = assertHex28(config.basicOrderScript, "SundaeV4Config.basicOrderScript");
  const feeConstraintScript = assertHex28(
    config.feeConstraintScript,
    "SundaeV4Config.feeConstraintScript",
  );
  if (basicOrderScript === feeConstraintScript) {
    throw new Error("SundaeV4Config: basicOrderScript and feeConstraintScript must be distinct");
  }
  const basicOrderConfigName = assertHex32(
    config.basicOrderConfigName,
    "SundaeV4Config.basicOrderConfigName",
  );
  if (config.maxScooperFee < 0n || !validUQty(config.maxScooperFee)) {
    throw new Error(`SundaeV4Config.maxScooperFee out of bounds (${config.maxScooperFee})`);
  }
  if (config.minOrderDeposit <= 0n || !validUQty(config.minOrderDeposit)) {
    throw new Error(`SundaeV4Config.minOrderDeposit must be > 0 (${config.minOrderDeposit})`);
  }
  if (config.maxOrderLifetimeMs <= 0n || !validPosixMs(config.maxOrderLifetimeMs)) {
    throw new Error(
      `SundaeV4Config.maxOrderLifetimeMs must be > 0 (${config.maxOrderLifetimeMs})`,
    );
  }
  return {
    underlying,
    targetPolicy,
    targetName,
    orderScript,
    basicOrderScript,
    feeConstraintScript,
    basicOrderConfigName,
    maxScooperFee: config.maxScooperFee,
    minOrderDeposit: config.minOrderDeposit,
    maxOrderLifetimeMs: config.maxOrderLifetimeMs,
  };
}

/** Normalize and validate `SundaeV4PoolConfig` invariants. */
export function normalizeSundaeV4PoolConfig(config: SundaeV4PoolConfig): SundaeV4PoolConfig {
  const underlying: Asset =
    config.underlying.kind === "Ada"
      ? { kind: "Ada" }
      : {
          kind: "NativeAsset",
          policy: assertHex28(config.underlying.policy, "SundaeV4PoolConfig.underlying.policy"),
          name: assertAssetNameHex(config.underlying.name, "SundaeV4PoolConfig.underlying.name"),
        };
  const targetPolicy = assertHex28(config.targetPolicy, "SundaeV4PoolConfig.targetPolicy");
  const targetName = assertAssetNameHex(config.targetName, "SundaeV4PoolConfig.targetName");
  if (
    underlying.kind === "NativeAsset" &&
    underlying.policy === targetPolicy &&
    underlying.name === targetName
  ) {
    throw new Error("SundaeV4PoolConfig: underlying and target asset must be distinct");
  }
  const poolScript = assertHex28(config.poolScript, "SundaeV4PoolConfig.poolScript");
  const poolPolicy = assertHex28(config.poolPolicy, "SundaeV4PoolConfig.poolPolicy");
  const poolId = assertHex28(config.poolId, "SundaeV4PoolConfig.poolId");
  const bandModule = assertHex28(config.bandModule, "SundaeV4PoolConfig.bandModule");
  const feeModule = assertHex28(config.feeModule, "SundaeV4PoolConfig.feeModule");
  const fairnessModule = assertHex28(config.fairnessModule, "SundaeV4PoolConfig.fairnessModule");
  const bandConfigHash = assertHex32(config.bandConfigHash, "SundaeV4PoolConfig.bandConfigHash");
  const feeConfigHash = assertHex32(config.feeConfigHash, "SundaeV4PoolConfig.feeConfigHash");
  const orderScript = assertHex28(config.orderScript, "SundaeV4PoolConfig.orderScript");
  const adapterHash = assertHex28(config.adapterHash, "SundaeV4PoolConfig.adapterHash");
  if (orderScript === adapterHash) {
    throw new Error("SundaeV4PoolConfig: orderScript and adapterHash must be distinct");
  }
  if (targetPolicy === adapterHash) {
    throw new Error("SundaeV4PoolConfig: targetPolicy and adapterHash must be distinct");
  }
  if (poolPolicy === targetPolicy || poolPolicy === adapterHash) {
    throw new Error("SundaeV4PoolConfig: poolPolicy must be distinct from targetPolicy and adapterHash");
  }
  if (
    underlying.kind === "NativeAsset" &&
    (underlying.policy === adapterHash || underlying.policy === poolPolicy)
  ) {
    throw new Error(
      "SundaeV4PoolConfig: underlying policy must be distinct from adapterHash and poolPolicy",
    );
  }
  if (config.bandLo <= 0n || config.bandHi <= config.bandLo || config.bandScale <= 0n) {
    throw new Error(
      "SundaeV4PoolConfig: invalid CLMM band parameters (require 0 < lo < hi, scale > 0)",
    );
  }
  if (config.feeBps < 0n || config.feeBps >= 10_000n) {
    throw new Error(`SundaeV4PoolConfig.feeBps must be in [0, 9999] (got ${config.feeBps})`);
  }
  if (config.maxQuoteWindowMs <= 0n || !validPosixMs(config.maxQuoteWindowMs)) {
    throw new Error(
      `SundaeV4PoolConfig.maxQuoteWindowMs must be > 0 (${config.maxQuoteWindowMs})`,
    );
  }
  return {
    poolScript,
    poolPolicy,
    poolId,
    underlying,
    targetPolicy,
    targetName,
    bandModule,
    feeModule,
    fairnessModule,
    bandConfigHash,
    feeConfigHash,
    bandLo: config.bandLo,
    bandHi: config.bandHi,
    bandScale: config.bandScale,
    feeBps: config.feeBps,
    maxQuoteWindowMs: config.maxQuoteWindowMs,
    orderScript,
    adapterHash,
  };
}

/** Encode `SundaeV4Config` as PlutusData matching `sundaeswap_v4/types.ak`. */
export function encodeSundaeV4Config(config: SundaeV4Config): PlutusData {
  const c = normalizeSundaeV4Config(config);
  return pdConstr(0, [
    encodeAsset(c.underlying),
    pdBytes(c.targetPolicy),
    pdBytes(c.targetName),
    pdBytes(c.orderScript),
    pdBytes(c.basicOrderScript),
    pdBytes(c.feeConstraintScript),
    pdBytes(c.basicOrderConfigName),
    pdInt(c.maxScooperFee),
    pdInt(c.minOrderDeposit),
    pdInt(c.maxOrderLifetimeMs),
  ]);
}

/** Encode `SundaeV4PoolConfig` as PlutusData matching `sundaeswap_v4/types.ak`. */
export function encodeSundaeV4PoolConfig(config: SundaeV4PoolConfig): PlutusData {
  const c = normalizeSundaeV4PoolConfig(config);
  return pdConstr(0, [
    pdBytes(c.poolScript),
    pdBytes(c.poolPolicy),
    pdBytes(c.poolId),
    encodeAsset(c.underlying),
    pdBytes(c.targetPolicy),
    pdBytes(c.targetName),
    pdBytes(c.bandModule),
    pdBytes(c.feeModule),
    pdBytes(c.fairnessModule),
    pdBytes(c.bandConfigHash),
    pdBytes(c.feeConfigHash),
    pdInt(c.bandLo),
    pdInt(c.bandHi),
    pdInt(c.bandScale),
    pdInt(c.feeBps),
    pdInt(c.maxQuoteWindowMs),
    pdBytes(c.orderScript),
    pdBytes(c.adapterHash),
  ]);
}

/**
 * Deterministic, globally unique 32-byte `slot_id` matching on-chain
 * `crypto.blake2b_256(builtin.serialise_data(state_in.output_reference))`.
 */
export function deriveSundaeV4SlotId(stateInputRef: OutputReference): Hash32 {
  const cbor = encodePlutusData(encodeOutputReference(stateInputRef));
  return bytesToHex(blake2b256(cbor));
}

/** Encode a SundaeSwap V4 `Token` (`Constr 0 [policy, name]`). */
export function encodeSundaeToken(asset: Asset): PlutusData {
  return asset.kind === "Ada"
    ? pdConstr(0, [pdBytes(""), pdBytes("")])
    : pdConstr(0, [
        pdBytes(assertHex28(asset.policy, "SundaeToken.policy")),
        pdBytes(assertAssetNameHex(asset.name, "SundaeToken.name")),
      ]);
}

/** Decode a SundaeSwap V4 `Token` (`Constr 0 [policy, name]`) to CVS `Asset`. */
export function decodeSundaeToken(pd: PlutusData): Asset {
  const { fields } = expectConstr(pd, 0, 2);
  const policy = expectBytesHex(fields[0]!, "SundaeToken.policy");
  const name = expectBytesHex(fields[1]!, "SundaeToken.name");
  if (policy === "" && name === "") {
    return { kind: "Ada" };
  }
  return {
    kind: "NativeAsset",
    policy: assertHex28(policy, "SundaeToken.policy"),
    name: assertAssetNameHex(name, "SundaeToken.name"),
  };
}

/** Encode `SundaeV4SlotState` (`Constr 0 [dir, offered, minOut, deposit, fee, deadline]`). */
export function encodeSundaeV4SlotState(st: SundaeV4SlotState): PlutusData {
  const dirInt = st.direction === "Buy" ? 0n : 1n;
  if (st.offeredQty <= 0n || !validUQty(st.offeredQty)) {
    throw new Error(`SundaeV4SlotState.offeredQty must be in [1, UQtyMax] (${st.offeredQty})`);
  }
  if (st.minOutQty <= 0n || !validUQty(st.minOutQty)) {
    throw new Error(`SundaeV4SlotState.minOutQty must be in [1, UQtyMax] (${st.minOutQty})`);
  }
  if (st.orderDeposit <= 0n || !validUQty(st.orderDeposit)) {
    throw new Error(`SundaeV4SlotState.orderDeposit must be > 0 (${st.orderDeposit})`);
  }
  if (st.scooperFee < 0n || !validUQty(st.scooperFee)) {
    throw new Error(`SundaeV4SlotState.scooperFee must be >= 0 (${st.scooperFee})`);
  }
  if (!validPosixMs(st.deadlinePosixMs)) {
    throw new Error(`SundaeV4SlotState.deadlinePosixMs out of bounds (${st.deadlinePosixMs})`);
  }
  return pdConstr(0, [
    pdInt(dirInt),
    pdInt(st.offeredQty),
    pdInt(st.minOutQty),
    pdInt(st.orderDeposit),
    pdInt(st.scooperFee),
    pdInt(st.deadlinePosixMs),
  ]);
}

/** Decode `SundaeV4SlotState` enforcing full on-chain bounds parity. */
export function decodeSundaeV4SlotState(pd: PlutusData): SundaeV4SlotState {
  const { fields } = expectConstr(pd, 0, 6);
  const dirInt = expectInt(fields[0]!, "SundaeV4SlotState.direction");
  if (dirInt !== 0n && dirInt !== 1n) {
    throw new Error(`Invalid SundaeV4SlotState.direction: ${dirInt}`);
  }
  const direction: SundaeV4OrderDirection = dirInt === 0n ? "Buy" : "Sell";
  const offeredQty = expectInt(fields[1]!, "SundaeV4SlotState.offeredQty");
  const minOutQty = expectInt(fields[2]!, "SundaeV4SlotState.minOutQty");
  const orderDeposit = expectInt(fields[3]!, "SundaeV4SlotState.orderDeposit");
  const scooperFee = expectInt(fields[4]!, "SundaeV4SlotState.scooperFee");
  const deadlinePosixMs = expectInt(fields[5]!, "SundaeV4SlotState.deadlinePosixMs");
  if (
    offeredQty <= 0n ||
    !validUQty(offeredQty) ||
    minOutQty <= 0n ||
    !validUQty(minOutQty) ||
    orderDeposit <= 0n ||
    !validUQty(orderDeposit) ||
    scooperFee < 0n ||
    !validUQty(scooperFee)
  ) {
    throw new Error("SundaeV4SlotState contains out-of-range quantity/deposit/fee");
  }
  if (!validPosixMs(deadlinePosixMs)) {
    throw new Error(`SundaeV4SlotState.deadlinePosixMs out of bounds (${deadlinePosixMs})`);
  }
  return { direction, offeredQty, minOutQty, orderDeposit, scooperFee, deadlinePosixMs };
}

/** Encode normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5 / `#6.126`) wrapping `SundaeV4SlotState`. */
export function encodeSundaeV4PositionSlotDatum(params: {
  readonly vaultId: Hash28;
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly slotState: SundaeV4SlotState;
}): PlutusData {
  return encodePositionSlotDatum({
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: assertHex28(params.vaultId, "vaultId"),
    slotId: assertHex32(params.slotId, "slotId"),
    adapterHash: assertHex28(params.adapterHash, "adapterHash"),
    adapterState: encodeSundaeV4SlotState(params.slotState),
  });
}

/** Decode normative CVS-WIRE-3 `PositionSlotDatum` (Tag 5) wrapping `SundaeV4SlotState`. */
export function decodeSundaeV4PositionSlotDatum(pd: PlutusData): {
  readonly vaultId: Hash28;
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly slotState: SundaeV4SlotState;
} {
  const outer = decodePositionSlotDatum(pd);
  return {
    vaultId: outer.vaultId,
    slotId: outer.slotId,
    adapterHash: outer.adapterHash,
    slotState: decodeSundaeV4SlotState(outer.adapterState),
  };
}

/** Build the canonical SundaeSwap V4 `BasicOrder` inline datum matching `order.spend` & `basic_order.withdraw`. */
export function encodeSundaeV4BasicOrder(params: {
  readonly config: SundaeV4Config;
  readonly adapterHash: Hash28;
  readonly vaultId: Hash28;
  readonly slotId: Hash32;
  readonly slotState: SundaeV4SlotState;
}): PlutusData {
  const c = normalizeSundaeV4Config(params.config);
  const adapterHash = assertHex28(params.adapterHash, "adapterHash");
  const vaultId = assertHex28(params.vaultId, "vaultId");
  const slotId = assertHex32(params.slotId, "slotId");
  const st = params.slotState;
  const target: Asset = { kind: "NativeAsset", policy: c.targetPolicy, name: c.targetName };
  const offeredAsset = st.direction === "Buy" ? c.underlying : target;
  const minOutAsset = st.direction === "Buy" ? target : c.underlying;
  const ownerPd = pdConstr(6, [pdBytes(adapterHash)]);
  const destAddrPd = encodeAddress({
    paymentCredential: { type: "Script", hash: adapterHash },
    stakeCredential: null,
  });
  const receiptPd = encodeSundaeV4PositionSlotDatum({
    vaultId,
    slotId,
    adapterHash,
    slotState: st,
  });
  const destinationPd = pdConstr(0, [destAddrPd, pdConstr(0, [receiptPd])]);
  const swapConstraintPd = pdConstr(2, [
    pdList([pdList([encodeSundaeToken(offeredAsset), pdInt(st.offeredQty)])]),
    pdList([pdList([encodeSundaeToken(minOutAsset), pdInt(st.minOutQty)])]),
  ]);
  const unitPd = pdConstr(0, []);
  const constraintsPd = pdList([
    pdList([pdBytes(c.basicOrderScript), swapConstraintPd]),
    pdList([pdBytes(c.feeConstraintScript), unitPd]),
  ]);
  return pdConstr(0, [
    ownerPd,
    destinationPd,
    pdInt(st.scooperFee),
    pdInt(st.scooperFee),
    pdBytes(c.basicOrderConfigName),
    constraintsPd,
    unitPd,
  ]);
}

/** Decode a CVS-3 SundaeSwap V4 `BasicOrder` inline datum with strict on-chain invariant parity. */
export function decodeSundaeV4BasicOrder(pd: PlutusData): DecodedSundaeV4BasicOrder {
  const { fields } = expectConstr(pd, 0, 7);
  const owner = expectConstr(fields[0]!, 6, 1);
  const ownerScript = assertHex28(expectBytesHex(owner.fields[0]!, "BasicOrder.owner", 28), "owner");
  const dest = expectConstr(fields[1]!, 0, 2);
  const destAddr = expectConstr(dest.fields[0]!, 0, 2);
  const destPay = expectConstr(destAddr.fields[0]!, 1, 1);
  const destScript = assertHex28(
    expectBytesHex(destPay.fields[0]!, "BasicOrder.dest.payment", 28),
    "destScript",
  );
  // Require stakeCredential == None (Constr 1 [])
  expectConstr(destAddr.fields[1]!, 1, 0);
  const optDatum = expectConstr(dest.fields[1]!, 0, 1);
  const slotDatum = decodeSundaeV4PositionSlotDatum(optDatum.fields[0]!);
  const fee = expectInt(fields[2]!, "BasicOrder.fee");
  const maxFee = expectInt(fields[3]!, "BasicOrder.maxFee");
  if (fee < 0n || fee !== maxFee || fee !== slotDatum.slotState.scooperFee) {
    throw new Error(
      `BasicOrder fee invariant violated (fee=${fee}, maxFee=${maxFee}, slotState.scooperFee=${slotDatum.slotState.scooperFee})`,
    );
  }
  const configName = assertHex32(
    expectBytesHex(fields[4]!, "BasicOrder.configName", 32),
    "configName",
  );
  const constraints = expectList(fields[5]!, "BasicOrder.constraints");
  if (constraints.length !== 2) {
    throw new Error(`Expected 2 BasicOrder constraints, got ${constraints.length}`);
  }
  const basicEntry = expectList(constraints[0]!, "BasicOrder.constraints[0]");
  const feeEntry = expectList(constraints[1]!, "BasicOrder.constraints[1]");
  if (basicEntry.length !== 2 || feeEntry.length !== 2) {
    throw new Error("Invalid BasicOrder constraint pair length");
  }
  const basicOrderScript = assertHex28(
    expectBytesHex(basicEntry[0]!, "BasicOrder.basicOrderScript", 28),
    "basicOrderScript",
  );
  const feeConstraintScript = assertHex28(
    expectBytesHex(feeEntry[0]!, "BasicOrder.feeConstraintScript", 28),
    "feeConstraintScript",
  );
  expectConstr(feeEntry[1]!, 0, 0);
  expectConstr(fields[6]!, 0, 0);
  const basicSwap = expectConstr(basicEntry[1]!, 2, 2);
  const offList = expectList(basicSwap.fields[0]!, "offered");
  const minList = expectList(basicSwap.fields[1]!, "minimum");
  if (offList.length !== 1 || minList.length !== 1) {
    throw new Error("Expected single offered and single minimum asset in BasicOrder");
  }
  const offPair = expectList(offList[0]!, "offered[0]");
  const minPair = expectList(minList[0]!, "minimum[0]");
  if (offPair.length !== 2 || minPair.length !== 2) {
    throw new Error("Expected 2-element [Token, Int] pairs in BasicOrder");
  }
  const offeredAsset = decodeSundaeToken(offPair[0]!);
  const offeredQty = expectInt(offPair[1]!, "offeredQty");
  const minOutAsset = decodeSundaeToken(minPair[0]!);
  const minOutQty = expectInt(minPair[1]!, "minOutQty");
  if (
    offeredQty !== slotDatum.slotState.offeredQty ||
    minOutQty !== slotDatum.slotState.minOutQty
  ) {
    throw new Error(
      `BasicOrder quantities mismatch PositionSlotDatum (offered=${offeredQty}/${slotDatum.slotState.offeredQty}, minOut=${minOutQty}/${slotDatum.slotState.minOutQty})`,
    );
  }
  return {
    ownerScript,
    destScript,
    vaultId: slotDatum.vaultId,
    slotId: slotDatum.slotId,
    adapterHash: slotDatum.adapterHash,
    slotState: slotDatum.slotState,
    fee,
    maxFee,
    configName,
    basicOrderScript,
    feeConstraintScript,
    offeredAsset,
    offeredQty,
    minOutAsset,
    minOutQty,
  };
}

/** Decode a real SundaeSwap V4 `Pool` inline datum (`Constr 0`, 9 fields). */
export function decodeSundaeV4PoolDatum(pd: PlutusData): SundaeV4PoolDatum {
  const { fields } = expectConstr(pd, 0, 9);
  const rawBalances = expectList(fields[0]!, "Pool.balances");
  const balances = rawBalances.map((item, i) => {
    const pair = expectList(item, `Pool.balances[${i}]`);
    if (pair.length !== 2) throw new Error(`Invalid Pool.balances[${i}] pair`);
    return {
      asset: decodeSundaeToken(pair[0]!),
      amount: expectInt(pair[1]!, `Pool.balances[${i}].amount`),
    };
  });
  const totalLp = expectInt(fields[1]!, "Pool.totalLp");
  const circulatingLp = expectInt(fields[2]!, "Pool.circulatingLp");
  const premintedLp = expectInt(fields[3]!, "Pool.premintedLp");
  const id = assertHex28(expectBytesHex(fields[4]!, "Pool.id", 28), "Pool.id");
  const actions = expectList(fields[5]!, "Pool.actions").map((a, i) => {
    const c = expectConstr(a, 0, 3);
    const enabledC = expectConstr(c.fields[1]!, undefined, 0);
    if (enabledC.tag !== 0 && enabledC.tag !== 1) {
      throw new Error(`Invalid Bool tag in Pool.actions[${i}]: ${enabledC.tag}`);
    }
    const modules = expectList(c.fields[2]!, `Pool.actions[${i}].modules`).map((m, j) =>
      assertHex28(expectBytesHex(m, `Pool.actions[${i}].modules[${j}]`, 28), "moduleHash"),
    );
    return {
      actionTag: expectInt(c.fields[0]!, `Pool.actions[${i}].tag`),
      enabled: enabledC.tag === 1,
      modules,
    };
  });
  const modules = expectList(fields[6]!, "Pool.modules").map((m, i) => {
    const pair = expectList(m, `Pool.modules[${i}]`);
    if (pair.length !== 2) throw new Error(`Invalid Pool.modules[${i}] pair`);
    return {
      moduleHash: assertHex28(expectBytesHex(pair[0]!, `Pool.modules[${i}].hash`, 28), "moduleHash"),
      commitment: expectBytesHex(pair[1]!, `Pool.modules[${i}].commitment`),
    };
  });
  const minimumAda = expectInt(fields[7]!, "Pool.minimumAda");
  return { balances, totalLp, circulatingLp, premintedLp, id, actions, modules, minimumAda };
}

/** Encode `SundaeV4AdapterRedeemer` (`Constr 0 [vaultId, Option<OutputReference>, Option<Int>]`). */
export function encodeSundaeV4AdapterRedeemer(r: SundaeV4AdapterRedeemer): PlutusData {
  if (r.orderOutput !== null && (!Number.isSafeInteger(r.orderOutput) || r.orderOutput < 0)) {
    throw new Error("SundaeV4AdapterRedeemer.orderOutput must be a non-negative integer");
  }
  return pdConstr(0, [
    pdBytes(assertHex28(r.vaultId, "SundaeV4AdapterRedeemer.vaultId")),
    encodeOption(r.sourceInputRef, encodeOutputReference),
    encodeOption(r.orderOutput, (ix) => pdInt(BigInt(ix))),
  ]);
}

/** Encode `SundaeV4ValuationEvidence` (`Constr 0 [poolRef, clmmCounter]`). */
export function encodeSundaeV4ValuationEvidence(ev: SundaeV4ValuationEvidence): PlutusData {
  if (ev.clmmCounter <= 0n || !validUQty(ev.clmmCounter)) {
    throw new Error(
      `SundaeV4ValuationEvidence.clmmCounter must be positive UQty (${ev.clmmCounter})`,
    );
  }
  return pdConstr(0, [encodeOutputReference(ev.poolRef), pdInt(ev.clmmCounter)]);
}

// ============================================================================
// Single-Band CLMM Exact BigInt Math & Floor-Root Counter Solver (Canonical Order)
// ============================================================================

/** Evaluate `(a * hi + k * scale) * (b * scale + k * lo) - k^2 * hi * scale` in canonical pool order `(a = res0, b = res1)`. */
export function clmmInvariant(
  a: bigint,
  b: bigint,
  k: bigint,
  lo: bigint,
  hi: bigint,
  scale: bigint,
): bigint {
  return (a * hi + k * scale) * (b * scale + k * lo) - k * k * hi * scale;
}

/** Check whether `k` is the exact positive floor-root of `clmmInvariant(a, b, k) >= 0`. */
export function verifyClmmCounter(
  a: bigint,
  b: bigint,
  k: bigint,
  lo: bigint,
  hi: bigint,
  scale: bigint,
): boolean {
  return (
    a > 0n &&
    b > 0n &&
    k > 0n &&
    validUQty(a) &&
    validUQty(b) &&
    validUQty(k) &&
    lo > 0n &&
    hi > lo &&
    scale > 0n &&
    clmmInvariant(a, b, k, lo, hi, scale) >= 0n &&
    clmmInvariant(a, b, k + 1n, lo, hi, scale) < 0n
  );
}

function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of negative bigint");
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  while (true) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/**
 * Solve for the exact positive integer floor-root `k` in canonical pool order `(res0, res1)`:
 * `clmmInvariant(res0, res1, k, lo, hi, scale) >= 0 && clmmInvariant(res0, res1, k + 1, lo, hi, scale) < 0`.
 */
export function solveClmmCounter(
  a: bigint,
  b: bigint,
  lo: bigint,
  hi: bigint,
  scale: bigint,
): bigint {
  if (a <= 0n || b <= 0n || lo <= 0n || hi <= lo || scale <= 0n) {
    throw new Error("solveClmmCounter requires positive reserves and 0 < lo < hi, scale > 0");
  }
  const A = scale * (hi - lo);
  const B = a * hi * lo + b * scale * scale;
  const C = a * b * hi * scale;
  const disc = B * B + 4n * A * C;
  let k = (B + isqrt(disc)) / (2n * A);
  while (clmmInvariant(a, b, k + 1n, lo, hi, scale) >= 0n) k += 1n;
  while (k > 1n && clmmInvariant(a, b, k, lo, hi, scale) < 0n) k -= 1n;
  if (!verifyClmmCounter(a, b, k, lo, hi, scale)) {
    throw new Error("solveClmmCounter failed to converge to exact floor-root");
  }
  return k;
}

/** Deduct ceiling-rounded fee in bps: `qty - ceil(qty * feeBps / 10_000)`. */
export function applyClmmFeeCeil(qty: bigint, feeBps: bigint): bigint {
  if (qty < 0n) throw new Error("applyClmmFeeCeil: negative qty");
  if (feeBps < 0n || feeBps >= 10_000n) throw new Error("applyClmmFeeCeil: feeBps out of range");
  const fee = (qty * feeBps + 9_999n) / 10_000n;
  return qty - fee;
}

/** Exact single-band CLMM quote selling `qty` of `balances[1]` (`b`) for `balances[0]` (`a`). */
export function quoteClmmBToA(params: {
  readonly res0: bigint;
  readonly res1: bigint;
  readonly counter: bigint;
  readonly qtyIn: bigint;
  readonly bandLo: bigint;
  readonly bandHi: bigint;
  readonly bandScale: bigint;
  readonly feeBps: bigint;
  readonly capToReserve?: boolean;
}): bigint {
  if (params.qtyIn === 0n) return 0n;
  if (params.qtyIn < 0n) throw new Error("qtyIn must be >= 0");
  const net = applyClmmFeeCeil(params.qtyIn, params.feeBps);
  if (net <= 0n) return 0n;
  const { res0: a, res1: b, counter: k, bandLo: lo, bandHi: hi, bandScale: scale } = params;
  const proceeds = ((a * hi + k * scale) * net * scale) / ((b * scale + k * lo + net * scale) * hi);
  if (params.capToReserve) {
    return proceeds <= a ? proceeds : a;
  }
  if (proceeds > a) {
    throw new Error(`CLMM b->a quote (${proceeds}) exceeds physical reserve0 (${a})`);
  }
  return proceeds;
}

/** Exact single-band CLMM quote selling `qty` of `balances[0]` (`a`) for `balances[1]` (`b`). */
export function quoteClmmAToB(params: {
  readonly res0: bigint;
  readonly res1: bigint;
  readonly counter: bigint;
  readonly qtyIn: bigint;
  readonly bandLo: bigint;
  readonly bandHi: bigint;
  readonly bandScale: bigint;
  readonly feeBps: bigint;
  readonly capToReserve?: boolean;
}): bigint {
  if (params.qtyIn === 0n) return 0n;
  if (params.qtyIn < 0n) throw new Error("qtyIn must be >= 0");
  const net = applyClmmFeeCeil(params.qtyIn, params.feeBps);
  if (net <= 0n) return 0n;
  const { res0: a, res1: b, counter: k, bandLo: lo, bandHi: hi, bandScale: scale } = params;
  const proceeds = ((b * scale + k * lo) * net * hi) / ((a * hi + k * scale + net * hi) * scale);
  if (params.capToReserve) {
    return proceeds <= b ? proceeds : b;
  }
  if (proceeds > b) {
    throw new Error(`CLMM a->b quote (${proceeds}) exceeds physical reserve1 (${b})`);
  }
  return proceeds;
}

/**
 * Orientation-safe single-band CLMM quote: `target_asset` -> `underlying`.
 * Pass canonical pool reserves `(res0, res1)` plus `underlyingIsTok0` (`true` by default for ADA/USDr).
 */
export function quoteClmmTargetToUnderlying(params: {
  readonly res0: bigint;
  readonly res1: bigint;
  readonly underlyingIsTok0?: boolean;
  readonly counter: bigint;
  readonly targetQty: bigint;
  readonly bandLo: bigint;
  readonly bandHi: bigint;
  readonly bandScale: bigint;
  readonly feeBps: bigint;
  readonly capToReserve?: boolean;
}): bigint {
  const isTok0 = params.underlyingIsTok0 ?? true;
  const qParams = {
    res0: params.res0,
    res1: params.res1,
    counter: params.counter,
    qtyIn: params.targetQty,
    bandLo: params.bandLo,
    bandHi: params.bandHi,
    bandScale: params.bandScale,
    feeBps: params.feeBps,
    capToReserve: params.capToReserve ?? false,
  };
  return isTok0 ? quoteClmmBToA(qParams) : quoteClmmAToB(qParams);
}

/**
 * Orientation-safe single-band CLMM quote: `underlying` -> `target_asset`.
 * Pass canonical pool reserves `(res0, res1)` plus `underlyingIsTok0` (`true` by default for ADA/USDr).
 */
export function quoteClmmUnderlyingToTarget(params: {
  readonly res0: bigint;
  readonly res1: bigint;
  readonly underlyingIsTok0?: boolean;
  readonly counter: bigint;
  readonly underlyingQty: bigint;
  readonly bandLo: bigint;
  readonly bandHi: bigint;
  readonly bandScale: bigint;
  readonly feeBps: bigint;
  readonly capToReserve?: boolean;
}): bigint {
  const isTok0 = params.underlyingIsTok0 ?? true;
  const qParams = {
    res0: params.res0,
    res1: params.res1,
    counter: params.counter,
    qtyIn: params.underlyingQty,
    bandLo: params.bandLo,
    bandHi: params.bandHi,
    bandScale: params.bandScale,
    feeBps: params.feeBps,
    capToReserve: params.capToReserve ?? false,
  };
  return isTok0 ? quoteClmmAToB(qParams) : quoteClmmBToA(qParams);
}
