// CVS-WIRE-3 Keeper Orchestrator (`KeeperRunner`).
// Coordinates `SettleBatchWorker`, `ClaimDeliveryWorker`, and `ExpiryRecoveryWorker`
// with deterministic `runOnce()` ticks, `start()`/`stop()` polling loop,
// exponential backoff, circuit breaker (`maxConsecutiveFailures`, `cooldownMs`),
// and structured `KeeperTelemetryEvent` telemetry hook.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import type { Hash28 } from "@cvs/core";
import type { CvsClient } from "@cvs/client";
import type { TxAdapter } from "@cvs/tx";
import { ClaimDeliveryWorker } from "./claims.ts";
import { ExpiryRecoveryWorker } from "./recovery.ts";
import { SettleBatchWorker } from "./settler.ts";
import type {
  KeeperActionResult,
  KeeperTelemetryEvent,
  KeeperTelemetryHook,
  KeeperTickResult,
  KeeperWalletConfig,
  VaultKeeperActionResult,
  VaultKeeperConfig,
} from "./types.ts";
import { formatError, safeNowMs } from "./utils.ts";

interface CircuitState {
  consecutiveFailures: number;
  openUntilMs: bigint | null;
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
  readonly maxBasisRetries?: number;
  readonly maxClaimsPerTx?: number;
  readonly maxRecoveriesPerTick?: number;
  readonly maxEscrowsPerTx?: number;
  readonly enableSettler?: boolean;
  readonly enableClaims?: boolean;
  readonly enableRecovery?: boolean;
  readonly nowMs?: () => bigint;
  readonly onEvent?: KeeperTelemetryHook;
}

export class KeeperRunner {
  readonly settler: SettleBatchWorker;
  readonly claims: ClaimDeliveryWorker;
  readonly recovery: ExpiryRecoveryWorker;

  private readonly vaults: readonly VaultKeeperConfig[];
  private readonly pollIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly cooldownMs: number;
  private readonly enableSettler: boolean;
  private readonly enableClaims: boolean;
  private readonly enableRecovery: boolean;
  private readonly nowMs?: () => bigint;
  private readonly onEvent?: KeeperTelemetryHook;

  private readonly vaultCircuits = new Map<string, CircuitState>();
  private readonly claimsCircuit: CircuitState = { consecutiveFailures: 0, openUntilMs: null };
  private running = false;
  private loopGen = 0;
  private abortController: AbortController | null = null;
  private inFlight: Promise<KeeperTickResult> | null = null;
  private timerId: ReturnType<typeof globalThis.setTimeout> | null = null;

  constructor(opts: KeeperRunnerOptions) {
    const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    const cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;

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

    this.vaults = opts.vaults.map((v) =>
      v.nowMs === undefined && opts.nowMs !== undefined ? { ...v, nowMs: opts.nowMs } : v,
    );
    for (const v of this.vaults) {
      const k = v.vaultId.toLowerCase();
      if (!this.vaultCircuits.has(k)) {
        this.vaultCircuits.set(k, { consecutiveFailures: 0, openUntilMs: null });
      }
    }
    this.pollIntervalMs = pollIntervalMs;
    this.maxBackoffMs = maxBackoffMs;
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.cooldownMs = cooldownMs;
    this.enableSettler = opts.enableSettler ?? true;
    this.enableClaims = opts.enableClaims ?? true;
    this.enableRecovery = opts.enableRecovery ?? true;
    this.nowMs = opts.nowMs;
    this.onEvent = opts.onEvent;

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
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });
  }

  private currentNowMs(): bigint {
    return safeNowMs(this.nowMs ?? this.vaults[0]?.nowMs);
  }

  private getVaultCircuit(vaultId: Hash28): CircuitState {
    const k = vaultId.toLowerCase();
    let st = this.vaultCircuits.get(k);
    if (!st) {
      st = { consecutiveFailures: 0, openUntilMs: null };
      this.vaultCircuits.set(k, st);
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

  getConsecutiveFailures(vaultId?: Hash28): number {
    if (vaultId !== undefined) {
      return this.vaultCircuits.get(vaultId.toLowerCase())?.consecutiveFailures ?? 0;
    }
    let maxFailures = this.claimsCircuit.consecutiveFailures;
    for (const st of this.vaultCircuits.values()) {
      if (st.consecutiveFailures > maxFailures) {
        maxFailures = st.consecutiveFailures;
      }
    }
    return maxFailures;
  }

  isCircuitOpen(nowMs?: bigint, vaultId?: Hash28): boolean {
    const now = nowMs ?? this.currentNowMs();
    if (vaultId !== undefined) {
      const st = this.vaultCircuits.get(vaultId.toLowerCase());
      return st !== undefined && this.isStateOpen(st, now);
    }
    if (
      this.vaults.length === 0 ||
      (!this.enableSettler && !this.enableRecovery && this.enableClaims)
    ) {
      return this.isStateOpen(this.claimsCircuit, now);
    }
    for (const v of this.vaults) {
      if (!this.isStateOpen(this.getVaultCircuit(v.vaultId), now)) {
        return false;
      }
    }
    return true;
  }

  resetCircuitBreaker(vaultId?: Hash28): void {
    if (vaultId !== undefined) {
      const st = this.vaultCircuits.get(vaultId.toLowerCase());
      if (st) {
        st.consecutiveFailures = 0;
        st.openUntilMs = null;
      }
      return;
    }
    for (const st of this.vaultCircuits.values()) {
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
      if (
        this.vaults.length === 0 ||
        (!this.enableSettler && !this.enableRecovery && this.enableClaims)
      ) {
        consider(this.claimsCircuit);
      } else {
        for (const v of this.vaults) {
          consider(this.getVaultCircuit(v.vaultId));
        }
      }
      if (minRemaining !== null) {
        const remaining = Number(minRemaining);
        return Math.max(this.pollIntervalMs, Math.min(remaining, this.maxBackoffMs));
      }
    }

    // Only back off when all currently active (non-open) vaults are experiencing failures
    let activeFailures: number | null = null;
    if (
      this.vaults.length === 0 ||
      (!this.enableSettler && !this.enableRecovery && this.enableClaims)
    ) {
      activeFailures = this.claimsCircuit.consecutiveFailures;
    } else {
      for (const v of this.vaults) {
        const st = this.getVaultCircuit(v.vaultId);
        if (this.isStateOpen(st, now)) continue;
        if (activeFailures === null || st.consecutiveFailures < activeFailures) {
          activeFailures = st.consecutiveFailures;
        }
      }
    }

    if (activeFailures === null || activeFailures === 0) {
      return this.pollIntervalMs;
    }
    const exp = Math.min(activeFailures, 10);
    return Math.min(this.maxBackoffMs, this.pollIntervalMs * 2 ** exp);
  }

  /**
   * Execute a single deterministic keeper tick across all configured vaults:
   * 1. `SettleBatchWorker` per active (non-circuit-open) vault
   * 2. `ClaimDeliveryWorker` across all active vaults
   * 3. `ExpiryRecoveryWorker` per active vault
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
    const now = this.currentNowMs();

    // Determine active vaults for this tick (per-vault circuit isolation + half-open probes)
    const activeVaults: VaultKeeperConfig[] = [];
    for (const vault of this.vaults) {
      const vc = this.getVaultCircuit(vault.vaultId);
      if (vc.openUntilMs !== null) {
        if (now < vc.openUntilMs) {
          continue;
        }
        // Cooldown elapsed: transition this vault to half-open probe
        vc.openUntilMs = null;
      }
      activeVaults.push(vault);
    }

    let claimsOpenAtStart = false;
    if (this.claimsCircuit.openUntilMs !== null) {
      if (now < this.claimsCircuit.openUntilMs) {
        claimsOpenAtStart = true;
      } else {
        this.claimsCircuit.openUntilMs = null;
      }
    }

    if (
      (this.vaults.length > 0 && activeVaults.length === 0) ||
      (this.vaults.length === 0 && claimsOpenAtStart)
    ) {
      return {
        timestampMs: now,
        circuitBreakerOpen: true,
        settled: [],
        claims: [],
        recoveries: [],
        consecutiveFailures: this.getConsecutiveFailures(),
      };
    }

    const settled: VaultKeeperActionResult[] = [];
    const claims: KeeperActionResult[] = [];
    const recoveries: VaultKeeperActionResult[] = [];
    const vaultHadError = new Map<string, boolean>();
    for (const v of activeVaults) {
      vaultHadError.set(v.vaultId.toLowerCase(), false);
    }

    if (this.enableSettler) {
      for (const vault of activeVaults) {
        if (opts.signal?.aborted) break;
        const vk = vault.vaultId.toLowerCase();
        try {
          const res = await this.settler.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          settled.push({ ...res, vaultId: vault.vaultId });
          if (res.kind === "error") vaultHadError.set(vk, true);
        } catch (err) {
          const msg = formatError(err);
          vaultHadError.set(vk, true);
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

    let claimsRan = false;
    let claimsAllFailed = false;
    const claimEligibleVaultKeys = new Set<string>(
      activeVaults
        .filter((v) => v.config.modules.claimScript !== null)
        .map((v) => v.vaultId.toLowerCase()),
    );
    const claimFailedVaultKeys = new Set<string>();
    const claimSucceededOrIdleVaultKeys = new Set<string>();
    let hasUnattributedClaimError = false;
    if (this.enableClaims && !claimsOpenAtStart && activeVaults.length > 0 && !opts.signal?.aborted) {
      claimsRan = true;
      try {
        const resList = await this.claims.run(activeVaults, {
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        });
        for (const res of resList) {
          claims.push(res);
          const vk = res.vaultId?.toLowerCase();
          if (res.kind === "error") {
            if (vk !== undefined && vaultHadError.has(vk)) {
              claimFailedVaultKeys.add(vk);
              vaultHadError.set(vk, true);
            } else {
              hasUnattributedClaimError = true;
            }
          } else if (vk !== undefined) {
            claimSucceededOrIdleVaultKeys.add(vk);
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
        this.emit({
          type: "worker_error",
          worker: "claims",
          error: msg,
          timestampMs: this.currentNowMs(),
        });
        claims.push({ kind: "error", itemCount: 0, error: msg });
      }
    }

    if (this.enableRecovery) {
      for (const vault of activeVaults) {
        if (opts.signal?.aborted) break;
        const vk = vault.vaultId.toLowerCase();
        try {
          const resList = await this.recovery.runVault(vault, {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          for (const res of resList) {
            recoveries.push({ ...res, vaultId: vault.vaultId });
            if (res.kind === "error") vaultHadError.set(vk, true);
          }
        } catch (err) {
          const msg = formatError(err);
          vaultHadError.set(vk, true);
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

    // M6: Compute circuit breaker cooldown deadlines from tick-end `endNow` (not tick-start `now`).
    // Do not penalize circuit state if this tick was intentionally aborted via stop()/signal.
    const endNow = this.currentNowMs();
    if (opts.signal?.aborted) {
      return {
        timestampMs: endNow,
        circuitBreakerOpen: this.isCircuitOpen(endNow),
        settled,
        claims,
        recoveries,
        consecutiveFailures: this.getConsecutiveFailures(),
      };
    }
    let emittedVaultCircuitOpen = false;

    for (const vault of activeVaults) {
      const vk = vault.vaultId.toLowerCase();
      const vc = this.getVaultCircuit(vault.vaultId);
      const failed =
        (vaultHadError.get(vk) ?? false) ||
        (!this.enableSettler && !this.enableRecovery && claimsAllFailed);
      if (failed) {
        vc.consecutiveFailures += 1;
        if (vc.consecutiveFailures >= this.maxConsecutiveFailures) {
          vc.openUntilMs = endNow + BigInt(this.cooldownMs);
          emittedVaultCircuitOpen = true;
          this.emit({
            type: "circuit_breaker_open",
            vaultId: vault.vaultId,
            consecutiveFailures: vc.consecutiveFailures,
            cooldownMs: this.cooldownMs,
            cooldownUntilMs: vc.openUntilMs,
            timestampMs: endNow,
          });
        }
      } else {
        vc.consecutiveFailures = 0;
        vc.openUntilMs = null;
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

    return {
      timestampMs: endNow,
      circuitBreakerOpen: this.isCircuitOpen(endNow),
      settled,
      claims,
      recoveries,
      consecutiveFailures: this.getConsecutiveFailures(),
    };
  }

  /** Start non-overlapping background polling with exponential backoff and circuit breaker. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopGen += 1;
    const gen = this.loopGen;
    const controller = new AbortController();
    this.abortController = controller;

    const scheduleNext = (delayMs: number): void => {
      if (!this.running || gen !== this.loopGen) return;
      this.timerId = globalThis.setTimeout(() => {
        this.timerId = null;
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
    this.loopGen += 1;
    if (this.timerId !== null) {
      globalThis.clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
  }
}
