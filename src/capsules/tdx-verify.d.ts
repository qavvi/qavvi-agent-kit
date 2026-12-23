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

/** Copy exactly 64 bytes for the low-level framing check. */
export function copyReportData(data: Uint8Array): ReportBytes;

type ReportBytes = Uint8Array & { equals(other: Uint8Array): boolean };

/** Check framing and report binding only. Use createTdxVerifier for authentication. */
export function parseQuote(
  bytes: Uint8Array,
  expected: ReportBytes,
  options?: {
    readonly pins?: Iterable<readonly [keyof TdxMeasurements, ReportBytes]>;
    readonly fromDevice?: boolean;
  },
): Uint8Array;

/** Verify locally with Intel PCS or a cache of Intel-signed collateral. */
export function createTdxVerifier(options: {
  readonly measurements: TdxMeasurements;
  readonly loadCollateral?: (quote: Uint8Array) => Promise<unknown>;
}): (evidence: {
  readonly quote: Uint8Array;
  readonly reportData: Uint8Array;
}) => Promise<true>;
