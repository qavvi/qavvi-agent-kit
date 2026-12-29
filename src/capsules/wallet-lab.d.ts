import type { ReadinessPolicy } from "./readiness.js";

/** Supply the trusted @solana/kit and @solana/web3.js namespace imports.
 * Omit policy to compare the current wire alone. An explicit policy also requires
 * the all-ML-DSA-44 size projection to fit.
 * Preview APIs are checked at runtime. This keeps them out of the SDK dependencies. */
export function verifyWalletCompatibility(
  wire: Uint8Array,
  libraries: { kit: object; web3: object },
  policy?: ReadinessPolicy,
): Promise<{
  schema: "qavvi.wallet-compatibility.v1";
  wireBytes: number;
  messageBytes: number;
  signerSchemes: ("Ed25519" | "ML-DSA-44")[];
  signaturesVerified: true;
  signerOrderMatched: true;
  transactionIdMatched: true;
  exactBytesMatched: true;
  executionChecked: false;
}>;
