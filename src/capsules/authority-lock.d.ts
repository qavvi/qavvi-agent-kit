import type {
  AuthoritySnapshot,
  AuthorityReport,
  AuthorityRpc,
} from "./authorities.js";

export const maxAuthorityLockBytes: number;
export interface AuthorityLock {
  readonly format: "qavvi.authorities.v1";
  readonly genesisHash: string;
  readonly slot: number;
  readonly entries: readonly {
    readonly address: string;
    readonly fields: Readonly<Record<string, string | null>>;
  }[];
}

export interface AuthorityLockOptions {
  /** SHA-256 of the unmodified UTF-8 file. Keep this pin separate from untrusted input. */
  readonly sha256: string;
  readonly genesisHash?: string;
  readonly minContextSlot?: number;
}
export interface AuthorityLockCheck {
  readonly matched: boolean;
  readonly consensusVerified: false;
  readonly genesisHash: string;
  readonly baselineSlot: number;
  readonly slot: number;
  readonly addresses: string[];
  readonly incomplete: string[];
  readonly changes: {
    address: string;
    field: string;
    before: string | null;
    after: string | null;
  }[];
}

/** Build a reviewable lock from up to ten raw account snapshots in one slot. */
export function createAuthorityLock(
  snapshots: readonly unknown[],
  options: {
    addresses: readonly string[];
    genesisHash?: string;
    minContextSlot?: number;
  },
): { lock: AuthorityLock; text: string; sha256: string };
export function parseAuthorityLock(
  text: string,
  options: Pick<AuthorityLockOptions, "sha256" | "genesisHash">,
): AuthorityLock;
/** Throws on invalid input. Inspect matched before proceeding. */
export function checkAuthorityLock(
  text: string,
  snapshots: readonly unknown[],
  options: AuthorityLockOptions,
): AuthorityLockCheck;
/** Reads the pinned accounts together, after verifying the lock digest. */
export function readAuthorityLock(
  text: string,
  options: AuthorityLockOptions & { rpc: AuthorityRpc },
): Promise<{
  check: AuthorityLockCheck;
  reads: { snapshot: AuthoritySnapshot; report: AuthorityReport }[];
}>;
