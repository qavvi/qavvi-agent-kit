// Local, non-streaming wire codec only. No network, credentials or provider activation.
// Reference: https://github.com/chutesai/chutes-e2ee-transport/tree/874061f0089b0024b0bd8e3baaeeebec215c1415/src/chutes_e2ee
// Evidence requirements: https://www.chutes.ai/tee
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

const kemSize = ml_kem768.lengths.cipherText;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest();
const seen = new Map();
const maxBody = 1024 * 1024;

function requireValid(value) {
  if (!value) throw Error("Invalid Chutes exchange.");
}

function exact(obj, keys) {
  requireValid(
    obj &&
      Object.getPrototypeOf(obj) === Object.prototype &&
      Object.keys(obj).length === keys.length &&
      keys.every((k) => Object.hasOwn(obj, k)),
  );
}

// Use discovery's Unix seconds and account-bound single-use token, never the
// separate 32-byte attestation challenge. Server-side replay checks are still
// mandatory across restarts, processes, and independent clients.
function pin(target) {
  const {
    model,
    chuteId,
    instanceId,
    e2ePublicKey,
    invocationNonce,
    nonceExpiresAt,
  } = target;
  requireValid(
    typeof model === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(model),
  );
  requireValid(
    [chuteId, instanceId].every((v) => typeof v === "string" && uuid.test(v)),
  );
  requireValid(
    typeof e2ePublicKey === "string" && e2ePublicKey.length === 1580,
  );
  const pk = Buffer.from(e2ePublicKey, "base64");
  requireValid(
    pk.length === ml_kem768.lengths.publicKey &&
      pk.toString("base64") === e2ePublicKey &&
      pk.some(Boolean),
  );
  const now = Date.now();
  const expires = nonceExpiresAt * 1000;
  requireValid(
    Number.isSafeInteger(nonceExpiresAt) &&
      expires > now &&
      expires <= now + 60_000,
  );
  requireValid(
    typeof invocationNonce === "string" &&
      /^[a-zA-Z0-9_-]{32}$/.test(invocationNonce),
  );
  const token = digest(invocationNonce).toString("hex");
  for (const [id, until] of seen) if (until <= now) seen.delete(id);
  requireValid(seen.size < 4096 && !seen.has(token));
  seen.set(token, now + 75_000);
  return {
    model,
    chuteId,
    instanceId,
    e2ePublicKey,
    pk,
    invocationNonce,
    expires,
    now,
  };
}

// The trusted verifier is responsible for selecting the expected release,
// model deployment and hardware. Neither discovery nor raw quote bytes can
// establish this binding on their own. Recheck both report-data halves here.
function bind(pinned, challenge, verified) {
  const { model, chuteId, instanceId, reportData, spki } = verified;
  requireValid(
    verified.challenge === challenge &&
      model === pinned.model &&
      chuteId === pinned.chuteId &&
      instanceId === pinned.instanceId,
  );
  requireValid(
    reportData instanceof Uint8Array &&
      reportData.length === 64 &&
      spki instanceof Uint8Array &&
      spki.length > 0 &&
      spki.length <= 4096,
  );
  const key = createPublicKey({
    key: Buffer.from(spki),
    format: "der",
    type: "spki",
  });
  const der = key.export({ format: "der", type: "spki" });
  requireValid(
    key.asymmetricKeyType === "rsa" &&
      key.asymmetricKeyDetails.modulusLength >= 2048 &&
      der.equals(spki),
  );
  const data = Buffer.from(reportData);
  requireValid(
    data.subarray(0, 32).equals(digest(challenge + pinned.e2ePublicKey)) &&
      data.subarray(32).equals(digest(der)),
  );
}

function textRequest(payload, expected) {
  exact(payload, ["model", "messages", "stream", "max_tokens"]);
  const { model, messages, stream, max_tokens } = payload;
  requireValid(
    model === expected &&
      stream === false &&
      Number.isSafeInteger(max_tokens) &&
      max_tokens > 0 &&
      max_tokens <= 4096 &&
      Array.isArray(messages) &&
      messages.length > 0 &&
      messages.length <= 32,
  );
  let total = 0;
  const text = [];
  for (const message of messages) {
    exact(message, ["role", "content"]);
    const { role, content } = message;
    requireValid(
      ["system", "user", "assistant"].includes(role) &&
        typeof content === "string" &&
        content.length <= 65536 &&
        (total += content.length) <= 65536 &&
        content.trim() &&
        content.isWellFormed(),
    );
    text.push({ role, content });
  }
  requireValid(text.at(-1).role === "user");
  return { model, messages: text, stream, max_tokens };
}

function derive(shared, ct, info) {
  try {
    return Buffer.from(
      hkdfSync("sha256", shared, ct.subarray(0, 16), info, 32),
    );
  } finally {
    shared.fill(0);
  }
}

function encrypt(pk, payload, replyKey) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(pk);
  const key = derive(sharedSecret, cipherText, "e2e-req-v1");
  let raw, compressed;
  try {
    raw = Buffer.from(
      JSON.stringify({
        ...payload,
        e2e_response_pk: Buffer.from(replyKey).toString("base64"),
      }),
    );
    compressed = gzipSync(raw);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, {
      authTagLength: 16,
    });
    return Buffer.concat([
      cipherText,
      nonce,
      cipher.update(compressed),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  } finally {
    key.fill(0);
    raw?.fill(0);
    compressed?.fill(0);
  }
}

function decrypt(bytes, secret, expected) {
  requireValid(
    bytes instanceof Uint8Array &&
      bytes.length > kemSize + 12 + 16 &&
      bytes.length <= maxBody,
  );
  const frame = Buffer.from(bytes);
  const ct = frame.subarray(0, kemSize);
  const key = derive(ml_kem768.decapsulate(ct, secret), ct, "e2e-resp-v1");
  let compressed, raw;
  try {
    const decipher = createDecipheriv(
      "chacha20-poly1305",
      key,
      frame.subarray(kemSize, kemSize + 12),
      { authTagLength: 16 },
    );
    decipher.setAuthTag(frame.subarray(-16));
    compressed = decipher.update(frame.subarray(kemSize + 12, -16));
    requireValid(decipher.final().length === 0);
    raw = gunzipSync(compressed, { maxOutputLength: maxBody });
    const result = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(raw),
    );
    requireValid(
      result?.model === expected &&
        !result.error &&
        Array.isArray(result.choices) &&
        result.choices.length === 1,
    );
    const { index, finish_reason, message } = result.choices[0];
    requireValid(
      index === 0 &&
        ["stop", "length"].includes(finish_reason) &&
        message?.role === "assistant" &&
        !message.tool_calls?.length &&
        !message.function_call &&
        typeof message.content === "string" &&
        message.content.trim() &&
        message.content.isWellFormed(),
    );
    return {
      model: expected,
      text: message.content,
      finishReason: finish_reason,
    };
  } finally {
    key.fill(0);
    compressed?.fill(0);
    raw?.fill(0);
  }
}

// The reply keypair is fresh for this one call. Chutes v1 authenticates the
// AEAD frame but has no signed request digest, header AAD, or signed worker
// receipt. Key possession alone is not independent proof of model execution.
function replyReader(model, secret) {
  const expires = Date.now() + 300_000;
  function destroy() {
    secret?.fill(0);
    secret = undefined;
  }
  function open(status, bytes) {
    try {
      requireValid(secret && status === 200 && Date.now() < expires);
      return decrypt(bytes, secret, model);
    } catch {
      throw Error("Rejected Chutes reply.");
    } finally {
      destroy();
    }
  }
  return { open, destroy };
}

/**
 * Offline adapter. Supply only trusted verifier code. Before returning, it
 * MUST verify fresh Intel TDX and NVIDIA signatures, collateral, measurements,
 * debug/TCB policy, workload identity, and the signed attested body and host
 * certificate. It must return independently verified {challenge, model,
 * chuteId, instanceId, reportData, spki}, with reportData and the certificate's
 * DER SPKI as byte arrays. Merely parsing provider fields is unsafe.
 *
 * Supply a pinned discovery target and use the returned challenge to collect
 * evidence. seal(payload, evidence) consumes the attempt even on failure.
 * No network calls are implemented here. Call destroy() on abandoned replies.
 */
export function beginChutesExchange(target, verifyEvidence) {
  requireValid(typeof verifyEvidence === "function");
  const t = pin(target);
  const challenge = randomBytes(32).toString("hex");
  let used = false;
  function fresh() {
    const now = Date.now();
    requireValid(now >= t.now && now < t.expires);
  }
  return Object.freeze({
    challenge,
    async seal(payload, evidence) {
      requireValid(!used);
      used = true;
      let pair;
      try {
        fresh();
        const approved = textRequest(payload, t.model);
        bind(t, challenge, await verifyEvidence(evidence, challenge));
        fresh();
        pair = ml_kem768.keygen();
        const body = encrypt(t.pk, approved, pair.publicKey);
        fresh();
        return Object.freeze({
          method: "POST",
          path: "/e2e/invoke",
          headers: Object.freeze({
            "X-Chute-Id": t.chuteId,
            "X-Instance-Id": t.instanceId,
            "X-E2E-Nonce": t.invocationNonce,
            "X-E2E-Stream": "false",
            "X-E2E-Path": "/v1/chat/completions",
            "Content-Type": "application/octet-stream",
          }),
          body,
          ...replyReader(t.model, pair.secretKey),
        });
      } catch {
        pair?.secretKey.fill(0);
        throw Error("Rejected Chutes request.");
      }
    },
  });
}
