// A one-use wallet handoff for one exact mainnet SOL payment. The TDX worker
// signs the review. Only an authorized Wallet Standard account signs the wire.
import { paymentTerms } from "./payment-terms.js";
import { paymentTransport, paymentTrust } from "./payment-trust.js";
import { createSolanaReview } from "./review.js";
import { reviewSolanaTransaction } from "./solana.js";
import { signWithWallet } from "./wallet.js";
import { fields } from "./wire.js";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function freezeReview(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeReview(child);
    Object.freeze(value);
  }
  return value;
}

function signingOptions(options) {
  const { wallet, account, connection, confirm, consume, preflight } = fields(
    options,
    ["wallet", "account", "connection", "confirm", "consume", "preflight"],
  );
  const names = ["maxFeeLamports", "rpc", "allowDisclosure"];
  const explicit = Object.hasOwn(preflight ?? {}, "simulate");
  if (explicit) names.push("simulate");
  const config = fields(preflight, names);
  check(
    !explicit || config.simulate === true,
    "Payment simulation is required.",
  );

  // Keep the wallet and account live for revocation checks. Capture trusted
  // RPC methods and callbacks before any async verification or confirmation.
  const genesis = connection?.getGenesisHash;
  const valid = connection?.isBlockhashValid;
  check(
    typeof genesis === "function" && typeof valid === "function",
    "A trusted Solana connection is required.",
  );
  return {
    wallet,
    account,
    connection: {
      getGenesisHash: genesis.bind(connection),
      isBlockhashValid: valid.bind(connection),
    },
    preflight: { ...config, simulate: true },
    confirm,
    consume,
  };
}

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
  const {
    message: bytes,
    policy,
    transfer,
  } = paymentTerms(message, challenge, sender, recipient, lamports);
  const { workerPin, verifyHardware } = paymentTrust();
  const context = {
    message: bytes,
    policy,
    challenge,
    workerPin,
    verifyHardware,
  };
  const proof = await reviewSolanaTransaction({
    ...context,
    transport: paymentTransport(fetcher),
    walletPolicy: true,
  });
  const review = freezeReview(
    await createSolanaReview({ ...context, ...proof }),
  );
  const { expiresAt } = review.capsule.evidence.receipt;
  check(Date.now() < expiresAt, "Payment review expired.");

  let attempted = false;
  async function sign(options) {
    check(!attempted, "Request a fresh payment review before signing again.");
    // Claim synchronously, even on rejection. The application's durable
    // challenge store prevents reuse across multiple handles or sessions.
    attempted = true;
    check(Date.now() < expiresAt, "Payment review expired.");
    return signWithWallet({
      ...context,
      ...proof,
      ...signingOptions(options),
    });
  }
  return Object.freeze({ review, transfer, workerPin, expiresAt, sign });
}
