import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createOneTimeWorker,
  createHostedIdentity,
  hostedModel,
  closeOneTimeWorker,
  makeManifest,
  verifyManifest,
  sealRequest,
  openRequest,
  sealTransferResponse,
  openResponse,
  verifyTransferBinding,
} from "../../shared/sealed.js";
import { normalizePolicy, reviewTransfer } from "./transfer.js";
import { hostedTransport } from "./http.js";
import {
  normalizeTokenPolicy,
  reviewTokenTransfer,
  assertTokenAccounts,
} from "./token.js";
import { normalizeSwapPolicy, reviewSwap, assertSwapAccounts } from "./swap.js";
export {
  associatedTokenAddress,
  createTokenTransferMessage,
  reviewTokenTransfer,
} from "./token.js";
export { createSwapMessage, reviewSwap } from "./swap.js";
export { createTransferMessage, reviewTransfer } from "./transfer.js";

const version = "qavvi-solana-capsule-v1";
const legacy = "qavvi/solana-transfer-v1";
const transaction = "qavvi/solana-transaction-v2";
const tdx = "qavvi/solana-tdx-v2";
const walletTdx = "qavvi/solana-tdx-wallet-v1";
const hardwareModel = (model) => model === tdx || model === walletTdx;
const sendsPolicy = (model) => model === hostedModel || model === walletTdx;
// Do not expose the asset type, message length or number of digits in the
// wallet's limits through the size of a relay-visible encrypted request.
const walletFrame = 6144;
function frameSize(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
const v2 = "qavvi-solana-capsule-v2";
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
function checkManifest(manifest, expected) {
  check(
    manifest?.mode === mode && manifest.model === expected,
    "Unexpected Capsule worker.",
  );
}

function fresh({ issuedAt, expiresAt }) {
  const now = Date.now();
  check(
    issuedAt <= now + 15000 && now < expiresAt && expiresAt <= now + 90000,
    "Capsule expired or outside its review window.",
  );
}

function normalize(value) {
  const kind = value && Object.getOwnPropertyDescriptor(value, "kind")?.value;
  if (kind === "spl-transfer") return normalizeTokenPolicy(value);
  if (kind === "raydium-swap") return normalizeSwapPolicy(value);
  return normalizePolicy(value);
}
function decode(bytes, policy) {
  if (policy.kind === "spl-transfer") return reviewTokenTransfer(bytes, policy);
  if (policy.kind === "raydium-swap") return reviewSwap(bytes, policy);
  return reviewTransfer(bytes, policy);
}
async function checkAccounts(transfer, connection) {
  if (transfer.kind === "spl-transfer")
    return assertTokenAccounts(transfer, connection);
  if (transfer.kind === "raydium-swap")
    return assertSwapAccounts(transfer, connection);
  return 0;
}

function profile(policy, hardware, walletPolicy = false) {
  check(typeof walletPolicy === "boolean", "Invalid wallet policy option.");
  if (walletPolicy) {
    check(
      typeof hardware === "function",
      "Wallet policy requires hardware attestation.",
    );
    return walletTdx;
  }
  if (hardware !== undefined) {
    check(
      typeof hardware === "function",
      "Missing hardware verifier or quote source.",
    );
    return tdx;
  }
  return policy.kind ? transaction : legacy;
}
function digest(algorithm, values) {
  return crypto.subtle
    .digest(algorithm, new TextEncoder().encode(JSON.stringify(values)))
    .then((buffer) => new Uint8Array(buffer));
}

// Keep existing SOL proofs valid. New profiles include a domain and the full,
// exact normalized policy, sorted by field name, in the salted commitment.
async function commit(message, policy, challenge, opening, model) {
  checkHash(challenge);
  checkHash(opening);
  const fields =
    model === legacy
      ? [
          version,
          opening,
          challenge,
          policy.genesisHash,
          policy.sender,
          policy.recipient,
          policy.maxLamports,
        ]
      : [
          v2,
          model,
          opening,
          challenge,
          Object.entries(policy).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        ];
  return hex(await digest("SHA-256", [...fields, encode(message)]));
}

// A wallet-issued challenge and client-only randomness prevent prefetching.
// A verifier can authenticate the signed quote without seeing either secret.
// Only a verifier with the private opening can tie the nonce to this session.
async function quoteNonce(challenge, opening) {
  checkHash(challenge);
  checkHash(opening);
  return hex(
    await digest("SHA-256", ["qavvi-solana-nonce-v1", challenge, opening]),
  );
}
function reportData(m, nonce) {
  checkHash(nonce);
  return digest("SHA-512", [
    "qavvi-solana-tdx-v1",
    nonce,
    m.version,
    m.mode,
    m.model,
    m.issuedAt,
    m.expiresAt,
    m.fingerprint,
    m.signingKey,
    m.kemKey,
    m.signature,
  ]);
}
async function checkHardware(manifest, attestation, verifyHardware) {
  check(
    typeof verifyHardware === "function",
    "A trusted hardware verifier is required.",
  );
  const { nonce, quote } = exact(attestation, ["nonce", "quote"]);
  check(typeof quote === "string" && quote.length <= 21848);
  const bytes = Uint8Array.from(atob(quote), (c) => c.charCodeAt(0));
  check(bytes.length > 0 && bytes.length <= 16384 && encode(bytes) === quote);
  check(
    (await verifyHardware({
      quote: bytes,
      reportData: await reportData(manifest, nonce),
    })) === true,
    "Capsule hardware attestation failed.",
  );
}

export async function createSolanaWorker({
  seed,
  policy,
  attest,
  walletPolicy,
}) {
  check(
    !walletPolicy || policy === undefined,
    "Select exactly one policy source.",
  );
  const trusted = walletPolicy ? undefined : normalize(policy);
  const model = profile(trusted, attest, walletPolicy);
  const worker = await createOneTimeWorker(seed);
  return Object.freeze({
    ...reviewWorker(worker, model, trusted),
    async manifest() {
      check(
        !hardwareModel(model),
        "This worker requires a fresh attestation challenge.",
      );
      return makeManifest(worker, { mode, model });
    },
    async attestedManifest(nonce) {
      check(
        hardwareModel(model),
        "This worker does not provide hardware attestation.",
      );
      checkHash(nonce);
      const manifest = await makeManifest(worker, { mode, model });
      // Only quote a manifest generated inside this worker. A caller can
      // supply a nonce, never an arbitrary report or an external worker key.
      const quote = await attest(await reportData(manifest, nonce));
      check(
        quote instanceof Uint8Array &&
          quote.length > 0 &&
          quote.length <= 16384,
        "Invalid hardware quote.",
      );
      return { manifest, attestation: { nonce, quote: encode(quote) } };
    },
  });
}

export async function createHostedWorker(options) {
  const { seed, store } = exact(options, ["seed", "store"]);
  const worker = await createHostedIdentity(seed, store);
  return Object.freeze({
    ...reviewWorker(worker, hostedModel),
    manifest: () => makeManifest(worker, { mode, model: hostedModel }),
  });
}

function reviewWorker(worker, model, workerPolicy) {
  return {
    fingerprint: worker.fingerprint,
    async review(envelope) {
      const { manifest, request } = exact(structuredClone(envelope), [
        "manifest",
        "request",
      ]);
      checkManifest(manifest, model);
      // The private worker destroys the one-use KEM slot before dispatch.
      const { session, payload } = await openRequest(
        worker,
        manifest,
        request,
        (id, expiresAt) => id === request.id && expiresAt > Date.now(),
      );
      const names = ["message", "opening", "challenge"];
      if (sendsPolicy(model)) names.push("policy");
      if (model === walletTdx) {
        names.push("padding");
        check(
          frameSize(payload) === walletFrame &&
            typeof payload.padding === "string" &&
            /^ *$/.test(payload.padding),
        );
      }
      const { message, opening, challenge } = exact(payload, names);
      // A hosted review enforces the exact caller-supplied limits. It makes
      // no independent claim about who authorized them. The wallet must
      // supply its own matching policy again before signing.
      const trusted = sendsPolicy(model)
        ? normalize(payload.policy)
        : workerPolicy;
      const bytes = decodeMessage(message);
      decode(bytes, trusted);
      const commitment = await commit(
        bytes,
        trusted,
        challenge,
        opening,
        model,
      );
      return sealTransferResponse(session, commitment);
    },
    close: () => closeOneTimeWorker(worker),
  };
}

export async function reviewSolanaTransaction({
  message,
  policy,
  challenge,
  workerPin,
  transport,
  verifyHardware,
  walletPolicy,
}) {
  const trusted = normalize(policy);
  return requestReview(
    { message, challenge, workerPin, transport },
    trusted,
    profile(trusted, verifyHardware, walletPolicy),
    verifyHardware,
  );
}

// Explicit enrollment only. The independent hardware verifier authenticates
// the release and its fresh, guest-generated key before it becomes a pin.
// Neither a failed review nor an unexpected key change triggers enrollment.
export async function enrollTdxWalletWorker({ transport, verifyHardware }) {
  check(
    typeof verifyHardware === "function",
    "A trusted hardware verifier is required.",
  );
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const { manifest, attestation } = exact(
    structuredClone(await transport.attestedManifest(nonce)),
    ["manifest", "attestation"],
  );
  checkManifest(manifest, walletTdx);
  check(attestation?.nonce === nonce, "Attestation challenge mismatch.");
  checkHash(manifest.fingerprint);
  await verifyManifest(manifest, manifest.fingerprint);
  await checkHardware(manifest, attestation, verifyHardware);
  await verifyManifest(manifest, manifest.fingerprint);
  return manifest.fingerprint;
}

export async function reviewHostedTransaction({
  message,
  policy,
  challenge,
  workerPin,
  url = "https://qavvi.xyz/api/solana/v1",
  fetch,
  verifyHardware,
  ...unsupported
}) {
  check(
    verifyHardware === undefined && Object.keys(unsupported).length === 0,
    "Hosted software review does not accept hardware or custom profile settings.",
  );
  return requestReview(
    {
      message,
      challenge,
      workerPin,
      transport: hostedTransport({ url, fetch }),
    },
    normalize(policy),
    hostedModel,
  );
}

async function requestReview(
  { message, challenge, workerPin, transport },
  trusted,
  model,
  verifyHardware,
) {
  const bytes = snapshot(message);
  decode(bytes, trusted);
  checkHash(workerPin);
  checkHash(challenge);
  const opening = hex(crypto.getRandomValues(new Uint8Array(32)));
  let manifest, attestation;
  if (hardwareModel(model)) {
    const nonce = await quoteNonce(challenge, opening);
    check(
      typeof transport.attestedManifest === "function",
      "Worker transport does not support attestation.",
    );
    ({ manifest, attestation } = exact(
      structuredClone(await transport.attestedManifest(nonce)),
      ["manifest", "attestation"],
    ));
    checkManifest(manifest, model);
    check(attestation?.nonce === nonce, "Attestation challenge mismatch.");
    await verifyManifest(manifest, workerPin);
    await checkHardware(manifest, attestation, verifyHardware);
  } else {
    manifest = structuredClone(await transport.manifest());
    checkManifest(manifest, model);
  }
  const payloadToSeal = {
    message: encode(bytes),
    opening,
    challenge,
    ...(sendsPolicy(model) ? { policy: trusted } : {}),
  };
  if (model === walletTdx) {
    payloadToSeal.padding = "";
    const space = walletFrame - frameSize(payloadToSeal);
    check(space >= 0, "Message and policy exceed the hardware review limit.");
    payloadToSeal.padding = " ".repeat(space);
  }
  const { request, session } = await sealRequest(
    manifest,
    workerPin,
    payloadToSeal,
  );
  const { reply, binding } = exact(
    structuredClone(await transport.review({ manifest, request })),
    ["reply", "binding"],
  );
  const { payload, evidence } = await openResponse(session, reply);
  const capsule = {
    version: model === legacy ? version : v2,
    evidence,
    binding,
    ...(attestation ? { attestation } : {}),
  };
  check(
    exact(payload, ["commitment"]).commitment === binding.commitment,
    "Capsule response mismatch.",
  );
  // openResponse authenticated and linked this exact manifest to this reply.
  // The caller's wallet validates the full evidence again during handoff.
  await verifyTransferBinding(evidence, binding, workerPin);
  check(
    binding.commitment ===
      (await commit(bytes, trusted, challenge, opening, model)),
    "Message, policy or challenge differs from the reviewed Capsule.",
  );
  fresh(evidence.receipt);
  return { capsule, opening };
}

// A worker signature alone never satisfies a request for hardware verification.
async function authenticate(proof, workerPin, verifyHardware) {
  checkHash(workerPin);
  const { evidence, binding } = proof;
  const model = evidence?.manifest?.model;
  check(
    [legacy, transaction, tdx, walletTdx, hostedModel].includes(model) &&
      proof.version === (model === legacy ? version : v2),
  );
  exact(
    proof,
    hardwareModel(model)
      ? ["version", "evidence", "binding", "attestation"]
      : ["version", "evidence", "binding"],
  );
  check(
    hardwareModel(model) || verifyHardware === undefined,
    "Required hardware evidence is missing.",
  );
  await verifyTransferBinding(evidence, binding, workerPin);
  if (hardwareModel(model))
    await checkHardware(evidence.manifest, proof.attestation, verifyHardware);
  const { issuedAt, expiresAt, id } = evidence.receipt;
  check(issuedAt < expiresAt, "Invalid review window.");
  return Object.freeze({
    reviewId: id,
    issuedAt,
    expiresAt,
    commitment: binding.commitment,
    hardwareVerified: hardwareModel(model),
  });
}

export async function verifySolanaCapsule({
  capsule,
  workerPin,
  verifyHardware,
}) {
  return authenticate(structuredClone(capsule), workerPin, verifyHardware);
}

export async function inspectSolanaTransaction({
  capsule,
  workerPin,
  message,
  policy,
  challenge,
  opening,
  verifyHardware,
}) {
  const bytes = snapshot(message);
  const trusted = normalize(policy);
  const transfer = decode(bytes, trusted);
  const proof = structuredClone(capsule);
  const manifest = proof?.evidence?.manifest;
  const model =
    verifyHardware === undefined && manifest?.model === hostedModel
      ? hostedModel
      : profile(trusted, verifyHardware, manifest?.model === walletTdx);
  checkManifest(manifest, model);
  if (hardwareModel(model))
    check(
      proof.attestation?.nonce === (await quoteNonce(challenge, opening)),
      "Attestation challenge mismatch.",
    );
  const review = await authenticate(proof, workerPin, verifyHardware);
  check(
    (await commit(bytes, trusted, challenge, opening, model)) ===
      review.commitment,
    "Message, policy or challenge differs from the reviewed Capsule.",
  );
  return Object.freeze({ ...review, transfer, policy: trusted });
}

// The original transfer API remains SOL-only. Never reinterpret a swap as a
// simple payment in a caller that has not opted into the transaction API.
export async function reviewSolanaTransfer(input) {
  const options = { ...input };
  return reviewSolanaTransaction({
    ...options,
    policy: normalizePolicy(options.policy),
  });
}
export async function inspectSolanaTransfer(input) {
  const options = { ...input };
  return inspectSolanaTransaction({
    ...options,
    policy: normalizePolicy(options.policy),
  });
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
  verifyHardware,
  authorizeRpc,
}) {
  check(
    typeof confirm === "function" && typeof consume === "function",
    "Confirmation and a one-use challenge store are required.",
  );
  const bytes = snapshot(message);
  const review = await inspectSolanaTransaction({
    verifyHardware,
    message: bytes,
    capsule,
    workerPin,
    policy,
    opening,
    challenge,
  });
  fresh(review);
  // Wallet preflight needs consent before even the first mint or account
  // lookup. Give it only the verified summary, never the private opening.
  if (authorizeRpc !== undefined) {
    check(
      typeof authorizeRpc === "function" &&
        (await authorizeRpc(review)) === true,
      "Preflight disclosure not approved.",
    );
    fresh(review);
  }
  check(
    (await connection.getGenesisHash()) === review.policy.genesisHash,
    "Wrong Solana network.",
  );
  const reviewedSlot = await checkAccounts(review.transfer, connection);
  fresh(review);
  check((await confirm(review)) === true, "Transfer not approved.");
  fresh(review);
  // Recheck the chain after the UI returns. No transaction bytes go to RPC.
  check(
    (await connection.getGenesisHash()) === review.policy.genesisHash,
    "Wrong Solana network.",
  );
  const finalSlot = await checkAccounts(review.transfer, connection);
  check(
    finalSlot >= reviewedSlot,
    "RPC returned an older account snapshot. Request a new review.",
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
    result instanceof Uint8Array &&
      result.length === 65 + review.message.length,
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
