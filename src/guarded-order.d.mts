import type {
  GuardedSaleSettlement,
  GuardedSaleSettlementInput,
} from "./guarded-settlement.mjs";
export interface GuardedOrder {
  /** Exact compact JSON. Store these bytes with no trailing newline. */
  readonly orderJson: string;
  /** Keep this digest in a separate trusted record. */
  readonly orderSha256: string;
}
export function prepareGuardedOrder(
  input: Omit<GuardedSaleSettlementInput, "record">,
): GuardedOrder;
export function verifyGuardedOrderReport(
  input: GuardedOrder & { readonly record: unknown },
): GuardedSaleSettlement;

export interface GuardedSnapshotInput extends GuardedOrder {
  /** Untrusted balance report for the signed purchase. */
  readonly record: unknown;
  /** Compact qavvi.launch-guard.snapshot.v1 JSON with no trailing newline. */
  readonly snapshotJson: string;
  /** SHA-256 of the exact capture, pinned by the bank observer. */
  readonly snapshotSha256: string;
  /** SHA-256 of the independently selected Launch Guard ELF. */
  readonly programSha256: string;
}

export interface GuardedSnapshotReport extends GuardedSaleSettlement {
  readonly snapshotMatched: true;
  /** Reported blockTime matched the snapshot's now, or was omitted or null. */
  readonly reportedBlockTimeStatus: "matched" | "unavailable";
  /** The pinned build matches the capture's label. Execution is unproven. */
  readonly programExecutionVerified: false;
  readonly snapshotSha256: string;
  readonly programSha256: string;
  /** Bank timestamp and buyer horizon in Unix seconds. */
  readonly now: number;
  readonly horizonEnd: number;
  readonly nonce: string;
  readonly pendingAmount: string;
  readonly executeAfter: number;
  /** Raw units after deducting any release due within the buyer horizon. */
  readonly locked: string;
}

/** Check an independently pinned pre-sale capture against the order and
 * reported balances. No network access, bank authentication or payment decision. */
export function verifyGuardedOrderSnapshot(
  input: GuardedSnapshotInput,
): GuardedSnapshotReport;

export interface GuardedResultBytes {
  /** Original UTF-8 result object, 1 to 131072 bytes. No JSON-RPC envelope. */
  readonly resultBytes: Uint8Array;
  /** Optional lowercase SHA-256 from a separately trusted record. Omit if unpinned. */
  readonly resultSha256?: string;
}

export interface GuardedResultDigest {
  /** SHA-256 of the exact input bytes including whitespace. */
  readonly resultSha256: string;
  /** Only present when the independently supplied digest matched. */
  readonly resultDigestChecked?: true;
}

/** Reconcile a raw balance report with a pinned order. No execution or finality proof. */
export function verifyGuardedOrderReportBytes(
  input: GuardedOrder & GuardedResultBytes,
): GuardedSaleSettlement & GuardedResultDigest;

type SnapshotBytes = Omit<GuardedSnapshotInput, "record"> & GuardedResultBytes;
type RequiredBlockTime = {
  readonly requireBlockTime: true;
  readonly resultSha256: string;
};

/** Require a separately pinned report with a time matching the snapshot clock. */
export function verifyGuardedOrderSnapshotBytes(
  input: SnapshotBytes & RequiredBlockTime,
): GuardedSnapshotReport & GuardedResultDigest & {
  readonly reportedBlockTimeStatus: "matched";
  readonly resultDigestChecked: true;
  readonly blockTimeRequired: true;
};
/** Require the separate capture and build pins in addition to the raw report. */
export function verifyGuardedOrderSnapshotBytes(
  input: SnapshotBytes & (RequiredBlockTime | { readonly requireBlockTime?: never }),
): GuardedSnapshotReport & GuardedResultDigest & { readonly blockTimeRequired?: true };
