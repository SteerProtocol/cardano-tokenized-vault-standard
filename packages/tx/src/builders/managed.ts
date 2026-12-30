// CVS-WIRE-3 Managed Vault Strategy & CheckpointNAV Transaction Builders (CVS-MANAGED §3.1–§3.7).
// Covers all 5 `managed_logic` actions: Allocate, Unwind, Harvest, Rebalance, CheckpointNAV.
// Browser/Edge-safe: zero Node built-ins.

import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, PAUSE_STRATEGY, TOKEN_CONFIG_HEX, TOKEN_STATE_HEX,
  accrueFees, calcClaimFeeShares, evalPause, navWithinCircuitBreaker, owedFeesOf, pdConstr,
  validPosixMs, validSQty, validUQty, validUQtyPos,
  type AccountingProfile, type Address, type Asset, type ConfigDatum, type Credential,
  type FeeClaimMode, type FeeState, type Hash28, type Hash32, type HealthState, type HexString,
  type OutputReference, type PlutusData, type PositionSlot,
  type RoleAuth, type StateDatum,
} from "@cvs/core";
import {
  encodeGuardRedeemer, encodeManagedLogicRedeemer, encodeOutputReference,
  encodeStateDatum, encodeVaultWithdrawRedeemer, type ManagedAction,
} from "@cvs/schemas";
import {
  addAssetToValue, assetKey, mergeValues, mkValue, valueOfAsset,
  type GlobalReferenceScripts, type PlannedMint, type PlannedOutput, type PlannedWithdrawal,
  type SpendRedeemerEntry, type TxPlan, type Utxo, type Value,
} from "../adapter.ts";
import type { SlotConfig } from "../conway-cbor.ts";
import {
  addressesEqual, companionCustodyAddress, hexEq, resolveFeeOutputAddress, shareAssetOf,
  validPlbAddress, type Cip113TxContext,
} from "../cip113.ts";
import {
  addInputDedup, addSpendRedeemerDedup, addWithdrawalDedup, applyRoleAuthWitness,
  assertStateConfigAndSequence, collectPlbBases, collectRefInputs, emptyPlanBase, outRefKey,
  resolvePortfolioNavFromValuation, snapTxValidity, wireCip113PlbSpend,
  wireCompanionCustodyDelta, wireShareSupplyDelta,
  type RoleAuthWitness, type ValuationTxInput,
} from "../builders.ts";

const MAX_POSITION_SLOTS = 16;
const HASH28_HEX_RE = /^[0-9a-fA-F]{56}$/;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-fA-F]{2}){0,32}$/;
const RECEIPT_ASSET_KEY_RE = /^[0-9a-fA-F]{56}\.(?:[0-9a-fA-F]{2}){0,32}$/;
type ManagedProfile = Extract<AccountingProfile, { readonly kind: "ManagedVault" }>;

export interface ManagedCommonParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  readonly signers?: readonly Hash28[];
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly extraInputs?: readonly Utxo[];
  readonly extraSpendRedeemers?: readonly SpendRedeemerEntry[];
  readonly extraOutputs?: readonly PlannedOutput[];
  readonly extraReferenceInputs?: readonly OutputReference[];
  readonly extraMints?: readonly PlannedMint[];
  readonly providedScripts?: readonly HexString[];
}

export interface ManagedStrategyCommonParams extends ManagedCommonParams {
  readonly adapterHash: Hash28;
  readonly adapterRedeemer?: PlutusData;
  readonly adapterRefScript?: OutputReference;
  readonly stateReceiptDelta?: Readonly<Record<string, bigint>>;
}

export interface AllocateTxParams extends ManagedStrategyCommonParams {
  readonly amount: bigint;
  readonly newSlot?: PositionSlot | null;
  readonly adapterOutputAddress: Address;
  readonly adapterOutputLovelace?: bigint;
  readonly adapterOutputValue?: Value;
  readonly adapterOutputDatum?: PlutusData | null;
  readonly addedStorageLovelace?: bigint;
}

export interface UnwindTxParams extends ManagedStrategyCommonParams {
  readonly returnedAssets: bigint;
  readonly closedSlotId?: Hash32 | null;
  readonly newOrUpdatedSlot?: PositionSlot | null;
}

export interface HarvestTxParams extends ManagedStrategyCommonParams {
  readonly harvestedAssets: bigint;
  readonly isNewYield: boolean;
  readonly stakingRewardWithdrawal?: {
    readonly credential: Credential;
    readonly lovelace: bigint;
    readonly redeemer?: PlutusData | null;
    readonly refScript?: OutputReference;
  };
}

export interface RebalanceTxParams extends ManagedStrategyCommonParams {
  readonly closedSlotId?: Hash32 | null;
  readonly newSlot?: PositionSlot | null;
  readonly destAdapterRedeemer?: PlutusData;
  readonly destAdapterRefScript?: OutputReference;
}

export interface CheckpointNavFeeClaimInput {
  readonly mode: "ClaimUnderlying" | "ClaimFeeShares";
  readonly amount: bigint;
  readonly feeOutputLovelace?: bigint;
}

export interface CheckpointNavTxParams extends ManagedCommonParams {
  readonly valuation: ValuationTxInput;
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly feeClaim?: CheckpointNavFeeClaimInput | null;
  readonly adminAuthorized?: boolean;
}

// ----------------------------------------------------------------------------
// Internal Helpers
// ----------------------------------------------------------------------------

function requireManagedCtx(config: ConfigDatum, state: StateDatum, label: string) {
  assertStateConfigAndSequence(config, state, label);
  if (config.terms.accountingProfile.kind !== "ManagedVault") {
    throw new Error(`${label}: accountingProfile must be ManagedVault`);
  }
  if (config.modules.managedLogic === null) {
    throw new Error(`${label}: ConfigDatum.modules.managedLogic must be set`);
  }
  if (state.managed === null) throw new Error(`${label}: StateDatum.managed must be Some`);
  if (state.epoch !== null && state.epoch.phase === "EpochReady") {
    throw new Error(`${label}: forbidden during EpochReady phase`);
  }
  return { mp: config.terms.accountingProfile, managedLogic: config.modules.managedLogic, ms: state.managed };
}

function assertAllowedAdapter(mp: ManagedProfile, adapterHash: Hash28, label: string): void {
  if (!mp.allowedAdapters.some((h) => hexEq(h, adapterHash))) {
    throw new Error(`${label}: adapterHash ${adapterHash} is not in allowedAdapters`);
  }
}

function assertSlotDeadline(slot: PositionSlot, txUpper: bigint | null, label: string): void {
  if (slot.deadlinePosixMs === null) return;
  if (!validPosixMs(slot.deadlinePosixMs) || txUpper === null || txUpper >= slot.deadlinePosixMs) {
    throw new Error(`${label}: finite txUpper (${txUpper}) must be < deadline (${slot.deadlinePosixMs})`);
  }
}

type StateReceiptMode = "arbitrary" | "non-decreasing" | "preserved";

function applyStateReceiptDelta(
  baseVal: Value,
  receiptDelta: Readonly<Record<string, bigint>> | undefined,
  vaultId: Hash28,
  underlying: Asset,
  receiptMode: StateReceiptMode,
  label: string,
): Value {
  if (!receiptDelta) return baseVal;
  const stateKey = assetKey(vaultId, TOKEN_STATE_HEX).toLowerCase();
  const underlyingKey =
    underlying.kind === "NativeAsset" ? assetKey(underlying.policy, underlying.name).toLowerCase() : null;
  const map = new Map<string, bigint>();
  for (const [k, q] of Object.entries(baseVal.assets)) {
    const lk = k.toLowerCase();
    map.set(lk, (map.get(lk) ?? 0n) + q);
  }
  for (const [k, delta] of Object.entries(receiptDelta)) {
    if (!RECEIPT_ASSET_KEY_RE.test(k)) {
      throw new Error(
        `stateReceiptDelta key "${k}" must match strict <56-hex>.<0..64-even-hex> format`,
      );
    }
    if (delta === 0n) continue;
    if (receiptMode === "preserved") {
      throw new Error(
        `${label}: stateReceiptDelta for ${k} (${delta}) rejected (receipt tokens must be preserved)`,
      );
    }
    if (receiptMode === "non-decreasing" && delta < 0n) {
      throw new Error(
        `${label}: stateReceiptDelta for ${k} (${delta}) must be >= 0 (receipt tokens must be non-decreasing)`,
      );
    }
    const lk = k.toLowerCase();
    if (lk === stateKey) throw new Error("stateReceiptDelta must not modify STATE beacon");
    if (underlyingKey !== null && lk === underlyingKey) {
      throw new Error("stateReceiptDelta must not modify underlying asset");
    }
    const nextQty = (map.get(lk) ?? 0n) + delta;
    if (nextQty < 0n) throw new Error(`stateReceiptDelta yields negative balance for ${k}: ${nextQty}`);
    if (nextQty === 0n) map.delete(lk);
    else map.set(lk, nextQty);
  }
  const assets: Record<string, bigint> = {};
  for (const [k, q] of map.entries()) if (q !== 0n) assets[k] = q;
  return { lovelace: baseVal.lovelace, assets };
}

function validateAdapterOutputValue(
  val: Value,
  vaultId: Hash28,
  underlying: Asset,
  amount: bigint,
  label: string,
): Value {
  if (val.lovelace <= 0n) {
    throw new Error(`${label} adapterOutputValue.lovelace (${val.lovelace}) must be > 0`);
  }
  const stateKey = assetKey(vaultId, TOKEN_STATE_HEX).toLowerCase();
  const configKey = assetKey(vaultId, TOKEN_CONFIG_HEX).toLowerCase();
  const map = new Map<string, bigint>();
  for (const [k, q] of Object.entries(val.assets)) {
    if (!RECEIPT_ASSET_KEY_RE.test(k)) {
      throw new Error(
        `${label} adapterOutputValue asset key "${k}" must match strict <56-hex>.<0..64-even-hex> format`,
      );
    }
    if (q < 0n) {
      throw new Error(`${label} adapterOutputValue asset ${k} quantity (${q}) must be >= 0`);
    }
    const lk = k.toLowerCase();
    if (lk === stateKey) {
      throw new Error(`${label} adapterOutputValue must not contain STATE beacon (${k})`);
    }
    if (lk === configKey) {
      throw new Error(`${label} adapterOutputValue must not contain CONFIG beacon (${k})`);
    }
    if (q === 0n) continue;
    map.set(lk, (map.get(lk) ?? 0n) + q);
  }
  const assets: Record<string, bigint> = {};
  for (const [k, q] of map.entries()) {
    if (q !== 0n) assets[k] = q;
  }
  const normalized: Value = { lovelace: val.lovelace, assets };
  const normUnderlying: Asset =
    underlying.kind === "Ada"
      ? underlying
      : {
          kind: "NativeAsset",
          policy: underlying.policy.toLowerCase(),
          name: underlying.name.toLowerCase(),
        };
  const underlyingQty = valueOfAsset(normalized, normUnderlying);
  if (underlyingQty < amount) {
    throw new Error(
      `${label} adapterOutputValue underlying balance (${underlyingQty}) is less than allocate amount (${amount})`,
    );
  }
  return normalized;
}

function healthEquals(a: HealthState, b: HealthState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "Closing" && b.kind === "Closing") {
    return a.closeAfter === b.closeAfter && a.insolvent === b.insolvent;
  }
  return true;
}

function isRoleWitnessSatisfied(
  role: RoleAuth | null,
  auth?: RoleAuthWitness | readonly RoleAuthWitness[],
  signers?: readonly Hash28[],
  extraInputs?: readonly Utxo[],
): boolean {
  if (role === null) return false;
  const authList: readonly RoleAuthWitness[] =
    auth === undefined ? [] : Array.isArray(auth) ? auth : [auth as RoleAuthWitness];
  if (role.kind === "Key") {
    if ((signers ?? []).some((vkh) => hexEq(vkh, role.vkh))) return true;
    for (const w of authList) {
      if (w.kind === "Key" && hexEq(w.vkh, role.vkh)) return true;
      if (
        (w.kind === "WithdrawScript" || w.kind === "CapabilityNft") &&
        w.extraSigners?.some((vkh) => hexEq(vkh, role.vkh))
      ) {
        return true;
      }
    }
    return false;
  }
  if (role.kind === "WithdrawScript") {
    return authList.some((w) => w.kind === "WithdrawScript" && hexEq(w.scriptHash, role.scriptHash));
  }
  const targetKey = assetKey(role.policy, role.name).toLowerCase();
  const utxoHasCap = (u: Utxo): boolean =>
    Object.entries(u.value.assets).some(([k, q]) => k.toLowerCase() === targetKey && q >= 1n);
  if (authList.some((w) => w.kind === "CapabilityNft" && utxoHasCap(w.nftUtxo))) {
    return true;
  }
  return (extraInputs ?? []).some(utxoHasCap);
}

function finalizeManagedPlan(spec: {
  readonly intent: string;
  readonly p: ManagedCommonParams;
  readonly managedLogic: Hash28;
  readonly action: ManagedAction;
  readonly nextState: StateDatum;
  readonly nextStateVal: Value;
  readonly fixedExtraOutputs?: readonly PlannedOutput[];
  readonly mints?: PlannedMint[];
  readonly withdrawals: PlannedWithdrawal[];
  readonly refInputs: (OutputReference | undefined)[];
  readonly underlyingDelta: bigint;
  readonly allowZeroDeltaCompanion: boolean;
  readonly txLower: bigint | null;
  readonly txUpper: bigint | null;
}): TxPlan {
  const { p, managedLogic } = spec;
  const { config } = p;
  const terms = config.terms;
  const inputs: Utxo[] = [p.stateUtxo];
  const outputs: PlannedOutput[] = [
    { address: p.stateUtxo.address, value: spec.nextStateVal, datum: encodeStateDatum(spec.nextState), referenceScriptHash: null },
    ...(spec.fixedExtraOutputs ?? []),
    ...(p.extraOutputs ?? []),
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    { inputRef: p.stateUtxo.ref, redeemer: encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: managedLogic }) },
  ];
  const requiredSigners: Hash28[] = [];
  const managedMints: readonly PlannedMint[] = spec.mints ?? [];
  const mints: PlannedMint[] = [...managedMints];
  if (p.extraMints && p.extraMints.length > 0) {
    const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
    const sharePolicy = shareAsset.kind === "NativeAsset" ? shareAsset.policy : config.vaultId;
    const seenPolicies = new Set<string>(managedMints.map((m) => m.policy.toLowerCase()));
    for (const em of p.extraMints) {
      if (!HASH28_HEX_RE.test(em.policy)) {
        throw new Error(
          `${spec.intent}: extraMints policy "${em.policy}" must be a 56-char hex string`,
        );
      }
      const pol = em.policy.toLowerCase();
      if (hexEq(pol, config.vaultId)) {
        throw new Error(
          `${spec.intent}: extraMints policy ${em.policy} collides with vaultId ${config.vaultId}`,
        );
      }
      if (hexEq(pol, sharePolicy)) {
        throw new Error(
          `${spec.intent}: extraMints policy ${em.policy} collides with sharePolicy ${sharePolicy}`,
        );
      }
      if (seenPolicies.has(pol)) {
        throw new Error(
          `${spec.intent}: duplicate mint policy collision in extraMints (${em.policy})`,
        );
      }
      const tokenTotals = new Map<string, bigint>();
      for (const [rawName, qty] of Object.entries(em.tokens)) {
        if (!ASSET_NAME_HEX_RE.test(rawName)) {
          throw new Error(
            `${spec.intent}: extraMints token name "${rawName}" for policy ${pol} must match 0..32-byte even hex`,
          );
        }
        const normName = rawName.toLowerCase();
        tokenTotals.set(normName, (tokenTotals.get(normName) ?? 0n) + qty);
      }
      const normalizedTokens: Record<string, bigint> = {};
      for (const [normName, totalQty] of tokenTotals.entries()) {
        if (totalQty !== 0n) {
          normalizedTokens[normName] = totalQty;
        }
      }
      if (Object.keys(normalizedTokens).length === 0) {
        throw new Error(
          `${spec.intent}: extraMints policy ${pol} has no non-zero net token quantities`,
        );
      }
      seenPolicies.add(pol);
      mints.push({
        policy: pol,
        tokens: normalizedTokens,
        redeemer: em.redeemer,
      });
    }
  }

  addWithdrawalDedup(spec.withdrawals, {
    credential: { type: "Script", hash: managedLogic },
    lovelace: 0n,
    redeemer: encodeManagedLogicRedeemer({
      magic: CVS_MAGIC_HEX, wireVersion: CVS_WIRE_VERSION, vaultId: config.vaultId,
      stateInputRef: p.stateUtxo.ref, stateOutput: 0, action: spec.action,
    }),
  });
  for (const u of p.extraInputs ?? []) addInputDedup(inputs, u);
  for (const sr of p.extraSpendRedeemers ?? []) addSpendRedeemerDedup(spendRedeemers, sr);
  spec.refInputs.push(p.configRef, p.globalRefs?.stateGuard, p.globalRefs?.managedLogic, ...(p.extraReferenceInputs ?? []));

  if (terms.underlyingCip113 !== null && spec.underlyingDelta !== 0n) {
    wireCompanionCustodyDelta({
      underlyingCip113: terms.underlyingCip113, underlying: terms.underlying, vaultId: config.vaultId,
      stateInputRef: p.stateUtxo.ref, underlyingDelta: spec.underlyingDelta,
      companionCustodyInputs: p.companionCustodyInputs, inputs, outputs, withdrawals: spec.withdrawals,
      refInputs: spec.refInputs, vaultMintRef: p.globalRefs?.vaultMint,
      contextLabel: `CIP-113 ${spec.intent}`,
    });
  } else if (
    terms.underlyingCip113 !== null && spec.allowZeroDeltaCompanion &&
    p.companionCustodyInputs && p.companionCustodyInputs.length > 0
  ) {
    const expectedAddr = companionCustodyAddress(terms.underlyingCip113.programmableLogicBase, config.vaultId);
    const seen = new Set<string>();
    let totalVal = mkValue(0n);
    for (const ci of p.companionCustodyInputs) {
      const k = outRefKey(ci.ref);
      if (seen.has(k)) throw new Error(`${spec.intent}: duplicate companionCustodyInput ${k}`);
      seen.add(k);
      if (!addressesEqual(ci.address, expectedAddr)) throw new Error(`${spec.intent}: companionCustodyInput ${k} address mismatch`);
      addInputDedup(inputs, ci);
      totalVal = mergeValues(totalVal, ci.value);
    }
    outputs.push({ address: expectedAddr, value: totalVal, datum: null, referenceScriptHash: null });
    addWithdrawalDedup(spec.withdrawals, {
      credential: { type: "Script", hash: config.vaultId },
      lovelace: 0n,
      redeemer: encodeVaultWithdrawRedeemer({ stateInputRef: p.stateUtxo.ref }),
    });
    if (p.globalRefs?.vaultMint) {
      spec.refInputs.push(p.globalRefs.vaultMint);
    }
  }

  applyRoleAuthWitness(
    {
      inputs, outputs, withdrawals: spec.withdrawals, spendRedeemers, requiredSigners, refInputs: spec.refInputs,
      plbScriptHashes: collectPlbBases({ underlyingCip113: terms.underlyingCip113, shareProfile: terms.shareProfile, cip113: p.cip113 }),
    },
    p.auth,
    p.signers,
  );
  wireCip113PlbSpend({
    inputs, spendRedeemers, withdrawals: spec.withdrawals, refInputs: spec.refInputs, globalRefs: p.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile, mintedOrBurnedShares: managedMints.length > 0, cip113: p.cip113,
  });

  return {
    ...emptyPlanBase(spec.intent),
    inputs, referenceInputs: collectRefInputs(spec.refInputs), outputs, mints,
    withdrawals: spec.withdrawals, spendRedeemers, requiredSigners,
    validityRange: { validFrom: spec.txLower, validTo: spec.txUpper },
    ...(p.providedScripts && p.providedScripts.length > 0
      ? { providedScripts: [...p.providedScripts] }
      : {}),
  };
}

// ----------------------------------------------------------------------------
// 1. Allocate (Tag 0) | 2. Unwind (Tag 1) | 3. Harvest (Tag 2) | 4. Rebalance (Tag 3)
// ----------------------------------------------------------------------------

function initStrategyOp(
  p: ManagedStrategyCommonParams,
  label: string,
  allowedHealth: readonly HealthState["kind"][],
) {
  const { config, state } = p;
  const ctx = requireManagedCtx(config, state, label);
  if (config.governance.manager === null) throw new Error(`${label}: governance.manager must be set`);
  if (!allowedHealth.includes(state.health.kind)) {
    throw new Error(`${label} invalid health state: ${state.health.kind}`);
  }
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  const { effectiveFlags, pauseNext } = evalPause(state.pause, txLower);
  if ((effectiveFlags & PAUSE_STRATEGY) !== 0) throw new Error(`${label} blocked by PAUSE_STRATEGY`);
  assertAllowedAdapter(ctx.mp, p.adapterHash, label);
  return { ...ctx, txLower, txUpper, pauseNext };
}

export function buildAllocateTx(p: AllocateTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { managedLogic, ms, txLower, txUpper, pauseNext } = initStrategyOp(p, "Managed.Allocate", ["Healthy"]);
  if (
    terms.underlyingCip113 !== null &&
    !validPlbAddress(
      p.adapterOutputAddress,
      terms.underlyingCip113.programmableLogicBase,
      config.vaultId,
    )
  ) {
    throw new Error(
      "Managed.Allocate: adapterOutputAddress must be a valid CIP-113 PLB address (not Enterprise PLB or vault custody alias)",
    );
  }
  if (p.adapterOutputValue !== undefined && p.adapterOutputLovelace !== undefined) {
    throw new Error(
      "Managed.Allocate: adapterOutputValue and adapterOutputLovelace are mutually exclusive",
    );
  }
  if (p.adapterOutputLovelace !== undefined && p.adapterOutputLovelace <= 0n) {
    throw new Error(
      `Managed.Allocate adapterOutputLovelace (${p.adapterOutputLovelace}) must be > 0`,
    );
  }
  if (!validUQtyPos(p.amount) || p.amount > state.idleAssets) {
    throw new Error(`Managed.Allocate amount (${p.amount}) must be in [1, ${state.idleAssets}]`);
  }
  const addedStorage = p.addedStorageLovelace ?? 0n;
  if (!validUQty(addedStorage) || !validUQty(state.storageLovelace + addedStorage)) {
    throw new Error("Managed.Allocate storageLovelace out of UQty range");
  }

  const newSlot = p.newSlot ?? null;
  let nextSlots: readonly PositionSlot[] = ms.positionSlots;
  if (newSlot !== null) {
    if (ms.positionSlots.length >= MAX_POSITION_SLOTS) throw new Error("Managed.Allocate exceeds max 16 slots");
    if (!hexEq(newSlot.adapterHash, p.adapterHash)) throw new Error("Managed.Allocate newSlot.adapterHash mismatch");
    if (newSlot.deployedPrincipal !== p.amount) throw new Error("Managed.Allocate newSlot.deployedPrincipal !== amount");
    if (ms.positionSlots.some((s) => hexEq(s.slotId, newSlot.slotId))) throw new Error("Managed.Allocate duplicate slotId");
    assertSlotDeadline(newSlot, txUpper, "Managed.Allocate");
    nextSlots = [...ms.positionSlots, newSlot];
  }

  const deployedPost = ms.deployedValue + p.amount;
  const noncePost = ms.strategyNonce + 1n;
  if (!validSQty(deployedPost) || !validUQty(noncePost)) throw new Error("Managed.Allocate counter overflow");

  const nextState: StateDatum = {
    ...state, sequence: state.sequence + 1n, idleAssets: state.idleAssets - p.amount,
    storageLovelace: state.storageLovelace + addedStorage, pause: pauseNext,
    managed: { ...ms, strategyNonce: noncePost, deployedValue: deployedPost, positionSlots: nextSlots },
  };
  let nextStateVal = p.stateUtxo.value;
  if (terms.underlyingCip113 === null) {
    nextStateVal = terms.underlying.kind === "Ada"
      ? addAssetToValue(nextStateVal, { kind: "Ada" }, addedStorage - p.amount)
      : addAssetToValue(addAssetToValue(nextStateVal, terms.underlying, -p.amount), { kind: "Ada" }, addedStorage);
  } else if (addedStorage > 0n) {
    nextStateVal = addAssetToValue(nextStateVal, { kind: "Ada" }, addedStorage);
  }
  nextStateVal = applyStateReceiptDelta(
    nextStateVal,
    p.stateReceiptDelta,
    config.vaultId,
    terms.underlying,
    "non-decreasing",
    "Managed.Allocate",
  );

  const adapterOutVal =
    p.adapterOutputValue !== undefined
      ? validateAdapterOutputValue(
          p.adapterOutputValue,
          config.vaultId,
          terms.underlying,
          p.amount,
          "Managed.Allocate",
        )
      : terms.underlying.kind === "Ada"
        ? mkValue(
            p.adapterOutputLovelace !== undefined && p.adapterOutputLovelace > p.amount
              ? p.adapterOutputLovelace
              : p.amount,
          )
        : addAssetToValue(mkValue(p.adapterOutputLovelace ?? 2_000_000n), terms.underlying, p.amount);

  return finalizeManagedPlan({
    intent: "Managed.Allocate", p, managedLogic, nextState, nextStateVal,
    action: { kind: "Allocate", adapterHash: p.adapterHash, amount: p.amount, newSlot, adapterOutput: 1, addedStorageLovelace: addedStorage },
    fixedExtraOutputs: [{ address: p.adapterOutputAddress, value: adapterOutVal, datum: p.adapterOutputDatum ?? null, referenceScriptHash: null }],
    withdrawals: [{ credential: { type: "Script", hash: p.adapterHash }, lovelace: 0n, redeemer: p.adapterRedeemer ?? pdConstr(0, []) }],
    refInputs: [p.adapterRefScript], underlyingDelta: -p.amount, allowZeroDeltaCompanion: true, txLower, txUpper,
  });
}

export function buildUnwindTx(p: UnwindTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { mp, managedLogic, ms } = requireManagedCtx(config, state, "Managed.Unwind");
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  const { effectiveFlags, pauseNext } = evalPause(state.pause, txLower);
  assertAllowedAdapter(mp, p.adapterHash, "Managed.Unwind");

  const closedSlotId = p.closedSlotId ?? null;
  const newOrUpdatedSlot = p.newOrUpdatedSlot ?? null;
  if (!validUQty(p.returnedAssets)) throw new Error("Managed.Unwind returnedAssets out of UQty range");
  if (p.returnedAssets === 0n && closedSlotId === null && newOrUpdatedSlot === null) {
    throw new Error("Managed.Unwind no-op rejected");
  }

  const closedIdx = closedSlotId !== null ? ms.positionSlots.findIndex((s) => hexEq(s.slotId, closedSlotId)) : -1;
  if (closedSlotId !== null && closedIdx < 0) throw new Error(`Managed.Unwind closedSlotId ${closedSlotId} not found`);
  const closedSlot = closedIdx >= 0 ? ms.positionSlots[closedIdx]! : null;
  if (closedSlot !== null && !hexEq(closedSlot.adapterHash, p.adapterHash)) {
    throw new Error("Managed.Unwind closedSlot.adapterHash mismatch");
  }

  const isPermissionlessPostDeadline =
    closedSlot !== null && newOrUpdatedSlot === null &&
    closedSlot.deadlinePosixMs !== null && txLower !== null && txLower >= closedSlot.deadlinePosixMs;
  if (!isPermissionlessPostDeadline) {
    if (config.governance.manager === null) throw new Error("Managed.Unwind: governance.manager must be set");
    if ((effectiveFlags & PAUSE_STRATEGY) !== 0) throw new Error("Managed.Unwind blocked by PAUSE_STRATEGY");
  }

  let nextSlots: readonly PositionSlot[];
  if (closedSlot !== null && newOrUpdatedSlot === null) {
    nextSlots = ms.positionSlots.filter((_, idx) => idx !== closedIdx);
  } else if (closedSlot !== null && newOrUpdatedSlot !== null) {
    if (!hexEq(newOrUpdatedSlot.adapterHash, p.adapterHash)) throw new Error("Managed.Unwind updated slot adapterHash mismatch");
    if (newOrUpdatedSlot.deployedPrincipal >= closedSlot.deployedPrincipal) {
      throw new Error("Managed.Unwind partial unwind requires strict principal reduction");
    }
    assertSlotDeadline(newOrUpdatedSlot, txUpper, "Managed.Unwind");
    if (ms.positionSlots.some((s, idx) => idx !== closedIdx && hexEq(s.slotId, newOrUpdatedSlot.slotId))) {
      throw new Error("Managed.Unwind duplicate updated slotId");
    }
    nextSlots = ms.positionSlots.map((s, idx) => (idx === closedIdx ? newOrUpdatedSlot : s));
  } else if (closedSlot === null && newOrUpdatedSlot !== null) {
    if (ms.positionSlots.length >= MAX_POSITION_SLOTS) throw new Error("Managed.Unwind exceeds max 16 slots");
    if (!hexEq(newOrUpdatedSlot.adapterHash, p.adapterHash)) throw new Error("Managed.Unwind newSlot adapterHash mismatch");
    if (ms.positionSlots.some((s) => hexEq(s.slotId, newOrUpdatedSlot.slotId))) throw new Error("Managed.Unwind duplicate slotId");
    assertSlotDeadline(newOrUpdatedSlot, txUpper, "Managed.Unwind");
    nextSlots = [...ms.positionSlots, newOrUpdatedSlot];
  } else {
    if (p.returnedAssets < 1n) throw new Error("Managed.Unwind atomic receipt unwind requires returnedAssets >= 1");
    nextSlots = [...ms.positionSlots];
  }

  const idlePost = state.idleAssets + p.returnedAssets;
  const deployedPost = ms.deployedValue - p.returnedAssets;
  const noncePost = ms.strategyNonce + 1n;
  if (!validUQty(idlePost) || !validSQty(deployedPost) || !validUQty(noncePost)) {
    throw new Error("Managed.Unwind counter overflow");
  }
  const nextState: StateDatum = {
    ...state, sequence: state.sequence + 1n, idleAssets: idlePost, pause: pauseNext,
    managed: { ...ms, strategyNonce: noncePost, deployedValue: deployedPost, positionSlots: nextSlots },
  };
  let nextStateVal = terms.underlyingCip113 === null && p.returnedAssets > 0n
    ? addAssetToValue(p.stateUtxo.value, terms.underlying, p.returnedAssets)
    : p.stateUtxo.value;
  nextStateVal = applyStateReceiptDelta(
    nextStateVal,
    p.stateReceiptDelta,
    config.vaultId,
    terms.underlying,
    closedSlotId !== null ? "preserved" : "arbitrary",
    "Managed.Unwind",
  );

  return finalizeManagedPlan({
    intent: "Managed.Unwind", p, managedLogic, nextState, nextStateVal,
    action: { kind: "Unwind", adapterHash: p.adapterHash, returnedAssets: p.returnedAssets, closedSlotId, newOrUpdatedSlot },
    withdrawals: [{ credential: { type: "Script", hash: p.adapterHash }, lovelace: 0n, redeemer: p.adapterRedeemer ?? pdConstr(0, []) }],
    refInputs: [p.adapterRefScript], underlyingDelta: p.returnedAssets, allowZeroDeltaCompanion: true, txLower, txUpper,
  });
}

export function buildHarvestTx(p: HarvestTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { managedLogic, ms, txLower, txUpper, pauseNext } = initStrategyOp(
    p,
    "Managed.Harvest",
    ["Healthy", "Impaired"],
  );
  if (!validUQtyPos(p.harvestedAssets)) throw new Error("Managed.Harvest harvestedAssets must be >= 1");

  const idlePost = state.idleAssets + p.harvestedAssets;
  const noncePost = ms.strategyNonce + 1n;
  if (!validUQty(idlePost) || !validUQty(noncePost)) throw new Error("Managed.Harvest counter overflow");

  let deployedPost: bigint;
  let navAnchorNum = ms.navAnchorNum;
  let navAnchorDen = ms.navAnchorDen;
  if (p.isNewYield) {
    deployedPost = ms.deployedValue;
    if (state.health.kind === "Healthy" && ms.deployedValue === 0n && ms.liabilities === 0n) {
      const ePre = idlePost + deployedPost - ms.liabilities - owedFeesOf(state.fees);
      if (ePre > 0n || (ePre === 0n && state.economicSupply === 0n)) {
        const nNum = ePre + terms.virtualAssets;
        const nDen = state.economicSupply + terms.virtualShares;
        if (!validUQtyPos(nNum) || !validUQtyPos(nDen)) throw new Error("Managed.Harvest navAnchor overflow");
        navAnchorNum = nNum;
        navAnchorDen = nDen;
      }
    }
  } else {
    deployedPost = ms.deployedValue - p.harvestedAssets;
    if (!validSQty(deployedPost)) throw new Error("Managed.Harvest deployedValue out of SQty range");
  }

  const nextState: StateDatum = {
    ...state, sequence: state.sequence + 1n, idleAssets: idlePost, pause: pauseNext,
    managed: { ...ms, strategyNonce: noncePost, deployedValue: deployedPost, navAnchorNum, navAnchorDen },
  };
  let nextStateVal = terms.underlyingCip113 === null
    ? addAssetToValue(p.stateUtxo.value, terms.underlying, p.harvestedAssets)
    : p.stateUtxo.value;
  nextStateVal = applyStateReceiptDelta(
    nextStateVal,
    p.stateReceiptDelta,
    config.vaultId,
    terms.underlying,
    "preserved",
    "Managed.Harvest",
  );

  const withdrawals: PlannedWithdrawal[] = [
    { credential: { type: "Script", hash: p.adapterHash }, lovelace: 0n, redeemer: p.adapterRedeemer ?? pdConstr(0, []) },
  ];
  const refInputs: (OutputReference | undefined)[] = [p.adapterRefScript];
  if (p.stakingRewardWithdrawal) {
    if (p.stakingRewardWithdrawal.lovelace < 0n) throw new Error("Managed.Harvest stakingRewardWithdrawal.lovelace < 0");
    const wdCred = p.stakingRewardWithdrawal.credential;
    if (wdCred.type === "VerificationKey" && p.stakingRewardWithdrawal.redeemer != null) {
      throw new Error(
        "Managed.Harvest stakingRewardWithdrawal: VerificationKey credential must not specify a redeemer",
      );
    }
    const wdRedeemer =
      wdCred.type === "Script" ? (p.stakingRewardWithdrawal.redeemer ?? pdConstr(0, [])) : null;
    addWithdrawalDedup(withdrawals, {
      credential: wdCred,
      lovelace: p.stakingRewardWithdrawal.lovelace,
      redeemer: wdRedeemer,
    });
    if (p.stakingRewardWithdrawal.refScript) refInputs.push(p.stakingRewardWithdrawal.refScript);
  }

  return finalizeManagedPlan({
    intent: "Managed.Harvest", p, managedLogic, nextState, nextStateVal,
    action: { kind: "Harvest", adapterHash: p.adapterHash, harvestedAssets: p.harvestedAssets, isNewYield: p.isNewYield },
    withdrawals, refInputs, underlyingDelta: p.harvestedAssets, allowZeroDeltaCompanion: true, txLower, txUpper,
  });
}

export function buildRebalanceTx(p: RebalanceTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { mp, managedLogic, ms, txLower, txUpper, pauseNext } = initStrategyOp(p, "Managed.Rebalance", ["Healthy"]);

  const closedSlotId = p.closedSlotId ?? null;
  const newSlot = p.newSlot ?? null;
  const withdrawals: PlannedWithdrawal[] = [
    { credential: { type: "Script", hash: p.adapterHash }, lovelace: 0n, redeemer: p.adapterRedeemer ?? pdConstr(0, []) },
  ];
  const refInputs: (OutputReference | undefined)[] = [p.adapterRefScript];
  if (newSlot !== null && !hexEq(newSlot.adapterHash, p.adapterHash)) {
    assertAllowedAdapter(mp, newSlot.adapterHash, "Managed.Rebalance destination");
    addWithdrawalDedup(withdrawals, {
      credential: { type: "Script", hash: newSlot.adapterHash },
      lovelace: 0n,
      redeemer: p.destAdapterRedeemer ?? pdConstr(0, []),
    });
    refInputs.push(p.destAdapterRefScript);
  }

  let nextSlots = [...ms.positionSlots];
  if (closedSlotId !== null) {
    const idx = nextSlots.findIndex((s) => hexEq(s.slotId, closedSlotId));
    if (idx < 0) throw new Error(`Managed.Rebalance closedSlotId ${closedSlotId} not found`);
    if (!hexEq(nextSlots[idx]!.adapterHash, p.adapterHash)) throw new Error("Managed.Rebalance closedSlot.adapterHash mismatch");
    nextSlots = nextSlots.filter((_, i) => i !== idx);
  }
  if (newSlot !== null) {
    if (nextSlots.some((s) => hexEq(s.slotId, newSlot.slotId))) throw new Error("Managed.Rebalance duplicate slotId");
    assertSlotDeadline(newSlot, txUpper, "Managed.Rebalance");
    if (nextSlots.length >= MAX_POSITION_SLOTS) throw new Error("Managed.Rebalance exceeds max 16 slots");
    nextSlots.push(newSlot);
  }

  const noncePost = ms.strategyNonce + 1n;
  if (!validUQty(noncePost)) throw new Error("Managed.Rebalance strategyNonce overflow");
  const nextState: StateDatum = {
    ...state, sequence: state.sequence + 1n, pause: pauseNext,
    managed: { ...ms, strategyNonce: noncePost, positionSlots: nextSlots },
  };
  const nextStateVal = applyStateReceiptDelta(
    p.stateUtxo.value,
    p.stateReceiptDelta,
    config.vaultId,
    terms.underlying,
    "arbitrary",
    "Managed.Rebalance",
  );

  return finalizeManagedPlan({
    intent: "Managed.Rebalance", p, managedLogic, nextState, nextStateVal,
    action: { kind: "Rebalance", adapterHash: p.adapterHash, closedSlotId, newSlot },
    withdrawals, refInputs, underlyingDelta: 0n, allowZeroDeltaCompanion: true, txLower, txUpper,
  });
}

// ----------------------------------------------------------------------------
// 5. CheckpointNAV (`ManagedAction::CheckpointNAV`, Tag 4)
// ----------------------------------------------------------------------------

export function buildCheckpointNavTx(p: CheckpointNavTxParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  const { mp, managedLogic, ms } = requireManagedCtx(config, state, "Managed.CheckpointNAV");
  const snapped = snapTxValidity(p.txLower, p.txUpper, p.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;
  if (txLower >= txUpper || !validPosixMs(txLower) || !validPosixMs(txUpper)) {
    throw new Error("Managed.CheckpointNAV requires finite validity window [txLower, txUpper)");
  }
  const { pauseNext } = evalPause(state.pause, txLower);

  const withdrawals: PlannedWithdrawal[] = [];
  const refInputs: (OutputReference | undefined)[] = [];
  const nav = resolvePortfolioNavFromValuation({
    valuation: p.valuation, vaultId: config.vaultId, underlying: terms.underlying,
    idleAssets: state.idleAssets, stateInputRef: p.stateUtxo.ref, strategyNonce: ms.strategyNonce,
    valuationValidator: mp.valuationValidator, maxValuationAgeMs: mp.maxValuationAgeMs,
    txLower, txUpper, withdrawals, refInputs, valuationValidatorRef: p.globalRefs?.valuationValidator, epoch: state.epoch, allowEpochAttested: true,
  });

  const e0 = nav.eTotal;
  const deployedNext = nav.basis.kind === "OnChainSnapshot" ? nav.grossAssets - state.idleAssets : nav.grossAssets;
  if (!validSQty(deployedNext)) throw new Error("Managed.CheckpointNAV deployedValue out of SQty range");
  const liabilitiesNext = nav.totalLiabilities;
  const eHold0 = e0 - owedFeesOf(state.fees);
  const s0 = state.economicSupply;

  const isInsolvent = eHold0 <= 0n && s0 > 0n;
  const cbBreach =
    !isInsolvent && s0 > 0n &&
    !navWithinCircuitBreaker(eHold0, s0, terms.virtualAssets, terms.virtualShares, ms.navAnchorNum, ms.navAnchorDen, mp.maxNavDeviationBps);
  const adminSatisfied =
    p.adminAuthorized ??
    isRoleWitnessSatisfied(config.governance.admin, p.auth, p.signers, p.extraInputs);
  const managerSatisfied = isRoleWitnessSatisfied(
    config.governance.manager,
    p.auth,
    p.signers,
    p.extraInputs,
  );
  const is100PctCashProfit =
    deployedNext === 0n && liabilitiesNext === 0n && e0 === state.idleAssets &&
    (eHold0 + terms.virtualAssets) * ms.navAnchorDen > (s0 + terms.virtualShares) * ms.navAnchorNum;
  const cbExempt = adminSatisfied || is100PctCashProfit;

  let nextHealth: HealthState = state.health;
  let nextFees: FeeState | null = state.fees;
  let idlePost = state.idleAssets;
  let supplyPost = s0;
  let deployedPost = deployedNext;
  let liabilitiesPost = liabilitiesNext;
  let navAnchorNumNext = ms.navAnchorNum;
  let navAnchorDenNext = ms.navAnchorDen;
  let feeClaimMode: FeeClaimMode | null = null;
  let mintDelta = 0n;
  const fixedExtraOutputs: PlannedOutput[] = [];

  if (isInsolvent) {
    if (p.feeClaim != null) throw new Error("Managed.CheckpointNAV feeClaim must be null on insolvency");
    nextHealth = state.health.kind === "Closing"
      ? { kind: "Closing", closeAfter: state.health.closeAfter, insolvent: true }
      : { kind: "Insolvent" };
    if (healthEquals(nextHealth, state.health) && !adminSatisfied && !managerSatisfied) {
      throw new Error(
        "Managed.CheckpointNAV non-downgrade checkpoint requires admin or manager authorization",
      );
    }
    nextFees = state.fees !== null ? { ...state.fees, owedFees: 0n, feeMgmtRem: 0n } : null;
  } else if (cbBreach && !cbExempt && state.health.kind === "Healthy") {
    if (p.feeClaim != null) throw new Error("Managed.CheckpointNAV feeClaim must be null on circuit-breaker trip");
    nextHealth = { kind: "Impaired" };
    deployedPost = ms.deployedValue;
    liabilitiesPost = ms.liabilities;
  } else {
    if (cbBreach && !cbExempt) {
      throw new Error(
        "Managed.CheckpointNAV NAV breaches circuit breaker without admin authorization or 100%-cash profit exemption",
      );
    }
    if (!adminSatisfied && !managerSatisfied) {
      throw new Error(
        "Managed.CheckpointNAV non-downgrade checkpoint requires admin or manager authorization",
      );
    }
    if (terms.fees.managementBps > 0n && txUpper - txLower > terms.maxTxValidityMs) {
      throw new Error("Managed.CheckpointNAV validity window exceeds maxTxValidityMs");
    }
    const acc = accrueFees(e0, s0, terms.virtualAssets, terms.virtualShares, nextHealth, terms.fees, state.fees, txLower);
    let eHoldPost = acc.ePre;
    nextFees = acc.feesPre;

    if (p.feeClaim != null) {
      if (p.feeClaim.feeOutputLovelace !== undefined && p.feeClaim.feeOutputLovelace <= 0n) {
        throw new Error(
          `Managed.CheckpointNAV feeClaim.feeOutputLovelace (${p.feeClaim.feeOutputLovelace}) must be > 0`,
        );
      }
      if (nextFees === null) throw new Error("Managed.CheckpointNAV feeClaim requires StateDatum.fees != null");
      const tagDatum = encodeOutputReference(p.stateUtxo.ref);
      const feeAddr = resolveFeeOutputAddress(
        terms.fees.feeRecipient, p.feeClaim.mode === "ClaimFeeShares",
        terms.underlyingCip113, terms.shareProfile, config.vaultId,
      );
      if (p.feeClaim.mode === "ClaimUnderlying") {
        if (
          state.health.kind === "Insolvent" ||
          (state.health.kind === "Closing" && state.health.insolvent)
        ) {
          throw new Error(
            "Managed.CheckpointNAV ClaimUnderlying forbidden when vault is Insolvent or Closing(insolvent: true)",
          );
        }
        const maxClaim = nextFees.owedFees < state.idleAssets ? nextFees.owedFees : state.idleAssets;
        if (p.feeClaim.amount < 1n || p.feeClaim.amount > maxClaim) {
          throw new Error(`Managed.CheckpointNAV ClaimUnderlying amount (${p.feeClaim.amount}) must be in [1, ${maxClaim}]`);
        }
        idlePost = state.idleAssets - p.feeClaim.amount;
        nextFees = { ...nextFees, owedFees: nextFees.owedFees - p.feeClaim.amount };
        feeClaimMode = { kind: "ClaimUnderlying", amount: p.feeClaim.amount, feeOutput: 1 };
        const minAda = p.feeClaim.feeOutputLovelace ?? 1_500_000n;
        const feeVal = terms.underlying.kind === "Ada"
          ? mkValue(p.feeClaim.amount > minAda ? p.feeClaim.amount : minAda)
          : addAssetToValue(mkValue(p.feeClaim.feeOutputLovelace ?? 2_000_000n), terms.underlying, p.feeClaim.amount);
        fixedExtraOutputs.push({ address: feeAddr, value: feeVal, datum: tagDatum, referenceScriptHash: null });
      } else {
        if (state.health.kind !== "Healthy") throw new Error("Managed.CheckpointNAV ClaimFeeShares requires Healthy state");
        const claimRes = calcClaimFeeShares(
          e0, s0, terms.virtualAssets, terms.virtualShares, nextFees.owedFees, p.feeClaim.amount, nextFees,
        );
        supplyPost = claimRes.supplyNext;
        nextFees = claimRes.feesPost ?? null;
        eHoldPost = claimRes.eHoldNext;
        mintDelta = claimRes.feeShares;
        feeClaimMode = { kind: "ClaimFeeShares", amount: p.feeClaim.amount, feeOutput: 1 };
        const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
        fixedExtraOutputs.push({
          address: feeAddr,
          value: addAssetToValue(mkValue(p.feeClaim.feeOutputLovelace ?? 2_000_000n), shareAsset, claimRes.feeShares),
          datum: tagDatum,
          referenceScriptHash: null,
        });
      }
    }

    if (eHoldPost > 0n || (eHoldPost === 0n && supplyPost === 0n)) {
      const nNum = eHoldPost + terms.virtualAssets;
      const nDen = supplyPost + terms.virtualShares;
      if (!validUQtyPos(nNum) || !validUQtyPos(nDen)) throw new Error("Managed.CheckpointNAV navAnchor overflow");
      navAnchorNumNext = nNum;
      navAnchorDenNext = nDen;
    }
  }

  const nextState: StateDatum = {
    ...state, sequence: state.sequence + 1n, idleAssets: idlePost, economicSupply: supplyPost,
    health: nextHealth, pause: pauseNext, fees: nextFees,
    managed: { ...ms, deployedValue: deployedPost, liabilities: liabilitiesPost, navAnchorNum: navAnchorNumNext, navAnchorDen: navAnchorDenNext },
  };
  const idleDelta = idlePost - state.idleAssets;
  const nextStateVal = terms.underlyingCip113 === null && idleDelta !== 0n
    ? addAssetToValue(p.stateUtxo.value, terms.underlying, idleDelta)
    : p.stateUtxo.value;

  const mints: PlannedMint[] = [];
  wireShareSupplyDelta({
    vaultId: config.vaultId, shareProfile: terms.shareProfile, stateInputRef: p.stateUtxo.ref,
    delta: mintDelta, mints, withdrawals, refInputs, vaultMintRef: p.globalRefs?.vaultMint, cip113: p.cip113,
  });

  return finalizeManagedPlan({
    intent: "Managed.CheckpointNAV", p, managedLogic, nextState, nextStateVal,
    action: { kind: "CheckpointNAV", feeClaim: feeClaimMode },
    fixedExtraOutputs, mints, withdrawals, refInputs,
    underlyingDelta: idleDelta, allowZeroDeltaCompanion: false, txLower, txUpper,
  });
}
