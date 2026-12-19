// Native-only, independently enrolled Edgenet guest. Keep the padded TDX
// transport and its report format compatible with the existing wallet relay.
// The encrypted request, challenge and signed commitment require this profile.
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  closeOneTimeWorker,
  createOneTimeWorker,
  makeManifest,
  openRequest,
  openResponse,
  sealRequest,
  sealTransferResponse,
  verifyManifest,
} from "../../shared/sealed.js";
import { edgenetGenesis, inspectEdgenetMessage } from "./edgenet.js";
import { verifySolanaCapsule } from "./solana.js";
import { normalizePolicy } from "./transfer.js";
import { fields } from "./wire.js";

const version = "qavvi.edgenet.v2.system-transfer.review.v2";
const model = "qavvi/solana-tdx-wallet-v1";
const mode = "private-worker";
const frameBytes = 6144;
const utf8 = new TextEncoder();
const json = (data) => utf8.encode(JSON.stringify(data));
const encode = (data) => btoa(String.fromCharCode(...data));
function check(ok, reason = "Invalid native Edgenet review.") {
  if (!ok) throw Error(reason);
}
function checkHash(value) {
  check(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}
function checkManifest(manifest) {
  check(manifest?.model === model && manifest.mode === mode);
}

// This runs separately inside the guest and in the wallet. Reconstructing the
// complete instruction also checks the version, permissions, counts and limits.
function inspect(message, limits) {
  check(message instanceof Uint8Array && message.length === 164);
  const bytes = new Uint8Array(message);
  const policy = normalizePolicy(limits);
  const { sender, recipient, blockhash, lamports } =
    inspectEdgenetMessage(bytes);
  check(
    policy.genesisHash === edgenetGenesis &&
      sender === policy.sender &&
      recipient === policy.recipient &&
      BigInt(lamports) <= BigInt(policy.maxLamports),
    "Native Edgenet transfer differs from wallet policy.",
  );
  return { message: encode(bytes), blockhash, policy };
}

function binding({ message, policy }, nonce, opening) {
  checkHash(nonce);
  checkHash(opening);
  const { genesisHash, sender, recipient, maxLamports } = policy;
  const record = [
    version,
    nonce,
    opening,
    genesisHash,
    sender,
    recipient,
    maxLamports,
    message,
  ];
  const digest = (purpose) => bytesToHex(sha256(json([purpose, ...record])));
  return {
    challenge: digest("tdx-challenge"),
    commitment: digest("commitment"),
  };
}

// Match the wallet REPORTDATA schema used by enrollTdxWalletWorker and
// verifySolanaCapsule. The guest only quotes keys it generated itself.
async function reportData(m, challenge) {
  const record = [
    "qavvi-solana-tdx-v1",
    challenge,
    m.version,
    m.mode,
    m.model,
    m.issuedAt,
    m.expiresAt,
    m.fingerprint,
    m.signingKey,
    m.kemKey,
    m.signature,
  ];
  return new Uint8Array(await crypto.subtle.digest("SHA-512", json(record)));
}

function unpack(payload) {
  const value = fields(payload, [
    "version",
    "nonce",
    "opening",
    "policy",
    "message",
    "padding",
  ]);
  check(
    value.version === version &&
      json(value).length === frameBytes &&
      typeof value.padding === "string" &&
      /^ *$/.test(value.padding) &&
      typeof value.message === "string" &&
      value.message.length === 220,
  );
  const bytes = Uint8Array.from(atob(value.message), (char) =>
    char.charCodeAt(0),
  );
  const input = inspect(bytes, value.policy);
  check(input.message === value.message);
  return binding(input, value.nonce, value.opening);
}

export async function createNativeEdgenetWorker(options) {
  const { seed, walletPolicy, attest } = fields(options, [
    "seed",
    "walletPolicy",
    "attest",
  ]);
  check(walletPolicy === true && typeof attest === "function");
  const worker = await createOneTimeWorker(seed);
  // Match each decrypted request to the challenge that this process quoted.
  // The one-time manifest pool bounds the number of outstanding challenges.
  const pending = new Map();
  return Object.freeze({
    fingerprint: worker.fingerprint,
    async manifest() {
      throw Error("Native Edgenet review requires hardware attestation.");
    },
    async attestedManifest(nonce) {
      checkHash(nonce);
      for (const [key, value] of pending)
        if (value.expiresAt <= Date.now()) pending.delete(key);
      const manifest = await makeManifest(worker, { mode, model });
      const quote = await attest(await reportData(manifest, nonce));
      check(
        quote instanceof Uint8Array &&
          quote.length > 0 &&
          quote.length <= 16384 &&
          manifest.expiresAt > Date.now(),
      );
      pending.set(manifest.kemKey, { nonce, expiresAt: manifest.expiresAt });
      return { manifest, attestation: { nonce, quote: encode(quote) } };
    },
    async review(envelope) {
      const { manifest, request } = fields(structuredClone(envelope), [
        "manifest",
        "request",
      ]);
      checkManifest(manifest);
      const { payload, session } = await openRequest(
        worker,
        manifest,
        request,
        (id, expiresAt) => id === request.id && expiresAt > Date.now(),
      );
      const issued = pending.get(manifest.kemKey);
      pending.delete(manifest.kemKey);
      const { challenge, commitment } = unpack(payload);
      check(issued?.nonce === challenge, "Native review challenge mismatch.");
      return sealTransferResponse(session, commitment);
    },
    close() {
      pending.clear();
      closeOneTimeWorker(worker);
    },
  });
}

async function verifyNetwork(connection, blockhash, minContextSlot) {
  check(
    (await connection.getGenesisHash()) === edgenetGenesis,
    "Wrong Solana cluster.",
  );
  const result = await connection.isBlockhashValid(blockhash, {
    commitment: "confirmed",
    minContextSlot,
  });
  const slot = result?.context?.slot;
  check(
    result?.value === true &&
      Number.isSafeInteger(slot) &&
      slot >= minContextSlot,
    "Expired Edgenet blockhash or stale RPC response.",
  );
  return slot;
}

async function verify(input, review, workerPin, verifyHardware) {
  const record = fields(structuredClone(review), [
    "version",
    "nonce",
    "opening",
    "capsule",
  ]);
  const { nonce, opening, capsule } = record;
  check(record.version === version && typeof verifyHardware === "function");
  checkManifest(capsule?.evidence?.manifest);
  const { challenge, commitment } = binding(input, nonce, opening);
  check(
    capsule.attestation?.nonce === challenge,
    "Native review challenge mismatch.",
  );
  const result = await verifySolanaCapsule({
    capsule,
    workerPin,
    verifyHardware,
  });
  check(
    result.hardwareVerified && result.commitment === commitment,
    "Native review binding mismatch.",
  );
  const receipt = capsule.evidence.receipt;
  const canonical = JSON.stringify(receipt, Object.keys(receipt).sort());
  return Object.freeze({
    workerPin,
    receiptSha256: bytesToHex(sha256(utf8.encode(canonical))),
    expiresAt: result.expiresAt,
    hardwareVerified: true,
    scope: "system-transfer-v2-native",
  });
}

// Verify the independent worker pin, quote and fresh challenge before sealing.
// A failed native request never falls back to a v0 projection or software.
export async function reviewNativeEdgenetTransfer({
  message,
  policy,
  workerPin,
  verifyHardware,
  transport,
  store,
  connection,
}) {
  const input = inspect(message, policy);
  checkHash(workerPin);
  check(
    typeof verifyHardware === "function" &&
      typeof transport?.attestedManifest === "function" &&
      typeof transport.review === "function" &&
      typeof store?.issue === "function" &&
      typeof store.consume === "function",
  );
  const slot = await verifyNetwork(connection, input.blockhash, 1);
  const nonce = await store.issue();
  const opening = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const { challenge } = binding(input, nonce, opening);
  const { manifest, attestation } = fields(
    structuredClone(await transport.attestedManifest(challenge)),
    ["manifest", "attestation"],
  );
  checkManifest(manifest);
  await verifyManifest(manifest, workerPin);
  const quote = fields(attestation, ["nonce", "quote"]);
  check(
    quote.nonce === challenge &&
      typeof quote.quote === "string" &&
      quote.quote.length > 0 &&
      quote.quote.length <= 21848,
  );
  const bytes = Uint8Array.from(atob(quote.quote), (char) =>
    char.charCodeAt(0),
  );
  check(bytes.length <= 16384 && encode(bytes) === quote.quote);
  check(
    (await verifyHardware({
      quote: bytes,
      reportData: await reportData(manifest, challenge),
    })) === true,
    "Native Edgenet hardware attestation failed.",
  );
  const payload = {
    version,
    nonce,
    opening,
    policy: input.policy,
    message: input.message,
    padding: "",
  };
  payload.padding = " ".repeat(frameBytes - json(payload).length);
  const { request, session } = await sealRequest(manifest, workerPin, payload);
  const result = fields(
    structuredClone(await transport.review({ manifest, request })),
    ["reply", "binding"],
  );
  const response = await openResponse(session, result.reply);
  check(
    fields(response.payload, ["commitment"]).commitment ===
      result.binding?.commitment,
  );
  const capsule = {
    version: "qavvi-solana-capsule-v2",
    evidence: response.evidence,
    binding: result.binding,
    attestation,
  };
  const review = Object.freeze({ version, nonce, opening, capsule });
  const evidence = await verify(input, review, workerPin, verifyHardware);
  await verifyNetwork(connection, input.blockhash, slot);
  check(
    Date.now() < evidence.expiresAt &&
      (await store.consume(nonce, evidence.expiresAt)) === true &&
      Date.now() < evidence.expiresAt,
    "Expired or already used native Edgenet challenge.",
  );
  const latest = inspect(message, policy);
  check(
    latest.message === input.message &&
      latest.policy.maxLamports === input.policy.maxLamports,
    "Native Edgenet review inputs changed.",
  );
  return Object.freeze({ review, evidence });
}

// Historical verification cannot consume a challenge or authorize signing.
export async function verifyNativeEdgenetTransfer({
  message,
  policy,
  review,
  workerPin,
  verifyHardware,
}) {
  return verify(inspect(message, policy), review, workerPin, verifyHardware);
}
