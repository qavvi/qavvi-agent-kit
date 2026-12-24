import type {
  LaunchGuardPolicy,
  LaunchGuardCondition,
  LaunchGuardInstruction,
} from "./launch-guard/index.mjs";

export interface GuardedSaleTerms {
  readonly buyer: string;
  readonly seller: string;
  /** Payment and token quantities must be positive decimal strings in raw units. */
  readonly lamports: string;
  readonly amount: string;
  readonly decimals: number;
  readonly blockhash: string;
}

export type GuardedSaleInstruction = Omit<LaunchGuardInstruction, "program"> & {
  readonly program: string;
};

/** An assertion, SOL payment and token transfer in this exact order. */
export function guardedSaleInstructions(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  terms: GuardedSaleTerms,
): readonly [
  LaunchGuardInstruction,
  GuardedSaleInstruction,
  GuardedSaleInstruction,
];

/** Unsigned legacy wire. Sign bytes 129 onward. Buyer at offset 1, seller at 65. */
export function buildGuardedSale(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  terms: GuardedSaleTerms,
): Uint8Array;

/** Verify both signatures and the complete expected wire. Does not prove settlement. */
export function verifyGuardedSale(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  terms: GuardedSaleTerms,
  wire: Uint8Array,
): true;

export interface GuardedSalePair {
  readonly buyer: Uint8Array;
  readonly seller: Uint8Array;
}
/** Use ML-DSA-44 signer addresses and matching public keys. Offline format rehearsal only. */
export function guardedSaleV2Challenge(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  terms: GuardedSaleTerms,
  publicKeys: GuardedSalePair,
): {
  message: Uint8Array;
  buyerContext: Uint8Array;
  sellerContext: Uint8Array;
};
export function assembleGuardedSaleV2(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  terms: GuardedSaleTerms,
  publicKeys: GuardedSalePair,
  signatures: GuardedSalePair,
): Uint8Array;
export function verifyGuardedSaleV2(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  terms: GuardedSaleTerms,
  publicKeys: GuardedSalePair,
  wire: Uint8Array,
): true;
