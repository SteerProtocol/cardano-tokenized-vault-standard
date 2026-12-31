// Browser-Pure Indexer DTO-to-TxBuilder Bridge & Plan-Derived Wallet Verification Context.
// Enables browser & edge dApps to consume `@cvs/indexer` / `@cvs/client` read responses and build
// Conway-verified `@cvs/tx` transactions with ZERO server-only dependencies or Node globals.
// Browser/Edge-safe: zero Node built-ins.

import {
  TOKEN_CONFIG_HEX,
  TOKEN_STATE_HEX,
  bech32Decode,
  bytesToHex,
  decodePlutusData,
  hexToBytes,
  type Address,
  type ConfigDatum,
  type Credential,
  type Hash28,
  type OutputReference,
  type StateDatum,
} from "@cvs/core";
import { decodeConfigDatum, decodeStateDatum, encodeConfigDatum, encodeStateDatum } from "@cvs/schemas";
import {
  assetKey,
  mkValue,
  type GlobalReferenceScripts,
  type PlannedCertificate,
  type TxPlan,
  type Utxo,
} from "./adapter.ts";
import { expectedStateAddress } from "./builders.ts";
import { refNftNameOf } from "./cip113.ts";
import { decodeCardanoAddressHex, type CardanoNetworkId } from "./conway-cbor.ts";
import type { WalletVerificationContext } from "./verifier.ts";

const OUTREF_RE = /^([0-9a-fA-F]{64})#(0|[1-9][0-9]*)$/;
const UINT_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})+$/;
const ASSET_KEY_RE = /^([0-9a-fA-F]{56})\.((?:[0-9a-fA-F]{2}){0,32})$/;
const ASSET_CONCAT_RE = /^([0-9a-fA-F]{56})((?:[0-9a-fA-F]{2}){0,32})$/;

const GLOBAL_REF_SCRIPT_KEYS = [
  "stateGuard",
  "requestGuard",
  "claimScript",
  "configGuard",
  "metadataGuard",
  "lifecycleLogic",
  "adminLogic",
  "syncLogic",
  "batchLogic",
  "epochBatchLogic",
  "managedLogic",
  "epochLogic",
  "cvsVaultPricer",
  "registryGuard",
  "cip113Global",
  "cip113Base",
  "cip113ProtocolParams",
  "cip113RegistryNode",
  "vaultMint",
  "factoryMint",
  "valuationValidator",
  "cip113Issuance",
] as const satisfies readonly (keyof GlobalReferenceScripts)[];

/** Structural subset of `UtxoRefDto` / `context.configUtxo` / `context.stateUtxo` from `@cvs/client`. */
export interface VaultReadUtxoLike {
  readonly utxoRef?: string | null;
  readonly address?: string | null;
  readonly lovelace?: string | bigint | null;
  readonly assets?: Readonly<Record<string, string | bigint>> | null;
  readonly datumCbor?: string | null;
}

/** Structural subset of `VaultReadResponse` from `@cvs/client` (`POST /v1/vaults/{id}/read`). */
export interface VaultReadLike {
  readonly basis?: {
    readonly stateRef?: string | null;
  } | null;
  readonly snapshot?: {
    readonly config?: {
      readonly configCbor?: string | null;
    } | null;
    readonly state?: {
      readonly stateCbor?: string | null;
    } | null;
  } | null;
  readonly context?: {
    readonly configUtxo?: VaultReadUtxoLike | null;
    readonly stateUtxo?: VaultReadUtxoLike | null;
    readonly metadataUtxo?: VaultReadUtxoLike | null;
    readonly referenceScripts?: Readonly<Record<string, string | null | undefined>> | null;
  } | null;
}

/** Parse a canonical `<64-hex-txId>#<non-negative-index>` string into an `OutputReference`. */
export function parseOutRefString(refStr: string): OutputReference {
  if (typeof refStr !== "string") {
    throw new Error(`Invalid OutRef string: expected string, got ${typeof refStr}`);
  }
  const m = OUTREF_RE.exec(refStr);
  if (!m) {
    throw new Error(`Invalid OutRef string "${refStr}": expected "<64-hex>#<index>"`);
  }
  const outputIndex = Number(m[2]!);
  if (!Number.isSafeInteger(outputIndex) || outputIndex < 0) {
    throw new Error(`Invalid OutRef outputIndex in "${refStr}"`);
  }
  return {
    transactionId: m[1]!.toLowerCase(),
    outputIndex,
  };
}

function parseNonNegativeBigInt(raw: string | bigint, label: string): bigint {
  if (typeof raw === "bigint") {
    if (raw < 0n) {
      throw new Error(`Invalid ${label}: must be non-negative (got ${raw})`);
    }
    return raw;
  }
  if (typeof raw !== "string" || !UINT_DECIMAL_RE.test(raw)) {
    throw new Error(`Invalid ${label}: expected canonical base-10 integer string, got "${String(raw)}"`);
  }
  return BigInt(raw);
}

function decodeReadAddress(raw: string): Address {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Empty address string in vault read response");
  }
  if (HEX_EVEN_RE.test(trimmed)) {
    return decodeCardanoAddressHex(trimmed.toLowerCase()).address;
  }
  if (trimmed.includes("1")) {
    const { hrp, bytes } = bech32Decode(trimmed);
    const decoded = decodeCardanoAddressHex(bytesToHex(bytes));
    if (hrp === "addr") {
      if (decoded.networkId !== 1) {
        throw new Error(
          `CIP-19 address HRP "addr" requires mainnet networkId 1, got ${decoded.networkId}`,
        );
      }
      return decoded.address;
    }
    if (hrp === "addr_test") {
      if (decoded.networkId !== 0) {
        throw new Error(
          `CIP-19 address HRP "addr_test" requires testnet networkId 0, got ${decoded.networkId}`,
        );
      }
      return decoded.address;
    }
    throw new Error(`Unsupported CIP-19 payment address HRP: "${hrp}"`);
  }
  throw new Error(`Unsupported address encoding in vault read response: "${trimmed}"`);
}

function normalizeAssetKey(rawKey: string): string {
  const dotMatch = ASSET_KEY_RE.exec(rawKey);
  if (dotMatch) {
    return `${dotMatch[1]!.toLowerCase()}.${dotMatch[2]!.toLowerCase()}`;
  }
  const concatMatch = ASSET_CONCAT_RE.exec(rawKey);
  if (concatMatch) {
    return `${concatMatch[1]!.toLowerCase()}.${concatMatch[2]!.toLowerCase()}`;
  }
  throw new Error(`Invalid asset key in context.stateUtxo.assets: "${rawKey}"`);
}

/** Decode `ConfigDatum` from `snapshot.config.configCbor` or `context.configUtxo.datumCbor`. */
export function decodeConfigFromRead(read: VaultReadLike): ConfigDatum {
  const snapCbor = typeof read.snapshot?.config?.configCbor === "string" ? read.snapshot.config.configCbor.trim() : "";
  const ctxCbor = typeof read.context?.configUtxo?.datumCbor === "string" ? read.context.configUtxo.datumCbor.trim() : "";
  const cbor = snapCbor.length > 0 ? snapCbor : ctxCbor;
  if (cbor.length === 0) {
    throw new Error(
      "Vault read response is missing config CBOR (expected snapshot.config.configCbor or context.configUtxo.datumCbor)",
    );
  }
  return decodeConfigDatum(decodePlutusData(hexToBytes(cbor)));
}

/** Decode `StateDatum` from `snapshot.state.stateCbor` or `context.stateUtxo.datumCbor`. */
export function decodeStateFromRead(read: VaultReadLike): StateDatum {
  const snapCbor = typeof read.snapshot?.state?.stateCbor === "string" ? read.snapshot.state.stateCbor.trim() : "";
  const ctxCbor = typeof read.context?.stateUtxo?.datumCbor === "string" ? read.context.stateUtxo.datumCbor.trim() : "";
  const cbor = snapCbor.length > 0 ? snapCbor : ctxCbor;
  if (cbor.length === 0) {
    throw new Error(
      "Vault read response is missing state CBOR (expected snapshot.state.stateCbor or context.stateUtxo.datumCbor)",
    );
  }
  return decodeStateDatum(decodePlutusData(hexToBytes(cbor)));
}

/** Parse `context.configUtxo.utxoRef` into an `OutputReference`. */
export function buildConfigRefFromRead(read: VaultReadLike): OutputReference {
  const refStr = read.context?.configUtxo?.utxoRef;
  if (typeof refStr !== "string" || refStr.length === 0) {
    throw new Error("Vault read response is missing context.configUtxo.utxoRef");
  }
  return parseOutRefString(refStr);
}

/**
 * Reconstruct the physical `CONFIG` UTxO from a vault read response for Governance
 * (`ProposeUpdate`, `CancelUpdate`, `ExecuteUpdate`) and `FinalizeClose`.
 */
export function buildConfigUtxoFromRead(config: ConfigDatum, read: VaultReadLike): Utxo {
  const ctxCfg = read.context?.configUtxo;
  const ref = buildConfigRefFromRead(read);
  const snapCbor = read.snapshot?.config?.configCbor?.trim() ?? "";
  const ctxCbor = ctxCfg?.datumCbor?.trim() ?? "";
  const rawCbor = snapCbor.length > 0 ? snapCbor : ctxCbor;
  const decodedCfg =
    rawCbor.length > 0 ? decodeConfigDatum(decodePlutusData(hexToBytes(rawCbor))) : config;
  if (decodedCfg.vaultId.toLowerCase() !== config.vaultId.toLowerCase()) {
    throw new Error(
      `VaultReadResponse ConfigDatum vaultId (${decodedCfg.vaultId}) does not match ConfigDatum vaultId (${config.vaultId})`,
    );
  }
  const address: Address =
    typeof ctxCfg?.address === "string" && ctxCfg.address.trim().length > 0
      ? decodeReadAddress(ctxCfg.address)
      : {
          paymentCredential: { type: "Script", hash: decodedCfg.modules.configGuard },
          stakeCredential: null,
        };
  const lovelace =
    ctxCfg?.lovelace !== undefined && ctxCfg.lovelace !== null
      ? parseNonNegativeBigInt(ctxCfg.lovelace, "context.configUtxo.lovelace")
      : decodedCfg.storageLovelace;
  const cfgBeaconKey = assetKey(decodedCfg.vaultId, TOKEN_CONFIG_HEX).toLowerCase();
  const assets: Record<string, bigint> = {
    [cfgBeaconKey]: 1n,
  };
  if (decodedCfg.factoryPolicy !== null) {
    assets[assetKey(decodedCfg.factoryPolicy, decodedCfg.vaultId).toLowerCase()] = 1n;
  }
  if (ctxCfg?.assets !== undefined && ctxCfg.assets !== null) {
    for (const [rawKey, rawQty] of Object.entries(ctxCfg.assets)) {
      if (rawKey.toLowerCase() === "lovelace") continue;
      const qty = parseNonNegativeBigInt(rawQty, `context.configUtxo.assets[${rawKey}]`);
      if (qty === 0n) continue;
      assets[normalizeAssetKey(rawKey)] = qty;
    }
  }
  return {
    ref,
    address,
    value: mkValue(lovelace, assets),
    datum: encodeConfigDatum(decodedCfg),
    referenceScriptHash: null,
  };
}

/**
 * Reconstruct the physical CIP-68 `(100)` `METADATA` UTxO from a vault read response
 * for `UpdateMetadata` and `FinalizeClose`. Returns `null` if `context.metadataUtxo` is absent.
 */
export function buildMetadataUtxoFromRead(
  config: ConfigDatum,
  read: VaultReadLike,
  opts?: { readonly lovelace?: bigint; readonly datumCbor?: string },
): Utxo | null {
  const ctxMeta = read.context?.metadataUtxo;
  if (!ctxMeta || typeof ctxMeta.utxoRef !== "string" || ctxMeta.utxoRef.length === 0) {
    return null;
  }
  const ref = parseOutRefString(ctxMeta.utxoRef);
  const address: Address =
    typeof ctxMeta.address === "string" && ctxMeta.address.trim().length > 0
      ? decodeReadAddress(ctxMeta.address)
      : {
          paymentCredential: { type: "Script", hash: config.modules.metadataGuard },
          stakeCredential: null,
        };
  const rawLovelace = opts?.lovelace ?? ctxMeta.lovelace;
  if (rawLovelace === undefined || rawLovelace === null) {
    throw new Error(
      `Vault ${config.vaultId} context.metadataUtxo is missing lovelace (pass opts.lovelace or resolve on-chain)`,
    );
  }
  const lovelace = parseNonNegativeBigInt(rawLovelace, "context.metadataUtxo.lovelace");
  const refNftKey = assetKey(config.vaultId, refNftNameOf(config.terms.shareProfile)).toLowerCase();
  const assets: Record<string, bigint> = {
    [refNftKey]: 1n,
  };
  if (ctxMeta.assets !== undefined && ctxMeta.assets !== null) {
    for (const [rawKey, rawQty] of Object.entries(ctxMeta.assets)) {
      if (rawKey.toLowerCase() === "lovelace") continue;
      const qty = parseNonNegativeBigInt(rawQty, `context.metadataUtxo.assets[${rawKey}]`);
      if (qty === 0n) continue;
      assets[normalizeAssetKey(rawKey)] = qty;
    }
  }
  const rawDatumCbor = opts?.datumCbor ?? ctxMeta.datumCbor;
  const datum =
    typeof rawDatumCbor === "string" && rawDatumCbor.trim().length > 0
      ? decodePlutusData(hexToBytes(rawDatumCbor.trim()))
      : null;
  return {
    ref,
    address,
    value: mkValue(lovelace, assets),
    datum,
    referenceScriptHash: null,
  };
}

/**
 * Reconstruct the physical `STATE` UTxO from a vault read response.
 * - Decodes `StateDatum` from `snapshot.state.stateCbor` / `context.stateUtxo.datumCbor`.
 * - Uses `context.stateUtxo.address` when present (hex or CIP-19 bech32), else `expectedStateAddress(config)`.
 * - Sets `lovelace` from `context.stateUtxo.lovelace` (falling back to `storageLovelace + idleAssets` for ADA DirectCustody).
 * - Always attaches the `STATE` beacon (`${vaultId}.${TOKEN_STATE_HEX}: 1n`).
 * - Preserves ALL physical non-ADA `assets` from `context.stateUtxo.assets` (critical for ManagedVault
 *   LP/receipt tokens!), falling back to `underlying` balance for non-CIP-113 NativeAsset vaults when `assets` is absent.
 */
export function buildStateUtxoFromRead(config: ConfigDatum, read: VaultReadLike): Utxo {
  const state = decodeStateFromRead(read);
  if (state.vaultId.toLowerCase() !== config.vaultId.toLowerCase()) {
    throw new Error(
      `VaultReadResponse StateDatum vaultId (${state.vaultId}) does not match ConfigDatum vaultId (${config.vaultId})`,
    );
  }
  const ctxState = read.context?.stateUtxo;
  const refStr = ctxState?.utxoRef ?? read.basis?.stateRef;
  if (typeof refStr !== "string" || refStr.length === 0) {
    throw new Error(
      `Vault ${config.vaultId} read response is missing state UTxO reference (context.stateUtxo.utxoRef or basis.stateRef)`,
    );
  }
  const ref = parseOutRefString(refStr);

  const address =
    typeof ctxState?.address === "string" && ctxState.address.trim().length > 0
      ? decodeReadAddress(ctxState.address)
      : expectedStateAddress(config);

  const lovelace =
    ctxState?.lovelace !== undefined && ctxState.lovelace !== null
      ? parseNonNegativeBigInt(ctxState.lovelace, "context.stateUtxo.lovelace")
      : state.storageLovelace +
        (config.terms.underlying.kind === "Ada" && config.terms.underlyingCip113 === null
          ? state.idleAssets
          : 0n);

  const stateBeaconKey = assetKey(config.vaultId, TOKEN_STATE_HEX).toLowerCase();
  const assets: Record<string, bigint> = {
    [stateBeaconKey]: 1n,
  };

  if (ctxState?.assets !== undefined && ctxState.assets !== null) {
    for (const [rawKey, rawQty] of Object.entries(ctxState.assets)) {
      if (rawKey.toLowerCase() === "lovelace") continue;
      const qty = parseNonNegativeBigInt(rawQty, `context.stateUtxo.assets[${rawKey}]`);
      if (qty === 0n) continue;
      const normKey = normalizeAssetKey(rawKey);
      if (normKey === stateBeaconKey) {
        assets[stateBeaconKey] = qty;
      } else {
        assets[normKey] = (assets[normKey] ?? 0n) + qty;
      }
    }
    if ((assets[stateBeaconKey] ?? 0n) === 0n) {
      assets[stateBeaconKey] = 1n;
    }
  } else if (
    config.terms.underlying.kind === "NativeAsset" &&
    config.terms.underlyingCip113 === null &&
    state.idleAssets > 0n
  ) {
    const uKey = assetKey(config.terms.underlying.policy, config.terms.underlying.name).toLowerCase();
    assets[uKey] = state.idleAssets;
  }

  return {
    ref,
    address,
    value: mkValue(lovelace, assets),
    datum: encodeStateDatum(state),
    referenceScriptHash: null,
  };
}

/**
 * Resolve `GlobalReferenceScripts` from `read.context.referenceScripts`, with caller `overrides`
 * taking strict precedence.
 */
export function resolveGlobalRefsFromRead(
  read: VaultReadLike,
  overrides?: GlobalReferenceScripts,
): GlobalReferenceScripts {
  const fromRead = read.context?.referenceScripts;
  const out: Partial<Record<keyof GlobalReferenceScripts, OutputReference>> = {};

  for (const key of GLOBAL_REF_SCRIPT_KEYS) {
    const overrideVal = overrides?.[key];
    if (overrideVal !== undefined) {
      out[key] = overrideVal;
      continue;
    }
    const raw = fromRead?.[key];
    if (typeof raw === "string" && raw.length > 0) {
      out[key] = parseOutRefString(raw);
    }
  }

  return out;
}

export interface DeriveWalletVerificationContextOptions {
  readonly userCredentials: readonly Credential[];
  readonly userAddresses?: readonly Address[];
  readonly networkId?: CardanoNetworkId;
  readonly allowedUserStakeCredentials?: readonly Credential[];
  readonly allowEnterpriseUserAddresses?: boolean;
  readonly cip113PlBaseHashes?: readonly Hash28[];
  readonly maxFeeLovelace?: bigint;
  readonly maxValidityWindowSlots?: bigint;
  readonly trustedUtxos?: ReadonlyMap<string, Utxo>;
  readonly batchLogicScriptHash?: Hash28;
  readonly managedLogicScriptHash?: Hash28;
  readonly allowedAdapterScriptHashes?: readonly Hash28[];
  readonly valuationValidatorScriptHash?: Hash28;
  readonly epochLogicScriptHash?: Hash28;
  readonly epochSharePolicyId?: Hash28;
  readonly allowedRoleAuthWithdrawScripts?: readonly Hash28[];
  readonly allowedUserKeyWithdrawals?: readonly Hash28[];
}

/**
 * Derive a fail-closed `WalletVerificationContext` strictly from the caller's own `TxPlan`
 * (NEVER from post-`complete()` CBOR!), enabling 1-call pre-signing verification in browser dApps.
 */
export function deriveWalletVerificationContextForPlan(
  plan: TxPlan,
  opts: DeriveWalletVerificationContextOptions,
): WalletVerificationContext {
  // 1. Exact expected mints (aggregated across plan.mints, dropping zero net entries)
  const mintTotals = new Map<string, bigint>();
  for (const m of plan.mints) {
    for (const [nameHex, qty] of Object.entries(m.tokens)) {
      const k = assetKey(m.policy, nameHex).toLowerCase();
      mintTotals.set(k, (mintTotals.get(k) ?? 0n) + qty);
    }
  }
  const expectedMint: Record<string, bigint> = {};
  for (const [k, total] of mintTotals.entries()) {
    if (total !== 0n) {
      expectedMint[k] = total;
    }
  }

  // 2. Allowed withdraw-zero scripts strictly from plan.withdrawals (Script + lovelace === 0n)
  const withdrawZeroSet = new Set<Hash28>();
  for (const w of plan.withdrawals) {
    if (w.credential.type === "Script" && w.lovelace === 0n) {
      withdrawZeroSet.add(w.credential.hash.toLowerCase());
    }
  }
  const allowedWithdrawZeroScripts: Hash28[] = [...withdrawZeroSet];

  // 3. Allowed required signers strictly from plan.requiredSigners
  const signerSet = new Set<Hash28>();
  for (const vkh of plan.requiredSigners) {
    signerSet.add(vkh.toLowerCase());
  }
  const allowedSigners: Hash28[] = [...signerSet];

  // 4. Exact expected certificates multiset from plan.certificates
  const allowedCertificates: readonly PlannedCertificate[] = [...plan.certificates];

  // 5. Output reference scripts allowlist (disabled unless plan explicitly publishes reference scripts)
  const expectedRefScriptHashes: Hash28[] = [];
  for (const o of plan.outputs) {
    if (o.referenceScriptHash !== null) {
      expectedRefScriptHashes.push(o.referenceScriptHash.toLowerCase());
    }
  }
  const allowReferenceScriptsOnOutputs = expectedRefScriptHashes.length > 0;

  // 6. Auxiliary metadata labels allowlist strictly from plan.auxiliaryData
  const allowedAuxiliaryLabels: number[] = [];
  if (plan.auxiliaryData !== null) {
    for (const [rawLabel, val] of Object.entries(plan.auxiliaryData)) {
      if (val === undefined) continue;
      if (!UINT_DECIMAL_RE.test(rawLabel)) {
        throw new Error(`Invalid auxiliaryData label in TxPlan: "${rawLabel}"`);
      }
      const num = Number(rawLabel);
      if (!Number.isSafeInteger(num) || num < 0) {
        throw new Error(`AuxiliaryData label out of safe integer range: "${rawLabel}"`);
      }
      allowedAuxiliaryLabels.push(num);
    }
    allowedAuxiliaryLabels.sort((a, b) => a - b);
  }

  return {
    userCredentials: opts.userCredentials,
    ...(opts.userAddresses !== undefined ? { userAddresses: opts.userAddresses } : {}),
    ...(opts.allowedUserStakeCredentials !== undefined
      ? { allowedUserStakeCredentials: opts.allowedUserStakeCredentials }
      : {}),
    ...(opts.allowEnterpriseUserAddresses !== undefined
      ? { allowEnterpriseUserAddresses: opts.allowEnterpriseUserAddresses }
      : {}),
    ...(opts.cip113PlBaseHashes !== undefined
      ? { cip113PlBaseHashes: opts.cip113PlBaseHashes }
      : {}),
    allowedWithdrawZeroScripts,
    ...(opts.allowedRoleAuthWithdrawScripts !== undefined
      ? { allowedRoleAuthWithdrawScripts: opts.allowedRoleAuthWithdrawScripts }
      : {}),
    ...(opts.allowedUserKeyWithdrawals !== undefined
      ? { allowedUserKeyWithdrawals: opts.allowedUserKeyWithdrawals }
      : {}),
    expectedMint,
    allowedSigners,
    allowedCertificates,
    allowedAuxiliaryLabels,
    allowReferenceScriptsOnOutputs,
    ...(allowReferenceScriptsOnOutputs
      ? { expectedReferenceScriptHashes: expectedRefScriptHashes }
      : {}),
    ...(opts.networkId !== undefined ? { networkId: opts.networkId } : {}),
    ...(opts.maxFeeLovelace !== undefined ? { maxFeeLovelace: opts.maxFeeLovelace } : {}),
    ...(opts.maxValidityWindowSlots !== undefined
      ? { maxValidityWindowSlots: opts.maxValidityWindowSlots }
      : {}),
    ...(opts.trustedUtxos !== undefined ? { trustedUtxos: opts.trustedUtxos } : {}),
    ...(opts.batchLogicScriptHash !== undefined
      ? { batchLogicScriptHash: opts.batchLogicScriptHash }
      : {}),
    ...(opts.managedLogicScriptHash !== undefined
      ? { managedLogicScriptHash: opts.managedLogicScriptHash }
      : {}),
    ...(opts.allowedAdapterScriptHashes !== undefined
      ? { allowedAdapterScriptHashes: opts.allowedAdapterScriptHashes }
      : {}),
    ...(opts.valuationValidatorScriptHash !== undefined
      ? { valuationValidatorScriptHash: opts.valuationValidatorScriptHash }
      : {}),
    ...(opts.epochLogicScriptHash !== undefined
      ? { epochLogicScriptHash: opts.epochLogicScriptHash }
      : {}),
    ...(opts.epochSharePolicyId !== undefined
      ? { epochSharePolicyId: opts.epochSharePolicyId }
      : {}),
  };
}
