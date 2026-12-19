import { test } from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import {
  deriveFinalityRegistration,
  parseFinalityRegistration,
  decodeFinalityRegistrationInstruction,
  finalityEpochDigest,
  authenticateFinalityEpoch,
} from "../src/capsules/finality-stake.js";

const address = (i) => bs58.encode(new Uint8Array(32).fill(i));
const key = (i) => new Uint8Array(1312).fill(i);
const validator = (i) => ({
  voteAccount: address(i),
  stake: i === 250 ? "0" : String(i),
  publicKey: key(i),
});
const epoch = () => ({
  genesisHash: address(42),
  epoch: "15",
  firstSlot: "200",
  lastSlot: "299",
  validators: [1, 2, 250].map(validator),
});

// @solana/web3.js PublicKey.findProgramAddressSync returned bumps 252 and 254.
const firstPda = "En9zAUNGbVzycyk5LNcxsEhHfCsxeP8MzP4UDMvz2PL8";
const secondPda = "8q5WjUAHocwSG4eKazmbkJUMsTTz5YKXf8E3Vg8yi47b";
const registration = () => ({
  voteAccount: address(1),
  address: firstPda,
  owner: "Vote111111111111111111111111111111111111111",
  data: Buffer.concat([Buffer.from("PQF1"), key(1)]),
});

test("draft registration uses the canonical Vote Program PDA and copies the key", () => {
  assert.equal(deriveFinalityRegistration(address(1)), firstPda);
  assert.equal(deriveFinalityRegistration(address(2)), secondPda);
  const record = registration();
  const parsed = parseFinalityRegistration(record);
  record.data.fill(0);
  assert.deepEqual(parsed, key(1));
  assert.throws(() => deriveFinalityRegistration(address(0)));
});

test("reject wrong vote account, owner, PDA, length and account tag", () => {
  const input = registration();
  for (const change of [
    { voteAccount: address(2) },
    { owner: address(2) },
    { address: secondPda },
    { data: input.data.subarray(0, 1315) },
    { data: Buffer.concat([input.data, Buffer.of(0)]) },
    { data: Buffer.concat([Buffer.from("PQF2"), key(1)]) },
    { data: Buffer.concat([Buffer.of(21, 0, 0, 0), key(1)]) },
    { data: Array.from(input.data) },
  ]) {
    assert.throws(() => parseFinalityRegistration({ ...input, ...change }));
  }
});

test("instruction 21 accepts a trailing extension, unlike PQF1 account data", () => {
  const data = Buffer.concat([Buffer.of(21, 0, 0, 0), key(7), Buffer.of(99)]);
  assert.deepEqual(decodeFinalityRegistrationInstruction(data), key(7));
  assert.deepEqual(
    decodeFinalityRegistrationInstruction(data.subarray(0, 1316)),
    key(7),
  );
  assert.throws(() =>
    decodeFinalityRegistrationInstruction(data.subarray(0, 1315)),
  );
  assert.throws(() =>
    decodeFinalityRegistrationInstruction(registration().data),
  );
  data.writeUInt32BE(21);
  assert.throws(() => decodeFinalityRegistrationInstruction(data));
});

// Cross-checked with Python hashlib and struct.pack("<QQQI", 15, 200, 299, 3)
// followed by the three entries in decoded vote address order (01, 02, fa).
const digest =
  "eb3964898f77dbed9d404c200f413250908637c0bb6cc00ce5e14d6a83738b84";

test("the independent epoch pin covers the complete set regardless of order", () => {
  const record = epoch();
  assert.equal(finalityEpochDigest(record), digest);
  record.validators.reverse();
  assert.equal(finalityEpochDigest(record), digest);
  const trusted = authenticateFinalityEpoch(record, digest);
  assert.equal(trusted.totalStake, 3n);
  assert.equal(trusted.validators.size, 3);
  assert.equal(trusted.validators.get(address(250)).stake, 0n);
  record.validators[0].publicKey.fill(10);
  record.validators[1].stake = "100";
  record.epoch = "20";
  record.validators.length = 0;
  assert.deepEqual(trusted.validators.get(address(250)).publicKey, key(250));
  assert.equal(trusted.validators.get(address(2)).stake, 2n);
  assert.equal(trusted.epoch, "15");
});

test("no proof-supplied changes to pins, schedule, participants, stake or epoch keys", () => {
  for (const pin of [
    undefined,
    null,
    0,
    {},
    digest.toUpperCase(),
    digest.slice(1),
  ]) {
    assert.throws(() => authenticateFinalityEpoch(epoch(), pin));
  }
  const record = epoch();
  for (const patch of [
    { genesisHash: address(3) },
    { epoch: "16" },
    { firstSlot: "199" },
    { lastSlot: "300" },
    { validators: record.validators.slice(0, 2) }, // Even a zero-weight row is committed.
    { validators: [...record.validators, validator(3)] },
  ]) {
    assert.throws(
      () => authenticateFinalityEpoch({ ...record, ...patch }, digest),
      /digest mismatch/,
    );
  }
  for (const patch of [
    { voteAccount: address(5) },
    { stake: "0" },
    { publicKey: key(6) },
  ]) {
    const changed = epoch();
    Object.assign(changed.validators[1], patch);
    assert.throws(
      () => authenticateFinalityEpoch(changed, digest),
      /digest mismatch/,
    );
  }
});

test("stake sums use exact integers and all numeric fields require canonical u64 strings", () => {
  const max = "18446744073709551615";
  const large = epoch();
  large.validators[0].stake = large.validators[1].stake = max;
  const pin = finalityEpochDigest(large);
  assert.equal(
    authenticateFinalityEpoch(large, pin).totalStake,
    BigInt(max) * 2n,
  );
  large.validators[0].stake = "18446744073709551614";
  assert.notEqual(finalityEpochDigest(large), pin);
  const initial = { ...epoch(), epoch: "0", firstSlot: "0", lastSlot: "0" };
  assert.equal(finalityEpochDigest(initial).length, 64);
  for (const invalid of [
    0,
    1,
    0n,
    "",
    "-1",
    "01",
    " 1",
    "0.1",
    "0x2",
    "18446744073709551616",
  ]) {
    for (const prop of ["epoch", "firstSlot", "lastSlot"]) {
      assert.throws(() => finalityEpochDigest({ ...epoch(), [prop]: invalid }));
    }
    const bad = epoch();
    bad.validators[0].stake = invalid;
    assert.throws(() => finalityEpochDigest(bad));
  }
});

test("reject ambiguous or empty admissions, malformed identities and invalid schedules", () => {
  const record = epoch();
  const first = record.validators[0];
  for (const validators of [
    [],
    Array(4097).fill(first),
    Array(1),
    [validator(250)],
    [first, { ...validator(2), voteAccount: first.voteAccount }],
    [first, { ...validator(2), publicKey: key(1) }],
    [{ ...first, voteAccount: "1" + first.voteAccount }],
    [{ ...first, voteAccount: address(0) }],
    [{ ...first, publicKey: key(1).subarray(1) }],
    [{ ...first, publicKey: new Uint8Array(1313) }],
    [{ ...first, publicKey: "a".repeat(1312) }],
    [{ ...first, untrusted: true }],
    [
      {
        ...first,
        get stake() {
          return "1";
        },
      },
    ],
  ]) {
    assert.throws(() => finalityEpochDigest({ ...record, validators }));
  }
  for (const patch of [
    { firstSlot: "300" },
    { genesisHash: "test" },
    { totalStake: "1" },
  ]) {
    assert.throws(() => finalityEpochDigest({ ...record, ...patch }));
  }
});
