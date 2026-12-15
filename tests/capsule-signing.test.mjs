import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createTransferMessage,
  createSolanaWorker,
  reviewSolanaTransfer,
  verifySolanaCapsule,
  inspectSolanaTransfer,
  checkBeforeSigning,
  signReviewedTransfer,
} from "qavvi-agent-kit/solana";

const randomHash = () => randomBytes(32).toString("hex");
const key = () => bs58.encode(randomBytes(32));
const seed = randomBytes(32);
const policy = {
  genesisHash: key(),
  sender: bs58.encode(ed25519.getPublicKey(seed)),
  recipient: key(),
  maxLamports: "1000",
};
const terms = {
  sender: policy.sender,
  recipient: policy.recipient,
  lamports: "275",
  recentBlockhash: key(),
};
const candidate = (changes = {}) =>
  createTransferMessage({ ...terms, ...changes });
const connection = {
  getGenesisHash: () => policy.genesisHash,
  isBlockhashValid: (hash, config) => ({
    value: hash === terms.recentBlockhash && config.commitment === "confirmed",
  }),
};
function sign(unsigned) {
  assert.equal(unsigned[0], 1);
  assert.ok(unsigned.slice(1, 65).every((v) => v === 0));
  unsigned.set(ed25519.sign(unsigned.subarray(65), seed), 1);
  return unsigned;
}
async function setup(t, format = "legacy") {
  const worker = await createSolanaWorker({ seed: randomBytes(32), policy });
  t.after(() => worker.close());
  const input = {
    message: candidate({ format }),
    policy,
    challenge: randomHash(),
    workerPin: worker.fingerprint,
  };
  let sent, received;
  const transport = {
    manifest: worker.manifest,
    review: async (envelope) => {
      sent = structuredClone(envelope);
      received = await worker.review(sent);
      return received;
    },
  };
  const disclosure = await reviewSolanaTransfer({ ...input, transport });
  let used = false;
  const wallet = {
    ...input,
    ...disclosure,
    connection,
    confirm: () => true,
    consume: async (id) => {
      if (used || id !== input.challenge) return false;
      used = true;
      return true;
    },
    signTransaction: sign,
  };
  return { worker, input, wallet, sent, received };
}

for (const format of ["legacy", "v0"]) {
  test(
    format +
      ": independent signature, ciphertext privacy and exact wallet bytes",
    async (t) => {
      const { wallet, sent, received, worker } = await setup(t, format);
      worker.close();
      const proof = JSON.parse(JSON.stringify(wallet.capsule));
      const receipt = await verifySolanaCapsule({
        capsule: proof,
        workerPin: wallet.workerPin,
      });
      assert.equal(receipt.reviewId, sent.request.id);
      const wire = JSON.stringify([sent, received, proof]);
      for (const hidden of [
        wallet.opening,
        wallet.challenge,
        policy.genesisHash,
        policy.sender,
        policy.recipient,
        terms.recentBlockhash,
        Buffer.from(wallet.message).toString("base64"),
      ])
        assert.ok(!wire.includes(hidden));
      const review = await inspectSolanaTransfer(wallet);
      assert.equal(review.transfer.format, format);
      assert.equal(review.transfer.lamports, "275");
      const signed = await signReviewedTransfer(wallet);
      assert.deepEqual(signed.subarray(65), wallet.message);
      assert.ok(
        ed25519.verify(
          signed.subarray(1, 65),
          wallet.message,
          bs58.decode(policy.sender),
        ),
      );
      await assert.rejects(signReviewedTransfer(wallet), /already used/);
    },
  );
}
test("the verifier checks the original receipt, binding and pin together", async (t) => {
  const { wallet, worker, input } = await setup(t);
  const second = await reviewSolanaTransfer({ ...input, transport: worker });
  assert.notEqual(
    second.capsule.binding.commitment,
    wallet.capsule.binding.commitment,
  );
  for (const change of [
    (c) => (c.evidence.receipt.responseHash = randomHash()),
    (c) => c.evidence.receipt.expiresAt++,
    (c) => (c.version = "other"),
    (c) => (c.evidence.manifest.model = "other"),
    (c) => (c.binding.commitment = randomHash()),
    (c) => (c.binding = second.capsule.binding),
    (c) => (c.evidence = second.capsule.evidence),
    (c) => (c.opening = wallet.opening),
    (c) => (c.binding.passed = true),
  ]) {
    const capsule = structuredClone(wallet.capsule);
    change(capsule);
    await assert.rejects(verifySolanaCapsule({ ...wallet, capsule }));
  }
  await assert.rejects(
    verifySolanaCapsule({ ...wallet, workerPin: randomHash() }),
    /fingerprint/,
  );
  await assert.rejects(
    reviewSolanaTransfer({
      ...input,
      transport: worker,
      workerPin: randomHash(),
    }),
    /fingerprint/,
  );
});
test("even a policy-compliant substitution cannot reuse a proof", async (t) => {
  const { wallet } = await setup(t);
  let called = false;
  const fail = () => {
    called = true;
    return true;
  };
  for (const changed of [
    { message: candidate({ lamports: "276" }) },
    { message: candidate({ recipient: key() }) },
    { message: candidate({ recentBlockhash: key() }) },
    { message: candidate({ format: "v0" }) },
    { message: new Uint8Array([...wallet.message, 0]) },
    { policy: { ...policy, maxLamports: "2000" } },
    { policy: { ...policy, genesisHash: key() } },
    { opening: randomHash() },
    { challenge: randomHash() },
  ]) {
    await assert.rejects(
      signReviewedTransfer({
        ...wallet,
        ...changed,
        confirm: fail,
        consume: fail,
        signTransaction: fail,
      }),
    );
  }
  assert.equal(called, false);
});
test("the worker enforces its own policy and refuses a replayed request", async (t) => {
  const { worker, input, sent } = await setup(t);
  await assert.rejects(worker.review(sent), /unavailable/);
  await assert.rejects(
    reviewSolanaTransfer({
      ...input,
      transport: worker,
      policy: { ...policy, maxLamports: "999" },
    }),
    /differs/,
  );
  await assert.rejects(
    reviewSolanaTransfer({
      ...input,
      transport: worker,
      message: candidate({ lamports: "1001" }),
      policy: { ...policy, maxLamports: "2000" },
    }),
    /limit|maximum|cap/i,
  );
  const other = key();
  await assert.rejects(
    reviewSolanaTransfer({
      ...input,
      transport: worker,
      message: candidate({ recipient: other }),
      policy: { ...policy, recipient: other },
    }),
    /transfer/i,
  );
});
test("reject ciphertext tampering, reply substitution and fallback", async (t) => {
  const { input, worker, received } = await setup(t);
  const flip = (object) => {
    object.ciphertext =
      (object.ciphertext[0] === "A" ? "B" : "A") + object.ciphertext.slice(1);
  };
  for (const review of [
    async (envelope) => {
      flip(envelope.request);
      return worker.review(envelope);
    },
    async (envelope) => {
      const x = await worker.review(envelope);
      flip(x.reply);
      return x;
    },
    async (envelope) => {
      const x = await worker.review(envelope);
      x.binding = received.binding;
      return x;
    },
    async () => received,
    async () => ({ ok: true }),
    async () => {
      throw Error("offline");
    },
  ]) {
    await assert.rejects(
      reviewSolanaTransfer({ ...input, transport: { ...worker, review } }),
    );
  }
});
test("denied approval, failed RPC, unknown challenges and stale blockhash never reach a wallet", async (t) => {
  const { wallet } = await setup(t);
  let signed = false;
  for (const failure of [
    { confirm: () => false },
    { confirm: () => 1 },
    { confirm: undefined },
    { connection: { ...connection, getGenesisHash: key } },
    {
      connection: { ...connection, isBlockhashValid: () => ({ value: false }) },
    },
    {
      connection: {
        ...connection,
        isBlockhashValid: () => {
          throw Error("offline");
        },
      },
    },
    { consume: () => false },
    { consume: () => ({}) },
    { consume: undefined },
    {
      consume: () => {
        throw Error("storage offline");
      },
    },
  ]) {
    await assert.rejects(
      signReviewedTransfer({
        ...wallet,
        ...failure,
        signTransaction: () => {
          signed = true;
        },
      }),
    );
  }
  assert.equal(signed, false);
  await checkBeforeSigning(wallet);
});
test("wallets cannot replace, alter, omit or forge the returned signature or message", async (t) => {
  for (const change of [
    (x) => (x[0] = 0),
    (x) => (x[1] ^= 1),
    (x) => (x[70] ^= 1),
    (x) => x.set(ed25519.sign(x.slice(65), randomBytes(32)), 1),
  ]) {
    const { wallet } = await setup(t);
    await assert.rejects(
      signReviewedTransfer({
        ...wallet,
        signTransaction: (unsigned) => {
          const signed = sign(unsigned);
          change(signed);
          return signed;
        },
      }),
    );
    await assert.rejects(signReviewedTransfer(wallet), /already used/);
  }
});
test("approval only covers the immutable snapshot and only one concurrent handoff succeeds", async (t) => {
  const { wallet } = await setup(t);
  const initial = wallet.message.slice();
  const promise = signReviewedTransfer({
    ...wallet,
    confirm: (r) => {
      assert.ok(
        Object.isFrozen(r) &&
          Object.isFrozen(r.policy) &&
          Object.isFrozen(r.transfer),
      );
      return true;
    },
  });
  wallet.message.fill(0);
  assert.deepEqual((await promise).slice(65), initial);
  const { wallet: second } = await setup(t);
  const race = await Promise.allSettled([
    signReviewedTransfer(second),
    signReviewedTransfer(second),
  ]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
});
test("expiry during approval or a database claim is fatal, historical evidence remains verifiable", async (t) => {
  const { wallet } = await setup(t);
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  for (const step of ["confirm", "consume"]) {
    clock = now;
    await assert.rejects(
      signReviewedTransfer({
        ...wallet,
        [step]: () => {
          clock = wallet.capsule.evidence.receipt.expiresAt;
          return true;
        },
      }),
      /expired/,
    );
  }
  await assert.rejects(checkBeforeSigning(wallet), /expired/);
  assert.ok((await verifySolanaCapsule(wallet)).reviewId);
});
test("CLI verifies signed evidence without a wallet or network and rejects a foreign pin", async (t) => {
  const { wallet } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), "capsule-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "proof.json");
  writeFileSync(path, JSON.stringify(wallet.capsule));
  const cli = fileURLToPath(
    new URL("../cli/verify-solana-capsule.mjs", import.meta.url),
  );
  const run = (pin) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, path, "--pin", pin], {
        stdio: "pipe",
      }),
    );
  assert.equal(run(wallet.workerPin).scope, "signed-evidence-only");
  assert.throws(() => run(randomHash()));
});

test("an adapter can transfer its buffer across a worker boundary", async (t) => {
  const { wallet } = await setup(t);
  const signed = await signReviewedTransfer({
    ...wallet,
    signTransaction: (bytes) =>
      sign(structuredClone(bytes, { transfer: [bytes.buffer] })),
  });
  assert.deepEqual(signed.slice(65), wallet.message);
});
