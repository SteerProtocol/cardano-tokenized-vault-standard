// Live Cardano `@blaze-cardano/sdk` + `@cardano-ogmios/client` TxAdapter & KeeperWalletConfig builder.
// Decoupled from `@cvs/testing`: uses only production `@blaze-cardano/*`, `@cardano-ogmios/client`, and `@cvs/tx`.

import {
  Blaze,
  Blockfrost,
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
  createTransactionSubmissionClient,
  type Connection,
  type InteractionContext,
} from "@cardano-ogmios/client";
import type { Address, Hash28, HexString } from "@cvs/core";
import {
  BlazeTxAdapter,
  createBlazeCoreBridge,
  decodeCardanoAddressHex,
  type BlazeCoreBridge,
  type BlazeCoreModuleLike,
  type BlazeInstanceLike,
  type EvaluatedTx,
  type ExUnits,
  type SignedTx,
  type SlotConfig,
  type TxAdapter,
} from "@cvs/tx";
import type { KeeperWalletConfig } from "../types.ts";
import { PendingSpendTracker, outRefKey } from "../utils.ts";
import type { KeeperCliConfig, KeeperNetwork } from "./config.ts";

export interface LiveKeeperAdapterHandle {
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly address: Address;
  readonly vkh: Hash28;
  readonly slotConfig: SlotConfig;
  readonly signTx: (evaluated: EvaluatedTx) => Promise<SignedTx>;
  readonly submitTx: (signed: SignedTx) => Promise<HexString>;
  cleanup(): Promise<void>;
}

const HARDENED_OFFSET = 0x8000_0000;
export const DEFAULT_OGMIOS_TIMEOUT_MS = 30_000;

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("timed out after");
}

const OGMIOS_TRANSPORT_RESET_RE =
  /timed\s+out|websocket|connection\s+closed|socket\s+hang\s+up|econnreset|econnrefused|etimedout|epipe|enotfound|ehostunreach|enetunreach|server\s+is\s+not\s+ready/i;

function isSocketOpen(socket: InteractionContext["socket"] | undefined | null): boolean {
  if (!socket) return false;
  const openState = typeof socket.OPEN === "number" ? socket.OPEN : 1;
  return socket.readyState === openState;
}

function shouldResetOgmiosConnection(err: unknown, seen = new Set<unknown>()): boolean {
  if (isTimeoutError(err)) return true;
  if (typeof err === "object" && err !== null) {
    if (seen.has(err)) return false;
    seen.add(err);
    const ext = err as { code?: unknown; cause?: unknown; message?: unknown; name?: unknown };
    if (ext.code === -32000) return true;
    if (ext.name === "ServerNotReady") return true;
    if (typeof ext.code === "string" && OGMIOS_TRANSPORT_RESET_RE.test(ext.code)) return true;
    if (typeof ext.message === "string" && OGMIOS_TRANSPORT_RESET_RE.test(ext.message)) return true;
    if (ext.cause !== undefined && ext.cause !== null) {
      return shouldResetOgmiosConnection(ext.cause, seen);
    }
  }
  if (typeof err === "string") return OGMIOS_TRANSPORT_RESET_RE.test(err);
  return false;
}

function blockfrostNetworkName(network: KeeperNetwork): NetworkName {
  if (network === "mainnet") return "cardano-mainnet";
  if (network === "preprod") return "cardano-preprod";
  if (network === "preview") return "cardano-preview";
  return "unknown";
}

function normalizeBlockfrostUrl(url: string): string {
  return `${url.trim().replace(/\/+$/, "")}/`;
}

function normalizeKupoUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function parseOgmiosUrlToConnection(ogmiosUrl: string): Connection {
  const parsed = new URL(ogmiosUrl);
  const tls = parsed.protocol === "wss:" || parsed.protocol === "https:";
  const httpProto = tls ? "https:" : "http:";
  const wsProto = tls ? "wss:" : "ws:";
  const pathSuffix = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  const authPrefix =
    parsed.username.length > 0 || parsed.password.length > 0
      ? `${parsed.username}${parsed.password.length > 0 ? `:${parsed.password}` : ""}@`
      : "";
  const authority = `${authPrefix}${parsed.host}`;
  return createConnectionObject({
    address: {
      http: `${httpProto}//${authority}${pathSuffix}`,
      webSocket: `${wsProto}//${authority}${pathSuffix}${parsed.search}`,
    },
  });
}

function normalizeOgmiosPurpose(purpose: string): string {
  const lower = purpose.toLowerCase();
  return lower === "publish" ? "cert" : lower;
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

interface OgmiosEvaluatorHandle {
  evaluateTransaction(txHex: HexString): Promise<Readonly<Record<string, ExUnits>>>;
  close(): Promise<void>;
}

function createOgmiosEvaluator(
  ogmiosUrl: string,
  timeoutMs: number = DEFAULT_OGMIOS_TIMEOUT_MS,
): OgmiosEvaluatorHandle {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let closed = false;
  let contextPromise: Promise<InteractionContext> | null = null;
  let activeContext: InteractionContext | null = null;
  let txSubmitClient: TransactionSubmission.TransactionSubmissionClient | null = null;

  function resetConnection(): void {
    const ctx = activeContext;
    contextPromise = null;
    activeContext = null;
    txSubmitClient = null;
    if (ctx) {
      closeSocketQuietly(ctx.socket);
    }
  }

  async function ensureClient(): Promise<TransactionSubmission.TransactionSubmissionClient> {
    if (closed) {
      throw new Error("Ogmios evaluator is closed");
    }
    if (txSubmitClient && !isSocketOpen(activeContext?.socket)) {
      resetConnection();
    }
    if (!txSubmitClient) {
      let errored = false;
      if (!contextPromise) {
        let resolvedCtx: InteractionContext | null = null;
        let pending: Promise<InteractionContext> | null = null;
        pending = createInteractionContext(
          () => {
            errored = true;
            if (contextPromise === pending) {
              contextPromise = null;
              activeContext = null;
              txSubmitClient = null;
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
            }
            throw err;
          },
        );
        contextPromise = pending;
      }
      const activePromise = contextPromise;
      let ctx: InteractionContext;
      try {
        ctx = await withTimeout(activePromise, timeoutMs, "Ogmios createInteractionContext");
      } catch (err) {
        if (contextPromise === activePromise) {
          contextPromise = null;
          activeContext = null;
          txSubmitClient = null;
        }
        void activePromise.then((lateCtx) => closeSocketQuietly(lateCtx.socket), () => {});
        throw err;
      }
      if (closed) {
        await closeSocketWithTimeout(ctx.socket);
        throw new Error("Ogmios evaluator is closed");
      }
      if (contextPromise !== activePromise || errored || !isSocketOpen(ctx.socket)) {
        if (contextPromise === activePromise) {
          contextPromise = null;
          activeContext = null;
          txSubmitClient = null;
        }
        closeSocketQuietly(ctx.socket);
        throw new Error("Ogmios interaction context closed before client initialization");
      }
      let client: TransactionSubmission.TransactionSubmissionClient;
      try {
        client = await withTimeout(
          createTransactionSubmissionClient(ctx),
          timeoutMs,
          "Ogmios createTransactionSubmissionClient",
        );
      } catch (err) {
        if (contextPromise === activePromise) {
          contextPromise = null;
          activeContext = null;
          txSubmitClient = null;
        }
        closeSocketQuietly(ctx.socket);
        throw err;
      }
      if (closed) {
        try {
          await client.shutdown();
        } catch {
          // ignore shutdown errors
        }
        await closeSocketWithTimeout(ctx.socket);
        throw new Error("Ogmios evaluator is closed");
      }
      if (contextPromise !== activePromise || errored || !isSocketOpen(ctx.socket)) {
        try {
          await withTimeout(client.shutdown(), 2_000, "Ogmios client.shutdown");
        } catch {
          // ignore shutdown errors
        }
        closeSocketQuietly(ctx.socket);
        throw new Error("Ogmios interaction context closed during client initialization");
      }
      activeContext = ctx;
      txSubmitClient = client;
    }
    return txSubmitClient;
  }

  return {
    async evaluateTransaction(txHex: HexString): Promise<Readonly<Record<string, ExUnits>>> {
      const client = await ensureClient();
      let results: Awaited<ReturnType<typeof client.evaluateTransaction>>;
      try {
        results = await withTimeout(
          client.evaluateTransaction(txHex),
          timeoutMs,
          "Ogmios evaluateTransaction",
        );
      } catch (err) {
        if (shouldResetOgmiosConnection(err)) {
          resetConnection();
        }
        throw err;
      }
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

    async close(): Promise<void> {
      closed = true;
      const client = txSubmitClient;
      const pendingCtx = contextPromise;
      txSubmitClient = null;
      activeContext = null;
      contextPromise = null;
      if (client) {
        try {
          await withTimeout(client.shutdown(), 2_000, "Ogmios txSubmitClient.shutdown");
        } catch {
          // ignore shutdown errors or timeout
        }
      }
      if (pendingCtx) {
        try {
          const ctx = await withTimeout(pendingCtx, 2_000, "Ogmios evaluator close");
          await closeSocketWithTimeout(ctx.socket);
        } catch {
          void pendingCtx.then(
            (ctx) => closeSocketWithTimeout(ctx.socket),
            () => undefined,
          );
        }
      }
    },
  };
}

interface OgmiosKupmiosBridge {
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

async function createOgmiosKupmiosBridge(
  ogmiosUrl: string,
  timeoutMs: number = DEFAULT_OGMIOS_TIMEOUT_MS,
): Promise<OgmiosKupmiosBridge> {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let closed = false;
  let contextPromise: Promise<InteractionContext> | null = null;

  async function ensureContext(allowReconnect = true): Promise<{
    readonly ctx: InteractionContext;
    readonly promise: Promise<InteractionContext>;
  }> {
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
          errored = true;
          if (contextPromise === pending) {
            contextPromise = null;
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
            }
            throw new Error("Ogmios Kupmios bridge context closed before ready");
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
    let ctx: InteractionContext;
    try {
      ctx = await withTimeout(activePromise, timeoutMs, "Ogmios createInteractionContext");
    } catch (err) {
      if (contextPromise === activePromise) {
        contextPromise = null;
      }
      void activePromise.then((lateCtx) => closeSocketQuietly(lateCtx.socket), () => {});
      throw err;
    }
    if (closed) {
      await closeSocketWithTimeout(ctx.socket);
      throw new Error("Ogmios Kupmios bridge is closed");
    }
    if (!isSocketOpen(ctx.socket)) {
      if (contextPromise === activePromise) {
        contextPromise = null;
      }
      closeSocketQuietly(ctx.socket);
      if (allowReconnect) {
        return ensureContext(false);
      }
      throw new Error("Ogmios Kupmios bridge socket is not open");
    }
    return { ctx, promise: activePromise };
  }

  function resetContext(ctx: InteractionContext, activePromise: Promise<InteractionContext>): void {
    if (contextPromise === activePromise) {
      contextPromise = null;
    }
    closeSocketQuietly(ctx.socket);
  }

  await ensureContext();

  return {
    url: ogmiosUrl,

    async queryLedgerStateProtocolParameters() {
      const { ctx, promise } = await ensureContext();
      try {
        return await withTimeout(
          LedgerStateQuery.protocolParameters(ctx),
          timeoutMs,
          "Ogmios queryLedgerStateProtocolParameters",
        );
      } catch (err) {
        if (shouldResetOgmiosConnection(err)) resetContext(ctx, promise);
        throw err;
      }
    },

    async submitTransaction(tx) {
      const { ctx, promise } = await ensureContext();
      try {
        const id = await withTimeout(
          TransactionSubmission.submitTransaction(ctx, tx.cbor),
          timeoutMs,
          "Ogmios submitTransaction",
        );
        return { transaction: { id } };
      } catch (err) {
        if (shouldResetOgmiosConnection(err)) resetContext(ctx, promise);
        throw err;
      }
    },

    async evaluateTransaction(tx, _additionalUtxos) {
      const { ctx, promise } = await ensureContext();
      // Do NOT forward Kupmios's `additionalUtxos` (avoids Ogmios v6 error 3002 caused by
      // `@blaze-cardano/query`'s `!utxosToDrop.includes(utxo)` reference-equality bug).
      try {
        return await withTimeout(
          TransactionSubmission.evaluateTransaction(ctx, tx.cbor),
          timeoutMs,
          "Ogmios evaluateTransaction",
        );
      } catch (err) {
        if (shouldResetOgmiosConnection(err)) resetContext(ctx, promise);
        throw err;
      }
    },

    async close(): Promise<void> {
      closed = true;
      const pendingCtx = contextPromise;
      contextPromise = null;
      if (pendingCtx) {
        try {
          const ctx = await withTimeout(pendingCtx, 2_000, "Ogmios bridge close");
          await closeSocketWithTimeout(ctx.socket);
        } catch {
          void pendingCtx.then(
            (ctx) => closeSocketWithTimeout(ctx.socket),
            () => undefined,
          );
        }
      }
    },
  };
}

export async function buildWalletFromConfig(
  config: KeeperCliConfig,
  provider: Provider,
): Promise<{ readonly wallet: Wallet; readonly addressBytesHex: HexString }> {
  if (config.seedPhrase !== undefined) {
    const entropy = Core.mnemonicToEntropy(config.seedPhrase.trim(), Core.wordlist);
    const masterkey = await Core.Bip32PrivateKey.fromBip39Entropy(Buffer.from(entropy), "");
    await Core.initCrypto();
    if (config.addressIndex === 0) {
      const hot = await HotWallet.fromMasterkey(masterkey.hex(), provider, config.networkId);
      return { wallet: hot, addressBytesHex: hot.address.toBytes() };
    }
    const providerNetwork = (provider as { network?: number }).network;
    if (providerNetwork !== config.networkId) {
      throw new Error(
        `Provider networkId (${String(providerNetwork)}) does not match configured networkId (${config.networkId})`,
      );
    }
    const accountKey = masterkey.derive([
      HARDENED_OFFSET + 1852,
      HARDENED_OFFSET + 1815,
      HARDENED_OFFSET + 0,
    ]);
    const paymentKey = accountKey.derive([0, config.addressIndex]);
    const stakeKey = accountKey.derive([2, 0]);
    const coreAddr = new Core.Address({
      type: Core.AddressType.BasePaymentKeyStakeKey,
      networkId: config.networkId,
      paymentPart: {
        type: Core.CredentialType.KeyHash,
        hash: paymentKey.toPublic().toRawKey().hash().hex(),
      },
      delegationPart: {
        type: Core.CredentialType.KeyHash,
        hash: stakeKey.toPublic().toRawKey().hash().hex(),
      },
    });
    const HotWalletCtor = HotWallet as unknown as new (
      address: Core.Address,
      rewardAddress: Core.RewardAddress | undefined,
      signingKey: Core.Bip32PrivateKey,
      publicKey: Core.Bip32PublicKey,
      prov: Provider,
      stakePaymentKey?: Core.Bip32PrivateKey,
    ) => HotWallet;
    const hot = new HotWalletCtor(
      coreAddr,
      coreAddr.asReward(),
      paymentKey,
      paymentKey.toPublic(),
      provider,
      stakeKey,
    );
    return { wallet: hot, addressBytesHex: hot.address.toBytes() };
  }

  if (config.privateKeyHex !== undefined) {
    const keyHex = Core.Ed25519PrivateNormalKeyHex(config.privateKeyHex.trim().toLowerCase());
    const single = new HotSingleWallet(keyHex, config.networkId, provider);
    return { wallet: single, addressBytesHex: single.address.toBytes() };
  }

  throw new Error(
    "Live keeper adapter requires either KEEPER_SEED_PHRASE or KEEPER_PRIVATE_KEY_HEX",
  );
}

/**
 * Build a live `@blaze-cardano/sdk` + `@cardano-ogmios/client` `TxAdapter` and `KeeperWalletConfig`.
 */
export async function createLiveKeeperAdapter(
  config: KeeperCliConfig,
): Promise<LiveKeeperAdapterHandle> {
  const cleanups: (() => Promise<void>)[] = [];
  let cleanedUp = false;
  const runCleanups = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const fn of cleanups) {
      try {
        await fn();
      } catch {
        // ignore individual cleanup errors during shutdown
      }
    }
  };

  try {
    let provider: Provider;
    if (config.kupoUrl !== undefined && config.ogmiosUrl !== undefined) {
      const ogmiosBridge = await createOgmiosKupmiosBridge(config.ogmiosUrl);
      cleanups.push(() => ogmiosBridge.close());
      const kupmios = new Kupmios(
        normalizeKupoUrl(config.kupoUrl),
        ogmiosBridge as unknown as ConstructorParameters<typeof Kupmios>[1],
      );
      (kupmios as { network: number; networkName: NetworkName }).network = config.networkId;
      (kupmios as { network: number; networkName: NetworkName }).networkName =
        blockfrostNetworkName(config.network);
      provider = kupmios;
    } else if (config.blockfrostProjectId !== undefined) {
      const bf = new Blockfrost({
        network: blockfrostNetworkName(config.network),
        projectId: config.blockfrostProjectId,
      });
      if (config.blockfrostUrl !== undefined) {
        bf.url = normalizeBlockfrostUrl(config.blockfrostUrl);
      }
      provider = bf;
    } else {
      throw new Error(
        "Live keeper adapter requires either (KUPO_URL + OGMIOS_URL) or BLOCKFROST_PROJECT_ID",
      );
    }

    // Bound every provider HTTP/WS RPC with `DEFAULT_OGMIOS_TIMEOUT_MS` so a hung Kupo/Blockfrost
    // TCP socket can never freeze `KeeperRunner`'s single-flight 24/7 tick loop indefinitely.
    const provTimeoutMs = DEFAULT_OGMIOS_TIMEOUT_MS;
    const origGetParams = provider.getParameters.bind(provider);
    provider.getParameters = () => withTimeout(origGetParams(), provTimeoutMs, "Provider.getParameters");
    const origGetUnspent = provider.getUnspentOutputs.bind(provider);
    provider.getUnspentOutputs = (addr) =>
      withTimeout(origGetUnspent(addr), provTimeoutMs, "Provider.getUnspentOutputs");
    const origResolveUnspent = provider.resolveUnspentOutputs.bind(provider);
    provider.resolveUnspentOutputs = (inputs) =>
      withTimeout(origResolveUnspent(inputs), provTimeoutMs, "Provider.resolveUnspentOutputs");
    const origEvalTx = provider.evaluateTransaction.bind(provider);
    provider.evaluateTransaction = (tx, additionalUtxos) =>
      withTimeout(origEvalTx(tx, additionalUtxos), provTimeoutMs, "Provider.evaluateTransaction");
    const origPostTx = provider.postTransactionToChain.bind(provider);
    provider.postTransactionToChain = (tx) =>
      withTimeout(origPostTx(tx), provTimeoutMs, "Provider.postTransactionToChain");

    const { wallet: blazeWallet, addressBytesHex } = await buildWalletFromConfig(config, provider);

    // Protect published reference-script UTxOs if the keeper wallet shares an address with a ref-script
    // holder: Blaze's coin/collateral selector (`micahsSelector`) does not exclude scriptRef UTxOs.
    // Also exclude recently-submitted (unconfirmed) wallet inputs via `PendingSpendTracker` to prevent
    // intra-tick and cross-tick `BadInputsUTxO` wallet collisions before the next Cardano block confirms.
    const pendingWalletSpends = new PendingSpendTracker(config.pendingStateTtlMs);
    const origGetUnspentOutputs = blazeWallet.getUnspentOutputs.bind(blazeWallet);
    blazeWallet.getUnspentOutputs = async () => {
      const nowMs = Date.now();
      pendingWalletSpends.prune(nowMs);
      const utxos = await withTimeout(
        origGetUnspentOutputs(),
        provTimeoutMs,
        "Wallet.getUnspentOutputs",
      );
      const liveKeys = new Set<string>();
      for (const u of utxos) {
        const inp = u.input();
        liveKeys.add(`${String(inp.transactionId()).toLowerCase()}#${Number(inp.index())}`);
      }
      pendingWalletSpends.clearMissing(liveKeys);
      return utxos.filter((u) => {
        if (u.output().scriptRef() !== undefined) return false;
        const inp = u.input();
        const key = `${String(inp.transactionId()).toLowerCase()}#${Number(inp.index())}`;
        return !pendingWalletSpends.isPending(key, nowMs);
      });
    };
    // Prefer a pure-ADA, zero-scriptRef UTxO >= 10 ADA (falling back to largest >= 2 ADA targeting >= 10 ADA
    // across up to 3 inputs, accepting >= 5 ADA if wallet has less) so Blaze's `prepareCollateral` never trips
    // `collateralReturn < minUTxO` on high-fee txs or falls back to native-asset UTxOs.
    blazeWallet.getCollateral = async () => {
      const utxos = await blazeWallet.getUnspentOutputs();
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

    const blaze = await Blaze.from(provider, blazeWallet);
    const coreBridge: BlazeCoreBridge = createBlazeCoreBridge(
      Core as unknown as BlazeCoreModuleLike,
    );

    const decoded = decodeCardanoAddressHex(addressBytesHex);
    const address = decoded.address;
    if (address.paymentCredential.type !== "VerificationKey") {
      throw new Error("Live keeper wallet address must use a VerificationKey payment credential");
    }
    const vkh: Hash28 = address.paymentCredential.hash.toLowerCase();

    // Under Kupmios, `tx.complete()` already evaluates via `ogmiosBridge` and writes exact ExUnits into CBOR;
    // do not open a redundant 2nd Ogmios WebSocket or double-evaluate every transaction.
    let evaluator: OgmiosEvaluatorHandle | undefined;
    const usingKupmios = config.kupoUrl !== undefined && config.ogmiosUrl !== undefined;
    if (!usingKupmios && config.ogmiosUrl !== undefined) {
      evaluator = createOgmiosEvaluator(config.ogmiosUrl);
      cleanups.push(() => evaluator!.close());
    }

    const adapter = new BlazeTxAdapter({
      blaze: blaze as unknown as BlazeInstanceLike,
      core: coreBridge,
      networkId: config.networkId,
      slotConfig: config.slotConfig,
      ...(evaluator !== undefined
        ? { evaluateExUnits: (txHex) => evaluator!.evaluateTransaction(txHex) }
        : {}),
    });

    const origSubmitTx = adapter.submitTx.bind(adapter);
    adapter.submitTx = async (signed: SignedTx): Promise<HexString> => {
      const txHash = await origSubmitTx(signed);
      const nowMs = Date.now();
      for (const inp of signed.evaluated.sortedInputs) {
        pendingWalletSpends.markSpent(outRefKey(inp.ref), nowMs);
      }
      return txHash;
    };

    const wallet: KeeperWalletConfig = {
      signerAddress: address,
      settlerRewardAddress: address,
      userCredentials: [address.paymentCredential],
      ...(address.stakeCredential !== null
        ? { allowedUserStakeCredentials: [address.stakeCredential.credential] }
        : {}),
      auth: { kind: "Key", vkh },
      networkId: config.networkId,
      slotConfig: config.slotConfig,
    };

    return {
      adapter,
      wallet,
      address,
      vkh,
      slotConfig: config.slotConfig,
      signTx: (evaluated) => adapter.signTx(evaluated),
      submitTx: (signed) => adapter.submitTx(signed),
      cleanup: runCleanups,
    };
  } catch (err) {
    await runCleanups();
    throw err;
  }
}
