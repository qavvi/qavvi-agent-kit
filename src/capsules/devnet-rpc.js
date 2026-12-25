const endpoint = "https://api.devnet.solana.com";
export const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const rpcError = "Could not verify the Solana RPC record.";

function requireValue(ok, reason = rpcError) {
  if (!ok) throw Error(reason);
}

// Fixed devnet endpoint shared by the verifier and explicit devnet test command.
// Do not relay RPC bodies, redirect to another service or retry a request.
export async function devnetRpc(fetcher, method, params) {
  return request(endpoint, fetcher, method, params);
}

// Edgenet is a separate, temporary test cluster. Never send a transaction
// through the review and settlement reader.
export function edgenetReadRpc(fetcher, method, params) {
  requireValue(
    method === "getGenesisHash" ||
      method === "isBlockhashValid" ||
      method === "getMultipleAccounts" ||
      method === "getLatestBlockhash" ||
      method === "getFeeForMessage" ||
      method === "getTransaction",
  );
  return request("https://edgenet.solana.com", fetcher, method, params);
}

// The mainnet reader is deliberately separate from the devnet command.
// Only two fixed reads are available. No URL or method comes from the review.
export async function mainnetSettlementRpc(method, params) {
  requireValue(method === "getGenesisHash" || method === "getTransaction");
  return request(
    "https://api.mainnet.solana.com",
    globalThis.fetch,
    method,
    params,
  );
}

// Only the public block cross-check needs the larger signatures-only response.
// Keep that limit and these two reads separate from existing payment paths.
export function mainnetBlockRpc(method, params) {
  requireValue(method === "getBlock" || method === "getSignatureStatuses");
  return request(
    "https://api.mainnet.solana.com",
    globalThis.fetch,
    method,
    params,
    method === "getBlock" ? 4 * 1024 * 1024 : 32 * 1024,
  );
}

// Read only a fresh blockhash for the unsigned payment check.
export function mainnetBlockhash() {
  return request(
    "https://api.mainnet.solana.com",
    globalThis.fetch,
    "getLatestBlockhash",
    [{ commitment: "confirmed" }],
  );
}

// The pilot may only read network identity, rent and public accounts. It
// deliberately has no transaction, wallet, or arbitrary endpoint interface.
export function mainnetReadRpc(fetcher, method, params) {
  requireValue(
    method === "getGenesisHash" ||
      method === "getAccountInfo" ||
      method === "getMinimumBalanceForRentExemption" ||
      method === "getMultipleAccounts",
  );
  return request(
    "https://api.mainnet-beta.solana.com",
    fetcher,
    method,
    params,
    method === "getMultipleAccounts"
      ? 4 * 1024 * 1024
      : method === "getAccountInfo"
        ? 2 * 1024 * 1024
        : 32 * 1024,
  );
}

async function request(endpoint, fetcher, method, params, limit = 32 * 1024) {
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
  const bytes = new Uint8Array(limit);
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
