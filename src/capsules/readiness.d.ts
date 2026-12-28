import type { ReadinessInspection } from "./readiness-inspect.js";
import type { SignerBudget } from "./benchmark.js";
export * from "./readiness-inspect.js";
export * from "./readiness-simulate.js";
export * from "./readiness-execution.js";
export interface ReadinessPolicy {
  /** Bytes left after migrating every signer to ML-DSA-44. */
  minFreeBytes?: number;
  requireMlDsa44?: boolean;
  /** Require an actual ML-DSA-44 fee payer. Other signers may use Ed25519. */
  requireMlDsa44Payer?: boolean;
  /** Independently obtained ID. Throws on mismatch, including an explicitly
   * undefined value. Matching the signed envelope does not verify execution. */
  expectedTransactionId?: string;
  /** Match the verified first signer to an independent base58 address.
   * Throws on a mismatch or an explicitly missing value. No authority lookup. */
  expectedFeePayer?: string;
  /** One scheme per verified position, payer first. ML-DSA-44 cannot downgrade. */
  signerPlan?: readonly ReadinessInspection["feePayerScheme"][];
}
/** Local signer and projected size policy. Passing does not prove execution or network support. */
export function assessReadiness(
  wire: Uint8Array,
  policy?: ReadinessPolicy,
): {
  inspection: ReadinessInspection;
  policy: ReadinessPolicy & { minFreeBytes: number; requireMlDsa44: boolean };
  /** Optional estimate only. The plan never changes passesPolicy. */
  signerPlan?: {
    feePayerScheme: ReadinessInspection["feePayerScheme"];
    mlDsa44: number;
    ed25519: number;
    /** Null when inspection.projectionUnavailableReason describes a layout issue. */
    projection: SignerBudget | null;
  };
  issues: (
    | "projection-unavailable"
    | "over-limit"
    | "insufficient-room"
    | "ed25519-present"
    | "payer-not-ml"
  )[];
  passesPolicy: boolean;
};
/** Returns only a supported single System transfer's test amount or null. */
export function rehearsalAmount(wire: Uint8Array): number | null;
