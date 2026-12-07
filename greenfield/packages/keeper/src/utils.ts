// Pure-TypeScript shared parsing, DTO-to-UTxO conversion, and verifier context helpers for `@cvs/keeper`.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  TOKEN_STATE_HEX,
  bytesToHex,
  decodePlutusData,
  hexToBytes,
  validPosixMs,
  validUQty,
  validUQtyPos,
  type Address,
  type Asset,
  type Cip113ProtocolRef,
  type ConfigDatum,
  type Credential,
  type FeeState,
  type Hash28,
  type HealthState,
  type OutputReference,
  type PauseState,
  type RecoveryHeader,
  type RoleAuth,
  type StateDatum,
} from "@cvs/core";
import { parseUQty, type Cip113CustodyUtxoDto, type DecimalString, type FeeStateDto, type HealthStateDto, type OutRefString, type PauseStateDto, type VaultReadResponse } from "@cvs/client";
import {
  decodeStateDatum,
  encodeClaimEscrowDatum,
  encodeRequestEscrowDatum,
  encodeStateDatum,
} from "@cvs/schemas";
import {
  assetKey,
  claimEscrowAddress,
  companionCustodyAddress,
  decodeCardanoAddressHex,
  expectedStateAddress,
  hexEq,
  mkValue,
  posixMsToSlot,
  requestEscrowAddress,
  slotToPosixMs,
  type Cip113AssetContext,
  type GlobalReferenceScripts,
  type RoleAuthWitness,
  type SlotConfig,
  type TransactionApproval,
  type Utxo,
  type Value,
} from "@cvs/tx";
import type { KeeperWalletConfig, VaultKeeperConfig } from "./types.ts";

const OUTREF_RE = /^([0-9a-fA-F]{64})#(0|[1-9][0-9]*)$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const HEX28_RE = /^[0-9a-fA-F]{56}$/;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-fA-F]{2}){0,32}$/;

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) {
        chk ^= BECH32_GEN[i]!;
      }
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

/** Pure zero-dep BIP-173 Bech32 decoder (supports CIP-19 Cardano addresses > 90 chars). */
export function bech32Decode(str: string): { readonly hrp: string; readonly bytes: Uint8Array } {
  if (str.length < 8) {
    throw new Error(`Invalid Bech32 string (too short): ${str}`);
  }
  const hasLower = str !== str.toUpperCase();
  const hasUpper = str !== str.toLowerCase();
  if (hasLower && hasUpper) {
    throw new Error("Invalid Bech32 string: mixed case");
  }
  const lower = str.toLowerCase();
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep + 7 > lower.length) {
    throw new Error(`Invalid Bech32 separator position in: ${str}`);
  }
  const hrp = lower.slice(0, sep);
  if (hrp.length > 83) {
    throw new Error(`Invalid Bech32 HRP length: ${hrp.length} (max 83)`);
  }
  for (let i = 0; i < hrp.length; i++) {
    const c = hrp.charCodeAt(i);
    if (c < 33 || c > 126) {
      throw new Error(`Invalid Bech32 HRP character code: ${c}`);
    }
  }
  const dataPart = lower.slice(sep + 1);
  const values: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const idx = BECH32_CHARSET.indexOf(dataPart[i]!);
    if (idx < 0) {
      throw new Error(`Invalid Bech32 character '${dataPart[i]!}'`);
    }
    values.push(idx);
  }
  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...values]);
  if (polymod !== 1) {
    throw new Error("Invalid Bech32 checksum");
  }
  const data5 = values.slice(0, -6);
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const v of data5) {
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) {
    throw new Error("Invalid Bech32 5-to-8 bit padding");
  }
  return { hrp, bytes: new Uint8Array(out) };
}

export function parseOutRef(ref: OutRefString): OutputReference {
  const m = OUTREF_RE.exec(ref);
  if (!m) {
    throw new Error(`Invalid OutRef string: ${ref}`);
  }
  const outputIndex = Number(m[2]!);
  if (!Number.isSafeInteger(outputIndex) || outputIndex < 0) {
    throw new Error(`Invalid OutRef index: ${ref}`);
  }
  return { transactionId: m[1]!.toLowerCase(), outputIndex };
}

export function outRefKey(ref: OutputReference): OutRefString {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
}

export function parseAddress(raw: string | Address): Address {
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Empty address string");
  }
  if (trimmed.length % 2 === 0 && HEX_RE.test(trimmed)) {
    return decodeCardanoAddressHex(trimmed).address;
  }
  if (trimmed.includes("1")) {
    const { hrp, bytes } = bech32Decode(trimmed);
    const decoded = decodeCardanoAddressHex(bytesToHex(bytes));
    if (hrp === "addr") {
      if (decoded.networkId !== 1) {
        throw new Error(
          `CIP-19 address HRP 'addr' requires mainnet networkId 1, got ${decoded.networkId}`,
        );
      }
    } else if (hrp === "addr_test") {
      if (decoded.networkId !== 0) {
        throw new Error(
          `CIP-19 address HRP 'addr_test' requires testnet networkId 0, got ${decoded.networkId}`,
        );
      }
    } else {
      throw new Error(`Unsupported CIP-19 payment address HRP: '${hrp}'`);
    }
    return decoded.address;
  }
  throw new Error(`Unsupported address encoding: ${trimmed}`);
}

export function parseRoleAuth(raw: string | RoleAuth): RoleAuth {
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  if (HEX28_RE.test(trimmed)) {
    return { kind: "Key", vkh: trimmed.toLowerCase() };
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    const rest = trimmed.slice(colonIdx + 1);
    if ((prefix === "vk" || prefix === "key") && HEX28_RE.test(rest)) {
      return { kind: "Key", vkh: rest.toLowerCase() };
    }
    if ((prefix === "sc" || prefix === "script" || prefix === "withdraw") && HEX28_RE.test(rest)) {
      return { kind: "WithdrawScript", scriptHash: rest.toLowerCase() };
    }
    if (prefix === "nft") {
      const dotIdx = rest.indexOf(".");
      if (dotIdx > 0) {
        const policy = rest.slice(0, dotIdx);
        const name = rest.slice(dotIdx + 1);
        if (HEX28_RE.test(policy) && ASSET_NAME_HEX_RE.test(name)) {
          return { kind: "CapabilityNft", policy: policy.toLowerCase(), name: name.toLowerCase() };
        }
      }
    }
  }
  throw new Error(`Unsupported RoleAuth encoding: ${trimmed}`);
}

export function parsePosixMs(raw: number | DecimalString, label = "posixMs"): bigint {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid ${label}: ${String(raw)}`);
    }
    const v = BigInt(raw);
    if (!validPosixMs(v)) {
      throw new Error(`${label} out of POSIX ms bounds: ${String(raw)}`);
    }
    return v;
  }
  const v = parseUQty(raw);
  if (!validPosixMs(v)) {
    throw new Error(`${label} out of POSIX ms bounds: ${raw}`);
  }
  return v;
}

export function parseValueMap(raw: Readonly<Record<string, DecimalString>>): Value {
  let lovelace = 0n;
  const assets: Record<string, bigint> = {};
  for (const [k, qtyStr] of Object.entries(raw)) {
    const qty = parseUQty(qtyStr);
    if (k === "lovelace") {
      lovelace += qty;
    } else if (qty > 0n) {
      const lk = k.toLowerCase();
      assets[lk] = (assets[lk] ?? 0n) + qty;
    }
  }
  return mkValue(lovelace, assets);
}

export function parseHealthStateDto(dto: HealthStateDto): HealthState {
  switch (dto.kind) {
    case "Healthy":
      return { kind: "Healthy" };
    case "Impaired":
      return { kind: "Impaired" };
    case "Insolvent":
      return { kind: "Insolvent" };
    case "Closing":
      return {
        kind: "Closing",
        closeAfter: parsePosixMs(dto.closeAfter, "health.closeAfter"),
        insolvent: dto.insolvent,
      };
  }
}

export function parsePauseStateDto(dto: PauseStateDto | null): PauseState | null {
  if (dto === null) return null;
  if (!Number.isSafeInteger(dto.flags) || dto.flags < 1 || dto.flags > 15) {
    throw new Error(`Invalid pause flags: ${String(dto.flags)}`);
  }
  return {
    flags: dto.flags,
    expiresAt: parsePosixMs(dto.expiresAt, "pause.expiresAt"),
  };
}

export function parseFeeStateDto(dto: FeeStateDto | null): FeeState | null {
  if (dto === null) return null;
  const owedFees = parseUQty(dto.owedFees);
  const feeMgmtRem = parseUQty(dto.feeMgmtRem);
  const lastFeeTimestamp = parsePosixMs(dto.lastFeeTimestamp, "fees.lastFeeTimestamp");
  const hwmNum = parseUQty(dto.hwmNum);
  const hwmDen = parseUQty(dto.hwmDen);
  if (!validUQtyPos(hwmNum) || !validUQtyPos(hwmDen)) {
    throw new Error("FeeState hwmNum and hwmDen must be positive UQty");
  }
  return { owedFees, feeMgmtRem, lastFeeTimestamp, hwmNum, hwmDen };
}

export function decodeOrReconstructStateDatum(
  readRes: VaultReadResponse,
  config: ConfigDatum,
): StateDatum {
  const snapshotState = readRes.snapshot?.state;
  const cborHex = snapshotState?.stateCbor ?? readRes.context?.stateUtxo?.datumCbor ?? null;
  if (cborHex !== null && cborHex !== undefined && cborHex.length > 0) {
    return decodeStateDatum(decodePlutusData(hexToBytes(cborHex)));
  }
  if (!snapshotState) {
    throw new Error("VaultReadResponse missing snapshot.state and state datumCbor");
  }

  const configVersion = BigInt(snapshotState.configVersion ?? readRes.basis.configVersion);
  const sequence = parseUQty(snapshotState.sequence ?? readRes.basis.sequence);
  const idleAssets = parseUQty(snapshotState.idleAssets);
  const economicSupply = parseUQty(snapshotState.economicSupply);
  const storageLovelace =
    snapshotState.storageLovelace !== undefined
      ? parseUQty(snapshotState.storageLovelace)
      : readRes.context?.stateUtxo?.lovelace !== undefined
        ? parseUQty(readRes.context.stateUtxo.lovelace)
        : 2_000_000n;

  const health = parseHealthStateDto(snapshotState.health);
  const pause = parsePauseStateDto(snapshotState.pause);
  const fees = parseFeeStateDto(snapshotState.fees);

  if (snapshotState.managed !== null) {
    throw new Error(
      `Vault ${config.vaultId} ManagedVault state reconstruction requires authoritative stateCbor / stateUtxo.datumCbor`,
    );
  }
  const managed = null;

  let epoch = null;
  if (snapshotState.epoch !== null) {
    epoch = {
      epochId: snapshotState.epoch.epochId !== undefined ? parseUQty(snapshotState.epoch.epochId) : 0n,
      phase: snapshotState.epoch.phase,
      sealedAt:
        snapshotState.epoch.sealedAt !== undefined && snapshotState.epoch.sealedAt !== null
          ? parsePosixMs(snapshotState.epoch.sealedAt)
          : null,
      sealedSequence:
        snapshotState.epoch.sealedSequence !== undefined && snapshotState.epoch.sealedSequence !== null
          ? parseUQty(snapshotState.epoch.sealedSequence)
          : null,
      readyAt:
        snapshotState.epoch.readyAt !== undefined && snapshotState.epoch.readyAt !== null
          ? parsePosixMs(snapshotState.epoch.readyAt)
          : null,
      lockedEpochX: 0n,
      lockedEpochY: 0n,
      totalSealedDeposits: 0n,
      totalSealedRedemptions: 0n,
      realizedExitLiquidity: 0n,
      fillNumerator: 1n,
      fillDenominator: 1n,
      settledDeposits: 0n,
      settledRedemptions: 0n,
    };
  }

  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    vaultId: config.vaultId,
    configVersion,
    sequence,
    idleAssets,
    economicSupply,
    storageLovelace,
    health,
    pause,
    fees,
    managed,
    epoch,
  };
}

export function buildStateUtxoFromRead(
  readRes: VaultReadResponse,
  config: ConfigDatum,
  state: StateDatum,
): Utxo {
  const ctxState = readRes.context?.stateUtxo;
  const refStr = ctxState?.utxoRef ?? readRes.basis.stateRef;
  if (!refStr) {
    throw new Error(`Vault ${config.vaultId} has no live state UTxO reference`);
  }
  const ref = parseOutRef(refStr);
  const address = ctxState?.address ? parseAddress(ctxState.address) : expectedStateAddress(config);

  const lovelace =
    state.storageLovelace +
    (config.terms.underlying.kind === "Ada" && config.terms.underlyingCip113 === null
      ? state.idleAssets
      : 0n);

  const assets: Record<string, bigint> = {
    [assetKey(config.vaultId, TOKEN_STATE_HEX).toLowerCase()]: 1n,
  };
  if (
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

export function buildCompanionCustodyUtxos(
  dtos: readonly Cip113CustodyUtxoDto[],
  vaultId: Hash28,
  expectedPlBase: Hash28,
): Utxo[] {
  const byRef = new Map<
    string,
    {
      readonly ref: OutputReference;
      readonly address: Address;
      lovelace: bigint;
      readonly assets: Record<string, bigint>;
    }
  >();
  for (const d of dtos) {
    if (d.role !== "vault_custody" || d.status !== "unspent") continue;
    if (!hexEq(d.vaultId, vaultId)) continue;
    if (!hexEq(d.programmableLogicBase, expectedPlBase)) continue;
    if (!hexEq(d.stakeScriptHash, vaultId)) continue;
    const ref = parseOutRef(d.utxoRef);
    const key = outRefKey(ref);
    const qty = parseUQty(d.quantity);
    const lovelace = parseUQty(d.lovelace);
    let entry = byRef.get(key);
    if (!entry) {
      entry = {
        ref,
        address: companionCustodyAddress(d.programmableLogicBase, d.vaultId),
        lovelace,
        assets: {},
      };
      byRef.set(key, entry);
    } else if (lovelace > entry.lovelace) {
      entry.lovelace = lovelace;
    }
    if (qty > 0n) {
      const aKey = assetKey(d.assetPolicy, d.assetName).toLowerCase();
      const prev = entry.assets[aKey];
      if (prev === undefined || qty > prev) {
        entry.assets[aKey] = qty;
      }
    }
  }
  const out: Utxo[] = [];
  for (const entry of byRef.values()) {
    out.push({
      ref: entry.ref,
      address: entry.address,
      value: mkValue(entry.lovelace, entry.assets),
      datum: null,
      referenceScriptHash: null,
    });
  }
  return out;
}

export function buildRequestEscrowUtxo(
  dto: Cip113CustodyUtxoDto,
  recovery: RecoveryHeader,
  pairOutputIndex: number,
): Utxo {
  if (dto.role !== "request_escrow") {
    throw new Error(`Expected CIP-113 escrow role 'request_escrow', got '${dto.role}'`);
  }
  if (!Number.isSafeInteger(pairOutputIndex) || pairOutputIndex < 0) {
    throw new Error(`Invalid pairOutputIndex: ${String(pairOutputIndex)}`);
  }
  const qty = parseUQty(dto.quantity);
  const lovelace = parseUQty(dto.lovelace);
  const assets: Record<string, bigint> =
    qty > 0n ? { [assetKey(dto.assetPolicy, dto.assetName).toLowerCase()]: qty } : {};
  return {
    ref: parseOutRef(dto.utxoRef),
    address: requestEscrowAddress(dto.programmableLogicBase, dto.stakeScriptHash),
    value: mkValue(lovelace, assets),
    datum: encodeRequestEscrowDatum({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      pairOutputIndex,
      recovery,
    }),
    referenceScriptHash: null,
  };
}

export function buildClaimEscrowUtxo(
  dto: Cip113CustodyUtxoDto,
  requestRef: OutputReference,
  claimOutputIndex: number,
): Utxo {
  if (dto.role !== "claim_escrow") {
    throw new Error(`Expected CIP-113 escrow role 'claim_escrow', got '${dto.role}'`);
  }
  if (!Number.isSafeInteger(claimOutputIndex) || claimOutputIndex < 0) {
    throw new Error(`Invalid claimOutputIndex: ${String(claimOutputIndex)}`);
  }
  const qty = parseUQty(dto.quantity);
  const lovelace = parseUQty(dto.lovelace);
  const assets: Record<string, bigint> =
    qty > 0n ? { [assetKey(dto.assetPolicy, dto.assetName).toLowerCase()]: qty } : {};
  return {
    ref: parseOutRef(dto.utxoRef),
    address: claimEscrowAddress(dto.programmableLogicBase, dto.stakeScriptHash),
    value: mkValue(lovelace, assets),
    datum: encodeClaimEscrowDatum({
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claimOutputIndex,
      requestRef,
    }),
    referenceScriptHash: null,
  };
}

export function mergeGlobalRefs(
  configured?: GlobalReferenceScripts,
  fromContext?: Readonly<Record<string, OutRefString | null>>,
): GlobalReferenceScripts | undefined {
  if (!configured && !fromContext) return undefined;
  const pick = (key: keyof GlobalReferenceScripts): OutputReference | undefined => {
    if (configured?.[key] !== undefined) return configured[key];
    const raw = fromContext?.[key];
    return typeof raw === "string" && raw.length > 0 ? parseOutRef(raw) : undefined;
  };
  return {
    stateGuard: pick("stateGuard"),
    requestGuard: pick("requestGuard"),
    claimScript: pick("claimScript"),
    configGuard: pick("configGuard"),
    metadataGuard: pick("metadataGuard"),
    lifecycleLogic: pick("lifecycleLogic"),
    adminLogic: pick("adminLogic"),
    syncLogic: pick("syncLogic"),
    batchLogic: pick("batchLogic"),
    managedLogic: pick("managedLogic"),
    epochLogic: pick("epochLogic"),
    registryGuard: pick("registryGuard"),
    cip113Global: pick("cip113Global"),
    cip113Base: pick("cip113Base"),
    cip113ProtocolParams: pick("cip113ProtocolParams"),
    cip113RegistryNode: pick("cip113RegistryNode"),
  };
}

export function resolveCip113ForEscrow(
  vault: VaultKeeperConfig,
  plBase: Hash28,
  assetPolicy?: Hash28,
): { readonly protocol: Cip113ProtocolRef; readonly assetCtx?: Cip113AssetContext } | null {
  const { terms } = vault.config;
  const uProto = terms.underlyingCip113;
  const sProfile = terms.shareProfile;
  const sProto = sProfile.kind === "Cip113Programmable" ? sProfile.protocol : null;
  const shareAssetCtx: Cip113AssetContext | undefined =
    sProfile.kind === "Cip113Programmable"
      ? {
          ...vault.cip113?.share,
          transferValidator: vault.cip113?.share?.transferValidator ?? sProfile.transferValidator,
        }
      : vault.cip113?.share;

  // Match by exact assetPolicy when provided — do NOT fall back to uProto on unmatched policy!
  if (assetPolicy !== undefined && assetPolicy.length > 0) {
    if (
      sProfile.kind === "Cip113Programmable" &&
      sProto !== null &&
      hexEq(sProto.programmableLogicBase, plBase) &&
      hexEq(sProfile.sharePolicy, assetPolicy)
    ) {
      return { protocol: sProto, assetCtx: shareAssetCtx };
    }
    if (
      uProto !== null &&
      terms.underlying.kind === "NativeAsset" &&
      hexEq(uProto.programmableLogicBase, plBase) &&
      hexEq(terms.underlying.policy, assetPolicy)
    ) {
      return { protocol: uProto, assetCtx: vault.cip113?.underlying };
    }
    for (const ep of vault.cip113?.extraProtocols ?? []) {
      if (hexEq(ep.protocol.programmableLogicBase, plBase)) {
        return { protocol: ep.protocol, assetCtx: ep };
      }
    }
    return null;
  }

  if (uProto !== null && hexEq(uProto.programmableLogicBase, plBase)) {
    return { protocol: uProto, assetCtx: vault.cip113?.underlying };
  }
  if (sProto !== null && hexEq(sProto.programmableLogicBase, plBase)) {
    return { protocol: sProto, assetCtx: shareAssetCtx };
  }
  for (const ep of vault.cip113?.extraProtocols ?? []) {
    if (hexEq(ep.protocol.programmableLogicBase, plBase)) {
      return { protocol: ep.protocol, assetCtx: ep };
    }
  }
  return null;
}

export function collectVaultCip113Protocols(
  vault: VaultKeeperConfig,
): readonly { readonly protocol: Cip113ProtocolRef; readonly assetCtx?: Cip113AssetContext }[] {
  const out: { readonly protocol: Cip113ProtocolRef; readonly assetCtx?: Cip113AssetContext }[] = [];
  const seen = new Set<string>();
  const add = (protocol: Cip113ProtocolRef, assetCtx?: Cip113AssetContext) => {
    const k = protocol.programmableLogicBase.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ protocol, assetCtx });
  };
  if (vault.config.terms.underlyingCip113 !== null) {
    add(vault.config.terms.underlyingCip113, vault.cip113?.underlying);
  }
  if (vault.config.terms.shareProfile.kind === "Cip113Programmable") {
    const sp = vault.config.terms.shareProfile;
    add(sp.protocol, {
      ...vault.cip113?.share,
      transferValidator: vault.cip113?.share?.transferValidator ?? sp.transferValidator,
    });
  }
  for (const ep of vault.cip113?.extraProtocols ?? []) {
    add(ep.protocol, ep);
  }
  return out;
}

export function materializeCip113AssetRefs(
  assetCtx: Cip113AssetContext | undefined,
  globalRefs: GlobalReferenceScripts | undefined,
): Cip113AssetContext | undefined {
  if (!assetCtx && !globalRefs) return undefined;
  const plBaseRef = assetCtx?.plBaseRef ?? globalRefs?.cip113Base;
  const plGlobalRef = assetCtx?.plGlobalRef ?? globalRefs?.cip113Global;
  const protocolParamsRef = assetCtx?.protocolParamsRef ?? globalRefs?.cip113ProtocolParams;
  const registryNodeRef = assetCtx?.registryNodeRef ?? globalRefs?.cip113RegistryNode;
  if (
    !assetCtx &&
    plBaseRef === undefined &&
    plGlobalRef === undefined &&
    protocolParamsRef === undefined &&
    registryNodeRef === undefined
  ) {
    return undefined;
  }
  return {
    ...(assetCtx ?? {}),
    ...(plBaseRef !== undefined ? { plBaseRef } : {}),
    ...(plGlobalRef !== undefined ? { plGlobalRef } : {}),
    ...(protocolParamsRef !== undefined ? { protocolParamsRef } : {}),
    ...(registryNodeRef !== undefined ? { registryNodeRef } : {}),
  };
}

export function normalizeAuthList(
  auth?: RoleAuthWitness | readonly RoleAuthWitness[],
): readonly RoleAuthWitness[] {
  if (auth === undefined) return [];
  return Array.isArray(auth) ? (auth as readonly RoleAuthWitness[]) : [auth as RoleAuthWitness];
}

export function collectAllowedSigners(wallet: KeeperWalletConfig): Hash28[] {
  const set = new Set<Hash28>();
  if (wallet.signerAddress.paymentCredential.type === "VerificationKey") {
    set.add(wallet.signerAddress.paymentCredential.hash.toLowerCase());
  }
  for (const c of wallet.userCredentials) {
    if (c.type === "VerificationKey") {
      set.add(c.hash.toLowerCase());
    }
  }
  for (const w of normalizeAuthList(wallet.auth)) {
    switch (w.kind) {
      case "Key":
        set.add(w.vkh.toLowerCase());
        break;
      case "WithdrawScript":
        for (const s of w.extraSigners ?? []) set.add(s.toLowerCase());
        break;
      case "CapabilityNft":
        if (w.nftUtxo.address.paymentCredential.type === "VerificationKey") {
          set.add(w.nftUtxo.address.paymentCredential.hash.toLowerCase());
        }
        for (const s of w.extraSigners ?? []) set.add(s.toLowerCase());
        break;
    }
  }
  return [...set];
}

export function collectRoleAuthWithdrawScripts(
  auth?: RoleAuthWitness | readonly RoleAuthWitness[],
): Hash28[] {
  const set = new Set<Hash28>();
  for (const w of normalizeAuthList(auth)) {
    if (w.kind === "WithdrawScript") {
      set.add(w.scriptHash.toLowerCase());
    }
  }
  return [...set];
}

export function dedupHashes(hashes: readonly (Hash28 | null | undefined)[]): Hash28[] {
  const set = new Set<Hash28>();
  for (const h of hashes) {
    if (typeof h === "string" && h.length > 0) {
      set.add(h.toLowerCase());
    }
  }
  return [...set];
}

export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function safeNowMs(fn?: () => bigint): bigint {
  return fn ? fn() : BigInt(Date.now());
}

export function isValidUQtyNonNeg(n: bigint): boolean {
  return validUQty(n);
}

export function assetsEqual(a: Asset, b: Asset): boolean {
  if (a.kind === "Ada" && b.kind === "Ada") return true;
  if (a.kind === "NativeAsset" && b.kind === "NativeAsset") {
    return hexEq(a.policy, b.policy) && hexEq(a.name, b.name);
  }
  return false;
}

export function utxoHasPolicy(u: Utxo, policy: Hash28): boolean {
  const prefix = `${policy.toLowerCase()}.`;
  return Object.entries(u.value.assets).some(
    ([k, qty]) => qty > 0n && k.toLowerCase().startsWith(prefix),
  );
}

/** Floor a POSIX ms timestamp to the start of its containing Cardano slot (0ms drift, validFromSlot <= currentSlot). */
export function floorPosixMsToSlotStart(nowMs: bigint, slotConfig: SlotConfig): bigint {
  return slotToPosixMs(posixMsToSlot(nowMs, slotConfig, false), slotConfig);
}

function credEq(a: Credential, b: Credential): boolean {
  return a.type === b.type && hexEq(a.hash, b.hash);
}

/**
 * Determine whether `addr` is classified as keeper-owned under `verifyWalletEffects` ownership rules:
 * direct `userCredentials` (with enterprise or allowed stake cred) OR `Script(plBase)` + `Inline(user/allowedStakeCred)`
 * where `plBase` is in `cip113PlBaseHashes`.
 */
export function isKeeperOwnedAddress(
  addr: Address,
  wallet: KeeperWalletConfig,
  cip113PlBaseHashes?: readonly Hash28[],
): boolean {
  const allowedStakeCreds = wallet.allowedUserStakeCredentials ?? wallet.userCredentials;
  const plBaseSet = new Set(
    (cip113PlBaseHashes ?? wallet.cip113PlBaseHashes ?? []).map((h) => h.toLowerCase()),
  );

  if (
    addr.paymentCredential.type === "Script" &&
    plBaseSet.has(addr.paymentCredential.hash.toLowerCase())
  ) {
    if (
      addr.stakeCredential !== null &&
      addr.stakeCredential.type === "Inline" &&
      (wallet.userCredentials.some((c) => credEq(addr.stakeCredential!.credential, c)) ||
        allowedStakeCreds.some((c) => credEq(addr.stakeCredential!.credential, c)))
    ) {
      return true;
    }
    return false;
  }

  if (wallet.userCredentials.some((c) => credEq(addr.paymentCredential, c))) {
    if (addr.stakeCredential === null) return true;
    return allowedStakeCreds.some((c) => credEq(addr.stakeCredential!.credential, c));
  }

  return false;
}

/**
 * Validate that `wallet` is safely configured for `verifyWalletEffects`:
 * - `wallet.userCredentials` must be non-empty.
 * - `wallet.signerAddress` must be classified as keeper-owned under `isKeeperOwnedAddress`,
 *   ensuring `verifyWalletEffects` is never blind to outflows from the hot-wallet signer address.
 */
export function assertValidKeeperWalletConfig(wallet: KeeperWalletConfig): void {
  if (wallet.userCredentials.length === 0) {
    throw new Error(
      "Invalid KeeperWalletConfig: wallet.userCredentials must contain at least one credential",
    );
  }
  if (!isKeeperOwnedAddress(wallet.signerAddress, wallet)) {
    throw new Error(
      "Invalid KeeperWalletConfig: wallet.signerAddress must be covered by wallet.userCredentials (and allowedUserStakeCredentials / cip113PlBaseHashes)",
    );
  }
}

export interface KeeperEconomicPolicy {
  readonly minLovelaceDelta: bigint;
  readonly label?: string;
}

/**
 * Post-verification keeper wallet economic gate (C7).
 * MUST be invoked strictly AFTER `verifyWalletEffects` and BEFORE `signTx` in every keeper worker.
 * - Rejects ANY non-ADA native asset outflow (`delta < 0n`) from keeper-controlled addresses.
 * - Enforces minimum net lovelace delta (`approval.userNetDeltas.lovelace >= policy.minLovelaceDelta`).
 */
export function assertKeeperWalletEconomics(
  approval: TransactionApproval,
  policy: KeeperEconomicPolicy,
): void {
  const label = policy.label ?? approval.intent;
  for (const [k, delta] of Object.entries(approval.userNetDeltas)) {
    if (k !== "lovelace" && delta < 0n) {
      throw new Error(
        `Keeper economic gate (${label}): unauthorized non-ADA asset outflow ${k} (${delta})`,
      );
    }
  }
  const lovelaceDelta = approval.userNetDeltas["lovelace"] ?? 0n;
  if (lovelaceDelta < policy.minLovelaceDelta) {
    throw new Error(
      `Keeper economic gate (${label}): net lovelace delta (${lovelaceDelta}) below minimum (${policy.minLovelaceDelta})`,
    );
  }
}
