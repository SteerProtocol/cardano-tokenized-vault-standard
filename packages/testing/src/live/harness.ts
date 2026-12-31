// Shared Live Cardano Preview Integration Test Harness (`@cvs/testing/live`).
// Opt-in only (`LIVE_PREVIEW_E2E=1`): never runs in offline CI (`npm test`).
// Centralizes `.env` loading, Kupo/Ogmios/Indexer synchronization, live Blaze wallets,
// strict 1-for-1 on-chain vs. `cvs-indexer` reconciliation, and ephemeral vault cleanup.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { Blaze, Core, Kupmios } from "@blaze-cardano/sdk";
import { CvsClient, type ClaimDto, type RequestDto, type VaultReadResponse } from "@cvs/client";
import {
  TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX,
  bech32Encode,
  decodePlutusData,
  hexToBytes,
  owedFeesOf,
  quoteRedeem,
  utf8ToBytes,
  type Address,
  type ConfigDatum,
  type EpochPhase,
  type Hash28,
  type HexString,
  type StateDatum,
} from "@cvs/core";
import {
  CvsDeployer,
  computeBlueprintHash,
  createOgmiosKupmiosBridge,
  extractBlueprintCompilerVersion,
  loadManifest,
  toGlobalReferenceScripts,
  type DeploymentManifestV1,
} from "@cvs/deploy";
import {
  buildWalletFromConfig,
  createLiveKeeperAdapter,
  parseKeeperCliConfig,
  withTimeout,
  type KeeperCliConfig,
  type LiveKeeperAdapterHandle,
} from "@cvs/keeper";
import {
  decodeConfigDatum,
  decodeStateDatum,
  loadCvsBlueprint,
  type CvsBlueprintIndex,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  assetKey,
  buildConfigRefFromRead,
  buildConfigUtxoFromRead,
  buildFinalizeCloseTx,
  buildSetHealthTx,
  buildStateUtxoFromRead,
  buildSyncTx,
  decodeConfigFromRead,
  decodeStateFromRead,
  encodeCardanoAddressHex,
  refNftNameOf,
  resolveGlobalRefsFromRead,
  shareAssetOf,
  slotToPosixMs,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type ExUnits,
  type GlobalReferenceScripts,
  type TxPlan,
  type Utxo,
  type ValuationTxInput,
  type Value,
  type WalletVerificationContext,
} from "@cvs/tx";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HARNESS_DIR, "../../../..");

/**
 * Opt-in local-harness default for the `cvs-indexer` HTTP endpoint used only when
 * `opts.indexerUrl`, `CVS_INDEXER_URL`, and `INDEXER_URL` are not configured.
 */
const DEFAULT_LOCAL_INDEXER_URL = "http://127.0.0.1:18080";

/**
 * Opt-in local-harness default for the `cvs-keeper` Prometheus metrics endpoint used only when
 * `CVS_KEEPER_METRICS_URL` is not configured.
 */
const DEFAULT_LOCAL_KEEPER_METRICS_URL = "http://127.0.0.1:18082/metrics";

/**
 * Opt-in Preview/Demeter Kupo API-key header forwarded by the local live harness when
 * `KUPO_API_KEY` is provided in `.env` or `process.env`.
 */
const DEFAULT_KUPO_API_KEY_HEADER = "dmtr-api-key";

/**
 * Ephemeral per-process fallback HMAC secret for local-harness NAV ingestion tests when neither
 * `INTERNAL_NAV_HMAC_SECRET` nor `CVS_INTERNAL_NAV_HMAC_SECRET` is explicitly configured.
 */
const EPHEMERAL_FALLBACK_HMAC_SECRET = randomBytes(32).toString("hex");

export function isLivePreviewEnabled(): boolean {
  return process.env["LIVE_PREVIEW_E2E"] === "1";
}

export interface LivePreviewOptions {
  readonly includeStranger?: boolean;
  readonly envFilePath?: string;
  readonly manifestPath?: string;
  readonly blueprintPath?: string;
  readonly indexerUrl?: string;
}

export interface LivePreviewContext {
  readonly env: Readonly<Record<string, string>>;
  /** Resolved `cvs-indexer` base URL (defaults to local-harness `http://127.0.0.1:18080`). */
  readonly indexerUrl: string;
  /** Resolved `cvs-keeper` metrics URL (defaults to local-harness `http://127.0.0.1:18082/metrics`). */
  readonly keeperMetricsUrl: string;
  readonly kupoUrl: string;
  /** Optional Kupo auth headers (populates Preview/Demeter `dmtr-api-key` when `KUPO_API_KEY` is set). */
  readonly kupoHeaders: Readonly<Record<string, string>>;
  readonly ogmiosUrl: string;
  /** Resolved HMAC secret for internal NAV ingestion (env override or ephemeral per-process random hex). */
  readonly hmacSecret: string;
  readonly blueprint: CvsBlueprintIndex;
  readonly blueprintHash: string;
  readonly compilerVersion: string;
  readonly previewManifest: DeploymentManifestV1;
  readonly baseGlobalRefs: GlobalReferenceScripts;
  readonly client: CvsClient;
  readonly operator: LiveKeeperAdapterHandle;
  readonly operatorKeeperConfig: KeeperCliConfig;
  readonly operatorAddrBech32: string;
  readonly stranger?: LiveKeeperAdapterHandle;
  readonly strangerAddrBech32?: string;
  readonly tmpDir: string;
  createDeployer(scratchManifestName?: string): CvsDeployer;
  mergedGlobalRefs(
    readRes: VaultReadResponse,
    extra?: Partial<GlobalReferenceScripts>,
  ): GlobalReferenceScripts;
  cleanup(): Promise<void>;
}

export interface ConfirmedTxSummary {
  readonly txHash: string;
  readonly slot: number;
  readonly txBytes: number;
  readonly mem: bigint;
  readonly steps: bigint;
  readonly feeLovelace: bigint;
}

export interface WorkerOutcomeLike {
  readonly kind: string;
  readonly txHash?: string;
  readonly action?: string;
  readonly itemCount?: number;
  readonly reason?: string;
  readonly error?: string;
}

export interface WorkerConfirmedSummary {
  readonly txHash: string;
  readonly slot: number;
  readonly action?: string;
  readonly itemCount?: number;
}

export interface KupoMatchDto {
  readonly transaction_id: string;
  readonly output_index: number;
  readonly address: string;
  readonly value: {
    readonly coins: number | string;
    readonly assets?: Readonly<Record<string, number | string>>;
  };
  readonly datum_hash?: string | null;
  readonly created_at: {
    readonly slot_no: number;
    readonly header_hash: string;
  };
}

export interface ReconcileExpected {
  readonly sequence?: bigint;
  readonly configVersion?: bigint;
  readonly healthKind?: StateDatum["health"]["kind"];
  readonly pauseFlags?: number;
  readonly idleAssets?: bigint;
  readonly supply?: bigint;
  readonly exitBps?: bigint;
  readonly owedFees?: bigint;
  readonly owedFeesGtZero?: boolean;
  readonly openSlots?: number;
  readonly epochPhase?: EpochPhase;
  readonly epochId?: bigint;
  readonly openRequests?: number;
  readonly unclaimedClaims?: number;
  readonly operatorShares?: bigint;
  readonly operatorUnderlying?: bigint;
}

export interface ReconciledVaultSnapshot {
  readonly onChainState: StateDatum;
  readonly onChainConfig: ConfigDatum;
  readonly readRes: VaultReadResponse;
  readonly operatorShares: bigint;
  readonly operatorLovelace: bigint;
  readonly operatorUnderlying: bigint;
  readonly openReqs: readonly RequestDto[];
  readonly openClaims: readonly ClaimDto[];
}

function addressToTestnetBech32(addr: Address): string {
  const addrHex = encodeCardanoAddressHex(0, addr);
  return bech32Encode("addr_test", hexToBytes(addrHex));
}

function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return "";
}

export function normalizeKupoAssetKey(rawKey: string): string {
  const lower = rawKey.toLowerCase();
  return lower.includes(".") ? lower : `${lower}.`;
}

export function kupoAssetQty(
  assets: Readonly<Record<string, number | string>> | undefined,
  policy: Hash28,
  name: HexString,
): bigint {
  if (!assets) return 0n;
  const p = policy.toLowerCase();
  const n = name.toLowerCase();
  const dotKey = `${p}.${n}`;
  if (assets[dotKey] !== undefined) return BigInt(assets[dotKey]!);
  if (n.length === 0 && assets[p] !== undefined) return BigInt(assets[p]!);
  for (const [k, v] of Object.entries(assets)) {
    const norm = normalizeKupoAssetKey(k);
    if (norm === dotKey) return BigInt(v);
  }
  return 0n;
}

/**
 * Load configuration, wallets, and protocol artifacts for opt-in Live Preview integration tests.
 *
 * Local-harness / Preview defaults applied only when env vars are omitted:
 * - `indexerUrl`: `http://127.0.0.1:18080`
 * - `keeperMetricsUrl`: `http://127.0.0.1:18082/metrics`
 * - `kupoHeaders`: `{ "dmtr-api-key": KUPO_API_KEY }` when `KUPO_API_KEY` is present
 * - `hmacSecret`: ephemeral per-process 32-byte random hex secret
 */
export async function loadLivePreviewContext(
  opts: LivePreviewOptions = {},
): Promise<LivePreviewContext> {
  const envFilePath = opts.envFilePath ?? join(REPO_ROOT, ".env");
  const parsedFileEnv: Record<string, string> = existsSync(envFilePath)
    ? (parseEnv(readFileSync(envFilePath, "utf8")) as Record<string, string>)
    : {};
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsedFileEnv)) {
    if (typeof v === "string") mergedEnv[k] = v;
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") mergedEnv[k] = v;
  }

  const kupoUrl = firstNonEmpty(mergedEnv["KUPO_URL"]).replace(/\/+$/, "");
  const ogmiosUrl = firstNonEmpty(mergedEnv["OGMIOS_URL"]);
  const seedPhrase = firstNonEmpty(mergedEnv["KEEPER_SEED_PHRASE"], mergedEnv["DEPLOYER_SEED_PHRASE"]);
  if (!kupoUrl || !ogmiosUrl || !seedPhrase) {
    throw new Error(
      `Live Preview tests require KUPO_URL, OGMIOS_URL, and DEPLOYER_SEED_PHRASE (or KEEPER_SEED_PHRASE) in ${envFilePath} or process.env`,
    );
  }

  const indexerUrl = firstNonEmpty(
    opts.indexerUrl,
    mergedEnv["CVS_INDEXER_URL"],
    mergedEnv["INDEXER_URL"],
    DEFAULT_LOCAL_INDEXER_URL,
  ).replace(/\/+$/, "");
  const keeperMetricsUrl = firstNonEmpty(
    mergedEnv["CVS_KEEPER_METRICS_URL"],
    DEFAULT_LOCAL_KEEPER_METRICS_URL,
  );
  const kupoApiKey = firstNonEmpty(mergedEnv["KUPO_API_KEY"]);
  const kupoHeaders: Record<string, string> = kupoApiKey
    ? { [DEFAULT_KUPO_API_KEY_HEADER]: kupoApiKey }
    : {};
  const hmacSecret = firstNonEmpty(
    mergedEnv["INTERNAL_NAV_HMAC_SECRET"],
    mergedEnv["CVS_INTERNAL_NAV_HMAC_SECRET"],
    EPHEMERAL_FALLBACK_HMAC_SECRET,
  );

  const blueprintPath = opts.blueprintPath ?? join(REPO_ROOT, "contracts/plutus.json");
  const manifestPath = opts.manifestPath ?? join(REPO_ROOT, "deployments/preview.manifest.json");
  const blueprintRaw = readFileSync(blueprintPath, "utf8");
  const blueprint = loadCvsBlueprint(blueprintRaw);
  const blueprintHash = computeBlueprintHash(blueprintRaw);
  const compilerVersion = extractBlueprintCompilerVersion(blueprintRaw);
  const previewManifest = loadManifest(manifestPath);
  const baseGlobalRefs = toGlobalReferenceScripts(previewManifest);

  const tmpDir = mkdtempSync(join(tmpdir(), "cvs-live-preview-"));
  let operator: LiveKeeperAdapterHandle | undefined;
  let stranger: LiveKeeperAdapterHandle | undefined;
  try {
    const emptyVaultsConfigPath = join(tmpDir, "keeper-vaults.json");
    writeFileSync(emptyVaultsConfigPath, JSON.stringify({ vaults: [] }), "utf8");

    const ogmiosApiKey = firstNonEmpty(mergedEnv["OGMIOS_API_KEY"]);
    const baseKeeperEnv: Record<string, string | undefined> = {
      CVS_NETWORK: "preview",
      INDEXER_URL: indexerUrl,
      KUPO_URL: kupoUrl,
      ...(kupoApiKey ? { KUPO_API_KEY: kupoApiKey } : {}),
      OGMIOS_URL: ogmiosUrl,
      ...(ogmiosApiKey ? { OGMIOS_API_KEY: ogmiosApiKey } : {}),
      KEEPER_SEED_PHRASE: seedPhrase,
      MANIFEST_PATH: manifestPath,
      KEEPER_VAULTS_CONFIG: emptyVaultsConfigPath,
    };

    const client = new CvsClient({ baseUrl: indexerUrl });
    const operatorIndex = firstNonEmpty(mergedEnv["LIVE_PREVIEW_OPERATOR_INDEX"], "1");
    const { config: operatorKeeperConfig } = parseKeeperCliConfig([], {
      ...baseKeeperEnv,
      KEEPER_ADDRESS_INDEX: operatorIndex,
    });
    operator = await createLiveKeeperAdapter(operatorKeeperConfig);
    const operatorAddrBech32 = addressToTestnetBech32(operator.address);

    let strangerAddrBech32: string | undefined;
    if (opts.includeStranger) {
      const strangerIndex = firstNonEmpty(mergedEnv["LIVE_PREVIEW_STRANGER_INDEX"], "2");
      const { config: strangerCfg } = parseKeeperCliConfig([], {
        ...baseKeeperEnv,
        KEEPER_ADDRESS_INDEX: strangerIndex,
      });
      stranger = await createLiveKeeperAdapter(strangerCfg);
      strangerAddrBech32 = addressToTestnetBech32(stranger.address);
      assert.notEqual(
        stranger.vkh,
        operator.vkh,
        "Stranger wallet VKH must differ from operator wallet VKH",
      );
    }

    const initializedOp = operator;
    const initializedStranger = stranger;
    const ctx: LivePreviewContext = {
      env: mergedEnv,
      indexerUrl,
      keeperMetricsUrl,
      kupoUrl,
      kupoHeaders,
      ogmiosUrl,
      hmacSecret,
      blueprint,
      blueprintHash,
      compilerVersion,
      previewManifest,
      baseGlobalRefs,
      client,
      operator: initializedOp,
      operatorKeeperConfig,
      operatorAddrBech32,
      stranger: initializedStranger,
      strangerAddrBech32,
      tmpDir,
      createDeployer(scratchManifestName = "ephemeral.manifest.json"): CvsDeployer {
        return new CvsDeployer({
          adapter: initializedOp.adapter,
          blueprint,
          blueprintHash,
          compilerVersion,
          network: "preview",
          networkId: 0,
          slotConfig: CARDANO_SLOT_CONFIGS.preview,
          payerAddress: initializedOp.address,
          payerKeyHash: initializedOp.vkh,
          holderAddress: initializedOp.address,
          manifest: {
            ...previewManifest,
            holderAddressHex: encodeCardanoAddressHex(0, initializedOp.address),
          },
          manifestPath: join(tmpDir, scratchManifestName),
          awaitConfirmation: async (txHash) => {
            await waitForTxConfirmedOnKupo(ctx, txHash, 0);
          },
        });
      },
      mergedGlobalRefs(
        readRes: VaultReadResponse,
        extra: Partial<GlobalReferenceScripts> = {},
      ): GlobalReferenceScripts {
        return {
          ...baseGlobalRefs,
          ...resolveGlobalRefsFromRead(readRes),
          ...extra,
        };
      },
      async cleanup(): Promise<void> {
        const handles = initializedStranger
          ? [initializedOp.cleanup(), initializedStranger.cleanup()]
          : [initializedOp.cleanup()];
        await Promise.allSettled(handles);
        rmSync(tmpDir, { recursive: true, force: true });
      },
    };

    return ctx;
  } catch (err) {
    const cleanups: Promise<void>[] = [];
    if (operator) cleanups.push(operator.cleanup());
    if (stranger) cleanups.push(stranger.cleanup());
    await Promise.allSettled(cleanups);
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function sumExUnits(
  exUnits: Readonly<Record<string, ExUnits>> | undefined,
): { readonly mem: bigint; readonly steps: bigint } {
  let mem = 0n;
  let steps = 0n;
  for (const u of Object.values(exUnits ?? {})) {
    mem += BigInt(u.mem ?? 0n);
    steps += BigInt(u.steps ?? 0n);
  }
  return { mem, steps };
}

export function parseFlatUtxoValue(
  utxoValue: Readonly<Record<string, string>> | undefined,
  fallbackLovelace = 0n,
): Value {
  let lovelace = fallbackLovelace;
  const assets: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(utxoValue ?? {})) {
    if (k === "lovelace") {
      lovelace = BigInt(v);
    } else {
      assets[k] = BigInt(v);
    }
  }
  return { lovelace, assets };
}

export function pickAdaInputs(
  utxos: readonly Utxo[],
  minLovelace: bigint,
  excludeRefs: ReadonlySet<string> = new Set(),
): readonly Utxo[] {
  const normalizedExcludes = new Set([...excludeRefs].map((r) => r.toLowerCase()));
  const pure = utxos
    .filter(
      (u) =>
        u.referenceScriptHash === null &&
        Object.keys(u.value.assets).length === 0 &&
        !normalizedExcludes.has(`${u.ref.transactionId.toLowerCase()}#${u.ref.outputIndex}`),
    )
    .sort((a, b) =>
      a.value.lovelace > b.value.lovelace ? -1 : a.value.lovelace < b.value.lovelace ? 1 : 0,
    );
  const picked: Utxo[] = [];
  let sum = 0n;
  for (const u of pure) {
    picked.push(u);
    sum += u.value.lovelace;
    if (sum >= minLovelace) return picked;
  }
  throw new Error(
    `Insufficient pure-ADA on wallet (${sum} < ${minLovelace} lovelace across ${pure.length} UTxOs)`,
  );
}

export function pickAssetInputs(
  utxos: readonly Utxo[],
  assetDotKey: string,
  minQty: bigint,
): readonly Utxo[] {
  const targetKey = normalizeKupoAssetKey(assetDotKey);
  const picked: Utxo[] = [];
  let sum = 0n;
  for (const u of utxos) {
    if (u.referenceScriptHash !== null) continue;
    let qty = u.value.assets[targetKey] ?? 0n;
    if (qty === 0n) {
      for (const [k, v] of Object.entries(u.value.assets)) {
        if (normalizeKupoAssetKey(k) === targetKey) {
          qty = v;
          break;
        }
      }
    }
    if (qty > 0n) {
      picked.push(u);
      sum += qty;
      if (sum >= minQty) break;
    }
  }
  if (sum < minQty) {
    throw new Error(`Insufficient asset ${targetKey} (${sum} < ${minQty}) on wallet`);
  }
  return picked;
}

class KupoNonRetryableHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "KupoNonRetryableHttpError";
    this.status = status;
  }
}

export async function kupoJson<T>(
  ctx: LivePreviewContext,
  path: string,
  timeoutMs = 15_000,
): Promise<T> {
  let lastErr: unknown;
  const boundedTimeout = Math.max(1_000, timeoutMs);
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${ctx.kupoUrl}${path}`, {
        headers: ctx.kupoHeaders,
        signal: AbortSignal.timeout(boundedTimeout),
      });
      if (!res.ok) {
        const snippet = (await res.text().catch(() => "")).slice(0, 200);
        const detail = snippet ? `: ${snippet}` : "";
        const err = new Error(`Kupo ${path} HTTP ${res.status}${detail}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          throw new KupoNonRetryableHttpError(res.status, err.message);
        }
        throw err;
      }
      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof KupoNonRetryableHttpError) throw err;
      lastErr = err;
      if (i < 2) {
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }
  throw lastErr;
}

export async function waitForTxConfirmedOnKupo(
  ctx: LivePreviewContext,
  txHash: string,
  outputIndex = 0,
  timeoutMs = 180_000,
): Promise<{ readonly slot: number; readonly headerHash: string }> {
  const target = txHash.toLowerCase();
  const deadline = Date.now() + timeoutMs;
  let lastErr: string | null = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const matches = await kupoJson<KupoMatchDto[]>(
        ctx,
        `/matches/${outputIndex}@${target}`,
        Math.min(15_000, remaining),
      );
      if (Array.isArray(matches) && matches.length > 0) {
        return {
          slot: Number(matches[0]!.created_at.slot_no),
          headerHash: matches[0]!.created_at.header_hash,
        };
      }
      lastErr = null;
    } catch (err) {
      if (err instanceof KupoNonRetryableHttpError) throw err;
      lastErr = err instanceof Error ? err.message : String(err);
    }
    const sleepMs = Math.min(3_000, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }
  const errDetail = lastErr ? ` (last error: ${lastErr})` : "";
  throw new Error(`Timed out waiting for tx ${target} confirmation on Kupo${errDetail}`);
}

export async function waitForIndexerSlot(
  client: CvsClient,
  minSlot: number,
  timeoutMs = 120_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastSlot: number | null = null;
  let lastErr: string | null = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const st = await client.getStatus({
        signal: AbortSignal.timeout(Math.min(15_000, Math.max(1_000, remaining))),
      });
      if (st.indexedTip) {
        lastSlot = st.indexedTip.slot;
        if (st.indexedTip.slot >= minSlot) {
          return st.indexedTip.slot;
        }
      }
      lastErr = null;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    const sleepMs = Math.min(2_000, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }
  const detail = [
    lastSlot !== null ? `lastSlot=${lastSlot}` : "lastSlot=null",
    ...(lastErr ? [`lastError=${lastErr}`] : []),
  ].join(", ");
  throw new Error(`Timed out waiting for cvs-indexer to reach slot ${minSlot} (${detail})`);
}

export async function getAnchoredNowMs(client: CvsClient): Promise<{
  readonly nowMs: bigint;
  readonly tipMs: bigint;
  readonly wallMs: bigint;
  readonly upperAnchorMs: bigint;
  readonly tipSlot: number;
}> {
  const st = await client.getStatus();
  const tipSlot = st.chainTip?.slot ?? st.indexedTip?.slot;
  if (tipSlot === undefined || tipSlot === null || tipSlot <= 0) {
    throw new Error(
      "cvs-indexer /v1/status has no live chainTip or indexedTip yet (cannot anchor transaction validity)",
    );
  }
  const tipMs = slotToPosixMs(BigInt(tipSlot), CARDANO_SLOT_CONFIGS.preview);
  const wallMs = BigInt(Date.now());
  return {
    nowMs: tipMs,
    tipMs,
    wallMs,
    upperAnchorMs: wallMs > tipMs ? wallMs : tipMs,
    tipSlot,
  };
}

export async function waitUntilChainTimeMs(
  client: CvsClient,
  targetMs: bigint,
  label: string,
  timeoutMs = 300_000,
): Promise<bigint> {
  const deadline = Date.now() + timeoutMs;
  let lastTipMs: bigint | null = null;
  let lastErr: string | null = null;
  while (Date.now() < deadline) {
    const remainingBudget = deadline - Date.now();
    if (remainingBudget <= 0) break;
    let remMs = 3_000;
    try {
      const st = await client.getStatus({
        signal: AbortSignal.timeout(Math.min(15_000, Math.max(1_000, remainingBudget))),
      });
      const tipSlot = st.chainTip?.slot ?? st.indexedTip?.slot;
      if (tipSlot !== undefined && tipSlot !== null && tipSlot > 0) {
        const tipMs = slotToPosixMs(BigInt(tipSlot), CARDANO_SLOT_CONFIGS.preview);
        lastTipMs = tipMs;
        lastErr = null;
        if (tipMs >= targetMs + 5_000n) {
          return tipMs;
        }
        remMs = Number(targetMs + 5_000n - tipMs);
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    const afterBudget = deadline - Date.now();
    if (afterBudget <= 0) break;
    const sleepMs = Math.min(afterBudget, Math.min(12_000, Math.max(1_000, remMs)));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }
  const detail = [
    lastTipMs !== null ? `lastTipMs=${lastTipMs}` : "lastTipMs=null",
    ...(lastErr ? [`lastError=${lastErr}`] : []),
  ].join(", ");
  throw new Error(`Timed out waiting for Preview chain time >= ${targetMs} (${label}; ${detail})`);
}

export async function fetchLiveMetadataUtxo(
  ctx: LivePreviewContext,
  vaultId: Hash28,
  cfg: ConfigDatum,
): Promise<Utxo> {
  const refName = refNftNameOf(cfg.terms.shareProfile).toLowerCase();
  const matches = await kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${refName}?unspent`);
  assert.equal(
    matches.length,
    1,
    `Expected 1 live CIP-68 metadata UTxO for ${vaultId}, got ${matches.length}`,
  );
  const raw = matches[0]!;
  assert.ok(raw.datum_hash, "Metadata UTxO must carry datum_hash");
  const dJson = await kupoJson<{ readonly datum: HexString }>(ctx, `/datums/${raw.datum_hash}`);
  return {
    ref: { transactionId: raw.transaction_id.toLowerCase(), outputIndex: Number(raw.output_index) },
    address: {
      paymentCredential: { type: "Script", hash: cfg.modules.metadataGuard },
      stakeCredential: null,
    },
    value: {
      lovelace: BigInt(raw.value.coins),
      assets: { [assetKey(vaultId, refName)]: 1n },
    },
    datum: decodePlutusData(hexToBytes(dJson.datum)),
    referenceScriptHash: null,
  };
}

export async function fetchScriptUtxoFromKupo(
  ctx: LivePreviewContext,
  txHash: string,
  outputIndex: number,
  scriptHash: Hash28,
): Promise<Utxo> {
  const matches = await kupoJson<KupoMatchDto[]>(
    ctx,
    `/matches/${outputIndex}@${txHash.toLowerCase()}?unspent`,
  );
  assert.equal(
    matches.length,
    1,
    `Expected 1 live script UTxO at ${txHash}#${outputIndex}, got ${matches.length}`,
  );
  const raw = matches[0]!;
  const assets: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(raw.value.assets ?? {})) {
    assets[normalizeKupoAssetKey(k)] = BigInt(v);
  }
  let datum: Utxo["datum"] = null;
  if (raw.datum_hash) {
    const dJson = await kupoJson<{ readonly datum: HexString }>(ctx, `/datums/${raw.datum_hash}`);
    datum = decodePlutusData(hexToBytes(dJson.datum));
  }
  return {
    ref: { transactionId: raw.transaction_id.toLowerCase(), outputIndex: Number(raw.output_index) },
    address: {
      paymentCredential: { type: "Script", hash: scriptHash },
      stakeCredential: null,
    },
    value: {
      lovelace: BigInt(raw.value.coins),
      assets,
    },
    datum,
    referenceScriptHash: null,
  };
}

export async function buildVerifySubmit(
  ctx: LivePreviewContext,
  handle: LiveKeeperAdapterHandle,
  label: string,
  plan: TxPlan,
  verifyCtx: WalletVerificationContext,
): Promise<ConfirmedTxSummary> {
  try {
    let evaluated;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        evaluated = await handle.adapter.buildAndEvaluate(plan);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 3 && /timed out/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 3_000));
          continue;
        }
        throw err;
      }
    }
    assert.ok(evaluated, `${label}: buildAndEvaluate did not produce EvaluatedTx`);
    const approval = verifyWalletEffects(evaluated, verifyCtx);
    const signed = await handle.adapter.signTx(evaluated);
    await verifySignedWitnessBinding(approval, signed);
    const txHash = await handle.adapter.submitTx(signed);
    const { mem, steps } = sumExUnits(evaluated.exUnits);
    const confirmed = await waitForTxConfirmedOnKupo(ctx, txHash, 0);
    await waitForIndexerSlot(ctx.client, confirmed.slot);
    return {
      txHash,
      slot: confirmed.slot,
      txBytes: evaluated.txHex.length / 2,
      mem,
      steps,
      feeLovelace: evaluated.feeLovelace,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith(`[${label}]`)) throw err;
    throw new Error(`[${label}] ${msg}`, { cause: err });
  }
}

export function shareAssetKeyParts(
  vaultId: Hash28,
  shareProfile: ConfigDatum["terms"]["shareProfile"],
): { readonly policy: Hash28; readonly name: HexString; readonly dotKey: string; readonly assetKey: string } {
  const asset = shareAssetOf(vaultId, shareProfile);
  assert.equal(asset.kind, "NativeAsset", "Vault share asset must be a NativeAsset");
  const policy = asset.policy.toLowerCase();
  const name = asset.name.toLowerCase();
  return {
    policy,
    name,
    dotKey: `${policy}.${name}`,
    assetKey: assetKey(policy, name),
  };
}

async function findConfirmedSubmittedHash(
  ctx: LivePreviewContext,
  submitted: readonly { readonly txHash: string; readonly action?: string; readonly itemCount?: number }[],
): Promise<WorkerConfirmedSummary | null> {
  for (const prev of submitted) {
    let confirmedSlot: number | null = null;
    try {
      const matches = await kupoJson<KupoMatchDto[]>(
        ctx,
        `/matches/0@${prev.txHash.toLowerCase()}`,
        10_000,
      );
      if (Array.isArray(matches) && matches.length > 0) {
        confirmedSlot = Number(matches[0]!.created_at.slot_no);
      }
    } catch (err) {
      if (err instanceof KupoNonRetryableHttpError) throw err;
      // Ignore transient Kupo lookup error while probing prior hashes
    }
    if (confirmedSlot !== null) {
      await waitForIndexerSlot(ctx.client, confirmedSlot);
      return {
        txHash: prev.txHash,
        slot: confirmedSlot,
        action: prev.action,
        itemCount: prev.itemCount,
      };
    }
  }
  return null;
}

export async function runWorkerAndConfirm(
  ctx: LivePreviewContext,
  label: string,
  fn: () => Promise<WorkerOutcomeLike>,
): Promise<WorkerConfirmedSummary> {
  const submitted: Array<{ readonly txHash: string; readonly action?: string; readonly itemCount?: number }> = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (submitted.length > 0) {
      const priorConfirmed = await findConfirmedSubmittedHash(ctx, submitted);
      if (priorConfirmed) return priorConfirmed;
    }
    const res = await fn();
    if (res.kind !== "submitted" || !res.txHash) {
      if (submitted.length > 0) {
        const priorConfirmed = await findConfirmedSubmittedHash(ctx, submitted);
        if (priorConfirmed) return priorConfirmed;
      }
      const detail = res.error ?? res.reason ?? "";
      const isTransientNonSubmit =
        /timed out|contention_retry/i.test(detail) &&
        !/submitTransaction|postTransactionToChain/i.test(detail);
      if (attempt < 3 && isTransientNonSubmit) {
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
      throw new Error(`${label} did not submit: ${JSON.stringify(res)}`);
    }
    submitted.push({ txHash: res.txHash, action: res.action, itemCount: res.itemCount });
    try {
      const confirmed = await waitForTxConfirmedOnKupo(ctx, res.txHash, 0, 150_000);
      await waitForIndexerSlot(ctx.client, confirmed.slot);
      return {
        txHash: res.txHash,
        slot: confirmed.slot,
        action: res.action,
        itemCount: res.itemCount,
      };
    } catch (waitErr) {
      if (attempt < 3 && /Timed out waiting for tx/i.test(String(waitErr))) {
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
      throw waitErr;
    }
  }
  if (submitted.length > 0) {
    const priorConfirmed = await findConfirmedSubmittedHash(ctx, submitted);
    if (priorConfirmed) return priorConfirmed;
  }
  throw new Error(`${label} exhausted confirmation retries`);
}

export async function ensureWalletFunded(
  ctx: LivePreviewContext,
  fromHandle: LiveKeeperAdapterHandle,
  toHandle: LiveKeeperAdapterHandle,
  minLovelace = 10_000_000n,
): Promise<string | null> {
  const utxos = await toHandle.adapter.getUtxosAt(toHandle.address);
  const pureAdaUtxos = utxos
    .filter((u) => u.referenceScriptHash === null && Object.keys(u.value.assets).length === 0)
    .sort((a, b) =>
      a.value.lovelace > b.value.lovelace ? -1 : a.value.lovelace < b.value.lovelace ? 1 : 0,
    );
  const spendablePureAda = pureAdaUtxos.reduce((acc, u) => acc + u.value.lovelace, 0n);
  const top3CollateralAda = pureAdaUtxos
    .filter((u) => u.value.lovelace >= 2_000_000n)
    .slice(0, 3)
    .reduce((acc, u) => acc + u.value.lovelace, 0n);
  if (spendablePureAda >= minLovelace && top3CollateralAda >= 5_000_000n) return null;

  const fundPlan: TxPlan = {
    intent: "LivePreview.FundWallet",
    inputs: [],
    spendRedeemers: [],
    referenceInputs: [],
    outputs: [
      {
        address: toHandle.address,
        value: { lovelace: minLovelace, assets: {} },
        datum: null,
        referenceScriptHash: null,
      },
    ],
    mints: [],
    withdrawals: [],
    certificates: [],
    requiredSigners: [fromHandle.vkh],
    validityRange: { validFrom: null, validTo: null },
    auxiliaryData: null,
    collateralInputs: [],
    collateralReturn: null,
    totalCollateral: null,
    feeLovelace: 0n,
    votingProcedures: [],
    proposalProcedures: [],
    donationLovelace: 0n,
  };
  const confirmed = await buildVerifySubmit(ctx, fromHandle, "LivePreview.FundWallet", fundPlan, {
    userCredentials: fromHandle.wallet.userCredentials,
    allowedUserStakeCredentials: fromHandle.wallet.allowedUserStakeCredentials,
    expectedMint: {},
    allowedSigners: [fromHandle.vkh],
    allowedWithdrawZeroScripts: [],
    networkId: 0,
    maxFeeLovelace: 5_000_000n,
  });
  return confirmed.txHash;
}

export async function mintNativeTestToken(
  ctx: LivePreviewContext,
  tokenNameUtf8: string,
  minAmount: bigint,
): Promise<{
  readonly policyId: Hash28;
  readonly nameHex: HexString;
  readonly dotKey: string;
  readonly balance: bigint;
  readonly mintTxHash: string | null;
}> {
  const nameHex = Buffer.from(utf8ToBytes(tokenNameUtf8)).toString("hex");
  const nativeScript = Core.NativeScript.newScriptPubkey(
    new Core.ScriptPubkey(Core.Ed25519KeyHashHex(ctx.operator.vkh)),
  );
  const scriptObj = Core.Script.newNativeScript(nativeScript);
  const policyId = scriptObj.hash().toLowerCase();
  const dotKey = `${policyId}.${nameHex}`;

  const existingUtxos = await kupoJson<KupoMatchDto[]>(
    ctx,
    `/matches/${ctx.operatorAddrBech32}?unspent`,
  );
  const existingQty = existingUtxos.reduce(
    (acc, u) => acc + kupoAssetQty(u.value.assets, policyId, nameHex),
    0n,
  );
  if (existingQty >= minAmount) {
    return { policyId, nameHex, dotKey, balance: existingQty, mintTxHash: null };
  }

  // Kupmios uses bare `fetch(url)` without custom headers; probe the actual `/matches/*` route
  // (not `/health`, which proxies often leave unauthenticated) to fail fast on header-only Kupo auth.
  if (Object.keys(ctx.kupoHeaders).length > 0) {
    const probe = await fetch(`${ctx.kupoUrl}/matches/${ctx.operatorAddrBech32}?unspent`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (probe.status === 401 || probe.status === 403) {
      throw new Error(
        `mintNativeTestToken: KUPO_URL requires dmtr-api-key header auth on /matches/* (HTTP ${probe.status}), which @blaze-cardano/query Kupmios does not forward; use a URL-authenticated Kupo endpoint or header-injecting proxy`,
      );
    }
    if (!probe.ok) {
      throw new Error(
        `mintNativeTestToken: Kupo unauthenticated probe failed with HTTP ${probe.status}`,
      );
    }
  }

  const bridge = await createOgmiosKupmiosBridge(ctx.ogmiosUrl);
  try {
    const provider = new Kupmios(
      ctx.kupoUrl,
      bridge as unknown as ConstructorParameters<typeof Kupmios>[1],
    );
    (provider as unknown as { network: number; networkName: string }).network =
      ctx.operatorKeeperConfig.networkId;
    (provider as unknown as { network: number; networkName: string }).networkName = "cardano-preview";

    // Wrap Kupmios HTTP/WS calls with bounded timeouts so a stalled socket never hangs the test suite.
    const origGetParams = provider.getParameters.bind(provider);
    provider.getParameters = () => withTimeout(origGetParams(), 30_000, "Kupmios.getParameters");
    const origGetUnspentProvider = provider.getUnspentOutputs.bind(provider);
    provider.getUnspentOutputs = (addr) =>
      withTimeout(origGetUnspentProvider(addr), 30_000, "Kupmios.getUnspentOutputs");
    const origPostTx = provider.postTransactionToChain.bind(provider);
    provider.postTransactionToChain = (signedTx) =>
      withTimeout(origPostTx(signedTx), 30_000, "Kupmios.postTransactionToChain");

    const { wallet: hotWallet } = await buildWalletFromConfig(ctx.operatorKeeperConfig, provider);
    // CRITICAL: Patch `getUnspentOutputs` so Blaze coin selection NEVER spends/destroys published reference scripts!
    const origGetUnspent = hotWallet.getUnspentOutputs.bind(hotWallet);
    hotWallet.getUnspentOutputs = async () => {
      const utxos = await withTimeout(origGetUnspent(), 30_000, "HotWallet.getUnspentOutputs");
      return utxos.filter((u) => u.output().scriptRef() === undefined);
    };

    const blaze = await Blaze.from(provider, hotWallet);
    const mintMap = new Map([[Core.AssetName(nameHex), minAmount]]);
    const tx = await withTimeout(
      blaze
        .newTransaction()
        .addMint(Core.PolicyId(policyId), mintMap)
        .provideScript(scriptObj)
        .addRequiredSigner(Core.Ed25519KeyHashHex(ctx.operator.vkh))
        .complete(),
      45_000,
      "mintNativeTestToken.complete",
    );
    const signed = await blaze.signTransaction(tx);
    const txHash = await blaze.provider.postTransactionToChain(signed);
    const confirmed = await waitForTxConfirmedOnKupo(ctx, txHash, 0);
    await waitForIndexerSlot(ctx.client, confirmed.slot);
    return { policyId, nameHex, dotKey, balance: existingQty + minAmount, mintTxHash: txHash };
  } finally {
    await bridge.close();
  }
}

export async function reconcileVaultOnChain(
  ctx: LivePreviewContext,
  vaultId: Hash28,
  label: string,
  expected: ReconcileExpected = {},
): Promise<ReconciledVaultSnapshot> {
  const [opUtxos, stUtxos, cfgUtxos] = await Promise.all([
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${ctx.operatorAddrBech32}?unspent`),
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${TOKEN_STATE_HEX}?unspent`),
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${TOKEN_CONFIG_HEX}?unspent`),
  ]);
  assert.equal(stUtxos.length, 1, `[${label}] expected 1 live STATE UTxO, got ${stUtxos.length}`);
  assert.equal(cfgUtxos.length, 1, `[${label}] expected 1 live CONFIG UTxO, got ${cfgUtxos.length}`);
  const stRaw = stUtxos[0]!;
  const cfgRaw = cfgUtxos[0]!;
  assert.ok(stRaw.datum_hash && cfgRaw.datum_hash, `[${label}] missing inline datum_hash on STATE/CONFIG`);
  const [stDatumJson, cfgDatumJson] = await Promise.all([
    kupoJson<{ readonly datum: HexString }>(ctx, `/datums/${stRaw.datum_hash}`),
    kupoJson<{ readonly datum: HexString }>(ctx, `/datums/${cfgRaw.datum_hash}`),
  ]);
  const onChainState = decodeStateDatum(decodePlutusData(hexToBytes(stDatumJson.datum)));
  const onChainConfig = decodeConfigDatum(decodePlutusData(hexToBytes(cfgDatumJson.datum)));
  const stateSlot = Math.max(Number(stRaw.created_at.slot_no), Number(cfgRaw.created_at.slot_no));
  await waitForIndexerSlot(ctx.client, stateSlot);

  const [readRes, openReqsRes, openClaimsRes] = await Promise.all([
    ctx.client.readVault(vaultId, { include: ["snapshot", "context", "nav"] }),
    ctx.client.listRequests(vaultId, { status: "open" }),
    ctx.client.listClaims(vaultId, { status: "unclaimed" }),
  ]);
  const idxState = decodeStateFromRead(readRes);
  const idxConfig = decodeConfigFromRead(readRes);

  // Strict 1-for-1 on-chain vs. cvs-indexer parity assertions (full structural equality on StateDatum & ConfigDatum!)
  assert.equal(
    readRes.context?.stateUtxo.utxoRef,
    `${stRaw.transaction_id}#${stRaw.output_index}`,
    `[${label}] stateRef mismatch`,
  );
  assert.equal(
    readRes.context?.configUtxo.utxoRef,
    `${cfgRaw.transaction_id}#${cfgRaw.output_index}`,
    `[${label}] configRef mismatch`,
  );
  assert.deepEqual(idxState, onChainState, `[${label}] StateDatum mismatch between cvs-indexer and on-chain Kupo`);
  assert.deepEqual(idxConfig, onChainConfig, `[${label}] ConfigDatum mismatch between cvs-indexer and on-chain Kupo`);

  // Physical conservation on STATE UTxO (ADA vs NativeAsset, when underlying is not CIP-113 companion-custodied)
  let underlyingPolicy: Hash28 | null = null;
  let underlyingName: HexString | null = null;
  if (onChainConfig.terms.underlying.kind === "Ada") {
    assert.equal(
      BigInt(stRaw.value.coins),
      onChainState.idleAssets + onChainState.storageLovelace,
      `[${label}] physical ADA STATE lovelace != idleAssets + storageLovelace`,
    );
  } else {
    underlyingPolicy = onChainConfig.terms.underlying.policy.toLowerCase();
    underlyingName = onChainConfig.terms.underlying.name.toLowerCase();
    assert.equal(
      BigInt(stRaw.value.coins),
      onChainState.storageLovelace,
      `[${label}] NativeAsset STATE lovelace != storageLovelace`,
    );
    if (onChainConfig.terms.underlyingCip113 === null) {
      const physicalUnderlying = kupoAssetQty(stRaw.value.assets, underlyingPolicy, underlyingName);
      assert.equal(
        physicalUnderlying,
        onChainState.idleAssets,
        `[${label}] NativeAsset STATE token balance != idleAssets`,
      );
    }
  }

  const shareParts = shareAssetKeyParts(vaultId, onChainConfig.terms.shareProfile);
  const operatorLovelace = opUtxos.reduce((acc, u) => acc + BigInt(u.value.coins), 0n);
  const operatorShares = opUtxos.reduce(
    (acc, u) => acc + kupoAssetQty(u.value.assets, shareParts.policy, shareParts.name),
    0n,
  );
  const operatorUnderlying =
    underlyingPolicy !== null && underlyingName !== null
      ? opUtxos.reduce(
          (acc, u) => acc + kupoAssetQty(u.value.assets, underlyingPolicy, underlyingName),
          0n,
        )
      : operatorLovelace;

  if (expected.sequence !== undefined) assert.equal(onChainState.sequence, expected.sequence);
  if (expected.configVersion !== undefined) assert.equal(onChainConfig.configVersion, expected.configVersion);
  if (expected.healthKind !== undefined) assert.equal(onChainState.health.kind, expected.healthKind);
  if (expected.pauseFlags !== undefined) assert.equal(onChainState.pause?.flags ?? 0, expected.pauseFlags);
  if (expected.idleAssets !== undefined) assert.equal(onChainState.idleAssets, expected.idleAssets);
  if (expected.supply !== undefined) assert.equal(onChainState.economicSupply, expected.supply);
  if (expected.exitBps !== undefined) assert.equal(onChainConfig.terms.fees.exitBps, expected.exitBps);
  if (expected.owedFees !== undefined) assert.equal(onChainState.fees?.owedFees ?? 0n, expected.owedFees);
  if (expected.owedFeesGtZero) assert.ok((onChainState.fees?.owedFees ?? 0n) > 0n);
  if (expected.openSlots !== undefined) {
    assert.equal(onChainState.managed?.positionSlots.length, expected.openSlots);
  }
  if (expected.epochPhase !== undefined) assert.equal(onChainState.epoch?.phase, expected.epochPhase);
  if (expected.epochId !== undefined) assert.equal(onChainState.epoch?.epochId, expected.epochId);
  if (expected.openRequests !== undefined) assert.equal(openReqsRes.items.length, expected.openRequests);
  if (expected.unclaimedClaims !== undefined) {
    assert.equal(openClaimsRes.items.length, expected.unclaimedClaims);
  }
  if (expected.operatorShares !== undefined) assert.equal(operatorShares, expected.operatorShares);
  if (expected.operatorUnderlying !== undefined) {
    assert.equal(operatorUnderlying, expected.operatorUnderlying);
  }

  return {
    onChainState,
    onChainConfig,
    readRes,
    operatorShares,
    operatorLovelace,
    operatorUnderlying,
    openReqs: openReqsRes.items,
    openClaims: openClaimsRes.items,
  };
}

export async function closeAndFinalizeVault(
  ctx: LivePreviewContext,
  vaultId: Hash28,
  opts: {
    readonly globalRefsExtra?: Partial<GlobalReferenceScripts>;
    readonly valuation?: () => Promise<{
      readonly valuation: ValuationTxInput;
      readonly validatorHash: Hash28;
      readonly txLower: bigint;
      readonly txUpper: bigint;
    }>;
  } = {},
): Promise<{ readonly beginCloseTx: ConfirmedTxSummary; readonly finalizeCloseTx: ConfirmedTxSummary }> {
  const { operator, client } = ctx;
  const pre = await reconcileVaultOnChain(ctx, vaultId, "Close.PreCheck");
  if (pre.onChainConfig.terms.underlyingCip113 !== null) {
    throw new Error(
      "closeAndFinalizeVault helper does not support CIP-113 companion-custody underlying vaults without explicit PLB sweep/companion inputs",
    );
  }
  if (
    pre.onChainConfig.terms.shareProfile.kind !== "Cip68Default" &&
    pre.onChainState.economicSupply > 0n
  ) {
    throw new Error(
      "closeAndFinalizeVault helper cannot auto-drain non-zero Cip113Programmable share supply without explicit CIP-113 share context",
    );
  }
  const { nowMs: nowBc, upperAnchorMs: upperBc } = await getAnchoredNowMs(client);
  const maxTxWinBc = pre.onChainConfig.terms.maxTxValidityMs;
  const bcLower = upperBc > nowBc ? nowBc : nowBc - 15_000n;
  const rawBcUpper = upperBc + 120_000n;
  const bcUpper =
    rawBcUpper - bcLower > maxTxWinBc - 2_000n ? bcLower + maxTxWinBc - 2_000n : rawBcUpper;
  const closeAfter = bcUpper + pre.onChainConfig.terms.maxRequestTtlMs + 5_000n;

  const beginClosePlan = buildSetHealthTx({
    config: pre.onChainConfig,
    configRef: buildConfigRefFromRead(pre.readRes),
    stateUtxo: buildStateUtxoFromRead(pre.onChainConfig, pre.readRes),
    state: pre.onChainState,
    newHealth: { kind: "Closing", closeAfter, insolvent: false },
    signers: [operator.vkh],
    txLower: bcLower,
    txUpper: bcUpper,
    slotConfig: CARDANO_SLOT_CONFIGS.preview,
    globalRefs: ctx.mergedGlobalRefs(pre.readRes, opts.globalRefsExtra),
  });
  const beginCloseTx = await buildVerifySubmit(ctx, operator, "Close.BeginClose", beginClosePlan, {
    userCredentials: operator.wallet.userCredentials,
    allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
    expectedMint: {},
    allowedSigners: [operator.vkh],
    allowedWithdrawZeroScripts: [pre.onChainConfig.modules.adminLogic],
    networkId: 0,
    maxFeeLovelace: 5_000_000n,
  });

  let afterBc = await reconcileVaultOnChain(ctx, vaultId, "Close.AfterBeginClose", {
    healthKind: "Closing",
  });

  if (afterBc.onChainState.economicSupply > 0n) {
    const valInfo = opts.valuation ? await opts.valuation() : null;
    if (valInfo !== null) {
      // Refresh readRes/state after valuation callback in case NAV snapshot or state advanced
      afterBc = await reconcileVaultOnChain(ctx, vaultId, "Close.PreDrainRefresh", {
        healthKind: "Closing",
      });
    }
    const remShares = afterBc.onChainState.economicSupply;
    const shareParts = shareAssetKeyParts(vaultId, afterBc.onChainConfig.terms.shareProfile);
    const allUtxos = await operator.adapter.getUtxosAt(operator.address);
    const shareInputs = pickAssetInputs(allUtxos, shareParts.dotKey, remShares);
    const extraAda =
      afterBc.onChainConfig.terms.underlying.kind === "NativeAsset"
        ? pickAdaInputs(allUtxos, 5_000_000n)
        : [];
    const { nowMs: nowDr, upperAnchorMs: upperDr } = await getAnchoredNowMs(client);
    const syncLogic = afterBc.onChainConfig.modules.syncLogic;
    assert.ok(syncLogic, "Full drain requires syncLogic module");

    // Compute exact Closing(_, false) 0%-exit-fee redeem payout via `quoteRedeem`, accounting for
    // virtual offsets, accrued `owedFees`, and any ManagedVault PortfolioNAV claim in `valInfo`.
    const underlying = afterBc.onChainConfig.terms.underlying;
    const assetMatches = (a: ConfigDatum["terms"]["underlying"], b: ConfigDatum["terms"]["underlying"]): boolean => {
      if (a.kind !== b.kind) return false;
      if (a.kind === "Ada") return true;
      return (
        a.policy.toLowerCase() === (b as { policy: Hash28; name: HexString }).policy.toLowerCase() &&
        a.name.toLowerCase() === (b as { policy: Hash28; name: HexString }).name.toLowerCase()
      );
    };

    let e0 = afterBc.onChainState.idleAssets;
    let matchedPortfolioClaim:
      | Extract<ValuationTxInput["envelope"]["claims"][number], { readonly kind: "PortfolioNAV" }>
      | null = null;
    if (valInfo !== null) {
      const portfolioClaims = valInfo.valuation.envelope.claims.filter(
        (c): c is Extract<ValuationTxInput["envelope"]["claims"][number], { readonly kind: "PortfolioNAV" }> =>
          c.kind === "PortfolioNAV" &&
          c.vaultId.toLowerCase() === vaultId.toLowerCase() &&
          assetMatches(c.denomAsset, underlying),
      );
      assert.equal(
        portfolioClaims.length,
        1,
        `Close.FullDrain: expected exactly 1 matching PortfolioNAV claim for vault ${vaultId}, got ${portfolioClaims.length}`,
      );
      matchedPortfolioClaim = portfolioClaims[0]!;
      e0 =
        matchedPortfolioClaim.basis.kind === "OnChainSnapshot"
          ? matchedPortfolioClaim.netEquity
          : afterBc.onChainState.idleAssets + matchedPortfolioClaim.netEquity;
    }
    const existingOwedFees = owedFeesOf(afterBc.onChainState.fees);
    const ePre = e0 - existingOwedFees;
    assert.ok(
      ePre > 0n,
      `Close.FullDrain: vault ${vaultId} has non-positive net equity (${ePre}) while economicSupply=${remShares}`,
    );
    const exactRedeem = quoteRedeem(
      ePre,
      remShares,
      afterBc.onChainConfig.terms.virtualAssets,
      afterBc.onChainConfig.terms.virtualShares,
      0n,
      remShares,
    );
    assert.ok(
      afterBc.onChainState.idleAssets >= exactRedeem.net,
      `Close.FullDrain: insufficient idleAssets (${afterBc.onChainState.idleAssets}) for full drain (${exactRedeem.net})`,
    );

    // Re-anchor validity window AFTER refresh so `txUpper` never ages during slow Kupo retries,
    // honoring `lastFeeTimestamp`, `maxTxValidityMs`, fee-accrual 115s cap, and matched claim validity.
    let drainLower = upperDr > nowDr ? nowDr : nowDr - 15_000n;
    const lastFeeTs = afterBc.onChainState.fees?.lastFeeTimestamp ?? null;
    if (lastFeeTs !== null && drainLower < lastFeeTs) {
      drainLower = lastFeeTs;
    }
    let maxDrainSpan = afterBc.onChainConfig.terms.maxTxValidityMs - 2_000n;
    if (afterBc.onChainConfig.terms.fees.managementBps > 0n && afterBc.onChainState.fees !== null) {
      if (maxDrainSpan > 115_000n) maxDrainSpan = 115_000n;
    }
    let drainUpper = upperDr + 100_000n;
    if (drainUpper - drainLower > maxDrainSpan) {
      drainUpper = drainLower + maxDrainSpan;
    }
    if (matchedPortfolioClaim !== null) {
      const claimValidity = matchedPortfolioClaim.validity;
      drainLower = drainLower < claimValidity.validFrom ? claimValidity.validFrom : drainLower;
      drainUpper = drainUpper > claimValidity.validTo ? claimValidity.validTo : drainUpper;
      if (drainUpper - drainLower > maxDrainSpan) {
        drainUpper = drainLower + maxDrainSpan;
      }
    }
    assert.ok(
      drainLower < drainUpper,
      `Close.FullDrain: refreshed validity window [${drainLower}, ${drainUpper}] is empty`,
    );

    const drainPlan = buildSyncTx({
      config: afterBc.onChainConfig,
      configRef: buildConfigRefFromRead(afterBc.readRes),
      stateUtxo: buildStateUtxoFromRead(afterBc.onChainConfig, afterBc.readRes),
      state: afterBc.onChainState,
      op: {
        kind: "Redeem",
        exactShares: remShares,
        minAssets: exactRedeem.net,
      },
      receiver: operator.address,
      receiverLovelace: 2_000_000n,
      userInputs: [...shareInputs, ...extraAda],
      valuation: valInfo?.valuation,
      txLower: drainLower,
      txUpper: drainUpper,
      slotConfig: CARDANO_SLOT_CONFIGS.preview,
      globalRefs: ctx.mergedGlobalRefs(afterBc.readRes, opts.globalRefsExtra),
    });
    const allowedWithdraws: Hash28[] = valInfo
      ? [syncLogic, valInfo.validatorHash]
      : [syncLogic];
    await buildVerifySubmit(ctx, operator, "Close.FullDrain", drainPlan, {
      userCredentials: operator.wallet.userCredentials,
      allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
      expectedMint: { [shareParts.assetKey]: -remShares },
      allowedSigners: [operator.vkh],
      allowedWithdrawZeroScripts: allowedWithdraws,
      ...(valInfo ? { valuationValidatorScriptHash: valInfo.validatorHash } : {}),
      networkId: 0,
      maxFeeLovelace: 5_000_000n,
    });
    afterBc = await reconcileVaultOnChain(ctx, vaultId, "Close.AfterFullDrain", {
      supply: 0n,
      healthKind: "Closing",
    });
  }

  const closeWaitTimeoutMs = Math.max(
    300_000,
    Number(pre.onChainConfig.terms.maxRequestTtlMs) + 240_000,
  );
  const nowFin = await waitUntilChainTimeMs(
    client,
    closeAfter,
    "FinalizeClose.closeAfter",
    closeWaitTimeoutMs,
  );
  const rFin = afterBc.readRes;
  const cfgFin = decodeConfigFromRead(rFin);
  const isCip68 = cfgFin.terms.shareProfile.kind === "Cip68Default";
  const metaUtxo = isCip68 ? await fetchLiveMetadataUtxo(ctx, vaultId, cfgFin) : undefined;
  const refName = isCip68 ? refNftNameOf(cfgFin.terms.shareProfile).toLowerCase() : null;
  const { upperAnchorMs: upperFin } = await getAnchoredNowMs(client);
  const finLower = nowFin - 5_000n > closeAfter ? nowFin - 5_000n : closeAfter + 1_000n;
  const rawFinUpper = (upperFin > finLower ? upperFin : finLower) + 110_000n;
  const maxFinSpan = cfgFin.terms.maxTxValidityMs - 2_000n;
  const finUpper =
    rawFinUpper - finLower > maxFinSpan ? finLower + maxFinSpan : rawFinUpper;

  const finalizePlan = buildFinalizeCloseTx({
    config: cfgFin,
    configUtxo: buildConfigUtxoFromRead(cfgFin, rFin),
    stateUtxo: buildStateUtxoFromRead(cfgFin, rFin),
    ...(metaUtxo ? { metadataUtxo: metaUtxo } : {}),
    sweepAddress: operator.address,
    signers: [operator.vkh],
    txLower: finLower,
    txUpper: finUpper,
    slotConfig: CARDANO_SLOT_CONFIGS.preview,
    globalRefs: ctx.mergedGlobalRefs(rFin, opts.globalRefsExtra),
  });
  const expectedBurnMint: Record<string, bigint> = {
    [assetKey(vaultId, TOKEN_STATE_HEX)]: -1n,
    [assetKey(vaultId, TOKEN_CONFIG_HEX)]: -1n,
    ...(refName !== null ? { [assetKey(vaultId, refName)]: -1n } : {}),
    ...(cfgFin.factoryPolicy !== null ? { [assetKey(cfgFin.factoryPolicy, vaultId)]: -1n } : {}),
  };
  const finalizeCloseTx = await buildVerifySubmit(
    ctx,
    operator,
    "Close.FinalizeClose",
    finalizePlan,
    {
      userCredentials: operator.wallet.userCredentials,
      allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
      expectedMint: expectedBurnMint,
      allowedSigners: [operator.vkh],
      allowedWithdrawZeroScripts: [cfgFin.modules.lifecycleLogic],
      networkId: 0,
      maxFeeLovelace: 5_000_000n,
    },
  );

  const [remSt, remCfg, remMeta, remFac, closedDetail] = await Promise.all([
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${TOKEN_STATE_HEX}?unspent`),
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${TOKEN_CONFIG_HEX}?unspent`),
    refName !== null
      ? kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${refName}?unspent`)
      : Promise.resolve<KupoMatchDto[]>([]),
    cfgFin.factoryPolicy !== null
      ? kupoJson<KupoMatchDto[]>(ctx, `/matches/${cfgFin.factoryPolicy}.${vaultId}?unspent`)
      : Promise.resolve<KupoMatchDto[]>([]),
    client.getVault(vaultId),
  ]);
  assert.equal(remSt.length, 0, "STATE beacon must be burned on-chain");
  assert.equal(remCfg.length, 0, "CONFIG beacon must be burned on-chain");
  if (refName !== null) {
    assert.equal(remMeta.length, 0, "CIP-68 (100) metadata beacon must be burned on-chain");
  }
  if (cfgFin.factoryPolicy !== null) {
    assert.equal(remFac.length, 0, "Factory registration beacon must be burned on-chain");
  }
  assert.equal(closedDetail.vault.status, "closed", "cvs-indexer must mark finalized vault closed");

  return { beginCloseTx, finalizeCloseTx };
}
