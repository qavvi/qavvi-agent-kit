type Awaitable<T> = T | PromiseLike<T>;
export type TransferFormat = "legacy" | "v0";

/** Pin the cluster and accounts independently. Amounts are positive decimal u64 strings. */
export interface TransferPolicy {
  readonly genesisHash: string;
  readonly sender: string;
  readonly recipient: string;
  readonly maxLamports: string;
}

export interface TransferMessageOptions {
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
  readonly recentBlockhash: string;
  /** Defaults to legacy. Version 0 uses only static accounts. */
  readonly format?: TransferFormat;
}

export interface SolanaTransfer extends TransferMessageOptions {
  readonly format: TransferFormat;
}

/** Returns serialized message bytes without the signature vector. */
export function createTransferMessage(
  options: TransferMessageOptions,
): Uint8Array;
export function reviewTransfer(
  message: Uint8Array,
  policy: TransferPolicy,
): SolanaTransfer;

interface SealedHeader {
  readonly version: "qavvi-sealed-v1";
  readonly mode: "private-worker";
  readonly model: "qavvi/solana-transfer-v1";
  /** Unix milliseconds. */
  readonly issuedAt: number;
  /** Unix milliseconds. */
  readonly expiresAt: number;
}

export interface CapsuleManifest extends SealedHeader {
  readonly fingerprint: string;
  readonly signingKey: string;
  readonly kemKey: string;
  readonly signature: string;
}

export interface CapsuleRequest extends SealedHeader {
  readonly id: string;
  readonly manifestHash: string;
  readonly encapsulation: string;
  readonly iv: string;
  readonly ciphertext: string;
}

export interface CapsuleEnvelope {
  readonly manifest: CapsuleManifest;
  readonly request: CapsuleRequest;
}

export interface CapsuleReceipt extends SealedHeader {
  readonly id: string;
  readonly manifestHash: string;
  readonly requestHash: string;
  readonly responseHash: string;
  readonly signature: string;
}

export interface CapsuleReply {
  readonly version: "qavvi-sealed-v1";
  readonly id: string;
  readonly requestHash: string;
  readonly iv: string;
  readonly ciphertext: string;
  readonly receipt: CapsuleReceipt;
}

export interface CapsuleBinding {
  readonly commitment: string;
  readonly signature: string;
}

export interface CapsuleResponse {
  readonly reply: CapsuleReply;
  readonly binding: CapsuleBinding;
}

export interface SolanaCapsule {
  readonly version: "qavvi-solana-capsule-v1";
  readonly evidence: {
    readonly manifest: CapsuleManifest;
    readonly receipt: CapsuleReceipt;
  };
  readonly binding: CapsuleBinding;
}

export interface SolanaTransport {
  manifest(): Awaitable<CapsuleManifest>;
  review(envelope: CapsuleEnvelope): Awaitable<CapsuleResponse>;
}

export interface SolanaWorker extends SolanaTransport {
  readonly fingerprint: string;
  manifest(): Promise<CapsuleManifest>;
  review(envelope: CapsuleEnvelope): Promise<CapsuleResponse>;
  close(): void;
}

export function createSolanaWorker(options: {
  /** 32 secret bytes held only by the worker. */
  seed: Uint8Array;
  policy: TransferPolicy;
}): Promise<SolanaWorker>;

interface TransferContext {
  /** Serialized message only, without a transaction signature vector. */
  readonly message: Uint8Array;
  readonly policy: TransferPolicy;
  /** 32 random bytes issued by the verifier, encoded as lowercase hex. */
  readonly challenge: string;
  /** Independently trusted worker fingerprint. */
  readonly workerPin: string;
}

export interface ReviewSolanaTransferOptions extends TransferContext {
  readonly transport: SolanaTransport;
}

export interface CapsuleDisclosure {
  readonly capsule: SolanaCapsule;
  /** Private salt for matching the message. Keep separate from public evidence. */
  readonly opening: string;
}

export function reviewSolanaTransfer(
  options: ReviewSolanaTransferOptions,
): Promise<CapsuleDisclosure>;

export interface VerifiedCapsule {
  readonly reviewId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly commitment: string;
}

/** Checks historical evidence only. Does not authorize signing. */
export function verifySolanaCapsule(options: {
  capsule: SolanaCapsule;
  workerPin: string;
}): Promise<VerifiedCapsule>;

export interface InspectSolanaTransferOptions
  extends TransferContext,
    CapsuleDisclosure {}

export interface TransferReview extends VerifiedCapsule {
  readonly transfer: SolanaTransfer;
  readonly policy: TransferPolicy;
}

/** Checks a specific message and disclosure without consuming the challenge. */
export function inspectSolanaTransfer(
  options: InspectSolanaTransferOptions,
): Promise<TransferReview>;

/** Compatible with a trusted @solana/web3.js Connection. */
export interface SolanaConnection {
  getGenesisHash(): Awaitable<string>;
  isBlockhashValid(
    blockhash: string,
    config: { commitment: "confirmed" },
  ): Awaitable<{ readonly value: boolean }>;
}

export interface CheckBeforeSigningOptions
  extends InspectSolanaTransferOptions {
  readonly connection: SolanaConnection;
  readonly confirm: (review: TransferReview) => Awaitable<boolean>;
  /** Atomically consume an issued challenge before its deadline in Unix milliseconds. */
  readonly consume: (
    challenge: string,
    expiresAt: number,
  ) => Awaitable<boolean>;
}

export interface CheckedTransfer extends TransferReview {
  readonly message: Uint8Array;
}

export function checkBeforeSigning(
  options: CheckBeforeSigningOptions,
): Promise<CheckedTransfer>;

export interface SignReviewedTransferOptions extends CheckBeforeSigningOptions {
  /** Receives a complete unsigned wire transaction and returns the signed bytes. */
  readonly signTransaction: (unsigned: Uint8Array) => Awaitable<Uint8Array>;
}

/** Verifies the returned signature and exact message. Never broadcasts. */
export function signReviewedTransfer(
  options: SignReviewedTransferOptions,
): Promise<Uint8Array>;
