import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";
import { registrationFixtures } from "../cli/vote-registration.mjs";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import { deriveFinalityRegistration } from "../src/capsules/finality-stake.js";
import {
  registrationChallenge,
  encodeVoteRegistration,
  verifyVoteRegistration,
  verifyVoteRegistrationTransaction,
  filterUniqueVoteKeys,
} from "../src/capsules/vote-registration.js";

const cases = registrationFixtures();
const { wire, expected } = cases[0];
const { voteAccount, publicKey } = expected;
const data = wire.slice(3955 - 3736, 3955);
const seed = (name) =>
  sha256(Buffer.from("Qavvi SIMD-0772 public rehearsal only " + name));
const addr = (name) => bs58.encode(ed25519.getPublicKey(seed(name)));
const row = (voteAccount, key = publicKey) => ({
  voteAccount,
  owner: "Vote111111111111111111111111111111111111111",
  address: deriveFinalityRegistration(voteAccount),
  data: Buffer.concat([Buffer.from("PQF1"), key]),
});

test("merged SIMD-0772 matches every published registration size with verified signatures", () => {
  const sizes = cases.map(({ wire, expected }) => {
    const result = verifyVoteRegistrationTransaction(wire, expected);
    assert.equal(result.executionVerified, false);
    assert.equal(result.proofVerified, true);
    assert.equal(result.signaturesVerified, true);
    assert.equal(
      result.messageBytes,
      expected.payer === expected.withdrawer ? 3955 : 3987,
    );
    assert.equal(result.fits4096, wire.length <= 4096);
    assert.ok(result.fits8192);
    return result.wireBytes;
  });
  assert.deepEqual(sizes, [4019, 4115, 4020, 4117, 7689, 7786]);
  assert.throws(() => inspectReadiness(cases[1].wire), /v1 size/);
});

test("proof binds vote account, context and the full 1312-byte key", () => {
  const proof = data.slice(1316);
  const challenge = registrationChallenge(voteAccount, publicKey);
  assert.deepEqual(
    Buffer.from(challenge.context),
    Buffer.from("ALPENGLOW_PQ_POP"),
  );
  assert.equal(challenge.message.length, 1344);
  assert.deepEqual(encodeVoteRegistration(voteAccount, publicKey, proof), data);
  assert.throws(
    () => verifyVoteRegistration(addr("different"), data),
    /possession/,
  );
  for (const offset of [0, 3, 4, 1315, 1316, 3735]) {
    const bad = data.slice();
    bad[offset] ^= 1;
    assert.throws(() => verifyVoteRegistration(voteAccount, bad));
  }
  for (const bad of [
    data.slice(0, 1316),
    data.slice(0, -1),
    Buffer.concat([data, Buffer.of(0)]),
  ])
    assert.throws(() => verifyVoteRegistration(voteAccount, bad));
});

const [major, minor] = process.versions.node.split(".").map(Number);
test(
  "OpenSSL independently verifies the proof and rejects a vote context",
  { skip: major < 24 || (major === 24 && minor < 8) },
  () => {
    const key = createPublicKey({
      format: "der",
      type: "spki",
      key: Buffer.concat([
        Buffer.from("30820532300b06096086480165030403110382052100", "hex"),
        publicKey,
      ]),
    });
    const message = Buffer.concat([bs58.decode(voteAccount), publicKey]);
    const valid = (context) =>
      verify(
        null,
        message,
        { key, context: Buffer.from(context) },
        data.subarray(1316),
      );
    assert.ok(valid("ALPENGLOW_PQ_POP"));
    assert.equal(valid("ALPENGLOW_PQF"), false);
  },
);

test("valid outer signature alone cannot authorize substituted accounts or a bad proof", () => {
  for (const index of [
    2,
    3,
    42 + 32,
    42 + 64,
    42 + 32 * 4,
    214,
    215,
    216,
    217,
    218,
    3954,
  ]) {
    const mutated = wire.slice();
    mutated[index] ^= 1;
    mutated.set(
      ed25519.sign(mutated.subarray(0, 3955), seed("withdrawal")),
      3955,
    );
    assert.throws(() => verifyVoteRegistrationTransaction(mutated, expected));
  }
  for (const { wire, expected } of cases) {
    const mutated = wire.slice();
    mutated[wire.length - 1] ^= 1;
    assert.throws(() => verifyVoteRegistrationTransaction(mutated, expected));
    assert.throws(() =>
      verifyVoteRegistrationTransaction(wire.subarray(0, -1), expected),
    );
    assert.throws(() =>
      verifyVoteRegistrationTransaction(
        Buffer.concat([wire, Buffer.of(0)]),
        expected,
      ),
    );
  }
  for (const patch of [
    { publicKey: new Uint8Array(1312) },
    { blockhash: addr("wrong") },
    { payer: addr("wrong") },
    { withdrawer: addr("wrong") },
    { voteAccount: addr("wrong") },
    { computeUnitLimit: 201000 },
    { loadedAccountsDataSizeLimit: 10 },
  ])
    assert.throws(() =>
      verifyVoteRegistrationTransaction(wire, { ...expected, ...patch }),
    );
});

test("shared finalization keys exclude every owner, invalid PDAs are filtered before counting", () => {
  const a = row(addr("A")),
    b = row(addr("B")),
    c = row(addr("C"), new Uint8Array(1312).fill(3));
  const d = { ...row(addr("D"), c.data.subarray(4)), owner: a.voteAccount };
  assert.deepEqual(filterUniqueVoteKeys([a, b, c, d]), {
    eligible: [c.voteAccount],
    excluded: [
      { voteAccount: a.voteAccount, reason: "shared-key" },
      { voteAccount: b.voteAccount, reason: "shared-key" },
      { voteAccount: d.voteAccount, reason: "invalid-registration" },
    ],
  });
  assert.deepEqual(
    filterUniqueVoteKeys([a, { ...b, address: a.address }]).eligible,
    [a.voteAccount],
  );
  assert.throws(() => filterUniqueVoteKeys([a, a]), /Duplicate/);
  assert.throws(() => filterUniqueVoteKeys(new Array(2)));
});

test("file verification works offline and rejects altered policy without leaking input", () => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-registration-"));
  try {
    const packet = join(dir, "signed.bin"),
      policy = join(dir, "policy.json");
    const run = () =>
      spawnSync(
        process.execPath,
        ["cli/vote-registration.mjs", "verify", packet, policy],
        { encoding: "utf8" },
      );
    writeFileSync(packet, wire);
    writeFileSync(
      policy,
      JSON.stringify({
        ...expected,
        publicKey: Buffer.from(publicKey).toString("base64"),
      }),
    );
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).wireBytes, 4019);
    const duplicate = JSON.stringify({
      ...expected,
      publicKey: Buffer.from(publicKey).toString("base64"),
    }).replace("{", '{"computeUnitLimit":5,');
    writeFileSync(policy, duplicate);
    assert.equal(run().status, 1);
    writeFileSync(policy, "do-not-echo");
    const rejected = run();
    assert.equal(rejected.status, 1);
    assert.doesNotMatch(rejected.stderr, /do-not-echo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
