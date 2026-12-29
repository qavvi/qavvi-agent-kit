// Read only the public 402 challenge. No wallet, payment header or paid retry.
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  BRIDGE_NOTICE, HEADER_PAYMENT_REQUIRED, HOSTED_RECEIPT_KEY,
  NETWORK_MAINNET_BRIDGE, base58Decode, decodeReceiptKey, orderFromTerms,
  receiptKeyFingerprint,
} from "@pq402xyz/sdk";
import { parseProjectJson } from "../../src/project-json.mjs";

// Local policy for one product. Never update these from a response.
const resource = "https://pq402.com/api/v1/paid/mainnet/solana-snapshot";
const payTo = "Axvu68YJDVczhJox5t5SMZtjGLWN8APeciWukud5wbb4";
const amount = "100000";
const orderPin = "1283fbe3f85eda16b07b228366fde6f9725831b8d13201e1c1e4eb6f36026743";
const limit = 8192;

function check(condition) {
  if (!condition) throw Error();
}

export async function inspectQuote(response) {
  try {
    check(response.status === 402 && !response.redirected);
    check(/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")));
    const header = response.headers.get(HEADER_PAYMENT_REQUIRED);
    check(header && header.length <= 4 * Math.ceil(limit / 3));
    const buffer = Buffer.alloc(limit);
    let size = 0;
    for await (const bytes of response.body) {
      check(bytes.length <= limit - size);
      buffer.set(bytes, size);
      size += bytes.length;
    }
    const bytes = buffer.subarray(0, size);
    check(bytes.toString("base64") === header);
    const quote = parseProjectJson(bytes, limit);
    const offer = quote.accepts[0];
    const { receiptPublicKey, recentBlockhash, lastValidBlockHeight, order } = offer.extra;
    // Require this exact offer, with no split, extra options or fallback network.
    check(isDeepStrictEqual(quote, {
      x402Version: 2,
      error: "PAYMENT-SIGNATURE header is required",
      resource: { url: resource, description: "Solana snapshot", mimeType: "application/json" },
      accepts: [{
        scheme: "exact", network: NETWORK_MAINNET_BRIDGE, amount, asset: "SOL", payTo,
        maxTimeoutSeconds: 300,
        extra: {
          notice: BRIDGE_NOTICE, authorizationScheme: "ml-dsa-65",
          transferScheme: "ed25519", commitment: "finalized", submit: "server",
          receiptPublicKey, recentBlockhash, lastValidBlockHeight,
          checkoutId: "paid-solana-snapshot", order, orderDigest: orderPin,
        },
      }],
    }));
    check(typeof recentBlockhash === "string" && recentBlockhash.length <= 44 &&
      base58Decode(recentBlockhash).length === 32);
    check(Number.isSafeInteger(lastValidBlockHeight) && lastValidBlockHeight > 0);
    const key = decodeReceiptKey(receiptPublicKey);
    check(key && Buffer.from(key).toString("base64") === receiptPublicKey);
    check(receiptKeyFingerprint(key) === HOSTED_RECEIPT_KEY);
    check(orderFromTerms(offer) === orderPin);

    // Anyone can copy the public key. Neither this quote nor its blockhash
    // proves a payment, a signature, or that the blockhash is still usable.
    return {
      resource, network: offer.network, payTo, amountLamports: amount,
      orderDigest: orderPin, receiptKeyMatched: true, termsMatched: true,
      authenticated: false, paymentSent: false, settlementVerified: false,
    };
  } catch {
    await response.body?.cancel().catch(() => {});
    throw Error("Invalid PQPay quote.");
  }
}

export async function requestQuote(args) {
  if (args.length !== 1 || args[0] !== "--live") throw Error("Usage: node quote.mjs --live");
  const response = await fetch(resource, {
    method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(10000),
  });
  return inspectQuote(response);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await requestQuote(process.argv.slice(2)), null, 2));
  } catch {
    console.error(process.argv.length === 3 && process.argv[2] === "--live"
      ? "Could not validate the PQPay quote." : "Usage: node quote.mjs --live");
    process.exitCode = 1;
  }
}
