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

/** Verify the old wallet's finalized legacy transfer against a trusted plan.
 * Keep the plan and signature independently of the RPC. */
export function verifySolMigrationSettlement(
  input: ReadOptions & {
    readonly plan: SolMigrationPlan;
    readonly signature: string;
  },
): Promise<
  Readonly<{
    network: "edgenet";
    slot: number;
    signature: string;
    source: string;
    destination: string;
    lamports: string;
    feeLamports: string;
    finalized: true;
  }>
>;
