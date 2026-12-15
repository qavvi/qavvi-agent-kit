#!/usr/bin/env node
import { once } from "node:events";
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { createPairedWorker } from "../examples/self-hosted/worker.mjs";

process.umask(0o077);

const [flag, file, ...extra] = process.argv.slice(2);
const port = 8789;
const llamaPort = Number(process.env.QAVVI_LLAMA_PORT ?? 8080);
let handle, server;

// Keep the descriptor so a replacement path cannot reuse our inode.
function removePair() {
  if (handle === undefined) return;
  try {
    const current = lstatSync(file);
    const own = fstatSync(handle);
    if (current.dev === own.dev && current.ino === own.ino) unlinkSync(file);
  } catch (error) {
    if (error.code !== "ENOENT")
      console.error("Remove your expired pairing file manually.");
  } finally {
    closeSync(handle);
    handle = undefined;
  }
}

function stop() {
  removePair();
  server?.close();
  server?.closeAllConnections();
}

async function run() {
  if (flag !== "--pair-file" || !file || extra.length || !isAbsolute(file))
    throw Error();
  if (!process.getuid || !constants.O_NOFOLLOW || llamaPort === port)
    throw Error();
  const directory = lstatSync(dirname(file));
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid() ||
    (directory.mode & 0o077) !== 0
  )
    throw Error();
  const worker = await createPairedWorker({
    model: process.env.QAVVI_MODEL,
    llamaPort,
  });
  server = worker.server;
  server.listen(port, "127.0.0.1");
  await once(server, "listening");

  handle = openSync(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  const info = fstatSync(handle);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o600
  )
    throw Error();
  writeFileSync(handle, worker.pairing);
  fsyncSync(handle);
  server.once("error", () => {
    process.exitCode = 1;
    stop();
  });
  console.log("Worker fingerprint", worker.fingerprint);
}

process.once("exit", removePair);
for (const event of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(event, stop);
try {
  await run();
} catch {
  stop();
  console.error(
    "Worker startup failed. Use --pair-file with a new absolute path in a private owner-only directory. Check the model alias and ports.",
  );
  process.exitCode = 1;
}
