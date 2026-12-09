// Unified Valuation v2 Preimage, Pull-Oracle Ed25519 Assembly/Verification & Mode-1 VoV Builders
// (CVS-MANAGED §4.5–§4.7, 1-to-1 with `oracle_preimage.ak`, `pull_oracle_valuation.ak`, `cvs_vault_pricer.ak`).
// STRICT: Zero Node globals, zero WASM — pure WebCrypto & Uint8Array.

import {
  CVS_MAGIC_HEX, CVS_WIRE_VERSION, MAX_VALUATION_CLAIMS, blake2b256, blake2b256Hex,
  bytesToHex, concatBytes, hexToBytes, pdBytes, pdConstr, pdInt, pdList, utf8ToBytes,
  validPosixMs, validSQty, validUQty,
  type Asset, type Hash28, type Hash32, type HexString, type PlutusData,
  type ValuationClaim, type ValuationEnvelope,
} from "@cvs/core";
import { assertHex28, assertHex32, expectConstr, expectInt, expectList } from "@cvs/schemas";

export type PortfolioNavClaim = Extract<ValuationClaim, { readonly kind: "PortfolioNAV" }>;
export type AssetPriceClaim = Extract<ValuationClaim, { readonly kind: "AssetPrice" }>;
export interface PullOracleSignerSig {
  readonly signerIndex: number;
  readonly signatureHex: HexString;
}
export interface PullOracleSigner {
  readonly signerIndex: number;
  readonly sign: (digest32: Uint8Array) => Promise<Uint8Array> | Uint8Array;
}

const NET_DOMAIN_PREFIX = utf8ToBytes("CVS/NET/v3\0"); // 11B
const MODE2_NAV_PREFIX = utf8ToBytes("CVS/NAV/EXT/v3\0"); // 15B
const MODE3_NAV_PREFIX = utf8ToBytes("CVS/NAV/EPOCH/v3\0"); // 17B
const ED25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b657004220420");
const ED25519_SPKI_PREFIX = hexToBytes("302a300506032b6570032100");
const MAX_U32 = 0xffffffffn;
const MAX_U64 = 0xffffffffffffffffn;

function beBytes(value: bigint, byteLen: number, max: bigint, label: string): Uint8Array {
  if (value < 0n || value > max) {
    throw new Error(`${label} out of range: ${value.toString()}`);
  }
  const out = new Uint8Array(byteLen);
  let cur = value;
  for (let i = byteLen - 1; i >= 0; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

const u32be = (v: bigint): Uint8Array => beBytes(v, 4, MAX_U32, "u32be");
const u64be = (v: bigint): Uint8Array => beBytes(v, 8, MAX_U64, "u64be");
const u128be = (v: bigint): Uint8Array => {
  if (!validUQty(v)) throw new Error(`u128be out of UQty range: ${v.toString()}`);
  return beBytes(v, 16, (1n << 128n) - 1n, "u128be");
};

function s128be(v: bigint): Uint8Array {
  if (!validSQty(v)) throw new Error(`s128be out of SQty range: ${v.toString()}`);
  const out = new Uint8Array(17);
  out[0] = v < 0n ? 0x01 : 0x00;
  out.set(u128be(v < 0n ? -v : v), 1);
  return out;
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

function validatePortfolioClaimCommon(claim: PortfolioNavClaim): void {
  assertHex28(claim.vaultId, "PortfolioNAV.vaultId");
  if (!validPosixMs(claim.validity.validFrom) || !validPosixMs(claim.validity.validTo)) {
    throw new Error("PortfolioNAV.validity timestamps out of posix_ms range");
  }
  if (claim.validity.validFrom >= claim.validity.validTo) {
    throw new Error("PortfolioNAV.validity requires validFrom < validTo");
  }
  if (!validUQty(claim.grossAssets) || !validUQty(claim.totalLiabilities) || !validSQty(claim.netEquity)) {
    throw new Error("PortfolioNAV numeric fields out of wire bounds");
  }
  if (claim.netEquity !== claim.grossAssets - claim.totalLiabilities) {
    throw new Error("PortfolioNAV.netEquity !== grossAssets - totalLiabilities");
  }
}

/** Compute `network_domain = Blake2b-256("CVS/NET/v3\0" || u32be(networkMagic))`. */
export function computeNetworkDomain(networkMagic: number | bigint): Hash32 {
  const magic = typeof networkMagic === "number"
    ? (() => {
        if (!Number.isSafeInteger(networkMagic) || networkMagic < 0 || networkMagic > 0xffffffff) {
          throw new Error(`Invalid uint32 networkMagic: ${networkMagic}`);
        }
        return BigInt(networkMagic);
      })()
    : networkMagic;
  if (magic < 0n || magic > MAX_U32) {
    throw new Error(`Invalid uint32 networkMagic: ${magic.toString()}`);
  }
  return blake2b256Hex(concatBytes([NET_DOMAIN_PREFIX, u32be(magic)]));
}

/** Binary asset encoding for Valuation v2 signing preimages (`CVS-MANAGED §4.6.A`). */
export function encodeAssetForPreimage(asset: Asset): Uint8Array {
  if (asset.kind === "Ada") return new Uint8Array([0x00]);
  const policyBytes = hexToBytes(assertHex28(asset.policy, "Asset.policy"));
  const nameBytes = hexToBytes(asset.name);
  if (nameBytes.length > 32) throw new Error(`Asset.name exceeds 32 bytes: ${nameBytes.length}`);
  return concatBytes([new Uint8Array([0x01]), policyBytes, new Uint8Array([nameBytes.length]), nameBytes]);
}

/** Canonical Mode 2 (`StrategyNonceExternal`) signing preimage (`CVS-MANAGED §4.6.A`). */
export function encodeMode2NavPreimage(networkDomain: Hash32, claim: PortfolioNavClaim): Uint8Array {
  if (claim.basis.kind !== "StrategyNonceExternal") {
    throw new Error(`Expected StrategyNonceExternal basis, got ${claim.basis.kind}`);
  }
  const domainBytes = hexToBytes(assertHex32(networkDomain, "networkDomain"));
  validatePortfolioClaimCommon(claim);
  return concatBytes([
    MODE2_NAV_PREFIX,
    domainBytes,
    hexToBytes(assertHex28(claim.vaultId, "claim.vaultId")),
    encodeAssetForPreimage(claim.denomAsset),
    u128be(claim.basis.strategyNonce),
    u64be(claim.validity.validFrom),
    u64be(claim.validity.validTo),
    u128be(claim.grossAssets),
    u128be(claim.totalLiabilities),
    s128be(claim.netEquity),
  ]);
}

export function hashMode2NavClaim(networkDomain: Hash32, claim: PortfolioNavClaim): Uint8Array {
  return blake2b256(encodeMode2NavPreimage(networkDomain, claim));
}

/** Canonical Mode 3 (`EpochAttested`) signing preimage (`CVS-MANAGED §4.7`). */
export function encodeMode3NavPreimage(networkDomain: Hash32, claim: PortfolioNavClaim): Uint8Array {
  if (claim.basis.kind !== "EpochAttested") {
    throw new Error(`Expected EpochAttested basis, got ${claim.basis.kind}`);
  }
  const domainBytes = hexToBytes(assertHex32(networkDomain, "networkDomain"));
  validatePortfolioClaimCommon(claim);
  return concatBytes([
    MODE3_NAV_PREFIX,
    domainBytes,
    hexToBytes(assertHex28(claim.vaultId, "claim.vaultId")),
    encodeAssetForPreimage(claim.denomAsset),
    u128be(claim.basis.epochId),
    u128be(claim.basis.sealedSeq),
    u128be(claim.basis.strategyNonce),
    u64be(claim.validity.validFrom),
    u64be(claim.validity.validTo),
    u128be(claim.grossAssets),
    u128be(claim.totalLiabilities),
    s128be(claim.netEquity),
  ]);
}

export function hashMode3NavClaim(networkDomain: Hash32, claim: PortfolioNavClaim): Uint8Array {
  return blake2b256(encodeMode3NavPreimage(networkDomain, claim));
}

function hashSignedNavClaim(networkDomain: Hash32, claim: PortfolioNavClaim): Uint8Array {
  if (claim.basis.kind === "StrategyNonceExternal") return hashMode2NavClaim(networkDomain, claim);
  if (claim.basis.kind === "EpochAttested") return hashMode3NavClaim(networkDomain, claim);
  throw new Error(`Pull-oracle signing requires Mode 2 or Mode 3 basis, got ${claim.basis.kind}`);
}

/** Encode `pull_oracle_valuation` evidence: strictly ascending `signerIndex`, 64-byte signatures. */
export function encodePullOracleEvidence(
  perClaimSigs: readonly (readonly PullOracleSignerSig[])[],
): PlutusData {
  return pdList(
    perClaimSigs.map((sigs, ci) => {
      let prev = -1;
      return pdList(
        sigs.map((s, si) => {
          if (!Number.isSafeInteger(s.signerIndex) || s.signerIndex < 0) {
            throw new Error(`PullOracle evidence[${ci}][${si}] invalid signerIndex=${s.signerIndex}`);
          }
          if (s.signerIndex <= prev) {
            throw new Error(`PullOracle evidence[${ci}] signerIndex not strictly ascending`);
          }
          prev = s.signerIndex;
          const sigBytes = hexToBytes(s.signatureHex);
          if (sigBytes.length !== 64) {
            throw new Error(`PullOracle evidence[${ci}][${si}] signature must be 64 bytes`);
          }
          return pdConstr(0, [pdInt(BigInt(s.signerIndex)), pdBytes(sigBytes)]);
        }),
      );
    }),
  );
}

/** Decode `pull_oracle_valuation` evidence, enforcing strictly ascending `signerIndex` and 64B sigs. */
export function decodePullOracleEvidence(pd: PlutusData): PullOracleSignerSig[][] {
  return expectList(pd).map((claimEntry, ci) => {
    let prev = -1;
    return expectList(claimEntry).map((item, si) => {
      const { fields } = expectConstr(item, 0, 2);
      const idxBig = expectInt(fields[0]!);
      if (idxBig < 0n || idxBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`PullOracle evidence[${ci}][${si}] signerIndex out of range`);
      }
      const signerIndex = Number(idxBig);
      if (signerIndex <= prev) {
        throw new Error(`PullOracle evidence[${ci}] signerIndex not strictly ascending`);
      }
      prev = signerIndex;
      const sigField = fields[1]!;
      if (sigField.kind !== "bytes" || sigField.value.length !== 64) {
        throw new Error(`PullOracle evidence[${ci}][${si}] expected 64-byte signature`);
      }
      return { signerIndex, signatureHex: bytesToHex(sigField.value) };
    });
  });
}

/** Sign a message via WebCrypto Ed25519 (accepts raw 32B seed or `CryptoKey`). */
export async function signEd25519Raw(
  message: Uint8Array,
  privateKey: Uint8Array | CryptoKey,
): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable for Ed25519 signing");
  let key: CryptoKey;
  if (privateKey instanceof Uint8Array) {
    if (privateKey.length !== 32) {
      throw new Error(`Expected 32-byte Ed25519 private key seed, got ${privateKey.length}`);
    }
    const pkcs8 = concatBytes([ED25519_PKCS8_PREFIX, privateKey]);
    key = await subtle.importKey("pkcs8", toArrayBufferCopy(pkcs8), { name: "Ed25519" }, false, ["sign"]);
  } else {
    key = privateKey;
  }
  return new Uint8Array(await subtle.sign({ name: "Ed25519" }, key, toArrayBufferCopy(message)));
}

/** Verify an Ed25519 signature via WebCrypto using a raw 32-byte public key. */
export async function verifyEd25519Raw(
  vkey32: Uint8Array,
  signature64: Uint8Array,
  message: Uint8Array,
): Promise<boolean> {
  if (vkey32.length !== 32 || signature64.length !== 64) return false;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable for Ed25519 verification");
  const spki = concatBytes([ED25519_SPKI_PREFIX, vkey32]);
  const key = await subtle.importKey("spki", toArrayBufferCopy(spki), { name: "Ed25519" }, false, ["verify"]);
  return subtle.verify({ name: "Ed25519" }, key, toArrayBufferCopy(signature64), toArrayBufferCopy(message));
}

/** Assemble a pull-oracle signed `ValuationEnvelope` across 1..16 Mode 2 / Mode 3 claims. */
export async function assembleSignedValuationEnvelope(params: {
  readonly networkDomain: Hash32;
  readonly claims: readonly PortfolioNavClaim[];
  readonly signers: readonly PullOracleSigner[];
}): Promise<ValuationEnvelope> {
  if (params.claims.length < 1 || params.claims.length > MAX_VALUATION_CLAIMS) {
    throw new Error(`ValuationEnvelope claims length must be 1..${MAX_VALUATION_CLAIMS}`);
  }
  if (params.signers.length < 1) {
    throw new Error("assembleSignedValuationEnvelope requires at least one signer");
  }
  assertHex32(params.networkDomain, "networkDomain");
  for (const s of params.signers) {
    if (!Number.isSafeInteger(s.signerIndex) || s.signerIndex < 0) {
      throw new Error(`Invalid signerIndex: ${s.signerIndex}`);
    }
  }
  const sortedSigners = [...params.signers].sort((a, b) => a.signerIndex - b.signerIndex);
  for (let i = 1; i < sortedSigners.length; i++) {
    if (sortedSigners[i]!.signerIndex === sortedSigners[i - 1]!.signerIndex) {
      throw new Error(`Duplicate signerIndex: ${sortedSigners[i]!.signerIndex}`);
    }
  }

  const perClaimSigs: PullOracleSignerSig[][] = [];
  for (const claim of params.claims) {
    const digest32 = hashSignedNavClaim(params.networkDomain, claim);
    const sigs: PullOracleSignerSig[] = [];
    for (const signer of sortedSigners) {
      const sig = await signer.sign(digest32);
      if (sig.length !== 64) throw new Error(`Signer ${signer.signerIndex} returned ${sig.length}B sig`);
      sigs.push({ signerIndex: signer.signerIndex, signatureHex: bytesToHex(sig) });
    }
    perClaimSigs.push(sigs);
  }
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    claims: [...params.claims],
    evidence: encodePullOracleEvidence(perClaimSigs),
  };
}

/** Verify a pull-oracle signed `ValuationEnvelope` against an M-of-N Ed25519 committee. */
export async function verifySignedValuationEnvelope(params: {
  readonly envelope: ValuationEnvelope;
  readonly networkDomain: Hash32;
  readonly committeePubKeys: readonly HexString[];
  readonly threshold: number;
  readonly verifyEd25519?: (
    vkey32: Uint8Array,
    signature64: Uint8Array,
    message32: Uint8Array,
  ) => Promise<boolean> | boolean;
}): Promise<void> {
  const { envelope, networkDomain, committeePubKeys, threshold } = params;
  if (envelope.magic.toLowerCase() !== CVS_MAGIC_HEX || envelope.wireVersion !== CVS_WIRE_VERSION) {
    throw new Error("ValuationEnvelope has invalid CVS magic or wireVersion");
  }
  if (envelope.claims.length < 1 || envelope.claims.length > MAX_VALUATION_CLAIMS) {
    throw new Error(`ValuationEnvelope claims length must be 1..${MAX_VALUATION_CLAIMS}`);
  }
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > committeePubKeys.length) {
    throw new Error(`Invalid committee threshold ${threshold} for ${committeePubKeys.length} pubkeys`);
  }
  assertHex32(networkDomain, "networkDomain");
  const seenKeys = new Set<string>();
  const committeeBytes = committeePubKeys.map((pk, i) => {
    const norm = assertHex32(pk, `committeePubKeys[${i}]`);
    if (seenKeys.has(norm)) {
      throw new Error(`Duplicate committeePubKeys entry at index ${i}: ${norm}`);
    }
    seenKeys.add(norm);
    return hexToBytes(norm);
  });
  const perClaimSigs = decodePullOracleEvidence(envelope.evidence);
  if (perClaimSigs.length !== envelope.claims.length) {
    throw new Error(`PullOracle evidence length (${perClaimSigs.length}) !== claims length (${envelope.claims.length})`);
  }

  const verifyFn = params.verifyEd25519 ?? verifyEd25519Raw;
  for (let i = 0; i < envelope.claims.length; i++) {
    const claim = envelope.claims[i]!;
    if (claim.kind !== "PortfolioNAV") throw new Error(`Claim[${i}] must be PortfolioNAV`);
    const digest32 = hashSignedNavClaim(networkDomain, claim);
    const sigs = perClaimSigs[i]!;
    if (sigs.length < threshold) {
      throw new Error(`Claim[${i}] has ${sigs.length} signatures, below threshold ${threshold}`);
    }
    for (const s of sigs) {
      if (s.signerIndex < 0 || s.signerIndex >= committeeBytes.length) {
        throw new Error(`Claim[${i}] signerIndex ${s.signerIndex} out of committee bounds`);
      }
      const ok = await verifyFn(committeeBytes[s.signerIndex]!, hexToBytes(s.signatureHex), digest32);
      if (!ok) throw new Error(`Claim[${i}] invalid Ed25519 signature for signerIndex=${s.signerIndex}`);
    }
  }
}

function validateAssetPriceClaim(claim: AssetPriceClaim, label: string): void {
  if (!validPosixMs(claim.validity.validFrom) || !validPosixMs(claim.validity.validTo)) {
    throw new Error(`${label} validity timestamps out of posix_ms range`);
  }
  if (claim.validity.validFrom >= claim.validity.validTo) {
    throw new Error(`${label} requires validFrom < validTo`);
  }
  if (claim.assertions.length < 1 || claim.assertions.length > 16) {
    throw new Error(`${label} assertions length must be 1..16`);
  }
  const seen = new Set<string>();
  for (let j = 0; j < claim.assertions.length; j++) {
    const a = claim.assertions[j]!;
    let firstIn: bigint;
    let secondOut: bigint;
    switch (a.kind) {
      case "ConvertToShares":
        firstIn = a.assetsIn;
        secondOut = a.sharesOut;
        break;
      case "ConvertToAssets":
        firstIn = a.sharesIn;
        secondOut = a.assetsOut;
        break;
      case "PreviewDeposit":
        firstIn = a.grossIn;
        secondOut = a.sharesOut;
        break;
      case "PreviewMint":
        firstIn = a.sharesOut;
        secondOut = a.grossIn;
        break;
      case "PreviewWithdraw":
        firstIn = a.netOut;
        secondOut = a.sharesIn;
        break;
      case "PreviewRedeem":
        firstIn = a.sharesIn;
        secondOut = a.netOut;
        break;
    }
    if (!validUQty(firstIn) || !validUQty(secondOut)) {
      throw new Error(`${label} assertion[${j}] quantities out of UQty range`);
    }
    const key = `${a.kind}:${firstIn.toString()}`;
    if (seen.has(key)) {
      throw new Error(`${label} duplicate assertion key ${key}`);
    }
    seen.add(key);
  }
}

/** Build a Mode 1 deterministic `AssetPrice` `ValuationEnvelope` with empty per-claim evidence lists. */
export function buildMode1AssetPriceEnvelope(claims: readonly AssetPriceClaim[]): ValuationEnvelope {
  if (claims.length < 1 || claims.length > MAX_VALUATION_CLAIMS) {
    throw new Error(`AssetPrice claims length must be 1..${MAX_VALUATION_CLAIMS}`);
  }
  for (let i = 0; i < claims.length; i++) {
    validateAssetPriceClaim(claims[i]!, `AssetPrice claim[${i}]`);
  }
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    claims: [...claims],
    evidence: pdList(claims.map(() => pdList([]))),
  };
}

/** Build a Mode 1 Vault-of-Vaults `ValuationEnvelope` with `evidence = List<List<Bytes28>>`. */
export function buildMode1VovValuationEnvelope(params: {
  readonly claims: readonly (AssetPriceClaim | PortfolioNavClaim)[];
  readonly childVaultIdsPerClaim: readonly (readonly Hash28[])[];
}): ValuationEnvelope {
  if (params.claims.length < 1 || params.claims.length > MAX_VALUATION_CLAIMS) {
    throw new Error(`VoV claims length must be 1..${MAX_VALUATION_CLAIMS}`);
  }
  if (params.childVaultIdsPerClaim.length !== params.claims.length) {
    throw new Error("childVaultIdsPerClaim length must match claims length");
  }
  const evidenceItems: PlutusData[] = [];
  for (let i = 0; i < params.claims.length; i++) {
    const claim = params.claims[i]!;
    const childIds = params.childVaultIdsPerClaim[i]!;
    if (claim.kind === "AssetPrice") {
      validateAssetPriceClaim(claim, `VoV AssetPrice claim[${i}]`);
      if (childIds.length !== 0) {
        throw new Error(`VoV AssetPrice claim[${i}] must have empty childVaultIds`);
      }
      evidenceItems.push(pdList([]));
    } else {
      validatePortfolioClaimCommon(claim);
      if (claim.basis.kind !== "OnChainSnapshot") {
        throw new Error(
          `VoV PortfolioNAV claim[${i}] requires OnChainSnapshot basis, got ${claim.basis.kind}`,
        );
      }
      if (claim.totalLiabilities !== 0n) {
        throw new Error(
          `VoV PortfolioNAV claim[${i}] requires totalLiabilities === 0n, got ${claim.totalLiabilities.toString()}`,
        );
      }
      if (claim.netEquity !== claim.grossAssets) {
        throw new Error(`VoV PortfolioNAV claim[${i}] requires netEquity === grossAssets`);
      }
      if (childIds.length > MAX_VALUATION_CLAIMS) {
        throw new Error(
          `VoV PortfolioNAV claim[${i}] childVaultIds length (${childIds.length}) exceeds max ${MAX_VALUATION_CLAIMS}`,
        );
      }
      const parentVaultNorm = assertHex28(claim.vaultId, `VoV claim[${i}].vaultId`);
      const seenChild = new Set<string>();
      const encodedIds: PlutusData[] = [];
      for (let j = 0; j < childIds.length; j++) {
        const cid = assertHex28(childIds[j]!, `childVaultIdsPerClaim[${i}][${j}]`);
        if (cid === parentVaultNorm) {
          throw new Error(
            `VoV PortfolioNAV claim[${i}] self-referencing childVaultId ${cid} rejected`,
          );
        }
        if (seenChild.has(cid)) {
          throw new Error(`VoV PortfolioNAV claim[${i}] duplicate childVaultId ${cid} rejected`);
        }
        seenChild.add(cid);
        encodedIds.push(pdBytes(hexToBytes(cid)));
      }
      evidenceItems.push(pdList(encodedIds));
    }
  }
  return {
    magic: CVS_MAGIC_HEX,
    wireVersion: CVS_WIRE_VERSION,
    claims: [...params.claims],
    evidence: pdList(evidenceItems),
  };
}
