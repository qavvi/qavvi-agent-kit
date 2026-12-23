import type { SolanaTransport, SolanaWorker } from "./solana.js";

/** Pass the trusted HTTPS mount point. The adapter appends /manifest or /attest, then /review. */
export function capsuleHttpTransport(options: {
  readonly url: string;
  /** Use an authenticated Fetch wrapper where necessary. Cookies are omitted. */
  readonly fetch?: typeof globalThis.fetch;
}): SolanaTransport;

/** Transport for the larger encrypted wallet-policy payload. The app still pins the reviewer. */
export const hostedTransport: typeof capsuleHttpTransport;

/** Mount POST /manifest or /attest, and POST /review behind authentication and request limits. */
export function handleCapsuleRequest(
  worker: SolanaWorker,
  request: Request,
): Promise<Response>;
