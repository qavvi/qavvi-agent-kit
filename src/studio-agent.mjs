import { createHash } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { isGpuModel } from "../review/shared/gpu-models.js";
import { privatize } from "../shared/private-mask.js";

const domain = "qavvi.agent.v1";
const settingsLimit = 16384;
export const studioPackageLimit = settingsLimit + 14000;
const answerLength = 65536;
// UTF-8 uses at most three bytes per JavaScript UTF-16 code unit.
export const studioAnswerByteLimit = 3 * answerLength;

const normalize = (s) =>
  s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

function check(value) {
  if (!value) throw Error("Invalid signed agent file or fingerprint.");
}
function bytes(hex, length) {
  check(
    typeof hex === "string" &&
      hex.length === length * 2 &&
      /^[0-9a-f]+$/.test(hex),
  );
  return Buffer.from(hex, "hex");
}

// Use the Studio v1 allowlist, including its local best-effort privacy filter.
// No text from the file is executed, rendered or sent to an external service.
function text(value, max, { optional = false, multiline = false } = {}) {
  check(
    typeof value === "string" &&
      value.length <= max &&
      (optional || value) &&
      value === value.trim(),
  );
  const t = value.normalize("NFKC");
  check(
    !/[\p{C}\p{Zl}\p{Zp}\ufffd\u{e0100}-\u{e01ef}]/u.test(
      multiline ? t.replace(/\r?\n/g, "") : t,
    ) &&
      !/\/\/|(?:^|\s)(?:\.{0,2}|~)\/|\b(?:https?|ftp|mailto|javascript|data|file|tel|ipfs|blob)\s*:|@|<[^>]*>/i.test(
        t,
      ) &&
      !/\bwww\.|[\p{L}\d_-][.。][\p{L}]{2,}|\b\d+(?:\.\d+){3}\b/iu.test(t) &&
      !/\b(?:sk-|sb_secret_|vck_|github_pat_|gh[pousr]_)[\w-]+|\b[a-f0-9]{40,}\b|\b(?=[\w-]*\d)[\w-]{32,}\b/i.test(
        t,
      ) &&
      !/qavvi\.passes\.v1|[a-f0-9]{182}\.[a-f0-9]{768}/i.test(t),
  );
  if (t.trim()) check(privatize([{ role: "user", content: t }]).count === 0);
}

function summary(agent) {
  const {
    format,
    name,
    description,
    instructions,
    starters,
    model,
    maxTokens,
    maxWords,
    required,
    forbidden,
  } = agent;
  const json = JSON.stringify(agent);
  check(
    format === "qavvi-studio-agent-v1" &&
      Buffer.byteLength(json) <= settingsLimit &&
      json ===
        JSON.stringify({
          format,
          name,
          description,
          instructions,
          starters,
          model,
          maxTokens,
          maxWords,
          required,
          forbidden,
        }),
  );
  check(
    isGpuModel(model) &&
      Number.isInteger(maxTokens) &&
      maxTokens >= 64 &&
      maxTokens <= 2048 &&
      Number.isInteger(maxWords) &&
      maxWords >= 0 &&
      maxWords <= 2000,
  );
  check(Array.isArray(starters) && starters.length <= 3);
  text(name, 48);
  text(description, 180);
  text(instructions, 1600, { multiline: true });
  starters.forEach((s) => text(s, 180));
  text(required, 80, { optional: true });
  text(forbidden, 80, { optional: true });
  check(!forbidden || !normalize(required).includes(normalize(forbidden)));
  return {
    name,
    model,
    maxTokens,
    maxWords,
    starters: starters.length,
    requiredPhrase: !!required,
    excludedPhrase: !!forbidden,
  };
}

// Parse only a bounded compact UTF-8 serialization. Exact equality rejects
// duplicate keys, top-level extensions, reordering, byte order marks and
// alternate number encodings. The signing key must be trusted separately.
function verified(input, expectedFingerprint) {
  try {
    check(
      input instanceof Uint8Array &&
        input.byteLength <= studioPackageLimit &&
        typeof expectedFingerprint === "string" &&
        /^[0-9a-f]{64}$/i.test(expectedFingerprint),
    );
    const raw = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(input);
    const { format, agent, publicKey, signature } = JSON.parse(raw);
    check(
      format === domain &&
        raw === JSON.stringify({ format, agent, publicKey, signature }),
    );
    const key = bytes(publicKey, ml_dsa65.lengths.publicKey);
    const fingerprint = createHash("sha256").update(key).digest("hex");
    check(fingerprint === expectedFingerprint.toLowerCase());
    const message = Buffer.from(JSON.stringify([domain, agent]));
    check(
      ml_dsa65.verify(
        bytes(signature, ml_dsa65.lengths.signature),
        message,
        key,
      ),
    );
    return {
      agent,
      metadata: Object.freeze({ ...summary(agent), fingerprint }),
    };
  } catch {
    throw Error("Invalid signed agent file or fingerprint.");
  }
}

export function verifyStudioAgent(input, expectedFingerprint) {
  return verified(input, expectedFingerprint).metadata;
}

// Capture only rules from the verified file before opening a private answer.
// Return numeric evidence only, never the answer, agent name or phrases.
export function studioAnswerChecker(input, expectedFingerprint) {
  return answerChecker(verified(input, expectedFingerprint).agent);
}

function answerChecker({ maxWords, required, forbidden }) {
  return (bytes) => {
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength > studioAnswerByteLimit
    )
      throw Error("Invalid answer.");
    const answer = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    if (answer.length > answerLength || !answer.trim())
      throw Error("Invalid answer.");
    const plain = normalize(answer);
    const words = (
      plain.match(
        /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:[’'-][\p{L}\p{N}\p{M}]+)*/gu,
      ) ?? []
    ).length;
    const rules = {};
    if (maxWords) rules.wordLimit = Number(words <= maxWords);
    if (required)
      rules.requiredPhrase = Number(plain.includes(normalize(required)));
    if (forbidden)
      rules.excludedPhrase = Number(!plain.includes(normalize(forbidden)));
    const checks = Object.values(rules);
    const passed = checks.filter(Boolean).length;
    return Object.freeze({
      words,
      checks: checks.length,
      passed,
      failed: checks.length - passed,
      ...rules,
    });
  };
}

export function studioModelId(bytes) {
  return "qavvi-agent-" + createHash("sha256").update(bytes).digest("hex");
}

// Keep this system message in sync with the Studio v1 browser review.
// The model ID describes the exact, signed export loaded at startup. Neither
// client-provided settings nor a replacement on disk can change that snapshot.
export function studioRelayModel({
  bytes,
  fingerprint,
  requireChecks = false,
}) {
  const { agent } = verified(bytes, fingerprint);
  const checks = [agent.maxWords, agent.required, agent.forbidden].filter(
    Boolean,
  ).length;
  check(typeof requireChecks === "boolean" && (!requireChecks || checks));
  const system = [
    agent.instructions,
    "Work only with the conversation text. Do not claim to have used tools, browsed sites or sent messages. Preserve privacy placeholders and never guess missing identifiers.",
    agent.maxWords ? "Use at most " + agent.maxWords + " words." : "",
    agent.required
      ? "Include this literal phrase " + JSON.stringify(agent.required) + "."
      : "",
    agent.forbidden
      ? "Omit this literal phrase " + JSON.stringify(agent.forbidden) + "."
      : "",
    "Return the finished answer without labels for internal work, reasoning or checks.",
  ]
    .filter(Boolean)
    .join("\n\n");
  const id = studioModelId(bytes);
  return {
    model: {
      id,
      object: "model",
      created: 0,
      owned_by: "local",
      qavvi: {
        gpu_model: agent.model,
        max_tokens: agent.maxTokens,
        checks,
        require_checks: requireChecks,
      },
    },
    evaluate: answerChecker(agent),
    prepare(body) {
      const messages = body.messages;
      const budget =
        body.max_tokens ?? body.max_completion_tokens ?? agent.maxTokens;
      if (
        body.model !== id ||
        budget > agent.maxTokens ||
        body.temperature !== undefined ||
        body.top_p !== undefined ||
        messages.length > 15 ||
        messages.length % 2 !== 1 ||
        messages.some((m, i) => m.role !== (i % 2 ? "assistant" : "user")) ||
        messages.reduce((n, m) => n + m.content.length, system.length) > 12000
      )
        return;
      return {
        model: agent.model,
        messages: [{ role: "system", content: system }, ...messages],
        max_tokens: budget,
      };
    },
  };
}
