import { constants } from "node:fs";
import { mkdir, lstat, open } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export function validKey(key) {
  return typeof key === "string" && /^[0-9a-f]{64}$/.test(key);
}

// Owner-only, generated once. Environments without POSIX permissions must
// supply their own random 32-byte hex secret through a local secret manager.
export function appKey(env = process.env, home = homedir()) {
  return localKey(env.QAVVI_LOCAL_KEY, home, "relay.key");
}

// A client holding a confidential relay key must never be able to send
// prompts to a third-party API just by changing the port.
export function gatewayKey(env = process.env, home = homedir()) {
  return localKey(env.QAVVI_GATEWAY_LOCAL_KEY, home, "gateway.key");
}

// A shared relay app key must never grant access to a paid direct account.
export function nearDirectKey(home = homedir()) {
  return localKey(undefined, home, "near-direct.key");
}

// Keep the paired application credential separate from both the browser
// pairing secret and credentials accepted by relays with hosted access.
export function pairedKey(home = homedir()) {
  return localKey(undefined, home, "paired.key");
}

async function localKey(override, home, filename) {
  if (override !== undefined) {
    if (!validKey(override)) throw Error("Invalid local API key.");
    return override;
  }
  if (!process.getuid || !constants.O_NOFOLLOW)
    throw Error("Local key required.");
  const directory = join(home, ".qavvi");
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const dir = await lstat(directory);
  if (
    !dir.isDirectory() ||
    dir.uid !== process.getuid() ||
    (dir.mode & 0o077) !== 0
  )
    throw Error("Unsafe key directory.");
  const path = join(directory, filename);
  const file = await open(path, "wx", 0o600).catch((error) => {
    if (error.code !== "EEXIST") throw error;
    return null;
  });
  if (file) {
    try {
      const secret = randomBytes(32).toString("hex");
      await file.writeFile(secret + "\n");
      await file.sync();
      return secret;
    } finally {
      await file.close();
    }
  }
  const existing = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await existing.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size !== 65
    )
      throw Error("Unsafe key file.");
    const data = Buffer.alloc(66);
    const { bytesRead } = await existing.read(data);
    const key = data.toString("utf8", 0, 64);
    if (bytesRead !== 65 || data[64] !== 10 || !validKey(key))
      throw Error("Invalid key file.");
    return key;
  } finally {
    await existing.close();
  }
}
