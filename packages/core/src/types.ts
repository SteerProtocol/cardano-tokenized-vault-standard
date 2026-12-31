// Complete immutable CVS-WIRE-3 TypeScript domain types (1-to-1 with wire.cddl & lib/cvs/types.ak)
// STRICT: Zero Node globals, zero WASM.

export type HexString = string; // lowercase hex string
export type Hash28 = HexString; // 56-char lowercase hex (28 bytes)
export type Hash32 = HexString; // 64-char lowercase hex (32 bytes)

export type Credential =
  | { readonly type: "VerificationKey"; readonly hash: Hash28 }
  | { readonly type: "Script"; readonly hash: Hash28 };

export type StakeCredential = {
  readonly type: "Inline";
  readonly credential: Credential;
};

export interface Address {
  readonly paymentCredential: Credential;
  readonly stakeCredential: StakeCredential | null;
}

export interface OutputReference {
  readonly transactionId: Hash32;
  readonly outputIndex: number;
}

export type Asset =
  | { readonly kind: "Ada" }
  | { readonly kind: "NativeAsset"; readonly policy: Hash28; readonly name: HexString };

export type RoleAuth =
  | { readonly kind: "Key"; readonly vkh: Hash28 }
  | { readonly kind: "WithdrawScript"; readonly scriptHash: Hash28 }
  | { readonly kind: "CapabilityNft"; readonly policy: Hash28; readonly name: HexString };

export interface Cip113ProtocolRef {
  readonly programmableLogicBase: Hash28;
  readonly programmableLogicGlobal: Hash28;
  readonly protocolParamsPolicy: Hash28;
  readonly registryPolicy: Hash28;
}

export type ShareTokenProfile =
  | { readonly kind: "Cip68Default"; readonly label: HexString }
  | {
      readonly kind: "Cip113Programmable";
      readonly label: HexString;
      readonly sharePolicy: Hash28;
      readonly protocol: Cip113ProtocolRef;
      readonly issuanceLogic: Hash28;
      readonly transferValidator: Hash28;
      readonly thirdPartyValidator: Hash28 | null;
    };

export type AccountingProfile =
  | { readonly kind: "DirectCustody" }
  | {
      readonly kind: "ManagedVault";
      readonly valuationValidator: Hash28;
      readonly maxValuationAgeMs: bigint;
      readonly maxNavDeviationBps: bigint;
      readonly allowedAdapters: readonly Hash28[];
    };

export interface FeeSchedule {
  readonly entryBps: bigint;
  readonly exitBps: bigint;
  readonly managementBps: bigint;
  readonly performanceBps: bigint;
  readonly feeRecipient: Address;
}

export type FeeClaimMode =
  | { readonly kind: "ClaimUnderlying"; readonly amount: bigint; readonly feeOutput: number }
  | { readonly kind: "ClaimFeeShares"; readonly amount: bigint; readonly feeOutput: number };

export type SettlerConfig =
  | { readonly kind: "OpenAnySettler" }
  | { readonly kind: "AllowlistedSettlers"; readonly allowed: readonly RoleAuth[] };

export interface ModuleSet {
  readonly stateGuard: Hash28;
  readonly requestGuard: Hash28;
  readonly claimScript: Hash28 | null;
  readonly configGuard: Hash28;
  readonly metadataGuard: Hash28;
  readonly lifecycleLogic: Hash28;
  readonly adminLogic: Hash28;
  readonly syncLogic: Hash28 | null;
  readonly batchLogic: Hash28 | null;
  readonly managedLogic: Hash28 | null;
  readonly epochLogic: Hash28 | null;
}

export interface GovernanceConfig {
  readonly admin: RoleAuth | null;
  readonly pauseAuthority: RoleAuth | null;
  readonly manager: RoleAuth | null;
  readonly metadataAuthority: RoleAuth | null;
  readonly timelockDelayMs: bigint;
  readonly maxPauseDurationMs: bigint;
  readonly minReserveTopupLovelace: bigint;
}

export interface VaultTerms {
  readonly networkDomain: Hash32;
  readonly underlying: Asset;
  readonly underlyingCip113: Cip113ProtocolRef | null;
  readonly shareProfile: ShareTokenProfile;
  readonly accountingProfile: AccountingProfile;
  readonly stakeRef: StakeCredential | null;
  readonly virtualShares: bigint;
  readonly virtualAssets: bigint;
  readonly maxBacking: bigint | null;
  readonly fees: FeeSchedule;
  readonly settlers: SettlerConfig;
  readonly executionModes: number;
  readonly maxBatch: number;
  readonly maxRequestTtlMs: bigint;
  readonly maxTxValidityMs: bigint;
  readonly epochDrainTimeoutMs: bigint;
  readonly minPartialRemainder: bigint;
  readonly descriptorHash: Hash32 | null;
}

export interface PendingConfigUpdate {
  readonly proposedTerms: VaultTerms;
  readonly proposedModules: ModuleSet;
  readonly proposedGovernance: GovernanceConfig;
  readonly executableAfter: bigint;
}

export interface ConfigDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly factoryPolicy: Hash28 | null;
  readonly seed: OutputReference;
  readonly configVersion: bigint;
  readonly terms: VaultTerms;
  readonly modules: ModuleSet;
  readonly governance: GovernanceConfig;
  readonly pendingUpdate: PendingConfigUpdate | null;
  readonly storageLovelace: bigint;
}

export type HealthState =
  | { readonly kind: "Healthy" }
  | { readonly kind: "Impaired" }
  | { readonly kind: "Insolvent" }
  | { readonly kind: "Closing"; readonly closeAfter: bigint; readonly insolvent: boolean };

export interface PauseState {
  readonly flags: number; // 1..15
  readonly expiresAt: bigint;
}

export interface FeeState {
  readonly owedFees: bigint;
  readonly feeMgmtRem: bigint;
  readonly lastFeeTimestamp: bigint;
  readonly hwmNum: bigint;
  readonly hwmDen: bigint;
}

export interface PositionSlot {
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly deployedPrincipal: bigint;
  readonly deadlinePosixMs: bigint | null;
}

export interface ManagedState {
  readonly strategyNonce: bigint;
  readonly deployedValue: bigint; // SQty
  readonly liabilities: bigint; // UQty
  readonly navAnchorNum: bigint;
  readonly navAnchorDen: bigint;
  readonly positionSlots: readonly PositionSlot[];
}

export type EpochPhase = "EpochOpen" | "EpochSealed" | "EpochRealizing" | "EpochReady";

export interface EpochState {
  readonly epochId: bigint;
  readonly phase: EpochPhase;
  readonly sealedAt: bigint | null;
  readonly sealedSequence: bigint | null;
  readonly readyAt: bigint | null;
  readonly lockedEpochX: bigint;
  readonly lockedEpochY: bigint;
  readonly totalSealedDeposits: bigint;
  readonly totalSealedRedemptions: bigint;
  readonly realizedExitLiquidity: bigint;
  readonly fillNumerator: bigint;
  readonly fillDenominator: bigint;
  readonly settledDeposits: bigint;
  readonly settledRedemptions: bigint;
}

export interface StateDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly configVersion: bigint;
  readonly sequence: bigint;
  readonly idleAssets: bigint;
  readonly economicSupply: bigint;
  readonly storageLovelace: bigint;
  readonly health: HealthState;
  readonly pause: PauseState | null;
  readonly fees: FeeState | null;
  readonly managed: ManagedState | null;
  readonly epoch: EpochState | null;
}

export interface RecoveryHeader {
  readonly vaultId: Hash28;
  readonly controller: RoleAuth;
  readonly refundAddress: Address;
  readonly deadlinePosixMs: bigint;
}

export type RequestKind = "DepositExactGross" | "RedeemExactShares";
export type DeliveryMode = "FundedClaim" | "DirectDelivery";

export interface RequestBody {
  readonly configVersion: bigint;
  readonly kind: RequestKind;
  readonly offered: bigint;
  readonly minimumOutput: bigint;
  readonly receiver: Address;
  readonly deliveryMode: DeliveryMode;
  readonly carryLovelace: bigint;
  readonly settlerFee: bigint;
  readonly allowPartialFill: boolean;
  readonly epochId: bigint | null;
}

export interface RequestDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly recovery: RecoveryHeader;
  readonly economicBody: RequestBody;
}

export interface ClaimDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly requestRef: OutputReference;
  readonly stateRef: OutputReference;
  readonly asset: Asset;
  readonly economicQuantity: bigint;
  readonly receiver: Address;
  readonly carriedLovelace: bigint;
}

export interface ApprovedTemplate {
  readonly templateVersion: bigint;
  readonly modules: ModuleSet;
  readonly active: boolean;
}

export interface RegistryDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly factoryPolicy: Hash28;
  readonly admin: RoleAuth;
  readonly deployer: RoleAuth | null;
  readonly approvedTemplates: readonly ApprovedTemplate[];
  readonly metadataUri: string;
}

export interface PositionSlotDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly adapterState: PlutusData;
}

export interface RequestEscrowDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly pairOutputIndex: number;
  readonly recovery: RecoveryHeader;
}

export interface ClaimEscrowDatum {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly claimOutputIndex: number;
  readonly requestRef: OutputReference;
}

// Valuation v1 types
export interface ValidityWindow {
  readonly validFrom: bigint;
  readonly validTo: bigint;
}

export type NavBasis =
  | { readonly kind: "OnChainSnapshot"; readonly stateRef: OutputReference }
  | { readonly kind: "StrategyNonceExternal"; readonly strategyNonce: bigint }
  | { readonly kind: "EpochAttested"; readonly epochId: bigint; readonly sealedSeq: bigint; readonly strategyNonce: bigint };

export type PriceAssertion =
  | { readonly kind: "ConvertToShares"; readonly assetsIn: bigint; readonly sharesOut: bigint }
  | { readonly kind: "ConvertToAssets"; readonly sharesIn: bigint; readonly assetsOut: bigint }
  | { readonly kind: "PreviewDeposit"; readonly grossIn: bigint; readonly sharesOut: bigint }
  | { readonly kind: "PreviewMint"; readonly sharesOut: bigint; readonly grossIn: bigint }
  | { readonly kind: "PreviewWithdraw"; readonly netOut: bigint; readonly sharesIn: bigint }
  | { readonly kind: "PreviewRedeem"; readonly sharesIn: bigint; readonly netOut: bigint };

export type ValuationClaim =
  | {
      readonly kind: "AssetPrice";
      readonly marketId: Asset;
      readonly subjectAsset: Asset;
      readonly denomAsset: Asset;
      readonly validity: ValidityWindow;
      readonly assertions: readonly PriceAssertion[];
    }
  | {
      readonly kind: "PortfolioNAV";
      readonly vaultId: Hash28;
      readonly denomAsset: Asset;
      readonly basis: NavBasis;
      readonly validity: ValidityWindow;
      readonly grossAssets: bigint;
      readonly totalLiabilities: bigint;
      readonly netEquity: bigint;
    };

export interface ValuationEnvelope {
  readonly magic: HexString;
  readonly wireVersion: number;
  readonly claims: readonly ValuationClaim[];
  readonly evidence: PlutusData;
}

// PlutusData AST (canonical iterative CBOR engine)
export type PlutusData =
  | { readonly kind: "constr"; readonly tag: number; readonly fields: readonly PlutusData[] }
  | { readonly kind: "int"; readonly value: bigint }
  | { readonly kind: "bytes"; readonly value: Uint8Array }
  | { readonly kind: "list"; readonly items: readonly PlutusData[] }
  | { readonly kind: "map"; readonly entries: readonly (readonly [PlutusData, PlutusData])[] };

export function initialEpochState(): EpochState {
  return {
    epochId: 0n,
    phase: "EpochOpen",
    sealedAt: null,
    sealedSequence: null,
    readyAt: null,
    lockedEpochX: 0n,
    lockedEpochY: 0n,
    totalSealedDeposits: 0n,
    totalSealedRedemptions: 0n,
    realizedExitLiquidity: 0n,
    fillNumerator: 0n,
    fillDenominator: 1n,
    settledDeposits: 0n,
    settledRedemptions: 0n,
  };
}
