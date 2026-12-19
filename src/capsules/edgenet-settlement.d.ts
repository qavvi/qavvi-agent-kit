import type { edgenetFee, EdgenetTransferInspection } from "./edgenet.js";

/** Pin the approved transfer independently of the RPC record. */
export interface EdgenetSettlementInput {
  readonly transactionId: string;
  readonly wire: Uint8Array;
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
}

export interface EdgenetSettlement<
  Finalized extends boolean = boolean,
> extends EdgenetTransferInspection {
  readonly slot: number;
  readonly feeLamports: typeof edgenetFee;
  /** Total payer debit, including the fee. */
  readonly payerDebitLamports: number;
  readonly recipientCreditLamports: number;
  readonly finalized: Finalized;
}

/** Check a supplied getTransaction record offline, without asserting finality. */
export function inspectEdgenetSettlement(
  record: unknown,
  expected: EdgenetSettlementInput,
): EdgenetSettlement<false>;

/** Check the pinned Edgenet RPC's genesis, finalized transaction and balances. */
export function verifyEdgenetSettlement(
  expected: EdgenetSettlementInput,
): Promise<EdgenetSettlement<true>>;
