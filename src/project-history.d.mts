/** A locally retained observation. Only trust checkpoints you independently saved or authenticated. */
export interface ProjectCheckpoint {
  readonly format: "qavvi.project-checkpoint.v1";
  readonly mint: string;
  readonly creator: string;
  readonly initialFingerprint: string;
  readonly firstHash: string;
  readonly sequence: number;
  readonly headHash: string;
  readonly activeFingerprint: string;
}

export interface ProjectHistoryOptions {
  expectedMint: string;
  expectedCreator?: string;
  initialFingerprint?: string;
  checkpoint?: ProjectCheckpoint;
}

export type ProjectChange = Readonly<
  { sequence: number; hash: string } & (
    | {
        kind: "update";
        textHash: string;
        linkHash: string | null;
        linkChanged: boolean;
      }
    | { kind: "rotation"; from: string; to: string }
    | {
        kind: "treasury";
        recipient: string;
        lamports: string;
        /** Network fee in the signed approval, in decimal lamports. Actual charges require separate evidence. */
        feeLamports: string;
        messageHash: string;
        receiptHash: string;
        expiresAt: number;
        settled: null;
      }
  )
>;

export interface ProjectLaunch {
  readonly signature: string;
  readonly messageHash: string;
  readonly version: 0 | "legacy";
  /** Recipient of the signed 10% share, if declared in the launch. */
  readonly signedFeeRecipient: string | null;
  readonly signedTransactionVerified: true;
  readonly executionVerified: false;
}

/** Checkpoint commitments that a verified history can contradict. */
export type ProjectCheckpointConflictField =
  | "creator"
  | "firstHash"
  | "initialFingerprint"
  | "headHash"
  | "activeFingerprint";

export type ProjectHistoryReport = Readonly<
  {
    mint: string;
    creator: string;
    records: number;
    headHash: string;
    initialFingerprint: string;
    activeFingerprint: string;
    creatorPinned: boolean;
    initialKeyPinned: boolean;
    signaturesVerified: true;
    completenessVerified: false;
    chainStateVerified: false;
  } & (
    | { kind: "register"; launch: null }
    | { kind: "launch"; launch: ProjectLaunch }
  ) &
    (
      | {
          status: "baseline" | "unchanged";
          checkpoint: ProjectCheckpoint;
          changes: readonly [];
        }
      | {
          status: "advanced";
          checkpoint: ProjectCheckpoint;
          changes: readonly ProjectChange[];
        }
      | {
          status: "shorter";
          checkpoint: null;
          changes: readonly [];
        }
      | {
          status: "diverged";
          /** Field names only. The head and active key refer to the saved sequence. */
          conflictFields: readonly [
            ProjectCheckpointConflictField,
            ...ProjectCheckpointConflictField[],
          ];
          checkpoint: null;
          changes: readonly [];
        }
    )
>;

/** Decode up to 32 MiB of UTF-8. The contents remain untrusted until verified. */
export function parseProjectHistory(bytes: Uint8Array): unknown;

/** Decode up to 4 KiB and check the expected mint. Authenticate the source separately. */
export function parseProjectCheckpoint(
  bytes: Uint8Array,
  expectedMint: string,
): ProjectCheckpoint;

/** Verify the signed contents of a parsed public history. Throws on malformed, unsupported or invalid evidence. */
export function verifyProjectHistory(
  bundle: unknown,
  options: ProjectHistoryOptions,
): ProjectHistoryReport;

/** Unsigned execution metadata reported in one launch export. */
export interface ProjectLaunchClaims {
  readonly slot: number;
  readonly feeLamports: number;
}

export type ProjectHistoryComparison = Readonly<
  {
    referenceRecords: number;
    candidateRecords: number;
    /** Number of consecutive identical signed records from the start. */
    sharedRecords: number;
    /** Only present for a shared signed launch. Independent of the signed status and pin policy. */
    launchClaims?: Readonly<{
      reference: ProjectLaunchClaims;
      candidate: ProjectLaunchClaims;
      slotChanged: boolean;
      feeChanged: boolean;
      /** Only for a shared sponsored launch. Compares unsigned account balances in transaction order. */
      sponsoredBalances?: Readonly<{
        preChanged: boolean;
        postChanged: boolean;
      }>;
      executionVerified: false;
    }>;
    chainStateVerified: false;
    completenessVerified: false;
  } & (
    | {
        status: "diverged";
        firstDifference: Readonly<{
          /** Zero-based index of the first conflicting pair of signed records. */
          sequence: number;
          referenceHash: string;
          candidateHash: string;
        }>;
      }
    | {
        status: "unchanged" | "advanced" | "shorter";
        firstDifference: null;
      }
  )
>;

/** Compare two fully verified exports. The reference must exactly match the trusted checkpoint. */
export function compareProjectHistories(
  reference: unknown,
  candidate: unknown,
  options: ProjectHistoryOptions & { checkpoint: ProjectCheckpoint },
): ProjectHistoryComparison;

export type ProjectHistoryPinCheck = Readonly<
  {
    records: number;
    pinnedRecords: number;
    /** Counts cover only a verified extension. Link changes are a subset of updates. */
    changes: Readonly<{
      updates: number;
      linkChanges: number;
      rotations: number;
      treasuryApprovals: number;
    }>;
  } & (
    | { status: "unchanged"; allowed: true }
    | { status: "advanced" | "diverged" | "shorter"; allowed: false }
  )
>;

/** Allow only an exact signed history match. Missing pins or invalid evidence throw. No freshness or chain check. */
export function checkProjectHistoryPin(
  bundle: unknown,
  options: ProjectHistoryOptions & { checkpoint: ProjectCheckpoint },
): ProjectHistoryPinCheck;

export type ProjectLaunchObservation = Readonly<{
  history: ProjectHistoryReport & {
    kind: "launch";
    checkpoint: ProjectCheckpoint;
  };
  signature: string;
  slot: number;
  feeLamports: number;
  genesisHash: string;
  transactionMatched: true;
  consensusVerified: false;
}>;

export interface ProjectLaunchEvidence {
  readonly genesisHash: string;
  readonly transaction: unknown;
}

/** Capture the checked launch and pins before requesting an independent observation.
 * Keep both inputs unchanged until compare returns. Neither operation sends a request.
 */
export function prepareProjectLaunchObservation(
  bundle: unknown,
  options: ProjectHistoryOptions,
): Readonly<{
  signature: string;
  compare: (evidence: ProjectLaunchEvidence) => ProjectLaunchObservation;
}>;

/** Compare signed bytes and declared outcomes with an independently sourced, finalized base64 getTransaction result. */
export function compareProjectLaunchObservation(
  bundle: unknown,
  options: ProjectHistoryOptions,
  evidence: ProjectLaunchEvidence,
): ProjectLaunchObservation;

/** Canonical Pump curve and fee-sharing configuration, in RPC request order. */
export function projectAuthorityAccounts(
  mint: string,
): readonly [string, string];

export interface ProjectAuthorityEvidence {
  readonly genesisHash: string;
  readonly addresses: readonly [string, string];
  /** A single finalized getMultipleAccounts result with base64 data. */
  readonly accounts: unknown;
}

export interface ProjectSharingConfig {
  readonly version: 1 | 2;
  readonly active: boolean;
  /** May remain set after revocation. Use the observation's role to compare. */
  readonly storedAdmin: string | null;
  readonly adminRevoked: boolean;
  readonly recipients: readonly Readonly<{ address: string; bps: number }>[];
}

export type ProjectAuthorityObservation = Readonly<
  {
    history: ProjectHistoryReport & { checkpoint: ProjectCheckpoint };
    genesisHash: string;
    slot: number;
    curveAddress: string;
    sharingAddress: string;
    curveCreator: string | null;
    sharing: ProjectSharingConfig | null;
    signedSplitStatus: "match" | "mismatch" | "unavailable" | "not-declared";
    consensusVerified: false;
  } & (
    | {
        status: "match" | "mismatch";
        role: "curve-creator" | "sharing-admin";
        authority: string;
        reason: null;
      }
    | {
        status: "unavailable";
        role: null;
        authority: null;
        reason:
          | "missing-curve"
          | "missing-config"
          | "holder-rewards"
          | "paused"
          | "legacy-locked"
          | "admin-revoked"
          | "unsupported-authority";
      }
  )
>;

/** Prepare an independent finalized account read with a fixed slot floor.
 * Keep the export and pins unchanged until compare returns. No network I/O.
 */
export function prepareProjectAuthorityObservation(
  bundle: unknown,
  options: ProjectHistoryOptions,
  minimumSlot: number,
): Readonly<{
  addresses: readonly [string, string];
  minimumSlot: number;
  compare: (evidence: ProjectAuthorityEvidence) => ProjectAuthorityObservation;
}>;

/** Compare a signed creator and any signed split to a single RPC observation at or after the caller's slot floor. */
export function compareProjectAuthorityObservation(
  bundle: unknown,
  options: ProjectHistoryOptions,
  evidence: ProjectAuthorityEvidence,
  minimumSlot: number,
): ProjectAuthorityObservation;
