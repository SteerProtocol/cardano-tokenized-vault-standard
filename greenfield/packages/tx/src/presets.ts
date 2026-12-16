// High-Level Ergonomic CVS-3 Vault Presets & Normative Config Validation (CVS-ECOSYSTEM §5.2):
// - validatePresetConfig     (1-to-1 mirror of `lib/cvs/config.ak::valid_config_bundle`)
// - cvsPresets.syncVault     (Level 1 DirectCustody sync ERC-4626, CIP-68 or CIP-113)
// - cvsPresets.asyncVault    (Level 1 lean full-fill ERC-7540, optional Tier-2 Epoch upgrade)
// - cvsPresets.managedVault  (Level 2 ManagedVault + Valuation v1 + per-share virtual NAV CB)
// STRICT: Zero Node globals, zero WASM.

import {
  MAX_BATCH_HARD_CAP,
  MAX_ENTRY_EXIT_BPS,
  MAX_MGMT_BPS,
  MAX_PERF_BPS,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  POSIX_MS_MAX,
  bytesToHex,
  hexToBytes,
  utf8ToBytes,
  validPosixMs,
  validUQty,
  validUQtyPos,
  type Address,
  type Asset,
  type Cip113ProtocolRef,
  type GovernanceConfig,
  type Hash28,
  type Hash32,
  type ModuleSet,
  type RoleAuth,
  type ShareTokenProfile,
  type StakeCredential,
  type VaultTerms,
} from "@cvs/core";
import { hexEq, validCip113Recipient } from "./cip113.ts";

const MAX_ALLOWLIST_ENTRIES = 16;
const MAX_POSITION_SLOTS = 16;

function isValidHexBytes(hex: string, minBytes: number, maxBytes: number): boolean {
  try {
    const b = hexToBytes(hex);
    return b.length >= minBytes && b.length <= maxBytes;
  } catch {
    return false;
  }
}

function isValidHash28(h: string): boolean {
  return isValidHexBytes(h, 28, 28);
}

function isValidHash32(h: string): boolean {
  return isValidHexBytes(h, 32, 32);
}

function isValidCvsAddress(addr: Address): boolean {
  if (
    (addr.paymentCredential.type !== "VerificationKey" &&
      addr.paymentCredential.type !== "Script") ||
    !isValidHash28(addr.paymentCredential.hash)
  ) {
    return false;
  }
  if (addr.stakeCredential === null) return true;
  if (addr.stakeCredential.type !== "Inline") return false;
  const sc = addr.stakeCredential.credential;
  return (sc.type === "VerificationKey" || sc.type === "Script") && isValidHash28(sc.hash);
}

function isValidCip113Ref(p: Cip113ProtocolRef): boolean {
  return (
    isValidHash28(p.programmableLogicBase) &&
    isValidHash28(p.programmableLogicGlobal) &&
    isValidHash28(p.protocolParamsPolicy) &&
    isValidHash28(p.registryPolicy)
  );
}

function isValidOptHash28(h: Hash28 | null): boolean {
  return h === null || isValidHash28(h);
}

export function validRoleAuth(r: RoleAuth): boolean {
  switch (r.kind) {
    case "Key":
      return isValidHash28(r.vkh);
    case "WithdrawScript":
      return isValidHash28(r.scriptHash);
    case "CapabilityNft":
      return isValidHash28(r.policy) && isValidHexBytes(r.name, 0, 32);
  }
}

function roleAuthCanonicalKey(r: RoleAuth): string {
  switch (r.kind) {
    case "Key":
      return `K:${r.vkh.toLowerCase()}`;
    case "WithdrawScript":
      return `W:${r.scriptHash.toLowerCase()}`;
    case "CapabilityNft":
      return `N:${r.policy.toLowerCase()}.${r.name.toLowerCase()}`;
  }
}

export function validModuleSet(m: ModuleSet): boolean {
  return (
    isValidHash28(m.stateGuard) &&
    isValidHash28(m.requestGuard) &&
    isValidOptHash28(m.claimScript) &&
    isValidHash28(m.configGuard) &&
    isValidHash28(m.metadataGuard) &&
    isValidHash28(m.lifecycleLogic) &&
    isValidHash28(m.adminLogic) &&
    isValidOptHash28(m.syncLogic) &&
    isValidOptHash28(m.batchLogic) &&
    isValidOptHash28(m.managedLogic) &&
    isValidOptHash28(m.epochLogic)
  );
}

export interface PresetConfigBundle {
  readonly terms: VaultTerms;
  readonly modules: ModuleSet;
  readonly governance: GovernanceConfig;
  readonly vaultId?: Hash28;
  readonly factoryPolicy?: Hash28 | null;
}

/**
 * Complete normative off-chain validation of `(VaultTerms, ModuleSet, GovernanceConfig)`
 * mirroring `lib/cvs/config.ak::valid_config_bundle` (lines 34-324) 1-to-1.
 * Throws a descriptive error on the first violation.
 */
export function validatePresetConfig(bundle: PresetConfigBundle): void {
  const { terms, modules, governance, vaultId } = bundle;
  const factoryPolicy = bundle.factoryPolicy ?? null;

  if (vaultId !== undefined && !isValidHash28(vaultId)) {
    throw new Error("Invalid vaultId: must be 28-byte hex");
  }
  if (factoryPolicy !== null && !isValidHash28(factoryPolicy)) {
    throw new Error("Invalid factoryPolicy: must be 28-byte hex");
  }

  // 1. networkDomain
  if (!isValidHash32(terms.networkDomain)) {
    throw new Error("Invalid terms.networkDomain: must be 32-byte hex");
  }

  // 2. underlying asset
  if (terms.underlying.kind === "NativeAsset") {
    if (!isValidHash28(terms.underlying.policy)) {
      throw new Error("Invalid terms.underlying.policy: must be 28-byte hex");
    }
    if (!isValidHexBytes(terms.underlying.name, 0, 32)) {
      throw new Error("Invalid terms.underlying.name: must be 0..32 bytes");
    }
  }

  // 3. feeSchedule (checked early so feeRecipient is valid before CIP-113 recipient check)
  if (terms.fees.entryBps < 0n || terms.fees.entryBps > MAX_ENTRY_EXIT_BPS) {
    throw new Error(`Invalid terms.fees.entryBps: must be 0..${MAX_ENTRY_EXIT_BPS}`);
  }
  if (terms.fees.exitBps < 0n || terms.fees.exitBps > MAX_ENTRY_EXIT_BPS) {
    throw new Error(`Invalid terms.fees.exitBps: must be 0..${MAX_ENTRY_EXIT_BPS}`);
  }
  if (terms.fees.managementBps < 0n || terms.fees.managementBps > MAX_MGMT_BPS) {
    throw new Error(`Invalid terms.fees.managementBps: must be 0..${MAX_MGMT_BPS}`);
  }
  if (terms.fees.performanceBps < 0n || terms.fees.performanceBps > MAX_PERF_BPS) {
    throw new Error(`Invalid terms.fees.performanceBps: must be 0..${MAX_PERF_BPS}`);
  }
  if (!isValidCvsAddress(terms.fees.feeRecipient)) {
    throw new Error("Invalid terms.fees.feeRecipient: must be valid Enterprise or Inline-Base CVS address");
  }

  // 4. underlyingCip113 (Ada + underlyingCip113 != null strictly rejected!)
  if (terms.underlyingCip113 !== null) {
    if (terms.underlying.kind === "Ada") {
      throw new Error("Invalid config: underlying == Ada cannot have underlyingCip113 != null");
    }
    if (!isValidCip113Ref(terms.underlyingCip113)) {
      throw new Error("Invalid terms.underlyingCip113: all 4 script/policy hashes must be 28 bytes");
    }
    if (
      !validCip113Recipient(
        terms.fees.feeRecipient,
        terms.underlyingCip113.programmableLogicBase,
        vaultId,
      )
    ) {
      throw new Error(
        "Invalid terms.fees.feeRecipient for CIP-113 underlying (Enterprise PLB or vault custody alias rejected)",
      );
    }
  }

  // 5. shareProfile
  const sp = terms.shareProfile;
  if (!isValidHexBytes(sp.label, 1, 28)) {
    throw new Error("Invalid terms.shareProfile.label: must be 1..28 bytes");
  }
  if (sp.kind === "Cip113Programmable") {
    if (!isValidHash28(sp.sharePolicy)) {
      throw new Error("Invalid terms.shareProfile.sharePolicy: must be 28-byte hex");
    }
    if (!isValidCip113Ref(sp.protocol)) {
      throw new Error("Invalid terms.shareProfile.protocol: all 4 hashes must be 28 bytes");
    }
    if (!isValidHash28(sp.issuanceLogic)) {
      throw new Error("Invalid terms.shareProfile.issuanceLogic: must be 28-byte hex");
    }
    if (!isValidHash28(sp.transferValidator)) {
      throw new Error("Invalid terms.shareProfile.transferValidator: must be 28-byte hex");
    }
    if (!isValidOptHash28(sp.thirdPartyValidator)) {
      throw new Error("Invalid terms.shareProfile.thirdPartyValidator: must be 28-byte hex or null");
    }
    if (
      !validCip113Recipient(terms.fees.feeRecipient, sp.protocol.programmableLogicBase, vaultId)
    ) {
      throw new Error(
        "Invalid terms.fees.feeRecipient for CIP-113 shares (Enterprise PLB or vault custody alias rejected)",
      );
    }
  }

  // 6. All 6 pairwise policy separations across { vaultId?, underlying?, sharePolicy?, factoryPolicy? }
  const uPol = terms.underlying.kind === "NativeAsset" ? terms.underlying.policy : null;
  const sPol = sp.kind === "Cip113Programmable" ? sp.sharePolicy : null;
  if (vaultId !== undefined && factoryPolicy !== null && hexEq(factoryPolicy, vaultId)) {
    throw new Error("Policy collision: factoryPolicy must differ from vaultId");
  }
  if (vaultId !== undefined && sPol !== null && hexEq(sPol, vaultId)) {
    throw new Error("Policy collision: sharePolicy must differ from vaultId");
  }
  if (vaultId !== undefined && uPol !== null && hexEq(uPol, vaultId)) {
    throw new Error("Policy collision: underlying.policy must differ from vaultId");
  }
  if (factoryPolicy !== null && sPol !== null && hexEq(sPol, factoryPolicy)) {
    throw new Error("Policy collision: sharePolicy must differ from factoryPolicy");
  }
  if (factoryPolicy !== null && uPol !== null && hexEq(uPol, factoryPolicy)) {
    throw new Error("Policy collision: underlying.policy must differ from factoryPolicy");
  }
  if (uPol !== null && sPol !== null && hexEq(uPol, sPol)) {
    throw new Error("Policy collision: underlying.policy must differ from sharePolicy");
  }

  // 7. stakeRef
  if (terms.stakeRef !== null) {
    if (
      terms.stakeRef.type !== "Inline" ||
      (terms.stakeRef.credential.type !== "VerificationKey" &&
        terms.stakeRef.credential.type !== "Script") ||
      !isValidHash28(terms.stakeRef.credential.hash)
    ) {
      throw new Error("Invalid terms.stakeRef: must be null or Inline(valid Credential)");
    }
  }

  // 8. virtualShares, virtualAssets, maxBacking, minPartialRemainder, descriptorHash
  if (!validUQtyPos(terms.virtualShares)) {
    throw new Error("Invalid terms.virtualShares: must be in [1, 2^128-1]");
  }
  if (!validUQtyPos(terms.virtualAssets)) {
    throw new Error("Invalid terms.virtualAssets: must be in [1, 2^128-1]");
  }
  if (terms.maxBacking !== null && !validUQty(terms.maxBacking)) {
    throw new Error("Invalid terms.maxBacking: must be in [0, 2^128-1]");
  }
  if (!validUQty(terms.minPartialRemainder)) {
    throw new Error("Invalid terms.minPartialRemainder: must be in [0, 2^128-1]");
  }
  if (terms.descriptorHash !== null && !isValidHash32(terms.descriptorHash)) {
    throw new Error("Invalid terms.descriptorHash: must be 32-byte hex or null");
  }

  // 9. settlers
  if (terms.settlers.kind === "AllowlistedSettlers") {
    const allowed = terms.settlers.allowed;
    if (allowed.length < 1 || allowed.length > MAX_ALLOWLIST_ENTRIES) {
      throw new Error(
        `Invalid terms.settlers.allowed: length must be 1..${MAX_ALLOWLIST_ENTRIES}`,
      );
    }
    const seen = new Set<string>();
    for (const r of allowed) {
      if (!validRoleAuth(r)) {
        throw new Error("Invalid RoleAuth in terms.settlers.allowed");
      }
      const k = roleAuthCanonicalKey(r);
      if (seen.has(k)) {
        throw new Error("Duplicate RoleAuth in terms.settlers.allowed");
      }
      seen.add(k);
    }
  }

  // 10. executionModes (3..15, at least one entry bit and one exit bit)
  const modes = terms.executionModes;
  if (
    !Number.isSafeInteger(modes) ||
    modes < 3 ||
    modes > 15 ||
    (modes & (MODE_SYNC_ENTRY | MODE_ASYNC_ENTRY)) === 0 ||
    (modes & (MODE_SYNC_EXIT | MODE_ASYNC_EXIT)) === 0
  ) {
    throw new Error(
      `Invalid terms.executionModes (${modes}): must be 3..15 with at least one entry and one exit bit`,
    );
  }

  // 11. modules
  if (!validModuleSet(modules)) {
    throw new Error("Invalid modules: all script hashes must be 28-byte hex");
  }

  // 12. governance
  if (governance.admin !== null && !validRoleAuth(governance.admin)) {
    throw new Error("Invalid governance.admin");
  }
  if (governance.pauseAuthority !== null && !validRoleAuth(governance.pauseAuthority)) {
    throw new Error("Invalid governance.pauseAuthority");
  }
  if (governance.manager !== null && !validRoleAuth(governance.manager)) {
    throw new Error("Invalid governance.manager");
  }
  if (governance.metadataAuthority !== null && !validRoleAuth(governance.metadataAuthority)) {
    throw new Error("Invalid governance.metadataAuthority");
  }
  if (!validPosixMs(governance.timelockDelayMs)) {
    throw new Error(`Invalid governance.timelockDelayMs: must be 0..${POSIX_MS_MAX}`);
  }
  if (!validPosixMs(governance.maxPauseDurationMs)) {
    throw new Error(`Invalid governance.maxPauseDurationMs: must be 0..${POSIX_MS_MAX}`);
  }
  if (governance.pauseAuthority !== null && governance.maxPauseDurationMs <= 0n) {
    throw new Error("Invalid governance: pauseAuthority != null requires maxPauseDurationMs > 0");
  }
  if (!validUQtyPos(governance.minReserveTopupLovelace)) {
    throw new Error("Invalid governance.minReserveTopupLovelace: must be in [1, 2^128-1]");
  }

  // 13. sync & async module bindings and maxBatch
  const hasSync = (modes & (MODE_SYNC_ENTRY | MODE_SYNC_EXIT)) !== 0;
  const hasAsync = (modes & (MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT)) !== 0;
  if (hasSync && modules.syncLogic === null) {
    throw new Error("Invalid config: sync executionModes enabled but modules.syncLogic is null");
  }
  if (!Number.isSafeInteger(terms.maxBatch) || terms.maxBatch < 1 || terms.maxBatch > MAX_BATCH_HARD_CAP) {
    throw new Error(`Invalid terms.maxBatch: must be integer 1..${MAX_BATCH_HARD_CAP}`);
  }
  if (hasAsync) {
    if (modules.batchLogic === null) {
      throw new Error("Invalid config: async executionModes enabled but modules.batchLogic is null");
    }
    if (modules.claimScript === null) {
      throw new Error("Invalid config: async executionModes enabled but modules.claimScript is null");
    }
    if (terms.maxRequestTtlMs <= 0n || terms.maxRequestTtlMs > POSIX_MS_MAX) {
      throw new Error("Invalid config: async executionModes requires 0 < maxRequestTtlMs <= POSIX_MS_MAX");
    }
  } else if (!validPosixMs(terms.maxRequestTtlMs)) {
    throw new Error("Invalid terms.maxRequestTtlMs");
  }

  // 14. accountingProfile (ManagedVault checks)
  if (terms.accountingProfile.kind === "ManagedVault") {
    const ap = terms.accountingProfile;
    if (!isValidHash28(ap.valuationValidator)) {
      throw new Error("Invalid ManagedVault.valuationValidator: must be 28-byte hex");
    }
    if (ap.maxValuationAgeMs <= 0n || ap.maxValuationAgeMs > POSIX_MS_MAX) {
      throw new Error("Invalid ManagedVault.maxValuationAgeMs: must be in (0, POSIX_MS_MAX]");
    }
    if (ap.maxNavDeviationBps < 0n || ap.maxNavDeviationBps > MAX_ENTRY_EXIT_BPS) {
      throw new Error(`Invalid ManagedVault.maxNavDeviationBps: must be 0..${MAX_ENTRY_EXIT_BPS}`);
    }
    if (ap.maxNavDeviationBps > 0n && governance.admin === null) {
      throw new Error("Invalid ManagedVault: maxNavDeviationBps > 0 requires governance.admin != null");
    }
    if (ap.allowedAdapters.length > MAX_POSITION_SLOTS) {
      throw new Error(
        `Invalid ManagedVault.allowedAdapters: length must be <= ${MAX_POSITION_SLOTS}`,
      );
    }
    const seenAdapters = new Set<string>();
    for (const a of ap.allowedAdapters) {
      if (!isValidHash28(a)) {
        throw new Error("Invalid adapter hash in ManagedVault.allowedAdapters: must be 28-byte hex");
      }
      const lc = a.toLowerCase();
      if (seenAdapters.has(lc)) {
        throw new Error(`Duplicate adapter hash in ManagedVault.allowedAdapters: ${a}`);
      }
      seenAdapters.add(lc);
    }
    if (modules.managedLogic === null) {
      throw new Error("Invalid ManagedVault: requires modules.managedLogic != null");
    }
    if (governance.manager === null) {
      throw new Error("Invalid ManagedVault: requires governance.manager != null");
    }
  }

  // 15. epochLogic binding
  if (modules.epochLogic === null) {
    if (!validPosixMs(terms.epochDrainTimeoutMs)) {
      throw new Error("Invalid terms.epochDrainTimeoutMs");
    }
  } else {
    if (!hasAsync) {
      throw new Error("Invalid config: modules.epochLogic != null requires async executionModes");
    }
    if (terms.settlers.kind !== "AllowlistedSettlers") {
      throw new Error("Invalid config: modules.epochLogic != null requires AllowlistedSettlers");
    }
    if (terms.epochDrainTimeoutMs <= 0n || terms.epochDrainTimeoutMs > terms.maxRequestTtlMs) {
      throw new Error(
        "Invalid config: modules.epochLogic != null requires 0 < epochDrainTimeoutMs <= maxRequestTtlMs",
      );
    }
  }

  // 16. management_bps validity window cap
  if (!validPosixMs(terms.maxTxValidityMs)) {
    throw new Error("Invalid terms.maxTxValidityMs");
  }
  if (terms.fees.managementBps > 0n && terms.maxTxValidityMs <= 0n) {
    throw new Error("Invalid config: managementBps > 0 requires maxTxValidityMs > 0");
  }
}

// ----------------------------------------------------------------------------
// Ergonomic Vault Presets
// ----------------------------------------------------------------------------

export interface BasePresetConfig {
  readonly networkDomain: Hash32;
  readonly underlying: Asset;
  readonly underlyingCip113?: Cip113ProtocolRef | null;
  readonly shareLabel: string; // e.g. "svADA" (UTF-8 converted to hex)
  readonly cip113Shares?: {
    readonly sharePolicy: Hash28;
    readonly protocol: Cip113ProtocolRef;
    readonly issuanceLogic: Hash28;
    readonly transferValidator: Hash28;
    readonly thirdPartyValidator?: Hash28 | null;
  };
  readonly modules: ModuleSet;
  readonly admin: RoleAuth | null;
  readonly manager?: RoleAuth | null;
  readonly pauseAuthority?: RoleAuth | null;
  readonly metadataAuthority?: RoleAuth | null;
  readonly feeRecipient: Address;
  readonly entryBps?: bigint;
  readonly exitBps?: bigint;
  readonly managementBps?: bigint;
  readonly performanceBps?: bigint;
  readonly virtualAssets?: bigint;
  readonly virtualShares?: bigint;
  readonly maxBacking?: bigint | null;
  readonly stakeRef?: StakeCredential | null;
  readonly timelockDelayMs?: bigint;
  readonly maxPauseDurationMs?: bigint;
  readonly minReserveTopupLovelace?: bigint;
  readonly maxRequestTtlMs?: bigint;
  readonly maxTxValidityMs?: bigint;
  readonly minPartialRemainder?: bigint;
  readonly descriptorHash?: Hash32 | null;
  readonly vaultId?: Hash28;
  readonly factoryPolicy?: Hash28 | null;
}

function buildShareProfile(p: BasePresetConfig): ShareTokenProfile {
  const labelHex = bytesToHex(utf8ToBytes(p.shareLabel));
  if (!p.cip113Shares) return { kind: "Cip68Default", label: labelHex };
  return {
    kind: "Cip113Programmable",
    label: labelHex,
    sharePolicy: p.cip113Shares.sharePolicy,
    protocol: p.cip113Shares.protocol,
    issuanceLogic: p.cip113Shares.issuanceLogic,
    transferValidator: p.cip113Shares.transferValidator,
    thirdPartyValidator: p.cip113Shares.thirdPartyValidator ?? null,
  };
}

function buildBaseGovernance(
  p: BasePresetConfig,
  defaultManager: RoleAuth | null,
): GovernanceConfig {
  const pauseAuthority = p.pauseAuthority !== undefined ? p.pauseAuthority : p.admin;
  const metadataAuthority = p.metadataAuthority !== undefined ? p.metadataAuthority : p.admin;
  const manager = p.manager !== undefined ? p.manager : defaultManager;
  const maxPauseDurationMs =
    p.maxPauseDurationMs ?? (pauseAuthority === null ? 0n : 604_800_000n);
  return {
    admin: p.admin,
    pauseAuthority,
    manager,
    metadataAuthority,
    timelockDelayMs: p.timelockDelayMs ?? 86_400_000n,
    maxPauseDurationMs,
    minReserveTopupLovelace: p.minReserveTopupLovelace ?? 1_000_000n,
  };
}

export const cvsPresets = {
  /** Level 1 DirectCustody Synchronous ERC-4626 Vault (pure sync: modes = 3). */
  syncVault(p: BasePresetConfig): {
    readonly terms: VaultTerms;
    readonly modules: ModuleSet;
    readonly governance: GovernanceConfig;
  } {
    if (p.modules.syncLogic === null) {
      throw new Error("syncVault preset requires modules.syncLogic");
    }
    const terms: VaultTerms = {
      networkDomain: p.networkDomain,
      underlying: p.underlying,
      underlyingCip113: p.underlyingCip113 ?? null,
      shareProfile: buildShareProfile(p),
      accountingProfile: { kind: "DirectCustody" },
      stakeRef: p.stakeRef ?? null,
      virtualShares: p.virtualShares ?? 1_000n,
      virtualAssets: p.virtualAssets ?? 1n,
      maxBacking: p.maxBacking ?? null,
      fees: {
        entryBps: p.entryBps ?? 0n,
        exitBps: p.exitBps ?? 0n,
        managementBps: p.managementBps ?? 0n,
        performanceBps: p.performanceBps ?? 0n,
        feeRecipient: p.feeRecipient,
      },
      settlers: { kind: "OpenAnySettler" },
      executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT,
      maxBatch: 32,
      maxRequestTtlMs: p.maxRequestTtlMs ?? 86_400_000n,
      maxTxValidityMs: p.maxTxValidityMs ?? 600_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: p.minPartialRemainder ?? 0n,
      descriptorHash: p.descriptorHash ?? null,
    };
    const modules: ModuleSet = { ...p.modules, managedLogic: null, epochLogic: null };
    const governance = buildBaseGovernance(p, null);
    validatePresetConfig({
      terms,
      modules,
      governance,
      vaultId: p.vaultId,
      factoryPolicy: p.factoryPolicy,
    });
    return { terms, modules, governance };
  },

  /** Level 1 Lean Full-Fill Async ERC-7540 Vault (pure async: modes = 12, optional hybrid or Tier-2 Epoch). */
  asyncVault(
    p: BasePresetConfig & {
      readonly allowlistedSettlers?: readonly RoleAuth[];
      readonly maxBatch?: number;
      readonly enableSyncFallback?: boolean;
      readonly enableProRataEpoch?: boolean;
      readonly epochDrainTimeoutMs?: bigint;
    },
  ): {
    readonly terms: VaultTerms;
    readonly modules: ModuleSet;
    readonly governance: GovernanceConfig;
  } {
    if (p.modules.batchLogic === null || p.modules.claimScript === null) {
      throw new Error("asyncVault preset requires modules.batchLogic and modules.claimScript");
    }
    if (p.enableSyncFallback && p.modules.syncLogic === null) {
      throw new Error("asyncVault with enableSyncFallback requires modules.syncLogic");
    }
    if (p.enableProRataEpoch) {
      if (p.modules.epochLogic === null) {
        throw new Error("asyncVault with enableProRataEpoch requires modules.epochLogic");
      }
      if (!p.allowlistedSettlers || p.allowlistedSettlers.length === 0) {
        throw new Error(
          "asyncVault with enableProRataEpoch requires allowlistedSettlers (at least 1)",
        );
      }
    }
    const modes = p.enableSyncFallback
      ? MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT
      : MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT;
    const terms: VaultTerms = {
      networkDomain: p.networkDomain,
      underlying: p.underlying,
      underlyingCip113: p.underlyingCip113 ?? null,
      shareProfile: buildShareProfile(p),
      accountingProfile: { kind: "DirectCustody" },
      stakeRef: p.stakeRef ?? null,
      virtualShares: p.virtualShares ?? 1_000n,
      virtualAssets: p.virtualAssets ?? 1n,
      maxBacking: p.maxBacking ?? null,
      fees: {
        entryBps: p.entryBps ?? 0n,
        exitBps: p.exitBps ?? 0n,
        managementBps: p.managementBps ?? 0n,
        performanceBps: p.performanceBps ?? 0n,
        feeRecipient: p.feeRecipient,
      },
      settlers:
        p.allowlistedSettlers && p.allowlistedSettlers.length > 0
          ? { kind: "AllowlistedSettlers", allowed: p.allowlistedSettlers }
          : { kind: "OpenAnySettler" },
      executionModes: modes,
      maxBatch: p.maxBatch ?? 32,
      maxRequestTtlMs: p.maxRequestTtlMs ?? 86_400_000n,
      maxTxValidityMs: p.maxTxValidityMs ?? 600_000n,
      epochDrainTimeoutMs: p.enableProRataEpoch ? (p.epochDrainTimeoutMs ?? 3_600_000n) : 0n,
      minPartialRemainder: p.minPartialRemainder ?? 0n,
      descriptorHash: p.descriptorHash ?? null,
    };
    const modules: ModuleSet = {
      ...p.modules,
      syncLogic: p.enableSyncFallback ? p.modules.syncLogic : null,
      managedLogic: null,
      epochLogic: p.enableProRataEpoch ? p.modules.epochLogic : null,
    };
    const governance = buildBaseGovernance(p, null);
    validatePresetConfig({
      terms,
      modules,
      governance,
      vaultId: p.vaultId,
      factoryPolicy: p.factoryPolicy,
    });
    return { terms, modules, governance };
  },

  /** Level 2 ManagedVault + Hybrid Custody + Unified Valuation v1 + Per-Share Virtual NAV Circuit Breaker. */
  managedVault(
    p: BasePresetConfig & {
      readonly manager: RoleAuth;
      readonly valuationValidator: Hash28;
      readonly allowedAdapters: readonly Hash28[];
      readonly maxValuationAgeMs?: bigint;
      readonly maxNavDeviationBps?: bigint;
      readonly executionModes?: number;
      readonly allowlistedSettlers?: readonly RoleAuth[];
      readonly maxBatch?: number;
      readonly enableProRataEpoch?: boolean;
      readonly epochDrainTimeoutMs?: bigint;
    },
  ): {
    readonly terms: VaultTerms;
    readonly modules: ModuleSet;
    readonly governance: GovernanceConfig;
  } {
    if (p.modules.managedLogic === null) {
      throw new Error("managedVault preset requires modules.managedLogic");
    }
    const maxNavDev = p.maxNavDeviationBps ?? 500n;
    if (maxNavDev > 0n && p.admin === null) {
      throw new Error("managedVault with maxNavDeviationBps > 0 requires governance.admin != null");
    }
    const derivedModes =
      (p.modules.syncLogic !== null ? MODE_SYNC_ENTRY | MODE_SYNC_EXIT : 0) |
      (p.modules.batchLogic !== null && p.modules.claimScript !== null
        ? MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT
        : 0);
    const executionModes = p.executionModes ?? derivedModes;

    if (p.enableProRataEpoch) {
      if (p.modules.epochLogic === null) {
        throw new Error("managedVault with enableProRataEpoch requires modules.epochLogic");
      }
      if (!p.allowlistedSettlers || p.allowlistedSettlers.length === 0) {
        throw new Error(
          "managedVault with enableProRataEpoch requires allowlistedSettlers (at least 1)",
        );
      }
    }
    const epochDrainTimeoutMs = p.enableProRataEpoch
      ? (p.epochDrainTimeoutMs ?? 3_600_000n)
      : 0n;

    const terms: VaultTerms = {
      networkDomain: p.networkDomain,
      underlying: p.underlying,
      underlyingCip113: p.underlyingCip113 ?? null,
      shareProfile: buildShareProfile(p),
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: p.valuationValidator,
        maxValuationAgeMs: p.maxValuationAgeMs ?? 60_000n,
        maxNavDeviationBps: maxNavDev,
        allowedAdapters: p.allowedAdapters,
      },
      stakeRef: p.stakeRef ?? null,
      virtualShares: p.virtualShares ?? 1_000n,
      virtualAssets: p.virtualAssets ?? 1n,
      maxBacking: p.maxBacking ?? null,
      fees: {
        entryBps: p.entryBps ?? 0n,
        exitBps: p.exitBps ?? 0n,
        managementBps: p.managementBps ?? 100n,
        performanceBps: p.performanceBps ?? 1_000n,
        feeRecipient: p.feeRecipient,
      },
      settlers:
        p.allowlistedSettlers && p.allowlistedSettlers.length > 0
          ? { kind: "AllowlistedSettlers", allowed: p.allowlistedSettlers }
          : { kind: "OpenAnySettler" },
      executionModes,
      maxBatch: p.maxBatch ?? 32,
      maxRequestTtlMs: p.maxRequestTtlMs ?? 86_400_000n,
      maxTxValidityMs: p.maxTxValidityMs ?? 600_000n,
      epochDrainTimeoutMs,
      minPartialRemainder: p.minPartialRemainder ?? 0n,
      descriptorHash: p.descriptorHash ?? null,
    };
    const modules: ModuleSet = {
      ...p.modules,
      epochLogic: p.enableProRataEpoch ? p.modules.epochLogic : null,
    };
    const governance = buildBaseGovernance(p, p.manager);
    validatePresetConfig({
      terms,
      modules,
      governance,
      vaultId: p.vaultId,
      factoryPolicy: p.factoryPolicy,
    });
    return { terms, modules, governance };
  },
};
