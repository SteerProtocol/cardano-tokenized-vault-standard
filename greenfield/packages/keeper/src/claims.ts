// CVS-WIRE-3 O(N) Claim Delivery Worker (`ClaimDeliveryWorker`).
// Polls unclaimed claims across one or more vaults via `CvsClient.iterateOpenClaims`,
// batches up to `Math.min(maxClaimsPerTx, 32)` cross-vault claims (including paired CIP-113 `claim_escrow` UTxOs),
// builds via `buildDeliverClaimsTx`, verifies Conway CBOR + Ed25519 witness binding, and submits.
// STRICT: Zero Node globals, zero WASM, zero direct DB access.

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_CLAIMS_PER_TX,
  compareOutRef,
  validUQtyPos,
  type Asset,
  type Hash28,
} from "@cvs/core";
import { CvsClient, parseUQty, type ClaimDto } from "@cvs/client";
import { encodeClaimDatum } from "@cvs/schemas";
import {
  addAssetToValue,
  buildDeliverClaimsTx,
  hexEq,
  mkValue,
  shareAssetOf,
  verifySignedWitnessBinding,
  verifyWalletEffects,
  type ClaimDeliveryItem,
  type EvaluatedTx,
  type GlobalReferenceScripts,
  type TxAdapter,
  type WalletVerificationContext,
} from "@cvs/tx";
import type {
  KeeperActionResult,
  KeeperTelemetryHook,
  KeeperWalletConfig,
  VaultKeeperConfig,
} from "./types.ts";
import {
  assertKeeperWalletEconomics,
  assertValidKeeperWalletConfig,
  assetsEqual,
  buildClaimEscrowUtxo,
  collectAllowedSigners,
  dedupHashes,
  formatError,
  isBadInputsUtxoError,
  isTransientProviderError,
  materializeCip113AssetRefs,
  outRefKey,
  parseAddress,
  parseOutRef,
  parseValueMap,
  resolveCip113ForEscrow,
  safeNowMs,
} from "./utils.ts";

export interface ClaimDeliveryWorkerOptions {
  readonly client: CvsClient;
  readonly adapter: TxAdapter;
  readonly wallet: KeeperWalletConfig;
  readonly maxClaimsPerTx?: number;
  readonly nowMs?: () => bigint;
  readonly onEvent?: KeeperTelemetryHook;
}

export interface ClaimDeliveryRunOptions {
  readonly signal?: AbortSignal;
}

export interface ClaimDeliveryActionResult extends KeeperActionResult {
  readonly vaultId?: Hash28;
  readonly vaultIds?: readonly Hash28[];
}

interface PreparedClaimEntry {
  readonly vaultId: Hash28;
  readonly claimScriptHash: Hash28;
  readonly item: ClaimDeliveryItem;
  readonly withdrawZeroScripts: readonly Hash28[];
  readonly globalRefs?: GlobalReferenceScripts;
}

function mergeClaimGlobalRefs(
  entries: readonly PreparedClaimEntry[],
): GlobalReferenceScripts | undefined {
  let claimScript;
  for (const e of entries) {
    if (!e.globalRefs) continue;
    claimScript ??= e.globalRefs.claimScript;
  }
  if (!claimScript) {
    return undefined;
  }
  return { claimScript };
}

export class ClaimDeliveryWorker {
  private readonly client: CvsClient;
  private readonly adapter: TxAdapter;
  private readonly wallet: KeeperWalletConfig;
  private readonly maxClaimsPerTx: number;
  private readonly nowMs?: () => bigint;
  private readonly onEvent?: KeeperTelemetryHook;

  constructor(opts: ClaimDeliveryWorkerOptions) {
    assertValidKeeperWalletConfig(opts.wallet);
    this.client = opts.client;
    this.adapter = opts.adapter;
    this.wallet = opts.wallet;
    const maxClaims = opts.maxClaimsPerTx ?? MAX_CLAIMS_PER_TX;
    if (!Number.isSafeInteger(maxClaims) || maxClaims < 1) {
      throw new Error(`Invalid maxClaimsPerTx: ${String(maxClaims)}`);
    }
    this.maxClaimsPerTx = Math.min(maxClaims, MAX_CLAIMS_PER_TX);
    this.nowMs = opts.nowMs;
    this.onEvent = opts.onEvent;
  }

  private emit(ev: Parameters<KeeperTelemetryHook>[0]): void {
    this.onEvent?.(ev);
  }

  private prepareClaimEntry(
    vault: VaultKeeperConfig,
    claimScriptHash: Hash28,
    dto: ClaimDto,
    seenRefs: Set<string>,
  ): PreparedClaimEntry | null {
    if (dto.status !== "unclaimed") return null;
    if (!hexEq(dto.vaultId, vault.vaultId)) return null;

    let claimRef;
    let requestRef;
    let stateRef;
    let receiver;
    let economicQuantity: bigint;
    let carriedLovelace: bigint;
    try {
      claimRef = parseOutRef(dto.claimRef);
      requestRef = parseOutRef(dto.requestRef);
      stateRef = parseOutRef(dto.stateRef);
      receiver = parseAddress(dto.receiver);
      economicQuantity = parseUQty(dto.economicQuantity);
      carriedLovelace = parseUQty(dto.carriedLovelace);
    } catch {
      return null;
    }

    if (!validUQtyPos(economicQuantity)) return null;
    const claimKey = outRefKey(claimRef);
    if (seenRefs.has(claimKey)) return null;

    const asset: Asset =
      dto.assetPolicy === null
        ? { kind: "Ada" }
        : { kind: "NativeAsset", policy: dto.assetPolicy, name: dto.assetName ?? "" };

    // C10: Derive authoritative expectedPlBase from vault config terms
    const { terms } = vault.config;
    const shareAsset = shareAssetOf(vault.vaultId, terms.shareProfile);
    let expectedPlBase: Hash28 | null;
    if (assetsEqual(asset, terms.underlying)) {
      expectedPlBase = terms.underlyingCip113?.programmableLogicBase ?? null;
    } else if (assetsEqual(asset, shareAsset)) {
      expectedPlBase =
        terms.shareProfile.kind === "Cip113Programmable"
          ? terms.shareProfile.protocol.programmableLogicBase
          : null;
    } else {
      return null;
    }

    const withdrawZeroScripts: Hash28[] = [claimScriptHash];
    let pairedEscrowUtxo;
    let cip113Protocol;
    let cip113;

    if (expectedPlBase !== null) {
      const esc = dto.cip113EscrowUtxo;
      if (esc === null) return null;
      if (esc.status !== "unspent") return null;
      if (esc.role !== "claim_escrow") return null;
      if (!hexEq(esc.vaultId, vault.vaultId)) return null;
      if (!hexEq(esc.programmableLogicBase, expectedPlBase)) return null;
      if (!hexEq(esc.stakeScriptHash, claimScriptHash)) return null;
      if (esc.pairedRef === null || esc.pairedRef.toLowerCase() !== claimKey) return null;
      if (
        asset.kind !== "NativeAsset" ||
        !hexEq(esc.assetPolicy, asset.policy) ||
        !hexEq(esc.assetName, asset.name)
      ) {
        return null;
      }

      let escQty: bigint;
      try {
        escQty = parseUQty(esc.quantity);
      } catch {
        return null;
      }
      if (escQty < economicQuantity) return null;

      const resolved = resolveCip113ForEscrow(vault, esc.programmableLogicBase, esc.assetPolicy);
      if (!resolved) return null;

      try {
        pairedEscrowUtxo = buildClaimEscrowUtxo(esc, requestRef, claimRef.outputIndex);
      } catch {
        return null;
      }
      if (!hexEq(pairedEscrowUtxo.ref.transactionId, claimRef.transactionId)) return null;

      const escKey = outRefKey(pairedEscrowUtxo.ref);
      if (seenRefs.has(escKey) || escKey === claimKey) return null;

      cip113Protocol = resolved.protocol;
      cip113 = materializeCip113AssetRefs(resolved.assetCtx, vault.globalRefs);
      withdrawZeroScripts.push(resolved.protocol.programmableLogicGlobal);
      if (cip113?.transferValidator) {
        withdrawZeroScripts.push(cip113.transferValidator);
      }
      seenRefs.add(escKey);
    } else if (dto.cip113EscrowUtxo !== null) {
      return null;
    }

    seenRefs.add(claimKey);

    let claimValue =
      pairedEscrowUtxo !== undefined
        ? mkValue(carriedLovelace)
        : addAssetToValue(mkValue(carriedLovelace), asset, economicQuantity);
    if (dto.utxoValue !== undefined) {
      try {
        claimValue = parseValueMap(dto.utxoValue);
      } catch {
        // Fall back to datum-derived minimum value if DTO utxoValue is malformed
      }
    }

    const claimUtxo = {
      ref: claimRef,
      address: {
        paymentCredential: { type: "Script" as const, hash: claimScriptHash },
        stakeCredential: null,
      },
      value: claimValue,
      datum: encodeClaimDatum({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: vault.vaultId,
        requestRef,
        stateRef,
        asset,
        economicQuantity,
        receiver,
        carriedLovelace,
      }),
      referenceScriptHash: null,
    };

    const item: ClaimDeliveryItem = {
      claimUtxo,
      receiver,
      ...(pairedEscrowUtxo !== undefined ? { pairedEscrowUtxo } : {}),
      ...(cip113Protocol !== undefined ? { cip113Protocol } : {}),
      ...(cip113 !== undefined ? { cip113 } : {}),
    };

    return {
      vaultId: vault.vaultId,
      claimScriptHash,
      item,
      withdrawZeroScripts,
      globalRefs: vault.globalRefs,
    };
  }

  private async processClaimBatch(
    batch: readonly PreparedClaimEntry[],
    claimScriptHash: Hash28,
    vaults: readonly VaultKeeperConfig[],
    results: ClaimDeliveryActionResult[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (batch.length === 0 || signal?.aborted) return;
    const batchVaultIds = dedupHashes(batch.map((b) => b.vaultId));
    const singleVaultId = batchVaultIds.length === 1 ? batchVaultIds[0] : undefined;

    let evaluated: EvaluatedTx;
    try {
      const globalRefs = mergeClaimGlobalRefs(batch);
      const plan = buildDeliverClaimsTx({
        claimScriptHash,
        items: batch.map((b) => b.item),
        ...(globalRefs !== undefined ? { globalRefs } : {}),
      });
      evaluated = await this.adapter.buildAndEvaluate(plan);
    } catch (err) {
      if (signal?.aborted) return;
      // H15: Recursive binary-split bisection isolates poisoned claim UTxOs while delivering healthy ones.
      // 1B.2: Never bisect on transient provider/rate-limit/transport/funding errors.
      if (batch.length > 1 && !isTransientProviderError(err)) {
        const mid = Math.floor(batch.length / 2);
        await this.processClaimBatch(batch.slice(0, mid), claimScriptHash, vaults, results, signal);
        await this.processClaimBatch(batch.slice(mid), claimScriptHash, vaults, results, signal);
        return;
      }
      if (batch.length === 1 && isBadInputsUtxoError(err)) {
        results.push({
          kind: "skipped",
          ...(singleVaultId !== undefined ? { vaultId: singleVaultId } : {}),
          vaultIds: batchVaultIds,
          itemCount: 0,
          reason: "contention_retry",
        });
        return;
      }
      const msg = formatError(err);
      this.emit({
        type: "worker_error",
        worker: "claims",
        vaultId: batchVaultIds[0],
        error: msg,
        timestampMs: safeNowMs(this.nowMs ?? vaults[0]?.nowMs),
      });
      results.push({
        kind: "error",
        ...(singleVaultId !== undefined ? { vaultId: singleVaultId } : {}),
        vaultIds: batchVaultIds,
        itemCount: 0,
        error: msg,
      });
      return;
    }

    if (signal?.aborted) return;

    try {
      const allowedWithdrawZero = dedupHashes(batch.flatMap((b) => b.withdrawZeroScripts));

      const verifyCtx: WalletVerificationContext = {
        userCredentials: this.wallet.userCredentials,
        ...(this.wallet.allowedUserStakeCredentials !== undefined
          ? { allowedUserStakeCredentials: this.wallet.allowedUserStakeCredentials }
          : {}),
        ...(this.wallet.cip113PlBaseHashes !== undefined
          ? { cip113PlBaseHashes: this.wallet.cip113PlBaseHashes }
          : {}),
        allowedWithdrawZeroScripts: allowedWithdrawZero,
        expectedMint: {},
        allowedSigners: collectAllowedSigners(this.wallet),
        allowedCertificates: [],
        allowedAuxiliaryLabels: [],
        allowReferenceScriptsOnOutputs: false,
        networkId: this.wallet.networkId,
        ...(this.wallet.maxFeeLovelace !== undefined
          ? { maxFeeLovelace: this.wallet.maxFeeLovelace }
          : {}),
        ...(this.wallet.maxCollateralLovelace !== undefined
          ? { maxCollateralLovelace: this.wallet.maxCollateralLovelace }
          : {}),
      };

      const approval = verifyWalletEffects(evaluated, verifyCtx);
      // C7: Post-verification economic gate strictly BEFORE signTx!
      assertKeeperWalletEconomics(approval, {
        minLovelaceDelta: -approval.feeLovelace,
        label: "DeliverClaims",
      });

      if (signal?.aborted) return;
      const signed = await this.adapter.signTx(evaluated);
      await verifySignedWitnessBinding(approval, signed);
      const txHash = await this.adapter.submitTx(signed);

      this.emit({
        type: "claims_delivered",
        vaultIds: batchVaultIds,
        claimScriptHash,
        txHash,
        itemCount: batch.length,
        timestampMs: safeNowMs(this.nowMs ?? vaults[0]?.nowMs),
      });

      results.push({
        kind: "submitted",
        ...(singleVaultId !== undefined ? { vaultId: singleVaultId } : {}),
        vaultIds: batchVaultIds,
        txHash,
        itemCount: batch.length,
      });
    } catch (err) {
      if (signal?.aborted) return;
      if (batch.length === 1 && isBadInputsUtxoError(err)) {
        results.push({
          kind: "skipped",
          ...(singleVaultId !== undefined ? { vaultId: singleVaultId } : {}),
          vaultIds: batchVaultIds,
          itemCount: 0,
          reason: "contention_retry",
        });
        return;
      }
      const msg = formatError(err);
      this.emit({
        type: "worker_error",
        worker: "claims",
        vaultId: batchVaultIds[0],
        error: msg,
        timestampMs: safeNowMs(this.nowMs ?? vaults[0]?.nowMs),
      });
      results.push({
        kind: "error",
        ...(singleVaultId !== undefined ? { vaultId: singleVaultId } : {}),
        vaultIds: batchVaultIds,
        itemCount: 0,
        error: msg,
      });
    }
  }

  /**
   * Poll unclaimed claims across one or more vaults, group by `claimScriptHash`
   * (allowing cross-vault batching up to `Math.min(maxClaimsPerTx, 32)`), verify, sign, and submit.
   */
  async run(
    vaults: readonly VaultKeeperConfig[],
    opts: ClaimDeliveryRunOptions = {},
  ): Promise<readonly ClaimDeliveryActionResult[]> {
    const now = safeNowMs(this.nowMs ?? vaults[0]?.nowMs);
    const eligibleVaults = vaults.filter((v) => v.config.modules.claimScript !== null);
    if (eligibleVaults.length === 0) {
      this.emit({
        type: "claims_skipped",
        vaultIds: vaults.map((v) => v.vaultId),
        reason: "no_claim_script_configured",
        timestampMs: now,
      });
      return [{ kind: "skipped", itemCount: 0, reason: "no_claim_script_configured" }];
    }

    const byClaimScript = new Map<string, PreparedClaimEntry[]>();
    const seenRefs = new Set<string>();
    const results: ClaimDeliveryActionResult[] = [];
    const idleVaultIds: Hash28[] = [];
    const failedVaultIds = new Set<string>();

    for (const vault of eligibleVaults) {
      if (opts.signal?.aborted) break;
      const claimScriptHash = vault.config.modules.claimScript!;
      const groupKey = claimScriptHash.toLowerCase();
      let preparedForVault = 0;
      try {
        for await (const dto of this.client.iterateOpenClaims(vault.vaultId, {
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        })) {
          if (opts.signal?.aborted) break;
          const prepared = this.prepareClaimEntry(vault, claimScriptHash, dto, seenRefs);
          if (!prepared) continue;
          preparedForVault += 1;
          let list = byClaimScript.get(groupKey);
          if (!list) {
            list = [];
            byClaimScript.set(groupKey, list);
          }
          list.push(prepared);
        }
        if (preparedForVault === 0 && !opts.signal?.aborted) {
          idleVaultIds.push(vault.vaultId);
        }
      } catch (err) {
        if (opts.signal?.aborted) break;
        const msg = formatError(err);
        failedVaultIds.add(vault.vaultId.toLowerCase());
        this.emit({
          type: "worker_error",
          worker: "claims",
          vaultId: vault.vaultId,
          error: msg,
          timestampMs: now,
        });
        results.push({ kind: "error", vaultId: vault.vaultId, itemCount: 0, error: msg });
      }
    }

    if (byClaimScript.size === 0) {
      if (results.length > 0) {
        if (idleVaultIds.length > 0) {
          this.emit({
            type: "claims_skipped",
            vaultIds: idleVaultIds,
            reason: "no_unclaimed_claims",
            timestampMs: now,
          });
          for (const vid of idleVaultIds) {
            results.push({
              kind: "skipped",
              vaultId: vid,
              itemCount: 0,
              reason: "no_unclaimed_claims",
            });
          }
        }
        return results;
      }
      this.emit({
        type: "claims_skipped",
        vaultIds: eligibleVaults.map((v) => v.vaultId),
        reason: "no_unclaimed_claims",
        timestampMs: now,
      });
      return [
        {
          kind: "skipped",
          ...(eligibleVaults[0] !== undefined ? { vaultId: eligibleVaults[0].vaultId } : {}),
          itemCount: 0,
          reason: "no_unclaimed_claims",
        },
      ];
    }

    for (const entries of byClaimScript.values()) {
      if (opts.signal?.aborted) break;
      entries.sort((a, b) => compareOutRef(a.item.claimUtxo.ref, b.item.claimUtxo.ref));
      const claimScriptHash = entries[0]!.claimScriptHash;

      for (let offset = 0; offset < entries.length; offset += this.maxClaimsPerTx) {
        if (opts.signal?.aborted) break;
        const batch = entries.slice(offset, offset + this.maxClaimsPerTx);
        await this.processClaimBatch(batch, claimScriptHash, vaults, results, opts.signal);
      }
    }

    // M2: When errors occurred alongside healthy idle vaults, emit per-vault idle skips so
    // KeeperRunner never treats a partial-vault failure as a global claimsCircuit outage.
    if (
      !opts.signal?.aborted &&
      idleVaultIds.length > 0 &&
      (failedVaultIds.size > 0 || results.some((r) => r.kind === "error"))
    ) {
      for (const vid of idleVaultIds) {
        results.push({
          kind: "skipped",
          vaultId: vid,
          itemCount: 0,
          reason: "no_unclaimed_claims",
        });
      }
    }

    return results;
  }

  /** Convenience single-vault helper. */
  async runVault(
    vault: VaultKeeperConfig,
    opts: ClaimDeliveryRunOptions = {},
  ): Promise<KeeperActionResult> {
    const results = await this.run([vault], opts);
    if (results.length === 1) return results[0]!;
    const errorResult = results.find((r) => r.kind === "error");
    if (errorResult) return errorResult;
    const submitted = results.filter((r) => r.kind === "submitted");
    if (submitted.length > 0) {
      return {
        kind: "submitted",
        txHash: submitted[submitted.length - 1]!.txHash,
        itemCount: submitted.reduce((sum, r) => sum + r.itemCount, 0),
      };
    }
    return { kind: "skipped", itemCount: 0, reason: "no_unclaimed_claims" };
  }
}
