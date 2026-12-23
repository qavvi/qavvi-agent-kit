// Agent Kit source example. Use the release's fixed mainnet verifier first.
// A second reader can only withhold agreement. It cannot replace SDK trust.
import { isDeepStrictEqual } from "node:util";
import { verifyMainnetPayment } from "qavvi-agent-kit/solana/payment";
import { verifyMainnetUsdcPayment } from "qavvi-agent-kit/solana/usdc";
import { mainnetGenesis } from "../../../src/capsules/devnet-rpc.js";
import { paymentTerms } from "../../../src/capsules/payment-terms.js";
import { usdcTerms } from "../../../src/capsules/usdc-terms.js";
import { checkFinalizedRecord, signedCandidate } from "../../../src/capsules/settlement-record.js";
import { fields } from "../../../src/capsules/wire.js";

const stop = (state) => Object.freeze({ state, authorizesCredit: false });

async function primary(input) {
  const { asset, payment } = fields(input, ["asset", "payment"]);
  if (asset !== "SOL" && asset !== "USDC") throw Error();
  const sol = asset === "SOL";
  const key = sol ? "lamports" : "amount";
  // The checkout belongs to the merchant. Capture it before awaiting the
  // SDK so neither asynchronous reader can change what is being compared.
  const saved = structuredClone(
    fields(payment, [
      "review",
      "expectedMessage",
      "expectedChallenge",
      "expectedSignature",
      "sender",
      "recipient",
      key,
      "maxFeeLamports",
    ]),
  );
  if (
    !(saved.expectedMessage instanceof Uint8Array) ||
    !(saved.expectedMessage.buffer instanceof ArrayBuffer)
  )
    throw Error();
  const verify = sol ? verifyMainnetPayment : verifyMainnetUsdcPayment;
  const { network, hardwareVerified, signature, slot, fee, ...details } = await verify(saved);
  if (
    network !== "mainnet-beta" ||
    hardwareVerified !== true ||
    signature !== saved.expectedSignature
  )
    throw Error();
  const terms = sol ? paymentTerms : usdcTerms;
  const { transfer } = terms(
    saved.expectedMessage,
    saved.expectedChallenge,
    saved.sender,
    saved.recipient,
    saved[key],
  );
  return {
    asset,
    signature,
    transfer,
    candidate: signedCandidate(signature, saved.review.message),
    feeCap: BigInt(saved.maxFeeLamports),
    facts: { details, slot, fee },
  };
}

// The trusted adapter returns only the parsed JSON-RPC result. It owns the
// configured endpoint, response envelope checks and size limit. No private
// opening, account, review, authorization header or order ID crosses here.
async function observe(read, method, params) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Error());
    }, 10000);
  });
  try {
    return await Promise.race([read(method, params, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createPaymentCorroborator(config) {
  let read;
  try {
    const settings = fields(config, ["origin", "read"]);
    if (typeof settings.origin !== "string") throw Error();
    const origin = new URL(settings.origin);
    if (
      origin.protocol !== "https:" ||
      origin.origin !== settings.origin ||
      ["api.mainnet.solana.com", "api.mainnet-beta.solana.com"].includes(
        origin.hostname.replace(/\.+$/, ""),
      ) ||
      typeof settings.read !== "function"
    )
      throw Error();
    read = settings.read;
  } catch {
    throw Error("Configure a separate HTTPS mainnet reader on the server.");
  }

  return async function corroborate(input) {
    let checked;
    try {
      checked = await primary(input);
    } catch {
      return stop("primary_unverified");
    }
    let confirmed;
    try {
      if ((await observe(read, "getGenesisHash", [])) !== mainnetGenesis)
        return stop("disagreement");
      confirmed = await observe(read, "getTransaction", [
        checked.signature,
        { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 },
      ]);
      if (confirmed == null) return stop("secondary_unavailable");
    } catch {
      return stop("secondary_unavailable");
    }
    try {
      const facts = checkFinalizedRecord(
        structuredClone(confirmed),
        checked.candidate,
        checked.transfer,
        checked.feeCap,
      );
      if (!isDeepStrictEqual(facts, checked.facts)) return stop("disagreement");
      return Object.freeze({
        state: "matched",
        asset: checked.asset,
        slot: facts.slot,
        feeLamports: String(facts.fee),
        authorizesCredit: false,
      });
    } catch {
      return stop("disagreement");
    }
  };
}
