#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SIMD_0772,
  createFinalityObserver,
  encodeFinalityFrame,
  readFinalityFrames,
  verifyFinalityBundle,
  decodeFinalityChunk,
} from "../src/capsules/finality.js";
import {
  loadFinalityCheckpoint,
  readFinalityJSON,
  saveFinalityCheckpoint,
} from "../src/capsules/finality-files.js";

const usage = `qavvi-observe-finality --demo
qavvi-observe-finality --trust TRUST.json --epochs EPOCHS.json --input CAPTURE --save NEW.json
  [--resume PRIOR.json --sha256 TRUSTED_DIGEST] [--slots SLOT,SLOT,...]
  [--slot SLOT --block-id BASE58 [--export NEW_PROOF.json]]

Use a Qavvi length-prefixed capture file or - for stdin. Supply the separately
authenticated epoch pins and expected target yourself. New files only. The
command exits 2 after saving if a requested target remains unverified.
No RPC or wallet access. This checks block votes under a draft protocol.`;

function options(args) {
  const flags = new Set([
    "--trust",
    "--epochs",
    "--input",
    "--save",
    "--resume",
    "--sha256",
    "--slots",
    "--slot",
    "--block-id",
    "--export",
  ]);
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      value = args[i + 1];
    if (!flags.delete(flag) || !value || value.startsWith("--"))
      throw Error(usage);
    opts[flag.slice(2)] = value;
  }
  if (
    !opts.trust ||
    !opts.epochs ||
    !opts.input ||
    !opts.save ||
    Boolean(opts.resume) !== Boolean(opts.sha256) ||
    Boolean(opts.slot) !== Boolean(opts["block-id"]) ||
    (opts.export && (!opts.slot || opts.export === opts.save))
  )
    throw Error(usage);
  if (opts.slots) {
    const values = opts.slots.split(",");
    if (
      values.length > 16384 ||
      values.some(
        (s) =>
          !/^(0|[1-9][0-9]{0,19})$/.test(s) || BigInt(s) > 0xffffffffffffffffn,
      )
    )
      throw Error(usage);
    opts.slots = new Set(values);
  }
  return opts;
}

async function consume(observer, stream, slots, shredVersion) {
  const counts = { datagrams: 0, dropped: 0, filtered: 0, quorums: 0 };
  for await (const bytes of readFinalityFrames(stream)) {
    counts.datagrams++;
    if (slots) {
      let slot;
      try {
        slot = decodeFinalityChunk(bytes, shredVersion).slot;
      } catch {
        counts.dropped++;
        continue;
      }
      // Match by slot alone so votes for competing block IDs still reach the observer.
      if (!slots.has(slot)) {
        counts.filtered++;
        continue;
      }
    }
    const event = observer.push(bytes);
    if (event === "dropped") counts.dropped++;
    if (event === "quorum") counts.quorums++;
  }
  return counts;
}

async function demo() {
  const read = (name) =>
    readFinalityJSON(
      new URL(
        "../examples/solana/finality-demo/" + name + ".json",
        import.meta.url,
      ),
    );
  const [trust, { epochs, proofs }, target] = await Promise.all(
    ["trust", "bundle", "target"].map(read),
  );
  const frames = proofs.map((p) =>
    p.chunks.map((s) => encodeFinalityFrame(Buffer.from(s, "base64"))),
  );
  const dir = await mkdtemp(join(tmpdir(), "qavvi-observe-"));
  try {
    const file = join(dir, "session.json");
    const first = createFinalityObserver(trust, epochs);
    // Interleave epochs 10 and 12. Stop with only one vote from epoch 11.
    await consume(first, [
      ...frames[0].flatMap((packet, i) => [packet, frames[1][i]]),
      ...frames[2].slice(0, 3),
    ]);
    const before = first.inspectBlock(target);
    const digest = await saveFinalityCheckpoint(file, first.checkpoint());
    const restored = createFinalityObserver(
      trust,
      epochs,
      await loadFinalityCheckpoint(file, digest),
    );
    const resumed = restored.status();
    await consume(restored, frames[2].slice(3).reverse());
    const verified = verifyFinalityBundle(
      restored.exportBundle(target),
      trust,
      target,
    );
    return {
      source: "synthetic-demo",
      networkActivationVerified: false,
      beforeRestart: {
        slot: target.slot,
        state: before.state,
        missingEpoch: first.status().missingEpoch,
      },
      afterRestart: {
        votesReverified: resumed.voteCount,
        lastVerifiedSlot: resumed.lastVerified?.slot,
        missingEpoch: resumed.missingEpoch,
      },
      afterLateVote: {
        state: restored.inspectBlock(target).state,
        bundleReplay: verified,
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function run(opts) {
  const trust = await readFinalityJSON(opts.trust, 5 * 1024 * 1024);
  const epochs = await readFinalityJSON(opts.epochs);
  const saved = opts.resume
    ? await loadFinalityCheckpoint(opts.resume, opts.sha256)
    : undefined;
  const observer = createFinalityObserver(trust, epochs, saved);
  const target = opts.slot
    ? { slot: opts.slot, blockId: opts["block-id"] }
    : null;
  if (target) observer.inspectBlock(target);
  const stream =
    opts.input === "-" ? process.stdin : createReadStream(opts.input);
  let counts;
  try {
    counts = await consume(observer, stream, opts.slots, trust.shredVersion);
  } catch (error) {
    if (error.code === "QAVVI_FINALITY_CONFLICT") {
      console.error(
        "Conflicting direct proofs. Stop reporting finality and preserve both captures.",
      );
      const digest = await saveFinalityCheckpoint(
        opts.save,
        observer.checkpoint(),
      );
      console.error(
        "Conflicting votes saved for investigation. SHA-256",
        digest,
      );
    }
    throw error;
  }
  const inspection = target ? observer.inspectBlock(target) : undefined;
  const checkpointSha256 = await saveFinalityCheckpoint(
    opts.save,
    observer.checkpoint(),
  );
  let bundleSha256;
  if (inspection && inspection.state !== "verified") process.exitCode = 2;
  else if (opts.export) {
    try {
      const bundle = observer.exportBundle(target);
      verifyFinalityBundle(bundle, trust, target);
      bundleSha256 = await saveFinalityCheckpoint(opts.export, bundle);
    } catch (error) {
      console.error(
        "Checkpoint saved before export failed. SHA-256",
        checkpointSha256,
      );
      throw error;
    }
  }
  return {
    source: "caller-supplied",
    revision: SIMD_0772.revision,
    draft: true,
    scope: "block-only",
    networkActivationVerified: false,
    transactionInclusionVerified: false,
    ...counts,
    ...observer.status(),
    target: inspection,
    checkpointSha256,
    bundleSha256,
  };
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const result =
    args.length === 1 && args[0] === "--demo"
      ? await demo()
      : await run(options(args));
  console.log(JSON.stringify(result, null, 2));
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
