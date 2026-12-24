import type {
  FinalityBlock,
  FinalityBundle,
  FinalityProof,
  FinalityResult,
  FinalityTraceEntry,
  FinalityTrust,
} from "./finality.js";
import type { FinalityChunk, FinalityVote } from "./finality-wire.js";
import type { FinalityEpoch } from "./finality-stake.js";

export const votePeerRevision: "22a89cbdb526db9f08ec05e5cc3f813ade5e5568";

export type PeerRank = Readonly<{ identity: string; voteAccount: string }>;
export type PeerVoteSource = Readonly<{
  record: FinalityEpoch;
  /** Independently pinned finalityEpochDigest(record). */
  epochDigest: string;
  /** One authenticated QUIC identity per admitted account in this epoch. */
  rankMap: readonly PeerRank[];
  /** Independently pinned peerRankDigest(epochDigest, rankMap). */
  rankDigest: string;
  shredVersion: number;
}>;
export type PeerVotePacket = Readonly<{
  /** Base58 validator identity authenticated by the transport. */
  identity: string;
  bytes: Uint8Array;
}>;
export type PeerVoteResult =
  | { status: "pending"; evicted: boolean }
  | {
      status: "dropped";
      reason:
        | "invalid"
        | "duplicate"
        | "conflict"
        | "signature"
        | "wrong-epoch"
        | "unknown-peer";
    }
  | { status: "complete"; epoch: string; vote: FinalityVote };

export interface PeerVoteCollector {
  readonly pending: number;
  /** Discard incomplete votes and the bounded replay cache. */
  clear(): void;
  /** The caller supplies identity from authenticated QUIC, never from the
   * datagram. A complete vote has been authenticated against the epoch key.
   * Use the finality verifier to enforce unique votes and epoch continuity. */
  push(identity: string, bytes: Uint8Array): PeerVoteResult;
}

/** Qavvi's order-independent SHA-256 pin. Compute on trusted input only. */
export function peerRankDigest(
  epochDigest: string,
  rankMap: readonly PeerRank[],
): string;
/** Parse one exact v2 datagram. Authentication requires the peer identity. */
export function decodePeerVoteChunk(
  bytes: Uint8Array,
  shredVersion: number,
): Omit<FinalityChunk, "voteAccount">;
/** Supply one or up to 64 consecutive pinned epochs, at most 65,536 validators
 * in total. maxPending sets FIFO and replay cache capacities, 1 to 4096 each. */
export function createPeerVoteCollector(
  input: PeerVoteSource | readonly PeerVoteSource[],
  maxPending?: number,
): PeerVoteCollector;
/** Direct stake proof only. Requires a trusted target and both independently
 * pinned epoch digests. Supply only packets from the transport. Throws on
 * invalid evidence. A valid subquorum returns directProofVerified=false. */
export function verifyPeerVoteProof(
  input: PeerVoteSource,
  proof: Readonly<{
    next: FinalityEpoch;
    nextDigest: string;
    slot: string;
    blockId: string;
    packets: readonly PeerVotePacket[];
  }>,
): FinalityProof;

export type PeerVoteBundle = Readonly<{
  revision: typeof votePeerRevision;
  /** Ordered records from activation through the lookahead epoch. */
  epochs: FinalityBundle["epochs"];
  /** One proof per epoch, in arrival order. Datagram bytes are canonical base64. */
  proofs: readonly (FinalityBlock &
    Readonly<{
      epoch: string;
      rankMap: readonly PeerRank[];
      packets: readonly Readonly<{ identity: string; bytes: string }>[];
    }>)[];
}>;
export type PeerVoteTrust = FinalityTrust &
  Readonly<{
    revision: typeof votePeerRevision;
    /** Independently pinned in epoch order, excluding the lookahead epoch. */
    rankDigests: readonly string[];
  }>;
export type PeerVoteReplay = Readonly<{
  result: Omit<FinalityResult, "revision" | "kind" | "parentLinks"> &
    Pick<FinalityTrust, "activationEpoch" | "activationSlot" | "shredVersion"> &
    Readonly<{
      revision: typeof votePeerRevision;
      kind: "direct";
      parentLinks: 0;
      epochContinuityVerified: true;
      networkActivationVerified: false;
      transportAuthenticated: false;
    }>;
  trace: readonly (FinalityTraceEntry &
    Readonly<{
      blockId: string;
      epochDigest: string;
      nextDigest: string;
      rankDigest: string;
    }>)[];
}>;
/** Replay 1 to 64 consecutive proofs under independent pins. The target
 * must match the last proved epoch. Throws on gaps or insufficient stake. */
export function replayPeerVoteBundle(
  bundle: PeerVoteBundle,
  trust: PeerVoteTrust,
  target: FinalityBlock,
): PeerVoteReplay;
