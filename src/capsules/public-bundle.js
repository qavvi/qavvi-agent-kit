// A bundle carries public observations and an existing audit. It supplies
// neither the expected transaction nor any trust decisions to the reader.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { parseProjectJson } from "../project-json.mjs";
import { paymentCollateralBytes, pinnedPaymentTrust } from "./payment-trust.js";
import {
  authenticate,
  auditInput,
  auditRecord,
  checkPosition,
} from "./public-audit.js";
import {
  copyEvidence,
  decodeEnvelope,
  encodeEnvelope,
} from "./public-envelope.js";
import { compareEvidence, publicRecordOptions, replayEvidence } from "./public-record.js";
import { fields } from "./wire.js";

const digest = (bytes) => bytesToHex(sha256(bytes));
const invalid = "Invalid public payment bundle.";
const recordLimit = 5 * 1024 * 1024;
const auditLimit = 64 * 1024;

function readCollateral(bytes) {
  const parsed = parseProjectJson(bytes, 512 * 1024);
  const strings = [
    "pck_crl_issuer_chain",
    "tcb_info_issuer_chain",
    "tcb_info",
    "qe_identity_issuer_chain",
    "qe_identity",
  ];
  const arrays = [
    "root_ca_crl",
    "pck_crl",
    "tcb_info_signature",
    "qe_identity_signature",
  ];
  const names = [...strings, ...arrays];
  if (Object.hasOwn(parsed, "pck_certificate_chain")) {
    if (parsed.pck_certificate_chain !== null) throw Error(invalid);
    names.push("pck_certificate_chain");
  }
  const evidence = fields(parsed, names);
  for (const key of strings)
    if (typeof evidence[key] !== "string" || !evidence[key].length)
      throw Error(invalid);
  for (const key of arrays) {
    const values = evidence[key];
    if (
      !Array.isArray(values) ||
      !values.length ||
      (key.endsWith("_signature") && values.length !== 64) ||
      !values.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    )
      throw Error(invalid);
  }
  return evidence;
}

function rejectBom(record) {
  if (record[0] === 0xef && record[1] === 0xbb && record[2] === 0xbf)
    throw Error(invalid);
}

async function check(expectedSignature, record, audit, loadCollateral, order, bounds) {
  rejectBom(record);
  const { summary, message } = replayEvidence(expectedSignature, record, undefined, order, bounds);
  const saved = auditRecord(
    parseProjectJson(audit, auditLimit),
    expectedSignature,
  );
  checkPosition(summary, saved);
  const checked = await authenticate(
    auditInput(summary, message),
    saved.capsule,
    saved.publicSalt,
    pinnedPaymentTrust(loadCollateral),
  );
  return { summary, checked };
}

export async function createPublicPaymentBundle(options) {
  try {
    const input = fields(options, ["expectedSignature", "record", "audit"]);
    const record = copyEvidence(input.record, recordLimit);
    const audit = copyEvidence(input.audit, auditLimit);
    let collateral;
    await check(input.expectedSignature, record, audit, async () => {
      collateral = await paymentCollateralBytes();
      return readCollateral(collateral);
    });
    return encodeEnvelope({ record, audit, collateral });
  } catch {
    throw Error(
      "Could not bundle the public transfer, audit and current Intel verification data.",
    );
  }
}

export async function verifyPublicPaymentBundle(options) {
  try {
    const names = ["expectedSignature", "bundle", "expectedSha256"];
    const compare = Object.hasOwn(options, "reference");
    const pinned = Object.hasOwn(options, "expectedReferenceSha256");
    if (compare) names.push("reference");
    if (pinned) names.push("expectedReferenceSha256");
    const input = publicRecordOptions(options, names);
    const { expectedSignature, bundle, expectedSha256, expectedSolTransfer, paymentSlotWindow } = input;
    const referencePin = pinned ? input.expectedReferenceSha256 : undefined;
    if (pinned && (!compare || typeof referencePin !== "string")) throw Error(invalid);
    const { record, audit, collateral } = decodeEnvelope(
      bundle,
      expectedSha256,
    );
    let referenceInfo;
    if (compare) {
      const second = copyEvidence(input.reference, recordLimit);
      rejectBom(second);
      const result = compareEvidence({
        expectedSignature, record, reference: second, expectedReferenceSha256: referencePin,
        expectedSolTransfer, paymentSlotWindow,
      });
      if (!result.matches) throw Error(invalid);
      referenceInfo = {
        referenceSha256: result.reference.recordSha256,
        referenceDigestChecked: result.reference.digestChecked,
        referenceIdenticalBytes: result.identicalBytes,
      };
    }
    // No network fallback and no caller-selected clock, key or measurement.
    const { summary, checked } = await check(
      expectedSignature,
      record,
      audit,
      async () => readCollateral(collateral),
      expectedSolTransfer,
      paymentSlotWindow,
    );
    const { digestChecked: _recordPin, ...transfer } = summary;
    return Object.freeze({
      ...transfer,
      scope: "archived-post-settlement-audit",
      hardwareVerified: true,
      auditSignature: "ML-DSA-65",
      issuedAt: checked.issuedAt,
      commitment: checked.commitment,
      bundleSha256: expectedSha256,
      auditSha256: digest(audit),
      collateralSha256: digest(collateral),
      referenceChecked: compare,
      ...referenceInfo,
      independentSourcesVerified: false,
    });
  } catch {
    throw Error(
      "Could not verify the public payment bundle. Check the files, pins and validity of the Intel verification data.",
    );
  }
}
