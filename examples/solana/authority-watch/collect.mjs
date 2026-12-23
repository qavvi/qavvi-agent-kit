// One explicit mainnet observation, no scheduler, retries or signing.
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, opendirSync,
  openSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { maxAuthoritySnapshotBytes } from "../../../src/capsules/authorities.js";
import { fresh, readPinnedSnapshots } from "./corroborate.mjs";

const maxBytes = 64 * 1024 * 1024;
const failed = reason => ({ matched: false, saved: false, reason, consensusVerified: false });
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

function privateDirectory(path) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || realpathSync.native(path) !== path ||
      info.uid !== BigInt(process.geteuid()) || (info.mode & 0o777n) !== 0o700n)
    throw Error();
  return info;
}

// Require a dedicated directory with one canonical slot name per capture.
// Full content validation belongs to the offline replay before relying on history.
function inventory(directory) {
  if (!isAbsolute(directory) || resolve(directory) !== directory) throw Error();
  const parent = privateDirectory(dirname(directory));
  const history = privateDirectory(directory);
  if (parent.dev !== history.dev || same(parent, history)) throw Error();
  let count = 0, last = 0, bytes = 0;
  const stream = opendirSync(directory);
  try {
    for (let entry; (entry = stream.readSync()); ) {
      if (++count >= 128 || !/^[1-9]\d{0,15}\.json$/.test(entry.name)) throw Error();
      const slot = Number(entry.name.slice(0, -5));
      const info = lstatSync(join(directory, entry.name));
      if (!Number.isSafeInteger(slot) || !info.isFile() || info.nlink !== 1 ||
          info.uid !== process.geteuid() || (info.mode & 0o777) !== 0o600 ||
          info.size < 1 || info.size > maxAuthoritySnapshotBytes) throw Error();
      last = Math.max(last, slot);
      bytes += info.size;
      if (bytes >= maxBytes) throw Error();
    }
  } finally {
    stream.closeSync();
  }
  return { parent, history, last, bytes };
}

function publish(directory, initial, observation) {
  const { slot, snapshots, blockTime } = observation;
  const bytes = Buffer.from(JSON.stringify(snapshots) + "\n");
  if (bytes.length > maxAuthoritySnapshotBytes || initial.bytes + bytes.length > maxBytes)
    return failed("size-limit");
  const parent = dirname(directory);
  const stage = join(parent, ".qavvi-" + slot + "-" + randomUUID() + ".part");
  const final = join(directory, slot + ".json");
  if (!same(initial.parent, privateDirectory(parent))) return failed("history-changed");

  // Only unlink a staging path we created. linkSync atomically publishes the
  // entire closed file and fails if any entry already occupies the target.
  const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      const info = fstatSync(fd);
      if (info.size !== bytes.length || (info.mode & 0o777) !== 0o600 || info.nlink !== 1)
        throw Error();
    } finally {
      closeSync(fd);
    }
    const history = privateDirectory(directory);
    if (!same(initial.history, history) || initial.history.ctimeNs !== history.ctimeNs)
      return failed("history-changed");
    if (!fresh(blockTime)) return failed("stale");
    linkSync(stage, final);
  } finally {
    unlinkSync(stage);
  }
  const { lockMatched, changes, incomplete } = observation;
  return {
    saved: true, matched: lockMatched, slot, blockTime, changes, incomplete,
    reason: incomplete ? "incomplete" : lockMatched ? "matched" : "drift",
    consensusVerified: false,
  };
}

export async function collect({ text, sha256, endpoint, fetcher, directory, minContextSlot } = {}) {
  let initial;
  try {
    initial = inventory(directory);
  } catch {
    return failed("invalid-history");
  }
  const result = await readPinnedSnapshots({
    text, sha256, endpoints: [endpoint], fetcher, minContextSlot,
  }, 1);
  if (result.reason) return failed(result.reason);
  const [observation] = result.observations;
  if (!fresh(observation.blockTime)) return failed("stale");
  if (observation.slot <= initial.last) return failed("non-increasing-slot");
  try {
    return publish(directory, initial, observation);
  } catch {
    // Never expose exception text, file paths, URLs or provider responses.
    return failed("write-failed");
  }
}
