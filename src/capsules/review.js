// A private disclosure of one archived exchange. Trust configuration and
// wallet authority always stay outside this file.
import { inspectSolanaTransaction } from "./solana.js";
import { compareSolanaMessage } from "./compare.js";
import { fields } from "./wire.js";

const version = "qavvi-private-solana-review-v1";
const encode = (bytes) => btoa(String.fromCharCode(...bytes));

function copy(bytes, max) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > max)
    throw Error("Invalid Solana bytes.");
  return new Uint8Array(bytes);
}

function readMessage(value) {
  if (typeof value === "string" && value.length > 0 && value.length <= 1556) {
    const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    if (bytes.length <= 1167 && encode(bytes) === value) return bytes;
  }
  throw Error("Invalid private review message.");
}

export async function createSolanaReview({
  capsule,
  opening,
  challenge,
  policy,
  message,
  workerPin,
  verifyHardware,
}) {
  // Never serialize the developer's options, transport or connection.
  const bytes = copy(message, 1167);
  const snapshot = structuredClone({ capsule, opening, challenge, policy });
  const checked = await inspectSolanaTransaction({
    ...snapshot,
    message: bytes,
    workerPin,
    verifyHardware,
  });
  return Object.freeze({
    version,
    capsule: snapshot.capsule,
    opening,
    challenge,
    policy: checked.policy,
    message: encode(bytes),
  });
}

export async function verifySolanaReview({
  review,
  workerPin,
  verifyHardware,
  candidate,
  format = "message",
}) {
  // Capture caller-owned inputs before any signature checks or hardware I/O.
  const actual = copy(candidate, 1232);
  if (format !== "transaction" && format !== "message")
    throw Error("Unknown candidate format.");
  const saved = fields(structuredClone(review), [
    "version",
    "capsule",
    "policy",
    "message",
    "challenge",
    "opening",
  ]);
  if (saved.version !== version)
    throw Error("Expected a private Solana review.");
  const message = readMessage(saved.message);
  const { policy, transfer, ...verified } = await inspectSolanaTransaction({
    capsule: saved.capsule,
    opening: saved.opening,
    challenge: saved.challenge,
    policy: saved.policy,
    message,
    workerPin,
    verifyHardware,
  });
  const result = compareSolanaMessage({
    policy,
    message,
    candidate: actual,
    format,
  });
  return Object.freeze({
    ...result,
    verified: Object.freeze(verified),
    transfer,
    policy,
    authorizesSigning: false,
  });
}
