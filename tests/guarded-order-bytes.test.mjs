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

test("an inherited transaction index cannot supply a missing position", () => {
  const prior = Object.getOwnPropertyDescriptor(Object.prototype, "transactionIndex");
  let reads = 0;
  try {
    Object.defineProperty(Object.prototype, "transactionIndex", {
      configurable: true,
      get() { reads++; return 0; },
    });
    for (const [, input, , verify] of paths) {
      const report = verify({ ...input, resultBytes: raw, resultSha256 });
      assert.ok(!Object.hasOwn(report, "transactionIndex"));
    }
    assert.equal(reads, 0);
  } finally {
    if (prior) Object.defineProperty(Object.prototype, "transactionIndex", prior);
    else delete Object.prototype.transactionIndex;
  }
});

test("an inherited block time cannot turn a missing observation into a match", () => {
  const { now } = JSON.parse(snapshot.snapshotJson);
  const input = { ...snapshot, resultBytes: raw, resultSha256 };
  let reads = 0;
  const prior = Object.getOwnPropertyDescriptor(Object.prototype, "blockTime");
  try {
    Object.defineProperty(Object.prototype, "blockTime", {
      configurable: true,
      get() { reads++; return now; },
    });
    const report = guard.verifyGuardedOrderSnapshotBytes(input);
    assert.equal(report.reportedBlockTimeStatus, "unavailable");
    assert.throws(() => guard.verifyGuardedOrderSnapshotBytes({ ...input, requireBlockTime: true }));
    assert.equal(reads, 0);
  } finally {
    if (prior) Object.defineProperty(Object.prototype, "blockTime", prior);
    else delete Object.prototype.blockTime;
  }
});

test("required block time must match the pinned snapshot in the exact approved bytes", () => {
  const { now } = JSON.parse(snapshot.snapshotJson);
  const verify = guard.verifyGuardedOrderSnapshotBytes;
  const bytes = (blockTime) => Buffer.from(JSON.stringify({ ...record, blockTime }));
  const pinned = (resultBytes) => ({ ...snapshot, resultBytes, resultSha256: hash(resultBytes) });
  for (const blockTime of [now, String(now)]) {
    const input = pinned(bytes(blockTime));
    const original = verify(input);
    assert.equal(original.reportedBlockTimeStatus, "matched");
    assert.ok(!Object.hasOwn(original, "blockTimeRequired"));
    const strict = { ...input, requireBlockTime: true };
    assert.deepEqual(verify(strict), { ...original, blockTimeRequired: true });
    assert.throws(() => verify({ ...strict, resultSha256 }));
    assert.throws(() => verify({ ...strict, programSha256: resultSha256 }));
    assert.throws(() => verify({ ...strict, resultBytes: Buffer.concat([input.resultBytes, Buffer.of(32)]) }));
    assert.throws(() => verify({ ...snapshot, resultBytes: input.resultBytes, requireBlockTime: true }));
    for (const requireBlockTime of [false, "true", null, undefined, 1])
      assert.throws(() => verify({ ...input, requireBlockTime }));
    let reads = 0;
    assert.throws(() => verify({ ...input, get requireBlockTime() { reads++; return true; } }));
    assert.equal(reads, 0);
    assert.throws(() => guard.verifyGuardedOrderReportBytes({
      ...order, resultBytes: input.resultBytes, resultSha256: input.resultSha256, requireBlockTime: true,
    }));
  }
  for (const resultBytes of [
    raw, bytes(null), bytes(now - 1), bytes(now + 1), bytes("0" + now), bytes(true),
    Buffer.from(bytes(now).toString().replace('"blockTime":' + now, '"blockTime":' + now + ".000000001")),
  ]) assert.throws(() => verify({ ...pinned(resultBytes), requireBlockTime: true }));
});

for (const [name, input, verifyObject, verifyBytes] of paths) {
  test(name + " keeps reported positions bound to the exact result bytes", () => {
    // Synthetic edits to a VM report. The original capture has no position.
    const bytes = (token) => Buffer.from(text.replace("{", '{"transactionIndex":' + token + ','));
    const pinned = (resultBytes) => ({ ...input, resultBytes, resultSha256: hash(resultBytes) });
    const original = verifyObject({ ...input, record });
    const zero = pinned(bytes("0"));
    assert.deepEqual(verifyBytes(zero), {
      ...original, transactionIndex: 0, resultDigestChecked: true, resultSha256: zero.resultSha256,
    });
    assert.throws(() => verifyBytes({ ...zero, resultSha256 }));
    assert.throws(() => verifyBytes({ ...zero, resultBytes: bytes("1") }));
    for (const value of [
      '0,"transactionIndex":0', '1,"transactionInde\\u0078":0',
      "-0", "1e0", "0.00000000000000001", "1.00000000000000001", "9007199254740993",
    ]) assert.throws(() => verifyBytes(pinned(bytes(value))));
  });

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
