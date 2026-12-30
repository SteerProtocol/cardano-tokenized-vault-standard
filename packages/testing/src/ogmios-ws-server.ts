// Local Ogmios v6 JSON-RPC ChainSync WebSocket Server (backed by `ws`).
// Translates real Conway CBOR transactions (`@cvs/tx` `decodeConwayTransaction`) into exact
// Ogmios v6 `Praos` blocks compatible with `@cvs/indexer`'s `OgmiosChainSyncAdapter`,
// including live `findIntersection`, `nextBlock` (`forward`), and chain-reorg `backward` rollbacks.

import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { hexToBytes, type Hash32, type HexString } from "@cvs/core";
import {
  bech32Encode,
  decodeConwayTransaction,
  type DecodedTxOutput,
} from "@cvs/tx";
import type {
  OgmiosBlock,
  OgmiosNextBlockResult,
  OgmiosPoint,
  OgmiosRedeemer,
  OgmiosTip,
  OgmiosTransaction,
  OgmiosTxOutput,
  OgmiosValue,
} from "@cvs/indexer";

// ----------------------------------------------------------------------------
// Conway CBOR -> Ogmios v6 Wire Translation
// ----------------------------------------------------------------------------

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function toJsonQty(v: bigint): number | string {
  if (v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT) {
    return Number(v);
  }
  return v.toString();
}

function scriptVersionToOgmiosLanguage(version: 0 | 1 | 2 | 3): string {
  switch (version) {
    case 0:
      return "native";
    case 1:
      return "plutus:v1";
    case 2:
      return "plutus:v2";
    case 3:
      return "plutus:v3";
  }
}

function decodedOutputToOgmios(out: DecodedTxOutput): OgmiosTxOutput {
  const hrp = out.networkId === 1 ? "addr" : "addr_test";
  const address = bech32Encode(hrp, hexToBytes(out.addressHex));

  const value: Record<string, { lovelace: number | string } | Record<string, number | string>> = {
    ada: { lovelace: toJsonQty(out.value.lovelace) },
  };
  for (const [key, qty] of Object.entries(out.value.assets)) {
    if (qty === 0n) continue;
    const dot = key.indexOf(".");
    if (dot < 0) continue;
    const policy = key.slice(0, dot).toLowerCase();
    const assetName = key.slice(dot + 1).toLowerCase();
    let policyMap = value[policy] as Record<string, number | string> | undefined;
    if (!policyMap) {
      policyMap = {};
      value[policy] = policyMap;
    }
    policyMap[assetName] = toJsonQty(qty);
  }

  return {
    address,
    value: value as OgmiosValue,
    ...(out.inlineDatumCborHex !== null ? { datum: out.inlineDatumCborHex } : {}),
    ...(out.datumHash !== null ? { datumHash: out.datumHash } : {}),
    ...(out.referenceScript !== null
      ? {
          script: {
            language: scriptVersionToOgmiosLanguage(out.referenceScript.version),
            hash: out.referenceScript.hash,
            cbor: out.referenceScript.cborHex,
          },
        }
      : {}),
  };
}

/**
 * Decode a real Conway transaction CBOR hex string into an Ogmios v6 `OgmiosTransaction` wire object.
 */
export function conwayTxHexToOgmiosTransaction(txHex: HexString): OgmiosTransaction {
  const normHex = txHex.toLowerCase();
  const decoded = decodeConwayTransaction(hexToBytes(normHex), { strictCanonical: false });

  const inputs = decoded.body.inputs.map((inp) => ({
    transaction: { id: inp.transactionId.toLowerCase() },
    index: inp.outputIndex,
  }));

  const collaterals = decoded.body.collateralInputs.map((col) => ({
    transaction: { id: col.transactionId.toLowerCase() },
    index: col.outputIndex,
  }));

  const outputs = decoded.body.outputs.map(decodedOutputToOgmios);
  const collateralReturn = decoded.body.collateralReturn
    ? decodedOutputToOgmios(decoded.body.collateralReturn)
    : undefined;

  const mintEntries = Object.entries(decoded.body.mint).filter(([, q]) => q !== 0n);
  let mint: Record<string, Record<string, number | string>> | undefined;
  if (mintEntries.length > 0) {
    mint = {};
    for (const [key, qty] of mintEntries) {
      const dot = key.indexOf(".");
      if (dot < 0) continue;
      const policy = key.slice(0, dot).toLowerCase();
      const assetName = key.slice(dot + 1).toLowerCase();
      let policyMap = mint[policy];
      if (!policyMap) {
        policyMap = {};
        mint[policy] = policyMap;
      }
      policyMap[assetName] = toJsonQty(qty);
    }
  }

  let withdrawals: Record<string, { readonly ada: { readonly lovelace: number | string } }> | undefined;
  if (decoded.body.withdrawals.length > 0) {
    withdrawals = {};
    for (const wd of decoded.body.withdrawals) {
      const hrp = wd.networkId === 1 ? "stake" : "stake_test";
      const bech32 = bech32Encode(hrp, hexToBytes(wd.rewardAccountHex));
      withdrawals[bech32] = { ada: { lovelace: toJsonQty(wd.lovelace) } };
    }
  }

  const redeemers: OgmiosRedeemer[] = decoded.witnessSet.redeemers.map((r) => ({
    validator: {
      purpose: r.tag === "cert" ? "publish" : r.tag,
      index: r.index,
    },
    redeemer: r.rawDataHex,
  }));

  return {
    id: decoded.body.txBodyHash.toLowerCase(),
    spends: decoded.isValid ? "inputs" : "collaterals",
    inputs,
    ...(collaterals.length > 0 ? { collaterals } : {}),
    outputs,
    ...(collateralReturn ? { collateralReturn } : {}),
    ...(mint ? { mint } : {}),
    ...(withdrawals ? { withdrawals } : {}),
    ...(redeemers.length > 0 ? { redeemers } : {}),
    cbor: normHex,
  };
}

// ----------------------------------------------------------------------------
// Ogmios v6 JSON-RPC WebSocket Test Server
// ----------------------------------------------------------------------------

/** Default loopback bind host for the local mock Ogmios WebSocket test server. */
const DEFAULT_MOCK_OGMIOS_HOST = "127.0.0.1";

/** Default synthetic network label reported by the mock Ogmios `/health` endpoint. */
const DEFAULT_MOCK_OGMIOS_NETWORK = "preview";

/** Synthetic Ogmios v6 server version string returned by the mock `/health` endpoint. */
const MOCK_OGMIOS_HEALTH_VERSION = "v6.11.0";

export interface OgmiosWsTestServerOptions {
  /** Bind host for the local mock test server (defaults to loopback `"127.0.0.1"`). */
  readonly host?: string;
  /** Bind port for the local mock test server (defaults to `0`, ephemeral OS-assigned port). */
  readonly port?: number;
  readonly initialSlot?: number;
  readonly slotStep?: number;
  /** Synthetic Cardano network label reported on mock `GET /health` responses (defaults to `"preview"`). */
  readonly network?: string;
}

export interface PushBlockOptions {
  readonly slot?: number;
  readonly blockId?: Hash32;
}

interface ClientSession {
  readonly ws: WebSocket;
  readonly queue: OgmiosNextBlockResult[];
  readonly pendingNextBlockIds: unknown[];
}

export class OgmiosWsTestServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly slotStep: number;
  private readonly network: string;
  private readonly startTimeIso: string = new Date().toISOString();
  private lastTipUpdateIso: string = new Date().toISOString();
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private startPromise: Promise<string> | null = null;
  private boundPort: number | null = null;
  private readonly clients = new Set<ClientSession>();
  private readonly blocks: OgmiosBlock[] = [];
  private nextDefaultSlot: number;
  private blockSeq = 0;
  private totalConnections = 0;
  private totalMessages = 0;

  constructor(opts: OgmiosWsTestServerOptions = {}) {
    this.host = opts.host ?? DEFAULT_MOCK_OGMIOS_HOST;
    this.requestedPort = opts.port ?? 0;
    this.slotStep = opts.slotStep ?? 20;
    this.network = opts.network ?? DEFAULT_MOCK_OGMIOS_NETWORK;
    this.nextDefaultSlot = opts.initialSlot ?? 100;
  }

  get url(): string {
    if (this.boundPort === null) {
      throw new Error("OgmiosWsTestServer is not started yet; call start() first");
    }
    return `ws://${this.host}:${this.boundPort}`;
  }

  get port(): number {
    if (this.boundPort === null) {
      throw new Error("OgmiosWsTestServer is not started yet; call start() first");
    }
    return this.boundPort;
  }

  getTip(): OgmiosTip | "origin" {
    const last = this.blocks[this.blocks.length - 1];
    if (!last || last.slot === undefined) return "origin";
    return { slot: last.slot, id: last.id, height: last.height };
  }

  getBlocks(): readonly OgmiosBlock[] {
    return [...this.blocks];
  }

  async start(): Promise<string> {
    if (this.wss !== null && this.httpServer !== null && this.boundPort !== null) return this.url;
    if (this.startPromise !== null) return this.startPromise;

    const runStart = async (): Promise<string> => {
      const httpServer = createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });
      const wss = new WebSocketServer({ server: httpServer });
      this.httpServer = httpServer;
      this.wss = wss;

      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            httpServer.off("listening", onListening);
            reject(err);
          };
          const onListening = () => {
            httpServer.off("error", onError);
            const addr = httpServer.address() as AddressInfo | null;
            if (!addr || typeof addr === "string") {
              reject(new Error("OgmiosWsTestServer failed to resolve bound address"));
              return;
            }
            this.boundPort = addr.port;
            resolve();
          };
          httpServer.once("error", onError);
          httpServer.once("listening", onListening);
          httpServer.listen(this.requestedPort, this.host);
        });
      } catch (err) {
        this.wss = null;
        this.httpServer = null;
        this.boundPort = null;
        try {
          wss.close();
        } catch {
          // ignore
        }
        try {
          httpServer.close();
        } catch {
          // ignore
        }
        throw err;
      }

      httpServer.on("error", () => {
        // prevent unhandled server error event from crashing the process
      });

      wss.on("error", () => {
        // prevent unhandled server error event from crashing the process
      });

      wss.on("connection", (ws) => {
        this.totalConnections += 1;
        const session: ClientSession = {
          ws,
          queue: [],
          pendingNextBlockIds: [],
        };
        this.clients.add(session);

        ws.on("message", (raw) => {
          this.totalMessages += 1;
          this.handleClientMessage(session, raw.toString("utf8"));
        });
        ws.on("close", () => {
          this.clients.delete(session);
        });
        ws.on("error", () => {
          this.clients.delete(session);
        });
      });

      return this.url;
    };

    this.startPromise = runStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  /** Force-disconnect all connected WebSocket clients (for testing reconnect/resume flows). */
  disconnectAllClients(code = 1012, reason = "server-reset"): void {
    for (const session of [...this.clients]) {
      try {
        session.ws.close(code, reason);
      } catch {
        try {
          session.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    this.clients.clear();
  }

  async close(): Promise<void> {
    const wss = this.wss;
    const httpServer = this.httpServer;
    this.wss = null;
    this.httpServer = null;
    this.boundPort = null;
    for (const session of this.clients) {
      try {
        session.ws.terminate();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    if (wss) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }
    if (httpServer) {
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (req.method === "GET" && pathname === "/health") {
      const tip = this.getTip();
      const payload = {
        startTime: this.startTimeIso,
        lastKnownTip: tip,
        lastTipUpdate: this.lastTipUpdateIso,
        networkSynchronization: 1.0,
        currentEra: "conway",
        metrics: {
          activeConnections: this.clients.size,
          runtimeStats: {
            cpuTime: 0,
            currentHeapSize: 0,
            gcCpuTime: 0,
            maxHeapSize: 0,
          },
          sessionDurations: { max: 0, mean: 0, min: 0 },
          totalConnections: this.totalConnections,
          totalMessages: this.totalMessages,
          totalUnrouted: 0,
        },
        connectionStatus: "connected",
        currentEpoch: 0,
        slotInEpoch: 0,
        // Synthetic Ogmios v6 version and network metadata for local mock `/health` checks.
        version: MOCK_OGMIOS_HEALTH_VERSION,
        network: this.network,
      };
      const body = JSON.stringify(payload);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-length": Buffer.byteLength(body, "utf8"),
      });
      res.end(body);
      return;
    }

    const notFound = JSON.stringify({ error: "Not Found" });
    res.writeHead(404, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(notFound, "utf8"),
    });
    res.end(notFound);
  }

  /**
   * Append a new Ogmios v6 `Praos` Conway block built from raw signed Conway tx CBOR hex strings
   * and immediately stream `direction: "forward"` to all connected ChainSync subscribers.
   */
  pushBlock(txHexes: readonly HexString[], opts: PushBlockOptions = {}): OgmiosBlock {
    const prev = this.blocks[this.blocks.length - 1];
    const minNextSlot = prev?.slot !== undefined ? prev.slot + 1 : 1;
    const slot =
      opts.slot !== undefined
        ? opts.slot
        : Math.max(this.nextDefaultSlot, prev?.slot !== undefined ? prev.slot + this.slotStep : this.nextDefaultSlot);
    if (slot < minNextSlot) {
      throw new Error(`OgmiosWsTestServer.pushBlock: non-monotonic slot ${slot} < ${minNextSlot}`);
    }
    this.nextDefaultSlot = slot + this.slotStep;

    const height = this.blocks.length + 1;
    const seq = ++this.blockSeq;
    const transactions = txHexes.map(conwayTxHexToOgmiosTransaction);
    const id: Hash32 =
      opts.blockId?.toLowerCase() ??
      createHash("sha256")
        .update(`cvs-ogmios-block:${seq}:${slot}:${height}:${transactions.map((t) => t.id).join(",")}`)
        .digest("hex");

    const block: OgmiosBlock = {
      type: "praos",
      era: "conway",
      id,
      slot,
      height,
      transactions,
    };

    this.blocks.push(block);
    this.lastTipUpdateIso = new Date().toISOString();
    const tip = this.getTip();
    this.broadcast({ direction: "forward", tip, block });
    return block;
  }

  /**
   * Roll back canonical chain tip to `(slot, id)` (or `"origin"` when `slot === 0`),
   * emitting an authentic Ogmios v6 `direction: "backward"` ChainSync response to all subscribers.
   */
  rollbackTo(slot: number, id?: Hash32): OgmiosPoint {
    let targetPoint: OgmiosPoint;
    if (slot <= 0) {
      this.blocks.length = 0;
      targetPoint = "origin";
    } else {
      const idx = this.blocks.findIndex(
        (b) =>
          b.slot === slot &&
          (id === undefined || b.id.toLowerCase() === id.toLowerCase()),
      );
      if (idx < 0) {
        throw new Error(
          `OgmiosWsTestServer.rollbackTo: block at slot=${slot} id=${String(id ?? "*")} not found on canonical chain`,
        );
      }
      const target = this.blocks[idx]!;
      this.blocks.length = idx + 1;
      targetPoint = { slot: target.slot!, id: target.id };
    }

    this.lastTipUpdateIso = new Date().toISOString();
    const tip = this.getTip();
    this.broadcast({ direction: "backward", tip, point: targetPoint });
    return targetPoint;
  }

  private broadcast(event: OgmiosNextBlockResult): void {
    for (const session of this.clients) {
      session.queue.push(event);
      this.flushClient(session);
    }
  }

  private sendJson(session: ClientSession, payload: unknown): void {
    if (session.ws.readyState !== session.ws.OPEN) return;
    try {
      session.ws.send(JSON.stringify(payload));
    } catch {
      // ignore send race on closing socket
    }
  }

  private flushClient(session: ClientSession): void {
    while (
      session.pendingNextBlockIds.length > 0 &&
      session.queue.length > 0 &&
      session.ws.readyState === session.ws.OPEN
    ) {
      const reqId = session.pendingNextBlockIds.shift();
      const nextEvent = session.queue.shift()!;
      this.sendJson(session, {
        jsonrpc: "2.0",
        method: "nextBlock",
        result: nextEvent,
        ...(reqId !== undefined ? { id: reqId } : {}),
      });
    }
  }

  private handleClientMessage(session: ClientSession, rawText: string): void {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(rawText);
    } catch {
      this.sendJson(session, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
        id: null,
      });
      return;
    }

    if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      this.sendJson(session, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Invalid Request" },
        id: null,
      });
      return;
    }

    const reqObj = rawParsed as Record<string, unknown>;
    const rawId = reqObj["id"];
    const reqId: unknown = rawId === undefined ? null : rawId;
    const method = reqObj["method"];
    if (typeof method !== "string") {
      this.sendJson(session, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Invalid Request: missing string method" },
        id: reqId,
      });
      return;
    }

    if (method === "findIntersection") {
      const rawParams = reqObj["params"];
      if (
        rawParams !== undefined &&
        (rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams))
      ) {
        this.sendJson(session, {
          jsonrpc: "2.0",
          method: "findIntersection",
          error: { code: -32602, message: "Invalid params: expected object" },
          id: reqId,
        });
        return;
      }

      const rawPoints =
        rawParams !== undefined ? (rawParams as Record<string, unknown>)["points"] : undefined;
      let points: OgmiosPoint[];
      if (rawPoints === undefined) {
        points = ["origin"];
      } else if (!Array.isArray(rawPoints)) {
        this.sendJson(session, {
          jsonrpc: "2.0",
          method: "findIntersection",
          error: { code: -32602, message: "Invalid params: points must be an array" },
          id: reqId,
        });
        return;
      } else {
        points = [];
        for (const p of rawPoints) {
          if (p === "origin") {
            points.push("origin");
            continue;
          }
          if (
            p === null ||
            typeof p !== "object" ||
            Array.isArray(p) ||
            typeof (p as Record<string, unknown>)["slot"] !== "number" ||
            !Number.isInteger((p as Record<string, unknown>)["slot"]) ||
            typeof (p as Record<string, unknown>)["id"] !== "string"
          ) {
            this.sendJson(session, {
              jsonrpc: "2.0",
              method: "findIntersection",
              error: { code: -32602, message: "Invalid params: malformed intersection point" },
              id: reqId,
            });
            return;
          }
          points.push({
            slot: (p as { slot: number }).slot,
            id: (p as { id: string }).id,
          });
        }
      }

      let matchedIndex = -1;
      let intersection: OgmiosPoint | null = null;

      for (const p of points) {
        if (p === "origin") {
          intersection = "origin";
          matchedIndex = -1;
          break;
        }
        const idx = this.blocks.findIndex(
          (b) => b.slot === p.slot && b.id.toLowerCase() === p.id.toLowerCase(),
        );
        if (idx >= 0) {
          const matched = this.blocks[idx]!;
          intersection = { slot: matched.slot!, id: matched.id };
          matchedIndex = idx;
          break;
        }
      }

      if (intersection === null) {
        this.sendJson(session, {
          jsonrpc: "2.0",
          method: "findIntersection",
          error: { code: 1000, message: "No intersection found" },
          id: reqId,
        });
        return;
      }

      // Reset client queue to replay all canonical blocks strictly after the intersection
      session.queue.length = 0;
      const tip = this.getTip();
      for (let i = matchedIndex + 1; i < this.blocks.length; i++) {
        session.queue.push({
          direction: "forward",
          tip,
          block: this.blocks[i]!,
        });
      }

      this.sendJson(session, {
        jsonrpc: "2.0",
        method: "findIntersection",
        result: { intersection, tip },
        id: reqId,
      });
      this.flushClient(session);
      return;
    }

    if (method === "nextBlock") {
      session.pendingNextBlockIds.push(rawId);
      this.flushClient(session);
      return;
    }

    this.sendJson(session, {
      jsonrpc: "2.0",
      error: { code: -32601, message: `Unsupported method: ${method}` },
      id: reqId,
    });
  }
}
