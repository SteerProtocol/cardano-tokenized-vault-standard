// Generalized Conway Pre-Signing Wallet-Effects Verifier & Ed25519 Witness Binding (CVS-ECOSYSTEM §5.3).
// Decodes `evaluated.txHex` Conway CBOR directly as the sole source of truth (NEVER trusting `evaluated.plan`!)
// and enforces all 13 normative Conway & Composability invariants before signing, plus full cryptographic
// witness-binding verification after CIP-30 / hardware-wallet signing.
// STRICT: Zero Node globals, zero WASM.

import {
  CIP67_FT_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_VALUATION_CLAIMS,
  TOKEN_STATE_HEX,
  blake2b224Hex,
  compareOutRef,
  hexToBytes,
  type Address,
  type Credential,
  type EpochPhase,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PriceAssertion,
  type RoleAuth,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  decodeBatchLogicRedeemer,
  decodeEpochLogicRedeemer,
  decodeManagedLogicRedeemer,
  decodeRequestDatum,
  decodeStateDatum,
  decodeValuationEnvelope,
} from "@cvs/schemas";
import type { EvaluatedTx, PlannedCertificate, SignedTx, Utxo } from "./adapter.ts";
import {
  compareLedgerRewardAccount,
  decodeConwayTransaction,
  type CardanoNetworkId,
  type DecodedCertificate,
} from "./conway-cbor.ts";

export interface WalletVerificationContext {
  /** User-owned payment credentials (VKey or smart-wallet Script) */
  readonly userCredentials: readonly Credential[];
  /** Optional explicit user addresses (exact payment + stake match) */
  readonly userAddresses?: readonly Address[];
  /**
   * Allowed staking credentials when paired with a user payment credential.
   * Defaults to `userCredentials` (prevents stake-credential hijacking [H-4]).
   */
  readonly allowedUserStakeCredentials?: readonly Credential[];
  /** Whether stake-less Enterprise user addresses are permitted (default: true) */
  readonly allowEnterpriseUserAddresses?: boolean;
  /**
   * Trusted CIP-113 `programmable_logic_base` script hashes.
   * Outputs/inputs at `Address(Script(plBase), Inline(userCred))` count as user-owned ONLY when
   * `plBase` is explicitly listed here (blocks attacker-PLB spoofing!).
   */
  readonly cip113PlBaseHashes?: readonly Hash28[];
  /** Allowed withdraw-zero script hashes (withdrawal amount MUST be 0n) */
  readonly allowedWithdrawZeroScripts?: readonly Hash28[];
  /** Optional legacy alias for `allowedWithdrawZeroScripts` (merged if provided) */
  readonly allowedWithdrawalScripts?: readonly Hash28[];
  /** Allowed `RoleAuth::WithdrawScript` hashes (withdrawal amount >= 0n permitted) */
  readonly allowedRoleAuthWithdrawScripts?: readonly Hash28[];
  /** Explicitly authorized user key withdrawal hashes (withdrawn ADA is deducted from userNetDeltas) */
  readonly allowedUserKeyWithdrawals?: readonly Hash28[];
  /** Exact expected mint map: `${policy}.${assetNameHex}` -> signed delta (empty if no mint expected) */
  readonly expectedMint: Readonly<Record<string, bigint>>;
  /** Allowed `required_signers` key hashes */
  readonly allowedSigners: readonly Hash28[];
  /** Exact expected certificates multiset for this intent (default: none!) */
  readonly allowedCertificates?: readonly PlannedCertificate[];
  /** Explicitly permitted `auxiliary_data` labels (e.g., [721] for CIP-25 v2; default: none!) */
  readonly allowedAuxiliaryLabels?: readonly number[];
  /** Whether auxiliary_data scripts (Shelley-MA / #6.259 keys 1..4) are allowed (default: false) */
  readonly allowAuxiliaryScripts?: boolean;
  /** When set and present in withdrawals, verifies `batch_logic_redeemer.entries` strictly ascending OutRef */
  readonly batchLogicScriptHash?: Hash28;
  /** When set and present in withdrawals, decodes & validates `ManagedLogicRedeemer` defense-in-depth */
  readonly managedLogicScriptHash?: Hash28;
  /** Optional allowlist of strategy adapter script hashes checked for `managed_logic` ops 0..3 */
  readonly allowedAdapterScriptHashes?: readonly Hash28[];
  /** When set and present in withdrawals, decodes & validates `ValuationEnvelope` defense-in-depth */
  readonly valuationValidatorScriptHash?: Hash28;
  /** When set and present in withdrawals, decodes & validates `EpochLogicRedeemer` defense-in-depth (Check 13e) */
  readonly epochLogicScriptHash?: Hash28;
  /** Optional CIP-113 share policy ID explicitly checked for zero minting under Check 13e */
  readonly epochSharePolicyId?: Hash28;
  /** Whether outputs may attach reference scripts (default: false — blocks reference-script injection) */
  readonly allowReferenceScriptsOnOutputs?: boolean;
  /** Exact expected multiset of reference script hashes across outputs (requires `allowReferenceScriptsOnOutputs: true`) */
  readonly expectedReferenceScriptHashes?: readonly Hash28[];
  /** Expected Cardano network ID (0 = testnet, 1 = mainnet) */
  readonly networkId?: CardanoNetworkId;
  /** Protocol collateral percentage (default: 150) */
  readonly collateralPercentage?: number;
  /** Maximum allowed effective collateral lovelace (default: max(5_000_000n, minCol * 2n)) */
  readonly maxCollateralLovelace?: bigint;
  /** Maximum allowed transaction fee lovelace (default: 5_000_000n) */
  readonly maxFeeLovelace?: bigint;
  /** Maximum allowed validity window width in slots (`validTo - validFrom`) */
  readonly maxValidityWindowSlots?: bigint;
  /** Optional caller-pinned UTxO map (`${txId}#${index}`) augmenting/overriding adapter-resolved UTxOs */
  readonly trustedUtxos?: ReadonlyMap<string, Utxo>;
  /** Optional native script hashes referenced via reference_inputs (exempt from Spend redeemer requirement in Check 13) */
  readonly trustedReferenceNativeScriptHashes?: readonly Hash28[];
}

export interface TransactionApproval {
  readonly intent: string;
  readonly txBodyHex: HexString;
  readonly txBodyHash: Hash32;
  readonly auxiliaryDataHash: Hash32 | null;
  readonly witnessSetFingerprint: Hash32;
  readonly requiredKeyHashes: readonly Hash28[];
  readonly feeLovelace: bigint;
  /** Net asset delta across all user-owned addresses (`lovelace` and `${policy}.${nameHex}`) */
  readonly userNetDeltas: Readonly<Record<string, bigint>>;
  readonly validityRange: { readonly validFrom: bigint | null; readonly validTo: bigint | null };
  readonly verifiedChecks: readonly string[];
}

export interface WitnessBindingOptions {
  /** Custom Ed25519 signature verifier (defaults to WebCrypto `crypto.subtle.verify("Ed25519", ...)`). */
  readonly verifyEd25519?: (
    vkey32: Uint8Array,
    signature64: Uint8Array,
    message32: Uint8Array,
  ) => Promise<boolean> | boolean;
  /** Permit partial signing (default: false — all `approval.requiredKeyHashes` must be covered). */
  readonly allowPartialSign?: boolean;
  /** Specific key hashes that must be covered (useful with `allowPartialSign: true`). */
  readonly requiredSignerSubset?: readonly Hash28[];
}

// ----------------------------------------------------------------------------
// Internal Helpers
// ----------------------------------------------------------------------------

const DEFAULT_MAX_FEE_LOVELACE = 5_000_000n;
const DEFAULT_MIN_MAX_COLLATERAL = 5_000_000n;
// RFC 8410 SubjectPublicKeyInfo ASN.1 DER prefix for Ed25519 (12 bytes + 32B raw pubkey = 44B)
const ED25519_SPKI_PREFIX = hexToBytes("302a300506032b6570032100");

function outRefKey(ref: OutputReference): string {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
}

function priceAssertionFirstInput(a: PriceAssertion): bigint {
  switch (a.kind) {
    case "ConvertToShares":
      return a.assetsIn;
    case "ConvertToAssets":
      return a.sharesIn;
    case "PreviewDeposit":
      return a.grossIn;
    case "PreviewMint":
      return a.sharesOut;
    case "PreviewWithdraw":
      return a.netOut;
    case "PreviewRedeem":
      return a.sharesIn;
  }
}

function hexEq(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function assetQty(assets: Readonly<Record<string, bigint>>, keyLower: string): bigint {
  let sum = 0n;
  for (const [k, q] of Object.entries(assets)) {
    if (k.toLowerCase() === keyLower) sum += q;
  }
  return sum;
}

function roleAuthEquals(a: RoleAuth, b: RoleAuth): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "Key" && b.kind === "Key") return hexEq(a.vkh, b.vkh);
  if (a.kind === "WithdrawScript" && b.kind === "WithdrawScript") {
    return hexEq(a.scriptHash, b.scriptHash);
  }
  if (a.kind === "CapabilityNft" && b.kind === "CapabilityNft") {
    return hexEq(a.policy, b.policy) && hexEq(a.name, b.name);
  }
  return false;
}

function credEquals(a: Credential, b: Credential): boolean {
  return a.type === b.type && a.hash.toLowerCase() === b.hash.toLowerCase();
}

function addressEquals(a: Address, b: Address): boolean {
  if (!credEquals(a.paymentCredential, b.paymentCredential)) return false;
  if (a.stakeCredential === null && b.stakeCredential === null) return true;
  if (a.stakeCredential === null || b.stakeCredential === null) return false;
  return credEquals(a.stakeCredential.credential, b.stakeCredential.credential);
}

function utxoConsistent(a: Utxo, b: Utxo): boolean {
  if (!addressEquals(a.address, b.address)) return false;
  if (a.value.lovelace !== b.value.lovelace) return false;
  const normA = new Map<string, bigint>();
  for (const [k, q] of Object.entries(a.value.assets)) {
    const nk = k.toLowerCase();
    normA.set(nk, (normA.get(nk) ?? 0n) + q);
  }
  const normB = new Map<string, bigint>();
  for (const [k, q] of Object.entries(b.value.assets)) {
    const nk = k.toLowerCase();
    normB.set(nk, (normB.get(nk) ?? 0n) + q);
  }
  if (normA.size !== normB.size) return false;
  for (const [k, q] of normA.entries()) {
    if (normB.get(k) !== q) return false;
  }
  return true;
}

function validateResolvedUtxoValue(u: Utxo, label: string): void {
  if (u.value.lovelace < 0n) {
    throw new Error(
      `Conway verifier: negative lovelace (${u.value.lovelace}) on ${label} ${outRefKey(u.ref)}`,
    );
  }
  for (const [k, qty] of Object.entries(u.value.assets)) {
    if (qty <= 0n) {
      throw new Error(
        `Conway verifier: non-positive asset quantity (${qty}) for ${k} on ${label} ${outRefKey(u.ref)}`,
      );
    }
  }
}

type OwnershipClass = "user" | "hijacked" | "other";

function classifyAddressOwnership(
  addr: Address,
  ctx: WalletVerificationContext,
  plBaseSet: ReadonlySet<string>,
  allowedStakeCreds: readonly Credential[],
  allowEnterprise: boolean,
): OwnershipClass {
  // 1. Explicit userAddresses exact match (payment + stake)
  if (ctx.userAddresses && ctx.userAddresses.some((u) => addressEquals(addr, u))) {
    return "user";
  }

  // 2. Trusted CIP-113 PLB user address: Script(plBase) + Inline(userCred | allowedStakeCred)
  if (
    addr.paymentCredential.type === "Script" &&
    plBaseSet.has(addr.paymentCredential.hash.toLowerCase())
  ) {
    if (
      addr.stakeCredential !== null &&
      (ctx.userCredentials.some((c) => credEquals(addr.stakeCredential!.credential, c)) ||
        allowedStakeCreds.some((c) => credEquals(addr.stakeCredential!.credential, c)))
    ) {
      return "user";
    }
    return "other";
  }

  // 3. Direct user payment credential — enforce stake-credential hijack guard [H-4]!
  if (ctx.userCredentials.some((c) => credEquals(addr.paymentCredential, c))) {
    if (addr.stakeCredential === null) {
      return allowEnterprise ? "user" : "hijacked";
    }
    if (allowedStakeCreds.some((c) => credEquals(addr.stakeCredential!.credential, c))) {
      return "user";
    }
    return "hijacked";
  }

  return "other";
}

function certMatches(decoded: DecodedCertificate, allowed: PlannedCertificate): boolean {
  if (decoded.kind === "Other") return false;
  if (decoded.kind !== allowed.kind) return false;
  if (!credEquals(decoded.credential, allowed.credential)) return false;
  if (decoded.kind === "DelegatePool" && allowed.kind === "DelegatePool") {
    return decoded.poolId.toLowerCase() === allowed.poolId.toLowerCase();
  }
  if (decoded.kind === "DelegateVote" && allowed.kind === "DelegateVote") {
    return decoded.drep.toLowerCase() === allowed.drep.toLowerCase();
  }
  return true;
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

async function verifyEd25519WebCrypto(
  vkey32: Uint8Array,
  signature64: Uint8Array,
  message32: Uint8Array,
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable for Ed25519 verification");
  }
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + vkey32.length);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(vkey32, ED25519_SPKI_PREFIX.length);
  const cryptoKey = await subtle.importKey("spki", toArrayBufferCopy(spki), { name: "Ed25519" }, false, [
    "verify",
  ]);
  return subtle.verify(
    { name: "Ed25519" },
    cryptoKey,
    toArrayBufferCopy(signature64),
    toArrayBufferCopy(message32),
  );
}

// ----------------------------------------------------------------------------
// 13-Point Normative Conway Pre-Signing Wallet-Effects Verifier
// ----------------------------------------------------------------------------

/**
 * Decodes `evaluated.txHex` Conway CBOR directly (strict canonical hardware-wallet rules)
 * and enforces all 13 normative Conway Pre-Signing Wallet-Effects invariants (CVS-ECOSYSTEM §5.3).
 * NEVER trusts `evaluated.plan` for security decisions!
 */
export function verifyWalletEffects(
  evaluated: EvaluatedTx,
  ctx: WalletVerificationContext,
): TransactionApproval {
  const checks: string[] = [];

  // 0. Parse canonical Conway CBOR & cross-check evaluated metadata
  if (!evaluated.txHex || evaluated.txHex.length === 0) {
    throw new Error("Conway verifier: missing evaluated.txHex CBOR payload");
  }
  const decoded = decodeConwayTransaction(hexToBytes(evaluated.txHex), { strictCanonical: true });
  if (!decoded.isValid) {
    throw new Error("Conway verifier: transaction has is_valid = false");
  }
  if (decoded.body.rawBodyHex !== evaluated.txBodyHex.toLowerCase()) {
    throw new Error("Conway verifier: evaluated.txBodyHex does not match decoded txHex body");
  }
  if (decoded.body.txBodyHash !== evaluated.txBodyHash.toLowerCase()) {
    throw new Error("Conway verifier: evaluated.txBodyHash does not match Blake2b-256(body)");
  }

  if (decoded.witnessSet.bootstrapWitnessCount > 0) {
    throw new Error("Conway verifier: Byron bootstrap_witness (witness key 2) rejected");
  }

  // Build trusted UTxO resolution map (verify consistency across sortedInputs/resolvedCollateralInputs;
  // ctx.trustedUtxos explicitly augments/overrides adapter-provided UTxOs)
  const utxoMap = new Map<string, Utxo>();
  const registerAdapterUtxo = (u: Utxo) => {
    const k = outRefKey(u.ref);
    const existing = utxoMap.get(k);
    if (existing !== undefined && !utxoConsistent(existing, u)) {
      throw new Error(
        `Conway verifier: inconsistent UTxO metadata for ${k} across sortedInputs/resolvedCollateralInputs`,
      );
    }
    utxoMap.set(k, u);
  };
  for (const u of evaluated.sortedInputs) registerAdapterUtxo(u);
  for (const u of evaluated.resolvedCollateralInputs) registerAdapterUtxo(u);
  if (ctx.trustedUtxos) {
    for (const [k, u] of ctx.trustedUtxos.entries()) {
      utxoMap.set(k.toLowerCase(), u);
    }
  }

  const resolvedInputs: Utxo[] = [];
  for (const ref of decoded.body.inputs) {
    const k = outRefKey(ref);
    const u = utxoMap.get(k);
    if (!u) {
      throw new Error(`Conway verifier: unresolved transaction input ${k} in tx.body.inputs`);
    }
    validateResolvedUtxoValue(u, "input");
    resolvedInputs.push(u);
  }
  const resolvedCollateral: Utxo[] = [];
  for (const ref of decoded.body.collateralInputs) {
    const k = outRefKey(ref);
    const u = utxoMap.get(k);
    if (!u) {
      throw new Error(`Conway verifier: unresolved collateral input ${k} in tx.body.collateral_inputs`);
    }
    validateResolvedUtxoValue(u, "collateral input");
    resolvedCollateral.push(u);
  }

  const plBaseSet = new Set((ctx.cip113PlBaseHashes ?? []).map((h) => h.toLowerCase()));
  const allowedStakeCreds = ctx.allowedUserStakeCredentials ?? ctx.userCredentials;
  const allowEnterprise = ctx.allowEnterpriseUserAddresses ?? true;

  // 1. Conway Governance Ban (keys 19 & 20 MUST be empty, and zero rogue vote/propose redeemers)
  if (decoded.body.votingProceduresCount > 0 || decoded.body.proposalProceduresCount > 0) {
    throw new Error("Conway verifier: non-empty voting_procedures or proposal_procedures rejected");
  }
  for (const r of decoded.witnessSet.redeemers) {
    if (r.tag === "vote" || r.tag === "propose") {
      throw new Error(`Conway verifier: rogue governance redeemer (${r.tag}:${r.index}) rejected`);
    }
  }
  checks.push("governance_empty");

  // 2. Treasury Donation & Current Treasury Value Ban (keys 21 & 22 MUST be absent/zero)
  if (decoded.body.donationLovelace !== null && decoded.body.donationLovelace !== 0n) {
    throw new Error(
      `Conway verifier: non-zero treasury donation (${decoded.body.donationLovelace}) rejected`,
    );
  }
  if (decoded.body.currentTreasuryValue !== null) {
    throw new Error("Conway verifier: current_treasury_value (body key 21) rejected");
  }
  checks.push("donation_zero");

  // 3. Network ID Consistency across body.network_id, outputs, collateral_return, and withdrawals
  if (
    ctx.networkId !== undefined &&
    decoded.body.networkId !== null &&
    decoded.body.networkId !== ctx.networkId
  ) {
    throw new Error(
      `Conway verifier: tx.body.network_id (${decoded.body.networkId}) != expected networkId (${ctx.networkId})`,
    );
  }
  let expectedNetId: CardanoNetworkId | null = ctx.networkId ?? decoded.body.networkId;
  for (const out of decoded.body.outputs) {
    if (expectedNetId === null) expectedNetId = out.networkId;
    else if (out.networkId !== expectedNetId) {
      throw new Error(
        `Conway verifier: output networkId (${out.networkId}) != expected networkId (${expectedNetId})`,
      );
    }
  }
  if (decoded.body.collateralReturn !== null) {
    if (expectedNetId === null) expectedNetId = decoded.body.collateralReturn.networkId;
    else if (decoded.body.collateralReturn.networkId !== expectedNetId) {
      throw new Error(
        `Conway verifier: collateral_return networkId (${decoded.body.collateralReturn.networkId}) != expected networkId (${expectedNetId})`,
      );
    }
  }
  for (const wd of decoded.body.withdrawals) {
    if (expectedNetId === null) expectedNetId = wd.networkId;
    else if (wd.networkId !== expectedNetId) {
      throw new Error(
        `Conway verifier: withdrawal networkId (${wd.networkId}) != expected networkId (${expectedNetId})`,
      );
    }
  }
  checks.push("network_id_consistent");

  // 4. Fee & Validity Range Sanity
  if (decoded.body.feeLovelace <= 0n) {
    throw new Error(`Conway verifier: fee must be positive (got ${decoded.body.feeLovelace})`);
  }
  if (decoded.body.feeLovelace !== evaluated.feeLovelace) {
    throw new Error(
      `Conway verifier: evaluated.feeLovelace (${evaluated.feeLovelace}) != CBOR fee (${decoded.body.feeLovelace})`,
    );
  }
  const maxFee = ctx.maxFeeLovelace ?? DEFAULT_MAX_FEE_LOVELACE;
  if (decoded.body.feeLovelace > maxFee) {
    throw new Error(
      `Conway verifier: fee ${decoded.body.feeLovelace} exceeds maxFeeLovelace ${maxFee}`,
    );
  }
  const validFrom = decoded.body.validityIntervalStart;
  const validTo = decoded.body.ttl;
  if (validFrom !== null && validTo !== null) {
    if (validFrom >= validTo) {
      throw new Error(
        `Conway verifier: invalid validity range validFrom (${validFrom}) >= validTo (${validTo})`,
      );
    }
  }
  if (ctx.maxValidityWindowSlots !== undefined) {
    if (validFrom === null || validTo === null) {
      throw new Error(
        "Conway verifier: maxValidityWindowSlots requires both validity_interval_start (validFrom) and ttl (validTo)",
      );
    }
    if (validTo - validFrom > ctx.maxValidityWindowSlots) {
      throw new Error(
        `Conway verifier: validity window (${validTo - validFrom} slots) exceeds maxValidityWindowSlots (${ctx.maxValidityWindowSlots})`,
      );
    }
  }
  checks.push("fee_and_validity_sane");

  // 5. CIP-113 PLB User Ownership & Explicit Stake-Credential Hijack Ban [H-4]
  for (let i = 0; i < decoded.body.outputs.length; i++) {
    const out = decoded.body.outputs[i]!;
    const cls = classifyAddressOwnership(
      out.address,
      ctx,
      plBaseSet,
      allowedStakeCreds,
      allowEnterprise,
    );
    if (cls === "hijacked") {
      throw new Error(
        `Conway verifier: stake-credential hijacking detected on output[${i}] (user payment credential paired with unauthorized stake credential)`,
      );
    }
  }
  if (decoded.body.collateralReturn !== null) {
    const cls = classifyAddressOwnership(
      decoded.body.collateralReturn.address,
      ctx,
      plBaseSet,
      allowedStakeCreds,
      allowEnterprise,
    );
    if (cls === "hijacked") {
      throw new Error(
        "Conway verifier: stake-credential hijacking detected on collateral_return",
      );
    }
  }
  checks.push("user_ownership_and_no_stake_hijack");

  // 6. Unconditional VK-Only Pure-ADA Collateral Lower + Upper Bounds (even when totalCollateral === null!)
  if (
    resolvedCollateral.length === 0 &&
    (decoded.body.collateralReturn !== null || decoded.body.totalCollateral !== null)
  ) {
    throw new Error(
      "Conway verifier: collateral_return or total_collateral present with empty collateral_inputs",
    );
  }
  let collateralInSum = 0n;
  for (const col of resolvedCollateral) {
    if (col.address.paymentCredential.type !== "VerificationKey") {
      throw new Error("Conway verifier: collateral input must be VerificationKey-controlled (script collateral rejected)");
    }
    const cls = classifyAddressOwnership(
      col.address,
      ctx,
      plBaseSet,
      allowedStakeCreds,
      allowEnterprise,
    );
    if (cls !== "user") {
      throw new Error("Conway verifier: collateral input is not user-owned");
    }
    if (Object.keys(col.value.assets).length > 0) {
      throw new Error("Conway verifier: collateral input must be pure ADA (zero native assets)");
    }
    collateralInSum += col.value.lovelace;
  }
  if (decoded.body.collateralReturn !== null) {
    const colRet = decoded.body.collateralReturn;
    if (colRet.address.paymentCredential.type !== "VerificationKey") {
      throw new Error(
        "Conway verifier: collateral_return address must be VerificationKey-controlled (script/PLB collateral_return rejected)",
      );
    }
    if (colRet.datumHash !== null || colRet.inlineDatum !== null) {
      throw new Error(
        "Conway verifier: datumHash or inlineDatum forbidden on collateral_return",
      );
    }
    const cls = classifyAddressOwnership(
      colRet.address,
      ctx,
      plBaseSet,
      allowedStakeCreds,
      allowEnterprise,
    );
    if (cls !== "user") {
      throw new Error("Conway verifier: collateral_return address is not user-owned");
    }
    if (Object.keys(colRet.value.assets).length > 0) {
      throw new Error("Conway verifier: collateral_return must be pure ADA");
    }
    if (colRet.referenceScript !== null) {
      throw new Error("Conway verifier: reference script forbidden on collateral_return");
    }
  }
  if (resolvedCollateral.length > 0) {
    const retAda = decoded.body.collateralReturn?.value.lovelace ?? 0n;
    const effectiveCollateral = collateralInSum - retAda;
    if (effectiveCollateral < 0n) {
      throw new Error("Conway verifier: collateral_return exceeds sum(collateral_inputs)");
    }
    if (decoded.body.totalCollateral !== null && decoded.body.totalCollateral !== effectiveCollateral) {
      throw new Error(
        `Conway verifier: total_collateral (${decoded.body.totalCollateral}) != sum(collateral_inputs) - collateral_return (${effectiveCollateral})`,
      );
    }
    const minCol =
      (decoded.body.feeLovelace * BigInt(ctx.collateralPercentage ?? 150) + 99n) / 100n;
    if (effectiveCollateral < minCol) {
      throw new Error(
        `Conway verifier: effective collateral (${effectiveCollateral}) below protocol collateralPercentage minimum (${minCol})`,
      );
    }
    const defaultMaxCol =
      minCol * 2n > DEFAULT_MIN_MAX_COLLATERAL ? minCol * 2n : DEFAULT_MIN_MAX_COLLATERAL;
    const maxCol = ctx.maxCollateralLovelace ?? defaultMaxCol;
    if (effectiveCollateral > maxCol) {
      throw new Error(
        `Conway verifier: effective collateral (${effectiveCollateral}) exceeds maxCollateralLovelace (${maxCol})`,
      );
    }
  }
  checks.push("collateral_safe");

  // 7. Reference-Script Injection Ban / Expected-Hash Multiset Verification on Outputs
  if (
    ctx.expectedReferenceScriptHashes !== undefined &&
    ctx.allowReferenceScriptsOnOutputs !== true
  ) {
    throw new Error(
      "Conway verifier: expectedReferenceScriptHashes requires allowReferenceScriptsOnOutputs: true",
    );
  }
  if (!(ctx.allowReferenceScriptsOnOutputs ?? false)) {
    for (let i = 0; i < decoded.body.outputs.length; i++) {
      if (decoded.body.outputs[i]!.referenceScript !== null) {
        throw new Error(
          `Conway verifier: unauthorized reference script injected on output[${i}] (${decoded.body.outputs[i]!.referenceScript!.hash})`,
        );
      }
    }
  } else if (ctx.expectedReferenceScriptHashes !== undefined) {
    const actualHashes = decoded.body.outputs
      .map((o) => o.referenceScriptHash?.toLowerCase() ?? null)
      .filter((h): h is Hash28 => h !== null)
      .sort();
    const expectedHashes = ctx.expectedReferenceScriptHashes
      .map((h) => {
        const norm = h.toLowerCase();
        if (hexToBytes(norm).length !== 28) {
          throw new Error(
            `Conway verifier: invalid expectedReferenceScriptHashes entry length (expected 28 bytes): ${h}`,
          );
        }
        return norm;
      })
      .sort();
    if (actualHashes.length !== expectedHashes.length) {
      throw new Error(
        `Conway verifier: output reference script count mismatch (expected ${expectedHashes.length}, got ${actualHashes.length})`,
      );
    }
    for (let i = 0; i < expectedHashes.length; i++) {
      if (actualHashes[i] !== expectedHashes[i]) {
        throw new Error(
          `Conway verifier: output reference script hash mismatch (expected ${expectedHashes[i]}, got ${actualHashes[i]})`,
        );
      }
    }
  }
  checks.push("no_output_reference_scripts");

  // 8. Exact 1-to-1 Multiset Certificate Matching
  const allowedCerts = ctx.allowedCertificates ?? [];
  if (decoded.body.certificates.length !== allowedCerts.length) {
    throw new Error(
      `Conway verifier: certificate count mismatch (expected ${allowedCerts.length}, got ${decoded.body.certificates.length})`,
    );
  }
  const usedAllowed = new Array<boolean>(allowedCerts.length).fill(false);
  for (const cert of decoded.body.certificates) {
    if (cert.kind === "Other") {
      throw new Error(
        `Conway verifier: unexpected undeclared certificate (rawTag=${cert.rawTag})`,
      );
    }
    let matchedIdx = -1;
    for (let j = 0; j < allowedCerts.length; j++) {
      if (!usedAllowed[j] && certMatches(cert, allowedCerts[j]!)) {
        matchedIdx = j;
        break;
      }
    }
    if (matchedIdx < 0) {
      throw new Error(
        `Conway verifier: unexpected or duplicate certificate (${cert.kind}:${cert.credential.hash})`,
      );
    }
    usedAllowed[matchedIdx] = true;
  }
  checks.push("certificates_exact_multiset");

  // 9. Strict Exact tx.body.mint Verification
  const expectedMintNorm: Record<string, bigint> = {};
  for (const [k, qty] of Object.entries(ctx.expectedMint)) {
    if (qty !== 0n) expectedMintNorm[k.toLowerCase()] = qty;
  }
  const allMintKeys = new Set([
    ...Object.keys(decoded.body.mint),
    ...Object.keys(expectedMintNorm),
  ]);
  for (const k of allMintKeys) {
    const actual = decoded.body.mint[k] ?? 0n;
    const expected = expectedMintNorm[k] ?? 0n;
    if (actual !== expected) {
      throw new Error(
        `Conway verifier: mint mismatch for ${k} (expected ${expected}, got ${actual})`,
      );
    }
  }
  checks.push("mint_exact");

  // 10. Strict Required Signers Allowlist
  const allowedSignerSet = new Set(ctx.allowedSigners.map((s) => s.toLowerCase()));
  for (const signer of decoded.body.requiredSigners) {
    if (!allowedSignerSet.has(signer.toLowerCase())) {
      throw new Error(`Conway verifier: unauthorized required_signer ${signer}`);
    }
  }
  checks.push("signers_allowlisted");

  // 11. 3-Way Withdrawal Accounting (withdraw-zero scripts, RoleAuth scripts, authorized user key withdrawals)
  const withdrawZeroSet = new Set<string>();
  for (const h of ctx.allowedWithdrawZeroScripts ?? []) withdrawZeroSet.add(h.toLowerCase());
  for (const h of ctx.allowedWithdrawalScripts ?? []) withdrawZeroSet.add(h.toLowerCase());
  const roleAuthWithdrawSet = new Set(
    (ctx.allowedRoleAuthWithdrawScripts ?? []).map((h) => h.toLowerCase()),
  );
  const allowedUserKeyWdSet = new Set(
    (ctx.allowedUserKeyWithdrawals ?? []).map((h) => h.toLowerCase()),
  );
  let userWithdrawalTotal = 0n;

  for (const wd of decoded.body.withdrawals) {
    const h = wd.credential.hash.toLowerCase();
    if (wd.credential.type === "Script") {
      if (roleAuthWithdrawSet.has(h)) {
        // RoleAuth::WithdrawScript permits lovelace >= 0n.
        // If this script belongs to userCredentials ∪ allowedStakeCreds, deduct from userNetDeltas!
        if (
          ctx.userCredentials.some((c) => credEquals(wd.credential, c)) ||
          allowedStakeCreds.some((c) => credEquals(wd.credential, c))
        ) {
          userWithdrawalTotal += wd.lovelace;
        }
        continue;
      }
      if (withdrawZeroSet.has(h)) {
        if (wd.lovelace !== 0n) {
          throw new Error(
            `Conway verifier: withdraw-zero script ${wd.credential.hash} has non-zero withdrawal (${wd.lovelace})`,
          );
        }
        continue;
      }
      throw new Error(`Conway verifier: unauthorized withdrawal script ${wd.credential.hash}`);
    } else {
      if (!allowedUserKeyWdSet.has(h)) {
        throw new Error(
          `Conway verifier: unauthorized key reward withdrawal for ${wd.credential.hash}`,
        );
      }
      userWithdrawalTotal += wd.lovelace;
    }
  }
  checks.push("withdrawals_verified");

  // 12. Auxiliary Data Hash Binding, Script Ban & Label Allowlist
  if (decoded.body.auxiliaryDataHash === null && decoded.auxiliaryData !== null) {
    throw new Error("Conway verifier: unhashed auxiliary_data present without body.auxiliary_data_hash");
  }
  if (decoded.body.auxiliaryDataHash !== null && decoded.auxiliaryData === null) {
    throw new Error("Conway verifier: body.auxiliary_data_hash present but auxiliary_data payload is null");
  }
  if (decoded.auxiliaryData !== null) {
    if (decoded.body.auxiliaryDataHash !== decoded.auxiliaryData.computedAuxiliaryDataHash) {
      throw new Error(
        `Conway verifier: auxiliary_data_hash mismatch (body=${decoded.body.auxiliaryDataHash}, computed=${decoded.auxiliaryData.computedAuxiliaryDataHash})`,
      );
    }
    if (decoded.auxiliaryData.hasAuxiliaryScripts && !(ctx.allowAuxiliaryScripts ?? false)) {
      throw new Error("Conway verifier: unauthorized scripts embedded inside auxiliary_data");
    }
    const allowedLabels = new Set(ctx.allowedAuxiliaryLabels ?? []);
    if (
      !decoded.auxiliaryData.hasAuxiliaryScripts &&
      decoded.auxiliaryData.labels.length === 0 &&
      allowedLabels.size === 0
    ) {
      throw new Error(
        "Conway verifier: empty auxiliary_data present when allowedAuxiliaryLabels is empty",
      );
    }
    for (const label of decoded.auxiliaryData.labels) {
      if (!allowedLabels.has(label)) {
        throw new Error(`Conway verifier: undeclared auxiliary_data label ${label}`);
      }
    }
  }
  checks.push("auxiliary_data_verified");

  // 13. Canonical Input Ordering, 1-to-1 Script-Input <-> Spend-Redeemer Binding & batch_logic Entries Check
  for (let i = 1; i < decoded.body.inputs.length; i++) {
    if (compareOutRef(decoded.body.inputs[i - 1]!, decoded.body.inputs[i]!) >= 0) {
      throw new Error("Conway verifier: tx.body.inputs are not strictly canonically sorted by OutRef");
    }
  }
  const nativeScriptSet = new Set(
    decoded.witnessSet.nativeScriptHashes.map((h) => h.toLowerCase()),
  );
  for (const h of ctx.trustedReferenceNativeScriptHashes ?? []) {
    nativeScriptSet.add(h.toLowerCase());
  }
  const spendRedeemerIndices = new Set<number>();
  for (const r of decoded.witnessSet.redeemers) {
    if (r.tag !== "spend") continue;
    if (r.index < 0 || r.index >= resolvedInputs.length) {
      throw new Error(`Conway verifier: Spend redeemer index ${r.index} out of bounds`);
    }
    spendRedeemerIndices.add(r.index);
  }
  for (let i = 0; i < resolvedInputs.length; i++) {
    const inp = resolvedInputs[i]!;
    const isPlutusScriptInput =
      inp.address.paymentCredential.type === "Script" &&
      !nativeScriptSet.has(inp.address.paymentCredential.hash.toLowerCase());
    const hasSpendRedeemer = spendRedeemerIndices.has(i);
    if (isPlutusScriptInput && !hasSpendRedeemer) {
      throw new Error(
        `Conway verifier: Plutus script input[${i}] (${outRefKey(inp.ref)}) missing Spend redeemer`,
      );
    }
    if (!isPlutusScriptInput && hasSpendRedeemer) {
      throw new Error(
        `Conway verifier: Spend redeemer attached to non-Plutus input[${i}] (${outRefKey(inp.ref)})`,
      );
    }
  }
  checks.push("canonical_input_order_and_redeemers");

  // Optional 13b/13c/13d/13e: Redeemer defense-in-depth checks using exact Cardano Ledger `Ord RewardAccount`
  const sortedWithdrawals =
    ctx.batchLogicScriptHash !== undefined ||
    ctx.managedLogicScriptHash !== undefined ||
    ctx.valuationValidatorScriptHash !== undefined ||
    ctx.epochLogicScriptHash !== undefined
      ? [...decoded.body.withdrawals].sort(compareLedgerRewardAccount)
      : [];

  // Optional 13b: `batch_logic_redeemer.entries` strictly ascending OutRef, output disjointness & remainder RequestDatum checks
  if (ctx.batchLogicScriptHash !== undefined) {
    const targetHash = ctx.batchLogicScriptHash.toLowerCase();
    const wdIndex = sortedWithdrawals.findIndex(
      (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === targetHash,
    );
    if (wdIndex >= 0) {
      if (sortedWithdrawals[wdIndex]!.lovelace !== 0n) {
        throw new Error(
          `Conway verifier: batch_logic script ${targetHash} must be withdrawn at 0 lovelace (got ${sortedWithdrawals[wdIndex]!.lovelace})`,
        );
      }
      const wdRedeemer = decoded.witnessSet.redeemers.find(
        (r) => r.tag === "withdraw" && r.index === wdIndex,
      );
      if (!wdRedeemer) {
        throw new Error(
          `Conway verifier: missing Withdraw redeemer for batch_logic at index ${wdIndex}`,
        );
      }
      const batchRedeemer = decodeBatchLogicRedeemer(wdRedeemer.data);
      const inputKeySet = new Set(decoded.body.inputs.map(outRefKey));
      if (!inputKeySet.has(outRefKey(batchRedeemer.stateInputRef))) {
        throw new Error(
          `Conway verifier: batch_logic_redeemer.stateInputRef (${outRefKey(batchRedeemer.stateInputRef)}) is not in tx.body.inputs`,
        );
      }
      const usedOutputs = new Set<number>();
      if (
        batchRedeemer.stateOutput < 0 ||
        batchRedeemer.stateOutput >= decoded.body.outputs.length
      ) {
        throw new Error(
          `Conway verifier: batch_logic_redeemer.stateOutput (${batchRedeemer.stateOutput}) out of bounds`,
        );
      }
      usedOutputs.add(batchRedeemer.stateOutput);
      if (batchRedeemer.settlerRewardOutput !== null) {
        if (
          batchRedeemer.settlerRewardOutput < 0 ||
          batchRedeemer.settlerRewardOutput >= decoded.body.outputs.length
        ) {
          throw new Error(
            `Conway verifier: batch_logic_redeemer.settlerRewardOutput (${batchRedeemer.settlerRewardOutput}) out of bounds`,
          );
        }
        if (usedOutputs.has(batchRedeemer.settlerRewardOutput)) {
          throw new Error(
            `Conway verifier: batch_logic_redeemer.settlerRewardOutput (${batchRedeemer.settlerRewardOutput}) collides with stateOutput`,
          );
        }
        usedOutputs.add(batchRedeemer.settlerRewardOutput);
      }
      for (let i = 0; i < batchRedeemer.entries.length; i++) {
        const cur = batchRedeemer.entries[i]!;
        if (!inputKeySet.has(outRefKey(cur.requestRef))) {
          throw new Error(
            `Conway verifier: batch_logic_redeemer.entries[${i}].requestRef (${outRefKey(cur.requestRef)}) is not in tx.body.inputs`,
          );
        }
        if (i > 0 && compareOutRef(batchRedeemer.entries[i - 1]!.requestRef, cur.requestRef) >= 0) {
          throw new Error(
            "Conway verifier: batch_logic_redeemer.entries are not strictly sorted by requestRef OutRef",
          );
        }
        if (cur.outputIndex < 0 || cur.outputIndex >= decoded.body.outputs.length) {
          throw new Error(
            `Conway verifier: batch_logic_redeemer.entries[${i}].outputIndex (${cur.outputIndex}) out of bounds`,
          );
        }
        if (usedOutputs.has(cur.outputIndex)) {
          throw new Error(
            `Conway verifier: batch_logic_redeemer.entries[${i}].outputIndex (${cur.outputIndex}) collides with another batch output`,
          );
        }
        usedOutputs.add(cur.outputIndex);
      }
      const seenRemainderOutputs = new Set<number>();
      for (let i = 0; i < batchRedeemer.entries.length; i++) {
        const cur = batchRedeemer.entries[i]!;
        if (cur.remainderOutput !== null) {
          if (cur.remainderOutput < 0 || cur.remainderOutput >= decoded.body.outputs.length) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput (${cur.remainderOutput}) out of bounds`,
            );
          }
          if (seenRemainderOutputs.has(cur.remainderOutput)) {
            throw new Error(
              `Conway verifier: duplicate batch_logic_redeemer.entries[${i}].remainderOutput (${cur.remainderOutput})`,
            );
          }
          if (usedOutputs.has(cur.remainderOutput)) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput (${cur.remainderOutput}) collides with stateOutput, settlerRewardOutput, or an entry outputIndex`,
            );
          }
          seenRemainderOutputs.add(cur.remainderOutput);
          usedOutputs.add(cur.remainderOutput);

          const remOut = decoded.body.outputs[cur.remainderOutput]!;
          if (remOut.inlineDatum === null) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput (${cur.remainderOutput}) missing inline RequestDatum`,
            );
          }
          const remDatum = decodeRequestDatum(remOut.inlineDatum);
          if (!hexEq(remDatum.recovery.vaultId, batchRedeemer.vaultId)) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput vaultId mismatch`,
            );
          }
          if (remDatum.economicBody.kind !== "RedeemExactShares") {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput must have kind RedeemExactShares`,
            );
          }
          if (!remDatum.economicBody.allowPartialFill) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput must have allowPartialFill === true`,
            );
          }
          if (remDatum.economicBody.epochId === null) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput must have non-null epochId`,
            );
          }
          const reqUtxo = utxoMap.get(outRefKey(cur.requestRef))!;
          if (!credEquals(remOut.address.paymentCredential, reqUtxo.address.paymentCredential)) {
            throw new Error(
              `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput payment credential does not match request input`,
            );
          }
          if (reqUtxo.datum !== null) {
            const origDatum = decodeRequestDatum(reqUtxo.datum);
            if (
              !hexEq(remDatum.recovery.vaultId, origDatum.recovery.vaultId) ||
              !roleAuthEquals(remDatum.recovery.controller, origDatum.recovery.controller) ||
              !addressEquals(remDatum.recovery.refundAddress, origDatum.recovery.refundAddress) ||
              remDatum.recovery.deadlinePosixMs !== origDatum.recovery.deadlinePosixMs
            ) {
              throw new Error(
                `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput recovery fields do not match original request`,
              );
            }
            if (!addressEquals(remDatum.economicBody.receiver, origDatum.economicBody.receiver)) {
              throw new Error(
                `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput receiver does not match original request`,
              );
            }
            if (remDatum.economicBody.offered >= origDatum.economicBody.offered) {
              throw new Error(
                `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput offered (${remDatum.economicBody.offered}) must be strictly less than original (${origDatum.economicBody.offered})`,
              );
            }
            if (
              origDatum.economicBody.epochId !== null &&
              remDatum.economicBody.epochId <= origDatum.economicBody.epochId
            ) {
              throw new Error(
                `Conway verifier: batch_logic_redeemer.entries[${i}].remainderOutput epochId (${remDatum.economicBody.epochId}) must be strictly greater than original (${origDatum.economicBody.epochId})`,
              );
            }
          }
        }
      }
      checks.push("batch_logic_entries_ordered");
    }
  }

  // Fail-closed: allowedAdapterScriptHashes must not be silently ignored when managedLogicScriptHash is omitted
  if (ctx.allowedAdapterScriptHashes !== undefined && ctx.managedLogicScriptHash === undefined) {
    throw new Error(
      "Conway verifier: allowedAdapterScriptHashes requires managedLogicScriptHash to be set",
    );
  }

  // Optional 13c: `managed_logic_redeemer` defense-in-depth verification
  if (ctx.managedLogicScriptHash !== undefined) {
    const targetHash = ctx.managedLogicScriptHash.toLowerCase();
    const wdIndex = sortedWithdrawals.findIndex(
      (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === targetHash,
    );
    if (wdIndex >= 0) {
      if (sortedWithdrawals[wdIndex]!.lovelace !== 0n) {
        throw new Error(
          `Conway verifier: managed_logic script ${targetHash} must be withdrawn at 0 lovelace (got ${sortedWithdrawals[wdIndex]!.lovelace})`,
        );
      }
      const wdRedeemer = decoded.witnessSet.redeemers.find(
        (r) => r.tag === "withdraw" && r.index === wdIndex,
      );
      if (!wdRedeemer) {
        throw new Error(
          `Conway verifier: missing Withdraw redeemer for managed_logic at index ${wdIndex}`,
        );
      }
      const managedRedeemer = decodeManagedLogicRedeemer(wdRedeemer.data);
      if (
        managedRedeemer.magic.toLowerCase() !== CVS_MAGIC_HEX ||
        managedRedeemer.wireVersion !== CVS_WIRE_VERSION
      ) {
        throw new Error("Conway verifier: invalid CVS header on managed_logic_redeemer");
      }
      if (
        !decoded.body.inputs.some(
          (r) => outRefKey(r) === outRefKey(managedRedeemer.stateInputRef),
        )
      ) {
        throw new Error(
          `Conway verifier: managed_logic_redeemer.stateInputRef (${outRefKey(managedRedeemer.stateInputRef)}) is not in tx.body.inputs`,
        );
      }
      if (managedRedeemer.stateOutput < 0 || managedRedeemer.stateOutput >= decoded.body.outputs.length) {
        throw new Error(
          `Conway verifier: managed_logic_redeemer.stateOutput (${managedRedeemer.stateOutput}) out of bounds`,
        );
      }
      const allowedAdapterSet =
        ctx.allowedAdapterScriptHashes !== undefined
          ? new Set(ctx.allowedAdapterScriptHashes.map((h) => h.toLowerCase()))
          : null;
      const assertAdapterWithdrawnZero = (adapterHash: Hash28, label: string): void => {
        const norm = adapterHash.toLowerCase();
        if (allowedAdapterSet !== null && !allowedAdapterSet.has(norm)) {
          throw new Error(
            `Conway verifier: ${label} adapter ${norm} is not in allowedAdapterScriptHashes`,
          );
        }
        const adapterWdIdx = sortedWithdrawals.findIndex(
          (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === norm,
        );
        if (adapterWdIdx < 0 || sortedWithdrawals[adapterWdIdx]!.lovelace !== 0n) {
          throw new Error(
            `Conway verifier: ${label} adapter ${norm} must be withdrawn at 0 lovelace`,
          );
        }
        const adapterWdRedeemer = decoded.witnessSet.redeemers.find(
          (r) => r.tag === "withdraw" && r.index === adapterWdIdx,
        );
        if (!adapterWdRedeemer) {
          throw new Error(
            `Conway verifier: missing Withdraw redeemer for ${label} adapter ${norm} at index ${adapterWdIdx}`,
          );
        }
      };

      const act = managedRedeemer.action;
      switch (act.kind) {
        case "Allocate":
          assertAdapterWithdrawnZero(act.adapterHash, "Allocate");
          if (
            act.newSlot !== null &&
            act.newSlot.adapterHash.toLowerCase() !== act.adapterHash.toLowerCase()
          ) {
            throw new Error(
              `Conway verifier: Allocate.newSlot.adapterHash (${act.newSlot.adapterHash}) !== Allocate.adapterHash (${act.adapterHash})`,
            );
          }
          if (
            act.adapterOutput < 0 ||
            act.adapterOutput === managedRedeemer.stateOutput ||
            act.adapterOutput >= decoded.body.outputs.length
          ) {
            throw new Error(
              `Conway verifier: Allocate.adapterOutput (${act.adapterOutput}) collides with stateOutput (${managedRedeemer.stateOutput}) or exceeds outputs`,
            );
          }
          break;
        case "Unwind":
          assertAdapterWithdrawnZero(act.adapterHash, "Unwind");
          if (
            !(
              act.returnedAssets > 0n ||
              act.closedSlotId !== null ||
              act.newOrUpdatedSlot !== null
            )
          ) {
            throw new Error("Conway verifier: Unwind no-op rejected");
          }
          if (
            act.newOrUpdatedSlot !== null &&
            act.newOrUpdatedSlot.adapterHash.toLowerCase() !== act.adapterHash.toLowerCase()
          ) {
            throw new Error(
              `Conway verifier: Unwind.newOrUpdatedSlot.adapterHash (${act.newOrUpdatedSlot.adapterHash}) !== Unwind.adapterHash (${act.adapterHash})`,
            );
          }
          break;
        case "Harvest":
          assertAdapterWithdrawnZero(act.adapterHash, "Harvest");
          break;
        case "Rebalance":
          assertAdapterWithdrawnZero(act.adapterHash, "Rebalance");
          if (
            act.newSlot !== null &&
            act.newSlot.adapterHash.toLowerCase() !== act.adapterHash.toLowerCase()
          ) {
            assertAdapterWithdrawnZero(act.newSlot.adapterHash, "Rebalance.newSlot");
          }
          break;
        case "CheckpointNAV":
          if (act.feeClaim !== null) {
            if (
              act.feeClaim.feeOutput < 0 ||
              act.feeClaim.feeOutput === managedRedeemer.stateOutput ||
              act.feeClaim.feeOutput >= decoded.body.outputs.length
            ) {
              throw new Error(
                `Conway verifier: CheckpointNAV.feeClaim.feeOutput (${act.feeClaim.feeOutput}) collides with stateOutput (${managedRedeemer.stateOutput}) or out of bounds`,
              );
            }
          }
          if (ctx.valuationValidatorScriptHash !== undefined) {
            const valHash = ctx.valuationValidatorScriptHash.toLowerCase();
            const valWd = sortedWithdrawals.find(
              (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === valHash,
            );
            if (!valWd || valWd.lovelace !== 0n) {
              throw new Error(
                `Conway verifier: CheckpointNAV requires valuation_validator ${valHash} withdrawn at 0 lovelace`,
              );
            }
          }
          break;
      }
      checks.push("managed_logic_redeemer_verified");
    }
  }

  // Optional 13d: `ValuationEnvelope` defense-in-depth verification
  let decodedValuationEnv: ValuationEnvelope | null = null;
  if (ctx.valuationValidatorScriptHash !== undefined) {
    const targetHash = ctx.valuationValidatorScriptHash.toLowerCase();
    const wdIndex = sortedWithdrawals.findIndex(
      (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === targetHash,
    );
    if (wdIndex >= 0) {
      if (sortedWithdrawals[wdIndex]!.lovelace !== 0n) {
        throw new Error(
          `Conway verifier: valuation_validator script ${targetHash} must be withdrawn at 0 lovelace (got ${sortedWithdrawals[wdIndex]!.lovelace})`,
        );
      }
      const wdRedeemer = decoded.witnessSet.redeemers.find(
        (r) => r.tag === "withdraw" && r.index === wdIndex,
      );
      if (!wdRedeemer) {
        throw new Error(
          `Conway verifier: missing Withdraw redeemer for valuation_validator at index ${wdIndex}`,
        );
      }
      const env = decodeValuationEnvelope(wdRedeemer.data);
      if (
        env.magic.toLowerCase() !== CVS_MAGIC_HEX ||
        env.wireVersion !== CVS_WIRE_VERSION
      ) {
        throw new Error("Conway verifier: invalid CVS header on ValuationEnvelope");
      }
      if (env.claims.length < 1 || env.claims.length > MAX_VALUATION_CLAIMS) {
        throw new Error(
          `Conway verifier: ValuationEnvelope claims length (${env.claims.length}) must be 1..${MAX_VALUATION_CLAIMS}`,
        );
      }
      for (let i = 0; i < env.claims.length; i++) {
        const claim = env.claims[i]!;
        if (claim.kind === "AssetPrice") {
          if (claim.validity.validFrom >= claim.validity.validTo) {
            throw new Error(
              `Conway verifier: ValuationEnvelope.claims[${i}] requires validFrom < validTo`,
            );
          }
          const seenAssertions = new Set<string>();
          for (const a of claim.assertions) {
            const key = `${a.kind}:${priceAssertionFirstInput(a).toString()}`;
            if (seenAssertions.has(key)) {
              throw new Error(
                `Conway verifier: ValuationEnvelope.claims[${i}] contains duplicate PriceAssertion key ${key}`,
              );
            }
            seenAssertions.add(key);
          }
        } else if (claim.kind === "PortfolioNAV") {
          if (claim.validity.validFrom >= claim.validity.validTo) {
            throw new Error(
              `Conway verifier: ValuationEnvelope.claims[${i}] requires validFrom < validTo`,
            );
          }
          if (claim.netEquity !== claim.grossAssets - claim.totalLiabilities) {
            throw new Error(
              `Conway verifier: ValuationEnvelope.claims[${i}] netEquity !== grossAssets - totalLiabilities`,
            );
          }
          if (claim.basis.kind === "OnChainSnapshot") {
            const refKey = outRefKey(claim.basis.stateRef);
            const present =
              decoded.body.inputs.some((r) => outRefKey(r) === refKey) ||
              decoded.body.referenceInputs.some((r) => outRefKey(r) === refKey);
            if (!present) {
              throw new Error(
                `Conway verifier: ValuationEnvelope.claims[${i}] OnChainSnapshot stateRef (${refKey}) is not in tx.body.inputs or tx.body.referenceInputs`,
              );
            }
          }
        }
      }
      decodedValuationEnv = env;
      checks.push("valuation_envelope_verified");
    }
  }

  // Fail-closed: epochSharePolicyId must not be silently ignored when epochLogicScriptHash is omitted
  if (ctx.epochSharePolicyId !== undefined && ctx.epochLogicScriptHash === undefined) {
    throw new Error(
      "Conway verifier: epochSharePolicyId requires epochLogicScriptHash to be set",
    );
  }

  // Optional 13e: `EpochLogicRedeemer` defense-in-depth verification
  if (ctx.epochLogicScriptHash !== undefined) {
    const targetHash = ctx.epochLogicScriptHash.toLowerCase();
    const wdIndex = sortedWithdrawals.findIndex(
      (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === targetHash,
    );
    if (wdIndex >= 0) {
      if (sortedWithdrawals[wdIndex]!.lovelace !== 0n) {
        throw new Error(
          `Conway verifier: epoch_logic script ${targetHash} must be withdrawn at 0 lovelace (got ${sortedWithdrawals[wdIndex]!.lovelace})`,
        );
      }
      const wdRedeemer = decoded.witnessSet.redeemers.find(
        (r) => r.tag === "withdraw" && r.index === wdIndex,
      );
      if (!wdRedeemer) {
        throw new Error(
          `Conway verifier: missing Withdraw redeemer for epoch_logic at index ${wdIndex}`,
        );
      }
      const epochRedeemer = decodeEpochLogicRedeemer(wdRedeemer.data);
      if (
        epochRedeemer.magic.toLowerCase() !== CVS_MAGIC_HEX ||
        epochRedeemer.wireVersion !== CVS_WIRE_VERSION
      ) {
        throw new Error("Conway verifier: invalid CVS header on epoch_logic_redeemer");
      }
      const vaultPolicyNorm = epochRedeemer.vaultId.toLowerCase();
      const sharePolicyNorm = ctx.epochSharePolicyId?.toLowerCase();
      for (const [mintKey, qty] of Object.entries(decoded.body.mint)) {
        if (qty === 0n) continue;
        const dotIdx = mintKey.indexOf(".");
        const pol = (dotIdx >= 0 ? mintKey.slice(0, dotIdx) : mintKey).toLowerCase();
        const assetName = (dotIdx >= 0 ? mintKey.slice(dotIdx + 1) : "").toLowerCase();
        if (
          pol === vaultPolicyNorm ||
          (sharePolicyNorm !== undefined && pol === sharePolicyNorm) ||
          assetName.startsWith(CIP67_FT_PREFIX_HEX)
        ) {
          throw new Error(
            `Conway verifier: epoch_logic forbids vault/share minting (${mintKey}: ${qty})`,
          );
        }
      }
      if (
        !decoded.body.inputs.some(
          (r) => outRefKey(r) === outRefKey(epochRedeemer.stateInputRef),
        )
      ) {
        throw new Error(
          `Conway verifier: epoch_logic_redeemer.stateInputRef (${outRefKey(epochRedeemer.stateInputRef)}) is not in tx.body.inputs`,
        );
      }
      if (epochRedeemer.stateOutput < 0 || epochRedeemer.stateOutput >= decoded.body.outputs.length) {
        throw new Error(
          `Conway verifier: epoch_logic_redeemer.stateOutput (${epochRedeemer.stateOutput}) out of bounds`,
        );
      }
      const stateIn = utxoMap.get(outRefKey(epochRedeemer.stateInputRef))!;
      const stateOut = decoded.body.outputs[epochRedeemer.stateOutput]!;
      if (stateOut.inlineDatum === null) {
        throw new Error(
          `Conway verifier: epoch_logic stateOutput (${epochRedeemer.stateOutput}) missing inline StateDatum`,
        );
      }
      const outState = decodeStateDatum(stateOut.inlineDatum);
      const stateBeaconKey = `${vaultPolicyNorm}.${TOKEN_STATE_HEX}`;
      if (!hexEq(outState.vaultId, vaultPolicyNorm)) {
        throw new Error("Conway verifier: epoch_logic stateOutput vaultId mismatch");
      }
      if (outState.epoch === null) {
        throw new Error("Conway verifier: epoch_logic stateOutput must have non-null epoch state");
      }
      if (!addressEquals(stateOut.address, stateIn.address)) {
        throw new Error("Conway verifier: epoch_logic stateOutput address does not match stateInput");
      }
      if (assetQty(stateOut.value.assets, stateBeaconKey) !== 1n) {
        throw new Error("Conway verifier: epoch_logic stateOutput missing exact 1 STATE beacon");
      }
      const expectedPhase: EpochPhase =
        epochRedeemer.action.kind === "SealEpoch"
          ? "EpochSealed"
          : epochRedeemer.action.kind === "BeginRealizing"
            ? "EpochRealizing"
            : epochRedeemer.action.kind === "LockEpochReady"
              ? "EpochReady"
              : "EpochOpen";
      if (outState.epoch.phase !== expectedPhase) {
        throw new Error(
          `Conway verifier: epoch_logic stateOutput phase (${outState.epoch.phase}) does not match action ${epochRedeemer.action.kind} (expected ${expectedPhase})`,
        );
      }
      if (assetQty(stateIn.value.assets, stateBeaconKey) !== 1n) {
        throw new Error("Conway verifier: epoch_logic stateInput missing exact 1 STATE beacon");
      }
      if (stateIn.datum !== null) {
        const inState = decodeStateDatum(stateIn.datum);
        if (!hexEq(inState.vaultId, vaultPolicyNorm)) {
          throw new Error("Conway verifier: epoch_logic stateInput vaultId mismatch");
        }
        if (outState.sequence !== inState.sequence + 1n) {
          throw new Error(
            `Conway verifier: epoch_logic stateOutput sequence (${outState.sequence}) !== stateInput.sequence + 1 (${inState.sequence + 1n})`,
          );
        }
      }
      if (epochRedeemer.action.kind === "SealEpoch") {
        if (epochRedeemer.action.sealedDeposits + epochRedeemer.action.sealedRedemptions <= 0n) {
          throw new Error(
            "Conway verifier: SealEpoch requires sealedDeposits + sealedRedemptions > 0",
          );
        }
        if (decoded.body.validityIntervalStart === null || decoded.body.ttl === null) {
          throw new Error(
            "Conway verifier: SealEpoch requires finite validity window (validityIntervalStart and ttl)",
          );
        }
      } else if (epochRedeemer.action.kind === "LockEpochReady") {
        const { fillNum, fillDen } = epochRedeemer.action;
        if (fillDen <= 0n || fillNum < 1n || fillNum > fillDen) {
          throw new Error(
            `Conway verifier: LockEpochReady invalid fill ratio (${fillNum}/${fillDen})`,
          );
        }
        if (decoded.body.validityIntervalStart === null || decoded.body.ttl === null) {
          throw new Error(
            "Conway verifier: LockEpochReady requires finite validity window (validityIntervalStart and ttl)",
          );
        }
        if (outState.managed !== null && ctx.valuationValidatorScriptHash === undefined) {
          throw new Error(
            "Conway verifier: LockEpochReady on ManagedVault requires valuationValidatorScriptHash",
          );
        }
        if (ctx.valuationValidatorScriptHash !== undefined) {
          const valHash = ctx.valuationValidatorScriptHash.toLowerCase();
          const valWd = sortedWithdrawals.find(
            (w) => w.credential.type === "Script" && w.credential.hash.toLowerCase() === valHash,
          );
          if (!valWd || valWd.lovelace !== 0n || decodedValuationEnv === null) {
            throw new Error(
              `Conway verifier: LockEpochReady requires valuation_validator ${valHash} withdrawn at 0 lovelace`,
            );
          }
          const matchedNav = decodedValuationEnv.claims.filter(
            (c) => c.kind === "PortfolioNAV" && hexEq(c.vaultId, vaultPolicyNorm),
          );
          if (matchedNav.length === 0) {
            throw new Error(
              `Conway verifier: LockEpochReady ValuationEnvelope missing PortfolioNAV claim for vault ${vaultPolicyNorm}`,
            );
          }
          for (const claim of matchedNav) {
            if (claim.kind === "PortfolioNAV" && claim.basis.kind === "StrategyNonceExternal") {
              throw new Error(
                "Conway verifier: LockEpochReady forbids Mode 2 (StrategyNonceExternal) ValuationEnvelope claim",
              );
            }
          }
        }
      }
      checks.push("epoch_logic_redeemer_verified");
    }
  }

  // Compute exact deterministic user net balance deltas (deducting userWithdrawalTotal and
  // counting any input controlled by a user payment credential — both "user" and "hijacked"!)
  const userNetDeltas: Record<string, bigint> = { lovelace: -userWithdrawalTotal };
  for (const inp of resolvedInputs) {
    const cls = classifyAddressOwnership(
      inp.address,
      ctx,
      plBaseSet,
      allowedStakeCreds,
      allowEnterprise,
    );
    if (cls === "user" || cls === "hijacked") {
      userNetDeltas.lovelace = (userNetDeltas.lovelace ?? 0n) - inp.value.lovelace;
      for (const [k, qty] of Object.entries(inp.value.assets)) {
        const nk = k.toLowerCase();
        userNetDeltas[nk] = (userNetDeltas[nk] ?? 0n) - qty;
      }
    }
  }
  for (const out of decoded.body.outputs) {
    if (
      classifyAddressOwnership(out.address, ctx, plBaseSet, allowedStakeCreds, allowEnterprise) ===
      "user"
    ) {
      userNetDeltas.lovelace = (userNetDeltas.lovelace ?? 0n) + out.value.lovelace;
      for (const [k, qty] of Object.entries(out.value.assets)) {
        const nk = k.toLowerCase();
        userNetDeltas[nk] = (userNetDeltas[nk] ?? 0n) + qty;
      }
    }
  }
  for (const [k, v] of Object.entries(userNetDeltas)) {
    if (k !== "lovelace" && v === 0n) delete userNetDeltas[k];
  }
  checks.push("user_deltas_computed");

  // Derive full required verification key hash set for post-signing witness binding
  const requiredKeySet = new Set<Hash28>();
  for (const vkh of decoded.body.requiredSigners) requiredKeySet.add(vkh.toLowerCase());
  for (const inp of resolvedInputs) {
    if (inp.address.paymentCredential.type === "VerificationKey") {
      requiredKeySet.add(inp.address.paymentCredential.hash.toLowerCase());
    }
  }
  for (const col of resolvedCollateral) {
    if (col.address.paymentCredential.type === "VerificationKey") {
      requiredKeySet.add(col.address.paymentCredential.hash.toLowerCase());
    }
  }
  for (const wd of decoded.body.withdrawals) {
    if (wd.credential.type === "VerificationKey") {
      requiredKeySet.add(wd.credential.hash.toLowerCase());
    }
  }
  for (const cert of decoded.body.certificates) {
    if (
      (cert.kind === "UnregisterCredential" ||
        cert.kind === "DelegatePool" ||
        cert.kind === "DelegateVote" ||
        (cert.kind === "RegisterCredential" && cert.rawTag === 7)) &&
      cert.credential.type === "VerificationKey"
    ) {
      requiredKeySet.add(cert.credential.hash.toLowerCase());
    }
  }

  return {
    intent: evaluated.plan.intent,
    txBodyHex: decoded.body.rawBodyHex,
    txBodyHash: decoded.body.txBodyHash,
    auxiliaryDataHash: decoded.body.auxiliaryDataHash,
    witnessSetFingerprint: decoded.witnessSet.fingerprint,
    requiredKeyHashes: [...requiredKeySet].sort(),
    feeLovelace: decoded.body.feeLovelace,
    userNetDeltas,
    validityRange: { validFrom, validTo },
    verifiedChecks: checks,
  };
}

// ----------------------------------------------------------------------------
// Cryptographic Post-Signing Witness Binding Verifier (Async WebCrypto Ed25519)
// ----------------------------------------------------------------------------

/**
 * Post-signing cryptographic witness-binding guard (CVS-ECOSYSTEM §5.3):
 * 1. Decodes `signed.txHex` Conway CBOR directly
 * 2. Verifies exact transaction body byte equality (`rawBodyHex === approval.txBodyHex`), `txBodyHash`, and `isValid === true`
 * 3. Verifies exact auxiliary data hash binding
 * 4. Verifies witness set keys `1..7` immutability via `witnessSet.fingerprint`
 * 5. Cryptographically verifies every Ed25519 VKey witness over `txBodyHash` (WebCrypto Ed25519 or custom hook)
 * 6. Verifies `blake2b224(vkey)` covers every required key hash (or configured subset under `allowPartialSign`)
 */
export async function verifySignedWitnessBinding(
  approval: TransactionApproval,
  signed: SignedTx,
  options: WitnessBindingOptions = {},
): Promise<void> {
  if (signed.evaluated.txBodyHash.toLowerCase() !== approval.txBodyHash.toLowerCase()) {
    throw new Error("Witness binding failed: txBodyHash mutated between approval and signing!");
  }
  if (!signed.txHex || signed.txHex.length === 0) {
    throw new Error("Witness binding failed: missing signed.txHex CBOR payload");
  }

  const decoded = decodeConwayTransaction(hexToBytes(signed.txHex), { strictCanonical: false });

  if (decoded.body.rawBodyHex !== approval.txBodyHex) {
    throw new Error("Witness binding failed: txBody CBOR bytes mutated between approval and signing!");
  }
  if (decoded.body.txBodyHash !== approval.txBodyHash) {
    throw new Error("Witness binding failed: decoded txBodyHash mismatch!");
  }
  if (!decoded.isValid) {
    throw new Error("Witness binding failed: signed transaction has is_valid = false!");
  }

  // Auxiliary data immutability
  if (approval.auxiliaryDataHash === null) {
    if (decoded.body.auxiliaryDataHash !== null || decoded.auxiliaryData !== null) {
      throw new Error("Witness binding failed: auxiliary_data was injected during signing!");
    }
  } else {
    if (
      decoded.body.auxiliaryDataHash !== approval.auxiliaryDataHash ||
      decoded.auxiliaryData === null ||
      decoded.auxiliaryData.computedAuxiliaryDataHash !== approval.auxiliaryDataHash
    ) {
      throw new Error("Witness binding failed: auxiliary_data mutated during signing!");
    }
  }

  // Non-VKey witness set immutability (keys 1..7: scripts, redeemers, datums, ExUnits)
  if (decoded.witnessSet.fingerprint !== approval.witnessSetFingerprint) {
    throw new Error(
      "Witness binding failed: witness set keys 1..7 (scripts/redeemers/datums/ExUnits) mutated during signing!",
    );
  }

  // Cryptographically verify every Ed25519 VKey witness over txBodyHash
  const verifySig = options.verifyEd25519 ?? verifyEd25519WebCrypto;
  const msg32 = hexToBytes(approval.txBodyHash);
  const verifiedVkhs = new Set<Hash28>();

  for (const w of decoded.witnessSet.vkeyWitnesses) {
    if (w.vkeyHex.length !== 64 || w.signatureHex.length !== 128) {
      throw new Error("Witness binding failed: malformed Ed25519 VKey or signature length");
    }
    const vkey32 = hexToBytes(w.vkeyHex);
    const sig64 = hexToBytes(w.signatureHex);
    const ok = await verifySig(vkey32, sig64, msg32);
    if (!ok) {
      throw new Error(
        `Witness binding failed: invalid Ed25519 signature for vkey ${w.vkeyHex}`,
      );
    }
    verifiedVkhs.add(blake2b224Hex(vkey32));
  }

  // Required signer coverage check
  const allowPartial = options.allowPartialSign ?? false;
  if (allowPartial) {
    if (options.requiredSignerSubset !== undefined) {
      for (const reqVkh of options.requiredSignerSubset) {
        if (!verifiedVkhs.has(reqVkh.toLowerCase())) {
          throw new Error(
            `Witness binding failed: missing valid Ed25519 VKey witness for required signer ${reqVkh}`,
          );
        }
      }
    } else if (approval.requiredKeyHashes.length > 0) {
      const requiredSet = new Set(approval.requiredKeyHashes.map((h) => h.toLowerCase()));
      let matchedRequired = false;
      for (const vkh of verifiedVkhs) {
        if (requiredSet.has(vkh)) {
          matchedRequired = true;
          break;
        }
      }
      if (!matchedRequired) {
        throw new Error(
          "Witness binding failed: partial sign returned zero valid Ed25519 witnesses matching approval.requiredKeyHashes",
        );
      }
    }
  } else {
    const requiredSet = new Set(approval.requiredKeyHashes.map((h) => h.toLowerCase()));
    if (options.requiredSignerSubset !== undefined) {
      for (const reqVkh of options.requiredSignerSubset) {
        requiredSet.add(reqVkh.toLowerCase());
      }
    }
    for (const reqVkh of requiredSet) {
      if (!verifiedVkhs.has(reqVkh)) {
        throw new Error(
          `Witness binding failed: missing valid Ed25519 VKey witness for required signer ${reqVkh}`,
        );
      }
    }
  }
}
