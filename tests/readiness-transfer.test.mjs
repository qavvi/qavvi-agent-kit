import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { matchesSolTransfer } from "../src/capsules/readiness-execution.js";
import {
  assessReadiness,
  signedBytesFromRecord,
  verifyReadinessExecution,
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
  });
  assert.deepEqual(report.issues, ["ed25519-present"]);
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
