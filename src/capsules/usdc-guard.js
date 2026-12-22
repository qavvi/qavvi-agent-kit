import { createPaymentGuard } from "./payment-shared.js";
import { paymentTransport, paymentTrust } from "./payment-trust.js";
import { usdcTerms } from "./usdc-terms.js";
import { fields } from "./wire.js";

export async function reviewMainnetUsdcPayment(options) {
  return reviewUsdcPayment(options);
}

// Internal Node project transport only. Resolve the exact mint, accounts,
// units and message locally before making an attestation request.
export async function reviewUsdcPayment(options, fetcher) {
  const { message, sender, recipient, amount, challenge } = fields(options, [
    "message",
    "sender",
    "recipient",
    "amount",
    "challenge",
  ]);
  const terms = usdcTerms(message, challenge, sender, recipient, amount);
  return createPaymentGuard(
    terms,
    challenge,
    paymentTrust(),
    paymentTransport(fetcher),
  );
}
