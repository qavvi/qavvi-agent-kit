import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapFinality } from "qavvi-agent-kit/solana/finality/bootstrap";
import { verifyFinalityBundle } from "../src/capsules/finality-core.js";
import { createFinalityObserver } from "../src/capsules/finality-observer.js";

const demo = (name) =>
  new URL("../examples/solana/consensus-demo/" + name, import.meta.url);
const data = readFileSync(demo("replay.json"));
const pin = "23d1d62c8a9b27a33123f14f4d76c9d98699cd96caef03cd8356a658268f05f1";
const trust = JSON.parse(readFileSync(demo("trust.json")));
const proof = JSON.parse(readFileSync(demo("proof.json")));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sample = () => JSON.parse(data);

// Re-pin deliberately modified *synthetic* inputs to exercise consistency
// checks independently of the outer file-integrity check.
function inspect(replay, previous) {
  const bytes = Buffer.from(JSON.stringify(replay));
  return bootstrapFinality(bytes, digest(bytes), previous);
}
function rejectChanges(changes) {
  for (const change of changes) {
    const replay = sample();
    change(replay, replay.epochs, replay.epochs[0].validators);
    assert.throws(() => inspect(replay), undefined, String(change));
  }
}
beforeEach((t) =>
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network request"),
  ),
);

test("a pinned replay reproduces the synthetic consensus trust and rotated key without filling a voting gap", () => {
  const result = bootstrapFinality(data, pin);
  assert.deepEqual(result.trust, trust);
  assert.deepEqual(result.epochs, proof.bundle.epochs);
  assert.equal(result.audit.replaySha256, pin);
  assert.equal(result.audit.genesisHash, trust.genesisHash);
  assert.equal(result.audit.activationSlot, trust.activationSlot);
  assert.equal(result.audit.retainedEpochs, 0);
  assert.equal(result.audit.validatorReplayVerified, false);
  assert.equal(result.audit.networkActivationVerified, false);
  assert.equal(result.audit.blockFinalityVerified, false);
  assert.deepEqual(
    result.audit.boundaries.map((b) => b.rotations),
    [0, 0, 1, 0],
  );
  const bundle = { ...proof.bundle, epochs: result.epochs };
  const observer = createFinalityObserver(result.trust, result.epochs);
  assert.equal(observer.status().lastVerified, null);
  assert.equal(
    verifyFinalityBundle(bundle, result.trust, proof.descendant).slot,
    "1204",
  );
  assert.throws(() =>
    verifyFinalityBundle(
      { ...bundle, proofs: bundle.proofs.slice(0, 2) },
      result.trust,
      proof.descendant,
    ),
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("a separate pin covers exact bytes before parsing, with no inline trust or duplicate fields", () => {
  assert.equal(digest(data), pin);
  for (const wrong of [
    undefined,
    "",
    pin.toUpperCase(),
    "0".repeat(64),
    trust.epochDigests[0],
  ])
    assert.throws(() => bootstrapFinality(data, wrong));
  assert.throws(() => bootstrapFinality(sample(), pin));
  assert.throws(
    () => bootstrapFinality(Buffer.concat([data, Buffer.of(10)]), pin),
    /SHA-256 mismatch/,
  );
  for (const malformed of [
    Buffer.of(255),
    Buffer.from("invalid"),
    Buffer.from(data.toString().replace("{", '{ "shredVersion": 0,')),
    Buffer.from(data.toString().replace("4242", "4242.0000000000000000001")),
    Buffer.from(JSON.stringify({ ...sample(), sha256: pin })),
    Buffer.from(JSON.stringify(proof)),
  ])
    assert.throws(() => bootstrapFinality(malformed, digest(malformed)));
});

test("rejects invalid activation, omitted epochs, false ranges and broken selection bank provenance", () => {
  rejectChanges([
    (r) => (r.format = "rpc"),
    (r) => (r.revision = "other"),
    (r) => (r.shredVersion = 65536),
    (r) => (r.activationEpoch = "1"),
    (r) => (r.activationSlot = "999"),
    (r) => (r.registrationActivationSlot = "901"),
    (r) => (r.admissionActivationSlot = "901"),
    (r) => (r.epochSchedule.slotsPerEpoch = "31"),
    (r) => (r.epochSchedule.warmup = true),
    (_, e) => e.splice(1),
    (_, e) => e.splice(1, 1),
    (_, e) => (e[1].epoch = "10"),
    (_, e) => (e[1].selectionEpoch = "09"),
    (_, e) => (e[1].selectionEpoch = "11"),
    (_, e) => (e[1].firstSlot = "1101"),
    (_, e) => (e[2].lastSlot = "1300"),
    (_, e) => (e[2].bankSlot = "1099"),
    (_, e) => (e[2].parentSlot = "1100"),
    (_, e) => (e[2].parentSlot = "975"),
    (_, e) => (e[2].previousBoundaryHash = e[0].bankHash),
    (_, e) => (e[1].bankHash = e[0].bankHash),
    (_, e) => (e[3].bankHash = "not-a-bank"),
  ]);
});

test("rejects incomplete sets, ambiguous assignments, bad PDAs, unsafe stake and impossible rotations", () => {
  rejectChanges([
    (_, e) => (e[0].admittedCount = 2),
    (_, e) => (e[0].totalStake = "99"),
    (_, e, v) => v.pop(),
    (_, e, v) => (v[1].effectiveStake = 20),
    (_, e, v) => (v[1].effectiveStake = "18446744073709551616"),
    (_, e, v) => (v[1].effectiveStake = "020"),
    (_, e, v) => (v[0] = v[2]),
    (_, e, v) => (v[1].registration.dataBase64 = v[2].registration.dataBase64),
    (_, e, v) => (v[1].registration.address = v[0].registration.address),
    (_, e, v) => (v[1].registration.owner = "11111111111111111111111111111111"),
    (_, e, v) => (v[1].registration.dataBase64 = "AA=="),
    (_, e, v) =>
      (v[1].registration.dataBase64 =
        "AAAA" + v[1].registration.dataBase64.slice(4)),
    (_, e, v) => (v[1].registration.lastWriteSlot = "799"),
    (_, e, v) => (v[1].registration.lastWriteSlot = "900"),
    (_, e) =>
      (e[1].validators[1].registration = e[2].validators[1].registration),
    (_, e) => (e[2].validators[1].registration.lastWriteSlot = "821"),
    (_, e) => (e[2].validators[1].registration.lastWriteSlot = "999"),
    (_, e) => (e[3].validators[1].registration.lastWriteSlot = "1000"),
    (_, e) => (e[1].validators[0].registration.lastWriteSlot = "850"),
  ]);
});

test("large effective stakes are exact and impossible dual quorums remain visible", () => {
  const r = sample();
  r.epochs[0].validators[0].effectiveStake = "9007199254740993";
  r.epochs[0].totalStake = "9007199254741053";
  const second = r.epochs[1];
  second.validators = [second.validators[1]];
  second.admittedCount = 1;
  second.totalStake = "25";
  const result = inspect(r);
  assert.equal(result.epochs[0].validators[0].stake, "9007199254740993");
  assert.deepEqual(result.audit.boundaries[1].overlapWithPrevious, {
    accounts: 1,
    previousStake: "20",
    currentStake: "25",
    canReachBothThresholds: false,
  });
  r.epochs[2].validators[0].registration.lastWriteSlot = "819";
  assert.throws(() => inspect(r), /history/);
});

test("warmup epochs and skipped initial slots use precise scheduled bounds and the actual parent bank", () => {
  const r = sample();
  Object.assign(r, {
    activationEpoch: "2",
    activationSlot: "96",
    registrationActivationSlot: "0",
    admissionActivationSlot: "32",
    epochSchedule: { slotsPerEpoch: "100", warmup: true },
  });
  for (const [i, b] of r.epochs.entries()) {
    const start = 96 + 100 * i,
      selection = i === 0 ? 32 : start - 100;
    Object.assign(b, {
      epoch: String(2 + i),
      firstSlot: String(start),
      lastSlot: String(start + 99),
      selectionEpoch: String(1 + i),
      bankSlot: String(selection + 2),
      parentSlot: String(selection - 1),
    });
    for (const [index, v] of b.validators.entries())
      v.registration.lastWriteSlot =
        index === 1 && i >= 2 ? "150" : String(index + 1);
  }
  assert.equal(inspect(r).epochs[0].firstSlot, "96");
  r.epochs[2].parentSlot = "149";
  assert.throws(() => inspect(r), /not available/);
});

test("previous trust permits extension and reordered input rows but prevents re-pinning prior history", () => {
  const r = sample();
  r.epochs[1].validators.reverse();
  const prefix = { ...trust, epochDigests: trust.epochDigests.slice(0, 2) };
  assert.equal(inspect(r, prefix).audit.retainedEpochs, 2);
  assert.deepEqual(inspect(r, trust).trust, trust);
  r.epochs.pop();
  assert.throws(() => inspect(r, trust), /replace or truncate/);
  assert.throws(() => inspect(r, { ...prefix, shredVersion: 42 }));
  assert.throws(() => inspect(r, { ...prefix, activationSlot: "1011" }));
  r.epochs[0].validators[0].effectiveStake = "41";
  r.epochs[0].totalStake = "101";
  assert.throws(() => inspect(r, prefix), /replace or truncate/);
});

test("offline bootstrap CLI creates compatible files only after checking an independent pin", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-bootstrap-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(
    new URL("../cli/bootstrap-finality.mjs", import.meta.url),
  );
  const invoke = (...args) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(97)",
        cli,
        ...args,
      ],
      { cwd, encoding: "utf8", timeout: 15_000 },
    );
  const args = [
    "--replay",
    fileURLToPath(demo("replay.json")),
    "--trust-out",
    "trust.json",
    "--epochs-out",
    "epochs.json",
    "--previous",
    fileURLToPath(demo("trust.json")),
  ];
  const path = (key) => join(cwd, key + ".json");
  assert.equal(invoke(...args).status, 1);
  assert.equal(invoke(...args, "--sha256", "0".repeat(64)).status, 1);
  assert.equal(existsSync(path("trust")), false);
  assert.equal(existsSync(path("epochs")), false);
  writeFileSync(path("trust"), "sentinel");
  assert.equal(invoke(...args, "--sha256", pin).status, 1);
  assert.equal(existsSync(path("epochs")), false);
  assert.equal(readFileSync(path("trust"), "utf8"), "sentinel");
  rmSync(path("trust"));
  const child = invoke(...args, "--sha256", pin);
  assert.equal(child.status, 0, child.stderr);
  const audit = JSON.parse(child.stdout);
  assert.equal(audit.retainedEpochs, 4);
  for (const [name, expected] of [
    ["trust", trust],
    ["epochs", proof.bundle.epochs],
  ]) {
    const bytes = readFileSync(path(name));
    assert.equal(digest(bytes), audit[name + "Sha256"]);
    assert.deepEqual(JSON.parse(bytes), expected);
  }
});
