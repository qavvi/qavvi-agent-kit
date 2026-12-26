import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  checkProjectHistoryPin,
  verifyProjectHistory,
} from "qavvi-agent-kit/solana/project-history";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/project-" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const history = fixture("history"),
  alternate = fixture("alternate"),
  qavvi = fixture("qavvi");
const { mint, rows } = history;
const prefix = (n) => ({ mint, rows: rows.slice(0, n) });
const verify = (bundle, options = {}) =>
  verifyProjectHistory(bundle, { expectedMint: mint, ...options });
const pin = (n) => verify(prefix(n)).checkpoint;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const zero = "0".repeat(64);
const initial =
  "1a4300c58ce4db788a717b5d171690b591ad19c2a1881268da1d0ed8f9572716";
const active =
  "9cddf68c635429858aa97f703477a8bc10287d78469c0fc5de0999932fd24c6e";
const invalid = /Could not verify project history/;
const invalidPin = /Could not check the signed history against the project pin/;

function assertDecision(bundle, options, status, changes = {}) {
  const before = structuredClone(options);
  const decision = checkProjectHistoryPin(bundle, options);
  assert.deepEqual(options, before);
  assert.ok(Object.isFrozen(decision) && Object.isFrozen(decision.changes));
  assert.deepEqual(decision, {
    status,
    allowed: status === "unchanged",
    records: bundle.rows.length,
    pinnedRecords: before.checkpoint.sequence + 1,
    changes: {
      updates: 0,
      linkChanges: 0,
      rotations: 0,
      treasuryApprovals: 0,
      ...changes,
    },
  });
}

test("archived public Qavvi registration matches its pinned creator, project key and first hash", () => {
  const expectedMint = "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump";
  const expectedCreator = "9FxqcJj9iZJsXjH7AEXK9Awkz6GJBEgfxjqtqcTevSZP";
  const initialFingerprint =
    "e9bd56f3a8f641be20660b3a5723c7901df7f0809014f93d7337f4141ffa74fd";
  const pins = { expectedMint, expectedCreator, initialFingerprint };
  const firstHash =
    "3b7b259f5680c6afe2faf5c9bd04132d96a021175c93e046a1d02d29ccfeb46f";
  const checkpoint = {
    format: "qavvi.project-checkpoint.v1",
    mint: expectedMint,
    creator: expectedCreator,
    initialFingerprint,
    activeFingerprint: initialFingerprint,
    firstHash,
    headHash: firstHash,
    sequence: 0,
  };
  const r = verifyProjectHistory(qavvi, pins);
  assert.equal(r.status, "baseline");
  assert.equal(r.kind, "register");
  assert.equal(r.launch, null);
  assert.equal(r.headHash, firstHash);
  assert.deepEqual(r.checkpoint, checkpoint);
  assert.equal(r.signaturesVerified, true);
  assert.equal(r.chainStateVerified, false);
  assert.equal(r.completenessVerified, false);
  assert.equal(r.creatorPinned, true);
  assert.equal(r.initialKeyPinned, true);
  assertDecision(qavvi, { ...pins, checkpoint }, "unchanged");
});

test("the pin check requires both independent inputs and cannot create a baseline", () => {
  const checkpoint = pin(5);
  for (const options of [
    { checkpoint },
    { expectedMint: mint },
    { expectedMint: mint, checkpoint: null },
    { expectedMint: mint, checkpoint, saveCheckpoint: true },
  ])
    assert.throws(() => checkProjectHistoryPin(history, options), invalidPin);
});

test("a single rotation or treasury approval blocks the pin check without replacing the pin", () => {
  for (const [n, change] of [
    [3, "rotations"],
    [5, "treasuryApprovals"],
  ]) {
    const options = { expectedMint: mint, checkpoint: { ...pin(n - 1) } };
    assertDecision(prefix(n), options, "advanced", { [change]: 1 });
  }
  const checkpoint = { ...pin(3), activeFingerprint: initial };
  assertDecision(prefix(3), { expectedMint: mint, checkpoint }, "diverged");
});

test("the first observation cannot itself establish project identity", () => {
  const r = verify(history);
  assert.equal(r.status, "baseline");
  assert.ok(!Object.hasOwn(r, "conflictFields"));
  assert.equal(r.creatorPinned, false);
  assert.equal(r.initialKeyPinned, false);
  assert.deepEqual(r.changes, []);
  assert.equal(r.checkpoint.firstHash, rows[0].hash);
  assert.equal(r.initialFingerprint, initial);
  assert.equal(r.activeFingerprint, active);
  assert.equal(
    r.headHash,
    "1115ae415f244e43739a460947390810eec2d6726370dd45f8141b3500362e50",
  );
  assert.equal(
    verify(history, { initialFingerprint: initial.toUpperCase() })
      .initialKeyPinned,
    true,
  );
  for (const opt of [
    { initialFingerprint: active },
    { expectedCreator: qavvi.rows[0].record.payload.wallet },
    { expectedMint: qavvi.mint },
    { expectedMint: undefined },
    { wrongPin: initial },
    { checkpoint: null },
  ]) {
    assert.throws(() => verify(history, opt), invalid);
  }
});

test("every prefix distinguishes a matching tip, advancement and a shorter signed history", () => {
  for (let n = 1; n <= rows.length; n++) {
    const checkpoint = JSON.parse(JSON.stringify(pin(n)));
    const original = structuredClone(checkpoint);
    for (let i = 1; i <= rows.length; i++) {
      const r = verify(prefix(i), { checkpoint });
      assert.equal(
        r.status,
        i < n ? "shorter" : i === n ? "unchanged" : "advanced",
      );
      assert.equal(r.changes.length, Math.max(0, i - n));
      assert.ok(!Object.hasOwn(r, "conflictFields"));
      if (i < n) assert.equal(r.checkpoint, null);
      else assert.equal(r.checkpoint.headHash, rows[i - 1].hash);
    }
    assert.deepEqual(checkpoint, original);
  }
});

test("a signed fork stays divergent even if the alternate history has more records", () => {
  const branch = { mint, rows: [rows[0], alternate] };
  const pinB = verify(branch).checkpoint;
  for (const [candidate, checkpoint] of [
    [history, pinB],
    [prefix(2), pinB],
    [branch, pin(2)],
  ]) {
    const r = verify(candidate, { checkpoint });
    assert.equal(r.status, "diverged");
    assert.deepEqual(r.conflictFields, ["headHash"]);
    assert.equal(r.checkpoint, null);
    assert.deepEqual(r.changes, []);
    assert.equal(r.signaturesVerified, true);
  }
  assert.throws(
    () => verify({ mint, rows: [rows[0], alternate, ...rows.slice(2)] }),
    invalid,
  );
});

test("a conflicting identity cannot be reported as pinned", () => {
  const checkpoint = {
    ...pin(3),
    creator: qavvi.rows[0].record.payload.wallet,
    initialFingerprint: zero,
  };
  const r = verify(history, { checkpoint });
  assert.equal(r.status, "diverged");
  assert.deepEqual(r.conflictFields, ["creator", "initialFingerprint"]);
  assert.equal(r.creatorPinned, false);
  assert.equal(r.initialKeyPinned, false);
  assert.equal(r.checkpoint, null);
  for (const k of ["activeFingerprint", "firstHash", "headHash"]) {
    const r = verify(history, { checkpoint: { ...pin(3), [k]: zero } });
    assert.equal(r.status, "diverged");
    assert.deepEqual(r.conflictFields, [k]);
    assert.equal(r.checkpoint, null);
  }
});

test("conflict labels use the pinned position and omit unavailable or duplicate fields", () => {
  const creator = qavvi.rows[0].record.payload.wallet;
  const start = {
    creator,
    firstHash: zero,
    initialFingerprint: zero,
  };
  const first = {
    ...pin(1),
    ...start,
    headHash: zero,
    activeFingerprint: zero,
  };
  const rotated = {
    ...pin(3),
    ...start,
    headHash: "a".repeat(64),
    activeFingerprint: initial,
  };
  const identity = ["creator", "firstHash", "initialFingerprint"];
  const all = [...identity, "headHash", "activeFingerprint"];
  for (const [candidate, checkpoint, expected] of [
    [history, first, identity],
    [prefix(2), rotated, identity],
    [prefix(3), rotated, all],
    [history, rotated, all],
    [history, { ...pin(2), activeFingerprint: active }, ["activeFingerprint"]],
    [history, { ...pin(3), activeFingerprint: initial }, ["activeFingerprint"]],
  ]) {
    const copy = structuredClone(checkpoint);
    const result = verify(candidate, { checkpoint });
    assert.equal(result.status, "diverged");
    assert.deepEqual(result.conflictFields, expected);
    assert.ok(Object.isFrozen(result.conflictFields));
    assert.equal(result.checkpoint, null);
    assert.deepEqual(result.changes, []);
    assert.ok(!JSON.stringify(result).includes(creator));
    assert.ok(!JSON.stringify(result).includes(zero));
    assertDecision(candidate, { expectedMint: mint, checkpoint }, "diverged");
    assert.deepEqual(checkpoint, copy);
  }
});

test("a pin conflict cannot hide an invalid later signature or override an explicit pin", () => {
  const checkpoint = { ...pin(2), headHash: zero };
  const damaged = structuredClone(history);
  damaged.rows[4].record.signature = rows[0].record.signature;
  assert.throws(() => verify(damaged, { checkpoint }), invalid);
  assert.throws(
    () =>
      verify(history, {
        initialFingerprint: initial,
        checkpoint: { ...checkpoint, initialFingerprint: zero },
      }),
    invalid,
  );
});

test("a rotation affects the next record and a treasury approval never implies payment", () => {
  const r = verify(history, { checkpoint: pin(1) });
  const [link, rotation, update, treasury] = r.changes;
  assert.equal(r.status, "advanced");
  assert.deepEqual(
    r.changes.map((c) => c.sequence),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    r.changes.map((c) => c.hash),
    rows.slice(1).map((r) => r.hash),
  );
  assert.equal(link.linkHash, digest(rows[1].record.payload.website));
  assert.equal(link.linkChanged, true);
  assert.equal(rotation.from, initial);
  assert.equal(rotation.to, active);
  assert.equal(pin(3).activeFingerprint, active);
  assert.equal(update.linkHash, null);
  assert.equal(update.linkChanged, false);
  assert.equal(update.textHash, digest(rows[3].record.payload.text));
  assert.equal(treasury.recipient, rows[4].record.payload.recipient);
  assert.equal(treasury.lamports, "25000");
  assert.equal(treasury.feeLamports, "5000");
  for (const other of [link, rotation, update])
    assert.ok(!Object.hasOwn(other, "feeLamports"));
  assert.equal(treasury.settled, null);
  assert.ok([r, r.checkpoint, r.changes, ...r.changes].every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(r), /northstar|Café|https:/i);
});

test("only the signed approval supplies the treasury fee and the gate exposes only a count", () => {
  const checkpoint = pin(4);
  const candidate = structuredClone(history);
  candidate.snapshot = { feeLamports: "1" };
  candidate.rows[4].proof = { feeLamports: "2", settled: true };
  const result = verify(candidate, { checkpoint });
  assert.equal(result.status, "advanced");
  assert.equal(result.changes.length, 1);
  const [approval] = result.changes;
  assert.equal(approval.kind, "treasury");
  assert.equal(approval.feeLamports, rows[4].record.payload.feeLamports);
  assert.equal(approval.settled, null);
  assert.deepEqual(result.checkpoint, pin(5));
  assertDecision(candidate, { expectedMint: mint, checkpoint }, "advanced", {
    treasuryApprovals: 1,
  });
  assert.deepEqual(checkpoint, pin(4));
});

test("a changed or missing treasury fee invalidates the signed extension", () => {
  const checkpoint = pin(4);
  for (const fee of ["5001", "05000", 5000, null, undefined]) {
    const candidate = structuredClone(history);
    const { payload } = candidate.rows[4].record;
    if (fee === undefined) delete payload.feeLamports;
    else payload.feeLamports = fee;
    assert.throws(() => verify(candidate, { checkpoint }), invalid);
    assert.throws(
      () =>
        checkProjectHistoryPin(candidate, { expectedMint: mint, checkpoint }),
      invalidPin,
    );
  }
});

test("unsigned registry fields cannot establish a different signer or settlement", () => {
  const x = structuredClone(history);
  x.snapshot = { creator: qavvi.mint };
  x.rows[0].created_at = "2050-01-01T00:00:00Z";
  x.rows[0].proof = { creator: qavvi.mint };
  x.rows[4].proof = { confirmed: true };
  assert.deepEqual(
    verify({ ...x, more: false }, { checkpoint: pin(1) }),
    verify(history, { checkpoint: pin(1) }),
  );
  assertDecision(x, { expectedMint: mint, checkpoint: pin(5) }, "unchanged");
});

test("reject unsupported, unbound, missing and out-of-order records even behind a saved checkpoint", () => {
  const checkpoint = pin(4);
  for (const change of [
    (f) => (f.more = true),
    (f) => (f.more = 0),
    (f) => (f.mint = qavvi.mint),
    (f) => (f.rows = []),
    (f) => (f.rows = new Array(4097)),
    (f) => delete f.rows[0],
    (f) => f.rows.splice(1, 1),
    (f) => f.rows.reverse(),
    (f) => (f.rows[3] = f.rows[1]),
    (f) => (f.rows[1].mint = qavvi.mint),
    (f) => (f.rows[0].hash = zero),
    (f) => (f.rows[0].seq = -0),
    (f) => (f.rows[1].record.payload.text = "changed"),
    (f) => (f.rows[3].seq = 42),
    (f) =>
      (f.rows[4].record.walletSignature = f.rows[1].record.walletSignature),
    (f) => (f.rows[0].record.signature = f.rows[1].record.signature),
  ]) {
    const x = structuredClone(history);
    change(x);
    assert.throws(() => verify(x, { checkpoint }), invalid);
    assert.throws(
      () => checkProjectHistoryPin(x, { expectedMint: mint, checkpoint }),
      invalidPin,
    );
  }
});

test("malformed or cross-project checkpoint is never downgraded into a new baseline", () => {
  for (const change of [
    { format: "next" },
    { extra: true },
    { sequence: -1 },
    { sequence: 4096 },
    { sequence: 0.5 },
    { mint: qavvi.mint },
    { initialFingerprint: "" },
    { headHash: zero },
    { activeFingerprint: active },
    { creator: "invalid" },
  ]) {
    const checkpoint = { ...pin(1), ...change };
    assert.throws(() => verify(history, { checkpoint }), invalid);
    assert.throws(
      () => checkProjectHistoryPin(history, { expectedMint: mint, checkpoint }),
      invalidPin,
    );
  }
});
