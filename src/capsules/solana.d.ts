import type { TokenPolicy, TokenTransfer, TokenConnection } from "./token.js";
import type { SwapPolicy, SolanaSwap } from "./swap.js";
export type {
  TokenPolicy,
  TokenTransfer,
  TokenConnection,
  TokenTransferOptions,
} from "./token.js";
export type { SwapPolicy, SolanaSwap, SwapMessageOptions } from "./swap.js";
export {
  associatedTokenAddress,
  createTokenTransferMessage,
  reviewTokenTransfer,
} from "./token.js";
export { createSwapMessage, reviewSwap } from "./swap.js";

export type TransactionPolicy = TransferPolicy | TokenPolicy | SwapPolicy;
export type ReviewedTransaction<P extends TransactionPolicy> =
  P extends TokenPolicy
    ? TokenTransfer
    : P extends SwapPolicy
      ? SolanaSwap
      : SolanaTransfer;

export type HardwareVerifier = (evidence: {
  readonly quote: Uint8Array;
  readonly reportData: Uint8Array;
}) => Awaitable<boolean>;
export interface HardwareAttestation {
  readonly nonce: string;
  readonly quote: string;
}
export interface AttestedManifest {
  readonly manifest: CapsuleManifest;
  readonly attestation: HardwareAttestation;
}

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
  readonly model:
    | "qavvi/solana-transfer-v1"
    | "qavvi/solana-transaction-v2"
    | "qavvi/solana-tdx-v2"
    | "qavvi/solana-tdx-wallet-v1"
    | "qavvi/solana-hosted-v1";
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
  readonly version: "qavvi-solana-capsule-v1" | "qavvi-solana-capsule-v2";
  readonly attestation?: HardwareAttestation;
  readonly evidence: {
    readonly manifest: CapsuleManifest;
    readonly receipt: CapsuleReceipt;
  };
  readonly binding: CapsuleBinding;
}

export interface SolanaTransport {
  attestedManifest?(nonce: string): Awaitable<AttestedManifest>;
  manifest(): Awaitable<CapsuleManifest>;
  review(envelope: CapsuleEnvelope): Awaitable<CapsuleResponse>;
}

export interface SolanaWorker extends SolanaTransport {
  readonly fingerprint: string;
  attestedManifest(nonce: string): Promise<AttestedManifest>;
  manifest(): Promise<CapsuleManifest>;
  review(envelope: CapsuleEnvelope): Promise<CapsuleResponse>;
  close(): void;
}

export function createSolanaWorker(
  options: {
    /** 32 secret bytes held only by the worker. */
    seed: Uint8Array;
  } & (
    | {
        policy: TransactionPolicy;
        walletPolicy?: false;
        attest?: (reportData: Uint8Array) => Awaitable<Uint8Array>;
      }
    | {
        policy?: never;
        walletPolicy: true;
        attest: (reportData: Uint8Array) => Awaitable<Uint8Array>;
      }
  ),
): Promise<SolanaWorker>;

/** Enroll a fresh key only after verifying an independently approved guest release. */
export function enrollTdxWalletWorker(options: {
  transport: SolanaTransport;
  verifyHardware: HardwareVerifier;
}): Promise<string>;

interface TransferContext<P extends TransactionPolicy = TransferPolicy> {
  /** Require hardware evidence at both the app and the wallet. */
  readonly verifyHardware?: HardwareVerifier;
  /** Serialized message only, without a transaction signature vector. */
  readonly message: Uint8Array;
  readonly policy: P;
  /** 32 random bytes issued by the verifier, encoded as lowercase hex. */
  readonly challenge: string;
  /** Independently trusted worker fingerprint. */
  readonly workerPin: string;
}

export interface ReviewSolanaTransferOptions extends TransferContext {
  readonly transport: SolanaTransport;
  readonly walletPolicy?: boolean;
}

export interface CapsuleDisclosure {
  readonly capsule: SolanaCapsule;
  /** Private salt for matching the message. Keep separate from public evidence. */
  readonly opening: string;
}

export function reviewSolanaTransfer(
  options: ReviewSolanaTransferOptions,
): Promise<CapsuleDisclosure>;

export interface ReviewSolanaTransactionOptions
  extends TransferContext<TransactionPolicy> {
  readonly transport: SolanaTransport;
  /** Encrypt the policy to the attested worker. Requires verifyHardware. */
  readonly walletPolicy?: boolean;
}

export function reviewSolanaTransaction(
  options: ReviewSolanaTransactionOptions,
): Promise<CapsuleDisclosure>;

export interface VerifiedCapsule {
  readonly hardwareVerified: boolean;
  readonly reviewId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly commitment: string;
}

/** Checks historical evidence only. Does not authorize signing. */
export function verifySolanaCapsule(options: {
  capsule: SolanaCapsule;
  workerPin: string;
  verifyHardware?: HardwareVerifier;
}): Promise<VerifiedCapsule>;

export interface InspectSolanaTransferOptions
  extends TransferContext,
    CapsuleDisclosure {}

export interface InspectSolanaTransactionOptions<
  P extends TransactionPolicy = TransactionPolicy,
> extends TransferContext<P>,
    CapsuleDisclosure {}

export function inspectSolanaTransaction<P extends TransactionPolicy>(
  options: InspectSolanaTransactionOptions<P>,
): Promise<TransferReview<P>>;

export interface TransferReview<P extends TransactionPolicy = TransferPolicy>
  extends VerifiedCapsule {
  readonly transfer: ReviewedTransaction<P>;
  readonly policy: P;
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

export interface CheckBeforeSigningOptions<
  P extends TransactionPolicy = TransferPolicy,
> extends InspectSolanaTransactionOptions<P> {
  readonly connection: SolanaConnection &
    ([P] extends [TransferPolicy] ? unknown : TokenConnection);
  readonly confirm: (review: TransferReview<P>) => Awaitable<boolean>;
  /** Atomically consume an issued challenge before its deadline in Unix milliseconds. */
  readonly consume: (
    challenge: string,
    expiresAt: number,
  ) => Awaitable<boolean>;
}

export interface CheckedTransfer<P extends TransactionPolicy = TransferPolicy>
  extends TransferReview<P> {
  readonly message: Uint8Array;
}

export function checkBeforeSigning<P extends TransactionPolicy>(
  options: CheckBeforeSigningOptions<P>,
): Promise<CheckedTransfer<P>>;

export interface SignReviewedTransferOptions<
  P extends TransactionPolicy = TransferPolicy,
> extends CheckBeforeSigningOptions<P> {
  /** Receives a complete unsigned wire transaction and returns the signed bytes. */
  readonly signTransaction: (unsigned: Uint8Array) => Awaitable<Uint8Array>;
}

/** Verifies the returned signature and exact message. Never broadcasts. */
export function signReviewedTransfer<P extends TransactionPolicy>(
  options: SignReviewedTransferOptions<P>,
): Promise<Uint8Array>;

export { createHostedWorker, reviewHostedTransaction } from "./hosted.js";
