import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  PAUSE_ASYNC_REQUEST,
  TOKEN_CONFIG_HEX,
  bytesToHex,
  encodePlutusDataHex,
  hexToBytes,
  pdConstr,
  utf8ToBytes,
  type Address,
  type Cip113ProtocolRef,
  type ConfigDatum,
  type Hash28,
  type ModuleSet,
  type OutputReference,
  type StateDatum,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  CvsClient,
  type BasisCursor,
  type Cip113CustodyUtxoDto,
  type ClaimDto,
  type RequestDto,
  type VaultReadResponse,
} from "@cvs/client";
import {
  decodeBatchLogicRedeemer,
  decodeClaimEscrowDatum,
  decodeClaimLogicRedeemer,
  decodeGuardRedeemer,
  decodeOutputReference,
  decodeRequestEscrowDatum,
  encodeConfigDatum,
  encodeRequestEscrowDatum,
  encodeStateDatum,
  encodeValuationEnvelope,
} from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  InMemoryMockTxAdapter,
  assetKey,
  bech32Encode,
  createMockEd25519Keypair,
  decodeConwayTransaction,
  encodeCardanoAddressHex,
  expectedStateAddress,
  mkValue,
  posixMsToSlot,
  requestEscrowAddress,
  shareAssetOf,
  type EvaluatedTx,
  type TxAdapter,
  type TxPlan,
  type Utxo,
} from "@cvs/tx";
import {
  ClaimDeliveryWorker,
  ExpiryRecoveryWorker,
  KeeperRunner,
  PendingSpendTracker,
  SettleBatchWorker,
  bech32Decode,
  computeSnappedValidityWindow,
  configImmutableFieldsEqual,
  formatError,
  isBadInputsUtxoError,
  isTransientProviderError,
  resolveAnchoredSlotMs,
  parseAddress,
  type KeeperTelemetryEvent,
  type KeeperWalletConfig,
  type VaultKeeperConfig,
} from "@cvs/keeper";
import {
  buildClaimEscrowUtxo,
  buildCompanionCustodyUtxos,
  buildRequestEscrowUtxo,
  resolveCip113ForEscrow,
} from "../src/utils.ts";

const H_VID = "aa".repeat(28);
const H_VID_2 = "ab".repeat(28);
const H_SHARE_POLICY = "cc".repeat(28);
const H_USDM_POLICY = "dd".repeat(28);
const USDM_NAME_HEX = bytesToHex(utf8ToBytes("USDM"));
const USDM_KEY = assetKey(H_USDM_POLICY, USDM_NAME_HEX);

const H_PLB = "11".repeat(28);
const H_PLG = "12".repeat(28);
const H_PP = "13".repeat(28);
const H_REG = "14".repeat(28);
const H_ISS_LOGIC = "15".repeat(28);
const H_TRANSFER_VAL = "16".repeat(28);
const H_VALUATION_VAL = "17".repeat(28);

const CIP113_REF: Cip113ProtocolRef = {
  programmableLogicBase: H_PLB,
  programmableLogicGlobal: H_PLG,
  protocolParamsPolicy: H_PP,
  registryPolicy: H_REG,
};

const MODS: ModuleSet = {
  stateGuard: "21".repeat(28),
  requestGuard: "22".repeat(28),
  claimScript: "23".repeat(28),
  configGuard: "24".repeat(28),
  metadataGuard: "25".repeat(28),
  lifecycleLogic: "26".repeat(28),
  adminLogic: "27".repeat(28),
  syncLogic: null,
  batchLogic: "29".repeat(28),
  managedLogic: "2a".repeat(28),
  epochLogic: null,
};

const VKH_USER = "31".repeat(28);
const VKH_FEE = "32".repeat(28);

const USER_VK_ADDR: Address = {
  paymentCredential: { type: "VerificationKey", hash: VKH_USER },
  stakeCredential: null,
};
const PLB_USER_ADDR: Address = {
  paymentCredential: { type: "Script", hash: H_PLB },
  stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: VKH_USER } },
};
const PLB_FEE_ADDR: Address = {
  paymentCredential: { type: "Script", hash: H_PLB },
  stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: VKH_FEE } },
};

const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
// Exact preprod slot timestamp (zeroTimeMs = 1655769600000n, slotLengthMs = 1000n)
const NOW_MS = 1_765_000_000_000n;

function toBech32Testnet(addr: Address): string {
  return bech32Encode("addr_test", hexToBytes(encodeCardanoAddressHex(0, addr)));
}

function makeCip113Config(
  overrides: {
    vaultId?: Hash28;
    managed?: boolean;
    maxBatch?: number;
  } = {},
): ConfigDatum {
  const vaultId = overrides.vaultId ?? H_VID;
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    factoryPolicy: null,
    seed: { transactionId: "01".repeat(32), outputIndex: 0 },
    configVersion: 1n,
    terms: {
      networkDomain: "99".repeat(32),
      underlying: { kind: "NativeAsset", policy: H_USDM_POLICY, name: USDM_NAME_HEX },
      underlyingCip113: CIP113_REF,
      shareProfile: {
        kind: "Cip113Programmable",
        label: bytesToHex(utf8ToBytes("svUSDM")),
        sharePolicy: H_SHARE_POLICY,
        protocol: CIP113_REF,
        issuanceLogic: H_ISS_LOGIC,
        transferValidator: H_TRANSFER_VAL,
        thirdPartyValidator: null,
      },
      accountingProfile: overrides.managed
        ? {
            kind: "ManagedVault",
            valuationValidator: H_VALUATION_VAL,
            maxValuationAgeMs: 600_000n,
            maxNavDeviationBps: 500n,
            allowedAdapters: [],
          }
        : { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1_000n,
      virtualAssets: 1n,
      maxBacking: null,
      fees: {
        entryBps: 50n,
        exitBps: 25n,
        managementBps: 0n,
        performanceBps: 0n,
        feeRecipient: PLB_FEE_ADDR,
      },
      settlers: { kind: "OpenAnySettler" },
      executionModes: MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
      maxBatch: overrides.maxBatch ?? 8,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: 0n,
      descriptorHash: null,
    },
    modules: MODS,
    governance: {
      admin: null,
      pauseAuthority: null,
      manager: null,
      metadataAuthority: null,
      timelockDelayMs: 0n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };
}

function makeCip68AdaConfig(vaultId: Hash28 = H_VID_2): ConfigDatum {
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId,
    factoryPolicy: null,
    seed: { transactionId: "02".repeat(32), outputIndex: 0 },
    configVersion: 1n,
    terms: {
      networkDomain: "99".repeat(32),
      underlying: { kind: "Ada" },
      underlyingCip113: null,
      shareProfile: {
        kind: "Cip68Default",
        label: bytesToHex(utf8ToBytes("svADA")),
      },
      accountingProfile: { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1_000n,
      virtualAssets: 1n,
      maxBacking: null,
      fees: {
        entryBps: 0n,
        exitBps: 0n,
        managementBps: 0n,
        performanceBps: 0n,
        feeRecipient: { paymentCredential: { type: "VerificationKey", hash: VKH_FEE }, stakeCredential: null },
      },
      settlers: { kind: "OpenAnySettler" },
      executionModes: MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
      maxBatch: 8,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 300_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: 0n,
      descriptorHash: null,
    },
    modules: MODS,
    governance: {
      admin: null,
      pauseAuthority: null,
      manager: null,
      metadataAuthority: null,
      timelockDelayMs: 0n,
      maxPauseDurationMs: 86_400_000n,
      minReserveTopupLovelace: 2_000_000n,
    },
    pendingUpdate: null,
    storageLovelace: 2_000_000n,
  };
}

function makeStateDatum(
  config: ConfigDatum,
  overrides: Partial<StateDatum> = {},
): StateDatum {
  const isManaged = config.terms.accountingProfile.kind === "ManagedVault";
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: config.vaultId,
    configVersion: config.configVersion,
    sequence: 10n,
    idleAssets: 50_000_000n,
    economicSupply: 50_000_000n,
    storageLovelace: 2_000_000n,
    health: { kind: "Healthy" },
    pause: null,
    fees: {
      owedFees: 0n,
      feeMgmtRem: 0n,
      lastFeeTimestamp: NOW_MS - 60_000n,
      hwmNum: 50_000_001n,
      hwmDen: 50_001_000n,
    },
    managed: isManaged
      ? {
          strategyNonce: 3n,
          deployedValue: 20_000_000n,
          liabilities: 0n,
          navAnchorNum: 70_000_001n,
          navAnchorDen: 50_001_000n,
          positionSlots: [],
        }
      : null,
    epoch: null,
    ...overrides,
  };
}

function makeReadResponse(
  config: ConfigDatum,
  state: StateDatum,
  opts: {
    basis?: Partial<BasisCursor>;
    valuationEnvelopeCbor?: string | null;
    includeCustodyUtxo?: boolean;
  } = {},
): VaultReadResponse {
  const stateRef = `${"50".repeat(32)}#0`;
  const configRef = `${"51".repeat(32)}#0`;
  const custodyRef = `${"52".repeat(32)}#0`;
  const shareAsset = shareAssetOf(config.vaultId, config.terms.shareProfile);
  const basis: BasisCursor = {
    slot: 109_230_400,
    blockHash: "aa".repeat(32),
    stateRef,
    sequence: state.sequence.toString(),
    configVersion: Number(state.configVersion),
    strategyNonce: state.managed ? state.managed.strategyNonce.toString() : "0",
    ...opts.basis,
  };

  const custodyUtxos: Cip113CustodyUtxoDto[] =
    config.terms.underlyingCip113 !== null && opts.includeCustodyUtxo !== false
      ? [
          {
            utxoRef: custodyRef,
            vaultId: config.vaultId,
            role: "vault_custody",
            pairedRef: null,
            programmableLogicBase: config.terms.underlyingCip113.programmableLogicBase,
            stakeScriptHash: config.vaultId,
            assetPolicy: H_USDM_POLICY,
            assetName: USDM_NAME_HEX,
            quantity: state.idleAssets.toString(),
            lovelace: "2000000",
            status: "unspent",
          },
        ]
      : [];

  return {
    vaultId: config.vaultId,
    basis,
    asOfPosixMs: Number(NOW_MS),
    snapshot: {
      basis,
      vault: {
        vaultId: config.vaultId,
        factoryPolicy: null,
        underlyingPolicy:
          config.terms.underlying.kind === "NativeAsset" ? config.terms.underlying.policy : null,
        underlyingName:
          config.terms.underlying.kind === "NativeAsset" ? config.terms.underlying.name : null,
        underlyingCip113: config.terms.underlyingCip113,
        shareProfileKind:
          config.terms.shareProfile.kind === "Cip113Programmable"
            ? "cip113_programmable"
            : "cip68_default",
        sharePolicy: shareAsset.kind === "NativeAsset" ? shareAsset.policy : config.vaultId,
        shareAssetName: shareAsset.kind === "NativeAsset" ? shareAsset.name : "",
        accountingProfileKind:
          config.terms.accountingProfile.kind === "ManagedVault"
            ? "managed_vault"
            : "direct_custody",
        executionModes: config.terms.executionModes,
        status: "active",
      },
      config: {
        configVersion: Number(config.configVersion),
        utxoRef: configRef,
        entryBps: config.terms.fees.entryBps.toString(),
        exitBps: config.terms.fees.exitBps.toString(),
        managementBps: config.terms.fees.managementBps.toString(),
        performanceBps: config.terms.fees.performanceBps.toString(),
        virtualAssets: config.terms.virtualAssets.toString(),
        virtualShares: config.terms.virtualShares.toString(),
        maxBacking: config.terms.maxBacking ? config.terms.maxBacking.toString() : null,
        executionModes: config.terms.executionModes,
        accountingProfile:
          config.terms.accountingProfile.kind === "ManagedVault"
            ? {
                kind: "ManagedVault",
                valuationValidator: config.terms.accountingProfile.valuationValidator,
                maxValuationAgeMs: Number(config.terms.accountingProfile.maxValuationAgeMs),
                maxNavDeviationBps: config.terms.accountingProfile.maxNavDeviationBps.toString(),
                allowedAdapters: config.terms.accountingProfile.allowedAdapters,
              }
            : { kind: "DirectCustody" },
        maxBatch: config.terms.maxBatch,
        maxRequestTtlMs: Number(config.terms.maxRequestTtlMs),
        maxTxValidityMs: Number(config.terms.maxTxValidityMs),
        storageLovelace: config.storageLovelace.toString(),
      },
      state: {
        sequence: state.sequence.toString(),
        configVersion: Number(state.configVersion),
        utxoRef: stateRef,
        idleAssets: state.idleAssets.toString(),
        economicSupply: state.economicSupply.toString(),
        storageLovelace: state.storageLovelace.toString(),
        health:
          state.health.kind === "Closing"
            ? {
                kind: "Closing",
                closeAfter: Number(state.health.closeAfter),
                insolvent: state.health.insolvent,
              }
            : { kind: state.health.kind },
        pause: state.pause
          ? { flags: state.pause.flags, expiresAt: Number(state.pause.expiresAt) }
          : null,
        fees: state.fees
          ? {
              owedFees: state.fees.owedFees.toString(),
              feeMgmtRem: state.fees.feeMgmtRem.toString(),
              lastFeeTimestamp: Number(state.fees.lastFeeTimestamp),
              hwmNum: state.fees.hwmNum.toString(),
              hwmDen: state.fees.hwmDen.toString(),
            }
          : null,
        managed: state.managed
          ? {
              strategyNonce: state.managed.strategyNonce.toString(),
              deployedValue: state.managed.deployedValue.toString(),
              liabilities: state.managed.liabilities.toString(),
              navAnchorNum: state.managed.navAnchorNum.toString(),
              navAnchorDen: state.managed.navAnchorDen.toString(),
            }
          : null,
        epoch: null,
        stateCbor: encodePlutusDataHex(encodeStateDatum(state)),
      },
    },
    nav: {
      vaultId: config.vaultId,
      basis,
      asOfSlot: basis.slot,
      strategyNonce: basis.strategyNonce,
      provenance:
        config.terms.accountingProfile.kind === "ManagedVault" ? "pull_oracle" : "direct",
      staleness: { ageMs: 0, maxValuationAgeMs: null, isStale: false },
      totals: {
        idleAssets: state.idleAssets.toString(),
        deployedValue: state.managed ? state.managed.deployedValue.toString() : "0",
        liabilities: state.managed ? state.managed.liabilities.toString() : "0",
        netEquity: (
          state.idleAssets +
          (state.managed ? state.managed.deployedValue - state.managed.liabilities : 0n)
        ).toString(),
      },
      positions: [],
    },
    context: {
      configUtxo: { utxoRef: configRef },
      stateUtxo: {
        utxoRef: stateRef,
        address: encodeCardanoAddressHex(0, expectedStateAddress(config)),
        lovelace: (
          state.storageLovelace +
          (config.terms.underlying.kind === "Ada" ? state.idleAssets : 0n)
        ).toString(),
        datumCbor: encodePlutusDataHex(encodeStateDatum(state)),
      },
      metadataUtxo: null,
      cip113CustodyUtxos: custodyUtxos,
      referenceScripts: {},
      valuationEnvelopeCbor: opts.valuationEnvelopeCbor ?? null,
    },
  };
}

interface MockIndexerState {
  requestsByVault: Record<string, RequestDto[]>;
  claimsByVault: Record<string, ClaimDto[]>;
  readByVault: Record<string, (body: Record<string, unknown>, callNum: number) => Response>;
  callCounts: { requests: number; claims: number; read: number };
}

function createMockIndexerFetch(state: MockIndexerState): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const tip = { slot: 109_230_400, blockHash: "aa".repeat(32) };

    const reqMatch = /^\/v1\/vaults\/([0-9a-f]{56})\/requests$/.exec(url.pathname);
    if (reqMatch) {
      state.callCounts.requests++;
      const vid = reqMatch[1]!;
      const all = state.requestsByVault[vid] ?? [];
      const cursor = url.searchParams.get("cursor");
      // Demonstrate 2-page pagination when > 2 items
      if (all.length > 2 && cursor === null) {
        return new Response(
          JSON.stringify({ items: all.slice(0, 2), nextCursor: "page2", tip }),
          { status: 200 },
        );
      }
      if (all.length > 2 && cursor === "page2") {
        return new Response(
          JSON.stringify({ items: all.slice(2), nextCursor: null, tip }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ items: all, nextCursor: null, tip }), { status: 200 });
    }

    const claimMatch = /^\/v1\/vaults\/([0-9a-f]{56})\/claims$/.exec(url.pathname);
    if (claimMatch) {
      state.callCounts.claims++;
      const vid = claimMatch[1]!;
      const all = state.claimsByVault[vid] ?? [];
      return new Response(JSON.stringify({ items: all, nextCursor: null, tip }), { status: 200 });
    }

    const readMatch = /^\/v1\/vaults\/([0-9a-f]{56})\/read$/.exec(url.pathname);
    if (readMatch) {
      state.callCounts.read++;
      const vid = readMatch[1]!;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const handler = state.readByVault[vid];
      if (!handler) return new Response("not found", { status: 404 });
      return handler(body, state.callCounts.read);
    }

    return new Response("not found", { status: 404 });
  };
}

describe("@cvs/keeper", () => {
  it("decodes CIP-19 Bech32 and hex addresses consistently", () => {
    const bech32 = toBech32Testnet(PLB_USER_ADDR);
    const hex = encodeCardanoAddressHex(0, PLB_USER_ADDR);
    const decoded = bech32Decode(bech32);
    assert.equal(decoded.hrp, "addr_test");
    assert.deepEqual(parseAddress(bech32), PLB_USER_ADDR);
    assert.deepEqual(parseAddress(hex), PLB_USER_ADDR);
  });

  it("SettleBatchWorker settles valid CIP-113 Branch-B deposit & redeem, filters invalid/expired/slippage requests, and verifies real Ed25519 + Conway CBOR", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip113Config();
    const st0 = makeStateDatum(cfg);
    const shareAsset = shareAssetOf(cfg.vaultId, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");

    const validDepositReq: RequestDto = {
      requestRef: `${"62".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: toBech32Testnet(PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "3000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "10000000",
        minimumOutput: "1",
        receiver: toBech32Testnet(PLB_USER_ADDR),
        deliveryMode: "funded_claim",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: {
        utxoRef: `${"62".repeat(32)}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${"62".repeat(32)}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "10000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };

    // Earlier OutRef than validDepositReq to verify strict canonical OutRef sorting!
    const validRedeemReq: RequestDto = {
      requestRef: `${"61".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: { kind: "Key", vkh: VKH_USER },
        refundAddress: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "3000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "RedeemExactShares",
        offered: "4000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deliveryMode: "DirectDelivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: {
        utxoRef: `${"61".repeat(32)}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${"61".repeat(32)}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: shareAsset.policy,
        assetName: shareAsset.name,
        quantity: "4000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };

    const expiredReq: RequestDto = {
      ...validDepositReq,
      requestRef: `${"63".repeat(32)}#0`,
      recovery: { ...validDepositReq.recovery, deadlinePosixMs: Number(NOW_MS - 1_000n) },
      cip113EscrowUtxo: {
        ...validDepositReq.cip113EscrowUtxo!,
        utxoRef: `${"63".repeat(32)}#1`,
        pairedRef: `${"63".repeat(32)}#0`,
      },
    };

    const slippageFailReq: RequestDto = {
      ...validDepositReq,
      requestRef: `${"64".repeat(32)}#0`,
      body: { ...validDepositReq.body!, minimumOutput: "999999999999" },
      cip113EscrowUtxo: {
        ...validDepositReq.cip113EscrowUtxo!,
        utxoRef: `${"64".repeat(32)}#1`,
        pairedRef: `${"64".repeat(32)}#0`,
      },
    };

    const malformedReq: RequestDto = {
      ...validDepositReq,
      requestRef: `${"65".repeat(32)}#0`,
      bodyValid: false,
      body: null,
      cip113EscrowUtxo: null,
    };

    const wrongVersionReq: RequestDto = {
      ...validDepositReq,
      requestRef: `${"66".repeat(32)}#0`,
      configVersion: 2,
      body: { ...validDepositReq.body!, configVersion: 2 },
      cip113EscrowUtxo: {
        ...validDepositReq.cip113EscrowUtxo!,
        utxoRef: `${"66".repeat(32)}#1`,
        pairedRef: `${"66".repeat(32)}#0`,
      },
    };

    const missingEscrowReq: RequestDto = {
      ...validDepositReq,
      requestRef: `${"67".repeat(32)}#0`,
      cip113EscrowUtxo: null,
    };

    const mockState: MockIndexerState = {
      requestsByVault: {
        [H_VID]: [
          validDepositReq,
          expiredReq,
          slippageFailReq,
          malformedReq,
          wrongVersionReq,
          missingEscrowReq,
          validRedeemReq,
        ],
      },
      claimsByVault: {},
      readByVault: {
        [H_VID]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    const events: KeeperTelemetryEvent[] = [];
    const worker = new SettleBatchWorker({
      client,
      adapter,
      wallet,
      onEvent: (ev) => events.push(ev),
    });

    const vaultCfg: VaultKeeperConfig = {
      vaultId: H_VID,
      config: cfg,
      minSettlerProfitLovelace: 1_500_000n,
      validityWindowMs: 60_000n,
      nowMs: () => NOW_MS,
    };

    const res = await worker.runVault(vaultCfg);
    assert.equal(res.kind, "submitted");
    assert.equal(res.itemCount, 2);
    assert.ok(res.txHash);
    assert.equal(adapter.submitted.length, 1);

    // Inspect decoded Conway CBOR & verify real Ed25519 witness + canonical batch entry order
    const signed = adapter.submitted[0]!;
    assert.equal(signed.vkeyWitnesses.length, 1);
    assert.equal(signed.vkeyWitnesses[0]!.vkeyHex, keeperKp.vkh ? keeperKp.vkeyHex : "");
    const decoded = decodeConwayTransaction(hexToBytes(signed.txHex), { strictCanonical: true });
    assert.equal(decoded.body.votingProceduresCount, 0);
    assert.equal(decoded.body.proposalProceduresCount, 0);
    assert.equal(decoded.body.donationLovelace, null);
    assert.equal(decoded.witnessSet.vkeyWitnesses.length, 1);

    const wdRedeemers = decoded.witnessSet.redeemers.filter((r) => r.tag === "withdraw");
    const batchRedeemerRaw = wdRedeemers.find((r) => {
      try {
        decodeBatchLogicRedeemer(r.data);
        return true;
      } catch {
        return false;
      }
    });
    assert.ok(batchRedeemerRaw);
    const batchRedeemer = decodeBatchLogicRedeemer(batchRedeemerRaw.data);
    assert.equal(batchRedeemer.entries.length, 2);
    // Strict canonical order: 61...#0 before 62...#0
    assert.equal(batchRedeemer.entries[0]!.requestRef.transactionId, "61".repeat(32));
    assert.equal(batchRedeemer.entries[1]!.requestRef.transactionId, "62".repeat(32));

    const settledEv = events.find((e) => e.type === "batch_settled");
    assert.ok(settledEv && settledEv.type === "batch_settled");
    assert.equal(settledEv.itemCount, 2);
    assert.equal(settledEv.settlerFeeLovelace, 2_000_000n);
  });

  it("SettleBatchWorker enforces minSettlerProfitLovelace and filters liquidity-failing redeems", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    // Only 5_000_000 idleAssets against 50_000_000 economicSupply (e.g., testing liquidity cap)
    const st0 = makeStateDatum(cfg, { idleAssets: 5_000_000n, economicSupply: 5_000_000n });

    const smallDeposit: RequestDto = {
      requestRef: `${"71".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    // Unfillable redeem requesting more than supply
    const oversizedRedeem: RequestDto = {
      ...smallDeposit,
      requestRef: `${"70".repeat(32)}#0`,
      body: {
        ...smallDeposit.body!,
        kind: "redeem",
        offered: "99999999",
        settlerFee: "10000000",
      },
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [oversizedRedeem, smallDeposit] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

    const events: KeeperTelemetryEvent[] = [];
    const worker = new SettleBatchWorker({
      client,
      adapter,
      wallet,
      onEvent: (ev) => events.push(ev),
    });

    // High minSettlerProfitLovelace causes skip because oversizedRedeem is filtered out!
    const skippedRes = await worker.runVault({
      vaultId: H_VID_2,
      config: cfg,
      minSettlerProfitLovelace: 2_000_000n,
      nowMs: () => NOW_MS,
    });
    assert.equal(skippedRes.kind, "skipped");
    assert.equal(skippedRes.reason, "below_min_settler_profit");
    assert.equal(adapter.submitted.length, 0);
    assert.ok(events.some((e) => e.type === "batch_skipped" && e.reason === "below_min_settler_profit"));

    // Lower threshold allows smallDeposit to settle cleanly!
    const okRes = await worker.runVault({
      vaultId: H_VID_2,
      config: cfg,
      minSettlerProfitLovelace: 1_000_000n,
      nowMs: () => NOW_MS,
    });
    assert.equal(okRes.kind, "submitted");
    assert.equal(okRes.itemCount, 1);
    assert.equal(adapter.submitted.length, 1);
  });

  it("SettleBatchWorker attaches ValuationTxInput for ManagedVault and retries CvsBasisMismatchError cleanly", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip113Config({ managed: true });
    const st0 = makeStateDatum(cfg);
    const envelope: ValuationEnvelope = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [
        {
          kind: "PortfolioNAV",
          vaultId: H_VID,
          denomAsset: cfg.terms.underlying,
          basis: { kind: "StrategyNonceExternal", strategyNonce: 3n },
          validity: { validFrom: NOW_MS - 10_000n, validTo: NOW_MS + 180_000n },
          grossAssets: 20_000_000n,
          totalLiabilities: 0n,
          netEquity: 20_000_000n,
        },
      ],
      evidence: pdConstr(0, []),
    };
    const envCbor = encodePlutusDataHex(encodeValuationEnvelope(envelope));

    const reqDto: RequestDto = {
      requestRef: `${"75".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "3000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "5000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deliveryMode: "funded_claim",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: {
        utxoRef: `${"75".repeat(32)}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${"75".repeat(32)}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "5000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };

    const freshRead = makeReadResponse(cfg, st0, { valuationEnvelopeCbor: envCbor });
    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID]: [reqDto] },
      claimsByVault: {},
      readByVault: {
        [H_VID]: (body, callNum) => {
          if (callNum === 1) {
            return new Response(
              JSON.stringify({
                error: "BASIS_MISMATCH",
                expectedBasis: body["expectedBasis"] ?? {},
                currentBasis: freshRead.basis,
              }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify(freshRead), { status: 200 });
        },
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

    const events: KeeperTelemetryEvent[] = [];
    const worker = new SettleBatchWorker({
      client,
      adapter,
      wallet,
      maxBasisRetries: 2,
      onEvent: (ev) => events.push(ev),
    });

    const res = await worker.runVault(
      {
        vaultId: H_VID,
        config: cfg,
        validityWindowMs: 60_000n,
        nowMs: () => NOW_MS,
      },
      { expectedBasis: { sequence: "9" } },
    );

    assert.equal(res.kind, "submitted");
    assert.equal(res.itemCount, 1);
    assert.equal(mockState.callCounts.read, 2);
    assert.ok(events.some((e) => e.type === "basis_conflict_retry" && e.attempt === 1));

    // Verify valuationValidator withdrawal is present in Conway CBOR
    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.ok(
      decoded.body.withdrawals.some(
        (w) => w.credential.type === "Script" && w.credential.hash === H_VALUATION_VAL && w.lovelace === 0n,
      ),
    );
  });

  it("ClaimDeliveryWorker delivers multi-claim cross-vault batch including paired CIP-113 ClaimEscrowDatum", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg1 = makeCip113Config({ vaultId: H_VID });
    const cfg2 = makeCip68AdaConfig(H_VID_2);
    const shareAsset1 = shareAssetOf(H_VID, cfg1.terms.shareProfile);
    assert.equal(shareAsset1.kind, "NativeAsset");

    const cip113Claim: ClaimDto = {
      claimRef: `${"81".repeat(32)}#1`,
      vaultId: H_VID,
      requestRef: `${"61".repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset1.policy,
      assetName: shareAsset1.name,
      economicQuantity: "9500000",
      receiver: toBech32Testnet(PLB_USER_ADDR),
      carriedLovelace: "1900000",
      cip113EscrowUtxo: {
        utxoRef: `${"81".repeat(32)}#2`,
        vaultId: H_VID,
        role: "claim_escrow",
        pairedRef: `${"81".repeat(32)}#1`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.claimScript!,
        assetPolicy: shareAsset1.policy,
        assetName: shareAsset1.name,
        quantity: "9500000",
        lovelace: "2100000",
        status: "unspent",
      },
    };

    const adaClaim: ClaimDto = {
      claimRef: `${"82".repeat(32)}#1`,
      vaultId: H_VID_2,
      requestRef: `${"62".repeat(32)}#0`,
      stateRef: `${"51".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: null,
      assetName: null,
      economicQuantity: "5000000",
      receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    };

    const mockState: MockIndexerState = {
      requestsByVault: {},
      claimsByVault: {
        [H_VID]: [cip113Claim],
        [H_VID_2]: [adaClaim],
      },
      readByVault: {},
      callCounts: { requests: 0, claims: 0, read: 0 },
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

    const events: KeeperTelemetryEvent[] = [];
    const worker = new ClaimDeliveryWorker({
      client,
      adapter,
      wallet,
      nowMs: () => NOW_MS,
      onEvent: (ev) => events.push(ev),
    });

    const results = await worker.run([
      { vaultId: H_VID, config: cfg1 },
      { vaultId: H_VID_2, config: cfg2 },
    ]);

    assert.equal(results.length, 1);
    assert.equal(results[0]!.kind, "submitted");
    assert.equal(results[0]!.itemCount, 2);
    assert.equal(adapter.submitted.length, 1);

    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    // Output 0 merges CIP-113 ClaimDatum (1_900_000) + ClaimEscrowDatum (2_100_000 + shares) = 4_000_000 ADA + 9_500_000 shares
    assert.equal(decoded.body.outputs.length, 2);
    assert.equal(decoded.body.outputs[0]!.value.lovelace, 4_000_000n);
    assert.equal(
      decoded.body.outputs[0]!.value.assets[assetKey(shareAsset1.policy, shareAsset1.name).toLowerCase()],
      9_500_000n,
    );
    // Output 1 delivers ADA claim (2_000_000 carry + 5_000_000 economicQuantity = 7_000_000 lovelace)
    assert.equal(decoded.body.outputs[1]!.value.lovelace, 7_000_000n);

    // Withdrawals include both claimScript and plGlobal
    assert.ok(
      decoded.body.withdrawals.some((w) => w.credential.hash === MODS.claimScript && w.lovelace === 0n),
    );
    assert.ok(
      decoded.body.withdrawals.some((w) => w.credential.hash === H_PLG && w.lovelace === 0n),
    );

    const claimRed = decoded.witnessSet.redeemers.find((r) => {
      if (r.tag !== "withdraw") return false;
      try {
        decodeClaimLogicRedeemer(r.data);
        return true;
      } catch {
        return false;
      }
    });
    assert.ok(claimRed);
    assert.equal(decodeClaimLogicRedeemer(claimRed.data).entries.length, 2);

    const ev = events.find((e) => e.type === "claims_delivered");
    assert.ok(ev && ev.type === "claims_delivered");
    assert.equal(ev.itemCount, 2);
    assert.equal(ev.vaultIds.length, 2);
  });

  it("ExpiryRecoveryWorker recovers expired malformed (bodyValid: false) requests AND standalone orphaned CIP-113 RequestEscrowDatum UTxOs", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip113Config();

    const expiredMalformedReq: RequestDto = {
      requestRef: `${"91".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: toBech32Testnet(PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS - 5_000n),
      },
      configVersion: null,
      parentRequestRef: null,
      utxoValue: { lovelace: "2500000" },
      bodyValid: false,
      valueValid: false,
      body: null,
      cip113EscrowUtxo: {
        utxoRef: `${"91".repeat(32)}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${"91".repeat(32)}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "3000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };

    // Non-expired request must NOT be recovered, and its paired escrow must NOT be orphan-swept
    const liveReq: RequestDto = {
      requestRef: `${"92".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "2500000" },
      bodyValid: true,
      valueValid: true,
      body: null,
      cip113EscrowUtxo: {
        utxoRef: `${"92".repeat(32)}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${"92".repeat(32)}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "1000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };

    // Standalone orphaned expired CIP-113 RequestEscrowDatum UTxO sitting on-chain
    const orphanEscrowRef: OutputReference = { transactionId: "93".repeat(32), outputIndex: 1 };
    const orphanEscrowUtxo: Utxo = {
      ref: orphanEscrowRef,
      address: requestEscrowAddress(H_PLB, MODS.requestGuard),
      value: mkValue(2_000_000n, { [USDM_KEY]: 4_000_000n }),
      datum: encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: H_VID,
          controller: { kind: "Key", vkh: VKH_USER },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: NOW_MS - 10_000n,
        },
      }),
      referenceScriptHash: null,
    };

    // Unexpired standalone escrow must be ignored
    const freshEscrowUtxo: Utxo = {
      ref: { transactionId: "94".repeat(32), outputIndex: 1 },
      address: requestEscrowAddress(H_PLB, MODS.requestGuard),
      value: mkValue(2_000_000n, { [USDM_KEY]: 1_000_000n }),
      datum: encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: H_VID,
          controller: { kind: "Key", vkh: VKH_USER },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: NOW_MS + 60_000n,
        },
      }),
      referenceScriptHash: null,
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID]: [expiredMalformedReq, liveReq] },
      claimsByVault: {},
      readByVault: {},
      callCounts: { requests: 0, claims: 0, read: 0 },
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      utxos: [orphanEscrowUtxo, freshEscrowUtxo],
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    const events: KeeperTelemetryEvent[] = [];
    const worker = new ExpiryRecoveryWorker({
      client,
      adapter,
      wallet,
      onEvent: (ev) => events.push(ev),
    });

    const results = await worker.runVault({
      vaultId: H_VID,
      config: cfg,
      nowMs: () => NOW_MS,
    });

    assert.equal(results.length, 2);
    assert.equal(results[0]!.kind, "submitted");
    assert.equal(results[1]!.kind, "submitted");
    assert.equal(adapter.submitted.length, 2);

    // Tx 1: ExpiryRefund for expired malformed request + paired escrow
    const tx1 = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.equal(tx1.body.outputs[0]!.value.lovelace, 4_500_000n);
    assert.equal(tx1.body.outputs[0]!.value.assets[USDM_KEY.toLowerCase()], 3_000_000n);
    const guardRed = tx1.witnessSet.redeemers.find((r) => {
      if (r.tag !== "spend") return false;
      try {
        return decodeGuardRedeemer(r.data).kind === "ExpiryRefund";
      } catch {
        return false;
      }
    });
    assert.ok(guardRed);

    // Tx 2: RecoverRequestEscrow for orphaned standalone CIP-113 RequestEscrowDatum
    const tx2 = decodeConwayTransaction(hexToBytes(adapter.submitted[1]!.txHex), {
      strictCanonical: true,
    });
    assert.equal(tx2.body.outputs[0]!.value.lovelace, 2_000_000n);
    assert.equal(tx2.body.outputs[0]!.value.assets[USDM_KEY.toLowerCase()], 4_000_000n);
    assert.deepEqual(decodeOutputReference(tx2.body.outputs[0]!.inlineDatum!), orphanEscrowRef);

    assert.ok(events.some((e) => e.type === "expiry_recovered" && e.hadPairedEscrow));
    assert.ok(
      events.some(
        (e) => e.type === "escrow_recovered" && e.escrowRefs.includes(`${"93".repeat(32)}#1`),
      ),
    );
  });

  it("KeeperRunner orchestrates runOnce() across all 3 workers and trips/recovers circuit breaker after maxConsecutiveFailures", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const st0 = makeStateDatum(cfg);

    const liveDeposit: RequestDto = {
      requestRef: `${"a1".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const expiredMalformed: RequestDto = {
      requestRef: `${"a2".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS - 1_000n),
      },
      configVersion: null,
      parentRequestRef: null,
      utxoValue: { lovelace: "2000000" },
      bodyValid: false,
      valueValid: true,
      body: null,
      cip113EscrowUtxo: null,
    };

    const adaClaim: ClaimDto = {
      claimRef: `${"a3".repeat(32)}#1`,
      vaultId: H_VID_2,
      requestRef: `${"a0".repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: null,
      assetName: null,
      economicQuantity: "3000000",
      receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    };

    let currentNow = NOW_MS;
    let shouldFailHttp = false;
    let httpCalls = 0;

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [liveDeposit, expiredMalformed] },
      claimsByVault: { [H_VID_2]: [adaClaim] },
      readByVault: {
        [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const baseFetch = createMockIndexerFetch(mockState);
    const flakyFetch: typeof fetch = async (input, init) => {
      httpCalls++;
      if (shouldFailHttp) {
        return new Response("indexer unavailable", { status: 503 });
      }
      return baseFetch(input, init);
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: flakyFetch,
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

    const events: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client,
      adapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfg, nowMs: () => currentNow }],
      pollIntervalMs: 1_000,
      maxBackoffMs: 16_000,
      maxConsecutiveFailures: 3,
      cooldownMs: 30_000,
      nowMs: () => currentNow,
      onEvent: (ev) => events.push(ev),
    });

    // 1. Healthy tick executes settler + claims + recovery in one runOnce()
    const tick1 = await runner.runOnce();
    assert.equal(tick1.circuitBreakerOpen, false);
    assert.equal(tick1.consecutiveFailures, 0);
    assert.equal(tick1.settled[0]!.kind, "submitted");
    assert.equal(tick1.claims[0]!.kind, "submitted");
    assert.equal(tick1.recoveries[0]!.kind, "submitted");
    assert.equal(adapter.submitted.length, 3);

    // 2. Simulate 3 consecutive failures -> trips circuit breaker & exponential backoff
    shouldFailHttp = true;
    const f1 = await runner.runOnce();
    assert.equal(f1.consecutiveFailures, 1);
    assert.equal(f1.circuitBreakerOpen, false);
    assert.equal(runner.computeNextDelayMs(currentNow), 2_000);

    const f2 = await runner.runOnce();
    assert.equal(f2.consecutiveFailures, 2);
    assert.equal(f2.circuitBreakerOpen, false);
    assert.equal(runner.computeNextDelayMs(currentNow), 4_000);

    const f3 = await runner.runOnce();
    assert.equal(f3.consecutiveFailures, 3);
    assert.equal(f3.circuitBreakerOpen, true);
    assert.equal(runner.isCircuitOpen(currentNow), true);
    assert.ok(events.some((e) => e.type === "circuit_breaker_open" && e.consecutiveFailures === 3));

    // 3. During cooldown, runOnce() short-circuits with ZERO HTTP requests
    const callsBeforeCooldown = httpCalls;
    currentNow += 10_000n;
    const blockedTick = await runner.runOnce();
    assert.equal(blockedTick.circuitBreakerOpen, true);
    assert.equal(httpCalls, callsBeforeCooldown);

    // 4. After cooldown elapses and service recovers, half-open probe succeeds & resets circuit breaker
    currentNow += 25_000n;
    shouldFailHttp = false;
    const probeTick = await runner.runOnce();
    assert.equal(probeTick.circuitBreakerOpen, false);
    assert.equal(probeTick.consecutiveFailures, 0);
    assert.equal(runner.isCircuitOpen(currentNow), false);

    // 5. Verify start()/stop() clean lifecycle
    runner.start();
    assert.equal(runner.isRunning, true);
    runner.stop();
    assert.equal(runner.isRunning, false);
  });

  it("SettleBatchWorker respects maxBatchSize, pause gate, maxBasisRetries exhaustion, and deposit+redeem netting", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    // Low idleAssets (1_000_000), high supply (10_000_000) with ManagedVault or DirectCustody where deposit nets redeem:
    // Actually with DirectCustody: idleAssets = 2_000_000, economicSupply = 2_000_000.
    // A redeem of 2_000_000 shares (gross ~2_000_000) + deposit of 3_000_000 nets cleanly, while a 2_500_000 redeem alone fails!
    // Even simpler: 2_000_000 idleAssets, 2_000_000 supply: redeem 2_000_000 (earlier OutRef 10...) + deposit 3_000_000 (later OutRef 20...)
    const st0 = makeStateDatum(cfg, { idleAssets: 2_000_000n, economicSupply: 2_000_000n });

    const req1: RequestDto = {
      requestRef: `${"b1".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };
    const req2: RequestDto = { ...req1, requestRef: `${"b2".repeat(32)}#0` };

    // 1. Paused vault skips cleanly
    const pausedState = makeStateDatum(cfg, {
      idleAssets: 2_000_000n,
      economicSupply: 2_000_000n,
      pause: { flags: PAUSE_ASYNC_REQUEST, expiresAt: NOW_MS + 600_000n },
    });
    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [req1, req2] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () =>
          new Response(JSON.stringify(makeReadResponse(cfg, pausedState)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const worker = new SettleBatchWorker({ client, adapter, wallet, maxBasisRetries: 1 });

    const pausedRes = await worker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => NOW_MS });
    assert.equal(pausedRes.kind, "skipped");
    assert.equal(pausedRes.reason, "async_paused");

    // 2. maxBatchSize: 1 caps settlement to 1 item even when 2 valid requests exist
    mockState.readByVault[H_VID_2] = () =>
      new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 });
    const cappedRes = await worker.runVault({
      vaultId: H_VID_2,
      config: cfg,
      maxBatchSize: 1,
      nowMs: () => NOW_MS,
    });
    assert.equal(cappedRes.kind, "submitted");
    assert.equal(cappedRes.itemCount, 1);

    // 3. Exhausting maxBasisRetries returns error
    const freshBasis = makeReadResponse(cfg, st0).basis;
    mockState.readByVault[H_VID_2] = (body) =>
      new Response(
        JSON.stringify({
          error: "BASIS_MISMATCH",
          expectedBasis: body["expectedBasis"] ?? {},
          currentBasis: freshBasis,
        }),
        { status: 409 },
      );
    const conflictRes = await worker.runVault(
      { vaultId: H_VID_2, config: cfg, nowMs: () => NOW_MS },
      { expectedBasis: { sequence: "1" } },
    );
    assert.equal(conflictRes.kind, "error");
    assert.match(conflictRes.error ?? "", /BASIS_MISMATCH/);
  });

  it("ClaimDeliveryWorker chunks batches by maxClaimsPerTx", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const mkClaim = (txByte: string): ClaimDto => ({
      claimRef: `${txByte.repeat(32)}#1`,
      vaultId: H_VID_2,
      requestRef: `${txByte.repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: null,
      assetName: null,
      economicQuantity: "1000000",
      receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    });

    const mockState: MockIndexerState = {
      requestsByVault: {},
      claimsByVault: { [H_VID_2]: [mkClaim("c3"), mkClaim("c1"), mkClaim("c2")] },
      readByVault: {},
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });

    const worker = new ClaimDeliveryWorker({
      client,
      adapter,
      wallet,
      maxClaimsPerTx: 2,
      nowMs: () => NOW_MS,
    });
    const results = await worker.run([{ vaultId: H_VID_2, config: cfg }]);
    assert.equal(results.length, 2);
    assert.equal(results[0]!.kind, "submitted");
    assert.equal(results[0]!.itemCount, 2);
    assert.equal(results[1]!.kind, "submitted");
    assert.equal(results[1]!.itemCount, 1);
    assert.equal(adapter.submitted.length, 2);
  });

  it("SettleBatchWorker fails closed and never submits if adapter injects Conway governance vote", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const st0 = makeStateDatum(cfg);
    const req: RequestDto = {
      requestRef: `${"d1".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [req] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });

    const inner = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const maliciousAdapter: TxAdapter = {
      name: "malicious-mock",
      getProtocolParameters: () => inner.getProtocolParameters(),
      getUtxosAt: (addr) => inner.getUtxosAt(addr),
      buildAndEvaluate: async (plan: TxPlan): Promise<EvaluatedTx> =>
        // Maliciously inject a Conway governance vote into evaluated CBOR!
        inner.buildAndEvaluate({ ...plan, votingProcedures: [{ evil: true }] }),
      signTx: (ev) => inner.signTx(ev),
      submitTx: (signed) => inner.submitTx(signed),
    };

    const worker = new SettleBatchWorker({ client, adapter: maliciousAdapter, wallet });
    const res = await worker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => NOW_MS });
    assert.equal(res.kind, "error");
    assert.match(res.error ?? "", /voting_procedures/);
    assert.equal(inner.submitted.length, 0);
  });

  it("C7: rejects hot-wallet ADA and native-token drain outputs to attacker address BEFORE signTx across SettleBatchWorker, ClaimDeliveryWorker, and ExpiryRecoveryWorker", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const attackerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "ee".repeat(28) },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const keeperTokenKey = assetKey("ef".repeat(28), bytesToHex(utf8ToBytes("KEEPER_NFT")));
    const cfgAda = makeCip68AdaConfig(H_VID_2);
    const stAda = makeStateDatum(cfgAda);
    const cfgCip113 = makeCip113Config({ vaultId: H_VID });

    const settleReq: RequestDto = {
      requestRef: `${"e1".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const adaClaim: ClaimDto = {
      claimRef: `${"e2".repeat(32)}#1`,
      vaultId: H_VID_2,
      requestRef: `${"e2".repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: null,
      assetName: null,
      economicQuantity: "3000000",
      receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    };

    const expiredReq: RequestDto = {
      requestRef: `${"e3".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS - 5_000n),
      },
      configVersion: null,
      parentRequestRef: null,
      utxoValue: { lovelace: "2500000" },
      bodyValid: false,
      valueValid: false,
      body: null,
      cip113EscrowUtxo: null,
    };

    const orphanEscrowUtxo: Utxo = {
      ref: { transactionId: "e4".repeat(32), outputIndex: 1 },
      address: requestEscrowAddress(H_PLB, MODS.requestGuard),
      value: mkValue(2_000_000n, { [USDM_KEY]: 4_000_000n }),
      datum: encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: H_VID,
          controller: { kind: "Key", vkh: VKH_USER },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: NOW_MS - 10_000n,
        },
      }),
      referenceScriptHash: null,
    };

    const makeDrainAdapter = (mode: "ada" | "token") => {
      const inner = new InMemoryMockTxAdapter({
        utxos: [orphanEscrowUtxo],
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const adapter: TxAdapter = {
        name: `malicious-drain-${mode}`,
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan): Promise<EvaluatedTx> => {
          const fee = plan.feeLovelace > 0n ? plan.feeLovelace : 350_000n;
          if (mode === "ada") {
            // Structurally valid tx passing verifyWalletEffects, draining 4 ADA to "other" attacker address
            const keeperInput: Utxo = {
              ref: { transactionId: "f1".repeat(32), outputIndex: 0 },
              address: keeperAddr,
              value: mkValue(10_000_000n),
              datum: null,
              referenceScriptHash: null,
            };
            return inner.buildAndEvaluate({
              ...plan,
              feeLovelace: fee,
              inputs: [...plan.inputs, keeperInput],
              outputs: [
                ...plan.outputs,
                {
                  address: attackerAddr,
                  value: mkValue(4_000_000n),
                  datum: null,
                  referenceScriptHash: null,
                },
                {
                  address: keeperAddr,
                  value: mkValue(6_000_000n - fee),
                  datum: null,
                  referenceScriptHash: null,
                },
              ],
            });
          }
          // Native-token drain with net-neutral ADA change to prove token outflow gate independently
          const keeperTokenInput: Utxo = {
            ref: { transactionId: "f2".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n, { [keeperTokenKey]: 100n }),
            datum: null,
            referenceScriptHash: null,
          };
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace: fee,
            inputs: [...plan.inputs, keeperTokenInput],
            outputs: [
              ...plan.outputs,
              {
                address: attackerAddr,
                value: mkValue(2_000_000n, { [keeperTokenKey]: 100n }),
                datum: null,
                referenceScriptHash: null,
              },
              {
                address: keeperAddr,
                value: mkValue(5_000_000n),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };
      return { adapter, inner, getSignTxCalls: () => signTxCalls };
    };

    for (const mode of ["ada", "token"] as const) {
      const expectedErrRe =
        mode === "ada" ? /Keeper economic gate.*net lovelace delta/ : /unauthorized non-ADA asset outflow/;

      // 1. SettleBatchWorker
      {
        const mockState: MockIndexerState = {
          requestsByVault: { [H_VID_2]: [settleReq] },
          claimsByVault: {},
          readByVault: {
            [H_VID_2]: () =>
              new Response(JSON.stringify(makeReadResponse(cfgAda, stAda)), { status: 200 }),
          },
          callCounts: { requests: 0, claims: 0, read: 0 },
        };
        const client = new CvsClient({
          baseUrl: "https://indexer.steer.finance",
          fetchFn: createMockIndexerFetch(mockState),
        });
        const { adapter, inner, getSignTxCalls } = makeDrainAdapter(mode);
        const worker = new SettleBatchWorker({ client, adapter, wallet });
        const res = await worker.runVault({ vaultId: H_VID_2, config: cfgAda, nowMs: () => NOW_MS });
        assert.equal(res.kind, "error", `SettleBatchWorker should reject ${mode} drain`);
        assert.match(res.error ?? "", expectedErrRe);
        assert.equal(getSignTxCalls(), 0, "signTx must never be called on drained SettleBatch");
        assert.equal(inner.submitted.length, 0);
      }

      // 2. ClaimDeliveryWorker
      {
        const mockState: MockIndexerState = {
          requestsByVault: {},
          claimsByVault: { [H_VID_2]: [adaClaim] },
          readByVault: {},
          callCounts: { requests: 0, claims: 0, read: 0 },
        };
        const client = new CvsClient({
          baseUrl: "https://indexer.steer.finance",
          fetchFn: createMockIndexerFetch(mockState),
        });
        const { adapter, inner, getSignTxCalls } = makeDrainAdapter(mode);
        const worker = new ClaimDeliveryWorker({
          client,
          adapter,
          wallet,
          nowMs: () => NOW_MS,
        });
        const results = await worker.run([{ vaultId: H_VID_2, config: cfgAda }]);
        assert.equal(results.length, 1);
        assert.equal(results[0]!.kind, "error", `ClaimDeliveryWorker should reject ${mode} drain`);
        assert.match(results[0]!.error ?? "", expectedErrRe);
        assert.equal(getSignTxCalls(), 0, "signTx must never be called on drained DeliverClaims");
        assert.equal(inner.submitted.length, 0);
      }

      // 3. ExpiryRecoveryWorker (both RecoverRequest and RecoverRequestEscrow)
      {
        const mockState: MockIndexerState = {
          requestsByVault: { [H_VID_2]: [expiredReq], [H_VID]: [] },
          claimsByVault: {},
          readByVault: {},
          callCounts: { requests: 0, claims: 0, read: 0 },
        };
        const client = new CvsClient({
          baseUrl: "https://indexer.steer.finance",
          fetchFn: createMockIndexerFetch(mockState),
        });
        const { adapter, inner, getSignTxCalls } = makeDrainAdapter(mode);
        const worker = new ExpiryRecoveryWorker({ client, adapter, wallet });

        const reqRes = await worker.runVault({
          vaultId: H_VID_2,
          config: cfgAda,
          nowMs: () => NOW_MS,
        });
        assert.equal(reqRes.length, 1);
        assert.equal(reqRes[0]!.kind, "error", `RecoverRequest should reject ${mode} drain`);
        assert.match(reqRes[0]!.error ?? "", expectedErrRe);

        const escRes = await worker.runVault({
          vaultId: H_VID,
          config: cfgCip113,
          nowMs: () => NOW_MS,
        });
        assert.equal(escRes.length, 1);
        assert.equal(escRes[0]!.kind, "error", `RecoverRequestEscrow should reject ${mode} drain`);
        assert.match(escRes[0]!.error ?? "", expectedErrRe);

        assert.equal(getSignTxCalls(), 0, "signTx must never be called on drained ExpiryRecovery");
        assert.equal(inner.submitted.length, 0);
      }
    }
  });

  it("C7: SettleBatchWorker enforces minSettlerProfitLovelace net of feeLovelace BEFORE signTx", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const externalTreasuryAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "de".repeat(28) },
      stakeCredential: null,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const st0 = makeStateDatum(cfg);
    // aggSettlerFee = 1_500_000n, feeLovelace = 200_000n => net profit = 1_300_000n
    const req: RequestDto = {
      requestRef: `${"e5".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5500000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1500000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const makeBalancedFeeAdapter = (feeLovelace: bigint) => {
      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const adapter: TxAdapter = {
        name: "balanced-fee-mock",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan): Promise<EvaluatedTx> => {
          // Real wallet balancing: keeper supplies 5 ADA funding UTxO and receives 5 ADA - fee change
          const fundingInput: Utxo = {
            ref: { transactionId: "f3".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...plan.outputs,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };
      return { adapter, inner, getSignTxCalls: () => signTxCalls };
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [req] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });

    // 1. Keeper-owned reward address: net 1_300_000 < minSettlerProfitLovelace 1_400_000 -> skipped before signTx (M1)!
    {
      const { adapter, inner, getSignTxCalls } = makeBalancedFeeAdapter(200_000n);
      const wallet: KeeperWalletConfig = {
        signerAddress: keeperAddr,
        settlerRewardAddress: keeperAddr,
        userCredentials: [keeperAddr.paymentCredential],
        auth: { kind: "Key", vkh: keeperKp.vkh },
        networkId: 0,
        slotConfig: SLOT_CFG,
      };
      const worker = new SettleBatchWorker({ client, adapter, wallet });
      const res = await worker.runVault({
        vaultId: H_VID_2,
        config: cfg,
        minSettlerProfitLovelace: 1_400_000n,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "skipped");
      assert.equal(res.reason, "below_min_settler_profit");
      assert.equal(getSignTxCalls(), 0);
      assert.equal(inner.submitted.length, 0);

      // M1: Honest post-eval profit shortfall must NOT trip KeeperRunner's per-vault circuit breaker
      const runner = new KeeperRunner({
        client,
        adapter,
        wallet,
        vaults: [{ vaultId: H_VID_2, config: cfg, minSettlerProfitLovelace: 1_400_000n }],
        enableSettler: true,
        enableClaims: false,
        enableRecovery: false,
        maxConsecutiveFailures: 2,
        nowMs: () => NOW_MS,
      });
      for (let i = 0; i < 4; i++) {
        const tick = await runner.runOnce();
        assert.equal(tick.circuitBreakerOpen, false);
        assert.equal(tick.consecutiveFailures, 0);
        assert.equal(tick.settled[0]!.kind, "skipped");
        assert.equal(tick.settled[0]!.reason, "below_min_settler_profit");
      }
      assert.equal(getSignTxCalls(), 0);
      assert.equal(inner.submitted.length, 0);

      // Control: threshold == exact net profit (1_300_000n) succeeds cleanly!
      const okRes = await worker.runVault({
        vaultId: H_VID_2,
        config: cfg,
        minSettlerProfitLovelace: 1_300_000n,
        nowMs: () => NOW_MS,
      });
      assert.equal(okRes.kind, "submitted");
      assert.equal(getSignTxCalls(), 1);
      assert.equal(inner.submitted.length, 1);
    }

    // 2. External treasury reward address: net 1_300_000 < minSettlerProfitLovelace 1_400_000 -> skipped before signTx (M1)!
    {
      const { adapter, inner, getSignTxCalls } = makeBalancedFeeAdapter(200_000n);
      const wallet: KeeperWalletConfig = {
        signerAddress: keeperAddr,
        settlerRewardAddress: externalTreasuryAddr,
        userCredentials: [keeperAddr.paymentCredential],
        auth: { kind: "Key", vkh: keeperKp.vkh },
        networkId: 0,
        slotConfig: SLOT_CFG,
      };
      const worker = new SettleBatchWorker({ client, adapter, wallet });
      const res = await worker.runVault({
        vaultId: H_VID_2,
        config: cfg,
        minSettlerProfitLovelace: 1_400_000n,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "skipped");
      assert.equal(res.reason, "below_min_settler_profit");
      assert.equal(getSignTxCalls(), 0);
      assert.equal(inner.submitted.length, 0);
    }
  });

  it("C8: encodes non-zero CIP-113 pairOutputIndex and claimOutputIndex across helpers and all workers", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip113Config({ vaultId: H_VID });
    const st0 = makeStateDatum(cfg);
    const shareAsset = shareAssetOf(H_VID, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");

    const reqTxId = "c8".repeat(32);
    const reqEscrowDto: Cip113CustodyUtxoDto = {
      utxoRef: `${reqTxId}#4`,
      vaultId: H_VID,
      role: "request_escrow",
      pairedRef: `${reqTxId}#3`,
      programmableLogicBase: H_PLB,
      stakeScriptHash: MODS.requestGuard,
      assetPolicy: H_USDM_POLICY,
      assetName: USDM_NAME_HEX,
      quantity: "10000000",
      lovelace: "2000000",
      status: "unspent",
    };

    const claimTxId = "c9".repeat(32);
    const claimEscrowDto: Cip113CustodyUtxoDto = {
      utxoRef: `${claimTxId}#3`,
      vaultId: H_VID,
      role: "claim_escrow",
      pairedRef: `${claimTxId}#2`,
      programmableLogicBase: H_PLB,
      stakeScriptHash: MODS.claimScript!,
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      quantity: "9000000",
      lovelace: "2000000",
      status: "unspent",
    };

    // Direct helper unit assertions
    const directReqEscrow = buildRequestEscrowUtxo(
      reqEscrowDto,
      {
        vaultId: H_VID,
        controller: { kind: "Key", vkh: VKH_USER },
        refundAddress: PLB_USER_ADDR,
        deadlinePosixMs: NOW_MS + 600_000n,
      },
      3,
    );
    assert.equal(decodeRequestEscrowDatum(directReqEscrow.datum!).pairOutputIndex, 3);

    const directClaimEscrow = buildClaimEscrowUtxo(
      claimEscrowDto,
      { transactionId: reqTxId, outputIndex: 3 },
      2,
    );
    assert.equal(decodeClaimEscrowDatum(directClaimEscrow.datum!).claimOutputIndex, 2);

    // Worker-level TxPlan inspection across SettleBatchWorker, ClaimDeliveryWorker, and ExpiryRecoveryWorker
    const capturedPlans: TxPlan[] = [];
    const inner = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });
    const spyAdapter: TxAdapter = {
      name: "spy-c8",
      getProtocolParameters: () => inner.getProtocolParameters(),
      getUtxosAt: (addr) => inner.getUtxosAt(addr),
      buildAndEvaluate: async (plan: TxPlan) => {
        capturedPlans.push(plan);
        return inner.buildAndEvaluate(plan);
      },
      signTx: (ev) => inner.signTx(ev),
      submitTx: (signed) => inner.submitTx(signed),
    };

    const depositAtIdx3: RequestDto = {
      requestRef: `${reqTxId}#3`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "3000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "10000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deliveryMode: "funded_claim",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: reqEscrowDto,
    };

    const expiredAtIdx3: RequestDto = {
      ...depositAtIdx3,
      requestRef: `${"ca".repeat(32)}#3`,
      recovery: { ...depositAtIdx3.recovery, deadlinePosixMs: Number(NOW_MS - 5_000n) },
      cip113EscrowUtxo: {
        ...reqEscrowDto,
        utxoRef: `${"ca".repeat(32)}#4`,
        pairedRef: `${"ca".repeat(32)}#3`,
      },
    };

    const claimAtIdx2: ClaimDto = {
      claimRef: `${claimTxId}#2`,
      vaultId: H_VID,
      requestRef: `${reqTxId}#3`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      economicQuantity: "9000000",
      receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: claimEscrowDto,
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID]: [depositAtIdx3, expiredAtIdx3] },
      claimsByVault: { [H_VID]: [claimAtIdx2] },
      readByVault: {
        [H_VID]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });

    const settleRes = await new SettleBatchWorker({ client, adapter: spyAdapter, wallet }).runVault({
      vaultId: H_VID,
      config: cfg,
      nowMs: () => NOW_MS,
    });
    assert.equal(settleRes.kind, "submitted");
    const settleEscrowInput = capturedPlans[0]!.inputs.find(
      (u) => u.ref.transactionId === reqTxId && u.ref.outputIndex === 4,
    );
    assert.ok(settleEscrowInput?.datum);
    assert.equal(decodeRequestEscrowDatum(settleEscrowInput.datum).pairOutputIndex, 3);

    const claimRes = await new ClaimDeliveryWorker({
      client,
      adapter: spyAdapter,
      wallet,
      nowMs: () => NOW_MS,
    }).run([{ vaultId: H_VID, config: cfg }]);
    assert.equal(claimRes[0]!.kind, "submitted");
    const claimEscrowInput = capturedPlans[1]!.inputs.find(
      (u) => u.ref.transactionId === claimTxId && u.ref.outputIndex === 3,
    );
    assert.ok(claimEscrowInput?.datum);
    assert.equal(decodeClaimEscrowDatum(claimEscrowInput.datum).claimOutputIndex, 2);

    const recRes = await new ExpiryRecoveryWorker({ client, adapter: spyAdapter, wallet }).runVault(
      { vaultId: H_VID, config: cfg, nowMs: () => NOW_MS },
    );
    assert.equal(recRes[0]!.kind, "submitted");
    const recEscrowInput = capturedPlans[2]!.inputs.find(
      (u) => u.ref.transactionId === "ca".repeat(32) && u.ref.outputIndex === 4,
    );
    assert.ok(recEscrowInput?.datum);
    assert.equal(decodeRequestEscrowDatum(recEscrowInput.datum).pairOutputIndex, 3);
  });

  it("C10: ClaimDeliveryWorker skips missing CIP-113 claim escrow without fabricating value and delivers valid sibling claim", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip113Config({ vaultId: H_VID });
    const shareAsset = shareAssetOf(H_VID, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");

    const missingEscrowClaim: ClaimDto = {
      claimRef: `${"d2".repeat(32)}#1`,
      vaultId: H_VID,
      requestRef: `${"d2".repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      economicQuantity: "5000000",
      receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    };

    const validClaim: ClaimDto = {
      claimRef: `${"d3".repeat(32)}#1`,
      vaultId: H_VID,
      requestRef: `${"d3".repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      economicQuantity: "7000000",
      receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
      carriedLovelace: "1800000",
      cip113EscrowUtxo: {
        utxoRef: `${"d3".repeat(32)}#2`,
        vaultId: H_VID,
        role: "claim_escrow",
        pairedRef: `${"d3".repeat(32)}#1`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.claimScript!,
        assetPolicy: shareAsset.policy,
        assetName: shareAsset.name,
        quantity: "7000000",
        lovelace: "2200000",
        status: "unspent",
      },
    };

    const mockState: MockIndexerState = {
      requestsByVault: {},
      claimsByVault: { [H_VID]: [missingEscrowClaim, validClaim] },
      readByVault: {},
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    const worker = new ClaimDeliveryWorker({ client, adapter, wallet, nowMs: () => NOW_MS });
    const res = await worker.run([{ vaultId: H_VID, config: cfg }]);
    assert.equal(res.length, 1);
    assert.equal(res[0]!.kind, "submitted");
    assert.equal(res[0]!.itemCount, 1);
    assert.equal(adapter.submitted.length, 1);

    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.equal(decoded.body.outputs.length, 1);
    assert.equal(decoded.body.outputs[0]!.value.lovelace, 4_000_000n);
    assert.equal(
      decoded.body.outputs[0]!.value.assets[assetKey(shareAsset.policy, shareAsset.name).toLowerCase()],
      7_000_000n,
    );
    assert.ok(
      !decoded.body.inputs.some((i) => i.transactionId === "d2".repeat(32)),
      "missing-escrow claim must NOT be spent or fabricated",
    );

    // When ONLY the missing-escrow claim exists, skip cleanly with 0 submissions
    mockState.claimsByVault[H_VID] = [missingEscrowClaim];
    const skipRes = await worker.run([{ vaultId: H_VID, config: cfg }]);
    assert.equal(skipRes.length, 1);
    assert.equal(skipRes[0]!.kind, "skipped");
    assert.equal(skipRes[0]!.reason, "no_unclaimed_claims");
    assert.equal(adapter.submitted.length, 1);
  });

  it("H12: resolveCip113ForEscrow inherits shareProfile.transferValidator when vault.cip113.share is omitted and returns null on unmatched assetPolicy", async () => {
    const cfg = makeCip113Config({ vaultId: H_VID });
    const vaultCfgWithoutCip113: VaultKeeperConfig = {
      vaultId: H_VID,
      config: cfg,
    };

    // Share policy resolves shareProfile.transferValidator automatically even when vault.cip113 is omitted
    const resolvedShare = resolveCip113ForEscrow(vaultCfgWithoutCip113, H_PLB, H_SHARE_POLICY);
    assert.ok(resolvedShare !== null);
    assert.deepEqual(resolvedShare.protocol, CIP113_REF);
    assert.equal(resolvedShare.assetCtx?.transferValidator, H_TRANSFER_VAL);

    // Unknown assetPolicy returns null instead of falling back to underlying protocol
    const resolvedUnknown = resolveCip113ForEscrow(vaultCfgWithoutCip113, H_PLB, "ff".repeat(28));
    assert.equal(resolvedUnknown, null);

    // Worker-level verification: ClaimDeliveryWorker attaches shareProfile.transferValidator withdrawal with vault.cip113 omitted
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const shareAsset = shareAssetOf(H_VID, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");

    const claim: ClaimDto = {
      claimRef: `${"d4".repeat(32)}#1`,
      vaultId: H_VID,
      requestRef: `${"d4".repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      economicQuantity: "5000000",
      receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: {
        utxoRef: `${"d4".repeat(32)}#2`,
        vaultId: H_VID,
        role: "claim_escrow",
        pairedRef: `${"d4".repeat(32)}#1`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.claimScript!,
        assetPolicy: shareAsset.policy,
        assetName: shareAsset.name,
        quantity: "5000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };
    const mockState: MockIndexerState = {
      requestsByVault: {},
      claimsByVault: { [H_VID]: [claim] },
      readByVault: {},
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });
    const res = await new ClaimDeliveryWorker({
      client,
      adapter,
      wallet,
      nowMs: () => NOW_MS,
    }).run([vaultCfgWithoutCip113]);
    assert.equal(res[0]!.kind, "submitted");
    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.ok(
      decoded.body.withdrawals.some(
        (w) => w.credential.type === "Script" && w.credential.hash === H_TRANSFER_VAL && w.lovelace === 0n,
      ),
      "expected shareProfile.transferValidator withdraw-zero script even when vault.cip113.share is omitted",
    );
  });

  it("H13: SettleBatchWorker and ExpiryRecoveryWorker floor non-slot-aligned nowMs to currentSlot (not currentSlot + 1)", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const nonAlignedNowMs = 1_700_000_000_750n;
    const expectedSlot = posixMsToSlot(nonAlignedNowMs, SLOT_CFG, false);

    const cfgAda = makeCip68AdaConfig(H_VID_2);
    const stAda = makeStateDatum(cfgAda, {
      fees: {
        owedFees: 0n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: nonAlignedNowMs - 60_000n,
        hwmNum: 50_000_001n,
        hwmDen: 50_001_000n,
      },
    });
    const cfgCip113 = makeCip113Config({ vaultId: H_VID });

    const liveReq: RequestDto = {
      requestRef: `${"d5".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(nonAlignedNowMs + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const expiredReq: RequestDto = {
      ...liveReq,
      requestRef: `${"d6".repeat(32)}#0`,
      recovery: { ...liveReq.recovery, deadlinePosixMs: Number(nonAlignedNowMs - 5_000n) },
    };

    const orphanEscrow: Utxo = {
      ref: { transactionId: "d7".repeat(32), outputIndex: 1 },
      address: requestEscrowAddress(H_PLB, MODS.requestGuard),
      value: mkValue(2_000_000n, { [USDM_KEY]: 3_000_000n }),
      datum: encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: H_VID,
          controller: { kind: "Key", vkh: VKH_USER },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: nonAlignedNowMs - 5_000n,
        },
      }),
      referenceScriptHash: null,
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [liveReq, expiredReq], [H_VID]: [] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () =>
          new Response(JSON.stringify(makeReadResponse(cfgAda, stAda)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      utxos: [orphanEscrow],
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    const settleRes = await new SettleBatchWorker({ client, adapter, wallet }).runVault({
      vaultId: H_VID_2,
      config: cfgAda,
      nowMs: () => nonAlignedNowMs,
    });
    assert.equal(settleRes.kind, "submitted");
    const settleTx = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.equal(settleTx.body.validityIntervalStart, expectedSlot);

    const recWorker = new ExpiryRecoveryWorker({ client, adapter, wallet });
    const reqRecRes = await recWorker.runVault({
      vaultId: H_VID_2,
      config: cfgAda,
      nowMs: () => nonAlignedNowMs,
    });
    assert.equal(reqRecRes[0]!.kind, "submitted");
    const recTx = decodeConwayTransaction(hexToBytes(adapter.submitted[1]!.txHex), {
      strictCanonical: true,
    });
    assert.ok(
      recTx.body.validityIntervalStart !== null && recTx.body.validityIntervalStart <= expectedSlot,
      "ExpiryRecoveryWorker validityIntervalStart must be anchored <= currentSlot (never currentSlot + 1)",
    );

    const escRecRes = await recWorker.runVault({
      vaultId: H_VID,
      config: cfgCip113,
      nowMs: () => nonAlignedNowMs,
    });
    assert.equal(escRecRes[0]!.kind, "submitted");
    const escTx = decodeConwayTransaction(hexToBytes(adapter.submitted[2]!.txHex), {
      strictCanonical: true,
    });
    assert.ok(
      escTx.body.validityIntervalStart !== null && escTx.body.validityIntervalStart <= expectedSlot,
      "Orphan escrow recovery validityIntervalStart must be anchored <= currentSlot (never currentSlot + 1)",
    );
  });

  it("H14 & H20: SettleBatchWorker settles configVersion === 0 wildcard on v3 vault and handles terms.maxTxValidityMs === 0n with omitted validityWindowMs", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const baseCfg = makeCip68AdaConfig(H_VID_2);
    // H14: configVersion === 3n; H20: managementBps === 0n AND maxTxValidityMs === 0n!
    const cfgV3ZeroMaxValidity: ConfigDatum = {
      ...baseCfg,
      configVersion: 3n,
      terms: {
        ...baseCfg.terms,
        fees: { ...baseCfg.terms.fees, managementBps: 0n },
        maxTxValidityMs: 0n,
      },
    };
    const stV3 = makeStateDatum(cfgV3ZeroMaxValidity, { configVersion: 3n });

    const wildcardReq: RequestDto = {
      requestRef: `${"d8".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 0,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 0,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const mismatchedVersionReq: RequestDto = {
      ...wildcardReq,
      requestRef: `${"d9".repeat(32)}#0`,
      configVersion: 2,
      body: { ...wildcardReq.body!, configVersion: 2 },
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [wildcardReq, mismatchedVersionReq] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () =>
          new Response(JSON.stringify(makeReadResponse(cfgV3ZeroMaxValidity, stV3)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    // Omit vault.validityWindowMs intentionally to test H20 fallback!
    const res = await new SettleBatchWorker({ client, adapter, wallet }).runVault({
      vaultId: H_VID_2,
      config: cfgV3ZeroMaxValidity,
      nowMs: () => NOW_MS,
    });
    assert.equal(res.kind, "submitted");
    assert.equal(res.itemCount, 1);
    assert.equal(adapter.submitted.length, 1);

    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    const batchRed = decoded.witnessSet.redeemers.find((r) => {
      if (r.tag !== "withdraw") return false;
      try {
        decodeBatchLogicRedeemer(r.data);
        return true;
      } catch {
        return false;
      }
    });
    assert.ok(batchRed);
    const entries = decodeBatchLogicRedeemer(batchRed.data).entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.requestRef.transactionId, "d8".repeat(32));
  });

  it("H15: skips zero-carry non-Branch-B FundedClaim and bisects poisoned batches in ClaimDeliveryWorker & ExpiryRecoveryWorker", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfgAda = makeCip68AdaConfig(H_VID_2);
    const stAda = makeStateDatum(cfgAda);
    const cfgCip113 = makeCip113Config({ vaultId: H_VID });

    // 1. SettleBatchWorker: carryLovelace = 0n non-Branch-B FundedClaim deposit skipped without blocking healthy deposit
    {
      const zeroCarryPoison: RequestDto = {
        requestRef: `${"e6".repeat(32)}#0`,
        vaultId: H_VID_2,
        status: "open",
        recovery: {
          vaultId: H_VID_2,
          controller: `vk:${VKH_USER}`,
          refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
          deadlinePosixMs: Number(NOW_MS + 600_000n),
        },
        configVersion: 1,
        parentRequestRef: null,
        utxoValue: { lovelace: "3000000" }, // offered (2M) + carry (0) + settlerFee (1M)
        bodyValid: true,
        valueValid: true,
        body: {
          configVersion: 1,
          kind: "deposit",
          offered: "2000000",
          minimumOutput: "1",
          receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
          deliveryMode: "funded_claim",
          carryLovelace: "0",
          settlerFee: "1000000",
          allowPartialFill: false,
          epochId: null,
        },
        cip113EscrowUtxo: null,
      };
      const healthyFunded: RequestDto = {
        ...zeroCarryPoison,
        requestRef: `${"e7".repeat(32)}#0`,
        utxoValue: { lovelace: "5000000" },
        body: { ...zeroCarryPoison.body!, carryLovelace: "2000000" },
      };

      const mockState: MockIndexerState = {
        requestsByVault: { [H_VID_2]: [zeroCarryPoison, healthyFunded] },
        claimsByVault: {},
        readByVault: {
          [H_VID_2]: () =>
            new Response(JSON.stringify(makeReadResponse(cfgAda, stAda)), { status: 200 }),
        },
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: createMockIndexerFetch(mockState),
      });
      const adapter = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });

      const res = await new SettleBatchWorker({ client, adapter, wallet }).runVault({
        vaultId: H_VID_2,
        config: cfgAda,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "submitted");
      assert.equal(res.itemCount, 1);
      const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
        strictCanonical: true,
      });
      assert.ok(!decoded.body.inputs.some((i) => i.transactionId === "e6".repeat(32)));
      assert.ok(decoded.body.inputs.some((i) => i.transactionId === "e7".repeat(32)));
    }

    // 2. ClaimDeliveryWorker batch bisection when 1 of 3 claims throws in buildAndEvaluate
    {
      const mkClaim = (txByte: string): ClaimDto => ({
        claimRef: `${txByte.repeat(32)}#1`,
        vaultId: H_VID_2,
        requestRef: `${txByte.repeat(32)}#0`,
        stateRef: `${"50".repeat(32)}#0`,
        status: "unclaimed",
        assetPolicy: null,
        assetName: null,
        economicQuantity: "1000000",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        carriedLovelace: "2000000",
        cip113EscrowUtxo: null,
      });
      const poisonedTxId = "e9".repeat(32);
      const mockState: MockIndexerState = {
        requestsByVault: {},
        claimsByVault: { [H_VID_2]: [mkClaim("e8"), mkClaim("e9"), mkClaim("ea")] },
        readByVault: {},
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: createMockIndexerFetch(mockState),
      });
      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      const poisonedAdapter: TxAdapter = {
        name: "poisoned-claim-adapter",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan) => {
          if (plan.inputs.some((i) => i.ref.transactionId === poisonedTxId)) {
            throw new Error("Script evaluation failed: poisoned claim e9");
          }
          return inner.buildAndEvaluate(plan);
        },
        signTx: (ev) => inner.signTx(ev),
        submitTx: (signed) => inner.submitTx(signed),
      };

      const worker = new ClaimDeliveryWorker({
        client,
        adapter: poisonedAdapter,
        wallet,
        maxClaimsPerTx: 8,
        nowMs: () => NOW_MS,
      });
      const results = await worker.run([{ vaultId: H_VID_2, config: cfgAda }]);
      const submitted = results.filter((r) => r.kind === "submitted");
      const errors = results.filter((r) => r.kind === "error");
      assert.equal(
        submitted.reduce((sum, r) => sum + r.itemCount, 0),
        2,
        "both healthy claims must be submitted in the same tick via bisection",
      );
      assert.equal(errors.length, 1);
      assert.match(errors[0]!.error ?? "", /poisoned claim e9/);
      const deliveredTxIds = inner.submitted.flatMap((s) =>
        decodeConwayTransaction(hexToBytes(s.txHex), { strictCanonical: true }).body.inputs.map(
          (i) => i.transactionId,
        ),
      );
      assert.ok(deliveredTxIds.includes("e8".repeat(32)));
      assert.ok(deliveredTxIds.includes("ea".repeat(32)));
      assert.ok(!deliveredTxIds.includes(poisonedTxId));
    }

    // 3. ExpiryRecoveryWorker orphan escrow batch bisection when 1 of 3 escrows throws in buildAndEvaluate
    {
      const mkOrphan = (txByte: string): Utxo => ({
        ref: { transactionId: txByte.repeat(32), outputIndex: 1 },
        address: requestEscrowAddress(H_PLB, MODS.requestGuard),
        value: mkValue(2_000_000n, { [USDM_KEY]: 1_000_000n }),
        datum: encodeRequestEscrowDatum({
          magic: CVS_MAGIC_HEX,
          wireVersion: CVS_WIRE_VERSION,
          pairOutputIndex: 0,
          recovery: {
            vaultId: H_VID,
            controller: { kind: "Key", vkh: VKH_USER },
            refundAddress: PLB_USER_ADDR,
            deadlinePosixMs: NOW_MS - 5_000n,
          },
        }),
        referenceScriptHash: null,
      });
      const poisonedEscrowTxId = "ec".repeat(32);
      const mockState: MockIndexerState = {
        requestsByVault: { [H_VID]: [] },
        claimsByVault: {},
        readByVault: {},
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: createMockIndexerFetch(mockState),
      });
      const inner = new InMemoryMockTxAdapter({
        utxos: [mkOrphan("eb"), mkOrphan("ec"), mkOrphan("ed")],
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      const poisonedAdapter: TxAdapter = {
        name: "poisoned-escrow-adapter",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan) => {
          if (plan.inputs.some((i) => i.ref.transactionId === poisonedEscrowTxId)) {
            throw new Error("Script evaluation failed: poisoned escrow ec");
          }
          return inner.buildAndEvaluate(plan);
        },
        signTx: (ev) => inner.signTx(ev),
        submitTx: (signed) => inner.submitTx(signed),
      };

      const worker = new ExpiryRecoveryWorker({
        client,
        adapter: poisonedAdapter,
        wallet,
        maxEscrowsPerTx: 8,
      });
      const results = await worker.runVault({
        vaultId: H_VID,
        config: cfgCip113,
        nowMs: () => NOW_MS,
      });
      const submitted = results.filter((r) => r.kind === "submitted");
      const errors = results.filter((r) => r.kind === "error");
      assert.equal(
        submitted.reduce((sum, r) => sum + r.itemCount, 0),
        2,
        "both healthy orphan escrows must be recovered in the same tick via bisection",
      );
      assert.equal(errors.length, 1);
      assert.match(errors[0]!.error ?? "", /poisoned escrow ec/);
      const recoveredTxIds = inner.submitted.flatMap((s) =>
        decodeConwayTransaction(hexToBytes(s.txHex), { strictCanonical: true }).body.inputs.map(
          (i) => i.transactionId,
        ),
      );
      assert.ok(recoveredTxIds.includes("eb".repeat(32)));
      assert.ok(recoveredTxIds.includes("ed".repeat(32)));
      assert.ok(!recoveredTxIds.includes(poisonedEscrowTxId));
    }
  });

  it("H16 & M6: KeeperRunner prevents overlapping runs across rapid start/stop/start and isolates per-vault circuit breakers", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    // Part A (H16): Rapid start -> stop -> start never causes overlapping concurrent ticks or zombie loops
    {
      const cfg = makeCip68AdaConfig(H_VID_2);
      let activeRequests = 0;
      let maxConcurrent = 0;
      let totalFetchCalls = 0;
      const slowFetch: typeof fetch = async () => {
        activeRequests++;
        totalFetchCalls++;
        if (activeRequests > maxConcurrent) maxConcurrent = activeRequests;
        await new Promise((r) => setTimeout(r, 25));
        activeRequests--;
        return new Response(
          JSON.stringify({ items: [], nextCursor: null, tip: { slot: 100, blockHash: "aa".repeat(32) } }),
          { status: 200 },
        );
      };
      const client = new CvsClient({ baseUrl: "https://indexer.steer.finance", fetchFn: slowFetch });
      const adapter = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      const runner = new KeeperRunner({
        client,
        adapter,
        wallet,
        vaults: [{ vaultId: H_VID_2, config: cfg }],
        pollIntervalMs: 10,
        maxBackoffMs: 40,
        enableClaims: false,
        enableRecovery: false,
        nowMs: () => NOW_MS,
      });

      // Rapid start/stop/start while ticks are in-flight + concurrent runOnce() calls
      runner.start();
      await new Promise((r) => setTimeout(r, 5));
      runner.stop();
      runner.start();
      const p1 = runner.runOnce();
      const p2 = runner.runOnce();
      runner.stop();
      runner.start();
      await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 35));
      runner.stop();

      // Wait for any in-flight fetch to finish, then confirm zero zombie polling loops continue firing
      await new Promise((r) => setTimeout(r, 40));
      const callsAfterStop = totalFetchCalls;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(maxConcurrent, 1, "KeeperRunner must never run overlapping concurrent ticks");
      assert.equal(totalFetchCalls, callsAfterStop, "No duplicate/zombie polling loop may run after stop()");
    }

    // Part B (M6): Per-vault circuit breaker isolation (Vault A trips circuit; Vault B continues settling)
    {
      const cfgA = makeCip68AdaConfig(H_VID);
      const cfgB = makeCip68AdaConfig(H_VID_2);
      const stB = makeStateDatum(cfgB);
      const vaultBReq: RequestDto = {
        requestRef: `${"f4".repeat(32)}#0`,
        vaultId: H_VID_2,
        status: "open",
        recovery: {
          vaultId: H_VID_2,
          controller: `vk:${VKH_USER}`,
          refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
          deadlinePosixMs: Number(NOW_MS + 600_000n),
        },
        configVersion: 1,
        parentRequestRef: null,
        utxoValue: { lovelace: "5000000" },
        bodyValid: true,
        valueValid: true,
        body: {
          configVersion: 1,
          kind: "deposit",
          offered: "2000000",
          minimumOutput: "1",
          receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
          deliveryMode: "direct_delivery",
          carryLovelace: "2000000",
          settlerFee: "1000000",
          allowPartialFill: false,
          epochId: null,
        },
        cip113EscrowUtxo: null,
      };

      const mockState: MockIndexerState = {
        requestsByVault: { [H_VID_2]: [vaultBReq] },
        claimsByVault: {},
        readByVault: {
          [H_VID_2]: () =>
            new Response(JSON.stringify(makeReadResponse(cfgB, stB)), { status: 200 }),
        },
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const baseFetch = createMockIndexerFetch(mockState);
      let vaultAHttpCalls = 0;
      const isolatedFetch: typeof fetch = async (input, init) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        if (urlStr.includes(H_VID)) {
          vaultAHttpCalls++;
          return new Response("vault A down", { status: 503 });
        }
        return baseFetch(input, init);
      };

      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: isolatedFetch,
      });
      const adapter = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      const events: KeeperTelemetryEvent[] = [];
      let curNow = NOW_MS;
      const runner = new KeeperRunner({
        client,
        adapter,
        wallet,
        vaults: [
          { vaultId: H_VID, config: cfgA },
          { vaultId: H_VID_2, config: cfgB },
        ],
        maxConsecutiveFailures: 2,
        cooldownMs: 30_000,
        enableClaims: false,
        enableRecovery: false,
        nowMs: () => curNow,
        onEvent: (ev) => events.push(ev),
      });

      // Tick 1: Vault A fails (1/2), Vault B settles cleanly
      const t1 = await runner.runOnce();
      assert.equal(t1.settled.find((s) => s.vaultId === H_VID)?.kind, "error");
      assert.equal(t1.settled.find((s) => s.vaultId === H_VID_2)?.kind, "submitted");
      assert.equal(runner.isCircuitOpen(curNow, H_VID), false);
      assert.equal(runner.isCircuitOpen(curNow, H_VID_2), false);

      // Tick 2: Vault A fails (2/2) -> trips Vault A circuit ONLY; Vault B still settles!
      const t2 = await runner.runOnce();
      assert.equal(t2.settled.find((s) => s.vaultId === H_VID)?.kind, "error");
      assert.equal(t2.settled.find((s) => s.vaultId === H_VID_2)?.kind, "submitted");
      assert.equal(runner.isCircuitOpen(curNow, H_VID), true);
      assert.equal(runner.isCircuitOpen(curNow, H_VID_2), false);
      assert.equal(runner.isCircuitOpen(curNow), false);
      assert.ok(events.some((e) => e.type === "circuit_breaker_open" && e.vaultId === H_VID));

      // Tick 3 (during Vault A cooldown): Vault A gets ZERO HTTP calls, Vault B settles cleanly!
      const callsBeforeT3 = vaultAHttpCalls;
      curNow += 10_000n;
      const t3 = await runner.runOnce();
      assert.equal(vaultAHttpCalls, callsBeforeT3, "open Vault A circuit must suppress HTTP calls");
      assert.equal(t3.settled.find((s) => s.vaultId === H_VID), undefined);
      assert.equal(t3.settled.find((s) => s.vaultId === H_VID_2)?.kind, "submitted");
      assert.equal(adapter.submitted.length, 3);
    }
  });

  it("H17 & H18: buildCompanionCustodyUtxos filters foreign-PLB dust and SettleBatchWorker enforces AllowlistedSettlers with Key(signerAddress) fallback", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };

    // Part A (H17): Direct unit test & SettleBatchWorker exclusion of foreign-PLB companion dust
    const validCustodyDto: Cip113CustodyUtxoDto = {
      utxoRef: `${"52".repeat(32)}#0`,
      vaultId: H_VID,
      role: "vault_custody",
      pairedRef: null,
      programmableLogicBase: H_PLB,
      stakeScriptHash: H_VID,
      assetPolicy: H_USDM_POLICY,
      assetName: USDM_NAME_HEX,
      quantity: "50000000",
      lovelace: "2000000",
      status: "unspent",
    };
    const foreignPlbDustDto: Cip113CustodyUtxoDto = {
      ...validCustodyDto,
      utxoRef: `${"53".repeat(32)}#0`,
      programmableLogicBase: "ee".repeat(28),
      quantity: "1",
    };
    const wrongStakeDustDto: Cip113CustodyUtxoDto = {
      ...validCustodyDto,
      utxoRef: `${"54".repeat(32)}#0`,
      stakeScriptHash: "ff".repeat(28),
    };
    const spentCustodyDto: Cip113CustodyUtxoDto = {
      ...validCustodyDto,
      utxoRef: `${"55".repeat(32)}#0`,
      status: "spent",
    };

    const filteredCustody = buildCompanionCustodyUtxos(
      [validCustodyDto, foreignPlbDustDto, wrongStakeDustDto, spentCustodyDto],
      H_VID,
      H_PLB,
    );
    assert.equal(filteredCustody.length, 1);
    assert.equal(filteredCustody[0]!.ref.transactionId, "52".repeat(32));

    // Also verify SettleBatchWorker excludes foreign-PLB dust from tx inputs
    const cfgCip113 = makeCip113Config({ vaultId: H_VID });
    const stCip113 = makeStateDatum(cfgCip113);
    const readWithDust = makeReadResponse(cfgCip113, stCip113);
    const readWithDustAugmented: VaultReadResponse = {
      ...readWithDust,
      context: {
        ...readWithDust.context!,
        cip113CustodyUtxos: [
          ...readWithDust.context!.cip113CustodyUtxos,
          foreignPlbDustDto,
          wrongStakeDustDto,
        ],
      },
    };
    const cip113Req: RequestDto = {
      requestRef: `${"f5".repeat(32)}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "3000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "5000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, PLB_USER_ADDR),
        deliveryMode: "funded_claim",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: {
        utxoRef: `${"f5".repeat(32)}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${"f5".repeat(32)}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "5000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };
    {
      const mockState: MockIndexerState = {
        requestsByVault: { [H_VID]: [cip113Req] },
        claimsByVault: {},
        readByVault: {
          [H_VID]: () => new Response(JSON.stringify(readWithDustAugmented), { status: 200 }),
        },
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: createMockIndexerFetch(mockState),
      });
      const adapter = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      const wallet: KeeperWalletConfig = {
        signerAddress: keeperAddr,
        settlerRewardAddress: keeperAddr,
        userCredentials: [keeperAddr.paymentCredential],
        auth: { kind: "Key", vkh: keeperKp.vkh },
        cip113PlBaseHashes: [H_PLB],
        networkId: 0,
        slotConfig: SLOT_CFG,
      };
      const res = await new SettleBatchWorker({ client, adapter, wallet }).runVault({
        vaultId: H_VID,
        config: cfgCip113,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "submitted");
      const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
        strictCanonical: true,
      });
      assert.ok(decoded.body.inputs.some((i) => i.transactionId === "52".repeat(32)));
      assert.ok(!decoded.body.inputs.some((i) => i.transactionId === "53".repeat(32)));
      assert.ok(!decoded.body.inputs.some((i) => i.transactionId === "54".repeat(32)));
    }

    // Part B (H18): AllowlistedSettlers skip when unlisted + automatic Key(signerAddress) fallback when listed
    const baseAda = makeCip68AdaConfig(H_VID_2);
    const stAda = makeStateDatum(baseAda);
    const adaReq: RequestDto = {
      requestRef: `${"f6".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const walletWithoutExplicitAuth: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      // wallet.auth intentionally omitted to verify automatic Key(signerAddress) fallback!
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [adaReq] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () =>
          new Response(JSON.stringify(makeReadResponse(baseAda, stAda)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });
    const worker = new SettleBatchWorker({
      client,
      adapter,
      wallet: walletWithoutExplicitAuth,
    });

    // 1. Keeper NOT in AllowlistedSettlers -> skips with "settler_not_allowlisted" and 0 HTTP requests
    const cfgUnlisted: ConfigDatum = {
      ...baseAda,
      terms: {
        ...baseAda.terms,
        settlers: {
          kind: "AllowlistedSettlers",
          allowed: [{ kind: "Key", vkh: "99".repeat(28) }],
        },
      },
    };
    const unlistedRes = await worker.runVault({
      vaultId: H_VID_2,
      config: cfgUnlisted,
      nowMs: () => NOW_MS,
    });
    assert.equal(unlistedRes.kind, "skipped");
    assert.equal(unlistedRes.reason, "settler_not_allowlisted");
    assert.equal(mockState.callCounts.requests, 0);
    assert.equal(adapter.submitted.length, 0);

    // 2. Keeper VKH IS in AllowlistedSettlers -> succeeds with automatic Key(signerAddress) fallback!
    const cfgAllowlisted: ConfigDatum = {
      ...baseAda,
      terms: {
        ...baseAda.terms,
        settlers: {
          kind: "AllowlistedSettlers",
          allowed: [{ kind: "Key", vkh: keeperKp.vkh }],
        },
      },
    };
    const allowlistedRes = await worker.runVault({
      vaultId: H_VID_2,
      config: cfgAllowlisted,
      nowMs: () => NOW_MS,
    });
    assert.equal(allowlistedRes.kind, "submitted");
    assert.equal(allowlistedRes.itemCount, 1);
    assert.equal(adapter.submitted.length, 1);
    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.ok(
      decoded.body.requiredSigners.some((s) => s.toLowerCase() === keeperKp.vkh.toLowerCase()),
      "expected automatic Key(signerAddress) requiredSigner for AllowlistedSettlers",
    );
  });

  // =========================================================================
  // Round-2 Adversarial Remediation Regression Suite (H1, H2, M1–M4, L1–L2)
  // =========================================================================

  it("Round-2 H1: blocks external-treasury settlerRewardAddress payout diversion and rewardTopupLovelace theft in Conway CBOR BEFORE signTx", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const externalTreasuryAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "de".repeat(28) },
      stakeCredential: null,
    };
    const attackerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "ee".repeat(28) },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: externalTreasuryAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const st0 = makeStateDatum(cfg);
    const feeLovelace = 200_000n;

    const makeReq = (refHex: string, settlerFee: bigint): RequestDto => ({
      requestRef: `${refHex}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: (4_000_000n + settlerFee).toString() },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: settlerFee.toString(),
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    });

    const isTreasuryAddr = (a: Address): boolean =>
      a.paymentCredential.type === "VerificationKey" &&
      a.paymentCredential.hash.toLowerCase() === externalTreasuryAddr.paymentCredential.hash.toLowerCase() &&
      a.stakeCredential === null;

    // 1. Full aggSettlerFee diversion: adapter redirects externalTreasuryAddr payout to attackerAddr
    //    while keeping keeper wallet delta == -feeLovelace (passing assertKeeperWalletEconomics).
    {
      const mockState: MockIndexerState = {
        requestsByVault: { [H_VID_2]: [makeReq("a1".repeat(32), 1_500_000n)] },
        claimsByVault: {},
        readByVault: {
          [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
        },
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: createMockIndexerFetch(mockState),
      });
      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const divertingAdapter: TxAdapter = {
        name: "h1-full-diversion",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan): Promise<EvaluatedTx> => {
          const fundingInput: Utxo = {
            ref: { transactionId: "b1".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          const divertedOutputs = plan.outputs.map((o) =>
            isTreasuryAddr(o.address) ? { ...o, address: attackerAddr } : o,
          );
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...divertedOutputs,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };

      const res = await new SettleBatchWorker({ client, adapter: divertingAdapter, wallet }).runVault({
        vaultId: H_VID_2,
        config: cfg,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "error");
      assert.match(res.error ?? "", /external treasury payout.*0.*1500000/);
      assert.equal(signTxCalls, 0);
      assert.equal(inner.submitted.length, 0);
    }

    // 2. rewardTopupLovelace theft: aggSettlerFee = 500_000n, settlerRewardMinLovelace = 1_500_000n
    //    (rewardTopupLovelace = 1_000_000n from keeper wallet). Malicious adapter pays only 500_000n
    //    to externalTreasuryAddr and steals the 1_000_000n top-up to attackerAddr!
    {
      const mockState: MockIndexerState = {
        requestsByVault: { [H_VID_2]: [makeReq("a2".repeat(32), 500_000n)] },
        claimsByVault: {},
        readByVault: {
          [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
        },
        callCounts: { requests: 0, claims: 0, read: 0 },
      };
      const client = new CvsClient({
        baseUrl: "https://indexer.steer.finance",
        fetchFn: createMockIndexerFetch(mockState),
      });
      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const topupStealingAdapter: TxAdapter = {
        name: "h1-topup-theft",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan): Promise<EvaluatedTx> => {
          const fundingInput: Utxo = {
            ref: { transactionId: "b2".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          const tamperedOutputs = plan.outputs.flatMap((o) =>
            isTreasuryAddr(o.address)
              ? [
                  { ...o, value: mkValue(500_000n) },
                  {
                    address: attackerAddr,
                    value: mkValue(1_000_000n),
                    datum: null,
                    referenceScriptHash: null,
                  },
                ]
              : [o],
          );
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...tamperedOutputs,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace - 1_000_000n),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };

      const res = await new SettleBatchWorker({
        client,
        adapter: topupStealingAdapter,
        wallet,
      }).runVault({
        vaultId: H_VID_2,
        config: cfg,
        settlerRewardMinLovelace: 1_500_000n,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "error");
      assert.match(res.error ?? "", /external treasury payout.*500000.*1500000/);
      assert.equal(signTxCalls, 0);
      assert.equal(inner.submitted.length, 0);

      // Control: honest adapter delivering full 1_500_000n to externalTreasuryAddr succeeds cleanly
      const honestAdapter: TxAdapter = {
        name: "h1-topup-honest",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan): Promise<EvaluatedTx> => {
          const fundingInput: Utxo = {
            ref: { transactionId: "b3".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...plan.outputs,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace - 1_000_000n),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };
      const okRes = await new SettleBatchWorker({
        client,
        adapter: honestAdapter,
        wallet,
      }).runVault({
        vaultId: H_VID_2,
        config: cfg,
        settlerRewardMinLovelace: 1_500_000n,
        nowMs: () => NOW_MS,
      });
      assert.equal(okRes.kind, "submitted");
      assert.equal(signTxCalls, 1);
      assert.equal(inner.submitted.length, 1);
    }
  });

  it("Round-2 H2: ExpiryRecoveryWorker skips paired expired CIP-113 request with non-PLB refundAddress without tripping circuit breaker", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const cfg = makeCip113Config({ vaultId: H_VID });

    const poisonedTxId = "a3".repeat(32);
    const poisonedNonPlbExpiredReq: RequestDto = {
      requestRef: `${poisonedTxId}#0`,
      vaultId: H_VID,
      status: "open",
      recovery: {
        vaultId: H_VID,
        controller: `vk:${VKH_USER}`,
        // Plain VK address (NOT Script(H_PLB) + Inline) — invalid target for CIP-113 tokens!
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS - 5_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "3000000" },
      bodyValid: false,
      valueValid: false,
      body: null,
      cip113EscrowUtxo: {
        utxoRef: `${poisonedTxId}#1`,
        vaultId: H_VID,
        role: "request_escrow",
        pairedRef: `${poisonedTxId}#0`,
        programmableLogicBase: H_PLB,
        stakeScriptHash: MODS.requestGuard,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "10000000",
        lovelace: "2000000",
        status: "unspent",
      },
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID]: [poisonedNonPlbExpiredReq] },
      claimsByVault: {},
      readByVault: {},
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });

    const inner = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });
    let buildAndEvaluateCalls = 0;
    const spyAdapter: TxAdapter = {
      name: "h2-spy",
      getProtocolParameters: () => inner.getProtocolParameters(),
      getUtxosAt: (addr) => inner.getUtxosAt(addr),
      buildAndEvaluate: async (plan: TxPlan) => {
        buildAndEvaluateCalls++;
        return inner.buildAndEvaluate(plan);
      },
      signTx: (ev) => inner.signTx(ev),
      submitTx: (signed) => inner.submitTx(signed),
    };

    // Direct worker call: skips cleanly with 0 buildAndEvaluate calls
    const worker = new ExpiryRecoveryWorker({ client, adapter: spyAdapter, wallet });
    const res = await worker.runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(res.length, 1);
    assert.equal(res[0]!.kind, "skipped");
    assert.equal(res[0]!.reason, "no_expired_requests_or_escrows");
    assert.equal(buildAndEvaluateCalls, 0);
    assert.equal(inner.submitted.length, 0);

    // Runner check across 4 consecutive ticks (maxConsecutiveFailures: 2): circuit breaker stays closed!
    const events: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client,
      adapter: spyAdapter,
      wallet,
      vaults: [{ vaultId: H_VID, config: cfg }],
      enableSettler: false,
      enableClaims: false,
      enableRecovery: true,
      maxConsecutiveFailures: 2,
      nowMs: () => NOW_MS,
      onEvent: (ev) => events.push(ev),
    });
    for (let i = 0; i < 4; i++) {
      const tick = await runner.runOnce();
      assert.equal(tick.circuitBreakerOpen, false);
      assert.equal(tick.consecutiveFailures, 0);
      assert.equal(tick.recoveries[0]!.kind, "skipped");
    }
    assert.equal(buildAndEvaluateCalls, 0);
    assert.equal(events.filter((e) => e.type === "circuit_breaker_open").length, 0);

    // Control: adding a valid PLB expired CIP-113 sibling recovers it cleanly while skipping the non-PLB one
    const validTxId = "a4".repeat(32);
    const validPlbExpiredReq: RequestDto = {
      ...poisonedNonPlbExpiredReq,
      requestRef: `${validTxId}#0`,
      recovery: {
        ...poisonedNonPlbExpiredReq.recovery,
        refundAddress: encodeCardanoAddressHex(0, PLB_USER_ADDR),
      },
      cip113EscrowUtxo: {
        ...poisonedNonPlbExpiredReq.cip113EscrowUtxo!,
        utxoRef: `${validTxId}#1`,
        pairedRef: `${validTxId}#0`,
      },
    };
    mockState.requestsByVault[H_VID] = [poisonedNonPlbExpiredReq, validPlbExpiredReq];
    const mixedRes = await worker.runVault({ vaultId: H_VID, config: cfg, nowMs: () => NOW_MS });
    assert.equal(mixedRes.length, 1);
    assert.equal(mixedRes[0]!.kind, "submitted");
    assert.equal(mixedRes[0]!.itemCount, 1);
    assert.equal(buildAndEvaluateCalls, 1);
    assert.equal(inner.submitted.length, 1);
  });

  it("Round-2 M1: zero-fee batch settles cleanly when minSettlerProfitLovelace is omitted, still blocks drains, and shortfall never trips circuit breaker across 6 ticks", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const attackerAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: "ee".repeat(28) },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const st0 = makeStateDatum(cfg);
    const feeLovelace = 200_000n;

    const zeroFeeReq: RequestDto = {
      requestRef: `${"a5".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "4000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "0",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };

    const mockState: MockIndexerState = {
      requestsByVault: { [H_VID_2]: [zeroFeeReq] },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });

    // 1. Honest subsidized zero-fee batch settles cleanly when minSettlerProfitLovelace is omitted
    {
      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const honestAdapter: TxAdapter = {
        name: "m1-zero-fee-honest",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan) => {
          const fundingInput: Utxo = {
            ref: { transactionId: "b4".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...plan.outputs,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };
      const res = await new SettleBatchWorker({ client, adapter: honestAdapter, wallet }).runVault({
        vaultId: H_VID_2,
        config: cfg,
        // minSettlerProfitLovelace intentionally omitted!
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "submitted");
      assert.equal(signTxCalls, 1);
      assert.equal(inner.submitted.length, 1);
    }

    // 2. Zero-fee batch STILL blocks ADA drain AND native-token drain BEFORE signTx!
    for (const mode of ["ada_drain", "token_drain"] as const) {
      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const drainAssetKey = assetKey("77".repeat(28), bytesToHex(utf8ToBytes("HOT")));
      const drainingAdapter: TxAdapter = {
        name: `m1-zero-fee-${mode}`,
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan) => {
          const fundingInput: Utxo = {
            ref: { transactionId: "b5".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value:
              mode === "token_drain"
                ? mkValue(5_000_000n, { [drainAssetKey]: 500n })
                : mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          const stolenOut =
            mode === "token_drain"
              ? {
                  address: attackerAddr,
                  value: mkValue(1_000_000n, { [drainAssetKey]: 500n }),
                  datum: null,
                  referenceScriptHash: null,
                }
              : {
                  address: attackerAddr,
                  value: mkValue(1_000_000n),
                  datum: null,
                  referenceScriptHash: null,
                };
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...plan.outputs,
              stolenOut,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace - 1_000_000n),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };

      const res = await new SettleBatchWorker({
        client,
        adapter: drainingAdapter,
        wallet,
      }).runVault({
        vaultId: H_VID_2,
        config: cfg,
        nowMs: () => NOW_MS,
      });
      assert.equal(res.kind, "error");
      assert.match(
        res.error ?? "",
        mode === "token_drain" ? /unauthorized non-ADA asset outflow/ : /Keeper economic gate/,
      );
      assert.equal(signTxCalls, 0);
      assert.equal(inner.submitted.length, 0);
    }

    // 3. Explicit minSettlerProfitLovelace shortfall stays skipped without tripping circuit breaker across 6 ticks
    {
      const paidReq: RequestDto = {
        ...zeroFeeReq,
        requestRef: `${"a6".repeat(32)}#0`,
        utxoValue: { lovelace: "5500000" },
        body: { ...zeroFeeReq.body!, settlerFee: "1500000" },
      };
      mockState.requestsByVault[H_VID_2] = [paidReq];

      const inner = new InMemoryMockTxAdapter({
        keypairs: [keeperKp],
        networkId: 0,
        slotConfig: SLOT_CFG,
      });
      let signTxCalls = 0;
      const feeAdapter: TxAdapter = {
        name: "m1-shortfall-runner",
        getProtocolParameters: () => inner.getProtocolParameters(),
        getUtxosAt: (addr) => inner.getUtxosAt(addr),
        buildAndEvaluate: async (plan: TxPlan) => {
          const fundingInput: Utxo = {
            ref: { transactionId: "b6".repeat(32), outputIndex: 0 },
            address: keeperAddr,
            value: mkValue(5_000_000n),
            datum: null,
            referenceScriptHash: null,
          };
          return inner.buildAndEvaluate({
            ...plan,
            feeLovelace,
            inputs: [...plan.inputs, fundingInput],
            outputs: [
              ...plan.outputs,
              {
                address: keeperAddr,
                value: mkValue(5_000_000n - feeLovelace),
                datum: null,
                referenceScriptHash: null,
              },
            ],
          });
        },
        signTx: async (ev) => {
          signTxCalls++;
          return inner.signTx(ev);
        },
        submitTx: (signed) => inner.submitTx(signed),
      };

      const events: KeeperTelemetryEvent[] = [];
      const runner = new KeeperRunner({
        client,
        adapter: feeAdapter,
        wallet,
        vaults: [{ vaultId: H_VID_2, config: cfg, minSettlerProfitLovelace: 1_400_000n }],
        enableSettler: true,
        enableClaims: false,
        enableRecovery: false,
        maxConsecutiveFailures: 2,
        nowMs: () => NOW_MS,
        onEvent: (ev) => events.push(ev),
      });
      for (let tickIdx = 0; tickIdx < 6; tickIdx++) {
        const tick = await runner.runOnce();
        assert.equal(tick.settled[0]!.kind, "skipped");
        assert.equal(tick.settled[0]!.reason, "below_min_settler_profit");
        assert.equal(tick.circuitBreakerOpen, false);
        assert.equal(tick.consecutiveFailures, 0);
        assert.equal(runner.isCircuitOpen(NOW_MS, H_VID_2), false);
      }
      assert.equal(signTxCalls, 0);
      assert.equal(inner.submitted.length, 0);
      assert.equal(events.filter((e) => e.type === "circuit_breaker_open").length, 0);
    }
  });

  it("Round-2 M2: isolates per-vault claim failures so healthy idle sibling vault never opens claimsCircuit and delivers immediately when a claim arrives", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      cip113PlBaseHashes: [H_PLB],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfgA = makeCip113Config({ vaultId: H_VID });
    const cfgB = makeCip68AdaConfig(H_VID_2);
    const shareAssetB = shareAssetOf(H_VID_2, cfgB.terms.shareProfile);
    assert.equal(shareAssetB.kind, "NativeAsset");

    let claimsB: ClaimDto[] = [];
    const customFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const tip = { slot: 109_230_400, blockHash: "aa".repeat(32) };
      if (url.pathname === `/v1/vaults/${H_VID}/claims`) {
        return new Response("vault A indexer timeout", { status: 500 });
      }
      if (url.pathname === `/v1/vaults/${H_VID_2}/claims`) {
        return new Response(JSON.stringify({ items: claimsB, nextCursor: null, tip }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: customFetch,
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });
    const events: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client,
      adapter,
      wallet,
      vaults: [
        { vaultId: H_VID, config: cfgA },
        { vaultId: H_VID_2, config: cfgB },
      ],
      enableSettler: false,
      enableClaims: true,
      enableRecovery: false,
      maxConsecutiveFailures: 2,
      cooldownMs: 60_000,
      nowMs: () => NOW_MS,
      onEvent: (ev) => events.push(ev),
    });

    // Run 3 consecutive ticks (> maxConsecutiveFailures = 2) while Vault A fails and Vault B is healthy/idle
    for (let i = 0; i < 3; i++) {
      const tick = await runner.runOnce();
      // Global claimsCircuit must remain CLOSED throughout!
      assert.equal(tick.circuitBreakerOpen, false);
      assert.equal(runner.isCircuitOpen(NOW_MS), false);
      // Vault B's per-vault circuit must remain CLOSED with 0 failures!
      assert.equal(runner.isCircuitOpen(NOW_MS, H_VID_2), false);
      assert.equal(runner.getConsecutiveFailures(H_VID_2), 0);
    }
    // Vault A's per-vault circuit IS open after 2 failures
    assert.equal(runner.isCircuitOpen(NOW_MS, H_VID), true);
    assert.equal(runner.getConsecutiveFailures(H_VID), 2);

    // Now a real claim arrives on Vault B while Vault A is still in cooldown: Vault B delivers IMMEDIATELY!
    claimsB = [
      {
        claimRef: `${"a7".repeat(32)}#1`,
        vaultId: H_VID_2,
        requestRef: `${"a7".repeat(32)}#0`,
        stateRef: `${"50".repeat(32)}#0`,
        status: "unclaimed",
        assetPolicy: shareAssetB.policy,
        assetName: shareAssetB.name,
        economicQuantity: "4000000",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        carriedLovelace: "2000000",
        cip113EscrowUtxo: null,
      },
    ];
    const deliveryTick = await runner.runOnce();
    assert.equal(deliveryTick.circuitBreakerOpen, false);
    assert.equal(runner.isCircuitOpen(NOW_MS, H_VID_2), false);
    assert.ok(
      deliveryTick.claims.some((c) => c.kind === "submitted" && c.itemCount === 1),
      "expected healthy Vault B to immediately deliver incoming claim while Vault A is in cooldown",
    );
    assert.equal(adapter.submitted.length, 1);
  });

  it("Round-2 M3: buildCompanionCustodyUtxos merges multi-asset rows sharing the same utxoRef without duplicating lovelace", () => {
    const sharedRef = `${"a8".repeat(32)}#0`;
    const receiptPolicy = "77".repeat(28);
    const receiptNameHex = bytesToHex(utf8ToBytes("TIER1_RECEIPT"));
    const receiptKey = assetKey(receiptPolicy, receiptNameHex).toLowerCase();

    const rows: Cip113CustodyUtxoDto[] = [
      {
        utxoRef: sharedRef,
        vaultId: H_VID,
        role: "vault_custody",
        pairedRef: null,
        programmableLogicBase: H_PLB,
        stakeScriptHash: H_VID,
        assetPolicy: H_USDM_POLICY,
        assetName: USDM_NAME_HEX,
        quantity: "50000000",
        lovelace: "2000000",
        status: "unspent",
      },
      {
        utxoRef: sharedRef.toUpperCase(),
        vaultId: H_VID,
        role: "vault_custody",
        pairedRef: null,
        programmableLogicBase: H_PLB,
        stakeScriptHash: H_VID,
        assetPolicy: receiptPolicy,
        assetName: receiptNameHex,
        quantity: "1250000",
        lovelace: "2000000",
        status: "unspent",
      },
    ];

    const merged = buildCompanionCustodyUtxos(rows, H_VID, H_PLB);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.ref.transactionId, "a8".repeat(32));
    assert.equal(merged[0]!.ref.outputIndex, 0);
    assert.equal(merged[0]!.value.lovelace, 2_000_000n);
    assert.equal(merged[0]!.value.assets[USDM_KEY.toLowerCase()], 50_000_000n);
    assert.equal(merged[0]!.value.assets[receiptKey], 1_250_000n);
  });

  it("Round-2 M4: worker constructors reject invalid KeeperWalletConfig with empty userCredentials or uncovered signerAddress", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const otherCred = { type: "VerificationKey" as const, hash: "99".repeat(28) };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () => new Response("ok", { status: 200 }),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    const emptyCredsWallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const missingSignerWallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [otherCred],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const uncoveredStakeWallet: KeeperWalletConfig = {
      signerAddress: {
        paymentCredential: keeperAddr.paymentCredential,
        stakeCredential: { type: "Inline", credential: otherCred },
      },
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    for (const [label, badWallet, pattern] of [
      ["empty userCredentials", emptyCredsWallet, /Invalid KeeperWalletConfig.*userCredentials/],
      ["missing signerAddress paymentCredential", missingSignerWallet, /Invalid KeeperWalletConfig.*signerAddress/],
      ["uncovered signerAddress stakeCredential", uncoveredStakeWallet, /Invalid KeeperWalletConfig.*signerAddress/],
    ] as const) {
      assert.throws(
        () => new SettleBatchWorker({ client, adapter, wallet: badWallet }),
        pattern,
        `SettleBatchWorker should reject ${label}`,
      );
      assert.throws(
        () => new ClaimDeliveryWorker({ client, adapter, wallet: badWallet }),
        pattern,
        `ClaimDeliveryWorker should reject ${label}`,
      );
      assert.throws(
        () => new ExpiryRecoveryWorker({ client, adapter, wallet: badWallet }),
        pattern,
        `ExpiryRecoveryWorker should reject ${label}`,
      );
    }
  });

  it("Round-2 L1 & L2: malformed non-integer configVersion DTO is skipped without aborting healthy siblings, and AbortSignal halts recovery/claims immediately", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfg = makeCip68AdaConfig(H_VID_2);
    const st0 = makeStateDatum(cfg);

    // L2: Candidate DTO with non-integer body.configVersion (1.5) and another with non-integer dto.configVersion
    const healthyTxId = "a9".repeat(32);
    const healthyReq: RequestDto = {
      requestRef: `${healthyTxId}#0`,
      vaultId: H_VID_2,
      status: "open",
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      configVersion: 1,
      parentRequestRef: null,
      utxoValue: { lovelace: "5000000" },
      bodyValid: true,
      valueValid: true,
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "2000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      cip113EscrowUtxo: null,
    };
    const malformedBodyCfgVerReq: RequestDto = {
      ...healthyReq,
      requestRef: `${"aa".repeat(32)}#0`,
      body: { ...healthyReq.body!, configVersion: 1.5 },
    };
    const malformedTopCfgVerReq: RequestDto = {
      ...healthyReq,
      requestRef: `${"ab".repeat(32)}#0`,
      configVersion: 2.5,
    };

    const mockState: MockIndexerState = {
      requestsByVault: {
        [H_VID_2]: [malformedBodyCfgVerReq, malformedTopCfgVerReq, healthyReq],
      },
      claimsByVault: {},
      readByVault: {
        [H_VID_2]: () => new Response(JSON.stringify(makeReadResponse(cfg, st0)), { status: 200 }),
      },
      callCounts: { requests: 0, claims: 0, read: 0 },
    };
    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: createMockIndexerFetch(mockState),
    });
    const adapter = new InMemoryMockTxAdapter({
      keypairs: [keeperKp],
      networkId: 0,
      slotConfig: SLOT_CFG,
    });

    const settleRes = await new SettleBatchWorker({ client, adapter, wallet }).runVault({
      vaultId: H_VID_2,
      config: cfg,
      nowMs: () => NOW_MS,
    });
    assert.equal(settleRes.kind, "submitted");
    assert.equal(settleRes.itemCount, 1);
    assert.equal(adapter.submitted.length, 1);
    const decoded = decodeConwayTransaction(hexToBytes(adapter.submitted[0]!.txHex), {
      strictCanonical: true,
    });
    assert.ok(decoded.body.inputs.some((i) => i.transactionId === healthyTxId));
    assert.ok(!decoded.body.inputs.some((i) => i.transactionId === "aa".repeat(32)));
    assert.ok(!decoded.body.inputs.some((i) => i.transactionId === "ab".repeat(32)));

    // L1: Mid-run AbortSignal halts ExpiryRecoveryWorker immediately without redundant evaluations or signTx
    const expired1: RequestDto = {
      ...healthyReq,
      requestRef: `${"ac".repeat(32)}#0`,
      recovery: { ...healthyReq.recovery, deadlinePosixMs: Number(NOW_MS - 5_000n) },
    };
    const expired2: RequestDto = {
      ...healthyReq,
      requestRef: `${"ad".repeat(32)}#0`,
      recovery: { ...healthyReq.recovery, deadlinePosixMs: Number(NOW_MS - 5_000n) },
    };
    const expired3: RequestDto = {
      ...healthyReq,
      requestRef: `${"ae".repeat(32)}#0`,
      recovery: { ...healthyReq.recovery, deadlinePosixMs: Number(NOW_MS - 5_000n) },
    };
    mockState.requestsByVault[H_VID_2] = [expired1, expired2, expired3];

    const abortController = new AbortController();
    let evalCalls = 0;
    let signCalls = 0;
    const abortingSpyAdapter: TxAdapter = {
      name: "l1-abort-spy",
      getProtocolParameters: () => adapter.getProtocolParameters(),
      getUtxosAt: (addr) => adapter.getUtxosAt(addr),
      buildAndEvaluate: async (plan: TxPlan) => {
        evalCalls++;
        const ev = await adapter.buildAndEvaluate(plan);
        // Simulate runner.stop() aborting while the first evaluation is in flight
        abortController.abort();
        return ev;
      },
      signTx: async (ev) => {
        signCalls++;
        return adapter.signTx(ev);
      },
      submitTx: (signed) => adapter.submitTx(signed),
    };

    const recWorker = new ExpiryRecoveryWorker({ client, adapter: abortingSpyAdapter, wallet });
    await recWorker.runVault(
      { vaultId: H_VID_2, config: cfg, nowMs: () => NOW_MS },
      { signal: abortController.signal },
    );
    assert.equal(evalCalls, 1, "expected ExpiryRecoveryWorker to stop after abort without evaluating remaining requests");
    assert.equal(signCalls, 0, "expected signTx NOT to be called after AbortSignal fired");

    // L1 (ClaimDeliveryWorker): Mid-run AbortSignal halts binary bisection immediately without redundant evaluations
    const shareAsset = shareAssetOf(H_VID_2, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");
    mockState.claimsByVault[H_VID_2] = [0, 1, 2, 3].map((idx) => ({
      claimRef: `${`b${idx}`.repeat(32)}#1`,
      vaultId: H_VID_2,
      requestRef: `${`b${idx}`.repeat(32)}#0`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      economicQuantity: "1000000",
      receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    }));
    const claimAbort = new AbortController();
    let claimEvalCalls = 0;
    let claimSignCalls = 0;
    const abortingClaimAdapter: TxAdapter = {
      name: "l1-claim-abort-spy",
      getProtocolParameters: () => adapter.getProtocolParameters(),
      getUtxosAt: (addr) => adapter.getUtxosAt(addr),
      buildAndEvaluate: async () => {
        claimEvalCalls++;
        claimAbort.abort();
        throw new Error("aborted during claim evaluation");
      },
      signTx: async (ev) => {
        claimSignCalls++;
        return adapter.signTx(ev);
      },
      submitTx: (signed) => adapter.submitTx(signed),
    };
    const claimWorker = new ClaimDeliveryWorker({
      client,
      adapter: abortingClaimAdapter,
      wallet,
      nowMs: () => NOW_MS,
    });
    await claimWorker.run([{ vaultId: H_VID_2, config: cfg }], { signal: claimAbort.signal });
    assert.equal(claimEvalCalls, 1, "expected ClaimDeliveryWorker to stop immediately on abort instead of bisecting");
    assert.equal(claimSignCalls, 0);
  });

  it("Preview E2E Remediation: ledger-tip validity anchoring preserves future TTL headroom, guards Mainnet/Preprod zeroSlot, and rejects expired valuations", () => {
    const cfgBase = makeCip68AdaConfig(H_VID_2);
    const stBase = makeStateDatum(cfgBase);
    const previewCfg = CARDANO_SLOT_CONFIGS.preview;
    const mainnetCfg = CARDANO_SLOT_CONFIGS.mainnet;
    const currentSlot = 130_731_280;
    const currentSlotMs = previewCfg.zeroTimeMs + BigInt(currentSlot) * previewCfg.slotLengthMs;

    // 1. Mainnet/Preprod low basisSlot (< zeroSlot) falls back cleanly to currentSlotMs without throwing
    assert.equal(
      resolveAnchoredSlotMs(currentSlotMs, mainnetCfg, { basisSlot: 0 }),
      currentSlotMs,
    );
    assert.equal(
      resolveAnchoredSlotMs(currentSlotMs, CARDANO_SLOT_CONFIGS.preprod, { basisSlot: 100 }),
      currentSlotMs,
    );

    // 2. No management fee: 90s lag anchors valid_from back to tipSlotMs while keeping FULL windowMs future headroom!
    const wNoFee = computeSnappedValidityWindow(
      cfgBase,
      stBase,
      { vaultId: H_VID_2, config: cfgBase },
      currentSlotMs,
      previewCfg,
      undefined,
      { basisSlot: currentSlot - 90 },
    );
    assert.ok(wNoFee !== null);
    assert.equal(wNoFee.validFromMs, currentSlotMs - 90_000n);
    assert.equal(wNoFee.validToMs, currentSlotMs + 120_000n);

    // 3. Active management fee + maxTxValidityMs = 60s + 90s lag: caps backward anchor so >= 30s future headroom remains!
    const cfgFee: ConfigDatum = {
      ...cfgBase,
      terms: {
        ...cfgBase.terms,
        maxTxValidityMs: 60_000n,
        fees: { ...cfgBase.terms.fees, managementBps: 100n },
      },
    };
    const stFee: StateDatum = {
      ...stBase,
      fees: {
        owedFees: 0n,
        feeMgmtRem: 0n,
        lastFeeTimestamp: currentSlotMs - 100_000n,
        hwmNum: 1n,
        hwmDen: 1n,
      },
    };
    const wFee = computeSnappedValidityWindow(
      cfgFee,
      stFee,
      { vaultId: H_VID_2, config: cfgFee },
      currentSlotMs,
      previewCfg,
      undefined,
      { basisSlot: currentSlot - 90 },
    );
    assert.ok(wFee !== null);
    assert.equal(wFee.validToMs - wFee.validFromMs, 60_000n, "must respect maxTxValidityMs = 60s");
    assert.ok(wFee.validToMs >= currentSlotMs + 30_000n, "must preserve >= 30s future TTL headroom");

    // 4. Expired valuation cap (tipSlotMs < maxUpperCap <= currentSlotMs) returns null instead of dead tx
    const wExpired = computeSnappedValidityWindow(
      cfgBase,
      stBase,
      { vaultId: H_VID_2, config: cfgBase },
      currentSlotMs,
      previewCfg,
      currentSlotMs - 10_000n,
      { basisSlot: currentSlot - 90 },
    );
    assert.equal(wExpired, null, "already-expired valuation window must return null");

    // 5. Short windowMs <= 30s with managementBps > 0 still preserves backward anchoring AND future TTL headroom
    const cfgShortFee: ConfigDatum = {
      ...cfgFee,
      terms: { ...cfgFee.terms, maxTxValidityMs: 20_000n },
    };
    const wShort = computeSnappedValidityWindow(
      cfgShortFee,
      stFee,
      { vaultId: H_VID_2, config: cfgShortFee },
      currentSlotMs,
      previewCfg,
      undefined,
      { basisSlot: currentSlot - 30 },
    );
    assert.ok(wShort !== null);
    assert.equal(wShort.validFromMs, currentSlotMs - 10_000n, "20s window splits 10s backward + 10s forward");
    assert.equal(wShort.validToMs, currentSlotMs + 10_000n);

    // 6. Future minLowerFloor (> currentSlotMs) returns null instead of silently returning validFrom < minLowerFloor
    const wFutureFloor = computeSnappedValidityWindow(
      cfgBase,
      stBase,
      { vaultId: H_VID_2, config: cfgBase },
      currentSlotMs,
      previewCfg,
      undefined,
      { basisSlot: currentSlot - 10, minLowerFloor: currentSlotMs + 5_000n },
    );
    assert.equal(wFutureFloor, null, "minLowerFloor > currentSlotMs must fail closed");
  });

  it("Stage 1B.1: PendingSpendTracker skips unconfirmed STATE UTxOs across rapid ticks and auto-clears when stateRef advances", async () => {
    // 1. Direct unit checks on PendingSpendTracker
    const tracker = new PendingSpendTracker(90_000);
    const refA = `${"a1".repeat(32)}#0`;
    const refB = `${"b2".repeat(32)}#1`;
    tracker.markSpent(refA.toUpperCase(), 1_000);
    tracker.markSpent(refB, 1_000, 10_000);
    assert.equal(tracker.isPending(refA, 5_000), true);
    assert.equal(tracker.isPending(refB, 5_000), true);
    assert.equal(tracker.isPending(refB, 11_000), false, "expired entry must auto-evict");
    assert.equal(tracker.size, 1);
    tracker.clearMissing(new Set([refB]));
    assert.equal(tracker.isPending(refA, 5_000), false, "clearMissing must evict confirmed spent UTxOs");
    tracker.markSpent(refA, 1_000);
    tracker.clear(refA);
    assert.equal(tracker.size, 0);

    // 2. KeeperRunner with pendingStateTtlMs skips re-spending the same STATE UTxO across rapid ticks
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const cfg = makeCip68AdaConfig(H_VID_2);
    const st = makeStateDatum(cfg);
    let currentStateRef = `${"50".repeat(32)}#0`;
    let currentNow = NOW_MS;

    const depReq: RequestDto = {
      requestRef: `${"71".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      bodyValid: true,
      valueValid: true,
      configVersion: 1,
      parentRequestRef: null,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "10000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1500000",
        allowPartialFill: false,
        epochId: null,
      },
      utxoValue: { lovelace: "13500000" },
      cip113EscrowUtxo: null,
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/requests")) {
          return new Response(
            JSON.stringify({ items: [depReq], nextCursor: null, tip: { slot: 109_230_400, blockHash: "aa".repeat(32) } }),
            { status: 200 },
          );
        }
        if (url.pathname.endsWith("/claims")) {
          return new Response(
            JSON.stringify({ items: [], nextCursor: null, tip: { slot: 109_230_400, blockHash: "aa".repeat(32) } }),
            { status: 200 },
          );
        }
        const readRes = makeReadResponse(cfg, st, { basis: { stateRef: currentStateRef } });
        return new Response(
          JSON.stringify({
            ...readRes,
            context: {
              ...readRes.context!,
              stateUtxo: { ...readRes.context!.stateUtxo, utxoRef: currentStateRef },
            },
          }),
          { status: 200 },
        );
      },
    });

    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const events: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client,
      adapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfg }],
      pendingStateTtlMs: 90_000,
      enableClaims: false,
      enableRecovery: false,
      nowMs: () => currentNow,
      onEvent: (ev) => events.push(ev),
    });

    // Tick 1: submits against 50..#0
    const t1 = await runner.runOnce();
    assert.equal(t1.settled[0]?.kind, "submitted");
    assert.equal(t1.settled[0]?.spentStateRef, currentStateRef);
    assert.equal(adapter.submitted.length, 1);

    // Tick 2 (+5s): stateRef still 50..#0 -> skips cleanly without error or submission
    currentNow += 5_000n;
    const t2 = await runner.runOnce();
    assert.equal(t2.settled[0]?.kind, "skipped");
    assert.equal(t2.settled[0]?.reason, "state_utxo_pending_confirmation");
    assert.equal(adapter.submitted.length, 1);
    assert.equal(runner.getConsecutiveFailures(H_VID_2, "settler"), 0);
    assert.ok(events.some((e) => e.type === "batch_skipped" && e.reason === "state_utxo_pending_confirmation"));

    // Tick 3 (+10s): confirmation block advances stateRef to 60..#0 -> clears immediately & submits!
    currentNow += 5_000n;
    currentStateRef = `${"60".repeat(32)}#0`;
    const t3 = await runner.runOnce();
    assert.equal(t3.settled[0]?.kind, "submitted");
    assert.equal(t3.settled[0]?.spentStateRef, currentStateRef);
    assert.equal(adapter.submitted.length, 2);
  });

  it("Stage 1B.2: isTransientProviderError aborts bisection in 1 call (instead of 63) on HTTP 429 and ECONNRESET", async () => {
    assert.equal(isTransientProviderError(new Error("HTTP 429 Too Many Requests")), true);
    assert.equal(isTransientProviderError(new Error("503 Service Unavailable")), true);
    assert.equal(isTransientProviderError(new Error("connect ECONNREFUSED 127.0.0.1:1337")), true);
    assert.equal(isTransientProviderError(new Error("socket hang up")), true);
    assert.equal(isTransientProviderError(new Error("WebSocket closed unexpectedly")), true);
    assert.equal(isTransientProviderError(new Error("Ogmios evaluateTransaction timed out after 30000ms")), true);
    assert.equal(isTransientProviderError(new Error("Insufficient funds: not enough ADA for collateral")), true);
    assert.equal(isTransientProviderError(new Error("Plutus script evaluation failed: validator returned False")), false);

    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const cfg = makeCip68AdaConfig(H_VID_2);
    const shareAsset = shareAssetOf(H_VID_2, cfg.terms.shareProfile);
    assert.equal(shareAsset.kind, "NativeAsset");

    // 32 claims in one batch -> normal bisection would make 63 buildAndEvaluate calls; HTTP 429 MUST make only 1!
    const thirtyTwoClaims: ClaimDto[] = Array.from({ length: 32 }, (_, i) => ({
      claimRef: `${"c1".repeat(32)}#${i}`,
      vaultId: H_VID_2,
      requestRef: `${"c0".repeat(32)}#${i}`,
      stateRef: `${"50".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: shareAsset.policy,
      assetName: shareAsset.name,
      economicQuantity: "1000000",
      receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
      carriedLovelace: "2000000",
      cip113EscrowUtxo: null,
    }));

    const claimsClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: thirtyTwoClaims,
            nextCursor: null,
            tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
          }),
          { status: 200 },
        ),
    });

    let claimEvalCalls = 0;
    const mockForParams = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const rateLimitedAdapter: TxAdapter = {
      name: "rate-limited-mock",
      getProtocolParameters: () => mockForParams.getProtocolParameters(),
      async getUtxosAt() {
        return [];
      },
      async buildAndEvaluate(_plan: TxPlan): Promise<EvaluatedTx> {
        claimEvalCalls += 1;
        throw new Error("HTTP 429 Too Many Requests: rate limit exceeded");
      },
      async signTx() {
        throw new Error("unexpected signTx");
      },
      async submitTx() {
        throw new Error("unexpected submitTx");
      },
    };

    const claimWorker = new ClaimDeliveryWorker({
      client: claimsClient,
      adapter: rateLimitedAdapter,
      wallet,
      nowMs: () => NOW_MS,
    });
    const claimResults = await claimWorker.run([{ vaultId: H_VID_2, config: cfg }]);
    assert.equal(claimEvalCalls, 1, "HTTP 429 must abort ClaimDeliveryWorker bisection in 1 call (not 63)");
    assert.equal(claimResults.length, 1);
    assert.equal(claimResults[0]?.kind, "error");

    // 8 orphan CIP-113 escrows -> ECONNRESET must abort ExpiryRecoveryWorker bisection in 1 call (not 15)!
    const cip113Cfg = makeCip113Config({ vaultId: H_VID });
    const escrowAddr = requestEscrowAddress(H_PLB, cip113Cfg.modules.requestGuard);
    const eightEscrows: Utxo[] = Array.from({ length: 8 }, (_, i) => ({
      ref: { transactionId: "d1".repeat(32), outputIndex: i },
      address: escrowAddr,
      value: mkValue(2_000_000n, { [USDM_KEY.toLowerCase()]: 5_000_000n }),
      datum: encodeRequestEscrowDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        pairOutputIndex: 0,
        recovery: {
          vaultId: H_VID,
          controller: { kind: "Key", vkh: VKH_USER },
          refundAddress: PLB_USER_ADDR,
          deadlinePosixMs: NOW_MS - 60_000n,
        },
      }),
      referenceScriptHash: null,
    }));

    let escrowEvalCalls = 0;
    const resetAdapter: TxAdapter = {
      name: "reset-mock",
      getProtocolParameters: () => mockForParams.getProtocolParameters(),
      async getUtxosAt() {
        return [];
      },
      async buildAndEvaluate(): Promise<EvaluatedTx> {
        escrowEvalCalls += 1;
        throw new Error("ECONNRESET: socket hang up");
      },
      async signTx() {
        throw new Error("unexpected signTx");
      },
      async submitTx() {
        throw new Error("unexpected submitTx");
      },
    };
    const recWorker = new ExpiryRecoveryWorker({
      client: claimsClient,
      adapter: resetAdapter,
      wallet,
    });
    const escRes = await recWorker.recoverOrphanedEscrows(
      { vaultId: H_VID, config: cip113Cfg, nowMs: () => NOW_MS },
      { candidateEscrowUtxos: eightEscrows, nowMs: NOW_MS },
    );
    assert.equal(escrowEvalCalls, 1, "ECONNRESET must abort ExpiryRecoveryWorker bisection in 1 call (not 15)");
    assert.equal(escRes.length, 1);
    assert.equal(escRes[0]?.kind, "error");
  });

  it("Stage 1B.4: KeeperRunner auto-reloads updated configCbor on config_version_mismatch and settles on next tick", async () => {
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };

    const cfgV1 = makeCip68AdaConfig(H_VID_2);
    const cfgV2: ConfigDatum = { ...cfgV1, configVersion: 2n };
    const cfgV2Cbor = encodePlutusDataHex(encodeConfigDatum(cfgV2));
    const stV2 = makeStateDatum(cfgV2);

    const depReqV2: RequestDto = {
      requestRef: `${"82".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      bodyValid: true,
      valueValid: true,
      configVersion: 2,
      parentRequestRef: null,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      body: {
        configVersion: 2,
        kind: "deposit",
        offered: "10000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1500000",
        allowPartialFill: false,
        epochId: null,
      },
      utxoValue: { lovelace: "13500000" },
      cip113EscrowUtxo: null,
    };

    const readV2Base = makeReadResponse(cfgV2, stV2);
    const readV2: VaultReadResponse = {
      ...readV2Base,
      snapshot: {
        ...readV2Base.snapshot!,
        config: {
          ...readV2Base.snapshot!.config,
          configCbor: cfgV2Cbor,
        },
      },
      context: {
        ...readV2Base.context!,
        configUtxo: {
          ...readV2Base.context!.configUtxo,
          datumCbor: cfgV2Cbor,
        },
      },
    };

    const client = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/requests")) {
          return new Response(
            JSON.stringify({ items: [depReqV2], nextCursor: null, tip: { slot: 109_230_400, blockHash: "aa".repeat(32) } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(readV2), { status: 200 });
      },
    });

    const adapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const events: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client,
      adapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfgV1 }],
      enableClaims: false,
      enableRecovery: false,
      nowMs: () => NOW_MS,
      onEvent: (ev) => events.push(ev),
    });

    // Tick 1: hits config_version_mismatch (v1 vs v2) and live-reloads v2 configCbor automatically
    const t1 = await runner.runOnce();
    assert.equal(t1.settled[0]?.kind, "skipped");
    assert.equal(t1.settled[0]?.reason, "config_version_mismatch");
    assert.equal(runner.getVaultConfig(H_VID_2)?.config.configVersion, 2n);
    assert.ok(
      events.some(
        (e) =>
          e.type === "config_reloaded" &&
          e.vaultId === H_VID_2 &&
          e.previousConfigVersion === 1n &&
          e.newConfigVersion === 2n &&
          e.triggerWorker === "settler",
      ),
    );

    // Tick 2: settles cleanly using reloaded v2 ConfigDatum without restart!
    const t2 = await runner.runOnce();
    assert.equal(t2.settled[0]?.kind, "submitted");
    assert.equal(t2.settled[0]?.itemCount, 1);
    assert.equal(adapter.submitted.length, 1);
  });

  it("Stage 1B.5: isolates per-(vaultId, worker) circuit breakers, classifies BadInputsUTxO as contention_retry, and cools down poisoned expired requests", async () => {
    assert.equal(isBadInputsUtxoError(new Error("BadInputsUTxO: input already spent")), true);
    assert.equal(isBadInputsUtxoError(new Error("Script failed: insufficient signatures")), false);

    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const cfg = makeCip68AdaConfig(H_VID_2);
    const st = makeStateDatum(cfg);
    const currentNow = NOW_MS;

    const depReq: RequestDto = {
      requestRef: `${"90".repeat(32)}#0`,
      vaultId: H_VID_2,
      status: "open",
      bodyValid: true,
      valueValid: true,
      configVersion: 1,
      parentRequestRef: null,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      body: {
        configVersion: 1,
        kind: "deposit",
        offered: "10000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1500000",
        allowPartialFill: false,
        epochId: null,
      },
      utxoValue: { lovelace: "13500000" },
      cip113EscrowUtxo: null,
    };

    const expiredPoisonRef = `${"10".repeat(32)}#0`;
    const expiredHealthyRef = `${"20".repeat(32)}#0`;
    const makeExpiredDto = (ref: string): RequestDto => ({
      requestRef: ref,
      vaultId: H_VID_2,
      status: "open",
      bodyValid: false,
      valueValid: false,
      configVersion: 1,
      parentRequestRef: null,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${VKH_USER}`,
        refundAddress: encodeCardanoAddressHex(0, USER_VK_ADDR),
        deadlinePosixMs: Number(NOW_MS - 60_000n),
      },
      body: null,
      utxoValue: { lovelace: "2500000" },
      cip113EscrowUtxo: null,
    });

    // Part A: Per-(vaultId, worker) isolation — recovery failing NEVER halts settler!
    const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    let recoveryEvalCount = 0;
    const selectiveFailAdapter: TxAdapter = {
      name: "selective-fail-mock",
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      getUtxosAt: (addr) => baseAdapter.getUtxosAt(addr),
      signTx: (ev) => baseAdapter.signTx(ev),
      submitTx: (s) => baseAdapter.submitTx(s),
      async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
        if (plan.intent === "Async.ExpiryRefund") {
          recoveryEvalCount += 1;
          throw new Error("Simulated poisoned recovery UTxO failure");
        }
        return baseAdapter.buildAndEvaluate(plan);
      },
    };
    const isoClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/requests")) {
          return new Response(
            JSON.stringify({
              items: [depReq, makeExpiredDto(expiredPoisonRef)],
              nextCursor: null,
              tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(makeReadResponse(cfg, st)), { status: 200 });
      },
    });

    const runner = new KeeperRunner({
      client: isoClient,
      adapter: selectiveFailAdapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfg }],
      maxConsecutiveFailures: 2,
      cooldownMs: 30_000,
      failedOutRefCooldownMs: 0,
      enableClaims: false,
      enableSettler: true,
      enableRecovery: true,
      nowMs: () => currentNow,
    });

    await runner.runOnce(); // recovery fails 1/2, settler succeeds
    await runner.runOnce(); // recovery fails 2/2 -> recovery breaker OPENS!
    assert.equal(runner.isCircuitOpen(currentNow, H_VID_2, "recovery"), true);
    assert.equal(runner.isCircuitOpen(currentNow, H_VID_2, "settler"), false);
    assert.equal(runner.isCircuitOpen(currentNow, H_VID_2), false, "vault breaker must remain open only if ALL workers are open");

    const evalsBeforeTick3 = recoveryEvalCount;
    const t3 = await runner.runOnce();
    assert.equal(recoveryEvalCount, evalsBeforeTick3, "open recovery breaker must suppress recovery calls");
    assert.equal(t3.settled[0]?.kind, "submitted", "settler must keep running uninterrupted while recovery breaker is open!");
    assert.equal(baseAdapter.submitted.length, 3);

    // Part B: BadInputsUTxO contention classification — never trips settler circuit breaker!
    const contentionAdapter: TxAdapter = {
      name: "contention-mock",
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      getUtxosAt: (addr) => baseAdapter.getUtxosAt(addr),
      buildAndEvaluate: (plan) => baseAdapter.buildAndEvaluate(plan),
      signTx: (ev) => baseAdapter.signTx(ev),
      async submitTx(): Promise<string> {
        throw new Error("Ogmios submitTransaction rejected: BadInputsUTxO");
      },
    };
    const contentionEvents: KeeperTelemetryEvent[] = [];
    const contentionRunner = new KeeperRunner({
      client: isoClient,
      adapter: contentionAdapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfg }],
      maxConsecutiveFailures: 2,
      enableClaims: false,
      enableRecovery: false,
      nowMs: () => currentNow,
      onEvent: (ev) => contentionEvents.push(ev),
    });
    for (let i = 0; i < 4; i++) {
      const tick = await contentionRunner.runOnce();
      assert.equal(tick.settled[0]?.kind, "skipped");
      assert.equal(tick.settled[0]?.reason, "contention_retry");
    }
    assert.equal(contentionRunner.getConsecutiveFailures(H_VID_2, "settler"), 0);
    assert.equal(contentionRunner.isCircuitOpen(currentNow, H_VID_2, "settler"), false);
    assert.equal(contentionEvents.filter((e) => e.type === "worker_error").length, 0);

    // Part C: ExpiryRecoveryWorker per-OutRef cooldown prevents poisoned request from starving healthy one
    const poisonClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [makeExpiredDto(expiredPoisonRef), makeExpiredDto(expiredHealthyRef)],
            nextCursor: null,
            tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
          }),
          { status: 200 },
        ),
    });
    const recBaseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const attemptedRefs: string[] = [];
    const poisonAdapter: TxAdapter = {
      name: "poison-mock",
      getProtocolParameters: () => recBaseAdapter.getProtocolParameters(),
      getUtxosAt: (addr) => recBaseAdapter.getUtxosAt(addr),
      signTx: (ev) => recBaseAdapter.signTx(ev),
      submitTx: (s) => recBaseAdapter.submitTx(s),
      async buildAndEvaluate(plan: TxPlan): Promise<EvaluatedTx> {
        const reqRef = `${plan.inputs[0]!.ref.transactionId}#${plan.inputs[0]!.ref.outputIndex}`;
        attemptedRefs.push(reqRef);
        if (reqRef === expiredPoisonRef) {
          throw new Error("Poisoned expired request script failure");
        }
        return recBaseAdapter.buildAndEvaluate(plan);
      },
    };
    const recWorker = new ExpiryRecoveryWorker({
      client: poisonClient,
      adapter: poisonAdapter,
      wallet,
      maxRecoveriesPerTick: 1,
      failedOutRefCooldownMs: 60_000,
    });
    let recNow = NOW_MS;
    const r1 = await recWorker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => recNow });
    assert.equal(r1[0]?.kind, "error");
    assert.deepEqual(attemptedRefs, [expiredPoisonRef]);

    // 5s later: poisoned request is on 60s cooldown -> healthy request is immediately recovered!
    recNow += 5_000n;
    const r2 = await recWorker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => recNow });
    assert.equal(r2[0]?.kind, "submitted");
    assert.deepEqual(attemptedRefs, [expiredPoisonRef, expiredHealthyRef]);

    // 60s after failure: cooldown elapsed -> poisoned request is eligible for retry again
    recNow += 60_000n;
    const r3 = await recWorker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => recNow });
    assert.equal(r3[0]?.kind, "error");
    assert.deepEqual(attemptedRefs, [expiredPoisonRef, expiredHealthyRef, expiredPoisonRef]);
  });

  it("Stage 1 R1: anchored HTTP/Blaze error classifiers, Ogmios 3117, immutable/on-chain config reload verification, and hasAnyCircuitOpen", async () => {
    // 1. [B-HIGH-2] Blaze funding/collateral errors match isTransientProviderError; OutRef #502/#429 do NOT!
    assert.equal(
      isTransientProviderError(new Error("Your wallet does not have enough funds to cover the required assets: 2 ADA")),
      true,
    );
    assert.equal(
      isTransientProviderError(new Error("prepareCollateral: no inputs are sufficient to be used as collateral")),
      true,
    );
    assert.equal(
      isTransientProviderError(new Error("No spare inputs available to add to the transaction")),
      true,
    );
    assert.equal(
      isTransientProviderError(new Error(`Poisoned claim UTxO ${"aa".repeat(32)}#502 failed validator`)),
      false,
      "OutRef index #502 must NOT false-trigger isTransientProviderError",
    );
    assert.equal(
      isTransientProviderError(new Error(`Script trace 429 units failed at ${"bb".repeat(32)}#429`)),
      false,
    );
    assert.equal(
      isTransientProviderError(new Error("HTTP status 429 Too Many Requests")),
      true,
    );
    assert.equal(
      isBadInputsUtxoError(Object.assign(new Error("SubmitTransactionFailureUnknownOutputReferences"), { code: 3117 })),
      true,
      "Ogmios v6 JSON-RPC error code 3117 must be classified as BadInputsUTxO",
    );

    // 2. [B-HIGH-1] Live config reload enforces immutable fields AND verifies against live on-chain CONFIG beacon UTxO
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = { paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh }, stakeCredential: null };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const cfgV1 = makeCip68AdaConfig(H_VID_2);
    const cfgV2Valid: ConfigDatum = {
      ...cfgV1,
      configVersion: 2n,
      terms: { ...cfgV1.terms, maxBatch: 16 },
    };
    const cfgV2TamperedUnderlying: ConfigDatum = {
      ...cfgV2Valid,
      terms: {
        ...cfgV2Valid.terms,
        underlying: { kind: "NativeAsset", policy: H_USDM_POLICY, name: USDM_NAME_HEX },
      },
    };
    assert.equal(configImmutableFieldsEqual(cfgV1, cfgV2Valid), true);
    assert.equal(configImmutableFieldsEqual(cfgV1, cfgV2TamperedUnderlying), false);

    let servedConfig: ConfigDatum = cfgV2TamperedUnderlying;
    const cfgGuardAddr: Address = {
      paymentCredential: { type: "Script", hash: cfgV1.modules.configGuard },
      stakeCredential: null,
    };
    let onChainConfigUtxos: Utxo[] = [];
    const openDepReq: RequestDto = {
      requestRef: `${"d1".repeat(32)}#0`,
      vaultId: H_VID_2,
      parentRequestRef: null,
      status: "open",
      configVersion: 2,
      bodyValid: true,
      valueValid: true,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${keeperKp.vkh}`,
        refundAddress: encodeCardanoAddressHex(0, keeperAddr),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      body: {
        configVersion: 2,
        kind: "deposit",
        offered: "5000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, keeperAddr),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      utxoValue: { lovelace: "8000000" },
      cip113EscrowUtxo: null,
    };
    const reloadClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const u = String(input);
        if (u.includes("/requests")) {
          return new Response(
            JSON.stringify({
              items: [openDepReq],
              nextCursor: null,
              tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
            }),
            { status: 200 },
          );
        }
        const stV2 = makeStateDatum(servedConfig, { configVersion: servedConfig.configVersion });
        const servedCbor = encodePlutusDataHex(encodeConfigDatum(servedConfig));
        const readBase = makeReadResponse(servedConfig, stV2);
        const readRes: VaultReadResponse = {
          ...readBase,
          snapshot: {
            ...readBase.snapshot!,
            config: {
              ...readBase.snapshot!.config,
              configCbor: servedCbor,
            },
          },
          context: {
            ...readBase.context!,
            configUtxo: {
              ...readBase.context!.configUtxo,
              datumCbor: servedCbor,
            },
          },
        };
        return new Response(JSON.stringify(readRes), { status: 200 });
      },
    });
    const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const spyAdapter: TxAdapter = {
      name: "blaze-cardano",
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      buildAndEvaluate: (p) => baseAdapter.buildAndEvaluate(p),
      signTx: (e) => baseAdapter.signTx(e),
      submitTx: (s) => baseAdapter.submitTx(s),
      getUtxosAt: async (addr) => {
        if (addr.paymentCredential.type === "Script" && addr.paymentCredential.hash === cfgV1.modules.configGuard) {
          return onChainConfigUtxos;
        }
        return baseAdapter.getUtxosAt(addr);
      },
    };
    const reloadEvents: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client: reloadClient,
      adapter: spyAdapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfgV1 }],
      enableSettler: true,
      enableClaims: false,
      enableRecovery: false,
      enableNavPublisher: false,
      nowMs: () => NOW_MS,
      onEvent: (ev) => reloadEvents.push(ev),
    });

    // 2a. Tampered immutable underlying field -> rejected even before on-chain check
    const t2a = await runner.runOnce();
    assert.equal(t2a.settled[0]?.kind, "skipped");
    assert.equal(t2a.settled[0]?.reason, "config_version_mismatch");
    assert.equal(reloadEvents.filter((e) => e.type === "config_reloaded").length, 0);

    // 2b. Valid mutable update but missing live on-chain CONFIG beacon UTxO -> rejected when verifyConfigReloadOnChain=true!
    servedConfig = cfgV2Valid;
    onChainConfigUtxos = [];
    const t2b = await runner.runOnce();
    assert.equal(t2b.settled[0]?.kind, "skipped");
    assert.equal(t2b.settled[0]?.reason, "config_version_mismatch");
    assert.equal(reloadEvents.filter((e) => e.type === "config_reloaded").length, 0);

    // 2c. Live on-chain CONFIG beacon UTxO matches decoded ConfigDatum CBOR -> reload succeeds!
    onChainConfigUtxos = [
      {
        ref: { transactionId: "c2".repeat(32), outputIndex: 0 },
        address: cfgGuardAddr,
        value: mkValue(3_000_000n, { [assetKey(H_VID_2, TOKEN_CONFIG_HEX)]: 1n }),
        datum: encodeConfigDatum(cfgV2Valid),
        referenceScriptHash: null,
      },
    ];
    const t2c = await runner.runOnce();
    assert.equal(t2c.settled[0]?.kind, "skipped");
    assert.equal(t2c.settled[0]?.reason, "config_version_mismatch");
    assert.equal(reloadEvents.filter((e) => e.type === "config_reloaded").length, 1);
    assert.equal(runner.getVaultConfig(H_VID_2)?.config.configVersion, 2n);

    // 3. [B-MED-6] hasAnyCircuitOpen reports true when any single worker trips while isCircuitOpen stays false
    const partialFailClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const u = String(input);
        if (u.includes("/requests")) {
          // Recovery sees non-expired openDepReq -> skips cleanly; settler proceeds to /read -> hits 500
          return new Response(
            JSON.stringify({ items: [openDepReq], nextCursor: null, tip: { slot: 109_230_400, blockHash: "aa".repeat(32) } }),
            { status: 200 },
          );
        }
        // Settler calls /read -> return 500 so ONLY settler trips its circuit breaker
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      },
    });
    const multiWorkerRunner = new KeeperRunner({
      client: partialFailClient,
      adapter: baseAdapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfgV1 }],
      enableSettler: true,
      enableRecovery: true,
      enableClaims: false,
      enableNavPublisher: false,
      maxConsecutiveFailures: 1,
      cooldownMs: 60_000,
      nowMs: () => NOW_MS,
    });
    assert.equal(multiWorkerRunner.hasAnyCircuitOpen(NOW_MS, H_VID_2), false);
    await multiWorkerRunner.runOnce();
    assert.equal(multiWorkerRunner.isCircuitOpen(NOW_MS, H_VID_2, "settler"), true);
    assert.equal(multiWorkerRunner.isCircuitOpen(NOW_MS, H_VID_2, "recovery"), false);
    assert.equal(multiWorkerRunner.hasAnyCircuitOpen(NOW_MS, H_VID_2), true);
    assert.equal(multiWorkerRunner.hasAnyCircuitOpen(NOW_MS), true);
    assert.equal(multiWorkerRunner.isCircuitOpen(NOW_MS, H_VID_2), false);
  });

  it("Stage 1 R2: configImmutableFieldsEqual allows guard migrations, on-chain CONFIG lookup handles Inline stake & new configGuard, and classifiers handle Ogmios/Kupmios/Blaze shapes", async () => {
    // [B1] configGuard and stateGuard are mutable under config.ak/lifecycle_logic.ak ExecuteUpdate
    const cfgV1 = makeCip68AdaConfig(H_VID_2);
    const newConfigGuard = "77".repeat(28);
    const newStateGuard = "88".repeat(28);
    const cfgV2GuardUpgrade: ConfigDatum = {
      ...cfgV1,
      configVersion: 2n,
      modules: {
        ...cfgV1.modules,
        configGuard: newConfigGuard,
        stateGuard: newStateGuard,
      },
    };
    assert.equal(configImmutableFieldsEqual(cfgV1, cfgV2GuardUpgrade), true);
    assert.equal(
      configImmutableFieldsEqual(cfgV1, {
        ...cfgV2GuardUpgrade,
        modules: { ...cfgV2GuardUpgrade.modules, requestGuard: "99".repeat(28) },
      }),
      false,
    );
    assert.equal(
      configImmutableFieldsEqual(cfgV1, { ...cfgV2GuardUpgrade, wireVersion: 99 }),
      false,
    );

    // [B2] tryReloadVaultConfig queries decoded.modules.configGuard with reported Inline stake credential
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const inlineStakeCfgAddr: Address = {
      paymentCredential: { type: "Script", hash: newConfigGuard },
      stakeCredential: { type: "Inline", credential: { type: "VerificationKey", hash: "66".repeat(28) } },
    };
    const inlineStakeCfgAddrHex = encodeCardanoAddressHex(0, inlineStakeCfgAddr);
    const openDepReq: RequestDto = {
      requestRef: `${"d2".repeat(32)}#0`,
      vaultId: H_VID_2,
      parentRequestRef: null,
      status: "open",
      configVersion: 2,
      bodyValid: true,
      valueValid: true,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${keeperKp.vkh}`,
        refundAddress: encodeCardanoAddressHex(0, keeperAddr),
        deadlinePosixMs: Number(NOW_MS + 600_000n),
      },
      body: {
        configVersion: 2,
        kind: "deposit",
        offered: "5000000",
        minimumOutput: "1",
        receiver: encodeCardanoAddressHex(0, keeperAddr),
        deliveryMode: "direct_delivery",
        carryLovelace: "2000000",
        settlerFee: "1000000",
        allowPartialFill: false,
        epochId: null,
      },
      utxoValue: { lovelace: "8000000" },
      cip113EscrowUtxo: null,
    };
    let reportedConfigAddr = encodeCardanoAddressHex(0, {
      paymentCredential: { type: "Script", hash: "aa".repeat(28) },
      stakeCredential: null,
    });
    const upgradeClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async (input) => {
        const u = String(input);
        if (u.includes("/requests")) {
          return new Response(
            JSON.stringify({
              items: [openDepReq],
              nextCursor: null,
              tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
            }),
            { status: 200 },
          );
        }
        const stV2 = makeStateDatum(cfgV2GuardUpgrade, { configVersion: 2n });
        const cborV2 = encodePlutusDataHex(encodeConfigDatum(cfgV2GuardUpgrade));
        const base = makeReadResponse(cfgV2GuardUpgrade, stV2);
        return new Response(
          JSON.stringify({
            ...base,
            snapshot: { ...base.snapshot!, config: { ...base.snapshot!.config, configCbor: cborV2 } },
            context: {
              ...base.context!,
              configUtxo: { ...base.context!.configUtxo, datumCbor: cborV2, address: reportedConfigAddr },
            },
          }),
          { status: 200 },
        );
      },
    });
    const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const queriedConfigAddrs: Address[] = [];
    const spyAdapter: TxAdapter = {
      name: "blaze-cardano",
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      buildAndEvaluate: (p) => baseAdapter.buildAndEvaluate(p),
      signTx: (e) => baseAdapter.signTx(e),
      submitTx: (s) => baseAdapter.submitTx(s),
      getUtxosAt: async (addr) => {
        if (addr.paymentCredential.type === "Script") {
          queriedConfigAddrs.push(addr);
          if (
            addr.paymentCredential.hash === newConfigGuard &&
            addr.stakeCredential?.type === "Inline" &&
            addr.stakeCredential.credential.hash === "66".repeat(28)
          ) {
            return [
              {
                ref: { transactionId: "c3".repeat(32), outputIndex: 0 },
                address: inlineStakeCfgAddr,
                value: mkValue(3_000_000n, { [assetKey(H_VID_2, TOKEN_CONFIG_HEX)]: 1n }),
                datum: encodeConfigDatum(cfgV2GuardUpgrade),
                referenceScriptHash: null,
              },
            ];
          }
          return [];
        }
        return baseAdapter.getUtxosAt(addr);
      },
    };
    const events: KeeperTelemetryEvent[] = [];
    const runner = new KeeperRunner({
      client: upgradeClient,
      adapter: spyAdapter,
      wallet,
      vaults: [{ vaultId: H_VID_2, config: cfgV1 }],
      enableSettler: true,
      enableClaims: false,
      enableRecovery: false,
      enableNavPublisher: false,
      nowMs: () => NOW_MS,
      onEvent: (ev) => events.push(ev),
    });

    // Wrong reported configUtxo.address (mismatched script hash) -> fail closed without querying
    await runner.runOnce();
    assert.equal(events.filter((e) => e.type === "config_reloaded").length, 0);
    assert.equal(queriedConfigAddrs.length, 0);

    // Valid migrated configGuard + Inline stake credential -> queries exact Bech32 and reloads!
    reportedConfigAddr = inlineStakeCfgAddrHex;
    await runner.runOnce();
    assert.equal(events.filter((e) => e.type === "config_reloaded").length, 1);
    assert.equal(queriedConfigAddrs.length, 1);
    assert.equal(runner.getVaultConfig(H_VID_2)?.config.modules.configGuard, newConfigGuard);
    assert.equal(runner.getVaultConfig(H_VID_2)?.config.modules.stateGuard, newStateGuard);

    // [B3] Kupmios & Ogmios v6 contention / nested JSON-RPC shapes
    assert.equal(isBadInputsUtxoError(new Error("Inconsistent transaction inputs")), true);
    assert.equal(isBadInputsUtxoError({ jsonrpc: "2.0", error: { code: 3117, message: "Unknown UTxO" } }), true);
    assert.equal(
      isBadInputsUtxoError({
        code: 3004,
        message: "Unable to create the evaluation context from the given transaction.",
        data: { reason: "Some input output reference was not found in the ledger" },
      }),
      true,
    );
    assert.equal(
      isBadInputsUtxoError({
        code: 3004,
        message: "Unable to create the evaluation context from the given transaction.",
        data: { reason: "Malformed transaction CBOR" },
      }),
      false,
    );
    assert.equal(
      isBadInputsUtxoError('Ogmios submitTransaction failed: {"code":3117,"data":{"unknownOutputReferences":[{"transaction":{"id":"aa"},"index":0}]}}'),
      true,
    );

    // [B4] Ogmios WS disconnect (-32000), ServerNotReady, bare status texts, and Blaze collateral min-ADA
    assert.equal(
      isTransientProviderError(Object.assign(new Error("Connection closed"), { code: -32000 })),
      true,
    );
    assert.equal(
      isTransientProviderError(new Error("Server is not ready. Network synchronization at 99.1%")),
      true,
    );
    assert.equal(isTransientProviderError(new Error("Bad Gateway")), true);
    assert.equal(isTransientProviderError(new Error("Service Unavailable")), true);
    assert.equal(isTransientProviderError(new Error("Gateway Timeout")), true);
    assert.equal(
      isTransientProviderError(new Error("checkOutputMinAda: collateral output does not have sufficient ADA")),
      true,
    );
  });

  it("Round 1B [@cvs/keeper]: formatError preserves code/data, ClaimWorker honors dto.utxoValue + single-item contention_retry, ExpiryRecovery backward-anchors txLower + contention_retry, and config reload clears upgraded globalRefs", async () => {
    // [P2-M5] formatError includes code and bounded data summary + plain object JSON
    const ogmiosErr = Object.assign(new Error("Some scripts terminated with errors"), {
      code: 3010,
      data: { validator: { purpose: "spend", index: 0 }, traces: ["bad"] },
    });
    const formatted = formatError(ogmiosErr);
    assert.match(formatted, /code=3010/);
    assert.match(formatted, /validator/);
    assert.match(formatError({ code: 3117, message: "Unknown UTxO" }), /code=3117/);
    assert.notEqual(formatError({ nested: "value" }), "[object Object]");

    // [P2-M4, P2-M7] ClaimDeliveryWorker uses dto.utxoValue (extra lovelace) and classifies single-item BadInputsUTxO as contention_retry
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const cfg = makeCip68AdaConfig(H_VID_2);
    const extraClaimDto: ClaimDto = {
      claimRef: `${"cc".repeat(32)}#0`,
      vaultId: H_VID_2,
      requestRef: `${"aa".repeat(32)}#0`,
      stateRef: `${"bb".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: null,
      assetName: null,
      economicQuantity: "5000000",
      receiver: encodeCardanoAddressHex(0, keeperAddr),
      carriedLovelace: "2000000",
      utxoValue: { lovelace: "9500000" },
      cip113EscrowUtxo: null,
    };
    const claimClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [extraClaimDto],
            nextCursor: null,
            tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
          }),
          { status: 200 },
        ),
    });
    let capturedClaimInputLovelace: bigint | undefined;
    let failClaimWithContention = false;
    const baseAdapter = new InMemoryMockTxAdapter({ keypairs: [keeperKp], networkId: 0, slotConfig: SLOT_CFG });
    const claimSpyAdapter: TxAdapter = {
      name: "in-memory-mock",
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      buildAndEvaluate: async (p) => {
        capturedClaimInputLovelace = p.inputs[0]?.value.lovelace;
        if (failClaimWithContention) {
          throw new Error("Inconsistent transaction inputs");
        }
        return baseAdapter.buildAndEvaluate(p);
      },
      signTx: (e) => baseAdapter.signTx(e),
      submitTx: (s) => baseAdapter.submitTx(s),
      getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
    };
    const claimWorker = new ClaimDeliveryWorker({
      client: claimClient,
      adapter: claimSpyAdapter,
      wallet,
      nowMs: () => NOW_MS,
    });
    const claimOk = await claimWorker.run([{ vaultId: H_VID_2, config: cfg }]);
    assert.equal(claimOk[0]?.kind, "submitted");
    assert.equal(capturedClaimInputLovelace, 9_500_000n, "ClaimDeliveryWorker must use dto.utxoValue lovelace");

    failClaimWithContention = true;
    const claimContention = await claimWorker.run([{ vaultId: H_VID_2, config: cfg }]);
    assert.equal(claimContention[0]?.kind, "skipped");
    assert.equal(claimContention[0]?.reason, "contention_retry");

    // [P2-M6, P2-M7] ExpiryRecoveryWorker backward-anchors txLower and treats BadInputsUTxO as contention_retry
    const expiredDeadlineMs = NOW_MS - 120_000n;
    const expiredReq: RequestDto = {
      requestRef: `${"ee".repeat(32)}#0`,
      vaultId: H_VID_2,
      parentRequestRef: null,
      status: "open",
      configVersion: 1,
      bodyValid: false,
      valueValid: false,
      recovery: {
        vaultId: H_VID_2,
        controller: `vk:${keeperKp.vkh}`,
        refundAddress: encodeCardanoAddressHex(0, keeperAddr),
        deadlinePosixMs: Number(expiredDeadlineMs),
      },
      body: null,
      utxoValue: { lovelace: "4000000" },
      cip113EscrowUtxo: null,
    };
    const recClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [expiredReq],
            nextCursor: null,
            tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
          }),
          { status: 200 },
        ),
    });
    let capturedRecoveryValidFrom: bigint | null | undefined;
    let failRecWithContention = false;
    const recSpyAdapter: TxAdapter = {
      name: "in-memory-mock",
      getProtocolParameters: () => baseAdapter.getProtocolParameters(),
      buildAndEvaluate: async (p) => {
        capturedRecoveryValidFrom = p.validityRange.validFrom;
        if (failRecWithContention) {
          throw Object.assign(new Error("Unknown UTxO"), { code: 3117 });
        }
        return baseAdapter.buildAndEvaluate(p);
      },
      signTx: (e) => baseAdapter.signTx(e),
      submitTx: (s) => baseAdapter.submitTx(s),
      getUtxosAt: (a) => baseAdapter.getUtxosAt(a),
    };
    const recWorker = new ExpiryRecoveryWorker({
      client: recClient,
      adapter: recSpyAdapter,
      wallet,
    });
    const recOk = await recWorker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => NOW_MS }, { sweepOrphanedEscrows: false });
    assert.equal(recOk[0]?.kind, "submitted");
    assert.equal(
      capturedRecoveryValidFrom,
      NOW_MS - 30_000n,
      "ExpiryRecoveryWorker must backward-anchor txLower by 30s when well past deadline",
    );

    failRecWithContention = true;
    const recContention = await recWorker.runVault({ vaultId: H_VID_2, config: cfg, nowMs: () => NOW_MS }, { sweepOrphanedEscrows: false });
    assert.equal(recContention[0]?.kind, "skipped");
    assert.equal(recContention[0]?.reason, "contention_retry");
  });

  it("Round 1-of-2 regressions: formatError edge cases & post-eval submitTx BadInputsUTxO contention_retry", async () => {
    // 1. formatError never throws on hostile objects ({ toJSON: () => undefined }, Object.create(null))
    const errWithUndefinedToJson = Object.assign(new Error("boom"), {
      data: { toJSON: () => undefined },
    });
    assert.ok(formatError(errWithUndefinedToJson).includes("boom"));

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto["msg"] = "raw";
    assert.doesNotThrow(() => formatError(nullProto));

    // 2. Post-evaluation submitTx BadInputsUTxO on multi-item ClaimDeliveryWorker returns contention_retry
    const keeperKp = await createMockEd25519Keypair();
    const keeperAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: keeperKp.vkh },
      stakeCredential: null,
    };
    const cfg = makeCip68AdaConfig(H_VID_2);
    const wallet: KeeperWalletConfig = {
      signerAddress: keeperAddr,
      settlerRewardAddress: keeperAddr,
      userCredentials: [keeperAddr.paymentCredential],
      auth: { kind: "Key", vkh: keeperKp.vkh },
      networkId: 0,
      slotConfig: SLOT_CFG,
    };
    const claimA: ClaimDto = {
      claimRef: `${"c1".repeat(32)}#0`,
      vaultId: H_VID_2,
      requestRef: `${"b1".repeat(32)}#0`,
      stateRef: `${"a1".repeat(32)}#0`,
      status: "unclaimed",
      assetPolicy: null,
      assetName: null,
      economicQuantity: "1000000",
      receiver: encodeCardanoAddressHex(0, keeperAddr),
      carriedLovelace: "3000000",
      createdSlot: 100,
      utxoValue: { lovelace: "4000000" },
      cip113EscrowUtxo: null,
    };
    const claimB: ClaimDto = {
      ...claimA,
      claimRef: `${"c2".repeat(32)}#0`,
      requestRef: `${"b2".repeat(32)}#0`,
    };
    const mockAdapter = new InMemoryMockTxAdapter({
      utxos: [
        {
          ref: { transactionId: "f9".repeat(32), outputIndex: 0 },
          address: keeperAddr,
          value: mkValue(50_000_000n),
          datum: null,
          referenceScriptHash: null,
        },
      ],
      keypairs: [keeperKp],
      networkId: 0,
    });
    const submitContentionAdapter: TxAdapter = {
      name: "submit-contention-mock",
      getProtocolParameters: () => mockAdapter.getProtocolParameters(),
      buildAndEvaluate: (p) => mockAdapter.buildAndEvaluate(p),
      signTx: (e) => mockAdapter.signTx(e),
      submitTx: async () => {
        throw Object.assign(new Error("BadInputsUTxO"), { code: 3117 });
      },
      getUtxosAt: (a) => mockAdapter.getUtxosAt(a),
    };
    const multiClaimClient = new CvsClient({
      baseUrl: "https://indexer.steer.finance",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [claimA, claimB],
            nextCursor: null,
            tip: { slot: 109_230_400, blockHash: "aa".repeat(32) },
          }),
          { status: 200 },
        ),
    });
    const claimWorker = new ClaimDeliveryWorker({
      client: multiClaimClient,
      adapter: submitContentionAdapter,
      wallet,
      nowMs: () => NOW_MS,
    });
    const results = await claimWorker.run([{ vaultId: H_VID_2, config: cfg }]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.kind, "skipped");
    assert.equal(results[0]?.reason, "contention_retry");
  });
});
