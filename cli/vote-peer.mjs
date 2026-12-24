#!/usr/bin/env node
// Offline SIMD-0772 peer datagrams. Never trust an epoch or rank pin from
// the evidence producer. Authenticating each QUIC sender is a transport task.
import { realpathSync } from "node:fs";
import { readVoteJson as read } from "./vote-input.mjs";
import { pathToFileURL } from "node:url";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { fields } from "../src/capsules/wire.js";
import { binary } from "../src/capsules/finality-core.js";
import { finalityEpochDigest } from "../src/capsules/finality-stake.js";
import {
  peerRankDigest,
  replayPeerVoteBundle,
  verifyPeerVoteProof,
  votePeerRevision,
} from "../src/capsules/vote-peer.js";

const usage =
  "Usage: qavvi-vote-peer --demo | --fixture | verify proof.json trust.json | --replay-fixture | replay bundle.json trust.json";
const report = {
  revision: votePeerRevision,
  scope: "direct-proof-only",
  networkActivationVerified: false,
  epochContinuityVerified: false,
  transactionInclusionVerified: false,
};
function check(ok) {
  if (!ok) throw Error("Invalid input.");
}

// Synthetic keys and stake only. Emit no key material besides public keys.
export function peerVoteFixtures() {
  const seed = (tag) =>
    sha256(Buffer.from("Qavvi SIMD-0772 peer rehearsal only " + tag));
  const account = (tag) => bs58.encode(ed25519.getPublicKey(seed(tag)));
  const encode = (bytes) => Buffer.from(bytes).toString("base64");
  const slot = "9007199254740999",
    blockId = bs58.encode(seed("block")),
    shredVersion = 4660;
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(BigInt(slot));
  message.set(bs58.decode(blockId), 8);
  const keypairs = [0, 1, 2, 3].map((n) =>
    ml_dsa44.keygen(seed("finalizer " + n)),
  );
  const validator = (n, stake) => ({
    voteAccount: account("vote " + n),
    stake: String(stake),
    publicKey: keypairs[n].publicKey,
  });
  const record = {
    genesisHash: bs58.encode(seed("genesis")),
    epoch: "9",
    firstSlot: String(BigInt(slot) - 99n),
    lastSlot: slot,
    validators: [validator(0, 40), validator(1, 20), validator(2, 40)],
  };
  const rankMap = record.validators.map(({ voteAccount }, i) => ({
    identity: account("peer " + i),
    voteAccount,
  }));
  const epochDigest = finalityEpochDigest(record);
  const rankDigest = peerRankDigest(epochDigest, rankMap);
  const packets = [0, 1].flatMap((n) => {
    const signature = ml_dsa44.sign(message, keypairs[n].secretKey, {
      context: Buffer.from("ALPENGLOW_PQF"),
      extraEntropy: false,
    });
    return [0, 1080, 2160].map((start, i) => {
      const header = Buffer.alloc(44);
      header[0] = 2;
      header[1] = i;
      header.writeUInt16LE(shredVersion, 2);
      header.set(message, 4);
      return {
        identity: rankMap[n].identity,
        bytes: encode(
          Buffer.concat([header, signature.subarray(start, start + 1080)]),
        ),
      };
    });
  });
  for (const pair of keypairs) pair.secretKey.fill(0);
  const json = (record) => ({
    ...record,
    validators: record.validators.map((v) => ({
      ...v,
      publicKey: encode(v.publicKey),
    })),
  });
  // The same votes are checked against two different pinned E+1 sets.
  return [30, 29].map((weight) => {
    const next = {
      genesisHash: record.genesisHash,
      epoch: "10",
      firstSlot: String(BigInt(slot) + 1n),
      lastSlot: String(BigInt(slot) + 100n),
      validators: [
        validator(0, weight),
        validator(1, 30),
        validator(3, 70 - weight),
      ],
    };
    return {
      proof: { record: json(record), next: json(next), rankMap, packets },
      trust: {
        revision: votePeerRevision,
        epochDigest,
        nextDigest: finalityEpochDigest(next),
        rankDigest,
        shredVersion,
        slot,
        blockId,
      },
    };
  });
}

// Repackage the passing synthetic proof without creating additional votes.
function replayFixture() {
  const { proof, trust } = peerVoteFixtures()[0];
  const { record, next, rankMap, packets } = proof;
  const { revision, shredVersion, slot, blockId } = trust;
  return {
    bundle: {
      revision,
      epochs: [record, next],
      proofs: [{ epoch: record.epoch, slot, blockId, rankMap, packets }],
    },
    trust: {
      revision,
      genesisHash: record.genesisHash,
      shredVersion,
      activationEpoch: record.epoch,
      activationSlot: record.firstSlot,
      epochDigests: [trust.epochDigest, trust.nextDigest],
      rankDigests: [trust.rankDigest],
      slot,
      blockId,
    },
  };
}

function rows(value, max, convert) {
  check(Array.isArray(value) && value.length > 0 && value.length <= max);
  return value.map(convert);
}

function epoch(input) {
  const record = fields(input, [
    "genesisHash",
    "epoch",
    "firstSlot",
    "lastSlot",
    "validators",
  ]);
  record.validators = rows(record.validators, 4096, (v) => {
    const row = fields(v, ["voteAccount", "stake", "publicKey"]);
    row.publicKey = binary(row.publicKey, [1312]);
    return row;
  });
  return record;
}

function verify({ proof, trust }) {
  const {
    revision,
    epochDigest,
    nextDigest,
    rankDigest,
    shredVersion,
    slot,
    blockId,
  } = fields(trust, [
    "revision",
    "epochDigest",
    "nextDigest",
    "rankDigest",
    "shredVersion",
    "slot",
    "blockId",
  ]);
  check(revision === votePeerRevision);
  const { record, next, rankMap, packets } = fields(proof, [
    "record",
    "next",
    "rankMap",
    "packets",
  ]);
  return verifyPeerVoteProof(
    { record: epoch(record), epochDigest, rankMap, rankDigest, shredVersion },
    {
      next: epoch(next),
      nextDigest,
      slot,
      blockId,
      packets: rows(packets, 3 * 4096, (p) => {
        const { identity, bytes } = fields(p, ["identity", "bytes"]);
        return { identity, bytes: binary(bytes, [1124, 304]) };
      }),
    },
  );
}

function run(args) {
  if (args.length === 1 && args[0] === "--fixture")
    return peerVoteFixtures()[0];
  if (args.length === 1 && args[0] === "--replay-fixture")
    return replayFixture();
  if (args.length === 1 && args[0] === "--demo") {
    const fixtures = peerVoteFixtures();
    const cases = fixtures.map(verify);
    check(cases[0].directProofVerified && !cases[1].directProofVerified);
    return {
      ...report,
      synthetic: true,
      headerBytes: 44,
      datagramBytes: fixtures[0].proof.packets
        .slice(0, 3)
        .map((p) => Buffer.from(p.bytes, "base64").length),
      cases,
    };
  }
  if (args.length === 3 && args[0] === "verify") {
    const trust = read(args[2], 4096);
    const proof = read(args[1], 48 * 1024 * 1024);
    const result = verify({ trust, proof });
    if (!result.directProofVerified) process.exitCode = 2;
    return { ...report, source: "caller-supplied", ...result };
  }
  if (args.length === 3 && args[0] === "replay") {
    const { slot, blockId, ...trust } = fields(read(args[2], 64 * 1024), [
      "revision",
      "genesisHash",
      "shredVersion",
      "activationEpoch",
      "activationSlot",
      "epochDigests",
      "rankDigests",
      "slot",
      "blockId",
    ]);
    const bundle = read(args[1], 64 * 1024 * 1024);
    const { result, trace } = replayPeerVoteBundle(bundle, trust, {
      slot,
      blockId,
    });
    return { ...result, trace, source: "caller-supplied" };
  }
  throw Error(usage);
}
if (
  process.argv[1] &&
  process.argv[1] !== "-" &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(
      error.message === usage
        ? usage
        : "Peer vote verification failed. Check evidence, target and independent pins.",
    );
    process.exitCode = 1;
  }
}
