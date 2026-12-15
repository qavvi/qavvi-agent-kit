/** Independently approved 48-byte values as 96 lowercase hexadecimal characters. */
export interface TdxMeasurements {
  readonly mrTd: string;
  readonly rtMr0: string;
  readonly rtMr1: string;
  readonly rtMr2: string;
  readonly rtMr3: string;
  readonly mrConfigId?: string;
  readonly mrOwner?: string;
  readonly mrOwnerConfig?: string;
}

/** Worker hook. Use only inside the measured Linux TDX guest. */
export function quoteTdx(reportData: Uint8Array): Promise<Uint8Array>;

/** Node verifier hook. Fetches Intel PCS collateral and rejects on any failure. */
export function createTdxVerifier(options: {
  readonly measurements: TdxMeasurements;
}): (evidence: {
  readonly quote: Uint8Array;
  readonly reportData: Uint8Array;
}) => Promise<true>;
