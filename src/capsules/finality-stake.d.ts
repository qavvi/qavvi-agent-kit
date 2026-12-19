export interface FinalityRegistration {
  readonly voteAccount: string;
  /** Canonical PDA derived for this vote account. */
  readonly address: string;
  /** Solana Vote Program address. */
  readonly owner: string;
  /** Exactly 1316 bytes including the PQF1 tag. */
  readonly data: Uint8Array;
}

export interface FinalityValidator {
  readonly voteAccount: string;
  /** Canonical decimal u64, including zero. */
  readonly stake: string;
  /** The ML-DSA-44 key effective in this epoch, exactly 1312 bytes. */
  readonly publicKey: Uint8Array;
}

export interface FinalityEpoch {
  readonly genesisHash: string;
  /** Canonical decimal u64. */
  readonly epoch: string;
  /** Inclusive lower and upper bounds, canonical decimal u64. */
  readonly firstSlot: string;
  readonly lastSlot: string;
  /** All admitted accounts, including nonvoters. The SDK accepts up to
   * 4096 distinct vote accounts, each with a distinct key, per epoch. */
  readonly validators: readonly FinalityValidator[];
}

/** Derive the canonical SIMD-0772 draft registration PDA under the Vote Program. */
export function deriveFinalityRegistration(voteAccount: string): string;

/** Validate the owner, PDA and layout. Returns a copy of the registered key.
 * A change in epoch E is sampled at the start of E+1 for use in E+2.
 * The caller authenticates the account and determines eligibility. */
export function parseFinalityRegistration(
  input: FinalityRegistration,
): Uint8Array;

/** Decode draft instruction 21. Trailing bytes are ignored as specified.
 * This checks only the instruction data and cannot establish registration. */
export function decodeFinalityRegistrationInstruction(
  data: Uint8Array,
): Uint8Array;

/** Calculate the SDK's order-independent SHA-256 digest as lowercase hex.
 * Establish the complete admitted set and authenticate it independently before
 * pinning a digest. A digest supplied by the proof cannot establish trust. */
export function finalityEpochDigest(record: FinalityEpoch): string;

/** @internal */
export function authenticateFinalityEpoch(
  record: FinalityEpoch,
  expectedDigest: string,
): Omit<FinalityEpoch, "validators"> & {
  readonly validators: Map<string, { stake: bigint; publicKey: Uint8Array }>;
  readonly totalStake: bigint;
};
