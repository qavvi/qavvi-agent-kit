/** Finalized snapshot from one RPC bank. Token balances are raw decimal
 * strings. A missing token account is null, an empty token account is "0". */
export interface VaultAccounts {
  readonly slot: number;
  readonly status: "absent" | "ready" | "retired";
  /** Null for an absent vault. A retired vault retains its last nonce. */
  readonly nonce: string | null;
  readonly payerLamports: string;
  readonly vaultLamports: string;
  readonly source: string | null;
  readonly destination: string | null;
  readonly payerWsol: string | null;
  readonly payerUsdc: string | null;
}

/** Reads public account addresses at a single finalized bank. Supply a
 * previously verified program ID and a slot at least as new as that check.
 * This does not independently authenticate the RPC or deployment. */
export function inspectVaultAccounts(options: {
  readonly programId: string;
  readonly publicKey: Uint8Array;
  readonly feePayer: string;
  readonly minContextSlot: number;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<VaultAccounts>;
