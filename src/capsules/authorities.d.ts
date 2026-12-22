export const authorityMainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const authorityDevnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const maxAuthoritySnapshotBytes: number;

export interface AuthorityOptions {
  /** Independently chosen public account. Never infer this pin from the file. */
  readonly address: string;
  /** Defaults to Solana mainnet. */
  readonly genesisHash?: string;
  /** Minimum acceptable observed slot. In a diff this applies to the new record. */
  readonly minContextSlot?: number;
}

export type AuthorityRpc = (
  method: "getGenesisHash" | "getMultipleAccounts",
  params: unknown[],
) => Promise<unknown>;

export interface AuthorityAccount {
  readonly owner: string;
  readonly executable: boolean;
  readonly space: number;
  readonly data: readonly [string, "base64"];
}

/** Unsigned public account observation. Does not prove chain state. */
export interface AuthoritySnapshot {
  readonly version: 1;
  readonly address: string;
  readonly genesisHash: string;
  readonly slot: number;
  readonly account: AuthorityAccount;
  readonly programData: AuthorityAccount | null;
}

export interface AuthorityEntry {
  readonly role: string;
  readonly address: string | null;
}

interface Observation {
  readonly address: string;
  readonly genesisHash: string;
  readonly slot: number;
  readonly owner: string;
  readonly authorities: readonly AuthorityEntry[];
  /** Pointers to linked records, distinct from keys with signing power. */
  readonly references: readonly AuthorityEntry[];
  readonly extensions: readonly string[];
  readonly opaqueExtensions: readonly {
    readonly type: number;
    readonly sha256: string;
  }[];
  readonly warnings: readonly string[];
  /** Coverage of authority fields in this record, never a safety rating. */
  readonly complete: boolean;
  readonly consensusVerified: false;
}

export type AuthorityReport = Observation &
  (
    | {
        readonly kind: "program";
        readonly programData: string;
        readonly deployedSlot: number;
        /** The entire allocated region after the 45-byte header, including padding. */
        readonly codeBytes: number;
        readonly codeSha256: string;
      }
    | {
        readonly kind: "mint";
        readonly supply: string;
        readonly decimals: number;
      }
    | {
        readonly kind: "multisig";
        readonly threshold: number;
        readonly members: readonly string[];
      }
  );

export interface AuthorityDiff {
  readonly beforeSlot: number;
  readonly afterSlot: number;
  readonly complete: boolean;
  readonly changed: boolean;
  /** A change to supply alone does not count as authority drift. */
  readonly supplyChanged: boolean;
  readonly changes: readonly {
    readonly field: string;
    readonly before: string | null;
    readonly after: string | null;
    readonly beforePresent: boolean;
    readonly afterPresent: boolean;
  }[];
}

/** Bounded HTTPS reader for the two required read-only methods. */
export function authorityRpc(
  fetcher?: typeof globalThis.fetch,
  endpoint?: string,
  signal?: AbortSignal,
): AuthorityRpc;
export function readAuthorities(
  options: AuthorityOptions & { rpc: AuthorityRpc },
): Promise<{ snapshot: AuthoritySnapshot; report: AuthorityReport }>;
export function inspectAuthorities(
  snapshot: unknown,
  options: AuthorityOptions,
): AuthorityReport;
/** Project a freshly decoded report to the fields compared by diffAuthorities. */
export function authorityInventory(
  report: AuthorityReport,
): Map<string, string | null>;
export function diffAuthorities(
  before: unknown,
  after: unknown,
  options: AuthorityOptions,
): AuthorityDiff;
/** One finalized RPC observation. Returns distinct target accounts in first-seen order. */
export function readAuthorityBatch(
  options: Omit<AuthorityOptions, "address"> & {
    addresses: readonly string[];
    rpc: AuthorityRpc;
  },
): Promise<Array<{ snapshot: AuthoritySnapshot; report: AuthorityReport }>>;
