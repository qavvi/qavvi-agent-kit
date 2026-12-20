import { createHash } from "node:crypto";
import { isGpuModel } from "../../review/shared/gpu-models.js";

export const base = "https://qavvi.xyz/api/confidential/v1/";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const hex = /^[a-f0-9]{64}$/;
const idPattern = /^[a-zA-Z0-9_-]{8,180}$/;
const ensure = (ok) => {
  if (!ok) throw Error("Unverified private response.");
};

export class MossAccessError extends Error {
  constructor(status) {
    super(
      status === 403
        ? "Moss denied access. Check the signed-in wallet’s $QAVVI eligibility."
        : "Hosted chat requires a current Qavvi wallet sign-in. Use an authenticated app with getMossAccessToken.",
    );
    this.status = status === 403 ? 403 : 401;
  }
}

async function sessionToken(provider, signal) {
  let abort;
  try {
    signal.throwIfAborted();
    const cancelled = new Promise((_, reject) => {
      abort = () => reject();
      signal.addEventListener("abort", abort, { once: true });
    });
    const value = await Promise.race([
      Promise.resolve().then(() => provider()),
      cancelled,
    ]);
    if (
      typeof value === "string" &&
      value.length <= 8192 &&
      /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)
    )
      return value;
  } catch {
    // Authentication errors may include session details.
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
  if (signal.aborted) throw Error("Private request cancelled.");
  throw new MossAccessError(401);
}

async function bytes(response, limit) {
  if (
    !response.ok ||
    !response.body ||
    !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")
  ) {
    await response.body?.cancel();
    throw Error("Upstream unavailable.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    ensure((size += chunk.length) <= limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The hosted relay binds its receipt cookie to an exact completion ID, model
// and wire digests. Keep only that cookie, for this attempt and path alone.
function receiptToken(response, id, signedText) {
  const values = response.headers
    .getSetCookie()
    .filter((s) => s.startsWith("near_receipt="));
  ensure(values.length === 1);
  const [token, ...flags] = values[0].split(/;\s*/);
  const match = /^near_receipt=(\d{13})\.([a-f0-9]{64})\.[a-f0-9]{64}$/.exec(
    token,
  );
  const now = Date.now();
  ensure(
    match &&
      Number(match[1]) > now &&
      Number(match[1]) <= now + 240000 &&
      match[2] === hash(signedText) &&
      flags.includes("Secure") &&
      flags.includes("HttpOnly") &&
      flags.includes("Path=/api/confidential/v1/signature/" + id),
  );
  return token;
}

// This is an SDK transport, never a general proxy. Do not forward local
// Authorization headers, client URLs, credentials, raw prompts or upstream cookies.
export function privateTransport(
  model,
  deadline,
  send = fetch,
  getMossAccessToken,
) {
  ensure(isGpuModel(model));
  let submitted = false;
  let receipt;
  const root = new URL(base);
  const modelPath = root.pathname + "model/" + encodeURIComponent(model);
  async function wire(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    ensure(
      url.origin === root.origin && !url.username && !url.password && !url.hash,
    );
    const options = {
      signal: AbortSignal.any([deadline, request.signal]),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      method: request.method,
      headers: { accept: "application/json" },
    };
    options.signal.throwIfAborted();
    const params = url.searchParams;
    const path = url.pathname;
    let max = 65536;
    let completion = false;
    let verification;
    if (
      request.method === "GET" &&
      path === root.pathname + "attestation/report"
    ) {
      ensure(
        !submitted &&
          params.get("signing_algo") === "ed25519" &&
          params.get("include_tls_fingerprint") === "false" &&
          hex.test(params.get("nonce")) &&
          (params.size === 3 ||
            (params.size === 5 &&
              params.get("model") === model &&
              params.get("provider") === "near")),
      );
      options.headers["x-no-aliasing"] = "true";
      max = 3500000;
    } else if (request.method === "GET" && path === modelPath) {
      ensure(!submitted && !url.search);
    } else if (
      request.method === "GET" &&
      receipt &&
      path === root.pathname + "signature/" + receipt.id &&
      url.search === "?signing_algo=ed25519"
    ) {
      verification = receipt;
      receipt = undefined;
      options.headers.cookie = verification.cookie;
      max = 16384;
    } else if (
      request.method === "POST" &&
      path === root.pathname + "chat/completions"
    ) {
      ensure(!submitted && url.href === base + "chat/completions");
      submitted = true;
      const body = await request.text();
      const data = JSON.parse(body);
      ensure(
        data.model === model &&
          data.stream === false &&
          Object.keys(data).length === 3 &&
          JSON.stringify(data) === body &&
          typeof data.encrypted_request === "string" &&
          data.encrypted_request.length >= 656 &&
          data.encrypted_request.length <= 131216 &&
          (data.encrypted_request.length - 144) % 512 === 0 &&
          /^[a-f0-9]+$/.test(data.encrypted_request) &&
          request.headers.get("x-signing-algo") === "ed25519" &&
          request.headers.get("x-encryption-version") === "4" &&
          request.headers.get("x-no-aliasing") === "true",
      );
      options.body = body;
      Object.assign(options.headers, {
        "content-type": "application/json",
        "x-signing-algo": "ed25519",
        "x-encryption-version": "4",
        "x-no-aliasing": "true",
      });
      for (const name of ["x-model-pub-key", "x-client-pub-key"]) {
        const value = request.headers.get(name);
        ensure(hex.test(value));
        options.headers[name] = value;
      }
      max = 1100000;
      completion = true;
      // An app session is never copied from a client's Request. Obtain it only
      // for this exact, validated encrypted POST. Nothing is cached for receipts.
      if (getMossAccessToken !== undefined) {
        options.headers["x-qavvi-identity"] = await sessionToken(
          getMossAccessToken,
          options.signal,
        );
      }
    } else throw Error("Unsupported upstream request.");

    let response;
    try {
      options.signal.throwIfAborted();
      response = await send(url, options);
    } catch {
      throw Error("Upstream unavailable.");
    }
    if (completion && [401, 403].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new MossAccessError(response.status);
    }
    ensure(!response.redirected);
    const raw = await bytes(response, max);
    if (completion) {
      const data = JSON.parse(raw.toString("utf8"));
      ensure(
        typeof data.id === "string" &&
          idPattern.test(data.id) &&
          (!Object.hasOwn(data, "model") || data.model === model) &&
          typeof data.encrypted_response === "string" &&
          data.encrypted_response.length >= 240 &&
          (data.encrypted_response.length - 112) % 128 === 0 &&
          /^[a-f0-9]+$/.test(data.encrypted_response),
      );
      const text = model + ":" + hash(options.body) + ":" + hash(raw);
      receipt = {
        id: data.id,
        text,
        cookie: receiptToken(response, data.id, text),
      };
    } else if (verification) {
      ensure(JSON.parse(raw.toString("utf8")).text === verification.text);
    }
    return new Response(raw, {
      headers: { "content-type": "application/json" },
    });
  }

  return {
    wire,
    async available() {
      const status = await send(
        base + "status?model=" + encodeURIComponent(model),
        {
          signal: AbortSignal.any([deadline, AbortSignal.timeout(8000)]),
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
        },
      );
      const data = JSON.parse((await bytes(status, 2048)).toString("utf8"));
      return data.available === true && data.model === model;
    },
  };
}
