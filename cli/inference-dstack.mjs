#!/usr/bin/env node
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { quoteDstack } from "../src/capsules/dstack.js";
import { verifyTdxBoot } from "../src/capsules/tdx-boot.js";
import { prepareModel } from "../src/inference/artifacts.js";
import { createInferenceServer } from "../src/inference/server.js";
import { createInferenceWorker } from "../src/inference/worker.js";

async function listen(server) {
  server.listen(8787, "0.0.0.0");
  await once(server, "listening");
  const shutdown = () => server.close();
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

async function serve() {
  const pins = process.env.QAVVI_TDX_MEASUREMENTS;
  const digest = process.env.QAVVI_TDX_BEARER_HASH;
  if (pins === "unconfigured") {
    await listen(createInferenceServer(null, digest));
    console.log("Enrollment only. Inference disabled.");
    return;
  }
  if (!pins || pins.length > 4096 ||
      Buffer.from(pins, "base64").toString("base64") !== pins ||
      !digest || !/^[a-f0-9]{64}$/.test(digest)) throw Error();

  await verifyTdxBoot(quoteDstack, JSON.parse(Buffer.from(pins, "base64").toString("utf8")));
  let inference;
  try {
    inference = await createInferenceWorker({ attest: quoteDstack });
    const server = createInferenceServer(inference, digest);
    await listen(server);
    console.log("Inference public fingerprint " + inference.fingerprint);
    // No inference challenge succeeds before the measured model reports ready.
    while (server.listening) {
      try {
        await prepareModel();
        console.log("Verified both llama.cpp and Qwen3 artifacts.");
        break;
      } catch {
        console.error("Model artifacts unavailable. Inference remains closed.");
        await wait(30000, undefined, { ref: false });
      }
    }
  } catch {
    inference?.close();
    throw Error();
  }
}

serve().catch(() => {
  console.error("Inference TDX guest refused startup. Check Dstack, Intel collateral, environment and port.");
  process.exitCode = 1;
});
