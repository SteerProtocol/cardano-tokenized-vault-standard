import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CIP67_FT_PREFIX_HEX,
  CIP67_REF_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  DATUM_TAGS,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  bytesToHex,
  encodePlutusData,
  hexToBytes,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  type Address,
  type Cip113ProtocolRef,
  type ClaimDatum,
  type ClaimEscrowDatum,
  type ConfigDatum,
  type Hash28,
  type Hash32,
  type ModuleSet,
  type RegistryDatum,
  type RequestDatum,
  type RequestEscrowDatum,
  type StateDatum,
  type VaultTerms,
} from "@cvs/core";
import {
  encodeBatchLogicRedeemer,
  encodeCip68MetadataDatum,
  encodeClaimDatum,
  encodeClaimEscrowDatum,
  encodeConfigDatum,
  encodeFactoryMintRedeemer,
  encodeGuardRedeemer,
  encodePositionSlotDatum,
  encodeRecoveryHeader,
  encodeRegistryDatum,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeStateDatum,
  encodeValuationClaim,
  encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  bech32Encode,
  claimEscrowAddress,
  companionCustodyAddress,
  compareLedgerRewardAccount,
  encodeConwayTransaction,
  encodeRewardAccountHex,
  requestEscrowAddress,
  slotToPosixMs,
} from "@cvs/tx";
import {
  CvsBasisMismatchError,
  CvsClient,
  CvsHttpError,
} from "@cvs/client";
import {
  ALL_SCHEMA_TABLE_NAMES,
  CvsBlockIngestor,
  CvsIndexerDb,
  OgmiosChainSyncAdapter,
  createFetchHandler,
  createIndexerRouter,
  encodeAddressBech32,
  parseOgmiosJson,
  translateOgmiosBlock,
  type ChainBlock,
  type OgmiosBlock,
} from "../src/index.ts";

// ----------------------------------------------------------------------------
// Deterministic Fixtures
// ----------------------------------------------------------------------------

function h28(fill: string): Hash28 {
  return fill.repeat(28);
}

function h32(fill: string): Hash32 {
  return fill.repeat(32);
}

const FACTORY_POLICY = h28("f1");
const VAULT_CIP113 = h28("a1");
const VAULT_DIRECT = h28("b2");
const VAULT_MANAGED = h28("c3");
const UNDERLYING_POLICY = h28("d4");
const UNDERLYING_NAME = "55534443"; // "USDC"
const SHARE_POLICY_113 = h28("e5");
const SHARE_LABEL_113 = "73435653"; // "sCVS"
const SHARE_LABEL_DIRECT = "64435653"; // "dCVS"
const SHARE_LABEL_MANAGED = "6d435653"; // "mCVS"

const PL_BASE = h28("11");
const PL_GLOBAL = h28("12");
const PROTO_PARAMS_POL = h28("13");
const CIP113_REG_POL = h28("14");
const ISSUANCE_LOGIC = h28("15");
const TRANSFER_VALIDATOR = h28("16");

const CIP113_PROTOCOL: Cip113ProtocolRef = {
  programmableLogicBase: PL_BASE,
  programmableLogicGlobal: PL_GLOBAL,
  protocolParamsPolicy: PROTO_PARAMS_POL,
  registryPolicy: CIP113_REG_POL,
};

const MODULES_V1: ModuleSet = {
  stateGuard: h28("21"),
  requestGuard: h28("22"),
  claimScript: h28("23"),
  configGuard: h28("24"),
  metadataGuard: h28("25"),
  lifecycleLogic: h28("26"),
  adminLogic: h28("27"),
  syncLogic: h28("28"),
  batchLogic: h28("29"),
  managedLogic: h28("2a"),
  epochLogic: null,
};

const MODULES_V2: ModuleSet = {
  ...MODULES_V1,
  stateGuard: h28("31"),
  requestGuard: h28("32"),
};

const ADMIN_VKH = h28("41");
const DEPLOYER_VKH = h28("42");
const ALICE_VKH = h28("51");
const BOB_VKH = h28("52");
const FEE_VKH = h28("53");
const VALUATION_VALIDATOR = h28("61");
const ADAPTER_HASH = h28("62");
const SLOT_ID_1 = h32("71");

const FEE_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: FEE_VKH },
  stakeCredential: null,
};

const ALICE_ENTERPRISE_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: ALICE_VKH },
  stakeCredential: null,
};

const ALICE_PLB_ADDR: Address = {
  paymentCredential: { type: "Script", hash: PL_BASE },
  stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: ALICE_VKH } },
};

const BOB_PLB_ADDR: Address = {
  paymentCredential: { type: "Script", hash: PL_BASE },
  stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: BOB_VKH } },
};

const ENTERPRISE_PLB_ADDR: Address = {
  paymentCredential: { type: "Script", hash: PL_BASE },
  stakeCredential: null,
};

function scriptAddr(hash: Hash28): Address {
  return { paymentCredential: { type: "Script", hash }, stakeCredential: null };
}

function cborHex(pd: ReturnType<typeof encodeConfigDatum>): string {
  return bytesToHex(encodePlutusData(pd));
}

function makeRegistryDatum(templatesCount: 1 | 2): RegistryDatum {
  const templates = [
    { templateVersion: 1n, modules: MODULES_V1, active: true },
    ...(templatesCount === 2 ? [{ templateVersion: 2n, modules: MODULES_V2, active: true }] : []),
  ];
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    factoryPolicy: FACTORY_POLICY,
    admin: { kind: "Key", vkh: ADMIN_VKH },
    deployer: { kind: "Key", vkh: DEPLOYER_VKH },
    approvedTemplates: templates,
    metadataUri: "https://steer.finance/cvs-factory.json",
  };
}

function makeBaseTerms(overrides: Partial<VaultTerms> = {}): VaultTerms {
  return {
    networkDomain: h32("01"),
    underlying: { kind: "NativeAsset", policy: UNDERLYING_POLICY, name: UNDERLYING_NAME },
    underlyingCip113: CIP113_PROTOCOL,
    shareProfile: {
      kind: "Cip113Programmable",
      label: SHARE_LABEL_113,
      sharePolicy: SHARE_POLICY_113,
      protocol: CIP113_PROTOCOL,
      issuanceLogic: ISSUANCE_LOGIC,
      transferValidator: TRANSFER_VALIDATOR,
      thirdPartyValidator: null,
    },
    accountingProfile: { kind: "DirectCustody" },
    stakeRef: null,
    virtualShares: 1n,
    virtualAssets: 1n,
    maxBacking: 500_000_000_000n,
    fees: {
      entryBps: 50n,
      exitBps: 100n,
      managementBps: 200n,
      performanceBps: 1000n,
      feeRecipient: FEE_ADDR,
    },
    settlers: { kind: "OpenAnySettler" },
    executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
    maxBatch: 16,
    maxRequestTtlMs: 86_400_000n,
    maxTxValidityMs: 600_000n,
    epochDrainTimeoutMs: 3_600_000n,
    minPartialRemainder: 100n,
    descriptorHash: null,
    ...overrides,
  };
}

function makeConfigDatum(
  vaultId: Hash28,
  terms: VaultTerms,
  overrides: Partial<ConfigDatum> = {},
): ConfigDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    factoryPolicy: FACTORY_POLICY,
    seed: { transactionId: h32("09"), outputIndex: 0 },
    configVersion: 1n,
    terms,
    modules: MODULES_V1,
    governance: {
      admin: { kind: "Key", vkh: ADMIN_VKH },
      pauseAuthority: { kind: "Key", vkh: ADMIN_VKH },
      manager: { kind: "Key", vkh: ADMIN_VKH },
      metadataAuthority: { kind: "Key", vkh: ADMIN_VKH },
      timelockDelayMs: 60_000n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 3_000_000n,
    ...overrides,
  };
}

function makeStateDatum(vaultId: Hash28, overrides: Partial<StateDatum> = {}): StateDatum {
  const slot100Ms = slotToPosixMs(100_000n, CARDANO_SLOT_CONFIGS.preprod);
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    configVersion: 1n,
    sequence: 0n,
    idleAssets: 0n,
    economicSupply: 0n,
    storageLovelace: 3_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: slot100Ms,
      hwmNum: 1n,
      hwmDen: 1n,
    },
    managed: null,
    epoch: null,
    ...overrides,
  };
}

// ----------------------------------------------------------------------------
// Test Suite
// ----------------------------------------------------------------------------

describe("@cvs/indexer — SQLite Schema, Ingestion, Rollback & CvsClient OpenAPI v1 Contract", () => {
  it("creates all 16 normative relational tables and enforces strict scope filtering", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const tables = db.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      const names = new Set(tables.map((t) => t.name));
      for (const expected of ALL_SCHEMA_TABLE_NAMES) {
        assert.ok(names.has(expected), `Missing normative table: ${expected}`);
      }
      assert.equal(names.size, 16);

      // Ingest unrelated chain UTxOs and prove zero bloat
      const ingestor = new CvsBlockIngestor({
        db,
        trackedFactories: [FACTORY_POLICY],
      });
      await ingestor.applyBlock({
        slot: 100_000,
        blockHash: h32("aa"),
        height: 100,
        transactions: [
          {
            txId: h32("ab"),
            inputs: [],
            outputs: [
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: { lovelace: 50_000_000n, assets: { [`${h28("99")}.deadbeef`]: 100n } },
              },
            ],
          },
        ],
      });

      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM vaults").get() as { c: number }).c,
        0,
      );
      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM share_utxos").get() as { c: number }).c,
        0,
      );
      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cip113_custody_utxos").get() as { c: number }).c,
        0,
      );
    } finally {
      await db.close();
    }
  });

  it("indexes full CIP-113 lifecycle + opaque-body request + ProposeUpdate/CancelUpdate + FinalizeClose AND cleanly reverts all on deep rollback", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
        referenceScripts: {
          stateGuard: `${h32("80")}#0`,
          claimScript: `${h32("80")}#1`,
          adminLogic: `${h32("80")}#2`,
        },
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      // --- Block 100_000: Factory InitRegistry ---
      const txRegInit = h32("10");
      await ingestor.applyBlock({
        slot: 100_000,
        blockHash: h32("b0"),
        height: 1000,
        transactions: [
          {
            txId: txRegInit,
            inputs: [],
            outputs: [
              {
                address: scriptAddr(h28("77")),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${FACTORY_POLICY}.${TOKEN_REGISTRY_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeRegistryDatum(makeRegistryDatum(1))),
              },
            ],
          },
        ],
      });

      // --- Block 100_001: Factory UpdateTemplates ---
      const txRegUpdate = h32("11");
      await ingestor.applyBlock({
        slot: 100_001,
        blockHash: h32("b1"),
        height: 1001,
        transactions: [
          {
            txId: txRegUpdate,
            inputs: [{ transactionId: txRegInit, outputIndex: 0 }],
            outputs: [
              {
                address: scriptAddr(h28("77")),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${FACTORY_POLICY}.${TOKEN_REGISTRY_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeRegistryDatum(makeRegistryDatum(2))),
              },
            ],
          },
        ],
      });

      const regRow = db.sqlite
        .prepare("SELECT * FROM factory_registries WHERE factory_policy = ?")
        .get(FACTORY_POLICY) as { utxo_tx_id: string; approved_templates_json: string };
      assert.equal(regRow.utxo_tx_id, txRegUpdate);
      assert.equal((JSON.parse(regRow.approved_templates_json) as unknown[]).length, 2);

      // --- Block 100_002: CIP-113 Vault Genesis ---
      const txGenesis = h32("12");
      const cip113Terms = makeBaseTerms();
      const cip113CfgV1 = makeConfigDatum(VAULT_CIP113, cip113Terms);
      const cip113State0 = makeStateDatum(VAULT_CIP113, { sequence: 0n, idleAssets: 0n, economicSupply: 0n });
      const refNftHex = `${CIP67_REF_PREFIX_HEX}${SHARE_LABEL_113}`;
      const shareNftHex = `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_113}`;

      await ingestor.applyBlock({
        slot: 100_002,
        blockHash: h32("b2"),
        height: 1002,
        transactions: [
          {
            txId: txGenesis,
            inputs: [],
            redeemers: [
              {
                tag: "mint",
                policy: FACTORY_POLICY,
                data: encodeFactoryMintRedeemer({
                  kind: "RegisterVault",
                  vaultId: VAULT_CIP113,
                  templateVersion: 1n,
                  configOutput: 0,
                }),
              },
            ],
            outputs: [
              // 0: Config UTxO
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(cip113CfgV1)),
              },
              // 1: State UTxO
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(cip113State0)),
              },
              // 2: CIP-68 (100) Metadata UTxO
              {
                address: scriptAddr(MODULES_V1.metadataGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_CIP113}.${refNftHex}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeCip68MetadataDatum({
                    name: "Steer CIP-113 USDC Vault",
                    ticker: "sUSDC",
                    decimals: 6,
                    description: "Programmable USDC vault",
                    logo: "https://steer.finance/logo.png",
                    vaultId: VAULT_CIP113,
                    underlying: cip113Terms.underlying,
                    factoryPolicy: FACTORY_POLICY,
                  }),
                ),
              },
              // 3: CIP-113 Companion Custody UTxO
              {
                address: companionCustodyAddress(PL_BASE, VAULT_CIP113),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 0n },
                },
              },
            ],
            auxiliaryData: { cip25: { fallback: "cip25-v2-entry" } },
          },
        ],
      });

      // --- Block 100_003: Sync Deposit (Alice gets 10_000_000 CIP-113 shares at PLB inline stake = Alice) ---
      const txSyncDeposit = h32("13");
      const cip113State1 = makeStateDatum(VAULT_CIP113, {
        sequence: 1n,
        idleAssets: 10_000_000n,
        economicSupply: 9_950_248n,
      });

      await ingestor.applyBlock({
        slot: 100_003,
        blockHash: h32("b3"),
        height: 1003,
        transactions: [
          {
            txId: txSyncDeposit,
            inputs: [
              { transactionId: txGenesis, outputIndex: 1 },
              { transactionId: txGenesis, outputIndex: 3 },
            ],
            outputs: [
              // 0: State UTxO seq=1
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(cip113State1)),
              },
              // 1: Updated companion custody UTxO holding 10_000_000 USDC
              {
                address: companionCustodyAddress(PL_BASE, VAULT_CIP113),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 10_000_000n },
                },
              },
              // 2: Alice's CIP-113 Share UTxO at Address(Script(PL_BASE), Inline(VK(ALICE)))
              {
                address: ALICE_PLB_ADDR,
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${SHARE_POLICY_113}.${shareNftHex}`]: 9_950_248n },
                },
              },
            ],
          },
        ],
      });

      // Verify Alice's share_holders balance via inline stake credential
      const aliceHolder = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_CIP113, `vk:${ALICE_VKH}`) as { balance: string };
      assert.equal(aliceHolder.balance, "9950248");

      // --- Block 100_004: Async Branch-B SubmitRequest (Valid + Malformed Opaque-Body Request) ---
      const txSubmitReqs = h32("14");
      const reqValid: RequestDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        recovery: {
          vaultId: VAULT_CIP113,
          controller: { kind: "Key", vkh: BOB_VKH },
          refundAddress: BOB_PLB_ADDR,
          deadlinePosixMs: 1_800_000_000_000n,
        },
        economicBody: {
          configVersion: 1n,
          kind: "DepositExactGross",
          offered: 5_000_000n,
          minimumOutput: 4_000_000n,
          receiver: BOB_PLB_ADDR,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_000_000n,
          settlerFee: 500_000n,
          allowPartialFill: true,
          epochId: 1n,
        },
      };
      const reqEscrow: RequestEscrowDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: reqValid.recovery,
      };
      // Malformed economic_body (plain integer 999 instead of RequestBody Constr!)
      const malformedReqPd = pdConstr(DATUM_TAGS.RequestDatum, [
        pdBytes(CVS_MAGIC_HEX),
        pdInt(CVS_WIRE_VERSION),
        encodeRecoveryHeader({
          vaultId: VAULT_CIP113,
          controller: { kind: "Key", vkh: ALICE_VKH },
          refundAddress: ALICE_PLB_ADDR,
          deadlinePosixMs: 1_800_000_000_000n,
        }),
        pdInt(999n),
      ]);

      await ingestor.applyBlock({
        slot: 100_004,
        blockHash: h32("b4"),
        height: 1004,
        transactions: [
          {
            txId: txSubmitReqs,
            inputs: [],
            outputs: [
              // 0: Valid Branch-B RequestDatum (holds carry+settler lovelace)
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(reqValid)),
              },
              // 1: Paired RequestEscrowDatum (Tag 6) holding 5_000_000 USDC
              {
                address: requestEscrowAddress(PL_BASE, MODULES_V1.requestGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 5_000_000n },
                },
                inlineDatumCbor: cborHex(encodeRequestEscrowDatum(reqEscrow)),
              },
              // 2: Malformed opaque-body RequestDatum (must still be indexed with body_valid=false!)
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(malformedReqPd),
              },
            ],
          },
        ],
      });

      // Verify both requests indexed; valid one has body_valid=1, value_valid=1 and paired escrow; malformed has body_valid=0
      const validReqRow = db.sqlite
        .prepare("SELECT body_valid, value_valid, status FROM requests WHERE request_ref = ?")
        .get(`${txSubmitReqs}#0`) as { body_valid: number; value_valid: number; status: string };
      assert.deepEqual({ ...validReqRow }, { body_valid: 1, value_valid: 1, status: "open" });

      const badReqRow = db.sqlite
        .prepare("SELECT body_valid, value_valid, status, kind FROM requests WHERE request_ref = ?")
        .get(`${txSubmitReqs}#2`) as { body_valid: number; value_valid: number; status: string; kind: string | null };
      assert.deepEqual({ ...badReqRow }, { body_valid: 0, value_valid: 0, status: "open", kind: null });

      // --- Block 100_005: SettleBatch -> ClaimDatum (Tag 3) + ClaimEscrowDatum (Tag 7 #6.1280) + Remainder ---
      const txSettle = h32("15");
      const cip113State2 = makeStateDatum(VAULT_CIP113, {
        sequence: 2n,
        idleAssets: 12_500_000n,
        economicSupply: 12_437_810n,
      });
      const claimDatum: ClaimDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_CIP113,
        requestRef: { transactionId: txSubmitReqs, outputIndex: 0 },
        stateRef: { transactionId: txSyncDeposit, outputIndex: 0 },
        asset: { kind: "NativeAsset", policy: SHARE_POLICY_113, name: shareNftHex },
        economicQuantity: 2_487_562n,
        receiver: BOB_PLB_ADDR,
        carriedLovelace: 2_000_000n,
      };
      const claimEscrowDatum: ClaimEscrowDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        claimOutputIndex: 1,
        requestRef: { transactionId: txSubmitReqs, outputIndex: 0 },
      };
      const remainderReq: RequestDatum = {
        ...reqValid,
        economicBody: { ...reqValid.economicBody, offered: 2_500_000n, minimumOutput: 2_000_000n },
      };

      await ingestor.applyBlock({
        slot: 100_005,
        blockHash: h32("b5"),
        height: 1005,
        transactions: [
          {
            txId: txSettle,
            inputs: [
              { transactionId: txSyncDeposit, outputIndex: 0 },
              { transactionId: txSubmitReqs, outputIndex: 0 },
              { transactionId: txSubmitReqs, outputIndex: 1 },
            ],
            redeemers: [
              {
                tag: "spend",
                inputRef: `${txSubmitReqs}#0`,
                data: encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: MODULES_V1.batchLogic! }),
              },
              {
                tag: "withdraw",
                scriptHash: MODULES_V1.batchLogic!,
                data: encodeBatchLogicRedeemer({
                  magic: CVS_MAGIC_HEX,
                  wireVersion: CVS_WIRE_VERSION,
                  vaultId: VAULT_CIP113,
                  stateInputRef: { transactionId: txSyncDeposit, outputIndex: 0 },
                  stateOutput: 0,
                  entries: [
                    {
                      requestRef: { transactionId: txSubmitReqs, outputIndex: 0 },
                      outputIndex: 1,
                      remainderOutput: 3,
                      topupLovelace: 0n,
                    },
                  ],
                  settlerRewardOutput: null,
                }),
              },
            ],
            outputs: [
              // 0: State seq=2
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(cip113State2)),
              },
              // 1: ClaimDatum (Tag 3)
              {
                address: scriptAddr(MODULES_V1.claimScript!),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(encodeClaimDatum(claimDatum)),
              },
              // 2: ClaimEscrowDatum (Tag 7 #6.1280) holding Bob's newly minted shares
              {
                address: claimEscrowAddress(PL_BASE, MODULES_V1.claimScript!),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${SHARE_POLICY_113}.${shareNftHex}`]: 2_487_562n },
                },
                inlineDatumCbor: cborHex(encodeClaimEscrowDatum(claimEscrowDatum)),
              },
              // 3: Tier-2 Partial-Fill Remainder Request
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(remainderReq)),
              },
            ],
          },
        ],
      });

      // Verify parent_request_ref linked on remainder and original request settled
      const origReqStatus = (
        db.sqlite.prepare("SELECT status FROM requests WHERE request_ref = ?").get(`${txSubmitReqs}#0`) as {
          status: string;
        }
      ).status;
      assert.equal(origReqStatus, "settled");
      const remRow = db.sqlite
        .prepare("SELECT parent_request_ref FROM requests WHERE request_ref = ?")
        .get(`${txSettle}#3`) as { parent_request_ref: string | null };
      assert.equal(remRow.parent_request_ref, `${txSubmitReqs}#0`);

      // --- Block 100_006: DeliverClaims (Claim delivered, Bob receives shares!) ---
      const txDeliver = h32("16");
      await ingestor.applyBlock({
        slot: 100_006,
        blockHash: h32("b6"),
        height: 1006,
        transactions: [
          {
            txId: txDeliver,
            inputs: [
              { transactionId: txSettle, outputIndex: 1 },
              { transactionId: txSettle, outputIndex: 2 },
            ],
            outputs: [
              {
                address: BOB_PLB_ADDR,
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${SHARE_POLICY_113}.${shareNftHex}`]: 2_487_562n },
                },
              },
            ],
          },
        ],
      });

      assert.equal(
        (
          db.sqlite.prepare("SELECT status FROM claims WHERE claim_ref = ?").get(`${txSettle}#1`) as {
            status: string;
          }
        ).status,
        "delivered",
      );
      assert.equal(
        (
          db.sqlite
            .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
            .get(VAULT_CIP113, `vk:${BOB_VKH}`) as { balance: string }
        ).balance,
        "2487562",
      );

      // --- Block 100_007: ProposeUpdate (in-place UPDATE on config_version=1!) ---
      const txPropose = h32("17");
      const proposedCfg = makeConfigDatum(VAULT_CIP113, cip113Terms, {
        pendingUpdate: {
          proposedTerms: makeBaseTerms({ maxBacking: 900_000_000_000n }),
          proposedModules: MODULES_V2,
          proposedGovernance: cip113CfgV1.governance,
          executableAfter: 1_800_000_000_000n,
        },
      });
      await ingestor.applyBlock({
        slot: 100_007,
        blockHash: h32("b7"),
        height: 1007,
        transactions: [
          {
            txId: txPropose,
            inputs: [{ transactionId: txGenesis, outputIndex: 0 }],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(proposedCfg)),
              },
            ],
          },
        ],
      });
      assert.notEqual(
        (
          db.sqlite
            .prepare("SELECT pending_update_json FROM vault_configs WHERE vault_id = ? AND config_version = 1")
            .get(VAULT_CIP113) as { pending_update_json: string | null }
        ).pending_update_json,
        null,
      );

      // --- Block 100_008: CancelUpdate (in-place UPDATE clearing pending_update_json!) ---
      const txCancelUpd = h32("18");
      await ingestor.applyBlock({
        slot: 100_008,
        blockHash: h32("b8"),
        height: 1008,
        transactions: [
          {
            txId: txCancelUpd,
            inputs: [{ transactionId: txPropose, outputIndex: 0 }],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(cip113CfgV1)),
              },
            ],
          },
        ],
      });
      assert.equal(
        (
          db.sqlite
            .prepare("SELECT pending_update_json FROM vault_configs WHERE vault_id = ? AND config_version = 1")
            .get(VAULT_CIP113) as { pending_update_json: string | null }
        ).pending_update_json,
        null,
      );

      // Ingest an off-chain nav_snapshot at slot 100_008 (MUST be pruned on rollback to 100_005!)
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_CIP113,
        basisKind: "strategy_nonce_external",
        basisKey: "0",
        strategyNonce: 0n,
        asOfSlot: 100_008,
        grossAssets: 0n,
        totalLiabilities: 0n,
        netEquity: 0n,
        provenance: "pull_oracle",
      });

      // --- Block 100_009: FinalizeClose (spends CONFIG + STATE with no continuing outputs!) ---
      const txClose = h32("19");
      await ingestor.applyBlock({
        slot: 100_009,
        blockHash: h32("b9"),
        height: 1009,
        transactions: [
          {
            txId: txClose,
            inputs: [
              { transactionId: txCancelUpd, outputIndex: 0 },
              { transactionId: txSettle, outputIndex: 0 },
              { transactionId: txGenesis, outputIndex: 2 },
            ],
            outputs: [
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: { lovelace: 8_000_000n },
              },
            ],
          },
        ],
      });

      // Verify closed vault semantics via CvsClient
      const closedDetail = await client.getVault(VAULT_CIP113);
      assert.equal(closedDetail.vault.status, "closed");
      assert.equal(closedDetail.vault.closedSlot, 100_009);
      assert.equal(closedDetail.basis.stateRef, null);
      assert.equal(closedDetail.metadata?.status, "burned");

      const closedRead = await client.readVault(VAULT_CIP113, {
        include: ["maxLimits", "context"],
      });
      assert.equal(closedRead.context, null);
      assert.equal(closedRead.maxLimits?.maxDeposit, "0");
      assert.equal(closedRead.maxLimits?.maxWithdraw.asyncAvailable, false);

      // --- DEEP ROLLBACK REORG back to slot 100_005! ---
      // Must revert FinalizeClose (100_009), CancelUpdate (100_008), off-chain nav_snapshot (100_008),
      // ProposeUpdate (100_007), AND DeliverClaims (100_006)!
      const rb = await ingestor.rollbackToSlot(100_005);
      assert.ok(rb.replayedEntries > 0);
      assert.equal(rb.prunedNavSnapshots, 1);
      assert.equal(rb.deletedCursors, 4);

      // Vault must be REOPENED with active metadata and live stateRef!
      const reopened = await client.getVault(VAULT_CIP113);
      assert.equal(reopened.vault.status, "active");
      assert.equal(reopened.vault.closedSlot, null);
      assert.equal(reopened.basis.slot, 100_005);
      assert.equal(reopened.basis.stateRef, `${txSettle}#0`);
      assert.equal(reopened.metadata?.status, "active");

      // Config UTxO reverted back to genesis UTxO (before ProposeUpdate & CancelUpdate)
      assert.equal(reopened.config.utxoRef, `${txGenesis}#0`);
      assert.equal(reopened.config.pendingUpdate, null);

      // Claim reverted back to unclaimed & paired claim_escrow back to unspent!
      const claimsPage = await client.listClaims(VAULT_CIP113, { status: "unclaimed" });
      assert.equal(claimsPage.items.length, 1);
      assert.equal(claimsPage.items[0]!.claimRef, `${txSettle}#1`);
      assert.equal(claimsPage.items[0]!.cip113EscrowUtxo?.status, "unspent");
      assert.equal(claimsPage.items[0]!.cip113EscrowUtxo?.utxoRef, `${txSettle}#2`);

      // Verify iterateOpenClaims async generator
      const openClaims = [];
      for await (const c of client.iterateOpenClaims(VAULT_CIP113, { pageLimit: 1 })) {
        openClaims.push(c);
      }
      assert.equal(openClaims.length, 1);

      // Bob's share balance reverted back to 0 (row deleted)
      const bobAfterRb = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_CIP113, `vk:${BOB_VKH}`);
      assert.equal(bobAfterRb, undefined);

      // Post-reorg nav_snapshot pruned!
      const navCount = (
        db.sqlite.prepare("SELECT COUNT(*) AS c FROM nav_snapshots").get() as { c: number }
      ).c;
      assert.equal(navCount, 0);

      // Requests endpoint includes paired cip113EscrowUtxo AND malformed opaque-body request!
      const allReqs = await client.listRequests(VAULT_CIP113);
      assert.equal(allReqs.items.length, 3);
      const settledReq = allReqs.items.find((r) => r.requestRef === `${txSubmitReqs}#0`)!;
      assert.equal(settledReq.status, "settled");
      assert.equal(settledReq.cip113EscrowUtxo?.utxoRef, `${txSubmitReqs}#1`);
      const badReq = allReqs.items.find((r) => r.requestRef === `${txSubmitReqs}#2`)!;
      assert.equal(badReq.bodyValid, false);
      assert.equal(badReq.valueValid, false);
      assert.equal(badReq.body, null);
      assert.equal(badReq.recovery.vaultId, VAULT_CIP113);

      // Verify iterateOpenRequests cursor pagination (pageLimit=1 across 2 open requests)
      const openReqs = [];
      for await (const r of client.iterateOpenRequests(VAULT_CIP113, { pageLimit: 1 })) {
        openReqs.push(r);
      }
      assert.equal(openReqs.length, 2);

      // Verify CancelRequest & ExpiryRefund transitions + rollback
      const txRecover = h32("1a");
      await ingestor.applyBlock({
        slot: 100_006,
        blockHash: h32("bb"),
        height: 1006,
        transactions: [
          {
            txId: txRecover,
            inputs: [
              { transactionId: txSubmitReqs, outputIndex: 2 },
              { transactionId: txSettle, outputIndex: 3 },
            ],
            redeemers: [
              {
                tag: "spend",
                inputRef: `${txSubmitReqs}#2`,
                data: encodeGuardRedeemer({ kind: "CancelRequest", refundOutput: 0 }),
              },
              {
                tag: "spend",
                inputRef: `${txSettle}#3`,
                data: encodeGuardRedeemer({ kind: "ExpiryRefund", refundOutput: 1 }),
              },
            ],
            outputs: [
              { address: ALICE_PLB_ADDR, value: { lovelace: 2_000_000n } },
              { address: BOB_PLB_ADDR, value: { lovelace: 2_500_000n } },
            ],
          },
        ],
      });
      const cancelledList = await client.listRequests(VAULT_CIP113, { status: "cancelled" });
      assert.equal(cancelledList.items.length, 1);
      assert.equal(cancelledList.items[0]!.requestRef, `${txSubmitReqs}#2`);
      const expiredList = await client.listRequests(VAULT_CIP113, { status: "expired_refunded" });
      assert.equal(expiredList.items.length, 1);
      assert.equal(expiredList.items[0]!.requestRef, `${txSettle}#3`);
    } finally {
      await db.close();
    }
  });

  it("passes ALL 10 CvsClient endpoints, verifiedSyncQuote (DirectCustody + Mode 2 dynamic NAV), 409 BASIS_MISMATCH retry, 400 CIP-113 owner validation, 503 laggy ready, pagination & /discover", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
        trackedVaults: [VAULT_DIRECT, VAULT_MANAGED, VAULT_CIP113],
        maxReadyLagSlots: 10,
      });
      const router = createIndexerRouter(ingestor, { serverVersion: "0.1.0-test" });
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 200_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      // 1) DirectCustody CIP-68 ADA vault
      const directTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
        accountingProfile: { kind: "DirectCustody" },
        fees: {
          entryBps: 50n,
          exitBps: 100n,
          managementBps: 200n,
          performanceBps: 1000n,
          feeRecipient: FEE_ADDR,
        },
      });
      const directCfg = makeConfigDatum(VAULT_DIRECT, directTerms);
      const directState = makeStateDatum(VAULT_DIRECT, {
        sequence: 5n,
        idleAssets: 100_000_000n,
        economicSupply: 95_000_000n,
        fees: {
          owedFees: 100_000n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 100_000_001n,
          hwmDen: 95_000_001n,
        },
      });

      // 2) ManagedVault Mode 2 (pull_oracle) with strategyNonce = 7
      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
        fees: {
          entryBps: 25n,
          exitBps: 50n,
          managementBps: 100n,
          performanceBps: 1000n,
          feeRecipient: FEE_ADDR,
        },
      });
      const managedCfg = makeConfigDatum(VAULT_MANAGED, managedTerms);
      const managedState1 = makeStateDatum(VAULT_MANAGED, {
        sequence: 42n,
        idleAssets: 1_200_000_000n,
        economicSupply: 9_900_000_000n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 10_000_000_001n,
          hwmDen: 9_900_000_001n,
        },
        managed: {
          strategyNonce: 7n,
          deployedValue: 8_800_000_000n,
          liabilities: 0n,
          navAnchorNum: 10_000_000_001n,
          navAnchorDen: 9_900_000_001n,
          positionSlots: [
            {
              slotId: SLOT_ID_1,
              adapterHash: ADAPTER_HASH,
              deployedPrincipal: 8_500_000_000n,
              deadlinePosixMs: null,
            },
          ],
        },
      });

      // 3) CIP-113 Programmable Vault (for CIP-113 owner validation + /discover tests)
      const cip113Terms = makeBaseTerms();
      const cip113Cfg = makeConfigDatum(VAULT_CIP113, cip113Terms);
      const cip113State = makeStateDatum(VAULT_CIP113, {
        sequence: 1n,
        idleAssets: 50_000_000n,
        economicSupply: 50_000_000n,
      });

      const txSeed = h32("30");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("c0"),
        height: 2000,
        transactions: [
          {
            txId: txSeed,
            inputs: [],
            outputs: [
              // DirectCustody Config + State + Metadata + Alice shares
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(directCfg)),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: { lovelace: 103_000_000n, assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n } },
                inlineDatumCbor: cborHex(encodeStateDatum(directState)),
              },
              {
                address: scriptAddr(MODULES_V1.metadataGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_DIRECT}.${CIP67_REF_PREFIX_HEX}${SHARE_LABEL_DIRECT}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeCip68MetadataDatum({
                    name: "Direct ADA Vault",
                    ticker: "dADA",
                    decimals: 6,
                    description: "Direct custody ADA",
                    logo: "https://steer.finance/ada.png",
                    vaultId: VAULT_DIRECT,
                    underlying: { kind: "Ada" },
                    factoryPolicy: FACTORY_POLICY,
                  }),
                ),
              },
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_DIRECT}.${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_DIRECT}`]: 40_000_000n },
                },
              },
              // ManagedVault Config + State + PositionSlotDatum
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
                value: { lovelace: 1_203_000_000n, assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n } },
                inlineDatumCbor: cborHex(encodeStateDatum(managedState1)),
              },
              {
                address: scriptAddr(ADAPTER_HASH),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_1,
                    adapterHash: ADAPTER_HASH,
                    adapterState: pdInt(123n),
                  }),
                ),
              },
              // CIP-113 Vault Config + State + Alice PLB share UTxO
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
                value: { lovelace: 3_000_000n, assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n } },
                inlineDatumCbor: cborHex(encodeStateDatum(cip113State)),
              },
              {
                address: ALICE_PLB_ADDR,
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${SHARE_POLICY_113}.${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_113}`]: 25_000_000n },
                },
              },
            ],
          },
        ],
      });

      // Ingest Mode 2 pull_oracle raw external-only claim for VAULT_MANAGED (nonce=7):
      // External deployed gross=8_800_000_000, liabilities=0, external net=8_800_000_000
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "7",
        strategyNonce: 7n,
        asOfSlot: slot0,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        grossAssets: 8_800_000_000n,
        totalLiabilities: 0n,
        netEquity: 8_800_000_000n,
        provenance: "pull_oracle",
        positions: [
          {
            slotId: SLOT_ID_1,
            adapterHash: ADAPTER_HASH,
            deployedPrincipal: 8_500_000_000n,
            markedValue: 8_800_000_000n,
            deadlinePosixMs: null,
          },
        ],
        envelopeCbor: "deadbeef",
      });

      // --- 1. GET /v1/health/live ---
      assert.deepEqual(await client.healthLive(), { status: "ok" });

      // --- 2. GET /v1/health/ready (200 synced, then 503 when lag > maxReadyLagSlots) ---
      const readyOk = await client.healthReady();
      assert.equal(readyOk.status, "ok");
      assert.equal(readyOk.lagSlots, 0);

      ingestor.setChainTip({ slot: slot0 + 25, blockHash: h32("ff"), height: 2025 });
      await assert.rejects(
        () => client.healthReady(),
        (err: unknown) => err instanceof CvsHttpError && err.status === 503,
      );
      // Restore tip sync
      ingestor.setChainTip({ slot: slot0, blockHash: h32("c0"), height: 2000 });

      // --- 3. GET /v1/status ---
      const status = await client.getStatus();
      assert.equal(status.wireVersion, "CVS-WIRE-3");
      assert.equal(status.serverVersion, "0.1.0-test");
      assert.equal(status.activeVaults, 3);
      assert.equal(status.indexedTip.lagSlots, 0);

      // --- 4. GET /v1/vaults (filters + cursor pagination limit=2) ---
      const page1 = await client.listVaults({ status: "active", limit: 2 });
      assert.equal(page1.items.length, 2);
      assert.notEqual(page1.nextCursor, null);
      const page2 = await client.listVaults({ status: "active", limit: 2, cursor: page1.nextCursor! });
      assert.equal(page2.items.length, 1);
      assert.equal(page2.nextCursor, null);

      const managedOnly = await client.listVaults({ profile: "managed_vault", underlying: "ada" });
      assert.equal(managedOnly.items.length, 1);
      assert.equal(managedOnly.items[0]!.vaultId, VAULT_MANAGED);

      // --- 5. GET /v1/vaults/{vaultId} & 404 ---
      const detail = await client.getVault(VAULT_DIRECT);
      assert.equal(detail.vault.vaultId, VAULT_DIRECT);
      assert.equal(detail.basis.strategyNonce, "0");
      assert.equal(detail.metadata?.ticker, "dADA");
      await assert.rejects(
        () => client.getVault(h28("99")),
        (err: unknown) => err instanceof CvsHttpError && err.status === 404,
      );

      // --- 6a. verifiedSyncQuote on DirectCustody (all 4 ops!) ---
      const quoteTimeMs = Number(slot0Ms + 60_000n);
      for (const op of ["previewDeposit", "previewMint", "previewWithdraw", "previewRedeem"] as const) {
        const verified = await client.verifiedSyncQuote(VAULT_DIRECT, op, 1_000_000n, {
          asOfPosixMs: quoteTimeMs,
        });
        assert.equal(verified.quote.op, op);
        assert.ok(BigInt(verified.quote.shares) > 0n);
      }

      // --- 6b. Mode 2 ManagedVault Dynamic NAV Composition (`live_idle + claim.net_equity`) ---
      // Advance VAULT_MANAGED on-chain idle from 1_200_000_000 -> 1_500_000_000 (SAME strategyNonce=7!)
      // WITHOUT re-ingesting the pull-oracle snapshot!
      const txManagedIdleBump = h32("31");
      const managedState2 = makeStateDatum(VAULT_MANAGED, {
        ...managedState1,
        sequence: 43n,
        idleAssets: 1_500_000_000n,
        economicSupply: 10_197_000_000n,
      });
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("c1"),
        height: 2001,
        transactions: [
          {
            txId: txManagedIdleBump,
            inputs: [{ transactionId: txSeed, outputIndex: 5 }],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: { lovelace: 1_503_000_000n, assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n } },
                inlineDatumCbor: cborHex(encodeStateDatum(managedState2)),
              },
            ],
          },
        ],
      });

      // GET /v1/vaults/{VAULT_MANAGED}/nav must dynamically compose 1_500_000_000 + 8_800_000_000 = 10_300_000_000!
      const navReport = await client.getNav(VAULT_MANAGED);
      assert.equal(navReport.provenance, "pull_oracle");
      assert.equal(navReport.totals.idleAssets, "1500000000");
      assert.equal(navReport.totals.deployedValue, "8800000000");
      assert.equal(navReport.totals.grossAssets, "10300000000");
      assert.equal(navReport.totals.netEquity, "10300000000");
      assert.equal(navReport.positions.length, 1);
      assert.equal(navReport.positions[0]!.markedValue, "8800000000");

      // verifiedSyncQuote on Mode 2 ManagedVault MUST pass full local cross-verification!
      const managedQuote = await client.verifiedSyncQuote(
        VAULT_MANAGED,
        "previewDeposit",
        10_000_000n,
        { asOfPosixMs: Number(slot0Ms + 10_000n) },
      );
      assert.equal(managedQuote.response.nav?.totals.netEquity, "10300000000");
      assert.ok(BigInt(managedQuote.quote.shares) > 0n);

      // --- 6c. 409 BASIS_MISMATCH fail-closed + opt-in pinned-key retry ---
      await assert.rejects(
        () =>
          client.readVault(VAULT_MANAGED, {
            expectedBasis: { sequence: "42", strategyNonce: "7" },
            include: ["nav"],
          }),
        (err: unknown) =>
          err instanceof CvsBasisMismatchError &&
          err.status === 409 &&
          err.currentBasis.sequence === "43",
      );

      const retried = await client.readVault(
        VAULT_MANAGED,
        {
          expectedBasis: { sequence: "42", strategyNonce: "7" },
          include: ["nav", "maxLimits"],
        },
        { retryOnBasisMismatch: true },
      );
      assert.equal(retried.basis.sequence, "43");
      assert.ok(BigInt(retried.maxLimits!.maxWithdraw.byNav) > BigInt(retried.maxLimits!.maxWithdraw.byIdleLiquidity));
      assert.equal(retried.maxLimits!.maxWithdraw.effectiveSync, retried.maxLimits!.maxWithdraw.byIdleLiquidity);
      assert.equal(retried.maxLimits!.maxWithdraw.asyncAvailable, true);

      // --- 6d. CIP-113 exact owner address mapping (400 on non-PLB / Enterprise PLB, 200 on PLB Base & vk:<56>) ---
      const aliceEntBech32 = encodeAddressBech32(0, ALICE_ENTERPRISE_ADDR);
      const entPlbBech32 = encodeAddressBech32(0, ENTERPRISE_PLB_ADDR);
      const alicePlbBech32 = encodeAddressBech32(0, ALICE_PLB_ADDR);

      await assert.rejects(
        () => client.readVault(VAULT_CIP113, { include: ["ownership"], owner: aliceEntBech32 }),
        (err: unknown) => err instanceof CvsHttpError && err.status === 400,
      );
      await assert.rejects(
        () => client.readVault(VAULT_CIP113, { include: ["ownership"], owner: entPlbBech32 }),
        (err: unknown) => err instanceof CvsHttpError && err.status === 400,
      );

      const ownByPlb = await client.readVault(VAULT_CIP113, {
        include: ["ownership"],
        owner: alicePlbBech32,
      });
      assert.equal(ownByPlb.ownership?.holderCredential, `vk:${ALICE_VKH}`);
      assert.equal(ownByPlb.ownership?.balance, "25000000");

      const ownByCred = await client.readVault(VAULT_CIP113, {
        include: ["ownership"],
        owner: `vk:${ALICE_VKH}`,
      });
      assert.equal(ownByCred.ownership?.balance, "25000000");

      // --- 10. GET /v1/discover?share={policy}.{assetName} (CIP-68 333, CIP-68 100 ref NFT, CIP-113 share) ---
      const discDirect333 = await client.discoverByShare(
        VAULT_DIRECT,
        `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_DIRECT}`,
      );
      assert.equal(discDirect333.vaultId, VAULT_DIRECT);
      assert.equal(discDirect333.shareProfile, "cip68_default");

      const discDirect100 = await client.discoverByShare(
        VAULT_DIRECT,
        `${CIP67_REF_PREFIX_HEX}${SHARE_LABEL_DIRECT}`,
      );
      assert.equal(discDirect100.vaultId, VAULT_DIRECT);

      const discCip113 = await client.discoverByShare(
        SHARE_POLICY_113,
        `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_113}`,
      );
      assert.equal(discCip113.vaultId, VAULT_CIP113);
      assert.equal(discCip113.shareProfile, "cip113_programmable");

      await assert.rejects(
        () => client.discoverByShare(h28("99"), "deadbeef"),
        (err: unknown) => err instanceof CvsHttpError && err.status === 404,
      );
    } finally {
      await db.close();
    }
  });

  it("supports ExecuteUpdate historical guard retention, exponential intersection locators, checkpoint pruning, and Ogmios ChainSync rollForward/rollBackward", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedVaults: [VAULT_DIRECT],
        rollbackWindowDepth: 10,
      });
      const ogmios = new OgmiosChainSyncAdapter(ingestor, { pruneIntervalBlocks: 0 });

      const terms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
      });
      const cfgV1 = makeConfigDatum(VAULT_DIRECT, terms, { configVersion: 1n, modules: MODULES_V1 });
      const cfgV2 = makeConfigDatum(VAULT_DIRECT, terms, { configVersion: 2n, modules: MODULES_V2 });
      const stV1 = makeStateDatum(VAULT_DIRECT, { configVersion: 1n, sequence: 0n });
      const stV2 = makeStateDatum(VAULT_DIRECT, { configVersion: 2n, sequence: 1n });

      // Feed blocks via Ogmios JSON-RPC RollForward
      const fiReq = await ogmios.buildFindIntersectionRequest(1);
      assert.equal(fiReq.method, "findIntersection");

      const tx1 = h32("a1");
      const out1 = await ogmios.handleJsonRpcResponse({
        jsonrpc: "2.0",
        id: 2,
        result: {
          direction: "forward",
          tip: { slot: 300_000, id: h32("d0"), height: 1 },
          block: {
            slot: 300_000,
            id: h32("d0"),
            height: 1,
            transactions: [
              {
                id: tx1,
                inputs: [],
                outputs: [
                  {
                    address: encodeAddressBech32(0, scriptAddr(MODULES_V1.configGuard)),
                    value: {
                      ada: { lovelace: 3_000_000 },
                      [VAULT_DIRECT]: { [TOKEN_CONFIG_HEX]: 1 },
                      [FACTORY_POLICY]: { [VAULT_DIRECT]: 1 },
                    },
                    datum: cborHex(encodeConfigDatum(cfgV1)),
                  },
                  {
                    address: encodeAddressBech32(0, scriptAddr(MODULES_V1.stateGuard)),
                    value: { ada: { lovelace: 3_000_000 }, [VAULT_DIRECT]: { [TOKEN_STATE_HEX]: 1 } },
                    datum: cborHex(encodeStateDatum(stV1)),
                  },
                ],
              },
            ],
          },
        },
      });
      assert.equal(out1.action, "rollForward");

      // ExecuteUpdate rotating stateGuard & requestGuard (MODULES_V1 -> MODULES_V2)
      const tx2 = h32("a2");
      await ogmios.handleJsonRpcResponse({
        jsonrpc: "2.0",
        id: 3,
        result: {
          direction: "forward",
          tip: { slot: 300_001, id: h32("d1"), height: 2 },
          block: {
            slot: 300_001,
            id: h32("d1"),
            height: 2,
            transactions: [
              {
                id: tx2,
                inputs: [
                  { transaction: { id: tx1 }, index: 0 },
                  { transaction: { id: tx1 }, index: 1 },
                ],
                outputs: [
                  {
                    address: encodeAddressBech32(0, scriptAddr(MODULES_V2.configGuard)),
                    value: {
                      ada: { lovelace: 3_000_000 },
                      [VAULT_DIRECT]: { [TOKEN_CONFIG_HEX]: 1 },
                      [FACTORY_POLICY]: { [VAULT_DIRECT]: 1 },
                    },
                    datum: cborHex(encodeConfigDatum(cfgV2)),
                  },
                  {
                    address: encodeAddressBech32(0, scriptAddr(MODULES_V2.stateGuard)),
                    value: { ada: { lovelace: 3_000_000 }, [VAULT_DIRECT]: { [TOKEN_STATE_HEX]: 1 } },
                    datum: cborHex(encodeStateDatum(stV2)),
                  },
                ],
              },
            ],
          },
        },
      });

      // Historical guards MUST retain BOTH v1 and v2 stateGuard & requestGuard!
      const guards = ingestor.getHistoricalGuards();
      assert.ok(guards.stateGuards.has(MODULES_V1.stateGuard));
      assert.ok(guards.stateGuards.has(MODULES_V2.stateGuard));
      assert.ok(guards.requestGuards.has(MODULES_V1.requestGuard));
      assert.ok(guards.requestGuards.has(MODULES_V2.requestGuard));

      // Ogmios RollBackward to slot 300_000 reverts ExecuteUpdate AND rebuilds historicalGuards!
      const back = await ogmios.handleJsonRpcResponse({
        jsonrpc: "2.0",
        id: 4,
        result: {
          direction: "backward",
          tip: { slot: 300_000, id: h32("d0"), height: 1 },
          point: { slot: 300_000, id: h32("d0") },
        },
      });
      assert.equal(back.action, "rollBackward");
      const guardsAfterRb = ingestor.getHistoricalGuards();
      assert.ok(guardsAfterRb.stateGuards.has(MODULES_V1.stateGuard));
      assert.equal(guardsAfterRb.stateGuards.has(MODULES_V2.stateGuard), false);

      // Advance 20 empty blocks and test exponential intersection locators + checkpoint pruning (k=10)
      for (let i = 1; i <= 20; i++) {
        const blk: ChainBlock = {
          slot: 300_000 + i,
          blockHash: h32(i.toString(16).padStart(2, "0")),
          height: 1 + i,
          transactions: [],
        };
        await ingestor.applyBlock(blk);
      }
      const locators = await db.getExponentialIntersectionLocators(10);
      assert.ok(locators.length >= 5);
      assert.equal(locators[0]!.slot, 300_020);

      const pruned = await db.pruneFinalizedCheckpoints(10);
      assert.equal(pruned.checkpointSlot, 300_010);
      assert.ok(pruned.prunedLogEntries > 0);
      assert.equal(await db.getFinalizedCheckpointSlot(), 300_010);
    } finally {
      await db.close();
    }
  });

  it("enforces Closing(_, false) exit-fee waiver across verifiedSyncQuote + all 6 quote ops + share_utxos debit/credit & rollback", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedVaults: [VAULT_DIRECT],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 400_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);
      const terms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
        accountingProfile: { kind: "DirectCustody" },
        fees: {
          entryBps: 50n,
          exitBps: 250n, // 2.5% normal exit fee — MUST be waived to 0 on Closing(_, false)!
          managementBps: 0n,
          performanceBps: 0n,
          feeRecipient: FEE_ADDR,
        },
      });
      const cfg = makeConfigDatum(VAULT_DIRECT, terms);
      const closingState = makeStateDatum(VAULT_DIRECT, {
        sequence: 10n,
        idleAssets: 100_000_000n,
        economicSupply: 100_000_000n,
        health: { kind: "Closing", closeAfter: slot0Ms + 86_400_000n, insolvent: false },
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
      });

      const shareAssetKey = `${VAULT_DIRECT}.${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_DIRECT}`;
      const txInit = h32("50");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("e0"),
        height: 4000,
        transactions: [
          {
            txId: txInit,
            inputs: [],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(cfg)),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: { lovelace: 103_000_000n, assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n } },
                inlineDatumCbor: cborHex(encodeStateDatum(closingState)),
              },
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: { lovelace: 2_000_000n, assets: { [shareAssetKey]: 100_000_000n } },
              },
            ],
          },
        ],
      });

      // Verify Closing(_, false) exit-fee waiver via CvsClient.verifiedSyncQuote
      const redeemVerified = await client.verifiedSyncQuote(
        VAULT_DIRECT,
        "previewRedeem",
        10_000_000n,
        { asOfPosixMs: Number(slot0Ms + 1000n) },
      );
      assert.equal(redeemVerified.quote.fee, "0");
      assert.equal(redeemVerified.quote.net, redeemVerified.quote.gross);

      const withdrawVerified = await client.verifiedSyncQuote(
        VAULT_DIRECT,
        "previewWithdraw",
        10_000_000n,
        { asOfPosixMs: Number(slot0Ms + 1000n) },
      );
      assert.equal(withdrawVerified.quote.fee, "0");
      assert.equal(withdrawVerified.quote.gross, "10000000");

      // All 6 quote ops in one atomic POST /read
      const allSix = await client.readVault(VAULT_DIRECT, {
        asOfPosixMs: Number(slot0Ms + 1000n),
        quotes: [
          { op: "convertToShares", amount: "1000000" },
          { op: "convertToAssets", amount: "1000000" },
          { op: "previewDeposit", amount: "1000000" },
          { op: "previewMint", amount: "1000000" },
          { op: "previewWithdraw", amount: "1000000" },
          { op: "previewRedeem", amount: "1000000" },
        ],
      });
      assert.equal(allSix.quotes?.length, 6);
      assert.equal(allSix.quotes![0]!.shares, "1000000");
      assert.equal(allSix.quotes![1]!.assets, "1000000");

      // Transfer 40M shares from Alice -> Bob via spend of share_utxos + rollback verification
      const txXfer = h32("51");
      const bobEntAddr: Address = {
        paymentCredential: { type: "VerificationKey", hash: BOB_VKH },
        stakeCredential: null,
      };
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("e1"),
        height: 4001,
        transactions: [
          {
            txId: txXfer,
            inputs: [{ transactionId: txInit, outputIndex: 2 }],
            outputs: [
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: { lovelace: 2_000_000n, assets: { [shareAssetKey]: 60_000_000n } },
              },
              {
                address: bobEntAddr,
                value: { lovelace: 2_000_000n, assets: { [shareAssetKey]: 40_000_000n } },
              },
            ],
          },
        ],
      });

      const aliceAfter = await client.readVault(VAULT_DIRECT, {
        include: ["ownership"],
        owner: encodeAddressBech32(0, ALICE_ENTERPRISE_ADDR),
      });
      assert.equal(aliceAfter.ownership?.balance, "60000000");
      const bobAfter = await client.readVault(VAULT_DIRECT, {
        include: ["ownership"],
        owner: encodeAddressBech32(0, bobEntAddr),
      });
      assert.equal(bobAfter.ownership?.balance, "40000000");

      // Rollback transfer -> Alice restored to 100M, Bob restored to 0!
      await ingestor.rollbackToSlot(slot0);
      const aliceRestored = await client.readVault(VAULT_DIRECT, {
        include: ["ownership"],
        owner: `vk:${ALICE_VKH}`,
      });
      assert.equal(aliceRestored.ownership?.balance, "100000000");
      const bobRestored = await client.readVault(VAULT_DIRECT, {
        include: ["ownership"],
        owner: `vk:${BOB_VKH}`,
      });
      assert.equal(bobRestored.ownership?.balance, "0");
    } finally {
      await db.close();
    }
  });
});

// ----------------------------------------------------------------------------
// Adversarial Regression Suite (Track A & Track B Critical + High Hardening)
// ----------------------------------------------------------------------------

describe("@cvs/indexer — Adversarial Regression Suite (C1-C6, H1-H11, M8-M12)", () => {
  it("C1: ignores Phase-2 failed txs (Ogmios spends='collaterals' AND raw Conway CBOR isValid=false) while applying collateral spend & collateralReturn at outputs.length", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const ogmios = new OgmiosChainSyncAdapter(ingestor, { pruneIntervalBlocks: 0 });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const directTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
        accountingProfile: { kind: "DirectCustody" },
      });
      const cfg = makeConfigDatum(VAULT_DIRECT, directTerms);
      const state0 = makeStateDatum(VAULT_DIRECT, {
        sequence: 0n,
        idleAssets: 10_000_000n,
        economicSupply: 50_000_000n,
      });
      const shareNameHex = `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_DIRECT}`;
      const shareAssetKey = `${VAULT_DIRECT}.${shareNameHex}`;
      const bobEntAddr: Address = {
        paymentCredential: { type: "VerificationKey", hash: BOB_VKH },
        stakeCredential: null,
      };

      const txSeed = h32("c1");
      await ingestor.applyBlock({
        slot: 500_000,
        blockHash: h32("c0"),
        height: 5000,
        transactions: [
          {
            txId: txSeed,
            inputs: [],
            outputs: [
              // 0: Config UTxO
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(cfg)),
              },
              // 1: State UTxO
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 13_000_000n,
                  assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(state0)),
              },
              // 2: Alice's share UTxO (used as collateral in Ogmios failed tx)
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: {
                  lovelace: 5_000_000n,
                  assets: { [shareAssetKey]: 50_000_000n },
                },
              },
            ],
          },
        ],
      });

      // Part 1: Ogmios Phase-2 failed tx (`spends: "collaterals"`)
      // Attempts forged FinalizeClose (spends config+state), forged StateDatum, forged Bob shares,
      // and forged mint — MUST be ignored while spending collateral txSeed#2 and creating collateralReturn at index 2 (= outputs.length).
      const txOgmiosFail = h32("c2");
      const forgedState = makeStateDatum(VAULT_DIRECT, {
        sequence: 99n,
        idleAssets: 999_000_000n,
        economicSupply: 999_000_000n,
      });

      const ogmiosOutcome = await ogmios.processNextBlockResult({
        direction: "forward",
        tip: { slot: 500_001, id: h32("c3"), height: 5001 },
        block: {
          slot: 500_001,
          id: h32("c3"),
          height: 5001,
          transactions: [
            {
              id: txOgmiosFail,
              spends: "collaterals",
              inputs: [
                { transaction: { id: txSeed }, index: 0 },
                { transaction: { id: txSeed }, index: 1 },
              ],
              collaterals: [{ transaction: { id: txSeed }, index: 2 }],
              outputs: [
                {
                  address: encodeAddressBech32(0, scriptAddr(MODULES_V1.stateGuard)),
                  value: {
                    ada: { lovelace: 999_000_000 },
                    [VAULT_DIRECT]: { [TOKEN_STATE_HEX]: 1 },
                  },
                  datum: cborHex(encodeStateDatum(forgedState)),
                },
                {
                  address: encodeAddressBech32(0, bobEntAddr),
                  value: {
                    ada: { lovelace: 2_000_000 },
                    [VAULT_DIRECT]: { [shareNameHex]: 888_000_000 },
                  },
                },
              ],
              collateralReturn: {
                address: encodeAddressBech32(0, ALICE_ENTERPRISE_ADDR),
                value: {
                  ada: { lovelace: 4_500_000 },
                  [VAULT_DIRECT]: { [shareNameHex]: 30_000_000 },
                },
              },
              mint: {
                [VAULT_DIRECT]: { [TOKEN_CONFIG_HEX]: -1, [TOKEN_STATE_HEX]: -1 },
              },
            },
          ],
        },
      });
      assert.equal(ogmiosOutcome.action, "rollForward");

      // Vault must still be active at sequence=0 (neither forged FinalizeClose nor forged StateDatum applied!)
      const afterOgmiosFail = await client.getVault(VAULT_DIRECT);
      assert.equal(afterOgmiosFail.vault.status, "active");
      assert.equal(afterOgmiosFail.state.sequence, "0");
      assert.equal(afterOgmiosFail.state.idleAssets, "10000000");

      // Bob received 0 shares; Alice's collateral spent and collateralReturn indexed at outputIndex = 2 (= outputs.length)
      const bobAfterOgmios = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${BOB_VKH}`);
      assert.equal(bobAfterOgmios, undefined);

      const aliceAfterOgmios = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${ALICE_VKH}`) as { balance: string };
      assert.equal(aliceAfterOgmios.balance, "30000000");

      const collRetRow = db.sqlite
        .prepare("SELECT utxo_ref, quantity, spent_slot FROM share_utxos WHERE utxo_ref = ? AND vault_id = ?")
        .get(`${txOgmiosFail}#2`, VAULT_DIRECT) as
        | { utxo_ref: string; quantity: string; spent_slot: number | null }
        | undefined;
      assert.deepEqual(
        collRetRow ? { ...collRetRow } : undefined,
        { utxo_ref: `${txOgmiosFail}#2`, quantity: "30000000", spent_slot: null },
      );
      const spentCollRow = db.sqlite
        .prepare("SELECT spent_slot FROM share_utxos WHERE utxo_ref = ? AND vault_id = ?")
        .get(`${txSeed}#2`, VAULT_DIRECT) as { spent_slot: number | null };
      assert.equal(spentCollRow.spent_slot, 500_001);

      // Part 2: Raw Conway CBOR tx with `isValid: false` (encoded via @cvs/tx)
      // Attempts forged FinalizeClose (spends config+state) + 2 forged outputs while consuming
      // collateral `${txOgmiosFail}#2` and returning 15_000_000 shares via collateralReturn (at index 2 = outputs.length).
      const encodedFail = encodeConwayTransaction({
        isValid: false,
        body: {
          networkId: 0,
          inputs: [
            { transactionId: txSeed, outputIndex: 0 },
            { transactionId: txSeed, outputIndex: 1 },
          ],
          outputs: [
            {
              address: scriptAddr(MODULES_V1.stateGuard),
              value: {
                lovelace: 777_000_000n,
                assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n },
              },
              datum: encodeStateDatum(forgedState),
            },
            {
              address: bobEntAddr,
              value: {
                lovelace: 2_000_000n,
                assets: { [shareAssetKey]: 777_000_000n },
              },
            },
          ],
          feeLovelace: 200_000n,
          mints: [
            {
              policy: VAULT_DIRECT,
              tokens: { [TOKEN_CONFIG_HEX]: -1n, [TOKEN_STATE_HEX]: -1n },
            },
          ],
          collateralInputs: [{ transactionId: txOgmiosFail, outputIndex: 2 }],
          collateralReturn: {
            address: ALICE_ENTERPRISE_ADDR,
            value: {
              lovelace: 4_000_000n,
              assets: { [shareAssetKey]: 15_000_000n },
            },
          },
          totalCollateral: 500_000n,
        },
        witnessSet: {
          redeemers: [
            {
              tag: "spend",
              index: 0,
              data: encodeGuardRedeemer({ kind: "CancelRequest", refundOutput: 0 }),
            },
          ],
        },
      });

      await ingestor.applyBlock({
        slot: 500_002,
        blockHash: h32("c4"),
        height: 5002,
        transactions: [
          {
            txId: encodedFail.txBodyHash,
            inputs: [],
            outputs: [],
            rawTxCborHex: encodedFail.txHex,
          },
        ],
      });

      // Vault must STILL be active at seq=0, Bob still 0 shares, Alice now has 15_000_000 at `${txBodyHash}#2`!
      const afterCborFail = await client.getVault(VAULT_DIRECT);
      assert.equal(afterCborFail.vault.status, "active");
      assert.equal(afterCborFail.state.sequence, "0");
      assert.equal(afterCborFail.state.idleAssets, "10000000");

      const bobAfterCbor = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${BOB_VKH}`);
      assert.equal(bobAfterCbor, undefined);

      const aliceAfterCbor = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${ALICE_VKH}`) as { balance: string };
      assert.equal(aliceAfterCbor.balance, "15000000");

      const cborCollRet = db.sqlite
        .prepare("SELECT utxo_ref, quantity, spent_slot FROM share_utxos WHERE utxo_ref = ? AND vault_id = ?")
        .get(`${encodedFail.txBodyHash}#2`, VAULT_DIRECT) as
        | { utxo_ref: string; quantity: string; spent_slot: number | null }
        | undefined;
      assert.deepEqual(
        cborCollRet ? { ...cborCollRet } : undefined,
        { utxo_ref: `${encodedFail.txBodyHash}#2`, quantity: "15000000", spent_slot: null },
      );

      // Rollback cleanly reverts the CBOR collateral spend & return
      await ingestor.rollbackToSlot(500_001);
      const aliceRestored = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${ALICE_VKH}`) as { balance: string };
      assert.equal(aliceRestored.balance, "30000000");
    } finally {
      await db.close();
    }
  });

  it("C2: rejects forged ConfigDatum without exact 1 (FACTORY_POLICY, vaultId) beacon and prevents shareAssetIndex collision from overwriting victim vault", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });

      const EVIL_VID = h28("ee");
      const COPYCAT_VID = h28("cc");
      const cip113Terms = makeBaseTerms();
      const victimCfg = makeConfigDatum(VAULT_CIP113, cip113Terms);
      const evilCfg = makeConfigDatum(EVIL_VID, cip113Terms);
      const copycatCfg = makeConfigDatum(COPYCAT_VID, cip113Terms);
      const shareNftHex = `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_113}`;

      await ingestor.applyBlock({
        slot: 510_000,
        blockHash: h32("d1"),
        height: 5100,
        transactions: [
          {
            txId: h32("d2"),
            inputs: [],
            outputs: [
              // Legitimate victim vault WITH factory beacon
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(victimCfg)),
              },
              // Forged ConfigDatum claiming FACTORY_POLICY WITHOUT factory beacon -> MUST be rejected!
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${EVIL_VID}.${TOKEN_CONFIG_HEX}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(evilCfg)),
              },
              // Forged ConfigDatum with wrong factory beacon quantity (2n instead of 1n) -> MUST be rejected!
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${EVIL_VID}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${EVIL_VID}`]: 2n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(evilCfg)),
              },
              // Second vault referencing the SAME (SHARE_POLICY_113, shareNftHex) as victim
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${COPYCAT_VID}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${COPYCAT_VID}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(copycatCfg)),
              },
            ],
          },
        ],
      });

      // Evil spoofed vault was NOT indexed
      assert.equal(
        db.sqlite.prepare("SELECT vault_id FROM vaults WHERE vault_id = ?").get(EVIL_VID),
        undefined,
      );
      assert.equal(
        db.sqlite.prepare("SELECT vault_id FROM vault_configs WHERE vault_id = ?").get(EVIL_VID),
        undefined,
      );
      assert.equal(ingestor.getTrackedVaults().includes(EVIL_VID), false);

      // Now mint/transfer shares of (SHARE_POLICY_113, shareNftHex) to Alice -> victim vault MUST NOT be overwritten!
      await ingestor.applyBlock({
        slot: 510_001,
        blockHash: h32("d3"),
        height: 5101,
        transactions: [
          {
            txId: h32("d4"),
            inputs: [],
            outputs: [
              {
                address: ALICE_PLB_ADDR,
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${SHARE_POLICY_113}.${shareNftHex}`]: 12_345_678n },
                },
              },
            ],
          },
        ],
      });

      const victimBal = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_CIP113, `vk:${ALICE_VKH}`) as { balance: string } | undefined;
      assert.equal(victimBal?.balance, "12345678");

      const copycatBal = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(COPYCAT_VID, `vk:${ALICE_VKH}`) as { balance: string } | undefined;
      assert.equal(copycatBal?.balance, "12345678");
    } finally {
      await db.close();
    }
  });

  it("C3: enforces fail-closed ValuationEnvelope authorization & denomination checks AND sorts Ogmios Bech32 withdrawals via compareLedgerRewardAccount", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const ogmios = new OgmiosChainSyncAdapter(ingestor, { pruneIntervalBlocks: 0 });

      const OTHER_VALUATION_VALIDATOR = h28("6f");
      const VAULT_MANAGED_2 = h28("c9");
      const slot0 = 520_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms1 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
      });
      const managedTerms2 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: "6d435632" },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: OTHER_VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
      });

      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("e0"),
        height: 5200,
        transactions: [
          {
            txId: h32("e1"),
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
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED, managedTerms1))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 103_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeStateDatum(
                    makeStateDatum(VAULT_MANAGED, {
                      idleAssets: 100_000_000n,
                      economicSupply: 100_000_000n,
                      managed: {
                        strategyNonce: 7n,
                        deployedValue: 400_000_000n,
                        liabilities: 0n,
                        navAnchorNum: 1n,
                        navAnchorDen: 1n,
                        positionSlots: [],
                      },
                    }),
                  ),
                ),
              },
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_MANAGED_2}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_MANAGED_2}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED_2, managedTerms2))),
              },
            ],
          },
        ],
      });

      const validEnvHex = cborHex(
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: VAULT_MANAGED,
              denomAsset: { kind: "Ada" },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
              validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
              grossAssets: 500_000_000n,
              totalLiabilities: 100_000_000n,
              netEquity: 400_000_000n,
            },
          ],
          evidence: pdBytes(""),
        }),
      );
      const wrongDenomEnvHex = cborHex(
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: VAULT_MANAGED,
              denomAsset: { kind: "NativeAsset", policy: UNDERLYING_POLICY, name: UNDERLYING_NAME },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 7n },
              validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
              grossAssets: 999_000_000n,
              totalLiabilities: 0n,
              netEquity: 999_000_000n,
            },
          ],
          evidence: pdBytes(""),
        }),
      );

      // Attack 1: scriptHash === undefined (fail-closed!)
      // Attack 2: cross-vault validator hash (OTHER_VALUATION_VALIDATOR trying to attest VAULT_MANAGED)
      // Attack 3: right validator hash, wrong denomination (USDC instead of Ada)
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("e2"),
        height: 5201,
        transactions: [
          {
            txId: h32("e3"),
            inputs: [],
            outputs: [],
            redeemers: [
              { tag: "withdraw", dataCbor: validEnvHex },
              { tag: "withdraw", scriptHash: OTHER_VALUATION_VALIDATOR, dataCbor: validEnvHex },
              { tag: "withdraw", scriptHash: VALUATION_VALIDATOR, dataCbor: wrongDenomEnvHex },
            ],
          },
        ],
      });

      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM nav_snapshots").get() as { c: number }).c,
        0,
      );

      // Legitimate Ogmios withdrawals: encode 2 Bech32 stake_test1... reward accounts,
      // supply them in unsorted key order in Ogmios JSON, and prove translateOgmiosBlock sorts
      // via compareLedgerRewardAccount and attaches scriptHash = VALUATION_VALIDATOR!
      const decoyCred = { type: "Script" as const, hash: h28("10") };
      const valCred = { type: "Script" as const, hash: VALUATION_VALIDATOR };
      const decoyBech32 = bech32Encode("stake_test", hexToBytes(encodeRewardAccountHex(0, decoyCred)));
      const valBech32 = bech32Encode("stake_test", hexToBytes(encodeRewardAccountHex(0, valCred)));

      const sortedAccounts = [
        { networkId: 0 as const, credential: decoyCred },
        { networkId: 0 as const, credential: valCred },
      ].sort(compareLedgerRewardAccount);
      const expectedWithdrawIdx = sortedAccounts.findIndex(
        (a) => a.credential.type === "Script" && a.credential.hash === VALUATION_VALIDATOR,
      );
      assert.equal(expectedWithdrawIdx, 1);

      const ogmiosBlock: OgmiosBlock = {
        slot: slot0 + 2,
        id: h32("e4"),
        height: 5202,
        transactions: [
          {
            id: h32("e5"),
            inputs: [],
            outputs: [],
            // Deliberately insert valBech32 FIRST (reverse of sorted ledger order!)
            withdrawals: {
              [valBech32]: { ada: { lovelace: 0 } },
              [decoyBech32]: { ada: { lovelace: 0 } },
            },
            redeemers: [
              {
                validator: { purpose: "withdraw", index: expectedWithdrawIdx },
                redeemer: validEnvHex,
              },
            ],
          },
        ],
      };

      const translated = translateOgmiosBlock(ogmiosBlock);
      assert.equal(translated.transactions[0]?.redeemers?.[0]?.scriptHash, VALUATION_VALIDATOR);

      await ogmios.processNextBlockResult({
        direction: "forward",
        tip: { slot: slot0 + 2, id: h32("e4"), height: 5202 },
        block: ogmiosBlock,
      });

      const snap = db.sqlite
        .prepare(
          "SELECT vault_id, provenance, gross_assets, total_liabilities, net_equity, envelope_cbor FROM nav_snapshots WHERE vault_id = ?",
        )
        .get(VAULT_MANAGED) as
        | {
            vault_id: string;
            provenance: string;
            gross_assets: string;
            total_liabilities: string;
            net_equity: string;
            envelope_cbor: string;
          }
        | undefined;
      assert.deepEqual(snap ? { ...snap } : undefined, {
        vault_id: VAULT_MANAGED,
        provenance: "pull_oracle",
        gross_assets: "500000000",
        total_liabilities: "100000000",
        net_equity: "400000000",
        envelope_cbor: validEnvHex,
      });
    } finally {
      await db.close();
    }
  });

  it("C4: blocks permissionless spoofing of RequestDatum, ClaimDatum, PositionSlotDatum, and CIP-113 RequestEscrowDatum via historicalGuards", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });

      const ATTACKER_SCRIPT = h28("fa");
      const UNALLOWED_ADAPTER = h28("fb");
      const cip113Terms = makeBaseTerms();
      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
      });

      const txSeed = h32("f0");
      await ingestor.applyBlock({
        slot: 530_000,
        blockHash: h32("f1"),
        height: 5300,
        transactions: [
          {
            txId: txSeed,
            inputs: [],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_CIP113, cip113Terms))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(makeStateDatum(VAULT_CIP113))),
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
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED, managedTerms))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeStateDatum(
                    makeStateDatum(VAULT_MANAGED, {
                      managed: {
                        strategyNonce: 1n,
                        deployedValue: 0n,
                        liabilities: 0n,
                        navAnchorNum: 1n,
                        navAnchorDen: 1n,
                        positionSlots: [],
                      },
                    }),
                  ),
                ),
              },
            ],
          },
        ],
      });

      const spoofReq: RequestDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        recovery: {
          vaultId: VAULT_CIP113,
          controller: { kind: "Key", vkh: BOB_VKH },
          refundAddress: BOB_PLB_ADDR,
          deadlinePosixMs: 1_800_000_000_000n,
        },
        economicBody: {
          configVersion: 1n,
          kind: "DepositExactGross",
          offered: 5_000_000n,
          minimumOutput: 4_000_000n,
          receiver: BOB_PLB_ADDR,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_000_000n,
          settlerFee: 500_000n,
          allowPartialFill: false,
          epochId: null,
        },
      };
      const spoofClaim: ClaimDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_CIP113,
        requestRef: { transactionId: txSeed, outputIndex: 0 },
        stateRef: { transactionId: txSeed, outputIndex: 1 },
        asset: { kind: "NativeAsset", policy: SHARE_POLICY_113, name: `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_113}` },
        economicQuantity: 9_000_000n,
        receiver: BOB_PLB_ADDR,
        carriedLovelace: 2_000_000n,
      };
      const spoofEscrow: RequestEscrowDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: spoofReq.recovery,
      };

      // Permissionless attack transaction (NO continuing StateDatum for either vault!)
      await ingestor.applyBlock({
        slot: 530_001,
        blockHash: h32("f2"),
        height: 5301,
        transactions: [
          {
            txId: h32("f3"),
            inputs: [],
            outputs: [
              // 0: Spoofed RequestDatum at ATTACKER_SCRIPT
              {
                address: scriptAddr(ATTACKER_SCRIPT),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(spoofReq)),
              },
              // 1: Spoofed ClaimDatum at ATTACKER_SCRIPT
              {
                address: scriptAddr(ATTACKER_SCRIPT),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(encodeClaimDatum(spoofClaim)),
              },
              // 2: Spoofed ClaimDatum at REAL claimScript, but WITHOUT continuing StateDatum!
              {
                address: scriptAddr(MODULES_V1.claimScript!),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(encodeClaimDatum(spoofClaim)),
              },
              // 3: Spoofed PositionSlotDatum at ATTACKER_SCRIPT (address != adapterHash)
              {
                address: scriptAddr(ATTACKER_SCRIPT),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_1,
                    adapterHash: ADAPTER_HASH,
                    adapterState: pdInt(1n),
                  }),
                ),
              },
              // 4: Spoofed PositionSlotDatum at UNALLOWED_ADAPTER (adapterHash not in allowedAdapters)
              {
                address: scriptAddr(UNALLOWED_ADAPTER),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: h32("72"),
                    adapterHash: UNALLOWED_ADAPTER,
                    adapterState: pdInt(2n),
                  }),
                ),
              },
              // 5: Spoofed CIP-113 RequestEscrowDatum staked to ATTACKER_SCRIPT instead of requestGuard
              {
                address: requestEscrowAddress(PL_BASE, ATTACKER_SCRIPT),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 5_000_000n },
                },
                inlineDatumCbor: cborHex(encodeRequestEscrowDatum(spoofEscrow)),
              },
            ],
          },
        ],
      });

      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM requests").get() as { c: number }).c,
        0,
      );
      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM claims").get() as { c: number }).c,
        0,
      );
      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM position_slots").get() as { c: number }).c,
        0,
      );
      assert.equal(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cip113_custody_utxos").get() as { c: number }).c,
        0,
      );
    } finally {
      await db.close();
    }
  });

  it("H1: supports share_utxos composite PK (utxo_ref, vault_id) when a single UTxO holds shares of TWO tracked vaults, debits BOTH on spend, and restores BOTH on rollback", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });

      const VAULT_DIRECT_2 = h28("b9");
      const SHARE_LABEL_DIRECT_2 = "65435653"; // "eCVS"
      const terms1 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
      });
      const terms2 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT_2 },
      });
      const shareKey1 = `${VAULT_DIRECT}.${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_DIRECT}`;
      const shareKey2 = `${VAULT_DIRECT_2}.${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_DIRECT_2}`;

      // Block 1: Genesis of both vaults
      await ingestor.applyBlock({
        slot: 540_000,
        blockHash: h32("1a"),
        height: 5400,
        transactions: [
          {
            txId: h32("1b"),
            inputs: [],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_DIRECT, terms1))),
              },
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT_2}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT_2}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_DIRECT_2, terms2))),
              },
            ],
          },
        ],
      });

      // Block 2: SINGLE UTxO carrying shares of BOTH vaults!
      const txMulti = h32("1c");
      await ingestor.applyBlock({
        slot: 540_001,
        blockHash: h32("1d"),
        height: 5401,
        transactions: [
          {
            txId: txMulti,
            inputs: [],
            outputs: [
              {
                address: ALICE_ENTERPRISE_ADDR,
                value: {
                  lovelace: 2_500_000n,
                  assets: {
                    [shareKey1]: 10_000n,
                    [shareKey2]: 25_000n,
                  },
                },
              },
            ],
          },
        ],
      });

      const multiRows = db.sqlite
        .prepare("SELECT vault_id, quantity, spent_slot FROM share_utxos WHERE utxo_ref = ? ORDER BY vault_id ASC")
        .all(`${txMulti}#0`) as { vault_id: string; quantity: string; spent_slot: number | null }[];
      assert.equal(multiRows.length, 2);

      const bal1 = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${ALICE_VKH}`) as { balance: string };
      const bal2 = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT_2, `vk:${ALICE_VKH}`) as { balance: string };
      assert.equal(bal1.balance, "10000");
      assert.equal(bal2.balance, "25000");

      // Block 3: Spend that single UTxO -> debits BOTH vaults!
      await ingestor.applyBlock({
        slot: 540_002,
        blockHash: h32("1e"),
        height: 5402,
        transactions: [
          {
            txId: h32("1f"),
            inputs: [{ transactionId: txMulti, outputIndex: 0 }],
            outputs: [{ address: ALICE_ENTERPRISE_ADDR, value: { lovelace: 2_000_000n } }],
          },
        ],
      });

      assert.equal(
        db.sqlite
          .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
          .get(VAULT_DIRECT, `vk:${ALICE_VKH}`),
        undefined,
      );
      assert.equal(
        db.sqlite
          .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
          .get(VAULT_DIRECT_2, `vk:${ALICE_VKH}`),
        undefined,
      );

      // Rollback to Block 2 -> BOTH share_utxos rows unspent & BOTH share_holders balances restored!
      await ingestor.rollbackToSlot(540_001);
      const restored1 = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT, `vk:${ALICE_VKH}`) as { balance: string };
      const restored2 = db.sqlite
        .prepare("SELECT balance FROM share_holders WHERE vault_id = ? AND holder_credential = ?")
        .get(VAULT_DIRECT_2, `vk:${ALICE_VKH}`) as { balance: string };
      assert.equal(restored1.balance, "10000");
      assert.equal(restored2.balance, "25000");
    } finally {
      await db.close();
    }
  });

  it("H2: throws explicit error when rollbackToSlot attempts to cross finalized checkpoint boundary", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({ db, networkId: 0, rollbackWindowDepth: 5 });
      for (let i = 1; i <= 15; i++) {
        await ingestor.applyBlock({
          slot: 600_000 + i,
          blockHash: h32(i.toString(16).padStart(2, "0")),
          height: i,
          transactions: [],
        });
      }
      const pruned = await db.pruneFinalizedCheckpoints(5);
      assert.equal(pruned.checkpointSlot, 600_010);
      const cp = pruned.checkpointSlot!;

      await assert.rejects(
        () => ingestor.rollbackToSlot(cp - 1),
        /precedes finalized checkpoint/,
      );
      await assert.rejects(
        () => db.rollbackToSlot(cp - 1),
        /precedes finalized checkpoint/,
      );

      // Rolling back right to `cp` itself is allowed
      const ok = await ingestor.rollbackToSlot(cp);
      assert.equal(ok.targetSlot, cp);
      assert.equal((await db.getLatestCursor())?.slot, cp);
    } finally {
      await db.close();
    }
  });

  it("H3 & H4: preserves >53-bit integer quantities via parseOgmiosJson/translateOgmiosBlock and skips Byron EBB blocks without throwing", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({ db, networkId: 0 });
      const ogmios = new OgmiosChainSyncAdapter(ingestor, { pruneIntervalBlocks: 0 });

      // H3: Raw JSON with >53-bit integers (2^53+1 = 9007199254740993 and 10^20 = 100000000000000000000)
      const addrBech32 = encodeAddressBech32(0, ALICE_ENTERPRISE_ADDR);
      const rawOgmiosJson = `{
        "slot": 700001,
        "id": "${h32("71")}",
        "height": 7001,
        "transactions": [
          {
            "id": "${h32("72")}",
            "inputs": [],
            "outputs": [
              {
                "address": "${addrBech32}",
                "value": {
                  "ada": { "lovelace": 2000000 },
                  "${UNDERLYING_POLICY}": {
                    "${UNDERLYING_NAME}": 9007199254740993,
                    "deadbeef": 100000000000000000000
                  }
                }
              }
            ],
            "mint": {
              "${UNDERLYING_POLICY}": {
                "${UNDERLYING_NAME}": 9007199254740995
              }
            }
          }
        ]
      }`;

      const parsed = parseOgmiosJson<OgmiosBlock>(rawOgmiosJson);
      const translated = translateOgmiosBlock(parsed);
      const outAssets = translated.transactions[0]?.outputs[0]?.value.assets;
      assert.equal(outAssets?.[`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`], 9007199254740993n);
      assert.equal(outAssets?.[`${UNDERLYING_POLICY}.deadbeef`], 100000000000000000000n);
      assert.equal(
        translated.transactions[0]?.mint?.[`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`],
        9007199254740995n,
      );

      // H4: Byron EBB block (no `slot` field) skipped cleanly without throwing
      const ebbOutcome = await ogmios.processNextBlockResult({
        direction: "forward",
        tip: { slot: 700_001, id: h32("71"), height: 7001 },
        block: {
          type: "ebb",
          era: "byron",
          id: h32("eb"),
          height: 0,
        },
      });
      assert.equal(ebbOutcome.action, "rollForward");
      assert.equal(ebbOutcome.slot, 0);
      assert.equal(await db.getLatestCursor(), null);

      // Apply a real block and confirm a subsequent EBB preserves the real cursor slot
      await ogmios.processNextBlockResult({
        direction: "forward",
        tip: { slot: 700_001, id: h32("71"), height: 7001 },
        block: parsed,
      });
      const ebbAfterReal = await ogmios.processNextBlockResult({
        direction: "forward",
        tip: { slot: 700_002, id: h32("73"), height: 7002 },
        block: {
          type: "ebb",
          era: "byron",
          id: h32("ec"),
          height: 1,
        },
      });
      assert.equal(ebbAfterReal.action, "rollForward");
      assert.equal(ebbAfterReal.slot, 700_001);
    } finally {
      await db.close();
    }
  });

  it("H5 & H6: enforces exact verifyRequestValueValid parity (excess lovelace, foreign dust, duplicate escrow -> value_valid=0) AND accurate FinalizeClose/CIP-68 metadata burn checks", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });

      const directTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
      });
      const cip113Terms = makeBaseTerms();
      const refNftHex = `${CIP67_REF_PREFIX_HEX}${SHARE_LABEL_113}`;

      const txSeed = h32("80");
      await ingestor.applyBlock({
        slot: 800_000,
        blockHash: h32("81"),
        height: 8000,
        transactions: [
          {
            txId: txSeed,
            inputs: [],
            outputs: [
              // 0: Direct Config
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_DIRECT, directTerms))),
              },
              // 1: Direct State
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(makeStateDatum(VAULT_DIRECT))),
              },
              // 2: CIP-113 Config
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CIP113}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CIP113}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_CIP113, cip113Terms))),
              },
              // 3: CIP-113 State
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(makeStateDatum(VAULT_CIP113))),
              },
              // 4: CIP-113 (100) Metadata UTxO
              {
                address: scriptAddr(MODULES_V1.metadataGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_CIP113}.${refNftHex}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeCip68MetadataDatum({
                    name: "CIP-113 Vault",
                    ticker: "cUSDC",
                    decimals: 6,
                    description: "Test",
                    logo: "https://steer.finance/logo.png",
                    vaultId: VAULT_CIP113,
                    underlying: cip113Terms.underlying,
                    factoryPolicy: FACTORY_POLICY,
                  }),
                ),
              },
            ],
          },
        ],
      });

      // H5: Test request value parity cases
      const adaReq: RequestDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        recovery: {
          vaultId: VAULT_DIRECT,
          controller: { kind: "Key", vkh: ALICE_VKH },
          refundAddress: ALICE_ENTERPRISE_ADDR,
          deadlinePosixMs: 1_800_000_000_000n,
        },
        economicBody: {
          configVersion: 1n,
          kind: "DepositExactGross",
          offered: 5_000_000n,
          minimumOutput: 4_000_000n,
          receiver: ALICE_ENTERPRISE_ADDR,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_000_000n,
          settlerFee: 500_000n,
          allowPartialFill: false,
          epochId: null,
        },
      };
      const cip113Req: RequestDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        recovery: {
          vaultId: VAULT_CIP113,
          controller: { kind: "Key", vkh: BOB_VKH },
          refundAddress: BOB_PLB_ADDR,
          deadlinePosixMs: 1_800_000_000_000n,
        },
        economicBody: {
          configVersion: 1n,
          kind: "DepositExactGross",
          offered: 5_000_000n,
          minimumOutput: 4_000_000n,
          receiver: BOB_PLB_ADDR,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_000_000n,
          settlerFee: 500_000n,
          allowPartialFill: false,
          epochId: null,
        },
      };

      const txReqs = h32("82");
      await ingestor.applyBlock({
        slot: 800_001,
        blockHash: h32("83"),
        height: 8001,
        transactions: [
          {
            txId: txReqs,
            inputs: [],
            outputs: [
              // 0: Direct ADA request with excess lovelace (+1 lovelace) -> value_valid = 0
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 7_500_001n },
                inlineDatumCbor: cborHex(encodeRequestDatum(adaReq)),
              },
              // 1: Direct ADA request with exact lovelace + foreign dust token -> value_valid = 0
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: {
                  lovelace: 7_500_000n,
                  assets: { [`${h28("99")}.deadbeef`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeRequestDatum(adaReq)),
              },
              // 2: Direct ADA request with EXACT lovelace and zero dust -> value_valid = 1
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 7_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(adaReq)),
              },
              // 3: CIP-113 request paired with DUPLICATE escrows (outputs 4 & 5) -> value_valid = 0
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(cip113Req)),
              },
              {
                address: requestEscrowAddress(PL_BASE, MODULES_V1.requestGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 5_000_000n },
                },
                inlineDatumCbor: cborHex(
                  encodeRequestEscrowDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    pairOutputIndex: 3,
                    recovery: cip113Req.recovery,
                  }),
                ),
              },
              {
                address: requestEscrowAddress(PL_BASE, MODULES_V1.requestGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 5_000_000n },
                },
                inlineDatumCbor: cborHex(
                  encodeRequestEscrowDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    pairOutputIndex: 3,
                    recovery: cip113Req.recovery,
                  }),
                ),
              },
              // 6: CIP-113 request with foreign dust token on paired escrow (output 7) -> value_valid = 0
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(cip113Req)),
              },
              {
                address: requestEscrowAddress(PL_BASE, MODULES_V1.requestGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: {
                    [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 5_000_000n,
                    [`${h28("99")}.beef`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(
                  encodeRequestEscrowDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    pairOutputIndex: 6,
                    recovery: cip113Req.recovery,
                  }),
                ),
              },
            ],
          },
        ],
      });

      const getValValid = (idx: number): number =>
        (
          db.sqlite
            .prepare("SELECT value_valid FROM requests WHERE request_ref = ?")
            .get(`${txReqs}#${idx}`) as { value_valid: number }
        ).value_valid;

      assert.equal(getValValid(0), 0); // excess lovelace
      assert.equal(getValValid(1), 0); // foreign dust token
      assert.equal(getValValid(2), 1); // exact clean ADA request
      assert.equal(getValValid(3), 0); // duplicate paired CIP-113 escrow
      assert.equal(getValValid(6), 0); // foreign dust token on paired CIP-113 escrow

      // H6a: Spending ONLY STATE without CONFIG does NOT falsely trigger FinalizeClose!
      await ingestor.applyBlock({
        slot: 800_002,
        blockHash: h32("84"),
        height: 8002,
        transactions: [
          {
            txId: h32("85"),
            inputs: [{ transactionId: txSeed, outputIndex: 1 }], // ONLY Direct STATE
            outputs: [{ address: ALICE_ENTERPRISE_ADDR, value: { lovelace: 3_000_000n } }],
          },
        ],
      });
      const directStatus = (
        db.sqlite.prepare("SELECT status FROM vaults WHERE vault_id = ?").get(VAULT_DIRECT) as {
          status: string;
        }
      ).status;
      assert.equal(directStatus, "active");

      // H6b: FinalizeClose on CIP-113 vault spending CONFIG + STATE WITHOUT spending/burning (100) ref NFT
      // closes the vault while leaving metadata_cip68.status === 'active'!
      await ingestor.applyBlock({
        slot: 800_003,
        blockHash: h32("86"),
        height: 8003,
        transactions: [
          {
            txId: h32("87"),
            inputs: [
              { transactionId: txSeed, outputIndex: 2 }, // CIP-113 CONFIG
              { transactionId: txSeed, outputIndex: 3 }, // CIP-113 STATE
              // Intentionally NOT spending txSeed#4 (the (100) ref NFT UTxO) and NOT minting -1 ref NFT!
            ],
            outputs: [{ address: ALICE_ENTERPRISE_ADDR, value: { lovelace: 6_000_000n } }],
          },
        ],
      });

      const cip113VaultRow = db.sqlite
        .prepare("SELECT status, closed_slot FROM vaults WHERE vault_id = ?")
        .get(VAULT_CIP113) as { status: string; closed_slot: number | null };
      assert.equal(cip113VaultRow.status, "closed");
      assert.equal(cip113VaultRow.closed_slot, 800_003);

      const metaRow = db.sqlite
        .prepare("SELECT status FROM metadata_cip68 WHERE vault_id = ?")
        .get(VAULT_CIP113) as { status: string };
      assert.equal(metaRow.status, "active");
    } finally {
      await db.close();
    }
  });

  it("C5 & C6: Mode 1 liveIdle delta & stateRef staleness, unattested managed fallback staleness, Mode 2 validity bounds, Mode 3 EpochOpen isolation, and computeMaxLimits=0 when stale", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 900_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
        fees: {
          entryBps: 0n,
          exitBps: 0n,
          managementBps: 0n,
          performanceBps: 0n,
          feeRecipient: FEE_ADDR,
        },
      });
      const managedState0 = makeStateDatum(VAULT_MANAGED, {
        sequence: 10n,
        idleAssets: 1_000_000_000n,
        economicSupply: 5_000_000_000n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 7n,
          deployedValue: 4_000_000_000n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [],
        },
        epoch: {
          epochId: 1n,
          phase: "EpochOpen",
          sealedAt: null,
          sealedSequence: null,
          readyAt: null,
          lockedEpochX: 0n,
          lockedEpochY: 0n,
          totalSealedDeposits: 0n,
          totalSealedRedemptions: 0n,
          realizedExitLiquidity: 0n,
          fillNumerator: 0n,
          fillDenominator: 1n,
          settledDeposits: 0n,
          settledRedemptions: 0n,
        },
      });

      const txM0 = h32("90");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("91"),
        height: 9000,
        transactions: [
          {
            txId: txM0,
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
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED, managedTerms))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 1_003_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(managedState0)),
              },
            ],
          },
        ],
      });

      // 1) Unattested StateDatum.managed fallback -> ALWAYS isStale === true & computeMaxLimits === "0"
      const unattested = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 5_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(unattested.nav?.staleness.isStale, true);
      assert.equal(unattested.context?.valuationEnvelopeCbor, null);
      assert.equal(unattested.maxLimits?.maxDeposit, "0");
      assert.equal(unattested.maxLimits?.maxMint, "0");
      assert.equal(unattested.maxLimits?.maxWithdraw.effectiveSync, "0");
      assert.equal(unattested.maxLimits?.maxWithdraw.byIdleLiquidity, "0");
      assert.equal(unattested.maxLimits?.maxRedeem.effectiveSync, "0");
      assert.equal(unattested.maxLimits?.maxRedeem.byIdleLiquidity, "0");

      // 2) Mode 1 onchain_valuation: fresh snapshot tied to `${txM0}#1` (idle=1B, gross=5B, liab=200M, net=4.8B)
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "onchain_snapshot",
        basisKey: `${txM0}#1`,
        strategyNonce: 7n,
        asOfSlot: slot0,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        idleAssets: 1_000_000_000n,
        grossAssets: 5_000_000_000n,
        totalLiabilities: 200_000_000n,
        netEquity: 4_800_000_000n,
        provenance: "onchain_valuation",
        envelopeCbor: "aabbcc",
      });

      const freshMode1 = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(freshMode1.nav?.staleness.isStale, false);
      assert.equal(freshMode1.nav?.totals.grossAssets, "5000000000");
      assert.equal(freshMode1.nav?.totals.netEquity, "4800000000");
      assert.equal(freshMode1.context?.valuationEnvelopeCbor, "aabbcc");
      assert.notEqual(freshMode1.maxLimits?.maxDeposit, "0");
      assert.notEqual(freshMode1.maxLimits?.maxWithdraw.effectiveSync, "0");

      // Advance state UTxO to `${txM1}#0` with +500M idle (1.5B idle, same strategyNonce=7)
      // Mode 1 MUST preserve the +500M idle delta in grossAssets/netEquity (5.5B / 5.3B, NOT cancelled out!),
      // AND because basis_key !== stateRef, isStale === true, valuationEnvelopeCbor === null, and sync limits === "0"!
      const txM1 = h32("92");
      const managedState1 = makeStateDatum(VAULT_MANAGED, {
        ...managedState0,
        sequence: 11n,
        idleAssets: 1_500_000_000n,
      });
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("93"),
        height: 9001,
        transactions: [
          {
            txId: txM1,
            inputs: [{ transactionId: txM0, outputIndex: 1 }],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 1_503_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(managedState1)),
              },
            ],
          },
        ],
      });

      const afterStateMove = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(afterStateMove.nav?.totals.idleAssets, "1500000000");
      assert.equal(afterStateMove.nav?.totals.deployedValue, "4000000000");
      assert.equal(afterStateMove.nav?.totals.grossAssets, "5500000000");
      assert.equal(afterStateMove.nav?.totals.netEquity, "5300000000");
      assert.equal(afterStateMove.nav?.staleness.isStale, true);
      assert.equal(afterStateMove.context?.valuationEnvelopeCbor, null);
      assert.equal(afterStateMove.maxLimits?.maxDeposit, "0");
      assert.equal(afterStateMove.maxLimits?.maxMint, "0");
      assert.equal(afterStateMove.maxLimits?.maxWithdraw.effectiveSync, "0");
      assert.equal(afterStateMove.maxLimits?.maxWithdraw.byIdleLiquidity, "0");

      // 3) Mode 2: future valid_from (`asOfPosixMs < valid_from`) yields isStale === true & maxLimits === "0"
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "7",
        strategyNonce: 7n,
        asOfSlot: slot0 + 2,
        validFrom: Number(slot0Ms + 50_000n),
        validTo: Number(slot0Ms + 250_000n),
        grossAssets: 4_000_000_000n,
        totalLiabilities: 0n,
        netEquity: 4_000_000_000n,
        provenance: "pull_oracle",
        envelopeCbor: "112233",
      });
      const futureValidFrom = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "maxLimits"],
      });
      assert.equal(futureValidFrom.nav?.staleness.isStale, true);
      assert.equal(futureValidFrom.maxLimits?.maxDeposit, "0");
      assert.equal(futureValidFrom.maxLimits?.maxMint, "0");
      assert.equal(futureValidFrom.maxLimits?.maxWithdraw.effectiveSync, "0");
      assert.equal(futureValidFrom.maxLimits?.maxWithdraw.byIdleLiquidity, "0");

      // 4) Mode 2: oversized window (`valid_to - valid_from > maxValuationAgeMs = 300_000`) yields isStale === true & maxLimits === "0"
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "7",
        strategyNonce: 7n,
        asOfSlot: slot0 + 3,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 600_000n), // 600s > 300s maxValuationAgeMs!
        grossAssets: 4_000_000_000n,
        totalLiabilities: 0n,
        netEquity: 4_000_000_000n,
        provenance: "pull_oracle",
        envelopeCbor: "445566",
      });
      const oversizedWindow = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "maxLimits"],
      });
      assert.equal(oversizedWindow.nav?.staleness.isStale, true);
      assert.equal(oversizedWindow.maxLimits?.maxDeposit, "0");
      assert.equal(oversizedWindow.maxLimits?.maxMint, "0");
      assert.equal(oversizedWindow.maxLimits?.maxWithdraw.effectiveSync, "0");
      assert.equal(oversizedWindow.maxLimits?.maxWithdraw.byIdleLiquidity, "0");

      // 5) Mode 3: epoch_attested snapshot does NOT poison EpochOpen sync reads when a fresh pull_oracle exists
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "7",
        strategyNonce: 7n,
        asOfSlot: slot0 + 4,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        grossAssets: 3_600_000_000n,
        totalLiabilities: 0n,
        netEquity: 3_600_000_000n,
        provenance: "pull_oracle",
        envelopeCbor: "778899",
      });
      // Ingest a NEWER epoch_attested snapshot with a wildly different value
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "epoch_attested",
        basisKey: "1:11:7",
        strategyNonce: 7n,
        asOfSlot: slot0 + 5,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        grossAssets: 9_999_000_000n,
        totalLiabilities: 0n,
        netEquity: 9_999_000_000n,
        provenance: "epoch_attested",
        envelopeCbor: "ff00ff",
      });

      const epochOpenRead = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "maxLimits", "context"],
      });
      assert.equal(epochOpenRead.nav?.provenance, "pull_oracle");
      assert.equal(epochOpenRead.nav?.staleness.isStale, false);
      assert.equal(epochOpenRead.nav?.totals.deployedValue, "3600000000");
      assert.equal(epochOpenRead.nav?.totals.netEquity, "5100000000"); // 1.5B idle + 3.6B external
      assert.equal(epochOpenRead.context?.valuationEnvelopeCbor, "778899");
      assert.notEqual(epochOpenRead.maxLimits?.maxDeposit, "0");
    } finally {
      await db.close();
    }
  });

  it("H7, H8, H10, H11, M8, M9, M12: hardens HTTP & read engine (all malformed inputs -> 400, 405 Allow header, >1MiB -> 413, closed DB -> 503)", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const fetchFn = createFetchHandler(router);

      const VAULT_CLOSED = h28("dc");
      const slot0 = 950_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);
      const directTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_DIRECT },
      });

      const txSeed = h32("9a");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("9b"),
        height: 9500,
        transactions: [
          {
            txId: txSeed,
            inputs: [],
            outputs: [
              // Active vault
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_DIRECT}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_DIRECT}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_DIRECT, directTerms))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 103_000_000n,
                  assets: { [`${VAULT_DIRECT}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeStateDatum(
                    makeStateDatum(VAULT_DIRECT, {
                      idleAssets: 100_000_000n,
                      economicSupply: 100_000_000n,
                      fees: {
                        owedFees: 0n,
                        feeMgmtRem: 0n,
                        lastFeeTimestamp: slot0Ms,
                        hwmNum: 1n,
                        hwmDen: 1n,
                      },
                    }),
                  ),
                ),
              },
              // Vault to be closed
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_CLOSED}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_CLOSED}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_CLOSED, directTerms))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CLOSED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(makeStateDatum(VAULT_CLOSED))),
              },
            ],
          },
        ],
      });

      // FinalizeClose VAULT_CLOSED
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("9c"),
        height: 9501,
        transactions: [
          {
            txId: h32("9d"),
            inputs: [
              { transactionId: txSeed, outputIndex: 2 },
              { transactionId: txSeed, outputIndex: 3 },
            ],
            outputs: [{ address: ALICE_ENTERPRISE_ADDR, value: { lovelace: 6_000_000n } }],
          },
        ],
      });

      // 1. Malformed %ZZ URL encoding -> 400 (NOT 500)
      const rPct = await router.handleRequest({ method: "GET", url: "/v1/vaults/%ZZ" });
      assert.equal(rPct.status, 400);

      // 2. Invalid URL -> 400 (NOT 500)
      const rBadUrl = await router.handleRequest({ method: "GET", url: "http://[invalid" });
      assert.equal(rBadUrl.status, 400);

      // 3. include: 123 -> 400
      const rInc = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_DIRECT}/read`,
        body: { include: 123 },
      });
      assert.equal(rInc.status, 400);

      // 4. quotes: [null] -> 400
      const rQuoteNull = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_DIRECT}/read`,
        body: { quotes: [null] },
      });
      assert.equal(rQuoteNull.status, 400);

      // 5. owner: 123 -> 400
      const rOwnerNum = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_DIRECT}/read`,
        body: { include: ["ownership"], owner: 123 },
      });
      assert.equal(rOwnerNum.status, 400);

      // 6. controller={bad -> 400
      const rBadCtrl = await router.handleRequest({
        method: "GET",
        url: `/v1/vaults/${VAULT_DIRECT}/requests?controller=%7Bbad`,
      });
      assert.equal(rBadCtrl.status, 400);

      // 7. Invalid expectedBasis types -> all 400
      for (const badBasis of [
        { slot: "not-a-number" },
        { blockHash: "short" },
        { stateRef: 42 },
        { sequence: -1 },
        { configVersion: "1" },
        { strategyNonce: "not-uint" },
        { unexpectedField: true },
        [],
      ]) {
        const rBasis = await router.handleRequest({
          method: "POST",
          url: `/v1/vaults/${VAULT_DIRECT}/read`,
          body: { expectedBasis: badBasis },
        });
        assert.equal(rBasis.status, 400, `Expected 400 for expectedBasis=${JSON.stringify(badBasis)}`);
      }

      // 8. quotes.length > 64 -> 400
      const tooManyQuotes = Array.from({ length: 65 }, () => ({
        op: "convertToShares",
        amount: "1000",
      }));
      const rTooMany = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_DIRECT}/read`,
        body: { quotes: tooManyQuotes },
      });
      assert.equal(rTooMany.status, 400);

      // 9. asOfPosixMs < lastFeeTimestamp -> 400
      const rOldAsOf = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_DIRECT}/read`,
        body: { asOfPosixMs: Number(slot0Ms - 1_000n) },
      });
      assert.equal(rOldAsOf.status, 400);

      // 10. previewDeposit on closed vault -> 400
      const rClosedQuote = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_CLOSED}/read`,
        body: { quotes: [{ op: "previewDeposit", amount: "1000" }] },
      });
      assert.equal(rClosedQuote.status, 400);

      // 11. Empty ?cursor= across all paginated endpoints -> 400
      for (const emptyCursorUrl of [
        "/v1/vaults?cursor=",
        `/v1/vaults/${VAULT_DIRECT}/requests?cursor=`,
        `/v1/vaults/${VAULT_DIRECT}/claims?cursor=`,
      ]) {
        const rCur = await router.handleRequest({ method: "GET", url: emptyCursorUrl });
        assert.equal(rCur.status, 400, `Expected 400 for ${emptyCursorUrl}`);
      }

      // 12. Invalid status=bogus across all endpoints -> 400
      for (const bogusStatusUrl of [
        "/v1/vaults?status=bogus",
        `/v1/vaults/${VAULT_DIRECT}/requests?status=bogus`,
        `/v1/vaults/${VAULT_DIRECT}/claims?status=bogus`,
      ]) {
        const rStat = await router.handleRequest({ method: "GET", url: bogusStatusUrl });
        assert.equal(rStat.status, 400, `Expected 400 for ${bogusStatusUrl}`);
      }

      // 13. 405 Method Not Allowed includes RFC 9110 `allow` header
      const r405Get = await router.handleRequest({ method: "POST", url: "/v1/vaults" });
      assert.equal(r405Get.status, 405);
      assert.equal(r405Get.headers["allow"], "GET");

      const r405Post = await router.handleRequest({
        method: "GET",
        url: `/v1/vaults/${VAULT_DIRECT}/read`,
      });
      assert.equal(r405Post.status, 405);
      assert.equal(r405Post.headers["allow"], "POST");

      // 14. Oversized > 1 MiB body on createFetchHandler -> 413
      const oversizedBody = "a".repeat(1_048_577);
      const r413 = await fetchFn(`http://indexer.local/v1/vaults/${VAULT_DIRECT}/read`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversizedBody,
      });
      assert.equal(r413.status, 413);

      // 15. Closed/unhealthy DB returns 503 (NOT 500) on GET /v1/health/ready
      await db.close();
      const r503 = await router.handleRequest({ method: "GET", url: "/v1/health/ready" });
      assert.equal(r503.status, 503);
      assert.equal((r503.body as { status: string; dbHealthy: boolean }).status, "not_ready");
      assert.equal((r503.body as { status: string; dbHealthy: boolean }).dbHealthy, false);
    } finally {
      try {
        await db.close();
      } catch {
        // already closed above
      }
    }
  });
});

// ----------------------------------------------------------------------------
// Round-2 Adversarial Regression Suite (Track 1 & Track 2 Hardening)
// ----------------------------------------------------------------------------

describe("@cvs/indexer — Round-2 Adversarial Regression Suite (H-R2-1..2, M-R2-1..2, Read M1..M4, L1..L2)", () => {
  it("H-R2-1: enforces strict PositionSlotDatum authorization (rejects standalone overwrite, phantom slot injection, and cross-adapter hijack; allows legitimate spend+recreate)", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });

      const ADAPTER_A = ADAPTER_HASH;
      const ADAPTER_B = h28("63");
      const SLOT_ID_2 = h32("72");
      const PHANTOM_SLOT_ID = h32("79");
      const slot0 = 1_010_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_A, ADAPTER_B],
        },
      });
      const cfg = makeConfigDatum(VAULT_MANAGED, managedTerms);
      const state0 = makeStateDatum(VAULT_MANAGED, {
        sequence: 1n,
        idleAssets: 1_000_000n,
        economicSupply: 2_000_000n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 1n,
          deployedValue: 1_000_000n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [
            {
              slotId: SLOT_ID_1,
              adapterHash: ADAPTER_A,
              deployedPrincipal: 600_000n,
              deadlinePosixMs: null,
            },
            {
              slotId: SLOT_ID_2,
              adapterHash: ADAPTER_A,
              deployedPrincipal: 400_000n,
              deadlinePosixMs: null,
            },
          ],
        },
      });

      const initialState1Cbor = cborHex(pdInt(10n));
      const initialState2Cbor = cborHex(pdInt(20n));

      // Block 1: Genesis + open SLOT_ID_1 & SLOT_ID_2 at ADAPTER_A
      const txInit = h32("a0");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("a1"),
        height: 10100,
        transactions: [
          {
            txId: txInit,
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
                inlineDatumCbor: cborHex(encodeConfigDatum(cfg)),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 4_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(state0)),
              },
              {
                address: scriptAddr(ADAPTER_A),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_1,
                    adapterHash: ADAPTER_A,
                    adapterState: pdInt(10n),
                  }),
                ),
              },
              {
                address: scriptAddr(ADAPTER_A),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_2,
                    adapterHash: ADAPTER_A,
                    adapterState: pdInt(20n),
                  }),
                ),
              },
            ],
          },
        ],
      });

      const getSlot = (slotId: Hash32) =>
        db.sqlite
          .prepare(
            "SELECT adapter_hash, slot_utxo_ref, adapter_state_cbor, status FROM position_slots WHERE vault_id = ? AND slot_id = ?",
          )
          .get(VAULT_MANAGED, slotId) as
          | {
              adapter_hash: string;
              slot_utxo_ref: string | null;
              adapter_state_cbor: string | null;
              status: string;
            }
          | undefined;

      assert.deepEqual(
        { ...getSlot(SLOT_ID_1)! },
        {
          adapter_hash: ADAPTER_A,
          slot_utxo_ref: `${txInit}#2`,
          adapter_state_cbor: initialState1Cbor,
          status: "open",
        },
      );

      // 1) Standalone overwrite of open SLOT_ID_1 WITHOUT spending `${txInit}#2` -> REJECTED
      const txStandaloneSpoof = h32("a2");
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("a3"),
        height: 10101,
        transactions: [
          {
            txId: txStandaloneSpoof,
            inputs: [],
            outputs: [
              {
                address: scriptAddr(ADAPTER_A),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_1,
                    adapterHash: ADAPTER_A,
                    adapterState: pdInt(999n),
                  }),
                ),
              },
            ],
          },
        ],
      });
      assert.deepEqual(
        { ...getSlot(SLOT_ID_1)! },
        {
          adapter_hash: ADAPTER_A,
          slot_utxo_ref: `${txInit}#2`,
          adapter_state_cbor: initialState1Cbor,
          status: "open",
        },
      );

      // 2) Phantom slot injection + unspent cross-adapter hijack piggybacked on an unrelated continuing StateDatum tx -> BOTH REJECTED
      const txContinuingWithAttacks = h32("a4");
      const state1 = makeStateDatum(VAULT_MANAGED, {
        ...state0,
        sequence: 2n,
        idleAssets: 1_100_000n,
      });
      await ingestor.applyBlock({
        slot: slot0 + 2,
        blockHash: h32("a5"),
        height: 10102,
        transactions: [
          {
            txId: txContinuingWithAttacks,
            inputs: [{ transactionId: txInit, outputIndex: 1 }],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 4_100_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(state1)),
              },
              // Phantom slot ID not present in StateDatum.managed.positionSlots
              {
                address: scriptAddr(ADAPTER_A),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: PHANTOM_SLOT_ID,
                    adapterHash: ADAPTER_A,
                    adapterState: pdInt(777n),
                  }),
                ),
              },
              // Cross-adapter hijack attempt on SLOT_ID_1 at allowed ADAPTER_B
              {
                address: scriptAddr(ADAPTER_B),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_1,
                    adapterHash: ADAPTER_B,
                    adapterState: pdInt(888n),
                  }),
                ),
              },
            ],
          },
        ],
      });
      assert.equal(getSlot(PHANTOM_SLOT_ID), undefined);
      assert.deepEqual(
        { ...getSlot(SLOT_ID_1)! },
        {
          adapter_hash: ADAPTER_A,
          slot_utxo_ref: `${txInit}#2`,
          adapter_state_cbor: initialState1Cbor,
          status: "open",
        },
      );

      // 3) Cross-adapter hijack attempt even when spending SLOT_ID_2's existing UTxO and recreating at allowed ADAPTER_B -> REJECTED (never hijacked to ADAPTER_B)
      const txCrossAdapterSpend = h32("a6");
      await ingestor.applyBlock({
        slot: slot0 + 3,
        blockHash: h32("a7"),
        height: 10103,
        transactions: [
          {
            txId: txCrossAdapterSpend,
            inputs: [{ transactionId: txInit, outputIndex: 3 }],
            outputs: [
              {
                address: scriptAddr(ADAPTER_B),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_2,
                    adapterHash: ADAPTER_B,
                    adapterState: pdInt(666n),
                  }),
                ),
              },
            ],
          },
        ],
      });
      const slot2After = getSlot(SLOT_ID_2)!;
      assert.equal(slot2After.adapter_hash, ADAPTER_A);
      assert.notEqual(slot2After.slot_utxo_ref, `${txCrossAdapterSpend}#0`);
      assert.equal(slot2After.adapter_state_cbor, initialState2Cbor);
      assert.equal(slot2After.status, "closed");

      // 4) Legitimate spend of SLOT_ID_1's existing UTxO (`${txInit}#2`) + recreation at ADAPTER_A -> SUCCEEDS
      const txLegitUpdate = h32("a8");
      const updatedState1Cbor = cborHex(pdInt(42n));
      await ingestor.applyBlock({
        slot: slot0 + 4,
        blockHash: h32("a9"),
        height: 10104,
        transactions: [
          {
            txId: txLegitUpdate,
            inputs: [{ transactionId: txInit, outputIndex: 2 }],
            outputs: [
              {
                address: scriptAddr(ADAPTER_A),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(
                  encodePositionSlotDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    vaultId: VAULT_MANAGED,
                    slotId: SLOT_ID_1,
                    adapterHash: ADAPTER_A,
                    adapterState: pdInt(42n),
                  }),
                ),
              },
            ],
          },
        ],
      });
      assert.deepEqual(
        { ...getSlot(SLOT_ID_1)! },
        {
          adapter_hash: ADAPTER_A,
          slot_utxo_ref: `${txLegitUpdate}#0`,
          adapter_state_cbor: updatedState1Cbor,
          status: "open",
        },
      );
    } finally {
      await db.close();
    }
  });

  it("H-R2-2: Mode 1 OnChainSnapshot looks up exact pre-tx stateRef row so post-tx deposit delta is preserved", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 1_020_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
        fees: {
          entryBps: 0n,
          exitBps: 0n,
          managementBps: 0n,
          performanceBps: 0n,
          feeRecipient: FEE_ADDR,
        },
      });
      const cfg = makeConfigDatum(VAULT_MANAGED, managedTerms);
      const preTxState = makeStateDatum(VAULT_MANAGED, {
        sequence: 1n,
        idleAssets: 100n,
        economicSupply: 600n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 1n,
          deployedValue: 500n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [],
        },
      });

      // Block 1: Pre-tx StateDatum (`idle = 100`, `deployed = 500`) at `${txPre}#1`
      const txPre = h32("b0");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("b1"),
        height: 10200,
        transactions: [
          {
            txId: txPre,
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
                inlineDatumCbor: cborHex(encodeConfigDatum(cfg)),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_100n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(preTxState)),
              },
            ],
          },
        ],
      });

      // Block 2: Mode 1 deposit tx (+200 -> idle_after = 300) carrying OnChainSnapshot attesting pre-tx `${txPre}#1` (gross=600, net=600)
      const txDep = h32("b2");
      const postTxState = makeStateDatum(VAULT_MANAGED, {
        ...preTxState,
        sequence: 2n,
        idleAssets: 300n,
        economicSupply: 800n,
      });
      const mode1EnvHex = cborHex(
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: VAULT_MANAGED,
              denomAsset: { kind: "Ada" },
              basis: {
                kind: "OnChainSnapshot",
                stateRef: { transactionId: txPre, outputIndex: 1 },
              },
              validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
              grossAssets: 600n,
              totalLiabilities: 0n,
              netEquity: 600n,
            },
          ],
          evidence: pdBytes(""),
        }),
      );

      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("b3"),
        height: 10201,
        transactions: [
          {
            txId: txDep,
            inputs: [{ transactionId: txPre, outputIndex: 1 }],
            redeemers: [
              {
                tag: "withdraw",
                scriptHash: VALUATION_VALIDATOR,
                dataCbor: mode1EnvHex,
              },
            ],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_300n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(postTxState)),
              },
            ],
          },
        ],
      });

      // Verify nav_snapshots recorded pre-tx idle_assets === "100" (NOT post-tx "300"!)
      const snapRow = db.sqlite
        .prepare("SELECT basis_kind, basis_key, idle_assets, gross_assets, net_equity FROM nav_snapshots WHERE vault_id = ?")
        .get(VAULT_MANAGED) as
        | {
            basis_kind: string;
            basis_key: string;
            idle_assets: string;
            gross_assets: string;
            net_equity: string;
          }
        | undefined;
      assert.deepEqual(snapRow ? { ...snapRow } : undefined, {
        basis_kind: "onchain_snapshot",
        basis_key: `${txPre}#1`,
        idle_assets: "100",
        gross_assets: "600",
        net_equity: "600",
      });

      // Subsequent readVault must preserve the +200 deposit: deployedValue=500, grossAssets=800, netEquity=800!
      const readRes = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav"],
      });
      assert.equal(readRes.nav?.totals.idleAssets, "300");
      assert.equal(readRes.nav?.totals.deployedValue, "500");
      assert.equal(readRes.nav?.totals.grossAssets, "800");
      assert.equal(readRes.nav?.totals.netEquity, "800");
    } finally {
      await db.close();
    }
  });

  it("M-R2-1 & M-R2-2: skips unknown/malformed earlier claims in ValuationEnvelope AND indexes pre-tx valuationValidator envelope across ExecuteUpdate rotation", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });

      const VAL_V1 = VALUATION_VALIDATOR;
      const VAL_V2 = h28("69");
      const slot0 = 1_030_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTermsV1 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VAL_V1,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
      });
      const managedTermsV2 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VAL_V2,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
      });

      const cfgV1 = makeConfigDatum(VAULT_MANAGED, managedTermsV1, { configVersion: 1n });
      const cfgV2 = makeConfigDatum(VAULT_MANAGED, managedTermsV2, { configVersion: 2n });
      const state0 = makeStateDatum(VAULT_MANAGED, {
        configVersion: 1n,
        sequence: 0n,
        idleAssets: 100_000n,
        economicSupply: 800_000n,
        managed: {
          strategyNonce: 3n,
          deployedValue: 700_000n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [],
        },
      });

      const txInit = h32("c0");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("c1"),
        height: 10300,
        transactions: [
          {
            txId: txInit,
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
                  lovelace: 3_100_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(state0)),
              },
            ],
          },
        ],
      });

      // M-R2-1: ValuationEnvelope with unknown tag 99 + malformed tag 0 + malformed tag 1 BEFORE valid Tag-1 PortfolioNAV
      const validClaimPd = encodeValuationClaim({
        kind: "PortfolioNAV",
        vaultId: VAULT_MANAGED,
        denomAsset: { kind: "Ada" },
        basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
        validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
        grossAssets: 750_000n,
        totalLiabilities: 50_000n,
        netEquity: 700_000n,
      });
      const mixedEnvelopePd = pdConstr(0, [
        pdBytes(CVS_MAGIC_HEX),
        pdInt(CVS_WIRE_VERSION),
        pdList([
          pdConstr(99, [pdInt(1n)]),
          pdConstr(0, [pdBytes("deadbeef")]),
          pdConstr(1, [pdInt(42n)]),
          validClaimPd,
        ]),
        pdBytes(""),
      ]);

      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("c2"),
        height: 10301,
        transactions: [
          {
            txId: h32("c3"),
            inputs: [],
            outputs: [],
            redeemers: [
              {
                tag: "withdraw",
                scriptHash: VAL_V1,
                dataCbor: cborHex(mixedEnvelopePd),
              },
            ],
          },
        ],
      });

      const snap1 = db.sqlite
        .prepare("SELECT gross_assets, total_liabilities, net_equity, basis_key FROM nav_snapshots WHERE vault_id = ? ORDER BY id DESC LIMIT 1")
        .get(VAULT_MANAGED) as
        | { gross_assets: string; total_liabilities: string; net_equity: string; basis_key: string }
        | undefined;
      assert.deepEqual(snap1 ? { ...snap1 } : undefined, {
        gross_assets: "750000",
        total_liabilities: "50000",
        net_equity: "700000",
        basis_key: "3",
      });

      // M-R2-2: ExecuteUpdate rotating valuationValidator VAL_V1 -> VAL_V2 while carrying VAL_V1's fee-crystallization ValuationEnvelope
      const txRotate = h32("c4");
      const state1 = makeStateDatum(VAULT_MANAGED, {
        ...state0,
        configVersion: 2n,
        sequence: 1n,
      });
      const v1FeeCrystallizationEnv = cborHex(
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: VAULT_MANAGED,
              denomAsset: { kind: "Ada" },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
              validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
              grossAssets: 820_000n,
              totalLiabilities: 20_000n,
              netEquity: 800_000n,
            },
          ],
          evidence: pdBytes(""),
        }),
      );

      await ingestor.applyBlock({
        slot: slot0 + 2,
        blockHash: h32("c5"),
        height: 10302,
        transactions: [
          {
            txId: txRotate,
            inputs: [
              { transactionId: txInit, outputIndex: 0 },
              { transactionId: txInit, outputIndex: 1 },
            ],
            redeemers: [
              {
                tag: "withdraw",
                scriptHash: VAL_V1,
                dataCbor: v1FeeCrystallizationEnv,
              },
            ],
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
                inlineDatumCbor: cborHex(encodeConfigDatum(cfgV2)),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_100_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(state1)),
              },
            ],
          },
        ],
      });

      const snap2 = db.sqlite
        .prepare("SELECT gross_assets, total_liabilities, net_equity FROM nav_snapshots WHERE vault_id = ? ORDER BY id DESC LIMIT 1")
        .get(VAULT_MANAGED) as
        | { gross_assets: string; total_liabilities: string; net_equity: string }
        | undefined;
      assert.deepEqual(snap2 ? { ...snap2 } : undefined, {
        gross_assets: "820000",
        total_liabilities: "20000",
        net_equity: "800000",
      });

      // Subsequent block: retired VAL_V1 is NO LONGER authorized, while new VAL_V2 IS authorized
      const retiredEnv = cborHex(
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: VAULT_MANAGED,
              denomAsset: { kind: "Ada" },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
              validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
              grossAssets: 999_999n,
              totalLiabilities: 0n,
              netEquity: 999_999n,
            },
          ],
          evidence: pdBytes(""),
        }),
      );
      const v2Env = cborHex(
        encodeValuationEnvelope({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          claims: [
            {
              kind: "PortfolioNAV",
              vaultId: VAULT_MANAGED,
              denomAsset: { kind: "Ada" },
              basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
              validity: { validFrom: slot0Ms, validTo: slot0Ms + 300_000n },
              grossAssets: 850_000n,
              totalLiabilities: 0n,
              netEquity: 850_000n,
            },
          ],
          evidence: pdBytes(""),
        }),
      );
      await ingestor.applyBlock({
        slot: slot0 + 3,
        blockHash: h32("c6"),
        height: 10303,
        transactions: [
          {
            txId: h32("c7"),
            inputs: [],
            outputs: [],
            redeemers: [
              { tag: "withdraw", scriptHash: VAL_V1, dataCbor: retiredEnv },
              { tag: "withdraw", scriptHash: VAL_V2, dataCbor: v2Env },
            ],
          },
        ],
      });

      const allSnaps = db.sqlite
        .prepare("SELECT gross_assets FROM nav_snapshots WHERE vault_id = ? ORDER BY id ASC")
        .all(VAULT_MANAGED) as { gross_assets: string }[];
      assert.deepEqual(
        allSnaps.map((s) => s.gross_assets),
        ["750000", "820000", "850000"],
      );
    } finally {
      await db.close();
    }
  });

  it("Read Engine M1 & M2: blocks CIP-113 sc:<plBase> wildcard ownership leak & non-Inline PLB receiver (400), and rejects prototype keys in ?modes (400 INVALID_MODES)", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 1_040_000;
      const cip113Terms = makeBaseTerms();
      const cip113Cfg = makeConfigDatum(VAULT_CIP113, cip113Terms);
      const cip113State0 = makeStateDatum(VAULT_CIP113, {
        sequence: 0n,
        idleAssets: 10_000_000n,
        economicSupply: 10_000_000n,
      });
      const shareNftHex = `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL_113}`;

      // Block 1: CIP-113 Vault genesis
      const txInit = h32("d0");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("d1"),
        height: 10400,
        transactions: [
          {
            txId: txInit,
            inputs: [],
            outputs: [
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
                inlineDatumCbor: cborHex(encodeStateDatum(cip113State0)),
              },
            ],
          },
        ],
      });

      // Block 2: Bob submits two requests (one stays open, one will settle into an unclaimed claim)
      const txReqs = h32("d2");
      const bobReq: RequestDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        recovery: {
          vaultId: VAULT_CIP113,
          controller: { kind: "Key", vkh: BOB_VKH },
          refundAddress: BOB_PLB_ADDR,
          deadlinePosixMs: 1_800_000_000_000n,
        },
        economicBody: {
          configVersion: 1n,
          kind: "DepositExactGross",
          offered: 2_000_000n,
          minimumOutput: 1_500_000n,
          receiver: BOB_PLB_ADDR,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_000_000n,
          settlerFee: 500_000n,
          allowPartialFill: false,
          epochId: null,
        },
      };
      await ingestor.applyBlock({
        slot: slot0 + 1,
        blockHash: h32("d3"),
        height: 10401,
        transactions: [
          {
            txId: txReqs,
            inputs: [],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(bobReq)),
              },
              {
                address: requestEscrowAddress(PL_BASE, MODULES_V1.requestGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 2_000_000n },
                },
                inlineDatumCbor: cborHex(
                  encodeRequestEscrowDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    pairOutputIndex: 0,
                    recovery: bobReq.recovery,
                  }),
                ),
              },
              {
                address: scriptAddr(MODULES_V1.requestGuard),
                value: { lovelace: 2_500_000n },
                inlineDatumCbor: cborHex(encodeRequestDatum(bobReq)),
              },
              {
                address: requestEscrowAddress(PL_BASE, MODULES_V1.requestGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${UNDERLYING_POLICY}.${UNDERLYING_NAME}`]: 2_000_000n },
                },
                inlineDatumCbor: cborHex(
                  encodeRequestEscrowDatum({
                    magic: CVS_MAGIC_HEX,
                    wireVersion: CVS_WIRE_VERSION,
                    pairOutputIndex: 2,
                    recovery: bobReq.recovery,
                  }),
                ),
              },
            ],
          },
        ],
      });

      // Block 3: Settle Bob's first request into an unclaimed ClaimDatum at BOB_PLB_ADDR
      const txSettle = h32("d4");
      const cip113State1 = makeStateDatum(VAULT_CIP113, {
        ...cip113State0,
        sequence: 1n,
        idleAssets: 12_000_000n,
        economicSupply: 11_990_000n,
      });
      const bobClaim: ClaimDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_CIP113,
        requestRef: { transactionId: txReqs, outputIndex: 0 },
        stateRef: { transactionId: txInit, outputIndex: 1 },
        asset: { kind: "NativeAsset", policy: SHARE_POLICY_113, name: shareNftHex },
        economicQuantity: 1_990_000n,
        receiver: BOB_PLB_ADDR,
        carriedLovelace: 2_000_000n,
      };
      await ingestor.applyBlock({
        slot: slot0 + 2,
        blockHash: h32("d5"),
        height: 10402,
        transactions: [
          {
            txId: txSettle,
            inputs: [
              { transactionId: txInit, outputIndex: 1 },
              { transactionId: txReqs, outputIndex: 0 },
              { transactionId: txReqs, outputIndex: 1 },
            ],
            redeemers: [
              {
                tag: "spend",
                inputRef: `${txReqs}#0`,
                data: encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: MODULES_V1.batchLogic! }),
              },
              {
                tag: "withdraw",
                scriptHash: MODULES_V1.batchLogic!,
                data: encodeBatchLogicRedeemer({
                  magic: CVS_MAGIC_HEX,
                  wireVersion: CVS_WIRE_VERSION,
                  vaultId: VAULT_CIP113,
                  stateInputRef: { transactionId: txInit, outputIndex: 1 },
                  stateOutput: 0,
                  entries: [
                    {
                      requestRef: { transactionId: txReqs, outputIndex: 0 },
                      outputIndex: 1,
                      remainderOutput: null,
                      topupLovelace: 0n,
                    },
                  ],
                  settlerRewardOutput: null,
                }),
              },
            ],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: { [`${VAULT_CIP113}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(cip113State1)),
              },
              {
                address: scriptAddr(MODULES_V1.claimScript!),
                value: { lovelace: 2_000_000n },
                inlineDatumCbor: cborHex(encodeClaimDatum(bobClaim)),
              },
            ],
          },
        ],
      });

      // Sanity check: Bob sees 1 open request and 1 unclaimed claim
      const bobOwn = await client.readVault(VAULT_CIP113, {
        include: ["ownership"],
        owner: `vk:${BOB_VKH}`,
      });
      assert.equal(bobOwn.ownership?.requests.length, 1);
      assert.equal(bobOwn.ownership?.claims.length, 1);

      // M1a: Querying with owner="sc:<PL_BASE>" MUST NOT leak Bob's requests or claims!
      const plbWildcardOwn = await client.readVault(VAULT_CIP113, {
        include: ["ownership"],
        owner: `sc:${PL_BASE}`,
      });
      assert.equal(plbWildcardOwn.ownership?.balance, "0");
      assert.equal(plbWildcardOwn.ownership?.requests.length, 0);
      assert.equal(plbWildcardOwn.ownership?.claims.length, 0);

      // M1b: Enterprise PLB receiver (Script(PL_BASE) without Inline stake cred) returns 400 INVALID_CIP113_RECEIVER_ADDRESS
      const entPlbBech32 = encodeAddressBech32(0, ENTERPRISE_PLB_ADDR);
      const rBadReceiver = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_CIP113}/read`,
        body: {
          include: ["ownership"],
          owner: `vk:${ALICE_VKH}`,
          receiver: entPlbBech32,
        },
      });
      assert.equal(rBadReceiver.status, 400);
      assert.equal((rBadReceiver.body as { error: string }).error, "INVALID_CIP113_RECEIVER_ADDRESS");

      // M2: Prototype property keys in ?modes return 400 INVALID_MODES (never 200)
      for (const badModes of ["sync_entry,toString", "constructor", "__proto__"]) {
        const rModes = await router.handleRequest({
          method: "GET",
          url: `/v1/vaults?modes=${encodeURIComponent(badModes)}`,
        });
        assert.equal(rModes.status, 400, `Expected 400 for modes=${badModes}`);
        assert.equal((rModes.body as { error: string }).error, "INVALID_MODES");
      }

      // Valid modes filter still returns 200
      const rValidModes = await router.handleRequest({
        method: "GET",
        url: "/v1/vaults?modes=sync_entry,async_exit",
      });
      assert.equal(rValidModes.status, 200);
    } finally {
      await db.close();
    }
  });

  it("Read Engine M3: spent Mode 1 onchain_snapshot does not shadow fresh Mode 2 pull_oracle AND Mode 1 preserves negative signed deployedValue without clamping to 0", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const VAULT_MANAGED_NEG = h28("c8");
      const slot0 = 1_050_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms1 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
        fees: {
          entryBps: 0n,
          exitBps: 0n,
          managementBps: 0n,
          performanceBps: 0n,
          feeRecipient: FEE_ADDR,
        },
      });
      const managedTerms2 = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: "6e435653" },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
        fees: {
          entryBps: 0n,
          exitBps: 0n,
          managementBps: 0n,
          performanceBps: 0n,
          feeRecipient: FEE_ADDR,
        },
      });

      const state1_0 = makeStateDatum(VAULT_MANAGED, {
        sequence: 1n,
        idleAssets: 1_000n,
        economicSupply: 5_000n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 5n,
          deployedValue: 4_000n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [],
        },
      });
      const stateNeg0 = makeStateDatum(VAULT_MANAGED_NEG, {
        sequence: 1n,
        idleAssets: 1_000n,
        economicSupply: 700n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 1n,
          deployedValue: -300n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [],
        },
      });

      const txInit = h32("e0");
      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("e1"),
        height: 10500,
        transactions: [
          {
            txId: txInit,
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
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED, managedTerms1))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_001_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(state1_0)),
              },
              {
                address: scriptAddr(MODULES_V1.configGuard),
                value: {
                  lovelace: 3_000_000n,
                  assets: {
                    [`${VAULT_MANAGED_NEG}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_POLICY}.${VAULT_MANAGED_NEG}`]: 1n,
                  },
                },
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED_NEG, managedTerms2))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_001_000n,
                  assets: { [`${VAULT_MANAGED_NEG}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(stateNeg0)),
              },
            ],
          },
        ],
      });

      // M3a: Ingest valid Mode 2 pull_oracle at slot0 + 1
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "5",
        strategyNonce: 5n,
        asOfSlot: slot0 + 1,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        grossAssets: 4_000n,
        totalLiabilities: 0n,
        netEquity: 4_000n,
        provenance: "pull_oracle",
        envelopeCbor: "cafe02",
      });

      // Advance VAULT_MANAGED state to `${txMove}#0` (spending `${txInit}#1`, idle=1200, same strategyNonce=5)
      const txMove = h32("e2");
      await ingestor.applyBlock({
        slot: slot0 + 2,
        blockHash: h32("e3"),
        height: 10502,
        transactions: [
          {
            txId: txMove,
            inputs: [{ transactionId: txInit, outputIndex: 1 }],
            outputs: [
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 3_001_200n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(
                  encodeStateDatum(
                    makeStateDatum(VAULT_MANAGED, {
                      ...state1_0,
                      sequence: 2n,
                      idleAssets: 1_200n,
                    }),
                  ),
                ),
              },
            ],
          },
        ],
      });

      // Ingest a spent Mode 1 onchain_snapshot (referencing SPENT `${txInit}#1`) at a NEWER slot (slot0 + 2)
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "onchain_snapshot",
        basisKey: `${txInit}#1`,
        strategyNonce: 5n,
        asOfSlot: slot0 + 2,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        idleAssets: 1_000n,
        grossAssets: 9_999n,
        totalLiabilities: 0n,
        netEquity: 9_999n,
        provenance: "onchain_valuation",
        envelopeCbor: "dead01",
      });

      // Read engine MUST serve the still-valid Mode 2 pull_oracle (NOT shadowed by spent Mode 1!)
      const mode2Read = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "context"],
      });
      assert.equal(mode2Read.nav?.provenance, "pull_oracle");
      assert.equal(mode2Read.nav?.staleness.isStale, false);
      assert.equal(mode2Read.nav?.totals.deployedValue, "4000");
      assert.equal(mode2Read.nav?.totals.grossAssets, "5200");
      assert.equal(mode2Read.nav?.totals.netEquity, "5200");
      assert.equal(mode2Read.context?.valuationEnvelopeCbor, "cafe02");

      // M3b: Mode 1 snapshot with snapGross (700) < snapIdle (1000) preserves signed deployedValue === "-300" (NOT clamped to "0"!)
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED_NEG,
        basisKind: "onchain_snapshot",
        basisKey: `${txInit}#3`,
        strategyNonce: 1n,
        asOfSlot: slot0,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 300_000n),
        idleAssets: 1_000n,
        grossAssets: 700n,
        totalLiabilities: 0n,
        netEquity: 700n,
        provenance: "onchain_valuation",
        envelopeCbor: "feed03",
      });

      const negRead = await client.readVault(VAULT_MANAGED_NEG, {
        asOfPosixMs: Number(slot0Ms + 10_000n),
        include: ["nav", "context"],
      });
      assert.equal(negRead.nav?.staleness.isStale, false);
      assert.equal(negRead.nav?.totals.idleAssets, "1000");
      assert.equal(negRead.nav?.totals.deployedValue, "-300");
      assert.equal(negRead.nav?.totals.grossAssets, "700");
      assert.equal(negRead.nav?.totals.netEquity, "700");
      assert.equal(negRead.context?.valuationEnvelopeCbor, "feed03");
    } finally {
      await db.close();
    }
  });

  it("Read Engine M4, L1 & L2: unifies lastFeeTimestamp clamping across GET /vaults/{id}, GET /nav, POST /read, clears stale valuationEnvelopeCbor, and enforces 413 PAYLOAD_TOO_LARGE on direct router.handleRequest", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 1_060_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
      });
      // Tip slot time `slot0Ms` precedes `lastFeeTimestamp` (`slot0Ms + 200_000n`)
      const futureFeeState = makeStateDatum(VAULT_MANAGED, {
        sequence: 1n,
        idleAssets: 1_000_000n,
        economicSupply: 5_000_000n,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: slot0Ms + 200_000n,
          hwmNum: 1n,
          hwmDen: 1n,
        },
        managed: {
          strategyNonce: 1n,
          deployedValue: 4_000_000n,
          liabilities: 0n,
          navAnchorNum: 1n,
          navAnchorDen: 1n,
          positionSlots: [],
        },
      });

      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("f0"),
        height: 10600,
        transactions: [
          {
            txId: h32("f1"),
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
                inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(VAULT_MANAGED, managedTerms))),
              },
              {
                address: scriptAddr(MODULES_V1.stateGuard),
                value: {
                  lovelace: 4_000_000n,
                  assets: { [`${VAULT_MANAGED}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: cborHex(encodeStateDatum(futureFeeState)),
              },
            ],
          },
        ],
      });

      // Snapshot valid only up to slot0Ms + 100_000n (would look fresh at raw slot0Ms, but EXPIRED at clamped lastFeeTimestamp = slot0Ms + 200_000n!)
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "1",
        strategyNonce: 1n,
        asOfSlot: slot0,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 100_000n),
        grossAssets: 4_000_000n,
        totalLiabilities: 0n,
        netEquity: 4_000_000n,
        provenance: "pull_oracle",
        envelopeCbor: "beef1234",
      });

      // M4 + L1: All three endpoints agree on staleness.isStale === true AND POST /read clears valuationEnvelopeCbor to null
      const vaultDetail = await client.getVault(VAULT_MANAGED);
      const navDirect = await client.getNav(VAULT_MANAGED);
      const readDefault = await client.readVault(VAULT_MANAGED, {
        include: ["nav", "context"],
      });

      assert.equal(vaultDetail.nav.staleness.isStale, true);
      assert.equal(navDirect.staleness.isStale, true);
      assert.equal(readDefault.nav?.staleness.isStale, true);
      assert.equal(readDefault.context?.valuationEnvelopeCbor, null);

      // L1 explicit validity check: fresh snapshot returns envelopeCbor, expired asOfPosixMs clears it to null
      await ingestor.ingestNavSnapshot({
        vaultId: VAULT_MANAGED,
        basisKind: "strategy_nonce_external",
        basisKey: "1",
        strategyNonce: 1n,
        asOfSlot: slot0,
        validFrom: Number(slot0Ms + 150_000n),
        validTo: Number(slot0Ms + 250_000n),
        grossAssets: 4_000_000n,
        totalLiabilities: 0n,
        netEquity: 4_000_000n,
        provenance: "pull_oracle",
        envelopeCbor: "aa55aa55",
      });

      const freshExplicit = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 220_000n),
        include: ["nav", "context"],
      });
      assert.equal(freshExplicit.nav?.staleness.isStale, false);
      assert.equal(freshExplicit.context?.valuationEnvelopeCbor, "aa55aa55");

      const expiredExplicit = await client.readVault(VAULT_MANAGED, {
        asOfPosixMs: Number(slot0Ms + 260_000n),
        include: ["nav", "context"],
      });
      assert.equal(expiredExplicit.nav?.staleness.isStale, true);
      assert.equal(expiredExplicit.context?.valuationEnvelopeCbor, null);

      // L2: Direct router.handleRequest with oversized string body enforces 413 PAYLOAD_TOO_LARGE
      const oversizedString = "z".repeat(1_048_577);
      const direct413 = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_MANAGED}/read`,
        body: oversizedString,
      });
      assert.equal(direct413.status, 413);
      assert.equal((direct413.body as { error: string }).error, "PAYLOAD_TOO_LARGE");
    } finally {
      await db.close();
    }
  });

  it("gates maxWipeoutRedeem on syncNavValid only for non-oracle-free Closing(_, false) ManagedVaults", async () => {
    const db = new CvsIndexerDb(":memory:");
    try {
      const vaultNonOracleFree = h28("d1");
      const vaultEmptyManaged = h28("d2");
      const vaultInsolvent = h28("d3");
      const vaultClosingInsolvent = h28("d4");

      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        slotConfig: CARDANO_SLOT_CONFIGS.preprod,
        trackedVaults: [
          vaultNonOracleFree,
          vaultEmptyManaged,
          vaultInsolvent,
          vaultClosingInsolvent,
        ],
        trackedFactories: [FACTORY_POLICY],
      });
      const router = createIndexerRouter(ingestor);
      const client = new CvsClient({
        baseUrl: "http://indexer.local",
        fetchFn: createFetchHandler(router),
      });

      const slot0 = 1_070_000;
      const slot0Ms = slotToPosixMs(BigInt(slot0), CARDANO_SLOT_CONFIGS.preprod);

      const managedTerms = makeBaseTerms({
        underlying: { kind: "Ada" },
        underlyingCip113: null,
        shareProfile: { kind: "Cip68Default", label: SHARE_LABEL_MANAGED },
        accountingProfile: {
          kind: "ManagedVault",
          valuationValidator: VALUATION_VALIDATOR,
          maxValuationAgeMs: 300_000n,
          maxNavDeviationBps: 500n,
          allowedAdapters: [ADAPTER_HASH],
        },
        fees: {
          entryBps: 0n,
          exitBps: 0n,
          managementBps: 0n,
          performanceBps: 0n,
          feeRecipient: FEE_ADDR,
        },
      });

      const mkVaultOutputs = (vaultId: Hash28, state: StateDatum) => [
        {
          address: scriptAddr(MODULES_V1.configGuard),
          value: {
            lovelace: 3_000_000n,
            assets: {
              [`${vaultId}.${TOKEN_CONFIG_HEX}`]: 1n,
              [`${FACTORY_POLICY}.${vaultId}`]: 1n,
            },
          },
          inlineDatumCbor: cborHex(encodeConfigDatum(makeConfigDatum(vaultId, managedTerms))),
        },
        {
          address: scriptAddr(MODULES_V1.stateGuard),
          value: {
            lovelace: 3_000_000n,
            assets: { [`${vaultId}.${TOKEN_STATE_HEX}`]: 1n },
          },
          inlineDatumCbor: cborHex(encodeStateDatum(state)),
        },
      ];

      await ingestor.applyBlock({
        slot: slot0,
        blockHash: h32("d0"),
        height: 10700,
        transactions: [
          {
            txId: h32("d1"),
            inputs: [],
            outputs: mkVaultOutputs(
              vaultNonOracleFree,
              makeStateDatum(vaultNonOracleFree, {
                sequence: 1n,
                health: { kind: "Closing", closeAfter: slot0Ms - 1_000n, insolvent: false },
                idleAssets: 0n,
                economicSupply: 5_000_000n,
                fees: {
                  owedFees: 0n,
                  feeMgmtRem: 0n,
                  lastFeeTimestamp: slot0Ms,
                  hwmNum: 1n,
                  hwmDen: 1n,
                },
                managed: {
                  strategyNonce: 1n,
                  deployedValue: 100n,
                  liabilities: 200n,
                  navAnchorNum: 1n,
                  navAnchorDen: 1n,
                  positionSlots: [],
                },
              }),
            ),
          },
          {
            txId: h32("d2"),
            inputs: [],
            outputs: mkVaultOutputs(
              vaultEmptyManaged,
              makeStateDatum(vaultEmptyManaged, {
                sequence: 1n,
                health: { kind: "Closing", closeAfter: slot0Ms - 1_000n, insolvent: false },
                idleAssets: 0n,
                economicSupply: 5_000_000n,
                fees: {
                  owedFees: 0n,
                  feeMgmtRem: 0n,
                  lastFeeTimestamp: slot0Ms,
                  hwmNum: 1n,
                  hwmDen: 1n,
                },
                managed: {
                  strategyNonce: 1n,
                  deployedValue: 0n,
                  liabilities: 0n,
                  navAnchorNum: 1n,
                  navAnchorDen: 1n,
                  positionSlots: [],
                },
              }),
            ),
          },
          {
            txId: h32("d3"),
            inputs: [],
            outputs: mkVaultOutputs(
              vaultInsolvent,
              makeStateDatum(vaultInsolvent, {
                sequence: 1n,
                health: { kind: "Insolvent" },
                idleAssets: 0n,
                economicSupply: 5_000_000n,
                fees: {
                  owedFees: 0n,
                  feeMgmtRem: 0n,
                  lastFeeTimestamp: slot0Ms,
                  hwmNum: 1n,
                  hwmDen: 1n,
                },
                managed: {
                  strategyNonce: 1n,
                  deployedValue: 100n,
                  liabilities: 200n,
                  navAnchorNum: 1n,
                  navAnchorDen: 1n,
                  positionSlots: [],
                },
              }),
            ),
          },
          {
            txId: h32("d4"),
            inputs: [],
            outputs: mkVaultOutputs(
              vaultClosingInsolvent,
              makeStateDatum(vaultClosingInsolvent, {
                sequence: 1n,
                health: { kind: "Closing", closeAfter: slot0Ms + 60_000n, insolvent: true },
                idleAssets: 0n,
                economicSupply: 5_000_000n,
                fees: {
                  owedFees: 0n,
                  feeMgmtRem: 0n,
                  lastFeeTimestamp: slot0Ms,
                  hwmNum: 1n,
                  hwmDen: 1n,
                },
                managed: {
                  strategyNonce: 1n,
                  deployedValue: 100n,
                  liabilities: 200n,
                  navAnchorNum: 1n,
                  navAnchorDen: 1n,
                  positionSlots: [],
                },
              }),
            ),
          },
        ],
      });

      const asOfMs = Number(slot0Ms + 5_000n);

      // 1. Non-oracle-free Closing(_, false) ManagedVault with stale NAV -> maxWipeoutRedeem MUST be "0"
      const staleClosing = await client.readVault(vaultNonOracleFree, {
        asOfPosixMs: asOfMs,
        include: ["nav", "maxLimits"],
      });
      assert.equal(staleClosing.nav?.staleness.isStale, true);
      assert.equal(staleClosing.maxLimits?.maxWipeoutRedeem, "0");

      // Once a fresh NAV snapshot is ingested (netEquity <= 0), maxWipeoutRedeem opens up
      await ingestor.ingestNavSnapshot({
        vaultId: vaultNonOracleFree,
        basisKind: "strategy_nonce_external",
        basisKey: "1",
        strategyNonce: 1n,
        asOfSlot: slot0,
        validFrom: Number(slot0Ms),
        validTo: Number(slot0Ms + 100_000n),
        grossAssets: 100n,
        totalLiabilities: 200n,
        netEquity: -100n,
        provenance: "pull_oracle",
        envelopeCbor: "aabbccdd",
      });
      const freshClosing = await client.readVault(vaultNonOracleFree, {
        asOfPosixMs: asOfMs,
        include: ["nav", "maxLimits"],
      });
      assert.equal(freshClosing.nav?.staleness.isStale, false);
      assert.equal(freshClosing.maxLimits?.maxWipeoutRedeem, "5000000");

      // 2. Oracle-free empty Closing(_, false) ManagedVault still returns positive limit even with stale NAV
      const emptyClosing = await client.readVault(vaultEmptyManaged, {
        asOfPosixMs: asOfMs,
        include: ["nav", "maxLimits"],
      });
      assert.equal(emptyClosing.nav?.staleness.isStale, true);
      assert.equal(emptyClosing.maxLimits?.maxWipeoutRedeem, "5000000");

      // 3. Oracle-free Insolvent ManagedVault still returns positive limit even with stale NAV
      const insolventRead = await client.readVault(vaultInsolvent, {
        asOfPosixMs: asOfMs,
        include: ["nav", "maxLimits"],
      });
      assert.equal(insolventRead.nav?.staleness.isStale, true);
      assert.equal(insolventRead.maxLimits?.maxWipeoutRedeem, "5000000");

      // 4. Oracle-free Closing(_, true) ManagedVault still returns positive limit even with stale NAV
      const closingInsolventRead = await client.readVault(vaultClosingInsolvent, {
        asOfPosixMs: asOfMs,
        include: ["nav", "maxLimits"],
      });
      assert.equal(closingInsolventRead.nav?.staleness.isStale, true);
      assert.equal(closingInsolventRead.maxLimits?.maxWipeoutRedeem, "5000000");
    } finally {
      await db.close();
    }
  });
});
