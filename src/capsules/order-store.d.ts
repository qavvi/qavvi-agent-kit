import type { ReviewMainnetPaymentOptions } from "./payment-guard.js";
import type { VerifiedMainnetPayment } from "./payment-settlement.js";
import type { PrivateSolanaReview } from "./review.js";
import type { TransferPolicy } from "./solana.js";
import type { TokenPolicy } from "./token.js";
import type { ReviewMainnetUsdcPaymentOptions } from "./usdc-guard.js";
import type { VerifiedMainnetUsdcPayment } from "./usdc-settlement.js";

/** Server-controlled, read-only second RPC. It cannot replace the primary check. */
export interface SettlementWitness {
  /** Canonical HTTPS origin, without path or query. */
  readonly origin: string;
  readonly read: (
    method: "getGenesisHash" | "getTransaction",
    params: readonly unknown[],
    options: { readonly signal: AbortSignal },
  ) => Promise<unknown>;
}

/** Bound and validate JSON-RPC responses. Never use a client-provided URL. */
export function createSettlementReader(options: {
  readonly endpoint: string;
  readonly fetcher: typeof fetch;
}): SettlementWitness;

export interface PaymentOrderStoreOptions {
  /** When supplied, credit and reconciliation require matching evidence from both readers. */
  readonly settlementWitness?: SettlementWitness;
  /** Absolute path inside an owner-only POSIX directory on durable local storage. */
  readonly path: string;
  /** Explicit first provisioning only. Never set this on a regular restart. */
  readonly create?: boolean;
}

export interface PaymentSlotWindow {
  /** Inclusive positive integer mainnet slots. At most 300 eligible slots. */
  readonly firstSlot: number;
  readonly lastSlot: number;
}

interface OrderTerms {
  /** Unique authenticated merchant order ID, 1 to 128 ASCII letters, digits, hyphens or underscores. */
  readonly id: string;
  readonly sender: string;
  readonly recipient: string;
  /** Positive decimal integer string in SOL lamports, including USDC orders. */
  readonly maxFeeLamports: string;
  /** Narrow the next 300 slots after the confirmed blockhash context. */
  readonly slotWindow?: PaymentSlotWindow;
}

export interface SolOrderTerms extends OrderTerms {
  readonly asset: "SOL";
  readonly lamports: string;
}

export interface UsdcOrderTerms extends OrderTerms {
  readonly asset: "USDC";
  /** Raw units. "1000000" means 1 USDC. */
  readonly amount: string;
}

interface OrderWindow extends PaymentSlotWindow {
  readonly id: string;
  /** Exclusive Unix millisecond deadline for consuming the challenge. */
  readonly signBy: number;
  /** Exclusive Unix millisecond deadline for recording credit. */
  readonly settleBy: number;
}

export interface SolPaymentOrder extends OrderWindow {
  readonly asset: "SOL";
  readonly maxFeeLamports: string;
  readonly payment: ReviewMainnetPaymentOptions;
}

export interface UsdcPaymentOrder extends OrderWindow {
  readonly asset: "USDC";
  readonly maxFeeLamports: string;
  readonly payment: ReviewMainnetUsdcPaymentOptions;
}

export type PaymentOrderStatus = OrderWindow & {
  readonly asset: "SOL" | "USDC";
} & (
    | { readonly state: "open" | "expired" | "pending" | "reconcile" }
    | {
        readonly state: "paid";
        /** Public transaction ID, retained for reconciliation. */
        readonly signature: string;
        readonly slot: number;
        /** SOL lamports. */
        readonly fee: number;
        readonly creditedAt: number;
      }
  );

export interface PaymentOrderEvidence {
  readonly id: string;
  /** Sensitive payer disclosure. Never persist in the order ledger. */
  readonly review: PrivateSolanaReview<TransferPolicy | TokenPolicy>;
  readonly signature: string;
}

/** Only an explicit recovery read on a terms-checked, consumed and uncredited order carries the digest
 * for matching a recovery file before sharing evidence with the merchant. */
export type CheckedPaymentOrderStatus = PaymentOrderStatus & {
  readonly termsMatched: true;
  readonly recoveryDigest?: string;
};

export interface PaymentOrderReconciliation {
  /** Local state as of the final database read, including any concurrent credit. */
  readonly order: PaymentOrderStatus & {
    readonly state: "pending" | "reconcile" | "paid";
  };
  /** Historical match against the finalized record returned by mainnet RPC. */
  readonly settlement: VerifiedMainnetPayment | VerifiedMainnetUsdcPayment;
  readonly authorizesCredit: false;
}

export interface PaymentOrderStore {
  /** Reads a confirmed mainnet blockhash and persists immutable terms before returning. */
  create(input: SolOrderTerms): Promise<SolPaymentOrder>;
  create(input: UsdcOrderTerms): Promise<UsdcPaymentOrder>;
  create(
    input: SolOrderTerms | UsdcOrderTerms,
  ): Promise<SolPaymentOrder | UsdcPaymentOrder>;

  /** Connect only to the guard's single-use signing callback. */
  readonly consume: (input: {
    readonly id: string;
    readonly challenge: string;
    readonly expiresAt: number;
  }) => boolean;

  /** Read local state without rechecking RPC. Never infer non-payment from a pending order. */
  readonly status: {
    (id: string): PaymentOrderStatus | undefined;
    /** Throws if any expected terms differ or the stored window lies outside the supplied limits. */
    (
      id: string,
      expected: SolOrderTerms | UsdcOrderTerms,
      mode?: "recovery",
    ): CheckedPaymentOrderStatus | undefined;
  };

  /** Verify a private review and finalized RPC record, then durably mark this order paid once. */
  readonly verifyAndClaim: (
    input: PaymentOrderEvidence,
  ) => Promise<VerifiedMainnetPayment | VerifiedMainnetUsdcPayment>;

  /** Read-only verification of a consumed order, even after settleBy. Cannot create or authorize credit. */
  readonly reconcile: (
    input: PaymentOrderEvidence,
  ) => Promise<PaymentOrderReconciliation>;

  readonly close: () => void;
}

/** Node SQLite only. No signing, submission, automatic payment retries or external fulfillment. */
export function openPaymentOrderStore(
  options: PaymentOrderStoreOptions,
): PaymentOrderStore;
