import { mainnetReadRpc } from "./devnet-rpc.js";
import { getMainnetPoolQuote } from "./quote.js";
import { fields } from "./wire.js";

export { mainnetPool, mainnetAmmConfig } from "./quote.js";

function decodeAccount(row) {
  const pair = row?.data;
  if (
    !Array.isArray(pair) ||
    pair.length !== 2 ||
    pair[1] !== "base64" ||
    typeof pair[0] !== "string" ||
    pair[0].length > 8192 ||
    typeof row.owner !== "string"
  )
    throw Error("Missing or malformed mainnet pool account.");
  const encoded = atob(pair[0]);
  if (btoa(encoded) !== pair[0] || row.space !== encoded.length)
    throw Error("Invalid mainnet account encoding or size.");
  return {
    data: Uint8Array.from(encoded, (c) => c.charCodeAt(0)),
    executable: row.executable,
    owner: row.owner,
  };
}

// The RPC sees only the network check and an ordered public account list.
// Amount and slippage stay local. We never request a trader account or hash.
export async function quoteMainnetSwap(options) {
  const {
    amountIn,
    slippageBps,
    fetch: fetcher = globalThis.fetch,
  } = fields(
    options,
    Object.hasOwn(options, "fetch")
      ? ["amountIn", "slippageBps", "fetch"]
      : ["amountIn", "slippageBps"],
  );
  const connection = {
    getGenesisHash: () => mainnetReadRpc(fetcher, "getGenesisHash", []),
    async getMultipleAccountsInfoAndContext(keys, commitment) {
      const result = await mainnetReadRpc(fetcher, "getMultipleAccounts", [
        keys.map((key) => key.toBase58()),
        { commitment, encoding: "base64" },
      ]);
      if (!Array.isArray(result?.value) || result.value.length !== keys.length)
        throw Error("Incomplete mainnet pool snapshot.");
      return {
        context: result.context,
        value: result.value.map(decodeAccount),
      };
    },
  };
  return getMainnetPoolQuote({ connection, amountIn, slippageBps });
}
