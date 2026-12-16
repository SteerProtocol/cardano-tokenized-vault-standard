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

function createOgmiosEvaluator(ogmiosUrl: string): OgmiosEvaluatorHandle {
  const connection = parseOgmiosUrlToConnection(ogmiosUrl);
  let closed = false;
  let contextPromise: Promise<InteractionContext> | null = null;
  let txSubmitClient: TransactionSubmission.TransactionSubmissionClient | null = null;

  async function ensureClient(): Promise<TransactionSubmission.TransactionSubmissionClient> {
    if (closed) {
      throw new Error("Ogmios evaluator is closed");
    }
    if (!txSubmitClient) {
      if (!contextPromise) {
        let resolvedCtx: InteractionContext | null = null;
        let errored = false;
        let pending: Promise<InteractionContext> | null = null;
        pending = createInteractionContext(
          () => {
            errored = true;
            if (contextPromise === pending) {
              contextPromise = null;
              txSubmitClient = null;
            }
            if (resolvedCtx) {
              closeSocketQuietly(resolvedCtx.socket);
            }
          },
          () => {
            if (contextPromise === pending) {
              contextPromise = null;
              txSubmitClient = null;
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
        throw new Error("Ogmios evaluator is closed");
      }
      let client: TransactionSubmission.TransactionSubmissionClient;
      try {
        client = await createTransactionSubmissionClient(ctx);
      } catch (err) {
        if (contextPromise === activePromise) {
          contextPromise = null;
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
      txSubmitClient = client;
    }
    return txSubmitClient;
  }

  return {
    async evaluateTransaction(txHex: HexString): Promise<Readonly<Record<string, ExUnits>>> {
      const client = await ensureClient();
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

    async close(): Promise<void> {
      closed = true;
      const client = txSubmitClient;
      const pendingCtx = contextPromise;
      txSubmitClient = null;
      contextPromise = null;
      if (client) {
        try {
          await client.shutdown();
        } catch {
          // ignore shutdown errors
        }
      }
      if (pendingCtx) {
        try {
          const ctx = await pendingCtx;
          await closeSocketWithTimeout(ctx.socket);
        } catch {
          // ignore socket close errors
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

async function createOgmiosKupmiosBridge(ogmiosUrl: string): Promise<OgmiosKupmiosBridge> {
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
      // Do NOT forward Kupmios's `additionalUtxos` (avoids Ogmios v6 error 3002 caused by
      // `@blaze-cardano/query`'s `!utxosToDrop.includes(utxo)` reference-equality bug).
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
          // ignore socket close errors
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

    const { wallet: blazeWallet, addressBytesHex } = await buildWalletFromConfig(config, provider);

    // Protect published reference-script UTxOs if the keeper wallet shares an address with a ref-script
    // holder: Blaze's coin/collateral selector (`micahsSelector`) does not exclude scriptRef UTxOs.
    const origGetUnspentOutputs = blazeWallet.getUnspentOutputs.bind(blazeWallet);
    blazeWallet.getUnspentOutputs = async () => {
      const utxos = await origGetUnspentOutputs();
      return utxos.filter((u) => u.output().scriptRef() === undefined);
    };
    // Prefer a pure-ADA, zero-scriptRef UTxO >= 10 ADA (falling back to largest >= 2 ADA) so Blaze's
    // `prepareCollateral` never trips `collateralReturn < minUTxO` on high-fee txs or falls back to
    // native-asset UTxOs (HotWallet/HotSingleWallet.getCollateral() returns [] by default).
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
        if (acc >= 5_000_000n) break;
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

    let evaluator: OgmiosEvaluatorHandle | undefined;
    if (config.ogmiosUrl !== undefined) {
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
