// The server only transports evidence. The caller chooses the exact block and
// pins the network and epoch records locally before a request can leave.
import {
  block,
  createFinalityEngine,
  verifyFinalityBundle,
} from "./finality-core.js";

const maxSize = 64 * 1024 * 1024;
const jsonType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

function origin(input) {
  // Check the supplied authority before WHATWG URL normalization. In
  // particular, never turn short, octal or hexadecimal IPs into loopback.
  const parts =
    typeof input === "string" &&
    /^(https?):\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(?::([1-9][0-9]{0,4}))?\/?$/i.exec(
      input,
    );
  if (!parts) throw Error();
  const url = new URL(input);
  if (
    url.hostname !== parts[2].toLowerCase() ||
    (url.protocol !== "https:" && url.hostname !== "127.0.0.1")
  )
    throw Error();
  return url.origin;
}

function prepare({
  baseURL,
  trust,
  target,
  token,
  signal,
  timeoutMs = 30000,
  maxBytes = maxSize,
  fetch: send = globalThis.fetch,
}) {
  const requested = block(target);
  const { network, pins } = createFinalityEngine(trust);
  if (
    typeof send !== "function" ||
    (signal !== undefined && !(signal instanceof AbortSignal)) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 0x7fffffff ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > maxSize ||
    (token !== undefined &&
      (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token))) ||
    BigInt(requested.slot) < BigInt(network.activationSlot)
  )
    throw Error();
  const url =
    origin(baseURL) +
    "/v1/finality/blocks/" +
    requested.slot +
    "/" +
    requested.blockId;
  const headers = { accept: "application/json" };
  if (token !== undefined) headers.authorization = "Bearer " + token;
  return {
    send,
    url,
    headers,
    signal,
    timeoutMs,
    maxBytes,
    target: requested,
    trust: { ...network, epochDigests: pins },
  };
}

// Never forward a server body, request URL, abort reason or transport error.
function responseError(status) {
  switch (status) {
    case 401:
    case 403:
      return "Finality proof authorization failed.";
    case 404:
      return "Finality proof not found.";
    case 409:
      return "The requested block has no available verified proof.";
    case 413:
      return "Finality proof exceeds the size limit.";
    case 503:
      return "Finality proof service unavailable.";
    default:
      return "Invalid finality proof response.";
  }
}

async function readBody(reader, maxBytes, checkDeadline, fail) {
  // Count decompressed bytes on the stream regardless of Content-Length.
  let bytes = new Uint8Array(Math.min(maxBytes, 65536));
  let length = 0;
  for (;;) {
    checkDeadline();
    const { done, value } = await reader.read();
    checkDeadline();
    if (done) break;
    if (!(value instanceof Uint8Array)) throw Error();
    const end = length + value.byteLength;
    if (end > maxBytes) fail("Finality proof exceeds the size limit.");
    if (end > bytes.length) {
      const larger = new Uint8Array(
        Math.min(maxBytes, Math.max(bytes.length * 2, end)),
      );
      larger.set(bytes);
      bytes = larger;
    }
    bytes.set(value, length);
    length = end;
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    ),
  );
}

export async function fetchVerifiedFinality(options) {
  let config;
  try {
    config = prepare(options);
  } catch {
    throw Error("Invalid finality proof request settings.");
  }
  const { send, signal, url, headers, timeoutMs, maxBytes, trust, target } =
    config;
  const controller = new AbortController();
  let failure = "Finality proof request failed.";
  function fail(message) {
    failure = message;
    throw Error();
  }
  const abort = () => controller.abort();
  if (signal?.aborted) throw Error("Finality proof request cancelled.");
  signal?.addEventListener("abort", abort, { once: true });
  const expires = performance.now() + timeoutMs;
  function timeout() {
    failure = "Finality proof request timed out.";
    abort();
  }
  function checkDeadline() {
    if (performance.now() >= expires) timeout();
    controller.signal.throwIfAborted();
  }
  const timer = setTimeout(timeout, timeoutMs);
  // Some custom transports ignore abort. Bound the full asynchronous read,
  // including a late response or a stalled body, without a race per chunk.
  const deadline = new Promise((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(Error()), {
      once: true,
    });
  });
  async function request() {
    const response = await send(url, {
      method: "GET",
      headers,
      signal: controller.signal,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    const reader = response.body?.getReader();
    const cancel = () => {
      void reader?.cancel().catch(() => {});
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    try {
      checkDeadline();
      if (response.redirected || (response.url && response.url !== url))
        fail("Unexpected finality proof redirect.");
      if (response.status !== 200) fail(responseError(response.status));
      failure = "Invalid finality proof response.";
      if (!reader || !jsonType.test(response.headers.get("content-type") ?? ""))
        throw Error();
      const size = response.headers.get("content-length");
      if (size !== null) {
        if (!/^[0-9]+$/.test(size)) throw Error();
        if (Number(size) > maxBytes)
          fail("Finality proof exceeds the size limit.");
      }
      const bundle = await readBody(reader, maxBytes, checkDeadline, fail);
      checkDeadline();
      failure = "Finality proof verification failed.";
      return verifyFinalityBundle(bundle, trust, target);
    } catch (error) {
      cancel();
      throw error;
    } finally {
      controller.signal.removeEventListener("abort", cancel);
      reader?.releaseLock();
    }
  }
  try {
    return await Promise.race([request(), deadline]);
  } catch {
    abort();
    throw Error(
      signal?.aborted ? "Finality proof request cancelled." : failure,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
