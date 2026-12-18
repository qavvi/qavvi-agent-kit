export interface VaultSettlementExpected {
  /** Independently pinned program address. Verification does not audit the deployed binary or upgrade authority. */
  readonly programId: string;
  /** Pinned ML-DSA-44 authority, 1,312 bytes. */
  readonly publicKey: Uint8Array;
  readonly nonce: string;
  /** Slot of the original review, not the execution slot. */
  readonly slot: number;
  readonly validUntilSlot: number;
  /** Raw WSOL lamports. */
  readonly amountIn: string;
  /** Raw USDC units, six decimals. */
  readonly minimumAmountOut: string;
  readonly feePayer: string;
  /** Ed25519 transaction ID captured before sending. */
  readonly signature: string;
  /** Exact v1 transaction including the trailing fee signature. */
  readonly signedTransaction: Uint8Array;
  /** Positive integer string. Applied only when checking actual settlement. */
  readonly maxFeeLamports: string;
}

export interface InspectedVaultTransaction {
  readonly kind: "raydium-swap";
  readonly network: "mainnet-beta";
  readonly programId: string;
  readonly signature: string;
  readonly feePayer: string;
  readonly digest: string;
  readonly vault: string;
  readonly source: string;
  readonly destination: string;
  readonly inputVault: string;
  readonly outputVault: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputDecimals: 9;
  readonly outputDecimals: 6;
  readonly pool: string;
  readonly amountIn: string;
  readonly minimumAmountOut: string;
  readonly nonce: string;
  readonly reviewSlot: number;
  readonly validUntilSlot: number;
}

export interface VaultSettlement<Finalized extends boolean>
  extends InspectedVaultTransaction {
  readonly slot: number;
  readonly fee: number;
  readonly amountOut: string;
  /** True only for a fresh RPC read at finalized commitment. RPC honesty is required. */
  readonly finalized: Finalized;
}

/** Check the ML-DSA-44 approval, instruction layout, account list and Ed25519 signature locally. */
export function inspectVaultTransaction(
  expected: VaultSettlementExpected,
): InspectedVaultTransaction;
/** Compare archived getTransaction data against the signed swap offline. Cannot establish finality. */
export function inspectVaultSettlement(
  record: unknown,
  expected: VaultSettlementExpected,
): VaultSettlement<false>;
/** Read a finalized mainnet record from the fixed public RPC. A missing record throws QAVVI_NOT_FINALIZED. */
export function verifyVaultSettlement(
  expected: VaultSettlementExpected,
): Promise<VaultSettlement<true>>;
