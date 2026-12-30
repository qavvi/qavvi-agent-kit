import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  signedBytesFromRecord,
  inspectReadiness,
} from "qavvi-agent-kit/solana/readiness";
import {
  readVectorCheckpoint,
  readVectorCheckpointInWindow,
  inspectVectorAuthorization,
  verifyVectorRotation,
  verifyVectorHistory,
  compareVectorRotation,
} from "qavvi-agent-kit/solana/vector";
import { findPda } from "../src/capsules/wire.js";

const path = (name) => fileURLToPath(new URL(name, import.meta.url));
const fixture = (name) => path("./fixtures/vector-history/" + name + ".json");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const devnet = (name) => read(path("./fixtures/vector/" + name + ".json"));
const tx = (name) => signedBytesFromRecord(devnet(name));
const state = read(fixture("state"));
const policy = read(fixture("policy"));
const names = ["swap", "before", "change", "after"];
const wires = names.map((n) => signedBytesFromRecord(read(fixture(n))));
const [swap, before, change, after] = wires;
const msg = (wire) => inspectVectorAuthorization(wire).message;
const rotationState = {
  ...state,
  falcon: { ...state.falcon, previousNonce: msg(swap) },
};
const verify = (pins = state, rules = policy) =>
  verifyVectorHistory(...wires, pins, rules);
const run = (...args) =>
  spawnSync(process.execPath, [path("../cli/vector.mjs"), ...args], {
    encoding: "utf8",
  });
beforeEach((t) =>
  t.mock.method(globalThis, "fetch", () => assert.fail("Network access")),
);

test("offline Vector Kit chain binds four authorized operations, including both vault payouts", () => {
  const copy = structuredClone(state);
  const report = verify(copy);
  assert.deepEqual(copy, state);
  assert.equal(report.swapBound, true);
  assert.equal(report.swap.transactionId, inspectReadiness(swap).transactionId);
  assert.equal(report.swap.inputLamports, policy.swap.maxInputLamports);
  assert.equal(report.swap.minimumOutputUnits, policy.swap.minOutputUnits);
  const rotation = verifyVectorRotation(
    before,
    change,
    after,
    rotationState,
    policy.rotation,
  );
  const { swapBound, swap: trade, ...rest } = report;
  assert.deepEqual(rest, rotation);
  assert.equal(rotation.from, "XMSS");
  assert.equal(rotation.to, "ML-DSA-44");
  assert.equal(rotation.feePayerScheme, "Ed25519");
  assert.equal(rotation.rotationId, inspectReadiness(change).transactionId);
  for (const key of [
    "signaturesChecked",
    "rotationBound",
    "paymentsBound",
    "policyMatched",
  ])
    assert.equal(rotation[key], true);
  for (const key of [
    "priorStateVerified",
    "executionVerified",
    "finalityVerified",
  ])
    assert.equal(rotation[key], false);
  for (const [name, wire] of [
    ["before", before],
    ["after", after],
  ]) {
    assert.deepEqual(report[name], {
      ...policy.rotation[name],
      transactionId: inspectReadiness(wire).transactionId,
    });
  }
});

test("missing, stale and substituted checkpoints cannot silently downgrade to signature comparison", () => {
  for (const k of ["falcon", "xmss", "replacement"]) {
    const absent = structuredClone(state);
    delete absent[k];
    assert.throws(() => verify(absent));
    for (const patch of [
      { previousNonce: policy.rotation.settings },
      { vector: policy.rotation.vault },
      { publicKeyBase64: "" },
      { scheme: "other" },
      { extra: true },
    ]) {
      assert.throws(() => verify({ ...state, [k]: { ...state[k], ...patch } }));
    }
  }
  for (const previousNonce of [
    msg(before),
    msg(change),
    state.xmss.previousNonce,
  ]) {
    assert.throws(
      () =>
        verify({
          ...state,
          replacement: { ...state.replacement, previousNonce },
        }),
      /checkpoint/,
    );
  }
  for (const minimumLeaf of [1, 256, -1, 0.5, "0"])
    assert.throws(() =>
      verify({ ...state, xmss: { ...state.xmss, minimumLeaf } }),
    );
  assert.throws(
    () => verifyVectorRotation(before, change, after, state, policy.rotation),
    /prior state/,
  );
  assert.throws(() => verify(rotationState), /prior state/);
  assert.throws(() =>
    verifyVectorHistory(swap, after, change, before, state, policy),
  );
  assert.throws(() =>
    verifyVectorHistory(swap, before, before, after, state, policy),
  );
  for (const i of wires.keys()) {
    const changed = wires.map((w) => w.slice());
    changed[i][changed[i].length - 1] ^= 1;
    assert.throws(
      () => verifyVectorHistory(...changed, state, policy),
      /Ed25519/,
    );
  }
});

test("require exact recipients, integer amounts, settings, payer, vault and swap rules", () => {
  const r = policy.rotation;
  for (const field of ["feePayer", "settings", "vault"]) {
    assert.throws(() =>
      verify(state, {
        ...policy,
        rotation: { ...r, [field]: state.falcon.vector },
      }),
    );
  }
  for (const key of ["before", "after"]) {
    for (const patch of [
      { recipient: r.vault },
      { lamports: 1 },
      { lamports: "0" },
      { lamports: "01" },
      { lamports: "22" },
      { memo: "test" },
    ]) {
      assert.throws(() =>
        verify(state, {
          ...policy,
          rotation: { ...r, [key]: { ...r[key], ...patch } },
        }),
      );
    }
  }
  assert.throws(() =>
    verify(state, {
      ...policy,
      swap: { ...policy.swap, maxInputLamports: "1" },
    }),
  );
  assert.throws(() => verify(state, { ...policy, unexpected: true }));
});

const archive = read(
  path("../examples/quantum-readiness/evidence/10-snapshot.json"),
);
const member = devnet("07-airlock-keys")[1].vector;
const observed = {
  context: { slot: Number(archive.slot) },
  value: archive.value[archive.addresses.indexOf(member)],
};
test("the actual archived devnet checkpoint is post-payment and cannot supply either missing initial nonce", () => {
  const pin = readVectorCheckpoint(observed, member);
  assert.deepEqual(pin, {
    ...devnet("08-proof-keys")[1],
    previousNonce: msg(tx("08-proof")),
  });
  const vault = [tx("07-airlock"), tx("08-rotation"), tx("08-proof")];
  const result = compareVectorRotation(...vault, devnet("07-airlock-keys"));
  assert.equal(result.paymentsBound, false);
  const wrong = {
    falcon: devnet("06-swap-prior")[0],
    xmss: devnet("08-rotation-prior")[0],
    replacement: pin,
  };
  const { feePayer, settings, vault: address } = result;
  const payout = ({ recipient, lamports }) => ({ recipient, lamports });
  const rules = {
    feePayer,
    settings,
    vault: address,
    before: payout(result.before),
    after: payout(result.after),
  };
  assert.throws(
    () =>
      verifyVectorHistory(tx("06-swap"), ...vault, wrong, {
        swap: devnet("06-swap-policy"),
        rotation: rules,
      }),
    /prior state/,
  );
});

test("a checkpoint window checks the observation slot, even when migration is in range", () => {
  const slot = observed.context.slot;
  const expected = readVectorCheckpoint(observed, member);
  const read = (bounds) =>
    readVectorCheckpointInWindow(observed, member, bounds);
  for (const bounds of [
    { firstSlot: slot, lastSlot: slot },
    { firstSlot: 1, lastSlot: slot },
    { firstSlot: slot, lastSlot: Number.MAX_SAFE_INTEGER },
  ])
    assert.deepEqual(read(bounds), expected);

  // This account was initialized at migration but read after the payment.
  assert.throws(
    () =>
      read({
        firstSlot: devnet("08-rotation").slot,
        lastSlot: devnet("08-proof").slot - 1,
      }),
    /slot window/,
  );
  assert.throws(
    () => read({ firstSlot: slot + 1, lastSlot: slot + 2 }),
    /slot window/,
  );
  const valid = { firstSlot: slot, lastSlot: slot };
  for (const bad of [
    undefined,
    null,
    [],
    {},
    { firstSlot: slot },
    { lastSlot: slot },
    { ...valid, extra: true },
    Object.create(valid),
    { firstSlot: slot, lastSlot: slot - 1 },
    { firstSlot: 0, lastSlot: slot },
    { firstSlot: 1.5, lastSlot: slot },
    { firstSlot: String(slot), lastSlot: slot },
    { firstSlot: slot, lastSlot: 2 ** 53 },
    { firstSlot: slot, lastSlot: Infinity },
  ])
    assert.throws(() => read(bad));
});

test("checkpoint metadata and account bytes come from the supplied data fields", () => {
  const read = (record) => readVectorCheckpoint(record, member);
  const expected = read(observed);
  for (const path of [
    "context",
    "context.slot",
    "value",
    "value.owner",
    "value.executable",
    "value.data",
    "value.data.0",
    "value.data.1",
    "value.space",
  ]) {
    const record = structuredClone(observed);
    const keys = path.split(".");
    const key = keys.pop();
    const target = keys.reduce((obj, field) => obj[field], record);
    const original = target[key];
    delete target[key];
    let reads = 0;
    const descriptor = {
      enumerable: true,
      get() {
        reads++;
        return original;
      },
    };
    const proto = Object.create(Object.getPrototypeOf(target));
    Object.defineProperty(proto, key, descriptor);
    Object.setPrototypeOf(target, proto);
    if (key === "space") assert.deepEqual(read(record), expected);
    else assert.throws(() => read(record), path);
    Object.defineProperty(target, key, descriptor);
    assert.throws(() => read(record), path);
    assert.equal(reads, 0, path);
  }
});

test("a checkpoint result cannot also be an RPC error or wrapper", () => {
  assert.deepEqual(
    readVectorCheckpoint(
      Object.assign(Object.create({ error: true }), observed),
      member,
    ),
    readVectorCheckpoint(observed, member),
  );
  for (const patch of [
    { result: observed },
    { error: null },
    { jsonrpc: "2.0" },
  ])
    assert.throws(() =>
      readVectorCheckpoint({ ...observed, ...patch }, member),
    );
});

test("XMSS checkpoint reads its leaf and key, with the program seed from the real signed initialization", () => {
  const tx0 = inspectReadiness(tx("07-member"));
  const init = tx0.instructions[0];
  const verifier = bs58.decode(tx0.accountKeys[init.accountIndices[3]]);
  const identity = Buffer.from(init.dataBase64, "base64").subarray(1);
  const bytes = Buffer.alloc(157);
  const seed = sha256(Buffer.concat([verifier, identity]));
  const vector = init.programId;
  const derived = findPda([Buffer.from("vector"), seed], vector);
  assert.equal(derived.address, member);
  const wallet = findPda([bs58.decode(member)], vector);
  const syntheticNonce = bs58.decode(state.xmss.previousNonce);
  Buffer.concat([syntheticNonce, seed, verifier]).copy(bytes);
  bytes.writeBigUInt64LE(1n, 96);
  bytes.set([derived.bump, wallet.bump, 45], 104);
  bytes.set(identity, 112);
  const readCheckpoint = () =>
    readVectorCheckpoint(
      {
        context: { slot: 2 },
        value: {
          owner: vector,
          executable: false,
          data: [bytes.toString("base64"), "base64"],
        },
      },
      member,
    );
  assert.deepEqual(readCheckpoint(), {
    ...devnet("07-airlock-keys")[1],
    minimumLeaf: 0,
    previousNonce: state.xmss.previousNonce,
  });
  bytes.writeUInt32LE(256, 153);
  assert.throws(readCheckpoint);
});

test("reject altered owners, checkpoint encoding, bumps, slots, keys and uninitialized data", () => {
  for (const patch of [
    { owner: member },
    { space: 912 },
    { executable: true },
    { data: [observed.value.data[0], "base58"] },
    { data: [" ", "base64"] },
    { data: ["a".repeat(30000), "base64"] },
  ]) {
    assert.throws(() =>
      readVectorCheckpoint(
        { ...observed, value: { ...observed.value, ...patch } },
        member,
      ),
    );
  }
  for (const change of [
    (b) => b.fill(0, 0, 32),
    (b) => b.fill(0, 32, 64),
    (b) => b.fill(0, 64, 96),
    (b) => (b[104] ^= 1),
    (b) => (b[105] ^= 1),
    (b) => (b[106] ^= 1),
  ]) {
    const bytes = Buffer.from(observed.value.data[0], "base64");
    change(bytes);
    const value = {
      ...observed.value,
      data: [bytes.toString("base64"), "base64"],
    };
    assert.throws(() => readVectorCheckpoint({ ...observed, value }, member));
  }
  assert.throws(() => readVectorCheckpoint(observed, policy.rotation.vault));
  assert.throws(() =>
    readVectorCheckpoint({ ...observed, context: { slot: 1 } }, member),
  );
});

test("offline CLI fails closed on missing state, wrong flags, and malformed RPC results", (t) => {
  const args = [
    "history",
    ...names.map(fixture),
    "--state",
    fixture("state"),
    "--policy",
    fixture("policy"),
  ];
  const success = run(...args);
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(JSON.parse(success.stdout), verify());
  const dir = mkdtempSync(join(tmpdir(), "qavvi-vector-history-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const save = (name, data) => {
    const file = join(dir, name + ".json");
    writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const shorter = run(
    "history",
    ...names.slice(1).map(fixture),
    "--state",
    save("state", rotationState),
    "--policy",
    save("policy", policy.rotation),
  );
  assert.equal(shorter.status, 0, shorter.stderr);
  assert.equal(JSON.parse(shorter.stdout).paymentsBound, true);
  const snapshot = save("account", { jsonrpc: "2.0", id: 1, result: observed });
  const check = run("checkpoint", member, snapshot);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(
    JSON.parse(check.stdout),
    readVectorCheckpoint(observed, member),
  );
  for (const bad of [
    args.slice(0, -2),
    [...args, "--keys", fixture("state")],
    [...args, "--state", fixture("state")],
    ["checkpoint", member, save("error", { result: observed, error: "error" })],
    ["checkpoint", member, snapshot, "--state", fixture("state")],
  ]) {
    const rejected = run(...bad);
    assert.equal(rejected.status, 2);
    assert.equal(rejected.stdout, "");
    assert.doesNotMatch(rejected.stderr, /[A-Za-z0-9]{32}/);
  }
});
