import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { createDemoInclusion } from "../scripts/finality-fec.mjs";
import { buildConsensusProof } from "../src/capsules/consensus-build.js";
import { verifyConsensusTransaction } from "../src/capsules/consensus.js";
import { bootstrapFinality } from "../src/capsules/finality-bootstrap.js";
import { encodeFinalityFrame } from "../src/capsules/finality-capture.js";
import { finalityEpochDigest } from "../src/capsules/finality-stake.js";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";

const pin = "23d1d62c8a9b27a33123f14f4d76c9d98699cd96caef03cd8356a658268f05f1";
const demo = (name) =>
  new URL("../examples/solana/consensus-demo/" + name, import.meta.url);
const read = (name) => readFileSync(demo(name));
const json = (name) => JSON.parse(read(name));
const capture = (chunks) =>
  Buffer.concat(
    chunks.map((s) => encodeFinalityFrame(Buffer.from(s, "base64"))),
  );

function raw() {
  const { trust, epochs } = bootstrapFinality(read("replay.json"), pin);
  const shreds = read("shreds.bin");
  return {
    trust,
    epochs,
    wire: read("signed.bin"),
    target: json("target.json"),
    block: json("block.json"),
    votes: read("votes.capture"),
    dataShreds: Array.from({ length: shreds.length / 1203 }, (_, i) =>
      shreds.subarray(i * 1203, (i + 1) * 1203),
    ),
  };
}

test("offline assembly snapshots raw capture inputs and produces a portable indirect proof", async (t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  );
  const input = raw();
  const pending = buildConsensusProof(input);
  input.votes.fill(0);
  input.wire.fill(0);
  input.block.links.length = 0;
  input.target.slot = "0";
  input.trust.epochDigests.length = 0;
  input.epochs.length = 0;
  input.dataShreds[32].fill(0);
  const { proof, result } = await pending;
  assert.equal(result.parentLinks, 2);
  assert.equal(result.certificate.slot, "1204");
  assert.equal(result.transactionInclusionVerified, true);
  assert.equal(result.executionVerified, false);
  assert.equal(proof.inclusion.dataShreds.length, 32);
  assert.deepEqual(Object.keys(proof).sort(), [
    "bundle",
    "descendant",
    "inclusion",
    "links",
  ]);
  const { trust, target, wire } = raw();
  assert.deepEqual(
    await verifyConsensusTransaction({
      trust,
      target,
      wire,
      proof: JSON.parse(JSON.stringify(proof)),
    }),
    result,
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("the direct path builds without accepting any descendant or links", async () => {
  const data = (name) =>
    JSON.parse(
      readFileSync(
        new URL(
          "../examples/solana/settlement-demo/" + name + ".json",
          import.meta.url,
        ),
      ),
    );
  const trust = data("trust");
  const { target, wire: encoded } = data("expected");
  const wire = Buffer.from(encoded, "base64");
  const { bundle } = data("proof");
  const slot = createDemoInclusion(wire, target.slot, trust.shredVersion);
  const { parentSlot, parentBlockId } = slot.proof;
  const result = await buildConsensusProof({
    trust,
    target,
    wire,
    epochs: bundle.epochs,
    block: { parentSlot, parentBlockId, firstShredIndex: slot.firstShredIndex },
    votes: capture(bundle.proofs.flatMap((p) => p.chunks)),
    dataShreds: slot.fullDataShreds.map((s) => Buffer.from(s, "base64")),
  });
  assert.equal(result.result.kind, "direct");
  assert.deepEqual(Object.keys(result.proof).sort(), ["bundle", "inclusion"]);
  assert.deepEqual(
    await verifyConsensusTransaction({
      trust,
      target,
      wire,
      proof: result.proof,
    }),
    result.result,
  );
});

test("broken framing, votes, shreds, parent commitments and unexpected fields fail closed", async () => {
  for (const change of [
    (x) => (x.votes = Buffer.concat([x.votes, Buffer.of(0)])),
    (x) => (x.votes[0] = 0),
    (x) => (x.votes[100] ^= 1),
    (x) => x.dataShreds.pop(),
    (x) => x.dataShreds.reverse(),
    (x) => (x.dataShreds[35][120] ^= 1),
    (x) => (x.dataShreds[95][120] ^= 1),
    (x) => (x.wire[1000] ^= 1),
    (x) => x.epochs.pop(),
    (x) => x.trust.shredVersion++,
    (x) => (x.block.firstShredIndex = 0),
    (x) => (x.block.parentSlot = "1198"),
    (x) => delete x.block.descendant,
    (x) => x.block.links.pop(),
    (x) => (x.block.links[1].slot = "1203"),
    (x) => (x.block.extra = "do not include"),
    (x) => (x.proof = json("proof.json")),
  ]) {
    const input = raw();
    change(input);
    await assert.rejects(
      buildConsensusProof(input),
      undefined,
      change.toString(),
    );
  }
});

test("a late certificate omitted by one-proof-per-epoch export still blocks incompatible ancestry", async () => {
  const input = raw();
  const { publicKey, secretKey } = ml_dsa44.keygen();
  const voteAccount = bs58.encode(Buffer.alloc(32, 8));
  const { genesisHash, shredVersion } = input.trust;
  const records = [12, 13].map((n) => ({
    genesisHash,
    epoch: String(n),
    firstSlot: String(100 * n),
    lastSlot: String(100 * n + 99),
    validators: [{ voteAccount, publicKey, stake: "100" }],
  }));
  input.trust = {
    genesisHash,
    shredVersion,
    activationEpoch: "12",
    activationSlot: "1200",
    epochDigests: records.map(finalityEpochDigest),
  };
  input.epochs = records.map((record) => ({
    ...record,
    validators: [
      {
        ...record.validators[0],
        publicKey: Buffer.from(publicKey).toString("base64"),
      },
    ],
  }));
  function vote({ slot, blockId }) {
    const message = Buffer.alloc(40);
    message.writeBigUInt64LE(BigInt(slot));
    message.set(bs58.decode(blockId), 8);
    const signature = ml_dsa44.sign(message, secretKey, {
      context: Buffer.from("ALPENGLOW_PQF"),
    });
    return capture(
      encodeVerifiedChunks(
        { slot, blockId, voteAccount, signature },
        shredVersion,
      ),
    );
  }
  try {
    const valid = vote(input.block.descendant);
    input.votes = valid;
    assert.equal((await buildConsensusProof(input)).result.kind, "ancestor");
    for (const slot of ["1201", "1202"]) {
      input.votes = Buffer.concat([
        valid,
        vote({ slot, blockId: voteAccount }),
      ]);
      await assert.rejects(
        buildConsensusProof(input),
        /conflicts with direct proof/,
      );
    }
  } finally {
    secretKey.fill(0);
  }
});

const args = [
  "--trust",
  "trust-local.json",
  "--target",
  "target.json",
  "--wire",
  "signed.bin",
  "--epochs",
  "epochs.json",
  "--votes",
  "votes.capture",
  "--shreds",
  "shreds.bin",
  "--block",
  "block.json",
  "--out",
  "rebuilt.json",
];

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-consensus-build-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (name) => join(cwd, name);
  for (const name of [
    "replay.json",
    "target.json",
    "signed.bin",
    "votes.capture",
    "shreds.bin",
    "block.json",
  ])
    copyFileSync(demo(name), path(name));
  function cli(name, options) {
    const file = fileURLToPath(
      new URL("../cli/" + name + ".mjs", import.meta.url),
    );
    const guard =
      "data:text/javascript," +
      encodeURIComponent(
        'globalThis.fetch=()=>{throw Error("unexpected network call")}',
      );
    return spawnSync(process.execPath, ["--import", guard, file, ...options], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
    });
  }
  const boot = cli("bootstrap-finality", [
    "--replay",
    "replay.json",
    "--sha256",
    pin,
    "--trust-out",
    "trust-local.json",
    "--epochs-out",
    "epochs.json",
  ]);
  assert.equal(boot.status, 0, boot.stderr);
  return { path, cli };
}

test("CLI round trip bootstraps, builds, cross-checks and refuses replacement", async (t) => {
  const { path, cli } = workspace(t);
  const built = cli("build-consensus", args);
  assert.equal(built.status, 0, built.stderr);
  const status = JSON.parse(built.stdout);
  const file = path("rebuilt.json");
  const rawProof = readFileSync(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(
    status.proofSha256,
    createHash("sha256").update(rawProof).digest("hex"),
  );
  assert.equal(status.network, "synthetic-example");
  assert.equal(status.slot, "1200");
  assert.equal(status.parentLinks, 2);
  assert.doesNotMatch(built.stdout, /transactionId|publicKey|chunks|blockId/);
  const { wire, target, trust } = raw();
  const result = await verifyConsensusTransaction({
    wire,
    target,
    trust,
    proof: JSON.parse(rawProof),
  });
  assert.equal(result.certificate.slot, "1204");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major > 24 || (major === 24 && minor >= 8)) {
    const verified = cli("verify-consensus", [
      ...args.slice(0, 6),
      "--proof",
      "rebuilt.json",
    ]);
    assert.equal(verified.status, 0, verified.stderr);
    const output = JSON.parse(verified.stdout);
    assert.equal(output.certificateAudit.agreement, true);
    assert.deepEqual(output.verified, result);
  }
  assert.equal(cli("build-consensus", args).status, 1);
  assert.deepEqual(readFileSync(file), rawProof);
});

test("CLI failures publish nothing and never echo filenames, provider data or secrets", (t) => {
  const { path, cli } = workspace(t);
  const sentinel = "do-not-echo";
  const run = (options) => {
    const failed = cli("build-consensus", options);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.ok(!failed.stderr.includes(sentinel));
    assert.ok(!existsSync(path("rebuilt.json")));
  };
  run([...args, "--rpc", sentinel]);
  run([...args, "--wire", sentinel]);
  writeFileSync(path("signed.bin"), Buffer.alloc(8193));
  run(args);
  copyFileSync(demo("signed.bin"), path("signed.bin"));
  writeFileSync(path("votes.capture"), Buffer.of(0));
  run(args);
  writeFileSync(path("target.json"), sentinel);
  run(args);
});
