// Optional local comparison. Keep the disclosure, challenge and worker pin
// out of the block proof request, replay adapter and returned settlement.
import { verifyNativeEdgenetTransfer } from "./edgenet-native.js";
import { verifyFinalizedTransfer } from "./finality-transaction.js";
import { verifySolanaReview } from "./review.js";
import { fields } from "./wire.js";

function check(ok, message) {
  if (!ok) throw Error(message);
}

function hash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export async function verifyReviewedFinalizedTransfer(options) {
  const keys = ["payment", "review", "expectedChallenge", "workerPin"];
  if (Object.hasOwn(options, "verifyHardware")) keys.push("verifyHardware");
  const { payment, review, expectedChallenge, workerPin, verifyHardware } =
    fields(options, keys);
  check(
    hash(expectedChallenge) &&
      hash(workerPin) &&
      (verifyHardware === undefined || typeof verifyHardware === "function"),
    "Supply the independently retained challenge, worker pin and applicable hardware verifier.",
  );
  const candidate = payment.wire;
  check(
    candidate instanceof Uint8Array &&
      ArrayBuffer.isView(candidate) &&
      candidate.buffer instanceof ArrayBuffer &&
      [215, 217, 3898].includes(candidate.byteLength),
    "Expected a complete signed SOL transfer.",
  );
  // Both verifiers consume the same private snapshot, even if a callback
  // yields while the app changes its selected payment or saved review.
  const wire = new Uint8Array(candidate);
  const saved = structuredClone(review);
  const native = wire.length === 3898;
  check(
    (native ? saved?.nonce : saved?.challenge) === expectedChallenge,
    "Private review does not match the expected wallet challenge.",
  );
  if (native)
    check(
      typeof verifyHardware === "function",
      "Native Edgenet review requires hardware verification.",
    );

  const settlement = await verifyFinalizedTransfer({ ...payment, wire });
  const { sender, recipient, lamports, format } = settlement.transfer;
  let evidence;
  if (native) {
    // The native guest binds the entire 164-byte message and exact policy.
    // Never substitute a projected v0 review for a native review.
    evidence = await verifyNativeEdgenetTransfer({
      message: wire.subarray(0, 164),
      policy: {
        genesisHash: settlement.genesisHash,
        sender,
        recipient,
        maxLamports: lamports,
      },
      review: saved,
      workerPin,
      verifyHardware,
    });
  } else {
    const checked = await verifySolanaReview({
      review: saved,
      workerPin,
      verifyHardware,
      candidate: wire,
      format: "transaction",
    });
    check(
      checked.matches &&
        checked.signature === "verified" &&
        checked.policy.genesisHash === settlement.genesisHash &&
        checked.transfer.format === format &&
        checked.transfer.sender === sender &&
        checked.transfer.recipient === recipient &&
        checked.transfer.lamports === lamports,
      "Private review and settled SOL transfer differ.",
    );
    evidence = checked.verified;
  }

  return Object.freeze({
    ...settlement,
    reviewVerified: true,
    hardwareVerified: evidence.hardwareVerified,
    reviewExpiresAt: evidence.expiresAt,
    authorizesSigning: false,
  });
}
