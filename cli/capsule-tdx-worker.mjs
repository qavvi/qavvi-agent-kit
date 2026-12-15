#!/usr/bin/env node
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createSolanaWorker } from "../src/capsules/solana.js";
import { createTdxVerifier, quoteTdx } from "../src/capsules/tdx.js";
import { quoteDstack } from "../src/capsules/dstack.js";
import { createWorkerServer } from "../src/capsules/worker-server.js";

async function checkDirectory(dir) {
  if (!isAbsolute(dir) || (await realpath(dir)) !== resolve(dir)) throw Error();
  const info = await lstat(dir);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o7777) !== 0o700
  )
    throw Error();
}

async function read(dir, name, max) {
  const file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid() ||
      ![0o400, 0o600].includes(info.mode & 0o7777) ||
      info.size < 1 ||
      info.size > max
    )
      throw Error();
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) throw Error();
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function start() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["init", "serve"].includes(mode))
    throw Error();
  const provider = process.env.QAVVI_WORKER_QUOTER ?? "tsm";
  if (!["tsm", "dstack"].includes(provider)) throw Error();
  const attest = provider === "dstack" ? quoteDstack : quoteTdx;
  const portText = process.env.QAVVI_WORKER_PORT ?? "8787";
  if (!/^[1-9][0-9]{0,4}$/.test(portText) || Number(portText) > 65535)
    throw Error();
  const dir = process.env.QAVVI_WORKER_DIR ?? "/var/lib/qavvi-capsules";
  await checkDirectory(dir);
  const measurements = JSON.parse(await read(dir, "measurements.json", 4096));
  const policy = JSON.parse(await read(dir, "policy.json", 4096));

  // Fail before creating or reading signing material on the wrong machine.
  // A boot check never replaces the independent verifier on each request.
  const verify = createTdxVerifier({ measurements });
  const reportData = createHash("sha512")
    .update("qavvi/capsule-worker-boot-v1")
    .update(randomBytes(32))
    .digest();
  const quote = await attest(reportData);
  if ((await verify({ quote, reportData })) !== true) throw Error();

  const init = mode === "init";
  if (init) {
    const files = await readdir(dir);
    if (files.includes("seed.bin") || files.includes("token.txt"))
      throw Error();
  }
  const seed = init ? randomBytes(32) : await read(dir, "seed.bin", 32);
  let worker;
  try {
    worker = await createSolanaWorker({ seed, policy, attest });
    if (init) {
      const options = { mode: 0o600, flag: "wx", flush: true };
      await writeFile(join(dir, "seed.bin"), seed, options);
      await writeFile(
        join(dir, "token.txt"),
        randomBytes(32).toString("hex"),
        options,
      );
      console.log("Created Capsule worker " + worker.fingerprint);
      worker.close();
      return;
    }
    const token = (await read(dir, "token.txt", 64)).toString("utf8");
    const server = createWorkerServer(worker, token);
    server.once("close", () => worker.close());
    server.listen(Number(portText), "127.0.0.1");
    await once(server, "listening");
    const shutdown = () => server.close();
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    console.log(
      "Listening on 127.0.0.1:" +
        portText +
        "/capsules worker " +
        worker.fingerprint,
    );
  } catch (error) {
    worker?.close();
    throw error;
  } finally {
    seed.fill(0);
  }
}

start().catch(() => {
  console.error(
    "Capsule TDX worker failed to start. Check mode, protected files, TDX quote provider, release pins, Intel collateral and port.",
  );
  process.exitCode = 1;
});
