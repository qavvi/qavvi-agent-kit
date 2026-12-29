import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as kit from "@solana/kit";
import * as web3 from "@solana/web3.js";
import { inspectReadiness as stable } from "@qavvi/capsules/readiness";
import { verifyWalletCompatibility } from "../../../src/capsules/wallet-lab.js";
import recorded from "../solana-kit/fixtures/edgenet.json" with { type: "json" };
import mixed from "../solana-kit/fixtures/mixed.json" with { type: "json" };
import pqpay from "../../../examples/pqpay/fixtures/payment.json" with { type: "json" };
import manifest from "./package.json" with { type: "json" };

const dual = readFileSync(
  new URL("../../../examples/solana/edgenet-two-signers.bin", import.meta.url),
);
const rows = [
  ...recorded,
  ...mixed,
  {
    id: "04bf4e3b9ea3e01e52b99a37a39eb52e37c445d29e1570ca60fdf5ec9bfade39",
    bytes: 7859,
    wireSha256:
      "f179d4e8668895511a6b2b59bfbac91d269b0178f39bbb79995654a6be017dbf",
    wireBase64: dual.toString("base64"),
  },
  {
    id: pqpay.transaction.id,
    bytes: 7632,
    wireBase64: pqpay.transaction.wire,
    payer: pqpay.signatures.find((s) => s.role === "fee payer").address,
  },
];
assert.equal(rows.length, 38);
const cases = [];
for (const row of rows) {
  const wire = Buffer.from(row.wireBase64, "base64");
  const digest = createHash("sha256").update(wire).digest("hex");
  if (row.wireSha256) assert.equal(digest, row.wireSha256);
  const tx = stable(wire);
  assert.equal(tx.signaturesVerified, true);
  assert.equal(tx.version, 2);
  assert.equal(tx.wireBytes, row.bytes);
  if (row.id) assert.equal(tx.transactionId, row.id);
  if (row.payer) assert.equal(tx.feePayer, row.payer);
  const report = await verifyWalletCompatibility(
    wire,
    { kit, web3 },
    {
      expectedTransactionId: tx.transactionId,
      expectedFeePayer: tx.feePayer,
    },
  );
  assert.deepEqual(
    report.signerSchemes,
    tx.signers.map((s) => s.scheme),
  );
  cases.push({
    source: row.name || "Edgenet",
    sha256: digest,
    id: tx.transactionId,
    bytes: report.wireBytes,
    schemes: report.signerSchemes,
  });
}
assert.equal(new Set(cases.map((r) => r.sha256)).size, 38);
assert.equal(new Set(cases.map((r) => r.id)).size, 37);
const [first, second, third] = cases.filter((r) => r.source !== "Edgenet");
assert.deepEqual(
  [first.source, second.source, third.source],
  ["original", "resigned", "refreshed"],
);
assert.equal(first.id, second.id);
assert.notEqual(first.id, third.id);
const signatures = cases.flatMap((r) => r.schemes);
assert.equal(signatures.length, 43);
assert.equal(signatures.filter((s) => s === "ML-DSA-44").length, 40);
console.log(
  JSON.stringify(
    {
      dependencies: manifest.dependencies,
      executionChecked: false,
      distinctWires: cases.length,
      distinctMessageIds: 37,
      signatures: signatures.length,
      archived: 35,
      synthetic: 3,
      cases,
    },
    null,
    2,
  ),
);
