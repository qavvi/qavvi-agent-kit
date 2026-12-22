// Internal handoff for exact, locally checked mainnet terms. Only the public
// payment guards select trust, policy and transport.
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

function signingOptions(options, token) {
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
  const accounts = token && connection.getMultipleAccountsInfoAndContext;
  check(
    !token || typeof accounts === "function",
    "A trusted token account connection is required.",
  );
  return {
    wallet,
    account,
    connection: {
      getGenesisHash: genesis.bind(connection),
      isBlockhashValid: valid.bind(connection),
      ...(token && {
        getMultipleAccountsInfoAndContext: accounts.bind(connection),
      }),
    },
    preflight: { ...config, simulate: true },
    confirm,
    consume,
  };
}

export async function createPaymentGuard(
  { message: bytes, policy, transfer },
  challenge,
  { workerPin, verifyHardware },
  transport,
) {
  const context = {
    message: bytes,
    policy,
    challenge,
    workerPin,
    verifyHardware,
  };
  const proof = await reviewSolanaTransaction({
    ...context,
    transport,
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
      ...signingOptions(options, policy.kind === "spl-transfer"),
    });
  }
  return Object.freeze({ review, transfer, workerPin, expiresAt, sign });
}
