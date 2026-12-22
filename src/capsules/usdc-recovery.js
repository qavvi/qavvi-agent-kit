// One USDC review and the wallet's signature. The existing archive codec
// authenticates the asset-specific version with the encrypted record.
import bs58 from "bs58";
import { openArchive, sealArchive } from "./archive-codec.js";
import { paymentTrust } from "./payment-trust.js";
import { verifySolanaReview } from "./review.js";
import { verifyMainnetUsdcPayment } from "./usdc-settlement.js";
import { usdcTerms } from "./usdc-terms.js";
import { amount as units, fields } from "./wire.js";

export const usdcPaymentRecoveryVersion =
  "qavvi-encrypted-mainnet-usdc-payment-v1";
const invalid =
  "Expected a signed mainnet USDC transfer and matching hardware review.";
const unavailable =
  "Cannot open USDC payment recovery. Check the file, passphrase and trusted hardware evidence.";

// Local evidence checks authenticate a payment, without asserting settlement
// or trusting the archive to identify the merchant's order.
async function authenticate(review, candidate) {
  if (candidate.length !== 281 || candidate[0] !== 1) throw Error(invalid);
  const { sender, recipient, maxAmount } = review.policy;
  const { policy } = usdcTerms(
    candidate.subarray(65),
    review.challenge,
    sender,
    recipient,
    maxAmount,
  );
  const names = Object.keys(policy);
  const saved = fields(review.policy, names);
  if (names.some((name) => policy[name] !== saved[name])) throw Error(invalid);
  const checked = await verifySolanaReview({
    review,
    candidate,
    format: "transaction",
    ...paymentTrust(),
  });
  if (
    !checked.matches ||
    checked.signature !== "verified" ||
    !checked.verified.hardwareVerified
  )
    throw Error(invalid);
}

export async function createUsdcPaymentRecovery(options) {
  const { review, signedTransaction, passphrase } = fields(options, [
    "review",
    "signedTransaction",
    "passphrase",
  ]);
  if (
    !(signedTransaction instanceof Uint8Array) ||
    !(signedTransaction.buffer instanceof ArrayBuffer) ||
    signedTransaction.length !== 281
  )
    throw Error(invalid);
  const candidate = new Uint8Array(signedTransaction);
  const signature = bs58.encode(candidate.subarray(1, 65));
  return sealArchive(
    usdcPaymentRecoveryVersion,
    { review, signature },
    passphrase,
    (saved) =>
      authenticate(saved.review, candidate).catch(() => {
        throw Error(invalid);
      }),
  );
}

// Never expose decrypted contents until the applicable verifier succeeds.
async function readRecord(archive, passphrase) {
  try {
    const { review, signature } = fields(
      await openArchive(usdcPaymentRecoveryVersion, archive, passphrase),
      ["review", "signature"],
    );
    if (
      typeof signature !== "string" ||
      signature.length < 64 ||
      signature.length > 88 ||
      typeof review?.message !== "string" ||
      review.message.length !== 288
    )
      throw Error(unavailable);
    return { review, signature };
  } catch {
    throw Error(unavailable);
  }
}

function immutable(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

export async function unlockUsdcPaymentRecovery(options) {
  const { archive, passphrase } = fields(options, ["archive", "passphrase"]);
  try {
    const { review, signature } = await readRecord(archive, passphrase);
    const bytes = bs58.decode(signature);
    if (bytes.length !== 64 || bs58.encode(bytes) !== signature)
      throw Error(unavailable);
    const candidate = Uint8Array.of(
      1,
      ...bytes,
      ...Uint8Array.from(atob(review.message), (c) => c.charCodeAt(0)),
    );
    await authenticate(review, candidate);
    return immutable({ review, signature });
  } catch {
    throw Error(unavailable);
  }
}

export async function verifyUsdcPaymentRecovery(options) {
  const {
    archive,
    passphrase,
    expectedMessage,
    expectedChallenge,
    sender,
    recipient,
    amount,
    maxFeeLamports,
  } = fields(options, [
    "archive",
    "passphrase",
    "expectedMessage",
    "expectedChallenge",
    "sender",
    "recipient",
    "amount",
    "maxFeeLamports",
  ]);
  // Snapshot the independent order before opening the file. The merchant
  // verifier authenticates the evidence and checks the wallet signature
  // before making either RPC read. No claim or submission hook is accepted.
  units(maxFeeLamports);
  const { message } = usdcTerms(
    expectedMessage,
    expectedChallenge,
    sender,
    recipient,
    amount,
  );
  const { review, signature } = await readRecord(archive, passphrase);
  const result = await verifyMainnetUsdcPayment({
    review,
    expectedSignature: signature,
    expectedMessage: message,
    expectedChallenge,
    sender,
    recipient,
    amount,
    maxFeeLamports,
  });
  return Object.freeze({
    verified: true,
    scope: "mainnet-usdc-payment",
    kind: result.kind,
    slot: result.slot,
    feeLamports: result.fee,
    hardwareVerified: result.hardwareVerified,
    authorizesSigning: false,
  });
}
