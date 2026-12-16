import type {
  CapsuleDisclosure,
  CapsuleEnvelope,
  CapsuleManifest,
  CapsuleResponse,
  TransactionPolicy,
} from "./solana.js";

export interface HostedKeyStore {
  /** Encrypt and persist a fresh 32-byte secret, bound to the manifest ID.
   * Copy before resolving. Reject collisions. Expiry is in Unix milliseconds. */
  put(
    id: string,
    secretBytes: Uint8Array,
    expiresAt: number,
  ): Promise<void | boolean>;
  /** Atomically consume and return the decrypted key once, or null.
   * The worker overwrites the returned buffer. */
  take(id: string): Promise<Uint8Array | null>;
}

export interface HostedWorker {
  readonly fingerprint: string;
  manifest(): Promise<CapsuleManifest>;
  review(envelope: CapsuleEnvelope): Promise<CapsuleResponse>;
  close(): void;
}

/** Software reviewer of wallet-supplied limits. No hardware attestation. */
export function createHostedWorker(options: {
  /** Dedicated secret 32-byte signing seed. Never distribute to clients. */
  readonly seed: Uint8Array;
  readonly store: HostedKeyStore;
}): Promise<HostedWorker>;

export interface HostedReviewOptions {
  readonly message: Uint8Array;
  readonly policy: TransactionPolicy;
  /** Wallet-issued 32-byte nonce as lowercase hex. */
  readonly challenge: string;
  /** Independently obtained SHA-256 worker fingerprint as lowercase hex. */
  readonly workerPin: string;
  /** Defaults to https://qavvi.xyz/api/solana/v1 */
  readonly url?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly verifyHardware?: never;
}

/** Encrypt the exact policy and message to a pinned hosted software worker. */
export function reviewHostedTransaction(
  options: HostedReviewOptions,
): Promise<CapsuleDisclosure>;
