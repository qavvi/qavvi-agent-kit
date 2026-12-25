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
  readonly signedTransactionVerified: true;
  readonly executionVerified: false;
}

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
          status: "shorter" | "diverged";
          checkpoint: null;
          changes: readonly [];
        }
    )
>;

/** Verify the signed contents of a parsed public history. Throws on malformed, unsupported or invalid evidence. */
export function verifyProjectHistory(
  bundle: unknown,
  options: ProjectHistoryOptions,
): ProjectHistoryReport;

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

/** Compare signed bytes and declared outcomes with an independently sourced, finalized base64 getTransaction result. */
export function compareProjectLaunchObservation(
  bundle: unknown,
  options: ProjectHistoryOptions,
  evidence: { genesisHash: string; transaction: unknown },
): ProjectLaunchObservation;
