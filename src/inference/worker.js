import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import {
  closeOneTimeWorker, createOneTimeWorker, makeManifest, openRequest, sealResponse,
} from "../../shared/sealed.js";

const mode = "private-worker";
export const model = "qwen3-0.6b";
export const modelSocket = "/run/inference/model.sock";

function requireValid(value) {
  if (!value) throw Error("Confidential inference refused.");
}

function exact(value, keys) {
  requireValid(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}

// The boot verifier pins the exact runtime and model digests in the measured
// Compose. This quote binds only a locally generated one-use manifest.
export function inferenceReportData(m, nonce) {
  requireValid(typeof nonce === "string" && /^[a-f0-9]{64}$/.test(nonce));
  return createHash("sha512").update(JSON.stringify([
    "qavvi-inference-tdx-v1", nonce, m.version, m.mode, m.model,
    m.issuedAt, m.expiresAt, m.fingerprint, m.signingKey, m.kemKey, m.signature,
  ])).digest();
}

function prompt(value) {
  exact(value, ["messages", "max_tokens"]);
  const { messages, max_tokens } = value;
  requireValid(Array.isArray(messages) && messages.length >= 1 &&
    messages.length <= 33 && messages.at(-1)?.role === "user" &&
    Number.isInteger(max_tokens) && max_tokens >= 1 && max_tokens <= 512);
  let chars = 0;
  for (const message of messages) {
    exact(message, ["role", "content"]);
    requireValid(["system", "user", "assistant"].includes(message.role) &&
      typeof message.content === "string" && message.content.trim().length > 0);
    chars += message.content.length;
  }
  requireValid(chars <= 12000);
  return { model, messages, max_tokens, stream: false, cache_prompt: false };
}

// No TCP, DNS, HTTP proxies, model dispatch, tools, redirects or caller headers.
// The runtime container has no network and has no Dstack socket.
async function local(socketPath, signal, payload) {
  const body = payload && Buffer.from(JSON.stringify(payload));
  const response = await new Promise((resolve, reject) => {
    const req = request({
      socketPath, signal, agent: false,
      method: body ? "POST" : "GET",
      path: body ? "/v1/chat/completions" : "/health",
      headers: body ? {
        "content-type": "application/json", "content-length": body.length,
      } : {},
    }, resolve);
    req.on("error", reject);
    req.on("upgrade", (_, socket) => { socket.destroy(); reject(Error()); });
    req.end(body);
  });
  try {
    requireValid(response.statusCode === 200 && !response.headers["content-encoding"] &&
      /^application\/json(\s*;|$)/i.test(response.headers["content-type"] || ""));
    const chunks = [];
    let size = 0;
    for await (const bytes of response) {
      size += bytes.length;
      requireValid(size <= (body ? 256 * 1024 : 4096));
      chunks.push(bytes);
    }
    requireValid(response.complete);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    response.destroy();
  }
}

function reply(data) {
  const choice = data?.choices?.[0];
  requireValid(!data?.error && data?.model === model &&
    Array.isArray(data.choices) && data.choices.length === 1 &&
    choice?.index === 0 && choice.message?.role === "assistant" &&
    typeof choice.message.content === "string" && choice.message.content.trim().length &&
    choice.message.content.length <= 32768 && !choice.message.tool_calls?.length &&
    ["stop", "length"].includes(choice.finish_reason));
  return {
    model,
    choices: [{
      index: 0, message: { role: "assistant", content: choice.message.content },
      finish_reason: choice.finish_reason,
    }],
  };
}

export async function createInferenceWorker({ attest, socketPath = modelSocket }) {
  requireValid(typeof attest === "function" &&
    typeof socketPath === "string" && socketPath.startsWith("/") && socketPath.endsWith(".sock"));
  const seed = randomBytes(32);
  const worker = await createOneTimeWorker(seed).finally(() => seed.fill(0));
  const seen = new Map();
  let busy = false;
  let closed = false;
  function claim(id, expiresAt) {
    const now = Date.now();
    for (const [key, expiry] of seen) if (expiry < now - 60000) seen.delete(key);
    if (seen.size >= 1024 || seen.has(id) || expiresAt <= now) return false;
    seen.set(id, expiresAt);
    return true;
  }
  return Object.freeze({
    fingerprint: worker.fingerprint,
    async challenge(input) {
      exact(input, ["nonce"]);
      const { nonce } = input;
      requireValid(!closed && typeof nonce === "string" && /^[a-f0-9]{64}$/.test(nonce));
      requireValid((await local(socketPath, AbortSignal.timeout(2000)))?.status === "ok");
      const manifest = await makeManifest(worker, { mode, model });
      const quote = await attest(inferenceReportData(manifest, nonce));
      requireValid(!closed && quote instanceof Uint8Array && quote.length > 0 &&
        quote.length <= 16384 && manifest.expiresAt > Date.now());
      return { manifest, attestation: { nonce, quote: Buffer.from(quote).toString("base64") } };
    },
    async chat(input, signal) {
      exact(input, ["manifest", "request"]);
      const { manifest, request } = input;
      requireValid(!closed && !busy && manifest?.mode === mode && manifest.model === model);
      busy = true;
      try {
        const { payload, session } = await openRequest(worker, manifest, request, claim);
        const stop = AbortSignal.timeout(110000);
        const abort = signal ? AbortSignal.any([signal, stop]) : stop;
        abort.throwIfAborted();
        const data = await local(socketPath, abort, prompt(payload));
        abort.throwIfAborted();
        return await sealResponse(session, reply(data));
      } finally {
        busy = false;
      }
    },
    close() {
      closed = true;
      seen.clear();
      closeOneTimeWorker(worker);
    },
  });
}
