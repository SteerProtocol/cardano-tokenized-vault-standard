// CVS-WIRE-3 Automated Async Batch Settler (`SettleBatchWorker`).
// Reads open requests & coherent vault snapshot/nav/context via `CvsClient`,
// simulates candidates locally using `@cvs/core`, builds canonical `SettleBatch` tx via `@cvs/tx`,
// enforces 13-point Conway pre-signing verification + Ed25519 witness binding, and submits.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_BATCH_HARD_CAP,
  MAX_VALUATION_CLAIMS,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  PAUSE_ASYNC_REQUEST,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  TOKEN_STATE_HEX,
  accrueFees,
  compareOutRef,
  decodePlutusData,
  evalPause,
  hexToBytes,
  navWithinCircuitBreaker,
  owedFeesOf,
  quoteDeposit,
  quoteRedeem,
  validSQty,
  validUQty,
  validUQtyPos,
  type Asset,
  type DeliveryMode,
  type Hash28,
  type RequestDatum,
  type RequestKind,
  type RoleAuth,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  CvsBasisMismatchError,
  CvsClient,
  parseUQty,
  type BasisCursor,
  type ExpectedBasis,
  type RequestDto,
} from "@cvs/client";
import { decodeValuationEnvelope, encodeRequestDatum } from "@cvs/schemas";
import {
  addressesEqual,
  assetKey,
  buildSettleBatchTx,
  companionCustodyAddress,
  decodeConwayTransaction,
  hexEq,
  mkValue,
  shareAssetOf,
  snapValidityRangeToSlots,
  validPlbAddress,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type BatchRequestItem,
  type RoleAuthWitness,
  type TxAdapter,
  type Utxo,
  type ValuationTxInput,
  type WalletVerificationContext,
} from "@cvs/tx";
import type {
  KeeperActionResult,
  KeeperTelemetryHook,
  KeeperWalletConfig,
  VaultKeeperConfig,
} from "./types.ts";
import {
  assertKeeperWalletEconomics,
  assertValidKeeperWalletConfig,
  assetsEqual,
  buildCompanionCustodyUtxos,
  buildRequestEscrowUtxo,
  buildStateUtxoFromRead,
  collectAllowedSigners,
  collectRoleAuthWithdrawScripts,
  collectVaultCip113Protocols,
  decodeOrReconstructStateDatum,
  dedupHashes,
  floorPosixMsToSlotStart,
  formatError,
  isKeeperOwnedAddress,
  mergeGlobalRefs,
  normalizeAuthList,
  outRefKey,
  parseAddress,
  parseOutRef,
  parsePosixMs,
  parseRoleAuth,
  parseValueMap,
  safeNowMs,
  utxoHasPolicy,
} from "./utils.ts";

const MIN_BRANCH_B_FUNDED_CLAIM_ADA = 3_400_000n;
const DEFAULT_MIN_OUTPUT_ADA = 1_000_000n;
const DEFAULT_SETTLER_REWARD_MIN_ADA = 1_000_000n;
const DEFAULT_MAX_BASIS_RETRIES = 3;
const DEFAULT_VALIDITY_WINDOW_MS = 120_000n;

export interface SettleBatchWorkerOptions {
  readonly client: CvsClient;
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly maxBasisRetries?: number;
  readonly onEvent?: KeeperTelemetryHook;
}

export interface SettleVaultRunOptions {
  readonly expectedBasis?: ExpectedBasis;
  readonly signal?: AbortSignal;
}

interface SimulatedCandidate {
  readonly item: BatchRequestItem;
  readonly kind: RequestKind;
  readonly offered: bigint;
  readonly idleDelta: bigint;
  readonly eDelta: bigint;
  readonly fee: bigint;
  readonly sOut: bigint;
  readonly sIn: bigint;
  readonly settlerFee: bigint;
  readonly usesUnderlyingEscrow: boolean;
  readonly usesShareEscrow: boolean;
}

function witnessMatchesRoleAuth(w: RoleAuthWitness, allowed: readonly RoleAuth[]): boolean {
  for (const a of allowed) {
    if (w.kind === "Key" && a.kind === "Key" && hexEq(w.vkh, a.vkh)) {
      return true;
    }
    if (
      w.kind === "WithdrawScript" &&
      a.kind === "WithdrawScript" &&
      hexEq(w.scriptHash, a.scriptHash)
    ) {
      return true;
    }
    if (w.kind === "CapabilityNft" && a.kind === "CapabilityNft") {
      const targetKey = assetKey(a.policy, a.name).toLowerCase();
      for (const [k, qty] of Object.entries(w.nftUtxo.value.assets)) {
        if (qty >= 1n && k.toLowerCase() === targetKey) {
          return true;
        }
      }
    }
  }
  return false;
}

function resolveEffectiveSettlerAuth(
  settlers: VaultKeeperConfig["config"]["terms"]["settlers"],
  wallet: KeeperWalletConfig,
): { readonly ok: true; readonly auth?: RoleAuthWitness } | { readonly ok: false } {
  const walletWitnesses = normalizeAuthList(wallet.auth);
  if (settlers.kind === "OpenAnySettler") {
    // Never spend a shared CapabilityNft or invoke a WithdrawScript on an OpenAnySettler vault.
    // Preserve an explicit signer-owned Key witness if configured so wallets/mocks sign with signerAddress.
    if (wallet.signerAddress.paymentCredential.type === "VerificationKey") {
      const signerVkh = wallet.signerAddress.paymentCredential.hash;
      const signerKeyWitness = walletWitnesses.find(
        (w): w is Extract<RoleAuthWitness, { readonly kind: "Key" }> =>
          w.kind === "Key" && hexEq(w.vkh, signerVkh),
      );
      if (signerKeyWitness !== undefined) {
        return { ok: true, auth: signerKeyWitness };
      }
    }
    return { ok: true, auth: undefined };
  }

  for (const w of walletWitnesses) {
    if (witnessMatchesRoleAuth(w, settlers.allowed)) {
      return { ok: true, auth: w };
    }
  }

  if (wallet.signerAddress.paymentCredential.type === "VerificationKey") {
    const signerVkh = wallet.signerAddress.paymentCredential.hash;
    if (settlers.allowed.some((a) => a.kind === "Key" && hexEq(a.vkh, signerVkh))) {
      return { ok: true, auth: { kind: "Key", vkh: signerVkh } };
    }
  }

  return { ok: false };
}

function refreshPinnedExpectedBasis(
  pinnedKeys: readonly (keyof BasisCursor)[],
  prev: ExpectedBasis | undefined,
  current: BasisCursor,
): { readonly next: ExpectedBasis; readonly progressed: boolean } {
  const next: Record<string, unknown> = {};
  let progressed = false;
  for (const k of pinnedKeys) {
    const curVal = current[k];
    next[k] = curVal;
    if (prev?.[k] !== curVal) {
      progressed = true;
    }
  }
  return { next: next as ExpectedBasis, progressed };
}

function normalizeRequestKind(raw: string): RequestKind | null {
  if (raw === "deposit" || raw === "DepositExactGross") return "DepositExactGross";
  if (raw === "redeem" || raw === "RedeemExactShares") return "RedeemExactShares";
  return null;
}

function normalizeDeliveryMode(raw: string): DeliveryMode | null {
  if (raw === "funded_claim" || raw === "FundedClaim") return "FundedClaim";
  if (raw === "direct_delivery" || raw === "DirectDelivery") return "DirectDelivery";
  return null;
}

function extractMatchingPortfolioNav(
  envelope: ValuationEnvelope,
  vaultId: Hash28,
  underlying: Asset,
): Extract<ValuationEnvelope["claims"][number], { readonly kind: "PortfolioNAV" }> | null {
  const matched = envelope.claims.filter(
    (c): c is Extract<ValuationEnvelope["claims"][number], { readonly kind: "PortfolioNAV" }> =>
      c.kind === "PortfolioNAV" &&
      hexEq(c.vaultId, vaultId) &&
      assetsEqual(c.denomAsset, underlying),
  );
  return matched.length === 1 ? matched[0]! : null;
}

export class SettleBatchWorker {
  private readonly client: CvsClient;
  private readonly adapter: TxAdapter;
  private readonly wallet: KeeperWalletConfig;
  private readonly maxBasisRetries: number;
  private readonly onEvent?: KeeperTelemetryHook;

  constructor(opts: SettleBatchWorkerOptions) {
    assertValidKeeperWalletConfig(opts.wallet);
    this.client = opts.client;
    this.adapter = opts.adapter;
    this.wallet = opts.wallet;
    const retries = opts.maxBasisRetries ?? DEFAULT_MAX_BASIS_RETRIES;
    if (!Number.isSafeInteger(retries) || retries < 0 || retries > 20) {
      throw new Error(`Invalid maxBasisRetries: ${String(retries)}`);
    }
    this.maxBasisRetries = retries;
    this.onEvent = opts.onEvent;
  }

  private emit(ev: Parameters<KeeperTelemetryHook>[0]): void {
    this.onEvent?.(ev);
  }

  private skip(
    vaultId: Hash28,
    reason: string,
    candidateCount: number,
    timestampMs: bigint,
  ): KeeperActionResult {
    this.emit({
      type: "batch_skipped",
      vaultId,
      reason,
      candidateCount,
      timestampMs,
    });
    return { kind: "skipped", itemCount: 0, reason };
  }

  private fail(vaultId: Hash28, error: string, timestampMs: bigint): KeeperActionResult {
    this.emit({
      type: "worker_error",
      worker: "settler",
      vaultId,
      error,
      timestampMs,
    });
    return { kind: "error", itemCount: 0, error };
  }

  async runVault(
    vault: VaultKeeperConfig,
    opts: SettleVaultRunOptions = {},
  ): Promise<KeeperActionResult> {
    const { config } = vault;
    const batchLogicHash = config.modules.batchLogic;
    const claimScriptHash = config.modules.claimScript;
    const initialNow = safeNowMs(vault.nowMs);

    if (batchLogicHash === null || claimScriptHash === null) {
      return this.skip(vault.vaultId, "async_modules_not_configured", 0, initialNow);
    }

    const authResolution = resolveEffectiveSettlerAuth(config.terms.settlers, this.wallet);
    if (!authResolution.ok) {
      return this.skip(vault.vaultId, "settler_not_allowlisted", 0, initialNow);
    }
    const effectiveAuth = authResolution.auth;

    const pinnedBasisKeys: (keyof BasisCursor)[] | null =
      opts.expectedBasis !== undefined
        ? (Object.keys(opts.expectedBasis) as (keyof BasisCursor)[]).filter(
            (k) => opts.expectedBasis![k] !== undefined,
          )
        : null;
    let expectedBasis: ExpectedBasis | undefined = opts.expectedBasis;

    for (let attempt = 0; attempt <= this.maxBasisRetries; attempt++) {
      const now = safeNowMs(vault.nowMs);

      let openRequests: RequestDto[];
      try {
        openRequests = [];
        for await (const req of this.client.iterateOpenRequests(vault.vaultId, {
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        })) {
          openRequests.push(req);
        }
      } catch (err) {
        return this.fail(vault.vaultId, formatError(err), now);
      }

      if (openRequests.length === 0) {
        return this.skip(vault.vaultId, "no_open_requests", 0, now);
      }

      let readRes;
      try {
        readRes = await this.client.readVault(
          vault.vaultId,
          {
            include: ["snapshot", "nav", "context"],
            ...(expectedBasis !== undefined ? { expectedBasis } : {}),
          },
          {
            retryOnBasisMismatch: false,
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          },
        );
      } catch (err) {
        if (
          err instanceof CvsBasisMismatchError &&
          attempt < this.maxBasisRetries &&
          pinnedBasisKeys !== null &&
          pinnedBasisKeys.length > 0
        ) {
          const { next, progressed } = refreshPinnedExpectedBasis(
            pinnedBasisKeys,
            expectedBasis,
            err.currentBasis,
          );
          if (!progressed) {
            return this.fail(vault.vaultId, formatError(err), now);
          }
          this.emit({
            type: "basis_conflict_retry",
            vaultId: vault.vaultId,
            attempt: attempt + 1,
            maxRetries: this.maxBasisRetries,
            expectedBasis: err.expectedBasis,
            currentBasis: err.currentBasis,
            timestampMs: now,
          });
          expectedBasis = next;
          continue;
        }
        return this.fail(vault.vaultId, formatError(err), now);
      }

      try {
        if (
          readRes.snapshot?.vault.status === "closed" ||
          readRes.basis.stateRef === null ||
          !readRes.context?.stateUtxo ||
          !readRes.context?.configUtxo
        ) {
          return this.skip(vault.vaultId, "vault_closed_or_missing_context", openRequests.length, now);
        }

        const state = decodeOrReconstructStateDatum(readRes, config);
        if (state.configVersion !== config.configVersion) {
          return this.skip(vault.vaultId, "config_version_mismatch", openRequests.length, now);
        }
        if (state.epoch !== null) {
          return this.skip(vault.vaultId, "epoch_active", openRequests.length, now);
        }
        if (!validUQty(state.sequence + 1n)) {
          return this.skip(vault.vaultId, "sequence_overflow", openRequests.length, now);
        }

        const terms = config.terms;
        let stateUtxo = buildStateUtxoFromRead(readRes, config, state);
        if (terms.accountingProfile.kind === "ManagedVault") {
          try {
            const liveStateUtxos = await this.adapter.getUtxosAt(stateUtxo.address);
            const liveState = liveStateUtxos.find(
              (u) => compareOutRef(u.ref, stateUtxo.ref) === 0,
            );
            if (liveState) {
              const stateBeaconKey = assetKey(config.vaultId, TOKEN_STATE_HEX).toLowerCase();
              const underlyingKey =
                terms.underlying.kind === "NativeAsset"
                  ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase()
                  : null;
              const mergedAssets: Record<string, bigint> = { ...stateUtxo.value.assets };
              for (const [k, qty] of Object.entries(liveState.value.assets)) {
                if (qty <= 0n) continue;
                const lk = k.toLowerCase();
                if (lk === stateBeaconKey || (underlyingKey !== null && lk === underlyingKey)) {
                  continue;
                }
                mergedAssets[lk] = qty;
              }
              stateUtxo = {
                ...stateUtxo,
                value: mkValue(stateUtxo.value.lovelace, mergedAssets),
              };
            }
          } catch {
            // Fall back to reconstructed stateUtxo if live lookup is unavailable
          }
        }

        const configRef = parseOutRef(readRes.context.configUtxo.utxoRef);
        const currentSlotMs = floorPosixMsToSlotStart(now, this.wallet.slotConfig);

        if (state.fees !== null && state.fees.lastFeeTimestamp > currentSlotMs) {
          return this.skip(vault.vaultId, "last_fee_timestamp_in_future", openRequests.length, now);
        }

        let windowMs =
          vault.validityWindowMs ??
          (terms.maxTxValidityMs > 0n && terms.maxTxValidityMs < DEFAULT_VALIDITY_WINDOW_MS
            ? terms.maxTxValidityMs
            : DEFAULT_VALIDITY_WINDOW_MS);
        if (
          terms.fees.managementBps > 0n &&
          state.fees !== null &&
          terms.maxTxValidityMs > 0n &&
          windowMs > terms.maxTxValidityMs
        ) {
          windowMs = terms.maxTxValidityMs;
        }

        const rawLower = currentSlotMs;
        let rawUpper = currentSlotMs + windowMs;
        let valuation: ValuationTxInput | undefined;
        let e0: bigint;

        if (terms.accountingProfile.kind === "ManagedVault") {
          if (state.managed === null) {
            return this.skip(vault.vaultId, "missing_managed_state", openRequests.length, now);
          }
          const envCbor = readRes.context.valuationEnvelopeCbor;
          if (!envCbor || envCbor.length === 0) {
            return this.skip(vault.vaultId, "missing_valuation_envelope", openRequests.length, now);
          }
          let envelope: ValuationEnvelope;
          try {
            envelope = decodeValuationEnvelope(decodePlutusData(hexToBytes(envCbor)));
          } catch {
            return this.skip(vault.vaultId, "invalid_valuation_envelope", openRequests.length, now);
          }
          if (
            !hexEq(envelope.magic, CVS_MAGIC_HEX) ||
            envelope.wireVersion !== CVS_WIRE_VERSION ||
            envelope.claims.length < 1 ||
            envelope.claims.length > MAX_VALUATION_CLAIMS
          ) {
            return this.skip(vault.vaultId, "invalid_valuation_envelope", openRequests.length, now);
          }
          const navClaim = extractMatchingPortfolioNav(envelope, vault.vaultId, terms.underlying);
          if (
            !navClaim ||
            navClaim.validity.validFrom > navClaim.validity.validTo ||
            !validUQty(navClaim.grossAssets) ||
            !validUQty(navClaim.totalLiabilities) ||
            !validSQty(navClaim.netEquity) ||
            navClaim.netEquity !== navClaim.grossAssets - navClaim.totalLiabilities
          ) {
            return this.skip(vault.vaultId, "invalid_valuation_envelope", openRequests.length, now);
          }
          const ap = terms.accountingProfile;
          if (navClaim.validity.validTo - navClaim.validity.validFrom > ap.maxValuationAgeMs) {
            return this.skip(vault.vaultId, "valuation_age_exceeds_limit", openRequests.length, now);
          }
          if (navClaim.validity.validFrom > currentSlotMs) {
            return this.skip(vault.vaultId, "valuation_not_yet_valid", openRequests.length, now);
          }
          if (navClaim.validity.validTo < rawUpper) rawUpper = navClaim.validity.validTo;
          if (rawLower >= rawUpper) {
            return this.skip(vault.vaultId, "valuation_window_expired", openRequests.length, now);
          }

          if (navClaim.basis.kind === "OnChainSnapshot") {
            if (compareOutRef(navClaim.basis.stateRef, stateUtxo.ref) !== 0) {
              return this.skip(vault.vaultId, "valuation_state_ref_mismatch", openRequests.length, now);
            }
            e0 = navClaim.netEquity;
          } else if (navClaim.basis.kind === "StrategyNonceExternal") {
            if (navClaim.basis.strategyNonce !== state.managed.strategyNonce) {
              return this.skip(vault.vaultId, "valuation_strategy_nonce_mismatch", openRequests.length, now);
            }
            e0 = state.idleAssets + navClaim.netEquity;
          } else {
            return this.skip(vault.vaultId, "unsupported_epoch_attested_nav", openRequests.length, now);
          }

          const ctxValRef = readRes.context.referenceScripts["valuationValidator"];
          const valRefScript =
            vault.valuationRefScript ??
            (typeof ctxValRef === "string" && ctxValRef.length > 0 ? parseOutRef(ctxValRef) : undefined);

          valuation = {
            envelope,
            ...(valRefScript !== undefined ? { refScript: valRefScript } : {}),
            ...(vault.valuationOracleRefs !== undefined
              ? { oracleRefs: vault.valuationOracleRefs }
              : {}),
          };
        } else {
          if (state.managed !== null) {
            return this.skip(vault.vaultId, "direct_custody_has_managed_state", openRequests.length, now);
          }
          e0 = state.idleAssets;
        }

        let snapped;
        try {
          snapped = snapValidityRangeToSlots(rawLower, rawUpper, this.wallet.slotConfig);
        } catch {
          return this.skip(vault.vaultId, "empty_snapped_validity_window", openRequests.length, now);
        }
        const txLower = snapped.validFromMs;
        const txUpper = snapped.validToMs;

        if (state.fees !== null && txLower < state.fees.lastFeeTimestamp) {
          return this.skip(vault.vaultId, "last_fee_timestamp_in_future", openRequests.length, now);
        }

        if (terms.fees.managementBps > 0n && state.fees !== null) {
          if (txUpper - txLower > terms.maxTxValidityMs) {
            return this.skip(vault.vaultId, "validity_window_exceeds_max", openRequests.length, now);
          }
        }

        const owed0 = owedFeesOf(state.fees);
        const eHold0 = e0 - owed0;
        if (
          terms.accountingProfile.kind === "ManagedVault" &&
          state.managed !== null &&
          terms.accountingProfile.maxNavDeviationBps > 0n &&
          state.economicSupply > 0n
        ) {
          if (
            eHold0 <= 0n ||
            !navWithinCircuitBreaker(
              eHold0,
              state.economicSupply,
              terms.virtualAssets,
              terms.virtualShares,
              state.managed.navAnchorNum,
              state.managed.navAnchorDen,
              terms.accountingProfile.maxNavDeviationBps,
            )
          ) {
            return this.skip(vault.vaultId, "nav_circuit_breaker_tripped", openRequests.length, now);
          }
        }

        if (!(eHold0 > 0n || (eHold0 === 0n && state.economicSupply === 0n))) {
          return this.skip(vault.vaultId, "pre_accrual_insolvent", openRequests.length, now);
        }

        const { effectiveFlags: effPause } = evalPause(state.pause, txLower);
        if ((effPause & PAUSE_ASYNC_REQUEST) !== 0) {
          return this.skip(vault.vaultId, "async_paused", openRequests.length, now);
        }

        let depositsAllowedHealth = false;
        let redeemsAllowedHealth = false;
        let effectiveExitBps = terms.fees.exitBps;
        switch (state.health.kind) {
          case "Healthy":
            depositsAllowedHealth = true;
            redeemsAllowedHealth = true;
            break;
          case "Impaired":
            depositsAllowedHealth = false;
            redeemsAllowedHealth = true;
            break;
          case "Closing":
            if (state.health.insolvent) {
              return this.skip(vault.vaultId, "vault_closing_insolvent", openRequests.length, now);
            }
            depositsAllowedHealth = false;
            redeemsAllowedHealth = true;
            effectiveExitBps = 0n;
            break;
          case "Insolvent":
            return this.skip(vault.vaultId, "vault_insolvent", openRequests.length, now);
        }

        const depositsAllowed =
          depositsAllowedHealth &&
          (terms.executionModes & MODE_ASYNC_ENTRY) !== 0 &&
          (effPause & PAUSE_ENTRY) === 0;
        const redeemsAllowed =
          redeemsAllowedHealth &&
          (terms.executionModes & MODE_ASYNC_EXIT) !== 0 &&
          (effPause & PAUSE_EXIT) === 0;

        if (!depositsAllowed && !redeemsAllowed) {
          return this.skip(vault.vaultId, "entry_and_exit_blocked", openRequests.length, now);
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
          return this.skip(vault.vaultId, "post_accrual_insolvent", openRequests.length, now);
        }

        const uPlBase = terms.underlyingCip113?.programmableLogicBase ?? null;
        const sPlBase =
          terms.shareProfile.kind === "Cip113Programmable"
            ? terms.shareProfile.protocol.programmableLogicBase
            : null;
        const shareAsset = shareAssetOf(vault.vaultId, terms.shareProfile);
        const minOutputAda = vault.minOutputLovelace ?? DEFAULT_MIN_OUTPUT_ADA;

        // Filter & locally simulate each candidate request
        const candidates: SimulatedCandidate[] = [];
        const seenReqRefs = new Set<string>([outRefKey(stateUtxo.ref)]);
        const seenEscRefs = new Set<string>([outRefKey(stateUtxo.ref)]);

        for (const dto of openRequests) {
          if (dto.status !== "open") continue;
          if (!dto.bodyValid || !dto.valueValid || dto.body === null) continue;
          if (!hexEq(dto.vaultId, vault.vaultId) || !hexEq(dto.recovery.vaultId, vault.vaultId)) {
            continue;
          }

          let reqRef;
          let deadlinePosixMs: bigint;
          let refundAddress;
          let controller;
          let receiver;
          let offered: bigint;
          let minimumOutput: bigint;
          let carryLovelace: bigint;
          let settlerFee: bigint;
          let reqValue;
          let bodyCfgVer: bigint;
          let dtoCfgVer: bigint | null;
          try {
            reqRef = parseOutRef(dto.requestRef);
            deadlinePosixMs = parsePosixMs(dto.recovery.deadlinePosixMs, "deadlinePosixMs");
            refundAddress = parseAddress(dto.recovery.refundAddress);
            controller = parseRoleAuth(dto.recovery.controller);
            receiver = parseAddress(dto.body.receiver);
            offered = parseUQty(dto.body.offered);
            minimumOutput = parseUQty(dto.body.minimumOutput);
            carryLovelace = parseUQty(dto.body.carryLovelace);
            settlerFee = parseUQty(dto.body.settlerFee);
            reqValue = parseValueMap(dto.utxoValue);
            bodyCfgVer = BigInt(dto.body.configVersion);
            dtoCfgVer = dto.configVersion !== null ? BigInt(dto.configVersion) : null;
          } catch {
            continue;
          }

          // Strictly non-expired and within maxRequestTtlMs
          if (deadlinePosixMs <= txUpper) continue;
          if (deadlinePosixMs > txLower + terms.maxRequestTtlMs) continue;

          // Matching configVersion or wildcard 0 (`batch_logic.ak:491`)
          if (bodyCfgVer !== 0n && bodyCfgVer !== state.configVersion) continue;
          if (dtoCfgVer !== null && dtoCfgVer !== 0n && dtoCfgVer !== state.configVersion) {
            continue;
          }

          // Tier-1 lean full-fill only
          if (dto.body.allowPartialFill || dto.body.epochId !== null) continue;
          if (!validUQtyPos(offered) || !validUQtyPos(minimumOutput)) continue;

          const kind = normalizeRequestKind(dto.body.kind);
          const deliveryMode = normalizeDeliveryMode(dto.body.deliveryMode);
          if (kind === null || deliveryMode === null) continue;

          if (kind === "DepositExactGross" && !depositsAllowed) continue;
          if (kind === "RedeemExactShares" && !redeemsAllowed) continue;

          const reqKey = outRefKey(reqRef);
          if (seenReqRefs.has(reqKey)) continue;

          const escrowedAsset: Asset = kind === "DepositExactGross" ? terms.underlying : shareAsset;
          const entAsset: Asset = kind === "DepositExactGross" ? shareAsset : terms.underlying;
          const escPlBase = kind === "DepositExactGross" ? uPlBase : sPlBase;
          const entPlBase = kind === "DepositExactGross" ? sPlBase : uPlBase;

          const recovery = {
            vaultId: vault.vaultId,
            controller,
            refundAddress,
            deadlinePosixMs,
          };

          // Verify exact physical value parity with `batch_logic.ak:508-544` (H15)
          const reqAssets = Object.entries(reqValue.assets).filter(([, q]) => q > 0n);
          let pairedEscrowUtxo;
          let escAda = 0n;
          if (escPlBase !== null) {
            // Branch B: RequestDatum UTxO holds pure carryLovelace + settlerFee ADA, zero non-ADA tokens
            if (reqValue.lovelace !== carryLovelace + settlerFee || reqAssets.length !== 0) {
              continue;
            }
            const escDto = dto.cip113EscrowUtxo;
            if (
              escDto === null ||
              escDto.status !== "unspent" ||
              escDto.role !== "request_escrow" ||
              !hexEq(escDto.vaultId, vault.vaultId) ||
              escDto.pairedRef === null ||
              escDto.pairedRef.toLowerCase() !== reqKey ||
              !hexEq(escDto.programmableLogicBase, escPlBase) ||
              !hexEq(escDto.stakeScriptHash, config.modules.requestGuard) ||
              escrowedAsset.kind !== "NativeAsset" ||
              !hexEq(escDto.assetPolicy, escrowedAsset.policy) ||
              !hexEq(escDto.assetName, escrowedAsset.name)
            ) {
              continue;
            }
            let escQty: bigint;
            try {
              escQty = parseUQty(escDto.quantity);
              pairedEscrowUtxo = buildRequestEscrowUtxo(escDto, recovery, reqRef.outputIndex);
            } catch {
              continue;
            }
            if (escQty !== offered) continue;
            if (!hexEq(pairedEscrowUtxo.ref.transactionId, reqRef.transactionId)) continue;
            const escKey = outRefKey(pairedEscrowUtxo.ref);
            if (seenEscRefs.has(escKey) || seenReqRefs.has(escKey) || escKey === reqKey) {
              continue;
            }
            escAda = pairedEscrowUtxo.value.lovelace;
          } else {
            if (dto.cip113EscrowUtxo !== null) continue;
            // Branch A: exact lovelace + exact offered asset, zero foreign non-ADA tokens
            const expectedAda =
              carryLovelace + settlerFee + (escrowedAsset.kind === "Ada" ? offered : 0n);
            if (reqValue.lovelace !== expectedAda) continue;
            if (escrowedAsset.kind === "Ada") {
              if (reqAssets.length !== 0) continue;
            } else {
              const expKey = assetKey(escrowedAsset.policy, escrowedAsset.name).toLowerCase();
              if (
                reqAssets.length !== 1 ||
                reqAssets[0]![0].toLowerCase() !== expKey ||
                reqAssets[0]![1] !== offered
              ) {
                continue;
              }
            }
          }

          if (entPlBase !== null && !validPlbAddress(receiver, entPlBase, vault.vaultId)) {
            continue;
          }
          if (
            deliveryMode === "FundedClaim" &&
            entPlBase !== null &&
            carryLovelace + escAda < MIN_BRANCH_B_FUNDED_CLAIM_ADA
          ) {
            continue;
          }

          // Simulate individual quote & slippage check
          let idleDelta: bigint;
          let eDelta: bigint;
          let fee: bigint;
          let sOut: bigint;
          let sIn: bigint;
          let entQty: bigint;
          if (kind === "DepositExactGross") {
            const q = quoteDeposit(
              acc.ePre,
              state.economicSupply,
              terms.virtualAssets,
              terms.virtualShares,
              terms.fees.entryBps,
              offered,
            );
            if (q.net <= 0n || q.shares < minimumOutput) continue;
            idleDelta = offered;
            eDelta = q.net;
            fee = q.fee;
            sOut = q.shares;
            sIn = 0n;
            entQty = q.shares;
          } else {
            if (state.economicSupply <= 0n || acc.ePre <= 0n) continue;
            if (offered > state.economicSupply) continue;
            const q = quoteRedeem(
              acc.ePre,
              state.economicSupply,
              terms.virtualAssets,
              terms.virtualShares,
              effectiveExitBps,
              offered,
            );
            if (q.gross <= 0n || q.net < minimumOutput) continue;
            idleDelta = -q.net;
            eDelta = -q.gross;
            fee = q.fee;
            sOut = 0n;
            sIn = offered;
            entQty = q.net;
          }

          // Enforce conservative min-UTxO ADA floor on non-Branch-B FundedClaim and DirectDelivery (H15)
          if (!(deliveryMode === "FundedClaim" && entPlBase !== null)) {
            const outputAda = carryLovelace + escAda + (entAsset.kind === "Ada" ? entQty : 0n);
            if (outputAda < minOutputAda) {
              continue;
            }
          }

          const requestDatum: RequestDatum = {
            magic: CVS_MAGIC_HEX,
            wireVersion: CVS_WIRE_VERSION,
            recovery,
            economicBody: {
              configVersion: bodyCfgVer,
              kind,
              offered,
              minimumOutput,
              receiver,
              deliveryMode,
              carryLovelace,
              settlerFee,
              allowPartialFill: false,
              epochId: null,
            },
          };

          seenReqRefs.add(reqKey);
          if (pairedEscrowUtxo) seenEscRefs.add(outRefKey(pairedEscrowUtxo.ref));

          candidates.push({
            item: {
              requestUtxo: {
                ref: reqRef,
                address: {
                  paymentCredential: { type: "Script", hash: config.modules.requestGuard },
                  stakeCredential: null,
                },
                value: reqValue,
                datum: encodeRequestDatum(requestDatum),
                referenceScriptHash: null,
              },
              request: requestDatum,
              ...(pairedEscrowUtxo !== undefined ? { pairedEscrowUtxo } : {}),
            },
            kind,
            offered,
            idleDelta,
            eDelta,
            fee,
            sOut,
            sIn,
            settlerFee,
            usesUnderlyingEscrow: kind === "DepositExactGross" && uPlBase !== null,
            usesShareEscrow: kind === "RedeemExactShares" && sPlBase !== null,
          });
        }

        if (candidates.length === 0) {
          return this.skip(vault.vaultId, "no_settleable_requests", openRequests.length, now);
        }

        // Strict canonical OutRef order
        candidates.sort((a, b) => compareOutRef(a.item.requestUtxo.ref, b.item.requestUtxo.ref));

        const maxBatchLimit = Math.min(
          vault.maxBatchSize ?? terms.maxBatch,
          terms.maxBatch,
          MAX_BATCH_HARD_CAP,
        );
        if (maxBatchLimit < 1) {
          return this.skip(vault.vaultId, "max_batch_size_zero", candidates.length, now);
        }

        // Select batch preserving liquidity, solvency, maxBacking, supply, and UQty bounds.
        // Pass 1 processes candidates in canonical order; redeems blocked by transient pre-netting
        // liquidity and deposits blocked by transient pre-netting maxBacking (M8) are retried in Pass 2.
        const selected: SimulatedCandidate[] = [];
        const deferredRedeems: SimulatedCandidate[] = [];
        const deferredDeposits: SimulatedCandidate[] = [];

        let aggIdleDelta = 0n;
        let aggEDelta = 0n;
        let aggFeeTotal = 0n;
        let aggSOut = 0n;
        let aggSIn = 0n;
        let aggSettlerFee = 0n;

        const tryAccept = (
          c: SimulatedCandidate,
          allowDeferRedeem: boolean,
          allowDeferDeposit: boolean,
        ): boolean => {
          if (selected.length >= maxBatchLimit) return false;
          const nextIdleDelta = aggIdleDelta + c.idleDelta;
          const nextEDelta = aggEDelta + c.eDelta;
          const nextFeeTotal = aggFeeTotal + c.fee;
          const nextSOut = aggSOut + c.sOut;
          const nextSIn = aggSIn + c.sIn;

          if (nextSIn > state.economicSupply) return false;
          const idlePost = state.idleAssets + nextIdleDelta;
          const ePost = acc.ePre + nextEDelta;
          const sPost = state.economicSupply + nextSOut - nextSIn;

          if (idlePost < 0n) {
            if (allowDeferRedeem && c.kind === "RedeemExactShares") {
              deferredRedeems.push(c);
            }
            return false;
          }
          if (!validUQty(idlePost) || !validUQty(sPost)) return false;
          if (!(ePost > 0n || (ePost === 0n && sPost === 0n))) return false;
          const hasDep = nextSOut > 0n;
          if (hasDep && !validUQty(ePost)) return false;
          if (hasDep && terms.maxBacking !== null && ePost > terms.maxBacking) {
            if (allowDeferDeposit && c.kind === "DepositExactGross") {
              deferredDeposits.push(c);
            }
            return false;
          }
          if (acc.feesPre === null && nextFeeTotal !== 0n) return false;
          if (acc.feesPre !== null && !validUQty(acc.feesPre.owedFees + nextFeeTotal)) return false;

          selected.push(c);
          aggIdleDelta = nextIdleDelta;
          aggEDelta = nextEDelta;
          aggFeeTotal = nextFeeTotal;
          aggSOut = nextSOut;
          aggSIn = nextSIn;
          aggSettlerFee += c.settlerFee;
          return true;
        };

        for (const c of candidates) {
          tryAccept(c, true, true);
        }
        const stillDeferredRedeems: SimulatedCandidate[] = [];
        for (const c of deferredRedeems) {
          if (!tryAccept(c, false, false)) {
            stillDeferredRedeems.push(c);
          }
        }
        let acceptedDeferredDeposit = false;
        for (const c of deferredDeposits) {
          if (tryAccept(c, false, false)) {
            acceptedDeferredDeposit = true;
          }
        }
        if (acceptedDeferredDeposit) {
          for (const c of stillDeferredRedeems) {
            tryAccept(c, false, false);
          }
        }

        if (selected.length === 0) {
          return this.skip(vault.vaultId, "all_candidates_failed_simulation", candidates.length, now);
        }

        // Re-sort selected items into strict canonical OutRef order
        selected.sort((a, b) => compareOutRef(a.item.requestUtxo.ref, b.item.requestUtxo.ref));

        // M1: Only enforce optional profitability pre-gate when minSettlerProfitLovelace is explicitly configured
        if (
          vault.minSettlerProfitLovelace !== undefined &&
          aggSettlerFee < vault.minSettlerProfitLovelace
        ) {
          return this.skip(vault.vaultId, "below_min_settler_profit", selected.length, now);
        }

        // Resolve CIP-113 companion custody UTxOs if underlying is CIP-113 and net idleDelta != 0
        let companionCustodyInputs =
          terms.underlyingCip113 !== null
            ? buildCompanionCustodyUtxos(
                readRes.context.cip113CustodyUtxos,
                vault.vaultId,
                terms.underlyingCip113.programmableLogicBase,
              )
            : undefined;

        if (terms.underlyingCip113 !== null && aggIdleDelta !== 0n) {
          if (!companionCustodyInputs || companionCustodyInputs.length === 0) {
            return this.skip(vault.vaultId, "missing_companion_custody", selected.length, now);
          }
          if (aggIdleDelta < 0n) {
            const uKey =
              terms.underlying.kind === "NativeAsset"
                ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase()
                : null;
            let companionUnderlying = 0n;
            for (const u of companionCustodyInputs) {
              companionUnderlying += uKey !== null ? (u.value.assets[uKey] ?? 0n) : u.value.lovelace;
            }
            if (companionUnderlying + aggIdleDelta < 0n) {
              return this.skip(
                vault.vaultId,
                "insufficient_companion_custody",
                selected.length,
                now,
              );
            }
          }
          // M3: Enrich ManagedVault companion custody UTxOs with live non-underlying Tier-1 receipts (`custody.ak:226`)
          if (terms.accountingProfile.kind === "ManagedVault") {
            try {
              const liveCustodyUtxos = await this.adapter.getUtxosAt(
                companionCustodyAddress(
                  terms.underlyingCip113.programmableLogicBase,
                  vault.vaultId,
                ),
              );
              const liveByRef = new Map<string, Utxo>();
              for (const u of liveCustodyUtxos) {
                liveByRef.set(outRefKey(u.ref), u);
              }
              const underlyingKey =
                terms.underlying.kind === "NativeAsset"
                  ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase()
                  : null;
              companionCustodyInputs = companionCustodyInputs.map((u) => {
                const live = liveByRef.get(outRefKey(u.ref));
                if (!live) return u;
                const mergedAssets: Record<string, bigint> = { ...u.value.assets };
                for (const [k, qty] of Object.entries(live.value.assets)) {
                  if (qty <= 0n) continue;
                  const lk = k.toLowerCase();
                  if (underlyingKey !== null && lk === underlyingKey) continue;
                  mergedAssets[lk] = qty;
                }
                const mergedLovelace =
                  live.value.lovelace > u.value.lovelace ? live.value.lovelace : u.value.lovelace;
                return {
                  ...u,
                  value: mkValue(mergedLovelace, mergedAssets),
                };
              });
            } catch {
              // Fall back to indexer-reconstructed companionCustodyInputs if live lookup is unavailable
            }
          }
        }

        const globalRefs = mergeGlobalRefs(vault.globalRefs, readRes.context.referenceScripts);
        const settlerRewardMinLovelace =
          vault.settlerRewardMinLovelace ?? DEFAULT_SETTLER_REWARD_MIN_ADA;

        const plan = buildSettleBatchTx({
          config,
          configRef,
          stateUtxo,
          state,
          items: selected.map((c) => c.item),
          settlerRewardAddress: this.wallet.settlerRewardAddress,
          ...(vault.settlerRewardMinLovelace !== undefined
            ? { settlerRewardMinLovelace: vault.settlerRewardMinLovelace }
            : {}),
          ...(effectiveAuth !== undefined ? { auth: effectiveAuth } : {}),
          ...(companionCustodyInputs !== undefined ? { companionCustodyInputs } : {}),
          ...(valuation !== undefined ? { valuation } : {}),
          ...(vault.cip113 !== undefined ? { cip113: vault.cip113 } : {}),
          txLower,
          txUpper,
          slotConfig: this.wallet.slotConfig,
          ...(globalRefs !== undefined ? { globalRefs } : {}),
        });

        const evaluated = await this.adapter.buildAndEvaluate(plan);

        // Compute independent pre-signing verification context (NEVER trusting evaluated.plan!)
        const deltaS = aggSOut - aggSIn;
        const expectedMint: Record<string, bigint> = {};
        if (deltaS !== 0n && shareAsset.kind === "NativeAsset") {
          expectedMint[assetKey(shareAsset.policy, shareAsset.name).toLowerCase()] = deltaS;
        }

        const usedUnderlyingEscrow = selected.some((c) => c.usesUnderlyingEscrow);
        const usedShareEscrow = selected.some((c) => c.usesShareEscrow);
        const usedAnyEscrow = usedUnderlyingEscrow || usedShareEscrow;

        const expectedSpentInputs: Utxo[] = [
          stateUtxo,
          ...selected.map((c) => c.item.requestUtxo),
          ...selected.flatMap((c) => (c.item.pairedEscrowUtxo ? [c.item.pairedEscrowUtxo] : [])),
          ...(terms.underlyingCip113 !== null && aggIdleDelta !== 0n && companionCustodyInputs
            ? companionCustodyInputs
            : []),
          ...normalizeAuthList(effectiveAuth).flatMap((w) =>
            w.kind === "CapabilityNft" ? [w.nftUtxo] : [],
          ),
        ];

        const withdrawZeroList: (Hash28 | null | undefined)[] = [batchLogicHash];
        if (usedAnyEscrow) {
          withdrawZeroList.push(config.modules.requestGuard);
        }
        if (terms.underlyingCip113 !== null && aggIdleDelta !== 0n) {
          withdrawZeroList.push(vault.vaultId);
        }
        if (valuation !== undefined && terms.accountingProfile.kind === "ManagedVault") {
          withdrawZeroList.push(terms.accountingProfile.valuationValidator);
        }
        if (terms.shareProfile.kind === "Cip113Programmable" && deltaS !== 0n) {
          withdrawZeroList.push(terms.shareProfile.issuanceLogic);
        }

        const addPlbWithdrawScriptsIfSpent = (
          plBase: Hash28,
          plGlobal: Hash28,
          assetPolicy: Hash28 | null,
          transferValidator: Hash28 | undefined,
        ): void => {
          const matched = expectedSpentInputs.filter(
            (inp) =>
              inp.address.paymentCredential.type === "Script" &&
              hexEq(inp.address.paymentCredential.hash, plBase),
          );
          if (matched.length === 0) return;
          withdrawZeroList.push(plGlobal);
          if (
            transferValidator !== undefined &&
            (assetPolicy === null || matched.some((inp) => utxoHasPolicy(inp, assetPolicy)))
          ) {
            withdrawZeroList.push(transferValidator);
          }
        };

        if (terms.underlyingCip113 !== null) {
          addPlbWithdrawScriptsIfSpent(
            terms.underlyingCip113.programmableLogicBase,
            terms.underlyingCip113.programmableLogicGlobal,
            terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null,
            vault.cip113?.underlying?.transferValidator,
          );
        }
        if (terms.shareProfile.kind === "Cip113Programmable") {
          addPlbWithdrawScriptsIfSpent(
            terms.shareProfile.protocol.programmableLogicBase,
            terms.shareProfile.protocol.programmableLogicGlobal,
            terms.shareProfile.sharePolicy,
            vault.cip113?.share?.transferValidator ?? terms.shareProfile.transferValidator,
          );
        }
        for (const ep of vault.cip113?.extraProtocols ?? []) {
          addPlbWithdrawScriptsIfSpent(
            ep.protocol.programmableLogicBase,
            ep.protocol.programmableLogicGlobal,
            null,
            ep.transferValidator,
          );
        }

        const vaultPlbHashes = collectVaultCip113Protocols(vault).map(
          (p) => p.protocol.programmableLogicBase,
        );
        const rewardPlbHash =
          this.wallet.settlerRewardAddress.paymentCredential.type === "Script" &&
          vaultPlbHashes.some((h) => hexEq(h, this.wallet.settlerRewardAddress.paymentCredential.hash))
            ? this.wallet.settlerRewardAddress.paymentCredential.hash
            : undefined;
        const effectiveCip113PlBaseHashes =
          this.wallet.cip113PlBaseHashes !== undefined || rewardPlbHash !== undefined
            ? dedupHashes([...(this.wallet.cip113PlBaseHashes ?? []), rewardPlbHash])
            : undefined;

        const maxValidityWindowSlots =
          terms.fees.managementBps > 0n && state.fees !== null && terms.maxTxValidityMs > 0n
            ? terms.maxTxValidityMs / this.wallet.slotConfig.slotLengthMs
            : undefined;

        const verifyCtx: WalletVerificationContext = {
          userCredentials: this.wallet.userCredentials,
          ...(this.wallet.allowedUserStakeCredentials !== undefined
            ? { allowedUserStakeCredentials: this.wallet.allowedUserStakeCredentials }
            : {}),
          ...(effectiveCip113PlBaseHashes !== undefined
            ? { cip113PlBaseHashes: effectiveCip113PlBaseHashes }
            : {}),
          allowedWithdrawZeroScripts: dedupHashes(withdrawZeroList),
          allowedRoleAuthWithdrawScripts: collectRoleAuthWithdrawScripts(effectiveAuth),
          expectedMint,
          allowedSigners: collectAllowedSigners({ ...this.wallet, auth: effectiveAuth }),
          allowedCertificates: [],
          allowedAuxiliaryLabels: [],
          allowReferenceScriptsOnOutputs: false,
          batchLogicScriptHash: batchLogicHash,
          networkId: this.wallet.networkId,
          ...(maxValidityWindowSlots !== undefined ? { maxValidityWindowSlots } : {}),
          ...(this.wallet.maxFeeLovelace !== undefined
            ? { maxFeeLovelace: this.wallet.maxFeeLovelace }
            : {}),
          ...(this.wallet.maxCollateralLovelace !== undefined
            ? { maxCollateralLovelace: this.wallet.maxCollateralLovelace }
            : {}),
        };

        const approval = verifyWalletEffects(evaluated, verifyCtx);

        // M3: Assert exact snapped slot bounds on decoded CBOR validity range
        if (
          approval.validityRange.validFrom !== snapped.validFromSlot ||
          approval.validityRange.validTo !== snapped.validToSlot
        ) {
          throw new Error(
            `SettleBatch validity range mismatch: expected [${snapped.validFromSlot}, ${snapped.validToSlot}], got [${String(approval.validityRange.validFrom)}, ${String(approval.validityRange.validTo)}]`,
          );
        }

        // C7 + H1 + M1 Step A: Wallet-integrity check strictly BEFORE signTx (always hard Error on breach!)
        const rewardIsKeeperOwned = isKeeperOwnedAddress(
          this.wallet.settlerRewardAddress,
          this.wallet,
          effectiveCip113PlBaseHashes,
        );
        if (rewardIsKeeperOwned) {
          assertKeeperWalletEconomics(approval, {
            minLovelaceDelta: aggSettlerFee - approval.feeLovelace,
            label: "SettleBatch",
          });
        } else {
          // H1: Independently verify external-treasury settlerRewardAddress net lovelace payout in decoded Conway CBOR
          if (aggSettlerFee > 0n) {
            const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), {
              strictCanonical: true,
            });
            const inputByRef = new Map<string, Utxo>();
            for (const u of evaluated.sortedInputs) {
              inputByRef.set(outRefKey(u.ref), u);
            }
            for (const u of evaluated.resolvedCollateralInputs) {
              const k = outRefKey(u.ref);
              if (!inputByRef.has(k)) {
                inputByRef.set(k, u);
              }
            }
            let externalRewardOutLovelace = 0n;
            for (const out of decoded.body.outputs) {
              if (addressesEqual(out.address, this.wallet.settlerRewardAddress)) {
                externalRewardOutLovelace += out.value.lovelace;
              }
            }
            let externalRewardInLovelace = 0n;
            for (const ref of decoded.body.inputs) {
              const k = outRefKey(ref);
              const inp = inputByRef.get(k);
              if (!inp) {
                throw new Error(
                  `Keeper economic gate (SettleBatch): unresolved tx input ${k} during external treasury payout verification`,
                );
              }
              if (addressesEqual(inp.address, this.wallet.settlerRewardAddress)) {
                externalRewardInLovelace += inp.value.lovelace;
              }
            }
            const externalRewardNetLovelace =
              externalRewardOutLovelace - externalRewardInLovelace;
            const expectedRewardMin =
              aggSettlerFee > settlerRewardMinLovelace ? aggSettlerFee : settlerRewardMinLovelace;
            if (externalRewardNetLovelace < expectedRewardMin) {
              throw new Error(
                `Keeper economic gate (SettleBatch): external treasury payout (${externalRewardNetLovelace}) below expected minimum (${expectedRewardMin})`,
              );
            }
          }
          const rewardTopupLovelace =
            aggSettlerFee > 0n && settlerRewardMinLovelace > aggSettlerFee
              ? settlerRewardMinLovelace - aggSettlerFee
              : 0n;
          assertKeeperWalletEconomics(approval, {
            minLovelaceDelta: -approval.feeLovelace - rewardTopupLovelace,
            label: "SettleBatch",
          });
        }

        // M1 Step B: Optional profitability gate (returns skip without calling signTx or tripping circuit breaker)
        if (vault.minSettlerProfitLovelace !== undefined) {
          const actualNetProfit = rewardIsKeeperOwned
            ? (approval.userNetDeltas["lovelace"] ?? 0n)
            : aggSettlerFee - approval.feeLovelace;
          if (actualNetProfit < vault.minSettlerProfitLovelace) {
            return this.skip(vault.vaultId, "below_min_settler_profit", selected.length, now);
          }
        }

        const signed = await this.adapter.signTx(evaluated);
        await verifySignedWitnessBinding(approval, signed);
        const txHash = await this.adapter.submitTx(signed);

        this.emit({
          type: "batch_settled",
          vaultId: vault.vaultId,
          txHash,
          itemCount: selected.length,
          settlerFeeLovelace: aggSettlerFee,
          timestampMs: now,
        });

        return {
          kind: "submitted",
          txHash,
          itemCount: selected.length,
        };
      } catch (err) {
        return this.fail(vault.vaultId, formatError(err), now);
      }
    }

    return this.fail(vault.vaultId, "Exceeded maxBasisRetries", safeNowMs(vault.nowMs));
  }
}
