import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as guard from "qavvi-agent-kit/solana/launch-guard";

const dir = "examples/solana/launch-guard/";
const [pins] = JSON.parse(readFileSync(dir + "pins.json"));
const { orderSha256, resultSha256, snapshotSha256, programSha256 } = pins;
const read = (kind) => readFileSync(dir + orderSha256 + "." + kind + ".json");
const hash = (v) => createHash("sha256").update(v).digest("hex");
const raw = read("result");
const text = raw.toString();
const record = JSON.parse(text);
const order = { orderSha256, orderJson: read("order").toString() };
const snapshot = {
  ...order, snapshotSha256, programSha256, snapshotJson: read("snapshot").toString(),
};
const paths = [
  ["balance", order, guard.verifyGuardedOrderReport, guard.verifyGuardedOrderReportBytes],
  ["snapshot", snapshot, guard.verifyGuardedOrderSnapshot, guard.verifyGuardedOrderSnapshotBytes],
];

for (const [name, input, verifyObject, verifyBytes] of paths) {
  test(name + " verifies only the supplied view, with optional exact identity", (t) => {
    const network = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
    const original = verifyObject({ ...input, record });
    const buffer = Buffer.concat([Buffer.from("before"), raw, Buffer.from("after")]);
    const view = buffer.subarray(6, 6 + raw.length);
    const result = verifyBytes({ ...input, resultBytes: view, resultSha256 });
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(result, { ...original, resultSha256, resultDigestChecked: true });
    assert.equal(result.evidence, "reported-balances");
    for (const key of ["executionVerified", "finalityVerified", "custodyVerified"])
      assert.equal(result[key], false);
    if (name === "snapshot") assert.equal(result.programExecutionVerified, false);

    const changed = new TextEncoder().encode(text + "\n");
    assert.throws(() => verifyBytes({ ...input, resultBytes: changed, resultSha256 }));
    assert.deepEqual(verifyBytes({ ...input, resultBytes: changed }), {
      ...original, resultSha256: hash(changed),
    });
    assert.equal(network.mock.callCount(), 0);
  });

  test(name + " rejects ambiguous original bytes even when the file digest matches", () => {
    assert.equal(verifyBytes({ ...input, resultBytes: raw, resultSha256 }).slot, 1000);
    for (const replacement of [
      '"slot": 999, "slot": 1000',
      '"sl\\u006ft": 1000',
      '"slot": 1000.00000000000000001',
    ]) {
      const altered = text.replace('"slot": 1000', replacement);
      assert.notEqual(altered, text);
      assert.deepEqual(JSON.parse(altered), record);
      const resultBytes = Buffer.from(altered);
      assert.throws(() => verifyBytes({ ...input, resultBytes }));
      assert.throws(() => verifyBytes({
        ...input, resultBytes, resultSha256: hash(resultBytes),
      }));
    }
    const bad = JSON.parse(text);
    bad.meta.postBalances[0]++;
    for (const resultBytes of [
      Buffer.from(JSON.stringify(bad)),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]),
      Buffer.from([0xff]),
      Buffer.from('{"meta":' + "[".repeat(33) + "]".repeat(33) + "}"),
    ]) {
      assert.throws(() => verifyBytes({
        ...input, resultBytes, resultSha256: hash(resultBytes),
      }));
    }
  });

  test(name + " bounds the actual view, rejects mixed inputs and never invokes getters", () => {
    const full = Buffer.alloc(131072, " ");
    raw.copy(full);
    const ok = verifyBytes({ ...input, resultBytes: full });
    assert.equal(ok.resultSha256, hash(full));
    const shared = new Uint8Array(new SharedArrayBuffer(raw.length));
    shared.set(raw);
    let reads = 0;
    const spoof = new Uint8Array(raw);
    Object.defineProperty(spoof, "byteLength", { get() { reads++; return 1; } });
    for (const resultBytes of [
      Buffer.concat([full, Buffer.from(" ")]), shared, spoof, raw.buffer,
      new DataView(raw.buffer), new Uint8Array(), text, Array.from(raw),
    ]) assert.throws(() => verifyBytes({ ...input, resultBytes }));
    const base = { ...input, resultBytes: raw };
    for (const pin of [null, undefined, "", resultSha256.toUpperCase(), orderSha256])
      assert.throws(() => verifyBytes({ ...base, resultSha256: pin }));
    assert.throws(() => verifyBytes({ ...base, record }));
    assert.throws(() => verifyBytes({ ...base, orderSha256: resultSha256 }));
    assert.throws(() => verifyBytes({
      ...base, get resultSha256() { reads++; return resultSha256; },
    }));
    assert.equal(reads, 0);
  });
}

test("private syntax details stay out of errors and the pin is checked before decoding", () => {
  const resultBytes = Buffer.from("private-balance-report");
  const check = (pin) => guard.verifyGuardedOrderReportBytes({
    ...order, resultBytes, resultSha256: pin,
  });
  assert.throws(() => check(resultSha256), { message: "Guarded purchase evidence mismatch." });
  assert.throws(() => check(hash(resultBytes)), {
    name: "SyntaxError", message: "Invalid guarded purchase JSON.",
  });
});

test("a pinned later slot within the purchase window cannot replace the capture", () => {
  const resultBytes = Buffer.from(JSON.stringify({ ...record, slot: 1001 }));
  const report = { resultBytes, resultSha256: hash(resultBytes) };
  assert.equal(guard.verifyGuardedOrderReportBytes({ ...order, ...report }).slot, 1001);
  assert.throws(() => guard.verifyGuardedOrderSnapshotBytes({ ...snapshot, ...report }));
  assert.throws(() => guard.verifyGuardedOrderReportBytes({ ...snapshot, ...report }));
  assert.throws(() => guard.verifyGuardedOrderSnapshotBytes({ ...order, ...report }));
  for (const key of ["snapshotSha256", "programSha256"])
    assert.throws(() => guard.verifyGuardedOrderSnapshotBytes({
      ...snapshot, resultBytes: raw, resultSha256, [key]: resultSha256,
    }));
});

test("untrusted log strings remain private and subject to strict decoding and depth limits", () => {
  const withLogs = (logMessages) => ({
    ...record, meta: { ...record.meta, logMessages },
  });
  const bytes = Buffer.from(JSON.stringify(withLogs(['private log  "slot"   {[', "🙂"])));
  const check = (resultBytes) => guard.verifyGuardedOrderReportBytes({
    ...order, resultBytes, resultSha256: hash(resultBytes),
  });
  const { resultSha256: digest, resultDigestChecked, ...report } = check(bytes);
  assert.equal(digest, hash(bytes));
  assert.equal(resultDigestChecked, true);
  assert.deepEqual(report, guard.verifyGuardedOrderReport({ ...order, record }));

  const malformed = Buffer.from(bytes);
  malformed[malformed.indexOf("🙂")] = 0xff;
  const deeplyNested = Array.from({ length: 31 }).reduce((value) => [value], "log");
  for (const invalid of [malformed, Buffer.from(JSON.stringify(withLogs(deeplyNested)))]) {
    const decoded = JSON.parse(invalid.toString());
    assert.deepEqual(guard.verifyGuardedOrderReport({ ...order, record: decoded }), report);
    assert.throws(() => check(invalid), { message: "Guarded purchase evidence mismatch." });
  }
});
