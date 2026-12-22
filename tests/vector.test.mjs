import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test, beforeEach } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assessReadiness,
  inspectReadiness,
  signedBytesFromRecord,
  benchmarkEdgenet,
  fetchReadinessExecution,
  rehearsalAmount,
} from "qavvi-agent-kit/solana/readiness";
import {
  inspectVectorAuthorization as inspect,
  verifyVectorAuthorization as verify,
  verifyVectorSignatures as signatures,
  verifyVectorSwap,
  compareVectorRotation as rotation,
} from "qavvi-agent-kit/solana/vector";

const root = new URL("./fixtures/vector/", import.meta.url);
const path = (name) => fileURLToPath(new URL(name + ".json", root));
const load = (name) => JSON.parse(readFileSync(path(name), "utf8"));
const bytes = (name) => signedBytesFromRecord(load(name));
const swap = bytes("06-swap"),
  airlock = bytes("07-airlock"),
  change = bytes("08-rotation"),
  proof = bytes("08-proof");
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

test("nine real v1 envelopes are attributed to the builder, never to a Vector key", () => {
  const fixtures = readdirSync(root).filter(
    (n) => !/-keys|-prior|-policy/.test(n) && n.endsWith(".json"),
  );
  assert.equal(fixtures.length, 9);
  for (const file of fixtures) {
    const record = load(file.slice(0, -5));
    const wire = signedBytesFromRecord(record);
    const tx = inspectReadiness(wire);
    assert.equal(tx.feePayer, "96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH");
    assert.equal(tx.transactionId, record.signature);
    assert.equal(tx.version, 1);
    assert.equal(tx.feePayerScheme, "Ed25519");
    assert.equal(tx.ed25519, 1);
    assert.equal(tx.mlDsa44, 0);
    assert.equal(tx.messageBytes + 64, wire.length);
    assert.equal(tx.config.computeUnitLimit > 0, true);
    assert.equal(tx.projection.wireBytes, tx.messageBytes + 3734);
    assert.deepEqual(assessReadiness(wire, { requireMlDsa44: true }).issues, [
      "ed25519-present",
    ]);
  }
});

test("v1 checks every signer and validates instruction references independently of signatures", () => {
  const pair = Array.from({ length: 2 }, () => generateKeyPairSync("ed25519"));
  const encode = (accountIndex = 1, heap = 65536) => {
    const header = Buffer.alloc(42);
    header.set([0x81, 2, 1, 1, 31]);
    header.set([1, 3], 40);
    const config = Buffer.alloc(20);
    config.writeBigUInt64LE(4294967297n);
    config.writeUInt32LE(200000, 8);
    config.writeUInt32LE(65536, 12);
    config.writeUInt32LE(heap, 16);
    const message = Buffer.concat([
      header,
      ...pair.map(({ publicKey }) =>
        publicKey.export({ format: "der", type: "spki" }).subarray(-32),
      ),
      Buffer.alloc(32),
      config,
      Buffer.from([2, 1, 0, 0, accountIndex]),
    ]);
    return Buffer.concat([
      message,
      ...pair.map(({ privateKey }) => sign(null, message, privateKey)),
    ]);
  };
  const wire = encode();
  const tx = inspectReadiness(wire);
  assert.equal(tx.ed25519, 2);
  assert.deepEqual(tx.writableAccountIndices, [0]);
  assert.equal(tx.config.priorityFeeLamports, "4294967297");
  assert.equal(tx.config.heapBytes, 65536);
  for (const i of [64, 128]) {
    const invalid = Buffer.from(wire);
    invalid[wire.length - i] ^= 1;
    assert.throws(() => inspectReadiness(invalid), /Ed25519/);
  }
  assert.throws(() => inspectReadiness(encode(3)), /account index/);
  assert.throws(() => inspectReadiness(encode(1, 65535)), /heap/);
});

test("reject missing, oversized and invalid v1 envelopes", () => {
  assert.throws(() => inspectReadiness(swap.slice(0, -1)));
  assert.throws(() => inspectReadiness(Buffer.concat([swap, Buffer.alloc(1)])));
  assert.throws(() =>
    inspectReadiness(Buffer.concat([swap, Buffer.alloc(4097 - swap.length)])),
  );
  for (const pos of [1, 4, 40, 41, swap.length - 1]) {
    const malformed = Uint8Array.from(swap);
    malformed[pos] = 255;
    assert.throws(() => inspectReadiness(malformed));
  }
});
test("never transmit v1 data to a default Edgenet endpoint", async () => {
  assert.equal(rehearsalAmount(swap), null);
  await assert.rejects(fetchReadinessExecution(swap), /local record for v1/);
  await assert.rejects(benchmarkEdgenet(swap), /inspection-only/);
  assert.equal(fetch.mock.callCount(), 0);
});
test("a valid v1 envelope does not imply Vector or an authenticated program call", () => {
  for (const l of ["01-join", "02-wallet", "07-member", "07-create"])
    assert.throws(() => inspect(bytes(l)));
  const summary = inspect(swap);
  assert.equal(summary.envelopeVerified, true);
  assert.equal(summary.signaturesChecked, false);
  assert.equal(summary.instructionsBound, false);
  assert.equal(summary.before.length, 2);
  assert.equal(summary.instructions.length, 4);
  assert.equal(
    summary.instructions[2].programId,
    "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb",
  );
  assert.equal(summary.instructions[2].accounts[0], summary.members[0].wallet);
});
test("the prior Falcon nonce binds Raydium instructions to the signed message", () => {
  const state = load("06-swap-prior");
  assert.equal(state[0].previousNonce, inspect(bytes("02-transfer")).message);
  const result = verify(swap, state);
  assert.equal(result.instructionsBound, true);
  assert.equal(result.signaturesChecked, true);
  assert.equal(result.executionVerified, false);
  assert.equal(result.finalityVerified, false);
  assert.equal(result.members[0].scheme, "Falcon-512");
  assert.equal(
    result.members[0].wallet,
    "EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2",
  );
  assert.throws(
    () => verify(swap, [{ ...state[0], previousNonce: result.message }]),
    /prior state/,
  );
  assert.throws(() => verify(swap, [{ ...state[0], vector: result.feePayer }]));
  assert.throws(() => verify(swap, [{ ...state[0], publicKeyBase64: "" }]));
});
test("a signature-only check requires the expected public keys in signing order", () => {
  for (const [wire, name] of [
    [airlock, "07-airlock-keys"],
    [proof, "08-proof-keys"],
  ]) {
    const keys = load(name);
    const result = signatures(wire, keys);
    assert.equal(result.signaturesChecked, true);
    assert.equal(result.instructionsBound, false);
    assert.throws(() => verify(wire, keys));
    assert.throws(() => signatures(wire, keys.slice(1)));
    assert.throws(() => signatures(wire, keys.toReversed()));
    assert.throws(() => signatures(wire, [...keys, keys[1]]));
    assert.throws(() =>
      signatures(wire, [
        keys[0],
        { ...keys[1], publicKeyBase64: keys[0].publicKeyBase64 },
      ]),
    );
  }
  assert.throws(() => signatures(proof, load("07-airlock-keys")));
});
test("old XMSS member authorized the change to the pinned ML-DSA-44 proof key", () => {
  const state = load("08-rotation-prior");
  const result = verify(change, state);
  assert.equal(result.migration.to, "ML-DSA-44");
  assert.equal(
    result.migration.publicKeyBase64,
    load("08-proof-keys")[1].publicKeyBase64,
  );
  assert.equal(result.members[0].authority, result.migration.vector);
  assert.equal(state[0].previousNonce, inspect(airlock).message);
  assert.throws(() => verify(change, [{ ...state[0], minimumLeaf: 256 }]));
  assert.throws(() =>
    verify(change, [{ ...state[0], previousNonce: inspect(swap).message }]),
  );
});
test("same Squads settings and vault, with different signed payments and a new scheme", () => {
  const keys = load("07-airlock-keys");
  const result = rotation(airlock, change, proof, keys);
  assert.equal(result.rotationBound, true);
  assert.equal(result.paymentsBound, false);
  assert.equal(result.vault, "41jogcxqNGBM4i2CTNxds2bBWqFKWVWu5EBwKFaNDtVK");
  assert.equal(result.member, "D93AWSscpTBQ6tFYLShtHoaDqjp5LZvdL7BgSxoc3rtg");
  assert.equal(result.before.lamports, "1000000");
  assert.notEqual(result.after.recipient, result.before.recipient);
  assert.throws(() => rotation(airlock, change, airlock, keys));
  assert.throws(() => rotation(proof, change, airlock, keys));
  assert.throws(() => rotation(swap, change, proof, keys));
});
test("CLI commands return only public reports and fail closed on wrong inputs", () => {
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../cli/vector.mjs", import.meta.url)), ...args],
      { encoding: "utf8" },
    );
  for (const args of [
    ["inspect", path("06-swap")],
    ["verify", path("06-swap"), "--state", path("06-swap-prior")],
    ["signatures", path("08-proof"), "--keys", path("08-proof-keys")],
    [
      "swap",
      path("06-swap"),
      "--state",
      path("06-swap-prior"),
      "--policy",
      path("06-swap-policy"),
    ],
    [
      "rotation",
      path("07-airlock"),
      path("08-rotation"),
      path("08-proof"),
      "--keys",
      path("07-airlock-keys"),
    ],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).executionVerified, false);
  }
  const bad = run(
    "verify",
    path("06-swap"),
    "--state",
    path("08-rotation-prior"),
  );
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  assert.doesNotMatch(bad.stderr, /Qavvi|[A-Za-z0-9]{32}/);
});

test("Raydium policy pins both sides of the trade and the complete account list", () => {
  const state = load("06-swap-prior"),
    policy = load("06-swap-policy");
  const result = verifyVectorSwap(swap, state, policy);
  assert.equal(result.swap.inputLamports, "10000000");
  assert.equal(result.swap.minimumOutputUnits, "98113");
  assert.equal(
    result.swap.outputAccount,
    "AmrqFJhTVtAMLVt5tiRQhKjdiV6QfnXUaJrE6Ukz5LBk",
  );
  assert.equal(result.executionVerified, false);
  for (const field of [
    "feePayer",
    "wallet",
    "pool",
    "config",
    "inputVault",
    "outputVault",
    "observation",
    "outputMint",
  ])
    assert.throws(() =>
      verifyVectorSwap(swap, state, { ...policy, [field]: state[0].vector }),
    );
  for (const altered of [
    { minOutputUnits: "98114" },
    { maxInputLamports: "9999999" },
    { minOutputUnits: "0" },
    { maxInputLamports: "1e7" },
    { extra: true },
  ])
    assert.throws(() =>
      verifyVectorSwap(swap, state, { ...policy, ...altered }),
    );
});

test("wire-only mode makes the envelope scope explicit and disallows RPC and replay", () => {
  const run = (...flags) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../cli/readiness.mjs", import.meta.url)),
        path("06-swap"),
        "--wire-only",
        ...flags,
      ],
      { encoding: "utf8" },
    );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.signatureScope, "transaction-envelope");
  assert.equal(report.embeddedAuthorizationsChecked, false);
  assert.equal(report.execution, undefined);
  assert.equal(run("--rpc").status, 2);
  assert.equal(run("--require-replay").status, 2);
  assert.equal(run("--require-ml").status, 1);
});
