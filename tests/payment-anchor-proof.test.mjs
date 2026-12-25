import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  anchorMessage,
  decodeAnchor,
} from "../examples/solana/payment-anchor/wire.mjs";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";

// Mock only transport and the hardware root. Receipt, binding and wallet
// signatures, encrypted exchange and the strict wire codec run unchanged.
const subject = new URL(
  "../examples/solana/payment-anchor/proof.mjs?mock",
  import.meta.url,
);
const source =
  "data:text/javascript," +
  encodeURIComponent(`
    export const fixture = {};
    export function paymentTrust() { return fixture.trust; }
    export function paymentTransport() { return fixture.worker; }
  `);
const { fixture } = await import(source);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (
      context.parentURL === subject.href &&
      id === "../../../src/capsules/payment-trust.js"
    )
      return { shortCircuit: true, url: source };
    return next(id, context);
  },
});
const { prepareAnchor, verifyAnchor } = await import(subject).finally(() =>
  hooks.deregister(),
);

const version = "qavvi-local-payment-anchor-v1";
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function bindingDigest({ capsule, publicSalt }) {
  return hash([
    version,
    "signed-binding",
    capsule.evidence.receipt.signature,
    capsule.binding.signature,
    capsule.binding.commitment,
    publicSalt,
  ]);
}

async function setup(t) {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network I/O"));
  const seed = randomBytes(32);
  const key = randomBytes(32);
  const attest = (bytes) => createHmac("sha256", key).update(bytes).digest();
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest,
  });
  t.after(() => {
    worker.close();
    seed.fill(0);
    key.fill(0);
  });
  fixture.worker = worker;
  fixture.trust = {
    workerPin: worker.fingerprint,
    verifyHardware: ({ quote, reportData }) => attest(reportData).equals(quote),
  };
  const terms = {
    sender: bs58.encode(ed25519.getPublicKey(seed)),
    recipient: bs58.encode(ed25519.Point.BASE.toBytes()),
    lamports: "1000000",
    recentBlockhash: bs58.encode(randomBytes(32)),
    format: "v0",
  };
  const message = createTransferMessage(terms);
  const { anchoredMessage, proof } = await prepareAnchor(message);
  const sign = (bytes) => Uint8Array.of(1, ...ed25519.sign(bytes, seed), ...bytes);
  return { terms, message, anchoredMessage, proof, sign, signed: sign(anchoredMessage) };
}

test("a wallet signs a specific hardware response without proving settlement", async (t) => {
  const { anchoredMessage, proof, signed, message } = await setup(t);
  const digest = bindingDigest(proof);
  assert.deepEqual(decodeAnchor(anchoredMessage), { digest, message });
  const result = await verifyAnchor(signed, JSON.parse(JSON.stringify(proof)));
  assert.deepEqual(result, {
    scope: version,
    digest,
    hardwareVerified: true,
    walletSignatureVerified: true,
    settlementVerified: false,
    authorizesSigning: false,
  });
  assert.ok(Object.isFrozen(result));
  const wrongSigner = ed25519.sign(anchoredMessage, randomBytes(32));
  await assert.rejects(
    verifyAnchor(Uint8Array.of(1, ...wrongSigner, ...anchoredMessage), proof),
  );
  fixture.trust.verifyHardware = () => false;
  await assert.rejects(verifyAnchor(signed, proof));
});

test("a valid new wallet signature cannot legitimize a different receipt digest", async (t) => {
  const { message, signed, proof, sign } = await setup(t);
  const digest = bindingDigest(proof);
  const changed = (digest[0] === "0" ? "1" : "0") + digest.slice(1);
  const edited = anchorMessage(message, changed);
  await assert.rejects(verifyAnchor(Uint8Array.of(...signed.subarray(0, 65), ...edited), proof));
  await assert.rejects(verifyAnchor(sign(edited), proof));
});

test("two valid receipts for identical payment terms are not interchangeable", async (t) => {
  const { message, signed, proof, sign } = await setup(t);
  const second = await prepareAnchor(message);
  const otherWire = sign(second.anchoredMessage);
  assert.notEqual(bindingDigest(second.proof), bindingDigest(proof));
  await verifyAnchor(otherWire, second.proof);
  await assert.rejects(verifyAnchor(otherWire, proof));
  await assert.rejects(verifyAnchor(signed, second.proof));
  const splice = structuredClone(proof);
  splice.capsule.evidence.receipt = second.proof.capsule.evidence.receipt;
  await assert.rejects(
    verifyAnchor(sign(anchorMessage(message, bindingDigest(splice))), splice),
  );
});

test("re-signing changed terms with the original memo fails the hardware binding", async (t) => {
  const { terms, proof, sign } = await setup(t);
  const digest = bindingDigest(proof);
  for (const edit of [
    { recipient: bs58.encode(ed25519.Point.BASE.multiply(2n).toBytes()) },
    { lamports: "1000001" },
    { recentBlockhash: bs58.encode(randomBytes(32)) },
  ]) {
    const message = createTransferMessage({ ...terms, ...edit });
    await assert.rejects(verifyAnchor(sign(anchorMessage(message, digest)), proof));
  }
});

test("reject a relabeled proof and a real review from a different challenge domain", async (t) => {
  const { terms, message, proof, signed, sign } = await setup(t);
  await assert.rejects(
    verifyAnchor(signed, { ...proof, version: "qavvi-public-payment-audit-v1" }),
  );
  const { capsule, opening } = await reviewSolanaTransaction({
    message,
    policy: {
      sender: terms.sender,
      recipient: terms.recipient,
      maxLamports: terms.lamports,
      genesisHash: mainnetGenesis,
    },
    challenge: hash([version, "other-intent", Buffer.from(message).toString("base64")]),
    walletPolicy: true,
    transport: fixture.worker,
    ...fixture.trust,
  });
  const other = { version, capsule, publicSalt: opening };
  const wire = sign(anchorMessage(message, bindingDigest(other)));
  await assert.rejects(verifyAnchor(wire, other));
});
