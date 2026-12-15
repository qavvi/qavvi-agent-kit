import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "../src/capsules/review.js";

const cli = fileURLToPath(
  new URL("../cli/verify-solana-capsule.mjs", import.meta.url),
);
const hex = () => randomBytes(32).toString("hex");
const address = () => bs58.encode(randomBytes(32));

async function setup(t, { expired = false, hardware = false } = {}) {
  if (expired) {
    const past = Date.now() - 1_000_000;
    t.mock.method(Date, "now", () => past);
  }
  const dir = await mkdtemp(join(tmpdir(), "capsule-private-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = (name, data) =>
    writeFile(join(dir, name), data, { mode: 0o600 });
  const secret = randomBytes(32);
  const policy = {
    genesisHash: address(),
    sender: bs58.encode(ed25519.getPublicKey(secret)),
    recipient: address(),
    maxLamports: "900000000",
  };
  const transfer = {
    sender: policy.sender,
    recipient: policy.recipient,
    lamports: "815732649",
    recentBlockhash: address(),
    format: "v0",
  };
  const message = createTransferMessage(transfer);
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    policy,
    ...(hardware ? { attest: () => Uint8Array.of(1) } : {}),
  });
  t.after(() => worker.close());
  const workerPin = worker.fingerprint;
  const context = {
    message,
    policy,
    workerPin,
    challenge: hex(),
    ...(hardware ? { verifyHardware: () => true } : {}),
  };
  const disclosure = await reviewSolanaTransaction({
    ...context,
    transport: worker,
  });
  const review = await createSolanaReview({ ...context, ...disclosure });
  await save("review.json", JSON.stringify(review));
  await save("public.json", JSON.stringify(review.capsule));
  await save("message.bin", message);
  const wire = (bytes, signed = true) =>
    Buffer.concat([
      Buffer.of(1),
      signed ? ed25519.sign(bytes, secret) : Buffer.alloc(64),
      bytes,
    ]);
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  const check = (...args) => run("review.json", "--pin", workerPin, ...args);
  return {
    policy,
    transfer,
    message,
    review,
    workerPin,
    save,
    wire,
    run,
    check,
  };
}

function rejected(result, reason) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

test("the CLI compares raw messages and unsigned or signed wire bytes without granting authority", async (t) => {
  const { check, save, message, wire } = await setup(t);
  await save("unsigned.bin", wire(message, false));
  await save("signed.bin", wire(message));
  for (const [flag, file, signature] of [
    ["--message", "message.bin", "absent"],
    ["--transaction", "unsigned.bin", "unsigned"],
    ["--transaction", "signed.bin", "verified"],
  ]) {
    const result = check(flag, file);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      verified: true,
      reviewVerified: true,
      scope: "private-review",
      matches: true,
      signature,
      changedFields: [],
      expired: false,
      authorizesSigning: false,
    });
  }
});

test("a signed redirection fails with field names only, even with a valid candidate signature", async (t) => {
  const { review, workerPin, transfer, check, save, wire } = await setup(t);
  const changed = { ...transfer, recipient: address(), lamports: "815732650" };
  const bytes = createTransferMessage(changed);
  await save("changed.bin", wire(bytes));
  const result = check("--transaction", "changed.bin");
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.verified, false);
  assert.equal(output.reviewVerified, true);
  assert.equal(output.matches, false);
  assert.equal(output.signature, "verified");
  assert.equal(output.authorizesSigning, false);
  assert.equal(output.changedFields.length, 2);
  assert.ok(output.changedFields.some((field) => /recipient/i.test(field)));
  assert.ok(output.changedFields.some((field) => /amount/i.test(field)));
  for (const sensitive of [
    workerPin,
    review.message,
    review.opening,
    review.challenge,
    ...Object.values(review.policy),
    changed.recipient,
    transfer.recentBlockhash,
    transfer.lamports,
    changed.lamports,
  ])
    assert.equal(result.stdout.includes(sensitive), false);
});

test("an expired review can establish a past match without authorizing signing", async (t) => {
  const { check } = await setup(t, { expired: true });
  const result = check("--message", "message.bin");
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.expired, true);
  assert.equal(output.matches, true);
  assert.equal(output.authorizesSigning, false);
});

test("the CLI separates public evidence from private comparison and rejects ambiguous arguments", async (t) => {
  const { workerPin, run, check } = await setup(t);
  rejected(
    run("public.json", "--pin", workerPin, "--transaction", "unused.bin"),
    /private review/i,
  );
  rejected(check(), /--message or --transaction/);
  rejected(
    check("--message", "message.bin", "--transaction", "other.bin"),
    /Usage/,
  );
  rejected(check("--transaction", "a", "--transaction", "b"), /Usage/);
  rejected(check("--message"), /Usage/);
  rejected(check("--message", "message.bin", "--pin", workerPin), /Usage/);
  rejected(
    run("review.json", "--pin", hex(), "--message", "message.bin"),
    /failed/,
  );
});

test("untrusted input, paths and invalid signatures never reach CLI output", async (t) => {
  const { review, check, save, message, wire } = await setup(t);
  const privateValue = hex();
  const signatureChanged = wire(message);
  signatureChanged[2] ^= 1;
  await save("wrong.bin", signatureChanged);
  await save("too-large.bin", Buffer.alloc(1233));
  rejected(check("--transaction", "wrong.bin"), /failed/);
  rejected(check("--message", "too-large.bin"), /1167/);
  rejected(check("--transaction", "too-large.bin"), /1232/);
  for (const value of [
    undefined,
    JSON.stringify({ ...review, opening: privateValue }),
    privateValue,
  ]) {
    if (value !== undefined) await save("review.json", value);
    const result = check(
      "--message",
      value === undefined ? privateValue : "message.bin",
    );
    rejected(result, /binary Solana|verification failed|Invalid Capsule/);
    assert.equal(result.stderr.includes(privateValue), false);
  }
});

test("a hardware review cannot downgrade to software or pass with a fake quote", async (t) => {
  const { save, check } = await setup(t, { hardware: true });
  await save(
    "measurements.json",
    JSON.stringify(
      Object.fromEntries(
        ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"].map((k) => [
          k,
          "ab".repeat(48),
        ]),
      ),
    ),
  );
  rejected(check("--message", "message.bin"), /verifier is required/);
  rejected(
    check("--tdx", "measurements.json", "--message", "message.bin"),
    /failed/,
  );
});
