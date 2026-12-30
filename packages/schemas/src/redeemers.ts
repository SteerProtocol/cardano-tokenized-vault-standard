// Exact CVS-WIRE-3 PlutusData encoders/decoders for ALL Redeemers (wire.cddl §5.1–§5.10).
// Browser/Edge-safe: zero Node built-ins (`@cvs/schemas` UPLC helpers use `@lucid-evolution/uplc` WASM).

import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  MAX_BATCH_HARD_CAP,
  MAX_CLAIMS_PER_TX,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  type FeeClaimMode,
  type Hash28,
  type Hash32,
  type HealthState,
  type OutputReference,
  type PendingConfigUpdate,
  type PlutusData,
  type PositionSlot,
} from "@cvs/core";
import {
  assertBoundedList,
  assertCvsHeader,
  assertHex28,
  assertHex32,
  assertSetPause,
  assertUInt,
  assertUIntBigInt,
  assertUQty,
  assertUQtyPos,
  decodeBool,
  decodeFeeClaimMode,
  decodeHealthState,
  decodeOption,
  decodeOutputReference,
  decodePendingConfigUpdate,
  decodePositionSlot,
  encodeBool,
  encodeFeeClaimMode,
  encodeHealthState,
  encodeOption,
  encodeOutputReference,
  encodePendingConfigUpdate,
  encodePositionSlot,
  expectBytesHex,
  expectConstr,
  expectCvsHeader,
  expectInt,
  expectList,
  expectUInt,
} from "./datums.ts";

// §5.1 Guard & Request Withdraw Redeemers
export type GuardRedeemer =
  | { readonly kind: "DelegateToLogic"; readonly logicScript: Hash28 }
  | { readonly kind: "CancelRequest"; readonly refundOutput: number }
  | { readonly kind: "ExpiryRefund"; readonly refundOutput: number };

export function encodeGuardRedeemer(r: GuardRedeemer): PlutusData {
  switch (r.kind) {
    case "DelegateToLogic":
      return pdConstr(0, [pdBytes(assertHex28(r.logicScript, "GuardRedeemer.logicScript"))]);
    case "CancelRequest":
      return pdConstr(1, [pdInt(assertUInt(r.refundOutput, "GuardRedeemer.refundOutput"))]);
    case "ExpiryRefund":
      return pdConstr(2, [pdInt(assertUInt(r.refundOutput, "GuardRedeemer.refundOutput"))]);
  }
}

export function decodeGuardRedeemer(pd: PlutusData): GuardRedeemer {
  const { tag, fields } = expectConstr(pd, undefined, 1);
  if (tag === 0) return { kind: "DelegateToLogic", logicScript: expectBytesHex(fields[0]!, 28) };
  if (tag === 1) return { kind: "CancelRequest", refundOutput: expectUInt(fields[0]!) };
  if (tag === 2) return { kind: "ExpiryRefund", refundOutput: expectUInt(fields[0]!) };
  throw new Error(`Invalid GuardRedeemer tag=${tag}`);
}

export type RequestWithdrawRedeemer =
  | { readonly kind: "RecoveryConservation" }
  | { readonly kind: "SettlementConservation"; readonly batchLogic: Hash28 };

export function encodeRequestWithdrawRedeemer(r: RequestWithdrawRedeemer): PlutusData {
  if (r.kind === "RecoveryConservation") return pdConstr(0, []);
  return pdConstr(1, [pdBytes(assertHex28(r.batchLogic, "RequestWithdrawRedeemer.batchLogic"))]);
}

export function decodeRequestWithdrawRedeemer(pd: PlutusData): RequestWithdrawRedeemer {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 0) return { kind: "RecoveryConservation" };
  if (tag === 1 && fields.length === 1) {
    return { kind: "SettlementConservation", batchLogic: expectBytesHex(fields[0]!, 28) };
  }
  throw new Error(`Invalid RequestWithdrawRedeemer tag=${tag}`);
}

// §5.2 Vault Mint, Withdraw & Publish Redeemers
export type VaultMintRedeemer =
  | {
      readonly kind: "InitializeVaultMint";
      readonly configOutput: number;
      readonly stateOutput: number;
      readonly metadataOutput: number | null;
    }
  | { readonly kind: "DelegateSupplyUpdate"; readonly stateInputRef: OutputReference }
  | { readonly kind: "BurnTerminalBeacons"; readonly stateInputRef: OutputReference };

export function encodeVaultMintRedeemer(r: VaultMintRedeemer): PlutusData {
  switch (r.kind) {
    case "InitializeVaultMint":
      return pdConstr(0, [
        pdInt(assertUInt(r.configOutput, "VaultMintRedeemer.configOutput")),
        pdInt(assertUInt(r.stateOutput, "VaultMintRedeemer.stateOutput")),
        encodeOption(r.metadataOutput, (ix) =>
          pdInt(assertUInt(ix, "VaultMintRedeemer.metadataOutput")),
        ),
      ]);
    case "DelegateSupplyUpdate":
      return pdConstr(1, [encodeOutputReference(r.stateInputRef)]);
    case "BurnTerminalBeacons":
      return pdConstr(2, [encodeOutputReference(r.stateInputRef)]);
  }
}

export function decodeVaultMintRedeemer(pd: PlutusData): VaultMintRedeemer {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 3) {
    return {
      kind: "InitializeVaultMint",
      configOutput: expectUInt(fields[0]!),
      stateOutput: expectUInt(fields[1]!),
      metadataOutput: decodeOption(fields[2]!, expectUInt),
    };
  }
  if (tag === 1 && fields.length === 1) {
    return { kind: "DelegateSupplyUpdate", stateInputRef: decodeOutputReference(fields[0]!) };
  }
  if (tag === 2 && fields.length === 1) {
    return { kind: "BurnTerminalBeacons", stateInputRef: decodeOutputReference(fields[0]!) };
  }
  throw new Error(`Invalid VaultMintRedeemer tag=${tag}`);
}

export interface VaultWithdrawRedeemer {
  readonly stateInputRef: OutputReference;
}

export function encodeVaultWithdrawRedeemer(r: VaultWithdrawRedeemer): PlutusData {
  return pdConstr(0, [encodeOutputReference(r.stateInputRef)]);
}

export function decodeVaultWithdrawRedeemer(pd: PlutusData): VaultWithdrawRedeemer {
  const { fields } = expectConstr(pd, 0, 1);
  return { stateInputRef: decodeOutputReference(fields[0]!) };
}

export function encodeVaultPublishRedeemer(): PlutusData {
  return pdConstr(0, []);
}

export function decodeVaultPublishRedeemer(pd: PlutusData): Record<string, never> {
  expectConstr(pd, 0, 0);
  return {};
}

// §5.3 Factory Mint & Registry Spend Redeemers
export type FactoryMintRedeemer =
  | { readonly kind: "InitRegistry"; readonly registryOutput: number }
  | {
      readonly kind: "RegisterVault";
      readonly vaultId: Hash28;
      readonly templateVersion: bigint;
      readonly configOutput: number;
    }
  | { readonly kind: "BurnVaultBeacon"; readonly vaultId: Hash28 };

export function encodeFactoryMintRedeemer(r: FactoryMintRedeemer): PlutusData {
  switch (r.kind) {
    case "InitRegistry":
      return pdConstr(0, [pdInt(assertUInt(r.registryOutput, "FactoryMintRedeemer.registryOutput"))]);
    case "RegisterVault":
      return pdConstr(1, [
        pdBytes(assertHex28(r.vaultId, "FactoryMintRedeemer.vaultId")),
        pdInt(assertUIntBigInt(r.templateVersion, "FactoryMintRedeemer.templateVersion")),
        pdInt(assertUInt(r.configOutput, "FactoryMintRedeemer.configOutput")),
      ]);
    case "BurnVaultBeacon":
      return pdConstr(2, [pdBytes(assertHex28(r.vaultId, "FactoryMintRedeemer.vaultId"))]);
  }
}

export function decodeFactoryMintRedeemer(pd: PlutusData): FactoryMintRedeemer {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 1) {
    return { kind: "InitRegistry", registryOutput: expectUInt(fields[0]!) };
  }
  if (tag === 1 && fields.length === 3) {
    return {
      kind: "RegisterVault",
      vaultId: expectBytesHex(fields[0]!, 28),
      templateVersion: assertUIntBigInt(
        expectInt(fields[1]!),
        "FactoryMintRedeemer.templateVersion",
      ),
      configOutput: expectUInt(fields[2]!),
    };
  }
  if (tag === 2 && fields.length === 1) {
    return { kind: "BurnVaultBeacon", vaultId: expectBytesHex(fields[0]!, 28) };
  }
  throw new Error(`Invalid FactoryMintRedeemer tag=${tag}`);
}

export type RegistrySpendRedeemer =
  | { readonly kind: "UpdateTemplates"; readonly registryOutput: number }
  | { readonly kind: "RotateAdmin"; readonly registryOutput: number }
  | { readonly kind: "RotateDeployer"; readonly registryOutput: number };

export function encodeRegistrySpendRedeemer(r: RegistrySpendRedeemer): PlutusData {
  const tag = r.kind === "UpdateTemplates" ? 0 : r.kind === "RotateAdmin" ? 1 : 2;
  return pdConstr(tag, [
    pdInt(assertUInt(r.registryOutput, "RegistrySpendRedeemer.registryOutput")),
  ]);
}

export function decodeRegistrySpendRedeemer(pd: PlutusData): RegistrySpendRedeemer {
  const { tag, fields } = expectConstr(pd, undefined, 1);
  const registryOutput = expectUInt(fields[0]!);
  if (tag === 0) return { kind: "UpdateTemplates", registryOutput };
  if (tag === 1) return { kind: "RotateAdmin", registryOutput };
  if (tag === 2) return { kind: "RotateDeployer", registryOutput };
  throw new Error(`Invalid RegistrySpendRedeemer tag=${tag}`);
}

// §5.4 Sync Logic Redeemer
export type SyncOp =
  | { readonly kind: "Deposit"; readonly grossAssets: bigint; readonly minShares: bigint }
  | { readonly kind: "Mint"; readonly exactShares: bigint; readonly maxAssets: bigint }
  | { readonly kind: "Withdraw"; readonly netAssets: bigint; readonly maxShares: bigint }
  | { readonly kind: "Redeem"; readonly exactShares: bigint; readonly minAssets: bigint };

export interface SyncLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly stateOutput: number;
  readonly receiverOutput: number;
  readonly op: SyncOp;
}

export function encodeSyncOp(op: SyncOp): PlutusData {
  switch (op.kind) {
    case "Deposit":
      return pdConstr(0, [
        pdInt(assertUQtyPos(op.grossAssets, "SyncOp.Deposit.grossAssets")),
        pdInt(assertUQtyPos(op.minShares, "SyncOp.Deposit.minShares")),
      ]);
    case "Mint":
      return pdConstr(1, [
        pdInt(assertUQtyPos(op.exactShares, "SyncOp.Mint.exactShares")),
        pdInt(assertUQtyPos(op.maxAssets, "SyncOp.Mint.maxAssets")),
      ]);
    case "Withdraw":
      return pdConstr(2, [
        pdInt(assertUQtyPos(op.netAssets, "SyncOp.Withdraw.netAssets")),
        pdInt(assertUQtyPos(op.maxShares, "SyncOp.Withdraw.maxShares")),
      ]);
    case "Redeem":
      return pdConstr(3, [
        pdInt(assertUQtyPos(op.exactShares, "SyncOp.Redeem.exactShares")),
        pdInt(assertUQtyPos(op.minAssets, "SyncOp.Redeem.minAssets")),
      ]);
  }
}

export function decodeSyncOp(pd: PlutusData): SyncOp {
  const { tag, fields } = expectConstr(pd, undefined, 2);
  const a = assertUQtyPos(expectInt(fields[0]!), "SyncOp.arg0");
  const b = assertUQtyPos(expectInt(fields[1]!), "SyncOp.arg1");
  if (tag === 0) return { kind: "Deposit", grossAssets: a, minShares: b };
  if (tag === 1) return { kind: "Mint", exactShares: a, maxAssets: b };
  if (tag === 2) return { kind: "Withdraw", netAssets: a, maxShares: b };
  if (tag === 3) return { kind: "Redeem", exactShares: a, minAssets: b };
  throw new Error(`Invalid SyncOp tag=${tag}`);
}

export function encodeSyncLogicRedeemer(r: SyncLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "SyncLogicRedeemer");
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "SyncLogicRedeemer.vaultId")),
    encodeOutputReference(r.stateInputRef),
    pdInt(assertUInt(r.stateOutput, "SyncLogicRedeemer.stateOutput")),
    pdInt(assertUInt(r.receiverOutput, "SyncLogicRedeemer.receiverOutput")),
    encodeSyncOp(r.op),
  ]);
}

export function decodeSyncLogicRedeemer(pd: PlutusData): SyncLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 7);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "SyncLogicRedeemer");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    stateInputRef: decodeOutputReference(fields[3]!),
    stateOutput: expectUInt(fields[4]!),
    receiverOutput: expectUInt(fields[5]!),
    op: decodeSyncOp(fields[6]!),
  };
}

// §5.5 Batch Logic Redeemer
export interface SettleEntry {
  readonly requestRef: OutputReference;
  readonly outputIndex: number;
  readonly remainderOutput: number | null;
  readonly topupLovelace: bigint;
}

export interface BatchLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly stateOutput: number;
  readonly entries: readonly SettleEntry[];
  readonly settlerRewardOutput: number | null;
}

export function encodeBatchLogicRedeemer(r: BatchLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "BatchLogicRedeemer");
  const entries = assertBoundedList(
    r.entries,
    1,
    MAX_BATCH_HARD_CAP,
    "BatchLogicRedeemer.entries",
  );
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "BatchLogicRedeemer.vaultId")),
    encodeOutputReference(r.stateInputRef),
    pdInt(assertUInt(r.stateOutput, "BatchLogicRedeemer.stateOutput")),
    pdList(
      entries.map((e) =>
        pdConstr(0, [
          encodeOutputReference(e.requestRef),
          pdInt(assertUInt(e.outputIndex, "SettleEntry.outputIndex")),
          encodeOption(e.remainderOutput, (ix) =>
            pdInt(assertUInt(ix, "SettleEntry.remainderOutput")),
          ),
          pdInt(assertUQty(e.topupLovelace, "SettleEntry.topupLovelace")),
        ]),
      ),
    ),
    encodeOption(r.settlerRewardOutput, (ix) =>
      pdInt(assertUInt(ix, "BatchLogicRedeemer.settlerRewardOutput")),
    ),
  ]);
}

export function decodeBatchLogicRedeemer(pd: PlutusData): BatchLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 7);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "BatchLogicRedeemer");
  const entryList = assertBoundedList(
    expectList(fields[5]!),
    1,
    MAX_BATCH_HARD_CAP,
    "BatchLogicRedeemer.entries",
  );
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    stateInputRef: decodeOutputReference(fields[3]!),
    stateOutput: expectUInt(fields[4]!),
    entries: entryList.map((epd) => {
      const ef = expectConstr(epd, 0, 4).fields;
      return {
        requestRef: decodeOutputReference(ef[0]!),
        outputIndex: expectUInt(ef[1]!),
        remainderOutput: decodeOption(ef[2]!, expectUInt),
        topupLovelace: assertUQty(expectInt(ef[3]!), "SettleEntry.topupLovelace"),
      };
    }),
    settlerRewardOutput: decodeOption(fields[6]!, expectUInt),
  };
}

// §5.6 Claim Logic Redeemer
export interface DeliverEntry {
  readonly claimRef: OutputReference;
  readonly receiverOutput: number;
  readonly topupLovelace: bigint;
}

export interface ClaimLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly entries: readonly DeliverEntry[];
}

export function encodeClaimLogicRedeemer(r: ClaimLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "ClaimLogicRedeemer");
  const entries = assertBoundedList(
    r.entries,
    1,
    MAX_CLAIMS_PER_TX,
    "ClaimLogicRedeemer.entries",
  );
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdList(
      entries.map((e) =>
        pdConstr(0, [
          encodeOutputReference(e.claimRef),
          pdInt(assertUInt(e.receiverOutput, "DeliverEntry.receiverOutput")),
          pdInt(assertUQty(e.topupLovelace, "DeliverEntry.topupLovelace")),
        ]),
      ),
    ),
  ]);
}

export function decodeClaimLogicRedeemer(pd: PlutusData): ClaimLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 3);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "ClaimLogicRedeemer");
  const entryList = assertBoundedList(
    expectList(fields[2]!),
    1,
    MAX_CLAIMS_PER_TX,
    "ClaimLogicRedeemer.entries",
  );
  return {
    magic,
    wireVersion,
    entries: entryList.map((epd) => {
      const ef = expectConstr(epd, 0, 3).fields;
      return {
        claimRef: decodeOutputReference(ef[0]!),
        receiverOutput: expectUInt(ef[1]!),
        topupLovelace: assertUQty(expectInt(ef[2]!), "DeliverEntry.topupLovelace"),
      };
    }),
  };
}

// §5.7 Genesis (config_guard.withdraw), Lifecycle (lifecycle_logic), and Runtime Admin (admin_logic) Redeemers
export interface InitVaultRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly seed: OutputReference;
  readonly configOutput: number;
  readonly stateOutput: number;
  readonly metadataOutput: number | null;
  readonly custodyOutput: number | null;
}

export function encodeInitVaultRedeemer(r: InitVaultRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "InitVaultRedeemer");
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "InitVaultRedeemer.vaultId")),
    encodeOutputReference(r.seed),
    pdInt(assertUInt(r.configOutput, "InitVaultRedeemer.configOutput")),
    pdInt(assertUInt(r.stateOutput, "InitVaultRedeemer.stateOutput")),
    encodeOption(r.metadataOutput, (ix) =>
      pdInt(assertUInt(ix, "InitVaultRedeemer.metadataOutput")),
    ),
    encodeOption(r.custodyOutput, (ix) =>
      pdInt(assertUInt(ix, "InitVaultRedeemer.custodyOutput")),
    ),
  ]);
}

export function decodeInitVaultRedeemer(pd: PlutusData): InitVaultRedeemer {
  const { fields } = expectConstr(pd, 0, 8);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "InitVaultRedeemer");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    seed: decodeOutputReference(fields[3]!),
    configOutput: expectUInt(fields[4]!),
    stateOutput: expectUInt(fields[5]!),
    metadataOutput: decodeOption(fields[6]!, expectUInt),
    custodyOutput: decodeOption(fields[7]!, expectUInt),
  };
}

export type LifecycleAction =
  | { readonly kind: "ExecuteUpdate"; readonly configInputRef: OutputReference; readonly configOutput: number }
  | { readonly kind: "FinalizeClose"; readonly sweepOutput: number };

export interface LifecycleLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly stateOutput: number | null;
  readonly action: LifecycleAction;
}

export function encodeLifecycleLogicRedeemer(r: LifecycleLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "LifecycleLogicRedeemer");
  const actPd =
    r.action.kind === "ExecuteUpdate"
      ? pdConstr(0, [
          encodeOutputReference(r.action.configInputRef),
          pdInt(assertUInt(r.action.configOutput, "LifecycleAction.ExecuteUpdate.configOutput")),
        ])
      : pdConstr(1, [
          pdInt(assertUInt(r.action.sweepOutput, "LifecycleAction.FinalizeClose.sweepOutput")),
        ]);
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "LifecycleLogicRedeemer.vaultId")),
    encodeOutputReference(r.stateInputRef),
    encodeOption(r.stateOutput, (ix) =>
      pdInt(assertUInt(ix, "LifecycleLogicRedeemer.stateOutput")),
    ),
    actPd,
  ]);
}

export function decodeLifecycleLogicRedeemer(pd: PlutusData): LifecycleLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 6);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "LifecycleLogicRedeemer");
  const act = expectConstr(fields[5]!);
  let action: LifecycleAction;
  if (act.tag === 0 && act.fields.length === 2) {
    action = {
      kind: "ExecuteUpdate",
      configInputRef: decodeOutputReference(act.fields[0]!),
      configOutput: expectUInt(act.fields[1]!),
    };
  } else if (act.tag === 1 && act.fields.length === 1) {
    action = { kind: "FinalizeClose", sweepOutput: expectUInt(act.fields[0]!) };
  } else {
    throw new Error(`Invalid LifecycleAction tag=${act.tag}`);
  }
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    stateInputRef: decodeOutputReference(fields[3]!),
    stateOutput: decodeOption(fields[4]!, expectUInt),
    action,
  };
}

export type AdminAction =
  | { readonly kind: "CollectFees"; readonly claim: FeeClaimMode }
  | { readonly kind: "TopUpReserve"; readonly addedLovelace: bigint }
  | { readonly kind: "SetPause"; readonly newFlags: number; readonly expiresAt: bigint | null }
  | { readonly kind: "SetHealth"; readonly newHealth: HealthState }
  | { readonly kind: "InsolventWipeoutRedeem"; readonly exactShares: bigint; readonly receiverOutput: number | null }
  | { readonly kind: "Recapitalize"; readonly amount: bigint };

export interface AdminLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly stateOutput: number | null;
  readonly action: AdminAction;
}

export function encodeAdminAction(a: AdminAction): PlutusData {
  switch (a.kind) {
    case "CollectFees":
      return pdConstr(0, [encodeFeeClaimMode(a.claim)]);
    case "TopUpReserve":
      return pdConstr(1, [
        pdInt(assertUQtyPos(a.addedLovelace, "AdminAction.TopUpReserve.addedLovelace")),
      ]);
    case "SetPause":
      assertSetPause(a.newFlags, a.expiresAt);
      return pdConstr(2, [pdInt(a.newFlags), encodeOption(a.expiresAt, pdInt)]);
    case "SetHealth":
      return pdConstr(3, [encodeHealthState(a.newHealth)]);
    case "InsolventWipeoutRedeem":
      return pdConstr(4, [
        pdInt(assertUQtyPos(a.exactShares, "AdminAction.InsolventWipeoutRedeem.exactShares")),
        encodeOption(a.receiverOutput, (ix) =>
          pdInt(assertUInt(ix, "AdminAction.InsolventWipeoutRedeem.receiverOutput")),
        ),
      ]);
    case "Recapitalize":
      return pdConstr(5, [pdInt(assertUQtyPos(a.amount, "AdminAction.Recapitalize.amount"))]);
  }
}

export function decodeAdminAction(pd: PlutusData): AdminAction {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 1) {
    return { kind: "CollectFees", claim: decodeFeeClaimMode(fields[0]!) };
  }
  if (tag === 1 && fields.length === 1) {
    return {
      kind: "TopUpReserve",
      addedLovelace: assertUQtyPos(expectInt(fields[0]!), "AdminAction.TopUpReserve.addedLovelace"),
    };
  }
  if (tag === 2 && fields.length === 2) {
    const newFlags = expectUInt(fields[0]!);
    const expiresAt = decodeOption(fields[1]!, expectInt);
    assertSetPause(newFlags, expiresAt);
    return { kind: "SetPause", newFlags, expiresAt };
  }
  if (tag === 3 && fields.length === 1) {
    return { kind: "SetHealth", newHealth: decodeHealthState(fields[0]!) };
  }
  if (tag === 4 && fields.length === 2) {
    return {
      kind: "InsolventWipeoutRedeem",
      exactShares: assertUQtyPos(
        expectInt(fields[0]!),
        "AdminAction.InsolventWipeoutRedeem.exactShares",
      ),
      receiverOutput: decodeOption(fields[1]!, expectUInt),
    };
  }
  if (tag === 5 && fields.length === 1) {
    return {
      kind: "Recapitalize",
      amount: assertUQtyPos(expectInt(fields[0]!), "AdminAction.Recapitalize.amount"),
    };
  }
  throw new Error(`Invalid AdminAction tag=${tag}`);
}

export function encodeAdminLogicRedeemer(r: AdminLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "AdminLogicRedeemer");
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "AdminLogicRedeemer.vaultId")),
    encodeOutputReference(r.stateInputRef),
    encodeOption(r.stateOutput, (ix) => pdInt(assertUInt(ix, "AdminLogicRedeemer.stateOutput"))),
    encodeAdminAction(r.action),
  ]);
}

export function decodeAdminLogicRedeemer(pd: PlutusData): AdminLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 6);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "AdminLogicRedeemer");
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    stateInputRef: decodeOutputReference(fields[3]!),
    stateOutput: decodeOption(fields[4]!, expectUInt),
    action: decodeAdminAction(fields[5]!),
  };
}

// §5.8 Managed Logic Redeemer
export type ManagedAction =
  | {
      readonly kind: "Allocate";
      readonly adapterHash: Hash28;
      readonly amount: bigint;
      readonly newSlot: PositionSlot | null;
      readonly adapterOutput: number;
      readonly addedStorageLovelace: bigint;
    }
  | {
      readonly kind: "Unwind";
      readonly adapterHash: Hash28;
      readonly returnedAssets: bigint;
      readonly closedSlotId: Hash32 | null;
      readonly newOrUpdatedSlot: PositionSlot | null;
    }
  | {
      readonly kind: "Harvest";
      readonly adapterHash: Hash28;
      readonly harvestedAssets: bigint;
      readonly isNewYield: boolean;
    }
  | {
      readonly kind: "Rebalance";
      readonly adapterHash: Hash28;
      readonly closedSlotId: Hash32 | null;
      readonly newSlot: PositionSlot | null;
    }
  | { readonly kind: "CheckpointNAV"; readonly feeClaim: FeeClaimMode | null };

export interface ManagedLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly stateOutput: number;
  readonly action: ManagedAction;
}

export function encodeManagedLogicRedeemer(r: ManagedLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "ManagedLogicRedeemer");
  let actPd: PlutusData;
  switch (r.action.kind) {
    case "Allocate":
      actPd = pdConstr(0, [
        pdBytes(assertHex28(r.action.adapterHash, "ManagedAction.Allocate.adapterHash")),
        pdInt(assertUQtyPos(r.action.amount, "ManagedAction.Allocate.amount")),
        encodeOption(r.action.newSlot, encodePositionSlot),
        pdInt(assertUInt(r.action.adapterOutput, "ManagedAction.Allocate.adapterOutput")),
        pdInt(
          assertUQty(r.action.addedStorageLovelace, "ManagedAction.Allocate.addedStorageLovelace"),
        ),
      ]);
      break;
    case "Unwind":
      actPd = pdConstr(1, [
        pdBytes(assertHex28(r.action.adapterHash, "ManagedAction.Unwind.adapterHash")),
        pdInt(assertUQty(r.action.returnedAssets, "ManagedAction.Unwind.returnedAssets")),
        encodeOption(r.action.closedSlotId, (s) =>
          pdBytes(assertHex32(s, "ManagedAction.Unwind.closedSlotId")),
        ),
        encodeOption(r.action.newOrUpdatedSlot, encodePositionSlot),
      ]);
      break;
    case "Harvest":
      actPd = pdConstr(2, [
        pdBytes(assertHex28(r.action.adapterHash, "ManagedAction.Harvest.adapterHash")),
        pdInt(assertUQtyPos(r.action.harvestedAssets, "ManagedAction.Harvest.harvestedAssets")),
        encodeBool(r.action.isNewYield),
      ]);
      break;
    case "Rebalance":
      actPd = pdConstr(3, [
        pdBytes(assertHex28(r.action.adapterHash, "ManagedAction.Rebalance.adapterHash")),
        encodeOption(r.action.closedSlotId, (s) =>
          pdBytes(assertHex32(s, "ManagedAction.Rebalance.closedSlotId")),
        ),
        encodeOption(r.action.newSlot, encodePositionSlot),
      ]);
      break;
    case "CheckpointNAV":
      actPd = pdConstr(4, [encodeOption(r.action.feeClaim, encodeFeeClaimMode)]);
      break;
  }
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "ManagedLogicRedeemer.vaultId")),
    encodeOutputReference(r.stateInputRef),
    pdInt(assertUInt(r.stateOutput, "ManagedLogicRedeemer.stateOutput")),
    actPd,
  ]);
}

export function decodeManagedLogicRedeemer(pd: PlutusData): ManagedLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 6);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "ManagedLogicRedeemer");
  const act = expectConstr(fields[5]!);
  let action: ManagedAction;
  if (act.tag === 0 && act.fields.length === 5) {
    action = {
      kind: "Allocate",
      adapterHash: expectBytesHex(act.fields[0]!, 28),
      amount: assertUQtyPos(expectInt(act.fields[1]!), "ManagedAction.Allocate.amount"),
      newSlot: decodeOption(act.fields[2]!, decodePositionSlot),
      adapterOutput: expectUInt(act.fields[3]!),
      addedStorageLovelace: assertUQty(
        expectInt(act.fields[4]!),
        "ManagedAction.Allocate.addedStorageLovelace",
      ),
    };
  } else if (act.tag === 1 && act.fields.length === 4) {
    action = {
      kind: "Unwind",
      adapterHash: expectBytesHex(act.fields[0]!, 28),
      returnedAssets: assertUQty(expectInt(act.fields[1]!), "ManagedAction.Unwind.returnedAssets"),
      closedSlotId: decodeOption(act.fields[2]!, (d) => expectBytesHex(d, 32)),
      newOrUpdatedSlot: decodeOption(act.fields[3]!, decodePositionSlot),
    };
  } else if (act.tag === 2 && act.fields.length === 3) {
    action = {
      kind: "Harvest",
      adapterHash: expectBytesHex(act.fields[0]!, 28),
      harvestedAssets: assertUQtyPos(
        expectInt(act.fields[1]!),
        "ManagedAction.Harvest.harvestedAssets",
      ),
      isNewYield: decodeBool(act.fields[2]!),
    };
  } else if (act.tag === 3 && act.fields.length === 3) {
    action = {
      kind: "Rebalance",
      adapterHash: expectBytesHex(act.fields[0]!, 28),
      closedSlotId: decodeOption(act.fields[1]!, (d) => expectBytesHex(d, 32)),
      newSlot: decodeOption(act.fields[2]!, decodePositionSlot),
    };
  } else if (act.tag === 4 && act.fields.length === 1) {
    action = { kind: "CheckpointNAV", feeClaim: decodeOption(act.fields[0]!, decodeFeeClaimMode) };
  } else {
    throw new Error(`Invalid ManagedAction tag=${act.tag}`);
  }
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    stateInputRef: decodeOutputReference(fields[3]!),
    stateOutput: expectUInt(fields[4]!),
    action,
  };
}

// §5.9 Config & Metadata Spend Redeemers
export type ConfigAction =
  | {
      readonly kind: "ProposeUpdate";
      readonly update: PendingConfigUpdate;
      readonly configOutput: number;
      readonly addedStorageLovelace: bigint;
    }
  | { readonly kind: "CancelUpdate"; readonly configOutput: number }
  | { readonly kind: "DelegateExecuteUpdate"; readonly stateInputRef: OutputReference }
  | { readonly kind: "ConfigBurnOnClose"; readonly stateInputRef: OutputReference };

export function encodeConfigAction(a: ConfigAction): PlutusData {
  switch (a.kind) {
    case "ProposeUpdate":
      return pdConstr(0, [
        encodePendingConfigUpdate(a.update),
        pdInt(assertUInt(a.configOutput, "ConfigAction.ProposeUpdate.configOutput")),
        pdInt(assertUQty(a.addedStorageLovelace, "ConfigAction.ProposeUpdate.addedStorageLovelace")),
      ]);
    case "CancelUpdate":
      return pdConstr(1, [
        pdInt(assertUInt(a.configOutput, "ConfigAction.CancelUpdate.configOutput")),
      ]);
    case "DelegateExecuteUpdate":
      return pdConstr(2, [encodeOutputReference(a.stateInputRef)]);
    case "ConfigBurnOnClose":
      return pdConstr(3, [encodeOutputReference(a.stateInputRef)]);
  }
}

export function decodeConfigAction(pd: PlutusData): ConfigAction {
  const { tag, fields } = expectConstr(pd);
  if (tag === 0 && fields.length === 3) {
    return {
      kind: "ProposeUpdate",
      update: decodePendingConfigUpdate(fields[0]!),
      configOutput: expectUInt(fields[1]!),
      addedStorageLovelace: assertUQty(
        expectInt(fields[2]!),
        "ConfigAction.ProposeUpdate.addedStorageLovelace",
      ),
    };
  }
  if (tag === 1 && fields.length === 1) {
    return { kind: "CancelUpdate", configOutput: expectUInt(fields[0]!) };
  }
  if (tag === 2 && fields.length === 1) {
    return { kind: "DelegateExecuteUpdate", stateInputRef: decodeOutputReference(fields[0]!) };
  }
  if (tag === 3 && fields.length === 1) {
    return { kind: "ConfigBurnOnClose", stateInputRef: decodeOutputReference(fields[0]!) };
  }
  throw new Error(`Invalid ConfigAction tag=${tag}`);
}

export type MetadataAction =
  | { readonly kind: "UpdateMetadata"; readonly metadataOutput: number }
  | { readonly kind: "MetadataBurnOnClose"; readonly stateInputRef: OutputReference };

export function encodeMetadataAction(a: MetadataAction): PlutusData {
  if (a.kind === "UpdateMetadata") {
    return pdConstr(0, [
      pdInt(assertUInt(a.metadataOutput, "MetadataAction.UpdateMetadata.metadataOutput")),
    ]);
  }
  return pdConstr(1, [encodeOutputReference(a.stateInputRef)]);
}

export function decodeMetadataAction(pd: PlutusData): MetadataAction {
  const { tag, fields } = expectConstr(pd, undefined, 1);
  if (tag === 0) return { kind: "UpdateMetadata", metadataOutput: expectUInt(fields[0]!) };
  if (tag === 1) return { kind: "MetadataBurnOnClose", stateInputRef: decodeOutputReference(fields[0]!) };
  throw new Error(`Invalid MetadataAction tag=${tag}`);
}

// §5.10 Pro-Rata Epoch Logic Redeemer
export type EpochAction =
  | { readonly kind: "SealEpoch"; readonly sealedDeposits: bigint; readonly sealedRedemptions: bigint }
  | { readonly kind: "BeginRealizing" }
  | { readonly kind: "LockEpochReady"; readonly exitLiquidity: bigint; readonly fillNum: bigint; readonly fillDen: bigint }
  | { readonly kind: "CompleteEpoch" }
  | { readonly kind: "AbortEpoch" };

export interface EpochLogicRedeemer {
  readonly magic: string;
  readonly wireVersion: number;
  readonly vaultId: Hash28;
  readonly stateInputRef: OutputReference;
  readonly stateOutput: number;
  readonly action: EpochAction;
}

export function encodeEpochLogicRedeemer(r: EpochLogicRedeemer): PlutusData {
  assertCvsHeader(r.magic, r.wireVersion, "EpochLogicRedeemer");
  let actPd: PlutusData;
  switch (r.action.kind) {
    case "SealEpoch":
      actPd = pdConstr(0, [
        pdInt(assertUQty(r.action.sealedDeposits, "EpochAction.SealEpoch.sealedDeposits")),
        pdInt(assertUQty(r.action.sealedRedemptions, "EpochAction.SealEpoch.sealedRedemptions")),
      ]);
      break;
    case "BeginRealizing":
      actPd = pdConstr(1, []);
      break;
    case "LockEpochReady": {
      const exitLiquidity = assertUQty(
        r.action.exitLiquidity,
        "EpochAction.LockEpochReady.exitLiquidity",
      );
      const fillNum = assertUQty(r.action.fillNum, "EpochAction.LockEpochReady.fillNum");
      const fillDen = assertUQtyPos(r.action.fillDen, "EpochAction.LockEpochReady.fillDen");
      if (fillNum > fillDen) {
        throw new Error(
          `EpochAction.LockEpochReady fillNum (${fillNum.toString()}) exceeds fillDen (${fillDen.toString()})`,
        );
      }
      actPd = pdConstr(2, [pdInt(exitLiquidity), pdInt(fillNum), pdInt(fillDen)]);
      break;
    }
    case "CompleteEpoch":
      actPd = pdConstr(3, []);
      break;
    case "AbortEpoch":
      actPd = pdConstr(4, []);
      break;
  }
  return pdConstr(0, [
    pdBytes(CVS_MAGIC_HEX),
    pdInt(CVS_WIRE_VERSION),
    pdBytes(assertHex28(r.vaultId, "EpochLogicRedeemer.vaultId")),
    encodeOutputReference(r.stateInputRef),
    pdInt(assertUInt(r.stateOutput, "EpochLogicRedeemer.stateOutput")),
    actPd,
  ]);
}

export function decodeEpochLogicRedeemer(pd: PlutusData): EpochLogicRedeemer {
  const { fields } = expectConstr(pd, 0, 6);
  const { magic, wireVersion } = expectCvsHeader(fields[0]!, fields[1]!, "EpochLogicRedeemer");
  const act = expectConstr(fields[5]!);
  let action: EpochAction;
  if (act.tag === 0 && act.fields.length === 2) {
    action = {
      kind: "SealEpoch",
      sealedDeposits: assertUQty(expectInt(act.fields[0]!), "EpochAction.SealEpoch.sealedDeposits"),
      sealedRedemptions: assertUQty(
        expectInt(act.fields[1]!),
        "EpochAction.SealEpoch.sealedRedemptions",
      ),
    };
  } else if (act.tag === 1 && act.fields.length === 0) {
    action = { kind: "BeginRealizing" };
  } else if (act.tag === 2 && act.fields.length === 3) {
    const exitLiquidity = assertUQty(
      expectInt(act.fields[0]!),
      "EpochAction.LockEpochReady.exitLiquidity",
    );
    const fillNum = assertUQty(expectInt(act.fields[1]!), "EpochAction.LockEpochReady.fillNum");
    const fillDen = assertUQtyPos(expectInt(act.fields[2]!), "EpochAction.LockEpochReady.fillDen");
    if (fillNum > fillDen) {
      throw new Error(
        `EpochAction.LockEpochReady fillNum (${fillNum.toString()}) exceeds fillDen (${fillDen.toString()})`,
      );
    }
    action = { kind: "LockEpochReady", exitLiquidity, fillNum, fillDen };
  } else if (act.tag === 3 && act.fields.length === 0) {
    action = { kind: "CompleteEpoch" };
  } else if (act.tag === 4 && act.fields.length === 0) {
    action = { kind: "AbortEpoch" };
  } else {
    throw new Error(`Invalid EpochAction tag=${act.tag}`);
  }
  return {
    magic,
    wireVersion,
    vaultId: expectBytesHex(fields[2]!, 28),
    stateInputRef: decodeOutputReference(fields[3]!),
    stateOutput: expectUInt(fields[4]!),
    action,
  };
}
