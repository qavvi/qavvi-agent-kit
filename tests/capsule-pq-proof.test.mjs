import { fileURLToPath } from "node:url";
import test from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { inspectDevnetPqSwap } from "../src/capsules/pq-swap.js";

const folder = new URL("../examples/solana/", import.meta.url);
const sample = JSON.parse(
  readFileSync(new URL("devnet-ml-dsa-swap.json", folder), "utf8"),
);
const raw = new Uint8Array(Buffer.from(sample.signedTransaction, "base64"));
test("published Raydium devnet proof verifies both signatures offline and rejects any change to one of them", () => {
  assert.deepEqual(Object.keys(sample).sort(), ["proof", "signedTransaction"]);
  assert.deepEqual(Object.keys(sample.proof).sort(), [
    "blockhash",
    "feePayer",
    "nonce",
    "policy",
    "publicKey",
    "validUntil",
    "version",
  ]);
  const signed = inspectDevnetPqSwap({
    proof: sample.proof,
    signedTransaction: raw,
  });
  assert.equal(signed.scheme, "ML-DSA-44");
  assert.equal(
    signed.signature,
    "5LsZ8yMzYQd2ATvfKGVyVejU62CWp8YCAcYhHKLeiZcbh2Wy2hMy5ja1UkBjA4jgC8y7U878nAUpuLKDgXUmtkQf",
  );
  for (const offset of [
    0,
    40,
    580,
    raw.length - 120,
    raw.length - 72,
    raw.length - 1,
  ]) {
    const bytes = raw.slice();
    bytes[offset] ^= 1;
    assert.throws(() =>
      inspectDevnetPqSwap({ proof: sample.proof, signedTransaction: bytes }),
    );
  }
});
test("the public proof runner starts offline and cannot act as a wallet or general URL fetcher", () => {
  function run(args) {
    return spawnSync(
      process.execPath,
      [
        "--no-addons",
        fileURLToPath(new URL("verify-pq-swap.mjs", folder)),
        ...args,
      ],
      { encoding: "utf8" },
    );
  }
  const ok = run([]);
  assert.equal(ok.status, 0, ok.stderr);
  const result = JSON.parse(ok.stdout);
  assert.equal(result.settlementChecked, false);
  assert.equal(result.privateReviewChecked, false);
  assert.equal(result.changedMinimumRejected, true);
  assert.equal(run(["--send"]).status, 1);
});
