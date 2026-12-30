// Single-Pass CVS-WIRE-3 Block Ingestor & Off-Chain NAV Snapshot Ingestion (CVS-ECOSYSTEM §6.1–§6.2)
// Strictly scope-filtered: NEVER stores unrelated chain UTxOs, NEVER clones state per block.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  CIP67_REF_PREFIX_HEX,
  DATUM_TAGS,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  compareBytes,
  compareOutRef,
  decodePlutusData,
  encodePlutusData,
  hexToBytes,
  projectRequestRecovery,
  projectValuationClaims,
  validSQty,
  validUQty,
  type Address,
  type ClaimDatum,
  type ConfigDatum,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PlutusData,
  type RecoveryHeader,
  type StateDatum,
} from "@cvs/core";
import {
  decodeBatchLogicRedeemer,
  decodeCip68MetadataDatum,
  decodeClaimDatum,
  decodeClaimEscrowDatum,
  decodeConfigDatum,
  decodeFactoryMintRedeemer,
  decodeGuardRedeemer,
  decodePositionSlotDatum,
  decodeRegistryDatum,
  decodeRequestBody,
  decodeRequestEscrowDatum,
  decodeStateDatum,
  decodeValuationClaim,
  type GuardRedeemer,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  compareLedgerRewardAccount,
  decodeConwayTransaction,
  encodeCardanoAddressHex,
  hexEq,
  refNftNameOf,
  shareAssetOf,
  type CardanoNetworkId,
  type SlotConfig,
} from "@cvs/tx";
import type {
  HistoricalGuardsIndex,
  IndexerStore,
  PruneCheckpointsResult,
  RollbackResult,
} from "./db.ts";
import {
  encodeAddressBech32,
  formatCredential,
  formatOutRef,
  parseCardanoAddress,
  serializeRoleAuth,
  toJsonCanonical,
  type Cip113CustodyUtxoRow,
  type ClaimRow,
  type MetadataCip68Row,
  type PositionSlotRow,
  type RequestRow,
  type ShareHolderRow,
  type ShareUtxoRow,
  type VaultConfigRow,
  type VaultRow,
  type VaultStateRow,
} from "./schema.ts";

// ----------------------------------------------------------------------------
// Chain Input Types (Transport-Agnostic: Ogmios, Oura, Raw Conway CBOR, or Tests)
// ----------------------------------------------------------------------------

export interface ChainTip {
  readonly slot: number;
  readonly blockHash: Hash32;
  readonly height: number;
}

export interface ChainOutputValue {
  readonly lovelace: bigint | string;
  /** Map of `"<policy56>.<assetNameHex>"` -> positive quantity */
  readonly assets?: Readonly<Record<string, bigint | string>>;
}

export interface ChainOutput {
  /** Optional explicit transaction output index (used for collateralReturn at `outputs.length`). */
  readonly outputIndex?: number;
  /** Structured `@cvs/core` `Address`, Bech32 (`addr1...`/`addr_test1...`), or hex bytes. */
  readonly address: Address | string;
  readonly value: ChainOutputValue;
  readonly inlineDatumCbor?: HexString | Uint8Array | null;
  readonly referenceScriptHash?: Hash28 | null;
}

export interface ChainRedeemer {
  readonly tag: "spend" | "mint" | "withdraw" | "cert";
  /** For `spend` redeemers: 0-based index into canonically sorted `tx.inputs`. */
  readonly index?: number;
  /** Convenience for `spend` redeemers: exact `OutputReference` or `"txId#idx"`. */
  readonly inputRef?: OutputReference | string;
  /** For `mint` redeemers: 28-byte policy hash. */
  readonly policy?: Hash28;
  /** For `withdraw` redeemers: 28-byte stake/logic script hash. */
  readonly scriptHash?: Hash28;
  readonly dataCbor?: HexString | Uint8Array;
  readonly data?: PlutusData;
}

export interface ChainTxAuxiliaryData {
  readonly cip25?: Readonly<Record<string, unknown>> | null;
}

export interface ChainTx {
  readonly txId: Hash32;
  readonly inputs: readonly (OutputReference | string)[];
  readonly outputs: readonly ChainOutput[];
  readonly mint?: Readonly<Record<string, bigint | string>>;
  readonly redeemers?: readonly ChainRedeemer[];
  readonly auxiliaryData?: ChainTxAuxiliaryData | null;
  /** Optional raw Conway tx CBOR hex — automatically decoded via `@cvs/tx` when supplied. */
  readonly rawTxCborHex?: HexString;
}

export interface ChainBlock {
  readonly slot: number;
  readonly blockHash: Hash32;
  readonly height: number;
  readonly transactions: readonly ChainTx[];
}

export interface NavSnapshotPositionInput {
  readonly slotId: Hash32;
  readonly adapterHash: Hash28;
  readonly deployedPrincipal: bigint | string;
  readonly markedValue: bigint | string;
  readonly deadlinePosixMs?: number | null;
}

export interface IngestNavSnapshotInput {
  readonly vaultId: Hash28;
  readonly basisKind: "onchain_snapshot" | "strategy_nonce_external" | "epoch_attested";
  readonly basisKey: string;
  readonly strategyNonce: bigint | string;
  readonly asOfSlot: number;
  readonly validFrom?: number | null;
  readonly validTo?: number | null;
  /** For Mode 2/3: raw external-only `claim.gross_assets`. */
  readonly grossAssets: bigint | string;
  /** For Mode 2/3: raw external-only `claim.total_liabilities`. */
  readonly totalLiabilities: bigint | string;
  /** For Mode 2/3: raw external-only `claim.net_equity` (`grossAssets - totalLiabilities`). */
  readonly netEquity: bigint | string;
  readonly idleAssets?: bigint | string;
  readonly economicSupply?: bigint | string;
  readonly provenance: "direct" | "onchain_valuation" | "pull_oracle" | "epoch_attested";
  readonly positions?: readonly NavSnapshotPositionInput[] | null;
  /** Optional pre-serialized positions JSON (used by `POST /v1/internal/nav-snapshots`). */
  readonly rawPositionsJson?: string | null;
  readonly envelopeCbor?: HexString | null;
  /** External UTxO refs (`<64-hex>#<index>`) whose spend invalidates this snapshot. */
  readonly dependsOnUtxos?: readonly string[];
}

export interface IngestNavSnapshotResult {
  readonly id: number;
  readonly asOfSlot: number;
  readonly deduplicated: boolean;
  readonly dependsOnUtxosCount: number;
  readonly createdAt: string;
}

export interface CvsBlockIngestorOptions {
  readonly db: IndexerStore;
  readonly networkId?: CardanoNetworkId;
  /** Optional explicit Cardano network name (`preview` | `preprod` | `mainnet` | `custom`) used to derive `networkId`, `networkMagic`, and `slotConfig` cleanly. */
  readonly network?: "preview" | "preprod" | "mainnet" | "custom";
  readonly networkMagic?: number;
  readonly slotConfig?: SlotConfig;
  readonly trackedFactories?: readonly Hash28[];
  readonly trackedVaults?: readonly Hash28[];
  readonly registryGuards?: readonly Hash28[];
  /** When `true`, automatically tracks any valid `RegistryDatum` encountered on chain. */
  readonly trackAllFactories?: boolean;
  /** When `true`, automatically tracks any valid `ConfigDatum` encountered on chain. */
  readonly trackAllVaults?: boolean;
  readonly maxReadyLagSlots?: number;
  readonly maxReadyTipAgeMs?: number;
  readonly upstreamConnectedProvider?: () => boolean;
  readonly rollbackWindowDepth?: number;
  readonly referenceScripts?: Readonly<Record<string, string | null>>;
  /** Optional per-vault reference script overrides (e.g. `vaultMint` per `vaultId`). */
  readonly vaultReferenceScripts?: Readonly<
    Record<Hash28, Readonly<Record<string, string | null>>>
  >;
  /** Optional extra CIP-113 programmable_logic_base hashes for strategy receipt token custody per vault. */
  readonly extraReceiptPlBasesByVault?: Readonly<Record<Hash28, readonly Hash28[]>>;
}

// ----------------------------------------------------------------------------
// Internal Helpers
// ----------------------------------------------------------------------------

interface ParsedOutput {
  readonly index: number;
  readonly utxoRef: string;
  readonly address: Address;
  readonly addressBech32: string;
  readonly addressHex: HexString;
  readonly lovelace: bigint;
  readonly assets: ReadonlyMap<string, bigint>;
  readonly datumBytes: Uint8Array | null;
  readonly datumHex: HexString | null;
  readonly plutusData: PlutusData | null;
  readonly constrTag: number | null;
}

interface ShareAssetTrackInfo {
  readonly vaultId: Hash28;
  readonly shareProfileKind: "cip68_default" | "cip113_programmable";
  readonly sharePolicy: Hash28;
  readonly shareAssetName: HexString;
  readonly plBase: Hash28 | null;
}

interface IndexedRequestEscrow {
  readonly row: Cip113CustodyUtxoRow;
  readonly assets: ReadonlyMap<string, bigint>;
  readonly recovery: RecoveryHeader;
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const DEP_UTXO_REF_RE = /^[0-9a-fA-F]{64}#(0|[1-9][0-9]*)$/;
const PG_INGESTOR_WRITE_ADVISORY_LOCK_KEY = 739182645;

interface IngestorWriteTxContext {
  readonly pendingNavDepAdds: Set<string>;
  readonly pendingNavDepDeletes: Set<string>;
  readonly onCommit: (() => void)[];
  cachesDirty: boolean;
}

function normalizeDepUtxos(refs: readonly string[] | undefined): string[] {
  if (!refs || refs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of refs) {
    if (typeof raw !== "string" || !DEP_UTXO_REF_RE.test(raw)) {
      throw new Error(`Invalid dependsOnUtxos reference (expected "<64-hex>#<index>"): ${String(raw)}`);
    }
    const norm = raw.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function clampSafeInt(value: bigint): number {
  if (value > MAX_SAFE_BIGINT) return Number.MAX_SAFE_INTEGER;
  if (value < MIN_SAFE_BIGINT) return Number.MIN_SAFE_INTEGER;
  return Number(value);
}

function toBigIntQty(v: bigint | string): bigint {
  return typeof v === "bigint" ? v : BigInt(v);
}

function normalizeOutRef(ref: OutputReference | string): OutputReference {
  if (typeof ref === "string") {
    const hashIdx = ref.indexOf("#");
    if (hashIdx !== 64) {
      throw new Error(`Invalid OutRef string: ${ref}`);
    }
    return {
      transactionId: ref.slice(0, 64).toLowerCase(),
      outputIndex: Number(ref.slice(65)),
    };
  }
  return {
    transactionId: ref.transactionId.toLowerCase(),
    outputIndex: ref.outputIndex,
  };
}

function normalizeOutRefStr(ref: OutputReference | string): string {
  const n = normalizeOutRef(ref);
  return formatOutRef(n.transactionId, n.outputIndex);
}

function normalizeDatumBytes(raw: HexString | Uint8Array | null | undefined): {
  bytes: Uint8Array | null;
  hex: HexString | null;
} {
  if (raw === null || raw === undefined) return { bytes: null, hex: null };
  if (typeof raw === "string") {
    if (raw.length === 0) return { bytes: null, hex: null };
    const hex = raw.toLowerCase();
    return { bytes: hexToBytes(hex), hex };
  }
  if (raw.length === 0) return { bytes: null, hex: null };
  return { bytes: raw, hex: bytesToHex(raw) };
}

function resolveRedeemerData(r: ChainRedeemer): PlutusData | null {
  if (r.data !== undefined) return r.data;
  if (r.dataCbor !== undefined) {
    try {
      const bytes = typeof r.dataCbor === "string" ? hexToBytes(r.dataCbor) : r.dataCbor;
      return decodePlutusData(bytes);
    } catch {
      return null;
    }
  }
  return null;
}

function assetKey(policy: Hash28, name: HexString): string {
  return `${policy.toLowerCase()}.${name.toLowerCase()}`;
}

function serializeUtxoValue(lovelace: bigint, assets: ReadonlyMap<string, bigint>): string {
  const obj: Record<string, string> = { lovelace: lovelace.toString() };
  const keys = [...assets.keys()].sort();
  for (const k of keys) {
    const q = assets.get(k)!;
    if (q > 0n) obj[k] = q.toString();
  }
  return JSON.stringify(obj);
}

function serializeNonAdaAssets(assets: ReadonlyMap<string, bigint>): string {
  const obj: Record<string, string> = {};
  const keys = [...assets.keys()].sort();
  for (const k of keys) {
    const q = assets.get(k)!;
    if (q > 0n) obj[k] = q.toString();
  }
  return JSON.stringify(obj);
}

function extractVaultTermsForStorage(cfg: ConfigDatum): Record<string, unknown> {
  return {
    networkDomain: cfg.terms.networkDomain,
    underlying: cfg.terms.underlying,
    underlyingCip113: cfg.terms.underlyingCip113,
    shareProfile: cfg.terms.shareProfile,
    accountingProfile: cfg.terms.accountingProfile,
    stakeRef: cfg.terms.stakeRef,
    virtualShares: cfg.terms.virtualShares.toString(),
    virtualAssets: cfg.terms.virtualAssets.toString(),
    maxBacking: cfg.terms.maxBacking !== null ? cfg.terms.maxBacking.toString() : null,
    fees: {
      entryBps: cfg.terms.fees.entryBps.toString(),
      exitBps: cfg.terms.fees.exitBps.toString(),
      managementBps: cfg.terms.fees.managementBps.toString(),
      performanceBps: cfg.terms.fees.performanceBps.toString(),
      feeRecipient: cfg.terms.fees.feeRecipient,
    },
    settlers: cfg.terms.settlers,
    executionModes: cfg.terms.executionModes,
    maxBatch: cfg.terms.maxBatch,
    maxRequestTtlMs: cfg.terms.maxRequestTtlMs.toString(),
    maxTxValidityMs: cfg.terms.maxTxValidityMs.toString(),
    epochDrainTimeoutMs: cfg.terms.epochDrainTimeoutMs.toString(),
    minPartialRemainder: cfg.terms.minPartialRemainder.toString(),
    descriptorHash: cfg.terms.descriptorHash,
  };
}

function extractFeesForStorage(st: StateDatum): string | null {
  if (st.fees === null) return null;
  return JSON.stringify({
    owedFees: st.fees.owedFees.toString(),
    feeMgmtRem: st.fees.feeMgmtRem.toString(),
    lastFeeTimestamp: clampSafeInt(st.fees.lastFeeTimestamp),
    hwmNum: st.fees.hwmNum.toString(),
    hwmDen: st.fees.hwmDen.toString(),
  });
}

function extractManagedForStorage(st: StateDatum): string | null {
  if (st.managed === null) return null;
  return JSON.stringify({
    strategyNonce: st.managed.strategyNonce.toString(),
    deployedValue: st.managed.deployedValue.toString(),
    liabilities: st.managed.liabilities.toString(),
    navAnchorNum: st.managed.navAnchorNum.toString(),
    navAnchorDen: st.managed.navAnchorDen.toString(),
    positionSlots: st.managed.positionSlots.map((p) => ({
      slotId: p.slotId,
      adapterHash: p.adapterHash,
      deployedPrincipal: p.deployedPrincipal.toString(),
      deadlinePosixMs: p.deadlinePosixMs !== null ? clampSafeInt(p.deadlinePosixMs) : null,
    })),
  });
}

function extractEpochForStorage(st: StateDatum): string | null {
  if (st.epoch === null) return null;
  return JSON.stringify({
    epochId: st.epoch.epochId.toString(),
    phase: st.epoch.phase,
    sealedAt: st.epoch.sealedAt !== null ? clampSafeInt(st.epoch.sealedAt) : null,
    sealedSequence: st.epoch.sealedSequence !== null ? st.epoch.sealedSequence.toString() : null,
    readyAt: st.epoch.readyAt !== null ? clampSafeInt(st.epoch.readyAt) : null,
    lockedEpochX: st.epoch.lockedEpochX.toString(),
    lockedEpochY: st.epoch.lockedEpochY.toString(),
    totalSealedDeposits: st.epoch.totalSealedDeposits.toString(),
    totalSealedRedemptions: st.epoch.totalSealedRedemptions.toString(),
    realizedExitLiquidity: st.epoch.realizedExitLiquidity.toString(),
    fillNumerator: st.epoch.fillNumerator.toString(),
    fillDenominator: st.epoch.fillDenominator.toString(),
    settledDeposits: st.epoch.settledDeposits.toString(),
    settledRedemptions: st.epoch.settledRedemptions.toString(),
  });
}

function emptyHistoricalGuards(): HistoricalGuardsIndex {
  return {
    allGuards: new Set<Hash28>(),
    stateGuards: new Set<Hash28>(),
    configGuards: new Set<Hash28>(),
    requestGuards: new Set<Hash28>(),
    claimScripts: new Set<Hash28>(),
    metadataGuards: new Set<Hash28>(),
    plBases: new Set<Hash28>(),
    vaultsByStateGuard: new Map<Hash28, ReadonlySet<Hash28>>(),
    vaultsByConfigGuard: new Map<Hash28, ReadonlySet<Hash28>>(),
    vaultsByRequestGuard: new Map<Hash28, ReadonlySet<Hash28>>(),
    vaultsByClaimScript: new Map<Hash28, ReadonlySet<Hash28>>(),
    vaultsByMetadataGuard: new Map<Hash28, ReadonlySet<Hash28>>(),
    vaultsByBatchLogic: new Map<Hash28, ReadonlySet<Hash28>>(),
    vaultsByPlBase: new Map<Hash28, ReadonlySet<Hash28>>(),
  };
}

// ----------------------------------------------------------------------------
// CvsBlockIngestor
// ----------------------------------------------------------------------------

export class CvsBlockIngestor {
  readonly db: IndexerStore;
  readonly networkId: CardanoNetworkId;
  readonly networkMagic: number;
  readonly slotConfig: SlotConfig;
  readonly maxReadyLagSlots: number;
  readonly maxReadyTipAgeMs: number | undefined;
  readonly rollbackWindowDepth: number;
  readonly referenceScripts: Readonly<Record<string, string | null>>;
  readonly vaultReferenceScripts: Readonly<
    Record<Hash28, Readonly<Record<string, string | null>>>
  >;

  private readonly configuredFactories: ReadonlySet<Hash28>;
  private readonly configuredVaults: ReadonlySet<Hash28>;
  private readonly registryGuards: readonly Hash28[];
  private readonly extraReceiptPlBasesByVault: Readonly<Record<Hash28, readonly Hash28[]>>;
  private readonly trackAllFactories: boolean;
  private readonly trackAllVaults: boolean;

  private trackedFactories = new Set<Hash28>();
  private trackedVaults = new Set<Hash28>();
  private historicalGuards: HistoricalGuardsIndex = emptyHistoricalGuards();
  private shareAssetIndex = new Map<string, ShareAssetTrackInfo[]>();
  private valuationValidatorToVaults = new Map<Hash28, Set<Hash28>>();
  private activeNavDepUtxos = new Set<string>();
  private activeTrackedUtxos = new Set<string>();
  private lastSyncedCursor: { readonly slot: number; readonly blockHash: Hash32 } | null = null;
  private observedChainTip: ChainTip | null = null;
  private lastBlockAppliedAtMs: number | null = null;
  private upstreamConnectedProvider: (() => boolean) | undefined;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private readonly writeTxStorage = new AsyncLocalStorage<IngestorWriteTxContext>();
  private writeLockTail: Promise<void> = Promise.resolve();

  constructor(opts: CvsBlockIngestorOptions) {
    this.db = opts.db;
    if (opts.network !== undefined) {
      const expectedNetId: CardanoNetworkId = opts.network === "mainnet" ? 1 : 0;
      if (opts.networkId !== undefined && opts.networkId !== expectedNetId) {
        throw new Error(
          `CvsBlockIngestor: network "${opts.network}" requires networkId ${expectedNetId}, got ${opts.networkId}`,
        );
      }
      this.networkId = expectedNetId;
      this.networkMagic =
        opts.networkMagic ??
        (opts.network === "mainnet"
          ? 764824073
          : opts.network === "preview"
            ? 2
            : opts.network === "preprod"
              ? 1
              : 42);
      this.slotConfig =
        opts.slotConfig ??
        (opts.network === "custom"
          ? CARDANO_SLOT_CONFIGS.preview
          : CARDANO_SLOT_CONFIGS[opts.network]);
    } else {
      this.networkId = opts.networkId ?? 0;
      this.networkMagic = opts.networkMagic ?? (this.networkId === 1 ? 764824073 : 1);
      this.slotConfig =
        opts.slotConfig ??
        (this.networkId === 1 ? CARDANO_SLOT_CONFIGS.mainnet : CARDANO_SLOT_CONFIGS.preprod);
    }
    this.configuredFactories = new Set((opts.trackedFactories ?? []).map((h) => h.toLowerCase()));
    this.configuredVaults = new Set((opts.trackedVaults ?? []).map((h) => h.toLowerCase()));
    this.registryGuards = (opts.registryGuards ?? []).map((h) => h.toLowerCase());
    const normalizedExtraPlbs: Record<Hash28, readonly Hash28[]> = {};
    if (opts.extraReceiptPlBasesByVault) {
      for (const [k, v] of Object.entries(opts.extraReceiptPlBasesByVault)) {
        normalizedExtraPlbs[k.toLowerCase()] = v.map((p) => p.toLowerCase());
      }
    }
    this.extraReceiptPlBasesByVault = normalizedExtraPlbs;
    this.trackAllFactories = opts.trackAllFactories ?? false;
    this.trackAllVaults = opts.trackAllVaults ?? false;
    this.maxReadyLagSlots = opts.maxReadyLagSlots ?? 300;
    this.maxReadyTipAgeMs = opts.maxReadyTipAgeMs;
    this.upstreamConnectedProvider = opts.upstreamConnectedProvider;
    this.rollbackWindowDepth = opts.rollbackWindowDepth ?? 2160;
    this.referenceScripts = opts.referenceScripts ?? {};
    const normalizedVaultRefScripts: Record<Hash28, Readonly<Record<string, string | null>>> = {};
    if (opts.vaultReferenceScripts) {
      for (const [vid, refs] of Object.entries(opts.vaultReferenceScripts)) {
        normalizedVaultRefScripts[vid.toLowerCase()] = { ...refs };
      }
    }
    this.vaultReferenceScripts = normalizedVaultRefScripts;
    this.trackedFactories = new Set<Hash28>(this.configuredFactories);
    this.trackedVaults = new Set<Hash28>(this.configuredVaults);
  }

  /** Eagerly load scope sets, `historicalGuards`, and active NAV deps from the backing store. */
  async init(): Promise<void> {
    await this.ensureInitialized();
  }

  /** Idempotent, serialized lazy initialization executed before first write/read mutation. */
  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise === null) {
      this.initPromise = this.rebuildCachesFromDb()
        .then(() => {
          this.initialized = true;
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    await this.initPromise;
  }

  /** In-process async write mutex serializing all ingestor mutations (reentrant within active write tx). */
  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.writeTxStorage.getStore() !== undefined) {
      return fn();
    }
    let release!: () => void;
    const prev = this.writeLockTail;
    this.writeLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Execute a write unit inside the ingestor's serialized mutex + DB transaction
   * (acquiring a PostgreSQL transaction-scoped advisory lock for multi-replica safety).
   * Mutations to `activeNavDepUtxos` and `onCommit` hooks are deferred until AFTER commit.
   */
  async withWriteTransaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureInitialized();
    const outerCtx = this.writeTxStorage.getStore();
    if (outerCtx !== undefined) {
      const childCtx: IngestorWriteTxContext = {
        pendingNavDepAdds: new Set<string>(),
        pendingNavDepDeletes: new Set<string>(),
        onCommit: [],
        cachesDirty: false,
      };
      const res = await this.db.transaction(() => this.writeTxStorage.run(childCtx, fn));
      for (const ref of childCtx.pendingNavDepDeletes) {
        outerCtx.pendingNavDepAdds.delete(ref);
        outerCtx.pendingNavDepDeletes.add(ref);
      }
      for (const ref of childCtx.pendingNavDepAdds) {
        outerCtx.pendingNavDepDeletes.delete(ref);
        outerCtx.pendingNavDepAdds.add(ref);
      }
      for (const cb of childCtx.onCommit) {
        outerCtx.onCommit.push(cb);
      }
      if (childCtx.cachesDirty) {
        outerCtx.cachesDirty = true;
      }
      return res;
    }

    return this.withWriteLock(async () => {
      const ctx: IngestorWriteTxContext = {
        pendingNavDepAdds: new Set<string>(),
        pendingNavDepDeletes: new Set<string>(),
        onCommit: [],
        cachesDirty: false,
      };
      try {
        const res = await this.db.transaction(async () => {
          if (this.db.dialect === "postgres") {
            await this.db.execute(`SELECT pg_advisory_xact_lock(${PG_INGESTOR_WRITE_ADVISORY_LOCK_KEY})`);
          }
          return this.writeTxStorage.run(ctx, fn);
        });
        for (const ref of ctx.pendingNavDepDeletes) {
          this.activeNavDepUtxos.delete(ref);
        }
        for (const ref of ctx.pendingNavDepAdds) {
          this.activeNavDepUtxos.add(ref);
        }
        for (const cb of ctx.onCommit) {
          cb();
        }
        return res;
      } catch (err) {
        if (ctx.cachesDirty) {
          try {
            await this.rebuildCachesFromDb();
          } catch {
            this.initialized = false;
            this.initPromise = null;
          }
        }
        throw err;
      }
    });
  }

  private stageNavDepAdd(ref: string): void {
    const ctx = this.writeTxStorage.getStore();
    if (ctx) {
      ctx.pendingNavDepDeletes.delete(ref);
      ctx.pendingNavDepAdds.add(ref);
    } else {
      this.activeNavDepUtxos.add(ref);
    }
  }

  private stageNavDepDelete(ref: string): void {
    const ctx = this.writeTxStorage.getStore();
    if (ctx) {
      ctx.pendingNavDepAdds.delete(ref);
      ctx.pendingNavDepDeletes.add(ref);
    } else {
      this.activeNavDepUtxos.delete(ref);
    }
  }

  private isNavDepActive(ref: string): boolean {
    const ctx = this.writeTxStorage.getStore();
    if (ctx) {
      if (ctx.pendingNavDepDeletes.has(ref)) return false;
      if (ctx.pendingNavDepAdds.has(ref)) return true;
    }
    return this.activeNavDepUtxos.has(ref);
  }

  private hasAnyActiveNavDeps(): boolean {
    const ctx = this.writeTxStorage.getStore();
    if (ctx && ctx.pendingNavDepAdds.size > 0) return true;
    return this.activeNavDepUtxos.size > 0;
  }

  /** Rebuild all in-memory scope sets & `historicalGuards` strictly from backing store tables. */
  async rebuildCachesFromDb(): Promise<void> {
    const snapshot = await this.db.readSnapshot(async () => {
      const nextTrackedFactories = new Set<Hash28>(this.configuredFactories);
      const regRows = await this.db.queryAll<{ factory_policy: Hash28 }>(
        "SELECT factory_policy FROM factory_registries",
      );
      for (const r of regRows) {
        nextTrackedFactories.add(r.factory_policy.toLowerCase());
      }

      const nextTrackedVaults = new Set<Hash28>(this.configuredVaults);
      const nextShareAssetIndex = new Map<string, ShareAssetTrackInfo[]>();
      const nextValuationValidatorToVaults = new Map<Hash28, Set<Hash28>>();

      const vaultRows = await this.db.queryAll<VaultRow>("SELECT * FROM vaults");
      const currentConfigs = await this.db.queryAll<{ vault_id: Hash28; terms_json: string }>(
        "SELECT vault_id, terms_json FROM vault_configs WHERE is_current = 1",
      );
      const termsByVault = new Map<Hash28, Record<string, unknown>>();
      for (const cfg of currentConfigs) {
        termsByVault.set(
          cfg.vault_id.toLowerCase(),
          JSON.parse(cfg.terms_json) as Record<string, unknown>,
        );
      }

      for (const v of vaultRows) {
        const vid = v.vault_id.toLowerCase();
        nextTrackedVaults.add(vid);
        const terms = termsByVault.get(vid);
        let plBase: Hash28 | null = null;
        if (terms) {
          const sp = terms["shareProfile"] as
            | { kind?: string; protocol?: { programmableLogicBase?: string } }
            | undefined;
          if (sp?.kind === "Cip113Programmable" && sp.protocol?.programmableLogicBase) {
            plBase = sp.protocol.programmableLogicBase.toLowerCase();
          }
          const ap = terms["accountingProfile"] as
            | { kind?: string; valuationValidator?: string }
            | undefined;
          if (ap?.kind === "ManagedVault" && ap.valuationValidator) {
            const vv = ap.valuationValidator.toLowerCase();
            let set = nextValuationValidatorToVaults.get(vv);
            if (!set) {
              set = new Set<Hash28>();
              nextValuationValidatorToVaults.set(vv, set);
            }
            set.add(vid);
          }
        }
        const sKey = assetKey(v.share_asset_policy, v.share_asset_name);
        let list = nextShareAssetIndex.get(sKey);
        if (!list) {
          list = [];
          nextShareAssetIndex.set(sKey, list);
        }
        list.push({
          vaultId: vid,
          shareProfileKind: v.share_profile_kind,
          sharePolicy: v.share_asset_policy.toLowerCase(),
          shareAssetName: v.share_asset_name.toLowerCase(),
          plBase,
        });
      }

      const nextHistoricalGuards = await this.db.deriveHistoricalGuards(
        this.registryGuards,
        this.extraReceiptPlBasesByVault,
      );

      const nextActiveNavDepUtxos = new Set<string>();
      const activeDepRows = await this.db.queryAll<{ utxo_ref: string }>(
        `SELECT DISTINCT d.utxo_ref
         FROM nav_snapshot_deps d
         INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
         WHERE s.invalidated_slot IS NULL`,
      );
      for (const dep of activeDepRows) {
        nextActiveNavDepUtxos.add(dep.utxo_ref.toLowerCase());
      }

      const nextActiveTrackedUtxos = new Set<string>();
      const openPosRows = await this.db.queryAll<{ slot_utxo_ref: string }>(
        "SELECT slot_utxo_ref FROM position_slots WHERE status = 'open' AND slot_utxo_ref IS NOT NULL",
      );
      for (const r of openPosRows) {
        nextActiveTrackedUtxos.add(r.slot_utxo_ref.toLowerCase());
      }
      const curCfgUtxos = await this.db.queryAll<{ utxo_tx_id: Hash32; utxo_index: number }>(
        "SELECT utxo_tx_id, utxo_index FROM vault_configs WHERE is_current = 1",
      );
      for (const r of curCfgUtxos) {
        nextActiveTrackedUtxos.add(formatOutRef(r.utxo_tx_id, r.utxo_index));
      }
      const curStateUtxos = await this.db.queryAll<{ utxo_tx_id: Hash32; utxo_index: number }>(
        "SELECT utxo_tx_id, utxo_index FROM vault_states WHERE is_current = 1",
      );
      for (const r of curStateUtxos) {
        nextActiveTrackedUtxos.add(formatOutRef(r.utxo_tx_id, r.utxo_index));
      }
      const unspentCustody = await this.db.queryAll<{ utxo_ref: string }>(
        "SELECT utxo_ref FROM cip113_custody_utxos WHERE status = 'unspent'",
      );
      for (const r of unspentCustody) {
        nextActiveTrackedUtxos.add(r.utxo_ref.toLowerCase());
      }
      const openReqUtxos = await this.db.queryAll<{ request_ref: string }>(
        "SELECT request_ref FROM requests WHERE status = 'open'",
      );
      for (const r of openReqUtxos) {
        nextActiveTrackedUtxos.add(r.request_ref.toLowerCase());
      }
      const unclaimedClaimUtxos = await this.db.queryAll<{ claim_ref: string }>(
        "SELECT claim_ref FROM claims WHERE status = 'unclaimed'",
      );
      for (const r of unclaimedClaimUtxos) {
        nextActiveTrackedUtxos.add(r.claim_ref.toLowerCase());
      }
      const unspentShareUtxos = await this.db.queryAll<{ utxo_ref: string }>(
        "SELECT DISTINCT utxo_ref FROM share_utxos WHERE spent_slot IS NULL",
      );
      for (const r of unspentShareUtxos) {
        nextActiveTrackedUtxos.add(r.utxo_ref.toLowerCase());
      }
      const factoryRegUtxos = await this.db.queryAll<{ utxo_tx_id: Hash32; utxo_index: number }>(
        "SELECT utxo_tx_id, utxo_index FROM factory_registries",
      );
      for (const r of factoryRegUtxos) {
        nextActiveTrackedUtxos.add(formatOutRef(r.utxo_tx_id, r.utxo_index));
      }
      const activeMetaUtxos = await this.db.queryAll<{ ref_utxo_ref: string }>(
        "SELECT ref_utxo_ref FROM metadata_cip68 WHERE status = 'active'",
      );
      for (const r of activeMetaUtxos) {
        nextActiveTrackedUtxos.add(r.ref_utxo_ref.toLowerCase());
      }

      const latestCursor = await this.db.getLatestCursor();

      return {
        nextTrackedFactories,
        nextTrackedVaults,
        nextShareAssetIndex,
        nextValuationValidatorToVaults,
        nextHistoricalGuards,
        nextActiveNavDepUtxos,
        nextActiveTrackedUtxos,
        nextLastSyncedCursor:
          latestCursor !== null
            ? { slot: latestCursor.slot, blockHash: latestCursor.block_hash.toLowerCase() }
            : null,
      };
    });

    this.trackedFactories = snapshot.nextTrackedFactories;
    this.trackedVaults = snapshot.nextTrackedVaults;
    this.shareAssetIndex = snapshot.nextShareAssetIndex;
    this.valuationValidatorToVaults = snapshot.nextValuationValidatorToVaults;
    this.historicalGuards = snapshot.nextHistoricalGuards;
    this.activeNavDepUtxos = snapshot.nextActiveNavDepUtxos;
    this.activeTrackedUtxos = snapshot.nextActiveTrackedUtxos;
    this.lastSyncedCursor = snapshot.nextLastSyncedCursor;
    this.initialized = true;
  }

  getActiveNavDepUtxos(): ReadonlySet<string> {
    return this.activeNavDepUtxos;
  }

  getActiveTrackedUtxos(): ReadonlySet<string> {
    return this.activeTrackedUtxos;
  }

  setUpstreamConnectedProvider(provider: (() => boolean) | undefined): void {
    this.upstreamConnectedProvider = provider;
  }

  isUpstreamConnected(): boolean | undefined {
    if (this.upstreamConnectedProvider === undefined) return undefined;
    try {
      return Boolean(this.upstreamConnectedProvider());
    } catch {
      return false;
    }
  }

  getLastBlockAppliedAtMs(): number | null {
    return this.lastBlockAppliedAtMs;
  }

  getReferenceScriptsForVault(vaultId: Hash28): Readonly<Record<string, string | null>> {
    const perVault = this.vaultReferenceScripts[vaultId.toLowerCase()];
    if (!perVault) return this.referenceScripts;
    return { ...this.referenceScripts, ...perVault };
  }

  /** Prune finalized rollback checkpoints inside the ingestor's serialized advisory-locked write tx. */
  async pruneFinalizedCheckpoints(k = this.rollbackWindowDepth): Promise<PruneCheckpointsResult> {
    await this.ensureInitialized();
    return this.withWriteTransaction(async () => {
      return this.db.pruneFinalizedCheckpoints(k);
    });
  }

  getTrackedFactories(): readonly Hash28[] {
    return [...this.trackedFactories].sort();
  }

  getTrackedVaults(): readonly Hash28[] {
    return [...this.trackedVaults].sort();
  }

  getHistoricalGuards(): HistoricalGuardsIndex {
    return this.historicalGuards;
  }

  setChainTip(tip: ChainTip): void {
    this.observedChainTip = {
      slot: tip.slot,
      blockHash: tip.blockHash.toLowerCase(),
      height: tip.height,
    };
  }

  async getChainTip(): Promise<ChainTip> {
    if (this.observedChainTip !== null) {
      return this.observedChainTip;
    }
    const cursor = await this.db.getLatestCursor();
    if (cursor) {
      return {
        slot: cursor.slot,
        blockHash: cursor.block_hash,
        height: cursor.block_height,
      };
    }
    return { slot: 0, blockHash: "00".repeat(32), height: 0 };
  }

  /**
   * Apply an entire Cardano block inside ONE serialized, atomic database transaction.
   */
  async applyBlock(block: ChainBlock): Promise<void> {
    await this.ensureInitialized();
    const blockHash = block.blockHash.toLowerCase();

    await this.withWriteTransaction(async () => {
      const latest = await this.db.getLatestCursor();
      if (latest !== null && block.slot <= latest.slot) {
        throw new Error(
          `Non-monotonic block slot ${block.slot}: must be strictly greater than latest indexed slot ${latest.slot}`,
        );
      }
      // Active-standby PG handoff safety: if another replica advanced, forked at the same slot,
      // or rolled back to origin since our in-memory caches were built, rebuild caches first.
      const cursorChanged =
        latest === null
          ? this.lastSyncedCursor !== null
          : this.lastSyncedCursor === null ||
            latest.slot !== this.lastSyncedCursor.slot ||
            latest.block_hash.toLowerCase() !== this.lastSyncedCursor.blockHash;
      if (cursorChanged) {
        await this.rebuildCachesFromDb();
      }
      const ctx = this.writeTxStorage.getStore();
      if (ctx) {
        ctx.cachesDirty = true;
      }
      await this.db.upsertBlockCursor(block.slot, blockHash, block.height, false);
      for (const rawTx of block.transactions) {
        const tx = this.expandRawTxIfNeeded(rawTx);
        await this.processTransaction(block.slot, blockHash, tx);
      }
      const updateTip = () => {
        this.lastBlockAppliedAtMs = Date.now();
        this.lastSyncedCursor = { slot: block.slot, blockHash };
        if (this.observedChainTip === null || block.slot >= this.observedChainTip.slot) {
          this.observedChainTip = {
            slot: block.slot,
            blockHash,
            height: block.height,
          };
        }
      };
      if (ctx) {
        ctx.onCommit.push(updateTip);
      } else {
        updateTip();
      }
    });
  }

  /**
   * Atomically roll back to `targetSlot`, prune post-reorg `nav_snapshots`, and rebuild `historicalGuards`.
   */
  async rollbackToSlot(targetSlot: number): Promise<RollbackResult> {
    await this.ensureInitialized();
    return this.withWriteTransaction(async () => {
      const ctx = this.writeTxStorage.getStore();
      const result = await this.db.rollbackToSlot(targetSlot);
      if (ctx) {
        ctx.cachesDirty = true;
      }
      await this.rebuildCachesFromDb();
      const latest = await this.db.getLatestCursor();
      const updateTip = () => {
        if (latest) {
          this.observedChainTip = {
            slot: latest.slot,
            blockHash: latest.block_hash,
            height: latest.block_height,
          };
        } else {
          this.observedChainTip = null;
        }
      };
      if (ctx) {
        ctx.onCommit.push(updateTip);
      } else {
        updateTip();
      }
      return result;
    });
  }

  /**
   * Ingest an off-chain or on-chain NAV snapshot (Mode 1 `onchain_valuation`, Mode 2 `pull_oracle`,
   * or Mode 3 `epoch_attested`), atomically persisting any external UTxO dependencies in
   * `nav_snapshot_deps` and registering them in `activeNavDepUtxos`.
   * For Mode 2 & Mode 3, stores raw external-only `PortfolioNAV` claim values so read endpoints
   * dynamically compose `live_idle_assets + claim.net_equity` (CVS-ECOSYSTEM §6.2 & §6.3.2).
   * Automatically pruned whenever `rollbackToSlot(targetSlot)` runs with `as_of_slot > targetSlot`.
   */
  async ingestNavSnapshot(input: IngestNavSnapshotInput): Promise<number> {
    await this.ensureInitialized();
    return (await this.insertNavSnapshotRow(input, false)).id;
  }

  /**
   * Idempotent NAV snapshot ingestion used by `POST /v1/internal/nav-snapshots`.
   * Replays with identical `(vaultId, basisKind, basisKey, envelopeCbor)` return
   * `{ deduplicated: true }` while atomically merging any newly supplied `dependsOnUtxos`.
   */
  async ingestNavSnapshotIdempotent(input: IngestNavSnapshotInput): Promise<IngestNavSnapshotResult> {
    await this.ensureInitialized();
    return this.insertNavSnapshotRow(input, true);
  }

  private async findMaxSpentDepSlot(depRefs: readonly string[]): Promise<number | null> {
    if (depRefs.length === 0) return null;
    let maxSlot: number | null = null;
    const consider = (slot: number | null | undefined): void => {
      if (typeof slot === "number" && Number.isSafeInteger(slot)) {
        if (maxSlot === null || slot > maxSlot) {
          maxSlot = slot;
        }
      }
    };

    for (const ref of depRefs) {
      consider(
        (
          await this.db.queryOne<{ spent_slot?: number }>(
            "SELECT spent_slot FROM spent_nav_dep_utxos WHERE utxo_ref = ?",
            [ref],
          )
        )?.spent_slot,
      );
      consider(
        (
          await this.db.queryOne<{ spent_slot?: number }>(
            "SELECT spent_slot FROM cip113_custody_utxos WHERE utxo_ref = ? AND spent_slot IS NOT NULL",
            [ref],
          )
        )?.spent_slot,
      );
      consider(
        (
          await this.db.queryOne<{ spent_slot?: number | null }>(
            "SELECT MAX(spent_slot) AS spent_slot FROM share_utxos WHERE utxo_ref = ? AND spent_slot IS NOT NULL",
            [ref],
          )
        )?.spent_slot,
      );
      consider(
        (
          await this.db.queryOne<{ spent_slot?: number }>(
            "SELECT resolved_slot AS spent_slot FROM requests WHERE request_ref = ? AND status != 'open' AND resolved_slot IS NOT NULL",
            [ref],
          )
        )?.spent_slot,
      );
      consider(
        (
          await this.db.queryOne<{ spent_slot?: number }>(
            "SELECT delivered_slot AS spent_slot FROM claims WHERE claim_ref = ? AND status != 'unclaimed' AND delivered_slot IS NOT NULL",
            [ref],
          )
        )?.spent_slot,
      );
      consider(
        (
          await this.db.queryOne<{ spent_slot?: number }>(
            "SELECT closed_slot AS spent_slot FROM position_slots WHERE slot_utxo_ref = ? AND status = 'closed' AND closed_slot IS NOT NULL",
            [ref],
          )
        )?.spent_slot,
      );
    }
    return maxSlot;
  }

  private async getBlockHashForSlot(slot: number): Promise<Hash32> {
    const row = await this.db.queryOne<{ block_hash: Hash32 }>(
      "SELECT block_hash FROM block_cursors WHERE slot = ?",
      [slot],
    );
    return row?.block_hash ?? "00".repeat(32);
  }

  private async pruneInactiveNavDepUtxos(candidateRefs: Iterable<string>): Promise<void> {
    for (const ref of candidateRefs) {
      const row = await this.db.queryOne<{ ok?: number }>(
        `SELECT 1 AS ok
         FROM nav_snapshot_deps d
         INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
         WHERE d.utxo_ref = ? AND s.invalidated_slot IS NULL
         LIMIT 1`,
        [ref],
      );
      if (!row) {
        this.stageNavDepDelete(ref);
      }
    }
  }

  private async insertNavSnapshotRow(
    input: IngestNavSnapshotInput,
    deduplicate: boolean,
  ): Promise<IngestNavSnapshotResult> {
    const vid = input.vaultId.toLowerCase();
    const normalizedDeps = normalizeDepUtxos(input.dependsOnUtxos);
    const normalizedEnvelope = input.envelopeCbor ? input.envelopeCbor.toLowerCase() : null;

    return this.withWriteTransaction(async () => {
      if (deduplicate && normalizedEnvelope !== null) {
        const existing = await this.db.queryOne<{
          id: number;
          as_of_slot: number;
          invalidated_slot: number | null;
          created_at: string;
        }>(
          `SELECT id, as_of_slot, invalidated_slot, created_at
           FROM nav_snapshots
           WHERE vault_id = ? AND basis_kind = ? AND basis_key = ? AND envelope_cbor = ?
           ORDER BY id DESC LIMIT 1`,
          [vid, input.basisKind, input.basisKey, normalizedEnvelope],
        );

        if (existing) {
          if (normalizedDeps.length > 0) {
            for (const depRef of normalizedDeps) {
              await this.db.execute(
                "INSERT INTO nav_snapshot_deps (snapshot_id, utxo_ref) VALUES (?, ?) ON CONFLICT (snapshot_id, utxo_ref) DO NOTHING",
                [existing.id, depRef],
              );
            }
            if (existing.invalidated_slot === null) {
              const alreadySpentSlot = await this.findMaxSpentDepSlot(normalizedDeps);
              if (alreadySpentSlot !== null) {
                await this.db.loggedUpdate(
                  alreadySpentSlot,
                  await this.getBlockHashForSlot(alreadySpentSlot),
                  "nav_snapshots",
                  { id: existing.id },
                  { invalidated_slot: alreadySpentSlot },
                );
                const allExistingDeps = await this.db.queryAll<{ utxo_ref: string }>(
                  "SELECT utxo_ref FROM nav_snapshot_deps WHERE snapshot_id = ?",
                  [existing.id],
                );
                await this.pruneInactiveNavDepUtxos(
                  allExistingDeps.map((d) => d.utxo_ref.toLowerCase()),
                );
              } else {
                for (const depRef of normalizedDeps) {
                  this.stageNavDepAdd(depRef);
                }
              }
            }
          }
          const cntRow = await this.db.queryOne<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM nav_snapshot_deps WHERE snapshot_id = ?",
            [existing.id],
          );
          return {
            id: existing.id,
            asOfSlot: existing.as_of_slot,
            deduplicated: true,
            dependsOnUtxosCount: cntRow?.cnt ?? 0,
            createdAt: existing.created_at,
          };
        }
      }

      const state = await this.db.queryOne<{
        idle_assets: string;
        economic_supply: string;
        slot: number;
      }>("SELECT idle_assets, economic_supply, slot FROM vault_states WHERE vault_id = ? AND is_current = 1", [
        vid,
      ]);

      const tipSlot = (await this.db.getLatestCursor())?.slot ?? 0;
      const effectiveAsOfSlot = Math.max(input.asOfSlot, state?.slot ?? 0, tipSlot);
      const alreadySpentSlot = await this.findMaxSpentDepSlot(normalizedDeps);

      const idleAssets =
        input.idleAssets !== undefined
          ? toBigIntQty(input.idleAssets).toString()
          : (state?.idle_assets ?? "0");
      const economicSupply =
        input.economicSupply !== undefined
          ? toBigIntQty(input.economicSupply).toString()
          : (state?.economic_supply ?? "0");

      const positionsJson =
        input.rawPositionsJson !== undefined
          ? input.rawPositionsJson
          : input.positions !== undefined && input.positions !== null
            ? JSON.stringify(
                input.positions.map((p) => ({
                  slotId: p.slotId.toLowerCase(),
                  adapterHash: p.adapterHash.toLowerCase(),
                  deployedPrincipal: toBigIntQty(p.deployedPrincipal).toString(),
                  markedValue: toBigIntQty(p.markedValue).toString(),
                  deadlinePosixMs: p.deadlinePosixMs ?? null,
                })),
              )
            : null;

      const createdAt = new Date().toISOString();
      const snapshotId = await this.db.executeReturningId(
        `INSERT INTO nav_snapshots (
           vault_id, basis_kind, basis_key, strategy_nonce, as_of_slot,
           valid_from, valid_to, gross_assets, total_liabilities, net_equity,
           idle_assets, economic_supply, provenance, positions_json, envelope_cbor,
           invalidated_slot, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          vid,
          input.basisKind,
          input.basisKey,
          toBigIntQty(input.strategyNonce).toString(),
          effectiveAsOfSlot,
          input.validFrom ?? null,
          input.validTo ?? null,
          toBigIntQty(input.grossAssets).toString(),
          toBigIntQty(input.totalLiabilities).toString(),
          toBigIntQty(input.netEquity).toString(),
          idleAssets,
          economicSupply,
          input.provenance,
          positionsJson,
          normalizedEnvelope,
          alreadySpentSlot,
          createdAt,
        ],
      );

      if (normalizedDeps.length > 0) {
        for (const depRef of normalizedDeps) {
          await this.db.execute(
            "INSERT INTO nav_snapshot_deps (snapshot_id, utxo_ref) VALUES (?, ?) ON CONFLICT (snapshot_id, utxo_ref) DO NOTHING",
            [snapshotId, depRef],
          );
          if (alreadySpentSlot === null) {
            this.stageNavDepAdd(depRef);
          }
        }
      }

      return {
        id: snapshotId,
        asOfSlot: effectiveAsOfSlot,
        deduplicated: false,
        dependsOnUtxosCount: normalizedDeps.length,
        createdAt,
      };
    });
  }

  // --------------------------------------------------------------------------
  // Single-Pass Transaction Decoding & Indexing
  // --------------------------------------------------------------------------

  private expandRawTxIfNeeded(tx: ChainTx): ChainTx {
    if (!tx.rawTxCborHex || tx.outputs.length > 0 || tx.inputs.length > 0) {
      return tx;
    }
    const decoded = decodeConwayTransaction(hexToBytes(tx.rawTxCborHex), {
      strictCanonical: false,
    });
    // Phase-2 script validation failure (`is_valid = false`): consume ONLY collateralInputs and
    // emit ONLY collateralReturn at explicit output index `body.outputs.length`.
    if (!decoded.isValid) {
      const collOut = decoded.body.collateralReturn;
      const outputs: ChainOutput[] = collOut
        ? [
            {
              outputIndex: decoded.body.outputs.length,
              address: collOut.address,
              value: {
                lovelace: collOut.value.lovelace,
                assets: collOut.value.assets,
              },
              inlineDatumCbor: collOut.inlineDatumCborHex,
              referenceScriptHash: collOut.referenceScriptHash,
            },
          ]
        : [];
      return {
        txId: decoded.body.txBodyHash,
        inputs: decoded.body.collateralInputs,
        outputs,
        mint: {},
        redeemers: [],
        auxiliaryData: null,
      };
    }

    const outputs: ChainOutput[] = decoded.body.outputs.map((o) => ({
      address: o.address,
      value: {
        lovelace: o.value.lovelace,
        assets: o.value.assets,
      },
      inlineDatumCbor: o.inlineDatumCborHex,
      referenceScriptHash: o.referenceScriptHash,
    }));
    const sortedInputs = [...decoded.body.inputs].sort(compareOutRef);
    const sortedWithdrawals = [...decoded.body.withdrawals].sort(compareLedgerRewardAccount);
    const sortedMintPolicies = [
      ...new Set(
        Object.keys(decoded.body.mint)
          .map((k) => k.slice(0, 56).toLowerCase())
          .filter((p) => p.length === 56),
      ),
    ].sort((a, b) => compareBytes(hexToBytes(a), hexToBytes(b)));

    const redeemers: ChainRedeemer[] = decoded.witnessSet.redeemers.map((r) => {
      if (r.tag === "spend") {
        const ref = sortedInputs[r.index];
        return {
          tag: "spend",
          index: r.index,
          inputRef: ref,
          data: r.data,
          dataCbor: r.rawDataHex,
        };
      }
      if (r.tag === "mint") {
        return {
          tag: "mint",
          index: r.index,
          policy: sortedMintPolicies[r.index],
          data: r.data,
          dataCbor: r.rawDataHex,
        };
      }
      if (r.tag === "withdraw") {
        const w = sortedWithdrawals[r.index];
        return {
          tag: "withdraw",
          index: r.index,
          scriptHash:
            w?.credential.type === "Script" ? w.credential.hash.toLowerCase() : undefined,
          data: r.data,
          dataCbor: r.rawDataHex,
        };
      }
      return {
        tag: "cert",
        index: r.index,
        data: r.data,
        dataCbor: r.rawDataHex,
      };
    });
    return {
      txId: decoded.body.txBodyHash,
      inputs: decoded.body.inputs,
      outputs,
      mint: decoded.body.mint,
      redeemers,
      auxiliaryData: tx.auxiliaryData,
    };
  }

  private parseOutput(txId: Hash32, index: number, out: ChainOutput): ParsedOutput | null {
    let address: Address;
    let addressBech32: string;
    let addressHex: HexString;
    try {
      if (typeof out.address === "string") {
        const parsed = parseCardanoAddress(out.address);
        address = parsed.address;
        addressBech32 = parsed.bech32;
        addressHex = parsed.hex;
      } else {
        address = out.address;
        addressHex = encodeCardanoAddressHex(this.networkId, out.address).toLowerCase();
        addressBech32 = encodeAddressBech32(this.networkId, out.address);
      }
    } catch {
      return null;
    }

    const lovelace = toBigIntQty(out.value.lovelace);
    const assets = new Map<string, bigint>();
    if (out.value.assets) {
      for (const [k, rawQty] of Object.entries(out.value.assets)) {
        const qty = toBigIntQty(rawQty);
        if (qty > 0n) {
          assets.set(k.toLowerCase(), (assets.get(k.toLowerCase()) ?? 0n) + qty);
        }
      }
    }

    const { bytes: datumBytes, hex: datumHex } = normalizeDatumBytes(out.inlineDatumCbor);
    let plutusData: PlutusData | null = null;
    let constrTag: number | null = null;
    if (datumBytes !== null) {
      try {
        plutusData = decodePlutusData(datumBytes);
        if (plutusData.kind === "constr") {
          constrTag = plutusData.tag;
        }
      } catch {
        // Intentionally tolerated so opaque-body RequestDatum remains recoverable via projectRequestRecovery!
      }
    }

    return {
      index,
      utxoRef: formatOutRef(txId, index),
      address,
      addressBech32,
      addressHex,
      lovelace,
      assets,
      datumBytes,
      datumHex,
      plutusData,
      constrTag,
    };
  }

  private async processTransaction(blockSlot: number, blockHash: Hash32, tx: ChainTx): Promise<void> {
    const txId = tx.txId.toLowerCase();
    const preTxValuationValidators = new Map<Hash28, Set<Hash28>>();
    for (const [validatorHash, vaults] of this.valuationValidatorToVaults.entries()) {
      preTxValuationValidators.set(validatorHash, new Set<Hash28>(vaults));
    }
    const inputRefs = tx.inputs.map(normalizeOutRef);
    const inputRefStrs = inputRefs.map((r) => formatOutRef(r.transactionId, r.outputIndex));
    const inputRefSet = new Set<string>(inputRefStrs);
    const sortedInputRefStrs = [...inputRefs]
      .sort(compareOutRef)
      .map((r) => formatOutRef(r.transactionId, r.outputIndex));

    const mintMap = new Map<string, bigint>();
    if (tx.mint) {
      for (const [k, rawQty] of Object.entries(tx.mint)) {
        const q = toBigIntQty(rawQty);
        if (q !== 0n) {
          mintMap.set(k.toLowerCase(), q);
        }
      }
    }

    const parsedOutputs: ParsedOutput[] = [];
    for (let i = 0; i < tx.outputs.length; i++) {
      const out = tx.outputs[i]!;
      const outIdx = out.outputIndex ?? i;
      const po = this.parseOutput(txId, outIdx, out);
      if (po !== null) parsedOutputs.push(po);
    }

    // Parse relevant redeemers in one pass
    const registerTemplateByPolicyAndVault = new Map<string, number>();
    const registerTemplateByVaultUnbound = new Map<Hash28, number>();
    const remainderCandidates = new Map<
      string,
      { readonly parentRef: string; readonly scriptHash?: Hash28 }[]
    >();
    const guardSpendByInputRef = new Map<string, GuardRedeemer>();
    const valuationRedeemers: { scriptHash?: Hash28; rawHex: HexString }[] = [];
    const withdrawRedeemerScripts = new Set<Hash28>();
    let hasUnresolvedWithdrawRedeemer = false;

    if (tx.redeemers) {
      for (const red of tx.redeemers) {
        const pd = resolveRedeemerData(red);
        if (red.tag === "mint" && pd !== null) {
          try {
            const fm = decodeFactoryMintRedeemer(pd);
            if (
              fm.kind === "RegisterVault" &&
              fm.templateVersion >= 0n &&
              fm.templateVersion <= MAX_SAFE_BIGINT
            ) {
              const tv = Number(fm.templateVersion);
              const fvid = fm.vaultId.toLowerCase();
              if (red.policy !== undefined) {
                registerTemplateByPolicyAndVault.set(`${red.policy.toLowerCase()}:${fvid}`, tv);
              } else {
                registerTemplateByVaultUnbound.set(fvid, tv);
              }
            }
          } catch {
            // not a FactoryMintRedeemer
          }
        } else if (red.tag === "spend" && pd !== null) {
          const refStr =
            red.inputRef !== undefined
              ? normalizeOutRefStr(red.inputRef)
              : red.index !== undefined
                ? sortedInputRefStrs[red.index]
                : undefined;
          if (refStr !== undefined) {
            try {
              guardSpendByInputRef.set(refStr, decodeGuardRedeemer(pd));
            } catch {
              // not a GuardRedeemer
            }
          }
        } else if (red.tag === "withdraw") {
          const withdrawHash = red.scriptHash?.toLowerCase();
          if (withdrawHash !== undefined) {
            withdrawRedeemerScripts.add(withdrawHash);
          } else {
            hasUnresolvedWithdrawRedeemer = true;
          }
          if (pd !== null) {
            try {
              const bl = decodeBatchLogicRedeemer(pd);
              const blVid = bl.vaultId.toLowerCase();
              for (const entry of bl.entries) {
                if (entry.remainderOutput !== null) {
                  const key = `${blVid}:${entry.remainderOutput}`;
                  let list = remainderCandidates.get(key);
                  if (!list) {
                    list = [];
                    remainderCandidates.set(key, list);
                  }
                  list.push({
                    parentRef: formatOutRef(entry.requestRef.transactionId, entry.requestRef.outputIndex),
                    scriptHash: withdrawHash,
                  });
                }
              }
            } catch {
              // not BatchLogicRedeemer
            }
          }
          const rawHex =
            typeof red.dataCbor === "string"
              ? red.dataCbor.toLowerCase()
              : red.dataCbor instanceof Uint8Array
                ? bytesToHex(red.dataCbor)
                : pd !== null
                  ? bytesToHex(encodePlutusData(pd))
                  : null;
          if (rawHex !== null) {
            valuationRedeemers.push({
              scriptHash: withdrawHash,
              rawHex,
            });
          }
        }
      }
    }

    const continuingConfigVaults = new Set<Hash28>();
    const continuingStateVaults = new Set<Hash28>();
    const claimOutputsByIndex = new Map<
      number,
      { readonly claim: ClaimDatum; readonly out: ParsedOutput }
    >();

    // ------------------------------------------------------------------
    // Pass 1: RegistryDatum (Tag 4) & ConfigDatum (Tag 0)
    // ------------------------------------------------------------------
    for (const out of parsedOutputs) {
      if (out.plutusData === null || out.datumHex === null) continue;

      // Tag 4: Factory RegistryDatum
      if (out.constrTag === DATUM_TAGS.RegistryDatum) {
        try {
          const reg = decodeRegistryDatum(out.plutusData);
          const fp = reg.factoryPolicy.toLowerCase();
          const hasBeacon = (out.assets.get(assetKey(fp, TOKEN_REGISTRY_HEX)) ?? 0n) === 1n;
          if (hasBeacon && (this.trackAllFactories || this.trackedFactories.has(fp))) {
            const existing = await this.db.queryOne<{ created_slot: number }>(
              "SELECT created_slot FROM factory_registries WHERE factory_policy = ?",
              [fp],
            );
            await this.db.loggedUpsert(
              blockSlot,
              blockHash,
              "factory_registries",
              { factory_policy: fp },
              {
                factory_policy: fp,
                utxo_tx_id: txId,
                utxo_index: out.index,
                admin_json: serializeRoleAuth(reg.admin),
                deployer_json: reg.deployer ? serializeRoleAuth(reg.deployer) : null,
                approved_templates_json: toJsonCanonical(reg.approvedTemplates),
                metadata_uri: reg.metadataUri,
                registry_cbor: out.datumHex,
                created_slot: existing ? existing.created_slot : blockSlot,
                updated_slot: blockSlot,
              },
            );
            this.trackedFactories.add(fp);
            this.activeTrackedUtxos.add(out.utxoRef);
          }
        } catch {
          // ignore non-CVS Tag 4 datum
        }
      }

      // Tag 0: Vault ConfigDatum
      if (out.constrTag === DATUM_TAGS.ConfigDatum) {
        try {
          const cfg = decodeConfigDatum(out.plutusData);
          const vid = cfg.vaultId.toLowerCase();
          const hasExactConfigBeacon = (out.assets.get(assetKey(vid, TOKEN_CONFIG_HEX)) ?? 0n) === 1n;
          const fac = cfg.factoryPolicy?.toLowerCase() ?? null;
          const hasExactFactoryBeacon =
            fac === null || (out.assets.get(assetKey(fac, vid)) ?? 0n) === 1n;
          const atConfigGuard =
            out.address.paymentCredential.type === "Script" &&
            hexEq(out.address.paymentCredential.hash, cfg.modules.configGuard);
          const inScope =
            this.trackAllVaults ||
            this.trackedVaults.has(vid) ||
            (fac !== null && this.trackedFactories.has(fac));

          if (hasExactConfigBeacon && hasExactFactoryBeacon && atConfigGuard && inScope) {
            const templateVersion =
              fac !== null
                ? (registerTemplateByPolicyAndVault.get(`${fac}:${vid}`) ??
                    registerTemplateByVaultUnbound.get(vid) ??
                    null)
                : null;
            continuingConfigVaults.add(vid);
            await this.indexConfigOutput(
              blockSlot,
              blockHash,
              txId,
              out.index,
              cfg,
              out.datumHex,
              out.addressHex,
              templateVersion,
            );
          }
        } catch {
          // ignore non-CVS Tag 0 datum
        }
      }
    }

    // ------------------------------------------------------------------
    // Pass 2a: StateDatum (Tag 1) — run first so continuingStateVaults & live
    // StateDatum.managed.positionSlots are complete before PositionSlots & Claims.
    // ------------------------------------------------------------------
    const newlyOpenedPositionSlots = new Set<string>();
    for (const out of parsedOutputs) {
      if (out.constrTag === DATUM_TAGS.StateDatum && out.plutusData !== null && out.datumHex !== null) {
        try {
          const st = decodeStateDatum(out.plutusData);
          const vid = st.vaultId.toLowerCase();
          const hasExactStateBeacon = (out.assets.get(assetKey(vid, TOKEN_STATE_HEX)) ?? 0n) === 1n;
          const atStateGuard =
            out.address.paymentCredential.type === "Script" &&
            this.historicalGuards.vaultsByStateGuard
              .get(out.address.paymentCredential.hash.toLowerCase())
              ?.has(vid) === true;
          if (hasExactStateBeacon && atStateGuard && this.trackedVaults.has(vid)) {
            continuingStateVaults.add(vid);
            await this.indexStateOutput(
              blockSlot,
              blockHash,
              txId,
              out.index,
              st,
              out.datumHex,
              out.addressHex,
              serializeNonAdaAssets(out.assets),
              newlyOpenedPositionSlots,
            );
          }
        } catch {
          // ignore
        }
      }
    }

    // ------------------------------------------------------------------
    // Pass 2b: CIP-68 (100) Metadata, PositionSlots (Tag 5), & ClaimDatum (Tag 3)
    // ------------------------------------------------------------------
    const recreatedPositionSlots = new Set<string>();

    for (const out of parsedOutputs) {
      // CIP-68 (100) Reference NFT Metadata
      if (
        out.plutusData !== null &&
        out.constrTag === 0 &&
        out.address.paymentCredential.type === "Script"
      ) {
        const payScriptHash = out.address.paymentCredential.hash.toLowerCase();
        for (const [aKey, qty] of out.assets.entries()) {
          if (qty !== 1n) continue;
          const dot = aKey.indexOf(".");
          if (dot !== 56) continue;
          const policy = aKey.slice(0, 56);
          const nameHex = aKey.slice(57);
          if (!this.trackedVaults.has(policy) || !nameHex.startsWith(CIP67_REF_PREFIX_HEX)) {
            continue;
          }
          if (this.historicalGuards.vaultsByMetadataGuard.get(payScriptHash)?.has(policy) !== true) {
            continue;
          }
          const vRow = await this.db.queryOne<{ ref_nft_name: string | null }>(
            "SELECT ref_nft_name FROM vaults WHERE vault_id = ?",
            [policy],
          );
          if (!vRow) continue;
          if (vRow.ref_nft_name !== null && !hexEq(vRow.ref_nft_name, nameHex)) {
            continue;
          }

          try {
            const meta = decodeCip68MetadataDatum(out.plutusData);
            if (!hexEq(meta.vaultId, policy)) continue;
            const incomingCip25Json =
              tx.auxiliaryData?.cip25 !== undefined && tx.auxiliaryData.cip25 !== null
                ? toJsonCanonical(tx.auxiliaryData.cip25)
                : null;
            const existingMeta = await this.db.queryOne<{ cip25_fallback_json: string | null }>(
              "SELECT cip25_fallback_json FROM metadata_cip68 WHERE vault_id = ?",
              [policy],
            );
            const cip25Json = incomingCip25Json ?? existingMeta?.cip25_fallback_json ?? null;
            const rawMetaObj: Record<string, unknown> = {
              name: meta.name,
              ticker: meta.ticker,
              decimals: meta.decimals,
              description: meta.description,
              logo: meta.logo,
              ...(meta.image !== undefined ? { image: meta.image } : {}),
              ...(meta.url !== undefined ? { url: meta.url } : {}),
              cvs_standard: "CVS-3",
              vault_id: meta.vaultId,
              factory_policy: meta.factoryPolicy,
            };
            await this.db.loggedUpsert(
              blockSlot,
              blockHash,
              "metadata_cip68",
              { vault_id: policy },
              {
                vault_id: policy,
                ref_utxo_ref: out.utxoRef,
                status: "active",
                version: 1,
                name: meta.name,
                ticker: meta.ticker,
                decimals: meta.decimals,
                description: meta.description,
                logo: meta.logo,
                image: meta.image ?? null,
                url: meta.url ?? null,
                raw_metadata_json: JSON.stringify(rawMetaObj),
                cip25_fallback_json: cip25Json,
                metadata_address_hex: out.addressHex,
                updated_slot: blockSlot,
              },
            );
            this.activeTrackedUtxos.add(out.utxoRef);
            if (vRow.ref_nft_name === null) {
              await this.db.loggedUpdate(
                blockSlot,
                blockHash,
                "vaults",
                { vault_id: policy },
                { ref_nft_name: nameHex, updated_slot: blockSlot },
              );
            }
          } catch {
            // ignore invalid CIP-68 datum
          }
        }
      }

      // Tag 5: PositionSlotDatum
      if (
        out.constrTag === DATUM_TAGS.PositionSlotDatum &&
        out.plutusData !== null &&
        out.datumHex !== null
      ) {
        try {
          const ps = decodePositionSlotDatum(out.plutusData);
          const vid = ps.vaultId.toLowerCase();
          const adapterHash = ps.adapterHash.toLowerCase();
          if (
            this.trackedVaults.has(vid) &&
            out.address.paymentCredential.type === "Script" &&
            hexEq(out.address.paymentCredential.hash, adapterHash) &&
            (await this.isAllowedVaultAdapter(vid, adapterHash))
          ) {
            const sid = ps.slotId.toLowerCase();
            const existing = await this.db.queryOne<PositionSlotRow>(
              "SELECT * FROM position_slots WHERE vault_id = ? AND slot_id = ?",
              [vid, sid],
            );
            if (!existing || existing.status !== "open" || !hexEq(existing.adapter_hash, adapterHash)) {
              continue;
            }
            // Authorize PositionSlotDatum creation/transition:
            // - Unforgeable adapter policy slot beacon NFT `(adapterHash, slotId) == 1` ALWAYS
            //   authorizes creation/transition (e.g. 2-hop SundaeSwap scooper receipt fill),
            //   even if an unbeaconed row existed previously.
            // - Existing slot UTxO transition: previous slot_utxo_ref must be spent in tx inputs.
            // - First appearance without slot beacon NFT (1-hop direct allocation): slot must have
            //   been newly opened in THIS transaction's StateDatum transition AND (when redeemers
            //   are provided) the adapter withdraw script must have executed in this tx. This blocks
            //   unrelated STATE-continuing txs (e.g. sync_logic::Deposit) from poisoning open 2-hop slots.
            const hasAdapterSlotBeacon = (out.assets.get(assetKey(adapterHash, sid)) ?? 0n) === 1n;
            const withdrawCheckPasses =
              withdrawRedeemerScripts.size === 0 ||
              hasUnresolvedWithdrawRedeemer ||
              withdrawRedeemerScripts.has(adapterHash);
            const isNewlyOpened1Hop =
              newlyOpenedPositionSlots.has(`${vid}:${sid}`) && withdrawCheckPasses;
            const authorizedTransition =
              hasAdapterSlotBeacon ||
              (existing.slot_utxo_ref !== null
                ? inputRefSet.has(existing.slot_utxo_ref)
                : isNewlyOpened1Hop);
            if (!authorizedTransition) {
              continue;
            }
            recreatedPositionSlots.add(`${vid}:${sid}`);
            const adapterStateCbor = bytesToHex(encodePlutusData(ps.adapterState));
            await this.db.loggedUpsert(
              blockSlot,
              blockHash,
              "position_slots",
              { vault_id: vid, slot_id: sid },
              {
                vault_id: vid,
                slot_id: sid,
                adapter_hash: adapterHash,
                deployed_principal: existing.deployed_principal,
                deadline_posix_ms: existing.deadline_posix_ms,
                slot_utxo_ref: out.utxoRef,
                adapter_state_cbor: adapterStateCbor,
                status: "open",
                opened_slot: existing.opened_slot,
                closed_slot: null,
              },
            );
            this.activeTrackedUtxos.add(out.utxoRef);
          }
        } catch {
          // ignore
        }
      }

      // Pre-collect Tag 3 ClaimDatum outputs so ClaimEscrowDatum (Tag 7) can resolve vaultId
      if (
        out.constrTag === DATUM_TAGS.ClaimDatum &&
        out.plutusData !== null &&
        out.address.paymentCredential.type === "Script" &&
        out.address.stakeCredential === null
      ) {
        try {
          const claim = decodeClaimDatum(out.plutusData);
          const vid = claim.vaultId.toLowerCase();
          const claimScriptHash = out.address.paymentCredential.hash.toLowerCase();
          const stateRefStr = formatOutRef(claim.stateRef.transactionId, claim.stateRef.outputIndex);
          const requestRefStr = formatOutRef(
            claim.requestRef.transactionId,
            claim.requestRef.outputIndex,
          );
          if (
            this.trackedVaults.has(vid) &&
            continuingStateVaults.has(vid) &&
            this.historicalGuards.vaultsByClaimScript.get(claimScriptHash)?.has(vid) === true &&
            inputRefSet.has(stateRefStr) &&
            inputRefSet.has(requestRefStr)
          ) {
            claimOutputsByIndex.set(out.index, { claim, out });
          }
        } catch {
          // ignore
        }
      }
    }

    // Close spent position_slots UTxOs that were not recreated
    for (const inRef of inputRefStrs) {
      if (!this.activeTrackedUtxos.has(inRef)) continue;
      const psRow = await this.db.queryOne<{ vault_id: Hash28; slot_id: Hash32 }>(
        "SELECT vault_id, slot_id FROM position_slots WHERE slot_utxo_ref = ? AND status = 'open'",
        [inRef],
      );
      if (psRow && !recreatedPositionSlots.has(`${psRow.vault_id}:${psRow.slot_id}`)) {
        await this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "position_slots",
          { vault_id: psRow.vault_id, slot_id: psRow.slot_id },
          { status: "closed", closed_slot: blockSlot },
        );
      }
    }

    // ------------------------------------------------------------------
    // Pass 3: Detect FinalizeClose (BOTH CONFIG & STATE spent without continuing outputs)
    // ------------------------------------------------------------------
    const spentConfigVaults = new Set<Hash28>();
    const spentStateVaults = new Set<Hash28>();
    for (const ref of inputRefs) {
      const inRef = formatOutRef(ref.transactionId, ref.outputIndex);
      if (!this.activeTrackedUtxos.has(inRef)) continue;
      const cfgRow = await this.db.queryOne<{ vault_id: Hash28 }>(
        "SELECT vault_id FROM vault_configs WHERE utxo_tx_id = ? AND utxo_index = ? AND is_current = 1",
        [ref.transactionId, ref.outputIndex],
      );
      if (cfgRow) spentConfigVaults.add(cfgRow.vault_id);

      const stRow = await this.db.queryOne<{ vault_id: Hash28 }>(
        "SELECT vault_id FROM vault_states WHERE utxo_tx_id = ? AND utxo_index = ? AND is_current = 1",
        [ref.transactionId, ref.outputIndex],
      );
      if (stRow) spentStateVaults.add(stRow.vault_id);
    }

    for (const vid of spentConfigVaults) {
      if (
        spentStateVaults.has(vid) &&
        !continuingConfigVaults.has(vid) &&
        !continuingStateVaults.has(vid)
      ) {
        if (
          mintMap.size > 0 &&
          (mintMap.get(assetKey(vid, TOKEN_CONFIG_HEX)) !== -1n ||
            mintMap.get(assetKey(vid, TOKEN_STATE_HEX)) !== -1n)
        ) {
          continue;
        }
        await this.indexFinalizeClose(blockSlot, blockHash, vid, inputRefSet, mintMap);
      }
    }

    // ------------------------------------------------------------------
    // Pass 4: CIP-113 Companion Custody & Escrow UTxOs (`cip113_custody_utxos`)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      if (!this.activeTrackedUtxos.has(inRef)) continue;
      const cust = await this.db.queryOne<{ utxo_ref: string }>(
        "SELECT utxo_ref FROM cip113_custody_utxos WHERE utxo_ref = ? AND status = 'unspent'",
        [inRef],
      );
      if (cust) {
        await this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "cip113_custody_utxos",
          { utxo_ref: inRef },
          { status: "spent", spent_slot: blockSlot },
        );
      }
    }

    const requestEscrowByPairedRef = new Map<string, IndexedRequestEscrow>();
    const duplicatePairedRefs = new Set<string>();

    for (const out of parsedOutputs) {
      if (
        out.address.paymentCredential.type !== "Script" ||
        out.address.stakeCredential === null ||
        out.address.stakeCredential.type !== "Inline" ||
        out.address.stakeCredential.credential.type !== "Script"
      ) {
        continue;
      }
      const plBase = out.address.paymentCredential.hash.toLowerCase();
      if (!this.historicalGuards.plBases.has(plBase)) continue;

      const stakeHash = out.address.stakeCredential.credential.hash.toLowerCase();
      let role: "vault_custody" | "request_escrow" | "claim_escrow" | null = null;
      let vaultId: Hash28 | null = null;
      let pairedRef: string | null = null;
      let reqEscrowRecovery: RecoveryHeader | null = null;

      if (this.trackedVaults.has(stakeHash)) {
        if (
          this.historicalGuards.vaultsByPlBase.get(plBase)?.has(stakeHash) === true &&
          (await this.isValidVaultCustodyPlBase(stakeHash, plBase))
        ) {
          role = "vault_custody";
          vaultId = stakeHash;
        }
      } else if (
        out.constrTag === DATUM_TAGS.RequestEscrowDatum &&
        out.plutusData !== null
      ) {
        try {
          const esc = decodeRequestEscrowDatum(out.plutusData);
          const vid = esc.recovery.vaultId.toLowerCase();
          if (
            this.trackedVaults.has(vid) &&
            this.historicalGuards.vaultsByPlBase.get(plBase)?.has(vid) === true &&
            this.historicalGuards.vaultsByRequestGuard.get(stakeHash)?.has(vid) === true
          ) {
            role = "request_escrow";
            vaultId = vid;
            pairedRef = formatOutRef(txId, esc.pairOutputIndex);
            reqEscrowRecovery = esc.recovery;
          }
        } catch {
          // ignore
        }
      } else if (
        out.constrTag === DATUM_TAGS.ClaimEscrowDatum &&
        out.plutusData !== null
      ) {
        try {
          const esc = decodeClaimEscrowDatum(out.plutusData);
          pairedRef = formatOutRef(txId, esc.claimOutputIndex);
          const pairedClaimEntry = claimOutputsByIndex.get(esc.claimOutputIndex);
          let resolvedVid: Hash28 | null = null;
          if (pairedClaimEntry) {
            resolvedVid = pairedClaimEntry.claim.vaultId.toLowerCase();
          } else {
            const reqRef = formatOutRef(esc.requestRef.transactionId, esc.requestRef.outputIndex);
            const reqRow = await this.db.queryOne<{ vault_id: Hash28 }>(
              "SELECT vault_id FROM requests WHERE request_ref = ?",
              [reqRef],
            );
            if (reqRow && continuingStateVaults.has(reqRow.vault_id)) {
              resolvedVid = reqRow.vault_id;
            }
          }
          if (
            resolvedVid !== null &&
            this.historicalGuards.vaultsByPlBase.get(plBase)?.has(resolvedVid) === true &&
            this.historicalGuards.vaultsByClaimScript.get(stakeHash)?.has(resolvedVid) === true
          ) {
            vaultId = resolvedVid;
            role = "claim_escrow";
          }
        } catch {
          // ignore
        }
      }

      if (role !== null && vaultId !== null) {
        const assetEntry = await this.pickPrimaryCustodyAsset(vaultId, role, out.assets);
        const row: Cip113CustodyUtxoRow = {
          utxo_ref: out.utxoRef,
          vault_id: vaultId,
          role,
          paired_ref: pairedRef,
          programmable_logic_base: plBase,
          stake_script_hash: stakeHash,
          asset_policy: assetEntry.policy,
          asset_name: assetEntry.name,
          quantity: assetEntry.quantity.toString(),
          lovelace: out.lovelace.toString(),
          status: "unspent",
          created_slot: blockSlot,
          spent_slot: null,
        };
        await this.db.loggedInsert(blockSlot, blockHash, "cip113_custody_utxos", { ...row });
        this.activeTrackedUtxos.add(out.utxoRef);
        if (role === "request_escrow" && pairedRef !== null && reqEscrowRecovery !== null) {
          if (requestEscrowByPairedRef.has(pairedRef)) {
            duplicatePairedRefs.add(pairedRef);
          } else {
            requestEscrowByPairedRef.set(pairedRef, {
              row,
              assets: out.assets,
              recovery: reqEscrowRecovery,
            });
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // Pass 5: Spent Requests & Created Requests (Tag 2 — opaque-body first!)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      if (!this.activeTrackedUtxos.has(inRef)) continue;
      const reqRow = await this.db.queryOne<{ request_ref: string; vault_id: Hash28 }>(
        "SELECT request_ref, vault_id FROM requests WHERE request_ref = ? AND status = 'open'",
        [inRef],
      );
      if (reqRow) {
        const spendRed = guardSpendByInputRef.get(inRef);
        let nextStatus: RequestRow["status"];
        if (spendRed?.kind === "CancelRequest") {
          nextStatus = "cancelled";
        } else if (spendRed?.kind === "ExpiryRefund") {
          nextStatus = "expired_refunded";
        } else if (spendRed?.kind === "DelegateToLogic") {
          nextStatus = "settled";
        } else {
          nextStatus = continuingStateVaults.has(reqRow.vault_id) ? "settled" : "cancelled";
        }
        await this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "requests",
          { request_ref: inRef },
          {
            status: nextStatus,
            resolved_slot: blockSlot,
            resolved_tx_id: txId,
          },
        );
      }
    }

    for (const out of parsedOutputs) {
      if (out.datumBytes === null || out.datumHex === null) continue;
      if (out.address.paymentCredential.type !== "Script") continue;
      let projected: ReturnType<typeof projectRequestRecovery> | null = null;
      try {
        projected = projectRequestRecovery(out.datumBytes);
      } catch {
        try {
          projected = projectRequestRecovery(out.datumBytes, {
            allowUnboundedRecoveryHeader: true,
          });
        } catch {
          projected = null;
        }
      }
      if (projected === null) continue;

      const vid = projected.recovery.vaultId.toLowerCase();
      if (!this.trackedVaults.has(vid)) continue;

      // Enforce historicalGuards check: output MUST sit at a known request_guard for `vid`
      const reqGuardHash = out.address.paymentCredential.hash.toLowerCase();
      if (this.historicalGuards.vaultsByRequestGuard.get(reqGuardHash)?.has(vid) !== true) {
        continue;
      }

      const vaultRow = await this.db.queryOne<VaultRow>(
        "SELECT * FROM vaults WHERE vault_id = ?",
        [vid],
      );
      if (!vaultRow) continue;

      let bodyValid = false;
      let configVersion: number | null = null;
      let kind: "deposit" | "redeem" | null = null;
      let offered: string | null = null;
      let minimumOutput: string | null = null;
      let receiver: string | null = null;
      let deliveryMode: "funded_claim" | "direct_delivery" | null = null;
      let carryLovelace: string | null = null;
      let settlerFee: string | null = null;
      let allowPartialFill: number | null = null;
      let epochId: string | null = null;
      let valueValid = false;

      try {
        const bodyPd = decodePlutusData(projected.rawEconomicBody);
        const body = decodeRequestBody(bodyPd);
        if (body.configVersion < 0n || body.configVersion > MAX_SAFE_BIGINT) {
          throw new Error("RequestBody configVersion out of safe integer range");
        }
        bodyValid = true;
        configVersion = Number(body.configVersion);
        kind = body.kind === "DepositExactGross" ? "deposit" : "redeem";
        offered = body.offered.toString();
        minimumOutput = body.minimumOutput.toString();
        receiver = encodeAddressBech32(this.networkId, body.receiver);
        deliveryMode = body.deliveryMode === "FundedClaim" ? "funded_claim" : "direct_delivery";
        carryLovelace = body.carryLovelace.toString();
        settlerFee = body.settlerFee.toString();
        allowPartialFill = body.allowPartialFill ? 1 : 0;
        epochId = body.epochId !== null ? body.epochId.toString() : null;

        valueValid = await this.verifyRequestValueValid(
          vaultRow,
          out,
          projected.recovery,
          kind,
          body.offered,
          body.carryLovelace,
          body.settlerFee,
          requestEscrowByPairedRef.get(out.utxoRef) ?? null,
          duplicatePairedRefs.has(out.utxoRef),
        );
      } catch {
        bodyValid = false;
        valueValid = false;
      }

      let parentRef: string | null = null;
      if (continuingStateVaults.has(vid)) {
        const candidates = remainderCandidates.get(`${vid}:${out.index}`);
        if (candidates) {
          for (const cand of candidates) {
            if (
              cand.scriptHash !== undefined &&
              this.historicalGuards.vaultsByBatchLogic.get(cand.scriptHash)?.has(vid) === true
            ) {
              parentRef = cand.parentRef;
              break;
            }
          }
        }
      }

      await this.db.loggedInsert(blockSlot, blockHash, "requests", {
        request_ref: out.utxoRef,
        vault_id: vid,
        parent_request_ref: parentRef,
        status: "open",
        controller_json: serializeRoleAuth(projected.recovery.controller),
        refund_address: encodeAddressBech32(this.networkId, projected.recovery.refundAddress),
        deadline_posix_ms: clampSafeInt(projected.recovery.deadlinePosixMs),
        body_valid: bodyValid ? 1 : 0,
        value_valid: valueValid ? 1 : 0,
        utxo_value_json: serializeUtxoValue(out.lovelace, out.assets),
        config_version: configVersion,
        kind,
        offered,
        minimum_output: minimumOutput,
        receiver,
        delivery_mode: deliveryMode,
        carry_lovelace: carryLovelace,
        settler_fee: settlerFee,
        allow_partial_fill: allowPartialFill,
        epoch_id: epochId,
        created_slot: blockSlot,
        resolved_slot: null,
        resolved_tx_id: null,
        raw_datum_cbor: out.datumHex,
      });
      this.activeTrackedUtxos.add(out.utxoRef);
    }

    // ------------------------------------------------------------------
    // Pass 6: Spent Claims & Created Claims (Tag 3)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      if (!this.activeTrackedUtxos.has(inRef)) continue;
      const claimRow = await this.db.queryOne<Pick<ClaimRow, "claim_ref">>(
        "SELECT claim_ref FROM claims WHERE claim_ref = ? AND status = 'unclaimed'",
        [inRef],
      );
      if (claimRow) {
        await this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "claims",
          { claim_ref: inRef },
          {
            status: "delivered",
            delivered_slot: blockSlot,
            delivered_tx_id: txId,
          },
        );
      }
    }

    for (const [outIdx, { claim, out }] of claimOutputsByIndex.entries()) {
      const outRef = formatOutRef(txId, outIdx);
      await this.db.loggedInsert(blockSlot, blockHash, "claims", {
        claim_ref: outRef,
        vault_id: claim.vaultId.toLowerCase(),
        request_ref: formatOutRef(claim.requestRef.transactionId, claim.requestRef.outputIndex),
        state_ref: formatOutRef(claim.stateRef.transactionId, claim.stateRef.outputIndex),
        status: "unclaimed",
        asset_policy: claim.asset.kind === "Ada" ? null : claim.asset.policy.toLowerCase(),
        asset_name: claim.asset.kind === "Ada" ? null : claim.asset.name.toLowerCase(),
        economic_quantity: claim.economicQuantity.toString(),
        receiver: encodeAddressBech32(this.networkId, claim.receiver),
        carried_lovelace: claim.carriedLovelace.toString(),
        created_slot: blockSlot,
        delivered_slot: null,
        delivered_tx_id: null,
        utxo_value_json: serializeUtxoValue(out.lovelace, out.assets),
        raw_datum_cbor: out.datumHex,
      });
      this.activeTrackedUtxos.add(outRef);
    }

    // ------------------------------------------------------------------
    // Pass 7: Share UTxO & Holder Balance Tracking (`share_utxos` -> `share_holders`)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      if (!this.activeTrackedUtxos.has(inRef)) continue;
      const sUtxos = await this.db.queryAll<ShareUtxoRow>(
        "SELECT * FROM share_utxos WHERE utxo_ref = ? AND spent_slot IS NULL",
        [inRef],
      );
      for (const sUtxo of sUtxos) {
        await this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "share_utxos",
          { utxo_ref: inRef, vault_id: sUtxo.vault_id },
          { spent_slot: blockSlot },
        );
        await this.adjustShareHolderBalance(
          blockSlot,
          blockHash,
          sUtxo.vault_id,
          sUtxo.holder_credential,
          -BigInt(sUtxo.quantity),
        );
      }
    }

    for (const out of parsedOutputs) {
      for (const [aKey, qty] of out.assets.entries()) {
        if (qty <= 0n) continue;
        const shareInfos = this.shareAssetIndex.get(aKey);
        if (!shareInfos || shareInfos.length === 0) continue;

        for (const shareInfo of shareInfos) {
          let holderCred: string | null = null;
          if (shareInfo.shareProfileKind === "cip68_default") {
            holderCred = formatCredential(out.address.paymentCredential);
          } else if (
            shareInfo.plBase !== null &&
            out.address.paymentCredential.type === "Script" &&
            hexEq(out.address.paymentCredential.hash, shareInfo.plBase) &&
            out.address.stakeCredential !== null &&
            out.address.stakeCredential.type === "Inline"
          ) {
            holderCred = formatCredential(out.address.stakeCredential.credential);
          }

          if (holderCred === null) continue;

          await this.db.loggedInsert(blockSlot, blockHash, "share_utxos", {
            utxo_ref: out.utxoRef,
            vault_id: shareInfo.vaultId,
            holder_credential: holderCred,
            share_policy: shareInfo.sharePolicy,
            share_asset_name: shareInfo.shareAssetName,
            quantity: qty.toString(),
            address_bech32: out.addressBech32,
            created_slot: blockSlot,
            spent_slot: null,
          });
          this.activeTrackedUtxos.add(out.utxoRef);
          await this.adjustShareHolderBalance(blockSlot, blockHash, shareInfo.vaultId, holderCred, qty);
        }
      }
    }

    // All spent inputs of this transaction have now been processed across Passes 2b–7;
    // evict them from `activeTrackedUtxos` so future txs skip dead UTxOs in O(1).
    for (const inRef of inputRefStrs) {
      this.activeTrackedUtxos.delete(inRef);
    }

    // ------------------------------------------------------------------
    // Pass 8: On-Chain ValuationEnvelope Withdraw Redeemers (Fail-Closed Auth)
    // ------------------------------------------------------------------
    for (const vr of valuationRedeemers) {
      if (vr.scriptHash === undefined) continue;
      const currentAuthorizedVaults = this.valuationValidatorToVaults.get(vr.scriptHash);
      const preTxAuthorizedVaults = preTxValuationValidators.get(vr.scriptHash);
      if (
        (!currentAuthorizedVaults || currentAuthorizedVaults.size === 0) &&
        (!preTxAuthorizedVaults || preTxAuthorizedVaults.size === 0)
      ) {
        continue;
      }
      try {
        const env = projectValuationClaims(hexToBytes(vr.rawHex));
        for (const claimPd of env.claims) {
          if (claimPd.kind !== "constr" || claimPd.tag !== 1) continue;
          let claim: ReturnType<typeof decodeValuationClaim>;
          try {
            claim = decodeValuationClaim(claimPd);
          } catch {
            continue;
          }
          if (claim.kind !== "PortfolioNAV") continue;
          const vid = claim.vaultId.toLowerCase();
          if (!this.trackedVaults.has(vid)) continue;
          if (
            currentAuthorizedVaults?.has(vid) !== true &&
            preTxAuthorizedVaults?.has(vid) !== true
          ) {
            continue;
          }

          const vaultRow = await this.db.queryOne<{
            status: string;
            underlying_policy: Hash28 | null;
            underlying_name: HexString | null;
          }>("SELECT status, underlying_policy, underlying_name FROM vaults WHERE vault_id = ?", [
            vid,
          ]);
          if (!vaultRow || vaultRow.status !== "active") continue;

          const denomMatches =
            vaultRow.underlying_policy === null
              ? claim.denomAsset.kind === "Ada"
              : claim.denomAsset.kind === "NativeAsset" &&
                hexEq(claim.denomAsset.policy, vaultRow.underlying_policy) &&
                hexEq(claim.denomAsset.name, vaultRow.underlying_name ?? "");
          if (!denomMatches) continue;

          if (claim.validity.validFrom > claim.validity.validTo) continue;
          if (!validUQty(claim.grossAssets)) continue;
          if (!validUQty(claim.totalLiabilities)) continue;
          if (!validSQty(claim.netEquity)) continue;
          if (claim.netEquity !== claim.grossAssets - claim.totalLiabilities) continue;

          const stateRow = await this.db.queryOne<{
            idle_assets: string;
            economic_supply: string;
            managed_json: string | null;
          }>(
            "SELECT idle_assets, economic_supply, managed_json FROM vault_states WHERE vault_id = ? AND is_current = 1",
            [vid],
          );

          const refStateRow =
            claim.basis.kind === "OnChainSnapshot"
              ? await this.db.queryOne<{
                  idle_assets: string;
                  economic_supply: string;
                  managed_json: string | null;
                }>(
                  "SELECT idle_assets, economic_supply, managed_json FROM vault_states WHERE vault_id = ? AND utxo_tx_id = ? AND utxo_index = ?",
                  [
                    vid,
                    claim.basis.stateRef.transactionId.toLowerCase(),
                    claim.basis.stateRef.outputIndex,
                  ],
                )
              : undefined;
          const snapshotStateRow =
            claim.basis.kind === "OnChainSnapshot" ? (refStateRow ?? stateRow) : stateRow;

          let basisKind: "onchain_snapshot" | "strategy_nonce_external" | "epoch_attested";
          let basisKey: string;
          let strategyNonce: string;
          let provenance: "onchain_valuation" | "pull_oracle" | "epoch_attested";
          if (claim.basis.kind === "OnChainSnapshot") {
            let liveNonce = "0";
            if (snapshotStateRow?.managed_json) {
              try {
                const parsed = JSON.parse(snapshotStateRow.managed_json) as {
                  strategyNonce?: string;
                };
                if (typeof parsed.strategyNonce === "string" && parsed.strategyNonce.length > 0) {
                  liveNonce = parsed.strategyNonce;
                }
              } catch {
                // fall back to "0"
              }
            }
            basisKind = "onchain_snapshot";
            basisKey = formatOutRef(claim.basis.stateRef.transactionId, claim.basis.stateRef.outputIndex);
            strategyNonce = liveNonce;
            provenance = "onchain_valuation";
          } else if (claim.basis.kind === "StrategyNonceExternal") {
            basisKind = "strategy_nonce_external";
            basisKey = claim.basis.strategyNonce.toString();
            strategyNonce = claim.basis.strategyNonce.toString();
            provenance = "pull_oracle";
          } else {
            basisKind = "epoch_attested";
            basisKey = `${claim.basis.epochId.toString()}:${claim.basis.sealedSeq.toString()}:${claim.basis.strategyNonce.toString()}`;
            strategyNonce = claim.basis.strategyNonce.toString();
            provenance = "epoch_attested";
          }

          // Avoid duplicating/shadowing an existing external or on-chain snapshot (live OR invalidated)
          // while preserving distinct claims (different basis_kind/basis_key) inside one multi-claim envelope.
          // Canonicalize PlutusData CBOR so definite-length re-encodings match canonical envelopes.
          let normalizedEnvCbor = vr.rawHex.toLowerCase();
          try {
            normalizedEnvCbor = bytesToHex(
              encodePlutusData(decodePlutusData(hexToBytes(vr.rawHex))),
            ).toLowerCase();
          } catch {
            // Keep lowercase rawHex fallback if envelope bytes cannot be re-encoded
          }
          const existingNav = await this.db.queryOne<{ id: number }>(
            `SELECT id FROM nav_snapshots
             WHERE vault_id = ? AND basis_kind = ? AND basis_key = ? AND envelope_cbor = ?
             LIMIT 1`,
            [vid, basisKind, basisKey, normalizedEnvCbor],
          );
          if (existingNav) {
            continue;
          }

          await this.db.loggedInsert(blockSlot, blockHash, "nav_snapshots", {
            vault_id: vid,
            basis_kind: basisKind,
            basis_key: basisKey,
            strategy_nonce: strategyNonce,
            as_of_slot: blockSlot,
            valid_from: clampSafeInt(claim.validity.validFrom),
            valid_to: clampSafeInt(claim.validity.validTo),
            gross_assets: claim.grossAssets.toString(),
            total_liabilities: claim.totalLiabilities.toString(),
            net_equity: claim.netEquity.toString(),
            idle_assets: snapshotStateRow?.idle_assets ?? "0",
            economic_supply: snapshotStateRow?.economic_supply ?? "0",
            provenance,
            positions_json: null,
            envelope_cbor: normalizedEnvCbor,
            invalidated_slot: null,
            created_at: new Date().toISOString(),
          });
        }
      } catch {
        // not a ValuationEnvelope
      }
    }

    // ------------------------------------------------------------------
    // Pass 9: External-UTxO NAV Snapshot Invalidation (rollback-safe)
    // ------------------------------------------------------------------
    if (this.hasAnyActiveNavDeps() && inputRefStrs.length > 0) {
      const hitRefs: string[] = [];
      for (const inRef of inputRefStrs) {
        if (this.isNavDepActive(inRef)) {
          hitRefs.push(inRef);
        }
      }
      if (hitRefs.length > 0) {
        for (const ref of hitRefs) {
          await this.db.loggedUpsert(
            blockSlot,
            blockHash,
            "spent_nav_dep_utxos",
            { utxo_ref: ref },
            { utxo_ref: ref, spent_slot: blockSlot },
          );
        }
        const affectedSnapshotIds = new Set<number>();
        for (const ref of hitRefs) {
          const rows = await this.db.queryAll<{ snapshot_id: number }>(
            `SELECT d.snapshot_id
             FROM nav_snapshot_deps d
             INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
             WHERE d.utxo_ref = ? AND s.invalidated_slot IS NULL`,
            [ref],
          );
          for (const row of rows) {
            affectedSnapshotIds.add(row.snapshot_id);
          }
        }
        for (const snapId of affectedSnapshotIds) {
          await this.db.loggedUpdate(
            blockSlot,
            blockHash,
            "nav_snapshots",
            { id: snapId },
            { invalidated_slot: blockSlot },
          );
        }
        if (affectedSnapshotIds.size > 0) {
          const candidateRefs = new Set<string>(hitRefs);
          for (const snapId of affectedSnapshotIds) {
            const deps = await this.db.queryAll<{ utxo_ref: string }>(
              "SELECT utxo_ref FROM nav_snapshot_deps WHERE snapshot_id = ?",
              [snapId],
            );
            for (const d of deps) {
              candidateRefs.add(d.utxo_ref.toLowerCase());
            }
          }
          await this.pruneInactiveNavDepUtxos(candidateRefs);
        }
      }
    }
  }

  private async indexConfigOutput(
    blockSlot: number,
    blockHash: Hash32,
    txId: Hash32,
    outIdx: number,
    cfg: ConfigDatum,
    datumHex: HexString,
    configAddressHex: HexString,
    templateVersion: number | null,
  ): Promise<void> {
    const vid = cfg.vaultId.toLowerCase();
    const cfgVer = clampSafeInt(cfg.configVersion);
    const termsJson = toJsonCanonical(extractVaultTermsForStorage(cfg));
    const modulesJson = toJsonCanonical(cfg.modules);
    const governanceJson = toJsonCanonical(cfg.governance);
    const pendingJson = cfg.pendingUpdate ? toJsonCanonical(cfg.pendingUpdate) : null;
    const accountingKind =
      cfg.terms.accountingProfile.kind === "DirectCustody" ? "direct_custody" : "managed_vault";
    const shareKind =
      cfg.terms.shareProfile.kind === "Cip68Default" ? "cip68_default" : "cip113_programmable";

    const existingVault = await this.db.queryOne<{ vault_id: Hash28 }>(
      "SELECT vault_id FROM vaults WHERE vault_id = ?",
      [vid],
    );

    if (!existingVault) {
      const shareAsset = shareAssetOf(vid, cfg.terms.shareProfile);
      const sharePolicy = shareAsset.kind === "NativeAsset" ? shareAsset.policy.toLowerCase() : vid;
      const shareName = shareAsset.kind === "NativeAsset" ? shareAsset.name.toLowerCase() : "";
      const refNftName =
        cfg.terms.shareProfile.kind === "Cip68Default"
          ? refNftNameOf(cfg.terms.shareProfile).toLowerCase()
          : null;

      await this.db.loggedInsert(blockSlot, blockHash, "vaults", {
        vault_id: vid,
        factory_policy: cfg.factoryPolicy?.toLowerCase() ?? null,
        template_version: templateVersion,
        seed_tx_id: cfg.seed.transactionId.toLowerCase(),
        seed_index: cfg.seed.outputIndex,
        underlying_policy:
          cfg.terms.underlying.kind === "Ada" ? null : cfg.terms.underlying.policy.toLowerCase(),
        underlying_name:
          cfg.terms.underlying.kind === "Ada" ? null : cfg.terms.underlying.name.toLowerCase(),
        underlying_cip113_json: cfg.terms.underlyingCip113
          ? toJsonCanonical(cfg.terms.underlyingCip113)
          : null,
        share_profile_kind: shareKind,
        share_asset_policy: sharePolicy,
        share_asset_name: shareName,
        ref_nft_name: refNftName,
        accounting_profile_kind: accountingKind,
        execution_modes: cfg.terms.executionModes,
        status: "active",
        created_slot: blockSlot,
        updated_slot: blockSlot,
        closed_slot: null,
      });

      await this.db.loggedInsert(blockSlot, blockHash, "vault_configs", {
        vault_id: vid,
        config_version: cfgVer,
        utxo_tx_id: txId,
        utxo_index: outIdx,
        terms_json: termsJson,
        modules_json: modulesJson,
        governance_json: governanceJson,
        pending_update_json: pendingJson,
        storage_lovelace: cfg.storageLovelace.toString(),
        config_cbor: datumHex,
        config_address_hex: configAddressHex,
        is_current: 1,
        slot: blockSlot,
      });

      await this.rebuildCachesFromDb();
      return;
    }

    // Existing vault: distinguish in-place ProposeUpdate/CancelUpdate vs ExecuteUpdate
    const existingCfg = await this.db.queryOne<Pick<VaultConfigRow, "config_version">>(
      "SELECT config_version FROM vault_configs WHERE vault_id = ? AND config_version = ?",
      [vid, cfgVer],
    );

    if (existingCfg) {
      // In-place UPDATE (ProposeUpdate / CancelUpdate) — full prev_row_json logged!
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_configs",
        { vault_id: vid, config_version: cfgVer },
        {
          utxo_tx_id: txId,
          utxo_index: outIdx,
          terms_json: termsJson,
          modules_json: modulesJson,
          governance_json: governanceJson,
          pending_update_json: pendingJson,
          storage_lovelace: cfg.storageLovelace.toString(),
          config_cbor: datumHex,
          config_address_hex: configAddressHex,
          is_current: 1,
          slot: blockSlot,
        },
      );
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vaults",
        { vault_id: vid },
        { updated_slot: blockSlot },
      );
      this.activeTrackedUtxos.add(formatOutRef(txId, outIdx));
    } else {
      // New config_version (ExecuteUpdate)
      const prevCurrent = await this.db.queryOne<Pick<VaultConfigRow, "config_version">>(
        "SELECT config_version FROM vault_configs WHERE vault_id = ? AND is_current = 1",
        [vid],
      );
      if (prevCurrent) {
        await this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "vault_configs",
          { vault_id: vid, config_version: prevCurrent.config_version },
          { is_current: 0 },
        );
      }
      await this.db.loggedInsert(blockSlot, blockHash, "vault_configs", {
        vault_id: vid,
        config_version: cfgVer,
        utxo_tx_id: txId,
        utxo_index: outIdx,
        terms_json: termsJson,
        modules_json: modulesJson,
        governance_json: governanceJson,
        pending_update_json: pendingJson,
        storage_lovelace: cfg.storageLovelace.toString(),
        config_cbor: datumHex,
        config_address_hex: configAddressHex,
        is_current: 1,
        slot: blockSlot,
      });
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vaults",
        { vault_id: vid },
        {
          accounting_profile_kind: accountingKind,
          execution_modes: cfg.terms.executionModes,
          updated_slot: blockSlot,
        },
      );
      await this.rebuildCachesFromDb();
    }
  }

  private async indexStateOutput(
    blockSlot: number,
    blockHash: Hash32,
    txId: Hash32,
    outIdx: number,
    st: StateDatum,
    datumHex: HexString,
    stateAddressHex: HexString,
    stateAssetsJson: string,
    newlyOpenedPositionSlots: Set<string>,
  ): Promise<void> {
    const vid = st.vaultId.toLowerCase();
    const seq = st.sequence.toString();

    const prevCurrent = await this.db.queryOne<Pick<VaultStateRow, "sequence">>(
      "SELECT sequence FROM vault_states WHERE vault_id = ? AND is_current = 1",
      [vid],
    );
    if (prevCurrent && prevCurrent.sequence !== seq) {
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_states",
        { vault_id: vid, sequence: prevCurrent.sequence },
        { is_current: 0 },
      );
    }

    await this.db.loggedUpsert(
      blockSlot,
      blockHash,
      "vault_states",
      { vault_id: vid, sequence: seq },
      {
        vault_id: vid,
        sequence: seq,
        config_version: clampSafeInt(st.configVersion),
        utxo_tx_id: txId,
        utxo_index: outIdx,
        idle_assets: st.idleAssets.toString(),
        economic_supply: st.economicSupply.toString(),
        storage_lovelace: st.storageLovelace.toString(),
        health_kind: st.health.kind,
        close_after: st.health.kind === "Closing" ? clampSafeInt(st.health.closeAfter) : null,
        health_insolvent: st.health.kind === "Closing" ? (st.health.insolvent ? 1 : 0) : null,
        pause_flags: st.pause ? st.pause.flags : null,
        pause_expires_at: st.pause ? clampSafeInt(st.pause.expiresAt) : null,
        fees_json: extractFeesForStorage(st),
        managed_json: extractManagedForStorage(st),
        epoch_json: extractEpochForStorage(st),
        state_cbor: datumHex,
        state_address_hex: stateAddressHex,
        state_assets_json: stateAssetsJson,
        is_current: 1,
        slot: blockSlot,
      },
    );
    this.activeTrackedUtxos.add(formatOutRef(txId, outIdx));

    await this.db.loggedUpdate(
      blockSlot,
      blockHash,
      "vaults",
      { vault_id: vid },
      { updated_slot: blockSlot },
    );

    // Sync position_slots with StateDatum.managed.positionSlots
    if (st.managed !== null) {
      const activeIds = new Set<Hash32>();
      for (const ps of st.managed.positionSlots) {
        const sid = ps.slotId.toLowerCase();
        activeIds.add(sid);
        const existing = await this.db.queryOne<PositionSlotRow>(
          "SELECT * FROM position_slots WHERE vault_id = ? AND slot_id = ?",
          [vid, sid],
        );
        const isFreshOpen =
          !existing || existing.status !== "open" || !hexEq(existing.adapter_hash, ps.adapterHash);
        if (isFreshOpen) {
          newlyOpenedPositionSlots.add(`${vid}:${sid}`);
        }
        await this.db.loggedUpsert(
          blockSlot,
          blockHash,
          "position_slots",
          { vault_id: vid, slot_id: sid },
          {
            vault_id: vid,
            slot_id: sid,
            adapter_hash: ps.adapterHash.toLowerCase(),
            deployed_principal: ps.deployedPrincipal.toString(),
            deadline_posix_ms: ps.deadlinePosixMs !== null ? clampSafeInt(ps.deadlinePosixMs) : null,
            slot_utxo_ref: isFreshOpen ? null : existing.slot_utxo_ref,
            adapter_state_cbor: isFreshOpen ? null : existing.adapter_state_cbor,
            status: "open",
            opened_slot: isFreshOpen ? blockSlot : existing.opened_slot,
            closed_slot: null,
          },
        );
      }
      const openRows = await this.db.queryAll<{ slot_id: Hash32 }>(
        "SELECT slot_id FROM position_slots WHERE vault_id = ? AND status = 'open'",
        [vid],
      );
      for (const row of openRows) {
        if (!activeIds.has(row.slot_id)) {
          await this.db.loggedUpdate(
            blockSlot,
            blockHash,
            "position_slots",
            { vault_id: vid, slot_id: row.slot_id },
            { status: "closed", closed_slot: blockSlot },
          );
        }
      }
    }
  }

  private async indexFinalizeClose(
    blockSlot: number,
    blockHash: Hash32,
    vaultId: Hash28,
    inputRefSet: ReadonlySet<string>,
    mintMap: ReadonlyMap<string, bigint>,
  ): Promise<void> {
    const vault = await this.db.queryOne<{ status: string; ref_nft_name: HexString | null }>(
      "SELECT status, ref_nft_name FROM vaults WHERE vault_id = ?",
      [vaultId],
    );
    if (!vault || vault.status === "closed") return;

    await this.db.loggedUpdate(
      blockSlot,
      blockHash,
      "vaults",
      { vault_id: vaultId },
      {
        status: "closed",
        closed_slot: blockSlot,
        updated_slot: blockSlot,
      },
    );

    const curCfg = await this.db.queryOne<{ config_version: number }>(
      "SELECT config_version FROM vault_configs WHERE vault_id = ? AND is_current = 1",
      [vaultId],
    );
    if (curCfg) {
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_configs",
        { vault_id: vaultId, config_version: curCfg.config_version },
        { is_current: 0 },
      );
    }

    const curSt = await this.db.queryOne<{ sequence: string }>(
      "SELECT sequence FROM vault_states WHERE vault_id = ? AND is_current = 1",
      [vaultId],
    );
    if (curSt) {
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_states",
        { vault_id: vaultId, sequence: curSt.sequence },
        { is_current: 0 },
      );
    }

    const meta = await this.db.queryOne<
      Pick<MetadataCip68Row, "vault_id" | "ref_utxo_ref" | "status">
    >("SELECT vault_id, ref_utxo_ref, status FROM metadata_cip68 WHERE vault_id = ?", [vaultId]);
    const refNftBurned =
      (meta !== undefined && inputRefSet.has(meta.ref_utxo_ref)) ||
      (vault.ref_nft_name !== null && mintMap.get(assetKey(vaultId, vault.ref_nft_name)) === -1n);
    if (meta && meta.status !== "burned" && refNftBurned) {
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "metadata_cip68",
        { vault_id: vaultId },
        { status: "burned", updated_slot: blockSlot },
      );
    }

    const openPosSlots = await this.db.queryAll<{ slot_id: Hash32 }>(
      "SELECT slot_id FROM position_slots WHERE vault_id = ? AND status = 'open'",
      [vaultId],
    );
    for (const ps of openPosSlots) {
      await this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "position_slots",
        { vault_id: vaultId, slot_id: ps.slot_id },
        { status: "closed", closed_slot: blockSlot },
      );
    }

    await this.rebuildCachesFromDb();
  }

  private async isAllowedVaultAdapter(vaultId: Hash28, adapterHash: Hash28): Promise<boolean> {
    const cfgRow = await this.db.queryOne<{ terms_json: string }>(
      "SELECT terms_json FROM vault_configs WHERE vault_id = ? AND is_current = 1",
      [vaultId],
    );
    if (!cfgRow) return false;
    try {
      const terms = JSON.parse(cfgRow.terms_json) as {
        accountingProfile?: { kind?: string; allowedAdapters?: readonly string[] };
      };
      if (terms.accountingProfile?.kind !== "ManagedVault") return false;
      const allowed = terms.accountingProfile.allowedAdapters ?? [];
      return allowed.some((a) => hexEq(a, adapterHash));
    } catch {
      return false;
    }
  }

  private async isValidVaultCustodyPlBase(vaultId: Hash28, plBase: Hash28): Promise<boolean> {
    const vRow = await this.db.queryOne<{ underlying_cip113_json: string | null }>(
      "SELECT underlying_cip113_json FROM vaults WHERE vault_id = ?",
      [vaultId],
    );
    if (vRow?.underlying_cip113_json) {
      try {
        const ref = JSON.parse(vRow.underlying_cip113_json) as { programmableLogicBase?: string };
        if (ref.programmableLogicBase && hexEq(ref.programmableLogicBase, plBase)) {
          return true;
        }
      } catch {
        // ignore
      }
    }
    const extraPlbs = this.extraReceiptPlBasesByVault[vaultId.toLowerCase()];
    if (extraPlbs && extraPlbs.some((p) => hexEq(p, plBase))) {
      return true;
    }
    return false;
  }

  private async getExpectedCip113PlBaseForOffer(
    vault: VaultRow,
    kind: "deposit" | "redeem",
  ): Promise<Hash28 | null> {
    if (kind === "deposit") {
      if (!vault.underlying_cip113_json) return null;
      try {
        const ref = JSON.parse(vault.underlying_cip113_json) as { programmableLogicBase?: string };
        return ref.programmableLogicBase?.toLowerCase() ?? null;
      } catch {
        return null;
      }
    }
    const cfgRow = await this.db.queryOne<{ terms_json: string }>(
      "SELECT terms_json FROM vault_configs WHERE vault_id = ? AND is_current = 1",
      [vault.vault_id],
    );
    if (!cfgRow) return null;
    try {
      const terms = JSON.parse(cfgRow.terms_json) as {
        shareProfile?: { kind?: string; protocol?: { programmableLogicBase?: string } };
      };
      if (terms.shareProfile?.kind !== "Cip113Programmable") return null;
      return terms.shareProfile.protocol?.programmableLogicBase?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  }

  private async pickPrimaryCustodyAsset(
    vaultId: Hash28,
    role: "vault_custody" | "request_escrow" | "claim_escrow",
    assets: ReadonlyMap<string, bigint>,
  ): Promise<{ readonly policy: Hash28; readonly name: HexString; readonly quantity: bigint }> {
    const v = await this.db.queryOne<
      Pick<VaultRow, "underlying_policy" | "underlying_name" | "share_asset_policy" | "share_asset_name">
    >(
      "SELECT underlying_policy, underlying_name, share_asset_policy, share_asset_name FROM vaults WHERE vault_id = ?",
      [vaultId],
    );

    if (v?.underlying_policy && v.underlying_name !== null) {
      const uk = assetKey(v.underlying_policy, v.underlying_name);
      const uq = assets.get(uk);
      if (uq !== undefined && uq > 0n) {
        return { policy: v.underlying_policy, name: v.underlying_name, quantity: uq };
      }
    }
    if (v) {
      const sk = assetKey(v.share_asset_policy, v.share_asset_name);
      const sq = assets.get(sk);
      if (sq !== undefined && sq > 0n) {
        return { policy: v.share_asset_policy, name: v.share_asset_name, quantity: sq };
      }
    }
    for (const [k, qty] of assets.entries()) {
      const dot = k.indexOf(".");
      if (dot === 56 && qty > 0n) {
        return { policy: k.slice(0, 56), name: k.slice(57), quantity: qty };
      }
    }
    if (role === "vault_custody" && v && v.underlying_policy !== null) {
      return {
        policy: v.underlying_policy,
        name: v.underlying_name ?? "",
        quantity: 0n,
      };
    }
    return { policy: "00".repeat(28), name: "", quantity: 0n };
  }

  private async verifyRequestValueValid(
    vault: VaultRow,
    out: ParsedOutput,
    reqRecovery: RecoveryHeader,
    kind: "deposit" | "redeem",
    offered: bigint,
    carryLovelace: bigint,
    settlerFee: bigint,
    pairedEscrow: IndexedRequestEscrow | null,
    hasDuplicatePairedEscrow: boolean,
  ): Promise<boolean> {
    const minAda = carryLovelace + settlerFee;
    const isCip113Offered =
      (kind === "deposit" && vault.underlying_cip113_json !== null) ||
      (kind === "redeem" && vault.share_profile_kind === "cip113_programmable");

    if (isCip113Offered) {
      if (hasDuplicatePairedEscrow || pairedEscrow === null) return false;
      if (out.lovelace !== minAda || out.assets.size !== 0) return false;

      const expectedPolicy =
        kind === "deposit" ? vault.underlying_policy : vault.share_asset_policy;
      const expectedName =
        kind === "deposit" ? vault.underlying_name : vault.share_asset_name;
      const expectedPlBase = await this.getExpectedCip113PlBaseForOffer(vault, kind);
      if (expectedPolicy === null || expectedName === null || expectedPlBase === null) {
        return false;
      }

      if (out.address.paymentCredential.type !== "Script") return false;
      const reqGuardHash = out.address.paymentCredential.hash;

      if (!hexEq(pairedEscrow.row.programmable_logic_base, expectedPlBase)) return false;
      if (!hexEq(pairedEscrow.row.stake_script_hash, reqGuardHash)) return false;

      // Exact single non-ADA asset on escrow UTxO must equal offered quantity
      const expectedKey = assetKey(expectedPolicy, expectedName);
      if (pairedEscrow.assets.size !== 1 || pairedEscrow.assets.get(expectedKey) !== offered) {
        return false;
      }

      // Exact RequestEscrowDatum.recovery must match RequestDatum.recovery
      const escRec = pairedEscrow.recovery;
      if (!hexEq(escRec.vaultId, reqRecovery.vaultId)) return false;
      if (escRec.deadlinePosixMs !== reqRecovery.deadlinePosixMs) return false;
      try {
        if (serializeRoleAuth(escRec.controller) !== serializeRoleAuth(reqRecovery.controller)) {
          return false;
        }
        if (
          encodeAddressBech32(this.networkId, escRec.refundAddress) !==
          encodeAddressBech32(this.networkId, reqRecovery.refundAddress)
        ) {
          return false;
        }
      } catch {
        return false;
      }
      return true;
    }

    // Non-CIP-113 offered asset: exact lovelace + exact offered asset + zero foreign tokens
    if (kind === "deposit") {
      if (vault.underlying_policy === null) {
        return out.lovelace === offered + minAda && out.assets.size === 0;
      }
      const held = out.assets.get(assetKey(vault.underlying_policy, vault.underlying_name ?? "")) ?? 0n;
      return out.lovelace === minAda && out.assets.size === 1 && held === offered;
    }

    const heldShares =
      out.assets.get(assetKey(vault.share_asset_policy, vault.share_asset_name)) ?? 0n;
    return out.lovelace === minAda && out.assets.size === 1 && heldShares === offered;
  }

  private async adjustShareHolderBalance(
    blockSlot: number,
    blockHash: Hash32,
    vaultId: Hash28,
    holderCredential: string,
    delta: bigint,
  ): Promise<void> {
    const existing = await this.db.queryOne<Pick<ShareHolderRow, "balance">>(
      "SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?",
      [vaultId, holderCredential],
    );

    const prev = existing ? BigInt(existing.balance) : 0n;
    const next = prev + delta;

    if (next <= 0n) {
      if (existing) {
        await this.db.loggedDelete(blockSlot, blockHash, "share_holders", {
          vault_id: vaultId,
          holder_credential: holderCredential,
        });
      }
      return;
    }

    await this.db.loggedUpsert(
      blockSlot,
      blockHash,
      "share_holders",
      { vault_id: vaultId, holder_credential: holderCredential },
      {
        vault_id: vaultId,
        holder_credential: holderCredential,
        balance: next.toString(),
        updated_slot: blockSlot,
      },
    );
  }
}
