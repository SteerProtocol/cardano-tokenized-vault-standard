import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  SQTY_MAX,
  SQTY_MIN,
  UQTY_MAX,
  accrueFees,
  quoteDeposit,
  quoteMint,
  quoteRedeem,
  quoteWithdraw,
  type Address,
  type FeeSchedule,
  type FeeState,
  type HealthState,
} from "@cvs/core";
import {
  CvsBasisMismatchError,
  CvsClient,
  CvsHttpError,
  parseSQty,
  parseUQty,
  type BasisCursor,
  type Cip113CustodyUtxoDto,
  type SyncPreviewOp,
  type SyncQuoteItem,
  type VaultConfigDto,
  type VaultContextDto,
  type VaultDetailResponse,
  type VaultMetaDto,
  type VaultNavReportDto,
  type VaultReadResponse,
  type VaultSnapshotDto,
  type VaultStateDto,
} from "@cvs/client";

const H_VID = "aa".repeat(28);
const H_FACTORY = "bb".repeat(28);
const H_SHARE_POLICY = "cc".repeat(28);
const H_PLB = "dd".repeat(28);
const H_STAKE_SCRIPT = "ee".repeat(28);
const H_ASSET_POLICY = "ff".repeat(28);
const H_BLOCK_1 = "11".repeat(32);
const H_BLOCK_2 = "22".repeat(32);
const REF_1 = `${"11".repeat(32)}#0`;
const REF_2 = `${"22".repeat(32)}#1`;
const REQ_REF_1 = `${"33".repeat(32)}#0`;
const REQ_REF_2 = `${"44".repeat(32)}#2`;
const CLAIM_REF_1 = `${"55".repeat(32)}#0`;
const CLAIM_REF_2 = `${"66".repeat(32)}#1`;
const ESCROW_REF_1 = `${"77".repeat(32)}#3`;

const ZERO_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: "00".repeat(28) },
  stakeCredential: null,
};

function makeBasis(overrides: Partial<BasisCursor> = {}): BasisCursor {
  return {
    slot: 74_829_104,
    blockHash: H_BLOCK_1,
    stateRef: REF_1,
    sequence: "42",
    configVersion: 1,
    strategyNonce: "0",
    ...overrides,
  };
}

function makeEscrowUtxo(overrides: Partial<Cip113CustodyUtxoDto> = {}): Cip113CustodyUtxoDto {
  return {
    utxoRef: ESCROW_REF_1,
    vaultId: H_VID,
    role: "request_escrow",
    pairedRef: REQ_REF_1,
    programmableLogicBase: H_PLB,
    stakeScriptHash: H_STAKE_SCRIPT,
    assetPolicy: H_ASSET_POLICY,
    assetName: "5553444d",
    quantity: "1000000",
    lovelace: "2000000",
    status: "unspent",
    createdSlot: 74_829_100,
    spentSlot: null,
    ...overrides,
  };
}

function makeDirectSnapshot(overrides: {
  basis?: BasisCursor;
  vault?: Partial<VaultMetaDto>;
  config?: Partial<VaultConfigDto>;
  state?: Partial<VaultStateDto>;
  metadata?: VaultSnapshotDto["metadata"];
} = {}): VaultSnapshotDto {
  const vault: VaultMetaDto = {
    vaultId: H_VID,
    factoryPolicy: H_FACTORY,
    underlyingPolicy: null,
    underlyingName: null,
    shareProfileKind: "cip68_default",
    sharePolicy: H_SHARE_POLICY,
    shareAssetName: "0014df105348415245",
    accountingProfileKind: "direct_custody",
    executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT,
    status: "active",
    closedSlot: null,
    ...overrides.vault,
  };

  const config: VaultConfigDto = {
    configVersion: 1,
    entryBps: "50",
    exitBps: "25",
    managementBps: "0",
    performanceBps: "0",
    virtualAssets: "1",
    virtualShares: "1000",
    maxBacking: null,
    executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT,
    accountingProfile: { kind: "DirectCustody" },
    ...overrides.config,
  };

  const state: VaultStateDto = {
    sequence: "42",
    configVersion: 1,
    idleAssets: "50000000",
    economicSupply: "48000000",
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: "0",
      feeMgmtRem: "0",
      lastFeeTimestamp: 1_765_000_000_000,
      hwmNum: "50000001",
      hwmDen: "48001000",
    },
    managed: null,
    epoch: null,
    ...overrides.state,
  };

  return {
    ...(overrides.basis !== undefined ? { basis: overrides.basis } : {}),
    vault,
    config,
    state,
    metadata: overrides.metadata !== undefined ? overrides.metadata : { name: "Test Vault" },
  };
}

function makeDirectNav(
  basis: BasisCursor,
  idleAssets: string,
  overrides: Partial<VaultNavReportDto> = {},
): VaultNavReportDto {
  return {
    vaultId: H_VID,
    basis,
    asOfSlot: basis.slot,
    strategyNonce: "0",
    provenance: "direct",
    staleness: { ageMs: 0, maxValuationAgeMs: null, isStale: false },
    totals: {
      idleAssets,
      deployedValue: "0",
      liabilities: "0",
      grossAssets: idleAssets,
      netEquity: idleAssets,
    },
    positions: [],
    ...overrides,
  };
}

function buildHonestReadResponse(
  op: SyncPreviewOp,
  amount: bigint,
  snapshot: VaultSnapshotDto,
  nav: VaultNavReportDto,
  basis: BasisCursor,
  asOfPosixMs = 1_765_000_000_000,
  opts: { includeAssetsField?: boolean } = {},
): VaultReadResponse {
  const { config, state } = snapshot;
  const idleAssets = BigInt(state.idleAssets);
  const supply = BigInt(state.economicSupply);
  const va = BigInt(config.virtualAssets);
  const vs = BigInt(config.virtualShares);
  const entryBps = BigInt(config.entryBps);
  const exitBps = BigInt(config.exitBps);
  const managementBps = BigInt(config.managementBps);
  const performanceBps = BigInt(config.performanceBps);

  const health: HealthState =
    state.health.kind === "Closing"
      ? {
          kind: "Closing",
          closeAfter: BigInt(state.health.closeAfter),
          insolvent: state.health.insolvent,
        }
      : { kind: state.health.kind };

  const fees: FeeState | null =
    state.fees === null
      ? null
      : {
          owedFees: BigInt(state.fees.owedFees),
          feeMgmtRem: BigInt(state.fees.feeMgmtRem),
          lastFeeTimestamp: BigInt(state.fees.lastFeeTimestamp),
          hwmNum: BigInt(state.fees.hwmNum),
          hwmDen: BigInt(state.fees.hwmDen),
        };

  const schedule: FeeSchedule = {
    entryBps,
    exitBps,
    managementBps,
    performanceBps,
    feeRecipient: ZERO_ADDR,
  };

  const e0 =
    config.accountingProfile.kind === "DirectCustody"
      ? idleAssets
      : BigInt(nav.totals.netEquity);
  const acc = accrueFees(e0, supply, va, vs, health, schedule, fees, BigInt(asOfPosixMs));
  const effectiveExitBps =
    health.kind === "Closing" && !health.insolvent ? 0n : exitBps;

  const q =
    op === "previewDeposit"
      ? quoteDeposit(acc.ePre, supply, va, vs, entryBps, amount)
      : op === "previewMint"
        ? quoteMint(acc.ePre, supply, va, vs, entryBps, amount)
        : op === "previewWithdraw"
          ? quoteWithdraw(acc.ePre, supply, va, vs, effectiveExitBps, amount)
          : quoteRedeem(acc.ePre, supply, va, vs, effectiveExitBps, amount);

  const isEntry = op === "previewDeposit" || op === "previewMint";

  return {
    vaultId: H_VID,
    basis,
    asOfPosixMs,
    snapshot,
    nav,
    quotes: [
      {
        op,
        amount: amount.toString(),
        gross: q.gross.toString(),
        fee: q.fee.toString(),
        net: q.net.toString(),
        shares: q.shares.toString(),
        ...(opts.includeAssetsField
          ? { assets: (isEntry ? q.gross : q.net).toString() }
          : {}),
      },
    ],
  };
}

describe("@cvs/client OpenAPI v1 HTTP client (CVS-ECOSYSTEM §6.3)", () => {
  it("parseUQty and parseSQty strictly validate canonical base-10 128-bit strings and guard oversized inputs", () => {
    assert.equal(parseUQty("0"), 0n);
    assert.equal(parseUQty("1"), 1n);
    assert.equal(parseUQty(UQTY_MAX.toString()), UQTY_MAX);

    assert.equal(parseSQty("0"), 0n);
    assert.equal(parseSQty("-1"), -1n);
    assert.equal(parseSQty(SQTY_MIN.toString()), SQTY_MIN);
    assert.equal(parseSQty(SQTY_MAX.toString()), SQTY_MAX);

    for (const bad of [
      "",
      " ",
      " 1",
      "1 ",
      "01",
      "-1",
      "-0",
      "+1",
      "0x1",
      "1e5",
      (UQTY_MAX + 1n).toString(),
      "9".repeat(40),
      "1" + "0".repeat(10_000),
      123,
      null,
      undefined,
    ]) {
      assert.throws(() => parseUQty(bad), `parseUQty should reject ${String(bad).slice(0, 32)}`);
    }

    for (const bad of [
      "",
      " ",
      "01",
      "-0",
      "-01",
      "+1",
      "0x1",
      (SQTY_MAX + 1n).toString(),
      (SQTY_MIN - 1n).toString(),
      "9".repeat(40),
      "-" + "9".repeat(40),
      "-" + "1" + "0".repeat(10_000),
      -5,
      null,
      undefined,
    ]) {
      assert.throws(() => parseSQty(bad), `parseSQty should reject ${String(bad).slice(0, 32)}`);
    }
  });

  it("validates constructor options, normalizes headers, invokes fetch as a free function, and threads AbortSignal", async () => {
    assert.throws(() => new CvsClient({ baseUrl: "ftp://indexer.steer.finance" }));
    assert.throws(() => new CvsClient({ baseUrl: "javascript:alert(1)" }));
    assert.throws(() => new CvsClient({ baseUrl: "not-a-url" }));
    assert.throws(() => new CvsClient({ baseUrl: "https://indexer.steer.finance?a=1" }));
    assert.throws(
      () => new CvsClient({ baseUrl: "https://indexer.steer.finance", maxBasisRetries: -1 }),
    );
    assert.throws(
      () => new CvsClient({ baseUrl: "https://indexer.steer.finance", maxBasisRetries: 21 }),
    );
    assert.throws(
      () => new CvsClient({ baseUrl: "https://indexer.steer.finance", maxBasisRetries: 1.5 }),
    );

    let capturedThis: unknown = "sentinel";
    let capturedHeaders: Headers | undefined;
    let capturedSignal: AbortSignal | null | undefined;
    function strictFreeFetch(
      this: unknown,
      _input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      capturedThis = this;
      capturedHeaders = new Headers(init?.headers);
      capturedSignal = init?.signal;
      if (init?.signal?.aborted) {
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
    }

    const defaultController = new AbortController();
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance///",
      fetchFn: strictFreeFetch as typeof fetch,
      signal: defaultController.signal,
      headers: [
        ["Accept", "application/vnd.cvs+json"],
        ["X-Api-Key", "secret-123"],
      ],
    });

    const live = await client.healthLive();
    assert.equal(live.status, "ok");
    assert.equal(capturedThis, undefined, "fetchFn must be invoked as a free function");
    assert.equal(capturedHeaders?.get("accept"), "application/vnd.cvs+json");
    assert.equal(capturedHeaders?.get("x-api-key"), "secret-123");
    assert.ok(capturedSignal !== undefined && capturedSignal !== null);
    assert.equal(capturedSignal.aborted, false);

    // Explicit timeoutMs: 0 forwards defaultSignal directly without wrapping
    const noTimeoutClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: strictFreeFetch as typeof fetch,
      signal: defaultController.signal,
      timeoutMs: 0,
    });
    await noTimeoutClient.healthLive();
    assert.equal(capturedSignal, defaultController.signal);

    // Short timeoutMs aborts a hung request cleanly with TimeoutError
    const slowClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      timeoutMs: 25,
      fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Timeout", "TimeoutError")));
        })) as typeof fetch,
    });
    await assert.rejects(() => slowClient.healthLive());

    // Per-call AbortSignal aborts cleanly even if client default signal is not aborted
    const callController = new AbortController();
    callController.abort();
    await assert.rejects(
      () => client.healthLive({ signal: callController.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(capturedSignal?.aborted, true);

    // Client-level AbortSignal aborts cleanly too
    defaultController.abort();
    await assert.rejects(
      () => client.getStatus(),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
  });

  it("covers all 10 public OpenAPI v1 HTTP endpoints, nested 6-key VaultDetailResponse, Cip113CustodyUtxoDto, and query validation", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const basis = makeBasis();
    const tip = { slot: basis.slot, blockHash: basis.blockHash };
    const escrowUtxo = makeEscrowUtxo();
    const snapshot = makeDirectSnapshot();
    const detailResponse: VaultDetailResponse = {
      basis,
      vault: snapshot.vault,
      config: snapshot.config,
      state: snapshot.state,
      metadata: snapshot.metadata ?? null,
      nav: makeDirectNav(basis, snapshot.state.idleAssets),
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        method,
        url,
        body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined,
      });

      const parsed = new URL(url);
      if (parsed.pathname === "/v1/health/live") {
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }
      if (parsed.pathname === "/v1/health/ready") {
        return new Response(
          JSON.stringify({ status: "ok", dbHealthy: true, lagSlots: 2, maxReadyLagSlots: 20 }),
          { status: 200 },
        );
      }
      if (parsed.pathname === "/v1/status") {
        return new Response(
          JSON.stringify({
            wireVersion: "CVS-WIRE-3",
            serverVersion: "0.1.0",
            networkMagic: 1,
            chainTip: { slot: 100, blockHash: H_BLOCK_1, height: 50 },
            indexedTip: { slot: 99, blockHash: H_BLOCK_1, height: 49, lagSlots: 1 },
            finalizedCheckpointSlot: 80,
            rollbackWindowDepth: 2160,
            trackedFactories: [H_FACTORY],
            activeVaults: 3,
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === "/v1/vaults") {
        return new Response(
          JSON.stringify({
            items: [
              {
                vaultId: H_VID,
                factoryPolicy: H_FACTORY,
                status: "active",
                configVersion: 1,
                sharePolicy: H_SHARE_POLICY,
                shareAssetName: "0014df105348415245",
                underlyingPolicy: null,
                underlyingName: null,
                health: "healthy",
              },
            ],
            nextCursor: null,
            tip,
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === `/v1/vaults/${H_VID}`) {
        return new Response(JSON.stringify(detailResponse), { status: 200 });
      }
      if (parsed.pathname === `/v1/vaults/${H_VID}/read`) {
        return new Response(
          JSON.stringify({
            vaultId: H_VID,
            basis,
            asOfPosixMs: 1_765_000_000_000,
            snapshot,
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === `/v1/vaults/${H_VID}/requests`) {
        return new Response(
          JSON.stringify({
            items: [
              {
                requestRef: REQ_REF_1,
                vaultId: H_VID,
                status: "open",
                recovery: {
                  vaultId: H_VID,
                  controller: "vk:" + "dd".repeat(28),
                  refundAddress: "addr_test1...",
                  deadlinePosixMs: 1_765_000_099_000,
                },
                configVersion: 1,
                parentRequestRef: null,
                utxoValue: { lovelace: "5000000" },
                bodyValid: true,
                valueValid: true,
                body: {
                  configVersion: 1,
                  kind: "deposit",
                  offered: "1000000",
                  minimumOutput: "1",
                  receiver: "addr_test1...",
                  deliveryMode: "funded_claim",
                  carryLovelace: "2000000",
                  settlerFee: "500000",
                  allowPartialFill: false,
                  epochId: null,
                },
                cip113EscrowUtxo: escrowUtxo,
              },
            ],
            nextCursor: null,
            tip,
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === `/v1/vaults/${H_VID}/claims`) {
        return new Response(
          JSON.stringify({
            items: [
              {
                claimRef: CLAIM_REF_1,
                vaultId: H_VID,
                requestRef: REQ_REF_1,
                stateRef: REF_1,
                status: "unclaimed",
                assetPolicy: H_SHARE_POLICY,
                assetName: "0014df105348415245",
                economicQuantity: "950000",
                receiver: "addr_test1...",
                carriedLovelace: "2000000",
                cip113EscrowUtxo: makeEscrowUtxo({
                  role: "claim_escrow",
                  pairedRef: CLAIM_REF_1,
                }),
              },
            ],
            nextCursor: null,
            tip,
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === `/v1/vaults/${H_VID}/nav`) {
        return new Response(JSON.stringify(makeDirectNav(basis, "50000000")), { status: 200 });
      }
      if (parsed.pathname === "/v1/discover") {
        return new Response(
          JSON.stringify({
            vaultId: H_VID,
            factoryPolicy: H_FACTORY,
            shareProfile: "cip68_default",
            configUtxo: { utxoRef: REF_1 },
            stateUtxo: { utxoRef: REF_2 },
            metadata: { name: "Test Vault" },
            basis,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const client = new CvsClient({ baseUrl: "https://indexer.steer.finance", fetchFn: mockFetch });

    // 1. /v1/health/live
    assert.equal((await client.healthLive()).status, "ok");
    // 2. /v1/health/ready
    assert.equal((await client.healthReady()).status, "ok");
    // 3. /v1/status
    assert.equal((await client.getStatus()).wireVersion, "CVS-WIRE-3");
    // 4. /v1/vaults
    const listRes = await client.listVaults({
      factory: H_FACTORY.toUpperCase(),
      underlying: "ada",
      profile: "direct_custody",
      status: "active",
      health: "healthy",
      modes: ["sync_entry", "sync_exit"],
      limit: 25,
    });
    assert.equal(listRes.items.length, 1);
    assert.equal(listRes.tip.slot, basis.slot);
    const listUrl = new URL(calls[3]!.url);
    assert.equal(listUrl.searchParams.get("factory"), H_FACTORY);
    assert.equal(listUrl.searchParams.has("factoryPolicy"), false);
    assert.equal(listUrl.searchParams.get("modes"), "sync_entry,sync_exit");
    assert.equal(listUrl.searchParams.get("limit"), "25");
    // Also supports factory="none" and native underlying "<policy56>.<assetHex>"
    await client.listVaults({
      factory: "none",
      underlying: `${H_ASSET_POLICY.toUpperCase()}.5553444D`,
      modes: 3,
    });
    const listUrl2 = new URL(calls[4]!.url);
    assert.equal(listUrl2.searchParams.get("factory"), "none");
    assert.equal(listUrl2.searchParams.get("underlying"), `${H_ASSET_POLICY}.5553444d`);
    assert.equal(listUrl2.searchParams.get("modes"), "3");

    // 5. /v1/vaults/{vaultId} returns 6-key nested VaultDetailResponse
    const detail = await client.getVault(H_VID.toUpperCase());
    assert.deepEqual(
      Object.keys(detail).sort(),
      ["basis", "config", "metadata", "nav", "state", "vault"],
    );
    assert.equal(detail.vault.vaultId, H_VID);
    assert.equal(detail.config.entryBps, "50");
    assert.equal(detail.state.idleAssets, "50000000");
    assert.equal(detail.nav.provenance, "direct");
    assert.equal(new URL(calls[5]!.url).pathname, `/v1/vaults/${H_VID}`);

    // 6. POST /v1/vaults/{vaultId}/read
    const readRes = await client.readVault(H_VID, {
      include: ["snapshot"],
      asOfPosixMs: 1_765_000_000_000,
    });
    assert.equal(readRes.basis.sequence, "42");
    assert.equal(readRes.snapshot?.vault.vaultId, H_VID);

    // 7. /v1/vaults/{vaultId}/requests with full Cip113CustodyUtxoDto
    const reqRes = await client.listRequests(H_VID, {
      status: "open",
      kind: "deposit",
      deliveryMode: "funded_claim",
      epochId: 3n,
      limit: 10,
    });
    assert.deepEqual(reqRes.items[0]?.cip113EscrowUtxo, escrowUtxo);
    assert.equal(new URL(calls[7]!.url).searchParams.get("epochId"), "3");

    // 8. /v1/vaults/{vaultId}/claims with Cip113CustodyUtxoDto & requestRef normalization
    const claimRes = await client.listClaims(H_VID, {
      status: "unclaimed",
      requestRef: REQ_REF_1.toUpperCase(),
      limit: 10,
    });
    assert.equal(claimRes.items[0]?.claimRef, CLAIM_REF_1);
    assert.equal(claimRes.items[0]?.cip113EscrowUtxo?.role, "claim_escrow");
    assert.equal(claimRes.items[0]?.cip113EscrowUtxo?.pairedRef, CLAIM_REF_1);
    assert.equal(new URL(calls[8]!.url).searchParams.get("requestRef"), REQ_REF_1);

    // 9. /v1/vaults/{vaultId}/nav
    const navRes = await client.getNav(H_VID);
    assert.equal(navRes.provenance, "direct");

    // 10. /v1/discover?share={policy}.{name}
    const discRes = await client.discoverByShare(H_SHARE_POLICY.toUpperCase(), "0014DF10");
    assert.equal(discRes.vaultId, H_VID);
    assert.equal(discRes.configUtxo.utxoRef, REF_1);
    assert.equal(discRes.stateUtxo?.utxoRef, REF_2);
    assert.equal(
      new URL(calls[10]!.url).searchParams.get("share"),
      `${H_SHARE_POLICY}.0014df10`,
    );
    await client.discoverByShare(H_SHARE_POLICY, "");
    assert.equal(new URL(calls[11]!.url).searchParams.get("share"), `${H_SHARE_POLICY}.`);

    // Validation failures
    await assert.rejects(() => client.getVault("bad-id"), /Invalid vaultId/);
    await assert.rejects(() => client.listVaults({ factory: "bad" }), /Invalid factory/);
    await assert.rejects(() => client.listVaults({ limit: 0 }), /Invalid pagination limit/);
    await assert.rejects(() => client.listVaults({ limit: 101 }), /Invalid pagination limit/);
    await assert.rejects(() => client.listVaults({ modes: [] }), /Invalid modes filter/);
    await assert.rejects(() => client.listVaults({ modes: "" }), /Invalid modes filter/);
    await assert.rejects(() => client.listVaults({ modes: 0 }), /Invalid modes bitmask/);
    await assert.rejects(() => client.listVaults({ modes: 16 }), /Invalid modes bitmask/);
    await assert.rejects(() => client.listVaults({ modes: "bogus_mode" }), /Invalid execution mode/);
    await assert.rejects(() => client.listVaults({ underlying: "lovelace" }), /Invalid underlying/);
    await assert.rejects(() => client.listVaults({ underlying: "short.aa" }), /Invalid underlying/);
    await assert.rejects(
      () => client.listVaults({ underlying: `${H_ASSET_POLICY}.abc` }),
      /Invalid underlying/,
    );
    await assert.rejects(() => client.listRequests(H_VID, { epochId: "-1" }), /Invalid UQty/);
    await assert.rejects(() => client.listRequests(H_VID, { epochId: -1n }), /Invalid epochId/);
    await assert.rejects(() => client.listRequests(H_VID, { epochId: 1.5 }), /Invalid epochId/);
    await assert.rejects(() => client.listClaims(H_VID, { requestRef: "bad-ref" }), /Invalid requestRef/);
    await assert.rejects(() => client.discoverByShare("short", "aa"), /Invalid sharePolicy/);
    await assert.rejects(
      () => client.discoverByShare(H_SHARE_POLICY, "abc"),
      /Invalid shareAssetNameHex/,
    );
    await assert.rejects(
      () => client.discoverByShare(H_SHARE_POLICY, "aa".repeat(33)),
      /Invalid shareAssetNameHex/,
    );
    await assert.rejects(
      () => client.readVault(H_VID, { asOfPosixMs: -1 }),
      /Invalid asOfPosixMs/,
    );
  });

  it("hardens readVault expectedBasis: fails closed, validates keys/types, verifies 200 OK satisfaction, and aborts zero-progress 409 retries", async () => {
    const basis1 = makeBasis({ slot: 100, blockHash: H_BLOCK_1, stateRef: REF_1, sequence: "5" });
    const basis2 = makeBasis({ slot: 105, blockHash: H_BLOCK_2, stateRef: REF_2, sequence: "6" });
    const sentExpectedBases: Array<unknown> = [];

    let callNum = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      callNum++;
      const body = JSON.parse(String(init?.body)) as { expectedBasis?: unknown };
      sentExpectedBases.push(body.expectedBasis);

      if (callNum === 1 || callNum === 2) {
        return new Response(
          JSON.stringify({
            error: "BASIS_MISMATCH",
            expectedBasis: body.expectedBasis ?? {},
            currentBasis: basis2,
          }),
          { status: 409 },
        );
      }
      return new Response(
        JSON.stringify({
          vaultId: H_VID,
          basis: basis2,
          asOfPosixMs: 1_765_000_000_000,
        }),
        { status: 200 },
      );
    };

    const client = new CvsClient({ baseUrl: "https://indexer.steer.finance", fetchFn: mockFetch });

    // 1. Default behavior: FAILS CLOSED without retrying!
    await assert.rejects(
      () =>
        client.readVault(H_VID, {
          expectedBasis: { stateRef: basis1.stateRef, sequence: basis1.sequence },
        }),
      (err: unknown) => {
        assert.ok(err instanceof CvsBasisMismatchError);
        assert.ok(err instanceof CvsHttpError);
        assert.equal(err.status, 409);
        assert.deepEqual(err.expectedBasis, { stateRef: REF_1, sequence: "5" });
        assert.deepEqual(err.currentBasis, basis2);
        return true;
      },
    );
    assert.equal(callNum, 1);

    // 2. Opt-in retry refreshes ONLY the originally pinned subset of keys (`stateRef` & `sequence`)
    const res = await client.readVault(
      H_VID,
      { expectedBasis: { stateRef: basis1.stateRef, sequence: basis1.sequence } },
      { retryOnBasisMismatch: true, maxBasisRetries: 2 },
    );
    assert.equal(res.basis.sequence, "6");
    assert.equal(callNum, 3);
    assert.deepEqual(sentExpectedBases[1], { stateRef: REF_1, sequence: "5" });
    assert.deepEqual(sentExpectedBases[2], { stateRef: REF_2, sequence: "6" });
    assert.deepEqual(Object.keys(sentExpectedBases[2] as object).sort(), ["sequence", "stateRef"]);

    // 3. Rejects unknown keys (e.g. typo `{ seq: "42" }`) and invalid value types in expectedBasis
    await assert.rejects(
      () =>
        client.readVault(H_VID, {
          expectedBasis: { seq: "42" } as unknown as Partial<BasisCursor>,
        }),
      /Unknown expectedBasis key: seq/,
    );
    await assert.rejects(
      () =>
        client.readVault(H_VID, {
          expectedBasis: { slot: -1 },
        }),
      /Invalid expectedBasis\.slot/,
    );
    await assert.rejects(
      () =>
        client.readVault(H_VID, {
          expectedBasis: { sequence: "01" },
        }),
      /Invalid UQty/,
    );
    await assert.rejects(
      () =>
        client.readVault(H_VID, {
          expectedBasis: { stateRef: "not-an-outref" },
        }),
      /Invalid expectedBasis\.stateRef/,
    );

    // 4. Rejects 200 OK if a broken proxy/server ignored expectedBasis
    const brokenProxyClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            vaultId: H_VID,
            basis: basis2, // sequence="6", does NOT satisfy pinned sequence="5"!
            asOfPosixMs: 1_765_000_000_000,
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () =>
        brokenProxyClient.readVault(H_VID, {
          expectedBasis: { sequence: "5", stateRef: REF_1 },
        }),
      /Server ignored expectedBasis/,
    );

    // 5. Aborts immediately on zero-progress 409 retry (server currentBasis pinned keys == currentExpected)
    let zeroProgressCalls = 0;
    const zeroProgressClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (_input, init) => {
        zeroProgressCalls++;
        const body = JSON.parse(String(init?.body)) as { expectedBasis?: unknown };
        return new Response(
          JSON.stringify({
            error: "BASIS_MISMATCH",
            expectedBasis: body.expectedBasis ?? {},
            // Same pinned sequence="5" & stateRef=REF_1, only unpinned slot changed!
            currentBasis: makeBasis({ slot: 999, stateRef: REF_1, sequence: "5" }),
          }),
          { status: 409 },
        );
      },
    });
    await assert.rejects(
      () =>
        zeroProgressClient.readVault(
          H_VID,
          { expectedBasis: { stateRef: REF_1, sequence: "5" } },
          { retryOnBasisMismatch: true, maxBasisRetries: 5 },
        ),
      CvsBasisMismatchError,
    );
    assert.equal(zeroProgressCalls, 1, "zero-progress 409 must abort immediately without retrying");

    // 6. Non-basis 409 Conflict is NOT retried even when retryOnBasisMismatch: true
    let conflictCalls = 0;
    const conflictClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => {
        conflictCalls++;
        return new Response(JSON.stringify({ error: "CONCURRENT_LOCK" }), { status: 409 });
      },
    });
    await assert.rejects(
      () =>
        conflictClient.readVault(
          H_VID,
          { expectedBasis: { sequence: "5" } },
          { retryOnBasisMismatch: true, maxBasisRetries: 3 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof CvsHttpError);
        assert.ok(!(err instanceof CvsBasisMismatchError));
        assert.equal(err.status, 409);
        return true;
      },
    );
    assert.equal(conflictCalls, 1);
  });

  it("handles non-JSON 502/404 and empty/invalid 200 responses with CvsHttpError (never SyntaxError)", async () => {
    const html502Client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 }),
    });
    await assert.rejects(
      () => html502Client.healthReady(),
      (err: unknown) => {
        assert.ok(err instanceof CvsHttpError);
        assert.ok(!(err instanceof SyntaxError));
        assert.equal(err.status, 502);
        assert.equal(err.body, "<html><body>502 Bad Gateway</body></html>");
        return true;
      },
    );

    const text404Client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => new Response("vault not found", { status: 404 }),
    });
    await assert.rejects(
      () => text404Client.getVault(H_VID),
      (err: unknown) => {
        assert.ok(err instanceof CvsHttpError);
        assert.equal(err.status, 404);
        assert.equal(err.body, "vault not found");
        return true;
      },
    );

    const empty200Client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => new Response("", { status: 200 }),
    });
    await assert.rejects(
      () => empty200Client.healthLive(),
      (err: unknown) => {
        assert.ok(err instanceof CvsHttpError);
        assert.equal(err.status, 200);
        return true;
      },
    );

    const badJson200Client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => new Response("{not-json", { status: 200 }),
    });
    await assert.rejects(
      () => badJson200Client.healthLive(),
      (err: unknown) => {
        assert.ok(err instanceof CvsHttpError);
        assert.ok(!(err instanceof SyntaxError));
        assert.equal(err.status, 200);
        assert.equal(err.body, "{not-json");
        return true;
      },
    );
  });

  it("paginates open requests & unclaimed claims with filter forwarding, undefined/empty cursor stop, shape guards, cycle detection, and maxPages", async () => {
    const tip = { slot: 100, blockHash: H_BLOCK_1 };
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      const parsed = new URL(url);
      const cursor = parsed.searchParams.get("cursor");

      if (parsed.pathname.endsWith("/requests")) {
        assert.equal(parsed.searchParams.get("status"), "open");
        const isPage2 = cursor === "p2";
        return new Response(
          JSON.stringify({
            items: [
              {
                requestRef: isPage2 ? REQ_REF_2 : REQ_REF_1,
                vaultId: H_VID,
                status: "open",
                recovery: {
                  vaultId: H_VID,
                  controller: "vk:" + "dd".repeat(28),
                  refundAddress: "addr_test1...",
                  deadlinePosixMs: 99_999,
                },
                configVersion: 1,
                parentRequestRef: null,
                utxoValue: { lovelace: "2000000" },
                bodyValid: true,
                valueValid: true,
                body: null,
                cip113EscrowUtxo: null,
              },
            ],
            // Page 2 returns "" (empty cursor) which must terminate cleanly!
            nextCursor: isPage2 ? "" : "p2",
            tip,
          }),
          { status: 200 },
        );
      }

      if (parsed.pathname.endsWith("/claims")) {
        assert.equal(parsed.searchParams.get("status"), "unclaimed");
        const isPage2 = cursor === "c2";
        return new Response(
          JSON.stringify({
            items: [
              {
                claimRef: isPage2 ? CLAIM_REF_2 : CLAIM_REF_1,
                vaultId: H_VID,
                requestRef: REQ_REF_1,
                stateRef: REF_1,
                status: "unclaimed",
                assetPolicy: null,
                assetName: null,
                economicQuantity: "1000000",
                receiver: "addr_test1...",
                carriedLovelace: "2000000",
                cip113EscrowUtxo: null,
              },
            ],
            nextCursor: isPage2 ? null : "c2",
            tip,
          }),
          { status: 200 },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const client = new CvsClient({ baseUrl: "https://indexer.steer.finance", fetchFn: mockFetch });

    // Filter forwarding on iterateOpenRequests
    const reqs = [];
    for await (const r of client.iterateOpenRequests(H_VID, {
      pageLimit: 20,
      controller: "vk:" + "dd".repeat(28),
      receiver: "addr_test1recv",
      epochId: 7n,
      kind: "deposit",
      deliveryMode: "funded_claim",
    })) {
      reqs.push(r);
    }
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0]?.requestRef, REQ_REF_1);
    assert.equal(reqs[1]?.requestRef, REQ_REF_2);
    for (const reqUrl of seenUrls.slice(0, 2).map((u) => new URL(u))) {
      assert.equal(reqUrl.searchParams.get("status"), "open");
      assert.equal(reqUrl.searchParams.get("controller"), "vk:" + "dd".repeat(28));
      assert.equal(reqUrl.searchParams.get("receiver"), "addr_test1recv");
      assert.equal(reqUrl.searchParams.get("epochId"), "7");
      assert.equal(reqUrl.searchParams.get("kind"), "deposit");
      assert.equal(reqUrl.searchParams.get("deliveryMode"), "funded_claim");
    }

    // Filter forwarding on iterateOpenClaims
    const claims = [];
    const beforeClaims = seenUrls.length;
    for await (const c of client.iterateOpenClaims(H_VID, {
      pageLimit: 10,
      receiver: "addr_test1claim",
      requestRef: REQ_REF_1,
    })) {
      claims.push(c);
    }
    assert.equal(claims.length, 2);
    assert.equal(claims[0]?.claimRef, CLAIM_REF_1);
    assert.equal(claims[1]?.claimRef, CLAIM_REF_2);
    for (const claimUrl of seenUrls.slice(beforeClaims).map((u) => new URL(u))) {
      assert.equal(claimUrl.searchParams.get("status"), "unclaimed");
      assert.equal(claimUrl.searchParams.get("receiver"), "addr_test1claim");
      assert.equal(claimUrl.searchParams.get("requestRef"), REQ_REF_1);
    }

    // maxPages cap stops after 1 page
    const capped = [];
    for await (const r of client.iterateOpenRequests(H_VID, { maxPages: 1 })) capped.push(r);
    assert.equal(capped.length, 1);

    // nextCursor === undefined terminates cleanly after 1 fetch (no duplicate fetch!)
    let undefinedCursorFetches = 0;
    const undefinedCursorClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => {
        undefinedCursorFetches++;
        return new Response(
          JSON.stringify({
            items: [
              {
                claimRef: CLAIM_REF_1,
                vaultId: H_VID,
                requestRef: REQ_REF_1,
                stateRef: REF_1,
                status: "unclaimed",
                assetPolicy: null,
                assetName: null,
                economicQuantity: "1000000",
                receiver: "addr_test1...",
                carriedLovelace: "2000000",
                cip113EscrowUtxo: null,
              },
            ],
            // nextCursor intentionally omitted (undefined)!
            tip,
          }),
          { status: 200 },
        );
      },
    });
    const singlePageClaims = [];
    for await (const c of undefinedCursorClient.iterateOpenClaims(H_VID)) {
      singlePageClaims.push(c);
    }
    assert.equal(singlePageClaims.length, 1);
    assert.equal(
      undefinedCursorFetches,
      1,
      "nextCursor === undefined must stop after 1 fetch without re-fetching page 1",
    );

    // Non-string nextCursor throws cleanly
    const badCursorClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(JSON.stringify({ items: [], nextCursor: 123, tip }), { status: 200 }),
    });
    await assert.rejects(async () => {
      for await (const _item of badCursorClient.iterateOpenRequests(H_VID)) {
        // consume
      }
    }, /Invalid nextCursor/);

    // Non-array items throws cleanly
    const badItemsClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(JSON.stringify({ items: "not-an-array", nextCursor: null, tip }), {
          status: 200,
        }),
    });
    await assert.rejects(async () => {
      for await (const _item of badItemsClient.iterateOpenClaims(H_VID)) {
        // consume
      }
    }, /items must be an array/);

    // Cycle detection throws on repeated cursor
    const cycleClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const cursor = new URL(String(input)).searchParams.get("cursor");
        const nextCursor = cursor === null ? "p2" : cursor === "p2" ? "p3" : "p2";
        return new Response(JSON.stringify({ items: [], nextCursor, tip }), { status: 200 });
      },
    });
    await assert.rejects(async () => {
      for await (const _item of cycleClient.iterateOpenRequests(H_VID)) {
        // consume
      }
    }, /cursor cycle detected/i);

    await assert.rejects(async () => {
      for await (const _item of cycleClient.iterateOpenClaims(H_VID)) {
        // consume
      }
    }, /cursor cycle detected/i);
  });

  it("verifiedSyncQuote executes a single atomic /read across Deposit, Mint, Withdraw, and Redeem with narrowed SyncQuoteItem & assets check", async () => {
    const basis = makeBasis();
    const snapshot = makeDirectSnapshot({ basis });
    const nav = makeDirectNav(basis, snapshot.state.idleAssets);
    const urls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      urls.push(String(input));
      const body = JSON.parse(String(init?.body)) as {
        include?: string[];
        quotes?: Array<{ op: SyncPreviewOp; amount: string }>;
      };
      assert.deepEqual(body.include, ["snapshot", "nav"]);
      assert.equal(body.quotes?.length, 1);
      const qReq = body.quotes![0]!;
      const resp = buildHonestReadResponse(
        qReq.op,
        BigInt(qReq.amount),
        snapshot,
        nav,
        basis,
        1_765_000_000_000,
        { includeAssetsField: true },
      );
      return new Response(JSON.stringify(resp), { status: 200 });
    };

    const client = new CvsClient({ baseUrl: "https://indexer.steer.finance", fetchFn: mockFetch });

    const ops: Array<[SyncPreviewOp, bigint]> = [
      ["previewDeposit", 10_000_000n],
      ["previewMint", 5_000_000n],
      ["previewWithdraw", 4_000_000n],
      ["previewRedeem", 8_000_000n],
    ];

    for (const [op, amount] of ops) {
      const before = urls.length;
      const res = await client.verifiedSyncQuote(H_VID, op, amount);
      assert.equal(urls.length - before, 1, "verifiedSyncQuote must make exactly 1 HTTP request");
      assert.ok(urls[urls.length - 1]!.endsWith(`/v1/vaults/${H_VID}/read`));
      // Narrowed SyncQuoteItem has required gross/fee/net/shares without `!`
      const quote: SyncQuoteItem = res.quote;
      assert.equal(BigInt(quote.gross), res.local.gross);
      assert.equal(BigInt(quote.fee), res.local.fee);
      assert.equal(BigInt(quote.net), res.local.net);
      assert.equal(BigInt(quote.shares), res.local.shares);
      const isEntry = op === "previewDeposit" || op === "previewMint";
      assert.equal(BigInt(quote.assets!), isEntry ? res.local.gross : res.local.net);
    }

    // Rejects mismatched serverQuote.assets
    const badAssetsClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => {
        const resp = buildHonestReadResponse(
          "previewDeposit",
          10_000_000n,
          snapshot,
          nav,
          basis,
          1_765_000_000_000,
          { includeAssetsField: true },
        );
        return new Response(
          JSON.stringify({
            ...resp,
            quotes: [{ ...resp.quotes![0]!, assets: "9999999" }],
          }),
          { status: 200 },
        );
      },
    });
    await assert.rejects(
      () => badAssetsClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n),
      /assets/,
    );

    // Rejects non-positive amount
    await assert.rejects(
      () => client.verifiedSyncQuote(H_VID, "previewDeposit", 0n),
      /positive UQty/,
    );
  });

  it("verifiedSyncQuote accrues management + HWM performance fees and rejects unaccrued, asOfPosixMs-tampered, and null-fees-with-active-bps responses", async () => {
    const basis = makeBasis();
    const t0 = 1_765_000_000_000;
    const t1 = t0 + 86_400_000 * 30; // +30 days
    const snapshot = makeDirectSnapshot({
      config: {
        virtualAssets: "1",
        virtualShares: "1",
        entryBps: "50",
        exitBps: "25",
        managementBps: "200", // 2% annual
        performanceBps: "1000", // 10% above HWM
      },
      state: {
        idleAssets: "120000000",
        economicSupply: "100000000",
        fees: {
          owedFees: "100000",
          feeMgmtRem: "0",
          lastFeeTimestamp: t0,
          hwmNum: "100000001",
          hwmDen: "100000001",
        },
      },
    });
    const nav = makeDirectNav(basis, snapshot.state.idleAssets);

    const honestClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse("previewDeposit", 10_000_000n, snapshot, nav, basis, t1),
          ),
          { status: 200 },
        ),
    });

    const verified = await honestClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, {
      asOfPosixMs: t1,
    });
    const naiveQuote = quoteDeposit(
      120_000_000n - 100_000n,
      100_000_000n,
      1n,
      1n,
      50n,
      10_000_000n,
    );
    assert.ok(
      verified.local.shares > naiveQuote.shares,
      "accrued management + performance fees must lower holder equity and increase deposit shares",
    );

    // Rejects server tampering with requested asOfPosixMs!
    await assert.rejects(
      () =>
        honestClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, {
          asOfPosixMs: t1 + 60_000,
        }),
      /asOfPosixMs mismatch/,
    );

    // Rejects state.fees === null when managementBps > 0 or performanceBps > 0!
    for (const activeFeeCfg of [
      { managementBps: "100", performanceBps: "0" },
      { managementBps: "0", performanceBps: "500" },
    ]) {
      const nullFeesSnap = makeDirectSnapshot({
        config: activeFeeCfg,
        state: { fees: null },
      });
      const nullFeesNav = makeDirectNav(basis, nullFeesSnap.state.idleAssets);
      const nullFeesClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: async () =>
          new Response(
            JSON.stringify(
              buildHonestReadResponse(
                "previewDeposit",
                1_000_000n,
                nullFeesSnap,
                nullFeesNav,
                basis,
                t0,
              ),
            ),
            { status: 200 },
          ),
      });
      await assert.rejects(
        () => nullFeesClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
        /state\.fees cannot be null/,
      );
    }

    // Tampered server that omits accrual (uses naive quote) MUST be rejected!
    const naiveServerClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            vaultId: H_VID,
            basis,
            asOfPosixMs: t1,
            snapshot,
            nav,
            quotes: [
              {
                op: "previewDeposit",
                amount: "10000000",
                gross: naiveQuote.gross.toString(),
                fee: naiveQuote.fee.toString(),
                net: naiveQuote.net.toString(),
                shares: naiveQuote.shares.toString(),
              },
            ],
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => naiveServerClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n),
      /Quote cross-verification mismatch/,
    );
  });

  it("verifiedSyncQuote enforces Closing(_, false) exit-fee waiver, pause auto-clear, and health/epoch/status gates", async () => {
    const basis = makeBasis();
    const asOf = 1_765_000_000_000;

    // 1. Solvent Closing(_, false): exit fee waived to 0 bps, entry blocked!
    const closingSnapshot = makeDirectSnapshot({
      config: { exitBps: "100" },
      state: { health: { kind: "Closing", closeAfter: asOf + 100_000, insolvent: false } },
    });
    const closingNav = makeDirectNav(basis, closingSnapshot.state.idleAssets);

    const closingClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          quotes: Array<{ op: SyncPreviewOp; amount: string }>;
        };
        const qReq = body.quotes[0]!;
        return new Response(
          JSON.stringify(
            buildHonestReadResponse(
              qReq.op,
              BigInt(qReq.amount),
              closingSnapshot,
              closingNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        );
      },
    });

    const redeemRes = await closingClient.verifiedSyncQuote(H_VID, "previewRedeem", 5_000_000n);
    assert.equal(redeemRes.local.fee, 0n, "Closing(_, false) must waive exit fee to 0");
    assert.equal(redeemRes.local.net, redeemRes.local.gross);

    // Entry blocked on Closing
    await assert.rejects(
      () => closingClient.verifiedSyncQuote(H_VID, "previewDeposit", 5_000_000n),
      /entry blocked while vault .* is Closing/i,
    );

    // Server charging exitBps on Closing(_, false) must be rejected
    const greedyClosingClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => {
        const wrongQ = quoteRedeem(50_000_000n, 48_000_000n, 1n, 1000n, 100n, 5_000_000n);
        return new Response(
          JSON.stringify({
            vaultId: H_VID,
            basis,
            asOfPosixMs: asOf,
            snapshot: closingSnapshot,
            nav: closingNav,
            quotes: [
              {
                op: "previewRedeem",
                amount: "5000000",
                gross: wrongQ.gross.toString(),
                fee: wrongQ.fee.toString(),
                net: wrongQ.net.toString(),
                shares: wrongQ.shares.toString(),
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    await assert.rejects(
      () => greedyClosingClient.verifiedSyncQuote(H_VID, "previewRedeem", 5_000_000n),
      /Quote cross-verification mismatch/,
    );

    // 2. Insolvent & Closing(_, true) blocked on exit
    for (const badHealth of [
      { kind: "Insolvent" as const },
      { kind: "Closing" as const, closeAfter: asOf, insolvent: true },
    ]) {
      const badSnap = makeDirectSnapshot({ state: { health: badHealth } });
      const badClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              vaultId: H_VID,
              basis,
              asOfPosixMs: asOf,
              snapshot: badSnap,
              nav: makeDirectNav(basis, badSnap.state.idleAssets),
              quotes: [
                {
                  op: "previewRedeem",
                  amount: "1000000",
                  gross: "1000000",
                  fee: "0",
                  net: "1000000",
                  shares: "1000000",
                },
              ],
            }),
            { status: 200 },
          ),
      });
      await assert.rejects(
        () => badClient.verifiedSyncQuote(H_VID, "previewRedeem", 1_000_000n),
        /InsolventWipeoutRedeem/,
      );
    }

    // 3. Pause active vs auto-cleared at expiresAt
    const pausedSnap = makeDirectSnapshot({
      state: { pause: { flags: PAUSE_ENTRY | PAUSE_EXIT, expiresAt: asOf + 5_000 } },
    });
    const pausedNav = makeDirectNav(basis, pausedSnap.state.idleAssets);
    const pauseActiveClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse("previewDeposit", 1_000_000n, pausedSnap, pausedNav, basis, asOf),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => pauseActiveClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /entry is paused/i,
    );

    const pauseExpiredClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              pausedSnap,
              pausedNav,
              basis,
              asOf + 5_000,
            ),
          ),
          { status: 200 },
        ),
    });
    const cleared = await pauseExpiredClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n);
    assert.ok(cleared.local.shares > 0n);

    // 4. Epoch != EpochOpen blocks sync quote
    const epochSealedSnap = makeDirectSnapshot({ state: { epoch: { phase: "EpochSealed" } } });
    const epochClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              epochSealedSnap,
              makeDirectNav(basis, epochSealedSnap.state.idleAssets),
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => epochClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /epoch phase EpochSealed/,
    );
  });

  it("verifiedSyncQuote verifies ManagedVault provenance (rejecting Mode 3 epoch_attested), staleness.ageMs <= maxValuationAgeMs, grossAssets, equity, liquidity, and circuit breaker", async () => {
    const basis = makeBasis({ strategyNonce: "7" });
    const asOf = 1_765_000_000_000;
    const managedSnapshot = makeDirectSnapshot({
      vault: { accountingProfileKind: "managed_vault" },
      config: {
        virtualAssets: "1",
        virtualShares: "1",
        accountingProfile: {
          kind: "ManagedVault",
          maxValuationAgeMs: 300_000,
          maxNavDeviationBps: "500",
        },
      },
      state: {
        idleAssets: "12000000",
        economicSupply: "100000000",
        managed: {
          strategyNonce: "7",
          deployedValue: "90000000",
          liabilities: "2000000",
          navAnchorNum: "100000001",
          navAnchorDen: "100000001",
        },
        fees: {
          owedFees: "0",
          feeMgmtRem: "0",
          lastFeeTimestamp: asOf,
          hwmNum: "100000001",
          hwmDen: "100000001",
        },
      },
    });
    const managedNav: VaultNavReportDto = {
      vaultId: H_VID,
      basis,
      asOfSlot: basis.slot,
      strategyNonce: "7",
      provenance: "pull_oracle",
      staleness: { ageMs: 14_000, maxValuationAgeMs: 300_000, isStale: false },
      totals: {
        idleAssets: "12000000",
        deployedValue: "90000000",
        liabilities: "2000000",
        grossAssets: "102000000",
        netEquity: "100000000",
      },
      positions: [],
    };

    // 1. Valid ManagedVault sync deposit passes for both pull_oracle and onchain_valuation
    for (const validProv of ["pull_oracle", "onchain_valuation"] as const) {
      const navWithProv: VaultNavReportDto = { ...managedNav, provenance: validProv };
      const honestManagedClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            quotes: Array<{ op: SyncPreviewOp; amount: string }>;
          };
          const qReq = body.quotes[0]!;
          return new Response(
            JSON.stringify(
              buildHonestReadResponse(
                qReq.op,
                BigInt(qReq.amount),
                managedSnapshot,
                navWithProv,
                basis,
                asOf,
              ),
            ),
            { status: 200 },
          );
        },
      });
      const okDep = await honestManagedClient.verifiedSyncQuote(H_VID, "previewDeposit", 5_000_000n);
      assert.ok(okDep.local.shares > 0n);

      // Withdraw exceeding idleAssets (12M) fails post-op liquidity check even though netEquity is 100M!
      if (validProv === "pull_oracle") {
        await assert.rejects(
          () => honestManagedClient.verifiedSyncQuote(H_VID, "previewWithdraw", 15_000_000n),
          /insufficient liquidity/i,
        );
      }
    }

    // 2. Mode 3 "epoch_attested" and "direct" / unknown provenance MUST be rejected for ManagedVault sync quotes!
    for (const rejectedProv of ["epoch_attested", "direct", "onchain"] as const) {
      const badProvNav = {
        ...managedNav,
        provenance: rejectedProv as VaultNavReportDto["provenance"],
      };
      const badProvClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: async () =>
          new Response(
            JSON.stringify(
              buildHonestReadResponse(
                "previewDeposit",
                1_000_000n,
                managedSnapshot,
                badProvNav,
                basis,
                asOf,
              ),
            ),
            { status: 200 },
          ),
      });
      await assert.rejects(
        () => badProvClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
        /requires "onchain_valuation" or "pull_oracle" provenance/,
      );
    }

    // 3. Circuit breaker breach
    const breachedNav: VaultNavReportDto = {
      ...managedNav,
      totals: {
        idleAssets: "12000000",
        deployedValue: "120000000",
        liabilities: "2000000",
        grossAssets: "132000000",
        netEquity: "130000000",
      },
    };
    const breachedClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              managedSnapshot,
              breachedNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => breachedClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /circuit breaker/i,
    );

    // 4. Stale NAV rejected (both isStale: true AND isStale: false with ageMs > maxValuationAgeMs!)
    const staleNav: VaultNavReportDto = {
      ...managedNav,
      staleness: { ageMs: 400_000, maxValuationAgeMs: 300_000, isStale: true },
    };
    const staleClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              managedSnapshot,
              staleNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => staleClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /NAV is stale/i,
    );

    const lyingAgeNav: VaultNavReportDto = {
      ...managedNav,
      staleness: { ageMs: 300_001, maxValuationAgeMs: 300_000, isStale: false },
    };
    const lyingAgeClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              managedSnapshot,
              lyingAgeNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => lyingAgeClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /ageMs .* exceeds maxValuationAgeMs/i,
    );

    // 5. Inconsistent grossAssets != idleAssets + deployedValue rejected
    const badGrossNav: VaultNavReportDto = {
      ...managedNav,
      totals: {
        idleAssets: "12000000",
        deployedValue: "90000000",
        liabilities: "2000000",
        grossAssets: "102000001",
        netEquity: "100000000",
      },
    };
    const badGrossClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              managedSnapshot,
              badGrossNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badGrossClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /grossAssets .* inconsistent/i,
    );

    // 6. Inconsistent netEquity != idleAssets + deployedValue - liabilities rejected
    const badMathNav: VaultNavReportDto = {
      ...managedNav,
      totals: {
        idleAssets: "12000000",
        deployedValue: "90000000",
        liabilities: "2000000",
        netEquity: "100000001",
      },
    };
    const badMathClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              managedSnapshot,
              badMathNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badMathClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /idleAssets \+ deployedValue - liabilities/,
    );
  });

  it("verifiedSyncQuote enforces Impaired, closed status, executionModes 3..15, maxBacking, snapshot/config/nav basis consistency, and retry exhaustion", async () => {
    const basis = makeBasis();
    const asOf = 1_765_000_000_000;

    // 1. Impaired: exit allowed with normal exitBps, entry blocked
    const impairedSnap = makeDirectSnapshot({
      config: { exitBps: "50" },
      state: { health: { kind: "Impaired" } },
    });
    const impairedNav = makeDirectNav(basis, impairedSnap.state.idleAssets);
    const impairedClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      headers: new Headers({ Authorization: "Bearer tok" }),
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          quotes: Array<{ op: SyncPreviewOp; amount: string }>;
        };
        const qReq = body.quotes[0]!;
        return new Response(
          JSON.stringify(
            buildHonestReadResponse(qReq.op, BigInt(qReq.amount), impairedSnap, impairedNav, basis, asOf),
          ),
          { status: 200 },
        );
      },
    });
    const impExit = await impairedClient.verifiedSyncQuote(H_VID, "previewRedeem", 2_000_000n);
    assert.ok(impExit.local.fee > 0n);
    await assert.rejects(
      () => impairedClient.verifiedSyncQuote(H_VID, "previewDeposit", 2_000_000n),
      /entry blocked while vault .* is Impaired/i,
    );

    // 2. Closed vault rejected
    const closedSnap = makeDirectSnapshot({ vault: { status: "closed" } });
    const closedBasis = makeBasis({ stateRef: null });
    const closedClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewRedeem",
              1_000_000n,
              closedSnap,
              makeDirectNav(closedBasis, closedSnap.state.idleAssets),
              closedBasis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => closedClient.verifiedSyncQuote(H_VID, "previewRedeem", 1_000_000n),
      /not active/,
    );

    // 3. maxBacking cap exceeded on entry
    const cappedSnap = makeDirectSnapshot({ config: { maxBacking: "55000000" } });
    const cappedNav = makeDirectNav(basis, cappedSnap.state.idleAssets);
    const cappedClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              10_000_000n,
              cappedSnap,
              cappedNav,
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => cappedClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n),
      /exceeds maxBacking/,
    );

    // 4. Disabled sync execution mode bit & out-of-range executionModes (< 3 or > 15) rejected
    const asyncOnlySnap = makeDirectSnapshot({ config: { executionModes: 4 | 8 } });
    const asyncOnlyClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              asyncOnlySnap,
              makeDirectNav(basis, asyncOnlySnap.state.idleAssets),
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => asyncOnlyClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /Sync entry mode disabled/,
    );

    for (const badModes of [0, 1, 2, 16]) {
      const badModeSnap = makeDirectSnapshot({ config: { executionModes: badModes } });
      const badModeClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: async () =>
          new Response(
            JSON.stringify(
              buildHonestReadResponse(
                "previewDeposit",
                1_000_000n,
                badModeSnap,
                makeDirectNav(basis, badModeSnap.state.idleAssets),
                basis,
                asOf,
              ),
            ),
            { status: 200 },
          ),
      });
      await assert.rejects(
        () => badModeClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
        /Invalid snapshot config\.executionModes/,
      );
    }

    // 5. Torn nav.basis, snapshot.basis, and config.configVersion rejected
    const otherBasis = makeBasis({ sequence: "43" });
    const snap = makeDirectSnapshot();
    const tornNavClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              snap,
              makeDirectNav(otherBasis, snap.state.idleAssets),
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => tornNavClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /NAV report basis does not match/,
    );

    const tornSnapBasis = makeDirectSnapshot({ basis: otherBasis });
    const tornSnapBasisClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              tornSnapBasis,
              makeDirectNav(basis, tornSnapBasis.state.idleAssets),
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => tornSnapBasisClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /Snapshot basis does not match/,
    );

    const mismatchedCfgVerSnap = makeDirectSnapshot({ config: { configVersion: 2 } });
    const mismatchedCfgVerClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              mismatchedCfgVerSnap,
              makeDirectNav(basis, mismatchedCfgVerSnap.state.idleAssets),
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => mismatchedCfgVerClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /config\.configVersion .* does not match basis\.configVersion/,
    );

    // 6. Malformed nested snapshot safely rejected (no TypeError crash)
    const malformedSnapClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            vaultId: H_VID,
            basis,
            asOfPosixMs: asOf,
            snapshot: { vault: null, config: null, state: null },
            nav: makeDirectNav(basis, "50000000"),
            quotes: [{ op: "previewDeposit", amount: "1000000" }],
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => malformedSnapClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /missing required nested vault, config, or state/,
    );

    // 7. Exhausting maxBasisRetries rethrows CvsBasisMismatchError
    let attempts = 0;
    const alwaysStaleClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (_input, init) => {
        attempts++;
        const body = JSON.parse(String(init?.body)) as { expectedBasis?: unknown };
        return new Response(
          JSON.stringify({
            error: "BASIS_MISMATCH",
            expectedBasis: body.expectedBasis ?? {},
            currentBasis: makeBasis({ sequence: String(42 + attempts) }),
          }),
          { status: 409 },
        );
      },
    });
    await assert.rejects(
      () =>
        alwaysStaleClient.readVault(
          H_VID,
          { expectedBasis: { sequence: "42" } },
          { retryOnBasisMismatch: true, maxBasisRetries: 2 },
        ),
      CvsBasisMismatchError,
    );
    assert.equal(attempts, 3, "initial attempt + 2 retries = 3 total calls");
  });

  it("cleans up live abort listeners on pre-aborted sibling signals and enforces timeoutMs via fallback when AbortSignal.any and AbortSignal.timeout are absent", async () => {
    const origAny = AbortSignal.any;
    const origTimeout = AbortSignal.timeout;
    try {
      // Simulate runtime lacking AbortSignal.any & AbortSignal.timeout
      Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
      Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true, writable: true });

      // Live defaultSignal + pre-aborted callSignal must not leak an abort listener on defaultSignal
      const defaultCtrl = new AbortController();
      let addCount = 0;
      let removeCount = 0;
      const origAdd = defaultCtrl.signal.addEventListener.bind(defaultCtrl.signal);
      const origRemove = defaultCtrl.signal.removeEventListener.bind(defaultCtrl.signal);
      defaultCtrl.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
        addCount++;
        return origAdd(...args);
      }) as typeof origAdd;
      defaultCtrl.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
        removeCount++;
        return origRemove(...args);
      }) as typeof origRemove;

      const preAborted = new AbortController();
      preAborted.abort(new Error("caller-already-aborted"));

      const abortListenerClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        signal: defaultCtrl.signal,
        timeoutMs: 0,
        fetchFn: async (_input, init) => {
          assert.equal(init?.signal?.aborted, true);
          throw init?.signal?.reason ?? new Error("aborted");
        },
      });
      await assert.rejects(
        () => abortListenerClient.listVaults(undefined, { signal: preAborted.signal }),
        /caller-already-aborted/,
      );
      assert.equal(addCount, 1);
      assert.equal(removeCount, 1, "Fallback resolveSignal must detach listener from earlier live signal");

      // timeoutMs still enforces TimeoutError via setTimeout fallback when AbortSignal.timeout is absent
      const timeoutFallbackClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        timeoutMs: 25,
        fetchFn: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          }),
      });
      await assert.rejects(
        () => timeoutFallbackClient.listVaults(),
        (err: unknown) => err instanceof Error && err.name === "TimeoutError",
      );
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: origAny, configurable: true, writable: true });
      Object.defineProperty(AbortSignal, "timeout", { value: origTimeout, configurable: true, writable: true });
    }
  });

  it("verifiedSyncQuote supports includeContext: true, validates context coherence, and rejects missing/stale context", async () => {
    const sentBodies: Array<{ readonly include?: readonly string[] }> = [];
    const basis = makeBasis();
    const snapshot = makeDirectSnapshot();
    const nav = makeDirectNav(basis, snapshot.state.idleAssets);
    const baseResponse = buildHonestReadResponse("previewDeposit", 10_000_000n, snapshot, nav, basis);
    const validContext: VaultContextDto = {
      configUtxo: { utxoRef: REF_1, lovelace: "2000000", datumCbor: "d87980" },
      stateUtxo: { utxoRef: basis.stateRef!, lovelace: "52000000", datumCbor: "d87980" },
      metadataUtxo: null,
      registryUtxo: null,
      cip113CustodyUtxos: [],
      referenceScripts: {
        stateGuard: REF_1,
      },
      valuationEnvelopeCbor: null,
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { readonly include?: readonly string[] };
        sentBodies.push(body);
        const includeContext = body.include?.includes("context") ?? false;
        return new Response(
          JSON.stringify({
            ...baseResponse,
            ...(includeContext ? { context: validContext } : {}),
          }),
          { status: 200 },
        );
      },
    });

    // Default and explicit includeContext: false omit "context"
    const withoutCtx = await client.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n);
    assert.deepEqual(sentBodies[0]?.include, ["snapshot", "nav"]);
    assert.equal(withoutCtx.response.context, undefined);

    const falseCtx = await client.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, {
      includeContext: false,
    });
    assert.deepEqual(sentBodies[1]?.include, ["snapshot", "nav"]);
    assert.equal(falseCtx.response.context, undefined);

    // Opt-in includeContext: true requests ["snapshot", "nav", "context"] and returns validated context
    const withCtx = await client.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, {
      includeContext: true,
    });
    assert.deepEqual(sentBodies[2]?.include, ["snapshot", "nav", "context"]);
    assert.deepEqual(withCtx.response.context, validContext);
    assert.equal(withCtx.quote.gross, "10000000");

    // Fail-closed: missing context when includeContext: true
    const missingCtxClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => new Response(JSON.stringify(baseResponse), { status: 200 }),
    });
    await assert.rejects(
      () => missingCtxClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /missing required context/,
    );

    // Fail-closed: stale context.stateUtxo.utxoRef !== basis.stateRef
    const staleCtxClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            context: {
              ...validContext,
              stateUtxo: { utxoRef: REF_2, lovelace: "52000000", datumCbor: "d87980" },
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => staleCtxClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /does not match basis\.stateRef/,
    );

    // Fail-closed: mismatched context.configUtxo.utxoRef !== snapshot.config.utxoRef
    const badCfgCtxClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            snapshot: {
              ...baseResponse.snapshot!,
              config: {
                ...baseResponse.snapshot!.config,
                utxoRef: REF_1,
              },
            },
            context: {
              ...validContext,
              configUtxo: { utxoRef: REF_2, lovelace: "2000000", datumCbor: "d87980" },
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badCfgCtxClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /does not match snapshot\.config\.utxoRef/,
    );

    // Opt-in includeContext: true accepts compliant vault_custody cip113CustodyUtxos entries
    const validCustodyEntry = {
      utxoRef: REF_2,
      vaultId: H_VID,
      role: "vault_custody" as const,
      status: "unspent" as const,
      pairedRef: null,
      programmableLogicBase: H_FACTORY,
      stakeScriptHash: H_SHARE_POLICY,
      assetPolicy: H_ASSET_POLICY,
      assetName: "5553444d",
      quantity: "1000000",
      lovelace: "2000000",
    };
    const validCustodyClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            context: {
              ...validContext,
              cip113CustodyUtxos: [validCustodyEntry],
            },
          }),
          { status: 200 },
        ),
    });
    const withCustody = await validCustodyClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, {
      includeContext: true,
    });
    assert.deepEqual(withCustody.response.context?.cip113CustodyUtxos, [validCustodyEntry]);

    // Fail-closed: invalid cip113CustodyUtxos role rejected (e.g. non-normative "companion_custody")
    const badRoleCustodyClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            context: {
              ...validContext,
              cip113CustodyUtxos: [
                {
                  ...validCustodyEntry,
                  role: "companion_custody",
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badRoleCustodyClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /Invalid context\.cip113CustodyUtxos\[0\]\.role/,
    );

    // Fail-closed: cross-vault cip113CustodyUtxos entry rejected
    const badCustodyClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            context: {
              ...validContext,
              cip113CustodyUtxos: [
                {
                  utxoRef: REF_2,
                  vaultId: "ff".repeat(28),
                  assetPolicy: H_ASSET_POLICY,
                  assetName: "5553444d",
                  quantity: "1000000",
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badCustodyClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /cip113CustodyUtxos\[0\]\.vaultId/,
    );

    // Fail-closed: malformed referenceScripts OutRef rejected
    const badRefScriptsClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            context: {
              ...validContext,
              referenceScripts: { stateGuard: "not-an-outref" },
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badRefScriptsClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /context\.referenceScripts\.stateGuard/,
    );

    // Fail-closed: malformed metadataUtxo rejected
    const badMetaClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ...baseResponse,
            context: {
              ...validContext,
              metadataUtxo: { utxoRef: REF_2, lovelace: "not-a-bigint" },
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => badMetaClient.verifiedSyncQuote(H_VID, "previewDeposit", 10_000_000n, { includeContext: true }),
      /Invalid UQty decimal string/,
    );
  });
});
