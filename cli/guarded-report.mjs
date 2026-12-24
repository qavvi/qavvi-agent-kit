// Node-only adapter. Orders are operator-approved files. Reports alone
// cannot set prices, propose other keys or select a weaker signature scheme.
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { lstatSync } from "node:fs";
import { readPacket } from "./vote-input.mjs";
import { verifyGuardedOrderReport } from "../src/guarded-order.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pinPattern = /^[0-9a-f]{64}$/;
function requireMatch(value) {
  if (!value) throw new Error("Guarded purchase evidence mismatch.");
}

// Preserve whitespace in strings (including RPC logs). Reject ambiguous
// duplicate fields, escaped alternative spellings and lossy JSON numbers.
function parse(bytes) {
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const data = JSON.parse(text);
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|[ \t\n\r]+/g, (token) =>
    token.startsWith('"') ? token : "",
  );
  requireMatch(JSON.stringify(data) === compact);
  return data;
}

export function verifyPurchaseFiles(orderFile, resultFile, orderSha256) {
  requireMatch(typeof orderSha256 === "string" && pinPattern.test(orderSha256));
  const orderJson = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(readPacket(orderFile, 16384));
  const resultBytes = readPacket(resultFile, 131072);
  const verified = verifyGuardedOrderReport({
    orderJson,
    orderSha256,
    record: parse(resultBytes),
  });
  // Nothing from free-form fields in a report should enter an agent's context.
  return Object.freeze({
    orderSha256,
    resultSha256: digest(resultBytes),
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
  });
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
      requireMatch(
        typeof orderSha256 === "string" && pinPattern.test(orderSha256),
      );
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
