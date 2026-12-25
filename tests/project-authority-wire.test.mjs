import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  compareProjectAuthorityObservation,
  projectAuthorityAccounts,
  verifyProjectHistory,
} from "qavvi-agent-kit/solana/project-history";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/project-" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const registration = fixture("qavvi");
const launch = fixture("mainnet-observation").export;
const direct = fixture("authority-direct");
const shared = fixture("authority-shared");
const floor = 485596323;
const failure =
  /Could not compare the signed project with the supplied authority observation/;
const pins = { expectedMint: launch.mint };
const verify = (observation) =>
  compareProjectAuthorityObservation(launch, pins, observation, floor);

function reject(change, reason) {
  const observation = structuredClone(shared);
  change(observation);
  assert.throws(() => verify(observation), failure, reason);
}

// Keep the RPC envelope consistent when testing the decoded bytes.
function rejectBytes(index, change, reason) {
  reject(({ accounts }) => {
    const account = accounts.value[index];
    const bytes = Buffer.from(account.data[0], "base64");
    const result = change(bytes);
    const wire = Buffer.isBuffer(result) ? result : bytes;
    account.data[0] = wire.toString("base64");
    account.space = wire.length;
  }, reason);
}

test("the caller pins an ordered pair of addresses for exactly one mint and cluster", () => {
  for (const [bundle, evidence] of [
    [registration, direct],
    [launch, shared],
  ]) {
    assert.deepEqual(projectAuthorityAccounts(bundle.mint), evidence.addresses);
    assert.doesNotThrow(() =>
      compareProjectAuthorityObservation(
        bundle,
        { expectedMint: bundle.mint },
        evidence,
        floor,
      ),
    );
  }
  for (const mint of [
    undefined,
    "11111111111111111111111111111111",
    launch.mint + " ",
  ])
    assert.throws(() => projectAuthorityAccounts(mint));
  assert.throws(() => verify(direct));
  reject(
    (v) => (v.genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1"),
    "wrong cluster",
  );
  reject((v) => (v.minimumSlot = floor), "extra top-level field");
  reject((v) => v.addresses.reverse(), "wrong address order");
  reject((v) => v.accounts.value.reverse(), "wrong account order");
  reject((v) => v.addresses.pop(), "missing address");
  reject((v) => v.accounts.value.push(v.accounts.value[0]), "extra account");
  for (const i of [0, 1])
    reject((v) => (v.addresses[i] = direct.addresses[i]), "different mint");
});

test("missing array elements and getters cannot stand in for RPC values", () => {
  reject((v) => delete v.accounts.value[1], "sparse account pair");
  let reads = 0;
  reject(
    (v) =>
      Object.defineProperty(v.accounts.context, "slot", {
        get() {
          reads++;
          return floor;
        },
      }),
    "slot getter",
  );
  assert.equal(reads, 0);
});

test("the slot floor is positive, mandatory and independent of the observation", () => {
  for (const value of [
    undefined,
    null,
    0,
    -1,
    0.5,
    String(floor),
    floor + 1,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.throws(() =>
      compareProjectAuthorityObservation(launch, pins, shared, value),
    );
  for (const slot of [
    floor - 1,
    floor + 0.5,
    String(floor),
    Number.MAX_SAFE_INTEGER + 1,
  ])
    reject((v) => (v.accounts.context.slot = slot), "invalid observation slot");
});

test("matching accounts cannot rescue a changed signed record or override a saved checkpoint", () => {
  const { checkpoint } = verifyProjectHistory(launch, pins);
  const hash = "a".repeat(64);
  for (const change of [
    { sequence: 1, headHash: hash },
    { firstHash: hash, headHash: hash },
  ])
    assert.throws(() =>
      compareProjectAuthorityObservation(
        launch,
        { ...pins, checkpoint: { ...checkpoint, ...change } },
        shared,
        floor,
      ),
    );
  for (const mutate of [
    (record) => (record.payload.description += "!"),
    (record) => (record.signature += "\n"),
    (record) =>
      (record.walletSignature = registration.rows[0].record.walletSignature),
  ]) {
    const changed = structuredClone(launch);
    mutate(changed.rows[0].record);
    assert.throws(() =>
      compareProjectAuthorityObservation(changed, pins, shared, floor),
    );
  }
});

test("both account envelopes require their own program, canonical base64 and matching size", () => {
  for (const index of [0, 1]) {
    for (const change of [
      (a) => (a.pubkey = shared.addresses[1 - index]),
      (a) => (a.owner = shared.accounts.value[1 - index].owner),
      (a) => (a.executable = true),
      (a) => (a.executable = 0),
      (a) => a.space++,
      (a) => (a.data[1] = "base58"),
      (a) => (a.data[0] += "\n"),
      (a) => a.data.push("extra"),
    ])
      reject(
        (v) => change(v.accounts.value[index]),
        "invalid account " + index,
      );
  }
});

test("truncated, unknown and oversized account layouts fail even with matching space", () => {
  for (const [index, lengths] of [
    [0, [80, 205, 207]],
    [1, [147, 1023, 1025]],
  ]) {
    for (const length of lengths)
      rejectBytes(
        index,
        (b) => Buffer.concat([b], length),
        "unsupported size " + length,
      );
    rejectBytes(index, (b) => (b[0] ^= 1), "wrong discriminator");
  }
  for (const i of [48, 81, 82, 123, 124])
    rejectBytes(0, (b) => (b[i] = 2), "invalid curve boolean at " + i);
});

test("a sharing account binds its PDA bump, mint, version, status and revocation flag", () => {
  rejectBytes(1, (b) => (b[8] ^= 1), "wrong bump");
  rejectBytes(1, (b) => (b[11] ^= 1), "different mint");
  for (const version of [0, 3])
    rejectBytes(1, (b) => (b[9] = version), "unknown version");
  rejectBytes(1, (b) => (b[10] = 2), "unknown status");
  rejectBytes(1, (b) => (b[75] = 2), "invalid revoked flag");
});

test("fee entries require a bounded count and a unique positive distribution totaling 10,000 bps", () => {
  for (const count of [0, 0xffffffff])
    rejectBytes(
      1,
      (b) => b.writeUInt32LE(count, 76),
      "invalid recipient count",
    );
  rejectBytes(
    1,
    (b) => {
      // Eleven distinct beneficiaries would still sum to 10,000 bps.
      b.writeUInt32LE(11, 76);
      for (let i = 0; i < 11; i++) {
        const offset = 80 + i * 34;
        b.fill(i + 1, offset, offset + 32);
        b.writeUInt16LE(i === 10 ? 1000 : 900, offset + 32);
      }
    },
    "too many recipients",
  );
  rejectBytes(1, (b) => b.copy(b, 114, 80, 112), "duplicate address");
  rejectBytes(1, (b) => b.fill(0, 80, 112), "empty address");
  rejectBytes(1, (b) => b.writeUInt16LE(8999, 112), "low total");
  rejectBytes(1, (b) => b.writeUInt16LE(9001, 112), "high total");
  rejectBytes(
    1,
    (b) => {
      b.writeUInt16LE(10000, 112);
      b.writeUInt16LE(0, 146);
    },
    "zero second share with valid total",
  );
});
