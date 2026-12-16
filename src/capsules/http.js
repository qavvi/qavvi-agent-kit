// Transport only. The caller chooses the endpoint, pins the worker independently,
// and authenticates and rate-limits requests before calling handleCapsuleRequest.
const limit = 16 * 1024;
const walletLimit = 24 * 1024;
const quoteLimit = 32 * 1024;
const timeout = 10_000;
const invalid = "Invalid Capsule request.";
const noStore = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function envelope(value) {
  return (
    object(value) &&
    Object.keys(value).length === 2 &&
    object(value.manifest) &&
    object(value.request)
  );
}

function encode(data, max = limit) {
  const json = JSON.stringify(data);
  if (!json || new TextEncoder().encode(json).length > max)
    throw Error(invalid);
  return json;
}

// Bound the actual byte stream even if Content-Length is absent or inaccurate.
// Never include the remote body, URL, exception or transfer details in errors.
async function readJSON(source, max, signal) {
  const reader = source.body?.getReader();
  if (!reader) throw Error(invalid);
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const length = source.headers.get("content-length");
    const type = source.headers.get("content-type") ?? "";
    if (
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        type,
      ) ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > max))
    )
      throw Error(invalid);
    const body = new Uint8Array(max);
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!(value instanceof Uint8Array) || size + value.length > max)
        throw Error(invalid);
      body.set(value, size);
      size += value.length;
    }
    const json = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, size)),
    );
    if (!object(json)) throw Error(invalid);
    return json;
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

function endpoint(url) {
  const error = "Use an absolute Capsule HTTPS endpoint or HTTP loopback URL.";
  if (
    typeof url !== "string" ||
    !/^https?:\/\//i.test(url) ||
    /[?#\\\s]/.test(url) ||
    !URL.canParse(url)
  )
    throw Error(error);
  const parsed = new URL(url);
  if (
    parsed.username ||
    parsed.password ||
    (parsed.protocol !== "https:" &&
      !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url))
  )
    throw Error(error);
  return parsed.href.replace(/\/+$/, "");
}

export function capsuleHttpTransport(options) {
  return transport(options, limit);
}

// The hosted profile carries the wallet policy inside its encrypted payload.
export function hostedTransport(options) {
  return transport(options, walletLimit);
}

function transport({ url, fetch: fetcher = globalThis.fetch }, envelopeLimit) {
  const base = endpoint(url);
  if (typeof fetcher !== "function")
    throw Error("A Fetch implementation is required.");
  async function post(route, data) {
    const signal = AbortSignal.timeout(timeout);
    // Also bound an injected fetch wrapper that never settles on abort.
    let abort;
    const deadline = new Promise((_, reject) => {
      abort = () => reject(Error(invalid));
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      if (route === "review" && !envelope(data)) throw Error(invalid);
      const pending = fetcher(base + "/" + route, {
        method: "POST",
        body: encode(
          data,
          route !== "review"
            ? limit
            : data.manifest.model === "qavvi/solana-tdx-wallet-v1"
              ? walletLimit
              : envelopeLimit,
        ),
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        signal,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      const response = await Promise.race([pending, deadline]);
      if (response.status !== 200 || response.redirected) {
        void response.body?.cancel().catch(() => {});
        throw Error(invalid);
      }
      return await readJSON(
        response,
        route === "attest" ? quoteLimit : limit,
        signal,
      );
    } catch {
      throw Error("Capsule worker request failed.");
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return Object.freeze({
    manifest: () => post("manifest", {}),
    attestedManifest: (nonce) => post("attest", { nonce }),
    review: (request) => post("review", request),
  });
}

function reject(status) {
  const headers = status === 405 ? { ...noStore, allow: "POST" } : noStore;
  return Response.json({ error: invalid }, { status, headers });
}

// Mount behind your own trusted boundary. No authentication or CORS policy
// is supplied here. All endpoints require JSON, including {} for a manifest.
export async function handleCapsuleRequest(worker, request) {
  try {
    const url = new URL(request.url);
    const route = url.pathname.split("/").pop();
    if (
      url.search ||
      url.hash ||
      !["manifest", "attest", "review"].includes(route)
    )
      return reject(404);
    if (request.method !== "POST") return reject(405);
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(timeout),
    ]);
    if (route === "attest") {
      const payload = await readJSON(request, 96, signal);
      if (
        Object.keys(payload).length !== 1 ||
        typeof payload.nonce !== "string" ||
        !/^[0-9a-f]{64}$/.test(payload.nonce)
      )
        return reject(400);
      const response = await worker.attestedManifest(payload.nonce);
      signal.throwIfAborted();
      return new Response(encode(response, quoteLimit), { headers: noStore });
    }
    const payload = await readJSON(
      request,
      route === "manifest" ? 64 : walletLimit,
      signal,
    );
    if (
      route === "manifest"
        ? Object.keys(payload).length !== 0
        : !envelope(payload) ||
          (payload.manifest.model !== "qavvi/solana-tdx-wallet-v1" &&
            new TextEncoder().encode(JSON.stringify(payload)).length > limit)
    )
      return reject(400);
    const result =
      route === "manifest"
        ? await worker.manifest()
        : await worker.review(payload);
    signal.throwIfAborted();
    return new Response(encode(result), { headers: noStore });
  } catch {
    return reject(400);
  }
}
