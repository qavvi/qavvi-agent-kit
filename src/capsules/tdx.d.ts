export { createTdxVerifier, type TdxMeasurements } from "./tdx-verify.js";

/** Worker hook. Use only inside the measured Linux TDX guest. */
export function quoteTdx(reportData: Uint8Array): Promise<Uint8Array>;

/** Strip guest padding and check report binding. Use createTdxVerifier to authenticate the quote. */
export function parseGuestQuote(bytes: Uint8Array, reportData: Uint8Array): Uint8Array;
