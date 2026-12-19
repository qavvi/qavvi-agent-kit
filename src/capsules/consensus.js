// Offline verification with independent application inputs. An RPC response
// or a previously generated report is never accepted as a certificate.
import { fields } from "./wire.js";
import { inspectReadiness } from "./readiness-inspect.js";
import { verifyFinalizedTransaction } from "./finality-transaction.js";

export const consensusExampleGenesis =
  "9QZouCApYgSPdzGnvutpt43gdQz51Cupvm5UJ3PNu6S9";

export async function verifyConsensusTransaction(input) {
  const { trust, target, wire, proof } = fields(input, [
    "trust",
    "target",
    "wire",
    "proof",
  ]);
  if (
    !(wire instanceof Uint8Array) ||
    !ArrayBuffer.isView(wire) ||
    !(wire.buffer instanceof ArrayBuffer) ||
    !wire.length ||
    wire.length > 8192
  )
    throw Error("Supply the original signed transaction bytes.");
  const bytes = new Uint8Array(wire);
  const tx = inspectReadiness(bytes);
  const indirect = Object.hasOwn(proof, "descendant");
  const evidence = fields(
    proof,
    indirect
      ? ["bundle", "inclusion", "descendant", "links"]
      : ["bundle", "inclusion"],
  );
  if (indirect && (!evidence.descendant || !evidence.links))
    throw Error("Missing ancestry evidence.");
  // Snapshot trust metadata before any verification callback can yield.
  const activationEpoch = Object.getOwnPropertyDescriptor(
    trust,
    "activationEpoch",
  )?.value;
  const activationSlot = Object.getOwnPropertyDescriptor(
    trust,
    "activationSlot",
  )?.value;
  const result = await verifyFinalizedTransaction({
    trust,
    target,
    wire: bytes,
    ...evidence,
  });
  return Object.freeze({
    ...result,
    transactionId: tx.transactionId,
    feePayerScheme: tx.feePayerScheme,
    mlDsa44: tx.mlDsa44,
    ed25519: tx.ed25519,
    signaturesVerified: true,
    activationEpoch,
    activationSlot,
    epochsCovered: String(
      BigInt(result.certificate.epoch) - BigInt(activationEpoch) + 1n,
    ),
    consensusVerifiedUnderPins: true,
    rpcUsed: false,
    trustSourceVerified: false,
    network:
      result.genesisHash === consensusExampleGenesis
        ? "synthetic-example"
        : "caller-supplied",
  });
}
