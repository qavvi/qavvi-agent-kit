import { ed25519 } from "@noble/curves/ed25519.js";
import { deepseekId, getGpuModel, usesSnp } from "../../shared/gpu-models.js";
import { processorHash, receiptGeneration, checkReceiptPins, checkReceiptWorkerSet, verifyGpuEvidence } from "./pins.js";

export const gpuReceiptFormat = "qavvi.gpu-receipt.v1";
export const gpuReceiptMaxBytes = 3_500_000;

/**
 * @typedef {{
 *   format: string,
 *   signature: import("@nearai/inference-sdk").CompletionSignature,
 *   attestations: import("@nearai/inference-sdk").ModelAttestation[]
 * }} GpuReceipt
 */

const encoder = new TextEncoder();
const providerText =
  /^([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+):([0-9a-f]{64}):([0-9a-f]{64})$/;
const hex32 = /^[0-9a-f]{64}$/;
const hex64 = /^[0-9a-f]{128}$/;
const binary = /^[A-Za-z0-9+/]+={0,2}$/;

function requireField(ok) {
  if (!ok) throw Error("Malformed GPU receipt or mismatched signer.");
}

function fields(value, required, optional = []) {
  requireField(
    !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      required.every((k) => Object.hasOwn(value, k)) &&
      Object.keys(value).every(
        (k) => required.includes(k) || optional.includes(k),
      ),
  );
}

/** @returns {string} */
function hex(value) {
  requireField(typeof value === "string");
  return value.replace(/^0x/i, "").toLowerCase();
}

function identity(signer) {
  fields(signer, ["signingAlgo", "signingAddress"]);
  const key = hex(signer.signingAddress);
  requireField(signer.signingAlgo === "ed25519" && hex32.test(key));
  return key;
}

// NRAS receives this part of the imported report. Only forward the public
// evidence schema, never arbitrary top-level fields or the user's document.
function gpuPayload(raw, nonce) {
  requireField(typeof raw === "string");
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw Error("Malformed GPU evidence.");
  }
  fields(data, ["nonce", "arch", "evidence_list"]);
  const list = data.evidence_list;
  requireField(
    data.nonce === nonce &&
      typeof data.arch === "string" &&
      /^[A-Z0-9_-]{1,32}$/.test(data.arch) &&
      Array.isArray(list) &&
      list.length >= 1 &&
      list.length <= 256,
  );
  for (const gpu of list) {
    fields(gpu, ["arch", "certificate", "evidence", "nonce"]);
    requireField(
      gpu.nonce === nonce &&
        gpu.arch === data.arch &&
        typeof gpu.certificate === "string" &&
        binary.test(gpu.certificate) &&
        typeof gpu.evidence === "string" &&
        binary.test(gpu.evidence),
    );
  }
  return JSON.stringify(data);
}

function validateReport(attestation, signer, id) {
  const snp = usesSnp(id);
  fields(
    attestation,
    [
      "nonce",
      "signer",
      "signingPublicKey",
      "intelQuote",
      "eventLog",
      "appCompose",
      "nvidiaPayload",
      snp ? "dstackAttestation" : "composeManagerAttestation",
    ],
    ["reportedQuoteData", "modelName"],
  );
  requireField(
    (attestation.modelName === undefined || attestation.modelName === id) &&
      identity(attestation.signer) === signer &&
      hex(attestation.signingPublicKey) === signer &&
      typeof attestation.nonce === "string" &&
      hex32.test(attestation.nonce) &&
      typeof attestation.appCompose === "string",
  );
  attestation.nvidiaPayload = gpuPayload(attestation.nvidiaPayload, attestation.nonce);
  if (snp) {
    requireField(
      attestation.modelName === id &&
      attestation.intelQuote === "" &&
      Array.isArray(attestation.eventLog) && !attestation.eventLog.length &&
      attestation.reportedQuoteData === undefined,
    );
    // Reject unrecognized chip IDs before any AMD certificate request.
    return processorHash(attestation);
  }
  const manager = attestation.composeManagerAttestation;
  fields(
    manager,
    ["nonce", "actions", "actionsHash", "intelQuote", "eventLog"],
    ["reportedQuoteData"],
  );
  requireField(
    manager.nonce === attestation.nonce &&
      Array.isArray(manager.actions) &&
      hex32.test(hex(manager.actionsHash)),
  );
  for (const quote of [attestation, manager]) {
    requireField(
      typeof quote.intelQuote === "string" &&
        /^(?:0x)?[a-fA-F0-9]+$/.test(quote.intelQuote) &&
        (typeof quote.eventLog === "string" || Array.isArray(quote.eventLog)) &&
        (quote.reportedQuoteData === undefined ||
          hex64.test(hex(quote.reportedQuoteData))),
    );
  }
  return hex(attestation.intelQuote);
}

function validateReceipt(value) {
  fields(value, ["format", "signature", "attestations"]);
  requireField(value.format === gpuReceiptFormat);
  const { signature, attestations } = value;
  fields(signature, ["kind", "signer", "signedText", "signature"]);
  requireField(
    signature.kind === "provider_tee" &&
      typeof signature.signedText === "string",
  );
  const signer = identity(signature.signer);
  const match = providerText.exec(signature.signedText);
  const sig = hex(signature.signature);
  requireField(match && hex64.test(sig));
  requireField(
    Array.isArray(attestations) &&
      (getGpuModel(match[1])?.workerCount === attestations.length ||
        (match[1] === deepseekId && attestations.length === 3)),
  );
  const identities = attestations.map((r) => validateReport(r, signer, match[1]));
  requireField(
    attestations.every((report) => report.nonce === attestations[0].nonce) &&
      new Set(identities).size === attestations.length,
  );
  if (
    !ed25519.verify(sig, encoder.encode(signature.signedText), signer, {
      zip215: false,
    })
  )
    throw Error("GPU receipt signature is invalid.");
  const [, model, requestHash, responseHash] = match;
  return { model, signer, requestHash, responseHash };
}

function snapshot(value) {
  const raw = JSON.stringify(value);
  if (!raw || encoder.encode(raw).byteLength > gpuReceiptMaxBytes)
    throw Error("Missing or oversized GPU receipt.");
  return JSON.parse(raw);
}

/**
 * Export only NEAR's verified signature and all matching public
 * worker reports from before the call. Do not save IDs, messages or wire bodies.
 * @param {import("@nearai/inference-sdk").VerifiedModelCompletionResult} result
 * @returns {GpuReceipt}
 */
export function createGpuReceipt(result) {
  const workers = result?.attestations;
  requireField(
    result?.signatureKind === "provider_tee" && Array.isArray(workers),
  );
  const receipt = snapshot({
    format: gpuReceiptFormat,
    signature: result.signature,
    attestations: workers.map((w) => w.report),
  });
  const { signer } = validateReceipt(receipt);
  for (const worker of workers) checkVerifiedIdentity(worker, signer);
  return receipt;
}

function checkVerifiedIdentity(worker, signer) {
  requireField(
    worker?.gpuEvidence === "verified" &&
      worker.deploymentProvenance === "verified" &&
      worker.tcbStatus === "UpToDate" &&
      identity(worker.signer) === signer &&
      hex(worker.signingPublicKey) === signer,
  );
}

/**
 * A stored nonce establishes consistency, never fresh liveness. The two hashes
 * commit to the exact wire bytes. The receipt by itself contains neither body.
 * @param {unknown} value
 * @param {{ hardware?: boolean }} [options]
 */
export async function verifyGpuReceipt(value, { hardware = true } = {}) {
  const receipt = snapshot(value);
  const summary = validateReceipt(receipt);
  if (hardware === false) return { ...summary, hardware: false };
  try {
    const { verifyModelAttestation, createGpuEvidenceVerifier } = await import("@nearai/inference-sdk");
    const generation = receiptGeneration(receipt.attestations, summary.model);
    const workers = await Promise.all(
      receipt.attestations.map((attestation) =>
        verifyModelAttestation({
          attestation,
          clientBinding: { nonce: attestation.nonce },
          policy: {
            acceptedTcbStatuses: ["UpToDate"],
            gpuEvidence: "required",
          },
          verifiers: {
            gpuEvidence: verifyGpuEvidence(createGpuEvidenceVerifier()),
            deployment: (d) =>
              checkReceiptPins(d, summary.model, generation),
          },
        }),
      ),
    );
    for (const worker of workers) checkVerifiedIdentity(worker, summary.signer);
    checkReceiptWorkerSet(workers, summary.model, generation);
  } catch {
    throw Error(
      "The signature matches the included key. The hardware evidence could not be verified.",
    );
  }
  return { ...summary, hardware: true };
}
