import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  parseReadinessRecord,
  signedBytesFromRecord,
  verifyReadinessExecution,
} from "qavvi-agent-kit/solana/readiness";
import { inspectEdgenetSwapSettlement } from "../src/capsules/edgenet-swap.js";
import { auditQuantumTransaction } from "../src/capsules/pq-audit.js";
import { createReadinessReader } from "../src/readiness-mcp.mjs";
import { decodeRecordJson } from "../src/capsules/readiness-archive.js";

const load = (path) => JSON.parse(readFileSync(new URL("../" + path, import.meta.url)));
const v0 = load("examples/solana/public-payment/transaction.json");
const v1 = load("examples/quantum-readiness/evidence/rpc/02-transfer.json");
const v2 = load("benchmarks/readiness-transfer.json");
const {
  record: swap,
  terms,
  transactionId,
} = load("examples/solana/edgenet-ml-dsa-swap.json");

// Synthetic host defaults are scoped to a synchronous call in this test process.
// Even a private structured clone still inherits from the host's Object.prototype.
function withDefault(key, value, check) {
  assert.equal(Object.hasOwn(Object.prototype, key), false);
  let reads = 0;
  Object.defineProperty(Object.prototype, key, {
    configurable: true,
    get() {
      reads++;
      return value;
    },
  });
  try {
    check();
  } finally {
    delete Object.prototype[key];
  }
  assert.equal(reads, 0, key);
}

test("the transaction must be in the supplied record, even for wire-only decoding", () => {
  const missing = Buffer.from("{}");
  withDefault("transaction", v2.transaction, () => {
    assert.throws(() => parseReadinessRecord(missing));
    assert.throws(() => signedBytesFromRecord(decodeRecordJson(missing, { wireOnly: true })));
  });
  for (const i of [0, 1]) {
    const transaction = v2.transaction.slice();
    delete transaction[i];
    Object.setPrototypeOf(transaction, v2.transaction);
    assert.throws(() => signedBytesFromRecord({ transaction }));
  }
});

test("each archive must supply its own execution facts before normalization or replay", () => {
  for (const original of [v0, v1, v2]) {
    const wire = signedBytesFromRecord(original);
    const verify = (record) => verifyReadinessExecution(wire, record);
    assert.equal(verify(original).execution, "success");
    for (const key of [
      "version",
      "slot",
      "transaction",
      "meta",
      "fee",
      "err",
      "preBalances",
      "postBalances",
    ]) {
      const record = structuredClone(original);
      const source = Object.hasOwn(record, key) ? record : record.meta;
      const value = source[key];
      delete source[key];
      withDefault(key, value, () => {
        assert.throws(() => verify(record), key);
        if (original === v2) assert.throws(() => auditQuantumTransaction(record), key);
      });
    }
    const record = structuredClone(original);
    delete record.meta.computeUnitsConsumed;
    withDefault("computeUnitsConsumed", 123, () => {
      assert.equal(verify(record).computeUnitsConsumed, null);
      if (original === v2) assert.throws(() => auditQuantumTransaction(record));
    });
  }
});

test("omitted optional metadata stays absent on a host with defaults", () => {
  const wire = signedBytesFromRecord(v2);
  for (const key of [
    "loadedAddresses",
    "rewards",
    "status",
    "innerInstructions",
    "preTokenBalances",
    "postTokenBalances",
    "returnData",
  ]) {
    const record = structuredClone(v2);
    delete record.meta[key];
    const expected = verifyReadinessExecution(wire, record);
    withDefault(key, ["unexpected"], () =>
      assert.deepEqual(verifyReadinessExecution(wire, record), expected),
    );
  }
});

test("standalone and readiness swap checks require the same signed transaction record", () => {
  const wire = signedBytesFromRecord(swap);
  const inspect = (record) =>
    inspectEdgenetSwapSettlement(record, { wire, terms, transactionId });
  const labeled = { ...swap, signature: transactionId, transactionId };
  assert.deepEqual(inspect(labeled), inspect(swap));
  for (const key of ["signature", "transactionId", "jsonrpc", "result", "error"]) {
    const invalid = { ...labeled, [key]: "unrelated" };
    assert.throws(() => inspect(invalid));
    assert.throws(() => verifyReadinessExecution(wire, invalid));
  }
  for (const key of ["slot", "transaction", "fee", "err", "postBalances"]) {
    const record = structuredClone(swap);
    const source = Object.hasOwn(record, key) ? record : record.meta;
    const value = source[key];
    delete source[key];
    withDefault(key, value, () => assert.throws(() => inspect(record)));
  }
  const record = structuredClone(swap);
  const balances = record.meta.postBalances;
  delete balances[2];
  Object.setPrototypeOf(balances, swap.meta.postBalances);
  assert.throws(() => inspect(record));
});

test("a swap cannot borrow raw token balances or their units from the host", () => {
  const wire = signedBytesFromRecord(swap);
  assert.equal(verifyReadinessExecution(wire, swap).verification, "edgenet-swap");
  for (const key of [
    "preTokenBalances",
    "accountIndex",
    "owner",
    "mint",
    "programId",
    "uiTokenAmount",
    "amount",
    "decimals",
  ]) {
    const record = structuredClone(swap);
    const row = record.meta.preTokenBalances[0];
    const source = [record.meta, row, row.uiTokenAmount].find((part) =>
      Object.hasOwn(part, key),
    );
    const value = source[key];
    delete source[key];
    withDefault(key, value, () => {
      assert.throws(() => verifyReadinessExecution(wire, record), key);
      assert.throws(
        () => inspectEdgenetSwapSettlement(record, { wire, terms, transactionId }),
        key,
      );
    });
  }
});

test("fresh approval of an incomplete archive never satisfies the MCP fee or slot check", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-readiness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "result.json");
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const wireSha256 = digest(signedBytesFromRecord(v2));
  const expectedFeePayer = "DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL";
  function approve(record, budget) {
    const data = JSON.stringify(record);
    writeFileSync(file, data);
    return createReadinessReader({
      file,
      sha256: digest(data),
      wireSha256,
      expectedFeePayer,
      expectedSolTransfer: {
        sender: expectedFeePayer,
        recipient: "H6JENrXn4t75FSeYDHMxUBYQdTPQp1twK3YzRNpqA7sK",
        lamports: "1000000",
      },
      paymentSlotWindow: { firstSlot: 851974, lastSlot: 851974 },
      ...(budget && { maxFeeLamports: "5000" }),
    });
  }
  for (const budget of [false, true]) {
    assert.equal(approve(v2, budget)().reportedSlotInWindow, true);
    for (const key of ["slot", "fee", "err"]) {
      const record = structuredClone(v2);
      const source = key === "slot" ? record : record.meta;
      const value = source[key];
      delete source[key];
      const read = approve(record, budget);
      withDefault(key, value, () =>
        assert.throws(read, {
          message: "Could not verify the approved readiness file.",
        }),
      );
    }
  }
});
