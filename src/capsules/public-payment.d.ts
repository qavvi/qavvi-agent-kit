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
