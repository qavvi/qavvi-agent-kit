import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createOneTimeWorker,
  closeOneTimeWorker,
  makeManifest,
  sealRequest,
  openRequest,
  sealTransferResponse,
  openResponse,
  verifyTransferBinding,
} from "../../shared/sealed.js";
import { normalizePolicy, reviewTransfer } from "./transfer.js";
export { createTransferMessage, reviewTransfer } from "./transfer.js";

const version = "qavvi-solana-capsule-v1";
const model = "qavvi/solana-transfer-v1";
const mode = "private-worker";
const hex = (bytes) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
const encode = (data) => btoa(String.fromCharCode(...data));

function check(ok, message = "Invalid Solana Capsule.") {
  if (!ok) throw Error(message);
}
function exact(value, fields) {
  check(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).length === fields.length &&
      fields.every((k) => Object.hasOwn(value, k)),
  );
  return value;
}
function checkHash(text) {
  check(typeof text === "string" && /^[0-9a-f]{64}$/.test(text));
}
function snapshot(bytes) {
  check(
    bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= 1232,
    "Expected Solana message bytes.",
  );
  return new Uint8Array(bytes);
}
function decodeMessage(text) {
  check(typeof text === "string" && text.length <= 1644);
  const message = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  check(encode(message) === text);
  return message;
}
function checkManifest(manifest) {
  check(
    manifest?.mode === mode && manifest.model === model,
    "Expected a Solana transfer worker.",
  );
}
function fresh({ issuedAt, expiresAt }) {
  const now = Date.now();
  check(
    issuedAt <= now + 15000 && now < expiresAt && expiresAt <= now + 90000,
    "Capsule expired or outside its review window.",
  );
}

// Fixed order, UTF-8, string fields only. The random opening and the challenge
// stay off the portable evidence. Network identity comes from trusted policy.
async function commit(message, policy, challenge, opening) {
  checkHash(challenge);
  checkHash(opening);
  const data = new TextEncoder().encode(
    JSON.stringify([
      version,
      opening,
      challenge,
      policy.genesisHash,
      policy.sender,
      policy.recipient,
      policy.maxLamports,
      encode(message),
    ]),
  );
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

export async function createSolanaWorker({ seed, policy }) {
  const trusted = normalizePolicy(policy);
  const worker = await createOneTimeWorker(seed);
  return Object.freeze({
    fingerprint: worker.fingerprint,
    manifest: () => makeManifest(worker, { mode, model }),
    async review(envelope) {
      const { manifest, request } = exact(structuredClone(envelope), [
        "manifest",
        "request",
      ]);
      checkManifest(manifest);
      // openRequest locks and destroys the manifest's random KEM slot before
      // dispatch. The slot cannot be rebuilt from the signing seed on restart.
      const { session, payload } = await openRequest(
        worker,
        manifest,
        request,
        (id, expiresAt) => id === request.id && expiresAt > Date.now(),
      );
      const { message, opening, challenge } = exact(payload, [
        "message",
        "opening",
        "challenge",
      ]);
      const bytes = decodeMessage(message);
      reviewTransfer(bytes, trusted);
      const commitment = await commit(bytes, trusted, challenge, opening);
      return sealTransferResponse(session, commitment);
    },
    close: () => closeOneTimeWorker(worker),
  });
}

// Transport methods only see a signed manifest, ciphertext and signed evidence.
// Never infer the trust pin from the transport.
export async function reviewSolanaTransfer({
  message,
  policy,
  challenge,
  workerPin,
  transport,
}) {
  const bytes = snapshot(message);
  const trusted = normalizePolicy(policy);
  reviewTransfer(bytes, trusted);
  checkHash(workerPin);
  checkHash(challenge);
  const opening = hex(crypto.getRandomValues(new Uint8Array(32)));
  const manifest = structuredClone(await transport.manifest());
  checkManifest(manifest);
  const { request, session } = await sealRequest(manifest, workerPin, {
    message: encode(bytes),
    opening,
    challenge,
  });
  const { reply, binding } = exact(
    structuredClone(await transport.review({ manifest, request })),
    ["reply", "binding"],
  );
  const { payload, evidence } = await openResponse(session, reply);
  const capsule = { version, evidence, binding };
  check(
    exact(payload, ["commitment"]).commitment === binding.commitment,
    "Capsule response mismatch.",
  );
  const result = await inspectSolanaTransfer({
    capsule,
    workerPin,
    message: bytes,
    policy: trusted,
    challenge,
    opening,
  });
  fresh(result);
  return { capsule, opening };
}

// Historical check only. A receipt can remain authentic long after expiry.
export async function verifySolanaCapsule({ capsule, workerPin }) {
  checkHash(workerPin);
  const proof = exact(structuredClone(capsule), [
    "version",
    "evidence",
    "binding",
  ]);
  check(proof.version === version);
  const { evidence, binding } = proof;
  await verifyTransferBinding(evidence, binding, workerPin);
  const { issuedAt, expiresAt, id } = evidence.receipt;
  check(issuedAt < expiresAt, "Invalid review window.");
  return Object.freeze({
    reviewId: id,
    issuedAt,
    expiresAt,
    commitment: binding.commitment,
  });
}

export async function inspectSolanaTransfer({
  capsule,
  workerPin,
  message,
  policy,
  challenge,
  opening,
}) {
  const bytes = snapshot(message);
  const trusted = normalizePolicy(policy);
  const transfer = reviewTransfer(bytes, trusted);
  const review = await verifySolanaCapsule({ capsule, workerPin });
  check(
    (await commit(bytes, trusted, challenge, opening)) === review.commitment,
    "Message, policy or challenge differs from the reviewed Capsule.",
  );
  return Object.freeze({ ...review, transfer, policy: trusted });
}

// The wallet/integration owns the network connection, policy, challenge store,
// confirmation UI and signing boundary. Never source them from a dapp payload.
export async function checkBeforeSigning({
  message,
  capsule,
  workerPin,
  policy,
  opening,
  challenge,
  connection,
  confirm,
  consume,
}) {
  check(
    typeof confirm === "function" && typeof consume === "function",
    "Confirmation and a one-use challenge store are required.",
  );
  const bytes = snapshot(message);
  const review = await inspectSolanaTransfer({
    message: bytes,
    capsule,
    workerPin,
    policy,
    opening,
    challenge,
  });
  fresh(review);
  check(
    (await connection.getGenesisHash()) === review.policy.genesisHash,
    "Wrong Solana network.",
  );
  check((await confirm(review)) === true, "Transfer not approved.");
  fresh(review);
  // Recheck the chain after the UI returns. No transaction bytes go to RPC.
  check(
    (await connection.getGenesisHash()) === review.policy.genesisHash,
    "Wrong Solana network.",
  );
  const valid = await connection.isBlockhashValid(
    review.transfer.recentBlockhash,
    { commitment: "confirmed" },
  );
  check(valid?.value === true, "Blockhash invalid. Request a new review.");
  fresh(review);
  check(
    (await consume(challenge, review.expiresAt)) === true,
    "Challenge unknown, expired or already used.",
  );
  fresh(review);
  return { ...review, message: bytes };
}

// A signing adapter receives an isolated copy of a one-signer unsigned wire
// transaction. Require the wallet to return exactly those bytes plus a valid
// signature. Never broadcast, request a second signature, or retry a rejection.
export async function signReviewedTransfer({ signTransaction, ...input }) {
  check(typeof signTransaction === "function", "Missing wallet adapter.");
  const review = await checkBeforeSigning(input);
  const unsigned = new Uint8Array(65 + review.message.length);
  unsigned[0] = 1;
  unsigned.set(review.message, 65);
  fresh(review);
  const result = await signTransaction(unsigned);
  check(
    result instanceof Uint8Array && result.length === 65 + review.message.length,
    "Invalid signed transaction.",
  );
  const signed = new Uint8Array(result);
  check(
    signed[0] === 1 && review.message.every((v, i) => signed[i + 65] === v),
    "Wallet changed the reviewed transaction.",
  );
  check(
    ed25519.verify(
      signed.subarray(1, 65),
      review.message,
      bs58.decode(review.transfer.sender),
      { zip215: false },
    ),
    "Invalid wallet signature.",
  );
  fresh(review);
  return signed;
}
