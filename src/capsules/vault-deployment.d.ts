/** Independently approved release pins. Never populate these from the
 * account snapshot being checked. An explicit null requires immutability. */
export interface VaultRelease {
  readonly programId: string;
  readonly codeSha256: string;
  /** Exact unpadded size of the reviewed sBPF v3 ELF. */
  readonly codeBytes: number;
  readonly upgradeAuthority: string | null;
  /** Pin to a specific deploy or upgrade when known. */
  readonly deploymentSlot?: number;
}

export interface VaultDeployment extends VaultRelease {
  /** Equality with supplied release pins at a single finalized RPC snapshot. */
  readonly verified: true;
  readonly network: "mainnet-beta";
  readonly genesisHash: string;
  readonly slot: number;
  readonly programData: string;
  readonly deploymentSlot: number;
  readonly allocatedCodeBytes: number;
  readonly transactionV1Slot: number;
  readonly sbfV3Slot: number;
}

export function inspectVaultDeployment(
  options: VaultRelease & { readonly fetch?: typeof globalThis.fetch },
): Promise<VaultDeployment>;

export interface VaultRentEstimate {
  readonly network: "mainnet-beta";
  readonly genesisHash: string;
  readonly codeBytes: number;
  readonly programLamports: string;
  readonly programDataLamports: string;
  readonly bufferLamports: string;
  readonly vaultLamports: string;
  /** Rent for a single 165-byte SPL account. */
  readonly tokenAccountLamports: string;
  /** Retained instead of the vault balance on retirement. */
  readonly tombstoneLamports: string;
  /** Program plus ProgramData, assuming exact ELF allocation. */
  readonly deploymentLamports: string;
  /** One active vault and four token accounts, WSOL and USDC for both parties. */
  readonly setupLamports: string;
  /** Deployment and setup rent for one exact-size loader-v3 deployment.
   * The temporary buffer is reused. Excludes fees, payer reserves and trade funds. */
  readonly peakLamports: string;
}

export function estimateVaultRent(options: {
  readonly codeBytes: number;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<VaultRentEstimate>;
