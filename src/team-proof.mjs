import { createHash } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  gpuReceiptMaxBytes,
  verifyGpuReceipt,
} from "../review/src/confidential/receipt.js";

export const teamProofLimit = 3 * gpuReceiptMaxBytes + 20000;
const format = "qavvi.team-proof.v1";
const sequences = [
  ["Analyst", "Critic", "Editor"],
  ["Writer", "Reviewer", "Editor"],
  ["Advisor", "Skeptic", "Strategist"],
];
const digest = (value) => createHash("sha256").update(value).digest("hex");

function check(ok) {
  if (!ok) throw Error("Invalid team proof.");
}
function exact(object, fields) {
  check(
    object &&
      typeof object === "object" &&
      !Array.isArray(object) &&
      Object.keys(object).length === fields.length &&
      fields.every((name) => Object.hasOwn(object, name)),
  );
}
function bytes(hex, length) {
  check(
    typeof hex === "string" &&
      hex.length === length * 2 &&
      /^[0-9a-f]+$/.test(hex),
  );
  return Buffer.from(hex, "hex");
}

// Read a single immutable snapshot. Do not request hardware collateral until
// the trusted fingerprint, entire manifest and every receipt signature pass.
export async function verifyTeamProof(
  input,
  expectedFingerprint,
  { hardware = false, comparisonOnly = false } = {},
) {
  check(
    input instanceof Uint8Array &&
      input.byteLength <= teamProofLimit &&
      typeof hardware === "boolean" &&
      typeof comparisonOnly === "boolean" &&
      typeof expectedFingerprint === "string" &&
      /^[a-f0-9]{64}$/i.test(expectedFingerprint),
  );
  const bundle = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(input),
  );
  exact(bundle, ["format", "publicKey", "signature", "steps"]);
  check(bundle.format === format);
  const key = bytes(bundle.publicKey, ml_dsa65.lengths.publicKey);
  const fingerprint = digest(key);
  if (fingerprint !== expectedFingerprint.toLowerCase())
    throw Error("Signing key fingerprint mismatch.");

  const { steps } = bundle;
  check(Array.isArray(steps) && steps.length >= 1 && steps.length <= 3);
  // Only three-role teams may produce prefixes or repeat models. The
  // comparison label requires exactly two distinct worker-signed model IDs.
  const comparison =
    steps.length === 2 &&
    steps[0]?.role === "First model" &&
    steps[1]?.role === "Second model" &&
    steps[0].model !== steps[1].model;
  check(
    comparison ||
      (!comparisonOnly &&
        sequences.some((order) =>
          steps.every((step, i) => step?.role === order[i]),
        )),
  );
  // The v1 seal binds SHA-256 digests of compact receipt JSON, in export
  // property order. It permits a completed prefix of a three-role sequence.
  const rows = steps.map((step) => {
    exact(step, ["role", "model", "receipt"]);
    return [step.role, step.model, digest(JSON.stringify(step.receipt))];
  });
  const manifest = Buffer.from(JSON.stringify([format, rows]));
  check(
    ml_dsa65.verify(
      bytes(bundle.signature, ml_dsa65.lengths.signature),
      manifest,
      key,
    ),
  );
  const requests = new Set(),
    responses = new Set();
  for (const step of steps) {
    const receipt = await verifyGpuReceipt(step.receipt, { hardware: false });
    check(
      receipt.model === step.model &&
        !requests.has(receipt.requestHash) &&
        !responses.has(receipt.responseHash),
    );
    requests.add(receipt.requestHash);
    responses.add(receipt.responseHash);
  }
  if (hardware) {
    for (const step of steps)
      await verifyGpuReceipt(step.receipt, { hardware: true });
  }
  return {
    fingerprint,
    hardware,
    steps: steps.map(({ role, model }) => ({ role, model })),
  };
}
