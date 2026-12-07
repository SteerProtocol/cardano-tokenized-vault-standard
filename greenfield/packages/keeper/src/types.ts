// Types for `@cvs/keeper` — CVS-WIRE-3 async batch settler, claim delivery bot, and expiry/escrow recovery worker.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import type { Address, ConfigDatum, Credential, Hash28, HexString } from "@cvs/core";
import type { BasisCursor, ExpectedBasis, OutRefString } from "@cvs/client";
import type {
  CardanoNetworkId,
  Cip113TxContext,
  GlobalReferenceScripts,
  RoleAuthWitness,
  SlotConfig,
} from "@cvs/tx";
import type { OutputReference } from "@cvs/core";

export type KeeperWorkerKind = "settler" | "claims" | "recovery" | "runner";

export type KeeperTelemetryEvent =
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
      readonly consecutiveFailures: number;
      readonly cooldownMs: number;
      readonly cooldownUntilMs: bigint;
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
}

export interface KeeperActionResult {
  readonly kind: "submitted" | "skipped" | "error";
  readonly txHash?: HexString;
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
  readonly settled: readonly VaultKeeperActionResult[];
  readonly claims: readonly KeeperActionResult[];
  readonly recoveries: readonly VaultKeeperActionResult[];
  readonly consecutiveFailures: number;
}
