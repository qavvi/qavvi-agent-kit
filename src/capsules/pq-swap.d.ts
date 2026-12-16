import type { HardwareVerifier } from "./solana.js";
import type { SwapPolicy } from "./swap.js";
import type { PrivateSolanaReview } from "./review.js";
import type { DevnetSwapQuote, DevnetQuoteConnection } from "./quote.js";
import type {
  DevnetPqSwapTerms,
  SettledDevnetPqSwap,
} from "./pq-settlement.js";

export const vectorProgram: "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
type MaybePromise<T> = T | PromiseLike<T>;
type Intent = Omit<DevnetPqSwapTerms, "signature">;
export interface VectorProof {
  readonly version: "qavvi.devnet.vector.ml-dsa-44.v1";
  readonly publicKey: string;
  readonly nonce: string;
  readonly validUntil: number;
  readonly feePayer: string;
  readonly policy: SwapPolicy;
  readonly blockhash: string;
}
export interface PqHardwareReview {
  readonly review: PrivateSolanaReview<SwapPolicy>;
  readonly workerPin: string;
  readonly verifyHardware: HardwareVerifier;
  readonly expectedChallenge: string;
}
export type PqApproval = Intent & {
  readonly scheme: "ML-DSA-44";
  readonly network: "devnet";
  readonly expiresAt: number;
  readonly validUntil: number;
  readonly reviewId: string;
};
export interface SignedDevnetPqSwap {
  readonly proof: VectorProof;
  readonly signedTransaction: Uint8Array;
}
/** ML-DSA-44 Vector PDA derived from 1312 raw public key bytes. */
export function deriveDevnetVector(publicKey: Uint8Array): string;
/** Unsigned devnet registration. Check rent, program and all message bytes before signing. */
export function createDevnetVectorRegistration(input: {
  publicKey: Uint8Array;
  feePayer: string;
  recentBlockhash: string;
}): { message: Uint8Array; authority: string };
/** Validate and append the Ed25519 trailer. This does not approve the instructions. */
export function attachDevnetFeeSignature(input: {
  message: Uint8Array;
  signature: Uint8Array;
  feePayer: string;
}): Uint8Array;
/** Authorize an exact devnet instruction after TDX review. Does not sign fees or send. */
export function authorizeDevnetPqSwap(
  input: PqHardwareReview & {
    readonly quote: DevnetSwapQuote;
    readonly connection: DevnetQuoteConnection;
    readonly publicKey: Uint8Array;
    readonly feePayer: string;
    readonly confirm: (review: PqApproval) => MaybePromise<boolean>;
    readonly consume: (
      challenge: string,
      expiresAt: number,
    ) => MaybePromise<boolean>;
    readonly sign: (payload: Uint8Array) => MaybePromise<Uint8Array>;
    readonly fetch?: typeof fetch;
  },
): Promise<{
  message: Uint8Array;
  proof: VectorProof;
  expiresAt: number;
  terms: Intent;
}>;
/** Check the ML-DSA approval and Ed25519 envelope locally, independently of settlement. */
export function inspectDevnetPqSwap(
  input: SignedDevnetPqSwap,
): DevnetPqSwapTerms & {
  readonly validUntil: number;
  readonly scheme: "ML-DSA-44";
  readonly network: "devnet";
  readonly message: Uint8Array;
};
/** Match the signed bytes and movements to finalized devnet data. A matching private
 * review is additionally required to report hardwareVerified. */
export function verifyDevnetPqSwap(
  input: SignedDevnetPqSwap & {
    readonly fetch?: typeof fetch;
    readonly hardwareReview?: PqHardwareReview;
  },
): Promise<
  SettledDevnetPqSwap & {
    readonly scheme: "ML-DSA-44";
    readonly validUntil: number;
    readonly hardwareVerified: boolean;
  }
>;
