import type {
  HardwareVerifier,
  SolanaCapsule,
  SolanaTransport,
  SolanaWorker,
  TransferPolicy,
} from "./solana.js";

type Awaitable<T> = T | PromiseLike<T>;

export interface PrivateNativeEdgenetReview {
  readonly version: "qavvi.edgenet.v2.system-transfer.review.v2";
  readonly nonce: string;
  readonly opening: string;
  readonly capsule: SolanaCapsule;
}

export interface NativeEdgenetEvidence {
  readonly workerPin: string;
  readonly receiptSha256: string;
  /** Unix milliseconds. Historical verification does not renew this deadline. */
  readonly expiresAt: number;
  readonly hardwareVerified: true;
  readonly scope: "system-transfer-v2-native";
}

export interface NativeEdgenetInput {
  /** Exact, unsigned 164-byte v2 System transfer. */
  readonly message: Uint8Array;
  /** Choose the wallet limits independently of the proposed transfer. */
  readonly policy: TransferPolicy;
  /** Pin the native guest independently of the transport. */
  readonly workerPin: string;
  readonly verifyHardware: HardwareVerifier;
}

export interface NativeEdgenetReviewOptions extends NativeEdgenetInput {
  readonly transport: SolanaTransport;
  readonly store: {
    /** Issue and store a fresh 32-byte lowercase hexadecimal wallet nonce. */
    issue(): Awaitable<string>;
    /** Atomically consume a live nonce before its own and the receipt's deadlines. */
    consume(nonce: string, expiresAt: number): Awaitable<boolean>;
  };
  readonly connection: {
    getGenesisHash(): Awaitable<string>;
    isBlockhashValid(
      blockhash: string,
      options: { commitment: "confirmed"; minContextSlot: number },
    ): Awaitable<{ value: boolean; context: { slot: number } }>;
  };
}

/** Guest only. The dedicated native guest cannot review other profiles. */
export function createNativeEdgenetWorker(options: {
  seed: Uint8Array;
  walletPolicy: true;
  attest(reportData: Uint8Array): Awaitable<Uint8Array>;
}): Promise<SolanaWorker>;

/** Check the native bytes, the attested review and a one-use nonce. Never signs. */
export function reviewNativeEdgenetTransfer(
  options: NativeEdgenetReviewOptions,
): Promise<{
  readonly review: PrivateNativeEdgenetReview;
  readonly evidence: NativeEdgenetEvidence;
}>;

/** Historical verification only. Keep the review and its opening private. */
export function verifyNativeEdgenetTransfer(
  options: NativeEdgenetInput & { readonly review: PrivateNativeEdgenetReview },
): Promise<NativeEdgenetEvidence>;
