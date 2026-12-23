// Agent Kit source example. Use the release's fixed mainnet verifier first.
// A second reader can only withhold agreement. It cannot replace SDK trust.
import { verifyMainnetPayment } from "qavvi-agent-kit/solana/payment";
import { verifyMainnetUsdcPayment } from "qavvi-agent-kit/solana/usdc";
import { createSettlementWitness } from "../../../src/capsules/settlement-witness.js";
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
  const verified = await verify(saved);
  return { asset, payment: saved, verified };
}

export function createPaymentCorroborator(config) {
  const witness = createSettlementWitness(config);
  return async function corroborate(input) {
    let checked;
    try {
      checked = await primary(input);
    } catch {
      return stop("primary_unverified");
    }
    return witness(checked);
  };
}
