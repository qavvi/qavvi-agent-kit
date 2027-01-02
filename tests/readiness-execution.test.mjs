import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { checkLoadedAccountsDataSize } from "../src/capsules/readiness-archive.js";
import {
  fetchReadinessExecution,
  lookupEdgenetExecution,
  parseReadinessRecord,
  signedBytesFromRecord,
  verifyReadinessExecution,
} from "../src/capsules/readiness-execution.js";

const sample = (name) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/edgenet-ml-dsa-" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const payment = sample("transfer");
const swap = sample("swap");
const archived = JSON.parse(
  readFileSync(
    new URL(
      "../examples/quantum-readiness/evidence/rpc/02-transfer.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const archivedId =
  "2AWdikqo21yLzR3EKKtgoXH97jMTEsqAdqh8JQiENkTodjPkUDpegc5Jbxr2bzorTGdZy5Ux6WfvqvYSzhxp4uVP";
const bytes = (record) => Buffer.from(record.transaction[0], "base64");
const offline = (record) => verifyReadinessExecution(bytes(record), record);

function numericArchive() {
  const record = structuredClone(archived);
  record.slot = Number(record.slot);
  record.transactionIndex = Number(record.transactionIndex);
  const { meta } = record;
  meta.fee = Number(meta.fee);
  meta.computeUnitsConsumed = Number(meta.computeUnitsConsumed);
  meta.preBalances = meta.preBalances.map(Number);
  meta.postBalances = meta.postBalances.map(Number);
  return record;
}

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected RPC request."),
  );
});

test("the shared decoder enforces canonical base64 and byte bounds without claiming validity", () => {
  assert.ok(
    bytes(payment.record).equals(signedBytesFromRecord(payment.record)),
  );
  assert.equal(
    signedBytesFromRecord({ transaction: ["AA==", "base64"] }).length,
    1,
  );
  for (const transaction of [
    null,
    ["", "base64"],
    ["AA==", "base58"],
    ["AA==", "base64", "extra"],
    ["AA== ", "base64"],
    ["AB==", "base64"],
    ["??", "base64"],
    [Buffer.alloc(8193).toString("base64"), "base64"],
  ])
    assert.throws(() => signedBytesFromRecord({ transaction }));
});

test("the byte reader preserves each supported archive and leaves verification separate", () => {
  const v0 = JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/public-payment/transaction.json",
        import.meta.url,
      ),
    ),
  );
  for (const original of [
    payment.migration,
    v0,
    archived,
    payment.record,
    swap.record,
  ]) {
    const file = Buffer.from(JSON.stringify(original, null, 2));
    const { wire, record } = parseReadinessRecord(file);
    assert.deepEqual(record, original);
    assert.ok(bytes(original).equals(wire));
    const report = verifyReadinessExecution(wire, record);
    assert.equal(report.rpcFinalized, false);
    const labeled = {
      ...record,
      transactionId: report.transactionId,
      signature: report.transactionId,
    };
    assert.deepEqual(offline(labeled), report);
    for (const key of [
      "signature",
      "transactionId",
      "result",
      "error",
      "jsonrpc",
    ]) {
      assert.throws(() => offline({ ...labeled, [key]: null }));
    }
  }
  const sample = Buffer.from('{"transaction":["AA==","base64"]}');
  const { wire, record } = parseReadinessRecord(sample);
  assert.deepEqual(wire, Uint8Array.of(0));
  assert.throws(() => verifyReadinessExecution(wire, record));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("raw JSON limits apply to the view, with static diagnostics and decoded keys", () => {
  const read = (text) => parseReadinessRecord(Buffer.from(text));
  const transaction = payment.record.transaction;
  let value = 'sentinel \\" : [{}] ' + "[".repeat(40);
  for (let i = 1; i < 32; i++) value = [value];
  const text = JSON.stringify({ transaction, value });
  const limit = 512 * 1024;
  const file = Buffer.from(" " + text.padEnd(limit, " "));
  assert.deepEqual(parseReadinessRecord(file.subarray(1)).record.value, value);
  Object.defineProperty(file, "byteLength", { value: 1 });
  for (const input of [file, new Uint16Array(10), text, null, Buffer.of(0xff)])
    assert.throws(
      () => parseReadinessRecord(input),
      /Invalid transaction record JSON/,
    );
  for (const bad of [
    '{"private sentinel":',
    JSON.stringify({ transaction, value: [value] }),
    text.replace("{", '{"transact\\u0069on":null,'),
    text.replace("{", '{"result":null,'),
    text.replace("{", '{"jsonrpc":"2.0",'),
    text.replace("{", '{"error":null,'),
    text.replace("{", '{"extra":1e400,'),
  ])
    assert.throws(() => read(bad), {
      message: "Invalid transaction record JSON.",
    });
});

test("execution numbers must be exact in the file, including swap token fields", () => {
  const swapRecord = structuredClone(swap.record);
  const { preTokenBalances, postTokenBalances } = swapRecord.meta;
  for (const { uiTokenAmount: ui } of [
    ...preTokenBalances,
    ...postTokenBalances,
  ]) {
    ui.amount = String(BigInt(ui.amount) + 123n);
    ui.uiAmount = Number(ui.amount) / 10 ** ui.decimals;
    ui.uiAmountString = String(ui.uiAmount);
  }
  const text = JSON.stringify(swapRecord);
  const parse = (s) => parseReadinessRecord(Buffer.from(s));
  assert.equal(offline(parse(text).record).verification, "edgenet-swap");
  for (const field of [
    "slot",
    "transactionIndex",
    "version",
    "computeUnitsConsumed",
    "accountIndex",
    "decimals",
  ]) {
    const match = new RegExp('"' + field + '":[0-9]+');
    const edited = text.replace(match, (token) =>
      token.endsWith(":0")
        ? token.slice(0, -1) + "1e-500"
        : token + ".00000000000000001",
    );
    assert.notEqual(edited, text);
    assert.deepEqual(JSON.parse(edited), swapRecord);
    assert.throws(() => parse(edited));
  }
  for (const field of ["preBalances", "postBalances"]) {
    const edited = text.replace('"' + field + '":[', "$&1e-500,");
    assert.notEqual(edited, text);
    assert.throws(() => parse(edited));
  }
  for (const token of ["-0", "5e3", "5000.0", "9007199254740992"]) {
    const v1 = JSON.stringify(archived).replace(
      '"fee":"5000"',
      '"fee":' + token,
    );
    assert.throws(() => parse(v1));
  }
});

test("reported transaction positions are optional, exact and separate from balance replay", () => {
  const parse = (record) => parseReadinessRecord(Buffer.from(JSON.stringify(record)));
  for (const original of [payment.migration, payment.record, swap.record, archived]) {
    const expected = offline(original);
    for (const index of [undefined, null, 0, Number.MAX_SAFE_INTEGER]) {
      const record = { ...original, transactionIndex: index };
      if (index === undefined) delete record.transactionIndex;
      assert.deepEqual(parse(record).record, record);
      assert.deepEqual(offline(record), expected);
    }
    for (const transactionIndex of ["00", "9007199254740992", false, [], {}, -1, 0.5, 2 ** 53]) {
      const record = { ...original, transactionIndex };
      assert.throws(() => parse(record));
      assert.throws(() => offline(record));
    }
    for (const transactionIndex of [undefined, -0, NaN, 1n])
      assert.throws(() => offline({ ...original, transactionIndex }));
  }
});

test("only local v1 readiness archives accept a decimal transaction position", () => {
  const parse = (record) => parseReadinessRecord(Buffer.from(JSON.stringify(record)));
  for (const original of [payment.migration, payment.record, swap.record]) {
    const record = { ...original, transactionIndex: "0" };
    assert.throws(() => parse(record));
    assert.throws(() => offline(record));
    assert.throws(() => parse({ ...record, version: 1 }));
  }
  for (const transactionIndex of ["0", "7", "9007199254740991"]) {
    const record = { ...archived, transactionIndex };
    assert.deepEqual(parse(record).record, record);
    assert.deepEqual(offline(record), offline(archived));
    assert.equal(record.transactionIndex, transactionIndex);
  }
});

test("legacy and v2 snapshots recompute SOL transfers without asserting finality", () => {
  const legacy = offline(payment.migration);
  assert.equal(legacy.transactionId, payment.migrationId);
  assert.equal(legacy.verification, "system-transfers");
  assert.equal(legacy.transfers[0].lamports, "2000000");
  const result = offline(payment.record);
  assert.equal(result.source, "snapshot");
  assert.equal(result.execution, "success");
  assert.equal(result.rpcFinalized, false);
  assert.equal(result.balanceReplayVerified, true);
  assert.equal(result.transactionId, payment.transactionId);
  assert.equal(result.feeLamports, 5000);
  assert.equal(result.computeUnitsConsumed, 150);
  assert.deepEqual(result.transfers, [
    {
      sender: payment.sender,
      recipient: payment.recipient,
      lamports: payment.lamports,
    },
  ]);
  assert.deepEqual(
    result.accountDeltas.map((d) => d.deltaLamports),
    ["-1005000", "1000000", "0"],
  );
  assert.equal(JSON.parse(JSON.stringify(result)).slot, payment.record.slot);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("reported success respects the signed compute limit on v1 and v2 records", () => {
  // Keep the original signed bytes. Only the reported usage is synthetic.
  for (const [source, limit, encode] of [
    [payment.record, 20_000, Number],
    [swap.record, 200_000, Number],
    [archived, 1_400_000, String],
    [numericArchive(), 1_400_000, Number],
  ]) {
    const record = structuredClone(source);
    for (const units of [0, limit]) {
      record.meta.computeUnitsConsumed = encode(units);
      assert.equal(offline(record).computeUnitsConsumed, units);
    }
    record.meta.computeUnitsConsumed = encode(limit + 1);
    assert.throws(() => offline(record), /signed compute limit/);
    delete record.meta.computeUnitsConsumed;
    assert.equal(offline(record).computeUnitsConsumed, null);
  }
});

test("the signed account data budget applies independently of compute usage", () => {
  for (const [source, limit] of [
    [payment.record, 65_536],
    [swap.record, 1_048_576],
    [archived, 67_108_864],
  ]) {
    const record = structuredClone(source);
    delete record.meta.computeUnitsConsumed;
    delete record.meta.loadedAccountsDataSize;
    const expected = offline(record);
    for (const size of [null, 0, limit]) {
      record.meta.loadedAccountsDataSize = size;
      assert.deepEqual(offline(record), expected);
    }
    record.meta.loadedAccountsDataSize = limit + 1;
    assert.throws(() => offline(record), /signed byte limit/);
    record.meta.loadedAccountsDataSize = "1";
    assert.throws(() => offline(record), /loaded account data size/);
  }
  const meta = { loadedAccountsDataSize: 1 };
  const config = { mask: 8, loadedAccountsDataSizeLimit: 0 };
  assert.throws(() => checkLoadedAccountsDataSize(meta, config), /signed byte limit/);
  assert.equal(checkLoadedAccountsDataSize(meta, { ...config, mask: 4 }), 1);
});

test("account data size must be a plain unsigned byte count in objects and raw records", () => {
  const record = structuredClone(payment.migration);
  for (const size of [-0, -1, 0.5, 2 ** 32, undefined, "1", false, {}, []]) {
    record.meta.loadedAccountsDataSize = size;
    assert.throws(() => offline(record), /loaded account data size/);
  }
  let called = false;
  for (const descriptor of [
    { value: 1, enumerable: false },
    { get() { called = true; return 1; }, enumerable: true },
  ]) {
    Object.defineProperty(record.meta, "loadedAccountsDataSize", { ...descriptor, configurable: true });
    assert.throws(() => offline(record), /metadata/);
  }
  assert.equal(called, false);
  const snapshot = structuredClone(payment.record);
  snapshot.meta.loadedAccountsDataSize = 65_536;
  const json = JSON.stringify(snapshot);
  const field = '"loadedAccountsDataSize":65536';
  const parse = (text) => parseReadinessRecord(Buffer.from(json.replace(field, text)));
  assert.equal(parse(field).record.meta.loadedAccountsDataSize, 65_536);
  for (const invalid of [
    field + ".00000000000001", field + "e0", '"loadedAccountsDataSize":-0',
    '"loadedAccountsDataSiz\\u0065":65537,' + field,
  ]) assert.throws(() => parse(invalid));
});

test("archived v1 decimals match numeric snapshots without asserting Vector execution", () => {
  const record = structuredClone(archived);
  const report = offline(record);
  assert.deepEqual(record, archived);
  assert.deepEqual(report, offline(numericArchive()));
  assert.equal(report.transactionId, archivedId);
  assert.equal(report.slot, 535_977_526);
  assert.equal(report.feeLamports, 5000);
  assert.equal(report.computeUnitsConsumed, 167_950);
  assert.equal(report.accountDeltas[1].deltaLamports, "1000000");
  assert.equal(report.verification, "reported-only");
  assert.equal(report.balanceReplayVerified, false);
  assert.equal(report.rpcFinalized, false);
  assert.deepEqual(report.transfers, []);
  record.signature = archivedId;
  record.slot = String(Number.MAX_SAFE_INTEGER);
  record.meta.fee = 5000;
  delete record.meta.computeUnitsConsumed;
  assert.equal(offline(record).slot, Number.MAX_SAFE_INTEGER);
  assert.equal(offline(record).computeUnitsConsumed, null);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("v1 archive support rejects coercion, contradictory identifiers and altered balances", () => {
  for (const value of [
    "",
    " 1",
    "1\n",
    "01",
    "+1",
    "-0",
    "1.0",
    "1e3",
    "0x10",
    "9007199254740992",
    "18446744073709551615",
    -0,
    true,
    [1],
    1n,
  ]) {
    const record = structuredClone(archived);
    record.meta.computeUnitsConsumed = value;
    assert.throws(() => offline(record));
  }
  for (const change of [
    (r) => (r.slot = "0"),
    (r) => (r.version = "1"),
    (r) => (r.error = {}),
    (r) => (r.signature = payment.transactionId),
    (r) => (r.transactionId = payment.transactionId),
    (r) => (r.meta.fee = "05000"),
    (r) => (r.meta.preBalances[1] = "00"),
    (r) => (r.meta.postBalances[1] = "1e6"),
    (r) => (r.meta.postBalances[1] = "999999"),
    (r) => r.meta.preBalances.pop(),
    (r) => r.meta.postBalances.push("0"),
  ]) {
    const record = structuredClone(archived);
    change(record);
    assert.throws(() => offline(record), undefined, change.toString());
  }
  for (const original of [payment.migration, payment.record]) {
    const record = structuredClone(original);
    record.slot = String(record.slot);
    assert.throws(() => offline(record));
  }
});

test("Edgenet rejects v1 before a wire lookup and after discovery by ID", async () => {
  await assert.rejects(
    fetchReadinessExecution(bytes(archived)),
    /local record for v1/,
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  globalThis.fetch.mock.mockImplementation(async (_, init) => {
    const { jsonrpc, id, method } = JSON.parse(init.body);
    const result =
      method === "getGenesisHash" ? payment.genesisHash : numericArchive();
    return Response.json({ jsonrpc, id, result });
  });
  await assert.rejects(
    lookupEdgenetExecution(archivedId),
    /local record for v1/,
  );
  assert.equal(globalThis.fetch.mock.callCount(), 2);
});

test("two-signer swap checks SOL and raw SPL amounts, but general program execution stays reported", () => {
  const result = offline(swap.record);
  assert.equal(result.verification, "edgenet-swap");
  assert.equal(result.balanceReplayVerified, true);
  assert.equal(result.transfers[0].recipient, swap.terms.seller);
  assert.equal(result.tokenTransfer.amount, swap.terms.tokenAmount);
  assert.equal(result.tokenTransfer.mint, swap.terms.mint);
  const setup = offline(swap.setup);
  assert.equal(setup.verification, "reported-only");
  assert.equal(setup.balanceReplayVerified, false);
  assert.equal(setup.tokenTransfer, null);
  assert.deepEqual(setup.transfers, []);
  for (const change of [
    (m) => (m.postTokenBalances[1].uiTokenAmount.amount = "1000001"),
    (m) => (m.preTokenBalances[0].owner = swap.terms.buyer),
    (m) => (m.postTokenBalances[1].uiTokenAmount.decimals = 9),
    (m) => {
      m.postBalances[0]++;
      m.postBalances[1]--;
    },
  ]) {
    const bad = structuredClone(swap.record);
    change(bad.meta);
    assert.throws(() => offline(bad));
  }
});

function transfer(amount) {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2);
  data.writeBigUInt64LE(BigInt(amount), 4);
  return data;
}

// Independent two-signer fixture. A funds B, then B spends what it received.
// The reversed order has the same net deltas but fails the second payer's debit.
function twoTransfers({ reverse = false, lookup = false, version = 0 } = {}) {
  const payer = ed25519.keygen();
  const other = ed25519.keygen();
  const destination = Buffer.alloc(32, 7);
  const program = lookup ? 2 : 3;
  const instruction = (from, to, n) =>
    Buffer.concat([Buffer.of(program, 2, from, to, 12), transfer(n)]);
  const sequence = [instruction(0, 1, 100), instruction(1, lookup ? 3 : 2, 90)];
  const table = Buffer.concat([
    Buffer.of(1),
    Buffer.alloc(32, 8),
    Buffer.of(1, 0, 0),
  ]);
  const message = Buffer.concat([
    version === 0 ? Buffer.of(0x80) : Buffer.alloc(0),
    Buffer.of(2, 0, 1, program + 1),
    payer.publicKey,
    other.publicKey,
    ...(lookup ? [] : [destination]),
    Buffer.alloc(32),
    Buffer.alloc(32, 9),
    Buffer.of(2),
    ...(reverse ? sequence.reverse() : sequence),
    ...(version === 0 ? [lookup ? table : Buffer.of(0)] : []),
  ]);
  const signature = ({ secretKey }) => {
    try {
      return ed25519.sign(message, secretKey);
    } finally {
      secretKey.fill(0);
    }
  };
  const wire = Buffer.concat([
    Buffer.of(2),
    signature(payer),
    signature(other),
    message,
  ]);
  return {
    slot: 55,
    version,
    transaction: [wire.toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 10000,
      loadedAddresses: {
        writable: lookup ? [bs58.encode(destination)] : [],
        readonly: [],
      },
      preBalances: lookup ? [2_000_000, 0, 1, 4] : [2_000_000, 0, 4, 1],
      postBalances: lookup ? [1_989_900, 10, 1, 94] : [1_989_900, 10, 94, 1],
    },
  };
}

test("multiple transfers replay in signed order, including fee deduction and intermediate balances", () => {
  for (const version of [0, "legacy"]) {
    const record = twoTransfers({ version });
    const result = offline(record);
    assert.equal(result.verification, "system-transfers");
    assert.deepEqual(
      result.transfers.map((t) => t.lamports),
      ["100", "90"],
    );
    assert.equal(result.computeUnitsConsumed, null);
    assert.throws(() => offline({ ...record, slot: String(record.slot) }));
    assert.throws(
      () => offline(twoTransfers({ version, reverse: true })),
      /Insufficient/,
    );
  }
});

test("a v2 transfer includes its signed priority fee in the payer debit", () => {
  const { secretKey, publicKey } = ed25519.keygen();
  const message = Buffer.concat([
    Buffer.of(130, 1, 0, 1, 3, 0, 0, 0),
    Buffer.alloc(32, 7),
    Buffer.of(1, 3),
    publicKey,
    Buffer.alloc(32, 8),
    Buffer.alloc(32),
    Buffer.of(37, 0, 0, 0, 0, 0, 0, 0),
    Buffer.of(2, 2, 12, 0, 0, 1),
    transfer(1_000_000),
  ]);
  let wire;
  try {
    wire = Buffer.concat([
      message,
      Buffer.of(0),
      ed25519.sign(message, secretKey),
    ]);
  } finally {
    secretKey.fill(0);
  }
  const record = {
    version: 2,
    slot: 100,
    transaction: [wire.toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 5037,
      // The signed mask declares only a priority fee. The absent limit
      // decodes to zero but does not impose a zero-unit budget.
      computeUnitsConsumed: 150,
      loadedAccountsDataSize: 149,
      preBalances: [2_000_000, 0, 1],
      postBalances: [994_963, 1_000_000, 1],
    },
  };
  assert.equal(offline(record).balanceReplayVerified, true);
  record.meta.fee = 5000;
  record.meta.postBalances[0] += 37;
  assert.throws(() => offline(record), /Unexpected transfer fee/);
});

test("loaded keys must match the v0 table counts and remain record claims", () => {
  const record = twoTransfers({ lookup: true });
  const result = offline(record);
  assert.equal(result.verification, "reported-only");
  assert.equal(result.balanceReplayVerified, false);
  assert.equal(
    result.accountDeltas[3].address,
    record.meta.loadedAddresses.writable[0],
  );
  assert.match(result.limits.join(" "), /Lookup/);
  record.meta.loadedAddresses.writable[0] = result.accountDeltas[0].address;
  assert.throws(() => offline(record), /Duplicate/);
  record.meta.loadedAddresses.writable = [];
  assert.throws(() => offline(record), /Lookup/);
});

test("execution rejects meta.error even with matching balances and signatures", () => {
  for (const source of [payment.migration, archived, payment.record, swap.record]) {
    const original = offline(source);
    const record = structuredClone(source);
    delete record.meta.status;
    assert.deepEqual(offline(record), original);
    for (const error of [null, { message: "private provider text" }]) {
      record.meta.error = error;
      const file = Buffer.from(JSON.stringify(record));
      const decoded = parseReadinessRecord(file);
      assert.deepEqual(Buffer.from(decoded.wire), bytes(source));
      assert.throws(() => verifyReadinessExecution(decoded.wire, decoded.record), {
        message: "Invalid transaction metadata.",
      });
    }
    delete record.meta.error;
    Object.defineProperty(record.meta, "error", { value: null });
    assert.throws(() => offline(record));
  }
});

test("a failed execution charges only a fee and never reports successful transfers", () => {
  const record = structuredClone(payment.record);
  const err = { InstructionError: [0, { Custom: 1 }] };
  Object.assign(record.meta, {
    err,
    status: { Err: err },
    postBalances: [1995000, 0, 1],
    computeUnitsConsumed: 20_001,
    loadedAccountsDataSize: 65_537,
  });
  const result = offline(record);
  assert.equal(result.execution, "failed");
  assert.equal(result.verification, "reported-only");
  assert.deepEqual(result.transfers, []);
  assert.equal(result.balanceReplayVerified, false);
  record.meta.postBalances = payment.record.meta.postBalances;
  assert.throws(() => offline(record), /Failed/);
});

test("strict record checks reject malformed records, changed balances, side effects and unsafe JSON integers", () => {
  const wire = bytes(payment.record);
  for (const change of [
    (r) => (r.slot = -1),
    (r) => (r.version = "legacy"),
    (r) => (r.transactionId = swap.transactionId),
    (r) => (r.transaction[0] = swap.record.transaction[0]),
    (r) => (r.transaction[1] = "base58"),
    (r) => r.transaction.push(0),
    (r) => (r.meta.status = { Ok: null, Err: null }),
    (r) => (r.meta.err = "InvalidAccountData"),
    (r) => delete r.meta.err,
    (r) => (r.meta.computeUnitsConsumed = 1.5),
    (r) => (r.meta.fee = "5000"),
    (r) => (r.meta.preBalances[0] = 2 ** 53),
    (r) => (r.meta.postBalances[0] = -1),
    (r) => r.meta.postBalances.pop(),
    (r) => (r.meta.innerInstructions = [{}]),
    (r) => (r.meta.postTokenBalances = [{}]),
    (r) => r.meta.postBalances[1]++,
    (r) => {
      r.meta.postBalances[0]--;
      r.meta.fee++;
    },
    (r) => {
      r.meta.postBalances[0]--;
      r.meta.postBalances[1]++;
    },
    (r) => {
      r.meta.postBalances[0]--;
      r.meta.postBalances[2]++;
    },
  ]) {
    const changed = structuredClone(payment.record);
    change(changed);
    assert.throws(
      () => verifyReadinessExecution(wire, changed),
      undefined,
      change.toString(),
    );
  }
  assert.throws(() => verifyReadinessExecution(wire, null));
  wire[wire.length - 1] ^= 1;
  assert.throws(() => verifyReadinessExecution(wire, payment.record));
});

test("live lookup only sends the locally verified ID after pinning and matches the exact immutable wire", async () => {
  let network = payment.genesisHash;
  let response = payment.record;
  const calls = [];
  const wire = bytes(payment.record);
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    const { method, params, jsonrpc, id } = JSON.parse(init.body);
    calls.push(method);
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return Response.json({ id, jsonrpc, result: network });
    }
    assert.equal(method, "getTransaction");
    assert.deepEqual(params, [
      payment.transactionId,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 2,
      },
    ]);
    return Response.json({ id, jsonrpc, result: response });
  });
  const pending = fetchReadinessExecution(wire);
  wire.fill(0);
  const { report, record } = await pending;
  assert.deepEqual(record, payment.record);
  assert.equal(report.source, "edgenet");
  assert.equal(report.rpcFinalized, true);
  assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
  const valid = bytes(payment.record);
  network = "wrong";
  await assert.rejects(fetchReadinessExecution(valid), /genesis/);
  assert.equal(calls.length, 3);
  network = payment.genesisHash;
  response = null;
  await assert.rejects(fetchReadinessExecution(valid), {
    code: "QAVVI_NOT_FINALIZED",
  });
  response = swap.record;
  await assert.rejects(fetchReadinessExecution(valid), /mismatch/);
  response = { ...payment.record, signature: swap.transactionId };
  await assert.rejects(fetchReadinessExecution(valid), /mismatch/);
  response = { ...payment.record, result: null };
  await assert.rejects(fetchReadinessExecution(valid), /envelope/);
  response = { ...payment.record, transactionIndex: "0" };
  await assert.rejects(fetchReadinessExecution(valid), /transaction index/);
  await assert.rejects(lookupEdgenetExecution(payment.transactionId), /transaction index/);
  response = structuredClone(payment.record);
  response.meta.computeUnitsConsumed = 20_001;
  await assert.rejects(fetchReadinessExecution(valid), /signed compute limit/);
  await assert.rejects(lookupEdgenetExecution(payment.transactionId), /signed compute limit/);
  delete response.meta.computeUnitsConsumed;
  response.meta.loadedAccountsDataSize = 65_537;
  await assert.rejects(fetchReadinessExecution(valid), /signed byte limit/);
  await assert.rejects(lookupEdgenetExecution(payment.transactionId), /signed byte limit/);
});

test("unsigned wires, endpoint overrides and cancellation fail closed", async () => {
  const wire = bytes(payment.migration);
  await assert.rejects(
    fetchReadinessExecution(wire, { rpc: "https://example.invalid" }),
  );
  await assert.rejects(
    fetchReadinessExecution(wire, { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
  const invalid = Buffer.from(wire);
  invalid.fill(0, 1, 65);
  await assert.rejects(fetchReadinessExecution(invalid));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const controller = new AbortController();
  globalThis.fetch.mock.mockImplementation(async (_, init) => {
    const { id, jsonrpc } = JSON.parse(init.body);
    controller.abort();
    assert.equal(init.signal.aborted, true);
    return Response.json({ jsonrpc, id, result: payment.genesisHash });
  });
  await assert.rejects(
    fetchReadinessExecution(wire, { signal: controller.signal }),
    { name: "AbortError" },
  );
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test("ID discovery accepts canonical identifiers only and verifies the returned signatures and ID", async () => {
  for (const bad of [
    "",
    null,
    42,
    "0".repeat(63),
    "11",
    "1".repeat(63),
    payment.transactionId.toUpperCase(),
    " " + payment.transactionId,
    "https://example.invalid",
    bs58.encode(Buffer.alloc(63, 1)),
    bs58.encode(Buffer.alloc(65, 1)),
    "a".repeat(200),
  ]) {
    await assert.rejects(lookupEdgenetExecution(bad), /canonical/);
  }
  await assert.rejects(
    lookupEdgenetExecution(payment.transactionId, {
      signal: AbortSignal.abort(),
    }),
    { name: "AbortError" },
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  let requested, response;
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    const { jsonrpc, id, method, params } = JSON.parse(init.body);
    if (method === "getGenesisHash")
      return Response.json({ jsonrpc, id, result: payment.genesisHash });
    assert.equal(method, "getTransaction");
    assert.deepEqual(params, [
      requested,
      {
        encoding: "base64",
        commitment: "finalized",
        maxSupportedTransactionVersion: 2,
      },
    ]);
    return Response.json({ jsonrpc, id, result: response });
  });
  for ([requested, response] of [
    [payment.migrationId, payment.migration],
    [payment.transactionId, payment.record],
    [swap.transactionId, swap.record],
  ]) {
    const result = await lookupEdgenetExecution(requested);
    assert.equal(result.report.source, "edgenet");
    assert.equal(result.report.transactionId, requested);
    assert.deepEqual(result.record, response);
    assert.ok(bytes(response).equals(result.wire));
  }
  requested = payment.transactionId;
  await assert.rejects(lookupEdgenetExecution(requested), /ID mismatch/);
  response = structuredClone(payment.record);
  const wire = bytes(response);
  wire[wire.length - 1] ^= 1;
  response.transaction[0] = wire.toString("base64");
  await assert.rejects(lookupEdgenetExecution(requested));
  response = structuredClone(payment.record);
  response.meta.postBalances[1]++;
  await assert.rejects(lookupEdgenetExecution(requested), /reconcile/);
});

test("network exceptions and custom cancellation reasons never leak into diagnostics", async () => {
  globalThis.fetch.mock.mockImplementation(async () => {
    throw Error("untrusted private text");
  });
  await assert.rejects(lookupEdgenetExecution(swap.transactionId), {
    message: "Could not read the pinned Edgenet RPC.",
  });
  await assert.rejects(
    fetchReadinessExecution(bytes(payment.record), {
      signal: AbortSignal.abort("untrusted private text"),
    }),
    { name: "AbortError", message: "Edgenet lookup canceled." },
  );
});
