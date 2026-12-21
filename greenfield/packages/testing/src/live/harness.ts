// Shared Live Cardano Preview Integration Test Harness (`@cvs/testing/live`).
// Opt-in only (`LIVE_PREVIEW_E2E=1`): never runs in offline CI (`npm test`).
// Centralizes `.env` loading, Kupo/Ogmios/Indexer synchronization, live Blaze wallets,
// strict 1-for-1 on-chain vs. `cvs-indexer` reconciliation, and ephemeral vault cleanup.

import assert from "node:assert/strict";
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
export const GREENFIELD_ROOT = resolve(HARNESS_DIR, "../../../..");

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
  readonly indexerUrl: string;
  readonly keeperMetricsUrl: string;
  readonly kupoUrl: string;
  readonly kupoHeaders: Readonly<Record<string, string>>;
  readonly ogmiosUrl: string;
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

export async function loadLivePreviewContext(
  opts: LivePreviewOptions = {},
): Promise<LivePreviewContext> {
  const envFilePath = opts.envFilePath ?? join(GREENFIELD_ROOT, ".env");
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

  const kupoUrl = (mergedEnv["KUPO_URL"] ?? "").replace(/\/+$/, "");
  const ogmiosUrl = mergedEnv["OGMIOS_URL"] ?? "";
  const seedPhrase = mergedEnv["KEEPER_SEED_PHRASE"] ?? mergedEnv["DEPLOYER_SEED_PHRASE"] ?? "";
  if (!kupoUrl || !ogmiosUrl || !seedPhrase) {
    throw new Error(
      `Live Preview tests require KUPO_URL, OGMIOS_URL, and DEPLOYER_SEED_PHRASE (or KEEPER_SEED_PHRASE) in ${envFilePath} or process.env`,
    );
  }

  const indexerUrl = (
    opts.indexerUrl ??
    mergedEnv["CVS_INDEXER_URL"] ??
    mergedEnv["INDEXER_URL"] ??
    "http://127.0.0.1:18080"
  ).replace(/\/+$/, "");
  const keeperMetricsUrl =
    mergedEnv["CVS_KEEPER_METRICS_URL"] ?? "http://127.0.0.1:18082/metrics";
  const kupoHeaders: Record<string, string> = mergedEnv["KUPO_API_KEY"]
    ? { "dmtr-api-key": mergedEnv["KUPO_API_KEY"] }
    : {};
  const hmacSecret = mergedEnv["INTERNAL_NAV_HMAC_SECRET"] ?? "cvs-live-preview-dev-hmac-secret";

  const blueprintPath = opts.blueprintPath ?? join(GREENFIELD_ROOT, "contracts/plutus.json");
  const manifestPath = opts.manifestPath ?? join(GREENFIELD_ROOT, "deployments/preview.manifest.json");
  const blueprintRaw = readFileSync(blueprintPath, "utf8");
  const blueprint = loadCvsBlueprint(blueprintRaw);
  const blueprintHash = computeBlueprintHash(blueprintRaw);
  const compilerVersion = extractBlueprintCompilerVersion(blueprintRaw);
  const previewManifest = loadManifest(manifestPath);
  const baseGlobalRefs = toGlobalReferenceScripts(previewManifest);

  const tmpDir = mkdtempSync(join(tmpdir(), "cvs-live-preview-"));
  const emptyVaultsConfigPath = join(tmpDir, "keeper-vaults.json");
  writeFileSync(emptyVaultsConfigPath, JSON.stringify({ vaults: [] }), "utf8");

  const client = new CvsClient({ baseUrl: indexerUrl });
  const operatorIndex = mergedEnv["LIVE_PREVIEW_OPERATOR_INDEX"] ?? "1";
  const { config: operatorKeeperConfig } = parseKeeperCliConfig([], {
    ...mergedEnv,
    INDEXER_URL: indexerUrl,
    KEEPER_SEED_PHRASE: seedPhrase,
    KEEPER_ADDRESS_INDEX: operatorIndex,
    MANIFEST_PATH: manifestPath,
    KEEPER_VAULTS_CONFIG: emptyVaultsConfigPath,
  });
  const operator = await createLiveKeeperAdapter(operatorKeeperConfig);
  const operatorAddrBech32 = addressToTestnetBech32(operator.address);

  let stranger: LiveKeeperAdapterHandle | undefined;
  let strangerAddrBech32: string | undefined;
  if (opts.includeStranger) {
    const strangerIndex = mergedEnv["LIVE_PREVIEW_STRANGER_INDEX"] ?? "2";
    const { config: strangerCfg } = parseKeeperCliConfig([], {
      ...mergedEnv,
      INDEXER_URL: indexerUrl,
      KEEPER_SEED_PHRASE: seedPhrase,
      KEEPER_ADDRESS_INDEX: strangerIndex,
      MANIFEST_PATH: manifestPath,
      KEEPER_VAULTS_CONFIG: emptyVaultsConfigPath,
    });
    stranger = await createLiveKeeperAdapter(strangerCfg);
    strangerAddrBech32 = addressToTestnetBech32(stranger.address);
    assert.notEqual(
      stranger.vkh,
      operator.vkh,
      "Stranger wallet VKH must differ from operator wallet VKH",
    );
  }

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
    operator,
    operatorKeeperConfig,
    operatorAddrBech32,
    stranger,
    strangerAddrBech32,
    tmpDir,
    createDeployer(scratchManifestName = "ephemeral.manifest.json"): CvsDeployer {
      return new CvsDeployer({
        adapter: operator.adapter,
        blueprint,
        blueprintHash,
        compilerVersion,
        network: "preview",
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preview,
        payerAddress: operator.address,
        payerKeyHash: operator.vkh,
        holderAddress: operator.address,
        manifest: {
          ...previewManifest,
          holderAddressHex: encodeCardanoAddressHex(0, operator.address),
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
      const handles = stranger ? [operator.cleanup(), stranger.cleanup()] : [operator.cleanup()];
      await Promise.allSettled(handles);
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };

  return ctx;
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
  const pure = utxos
    .filter(
      (u) =>
        u.referenceScriptHash === null &&
        Object.keys(u.value.assets).length === 0 &&
        !excludeRefs.has(`${u.ref.transactionId.toLowerCase()}#${u.ref.outputIndex}`),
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
  const picked: Utxo[] = [];
  let sum = 0n;
  for (const u of utxos) {
    if (u.referenceScriptHash !== null) continue;
    const qty = u.value.assets[assetDotKey] ?? 0n;
    if (qty > 0n) {
      picked.push(u);
      sum += qty;
      if (sum >= minQty) break;
    }
  }
  if (sum < minQty) {
    throw new Error(`Insufficient asset ${assetDotKey} (${sum} < ${minQty}) on wallet`);
  }
  return picked;
}

export async function kupoJson<T>(ctx: LivePreviewContext, path: string): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${ctx.kupoUrl}${path}`, {
        headers: ctx.kupoHeaders,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Kupo ${path} HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 2_000));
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
  while (Date.now() < deadline) {
    const matches = await kupoJson<KupoMatchDto[]>(ctx, `/matches/${outputIndex}@${target}`);
    if (Array.isArray(matches) && matches.length > 0) {
      return {
        slot: Number(matches[0]!.created_at.slot_no),
        headerHash: matches[0]!.created_at.header_hash,
      };
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`Timed out waiting for tx ${target} confirmation on Kupo`);
}

export async function waitForIndexerSlot(
  client: CvsClient,
  minSlot: number,
  timeoutMs = 120_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await client.getStatus();
    if (st.indexedTip && st.indexedTip.slot >= minSlot) {
      return st.indexedTip.slot;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Timed out waiting for cvs-indexer to reach slot ${minSlot}`);
}

export async function getAnchoredNowMs(
  client: CvsClient,
): Promise<{ readonly nowMs: bigint; readonly tipMs: bigint; readonly tipSlot: number }> {
  const st = await client.getStatus();
  const tipSlot = st.chainTip?.slot ?? st.indexedTip?.slot ?? 0;
  const tipMs = slotToPosixMs(BigInt(tipSlot), CARDANO_SLOT_CONFIGS.preview);
  const hostMs = BigInt(Date.now());
  return {
    nowMs: hostMs < tipMs ? hostMs : tipMs,
    tipMs,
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
  while (Date.now() < deadline) {
    const { tipMs, nowMs } = await getAnchoredNowMs(client);
    if (tipMs >= targetMs + 5_000n && nowMs >= targetMs + 2_000n) {
      return nowMs;
    }
    const remMs = Number(targetMs + 5_000n - tipMs);
    await new Promise((r) => setTimeout(r, Math.min(12_000, Math.max(3_000, remMs))));
  }
  throw new Error(`Timed out waiting for Preview chain time >= ${targetMs} (${label})`);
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
    assets[k.toLowerCase()] = BigInt(v);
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

export async function runWorkerAndConfirm(
  ctx: LivePreviewContext,
  label: string,
  fn: () => Promise<WorkerOutcomeLike>,
): Promise<WorkerConfirmedSummary> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fn();
    if (res.kind !== "submitted" || !res.txHash) {
      const detail = res.error ?? res.reason ?? "";
      if (attempt < 3 && /timed out/i.test(detail)) {
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
      throw new Error(`${label} did not submit: ${JSON.stringify(res)}`);
    }
    try {
      const confirmed = await waitForTxConfirmedOnKupo(ctx, res.txHash, 0, 120_000);
      await waitForIndexerSlot(ctx.client, confirmed.slot);
      return {
        txHash: res.txHash,
        slot: confirmed.slot,
        action: res.action,
        itemCount: res.itemCount,
      };
    } catch (waitErr) {
      if (attempt < 3 && /Timed out waiting for tx/i.test(String(waitErr))) {
        continue;
      }
      throw waitErr;
    }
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
  const total = utxos.reduce((acc, u) => acc + u.value.lovelace, 0n);
  if (total >= minLovelace) return null;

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
  const evaluated = await fromHandle.adapter.buildAndEvaluate(fundPlan);
  const signed = await fromHandle.adapter.signTx(evaluated);
  const txHash = await fromHandle.adapter.submitTx(signed);
  await waitForTxConfirmedOnKupo(ctx, txHash, 0);
  return txHash;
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
    (acc, u) => acc + BigInt(u.value.assets?.[dotKey] ?? 0),
    0n,
  );
  if (existingQty >= minAmount) {
    return { policyId, nameHex, dotKey, balance: existingQty, mintTxHash: null };
  }

  const bridge = await createOgmiosKupmiosBridge(ctx.ogmiosUrl);
  try {
    const provider = new Kupmios(
      ctx.kupoUrl,
      bridge as unknown as ConstructorParameters<typeof Kupmios>[1],
    );
    const { wallet: hotWallet } = await buildWalletFromConfig(ctx.operatorKeeperConfig, provider);
    const blaze = await Blaze.from(provider, hotWallet);
    const mintMap = new Map([[Core.AssetName(nameHex), minAmount]]);
    const tx = await blaze
      .newTransaction()
      .addMint(Core.PolicyId(policyId), mintMap)
      .provideScript(scriptObj)
      .addRequiredSigner(Core.Ed25519KeyHashHex(ctx.operator.vkh))
      .complete();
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

  // Strict 1-for-1 on-chain vs. cvs-indexer parity assertions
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
  assert.equal(idxState.sequence, onChainState.sequence, `[${label}] sequence mismatch`);
  assert.equal(idxState.idleAssets, onChainState.idleAssets, `[${label}] idleAssets mismatch`);
  assert.equal(idxState.economicSupply, onChainState.economicSupply, `[${label}] economicSupply mismatch`);
  assert.equal(idxState.storageLovelace, onChainState.storageLovelace, `[${label}] storageLovelace mismatch`);
  assert.equal(idxState.health.kind, onChainState.health.kind, `[${label}] health mismatch`);
  assert.equal(idxState.pause?.flags ?? 0, onChainState.pause?.flags ?? 0, `[${label}] pause mismatch`);
  assert.equal(idxConfig.configVersion, onChainConfig.configVersion, `[${label}] configVersion mismatch`);
  assert.equal(idxConfig.terms.fees.exitBps, onChainConfig.terms.fees.exitBps, `[${label}] exitBps mismatch`);

  // Physical conservation on STATE UTxO (ADA vs NativeAsset)
  let underlyingDotKey: string | null = null;
  if (onChainConfig.terms.underlying.kind === "Ada") {
    assert.equal(
      BigInt(stRaw.value.coins),
      onChainState.idleAssets + onChainState.storageLovelace,
      `[${label}] physical ADA STATE lovelace != idleAssets + storageLovelace`,
    );
  } else {
    underlyingDotKey = `${onChainConfig.terms.underlying.policy.toLowerCase()}.${onChainConfig.terms.underlying.name.toLowerCase()}`;
    assert.equal(
      BigInt(stRaw.value.coins),
      onChainState.storageLovelace,
      `[${label}] NativeAsset STATE lovelace != storageLovelace`,
    );
    const physicalUnderlying = BigInt(stRaw.value.assets?.[underlyingDotKey] ?? 0);
    assert.equal(
      physicalUnderlying,
      onChainState.idleAssets,
      `[${label}] NativeAsset STATE token balance != idleAssets`,
    );
  }

  // ManagedVault & Tier-2 Epoch parity
  if (onChainState.managed !== null) {
    assert.equal(
      idxState.managed?.strategyNonce,
      onChainState.managed.strategyNonce,
      `[${label}] strategyNonce mismatch`,
    );
    assert.equal(
      idxState.managed?.positionSlots.length,
      onChainState.managed.positionSlots.length,
      `[${label}] openSlots mismatch`,
    );
  }
  if (onChainState.epoch !== null) {
    assert.ok(idxState.epoch !== null, `[${label}] indexer missing epoch state`);
    assert.equal(idxState.epoch.epochId, onChainState.epoch.epochId, `[${label}] epochId mismatch`);
    assert.equal(idxState.epoch.phase, onChainState.epoch.phase, `[${label}] epoch.phase mismatch`);
    assert.equal(
      idxState.epoch.totalSealedDeposits,
      onChainState.epoch.totalSealedDeposits,
      `[${label}] totalSealedDeposits mismatch`,
    );
    assert.equal(
      idxState.epoch.settledDeposits,
      onChainState.epoch.settledDeposits,
      `[${label}] settledDeposits mismatch`,
    );
    assert.equal(
      idxState.epoch.totalSealedRedemptions,
      onChainState.epoch.totalSealedRedemptions,
      `[${label}] totalSealedRedemptions mismatch`,
    );
    assert.equal(
      idxState.epoch.settledRedemptions,
      onChainState.epoch.settledRedemptions,
      `[${label}] settledRedemptions mismatch`,
    );
  }

  const { dotKey: shareDotKey } = shareAssetKeyParts(vaultId, onChainConfig.terms.shareProfile);
  const operatorLovelace = opUtxos.reduce((acc, u) => acc + BigInt(u.value.coins), 0n);
  const operatorShares = opUtxos.reduce(
    (acc, u) => acc + BigInt(u.value.assets?.[shareDotKey] ?? 0),
    0n,
  );
  const operatorUnderlying =
    underlyingDotKey !== null
      ? opUtxos.reduce((acc, u) => acc + BigInt(u.value.assets?.[underlyingDotKey] ?? 0), 0n)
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
  const { nowMs: nowBc } = await getAnchoredNowMs(client);
  const bcLower = nowBc - 15_000n;
  const bcUpper = nowBc + 60_000n;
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
    const remShares = afterBc.onChainState.economicSupply;
    const shareParts = shareAssetKeyParts(vaultId, afterBc.onChainConfig.terms.shareProfile);
    const allUtxos = await operator.adapter.getUtxosAt(operator.address);
    const shareInputs = pickAssetInputs(allUtxos, shareParts.dotKey, remShares);
    const extraAda =
      afterBc.onChainConfig.terms.underlying.kind === "NativeAsset"
        ? pickAdaInputs(allUtxos, 5_000_000n)
        : [];
    const valInfo = opts.valuation ? await opts.valuation() : null;
    const { nowMs: nowDr } = await getAnchoredNowMs(client);
    const syncLogic = afterBc.onChainConfig.modules.syncLogic;
    assert.ok(syncLogic, "Full drain requires syncLogic module");

    const drainPlan = buildSyncTx({
      config: afterBc.onChainConfig,
      configRef: buildConfigRefFromRead(afterBc.readRes),
      stateUtxo: buildStateUtxoFromRead(afterBc.onChainConfig, afterBc.readRes),
      state: afterBc.onChainState,
      op: {
        kind: "Redeem",
        exactShares: remShares,
        minAssets:
          afterBc.onChainState.idleAssets > 5_000n
            ? afterBc.onChainState.idleAssets - 5_000n
            : 1n,
      },
      receiver: operator.address,
      receiverLovelace: 2_000_000n,
      userInputs: [...shareInputs, ...extraAda],
      valuation: valInfo?.valuation,
      txLower: valInfo ? valInfo.txLower : nowDr - 15_000n,
      txUpper: valInfo ? valInfo.txUpper : nowDr + 100_000n,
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
      networkId: 0,
      maxFeeLovelace: 5_000_000n,
    });
    afterBc = await reconcileVaultOnChain(ctx, vaultId, "Close.AfterFullDrain", {
      supply: 0n,
      healthKind: "Closing",
    });
  }

  const nowFin = await waitUntilChainTimeMs(client, closeAfter, "FinalizeClose.closeAfter");
  const rFin = afterBc.readRes;
  const cfgFin = decodeConfigFromRead(rFin);
  const metaUtxo = await fetchLiveMetadataUtxo(ctx, vaultId, cfgFin);
  const refName = refNftNameOf(cfgFin.terms.shareProfile).toLowerCase();
  const finLower = nowFin - 5_000n > closeAfter ? nowFin - 5_000n : closeAfter + 1_000n;

  const finalizePlan = buildFinalizeCloseTx({
    config: cfgFin,
    configUtxo: buildConfigUtxoFromRead(cfgFin, rFin),
    stateUtxo: buildStateUtxoFromRead(cfgFin, rFin),
    metadataUtxo: metaUtxo,
    sweepAddress: operator.address,
    signers: [operator.vkh],
    txLower: finLower,
    txUpper: finLower + 110_000n,
    slotConfig: CARDANO_SLOT_CONFIGS.preview,
    globalRefs: ctx.mergedGlobalRefs(rFin, opts.globalRefsExtra),
  });
  const finalizeCloseTx = await buildVerifySubmit(
    ctx,
    operator,
    "Close.FinalizeClose",
    finalizePlan,
    {
      userCredentials: operator.wallet.userCredentials,
      allowedUserStakeCredentials: operator.wallet.allowedUserStakeCredentials,
      expectedMint: {
        [assetKey(vaultId, TOKEN_STATE_HEX)]: -1n,
        [assetKey(vaultId, TOKEN_CONFIG_HEX)]: -1n,
        [assetKey(vaultId, refName)]: -1n,
      },
      allowedSigners: [operator.vkh],
      allowedWithdrawZeroScripts: [cfgFin.modules.lifecycleLogic],
      networkId: 0,
      maxFeeLovelace: 5_000_000n,
    },
  );

  const [remSt, remCfg, remMeta, closedDetail] = await Promise.all([
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${TOKEN_STATE_HEX}?unspent`),
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${TOKEN_CONFIG_HEX}?unspent`),
    kupoJson<KupoMatchDto[]>(ctx, `/matches/${vaultId}.${refName}?unspent`),
    client.getVault(vaultId),
  ]);
  assert.equal(remSt.length, 0, "STATE beacon must be burned on-chain");
  assert.equal(remCfg.length, 0, "CONFIG beacon must be burned on-chain");
  assert.equal(remMeta.length, 0, "CIP-68 (100) metadata beacon must be burned on-chain");
  assert.equal(closedDetail.vault.status, "closed", "cvs-indexer must mark finalized vault closed");

  return { beginCloseTx, finalizeCloseTx };
}
