// Trusted server configuration only. The payment supplies a public signature,
// never an RPC URL, a method, arbitrary options or a payment review.
import { isDeepStrictEqual } from "node:util";
import bs58 from "bs58";
import { decodeRpcJson } from "./readiness-archive.js";

const options = Object.freeze({
  commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0,
});

function parameters(method, params) {
  if (method === "getGenesisHash" && isDeepStrictEqual(params, [])) return [];
  if (method !== "getTransaction" || !Array.isArray(params) || params.length !== 2 ||
      !isDeepStrictEqual(params[1], options)) throw Error();
  const signature = params[0];
  if (typeof signature !== "string" || signature.length < 64 || signature.length > 88) throw Error();
  const raw = bs58.decodeUnsafe(signature);
  if (!raw?.some(Boolean) || raw.length !== 64 || bs58.encode(raw) !== signature) throw Error();
  return [signature, options];
}

async function decode(response, method, id, signal) {
  const limit = 32 * 1024;
  if (response.status !== 200 || response.redirected || !response.body ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")) ||
      Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > limit) throw Error();
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  const reply = decodeRpcJson(method, Buffer.concat(chunks));
  if (reply?.jsonrpc !== "2.0" || reply.id !== id || !Object.hasOwn(reply, "result") ||
      Object.hasOwn(reply, "error")) throw Error();
  return reply.result;
}

export function createSettlementReader({ endpoint, fetcher }) {
  let url;
  try {
    if (typeof fetcher !== "function" || typeof endpoint !== "string" || endpoint.length > 4096 ||
        !/^https:\/\/[^\s#\\]+$/i.test(endpoint)) throw Error();
    url = new URL(endpoint);
    const host = url.hostname.replace(/\.+$/, "");
    if (!host || url.username || url.password ||
        ["api.mainnet.solana.com", "api.mainnet-beta.solana.com"].includes(host)) throw Error();
  } catch {
    throw Error("Configure a separate HTTPS mainnet reader on the server.");
  }
  const read = async (method, params, { signal } = {}) => {
    try {
      const safe = parameters(method, params);
      const timeout = AbortSignal.timeout(10_000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      stop.throwIfAborted();
      const id = crypto.randomUUID();
      const response = await fetcher(url.href, {
        method: "POST", redirect: "error", cache: "no-store", credentials: "omit",
        referrerPolicy: "no-referrer", signal: stop,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: safe }),
      });
      return await decode(response, method, id, stop);
    } catch {
      throw Error("Secondary payment evidence unavailable.");
    }
  };
  return Object.freeze({ origin: url.origin, read });
}
