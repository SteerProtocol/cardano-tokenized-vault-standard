// Complete CVS-WIRE-3 Transaction Plan Builders (Full Validator Coverage):
// - Genesis (InitializeVault + CIP-68 + CIP-113 companion custody + optional Factory & CIP-113 issuance)
// - Sync ERC-4626 (Deposit, Mint, Withdraw, Redeem — ZERO fee_output on user txs!)
// - Async ERC-7540 (SubmitRequest, CancelRequest, ExpiryRefund, RecoverRequestEscrow, SettleBatch, DeliverClaims)
// - Admin & Lifecycle (CollectFees Cash/Shares, TopUpReserve, SetPause, SetHealth, InsolventWipeoutRedeem,
//   Recapitalize, ProposeUpdate, ExecuteUpdate, CancelUpdate, FinalizeClose, UpdateMetadata)
// - Factory & Registry (InitRegistry, UpdateRegistry)
// Browser/Edge-safe: zero Node built-ins.

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_BATCH_HARD_CAP,
  MAX_CLAIMS_PER_TX,
  MAX_METADATA_URI_BYTES,
  MAX_TEMPLATES,
  MAX_VALUATION_CLAIMS,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  PAUSE_ASYNC_REQUEST,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  accrueFees,
  blake2b224Hex,
  calcClaimFeeShares,
  calcWipeoutRedeem,
  compareOutRef,
  concatBytes,
  encodePlutusDataHex,
  evalPause,
  hexToBytes,
  initialEpochState,
  navWithinCircuitBreaker,
  owedFeesOf,
  pdConstr,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  ratchetHwmOnReentry,
  utf8ToBytes,
  validPosixMs,
  validSQty,
  validUQty,
  validUQtyPos,
  type AccountingProfile,
  type Address,
  type ApprovedTemplate,
  type Asset,
  type Cip113ProtocolRef,
  type ConfigDatum,
  type DeliveryMode,
  type EpochState,
  type FeeClaimMode,
  type FeeState,
  type GovernanceConfig,
  type Hash28,
  type HealthState,
  type HexString,
  type ManagedState,
  type ModuleSet,
  type NavBasis,
  type OutputReference,
  type PauseState,
  type PendingConfigUpdate,
  type PlutusData,
  type RegistryDatum,
  type RequestBody,
  type RequestDatum,
  type RequestKind,
  type RoleAuth,
  type ShareTokenProfile,
  type StakeCredential,
  type StateDatum,
  type ValuationEnvelope,
  type VaultTerms,
} from "@cvs/core";
import {
  decodeCip68MetadataDatum,
  encodeAdminLogicRedeemer,
  encodeBatchLogicRedeemer,
  encodeCip68MetadataDatum,
  encodeClaimDatum,
  encodeClaimEscrowDatum,
  encodeClaimLogicRedeemer,
  encodeConfigAction,
  encodeConfigDatum,
  encodeFactoryMintRedeemer,
  encodeGuardRedeemer,
  encodeInitVaultRedeemer,
  encodeLifecycleLogicRedeemer,
  encodeMetadataAction,
  encodeOutputReference,
  encodeRegistryDatum,
  encodeRegistrySpendRedeemer,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeRequestWithdrawRedeemer,
  encodeStateDatum,
  encodeSyncLogicRedeemer,
  encodeValuationEnvelope,
  encodeVaultMintRedeemer,
  encodeVaultPublishRedeemer,
  encodeVaultWithdrawRedeemer,
  type Cip68VaultMetadata,
  type SettleEntry,
  type SyncOp,
} from "@cvs/schemas";
import {
  addAssetToValue,
  assetKey,
  mergeValues,
  mkValue,
  type GlobalReferenceScripts,
  type PlannedCertificate,
  type PlannedMint,
  type PlannedOutput,
  type PlannedWithdrawal,
  type SpendRedeemerEntry,
  type TxPlan,
  type Utxo,
  type Value,
} from "./adapter.ts";
import {
  encodeConwayTransaction,
  encodeConwayTxOutputsCbor,
  posixMsToSlot,
  slotToPosixMs,
  snapValidityRangeToSlots,
  type CardanoNetworkId,
  type SlotConfig,
} from "./conway-cbor.ts";
import {
  addressesEqual,
  cip113IssuanceLogicRedeemer,
  cip113IssuanceRedeemer,
  claimEscrowAddress,
  companionCustodyAddress,
  hexEq,
  plBaseSpendRedeemer,
  plGlobalTransferRedeemer,
  refNftNameOf,
  requestEscrowAddress,
  resolveFeeOutputAddress,
  shareAssetOf,
  transferValidatorRedeemer,
  validPlbAddress,
  type Cip113AssetContext,
  type Cip113TokenProof,
  type Cip113TxContext,
} from "./cip113.ts";
import { validModuleSet, validRoleAuth, validatePresetConfig } from "./presets.ts";
import { buildEpochSettleBatchTx } from "./builders/epoch-batch.ts";

// ----------------------------------------------------------------------------
// Shared Builder Infrastructure (`RoleAuthWitness`, `ValuationTxInput`, CIP-113, Slot Snapping)
// ----------------------------------------------------------------------------

const MIN_CIP113_ESCROWED_CLAIM_ADA = 1_600_000n;
const MIN_CIP113_CLAIM_ESCROW_ADA = 1_800_000n;

export function emptyPlanBase(intent: string): TxPlan {
  return {
    intent,
    inputs: [],
    referenceInputs: [],
    outputs: [],
    mints: [],
    withdrawals: [],
    spendRedeemers: [],
    requiredSigners: [],
    certificates: [],
    validityRange: { validFrom: null, validTo: null },
    auxiliaryData: null,
    collateralInputs: [],
    collateralReturn: null,
    totalCollateral: null,
    feeLovelace: 0n,
    votingProcedures: [],
    proposalProcedures: [],
    donationLovelace: 0n,
  };
}

export function expectedStateAddress(cfg: ConfigDatum): Address {
  return {
    paymentCredential: { type: "Script", hash: cfg.modules.stateGuard },
    stakeCredential: cfg.terms.stakeRef,
  };
}

export function outRefKey(ref: OutputReference): string {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
}

export function collectRefInputs(refs: (OutputReference | undefined)[]): OutputReference[] {
  const out: OutputReference[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    if (!r) continue;
    const key = outRefKey(r);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

export function addInputDedup(inputs: Utxo[], utxo: Utxo): void {
  const key = outRefKey(utxo.ref);
  if (!inputs.some((u) => outRefKey(u.ref) === key)) {
    inputs.push(utxo);
  }
}

function plutusDataEqual(a: PlutusData | null, b: PlutusData | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return encodePlutusDataHex(a) === encodePlutusDataHex(b);
}

export function addSpendRedeemerDedup(
  spendRedeemers: SpendRedeemerEntry[],
  entry: SpendRedeemerEntry,
): void {
  const key = outRefKey(entry.inputRef);
  const existing = spendRedeemers.find((e) => outRefKey(e.inputRef) === key);
  if (!existing) {
    spendRedeemers.push(entry);
    return;
  }
  if (!plutusDataEqual(existing.redeemer, entry.redeemer)) {
    throw new Error(`Conflicting spend redeemer for input ${key}`);
  }
}

export function addWithdrawalDedup(
  withdrawals: PlannedWithdrawal[],
  entry: PlannedWithdrawal,
): void {
  const existing = withdrawals.find(
    (w) =>
      w.credential.type === entry.credential.type &&
      hexEq(w.credential.hash, entry.credential.hash),
  );
  if (!existing) {
    withdrawals.push(entry);
    return;
  }
  if (existing.lovelace !== entry.lovelace) {
    throw new Error(
      `Conflicting withdrawal lovelace for ${entry.credential.type}(${entry.credential.hash}): ${existing.lovelace} !== ${entry.lovelace}`,
    );
  }
  if (!plutusDataEqual(existing.redeemer, entry.redeemer)) {
    throw new Error(
      `Conflicting withdrawal redeemer for ${entry.credential.type}(${entry.credential.hash})`,
    );
  }
}

function addSignerDedup(signers: Hash28[], vkh: Hash28): void {
  if (!signers.some((s) => hexEq(s, vkh))) {
    signers.push(vkh);
  }
}

function assetsEqual(a: Asset, b: Asset): boolean {
  if (a.kind === "Ada" && b.kind === "Ada") return true;
  if (a.kind === "NativeAsset" && b.kind === "NativeAsset") {
    return hexEq(a.policy, b.policy) && hexEq(a.name, b.name);
  }
  return false;
}

function cip113RefEqual(
  a: Cip113ProtocolRef | null,
  b: Cip113ProtocolRef | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    hexEq(a.programmableLogicBase, b.programmableLogicBase) &&
    hexEq(a.programmableLogicGlobal, b.programmableLogicGlobal) &&
    hexEq(a.protocolParamsPolicy, b.protocolParamsPolicy) &&
    hexEq(a.registryPolicy, b.registryPolicy)
  );
}

function shareProfileEqual(a: ShareTokenProfile, b: ShareTokenProfile): boolean {
  if (a.kind !== b.kind || !hexEq(a.label, b.label)) return false;
  if (a.kind === "Cip68Default" && b.kind === "Cip68Default") return true;
  if (a.kind === "Cip113Programmable" && b.kind === "Cip113Programmable") {
    const tpEq =
      (a.thirdPartyValidator === null && b.thirdPartyValidator === null) ||
      (a.thirdPartyValidator !== null &&
        b.thirdPartyValidator !== null &&
        hexEq(a.thirdPartyValidator, b.thirdPartyValidator));
    return (
      hexEq(a.sharePolicy, b.sharePolicy) &&
      cip113RefEqual(a.protocol, b.protocol) &&
      hexEq(a.issuanceLogic, b.issuanceLogic) &&
      hexEq(a.transferValidator, b.transferValidator) &&
      tpEq
    );
  }
  return false;
}

function accountingProfilesEqual(a: AccountingProfile, b: AccountingProfile): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "DirectCustody" && b.kind === "DirectCustody") return true;
  if (a.kind === "ManagedVault" && b.kind === "ManagedVault") {
    if (
      !hexEq(a.valuationValidator, b.valuationValidator) ||
      a.maxValuationAgeMs !== b.maxValuationAgeMs ||
      a.maxNavDeviationBps !== b.maxNavDeviationBps ||
      a.allowedAdapters.length !== b.allowedAdapters.length
    ) {
      return false;
    }
    for (let i = 0; i < a.allowedAdapters.length; i++) {
      if (!hexEq(a.allowedAdapters[i]!, b.allowedAdapters[i]!)) return false;
    }
    return true;
  }
  return false;
}

function immutableFieldsPreserved(
  oldTerms: VaultTerms,
  newTerms: VaultTerms,
  oldModules: ModuleSet,
  newModules: ModuleSet,
): boolean {
  const claimEq =
    (oldModules.claimScript === null && newModules.claimScript === null) ||
    (oldModules.claimScript !== null &&
      newModules.claimScript !== null &&
      hexEq(oldModules.claimScript, newModules.claimScript));
  return (
    hexEq(newTerms.networkDomain, oldTerms.networkDomain) &&
    assetsEqual(newTerms.underlying, oldTerms.underlying) &&
    cip113RefEqual(newTerms.underlyingCip113, oldTerms.underlyingCip113) &&
    shareProfileEqual(newTerms.shareProfile, oldTerms.shareProfile) &&
    newTerms.virtualShares === oldTerms.virtualShares &&
    newTerms.virtualAssets === oldTerms.virtualAssets &&
    hexEq(newModules.metadataGuard, oldModules.metadataGuard) &&
    hexEq(newModules.requestGuard, oldModules.requestGuard) &&
    claimEq
  );
}

function stateOnlyHasStateBeacon(val: Value, vaultId: Hash28, underlying: Asset): boolean {
  const stateKey = assetKey(vaultId, TOKEN_STATE_HEX).toLowerCase();
  const uKey =
    underlying.kind === "NativeAsset"
      ? assetKey(underlying.policy, underlying.name).toLowerCase()
      : null;
  let foundState = false;
  for (const [k, qty] of Object.entries(val.assets)) {
    if (qty === 0n) continue;
    const lk = k.toLowerCase();
    if (uKey !== null && lk === uKey) continue;
    if (lk === stateKey) {
      if (qty !== 1n) return false;
      foundState = true;
    } else {
      return false;
    }
  }
  return foundState;
}

function subtractBeaconFromValue(
  v: Value,
  policy: Hash28,
  nameHex: string,
  qty: bigint,
  label: string,
): Value {
  const target = assetKey(policy, nameHex).toLowerCase();
  const next: Record<string, bigint> = {};
  let found = 0n;
  for (const [k, cur] of Object.entries(v.assets)) {
    if (k.toLowerCase() === target) {
      found += cur;
    } else if (cur !== 0n) {
      next[k] = cur;
    }
  }
  if (found < qty) {
    throw new Error(`Missing required ${label} beacon (${policy}.${nameHex}) to burn`);
  }
  const rem = found - qty;
  if (rem > 0n) {
    next[assetKey(policy, nameHex)] = rem;
  }
  return { lovelace: v.lovelace, assets: next };
}

export function snapTxValidity(
  txLower: bigint | null,
  txUpper: bigint | null,
  slotConfig?: SlotConfig,
): { readonly txLower: bigint | null; readonly txUpper: bigint | null } {
  if (!slotConfig) return { txLower, txUpper };
  if (txLower !== null && txUpper !== null) {
    const snapped = snapValidityRangeToSlots(txLower, txUpper, slotConfig);
    return { txLower: snapped.validFromMs, txUpper: snapped.validToMs };
  }
  const snappedLower =
    txLower !== null ? slotToPosixMs(posixMsToSlot(txLower, slotConfig, true), slotConfig) : null;
  const snappedUpper =
    txUpper !== null ? slotToPosixMs(posixMsToSlot(txUpper, slotConfig, false), slotConfig) : null;
  return { txLower: snappedLower, txUpper: snappedUpper };
}

function utxoHasPolicy(u: Utxo, policy: Hash28): boolean {
  const prefix = `${policy.toLowerCase()}.`;
  return Object.entries(u.value.assets).some(
    ([k, qty]) => qty > 0n && k.toLowerCase().startsWith(prefix),
  );
}

/**
 * Unified witness supporting all 3 CVS-3 `RoleAuth` variants (`CVS-CORE §3`):
 * - `Key`: adds `vkh` to `requiredSigners`
 * - `WithdrawScript`: adds withdraw-zero invocation + optional redeemer/refScript/extraSigners
 * - `CapabilityNft`: spends `nftUtxo` and appends its return output at the END of `outputs`
 *   (preserving all fixed redeemer output indices!)
 */
export type RoleAuthWitness =
  | { readonly kind: "Key"; readonly vkh: Hash28 }
  | {
      readonly kind: "WithdrawScript";
      readonly scriptHash: Hash28;
      readonly redeemer?: PlutusData;
      readonly refScript?: OutputReference;
      readonly extraSigners?: readonly Hash28[];
    }
  | {
      readonly kind: "CapabilityNft";
      readonly nftUtxo: Utxo;
      readonly spendRedeemer?: PlutusData;
      readonly returnAddress?: Address;
      readonly returnDatum?: PlutusData | null;
      readonly refScript?: OutputReference;
      readonly extraSigners?: readonly Hash28[];
    };

export interface RoleAuthWitnessTarget {
  readonly inputs: Utxo[];
  readonly outputs: PlannedOutput[];
  readonly withdrawals: PlannedWithdrawal[];
  readonly spendRedeemers: SpendRedeemerEntry[];
  readonly requiredSigners: Hash28[];
  readonly refInputs: (OutputReference | undefined)[];
  readonly plbScriptHashes?: readonly Hash28[];
}

/**
 * Apply one or more `RoleAuthWitness` entries (plus optional legacy key signer hashes) to a mutable
 * transaction builder context. MUST be called AFTER all fixed-index outputs have been pushed so
 * `CapabilityNft` return outputs are appended strictly at the END of `outputs`.
 *
 * @param legacySigners - @deprecated Pass `{ kind: "Key", vkh }` entries via `auth` instead.
 */
export function applyRoleAuthWitness(
  target: RoleAuthWitnessTarget,
  auth?: RoleAuthWitness | readonly RoleAuthWitness[],
  legacySigners?: readonly (Hash28 | undefined)[],
): void {
  const witnesses: RoleAuthWitness[] = [];
  if (auth !== undefined) {
    if (Array.isArray(auth)) {
      witnesses.push(...auth);
    } else {
      witnesses.push(auth as RoleAuthWitness);
    }
  }
  if (legacySigners !== undefined) {
    for (const s of legacySigners) {
      if (s !== undefined) {
        witnesses.push({ kind: "Key", vkh: s });
      }
    }
  }

  const seenCapNfts = new Map<
    string,
    {
      readonly returnAddress: Address;
      readonly returnDatum: PlutusData | null;
      readonly spendRedeemer: PlutusData | undefined;
    }
  >();

  for (const w of witnesses) {
    switch (w.kind) {
      case "Key":
        addSignerDedup(target.requiredSigners, w.vkh);
        break;
      case "WithdrawScript":
        addWithdrawalDedup(target.withdrawals, {
          credential: { type: "Script", hash: w.scriptHash },
          lovelace: 0n,
          redeemer: w.redeemer ?? pdConstr(0, []),
        });
        if (w.refScript) target.refInputs.push(w.refScript);
        if (w.extraSigners) {
          for (const s of w.extraSigners) addSignerDedup(target.requiredSigners, s);
        }
        break;
      case "CapabilityNft": {
        const refKey = outRefKey(w.nftUtxo.ref);
        const payCred = w.nftUtxo.address.paymentCredential;
        if (payCred.type === "VerificationKey" && w.spendRedeemer !== undefined) {
          throw new Error(
            `CapabilityNft UTxO ${refKey} has VerificationKey payment credential and must not specify spendRedeemer`,
          );
        }
        if (payCred.type === "Script" && w.spendRedeemer === undefined) {
          const handledByPlb = (target.plbScriptHashes ?? []).some((h) => hexEq(h, payCred.hash));
          if (!handledByPlb) {
            throw new Error(
              `Script-locked CapabilityNft UTxO ${refKey} requires spendRedeemer (unless handled by a CIP-113 PLB protocol)`,
            );
          }
        }

        const effectiveReturnAddr = w.returnAddress ?? w.nftUtxo.address;
        const effectiveReturnDatum = w.returnDatum !== undefined ? w.returnDatum : w.nftUtxo.datum;

        const prevCap = seenCapNfts.get(refKey);
        if (prevCap !== undefined) {
          const sameRedeemer =
            (prevCap.spendRedeemer === undefined && w.spendRedeemer === undefined) ||
            (prevCap.spendRedeemer !== undefined &&
              w.spendRedeemer !== undefined &&
              plutusDataEqual(prevCap.spendRedeemer, w.spendRedeemer));
          if (
            !addressesEqual(prevCap.returnAddress, effectiveReturnAddr) ||
            !plutusDataEqual(prevCap.returnDatum, effectiveReturnDatum) ||
            !sameRedeemer
          ) {
            throw new Error(`Conflicting duplicate CapabilityNft witness for UTxO ${refKey}`);
          }
          // Identical CapabilityNft witness repeated: skip duplicate input & return output
          if (w.refScript) target.refInputs.push(w.refScript);
          if (w.extraSigners) {
            for (const s of w.extraSigners) addSignerDedup(target.requiredSigners, s);
          }
          break;
        }

        if (target.inputs.some((u) => outRefKey(u.ref) === refKey)) {
          throw new Error(
            `CapabilityNft witness UTxO ${refKey} collides with an existing non-auth transaction input`,
          );
        }

        seenCapNfts.set(refKey, {
          returnAddress: effectiveReturnAddr,
          returnDatum: effectiveReturnDatum,
          spendRedeemer: w.spendRedeemer,
        });

        target.inputs.push(w.nftUtxo);
        if (w.spendRedeemer !== undefined) {
          addSpendRedeemerDedup(target.spendRedeemers, {
            inputRef: w.nftUtxo.ref,
            redeemer: w.spendRedeemer,
          });
        }
        target.outputs.push({
          address: effectiveReturnAddr,
          value: w.nftUtxo.value,
          datum: effectiveReturnDatum,
          referenceScriptHash: null,
        });
        if (w.refScript) target.refInputs.push(w.refScript);
        if (w.extraSigners) {
          for (const s of w.extraSigners) addSignerDedup(target.requiredSigners, s);
        }
        break;
      }
    }
  }
}

/**
 * Unified Valuation v1 transaction input (`CVS-MANAGED §3`, `lib/cvs/valuation.ak`).
 */
export interface ValuationTxInput {
  readonly envelope: ValuationEnvelope;
  readonly refScript?: OutputReference;
  readonly oracleRefs?: readonly OutputReference[];
}

export interface ResolvedPortfolioNav {
  readonly eTotal: bigint;
  readonly grossAssets: bigint;
  readonly totalLiabilities: bigint;
  readonly netEquity: bigint;
  readonly basis: NavBasis;
}

/**
 * Validate and resolve a Mode 1 (`OnChainSnapshot`), Mode 2 (`StrategyNonceExternal`), or
 * (when `allowEpochAttested: true`) Mode 3 (`EpochAttested`) `PortfolioNAV` claim from
 * `ValuationTxInput` (mirrors `lib/cvs/valuation.ak::resolve_portfolio_nav` 1-to-1)
 * and wire `Withdraw(Script(valuationValidator)) = 0` + reference inputs.
 */
export function resolvePortfolioNavFromValuation(params: {
  readonly valuation: ValuationTxInput;
  readonly vaultId: Hash28;
  readonly underlying: Asset;
  readonly idleAssets: bigint;
  readonly stateInputRef: OutputReference;
  readonly strategyNonce: bigint;
  readonly valuationValidator: Hash28;
  readonly maxValuationAgeMs: bigint;
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly withdrawals: PlannedWithdrawal[];
  readonly refInputs: (OutputReference | undefined)[];
  readonly valuationValidatorRef?: OutputReference;
  readonly epoch?: EpochState | null;
  readonly allowEpochAttested?: boolean;
}): ResolvedPortfolioNav {
  const { valuation, txLower, txUpper } = params;
  const env = valuation.envelope;
  if (!hexEq(env.magic, CVS_MAGIC_HEX) || env.wireVersion !== CVS_WIRE_VERSION) {
    throw new Error("ValuationEnvelope has invalid CVS magic or wireVersion");
  }
  if (env.claims.length < 1 || env.claims.length > MAX_VALUATION_CLAIMS) {
    throw new Error(`ValuationEnvelope claims length must be 1..${MAX_VALUATION_CLAIMS}`);
  }
  if (txLower >= txUpper) {
    throw new Error(`Invalid finite validity window for valuation: ${txLower} >= ${txUpper}`);
  }

  const matched = env.claims.filter(
    (c): c is Extract<ValuationEnvelope["claims"][number], { readonly kind: "PortfolioNAV" }> =>
      c.kind === "PortfolioNAV" &&
      hexEq(c.vaultId, params.vaultId) &&
      assetsEqual(c.denomAsset, params.underlying),
  );
  if (matched.length !== 1) {
    throw new Error(
      `Expected unique matching PortfolioNAV claim for vault ${params.vaultId}, found ${matched.length}`,
    );
  }
  const claim = matched[0]!;

  if (claim.validity.validFrom > txLower || txUpper > claim.validity.validTo) {
    throw new Error(
      `Valuation validity window [${claim.validity.validFrom}, ${claim.validity.validTo}] does not cover tx [${txLower}, ${txUpper}]`,
    );
  }
  if (claim.validity.validTo - claim.validity.validFrom > params.maxValuationAgeMs) {
    throw new Error(
      `Valuation validity age exceeds maxValuationAgeMs (${params.maxValuationAgeMs})`,
    );
  }
  if (!validUQty(claim.grossAssets)) {
    throw new Error("PortfolioNAV.grossAssets out of UQty range");
  }
  if (!validUQty(claim.totalLiabilities)) {
    throw new Error("PortfolioNAV.totalLiabilities out of UQty range");
  }
  if (!validSQty(claim.netEquity)) {
    throw new Error("PortfolioNAV.netEquity out of SQty range");
  }
  if (claim.netEquity !== claim.grossAssets - claim.totalLiabilities) {
    throw new Error("PortfolioNAV.netEquity !== grossAssets - totalLiabilities");
  }

  let eTotal: bigint;
  switch (claim.basis.kind) {
    case "OnChainSnapshot":
      if (compareOutRef(claim.basis.stateRef, params.stateInputRef) !== 0) {
        throw new Error("OnChainSnapshot PortfolioNAV stateRef does not match stateInputRef");
      }
      eTotal = claim.netEquity;
      break;
    case "StrategyNonceExternal":
      if (claim.basis.strategyNonce !== params.strategyNonce) {
        throw new Error(
          `StrategyNonceExternal mismatch: expected ${params.strategyNonce}, got ${claim.basis.strategyNonce}`,
        );
      }
      eTotal = params.idleAssets + claim.netEquity;
      break;
    case "EpochAttested": {
      if (!params.allowEpochAttested) {
        throw new Error("Mode 3 EpochAttested NAV is reserved for LockEpochReady");
      }
      const ep = params.epoch ?? null;
      if (ep === null || (ep.phase !== "EpochSealed" && ep.phase !== "EpochRealizing")) {
        throw new Error(
          "Mode 3 EpochAttested NAV requires state.epoch phase in {EpochSealed, EpochRealizing}",
        );
      }
      if (ep.sealedSequence === null) {
        throw new Error("Mode 3 EpochAttested NAV requires epoch.sealedSequence != null");
      }
      if (claim.basis.epochId !== ep.epochId) {
        throw new Error(
          `EpochAttested epochId mismatch: expected ${ep.epochId}, got ${claim.basis.epochId}`,
        );
      }
      if (claim.basis.sealedSeq !== ep.sealedSequence) {
        throw new Error(
          `EpochAttested sealedSeq mismatch: expected ${ep.sealedSequence}, got ${claim.basis.sealedSeq}`,
        );
      }
      if (claim.basis.strategyNonce !== params.strategyNonce) {
        throw new Error(
          `EpochAttested strategyNonce mismatch: expected ${params.strategyNonce}, got ${claim.basis.strategyNonce}`,
        );
      }
      eTotal = params.idleAssets + claim.netEquity;
      break;
    }
  }

  addWithdrawalDedup(params.withdrawals, {
    credential: { type: "Script", hash: params.valuationValidator },
    lovelace: 0n,
    redeemer: encodeValuationEnvelope(env),
  });
  const effectiveValRef = valuation.refScript ?? params.valuationValidatorRef;
  if (effectiveValRef) params.refInputs.push(effectiveValRef);
  if (valuation.oracleRefs) {
    for (const r of valuation.oracleRefs) params.refInputs.push(r);
  }

  return {
    eTotal,
    grossAssets: claim.grossAssets,
    totalLiabilities: claim.totalLiabilities,
    netEquity: claim.netEquity,
    basis: claim.basis,
  };
}

interface Cip113WiringSpec {
  readonly inputs: readonly Utxo[];
  readonly spendRedeemers: SpendRedeemerEntry[];
  readonly withdrawals: PlannedWithdrawal[];
  readonly refInputs: (OutputReference | undefined)[];
  readonly globalRefs?: GlobalReferenceScripts;
  readonly underlyingCip113?: Cip113ProtocolRef | null;
  readonly underlyingPolicy?: Hash28 | null;
  readonly shareProfile?: ShareTokenProfile | null;
  readonly mintedOrBurnedShares?: boolean;
  readonly cip113?: Cip113TxContext;
  readonly extraPlbInputs?: readonly Utxo[];
  readonly extraProtocols?: readonly (Cip113AssetContext & { readonly protocol: Cip113ProtocolRef })[];
}

/**
 * Unified CIP-113 programmable token wiring across ALL builders:
 * 1. Attaches `plBaseSpendRedeemer()` (`Constr 0 []`) to EVERY spent input whose `paymentCredential == Script(plBase)` (case-insensitive).
 * 2. Deduplicates `Withdraw(Script(plGlobal)) = 0` (`plGlobalTransferRedeemer(...)`, NEVER `null`!)
 *    and `Withdraw(Script(transferValidator)) = 0` (`transferValidatorRedeemer(...)`) whenever ANY PLB input is spent
 *    (covering BOTH underlying AND share CIP-113 protocols, ADA-underlying + CIP-113-share exits, and zero-`idleDelta` netted batches).
 * 3. Collects all CIP-113 reference inputs (`plBase`, `plGlobal`, `protocolParams`, `registryNode`, `transferValidator`,
 *    `issuanceMint`, `issuanceLogic`, falling back to `globalRefs.cip113*`).
 */
export function wireCip113PlbSpend(spec: Cip113WiringSpec): void {
  interface ProtoEntry {
    readonly protocol: Cip113ProtocolRef;
    readonly assetPolicy: Hash28 | null;
    readonly defaultTransferValidator?: Hash28;
    readonly ctx?: Cip113AssetContext;
  }

  const entries: ProtoEntry[] = [];
  if (spec.underlyingCip113) {
    entries.push({
      protocol: spec.underlyingCip113,
      assetPolicy: spec.underlyingPolicy ?? null,
      ctx: spec.cip113?.underlying,
    });
  }
  if (spec.shareProfile?.kind === "Cip113Programmable") {
    entries.push({
      protocol: spec.shareProfile.protocol,
      assetPolicy: spec.shareProfile.sharePolicy,
      defaultTransferValidator: spec.shareProfile.transferValidator,
      ctx: spec.cip113?.share,
    });
  }
  for (const ep of [
    ...(spec.cip113?.extraProtocols ?? []),
    ...(spec.extraProtocols ?? []),
  ]) {
    entries.push({
      protocol: ep.protocol,
      assetPolicy: null,
      ctx: ep,
    });
  }

  // Group pl_global withdrawals by lowercase hash so shared CIP-113 deployments deduplicate cleanly
  const plGlobals = new Map<
    string,
    {
      readonly hash: Hash28;
      readonly proofs: Cip113TokenProof[];
      customRedeemer?: PlutusData;
    }
  >();

  for (const entry of entries) {
    const plBase = entry.protocol.programmableLogicBase;
    const matchedInputs = spec.inputs.filter(
      (inp) =>
        inp.address.paymentCredential.type === "Script" &&
        hexEq(inp.address.paymentCredential.hash, plBase),
    );
    if (matchedInputs.length === 0) continue;

    // 1. Attach pl_base Spend redeemer to EVERY spent PLB input
    for (const inp of matchedInputs) {
      addSpendRedeemerDedup(spec.spendRedeemers, {
        inputRef: inp.ref,
        redeemer: plBaseSpendRedeemer(),
      });
    }

    // 2. Register pl_global withdrawal
    const gKey = entry.protocol.programmableLogicGlobal.toLowerCase();
    let gRec = plGlobals.get(gKey);
    if (!gRec) {
      gRec = { hash: entry.protocol.programmableLogicGlobal, proofs: [] };
      plGlobals.set(gKey, gRec);
    }

    // Gate asset-specific proofs, plGlobalRedeemer, transferValidator, and registry/validator refs
    // on whether this entry's assetPolicy actually appears in the spent PLB inputs.
    // Prevents cross-asset leakage when underlying & share share one global programmable_logic_base.
    const hasAssetInPlbInputs =
      entry.assetPolicy === null ||
      matchedInputs.some((inp) => utxoHasPolicy(inp, entry.assetPolicy!));

    let hasTransferValidator = false;
    if (hasAssetInPlbInputs) {
      if (entry.ctx?.tokenProofs) {
        gRec.proofs.push(...entry.ctx.tokenProofs);
      }
      if (entry.ctx?.plGlobalRedeemer) {
        if (gRec.customRedeemer && !plutusDataEqual(gRec.customRedeemer, entry.ctx.plGlobalRedeemer)) {
          throw new Error(
            `Conflicting plGlobalRedeemer overrides for programmable_logic_global ${gRec.hash}`,
          );
        }
        gRec.customRedeemer = entry.ctx.plGlobalRedeemer;
      }

      // 3. Transfer validator withdrawal (deduplicated)
      const tvHash = entry.ctx?.transferValidator ?? entry.defaultTransferValidator;
      if (tvHash !== undefined) {
        hasTransferValidator = true;
        addWithdrawalDedup(spec.withdrawals, {
          credential: { type: "Script", hash: tvHash },
          lovelace: 0n,
          redeemer: transferValidatorRedeemer(entry.ctx?.transferValidatorRedeemer),
        });
      }
    }

    // 4. Collect CIP-113 reference inputs for PLB spend
    spec.refInputs.push(
      entry.ctx?.plBaseRef ?? spec.globalRefs?.cip113Base,
      entry.ctx?.plGlobalRef ?? spec.globalRefs?.cip113Global,
      entry.ctx?.protocolParamsRef ?? spec.globalRefs?.cip113ProtocolParams,
    );
    if (hasAssetInPlbInputs) {
      spec.refInputs.push(entry.ctx?.registryNodeRef ?? spec.globalRefs?.cip113RegistryNode);
      if (hasTransferValidator) {
        spec.refInputs.push(entry.ctx?.transferValidatorRef);
      }
    }
  }

  for (const gRec of plGlobals.values()) {
    addWithdrawalDedup(spec.withdrawals, {
      credential: { type: "Script", hash: gRec.hash },
      lovelace: 0n,
      redeemer: gRec.customRedeemer ?? plGlobalTransferRedeemer(gRec.proofs),
    });
  }

  // Fail closed: EVERY extraPlbInputs script UTxO MUST be covered by a known Cip113ProtocolRef
  // so a PLB escrow spend can NEVER emit a pl_base Spend redeemer without withdrawing pl_global.
  if (spec.extraPlbInputs && spec.extraPlbInputs.length > 0) {
    for (const u of spec.extraPlbInputs) {
      if (u.address.paymentCredential.type !== "Script") {
        throw new Error(
          `CIP-113 PLB escrow input ${outRefKey(u.ref)} must be locked at a Script payment credential`,
        );
      }
      const plBaseHash = u.address.paymentCredential.hash;
      const covered = entries.some((e) => hexEq(e.protocol.programmableLogicBase, plBaseHash));
      if (!covered) {
        throw new Error(
          `Missing Cip113ProtocolRef for PLB escrow input ${outRefKey(u.ref)} (plBase=${plBaseHash}); ` +
            `cannot spend programmable_logic_base without wiring programmable_logic_global withdrawal`,
        );
      }
    }
  }

  // Share issuance CIP-113 reference inputs whenever CIP-113 shares are minted or burned
  // (NOTE: `plBaseRef` is a Spend validator and is already attached above iff a PLB input is spent.)
  if (spec.mintedOrBurnedShares && spec.shareProfile?.kind === "Cip113Programmable") {
    const sCtx = spec.cip113?.share;
    spec.refInputs.push(
      sCtx?.issuanceMintRef,
      sCtx?.issuanceLogicRef ?? spec.globalRefs?.cip113Issuance,
      sCtx?.protocolParamsRef ?? spec.globalRefs?.cip113ProtocolParams,
      sCtx?.registryNodeRef ?? spec.globalRefs?.cip113RegistryNode,
    );
  }
}

export function collectPlbBases(spec: {
  readonly underlyingCip113?: Cip113ProtocolRef | null;
  readonly shareProfile?: ShareTokenProfile | null;
  readonly cip113?: Cip113TxContext;
  readonly extraProtocols?: readonly { readonly protocol: Cip113ProtocolRef }[];
}): Hash28[] {
  const out: Hash28[] = [];
  if (spec.underlyingCip113) out.push(spec.underlyingCip113.programmableLogicBase);
  if (spec.shareProfile?.kind === "Cip113Programmable") {
    out.push(spec.shareProfile.protocol.programmableLogicBase);
  }
  for (const ep of spec.cip113?.extraProtocols ?? []) {
    out.push(ep.protocol.programmableLogicBase);
  }
  for (const ep of spec.extraProtocols ?? []) {
    out.push(ep.protocol.programmableLogicBase);
  }
  return out;
}

function appendCip113ContextsForProtocol(
  extraProtocols: (Cip113AssetContext & { readonly protocol: Cip113ProtocolRef })[],
  protocol: Cip113ProtocolRef,
  assetCtx?: Cip113AssetContext,
  txCtx?: Cip113TxContext,
): void {
  let pushed = false;
  if (assetCtx !== undefined) {
    extraProtocols.push({ ...assetCtx, protocol });
    pushed = true;
  }
  if (txCtx?.underlying !== undefined) {
    extraProtocols.push({ ...txCtx.underlying, protocol });
    pushed = true;
  }
  if (txCtx?.share !== undefined) {
    extraProtocols.push({ ...txCtx.share, protocol });
    pushed = true;
  }
  if (!pushed) {
    extraProtocols.push({ protocol });
  }
}

export function assertStateConfigAndSequence(
  config: ConfigDatum,
  state: StateDatum,
  label: string,
): void {
  if (!hexEq(state.vaultId, config.vaultId)) {
    throw new Error(
      `${label}: StateDatum.vaultId (${state.vaultId}) does not match ConfigDatum.vaultId (${config.vaultId})`,
    );
  }
  if (state.configVersion !== config.configVersion) {
    throw new Error(
      `${label}: StateDatum.configVersion (${state.configVersion}) does not match ConfigDatum.configVersion (${config.configVersion})`,
    );
  }
  if (!validUQty(state.sequence + 1n)) {
    throw new Error(`${label}: StateDatum.sequence + 1 overflowed UQty`);
  }
}

export function wireCompanionCustodyDelta(params: {
  readonly underlyingCip113: Cip113ProtocolRef | null;
  readonly underlying: Asset;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly underlyingDelta: bigint;
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly inputs: Utxo[];
  readonly outputs: PlannedOutput[];
  readonly withdrawals: PlannedWithdrawal[];
  readonly refInputs?: (OutputReference | undefined)[];
  readonly vaultMintRef?: OutputReference;
  readonly contextLabel: string;
}): void {
  if (params.underlyingCip113 === null || params.underlyingDelta === 0n) return;
  const custInputs = params.companionCustodyInputs ?? [];
  if (custInputs.length === 0) {
    throw new Error(`${params.contextLabel} requires companionCustodyInputs`);
  }
  const expectedAddr = companionCustodyAddress(
    params.underlyingCip113.programmableLogicBase,
    params.vaultId,
  );
  const seenCustRefs = new Set<string>();
  let totalCustVal = mkValue(0n);
  for (const ci of custInputs) {
    const key = outRefKey(ci.ref);
    if (seenCustRefs.has(key)) {
      throw new Error(`${params.contextLabel}: duplicate companionCustodyInput ${key}`);
    }
    seenCustRefs.add(key);
    if (!addressesEqual(ci.address, expectedAddr)) {
      throw new Error(
        `${params.contextLabel}: companionCustodyInput ${key} address does not match companionCustodyAddress`,
      );
    }
    addInputDedup(params.inputs, ci);
    totalCustVal = mergeValues(totalCustVal, ci.value);
  }
  const nextCustVal = addAssetToValue(totalCustVal, params.underlying, params.underlyingDelta);
  params.outputs.push({
    address: expectedAddr,
    value: nextCustVal,
    datum: null,
    referenceScriptHash: null,
  });
  addWithdrawalDedup(params.withdrawals, {
    credential: { type: "Script", hash: params.vaultId },
    lovelace: 0n,
    redeemer: encodeVaultWithdrawRedeemer({ stateInputRef: params.stateInputRef }),
  });
  if (params.refInputs && params.vaultMintRef) {
    params.refInputs.push(params.vaultMintRef);
  }
}

export function wireShareSupplyDelta(params: {
  readonly vaultId: Hash28;
  readonly shareProfile: ShareTokenProfile;
  readonly stateInputRef: OutputReference;
  readonly delta: bigint;
  readonly mints: PlannedMint[];
  readonly withdrawals: PlannedWithdrawal[];
  readonly refInputs?: (OutputReference | undefined)[];
  readonly vaultMintRef?: OutputReference;
  readonly cip113?: Cip113TxContext;
}): void {
  if (params.delta === 0n) return;
  const shareAsset = shareAssetOf(params.vaultId, params.shareProfile);
  if (shareAsset.kind !== "NativeAsset") throw new Error("Share asset must be NativeAsset");
  if (params.shareProfile.kind === "Cip68Default") {
    params.mints.push({
      policy: params.vaultId,
      tokens: { [shareAsset.name]: params.delta },
      redeemer: encodeVaultMintRedeemer({
        kind: "DelegateSupplyUpdate",
        stateInputRef: params.stateInputRef,
      }),
    });
    if (params.refInputs && params.vaultMintRef) {
      params.refInputs.push(params.vaultMintRef);
    }
  } else {
    params.mints.push({
      policy: params.shareProfile.sharePolicy,
      tokens: { [shareAsset.name]: params.delta },
      redeemer: cip113IssuanceRedeemer(params.cip113?.share?.issuanceMintRedeemer),
    });
    addWithdrawalDedup(params.withdrawals, {
      credential: { type: "Script", hash: params.shareProfile.issuanceLogic },
      lovelace: 0n,
      redeemer: params.cip113?.share?.issuanceLogicRedeemer ?? cip113IssuanceLogicRedeemer(),
    });
  }
}

// ----------------------------------------------------------------------------
// 1. Vault Genesis (`vault_mint::InitializeVaultMint` + `config_guard.withdraw`)
// ----------------------------------------------------------------------------

export interface InitializeVaultParams {
  readonly vaultId: Hash28;
  readonly seedUtxo: Utxo;
  readonly terms: VaultTerms;
  readonly modules: ConfigDatum["modules"];
  readonly governance: GovernanceConfig;
  readonly factoryRegistration?: {
    readonly factoryPolicy: Hash28;
    readonly templateVersion: bigint;
    readonly registryRef: OutputReference;
    /** @deprecated Use `deployerAuth` instead. */
    readonly deployerSigner?: Hash28;
    readonly deployerAuth?: RoleAuthWitness | readonly RoleAuthWitness[];
  };
  readonly metadata?: Cip68VaultMetadata;
  readonly storageLovelace?: bigint;
  readonly metadataLovelace?: bigint;
  readonly companionLovelace?: bigint;
  /** Register `shareProfile.issuanceLogic` stake credential during genesis (CIP-113 shares) */
  readonly registerIssuanceLogic?: boolean;
  /** Invoke `shareProfile.issuanceLogic` withdraw-zero during genesis for atomic CIP-113 RegistryInsert (`cip113_issuance.ak`) */
  readonly atomicRegistryInsert?: boolean;
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  /** Optional Plutus V3 script CBOR hex strings (e.g., parameterized `vault_mint(seed)` compiled code) attached to `plan.providedScripts`. */
  readonly providedScripts?: readonly HexString[];
}

export function buildInitializeVaultTx(p: InitializeVaultParams): TxPlan {
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  const storage = p.storageLovelace ?? 2_000_000n;
  const factoryPolicy = p.factoryRegistration?.factoryPolicy ?? null;

  validatePresetConfig({
    terms: p.terms,
    modules: p.modules,
    governance: p.governance,
    vaultId: p.vaultId,
    factoryPolicy,
  });

  const anyFees =
    p.terms.fees.entryBps > 0n ||
    p.terms.fees.exitBps > 0n ||
    p.terms.fees.managementBps > 0n ||
    p.terms.fees.performanceBps > 0n;
  const activeTimeFees = p.terms.fees.managementBps > 0n || p.terms.fees.performanceBps > 0n;

  if (activeTimeFees && txLower === null) {
    throw new Error(
      "InitializeVault requires finite txLower when managementBps > 0 or performanceBps > 0",
    );
  }
  if (activeTimeFees && txLower !== null && !validPosixMs(txLower)) {
    throw new Error(`InitializeVault txLower out of posix_ms range: ${txLower}`);
  }

  const cfg: ConfigDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: p.vaultId,
    factoryPolicy,
    seed: p.seedUtxo.ref,
    configVersion: 1n,
    terms: p.terms,
    modules: p.modules,
    governance: p.governance,
    pendingUpdate: null,
    storageLovelace: storage,
  };

  const state: StateDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: p.vaultId,
    configVersion: 1n,
    sequence: 0n,
    idleAssets: 0n,
    economicSupply: 0n,
    storageLovelace: storage,
    health: { kind: "Healthy" },
    pause: null,
    fees: anyFees
      ? {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: activeTimeFees ? txLower! : 0n,
          hwmNum: p.terms.virtualAssets,
          hwmDen: p.terms.virtualShares,
        }
      : null,
    managed:
      p.terms.accountingProfile.kind === "ManagedVault"
        ? {
            strategyNonce: 0n,
            deployedValue: 0n,
            liabilities: 0n,
            navAnchorNum: p.terms.virtualAssets,
            navAnchorDen: p.terms.virtualShares,
            positionSlots: [],
          }
        : null,
    epoch: p.modules.epochLogic !== null ? initialEpochState() : null,
  };

  const inputs: Utxo[] = [p.seedUtxo];
  const outputs: PlannedOutput[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    p.factoryRegistration?.registryRef,
    p.factoryRegistration ? p.globalRefs?.factoryMint : undefined,
    p.globalRefs?.configGuard,
    p.globalRefs?.vaultMint,
  ];

  // Output 0: ConfigDatum (+ optional factory beacon)
  let cfgVal = mkValue(storage, { [assetKey(p.vaultId, TOKEN_CONFIG_HEX)]: 1n });
  if (factoryPolicy !== null) {
    cfgVal = addAssetToValue(
      cfgVal,
      { kind: "NativeAsset", policy: factoryPolicy, name: p.vaultId },
      1n,
    );
  }
  outputs.push({
    address: { paymentCredential: { type: "Script", hash: p.modules.configGuard }, stakeCredential: null },
    value: cfgVal,
    datum: encodeConfigDatum(cfg),
    referenceScriptHash: null,
  });

  // Output 1: StateDatum
  outputs.push({
    address: expectedStateAddress(cfg),
    value: mkValue(storage, { [assetKey(p.vaultId, TOKEN_STATE_HEX)]: 1n }),
    datum: encodeStateDatum(state),
    referenceScriptHash: null,
  });

  // Optional Output 2: CIP-68 (100) Reference NFT Metadata
  const needsMeta = p.terms.shareProfile.kind === "Cip68Default" || p.metadata !== undefined;
  let metadataOutput: number | null = null;
  const vaultMintTokens: Record<string, bigint> = {
    [TOKEN_CONFIG_HEX]: 1n,
    [TOKEN_STATE_HEX]: 1n,
  };
  if (needsMeta) {
    if (!p.metadata) throw new Error("Cip68Default vault genesis requires CIP-68 metadata");
    if (!hexEq(p.metadata.vaultId, p.vaultId)) {
      throw new Error("InitializeVault metadata.vaultId must match vaultId");
    }
    if (!assetsEqual(p.metadata.underlying, p.terms.underlying)) {
      throw new Error("InitializeVault metadata.underlying must match terms.underlying");
    }
    const fpMatch =
      (factoryPolicy === null && p.metadata.factoryPolicy === null) ||
      (factoryPolicy !== null &&
        p.metadata.factoryPolicy !== null &&
        hexEq(factoryPolicy, p.metadata.factoryPolicy));
    if (!fpMatch) {
      throw new Error(
        "InitializeVault metadata.factoryPolicy must match factoryRegistration.factoryPolicy",
      );
    }
    const metaLovelace = p.metadataLovelace ?? 2_000_000n;
    if (!validUQtyPos(metaLovelace)) {
      throw new Error(`InitializeVault metadataLovelace must be positive UQty, got ${metaLovelace}`);
    }
    metadataOutput = outputs.length;
    const refName = refNftNameOf(p.terms.shareProfile);
    vaultMintTokens[refName] = 1n;
    outputs.push({
      address: {
        paymentCredential: { type: "Script", hash: p.modules.metadataGuard },
        stakeCredential: null,
      },
      value: mkValue(metaLovelace, { [assetKey(p.vaultId, refName)]: 1n }),
      datum: encodeCip68MetadataDatum(p.metadata),
      referenceScriptHash: null,
    });
  } else if (p.metadataLovelace !== undefined && !validUQtyPos(p.metadataLovelace)) {
    throw new Error(
      `InitializeVault metadataLovelace must be positive UQty, got ${p.metadataLovelace}`,
    );
  }

  // Optional Output 3: CIP-113 companion custody anchor UTxO
  let custodyOutput: number | null = null;
  const certificates: PlannedCertificate[] = [];
  if (p.terms.underlyingCip113 !== null) {
    custodyOutput = outputs.length;
    outputs.push({
      address: companionCustodyAddress(p.terms.underlyingCip113.programmableLogicBase, p.vaultId),
      value: mkValue(p.companionLovelace ?? 2_000_000n),
      datum: null,
      referenceScriptHash: null,
    });
    certificates.push({
      kind: "RegisterCredential",
      credential: { type: "Script", hash: p.vaultId },
    });
  }

  const mints: PlannedMint[] = [
    {
      policy: p.vaultId,
      tokens: vaultMintTokens,
      redeemer: encodeVaultMintRedeemer({
        kind: "InitializeVaultMint",
        configOutput: 0,
        stateOutput: 1,
        metadataOutput,
      }),
    },
  ];

  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: p.modules.configGuard },
      lovelace: 0n,
      redeemer: encodeInitVaultRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: p.vaultId,
        seed: p.seedUtxo.ref,
        configOutput: 0,
        stateOutput: 1,
        metadataOutput,
        custodyOutput,
      }),
    },
  ];

  // Optional CIP-113 share issuance logic registration & atomic RegistryInsert carve-out
  if (p.terms.shareProfile.kind === "Cip113Programmable") {
    if (p.registerIssuanceLogic && p.atomicRegistryInsert) {
      throw new Error(
        "InitializeVault cannot combine registerIssuanceLogic and atomicRegistryInsert in the same tx: " +
          "Cardano ledger validates withdrawals before certificates (StakeKeyNotRegistered); " +
          "register issuanceLogic stake credential in a prior transaction before atomicRegistryInsert",
      );
    }
    if (p.registerIssuanceLogic) {
      certificates.push({
        kind: "RegisterCredential",
        credential: { type: "Script", hash: p.terms.shareProfile.issuanceLogic },
      });
    }
    if (p.atomicRegistryInsert) {
      addWithdrawalDedup(withdrawals, {
        credential: { type: "Script", hash: p.terms.shareProfile.issuanceLogic },
        lovelace: 0n,
        redeemer: p.cip113?.share?.issuanceLogicRedeemer ?? cip113IssuanceLogicRedeemer(),
      });
      refInputs.push(
        p.cip113?.share?.issuanceLogicRef ?? p.globalRefs?.cip113Issuance,
        p.cip113?.share?.protocolParamsRef ?? p.globalRefs?.cip113ProtocolParams,
        p.cip113?.share?.registryNodeRef ?? p.globalRefs?.cip113RegistryNode,
      );
    }
  } else if (p.registerIssuanceLogic || p.atomicRegistryInsert) {
    throw new Error(
      "registerIssuanceLogic / atomicRegistryInsert require Cip113Programmable shareProfile",
    );
  }

  if (p.factoryRegistration) {
    mints.push({
      policy: p.factoryRegistration.factoryPolicy,
      tokens: { [p.vaultId]: 1n },
      redeemer: encodeFactoryMintRedeemer({
        kind: "RegisterVault",
        vaultId: p.vaultId,
        templateVersion: p.factoryRegistration.templateVersion,
        configOutput: 0,
      }),
    });
    applyRoleAuthWitness(
      { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
      p.factoryRegistration.deployerAuth,
      [p.factoryRegistration.deployerSigner],
    );
  }

  return {
    ...emptyPlanBase("InitializeVault"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    certificates,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(p.providedScripts && p.providedScripts.length > 0
      ? { providedScripts: [...p.providedScripts] }
      : {}),
  };
}

// ----------------------------------------------------------------------------
// 2. Synchronous ERC-4626 Operations (`sync_logic`) — ZERO `fee_output`!
// ----------------------------------------------------------------------------

export interface SyncTxParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly op: SyncOp;
  readonly receiver: Address;
  readonly receiverLovelace?: bigint;
  readonly userInputs: readonly Utxo[];
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly valuation?: ValuationTxInput;
  readonly liveE0?: bigint; // Optional fallback for tests; ManagedVault prefers `valuation`
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly providedScripts?: readonly HexString[];
}

export function buildSyncTx(p: SyncTxParams): TxPlan {
  const { config, state, op } = p;
  if (config.modules.syncLogic === null) {
    throw new Error("Vault has syncLogic == None");
  }
  assertStateConfigAndSequence(config, state, "Sync");
  if (state.epoch !== null && state.epoch.phase !== "EpochOpen") {
    throw new Error(`Sync operations blocked while epoch phase is ${state.epoch.phase}`);
  }

  const terms = config.terms;
  const isEntry = op.kind === "Deposit" || op.kind === "Mint";
  if (isEntry && (terms.executionModes & MODE_SYNC_ENTRY) === 0) {
    throw new Error("Sync entry is disabled in terms.executionModes");
  }
  if (!isEntry && (terms.executionModes & MODE_SYNC_EXIT) === 0) {
    throw new Error("Sync exit is disabled in terms.executionModes");
  }

  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  const { effectiveFlags: effPause, pauseNext } = evalPause(state.pause, txLower);
  if (isEntry && (effPause & PAUSE_ENTRY) !== 0) {
    throw new Error("Vault entry is paused");
  }
  if (!isEntry && (effPause & PAUSE_EXIT) !== 0) {
    throw new Error("Vault exit is paused");
  }

  let effectiveExitBps: bigint;
  switch (state.health.kind) {
    case "Healthy":
      effectiveExitBps = terms.fees.exitBps;
      break;
    case "Impaired":
      if (isEntry) throw new Error("Sync entry is blocked when vault health is Impaired");
      effectiveExitBps = terms.fees.exitBps;
      break;
    case "Closing":
      if (state.health.insolvent) {
        throw new Error("Use buildInsolventWipeoutRedeemTx when vault is Closing(insolvent=true)");
      }
      if (isEntry) throw new Error("Sync entry is blocked when vault health is Closing");
      effectiveExitBps = 0n;
      break;
    case "Insolvent":
      throw new Error("Use buildInsolventWipeoutRedeemTx when vault is Insolvent");
  }

  if (terms.fees.managementBps > 0n && state.fees !== null) {
    if (txLower === null || txUpper === null || txLower >= txUpper) {
      throw new Error("Active managementBps requires finite validity window [txLower, txUpper)");
    }
    if (txUpper - txLower > terms.maxTxValidityMs) {
      throw new Error(
        `Validity window (${txUpper - txLower}ms) exceeds terms.maxTxValidityMs (${terms.maxTxValidityMs}ms)`,
      );
    }
  }

  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.syncLogic },
      lovelace: 0n,
      redeemer: encodeSyncLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: p.stateUtxo.ref,
        stateOutput: 0,
        receiverOutput: 1,
        op,
      }),
    },
  ];
  const refInputs: (OutputReference | undefined)[] = [
    p.configRef,
    p.globalRefs?.stateGuard,
    p.globalRefs?.syncLogic,
  ];

  // Resolve pre-fee total equity E_0 & per-share virtual NAV circuit breaker (`sync_logic.ak`)
  const owed0 = owedFeesOf(state.fees);
  let e0: bigint;
  if (terms.accountingProfile.kind === "DirectCustody") {
    if (state.managed !== null) {
      throw new Error("DirectCustody vault must have state.managed == null");
    }
    e0 = p.liveE0 ?? state.idleAssets;
  } else {
    if (state.managed === null) {
      throw new Error("ManagedVault must have state.managed != null");
    }
    const ap = terms.accountingProfile;
    if (p.valuation !== undefined) {
      if (txLower === null || txUpper === null || txLower >= txUpper) {
        throw new Error("ManagedVault sync tx with valuation requires finite [txLower, txUpper)");
      }
      const nav = resolvePortfolioNavFromValuation({
        valuation: p.valuation,
        vaultId: config.vaultId,
        underlying: terms.underlying,
        idleAssets: state.idleAssets,
        stateInputRef: p.stateUtxo.ref,
        strategyNonce: state.managed.strategyNonce,
        valuationValidator: ap.valuationValidator,
        maxValuationAgeMs: ap.maxValuationAgeMs,
        txLower,
        txUpper,
        withdrawals,
        refInputs,
        valuationValidatorRef: p.globalRefs?.valuationValidator,
      });
      e0 = nav.eTotal;
    } else if (p.liveE0 !== undefined) {
      e0 = p.liveE0;
    } else {
      throw new Error("ManagedVault sync tx requires valuation (ValuationTxInput)");
    }
    const eHold0 = e0 - owed0;
    if (ap.maxNavDeviationBps > 0n && state.economicSupply > 0n) {
      if (eHold0 <= 0n) {
        throw new Error("ManagedVault NAV circuit breaker failed: eHold0 <= 0");
      }
      if (
        !navWithinCircuitBreaker(
          eHold0,
          state.economicSupply,
          terms.virtualAssets,
          terms.virtualShares,
          state.managed.navAnchorNum,
          state.managed.navAnchorDen,
          ap.maxNavDeviationBps,
        )
      ) {
        throw new Error("ManagedVault NAV circuit breaker tripped");
      }
    }
  }

  const eHoldInit = e0 - owed0;
  if (!(eHoldInit > 0n || (eHoldInit === 0n && state.economicSupply === 0n))) {
    throw new Error("Vault failed pre-op dynamic solvency check");
  }

  const acc = accrueFees(
    e0,
    state.economicSupply,
    terms.virtualAssets,
    terms.virtualShares,
    state.health,
    terms.fees,
    state.fees,
    txLower,
  );

  // Quote & slippage checks (`sync_logic.ak`)
  let q;
  switch (op.kind) {
    case "Deposit":
      if (!validUQtyPos(op.grossAssets) || !validUQtyPos(op.minShares)) {
        throw new Error("Sync Deposit grossAssets and minShares must be positive UQty");
      }
      q = quoteDeposit(
        acc.ePre,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        terms.fees.entryBps,
        op.grossAssets,
      );
      if (q.net <= 0n || q.shares < op.minShares) {
        throw new Error(
          `Sync Deposit slippage/bound violation: net=${q.net}, shares=${q.shares}, minShares=${op.minShares}`,
        );
      }
      break;
    case "Mint":
      if (!validUQtyPos(op.exactShares) || !validUQtyPos(op.maxAssets)) {
        throw new Error("Sync Mint exactShares and maxAssets must be positive UQty");
      }
      q = quoteMint(
        acc.ePre,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        terms.fees.entryBps,
        op.exactShares,
      );
      if (q.gross <= 0n || q.gross > op.maxAssets) {
        throw new Error(
          `Sync Mint slippage/bound violation: gross=${q.gross}, maxAssets=${op.maxAssets}`,
        );
      }
      break;
    case "Withdraw":
      if (state.economicSupply <= 0n || acc.ePre <= 0n) {
        throw new Error("Sync Withdraw requires positive supply and equity");
      }
      if (!validUQtyPos(op.netAssets) || !validUQtyPos(op.maxShares)) {
        throw new Error("Sync Withdraw netAssets and maxShares must be positive UQty");
      }
      q = quoteWithdraw(
        acc.ePre,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        effectiveExitBps,
        op.netAssets,
      );
      if (q.shares < 1n || q.shares > op.maxShares || q.shares > state.economicSupply) {
        throw new Error(
          `Sync Withdraw slippage/bound violation: shares=${q.shares}, maxShares=${op.maxShares}, supply=${state.economicSupply}`,
        );
      }
      break;
    case "Redeem":
      if (state.economicSupply <= 0n || acc.ePre <= 0n) {
        throw new Error("Sync Redeem requires positive supply and equity");
      }
      if (
        !validUQtyPos(op.exactShares) ||
        op.exactShares > state.economicSupply ||
        !validUQtyPos(op.minAssets)
      ) {
        throw new Error("Sync Redeem exactShares/minAssets out of bounds");
      }
      q = quoteRedeem(
        acc.ePre,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        effectiveExitBps,
        op.exactShares,
      );
      if (q.gross <= 0n || q.net < op.minAssets) {
        throw new Error(
          `Sync Redeem slippage/bound violation: gross=${q.gross}, net=${q.net}, minAssets=${op.minAssets}`,
        );
      }
      break;
  }

  const idlePost = isEntry ? state.idleAssets + q.gross : state.idleAssets - q.net;
  const ePost = isEntry ? acc.ePre + q.net : acc.ePre - q.gross;
  const sPost = isEntry ? state.economicSupply + q.shares : state.economicSupply - q.shares;
  const mintDelta = isEntry ? q.shares : -q.shares;

  if (idlePost < 0n || !validUQty(idlePost)) {
    throw new Error(`Sync post-op idleAssets out of bounds: ${idlePost}`);
  }
  if (!(ePost > 0n || (ePost === 0n && sPost === 0n))) {
    throw new Error(`Sync post-op solvency violation: ePost=${ePost}, sPost=${sPost}`);
  }
  if ((isEntry && !validUQty(ePost)) || !validUQty(sPost)) {
    throw new Error("Sync post-op equity/supply overflowed UQty");
  }
  if (isEntry && terms.maxBacking !== null && ePost > terms.maxBacking) {
    throw new Error(`Sync entry exceeds maxBacking (${ePost} > ${terms.maxBacking})`);
  }

  let feesPost: FeeState | null = null;
  if (acc.feesPre !== null) {
    const owedNext = acc.feesPre.owedFees + q.fee;
    if (!validUQty(owedNext)) throw new Error("owedFees overflowed UQty");
    const updated: FeeState = {
      ...acc.feesPre,
      owedFees: owedNext,
      feeMgmtRem: sPost === 0n ? 0n : acc.feesPre.feeMgmtRem,
    };
    feesPost =
      state.economicSupply === 0n && sPost > 0n
        ? ratchetHwmOnReentry(updated, ePost, sPost, terms.virtualAssets, terms.virtualShares)
        : updated;
  }

  // Validate CIP-113 recipient address upfront (mirrors sync_logic.ak)
  if (isEntry && terms.shareProfile.kind === "Cip113Programmable") {
    if (
      !validPlbAddress(
        p.receiver,
        terms.shareProfile.protocol.programmableLogicBase,
        config.vaultId,
      )
    ) {
      throw new Error("CIP-113 share receiver must be a valid non-aliasing PLB address");
    }
  }
  if (!isEntry && terms.underlyingCip113 !== null) {
    if (
      !validPlbAddress(p.receiver, terms.underlyingCip113.programmableLogicBase, config.vaultId)
    ) {
      throw new Error("CIP-113 underlying receiver must be a valid non-aliasing PLB address");
    }
  }

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    idleAssets: idlePost,
    economicSupply: sPost,
    pause: pauseNext,
    fees: feesPost,
  };

  let nextStateValue = p.stateUtxo.value;
  if (terms.underlyingCip113 === null) {
    nextStateValue = addAssetToValue(nextStateValue, terms.underlying, idlePost - state.idleAssets);
  }

  const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
  const adaExitFloor = p.receiverLovelace ?? 1_000_000n;
  const receiverVal = isEntry
    ? addAssetToValue(mkValue(p.receiverLovelace ?? 2_000_000n), shareAsset, q.shares)
    : terms.underlying.kind === "Ada"
      ? mkValue(q.net > adaExitFloor ? q.net : adaExitFloor)
      : addAssetToValue(mkValue(p.receiverLovelace ?? 2_000_000n), terms.underlying, q.net);

  const outputs: PlannedOutput[] = [
    {
      address: p.stateUtxo.address,
      value: nextStateValue,
      datum: encodeStateDatum(nextState),
      referenceScriptHash: null,
    },
    {
      address: p.receiver,
      value: receiverVal,
      datum: null,
      referenceScriptHash: null,
    },
  ];

  const inputs: Utxo[] = [p.stateUtxo, ...p.userInputs];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.syncLogic,
      }),
    },
  ];

  // CIP-113 companion custody UTxO conservation
  wireCompanionCustodyDelta({
    underlyingCip113: terms.underlyingCip113,
    underlying: terms.underlying,
    vaultId: config.vaultId,
    stateInputRef: p.stateUtxo.ref,
    underlyingDelta: idlePost - state.idleAssets,
    companionCustodyInputs: p.companionCustodyInputs,
    inputs,
    outputs,
    withdrawals,
    refInputs,
    vaultMintRef: p.globalRefs?.vaultMint,
    contextLabel: "CIP-113 underlying sync tx",
  });

  // Share mint / burn policy + CIP-113 issuance_logic (non-null Plutus V3 redeemers!)
  const mints: PlannedMint[] = [];
  wireShareSupplyDelta({
    vaultId: config.vaultId,
    shareProfile: terms.shareProfile,
    stateInputRef: p.stateUtxo.ref,
    delta: mintDelta,
    mints,
    withdrawals,
    refInputs,
    vaultMintRef: p.globalRefs?.vaultMint,
    cip113: p.cip113,
  });

  // Wire ALL CIP-113 PLB spend redeemers, deduplicated pl_global & transferValidator withdrawals, & refs
  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: p.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile,
    mintedOrBurnedShares: mintDelta !== 0n,
    cip113: p.cip113,
  });

  return {
    ...emptyPlanBase(`Sync.${op.kind}`),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(p.providedScripts && p.providedScripts.length > 0
      ? { providedScripts: [...p.providedScripts] }
      : {}),
  };
}

// ----------------------------------------------------------------------------
// 3. Async ERC-7540 Operations (Submit, Cancel/Expiry, RecoverEscrow, SettleBatch, DeliverClaims)
// ----------------------------------------------------------------------------

export interface SubmitRequestParams {
  readonly config: ConfigDatum;
  readonly controller: RoleAuth;
  readonly refundAddress: Address;
  readonly deadlinePosixMs: bigint;
  readonly kind: RequestKind;
  readonly offered: bigint;
  readonly minimumOutput: bigint;
  readonly receiver: Address;
  readonly deliveryMode: DeliveryMode;
  readonly carryLovelace: bigint;
  readonly settlerFee: bigint;
  readonly allowPartialFill?: boolean;
  readonly epochId?: bigint | null;
  readonly escrowLovelace?: bigint;
  readonly userInputs: readonly Utxo[];
  readonly cip113?: Cip113TxContext;
  readonly globalRefs?: GlobalReferenceScripts;
}

export function buildSubmitRequestTx(p: SubmitRequestParams): TxPlan {
  const { config } = p;
  const terms = config.terms;
  if (config.modules.batchLogic === null) {
    throw new Error("SubmitRequest requires config.modules.batchLogic != null");
  }
  const isDeposit = p.kind === "DepositExactGross";
  if (isDeposit && (terms.executionModes & MODE_ASYNC_ENTRY) === 0) {
    throw new Error("SubmitRequest: async entry is disabled in terms.executionModes");
  }
  if (!isDeposit && (terms.executionModes & MODE_ASYNC_EXIT) === 0) {
    throw new Error("SubmitRequest: async exit is disabled in terms.executionModes");
  }
  if (!validUQtyPos(p.offered)) {
    throw new Error("SubmitRequest offered must be in [1, 2^128-1]");
  }
  if (!validUQtyPos(p.minimumOutput)) {
    throw new Error("SubmitRequest minimumOutput must be in [1, 2^128-1]");
  }
  if (!validUQty(p.carryLovelace) || !validUQty(p.settlerFee)) {
    throw new Error("SubmitRequest carryLovelace and settlerFee must be valid UQty");
  }
  if (!validPosixMs(p.deadlinePosixMs)) {
    throw new Error("SubmitRequest deadlinePosixMs out of posix_ms range");
  }
  const allowPartialFill = p.allowPartialFill ?? false;
  const epochId = p.epochId ?? null;
  if (epochId !== null && !validUQty(epochId)) {
    throw new Error("SubmitRequest epochId must be a valid UQty or null");
  }
  if (config.modules.epochLogic !== null) {
    if (epochId === null) {
      throw new Error("SubmitRequest: epoch-enabled vault requires a non-null epochId");
    }
  } else if (epochId !== null || allowPartialFill) {
    throw new Error(
      "SubmitRequest: full-fill async vault (epochLogic == null) does not support epochId or allowPartialFill",
    );
  }

  const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
  const escrowedAsset = isDeposit ? terms.underlying : shareAsset;
  const uPlBase = terms.underlyingCip113?.programmableLogicBase ?? null;
  const sPlBase =
    terms.shareProfile.kind === "Cip113Programmable"
      ? terms.shareProfile.protocol.programmableLogicBase
      : null;

  const escPlBase = isDeposit ? uPlBase : sPlBase;
  const entPlBase = isDeposit ? sPlBase : uPlBase;

  if (escPlBase !== null && p.escrowLovelace !== undefined && !validUQtyPos(p.escrowLovelace)) {
    throw new Error("CIP-113 SubmitRequest escrowLovelace must be positive UQty");
  }

  if (escPlBase !== null && !validPlbAddress(p.refundAddress, escPlBase, config.vaultId)) {
    throw new Error(
      "CIP-113 SubmitRequest refundAddress must be a valid non-aliasing PLB address",
    );
  }
  if (entPlBase !== null && !validPlbAddress(p.receiver, entPlBase, config.vaultId)) {
    throw new Error("CIP-113 SubmitRequest receiver must be a valid non-aliasing PLB address");
  }

  const recovery = {
    vaultId: config.vaultId,
    controller: p.controller,
    refundAddress: p.refundAddress,
    deadlinePosixMs: p.deadlinePosixMs,
  };
  const body: RequestBody = {
    configVersion: config.configVersion,
    kind: p.kind,
    offered: p.offered,
    minimumOutput: p.minimumOutput,
    receiver: p.receiver,
    deliveryMode: p.deliveryMode,
    carryLovelace: p.carryLovelace,
    settlerFee: p.settlerFee,
    allowPartialFill,
    epochId,
  };
  const reqDatum: RequestDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    recovery,
    economicBody: body,
  };

  const inputs: Utxo[] = [...p.userInputs];
  const outputs: PlannedOutput[] = [];
  const withdrawals: PlannedWithdrawal[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [];
  const refInputs: (OutputReference | undefined)[] = [];

  if (escPlBase === null) {
    // Standard (non-CIP-113) request: single RequestDatum UTxO holds offered + carry + settlerFee
    outputs.push({
      address: {
        paymentCredential: { type: "Script", hash: config.modules.requestGuard },
        stakeCredential: null,
      },
      value: addAssetToValue(mkValue(p.carryLovelace + p.settlerFee), escrowedAsset, p.offered),
      datum: encodeRequestDatum(reqDatum),
      referenceScriptHash: null,
    });
  } else {
    // CIP-113 escrowed request: RequestDatum (pure ADA) at output 0 + paired RequestEscrowDatum (Tag 6) at output 1
    outputs.push(
      {
        address: {
          paymentCredential: { type: "Script", hash: config.modules.requestGuard },
          stakeCredential: null,
        },
        value: mkValue(p.carryLovelace + p.settlerFee),
        datum: encodeRequestDatum(reqDatum),
        referenceScriptHash: null,
      },
      {
        address: requestEscrowAddress(escPlBase, config.modules.requestGuard),
        value: addAssetToValue(mkValue(p.escrowLovelace ?? 2_000_000n), escrowedAsset, p.offered),
        datum: encodeRequestEscrowDatum({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          pairOutputIndex: 0,
          recovery,
        }),
        referenceScriptHash: null,
      },
    );

    wireCip113PlbSpend({
      inputs,
      spendRedeemers,
      withdrawals,
      refInputs,
      globalRefs: p.globalRefs,
      underlyingCip113: isDeposit ? terms.underlyingCip113 : null,
      underlyingPolicy:
        isDeposit && terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
      shareProfile: !isDeposit ? terms.shareProfile : null,
      cip113: p.cip113,
    });
  }

  return {
    ...emptyPlanBase(`Async.Submit.${p.kind}`),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
  };
}

export interface RecoverRequestParams {
  readonly requestGuardHash: Hash28;
  readonly requestUtxo: Utxo;
  readonly pairedEscrowUtxo?: Utxo;
  readonly refundAddress: Address;
  readonly mode: "Cancel" | "ExpiryRefund";
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `controllerSigner` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly controllerSigner?: Hash28;
  readonly cip113Protocol?: Cip113ProtocolRef;
  readonly cip113?: Cip113AssetContext;
  readonly txLower?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

export function buildRecoverRequestTx(p: RecoverRequestParams): TxPlan {
  const { txLower } = snapTxValidity(p.txLower ?? null, null, p.slotConfig);
  if (p.mode === "ExpiryRefund" && txLower === null) {
    throw new Error("RecoverRequest(ExpiryRefund) requires finite txLower");
  }
  if (p.pairedEscrowUtxo) {
    if (outRefKey(p.pairedEscrowUtxo.ref) === outRefKey(p.requestUtxo.ref)) {
      throw new Error("RecoverRequest pairedEscrowUtxo cannot have the same OutRef as requestUtxo");
    }
    if (!p.cip113Protocol) {
      throw new Error("RecoverRequest with pairedEscrowUtxo requires cip113Protocol");
    }
  }

  const inputs: Utxo[] = p.pairedEscrowUtxo
    ? [p.requestUtxo, p.pairedEscrowUtxo]
    : [p.requestUtxo];
  const combinedVal = p.pairedEscrowUtxo
    ? mergeValues(p.requestUtxo.value, p.pairedEscrowUtxo.value)
    : p.requestUtxo.value;
  const outputs: PlannedOutput[] = [
    {
      address: p.refundAddress,
      value: combinedVal,
      datum: encodeOutputReference(p.requestUtxo.ref),
      referenceScriptHash: null,
    },
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.requestUtxo.ref,
      redeemer: encodeGuardRedeemer(
        p.mode === "Cancel"
          ? { kind: "CancelRequest", refundOutput: 0 }
          : { kind: "ExpiryRefund", refundOutput: 0 },
      ),
    },
  ];
  const withdrawals: PlannedWithdrawal[] = p.pairedEscrowUtxo
    ? [
        {
          credential: { type: "Script", hash: p.requestGuardHash },
          lovelace: 0n,
          redeemer: encodeRequestWithdrawRedeemer({ kind: "RecoveryConservation" }),
        },
      ]
    : [];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [p.globalRefs?.requestGuard];

  const extraProtocols =
    p.pairedEscrowUtxo && p.cip113Protocol
      ? [{ ...(p.cip113 ?? {}), protocol: p.cip113Protocol }]
      : [];

  applyRoleAuthWitness(
    {
      inputs,
      outputs,
      withdrawals,
      spendRedeemers,
      requiredSigners,
      refInputs,
      plbScriptHashes: collectPlbBases({ extraProtocols }),
    },
    p.auth,
    mergeSignerLists(p.signers, p.controllerSigner !== undefined ? [p.controllerSigner] : undefined),
  );

  if (p.pairedEscrowUtxo) {
    wireCip113PlbSpend({
      inputs,
      spendRedeemers,
      withdrawals,
      refInputs,
      globalRefs: p.globalRefs,
      extraPlbInputs: [p.pairedEscrowUtxo],
      extraProtocols,
    });
  }

  return {
    ...emptyPlanBase(`Async.${p.mode}`),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: null },
  };
}

/**
 * Standalone CIP-113 `RequestEscrowDatum` recovery item (`request_guard.ak`).
 */
export interface RecoverRequestEscrowItem {
  readonly escrowUtxo: Utxo;
  readonly refundAddress: Address;
  readonly cip113Protocol?: Cip113ProtocolRef;
  readonly cip113?: Cip113AssetContext;
}

export interface RecoverRequestEscrowParams {
  readonly requestGuardHash: Hash28;
  readonly items: readonly RecoverRequestEscrowItem[];
  readonly mode?: "Cancel" | "ExpiryRefund";
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `controllerSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly controllerSigners?: readonly Hash28[];
  readonly cip113Protocol?: Cip113ProtocolRef;
  readonly cip113Asset?: Cip113AssetContext;
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Batchable standalone CIP-113 `RequestEscrowDatum` recovery (`request_guard.ak`).
 * Emits a unique `InlineDatum(escrowUtxo.ref)` refund output for each orphaned escrow UTxO.
 */
export function buildRecoverRequestEscrowTx(p: RecoverRequestEscrowParams): TxPlan {
  if (p.items.length === 0) {
    throw new Error("RecoverRequestEscrow requires at least 1 escrow item");
  }
  const { txLower } = snapTxValidity(p.txLower ?? null, null, p.slotConfig);
  if (p.mode === "ExpiryRefund" && txLower === null) {
    throw new Error("RecoverRequestEscrow(ExpiryRefund) requires finite txLower");
  }

  const inputs: Utxo[] = [];
  const outputs: PlannedOutput[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [];
  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: p.requestGuardHash },
      lovelace: 0n,
      redeemer: encodeRequestWithdrawRedeemer({ kind: "RecoveryConservation" }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [p.globalRefs?.requestGuard];
  const extraProtocols: (Cip113AssetContext & { readonly protocol: Cip113ProtocolRef })[] = [];

  if (p.cip113Protocol) {
    appendCip113ContextsForProtocol(extraProtocols, p.cip113Protocol, p.cip113Asset, p.cip113);
  }

  const seenEscrows = new Set<string>();
  const itemProtocols = new Map<string, Cip113ProtocolRef>();

  for (const item of p.items) {
    const refKey = outRefKey(item.escrowUtxo.ref);
    if (seenEscrows.has(refKey)) {
      throw new Error(`Duplicate escrowUtxo in RecoverRequestEscrow items: ${refKey}`);
    }
    seenEscrows.add(refKey);

    const sc = item.escrowUtxo.address.stakeCredential;
    if (
      sc === null ||
      sc.credential.type !== "Script" ||
      !hexEq(sc.credential.hash, p.requestGuardHash)
    ) {
      throw new Error(
        `RecoverRequestEscrow input ${refKey} is not staked to requestGuard ${p.requestGuardHash}`,
      );
    }
    inputs.push(item.escrowUtxo);
    outputs.push({
      address: item.refundAddress,
      value: item.escrowUtxo.value,
      datum: encodeOutputReference(item.escrowUtxo.ref),
      referenceScriptHash: null,
    });
    if (item.cip113Protocol) {
      extraProtocols.push({ ...(item.cip113 ?? {}), protocol: item.cip113Protocol });
      itemProtocols.set(
        item.cip113Protocol.programmableLogicBase.toLowerCase(),
        item.cip113Protocol,
      );
    }
  }

  const hasTopLevelAssetCtx =
    p.cip113Asset !== undefined ||
    p.cip113?.underlying !== undefined ||
    p.cip113?.share !== undefined;
  if (!p.cip113Protocol && hasTopLevelAssetCtx) {
    if (itemProtocols.size === 1) {
      const onlyProto = [...itemProtocols.values()][0]!;
      appendCip113ContextsForProtocol(extraProtocols, onlyProto, p.cip113Asset, p.cip113);
    } else {
      throw new Error(
        "RecoverRequestEscrow: top-level cip113Asset or cip113.{underlying,share} requires cip113Protocol (or a single shared item cip113Protocol)",
      );
    }
  }

  applyRoleAuthWitness(
    {
      inputs,
      outputs,
      withdrawals,
      spendRedeemers,
      requiredSigners,
      refInputs,
      plbScriptHashes: collectPlbBases({ cip113: p.cip113, extraProtocols }),
    },
    p.auth,
    mergeSignerLists(p.signers, p.controllerSigners),
  );

  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: p.globalRefs,
    cip113: p.cip113,
    extraPlbInputs: p.items.map((i) => i.escrowUtxo),
    extraProtocols,
  });

  return {
    ...emptyPlanBase("Async.RecoverRequestEscrow"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: null },
  };
}

export interface BatchRequestItem {
  readonly requestUtxo: Utxo;
  readonly request: RequestDatum;
  readonly pairedEscrowUtxo?: Utxo;
  readonly topupLovelace?: bigint;
  /** Optional Tier-2 partial-fill remainder `carryLovelace` override (must be >= `minCarryRem`) */
  readonly remainderCarryLovelace?: bigint;
  /** Optional Tier-2 CIP-113 partial-fill remainder `RequestEscrowDatum` lovelace override */
  readonly remainderEscrowLovelace?: bigint;
}

export interface SettleBatchParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly items: readonly BatchRequestItem[];
  readonly settlerRewardAddress?: Address;
  readonly settlerRewardMinLovelace?: bigint;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `settlerSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly settlerSigners?: readonly Hash28[];
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly valuation?: ValuationTxInput;
  readonly liveE0?: bigint;
  readonly cip113?: Cip113TxContext;
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly providedScripts?: readonly HexString[];
}

export function buildSettleBatchTx(p: SettleBatchParams): TxPlan {
  const { config, state } = p;
  if (state.epoch !== null) {
    return buildEpochSettleBatchTx(p);
  }
  if (config.modules.epochLogic !== null) {
    throw new Error("SettleBatch: epoch-enabled vault (config.modules.epochLogic != null) requires state.epoch != null");
  }
  if (config.modules.batchLogic === null || config.modules.claimScript === null) {
    throw new Error("Vault requires batchLogic and claimScript for async settlement");
  }
  assertStateConfigAndSequence(config, state, "SettleBatch");
  const terms = config.terms;
  if (
    p.items.length < 1 ||
    p.items.length > terms.maxBatch ||
    terms.maxBatch > MAX_BATCH_HARD_CAP
  ) {
    throw new Error(
      `Batch item count (${p.items.length}) must be 1..${Math.min(terms.maxBatch, MAX_BATCH_HARD_CAP)}`,
    );
  }

  const snapped = snapTxValidity(p.txLower, p.txUpper, p.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;
  if (txLower >= txUpper) {
    throw new Error(`SettleBatch requires txLower < txUpper (${txLower} >= ${txUpper})`);
  }

  if (terms.fees.managementBps > 0n && state.fees !== null) {
    if (txUpper - txLower > terms.maxTxValidityMs) {
      throw new Error(
        `SettleBatch validity window (${txUpper - txLower}ms) exceeds maxTxValidityMs (${terms.maxTxValidityMs}ms)`,
      );
    }
  }

  const { effectiveFlags: effPause, pauseNext } = evalPause(state.pause, txLower);
  if ((effPause & PAUSE_ASYNC_REQUEST) !== 0) {
    throw new Error("Async request settlement is paused");
  }

  let depositsAllowedHealth: boolean;
  let effectiveExitBps: bigint;
  switch (state.health.kind) {
    case "Healthy":
      depositsAllowedHealth = true;
      effectiveExitBps = terms.fees.exitBps;
      break;
    case "Impaired":
      depositsAllowedHealth = false;
      effectiveExitBps = terms.fees.exitBps;
      break;
    case "Closing":
      if (state.health.insolvent) {
        throw new Error("Use buildInsolventWipeoutRedeemTx when vault is Closing(insolvent=true)");
      }
      depositsAllowedHealth = false;
      effectiveExitBps = 0n;
      break;
    case "Insolvent":
      throw new Error("Use buildInsolventWipeoutRedeemTx when vault is Insolvent");
  }

  const withdrawals: PlannedWithdrawal[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    p.configRef,
    p.globalRefs?.stateGuard,
    p.globalRefs?.requestGuard,
    p.globalRefs?.batchLogic,
  ];

  // Valuation v1 & NAV circuit breaker (`batch_logic.ak`)
  const owed0 = owedFeesOf(state.fees);
  let e0: bigint;
  if (terms.accountingProfile.kind === "DirectCustody") {
    if (state.managed !== null) {
      throw new Error("DirectCustody vault must have state.managed == null");
    }
    e0 = p.liveE0 ?? state.idleAssets;
  } else {
    if (state.managed === null) {
      throw new Error("ManagedVault must have state.managed != null");
    }
    const ap = terms.accountingProfile;
    if (p.valuation !== undefined) {
      const nav = resolvePortfolioNavFromValuation({
        valuation: p.valuation,
        vaultId: config.vaultId,
        underlying: terms.underlying,
        idleAssets: state.idleAssets,
        stateInputRef: p.stateUtxo.ref,
        strategyNonce: state.managed.strategyNonce,
        valuationValidator: ap.valuationValidator,
        maxValuationAgeMs: ap.maxValuationAgeMs,
        txLower,
        txUpper,
        withdrawals,
        refInputs,
        valuationValidatorRef: p.globalRefs?.valuationValidator,
      });
      e0 = nav.eTotal;
    } else if (p.liveE0 !== undefined) {
      e0 = p.liveE0;
    } else {
      throw new Error("ManagedVault SettleBatch requires valuation (ValuationTxInput)");
    }
    const eHold0 = e0 - owed0;
    if (ap.maxNavDeviationBps > 0n && state.economicSupply > 0n) {
      if (eHold0 <= 0n) {
        throw new Error("ManagedVault NAV circuit breaker failed: eHold0 <= 0");
      }
      if (
        !navWithinCircuitBreaker(
          eHold0,
          state.economicSupply,
          terms.virtualAssets,
          terms.virtualShares,
          state.managed.navAnchorNum,
          state.managed.navAnchorDen,
          ap.maxNavDeviationBps,
        )
      ) {
        throw new Error("ManagedVault NAV circuit breaker tripped");
      }
    }
  }

  const eHoldInit = e0 - owed0;
  if (!(eHoldInit > 0n || (eHoldInit === 0n && state.economicSupply === 0n))) {
    throw new Error("SettleBatch failed pre-batch dynamic solvency check");
  }

  const acc = accrueFees(
    e0,
    state.economicSupply,
    terms.virtualAssets,
    terms.virtualShares,
    state.health,
    terms.fees,
    state.fees,
    txLower,
  );
  if (!(acc.ePre > 0n || (acc.ePre === 0n && state.economicSupply === 0n))) {
    throw new Error("SettleBatch failed post-accrual solvency check");
  }

  // Sort items canonically by request_ref (mirrors batch_logic.ak!)
  const sorted = [...p.items].sort((a, b) => compareOutRef(a.requestUtxo.ref, b.requestUtxo.ref));
  for (let i = 1; i < sorted.length; i++) {
    if (compareOutRef(sorted[i - 1]!.requestUtxo.ref, sorted[i]!.requestUtxo.ref) === 0) {
      throw new Error("Duplicate requestUtxo in SettleBatch items");
    }
  }

  const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
  const uPlBase = terms.underlyingCip113?.programmableLogicBase ?? null;
  const sPlBase =
    terms.shareProfile.kind === "Cip113Programmable"
      ? terms.shareProfile.protocol.programmableLogicBase
      : null;

  let idleDelta = 0n;
  let eDelta = 0n;
  let feeTotal = 0n;
  let sOutTotal = 0n;
  let sInTotal = 0n;
  let settlerFeeTotal = 0n;
  let usedCip113ReqEscrow = false;

  const outputs: PlannedOutput[] = [];
  // Placeholder output 0 for continuing StateDatum
  outputs.push({
    address: p.stateUtxo.address,
    value: p.stateUtxo.value,
    datum: null,
    referenceScriptHash: null,
  });

  const entries: SettleEntry[] = [];
  const inputs: Utxo[] = [p.stateUtxo];
  const seenBatchRefs = new Set<string>([outRefKey(p.stateUtxo.ref)]);
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.batchLogic,
      }),
    },
  ];

  for (const item of sorted) {
    const rec = item.request.recovery;
    const body = item.request.economicBody;
    if (!hexEq(rec.vaultId, config.vaultId)) {
      throw new Error(`Batch request vaultId mismatch: ${rec.vaultId}`);
    }
    if (txUpper > rec.deadlinePosixMs) {
      throw new Error(
        `Batch request expired: txUpper (${txUpper}) > deadline (${rec.deadlinePosixMs})`,
      );
    }
    if (rec.deadlinePosixMs > txLower + terms.maxRequestTtlMs) {
      throw new Error(
        `Batch request deadline (${rec.deadlinePosixMs}) exceeds txLower + maxRequestTtlMs (${txLower + terms.maxRequestTtlMs})`,
      );
    }
    if (body.configVersion !== 0n && body.configVersion !== state.configVersion) {
      throw new Error(
        `Batch request configVersion (${body.configVersion}) !== state.configVersion (${state.configVersion})`,
      );
    }
    if (body.allowPartialFill || body.epochId !== null) {
      throw new Error(
        "Full-fill batch settlement does not support allowPartialFill or epochId; use epoch batch settlement for partial-fill epochs",
      );
    }
    if (!validUQtyPos(body.offered) || !validUQtyPos(body.minimumOutput)) {
      throw new Error("Batch request offered and minimumOutput must be positive UQty");
    }

    const reqKey = outRefKey(item.requestUtxo.ref);
    if (seenBatchRefs.has(reqKey)) {
      throw new Error(`Duplicate input OutRef in SettleBatch: ${reqKey}`);
    }
    seenBatchRefs.add(reqKey);
    inputs.push(item.requestUtxo);
    spendRedeemers.push({
      inputRef: item.requestUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.batchLogic,
      }),
    });

    const escPlBase = body.kind === "DepositExactGross" ? uPlBase : sPlBase;
    let escAda = 0n;
    if (escPlBase !== null) {
      if (!item.pairedEscrowUtxo) {
        throw new Error(
          `CIP-113 batch request ${reqKey} requires pairedEscrowUtxo`,
        );
      }
      const escKey = outRefKey(item.pairedEscrowUtxo.ref);
      if (seenBatchRefs.has(escKey)) {
        throw new Error(`Duplicate pairedEscrowUtxo in SettleBatch: ${escKey}`);
      }
      seenBatchRefs.add(escKey);
      inputs.push(item.pairedEscrowUtxo);
      escAda = item.pairedEscrowUtxo.value.lovelace;
      usedCip113ReqEscrow = true;
    } else if (item.pairedEscrowUtxo) {
      throw new Error(
        `Non-CIP-113 batch request ${outRefKey(item.requestUtxo.ref)} must not include pairedEscrowUtxo`,
      );
    }

    const topup = item.topupLovelace ?? 0n;
    if (!validUQty(topup)) throw new Error("SettleEntry topupLovelace out of UQty range");
    const pAda = body.carryLovelace + escAda + topup;
    settlerFeeTotal += body.settlerFee;

    let entAsset: Asset;
    let entQty: bigint;
    let entPlBase: Hash28 | null;

    if (body.kind === "DepositExactGross") {
      const q = quoteDeposit(
        acc.ePre,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        terms.fees.entryBps,
        body.offered,
      );
      if (q.net <= 0n || q.shares < body.minimumOutput) {
        throw new Error(
          `Batch deposit slippage/bound violation: net=${q.net}, shares=${q.shares}, min=${body.minimumOutput}`,
        );
      }
      entAsset = shareAsset;
      entQty = q.shares;
      entPlBase = sPlBase;
      idleDelta += body.offered;
      eDelta += q.net;
      feeTotal += q.fee;
      sOutTotal += entQty;
    } else {
      const q = quoteRedeem(
        acc.ePre,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        effectiveExitBps,
        body.offered,
      );
      if (q.gross <= 0n || q.net < body.minimumOutput) {
        throw new Error(
          `Batch redeem slippage/bound violation: gross=${q.gross}, net=${q.net}, min=${body.minimumOutput}`,
        );
      }
      entAsset = terms.underlying;
      entQty = q.net;
      entPlBase = uPlBase;
      idleDelta -= q.net;
      eDelta -= q.gross;
      feeTotal += q.fee;
      sInTotal += body.offered;
    }

    if (entPlBase !== null && !validPlbAddress(body.receiver, entPlBase, config.vaultId)) {
      throw new Error("CIP-113 batch receiver must be a valid non-aliasing PLB address");
    }

    const outIdx = outputs.length;
    entries.push({
      requestRef: item.requestUtxo.ref,
      outputIndex: outIdx,
      remainderOutput: null,
      topupLovelace: topup,
    });

    if (body.deliveryMode === "FundedClaim") {
      if (entPlBase === null) {
        outputs.push({
          address: {
            paymentCredential: { type: "Script", hash: config.modules.claimScript },
            stakeCredential: null,
          },
          value: addAssetToValue(mkValue(pAda), entAsset, entQty),
          datum: encodeClaimDatum({
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            vaultId: config.vaultId,
            requestRef: item.requestUtxo.ref,
            stateRef: p.stateUtxo.ref,
            asset: entAsset,
            economicQuantity: entQty,
            receiver: body.receiver,
            carriedLovelace: pAda,
          }),
          referenceScriptHash: null,
        });
      } else {
        // CIP-113 escrowed FundedClaim: ClaimDatum (pure ADA) + paired ClaimEscrowDatum (Tag 7 / #6.1280)
        // Enforce floor-aware min-UTxO split so neither output falls below Conway coinsPerUtxoByte!
        const minTotal = MIN_CIP113_ESCROWED_CLAIM_ADA + MIN_CIP113_CLAIM_ESCROW_ADA;
        if (pAda < minTotal) {
          const shortfall = minTotal - pAda;
          throw new Error(
            `CIP-113 escrowed FundedClaim pAda (${pAda}) is below required min-UTxO floor ${minTotal} ` +
              `(${MIN_CIP113_ESCROWED_CLAIM_ADA} claim + ${MIN_CIP113_CLAIM_ESCROW_ADA} escrow); ` +
              `provide topupLovelace >= ${topup + shortfall}`,
          );
        }
        const surplus = pAda - minTotal;
        const claimAda = MIN_CIP113_ESCROWED_CLAIM_ADA + surplus / 2n;
        const escOutAda = pAda - claimAda;
        outputs.push(
          {
            address: {
              paymentCredential: { type: "Script", hash: config.modules.claimScript },
              stakeCredential: null,
            },
            value: mkValue(claimAda),
            datum: encodeClaimDatum({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              vaultId: config.vaultId,
              requestRef: item.requestUtxo.ref,
              stateRef: p.stateUtxo.ref,
              asset: entAsset,
              economicQuantity: entQty,
              receiver: body.receiver,
              carriedLovelace: claimAda,
            }),
            referenceScriptHash: null,
          },
          {
            address: claimEscrowAddress(entPlBase, config.modules.claimScript),
            value: addAssetToValue(mkValue(escOutAda), entAsset, entQty),
            datum: encodeClaimEscrowDatum({
              magic: CVS_MAGIC_HEX,
              wireVersion: CVS_WIRE_VERSION,
              claimOutputIndex: outIdx,
              requestRef: item.requestUtxo.ref,
            }),
            referenceScriptHash: null,
          },
        );
      }
    } else {
      outputs.push({
        address: body.receiver,
        value: addAssetToValue(mkValue(pAda), entAsset, entQty),
        datum: encodeOutputReference(item.requestUtxo.ref),
        referenceScriptHash: null,
      });
    }
  }

  // Present-kind mode/pause/health gates (`batch_logic.ak`)
  const hasDeposits = sOutTotal > 0n;
  if (hasDeposits) {
    if (!depositsAllowedHealth) {
      throw new Error(`Async deposits blocked when vault health is ${state.health.kind}`);
    }
    if ((terms.executionModes & MODE_ASYNC_ENTRY) === 0) {
      throw new Error("Async entry is disabled in terms.executionModes");
    }
    if ((effPause & PAUSE_ENTRY) !== 0) {
      throw new Error("Vault entry is paused");
    }
  }
  if (sInTotal > 0n) {
    if ((terms.executionModes & MODE_ASYNC_EXIT) === 0) {
      throw new Error("Async exit is disabled in terms.executionModes");
    }
    if ((effPause & PAUSE_EXIT) !== 0) {
      throw new Error("Vault exit is paused");
    }
  }

  // Settler reward output with stake anti-aliasing & ADA min-UTxO floor (`batch_logic.ak`)
  let settlerRewardOutput: number | null = null;
  if (settlerFeeTotal > 0n) {
    if (!p.settlerRewardAddress) {
      throw new Error("settlerRewardAddress required when settlerFeeTotal > 0");
    }
    const rStake = p.settlerRewardAddress.stakeCredential;
    if (rStake !== null && rStake.credential.type === "Script") {
      const sh = rStake.credential.hash;
      if (
        hexEq(sh, config.vaultId) ||
        hexEq(sh, config.modules.claimScript) ||
        hexEq(sh, config.modules.requestGuard)
      ) {
        throw new Error(
          "settlerRewardAddress stake credential must not alias vaultId, claimScript, or requestGuard",
        );
      }
    }
    const minRewardAda = p.settlerRewardMinLovelace ?? 1_000_000n;
    settlerRewardOutput = outputs.length;
    outputs.push({
      address: p.settlerRewardAddress,
      value: mkValue(settlerFeeTotal > minRewardAda ? settlerFeeTotal : minRewardAda),
      datum: null,
      referenceScriptHash: null,
    });
  }

  // Aggregate accounting, solvency, UQty bounds & maxBacking (`batch_logic.ak`)
  if (sInTotal > state.economicSupply) {
    throw new Error(`Batch total redeemed shares (${sInTotal}) exceeds economicSupply (${state.economicSupply})`);
  }
  const idlePost = state.idleAssets + idleDelta;
  const ePost = acc.ePre + eDelta;
  const deltaS = sOutTotal - sInTotal;
  const sPost = state.economicSupply + deltaS;
  if (idlePost < 0n || !validUQty(idlePost)) {
    throw new Error(`Batch post-op idleAssets out of bounds: ${idlePost}`);
  }
  if (!(ePost > 0n || (ePost === 0n && sPost === 0n))) {
    throw new Error(`Batch post-op solvency violation: ePost=${ePost}, sPost=${sPost}`);
  }
  if ((hasDeposits && !validUQty(ePost)) || !validUQty(sPost)) {
    throw new Error("Batch post-op equity/supply overflowed UQty");
  }
  if (hasDeposits && terms.maxBacking !== null && ePost > terms.maxBacking) {
    throw new Error(`Batch deposits exceed maxBacking (${ePost} > ${terms.maxBacking})`);
  }

  let feesPost: FeeState | null = null;
  if (acc.feesPre !== null) {
    const owedNext = acc.feesPre.owedFees + feeTotal;
    if (!validUQty(owedNext)) throw new Error("owedFees overflowed UQty");
    const updated: FeeState = {
      ...acc.feesPre,
      owedFees: owedNext,
      feeMgmtRem: sPost === 0n ? 0n : acc.feesPre.feeMgmtRem,
    };
    feesPost =
      state.economicSupply === 0n && sPost > 0n
        ? ratchetHwmOnReentry(updated, ePost, sPost, terms.virtualAssets, terms.virtualShares)
        : updated;
  }

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    idleAssets: idlePost,
    economicSupply: sPost,
    pause: pauseNext,
    fees: feesPost,
  };
  const nextStateValue =
    terms.underlyingCip113 === null
      ? addAssetToValue(p.stateUtxo.value, terms.underlying, idleDelta)
      : p.stateUtxo.value;

  outputs[0] = {
    address: p.stateUtxo.address,
    value: nextStateValue,
    datum: encodeStateDatum(nextState),
    referenceScriptHash: null,
  };

  addWithdrawalDedup(withdrawals, {
    credential: { type: "Script", hash: config.modules.batchLogic },
    lovelace: 0n,
    redeemer: encodeBatchLogicRedeemer({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: config.vaultId,
      stateInputRef: p.stateUtxo.ref,
      stateOutput: 0,
      entries,
      settlerRewardOutput,
    }),
  });
  if (usedCip113ReqEscrow) {
    addWithdrawalDedup(withdrawals, {
      credential: { type: "Script", hash: config.modules.requestGuard },
      lovelace: 0n,
      redeemer: encodeRequestWithdrawRedeemer({
        kind: "SettlementConservation",
        batchLogic: config.modules.batchLogic,
      }),
    });
  }

  // CIP-113 companion custody UTxO update when underlying delta != 0
  wireCompanionCustodyDelta({
    underlyingCip113: terms.underlyingCip113,
    underlying: terms.underlying,
    vaultId: config.vaultId,
    stateInputRef: p.stateUtxo.ref,
    underlyingDelta: idleDelta,
    companionCustodyInputs: p.companionCustodyInputs,
    inputs,
    outputs,
    withdrawals,
    refInputs,
    vaultMintRef: p.globalRefs?.vaultMint,
    contextLabel: "CIP-113 batch",
  });

  // Zero-net-mint safe share delta (non-null Plutus V3 CIP-113 redeemers!)
  const mints: PlannedMint[] = [];
  wireShareSupplyDelta({
    vaultId: config.vaultId,
    shareProfile: terms.shareProfile,
    stateInputRef: p.stateUtxo.ref,
    delta: deltaS,
    mints,
    withdrawals,
    refInputs,
    vaultMintRef: p.globalRefs?.vaultMint,
    cip113: p.cip113,
  });

  // Settler auth witnesses (appended at END of outputs!)
  const requiredSigners: Hash28[] = [];
  applyRoleAuthWitness(
    {
      inputs,
      outputs,
      withdrawals,
      spendRedeemers,
      requiredSigners,
      refInputs,
      plbScriptHashes: collectPlbBases({
        underlyingCip113: terms.underlyingCip113,
        shareProfile: terms.shareProfile,
        cip113: p.cip113,
      }),
    },
    p.auth,
    mergeSignerLists(p.signers, p.settlerSigners),
  );

  // Unified CIP-113 PLB wiring (handles zero-idleDelta netted batches AND both underlying/share rails!)
  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: p.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile,
    mintedOrBurnedShares: deltaS !== 0n,
    cip113: p.cip113,
  });

  return {
    ...emptyPlanBase("Async.SettleBatch"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(p.providedScripts && p.providedScripts.length > 0
      ? { providedScripts: [...p.providedScripts] }
      : {}),
  };
}

export interface ClaimDeliveryItem {
  readonly claimUtxo: Utxo;
  readonly pairedEscrowUtxo?: Utxo;
  readonly receiver: Address;
  readonly topupLovelace?: bigint;
  readonly cip113Protocol?: Cip113ProtocolRef;
  readonly cip113?: Cip113AssetContext;
}

export interface DeliverClaimsParams {
  readonly claimScriptHash: Hash28;
  readonly items: readonly ClaimDeliveryItem[];
  readonly cip113Protocol?: Cip113ProtocolRef;
  readonly cip113Asset?: Cip113AssetContext;
  readonly cip113?: Cip113TxContext;
  readonly globalRefs?: GlobalReferenceScripts;
}

export function buildDeliverClaimsTx(params: DeliverClaimsParams): TxPlan {
  if (params.items.length < 1 || params.items.length > MAX_CLAIMS_PER_TX) {
    throw new Error(
      `DeliverClaims items length (${params.items.length}) must be 1..${MAX_CLAIMS_PER_TX}`,
    );
  }
  const sorted = [...params.items].sort((a, b) => compareOutRef(a.claimUtxo.ref, b.claimUtxo.ref));
  for (let i = 1; i < sorted.length; i++) {
    if (compareOutRef(sorted[i - 1]!.claimUtxo.ref, sorted[i]!.claimUtxo.ref) === 0) {
      throw new Error("Duplicate claimUtxo in DeliverClaims items");
    }
  }

  const inputs: Utxo[] = [];
  const outputs: PlannedOutput[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [];
  const withdrawals: PlannedWithdrawal[] = [];
  const refInputs: (OutputReference | undefined)[] = [params.globalRefs?.claimScript];
  const entries = [];
  const extraPlbInputs: Utxo[] = [];
  const extraProtocols: (Cip113AssetContext & { readonly protocol: Cip113ProtocolRef })[] = [];

  if (params.cip113Protocol) {
    appendCip113ContextsForProtocol(
      extraProtocols,
      params.cip113Protocol,
      params.cip113Asset,
      params.cip113,
    );
  }

  const seenInputRefs = new Set<string>();
  const itemProtocols = new Map<string, Cip113ProtocolRef>();

  for (const item of sorted) {
    const claimKey = outRefKey(item.claimUtxo.ref);
    if (seenInputRefs.has(claimKey)) {
      throw new Error(`Duplicate input OutRef in DeliverClaims items: ${claimKey}`);
    }
    seenInputRefs.add(claimKey);
    inputs.push(item.claimUtxo);
    spendRedeemers.push({
      inputRef: item.claimUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: params.claimScriptHash,
      }),
    });
    let val = item.claimUtxo.value;
    if (item.pairedEscrowUtxo) {
      const escKey = outRefKey(item.pairedEscrowUtxo.ref);
      if (seenInputRefs.has(escKey)) {
        throw new Error(`Duplicate pairedEscrowUtxo in DeliverClaims items: ${escKey}`);
      }
      seenInputRefs.add(escKey);
      inputs.push(item.pairedEscrowUtxo);
      extraPlbInputs.push(item.pairedEscrowUtxo);
      val = mergeValues(val, item.pairedEscrowUtxo.value);
      if (item.cip113Protocol) {
        extraProtocols.push({ ...(item.cip113 ?? {}), protocol: item.cip113Protocol });
        itemProtocols.set(
          item.cip113Protocol.programmableLogicBase.toLowerCase(),
          item.cip113Protocol,
        );
      } else if (!params.cip113Protocol && !(params.cip113?.extraProtocols?.length)) {
        throw new Error(
          `DeliverClaims item ${claimKey} with pairedEscrowUtxo requires cip113Protocol`,
        );
      }
    }
    const topup = item.topupLovelace ?? 0n;
    if (!validUQty(topup)) throw new Error("DeliverEntry topupLovelace out of UQty range");
    if (topup > 0n) val = addAssetToValue(val, { kind: "Ada" }, topup);

    const outIdx = outputs.length;
    outputs.push({
      address: item.receiver,
      value: val,
      datum: encodeOutputReference(item.claimUtxo.ref),
      referenceScriptHash: null,
    });
    entries.push({ claimRef: item.claimUtxo.ref, receiverOutput: outIdx, topupLovelace: topup });
  }

  const hasTopLevelAssetCtx =
    params.cip113Asset !== undefined ||
    params.cip113?.underlying !== undefined ||
    params.cip113?.share !== undefined;
  if (extraPlbInputs.length > 0 && !params.cip113Protocol && hasTopLevelAssetCtx) {
    if (itemProtocols.size === 1) {
      const onlyProto = [...itemProtocols.values()][0]!;
      appendCip113ContextsForProtocol(
        extraProtocols,
        onlyProto,
        params.cip113Asset,
        params.cip113,
      );
    } else {
      throw new Error(
        "DeliverClaims: top-level cip113Asset or cip113.{underlying,share} requires cip113Protocol (or a single shared item cip113Protocol)",
      );
    }
  }

  withdrawals.push({
    credential: { type: "Script", hash: params.claimScriptHash },
    lovelace: 0n,
    redeemer: encodeClaimLogicRedeemer({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      entries,
    }),
  });

  if (extraPlbInputs.length > 0) {
    wireCip113PlbSpend({
      inputs,
      spendRedeemers,
      withdrawals,
      refInputs,
      globalRefs: params.globalRefs,
      cip113: params.cip113,
      extraPlbInputs,
      extraProtocols,
    });
  }

  return {
    ...emptyPlanBase("Async.DeliverClaims"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
  };
}

// ----------------------------------------------------------------------------
// 4. Admin, Metadata & Lifecycle Builders (`admin_logic`, `config_guard`, `metadata_guard`, `lifecycle_logic`)
// ----------------------------------------------------------------------------

export interface CollectFeesParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly mode: "ClaimUnderlying" | "ClaimFeeShares";
  readonly amount: bigint;
  readonly feeOutputLovelace?: bigint;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  readonly signers?: readonly Hash28[];
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly providedScripts?: readonly HexString[];
}

export function buildCollectFeesTx(params: CollectFeesParams): TxPlan {
  const { config, state } = params;
  const terms = config.terms;
  assertStateConfigAndSequence(config, state, "CollectFees");
  if (state.fees === null) throw new Error("StateDatum.fees is None");

  const { txLower, txUpper } = snapTxValidity(
    params.txLower ?? null,
    params.txUpper ?? null,
    params.slotConfig,
  );
  const { pauseNext } = evalPause(state.pause, txLower);

  const claim: FeeClaimMode =
    params.mode === "ClaimUnderlying"
      ? { kind: "ClaimUnderlying", amount: params.amount, feeOutput: 1 }
      : { kind: "ClaimFeeShares", amount: params.amount, feeOutput: 1 };

  const feeAddr = resolveFeeOutputAddress(
    terms.fees.feeRecipient,
    params.mode === "ClaimFeeShares",
    terms.underlyingCip113,
    terms.shareProfile,
    config.vaultId,
  );
  const tagDatum = encodeOutputReference(params.stateUtxo.ref);

  let idlePost = state.idleAssets;
  let supplyPost = state.economicSupply;
  let feesPost: FeeState | null = state.fees;
  let mintDelta = 0n;
  let feeOutVal = mkValue(params.feeOutputLovelace ?? 2_000_000n);

  if (params.mode === "ClaimUnderlying") {
    if (
      state.health.kind === "Insolvent" ||
      (state.health.kind === "Closing" && state.health.insolvent)
    ) {
      throw new Error("ClaimUnderlying is forbidden when vault is Insolvent or Closing(insolvent)");
    }
    const maxClaim =
      state.fees.owedFees < state.idleAssets ? state.fees.owedFees : state.idleAssets;
    if (params.amount < 1n || params.amount > maxClaim) {
      throw new Error(`ClaimUnderlying amount (${params.amount}) must be in [1, ${maxClaim}]`);
    }
    idlePost = state.idleAssets - params.amount;
    feesPost = { ...state.fees, owedFees: state.fees.owedFees - params.amount };
    if (terms.underlying.kind === "Ada") {
      const minAda = params.feeOutputLovelace ?? 1_500_000n;
      feeOutVal = mkValue(params.amount > minAda ? params.amount : minAda);
    } else {
      feeOutVal = addAssetToValue(feeOutVal, terms.underlying, params.amount);
    }
  } else {
    if (terms.accountingProfile.kind !== "DirectCustody") {
      throw new Error("ClaimFeeShares is forbidden on ManagedVault (DirectCustody only)");
    }
    if (state.health.kind !== "Healthy") {
      throw new Error("ClaimFeeShares requires Healthy vault state");
    }
    if (state.epoch !== null && state.epoch.phase === "EpochReady") {
      throw new Error("ClaimFeeShares is forbidden during EpochReady");
    }
    if (terms.fees.managementBps > 0n) {
      if (txLower === null || txUpper === null || txLower >= txUpper) {
        throw new Error(
          "ClaimFeeShares with active managementBps requires finite [txLower, txUpper)",
        );
      }
      if (txUpper - txLower > terms.maxTxValidityMs) {
        throw new Error("ClaimFeeShares validity window exceeds maxTxValidityMs");
      }
    }
    const acc = accrueFees(
      state.idleAssets,
      state.economicSupply,
      terms.virtualAssets,
      terms.virtualShares,
      state.health,
      terms.fees,
      state.fees,
      txLower,
    );
    const res = calcClaimFeeShares(
      state.idleAssets,
      state.economicSupply,
      terms.virtualAssets,
      terms.virtualShares,
      acc.feesPre!.owedFees,
      params.amount,
      acc.feesPre,
    );
    supplyPost = res.supplyNext;
    feesPost = res.feesPost ?? null;
    mintDelta = res.feeShares;
    const shareAsset = shareAssetOf(config.vaultId, terms.shareProfile);
    feeOutVal = addAssetToValue(feeOutVal, shareAsset, res.feeShares);
  }

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    idleAssets: idlePost,
    economicSupply: supplyPost,
    pause: pauseNext,
    fees: feesPost,
  };
  const nextStateVal =
    terms.underlyingCip113 === null
      ? addAssetToValue(params.stateUtxo.value, terms.underlying, idlePost - state.idleAssets)
      : params.stateUtxo.value;

  const inputs: Utxo[] = [params.stateUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: params.stateUtxo.address,
      value: nextStateVal,
      datum: encodeStateDatum(nextState),
      referenceScriptHash: null,
    },
    { address: feeAddr, value: feeOutVal, datum: tagDatum, referenceScriptHash: null },
  ];
  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.adminLogic },
      lovelace: 0n,
      redeemer: encodeAdminLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: params.stateUtxo.ref,
        stateOutput: 0,
        action: { kind: "CollectFees", claim },
      }),
    },
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: params.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.adminLogic,
      }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    params.configRef,
    params.globalRefs?.stateGuard,
    params.globalRefs?.adminLogic,
  ];
  const mints: PlannedMint[] = [];

  wireShareSupplyDelta({
    vaultId: config.vaultId,
    shareProfile: terms.shareProfile,
    stateInputRef: params.stateUtxo.ref,
    delta: mintDelta,
    mints,
    withdrawals,
    refInputs,
    vaultMintRef: params.globalRefs?.vaultMint,
    cip113: params.cip113,
  });

  wireCompanionCustodyDelta({
    underlyingCip113: terms.underlyingCip113,
    underlying: terms.underlying,
    vaultId: config.vaultId,
    stateInputRef: params.stateUtxo.ref,
    underlyingDelta: idlePost - state.idleAssets,
    companionCustodyInputs: params.companionCustodyInputs,
    inputs,
    outputs,
    withdrawals,
    refInputs,
    vaultMintRef: params.globalRefs?.vaultMint,
    contextLabel: "CIP-113 ClaimUnderlying",
  });

  applyRoleAuthWitness(
    {
      inputs,
      outputs,
      withdrawals,
      spendRedeemers,
      requiredSigners,
      refInputs,
      plbScriptHashes: collectPlbBases({
        underlyingCip113: terms.underlyingCip113,
        shareProfile: terms.shareProfile,
        cip113: params.cip113,
      }),
    },
    params.auth,
    params.signers,
  );

  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: params.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile,
    mintedOrBurnedShares: mintDelta !== 0n,
    cip113: params.cip113,
  });

  return {
    ...emptyPlanBase(`Admin.CollectFees.${params.mode}`),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(params.providedScripts && params.providedScripts.length > 0
      ? { providedScripts: [...params.providedScripts] }
      : {}),
  };
}

export interface TopUpReserveParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly addedLovelace: bigint;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Permissionless storage reserve top-up (`admin_logic.ak`).
 */
export function buildTopUpReserveTx(p: TopUpReserveParams): TxPlan {
  const { config, state } = p;
  assertStateConfigAndSequence(config, state, "TopUpReserve");
  if (p.addedLovelace < 1n || p.addedLovelace < config.governance.minReserveTopupLovelace) {
    throw new Error(
      `TopUpReserve addedLovelace (${p.addedLovelace}) must be >= minReserveTopupLovelace (${config.governance.minReserveTopupLovelace})`,
    );
  }
  const newStorage = state.storageLovelace + p.addedLovelace;
  if (!validUQty(newStorage)) {
    throw new Error("TopUpReserve new storageLovelace overflowed UQty");
  }
  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  const { pauseNext } = evalPause(state.pause, txLower);

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    storageLovelace: newStorage,
    pause: pauseNext,
  };

  return {
    ...emptyPlanBase("Admin.TopUpReserve"),
    inputs: [p.stateUtxo],
    referenceInputs: collectRefInputs([
      p.configRef,
      p.globalRefs?.stateGuard,
      p.globalRefs?.adminLogic,
    ]),
    outputs: [
      {
        address: p.stateUtxo.address,
        value: addAssetToValue(p.stateUtxo.value, { kind: "Ada" }, p.addedLovelace),
        datum: encodeStateDatum(nextState),
        referenceScriptHash: null,
      },
    ],
    withdrawals: [
      {
        credential: { type: "Script", hash: config.modules.adminLogic },
        lovelace: 0n,
        redeemer: encodeAdminLogicRedeemer({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: config.vaultId,
          stateInputRef: p.stateUtxo.ref,
          stateOutput: 0,
          action: { kind: "TopUpReserve", addedLovelace: p.addedLovelace },
        }),
      },
    ],
    spendRedeemers: [
      {
        inputRef: p.stateUtxo.ref,
        redeemer: encodeGuardRedeemer({
          kind: "DelegateToLogic",
          logicScript: config.modules.adminLogic,
        }),
      },
    ],
    validityRange: { validFrom: txLower, validTo: txUpper },
  };
}

export interface SetPauseParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly newFlags: number; // 0..15
  readonly expiresAt: bigint | null;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `pauseSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly pauseSigners?: readonly Hash28[];
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Bounded operational pause control (`admin_logic.ak`).
 */
export function buildSetPauseTx(p: SetPauseParams): TxPlan {
  const { config, state } = p;
  assertStateConfigAndSequence(config, state, "SetPause");
  if (config.governance.pauseAuthority === null) {
    throw new Error("Vault has governance.pauseAuthority == null");
  }
  if (!Number.isSafeInteger(p.newFlags) || p.newFlags < 0 || p.newFlags > 15) {
    throw new Error(`SetPause newFlags (${p.newFlags}) must be integer 0..15`);
  }

  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);

  let nextPause: PauseState | null;
  if (p.newFlags === 0) {
    if (p.expiresAt !== null) {
      throw new Error("SetPause newFlags === 0 requires expiresAt === null");
    }
    nextPause = null;
  } else {
    if (p.expiresAt === null) {
      throw new Error("SetPause newFlags 1..15 requires non-null expiresAt");
    }
    if (txUpper === null) {
      throw new Error("SetPause newFlags 1..15 requires finite txUpper");
    }
    if (
      p.expiresAt <= txUpper ||
      p.expiresAt > txUpper + config.governance.maxPauseDurationMs ||
      !validPosixMs(p.expiresAt)
    ) {
      throw new Error(
        `SetPause expiresAt (${p.expiresAt}) must satisfy txUpper (${txUpper}) < expiresAt <= txUpper + maxPauseDurationMs (${txUpper + config.governance.maxPauseDurationMs})`,
      );
    }
    nextPause = { flags: p.newFlags, expiresAt: p.expiresAt };
  }

  const pauseUnchanged =
    (nextPause === null && state.pause === null) ||
    (nextPause !== null &&
      state.pause !== null &&
      nextPause.flags === state.pause.flags &&
      nextPause.expiresAt === state.pause.expiresAt);
  if (pauseUnchanged) {
    throw new Error("SetPause nextPause must differ from current state.pause");
  }

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    pause: nextPause,
  };

  const inputs: Utxo[] = [p.stateUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: p.stateUtxo.address,
      value: p.stateUtxo.value,
      datum: encodeStateDatum(nextState),
      referenceScriptHash: null,
    },
  ];
  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.adminLogic },
      lovelace: 0n,
      redeemer: encodeAdminLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: p.stateUtxo.ref,
        stateOutput: 0,
        action: { kind: "SetPause", newFlags: p.newFlags, expiresAt: p.expiresAt },
      }),
    },
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.adminLogic,
      }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    p.configRef,
    p.globalRefs?.stateGuard,
    p.globalRefs?.adminLogic,
  ];

  applyRoleAuthWitness(
    { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
    p.auth,
    mergeSignerLists(p.signers, p.pauseSigners),
  );

  return {
    ...emptyPlanBase("Admin.SetPause"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: txUpper },
  };
}

export interface InsolventWipeoutRedeemParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly exactShares: bigint;
  readonly receiver?: Address;
  readonly receiverLovelace?: bigint;
  readonly userInputs: readonly Utxo[];
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly valuation?: ValuationTxInput;
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly providedScripts?: readonly HexString[];
}

export function buildInsolventWipeoutRedeemTx(params: InsolventWipeoutRedeemParams): TxPlan {
  const { config, state } = params;
  const terms = config.terms;
  assertStateConfigAndSequence(config, state, "InsolventWipeoutRedeem");
  if (state.epoch !== null && state.epoch.phase !== "EpochOpen") {
    throw new Error("InsolventWipeoutRedeem requires epoch == None or EpochOpen");
  }

  const { txLower, txUpper } = snapTxValidity(
    params.txLower ?? null,
    params.txUpper ?? null,
    params.slotConfig,
  );
  const { pauseNext } = evalPause(state.pause, txLower);

  const withdrawals: PlannedWithdrawal[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    params.configRef,
    params.globalRefs?.stateGuard,
    params.globalRefs?.adminLogic,
  ];

  // Solvent Closing(_, false) dust-burn verification (`admin_logic.ak`)
  if (state.health.kind === "Closing" && !state.health.insolvent) {
    if (txLower === null || txLower < state.health.closeAfter) {
      throw new Error(
        `Solvent Closing wipeout requires txLower >= closeAfter (${state.health.closeAfter})`,
      );
    }
    let e0: bigint;
    if (state.managed === null) {
      e0 = state.idleAssets;
    } else {
      const oracleFree =
        state.managed.deployedValue === 0n &&
        state.managed.liabilities === 0n &&
        state.managed.positionSlots.length === 0 &&
        terms.underlyingCip113 === null &&
        stateOnlyHasStateBeacon(params.stateUtxo.value, config.vaultId, terms.underlying);
      if (oracleFree) {
        e0 = state.idleAssets;
      } else {
        if (terms.accountingProfile.kind !== "ManagedVault") {
          throw new Error("StateDatum.managed != null requires ManagedVault accountingProfile");
        }
        if (!params.valuation) {
          throw new Error(
            "Non-oracle-free solvent Closing(false) ManagedVault wipeout requires valuation",
          );
        }
        if (txUpper === null || txLower >= txUpper) {
          throw new Error(
            "Non-oracle-free solvent Closing(false) ManagedVault wipeout requires finite [txLower, txUpper)",
          );
        }
        e0 = resolvePortfolioNavFromValuation({
          valuation: params.valuation,
          vaultId: config.vaultId,
          underlying: terms.underlying,
          idleAssets: state.idleAssets,
          stateInputRef: params.stateUtxo.ref,
          strategyNonce: state.managed.strategyNonce,
          valuationValidator: terms.accountingProfile.valuationValidator,
          maxValuationAgeMs: terms.accountingProfile.maxValuationAgeMs,
          txLower,
          txUpper,
          withdrawals,
          refInputs,
          valuationValidatorRef: params.globalRefs?.valuationValidator,
        }).eTotal;
      }
    }
    const eHold = e0 - owedFeesOf(state.fees);
    const isDust =
      eHold <= 0n ||
      quoteRedeem(
        eHold,
        state.economicSupply,
        terms.virtualAssets,
        terms.virtualShares,
        0n,
        state.economicSupply,
      ).net === 0n;
    if (!isDust) {
      throw new Error("Solvent Closing(false) wipeout only allowed when remaining equity is dust/zero");
    }
  }

  const { assetsOut, isInsolventMode } = calcWipeoutRedeem(
    state.idleAssets,
    state.economicSupply,
    owedFeesOf(state.fees),
    state.health,
    params.exactShares,
  );
  const sPost = state.economicSupply - params.exactShares;
  const feesPost: FeeState | null =
    state.fees === null
      ? null
      : isInsolventMode
        ? { ...state.fees, owedFees: 0n, feeMgmtRem: 0n }
        : { ...state.fees, feeMgmtRem: sPost === 0n ? 0n : state.fees.feeMgmtRem };

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    idleAssets: state.idleAssets - assetsOut,
    economicSupply: sPost,
    pause: pauseNext,
    fees: feesPost,
  };
  const nextStateVal =
    terms.underlyingCip113 === null
      ? addAssetToValue(params.stateUtxo.value, terms.underlying, -assetsOut)
      : params.stateUtxo.value;

  const inputs: Utxo[] = [params.stateUtxo, ...params.userInputs];
  const outputs: PlannedOutput[] = [
    {
      address: params.stateUtxo.address,
      value: nextStateVal,
      datum: encodeStateDatum(nextState),
      referenceScriptHash: null,
    },
  ];

  let receiverOutput: number | null = null;
  if (assetsOut > 0n) {
    if (!params.receiver) throw new Error("receiver required when wipeout assetsOut > 0");
    if (
      terms.underlyingCip113 !== null &&
      !validPlbAddress(params.receiver, terms.underlyingCip113.programmableLogicBase, config.vaultId)
    ) {
      throw new Error("CIP-113 wipeout receiver must be a valid non-aliasing PLB address");
    }
    const minAda = params.receiverLovelace ?? 1_000_000n;
    receiverOutput = 1;
    outputs.push({
      address: params.receiver,
      value:
        terms.underlying.kind === "Ada"
          ? mkValue(assetsOut > minAda ? assetsOut : minAda)
          : addAssetToValue(mkValue(params.receiverLovelace ?? 2_000_000n), terms.underlying, assetsOut),
      datum: null,
      referenceScriptHash: null,
    });

    // CIP-113 companion custody update ONLY when assetsOut > 0n!
    // When assetsOut === 0n, Withdraw(Script(vaultId)) is STRICTLY omitted (`custody.ak`)!
    wireCompanionCustodyDelta({
      underlyingCip113: terms.underlyingCip113,
      underlying: terms.underlying,
      vaultId: config.vaultId,
      stateInputRef: params.stateUtxo.ref,
      underlyingDelta: -assetsOut,
      companionCustodyInputs: params.companionCustodyInputs,
      inputs,
      outputs,
      withdrawals,
      refInputs,
      vaultMintRef: params.globalRefs?.vaultMint,
      contextLabel: "CIP-113 wipeout with assetsOut > 0",
    });
  }

  addWithdrawalDedup(withdrawals, {
    credential: { type: "Script", hash: config.modules.adminLogic },
    lovelace: 0n,
    redeemer: encodeAdminLogicRedeemer({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: config.vaultId,
      stateInputRef: params.stateUtxo.ref,
      stateOutput: 0,
      action: { kind: "InsolventWipeoutRedeem", exactShares: params.exactShares, receiverOutput },
    }),
  });

  const mints: PlannedMint[] = [];
  wireShareSupplyDelta({
    vaultId: config.vaultId,
    shareProfile: terms.shareProfile,
    stateInputRef: params.stateUtxo.ref,
    delta: -params.exactShares,
    mints,
    withdrawals,
    refInputs,
    vaultMintRef: params.globalRefs?.vaultMint,
    cip113: params.cip113,
  });

  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: params.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.adminLogic,
      }),
    },
  ];

  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: params.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    shareProfile: terms.shareProfile,
    mintedOrBurnedShares: true,
    cip113: params.cip113,
  });

  return {
    ...emptyPlanBase("Admin.InsolventWipeoutRedeem"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(params.providedScripts && params.providedScripts.length > 0
      ? { providedScripts: [...params.providedScripts] }
      : {}),
  };
}

export interface RecapitalizeParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly amount: bigint;
  readonly donorInputs?: readonly Utxo[];
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly cip113?: Cip113TxContext;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Permissionless vault recapitalization in `Impaired` or `Insolvent` health (`admin_logic.ak`).
 */
export function buildRecapitalizeTx(p: RecapitalizeParams): TxPlan {
  const { config, state } = p;
  const terms = config.terms;
  assertStateConfigAndSequence(config, state, "Recapitalize");
  if (state.epoch !== null && state.epoch.phase !== "EpochOpen") {
    throw new Error("Recapitalize requires epoch == None or EpochOpen");
  }
  if (state.health.kind !== "Impaired" && state.health.kind !== "Insolvent") {
    throw new Error("Recapitalize requires vault health to be Impaired or Insolvent");
  }
  if (!validUQtyPos(p.amount)) {
    throw new Error("Recapitalize amount must be positive UQty");
  }
  const idlePost = state.idleAssets + p.amount;
  if (!validUQty(idlePost)) {
    throw new Error("Recapitalize idleAssets overflowed UQty");
  }

  const { txLower, txUpper } = snapTxValidity(p.txLower ?? null, p.txUpper ?? null, p.slotConfig);
  const { pauseNext } = evalPause(state.pause, txLower);

  const owed0 = owedFeesOf(state.fees);
  let managedNext: ManagedState | null = state.managed;
  if (state.managed !== null) {
    const eA = idlePost + state.managed.deployedValue - state.managed.liabilities - owed0;
    const newNum = eA + terms.virtualAssets;
    const newDen = state.economicSupply + terms.virtualShares;
    if (eA > 0n && validUQty(newNum) && validUQty(newDen)) {
      managedNext = {
        ...state.managed,
        navAnchorNum: newNum,
        navAnchorDen: newDen,
      };
    }
  }

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    idleAssets: idlePost,
    pause: pauseNext,
    managed: managedNext,
  };

  const nextStateVal =
    terms.underlyingCip113 === null
      ? addAssetToValue(p.stateUtxo.value, terms.underlying, p.amount)
      : p.stateUtxo.value;

  const inputs: Utxo[] = [p.stateUtxo, ...(p.donorInputs ?? [])];
  const outputs: PlannedOutput[] = [
    {
      address: p.stateUtxo.address,
      value: nextStateVal,
      datum: encodeStateDatum(nextState),
      referenceScriptHash: null,
    },
  ];
  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.adminLogic },
      lovelace: 0n,
      redeemer: encodeAdminLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: p.stateUtxo.ref,
        stateOutput: 0,
        action: { kind: "Recapitalize", amount: p.amount },
      }),
    },
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.adminLogic,
      }),
    },
  ];
  const refInputs: (OutputReference | undefined)[] = [
    p.configRef,
    p.globalRefs?.stateGuard,
    p.globalRefs?.adminLogic,
  ];

  wireCompanionCustodyDelta({
    underlyingCip113: terms.underlyingCip113,
    underlying: terms.underlying,
    vaultId: config.vaultId,
    stateInputRef: p.stateUtxo.ref,
    underlyingDelta: p.amount,
    companionCustodyInputs: p.companionCustodyInputs,
    inputs,
    outputs,
    withdrawals,
    refInputs,
    vaultMintRef: p.globalRefs?.vaultMint,
    contextLabel: "CIP-113 Recapitalize",
  });

  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: p.globalRefs,
    underlyingCip113: terms.underlyingCip113,
    underlyingPolicy: terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
    cip113: p.cip113,
  });

  return {
    ...emptyPlanBase("Admin.Recapitalize"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    validityRange: { validFrom: txLower, validTo: txUpper },
  };
}

export interface SetHealthParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly newHealth: HealthState;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  readonly signers?: readonly Hash28[];
  /**
   * Backwards-compatible alias for `signers` (merged when both are provided).
   * @deprecated Use `signers` (or `auth`) instead.
   */
  readonly adminSigners?: readonly Hash28[];
  readonly valuation?: ValuationTxInput;
  readonly txLower?: bigint;
  readonly txUpper?: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

export function buildSetHealthTx(params: SetHealthParams): TxPlan {
  const { config, state } = params;
  const terms = config.terms;
  assertStateConfigAndSequence(config, state, "SetHealth");
  if (params.newHealth.kind === "Insolvent") {
    throw new Error("SetHealth cannot transition to Insolvent; use CheckpointNAV");
  }
  if (params.newHealth.kind === "Impaired") {
    if (config.governance.admin === null && config.governance.manager === null) {
      throw new Error(
        "SetHealth(Impaired) requires governance.admin != null or governance.manager != null",
      );
    }
  } else if (config.governance.admin === null) {
    throw new Error(`SetHealth(${params.newHealth.kind}) requires governance.admin != null`);
  }
  if (state.health.kind === "Closing") {
    throw new Error("Closing health state is terminal and cannot transition via SetHealth");
  }
  if (params.newHealth.kind === state.health.kind) {
    throw new Error(`SetHealth newHealth (${params.newHealth.kind}) must differ from current health`);
  }

  const { txLower, txUpper } = snapTxValidity(
    params.txLower ?? null,
    params.txUpper ?? null,
    params.slotConfig,
  );
  const { pauseNext } = evalPause(state.pause, txLower);

  const inputs: Utxo[] = [params.stateUtxo];
  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.adminLogic },
      lovelace: 0n,
      redeemer: encodeAdminLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: params.stateUtxo.ref,
        stateOutput: 0,
        action: { kind: "SetHealth", newHealth: params.newHealth },
      }),
    },
  ];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: params.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.adminLogic,
      }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    params.configRef,
    params.globalRefs?.stateGuard,
    params.globalRefs?.adminLogic,
  ];

  let nextFees: FeeState | null = state.fees;
  let nextManaged: ManagedState | null = state.managed;

  switch (params.newHealth.kind) {
    case "Impaired":
      if (state.health.kind !== "Healthy") {
        throw new Error("SetHealth(Impaired) requires current health == Healthy");
      }
      if (state.epoch !== null && state.epoch.phase === "EpochReady") {
        throw new Error("SetHealth(Impaired) is blocked during EpochReady");
      }
      break;

    case "Healthy": {
      if (state.health.kind !== "Impaired" && state.health.kind !== "Insolvent") {
        throw new Error("SetHealth(Healthy) requires current health == Impaired or Insolvent");
      }
      if (state.epoch !== null && state.epoch.phase !== "EpochOpen") {
        throw new Error("SetHealth(Healthy) requires epoch == None or EpochOpen");
      }
      if (txLower === null || txUpper === null || txLower >= txUpper || !validPosixMs(txLower)) {
        throw new Error("SetHealth(Healthy) requires finite validity window [txLower, txUpper)");
      }
      if (terms.fees.managementBps > 0n && state.fees !== null) {
        if (txUpper - txLower > terms.maxTxValidityMs) {
          throw new Error("SetHealth(Healthy) validity window exceeds maxTxValidityMs");
        }
      }
      if (state.fees !== null) {
        if (txLower < state.fees.lastFeeTimestamp) {
          throw new Error("SetHealth(Healthy) txLower must be >= state.fees.lastFeeTimestamp");
        }
        nextFees = { ...state.fees, lastFeeTimestamp: txLower };
      }

      const owed0 = owedFeesOf(state.fees);
      let eTotal: bigint;
      let totalLiabilities = 0n;
      if (terms.accountingProfile.kind === "ManagedVault") {
        if (state.managed === null) {
          throw new Error("ManagedVault SetHealth(Healthy) requires state.managed != null");
        }
        if (!params.valuation) {
          throw new Error("ManagedVault SetHealth(Healthy) requires valuation (ValuationTxInput)");
        }
        const nav = resolvePortfolioNavFromValuation({
          valuation: params.valuation,
          vaultId: config.vaultId,
          underlying: terms.underlying,
          idleAssets: state.idleAssets,
          stateInputRef: params.stateUtxo.ref,
          strategyNonce: state.managed.strategyNonce,
          valuationValidator: terms.accountingProfile.valuationValidator,
          maxValuationAgeMs: terms.accountingProfile.maxValuationAgeMs,
          txLower,
          txUpper,
          withdrawals,
          refInputs,
          valuationValidatorRef: params.globalRefs?.valuationValidator,
        });
        eTotal = nav.eTotal;
        totalLiabilities = nav.totalLiabilities;
      } else {
        eTotal = state.idleAssets;
      }

      const eHold = eTotal - owed0;
      if (eHold <= 0n) {
        throw new Error(`SetHealth(Healthy) requires positive holder equity (eHold=${eHold})`);
      }

      if (state.managed !== null) {
        const newDep = eTotal - state.idleAssets + totalLiabilities;
        if (!validSQty(newDep)) {
          throw new Error("SetHealth(Healthy) deployedValue out of SQty range");
        }
        const newNum = eHold + terms.virtualAssets;
        const newDen = state.economicSupply + terms.virtualShares;
        if (!validUQtyPos(newNum) || !validUQtyPos(newDen)) {
          throw new Error("SetHealth(Healthy) navAnchor out of UQtyPos range");
        }
        nextManaged = {
          ...state.managed,
          deployedValue: newDep,
          liabilities: totalLiabilities,
          navAnchorNum: newNum,
          navAnchorDen: newDen,
        };
      }
      break;
    }

    case "Closing":
      if (state.epoch !== null && state.epoch.phase !== "EpochOpen") {
        throw new Error("SetHealth(Closing) requires epoch == None or EpochOpen");
      }
      if (txUpper === null) {
        throw new Error("SetHealth(Closing) requires finite txUpper");
      }
      if (
        params.newHealth.closeAfter < txUpper + terms.maxRequestTtlMs ||
        !validPosixMs(params.newHealth.closeAfter)
      ) {
        throw new Error(
          `SetHealth(Closing) closeAfter (${params.newHealth.closeAfter}) must be >= txUpper + maxRequestTtlMs (${txUpper + terms.maxRequestTtlMs})`,
        );
      }
      if (params.newHealth.insolvent !== (state.health.kind === "Insolvent")) {
        throw new Error("SetHealth(Closing).insolvent must equal (state.health == Insolvent)");
      }
      break;
  }

  const nextState: StateDatum = {
    ...state,
    sequence: state.sequence + 1n,
    health: params.newHealth,
    pause: pauseNext,
    fees: nextFees,
    managed: nextManaged,
  };
  const outputs: PlannedOutput[] = [
    {
      address: params.stateUtxo.address,
      value: params.stateUtxo.value,
      datum: encodeStateDatum(nextState),
      referenceScriptHash: null,
    },
  ];

  applyRoleAuthWitness(
    { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
    params.auth,
    mergeSignerLists(params.signers, params.adminSigners),
  );

  return {
    ...emptyPlanBase(`Admin.SetHealth.${params.newHealth.kind}`),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: txUpper },
  };
}

export function mergeSignerLists(
  primary?: readonly Hash28[],
  alias?: readonly Hash28[],
): readonly Hash28[] | undefined {
  if (!primary?.length && !alias?.length) return undefined;
  const combined: Hash28[] = [];
  for (const list of [primary, alias]) {
    if (!list) continue;
    for (const signer of list) {
      if (!combined.some((existing) => hexEq(existing, signer))) {
        combined.push(signer.toLowerCase());
      }
    }
  }
  return combined.length > 0 ? combined : undefined;
}

function computeExactOutputMinLovelaceForValue(params: {
  readonly address: Address;
  readonly lovelace: bigint;
  readonly assets?: Readonly<Record<string, bigint>>;
  readonly datum?: PlutusData | null;
  readonly coinsPerUtxoByte: bigint;
  readonly networkId: CardanoNetworkId;
}): bigint {
  if (params.coinsPerUtxoByte <= 0n) {
    throw new Error(
      `computeExactOutputMinLovelaceForValue: coinsPerUtxoByte must be positive (got ${params.coinsPerUtxoByte})`,
    );
  }
  const normalizedAssets = params.assets
    ? mergeValues(mkValue(0n), mkValue(0n, params.assets)).assets
    : {};
  const encodedArr = encodeConwayTxOutputsCbor(params.networkId, [
    {
      address: params.address,
      value: mkValue(params.lovelace, normalizedAssets),
      datum: params.datum ?? null,
      referenceScript: null,
    },
  ]);
  const outputCborByteLen = encodedArr.length - 1;
  return params.coinsPerUtxoByte * BigInt(160 + outputCborByteLen);
}

/**
 * Compute the exact minimum `addedStorageLovelace` required so the `ProposeUpdate` `CONFIG`
 * output (which embeds `pendingUpdate`, roughly doubling datum size) satisfies Conway min-UTxO
 * without Blaze silently inflating the output lovelace and failing `config_guard.ak`.
 */
export function computeProposeUpdateMinAddedLovelace(params: {
  readonly configUtxo: Utxo;
  readonly config: ConfigDatum;
  readonly update: PendingConfigUpdate;
  readonly coinsPerUtxoByte?: bigint;
  readonly networkId?: CardanoNetworkId;
}): bigint {
  const coinsPerUtxoByte = params.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;
  if (coinsPerUtxoByte <= 0n) {
    throw new Error(
      `computeProposeUpdateMinAddedLovelace: coinsPerUtxoByte must be positive (got ${coinsPerUtxoByte})`,
    );
  }
  const networkId = params.networkId ?? 0;
  let added = 0n;
  for (let i = 0; i < 6; i++) {
    if (!validUQty(params.config.storageLovelace + added)) {
      throw new Error("ProposeUpdate addedStorageLovelace out of bounds");
    }
    const candidateCfg: ConfigDatum = {
      ...params.config,
      pendingUpdate: params.update,
      storageLovelace: params.config.storageLovelace + added,
    };
    const minOut = computeExactOutputMinLovelaceForValue({
      address: params.configUtxo.address,
      lovelace: params.configUtxo.value.lovelace + added,
      assets: params.configUtxo.value.assets,
      datum: encodeConfigDatum(candidateCfg),
      coinsPerUtxoByte,
      networkId,
    });
    const needed = minOut > params.configUtxo.value.lovelace ? minOut - params.configUtxo.value.lovelace : 0n;
    if (needed === added) {
      return needed;
    }
    added = needed;
  }
  if (!validUQty(params.config.storageLovelace + added)) {
    throw new Error("ProposeUpdate addedStorageLovelace out of bounds");
  }
  return added;
}

export interface ProposeUpdateParams {
  readonly configUtxo: Utxo;
  readonly config: ConfigDatum;
  readonly update: PendingConfigUpdate;
  /**
   * Extra lovelace locked into the `CONFIG` UTxO to cover the enlarged `PendingConfigUpdate` datum.
   * When omitted, automatically computed via `computeProposeUpdateMinAddedLovelace` so the output
   * satisfies Conway min-UTxO cleanly. Pass `0n` explicitly only for synthetic tests or pre-padded UTxOs.
   */
  readonly addedStorageLovelace?: bigint;
  /** Protocol `coinsPerUtxoByte` used for automatic min-UTxO top-up & validation (default `4310n`). */
  readonly coinsPerUtxoByte?: bigint;
  /** Network ID (`0` testnet, `1` mainnet) used for min-UTxO output sizing (default `0`). */
  readonly networkId?: CardanoNetworkId;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `adminSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly adminSigners?: readonly Hash28[];
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

export function buildProposeUpdateTx(params: ProposeUpdateParams): TxPlan {
  if (params.config.governance.admin === null) {
    throw new Error("ProposeUpdate requires governance.admin != null");
  }
  const snapped = snapTxValidity(params.txLower, params.txUpper, params.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;

  if (
    params.update.executableAfter < txUpper + params.config.governance.timelockDelayMs ||
    !validPosixMs(params.update.executableAfter)
  ) {
    throw new Error(
      `ProposeUpdate executableAfter (${params.update.executableAfter}) must be >= txUpper + timelockDelayMs (${txUpper + params.config.governance.timelockDelayMs})`,
    );
  }
  if (
    params.addedStorageLovelace !== undefined &&
    (params.addedStorageLovelace < 0n || !validUQty(params.config.storageLovelace + params.addedStorageLovelace))
  ) {
    throw new Error("ProposeUpdate addedStorageLovelace out of bounds");
  }

  validatePresetConfig({
    terms: params.update.proposedTerms,
    modules: params.update.proposedModules,
    governance: params.update.proposedGovernance,
    vaultId: params.config.vaultId,
    factoryPolicy: params.config.factoryPolicy,
  });
  if (
    !immutableFieldsPreserved(
      params.config.terms,
      params.update.proposedTerms,
      params.config.modules,
      params.update.proposedModules,
    )
  ) {
    throw new Error("ProposeUpdate violates immutable vault fields");
  }

  // Skip min-UTxO calculation only for explicit `addedStorageLovelace: 0n` without `coinsPerUtxoByte`
  // (preserves synthetic/pre-padded compatibility while validating all auto-sized or positive top-ups).
  const skipMinCheck =
    params.addedStorageLovelace === 0n && params.coinsPerUtxoByte === undefined;
  const minAdded = skipMinCheck
    ? 0n
    : computeProposeUpdateMinAddedLovelace({
        configUtxo: params.configUtxo,
        config: params.config,
        update: params.update,
        coinsPerUtxoByte: params.coinsPerUtxoByte,
        networkId: params.networkId,
      });
  const added = params.addedStorageLovelace ?? minAdded;
  if (added < 0n || !validUQty(params.config.storageLovelace + added)) {
    throw new Error("ProposeUpdate addedStorageLovelace out of bounds");
  }
  if (!skipMinCheck && added < minAdded) {
    const rate = params.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;
    throw new Error(
      `ProposeUpdate addedStorageLovelace (${added}) is below Conway min-UTxO requirement (${minAdded} lovelace needed at coinsPerUtxoByte=${rate}); omit addedStorageLovelace to auto-size or pass >= ${minAdded}`,
    );
  }

  const nextCfg: ConfigDatum = {
    ...params.config,
    pendingUpdate: params.update,
    storageLovelace: params.config.storageLovelace + added,
  };
  const nextCfgDatum = encodeConfigDatum(nextCfg);
  if (!skipMinCheck && params.addedStorageLovelace !== undefined) {
    const rate = params.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;
    const actualLovelace = params.configUtxo.value.lovelace + added;
    const actualMinOut = computeExactOutputMinLovelaceForValue({
      address: params.configUtxo.address,
      lovelace: actualLovelace,
      assets: params.configUtxo.value.assets,
      datum: nextCfgDatum,
      coinsPerUtxoByte: rate,
      networkId: params.networkId ?? 0,
    });
    if (actualLovelace < actualMinOut) {
      const actualMinAdded = actualMinOut - params.configUtxo.value.lovelace;
      throw new Error(
        `ProposeUpdate addedStorageLovelace (${added}) is below Conway min-UTxO requirement (${actualMinAdded} lovelace needed at coinsPerUtxoByte=${rate})`,
      );
    }
  }

  const inputs: Utxo[] = [params.configUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: params.configUtxo.address,
      value: addAssetToValue(params.configUtxo.value, { kind: "Ada" }, added),
      datum: nextCfgDatum,
      referenceScriptHash: null,
    },
  ];
  const withdrawals: PlannedWithdrawal[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: params.configUtxo.ref,
      redeemer: encodeConfigAction({
        kind: "ProposeUpdate",
        update: params.update,
        configOutput: 0,
        addedStorageLovelace: added,
      }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [params.globalRefs?.configGuard];

  applyRoleAuthWitness(
    { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
    params.auth,
    mergeSignerLists(params.signers, params.adminSigners),
  );

  return {
    ...emptyPlanBase("Config.ProposeUpdate"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    validityRange: { validFrom: txLower, validTo: txUpper },
  };
}

export interface CancelUpdateParams {
  readonly configUtxo: Utxo;
  readonly config: ConfigDatum;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `adminSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly adminSigners?: readonly Hash28[];
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Cancel a pending timelocked config update (`config_guard.ak`).
 */
export function buildCancelUpdateTx(p: CancelUpdateParams): TxPlan {
  if (p.config.governance.admin === null) {
    throw new Error("CancelUpdate requires governance.admin != null");
  }
  if (p.config.pendingUpdate === null) {
    throw new Error("CancelUpdate requires config.pendingUpdate != null");
  }
  const nextCfg: ConfigDatum = {
    ...p.config,
    pendingUpdate: null,
  };

  const inputs: Utxo[] = [p.configUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: p.configUtxo.address,
      value: p.configUtxo.value,
      datum: encodeConfigDatum(nextCfg),
      referenceScriptHash: null,
    },
  ];
  const withdrawals: PlannedWithdrawal[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.configUtxo.ref,
      redeemer: encodeConfigAction({ kind: "CancelUpdate", configOutput: 0 }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [p.globalRefs?.configGuard];

  applyRoleAuthWitness(
    { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
    p.auth,
    mergeSignerLists(p.signers, p.adminSigners),
  );

  return {
    ...emptyPlanBase("Config.CancelUpdate"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
  };
}

export interface ExecuteUpdateParams {
  readonly configUtxo: Utxo;
  readonly config: ConfigDatum;
  readonly stateUtxo: Utxo;
  readonly state: StateDatum;
  readonly registryRef?: OutputReference; // Required when config.factoryPolicy !== null
  readonly valuation?: ValuationTxInput; // Required when needE0 && ManagedVault
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Execute a matured timelocked configuration upgrade (`lifecycle_logic.ak`).
 * Enforces PV10 mutual exclusion (`configUtxo` spent in `inputs`, NEVER in `referenceInputs`),
 * optional factory active-template reference, `evalPause`, `fee_changed` crystallization & HWM init,
 * `managed`/`epoch` state transitions, and upgraded script/stake addresses.
 */
export function buildExecuteUpdateTx(p: ExecuteUpdateParams): TxPlan {
  const { config, state } = p;
  if (config.pendingUpdate === null) {
    throw new Error("ExecuteUpdate requires config.pendingUpdate != null");
  }
  assertStateConfigAndSequence(config, state, "ExecuteUpdate");
  if (state.epoch !== null && state.epoch.phase !== "EpochOpen") {
    throw new Error("ExecuteUpdate requires epoch == None or EpochOpen");
  }

  const pending = config.pendingUpdate;
  const snapped = snapTxValidity(p.txLower, p.txUpper, p.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;
  if (txLower >= txUpper || !validPosixMs(txLower)) {
    throw new Error("ExecuteUpdate requires finite validity window [txLower, txUpper)");
  }
  if (txLower < pending.executableAfter) {
    throw new Error(
      `ExecuteUpdate timelock not matured: txLower (${txLower}) < executableAfter (${pending.executableAfter})`,
    );
  }
  if (config.factoryPolicy !== null && !p.registryRef) {
    throw new Error("ExecuteUpdate on factory-registered vault requires registryRef");
  }

  const terms = config.terms;
  const propTerms = pending.proposedTerms;
  const propMods = pending.proposedModules;
  const propGov = pending.proposedGovernance;

  validatePresetConfig({
    terms: propTerms,
    modules: propMods,
    governance: propGov,
    vaultId: config.vaultId,
    factoryPolicy: config.factoryPolicy,
  });
  if (!immutableFieldsPreserved(terms, propTerms, config.modules, propMods)) {
    throw new Error("ExecuteUpdate proposed update violates immutable fields");
  }

  const { pauseNext } = evalPause(state.pause, txLower);

  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.lifecycleLogic },
      lovelace: 0n,
      redeemer: encodeLifecycleLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: p.stateUtxo.ref,
        stateOutput: 1,
        action: {
          kind: "ExecuteUpdate",
          configInputRef: p.configUtxo.ref,
          configOutput: 0,
        },
      }),
    },
  ];
  const refInputs: (OutputReference | undefined)[] = [
    p.registryRef,
    p.globalRefs?.configGuard,
    p.globalRefs?.stateGuard,
    p.globalRefs?.lifecycleLogic,
  ];

  // Fee crystallization & HWM initialization (`lifecycle_logic.ak`)
  const oldMgmt = terms.fees.managementBps;
  const oldPerf = terms.fees.performanceBps;
  const propMgmt = propTerms.fees.managementBps;
  const propPerf = propTerms.fees.performanceBps;

  const feeChanged =
    oldMgmt !== propMgmt ||
    oldPerf !== propPerf ||
    !addressesEqual(terms.fees.feeRecipient, propTerms.fees.feeRecipient) ||
    !accountingProfilesEqual(terms.accountingProfile, propTerms.accountingProfile);

  const crystallizeOld = feeChanged && (oldMgmt > 0n || oldPerf > 0n) && state.fees !== null;
  const initPerfHwm = oldPerf === 0n && propPerf > 0n && state.economicSupply > 0n;
  const needE0 =
    (crystallizeOld && state.health.kind === "Healthy" && state.economicSupply > 0n) ||
    initPerfHwm;

  let e0: bigint;
  if (needE0 && terms.accountingProfile.kind === "ManagedVault") {
    if (state.managed === null) {
      throw new Error("ExecuteUpdate ManagedVault requires state.managed != null");
    }
    if (!p.valuation) {
      throw new Error("ExecuteUpdate requires valuation (ValuationTxInput) for ManagedVault crystallization/HWM init");
    }
    e0 = resolvePortfolioNavFromValuation({
      valuation: p.valuation,
      vaultId: config.vaultId,
      underlying: terms.underlying,
      idleAssets: state.idleAssets,
      stateInputRef: p.stateUtxo.ref,
      strategyNonce: state.managed.strategyNonce,
      valuationValidator: terms.accountingProfile.valuationValidator,
      maxValuationAgeMs: terms.accountingProfile.maxValuationAgeMs,
      txLower,
      txUpper,
      withdrawals,
      refInputs,
      valuationValidatorRef: p.globalRefs?.valuationValidator,
    }).eTotal;
  } else {
    e0 = state.idleAssets;
  }

  let ePre: bigint;
  let feesMid: FeeState | null;
  if (crystallizeOld) {
    if (oldMgmt > 0n && txUpper - txLower > terms.maxTxValidityMs) {
      throw new Error("ExecuteUpdate validity window exceeds old maxTxValidityMs");
    }
    const acc = accrueFees(
      e0,
      state.economicSupply,
      terms.virtualAssets,
      terms.virtualShares,
      state.health,
      terms.fees,
      state.fees,
      txLower,
    );
    ePre = acc.ePre;
    feesMid = acc.feesPre;
  } else {
    ePre = e0 - owedFeesOf(state.fees);
    feesMid = state.fees;
  }

  if (oldMgmt === 0n && propMgmt > 0n && txUpper - txLower > propTerms.maxTxValidityMs) {
    throw new Error("ExecuteUpdate validity window exceeds proposed maxTxValidityMs");
  }

  const propAnyFees =
    propTerms.fees.entryBps > 0n ||
    propTerms.fees.exitBps > 0n ||
    propMgmt > 0n ||
    propPerf > 0n;

  let feesNext: FeeState | null;
  if (feesMid === null) {
    if (propAnyFees) {
      let hn = terms.virtualAssets;
      let hd = terms.virtualShares;
      if (propPerf > 0n && state.economicSupply > 0n) {
        if (state.health.kind !== "Healthy" || ePre <= 0n) {
          throw new Error("ExecuteUpdate enabling performanceBps requires Healthy state and ePre > 0");
        }
        hn = ePre + terms.virtualAssets;
        hd = state.economicSupply + terms.virtualShares;
        if (!validUQtyPos(hn) || !validUQtyPos(hd)) {
          throw new Error("ExecuteUpdate HWM out of UQtyPos range");
        }
      }
      feesNext = {
        owedFees: 0n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: propMgmt > 0n || propPerf > 0n ? txLower : 0n,
        hwmNum: hn,
        hwmDen: hd,
      };
    } else {
      feesNext = null;
    }
  } else {
    const remNext = propMgmt === 0n ? 0n : feesMid.feeMgmtRem;
    const syncTs =
      (oldMgmt === 0n && propMgmt > 0n) ||
      (oldMgmt === 0n && oldPerf === 0n && propPerf > 0n);
    let tsNext = feesMid.lastFeeTimestamp;
    if (syncTs) {
      if (txLower < feesMid.lastFeeTimestamp) {
        throw new Error("ExecuteUpdate txLower must be >= lastFeeTimestamp");
      }
      tsNext = txLower;
    }
    let hn = feesMid.hwmNum;
    let hd = feesMid.hwmDen;
    if (initPerfHwm) {
      if (state.health.kind !== "Healthy" || ePre <= 0n) {
        throw new Error("ExecuteUpdate enabling performanceBps requires Healthy state and ePre > 0");
      }
      hn = ePre + terms.virtualAssets;
      hd = state.economicSupply + terms.virtualShares;
      if (!validUQtyPos(hn) || !validUQtyPos(hd)) {
        throw new Error("ExecuteUpdate HWM out of UQtyPos range");
      }
    }
    feesNext = {
      owedFees: feesMid.owedFees,
      feeMgmtRem: remNext,
      lastFeeTimestamp: tsNext,
      hwmNum: hn,
      hwmDen: hd,
    };
  }

  // ManagedState transition (`lifecycle_logic.ak`)
  const isDirect = terms.accountingProfile.kind === "DirectCustody";
  const propIsDirect = propTerms.accountingProfile.kind === "DirectCustody";
  let managedNext: ManagedState | null;
  if (isDirect && propIsDirect) {
    managedNext = null;
  } else if (!isDirect && propIsDirect) {
    if (state.managed === null) {
      throw new Error("ExecuteUpdate ManagedVault -> DirectCustody requires state.managed != null");
    }
    if (
      state.managed.deployedValue !== 0n ||
      state.managed.liabilities !== 0n ||
      state.managed.positionSlots.length !== 0
    ) {
      throw new Error(
        "ExecuteUpdate ManagedVault -> DirectCustody requires zero deployedValue, zero liabilities, and empty positionSlots",
      );
    }
    if (!stateOnlyHasStateBeacon(p.stateUtxo.value, config.vaultId, terms.underlying)) {
      throw new Error("ExecuteUpdate ManagedVault -> DirectCustody requires clean StateUTxO receipts");
    }
    managedNext = null;
  } else if (isDirect && !propIsDirect) {
    const eA = state.idleAssets - owedFeesOf(feesNext);
    let num = terms.virtualAssets;
    let den = terms.virtualShares;
    if (eA > 0n) {
      num = eA + terms.virtualAssets;
      den = state.economicSupply + terms.virtualShares;
      if (!validUQtyPos(num) || !validUQtyPos(den)) {
        throw new Error("ExecuteUpdate DirectCustody -> ManagedVault navAnchor out of UQtyPos range");
      }
    }
    managedNext = {
      strategyNonce: 0n,
      deployedValue: 0n,
      liabilities: 0n,
      navAnchorNum: num,
      navAnchorDen: den,
      positionSlots: [],
    };
  } else {
    managedNext = state.managed;
  }

  // EpochState transition (`lifecycle_logic.ak`)
  const propHasEpoch = propMods.epochLogic !== null;
  const epochNext =
    config.modules.epochLogic === null
      ? propHasEpoch
        ? initialEpochState()
        : null
      : propHasEpoch
        ? state.epoch
        : null;

  const nextVersion = config.configVersion + 1n;
  const nextCfg: ConfigDatum = {
    ...config,
    configVersion: nextVersion,
    terms: propTerms,
    modules: propMods,
    governance: propGov,
    pendingUpdate: null,
  };
  const nextState: StateDatum = {
    ...state,
    configVersion: nextVersion,
    sequence: state.sequence + 1n,
    pause: pauseNext,
    fees: feesNext,
    managed: managedNext,
    epoch: epochNext,
  };

  const nextCfgAddr: Address = {
    paymentCredential: { type: "Script", hash: propMods.configGuard },
    stakeCredential: p.configUtxo.address.stakeCredential,
  };
  const nextStateAddr: Address = {
    paymentCredential: { type: "Script", hash: propMods.stateGuard },
    stakeCredential: propTerms.stakeRef,
  };

  return {
    ...emptyPlanBase("Lifecycle.ExecuteUpdate"),
    inputs: [p.configUtxo, p.stateUtxo],
    referenceInputs: collectRefInputs(refInputs),
    outputs: [
      {
        address: nextCfgAddr,
        value: p.configUtxo.value,
        datum: encodeConfigDatum(nextCfg),
        referenceScriptHash: null,
      },
      {
        address: nextStateAddr,
        value: p.stateUtxo.value,
        datum: encodeStateDatum(nextState),
        referenceScriptHash: null,
      },
    ],
    withdrawals,
    spendRedeemers: [
      {
        inputRef: p.configUtxo.ref,
        redeemer: encodeConfigAction({
          kind: "DelegateExecuteUpdate",
          stateInputRef: p.stateUtxo.ref,
        }),
      },
      {
        inputRef: p.stateUtxo.ref,
        redeemer: encodeGuardRedeemer({
          kind: "DelegateToLogic",
          logicScript: config.modules.lifecycleLogic,
        }),
      },
    ],
    validityRange: { validFrom: txLower, validTo: txUpper },
  };
}

export interface FinalizeCloseParams {
  readonly config: ConfigDatum;
  readonly configUtxo: Utxo;
  readonly stateUtxo: Utxo;
  readonly metadataUtxo?: Utxo;
  readonly companionCustodyInputs?: readonly Utxo[];
  readonly sweepAddress: Address;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `adminSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly adminSigners?: readonly Hash28[];
  readonly cip113?: Cip113TxContext;
  readonly txLower: bigint;
  readonly txUpper: bigint;
  readonly slotConfig?: SlotConfig;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly providedScripts?: readonly HexString[];
}

export function buildFinalizeCloseTx(params: FinalizeCloseParams): TxPlan {
  const { config } = params;
  if (config.governance.admin === null) {
    throw new Error("FinalizeClose requires governance.admin != null");
  }
  const snapped = snapTxValidity(params.txLower, params.txUpper, params.slotConfig);
  const txLower = snapped.txLower!;
  const txUpper = snapped.txUpper!;

  if (
    config.terms.underlyingCip113 !== null &&
    !validPlbAddress(
      params.sweepAddress,
      config.terms.underlyingCip113.programmableLogicBase,
      config.vaultId,
    )
  ) {
    throw new Error("CIP-113 FinalizeClose sweepAddress must be a valid non-aliasing PLB address");
  }

  const inputs: Utxo[] = [params.configUtxo, params.stateUtxo];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: params.configUtxo.ref,
      redeemer: encodeConfigAction({
        kind: "ConfigBurnOnClose",
        stateInputRef: params.stateUtxo.ref,
      }),
    },
    {
      inputRef: params.stateUtxo.ref,
      redeemer: encodeGuardRedeemer({
        kind: "DelegateToLogic",
        logicScript: config.modules.lifecycleLogic,
      }),
    },
  ];
  const vaultBurn: Record<string, bigint> = {
    [TOKEN_STATE_HEX]: -1n,
    [TOKEN_CONFIG_HEX]: -1n,
  };
  const refName = refNftNameOf(config.terms.shareProfile);
  if (params.metadataUtxo) {
    if (
      params.metadataUtxo.address.paymentCredential.type !== "Script" ||
      !hexEq(params.metadataUtxo.address.paymentCredential.hash, config.modules.metadataGuard)
    ) {
      throw new Error("FinalizeClose metadataUtxo is not locked at config.modules.metadataGuard");
    }
    inputs.push(params.metadataUtxo);
    spendRedeemers.push({
      inputRef: params.metadataUtxo.ref,
      redeemer: encodeMetadataAction({
        kind: "MetadataBurnOnClose",
        stateInputRef: params.stateUtxo.ref,
      }),
    });
    vaultBurn[refName] = -1n;
  } else if (config.terms.shareProfile.kind === "Cip68Default") {
    throw new Error("Cip68Default FinalizeClose requires metadataUtxo to burn (100) ref NFT");
  }

  // Merge FULL values of configUtxo, stateUtxo, metadataUtxo, and companionCustodyInputs
  // so ALL stray native assets & Tier-1 receipts are conserved, minus ONLY burned beacons!
  let sweepVal = mergeValues(params.configUtxo.value, params.stateUtxo.value);
  if (params.metadataUtxo) {
    sweepVal = mergeValues(sweepVal, params.metadataUtxo.value);
  }

  const withdrawals: PlannedWithdrawal[] = [
    {
      credential: { type: "Script", hash: config.modules.lifecycleLogic },
      lovelace: 0n,
      redeemer: encodeLifecycleLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: config.vaultId,
        stateInputRef: params.stateUtxo.ref,
        stateOutput: null,
        action: { kind: "FinalizeClose", sweepOutput: 0 },
      }),
    },
  ];
  const certificates: PlannedCertificate[] = [];

  if (config.terms.underlyingCip113 !== null) {
    const custInputs = params.companionCustodyInputs ?? [];
    if (custInputs.length === 0) {
      throw new Error("CIP-113 FinalizeClose requires companionCustodyInputs");
    }
    const expectedCustAddr = companionCustodyAddress(
      config.terms.underlyingCip113.programmableLogicBase,
      config.vaultId,
    );
    const seenCustRefs = new Set<string>();
    for (const ci of custInputs) {
      const key = outRefKey(ci.ref);
      if (seenCustRefs.has(key)) {
        throw new Error(`CIP-113 FinalizeClose: duplicate companionCustodyInput ${key}`);
      }
      seenCustRefs.add(key);
      if (!addressesEqual(ci.address, expectedCustAddr)) {
        throw new Error(
          `CIP-113 FinalizeClose: companionCustodyInput ${key} address does not match companionCustodyAddress`,
        );
      }
      addInputDedup(inputs, ci);
      sweepVal = mergeValues(sweepVal, ci.value);
    }
    addWithdrawalDedup(withdrawals, {
      credential: { type: "Script", hash: config.vaultId },
      lovelace: 0n,
      redeemer: encodeVaultWithdrawRedeemer({ stateInputRef: params.stateUtxo.ref }),
    });
    certificates.push({
      kind: "UnregisterCredential",
      credential: { type: "Script", hash: config.vaultId },
      redeemer: encodeVaultPublishRedeemer(),
    });
  }

  // Strip ONLY the burned beacons from sweepVal
  sweepVal = subtractBeaconFromValue(sweepVal, config.vaultId, TOKEN_STATE_HEX, 1n, "STATE");
  sweepVal = subtractBeaconFromValue(sweepVal, config.vaultId, TOKEN_CONFIG_HEX, 1n, "CONFIG");
  if (params.metadataUtxo) {
    sweepVal = subtractBeaconFromValue(sweepVal, config.vaultId, refName, 1n, "CIP-68 (100) ref NFT");
  }

  const mints: PlannedMint[] = [
    {
      policy: config.vaultId,
      tokens: vaultBurn,
      redeemer: encodeVaultMintRedeemer({
        kind: "BurnTerminalBeacons",
        stateInputRef: params.stateUtxo.ref,
      }),
    },
  ];
  if (config.factoryPolicy !== null) {
    sweepVal = subtractBeaconFromValue(
      sweepVal,
      config.factoryPolicy,
      config.vaultId,
      1n,
      "factory beacon",
    );
    mints.push({
      policy: config.factoryPolicy,
      tokens: { [config.vaultId]: -1n },
      redeemer: encodeFactoryMintRedeemer({ kind: "BurnVaultBeacon", vaultId: config.vaultId }),
    });
  }

  const outputs: PlannedOutput[] = [
    { address: params.sweepAddress, value: sweepVal, datum: null, referenceScriptHash: null },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    params.globalRefs?.stateGuard,
    params.globalRefs?.configGuard,
    params.metadataUtxo ? params.globalRefs?.metadataGuard : undefined,
    params.globalRefs?.lifecycleLogic,
    params.globalRefs?.vaultMint,
    config.factoryPolicy !== null ? params.globalRefs?.factoryMint : undefined,
  ];

  applyRoleAuthWitness(
    {
      inputs,
      outputs,
      withdrawals,
      spendRedeemers,
      requiredSigners,
      refInputs,
      plbScriptHashes: collectPlbBases({
        underlyingCip113: config.terms.underlyingCip113,
        cip113: params.cip113,
      }),
    },
    params.auth,
    mergeSignerLists(params.signers, params.adminSigners),
  );

  wireCip113PlbSpend({
    inputs,
    spendRedeemers,
    withdrawals,
    refInputs,
    globalRefs: params.globalRefs,
    underlyingCip113: config.terms.underlyingCip113,
    underlyingPolicy:
      config.terms.underlying.kind === "NativeAsset" ? config.terms.underlying.policy : null,
    cip113: params.cip113,
  });

  return {
    ...emptyPlanBase("Lifecycle.FinalizeClose"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    mints,
    withdrawals,
    spendRedeemers,
    requiredSigners,
    certificates,
    validityRange: { validFrom: txLower, validTo: txUpper },
    ...(params.providedScripts && params.providedScripts.length > 0
      ? { providedScripts: [...params.providedScripts] }
      : {}),
  };
}

export interface UpdateMetadataParams {
  readonly config: ConfigDatum;
  readonly configRef: OutputReference;
  readonly metadataUtxo: Utxo;
  readonly newMetadata: Cip68VaultMetadata;
  readonly addedLovelace?: bigint;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `metadataSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly metadataSigners?: readonly Hash28[];
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Update mutable CIP-68 `(100)` display fields (`metadata_guard.ak`),
 * verifying all 6 immutable keys (`decimals`, `cvs_standard`, `vault_id`,
 * `underlying_policy`, `underlying_name`, `factory_policy`) are preserved verbatim.
 */
export function buildUpdateMetadataTx(p: UpdateMetadataParams): TxPlan {
  const { config } = p;
  if (config.governance.metadataAuthority === null) {
    throw new Error("UpdateMetadata requires governance.metadataAuthority != null");
  }
  if (
    p.metadataUtxo.address.paymentCredential.type !== "Script" ||
    !hexEq(p.metadataUtxo.address.paymentCredential.hash, config.modules.metadataGuard)
  ) {
    throw new Error("metadataUtxo is not locked at config.modules.metadataGuard");
  }

  const refName = refNftNameOf(config.terms.shareProfile);
  const expectedRefKey = assetKey(config.vaultId, refName).toLowerCase();
  const nonZeroAssets = Object.entries(p.metadataUtxo.value.assets).filter(([, q]) => q !== 0n);
  if (
    nonZeroAssets.length !== 1 ||
    nonZeroAssets[0]![0].toLowerCase() !== expectedRefKey ||
    nonZeroAssets[0]![1] !== 1n
  ) {
    throw new Error(
      `metadataUtxo must hold exact 1 CIP-68 (100) ref NFT (${config.vaultId}.${refName}) and no other native assets`,
    );
  }

  // Verify immutable identity keys against old datum (mandatory) and ConfigDatum
  if (p.metadataUtxo.datum === null) {
    throw new Error("UpdateMetadata requires metadataUtxo.datum != null");
  }
  const oldMeta = decodeCip68MetadataDatum(p.metadataUtxo.datum);
  if (oldMeta.decimals !== p.newMetadata.decimals) {
    throw new Error(
      `UpdateMetadata cannot mutate immutable CIP-68 key 'decimals' (${oldMeta.decimals} -> ${p.newMetadata.decimals})`,
    );
  }
  if (!hexEq(oldMeta.vaultId, p.newMetadata.vaultId)) {
    throw new Error("UpdateMetadata cannot mutate immutable CIP-68 key 'vault_id'");
  }
  if (!assetsEqual(oldMeta.underlying, p.newMetadata.underlying)) {
    throw new Error(
      "UpdateMetadata cannot mutate immutable CIP-68 keys 'underlying_policy'/'underlying_name'",
    );
  }
  const fpMatch =
    (oldMeta.factoryPolicy === null && p.newMetadata.factoryPolicy === null) ||
    (oldMeta.factoryPolicy !== null &&
      p.newMetadata.factoryPolicy !== null &&
      hexEq(oldMeta.factoryPolicy, p.newMetadata.factoryPolicy));
  if (!fpMatch) {
    throw new Error("UpdateMetadata cannot mutate immutable CIP-68 key 'factory_policy'");
  }
  if (!hexEq(p.newMetadata.vaultId, config.vaultId)) {
    throw new Error("UpdateMetadata newMetadata.vaultId must match config.vaultId");
  }
  if (!assetsEqual(p.newMetadata.underlying, config.terms.underlying)) {
    throw new Error("UpdateMetadata newMetadata.underlying must match config.terms.underlying");
  }
  const cfgFpMatch =
    (config.factoryPolicy === null && p.newMetadata.factoryPolicy === null) ||
    (config.factoryPolicy !== null &&
      p.newMetadata.factoryPolicy !== null &&
      hexEq(config.factoryPolicy, p.newMetadata.factoryPolicy));
  if (!cfgFpMatch) {
    throw new Error("UpdateMetadata newMetadata.factoryPolicy must match config.factoryPolicy");
  }

  const addedLovelace = p.addedLovelace ?? 0n;
  if (addedLovelace < 0n || !validUQty(p.metadataUtxo.value.lovelace + addedLovelace)) {
    throw new Error(
      `UpdateMetadata addedLovelace must be >= 0 and within UQty bounds, got ${addedLovelace}`,
    );
  }

  const encodedMeta = encodeCip68MetadataDatum(p.newMetadata);

  const inputs: Utxo[] = [p.metadataUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: p.metadataUtxo.address,
      value:
        addedLovelace === 0n
          ? p.metadataUtxo.value
          : addAssetToValue(p.metadataUtxo.value, { kind: "Ada" }, addedLovelace),
      datum: encodedMeta,
      referenceScriptHash: null,
    },
  ];
  const withdrawals: PlannedWithdrawal[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.metadataUtxo.ref,
      redeemer: encodeMetadataAction({ kind: "UpdateMetadata", metadataOutput: 0 }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [
    p.configRef,
    p.globalRefs?.metadataGuard,
  ];

  applyRoleAuthWitness(
    { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
    p.auth,
    mergeSignerLists(p.signers, p.metadataSigners),
  );

  return {
    ...emptyPlanBase("Metadata.UpdateMetadata"),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
  };
}

// ----------------------------------------------------------------------------
// 5. Factory & Registry Builders (`factory_mint`, `registry_guard`)
// ----------------------------------------------------------------------------

function validateApprovedTemplates(
  templates: readonly ApprovedTemplate[],
  requireAtLeastOneActive: boolean,
): void {
  if (templates.length < 1 || templates.length > MAX_TEMPLATES) {
    throw new Error(`approvedTemplates length must be 1..${MAX_TEMPLATES}`);
  }
  const seenVersions = new Set<bigint>();
  let anyActive = false;
  for (const t of templates) {
    if (t.templateVersion < 0n) {
      throw new Error(`templateVersion must be >= 0, got ${t.templateVersion}`);
    }
    if (seenVersions.has(t.templateVersion)) {
      throw new Error(`Duplicate templateVersion: ${t.templateVersion}`);
    }
    seenVersions.add(t.templateVersion);
    if (!validModuleSet(t.modules)) {
      throw new Error(`Invalid ModuleSet in templateVersion ${t.templateVersion}`);
    }
    if (t.active) anyActive = true;
  }
  if (requireAtLeastOneActive && !anyActive) {
    throw new Error("InitRegistry requires at least 1 active template");
  }
}

export interface InitRegistryParams {
  readonly factoryPolicy: Hash28;
  readonly factorySeedUtxo: Utxo;
  readonly registryGuardHash: Hash28;
  readonly admin: RoleAuth;
  readonly deployer: RoleAuth | null;
  readonly approvedTemplates: readonly ApprovedTemplate[];
  readonly metadataUri: string;
  readonly registryLovelace?: bigint;
  readonly stakeCredential?: StakeCredential | null;
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * One-shot factory registry genesis (`factory.ak`).
 */
export function buildInitRegistryTx(p: InitRegistryParams): TxPlan {
  if (!validRoleAuth(p.admin)) {
    throw new Error("InitRegistry invalid admin RoleAuth");
  }
  if (p.deployer !== null && !validRoleAuth(p.deployer)) {
    throw new Error("InitRegistry invalid deployer RoleAuth");
  }
  validateApprovedTemplates(p.approvedTemplates, true);
  if (utf8ToBytes(p.metadataUri).length > MAX_METADATA_URI_BYTES) {
    throw new Error(`InitRegistry metadataUri exceeds ${MAX_METADATA_URI_BYTES} bytes`);
  }

  const regDatum: RegistryDatum = {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    factoryPolicy: p.factoryPolicy,
    admin: p.admin,
    deployer: p.deployer,
    approvedTemplates: p.approvedTemplates,
    metadataUri: p.metadataUri,
  };

  return {
    ...emptyPlanBase("Factory.InitRegistry"),
    inputs: [p.factorySeedUtxo],
    referenceInputs: collectRefInputs([p.globalRefs?.factoryMint]),
    outputs: [
      {
        address: {
          paymentCredential: { type: "Script", hash: p.registryGuardHash },
          stakeCredential: p.stakeCredential ?? null,
        },
        value: mkValue(p.registryLovelace ?? 2_000_000n, {
          [assetKey(p.factoryPolicy, TOKEN_REGISTRY_HEX)]: 1n,
        }),
        datum: encodeRegistryDatum(regDatum),
        referenceScriptHash: null,
      },
    ],
    mints: [
      {
        policy: p.factoryPolicy,
        tokens: { [TOKEN_REGISTRY_HEX]: 1n },
        redeemer: encodeFactoryMintRedeemer({ kind: "InitRegistry", registryOutput: 0 }),
      },
    ],
  };
}

export type RegistryUpdateAction =
  | {
      readonly kind: "UpdateTemplates";
      readonly approvedTemplates: readonly ApprovedTemplate[];
      readonly metadataUri?: string;
    }
  | {
      readonly kind: "RotateAdmin";
      readonly newAdmin: RoleAuth;
    }
  | {
      readonly kind: "RotateDeployer";
      readonly newDeployer: RoleAuth | null;
    };

export interface UpdateRegistryParams {
  readonly registryUtxo: Utxo;
  readonly registry: RegistryDatum;
  readonly action: RegistryUpdateAction;
  readonly addedLovelace?: bigint;
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  /** Uniform signer list alias (merged with `adminSigners` when both are provided). */
  readonly signers?: readonly Hash28[];
  /** @deprecated Use `signers` (or `auth`) instead. */
  readonly adminSigners?: readonly Hash28[];
  readonly globalRefs?: GlobalReferenceScripts;
}

/**
 * Curated factory registry governance update (`factory.ak`):
 * `UpdateTemplates | RotateAdmin | RotateDeployer` authorized by `registry.admin`.
 */
export function buildUpdateRegistryTx(p: UpdateRegistryParams): TxPlan {
  const { registry, action } = p;
  const regKey = assetKey(registry.factoryPolicy, TOKEN_REGISTRY_HEX).toLowerCase();
  const hasRegBeacon = Object.entries(p.registryUtxo.value.assets).some(
    ([k, q]) => k.toLowerCase() === regKey && q === 1n,
  );
  if (!hasRegBeacon) {
    throw new Error(
      `registryUtxo must hold exact 1 REGISTRY beacon (${registry.factoryPolicy}.${TOKEN_REGISTRY_HEX})`,
    );
  }

  let nextRegistry: RegistryDatum;
  switch (action.kind) {
    case "UpdateTemplates": {
      validateApprovedTemplates(action.approvedTemplates, false);
      const nextUri = action.metadataUri ?? registry.metadataUri;
      if (utf8ToBytes(nextUri).length > MAX_METADATA_URI_BYTES) {
        throw new Error(`UpdateRegistry metadataUri exceeds ${MAX_METADATA_URI_BYTES} bytes`);
      }
      nextRegistry = {
        ...registry,
        approvedTemplates: action.approvedTemplates,
        metadataUri: nextUri,
      };
      break;
    }
    case "RotateAdmin":
      if (!validRoleAuth(action.newAdmin)) {
        throw new Error("UpdateRegistry(RotateAdmin) invalid newAdmin RoleAuth");
      }
      nextRegistry = { ...registry, admin: action.newAdmin };
      break;
    case "RotateDeployer":
      if (action.newDeployer !== null && !validRoleAuth(action.newDeployer)) {
        throw new Error("UpdateRegistry(RotateDeployer) invalid newDeployer RoleAuth");
      }
      nextRegistry = { ...registry, deployer: action.newDeployer };
      break;
  }

  const addedLovelace = p.addedLovelace ?? 0n;
  if (addedLovelace < 0n || !validUQty(p.registryUtxo.value.lovelace + addedLovelace)) {
    throw new Error(
      `UpdateRegistry addedLovelace must be >= 0 and within UQty bounds, got ${addedLovelace}`,
    );
  }

  const inputs: Utxo[] = [p.registryUtxo];
  const outputs: PlannedOutput[] = [
    {
      address: p.registryUtxo.address,
      value: mkValue(p.registryUtxo.value.lovelace + addedLovelace, {
        [assetKey(registry.factoryPolicy, TOKEN_REGISTRY_HEX)]: 1n,
      }),
      datum: encodeRegistryDatum(nextRegistry),
      referenceScriptHash: null,
    },
  ];
  const withdrawals: PlannedWithdrawal[] = [];
  const spendRedeemers: SpendRedeemerEntry[] = [
    {
      inputRef: p.registryUtxo.ref,
      redeemer: encodeRegistrySpendRedeemer({ kind: action.kind, registryOutput: 0 }),
    },
  ];
  const requiredSigners: Hash28[] = [];
  const refInputs: (OutputReference | undefined)[] = [p.globalRefs?.registryGuard];

  applyRoleAuthWitness(
    { inputs, outputs, withdrawals, spendRedeemers, requiredSigners, refInputs },
    p.auth,
    mergeSignerLists(p.signers, p.adminSigners),
  );

  return {
    ...emptyPlanBase(`Factory.${action.kind}`),
    inputs,
    referenceInputs: collectRefInputs(refInputs),
    outputs,
    withdrawals,
    spendRedeemers,
    requiredSigners,
  };
}

// ----------------------------------------------------------------------------
// Deployment & Operations Builders (Reference Script Publishing & Withdraw Script Registration)
// ----------------------------------------------------------------------------

const DEFAULT_COINS_PER_UTXO_BYTE = 4_310n;
const DEFAULT_MIN_FEE_A = 44n;
const DEFAULT_MIN_FEE_B = 155_381n;
const DEFAULT_MAX_TX_BYTES = 16_384;

function vkeyWitnessAllowanceBytes(uniquePaymentKeyCount: number): number {
  return 10 + 102 * uniquePaymentKeyCount;
}

function assertCanonicalCborByteString(bytes: Uint8Array, label: string): void {
  if (bytes.length === 0) {
    throw new Error(`${label}: scriptCborHex must not be empty`);
  }
  const b0 = bytes[0]!;
  if ((b0 >>> 5) !== 2) {
    throw new Error(
      `${label}: scriptCborHex must be a canonical single CBOR byte string (major type 2, got major type ${b0 >>> 5})`,
    );
  }
  const ai = b0 & 0x1f;
  let headerLen: number;
  let payloadLen: number;
  if (ai < 24) {
    headerLen = 1;
    payloadLen = ai;
  } else if (ai === 24) {
    if (bytes.length < 2) {
      throw new Error(`${label}: truncated CBOR byte string header (ai=24)`);
    }
    headerLen = 2;
    payloadLen = bytes[1]!;
    if (payloadLen < 24) {
      throw new Error(
        `${label}: non-canonical CBOR byte string length encoding (${payloadLen} encoded with ai=24)`,
      );
    }
  } else if (ai === 25) {
    if (bytes.length < 3) {
      throw new Error(`${label}: truncated CBOR byte string header (ai=25)`);
    }
    headerLen = 3;
    payloadLen = (bytes[1]! << 8) | bytes[2]!;
    if (payloadLen < 256) {
      throw new Error(
        `${label}: non-canonical CBOR byte string length encoding (${payloadLen} encoded with ai=25)`,
      );
    }
  } else if (ai === 26) {
    if (bytes.length < 5) {
      throw new Error(`${label}: truncated CBOR byte string header (ai=26)`);
    }
    headerLen = 5;
    payloadLen =
      bytes[1]! * 0x1000000 + ((bytes[2]! << 16) | (bytes[3]! << 8) | bytes[4]!);
    if (payloadLen < 65_536) {
      throw new Error(
        `${label}: non-canonical CBOR byte string length encoding (${payloadLen} encoded with ai=26)`,
      );
    }
  } else {
    throw new Error(
      `${label}: invalid or non-canonical CBOR byte string additional info (${ai})`,
    );
  }
  if (payloadLen <= 0) {
    throw new Error(`${label}: scriptCborHex CBOR byte string payload must not be empty`);
  }
  if (headerLen + payloadLen !== bytes.length) {
    throw new Error(
      `${label}: scriptCborHex must be a single CBOR byte string (header=${headerLen} + payload=${payloadLen} !== ${bytes.length} bytes)`,
    );
  }
}

function sumFundingInputs(
  fundingInputs: readonly Utxo[],
  label: string,
): { readonly total: Value; readonly uniquePaymentKeyCount: number } {
  if (fundingInputs.length === 0) {
    throw new Error(`${label}: fundingInputs must contain at least one UTxO`);
  }
  const seenRefs = new Set<string>();
  const uniquePaymentVkhs = new Set<string>();
  let total = mkValue(0n);
  for (const inp of fundingInputs) {
    const key = outRefKey(inp.ref);
    if (seenRefs.has(key)) {
      throw new Error(`${label}: duplicate funding input ${key}`);
    }
    seenRefs.add(key);
    if (inp.address.paymentCredential.type !== "VerificationKey") {
      throw new Error(
        `${label}: funding input ${key} must have VerificationKey payment credential (got ${inp.address.paymentCredential.type})`,
      );
    }
    uniquePaymentVkhs.add(inp.address.paymentCredential.hash.toLowerCase());
    if (inp.value.lovelace < 0n) {
      throw new Error(`${label}: funding input ${key} has negative lovelace (${inp.value.lovelace})`);
    }
    for (const [k, qty] of Object.entries(inp.value.assets)) {
      if (qty < 0n) {
        throw new Error(`${label}: funding input ${key} has negative quantity for ${k} (${qty})`);
      }
    }
    total = mergeValues(total, inp.value);
  }
  return { total, uniquePaymentKeyCount: uniquePaymentVkhs.size };
}

/**
 * Compute the exact Babbage/Conway minimum lovelace for any Post-Alonzo UTxO:
 * `coinsPerUtxoByte * (160 + outputCborByteLen)`, converging across CBOR integer width transitions.
 */
export function computeOutputMinLovelace(params: {
  readonly address: Address;
  readonly assets?: Readonly<Record<string, bigint>>;
  readonly datum?: PlutusData | null;
  readonly referenceScript?: { readonly version: 3; readonly bytes: Uint8Array } | null;
  readonly coinsPerUtxoByte?: bigint;
  readonly networkId?: CardanoNetworkId;
}): bigint {
  const coinsPerUtxoByte = params.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;
  if (coinsPerUtxoByte <= 0n) {
    throw new Error(
      `computeOutputMinLovelace: coinsPerUtxoByte must be positive (got ${coinsPerUtxoByte})`,
    );
  }
  const networkId: CardanoNetworkId = params.networkId ?? 0;
  const normalizedAssets = params.assets
    ? mergeValues(mkValue(0n), mkValue(0n, params.assets)).assets
    : {};

  let lovelace = 0n;
  for (let i = 0; i < 4; i++) {
    const encodedArr = encodeConwayTxOutputsCbor(networkId, [
      {
        address: params.address,
        value: mkValue(lovelace, normalizedAssets),
        datum: params.datum ?? null,
        referenceScript: params.referenceScript ?? null,
      },
    ]);
    // 1-element CBOR array header (0x81) is 1 byte; remainder is exact Post-Alonzo output CBOR
    const outputCborByteLen = encodedArr.length - 1;
    const next = coinsPerUtxoByte * BigInt(160 + outputCborByteLen);
    if (next === lovelace) {
      return next;
    }
    lovelace = next;
  }
  return lovelace;
}

/**
 * Compute the exact Babbage/Conway minimum lovelace for a Post-Alonzo UTxO carrying a Plutus V3
 * reference script: `coinsPerUtxoByte * (160 + outputCborByteLen)`, converging across integer
 * width transitions.
 */
export function computeReferenceScriptMinLovelace(params: {
  readonly address: Address;
  readonly scriptCborHex: HexString;
  readonly datum?: PlutusData | null;
  readonly coinsPerUtxoByte?: bigint;
  readonly networkId?: CardanoNetworkId;
}): bigint {
  if (params.coinsPerUtxoByte !== undefined && params.coinsPerUtxoByte <= 0n) {
    throw new Error(
      `computeReferenceScriptMinLovelace: coinsPerUtxoByte must be positive (got ${params.coinsPerUtxoByte})`,
    );
  }
  const scriptBytes = hexToBytes(params.scriptCborHex);
  assertCanonicalCborByteString(scriptBytes, "computeReferenceScriptMinLovelace");
  return computeOutputMinLovelace({
    address: params.address,
    datum: params.datum ?? null,
    referenceScript: { version: 3, bytes: scriptBytes },
    coinsPerUtxoByte: params.coinsPerUtxoByte,
    networkId: params.networkId,
  });
}

function convergeLinearMinFee(params: {
  readonly minFeeA: bigint;
  readonly minFeeB: bigint;
  readonly totalInLovelace: bigint;
  readonly fixedCostLovelace: bigint;
  readonly minChangeAda: bigint;
  readonly includeChange: boolean;
  readonly measureTxBytes: (fee: bigint, includeChange: boolean, changeLov: bigint) => number;
}): { readonly fee: bigint; readonly bytes: number } {
  const {
    minFeeA,
    minFeeB,
    totalInLovelace,
    fixedCostLovelace,
    minChangeAda,
    includeChange,
    measureTxBytes,
  } = params;
  const estChangeFor = (fee: bigint): bigint => {
    if (!includeChange) return 0n;
    const rem = totalInLovelace - fixedCostLovelace - fee;
    return rem > 0n ? rem : minChangeAda;
  };
  let fee = minFeeB;
  let bytes = 0;
  for (let i = 0; i < 4; i++) {
    bytes = measureTxBytes(fee, includeChange, estChangeFor(fee));
    const nextFee = minFeeA * BigInt(bytes) + minFeeB;
    if (nextFee === fee) {
      return { fee, bytes };
    }
    fee = nextFee;
  }
  bytes = measureTxBytes(fee, includeChange, estChangeFor(fee));
  const checkFee = minFeeA * BigInt(bytes) + minFeeB;
  if (checkFee > fee) {
    fee = checkFee;
    bytes = measureTxBytes(fee, includeChange, estChangeFor(fee));
  }
  return { fee, bytes };
}

function resolveDeploymentFeeAndChange(params: {
  readonly label: string;
  readonly totalIn: Value;
  readonly fixedCostLovelace: bigint;
  readonly minChangeAda: bigint;
  readonly explicitFee?: bigint;
  readonly minFeeA: bigint;
  readonly minFeeB: bigint;
  readonly maxTxBytes: number;
  readonly omitChangeOutput: boolean;
  readonly witnessAllowance: number;
  readonly measureTxBytes: (fee: bigint, includeChange: boolean, changeLov: bigint) => number;
}): {
  readonly feeLovelace: bigint;
  readonly changeLovelace: bigint;
  readonly includeChangeOutput: boolean;
  readonly estimatedSignedBytes: number;
} {
  const {
    label,
    totalIn,
    fixedCostLovelace,
    minChangeAda,
    explicitFee,
    minFeeA,
    minFeeB,
    maxTxBytes,
    omitChangeOutput,
    witnessAllowance,
    measureTxBytes,
  } = params;

  if (minFeeA < 0n) {
    throw new Error(`${label}: minFeeA must be >= 0 (got ${minFeeA})`);
  }
  if (minFeeB < 0n) {
    throw new Error(`${label}: minFeeB must be >= 0 (got ${minFeeB})`);
  }
  if (!Number.isSafeInteger(maxTxBytes) || maxTxBytes <= 0) {
    throw new Error(`${label}: invalid maxTxBytes (${maxTxBytes})`);
  }
  if (explicitFee !== undefined && explicitFee <= 0n) {
    throw new Error(`${label}: feeLovelace must be positive (got ${explicitFee})`);
  }

  const assertWithinMaxTxBytes = (estimatedSignedBytes: number): void => {
    if (estimatedSignedBytes > maxTxBytes) {
      throw new Error(
        `${label}: encoded tx size (${estimatedSignedBytes} bytes incl. ${witnessAllowance}B witness allowance) exceeds maxTxBytes (${maxTxBytes})`,
      );
    }
  };

  if (omitChangeOutput) {
    let feeLovelace: bigint;
    let estimatedSignedBytes: number;
    if (explicitFee !== undefined) {
      const estChange =
        totalIn.lovelace > fixedCostLovelace + explicitFee
          ? totalIn.lovelace - fixedCostLovelace - explicitFee
          : minChangeAda;
      estimatedSignedBytes = measureTxBytes(explicitFee, true, estChange);
      const minFee = minFeeA * BigInt(estimatedSignedBytes) + minFeeB;
      if (explicitFee < minFee) {
        throw new Error(
          `${label}: feeLovelace (${explicitFee}) is below required linear minFee (${minFee}) for ${estimatedSignedBytes} bytes`,
        );
      }
      feeLovelace = explicitFee;
    } else {
      const conv = convergeLinearMinFee({
        minFeeA,
        minFeeB,
        totalInLovelace: totalIn.lovelace,
        fixedCostLovelace,
        minChangeAda,
        includeChange: true,
        measureTxBytes,
      });
      feeLovelace = conv.fee;
      estimatedSignedBytes = conv.bytes;
    }

    const changeLovelace = totalIn.lovelace - fixedCostLovelace - feeLovelace;
    if (changeLovelace < 0n) {
      throw new Error(
        `${label}: insufficient funding lovelace (have ${totalIn.lovelace}, need ${fixedCostLovelace + feeLovelace})`,
      );
    }
    assertWithinMaxTxBytes(estimatedSignedBytes);
    return {
      feeLovelace,
      changeLovelace,
      includeChangeOutput: false,
      estimatedSignedBytes,
    };
  }

  const hasChangeAssets = Object.keys(totalIn.assets).length > 0;

  if (explicitFee !== undefined) {
    const feeLovelace = explicitFee;
    const changeLovelace = totalIn.lovelace - fixedCostLovelace - feeLovelace;
    if (changeLovelace < 0n) {
      throw new Error(
        `${label}: insufficient funding lovelace (have ${totalIn.lovelace}, need ${fixedCostLovelace + feeLovelace})`,
      );
    }
    const includeChangeOutput = changeLovelace > 0n || hasChangeAssets;
    const estimatedSignedBytes = measureTxBytes(feeLovelace, includeChangeOutput, changeLovelace);
    const minFee = minFeeA * BigInt(estimatedSignedBytes) + minFeeB;
    if (feeLovelace < minFee) {
      throw new Error(
        `${label}: feeLovelace (${feeLovelace}) is below required linear minFee (${minFee}) for ${estimatedSignedBytes} bytes`,
      );
    }
    if (includeChangeOutput && changeLovelace < minChangeAda) {
      throw new Error(
        `${label}: remaining change lovelace (${changeLovelace}) is below change min-ADA (${minChangeAda})`,
      );
    }
    assertWithinMaxTxBytes(estimatedSignedBytes);
    return {
      feeLovelace,
      changeLovelace,
      includeChangeOutput,
      estimatedSignedBytes,
    };
  }

  // Auto-converge exact linear minFee
  if (!hasChangeAssets) {
    const noChangeConv = convergeLinearMinFee({
      minFeeA,
      minFeeB,
      totalInLovelace: totalIn.lovelace,
      fixedCostLovelace,
      minChangeAda,
      includeChange: false,
      measureTxBytes,
    });
    if (totalIn.lovelace < fixedCostLovelace + noChangeConv.fee) {
      throw new Error(
        `${label}: insufficient funding lovelace (have ${totalIn.lovelace}, need ${fixedCostLovelace + noChangeConv.fee})`,
      );
    }
    if (totalIn.lovelace === fixedCostLovelace + noChangeConv.fee) {
      assertWithinMaxTxBytes(noChangeConv.bytes);
      return {
        feeLovelace: noChangeConv.fee,
        changeLovelace: 0n,
        includeChangeOutput: false,
        estimatedSignedBytes: noChangeConv.bytes,
      };
    }
  }

  const withChangeConv = convergeLinearMinFee({
    minFeeA,
    minFeeB,
    totalInLovelace: totalIn.lovelace,
    fixedCostLovelace,
    minChangeAda,
    includeChange: true,
    measureTxBytes,
  });
  const feeLovelace = withChangeConv.fee;
  const estimatedSignedBytes = withChangeConv.bytes;
  const changeLovelace = totalIn.lovelace - fixedCostLovelace - feeLovelace;
  if (changeLovelace < 0n) {
    throw new Error(
      `${label}: insufficient funding lovelace (have ${totalIn.lovelace}, need ${fixedCostLovelace + feeLovelace})`,
    );
  }
  if (changeLovelace < minChangeAda) {
    throw new Error(
      `${label}: remaining change lovelace (${changeLovelace}) is below change min-ADA (${minChangeAda})`,
    );
  }
  assertWithinMaxTxBytes(estimatedSignedBytes);
  return {
    feeLovelace,
    changeLovelace,
    includeChangeOutput: true,
    estimatedSignedBytes,
  };
}

export interface PublishReferenceScriptTxParams {
  readonly scriptHash: Hash28;
  readonly scriptCborHex: HexString;
  readonly holderAddress: Address;
  readonly fundingInputs: readonly Utxo[];
  readonly changeAddress: Address;
  readonly holderDatum?: PlutusData | null;
  readonly minLovelaceOverride?: bigint;
  readonly coinsPerUtxoByte?: bigint;
  readonly feeLovelace?: bigint;
  readonly minFeeA?: bigint;
  readonly minFeeB?: bigint;
  readonly omitChangeOutput?: boolean;
  readonly networkId?: CardanoNetworkId;
  readonly maxTxBytes?: number;
}

/**
 * Build a `TxPlan` publishing a Plutus V3 reference script to `holderAddress`.
 * - Verifies canonical single-CBOR byte-string framing and `blake2b224(0x03 || scriptBytes) === scriptHash`
 * - Computes exact Conway min-UTxO lovelace for both ref-script and change outputs
 * - Computes converged linear `minFee = minFeeA * estimatedSignedBytes + minFeeB` with `10 + 102 * K` witness allowance
 * - Enforces Conway max transaction size (default 16,384 B)
 */
export function buildPublishReferenceScriptTx(p: PublishReferenceScriptTxParams): TxPlan {
  const normalizedHash = p.scriptHash.toLowerCase();
  const hashBytes = hexToBytes(normalizedHash);
  if (hashBytes.length !== 28) {
    throw new Error(
      `buildPublishReferenceScriptTx: invalid scriptHash length ${hashBytes.length} (expected 28 bytes)`,
    );
  }
  const normalizedCbor = p.scriptCborHex.toLowerCase();
  const scriptBytes = hexToBytes(normalizedCbor);
  assertCanonicalCborByteString(scriptBytes, "buildPublishReferenceScriptTx");
  const computedHash = blake2b224Hex(concatBytes([new Uint8Array([0x03]), scriptBytes]));
  if (computedHash !== normalizedHash) {
    throw new Error(
      `buildPublishReferenceScriptTx: scriptCborHex hash (${computedHash}) does not match expected scriptHash (${normalizedHash})`,
    );
  }

  const { total: totalIn, uniquePaymentKeyCount } = sumFundingInputs(
    p.fundingInputs,
    "buildPublishReferenceScriptTx",
  );
  const witnessAllowance = vkeyWitnessAllowanceBytes(uniquePaymentKeyCount);
  const networkId: CardanoNetworkId = p.networkId ?? 0;
  const coinsPerUtxoByte = p.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;

  const minAda = computeReferenceScriptMinLovelace({
    address: p.holderAddress,
    scriptCborHex: normalizedCbor,
    datum: p.holderDatum ?? null,
    coinsPerUtxoByte,
    networkId,
  });

  let refLovelace = minAda;
  if (p.minLovelaceOverride !== undefined) {
    if (p.minLovelaceOverride < minAda) {
      throw new Error(
        `buildPublishReferenceScriptTx: minLovelaceOverride (${p.minLovelaceOverride}) is below exact min-UTxO lovelace (${minAda})`,
      );
    }
    refLovelace = p.minLovelaceOverride;
  }

  const minChangeAda = computeOutputMinLovelace({
    address: p.changeAddress,
    assets: totalIn.assets,
    datum: null,
    coinsPerUtxoByte,
    networkId,
  });

  const measureTxBytes = (fee: bigint, includeChange: boolean, changeLov: bigint): number => {
    const bodyOutputs: {
      readonly address: Address;
      readonly value: Value;
      readonly datum: PlutusData | null;
      readonly referenceScript: { readonly version: 3; readonly bytes: Uint8Array } | null;
    }[] = [
      {
        address: p.holderAddress,
        value: mkValue(refLovelace),
        datum: p.holderDatum ?? null,
        referenceScript: { version: 3 as const, bytes: scriptBytes },
      },
    ];
    if (includeChange) {
      bodyOutputs.push({
        address: p.changeAddress,
        value: mkValue(changeLov >= 0n ? changeLov : 0n, totalIn.assets),
        datum: null,
        referenceScript: null,
      });
    }
    const encoded = encodeConwayTransaction({
      body: {
        networkId,
        includeNetworkId: true,
        inputs: p.fundingInputs.map((u) => u.ref),
        outputs: bodyOutputs,
        feeLovelace: fee,
      },
      isValid: true,
    });
    return encoded.txBytes.length + witnessAllowance;
  };

  const resolved = resolveDeploymentFeeAndChange({
    label: "buildPublishReferenceScriptTx",
    totalIn,
    fixedCostLovelace: refLovelace,
    minChangeAda,
    explicitFee: p.feeLovelace,
    minFeeA: p.minFeeA ?? DEFAULT_MIN_FEE_A,
    minFeeB: p.minFeeB ?? DEFAULT_MIN_FEE_B,
    maxTxBytes: p.maxTxBytes ?? DEFAULT_MAX_TX_BYTES,
    omitChangeOutput: p.omitChangeOutput ?? false,
    witnessAllowance,
    measureTxBytes,
  });

  const outputs: PlannedOutput[] = [
    {
      address: p.holderAddress,
      value: mkValue(refLovelace),
      datum: p.holderDatum ?? null,
      referenceScriptHash: normalizedHash,
      referenceScriptCbor: normalizedCbor,
    },
  ];
  if (resolved.includeChangeOutput) {
    outputs.push({
      address: p.changeAddress,
      value: mkValue(resolved.changeLovelace, totalIn.assets),
      datum: null,
      referenceScriptHash: null,
    });
  }

  return {
    ...emptyPlanBase("Deploy.PublishReferenceScript"),
    inputs: [...p.fundingInputs],
    outputs,
    feeLovelace: resolved.feeLovelace,
  };
}

export interface RegisterWithdrawScriptsTxParams {
  readonly scriptHashes: readonly Hash28[];
  readonly fundingInputs: readonly Utxo[];
  readonly changeAddress: Address;
  readonly keyDepositLovelace?: bigint;
  readonly feeLovelace?: bigint;
  readonly minFeeA?: bigint;
  readonly minFeeB?: bigint;
  readonly coinsPerUtxoByte?: bigint;
  readonly networkId?: CardanoNetworkId;
  readonly maxTxBytes?: number;
  readonly omitChangeOutput?: boolean;
}

/**
 * Build a `TxPlan` registering one or more withdraw-zero script staking credentials on-chain.
 * Deduplicates `scriptHashes` (lowercased, preserving first-occurrence order) and enforces exact
 * `N * keyDepositLovelace + feeLovelace` funding math, dynamic Conway change min-ADA, converged
 * linear `minFee`, and `maxTxBytes`.
 */
export function buildRegisterWithdrawScriptsTx(p: RegisterWithdrawScriptsTxParams): TxPlan {
  if (p.scriptHashes.length === 0) {
    throw new Error(
      "buildRegisterWithdrawScriptsTx: scriptHashes must contain at least one script hash",
    );
  }

  const seen = new Set<string>();
  const deduped: Hash28[] = [];
  for (const rawHash of p.scriptHashes) {
    const norm = rawHash.toLowerCase();
    const bytes = hexToBytes(norm);
    if (bytes.length !== 28) {
      throw new Error(
        `buildRegisterWithdrawScriptsTx: invalid script hash length ${bytes.length} (expected 28 bytes)`,
      );
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      deduped.push(norm);
    }
  }

  const { total: totalIn, uniquePaymentKeyCount } = sumFundingInputs(
    p.fundingInputs,
    "buildRegisterWithdrawScriptsTx",
  );
  const witnessAllowance = vkeyWitnessAllowanceBytes(uniquePaymentKeyCount);
  const networkId: CardanoNetworkId = p.networkId ?? 0;
  const coinsPerUtxoByte = p.coinsPerUtxoByte ?? DEFAULT_COINS_PER_UTXO_BYTE;

  const keyDepositLovelace = p.keyDepositLovelace ?? 2_000_000n;
  if (keyDepositLovelace < 0n) {
    throw new Error(
      `buildRegisterWithdrawScriptsTx: keyDepositLovelace must be >= 0 (got ${keyDepositLovelace})`,
    );
  }

  const certificates: PlannedCertificate[] = deduped.map((hash) => ({
    kind: "RegisterCredential",
    credential: { type: "Script", hash },
  }));

  const depositsTotal = BigInt(deduped.length) * keyDepositLovelace;
  const minChangeAda = computeOutputMinLovelace({
    address: p.changeAddress,
    assets: totalIn.assets,
    datum: null,
    coinsPerUtxoByte,
    networkId,
  });

  const measureTxBytes = (fee: bigint, includeChange: boolean, changeLov: bigint): number => {
    const encoded = encodeConwayTransaction({
      body: {
        networkId,
        includeNetworkId: true,
        inputs: p.fundingInputs.map((u) => u.ref),
        outputs: includeChange
          ? [
              {
                address: p.changeAddress,
                value: mkValue(changeLov >= 0n ? changeLov : 0n, totalIn.assets),
                datum: null,
              },
            ]
          : [],
        feeLovelace: fee,
        certificates,
      },
      isValid: true,
    });
    return encoded.txBytes.length + witnessAllowance;
  };

  const resolved = resolveDeploymentFeeAndChange({
    label: "buildRegisterWithdrawScriptsTx",
    totalIn,
    fixedCostLovelace: depositsTotal,
    minChangeAda,
    explicitFee: p.feeLovelace,
    minFeeA: p.minFeeA ?? DEFAULT_MIN_FEE_A,
    minFeeB: p.minFeeB ?? DEFAULT_MIN_FEE_B,
    maxTxBytes: p.maxTxBytes ?? DEFAULT_MAX_TX_BYTES,
    omitChangeOutput: p.omitChangeOutput ?? false,
    witnessAllowance,
    measureTxBytes,
  });

  const outputs: PlannedOutput[] = resolved.includeChangeOutput
    ? [
        {
          address: p.changeAddress,
          value: mkValue(resolved.changeLovelace, totalIn.assets),
          datum: null,
          referenceScriptHash: null,
        },
      ]
    : [];

  return {
    ...emptyPlanBase("Deploy.RegisterWithdrawScripts"),
    inputs: [...p.fundingInputs],
    outputs,
    certificates,
    feeLovelace: resolved.feeLovelace,
  };
}
