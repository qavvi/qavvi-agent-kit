// Experimental local rehearsal. Never use a checkout recovery file here.
// The one permitted memo binds the wallet signature to a specific signed
// hardware response, not merely to the predictable terms of a transfer.
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis } from "../../../src/capsules/devnet-rpc.js";
import { paymentTrust, paymentTransport } from "../../../src/capsules/payment-trust.js";
import { decodeSignature } from "../../../src/capsules/public-transfer.js";
import { inspectSolanaTransaction, reviewSolanaTransaction } from "../../../src/capsules/solana.js";
import { reviewTransfer } from "../../../src/capsules/transfer.js";
import { fields } from "../../../src/capsules/wire.js";
import { anchorMessage, decodeAnchor } from "./wire.mjs";

const version = "qavvi-local-payment-anchor-v1";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invalid = "The signed memo, hardware response and transfer must match.";

function terms(message) {
  const bounds = {
    sender: bs58.encode(message.subarray(5, 37)),
    recipient: bs58.encode(message.subarray(37, 69)),
    genesisHash: mainnetGenesis,
    maxLamports: String(Number.MAX_SAFE_INTEGER - 5000),
  };
  const transfer = reviewTransfer(message, bounds);
  return {
    message,
    policy: { ...bounds, maxLamports: transfer.lamports },
    challenge: hash([version, "local-intent", Buffer.from(message).toString("base64")]),
  };
}

// Binding signature covers receipt signature and commitment. Include the
// signature itself to prevent constructing the memo from unsigned intent.
function digestOf({ capsule, publicSalt }) {
  return hash([version, "signed-binding", capsule.evidence.receipt.signature,
    capsule.binding.signature, capsule.binding.commitment, publicSalt]);
}

async function inspect(input, proof, trust) {
  if (
    proof.version !== version ||
    proof.capsule?.evidence?.manifest?.model !== "qavvi/solana-tdx-wallet-v1"
  ) throw Error(invalid);
  const result = await inspectSolanaTransaction({
    ...input,
    ...trust,
    opening: proof.publicSalt,
    capsule: proof.capsule,
  });
  if (!result.hardwareVerified) throw Error(invalid);
  return digestOf(proof);
}

export async function prepareAnchor(message) {
  if (!(message instanceof Uint8Array) || message.length !== 152) throw Error(invalid);
  const plain = new Uint8Array(message);
  // Validate the supported account layout before requesting any hardware work.
  anchorMessage(plain, "0".repeat(64));
  const input = terms(plain);
  const trust = paymentTrust();
  const { capsule, opening: publicSalt } = await reviewSolanaTransaction({
    ...input, ...trust, transport: paymentTransport(), walletPolicy: true,
  });
  const proof = { version, capsule, publicSalt };
  const digest = await inspect(input, proof, trust);
  return { anchoredMessage: anchorMessage(plain, digest), proof };
}

// No signing, simulation, RPC or payment authorization. Only the local VM
// harness checks execution. A valid packet can still be old or never sent.
export async function verifyAnchor(signedWire, proof) {
  if (!(signedWire instanceof Uint8Array) || signedWire.length !== 332)
    throw Error(invalid);
  const wire = new Uint8Array(signedWire);
  if (wire[0] !== 1) throw Error(invalid);
  const anchored = wire.subarray(65);
  const { message, digest } = decodeAnchor(anchored);
  const signature = decodeSignature(bs58.encode(wire.subarray(1, 65)));
  if (!ed25519.verify(signature, anchored, message.subarray(5, 37), { zip215: false }))
    throw Error(invalid);
  const saved = structuredClone(fields(proof, ["version", "publicSalt", "capsule"]));
  if (digest !== await inspect(terms(message), saved, paymentTrust()))
    throw Error(invalid);
  return Object.freeze({
    scope: version,
    digest,
    hardwareVerified: true,
    walletSignatureVerified: true,
    settlementVerified: false,
    authorizesSigning: false,
  });
}
