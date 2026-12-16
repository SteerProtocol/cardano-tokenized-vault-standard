// Types for `@cvs/keeper` — CVS-WIRE-3 automated keeper suite:
// PullOracleNavPublisher, SettleBatchWorker, ClaimDeliveryWorker, ExpiryRecoveryWorker, FeeCollectorWorker, and KeeperRunner.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import type { Address, ConfigDatum, Credential, Hash28, Hash32, HexString, OutputReference } from "@cvs/core";
import type {
  BasisCursor,
  ExpectedBasis,
  NavBasisKind,
  OutRefString,
  PublishNavSnapshotAuth,
  VaultConfigDto,
  VaultStateDto,
} from "@cvs/client";
import type {
  CardanoNetworkId,
  Cip113TxContext,
  GlobalReferenceScripts,
  PortfolioNavClaim,
  RoleAuthWitness,
  SlotConfig,
  Utxo,
} from "@cvs/tx";

export type KeeperWorkerKind =
  | "nav-publisher"
  | "epoch"
  | "settler"
  | "claims"
  | "recovery"
  | "fee-collector"
  | "runner";

export interface ExternalNavPositionInput {
  readonly slotId?: Hash32;
  readonly slotIndex: number;
  readonly protocolId: string;
  readonly positionType: string;
  readonly assetValue: bigint;
  readonly debtValue: bigint;
  readonly metadata?: Record<string, unknown>;
}

export interface ExternalNavCalculation {
  readonly grossAssets: bigint;
  readonly totalLiabilities: bigint;
  readonly positions?: readonly ExternalNavPositionInput[];
  readonly dependsOnUtxos?: readonly string[];
  readonly provenance?: string;
  readonly asOfSlot?: number;
  readonly validFromMs?: bigint;
  readonly validToMs?: bigint;
}

export type ExternalNavCalculator = (ctx: {
  readonly vaultId: Hash28;
  readonly config: VaultConfigDto;
  readonly state: VaultStateDto;
  readonly stateUtxo: Utxo;
  readonly nowMs: bigint;
}) => Promise<ExternalNavCalculation | null>;

export type ValuationAttestor = (
  claim: PortfolioNavClaim,
  ctx: {
    readonly vaultId: Hash28;
    readonly mode: NavBasisKind;
    readonly config: VaultConfigDto;
  },
) => Promise<HexString>;

export interface VaultNavPublisherConfig {
  readonly calculator: ExternalNavCalculator;
  readonly attestor: ValuationAttestor;
  readonly auth: PublishNavSnapshotAuth;
  /** Elapsed TTL ratio in `(0, 1]` at which to proactively republish (default: `0.7`). */
  readonly refreshThresholdRatio?: number;
  /** Desired snapshot validity duration in ms (capped to `maxValuationAgeMs`). */
  readonly ttlMs?: bigint;
  /** Optional provenance override (default: `"pull_oracle"` / `"epoch_attested"`). */
  readonly provenance?: string;
  /** Enable/disable NAV publication for this vault (default: `true` when configured). */
  readonly enabled?: boolean;
}

export type FeeCollectionMode = "ClaimUnderlying" | "ClaimFeeShares" | "CheckpointOnly";

export type EpochTransitionAction =
  | "SealEpoch"
  | "BeginRealizing"
  | "LockEpochReady"
  | "CompleteEpoch"
  | "AbortEpoch";

export interface VaultEpochKeeperConfig {
  /** Strict opt-in: default `false` for backward compatibility. */
  readonly enabled?: boolean;
  /** Minimum eligible open requests required to seal an `EpochOpen` epoch (default: `1`). */
  readonly minRequestsToSeal?: number;
  /** Optional minimum elapsed cadence in ms between seals (default: `0n`). */
  readonly sealIntervalMs?: bigint;
  /**
   * Optional timeout in ms from `sealedAt` during `EpochRealizing` after which partial fill
   * (`fillNum / fillDen`) is locked using available liquidity instead of waiting for full liquidity.
   */
  readonly realizingTimeoutMs?: bigint;
  /**
   * Optional maximum elapsed time in ms from `sealedAt` during `EpochRealizing` before
   * triggering an authorized `AbortEpoch` when liquidity/valuation remains unavailable.
   */
  readonly maxRealizingMs?: bigint;
  /**
   * When `true` (default: `true` for ManagedVault), transition `EpochSealed -> EpochRealizing`
   * if `totalSealedRedemptions > 0n` and fee-protected idle liquidity is below full-fill requirement.
   */
  readonly preferRealizingWhenShort?: boolean;
  /**
   * Minimum pro-rata fill ratio in bps (`1n..10_000n`) required to exit `EpochRealizing` early
   * before `realizingTimeoutMs` elapses (default: `10_000n` = 100% full fill).
   */
  readonly minRealizedFillBps?: bigint;
  /**
   * Optional operator hook returning `true` to trigger an authorized `AbortEpoch`
   * during `EpochSealed` or `EpochRealizing`.
   */
  readonly shouldAbortEpoch?: (ctx: {
    readonly vaultId: Hash28;
    readonly state: VaultStateDto;
    readonly nowMs: bigint;
  }) => Promise<boolean> | boolean;
  /** Optional per-vault maximum transaction fee cap in lovelace. */
  readonly maxKeeperFeeLovelace?: bigint;
}

export interface VaultFeeCollectorConfig {
  /** Default `false` for 100% backward compatibility with existing keeper configurations. */
  readonly enabled?: boolean;
  /** Preferred fee collection mode (default: `"ClaimUnderlying"`). */
  readonly mode?: FeeCollectionMode;
  /** Minimum accrued fee amount required before claiming (default: `1n`). */
  readonly minFeeCollectAmount?: bigint;
  /** Periodic `CheckpointNAV(None)` interval in ms for authorized ManagedVault checkpoints. */
  readonly checkpointIntervalMs?: bigint;
  /** Allow permissionless `CheckpointNAV(None)` safety downgrades on CB breach / Insolvency (default: `true`). */
  readonly allowPermissionlessSafetyDowngrade?: boolean;
  /** Optional per-vault maximum transaction fee cap in lovelace. */
  readonly maxKeeperFeeLovelace?: bigint;
  /** Optional minimum ADA lovelace attached to newly created fee outputs. */
  readonly feeOutputLovelace?: bigint;
}

export type KeeperTelemetryEvent =
  | {
      readonly type: "nav_published";
      readonly vaultId: Hash28;
      readonly mode: NavBasisKind;
      readonly basisKey: string;
      readonly snapshotId: number;
      readonly deduplicated: boolean;
      readonly grossAssets: bigint;
      readonly totalLiabilities: bigint;
      readonly netEquity: bigint;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "nav_skipped";
      readonly vaultId: Hash28;
      readonly reason: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "nav_error";
      readonly vaultId: Hash28;
      readonly error: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "epoch_transitioned";
      readonly vaultId: Hash28;
      readonly action: EpochTransitionAction;
      readonly epochId: bigint;
      readonly txHash: HexString;
      readonly fillNumerator?: bigint;
      readonly fillDenominator?: bigint;
      readonly exitLiquidity?: bigint;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "epoch_skipped";
      readonly vaultId: Hash28;
      readonly reason: string;
      readonly phase?: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "epoch_error";
      readonly vaultId: Hash28;
      readonly error: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "batch_settled";
      readonly vaultId: Hash28;
      readonly txHash: HexString;
      readonly itemCount: number;
      readonly settlerFeeLovelace: bigint;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "batch_skipped";
      readonly vaultId: Hash28;
      readonly reason: string;
      readonly candidateCount: number;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "claims_delivered";
      readonly vaultIds: readonly Hash28[];
      readonly claimScriptHash: Hash28;
      readonly txHash: HexString;
      readonly itemCount: number;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "claims_skipped";
      readonly vaultIds: readonly Hash28[];
      readonly reason: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "expiry_recovered";
      readonly vaultId: Hash28;
      readonly requestRef: OutRefString;
      readonly txHash: HexString;
      readonly itemCount: number;
      readonly hadPairedEscrow: boolean;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "escrow_recovered";
      readonly vaultId: Hash28;
      readonly escrowRefs: readonly OutRefString[];
      readonly txHash: HexString;
      readonly itemCount: number;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "fee_collected";
      readonly vaultId: Hash28;
      readonly txHash: HexString;
      readonly mode: FeeCollectionMode;
      readonly amount: bigint;
      readonly feeShares?: bigint;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "safety_checkpoint";
      readonly vaultId: Hash28;
      readonly txHash: HexString;
      readonly reason: "insolvency" | "circuit_breaker";
      readonly targetHealth: "Impaired" | "Insolvent" | "Closing";
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "fee_skipped";
      readonly vaultId: Hash28;
      readonly reason: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "fee_error";
      readonly vaultId: Hash28;
      readonly error: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "basis_conflict_retry";
      readonly vaultId: Hash28;
      readonly attempt: number;
      readonly maxRetries: number;
      readonly expectedBasis: ExpectedBasis;
      readonly currentBasis: BasisCursor;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "worker_error";
      readonly worker: KeeperWorkerKind;
      readonly vaultId?: Hash28;
      readonly error: string;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "circuit_breaker_open";
      readonly vaultId?: Hash28;
      readonly worker?: KeeperWorkerKind;
      readonly consecutiveFailures: number;
      readonly cooldownMs: number;
      readonly cooldownUntilMs: bigint;
      readonly timestampMs: bigint;
    }
  | {
      readonly type: "config_reloaded";
      readonly vaultId: Hash28;
      readonly previousConfigVersion: bigint;
      readonly newConfigVersion: bigint;
      readonly triggerWorker: KeeperWorkerKind;
      readonly timestampMs: bigint;
    };

export type KeeperTelemetryHook = (ev: KeeperTelemetryEvent) => void;

export interface KeeperWalletConfig {
  readonly signerAddress: Address;
  readonly settlerRewardAddress: Address;
  readonly userCredentials: readonly Credential[];
  readonly allowedUserStakeCredentials?: readonly Credential[];
  readonly auth?: RoleAuthWitness | readonly RoleAuthWitness[];
  readonly cip113PlBaseHashes?: readonly Hash28[];
  readonly networkId: CardanoNetworkId;
  readonly slotConfig: SlotConfig;
  readonly maxFeeLovelace?: bigint;
  readonly maxCollateralLovelace?: bigint;
}

export interface VaultKeeperConfig {
  readonly vaultId: Hash28;
  readonly config: ConfigDatum;
  readonly globalRefs?: GlobalReferenceScripts;
  readonly cip113?: Cip113TxContext;
  readonly minSettlerProfitLovelace?: bigint;
  readonly settlerRewardMinLovelace?: bigint;
  readonly minOutputLovelace?: bigint;
  readonly maxBatchSize?: number;
  readonly validityWindowMs?: bigint;
  readonly nowMs?: () => bigint;
  readonly valuationRefScript?: OutputReference;
  readonly valuationOracleRefs?: readonly OutputReference[];
  readonly navPublisher?: VaultNavPublisherConfig;
  readonly epochKeeper?: VaultEpochKeeperConfig;
  readonly feeCollector?: VaultFeeCollectorConfig;
}

export interface KeeperActionResult {
  readonly kind: "submitted" | "skipped" | "error";
  readonly txHash?: HexString;
  readonly spentStateRef?: OutRefString;
  readonly itemCount: number;
  readonly reason?: string;
  readonly error?: string;
}

export interface VaultKeeperActionResult extends KeeperActionResult {
  readonly vaultId: Hash28;
}

export interface KeeperTickResult {
  readonly timestampMs: bigint;
  readonly circuitBreakerOpen: boolean;
  readonly navPublished: number;
  readonly epochActions: number;
  readonly feesCollected: number;
  readonly navPublications: readonly VaultKeeperActionResult[];
  readonly epochResults: readonly VaultKeeperActionResult[];
  readonly settled: readonly VaultKeeperActionResult[];
  readonly claims: readonly KeeperActionResult[];
  readonly recoveries: readonly VaultKeeperActionResult[];
  readonly feeCollections: readonly VaultKeeperActionResult[];
  readonly consecutiveFailures: number;
}
