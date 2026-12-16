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

/** Verify locally with Intel PCS or a cache of Intel-signed collateral. */
export function createTdxVerifier(options: {
  readonly measurements: TdxMeasurements;
  readonly loadCollateral?: (quote: Uint8Array) => Promise<unknown>;
}): (evidence: {
  readonly quote: Uint8Array;
  readonly reportData: Uint8Array;
}) => Promise<true>;
