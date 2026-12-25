// Opt in by supplying the public mainnet HTTPS origin. That node sees the
// caller's IP and verified launch signature. Its answer is one observation.
import { isDeepStrictEqual } from "node:util";
import { mainnetGenesis } from "../../src/capsules/devnet-rpc.js";
import {
  compareProjectLaunchObservation,
  verifyProjectHistory,
} from "../../src/project-history.mjs";

const origin = "https://api.mainnet-beta.solana.com";

async function read(fetchImpl, signal, method, params, limit) {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const response = await fetchImpl(origin, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const length = response.headers.get("content-length");
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    !/^application\/json(?:\s*;|$)/i.test(
      response.headers.get("content-type"),
    ) ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
  ) {
    await response.body?.cancel();
    throw Error();
  }
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || size + chunk.length > limit)
      throw Error();
    bytes.set(chunk, size);
    size += chunk.length;
  }
  signal.throwIfAborted();
  const reply = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
  );
  if (
    reply?.jsonrpc !== "2.0" ||
    reply.id !== id ||
    Object.hasOwn(reply, "error") ||
    !Object.hasOwn(reply, "result") ||
    reply.result == null
  )
    throw Error();
  return reply.result;
}

export async function observeProjectLaunch(bundle, options, transport) {
  const controller = new AbortController();
  let timer;
  try {
    const history = verifyProjectHistory(bundle, options);
    if (!history.launch || !history.checkpoint) throw Error();
    const { endpoint, fetchImpl = globalThis.fetch } = transport;
    if (
      (endpoint !== origin && endpoint !== origin + "/") ||
      typeof fetchImpl !== "function"
    )
      throw Error();

    // One deadline covers both reads and body streams, even if an injected
    // transport ignores its abort signal. Never retry a failed read.
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Error());
      }, 10_000);
    });
    const rpc = (method, params, limit) =>
      Promise.race([
        read(fetchImpl, controller.signal, method, params, limit),
        deadline,
      ]);

    const genesisHash = await rpc("getGenesisHash", [], 4096);
    if (genesisHash !== mainnetGenesis) throw Error();
    const transaction = await rpc(
      "getTransaction",
      [
        history.launch.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ],
      128 * 1024,
    );
    const result = compareProjectLaunchObservation(bundle, options, {
      genesisHash,
      transaction,
    });
    // Reject a changed history or changed pins across the asynchronous reads.
    if (!isDeepStrictEqual(result.history, history)) throw Error();
    return result;
  } catch {
    controller.abort();
    throw Error(
      "Could not corroborate the project launch with the public RPC.",
    );
  } finally {
    clearTimeout(timer);
  }
}
