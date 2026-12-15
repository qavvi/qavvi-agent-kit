// One encrypted exchange with a pinned worker. The signed mode is the worker's
// statement, never hardware attestation. See docs/sealed-protocol.md.
import { ml_kem768_x25519 as kem } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";

const version = "qavvi-sealed-v1";
const manifestLife = 300_000, requestLife = 90_000, replyGrace = 120_000, skew = 15_000;
const requestLimit = 65_536, responseLimit = 262_144;
const encoder = new TextEncoder();
const bytes = (s) => encoder.encode(s);
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (buf) => Array.from(buf, (n) => n.toString(16).padStart(2, "0")).join("");
const digest = async (buf) => new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
const hash = async (buf) => hex(await digest(buf));
const isHash = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const slug = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(s);
const time = (n) => Number.isSafeInteger(n) && n > 0 && n < 8.64e15;
function check(ok, message = "Invalid sealed exchange.") {
  if (!ok) throw Error(message);
}
function encode(data) {
  let raw = "";
  for (let i = 0; i < data.length; i += 8192)
    raw += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(raw);
}
function decode(s, min, max = min) {
  check(typeof s === "string" && s.length <= 4 * Math.ceil(max / 3));
  const buf = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  check(buf.length >= min && buf.length <= max && encode(buf) === s);
  return buf;
}

// Signed, hashed and AAD records are flat, fixed-schema objects with string
// or integer values. Snapshot them before the first asynchronous operation.
function exact(obj, fields) {
  check(obj && Object.getPrototypeOf(obj) === Object.prototype);
  const copy = { ...obj };
  const names = fields.split(" ");
  check(Object.keys(copy).length === names.length && names.every(k => Object.hasOwn(copy, k)));
  return copy;
}
function canonical(label, obj) {
  return bytes(version + "/" + label + "\n" + JSON.stringify(obj, Object.keys(obj).sort()));
}
const fingerprintOf = (obj) => hash(canonical("manifest", obj));
function signed(label, body, secret) {
  return { ...body, signature: encode(dsa.sign(canonical(label, body), secret)) };
}
function verify(label, { signature, ...body }, key) {
  check(dsa.verify(decode(signature, dsa.lengths.signature), canonical(label, body), key),
    "Worker signature verification failed.");
}

// Keep key material out of JSON, logs and session handles. Derive independent
// signing and KEM seeds. A leaked master seed compromises historical traffic.
const identities = new WeakMap();
const sessions = new WeakMap();
function take(session, side) {
  const state = sessions.get(session);
  check(state && state.side === side, "Invalid or already used session.");
  sessions.delete(session);
  return state;
}
const hkdf = (salt, role) => ({
  name: "HKDF", hash: "SHA-256", salt, info: bytes(version + "/" + role),
});
export async function createWorker(seed) {
  check(seed instanceof Uint8Array && seed.length === 32, "Expected a 32-byte worker seed.");
  const master = await crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveBits"]);
  async function pair(algorithm, role) {
    const material = new Uint8Array(await crypto.subtle.deriveBits(
      hkdf(bytes(version), role), master, 256,
    ));
    try { return algorithm.keygen(material); }
    finally { material.fill(0); }
  }
  const signing = await pair(dsa, "worker-signing");
  const encryption = await pair(kem, "worker-kem");
  const worker = Object.freeze({ fingerprint: await hash(signing.publicKey) });
  identities.set(worker, { signing, encryption });
  return worker;
}

export async function makeManifest(worker, { mode, model }) {
  check(identities.has(worker) && slug(mode) && slug(model));
  const { signing, encryption } = identities.get(worker);
  const issuedAt = Date.now();
  return signed("manifest-signature", {
    version, mode, model, issuedAt, expiresAt: issuedAt + manifestLife,
    fingerprint: worker.fingerprint,
    signingKey: encode(signing.publicKey), kemKey: encode(encryption.publicKey),
  }, signing.secretKey);
}
function readManifest(obj) {
  return exact(obj, "version mode model issuedAt expiresAt fingerprint signingKey kemKey signature");
}
async function authenticate(m, pin, archived = false) {
  check(m.version === version && slug(m.mode) && slug(m.model));
  check(time(m.issuedAt) && m.expiresAt === m.issuedAt + manifestLife);
  if (!archived)
    check(m.issuedAt <= Date.now() + skew && m.expiresAt > Date.now(), "Worker manifest is stale.");
  const key = decode(m.signingKey, dsa.lengths.publicKey);
  check(isHash(pin) && m.fingerprint === pin && await hash(key) === pin, "Worker key does not match the trusted fingerprint.");
  decode(m.kemKey, kem.lengths.publicKey);
  verify("manifest-signature", m, key);
  return key;
}
export async function verifyManifest(manifest, pin) {
  await authenticate(readManifest(manifest), pin);
  return true;
}

async function channels(secret, header, client) {
  try {
    const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const salt = await digest(canonical("key-context", header));
    const derive = (role, usage) => crypto.subtle.deriveKey(hkdf(salt, role), base,
      { name: "AES-GCM", length: 256 }, false, [usage]);
    return {
      outbound: await derive("request", client ? "encrypt" : "decrypt"),
      inbound: await derive("response", client ? "decrypt" : "encrypt"),
    };
  } finally { secret.fill(0); }
}
const aes = (label, header) => ({
  name: "AES-GCM", iv: decode(header.iv, 12), additionalData: canonical(label, header), tagLength: 128,
});
async function encrypt(label, header, key, payload, limit) {
  const plaintext = bytes(JSON.stringify(payload));
  try {
    check(plaintext.length > 0 && plaintext.length <= limit, "Invalid sealed payload size.");
    return encode(new Uint8Array(await crypto.subtle.encrypt(aes(label, header), key, plaintext)));
  } finally { plaintext.fill(0); }
}
async function decrypt(label, header, key, ciphertext, limit) {
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    aes(label, header), key, decode(ciphertext, 17, limit + 16),
  ));
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)); }
  finally { plaintext.fill(0); }
}
function checkWindow(manifest, req) {
  const now = Date.now();
  check(time(req.issuedAt) && time(req.expiresAt) && req.issuedAt <= now + skew &&
    req.issuedAt >= manifest.issuedAt - skew && req.expiresAt > now &&
    req.expiresAt === Math.min(req.issuedAt + requestLife, manifest.expiresAt),
    "Request has expired or is outside the validity window.");
}
function handle(state) {
  const session = Object.freeze({});
  sessions.set(session, state);
  return session;
}
export async function sealRequest(manifest, pin, payload) {
  const m = readManifest(manifest);
  await authenticate(m, pin);
  const issuedAt = Date.now();
  const manifestHash = await fingerprintOf(m);
  const { cipherText, sharedSecret } = kem.encapsulate(decode(m.kemKey, kem.lengths.publicKey));
  const header = {
    version, mode: m.mode, model: m.model, id: hex(random(32)), issuedAt,
    expiresAt: Math.min(issuedAt + requestLife, m.expiresAt), manifestHash,
    encapsulation: encode(cipherText), iv: encode(random(12)),
  };
  const keys = await channels(sharedSecret, header, true);
  checkWindow(m, header);
  const ciphertext = await encrypt("request-aad", header, keys.outbound, payload, requestLimit);
  const request = { ...header, ciphertext };
  const requestHash = await hash(canonical("request", request));
  const session = handle({ side: "client", m, pin, header, requestHash, key: keys.inbound });
  return { request, session };
}

export async function openRequest(worker, manifest, request, consume) {
  const m = readManifest(manifest);
  const req = exact(request, "version mode model id issuedAt expiresAt manifestHash encapsulation iv ciphertext");
  const { ciphertext, ...header } = req;
  check(identities.has(worker) && typeof consume === "function");
  const { encryption } = identities.get(worker);
  check(req.version === version && isHash(req.id) && req.mode === m.mode && req.model === m.model);
  checkWindow(m, req);
  await authenticate(m, worker.fingerprint);
  check(m.kemKey === encode(encryption.publicKey) && req.manifestHash === await fingerprintOf(m));
  const secret = kem.decapsulate(decode(req.encapsulation, kem.lengths.cipherText), encryption.secretKey);
  const keys = await channels(secret, header, false);
  const payload = await decrypt("request-aad", header, keys.outbound, ciphertext, requestLimit);
  const requestHash = await hash(canonical("request", req));
  checkWindow(m, req);
  check(await consume(req.id, req.expiresAt) === true, "Request already used.");
  checkWindow(m, req);
  const session = handle({ side: "worker", worker, header, requestHash, key: keys.inbound });
  return { payload, session };
}

function responseWindow(expiresAt) {
  check(Date.now() <= expiresAt + replyGrace, "Response has expired.");
}
export async function sealResponse(session, payload) {
  const { worker, header, requestHash, key } = take(session, "worker");
  const { mode, model, id, expiresAt, manifestHash } = header;
  responseWindow(expiresAt);
  const reply = { version, id, requestHash, iv: encode(random(12)) };
  const ciphertext = await encrypt("response-aad", reply, key, payload, responseLimit);
  const encrypted = { ...reply, ciphertext };
  const responseHash = await hash(canonical("response", encrypted));
  responseWindow(expiresAt);
  const receipt = signed("receipt-signature", {
    version, mode, model, id, issuedAt: Date.now(), expiresAt,
    manifestHash, requestHash, responseHash,
  }, identities.get(worker).signing.secretKey);
  return { ...encrypted, receipt };
}

function readReceipt(obj) {
  return exact(obj, "version mode model id issuedAt expiresAt manifestHash requestHash responseHash signature");
}
async function authenticateReceipt(m, receipt, pin) {
  const key = await authenticate(m, pin, true);
  const r = receipt;
  check(r.version === version && r.mode === m.mode && r.model === m.model &&
    isHash(r.id) && isHash(r.requestHash) && isHash(r.responseHash) &&
    time(r.issuedAt) && time(r.expiresAt) && r.expiresAt <= m.expiresAt &&
    r.issuedAt >= m.issuedAt - skew && r.issuedAt <= r.expiresAt + replyGrace &&
    r.expiresAt <= r.issuedAt + requestLife + skew &&
    r.manifestHash === await fingerprintOf(m));
  verify("receipt-signature", r, key);
}

// Offline evidence authenticates the worker's assertion about two ciphertext
// hashes. It does not carry the prompt, output, keys or encrypted bodies.
export async function verifyEvidence(evidence, pin) {
  const { manifest, receipt } = exact(evidence, "manifest receipt");
  await authenticateReceipt(readManifest(manifest), readReceipt(receipt), pin);
  return true;
}

export async function openResponse(session, reply) {
  const { m, pin, header, requestHash, key } = take(session, "client");
  const { receipt: value, ...encrypted } = exact(reply, "version id requestHash iv ciphertext receipt");
  const receipt = readReceipt(value);
  const { ciphertext, ...aad } = encrypted;
  responseWindow(header.expiresAt);
  check(encrypted.version === version && encrypted.id === header.id && encrypted.requestHash === requestHash);
  decode(encrypted.iv, 12);
  check(typeof ciphertext === "string" && ciphertext.length <= 4 * Math.ceil((responseLimit + 16) / 3));
  await authenticateReceipt(m, receipt, pin);
  check(receipt.id === header.id && receipt.requestHash === requestHash &&
    receipt.expiresAt === header.expiresAt && receipt.issuedAt <= Date.now() + skew &&
    receipt.responseHash === await hash(canonical("response", encrypted)),
    "Response does not match this request.");
  const payload = await decrypt("response-aad", aad, key, ciphertext, responseLimit);
  responseWindow(header.expiresAt);
  return { payload, evidence: { manifest: m, receipt } };
}
