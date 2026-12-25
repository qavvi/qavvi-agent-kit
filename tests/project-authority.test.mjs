import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import bs58 from "bs58";
import {
  compareProjectAuthorityObservation,
  verifyProjectHistory,
} from "qavvi-agent-kit/solana/project-history";

const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/project-" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const registration = load("qavvi");
const launch = load("mainnet-observation").export;
const direct = load("authority-direct");
const shared = load("authority-shared");
const creator = "9FxqcJj9iZJsXjH7AEXK9Awkz6GJBEgfxjqtqcTevSZP";
const issuer = "HzCDX3fjoHh2sQjJ5nBUA5Q62TKnJMKGaDKh8eRS8npz";
const treasury = "GRZUThonJgKVM7fjAzSHHX4uaZaenguqvAUiYRv26rNu";
const slot = 485596323;
const compare = (evidence, bundle = launch) =>
  compareProjectAuthorityObservation(
    bundle,
    { expectedMint: bundle.mint },
    evidence,
    slot,
  );

// All variants below the two public archive replays are synthetic.
function edit(evidence, i, mutate) {
  const changed = structuredClone(evidence);
  const account = changed.accounts.value[i];
  const bytes = Buffer.from(account.data[0], "base64");
  const output = mutate(bytes);
  const data = Buffer.isBuffer(output) ? output : bytes;
  account.data[0] = data.toString("base64");
  account.space = data.length;
  return changed;
}
const replace = (start, address) => (b) => b.set(bs58.decode(address), start);
function unavailable(result, reason, split) {
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, reason);
  assert.equal(result.authority, null);
  assert.equal(result.role, null);
  assert.equal(result.signedSplitStatus, split);
  assert.equal(result.history.signaturesVerified, true);
  assert.equal(result.consensusVerified, false);
}

test("archived Qavvi registration matches the curve creator independently of any launch", () => {
  const options = { expectedMint: registration.mint, expectedCreator: creator };
  const { checkpoint } = verifyProjectHistory(registration, options);
  const report = compareProjectAuthorityObservation(
    registration,
    { ...options, checkpoint },
    direct,
    slot - 1,
  );
  assert.equal(report.history.status, "unchanged");
  assert.deepEqual(report.history.checkpoint, checkpoint);
  assert.equal(report.history.launch, null);
  assert.equal(report.history.chainStateVerified, false);
  assert.equal(report.slot, slot);
  assert.equal(
    report.curveAddress,
    "EangT4f5fCuoXwGFEzoE6ueHzHGC1naRBz4gFHHGFesU",
  );
  assert.equal(report.curveCreator, creator);
  assert.equal(report.authority, creator);
  assert.equal(report.role, "curve-creator");
  assert.equal(report.status, "match");
  assert.equal(report.reason, null);
  assert.equal(report.sharing, null);
  assert.equal(report.signedSplitStatus, "not-declared");
  assert.equal(report.consensusVerified, false);
  assert.ok(Object.isFrozen(report));
});

test("archived signed 90/10 split matches even though the stored creator has no active admin role", () => {
  const report = compare(shared);
  unavailable(report, "admin-revoked", "match");
  assert.equal(report.history.launch.signedFeeRecipient, treasury);
  assert.equal(report.history.launch.executionVerified, false);
  assert.equal(
    report.sharingAddress,
    "BjQRL26EPHd8fNaxMo5d3qcuV65qqSwCT5i8PSpfdMXE",
  );
  assert.equal(report.curveCreator, report.sharingAddress);
  assert.deepEqual(report.sharing, {
    version: 2,
    active: true,
    storedAdmin: issuer,
    adminRevoked: true,
    recipients: [
      { address: issuer, bps: 9000 },
      { address: treasury, bps: 1000 },
    ],
  });
  for (const value of [
    report.sharing,
    report.sharing.recipients,
    ...report.sharing.recipients,
  ])
    assert.ok(Object.isFrozen(value));
});

test("a different direct creator changes the comparison without changing the signed record", () => {
  const report = compare(edit(direct, 0, replace(49, issuer)), registration);
  assert.equal(report.status, "mismatch");
  assert.equal(report.authority, issuer);
  assert.equal(report.role, "curve-creator");
  assert.equal(report.history.creator, creator);
  assert.equal(report.history.signaturesVerified, true);
  assert.equal(
    report.history.headHash,
    compare(direct, registration).history.headHash,
  );
});

test("only a linked and editable configuration can qualify the stored admin", () => {
  const editable = edit(shared, 1, (b) => (b[75] = 0));
  const same = compare(editable);
  assert.equal(same.role, "sharing-admin");
  assert.equal(same.status, "match");
  assert.equal(same.authority, issuer);
  assert.equal(same.signedSplitStatus, "mismatch");
  const changed = compare(edit(editable, 1, replace(43, creator)));
  assert.equal(changed.authority, creator);
  assert.equal(changed.status, "mismatch");
  assert.equal(changed.sharing.recipients[0].address, issuer);
  unavailable(
    compare(edit(editable, 1, (b) => (b[10] = 0))),
    "paused",
    "mismatch",
  );
  unavailable(
    compare(edit(editable, 1, (b) => (b[9] = 1))),
    "legacy-locked",
    "mismatch",
  );
  unavailable(
    compare(edit(editable, 1, (b) => b.fill(0, 43, 75))),
    "unsupported-authority",
    "mismatch",
  );
  const detached = compare(edit(shared, 0, replace(49, issuer)));
  assert.equal(detached.role, "curve-creator");
  assert.equal(detached.status, "match");
  assert.equal(detached.sharing, null);
  assert.equal(detached.signedSplitStatus, "mismatch");
});

test("missing and non-wallet roles never fall back to a fee recipient or signed creator", () => {
  for (const [i, reason] of [
    [0, "missing-curve"],
    [1, "missing-config"],
  ]) {
    const observation = structuredClone(shared);
    observation.accounts.value[i] = null;
    const result = compare(observation);
    unavailable(result, reason, "unavailable");
    assert.equal(result.sharing, null);
  }
  unavailable(
    compare(edit(direct, 0, replace(49, direct.addresses[0])), registration),
    "unsupported-authority",
    "not-declared",
  );
  unavailable(
    compare(
      edit(direct, 0, (b) => b.fill(0, 49, 81)),
      registration,
    ),
    "unsupported-authority",
    "not-declared",
  );
  unavailable(
    compare(edit(shared, 0, (b) => (b[124] = 1))),
    "holder-rewards",
    "mismatch",
  );
});

test("split comparison binds both recipients, exact shares, quote asset and revocation, independent of order", () => {
  for (const change of [
    replace(80, creator),
    replace(114, creator),
    (b) => {
      b.writeUInt16LE(8999, 112);
      b.writeUInt16LE(1001, 146);
    },
  ])
    unavailable(compare(edit(shared, 1, change)), "admin-revoked", "mismatch");
  unavailable(
    compare(edit(shared, 0, replace(83, creator))),
    "admin-revoked",
    "mismatch",
  );
  const reversed = edit(shared, 1, (b) => {
    const first = Buffer.from(b.subarray(80, 114));
    b.copy(b, 80, 114, 148);
    b.set(first, 114);
  });
  unavailable(compare(reversed), "admin-revoked", "match");
});

test("known older Pump layouts preserve creator fields and compact shares", () => {
  for (const length of [81, 82, 83, 115, 124, 125, 141, 151, 166]) {
    const report = compare(
      edit(direct, 0, (b) => b.subarray(0, length)),
      registration,
    );
    assert.equal(report.status, "match");
    assert.equal(report.authority, creator);
  }
  for (const length of [148, 420])
    unavailable(
      compare(edit(shared, 1, (b) => b.subarray(0, length))),
      "admin-revoked",
      "match",
    );
});
