const endpoint = "https://api.devnet.solana.com";
export const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const rpcError = "Could not verify the devnet RPC record.";

function requireValue(ok, reason = rpcError) {
  if (!ok) throw Error(reason);
}

// Fixed devnet endpoint shared by the verifier and explicit devnet test command.
// Do not relay RPC bodies, redirect to another service or retry a request.
export async function devnetRpc(fetcher, method, params) {
  const id = crypto.randomUUID();
  const signal = AbortSignal.timeout(10_000);
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal,
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
  const bytes = new Uint8Array(32 * 1024);
  if (
    response.status !== 200 ||
    response.redirected ||
    Number(response.headers.get("content-length")) > bytes.length
  ) {
    await response.body?.cancel();
    throw Error(rpcError);
  }
  requireValue(response.body);
  let length = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    requireValue(
      chunk instanceof Uint8Array && length + chunk.length <= bytes.length,
    );
    bytes.set(chunk, length);
    length += chunk.length;
  }
  let data;
  try {
    data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, length),
      ),
    );
  } catch {
    throw Error(rpcError);
  }
  requireValue(
    data?.jsonrpc === "2.0" &&
      data.id === id &&
      Object.hasOwn(data, "result") &&
      !Object.hasOwn(data, "error"),
  );
  return data.result;
}
