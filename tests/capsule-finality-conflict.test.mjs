import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  createFinalityObserver,
  encodeFinalityFrame,
  finalityEpochDigest,
} from "qavvi-agent-kit/solana/finality";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";

function sample() {
  const { publicKey, secretKey } = ml_dsa44.keygen();
  const id = (n) => bs58.encode(Buffer.alloc(32, n));
  const voteAccount = id(1);
  const genesisHash = id(2);
  const raw = ["0", "1"].map((epoch) => ({
    epoch,
    genesisHash,
    firstSlot: epoch === "0" ? "0" : "10",
    lastSlot: epoch === "0" ? "9" : "19",
    validators: [{ voteAccount, stake: "100", publicKey }],
  }));
  const trust = {
    genesisHash,
    epochDigests: raw.map(finalityEpochDigest),
    shredVersion: 12,
    activationEpoch: "0",
    activationSlot: "0",
  };
  const epochs = JSON.parse(
    JSON.stringify(raw, (key, val) =>
      key === "publicKey" ? Buffer.from(val).toString("base64") : val,
    ),
  );
  const blocks = [3, 4].map((n) => ({ slot: "8", blockId: id(n) }));
  const packets = blocks.map((block) => {
    const m = Buffer.alloc(40);
    m.writeBigUInt64LE(BigInt(block.slot));
    m.set(bs58.decode(block.blockId), 8);
    const signature = ml_dsa44.sign(m, secretKey, {
      context: Buffer.from("ALPENGLOW_PQF"),
    });
    return encodeVerifiedChunks({ ...block, voteAccount, signature }, 12).map(
      (c) => Buffer.from(c, "base64"),
    );
  });
  return { trust, epochs, blocks, packets };
}
test("conflicting direct quorums halt reporting across restart and preserve the evidence", () => {
  const { trust, epochs, blocks, packets } = sample();
  const first = createFinalityObserver(trust, epochs);
  assert.equal(first.inspectBlock(blocks[0]).state, "unseen");
  packets[0].forEach(first.push);
  assert.equal(first.inspectBlock(blocks[0]).state, "verified");
  assert.equal(first.inspectBlock(blocks[1]).state, "different-block");
  const resume = (cp) => createFinalityObserver(trust, epochs, cp);
  const live = resume(first.checkpoint());
  assert.throws(() => packets[1].forEach(live.push), {
    code: "QAVVI_FINALITY_CONFLICT",
  });
  for (const action of [
    live.status,
    () => live.verifyBlock(blocks[0]),
    () => live.inspectBlock(blocks[0]),
    () => live.exportBundle(blocks[0]),
    () => live.push(packets[0][0]),
  ])
    assert.throws(action, /halted/);
  const cp = live.checkpoint();
  assert.equal(cp.proofs.length, 2);
  assert.throws(() => resume(cp), { code: "QAVVI_FINALITY_CONFLICT" });
});
test("CLI saves conflicting signed votes and never emits a success or portable bundle", (t) => {
  const { trust, epochs, blocks, packets } = sample();
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-conflict-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, obj] of Object.entries({ trust, epochs }))
    writeFileSync(join(cwd, name), JSON.stringify(obj));
  const cli = fileURLToPath(
    new URL("../cli/observe-finality.mjs", import.meta.url),
  );
  const response = spawnSync(
    process.execPath,
    [
      cli,
      "--trust",
      "trust",
      "--epochs",
      "epochs",
      "--input",
      "-",
      "--save",
      "halt.json",
      "--slots",
      "8",
      "--slot",
      "8",
      "--block-id",
      blocks[0].blockId,
      "--export",
      "bundle.json",
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 15000,
      input: Buffer.concat(packets.flat().map(encodeFinalityFrame)),
    },
  );
  assert.equal(response.status, 1);
  assert.equal(response.stdout, "");
  assert.match(response.stderr, /Conflicting votes saved/);
  assert.ok(!existsSync(join(cwd, "bundle.json")));
  const archive = JSON.parse(readFileSync(join(cwd, "halt.json"), "utf8"));
  assert.throws(() => createFinalityObserver(trust, epochs, archive), {
    code: "QAVVI_FINALITY_CONFLICT",
  });
});
