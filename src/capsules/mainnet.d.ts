import type { MainnetSwapQuote, quoteMainnetSwap } from "./mainnet-quote.js";
export * from "./mainnet-quote.js";
export * from "./mainnet-program.js";
export * from "./vault-deployment.js";
export * from "./vault-accounts.js";
export * from "./vault-settlement.js";

/** Local signature and account checks against caller-supplied state.
 * Never treats offline evidence as on-chain nonce consumption or settlement. */
export function inspectVaultApproval(
  instruction: {
    programId: string;
    accounts: readonly string[];
    data: Uint8Array;
  },
  expected: {
    /** Trusted deployment identity. Omit only for the published fixture. */
    programId?: string;
    publicKey: Uint8Array;
    nonce: string;
    slot: number;
    validUntilSlot: number;
    amountIn: string;
    minimumAmountOut: string;
  },
): { digest: string; vault: string; source: string; destination: string };

/** Read pool state, sign locally with disposable keys and discard both keys.
 * Caps the input at 1,000,000 lamports. Returns neither a signature nor transaction bytes. */
export function rehearseMainnetSwap(
  options: Parameters<typeof quoteMainnetSwap>[0],
): Promise<{
  mode: "local-rehearsal";
  quote: MainnetSwapQuote;
  digest: string;
  validUntilSlot: number;
  authorization: "ML-DSA-44";
  feeSignature: "Ed25519";
  transactionBytes: number;
  broadcast: false;
  settled: false;
}>;
