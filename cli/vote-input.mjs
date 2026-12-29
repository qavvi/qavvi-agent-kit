import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
function check(ok) {
  if (!ok) throw Error("Invalid vote input.");
}
// One bounded read from a regular file descriptor. Reject duplicate keys,
// alternative escape spellings and lossy JSON numbers. All supported field
// names and values are whitespace-free ASCII, including canonical base64.
export function readPacket(path, limit, expectedFile) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    // Match an optional pre-open lstat without rounding large inode numbers.
    const stat = fstatSync(fd, { bigint: expectedFile !== undefined });
    if (expectedFile !== undefined)
      check(
        stat.dev === expectedFile.dev &&
          stat.ino === expectedFile.ino &&
          stat.nlink === 1n,
      );
    check(stat.isFile() && stat.size > 0 && stat.size <= limit);
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    check(used === size);
    return bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}
export function readVoteJson(path, limit) {
  const bytes = readPacket(path, limit);
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const value = JSON.parse(text);
  check(JSON.stringify(value) === text.replace(/[ \n\t\r]+/g, ""));
  return value;
}
