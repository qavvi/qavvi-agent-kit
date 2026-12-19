import type { FinalityObserver } from "./finality.js";

/** Read-only Node listener. The receiving application must still verify proofs
 * against its separately trusted network, records and expected block. */
export interface FinalityServer {
  readonly baseURL: string;
  /** Stop listening and close open connections. Safe to call repeatedly. */
  close(): Promise<void>;
}

/** Listen only on IPv4 loopback. Browser origins are rejected. */
export function startFinalityServer(options: {
  observer: Pick<FinalityObserver, "status" | "inspectBlock" | "exportBundle">;
  /** Generate 32 random bytes and supply them as 64 lowercase hex digits. */
  token: string;
  /** Defaults to 0 for an OS-assigned port. */
  port?: number;
}): Promise<FinalityServer>;
