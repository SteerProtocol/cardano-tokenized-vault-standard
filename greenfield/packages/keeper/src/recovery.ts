// CVS-WIRE-3 Expiry & Standalone CIP-113 RequestEscrow Recovery Worker (`ExpiryRecoveryWorker`).
// Polls open requests via `CvsClient.iterateOpenRequests` and recovers ALL expired requests
// (`nowMs >= deadlinePosixMs`), explicitly INCLUDING `bodyValid === false` and `valueValid === false`
// malformed requests, plus sweeps orphaned standalone CIP-113 `RequestEscrowDatum` UTxOs via
// `buildRecoverRequestEscrowTx`.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  compareOutRef,
  decodePlutusData,
  hexToBytes,
  type DeliveryMode,
  type Hash28,
  type PlutusData,
  type RecoveryHeader,
  type RequestKind,
} from "@cvs/core";
import { CvsClient, parseUQty, type OutRefString, type RequestDto } from "@cvs/client";
import { decodeRequestEscrowDatum, encodeRequestDatum } from "@cvs/schemas";
import {
  buildRecoverRequestEscrowTx,
  buildRecoverRequestTx,
  hexEq,
  requestEscrowAddress,
  validPlbAddress,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type Cip113AssetContext,
  type EvaluatedTx,
  type RecoverRequestEscrowItem,
  type TxAdapter,
  type Utxo,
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
  buildRequestEscrowUtxo,
  collectAllowedSigners,
  collectVaultCip113Protocols,
  dedupHashes,
  floorPosixMsToSlotStart,
  formatError,
  isBadInputsUtxoError,
  isTransientProviderError,
  materializeCip113AssetRefs,
  outRefKey,
  parseAddress,
  parseOutRef,
  parsePosixMs,
  parseRoleAuth,
  parseValueMap,
  resolveCip113ForEscrow,
  safeNowMs,
} from "./utils.ts";

const DEFAULT_MAX_RECOVERIES_PER_TICK = 16;
const DEFAULT_MAX_ESCROWS_PER_TX = 16;
const DEFAULT_FAILED_OUTREF_COOLDOWN_MS = 60_000;

export interface ExpiryRecoveryWorkerOptions {
  readonly client: CvsClient;
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly maxRecoveriesPerTick?: number;
  readonly maxEscrowsPerTx?: number;
  /** Cooldown in ms before retrying a failed expired request or orphan escrow OutRef (default: `60_000`). */
  readonly failedOutRefCooldownMs?: number;
  readonly onEvent?: KeeperTelemetryHook;
}

export interface RecoveryRunOptions {
  readonly signal?: AbortSignal;
  /** Optional pre-fetched orphaned escrow UTxOs (otherwise scanned via `adapter.getUtxosAt`). */
  readonly candidateEscrowUtxos?: readonly Utxo[];
  /** Set to `false` to skip standalone orphaned CIP-113 escrow sweeping during `runVault`. */
  readonly sweepOrphanedEscrows?: boolean;
}

interface PreparedExpiredRequest {
  readonly dto: RequestDto;
  readonly requestUtxo: Utxo;
  readonly recovery: RecoveryHeader;
  readonly pairedEscrowUtxo?: Utxo;
  readonly cip113Protocol?: ReturnType<typeof resolveCip113ForEscrow> extends infer R
    ? R extends { readonly protocol: infer P }
      ? P
      : never
    : never;
  readonly cip113?: Cip113AssetContext;
}

interface PreparedOrphanEscrow {
  readonly item: RecoverRequestEscrowItem;
  readonly withdrawZero: readonly Hash28[];
  readonly deadlinePosixMs: bigint;
}

const EXPIRY_LOWER_TIP_LAG_BUFFER_MS = 30_000n;

function anchorExpiryTxLower(currentSlotMs: bigint, minDeadlinePosixMs: bigint): bigint {
  const lagged = currentSlotMs - EXPIRY_LOWER_TIP_LAG_BUFFER_MS;
  return lagged >= minDeadlinePosixMs ? lagged : minDeadlinePosixMs;
}

function resolveOrphanEscrowCip113(
  vault: VaultKeeperConfig,
  plBase: Hash28,
  utxo: Utxo,
): ReturnType<typeof resolveCip113ForEscrow> {
  const policies: Hash28[] = [];
  const seen = new Set<string>();
  for (const [k, qty] of Object.entries(utxo.value.assets)) {
    if (qty <= 0n) continue;
    const dot = k.indexOf(".");
    if (dot === 56) {
      const pol = k.slice(0, 56).toLowerCase();
      if (!seen.has(pol)) {
        seen.add(pol);
        policies.push(pol);
      }
    }
  }
  if (policies.length === 0) {
    return resolveCip113ForEscrow(vault, plBase, undefined);
  }

  // Prefer vault's own share or underlying policy if present (resists spam-token policy hiding)
  const { terms } = vault.config;
  const sharePolicy =
    terms.shareProfile.kind === "Cip113Programmable"
      ? terms.shareProfile.sharePolicy.toLowerCase()
      : null;
  const underlyingPolicy =
    terms.underlying.kind === "NativeAsset" ? terms.underlying.policy.toLowerCase() : null;

  for (const pol of policies) {
    if (
      (sharePolicy !== null && pol === sharePolicy) ||
      (underlyingPolicy !== null && pol === underlyingPolicy)
    ) {
      const matched = resolveCip113ForEscrow(vault, plBase, pol);
      if (matched !== null) return matched;
    }
  }

  for (const pol of policies) {
    const matched = resolveCip113ForEscrow(vault, plBase, pol);
    if (matched !== null) return matched;
  }
  return null;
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

function resolveRequestDatumForRecovery(
  dto: RequestDto,
  recovery: RecoveryHeader,
): PlutusData | null {
  if (dto.rawDatumCbor !== undefined && dto.rawDatumCbor.length > 0) {
    try {
      return decodePlutusData(hexToBytes(dto.rawDatumCbor));
    } catch {
      // Fall through to structured reconstruction if available
    }
  }
  if (dto.bodyValid && dto.body !== null) {
    try {
      const kind = normalizeRequestKind(dto.body.kind);
      const deliveryMode = normalizeDeliveryMode(dto.body.deliveryMode);
      if (kind !== null && deliveryMode !== null) {
        return encodeRequestDatum({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          recovery,
          economicBody: {
            configVersion: BigInt(dto.body.configVersion),
            kind,
            offered: parseUQty(dto.body.offered),
            minimumOutput: parseUQty(dto.body.minimumOutput),
            receiver: parseAddress(dto.body.receiver),
            deliveryMode,
            carryLovelace: parseUQty(dto.body.carryLovelace),
            settlerFee: parseUQty(dto.body.settlerFee),
            allowPartialFill: dto.body.allowPartialFill,
            epochId: dto.body.epochId === null ? null : parseUQty(dto.body.epochId),
          },
        });
      }
    } catch {
      // Malformed body fields: leave datum null
    }
  }
  return null;
}

export class ExpiryRecoveryWorker {
  private readonly client: CvsClient;
  private readonly adapter: TxAdapter;
  private readonly wallet: KeeperWalletConfig;
  private readonly maxRecoveriesPerTick: number;
  private readonly maxEscrowsPerTx: number;
  private readonly failedOutRefCooldownMs: number;
  private readonly failedOutRefUntilMs = new Map<string, bigint>();
  private readonly onEvent?: KeeperTelemetryHook;

  constructor(opts: ExpiryRecoveryWorkerOptions) {
    assertValidKeeperWalletConfig(opts.wallet);
    this.client = opts.client;
    this.adapter = opts.adapter;
    this.wallet = opts.wallet;
    const maxRec = opts.maxRecoveriesPerTick ?? DEFAULT_MAX_RECOVERIES_PER_TICK;
    const maxEsc = opts.maxEscrowsPerTx ?? DEFAULT_MAX_ESCROWS_PER_TX;
    const failCooldown = opts.failedOutRefCooldownMs ?? DEFAULT_FAILED_OUTREF_COOLDOWN_MS;
    if (!Number.isSafeInteger(maxRec) || maxRec < 1) {
      throw new Error(`Invalid maxRecoveriesPerTick: ${String(maxRec)}`);
    }
    if (!Number.isSafeInteger(maxEsc) || maxEsc < 1) {
      throw new Error(`Invalid maxEscrowsPerTx: ${String(maxEsc)}`);
    }
    if (!Number.isSafeInteger(failCooldown) || failCooldown < 0) {
      throw new Error(`Invalid failedOutRefCooldownMs: ${String(failCooldown)}`);
    }
    this.maxRecoveriesPerTick = maxRec;
    this.maxEscrowsPerTx = maxEsc;
    this.failedOutRefCooldownMs = failCooldown;
    this.onEvent = opts.onEvent;
  }

  private pruneFailedCooldowns(now: bigint): void {
    for (const [k, until] of this.failedOutRefUntilMs) {
      if (now >= until) {
        this.failedOutRefUntilMs.delete(k);
      }
    }
  }

  private isOutRefCoolingDown(key: string, now: bigint): boolean {
    const until = this.failedOutRefUntilMs.get(key.toLowerCase());
    if (until === undefined) return false;
    if (now >= until) {
      this.failedOutRefUntilMs.delete(key.toLowerCase());
      return false;
    }
    return true;
  }

  private recordOutRefFailure(key: string, now: bigint): void {
    if (this.failedOutRefCooldownMs <= 0) return;
    this.failedOutRefUntilMs.set(key.toLowerCase(), now + BigInt(this.failedOutRefCooldownMs));
  }

  clearFailedOutRefCooldowns(): void {
    this.failedOutRefUntilMs.clear();
  }

  private emit(ev: Parameters<KeeperTelemetryHook>[0]): void {
    this.onEvent?.(ev);
  }

  private buildVerifyCtx(allowedWithdrawZeroScripts: readonly Hash28[]): WalletVerificationContext {
    return {
      userCredentials: this.wallet.userCredentials,
      ...(this.wallet.allowedUserStakeCredentials !== undefined
        ? { allowedUserStakeCredentials: this.wallet.allowedUserStakeCredentials }
        : {}),
      ...(this.wallet.cip113PlBaseHashes !== undefined
        ? { cip113PlBaseHashes: this.wallet.cip113PlBaseHashes }
        : {}),
      allowedWithdrawZeroScripts: dedupHashes(allowedWithdrawZeroScripts),
      expectedMint: {},
      allowedSigners: collectAllowedSigners(this.wallet),
      allowedCertificates: [],
      allowedAuxiliaryLabels: [],
      allowReferenceScriptsOnOutputs: false,
      networkId: this.wallet.networkId,
      ...(this.wallet.maxFeeLovelace !== undefined
        ? { maxFeeLovelace: this.wallet.maxFeeLovelace }
        : {}),
      ...(this.wallet.maxCollateralLovelace !== undefined
        ? { maxCollateralLovelace: this.wallet.maxCollateralLovelace }
        : {}),
    };
  }

  private async processOrphanEscrowChunk(
    chunk: readonly PreparedOrphanEscrow[],
    vault: VaultKeeperConfig,
    requestGuardHash: Hash28,
    currentSlotMs: bigint,
    now: bigint,
    results: KeeperActionResult[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (chunk.length === 0 || signal?.aborted) return;
    const escrowRefs: OutRefString[] = chunk.map((c) => outRefKey(c.item.escrowUtxo.ref));
    const requestGuardOnlyGlobalRefs =
      vault.globalRefs?.requestGuard !== undefined
        ? { requestGuard: vault.globalRefs.requestGuard }
        : undefined;

    let evaluated: EvaluatedTx;
    try {
      let maxDeadline = chunk[0]!.deadlinePosixMs;
      for (const c of chunk) {
        if (c.deadlinePosixMs > maxDeadline) maxDeadline = c.deadlinePosixMs;
      }
      const plan = buildRecoverRequestEscrowTx({
        requestGuardHash,
        items: chunk.map((c) => c.item),
        mode: "ExpiryRefund",
        txLower: anchorExpiryTxLower(currentSlotMs, maxDeadline),
        slotConfig: this.wallet.slotConfig,
        ...(requestGuardOnlyGlobalRefs !== undefined
          ? { globalRefs: requestGuardOnlyGlobalRefs }
          : {}),
      });
      evaluated = await this.adapter.buildAndEvaluate(plan);
    } catch (err) {
      if (signal?.aborted) return;
      // H15: Recursive binary-split bisection isolates poisoned escrows while recovering healthy ones.
      // 1B.2: Never bisect on transient provider/rate-limit/transport/funding errors.
      const transient = isTransientProviderError(err);
      if (chunk.length > 1 && !transient) {
        const mid = Math.floor(chunk.length / 2);
        await this.processOrphanEscrowChunk(
          chunk.slice(0, mid),
          vault,
          requestGuardHash,
          currentSlotMs,
          now,
          results,
          signal,
        );
        await this.processOrphanEscrowChunk(
          chunk.slice(mid),
          vault,
          requestGuardHash,
          currentSlotMs,
          now,
          results,
          signal,
        );
        return;
      }
      if (chunk.length === 1 && isBadInputsUtxoError(err)) {
        results.push({ kind: "skipped", itemCount: 0, reason: "contention_retry" });
        return;
      }
      if (chunk.length === 1 && !transient) {
        this.recordOutRefFailure(escrowRefs[0]!, now);
      }
      const msg = formatError(err);
      this.emit({
        type: "worker_error",
        worker: "recovery",
        vaultId: vault.vaultId,
        error: msg,
        timestampMs: now,
      });
      results.push({ kind: "error", itemCount: 0, error: msg });
      return;
    }

    if (signal?.aborted) return;

    try {
      const verifyCtx = this.buildVerifyCtx(chunk.flatMap((c) => c.withdrawZero));
      const approval = verifyWalletEffects(evaluated, verifyCtx);
      // C7: Post-verification economic gate strictly BEFORE signTx!
      assertKeeperWalletEconomics(approval, {
        minLovelaceDelta: -approval.feeLovelace,
        label: "RecoverRequestEscrow",
      });

      if (signal?.aborted) return;
      const signed = await this.adapter.signTx(evaluated);
      await verifySignedWitnessBinding(approval, signed);
      const txHash = await this.adapter.submitTx(signed);

      for (const ref of escrowRefs) {
        this.failedOutRefUntilMs.delete(ref.toLowerCase());
      }

      this.emit({
        type: "escrow_recovered",
        vaultId: vault.vaultId,
        escrowRefs,
        txHash,
        itemCount: chunk.length,
        timestampMs: now,
      });

      results.push({
        kind: "submitted",
        txHash,
        itemCount: chunk.length,
      });
    } catch (err) {
      if (signal?.aborted) return;
      if (chunk.length === 1 && isBadInputsUtxoError(err)) {
        results.push({ kind: "skipped", itemCount: 0, reason: "contention_retry" });
        return;
      }
      if (chunk.length === 1 && !isTransientProviderError(err)) {
        this.recordOutRefFailure(escrowRefs[0]!, now);
      }
      const msg = formatError(err);
      this.emit({
        type: "worker_error",
        worker: "recovery",
        vaultId: vault.vaultId,
        error: msg,
        timestampMs: now,
      });
      results.push({ kind: "error", itemCount: 0, error: msg });
    }
  }

  /**
   * Sweep expired standalone orphaned CIP-113 `RequestEscrowDatum` UTxOs via `buildRecoverRequestEscrowTx`.
   */
  async recoverOrphanedEscrows(
    vault: VaultKeeperConfig,
    opts: {
      readonly candidateEscrowUtxos?: readonly Utxo[];
      readonly excludeEscrowRefs?: ReadonlySet<string>;
      readonly nowMs?: bigint;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<readonly KeeperActionResult[]> {
    if (opts.signal?.aborted) {
      return [];
    }
    const now = opts.nowMs ?? safeNowMs(vault.nowMs);
    this.pruneFailedCooldowns(now);
    const currentSlotMs = floorPosixMsToSlotStart(now, this.wallet.slotConfig);
    const requestGuardHash = vault.config.modules.requestGuard;
    const protocols = collectVaultCip113Protocols(vault);
    if (protocols.length === 0) {
      return [];
    }

    let rawCandidates: Utxo[];
    if (opts.candidateEscrowUtxos !== undefined) {
      rawCandidates = [...opts.candidateEscrowUtxos];
    } else {
      rawCandidates = [];
      for (const proto of protocols) {
        if (opts.signal?.aborted) return [];
        try {
          const addr = requestEscrowAddress(proto.protocol.programmableLogicBase, requestGuardHash);
          const utxos = await this.adapter.getUtxosAt(addr);
          rawCandidates.push(...utxos);
        } catch (err) {
          if (opts.signal?.aborted) return [];
          const msg = formatError(err);
          this.emit({
            type: "worker_error",
            worker: "recovery",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: now,
          });
          return [{ kind: "error", itemCount: 0, error: msg }];
        }
      }
    }

    const seenRefs = new Set<string>(opts.excludeEscrowRefs ?? []);
    const eligible: PreparedOrphanEscrow[] = [];

    for (const utxo of rawCandidates) {
      const key = outRefKey(utxo.ref);
      if (seenRefs.has(key)) continue;
      if (this.isOutRefCoolingDown(key, now)) continue;
      if (utxo.address.paymentCredential.type !== "Script") continue;
      const sc = utxo.address.stakeCredential;
      if (
        sc === null ||
        sc.credential.type !== "Script" ||
        !hexEq(sc.credential.hash, requestGuardHash)
      ) {
        continue;
      }
      if (utxo.datum === null) continue;

      let escDatum;
      try {
        escDatum = decodeRequestEscrowDatum(utxo.datum);
      } catch {
        continue;
      }

      if (!hexEq(escDatum.recovery.vaultId, vault.vaultId)) continue;
      if (currentSlotMs < escDatum.recovery.deadlinePosixMs) continue;

      const plBase = utxo.address.paymentCredential.hash;
      // H15: Skip orphaned CIP-113 escrows carrying CIP-113 tokens whose refundAddress is not Script(plBase) + Inline
      const hasTokens = Object.values(utxo.value.assets).some((q) => q > 0n);
      if (hasTokens && !validPlbAddress(escDatum.recovery.refundAddress, plBase)) {
        continue;
      }

      const resolved = resolveOrphanEscrowCip113(vault, plBase, utxo);
      if (!resolved) continue;

      const cip113 = materializeCip113AssetRefs(resolved.assetCtx, vault.globalRefs);

      seenRefs.add(key);
      const withdrawZero: Hash28[] = [requestGuardHash, resolved.protocol.programmableLogicGlobal];
      if (cip113?.transferValidator) {
        withdrawZero.push(cip113.transferValidator);
      }

      eligible.push({
        item: {
          escrowUtxo: utxo,
          refundAddress: escDatum.recovery.refundAddress,
          cip113Protocol: resolved.protocol,
          ...(cip113 !== undefined ? { cip113 } : {}),
        },
        withdrawZero,
        deadlinePosixMs: escDatum.recovery.deadlinePosixMs,
      });
    }

    if (eligible.length === 0) {
      return [];
    }

    eligible.sort((a, b) => compareOutRef(a.item.escrowUtxo.ref, b.item.escrowUtxo.ref));

    const results: KeeperActionResult[] = [];
    for (let offset = 0; offset < eligible.length; offset += this.maxEscrowsPerTx) {
      if (opts.signal?.aborted) break;
      const chunk = eligible.slice(offset, offset + this.maxEscrowsPerTx);
      await this.processOrphanEscrowChunk(
        chunk,
        vault,
        requestGuardHash,
        currentSlotMs,
        now,
        results,
        opts.signal,
      );
    }

    return results;
  }

  /**
   * Poll open requests for `vault`, recover all expired requests (explicitly including malformed
   * `bodyValid === false` and `valueValid === false` requests), and optionally sweep orphaned
   * standalone CIP-113 `RequestEscrowDatum` UTxOs.
   */
  async runVault(
    vault: VaultKeeperConfig,
    opts: RecoveryRunOptions = {},
  ): Promise<readonly KeeperActionResult[]> {
    const now = safeNowMs(vault.nowMs);
    this.pruneFailedCooldowns(now);
    const currentSlotMs = floorPosixMsToSlotStart(now, this.wallet.slotConfig);
    const requestGuardHash = vault.config.modules.requestGuard;

    let openRequests: RequestDto[];
    try {
      openRequests = [];
      for await (const req of this.client.iterateOpenRequests(vault.vaultId, {
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      })) {
        openRequests.push(req);
      }
    } catch (err) {
      const msg = formatError(err);
      this.emit({
        type: "worker_error",
        worker: "recovery",
        vaultId: vault.vaultId,
        error: msg,
        timestampMs: now,
      });
      return [{ kind: "error", itemCount: 0, error: msg }];
    }

    const openPairedEscrowRefs = new Set<string>();
    const expired: PreparedExpiredRequest[] = [];
    const seenReqRefs = new Set<string>();

    for (const dto of openRequests) {
      if (dto.cip113EscrowUtxo !== null && dto.cip113EscrowUtxo.status === "unspent") {
        openPairedEscrowRefs.add(dto.cip113EscrowUtxo.utxoRef.toLowerCase());
      }
      if (dto.status !== "open") continue;
      if (!hexEq(dto.vaultId, vault.vaultId) || !hexEq(dto.recovery.vaultId, vault.vaultId)) {
        continue;
      }

      // Explicitly include `bodyValid === false` and `valueValid === false` malformed requests!
      let reqRef;
      let deadlinePosixMs: bigint;
      let refundAddress;
      let controller;
      let reqValue;
      try {
        reqRef = parseOutRef(dto.requestRef);
        deadlinePosixMs = parsePosixMs(dto.recovery.deadlinePosixMs, "deadlinePosixMs");
        refundAddress = parseAddress(dto.recovery.refundAddress);
        controller = parseRoleAuth(dto.recovery.controller);
        reqValue = parseValueMap(dto.utxoValue);
      } catch {
        continue;
      }

      if (currentSlotMs < deadlinePosixMs) continue;

      const reqKey = outRefKey(reqRef);
      if (seenReqRefs.has(reqKey)) continue;
      if (this.isOutRefCoolingDown(reqKey, now)) continue;

      const recovery: RecoveryHeader = {
        vaultId: vault.vaultId,
        controller,
        refundAddress,
        deadlinePosixMs,
      };

      let pairedEscrowUtxo: Utxo | undefined;
      let cip113Protocol: PreparedExpiredRequest["cip113Protocol"];
      let cip113: Cip113AssetContext | undefined;

      if (dto.cip113EscrowUtxo !== null && dto.cip113EscrowUtxo.status === "unspent") {
        const esc = dto.cip113EscrowUtxo;
        if (
          esc.role !== "request_escrow" ||
          !hexEq(esc.vaultId, vault.vaultId) ||
          esc.pairedRef === null ||
          esc.pairedRef.toLowerCase() !== reqKey ||
          !hexEq(esc.stakeScriptHash, requestGuardHash)
        ) {
          continue;
        }
        const resolved = resolveCip113ForEscrow(vault, esc.programmableLogicBase, esc.assetPolicy);
        if (!resolved) {
          // Cannot spend paired CIP-113 escrow without its protocol ref
          continue;
        }
        try {
          pairedEscrowUtxo = buildRequestEscrowUtxo(esc, recovery, reqRef.outputIndex);
        } catch {
          continue;
        }
        if (
          !hexEq(pairedEscrowUtxo.ref.transactionId, reqRef.transactionId) ||
          outRefKey(pairedEscrowUtxo.ref) === reqKey
        ) {
          continue;
        }
        // H2: Skip paired expired CIP-113 escrows carrying tokens whose refundAddress is not Script(plBase) + Inline
        const hasEscrowTokens = Object.values(pairedEscrowUtxo.value.assets).some((q) => q > 0n);
        if (hasEscrowTokens && !validPlbAddress(refundAddress, esc.programmableLogicBase)) {
          continue;
        }
        cip113Protocol = resolved.protocol;
        cip113 = materializeCip113AssetRefs(resolved.assetCtx, vault.globalRefs);
      }

      const requestDatum = resolveRequestDatumForRecovery(dto, recovery);

      seenReqRefs.add(reqKey);
      expired.push({
        dto,
        requestUtxo: {
          ref: reqRef,
          address: {
            paymentCredential: { type: "Script", hash: requestGuardHash },
            stakeCredential: null,
          },
          value: reqValue,
          datum: requestDatum,
          referenceScriptHash: null,
        },
        recovery,
        ...(pairedEscrowUtxo !== undefined ? { pairedEscrowUtxo } : {}),
        ...(cip113Protocol !== undefined ? { cip113Protocol } : {}),
        ...(cip113 !== undefined ? { cip113 } : {}),
      });
    }

    expired.sort((a, b) => compareOutRef(a.requestUtxo.ref, b.requestUtxo.ref));
    const toRecover = expired.slice(0, this.maxRecoveriesPerTick);

    const results: KeeperActionResult[] = [];
    const requestGuardOnlyGlobalRefs =
      vault.globalRefs?.requestGuard !== undefined
        ? { requestGuard: vault.globalRefs.requestGuard }
        : undefined;

    for (const entry of toRecover) {
      if (opts.signal?.aborted) break;
      try {
        const plan = buildRecoverRequestTx({
          requestGuardHash,
          requestUtxo: entry.requestUtxo,
          ...(entry.pairedEscrowUtxo !== undefined
            ? { pairedEscrowUtxo: entry.pairedEscrowUtxo }
            : {}),
          refundAddress: entry.recovery.refundAddress,
          mode: "ExpiryRefund",
          ...(entry.cip113Protocol !== undefined ? { cip113Protocol: entry.cip113Protocol } : {}),
          ...(entry.cip113 !== undefined ? { cip113: entry.cip113 } : {}),
          txLower: anchorExpiryTxLower(currentSlotMs, entry.recovery.deadlinePosixMs),
          slotConfig: this.wallet.slotConfig,
          ...(requestGuardOnlyGlobalRefs !== undefined
            ? { globalRefs: requestGuardOnlyGlobalRefs }
            : {}),
        });

        const evaluated = await this.adapter.buildAndEvaluate(plan);
        if (opts.signal?.aborted) break;

        const withdrawZero: Hash28[] = [];
        if (entry.pairedEscrowUtxo !== undefined && entry.cip113Protocol !== undefined) {
          withdrawZero.push(requestGuardHash, entry.cip113Protocol.programmableLogicGlobal);
          if (entry.cip113?.transferValidator) {
            withdrawZero.push(entry.cip113.transferValidator);
          }
        }

        const verifyCtx = this.buildVerifyCtx(withdrawZero);
        const approval = verifyWalletEffects(evaluated, verifyCtx);
        // C7: Post-verification economic gate strictly BEFORE signTx!
        assertKeeperWalletEconomics(approval, {
          minLovelaceDelta: -approval.feeLovelace,
          label: "RecoverRequest",
        });

        if (opts.signal?.aborted) break;
        const signed = await this.adapter.signTx(evaluated);
        await verifySignedWitnessBinding(approval, signed);
        const txHash = await this.adapter.submitTx(signed);
        this.failedOutRefUntilMs.delete(outRefKey(entry.requestUtxo.ref));

        this.emit({
          type: "expiry_recovered",
          vaultId: vault.vaultId,
          requestRef: entry.dto.requestRef,
          txHash,
          itemCount: 1,
          hadPairedEscrow: entry.pairedEscrowUtxo !== undefined,
          timestampMs: now,
        });

        results.push({
          kind: "submitted",
          txHash,
          itemCount: 1,
        });
      } catch (err) {
        if (opts.signal?.aborted) break;
        if (isBadInputsUtxoError(err)) {
          results.push({ kind: "skipped", itemCount: 0, reason: "contention_retry" });
          continue;
        }
        if (!isTransientProviderError(err)) {
          this.recordOutRefFailure(outRefKey(entry.requestUtxo.ref), now);
        }
        const msg = formatError(err);
        this.emit({
          type: "worker_error",
          worker: "recovery",
          vaultId: vault.vaultId,
          error: msg,
          timestampMs: now,
        });
        results.push({ kind: "error", itemCount: 0, error: msg });
      }
    }

    if (opts.sweepOrphanedEscrows !== false && !opts.signal?.aborted) {
      const escrowResults = await this.recoverOrphanedEscrows(vault, {
        ...(opts.candidateEscrowUtxos !== undefined
          ? { candidateEscrowUtxos: opts.candidateEscrowUtxos }
          : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        excludeEscrowRefs: openPairedEscrowRefs,
        nowMs: now,
      });
      results.push(...escrowResults);
    }

    if (results.length === 0) {
      return [{ kind: "skipped", itemCount: 0, reason: "no_expired_requests_or_escrows" }];
    }
    return results;
  }
}
