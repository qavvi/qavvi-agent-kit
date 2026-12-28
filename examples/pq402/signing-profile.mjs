import { inspectTypedTransaction } from "../../src/capsules/typed-signers.js";
import { address, fields } from "../../src/capsules/wire.js";

// Archived context for edgenet_settlement.bin. Edgenet resets. The signed
// lifetime is the message's recent blockhash, distinct from the containing block.
export const archivedEdgenetContext = Object.freeze({
  network: "edgenet",
  genesisHash: "AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC",
  recentBlockhash: "EDFb3R6f2pTPfCHMQSdN2jdBEqG2LKKq2hvvjWX1Eq7k",
});

function result(reason, tx) {
  return Object.freeze({
    scope: "transaction-signing",
    ok: reason === null,
    reason,
    signaturesVerified: tx?.signaturesVerified ?? false,
    allMlDsa44: tx?.allMlDsa44 ?? false,
    feePayerScheme: tx?.feePayer.scheme ?? null,
    signerCount: tx?.signers.length ?? 0,
    messageSha256: tx?.messageSha256 ?? null,
    networkVerified: false,
    finalityVerified: false,
    settlementVerified: false,
  });
}

// Supply merchant-controlled network and lifetime pins independently of the
// payment. A v2 message contains no genesis hash. This checks only the signing
// policy, leaving payment instructions, block inclusion and execution unchecked.
export function checkSigningProfile(wire, context) {
  let tx;
  try {
    tx = inspectTypedTransaction(wire);
  } catch {
    return result("invalid_transaction", null);
  }
  let policy;
  try {
    const names = ["network", "genesisHash", "recentBlockhash"];
    if (Object.hasOwn(context, "requireNativeMainnet"))
      names.push("requireNativeMainnet");
    policy = fields(context, names);
    address(policy.recentBlockhash);
    if (
      Object.hasOwn(policy, "requireNativeMainnet") &&
      typeof policy.requireNativeMainnet !== "boolean"
    )
      return result("invalid_context", tx);
  } catch {
    return result("invalid_context", tx);
  }
  // No activation flag or caller-supplied claim can enable mainnet here.
  if (policy.network === "mainnet")
    return result("native_mainnet_unsupported", tx);
  if (
    policy.network !== "edgenet" ||
    policy.genesisHash !== archivedEdgenetContext.genesisHash ||
    policy.recentBlockhash !== tx.lifetime
  )
    return result("network_context_mismatch", tx);
  if (policy.requireNativeMainnet) return result("native_mainnet_required", tx);
  if (
    !tx.signaturesVerified ||
    !tx.allMlDsa44 ||
    tx.feePayer.scheme !== "ML-DSA-44"
  )
    return result("requires_ml_dsa_44", tx);
  return result(null, tx);
}
