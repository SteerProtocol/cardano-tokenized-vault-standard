// Single-Pass CVS-WIRE-3 Block Ingestor & Off-Chain NAV Snapshot Ingestion (CVS-ECOSYSTEM §6.1–§6.2)
// Strictly scope-filtered: NEVER stores unrelated chain UTxOs, NEVER clones state per block.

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
  hexEq,
  refNftNameOf,
  shareAssetOf,
  type CardanoNetworkId,
  type SlotConfig,
} from "@cvs/tx";
import type { CvsIndexerDb, HistoricalGuardsIndex, RollbackResult } from "./db.ts";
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
  readonly db: CvsIndexerDb;
  readonly networkId?: CardanoNetworkId;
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
  readonly rollbackWindowDepth?: number;
  readonly referenceScripts?: Readonly<Record<string, string | null>>;
  /** Optional extra CIP-113 programmable_logic_base hashes for Tier-1 receipt token custody per vault. */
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

// ----------------------------------------------------------------------------
// CvsBlockIngestor
// ----------------------------------------------------------------------------

export class CvsBlockIngestor {
  readonly db: CvsIndexerDb;
  readonly networkId: CardanoNetworkId;
  readonly networkMagic: number;
  readonly slotConfig: SlotConfig;
  readonly maxReadyLagSlots: number;
  readonly rollbackWindowDepth: number;
  readonly referenceScripts: Readonly<Record<string, string | null>>;

  private readonly configuredFactories: ReadonlySet<Hash28>;
  private readonly configuredVaults: ReadonlySet<Hash28>;
  private readonly registryGuards: readonly Hash28[];
  private readonly extraReceiptPlBasesByVault: Readonly<Record<Hash28, readonly Hash28[]>>;
  private readonly trackAllFactories: boolean;
  private readonly trackAllVaults: boolean;

  private trackedFactories = new Set<Hash28>();
  private trackedVaults = new Set<Hash28>();
  private historicalGuards!: HistoricalGuardsIndex;
  private shareAssetIndex = new Map<string, ShareAssetTrackInfo[]>();
  private valuationValidatorToVaults = new Map<Hash28, Set<Hash28>>();
  private activeNavDepUtxos = new Set<string>();
  private observedChainTip: ChainTip | null = null;

  constructor(opts: CvsBlockIngestorOptions) {
    this.db = opts.db;
    this.networkId = opts.networkId ?? 0;
    this.networkMagic = opts.networkMagic ?? (this.networkId === 1 ? 764824073 : 1);
    this.slotConfig =
      opts.slotConfig ??
      (this.networkId === 1 ? CARDANO_SLOT_CONFIGS.mainnet : CARDANO_SLOT_CONFIGS.preprod);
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
    this.maxReadyLagSlots = opts.maxReadyLagSlots ?? 60;
    this.rollbackWindowDepth = opts.rollbackWindowDepth ?? 2160;
    this.referenceScripts = opts.referenceScripts ?? {};

    this.rebuildCachesFromDb();
  }

  /** Rebuild all in-memory scope sets & `historicalGuards` strictly from SQLite tables. */
  rebuildCachesFromDb(): void {
    this.trackedFactories = new Set<Hash28>(this.configuredFactories);
    const regRows = this.db.sqlite
      .prepare("SELECT factory_policy FROM factory_registries")
      .all() as { factory_policy: Hash28 }[];
    for (const r of regRows) {
      this.trackedFactories.add(r.factory_policy.toLowerCase());
    }

    this.trackedVaults = new Set<Hash28>(this.configuredVaults);
    this.shareAssetIndex = new Map<string, ShareAssetTrackInfo[]>();
    this.valuationValidatorToVaults = new Map<Hash28, Set<Hash28>>();

    const vaultRows = this.db.sqlite.prepare("SELECT * FROM vaults").all() as unknown as VaultRow[];
    const currentConfigs = this.db.sqlite
      .prepare("SELECT vault_id, terms_json FROM vault_configs WHERE is_current = 1")
      .all() as { vault_id: Hash28; terms_json: string }[];
    const termsByVault = new Map<Hash28, Record<string, unknown>>();
    for (const cfg of currentConfigs) {
      termsByVault.set(cfg.vault_id.toLowerCase(), JSON.parse(cfg.terms_json) as Record<string, unknown>);
    }

    for (const v of vaultRows) {
      const vid = v.vault_id.toLowerCase();
      this.trackedVaults.add(vid);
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
          let set = this.valuationValidatorToVaults.get(vv);
          if (!set) {
            set = new Set<Hash28>();
            this.valuationValidatorToVaults.set(vv, set);
          }
          set.add(vid);
        }
      }
      const sKey = assetKey(v.share_asset_policy, v.share_asset_name);
      let list = this.shareAssetIndex.get(sKey);
      if (!list) {
        list = [];
        this.shareAssetIndex.set(sKey, list);
      }
      list.push({
        vaultId: vid,
        shareProfileKind: v.share_profile_kind,
        sharePolicy: v.share_asset_policy.toLowerCase(),
        shareAssetName: v.share_asset_name.toLowerCase(),
        plBase,
      });
    }

    this.historicalGuards = this.db.deriveHistoricalGuards(
      this.registryGuards,
      this.extraReceiptPlBasesByVault,
    );

    this.activeNavDepUtxos = new Set<string>();
    const activeDepRows = this.db.sqlite
      .prepare(
        `SELECT DISTINCT d.utxo_ref
         FROM nav_snapshot_deps d
         INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
         WHERE s.invalidated_slot IS NULL`,
      )
      .all() as { utxo_ref: string }[];
    for (const dep of activeDepRows) {
      this.activeNavDepUtxos.add(dep.utxo_ref.toLowerCase());
    }
  }

  getActiveNavDepUtxos(): ReadonlySet<string> {
    return this.activeNavDepUtxos;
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

  getChainTip(): ChainTip {
    if (this.observedChainTip !== null) {
      return this.observedChainTip;
    }
    const cursor = this.db.getLatestCursor();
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
   * Apply an entire Cardano block inside ONE atomic SQLite transaction (`BEGIN IMMEDIATE ... COMMIT`).
   */
  applyBlock(block: ChainBlock): void {
    const blockHash = block.blockHash.toLowerCase();
    const latest = this.db.getLatestCursor();
    if (latest !== null && block.slot <= latest.slot) {
      throw new Error(
        `Non-monotonic block slot ${block.slot}: must be strictly greater than latest indexed slot ${latest.slot}`,
      );
    }

    try {
      this.db.transaction(() => {
        this.db.upsertBlockCursor(block.slot, blockHash, block.height, false);
        for (const rawTx of block.transactions) {
          const tx = this.expandRawTxIfNeeded(rawTx);
          this.processTransaction(block.slot, blockHash, tx);
        }
      });
    } catch (err) {
      this.rebuildCachesFromDb();
      throw err;
    }

    if (this.observedChainTip === null || block.slot >= this.observedChainTip.slot) {
      this.observedChainTip = {
        slot: block.slot,
        blockHash,
        height: block.height,
      };
    }
  }

  /**
   * Atomically roll back to `targetSlot`, prune post-reorg `nav_snapshots`, and rebuild `historicalGuards`.
   */
  rollbackToSlot(targetSlot: number): RollbackResult {
    const result = this.db.rollbackToSlot(targetSlot);
    this.rebuildCachesFromDb();
    const latest = this.db.getLatestCursor();
    if (latest) {
      this.observedChainTip = {
        slot: latest.slot,
        blockHash: latest.block_hash,
        height: latest.block_height,
      };
    } else {
      this.observedChainTip = null;
    }
    return result;
  }

  /**
   * Ingest an off-chain or on-chain NAV snapshot (Mode 1 `onchain_valuation`, Mode 2 `pull_oracle`,
   * or Mode 3 `epoch_attested`), atomically persisting any external UTxO dependencies in
   * `nav_snapshot_deps` and registering them in `activeNavDepUtxos`.
   * For Mode 2 & Mode 3, stores raw external-only `PortfolioNAV` claim values so read endpoints
   * dynamically compose `live_idle_assets + claim.net_equity` (CVS-ECOSYSTEM §6.2 & §6.3.2).
   * Automatically pruned whenever `rollbackToSlot(targetSlot)` runs with `as_of_slot > targetSlot`.
   */
  ingestNavSnapshot(input: IngestNavSnapshotInput): number {
    return this.insertNavSnapshotRow(input, false).id;
  }

  /**
   * Idempotent NAV snapshot ingestion used by `POST /v1/internal/nav-snapshots`.
   * Replays with identical `(vaultId, basisKind, basisKey, envelopeCbor)` return
   * `{ deduplicated: true }` while atomically merging any newly supplied `dependsOnUtxos`.
   */
  ingestNavSnapshotIdempotent(input: IngestNavSnapshotInput): IngestNavSnapshotResult {
    return this.insertNavSnapshotRow(input, true);
  }

  private findMaxSpentDepSlot(depRefs: readonly string[]): number | null {
    if (depRefs.length === 0) return null;
    let maxSlot: number | null = null;
    const consider = (slot: number | null | undefined): void => {
      if (typeof slot === "number" && Number.isSafeInteger(slot)) {
        if (maxSlot === null || slot > maxSlot) {
          maxSlot = slot;
        }
      }
    };
    const spentDepStmt = this.db.sqlite.prepare(
      "SELECT spent_slot FROM spent_nav_dep_utxos WHERE utxo_ref = ?",
    );
    const custodyStmt = this.db.sqlite.prepare(
      "SELECT spent_slot FROM cip113_custody_utxos WHERE utxo_ref = ? AND spent_slot IS NOT NULL",
    );
    const shareStmt = this.db.sqlite.prepare(
      "SELECT MAX(spent_slot) AS spent_slot FROM share_utxos WHERE utxo_ref = ? AND spent_slot IS NOT NULL",
    );
    const reqStmt = this.db.sqlite.prepare(
      "SELECT resolved_slot AS spent_slot FROM requests WHERE request_ref = ? AND status != 'open' AND resolved_slot IS NOT NULL",
    );
    const claimStmt = this.db.sqlite.prepare(
      "SELECT delivered_slot AS spent_slot FROM claims WHERE claim_ref = ? AND status != 'unclaimed' AND delivered_slot IS NOT NULL",
    );
    const posSlotStmt = this.db.sqlite.prepare(
      "SELECT closed_slot AS spent_slot FROM position_slots WHERE slot_utxo_ref = ? AND status = 'closed' AND closed_slot IS NOT NULL",
    );

    for (const ref of depRefs) {
      consider((spentDepStmt.get(ref) as { spent_slot?: number } | undefined)?.spent_slot);
      consider((custodyStmt.get(ref) as { spent_slot?: number } | undefined)?.spent_slot);
      consider((shareStmt.get(ref) as { spent_slot?: number | null } | undefined)?.spent_slot);
      consider((reqStmt.get(ref) as { spent_slot?: number } | undefined)?.spent_slot);
      consider((claimStmt.get(ref) as { spent_slot?: number } | undefined)?.spent_slot);
      consider((posSlotStmt.get(ref) as { spent_slot?: number } | undefined)?.spent_slot);
    }
    return maxSlot;
  }

  private getBlockHashForSlot(slot: number): Hash32 {
    const row = this.db.sqlite
      .prepare("SELECT block_hash FROM block_cursors WHERE slot = ?")
      .get(slot) as { block_hash: Hash32 } | undefined;
    return row?.block_hash ?? "00".repeat(32);
  }

  private pruneInactiveNavDepUtxos(candidateRefs: Iterable<string>): void {
    const stillActiveStmt = this.db.sqlite.prepare(
      `SELECT 1 AS ok
       FROM nav_snapshot_deps d
       INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
       WHERE d.utxo_ref = ? AND s.invalidated_slot IS NULL
       LIMIT 1`,
    );
    for (const ref of candidateRefs) {
      const row = stillActiveStmt.get(ref) as { ok?: number } | undefined;
      if (!row) {
        this.activeNavDepUtxos.delete(ref);
      }
    }
  }

  private insertNavSnapshotRow(
    input: IngestNavSnapshotInput,
    deduplicate: boolean,
  ): IngestNavSnapshotResult {
    const vid = input.vaultId.toLowerCase();
    const normalizedDeps = normalizeDepUtxos(input.dependsOnUtxos);
    const normalizedEnvelope = input.envelopeCbor ? input.envelopeCbor.toLowerCase() : null;

    return this.db.transaction(() => {
      if (deduplicate && normalizedEnvelope !== null) {
        const existing = this.db.sqlite
          .prepare(
            `SELECT id, as_of_slot, invalidated_slot, created_at
             FROM nav_snapshots
             WHERE vault_id = ? AND basis_kind = ? AND basis_key = ? AND envelope_cbor = ?
             ORDER BY id DESC LIMIT 1`,
          )
          .get(vid, input.basisKind, input.basisKey, normalizedEnvelope) as
          | {
              id: number;
              as_of_slot: number;
              invalidated_slot: number | null;
              created_at: string;
            }
          | undefined;

        if (existing) {
          if (normalizedDeps.length > 0) {
            const depStmt = this.db.sqlite.prepare(
              "INSERT OR IGNORE INTO nav_snapshot_deps (snapshot_id, utxo_ref) VALUES (?, ?)",
            );
            for (const depRef of normalizedDeps) {
              depStmt.run(existing.id, depRef);
            }
            if (existing.invalidated_slot === null) {
              const alreadySpentSlot = this.findMaxSpentDepSlot(normalizedDeps);
              if (alreadySpentSlot !== null) {
                this.db.loggedUpdate(
                  alreadySpentSlot,
                  this.getBlockHashForSlot(alreadySpentSlot),
                  "nav_snapshots",
                  { id: existing.id },
                  { invalidated_slot: alreadySpentSlot },
                );
                const allExistingDeps = this.db.sqlite
                  .prepare("SELECT utxo_ref FROM nav_snapshot_deps WHERE snapshot_id = ?")
                  .all(existing.id) as { utxo_ref: string }[];
                this.pruneInactiveNavDepUtxos(allExistingDeps.map((d) => d.utxo_ref.toLowerCase()));
              } else {
                for (const depRef of normalizedDeps) {
                  this.activeNavDepUtxos.add(depRef);
                }
              }
            }
          }
          const cntRow = this.db.sqlite
            .prepare("SELECT COUNT(*) AS cnt FROM nav_snapshot_deps WHERE snapshot_id = ?")
            .get(existing.id) as { cnt: number };
          return {
            id: existing.id,
            asOfSlot: existing.as_of_slot,
            deduplicated: true,
            dependsOnUtxosCount: cntRow.cnt,
            createdAt: existing.created_at,
          };
        }
      }

      const state = this.db.sqlite
        .prepare(
          "SELECT idle_assets, economic_supply, slot FROM vault_states WHERE vault_id = ? AND is_current = 1",
        )
        .get(vid) as { idle_assets: string; economic_supply: string; slot: number } | undefined;

      const tipSlot = this.db.getLatestCursor()?.slot ?? 0;
      const effectiveAsOfSlot = Math.max(input.asOfSlot, state?.slot ?? 0, tipSlot);
      const alreadySpentSlot = this.findMaxSpentDepSlot(normalizedDeps);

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
      const info = this.db.sqlite
        .prepare(
          `INSERT INTO nav_snapshots (
             vault_id, basis_kind, basis_key, strategy_nonce, as_of_slot,
             valid_from, valid_to, gross_assets, total_liabilities, net_equity,
             idle_assets, economic_supply, provenance, positions_json, envelope_cbor,
             invalidated_slot, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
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
        );
      const snapshotId = Number(info.lastInsertRowid);

      if (normalizedDeps.length > 0) {
        const depStmt = this.db.sqlite.prepare(
          "INSERT OR IGNORE INTO nav_snapshot_deps (snapshot_id, utxo_ref) VALUES (?, ?)",
        );
        for (const depRef of normalizedDeps) {
          depStmt.run(snapshotId, depRef);
          if (alreadySpentSlot === null) {
            this.activeNavDepUtxos.add(depRef);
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
    try {
      if (typeof out.address === "string") {
        const parsed = parseCardanoAddress(out.address);
        address = parsed.address;
        addressBech32 = parsed.bech32;
      } else {
        address = out.address;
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
      lovelace,
      assets,
      datumBytes,
      datumHex,
      plutusData,
      constrTag,
    };
  }

  private processTransaction(blockSlot: number, blockHash: Hash32, tx: ChainTx): void {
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
    const claimOutputsByIndex = new Map<number, ClaimDatum>();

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
            const existing = this.db.sqlite
              .prepare("SELECT created_slot FROM factory_registries WHERE factory_policy = ?")
              .get(fp) as { created_slot: number } | undefined;
            this.db.loggedUpsert(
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
            this.indexConfigOutput(
              blockSlot,
              blockHash,
              txId,
              out.index,
              cfg,
              out.datumHex,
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
            this.indexStateOutput(blockSlot, blockHash, txId, out.index, st, out.datumHex);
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
          const vRow = this.db.sqlite
            .prepare("SELECT ref_nft_name FROM vaults WHERE vault_id = ?")
            .get(policy) as { ref_nft_name: string | null } | undefined;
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
            const existingMeta = this.db.sqlite
              .prepare("SELECT cip25_fallback_json FROM metadata_cip68 WHERE vault_id = ?")
              .get(policy) as { cip25_fallback_json: string | null } | undefined;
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
            this.db.loggedUpsert(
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
                updated_slot: blockSlot,
              },
            );
            if (vRow.ref_nft_name === null) {
              this.db.loggedUpdate(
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
            this.isAllowedVaultAdapter(vid, adapterHash)
          ) {
            const sid = ps.slotId.toLowerCase();
            const existing = this.db.sqlite
              .prepare("SELECT * FROM position_slots WHERE vault_id = ? AND slot_id = ?")
              .get(vid, sid) as PositionSlotRow | undefined;
            if (!existing || existing.status !== "open" || !hexEq(existing.adapter_hash, adapterHash)) {
              continue;
            }
            const authorizedTransition =
              existing.slot_utxo_ref !== null
                ? inputRefSet.has(existing.slot_utxo_ref)
                : continuingStateVaults.has(vid);
            if (!authorizedTransition) {
              continue;
            }
            recreatedPositionSlots.add(`${vid}:${sid}`);
            const adapterStateCbor = bytesToHex(encodePlutusData(ps.adapterState));
            this.db.loggedUpsert(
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
            claimOutputsByIndex.set(out.index, claim);
          }
        } catch {
          // ignore
        }
      }
    }

    // Close spent position_slots UTxOs that were not recreated
    for (const inRef of inputRefStrs) {
      const psRow = this.db.sqlite
        .prepare("SELECT vault_id, slot_id FROM position_slots WHERE slot_utxo_ref = ? AND status = 'open'")
        .get(inRef) as { vault_id: Hash28; slot_id: Hash32 } | undefined;
      if (psRow && !recreatedPositionSlots.has(`${psRow.vault_id}:${psRow.slot_id}`)) {
        this.db.loggedUpdate(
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
      const cfgRow = this.db.sqlite
        .prepare(
          "SELECT vault_id FROM vault_configs WHERE utxo_tx_id = ? AND utxo_index = ? AND is_current = 1",
        )
        .get(ref.transactionId, ref.outputIndex) as { vault_id: Hash28 } | undefined;
      if (cfgRow) spentConfigVaults.add(cfgRow.vault_id);

      const stRow = this.db.sqlite
        .prepare(
          "SELECT vault_id FROM vault_states WHERE utxo_tx_id = ? AND utxo_index = ? AND is_current = 1",
        )
        .get(ref.transactionId, ref.outputIndex) as { vault_id: Hash28 } | undefined;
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
        this.indexFinalizeClose(blockSlot, blockHash, vid, inputRefSet, mintMap);
      }
    }

    // ------------------------------------------------------------------
    // Pass 4: CIP-113 Companion Custody & Escrow UTxOs (`cip113_custody_utxos`)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      const cust = this.db.sqlite
        .prepare("SELECT utxo_ref FROM cip113_custody_utxos WHERE utxo_ref = ? AND status = 'unspent'")
        .get(inRef) as { utxo_ref: string } | undefined;
      if (cust) {
        this.db.loggedUpdate(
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
          this.isValidVaultCustodyPlBase(stakeHash, plBase)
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
          const pairedClaim = claimOutputsByIndex.get(esc.claimOutputIndex);
          let resolvedVid: Hash28 | null = null;
          if (pairedClaim) {
            resolvedVid = pairedClaim.vaultId.toLowerCase();
          } else {
            const reqRef = formatOutRef(esc.requestRef.transactionId, esc.requestRef.outputIndex);
            const reqRow = this.db.sqlite
              .prepare("SELECT vault_id FROM requests WHERE request_ref = ?")
              .get(reqRef) as { vault_id: Hash28 } | undefined;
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
        const assetEntry = this.pickPrimaryCustodyAsset(vaultId, role, out.assets);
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
        this.db.loggedInsert(blockSlot, blockHash, "cip113_custody_utxos", { ...row });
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
      const reqRow = this.db.sqlite
        .prepare("SELECT request_ref, vault_id FROM requests WHERE request_ref = ? AND status = 'open'")
        .get(inRef) as { request_ref: string; vault_id: Hash28 } | undefined;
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
        this.db.loggedUpdate(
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

      const vaultRow = this.db.sqlite
        .prepare("SELECT * FROM vaults WHERE vault_id = ?")
        .get(vid) as VaultRow | undefined;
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

        valueValid = this.verifyRequestValueValid(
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

      this.db.loggedInsert(blockSlot, blockHash, "requests", {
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
    }

    // ------------------------------------------------------------------
    // Pass 6: Spent Claims & Created Claims (Tag 3)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      const claimRow = this.db.sqlite
        .prepare("SELECT claim_ref FROM claims WHERE claim_ref = ? AND status = 'unclaimed'")
        .get(inRef) as Pick<ClaimRow, "claim_ref"> | undefined;
      if (claimRow) {
        this.db.loggedUpdate(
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

    for (const [outIdx, claim] of claimOutputsByIndex.entries()) {
      const outRef = formatOutRef(txId, outIdx);
      this.db.loggedInsert(blockSlot, blockHash, "claims", {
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
      });
    }

    // ------------------------------------------------------------------
    // Pass 7: Share UTxO & Holder Balance Tracking (`share_utxos` -> `share_holders`)
    // ------------------------------------------------------------------
    for (const inRef of inputRefStrs) {
      const sUtxos = this.db.sqlite
        .prepare("SELECT * FROM share_utxos WHERE utxo_ref = ? AND spent_slot IS NULL")
        .all(inRef) as unknown as ShareUtxoRow[];
      for (const sUtxo of sUtxos) {
        this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "share_utxos",
          { utxo_ref: inRef, vault_id: sUtxo.vault_id },
          { spent_slot: blockSlot },
        );
        this.adjustShareHolderBalance(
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

          this.db.loggedInsert(blockSlot, blockHash, "share_utxos", {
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
          this.adjustShareHolderBalance(blockSlot, blockHash, shareInfo.vaultId, holderCred, qty);
        }
      }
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

          const vaultRow = this.db.sqlite
            .prepare("SELECT status, underlying_policy, underlying_name FROM vaults WHERE vault_id = ?")
            .get(vid) as
            | {
                status: string;
                underlying_policy: Hash28 | null;
                underlying_name: HexString | null;
              }
            | undefined;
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

          const stateRow = this.db.sqlite
            .prepare(
              "SELECT idle_assets, economic_supply, managed_json FROM vault_states WHERE vault_id = ? AND is_current = 1",
            )
            .get(vid) as
            | { idle_assets: string; economic_supply: string; managed_json: string | null }
            | undefined;

          const refStateRow =
            claim.basis.kind === "OnChainSnapshot"
              ? (this.db.sqlite
                  .prepare(
                    "SELECT idle_assets, economic_supply, managed_json FROM vault_states WHERE vault_id = ? AND utxo_tx_id = ? AND utxo_index = ?",
                  )
                  .get(
                    vid,
                    claim.basis.stateRef.transactionId.toLowerCase(),
                    claim.basis.stateRef.outputIndex,
                  ) as
                  | { idle_assets: string; economic_supply: string; managed_json: string | null }
                  | undefined)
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

          this.db.loggedInsert(blockSlot, blockHash, "nav_snapshots", {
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
            envelope_cbor: vr.rawHex,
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
    if (this.activeNavDepUtxos.size > 0 && inputRefStrs.length > 0) {
      const hitRefs: string[] = [];
      for (const inRef of inputRefStrs) {
        if (this.activeNavDepUtxos.has(inRef)) {
          hitRefs.push(inRef);
        }
      }
      if (hitRefs.length > 0) {
        for (const ref of hitRefs) {
          this.db.loggedUpsert(
            blockSlot,
            blockHash,
            "spent_nav_dep_utxos",
            { utxo_ref: ref },
            { utxo_ref: ref, spent_slot: blockSlot },
          );
        }
        const affectedSnapshotIds = new Set<number>();
        const depStmt = this.db.sqlite.prepare(
          `SELECT d.snapshot_id
           FROM nav_snapshot_deps d
           INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
           WHERE d.utxo_ref = ? AND s.invalidated_slot IS NULL`,
        );
        for (const ref of hitRefs) {
          const rows = depStmt.all(ref) as { snapshot_id: number }[];
          for (const row of rows) {
            affectedSnapshotIds.add(row.snapshot_id);
          }
        }
        for (const snapId of affectedSnapshotIds) {
          this.db.loggedUpdate(
            blockSlot,
            blockHash,
            "nav_snapshots",
            { id: snapId },
            { invalidated_slot: blockSlot },
          );
        }
        if (affectedSnapshotIds.size > 0) {
          const candidateRefs = new Set<string>(hitRefs);
          const snapDepsStmt = this.db.sqlite.prepare(
            "SELECT utxo_ref FROM nav_snapshot_deps WHERE snapshot_id = ?",
          );
          for (const snapId of affectedSnapshotIds) {
            const deps = snapDepsStmt.all(snapId) as { utxo_ref: string }[];
            for (const d of deps) {
              candidateRefs.add(d.utxo_ref.toLowerCase());
            }
          }
          this.pruneInactiveNavDepUtxos(candidateRefs);
        }
      }
    }
  }

  private indexConfigOutput(
    blockSlot: number,
    blockHash: Hash32,
    txId: Hash32,
    outIdx: number,
    cfg: ConfigDatum,
    datumHex: HexString,
    templateVersion: number | null,
  ): void {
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

    const existingVault = this.db.sqlite
      .prepare("SELECT vault_id FROM vaults WHERE vault_id = ?")
      .get(vid) as { vault_id: Hash28 } | undefined;

    if (!existingVault) {
      const shareAsset = shareAssetOf(vid, cfg.terms.shareProfile);
      const sharePolicy = shareAsset.kind === "NativeAsset" ? shareAsset.policy.toLowerCase() : vid;
      const shareName = shareAsset.kind === "NativeAsset" ? shareAsset.name.toLowerCase() : "";
      const refNftName =
        cfg.terms.shareProfile.kind === "Cip68Default"
          ? refNftNameOf(cfg.terms.shareProfile).toLowerCase()
          : null;

      this.db.loggedInsert(blockSlot, blockHash, "vaults", {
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

      this.db.loggedInsert(blockSlot, blockHash, "vault_configs", {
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
        is_current: 1,
        slot: blockSlot,
      });

      this.rebuildCachesFromDb();
      return;
    }

    // Existing vault: distinguish in-place ProposeUpdate/CancelUpdate vs ExecuteUpdate
    const existingCfg = this.db.sqlite
      .prepare("SELECT config_version FROM vault_configs WHERE vault_id = ? AND config_version = ?")
      .get(vid, cfgVer) as Pick<VaultConfigRow, "config_version"> | undefined;

    if (existingCfg) {
      // In-place UPDATE (ProposeUpdate / CancelUpdate) — full prev_row_json logged!
      this.db.loggedUpdate(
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
          is_current: 1,
          slot: blockSlot,
        },
      );
      this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vaults",
        { vault_id: vid },
        { updated_slot: blockSlot },
      );
    } else {
      // New config_version (ExecuteUpdate)
      const prevCurrent = this.db.sqlite
        .prepare("SELECT config_version FROM vault_configs WHERE vault_id = ? AND is_current = 1")
        .get(vid) as Pick<VaultConfigRow, "config_version"> | undefined;
      if (prevCurrent) {
        this.db.loggedUpdate(
          blockSlot,
          blockHash,
          "vault_configs",
          { vault_id: vid, config_version: prevCurrent.config_version },
          { is_current: 0 },
        );
      }
      this.db.loggedInsert(blockSlot, blockHash, "vault_configs", {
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
        is_current: 1,
        slot: blockSlot,
      });
      this.db.loggedUpdate(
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
      this.rebuildCachesFromDb();
    }
  }

  private indexStateOutput(
    blockSlot: number,
    blockHash: Hash32,
    txId: Hash32,
    outIdx: number,
    st: StateDatum,
    datumHex: HexString,
  ): void {
    const vid = st.vaultId.toLowerCase();
    const seq = st.sequence.toString();

    const prevCurrent = this.db.sqlite
      .prepare("SELECT sequence FROM vault_states WHERE vault_id = ? AND is_current = 1")
      .get(vid) as Pick<VaultStateRow, "sequence"> | undefined;
    if (prevCurrent && prevCurrent.sequence !== seq) {
      this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_states",
        { vault_id: vid, sequence: prevCurrent.sequence },
        { is_current: 0 },
      );
    }

    this.db.loggedUpsert(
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
        is_current: 1,
        slot: blockSlot,
      },
    );

    this.db.loggedUpdate(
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
        const existing = this.db.sqlite
          .prepare("SELECT * FROM position_slots WHERE vault_id = ? AND slot_id = ?")
          .get(vid, sid) as PositionSlotRow | undefined;
        this.db.loggedUpsert(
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
            slot_utxo_ref: existing?.slot_utxo_ref ?? null,
            adapter_state_cbor: existing?.adapter_state_cbor ?? null,
            status: "open",
            opened_slot: existing?.opened_slot ?? blockSlot,
            closed_slot: null,
          },
        );
      }
      const openRows = this.db.sqlite
        .prepare("SELECT slot_id FROM position_slots WHERE vault_id = ? AND status = 'open'")
        .all(vid) as { slot_id: Hash32 }[];
      for (const row of openRows) {
        if (!activeIds.has(row.slot_id)) {
          this.db.loggedUpdate(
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

  private indexFinalizeClose(
    blockSlot: number,
    blockHash: Hash32,
    vaultId: Hash28,
    inputRefSet: ReadonlySet<string>,
    mintMap: ReadonlyMap<string, bigint>,
  ): void {
    const vault = this.db.sqlite
      .prepare("SELECT status, ref_nft_name FROM vaults WHERE vault_id = ?")
      .get(vaultId) as { status: string; ref_nft_name: HexString | null } | undefined;
    if (!vault || vault.status === "closed") return;

    this.db.loggedUpdate(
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

    const curCfg = this.db.sqlite
      .prepare("SELECT config_version FROM vault_configs WHERE vault_id = ? AND is_current = 1")
      .get(vaultId) as { config_version: number } | undefined;
    if (curCfg) {
      this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_configs",
        { vault_id: vaultId, config_version: curCfg.config_version },
        { is_current: 0 },
      );
    }

    const curSt = this.db.sqlite
      .prepare("SELECT sequence FROM vault_states WHERE vault_id = ? AND is_current = 1")
      .get(vaultId) as { sequence: string } | undefined;
    if (curSt) {
      this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "vault_states",
        { vault_id: vaultId, sequence: curSt.sequence },
        { is_current: 0 },
      );
    }

    const meta = this.db.sqlite
      .prepare("SELECT vault_id, ref_utxo_ref, status FROM metadata_cip68 WHERE vault_id = ?")
      .get(vaultId) as Pick<MetadataCip68Row, "vault_id" | "ref_utxo_ref" | "status"> | undefined;
    const refNftBurned =
      (meta !== undefined && inputRefSet.has(meta.ref_utxo_ref)) ||
      (vault.ref_nft_name !== null && mintMap.get(assetKey(vaultId, vault.ref_nft_name)) === -1n);
    if (meta && meta.status !== "burned" && refNftBurned) {
      this.db.loggedUpdate(
        blockSlot,
        blockHash,
        "metadata_cip68",
        { vault_id: vaultId },
        { status: "burned", updated_slot: blockSlot },
      );
    }

    this.rebuildCachesFromDb();
  }

  private isAllowedVaultAdapter(vaultId: Hash28, adapterHash: Hash28): boolean {
    const cfgRow = this.db.sqlite
      .prepare("SELECT terms_json FROM vault_configs WHERE vault_id = ? AND is_current = 1")
      .get(vaultId) as { terms_json: string } | undefined;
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

  private isValidVaultCustodyPlBase(vaultId: Hash28, plBase: Hash28): boolean {
    const vRow = this.db.sqlite
      .prepare("SELECT underlying_cip113_json FROM vaults WHERE vault_id = ?")
      .get(vaultId) as { underlying_cip113_json: string | null } | undefined;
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

  private getExpectedCip113PlBaseForOffer(
    vault: VaultRow,
    kind: "deposit" | "redeem",
  ): Hash28 | null {
    if (kind === "deposit") {
      if (!vault.underlying_cip113_json) return null;
      try {
        const ref = JSON.parse(vault.underlying_cip113_json) as { programmableLogicBase?: string };
        return ref.programmableLogicBase?.toLowerCase() ?? null;
      } catch {
        return null;
      }
    }
    const cfgRow = this.db.sqlite
      .prepare("SELECT terms_json FROM vault_configs WHERE vault_id = ? AND is_current = 1")
      .get(vault.vault_id) as { terms_json: string } | undefined;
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

  private pickPrimaryCustodyAsset(
    vaultId: Hash28,
    role: "vault_custody" | "request_escrow" | "claim_escrow",
    assets: ReadonlyMap<string, bigint>,
  ): { readonly policy: Hash28; readonly name: HexString; readonly quantity: bigint } {
    const v = this.db.sqlite
      .prepare("SELECT underlying_policy, underlying_name, share_asset_policy, share_asset_name FROM vaults WHERE vault_id = ?")
      .get(vaultId) as
      | Pick<VaultRow, "underlying_policy" | "underlying_name" | "share_asset_policy" | "share_asset_name">
      | undefined;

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

  private verifyRequestValueValid(
    vault: VaultRow,
    out: ParsedOutput,
    reqRecovery: RecoveryHeader,
    kind: "deposit" | "redeem",
    offered: bigint,
    carryLovelace: bigint,
    settlerFee: bigint,
    pairedEscrow: IndexedRequestEscrow | null,
    hasDuplicatePairedEscrow: boolean,
  ): boolean {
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
      const expectedPlBase = this.getExpectedCip113PlBaseForOffer(vault, kind);
      if (expectedPolicy === null || expectedName === null || expectedPlBase === null) {
        return false;
      }

      if (out.address.paymentCredential.type !== "Script") return false;
      const reqGuardHash = out.address.paymentCredential.hash;

      if (!hexEq(pairedEscrow.row.programmable_logic_base, expectedPlBase)) return false;
      if (!hexEq(pairedEscrow.row.stake_script_hash, reqGuardHash)) return false;

      // Exact single non-ADA asset on escrow UTxO == offered (batch_logic.ak:542)
      const expectedKey = assetKey(expectedPolicy, expectedName);
      if (pairedEscrow.assets.size !== 1 || pairedEscrow.assets.get(expectedKey) !== offered) {
        return false;
      }

      // Exact RequestEscrowDatum.recovery == RequestDatum.recovery (batch_logic.ak:531)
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

    // Branch A (non-CIP-113 offered): exact lovelace + exact offered asset + zero foreign tokens (batch_logic.ak:508-513)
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

  private adjustShareHolderBalance(
    blockSlot: number,
    blockHash: Hash32,
    vaultId: Hash28,
    holderCredential: string,
    delta: bigint,
  ): void {
    const existing = this.db.sqlite
      .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
      .get(vaultId, holderCredential) as Pick<ShareHolderRow, "balance"> | undefined;

    const prev = existing ? BigInt(existing.balance) : 0n;
    const next = prev + delta;

    if (next <= 0n) {
      if (existing) {
        this.db.loggedDelete(blockSlot, blockHash, "share_holders", {
          vault_id: vaultId,
          holder_credential: holderCredential,
        });
      }
      return;
    }

    this.db.loggedUpsert(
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
