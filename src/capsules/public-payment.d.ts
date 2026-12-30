import type { SolanaCapsule } from "./solana.js";

interface PublicTransfer {
  readonly signature: string;
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
  readonly feeLamports: 5000;
  readonly network: "mainnet-beta";
  readonly slot: number;
  readonly blockhash: string;
  readonly transactionIndex: number;
  readonly messageSha256: string;
  readonly walletSignature: "Ed25519";
  readonly finalitySource: "solana-rpc";
  readonly consensusVerified: false;
  readonly preSigningReviewVerified: false;
  readonly authorizesSigning: false;
}

export interface PublicPaymentAudit {
  readonly version: "qavvi-public-payment-audit-v1";
  readonly signature: string;
  readonly slot: number;
  readonly transactionIndex: number;
  readonly blockhash: string;
  readonly publicSalt: string;
  readonly capsule: SolanaCapsule;
}

/** Reads a finalized single-instruction v0 SOL transfer. No hardware request. */
export function inspectPublicPayment(options: {
  readonly signature: string;
}): Promise<PublicTransfer & {
  readonly scope: "public-transfer";
  readonly hardwareVerified: false;
}>;

/** Creates fresh public evidence for an already settled transaction. */
export function createPublicPaymentAudit(options: {
  readonly signature: string;
}): Promise<PublicPaymentAudit>;

/** Rechecks hardware evidence and RPC observations against an independent signature. */
export function verifyPublicPaymentAudit(options: {
  readonly expectedSignature: string;
  readonly audit: unknown;
}): Promise<PublicTransfer & {
  readonly scope: "post-settlement-audit";
  readonly hardwareVerified: true;
  readonly auditSignature: "ML-DSA-65";
  readonly issuedAt: number;
  readonly commitment: string;
}>;

/** A normalized public observation, separate from a hardware audit or private approval. */
export interface PublicPaymentRecord {
  readonly version: "qavvi-public-payment-record-v1";
  readonly genesisHash: string;
  readonly transaction: {
    readonly version: 0;
    readonly slot: number;
    readonly transactionIndex: number;
    readonly transaction: readonly [string, "base64"];
    readonly meta: {
      readonly err: null;
      readonly fee: 5000;
      readonly preBalances: readonly number[];
      readonly postBalances: readonly number[];
    };
  };
  readonly status: {
    readonly context: { readonly slot: number };
    readonly value: readonly [{
      readonly slot: number;
      readonly err: null;
      readonly confirmations: null;
      readonly confirmationStatus: "finalized";
    }];
  };
  readonly block: {
    readonly slot: number;
    readonly blockhash: string;
    readonly signatures: readonly string[];
  };
}

/** Caller-approved public SOL transfer. The network fee is separate. */
export interface PublicSolOrder {
  readonly sender: string;
  readonly recipient: string;
  /** Exact positive decimal lamports, without leading zeros. */
  readonly lamports: string;
}

/** Inclusive bounds on the RPC-reported transfer slot. Both must be positive safe integers. */
export interface PublicPaymentSlotWindow {
  readonly firstSlot: number;
  readonly lastSlot: number;
}

type PublicOrderOptions =
  | { readonly expectedSolTransfer?: PublicSolOrder; readonly paymentSlotWindow?: never }
  | { readonly expectedSolTransfer: PublicSolOrder; readonly paymentSlotWindow: PublicPaymentSlotWindow };

export interface PublicPaymentReplay extends Omit<PublicTransfer, "finalitySource"> {
  readonly scope: "archived-public-transfer";
  /** Present only if the caller supplied an order and the signed transfer matched. */
  readonly solTransferMatched?: true;
  /** Present only when the reported transfer slot satisfies the caller's invoice bounds. */
  readonly reportedSlotInWindow?: true;
  readonly finalitySource: "archived-solana-rpc";
  readonly hardwareVerified: false;
  readonly authorizesCredit: false;
  readonly recordSha256: string;
  readonly digestChecked: boolean;
  readonly statusContextSlot: number;
  readonly blockSignaturesSha256: string;
  readonly preBalances: readonly number[];
  readonly postBalances: readonly number[];
}

export interface PublicPaymentComparison {
  /** Checks the signed terms in both records. Check matches separately for RPC agreement. */
  readonly solTransferMatched?: true;
  /** Present only when both records agree and satisfy the caller's invoice bounds. */
  readonly reportedSlotInWindow?: true;
  readonly matches: boolean;
  readonly identicalBytes: boolean;
  readonly differences: readonly (
    "messageSha256" | "slot" | "blockhash" | "transactionIndex" |
    "blockSignaturesSha256" | "preBalances" | "postBalances"
  )[];
  readonly record: PublicPaymentReplay;
  readonly reference: PublicPaymentReplay;
  readonly independentSourcesVerified: false;
  readonly consensusVerified: false;
  readonly authorizesCredit: false;
  readonly authorizesSigning: false;
}

/** Four public mainnet RPC reads. No hardware request or signing. */
export function capturePublicPaymentRecord(options: {
  readonly signature: string;
}): Promise<PublicPaymentRecord>;

/** Original UTF-8 JSON result values, without the RPC envelopes. Runs offline. */
export function importPublicPaymentRecord(options: {
  readonly expectedSignature: string;
  readonly genesis: Uint8Array;
  readonly transaction: Uint8Array;
  readonly status: Uint8Array;
  readonly block: Uint8Array;
}): PublicPaymentRecord;

/** Verify original UTF-8 file bytes offline with a separately obtained signature. */
export function replayPublicPaymentRecord(options: PublicOrderOptions & {
  readonly expectedSignature: string;
  readonly record: Uint8Array;
  readonly expectedSha256?: string;
}): PublicPaymentReplay;

/** Optionally pin both original files. Agreement cannot establish independent sources. */
export function comparePublicPaymentRecords(options: PublicOrderOptions & {
  readonly expectedSignature: string;
  readonly record: Uint8Array;
  readonly reference: Uint8Array;
} & (
  | { readonly expectedSha256?: never; readonly expectedReferenceSha256?: never }
  | { readonly expectedSha256: string; readonly expectedReferenceSha256: string }
)): PublicPaymentComparison;

/** Compact JSON envelope. Preserve the exact bytes and pin their SHA-256 separately. */
export interface PublicPaymentBundle {
  readonly version: "qavvi-public-payment-bundle-v1";
  readonly record: string;
  readonly audit: string;
  readonly collateral: string;
}

export interface VerifiedPublicPaymentBundle extends Omit<PublicPaymentReplay,
  "scope" | "hardwareVerified" | "digestChecked"> {
  readonly scope: "archived-post-settlement-audit";
  readonly hardwareVerified: true;
  readonly auditSignature: "ML-DSA-65";
  readonly issuedAt: number;
  readonly commitment: string;
  readonly bundleSha256: string;
  readonly auditSha256: string;
  readonly collateralSha256: string;
  readonly referenceChecked: boolean;
  /** Present only when a second record was compared. */
  readonly referenceSha256?: string;
  /** True when the original reference bytes matched a caller-supplied digest. */
  readonly referenceDigestChecked?: boolean;
  /** Different bytes do not establish independent sources. */
  readonly referenceIdenticalBytes?: boolean;
  readonly independentSourcesVerified: false;
}

/** Checks original public files and retrieves current Intel verification data only. */
export function createPublicPaymentBundle(options: {
  readonly expectedSignature: string;
  readonly record: Uint8Array;
  readonly audit: Uint8Array;
}): Promise<PublicPaymentBundle>;

/** Replays an archived public audit offline using the current clock and SDK trust pins. */
export function verifyPublicPaymentBundle(options: PublicOrderOptions & {
  readonly expectedSignature: string;
  readonly bundle: Uint8Array;
  readonly expectedSha256: string;
} & (
  | { readonly reference?: Uint8Array; readonly expectedReferenceSha256?: never }
  | { readonly reference: Uint8Array; readonly expectedReferenceSha256?: string }
)): Promise<VerifiedPublicPaymentBundle>;
