// Node-only adapter. Orders are operator-approved files. Reports alone
// cannot set prices, propose other keys or select a weaker signature scheme.
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { lstatSync } from "node:fs";
import { readPacket } from "./vote-input.mjs";
import {
  verifyGuardedOrderReport,
  verifyGuardedOrderSnapshot,
} from "../src/guarded-order.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pinPattern = /^[0-9a-f]{64}$/;
function requireMatch(value) {
  if (!value) throw new Error("Guarded purchase evidence mismatch.");
}

function checkPin(pin) {
  requireMatch(typeof pin === "string" && pinPattern.test(pin));
}

function decode(bytes) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

// Preserve whitespace in strings (including RPC logs). Reject ambiguous
// duplicate fields, escaped alternative spellings and lossy JSON numbers.
function parse(bytes) {
  const text = decode(bytes);
  const data = JSON.parse(text);
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|[ \t\n\r]+/g, (token) =>
    token.startsWith('"') ? token : "",
  );
  requireMatch(JSON.stringify(data) === compact);
  return data;
}

function readPurchase(orderFile, resultFile, orderSha256, resultPin) {
  checkPin(orderSha256);
  // An omitted pin keeps the original behavior. Reject explicit empty,
  // undefined or repeated pins instead of silently skipping the check.
  requireMatch(resultPin.length <= 1);
  const pinned = resultPin.length === 1;
  if (pinned) checkPin(resultPin[0]);
  const orderJson = decode(readPacket(orderFile, 16384));
  const resultBytes = readPacket(resultFile, 131072);
  // Check the exact bounded read before parsing. Never reopen the report.
  const resultSha256 = digest(resultBytes);
  if (pinned) requireMatch(resultSha256 === resultPin[0]);
  return {
    input: { orderJson, orderSha256, record: parse(resultBytes) },
    digests: {
      orderSha256,
      resultSha256,
      ...(pinned && { resultDigestChecked: true }),
    },
  };
}

function summary(verified, digests) {
  // Nothing from free-form fields in a report should enter an agent's context.
  return {
    ...digests,
    version: verified.version,
    scope: verified.evidence,
    feeFreeRehearsal: verified.feeLamports === "0",
    signaturesVerified: verified.signaturesChecked,
    reportedBalancesMatch: verified.balancesMatched,
    executionVerified: verified.executionVerified,
    finalityVerified: verified.finalityVerified,
    custodyVerified: verified.custodyVerified,
    slot: verified.slot,
    feeLamports: verified.feeLamports,
    buyerDebitLamports: verified.buyerDebitLamports,
    lamports: verified.lamports,
    amount: verified.amount,
    decimals: verified.decimals,
    vaultBalance: verified.vaultBalance,
    minLocked: verified.minLocked,
  };
}

export function verifyPurchaseFiles(
  orderFile,
  resultFile,
  orderSha256,
  ...resultPin
) {
  const { input, digests } = readPurchase(
    orderFile,
    resultFile,
    orderSha256,
    resultPin,
  );
  const verified = verifyGuardedOrderReport(input);
  return Object.freeze(summary(verified, digests));
}

// The order, snapshot and program pins remain mandatory even if the caller
// also pins the report. Never fall back to balance-only checks on failure.
export function verifyPurchaseSnapshotFiles(
  orderFile,
  resultFile,
  orderSha256,
  snapshotFile,
  snapshotSha256,
  programSha256,
  ...resultPin
) {
  try {
    checkPin(snapshotSha256);
    checkPin(programSha256);
    const { input, digests } = readPurchase(
      orderFile,
      resultFile,
      orderSha256,
      resultPin,
    );
    const verified = verifyGuardedOrderSnapshot({
      ...input,
      snapshotJson: decode(readPacket(snapshotFile, 65536)),
      snapshotSha256,
      programSha256,
    });
    return Object.freeze({
      ...summary(verified, digests),
      snapshotMatched: verified.snapshotMatched,
      reportedBlockTimeStatus: verified.reportedBlockTimeStatus,
      snapshotSha256: verified.snapshotSha256,
      programSha256: verified.programSha256,
      programExecutionVerified: verified.programExecutionVerified,
      locked: verified.locked,
      pendingAmount: verified.pendingAmount,
      horizonEnd: verified.horizonEnd,
      now: verified.now,
      nonce: verified.nonce,
      executeAfter: verified.executeAfter,
    });
  } catch {
    throw new Error("Could not verify the local guarded purchase snapshot.");
  }
}

export function createPurchaseReader(directory) {
  if (
    typeof directory !== "string" ||
    !isAbsolute(directory) ||
    !lstatSync(directory).isDirectory()
  )
    throw new Error("Expected an absolute local Launch Guard directory.");
  return ({ orderSha256 }) => {
    try {
      checkPin(orderSha256);
      return verifyPurchaseFiles(
        join(directory, orderSha256 + ".order.json"),
        join(directory, orderSha256 + ".result.json"),
        orderSha256,
      );
    } catch {
      // Omit private filenames, raw evidence, and parsing errors.
      throw new Error("Could not verify the local guarded purchase.");
    }
  };
}
