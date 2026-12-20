import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
} from "../src/capsules/solana.js";
import { verifySolanaReview } from "../src/capsules/review.js";
import { reviewMainnetPayment as pinnedReview } from "../src/capsules/payment-guard.js";
import { deriveMlDsa44Address } from "../src/capsules/typed-signers.js";

// Replace only the fixed transport and trust source. The production module
// has no injection path. All message checks and signatures use the real SDK.
const subject = new URL(
  "../src/capsules/payment-guard.js?mock",
  import.meta.url,
);
const recoveryURL = new URL(
  "../src/capsules/payment-recovery.js",
  import.meta.url,
);
const mockUrl =
  "data:text/javascript," +
  encodeURIComponent(`
  export const fixture = {};
  export function paymentTrust() { return fixture.trust(); }
  export function paymentTransport() { return fixture.transport(); }
`);
const { fixture } = await import(mockUrl);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (
      id === "./payment-trust.js" &&
      [subject.href, recoveryURL.href].includes(context.parentURL)
    )
      return { shortCircuit: true, url: mockUrl };
    return next(id, context);
  },
});
const { reviewMainnetPayment } = await import(subject);
const { createPaymentRecovery, verifyPaymentRecovery, unlockPaymentRecovery } =
  await import(recoveryURL);
hooks.deregister();

const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const address = () => bs58.encode(ed25519.getPublicKey(randomBytes(32)));
const nonce = () => randomBytes(32).toString("hex");
const forbidden = () => assert.fail("Unexpected network, connect or send call");
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", forbidden);
  fixture.trust = t.mock.fn(forbidden);
  fixture.transport = t.mock.fn(forbidden);
});

function payment(
  sender = address(),
  recipient = address(),
  lamports = "4000000",
  format = "v0",
) {
  const message = createTransferMessage({
    sender,
    recipient,
    lamports,
    format,
    recentBlockhash: bs58.encode(randomBytes(32)),
  });
  return { sender, recipient, lamports, message, challenge: nonce() };
}

async function setup(t) {
  const seed = randomBytes(32);
  const key = randomBytes(32);
  const publicKey = ed25519.getPublicKey(seed);
  const input = payment(bs58.encode(publicKey));
  const expected = structuredClone(input);
  const state = {
    input,
    expected,
    fee: 5000,
    valid: true,
    used: new Set(),
    history: [],
    signed: 0,
    simulated: 0,
    edit: () => {},
  };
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
  const verifyHardware = ({ quote, reportData }) =>
    state.valid && attest(reportData).equals(quote);
  fixture.trust = () => ({ workerPin: worker.fingerprint, verifyHardware });
  fixture.transport = () => worker;
  const chains = ["solana:mainnet"];
  const feature = "solana:signTransaction";
  const account = {
    publicKey,
    address: expected.sender,
    chains,
    features: [feature],
  };
  const wallet = {
    accounts: [account],
    chains,
    version: "1.0.0",
    features: {
      "standard:connect": { connect: forbidden },
      "solana:signAndSendTransaction": { signAndSendTransaction: forbidden },
      [feature]: {
        version: "1.0.0",
        supportedTransactionVersions: [0],
        signTransaction({ transaction, chain, account: selected }) {
          state.history.push("sign");
          state.signed++;
          assert.equal(chain, "solana:mainnet");
          assert.equal(selected, account);
          assert.deepEqual(transaction.slice(65), expected.message);
          const signedTransaction = transaction.slice();
          signedTransaction.set(ed25519.sign(expected.message, seed), 1);
          state.edit(signedTransaction);
          return [{ signedTransaction }];
        },
      },
    },
  };
  const bank = (value) => ({ context: { slot: 153 }, value });
  state.options = {
    wallet,
    account,
    connection: {
      getGenesisHash: () => mainnet,
      isBlockhashValid: () => bank(true),
      sendRawTransaction: forbidden,
    },
    confirm(review) {
      state.history.push("confirm");
      assert.equal(review.hardwareVerified, true);
      assert.equal(review.transfer.lamports, expected.lamports);
      assert.equal(review.preflight.simulated, true);
      assert.equal(review.preflight.feeLamports, String(state.fee));
      return true;
    },
    consume(challenge, expiry) {
      state.history.push("consume");
      if (
        challenge !== expected.challenge ||
        expiry <= Date.now() ||
        state.used.has(challenge)
      )
        return false;
      state.used.add(challenge);
      return true;
    },
    preflight: {
      maxFeeLamports: "5000",
      allowDisclosure(review, details) {
        state.history.push("disclosure");
        assert.equal(review.hardwareVerified, true);
        assert.deepEqual(details, { maxFeeLamports: "5000", simulate: true });
        return true;
      },
      rpc(method, params) {
        state.history.push(method);
        if (method === "getGenesisHash") return mainnet;
        if (method === "isBlockhashValid") return bank(true);
        if (method === "getFeeForMessage") {
          assert.equal(
            params[0],
            Buffer.from(expected.message).toString("base64"),
          );
          return bank(state.fee);
        }
        assert.equal(method, "simulateTransaction");
        const bytes = Buffer.from(params[0], "base64");
        assert.equal(bytes[0], 1);
        assert.ok(!bytes.subarray(1, 65).some(Boolean));
        assert.deepEqual(new Uint8Array(bytes.subarray(65)), expected.message);
        assert.equal(params[1].replaceRecentBlockhash, false);
        assert.equal(params[1].sigVerify, false);
        state.simulated++;
        return bank({
          fee: state.fee,
          err: state.failure === state.simulated ? "failed" : null,
        });
      },
    },
  };
  return state;
}

test("rejects untrusted options, non-wallet keys, legacy messages and imprecise or mismatched terms locally", async () => {
  const input = payment();
  const other = address();
  const edge = deriveMlDsa44Address(new Uint8Array(1312).fill(1)).address;
  const pointOfOrderOne = bs58.encode(Uint8Array.of(1, ...new Uint8Array(31)));
  for (const patch of [
    { sender: other },
    { recipient: other },
    { recipient: input.sender },
    { message: input.message.slice(1) },
    { message: Buffer.alloc(217) },
    payment(edge),
    payment(undefined, edge),
    payment(pointOfOrderOne),
    payment(undefined, undefined, "4000000", "legacy"),
    { verifyHardware: () => true },
    { transport: {} },
    { workerPin: nonce() },
    { genesisHash: mainnet },
    ...[
      0,
      4000000n,
      "0",
      "-1",
      "4e6",
      "04000000",
      "3999999",
      "4000001",
      "18446744073709551616",
    ].map((lamports) => ({ lamports })),
    ...[null, "", "a".repeat(63), "A".repeat(64), nonce() + "0"].map(
      (challenge) => ({ challenge }),
    ),
  ])
    await assert.rejects(reviewMainnetPayment({ ...input, ...patch }));
  // Version, permissions, program address, instruction count, final lookup count.
  for (const offset of [0, 2, 69, 133, 151]) {
    const message = input.message.slice();
    message[offset] ^= 1;
    await assert.rejects(reviewMainnetPayment({ ...input, message }));
  }
  const accessor = {
    ...input,
    get challenge() {
      return nonce();
    },
  };
  await assert.rejects(reviewMainnetPayment(accessor));
  assert.equal(fixture.trust.mock.callCount(), 0);
  assert.equal(fixture.transport.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("pinned transport asks for a quote without payment details and never falls back", async () => {
  const input = payment();
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 503 }),
  );
  await assert.rejects(pinnedReview(input), /worker request failed/);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://qavvi.xyz/api/solana/v1/tdx/attest");
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "omit");
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ["nonce"]);
  assert.match(body.nonce, /^[0-9a-f]{64}$/);
  assert.notEqual(body.nonce, input.challenge);
});

test("exact review survives input mutation, signs once, and verifies the signed wire without submitting", async (t) => {
  const s = await setup(t);
  const pending = reviewMainnetPayment(s.input);
  s.input.message.fill(0);
  s.input.challenge = nonce();
  s.input.recipient = address();
  const guard = await pending;
  assert.deepEqual(Object.keys(guard).sort(), [
    "expiresAt",
    "review",
    "sign",
    "transfer",
    "workerPin",
  ]);
  assert.ok(Object.isFrozen(guard) && Object.isFrozen(guard.transfer));
  assert.throws(() => {
    guard.review.capsule.evidence.receipt.expiresAt = Infinity;
  }, TypeError);
  assert.throws(() => {
    guard.review.policy.recipient = address();
  }, TypeError);
  assert.equal(guard.review.policy.genesisHash, mainnet);
  assert.equal(guard.review.challenge, s.expected.challenge);
  assert.equal(guard.transfer.recipient, s.expected.recipient);
  assert.equal(guard.workerPin, fixture.trust().workerPin);
  assert.equal(
    guard.expiresAt,
    guard.review.capsule.evidence.receipt.expiresAt,
  );
  assert.deepEqual(s.history, []);
  const signing = guard.sign(s.options);
  s.options.confirm = forbidden;
  s.options.preflight.rpc = forbidden;
  s.options.connection.getGenesisHash = forbidden;
  await assert.rejects(guard.sign(s.options), /fresh payment review/);
  const signed = await signing;
  const check = [
    "getGenesisHash",
    "isBlockhashValid",
    "getFeeForMessage",
    "simulateTransaction",
  ];
  assert.deepEqual(s.history, [
    "disclosure",
    ...check,
    "confirm",
    "consume",
    ...check,
    "sign",
  ]);
  const result = await verifySolanaReview({
    ...fixture.trust(),
    review: JSON.parse(JSON.stringify(guard.review)),
    candidate: signed,
    format: "transaction",
  });
  assert.ok(result.matches && result.verified.hardwareVerified);
  assert.equal(result.signature, "verified");
  await assert.rejects(guard.sign(s.options), /fresh payment review/);
  assert.equal(s.signed, 1);
});

test("refuses failed hardware evidence without fallback", async (t) => {
  const s = await setup(t);
  s.valid = false;
  await assert.rejects(reviewMainnetPayment(s.input), /attestation/);
  assert.deepEqual(s.history, []);
});

for (const [reason, change] of [
  [
    "expired review",
    (s, g, t) => t.mock.method(Date, "now", () => g.expiresAt),
  ],
  ["lost hardware trust", (s) => (s.valid = false)],
  ["unexpected signer field", (s) => (s.options.signTransaction = forbidden)],
  ["unexpected message override", (s) => (s.options.message = s.input.message)],
  ["missing preflight", (s) => delete s.options.preflight],
  ["disabled simulation", (s) => (s.options.preflight.simulate = false)],
  ["missing fee cap", (s) => delete s.options.preflight.maxFeeLamports],
  ["missing disclosure", (s) => delete s.options.preflight.allowDisclosure],
  [
    "denied disclosure",
    (s) => (s.options.preflight.allowDisclosure = () => false),
  ],
  [
    "wrong cluster",
    (s) => (s.options.connection.getGenesisHash = () => "devnet"),
  ],
  ["fee above cap", (s) => (s.fee = 5001)],
  ["failed second simulation", (s) => (s.failure = 2)],
  ["declined confirmation", (s) => (s.options.confirm = () => false)],
  ["missing challenge claimant", (s) => delete s.options.consume],
  ["already consumed challenge", (s) => s.used.add(s.expected.challenge)],
  [
    "account change during claim",
    (s) =>
      (s.options.consume = () => {
        s.options.wallet.accounts = [];
        return true;
      }),
  ],
]) {
  test("no signature on " + reason, async (t) => {
    const s = await setup(t);
    const guard = await reviewMainnetPayment(s.input);
    change(s, guard, t);
    await assert.rejects(guard.sign(s.options));
    await assert.rejects(guard.sign(s.options), /fresh payment review/);
    assert.equal(s.signed, 0);
    if (reason === "denied disclosure") assert.deepEqual(s.history, []);
  });
}

test("another review of the same challenge still needs a fresh claim", async (t) => {
  const s = await setup(t);
  s.options.preflight.simulate = true;
  const first = await reviewMainnetPayment(s.input);
  const second = await reviewMainnetPayment(s.input);
  await first.sign(s.options);
  await assert.rejects(second.sign(s.options), /already used/);
  assert.equal(s.signed, 1);
});

test("refuses a wallet that changes the reviewed message", async (t) => {
  const s = await setup(t);
  const guard = await reviewMainnetPayment(s.input);
  s.edit = (wire) => (wire[100] ^= 1);
  await assert.rejects(
    guard.sign(s.options),
    /changed the reviewed transaction/,
  );
  assert.equal(s.signed, 1);
});

test("one encrypted payment recovers a signed Wallet Standard transfer without resubmitting it", async (t) => {
  const s = await setup(t);
  const guard = await reviewMainnetPayment(s.input);
  const signedTransaction = await guard.sign(s.options);
  const signature = bs58.encode(signedTransaction.subarray(1, 65));
  const record = {
    slot: 440,
    version: 0,
    transaction: [Buffer.from(signedTransaction).toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 5000,
      preBalances: [6000000, 0, 1],
      postBalances: [1995000, 4000000, 1],
    },
  };
  const passphrase = nonce();
  const review = structuredClone(guard.review);
  const creating = createPaymentRecovery({
    review,
    signedTransaction,
    passphrase,
  });
  signedTransaction.fill(0);
  review.message = "";
  const archive = JSON.parse(JSON.stringify(await creating));
  assert.deepEqual(Object.keys(archive).sort(), [
    "ciphertext",
    "iv",
    "salt",
    "version",
  ]);
  assert.equal(archive.version, "qavvi-encrypted-mainnet-payment-v1");
  for (const sensitive of [
    signature,
    passphrase,
    guard.review.message,
    guard.review.opening,
    s.input.sender,
  ]) {
    assert.ok(!JSON.stringify(archive).includes(sensitive));
  }
  const options = { archive, passphrase };
  const unlocked = await unlockPaymentRecovery(options);
  assert.deepEqual(unlocked, { review: guard.review, signature });
  await assert.rejects(
    unlockPaymentRecovery({ ...options, passphrase: nonce() }),
  );
  assert.equal(fetch.mock.callCount(), 0);
  const broken = archive.ciphertext.replace(/^./, (ch) =>
    ch === "A" ? "B" : "A",
  );
  for (const patch of [
    { passphrase: nonce() },
    { archive: { ...archive, ciphertext: broken } },
    { archive: { ...archive, version: "qavvi-encrypted-solana-review-v1" } },
    { archive: { ...archive, signature } },
    { workerPin: guard.workerPin },
    { fetch: forbidden },
    { verifyHardware: () => true },
  ])
    await assert.rejects(verifyPaymentRecovery({ ...options, ...patch }));
  s.valid = false;
  await assert.rejects(verifyPaymentRecovery(options));
  s.valid = true;
  assert.equal(fetch.mock.callCount(), 0);
  let finalized = null;
  fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    const { id, method, params } = JSON.parse(init.body);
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
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: method === "getGenesisHash" ? mainnet : finalized,
    });
  });
  await assert.rejects(verifyPaymentRecovery(options), {
    code: "QAVVI_NOT_FINALIZED",
  });
  finalized = record;
  const summary = await verifyPaymentRecovery(options);
  assert.deepEqual(summary, {
    verified: true,
    scope: "mainnet-payment",
    kind: "sol-transfer",
    slot: 440,
    feeLamports: 5000,
    hardwareVerified: true,
    authorizesSigning: false,
  });
  record.meta.postBalances[1]--;
  await assert.rejects(verifyPaymentRecovery(options), /Balance/);
  assert.equal(s.signed, 1);
  assert.equal(fetch.mock.callCount(), 6);
});

test("recovery refuses forged signatures, different messages, unsupported trust and invalid evidence", async (t) => {
  const s = await setup(t);
  const guard = await reviewMainnetPayment(s.input);
  const signedTransaction = await guard.sign(s.options);
  const options = {
    review: guard.review,
    signedTransaction,
    passphrase: nonce(),
  };
  for (const offset of [0, 1, 65, 200]) {
    const changed = signedTransaction.slice();
    changed[offset] ^= 1;
    await assert.rejects(
      createPaymentRecovery({ ...options, signedTransaction: changed }),
    );
  }
  for (const patch of [
    { passphrase: "too short" },
    { review: { ...guard.review, opening: nonce() } },
    { signedTransaction: signedTransaction.subarray(65) },
    { verifyHardware: () => true },
  ])
    await assert.rejects(createPaymentRecovery({ ...options, ...patch }));
  const release = await import("../src/capsules/payment-recovery.js?release");
  await assert.rejects(release.createPaymentRecovery(options));
  assert.equal(fetch.mock.callCount(), 0);
});

test("isolated LiteSVM rehearsal executes the recovered payment without Solana network access", async (t) => {
  const load = createRequire(import.meta.url);
  try {
    load.resolve("litesvm");
    load.resolve("@solana/kit");
  } catch {
    return t.skip("Install the optional LiteSVM and Solana Kit packages.");
  }
  const { rehearsePayment } = await import("../cli/payment-rehearsal.mjs");
  const s = await setup(t);
  const result = await rehearsePayment(reviewMainnetPayment);
  assert.equal(result.scope, "local-payment-rehearsal");
  assert.equal(result.execution, "LiteSVM");
  assert.equal(result.recoveredSignatureMatches, true);
  assert.equal(result.balanceChangesVerified, true);
  assert.equal(result.submittedToNetwork, false);
  assert.equal(result.mainnetSettlementVerified, false);
  s.valid = false;
  await assert.rejects(rehearsePayment(reviewMainnetPayment));
  assert.equal(fetch.mock.callCount(), 0);
});
