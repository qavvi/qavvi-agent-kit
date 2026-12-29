import { assessReadiness, inspectReadiness } from "./readiness.js";

function sameBytes(actual, expected) {
  return (
    actual instanceof Uint8Array &&
    actual.length === expected.length &&
    expected.every((byte, i) => byte === actual[i])
  );
}

function sameOrder(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((key, i) => actual[i] === key)
  );
}

// Preview libraries stay in the calling app. No dynamic package resolution,
// signing callbacks, secret material, or network access in this entry point.
export async function verifyWalletCompatibility(wire, libraries, policy) {
  if (
    !(wire instanceof Uint8Array) ||
    wire.length < 1 ||
    wire.length > 8192 ||
    wire[0] !== 0x82
  )
    throw Error(
      "Expected a signed Solana v2 transaction of at most 8192 bytes.",
    );
  // A Buffer.slice can share storage. Keep separate copies across async SDKs.
  const original = new Uint8Array(wire);
  // A wire can round-trip today even if converting every signer would exceed 8 KiB.
  const result = policy === undefined ? null : assessReadiness(original, policy);
  if (result && !result.passesPolicy)
    throw Error("Readiness policy failed: " + result.issues.join(", "));
  const tx = result?.inspection ?? inspectReadiness(original);
  const keys = tx.signers.map((s) => s.address);
  const message = original.subarray(0, tx.messageBytes);
  const { kit, web3 } = libraries;
  try {
    const decoded = kit.getTransactionDecoder().decode(original.slice());
    const compiled = kit
      .getCompiledTransactionMessageDecoder()
      .decode(decoded.messageBytes);
    const encoded = kit.getCompiledTransactionMessageEncoder().encode(compiled);
    if (
      compiled.version !== 2 ||
      compiled.header.numSignerAccounts !== keys.length ||
      !sameOrder(compiled.staticAccounts.slice(0, keys.length), keys) ||
      !sameOrder(Object.keys(decoded.signatures), keys) ||
      !sameBytes(decoded.messageBytes, message) ||
      !sameBytes(encoded, message) ||
      !sameBytes(
        kit
          .getTransactionEncoder()
          .encode({ ...decoded, messageBytes: encoded }),
        original,
      )
    )
      throw Error();
  } catch {
    throw Error("Solana Kit could not reproduce the signed v2 transaction.");
  }
  try {
    const decoded = await web3.TransactionV2.from(original.slice());
    if (
      decoded.version !== 2 ||
      decoded.id !== tx.transactionId ||
      decoded.feePayer.toBase58() !== tx.feePayer ||
      !sameOrder(
        decoded.signatures.map((s) => s.publicKey.toBase58()),
        keys,
      ) ||
      (await decoded.verifySignatures(true)) !== true ||
      !sameBytes(decoded.serializeMessage(), message) ||
      !sameBytes(decoded.serialize(), original)
    )
      throw Error();
  } catch {
    throw Error(
      "Solana web3.js could not verify and reproduce the signed v2 transaction.",
    );
  }
  // Leave the transaction, ID and addresses out of the shareable report.
  return {
    schema: "qavvi.wallet-compatibility.v1",
    wireBytes: original.length,
    messageBytes: tx.messageBytes,
    signerSchemes: tx.signers.map((s) => s.scheme),
    signaturesVerified: true,
    signerOrderMatched: true,
    transactionIdMatched: true,
    exactBytesMatched: true,
    executionChecked: false,
  };
}
