#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { pairWorker } from "../shared/paired-client.js";
import { pairedKey } from "../src/relay/key.mjs";
import { readPair } from "./pair-file.mjs";

process.umask(0o077);

function options() {
  const flag = { type: "string", multiple: true };
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { "pair-file": flag, fingerprint: flag },
    });
    const paths = values["pair-file"];
    const pins = values.fingerprint;
    if (
      paths?.length === 1 &&
      isAbsolute(paths[0]) &&
      pins?.length === 1 &&
      /^[0-9a-f]{64}$/.test(pins[0])
    )
      return { file: paths[0], pin: pins[0] };
  } catch {
    // Unknown flags, duplicate values and implicit modes cannot start a relay.
  }
}

async function serve({ file, pin }) {
  const lifetime = new AbortController();
  let worker, server;
  function stop() {
    lifetime.abort();
    worker?.disconnect();
    server?.close();
    server?.closeAllConnections();
  }
  for (const event of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.once(event, stop);
  const { signal } = lifetime;
  try {
    const pairing = await readPair(file);
    if (pairing.split(":")[1] !== pin) throw Error();
    signal.throwIfAborted();
    worker = await pairWorker(pairing, signal);
    if (worker.fingerprint !== pin) throw Error();
    signal.throwIfAborted();
    const key = await pairedKey();
    if (
      key === process.env.QAVVI_LOCAL_KEY ||
      key === process.env.QAVVI_GATEWAY_LOCAL_KEY ||
      pairing.includes(key)
    )
      throw Error();
    const { startRelay } = await import("../src/relay/http.mjs");
    signal.throwIfAborted();
    const limit = 10;
    server = await startRelay({ key, port: 4109, limit, paired: worker });
    server.once("close", worker.disconnect);
    server.once("error", () => {
      process.exitCode = 1;
      stop();
    });
    signal.throwIfAborted();
    console.error("Model " + worker.model);
    console.error("Worker fingerprint " + worker.fingerprint);
    console.error("http://127.0.0.1:4109/v1");
    console.error("Local app key in ~/.qavvi/paired.key");
    console.error("Attempt limit per process " + limit);
  } catch {
    if (!signal.aborted) {
      console.error(
        "Could not start the paired relay. Check the private file, trusted fingerprint, running worker and port 4109.",
      );
      process.exitCode = 1;
    }
    stop();
  }
}

const config = options();
const [major, minor, patch] = process.versions.node.split(".").map(Number);
if (!config) {
  console.error(
    "Usage: node cli/paired-relay.mjs --pair-file ABSOLUTE_PATH --fingerprint TRUSTED_SHA256",
  );
  process.exitCode = 2;
} else if (
  major < 24 ||
  (major === 24 && (minor < 22 || (minor === 22 && patch < 1)))
) {
  console.error("Use Node.js 24.22.1 or later for the paired relay.");
  process.exitCode = 1;
} else {
  await serve(config);
}
