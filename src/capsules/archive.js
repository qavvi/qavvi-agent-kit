// A password protects the file at rest. The independent worker pin authenticates
// the review on both paths. No keys, hints or transaction metadata in the header.
import { verifySolanaReview } from "./review.js";
import { sealArchive, openArchive } from "./archive-codec.js";

export const encryptedReviewVersion = "qavvi-encrypted-solana-review-v1";
const fail =
  "Cannot open this review. Check the file, passphrase, worker fingerprint and any required TDX measurements.";

async function authenticate(review, workerPin, verifyHardware) {
  if (typeof review?.message !== "string" || review.message.length > 1556)
    throw Error(fail);
  const result = await verifySolanaReview({
    review,
    workerPin,
    verifyHardware,
    candidate: Uint8Array.from(atob(review.message), (c) => c.charCodeAt(0)),
  });
  if (!result.matches) throw Error(fail);
}

export async function encryptSolanaReview({
  review,
  workerPin,
  verifyHardware,
  passphrase,
}) {
  return sealArchive(encryptedReviewVersion, review, passphrase, (saved) =>
    authenticate(saved, workerPin, verifyHardware).catch(() => {
      throw Error(
        "Cannot encrypt an unverified review. Check the worker fingerprint and required TDX measurements.",
      );
    }),
  );
}

export async function decryptSolanaReview({
  archive,
  workerPin,
  verifyHardware,
  passphrase,
}) {
  try {
    const review = await openArchive(
      encryptedReviewVersion,
      archive,
      passphrase,
    );
    await authenticate(review, workerPin, verifyHardware);
    return Object.freeze(review);
  } catch {
    throw Error(fail);
  }
}
