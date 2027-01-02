import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import {
  matchedSolSenderScheme,
  matchesSolTransfer,
} from "../src/capsules/readiness-execution.js";
import {
  assessReadiness,
  fetchReadinessExecution,
  signedBytesFromRecord,
  verifyReadinessExecution,
  verifyReadinessTransferBudget,
  verifyReadinessTransferPair,
} from "qavvi-agent-kit/solana/readiness";

const load = (name) =>
  JSON.parse(readFileSync(new URL("../" + name, import.meta.url)));
const run = load("benchmarks/edgenet-001.json");
const [classic, native] = run.attempts;
const wire = signedBytesFromRecord(classic.record);
const terms = Object.freeze({
  sender: classic.sender,
  recipient: run.recipient,
  lamports: String(run.lamports),
});
const mixed = load("tests/interop/solana-kit/fixtures/mixed.json");
const sponsored = {
  sender: "Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew",
  recipient: "79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML",
  lamports: "1",
};

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected RPC request"),
  );
});

const budget = {
  expectedFeePayer: classic.sender,
  expectedSolTransfer: terms,
  maxFeeLamports: "5000",
};

test("two SOL observations must replay the same pinned order and absolute balances", () => {
  for (const example of [classic, native]) {
    const { record, sender } = example;
    const input = signedBytesFromRecord(record);
    const policy = { ...budget, expectedFeePayer: sender, expectedSolTransfer: { ...terms, sender } };
    const pair = (reference, pins = policy) =>
      verifyReadinessTransferPair(input, record, reference, pins);
    const reference = structuredClone(record);
    reference.meta.logMessages = ["provider text"];
    const report = pair(reference);
    assert.deepEqual(report, {
      ...verifyReadinessTransferBudget(input, record, policy),
      transactionIndex: record.transactionIndex,
      solReferenceMatched: true,
      independentSourcesVerified: false,
    });
    assert.equal(report.rpcFinalized, false);
    assert.ok(Object.isFrozen(report));
    assert.throws(() => pair(reference, { ...policy, maxFeeLamports: "4999" }));
    assert.throws(() => pair(reference, { ...policy, expectedFeePayer: run.recipient }));
    assert.throws(() => pair(reference, { ...policy, expectedSolTransfer: { ...terms, lamports: "1" } }));
    assert.throws(() => pair(undefined));
    for (const change of [
      r => { r.slot++; },
      r => { r.transactionIndex++; },
      r => { r.transactionIndex = null; },
      r => { delete r.meta.computeUnitsConsumed; },
      r => { r.meta.computeUnitsConsumed++; },
      r => { r.meta.loadedAccountsDataSize++; },
      r => { delete r.meta.loadedAccountsDataSize; },
      r => { r.meta.preBalances[0]++; r.meta.postBalances[0]++; },
      r => { r.meta.preBalances[1]++; r.meta.postBalances[1]++; },
    ]) {
      const other = structuredClone(record);
      change(other);
      assert.equal(verifyReadinessTransferBudget(input, other, policy).balanceReplayVerified, true);
      assert.throws(() => pair(other), /disagree/);
      assert.throws(() => verifyReadinessTransferPair(input, other, reference, policy), /disagree/);
    }
  }
});

test("unknown positions, compute counts and byte counts agree but zero is a reported value", () => {
  const first = structuredClone(classic.record);
  delete first.transactionIndex;
  delete first.meta.computeUnitsConsumed;
  delete first.meta.loadedAccountsDataSize;
  const next = structuredClone(first);
  next.transactionIndex = null;
  next.meta.computeUnitsConsumed = null;
  next.meta.loadedAccountsDataSize = null;
  const pair = () => verifyReadinessTransferPair(wire, first, next, budget);
  assert.equal(pair().transactionIndex, null);
  assert.equal(pair().computeUnitsConsumed, null);
  next.transactionIndex = 0;
  assert.throws(pair, /disagree/);
  first.transactionIndex = 0;
  next.meta.computeUnitsConsumed = 0;
  assert.throws(pair, /disagree/);
  first.meta.computeUnitsConsumed = 0;
  next.meta.loadedAccountsDataSize = 0;
  assert.throws(pair, /disagree/);
  first.meta.loadedAccountsDataSize = 0;
  assert.equal(pair().transactionIndex, 0);
  assert.equal(pair().computeUnitsConsumed, 0);
});

test("a pair requires exact signature bytes and successful replay even for a sponsored message", () => {
  const [first, second] = mixed;
  const input = Buffer.from(first.wireBase64, "base64");
  const policy = { expectedFeePayer: first.payer, expectedSolTransfer: sponsored, maxFeeLamports: "10000" };
  const snapshot = row => ({
    slot: 1, version: 2, transaction: [row.wireBase64, "base64"],
    meta: { fee: 10000, err: null, preBalances: [20000, 5, 0, 1], postBalances: [10000, 4, 1, 1] },
  });
  const compare = (a, b) => verifyReadinessTransferPair(input, a, b, policy);
  const original = snapshot(first);
  assert.equal(compare(original, snapshot(first)).transferBudget.sponsored, true);
  assert.throws(() => compare(original, snapshot(second)), /signed bytes/);
  const failed = snapshot(first);
  failed.meta.err = "AccountNotFound";
  failed.meta.postBalances = [10000, 5, 0, 1];
  assert.throws(() => compare(original, failed));
  assert.throws(() => compare(failed, snapshot(first)));
  assert.throws(() => compare(failed, structuredClone(failed)));
});

test("a replayed direct transfer must match the fee ceiling as well as the order", () => {
  const check = (pins) => verifyReadinessTransferBudget(wire, classic.record, pins);
  const report = check(budget);
  const { transferBudget, ...old } = report;
  assert.deepEqual(old, verifyReadinessExecution(wire, classic.record));
  assert.throws(() => verifyReadinessTransferBudget(
    wire, { ...classic.record, transactionIndex: false }, budget,
  ));
  assert.equal(report.rpcFinalized, false);
  assert.ok(Object.isFrozen(report) && Object.isFrozen(transferBudget));
  assert.deepEqual(transferBudget, {
    sponsored: false,
    feePayerDebitLamports: "1005000",
    senderDebitLamports: "1005000",
    feeWithinLimit: true,
  });
  assert.throws(() => check({ ...budget, maxFeeLamports: "4999" }), /fee ceiling/);
  assert.deepEqual(check({ ...budget, maxFeeLamports: "18446744073709551615" }), report);
  for (const maxFeeLamports of [
    5000, undefined, "0", "05000", "5e3", "5000 ", "-1", "18446744073709551616",
  ]) assert.throws(() => check({ ...budget, maxFeeLamports }));
  for (const change of [
    { expectedFeePayer: native.sender }, { extra: true },
    { expectedSolTransfer: undefined },
    { expectedSolTransfer: { ...terms, lamports: "1000001" } },
  ]) assert.throws(() => check({ ...budget, ...change }));
  let reads = 0;
  assert.throws(() => check({ ...budget, get maxFeeLamports() { reads++; return "5000"; } }));
  assert.throws(() => check(Object.create(budget)));
  assert.equal(reads, 0);
  assert.throws(() => verifyReadinessTransferBudget(wire, run.funding.record, budget));
  const other = signedBytesFromRecord(run.funding.record);
  assert.throws(() => verifyReadinessTransferBudget(other, run.funding.record, budget));
  assert.throws(() => verifyReadinessTransferBudget(wire, undefined, budget));
});

test("a separate sponsor pays only the fee and a fee-only failure is insufficient", () => {
  // Synthetic balance snapshots over the existing signed mixed-signer fixture.
  const { payer, wireBase64 } = mixed[0];
  const input = Buffer.from(wireBase64, "base64");
  const pins = {
    expectedFeePayer: payer, expectedSolTransfer: sponsored, maxFeeLamports: "10000",
  };
  const check = (overrides, policy = pins) =>
    verifyReadinessTransferBudget(input, {
      slot: 1, version: 2, transaction: [wireBase64, "base64"],
      meta: {
        fee: 10000, err: null,
        preBalances: [2000000, 2000000, 2000000, 1],
        postBalances: [1990000, 1999999, 2000001, 1],
        ...overrides,
      },
    }, policy);
  assert.deepEqual(check().transferBudget, {
    sponsored: true, feePayerDebitLamports: "10000", senderDebitLamports: "1",
    feeWithinLimit: true,
  });
  assert.throws(() => check({}, { ...pins, maxFeeLamports: "9999" }), /fee ceiling/);
  assert.throws(() => check({}, { ...pins, expectedFeePayer: sponsored.sender }));
  assert.throws(() => check({ fee: 5000, postBalances: [1995000, 1999999, 2000001, 1] }));
  assert.throws(() => check({ postBalances: [1999999, 1990000, 2000001, 1] }));
  assert.throws(() => check({
    err: "AccountNotFound", postBalances: [1990000, 2000000, 2000000, 1],
  }), /successful direct SOL/);
});

test("Edgenet validates and captures order and fee policy before any read", async () => {
  const input = signedBytesFromRecord(native.record);
  const pins = {
    expectedFeePayer: native.sender,
    expectedSolTransfer: { ...terms, sender: native.sender },
    maxFeeLamports: "4999",
  };
  for (const transferBudget of [undefined, null, budget, { ...pins, maxFeeLamports: "" }])
    await assert.rejects(fetchReadinessExecution(input, { transferBudget }));
  let reads = 0;
  await assert.rejects(fetchReadinessExecution(input, {
    get transferBudget() { reads++; return pins; },
  }));
  await assert.rejects(fetchReadinessExecution(input, Object.create({ transferBudget: pins })));
  assert.equal(reads, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  globalThis.fetch.mock.mockImplementation(async (_, init) => {
    const { id, jsonrpc, method } = JSON.parse(init.body);
    const result = method === "getGenesisHash" ? run.genesisHash : native.record;
    return Response.json({ id, jsonrpc, result });
  });
  const pending = fetchReadinessExecution(input, { transferBudget: pins });
  pins.maxFeeLamports = "5000";
  await assert.rejects(pending, /fee ceiling/);
  const accepted = fetchReadinessExecution(input, { transferBudget: pins });
  pins.expectedSolTransfer.lamports = "1";
  input.fill(0);
  const { report } = await accepted;
  assert.equal(report.transferBudget.feeWithinLimit, true);
  assert.equal(report.source, "edgenet");
  assert.equal(globalThis.fetch.mock.callCount(), 4);
});

test("two valid transfers with the same payer and size require different payment terms", () => {
  const other = signedBytesFromRecord(run.funding.record);
  const payer = { expectedFeePayer: classic.sender };
  assert.equal(other.length, wire.length);
  for (const [input, record] of [
    [wire, classic.record],
    [other, run.funding.record],
  ]) {
    assert.ok(assessReadiness(input, payer).passesPolicy);
    assert.ok(verifyReadinessExecution(input, record).balanceReplayVerified);
  }
  const expected = { ...payer, expectedSolTransfer: terms };
  const result = assessReadiness(wire, expected);
  assert.deepEqual(result.policy.expectedSolTransfer, terms);
  assert.equal(result.passesPolicy, true);
  assert.equal(Object.hasOwn(result, "execution"), false);
  assert.throws(
    () => assessReadiness(other, expected),
    /expected SOL transfer/,
  );
  for (const change of [
    { sender: native.sender },
    { recipient: native.sender },
    { lamports: "1000001" },
    { sender: terms.recipient, recipient: terms.sender },
  ]) {
    assert.throws(
      () =>
        assessReadiness(wire, {
          expectedSolTransfer: { ...terms, ...change },
        }),
      /expected SOL transfer/,
    );
  }
});

test("check signed v0 and v2 instructions independently of replay, ID, scheme and size", () => {
  const raw = load("examples/solana/public-payment/transaction.json");
  const mainnet = signedBytesFromRecord(raw);
  const expectedSolTransfer = {
    sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
    recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
    lamports: "47729801",
  };
  const report = assessReadiness(mainnet, {
    expectedSolTransfer,
    requireMlDsa44: true,
    requireMlDsa44Sender: true,
  });
  assert.deepEqual(report.issues, ["ed25519-present"]);
  assert.equal(report.solSenderScheme, "Ed25519");
  const senderOnly = assessReadiness(mainnet, {
    expectedSolTransfer,
    requireMlDsa44Sender: true,
    signerPlan: ["ML-DSA-44"],
  });
  assert.deepEqual(senderOnly.issues, ["sender-not-ml"]);
  assert.deepEqual(report.policy.expectedSolTransfer, expectedSolTransfer);
  const input = signedBytesFromRecord(native.record);
  const controls = {
    expectedSolTransfer: { ...terms, sender: native.sender },
    expectedTransactionId: native.transactionId,
    requireMlDsa44: true,
  };
  assert.ok(assessReadiness(input, controls).passesPolicy);
  assert.throws(() =>
    assessReadiness(input, {
      ...controls,
      expectedTransactionId: classic.transactionId,
    }),
  );
  assert.deepEqual(
    assessReadiness(input, { ...controls, minFreeBytes: 8192 }).issues,
    ["insufficient-room"],
  );
  input[input.length - 1] ^= 1;
  assert.throws(() =>
    assessReadiness(input, {
      expectedSolTransfer: controls.expectedSolTransfer,
    }),
  );
});

test("a sponsored transfer binds the sender separately from the fee payer across lifetimes", () => {
  for (const { wireBase64, payer } of mixed) {
    const bytes = Buffer.from(wireBase64, "base64");
    const pins = { expectedFeePayer: payer, expectedSolTransfer: sponsored };
    const result = assessReadiness(bytes, {
      ...pins,
      requireMlDsa44Payer: true,
    });
    assert.equal(result.passesPolicy, true);
    assert.deepEqual(result.policy.expectedSolTransfer, sponsored);
    assert.throws(
      () =>
        assessReadiness(bytes, { ...pins, expectedFeePayer: sponsored.sender }),
      /fee payer/,
    );
    assert.throws(
      () =>
        assessReadiness(bytes, {
          ...pins,
          expectedSolTransfer: { ...sponsored, sender: payer },
        }),
      /expected SOL transfer/,
    );
  }
});

test("an ML sponsor and a two-ML plan cannot satisfy the SOL sender policy", () => {
  for (const { wireBase64, payer } of mixed) {
    const bytes = Buffer.from(wireBase64, "base64");
    const policy = {
      expectedFeePayer: payer,
      requireMlDsa44Payer: true,
      signerPlan: ["ML-DSA-44", "ML-DSA-44"],
    };
    const unpinned = assessReadiness(bytes, policy);
    assert.equal(Object.hasOwn(unpinned, "solSenderScheme"), false);
    assert.equal(Object.hasOwn(unpinned.policy, "requireMlDsa44Sender"), false);
    const order = { ...policy, expectedSolTransfer: sponsored };
    const matched = assessReadiness(bytes, order);
    assert.equal(matched.passesPolicy, true);
    assert.equal(matched.solSenderScheme, "Ed25519");
    assert.equal(matched.inspection.feePayerScheme, "ML-DSA-44");
    assert.equal(matched.signerPlan.mlDsa44, 2);
    const strict = { ...order, requireMlDsa44Sender: true };
    const failed = assessReadiness(bytes, strict);
    assert.equal(failed.passesPolicy, false);
    assert.equal(failed.policy.requireMlDsa44Sender, true);
    assert.equal(failed.solSenderScheme, "Ed25519");
    assert.deepEqual(failed.issues, ["sender-not-ml"]);
    assert.deepEqual(
      assessReadiness(bytes, { ...strict, minFreeBytes: 529 }).issues,
      ["insufficient-room", "sender-not-ml"],
    );
    assert.throws(
      () => assessReadiness(bytes, {
        ...strict, expectedSolTransfer: { ...sponsored, sender: payer },
      }),
      /expected SOL transfer/,
    );
  }
});

test("when one signer pays and sends, both role requirements check that signature", () => {
  const strict = { expectedSolTransfer: terms, requireMlDsa44Sender: true };
  const ed = assessReadiness(wire, strict);
  assert.equal(ed.solSenderScheme, "Ed25519");
  assert.deepEqual(ed.issues, ["sender-not-ml"]);
  const both = { ...strict, requireMlDsa44Payer: true };
  assert.deepEqual(assessReadiness(wire, both).issues, [
    "payer-not-ml", "sender-not-ml",
  ]);
  assert.deepEqual(
    assessReadiness(wire, { ...both, requireMlDsa44: true }).issues,
    ["ed25519-present"],
  );
  const ml = assessReadiness(signedBytesFromRecord(native.record), {
    ...strict, expectedSolTransfer: { ...terms, sender: native.sender },
  });
  assert.equal(ml.passesPolicy, true);
  assert.equal(ml.solSenderScheme, "ML-DSA-44");
  assert.equal(Object.hasOwn(ml, "execution"), false);
});

test("the sender requirement needs an approved order and a captured boolean", () => {
  for (const requireMlDsa44 of [true, false])
    assert.throws(
      () => assessReadiness(wire, { requireMlDsa44Sender: true, requireMlDsa44 }),
      /expected SOL transfer/,
    );
  const optional = assessReadiness(wire, { requireMlDsa44Sender: false });
  assert.equal(optional.policy.requireMlDsa44Sender, false);
  assert.equal(Object.hasOwn(optional, "solSenderScheme"), false);
  let reads = 0;
  const key = "requireMlDsa44Sender";
  const pin = { expectedSolTransfer: terms };
  for (const policy of [
    ...[1, null, undefined, "false", ""].map(value => ({ ...pin, [key]: value })),
    Object.assign(Object.create({ [key]: true }), pin),
    Object.defineProperty({ ...pin }, key, { value: false }),
    { ...pin, get requireMlDsa44Sender() { reads++; return false; } },
  ]) assert.throws(() => assessReadiness(wire, policy), /readiness policy/);
  assert.equal(reads, 0);
  const mutable = {
    ...pin,
    requireMlDsa44Sender: true,
    get minFreeBytes() {
      this.requireMlDsa44Sender = false;
      return 0;
    },
  };
  assert.deepEqual(assessReadiness(wire, mutable).issues, ["sender-not-ml"]);
  assert.equal(mutable.requireMlDsa44Sender, false);
});

test("one matching payment leg in a swap or a v1 gate is insufficient", () => {
  const swap = load("examples/solana/edgenet-ml-dsa-swap.json").record;
  const paymentLeg = verifyReadinessExecution(signedBytesFromRecord(swap), swap)
    .transfers[0];
  assert.ok(paymentLeg);
  const gate = load("examples/quantum-readiness/evidence/rpc/04-gate.json");
  const gateLeg = {
    sender: "96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH",
    recipient: "5K8dfdtpVrpQJXY7bgZD93e1RHibKb6Fei3s93EUaVuN",
    lamports: "2000000",
  };
  for (const [record, expectedSolTransfer] of [
    [swap, paymentLeg],
    [gate, gateLeg],
  ]) {
    assert.throws(
      () =>
        assessReadiness(signedBytesFromRecord(record), { expectedSolTransfer }),
      /expected SOL transfer/,
    );
  }
});

// Layout-only cases. Editing a real wire here would fail its signature first.
test("direct transfer matching checks static privileges, exact opcode and all 64 amount bits", () => {
  const tx = assessReadiness(
    Buffer.from(mixed[0].wireBase64, "base64"),
  ).inspection;
  const [ix] = tx.instructions;
  const withInstruction = (overrides) => ({
    ...tx,
    instructions: [{ ...ix, ...overrides }],
  });
  assert.equal(matchesSolTransfer(tx, sponsored), true);
  // Synthetic reversed roles only. The signed fixture has an ML payer.
  const reversed = {
    ...tx,
    feePayerScheme: "Ed25519",
    signers: [
      { ...tx.signers[0], scheme: "Ed25519" },
      { ...tx.signers[1], scheme: "ML-DSA-44" },
    ],
  };
  assert.equal(matchedSolSenderScheme(reversed, sponsored), "ML-DSA-44");
  assert.equal(matchedSolSenderScheme(reversed, terms), undefined);
  for (const layout of [
    { ...tx, lookupCount: 1 },
    { ...tx, unresolvedAccountCount: 1 },
    { ...tx, accountKeys: [...tx.accountKeys, terms.sender] },
    { ...tx, writableAccountIndices: [0, 2] },
    { ...tx, writableAccountIndices: [0, 1] },
    { ...tx, writableAccountIndices: [0, 1, 2, 3] },
    { ...tx, instructions: [ix, ix] },
    withInstruction({ accountIndices: [0, 2] }),
    withInstruction({ accountIndices: [1, 2, 0] }),
    withInstruction({ programId: terms.sender }),
    withInstruction({ dataBase64: "AwAAAAEAAAAAAAAA" }),
    withInstruction({ dataBase64: ix.dataBase64 + "AA==" }),
  ])
    assert.equal(matchesSolTransfer(layout, sponsored), false);
  const data = Buffer.from(ix.dataBase64, "base64");
  data.writeBigUInt64LE(9007199254740993n, 4);
  const large = withInstruction({ dataBase64: data.toString("base64") });
  const match = (lamports) =>
    matchesSolTransfer(large, { ...sponsored, lamports });
  assert.equal(match("9007199254740993"), true);
  assert.equal(match("9007199254740992"), false);
});

test("transfer terms are exact own data fields captured before any policy getters", () => {
  let called = false;
  function get() {
    called = true;
    return terms;
  }
  const withGetter = Object.defineProperty({ ...terms }, "sender", { get });
  const inherited = Object.create({ expectedSolTransfer: terms });
  assert.throws(() => assessReadiness(wire, inherited));
  assert.throws(() =>
    assessReadiness(
      wire,
      Object.defineProperty({}, "expectedSolTransfer", { get }),
    ),
  );
  for (const expectedSolTransfer of [
    undefined,
    null,
    1,
    [],
    Object.create(terms),
    withGetter,
    { ...terms, extra: true },
    { ...terms, [Symbol()]: false },
    { ...terms, sender: undefined },
    { ...terms, recipient: "1".repeat(32) },
    { ...terms, recipient: terms.sender },
    ...[
      undefined,
      null,
      1000000,
      1000000n,
      "01000000",
      "0",
      "1e6",
      "1000000.0",
      "1000000\n",
      "18446744073709551616",
    ].map((lamports) => ({ ...terms, lamports })),
  ])
    assert.throws(() => assessReadiness(wire, { expectedSolTransfer }));
  assert.equal(called, false);
  const mutable = { ...terms, lamports: "2" };
  assert.throws(
    () =>
      assessReadiness(wire, {
        expectedSolTransfer: mutable,
        get minFreeBytes() {
          mutable.lamports = terms.lamports;
          return 0;
        },
      }),
    /expected SOL transfer/,
  );
  assert.equal(mutable.lamports, terms.lamports);
  const checked = assessReadiness(wire, { expectedSolTransfer: mutable });
  mutable.lamports = "42";
  assert.deepEqual(checked.policy.expectedSolTransfer, terms);
});
