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
import type { Address, Hash28, Hash32, HexString } from "@cvs/core";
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
} from "@cvs/tx";
import {
  DeploymentNetworkSchema,
  networkIdForDeploymentNetwork,
  type DeploymentNetwork,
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

function readOptionalEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

export function slotConfigForNetwork(
  network: DeploymentNetwork,
  networkId: CardanoNetworkId,
): SlotConfig {
  if (network === "mainnet" || networkId === 1) return CARDANO_SLOT_CONFIGS.mainnet;
  if (network === "preview") return CARDANO_SLOT_CONFIGS.preview;
  return CARDANO_SLOT_CONFIGS.preprod;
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
  const slotConfig = slotConfigForNetwork(network, networkId);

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

export function createOgmiosLiveHelper(ogmiosUrl: string): OgmiosLiveHelper {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let contextPromise: Promise<InteractionContext> | null = null;
  let txSubmitClient: TransactionSubmission.TransactionSubmissionClient | null = null;
  let lsqClient: LedgerStateQuery.LedgerStateQueryClient | null = null;

  async function ensureContext(): Promise<InteractionContext> {
    if (!contextPromise) {
      let resolvedCtx: InteractionContext | null = null;
      let errored = false;
      let pending: Promise<InteractionContext> | null = null;
      pending = createInteractionContext(
        () => {
          // error handled by pending RPC promises / reconnect on next call
          errored = true;
          if (contextPromise === pending) {
            contextPromise = null;
            txSubmitClient = null;
            lsqClient = null;
          }
          if (resolvedCtx) {
            closeSocketQuietly(resolvedCtx.socket);
          }
        },
        () => {
          if (contextPromise === pending) {
            contextPromise = null;
            txSubmitClient = null;
            lsqClient = null;
          }
        },
        { connection },
      ).then(
        (ctx) => {
          resolvedCtx = ctx;
          if (errored) {
            closeSocketQuietly(ctx.socket);
          }
          return ctx;
        },
        (err) => {
          if (contextPromise === pending) {
            contextPromise = null;
            txSubmitClient = null;
            lsqClient = null;
          }
          throw err;
        },
      );
      contextPromise = pending;
    }
    return contextPromise;
  }

  async function getTxSubmitClient(): Promise<TransactionSubmission.TransactionSubmissionClient> {
    if (!txSubmitClient) {
      const ctx = await ensureContext();
      txSubmitClient = await createTransactionSubmissionClient(ctx);
    }
    return txSubmitClient;
  }

  async function getLsqClient(): Promise<LedgerStateQuery.LedgerStateQueryClient> {
    if (!lsqClient) {
      const ctx = await ensureContext();
      lsqClient = await createLedgerStateQueryClient(ctx);
    }
    return lsqClient;
  }

  return {
    connection,

    async healthCheck(): Promise<ServerHealth> {
      return getServerHealth({ connection });
    },

    async evaluateTransaction(txHex: HexString): Promise<Readonly<Record<string, ExUnits>>> {
      const client = await getTxSubmitClient();
      const results = await client.evaluateTransaction(txHex);
      const out: Record<string, ExUnits> = {};
      for (const item of results) {
        const tag = normalizeOgmiosPurpose(item.validator.purpose);
        out[`${tag}:${item.validator.index}`] = {
          mem: BigInt(item.budget.memory),
          steps: BigInt(item.budget.cpu),
        };
      }
      return out;
    },

    async submitTransaction(txHex: HexString): Promise<Hash32> {
      const client = await getTxSubmitClient();
      const txId = await client.submitTransaction(txHex);
      return String(txId).toLowerCase();
    },

    async isStakeCredentialRegistered(scriptHash: Hash28): Promise<boolean> {
      const client = await getLsqClient();
      const target = scriptHash.toLowerCase();
      // Do NOT call acquireLedgerState(tip) here: Ogmios v6 evaluates unacquired queries
      // directly against the live advancing tip, whereas acquiring pins the LSQ snapshot!
      const summaries = await client.rewardAccountSummaries({ scripts: [target] });
      return summaries.some((s) => s.credential.toLowerCase() === target);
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
          const utxos = await client.utxo({
            outputReferences: [{ transaction: { id: target }, index: outputIndex }],
          });
          if (utxos.length > 0) {
            return true;
          }
        } catch {
          // retry until deadline
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      return false;
    },

    async close(): Promise<void> {
      const toCloseTx = txSubmitClient;
      const toCloseLsq = lsqClient;
      const pendingCtx = contextPromise;
      txSubmitClient = null;
      lsqClient = null;
      contextPromise = null;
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
export async function createOgmiosKupmiosBridge(ogmiosUrl: string): Promise<OgmiosKupmiosBridge> {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let closed = false;
  let contextPromise: Promise<InteractionContext> | null = null;

  async function ensureContext(): Promise<InteractionContext> {
    if (closed) {
      throw new Error("Ogmios Kupmios bridge is closed");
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
          }
          if (resolvedCtx) {
            closeSocketQuietly(resolvedCtx.socket);
          }
        },
        () => {
          if (contextPromise === pending) {
            contextPromise = null;
          }
        },
        { connection },
      ).then(
        (ctx) => {
          resolvedCtx = ctx;
          if (errored) {
            closeSocketQuietly(ctx.socket);
          }
          return ctx;
        },
        (err) => {
          if (contextPromise === pending) {
            contextPromise = null;
          }
          throw err;
        },
      );
      contextPromise = pending;
    }
    const activePromise = contextPromise;
    const ctx = await activePromise;
    if (closed) {
      await closeSocketWithTimeout(ctx.socket);
      throw new Error("Ogmios Kupmios bridge is closed");
    }
    return ctx;
  }

  await ensureContext();

  return {
    url: ogmiosUrl,

    async queryLedgerStateProtocolParameters() {
      const ctx = await ensureContext();
      return LedgerStateQuery.protocolParameters(ctx);
    },

    async submitTransaction(tx) {
      const ctx = await ensureContext();
      const id = await TransactionSubmission.submitTransaction(ctx, tx.cbor);
      return { transaction: { id } };
    },

    async evaluateTransaction(tx, _additionalUtxos) {
      const ctx = await ensureContext();
      // Do NOT forward Kupmios's `additionalUtxos`: `@blaze-cardano/query`'s `Kupmios.evaluateTransaction`
      // tries to drop on-chain UTxOs with `!utxosToDrop.includes(utxo)` (reference equality on freshly
      // allocated instances), forwarding on-chain UTxOs that Ogmios v6 rejects with error 3002
      // (`OverlappingAdditionalUtxo`). Kupmios already resolved all inputs on Kupo before calling here.
      return TransactionSubmission.evaluateTransaction(ctx, tx.cbor);
    },

    async close(): Promise<void> {
      closed = true;
      const pendingCtx = contextPromise;
      contextPromise = null;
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
    // work on mainnet with self-hosted or non-Demeter Ogmios URLs.
    (provider as { network: number; networkName: NetworkName }).network = config.networkId;
    (provider as { network: number; networkName: NetworkName }).networkName = blockfrostNetworkName(
      config.network,
    );
    return provider;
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
    return bf;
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

    const adapter = new BlazeTxAdapter({
      blaze: blaze as unknown as BlazeInstanceLike,
      core,
      networkId: config.networkId,
      slotConfig: config.slotConfig,
      ...(ogmios
        ? {
            evaluateExUnits: (txHex) => ogmios!.evaluateTransaction(txHex),
          }
        : {}),
    });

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
        if (acc >= 5_000_000n) break;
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

    const adapter = new BlazeTxAdapter({
      blaze: blaze as unknown as BlazeInstanceLike,
      core,
      networkId: config.networkId,
      slotConfig: config.slotConfig,
      ...(ogmios
        ? {
            evaluateExUnits: (txHex) => ogmios!.evaluateTransaction(txHex),
          }
        : {}),
    });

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
