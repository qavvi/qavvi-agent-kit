import type {
  FinalityBlock,
  FinalityResult,
  FinalityTrust,
} from "./finality.js";
export interface FinalityClientOptions {
  /** Operator-configured HTTPS origin, or http://127.0.0.1 with an optional port. */
  readonly baseURL: string;
  /** Authenticate these epoch pins separately from the proof server. */
  readonly trust: FinalityTrust;
  /** Independently selected slot and block ID. */
  readonly target: FinalityBlock;
  /** Optional 64-character lowercase hexadecimal bearer credential. */
  readonly token?: string;
  readonly signal?: AbortSignal;
  /** Request and body read deadline, 30 seconds by default. */
  readonly timeoutMs?: number;
  /** Maximum response bytes. Defaults to 64 MiB and may only be lowered. */
  readonly maxBytes?: number;
  /** Use only a trusted implementation honoring the supplied fetch options. */
  readonly fetch?: typeof globalThis.fetch;
}
/** Download and locally verify a draft SIMD-0772 block proof. Throws on failure.
 * Does not establish network activation or transaction inclusion. */
export function fetchVerifiedFinality(
  options: FinalityClientOptions,
): Promise<FinalityResult>;
