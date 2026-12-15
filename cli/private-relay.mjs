#!/usr/bin/env node
import { appKey } from "../src/relay/key.mjs";
import { startRelay } from "../src/relay/http.mjs";
import { verifyHardware } from "../src/relay/confidential.mjs";
import { isGpuModel, gpuId } from "../review/shared/gpu-models.js";

const [command, model, ...rest] = process.argv.slice(2);
const flags = process.argv.slice(3);
const speech =
  flags.includes("--with-speech") || flags.includes("--speech-only");
const search =
  flags.includes("--local-only") || flags.includes("--with-retrieval");
const localOnly =
  flags.includes("--local-only") || flags.includes("--speech-only");
const validFlags =
  flags.every((f) =>
    [
      "--with-retrieval",
      "--local-only",
      "--with-speech",
      "--speech-only",
    ].includes(f),
  ) &&
  new Set(flags).size === flags.length &&
  (!flags.includes("--speech-only") || flags.length === 1) &&
  !(localOnly && flags.includes("--with-retrieval"));
const [major, minor, patch] = process.versions.node.split(".").map(Number);
if (
  major < 24 ||
  (major === 24 && (minor < 22 || (minor === 22 && patch < 1)))
) {
  console.error("Use Node.js 24.22.1 or later for confidential inference.");
  process.exitCode = 1;
} else if (command === "verify" && !rest.length && isGpuModel(model ?? gpuId)) {
  try {
    console.log(JSON.stringify(await verifyHardware(model), null, 2));
  } catch {
    console.error(
      "Could not verify the selected gateway and workers. No prompt was sent.",
    );
    process.exitCode = 1;
  }
} else if (command === "serve" && validFlags) {
  let encoder, transcriber;
  async function cleanup() {
    const status = await Promise.allSettled([
      encoder?.close(),
      transcriber?.close(),
    ]);
    if (status.some((r) => r.status === "rejected")) process.exitCode = 1;
  }
  try {
    const limit = Number(process.env.QAVVI_LOCAL_ATTEMPTS ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error();
    if (search) {
      const { openEncoder } = await import("../retrieval/encoder.mjs");
      encoder = await openEncoder();
    }
    if (speech) {
      const { openTranscriber } = await import("../speech/transcriber.mjs");
      transcriber = await openTranscriber();
    }
    const server = await startRelay({
      key: await appKey(),
      limit,
      encoder,
      transcriber,
      localOnly,
    });
    server.once("close", () => {
      void cleanup();
    });
    console.error("Qavvi private relay listening on http://127.0.0.1:4107/v1");
    console.error(
      process.env.QAVVI_LOCAL_KEY
        ? "Using QAVVI_LOCAL_KEY."
        : "Local app key file: ~/.qavvi/relay.key",
    );
    if (encoder) console.error("Local embeddings and rerank enabled.");
    if (transcriber) console.error("Local English transcription enabled.");
    if (localOnly)
      console.error("Local processing only. Hosted chat is disabled.");
    else
      console.error(
        "Hosted attempt limit per process: " +
          limit +
          ". No automatic retries.",
      );
    for (const event of ["SIGINT", "SIGTERM"]) {
      process.once(event, () => {
        server.close();
        server.closeAllConnections();
      });
    }
  } catch {
    await cleanup();
    if (speech)
      console.error(
        "Check the optional speech install and model files in docs/local-speech.md.",
      );
    if (search)
      console.error(
        "Check the optional retrieval install and model files in docs/local-search.md.",
      );
    console.error(
      "Could not start the private relay. Check local key permissions, attempt limit and port 4107.",
    );
    process.exitCode = 1;
  }
} else {
  console.error(
    "Use npm run private:serve or npm run private:verify -- MODEL_ID. See docs/private-relay.md for supported flags.",
  );
  process.exitCode = 2;
}
