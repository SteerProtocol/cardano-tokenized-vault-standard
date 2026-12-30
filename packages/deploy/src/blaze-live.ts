// Live Cardano Testnet/Mainnet Wiring:
// - Real `@blaze-cardano/sdk` (`Blaze`, `Core`, `Blockfrost`, `Kupmios`, `HotWallet`, `HotSingleWallet`)
// - Real `@cardano-ogmios/client` (`createConnectionObject`, `createInteractionContext`,
//   `createTransactionSubmissionClient`, `createLedgerStateQueryClient`, `getServerHealth`)

import {
  Blaze,
  Blockfrost,
  ColdWallet,
  Core,
  HotSingleWallet,
  HotWallet,
  Kupmios,
  type NetworkName,
  type Provider,
  type Wallet,
} from "@blaze-cardano/sdk";
import {
  LedgerStateQuery,
  TransactionSubmission,
  createConnectionObject,
  createInteractionContext,
  createLedgerStateQueryClient,
  createTransactionSubmissionClient,
  getServerHealth,
  type Connection,
  type InteractionContext,
  type ServerHealth,
} from "@cardano-ogmios/client";
import type { Address, Hash28, Hash32, HexString, OutputReference } from "@cvs/core";
import {
  BlazeTxAdapter,
  CARDANO_SLOT_CONFIGS,
  createBlazeCoreBridge,
  decodeCardanoAddressHex,
  encodeCardanoAddressHex,
  type BlazeCoreBridge,
  type BlazeCoreModuleLike,
  type BlazeInstanceLike,
  type CardanoNetworkId,
  type ExUnits,
  type SlotConfig,
  type Utxo,
} from "@cvs/tx";
import {
  DeploymentNetworkSchema,
  networkIdForDeploymentNetwork,
  outRefKey,
  type DeploymentNetwork,
  type OutRefQueryCapableAdapter,
} from "./manifest.ts";

// ----------------------------------------------------------------------------
// Real `@blaze-cardano/sdk` Core Bridge
// ----------------------------------------------------------------------------

/**
 * Create a production `BlazeCoreBridge` wired directly to the installed `@blaze-cardano/sdk` `Core`.
 */
export function createSdkBlazeCoreBridge(): BlazeCoreBridge {
  return createBlazeCoreBridge(Core as unknown as BlazeCoreModuleLike);
}

// ----------------------------------------------------------------------------
// Environment Configuration Loader
// ----------------------------------------------------------------------------

export interface LiveDeployEnvConfig {
  readonly network: DeploymentNetwork;
  readonly networkId: CardanoNetworkId;
  readonly networkMagic?: number;
  readonly networkDomain?: Hash32;
  readonly slotConfig: SlotConfig;
  readonly blockfrostProjectId?: string;
  readonly blockfrostUrl?: string;
  readonly ogmiosUrl?: string;
  readonly kupoUrl?: string;
  readonly deployerSeedPhrase?: string;
  readonly deployerPrivateKeyHex?: string;
  readonly holderAddressBech32?: string;
  readonly manifestPath?: string;
}

const UINT32_MAX_BIGINT = 4_294_967_295n;
const HASH32_HEX_RE = /^[0-9a-fA-F]{64}$/;

function readOptionalEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function parseOptionalNetworkMagic(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = readOptionalEnv(env, key);
  if (raw === undefined) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new Error(`Invalid ${key}="${raw}": expected uint32 integer 0..4294967295`);
  }
  const value = BigInt(raw);
  if (value < 0n || value > UINT32_MAX_BIGINT) {
    throw new Error(`Invalid ${key}="${raw}": expected uint32 integer 0..4294967295`);
  }
  return Number(value);
}

function parseOptionalNetworkDomain(env: NodeJS.ProcessEnv, key: string): Hash32 | undefined {
  const raw = readOptionalEnv(env, key);
  if (raw === undefined) return undefined;
  if (!HASH32_HEX_RE.test(raw)) {
    throw new Error(`Invalid ${key}="${raw}": expected 64-character hex string (Hash32)`);
  }
  return raw.toLowerCase();
}

function parseOptionalCustomSlotBigInt(
  env: NodeJS.ProcessEnv,
  key: string,
  minValue: bigint,
): bigint | undefined {
  const raw = readOptionalEnv(env, key);
  if (raw === undefined) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new Error(`Invalid ${key}="${raw}": expected non-negative base-10 integer`);
  }
  const value = BigInt(raw);
  if (value < minValue) {
    throw new Error(`Invalid ${key}="${raw}": must be >= ${minValue.toString()}`);
  }
  return value;
}

/**
 * Resolve Shelley-era `SlotConfig` for a deployment network.
 * For `"custom"` networks, defaults to `CARDANO_SLOT_CONFIGS.preview` and applies any
 * explicit `customOverrides` (`CVS_CUSTOM_SLOT_ZERO_MS`, `CVS_CUSTOM_SLOT_LENGTH_MS`, `CVS_CUSTOM_ZERO_SLOT`).
 */
export function slotConfigForNetwork(
  network: DeploymentNetwork,
  networkId: CardanoNetworkId,
  customOverrides?: Partial<SlotConfig>,
): SlotConfig {
  if (network === "mainnet" || networkId === 1) return CARDANO_SLOT_CONFIGS.mainnet;
  if (network === "preprod") return CARDANO_SLOT_CONFIGS.preprod;
  if (network === "preview") return CARDANO_SLOT_CONFIGS.preview;
  return {
    zeroTimeMs: customOverrides?.zeroTimeMs ?? CARDANO_SLOT_CONFIGS.preview.zeroTimeMs,
    zeroSlot: customOverrides?.zeroSlot ?? CARDANO_SLOT_CONFIGS.preview.zeroSlot,
    slotLengthMs: customOverrides?.slotLengthMs ?? CARDANO_SLOT_CONFIGS.preview.slotLengthMs,
  };
}

export function normalizeBlockfrostUrl(url: string): string {
  return `${url.trim().replace(/\/+$/, "")}/`;
}

export function normalizeKupoUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function validateHolderAddressForNetwork(
  holderAddressBech32: string,
  expectedNetworkId: CardanoNetworkId,
  networkLabel?: string,
): Address {
  const holderCore = Core.Address.fromBech32(holderAddressBech32.trim());
  const decoded = decodeCardanoAddressHex(holderCore.toBytes());
  if (decoded.networkId !== expectedNetworkId) {
    const label = networkLabel ? ` for network "${networkLabel}"` : "";
    throw new Error(
      `Holder address network mismatch: decoded networkId=${decoded.networkId}, expected ${expectedNetworkId}${label}`,
    );
  }
  return decoded.address;
}

export function loadLiveDeployEnv(env: NodeJS.ProcessEnv = process.env): LiveDeployEnvConfig {
  const rawNet = (readOptionalEnv(env, "CVS_NETWORK") ?? "preview").toLowerCase();
  const network = DeploymentNetworkSchema.parse(rawNet);
  const networkId = networkIdForDeploymentNetwork(network);
  const networkMagic = parseOptionalNetworkMagic(env, "CVS_NETWORK_MAGIC");
  const networkDomain = parseOptionalNetworkDomain(env, "CVS_NETWORK_DOMAIN");
  const customZeroTimeMs = parseOptionalCustomSlotBigInt(env, "CVS_CUSTOM_SLOT_ZERO_MS", 0n);
  const customSlotLengthMs = parseOptionalCustomSlotBigInt(env, "CVS_CUSTOM_SLOT_LENGTH_MS", 1n);
  const customZeroSlot = parseOptionalCustomSlotBigInt(env, "CVS_CUSTOM_ZERO_SLOT", 0n);
  const slotConfig = slotConfigForNetwork(network, networkId, {
    ...(customZeroTimeMs !== undefined ? { zeroTimeMs: customZeroTimeMs } : {}),
    ...(customSlotLengthMs !== undefined ? { slotLengthMs: customSlotLengthMs } : {}),
    ...(customZeroSlot !== undefined ? { zeroSlot: customZeroSlot } : {}),
  });

  const blockfrostProjectId = readOptionalEnv(env, "BLOCKFROST_PROJECT_ID");
  const rawBlockfrostUrl = readOptionalEnv(env, "BLOCKFROST_URL");
  const blockfrostUrl = rawBlockfrostUrl ? normalizeBlockfrostUrl(rawBlockfrostUrl) : undefined;
  const ogmiosUrl = readOptionalEnv(env, "OGMIOS_URL");
  const rawKupoUrl = readOptionalEnv(env, "KUPO_URL");
  const kupoUrl = rawKupoUrl ? normalizeKupoUrl(rawKupoUrl) : undefined;
  const deployerSeedPhrase = readOptionalEnv(env, "DEPLOYER_SEED_PHRASE");
  const deployerPrivateKeyHex = readOptionalEnv(env, "DEPLOYER_PRIVATE_KEY_HEX");
  const holderAddressBech32 = readOptionalEnv(env, "HOLDER_ADDRESS_BECH32");
  const manifestPath = readOptionalEnv(env, "MANIFEST_PATH");

  if (holderAddressBech32) {
    validateHolderAddressForNetwork(holderAddressBech32, networkId, network);
  }

  return {
    network,
    networkId,
    ...(networkMagic !== undefined ? { networkMagic } : {}),
    ...(networkDomain !== undefined ? { networkDomain } : {}),
    slotConfig,
    ...(blockfrostProjectId ? { blockfrostProjectId } : {}),
    ...(blockfrostUrl ? { blockfrostUrl } : {}),
    ...(ogmiosUrl ? { ogmiosUrl } : {}),
    ...(kupoUrl ? { kupoUrl } : {}),
    ...(deployerSeedPhrase ? { deployerSeedPhrase } : {}),
    ...(deployerPrivateKeyHex ? { deployerPrivateKeyHex } : {}),
    ...(holderAddressBech32 ? { holderAddressBech32 } : {}),
    ...(manifestPath ? { manifestPath } : {}),
  };
}

// ----------------------------------------------------------------------------
// Live `@cardano-ogmios/client` Helper
// ----------------------------------------------------------------------------

export interface WaitForConfirmationOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly outputIndex?: number;
}

export interface OgmiosLiveHelper {
  readonly connection: Connection;
  healthCheck(): Promise<ServerHealth>;
  evaluateTransaction(txHex: HexString): Promise<Readonly<Record<string, ExUnits>>>;
  submitTransaction(txHex: HexString): Promise<Hash32>;
  isStakeCredentialRegistered(scriptHash: Hash28): Promise<boolean>;
  waitForTxConfirmation(txHash: Hash32, opts?: WaitForConfirmationOptions): Promise<boolean>;
  close(): Promise<void>;
}

function parseOgmiosUrlToConnection(ogmiosUrl: string): Connection {
  const parsed = new URL(ogmiosUrl);
  if (
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:" &&
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:"
  ) {
    throw new Error(
      `Unsupported Ogmios URL protocol "${parsed.protocol}": expected ws:, wss:, http:, or https:`,
    );
  }
  const tls = parsed.protocol === "wss:" || parsed.protocol === "https:";
  const httpProto = tls ? "https:" : "http:";
  const wsProto = tls ? "wss:" : "ws:";
  const pathSuffix = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  const search = parsed.search;
  const authPrefix =
    parsed.username.length > 0 || parsed.password.length > 0
      ? `${parsed.username}${parsed.password.length > 0 ? `:${parsed.password}` : ""}@`
      : "";
  // `parsed.host` preserves explicit ports and brackets IPv6 literals cleanly.
  const authority = `${authPrefix}${parsed.host}`;
  return createConnectionObject({
    address: {
      http: `${httpProto}//${authority}${pathSuffix}`,
      webSocket: `${wsProto}//${authority}${pathSuffix}${search}`,
    },
  });
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isSocketOpen(socket: InteractionContext["socket"] | undefined | null): boolean {
  return socket !== undefined && socket !== null && socket.readyState === socket.OPEN;
}

function shouldResetOgmiosConnection(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "").toLowerCase()
      : "";
  return (
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("websocket") ||
    msg.includes("socket") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("epipe") ||
    msg.includes("broken pipe") ||
    msg.includes("connection closed") ||
    msg.includes("not open") ||
    msg.includes("closed before") ||
    msg.includes("network error") ||
    msg.includes("fetch failed") ||
    code === "econnreset" ||
    code === "econnrefused" ||
    code === "epipe" ||
    code === "etimedout"
  );
}

function wrapProviderWithTimeout(provider: Provider, timeoutMs: number): Provider {
  const wrappedMethods = new Set<string>([
    "getParameters",
    "getUnspentOutputs",
    "getUnspentOutputsWithAsset",
    "getUnspentOutputByNFT",
    "resolveUnspentOutputs",
    "resolveDatum",
    "postTransactionToChain",
    "evaluateTransaction",
  ]);
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === "string" && typeof value === "function" && wrappedMethods.has(prop)) {
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            return withTimeout(result as Promise<unknown>, timeoutMs, `Provider.${prop}`);
          }
          return result;
        };
      }
      return value;
    },
  });
}

function normalizeOgmiosPurpose(purpose: string): string {
  const lower = purpose.toLowerCase();
  if (lower === "publish") return "cert";
  return lower;
}

function closeSocketQuietly(socket: InteractionContext["socket"] | undefined | null): void {
  if (!socket) return;
  try {
    if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
      socket.close();
    }
  } catch {
    // ignore socket close errors
  }
}

async function closeSocketWithTimeout(
  socket: InteractionContext["socket"] | undefined | null,
  timeoutMs = 1500,
): Promise<void> {
  if (!socket || socket.readyState === socket.CLOSED) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const cleanup = (): void => {
      if (typeof socket.off === "function") {
        socket.off("close", onClose);
      } else if (typeof socket.removeListener === "function") {
        socket.removeListener("close", onClose);
      } else if (typeof socket.removeEventListener === "function") {
        socket.removeEventListener("close", onClose);
      }
      clearTimeout(timer);
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      finish();
    };
    const timer = setTimeout(() => {
      if (socket.readyState !== socket.CLOSED && typeof socket.terminate === "function") {
        try {
          socket.terminate();
        } catch {
          // ignore socket terminate errors
        }
      }
      finish();
    }, timeoutMs);

    if (typeof socket.once === "function") {
      socket.once("close", onClose);
    } else if (typeof socket.addEventListener === "function") {
      socket.addEventListener("close", onClose, { once: true });
    }

    if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
      try {
        socket.close();
      } catch {
        if (Number(socket.readyState) !== socket.CLOSED && typeof socket.terminate === "function") {
          try {
            socket.terminate();
          } catch {
            // ignore socket terminate errors
          }
        }
        finish();
        return;
      }
    }

    if (socket.readyState === socket.CLOSED) {
      finish();
    }
  });
}

export function createOgmiosLiveHelper(
  ogmiosUrl: string,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): OgmiosLiveHelper {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let closed = false;
  let contextPromise: Promise<InteractionContext> | null = null;
  let activeContext: InteractionContext | null = null;
  let txSubmitClient: TransactionSubmission.TransactionSubmissionClient | null = null;
  let lsqClient: LedgerStateQuery.LedgerStateQueryClient | null = null;

  function resetContext(
    ctxToClose?: InteractionContext | null,
    expectedPromise?: Promise<InteractionContext>,
  ): void {
    if (expectedPromise !== undefined && contextPromise !== expectedPromise) {
      if (ctxToClose) closeSocketQuietly(ctxToClose.socket);
      return;
    }
    const ctx = ctxToClose ?? activeContext;
    contextPromise = null;
    activeContext = null;
    txSubmitClient = null;
    lsqClient = null;
    if (ctx) {
      closeSocketQuietly(ctx.socket);
    }
  }

  async function ensureContext(): Promise<InteractionContext> {
    if (closed) {
      throw new Error("Ogmios live helper is closed");
    }
    if (activeContext && !isSocketOpen(activeContext.socket)) {
      resetContext(activeContext);
    }
    if (!contextPromise) {
      let resolvedCtx: InteractionContext | null = null;
      let errored = false;
      let pending: Promise<InteractionContext> | null = null;
      pending = createInteractionContext(
        () => {
          errored = true;
          if (contextPromise === pending) {
            contextPromise = null;
            activeContext = null;
            txSubmitClient = null;
            lsqClient = null;
          }
          if (resolvedCtx) {
            closeSocketQuietly(resolvedCtx.socket);
          }
        },
        () => {
          errored = true;
          if (contextPromise === pending) {
            contextPromise = null;
            activeContext = null;
            txSubmitClient = null;
            lsqClient = null;
          }
        },
        { connection },
      ).then(
        (ctx) => {
          resolvedCtx = ctx;
          if (errored || !isSocketOpen(ctx.socket)) {
            closeSocketQuietly(ctx.socket);
            if (contextPromise === pending) {
              contextPromise = null;
              activeContext = null;
              txSubmitClient = null;
              lsqClient = null;
            }
            throw new Error("Ogmios interaction context closed before ready");
          }
          return ctx;
        },
        (err) => {
          if (contextPromise === pending) {
            contextPromise = null;
            activeContext = null;
            txSubmitClient = null;
            lsqClient = null;
          }
          throw err;
        },
      );
      contextPromise = pending;
    }
    const activePromise = contextPromise;
    let ctx: InteractionContext;
    try {
      ctx = await withTimeout(activePromise, rpcTimeoutMs, "Ogmios createInteractionContext");
    } catch (err) {
      resetContext(null, activePromise);
      void activePromise.then((lateCtx) => closeSocketQuietly(lateCtx.socket), () => {});
      throw err;
    }
    if (closed) {
      await closeSocketWithTimeout(ctx.socket);
      throw new Error("Ogmios live helper is closed");
    }
    if (contextPromise !== activePromise || !isSocketOpen(ctx.socket)) {
      resetContext(ctx, activePromise);
      throw new Error("Ogmios interaction context is not open");
    }
    activeContext = ctx;
    return ctx;
  }

  async function getTxSubmitClient(): Promise<TransactionSubmission.TransactionSubmissionClient> {
    if (txSubmitClient && !isSocketOpen(activeContext?.socket)) {
      resetContext(activeContext);
    }
    if (!txSubmitClient) {
      const ctx = await ensureContext();
      txSubmitClient = await withTimeout(
        createTransactionSubmissionClient(ctx),
        rpcTimeoutMs,
        "Ogmios createTransactionSubmissionClient",
      );
    }
    return txSubmitClient;
  }

  async function getLsqClient(): Promise<LedgerStateQuery.LedgerStateQueryClient> {
    if (lsqClient && !isSocketOpen(activeContext?.socket)) {
      resetContext(activeContext);
    }
    if (!lsqClient) {
      const ctx = await ensureContext();
      lsqClient = await withTimeout(
        createLedgerStateQueryClient(ctx),
        rpcTimeoutMs,
        "Ogmios createLedgerStateQueryClient",
      );
    }
    return lsqClient;
  }

  return {
    connection,

    async healthCheck(): Promise<ServerHealth> {
      return withTimeout(getServerHealth({ connection }), rpcTimeoutMs, "Ogmios getServerHealth");
    },

    async evaluateTransaction(txHex: HexString): Promise<Readonly<Record<string, ExUnits>>> {
      try {
        const client = await getTxSubmitClient();
        const results = await withTimeout(
          client.evaluateTransaction(txHex),
          rpcTimeoutMs,
          "Ogmios evaluateTransaction",
        );
        const out: Record<string, ExUnits> = {};
        for (const item of results) {
          const tag = normalizeOgmiosPurpose(item.validator.purpose);
          out[`${tag}:${item.validator.index}`] = {
            mem: BigInt(item.budget.memory),
            steps: BigInt(item.budget.cpu),
          };
        }
        return out;
      } catch (err) {
        if (shouldResetOgmiosConnection(err) || !isSocketOpen(activeContext?.socket)) {
          resetContext(activeContext);
        }
        throw err;
      }
    },

    async submitTransaction(txHex: HexString): Promise<Hash32> {
      try {
        const client = await getTxSubmitClient();
        const txId = await withTimeout(
          client.submitTransaction(txHex),
          rpcTimeoutMs,
          "Ogmios submitTransaction",
        );
        return String(txId).toLowerCase();
      } catch (err) {
        if (shouldResetOgmiosConnection(err) || !isSocketOpen(activeContext?.socket)) {
          resetContext(activeContext);
        }
        throw err;
      }
    },

    async isStakeCredentialRegistered(scriptHash: Hash28): Promise<boolean> {
      try {
        const client = await getLsqClient();
        const target = scriptHash.toLowerCase();
        // Do NOT call acquireLedgerState(tip) here: Ogmios v6 evaluates unacquired queries
        // directly against the live advancing tip, whereas acquiring pins the LSQ snapshot!
        const summaries = await withTimeout(
          client.rewardAccountSummaries({ scripts: [target] }),
          rpcTimeoutMs,
          "Ogmios rewardAccountSummaries",
        );
        return summaries.some((s) => s.credential.toLowerCase() === target);
      } catch (err) {
        if (shouldResetOgmiosConnection(err) || !isSocketOpen(activeContext?.socket)) {
          resetContext(activeContext);
        }
        throw err;
      }
    },

    async waitForTxConfirmation(
      txHash: Hash32,
      opts: WaitForConfirmationOptions = {},
    ): Promise<boolean> {
      const timeoutMs = opts.timeoutMs ?? 120_000;
      const pollIntervalMs = opts.pollIntervalMs ?? 5_000;
      const outputIndex = opts.outputIndex ?? 0;
      const target = txHash.toLowerCase();
      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        try {
          const client = await getLsqClient();
          // Unacquired Ogmios v6 LSQ queries always read the live advancing chain tip.
          const utxos = await withTimeout(
            client.utxo({
              outputReferences: [{ transaction: { id: target }, index: outputIndex }],
            }),
            Math.min(rpcTimeoutMs, Math.max(1_000, deadline - Date.now())),
            "Ogmios lsq.utxo",
          );
          if (utxos.length > 0) {
            return true;
          }
        } catch (err) {
          if (shouldResetOgmiosConnection(err) || !isSocketOpen(activeContext?.socket)) {
            resetContext(activeContext);
          }
          // retry until deadline
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      return false;
    },

    async close(): Promise<void> {
      closed = true;
      const toCloseTx = txSubmitClient;
      const toCloseLsq = lsqClient;
      const pendingCtx = contextPromise;
      txSubmitClient = null;
      lsqClient = null;
      contextPromise = null;
      activeContext = null;
      if (toCloseTx) {
        try {
          await toCloseTx.shutdown();
        } catch {
          // ignore shutdown error
        }
      }
      if (toCloseLsq) {
        try {
          await toCloseLsq.shutdown();
        } catch {
          // ignore shutdown error
        }
      }
      if (pendingCtx) {
        try {
          const ctx = await pendingCtx;
          await closeSocketWithTimeout(ctx.socket);
        } catch {
          // ignore if context failed to connect or socket already closed
        }
      }
    },
  };
}

// ----------------------------------------------------------------------------
// Live `@blaze-cardano/sdk` Adapter Factory
// ----------------------------------------------------------------------------

function blockfrostNetworkName(network: DeploymentNetwork): NetworkName {
  if (network === "mainnet") return "cardano-mainnet";
  if (network === "preprod") return "cardano-preprod";
  if (network === "preview") return "cardano-preview";
  return "unknown";
}

export interface LiveBlazeAdapterHandle {
  readonly adapter: BlazeTxAdapter;
  readonly payerAddress: Address;
  readonly payerKeyHash: Hash28;
  readonly holderAddress: Address;
  readonly ogmios?: OgmiosLiveHelper;
  readonly awaitConfirmation: (txHash: Hash32, timeoutMs?: number) => Promise<void>;
  cleanup(): Promise<void>;
}

export interface ReadOnlyLiveBlazeAdapterHandle {
  readonly adapter: BlazeTxAdapter;
  readonly ogmios?: OgmiosLiveHelper;
  readonly awaitConfirmation: (txHash: Hash32, timeoutMs?: number) => Promise<void>;
  cleanup(): Promise<void>;
}

export interface OgmiosKupmiosBridge {
  readonly url: string;
  queryLedgerStateProtocolParameters(): Promise<
    Awaited<ReturnType<typeof LedgerStateQuery.protocolParameters>>
  >;
  submitTransaction(tx: { readonly cbor: string }): Promise<{
    readonly transaction: { readonly id: string };
  }>;
  evaluateTransaction(
    tx: { readonly cbor: string },
    additionalUtxos?: Parameters<typeof TransactionSubmission.evaluateTransaction>[2],
  ): Promise<Awaited<ReturnType<typeof TransactionSubmission.evaluateTransaction>>>;
  close(): Promise<void>;
}

/**
 * Lightweight `@cardano-ogmios/client` bridge implementing the 3 Ogmios RPC methods
 * (`queryLedgerStateProtocolParameters`, `submitTransaction`, `evaluateTransaction`)
 * consumed by `@blaze-cardano/sdk`'s `Kupmios` provider.
 */
export async function createOgmiosKupmiosBridge(
  ogmiosUrl: string,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): Promise<OgmiosKupmiosBridge> {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let closed = false;
  let contextPromise: Promise<InteractionContext> | null = null;
  let activeContext: InteractionContext | null = null;

  function resetContext(
    ctxToClose?: InteractionContext | null,
    expectedPromise?: Promise<InteractionContext>,
  ): void {
    if (expectedPromise !== undefined && contextPromise !== expectedPromise) {
      if (ctxToClose) closeSocketQuietly(ctxToClose.socket);
      return;
    }
    const ctx = ctxToClose ?? activeContext;
    contextPromise = null;
    activeContext = null;
    if (ctx) {
      closeSocketQuietly(ctx.socket);
    }
  }

  async function ensureContext(allowReconnect = true): Promise<InteractionContext> {
    if (closed) {
      throw new Error("Ogmios Kupmios bridge is closed");
    }
    if (activeContext && !isSocketOpen(activeContext.socket)) {
      resetContext(activeContext);
    }
    if (!contextPromise) {
      let resolvedCtx: InteractionContext | null = null;
      let errored = false;
      let pending: Promise<InteractionContext> | null = null;
      pending = createInteractionContext(
        () => {
          errored = true;
          if (contextPromise === pending) {
            contextPromise = null;
            activeContext = null;
          }
          if (resolvedCtx) {
            closeSocketQuietly(resolvedCtx.socket);
          }
        },
        () => {
          errored = true;
          if (contextPromise === pending) {
            contextPromise = null;
            activeContext = null;
          }
        },
        { connection },
      ).then(
        (ctx) => {
          resolvedCtx = ctx;
          if (errored || !isSocketOpen(ctx.socket)) {
            closeSocketQuietly(ctx.socket);
            if (contextPromise === pending) {
              contextPromise = null;
              activeContext = null;
            }
            throw new Error("Ogmios Kupmios interaction context closed before ready");
          }
          return ctx;
        },
        (err) => {
          if (contextPromise === pending) {
            contextPromise = null;
            activeContext = null;
          }
          throw err;
        },
      );
      contextPromise = pending;
    }
    const activePromise = contextPromise;
    let ctx: InteractionContext;
    try {
      ctx = await withTimeout(activePromise, rpcTimeoutMs, "Ogmios Kupmios createInteractionContext");
    } catch (err) {
      resetContext(null, activePromise);
      void activePromise.then((lateCtx) => closeSocketQuietly(lateCtx.socket), () => {});
      throw err;
    }
    if (closed) {
      await closeSocketWithTimeout(ctx.socket);
      throw new Error("Ogmios Kupmios bridge is closed");
    }
    if (contextPromise !== activePromise || !isSocketOpen(ctx.socket)) {
      resetContext(ctx, activePromise);
      if (allowReconnect) {
        return ensureContext(false);
      }
      throw new Error("Ogmios Kupmios interaction context closed before ready");
    }
    activeContext = ctx;
    return ctx;
  }

  await ensureContext();

  return {
    url: ogmiosUrl,

    async queryLedgerStateProtocolParameters() {
      const ctx = await ensureContext();
      const activePromise = contextPromise ?? undefined;
      try {
        return await withTimeout(
          LedgerStateQuery.protocolParameters(ctx),
          rpcTimeoutMs,
          "Ogmios Kupmios protocolParameters",
        );
      } catch (err) {
        if (shouldResetOgmiosConnection(err) || !isSocketOpen(ctx.socket)) {
          resetContext(ctx, activePromise);
        }
        throw err;
      }
    },

    async submitTransaction(tx) {
      const ctx = await ensureContext();
      const activePromise = contextPromise ?? undefined;
      try {
        const id = await withTimeout(
          TransactionSubmission.submitTransaction(ctx, tx.cbor),
          rpcTimeoutMs,
          "Ogmios Kupmios submitTransaction",
        );
        return { transaction: { id } };
      } catch (err) {
        if (shouldResetOgmiosConnection(err) || !isSocketOpen(ctx.socket)) {
          resetContext(ctx, activePromise);
        }
        throw err;
      }
    },

    async evaluateTransaction(tx, _additionalUtxos) {
      const ctx = await ensureContext();
      const activePromise = contextPromise ?? undefined;
      // Do NOT forward Kupmios's `additionalUtxos`: `@blaze-cardano/query`'s `Kupmios.evaluateTransaction`
      // tries to drop on-chain UTxOs with `!utxosToDrop.includes(utxo)` (reference equality on freshly
      // allocated instances), forwarding on-chain UTxOs that Ogmios v6 rejects with error 3002
      // (`OverlappingAdditionalUtxo`). Kupmios already resolved all inputs on Kupo before calling here.
      try {
        return await withTimeout(
          TransactionSubmission.evaluateTransaction(ctx, tx.cbor),
          rpcTimeoutMs,
          "Ogmios Kupmios evaluateTransaction",
        );
      } catch (err) {
        if (shouldResetOgmiosConnection(err) || !isSocketOpen(ctx.socket)) {
          resetContext(ctx, activePromise);
        }
        throw err;
      }
    },

    async close(): Promise<void> {
      closed = true;
      const pendingCtx = contextPromise;
      contextPromise = null;
      activeContext = null;
      if (pendingCtx) {
        try {
          const ctx = await pendingCtx;
          await closeSocketWithTimeout(ctx.socket);
        } catch {
          // ignore if context failed to connect or socket already closed
        }
      }
    },
  };
}

async function createConfiguredProvider(
  config: LiveDeployEnvConfig,
  cleanups: (() => Promise<void>)[],
): Promise<Provider> {
  if (config.kupoUrl && config.ogmiosUrl) {
    const ogmiosBridge = await createOgmiosKupmiosBridge(config.ogmiosUrl);
    cleanups.push(() => ogmiosBridge.close());
    const provider = new Kupmios(
      normalizeKupoUrl(config.kupoUrl),
      ogmiosBridge as unknown as ConstructorParameters<typeof Kupmios>[1],
    );
    // Explicitly align Kupmios provider network metadata with config so HotWallet / HotSingleWallet
    // work on mainnet with self-hosted or hosted Ogmios URLs.
    (provider as { network: number; networkName: NetworkName }).network = config.networkId;
    (provider as { network: number; networkName: NetworkName }).networkName = blockfrostNetworkName(
      config.network,
    );
    return wrapProviderWithTimeout(provider, DEFAULT_RPC_TIMEOUT_MS);
  }
  if (config.blockfrostProjectId) {
    const bf = new Blockfrost({
      network: blockfrostNetworkName(config.network),
      projectId: config.blockfrostProjectId,
    });
    if (config.blockfrostUrl) {
      // Blockfrost provider concatenates `${this.url}epochs/latest/parameters` without adding a slash.
      bf.url = normalizeBlockfrostUrl(config.blockfrostUrl);
    }
    return wrapProviderWithTimeout(bf, DEFAULT_RPC_TIMEOUT_MS);
  }
  throw new Error(
    "Live Blaze adapter requires either (KUPO_URL + OGMIOS_URL) or BLOCKFROST_PROJECT_ID",
  );
}

function buildAwaitConfirmation(
  provider: Provider,
  ogmios: OgmiosLiveHelper | undefined,
): (txHash: Hash32, timeoutMs?: number) => Promise<void> {
  return async (txHash: Hash32, timeoutMs = 180_000): Promise<void> => {
    const normalized = txHash.toLowerCase();
    const deadline = Date.now() + timeoutMs;
    if (ogmios) {
      const confirmed = await ogmios.waitForTxConfirmation(normalized, { timeoutMs });
      if (!confirmed) {
        throw new Error(`Timed out waiting for tx confirmation via Ogmios: ${normalized}`);
      }
      // Also wait until the query provider (e.g. Kupo) has indexed output #0 so the next
      // sequential transaction does not race provider indexing lag and double-spend change.
      const outRef = Core.TransactionInput.fromCore({
        txId: Core.TransactionId(normalized),
        index: 0,
      });
      const kupoDeadline = Math.max(deadline, Date.now() + 30_000);
      let lastErr: unknown;
      while (Date.now() < kupoDeadline) {
        try {
          const indexed = await provider.resolveUnspentOutputs([outRef]);
          if (indexed.length > 0) {
            return;
          }
        } catch (err) {
          lastErr = err;
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      throw new Error(
        `Timed out waiting for query provider (Kupo) to index tx ${normalized}${lastErr ? `: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ""}`,
      );
    }
    const confirmed = await provider.awaitTransactionConfirmation(
      Core.TransactionId(normalized),
      timeoutMs,
    );
    if (!confirmed) {
      throw new Error(`Timed out waiting for tx confirmation via provider: ${normalized}`);
    }
  };
}

function attachLiveOutRefResolver(
  adapter: BlazeTxAdapter,
  provider: Provider,
  core: BlazeCoreBridge,
  config: LiveDeployEnvConfig,
): void {
  const usingKupmios = Boolean(config.kupoUrl && config.ogmiosUrl);
  const target = adapter as BlazeTxAdapter & OutRefQueryCapableAdapter;

  if (usingKupmios && core.fromBlazeUnspentOutput) {
    const fromBlaze = core.fromBlazeUnspentOutput;
    target.getUtxosByOutRef = async (refs: readonly OutputReference[]): Promise<readonly Utxo[]> => {
      const unique = new Map<string, OutputReference>();
      for (const r of refs) unique.set(outRefKey(r), r);
      const found: Utxo[] = [];
      // Query per OutRef because `@blaze-cardano/query`'s `Kupmios.resolveUnspentOutputs` throws
      // `"Inconsistent transaction inputs"` for the entire batch if even one ref is spent.
      await Promise.all(
        [...unique.values()].map(async (ref) => {
          try {
            const raw = await provider.resolveUnspentOutputs([
              core.makeTxInput(ref) as Core.TransactionInput,
            ]);
            for (const item of raw) {
              found.push(fromBlaze(item));
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/inconsistent transaction inputs/i.test(msg)) {
              return;
            }
            throw err;
          }
        }),
      );
      return found;
    };
    return;
  }

  if (config.blockfrostProjectId) {
    const bfUrl = config.blockfrostUrl
      ? normalizeBlockfrostUrl(config.blockfrostUrl)
      : `https://${blockfrostNetworkName(config.network)}.blockfrost.io/api/v0/`;
    const projectId = config.blockfrostProjectId;
    target.getUtxosByOutRef = async (refs: readonly OutputReference[]): Promise<readonly Utxo[]> => {
      const wantedKeys = new Set<string>();
      const txIds = new Set<string>();
      for (const r of refs) {
        wantedKeys.add(outRefKey(r));
        txIds.add(r.transactionId.toLowerCase());
      }
      // Resolve live unspent addresses via `/txs/{hash}/utxos` checking `consumed_by_tx === null`
      // (Blaze's `Blockfrost.resolveUnspentOutputs` does NOT filter out spent outputs!), then
      // fetch authoritative live UTxOs via `adapter.getUtxosAt` so spent UTxOs are never returned.
      const liveAddresses = new Map<string, Address>();
      await Promise.all(
        [...txIds].map(async (txId) => {
          const resp = await withTimeout(
            fetch(`${bfUrl}txs/${txId}/utxos`, { headers: { project_id: projectId } }),
            DEFAULT_RPC_TIMEOUT_MS,
            `Blockfrost txs/${txId}/utxos`,
          );
          if (resp.status === 404) return;
          if (!resp.ok) {
            throw new Error(`Blockfrost txs/${txId}/utxos failed with HTTP ${resp.status}`);
          }
          const body = (await resp.json()) as {
            readonly outputs?: readonly {
              readonly output_index?: number;
              readonly address?: string;
              readonly consumed_by_tx?: string | null;
            }[];
          };
          for (const o of body.outputs ?? []) {
            if (typeof o.output_index !== "number" || typeof o.address !== "string") continue;
            if (o.consumed_by_tx !== null && o.consumed_by_tx !== undefined) continue;
            const k = `${txId}#${o.output_index}`;
            if (!wantedKeys.has(k)) continue;
            const decoded = decodeCardanoAddressHex(Core.Address.fromBech32(o.address).toBytes());
            liveAddresses.set(o.address, decoded.address);
          }
        }),
      );
      const found: Utxo[] = [];
      await Promise.all(
        [...liveAddresses.values()].map(async (addr) => {
          const utxos = await adapter.getUtxosAt(addr);
          for (const u of utxos) {
            if (wantedKeys.has(outRefKey(u.ref))) {
              found.push(u);
            }
          }
        }),
      );
      return found;
    };
  }
}

/**
 * Instantiate a read-only live `@blaze-cardano/sdk` `BlazeTxAdapter` backed by Blockfrost or Kupmios
 * using a keyless `ColdWallet` (requires ZERO private keys or seed phrases; suitable for `verify --on-chain`).
 */
export async function createReadOnlyLiveBlazeAdapter(
  config: LiveDeployEnvConfig,
): Promise<ReadOnlyLiveBlazeAdapterHandle> {
  const cleanups: (() => Promise<void>)[] = [];
  const runCleanups = async (): Promise<void> => {
    for (const fn of cleanups) {
      try {
        await fn();
      } catch {
        // ignore cleanup error
      }
    }
  };

  try {
    const provider = await createConfiguredProvider(config, cleanups);

    let coldCoreAddress: Core.Address;
    if (config.holderAddressBech32) {
      validateHolderAddressForNetwork(config.holderAddressBech32, config.networkId, config.network);
      coldCoreAddress = Core.Address.fromBech32(config.holderAddressBech32.trim());
    } else {
      const placeholderHex = encodeCardanoAddressHex(config.networkId, {
        paymentCredential: { type: "VerificationKey", hash: "00".repeat(28) },
        stakeCredential: null,
      });
      coldCoreAddress = Core.Address.fromBytes(Core.HexBlob(placeholderHex));
    }

    const coldWallet = new ColdWallet(coldCoreAddress, config.networkId, provider);
    const blaze = await Blaze.from(provider, coldWallet);
    const core = createSdkBlazeCoreBridge();

    let ogmios: OgmiosLiveHelper | undefined;
    if (config.ogmiosUrl) {
      ogmios = createOgmiosLiveHelper(config.ogmiosUrl);
      cleanups.push(() => ogmios!.close());
    }
    const usingKupmios = Boolean(config.kupoUrl && config.ogmiosUrl);

    const adapter = new BlazeTxAdapter({
      blaze: blaze as unknown as BlazeInstanceLike,
      core,
      networkId: config.networkId,
      slotConfig: config.slotConfig,
      // When Kupmios is active, Blaze already evaluates ExUnits via the Kupmios Ogmios bridge;
      // avoid opening a redundant second Ogmios WebSocket and double-evaluating every tx.
      ...(ogmios && !usingKupmios
        ? {
            evaluateExUnits: (txHex) => ogmios!.evaluateTransaction(txHex),
          }
        : {}),
    });
    attachLiveOutRefResolver(adapter, provider, core, config);

    return {
      adapter,
      ...(ogmios ? { ogmios } : {}),
      awaitConfirmation: buildAwaitConfirmation(provider, ogmios),
      cleanup: runCleanups,
    };
  } catch (err) {
    await runCleanups();
    throw err;
  }
}

/**
 * Instantiate a live `@blaze-cardano/sdk` `BlazeTxAdapter` backed by Blockfrost or Kupmios
 * and either a BIP-39 `HotWallet` or raw Ed25519 `HotSingleWallet`.
 */
export async function createLiveBlazeTxAdapter(
  config: LiveDeployEnvConfig,
): Promise<LiveBlazeAdapterHandle> {
  const cleanups: (() => Promise<void>)[] = [];
  const runCleanups = async (): Promise<void> => {
    for (const fn of cleanups) {
      try {
        await fn();
      } catch {
        // ignore cleanup error
      }
    }
  };

  try {
    const provider = await createConfiguredProvider(config, cleanups);

    let wallet: Wallet;
    let walletAddressBytesHex: HexString;
    if (config.deployerSeedPhrase) {
      const entropy = Core.mnemonicToEntropy(config.deployerSeedPhrase.trim(), Core.wordlist);
      const masterkey = await Core.Bip32PrivateKey.fromBip39Entropy(Buffer.from(entropy), "");
      const hot = await HotWallet.fromMasterkey(masterkey.hex(), provider, config.networkId);
      wallet = hot;
      walletAddressBytesHex = hot.address.toBytes();
    } else if (config.deployerPrivateKeyHex) {
      const keyHex = Core.Ed25519PrivateNormalKeyHex(
        config.deployerPrivateKeyHex.trim().toLowerCase(),
      );
      const single = new HotSingleWallet(keyHex, config.networkId, provider);
      wallet = single;
      walletAddressBytesHex = single.address.toBytes();
    } else {
      throw new Error(
        "createLiveBlazeTxAdapter requires either DEPLOYER_SEED_PHRASE or DEPLOYER_PRIVATE_KEY_HEX",
      );
    }

    // Protect published reference-script UTxOs when holderAddress === payerAddress:
    // Blaze's internal coin/collateral selector (`micahsSelector`) does not exclude scriptRef UTxOs.
    // Filtering them from `wallet.getUnspentOutputs` prevents accidental ref-script destruction
    // without affecting `provider.getUnspentOutputs`, `adapter.getUtxosAt`, or `verifyManifestOnChain`.
    const origGetUnspentOutputs = wallet.getUnspentOutputs.bind(wallet);
    wallet.getUnspentOutputs = async () => {
      const utxos = await origGetUnspentOutputs();
      return utxos.filter((u) => u.output().scriptRef() === undefined);
    };
    // Prefer a pure-ADA, zero-scriptRef UTxO >= 10 ADA (falling back to largest >= 2 ADA) so Blaze's
    // `prepareCollateral` never trips `collateralReturn < minUTxO` on high-fee txs or falls back to
    // native-asset UTxOs (HotWallet/HotSingleWallet.getCollateral() returns [] by default).
    wallet.getCollateral = async () => {
      const utxos = await wallet.getUnspentOutputs();
      const pureAda = utxos.filter(
        (u) =>
          (u.output().amount().multiasset()?.size ?? 0) === 0 &&
          u.output().amount().coin() >= 2_000_000n,
      );
      const preferred = pureAda
        .filter((u) => u.output().amount().coin() >= 10_000_000n)
        .sort((a, b) => {
          const ca = a.output().amount().coin();
          const cb = b.output().amount().coin();
          return ca < cb ? -1 : ca > cb ? 1 : 0;
        });
      if (preferred.length > 0) return preferred.slice(0, 1);
      const fallback = [...pureAda].sort((a, b) => {
        const ca = a.output().amount().coin();
        const cb = b.output().amount().coin();
        return cb < ca ? -1 : cb > ca ? 1 : 0;
      });
      const picked: typeof fallback = [];
      let acc = 0n;
      for (const u of fallback) {
        if (picked.length >= 3) break;
        picked.push(u);
        acc += u.output().amount().coin();
        if (acc >= 10_000_000n) break;
      }
      return acc >= 5_000_000n ? picked : [];
    };

    const blaze = await Blaze.from(provider, wallet);
    const core = createSdkBlazeCoreBridge();

    const decodedPayer = decodeCardanoAddressHex(walletAddressBytesHex);
    const payerAddress = decodedPayer.address;
    if (payerAddress.paymentCredential.type !== "VerificationKey") {
      throw new Error("Live deployer wallet address must have a VerificationKey payment credential");
    }
    const payerKeyHash = payerAddress.paymentCredential.hash.toLowerCase();

    let holderAddress: Address = payerAddress;
    if (config.holderAddressBech32) {
      holderAddress = validateHolderAddressForNetwork(
        config.holderAddressBech32,
        config.networkId,
        config.network,
      );
    }

    let ogmios: OgmiosLiveHelper | undefined;
    if (config.ogmiosUrl) {
      ogmios = createOgmiosLiveHelper(config.ogmiosUrl);
      cleanups.push(() => ogmios!.close());
    }
    const usingKupmios = Boolean(config.kupoUrl && config.ogmiosUrl);

    const adapter = new BlazeTxAdapter({
      blaze: blaze as unknown as BlazeInstanceLike,
      core,
      networkId: config.networkId,
      slotConfig: config.slotConfig,
      // When Kupmios is active, Blaze already evaluates ExUnits via the Kupmios Ogmios bridge;
      // avoid opening a redundant second Ogmios WebSocket and double-evaluating every tx.
      ...(ogmios && !usingKupmios
        ? {
            evaluateExUnits: (txHex) => ogmios!.evaluateTransaction(txHex),
          }
        : {}),
    });
    attachLiveOutRefResolver(adapter, provider, core, config);

    return {
      adapter,
      payerAddress,
      payerKeyHash,
      holderAddress,
      ...(ogmios ? { ogmios } : {}),
      awaitConfirmation: buildAwaitConfirmation(provider, ogmios),
      cleanup: runCleanups,
    };
  } catch (err) {
    await runCleanups();
    throw err;
  }
}
