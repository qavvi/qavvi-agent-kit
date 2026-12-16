// Public devnet transaction only. No fee payer, signing or submission.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { promisify } from "node:util";
import { pinnedWorker, recheckPublished } from "../../cli/match-swap.mjs";
import { encryptSolanaReview } from "../../src/capsules/archive.js";

test("a new review of the published swap survives encrypted export and independent devnet verification", async (t) => {
  const trust = await pinnedWorker();
  const { review, record } = await recheckPublished(trust);
  const passphrase = randomBytes(32).toString("hex");
  const archive = await encryptSolanaReview({ review, ...trust, passphrase });
  const dir = await mkdtemp(join(tmpdir(), "qavvi-swap-match-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = async (name, content) => {
    const path = join(dir, name);
    await writeFile(path, content, { mode: 0o600, flag: "wx" });
    return path;
  };
  const locked = await save("review.private.json", JSON.stringify(archive));
  const anchor = await save("record.private.json", JSON.stringify(record));
  const secret = await save("passphrase", passphrase + "\n");
  const run = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        "cli/match-swap.mjs",
        "examples/solana/devnet-ml-dsa-swap.json",
        ...args,
      ],
      { timeout: 75000 },
    );
    for (const value of [
      passphrase,
      record.challenge,
      record.signature,
      record.reviewId,
      review.opening,
      review.message,
      dir,
    ])
      assert.equal((stdout + stderr).includes(value), false);
    return JSON.parse(stdout);
  };
  const saved = await run(
    locked,
    anchor,
    "--passphrase-file",
    secret,
    "--settlement",
  );
  assert.equal(saved.reviewSource, "saved-review");
  const measurements = JSON.parse(
    await readFile(
      "docs/tdx/qavvi-tdx-measurements-" + trust.workerPin + ".json",
      "utf8",
    ),
  );
  assert.equal(saved.workerFingerprint, trust.workerPin);
  assert.equal(saved.mrTd, measurements.mrTd);
  assert.equal(saved.rtMr3, measurements.rtMr3);
  assert.equal(saved.preSigningOrderProven, false);
  assert.equal(saved.authorizesSigning, false);
  assert.equal(saved.innerSwapMatches, true);
  assert.equal(saved.settlementChecked, true);
  assert.equal(saved.slot, 533717113);
  const plain = await save("plain.private.json", JSON.stringify(review));
  const checked = await run(plain, anchor);
  assert.equal(checked.settlementChecked, false);
  assert.equal(checked.reviewIssuedAt, saved.reviewIssuedAt);
  assert.equal(checked.innerSwapMatches, true);
  await writeFile(
    anchor,
    JSON.stringify({ ...record, reviewId: "0".repeat(64) }),
  );
  await assert.rejects(run(plain, anchor, "--settlement"), {
    code: 1,
    stdout: "",
  });
});
