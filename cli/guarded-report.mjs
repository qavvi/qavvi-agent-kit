// Node-only adapter. Orders are operator-approved files. Reports alone
// cannot set prices, propose other keys or select a weaker signature scheme.
import { isAbsolute, join } from "node:path";
import { lstatSync } from "node:fs";
import { readPacket } from "./vote-input.mjs";
import {
  verifyGuardedOrderReportBytes,
  verifyGuardedOrderSnapshotBytes,
} from "../src/guarded-order.mjs";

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

function readPurchase(orderFile, resultFile, orderSha256, resultPin) {
  checkPin(orderSha256);
  // An omitted pin keeps the original behavior. Reject explicit empty,
  // undefined or repeated pins instead of silently skipping the check.
  requireMatch(resultPin.length <= 1);
  const pinned = resultPin.length === 1;
  if (pinned) checkPin(resultPin[0]);
  return {
    orderJson: decode(readPacket(orderFile, 16384)),
    orderSha256,
    resultBytes: readPacket(resultFile, 131072),
    ...(pinned && { resultSha256: resultPin[0] }),
  };
}

// Only the verifier's own observations may appear in a CLI or agent summary.
function optional(verified, key) {
  return Object.hasOwn(verified, key) ? { [key]: verified[key] } : {};
}

function summary(verified, orderSha256) {
  // Nothing from free-form fields in a report should enter an agent's context.
  return {
    orderSha256,
    resultSha256: verified.resultSha256,
    ...optional(verified, "resultDigestChecked"),
    version: verified.version,
    scope: verified.evidence,
    feeFreeRehearsal: verified.feeLamports === "0",
    signaturesVerified: verified.signaturesChecked,
    reportedBalancesMatch: verified.balancesMatched,
    executionVerified: verified.executionVerified,
    finalityVerified: verified.finalityVerified,
    custodyVerified: verified.custodyVerified,
    slot: verified.slot,
    ...optional(verified, "transactionIndex"),
    feeLamports: verified.feeLamports,
    ...optional(verified, "exactFeeMatched"),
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
  const input = readPurchase(
    orderFile,
    resultFile,
    orderSha256,
    resultPin,
  );
  const verified = verifyGuardedOrderReportBytes(input);
  return Object.freeze(summary(verified, orderSha256));
}

// The order, snapshot and program pins remain mandatory even if the caller
// also pins the report. Never fall back to balance-only checks on failure.
function snapshotFiles(
  requireBlockTime,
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
    const input = readPurchase(
      orderFile,
      resultFile,
      orderSha256,
      resultPin,
    );
    const verified = verifyGuardedOrderSnapshotBytes({
      ...input,
      ...(requireBlockTime && { requireBlockTime: true }),
      snapshotJson: decode(readPacket(snapshotFile, 65536)),
      snapshotSha256,
      programSha256,
    });
    return Object.freeze({
      ...summary(verified, orderSha256),
      snapshotMatched: verified.snapshotMatched,
      reportedBlockTimeStatus: verified.reportedBlockTimeStatus,
      ...(requireBlockTime && { blockTimeRequired: verified.blockTimeRequired }),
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

export const verifyPurchaseSnapshotFiles = snapshotFiles.bind(null, false);
export const verifyTimedPurchaseSnapshotFiles = snapshotFiles.bind(null, true);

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
