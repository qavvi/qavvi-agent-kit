import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import {
  createSolanaReview,
  verifySolanaReview,
} from "qavvi-agent-kit/solana/review";

const policy = {
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  maxLamports: "500000000",
};
const build = (lamports = "150000000") =>
  createTransferMessage({
    ...policy,
    lamports,
    format: "v0",
    recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
  });

async function setup(hardware = false) {
  const seed = randomBytes(32);
  // Protocol double only. Real DCAP verification is tested separately.
  const transport = await createSolanaWorker({
    policy,
    seed,
    attest: hardware ? (data) => data : undefined,
  });
  seed.fill(0);
  try {
    const options = {
      policy,
      message: build(),
      challenge: randomBytes(32).toString("hex"),
      workerPin: transport.fingerprint,
      verifyHardware: hardware
        ? ({ quote, reportData }) => Buffer.from(quote).equals(reportData)
        : undefined,
    };
    const disclosure = await reviewSolanaTransaction({ ...options, transport });
    const context = { ...options, ...disclosure };
    const review = await createSolanaReview({
      ...context,
      internalSecret: "must stay out",
    });
    const json = JSON.stringify(review);
    assert.ok(!json.includes("must stay out"));
    assert.deepEqual(Object.keys(review).sort(), [
      "capsule",
      "challenge",
      "message",
      "opening",
      "policy",
      "version",
    ]);
    return {
      context,
      input: {
        workerPin: options.workerPin,
        review: JSON.parse(json),
        candidate: build(),
        verifyHardware: options.verifyHardware,
      },
    };
  } finally {
    transport.close();
  }
}

test("a private review authenticates the disclosed message and explains a changed amount", async () => {
  const { input } = await setup();
  const match = await verifySolanaReview(input);
  assert.equal(match.authorizesSigning, false);
  assert.equal(match.matches, true);
  assert.equal(match.verified.hardwareVerified, false);
  assert.equal(match.transfer.lamports, "150000000");
  assert.deepEqual(match.changes, []);
  const mismatch = await verifySolanaReview({
    ...input,
    candidate: build("150000001"),
  });
  assert.equal(mismatch.matches, false);
  assert.equal(mismatch.authorizesSigning, false);
  assert.deepEqual(mismatch.changes, [
    { field: "Amount (lamports)", before: "150000000", after: "150000001" },
  ]);
});

test("do not infer trust from the file or accept a substituted disclosure", async () => {
  const { input, context } = await setup();
  await assert.rejects(createSolanaReview({ ...context, message: build("1") }));
  for (const edit of [
    (x) => delete x.workerPin,
    (x) => (x.workerPin = "0".repeat(64)),
    (x) => (x.review.version = "future"),
    (x) => (x.review.challenge = "0".repeat(64)),
    (x) => (x.review.opening = "0".repeat(64)),
    (x) => (x.review.workerPin = x.workerPin),
    (x) => (x.review.policy.maxLamports = "200000000"),
    (x) => (x.review.capsule.binding.commitment = "1".repeat(64)),
    (x) => (x.review.message = Buffer.from(build("1")).toString("base64")),
    (x) => (x.review.message += "\n"),
    (x) => (x.review.message = "X".repeat(1600)),
    (x) => (x.format = "unknown"),
    (x) => (x.candidate = new Uint8Array(1233)),
    (x) => (x.review = x.review.capsule),
  ]) {
    const next = structuredClone(input);
    edit(next);
    await assert.rejects(verifySolanaReview(next));
  }
});

test("hardware policy travels outside the archive and mutable input is captured before verification", async () => {
  const { input } = await setup(true);
  await assert.rejects(
    verifySolanaReview({ ...input, verifyHardware: undefined }),
  );
  await assert.rejects(
    verifySolanaReview({ ...input, verifyHardware: () => false }),
  );
  const result = verifySolanaReview(input);
  input.candidate.fill(0);
  input.review.policy.sender = "wrong";
  const { matches, verified } = await result;
  assert.equal(matches, true);
  assert.equal(verified.hardwareVerified, true);
});

test("an expired review still supports historical comparison without authorizing signing", async (t) => {
  const { input } = await setup();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 300000);
  const result = await verifySolanaReview(input);
  assert.ok(result.verified.expiresAt < Date.now());
  assert.equal(result.matches, true);
  assert.equal(result.authorizesSigning, false);
});

import {
  encryptSolanaReview,
  decryptSolanaReview,
} from "qavvi-agent-kit/solana/archive";

test("encrypted archives hide review details and reauthenticate the independent worker pin", async () => {
  const { input } = await setup();
  const passphrase = "très long secret for a single test";
  const params = { ...input, passphrase };
  const archive = await encryptSolanaReview(params);
  const again = await encryptSolanaReview(params);
  for (const field of ["salt", "iv", "ciphertext"])
    assert.notEqual(archive[field], again[field]);
  const stored = JSON.stringify(archive);
  for (const secret of [
    input.review.message,
    input.review.opening,
    input.workerPin,
    policy.sender,
    passphrase,
  ])
    assert.ok(!stored.includes(secret));
  const open = (patch = {}) =>
    decryptSolanaReview({
      archive: JSON.parse(stored),
      workerPin: input.workerPin,
      passphrase,
      ...patch,
    });
  assert.deepEqual(await open(), input.review);
  for (const patch of [
    { passphrase: passphrase + "x" },
    { workerPin: "0".repeat(64) },
    { archive: { ...archive, version: "v2" } },
    { archive: { ...archive, pin: input.workerPin } },
    { archive: { ...archive, iv: again.iv } },
    { archive: { ...archive, salt: again.salt } },
    { archive: { ...archive, ciphertext: again.ciphertext } },
    { archive: { ...archive, ciphertext: "a".repeat(100000) } },
  ])
    await assert.rejects(open(patch), /Cannot open/);
  for (const passphrase of ["", "too short", "            ", "abc\n".repeat(6)])
    await assert.rejects(
      encryptSolanaReview({ ...params, passphrase }),
      /passphrase/,
    );
  await assert.rejects(
    encryptSolanaReview({
      ...params,
      review: { ...input.review, opening: "00".repeat(32) },
    }),
    /unverified/,
  );
});

test("a locked attested review still requires trusted hardware verification", async () => {
  const { input } = await setup(true);
  const passphrase = "uncorrelated secrets made for testing";
  const archive = await encryptSolanaReview({ ...input, passphrase });
  const params = { workerPin: input.workerPin, passphrase, archive };
  await assert.rejects(decryptSolanaReview(params), /Cannot open/);
  await assert.rejects(
    decryptSolanaReview({ ...params, verifyHardware: () => false }),
    /Cannot open/,
  );
  assert.deepEqual(
    await decryptSolanaReview({
      ...params,
      verifyHardware: input.verifyHardware,
    }),
    input.review,
  );
});
