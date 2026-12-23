// CVS-WIRE-3 Pull-Oracle NAV Publisher (`PullOracleNavPublisher` & `createEd25519CommitteeAttestor`).
// Automatically selects Mode 2 (`STRATEGY_NONCE`) vs Mode 3 (`EPOCH_ID`), gates publication on
// staleness / external-UTxO invalidation / basis change / TTL threshold, fails closed if calculator
// returns null or throws, attests via pure WebCrypto Ed25519 M-of-N committee, and publishes via
// `CvsClient.publishNavSnapshot`.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MAX_VALUATION_CLAIMS, decodePlutusData, encodePlutusDataHex,
  hexToBytes, validPosixMs, validSQty, validUQty,
  type Hash28, type Hash32, type HexString, type NavBasis, type PositionSlot, type ValuationEnvelope,
} from "@cvs/core";
import type {
  CvsClient, NavBasisKind, PublishNavSnapshotPosition, PublishNavSnapshotRequest, VaultNavReportDto,
} from "@cvs/client";
import { decodeValuationEnvelope, encodeValuationEnvelope } from "@cvs/schemas";
import {
  assembleSignedValuationEnvelope, hexEq, signEd25519Raw,
  type PortfolioNavClaim, type PullOracleSigner, type SlotConfig, type TxAdapter,
} from "@cvs/tx";
import type {
  ExternalNavCalculation, ExternalNavCalculator, ExternalNavPositionInput, KeeperActionResult,
  KeeperTelemetryHook, ValuationAttestor, VaultKeeperConfig, VaultNavPublisherConfig,
} from "./types.ts";
import {
  buildStateUtxoFromRead, decodeOrReconstructStateDatum, enrichManagedStateUtxo,
  extractMatchingPortfolioNav, floorPosixMsToSlotStart, formatError, outRefKey, parseOutRef,
  safeNowMs,
} from "./utils.ts";

export type {
  ExternalNavCalculation, ExternalNavCalculator, ExternalNavPositionInput, ValuationAttestor,
  VaultNavPublisherConfig,
};

const DEFAULT_REFRESH_THRESHOLD_RATIO = 0.7;
const DEFAULT_NAV_TTL_MS = 300_000n;
const MAX_DEPENDS_ON_UTXOS = 256;
const MAX_NAV_POSITIONS = 64;
const HEX_EVEN_RE = /^([0-9a-fA-F]{2})+$/;
const HASH32_RE = /^[0-9a-fA-F]{64}$/;

export type Ed25519CommitteeSigner =
  | { readonly index: number; readonly privateKeyPkcs8Der: Uint8Array | CryptoKey }
  | { readonly index: number; readonly sign: (digest32: Uint8Array) => Promise<Uint8Array> | Uint8Array };

export interface Ed25519CommitteeAttestorParams {
  readonly networkDomain: Hash32;
  readonly signers: readonly Ed25519CommitteeSigner[];
}

export interface PullOracleNavPublisherOptions {
  readonly client: CvsClient;
  readonly slotConfig?: SlotConfig;
  readonly adapter?: TxAdapter;
  readonly nowMs?: () => bigint;
  readonly onEvent?: KeeperTelemetryHook;
}

export interface NavPublisherRunOptions {
  readonly force?: boolean;
  readonly nowMs?: bigint;
  readonly signal?: AbortSignal;
}

export interface NavPublishActionResult extends KeeperActionResult {
  readonly snapshotId?: number;
  readonly deduplicated?: boolean;
  readonly mode?: NavBasisKind;
  readonly basisKey?: string;
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

/**
 * Pure WebCrypto Ed25519 M-of-N committee attestor wrapping `@cvs/tx` `signEd25519Raw` and
 * `assembleSignedValuationEnvelope` for Mode 2 (`StrategyNonceExternal`) & Mode 3 (`EpochAttested`).
 */
export function createEd25519CommitteeAttestor(params: Ed25519CommitteeAttestorParams): ValuationAttestor {
  if (typeof params.networkDomain !== "string" || !HASH32_RE.test(params.networkDomain)) {
    throw new Error(`Invalid networkDomain: expected 64-char hex string, got "${String(params.networkDomain)}"`);
  }
  const networkDomain = params.networkDomain.toLowerCase();
  if (params.signers.length < 1) {
    throw new Error("createEd25519CommitteeAttestor requires at least one signer");
  }
  const seenIndices = new Set<number>();
  const pullOracleSigners: PullOracleSigner[] = params.signers.map((entry) => {
    if (!Number.isSafeInteger(entry.index) || entry.index < 0) {
      throw new Error(`Invalid committee signer index: ${String(entry.index)}`);
    }
    if (seenIndices.has(entry.index)) {
      throw new Error(`Duplicate committee signer index: ${String(entry.index)}`);
    }
    seenIndices.add(entry.index);
    if ("sign" in entry) return { signerIndex: entry.index, sign: entry.sign };
    const rawKey =
      entry.privateKeyPkcs8Der instanceof Uint8Array
        ? new Uint8Array(entry.privateKeyPkcs8Der)
        : entry.privateKeyPkcs8Der;
    let cachedKey: Promise<CryptoKey> | null = null;
    const resolveKey = async (): Promise<Uint8Array | CryptoKey> => {
      if (!(rawKey instanceof Uint8Array)) return rawKey;
      if (rawKey.length === 32) return new Uint8Array(rawKey);
      if (cachedKey === null) {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable for Ed25519 PKCS#8 import");
        cachedKey = subtle.importKey("pkcs8", toArrayBufferCopy(rawKey), { name: "Ed25519" }, false, ["sign"]);
      }
      try {
        return await cachedKey;
      } catch (err) {
        cachedKey = null;
        throw err;
      }
    };
    return {
      signerIndex: entry.index,
      sign: async (digest32: Uint8Array) => signEd25519Raw(digest32, await resolveKey()),
    };
  });

  return async (claim: PortfolioNavClaim): Promise<HexString> => {
    const envelope = await assembleSignedValuationEnvelope({
      networkDomain,
      claims: [claim],
      signers: pullOracleSigners,
    });
    return encodePlutusDataHex(encodeValuationEnvelope(envelope));
  };
}

function basisMatchesTarget(existing: NavBasis, target: NavBasis): boolean {
  if (existing.kind !== target.kind) return false;
  if (existing.kind === "StrategyNonceExternal" && target.kind === "StrategyNonceExternal") {
    return existing.strategyNonce === target.strategyNonce;
  }
  if (existing.kind === "EpochAttested" && target.kind === "EpochAttested") {
    return (
      existing.epochId === target.epochId &&
      existing.sealedSeq === target.sealedSeq &&
      existing.strategyNonce === target.strategyNonce
    );
  }
  return false;
}

function shouldRefreshNavSnapshot(params: {
  readonly navReport: VaultNavReportDto | undefined;
  readonly existingEnvelopeCbor: HexString | null | undefined;
  readonly vaultId: Hash28;
  readonly underlying: VaultKeeperConfig["config"]["terms"]["underlying"];
  readonly targetBasis: NavBasis;
  readonly targetStrategyNonce: bigint;
  readonly targetMode: NavBasisKind;
  readonly nowMs: bigint;
  readonly maxAgeMs: bigint;
  readonly thresholdRatio: number;
}): boolean {
  const { navReport, existingEnvelopeCbor } = params;
  if (!navReport || !existingEnvelopeCbor || existingEnvelopeCbor.length === 0) return true;
  if (navReport.staleness.isStale || navReport.staleness.invalidatedAtSlot != null) return true;
  if (navReport.strategyNonce !== params.targetStrategyNonce.toString()) return true;
  if (navReport.provenance !== (params.targetMode === "EPOCH_ID" ? "epoch_attested" : "pull_oracle")) {
    return true;
  }
  let envelope: ValuationEnvelope;
  try {
    envelope = decodeValuationEnvelope(decodePlutusData(hexToBytes(existingEnvelopeCbor)));
  } catch {
    return true;
  }
  if (
    !hexEq(envelope.magic, CVS_MAGIC_HEX) ||
    envelope.wireVersion !== CVS_WIRE_VERSION ||
    envelope.claims.length < 1 ||
    envelope.claims.length > MAX_VALUATION_CLAIMS
  ) {
    return true;
  }
  const existingClaim = extractMatchingPortfolioNav(envelope, params.vaultId, params.underlying);
  if (!existingClaim || !basisMatchesTarget(existingClaim.basis, params.targetBasis)) return true;

  const { validFrom, validTo } = existingClaim.validity;
  if (!validPosixMs(validFrom) || !validPosixMs(validTo)) return true;
  const windowMs = validTo - validFrom;
  if (windowMs <= 0n || windowMs > params.maxAgeMs || params.nowMs >= validTo) return true;
  if (params.nowMs < validFrom) return true;
  if (params.nowMs === validFrom) return false;
  return Number(params.nowMs - validFrom) / Number(windowMs) >= params.thresholdRatio;
}

function normalizeDependsOnUtxos(
  dependsOnUtxos: readonly string[] | undefined,
): readonly string[] | undefined {
  if (dependsOnUtxos === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < dependsOnUtxos.length; i++) {
    const raw = dependsOnUtxos[i];
    if (typeof raw !== "string") {
      throw new Error(`dependsOnUtxos[${i}] must be a "<64-hex>#<index>" string`);
    }
    const canonical = outRefKey(parseOutRef(raw));
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  if (out.length > MAX_DEPENDS_ON_UTXOS) {
    throw new Error(`dependsOnUtxos count (${out.length}) exceeds maximum (${MAX_DEPENDS_ON_UTXOS})`);
  }
  return out;
}

function serializePositions(
  positions: readonly ExternalNavPositionInput[] | undefined,
  stateSlots?: readonly PositionSlot[],
): readonly PublishNavSnapshotPosition[] | undefined {
  if (positions === undefined) return undefined;
  if (positions.length > MAX_NAV_POSITIONS) {
    throw new Error(`positions count (${positions.length}) exceeds maximum (${MAX_NAV_POSITIONS})`);
  }
  const seenSlots = new Set<number>();
  return positions.map((p, i) => {
    if (!Number.isSafeInteger(p.slotIndex) || p.slotIndex < 0) {
      throw new Error(`positions[${i}].slotIndex must be a non-negative safe integer`);
    }
    if (seenSlots.has(p.slotIndex)) {
      throw new Error(`Duplicate positions slotIndex: ${String(p.slotIndex)}`);
    }
    seenSlots.add(p.slotIndex);
    let slotId: Hash32 | undefined;
    if (p.slotId !== undefined) {
      if (typeof p.slotId !== "string" || !HASH32_RE.test(p.slotId)) {
        throw new Error(`positions[${i}].slotId must be a 64-char hex string`);
      }
      slotId = p.slotId.toLowerCase();
    } else if (stateSlots !== undefined) {
      const matched = stateSlots[p.slotIndex];
      if (matched !== undefined && HASH32_RE.test(matched.slotId)) {
        slotId = matched.slotId.toLowerCase();
      }
    }
    if (typeof p.protocolId !== "string" || p.protocolId.trim().length === 0) {
      throw new Error(`positions[${i}].protocolId must be a non-empty string`);
    }
    if (typeof p.positionType !== "string" || p.positionType.trim().length === 0) {
      throw new Error(`positions[${i}].positionType must be a non-empty string`);
    }
    if (!validSQty(p.assetValue)) throw new Error(`positions[${i}].assetValue out of SQty range`);
    if (p.debtValue < 0n || !validUQty(p.debtValue)) {
      throw new Error(`positions[${i}].debtValue out of UQty range`);
    }
    return {
      ...(slotId !== undefined ? { slotId } : {}),
      slotIndex: p.slotIndex,
      protocolId: p.protocolId,
      positionType: p.positionType,
      assetValue: p.assetValue.toString(),
      debtValue: p.debtValue.toString(),
      ...(p.metadata !== undefined ? { metadata: p.metadata } : {}),
    };
  });
}

export class PullOracleNavPublisher {
  private readonly client: CvsClient;
  private readonly slotConfig?: SlotConfig;
  private readonly adapter?: TxAdapter;
  private readonly nowMs?: () => bigint;
  private readonly onEvent?: KeeperTelemetryHook;

  constructor(opts: PullOracleNavPublisherOptions) {
    this.client = opts.client;
    this.slotConfig = opts.slotConfig;
    this.adapter = opts.adapter;
    this.nowMs = opts.nowMs;
    this.onEvent = opts.onEvent;
  }

  private emit(ev: Parameters<KeeperTelemetryHook>[0]): void {
    this.onEvent?.(ev);
  }

  private skip(vaultId: Hash28, reason: string, timestampMs: bigint): NavPublishActionResult {
    this.emit({ type: "nav_skipped", vaultId, reason, timestampMs });
    return { kind: "skipped", itemCount: 0, reason };
  }

  private fail(vaultId: Hash28, error: string, timestampMs: bigint): NavPublishActionResult {
    this.emit({ type: "nav_error", vaultId, error, timestampMs });
    this.emit({ type: "worker_error", worker: "nav-publisher", vaultId, error, timestampMs });
    return { kind: "error", itemCount: 0, error };
  }

  async runVault(
    vault: VaultKeeperConfig,
    opts: NavPublisherRunOptions = {},
  ): Promise<NavPublishActionResult> {
    const now = opts.nowMs ?? safeNowMs(vault.nowMs ?? this.nowMs);
    const pubCfg = vault.navPublisher;
    if (!pubCfg) return this.skip(vault.vaultId, "nav_publisher_not_configured", now);
    if (pubCfg.enabled === false) return this.skip(vault.vaultId, "nav_publisher_disabled", now);
    const { config } = vault;
    if (config.terms.accountingProfile.kind !== "ManagedVault") {
      return this.skip(vault.vaultId, "not_managed_vault", now);
    }
    const maxAgeMs = config.terms.accountingProfile.maxValuationAgeMs;
    if (maxAgeMs <= 0n) return this.fail(vault.vaultId, "Vault maxValuationAgeMs must be positive", now);

    const thresholdRatio = pubCfg.refreshThresholdRatio ?? DEFAULT_REFRESH_THRESHOLD_RATIO;
    if (!Number.isFinite(thresholdRatio) || thresholdRatio <= 0 || thresholdRatio > 1) {
      return this.fail(vault.vaultId, `Invalid refreshThresholdRatio: ${String(thresholdRatio)}`, now);
    }

    let readRes;
    try {
      readRes = await this.client.readVault(
        vault.vaultId,
        { include: ["snapshot", "nav", "context"] },
        { ...(opts.signal !== undefined ? { signal: opts.signal } : {}) },
      );
    } catch (err) {
      return this.fail(vault.vaultId, formatError(err), now);
    }

    try {
      if (
        readRes.snapshot?.vault.status === "closed" ||
        !readRes.snapshot ||
        !readRes.context?.stateUtxo ||
        readRes.basis.stateRef === null
      ) {
        return this.skip(vault.vaultId, "vault_closed_or_missing_context", now);
      }
      const state = decodeOrReconstructStateDatum(readRes, config);
      if (state.configVersion !== config.configVersion) {
        return this.skip(vault.vaultId, "config_version_mismatch", now);
      }
      if (state.managed === null) return this.skip(vault.vaultId, "missing_managed_state", now);
      if (!opts.force && state.epoch !== null && state.epoch.phase === "EpochReady") {
        return this.skip(vault.vaultId, "epoch_ready_nav_locked", now);
      }

      const strategyNonce = state.managed.strategyNonce;
      let mode: NavBasisKind;
      let targetBasis: NavBasis;
      let basisKey: string;
      if (
        state.epoch !== null &&
        (state.epoch.phase === "EpochSealed" || state.epoch.phase === "EpochRealizing")
      ) {
        if (state.epoch.sealedSequence === null) {
          return this.fail(vault.vaultId, `Vault ${vault.vaultId} in ${state.epoch.phase} has null sealedSequence`, now);
        }
        mode = "EPOCH_ID";
        targetBasis = {
          kind: "EpochAttested",
          epochId: state.epoch.epochId,
          sealedSeq: state.epoch.sealedSequence,
          strategyNonce,
        };
        basisKey = `${state.epoch.epochId.toString()}:${state.epoch.sealedSequence.toString()}:${strategyNonce.toString()}`;
      } else {
        mode = "STRATEGY_NONCE";
        targetBasis = { kind: "StrategyNonceExternal", strategyNonce };
        basisKey = strategyNonce.toString();
      }

      if (
        !opts.force &&
        !shouldRefreshNavSnapshot({
          navReport: readRes.nav,
          existingEnvelopeCbor: readRes.context.valuationEnvelopeCbor,
          vaultId: vault.vaultId,
          underlying: config.terms.underlying,
          targetBasis,
          targetStrategyNonce: strategyNonce,
          targetMode: mode,
          nowMs: now,
          maxAgeMs,
          thresholdRatio,
        })
      ) {
        return this.skip(vault.vaultId, "nav_fresh", now);
      }

      const baseStateUtxo = buildStateUtxoFromRead(readRes, config, state);
      const stateUtxo = this.adapter
        ? await enrichManagedStateUtxo(this.adapter, config, baseStateUtxo)
        : baseStateUtxo;

      // FAIL CLOSED: calculator returning null or throwing MUST NEVER substitute 0n!
      const calc = await pubCfg.calculator({
        vaultId: vault.vaultId,
        config: readRes.snapshot.config,
        state: readRes.snapshot.state,
        stateUtxo,
        nowMs: now,
      });
      if (calc === null) return this.skip(vault.vaultId, "calculator_returned_null", now);

      if (calc.grossAssets < 0n || !validUQty(calc.grossAssets)) {
        throw new Error(`Invalid grossAssets: ${calc.grossAssets.toString()}`);
      }
      if (calc.totalLiabilities < 0n || !validUQty(calc.totalLiabilities)) {
        throw new Error(`Invalid totalLiabilities: ${calc.totalLiabilities.toString()}`);
      }
      const netEquity = calc.grossAssets - calc.totalLiabilities;
      if (!validSQty(netEquity)) throw new Error(`Computed netEquity out of SQty range: ${netEquity.toString()}`);

      let validFromMs: bigint;
      if (calc.validFromMs !== undefined) {
        validFromMs = calc.validFromMs;
      } else {
        const currentSlotMs =
          this.slotConfig !== undefined ? floorPosixMsToSlotStart(now, this.slotConfig) : now;
        const rawAsOf: unknown = readRes.asOfPosixMs;
        let indexerAsOfMs: bigint | null = null;
        if (typeof rawAsOf === "number" && Number.isSafeInteger(rawAsOf) && rawAsOf > 0) {
          indexerAsOfMs = BigInt(rawAsOf);
        } else if (typeof rawAsOf === "bigint" && rawAsOf > 0n) {
          indexerAsOfMs = rawAsOf;
        } else if (typeof rawAsOf === "string" && /^[1-9][0-9]*$/.test(rawAsOf)) {
          indexerAsOfMs = BigInt(rawAsOf);
        }
        validFromMs =
          indexerAsOfMs !== null && indexerAsOfMs < currentSlotMs ? indexerAsOfMs : currentSlotMs;
      }
      if (!validPosixMs(validFromMs)) throw new Error(`validFromMs out of posix_ms range: ${validFromMs.toString()}`);

      let validToMs: bigint;
      if (calc.validToMs !== undefined) {
        if (calc.validToMs <= validFromMs) {
          throw new Error(`validToMs (${calc.validToMs.toString()}) must be > validFromMs (${validFromMs.toString()})`);
        }
        const reqAge = calc.validToMs - validFromMs;
        validToMs = validFromMs + (reqAge < maxAgeMs ? reqAge : maxAgeMs);
      } else {
        const desiredTtl = pubCfg.ttlMs ?? (maxAgeMs < DEFAULT_NAV_TTL_MS ? maxAgeMs : DEFAULT_NAV_TTL_MS);
        if (desiredTtl <= 0n) throw new Error(`ttlMs must be positive, got ${desiredTtl.toString()}`);
        validToMs = validFromMs + (desiredTtl < maxAgeMs ? desiredTtl : maxAgeMs);
      }
      if (validToMs <= validFromMs || !validPosixMs(validToMs) || validToMs - validFromMs > maxAgeMs) {
        throw new Error("Resolved NAV validity window violates bounds or maxValuationAgeMs");
      }
      if (calc.validFromMs === undefined && validToMs <= now) {
        return this.skip(vault.vaultId, "indexer_tip_lag_exceeds_ttl", now);
      }

      let asOfSlot: number;
      if (calc.asOfSlot !== undefined) {
        asOfSlot = calc.asOfSlot;
      } else {
        const basisSlot = readRes.basis.slot;
        const navSlot = readRes.nav?.asOfSlot ?? 0;
        const candidateSlot = Math.max(basisSlot, navSlot);
        asOfSlot = basisSlot > 0 && candidateSlot > basisSlot ? basisSlot : candidateSlot;
      }
      if (!Number.isSafeInteger(asOfSlot) || asOfSlot < 0) {
        throw new Error(`Invalid asOfSlot: ${String(asOfSlot)}`);
      }

      // Validate payload fields strictly BEFORE invoking the committee attestor
      const positions = serializePositions(calc.positions, state.managed.positionSlots);
      const dependsOnUtxos = normalizeDependsOnUtxos(calc.dependsOnUtxos);
      const expectedProvenance = mode === "EPOCH_ID" ? "epoch_attested" : "pull_oracle";
      const provenance = calc.provenance ?? pubCfg.provenance ?? expectedProvenance;
      if (provenance !== expectedProvenance) {
        throw new Error(
          `Invalid provenance "${provenance}" for basisKind ${mode} (expected "${expectedProvenance}")`,
        );
      }

      const claim: PortfolioNavClaim = {
        kind: "PortfolioNAV",
        vaultId: vault.vaultId,
        denomAsset: config.terms.underlying,
        basis: targetBasis,
        validity: { validFrom: validFromMs, validTo: validToMs },
        grossAssets: calc.grossAssets,
        totalLiabilities: calc.totalLiabilities,
        netEquity,
      };

      const envelopeCbor = await pubCfg.attestor(claim, {
        vaultId: vault.vaultId,
        mode,
        config: readRes.snapshot.config,
      });
      if (typeof envelopeCbor !== "string" || !HEX_EVEN_RE.test(envelopeCbor)) {
        throw new Error("ValuationAttestor returned invalid or empty envelopeCbor hex");
      }

      const request: PublishNavSnapshotRequest = {
        vaultId: vault.vaultId,
        basisKind: mode,
        basisKey,
        strategyNonce: strategyNonce.toString(),
        asOfSlot,
        validFrom: validFromMs.toString(),
        validTo: validToMs.toString(),
        grossAssets: calc.grossAssets.toString(),
        totalLiabilities: calc.totalLiabilities.toString(),
        netEquity: netEquity.toString(),
        provenance,
        envelopeCbor: envelopeCbor.toLowerCase(),
        ...(positions !== undefined ? { positions } : {}),
        ...(dependsOnUtxos !== undefined ? { dependsOnUtxos } : {}),
      };

      const published = await this.client.publishNavSnapshot(request, pubCfg.auth, {
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });

      this.emit({
        type: "nav_published",
        vaultId: vault.vaultId,
        mode,
        basisKey,
        snapshotId: published.id,
        deduplicated: published.deduplicated,
        grossAssets: calc.grossAssets,
        totalLiabilities: calc.totalLiabilities,
        netEquity,
        timestampMs: now,
      });
      return {
        kind: "submitted",
        itemCount: 1,
        snapshotId: published.id,
        deduplicated: published.deduplicated,
        mode,
        basisKey,
      };
    } catch (err) {
      return this.fail(vault.vaultId, formatError(err), now);
    }
  }
}
