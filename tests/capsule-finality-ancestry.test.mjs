import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  deriveParentCommitment,
  verifyFinalityAncestry as verify,
} from "../src/capsules/finality-ancestry.js";
import { finalityEpochDigest } from "../src/capsules/finality-stake.js";

const revision = "2d40958ce17c733d52a230d374ba1961734c3844";
const id = (byte) => bs58.encode(Buffer.alloc(32, byte));
const base = 9007199254741000n;
const slot = (n) => String(base + BigInt(n));
const digest = (...parts) =>
  createHash("sha256").update(Buffer.concat(parts)).digest();

// Independent of the SDK tree and vote encoders. Generate synthetic roots,
// exact u64 slots beyond the safe integer range and packed v2 datagrams.
function childId(parent, roots) {
  const parentInfo = Buffer.alloc(44);
  parentInfo.writeBigUInt64LE(BigInt(parent.slot));
  parentInfo.set(bs58.decode(parent.blockId), 8);
  parentInfo.writeUInt32LE(roots.length, 40);
  let layer = [...roots.map((root) => bs58.decode(root)), digest(parentInfo)];
  while (layer.length > 1) {
    if (layer.length % 2) layer.push(layer.at(-1));
    const next = [];
    for (let i = 0; i < layer.length; i += 2)
      next.push(
        digest(
          Buffer.from("\x01SOLANA_MERKLE_SHREDS_NODE"),
          layer[i].subarray(0, 20),
          layer[i + 1].subarray(0, 20),
        ),
      );
    layer = next;
  }
  return bs58.encode(layer[0]);
}

function fixture({ offsets = [30, 60, 117, 171], conflict } = {}) {
  const target = { slot: slot(offsets[0]), blockId: id(88) };
  const blocks = [target],
    links = [];
  for (const [i, offset] of offsets.slice(1).entries()) {
    const parent = blocks.at(-1);
    const fecRoots = Array.from({ length: i + 1 }, (_, j) =>
      id(10 * i + j + 1),
    );
    const child = { slot: slot(offset), blockId: childId(parent, fecRoots) };
    blocks.push(child);
    links.unshift({
      ...child,
      parentSlot: parent.slot,
      parentBlockId: parent.blockId,
      fecRoots,
    });
  }
  const descendant = blocks.at(-1);
  const genesisHash = id(67),
    voteAccount = id(68),
    shredVersion = 3911;
  const { publicKey, secretKey } = ml_dsa44.keygen();
  try {
    const raw = [0, 1, 2].map((n) => ({
      genesisHash,
      epoch: String(n),
      firstSlot: slot(n * 100),
      lastSlot: slot(n * 100 + 99),
      validators: [{ voteAccount, publicKey, stake: "100" }],
    }));
    const trust = {
      genesisHash,
      shredVersion,
      activationSlot: slot(10),
      activationEpoch: "0",
      epochDigests: raw.map(finalityEpochDigest),
    };
    const epochs = raw.map((record) => ({
      ...record,
      validators: [
        {
          ...record.validators[0],
          publicKey: Buffer.from(publicKey).toString("base64"),
        },
      ],
    }));
    function vote(block, epoch) {
      const message = Buffer.alloc(40);
      message.writeBigUInt64LE(BigInt(block.slot));
      message.set(bs58.decode(block.blockId), 8);
      const signature = ml_dsa44.sign(message, secretKey, {
        context: Buffer.from("ALPENGLOW_PQF"),
      });
      const chunks = [0, 1, 2].map((i) => {
        const header = Buffer.of(2, i, 0, 0);
        header.writeUInt16LE(shredVersion, 2);
        return Buffer.concat([
          header,
          message,
          bs58.decode(voteAccount),
          signature.subarray(1080 * i, 1080 * (i + 1)),
        ]).toString("base64");
      });
      return { ...block, epoch, chunks };
    }
    // The late epoch-zero certificate also lies inside the ancestry interval.
    const earlier =
      conflict === undefined
        ? blocks[1]
        : { slot: slot(conflict), blockId: id(91) };
    const proofs = [vote(descendant, "1"), vote(earlier, "0")];
    return {
      trust,
      target,
      descendant,
      links,
      bundle: { revision, epochs, proofs },
    };
  } finally {
    secretKey.fill(0);
  }
}

const good = fixture();

test("Agave parent leaf agrees with the archived inclusion vector and odd and even tree shapes", () => {
  const read = (name) =>
    JSON.parse(
      readFileSync(
        new URL(
          "../examples/solana/settlement-demo/" + name + ".json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
  const { parentSlot, parentBlockId, fecRoots } = read("proof").inclusion;
  assert.equal(
    deriveParentCommitment({ parentSlot, parentBlockId, fecRoots }),
    read("expected").target.blockId,
  );
  for (const { slot: _, blockId, ...commitment } of good.links)
    assert.equal(deriveParentCommitment(commitment), blockId);
});

test("late bridge proof unlocks a signed descendant and a three-link authenticated ancestor offline", async (t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  );
  const result = await verify(structuredClone(good));
  assert.equal(result.kind, "ancestor");
  assert.equal(result.scope, "block-only");
  assert.equal(result.transactionInclusionVerified, false);
  assert.equal(result.parentLinks, 3);
  assert.equal(result.slot, good.target.slot);
  assert.equal(result.blockId, good.target.blockId);
  assert.equal(result.genesisHash, good.trust.genesisHash);
  assert.equal(result.certificate.slot, good.descendant.slot);
  assert.equal(result.certificate.blockId, good.descendant.blockId);
  assert.equal(result.certificate.directProofVerified, true);
  assert.equal(result.certificate.current.met, true);
  assert.equal(result.certificate.next.met, true);
  assert.ok(Object.isFrozen(result));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("the path cannot supply stake, replace an epoch proof, change the anchor or precede activation", async () => {
  for (const change of [
    (x) => x.bundle.proofs.pop(),
    (x) => x.bundle.proofs.shift(),
    (x) => x.bundle.proofs[0].chunks.pop(),
    (x) => (x.bundle.revision = "0".repeat(40)),
    (x) => (x.trust.epochDigests[0] = "0".repeat(64)),
    (x) => x.trust.shredVersion++,
    (x) => (x.trust.activationSlot = slot(31)),
    (x) => (x.descendant.slot = slot(172)),
    (x) => (x.descendant.blockId = id(12)),
    (x) => (x.target.blockId = id(82)),
    (x) => (x.target.slot = slot(31)),
    (x) => (x.target = x.descendant),
    (x) => (x.bundle.trust = x.trust),
    (x) => (x.verified = true),
  ]) {
    const input = structuredClone(good);
    change(input);
    await assert.rejects(verify(input), undefined, change.toString());
  }
  const boundary = structuredClone(good);
  boundary.trust.activationSlot = boundary.target.slot;
  assert.equal((await verify(boundary)).slot, boundary.target.slot);
});

test("each link binds the exact child slot, child ID, parent pair, ordered FEC roots and set count", async () => {
  for (const change of [
    (x) => (x.links = []),
    (x) => x.links.reverse(),
    (x) => x.links.splice(1, 1),
    (x) => x.links.pop(),
    (x) => x.links.push(x.links[2]),
    (x) => (x.links[0].slot = slot(170)),
    (x) => (x.links[1].slot = slot(116)),
    (x) => (x.links[2].blockId = id(71)),
    (x) => (x.links[0].parentSlot = slot(118)),
    (x) => (x.links[1].parentBlockId = id(72)),
    (x) => (x.links[2].parentSlot = "0" + x.target.slot),
    (x) => (x.links[1].parentSlot = "18446744073709551616"),
    (x) => x.links[0].fecRoots.reverse(),
    (x) => (x.links[0].fecRoots[1] = id(51)),
    (x) => x.links[1].fecRoots.push(id(55)),
    (x) => x.links[2].fecRoots.pop(),
    (x) => (x.links[0].fecRoots = Array(1025).fill(id(51))),
    (x) => (x.links[0].extra = true),
    (x) => (x.links[0].fecRoots.extra = true),
    (x) => (x.links = Array(65537)),
    (x) => delete x.links[1],
  ]) {
    const input = structuredClone(good);
    change(input);
    await assert.rejects(verify(input), undefined, change.toString());
  }
});

test("fully signed nondecreasing ancestry and conflicting or skipped direct blocks fail closed", async () => {
  for (const offsets of [
    [30, 60, 171, 171],
    [30, 60, 181, 171],
  ])
    await assert.rejects(verify(fixture({ offsets })), /decrease/);
  for (const conflict of [30, 60, 85])
    await assert.rejects(
      verify(fixture({ conflict })),
      /conflicts with direct proof/,
    );
});

test("evidence is consumed before yielding and array accessors cannot silently change the chain", async () => {
  const input = structuredClone(good);
  const checking = verify(input);
  input.target.slot = "0";
  input.links.pop();
  input.bundle.proofs.length = 0;
  assert.equal((await checking).slot, good.target.slot);
  let reads = 0;
  for (const select of [
    (x) => x.links,
    (x) => x.links[0].fecRoots,
    (x) => x.bundle.proofs,
    (x) => x.bundle.proofs[0].chunks,
  ]) {
    const sample = structuredClone(good);
    const array = select(sample);
    const first = array[0];
    Object.defineProperty(array, 0, {
      get() {
        reads++;
        return first;
      },
    });
    await assert.rejects(verify(sample));
  }
  assert.equal(reads, 0);
});
