import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  registrationFixtures,
  unregistrationFixtures,
} from "../cli/vote-registration.mjs";
import { deriveFinalityRegistration } from "../src/capsules/finality-stake.js";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import {
  verifyVoteRegistrationTransaction,
  verifyVoteUnregistrationTransaction as verify,
} from "qavvi-agent-kit/solana/vote-registration";

const cases = unregistrationFixtures();
const { wire, expected } = cases[0];
const seed = (name) =>
  sha256(Buffer.from("Qavvi SIMD-0772 public rehearsal only " + name));
const other = bs58.encode(ed25519.getPublicKey(seed("other")));
const program = "Vote111111111111111111111111111111111111111";

test("instruction 22 binds the refund account across v1 and typed v2 signer roles", () => {
  const roles = cases.map(({ wire, expected }) => {
    const result = verify(wire, expected);
    assert.ok(Object.isFrozen(result));
    assert.equal(result.operation, "unregister");
    assert.equal(result.signaturesVerified, true);
    assert.equal(result.currentAuthorityVerified, false);
    assert.equal(result.executionVerified, false);
    assert.equal(result.refundVerified, false);
    assert.equal("proofVerified" in result, false);
    const view = inspectReadiness(wire);
    const [ix] = view.instructions;
    assert.equal(ix.programId, program);
    assert.deepEqual([...Buffer.from(ix.dataBase64, "base64")], [22, 0, 0, 0]);
    const { voteAccount, withdrawer, payer, recipient } = expected;
    assert.equal(result.registration, deriveFinalityRegistration(voteAccount));
    assert.equal(result.recipient, recipient);
    assert.deepEqual(
      ix.accountIndices.map((i) => view.accountKeys[i]),
      [voteAccount, result.registration, withdrawer, recipient],
    );
    return [
      result.format,
      result.payerScheme,
      result.withdrawerScheme,
      payer === withdrawer,
      recipient === withdrawer
        ? "withdrawer"
        : recipient === payer
          ? "payer"
          : "other",
    ];
  });
  assert.deepEqual(roles, [
    ["v1", "Ed25519", "Ed25519", true, "withdrawer"],
    ["v1", "Ed25519", "Ed25519", false, "withdrawer"],
    ["v1", "Ed25519", "Ed25519", false, "payer"],
    ["v2", "Ed25519", "Ed25519", false, "other"],
    ["v2", "ML-DSA-44", "ML-DSA-44", true, "withdrawer"],
    ["v2", "ML-DSA-44", "ML-DSA-44", false, "other"],
  ]);
});

test("unregistration requires independent, exact policy fields and all outer signatures", () => {
  for (const patch of [
    { withdrawer: other },
    { payer: other },
    { voteAccount: other },
    { recipient: other },
    { recipient: expected.voteAccount },
    { recipient: program },
    { recipient: deriveFinalityRegistration(expected.voteAccount) },
    { blockhash: other },
    { computeUnitLimit: 0 },
    { loadedAccountsDataSizeLimit: 1 },
    { publicKey: new Uint8Array(1312) },
  ])
    assert.throws(() => verify(wire, { ...expected, ...patch }));
  const { recipient, ...missing } = expected;
  assert.throws(() => verify(wire, missing));
  for (const row of cases) {
    const changed = row.wire.slice();
    changed[changed.length - 1] ^= 1;
    assert.throws(() => verify(changed, row.expected));
    assert.throws(() => verify(row.wire.subarray(0, -1), row.expected));
    assert.throws(() =>
      verify(Buffer.concat([row.wire, Buffer.of(0)]), row.expected),
    );
  }
  const [registration] = registrationFixtures();
  assert.throws(() => verify(registration.wire, expected));
  assert.throws(() =>
    verifyVoteRegistrationTransaction(wire, registration.expected),
  );
});

test("a correctly re-signed request for a different refund address still needs a new policy", () => {
  const row = cases[3];
  const view = inspectReadiness(row.wire);
  const body = row.wire.slice(0, view.messageBytes);
  const i = view.accountKeys.indexOf(row.expected.recipient);
  body.set(bs58.decode(other), 42 + 32 * i);
  const signed = Buffer.concat([
    body,
    Buffer.of(0),
    ed25519.sign(body, seed("rent")),
    Buffer.of(0),
    ed25519.sign(body, seed("withdrawal")),
  ]);
  assert.throws(() => verify(signed, row.expected));
  const updated = verify(signed, { ...row.expected, recipient: other });
  assert.equal(updated.recipient, other);
  assert.equal(updated.refundVerified, false);
});

test("valid signatures cannot change the instruction, privileges or operation count", () => {
  // Public v1 rehearsal with a single signer. Re-sign every mutation and check
  // the entire envelope separately so the intent checks have to reject it.
  const body = wire.slice(0, -64);
  const header = body.length - 12;
  function reject(message) {
    const signed = Buffer.concat([
      message,
      ed25519.sign(message, seed("withdrawal")),
    ]);
    assert.equal(inspectReadiness(signed).signaturesVerified, true);
    assert.throws(() => verify(signed, expected));
  }
  for (const [i, value] of [
    [3, 1],
    [3, 3], // writable vote or read-only PDA
    [header + 4, 1],
    [header + 5, 2],
    [header + 6, 1],
    [header + 7, 1],
    [header + 8, 21],
    [header + 9, 1],
    [header + 11, 1],
  ]) {
    const changed = body.slice();
    assert.notEqual(changed[i], value);
    changed[i] = value;
    reject(changed);
  }
  // Same roles, but swap a different PDA or program into the address list.
  for (const i of [1, 3]) {
    const changed = body.slice();
    changed.set(bs58.decode(other), 42 + 32 * i);
    reject(changed);
  }
  const trailing = Buffer.concat([body, Buffer.of(0)]);
  trailing[header + 2]++;
  reject(trailing);
  const extra = Buffer.concat([
    body.subarray(0, header + 4),
    body.subarray(header, header + 4),
    body.subarray(header + 4),
    body.subarray(header + 4),
  ]);
  extra[40] = 2;
  reject(extra);
});

test("CLI checks unregistration offline and fails closed on ambiguous or altered policies", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-unregister-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packet = join(dir, "signed.bin"),
    policy = join(dir, "policy.json");
  const run = (...args) =>
    spawnSync(process.execPath, ["cli/vote-registration.mjs", ...args], {
      encoding: "utf8",
    });
  const demo = run("--demo-unregister");
  assert.equal(demo.status, 0, demo.stderr);
  const rehearsal = JSON.parse(demo.stdout);
  assert.equal(rehearsal.synthetic, true);
  assert.deepEqual(
    rehearsal.cases.map((row) => row.wireBytes),
    [254, 350, 350, 384, 3924, 7722],
  );
  writeFileSync(packet, wire);
  writeFileSync(policy, JSON.stringify(expected, null, 2));
  const result = run("verify-unregister", packet, policy);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), verify(wire, expected));
  for (const text of [
    JSON.stringify({ ...expected, recipient: other }),
    JSON.stringify(expected).replace("{", '{"recipient":"do-not-echo",'),
    JSON.stringify(expected).replace(
      '"computeUnitLimit":200000',
      '"computeUnitLimit":2e5',
    ),
  ]) {
    writeFileSync(policy, text);
    const failure = run("verify-unregister", packet, policy);
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, "");
    assert.doesNotMatch(
      failure.stderr,
      /do-not-echo|signed\.bin.*\/|qavvi-unregister-/,
    );
  }
});
