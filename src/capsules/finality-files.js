import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 64 * 1024 * 1024;
const {
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOFOLLOW,
  O_NONBLOCK,
  O_RDONLY,
  O_WRONLY,
} = constants;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const statOptions = { bigint: true };

function localPath(value) {
  const path = value instanceof URL ? fileURLToPath(value) : value;
  if (
    typeof path !== "string" ||
    !path ||
    path.endsWith("/") ||
    [".", ".."].includes(basename(path)) ||
    path.includes("\0") ||
    !O_DIRECTORY ||
    !O_NOFOLLOW ||
    !O_NONBLOCK
  ) {
    throw new Error("Invalid local path or unsupported filesystem.");
  }
  let file = resolve(path);
  // On macOS, the system temporary directories use these OS-owned aliases.
  if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
    file = "/private" + file;
  return file;
}

async function checkDirectory(dir) {
  if ((await realpath(dir)) !== dir) throw new Error("Unsafe directory.");
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function checkUnchanged(before, after) {
  if (
    !sameFile(before, after) ||
    before.size !== after.size ||
    before.ctimeNs !== after.ctimeNs ||
    before.mtimeNs !== after.mtimeNs
  ) {
    throw new Error("File changed.");
  }
}

export async function readEvidenceBytes(path, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BYTES) {
    throw new RangeError(
      "Finality JSON size limit must be between 1 byte and 64 MiB.",
    );
  }
  try {
    const file = localPath(path);
    await checkDirectory(dirname(file));
    const before = await lstat(file, statOptions);
    if (!before.isFile() || before.size === 0n || before.size > BigInt(limit))
      throw new Error();
    const handle = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      checkUnchanged(before, await handle.stat(statOptions));
      const size = Number(before.size);
      const bytes = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset <= size) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size) throw new Error();
      checkUnchanged(before, await handle.stat(statOptions));
      await checkDirectory(dirname(file));
      checkUnchanged(before, await lstat(file, statOptions));
      return bytes.subarray(0, size);
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error(
      "Could not read a stable, regular finality file within the size limit.",
    );
  }
}

function decode(bytes) {
  try {
    // Keep any BOM in the string so the JSON grammar rejects it.
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
  } catch {
    throw new Error("Invalid UTF-8 JSON in finality file.");
  }
}

export async function readFinalityJSON(path, maxBytes = MAX_BYTES) {
  return decode(await readEvidenceBytes(path, maxBytes));
}

export async function loadFinalityCheckpoint(path, expectedDigest) {
  if (
    typeof expectedDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(expectedDigest)
  ) {
    throw new Error("Expected a lowercase SHA-256 checkpoint digest.");
  }
  const bytes = await readEvidenceBytes(path, MAX_BYTES);
  if (sha256(bytes) !== expectedDigest)
    throw new Error("Finality checkpoint digest mismatch.");
  return decode(bytes);
}

function encode(snapshot) {
  let json;
  try {
    json = JSON.stringify(snapshot, (_, value) => {
      if (
        ["undefined", "function", "symbol", "bigint"].includes(typeof value) ||
        (typeof value === "number" && !Number.isFinite(value))
      )
        throw new Error();
      return value;
    });
  } catch {
    throw new Error("Finality checkpoint must be JSON serializable.");
  }
  if (Buffer.byteLength(json) > MAX_BYTES)
    throw new RangeError("Finality checkpoint exceeds 64 MiB.");
  return Buffer.from(json);
}

async function publish(file, bytes) {
  const dir = dirname(file);
  await checkDirectory(dir);
  const temp = join(dir, ".qavvi-" + randomBytes(16).toString("hex") + ".tmp");
  const parent = await open(dir, O_DIRECTORY | O_NOFOLLOW | O_RDONLY);
  try {
    const handle = await open(
      temp,
      O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY,
      0o600,
    );
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      const written = await handle.stat(statOptions);
      await checkDirectory(dir);
      if (
        !sameFile(
          await parent.stat(statOptions),
          await lstat(dir, statOptions),
        ) ||
        !written.isFile() ||
        written.nlink !== 1n ||
        written.size !== BigInt(bytes.length)
      ) {
        throw new Error();
      }
      checkUnchanged(written, await lstat(temp, statOptions));
      // Hard-link publication is atomic and never replaces an existing directory entry.
      await link(temp, file);
      if (!sameFile(written, await lstat(file, statOptions))) throw new Error();
    } finally {
      try {
        await handle.close();
      } finally {
        await unlink(temp);
        await parent.sync();
      }
    }
  } finally {
    await parent.close();
  }
}

export async function saveFinalityCheckpoint(path, snapshot) {
  const bytes = encode(snapshot);
  try {
    await publish(localPath(path), bytes);
    return sha256(bytes);
  } catch (error) {
    if (error?.code === "EEXIST")
      throw new Error("Finality checkpoint destination already exists.");
    throw new Error(
      "Could not save finality checkpoint in a physical local directory.",
    );
  }
}
