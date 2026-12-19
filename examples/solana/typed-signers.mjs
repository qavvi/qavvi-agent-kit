// Offline only. No wallet access, saved seeds, transaction export or RPCs.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  deriveMlDsa44Address,
  inspectTypedTransaction,
  SIMD_0759,
} from "../../src/capsules/typed-signers.js";

function example() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const xi = sha256
    .create()
    .update(new TextEncoder().encode("solana-ml-dsa-44-key-derive-v1"))
    .update(seed)
    .digest();
  seed.fill(0);
  const { publicKey, secretKey } = ml_dsa44.keygen(xi);
  xi.fill(0);
  try {
    const { address, bump } = deriveMlDsa44Address(publicKey);
    // One synthetic System Program transfer with a placeholder lifetime,
    // throwaway payer and recipient, and no RPC-sourced blockhash.
    const message = concatBytes(
      Uint8Array.of(130, 1, 0, 1, 12, 0, 0, 0),
      new Uint8Array(32),
      Uint8Array.of(1, 3),
      bs58.decode(address),
      crypto.getRandomValues(new Uint8Array(32)),
      new Uint8Array(32),
      Uint8Array.of(0x20, 0x4e, 0, 0, 0, 0, 1, 0),
      Uint8Array.of(2, 2, 12, 0, 0, 1, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0),
    );
    return concatBytes(
      message,
      Uint8Array.of(1, bump),
      publicKey,
      ml_dsa44.sign(message, secretKey, { context: bs58.decode(address) }),
    );
  } finally {
    secretKey.fill(0);
  }
}

async function readStdin() {
  const wire = new Uint8Array(SIMD_0759.maxBytes);
  let size = 0;
  for await (const chunk of process.stdin) {
    if (chunk.length > wire.length - size) throw Error("Too many bytes.");
    wire.set(chunk, size);
    size += chunk.length;
  }
  return wire.subarray(0, size);
}

try {
  const demo = process.argv.length === 2;
  if (!demo && (process.argv.length !== 3 || process.argv[2] !== "--stdin"))
    throw Error("Unsupported option.");
  const wire = demo ? example() : await readStdin();
  const result = inspectTypedTransaction(wire);
  if (demo) {
    const changed = wire.slice();
    changed[result.messageBytes - 8] ^= 1;
    let rejected = false;
    try {
      inspectTypedTransaction(changed);
    } catch {
      rejected = true;
    }
    if (!rejected) throw Error("Changed message accepted.");
  }
  console.log(
    JSON.stringify(
      {
        mode: demo ? "offline-example" : "offline-inspection",
        revision: result.revision,
        messageBytes: result.messageBytes,
        transactionBytes: result.transactionBytes,
        feePayerScheme: result.feePayer.scheme,
        signaturesVerified: result.signaturesVerified,
        allMlDsa44: result.allMlDsa44,
        signerSchemes: result.signers.map((s) => s.scheme),
        ...(demo ? { changedAmountRejected: true } : {}),
        broadcastSupported: result.broadcastSupported,
      },
      null,
      2,
    ),
  );
} catch {
  console.error(
    "Offline SIMD-0759 inspection failed. Run without options for a demo, or pipe raw transaction bytes to --stdin.",
  );
  process.exitCode = 1;
}
