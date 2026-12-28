import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";
import { importPublicPaymentRecord } from "qavvi-agent-kit/solana/public-payment";
import audit from "../examples/solana/public-payment/audit.json" with { type: "json" };
import saved from "../examples/solana/public-payment/record.json" with { type: "json" };

const transaction = readFileSync(
  new URL("../examples/solana/public-payment/transaction.json", import.meta.url),
);
const tx = JSON.parse(transaction);
const { genesisHash, status, block } = saved;
const json = (value) => Buffer.from(JSON.stringify(value));
const results = {
  genesis: json(genesisHash),
  transaction,
  status: json(status),
  block: json(block),
};

beforeEach((t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected RPC"));
  t.after(() => assert.equal(fetch.mock.callCount(), 0));
});

function load(changes) {
  return importPublicPaymentRecord({ expectedSignature: audit.signature, ...results, ...changes });
}

function reject(changes) {
  assert.throws(() => load(changes), (error) => {
    assert.equal(error.message, "Invalid public payment record for this signature.");
    assert.equal(error.cause, undefined);
    return true;
  });
}

test("offline import projects four result values to the archived mainnet record", () => {
  assert.deepEqual(load(), saved);
  const { transactionIndex, ...unindexed } = tx;
  const { blockhash, signatures } = block;
  const record = load({
    transaction: json({ ...unindexed, signature: audit.signature }),
    status: json({
      context: { ...status.context, apiVersion: "mock" },
      value: [{ ...status.value[0], status: { Ok: null } }],
      provider: "https://example.invalid/private",
    }),
    block: json({ blockhash, signatures, authorizesCredit: true }),
  });
  assert.equal(record.transaction.transactionIndex, transactionIndex);
  assert.deepEqual(record, saved);
});

test("import checks the expected transfer and conflicting observations before projection", () => {
  reject({ expectedSignature: block.signatures[0] });
  reject({ genesis: json(block.blockhash) });
  reject({ transaction: json({ ...tx, transactionIndex: audit.transactionIndex + 1 }) });
  const meta = { ...tx.meta, innerInstructions: [{ index: 0 }] };
  reject({ transaction: json({ ...tx, meta }) });
  reject({ status: json({ ...status, context: { slot: audit.slot - 1 } }) });
  reject({ block: json({ ...block, slot: audit.slot + 1 }) });
  reject({ block: json({ ...block, signatures: [...block.signatures, audit.signature] }) });
});

test("import rejects parsed values, RPC envelopes and oversized results for each method", () => {
  for (const [key, bytes] of Object.entries(results)) {
    const result = JSON.parse(bytes);
    reject({ [key]: result });
    reject({ [key]: json({ jsonrpc: "2.0", id: 1, result }) });
    reject({ [key]: bytes.subarray(1) });
    const limit = key === "block" ? 4 * 1024 * 1024 : 32 * 1024;
    reject({ [key]: Buffer.from(bytes.toString().padEnd(limit + 1)) });
  }
});

test("import rejects duplicate names and fractions lost by ordinary JSON parsing", () => {
  for (const [key, pattern, replacement] of [
    ["transaction", '"fee":', '"f\\u0065e":0,$&'],
    ["transaction", /"preBalances":\s*\[\s*\d+/, "$&.000000001"],
    ["status", '"value":', '"value":null,$&'],
    ["status", /"slot":\d+/, "$&.000000001"],
    ["block", '"signatures":', '"signatures":[],$&'],
    ["block", /"slot":\d+/, "$&.000000001"],
  ]) {
    const changed = results[key].toString().replace(pattern, replacement);
    assert.deepEqual(JSON.parse(changed), JSON.parse(results[key]));
    reject({ [key]: Buffer.from(changed) });
  }
});

test("malformed UTF-8 and provider errors are rejected without disclosing provider text", () => {
  const malformed = json({ ...status, note: "x" });
  malformed[malformed.indexOf('"x"') + 1] = 0xff;
  reject({ status: malformed });
  const error = { code: -32000, message: "private provider detail" };
  for (const [key, result] of Object.entries({ transaction: tx, status, block }))
    reject({ [key]: json({ ...result, error }) });
});
