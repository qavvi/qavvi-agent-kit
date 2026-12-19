/** Cluster identity to check before signing. The wire carries no genesis hash. */
export const edgenetGenesis: "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
/** Expected single-signer fee in lamports for this Edgenet profile. */
export const edgenetFee: 5000;

export interface EdgenetTransfer {
  /** Canonical ML-DSA-44 signer address, also the fee payer. */
  readonly sender: string;
  readonly recipient: string;
  readonly blockhash: string;
  /** Decimal integer string from 1 to 1000000000, excluding fees. */
  readonly lamports: string;
}

export interface EdgenetMessageInspection extends EdgenetTransfer {
  /** Hexadecimal ID derived from the message by this Edgenet build. */
  readonly transactionId: string;
}

export interface EdgenetTransferInspection extends EdgenetMessageInspection {
  readonly version: 2;
  readonly feePayer: string;
  readonly feePayerScheme: "ML-DSA-44";
  readonly messageSha256: string;
  readonly signaturesVerified: true;
}

/** Build an unsigned 164-byte v2 System transfer. */
export function buildEdgenetTransfer(input: EdgenetTransfer): Uint8Array;

/** Check unsigned message framing and transfer terms locally. */
export function inspectEdgenetMessage(
  message: Uint8Array,
): EdgenetMessageInspection;

/** Attach and verify a caller-supplied signature. Never signs or broadcasts. */
export function assembleEdgenetTransfer(input: {
  readonly message: Uint8Array;
  readonly publicKey: Uint8Array;
  /** ML-DSA-44 signature using the raw 32-byte sender address as context. */
  readonly signature: Uint8Array;
}): Uint8Array;

/** Verify the signed transfer offline. No blockhash or finality check. */
export function inspectEdgenetTransfer(
  wire: Uint8Array,
): EdgenetTransferInspection;
