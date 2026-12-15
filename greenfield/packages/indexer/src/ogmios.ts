// Ogmios v6 ChainSync Adapter backed by `@cardano-ogmios/client` & `@cardano-ogmios/schema` (CVS-ECOSYSTEM §6.1)
// Translates Ogmios `findIntersection` / `nextBlock` (`rollForward` / `rollBackward`) messages
// directly into `CvsBlockIngestor.applyBlock` / `rollbackToSlot`.

import {
  createChainSynchronizationClient,
  createConnectionObject,
  createInteractionContext,
  safeJSON,
  type ChainSynchronization,
  type Connection,
  type ConnectionConfig,
  type InteractionContext,
  type Schema,
} from "@cardano-ogmios/client";
import {
  blake2b224Hex,
  compareBytes,
  hexToBytes,
  type Hash28,
  type Hash32,
  type HexString,
} from "@cvs/core";
import { compareLedgerRewardAccount, type DecodedRewardAccount } from "@cvs/tx";
import type {
  ChainBlock,
  ChainOutput,
  ChainRedeemer,
  ChainTip,
  ChainTx,
  CvsBlockIngestor,
} from "./ingestor.ts";
import { decodeRewardAccountBech32 } from "./schema.ts";

// ----------------------------------------------------------------------------
// Precision-Preserving JSON Parser (delegated to `@cardano-ogmios/client` `safeJSON`)
// ----------------------------------------------------------------------------

/**
 * Parse an Ogmios JSON-RPC payload while preserving 64-bit+ integer quantities
 * via `@cardano-ogmios/client`'s `safeJSON` (`@cardanosolutions/json-bigint` native BigInt).
 */
export function parseOgmiosJson<T = unknown>(text: string): T {
  return safeJSON.parse(text) as T;
}

// ----------------------------------------------------------------------------
// Ogmios v6 Wire Types (anchored to `@cardano-ogmios/schema`)
// ----------------------------------------------------------------------------

export type OgmiosPoint = Schema.PointOrOrigin;

export type OgmiosTip = Schema.Tip;

export type OgmiosTxInput = Schema.TransactionOutputReference;

export type OgmiosFindIntersectionResult = Schema.IntersectionFound["result"];

export type OgmiosQuantity = number | string | bigint;

export interface OgmiosValue {
  readonly ada?: { readonly lovelace: OgmiosQuantity };
  readonly [policyId: string]:
    | { readonly lovelace: OgmiosQuantity }
    | Readonly<Record<string, OgmiosQuantity>>
    | undefined;
}

export interface OgmiosTxOutput {
  readonly address: Schema.Address;
  readonly value: OgmiosValue;
  readonly datum?: HexString;
  readonly datumHash?: Hash32;
  readonly script?: {
    readonly language?: string;
    readonly cbor?: HexString;
    readonly hash?: string;
  };
}

export interface OgmiosRedeemer {
  readonly validator: Schema.Redeemer["validator"];
  readonly redeemer: HexString;
}

export interface OgmiosTransaction {
  readonly id: Hash32;
  readonly spends?: Schema.Transaction["spends"];
  readonly inputs?: readonly OgmiosTxInput[];
  readonly collaterals?: readonly OgmiosTxInput[];
  readonly outputs?: readonly OgmiosTxOutput[];
  readonly collateralReturn?: OgmiosTxOutput;
  readonly mint?: Readonly<Record<string, Readonly<Record<string, OgmiosQuantity>>>>;
  readonly withdrawals?: Readonly<
    Record<string, { readonly ada: { readonly lovelace: OgmiosQuantity } }>
  >;
  readonly redeemers?: readonly OgmiosRedeemer[];
  readonly metadata?: {
    readonly labels?: Readonly<Record<string, { readonly json?: unknown }>>;
  };
  readonly cbor?: HexString;
}

export interface OgmiosBlock {
  readonly type?: string;
  readonly era?: string;
  readonly id: Hash32;
  readonly slot?: number;
  readonly height: number;
  readonly transactions?: readonly OgmiosTransaction[];
}

export type OgmiosNextBlockResult =
  | {
      readonly direction: "forward";
      readonly tip: Schema.TipOrOrigin;
      readonly block: OgmiosBlock;
    }
  | {
      readonly direction: "backward";
      readonly tip: Schema.TipOrOrigin;
      readonly point: OgmiosPoint;
    };

export interface OgmiosJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly method: "findIntersection" | "nextBlock";
  readonly params?: Readonly<Record<string, unknown>>;
  readonly id: string | number;
}

export interface OgmiosJsonRpcResponse<T = unknown> {
  readonly jsonrpc: "2.0";
  readonly method?: string;
  readonly result?: T;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
  readonly id: string | number | null;
}

export interface OgmiosSyncStepOutcome {
  readonly action: "rollForward" | "rollBackward" | "intersectionFound";
  readonly slot: number;
  readonly tip?: ChainTip;
}

// ----------------------------------------------------------------------------
// Ogmios v6 -> CVS ChainBlock Translation
// ----------------------------------------------------------------------------

function translateOgmiosValue(val: OgmiosValue): {
  readonly lovelace: bigint;
  readonly assets: Record<string, bigint>;
} {
  const lovelace = val.ada?.lovelace !== undefined ? BigInt(val.ada.lovelace) : 0n;
  const assets: Record<string, bigint> = {};
  for (const [policy, entry] of Object.entries(val)) {
    if (policy === "ada" || !entry || typeof entry !== "object") continue;
    const lowerPolicy = policy.toLowerCase();
    for (const [assetName, qty] of Object.entries(entry)) {
      if (qty === undefined) continue;
      const big = BigInt(qty);
      if (big > 0n) {
        assets[`${lowerPolicy}.${assetName.toLowerCase()}`] = big;
      }
    }
  }
  return { lovelace, assets };
}

function translateOgmiosMint(
  mint: Readonly<Record<string, Readonly<Record<string, OgmiosQuantity>>>> | undefined,
): Record<string, bigint> | undefined {
  if (!mint) return undefined;
  const out: Record<string, bigint> = {};
  for (const [policy, entry] of Object.entries(mint)) {
    const lowerPolicy = policy.toLowerCase();
    for (const [assetName, qty] of Object.entries(entry)) {
      const big = BigInt(qty);
      if (big !== 0n) {
        out[`${lowerPolicy}.${assetName.toLowerCase()}`] = big;
      }
    }
  }
  return out;
}

const HASH28_HEX_RE = /^[0-9a-f]{56}$/;

function deriveOgmiosScriptHash(
  script:
    | { readonly language?: string; readonly cbor?: HexString; readonly hash?: string }
    | undefined,
): Hash28 | null {
  if (!script) return null;
  if (script.hash) return script.hash.toLowerCase();
  if (!script.cbor) return null;
  const lang = script.language?.toLowerCase();
  let prefix: number;
  if (lang === "plutus:v1") {
    prefix = 0x01;
  } else if (lang === "plutus:v2") {
    prefix = 0x02;
  } else if (lang === "plutus:v3") {
    prefix = 0x03;
  } else if (lang === "native") {
    prefix = 0x00;
  } else {
    return null;
  }
  try {
    const raw = hexToBytes(script.cbor);
    const prefixed = new Uint8Array(1 + raw.length);
    prefixed[0] = prefix;
    prefixed.set(raw, 1);
    return blake2b224Hex(prefixed);
  } catch {
    return null;
  }
}

function translateOgmiosOutput(o: OgmiosTxOutput, outputIndex?: number): ChainOutput {
  const { lovelace, assets } = translateOgmiosValue(o.value);
  return {
    ...(outputIndex !== undefined ? { outputIndex } : {}),
    address: o.address,
    value: { lovelace, assets },
    inlineDatumCbor: o.datum ?? null,
    referenceScriptHash: deriveOgmiosScriptHash(o.script),
  };
}

export function translateOgmiosBlock(block: OgmiosBlock): ChainBlock {
  if (block.slot === undefined) {
    throw new Error(
      `Cannot translate Ogmios block ${block.id} without a slot (type=${block.type ?? "unknown"})`,
    );
  }

  const transactions: ChainTx[] = (block.transactions ?? []).map((tx) => {
    // Phase-2 script validation failure: ledger consumes ONLY collaterals and emits ONLY collateralReturn
    // at explicit outputIndex = tx.outputs.length (never applies tx.inputs, tx.outputs, tx.mint, or tx.redeemers).
    if (tx.spends === "collaterals") {
      const inputs = (tx.collaterals ?? []).map((i) => ({
        transactionId: i.transaction.id.toLowerCase(),
        outputIndex: i.index,
      }));
      const collateralOutputIndex = tx.outputs?.length ?? 0;
      const outputs: ChainOutput[] = tx.collateralReturn
        ? [translateOgmiosOutput(tx.collateralReturn, collateralOutputIndex)]
        : [];
      return {
        txId: tx.id.toLowerCase(),
        inputs,
        outputs,
        mint: {},
        redeemers: [],
        auxiliaryData: null,
      };
    }

    const inputs = (tx.inputs ?? []).map((i) => ({
      transactionId: i.transaction.id.toLowerCase(),
      outputIndex: i.index,
    }));
    const outputs: ChainOutput[] = (tx.outputs ?? []).map((o) => translateOgmiosOutput(o));

    // Canonically sort mint policies by raw 28-byte policy ID (matches Cardano Ledger mint redeemer indexing)
    const sortedMintPolicies: Hash28[] = tx.mint
      ? [...new Set(Object.keys(tx.mint).map((p) => p.toLowerCase()))]
          .filter((p) => HASH28_HEX_RE.test(p))
          .sort((a, b) => compareBytes(hexToBytes(a), hexToBytes(b)))
      : [];

    // Decode & sort withdrawals by exact Cardano Ledger Ord RewardAccount (matches Plutus withdraw redeemer indexing)
    const decodedWithdrawals: DecodedRewardAccount[] = [];
    if (tx.withdrawals) {
      for (const account of Object.keys(tx.withdrawals)) {
        try {
          decodedWithdrawals.push(decodeRewardAccountBech32(account));
        } catch {
          // ignore unparseable reward account key
        }
      }
      decodedWithdrawals.sort(compareLedgerRewardAccount);
    }

    const redeemers: ChainRedeemer[] = (tx.redeemers ?? []).flatMap((r): ChainRedeemer[] => {
      const p = r.validator.purpose;
      if (p === "spend") {
        return [{ tag: "spend", index: r.validator.index, dataCbor: r.redeemer }];
      }
      if (p === "mint") {
        const policy = sortedMintPolicies[r.validator.index];
        return [{ tag: "mint", index: r.validator.index, policy, dataCbor: r.redeemer }];
      }
      if (p === "withdraw") {
        const w = decodedWithdrawals[r.validator.index];
        const scriptHash =
          w?.credential.type === "Script" ? w.credential.hash.toLowerCase() : undefined;
        return [{ tag: "withdraw", index: r.validator.index, scriptHash, dataCbor: r.redeemer }];
      }
      if (p === "publish") {
        return [{ tag: "cert", index: r.validator.index, dataCbor: r.redeemer }];
      }
      return [];
    });
    const raw721 = tx.metadata?.labels?.["721"]?.json;
    const cip25 =
      raw721 !== null && typeof raw721 === "object" && !Array.isArray(raw721)
        ? (raw721 as Readonly<Record<string, unknown>>)
        : null;
    return {
      txId: tx.id.toLowerCase(),
      inputs,
      outputs,
      mint: translateOgmiosMint(tx.mint),
      redeemers,
      auxiliaryData: cip25 ? { cip25 } : null,
      rawTxCborHex: tx.cbor,
    };
  });

  return {
    slot: block.slot,
    blockHash: block.id.toLowerCase(),
    height: block.height,
    transactions,
  };
}

// ----------------------------------------------------------------------------
// OgmiosChainSyncAdapter (Transport-Agnostic + `@cardano-ogmios/client` Runner)
// ----------------------------------------------------------------------------

function buildOgmiosConnection(urlStr: string): Connection {
  const parsed = new URL(urlStr);
  const tls = parsed.protocol === "wss:" || parsed.protocol === "https:";
  const port = parsed.port.length > 0 ? Number(parsed.port) : tls ? 443 : 80;
  const host = parsed.hostname;
  const fullPath = `${parsed.pathname}${parsed.search}`;
  const hasCustomPath = fullPath.length > 0 && fullPath !== "/";
  const pathSuffix = hasCustomPath ? fullPath : "";
  const hasAuth = parsed.username.length > 0 || parsed.password.length > 0;
  const authPrefix = hasAuth
    ? `${parsed.username}${parsed.password.length > 0 ? `:${parsed.password}` : ""}@`
    : "";
  const isIpv6 = host.includes(":");

  const cfg: ConnectionConfig =
    hasCustomPath || hasAuth || isIpv6
      ? {
          address: {
            http: `${tls ? "https" : "http"}://${authPrefix}${parsed.host}${pathSuffix}`,
            webSocket: `${tls ? "wss" : "ws"}://${authPrefix}${parsed.host}${pathSuffix}`,
          },
        }
      : { host, port, tls };

  return createConnectionObject(cfg);
}

function closeClientSocket(
  client: ChainSynchronization.ChainSynchronizationClient | null,
  context: InteractionContext | null,
): void {
  const socket = client?.context.socket ?? context?.socket ?? null;
  if (!socket) return;
  try {
    if (socket.readyState === socket.OPEN) {
      socket.close(1000, "adapter-stop");
    } else if (typeof (socket as { terminate?: () => void }).terminate === "function") {
      (socket as { terminate: () => void }).terminate();
    } else if (socket.readyState === socket.CONNECTING) {
      socket.close();
    }
  } catch {
    // ignore close race
  }
}

export interface OgmiosAdapterOptions {
  readonly url?: string;
  readonly fallbackPoints?: readonly OgmiosPoint[];
  readonly pruneIntervalBlocks?: number;
  readonly inFlight?: number;
}

export class OgmiosChainSyncAdapter {
  private readonly ingestor: CvsBlockIngestor;
  private readonly url: string;
  private readonly fallbackPoints: readonly OgmiosPoint[];
  private readonly pruneIntervalBlocks: number;
  private readonly inFlight: number;
  private reqCounter = 0;
  private blocksSincePrune = 0;
  private context: InteractionContext | null = null;
  private client: ChainSynchronization.ChainSynchronizationClient | null = null;
  private stopped = false;
  private generation = 0;

  constructor(ingestor: CvsBlockIngestor, opts: OgmiosAdapterOptions = {}) {
    this.ingestor = ingestor;
    this.url = opts.url ?? "ws://127.0.0.1:1337";
    this.fallbackPoints = opts.fallbackPoints ?? ["origin"];
    this.pruneIntervalBlocks = opts.pruneIntervalBlocks ?? 100;
    this.inFlight = Math.max(1, opts.inFlight ?? 1);
  }

  private async buildIntersectionPoints(): Promise<OgmiosPoint[]> {
    const locators = await this.ingestor.db.getExponentialIntersectionLocators(
      this.ingestor.rollbackWindowDepth,
    );
    return [
      ...locators.map((l) => ({ slot: l.slot, id: l.blockHash })),
      ...this.fallbackPoints,
    ];
  }

  /**
   * Build an Ogmios v6 `findIntersection` JSON-RPC request using exponential backward locators
   * (`1, 2, 4, 8, ..., 2048, k=2160`) from `block_cursors`, falling back to `fallbackPoints`.
   */
  async buildFindIntersectionRequest(id?: string | number): Promise<OgmiosJsonRpcRequest> {
    const points = await this.buildIntersectionPoints();
    return {
      jsonrpc: "2.0",
      method: "findIntersection",
      params: { points },
      id: id ?? `fi-${++this.reqCounter}`,
    };
  }

  /** Build an Ogmios v6 `nextBlock` JSON-RPC request. */
  buildNextBlockRequest(id?: string | number): OgmiosJsonRpcRequest {
    return {
      jsonrpc: "2.0",
      method: "nextBlock",
      id: id ?? `nb-${++this.reqCounter}`,
    };
  }

  /** Process an Ogmios v6 `findIntersection` result (updating observed chain tip). */
  processFindIntersectionResult(res: OgmiosFindIntersectionResult): OgmiosSyncStepOutcome {
    const tip = this.updateTip(res.tip);
    const slot = res.intersection === "origin" ? 0 : res.intersection.slot;
    return { action: "intersectionFound", slot, tip };
  }

  /**
   * Process an Ogmios v6 `nextBlock` result (`forward` -> `applyBlock`, `backward` -> `rollbackToSlot`).
   */
  async processNextBlockResult(res: OgmiosNextBlockResult): Promise<OgmiosSyncStepOutcome> {
    if (res.direction === "forward") {
      const tip = this.updateTip(res.tip);
      // Skip Byron Epoch Boundary Blocks (EBBs) which have no slot
      if (res.block.type === "ebb" || res.block.slot === undefined) {
        const latestSlot = (await this.ingestor.db.getLatestCursor())?.slot ?? 0;
        return { action: "rollForward", slot: latestSlot, tip };
      }
      const chainBlock = translateOgmiosBlock(res.block);
      await this.ingestor.applyBlock(chainBlock);
      this.blocksSincePrune += 1;
      if (this.pruneIntervalBlocks > 0 && this.blocksSincePrune >= this.pruneIntervalBlocks) {
        this.blocksSincePrune = 0;
        await this.ingestor.db.pruneFinalizedCheckpoints(this.ingestor.rollbackWindowDepth);
      }
      return { action: "rollForward", slot: chainBlock.slot, tip };
    }
    const targetSlot = res.point === "origin" ? 0 : res.point.slot;
    await this.ingestor.rollbackToSlot(targetSlot);
    const tip = this.updateTip(res.tip);
    return { action: "rollBackward", slot: targetSlot, tip };
  }

  /** Dispatch a parsed Ogmios JSON-RPC response message directly. */
  async handleJsonRpcResponse(msg: OgmiosJsonRpcResponse): Promise<OgmiosSyncStepOutcome> {
    if (msg.error) {
      throw new Error(`Ogmios JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
    }
    const res = msg.result as Record<string, unknown> | undefined;
    if (!res) {
      throw new Error("Ogmios JSON-RPC response missing result");
    }
    if ("direction" in res) {
      return this.processNextBlockResult(res as unknown as OgmiosNextBlockResult);
    }
    if ("intersection" in res) {
      return this.processFindIntersectionResult(res as unknown as OgmiosFindIntersectionResult);
    }
    throw new Error("Unrecognized Ogmios JSON-RPC result shape");
  }

  /**
   * Start streaming ChainSync via `@cardano-ogmios/client` (`createInteractionContext` +
   * `createChainSynchronizationClient` with `sequential: true` so blocks/rollbacks never interleave).
   */
  start(onOutcome?: (outcome: OgmiosSyncStepOutcome) => void, onError?: (err: unknown) => void): void {
    this.stop();
    this.stopped = false;
    const gen = ++this.generation;
    void this.connectAndStream(gen, onOutcome, onError);
  }

  private async connectAndStream(
    gen: number,
    onOutcome?: (outcome: OgmiosSyncStepOutcome) => void,
    onError?: (err: unknown) => void,
  ): Promise<void> {
    let context: InteractionContext | null = null;
    let client: ChainSynchronization.ChainSynchronizationClient | null = null;
    let releaseResumeGate!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResumeGate = resolve;
    });

    try {
      const connection = buildOgmiosConnection(this.url);
      context = await createInteractionContext(
        (err) => {
          if (!this.stopped && gen === this.generation) {
            onError?.(err);
          }
        },
        (code, reason) => {
          if (this.context === context) {
            this.context = null;
            this.client = null;
          }
          if (!this.stopped && gen === this.generation) {
            onError?.(
              new Error(
                `Ogmios WebSocket closed unexpectedly (code=${code}, reason=${reason || "none"})`,
              ),
            );
          }
        },
        { connection: { address: connection.address, maxPayload: connection.maxPayload } },
      );

      if (this.stopped || gen !== this.generation) {
        closeClientSocket(null, context);
        releaseResumeGate();
        return;
      }
      this.context = context;
      const activeContext = context;

      const handleStreamError = (err: unknown): void => {
        const isCurrent = !this.stopped && gen === this.generation;
        if (isCurrent) {
          this.generation += 1;
          this.client = null;
          this.context = null;
          closeClientSocket(client, activeContext);
          onError?.(err);
        }
      };

      client = await createChainSynchronizationClient(
        activeContext,
        {
          rollForward: async ({ block, tip }, requestNext) => {
            await resumeGate;
            if (this.stopped || gen !== this.generation) return;
            try {
              const outcome = await this.processNextBlockResult({
                direction: "forward",
                tip,
                block: block as OgmiosBlock,
              });
              if (this.stopped || gen !== this.generation) return;
              onOutcome?.(outcome);
              if (
                !this.stopped &&
                gen === this.generation &&
                activeContext.socket.readyState === activeContext.socket.OPEN
              ) {
                requestNext();
              }
            } catch (err) {
              handleStreamError(err);
            }
          },
          rollBackward: async ({ point, tip }, requestNext) => {
            await resumeGate;
            if (this.stopped || gen !== this.generation) return;
            try {
              const outcome = await this.processNextBlockResult({
                direction: "backward",
                tip,
                point,
              });
              if (this.stopped || gen !== this.generation) return;
              onOutcome?.(outcome);
              if (
                !this.stopped &&
                gen === this.generation &&
                activeContext.socket.readyState === activeContext.socket.OPEN
              ) {
                requestNext();
              }
            } catch (err) {
              handleStreamError(err);
            }
          },
        },
        { sequential: true },
      );

      if (this.stopped || gen !== this.generation) {
        closeClientSocket(client, activeContext);
        releaseResumeGate();
        return;
      }
      this.client = client;

      const points = await this.buildIntersectionPoints();
      if (this.stopped || gen !== this.generation) {
        closeClientSocket(client, activeContext);
        releaseResumeGate();
        return;
      }

      const resumed = await client.resume(points, this.inFlight);
      if (this.stopped || gen !== this.generation) {
        closeClientSocket(client, activeContext);
        releaseResumeGate();
        return;
      }

      const intersectionOutcome = this.processFindIntersectionResult(resumed);
      onOutcome?.(intersectionOutcome);
      releaseResumeGate();
    } catch (err) {
      releaseResumeGate();
      const isCurrent = !this.stopped && gen === this.generation;
      if (isCurrent) {
        this.generation += 1;
        this.client = null;
        this.context = null;
      } else {
        if (this.client === client) this.client = null;
        if (this.context === context) this.context = null;
      }
      closeClientSocket(client, context);
      if (isCurrent) {
        onError?.(err);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    const client = this.client;
    const context = this.context;
    this.client = null;
    this.context = null;
    closeClientSocket(client, context);
  }

  private updateTip(tip: Schema.TipOrOrigin): ChainTip | undefined {
    if (tip === "origin") return undefined;
    const ct: ChainTip = {
      slot: tip.slot,
      blockHash: tip.id.toLowerCase(),
      height: tip.height,
    };
    this.ingestor.setChainTip(ct);
    return ct;
  }
}
