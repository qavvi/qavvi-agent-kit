import { z } from "zod";
import { quoteMainnetSwap } from "./capsules/mainnet-quote.js";

export const mainnetQuoteInput = z.strictObject({
  amountIn: z
    .string()
    .regex(/^(?:[1-9][0-9]{0,5}|1000000)$/)
    .describe("Exact WSOL lamports, 1 to 1000000 (0.001 WSOL maximum)."),
  slippageBps: z
    .number()
    .int()
    .min(0)
    .max(500)
    .describe("Maximum slippage in whole basis points. 50 means 0.5%."),
  allowPublicRpc: z
    .literal(true)
    .describe("Set only after the user agrees to a public mainnet RPC read."),
});

function quantity(raw, token, decimals) {
  const digits = raw.padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  const display = whole + (fraction ? "." + fraction : "") + " " + token;
  return { raw, token, decimals, display };
}

export async function mainnetSwapQuote(input) {
  const { amountIn, slippageBps } = mainnetQuoteInput.parse(input);
  let quote;
  try {
    quote = await quoteMainnetSwap({ amountIn, slippageBps });
  } catch {
    // Never forward RPC errors or fall back to test liquidity.
    throw Error(
      "Could not verify the mainnet reference pool or obtain a positive output after fees.",
    );
  }
  return {
    network: quote.network,
    direction: "WSOL-USDC",
    referenceOnly: true,
    pool: quote.pool,
    slot: quote.slot,
    expiresAt: new Date(quote.expiresAt).toISOString(),
    inputMint: quote.inputMint,
    outputMint: quote.outputMint,
    amountIn: quantity(amountIn, "WSOL", quote.inputDecimals),
    expectedAmountOut: quantity(
      quote.expectedAmountOut,
      "USDC",
      quote.outputDecimals,
    ),
    minimumAmountOut: quantity(
      quote.minimumAmountOut,
      "USDC",
      quote.outputDecimals,
    ),
    slippageBps,
    priceImpactBps: quote.priceImpactBps,
    tradeFee: {
      ...quantity(quote.feeAmount, "WSOL", quote.inputDecimals),
      ratePpm: quote.feeRatePpm,
    },
    limits: [
      "One small reference pool with limited liquidity. Prices may differ from other venues.",
      "Curve impact excludes fees and rounds up to whole basis points. The estimate includes the pool fee and excludes rent and network fees.",
      "This estimate cannot authorize or execute a swap. No transaction is created or signed.",
    ],
  };
}
