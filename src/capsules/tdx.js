import dcap from "@phala/dcap-qvl";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";

const tsm = "/sys/kernel/config/tsm/report";
const required = ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"];
const fields = [...required, "mrConfigId", "mrOwner", "mrOwnerConfig"];
const maxQuote = 16 * 1024;

function copyReportData(data) {
  if (!(data instanceof Uint8Array) || data.byteLength !== 64)
    throw Error("TDX REPORTDATA must contain exactly 64 bytes.");
  return Buffer.from(data);
}

function pinMeasurements(measurements) {
  if (
    !measurements ||
    required.some((key) => !Object.hasOwn(measurements, key)) ||
    Object.keys(measurements).some((key) => !fields.includes(key))
  )
    throw Error("Pin MRTD and all four RTMRs for the approved TDX worker.");
  const pins = new Map();
  for (const key of fields) {
    if (!Object.hasOwn(measurements, key)) continue;
    const hex = measurements[key];
    if (
      typeof hex !== "string" ||
      !/^[a-f0-9]{96}$/.test(hex) ||
      (key === "mrTd" && /^0+$/.test(hex))
    )
      throw Error(`Invalid TDX measurement pin for ${key}.`);
    pins.set(key, Buffer.from(hex, "hex"));
  }
  return pins;
}

function checkReport(report, expected, pins) {
  const td = report.asTd10();
  if (!td || td.tdAttributes.length !== 8 || (td.tdAttributes[0] & 1) !== 0)
    throw Error("Expected a non-debug TDX report.");
  if (!expected.equals(td.reportData))
    throw Error("TDX REPORTDATA does not match this Capsule.");
  for (const [key, value] of pins)
    if (!value.equals(td[key]))
      throw Error(`TDX worker measurement mismatch for ${key}.`);
}

// Preflight rejects malformed and irrelevant evidence before contacting Intel.
// Authenticity is established only by DCAP verification below.
function parseQuote(bytes, expected, { pins = [], fromDevice = false } = {}) {
  if (
    !(bytes instanceof Uint8Array) ||
    !bytes.byteLength ||
    bytes.byteLength > maxQuote
  )
    throw Error("Invalid TDX quote size.");
  const raw = Buffer.from(bytes);
  let parsed;
  try {
    parsed = dcap.Quote.parse(raw);
  } catch {
    throw Error("Malformed TDX quote.");
  }
  const { version, teeType } = parsed.header;
  if (teeType !== 0x81 || (version !== 4 && version !== 5))
    throw Error("Expected an Intel TDX v4 or v5 quote.");

  // Require the complete embedded PCK certificate chain. The decoder accepts
  // trailing data, so enforce the outer and nested DCAP lengths ourselves.
  const { certificationData, qeReportData } = parsed.authData.data;
  const signed = parsed.signedLength();
  const authSize = raw.readUInt32LE(signed);
  const end = signed + 4 + authSize;
  // Some guest quote buffers include zero padding. Strip it at the device
  // boundary. Evidence on the wire must have exactly one canonical length.
  if (
    end > raw.length ||
    (end < raw.length &&
      (!fromDevice || raw.subarray(end).some((byte) => byte !== 0)))
  )
    throw Error("Invalid TDX quote length.");
  if (
    certificationData.certType !== 6 ||
    parsed.innerCertType() !== 5 ||
    authSize !== 64 + 64 + 6 + certificationData.body.length ||
    certificationData.body.length !==
      384 +
        64 +
        2 +
        qeReportData.qeAuthData.length +
        6 +
        parsed.innerCertData().length
  )
    throw Error("Invalid TDX quote certification data.");
  checkReport(parsed.report, expected, pins);
  return raw.subarray(0, end);
}

// Internal guest-agent adapter. This checks framing and binding only. Always
// verify with createTdxVerifier and independently approved pins at the client.
export function parseGuestQuote(bytes, reportData) {
  return parseQuote(bytes, copyReportData(reportData), { fromDevice: true });
}

export async function quoteTdx(reportData) {
  const expected = copyReportData(reportData);
  const dir = `${tsm}/qavvi-${randomUUID()}`;
  try {
    await fs.mkdir(dir);
  } catch {
    throw Error(
      "A writable Linux TSM report directory is required for Intel TDX.",
    );
  }
  try {
    const provider = await fs.readFile(`${dir}/provider`, "utf8");
    if (provider.trim() !== "tdx_guest")
      throw Error("Expected the Linux tdx_guest TSM provider.");
    await fs.writeFile(`${dir}/inblob`, expected, {
      flag: fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
    });
    return parseQuote(await fs.readFile(`${dir}/outblob`), expected, {
      fromDevice: true,
    });
  } finally {
    // Only ever remove the single configfs item created for this request.
    await fs.rmdir(dir);
  }
}

export function createTdxVerifier({ measurements }) {
  const pins = pinMeasurements(measurements);
  return async ({ quote, reportData }) => {
    const expected = copyReportData(reportData);
    const raw = parseQuote(quote, expected, { pins });
    let collateral;
    try {
      collateral = await dcap.getCollateralFromPcs(raw, { timeoutMs: 10_000 });
    } catch {
      throw Error("Could not obtain Intel TDX verification collateral.");
    }
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(now) || now <= 0)
      throw Error("A trusted clock is required for TDX verification.");
    let verified;
    try {
      // Production Intel root, certificate and revocation checks, quote and QE
      // signatures, TCB and QE validity windows. Never use the worker's clock.
      verified = dcap.verify(raw, collateral, now);
    } catch {
      throw Error("Intel TDX quote or collateral verification failed.");
    }
    if (verified.status !== "UpToDate")
      throw Error("Intel TDX platform status must be UpToDate.");
    checkReport(verified.report, expected, pins);
    return true;
  };
}
