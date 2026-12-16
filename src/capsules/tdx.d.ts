export { createTdxVerifier, type TdxMeasurements } from "./tdx-verify.js";

/** Worker hook. Use only inside the measured Linux TDX guest. */
export function quoteTdx(reportData: Uint8Array): Promise<Uint8Array>;
