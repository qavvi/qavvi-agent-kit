export { createSettlementReader } from "./order-store.js";
import type {
  CheckedPaymentOrderStatus,
  SettlementWitness,
  PaymentOrderStatus,
  PaymentOrderStore,
  SolOrderTerms,
  UsdcOrderTerms,
} from "./order-store.js";

export type {
  CheckedPaymentOrderStatus,
  SettlementWitness,
  PaymentOrderEvidence,
  PaymentOrderReconciliation,
  PaymentOrderStatus,
  PaymentSlotWindow,
  SolOrderTerms,
  SolPaymentOrder,
  UsdcOrderTerms,
  UsdcPaymentOrder,
} from "./order-store.js";

/** Structural subset of a node-postgres pool. Each database transaction leases one client. */
export interface PostgresPaymentPool {
  connect(): Promise<{
    query(
      text: string,
      values?: unknown[],
    ): Promise<{
      readonly command: string;
      readonly rows: readonly Record<string, unknown>[];
      readonly rowCount: number | null;
    }>;
    release(error?: Error | boolean): void;
  }>;
}

export interface PostgresPaymentOrderStoreOptions {
  /** Caller-owned pg.Pool connected to the provisioned writer database. */
  readonly pool: PostgresPaymentPool;
  /** When supplied, credit and reconciliation require matching evidence from both readers. */
  readonly settlementWitness?: SettlementWitness;
}

export interface PostgresPaymentOrderStore
  extends Pick<PaymentOrderStore, "create" | "verifyAndClaim" | "reconcile"> {
  /** Await a successful reservation before permitting a wallet signature. */
  readonly consume: (
    input: Parameters<PaymentOrderStore["consume"]>[0],
  ) => Promise<boolean>;

  readonly status: {
    /** Read the ledger on the primary. An unknown order returns undefined. */
    (id: string): Promise<PaymentOrderStatus | undefined>;
    /** Check the complete server-owned order and any supplied slot window. */
    (
      id: string,
      expected: SolOrderTerms | UsdcOrderTerms,
      mode?: "recovery",
    ): Promise<CheckedPaymentOrderStatus | undefined>;
  };
}

/** Node only. Synchronous setup, asynchronous operations. The caller owns shutdown. */
export function openPostgresPaymentOrderStore(
  options: PostgresPaymentOrderStoreOptions,
): PostgresPaymentOrderStore;
