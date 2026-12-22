export interface ReadinessInstruction {
  programIndex: number;
  programId: string | null;
  /** Entries beyond the static key list refer to unresolved v0 addresses. */
  accountIndices: number[];
  dataBytes: number;
  dataBase64: string;
}

export interface ReadinessProjection {
  messageBytes: number;
  signerBytes: number;
  wireBytes: number;
  limitBytes: number;
  /** Negative when the projected wire is too large. */
  remainingBytes: number;
  fitsSizeLimit: boolean;
  assumptions: string[];
}

export interface ReadinessInspection {
  format: "legacy" | "v0" | "v1" | "v2";
  version: "legacy" | 0 | 1 | 2;
  /** First signature in base58 for legacy, v0 and v1. Edgenet message ID in hex for v2. */
  transactionId: string;
  feePayer: string;
  feePayerScheme: "ML-DSA-44" | "Ed25519";
  signaturesVerified: true;
  wireBytes: number;
  messageBytes: number;
  mlDsa44: number;
  ed25519: number;
  signers: {
    address: string;
    scheme: "ML-DSA-44" | "Ed25519";
    writable: boolean;
  }[];
  /** Encoded lifetime field. No freshness or network checks are performed. */
  lifetime: string;
  /** Present on v1 and v2. No legacy instruction semantics are inferred. */
  config: Readonly<{
    mask: number;
    priorityFeeLamports: string;
    computeUnitLimit: number;
    loadedAccountsDataSizeLimit: number;
    heapBytes: number;
  }> | null;
  instructionCount: number;
  instructions: ReadinessInstruction[];
  /** Static keys only, in the signed order. */
  accountKeys: string[];
  /** Static indices marked writable by the signed header, before runtime rules. */
  writableAccountIndices: number[];
  /** Number of v0 lookup descriptors. */
  lookupCount: number;
  unresolvedAccountCount: number;
  lookups: {
    accountKey: string;
    writableIndices: number[];
    readonlyIndices: number[];
  }[];
  /** All signers modeled as ML-DSA-44 on v2. No transaction is constructed. */
  projection: ReadinessProjection | null;
  projectionUnavailableReason: string | null;
}

/**
 * Verify transaction envelope signatures offline. Embedded authorizations need a separate check. Throws on malformed or unsupported wires,
 * including noncanonical ML-DSA-44 signer addresses. Does not authorize
 * instructions, resolve lookup tables or check settlement.
 */
export function inspectReadiness(wire: Uint8Array): ReadinessInspection;
