#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToReaders } from "node:timers/promises";
import {
  fetchVerifiedFinality,
  readFinalityFrames,
  SIMD_0772,
} from "../src/capsules/finality.js";
import {
  openFinalityIndex,
  startFinalityServer,
} from "../src/capsules/finality-service.js";
import {
  readFinalityJSON,
  saveFinalityCheckpoint,
} from "../src/capsules/finality-files.js";
import { readFinalityToken } from "./finality-token.mjs";

const usage = `qavvi-serve-finality --demo
qavvi-serve-finality --init-token NEW.json
qavvi-serve-finality --trust TRUST.json --epochs EPOCHS.json --db STATE.sqlite
  --token-file TOKEN.json [--port PORT] [--anchor TRUSTED_DIGEST] [--input CAPTURE]

Use a local, private directory. Supply --input - for framed stdin. Existing
journals require a separately retained head digest. Without input a resumed
journal serves saved votes only. The service stays on 127.0.0.1 until Ctrl+C.
Draft block proofs only. No automatic vote source, RPC or wallet access.`;

function options(args) {
  const flags = new Set([
    "--trust",
    "--epochs",
    "--db",
    "--input",
    "--port",
    "--anchor",
    "--token-file",
  ]);
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      value = args[i + 1];
    if (!flags.delete(key) || !value || value.startsWith("--"))
      throw Error(usage);
    opts[key.slice(2)] = value;
  }
  if (
    !opts.trust ||
    !opts.epochs ||
    !opts.db ||
    !opts["token-file"] ||
    (!opts.input && !opts.anchor) ||
    (opts.port &&
      (!/^(0|[1-9][0-9]{0,4})$/.test(opts.port) ||
        Number(opts.port) > 65535)) ||
    (opts.anchor && !/^[a-f0-9]{64}$/.test(opts.anchor))
  )
    throw Error(usage);
  return opts;
}

const newToken = () => randomBytes(32).toString("hex");
const scope = {
  revision: SIMD_0772.revision,
  draft: true,
  scope: "block-only",
  networkActivationVerified: false,
  transactionInclusionVerified: false,
};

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
  const packets = proofs.flatMap((p) =>
    p.chunks.map((c) => Buffer.from(c, "base64")),
  );
  const dir = await mkdtemp(join(tmpdir(), "qavvi-finality-"));
  const path = join(dir, "demo.sqlite");
  const token = newToken();
  let index, server;
  try {
    index = openFinalityIndex({ path, trust, epochs });
    for (const packet of packets.slice(0, -3)) index.push(packet);
    const anchor = index.head().digest;
    index.close();
    index = openFinalityIndex({ path, trust, epochs, anchor });
    server = await startFinalityServer({ observer: index, token });
    const { baseURL } = server;
    const response = await fetch(
      baseURL + "/v1/finality/blocks/" + target.slot + "/" + target.blockId,
      { redirect: "error", headers: { authorization: "Bearer " + token } },
    );
    if (
      response.status !== 409 ||
      (await response.json()).error !== "waiting-for-epoch"
    )
      throw Error("Expected a withheld proof before the missing epoch.");
    const { voteCount, missingEpoch } = index.status();
    for (const packet of packets.slice(-3)) index.push(packet);
    const result = await fetchVerifiedFinality({
      baseURL,
      token,
      trust,
      target,
    });
    return {
      source: "synthetic-demo",
      ...scope,
      afterRestart: {
        votesReverified: voteCount,
        missingEpoch,
        httpStatus: response.status,
      },
      afterLateVote: result,
    };
  } finally {
    await server?.close();
    index?.close();
    await rm(dir, { force: true, recursive: true });
  }
}

async function run(opts) {
  const token = await readFinalityToken(opts["token-file"]);
  const trust = await readFinalityJSON(opts.trust, 5 * 1024 * 1024);
  const epochs = await readFinalityJSON(opts.epochs);
  const index = openFinalityIndex({
    path: opts.db,
    trust,
    epochs,
    anchor: opts.anchor,
  });
  let server,
    stream,
    stopping = false;
  let finish;
  const stopped = new Promise((resolve) => {
    finish = resolve;
  });
  function stop() {
    stopping = true;
    stream?.destroy();
    finish();
  }
  const emit = async (event, fields = {}) => {
    const line =
      JSON.stringify({ event, head: index.head(), ...fields }) + "\n";
    if (!process.stdout.write(line)) await once(process.stdout, "drain");
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    // Publish the initial digest even if the port is occupied.
    await emit("opened", { ...scope, ...index.status() });
    server = await startFinalityServer({
      observer: index,
      token,
      port: Number(opts.port ?? 0),
    });
    await emit("ready", {
      baseURL: server.baseURL,
      ...scope,
      ...index.status(),
    });
    if (opts.input && !stopping) {
      stream =
        opts.input === "-" ? process.stdin : createReadStream(opts.input);
      let datagrams = 0,
        dropped = 0;
      try {
        for await (const packet of readFinalityFrames(stream)) {
          if (stopping) break;
          const event = index.push(packet);
          datagrams++;
          if (event === "dropped") dropped++;
          if (event === "counted" || event === "quorum") await emit(event);
          if (datagrams % 32 === 0) await yieldToReaders();
        }
      } catch (error) {
        if (!stopping || error.code !== "ERR_STREAM_PREMATURE_CLOSE")
          throw error;
      }
      if (!stopping)
        await emit("caught-up", { datagrams, dropped, ...index.status() });
    }
    await stopped;
    await emit("stopped");
  } catch (error) {
    // Retain the last committed digest, including evidence of conflicting votes.
    try {
      await emit("halted");
    } catch {}
    if (error.code === "QAVVI_FINALITY_CONFLICT")
      throw Error(
        "Conflicting direct proofs. Preserve the journal and stop reporting finality.",
      );
    if (error.code === "EADDRINUSE")
      throw Error("Finality server port already in use.");
    throw Error(
      "Finality service halted. Check the capture and journal before resuming.",
    );
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    stream?.destroy();
    await server?.close();
    index.close();
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  if (args.length === 1 && args[0] === "--demo")
    return console.log(JSON.stringify(await demo(), null, 2));
  if (
    args.length === 2 &&
    args[0] === "--init-token" &&
    args[1] &&
    !args[1].startsWith("--")
  ) {
    await saveFinalityCheckpoint(args[1], newToken());
    return console.log(JSON.stringify({ event: "token-created" }));
  }
  await run(options(args));
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
