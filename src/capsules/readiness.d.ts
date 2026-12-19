import type { ReadinessInspection } from "./readiness-inspect.js";
export * from "./readiness-inspect.js";
export * from "./readiness-simulate.js";
export * from "./readiness-execution.js";
export interface ReadinessPolicy {
  minFreeBytes?: number;
  requireMlDsa44?: boolean;
}
/** Local signer and projected size policy. Passing does not prove execution or network support. */
export function assessReadiness(
  wire: Uint8Array,
  policy?: ReadinessPolicy,
): {
  inspection: ReadinessInspection;
  policy: Required<ReadinessPolicy>;
  issues: (
    | "projection-unavailable"
    | "over-limit"
    | "insufficient-room"
    | "ed25519-present"
  )[];
  passesPolicy: boolean;
};
/** Returns only a supported single System transfer's test amount or null. */
export function rehearsalAmount(wire: Uint8Array): number | null;
