export interface TokenPolicy {
  readonly kind: "spl-transfer";
  readonly genesisHash: string;
  /** Wallet addresses. The SDK derives both associated token accounts. */
  readonly sender: string;
  readonly recipient: string;
  readonly mint: string;
  readonly decimals: number;
  /** Positive decimal u64 string in the smallest token denomination. */
  readonly maxAmount: string;
}

export interface TokenTransferOptions {
  readonly sender: string;
  readonly recipient: string;
  readonly mint: string;
  readonly decimals: number;
  /** Positive decimal u64 string in the smallest token denomination. */
  readonly amount: string;
  readonly recentBlockhash: string;
  readonly format?: "legacy" | "v0";
}

export interface TokenTransfer extends TokenTransferOptions {
  readonly kind: "spl-transfer";
  readonly source: string;
  readonly destination: string;
  readonly format: "legacy" | "v0";
}

/** Structural subset used by web3.js Connection.getMultipleAccountsInfoAndContext. */
interface AddressLike {
  toBase58(): string;
}
interface AccountResult {
  readonly context: { readonly slot: number };
  readonly value: readonly ({
    readonly owner: string | AddressLike;
    readonly data: Uint8Array;
    readonly executable: boolean;
  } | null)[];
}

export interface TokenConnection {
  getMultipleAccountsInfoAndContext(
    keys: AddressLike[],
    commitment: "confirmed",
  ): AccountResult | PromiseLike<AccountResult>;
}

export const TOKEN_PROGRAM_ID: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export function associatedTokenAddress(owner: string, mint: string): string;
export function normalizeTokenPolicy(value: TokenPolicy): TokenPolicy;
export function createTokenTransferMessage(
  options: TokenTransferOptions,
): Uint8Array;
export function reviewTokenTransfer(
  message: Uint8Array,
  policy: TokenPolicy,
): TokenTransfer;
export function assertTokenAccounts(
  transfer: TokenTransfer,
  connection: TokenConnection,
): Promise<number>;
