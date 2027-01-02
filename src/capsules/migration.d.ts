import type { EdgenetSettlement, EdgenetSettlementInput } from "./edgenet-settlement.js";

export type MigrationNetwork = "edgenet" | "mainnet-beta";
interface ReadOptions {
  /** Use only a trusted fetch implementation. RPC hosts and methods are fixed. */
  readonly fetch?: typeof globalThis.fetch;
}

export interface MigrationReadiness {
  readonly network: MigrationNetwork;
  readonly genesisHash: string;
  readonly version: string;
  readonly slot: number;
  readonly reserveLamports: string;
  readonly featureId: string | null;
  readonly activationSlot: number | null;
  readonly status:
    | "edgenet-test-only"
    | "edgenet-feature-inactive"
    | "mainnet-feature-unpinned";
  readonly canPlan: boolean;
  readonly broadcastSupported: false;
}

/** Read-only cluster and feature check. The development gate cannot enable mainnet. */
export function inspectMigrationReadiness(
  options: ReadOptions & {
    readonly network: MigrationNetwork;
  },
): Promise<MigrationReadiness>;

export interface MigrationIntent {
  readonly network: MigrationNetwork;
  /** Existing Ed25519 wallet paying for the legacy transfer. */
  readonly source: string;
  /** Independently obtained canonical ML-DSA-44 address. */
  readonly destination: string;
  /** Destination public key. Never supply a private key. */
  readonly publicKey: Uint8Array;
  /** Positive base-10 integer amount of native SOL in lamports. */
  readonly lamports: string;
  readonly maxFeeLamports: string;
}

/** Ask the receiving wallet to sign challenge using ML-DSA-44 and context.
 * The result proves destination key possession only. */
export function createMigrationChallenge(intent: MigrationIntent): Readonly<{
  challenge: Uint8Array;
  context: Uint8Array;
  /** Epoch milliseconds. */
  expiresAt: number;
}>;

export interface SolMigrationPlan extends MigrationIntent {
  readonly network: "edgenet";
  readonly genesisHash: string;
  readonly feeLamports: string;
  readonly reserveLamports: string;
  readonly sourceAfterLamports: string;
  readonly destinationAfterLamports: string;
  /** Unsigned Solana legacy message. Keep an independent copy for verification. */
  readonly message: Uint8Array;
  readonly slot: number;
  readonly lastValidBlockHeight: number;
  readonly recentBlockhash: string;
  readonly proofExpiresAt: number;
  readonly format: "legacy";
  readonly sourceScheme: "Ed25519";
  readonly destinationScheme: "ML-DSA-44";
  readonly destinationProofVerified: true;
  readonly broadcastSupported: false;
}

/** Checks ownership, activation, accounts, fees and rent. Throws on mainnet.
 * No signatures, transfers or RPC writes are performed. */
export function planSolMigration(
  input: MigrationIntent &
    ReadOptions & {
      readonly challenge: Uint8Array;
      readonly proof: Uint8Array;
    },
): Promise<Readonly<SolMigrationPlan>>;

/** Retain both independently of the transaction record. */
export interface SolMigrationExpected {
  readonly plan: SolMigrationPlan;
  readonly signature: string;
}

export type SolMigrationSettlement<Finalized extends boolean> = {
  readonly network: "edgenet";
  readonly slot: number;
  readonly signature: string;
  readonly source: string;
  readonly destination: string;
  readonly lamports: string;
  readonly feeLamports: string;
  /** True only for a fresh RPC read at finalized commitment. Requires RPC trust. */
  readonly finalized: Finalized;
};

/** Offline check of one base64 getTransaction result encoded as UTF-8 JSON
 * (up to 32 KiB, without the JSON-RPC envelope). Cannot establish finality. */
export function inspectSolMigrationSettlement(
  bytes: Uint8Array,
  expected: SolMigrationExpected,
): SolMigrationSettlement<false>;

export interface SolMigrationPair {
  readonly funding: SolMigrationSettlement<false>;
  readonly native: EdgenetSettlement<false>;
  readonly fundingIndex: number | null;
  readonly nativeIndex: number | null;
  /** Reported order across slots or within one slot. */
  readonly order: "later-slot" | "later-index";
  /** Native payer's opening balance minus the funded account's closing balance. */
  readonly balanceChangeLamports: string;
  readonly finalized: false;
}

/** Check two original getTransaction result files offline (UTF-8 JSON,
 * 32 KiB each). Missing same-slot positions throw QAVVI_ORDER_UNKNOWN.
 * Matching balances cannot establish fund provenance or chain finality. */
export function inspectSolMigrationPair(
  fundingBytes: Uint8Array,
  nativeBytes: Uint8Array,
  expected: {
    readonly funding: SolMigrationExpected;
    readonly native: EdgenetSettlementInput;
  },
): SolMigrationPair;

/** Original terms required for offline replay. Retain these independently of the RPC. */
export type SolMigrationApprovalPlan = Pick<SolMigrationPlan,
  | "network" | "genesisHash" | "source" | "destination" | "publicKey" | "message"
  | "recentBlockhash" | "lamports" | "feeLamports" | "maxFeeLamports" | "slot"
>;

/** Verify both original records offline and propose a v1 file for operator review.
 * This neither signs nor saves anything. Pin the returned digest independently. */
export function createSolMigrationApproval(
  fundingBytes: Uint8Array,
  paymentBytes: Uint8Array,
  expected: {
    readonly funding: {
      readonly plan: SolMigrationPlan | SolMigrationApprovalPlan;
      readonly signature: string;
    };
    readonly native: EdgenetSettlementInput;
    /** Last acceptable reported payment slot, inclusive. */
    readonly lastSlot: number;
  },
): Readonly<{
  /** Exact UTF-8 file text including its final newline. */
  json: string;
  /** Lowercase SHA-256 hex digest of that text. */
  sha256: string;
  pair: SolMigrationPair;
}>;

/** Verify a finalized Edgenet transfer against a trusted plan. A missing
 * transaction at the pinned RPC throws QAVVI_NOT_FINALIZED. */
export function verifySolMigrationSettlement(
  input: ReadOptions & SolMigrationExpected,
): Promise<SolMigrationSettlement<true>>;
