// Real Plutus V3 UPLC Transaction Evaluator backed by the native `aiken tx simulate` CLI subprocess.
// Uses Node built-ins (`node:child_process`, `node:fs`, `node:os`, `node:path`) to evaluate
// Conway transactions and parse exact per-redeemer ExUnits and trace output.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blake2b224Hex,
  bytesToHex,
  compareOutRef,
  concatBytes,
  encodePlutusDataHex,
  hexToBytes,
  type Address,
  type Hash28,
  type Hash32,
  type HexString,
  type OutputReference,
  type PlutusData,
} from "@cvs/core";
import { hashPlutusScript } from "@cvs/schemas";
import {
  CARDANO_SLOT_CONFIGS,
  decodeConwayTransaction,
  encodeConwayTxInputsCbor,
  encodeConwayTxOutputsCbor,
  type CardanoNetworkId,
  type ConwayRedeemerTag,
  type ConwayTxOutputEncodeInput,
  type ReferenceScriptVersion,
  type SlotConfig,
  type Utxo,
  type Value,
} from "@cvs/tx";

export const MAINNET_MAX_TX_EX_MEM = 14_000_000n;
export const MAINNET_MAX_TX_EX_STEPS = 10_000_000_000n;
export const MAINNET_MAX_TX_BYTES = 16_384;

export interface RedeemerEvalResult {
  readonly tag: ConwayRedeemerTag;
  readonly index: number;
  readonly mem: bigint;
  readonly steps: bigint;
  readonly traces: readonly string[];
}

export interface UplcEvaluationRecord {
  readonly label: string;
  readonly txBodyHash: Hash32;
  readonly txBytes: number;
  readonly totalMem: bigint;
  readonly totalSteps: bigint;
  readonly redeemers: readonly RedeemerEvalResult[];
  readonly accepted: boolean;
  readonly error?: string;
  readonly stderr?: string;
}

export interface AikenEvaluateInput {
  readonly label?: string;
  readonly txHex: HexString;
  readonly networkId: CardanoNetworkId;
  /** All UTxOs referenced by `inputs`, `referenceInputs`, and `collateralInputs`. */
  readonly resolvedUtxos: readonly Utxo[];
  readonly slotConfig?: SlotConfig;
  readonly enforceMainnetLimits?: boolean;
  readonly maxMem?: bigint;
  readonly maxSteps?: bigint;
  readonly maxTxBytes?: number;
}

export interface AikenUplcEvaluatorOptions {
  readonly aikenBin?: string;
  /**
   * Slot configuration passed to `aiken tx simulate` for POSIX-to-slot validity conversion.
   * Defaults to `CARDANO_SLOT_CONFIGS.preprod` for offline local simulation when omitted.
   */
  readonly slotConfig?: SlotConfig;
  readonly blueprintPath?: string;
  readonly scriptOverrides?: Readonly<Record<string, string>>;
  readonly enforceMainnetLimits?: boolean;
  readonly timeoutMs?: number;
}

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;
const EVALUATING_REGEX = /Evaluating\s+([A-Za-z]+)\[(\d+)\]/g;
const HEX28_REGEX = /^[0-9a-fA-F]{56}$/;
const SIGNED_INT_REGEX = /^-?\d+$/;
const UNSIGNED_INT_REGEX = /^\d+$/;

type JsonReviverWithContext = (
  key: string,
  value: unknown,
  context?: { readonly source?: string },
) => unknown;

function parseJsonWithBigIntReviver(raw: string): unknown {
  const reviver: JsonReviverWithContext = (_k, v, ctx) => {
    if (
      typeof v === "number" &&
      !Number.isSafeInteger(v) &&
      typeof ctx?.source === "string" &&
      SIGNED_INT_REGEX.test(ctx.source)
    ) {
      return BigInt(ctx.source);
    }
    return v;
  };
  return (JSON.parse as (text: string, reviver: JsonReviverWithContext) => unknown)(raw, reviver);
}

function parseStrictPositiveBigInt(val: unknown): bigint | null {
  if (typeof val === "bigint") {
    return val > 0n ? val : null;
  }
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val) || val <= 0) return null;
    return BigInt(val);
  }
  if (typeof val === "string") {
    if (!UNSIGNED_INT_REGEX.test(val)) return null;
    const b = BigInt(val);
    return b > 0n ? b : null;
  }
  return null;
}

function stripAnsi(s: string): string {
  return s.replace(ANSI_REGEX, "");
}

function normalizeAikenPurposeTag(raw: string): ConwayRedeemerTag {
  switch (raw.toLowerCase()) {
    case "spend":
      return "spend";
    case "mint":
      return "mint";
    case "cert":
    case "publish":
    case "certify":
      return "cert";
    case "withdraw":
    case "reward":
      return "withdraw";
    case "vote":
    case "voting":
      return "vote";
    case "propose":
    case "proposing":
      return "propose";
    default:
      throw new Error(`Unknown aiken tx simulate redeemer tag: ${raw}`);
  }
}

function outRefKey(ref: OutputReference): string {
  return `${ref.transactionId.toLowerCase()}#${ref.outputIndex}`;
}

function addressesEqualIgnoreCase(a: Address, b: Address): boolean {
  if (
    a.paymentCredential.type !== b.paymentCredential.type ||
    a.paymentCredential.hash.toLowerCase() !== b.paymentCredential.hash.toLowerCase()
  ) {
    return false;
  }
  if (a.stakeCredential === null && b.stakeCredential === null) return true;
  if (a.stakeCredential === null || b.stakeCredential === null) return false;
  return (
    a.stakeCredential.credential.type === b.stakeCredential.credential.type &&
    a.stakeCredential.credential.hash.toLowerCase() ===
      b.stakeCredential.credential.hash.toLowerCase()
  );
}

function valuesEqualNormalized(a: Value, b: Value): boolean {
  if (a.lovelace !== b.lovelace) return false;
  const aAssets = new Map<string, bigint>();
  for (const [k, q] of Object.entries(a.assets)) {
    if (q !== 0n) aAssets.set(k.toLowerCase(), (aAssets.get(k.toLowerCase()) ?? 0n) + q);
  }
  const bAssets = new Map<string, bigint>();
  for (const [k, q] of Object.entries(b.assets)) {
    if (q !== 0n) bAssets.set(k.toLowerCase(), (bAssets.get(k.toLowerCase()) ?? 0n) + q);
  }
  if (aAssets.size !== bAssets.size) return false;
  for (const [k, q] of aAssets.entries()) {
    if (bAssets.get(k) !== q) return false;
  }
  return true;
}

function datumsEqual(a: PlutusData | null, b: PlutusData | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return encodePlutusDataHex(a) === encodePlutusDataHex(b);
}

function hashReferenceScript(version: ReferenceScriptVersion, bytes: Uint8Array): Hash28 {
  if (version === 0) {
    return blake2b224Hex(concatBytes([new Uint8Array([0]), bytes]));
  }
  return hashPlutusScript(version, bytes);
}

function utxosStructurallyEqual(a: Utxo, b: Utxo): boolean {
  if (!addressesEqualIgnoreCase(a.address, b.address)) return false;
  if (!valuesEqualNormalized(a.value, b.value)) return false;
  if (!datumsEqual(a.datum, b.datum)) return false;
  if ((a.referenceScriptHash?.toLowerCase() ?? null) !== (b.referenceScriptHash?.toLowerCase() ?? null)) {
    return false;
  }
  if (a.referenceScriptHash !== null) {
    if ((a.referenceScriptVersion ?? 3) !== (b.referenceScriptVersion ?? 3)) {
      return false;
    }
  }
  if ((a.referenceScriptCbor?.toLowerCase() ?? null) !== (b.referenceScriptCbor?.toLowerCase() ?? null)) {
    return false;
  }
  return true;
}

function parseEvaluatedTagsFromStderr(
  stderr: string,
): readonly { readonly tag: ConwayRedeemerTag; readonly index: number }[] {
  const clean = stripAnsi(stderr);
  const out: { tag: ConwayRedeemerTag; index: number }[] = [];
  for (const m of clean.matchAll(EVALUATING_REGEX)) {
    const rawTag = m[1];
    const rawIdx = m[2];
    if (!rawTag || !rawIdx) continue;
    const index = Number(rawIdx);
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new Error(`Invalid aiken tx simulate redeemer index: ${rawIdx}`);
    }
    out.push({
      tag: normalizeAikenPurposeTag(rawTag),
      index,
    });
  }
  return out;
}

export class AikenUplcEvaluationError extends Error {
  readonly record: UplcEvaluationRecord;

  constructor(message: string, record: UplcEvaluationRecord) {
    super(message);
    this.name = "AikenUplcEvaluationError";
    this.record = record;
  }
}

/**
 * Real Plutus V3 Conway CEK-machine evaluator wrapping native `aiken tx simulate`.
 * Captures exact per-redeemer ExUnits (`mem`, `steps`), traces, and tx byte size
 * into `this.records` for test assertions and `contracts/BUDGETS.md` benchmarking.
 */
export class AikenUplcEvaluator {
  readonly aikenBin: string;
  /** Default slot configuration for offline simulation (`CARDANO_SLOT_CONFIGS.preprod` unless overridden). */
  readonly defaultSlotConfig: SlotConfig;
  readonly blueprintPath?: string;
  readonly scriptOverrides?: Readonly<Record<string, string>>;
  readonly defaultEnforceMainnetLimits: boolean;
  readonly timeoutMs: number;
  readonly records: UplcEvaluationRecord[] = [];

  constructor(options: AikenUplcEvaluatorOptions = {}) {
    this.aikenBin = options.aikenBin ?? "aiken";
    // Default to Preprod slot parameters for offline simulation when no network slotConfig is supplied.
    this.defaultSlotConfig = options.slotConfig ?? CARDANO_SLOT_CONFIGS.preprod;
    if (this.defaultSlotConfig.slotLengthMs <= 0n) {
      throw new Error(
        `AikenUplcEvaluator: slotConfig.slotLengthMs must be > 0, got ${this.defaultSlotConfig.slotLengthMs}`,
      );
    }
    if (options.scriptOverrides) {
      const normalizedOverrides: Record<string, string> = {};
      for (const [fromHash, toHash] of Object.entries(options.scriptOverrides)) {
        if (!HEX28_REGEX.test(fromHash) || !HEX28_REGEX.test(toHash)) {
          throw new Error(
            `AikenUplcEvaluator: invalid scriptOverride "${fromHash}:${toHash}" (expected 28-byte hex hashes)`,
          );
        }
        normalizedOverrides[fromHash.toLowerCase()] = toHash.toLowerCase();
      }
      this.scriptOverrides = normalizedOverrides;
    }
    this.blueprintPath = options.blueprintPath;
    this.defaultEnforceMainnetLimits = options.enforceMainnetLimits ?? true;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  clearRecords(): void {
    this.records.length = 0;
  }

  private failEvaluation(
    label: string,
    txBodyHash: Hash32,
    txBytes: number,
    message: string,
    extra: Partial<Pick<UplcEvaluationRecord, "totalMem" | "totalSteps" | "redeemers" | "stderr">> = {},
  ): never {
    const failedRecord: UplcEvaluationRecord = {
      label,
      txBodyHash,
      txBytes,
      totalMem: extra.totalMem ?? 0n,
      totalSteps: extra.totalSteps ?? 0n,
      redeemers: extra.redeemers ?? [],
      accepted: false,
      error: message,
      ...(extra.stderr !== undefined ? { stderr: extra.stderr } : {}),
    };
    this.records.push(failedRecord);
    throw new AikenUplcEvaluationError(message, failedRecord);
  }

  evaluate(input: AikenEvaluateInput): UplcEvaluationRecord {
    const label = input.label ?? "unnamed-tx";
    const txBytesArr = hexToBytes(input.txHex);
    const txBytes = txBytesArr.length;
    const decoded = decodeConwayTransaction(txBytesArr, { strictCanonical: false });
    const txBodyHash = decoded.body.txBodyHash;
    const slotConfig = input.slotConfig ?? this.defaultSlotConfig;

    if (slotConfig.slotLengthMs <= 0n) {
      this.failEvaluation(
        label,
        txBodyHash,
        txBytes,
        `Invalid slotConfig.slotLengthMs (${slotConfig.slotLengthMs}) for [${label}]: must be > 0`,
      );
    }

    // Collect every resolved UTxO, rejecting conflicting duplicate OutputReferences and
    // validating reference-script CBOR integrity fail-closed.
    const utxoByKey = new Map<string, Utxo>();
    for (const u of input.resolvedUtxos) {
      const key = outRefKey(u.ref);
      const existing = utxoByKey.get(key);
      if (existing && !utxosStructurallyEqual(existing, u)) {
        this.failEvaluation(
          label,
          txBodyHash,
          txBytes,
          `Conflicting duplicate resolved UTxO for ${key} in [${label}]`,
        );
      }
      if (u.referenceScriptHash !== null && !u.referenceScriptCbor) {
        this.failEvaluation(
          label,
          txBodyHash,
          txBytes,
          `Resolved UTxO ${key} declares referenceScriptHash ${u.referenceScriptHash} without referenceScriptCbor in [${label}]`,
        );
      }
      if (u.referenceScriptHash === null && u.referenceScriptCbor) {
        this.failEvaluation(
          label,
          txBodyHash,
          txBytes,
          `Resolved UTxO ${key} supplies referenceScriptCbor without referenceScriptHash in [${label}]`,
        );
      }
      if (u.referenceScriptHash === null && u.referenceScriptVersion !== undefined) {
        this.failEvaluation(
          label,
          txBodyHash,
          txBytes,
          `Resolved UTxO ${key} supplies referenceScriptVersion without referenceScriptHash in [${label}]`,
        );
      }
      if (u.referenceScriptHash !== null && u.referenceScriptCbor) {
        const version: ReferenceScriptVersion = u.referenceScriptVersion ?? 3;
        if (version !== 0 && version !== 1 && version !== 2 && version !== 3) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `Unsupported referenceScriptVersion ${String(version)} on UTxO ${key} in [${label}]`,
          );
        }
        let computedHash: string;
        try {
          computedHash = hashReferenceScript(version, hexToBytes(u.referenceScriptCbor));
        } catch (err) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `Invalid referenceScriptCbor on UTxO ${key} in [${label}]: ${String(err)}`,
          );
        }
        if (computedHash !== u.referenceScriptHash.toLowerCase()) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `Reference script hash mismatch on UTxO ${key} in [${label}]: declared ${u.referenceScriptHash.toLowerCase()}, computed ${computedHash}`,
          );
        }
      }
      utxoByKey.set(key, u);
    }

    const neededRefsMap = new Map<string, OutputReference>();
    for (const ref of [
      ...decoded.body.inputs,
      ...decoded.body.referenceInputs,
      ...decoded.body.collateralInputs,
    ]) {
      neededRefsMap.set(outRefKey(ref), ref);
    }
    const sortedRefs = [...neededRefsMap.values()].sort(compareOutRef);

    const resolvedOutputs: ConwayTxOutputEncodeInput[] = [];
    for (const ref of sortedRefs) {
      const key = outRefKey(ref);
      const u = utxoByKey.get(key);
      if (!u) {
        this.failEvaluation(
          label,
          txBodyHash,
          txBytes,
          `Missing resolved UTxO for referenced input ${key}`,
        );
      }
      resolvedOutputs.push({
        address: u.address,
        value: u.value,
        datum: u.datum,
        referenceScript: u.referenceScriptCbor
          ? { version: u.referenceScriptVersion ?? 3, bytes: hexToBytes(u.referenceScriptCbor) }
          : null,
      });
    }

    const inputsHex = bytesToHex(encodeConwayTxInputsCbor(sortedRefs));
    const outputsHex = bytesToHex(encodeConwayTxOutputsCbor(input.networkId, resolvedOutputs));

    const tempDir = mkdtempSync(join(tmpdir(), "cvs-aiken-sim-"));
    const txFile = join(tempDir, "tx.hex");
    const inputsFile = join(tempDir, "inputs.hex");
    const outputsFile = join(tempDir, "outputs.hex");

    try {
      writeFileSync(txFile, input.txHex.toLowerCase(), "utf8");
      writeFileSync(inputsFile, inputsHex, "utf8");
      writeFileSync(outputsFile, outputsHex, "utf8");

      const args: string[] = [
        "tx",
        "simulate",
        txFile,
        inputsFile,
        outputsFile,
        "--zero-time",
        slotConfig.zeroTimeMs.toString(),
        "--zero-slot",
        slotConfig.zeroSlot.toString(),
        "-s",
        slotConfig.slotLengthMs.toString(),
      ];

      if (this.blueprintPath) {
        args.push("--blueprint", this.blueprintPath);
      }
      if (this.scriptOverrides) {
        for (const [fromHash, toHash] of Object.entries(this.scriptOverrides)) {
          args.push("--script-override", `${fromHash}:${toHash}`);
        }
      }

      const res = spawnSync(this.aikenBin, args, {
        encoding: "utf8",
        timeout: this.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdout = res.stdout ?? "";
      const stderr = res.stderr ?? "";
      const cleanStderr = stripAnsi(stderr).trim();

      if (res.error || res.status !== 0) {
        const detail =
          cleanStderr ||
          stripAnsi(stdout).trim() ||
          res.error?.message ||
          `signal=${res.signal ?? "none"}`;
        const msg = `aiken tx simulate rejected [${label}] (exit=${res.status ?? "?"}):\n${detail}`;
        this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
      }

      let parsed: unknown;
      try {
        parsed = parseJsonWithBigIntReviver(stdout.trim());
      } catch (parseErr) {
        const msg = `Failed to parse aiken tx simulate JSON output for [${label}]: ${String(parseErr)}\nRaw stdout: ${stdout}`;
        this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
      }

      if (!Array.isArray(parsed)) {
        const msg = `Unexpected non-array aiken tx simulate output for [${label}]: ${stdout}`;
        this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
      }

      const txRedeemers = [...decoded.witnessSet.redeemers].sort((a, b) =>
        a.tagNum !== b.tagNum ? a.tagNum - b.tagNum : a.index - b.index,
      );

      if (parsed.length !== txRedeemers.length) {
        const msg =
          `aiken tx simulate returned ${parsed.length} redeemer budgets for [${label}], ` +
          `but transaction contains ${txRedeemers.length} redeemers`;
        this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
      }

      let stderrTags: readonly { readonly tag: ConwayRedeemerTag; readonly index: number }[];
      try {
        stderrTags = parseEvaluatedTagsFromStderr(stderr);
      } catch (tagErr) {
        const msg = `Failed to parse aiken tx simulate evaluated tags for [${label}]: ${String(tagErr)}`;
        this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
      }

      if (txRedeemers.length > 0) {
        if (stderrTags.length !== txRedeemers.length) {
          const msg =
            `aiken tx simulate stderr reported ${stderrTags.length} evaluated redeemers for [${label}], ` +
            `expected ${txRedeemers.length}`;
          this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
        }
        const seenStderrKeys = new Set<string>();
        for (const t of stderrTags) {
          const k = `${t.tag}:${t.index}`;
          if (seenStderrKeys.has(k)) {
            const msg = `aiken tx simulate stderr reported duplicate evaluated redeemer ${k} for [${label}]`;
            this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
          }
          seenStderrKeys.add(k);
        }
        const txKeys = new Set(txRedeemers.map((r) => `${r.tag}:${r.index}`));
        if (seenStderrKeys.size !== txKeys.size) {
          const msg = `aiken tx simulate evaluated redeemer set size mismatch for [${label}]`;
          this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
        }
        for (const k of txKeys) {
          if (!seenStderrKeys.has(k)) {
            const msg = `aiken tx simulate stderr missing expected evaluated redeemer ${k} for [${label}]`;
            this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
          }
        }
      } else if (stderrTags.length > 0) {
        const msg = `aiken tx simulate reported ${stderrTags.length} evaluated redeemers for [${label}] with 0 tx redeemers`;
        this.failEvaluation(label, txBodyHash, txBytes, msg, { stderr: cleanStderr });
      }

      let totalMem = 0n;
      let totalSteps = 0n;
      const redeemers: RedeemerEvalResult[] = [];
      for (let i = 0; i < parsed.length; i++) {
        const raw = parsed[i];
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `Malformed aiken tx simulate result at index ${i} for [${label}]: expected plain object`,
            { stderr: cleanStderr },
          );
        }
        const obj = raw as Record<string, unknown>;
        if (Object.hasOwn(obj, "error")) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `aiken tx simulate item[${i}] reported error for [${label}]: ${String(obj.error)}`,
            { stderr: cleanStderr },
          );
        }
        const mem = parseStrictPositiveBigInt(obj.mem);
        const steps = parseStrictPositiveBigInt(obj.cpu);
        if (mem === null || steps === null) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `Malformed/non-positive ExUnits at item[${i}] for [${label}]: mem=${String(obj.mem)}, cpu=${String(obj.cpu)}`,
            { stderr: cleanStderr },
          );
        }
        if (obj.traces !== undefined && !Array.isArray(obj.traces)) {
          this.failEvaluation(
            label,
            txBodyHash,
            txBytes,
            `Malformed traces field at item[${i}] for [${label}]: expected array`,
            { stderr: cleanStderr },
          );
        }
        const meta = stderrTags[i]!;
        totalMem += mem;
        totalSteps += steps;
        redeemers.push({
          tag: meta.tag,
          index: meta.index,
          mem,
          steps,
          traces: Array.isArray(obj.traces) ? obj.traces.map(String) : [],
        });
      }

      const enforceLimits = input.enforceMainnetLimits ?? this.defaultEnforceMainnetLimits;
      const maxMem = input.maxMem ?? MAINNET_MAX_TX_EX_MEM;
      const maxSteps = input.maxSteps ?? MAINNET_MAX_TX_EX_STEPS;
      const maxTxBytes = input.maxTxBytes ?? MAINNET_MAX_TX_BYTES;

      if (enforceLimits) {
        const violations: string[] = [];
        if (totalMem > maxMem) {
          violations.push(`totalMem ${totalMem} > mainnet limit ${maxMem}`);
        }
        if (totalSteps > maxSteps) {
          violations.push(`totalSteps ${totalSteps} > mainnet limit ${maxSteps}`);
        }
        if (txBytes > maxTxBytes) {
          violations.push(`txBytes ${txBytes} > mainnet limit ${maxTxBytes}`);
        }
        if (violations.length > 0) {
          const msg = `Mainnet budget exceeded for [${label}]: ${violations.join("; ")}`;
          this.failEvaluation(label, txBodyHash, txBytes, msg, {
            totalMem,
            totalSteps,
            redeemers,
            stderr: cleanStderr,
          });
        }
      }

      const record: UplcEvaluationRecord = {
        label,
        txBodyHash,
        txBytes,
        totalMem,
        totalSteps,
        redeemers,
        accepted: true,
      };
      this.records.push(record);
      return record;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
