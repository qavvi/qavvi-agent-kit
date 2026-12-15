export interface CapsuleStore {
  /** Issue a 32-byte lowercase hex challenge with a 90-second lifetime. */
  readonly issue: () => string;
  /** Atomically consume a live challenge once. Both deadlines apply, in Unix milliseconds. */
  readonly consume: (challenge: string, expiresAt: number) => boolean;
  readonly close: () => void;
}

/** Requires node:sqlite and an absolute file path in a private, owner-only POSIX directory. */
export function openCapsuleStore(path: string): CapsuleStore;
