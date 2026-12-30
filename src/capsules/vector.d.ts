export type VectorScheme = "Falcon-512" | "XMSS" | "ML-DSA-44";
export type VectorKey = {
  vector: string;
  scheme: VectorScheme;
  /** Public key bytes, standard padded base64. Never supply a secret key. */
  publicKeyBase64: string;
};
export type VectorPriorState = VectorKey & {
  /** 32 bytes, base58, from the trusted state immediately before execution. */
  previousNonce: string;
} & (
    | { scheme: "XMSS"; minimumLeaf: number }
    | { scheme: "Falcon-512" | "ML-DSA-44" }
  );
export interface VectorInstruction {
  programId: string;
  accounts: string[];
  dataBase64: string;
}
export interface VectorReport<
  S extends boolean = boolean,
  B extends boolean = boolean,
> {
  transactionId: string;
  feePayer: string;
  feePayerScheme: "Ed25519";
  envelopeVerified: true;
  wireBytes: number;
  message: string;
  validUntilSlot: string;
  members: {
    vector: string;
    wallet: string;
    scheme: VectorScheme;
    authority: string;
  }[];
  before: VectorInstruction[];
  instructions: VectorInstruction[];
  migration: null | {
    vector: string;
    wallet: string;
    from: "XMSS" | "Falcon-512";
    to: "ML-DSA-44";
    publicKeyBase64: string;
  };
  signaturesChecked: S;
  instructionsBound: B;
  executionVerified: false;
  finalityVerified: false;
}
/** Check the v1 envelope and decode the declared Vector instructions. */
export function inspectVectorAuthorization(
  wire: Uint8Array,
): VectorReport<false, false>;
export interface VectorComputeReport {
  readonly transactionId: string;
  readonly slot: number;
  readonly units: number;
  readonly limit: number;
  readonly remaining: number;
  /** Combined CU of the top-level verifier instructions. */
  readonly verificationUnits: number;
  /** One row per signed instruction, including all nested calls in its cost. */
  readonly stages: readonly {
    readonly index: number;
    readonly programId: string;
    readonly stage:
      | "setup"
      | "verify"
      | "advance"
      | "passthrough"
      | "migration";
    readonly scheme: VectorScheme | null;
    readonly units: number;
  }[];
  readonly envelopeVerified: true;
  readonly signaturesChecked: false;
  readonly instructionsBound: false;
  readonly executionSource: "rpc";
  readonly executionVerified: false;
  readonly finalityVerified: false;
}
/** Profile a successful base64 getTransaction result with complete runtime logs. */
export function inspectVectorCompute(record: unknown): VectorComputeReport;
/** Authenticate the named digest against independently pinned public keys. */
export function verifyVectorSignatures(
  wire: Uint8Array,
  expected: readonly VectorKey[],
): VectorReport<true, false>;
/** Recompute the instruction digest and check signatures using trusted prior state. */
export function verifyVectorAuthorization(
  wire: Uint8Array,
  priorState: readonly VectorPriorState[],
): VectorReport<true, true>;
/** Extract prior state from a trusted base64 getAccountInfo result. No RPC call. */
export function readVectorCheckpoint(
  result: unknown,
  expectedVector: string,
): VectorHistoryState["xmss"] | VectorHistoryState["replacement"];
/**
 * Require the reported context.slot to fall within both inclusive bounds.
 * This cannot authenticate the source or order events in the same slot.
 */
export function readVectorCheckpointInWindow(
  result: unknown,
  expectedVector: string,
  slotWindow: { readonly firstSlot: number; readonly lastSlot: number },
): VectorHistoryState["xmss"] | VectorHistoryState["replacement"];
export interface VaultIntent {
  transactionId: string;
  recipient: string;
  lamports: string;
}
export interface VectorRotationReport<Bound extends boolean> {
  feePayer: string;
  feePayerScheme: "Ed25519";
  vault: string;
  settings: string;
  member: string;
  wallet: string;
  from: "XMSS";
  to: "ML-DSA-44";
  before: VaultIntent;
  rotationId: string;
  after: VaultIntent;
  signaturesChecked: true;
  rotationBound: true;
  paymentsBound: Bound;
  executionVerified: false;
  finalityVerified: false;
}

/** Compare signed digests and member migration without binding the payments. */
export function compareVectorRotation(
  before: Uint8Array,
  rotation: Uint8Array,
  after: Uint8Array,
  expected: readonly VectorKey[],
): VectorRotationReport<false>;

/** Public state immediately before each member's first action in the history. */
export interface VectorHistoryState {
  falcon: VectorPriorState & { scheme: "Falcon-512" };
  xmss: VectorPriorState & { scheme: "XMSS" };
  replacement: VectorPriorState & { scheme: "ML-DSA-44" };
}

export interface VectorRotationPolicy {
  feePayer: string;
  settings: string;
  vault: string;
  before: Pick<VaultIntent, "recipient" | "lamports">;
  after: Pick<VaultIntent, "recipient" | "lamports">;
}

/** Check the full authorization chain conditional on the supplied prior state. */
export function verifyVectorRotation(
  before: Uint8Array,
  rotation: Uint8Array,
  after: Uint8Array,
  state: VectorHistoryState,
  policy: VectorRotationPolicy,
): VectorRotationReport<true> & {
  policyMatched: true;
  priorStateVerified: false;
};

/** Expected addresses from trusted application configuration. Both limits use integer base units. */
export interface VectorSwapPolicy {
  feePayer: string;
  wallet: string;
  pool: string;
  config: string;
  inputVault: string;
  outputVault: string;
  observation: string;
  outputMint: string;
  maxInputLamports: string;
  minOutputUnits: string;
}
export function verifyVectorSwap(
  wire: Uint8Array,
  priorState: readonly VectorPriorState[],
  policy: VectorSwapPolicy,
): VectorReport<true, true> & {
  swap: {
    wallet: string;
    pool: string;
    inputLamports: string;
    outputMint: string;
    minimumOutputUnits: string;
    outputAccount: string;
  };
};

/** Bind the Falcon nonce for the first payment to a preceding authorized swap. */
export function verifyVectorHistory(
  swap: Uint8Array,
  before: Uint8Array,
  rotation: Uint8Array,
  after: Uint8Array,
  state: VectorHistoryState,
  policy: { swap: VectorSwapPolicy; rotation: VectorRotationPolicy },
): ReturnType<typeof verifyVectorRotation> & {
  swapBound: true;
  swap: ReturnType<typeof verifyVectorSwap>["swap"] & { transactionId: string };
};
