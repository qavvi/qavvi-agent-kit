import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { readPacket } from "../cli/vote-input.mjs";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const validDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export function approvedPath(file) {
  if (!isAbsolute(file) || resolve(file) !== file || file.includes("\0") ||
      ![".bin", ".json"].includes(extname(file))) throw Error();
  // Match the macOS aliases accepted by the public payment CLI.
  return process.platform === "darwin" && /^\/(tmp|var)\//.test(file) ? "/private" + file : file;
}

export function readPinned(file, sha256, limit, ...prior) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK || !validDigest(sha256)) throw Error();
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file ||
      prior.some((other) => stat.dev === other.dev && stat.ino === other.ino)) throw Error();
  // Authenticate and parse one bounded buffer from the checked file.
  const bytes = readPacket(file, limit, stat);
  if (digest(bytes) !== sha256) throw Error();
  return { bytes, stat };
}
