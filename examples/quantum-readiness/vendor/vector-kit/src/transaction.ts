/**
 * v1 transactions (SIMD-0385) on `@solana/kit` 8.6, which builds them natively: up to 4,096 bytes,
 * no lookup tables, and compute limit / heap / loaded-data limit / priority fee in the message's
 * `transactionConfig` instead of ComputeBudget instructions.
 *
 * Unlike legacy and v0, a v1 transaction gets **nothing** for a limit it leaves out: no compute and
 * no loaded account data. `buildV1Message` therefore defaults to the maximums (1,400,000 CU, 64 MiB),
 * like the Vector SDK's `createV1Transaction`. These limits are not instructions, so no Vector
 * signature covers them.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionEncoder,
  isSolanaError,
  pipe,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Blockhash,
  type GetLatestBlockhashApi,
  type GetSignatureStatusesApi,
  type Instruction,
  type Rpc,
  type RpcTransport,
  type SendTransactionApi,
  type Signature,
  type Transaction,
  type TransactionSigner,
} from '@solana/kit';

export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
export const MAX_LOADED_ACCOUNTS_DATA_SIZE = 64 * 1024 * 1024;
export const V1_TRANSACTION_SIZE_LIMIT = 4096;
export const LEGACY_TRANSACTION_SIZE_LIMIT = 1232;

export interface V1Config {
  /** Default 1,400,000. A v1 transaction without it gets 0 CU. */
  computeUnitLimit?: number;
  /** Default 64 MiB. A v1 transaction without it can load no account data, not even programs. */
  loadedAccountsDataSizeLimit?: number;
  /** Heap frame in bytes (multiple of 1,024, 32 KiB to 256 KiB). Default: the runtime's 32 KiB. */
  heapSize?: number;
  /** Total priority fee in lamports (not per CU). Default none. */
  priorityFeeLamports?: bigint;
}

export interface BlockhashLifetime {
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

/** A placeholder lifetime for simulations with `replaceRecentBlockhash: true`. */
export const PLACEHOLDER_LIFETIME: BlockhashLifetime = {
  blockhash: '11111111111111111111111111111111' as Blockhash,
  lastValidBlockHeight: 0n,
};

/**
 * Build a v1 transaction message: fee payer (an address, or a signer that will sign), lifetime,
 * instructions in order, and `transactionConfig` (defaults above; set a field to `undefined` explicitly to omit it).
 */
export function buildV1Message(params: {
  feePayer: Address | TransactionSigner;
  instructions: readonly Instruction[];
  lifetime: BlockhashLifetime;
  config?: V1Config;
}) {
  const { feePayer, instructions, lifetime } = params;
  const config: V1Config = {
    computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE,
    ...params.config,
  };
  for (const k of Object.keys(config) as (keyof V1Config)[]) if (config[k] === undefined) delete config[k];
  const base = createTransactionMessage({ version: 1 });
  const withPayer =
    typeof feePayer === 'string'
      ? setTransactionMessageFeePayer(feePayer, base)
      : setTransactionMessageFeePayerSigner(feePayer, base);
  return pipe(
    withPayer,
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => setTransactionMessageConfig(config, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
}

/** Build and sign a v1 transaction with every signer attached to it (the fee payer at least). */
export async function signV1Transaction(params: {
  feePayer: TransactionSigner;
  instructions: readonly Instruction[];
  lifetime: BlockhashLifetime;
  config?: V1Config;
}): Promise<Transaction> {
  return (await signTransactionMessageWithSigners(buildV1Message(params) as never)) as Transaction;
}

/** Compile without signing (zeroed signatures), e.g. for simulation with `sigVerify: false` or for sizing. */
export function compileV1Transaction(params: {
  feePayer: Address | TransactionSigner;
  instructions: readonly Instruction[];
  lifetime?: BlockhashLifetime;
  config?: V1Config;
}): Transaction {
  return compileTransaction(buildV1Message({ ...params, lifetime: params.lifetime ?? PLACEHOLDER_LIFETIME }) as never) as Transaction;
}

/** Exact wire length in bytes (signatures included) of a compiled or signed transaction. */
export function transactionSizeBytes(tx: Transaction): number {
  return getTransactionEncoder().getSizeFromValue(tx);
}

export function wireTransactionBase64(tx: Transaction): string {
  return getBase64EncodedWireTransaction(tx);
}

// ── Size ─────────────────────────────────────────────────────────────

const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * The transaction is over the v1 size limit, so no validator would take it. Thrown before anything is
 * signed or sent (by `buildVectorInstructions` before any post-quantum key signs, so no XMSS leaf
 * is used).
 */
export class TransactionTooLargeError extends Error {
  readonly sizeBytes: number;
  readonly limit: number;
  constructor(sizeBytes: number, limit: number = V1_TRANSACTION_SIZE_LIMIT, note = 'Nothing was signed or sent.') {
    super(`The transaction is ${fmt(sizeBytes)} bytes, over the ${fmt(limit)}-byte v1 limit (${fmt(sizeBytes - limit)} bytes too many). ${note}`);
    this.name = 'TransactionTooLargeError';
    this.sizeBytes = sizeBytes;
    this.limit = limit;
  }
}

/** Throw `TransactionTooLargeError` if `sizeBytes` is over `limit` (default 4,096). */
export function assertV1Size(sizeBytes: number, limit: number = V1_TRANSACTION_SIZE_LIMIT, note?: string): void {
  if (sizeBytes > limit) throw new TransactionTooLargeError(sizeBytes, limit, note);
}

// ── Retries ──────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Retries after the first attempt (default 6). */
  retries?: number;
  /** First back-off in ms (default 500); doubles per retry, with jitter. */
  baseDelayMs?: number;
  /** Longest back-off in ms (default 8,000). A `Retry-After` header is honoured up to 30 s. */
  maxDelayMs?: number;
  /** Called before each wait. */
  onRetry?: (info: { label: string; attempt: number; delayMs: number; error: unknown }) => void;
}

/** Hooks for every send in this process (e.g. print each signature the moment it is known). */
export interface SendHooks {
  /** Called once per transaction as soon as the RPC has accepted it, before waiting for confirmation. */
  onSignature?: (signature: Signature) => void;
  /** Called before each retry of an RPC call (HTTP 429, 5xx, network error). */
  onRetry?: RetryOptions['onRetry'];
}

const sendHooks: SendHooks = {};

/**
 * Set process-wide hooks used by every sender in this kit, on top of any per-call `onSignature` /
 * `retry.onRetry`. `setSendHooks({ onSignature: (s) => console.log('sent', s) })` makes every script
 * print each signature before it waits for confirmation. Pass `{}` to clear.
 */
export function setSendHooks(hooks: SendHooks): void {
  sendHooks.onSignature = hooks.onSignature;
  sendHooks.onRetry = hooks.onRetry;
}

function statusCodeOf(e: unknown): number | undefined {
  const ctx = (e as { context?: { statusCode?: unknown } } | null)?.context;
  return typeof ctx?.statusCode === 'number' ? ctx.statusCode : undefined;
}

/**
 * True for errors worth retrying: HTTP 429 (rate limited), 5xx, JSON-RPC "node unhealthy", and network
 * failures (connection reset, refused, timed out). False for everything a retry cannot fix.
 */
export function isTransientRpcError(e: unknown): boolean {
  const status = statusCodeOf(e);
  if (status !== undefined) return status === 408 || status === 429 || status >= 500;
  if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY)) return true;
  if (isSolanaError(e)) return false;
  const err = e as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const text = `${String(err?.code ?? '')} ${String(err?.message ?? e)}`;
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR|ConnectionRefused|ConnectionClosed|socket hang up|fetch failed|network|timed? ?out|Unable to connect/i.test(text)) return true;
  return err?.cause ? isTransientRpcError(err.cause) : false;
}

function retryAfterMs(e: unknown): number | undefined {
  const headers = (e as { context?: { headers?: { get?: (k: string) => string | null } } } | null)?.context?.headers;
  const v = typeof headers?.get === 'function' ? headers.get('retry-after') : null;
  const s = v ? Number(v) : NaN;
  return Number.isFinite(s) && s >= 0 ? Math.min(s * 1000, 30_000) : undefined;
}

function backoffMs(attempt: number, e: unknown, opts: RetryOptions): number {
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 8_000;
  const exp = Math.min(max, base * 2 ** attempt);
  const jittered = exp / 2 + Math.random() * (exp / 2);
  return Math.max(retryAfterMs(e) ?? 0, Math.round(jittered));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function notifyRetry(opts: RetryOptions, info: { label: string; attempt: number; delayMs: number; error: unknown }) {
  sendHooks.onRetry?.(info);
  opts.onRetry?.(info);
}

/**
 * Run `fn` (one RPC call), retrying with exponential back-off while it fails with a transient error
 * (`isTransientRpcError`). Other errors are thrown at once. Only for calls that are safe to repeat.
 */
export async function withRpcRetry<T>(label: string, fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 6;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      // An error a retrying transport (`createRetryingRpc`) already retried is not retried again here.
      if (attempt >= retries || !isTransientRpcError(e) || (e as { rpcRetriesExhausted?: boolean } | null)?.rpcRetriesExhausted) {
        if (attempt > 0 && e && typeof e === 'object') {
          try {
            (e as { rpcRetriesExhausted?: boolean }).rpcRetriesExhausted = true;
          } catch {
            // a frozen error object: it may be retried once more by an outer layer, nothing worse
          }
        }
        throw e;
      }
      const delayMs = backoffMs(attempt, e, opts);
      notifyRetry(opts, { label, attempt: attempt + 1, delayMs, error: e });
      await sleep(delayMs);
    }
  }
}

/**
 * `createSolanaRpc(url)` whose every call is retried with back-off on HTTP 429, 5xx and network errors
 * (the public devnet RPC rate-limits readily). JSON-RPC errors (preflight, bad params) are not retried.
 * Use it for the reads your scripts make; the senders in this kit retry on their own as well.
 */
export function createRetryingRpc(url: string, retry?: RetryOptions) {
  const base = createDefaultRpcTransport({ url });
  const transport = (<TResponse>(config: Parameters<RpcTransport>[0]) =>
    withRpcRetry(
      String((config.payload as { method?: unknown } | null)?.method ?? 'rpc'),
      () => base<TResponse>(config),
      retry,
    )) as RpcTransport;
  return createSolanaRpcFromTransport(transport);
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── Send and confirm ─────────────────────────────────────────────────

export interface SendOptions {
  /** Default `confirmed`. */
  commitment?: 'confirmed' | 'finalized';
  /** How long to wait for confirmation after the send (default 90 s). */
  timeoutMs?: number;
  skipPreflight?: boolean;
  /** Called as soon as the RPC accepted the transaction, before waiting for confirmation. */
  onSignature?: (signature: Signature) => void;
  /** Back-off for the RPC calls (send, blockhash, account reads). */
  retry?: RetryOptions;
  /** Status poll interval in ms (default and minimum 1,000). */
  pollIntervalMs?: number;
}

/** The transaction landed and failed: it is final, sending it again changes nothing. */
export class TransactionFailedError extends Error {
  readonly signature: Signature;
  readonly transactionError: unknown;
  constructor(signature: Signature, err: unknown) {
    super(`Transaction ${signature} failed: ${JSON.stringify(err, bigints)}`);
    this.name = 'TransactionFailedError';
    this.signature = signature;
    this.transactionError = err;
  }
}

/**
 * The transaction was (or may have been) sent, but its confirmation could not be seen: a timeout, or the
 * RPC kept failing. It MAY HAVE LANDED. `signature` says which transaction to look up before you send
 * anything again.
 */
export class TransactionUnconfirmedError extends Error {
  readonly signature: Signature;
  constructor(signature: Signature, reason: string, cause?: unknown) {
    super(
      `Transaction ${signature} was sent but its confirmation was not seen (${reason}). It may have landed. ` +
        `Check before you send again: \`solana confirm -v ${signature}\` (with --url set to your RPC), ` +
        `or https://explorer.solana.com/tx/${signature}?cluster=devnet. If it landed, use that signature; ` +
        `if it is not found after about two minutes, its blockhash has expired and it can no longer land.`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'TransactionUnconfirmedError';
    this.signature = signature;
  }
}

/** `sendTransaction` refused the transaction for a reason other than preflight (e.g. malformed, or the RPC kept rate-limiting). Nothing landed. */
export class SendTransactionError extends Error {
  readonly signature: Signature;
  constructor(signature: Signature, e: unknown) {
    super(`The RPC refused transaction ${signature}: ${errText(e)}`, { cause: e });
    this.name = 'SendTransactionError';
    this.signature = signature;
  }
}

/**
 * Send a signed transaction and poll `getSignatureStatuses` (at most once a second) until it reaches
 * `commitment` (default `confirmed`). HTTP only: needs no websocket.
 *
 * - Refuses a transaction over 4,096 bytes before sending (`TransactionTooLargeError`).
 * - Retries the send on HTTP 429 / 5xx / network errors with back-off, re-sending the same signed bytes
 *   (the same signature: it can land at most once). Never re-signs.
 * - Calls `onSignature` (and the `setSendHooks` hook) as soon as the RPC accepted the transaction.
 * - Throws `PreflightError` if preflight simulation refused it, `TransactionFailedError` if it landed and
 *   failed, and `TransactionUnconfirmedError` (carrying the signature: it may have landed) if the
 *   confirmation could not be seen in `timeoutMs`.
 */
export async function sendAndConfirmV1(
  rpc: Rpc<SendTransactionApi & GetSignatureStatusesApi>,
  tx: Transaction,
  opts: SendOptions = {},
): Promise<Signature> {
  assertV1Size(transactionSizeBytes(tx), V1_TRANSACTION_SIZE_LIMIT, 'Nothing was sent.');
  const commitment = opts.commitment ?? 'confirmed';
  const retry = opts.retry ?? {};
  const signature = getSignatureFromTransaction(tx as never);
  const wire = getBase64EncodedWireTransaction(tx);
  try {
    await withRpcRetry(
      'sendTransaction',
      () =>
        rpc
          .sendTransaction(wire, { encoding: 'base64', skipPreflight: opts.skipPreflight ?? false, preflightCommitment: 'confirmed' })
          .send(),
      retry,
    );
  } catch (e) {
    if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) throw new PreflightError(e);
    // Still failing after the retries. A rate-limit reply means the RPC did not take it; a network
    // error may have come after the RPC forwarded it.
    if (isTransientRpcError(e) && statusCodeOf(e) !== 429) throw new TransactionUnconfirmedError(signature, `sendTransaction: ${errText(e)}`, e);
    throw new SendTransactionError(signature, e);
  }
  sendHooks.onSignature?.(signature);
  opts.onSignature?.(signature);

  const timeoutMs = opts.timeoutMs ?? 90_000;
  const interval = Math.max(1_000, opts.pollIntervalMs ?? 1_000);
  const deadline = Date.now() + timeoutMs;
  let failures = 0;
  let lastError: unknown;
  for (;;) {
    try {
      const { value } = await rpc.getSignatureStatuses([signature]).send();
      failures = 0;
      const status = value[0];
      if (status) {
        if (status.err) throw new TransactionFailedError(signature, status.err);
        const level = status.confirmationStatus;
        if (level === 'finalized' || (commitment === 'confirmed' && level === 'confirmed')) return signature;
      }
    } catch (e) {
      if (e instanceof TransactionFailedError) throw e;
      if (!isTransientRpcError(e)) throw new TransactionUnconfirmedError(signature, `getSignatureStatuses: ${errText(e)}`, e);
      lastError = e;
      const delayMs = backoffMs(failures++, e, retry);
      notifyRetry(retry, { label: 'getSignatureStatuses', attempt: failures, delayMs, error: e });
      const left = deadline - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(Math.max(delayMs, interval), left));
      continue;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(interval, left));
  }
  throw new TransactionUnconfirmedError(
    signature,
    `not ${commitment} after ${Math.round(timeoutMs / 1000)} s${lastError ? `; last RPC error: ${errText(lastError)}` : ''}`,
    lastError,
  );
}

/**
 * `sendTransaction` refused the transaction in preflight. The message carries the transaction
 * error (e.g. `{"InstructionError":[0,{"Custom":9}]}`) and the last program log lines; `logs` has them all.
 */
export class PreflightError extends Error {
  readonly logs: string[];
  /** Kit's SolanaError context of the cause (the decoded transaction error), if any. */
  readonly errorContext: unknown;
  constructor(e: unknown) {
    const err = e as { message?: string; context?: { logs?: string[] }; cause?: { message?: string; context?: unknown } };
    const logs = err?.context?.logs ?? [];
    const cause = err?.cause ? `${err.cause.message ?? ''} ${JSON.stringify(err.cause.context ?? {}, bigints)}` : '';
    super(`${err?.message ?? String(e)}${cause ? `: ${cause}` : ''}${logs.length ? `\n${logs.slice(-12).join('\n')}` : ''}`, { cause: e });
    this.name = 'PreflightError';
    this.logs = logs;
    this.errorContext = err?.cause?.context ?? null;
  }
}

/** Fetch a blockhash lifetime (`confirmed`), retrying transient RPC errors. */
export async function latestLifetime(rpc: Rpc<GetLatestBlockhashApi>, retry?: RetryOptions): Promise<BlockhashLifetime> {
  const { value } = await withRpcRetry('getLatestBlockhash', () => rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(), retry);
  return value;
}

/**
 * Fetch a blockhash, build, sign, send and confirm a v1 transaction. Returns the signature and wire size.
 * The size is checked before anything is signed (`TransactionTooLargeError`); see `sendAndConfirmV1` for
 * retries, `onSignature` and the errors.
 */
export async function sendV1Transaction(
  params: {
    rpc: Rpc<SendTransactionApi & GetSignatureStatusesApi & GetLatestBlockhashApi>;
    feePayer: TransactionSigner;
    instructions: readonly Instruction[];
    config?: V1Config;
  } & SendOptions,
): Promise<{ signature: Signature; sizeBytes: number }> {
  const lifetime = await latestLifetime(params.rpc, params.retry);
  const message = buildV1Message({ ...params, lifetime });
  assertV1Size(transactionSizeBytes(compileTransaction(message as never) as Transaction));
  const tx = (await signTransactionMessageWithSigners(message as never)) as Transaction;
  const sizeBytes = transactionSizeBytes(tx);
  const signature = await sendAndConfirmV1(params.rpc, tx, params);
  return { signature, sizeBytes };
}

export function bigints(_k: string, v: unknown) {
  return typeof v === 'bigint' ? v.toString() : v;
}
