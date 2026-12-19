import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  createFinalityObserver,
  finalityEpochDigest,
  SIMD_0772,
  verifyFinalityBundle,
} from "qavvi-agent-kit/solana/finality";
import { openFinalityIndex } from "qavvi-agent-kit/solana/finality/service";
import { openFinalityJournal } from "../src/capsules/finality-journal.js";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";

const read = (name) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/finality-demo/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const trust = read("trust");
const {
  epochs,
  proofs: [first, later, gap],
} = read("bundle");
const target = read("target");
const firstTarget = { slot: first.slot, blockId: first.blockId };
const decode = (chunk) => Buffer.from(chunk, "base64");
const feed = (index, chunks) =>
  chunks.map((chunk) => index.push(decode(chunk)));
const digest = (record) =>
  finalityEpochDigest({
    ...record,
    validators: record.validators.map((row) => ({
      ...row,
      publicKey: decode(row.publicKey),
    })),
  });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-index-"));
  const path = join(dir, "votes.sqlite");
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open(anchor, options = {}) {
    const index = openFinalityIndex({
      path,
      trust,
      epochs,
      anchor,
      ...options,
    });
    handles.push(index);
    return index;
  }
  return { path, open };
}

test("a crash after commit restores complete votes beyond the saved anchor and discards unfinished packets", (t) => {
  const { path, open } = fixture(t);
  const index = open();
  feed(index, first.chunks);
  const pin = index.head();
  index.close();
  // Kill a real process after two additional commits, before it updates the pin.
  const moduleURL = import.meta
    .resolve("qavvi-agent-kit/solana/finality/service");
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { readFileSync } from "node:fs";
    import { openFinalityIndex } from ${JSON.stringify(moduleURL)};
    const { options, chunks } = JSON.parse(readFileSync(0,"utf8"));
    const index = openFinalityIndex(options);
    for (const chunk of chunks) index.push(Buffer.from(chunk,"base64"));
    if (index.status().pendingVotes !== 1 || index.head().count !== 4) process.exit(1);
    process.kill(process.pid, "SIGKILL");
  `,
    ],
    {
      encoding: "utf8",
      timeout: 15000,
      input: JSON.stringify({
        options: { path, trust, epochs, anchor: pin.digest },
        chunks: [...later.chunks, gap.chunks[0]],
      }),
    },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const resumed = open(pin.digest);
  assert.equal(resumed.head().count, 4);
  assert.equal(resumed.status().pendingVotes, 0);
  assert.equal(resumed.inspectBlock(target).state, "waiting-for-epoch");
  assert.throws(() => resumed.exportBundle(target), /earlier epoch/);
  feed(resumed, gap.chunks);
  assert.equal(resumed.inspectBlock(target).state, "verified");
  const expected = createFinalityObserver(trust, epochs);
  for (const proof of [first, later, gap]) feed(expected, proof.chunks);
  assert.deepEqual(resumed.status(), expected.status());
  const head = resumed.head();
  resumed.close();
  const again = open(head.digest);
  assert.deepEqual(again.head(), head);
  assert.deepEqual(again.exportBundle(target), expected.exportBundle(target));
  assert.deepEqual(
    verifyFinalityBundle(again.exportBundle(target), trust, target),
    expected.verifyBlock(target),
  );
});

test("the index persists only accepted votes and requires a retained pin to reject rollback", (t) => {
  const { path, open } = fixture(t);
  const index = open();
  const [a, b, c, d, e, f] = first.chunks.map(decode);
  const bad = Buffer.from(c);
  bad[100] ^= 1;
  const empty = index.head();
  assert.deepEqual([a, b, bad].map(index.push), [
    "pending",
    "pending",
    "dropped",
  ]);
  assert.deepEqual(index.head(), empty);
  assert.deepEqual([b, a, c].map(index.push), [
    "pending",
    "pending",
    "counted",
  ]);
  const partial = index.head();
  assert.equal(partial.count, 1);
  index.close();
  copyFileSync(path, path + ".earlier");
  assert.throws(() => open(), /already exists/);
  assert.throws(() => open("0".repeat(64)), /authenticate/);
  assert.throws(
    () =>
      open(partial.digest, {
        trust: { ...trust, shredVersion: trust.shredVersion + 1 },
      }),
    /authenticate/,
  );
  const resumed = open(partial.digest);
  assert.equal(resumed.inspectBlock(firstTarget).state, "collecting");
  assert.deepEqual([a, b, c].map(resumed.push), [
    "dropped",
    "dropped",
    "dropped",
  ]);
  assert.deepEqual(resumed.head(), partial);
  assert.deepEqual([f, e, d].map(resumed.push), [
    "pending",
    "pending",
    "quorum",
  ]);
  const complete = resumed.head();
  assert.equal(complete.count, 2);
  assert.throws(
    () => open(complete.digest, { path: path + ".earlier" }),
    /authenticate/,
  );
  resumed.close();
  resumed.close();
  assert.throws(() => resumed.status());
  assert.throws(() => resumed.push(a));
  assert.throws(() => resumed.head());
  assert.equal(open(complete.digest).verifyBlock(firstTarget).slot, first.slot);
});

test("trusted epoch extensions preserve prior records including the stake of nonvoters", (t) => {
  const { open } = fixture(t);
  const limited = {
    trust: { ...trust, epochDigests: trust.epochDigests.slice(0, 2) },
    epochs: epochs.slice(0, 2),
  };
  const original = open(undefined, limited);
  feed(original, first.chunks);
  assert.ok(
    feed(original, later.chunks).every((result) => result === "dropped"),
  );
  const pin = original.head();
  original.close();
  const extended = open(pin.digest);
  feed(extended, later.chunks);
  const next = extended.head();
  extended.close();
  assert.throws(() => open(pin.digest, limited), /trusted epoch/);
  const changed = structuredClone(epochs);
  changed[3].validators[2].stake = "31";
  const changedTrust = { ...trust, epochDigests: changed.map(digest) };
  // Even a newly authenticated snapshot cannot redefine a recorded quorum.
  assert.throws(
    () => open(next.digest, { trust: changedTrust, epochs: changed }),
    /trusted epoch/,
  );
  const resumed = open(next.digest);
  feed(resumed, gap.chunks);
  assert.equal(resumed.verifyBlock(target).slot, target.slot);
});

test("a stale writer cannot count a quorum and concurrent changes invalidate cached and asynchronous decisions", async (t) => {
  const { open } = fixture(t);
  const writer = open();
  feed(writer, first.chunks);
  feed(writer, later.chunks.slice(0, 3));
  const pin = writer.head();
  const stale = open(pin.digest);
  const cached = open(pin.digest);
  const ancestry = open(pin.digest);
  const parent = { slot: "1049", blockId: later.blockId };
  await assert.rejects(
    ancestry.verifyAncestor(parent, firstTarget, async () => {
      feed(writer, gap.chunks);
      return parent;
    }),
    /changed/,
  );
  assert.throws(() => cached.exportBundle(firstTarget), /changed/);
  assert.throws(() => cached.inspectBlock(firstTarget));
  assert.throws(() => feed(stale, later.chunks.slice(3)), /changed/);
  assert.throws(() => stale.status());
  assert.throws(() => stale.verifyBlock(firstTarget));
  assert.equal(writer.head().count, 5);
  assert.equal(writer.inspectBlock(target).state, "collecting");
  assert.deepEqual(open(pin.digest).status(), writer.status());
});

test("recovery validates vote signatures even when the journal hash chain and anchor are valid", (t) => {
  const { open, path } = fixture(t);
  const index = open();
  feed(index, first.chunks.slice(0, 3));
  const pin = index.head();
  index.close();
  // Append a syntactically valid second vote using the storage layer directly.
  const {
    genesisHash,
    activationSlot,
    activationEpoch,
    shredVersion,
    epochDigests,
  } = trust;
  const header = JSON.stringify({
    format: "qavvi.simd-0772.index.v1",
    revision: SIMD_0772.revision,
    genesisHash,
    activationSlot,
    activationEpoch,
    shredVersion,
    activationPins: epochDigests.slice(0, 2),
  });
  const journal = openFinalityJournal({ path, header, anchor: pin.digest });
  let head;
  try {
    journal.replay(() => {});
    const [count, commitment] = JSON.parse(journal.read(1));
    const chunks = first.chunks.slice(3);
    const damaged = decode(chunks[0]);
    damaged[100] ^= 1;
    chunks[0] = damaged.toString("base64");
    head = journal.append(JSON.stringify([count, commitment, chunks]));
  } finally {
    journal.close();
  }
  for (const anchor of [pin.digest, head.digest])
    assert.throws(() => open(anchor), /invalid or repeated vote/);
});

test("a conflicting quorum is durably recorded before halting and replay never revives the old decision", (t) => {
  const { open } = fixture(t);
  const { publicKey, secretKey } = ml_dsa44.keygen();
  const voteAccount = epochs[0].validators[0].voteAccount;
  const records = epochs.slice(0, 2).map((record) => ({
    ...record,
    validators: [
      {
        voteAccount,
        stake: "100",
        publicKey: Buffer.from(publicKey).toString("base64"),
      },
    ],
  }));
  const options = {
    trust: { ...trust, epochDigests: records.map(digest) },
    epochs: records,
  };
  function sign(block) {
    const message = Buffer.alloc(40);
    message.writeBigUInt64LE(BigInt(block.slot));
    message.set(bs58.decode(block.blockId), 8);
    const signature = ml_dsa44.sign(message, secretKey, {
      context: Buffer.from("ALPENGLOW_PQF"),
    });
    return encodeVerifiedChunks(
      { ...block, voteAccount, signature },
      trust.shredVersion,
    );
  }
  const index = open(undefined, options);
  feed(index, sign(firstTarget));
  const pin = index.head();
  assert.equal(index.inspectBlock(firstTarget).state, "verified");
  const conflict = { code: "QAVVI_FINALITY_CONFLICT" };
  assert.throws(
    () => feed(index, sign({ ...firstTarget, blockId: later.blockId })),
    conflict,
  );
  const halted = index.head();
  assert.equal(halted.count, 2);
  assert.throws(() => index.status());
  assert.throws(() => index.exportBundle(firstTarget));
  index.close();
  for (const anchor of [pin.digest, halted.digest])
    assert.throws(() => open(anchor, options), conflict);
});
