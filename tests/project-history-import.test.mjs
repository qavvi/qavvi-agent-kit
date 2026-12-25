import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as sdk from "qavvi-agent-kit/solana/project-history";

const bytes = (name) =>
  readFileSync(new URL(`./fixtures/project-${name}.json`, import.meta.url));
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const history = JSON.parse(bytes("history"));
const { mint: expectedMint } = history;
const prefix = { mint: expectedMint, rows: history.rows.slice(0, 1) };
const first = sdk.verifyProjectHistory(prefix, { expectedMint }).checkpoint;
const invalidHistory = { message: "Could not parse the project history." };
const invalidCheckpoint = {
  message: "Could not parse the project checkpoint.",
};

test("a byte import verifies signed records separately and never advances a saved pin", () => {
  const checkpoint = sdk.parseProjectCheckpoint(encode(first), expectedMint);
  assert.ok(Object.isFrozen(checkpoint));
  assert.deepEqual(checkpoint, first);
  const options = { expectedMint, checkpoint };
  const original = sdk.parseProjectHistory(encode(prefix));
  const candidate = sdk.parseProjectHistory(bytes("history"));
  assert.deepEqual(candidate, history);
  assert.equal(sdk.verifyProjectHistory(original, options).status, "unchanged");
  assert.equal(
    sdk.compareProjectHistories(original, candidate, options).status,
    "advanced",
  );
  assert.equal(sdk.checkProjectHistoryPin(candidate, options).allowed, false);
  assert.deepEqual(checkpoint, first);
  const edited = structuredClone(prefix);
  edited.rows[0].hash = "0".repeat(64);
  const unverified = sdk.parseProjectHistory(encode(edited));
  assert.throws(
    () => sdk.verifyProjectHistory(unverified, options),
    /Could not verify/,
  );
  assert.deepEqual(checkpoint, first);
});

test("raw history and checkpoint input keep duplicate and rounded fields detectable", () => {
  const { export: bundle, evidence } = JSON.parse(bytes("mainnet-observation"));
  const raw = JSON.stringify(bundle);
  const slot = '"slot":' + evidence.transaction.slot;
  const pins = { expectedMint: bundle.mint };
  assert.equal(
    sdk.compareProjectLaunchObservation(
      sdk.parseProjectHistory(Buffer.from(raw)),
      pins,
      evidence,
    ).transactionMatched,
    true,
  );
  for (const changed of [
    raw.replace('"mint":', '"mint":"discarded","mint":'),
    raw.replace('"mint":', String.raw`"m\u0069nt":"discarded","mint":`),
    raw.replace(slot, slot + ".00000000001"),
  ]) {
    assert.notEqual(changed, raw);
    assert.deepEqual(JSON.parse(changed), bundle);
    assert.throws(
      () => sdk.parseProjectHistory(Buffer.from(changed)),
      invalidHistory,
    );
  }
  const text = JSON.stringify(first).replace(
    '"creator":',
    '"creator":"discarded","creator":',
  );
  assert.deepEqual(JSON.parse(text), first);
  assert.throws(
    () => sdk.parseProjectCheckpoint(Buffer.from(text), expectedMint),
    invalidCheckpoint,
  );
});

test("checkpoint shape and the independently supplied mint must match", () => {
  for (const mint of [
    undefined,
    JSON.parse(bytes("qavvi")).mint,
    "bad-address",
  ]) {
    assert.throws(
      () => sdk.parseProjectCheckpoint(encode(first), mint),
      invalidCheckpoint,
    );
  }
  assert.throws(
    () =>
      sdk.parseProjectCheckpoint(
        encode({ ...first, mint: "bad-address" }),
        "bad-address",
      ),
    invalidCheckpoint,
  );
  for (const change of [
    { sequence: -1 },
    { sequence: 4096 },
    { headHash: "a".repeat(64) },
    { format: "unknown" },
    { extra: true },
  ])
    assert.throws(
      () =>
        sdk.parseProjectCheckpoint(
          encode({ ...first, ...change }),
          expectedMint,
        ),
      invalidCheckpoint,
    );
  assert.throws(
    () => sdk.parseProjectCheckpoint(encode(prefix), expectedMint),
    invalidCheckpoint,
  );
  for (const value of [
    first,
    { ...prefix, more: true },
    { ...prefix, rows: [] },
    { ...prefix, rows: Array(4097).fill(null) },
  ])
    assert.throws(() => sdk.parseProjectHistory(encode(value)), invalidHistory);
});

test("bounded decoding uses the actual byte view, including slices and cross-realm arrays", () => {
  const pin = encode(first);
  const padded = Buffer.alloc(4098, 32);
  padded.set(pin, 1);
  assert.deepEqual(
    sdk.parseProjectCheckpoint(padded.subarray(1, 4097), expectedMint),
    first,
  );
  const long = padded.subarray(1);
  assert.throws(
    () => sdk.parseProjectCheckpoint(long, expectedMint),
    invalidCheckpoint,
  );
  Object.defineProperties(long, {
    length: { value: 1 },
    byteLength: { value: 1 },
  });
  assert.throws(
    () => sdk.parseProjectCheckpoint(long, expectedMint),
    invalidCheckpoint,
  );
  const other = runInNewContext("new Uint8Array(input)", { input: pin });
  assert.deepEqual(sdk.parseProjectCheckpoint(other, expectedMint), first);
  const large = new Uint8Array(32 * 1024 * 1024 + 1);
  large.fill(32);
  large.set(encode(prefix));
  assert.deepEqual(sdk.parseProjectHistory(large.subarray(0, -1)), prefix);
  assert.throws(() => sdk.parseProjectHistory(large), invalidHistory);
});

test("failed imports disclose no raw data or nested parser exceptions", () => {
  for (const input of [
    Buffer.from('{"private-marker": invalid}'),
    Buffer.concat([Buffer.from([0xff]), encode(prefix)]),
    Buffer.from("\ufeff" + JSON.stringify(prefix)),
    Buffer.from('{"x":' + "[".repeat(32) + "0" + "]".repeat(32) + "}"),
    JSON.stringify(prefix),
    new DataView(encode(first).buffer),
    new Uint16Array(4),
    null,
  ]) {
    for (const [parse, error] of [
      [() => sdk.parseProjectHistory(input), invalidHistory],
      [
        () => sdk.parseProjectCheckpoint(input, expectedMint),
        invalidCheckpoint,
      ],
    ])
      assert.throws(
        parse,
        (e) =>
          e.message === error.message &&
          !("cause" in e) &&
          !String(e.stack).includes("private-marker"),
      );
  }
});
