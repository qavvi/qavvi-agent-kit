export const maxAuthorityApprovalBytes: 65536;
export const maxAuthorityPolicyBytes: 32768;
export const maxAuthorityApprovers: 10;

interface AuthorityApprovalPins {
  /** Lowercase SHA-256 of the exact, independently reviewed lock text. */
  readonly sha256: string;
  /** Expected mainnet or devnet genesis hash. */
  readonly genesisHash: string;
  /** A stable, environment-specific identifier chosen by the application. */
  readonly applicationId: string;
}

export interface AuthorityApprovalMetadata extends AuthorityApprovalPins {
  readonly sequence: number;
  /** Inclusive Unix timestamp in seconds. */
  readonly issuedAt: number;
  /** Exclusive Unix timestamp in seconds, at most 31 days after issue. */
  readonly expiresAt: number;
}

export interface AuthorityApprovalSignature {
  readonly publicKeyBase64: string;
  readonly signatureBase64: string;
}

export interface AuthorityApprovalPolicy extends AuthorityApprovalPins {
  /** Independently configured raw ML-DSA-65 public keys in canonical base64. */
  readonly publicKeys: readonly string[];
  readonly threshold: number;
  readonly minSequence: number;
  /** Defaults to the local clock. Never accept time from the approval. */
  readonly now?: number;
}

export interface VerifiedAuthorityApproval extends AuthorityApprovalMetadata {
  readonly verified: true;
  readonly algorithm: "ML-DSA-65";
  readonly purpose: "approve-solana-authority-lock";
  readonly threshold: number;
  /** Sorted SHA-256 digests of the raw public keys, in lowercase hexadecimal. */
  readonly signers: readonly string[];
  readonly consensusVerified: false;
}

/** Exact bytes to sign externally with ordinary ML-DSA-65 and an empty context. */
export function authorityApprovalBytes(
  lockText: string,
  metadata: AuthorityApprovalMetadata,
): Uint8Array;
/** Verify external signatures and package them without granting trust. */
export function assembleAuthorityApproval(
  lockText: string,
  metadata: AuthorityApprovalMetadata,
  signatures: readonly AuthorityApprovalSignature[],
): string;
/** Parse a canonical policy matching the separately pinned file digest and network. */
export function parseAuthorityApprovalPolicy(
  text: string,
  options: {
    /** SHA-256 of the exact policy file. The lock digest is inside that file. */
    readonly sha256: string;
    readonly genesisHash: string;
  },
): Omit<AuthorityApprovalPolicy, "now">;
/** Verify the exact lock, detached signatures, time window and independent policy. Throws on failure. */
export function verifyAuthorityApproval(
  lockText: string,
  approvalText: string,
  policy: AuthorityApprovalPolicy,
): VerifiedAuthorityApproval;
