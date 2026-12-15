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
} else if (command === "serve" && model === undefined) {
  try {
    const limit = Number(process.env.QAVVI_LOCAL_ATTEMPTS ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error();
    const server = await startRelay({ key: await appKey(), limit });
    console.error("Qavvi private relay listening on http://127.0.0.1:4107/v1");
    console.error(
      process.env.QAVVI_LOCAL_KEY
        ? "Using QAVVI_LOCAL_KEY."
        : "Local app key file: ~/.qavvi/relay.key",
    );
    console.error(
      "Attempt limit per process: " + limit + ". No automatic retries.",
    );
    for (const event of ["SIGINT", "SIGTERM"]) {
      process.once(event, () => {
        server.close();
        server.closeAllConnections();
      });
    }
  } catch {
    console.error(
      "Could not start the private relay. Check local key permissions, attempt limit and port 4107.",
    );
    process.exitCode = 1;
  }
} else {
  console.error(
    "Use npm run private:serve or npm run private:verify -- MODEL_ID.",
  );
  process.exitCode = 2;
}
