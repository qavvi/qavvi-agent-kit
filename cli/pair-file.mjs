import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function readPair(file) {
  if (!isAbsolute(file) || !process.getuid || !constants.O_NOFOLLOW)
    throw Error();
  const dir = await lstat(dirname(file));
  const uid = process.getuid();
  if (!dir.isDirectory() || dir.uid !== uid || dir.mode & 0o077) throw Error();
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== uid ||
      (info.mode & 0o777) !== 0o600 ||
      !info.size ||
      info.size > 512
    )
      throw Error();
    const data = Buffer.alloc(513);
    try {
      if ((await handle.read(data, 0, data.length)).bytesRead !== info.size)
        throw Error();
      return utf8.decode(data.subarray(0, info.size));
    } finally {
      data.fill(0);
    }
  } finally {
    await handle.close();
  }
}
