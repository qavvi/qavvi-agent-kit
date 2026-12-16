#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { quoteDstack } from "../src/capsules/dstack.js";
import { createSolanaWorker } from "../src/capsules/solana.js";
import { verifyTdxBoot } from "../src/capsules/tdx-boot.js";
import {
  createDstackServer,
  createEnrollmentServer,
} from "../src/capsules/worker-server.js";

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
    await listen(createEnrollmentServer(digest));
    console.log("Capsule measurement enrollment only. Reviews disabled.");
    return;
  }
  if (
    !pins ||
    pins.length > 4096 ||
    Buffer.from(pins, "base64").toString("base64") !== pins ||
    !digest ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    throw Error();

  // The guest verifies a fresh local quote before creating any key material.
  // Clients independently verify the exact deployment and signed manifest.
  const measurements = JSON.parse(Buffer.from(pins, "base64").toString("utf8"));
  await verifyTdxBoot(quoteDstack, measurements);

  // Keep the ephemeral identity and one-use keys inside this process.
  // No disk, KMS, operator-supplied key or software fallback.
  const seed = randomBytes(32);
  let worker;
  try {
    worker = await createSolanaWorker({
      seed,
      walletPolicy: true,
      attest: quoteDstack,
    });
    const server = createDstackServer(worker, digest);
    server.once("close", () => worker.close());
    await listen(server);
    console.log(
      "Capsule TDX guest listening. Public worker " + worker.fingerprint,
    );
  } catch (error) {
    worker?.close();
    throw error;
  } finally {
    seed.fill(0);
  }
}

serve().catch(() => {
  console.error(
    "Capsule guest refused startup. Check approved measurements, bearer digest, Dstack TDX, Intel collateral and port.",
  );
  process.exitCode = 1;
});
