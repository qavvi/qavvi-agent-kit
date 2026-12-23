#!/usr/bin/env node
import { parseArgs } from "node:util";
import { read } from "./studio-file.mjs";
import { isGpuModel, gpuId } from "../review/shared/gpu-models.js";

const [command, model, ...rest] = process.argv.slice(2);
const flags = process.argv.slice(3);
function studioOptions(args) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        agent: { type: "string", multiple: true },
        fingerprint: { type: "string", multiple: true },
        "require-checks": { type: "boolean", multiple: true },
      },
    });
    if (
      values.agent?.length !== 1 ||
      !values.agent[0] ||
      values.fingerprint?.length !== 1 ||
      !/^[a-f0-9]{64}$/i.test(values.fingerprint[0]) ||
      values["require-checks"]?.length > 1
    )
      return;
    return {
      path: values.agent[0],
      fingerprint: values.fingerprint[0],
      requireChecks: !!values["require-checks"],
    };
  } catch {
    // Mixed relay modes and unknown flags never fall through to raw chat.
    return;
  }
}
function modelOptions(args) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        model: { type: "string", multiple: true },
        limit: { type: "string", multiple: true },
      },
    });
    if (
      args.includes("--") ||
      values.model?.length !== 1 ||
      !isGpuModel(values.model[0]) ||
      values.limit?.length > 1
    )
      return;
    return { model: values.model[0], limit: values.limit?.[0] };
  } catch {
    return;
  }
}
const pinned = modelOptions(flags);
const envLimit = process.env.QAVVI_LOCAL_ATTEMPTS;
const requested = pinned?.limit ?? envLimit ?? "10";
const studio = studioOptions(flags);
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
    const { verifyHardware } = await import("../src/relay/confidential.mjs");
    console.log(JSON.stringify(await verifyHardware(model), null, 2));
  } catch {
    console.error(
      "Could not verify the selected gateway and workers. No prompt was sent.",
    );
    process.exitCode = 1;
  }
} else if (
  command === "serve" &&
  (!/^(?:[1-9][0-9]?|100)$/.test(requested) ||
    (envLimit !== undefined && envLimit !== requested))
) {
  console.error(
    "Use a whole number from 1 to 100 for the attempt limit. If set, QAVVI_LOCAL_ATTEMPTS must match --limit.",
  );
  process.exitCode = 2;
} else if (command === "serve" && (validFlags || studio || pinned)) {
  let encoder, transcriber;
  async function cleanup() {
    const status = await Promise.allSettled([
      encoder?.close(),
      transcriber?.close(),
    ]);
    if (status.some((r) => r.status === "rejected")) process.exitCode = 1;
  }
  try {
    const { studioPackageLimit, studioModelId } = await import("../src/studio-agent.mjs");
    const { appKey } = await import("../src/relay/key.mjs");
    const { startRelay } = await import("../src/relay/http.mjs");
    const limit = Number(requested);
    if (search) {
      const { openEncoder } = await import("../retrieval/encoder.mjs");
      encoder = await openEncoder();
    }
    if (speech) {
      const { openTranscriber } = await import("../speech/transcriber.mjs");
      transcriber = await openTranscriber();
    }
    const agent = studio && {
      bytes: await read(studio.path, studioPackageLimit),
      fingerprint: studio.fingerprint,
      requireChecks: studio.requireChecks,
    };
    const server = await startRelay({
      agent,
      pinnedModel: pinned?.model,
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
    if (pinned) console.error("Confidential model: " + pinned.model);
    if (agent) {
      console.error("Studio model ID: " + studioModelId(agent.bytes));
      console.error(
        agent.requireChecks
          ? "Answer checks required."
          : "Answer checks reported only.",
      );
    }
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
    if (studio)
      console.error(
        "Check the original signed agent file and trusted fingerprint. Strict mode needs at least one answer check.",
      );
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
    "Use npm run private:serve, npm run private:serve -- --model MODEL_ID [--limit 10] or npm run private:verify -- MODEL_ID. See docs/private-relay.md for supported flags.",
  );
  process.exitCode = 2;
}
