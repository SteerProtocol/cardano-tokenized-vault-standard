import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { CvsClient, type PublishNavSnapshotRequest } from "@cvs/client";
import {
  CIP67_FT_PREFIX_HEX,
  CIP67_REF_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  SQTY_MIN,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  UQTY_MAX,
  bytesToHex,
  encodePlutusData,
  pdInt,
  utf8ToBytes,
  type Address,
  type ClaimDatum,
  type ClaimEscrowDatum,
  type ConfigDatum,
  type Hash28,
  type Hash32,
  type ModuleSet,
  type PlutusData,
  type RegistryDatum,
  type RequestDatum,
  type RequestEscrowDatum,
  type StateDatum,
  type ValuationClaim,
  type VaultTerms,
} from "@cvs/core";
import {
  encodeCip68MetadataDatum,
  encodeClaimDatum,
  encodeClaimEscrowDatum,
  encodeConfigDatum,
  encodePositionSlotDatum,
  encodeRegistryDatum,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeStateDatum,
  encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  assembleSignedValuationEnvelope,
  signEd25519Raw,
  slotToPosixMs,
} from "@cvs/tx";
import {
  ALL_SCHEMA_TABLE_NAMES,
  CvsBlockIngestor,
  CvsReadEngine,
  PG_TABLES,
  PostgresIndexerStore,
  SqliteIndexerStore,
  createFetchHandler,
  createIndexerRouter,
  createIndexerStore,
  createPgQueryableStore,
  createPostgresJsDriver,
  encodeAddressBech32,
  ensurePostgresSchema,
  maskPostgresUrl,
  translatePositionalParams,
  type IndexerStore,
  type PgQueryExecutor,
  type PgQueryResult,
  type PgQueryable,
  type PgTransactionMode,
} from "@cvs/indexer";

// ----------------------------------------------------------------------------
// PGlite -> `PgQueryable` Test Adapter (WASM strictly confined to this test file!)
// ----------------------------------------------------------------------------

function createPgliteDriver(): PgQueryable {
  const pg = new PGlite();

  const wrap = (runner: {
    query: <T>(
      sql: string,
      params?: unknown[],
    ) => Promise<{
      rows: T[];
      affectedRows?: number;
      fields?: { name: string; dataTypeID: number }[];
    }>;
  }): PgQueryExecutor => ({
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<T>> {
      const res = await runner.query<T>(sql, params ? [...params] : undefined);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length,
        columns: res.fields?.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      };
    },
  });

  const root = wrap(pg);
  return {
    label: "pglite://memory",
    query: (sql, params) => root.query(sql, params),
    async begin<T>(mode: PgTransactionMode, fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T> {
      return pg.transaction(async (tx) => {
        if (mode === "read_snapshot") {
          await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        }
        return fn(wrap(tx));
      });
    },
    async close(): Promise<void> {
      await pg.close();
    },
  };
}

// ----------------------------------------------------------------------------
// Deterministic Fixtures & Crypto Helpers
// ----------------------------------------------------------------------------

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
const NETWORK_DOMAIN = "99".repeat(32);

const h28 = (byteHex: string): Hash28 => byteHex.repeat(28);
const h32 = (byteHex: string): Hash32 => byteHex.repeat(32);

const FACTORY_POLICY = h28("fa");
const VAULT_MANAGED = h28("a1");
const VAULT_CIP113 = h28("a2");
const SHARE_POLICY_113 = h28("b1");
const UNDERLYING_POLICY = h28("b2");
const UNDERLYING_NAME = bytesToHex(utf8ToBytes("USDM"));
const PL_BASE = h28("c1");
const PL_GLOBAL = h28("c2");
const PL_PARAMS = h28("c3");
const PL_REGISTRY = h28("c6");
const VAL_VALIDATOR = h28("d1");
const ADAPTER_HASH = h28("d2");
const ADMIN_VKH = h28("e1");
const ALICE_VKH = h28("e2");
const FEE_VKH = h28("e3");

const MODULES_V1: ModuleSet = {
  stateGuard: h28("11"),
  requestGuard: h28("12"),
  claimScript: h28("13"),
  configGuard: h28("14"),
  metadataGuard: h28("15"),
  lifecycleLogic: h28("16"),
  adminLogic: h28("17"),
  syncLogic: h28("18"),
  batchLogic: h28("19"),
  managedLogic: h28("1a"),
  epochLogic: h28("1b"),
};

const MODULES_V2: ModuleSet = {
  ...MODULES_V1,
  stateGuard: h28("21"),
  requestGuard: h28("22"),
};

const scriptAddr = (hash: Hash28): Address => ({
  paymentCredential: { type: "Script", hash },
  stakeCredential: null,
});

const plbInlineAddr = (stakeHash: Hash28, stakeType: "VerificationKey" | "Script"): Address => ({
  paymentCredential: { type: "Script", hash: PL_BASE },
  stakeCredential: { type: "Inline", credential: { type: stakeType, hash: stakeHash } },
});

const ALICE_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: ALICE_VKH },
  stakeCredential: null,
};
const FEE_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: FEE_VKH },
  stakeCredential: null,
};
const ALICE_PLB_ADDR = plbInlineAddr(ALICE_VKH, "VerificationKey");

function cborHex(pd: PlutusData): string {
  return bytesToHex(encodePlutusData(pd));
}

function makeEd25519Signer(): { readonly seed: Uint8Array; readonly pubKeyHex: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" }) as Buffer;
  return {
    seed: new Uint8Array(pkcs8.subarray(pkcs8.length - 32)),
    pubKeyHex: bytesToHex(new Uint8Array(spki.subarray(spki.length - 32))),
  };
}

function makeManagedTerms(overrides: Partial<VaultTerms> = {}): VaultTerms {
  return {
    networkDomain: NETWORK_DOMAIN,
    underlying: { kind: "Ada" },
    underlyingCip113: null,
    shareProfile: { kind: "Cip68Default", label: bytesToHex(utf8ToBytes("mCVS")) },
    accountingProfile: {
      kind: "ManagedVault",
      valuationValidator: VAL_VALIDATOR,
      maxValuationAgeMs: 300_000n,
      maxNavDeviationBps: 500n,
      allowedAdapters: [ADAPTER_HASH],
    },
    stakeRef: null,
    virtualShares: 1n,
    virtualAssets: 1n,
    maxBacking: 1_000_000_000_000n,
    fees: {
      entryBps: 50n,
      exitBps: 25n,
      managementBps: 0n,
      performanceBps: 0n,
      feeRecipient: FEE_ADDR,
    },
    settlers: { kind: "OpenAnySettler" },
    executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
    maxBatch: 16,
    maxRequestTtlMs: 86_400_000n,
    maxTxValidityMs: 600_000n,
    epochDrainTimeoutMs: 3_600_000n,
    minPartialRemainder: 100_000n,
    descriptorHash: null,
    ...overrides,
  };
}

function makeConfig(
  vaultId: Hash28,
  terms: VaultTerms,
  overrides: Partial<ConfigDatum> = {},
): ConfigDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    factoryPolicy: FACTORY_POLICY,
    seed: { transactionId: h32("01"), outputIndex: 0 },
    configVersion: 1n,
    terms,
    modules: MODULES_V1,
    governance: {
      admin: { kind: "Key", vkh: ADMIN_VKH },
      pauseAuthority: { kind: "Key", vkh: ADMIN_VKH },
      manager: { kind: "Key", vkh: ADMIN_VKH },
      metadataAuthority: { kind: "Key", vkh: ADMIN_VKH },
      timelockDelayMs: 3_600_000n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 3_000_000n,
    ...overrides,
  };
}

function makeState(vaultId: Hash28, overrides: Partial<StateDatum> = {}): StateDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    configVersion: 1n,
    sequence: 1n,
    idleAssets: 1_000_000_000n,
    economicSupply: 4_000_000_000n,
    storageLovelace: 3_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: null,
    managed: {
      strategyNonce: 7n,
      deployedValue: 3_000_000_000n,
      liabilities: 0n,
      navAnchorNum: 4_000_000_001n,
      navAnchorDen: 4_000_000_001n,
      positionSlots: [],
    },
    epoch: null,
    ...overrides,
  };
}

// ----------------------------------------------------------------------------
// Reusable PostgreSQL Contract Suite (runs on PGlite AND optional real postgres.js)
// ----------------------------------------------------------------------------

function registerPostgresContractSuite(
  suiteLabel: string,
  createFreshStore: () => Promise<PostgresIndexerStore>,
): void {
  describe(`PostgreSQL IndexerStore Contract [${suiteLabel}]`, () => {
    it("1. creates all 16 Drizzle PG tables idempotently with exact parity against ALL_SCHEMA_TABLE_NAMES", async () => {
      const store = await createFreshStore();
      try {
        assert.equal(store.dialect, "postgres");
        assert.equal(store.isOpen(), true);
        assert.equal(await store.isHealthy(), true);

        const drizzleNames = Object.keys(PG_TABLES).sort();
        const canonicalNames = [...ALL_SCHEMA_TABLE_NAMES].sort();
        assert.deepEqual(drizzleNames, canonicalNames);
        assert.equal(drizzleNames.length, 16);

        const existing = await store.queryAll<{ table_name: string }>(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
        );
        const existingSet = new Set(existing.map((r) => r.table_name));
        for (const tbl of ALL_SCHEMA_TABLE_NAMES) {
          assert.ok(existingSet.has(tbl), `Missing PostgreSQL table: ${tbl}`);
        }

        // Verify O2 invalidated_slot column exists & re-running ensurePostgresSchema is idempotent
        await ensurePostgresSchema(store);
        const invCol = await store.queryOne<{ column_name: string; data_type: string }>(
          "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'nav_snapshots' AND column_name = 'invalidated_slot'",
        );
        assert.equal(invCol?.column_name, "invalidated_slot");
        assert.equal(invCol?.data_type, "bigint");
      } finally {
        await store.close();
      }
      assert.equal(store.isOpen(), false);
      assert.equal(await store.isHealthy(), false);
    });

    it("2. round-trips 128-bit NUMERIC(39,0) (UQTY_MAX & negative SQTY_MIN) and 64-bit BIGINT slots/timestamps losslessly", async () => {
      const store = await createFreshStore();
      try {
        const bigSlot = 3_100_000_000; // > 2^31 - 1 (would overflow PG int4!)
        const bigPosixMs = 1_792_596_257_000; // > 2^31 - 1
        const uqtyMaxStr = UQTY_MAX.toString(); // 340282366920938463463374607431768211455
        const sqtyMinStr = SQTY_MIN.toString(); // -170141183460469231731687303715884105728
        const sqtyAbsStr = (-SQTY_MIN).toString();

        await store.transaction(async () => {
          await store.upsertBlockCursor(bigSlot, h32("cc"), 99_000_000_001, false);
          for (const seq of ["2", "10", "99", "100", uqtyMaxStr]) {
            await store.loggedInsert(bigSlot, h32("cc"), "vault_states", {
              vault_id: VAULT_MANAGED,
              sequence: seq,
              config_version: 1,
              utxo_tx_id: h32("aa"),
              utxo_index: 0,
              idle_assets: uqtyMaxStr,
              economic_supply: uqtyMaxStr,
              storage_lovelace: "3000000",
              health_kind: "Healthy",
              close_after: null,
              health_insolvent: null,
              pause_flags: null,
              pause_expires_at: bigPosixMs,
              fees_json: null,
              managed_json: null,
              epoch_json: null,
              state_cbor: "00",
              is_current: seq === uqtyMaxStr ? 1 : 0,
              slot: bigSlot,
            });
          }

          await store.loggedInsert(bigSlot, h32("cc"), "nav_snapshots", {
            vault_id: VAULT_MANAGED,
            basis_kind: "strategy_nonce_external",
            basis_key: "1",
            strategy_nonce: "1",
            as_of_slot: bigSlot,
            valid_from: bigPosixMs,
            valid_to: bigPosixMs + 300_000,
            gross_assets: "0",
            total_liabilities: sqtyAbsStr,
            net_equity: sqtyMinStr,
            idle_assets: "0",
            economic_supply: uqtyMaxStr,
            provenance: "pull_oracle",
            positions_json: null,
            envelope_cbor: "00",
            invalidated_slot: null,
            created_at: new Date().toISOString(),
          });
        });

        const cur = await store.getBlockCursor(bigSlot);
        assert.equal(cur?.slot, bigSlot);
        assert.equal(typeof cur?.slot, "number");
        assert.equal(cur?.block_height, 99_000_000_001);

        // Verify numeric descending sort via numericDescExpr("sequence")
        const ordered = await store.queryAll<{
          sequence: string;
          idle_assets: string;
          pause_expires_at: number;
        }>(
          `SELECT sequence, idle_assets, pause_expires_at FROM vault_states WHERE vault_id = ? ORDER BY ${store.numericDescExpr("sequence")}`,
          [VAULT_MANAGED],
        );
        assert.deepEqual(
          ordered.map((r) => r.sequence),
          [uqtyMaxStr, "100", "99", "10", "2"],
        );
        assert.equal(ordered[0]!.idle_assets, uqtyMaxStr);
        assert.equal(ordered[0]!.pause_expires_at, bigPosixMs);
        assert.equal(typeof ordered[0]!.pause_expires_at, "number");

        const snap = await store.queryOne<{
          id: number;
          net_equity: string;
          total_liabilities: string;
          valid_from: number;
          valid_to: number;
        }>("SELECT id, net_equity, total_liabilities, valid_from, valid_to FROM nav_snapshots LIMIT 1");
        assert.ok(snap);
        assert.equal(typeof snap.id, "number");
        assert.equal(snap.net_equity, sqtyMinStr);
        assert.equal(snap.total_liabilities, sqtyAbsStr);
        assert.equal(snap.valid_from, bigPosixMs);
        assert.equal(snap.valid_to, bigPosixMs + 300_000);
      } finally {
        await store.close();
      }
    });

    it("3. ingests Factory, ManagedVault (Tier-2 Epoch), CIP-113 companion custody, Requests & Claims and serves all CvsReadEngine/CvsClient endpoints", async () => {
      const store = await createFreshStore();
      try {
        const ingestor = new CvsBlockIngestor({
          db: store,
          networkId: 0,
          networkMagic: 1,
          slotConfig: SLOT_CFG,
          trackedFactories: [FACTORY_POLICY],
          trackAllVaults: true,
        });
        await ingestor.init();

        const slot1 = 400_000;
        const t1Ms = slotToPosixMs(BigInt(slot1), SLOT_CFG);

        const registry: RegistryDatum = {
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          factoryPolicy: FACTORY_POLICY,
          admin: { kind: "Key", vkh: ADMIN_VKH },
          deployer: { kind: "Key", vkh: ADMIN_VKH },
          approvedTemplates: [{ templateVersion: 1n, modules: MODULES_V1, active: true }],
          metadataUri: "ipfs://cvs-pg-factory",
        };

        const managedTerms = makeManagedTerms();
        const managedCfg = makeConfig(VAULT_MANAGED, managedTerms);
        const posSlotId = h32("91");
        const managedSt = makeState(VAULT_MANAGED, {
          managed: {
            strategyNonce: 7n,
            deployedValue: 3_000_000_000n,
            liabilities: 0n,
            navAnchorNum: 4_000_000_001n,
            navAnchorDen: 4_000_000_001n,
            positionSlots: [
              {
                slotId: posSlotId,
                adapterHash: ADAPTER_HASH,
                deployedPrincipal: 3_000_000_000n,
                deadlinePosixMs: t1Ms + 86_400_000n,
              },
            ],
          },
          epoch: {
            epochId: 4n,
            phase: "EpochSealed",
            sealedAt: t1Ms,
            sealedSequence: 1n,
            readyAt: null,
            lockedEpochX: 0n,
            lockedEpochY: 0n,
            totalSealedDeposits: 100_000_000n,
            totalSealedRedemptions: 0n,
            realizedExitLiquidity: 0n,
            fillNumerator: 1n,
            fillDenominator: 1n,
            settledDeposits: 0n,
            settledRedemptions: 0n,
          },
        });

        const cip113Terms = makeManagedTerms({
          underlying: { kind: "NativeAsset", policy: UNDERLYING_POLICY, name: UNDERLYING_NAME },
          underlyingCip113: {
            programmableLogicBase: PL_BASE,
            programmableLogicGlobal: PL_GLOBAL,
            protocolParamsPolicy: PL_PARAMS,
            registryPolicy: PL_REGISTRY,
          },
          shareProfile: {
            kind: "Cip113Programmable",
            sharePolicy: SHARE_POLICY_113,
            label: bytesToHex(utf8ToBytes("svUSDM")),
            protocol: {
              programmableLogicBase: PL_BASE,
              programmableLogicGlobal: PL_GLOBAL,
              protocolParamsPolicy: PL_PARAMS,
              registryPolicy: PL_REGISTRY,
            },
            issuanceLogic: h28("c4"),
            transferValidator: h28("c5"),
            thirdPartyValidator: null,
          },
          accountingProfile: { kind: "DirectCustody" },
        });
        const cip113Cfg = makeConfig(VAULT_CIP113, cip113Terms, {
          seed: { transactionId: h32("02"), outputIndex: 0 },
        });
        const cip113St = makeState(VAULT_CIP113, {
          idleAssets: 500_000_000n,
          economicSupply: 500_000_000n,
          managed: null,
        });

        const shareName113 = `${CIP67_FT_PREFIX_HEX}${bytesToHex(utf8ToBytes("svUSDM"))}`;
        const refNftManaged = `${CIP67_REF_PREFIX_HEX}${bytesToHex(utf8ToBytes("mCVS"))}`;
        const shareNameManaged = `${CIP67_FT_PREFIX_HEX}${bytesToHex(utf8ToBytes("mCVS"))}`;

        const tx1 = h32("10");
        await ingestor.applyBlock({
          slot: slot1,
          blockHash: h32("b1"),
          height: 1,
          transactions: [
            {
              txId: tx1,
              inputs: [],
              outputs: [
                {
                  address: scriptAddr(h28("f1")),
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${FACTORY_POLICY}.${TOKEN_REGISTRY_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeRegistryDatum(registry)),
                },
                {
                  address: scriptAddr(MODULES_V1.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(managedCfg)),
                },
                {
                  address: scriptAddr(MODULES_V1.stateGuard),
                  value: {
                    lovelace: 1_003_000_000n,
                    assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(managedSt)),
                },
                {
                  address: scriptAddr(MODULES_V1.metadataGuard),
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${VAULT_MANAGED}.${refNftManaged}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(
                    encodeCip68MetadataDatum({
                      name: "PG Managed Vault",
                      ticker: "mCVS",
                      decimals: 6,
                      description: "PostgreSQL test vault",
                      logo: "https://example.org/mcvs.png",
                      vaultId: VAULT_MANAGED,
                      underlying: { kind: "Ada" },
                      factoryPolicy: FACTORY_POLICY,
                    }),
                  ),
                },
                {
                  address: scriptAddr(ADAPTER_HASH),
                  value: { lovelace: 2_000_000n },
                  inlineDatumCbor: cborHex(
                    encodePositionSlotDatum({
                      magic: CVS_MAGIC_HEX,
                      wireVersion: CVS_WIRE_VERSION,
                      vaultId: VAULT_MANAGED,
                      slotId: posSlotId,
                      adapterHash: ADAPTER_HASH,
                      adapterState: pdInt(42n),
                    }),
                  ),
                },
                {
                  address: scriptAddr(MODULES_V1.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(cip113Cfg)),
                },
                {
                  address: scriptAddr(MODULES_V1.stateGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(cip113St)),
                },
                {
                  address: plbInlineAddr(VAULT_CIP113, "Script"),
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 500_000_000n },
                  },
                },
                {
                  address: ALICE_PLB_ADDR,
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${SHARE_POLICY_113}.${shareName113}`]: 500_000_000n },
                  },
                },
                {
                  address: ALICE_ADDR,
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${VAULT_MANAGED}.${shareNameManaged}`]: 4_000_000_000n },
                  },
                },
              ],
            },
          ],
        });

        // Block 2: Submit CIP-113 Deposit Request + paired RequestEscrow
        const slot2 = slot1 + 10;
        const reqDatum: RequestDatum = {
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          recovery: {
            vaultId: VAULT_CIP113,
            controller: { kind: "Key", vkh: ALICE_VKH },
            refundAddress: ALICE_PLB_ADDR,
            deadlinePosixMs: t1Ms + 600_000n,
          },
          economicBody: {
            configVersion: 1n,
            kind: "DepositExactGross",
            offered: 100_000_000n,
            minimumOutput: 90_000_000n,
            receiver: ALICE_PLB_ADDR,
            deliveryMode: "FundedClaim",
            carryLovelace: 2_000_000n,
            settlerFee: 500_000n,
            allowPartialFill: false,
            epochId: null,
          },
        };
        const reqEscrow: RequestEscrowDatum = {
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          pairOutputIndex: 0,
          recovery: reqDatum.recovery,
        };
        const tx2 = h32("11");
        await ingestor.applyBlock({
          slot: slot2,
          blockHash: h32("b2"),
          height: 2,
          transactions: [
            {
              txId: tx2,
              inputs: [],
              outputs: [
                {
                  address: scriptAddr(MODULES_V1.requestGuard),
                  value: { lovelace: 2_500_000n },
                  inlineDatumCbor: cborHex(encodeRequestDatum(reqDatum)),
                },
                {
                  address: plbInlineAddr(MODULES_V1.requestGuard, "Script"),
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 100_000_000n },
                  },
                  inlineDatumCbor: cborHex(encodeRequestEscrowDatum(reqEscrow)),
                },
              ],
            },
          ],
        });

        // Block 3: Settle CIP-113 Request -> continuing state + Claim + ClaimEscrow
        const slot3 = slot1 + 20;
        const tx3 = h32("12");
        const cip113St2 = makeState(VAULT_CIP113, {
          sequence: 2n,
          idleAssets: 600_000_000n,
          economicSupply: 600_000_000n,
          managed: null,
        });
        const claimDatum: ClaimDatum = {
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          vaultId: VAULT_CIP113,
          requestRef: { transactionId: tx2, outputIndex: 0 },
          stateRef: { transactionId: tx1, outputIndex: 6 },
          asset: { kind: "NativeAsset", policy: SHARE_POLICY_113, name: shareName113 },
          economicQuantity: 100_000_000n,
          receiver: ALICE_PLB_ADDR,
          carriedLovelace: 2_000_000n,
        };
        const claimEscrow: ClaimEscrowDatum = {
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claimOutputIndex: 1,
          requestRef: { transactionId: tx2, outputIndex: 0 },
        };
        await ingestor.applyBlock({
          slot: slot3,
          blockHash: h32("b3"),
          height: 3,
          transactions: [
            {
              txId: tx3,
              inputs: [`${tx1}#6`, `${tx2}#0`, `${tx2}#1`],
              outputs: [
                {
                  address: scriptAddr(MODULES_V1.stateGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(cip113St2)),
                },
                {
                  address: scriptAddr(MODULES_V1.claimScript!),
                  value: { lovelace: 2_000_000n },
                  inlineDatumCbor: cborHex(encodeClaimDatum(claimDatum)),
                },
                {
                  address: plbInlineAddr(MODULES_V1.claimScript!, "Script"),
                  value: {
                    lovelace: 2_000_000n,
                    assets: { [`${SHARE_POLICY_113}.${shareName113}`]: 100_000_000n },
                  },
                  inlineDatumCbor: cborHex(encodeClaimEscrowDatum(claimEscrow)),
                },
              ],
            },
          ],
        });

        // Query ALL endpoints via CvsReadEngine + CvsClient
        const engine = new CvsReadEngine(ingestor, { serverVersion: "0.1.0-pg" });
        const router = createIndexerRouter(engine);
        const client = new CvsClient({
          baseUrl: "http://indexer.local",
          fetchFn: createFetchHandler(router),
        });

        assert.deepEqual(await client.healthLive(), { status: "ok" });
        const ready = await client.healthReady();
        assert.equal(ready.status, "ok");
        assert.equal(ready.dbHealthy, true);

        const status = await client.getStatus();
        assert.equal(status.activeVaults, 2);
        assert.equal(status.indexedTip.slot, slot3);

        const allVaults = await client.listVaults({ status: "active", modes: "sync_entry,async_exit" });
        assert.equal(allVaults.items.length, 2);

        const managedDetail = await client.getVault(VAULT_MANAGED);
        assert.equal(managedDetail.vault.vaultId, VAULT_MANAGED);
        assert.equal(managedDetail.state.epoch?.phase, "EpochSealed");
        assert.equal(managedDetail.metadata?.name, "PG Managed Vault");
        assert.equal(managedDetail.nav.positions.length, 1);

        const cip113Read = await client.readVault(VAULT_CIP113, {
          include: ["snapshot", "nav", "maxLimits", "ownership", "context"],
          owner: encodeAddressBech32(0, ALICE_PLB_ADDR),
          quotes: [{ op: "previewDeposit", amount: "10000000" }],
        });
        assert.equal(cip113Read.basis.sequence, "2");
        assert.equal(cip113Read.ownership?.balance, "500000000");
        assert.equal(cip113Read.ownership?.claims.length, 1);
        assert.equal(cip113Read.ownership?.claims[0]?.cip113EscrowUtxo?.role, "claim_escrow");
        assert.equal(cip113Read.context?.cip113CustodyUtxos.length, 1);
        assert.equal(cip113Read.context?.registryUtxo?.utxoRef, `${tx1}#0`);
        assert.equal(cip113Read.quotes?.length, 1);

        const settledReqs = await client.listRequests(VAULT_CIP113, { status: "settled" });
        assert.equal(settledReqs.items.length, 1);
        assert.equal(settledReqs.items[0]!.valueValid, true);
        assert.equal(settledReqs.items[0]!.cip113EscrowUtxo?.status, "spent");

        const unclaimedClaims = await client.listClaims(VAULT_CIP113, { status: "unclaimed" });
        assert.equal(unclaimedClaims.items.length, 1);
        assert.equal(unclaimedClaims.items[0]!.cip113EscrowUtxo?.status, "unspent");

        const disc113 = await client.discoverByShare(SHARE_POLICY_113, shareName113);
        assert.equal(disc113.vaultId, VAULT_CIP113);
        const discRef = await client.discoverByShare(VAULT_MANAGED, refNftManaged);
        assert.equal(discRef.vaultId, VAULT_MANAGED);
      } finally {
        await store.close();
      }
    });

    it("4. replays k=2160 rollback undo log across mutated tables & enforces checkpoint pruning boundary", async () => {
      const store = await createFreshStore();
      try {
        const ingestor = new CvsBlockIngestor({
          db: store,
          networkId: 0,
          slotConfig: SLOT_CFG,
          trackedFactories: [FACTORY_POLICY],
          trackAllVaults: true,
          rollbackWindowDepth: 5,
        });
        const router = createIndexerRouter(ingestor);
        const client = new CvsClient({
          baseUrl: "http://indexer.local",
          fetchFn: createFetchHandler(router),
        });

        const managedTerms = makeManagedTerms();
        const cfgV1 = makeConfig(VAULT_MANAGED, managedTerms, { configVersion: 1n, modules: MODULES_V1 });
        const cfgV1Pending = makeConfig(VAULT_MANAGED, managedTerms, {
          configVersion: 1n,
          modules: MODULES_V1,
          pendingUpdate: {
            proposedTerms: makeManagedTerms({ maxBacking: 900_000_000_000n }),
            proposedModules: MODULES_V2,
            proposedGovernance: cfgV1.governance,
            executableAfter: 1_800_000_000_000n,
          },
        });
        const cfgV2 = makeConfig(VAULT_MANAGED, managedTerms, { configVersion: 2n, modules: MODULES_V2 });
        const st1 = makeState(VAULT_MANAGED, { sequence: 1n, idleAssets: 1_000_000_000n });
        const st2 = makeState(VAULT_MANAGED, { sequence: 2n, configVersion: 2n, idleAssets: 1_500_000_000n });

        const tx1 = h32("31");
        await ingestor.applyBlock({
          slot: 500_001,
          blockHash: h32("c1"),
          height: 1,
          transactions: [
            {
              txId: tx1,
              inputs: [],
              outputs: [
                {
                  address: scriptAddr(MODULES_V1.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(cfgV1)),
                },
                {
                  address: scriptAddr(MODULES_V1.stateGuard),
                  value: {
                    lovelace: 1_003_000_000n,
                    assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(st1)),
                },
              ],
            },
          ],
        });

        // Block 2: In-place ProposeUpdate on vault_configs(v1)
        const tx2 = h32("32");
        await ingestor.applyBlock({
          slot: 500_002,
          blockHash: h32("c2"),
          height: 2,
          transactions: [
            {
              txId: tx2,
              inputs: [`${tx1}#0`],
              outputs: [
                {
                  address: scriptAddr(MODULES_V1.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(cfgV1Pending)),
                },
              ],
            },
          ],
        });

        // Block 3: ExecuteUpdate -> v2 + new stateGuard + state seq=2
        const tx3 = h32("33");
        await ingestor.applyBlock({
          slot: 500_003,
          blockHash: h32("c3"),
          height: 3,
          transactions: [
            {
              txId: tx3,
              inputs: [`${tx2}#0`, `${tx1}#1`],
              outputs: [
                {
                  address: scriptAddr(MODULES_V2.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(cfgV2)),
                },
                {
                  address: scriptAddr(MODULES_V2.stateGuard),
                  value: {
                    lovelace: 1_503_000_000n,
                    assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(st2)),
                },
              ],
            },
          ],
        });

        const beforeRb = await client.getVault(VAULT_MANAGED);
        assert.equal(beforeRb.basis.configVersion, 2);
        assert.equal(beforeRb.basis.sequence, "2");
        assert.ok(ingestor.getHistoricalGuards().stateGuards.has(MODULES_V2.stateGuard));

        // Rollback to Block 1: restores v1 with pendingUpdate=null and removes v2 guard!
        const rb = await ingestor.rollbackToSlot(500_001);
        assert.ok(rb.replayedEntries > 0);
        assert.equal(rb.deletedCursors, 2);

        const afterRb = await client.getVault(VAULT_MANAGED);
        assert.equal(afterRb.basis.configVersion, 1);
        assert.equal(afterRb.basis.sequence, "1");
        assert.equal(afterRb.config.pendingUpdate, null);
        assert.equal(afterRb.state.idleAssets, "1000000000");
        assert.equal(ingestor.getHistoricalGuards().stateGuards.has(MODULES_V2.stateGuard), false);

        // Advance blocks, test exponential locators + checkpoint pruning boundary
        for (let i = 2; i <= 12; i++) {
          await ingestor.applyBlock({
            slot: 500_000 + i,
            blockHash: h32(i.toString(16).padStart(2, "0")),
            height: i,
            transactions: [],
          });
        }
        const locators = await store.getExponentialIntersectionLocators(5);
        assert.ok(locators.length >= 4);
        assert.equal(locators[0]!.slot, 500_012);

        const pruned = await store.pruneFinalizedCheckpoints(5);
        assert.equal(pruned.checkpointSlot, 500_007);
        assert.equal(await store.getFinalizedCheckpointSlot(), 500_007);
        await assert.rejects(
          () => ingestor.rollbackToSlot(500_006),
          /precedes finalized checkpoint/,
        );
      } finally {
        await store.close();
      }
    });

    it("5. supports O2 POST /v1/internal/nav-snapshots, external-UTxO invalidation, and rollback restoration of invalidated_slot = NULL", async () => {
      const store = await createFreshStore();
      try {
        const ingestor = new CvsBlockIngestor({
          db: store,
          networkId: 0,
          slotConfig: SLOT_CFG,
          trackedFactories: [FACTORY_POLICY],
          trackAllVaults: true,
        });

        const slot0 = 600_000;
        const t0Ms = slotToPosixMs(BigInt(slot0), SLOT_CFG);
        const managedCfg = makeConfig(VAULT_MANAGED, makeManagedTerms());
        const managedSt = makeState(VAULT_MANAGED);

        await ingestor.applyBlock({
          slot: slot0,
          blockHash: h32("d0"),
          height: 1,
          transactions: [
            {
              txId: h32("40"),
              inputs: [],
              outputs: [
                {
                  address: scriptAddr(MODULES_V1.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(managedCfg)),
                },
                {
                  address: scriptAddr(MODULES_V1.stateGuard),
                  value: {
                    lovelace: 1_003_000_000n,
                    assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(managedSt)),
                },
              ],
            },
          ],
        });

        const s0 = makeEd25519Signer();
        const s1 = makeEd25519Signer();
        const router = createIndexerRouter(ingestor, {
          internalAuth: { bearerTokens: ["pg-o2-token"] },
          navCommittees: {
            [VAULT_MANAGED]: { threshold: 2, committeePubKeys: [s0.pubKeyHex, s1.pubKeyHex] },
          },
          requireCommitteeVerification: true,
        });
        const client = new CvsClient({
          baseUrl: "http://indexer.local",
          fetchFn: createFetchHandler(router),
        });

        const makeSignedReq = async (
          asOfSlot: number,
          grossAssets: bigint,
          dependsOnUtxos: string[],
        ): Promise<PublishNavSnapshotRequest> => {
          const claim: ValuationClaim = {
            kind: "PortfolioNAV",
            vaultId: VAULT_MANAGED,
            denomAsset: { kind: "Ada" },
            basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
            validity: { validFrom: t0Ms - 5_000n, validTo: t0Ms + 250_000n },
            grossAssets,
            totalLiabilities: 100_000_000n,
            netEquity: grossAssets - 100_000_000n,
          };
          const signedEnv = await assembleSignedValuationEnvelope({
            claims: [claim],
            networkDomain: NETWORK_DOMAIN,
            signers: [
              { signerIndex: 0, sign: (d) => signEd25519Raw(d, s0.seed) },
              { signerIndex: 1, sign: (d) => signEd25519Raw(d, s1.seed) },
            ],
          });
          return {
            vaultId: VAULT_MANAGED,
            basisKind: "STRATEGY_NONCE",
            basisKey: "7",
            strategyNonce: "7",
            asOfSlot,
            validFrom: (t0Ms - 5_000n).toString(),
            validTo: (t0Ms + 250_000n).toString(),
            grossAssets: grossAssets.toString(),
            totalLiabilities: "100000000",
            netEquity: (grossAssets - 100_000_000n).toString(),
            provenance: "pull_oracle",
            envelopeCbor: cborHex(encodeValuationEnvelope(signedEnv)),
            dependsOnUtxos,
          };
        };

        const extDep = `${h32("f1")}#0`;
        const postForkDep = `${h32("f2")}#0`;
        const req1 = await makeSignedReq(slot0, 3_200_000_000n, [extDep]);
        const pub1 = await client.publishNavSnapshot(req1, { bearerToken: "pg-o2-token" });
        assert.equal(pub1.deduplicated, false);
        assert.equal(pub1.dependsOnUtxosCount, 1);

        // Idempotent deduplication on PostgreSQL
        const pubDup = await client.publishNavSnapshot(req1, { bearerToken: "pg-o2-token" });
        assert.equal(pubDup.id, pub1.id);
        assert.equal(pubDup.deduplicated, true);

        // Spend external UTxO -> invalidates snapshot & populates spent_nav_dep_utxos
        const spendSlot = slot0 + 5;
        await ingestor.applyBlock({
          slot: spendSlot,
          blockHash: h32("d5"),
          height: 2,
          transactions: [
            { txId: h32("45"), inputs: [extDep], outputs: [{ address: ALICE_ADDR, value: { lovelace: 2_000_000n } }] },
          ],
        });

        const staleNav = await client.getNav(VAULT_MANAGED);
        assert.equal(staleNav.staleness.isStale, true);
        assert.equal(staleNav.staleness.invalidatedAtSlot, spendSlot);

        // Publish a post-fork snapshot at spendSlot, then roll back to slot0
        const reqPostFork = await makeSignedReq(spendSlot, 3_500_000_000n, [postForkDep]);
        const pubPostFork = await client.publishNavSnapshot(reqPostFork, { bearerToken: "pg-o2-token" });
        assert.equal(pubPostFork.deduplicated, false);

        const rb = await ingestor.rollbackToSlot(slot0);
        assert.equal(rb.prunedNavSnapshots, 1);

        // Orphan nav_snapshot_deps cleaned, spent_nav_dep_utxos undone, invalidated_slot restored to NULL!
        const orphanCnt = await store.queryOne<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM nav_snapshot_deps WHERE snapshot_id = ?",
          [pubPostFork.id],
        );
        assert.equal(orphanCnt?.cnt, 0);
        const spentRow = await store.queryOne<{ spent_slot: number }>(
          "SELECT spent_slot FROM spent_nav_dep_utxos WHERE utxo_ref = ?",
          [extDep],
        );
        assert.equal(spentRow, undefined);

        const restoredRead = await client.readVault(VAULT_MANAGED, {
          asOfPosixMs: Number(t0Ms + 10_000n),
          include: ["nav", "context"],
        });
        assert.equal(restoredRead.nav?.staleness.isStale, false);
        assert.equal(restoredRead.nav?.staleness.invalidatedAtSlot, undefined);
        assert.equal(restoredRead.nav?.totals.netEquity, "4100000000"); // 1B live idle + 3.1B external
        assert.equal(restoredRead.context?.valuationEnvelopeCbor, req1.envelopeCbor);
      } finally {
        await store.close();
      }
    });

    it("6. enforces REPEATABLE READ READ ONLY snapshots, SAVEPOINT rollback isolation, and concurrent read/write coherence", async () => {
      const store = await createFreshStore();
      try {
        // Reject write transaction() inside readSnapshot()
        await assert.rejects(
          () =>
            store.readSnapshot(async () => {
              await store.transaction(async () => undefined);
            }),
          /Cannot invoke write transaction\(\) inside a readSnapshot\(\)/,
        );

        // PostgreSQL READ ONLY enforcement rejects direct INSERT inside readSnapshot()
        await assert.rejects(
          () =>
            store.readSnapshot(async () => {
              await store.execute(
                "INSERT INTO block_cursors (slot, block_hash, block_height, is_checkpoint, created_at) VALUES (?, ?, ?, ?, ?)",
                [1, h32("01"), 1, 0, new Date().toISOString()],
              );
            }),
          /read-only transaction/i,
        );

        // Nested SAVEPOINT rolls back ONLY the inner failure while preserving outer write
        await store.transaction(async () => {
          await store.upsertBlockCursor(100, h32("10"), 1, false);
          await assert.rejects(
            () =>
              store.transaction(async () => {
                await store.upsertBlockCursor(101, h32("11"), 2, false);
                throw new Error("inner abort");
              }),
            /inner abort/,
          );
          await store.upsertBlockCursor(102, h32("12"), 2, false);
        });
        assert.ok((await store.getBlockCursor(100)) !== null);
        assert.equal(await store.getBlockCursor(101), null);
        assert.ok((await store.getBlockCursor(102)) !== null);

        // Concurrent readSnapshot + applyBlock isolation
        const ingestor = new CvsBlockIngestor({ db: store, networkId: 0, slotConfig: SLOT_CFG });
        const engine = new CvsReadEngine(ingestor);
        const results = await Promise.all([
          ingestor.applyBlock({ slot: 200, blockHash: h32("20"), height: 3, transactions: [] }),
          engine.getStatus(),
          store.readSnapshot(async () => {
            const first = await store.getLatestCursor();
            await new Promise((r) => setTimeout(r, 10));
            const second = await store.getLatestCursor();
            assert.deepEqual(first, second, "REPEATABLE READ snapshot must observe identical tip");
            return first?.slot ?? 0;
          }),
        ]);
        assert.equal(results[1].status, 200);
        assert.ok(results[2] >= 102);
        assert.equal((await store.getLatestCursor())?.slot, 200);
      } finally {
        await store.close();
      }
    });

    it("7. [M1/M4/L2/L3] stores BIGINT template_version & seed_index (> 2^31-1), handles id:null in loggedInsert, ignores quoted RETURNING, and skips redundant ALTER TABLE", async () => {
      const store = await createFreshStore();
      try {
        const bigTemplateVersion = 3_500_000_001;
        const bigSeedIndex = 4_200_000_002;
        await store.transaction(async () => {
          await store.upsertBlockCursor(700_000, h32("70"), 1, false);
          await store.loggedInsert(700_000, h32("70"), "vaults", {
            vault_id: VAULT_MANAGED,
            factory_policy: FACTORY_POLICY,
            template_version: bigTemplateVersion,
            seed_tx_id: h32("71"),
            seed_index: bigSeedIndex,
            underlying_policy: null,
            underlying_name: null,
            underlying_cip113_json: null,
            share_profile_kind: "cip68_default",
            share_asset_policy: VAULT_MANAGED,
            share_asset_name: "0014df10",
            ref_nft_name: "000643b0",
            accounting_profile_kind: "managed_vault",
            execution_modes: 15,
            status: "active",
            created_slot: 700_000,
            updated_slot: 700_000,
            closed_slot: null,
          });

          // [L2] loggedInsert with explicit `id: null` on nav_snapshots omits id & returns identity id
          const genId = await store.loggedInsert(700_000, h32("70"), "nav_snapshots", {
            id: null,
            vault_id: VAULT_MANAGED,
            basis_kind: "strategy_nonce_external",
            basis_key: "key-null-id",
            strategy_nonce: "1",
            as_of_slot: 700_000,
            valid_from: null,
            valid_to: null,
            gross_assets: "100",
            total_liabilities: "0",
            net_equity: "100",
            idle_assets: "0",
            economic_supply: "100",
            provenance: "pull_oracle",
            positions_json: null,
            envelope_cbor: "00",
            invalidated_slot: null,
            created_at: new Date().toISOString(),
          });
          assert.ok(genId > 0);

          // [L3] executeReturningId appends RETURNING id even when 'RETURNING' appears inside a literal/comment
          const genId2 = await store.executeReturningId(
            `INSERT INTO nav_snapshots (
               vault_id, basis_kind, basis_key, strategy_nonce, as_of_slot,
               gross_assets, total_liabilities, net_equity, idle_assets, economic_supply,
               provenance, created_at
             ) VALUES (?, 'strategy_nonce_external', 'RETURNING literal', '2', 700000, '100', '0', '100', '0', '100', 'pull_oracle', ?) /* RETURNING comment */`,
            [VAULT_MANAGED, new Date().toISOString()],
          );
          assert.ok(genId2 > genId);
        });

        const vRow = await store.queryOne<{ template_version: number; seed_index: number }>(
          "SELECT template_version, seed_index FROM vaults WHERE vault_id = ?",
          [VAULT_MANAGED],
        );
        assert.equal(vRow?.template_version, bigTemplateVersion);
        assert.equal(typeof vRow?.template_version, "number");
        assert.equal(vRow?.seed_index, bigSeedIndex);
        assert.equal(typeof vRow?.seed_index, "number");

        // [M4] ensurePostgresSchema checks information_schema and skips ALTER TABLE when column exists
        const executedSqls: string[] = [];
        const spyRunner = {
          queryOne: store.queryOne.bind(store),
          queryAll: store.queryAll.bind(store),
          executeReturningId: store.executeReturningId.bind(store),
          transaction: store.transaction.bind(store),
          async execute(sql: string, params?: readonly (string | number | bigint | Uint8Array | null)[]) {
            executedSqls.push(sql);
            return store.execute(sql, params);
          },
        };
        await ensurePostgresSchema(spyRunner);
        assert.ok(
          executedSqls.some((s) => s.includes("pg_advisory_xact_lock(739182644)")),
          "ensurePostgresSchema must acquire advisory xact lock 739182644",
        );
        assert.equal(
          executedSqls.some((s) => /ALTER TABLE/i.test(s)),
          false,
          "ensurePostgresSchema must skip ALTER TABLE when invalidated_slot already exists",
        );
      } finally {
        await store.close();
      }
    });

    it("8. [H1] recovers outer transaction cleanly when nested savepoint throws a real PostgreSQL SQL error", async () => {
      const store = await createFreshStore();
      try {
        await store.transaction(async () => {
          await store.upsertBlockCursor(800_001, h32("81"), 1, false);

          // Real PostgreSQL SQL constraint error inside nested savepoint (PK violation 23505)
          await assert.rejects(async () => {
            await store.transaction(async () => {
              await store.upsertBlockCursor(800_002, h32("82"), 2, false);
              await store.execute(
                "INSERT INTO block_cursors (slot, block_hash, block_height, is_checkpoint, created_at) VALUES (?, ?, ?, ?, ?)",
                [800_001, h32("81"), 1, 0, new Date().toISOString()],
              );
            });
          });

          // Real PostgreSQL SQL CHECK constraint error inside a second nested savepoint
          await assert.rejects(async () => {
            await store.transaction(async () => {
              await store.upsertBlockCursor(800_003, h32("83"), 3, false);
              await store.execute(
                "INSERT INTO vaults (vault_id, seed_tx_id, seed_index, share_profile_kind, share_asset_policy, share_asset_name, accounting_profile_kind, execution_modes, status, created_slot, updated_slot) VALUES (?, ?, 0, 'cip68_default', ?, '00', 'direct_custody', 1, 'INVALID_STATUS', 1, 1)",
                [VAULT_MANAGED, h32("84"), VAULT_MANAGED],
              );
            });
          });

          // Outer transaction MUST still be healthy and able to write & commit!
          await store.upsertBlockCursor(800_004, h32("84"), 2, false);
        });

        assert.ok((await store.getBlockCursor(800_001)) !== null);
        assert.equal(await store.getBlockCursor(800_002), null);
        assert.equal(await store.getBlockCursor(800_003), null);
        assert.ok((await store.getBlockCursor(800_004)) !== null);
      } finally {
        await store.close();
      }
    });

    it("9. [C1] serializes concurrent applyBlock + POST /v1/internal/nav-snapshots + rollbackToSlot and never leaks activeNavDepUtxos on rollback", async () => {
      const store = await createFreshStore();
      try {
        const ingestor = new CvsBlockIngestor({
          db: store,
          networkId: 0,
          slotConfig: SLOT_CFG,
          trackedFactories: [FACTORY_POLICY],
          trackAllVaults: true,
        });

        const slot0 = 900_000;
        const t0Ms = slotToPosixMs(BigInt(slot0), SLOT_CFG);
        const managedCfg = makeConfig(VAULT_MANAGED, makeManagedTerms());
        const managedSt = makeState(VAULT_MANAGED);

        await ingestor.applyBlock({
          slot: slot0,
          blockHash: h32("90"),
          height: 1,
          transactions: [
            {
              txId: h32("9a"),
              inputs: [],
              outputs: [
                {
                  address: scriptAddr(MODULES_V1.configGuard),
                  value: {
                    lovelace: 3_000_000n,
                    assets: {
                      [`${VAULT_MANAGED}.${TOKEN_CONFIG_HEX}`]: 1n,
                      [`${FACTORY_POLICY}.${VAULT_MANAGED}`]: 1n,
                    },
                  },
                  inlineDatumCbor: cborHex(encodeConfigDatum(managedCfg)),
                },
                {
                  address: scriptAddr(MODULES_V1.stateGuard),
                  value: {
                    lovelace: 1_003_000_000n,
                    assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                  },
                  inlineDatumCbor: cborHex(encodeStateDatum(managedSt)),
                },
              ],
            },
          ],
        });

        // 1) Failed write transaction must NEVER leak activeNavDepUtxos
        const leakedDep = `${h32("e9")}#0`;
        await assert.rejects(
          () =>
            ingestor.withWriteTransaction(async () => {
              await ingestor.ingestNavSnapshot({
                vaultId: VAULT_MANAGED,
                basisKind: "strategy_nonce_external",
                basisKey: "7",
                strategyNonce: "7",
                asOfSlot: slot0,
                grossAssets: "3000000000",
                totalLiabilities: "0",
                netEquity: "3000000000",
                provenance: "pull_oracle",
                dependsOnUtxos: [leakedDep],
              });
              throw new Error("simulated abort after ingestNavSnapshot");
            }),
          /simulated abort/,
        );
        assert.equal(ingestor.getActiveNavDepUtxos().has(leakedDep), false);

        // 2) Concurrent duplicate-slot applyBlock calls: exactly one succeeds, one rejects monotonically
        const dupResults = await Promise.allSettled([
          ingestor.applyBlock({ slot: slot0 + 1, blockHash: h32("91"), height: 2, transactions: [] }),
          ingestor.applyBlock({ slot: slot0 + 1, blockHash: h32("92"), height: 2, transactions: [] }),
        ]);
        const fulfilled = dupResults.filter((r) => r.status === "fulfilled");
        const rejected = dupResults.filter((r) => r.status === "rejected");
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.match(String((rejected[0] as PromiseRejectedResult).reason), /Non-monotonic block slot/);

        // 3) Concurrent applyBlock + POST /v1/internal/nav-snapshots + rollbackToSlot serialize cleanly
        const s0 = makeEd25519Signer();
        const router = createIndexerRouter(ingestor, {
          internalAuth: { bearerTokens: ["c1-token"] },
          navCommittees: {
            [VAULT_MANAGED]: { threshold: 1, committeePubKeys: [s0.pubKeyHex] },
          },
          requireCommitteeVerification: true,
        });
        const client = new CvsClient({
          baseUrl: "http://indexer.local",
          fetchFn: createFetchHandler(router),
        });

        const depA = `${h32("aa")}#0`;
        const claim: ValuationClaim = {
          kind: "PortfolioNAV",
          vaultId: VAULT_MANAGED,
          denomAsset: { kind: "Ada" },
          basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
          validity: { validFrom: t0Ms - 5_000n, validTo: t0Ms + 250_000n },
          grossAssets: 3_100_000_000n,
          totalLiabilities: 100_000_000n,
          netEquity: 3_000_000_000n,
        };
        const signedEnv = await assembleSignedValuationEnvelope({
          claims: [claim],
          networkDomain: NETWORK_DOMAIN,
          signers: [{ signerIndex: 0, sign: (d) => signEd25519Raw(d, s0.seed) }],
        });
        const navReq: PublishNavSnapshotRequest = {
          vaultId: VAULT_MANAGED,
          basisKind: "STRATEGY_NONCE",
          basisKey: "7",
          strategyNonce: "7",
          asOfSlot: slot0,
          validFrom: (t0Ms - 5_000n).toString(),
          validTo: (t0Ms + 250_000n).toString(),
          grossAssets: "3100000000",
          totalLiabilities: "100000000",
          netEquity: "3000000000",
          provenance: "pull_oracle",
          envelopeCbor: cborHex(encodeValuationEnvelope(signedEnv)),
          dependsOnUtxos: [depA],
        };

        const concurrentOutcomes = await Promise.allSettled([
          client.publishNavSnapshot(navReq, { bearerToken: "c1-token" }),
          ingestor.applyBlock({
            slot: slot0 + 2,
            blockHash: h32("93"),
            height: 3,
            transactions: [
              { txId: h32("9c"), inputs: [depA], outputs: [{ address: ALICE_ADDR, value: { lovelace: 2_000_000n } }] },
            ],
          }),
          ingestor.rollbackToSlot(slot0),
        ]);
        // Every operation either succeeded or rejected cleanly with a deterministic domain error (never a SQL/tx race crash!)
        for (const out of concurrentOutcomes) {
          if (out.status === "rejected") {
            assert.match(String(out.reason), /Non-monotonic|asOfSlot|CONFIG_VERSION_CHANGED/);
          }
        }
        // Final DB & in-memory cache coherence check after concurrent storm
        const tipAfter = await store.getLatestCursor();
        assert.ok(tipAfter !== null && tipAfter.slot >= slot0);
        const dbActiveDeps = await store.queryAll<{ utxo_ref: string }>(
          `SELECT DISTINCT d.utxo_ref
           FROM nav_snapshot_deps d
           INNER JOIN nav_snapshots s ON s.id = d.snapshot_id
           WHERE s.invalidated_slot IS NULL`,
        );
        const expectedDeps = new Set(dbActiveDeps.map((r) => r.utxo_ref.toLowerCase()));
        assert.deepEqual([...ingestor.getActiveNavDepUtxos()].sort(), [...expectedDeps].sort());
      } finally {
        await store.close();
      }
    });
  });
}

// ----------------------------------------------------------------------------
// 1. Always run full PostgreSQL contract suite against in-process PGlite
// ----------------------------------------------------------------------------

registerPostgresContractSuite("PGlite in-process", () =>
  createPgQueryableStore(createPgliteDriver()),
);

// ----------------------------------------------------------------------------
// 2. When CVS_TEST_POSTGRES_URL is set (e.g. GitHub Actions postgres:16-alpine),
//    run the EXACT same suite against real `postgres.js` + Drizzle!
// ----------------------------------------------------------------------------

const livePgUrl = process.env["CVS_TEST_POSTGRES_URL"];
if (livePgUrl) {
  registerPostgresContractSuite("postgres.js live", async () => {
    const store = (await createIndexerStore({ url: livePgUrl, poolMax: 4 })) as PostgresIndexerStore;
    assert.ok(store.drizzle !== undefined, "postgres.js driver must attach Drizzle instance");
    await store.execute(
      `TRUNCATE TABLE ${ALL_SCHEMA_TABLE_NAMES.join(", ")} RESTART IDENTITY CASCADE`,
    );
    return store;
  });
}

// ----------------------------------------------------------------------------
// 3. Dialect Helper & `createIndexerStore` URL Routing Unit Tests
// ----------------------------------------------------------------------------

describe("PostgreSQL Storage Helpers, Placeholder Lexer & `createIndexerStore` Routing", () => {
  it("translates `?` positional placeholders cleanly without rewriting string literals, E'...' escapes, dollar quotes, or nested comments [M5]", () => {
    const sql =
      "SELECT 'literal ? ''quoted ?''' AS txt, \"col?\", E'esc \\' ? \\\\ ?' AS esc1, e'lower \\'?' AS esc2, $$dollar ? quote$$ AS dq1, $tag$tagged ? $other$ ? $tag$ AS dq2 FROM vaults -- comment ?\n/* outer ? /* inner ? */ still comment ? */ WHERE vault_id = ? AND status = ?";
    const translated = translatePositionalParams(sql);
    assert.equal(
      translated,
      "SELECT 'literal ? ''quoted ?''' AS txt, \"col?\", E'esc \\' ? \\\\ ?' AS esc1, e'lower \\'?' AS esc2, $$dollar ? quote$$ AS dq1, $tag$tagged ? $other$ ? $tag$ AS dq2 FROM vaults -- comment ?\n/* outer ? /* inner ? */ still comment ? */ WHERE vault_id = $1 AND status = $2",
    );
  });

  it("masks passwords in authority, query params, and malformed URLs without leaking secrets, and routes schemes case-insensitively fail-closed [H2]", async () => {
    assert.equal(
      maskPostgresUrl("postgres://cvs_user:supersecret@db.internal:5432/cvs"),
      "postgres://cvs_user:***@db.internal:5432/cvs",
    );
    assert.equal(
      maskPostgresUrl("postgres://cvs_user:pw1@db.internal:5432/cvs?password=pw2&PASS=pw3&sslmode=require"),
      "postgres://cvs_user:***@db.internal:5432/cvs?password=***&PASS=***&sslmode=require",
    );
    // Space inside valid-host password still masks cleanly via URL parser
    assert.equal(
      maskPostgresUrl("postgres://cvs_user:my secret@db.internal:5432/cvs"),
      "postgres://cvs_user:***@db.internal:5432/cvs",
    );
    // Malformed URLs where URL parser throws AND unredacted ':' or '@' remains in authority -> full redaction sentinel
    const malformedSpace = maskPostgresUrl("postgres://cvs_user:my secret@bad[host]:notaport/cvs");
    assert.equal(malformedSpace.includes("my secret"), false);
    assert.equal(malformedSpace, "<redacted-invalid-postgres-url>");

    const malformedNoAt = maskPostgresUrl("postgres://cvs_user:topsecret/cvs");
    assert.equal(malformedNoAt.includes("topsecret"), false);
    assert.equal(malformedNoAt, "<redacted-invalid-postgres-url>");

    const malformedPort = maskPostgresUrl("postgres://cvs_user:pw99@db.internal:99999/cvs?Password=qpw");
    assert.equal(malformedPort.includes("pw99"), false);
    assert.equal(malformedPort.includes("qpw"), false);

    assert.throws(() => createPostgresJsDriver("sqlite://:memory:"), /Invalid PostgreSQL URL/);
    assert.throws(
      () => createPostgresJsDriver("postgres://user:pw@localhost:5432/db", { max: 0 }),
      /Invalid PostgreSQL pool max/,
    );
    // Malformed URL passed to postgres() must not leak raw password via ERR_INVALID_URL
    assert.throws(
      () => createPostgresJsDriver("POSTGRES://user:topsecret_pw@bad[host]:notaport/db"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Invalid PostgreSQL URL/);
        assert.equal(msg.includes("topsecret_pw"), false);
        return true;
      },
    );

    // Unknown URL scheme must fail closed with masked error (never fall through to SQLite file!)
    await assert.rejects(
      () => createIndexerStore({ url: "mysql://root:my_mysql_pw@db.internal:3306/cvs" }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Unsupported database URL scheme/);
        assert.equal(msg.includes("my_mysql_pw"), false);
        return true;
      },
    );

    // Uppercase POSTGRES:// routes to PostgreSQL validation instead of SQLite filename
    await assert.rejects(
      () => createIndexerStore({ url: "POSTGRES://user:s3cr3t@bad[host]:notaport/db" }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Invalid PostgreSQL URL/);
        assert.equal(msg.includes("s3cr3t"), false);
        return true;
      },
    );
  });

  it("routes `:memory:` and case-insensitive `SQLITE://` URLs via `createIndexerStore` and enforces read-only SQLite readSnapshot() [M2]", async () => {
    const s1: IndexerStore = await createIndexerStore();
    const s2: IndexerStore = await createIndexerStore({ url: "SQLITE://:memory:" });
    try {
      assert.ok(s1 instanceof SqliteIndexerStore);
      assert.ok(s2 instanceof SqliteIndexerStore);
      assert.equal(s1.dialect, "sqlite");
      assert.equal(await s1.isHealthy(), true);
      assert.equal(await s2.isHealthy(), true);

      // [M2] SQLite readSnapshot() must reject execute() and executeReturningId()
      await assert.rejects(
        () =>
          s1.readSnapshot(async () => {
            await s1.execute(
              "INSERT INTO block_cursors (slot, block_hash, block_height, is_checkpoint, created_at) VALUES (?, ?, ?, ?, ?)",
              [1, h32("01"), 1, 0, new Date().toISOString()],
            );
          }),
        /Cannot execute write statement inside a readSnapshot\(\)/,
      );
      await assert.rejects(
        () =>
          s1.readSnapshot(async () => {
            await s1.executeReturningId(
              "INSERT INTO nav_snapshots (vault_id, basis_kind, basis_key, strategy_nonce, as_of_slot, gross_assets, total_liabilities, net_equity, idle_assets, economic_supply, provenance, created_at) VALUES (?, 'strategy_nonce_external', '1', '1', 1, '0', '0', '0', '0', '0', 'pull_oracle', ?)",
              [VAULT_MANAGED, new Date().toISOString()],
            );
          }),
        /Cannot execute write statement inside a readSnapshot\(\)/,
      );
      assert.equal(await s1.getLatestCursor(), null);
    } finally {
      await s1.close();
      await s2.close();
    }
  });

  it("delegates nested transactions to executor.savepoint() when supported [H1] and memoizes concurrent close() [L3]", async () => {
    let savepointCalls = 0;
    let closeCalls = 0;
    const makeExec = (): PgQueryExecutor => ({
      async query<T = Record<string, unknown>>(): Promise<PgQueryResult<T>> {
        return { rows: [], rowCount: 0 };
      },
      async savepoint<T>(fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T> {
        savepointCalls += 1;
        return fn(makeExec());
      },
    });
    const mockDriver: PgQueryable = {
      query: () => Promise.resolve({ rows: [], rowCount: 0 }),
      async begin<T>(_mode: PgTransactionMode, fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T> {
        return fn(makeExec());
      },
      async close(): Promise<void> {
        closeCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
      },
    };
    const store = new PostgresIndexerStore(mockDriver);
    await store.transaction(async () => {
      await store.transaction(async () => {
        await store.transaction(async () => undefined);
      });
    });
    assert.equal(savepointCalls, 2);

    await Promise.all([store.close(), store.close(), store.close()]);
    assert.equal(closeCalls, 1);
    assert.equal(store.isOpen(), false);
  });
});
