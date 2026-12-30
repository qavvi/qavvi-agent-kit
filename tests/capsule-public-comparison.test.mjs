import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";
import {
  comparePublicPaymentRecords,
  replayPublicPaymentRecord,
} from "qavvi-agent-kit/solana/public-payment";
import audit from "../examples/solana/public-payment/audit.json" with { type: "json" };

const expectedSignature = audit.signature;
const expectedSha256 = "ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c";
const archive = readFileSync(
  new URL("../examples/solana/public-payment/record.json", import.meta.url),
);
const saved = JSON.parse(archive);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function invalid(error) {
  assert.equal(error.message, "Invalid public payment record for this signature.");
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error), []);
  return true;
}

beforeEach((t) => {
  const network = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network request"),
  );
  t.after(() => assert.equal(network.mock.callCount(), 0));
});

function edited(change) {
  const copy = structuredClone(saved);
  change(copy);
  return Buffer.from(JSON.stringify(copy));
}

function compare(record, reference = archive) {
  return comparePublicPaymentRecords({ expectedSignature, record, reference });
}

function reject(record) {
  assert.throws(() => replayPublicPaymentRecord({ expectedSignature, record }), invalid);
}

test("the pinned mainnet archive agrees with the separate audit on the transaction position", () => {
  assert.equal(sha256(archive), expectedSha256);
  const record = replayPublicPaymentRecord({ expectedSignature, record: archive, expectedSha256 });
  assert.equal(record.digestChecked, true);
  assert.equal(record.recordSha256, expectedSha256);
  assert.equal(
    record.messageSha256,
    "92d1671991b28d941a640878d7baa0d6ca1e8d8f79ae17946aa3019b7c5134bf",
  );
  assert.equal(record.lamports, "47729801");
  for (const field of ["signature", "slot", "transactionIndex", "blockhash"])
    assert.equal(record[field], audit[field]);
  assert.equal(saved.block.signatures.length, 647);
  assert.equal(record.blockSignaturesSha256, sha256(JSON.stringify(saved.block.signatures)));

  const unpinned = { ...record, digestChecked: false };
  const comparison = compare(archive, Uint8Array.from(archive));
  assert.deepEqual(comparison, {
    matches: true,
    identicalBytes: true,
    differences: [],
    record: unpinned,
    reference: unpinned,
    independentSourcesVerified: false,
    consensusVerified: false,
    authorizesSigning: false,
    authorizesCredit: false,
  });
  for (const value of [comparison, comparison.differences, comparison.record, comparison.reference])
    assert.ok(Object.isFrozen(value));
  const report = JSON.stringify(comparison);
  assert.ok(!report.includes(saved.block.signatures[0]));
  assert.ok(!report.includes(saved.transaction.transaction[0]));
});

test("two separately captured mainnet records agree across different status reads", () => {
  const reference = readFileSync(
    new URL("../examples/solana/public-payment/reference.json", import.meta.url),
  );
  const result = compare(archive, reference);
  assert.equal(result.reference.recordSha256,
    "92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b");
  assert.equal(result.record.statusContextSlot, 486907661);
  assert.equal(result.reference.statusContextSlot, 486908952);
  assert.equal(result.matches, true);
  assert.equal(result.identicalBytes, false);
  assert.deepEqual(result.differences, []);
  assert.equal(result.independentSourcesVerified, false);
  assert.equal(result.consensusVerified, false);
});

test("pins cover the exact view and formatting while a comparison tolerates new read heights", () => {
  const framed = Buffer.concat([Buffer.of(0xff), archive, Buffer.of(0xff)]);
  const options = { expectedSignature, record: framed.subarray(1, -1), expectedSha256 };
  assert.equal(replayPublicPaymentRecord(options).recordSha256, expectedSha256);
  for (const pin of ["0".repeat(64), "", null, undefined])
    assert.throws(() => replayPublicPaymentRecord({ ...options, expectedSha256: pin }), invalid);

  const later = edited(({ status }) => status.context.slot++);
  const pretty = Buffer.from(JSON.stringify(saved, null, 2));
  for (const record of [later, pretty]) {
    assert.throws(() => replayPublicPaymentRecord({ ...options, record }), invalid);
    const comparison = compare(record);
    assert.equal(comparison.matches, true);
    assert.equal(comparison.identicalBytes, false);
    assert.deepEqual(comparison.differences, []);
    assert.equal(comparison.record.recordSha256, sha256(record));
    assert.equal(comparison.reference.recordSha256, expectedSha256);
    assert.equal(comparison.reference.statusContextSlot, saved.status.context.slot);
    assert.equal(comparison.record.statusContextSlot, JSON.parse(record).status.context.slot);
  }
});

test("comparison reports changed absolute balances, ordered signatures and position", () => {
  function differs(change, differences) {
    const result = compare(edited(change));
    assert.equal(result.matches, false);
    assert.equal(result.identicalBytes, false);
    assert.deepEqual(result.differences, differences);
    assert.equal(result.record.messageSha256, result.reference.messageSha256);
    assert.equal(result.record.lamports, result.reference.lamports);
    for (const key of differences) assert.notDeepEqual(result.record[key], result.reference[key]);
  }

  // Both account deltas still agree with the signed transfer and fee.
  differs(({ transaction: { meta } }) => {
    meta.preBalances[1]++;
    meta.postBalances[1]++;
  }, ["preBalances", "postBalances"]);

  // Swapping two unrelated signatures preserves the set and the target index.
  differs(({ block: { signatures } }) => {
    [signatures[0], signatures[1]] = [signatures[1], signatures[0]];
  }, ["blockSignaturesSha256"]);
  differs(({ block }) => block.signatures.pop(), ["blockSignaturesSha256"]);
  differs(({ transaction, block: { signatures } }) => {
    const i = transaction.transactionIndex++;
    [signatures[i], signatures[i + 1]] = [signatures[i + 1], signatures[i]];
  }, ["transactionIndex", "blockSignaturesSha256"]);
  differs(({ block }) => {
    block.blockhash = saved.genesisHash;
  }, ["blockhash"]);
  differs(({ transaction, status, block }) => {
    transaction.slot++;
    status.value[0].slot++;
    block.slot++;
  }, ["slot"]);
});

test("both sides require the independent signature and a valid signed message", () => {
  assert.throws(() => replayPublicPaymentRecord({ record: archive }));
  assert.throws(() => comparePublicPaymentRecords({ record: archive, reference: archive }));
  const wrong = { expectedSignature: saved.block.signatures[0], record: archive };
  assert.throws(() => replayPublicPaymentRecord({ ...wrong, expectedSha256 }), invalid);
  assert.throws(() => comparePublicPaymentRecords({ ...wrong, reference: archive }), invalid);
  const changed = edited(({ transaction }) => {
    const wire = Buffer.from(transaction.transaction[0], "base64");
    wire[65 + 5 + 3 * 32] ^= 1; // Recent blockhash inside the signed v0 message.
    transaction.transaction[0] = wire.toString("base64");
  });
  // Even a matching file digest cannot replace wallet signature verification.
  const expected = { expectedSignature, record: changed, expectedSha256: sha256(changed) };
  assert.throws(() => replayPublicPaymentRecord(expected), invalid);
  assert.throws(() => compare(changed), invalid);
  assert.throws(() => compare(archive, changed), invalid);
  assert.throws(() => compare(changed, changed), invalid);
});

test("rejects relabeling, malformed shapes and inconsistent transfer, status or block data", () => {
  for (const change of [
    (r) => r.version = audit.version,
    (r) => r.genesisHash = audit.blockhash,
    (r) => r.signature = expectedSignature,
    (r) => r.transaction.signature = saved.block.signatures[0],
    (r) => r.transaction.transaction[1] = "base58",
    (r) => r.transaction.meta.postBalances[1]++,
    (r) => r.transaction.meta.fee++,
    (r) => delete r.transaction.transactionIndex,
    (r) => r.transaction.transactionIndex++,
    (r) => r.status.context.slot = audit.slot - 1,
    (r) => r.status.value.push(r.status.value[0]),
    (r) => r.status.value[0].confirmationStatus = "confirmed",
    (r) => r.status.value[0].slot++,
    (r) => r.block.slot++,
    (r) => r.block.signatures.push(expectedSignature),
    (r) => r.block.signatures.splice(audit.transactionIndex, 1),
    (r) => r.block.signatures[0] = "invalid",
    (r) => r.block.signatures[0] = r.block.signatures[1],
    (r) => r.block.signatures = null,
  ]) reject(edited(change));
});

test("rejects duplicate escaped names and numeric tokens that a normal parse would lose", () => {
  const text = archive.toString();
  for (const [pattern, replacement] of [
    ['"version":', '"v\\u0065rsion":"other",$&'],
    ['"fee":', '"fee":0,$&'],
    ['"signatures":', '"signatur\\u0065s":[],$&'],
    ['"err":', '"\\u0065rr":"failed",$&'],
    [/"slot":\d+/, "$&.0000000000001"],
    [/"context":\{"slot":\d+/, "$&.0000000000001"],
    [/"value":\[\{"slot":\d+/, "$&e0"],
    [/"block":\{"slot":\d+/, "$&.0000000000001"],
    [/"preBalances":\[\d+/, "$&.0000000000001"],
    [/"transactionIndex":\d+/, "$&.0"],
    ['"version":0', '"version":0e0'],
  ]) {
    const changed = text.replace(pattern, replacement);
    assert.notEqual(changed, text);
    assert.deepEqual(JSON.parse(changed), saved);
    reject(Buffer.from(changed));
  }
});

test("invalid inputs never expose parser details or provider content", () => {
  for (const record of [
    saved,
    archive.toString(),
    new DataView(archive.buffer),
    new Uint8Array(),
    Buffer.from("private-provider-content"),
    Buffer.from("null"),
    Buffer.concat([archive, Buffer.of(0xff)]),
    edited((r) => r.transaction.meta.logMessages = ["private-provider-content"]),
  ]) {
    reject(record);
    assert.throws(() => compare(archive, record), invalid);
  }
});

test("rejects alternate base64 padding bits even when the decoded bytes match", () => {
  const alias = edited(({ transaction }) => {
    const [encoded] = transaction.transaction;
    transaction.transaction[0] = encoded.replace(/A==$/, "B==");
    assert.notEqual(transaction.transaction[0], encoded);
    assert.deepEqual(
      Buffer.from(transaction.transaction[0], "base64"),
      Buffer.from(encoded, "base64"),
    );
  });
  reject(alias);
});

test("the 5 MiB limit applies to each byte view even if byteLength is shadowed", () => {
  const limit = 5 * 1024 * 1024;
  const padded = Buffer.alloc(limit + 1, 32);
  archive.copy(padded);
  const exact = padded.subarray(0, limit);
  assert.equal(compare(exact, exact).matches, true);
  Object.defineProperty(padded, "byteLength", { value: 1 });
  reject(padded);
  assert.throws(() => compare(archive, padded), invalid);
});

test("rejects excessive depth and dense arrays before JSON parsing", (t) => {
  const deep = Buffer.from("[".repeat(33) + "]".repeat(33));
  const dense = edited((r) => r.block.signatures = Array(70001).fill(0));
  const parse = t.mock.method(JSON, "parse");
  reject(deep);
  reject(dense);
  assert.equal(parse.mock.callCount(), 0);
});

test("paired digests bind the exact bytes to their respective reads", () => {
  const raw = readFileSync(new URL("../examples/solana/public-payment/reference.json", import.meta.url));
  const reference = Buffer.concat([Buffer.of(0xff), raw, Buffer.of(0xff)]).subarray(1, -1);
  const expectedReferenceSha256 = "92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b";
  const files = { expectedSignature, record: archive, reference };
  const pins = { ...files, expectedSha256, expectedReferenceSha256 };
  const result = comparePublicPaymentRecords(pins);
  assert.equal(result.matches, true);
  assert.equal(result.identicalBytes, false);
  assert.equal(result.record.digestChecked, true);
  assert.equal(result.reference.digestChecked, true);
  assert.equal(result.independentSourcesVerified, false);
  assert.equal(result.consensusVerified, false);
  assert.equal(result.authorizesCredit, false);
  for (const change of [
    { record: reference, reference: archive },
    { record: reference }, { reference: archive },
    { record: Buffer.concat([archive, Buffer.of(10)]) },
    { reference: Buffer.concat([reference, Buffer.of(32)]) },
  ]) assert.throws(() => comparePublicPaymentRecords({ ...pins, ...change }), invalid);

  // A correct digest on each side cannot resolve contradictory observations.
  const shifted = edited(({ transaction, block, status }) => {
    transaction.slot++;
    block.slot++;
    status.value[0].slot++;
  });
  const disagreement = comparePublicPaymentRecords({
    ...pins, reference: shifted, expectedReferenceSha256: sha256(shifted),
  });
  assert.equal(disagreement.matches, false);
  assert.deepEqual(disagreement.differences, ["slot"]);
  assert.equal(disagreement.reference.digestChecked, true);
});

test("comparison never silently drops a missing, malformed or computed digest", () => {
  const files = { expectedSignature, record: archive, reference: archive };
  const pins = { ...files, expectedSha256, expectedReferenceSha256: expectedSha256 };
  const same = comparePublicPaymentRecords(pins);
  assert.equal(same.identicalBytes, true);
  assert.equal(same.independentSourcesVerified, false);
  let reads = 0;
  for (const key of ["expectedSha256", "expectedReferenceSha256"]) {
    assert.throws(() => comparePublicPaymentRecords({ ...files, [key]: expectedSha256 }));
    for (const value of [null, undefined, "", expectedSha256.toUpperCase(), 1])
      assert.throws(() => comparePublicPaymentRecords({ ...pins, [key]: value }));
    assert.throws(() => comparePublicPaymentRecords({
      ...pins, get [key]() { reads++; return expectedSha256; },
    }));
    assert.throws(() => comparePublicPaymentRecords(
      Object.assign(Object.create({ [key]: expectedSha256 }), files),
    ));
  }
  assert.equal(reads, 0);
});

const order = {
  sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
  recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
  lamports: "47729801",
};

test("invoice bounds include the reported transfer slot, regardless of later RPC reads", () => {
  const slot = saved.transaction.slot;
  const input = { expectedSignature, record: archive, expectedSha256, expectedSolTransfer: order };
  const reference = readFileSync(new URL("../examples/solana/public-payment/reference.json", import.meta.url));
  const pair = { ...input, reference, expectedReferenceSha256: sha256(reference) };
  const plain = replayPublicPaymentRecord(input);
  assert.ok(plain.statusContextSlot > slot);
  assert.ok(!Object.hasOwn(plain, "reportedSlotInWindow"));
  assert.ok(!Object.hasOwn(comparePublicPaymentRecords(pair), "reportedSlotInWindow"));
  for (const paymentSlotWindow of [
    { firstSlot: slot, lastSlot: slot },
    { firstSlot: 1, lastSlot: slot },
    { firstSlot: slot, lastSlot: Number.MAX_SAFE_INTEGER },
  ]) {
    assert.deepEqual(replayPublicPaymentRecord({ ...input, paymentSlotWindow }), {
      ...plain, reportedSlotInWindow: true,
    });
    const result = comparePublicPaymentRecords({ ...pair, paymentSlotWindow });
    assert.equal(result.matches, true);
    assert.equal(result.reportedSlotInWindow, true);
    assert.equal(result.reference.reportedSlotInWindow, true);
    assert.equal(result.authorizesCredit, false);
    assert.equal(result.consensusVerified, false);
  }
  for (const paymentSlotWindow of [
    { firstSlot: slot + 1, lastSlot: Number.MAX_SAFE_INTEGER },
    { firstSlot: 1, lastSlot: slot - 1 },
  ]) {
    assert.throws(() => replayPublicPaymentRecord({ ...input, paymentSlotWindow }), invalid);
    assert.throws(() => comparePublicPaymentRecords({ ...pair, paymentSlotWindow }), invalid);
  }
});

test("invoice comparisons check each slot and withhold a joint match on disagreement", () => {
  const slot = saved.transaction.slot;
  const shifted = edited(({ transaction, block, status }) => {
    transaction.slot++;
    block.slot++;
    status.value[0].slot++;
  });
  const pair = { expectedSignature, record: archive, reference: shifted, expectedSolTransfer: order };
  const paymentSlotWindow = { firstSlot: slot, lastSlot: slot + 1 };
  const result = comparePublicPaymentRecords({ ...pair, paymentSlotWindow });
  assert.equal(result.matches, false);
  assert.deepEqual(result.differences, ["slot"]);
  assert.equal(result.record.reportedSlotInWindow, true);
  assert.equal(result.reference.reportedSlotInWindow, true);
  assert.ok(!Object.hasOwn(result, "reportedSlotInWindow"));
  for (const only of [slot, slot + 1])
    assert.throws(() => comparePublicPaymentRecords({
      ...pair, paymentSlotWindow: { firstSlot: only, lastSlot: only },
    }), invalid);
});

test("invoice windows require an exact order and two positive safe integer data fields", () => {
  const slot = saved.transaction.slot;
  const bounds = { firstSlot: slot, lastSlot: slot };
  const input = { expectedSignature, record: archive };
  let reads = 0;
  assert.throws(() => replayPublicPaymentRecord({ ...input, paymentSlotWindow: bounds }));
  assert.throws(() => comparePublicPaymentRecords({ ...input, reference: archive, paymentSlotWindow: bounds }));
  const approved = { ...input, expectedSolTransfer: order };
  assert.throws(() => replayPublicPaymentRecord({
    ...approved, get paymentSlotWindow() { reads++; return bounds; },
  }));
  for (const paymentSlotWindow of [
    undefined, null, [slot, slot], { firstSlot: slot }, { lastSlot: slot },
    { ...bounds, extra: true }, { ...bounds, [Symbol()]: true }, Object.create(bounds),
    { ...bounds, get lastSlot() { reads++; return slot; } },
    { firstSlot: slot + 1, lastSlot: slot },
    ...[0, -1, 1.5, "1", true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].flatMap((value) =>
      [{ ...bounds, firstSlot: value }, { ...bounds, lastSlot: value }]),
  ]) {
    assert.throws(() => replayPublicPaymentRecord({ ...approved, paymentSlotWindow }));
    assert.throws(() => comparePublicPaymentRecords({ ...approved, reference: archive, paymentSlotWindow }));
  }
  assert.equal(reads, 0);
});

test("approved SOL terms match the signed transfer separately from fees and file agreement", () => {
  const reference = readFileSync(new URL("../examples/solana/public-payment/reference.json", import.meta.url));
  const single = { expectedSignature, record: archive, expectedSha256 };
  const pair = { ...single, reference, expectedReferenceSha256: sha256(reference) };
  const replay = replayPublicPaymentRecord({ ...single, expectedSolTransfer: order });
  assert.deepEqual(replay, { ...replayPublicPaymentRecord(single), solTransferMatched: true });
  assert.equal(replay.feeLamports, 5000);
  assert.equal(replay.hardwareVerified, false);
  assert.equal(replay.authorizesCredit, false);
  const result = comparePublicPaymentRecords({ ...pair, expectedSolTransfer: order });
  assert.equal(result.solTransferMatched, true);
  assert.equal(result.matches, true);
  assert.equal(result.consensusVerified, false);
  assert.equal(result.authorizesCredit, false);
  assert.ok(!Object.hasOwn(comparePublicPaymentRecords(pair), "solTransferMatched"));
  for (const expectedSolTransfer of [
    { ...order, lamports: "47729800" },
    { ...order, lamports: "47729802" },
    { ...order, lamports: "47734801" }, // total debit including network fee
    { ...order, sender: order.recipient, recipient: order.sender },
  ]) {
    assert.throws(() => replayPublicPaymentRecord({ ...single, expectedSolTransfer }), invalid);
    assert.throws(() => comparePublicPaymentRecords({ ...pair, expectedSolTransfer }), invalid);
  }
  const shifted = edited(({ transaction, block, status }) => {
    transaction.slot++;
    block.slot++;
    status.value[0].slot++;
  });
  const conflict = comparePublicPaymentRecords({
    expectedSignature, record: archive, reference: shifted, expectedSolTransfer: order,
  });
  assert.equal(conflict.solTransferMatched, true);
  assert.equal(conflict.matches, false);
  assert.deepEqual(conflict.differences, ["slot"]);
  assert.throws(() => replayPublicPaymentRecord({
    ...single, expectedSolTransfer: order, expectedSha256: "0".repeat(64),
  }), invalid);
});

test("missing, inherited or computed terms cannot skip the order check", () => {
  const input = { expectedSignature, record: archive };
  let reads = 0;
  for (const expectedSolTransfer of [
    undefined, null, { sender: order.sender, recipient: order.recipient },
    { ...order, extra: "ignored" }, { ...order, lamports: 47729801 },
    { ...order, lamports: "047729801" }, { ...order, lamports: "18446744073709551616" },
    { ...order, sender: order.recipient }, { ...order, recipient: "1".repeat(32) },
    Object.create(order), { ...order, get lamports() { reads++; return order.lamports; } },
  ]) {
    assert.throws(() => replayPublicPaymentRecord({ ...input, expectedSolTransfer }));
    assert.throws(() => comparePublicPaymentRecords({ ...input, reference: archive, expectedSolTransfer }));
  }
  assert.throws(() => replayPublicPaymentRecord(Object.assign(
    Object.create({ expectedSolTransfer: order }), input,
  )));
  assert.throws(() => replayPublicPaymentRecord({
    ...input, get expectedSolTransfer() { reads++; return order; },
  }));
  assert.equal(reads, 0);
});
