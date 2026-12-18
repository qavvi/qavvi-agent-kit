import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import bs58 from "bs58";
import { readAttempt, reserveAttempt } from "../cli/vault-journal.mjs";

// Journal mechanics only. Reuse the already published signed v1 devnet bytes
// without keys or RPC. The operator separately verifies instruction semantics.
const { proof, signedTransaction } = JSON.parse(
  readFileSync(
    new URL("../examples/solana/devnet-ml-dsa-swap.json", import.meta.url),
    "utf8",
  ),
);
const signature = bs58.encode(
  Buffer.from(signedTransaction, "base64").subarray(-64),
);
const programId = "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
function attempt(step = "swap") {
  const record = {
    step,
    feePayer: proof.feePayer,
    programId,
    signature,
    signedTransaction,
  };
  if (step === "swap")
    record.expected = {
      publicKey: proof.publicKey,
      nonce: "0",
      slot: 1000,
      validUntilSlot: 1090,
      amountIn: "500000",
      minimumAmountOut: "27500",
      maxFeeLamports: "5000",
    };
  else record.publicKey = proof.publicKey;
  return record;
}

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "qavvi-vault-journal-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "journal");
  const file = join(dir, "attempt-swap.json");
  return { root, dir, file };
}

test("each step has an exclusive private reservation that survives reopening", (t) => {
  const { dir } = sandbox(t);
  for (const step of [
    "register",
    "fund",
    "swap",
    "collect",
    "refund",
    "exit",
  ]) {
    const record = attempt(step);
    const stored = reserveAttempt(dir, record);
    assert.deepEqual(stored, record);
    assert.equal(Object.isFrozen(stored), true);
    assert.deepEqual(readAttempt(dir, step), record);
    const file = join(dir, "attempt-" + step + ".json");
    assert.equal(statSync(dir).mode & 0o7777, 0o700);
    assert.equal(statSync(file).mode & 0o7777, 0o600);
    assert.throws(() => reserveAttempt(dir, record), { code: "EEXIST" });
    assert.deepEqual(readAttempt(dir, step), record);
  }
  assert.equal(readdirSync(dir).length, 6);
});

test("a partial write, damaged file or unexpected response never authorizes a retry", (t) => {
  const { dir, file } = sandbox(t);
  mkdirSync(dir, { mode: 0o700 });
  assert.equal(readAttempt(dir, "swap"), null);
  reserveAttempt(dir, attempt());
  const text = readFileSync(file, "utf8");
  for (const body of [
    "",
    text.slice(0, -10),
    text + "trailer",
    text.replace("{", '{"step":"swap",'),
    text.replace('"step":"swap"', '"step":"exit"'),
    text.replace('"nonce":"0"', '"passphrase":"redacted"'),
    "bad JSON must never echo private input",
  ]) {
    writeFileSync(file, body);
    assert.throws(
      () => readAttempt(dir, "swap"),
      (e) => !e.message.includes("private input"),
    );
    assert.throws(() => reserveAttempt(dir, attempt()), { code: "EEXIST" });
    assert.equal(readFileSync(file, "utf8"), body);
  }
  truncateSync(file, 9000);
  assert.throws(() => readAttempt(dir, "swap"));
  assert.throws(() => reserveAttempt(dir, attempt()), { code: "EEXIST" });
  assert.equal(statSync(file).size, 9000);
});

test("reject extra, nested or secret fields, wrong payer and inconsistent or tampered v1 bytes", (t) => {
  const { dir } = sandbox(t);
  mkdirSync(dir, { mode: 0o700 });
  const changed = (i) => {
    const bytes = Buffer.from(signedTransaction, "base64");
    bytes[i] ^= 1;
    return bytes.toString("base64");
  };
  for (const patch of [
    { step: "../attempt-swap" },
    { step: "fund" },
    { seed: "redacted" },
    { privateKey: Buffer.alloc(32) },
    { programId: "test" },
    { signature: programId },
    { feePayer: programId },
    { signedTransaction: changed(8) },
    { signedTransaction: changed(42) },
    { signedTransaction: changed(1000) },
    { signedTransaction: signedTransaction + "\n" },
    { signedTransaction: "A".repeat(10000) },
  ]) {
    assert.throws(() => reserveAttempt(dir, { ...attempt(), ...patch }));
  }
  for (const patch of [
    { passphrase: "redacted" },
    { secretKey: [] },
    { publicKey: "!" },
    { publicKey: proof.publicKey + "\n" },
    { slot: Date.now() },
    { validUntilSlot: 1151 },
    { nonce: "00" },
    { amountIn: 5 },
    { minimumAmountOut: "0" },
    { maxFeeLamports: { secret: "redacted" } },
  ]) {
    const value = attempt();
    Object.assign(value.expected, patch);
    assert.throws(() => reserveAttempt(dir, value));
  }
  const missing = attempt();
  delete missing.expected;
  assert.throws(() => reserveAttempt(dir, missing));
  assert.throws(() => readAttempt(dir, "../swap"));
  assert.deepEqual(readdirSync(dir), []);
});

test("refuse unsafe ownership modes, hard links, symlinks and renamed steps", (t) => {
  const { root, dir, file } = sandbox(t);
  reserveAttempt(dir, attempt());
  const alias = join(root, "alias");
  symlinkSync(dir, alias);
  assert.throws(() => readAttempt(alias, "swap"));
  assert.throws(() => reserveAttempt(alias, attempt("exit")));
  chmodSync(dir, 0o750);
  assert.throws(() => readAttempt(dir, "swap"));
  assert.throws(() => reserveAttempt(dir, attempt("exit")));
  chmodSync(dir, 0o700);
  chmodSync(file, 0o644);
  assert.throws(() => readAttempt(dir, "swap"));
  chmodSync(file, 0o600);
  const other = join(dir, "attempt-exit.json");
  linkSync(file, other);
  assert.throws(() => readAttempt(dir, "swap"));
  unlinkSync(other);
  copyFileSync(file, other);
  assert.throws(() => readAttempt(dir, "exit"));
  unlinkSync(other);
  symlinkSync(file, other);
  assert.throws(() => readAttempt(dir, "exit"));
  assert.throws(() => reserveAttempt(dir, attempt("exit")));
  assert.deepEqual(readAttempt(dir, "swap"), attempt());
});
