/** Offline only. This preview does not indicate cluster or wallet support. */
export const SIMD_0759_PREVIEW: Readonly<{
  proposal: "SIMD-0759";
  revision: "7058bab1f6cdce3dd1e33a7f7b1e9e3175daa7d5";
  layoutRevision: "1974773ff2279699b534e41934248c40a1413bfa";
  versionByte: 130;
  maxBytes: 8192;
  previewOnly: true;
  broadcastSupported: false;
}>;

export interface MlDsa44Address {
  readonly address: string;
  readonly bump: number;
  readonly canonical: boolean;
}

/** A public key only. Omit the bump for the canonical off-curve address. */
export function deriveMlDsa44Address(
  publicKey: Uint8Array,
  bump?: number,
): MlDsa44Address;

export type PreviewSigner =
  | (MlDsa44Address & {
      readonly scheme: "ML-DSA-44";
      readonly writable: boolean;
    })
  | {
      readonly scheme: "Ed25519";
      readonly address: string;
      readonly writable: boolean;
    };

export type TypedTransactionInspection = typeof SIMD_0759_PREVIEW & {
  readonly messageBytes: number;
  readonly transactionBytes: number;
  /** A local digest of the signed bytes, not a Solana transaction ID. */
  readonly messageSha256: string;
  readonly lifetime: string;
  readonly config: Readonly<{
    mask: number;
    priorityFeeLamports: string;
    computeUnitLimit: number;
    loadedAccountsDataSizeLimit: number;
    heapBytes: number;
  }>;
  readonly programs: readonly string[];
  readonly accountCount: number;
  readonly feePayer: PreviewSigner;
  readonly signers: readonly PreviewSigner[];
  readonly allMlDsa44: boolean;
  readonly signaturesVerified: true;
};

/** Check the pinned draft's framing, addresses and signatures. Throws on
 * invalid input. Does not approve instruction semantics or prove settlement. */
export function inspectTypedTransaction(
  wire: Uint8Array,
): TypedTransactionInspection;
