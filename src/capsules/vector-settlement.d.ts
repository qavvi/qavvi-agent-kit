import type {
  VectorPriorState,
  VectorScheme,
  VectorSwapPolicy,
} from "./vector.js";

/** Trusted inputs from the application. Supply these separately from RPC metadata. */
export interface VectorSwapSettlementInput {
  /** The exact signed transaction, including its v1 fee payer signature. */
  readonly wire: Uint8Array;
  /** Trusted Vector public key and nonce immediately before this swap. */
  readonly priorState: readonly VectorPriorState[];
  readonly policy: VectorSwapPolicy;
  /** Expected mint precision. All reported token amounts remain raw base units. */
  readonly outputDecimals: number;
  /** Positive decimal u64. Applies to base and priority fees together. */
  readonly maxFeeLamports: string;
  /** Positive decimal u64. Includes network fee and funding of both new accounts. */
  readonly maxPayerDebitLamports: string;
}

export interface VectorSwapSettlement<Live extends boolean = boolean> {
  readonly transactionId: string;
  readonly slot: number;
  readonly validUntilSlot: string;
  readonly feePayer: string;
  readonly feePayerScheme: "Ed25519";
  readonly vector: string;
  readonly scheme: VectorScheme;
  readonly wallet: string;
  readonly pool: string;
  readonly inputMint: "So11111111111111111111111111111111111111112";
  readonly inputAccount: string;
  readonly inputVault: string;
  readonly inputLamports: string;
  readonly outputMint: string;
  readonly outputAccount: string;
  readonly outputVault: string;
  readonly outputDecimals: number;
  readonly minimumOutputUnits: string;
  /** Observed increase in the destination ATA, in base units. */
  readonly outputUnits: string;
  readonly feeLamports: string;
  /** Full fee payer debit, including account funding. */
  readonly payerDebitLamports: string;
  /** Net Vector wallet debit after recovering temporary account rent. Negative for a net credit. */
  readonly walletDebitLamports: string;
  readonly inputAccountRentLamports: string;
  /** Zero when the destination already existed. */
  readonly outputAccountRentLamports: string;
  readonly outputAccountCreated: boolean;
  readonly signaturesChecked: true;
  readonly instructionsBound: true;
  readonly balancesMatched: true;
  readonly innerInstructionsMatched: true;
  readonly executionSource: "rpc";
  /** True only for a direct finalized query to the devnet RPC. */
  readonly rpcFinalized: Live;
  readonly executionVerified: false;
  readonly finalityVerified: false;
}

/** Compare a base64 getTransaction result to independently supplied bytes and policy, offline. */
export function inspectVectorSwapSettlement(
  record: unknown,
  expected: VectorSwapSettlementInput,
): VectorSwapSettlement<false>;

/** Verify authorization locally and compare a finalized observation from Solana devnet. */
export function verifyVectorSwapSettlement(
  expected: VectorSwapSettlementInput,
  /** Optional trusted transport for tests. Never receives a signing key or prior state. */
  fetcher?: typeof globalThis.fetch,
): Promise<VectorSwapSettlement<true>>;
