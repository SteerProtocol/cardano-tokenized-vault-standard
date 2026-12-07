// CIP-113 Programmable Token address validation, companion custody, escrow routing,
// and Plutus V3 redeemer/context helpers (CVS-ECOSYSTEM §4).
// Mirrors `lib/cvs/cip113.ak` and `lib/cvs/custody.ak` verbatim.
// STRICT: Zero Node globals, zero WASM.

import {
  CIP67_FT_PREFIX_HEX,
  CIP67_REF_PREFIX_HEX,
  pdConstr,
  pdInt,
  pdList,
  type Address,
  type Asset,
  type Cip113ProtocolRef,
  type Hash28,
  type HexString,
  type OutputReference,
  type PlutusData,
  type ShareTokenProfile,
} from "@cvs/core";

/**
 * Case-insensitive hex string equality (closes uppercase hex bypasses on script/policy hashes).
 */
export function hexEq(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function addressesEqual(a: Address, b: Address): boolean {
  if (
    a.paymentCredential.type !== b.paymentCredential.type ||
    !hexEq(a.paymentCredential.hash, b.paymentCredential.hash)
  ) {
    return false;
  }
  if (a.stakeCredential === null && b.stakeCredential === null) return true;
  if (a.stakeCredential === null || b.stakeCredential === null) return false;
  return (
    a.stakeCredential.type === b.stakeCredential.type &&
    a.stakeCredential.credential.type === b.stakeCredential.credential.type &&
    hexEq(a.stakeCredential.credential.hash, b.stakeCredential.credential.hash)
  );
}

/**
 * Mirrors `lib/cvs/cip113.ak::valid_plb_address`:
 * - paymentCredential == Script(plBase) (case-insensitive)
 * - stakeCredential == Inline(cred) (rejects unspendable Enterprise PLB!)
 * - cred != Script(forbiddenVaultId) (prevents aliasing vault's own companion custody_addr!)
 */
export function validPlbAddress(
  addr: Address,
  plBase: Hash28,
  forbiddenVaultId?: Hash28,
): boolean {
  if (addr.paymentCredential.type !== "Script" || !hexEq(addr.paymentCredential.hash, plBase)) {
    return false;
  }
  if (addr.stakeCredential === null || addr.stakeCredential.type !== "Inline") return false;
  if (forbiddenVaultId === undefined) return true;
  const sc = addr.stakeCredential.credential;
  return !(sc.type === "Script" && hexEq(sc.hash, forbiddenVaultId));
}

/**
 * Non-throwing check mirroring `lib/cvs/cip113.ak::valid_cip113_recipient` (lines 38-48):
 * - If `recipient.paymentCredential == Script(plBase)`: must satisfy `validPlbAddress`.
 * - Else: `recipient.paymentCredential` must not equal `Script(forbiddenVaultId)` (when supplied).
 */
export function validCip113Recipient(
  addr: Address,
  plBase: Hash28,
  forbiddenVaultId?: Hash28,
): boolean {
  if (addr.paymentCredential.type === "Script" && hexEq(addr.paymentCredential.hash, plBase)) {
    return validPlbAddress(addr, plBase, forbiddenVaultId);
  }
  if (forbiddenVaultId === undefined) return true;
  return !(
    addr.paymentCredential.type === "Script" &&
    hexEq(addr.paymentCredential.hash, forbiddenVaultId)
  );
}

export function resolveCip113RecipientAddress(
  recipient: Address,
  plBase: Hash28,
  forbiddenVaultId: Hash28,
): Address {
  const resolved: Address =
    recipient.paymentCredential.type === "Script" &&
    hexEq(recipient.paymentCredential.hash, plBase)
      ? recipient
      : {
          paymentCredential: { type: "Script", hash: plBase },
          stakeCredential: { type: "Inline", credential: recipient.paymentCredential },
        };
  if (!validPlbAddress(resolved, plBase, forbiddenVaultId)) {
    throw new Error("Invalid CIP-113 PLB recipient (Enterprise PLB or custody_addr alias rejected)");
  }
  return resolved;
}

export function resolveFeeOutputAddress(
  feeRecipient: Address,
  isClaimShares: boolean,
  underlyingCip113: Cip113ProtocolRef | null,
  shareProfile: ShareTokenProfile,
  vaultId: Hash28,
): Address {
  if (isClaimShares) {
    if (shareProfile.kind === "Cip113Programmable") {
      return resolveCip113RecipientAddress(
        feeRecipient,
        shareProfile.protocol.programmableLogicBase,
        vaultId,
      );
    }
    return feeRecipient;
  }
  if (underlyingCip113 !== null) {
    return resolveCip113RecipientAddress(
      feeRecipient,
      underlyingCip113.programmableLogicBase,
      vaultId,
    );
  }
  return feeRecipient;
}

export function companionCustodyAddress(plBase: Hash28, vaultId: Hash28): Address {
  return {
    paymentCredential: { type: "Script", hash: plBase },
    stakeCredential: { type: "Inline", credential: { type: "Script", hash: vaultId } },
  };
}

export function requestEscrowAddress(plBase: Hash28, requestGuardHash: Hash28): Address {
  return {
    paymentCredential: { type: "Script", hash: plBase },
    stakeCredential: { type: "Inline", credential: { type: "Script", hash: requestGuardHash } },
  };
}

export function claimEscrowAddress(plBase: Hash28, claimScriptHash: Hash28): Address {
  return {
    paymentCredential: { type: "Script", hash: plBase },
    stakeCredential: { type: "Inline", credential: { type: "Script", hash: claimScriptHash } },
  };
}

export function shareAssetOf(vaultId: Hash28, profile: ShareTokenProfile): Asset {
  const name: HexString = CIP67_FT_PREFIX_HEX + profile.label;
  return profile.kind === "Cip68Default"
    ? { kind: "NativeAsset", policy: vaultId, name }
    : { kind: "NativeAsset", policy: profile.sharePolicy, name };
}

export function refNftNameOf(profile: ShareTokenProfile): HexString {
  return CIP67_REF_PREFIX_HEX + profile.label;
}

// ----------------------------------------------------------------------------
// CIP-113 Plutus V3 Redeemer & Transaction Context Helpers
// ----------------------------------------------------------------------------

export type Cip113TokenProof =
  | { readonly kind: "TokenExists"; readonly nodeIdx: number }
  | { readonly kind: "TokenDoesNotExist"; readonly nodeIdx: number };

export function encodeCip113TokenProof(proof: Cip113TokenProof): PlutusData {
  if (!Number.isSafeInteger(proof.nodeIdx) || proof.nodeIdx < 0) {
    throw new Error(`Invalid Cip113TokenProof.nodeIdx: ${proof.nodeIdx}`);
  }
  return proof.kind === "TokenExists"
    ? pdConstr(0, [pdInt(proof.nodeIdx)])
    : pdConstr(1, [pdInt(proof.nodeIdx)]);
}

/** Canonical non-null Plutus V3 Spend redeemer for `programmable_logic_base` (`Constr 0 []`). */
export function plBaseSpendRedeemer(): PlutusData {
  return pdConstr(0, []);
}

/**
 * Canonical non-null Plutus V3 Withdraw redeemer for `programmable_logic_global`:
 * `TransferAct(proofs: List<TokenProof>)` = `Constr 0 [List<TokenProof>]`.
 */
export function plGlobalTransferRedeemer(proofs: readonly Cip113TokenProof[] = []): PlutusData {
  return pdConstr(0, [pdList(proofs.map(encodeCip113TokenProof))]);
}

/** Canonical non-null Plutus V3 Mint redeemer for CIP-113 programmable token issuance policy. */
export function cip113IssuanceRedeemer(custom?: PlutusData): PlutusData {
  return custom ?? pdConstr(0, []);
}

/** Canonical non-null Plutus V3 Withdraw redeemer for `cip113_issuance` (`cvs_substandard_issue_logic`). */
export function cip113IssuanceLogicRedeemer(): PlutusData {
  return pdConstr(0, []);
}

/** Canonical non-null Plutus V3 Withdraw redeemer for CIP-113 `transfer_logic_script`. */
export function transferValidatorRedeemer(custom?: PlutusData): PlutusData {
  return custom ?? pdConstr(0, []);
}

/**
 * Per-asset CIP-113 wiring metadata (reference scripts, registry/params UTxOs, transfer validator, proofs & custom redeemers).
 */
export interface Cip113AssetContext {
  readonly transferValidator?: Hash28;
  readonly registryNodeRef?: OutputReference;
  readonly protocolParamsRef?: OutputReference;
  readonly plBaseRef?: OutputReference;
  readonly plGlobalRef?: OutputReference;
  readonly transferValidatorRef?: OutputReference;
  readonly issuanceMintRef?: OutputReference;
  readonly issuanceLogicRef?: OutputReference;
  readonly tokenProofs?: readonly Cip113TokenProof[];
  readonly plGlobalRedeemer?: PlutusData;
  readonly transferValidatorRedeemer?: PlutusData;
  readonly issuanceMintRedeemer?: PlutusData;
  readonly issuanceLogicRedeemer?: PlutusData;
}

/**
 * Combined CIP-113 transaction context covering underlying programmable tokens, programmable share tokens,
 * and optional additional protocols (e.g. multi-vault `DeliverClaims` or standalone `RecoverRequestEscrow`).
 */
export interface Cip113TxContext {
  readonly underlying?: Cip113AssetContext;
  readonly share?: Cip113AssetContext;
  readonly extraProtocols?: readonly (Cip113AssetContext & {
    readonly protocol: Cip113ProtocolRef;
  })[];
}
