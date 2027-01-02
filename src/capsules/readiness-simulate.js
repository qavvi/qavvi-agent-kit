// Only local signature checks and the two read-only RPC methods below.
// Every transaction signature is removed before the first network request.
import { edgenetGenesis } from "./edgenet.js";
import { checkLoadedAccountsDataSize, decodeRpcJson } from "./readiness-archive.js";
import { checkSignedComputeLimit, inspectReadiness } from "./readiness-inspect.js";

const rpc = "https://edgenet.solana.com";
const disclaimer =
  "Read-only simulation on current Edgenet state. Transaction signatures are checked locally and removed. The RPC sees account keys, instruction data and any signatures embedded in instructions. It replaces the blockhash and skips transaction signature checks. Round trips include network time and do not measure submission or finality.";

function check(ok, reason = "Invalid Edgenet RPC response.") {
  if (!ok) throw Error(reason);
}

// Use a private byte copy throughout. Never derive a redaction boundary
// from a caller-provided offset or from a scan for a byte pattern.
function simulationWire(input) {
  const error = "Expected a fully signed Solana transaction.";
  check(
    input instanceof Uint8Array && input.length > 0 && input.length <= 8192,
    error,
  );
  const wire = new Uint8Array(input);
  const { version, signers, messageBytes, signaturesVerified, config } =
    inspectReadiness(wire);
  check(signaturesVerified && signers.length > 0, error);
  check(
    version !== 1,
    "v1 is inspection-only. Edgenet simulation is unavailable.",
  );
  if (version === 2) {
    let offset = messageBytes;
    for (const { scheme } of signers) {
      const ml = scheme === "ML-DSA-44";
      check(
        (ml || scheme === "Ed25519") && wire[offset] === (ml ? 1 : 0),
        error,
      );
      offset += ml ? 1 + 1 + 1312 : 1; // type, optional bump and public key
      const end = offset + (ml ? 2420 : 64);
      wire.fill(0, offset, end);
      offset = end;
    }
    check(offset === wire.length, error);
  } else {
    const end = 1 + signers.length * 64;
    check(
      (version === "legacy" || version === 0) &&
        wire[0] === signers.length &&
        end === wire.length - messageBytes,
      error,
    );
    wire.fill(0, 1, end);
  }
  return { wire: btoa(String.fromCharCode(...wire)), config };
}

function canceled() {
  return new DOMException("Edgenet simulation canceled.", "AbortError");
}

function active(signal) {
  if (signal?.aborted) throw canceled();
}

function pause(signal) {
  active(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, 250);
    function abort() {
      clearTimeout(timer);
      reject(canceled());
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// Transient failures are counted once per requested sample. A malformed
// response, a failed genesis check or cancellation terminates the run.
class RequestFailure extends Error {}

async function request(wire, signal) {
  active(signal);
  const id = crypto.randomUUID();
  const method = wire === null ? "getGenesisHash" : "simulateTransaction";
  const params =
    wire === null
      ? []
      : [
          wire,
          {
            encoding: "base64",
            commitment: "confirmed",
            replaceRecentBlockhash: true,
            sigVerify: false,
          },
        ];
  const timeout = AbortSignal.timeout(10_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const bytes = new Uint8Array(wire === null ? 4096 : 65536);
  let length = 0;
  try {
    const response = await fetch(rpc, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: deadline,
    });
    if (
      response.status !== 200 ||
      response.redirected ||
      !response.body ||
      Number(response.headers.get("content-length")) > bytes.length
    ) {
      await response.body?.cancel();
      throw Error();
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        deadline.throwIfAborted();
        if (done) break;
        if (
          !(value instanceof Uint8Array) ||
          length + value.length > bytes.length
        ) {
          await reader.cancel();
          throw Error();
        }
        bytes.set(value, length);
        length += value.length;
      }
    } finally {
      reader.releaseLock();
    }
  } catch {
    active(signal);
    throw new RequestFailure(
      timeout.aborted ? "Edgenet RPC timed out." : "Edgenet RPC unavailable.",
    );
  }
  active(signal);
  // Malformed evidence stops the benchmark even after a successful sample.
  let envelope;
  try {
    envelope = decodeRpcJson(method, bytes.subarray(0, length));
  } catch {
    throw Error("Invalid Edgenet RPC response.");
  }
  check(
    envelope?.jsonrpc === "2.0" &&
      envelope.id === id &&
      Object.hasOwn(envelope, "result") !== Object.hasOwn(envelope, "error"),
  );
  if (Object.hasOwn(envelope, "error"))
    throw new RequestFailure("Edgenet RPC rejected the request.");
  return envelope.result;
}

// Do not include server text, traces, logs, account keys or instructions.
function describe(err) {
  if (err === null) return null;
  if (err === "AccountNotFound") return "Account missing on Edgenet.";
  if (err === "InsufficientFundsForFee")
    return "Insufficient funds for the fee.";
  if (err === "BlockhashNotFound") return "Blockhash unavailable.";
  if (err?.InsufficientFundsForRent) return "Insufficient funds for rent.";
  const ix = err?.InstructionError;
  if (
    Array.isArray(ix) &&
    Number.isSafeInteger(ix[0]) &&
    ix[0] >= 0 &&
    ix[0] <= 255
  ) {
    const code = ix[1]?.Custom;
    const detail =
      Number.isSafeInteger(code) && code >= 0 && code <= 0xffffffff
        ? " with program error " + code
        : "";
    return "Instruction " + ix[0] + " failed" + detail + ".";
  }
  return "Transaction simulation failed.";
}

async function simulate({ wire, config }, sample, signal) {
  const start = performance.now();
  let result, failure;
  try {
    result = await request(wire, signal);
  } catch (error) {
    if (!(error instanceof RequestFailure)) throw error;
    failure = error.message;
  }
  const latencyMs = Number((performance.now() - start).toFixed(6));
  if (failure) {
    return {
      sample,
      ok: false,
      latencyMs,
      slot: null,
      computeUnitsConsumed: null,
      error: failure,
    };
  }
  const slot = result?.context?.slot;
  const value = result?.value;
  const units = value?.unitsConsumed ?? null;
  check(
    Number.isSafeInteger(slot) &&
      slot > 0 &&
      value &&
      Object.hasOwn(value, "err") &&
      (units === null || (Number.isSafeInteger(units) && units >= 0)),
  );
  const error = describe(value.err);
  checkLoadedAccountsDataSize(value, error ? undefined : config);
  if (!error) {
    checkSignedComputeLimit(config, units);
    check(
      typeof value.replacementBlockhash?.blockhash === "string" &&
        value.replacementBlockhash.blockhash.length > 0,
      "Missing Edgenet replacement blockhash.",
    );
  }
  return {
    sample,
    ok: error === null,
    latencyMs,
    slot,
    computeUnitsConsumed: units,
    error,
  };
}

function distribution(values) {
  const n = values.length;
  if (!n) return { n, median: null, p95: null, min: null, max: null };
  values.sort((a, b) => a - b);
  const middle =
    (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2;
  return {
    n,
    median: Number(middle.toFixed(7)),
    p95: values[Math.ceil(n * 0.95) - 1],
    min: values[0],
    max: values[n - 1],
  };
}

const optionsError =
  "Expected 1 to 10 samples, an optional signal and an optional progress callback.";

// Internal to the SDK. The budget preflight and the RPC loop must agree
// on the exact attempt count, including when the caller omits samples.
export function edgenetSampleCount(samples = 3) {
  check(
    Number.isSafeInteger(samples) && samples >= 1 && samples <= 10,
    optionsError,
  );
  return samples;
}

export async function benchmarkEdgenet(wire, options = {}) {
  check(
    options &&
      Object.getPrototypeOf(options) === Object.prototype &&
      Reflect.ownKeys(options).every((name) =>
        ["samples", "signal", "onProgress"].includes(name),
      ),
    optionsError,
  );
  const samples = edgenetSampleCount(options.samples);
  const { signal, onProgress } = options;
  check(
    (signal === undefined || signal instanceof AbortSignal) &&
      (onProgress === undefined || typeof onProgress === "function"),
    optionsError,
  );
  active(signal);
  const redacted = simulationWire(wire);
  const attempts = [];
  for (let sample = 1; sample <= samples; sample++) {
    if (sample > 1) await pause(signal);
    check(
      (await request(null, signal)) === edgenetGenesis,
      "Edgenet genesis mismatch.",
    );
    attempts.push(await simulate(redacted, sample, signal));
    onProgress?.(sample, samples);
    active(signal);
  }
  const successes = attempts.filter((a) => a.ok);
  return {
    source: "edgenet-simulation",
    network: "edgenet",
    genesisHash: edgenetGenesis,
    rpc,
    transactionSignaturesRedacted: true,
    replaceRecentBlockhash: true,
    sigVerify: false,
    disclaimer,
    samples,
    succeeded: successes.length,
    failed: samples - successes.length,
    latencyMs: distribution(successes.map((a) => a.latencyMs)),
    computeUnitsConsumed: distribution(
      successes.map((a) => a.computeUnitsConsumed).filter((n) => n !== null),
    ),
    attempts,
  };
}
