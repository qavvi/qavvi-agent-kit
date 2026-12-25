import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";

// Only trust and transport are replaced. The encrypted exchange, Capsule
// signatures, transfer decoding, wallet signature and RPC parsing are real.
// HMAC stands in for a hardware quote. No transaction leaves the process.
const subject = new URL(
  "../src/capsules/public-payment.js?mock",
  import.meta.url,
);
const source =
  "data:text/javascript," +
  encodeURIComponent(`
    export const fixture = {};
    export function paymentTrust() { return fixture.trust(); }
    export function paymentTransport() { return fixture.transport(); }
  `);
const { fixture } = await import(source);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "./payment-trust.js" && context.parentURL === subject.href)
      return { shortCircuit: true, url: source };
    return next(id, context);
  },
});
const {
  inspectPublicPayment,
  createPublicPaymentAudit,
  verifyPublicPaymentAudit,
} = await import(subject).finally(() => hooks.deregister());

const hash = () => bs58.encode(randomBytes(32));
const reads = [
  "getGenesisHash",
  "getTransaction",
  "getSignatureStatuses",
  "getBlock",
];

async function setup(t) {
  const seed = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(seed));
  const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
  const message = createTransferMessage({
    sender,
    recipient,
    lamports: "1234",
    recentBlockhash: hash(),
    format: "v0",
  });
  const sig = ed25519.sign(message, seed);
  const signature = bs58.encode(sig);
  const other = bs58.encode(ed25519.sign(Uint8Array.of(123), seed));
  seed.fill(0);
  const wire = Buffer.concat([Buffer.of(1), sig, message]);
  const slot = 20123;
  const record = {
    version: 0,
    slot,
    transaction: [wire.toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 5000,
      preBalances: [3000000, 1000000, 1],
      postBalances: [2993766, 1001234, 1],
    },
  };
  const status = {
    slot,
    confirmations: null,
    confirmationStatus: "finalized",
    err: null,
  };
  const block = { blockhash: hash(), signatures: [other, signature] };
  const results = {
    getGenesisHash: mainnetGenesis,
    getTransaction: record,
    getSignatureStatuses: { context: { slot }, value: [status] },
    getBlock: block,
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { method, params, id } = JSON.parse(init.body);
    calls.push(method);
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.ok(Object.hasOwn(results, method));
    if (method === "getTransaction") assert.equal(params[0], signature);
    if (method === "getSignatureStatuses")
      assert.deepEqual(params[0], [signature]);
    if (method === "getBlock") assert.equal(params[0], slot);
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  });

  const key = randomBytes(32);
  const attest = (bytes) => createHmac("sha256", key).update(bytes).digest();
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest,
  });
  t.after(() => {
    worker.close();
    key.fill(0);
  });
  fixture.trust = () => ({
    workerPin: worker.fingerprint,
    verifyHardware: ({ quote, reportData }) => attest(reportData).equals(quote),
  });
  fixture.transport = () => {
    calls.push("review");
    return worker;
  };
  return {
    signature,
    privateReview: () =>
      reviewSolanaTransaction({
        message,
        policy: {
          sender,
          recipient,
          maxLamports: "1234",
          genesisHash: mainnetGenesis,
        },
        challenge: randomBytes(32).toString("hex"),
        walletPolicy: true,
        transport: worker,
        ...fixture.trust(),
      }),
    other,
    record,
    status,
    block,
    calls,
    verify: (audit) =>
      verifyPublicPaymentAudit({ expectedSignature: signature, audit }),
  };
}

test("public inspection, audit and replay keep their claims separate", async (t) => {
  const { signature, record, block, calls, verify } = await setup(t);
  const inspected = await inspectPublicPayment({ signature });
  assert.equal(inspected.scope, "public-transfer");
  assert.equal(inspected.hardwareVerified, false);
  const message = Buffer.from(record.transaction[0], "base64").subarray(65);
  assert.equal(
    inspected.messageSha256,
    createHash("sha256").update(message).digest("hex"),
  );
  assert.equal(inspected.signature, signature);
  assert.equal(inspected.slot, record.slot);
  assert.equal(inspected.lamports, "1234");
  assert.equal(inspected.blockhash, block.blockhash);
  assert.equal(inspected.transactionIndex, 1);
  assert.deepEqual(calls.splice(0), reads);

  const audit = JSON.parse(
    JSON.stringify(await createPublicPaymentAudit({ signature })),
  );
  assert.deepEqual(calls.splice(0), [...reads, "review"]);
  assert.equal(audit.version, "qavvi-public-payment-audit-v1");
  assert.deepEqual(Object.keys(audit).sort(), [
    "blockhash",
    "capsule",
    "publicSalt",
    "signature",
    "slot",
    "transactionIndex",
    "version",
  ]);
  assert.match(audit.publicSalt, /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(JSON.stringify(audit)) < 65536);

  // A newer node may include the transaction index on replay.
  record.transactionIndex = 1;
  const checked = await verify(audit);
  assert.deepEqual(calls, reads);
  assert.equal(checked.hardwareVerified, true);
  assert.equal(checked.auditSignature, "ML-DSA-65");
  assert.equal(checked.commitment, audit.capsule.binding.commitment);
  assert.equal(checked.issuedAt, audit.capsule.evidence.receipt.issuedAt);
  for (const result of [inspected, checked]) {
    assert.equal(result.authorizesSigning, false);
    assert.equal(result.consensusVerified, false);
    assert.equal(result.preSigningReviewVerified, false);
    assert.equal(result.finalitySource, "solana-rpc");
    assert.equal(result.walletSignature, "Ed25519");
    assert.equal(result.network, "mainnet-beta");
    assert.ok(Object.isFrozen(result));
  }
  assert.equal(checked.scope, "post-settlement-audit");
  for (const field of [
    "signature",
    "slot",
    "messageSha256",
    "lamports",
    "blockhash",
    "transactionIndex",
  ])
    assert.equal(checked[field], inspected[field]);
  assert.doesNotMatch(
    JSON.stringify(checked),
    /"publicSalt"|"capsule"|"opening"|"message"/,
  );
});

test("no audit request on inconsistent status, block or balance changes", async (t) => {
  const { signature, record, status, block, calls } = await setup(t);
  status.confirmationStatus = "confirmed";
  await assert.rejects(createPublicPaymentAudit({ signature }));
  status.confirmationStatus = "finalized";
  block.signatures.pop();
  await assert.rejects(createPublicPaymentAudit({ signature }));
  block.signatures.push(signature);
  record.meta.postBalances[1]++;
  await assert.rejects(createPublicPaymentAudit({ signature }));
  assert.ok(!calls.includes("review"));
});

test("verification requires an external signature and authenticated hardware evidence", async (t) => {
  const { signature, other, calls, verify } = await setup(t);
  const audit = await createPublicPaymentAudit({ signature });
  calls.length = 0;
  await assert.rejects(
    verifyPublicPaymentAudit({ expectedSignature: other, audit }),
  );
  await assert.rejects(verify({ ...audit, signature: other }));
  await assert.rejects(verify({ ...audit, rpc: "https://invalid.example" }));
  assert.deepEqual(calls, []);

  for (const mutate of [
    (a) => (a.publicSalt = randomBytes(32).toString("hex")),
    (a) => (a.capsule.attestation.quote = randomBytes(32).toString("base64")),
    (a) => (a.capsule.binding.commitment = randomBytes(32).toString("hex")),
    (a) => a.capsule.evidence.receipt.issuedAt++,
    (a) => delete a.capsule.attestation,
  ]) {
    const altered = structuredClone(audit);
    mutate(altered);
    await assert.rejects(verify(altered));
  }
  assert.ok(!calls.includes("review"));
});

test("even matching edits to the audit and RPC cannot relocate the receipt", async (t) => {
  const { signature, block, record, status, verify } = await setup(t);
  const audit = await createPublicPaymentAudit({ signature });
  const replacement = hash();
  await assert.rejects(verify({ ...audit, blockhash: replacement }));
  block.blockhash = replacement;
  await assert.rejects(verify({ ...audit, blockhash: replacement }));
  block.blockhash = audit.blockhash;
  block.signatures.reverse();
  await assert.rejects(verify({ ...audit, transactionIndex: 0 }));
  block.signatures.reverse();
  record.slot--;
  status.slot--;
  await assert.rejects(verify({ ...audit, slot: record.slot }));
});

test("an authentic private review of the same bytes cannot stand in for a public audit", async (t) => {
  const { signature, verify, privateReview } = await setup(t);
  const { capsule, opening } = await privateReview();
  const audit = await createPublicPaymentAudit({ signature });
  await assert.rejects(verify({ ...audit, capsule, publicSalt: opening }));
});

test("audit verification captures the evidence before asynchronous reads", async (t) => {
  const { signature, verify } = await setup(t);
  const original = await createPublicPaymentAudit({ signature });
  const copy = structuredClone(original);
  const pending = verify(copy);
  copy.capsule.binding.commitment = randomBytes(32).toString("hex");
  assert.equal((await pending).hardwareVerified, true);
  const rejected = verify(copy);
  copy.capsule.binding.commitment = original.capsule.binding.commitment;
  await assert.rejects(rejected);
});

test("a second public audit of one transfer has a fresh salt and quote nonce", async (t) => {
  const { signature, verify } = await setup(t);
  const first = await createPublicPaymentAudit({ signature });
  const second = await createPublicPaymentAudit({ signature });
  assert.notEqual(first.publicSalt, second.publicSalt);
  assert.notEqual(first.capsule.attestation.nonce, second.capsule.attestation.nonce);
  assert.notEqual(first.capsule.binding.commitment, second.capsule.binding.commitment);
  assert.equal((await verify(second)).signature, (await verify(first)).signature);
  await assert.rejects(verify({ ...first, publicSalt: second.publicSalt }));
});
