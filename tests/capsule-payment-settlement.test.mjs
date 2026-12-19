import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";

// Use the actual Capsule and settlement verifiers. Substitute only a local
// worker pin and hardware evidence double, without adding a trust override
// to the SDK. All Solana reads below use an in-memory JSON-RPC responder.
const subject = new URL(
  "../src/capsules/payment-settlement.js",
  import.meta.url,
);
const trustURL =
  "data:text/javascript," +
  encodeURIComponent(
    "let trust; export function set(value){ trust = value } export function paymentTrust(){return trust}",
  );
const trust = await import(trustURL);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "./payment-trust.js" && context.parentURL === subject.href)
      return { shortCircuit: true, url: trustURL };
    return next(name, context);
  },
});
const { verifyMainnetPayment, claimMainnetPayment } = await import(subject);
hooks.deregister();
const { checkoutStore } =
  await import("../examples/solana/payment-checkout.mjs");

const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const freshChallenge = () => randomBytes(32).toString("hex");
const newWallet = () => bs58.encode(ed25519.getPublicKey(randomBytes(32)));

async function fixture(
  t,
  { hardware = true, maxLamports = "1000000", checkout } = {},
) {
  const signer = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(signer));
  const recipient = newWallet();
  const policy = { sender, recipient, maxLamports, genesisHash };
  const lamports = "1000000";
  const recentBlockhash = bs58.encode(randomBytes(32));
  let issued;
  if (checkout) {
    const mock = t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(url, "https://api.mainnet.solana.com");
      const { id, method, params } = JSON.parse(init.body);
      if (method !== "getGenesisHash") {
        assert.equal(method, "getLatestBlockhash");
        assert.deepEqual(params, [{ commitment: "confirmed" }]);
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result:
          method === "getGenesisHash"
            ? genesisHash
            : {
                context: { slot: 399999999 },
                value: { blockhash: recentBlockhash },
              },
      });
    });
    const terms = { sender, recipient, lamports };
    issued = await checkout.issue("abc", terms);
    // Same payer and amount with the same blockhash produce identical bytes.
    await assert.rejects(checkout.issue("def", terms), /UNIQUE/);
    mock.mock.restore();
  }
  const message = createTransferMessage({
    ...policy,
    format: "v0",
    recentBlockhash,
    lamports,
  });
  if (issued) assert.deepEqual(issued.payment.message, message);
  const sig = ed25519.sign(message, signer);
  signer.fill(0);
  const signature = bs58.encode(sig);
  const wire = Buffer.concat([Buffer.of(1), sig, message]);
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({
    seed,
    policy,
    attest: hardware ? (data) => data : undefined,
  });
  seed.fill(0);
  const challenge = issued?.payment.challenge ?? freshChallenge();
  const verifyHardware = ({ quote, reportData }) =>
    Buffer.from(quote).equals(reportData);
  const pin = { workerPin: worker.fingerprint, verifyHardware };
  const input = {
    policy,
    message,
    challenge,
    workerPin: pin.workerPin,
    verifyHardware: hardware ? verifyHardware : undefined,
  };
  let review;
  try {
    const proof = await reviewSolanaTransaction({
      ...input,
      transport: worker,
    });
    review = await createSolanaReview({ ...input, ...proof });
  } finally {
    worker.close();
  }
  trust.set(pin);
  t.after(() => trust.set(undefined));
  const options = {
    expectedMessage: message,
    expectedChallenge: challenge,
    expectedSignature: signature,
    sender,
    recipient,
    lamports,
    maxFeeLamports: "5000",
    review: structuredClone(review),
  };
  const state = {
    genesisHash,
    record: {
      slot: 400000000,
      version: 0,
      transaction: [wire.toString("base64"), "base64"],
      meta: {
        err: null,
        fee: 5000,
        preBalances: [3000000, 0, 1],
        postBalances: [1995000, 1000000, 1],
      },
    },
  };
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.redirect, "error");
    const { id, jsonrpc, method, params, ...extra } = JSON.parse(init.body);
    assert.deepEqual(extra, {});
    assert.equal(jsonrpc, "2.0");
    if (method === "getGenesisHash") assert.deepEqual(params, []);
    else {
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [
        signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ]);
    }
    reads.push(method);
    return Response.json({
      jsonrpc,
      id,
      result: method === "getGenesisHash" ? state.genesisHash : state.record,
    });
  });
  const expected = {
    network: "mainnet-beta",
    hardwareVerified: true,
    signature,
    sender,
    recipient,
    lamports,
    fee: 5000,
    kind: "sol-transfer",
    slot: state.record.slot,
  };
  return { options, expected, reads, state, pin };
}

test("verifies a finalized hardware-reviewed v0 payment against independent checkout terms", async (t) => {
  const { options, expected, reads } = await fixture(t);
  const result = await verifyMainnetPayment(options);
  assert.deepEqual(result, expected);
  assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(reads, ["getGenesisHash", "getTransaction"]);
});

test("requires every checkout field and refuses untrusted routing, hardware or policy overrides", async (t) => {
  const { options, reads, pin } = await fixture(t);
  for (const name of Object.keys(options)) {
    const partial = { ...options };
    delete partial[name];
    await assert.rejects(verifyMainnetPayment(partial));
    await assert.rejects(
      verifyMainnetPayment({ ...options, [name]: undefined }),
    );
  }
  for (const patch of [
    { workerPin: pin.workerPin },
    { verifyHardware: () => true },
    { fetch: () => {} },
    { claim: () => true },
    { expectedChallenge: "A".repeat(64) },
    { expectedChallenge: freshChallenge() },
    { expectedSignature: bs58.encode(randomBytes(64)) },
    { sender: newWallet() },
    { recipient: newWallet() },
    { sender: options.recipient },
    { recipient: bs58.encode(new Uint8Array(32).fill(255)) },
    { recipient: bs58.encode(Uint8Array.from([1, ...new Uint8Array(31)])) },
    { lamports: "1000001" },
    { lamports: "999999" },
    {
      review: {
        ...options.review,
        policy: { ...options.review.policy, genesisHash: freshChallenge() },
      },
    },
    {
      review: {
        ...options.review,
        policy: { ...options.review.policy, kind: "sol-transfer" },
      },
    },
    { review: { ...options.review, opening: freshChallenge() } },
  ])
    await assert.rejects(verifyMainnetPayment({ ...options, ...patch }));
  for (const bad of [
    0,
    1,
    "0",
    "-1",
    "01",
    " 5000",
    "1e4",
    "3.0",
    "18446744073709551616",
  ]) {
    for (const name of ["lamports", "maxFeeLamports"])
      await assert.rejects(verifyMainnetPayment({ ...options, [name]: bad }));
  }
  assert.deepEqual(reads, []);
});

test("rejects an otherwise valid earlier payment with identical terms but a different checkout message", async (t) => {
  const { options, reads } = await fixture(t);
  const { sender, recipient, lamports } = options;
  for (const format of ["v0", "legacy"]) {
    const expectedMessage = createTransferMessage({
      sender,
      recipient,
      lamports,
      format,
      recentBlockhash: bs58.encode(randomBytes(32)),
    });
    await assert.rejects(verifyMainnetPayment({ ...options, expectedMessage }));
  }
  const hidden = options.expectedMessage.slice();
  hidden[133] = 2;
  await assert.rejects(
    verifyMainnetPayment({ ...options, expectedMessage: hidden }),
  );
  assert.deepEqual(reads, []);
});

test("rejects even an authenticated review with a broader spending policy", async (t) => {
  const { options, reads } = await fixture(t, { maxLamports: "1000001" });
  await assert.rejects(verifyMainnetPayment(options), /checkout/);
  assert.deepEqual(reads, []);
});

test("the release verifier refuses a valid review from an independently generated worker", async (t) => {
  const { options, reads } = await fixture(t);
  const production = await import(subject.href + "?release");
  await assert.rejects(production.verifyMainnetPayment(options));
  assert.deepEqual(reads, []);
});

test("a software-only review cannot reach settlement", async (t) => {
  const { options, reads } = await fixture(t, { hardware: false });
  await assert.rejects(verifyMainnetPayment(options));
  assert.deepEqual(reads, []);
});

test("failed hardware, wrong network, pending, excessive fee and inconsistent execution never call claim", async (t) => {
  const { options, reads, state, pin } = await fixture(t);
  const claim = t.mock.fn(() => true);
  const attempt = (patch) =>
    claimMainnetPayment({ ...options, claim, ...patch });
  await assert.rejects(attempt({ claim: undefined }));
  trust.set({ ...pin, workerPin: freshChallenge() });
  await assert.rejects(attempt());
  trust.set({ ...pin, verifyHardware: () => false });
  await assert.rejects(attempt());
  assert.deepEqual(reads, []);
  trust.set(pin);
  state.genesisHash = "wrong";
  await assert.rejects(attempt(), /network/);
  assert.deepEqual(reads, ["getGenesisHash"]);
  state.genesisHash = genesisHash;
  const { record } = state;
  state.record = null;
  await assert.rejects(attempt(), { code: "QAVVI_NOT_FINALIZED" });
  state.record = record;
  await assert.rejects(attempt({ maxFeeLamports: "4999" }), /fee/);
  record.meta.postBalances[1]--;
  await assert.rejects(attempt(), /Balance/);
  assert.equal(claim.mock.callCount(), 0);
});

test("claim snapshots client inputs, invokes the original callback once and discloses only frozen payment facts", async (t) => {
  const { options, expected } = await fixture(t);
  const challenge = options.expectedChallenge;
  const claim = t.mock.fn(async (payment) => {
    assert.ok(Object.isFrozen(payment));
    assert.deepEqual(payment, { ...expected, challenge });
    return true;
  });
  options.claim = claim;
  const checking = claimMainnetPayment(options);
  options.expectedMessage.fill(0);
  options.expectedChallenge = freshChallenge();
  options.expectedSignature = "";
  options.review.policy.maxLamports = "1";
  options.review.capsule = {};
  options.claim = () => assert.fail("callback changed");
  assert.deepEqual(await checking, expected);
  assert.equal(claim.mock.callCount(), 1);
});

test("only an explicit successful atomic claim can complete, without automatic retries", async (t) => {
  const { options } = await fixture(t);
  const claimOnce = t.mock.fn(async ({ signature, challenge }) => {
    if (used.has(signature) || used.has(challenge)) return false;
    used.add(signature);
    used.add(challenge);
    return true;
  });
  const used = new Set();
  const submit = () => claimMainnetPayment({ ...options, claim: claimOnce });
  const outcomes = await Promise.allSettled([submit(), submit()]);
  assert.equal(outcomes.filter((v) => v.status === "fulfilled").length, 1);
  assert.equal(claimOnce.mock.callCount(), 2);
  for (const outcome of [
    false,
    1,
    "true",
    null,
    undefined,
    new Error("claim timeout"),
  ]) {
    const claim = t.mock.fn(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    await assert.rejects(claimMainnetPayment({ ...options, claim }));
    assert.equal(claim.mock.callCount(), 1);
  }
});

test("SQLite checkout credits a finalized payment once across connections and restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-checkout-"));
  const dbPath = join(dir, "checkout.sqlite");
  const connections = [];
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function connect() {
    const db = new DatabaseSync(dbPath);
    connections.push(db);
    return checkoutStore(db);
  }
  const first = connect(),
    second = connect();
  const { options, expected, state } = await fixture(t, { checkout: first });
  const {
    review,
    expectedSignature: signature,
    expectedChallenge: challenge,
  } = options;
  const submission = { review, signature };
  await assert.rejects(first.settle("abc", submission), /pending/);
  const expiry = Date.now() + 10000;
  assert.equal(first.consume("abc", challenge, Date.now() - 1), false);
  assert.equal(first.consume("def", challenge, expiry), false);
  assert.equal(first.consume("abc", freshChallenge(), expiry), false);
  assert.equal(first.consume("abc", challenge, expiry), true);
  assert.equal(second.consume("abc", challenge, expiry), false);
  await assert.rejects(
    first.settle("abc", {
      ...submission,
      review: { ...review, challenge: freshChallenge() },
    }),
    /checkout/,
  );
  for (const slot of [399999999, 400000300]) {
    state.record.slot = slot;
    await assert.rejects(first.settle("abc", submission), /claim/);
    assert.equal(first.status("abc").signature, null);
  }
  state.record.slot = expected.slot;
  const results = await Promise.allSettled([
    first.settle("abc", submission),
    second.settle("abc", submission),
  ]);
  assert.deepEqual(
    results.filter((r) => r.status === "fulfilled").map((r) => r.value),
    [expected],
  );
  assert.match(
    results.find((r) => r.status === "rejected").reason.message,
    /claim/,
  );
  while (connections.length) connections.pop().close();
  const restarted = connect();
  assert.deepEqual(
    { ...restarted.status("abc") },
    { signature, settled_slot: expected.slot },
  );
  await assert.rejects(restarted.settle("abc", submission), /pending/);
});

test("SQLite checkout rejects a settlement that expires mid-verification", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const checkout = checkoutStore(db);
  const { options } = await fixture(t, { checkout });
  const {
    review,
    expectedSignature: signature,
    expectedChallenge: challenge,
  } = options;
  assert.equal(checkout.consume("abc", challenge, Date.now() + 5000), true);
  const pending = checkout.settle("abc", { signature, review });
  db.exec("UPDATE qavvi_orders SET settle_by = 1");
  await assert.rejects(pending, /claim/);
  assert.equal(checkout.status("abc").signature, null);
});
