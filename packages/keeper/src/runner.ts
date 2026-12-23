// CVS-WIRE-3 Keeper Orchestrator (`KeeperRunner`).
// Coordinates `PullOracleNavPublisher`, `EpochKeeperWorker`, `SettleBatchWorker`,
// `ClaimDeliveryWorker`, `ExpiryRecoveryWorker`, and `FeeCollectorWorker` with deterministic
// `runOnce()` ticks, `start()`/`stop()` polling loop, exponential backoff, per-(vaultId, worker)
// circuit breakers, pending STATE UTxO confirmation guards, live ConfigDatum reload on
// `config_version_mismatch`, and structured `KeeperTelemetryEvent` telemetry hook.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  TOKEN_CONFIG_HEX,
  decodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  type Address,
  type Hash28,
} from "@cvs/core";
import type { CvsClient } from "@cvs/client";
import { decodeConfigDatum, encodeConfigDatum } from "@cvs/schemas";
import { assetKey, hexEq, type TxAdapter } from "@cvs/tx";
import { ClaimDeliveryWorker } from "./claims.ts";
import { EpochKeeperWorker } from "./epoch-keeper.ts";
import { FeeCollectorWorker } from "./fee-collector.ts";
import { PullOracleNavPublisher } from "./nav-publisher.ts";
import { ExpiryRecoveryWorker } from "./recovery.ts";
import { SettleBatchWorker } from "./settler.ts";
import type {
  KeeperActionResult,
  KeeperTelemetryEvent,
  KeeperTelemetryHook,
  KeeperTickResult,
  KeeperWalletConfig,
  KeeperWorkerKind,
  VaultKeeperActionResult,
  VaultKeeperConfig,
} from "./types.ts";
import {
  PendingSpendTracker,
  configImmutableFieldsEqual,
  formatError,
  isBadInputsUtxoError,
  mergeGlobalRefs,
  parseAddress,
  safeNowMs,
} from "./utils.ts";

interface CircuitState {
  consecutiveFailures: number;
  openUntilMs: bigint | null;
}

export type VaultWorkerName = "nav" | "epoch" | "settler" | "claims" | "recovery" | "fees";

const ALL_VAULT_WORKERS: readonly VaultWorkerName[] = [
  "nav",
  "epoch",
  "settler",
  "claims",
  "recovery",
  "fees",
];

function toKeeperWorkerKind(worker: VaultWorkerName): KeeperWorkerKind {
  switch (worker) {
    case "nav":
      return "nav-publisher";
    case "fees":
      return "fee-collector";
    default:
      return worker;
  }
}

function workerCircuitKey(vaultId: Hash28, worker: VaultWorkerName): string {
  return `${vaultId.toLowerCase()}:${worker}`;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_COOLDOWN_MS = 30_000;

export interface KeeperRunnerOptions {
  readonly client: CvsClient;
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly vaults: readonly VaultKeeperConfig[];
  readonly pollIntervalMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxConsecutiveFailures?: number;
  readonly cooldownMs?: number;
  /**
   * Optional TTL in ms to hold a spent vault `STATE` OutRef as pending confirmation across ticks
   * (cleared immediately once `client.readVault` reports a newer `stateRef`).
   * Defaults to `0` (disabled) for raw `KeeperRunner` instances; `runKeeperDaemon` sets `90_000` ms.
   */
  readonly pendingStateTtlMs?: number;
  /**
   * Cross-verify live `ConfigDatum` reloads against the on-chain `CONFIG` beacon UTxO at
   * `Script(configGuard)`. Defaults to `true` for all live adapters (`adapter.name !== "in-memory-mock"`).
   */
  readonly verifyConfigReloadOnChain?: boolean;
  readonly maxBasisRetries?: number;
  readonly maxClaimsPerTx?: number;
  readonly maxRecoveriesPerTick?: number;
  readonly maxEscrowsPerTx?: number;
  /** Cooldown in ms before `ExpiryRecoveryWorker` retries a failed request/escrow OutRef (default: `60_000`). */
  readonly failedOutRefCooldownMs?: number;
  /** Run only `ClaimDeliveryWorker` (disables nav-publisher, settler, recovery, and fee-collector). */
  readonly claimsOnly?: boolean;
  /** Enable `PullOracleNavPublisher` for vaults with `vault.navPublisher` configured (default: `true` unless `claimsOnly`). */
  readonly enableNavPublisher?: boolean;
  /** Enable `EpochKeeperWorker` for Tier-2 vaults with `vault.epochKeeper.enabled === true` (default: `false`; disabled when `claimsOnly`). */
  readonly enableEpochKeeper?: boolean;
  readonly enableSettler?: boolean;
  readonly enableClaims?: boolean;
  readonly enableRecovery?: boolean;
  /** Enable `FeeCollectorWorker` (default: `false` for backward compatibility; disabled when `claimsOnly`). */
  readonly enableFeeCollector?: boolean;
  readonly nowMs?: () => bigint;
  readonly onEvent?: KeeperTelemetryHook;
  /** Optional lifecycle hook invoked after each completed tick with its wall-clock duration in ms. */
  readonly onTick?: (result: KeeperTickResult, durationMs: number) => void;
}

export class KeeperRunner {
  readonly navPublisher: PullOracleNavPublisher;
  readonly epochKeeper: EpochKeeperWorker;
  readonly settler: SettleBatchWorker;
  readonly claims: ClaimDeliveryWorker;
  readonly recovery: ExpiryRecoveryWorker;
  readonly feeCollector: FeeCollectorWorker;

  private readonly client: CvsClient;
  private readonly adapter: TxAdapter;
  private readonly verifyConfigReloadOnChain: boolean;
  private readonly vaults: VaultKeeperConfig[];
  private readonly pollIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly cooldownMs: number;
  private readonly pendingStateTtlMs: number;
  private readonly claimsOnly: boolean;
  private readonly enableNavPublisher: boolean;
  private readonly enableEpochKeeper: boolean;
  private readonly enableSettler: boolean;
  private readonly enableClaims: boolean;
  private readonly enableRecovery: boolean;
  private readonly enableFeeCollector: boolean;
  private readonly nowMs?: () => bigint;
  private readonly onEvent?: KeeperTelemetryHook;
  private readonly onTick?: (result: KeeperTickResult, durationMs: number) => void;

  private readonly workerCircuits = new Map<string, CircuitState>();
  private readonly claimsCircuit: CircuitState = { consecutiveFailures: 0, openUntilMs: null };
  private readonly pendingStateTracker: PendingSpendTracker;
  private readonly pendingStateByVault = new Map<string, string>();
  private _lastTickCompletedAtMs: number | null = null;
  private _startedAtMs: number | null = null;
  private running = false;
  private loopGen = 0;
  private abortController: AbortController | null = null;
  private sleepAbortController: AbortController | null = null;
  private inFlight: Promise<KeeperTickResult> | null = null;
  private timerId: ReturnType<typeof globalThis.setTimeout> | null = null;

  constructor(opts: KeeperRunnerOptions) {
    const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    const cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const pendingStateTtlMs = opts.pendingStateTtlMs ?? 0;

    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) {
      throw new Error(`Invalid pollIntervalMs: ${String(pollIntervalMs)}`);
    }
    if (!Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < pollIntervalMs) {
      throw new Error(`Invalid maxBackoffMs: ${String(maxBackoffMs)}`);
    }
    if (!Number.isSafeInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) {
      throw new Error(`Invalid maxConsecutiveFailures: ${String(maxConsecutiveFailures)}`);
    }
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) {
      throw new Error(`Invalid cooldownMs: ${String(cooldownMs)}`);
    }
    if (!Number.isSafeInteger(pendingStateTtlMs) || pendingStateTtlMs < 0) {
      throw new Error(`Invalid pendingStateTtlMs: ${String(pendingStateTtlMs)}`);
    }

    this.client = opts.client;
    this.adapter = opts.adapter;
    this.verifyConfigReloadOnChain =
      opts.verifyConfigReloadOnChain ?? opts.adapter.name !== "in-memory-mock";
    this.vaults = opts.vaults.map((v) =>
      v.nowMs === undefined && opts.nowMs !== undefined ? { ...v, nowMs: opts.nowMs } : v,
    );
    this.pollIntervalMs = pollIntervalMs;
    this.maxBackoffMs = maxBackoffMs;
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.cooldownMs = cooldownMs;
    this.pendingStateTtlMs = pendingStateTtlMs;
    this.pendingStateTracker = new PendingSpendTracker(pendingStateTtlMs);
    this.claimsOnly = opts.claimsOnly === true;
    this.enableNavPublisher = this.claimsOnly ? false : (opts.enableNavPublisher ?? true);
    this.enableEpochKeeper = this.claimsOnly ? false : (opts.enableEpochKeeper ?? false);
    this.enableSettler = this.claimsOnly ? false : (opts.enableSettler ?? true);
    this.enableClaims = opts.enableClaims ?? true;
    this.enableRecovery = this.claimsOnly ? false : (opts.enableRecovery ?? true);
    this.enableFeeCollector = this.claimsOnly ? false : (opts.enableFeeCollector ?? false);
    this.nowMs = opts.nowMs;
    this.onEvent = opts.onEvent;
    this.onTick = opts.onTick;

    for (const v of this.vaults) {
      for (const w of this.getEnabledWorkersForVault(v)) {
        const k = workerCircuitKey(v.vaultId, w);
        if (!this.workerCircuits.has(k)) {
          this.workerCircuits.set(k, { consecutiveFailures: 0, openUntilMs: null });
        }
      }
    }

    this.navPublisher = new PullOracleNavPublisher({
      client: opts.client,
      slotConfig: opts.wallet.slotConfig,
      adapter: opts.adapter,
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });

    this.epochKeeper = new EpochKeeperWorker({
      client: opts.client,
      adapter: opts.adapter,
      wallet: opts.wallet,
      ...(opts.maxBasisRetries !== undefined ? { maxBasisRetries: opts.maxBasisRetries } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });

    this.settler = new SettleBatchWorker({
      client: opts.client,
      adapter: opts.adapter,
      wallet: opts.wallet,
      ...(opts.maxBasisRetries !== undefined ? { maxBasisRetries: opts.maxBasisRetries } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });

    this.claims = new ClaimDeliveryWorker({
      client: opts.client,
      adapter: opts.adapter,
      wallet: opts.wallet,
      ...(opts.maxClaimsPerTx !== undefined ? { maxClaimsPerTx: opts.maxClaimsPerTx } : {}),
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });

    this.recovery = new ExpiryRecoveryWorker({
      client: opts.client,
      adapter: opts.adapter,
      wallet: opts.wallet,
      ...(opts.maxRecoveriesPerTick !== undefined
        ? { maxRecoveriesPerTick: opts.maxRecoveriesPerTick }
        : {}),
      ...(opts.maxEscrowsPerTx !== undefined ? { maxEscrowsPerTx: opts.maxEscrowsPerTx } : {}),
      ...(opts.failedOutRefCooldownMs !== undefined
        ? { failedOutRefCooldownMs: opts.failedOutRefCooldownMs }
        : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });

    this.feeCollector = new FeeCollectorWorker({
      client: opts.client,
      adapter: opts.adapter,
      wallet: opts.wallet,
      ...(opts.maxBasisRetries !== undefined ? { maxBasisRetries: opts.maxBasisRetries } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });
  }

  private getEnabledWorkersForVault(vault: VaultKeeperConfig): VaultWorkerName[] {
    const out: VaultWorkerName[] = [];
    if (!this.claimsOnly) {
      if (
        this.enableNavPublisher &&
        vault.navPublisher !== undefined &&
        vault.navPublisher.enabled !== false
      ) {
        out.push("nav");
      }
      if (this.enableEpochKeeper && vault.epochKeeper?.enabled === true) {
        out.push("epoch");
      }
      if (this.enableSettler) {
        out.push("settler");
      }
      if (this.enableRecovery) {
        out.push("recovery");
      }
      if (this.enableFeeCollector && vault.feeCollector?.enabled === true) {
        out.push("fees");
      }
    }
    if (this.enableClaims && vault.config.modules.claimScript !== null) {
      out.push("claims");
    }
    return out;
  }

  private hasActivePerVaultWorkers(): boolean {
    if (this.claimsOnly) return false;
    if (this.enableSettler || this.enableRecovery) return true;
    if (
      this.enableNavPublisher &&
      this.vaults.some((v) => v.navPublisher !== undefined && v.navPublisher.enabled !== false)
    ) {
      return true;
    }
    if (this.enableEpochKeeper && this.vaults.some((v) => v.epochKeeper?.enabled === true)) {
      return true;
    }
    if (this.enableFeeCollector && this.vaults.some((v) => v.feeCollector?.enabled === true)) {
      return true;
    }
    return false;
  }

  private isClaimsOnlyMode(): boolean {
    return this.claimsOnly || (!this.hasActivePerVaultWorkers() && this.enableClaims);
  }

  private currentNowMs(): bigint {
    return safeNowMs(this.nowMs ?? this.vaults[0]?.nowMs);
  }

  private getWorkerCircuit(vaultId: Hash28, worker: VaultWorkerName): CircuitState {
    const k = workerCircuitKey(vaultId, worker);
    let st = this.workerCircuits.get(k);
    if (!st) {
      st = { consecutiveFailures: 0, openUntilMs: null };
      this.workerCircuits.set(k, st);
    }
    return st;
  }

  private isStateOpen(st: CircuitState, now: bigint): boolean {
    return st.openUntilMs !== null && now < st.openUntilMs;
  }

  private emit(ev: KeeperTelemetryEvent): void {
    this.onEvent?.(ev);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Wall-clock UNIX ms timestamp of the last completed `runOnce()` tick, or `null` before first completion. */
  get lastTickCompletedAtMs(): number | null {
    return this._lastTickCompletedAtMs;
  }

  /** Wall-clock UNIX ms timestamp when `start()` was invoked, or `null` when stopped. */
  get startedAtMs(): number | null {
    return this._startedAtMs;
  }

  /** Inspect the live (possibly reloaded) `VaultKeeperConfig` for a given `vaultId`. */
  getVaultConfig(vaultId: Hash28): VaultKeeperConfig | undefined {
    const target = vaultId.toLowerCase();
    return this.vaults.find((v) => v.vaultId.toLowerCase() === target);
  }

  getConsecutiveFailures(vaultId?: Hash28, worker?: VaultWorkerName): number {
    if (vaultId !== undefined && worker !== undefined) {
      return this.workerCircuits.get(workerCircuitKey(vaultId, worker))?.consecutiveFailures ?? 0;
    }
    if (vaultId !== undefined) {
      const prefix = `${vaultId.toLowerCase()}:`;
      let maxFailures = 0;
      for (const [k, st] of this.workerCircuits) {
        if (k.startsWith(prefix) && st.consecutiveFailures > maxFailures) {
          maxFailures = st.consecutiveFailures;
        }
      }
      return maxFailures;
    }
    let maxFailures = this.claimsCircuit.consecutiveFailures;
    for (const st of this.workerCircuits.values()) {
      if (st.consecutiveFailures > maxFailures) {
        maxFailures = st.consecutiveFailures;
      }
    }
    return maxFailures;
  }

  isCircuitOpen(nowMs?: bigint, vaultId?: Hash28, worker?: VaultWorkerName): boolean {
    const now = nowMs ?? this.currentNowMs();
    if (vaultId !== undefined && worker !== undefined) {
      const st = this.workerCircuits.get(workerCircuitKey(vaultId, worker));
      return st !== undefined && this.isStateOpen(st, now);
    }
    if (vaultId !== undefined) {
      const vault = this.getVaultConfig(vaultId);
      if (vault === undefined) return false;
      const enabled = this.getEnabledWorkersForVault(vault);
      if (enabled.length === 0) return false;
      return enabled.every((w) => this.isStateOpen(this.getWorkerCircuit(vault.vaultId, w), now));
    }
    if (this.vaults.length === 0) {
      return this.isStateOpen(this.claimsCircuit, now);
    }
    let checkedAny = false;
    for (const v of this.vaults) {
      const enabled = this.getEnabledWorkersForVault(v);
      for (const w of enabled) {
        checkedAny = true;
        if (!this.isStateOpen(this.getWorkerCircuit(v.vaultId, w), now)) {
          return false;
        }
      }
    }
    if (!checkedAny) {
      return this.isClaimsOnlyMode() ? this.isStateOpen(this.claimsCircuit, now) : false;
    }
    return true;
  }

  /** Returns `true` if ANY enabled worker circuit breaker is open (for a vault or globally). */
  hasAnyCircuitOpen(nowMs?: bigint, vaultId?: Hash28): boolean {
    const now = nowMs ?? this.currentNowMs();
    if (vaultId !== undefined) {
      const vault = this.getVaultConfig(vaultId);
      if (vault === undefined) return false;
      const enabled = this.getEnabledWorkersForVault(vault);
      return enabled.some((w) => this.isStateOpen(this.getWorkerCircuit(vault.vaultId, w), now));
    }
    if (this.isStateOpen(this.claimsCircuit, now)) return true;
    for (const v of this.vaults) {
      const enabled = this.getEnabledWorkersForVault(v);
      if (enabled.some((w) => this.isStateOpen(this.getWorkerCircuit(v.vaultId, w), now))) {
        return true;
      }
    }
    return false;
  }

  resetCircuitBreaker(vaultId?: Hash28, worker?: VaultWorkerName): void {
    if (vaultId !== undefined && worker !== undefined) {
      const st = this.workerCircuits.get(workerCircuitKey(vaultId, worker));
      if (st) {
        st.consecutiveFailures = 0;
        st.openUntilMs = null;
      }
      return;
    }
    if (vaultId !== undefined) {
      for (const w of ALL_VAULT_WORKERS) {
        const st = this.workerCircuits.get(workerCircuitKey(vaultId, w));
        if (st) {
          st.consecutiveFailures = 0;
          st.openUntilMs = null;
        }
      }
      return;
    }
    for (const st of this.workerCircuits.values()) {
      st.consecutiveFailures = 0;
      st.openUntilMs = null;
    }
    this.claimsCircuit.consecutiveFailures = 0;
    this.claimsCircuit.openUntilMs = null;
  }

  computeNextDelayMs(nowMs?: bigint): number {
    const now = nowMs ?? this.currentNowMs();

    if (this.isCircuitOpen(now)) {
      let minRemaining: bigint | null = null;
      const consider = (st: CircuitState) => {
        if (st.openUntilMs !== null && now < st.openUntilMs) {
          const rem = st.openUntilMs - now;
          if (minRemaining === null || rem < minRemaining) {
            minRemaining = rem;
          }
        }
      };
      if (this.vaults.length === 0) {
        consider(this.claimsCircuit);
      } else {
        let consideredAny = false;
        for (const v of this.vaults) {
          for (const w of this.getEnabledWorkersForVault(v)) {
            consideredAny = true;
            consider(this.getWorkerCircuit(v.vaultId, w));
          }
        }
        if (!consideredAny && this.isClaimsOnlyMode()) {
          consider(this.claimsCircuit);
        }
      }
      if (minRemaining !== null) {
        const remaining = Number(minRemaining);
        return Math.max(this.pollIntervalMs, Math.min(remaining, this.maxBackoffMs));
      }
    }

    // Only back off when all currently active (non-open) vault/worker pairs are experiencing failures
    let activeFailures: number | null = null;
    if (this.vaults.length === 0) {
      activeFailures = this.claimsCircuit.consecutiveFailures;
    } else {
      let checkedAny = false;
      for (const v of this.vaults) {
        for (const w of this.getEnabledWorkersForVault(v)) {
          checkedAny = true;
          const st = this.getWorkerCircuit(v.vaultId, w);
          if (this.isStateOpen(st, now)) continue;
          if (activeFailures === null || st.consecutiveFailures < activeFailures) {
            activeFailures = st.consecutiveFailures;
          }
        }
      }
      if (!checkedAny && this.isClaimsOnlyMode()) {
        activeFailures = this.claimsCircuit.consecutiveFailures;
      }
    }

    if (activeFailures === null || activeFailures === 0) {
      return this.pollIntervalMs;
    }
    const exp = Math.min(activeFailures, 10);
    return Math.min(this.maxBackoffMs, this.pollIntervalMs * 2 ** exp);
  }

  private recordPendingStateSpend(vaultId: Hash28, spentStateRef: string | undefined): void {
    if (this.pendingStateTtlMs <= 0 || spentStateRef === undefined || spentStateRef.length === 0) {
      return;
    }
    const vk = vaultId.toLowerCase();
    const refLower = spentStateRef.toLowerCase();
    const nowNum = Number(this.currentNowMs());
    const prevRef = this.pendingStateByVault.get(vk);
    if (prevRef !== undefined && prevRef !== refLower) {
      this.pendingStateTracker.clear(prevRef);
    }
    this.pendingStateTracker.prune(nowNum);
    this.pendingStateTracker.markSpent(refLower, nowNum, this.pendingStateTtlMs);
    this.pendingStateByVault.set(vk, refLower);
  }

  private async tryReloadVaultConfig(
    vaultIndex: number,
    triggerWorker: KeeperWorkerKind,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const vault = this.vaults[vaultIndex];
    if (vault === undefined) return false;
    try {
      const readRes = await this.client.readVault(
        vault.vaultId,
        { include: ["snapshot", "context"] },
        { ...(signal !== undefined ? { signal } : {}) },
      );
      const configCbor =
        readRes.snapshot?.config?.configCbor ?? readRes.context?.configUtxo?.datumCbor ?? null;
      if (typeof configCbor !== "string" || configCbor.trim().length === 0) {
        return false;
      }
      const decoded = decodeConfigDatum(decodePlutusData(hexToBytes(configCbor.trim())));
      if (!hexEq(decoded.vaultId, vault.vaultId)) {
        return false;
      }
      if (decoded.configVersion <= vault.config.configVersion) {
        return false;
      }
      if (!configImmutableFieldsEqual(vault.config, decoded)) {
        return false;
      }
      if (this.verifyConfigReloadOnChain) {
        let cfgGuardAddr: Address;
        const reportedAddr = readRes.context?.configUtxo?.address;
        if (typeof reportedAddr === "string" && reportedAddr.trim().length > 0) {
          const parsedAddr = parseAddress(reportedAddr.trim());
          if (
            parsedAddr.paymentCredential.type !== "Script" ||
            !hexEq(parsedAddr.paymentCredential.hash, decoded.modules.configGuard) ||
            (parsedAddr.stakeCredential !== null && parsedAddr.stakeCredential.type !== "Inline")
          ) {
            return false;
          }
          cfgGuardAddr = parsedAddr;
        } else {
          cfgGuardAddr = {
            paymentCredential: { type: "Script", hash: decoded.modules.configGuard },
            stakeCredential: null,
          };
        }
        let onChainUtxos = await this.adapter.getUtxosAt(cfgGuardAddr);
        if (
          onChainUtxos.length === 0 &&
          (typeof reportedAddr !== "string" || reportedAddr.trim().length === 0) &&
          decoded.terms.stakeRef !== null &&
          decoded.terms.stakeRef.type === "Inline"
        ) {
          onChainUtxos = await this.adapter.getUtxosAt({
            paymentCredential: { type: "Script", hash: decoded.modules.configGuard },
            stakeCredential: decoded.terms.stakeRef,
          });
        }
        const cfgBeaconKey = assetKey(vault.vaultId, TOKEN_CONFIG_HEX).toLowerCase();
        const matching = onChainUtxos.filter(
          (u) =>
            u.datum !== null &&
            Object.entries(u.value.assets).some(
              ([k, q]) => k.toLowerCase() === cfgBeaconKey && q === 1n,
            ),
        );
        if (matching.length !== 1 || matching[0]!.datum === null) {
          return false;
        }
        const expectedCborHex = encodePlutusDataHex(encodeConfigDatum(decoded)).toLowerCase();
        const onChainCborHex = encodePlutusDataHex(matching[0]!.datum).toLowerCase();
        if (onChainCborHex !== expectedCborHex) {
          return false;
        }
      }
      const previousConfigVersion = vault.config.configVersion;
      // Clear any pinned globalRefs keys whose module script hash changed during ExecuteUpdate
      // so upgraded modules are refreshed from readRes.context.referenceScripts instead of stale v1 OutRefs.
      const prevMods = vault.config.modules;
      const nextMods = decoded.modules;
      const cleanedRefs = vault.globalRefs ? { ...vault.globalRefs } : undefined;
      if (cleanedRefs !== undefined) {
        const modKeys = [
          "stateGuard",
          "requestGuard",
          "claimScript",
          "configGuard",
          "metadataGuard",
          "lifecycleLogic",
          "adminLogic",
          "syncLogic",
          "batchLogic",
          "managedLogic",
          "epochLogic",
        ] as const;
        for (const k of modKeys) {
          const prevH = prevMods[k];
          const nextH = nextMods[k];
          if ((prevH ?? null)?.toLowerCase() !== (nextH ?? null)?.toLowerCase()) {
            delete cleanedRefs[k];
            if (k === "batchLogic") {
              delete cleanedRefs.epochBatchLogic;
            }
          }
        }
        const prevValH =
          vault.config.terms.accountingProfile.kind === "ManagedVault"
            ? vault.config.terms.accountingProfile.valuationValidator.toLowerCase()
            : null;
        const nextValH =
          decoded.terms.accountingProfile.kind === "ManagedVault"
            ? decoded.terms.accountingProfile.valuationValidator.toLowerCase()
            : null;
        if (prevValH !== nextValH) {
          delete cleanedRefs.valuationValidator;
        }
      }
      const prevValHash =
        vault.config.terms.accountingProfile.kind === "ManagedVault"
          ? vault.config.terms.accountingProfile.valuationValidator.toLowerCase()
          : null;
      const nextValHash =
        decoded.terms.accountingProfile.kind === "ManagedVault"
          ? decoded.terms.accountingProfile.valuationValidator.toLowerCase()
          : null;
      const nextGlobalRefs = mergeGlobalRefs(cleanedRefs, readRes.context?.referenceScripts);
      const { valuationRefScript: existingValRefScript, ...vaultRest } = vault;
      this.vaults[vaultIndex] = {
        ...vaultRest,
        ...(prevValHash === nextValHash && existingValRefScript !== undefined
          ? { valuationRefScript: existingValRefScript }
          : {}),
        config: decoded,
        ...(nextGlobalRefs !== undefined ? { globalRefs: nextGlobalRefs } : {}),
      };
      this.emit({
        type: "config_reloaded",
        vaultId: vault.vaultId,
        previousConfigVersion,
        newConfigVersion: decoded.configVersion,
        triggerWorker,
        timestampMs: this.currentNowMs(),
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Execute a single deterministic keeper tick across all configured vaults:
   * 1. `PullOracleNavPublisher` per active vault with `navPublisher` configured
   * 2. `EpochKeeperWorker` per active vault with `epochKeeper.enabled === true`
   * 3. `SettleBatchWorker` per active vault (skipped if `STATE` spent or pending confirmation)
   * 4. `ClaimDeliveryWorker` across all active claim-eligible vaults
   * 5. `ExpiryRecoveryWorker` per active vault
   * 6. `FeeCollectorWorker` per active vault (skipped if `STATE` spent or pending confirmation)
   * Overlapping calls coalesce onto the in-flight tick so direct/loop invocations never race.
   */
  async runOnce(opts: { readonly signal?: AbortSignal } = {}): Promise<KeeperTickResult> {
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    const p = this.executeTick(opts).finally(() => {
      if (this.inFlight === p) {
        this.inFlight = null;
      }
    });
    this.inFlight = p;
    return p;
  }

  private async executeTick(opts: { readonly signal?: AbortSignal }): Promise<KeeperTickResult> {
    const wallStartMs = Date.now();
    const finish = (result: KeeperTickResult): KeeperTickResult => {
      const completedAtMs = Date.now();
      this._lastTickCompletedAtMs = completedAtMs;
      this.onTick?.(result, Math.max(0, completedAtMs - wallStartMs));
      return result;
    };
    const now = this.currentNowMs();

    // Determine active (vaultId, worker) pairs for this tick (per-worker isolation + half-open probes)
    const activeWorkerKeys = new Set<string>();
    for (const vault of this.vaults) {
      for (const w of this.getEnabledWorkersForVault(vault)) {
        const st = this.getWorkerCircuit(vault.vaultId, w);
        if (st.openUntilMs !== null) {
          if (now < st.openUntilMs) {
            continue;
          }
          // Cooldown elapsed: transition this (vault, worker) to half-open probe
          st.openUntilMs = null;
        }
        activeWorkerKeys.add(workerCircuitKey(vault.vaultId, w));
      }
    }

    let claimsOpenAtStart = false;
    if (this.claimsCircuit.openUntilMs !== null) {
      if (now < this.claimsCircuit.openUntilMs) {
        claimsOpenAtStart = true;
      } else {
        this.claimsCircuit.openUntilMs = null;
      }
    }

    const hasAnyEnabledVaultWorker = this.vaults.some(
      (v) => this.getEnabledWorkersForVault(v).length > 0,
    );
    if (
      (hasAnyEnabledVaultWorker && activeWorkerKeys.size === 0) ||
      (this.vaults.length === 0 && claimsOpenAtStart) ||
      (this.isClaimsOnlyMode() && claimsOpenAtStart)
    ) {
      return finish({
        timestampMs: now,
        circuitBreakerOpen: true,
        navPublished: 0,
        epochActions: 0,
        feesCollected: 0,
        navPublications: [],
        epochResults: [],
        settled: [],
        claims: [],
        recoveries: [],
        feeCollections: [],
        consecutiveFailures: this.getConsecutiveFailures(),
      });
    }

    const navPublications: VaultKeeperActionResult[] = [];
    const epochResults: VaultKeeperActionResult[] = [];
    const settled: VaultKeeperActionResult[] = [];
    const claims: KeeperActionResult[] = [];
    const recoveries: VaultKeeperActionResult[] = [];
    const feeCollections: VaultKeeperActionResult[] = [];
    let navPublished = 0;
    let epochActions = 0;
    let feesCollected = 0;

    const workerRan = new Set<string>();
    const workerFailed = new Set<string>();
    const configReloadAttempted = new Set<string>();

    const maybeReloadConfig = async (
      vaultIndex: number,
      reason: string | undefined,
      triggerWorker: KeeperWorkerKind,
    ): Promise<void> => {
      if (reason !== "config_version_mismatch") return;
      const v = this.vaults[vaultIndex];
      if (!v) return;
      const vk = v.vaultId.toLowerCase();
      if (configReloadAttempted.has(vk)) return;
      configReloadAttempted.add(vk);
      await this.tryReloadVaultConfig(vaultIndex, triggerWorker, opts.signal);
    };

    // 1. PullOracleNavPublisher (skipped in claimsOnly mode or when vault.navPublisher is absent/disabled)
    if (this.enableNavPublisher && !this.claimsOnly) {
      for (let i = 0; i < this.vaults.length; i++) {
        if (opts.signal?.aborted) break;
        const vault = this.vaults[i]!;
        if (!vault.navPublisher || vault.navPublisher.enabled === false) continue;
        const wk = workerCircuitKey(vault.vaultId, "nav");
        if (!activeWorkerKeys.has(wk)) continue;
        workerRan.add(wk);
        try {
          const res = await this.navPublisher.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          navPublications.push({ ...res, vaultId: vault.vaultId });
          if (res.kind === "submitted") navPublished += 1;
          else if (res.kind === "error") workerFailed.add(wk);
          else if (res.kind === "skipped") {
            await maybeReloadConfig(i, res.reason, "nav-publisher");
          }
        } catch (err) {
          const msg = formatError(err);
          workerFailed.add(wk);
          this.emit({
            type: "nav_error",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          this.emit({
            type: "worker_error",
            worker: "nav-publisher",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          navPublications.push({ kind: "error", itemCount: 0, error: msg, vaultId: vault.vaultId });
        }
      }
    }

    // Cross-tick pending STATE UTxO confirmation check (1B.1):
    // If a previous tick spent a vault's STATE UTxO and TTL hasn't elapsed, probe `basis.stateRef`
    // once to skip STATE-spending workers cleanly until the confirmation block lands.
    const stateUtxoPendingConfirmation = new Set<string>();
    if (this.pendingStateTtlMs > 0 && this.pendingStateByVault.size > 0 && !this.claimsOnly) {
      const nowNum = Number(now);
      for (const vault of this.vaults) {
        if (opts.signal?.aborted) break;
        const vk = vault.vaultId.toLowerCase();
        const pendingRef = this.pendingStateByVault.get(vk);
        if (pendingRef === undefined) continue;
        if (!this.pendingStateTracker.isPending(pendingRef, nowNum)) {
          this.pendingStateByVault.delete(vk);
          continue;
        }
        const hasActiveStateWorker =
          activeWorkerKeys.has(workerCircuitKey(vault.vaultId, "epoch")) ||
          activeWorkerKeys.has(workerCircuitKey(vault.vaultId, "settler")) ||
          activeWorkerKeys.has(workerCircuitKey(vault.vaultId, "fees"));
        if (!hasActiveStateWorker) continue;
        try {
          const probe = await this.client.readVault(
            vault.vaultId,
            { include: [] },
            { ...(opts.signal !== undefined ? { signal: opts.signal } : {}) },
          );
          if (probe.basis.stateRef !== null && probe.basis.stateRef.toLowerCase() === pendingRef) {
            stateUtxoPendingConfirmation.add(vk);
          } else {
            this.pendingStateTracker.clear(pendingRef);
            this.pendingStateByVault.delete(vk);
          }
        } catch {
          // If the lightweight basis probe fails, fall through so the worker reports the error normally.
        }
      }
    }

    // Shared intra-tick stateUtxo contention tracker across EpochKeeperWorker, SettleBatchWorker, and FeeCollectorWorker
    const stateUtxoSpentBy = new Map<string, "epoch" | "settler">();

    // 2. EpochKeeperWorker (skipped in claimsOnly mode or when disabled / vault.epochKeeper.enabled !== true)
    if (this.enableEpochKeeper && !this.claimsOnly) {
      for (let i = 0; i < this.vaults.length; i++) {
        if (opts.signal?.aborted) break;
        const vault = this.vaults[i]!;
        if (vault.epochKeeper?.enabled !== true) continue;
        const wk = workerCircuitKey(vault.vaultId, "epoch");
        if (!activeWorkerKeys.has(wk)) continue;
        const vk = vault.vaultId.toLowerCase();
        if (stateUtxoPendingConfirmation.has(vk)) {
          this.emit({
            type: "epoch_skipped",
            vaultId: vault.vaultId,
            reason: "state_utxo_pending_confirmation",
            timestampMs: this.currentNowMs(),
          });
          epochResults.push({
            kind: "skipped",
            itemCount: 0,
            reason: "state_utxo_pending_confirmation",
            vaultId: vault.vaultId,
          });
          continue;
        }
        workerRan.add(wk);
        try {
          const res = await this.epochKeeper.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          if (res.kind === "error" && isBadInputsUtxoError(res.error ?? "")) {
            this.emit({
              type: "epoch_skipped",
              vaultId: vault.vaultId,
              reason: "contention_retry",
              timestampMs: this.currentNowMs(),
            });
            epochResults.push({
              kind: "skipped",
              itemCount: 0,
              reason: "contention_retry",
              vaultId: vault.vaultId,
            });
            continue;
          }
          epochResults.push({ ...res, vaultId: vault.vaultId });
          if (res.kind === "submitted") {
            epochActions += 1;
            stateUtxoSpentBy.set(vk, "epoch");
            this.recordPendingStateSpend(vault.vaultId, res.spentStateRef);
          } else if (res.kind === "error") {
            workerFailed.add(wk);
          } else if (res.kind === "skipped") {
            await maybeReloadConfig(i, res.reason, "epoch");
          }
        } catch (err) {
          if (isBadInputsUtxoError(err)) {
            this.emit({
              type: "epoch_skipped",
              vaultId: vault.vaultId,
              reason: "contention_retry",
              timestampMs: this.currentNowMs(),
            });
            epochResults.push({
              kind: "skipped",
              itemCount: 0,
              reason: "contention_retry",
              vaultId: vault.vaultId,
            });
            continue;
          }
          const msg = formatError(err);
          workerFailed.add(wk);
          this.emit({
            type: "epoch_error",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          this.emit({
            type: "worker_error",
            worker: "epoch",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          epochResults.push({ kind: "error", itemCount: 0, error: msg, vaultId: vault.vaultId });
        }
      }
    }

    // 3. SettleBatchWorker (skipped if EpochKeeperWorker spent stateUtxo or STATE is pending confirmation)
    if (this.enableSettler && !this.claimsOnly) {
      for (let i = 0; i < this.vaults.length; i++) {
        if (opts.signal?.aborted) break;
        const vault = this.vaults[i]!;
        const wk = workerCircuitKey(vault.vaultId, "settler");
        if (!activeWorkerKeys.has(wk)) continue;
        const vk = vault.vaultId.toLowerCase();
        if (stateUtxoPendingConfirmation.has(vk)) {
          this.emit({
            type: "batch_skipped",
            vaultId: vault.vaultId,
            reason: "state_utxo_pending_confirmation",
            candidateCount: 0,
            timestampMs: this.currentNowMs(),
          });
          settled.push({
            kind: "skipped",
            itemCount: 0,
            reason: "state_utxo_pending_confirmation",
            vaultId: vault.vaultId,
          });
          continue;
        }
        if (stateUtxoSpentBy.has(vk)) {
          this.emit({
            type: "batch_skipped",
            vaultId: vault.vaultId,
            reason: "state_utxo_spent_by_epoch",
            candidateCount: 0,
            timestampMs: this.currentNowMs(),
          });
          settled.push({
            kind: "skipped",
            itemCount: 0,
            reason: "state_utxo_spent_by_epoch",
            vaultId: vault.vaultId,
          });
          continue;
        }
        workerRan.add(wk);
        try {
          const res = await this.settler.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          if (res.kind === "error" && isBadInputsUtxoError(res.error ?? "")) {
            this.emit({
              type: "batch_skipped",
              vaultId: vault.vaultId,
              reason: "contention_retry",
              candidateCount: 0,
              timestampMs: this.currentNowMs(),
            });
            settled.push({
              kind: "skipped",
              itemCount: 0,
              reason: "contention_retry",
              vaultId: vault.vaultId,
            });
            continue;
          }
          settled.push({ ...res, vaultId: vault.vaultId });
          if (res.kind === "submitted") {
            stateUtxoSpentBy.set(vk, "settler");
            this.recordPendingStateSpend(vault.vaultId, res.spentStateRef);
          } else if (res.kind === "error") {
            workerFailed.add(wk);
          } else if (res.kind === "skipped") {
            await maybeReloadConfig(i, res.reason, "settler");
          }
        } catch (err) {
          if (isBadInputsUtxoError(err)) {
            this.emit({
              type: "batch_skipped",
              vaultId: vault.vaultId,
              reason: "contention_retry",
              candidateCount: 0,
              timestampMs: this.currentNowMs(),
            });
            settled.push({
              kind: "skipped",
              itemCount: 0,
              reason: "contention_retry",
              vaultId: vault.vaultId,
            });
            continue;
          }
          const msg = formatError(err);
          workerFailed.add(wk);
          this.emit({
            type: "worker_error",
            worker: "settler",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          settled.push({ kind: "error", itemCount: 0, error: msg, vaultId: vault.vaultId });
        }
      }
    }

    // 4. ClaimDeliveryWorker
    let claimsRan = false;
    let claimsAllFailed = false;
    const claimsActiveVaults = this.vaults.filter(
      (v) =>
        v.config.modules.claimScript !== null &&
        activeWorkerKeys.has(workerCircuitKey(v.vaultId, "claims")),
    );
    const anyClaimScriptConfigured = this.vaults.some((v) => v.config.modules.claimScript !== null);
    const claimsInputVaults =
      claimsActiveVaults.length > 0
        ? claimsActiveVaults
        : !anyClaimScriptConfigured && this.vaults.length > 0
          ? this.vaults
          : [];
    const claimEligibleVaultKeys = new Set<string>(
      claimsActiveVaults.map((v) => v.vaultId.toLowerCase()),
    );
    const claimFailedVaultKeys = new Set<string>();
    const claimSucceededOrIdleVaultKeys = new Set<string>();
    let hasUnattributedClaimError = false;
    if (
      this.enableClaims &&
      !claimsOpenAtStart &&
      claimsInputVaults.length > 0 &&
      !opts.signal?.aborted
    ) {
      claimsRan = true;
      for (const v of claimsActiveVaults) {
        workerRan.add(workerCircuitKey(v.vaultId, "claims"));
      }
      try {
        const resList = await this.claims.run(claimsInputVaults, {
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        });
        for (const res of resList) {
          claims.push(res);
          const attributedKeys =
            res.vaultIds !== undefined && res.vaultIds.length > 0
              ? res.vaultIds.map((v) => v.toLowerCase())
              : res.vaultId !== undefined
                ? [res.vaultId.toLowerCase()]
                : [];
          if (res.kind === "error") {
            let matchedAny = false;
            for (const vk of attributedKeys) {
              if (claimEligibleVaultKeys.has(vk)) {
                claimFailedVaultKeys.add(vk);
                workerFailed.add(`${vk}:claims`);
                matchedAny = true;
              }
            }
            if (!matchedAny) {
              hasUnattributedClaimError = true;
            }
          } else {
            for (const vk of attributedKeys) {
              claimSucceededOrIdleVaultKeys.add(vk);
            }
          }
        }
        if (hasUnattributedClaimError && claimSucceededOrIdleVaultKeys.size === 0) {
          for (const vk of claimEligibleVaultKeys) {
            workerFailed.add(`${vk}:claims`);
          }
        }
        // M2: Only attribute a global claimsCircuit failure when EVERY active claim-eligible vault
        // failed (and no healthy/idle vault succeeded cleanly).
        if (
          resList.length > 0 &&
          resList.every((r) => r.kind === "error") &&
          claimSucceededOrIdleVaultKeys.size === 0 &&
          (claimEligibleVaultKeys.size === 0 ||
            hasUnattributedClaimError ||
            [...claimEligibleVaultKeys].every((vk) => claimFailedVaultKeys.has(vk)))
        ) {
          claimsAllFailed = true;
        }
      } catch (err) {
        const msg = formatError(err);
        claimsAllFailed = true;
        for (const vk of claimEligibleVaultKeys) {
          workerFailed.add(`${vk}:claims`);
        }
        this.emit({
          type: "worker_error",
          worker: "claims",
          error: msg,
          timestampMs: this.currentNowMs(),
        });
        claims.push({ kind: "error", itemCount: 0, error: msg });
      }
    }

    // 5. ExpiryRecoveryWorker
    if (this.enableRecovery && !this.claimsOnly) {
      for (let i = 0; i < this.vaults.length; i++) {
        if (opts.signal?.aborted) break;
        const vault = this.vaults[i]!;
        const wk = workerCircuitKey(vault.vaultId, "recovery");
        if (!activeWorkerKeys.has(wk)) continue;
        workerRan.add(wk);
        try {
          const resList = await this.recovery.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          for (const res of resList) {
            recoveries.push({ ...res, vaultId: vault.vaultId });
            if (res.kind === "error") workerFailed.add(wk);
          }
        } catch (err) {
          const msg = formatError(err);
          workerFailed.add(wk);
          this.emit({
            type: "worker_error",
            worker: "recovery",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          recoveries.push({ kind: "error", itemCount: 0, error: msg, vaultId: vault.vaultId });
        }
      }
    }

    // 6. FeeCollectorWorker (skipped in claimsOnly mode or if STATE was spent / pending confirmation)
    if (this.enableFeeCollector && !this.claimsOnly) {
      for (let i = 0; i < this.vaults.length; i++) {
        if (opts.signal?.aborted) break;
        const vault = this.vaults[i]!;
        if (vault.feeCollector?.enabled !== true) continue;
        const wk = workerCircuitKey(vault.vaultId, "fees");
        if (!activeWorkerKeys.has(wk)) continue;
        const vk = vault.vaultId.toLowerCase();
        if (stateUtxoPendingConfirmation.has(vk)) {
          this.emit({
            type: "fee_skipped",
            vaultId: vault.vaultId,
            reason: "state_utxo_pending_confirmation",
            timestampMs: this.currentNowMs(),
          });
          feeCollections.push({
            kind: "skipped",
            itemCount: 0,
            reason: "state_utxo_pending_confirmation",
            vaultId: vault.vaultId,
          });
          continue;
        }
        const spentBy = stateUtxoSpentBy.get(vk);
        if (spentBy !== undefined) {
          const reason =
            spentBy === "epoch" ? "state_utxo_spent_by_epoch" : "state_utxo_spent_by_settler";
          this.emit({
            type: "fee_skipped",
            vaultId: vault.vaultId,
            reason,
            timestampMs: this.currentNowMs(),
          });
          feeCollections.push({
            kind: "skipped",
            itemCount: 0,
            reason,
            vaultId: vault.vaultId,
          });
          continue;
        }
        workerRan.add(wk);
        try {
          const res = await this.feeCollector.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          if (res.kind === "error" && isBadInputsUtxoError(res.error ?? "")) {
            this.emit({
              type: "fee_skipped",
              vaultId: vault.vaultId,
              reason: "contention_retry",
              timestampMs: this.currentNowMs(),
            });
            feeCollections.push({
              kind: "skipped",
              itemCount: 0,
              reason: "contention_retry",
              vaultId: vault.vaultId,
            });
            continue;
          }
          feeCollections.push({ ...res, vaultId: vault.vaultId });
          if (res.kind === "submitted") {
            feesCollected += 1;
            this.recordPendingStateSpend(vault.vaultId, res.spentStateRef);
          } else if (res.kind === "error") {
            workerFailed.add(wk);
          } else if (res.kind === "skipped") {
            await maybeReloadConfig(i, res.reason, "fee-collector");
          }
        } catch (err) {
          if (isBadInputsUtxoError(err)) {
            this.emit({
              type: "fee_skipped",
              vaultId: vault.vaultId,
              reason: "contention_retry",
              timestampMs: this.currentNowMs(),
            });
            feeCollections.push({
              kind: "skipped",
              itemCount: 0,
              reason: "contention_retry",
              vaultId: vault.vaultId,
            });
            continue;
          }
          const msg = formatError(err);
          workerFailed.add(wk);
          this.emit({
            type: "fee_error",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          this.emit({
            type: "worker_error",
            worker: "fee-collector",
            vaultId: vault.vaultId,
            error: msg,
            timestampMs: this.currentNowMs(),
          });
          feeCollections.push({ kind: "error", itemCount: 0, error: msg, vaultId: vault.vaultId });
        }
      }
    }

    // M6: Compute circuit breaker cooldown deadlines from tick-end `endNow` (not tick-start `now`).
    // Do not penalize circuit state if this tick was intentionally aborted via stop()/signal.
    const endNow = this.currentNowMs();
    if (opts.signal?.aborted) {
      return finish({
        timestampMs: endNow,
        circuitBreakerOpen: this.isCircuitOpen(endNow),
        navPublished,
        epochActions,
        feesCollected,
        navPublications,
        epochResults,
        settled,
        claims,
        recoveries,
        feeCollections,
        consecutiveFailures: this.getConsecutiveFailures(),
      });
    }

    let emittedVaultCircuitOpen = false;
    for (const vault of this.vaults) {
      for (const w of this.getEnabledWorkersForVault(vault)) {
        const wk = workerCircuitKey(vault.vaultId, w);
        if (!workerRan.has(wk)) continue;
        const st = this.getWorkerCircuit(vault.vaultId, w);
        if (workerFailed.has(wk)) {
          st.consecutiveFailures += 1;
          if (st.consecutiveFailures >= this.maxConsecutiveFailures) {
            st.openUntilMs = endNow + BigInt(this.cooldownMs);
            emittedVaultCircuitOpen = true;
            this.emit({
              type: "circuit_breaker_open",
              vaultId: vault.vaultId,
              worker: toKeeperWorkerKind(w),
              consecutiveFailures: st.consecutiveFailures,
              cooldownMs: this.cooldownMs,
              cooldownUntilMs: st.openUntilMs,
              timestampMs: endNow,
            });
          }
        } else {
          st.consecutiveFailures = 0;
          st.openUntilMs = null;
        }
      }
    }

    if (claimsRan) {
      if (claimsAllFailed) {
        this.claimsCircuit.consecutiveFailures += 1;
        if (this.claimsCircuit.consecutiveFailures >= this.maxConsecutiveFailures) {
          this.claimsCircuit.openUntilMs = endNow + BigInt(this.cooldownMs);
          if (!emittedVaultCircuitOpen) {
            this.emit({
              type: "circuit_breaker_open",
              worker: "claims",
              consecutiveFailures: this.claimsCircuit.consecutiveFailures,
              cooldownMs: this.cooldownMs,
              cooldownUntilMs: this.claimsCircuit.openUntilMs,
              timestampMs: endNow,
            });
          }
        }
      } else {
        this.claimsCircuit.consecutiveFailures = 0;
        this.claimsCircuit.openUntilMs = null;
      }
    }

    return finish({
      timestampMs: endNow,
      circuitBreakerOpen: this.isCircuitOpen(endNow),
      navPublished,
      epochActions,
      feesCollected,
      navPublications,
      epochResults,
      settled,
      claims,
      recoveries,
      feeCollections,
      consecutiveFailures: this.getConsecutiveFailures(),
    });
  }

  /** Start non-overlapping background polling with exponential backoff and circuit breaker. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this._startedAtMs = Date.now();
    this._lastTickCompletedAtMs = null;
    this.loopGen += 1;
    const gen = this.loopGen;
    const controller = new AbortController();
    this.abortController = controller;

    const scheduleNext = (delayMs: number): void => {
      if (!this.running || gen !== this.loopGen) return;
      const sleepCtrl = new AbortController();
      this.sleepAbortController = sleepCtrl;
      const onSleepAbort = () => {
        if (this.timerId !== null) {
          globalThis.clearTimeout(this.timerId);
          this.timerId = null;
        }
      };
      sleepCtrl.signal.addEventListener("abort", onSleepAbort, { once: true });
      this.timerId = globalThis.setTimeout(() => {
        this.timerId = null;
        if (this.sleepAbortController === sleepCtrl) {
          this.sleepAbortController = null;
        }
        sleepCtrl.signal.removeEventListener("abort", onSleepAbort);
        if (!this.running || gen !== this.loopGen) return;
        void this.runOnce({ signal: controller.signal })
          .catch((err) => {
            if (controller.signal.aborted) return;
            this.emit({
              type: "worker_error",
              worker: "runner",
              error: formatError(err),
              timestampMs: this.currentNowMs(),
            });
          })
          .finally(() => {
            if (this.running && gen === this.loopGen) {
              scheduleNext(this.computeNextDelayMs());
            }
          });
      }, delayMs);
    };
    scheduleNext(0);
  }

  /** Stop the background polling loop, abort in-flight work, and cancel any scheduled timer. */
  stop(): void {
    this.running = false;
    this._startedAtMs = null;
    this.loopGen += 1;
    if (this.sleepAbortController !== null) {
      this.sleepAbortController.abort();
      this.sleepAbortController = null;
    }
    if (this.timerId !== null) {
      globalThis.clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  /**
   * Gracefully stop the background polling loop: prevent new ticks, cancel any pending sleep timer,
   * and wait for any currently executing in-flight tick to finish before resolving.
   * Idempotent if called multiple times or when idle.
   */
  async stopAndDrain(): Promise<void> {
    this.running = false;
    this._startedAtMs = null;
    this.loopGen += 1;
    if (this.sleepAbortController !== null) {
      this.sleepAbortController.abort();
      this.sleepAbortController = null;
    }
    if (this.timerId !== null) {
      globalThis.clearTimeout(this.timerId);
      this.timerId = null;
    }
    const pending = this.inFlight;
    if (pending !== null) {
      try {
        await pending;
      } catch {
        // Error already surfaced to caller / telemetry hook; drain completes cleanly.
      }
    }
    if (!this.running) {
      this.abortController = null;
    }
  }
}
