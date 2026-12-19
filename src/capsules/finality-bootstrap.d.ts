import type { FinalityTrust, FinalityBundle, SIMD_0772 } from "./finality.js";

export interface FinalityReplayValidator {
  voteAccount: string;
  /** Effective admitted epoch stake, as a decimal u64. */
  effectiveStake: string;
  registration: {
    address: string;
    owner: string;
    /** Canonical padded base64 of all 1316 account bytes, including PQF1. */
    dataBase64: string;
    /** Slot of the last successful write reflected in this selection. */
    lastWriteSlot: string;
  };
}

export interface FinalityReplayEpoch {
  /** Effective epoch and its inclusive scheduled bounds. */
  epoch: string;
  firstSlot: string;
  lastSlot: string;
  /** Immediately preceding epoch, whose first bank selects this set. */
  selectionEpoch: string;
  bankSlot: string;
  parentSlot: string;
  bankHash: string;
  /** Prior selection bank hash in this export, null on its first entry. */
  previousBoundaryHash: string | null;
  admittedCount: number;
  totalStake: string;
  validators: readonly FinalityReplayValidator[];
}

/** Qavvi adapter format for an independently authenticated replay pipeline.
 * All epochs, slots and stakes are canonical unsigned decimal u64 strings. */
export interface FinalityReplayExport {
  format: "qavvi.simd-0772.validator-replay.v1";
  revision: typeof SIMD_0772.revision;
  genesisHash: string;
  shredVersion: number;
  activationEpoch: string;
  activationSlot: string;
  registrationActivationSlot: string;
  admissionActivationSlot: string;
  epochSchedule: { slotsPerEpoch: string; warmup: boolean };
  epochs: readonly FinalityReplayEpoch[];
}

export interface FinalityBootstrapAudit {
  revision: typeof SIMD_0772.revision;
  genesisHash: string;
  shredVersion: number;
  activationEpoch: string;
  activationSlot: string;
  registrationActivationSlot: string;
  admissionActivationSlot: string;
  replaySha256: string;
  retainedEpochs: number;
  validatorReplayVerified: false;
  networkActivationVerified: false;
  blockFinalityVerified: false;
  boundaries: readonly {
    epoch: string;
    selectionEpoch: string;
    bankSlot: string;
    bankHash: string;
    admittedCount: number;
    totalStake: string;
    rotations: number;
    overlapWithPrevious: null | {
      accounts: number;
      previousStake: string;
      currentStake: string;
      canReachBothThresholds: boolean;
    };
  }[];
}

/** Verify an independent SHA-256 pin on the exact replay export bytes, then
 * derive portable epoch records and trust pins. The operator authenticates
 * replay, selection, stake, feature activation and the complete source set.
 * Supplying earlier trust additionally prevents rollback or replacement of
 * existing epoch commitments. No proof or RPC supplies the replay pin. */
export function bootstrapFinality(
  replayBytes: Uint8Array,
  expectedSha256: string,
  previousTrust?: FinalityTrust,
): {
  trust: FinalityTrust;
  epochs: FinalityBundle["epochs"];
  audit: FinalityBootstrapAudit;
};
