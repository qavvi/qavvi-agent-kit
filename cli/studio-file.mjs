import { constants } from "node:fs";
import { open } from "node:fs/promises";

export async function read(file, limit) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const meta = await handle.stat();
    if (!meta.isFile() || !meta.size || meta.size > limit) throw Error();
    const data = Buffer.alloc(meta.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(
        data,
        offset,
        data.length - offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== meta.size) throw Error();
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}
