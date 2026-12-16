import { z } from "zod";
import { devnetRpc } from "./capsules/devnet-rpc.js";
import { getDevnetPoolQuote } from "./capsules/quote.js";

export const devnetQuoteInput = z.strictObject({
  direction: z.enum(["WSOL-USDC", "USDC-WSOL"]),
  amountIn: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/)
    .describe(
      "Exact raw input as a string, at most one test token. WSOL uses 9 decimals and USDC uses 6.",
    ),
  slippageBps: z
    .number()
    .int()
    .min(0)
    .max(500)
    .describe("Maximum slippage in basis points. 50 means 0.5%."),
  allowPublicRpc: z
    .literal(true)
    .describe(
      "Set only after the user agrees to public devnet RPC reads. The RPC sees the IP and pool accounts.",
    ),
});

// Only two fixed read methods, with no arbitrary URL, redirect, retry or
// upstream error text. Amount and slippage are used by the local math only.
export function publicConnection(fetcher = fetch) {
  const read = (method, params) => devnetRpc(fetcher, method, params);
  return {
    getGenesisHash: () => read("getGenesisHash", []),
    async getMultipleAccountsInfoAndContext(keys, commitment) {
      const { context, value } = await read("getMultipleAccounts", [
        keys.map((key) => key.toBase58()),
        { commitment, encoding: "base64" },
      ]);
      if (!Array.isArray(value) || value.length !== keys.length)
        throw Error("Incomplete pool snapshot.");
      return {
        context,
        value: value.map((row) => {
          const pair = row?.data;
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            pair[1] !== "base64" ||
            typeof pair[0] !== "string" ||
            pair[0].length > 8192
          )
            throw Error("Malformed account data.");
          const data = Buffer.from(pair[0], "base64");
          if (data.toString("base64") !== pair[0])
            throw Error("Malformed base64.");
          return { data, owner: row.owner, executable: row.executable };
        }),
      };
    },
  };
}

function decimal(raw, decimals) {
  const digits = raw.padStart(decimals + 1, "0");
  return (digits.slice(0, -decimals) + "." + digits.slice(-decimals)).replace(
    /\.?0+$/,
    "",
  );
}

function effectivePrice(q, input, output) {
  // Keep the ratio exact even when a repeating decimal needs truncation.
  const numerator =
    BigInt(q.expectedAmountOut) * 10n ** BigInt(q.inputDecimals);
  const denominator = BigInt(q.amountIn) * 10n ** BigInt(q.outputDecimals);
  const scaled = numerator * 10n ** 12n;
  return {
    numerator: String(numerator),
    denominator: String(denominator),
    display:
      decimal(String(scaled / denominator), 12) +
      " " +
      output +
      " per " +
      input,
    truncated: scaled % denominator !== 0n,
  };
}

export async function devnetSwapQuote(input) {
  const { direction, amountIn, slippageBps } = devnetQuoteInput.parse(input);
  const [from, to] = direction.split("-");
  if (BigInt(amountIn) > (from === "WSOL" ? 1_000_000_000n : 1_000_000n))
    throw Error("Quote at most one devnet test token.");
  let q;
  try {
    q = await getDevnetPoolQuote({
      connection: publicConnection(),
      direction,
      amountIn,
      slippageBps,
    });
  } catch {
    throw Error(
      "Could not verify the devnet pool or obtain a positive output after fees.",
    );
  }
  const quantity = (raw, token, decimals) => ({
    raw,
    token,
    decimals,
    display: decimal(raw, decimals) + " " + token,
  });
  return {
    network: "solana:devnet",
    testOnly: true,
    pool: q.pool,
    direction,
    inputMint: q.inputMint,
    outputMint: q.outputMint,
    slot: q.slot,
    expiresAt: new Date(q.expiresAt).toISOString(),
    amountIn: quantity(amountIn, from, q.inputDecimals),
    expectedAmountOut: quantity(q.expectedAmountOut, to, q.outputDecimals),
    minimumAmountOut: quantity(q.minimumAmountOut, to, q.outputDecimals),
    slippageBps,
    tradeFee: {
      ...quantity(q.feeAmount, from, q.inputDecimals),
      ratePpm: q.feeRatePpm,
    },
    effectivePrice: effectivePrice(q, from, to),
    limits: [
      "Test liquidity can change and does not reflect mainnet prices.",
      "The pool fee is included. Network fees and token account rent are excluded.",
      "This estimate reserves no liquidity. It does not create a transaction, review, signature or settlement.",
    ],
  };
}
