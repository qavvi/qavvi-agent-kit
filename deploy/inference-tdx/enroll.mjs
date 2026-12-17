#!/usr/bin/env node
// Independent release gate. This file and its verifier dependencies stay outside the guest.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkLaunch, verifyEnrollment } from "../capsule-tdx/enroll.mjs";

const hex = value => Buffer.from(value).toString("hex");
const digest = (algorithm, value) => createHash(algorithm).update(value).digest();
const isHex = (s, n) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);

class ReleaseError extends Error {}

function check(ok, reason) {
  if (!ok) throw new ReleaseError(reason);
}

async function fetchEvidence(url, token, nonce) {
  const response = await fetch(url + "/inference/enroll", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ nonce }),
  });
  check(
    response.ok &&
      response.body &&
      response.headers.get("content-type")?.startsWith("application/json"),
    "Enrollment endpoint unavailable or unauthorized.",
  );
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= 2 * 1024 * 1024, "Oversized enrollment response.");
    chunks.push(chunk);
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
}

async function run() {
  check(
    process.argv.length === 3,
    "Usage: node deploy/inference-tdx/enroll.mjs /private/build/launch.json",
  );
  const dir = dirname(process.argv[2]);
  const launch = JSON.parse(await readFile(process.argv[2], "utf8"));
  checkLaunch(launch);
  const compose = await readFile(join(dir, "compose.yml"), "utf8");
  const artifact = JSON.parse(
    await readFile(new URL("./artifact-pins.json", import.meta.url), "utf8"),
  );
  check(
    hex(digest("sha256", compose)) === artifact.composeFileSha256,
    "Local Compose file differs from the reviewed release.",
  );
  const file = await open(
    join(dir, "bearer.txt"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let token;
  try {
    const s = await file.stat();
    check(
      s.isFile() &&
        s.size === 64 &&
        s.uid === process.getuid() &&
        s.nlink === 1 &&
        (s.mode & 0o077) === 0,
      "Require a private bearer file.",
    );
    token = await file.readFile("utf8");
    check(isHex(token, 64), "Invalid bearer file.");
  } finally {
    await file.close();
  }
  const nonce = hex(randomBytes(64));
  const evidence = await fetchEvidence(launch.url, token, nonce);
  const pins = await verifyEnrollment({ launch, compose, nonce, evidence });
  await writeFile(join(dir, "measurements.json"), JSON.stringify(pins), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    "Verified Intel TDX, dstack OS and inference deployment. Wrote measurements.json.",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run().catch((error) => {
    // Never log remote payloads or exception details that can include headers.
    console.error(
      error instanceof ReleaseError
        ? error.message
        : "Could not enroll the inference worker. Check local files, Intel verification and guest availability.",
    );
    process.exitCode = 1;
  });
}
