import type {
  GuardedSaleSettlement,
  GuardedSaleSettlementInput,
} from "./guarded-settlement.mjs";
export interface GuardedOrder {
  /** Exact compact JSON. Store these bytes with no trailing newline. */
  readonly orderJson: string;
  /** Keep this digest in a separate trusted record. */
  readonly orderSha256: string;
}
export function prepareGuardedOrder(
  input: Omit<GuardedSaleSettlementInput, "record">,
): GuardedOrder;
export function verifyGuardedOrderReport(
  input: GuardedOrder & { readonly record: unknown },
): GuardedSaleSettlement;
