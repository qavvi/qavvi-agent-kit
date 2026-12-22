// A one-use wallet handoff for one exact mainnet SOL payment. The TDX worker
// signs the review. Only an authorized Wallet Standard account signs the wire.
import { paymentTerms } from "./payment-terms.js";
import { paymentTransport, paymentTrust } from "./payment-trust.js";
import { createPaymentGuard } from "./payment-shared.js";
import { fields } from "./wire.js";

export async function reviewMainnetPayment(options) {
  return reviewPayment(options);
}

// Internal entry point for the Node project client. This is intentionally
// absent from the public payment export and cannot replace the trust pins.
export async function reviewPayment(options, fetcher) {
  const { message, sender, recipient, lamports, challenge } = fields(options, [
    "message",
    "sender",
    "recipient",
    "lamports",
    "challenge",
  ]);
  const terms = paymentTerms(message, challenge, sender, recipient, lamports);
  return createPaymentGuard(
    terms,
    challenge,
    paymentTrust(),
    paymentTransport(fetcher),
  );
}
