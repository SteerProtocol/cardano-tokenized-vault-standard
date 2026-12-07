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
  type SyncPreviewOp,
  type VaultNavReportDto,
  type VaultReadResponse,
  type VaultSnapshotDto,
} from "@cvs/client";

const H_VID = "aa".repeat(28);
const H_FACTORY = "bb".repeat(28);
const H_SHARE_POLICY = "cc".repeat(28);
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

function makeDirectSnapshot(overrides: Partial<VaultSnapshotDto> = {}): VaultSnapshotDto {
  return {
    vaultId: H_VID,
    status: "active",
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
    idleAssets: "50000000",
    economicSupply: "48000000",
    ...overrides,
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
): VaultReadResponse {
  const idleAssets = BigInt(snapshot.idleAssets);
  const supply = BigInt(snapshot.economicSupply);
  const va = BigInt(snapshot.virtualAssets);
  const vs = BigInt(snapshot.virtualShares);
  const entryBps = BigInt(snapshot.entryBps);
  const exitBps = BigInt(snapshot.exitBps);
  const managementBps = BigInt(snapshot.managementBps);
  const performanceBps = BigInt(snapshot.performanceBps);

  const health: HealthState =
    snapshot.health.kind === "Closing"
      ? {
          kind: "Closing",
          closeAfter: BigInt(snapshot.health.closeAfter),
          insolvent: snapshot.health.insolvent,
        }
      : { kind: snapshot.health.kind };

  const fees: FeeState | null =
    snapshot.fees === null
      ? null
      : {
          owedFees: BigInt(snapshot.fees.owedFees),
          feeMgmtRem: BigInt(snapshot.fees.feeMgmtRem),
          lastFeeTimestamp: BigInt(snapshot.fees.lastFeeTimestamp),
          hwmNum: BigInt(snapshot.fees.hwmNum),
          hwmDen: BigInt(snapshot.fees.hwmDen),
        };

  const schedule: FeeSchedule = {
    entryBps,
    exitBps,
    managementBps,
    performanceBps,
    feeRecipient: ZERO_ADDR,
  };

  const e0 =
    snapshot.accountingProfile.kind === "DirectCustody"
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
      },
    ],
  };
}

describe("@cvs/client §6.3 OpenAPI v1 client", () => {
  it("parseUQty and parseSQty strictly validate canonical base-10 128-bit strings", () => {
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
      123,
      null,
      undefined,
    ]) {
      assert.throws(() => parseUQty(bad), `parseUQty should reject ${String(bad)}`);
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
      -5,
      null,
      undefined,
    ]) {
      assert.throws(() => parseSQty(bad), `parseSQty should reject ${String(bad)}`);
    }
  });

  it("validates constructor options, normalizes headers case-insensitively, and invokes fetch as a free function", async () => {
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
    function strictFreeFetch(
      this: unknown,
      _input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      capturedThis = this;
      capturedHeaders = new Headers(init?.headers);
      return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
    }

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance///",
      fetchFn: strictFreeFetch as typeof fetch,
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
  });

  it("covers all 10 normative §6.3 HTTP endpoints and query parameter validation", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const basis = makeBasis();
    const tip = { slot: basis.slot, blockHash: basis.blockHash };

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
        return new Response(JSON.stringify({ ...makeDirectSnapshot(), basis }), { status: 200 });
      }
      if (parsed.pathname === `/v1/vaults/${H_VID}/read`) {
        return new Response(
          JSON.stringify({
            vaultId: H_VID,
            basis,
            asOfPosixMs: 1_765_000_000_000,
            snapshot: makeDirectSnapshot(),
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
                cip113EscrowUtxo: ESCROW_REF_1,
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
                cip113EscrowUtxo: null,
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
            configUtxo: { ref: REF_1 },
            stateUtxo: { ref: REF_2 },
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
    // 4. /v1/vaults (verify `factory`, NOT `factoryPolicy`)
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
    // Also supports factory="none"
    await client.listVaults({ factory: "none" });
    assert.equal(new URL(calls[4]!.url).searchParams.get("factory"), "none");
    // 5. /v1/vaults/{vaultId} (case normalized)
    const snap = await client.getVault(H_VID.toUpperCase());
    assert.equal(snap.vaultId, H_VID);
    assert.equal(new URL(calls[5]!.url).pathname, `/v1/vaults/${H_VID}`);
    // 6. POST /v1/vaults/{vaultId}/read
    const readRes = await client.readVault(H_VID, {
      include: ["snapshot"],
      asOfPosixMs: 1_765_000_000_000,
    });
    assert.equal(readRes.basis.sequence, "42");
    // 7. /v1/vaults/{vaultId}/requests
    const reqRes = await client.listRequests(H_VID, {
      status: "open",
      kind: "deposit",
      deliveryMode: "funded_claim",
      epochId: 3n,
      limit: 10,
    });
    assert.equal(reqRes.items[0]?.cip113EscrowUtxo, ESCROW_REF_1);
    assert.equal(new URL(calls[7]!.url).searchParams.get("epochId"), "3");
    // 8. /v1/vaults/{vaultId}/claims
    const claimRes = await client.listClaims(H_VID, {
      status: "unclaimed",
      requestRef: REQ_REF_1,
      limit: 10,
    });
    assert.equal(claimRes.items[0]?.claimRef, CLAIM_REF_1);
    assert.equal(claimRes.items[0]?.cip113EscrowUtxo, null);
    // 9. /v1/vaults/{vaultId}/nav
    const navRes = await client.getNav(H_VID);
    assert.equal(navRes.provenance, "direct");
    // 10. /v1/discover?share={policy}.{name}
    const discRes = await client.discoverByShare(H_SHARE_POLICY.toUpperCase(), "0014DF10");
    assert.equal(discRes.vaultId, H_VID);
    assert.equal(
      new URL(calls[10]!.url).searchParams.get("share"),
      `${H_SHARE_POLICY}.0014df10`,
    );
    // Empty asset name is valid (0 bytes)
    await client.discoverByShare(H_SHARE_POLICY, "");
    assert.equal(new URL(calls[11]!.url).searchParams.get("share"), `${H_SHARE_POLICY}.`);

    // Validation failures
    await assert.rejects(() => client.getVault("bad-id"), /Invalid vaultId/);
    await assert.rejects(() => client.listVaults({ factory: "bad" }), /Invalid factory/);
    await assert.rejects(() => client.listVaults({ limit: 0 }), /Invalid pagination limit/);
    await assert.rejects(() => client.listVaults({ limit: 101 }), /Invalid pagination limit/);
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

  it("fails closed on 409 BASIS_MISMATCH by default and refreshes ONLY pinned keys on opt-in retry", async () => {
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

    // 2. Opt-in retry refreshes ONLY the originally pinned subset of keys (`stateRef` & `sequence`),
    // never adding `slot`/`blockHash`/`configVersion`/`strategyNonce` and never stripping `expectedBasis`!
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

    // 3. Non-basis 409 Conflict is NOT retried even when retryOnBasisMismatch: true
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

  it("paginates open requests & unclaimed claims with status defaults, empty-cursor stop, cycle detection, and maxPages", async () => {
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

    const reqs = [];
    for await (const r of client.iterateOpenRequests(H_VID, { pageLimit: 20 })) reqs.push(r);
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0]?.requestRef, REQ_REF_1);
    assert.equal(reqs[1]?.requestRef, REQ_REF_2);

    const claims = [];
    for await (const c of client.iterateOpenClaims(H_VID, { pageLimit: 10 })) claims.push(c);
    assert.equal(claims.length, 2);
    assert.equal(claims[0]?.claimRef, CLAIM_REF_1);
    assert.equal(claims[1]?.claimRef, CLAIM_REF_2);

    // maxPages cap stops after 1 page
    const capped = [];
    for await (const r of client.iterateOpenRequests(H_VID, { maxPages: 1 })) capped.push(r);
    assert.equal(capped.length, 1);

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

  it("verifiedSyncQuote executes a single atomic /read across Deposit, Mint, Withdraw, and Redeem", async () => {
    const basis = makeBasis();
    const snapshot = makeDirectSnapshot();
    const nav = makeDirectNav(basis, snapshot.idleAssets);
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
      const resp = buildHonestReadResponse(qReq.op, BigInt(qReq.amount), snapshot, nav, basis);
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
      assert.equal(BigInt(res.quote.gross!), res.local.gross);
      assert.equal(BigInt(res.quote.fee!), res.local.fee);
      assert.equal(BigInt(res.quote.net!), res.local.net);
      assert.equal(BigInt(res.quote.shares!), res.local.shares);
    }

    // Rejects non-positive amount
    await assert.rejects(
      () => client.verifiedSyncQuote(H_VID, "previewDeposit", 0n),
      /positive UQty/,
    );
  });

  it("verifiedSyncQuote accrues management + HWM performance fees and rejects unaccrued/tampered server quotes", async () => {
    const basis = makeBasis();
    const t0 = 1_765_000_000_000;
    const t1 = t0 + 86_400_000 * 30; // +30 days
    // Vault grew from 100M/100M (HWM = 1.0) to 120M/100M (20% gain above HWM!)
    const snapshot = makeDirectSnapshot({
      idleAssets: "120000000",
      economicSupply: "100000000",
      virtualAssets: "1",
      virtualShares: "1",
      entryBps: "50",
      exitBps: "25",
      managementBps: "200", // 2% annual
      performanceBps: "1000", // 10% above HWM
      fees: {
        owedFees: "100000",
        feeMgmtRem: "0",
        lastFeeTimestamp: t0,
        hwmNum: "100000001",
        hwmDen: "100000001",
      },
    });
    const nav = makeDirectNav(basis, snapshot.idleAssets);

    // Honest server that properly runs accrueFees at t1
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
    // Confirm fees actually accrued (shares minted must exceed unaccrued calculation)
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
      exitBps: "100", // 1% normal exit fee -> waived to 0!
      health: { kind: "Closing", closeAfter: asOf + 100_000, insolvent: false },
    });
    const closingNav = makeDirectNav(basis, closingSnapshot.idleAssets);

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
      const badSnap = makeDirectSnapshot({ health: badHealth });
      const badClient = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              vaultId: H_VID,
              basis,
              asOfPosixMs: asOf,
              snapshot: badSnap,
              nav: makeDirectNav(basis, badSnap.idleAssets),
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
      pause: { flags: PAUSE_ENTRY | PAUSE_EXIT, expiresAt: asOf + 5_000 },
    });
    const pausedNav = makeDirectNav(basis, pausedSnap.idleAssets);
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
    const epochSealedSnap = makeDirectSnapshot({ epoch: { phase: "EpochSealed" } });
    const epochClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              epochSealedSnap,
              makeDirectNav(basis, epochSealedSnap.idleAssets),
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

  it("verifiedSyncQuote verifies ManagedVault equity composition, staleness, nonce, liquidity, and circuit breaker", async () => {
    const basis = makeBasis({ strategyNonce: "7" });
    const asOf = 1_765_000_000_000;
    // idle = 12M, deployed = 90M, liabilities = 2M => netEquity = 100M
    // supply = 100M, anchor = 100M+1 / 100M+1 (1.0), maxNavDeviationBps = 500 (5%)
    const managedSnapshot = makeDirectSnapshot({
      idleAssets: "12000000",
      economicSupply: "100000000",
      virtualAssets: "1",
      virtualShares: "1",
      accountingProfile: {
        kind: "ManagedVault",
        maxNavDeviationBps: "500",
      },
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
        netEquity: "100000000",
      },
      positions: [],
    };

    // 1. Valid ManagedVault sync deposit passes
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
              managedNav,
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

    // 2. Withdraw exceeding idleAssets (12M) fails post-op liquidity check even though netEquity is 100M!
    await assert.rejects(
      () => honestManagedClient.verifiedSyncQuote(H_VID, "previewWithdraw", 15_000_000n),
      /insufficient liquidity/i,
    );

    // 3. Circuit breaker breach (deployed jumps to 120M => netEquity 130M, +30% > 5% maxNavDeviationBps)
    const breachedNav: VaultNavReportDto = {
      ...managedNav,
      totals: {
        idleAssets: "12000000",
        deployedValue: "120000000",
        liabilities: "2000000",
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

    // 4. Stale NAV rejected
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

    // 5. Inconsistent netEquity != idleAssets + deployedValue - liabilities rejected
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

  it("verifiedSyncQuote enforces Impaired, closed status, executionModes, maxBacking, nav.basis match, and retry exhaustion", async () => {
    const basis = makeBasis();
    const asOf = 1_765_000_000_000;

    // 1. Impaired: exit allowed with normal exitBps, entry blocked
    const impairedSnap = makeDirectSnapshot({ health: { kind: "Impaired" }, exitBps: "50" });
    const impairedNav = makeDirectNav(basis, impairedSnap.idleAssets);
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
    const closedSnap = makeDirectSnapshot({ status: "closed" });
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
              makeDirectNav(closedBasis, closedSnap.idleAssets),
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
    const cappedSnap = makeDirectSnapshot({ maxBacking: "55000000" });
    const cappedNav = makeDirectNav(basis, cappedSnap.idleAssets);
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

    // 4. Disabled sync execution mode bit rejected
    const asyncOnlySnap = makeDirectSnapshot({ executionModes: 4 | 8 });
    const asyncOnlyClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              asyncOnlySnap,
              makeDirectNav(basis, asyncOnlySnap.idleAssets),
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

    // 5. Torn nav.basis rejected
    const otherBasis = makeBasis({ sequence: "43" });
    const snap = makeDirectSnapshot();
    const tornClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify(
            buildHonestReadResponse(
              "previewDeposit",
              1_000_000n,
              snap,
              makeDirectNav(otherBasis, snap.idleAssets),
              basis,
              asOf,
            ),
          ),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => tornClient.verifiedSyncQuote(H_VID, "previewDeposit", 1_000_000n),
      /NAV report basis does not match/,
    );

    // 6. Exhausting maxBasisRetries rethrows CvsBasisMismatchError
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
});
