#!/usr/bin/env node
import { appKey } from "../src/relay/key.mjs";
import { startRelay } from "../src/relay/http.mjs";
import { verifyHardware } from "../src/relay/confidential.mjs";
import { isGpuModel, gpuId } from "../review/shared/gpu-models.js";

const [command, model, ...rest] = process.argv.slice(2);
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
} else if (
  command === "serve" &&
  !rest.length &&
  [undefined, "--with-retrieval", "--local-only"].includes(model)
) {
  let encoder;
  try {
    const limit = Number(process.env.QAVVI_LOCAL_ATTEMPTS ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error();
    const localOnly = model === "--local-only";
    if (model) {
      const { openEncoder } = await import("../retrieval/encoder.mjs");
      encoder = await openEncoder();
    }
    const server = await startRelay({
      key: await appKey(),
      limit,
      encoder,
      localOnly,
    });
    server.once("close", () => {
      if (encoder)
        void encoder.close().catch(() => {
          process.exitCode = 1;
        });
    });
    console.error("Qavvi private relay listening on http://127.0.0.1:4107/v1");
    console.error(
      process.env.QAVVI_LOCAL_KEY
        ? "Using QAVVI_LOCAL_KEY."
        : "Local app key file: ~/.qavvi/relay.key",
    );
    if (encoder) console.error("Local embeddings and rerank enabled.");
    if (localOnly)
      console.error("Local retrieval only. Hosted chat is disabled.");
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
    if (encoder) await encoder.close().catch(() => {});
    if (model)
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
    "Use npm run private:serve [-- --with-retrieval | -- --local-only] or npm run private:verify -- MODEL_ID.",
  );
  process.exitCode = 2;
}
