// This entry point never submits transactions. The test runner is repository-only.
import { inspectTypedTransaction, SIMD_0759 } from "./typed-signers.js";
export { summarizeBenchmark, validateBenchmark } from "../../examples/solana/benchmark-stats.mjs";
export { extractBenchmarkTransfer, verifyBenchmark } from "../../examples/solana/benchmark-verify-core.mjs";

const mlBytes = 1 + 1 + 1312 + 2420;
const edBytes = 1 + 64;

// A size model only. No synthetic message, address or signature is produced.
export function planSignerBudget({ messageBytes, mlDsa44, ed25519 = 0 }) {
  if (!Number.isSafeInteger(messageBytes) || messageBytes < 1 || messageBytes > 65535 ||
      ![mlDsa44, ed25519].every(n => Number.isSafeInteger(n) && n >= 0) ||
      mlDsa44 + ed25519 < 1 || mlDsa44 + ed25519 > 12) {
    throw Error("Expected a v2 message length and 1 to 12 signers.");
  }
  const signerBytes = mlDsa44 * mlBytes + ed25519 * edBytes;
  const wireBytes = messageBytes + signerBytes;
  return Object.freeze({
    messageBytes, mlDsa44, ed25519, signerBytes, wireBytes,
    limitBytes: SIMD_0759.maxBytes,
    remainingBytes: SIMD_0759.maxBytes - wireBytes,
    fitsSizeLimit: wireBytes <= SIMD_0759.maxBytes,
  });
}

// Counts and lengths come from the verified wire. Do not expose addresses.
export function inspectSignerBudget(wire) {
  const tx = inspectTypedTransaction(wire);
  const count = tx.signers.length;
  const mlDsa44 = tx.signers.filter(s => s.scheme === "ML-DSA-44").length;
  const current = planSignerBudget({messageBytes: tx.messageBytes, mlDsa44, ed25519: count - mlDsa44});
  if (current.wireBytes !== tx.transactionBytes) throw Error("Unexpected signer layout.");
  return Object.freeze({
    current, feePayerScheme: tx.feePayer.scheme, signaturesVerified: true,
    allMlDsa44AtSameMessageSize: planSignerBudget({messageBytes: tx.messageBytes, mlDsa44: count}),
  });
}
