import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseTransactionV2 } from "@pq402xyz/sdk";
import { publicPayment, verifyPQPayProof } from "./proof.mjs";

const raw = readFileSync(new URL("./fixtures/payment.json", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encode = (record) => Buffer.from(JSON.stringify(record));
const repin = (bytes) => ({ ...publicPayment, sha256: hash(bytes) });

function editBody(exchange, change) {
  const value = JSON.parse(exchange.body);
  change(value);
  exchange.body = JSON.stringify(value);
}

// Repin edited bytes so failures must come from the underlying checks.
function reject(label, change) {
  const record = JSON.parse(raw);
  change(record);
  const bytes = encode(record);
  assert.notDeepEqual(bytes, encode(JSON.parse(raw)), label);
  assert.throws(() => verifyPQPayProof(bytes, repin(bytes)), label);
}

test("PQ402's published Edgenet payment reconciles offline without approving credit", (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network access"));
  const report = verifyPQPayProof(raw, publicPayment);
  assert.equal(report.transactionId, "92d7b2c11d472c49614ca3a6dacf677e378432eeeeeae1daba6ae81ca4117d92");
  assert.equal(report.slot, 2148457);
  assert.equal(report.amountLamports, "1000000");
  assert.equal(report.feeLamports, 10000);
  assert.equal(report.recipientNetLamports, "990000");
  assert.equal(report.balanceReplayVerified, true);
  assert.equal(report.receiptVerified, true);
  assert.equal(report.finalityVerified, false);
  assert.equal(report.authorizesCredit, false);
  const compact = encode(JSON.parse(raw));
  assert.throws(() => verifyPQPayProof(compact, publicPayment));
  assert.equal(verifyPQPayProof(compact, repin(compact)).receiptVerified, true);
  assert.equal(network.mock.callCount(), 0);
});

test("each caller pin is required and must match independently", () => {
  for (const key of ["sha256", "transactionId", "payer", "payTo", "amountLamports", "resource"]) {
    const pins = { ...publicPayment };
    delete pins[key];
    assert.throws(() => verifyPQPayProof(raw, pins), key);
    pins[key] = publicPayment[key] + "1";
    assert.throws(() => verifyPQPayProof(raw, pins), key);
  }
});

test("terms, receipt and displayed signature must agree with the signed payment", () => {
  for (const [key, value] of Object.entries({
    asset: "USDC", amount: "1000001", payTo: publicPayment.payer, network: "solana-mainnet-bridge",
  })) reject(key, (p) => editBody(p.terms, (x) => {
    x.accepts = [{ ...x.accepts[0], [key]: value }];
  }));
  reject("receipt key", (p) => editBody(p.terms, (x) => {
    x.accepts[0].extra.receiptPublicKey = p.signatures[0].publicKey;
  }));
  reject("other resource", (p) => editBody(p.answer, (a) => { a.receipt.fields.resource += "/"; }));
  reject("displayed address", (p) => { p.signatures[0].address = publicPayment.payTo; });
  reject("receipt signature", (p) => editBody(p.answer, (a) => {
    const signature = Buffer.from(a.receipt.signature, "base64");
    signature[0] ^= 1;
    p.signatures[2].signature = a.receipt.signature = signature.toString("base64");
  }));
});

test("an optional SOL mint alias cannot introduce a second price or destination", () => {
  const single = JSON.parse(raw);
  editBody(single.terms, (x) => { x.accepts.pop(); });
  const bytes = encode(single);
  assert.equal(verifyPQPayProof(bytes, repin(bytes)).receiptVerified, true);
  reject("duplicate offer", (p) => editBody(p.terms, (x) => { x.accepts[1] = x.accepts[0]; }));
  reject("alias price", (p) => editBody(p.terms, (x) => { x.accepts[1].amount = "1"; }));
  reject("alias payee", (p) => editBody(p.terms, (x) => { x.accepts[1].payTo = publicPayment.payer; }));
  reject("alias reference", (p) => editBody(p.terms, (x) => { x.accepts[1].extra.sameAs = 1; }));
});

test("changing either signer fails even with matching displayed and RPC copies", () => {
  for (const [i, role] of ["fee payer", "buyer"].entries()) {
    reject(role, (p) => {
      const wire = Uint8Array.from(Buffer.from(p.transaction.wire, "base64"));
      const { signature } = parseTransactionV2(wire).signatures[i];
      signature[0] ^= 1;
      p.signatures.find((s) => s.role === role).signature = Buffer.from(signature).toString("base64");
      const changed = Buffer.from(wire).toString("base64");
      assert.notEqual(changed, p.transaction.wire);
      p.transaction.wire = changed;
      editBody(p.rpc[1], (x) => { x.result.transaction[0] = p.transaction.wire; });
    });
  }
});

test("bound RPC observations must report consistent success, slot, transaction and balances", () => {
  reject("duplicate RPC", (p) => { p.rpc.push(p.rpc[1]); });
  reject("duplicate block entry", (p) => editBody(p.rpc[2], (x) => {
    x.result.signatures.push(x.result.signatures[0]);
  }));
  reject("wrong block position", (p) => editBody(p.rpc[1], (x) => { x.result.transactionIndex++; }));
  reject("different genesis", (p) => editBody(p.rpc[4], (x) => { x.result = "other"; }));
  reject("RPC error with result", (p) => editBody(p.rpc[1], (x) => { x.error = { code: 1 }; }));
  reject("wrong slot", (p) => { p.transaction.slot++; });
  reject("different request", (p) => { p.rpc[1].request.params[0] = "0".repeat(64); });
  reject("status", (p) => editBody(p.rpc[0], (x) => { x.result.value[0].err = "AccountNotFound"; }));
  reject("block listing", (p) => editBody(p.rpc[2], (x) => { x.result.signatures = ["1".repeat(64)]; }));
  for (const [label, change] of [
    ["execution", (m) => { m.err = "AccountNotFound"; }],
    ["balanced offset", (m) => { m.postBalances[0]++; m.postBalances[1]--; }],
    ["fee", (m) => { m.fee++; m.postBalances[0]--; }],
  ]) reject(label, (p) => editBody(p.rpc[1], (x) => change(x.result.meta)));
});

test("duplicate fields and lossy numbers fail even when ordinary JSON parsing hides them", () => {
  const duplicate = Buffer.from(raw.toString().replace('"slot": 2148457', '"slot": 1, "slot": 2148457'));
  assert.deepEqual(JSON.parse(duplicate), JSON.parse(raw));
  assert.throws(() => verifyPQPayProof(duplicate, repin(duplicate)));
  for (const amount of ['1,"fee":10000', '10000.000000000000001']) {
    reject(amount, (p) => {
      const original = p.rpc[1].body;
      p.rpc[1].body = original.replace('"fee":10000', '"fee":' + amount);
      assert.deepEqual(JSON.parse(p.rpc[1].body), JSON.parse(original));
    });
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from([0xff]), Buffer.alloc(1024 * 1024, 32)])
    assert.throws(() => verifyPQPayProof(bytes, repin(bytes)));
});
