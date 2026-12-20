// A private record of one wallet signature and the exact hardware review.
// Recovery can only read an existing payment. No wallet or submit hooks.
import bs58 from "bs58";
import { openArchive, sealArchive } from "./archive-codec.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { paymentTerms } from "./payment-terms.js";
import { paymentTrust } from "./payment-trust.js";
import { verifySolanaReview } from "./review.js";
import { verifyMainnetSettlement } from "./settlement.js";
import { fields } from "./wire.js";

export const paymentRecoveryVersion = "qavvi-encrypted-mainnet-payment-v1";
const invalid =
  "Expected the wallet signature and matching hardware review for one mainnet v0 SOL payment.";

async function verifyEvidence(review, candidate, trust) {
  const { sender, recipient, maxLamports, genesisHash } = fields(
    review.policy,
    ["sender", "recipient", "maxLamports", "genesisHash"],
  );
  if (
    genesisHash !== mainnetGenesis ||
    candidate.length !== 217 ||
    candidate[0] !== 1
  )
    throw Error(invalid);
  paymentTerms(
    candidate.subarray(65),
    review.challenge,
    sender,
    recipient,
    maxLamports,
  );
  const check = await verifySolanaReview({
    review,
    candidate,
    format: "transaction",
    ...trust,
  });
  if (
    !check.matches ||
    check.signature !== "verified" ||
    !check.verified.hardwareVerified
  )
    throw Error(invalid);
}

export async function createPaymentRecovery(options) {
  const { review, signedTransaction, passphrase } = fields(options, [
    "review",
    "signedTransaction",
    "passphrase",
  ]);
  if (
    !(signedTransaction instanceof Uint8Array) ||
    signedTransaction.length !== 217
  )
    throw Error(invalid);
  const candidate = new Uint8Array(signedTransaction);
  const signature = bs58.encode(candidate.subarray(1, 65));
  return sealArchive(
    paymentRecoveryVersion,
    { review, signature },
    passphrase,
    (saved) =>
      verifyEvidence(saved.review, candidate, paymentTrust()).catch(() => {
        throw Error(invalid);
      }),
  );
}

// Internal use only. The local rehearsal can authenticate its file without
// submitting any signature to RPC or claiming network finality.
export async function openPaymentRecovery(archive, passphrase) {
  try {
    const { review, signature } = fields(
      await openArchive(paymentRecoveryVersion, archive, passphrase),
      ["review", "signature"],
    );
    if (
      typeof signature !== "string" ||
      signature.length > 88 ||
      typeof review?.message !== "string" ||
      review.message.length !== 204
    )
      throw Error(invalid);
    const sig = bs58.decode(signature);
    if (sig.length !== 64 || bs58.encode(sig) !== signature)
      throw Error(invalid);
    const candidate = Uint8Array.of(
      1,
      ...sig,
      ...Uint8Array.from(atob(review.message), (c) => c.charCodeAt(0)),
    );
    const trust = paymentTrust();
    await verifyEvidence(review, candidate, trust);
    return { review, signature, trust };
  } catch {
    throw Error(
      "Cannot open payment recovery. Check the file, passphrase and trusted hardware evidence.",
    );
  }
}

export async function verifyPaymentRecovery(options) {
  const { archive, passphrase } = fields(options, ["archive", "passphrase"]);
  const { review, signature, trust } = await openPaymentRecovery(
    archive,
    passphrase,
  );
  const result = await verifyMainnetSettlement({
    review,
    expectedSignature: signature,
    maxFeeLamports: "5000",
    ...trust,
  });
  if (result.kind !== "sol-transfer" || result.fee !== 5000)
    throw Error(invalid);
  return Object.freeze({
    verified: true,
    scope: "mainnet-payment",
    kind: result.kind,
    slot: result.slot,
    feeLamports: result.fee,
    hardwareVerified: result.hardwareVerified,
    authorizesSigning: false,
  });
}

// A wallet can use its own mainnet reader after a local unlock. The public
// signature is returned only after hardware and signed bytes match. Never
// mistake an unlocked historical review for a finalized payment.
export async function unlockPaymentRecovery(options) {
  const { archive, passphrase } = fields(options, ["archive", "passphrase"]);
  const { review, signature } = await openPaymentRecovery(archive, passphrase);
  return Object.freeze({ review: Object.freeze(review), signature });
}
