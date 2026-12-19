import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
const statOptions = { bigint: true };

/** Read an owner-only JSON bearer credential without following links or
 * echoing its path, contents or parsing failures to the calling CLI. */
export async function readFinalityToken(path) {
  try {
    if (!O_NOFOLLOW || !O_NONBLOCK || !process.getuid) throw Error();
    let file = resolve(path instanceof URL ? fileURLToPath(path) : path);
    // Match the system-owned temporary directory aliases in finality-files.
    if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
      file = "/private" + file;
    if ((await realpath(file)) !== file) throw Error();
    const before = await lstat(file, statOptions);
    if (
      !before.isFile() ||
      before.uid !== BigInt(process.getuid()) ||
      (before.mode & 0o077n) !== 0n ||
      before.nlink !== 1n ||
      before.size < 66n ||
      before.size > 128n
    )
      throw Error();

    const unchanged = (stat) =>
      stat.dev === before.dev &&
      stat.ino === before.ino &&
      stat.ctimeNs === before.ctimeNs &&
      stat.size === before.size &&
      stat.uid === before.uid &&
      stat.mode === before.mode;
    const input = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const bytes = Buffer.alloc(Number(before.size));
    try {
      if (!unchanged(await input.stat(statOptions))) throw Error();
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await input.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!bytesRead) throw Error();
        offset += bytesRead;
      }
      if (
        !unchanged(await input.stat(statOptions)) ||
        !unchanged(await lstat(file, statOptions)) ||
        (await realpath(file)) !== file
      )
        throw Error();
      const value = JSON.parse(bytes.toString("utf8"));
      if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
        throw Error();
      return value;
    } finally {
      bytes.fill(0);
      await input.close();
    }
  } catch {
    throw Error("Could not read a private finality token file.");
  }
}
