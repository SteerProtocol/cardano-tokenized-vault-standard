// Pure-TypeScript shared parsing, DTO-to-UTxO conversion, and verifier context helpers for `@cvs/keeper`.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_VALUATION_CLAIMS,
  TOKEN_STATE_HEX,
  bech32Decode,
  bytesToHex,
  compareOutRef,
  decodePlutusData,
  hexToBytes,
  validPosixMs,
  validSQty,
  validUQty,
  validUQtyPos,
  type Address,
  type Asset,
  type Cip113ProtocolRef,
  type ConfigDatum,
  type Credential,
  type EpochState,
  type FeeState,
  type Hash28,
  type HealthState,
  type NavBasis,
  type OutputReference,
  type PauseState,
  type RecoveryHeader,
  type RoleAuth,
  type StateDatum,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  parseUQty,
  type BasisCursor,
  type Cip113CustodyUtxoDto,
  type DecimalString,
  type EpochStateDto,
  type ExpectedBasis,
  type FeeStateDto,
  type HealthStateDto,
  type OutRefString,
  type PauseStateDto,
  type VaultReadResponse,
} from "@cvs/client";
import {
  decodeStateDatum,
  decodeValuationEnvelope,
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
  snapValidityRangeToSlots,
  type Cip113AssetContext,
  type GlobalReferenceScripts,
  type PortfolioNavClaim,
  type RoleAuthWitness,
  type SlotConfig,
  type TransactionApproval,
  type TxAdapter,
  type Utxo,
  type ValuationTxInput,
  type Value,
} from "@cvs/tx";
import type { KeeperWalletConfig, VaultKeeperConfig } from "./types.ts";

const OUTREF_RE = /^([0-9a-fA-F]{64})#(0|[1-9][0-9]*)$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const HEX28_RE = /^[0-9a-fA-F]{56}$/;
const ASSET_NAME_HEX_RE = /^(?:[0-9a-fA-F]{2}){0,32}$/;

export { bech32Decode };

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

const VALID_EPOCH_PHASES = new Set<string>([
  "EpochOpen",
  "EpochSealed",
  "EpochRealizing",
  "EpochReady",
]);

export function parseEpochStateDto(dto: EpochStateDto, vaultId: Hash28): EpochState {
  if (!VALID_EPOCH_PHASES.has(dto.phase)) {
    throw new Error(`Vault ${vaultId} invalid EpochState phase: '${String(dto.phase)}'`);
  }
  if (dto.epochId === undefined) {
    throw new Error(
      `Vault ${vaultId} Tier-2 epoch state reconstruction requires authoritative stateCbor or complete EpochStateDto (missing epochId)`,
    );
  }
  const isOpen = dto.phase === "EpochOpen";
  const reqField = (val: DecimalString | undefined, name: string, openDefault: bigint): bigint => {
    if (val !== undefined) return parseUQty(val);
    if (isOpen) return openDefault;
    throw new Error(
      `Vault ${vaultId} Tier-2 ${dto.phase} reconstruction requires authoritative stateCbor or EpochStateDto.${name}`,
    );
  };
  const epochId = parseUQty(dto.epochId);
  const sealedAt =
    dto.sealedAt !== undefined && dto.sealedAt !== null
      ? parsePosixMs(dto.sealedAt, "epoch.sealedAt")
      : null;
  const sealedSequence =
    dto.sealedSequence !== undefined && dto.sealedSequence !== null
      ? parseUQty(dto.sealedSequence)
      : null;
  const readyAt =
    dto.readyAt !== undefined && dto.readyAt !== null
      ? parsePosixMs(dto.readyAt, "epoch.readyAt")
      : null;
  if (!isOpen && (sealedAt === null || sealedSequence === null)) {
    throw new Error(
      `Vault ${vaultId} Tier-2 ${dto.phase} reconstruction requires authoritative stateCbor or non-null sealedAt/sealedSequence`,
    );
  }
  if (dto.phase === "EpochReady" && readyAt === null) {
    throw new Error(
      `Vault ${vaultId} Tier-2 EpochReady reconstruction requires authoritative stateCbor or non-null readyAt`,
    );
  }
  const lockedEpochX = reqField(dto.lockedEpochX, "lockedEpochX", 0n);
  const lockedEpochY = reqField(dto.lockedEpochY, "lockedEpochY", 0n);
  const totalSealedDeposits = reqField(dto.totalSealedDeposits, "totalSealedDeposits", 0n);
  const totalSealedRedemptions = reqField(dto.totalSealedRedemptions, "totalSealedRedemptions", 0n);
  const realizedExitLiquidity = reqField(dto.realizedExitLiquidity, "realizedExitLiquidity", 0n);
  const fillNumerator = reqField(dto.fillNumerator, "fillNumerator", 0n);
  const fillDenominator = reqField(dto.fillDenominator, "fillDenominator", 1n);
  if (!validUQtyPos(fillDenominator) || fillNumerator > fillDenominator) {
    throw new Error(`Vault ${vaultId} invalid EpochState fill ratio (${fillNumerator}/${fillDenominator})`);
  }
  const settledDeposits = reqField(dto.settledDeposits, "settledDeposits", 0n);
  const settledRedemptions = reqField(dto.settledRedemptions, "settledRedemptions", 0n);
  return {
    epochId,
    phase: dto.phase,
    sealedAt,
    sealedSequence,
    readyAt,
    lockedEpochX,
    lockedEpochY,
    totalSealedDeposits,
    totalSealedRedemptions,
    realizedExitLiquidity,
    fillNumerator,
    fillDenominator,
    settledDeposits,
    settledRedemptions,
  };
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

  const epoch =
    snapshotState.epoch !== null
      ? parseEpochStateDto(snapshotState.epoch, config.vaultId)
      : null;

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
    epochBatchLogic: pick("epochBatchLogic"),
    managedLogic: pick("managedLogic"),
    epochLogic: pick("epochLogic"),
    cvsVaultPricer: pick("cvsVaultPricer"),
    registryGuard: pick("registryGuard"),
    cip113Global: pick("cip113Global"),
    cip113Base: pick("cip113Base"),
    cip113ProtocolParams: pick("cip113ProtocolParams"),
    cip113RegistryNode: pick("cip113RegistryNode"),
    vaultMint: pick("vaultMint"),
    factoryMint: pick("factoryMint"),
    valuationValidator: pick("valuationValidator"),
    cip113Issuance: pick("cip113Issuance"),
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

function summarizeErrorData(data: unknown): string | null {
  if (data === undefined || data === null) return null;
  let text: string | undefined;
  if (typeof data === "string") {
    text = data;
  } else {
    try {
      text = JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    } catch {
      return null;
    }
  }
  if (typeof text !== "string" || text.length === 0) return null;
  return text.length > 400 ? `${text.slice(0, 400)}...` : text;
}

export function formatError(err: unknown): string {
  if (err instanceof Error) {
    const ext = err as Error & { code?: unknown; data?: unknown };
    const codePart =
      typeof ext.code === "number" || typeof ext.code === "string"
        ? ` [code=${String(ext.code)}]`
        : "";
    const dataPart = summarizeErrorData(ext.data);
    return `${err.message}${codePart}${dataPart !== null ? ` data=${dataPart}` : ""}`;
  }
  if (typeof err === "object" && err !== null) {
    const obj = err as { message?: unknown; code?: unknown; data?: unknown; error?: unknown };
    if (typeof obj.message === "string") {
      const codePart =
        typeof obj.code === "number" || typeof obj.code === "string"
          ? ` [code=${String(obj.code)}]`
          : "";
      const dataPart = summarizeErrorData(obj.data);
      return `${obj.message}${codePart}${dataPart !== null ? ` data=${dataPart}` : ""}`;
    }
    const summarized = summarizeErrorData(err);
    if (summarized !== null) return summarized;
  }
  try {
    return String(err);
  } catch {
    return "[unprintable error]";
  }
}

export const DEFAULT_PENDING_SPEND_TTL_MS = 90_000;

/**
 * Lightweight TTL-bounded mempool / pending-spend UTxO tracker.
 * Used to avoid re-spending unconfirmed vault `STATE` UTxOs across rapid polling ticks
 * and to exclude unconfirmed keeper wallet UTxOs from Blaze coin selection.
 */
export class PendingSpendTracker {
  private readonly defaultTtlMs: number;
  private readonly entries = new Map<string, number>();

  constructor(defaultTtlMs: number = DEFAULT_PENDING_SPEND_TTL_MS) {
    if (!Number.isSafeInteger(defaultTtlMs) || defaultTtlMs < 0) {
      throw new Error(`Invalid PendingSpendTracker defaultTtlMs: ${String(defaultTtlMs)}`);
    }
    this.defaultTtlMs = defaultTtlMs;
  }

  markSpent(outRef: string, nowMs: number = Date.now(), ttlMs: number = this.defaultTtlMs): void {
    const key = outRef.toLowerCase();
    if (ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    this.entries.set(key, nowMs + ttlMs);
  }

  isPending(outRef: string, nowMs: number = Date.now()): boolean {
    const key = outRef.toLowerCase();
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (nowMs >= expiresAt) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  clear(outRef: string): void {
    this.entries.delete(outRef.toLowerCase());
  }

  /** Clear any tracked OutRef that is no longer present in `liveKeys` (confirmed spent on-chain). */
  clearMissing(liveKeys: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (!liveKeys.has(key)) {
        this.entries.delete(key);
      }
    }
  }

  prune(nowMs: number = Date.now()): void {
    for (const [key, expiresAt] of this.entries) {
      if (nowMs >= expiresAt) {
        this.entries.delete(key);
      }
    }
  }

  clearAll(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

const TRANSIENT_HTTP_STATUSES = new Set<number>([429, 502, 503, 504]);
const TRANSIENT_HTTP_RE =
  /(?:http(?:\s+status)?|status(?:\s+code)?|response)\s*[:=]?\s*(?:429|502|503|504)\b|\b(?:429\s+too\s+many|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout)\b|\b(?:bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b/i;
const TRANSIENT_MSG_RE =
  /rate\s*limit|too\s+many\s+requests|econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|epipe|socket\s+hang\s+up|fetch\s+failed|websocket|connection\s+closed|server\s+is\s+not\s+ready|aborterror|timeouterror|timed\s+out|not\s+enough\s+ada|does\s+not\s+have\s+enough\s+funds|does\s+not\s+have\s+sufficient\s+ada|no\s+inputs\s+are\s+sufficient\s+to\s+be\s+used\s+as\s+collateral|no\s+(?:available\s+)?spare\s+inputs|insufficient\s+(?:funds|ada|lovelace|collateral|balance)|insufficient\b[^.\n]{0,40}\b(?:ada|lovelace|funds|collateral)/i;
const BAD_INPUTS_UTXO_RE =
  /badinputsutxo|bad\s+inputs\s+utxo|unknown\s+utxo|unknown\s+output\s+reference|unknownoutputreferences|missing\s+input|utxo\s+already\s+spent|input\s+already\s+spent|inconsistent\s+transaction\s+inputs|"code"\s*:\s*3117\b/i;
const OGMIOS_UNKNOWN_OUTREF_CODE = 3117;
const OGMIOS_EVAL_CONTEXT_CODE = 3004;
const OGMIOS_WS_CLOSED_CODE = -32000;
const OGMIOS_EVAL_MISSING_INPUT_RE =
  /unknown|missing|not\s+found|already\s+spent|output\s+reference|unspent|utxo|input/i;

function extractNodeText(cur: unknown): string {
  if (cur instanceof Error) return `${cur.name}: ${cur.message}`;
  if (typeof cur === "string") return cur;
  if (typeof cur === "object" && cur !== null) {
    const obj = cur as { message?: unknown; reason?: unknown };
    if (typeof obj.message === "string" && typeof obj.reason === "string") {
      return `${obj.message} ${obj.reason}`;
    }
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.reason === "string") return obj.reason;
    try {
      return JSON.stringify(cur) ?? "";
    } catch {
      return "";
    }
  }
  return String(cur);
}

function inspectErrorChain(err: unknown, predicate: (node: unknown, text: string) => boolean): boolean {
  const queue: unknown[] = [err];
  const seen = new Set<object>();
  let visited = 0;
  while (queue.length > 0 && visited < 24) {
    const cur = queue.shift();
    if (cur === undefined || cur === null) continue;
    if (typeof cur === "object") {
      if (seen.has(cur)) continue;
      seen.add(cur);
    }
    visited++;
    const text = extractNodeText(cur);
    if (predicate(cur, text)) return true;
    if (typeof cur === "object") {
      const obj = cur as { cause?: unknown; error?: unknown; data?: unknown };
      if (obj.cause !== undefined && obj.cause !== null) queue.push(obj.cause);
      if (obj.error !== undefined && obj.error !== null) queue.push(obj.error);
      if (obj.data !== undefined && obj.data !== null) queue.push(obj.data);
    }
  }
  return false;
}

/**
 * Returns `true` when `err` represents a transient provider, rate-limit, transport, timeout,
 * or keeper-wallet-funding error where recursive batch bisection would only amplify load.
 */
export function isTransientProviderError(err: unknown): boolean {
  return inspectErrorChain(err, (node, text) => {
    if (node instanceof Error && (node.name === "AbortError" || node.name === "TimeoutError")) {
      return true;
    }
    if (typeof node === "object" && node !== null) {
      const obj = node as { status?: unknown; statusCode?: unknown; code?: unknown; name?: unknown };
      if (typeof obj.status === "number" && TRANSIENT_HTTP_STATUSES.has(obj.status)) return true;
      if (typeof obj.statusCode === "number" && TRANSIENT_HTTP_STATUSES.has(obj.statusCode)) return true;
      if (typeof obj.code === "number" && obj.code === OGMIOS_WS_CLOSED_CODE) return true;
      if (
        typeof obj.name === "string" &&
        (obj.name === "AbortError" || obj.name === "TimeoutError" || obj.name === "ServerNotReady")
      ) {
        return true;
      }
      if (
        typeof obj.code === "string" &&
        /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE)$/i.test(
          obj.code,
        )
      ) {
        return true;
      }
    }
    return TRANSIENT_HTTP_RE.test(text) || TRANSIENT_MSG_RE.test(text);
  });
}

/**
 * Returns `true` when `err` represents a normal UTxO contention rejection (`BadInputsUTxO`),
 * e.g. when a user transaction or prior block already spent the vault `STATE` UTxO.
 */
export function isBadInputsUtxoError(err: unknown): boolean {
  return inspectErrorChain(err, (node, text) => {
    if (typeof node === "object" && node !== null) {
      const obj = node as { code?: unknown; data?: unknown; unknownOutputReferences?: unknown };
      if (typeof obj.code === "number" && obj.code === OGMIOS_UNKNOWN_OUTREF_CODE) return true;
      if (Array.isArray(obj.unknownOutputReferences) && obj.unknownOutputReferences.length > 0) {
        return true;
      }
      if (typeof obj.code === "number" && obj.code === OGMIOS_EVAL_CONTEXT_CODE && obj.data !== undefined) {
        const dataText = extractNodeText(obj.data);
        if (OGMIOS_EVAL_MISSING_INPUT_RE.test(dataText)) return true;
      }
    }
    return BAD_INPUTS_UTXO_RE.test(text);
  });
}

function nullableHexEq(a: string | null, b: string | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return hexEq(a, b);
}

function cip113RefEqual(
  a: ConfigDatum["terms"]["underlyingCip113"],
  b: ConfigDatum["terms"]["underlyingCip113"],
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    hexEq(a.programmableLogicBase, b.programmableLogicBase) &&
    hexEq(a.programmableLogicGlobal, b.programmableLogicGlobal) &&
    hexEq(a.protocolParamsPolicy, b.protocolParamsPolicy) &&
    hexEq(a.registryPolicy, b.registryPolicy)
  );
}

function shareProfileEqual(
  a: ConfigDatum["terms"]["shareProfile"],
  b: ConfigDatum["terms"]["shareProfile"],
): boolean {
  if (a.kind !== b.kind || !hexEq(a.label, b.label)) return false;
  if (a.kind === "Cip68Default" && b.kind === "Cip68Default") return true;
  if (a.kind === "Cip113Programmable" && b.kind === "Cip113Programmable") {
    return (
      hexEq(a.sharePolicy, b.sharePolicy) &&
      cip113RefEqual(a.protocol, b.protocol) &&
      hexEq(a.issuanceLogic, b.issuanceLogic) &&
      hexEq(a.transferValidator, b.transferValidator) &&
      nullableHexEq(a.thirdPartyValidator, b.thirdPartyValidator)
    );
  }
  return false;
}

/**
 * Verifies that all on-chain immutable `ConfigDatum` fields (mirroring `config.ak`
 * `immutable_fields_preserved` + `lifecycle_logic.ak` `..cfg`) are preserved across a
 * live `ExecuteUpdate` config reload. Note: `modules.configGuard` and `modules.stateGuard`
 * are explicitly mutable on-chain during timelocked `ExecuteUpdate` guard migrations.
 */
export function configImmutableFieldsEqual(prev: ConfigDatum, next: ConfigDatum): boolean {
  if (!hexEq(prev.magic, next.magic)) return false;
  if (prev.wireVersion !== next.wireVersion) return false;
  if (!hexEq(prev.vaultId, next.vaultId)) return false;
  if (!nullableHexEq(prev.factoryPolicy, next.factoryPolicy)) return false;
  if (
    !hexEq(prev.seed.transactionId, next.seed.transactionId) ||
    prev.seed.outputIndex !== next.seed.outputIndex
  ) {
    return false;
  }
  if (!hexEq(prev.terms.networkDomain, next.terms.networkDomain)) return false;
  if (prev.terms.underlying.kind !== next.terms.underlying.kind) return false;
  if (
    prev.terms.underlying.kind === "NativeAsset" &&
    next.terms.underlying.kind === "NativeAsset" &&
    (!hexEq(prev.terms.underlying.policy, next.terms.underlying.policy) ||
      !hexEq(prev.terms.underlying.name, next.terms.underlying.name))
  ) {
    return false;
  }
  if (!cip113RefEqual(prev.terms.underlyingCip113, next.terms.underlyingCip113)) return false;
  if (!shareProfileEqual(prev.terms.shareProfile, next.terms.shareProfile)) return false;
  if (
    prev.terms.virtualShares !== next.terms.virtualShares ||
    prev.terms.virtualAssets !== next.terms.virtualAssets
  ) {
    return false;
  }
  if (
    !hexEq(prev.modules.metadataGuard, next.modules.metadataGuard) ||
    !hexEq(prev.modules.requestGuard, next.modules.requestGuard) ||
    !nullableHexEq(prev.modules.claimScript, next.modules.claimScript)
  ) {
    return false;
  }
  return true;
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

/**
 * Check whether a keeper `RoleAuthWitness` satisfies any entry in an allowed `RoleAuth` list.
 */
export function witnessMatchesRoleAuth(
  w: RoleAuthWitness,
  allowed: readonly RoleAuth[],
): boolean {
  for (const a of allowed) {
    if (w.kind === "Key" && a.kind === "Key" && hexEq(w.vkh, a.vkh)) {
      return true;
    }
    if (
      w.kind === "WithdrawScript" &&
      a.kind === "WithdrawScript" &&
      hexEq(w.scriptHash, a.scriptHash)
    ) {
      return true;
    }
    if (w.kind === "CapabilityNft" && a.kind === "CapabilityNft") {
      const targetKey = assetKey(a.policy, a.name).toLowerCase();
      for (const [k, qty] of Object.entries(w.nftUtxo.value.assets)) {
        if (qty >= 1n && k.toLowerCase() === targetKey) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Refresh ONLY the pinned keys of `expectedBasis` from a `409 BASIS_MISMATCH` `currentBasis`,
 * reporting whether at least one pinned field progressed.
 */
export function refreshPinnedExpectedBasis(
  pinnedKeys: readonly (keyof BasisCursor)[],
  prev: ExpectedBasis | undefined,
  current: BasisCursor,
): { readonly next: ExpectedBasis; readonly progressed: boolean } {
  const next: Record<string, unknown> = {};
  let progressed = false;
  for (const k of pinnedKeys) {
    const curVal = current[k];
    next[k] = curVal;
    if (prev?.[k] !== curVal) {
      progressed = true;
    }
  }
  return { next: next as ExpectedBasis, progressed };
}

/**
 * Extract the unique `PortfolioNAV` claim matching `(vaultId, underlying)` from a `ValuationEnvelope`.
 * Returns `null` if zero or multiple claims match.
 */
export function extractMatchingPortfolioNav(
  envelope: ValuationEnvelope,
  vaultId: Hash28,
  underlying: Asset,
): PortfolioNavClaim | null {
  const matched = envelope.claims.filter(
    (c): c is PortfolioNavClaim =>
      c.kind === "PortfolioNAV" &&
      hexEq(c.vaultId, vaultId) &&
      assetsEqual(c.denomAsset, underlying),
  );
  return matched.length === 1 ? matched[0]! : null;
}

/**
 * Enrich a `ManagedVault` state UTxO with live non-beacon, non-underlying Tier-1 receipt tokens
 * from `adapter.getUtxosAt(stateUtxo.address)`. Falls back gracefully to `stateUtxo` if unavailable.
 */
export async function enrichManagedStateUtxo(
  adapter: TxAdapter,
  config: ConfigDatum,
  stateUtxo: Utxo,
): Promise<Utxo> {
  const terms = config.terms;
  if (terms.accountingProfile.kind !== "ManagedVault") {
    return stateUtxo;
  }
  try {
    const liveStateUtxos = await adapter.getUtxosAt(stateUtxo.address);
    const liveState = liveStateUtxos.find((u) => compareOutRef(u.ref, stateUtxo.ref) === 0);
    if (!liveState) return stateUtxo;

    const stateBeaconKey = assetKey(config.vaultId, TOKEN_STATE_HEX).toLowerCase();
    const underlyingKey =
      terms.underlying.kind === "NativeAsset"
        ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase()
        : null;
    const mergedAssets: Record<string, bigint> = { ...stateUtxo.value.assets };
    for (const [k, qty] of Object.entries(liveState.value.assets)) {
      if (qty <= 0n) continue;
      const lk = k.toLowerCase();
      if (lk === stateBeaconKey || (underlyingKey !== null && lk === underlyingKey)) {
        continue;
      }
      mergedAssets[lk] = qty;
    }
    return {
      ...stateUtxo,
      value: mkValue(stateUtxo.value.lovelace, mergedAssets),
    };
  } catch {
    return stateUtxo;
  }
}

/**
 * Enrich `ManagedVault` CIP-113 companion custody UTxOs with live non-underlying Tier-1 receipt tokens
 * (`custody.ak:226`). Falls back gracefully to the input list if live lookup is unavailable.
 */
export async function enrichManagedCompanionCustody(
  adapter: TxAdapter,
  config: ConfigDatum,
  companionCustodyInputs: readonly Utxo[],
): Promise<Utxo[]> {
  const terms = config.terms;
  if (
    terms.accountingProfile.kind !== "ManagedVault" ||
    terms.underlyingCip113 === null ||
    companionCustodyInputs.length === 0
  ) {
    return [...companionCustodyInputs];
  }
  try {
    const liveCustodyUtxos = await adapter.getUtxosAt(
      companionCustodyAddress(terms.underlyingCip113.programmableLogicBase, config.vaultId),
    );
    const liveByRef = new Map<string, Utxo>();
    for (const u of liveCustodyUtxos) {
      liveByRef.set(outRefKey(u.ref), u);
    }
    const underlyingKey =
      terms.underlying.kind === "NativeAsset"
        ? assetKey(terms.underlying.policy, terms.underlying.name).toLowerCase()
        : null;
    return companionCustodyInputs.map((u) => {
      const live = liveByRef.get(outRefKey(u.ref));
      if (!live) return u;
      const mergedAssets: Record<string, bigint> = { ...u.value.assets };
      for (const [k, qty] of Object.entries(live.value.assets)) {
        if (qty <= 0n) continue;
        const lk = k.toLowerCase();
        if (underlyingKey !== null && lk === underlyingKey) continue;
        mergedAssets[lk] = qty;
      }
      const mergedLovelace =
        live.value.lovelace > u.value.lovelace ? live.value.lovelace : u.value.lovelace;
      return {
        ...u,
        value: mkValue(mergedLovelace, mergedAssets),
      };
    });
  } catch {
    return [...companionCustodyInputs];
  }
}

/** Resolve a keeper `RoleAuthWitness` matching a single governance `RoleAuth` (including `signerAddress` key fallback). */
export function resolveRoleWitness(
  role: RoleAuth | null,
  wallet: KeeperWalletConfig,
): RoleAuthWitness | null {
  if (role === null) return null;
  for (const w of normalizeAuthList(wallet.auth)) {
    if (witnessMatchesRoleAuth(w, [role])) return w;
  }
  if (
    role.kind === "Key" &&
    wallet.signerAddress.paymentCredential.type === "VerificationKey" &&
    hexEq(wallet.signerAddress.paymentCredential.hash, role.vkh)
  ) {
    return { kind: "Key", vkh: role.vkh };
  }
  return null;
}

const DEFAULT_KEEPER_VALIDITY_WINDOW_MS = 120_000n;
const MAX_TIP_ANCHOR_LAG_MS = 120_000n;
const MIN_FUTURE_HEADROOM_MS = 30_000n;

export interface AnchoredValidityOptions {
  /** Indexed chain tip slot (`readRes.basis.slot`) for backward mempool anchoring when tip lags wall clock. */
  readonly basisSlot?: number;
  /** Optional minimum `valid_from` POSIX ms floor (e.g. `navClaim.validity.validFrom` or timeout threshold). */
  readonly minLowerFloor?: bigint;
}

/**
 * Resolve a safe `valid_from` POSIX ms anchored to the indexed ledger tip slot when live blocks lag
 * wall-clock time (within `MAX_TIP_ANCHOR_LAG_MS`), avoiding `OutsideValidityIntervalUTxO` rejections
 * without throwing when `basisSlot < slotConfig.zeroSlot` (Mainnet/Preprod) or altering synthetic unit tests.
 */
export function resolveAnchoredSlotMs(
  currentSlotMs: bigint,
  slotConfig: SlotConfig,
  opts?: AnchoredValidityOptions,
): bigint {
  const basisSlot = opts?.basisSlot;
  if (
    typeof basisSlot !== "number" ||
    !Number.isSafeInteger(basisSlot) ||
    BigInt(basisSlot) < slotConfig.zeroSlot
  ) {
    return currentSlotMs;
  }
  const tipSlotMs = slotToPosixMs(BigInt(basisSlot), slotConfig);
  const lagMs = currentSlotMs - tipSlotMs;
  if (lagMs <= 0n || lagMs > MAX_TIP_ANCHOR_LAG_MS) {
    return currentSlotMs;
  }
  let anchored = tipSlotMs;
  if (opts?.minLowerFloor !== undefined && opts.minLowerFloor > anchored) {
    anchored = opts.minLowerFloor;
  }
  return anchored > currentSlotMs ? currentSlotMs : anchored;
}

/**
 * Compute a slot-snapped validity range respecting `maxTxValidityMs`, optional upper cap,
 * and optional ledger-tip backward anchoring while guaranteeing positive future TTL headroom.
 */
export function computeSnappedValidityWindow(
  config: ConfigDatum,
  state: StateDatum,
  vault: VaultKeeperConfig,
  currentSlotMs: bigint,
  slotConfig: SlotConfig,
  maxUpperCap?: bigint,
  opts?: AnchoredValidityOptions,
): ReturnType<typeof snapValidityRangeToSlots> | null {
  const { terms } = config;
  let windowMs =
    vault.validityWindowMs ??
    (terms.maxTxValidityMs > 0n && terms.maxTxValidityMs < DEFAULT_KEEPER_VALIDITY_WINDOW_MS
      ? terms.maxTxValidityMs
      : DEFAULT_KEEPER_VALIDITY_WINDOW_MS);
  const hasWidthCap =
    terms.fees.managementBps > 0n && terms.maxTxValidityMs > 0n;
  if (hasWidthCap && windowMs > terms.maxTxValidityMs) {
    windowMs = terms.maxTxValidityMs;
  }

  let minLower = opts?.minLowerFloor;
  if (state.fees !== null && (minLower === undefined || state.fees.lastFeeTimestamp > minLower)) {
    minLower = state.fees.lastFeeTimestamp;
  }

  let rawLower = resolveAnchoredSlotMs(currentSlotMs, slotConfig, {
    ...(opts?.basisSlot !== undefined ? { basisSlot: opts.basisSlot } : {}),
    ...(minLower !== undefined ? { minLowerFloor: minLower } : {}),
  });

  let rawUpper: bigint;
  if (hasWidthCap) {
    // Preserve on-chain `tx_upper - tx_lower <= windowMs` while keeping both backward tip anchoring
    // and positive future TTL headroom (even for short `windowMs <= 30s`).
    const halfWindow = windowMs / 2n;
    const headroom =
      halfWindow > 0n && halfWindow < MIN_FUTURE_HEADROOM_MS
        ? halfWindow
        : windowMs < MIN_FUTURE_HEADROOM_MS
          ? windowMs
          : MIN_FUTURE_HEADROOM_MS;
    const minSafeLower = currentSlotMs + headroom - windowMs;
    if (rawLower < minSafeLower) {
      rawLower = minSafeLower > currentSlotMs ? currentSlotMs : minSafeLower;
    }
    rawUpper = rawLower + windowMs;
  } else {
    // No on-chain validity-width limit: keep full `windowMs` of future TTL headroom past `currentSlotMs`.
    rawUpper = currentSlotMs + windowMs;
  }

  if (maxUpperCap !== undefined) {
    if (maxUpperCap <= currentSlotMs) return null;
    if (maxUpperCap < rawUpper) rawUpper = maxUpperCap;
  }
  if (rawLower >= rawUpper || rawUpper <= currentSlotMs) return null;
  try {
    const snapped = snapValidityRangeToSlots(rawLower, rawUpper, slotConfig);
    if (snapped.validToMs <= currentSlotMs) return null;
    if (opts?.minLowerFloor !== undefined && snapped.validFromMs < opts.minLowerFloor) return null;
    return snapped;
  } catch {
    return null;
  }
}

export interface ParsedManagedValuation {
  readonly valuation: ValuationTxInput;
  readonly basisKind: NavBasis["kind"];
  readonly e0: bigint;
  readonly deployedNext: bigint;
  readonly liabilitiesNext: bigint;
  readonly snapped: ReturnType<typeof snapValidityRangeToSlots>;
}

/** Decode and validate a ManagedVault `ValuationEnvelope` from `VaultReadResponse.context` (Modes 1/2/3). */
export function parseManagedValuationFromRead(
  readRes: VaultReadResponse,
  vault: VaultKeeperConfig,
  state: StateDatum,
  stateUtxo: Utxo,
  currentSlotMs: bigint,
  slotConfig: SlotConfig,
): { readonly ok: true; readonly data: ParsedManagedValuation } | { readonly ok: false; readonly reason: string } {
  const { config } = vault;
  const terms = config.terms;
  if (terms.accountingProfile.kind !== "ManagedVault" || state.managed === null) {
    return { ok: false, reason: "missing_managed_state" };
  }
  const envCbor = readRes.context?.valuationEnvelopeCbor;
  if (!envCbor || envCbor.length === 0) return { ok: false, reason: "missing_valuation_envelope" };
  let envelope: ValuationEnvelope;
  try {
    envelope = decodeValuationEnvelope(decodePlutusData(hexToBytes(envCbor)));
  } catch {
    return { ok: false, reason: "invalid_valuation_envelope" };
  }
  if (
    !hexEq(envelope.magic, CVS_MAGIC_HEX) ||
    envelope.wireVersion !== CVS_WIRE_VERSION ||
    envelope.claims.length < 1 ||
    envelope.claims.length > MAX_VALUATION_CLAIMS
  ) {
    return { ok: false, reason: "invalid_valuation_envelope" };
  }
  const navClaim = extractMatchingPortfolioNav(envelope, vault.vaultId, terms.underlying);
  if (
    !navClaim ||
    !validPosixMs(navClaim.validity.validFrom) ||
    !validPosixMs(navClaim.validity.validTo) ||
    navClaim.validity.validFrom >= navClaim.validity.validTo ||
    !validUQty(navClaim.grossAssets) ||
    !validUQty(navClaim.totalLiabilities) ||
    !validSQty(navClaim.netEquity) ||
    navClaim.netEquity !== navClaim.grossAssets - navClaim.totalLiabilities
  ) {
    return { ok: false, reason: "invalid_valuation_envelope" };
  }
  const ap = terms.accountingProfile;
  if (navClaim.validity.validTo - navClaim.validity.validFrom > ap.maxValuationAgeMs) {
    return { ok: false, reason: "valuation_age_exceeds_limit" };
  }
  if (navClaim.validity.validFrom > currentSlotMs) {
    return { ok: false, reason: "valuation_not_yet_valid" };
  }

  let e0: bigint;
  let deployedNext: bigint;
  if (navClaim.basis.kind === "OnChainSnapshot") {
    if (compareOutRef(navClaim.basis.stateRef, stateUtxo.ref) !== 0) {
      return { ok: false, reason: "valuation_state_ref_mismatch" };
    }
    e0 = navClaim.netEquity;
    deployedNext = navClaim.grossAssets - state.idleAssets;
  } else if (navClaim.basis.kind === "StrategyNonceExternal") {
    if (navClaim.basis.strategyNonce !== state.managed.strategyNonce) {
      return { ok: false, reason: "valuation_strategy_nonce_mismatch" };
    }
    e0 = state.idleAssets + navClaim.netEquity;
    deployedNext = navClaim.grossAssets;
  } else {
    const ep = state.epoch;
    if (
      ep === null ||
      (ep.phase !== "EpochSealed" && ep.phase !== "EpochRealizing") ||
      ep.sealedSequence === null ||
      navClaim.basis.epochId !== ep.epochId ||
      navClaim.basis.sealedSeq !== ep.sealedSequence ||
      navClaim.basis.strategyNonce !== state.managed.strategyNonce
    ) {
      return { ok: false, reason: "valuation_epoch_basis_mismatch" };
    }
    e0 = state.idleAssets + navClaim.netEquity;
    deployedNext = navClaim.grossAssets;
  }

  const snapped = computeSnappedValidityWindow(
    config,
    state,
    vault,
    currentSlotMs,
    slotConfig,
    navClaim.validity.validTo,
    {
      basisSlot: readRes.basis.slot,
      minLowerFloor: navClaim.validity.validFrom,
    },
  );
  if (!snapped) return { ok: false, reason: "valuation_window_expired" };

  const ctxValRef = readRes.context?.referenceScripts["valuationValidator"];
  const valRefScript =
    vault.valuationRefScript ??
    vault.globalRefs?.valuationValidator ??
    (typeof ctxValRef === "string" && ctxValRef.length > 0 ? parseOutRef(ctxValRef) : undefined);

  return {
    ok: true,
    data: {
      valuation: {
        envelope,
        ...(valRefScript !== undefined ? { refScript: valRefScript } : {}),
        ...(vault.valuationOracleRefs !== undefined ? { oracleRefs: vault.valuationOracleRefs } : {}),
      },
      basisKind: navClaim.basis.kind,
      e0,
      deployedNext,
      liabilitiesNext: navClaim.totalLiabilities,
      snapped,
    },
  };
}
