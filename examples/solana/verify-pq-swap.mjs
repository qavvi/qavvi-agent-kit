#!/usr/bin/env node
// This file only verifies the fixed Qavvi devnet test. It cannot request
// signatures, read wallets or broadcast. It starts offline.
import { readFile } from "node:fs/promises";
import { strict as assert } from "node:assert";
import {
  inspectDevnetPqSwap,
  verifyDevnetPqSwap,
} from "../../src/capsules/pq-swap.js";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--settlement")) {
  throw Error("Usage: qavvi-verify-pq-swap [--settlement]");
}
const data = JSON.parse(
  await readFile(new URL("./devnet-ml-dsa-swap.json", import.meta.url), "utf8"),
);
const sample = {
  proof: data.proof,
  signedTransaction: new Uint8Array(
    Buffer.from(data.signedTransaction, "base64"),
  ),
};
const signed = inspectDevnetPqSwap(sample);
assert.equal(
  signed.signature,
  "5LsZ8yMzYQd2ATvfKGVyVejU62CWp8YCAcYhHKLeiZcbh2Wy2hMy5ja1UkBjA4jgC8y7U878nAUpuLKDgXUmtkQf",
);
assert.equal(signed.authority, "9RsvbXsb9zt1JJocMLJBnRE8Bie4dmTe4woUodcDWEbz");
assert.equal(signed.amountIn, "500000");
assert.equal(signed.minimumAmountOut, "1886");
const changed = structuredClone(sample);
changed.proof.policy.minAmountOut = "1885";
assert.throws(() => inspectDevnetPqSwap(changed), /ML-DSA-44/);
const result = {
  network: signed.network,
  signature: signed.signature,
  authority: signed.authority,
  scheme: signed.scheme,
  feeSignature: "Ed25519",
  minimumRawUsdc: signed.minimumAmountOut,
  changedMinimumRejected: true,
  settlementChecked: false,
  privateReviewChecked: false,
};
if (args.length) {
  const settled = await verifyDevnetPqSwap(sample);
  assert.equal(settled.slot, 533717113);
  assert.equal(settled.amountOut, "1905");
  assert.equal(settled.fee, 5000);
  Object.assign(result, {
    settlementChecked: true,
    slot: settled.slot,
    receivedRawUsdc: settled.amountOut,
    feeLamports: settled.fee,
  });
}
console.log(JSON.stringify(result, null, 2));
