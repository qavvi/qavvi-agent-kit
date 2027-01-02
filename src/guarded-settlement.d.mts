import type {
  GuardTokenProgram,
  LaunchGuardCondition,
  LaunchGuardPolicy,
} from "./launch-guard/index.mjs";
import type { GuardedSalePair, GuardedSaleTerms } from "./guarded-sale.mjs";

export interface GuardedSaleSettlementInput {
  /** Trusted separately from the packet and reported execution. */
  readonly policy: LaunchGuardPolicy;
  readonly condition: LaunchGuardCondition;
  readonly terms: GuardedSaleTerms;
  /** Exact signed packet, including both signatures. */
  readonly wire: Uint8Array;
  /** Required for v2 typed signers. Omit this field entirely for legacy. */
  readonly publicKeys?: GuardedSalePair;
  /** Decimal u64. Use "0" only for a fee-free instruction rehearsal. */
  readonly maxFeeLamports: string;
  /** Optional independently approved, positive decimal u64 at or below the
   * ceiling. Omit for a ceiling-only check or a fee-free rehearsal. */
  readonly expectedFeeLamports?: string;
  /** Untrusted base64 getTransaction result, without the JSON-RPC envelope.
   * Supply version "legacy" or 2, a positive slot in the inclusive buyer window,
   * complete pre/post SOL and token balances, and an empty innerInstructions array.
   * Slot, lamports, fee and compute/cost units accept safe integers or decimal strings.
   * Token amounts require decimal strings. Indices and decimals require numbers.
   * An absent or null top-level transactionIndex means unknown.
   */
  readonly record: unknown;
}

export interface GuardedSaleSettlement {
  readonly evidence: "reported-balances";
  readonly signaturesChecked: true;
  readonly balancesMatched: true;
  readonly executionVerified: false;
  readonly finalityVerified: false;
  readonly custodyVerified: false;
  readonly version: "legacy" | 2;
  /** Legacy buyer signature or the kit's v2 message identifier. */
  readonly transactionId: string;
  readonly slot: number;
  /** Unsigned position reported within the slot. Omitted when unknown. Zero is valid. */
  readonly transactionIndex?: number;
  readonly buyer: string;
  readonly seller: string;
  readonly source: string;
  readonly destination: string;
  readonly guard: string;
  readonly vault: string;
  readonly mint: string;
  readonly tokenProgram: GuardTokenProgram;
  readonly amount: string;
  readonly decimals: number;
  readonly lamports: string;
  readonly feeLamports: string;
  /** Present only when the reported fee matched an exact local quote. */
  readonly exactFeeMatched?: true;
  readonly buyerDebitLamports: string;
  readonly minLocked: string;
  /** Unchanged raw vault balance. Pending withdrawals cannot be inferred. */
  readonly vaultBalance: string;
}

/** Offline reconciliation. Throws on any unsupported record or discrepancy.
 * This does not authenticate the record or establish execution, finality,
 * pending withdrawal state, or custody over the buyer's requested horizon.
 */
export function verifyGuardedSaleSettlement(
  input: GuardedSaleSettlementInput,
): GuardedSaleSettlement;
