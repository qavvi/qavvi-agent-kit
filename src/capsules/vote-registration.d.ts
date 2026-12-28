import type { FinalityRegistration } from "./finality-stake.js";
export const voteRegistrationRevision: "22a89cbdb526db9f08ec05e5cc3f813ade5e5568";
export function registrationChallenge(
  voteAccount: string,
  publicKey: Uint8Array,
): { message: Uint8Array; context: Uint8Array };
export function encodeVoteRegistration(
  voteAccount: string,
  publicKey: Uint8Array,
  proof: Uint8Array,
): Uint8Array;
export function verifyVoteRegistration(
  voteAccount: string,
  data: Uint8Array,
): {
  voteAccount: string;
  publicKey: Uint8Array;
  registration: string;
  proofVerified: true;
};
interface VoteIntentPolicy {
  readonly voteAccount: string;
  readonly withdrawer: string;
  readonly payer: string;
  readonly blockhash: string;
  readonly computeUnitLimit: number;
  readonly loadedAccountsDataSizeLimit: number;
}
export interface VoteRegistrationPolicy extends VoteIntentPolicy {
  readonly publicKey: Uint8Array;
}
export interface VoteUnregistrationPolicy extends VoteIntentPolicy {
  readonly recipient: string;
}
interface VoteIntentReport {
  revision: typeof voteRegistrationRevision;
  voteAccount: string;
  registration: string;
  withdrawer: string;
  payer: string;
  format: "v1" | "v2";
  withdrawerScheme: "Ed25519" | "ML-DSA-44";
  messageBytes: number;
  wireBytes: number;
  fits4096: boolean;
  fits8192: boolean;
  signaturesVerified: true;
  executionVerified: false;
}
/** Offline, strict single-operation verification. Supply all expected values independently. */
export function verifyVoteRegistrationTransaction(
  wire: Uint8Array,
  expected: VoteRegistrationPolicy,
): Readonly<VoteIntentReport & { proofVerified: true }>;
/** Verify signed unregistration intent only. Independently pin the expected refund recipient. */
export function verifyVoteUnregistrationTransaction(
  wire: Uint8Array,
  expected: VoteUnregistrationPolicy,
): Readonly<
  VoteIntentReport & {
    operation: "unregister";
    recipient: string;
    payerScheme: "Ed25519" | "ML-DSA-44";
    currentAuthorityVerified: false;
    refundVerified: false;
  }
>;
/** Caller supplies all otherwise eligible records after authenticating the snapshot. */
export function filterUniqueVoteKeys(
  candidates: readonly FinalityRegistration[],
): {
  eligible: string[];
  excluded: {
    voteAccount: string;
    reason: "invalid-registration" | "shared-key";
  }[];
};
