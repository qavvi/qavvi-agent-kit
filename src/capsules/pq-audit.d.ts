import type {
  VectorComputeReport,
  VectorPriorState,
  VectorScheme,
  VectorSwapPolicy,
} from "./vector.js";

export interface QuantumAuditOptions {
  /** Independently retained signed bytes, checked for exact equality. */
  readonly expectedWire?: Uint8Array;
  /** Trusted public Vector keys and nonces immediately before execution. */
  readonly priorState?: readonly VectorPriorState[];
  /** Requires priorState. Checks signed swap terms against application policy. */
  readonly swapPolicy?: VectorSwapPolicy;
}

export interface QuantumAudit {
  readonly kind: "vector" | "native";
  readonly transactionId: string;
  readonly slot: number;
  readonly wireBytes: number;
  readonly units: number;
  readonly limit: number;
  readonly remaining: number;
  /** Null for native v2. Signature verification cost is not itemized in program CU. */
  readonly verificationUnits: number | null;
  readonly stages: VectorComputeReport["stages"] | null;
  /** Each Vector member or native signer, in signed order. */
  readonly schemes: readonly (VectorScheme | "Ed25519")[];
  readonly feePayerScheme: "Ed25519" | "ML-DSA-44";
  readonly feeLamports: string;
  readonly envelopeVerified: true;
  readonly wireMatched: boolean;
  readonly signaturesChecked: boolean;
  readonly instructionsBound: boolean;
  /** Checks signatures over instructions. Vector needs trusted priorState.
   * Does not certify the caller's intent, state history or execution. */
  readonly authorizationVerified: boolean;
  readonly swapPolicyMatched: boolean;
  /** Arithmetic for supported native transfers from RPC starting balances. */
  readonly balanceReplayVerified: boolean;
  readonly executionSource: "rpc";
  readonly executionVerified: false;
  readonly finalityVerified: false;
  /** Comparison fingerprint for similar layouts. Never an authorization digest. */
  readonly workload: string;
}

/** Check a raw base64 getTransaction result offline. No network or signing. */
export function auditQuantumTransaction(
  record: unknown,
  options?: QuantumAuditOptions,
): QuantumAudit;
