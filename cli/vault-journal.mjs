// A durable reservation records an attempt even if submission never completes.
// Never delete, reopen for writing or retry a step, even on a partial write.
// Step ordering and interpretation of each instruction belong to the caller.
import {
  constants as fs,
  openSync,
  closeSync,
  writeFileSync,
  readSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { address, amount, fields } from "../src/capsules/wire.js";

const steps = new Set([
  "register",
  "fund",
  "swap",
  "collect",
  "refund",
  "exit",
]);
const maxBytes = 8192;
const invalid =
  "Invalid vault attempt. Stop and inspect the transaction history.";
const unsafe =
  "Use a private vault journal directory (0700) and regular files (0600).";

function check(ok, msg = invalid) {
  if (!ok) throw Error(msg);
}

function decode(encoded, min, max = min) {
  check(
    typeof encoded === "string" && encoded.length <= 4 * Math.ceil(max / 3),
  );
  const bytes = Buffer.from(encoded, "base64");
  check(
    bytes.length >= min &&
      bytes.length <= max &&
      bytes.toString("base64") === encoded,
  );
  return bytes;
}

function swapPolicy(value) {
  const policy = fields(value, [
    "publicKey",
    "nonce",
    "slot",
    "validUntilSlot",
    "amountIn",
    "minimumAmountOut",
    "maxFeeLamports",
  ]);
  decode(policy.publicKey, 1312);
  const sequence = policy.nonce === "0" ? 0n : amount(policy.nonce);
  check(
    sequence < 0xffff_ffff_ffff_ffffn &&
      Number.isSafeInteger(policy.slot) &&
      policy.slot > 0 &&
      Number.isSafeInteger(policy.validUntilSlot) &&
      policy.validUntilSlot >= policy.slot &&
      policy.validUntilSlot - policy.slot <= 150,
  );
  amount(policy.amountIn);
  amount(policy.minimumAmountOut);
  amount(policy.maxFeeLamports);
  return Object.freeze(policy);
}

function validate(value) {
  const names = [
    "step",
    "feePayer",
    "programId",
    "signature",
    "signedTransaction",
  ];
  names.push(value.step === "swap" ? "expected" : "publicKey");
  const record = fields(value, names);
  check(
    steps.has(record.step) &&
      (record.step === "swap") === Object.hasOwn(record, "expected"),
  );
  if (record.step === "swap") record.expected = swapPolicy(record.expected);
  else decode(record.publicKey, 1312);
  address(record.programId);
  const payer = bs58.decode(address(record.feePayer));
  const wire = decode(record.signedTransaction, 42 + 32 + 64, 4096);
  const message = wire.subarray(0, -64);
  const signature = wire.subarray(-64);
  check(
    message[0] === 0x81 &&
      message[1] === 1 &&
      message[2] === 0 &&
      message[40] > 0 &&
      message[41] > 1 &&
      42 + 32 * message[41] + 4 * message[40] <= message.length &&
      message.subarray(42, 74).equals(payer) &&
      bs58.encode(signature) === record.signature,
  );
  const point = ed25519.Point.fromBytes(payer);
  check(
    !point.isSmallOrder() &&
      point.isTorsionFree() &&
      ed25519.verify(signature, message, payer, { zip215: false }),
  );
  return Object.freeze(record);
}

function encode(record) {
  const bytes = Buffer.from(JSON.stringify(record) + "\n", "utf8");
  check(bytes.length <= maxBytes);
  return bytes;
}

function openDir(dir, create) {
  check(
    fs.O_DIRECTORY &&
      fs.O_NOFOLLOW &&
      fs.O_NONBLOCK &&
      process.getuid &&
      typeof dir === "string" &&
      isAbsolute(dir) &&
      dir !== "/" &&
      resolve(dir) === dir &&
      !dir.includes("\0"),
    unsafe,
  );
  if (process.platform === "darwin" && /^\/(tmp|var)\//.test(dir))
    dir = "/private" + dir;
  check(realpathSync(dirname(dir)) === dirname(dir), unsafe);
  const flags = fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW;
  if (create) {
    let created = false;
    try {
      mkdirSync(dir, { mode: 0o700 });
      created = true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    // Persist a newly created journal's own directory entry before relying
    // on any of its reservations across a crash or power loss.
    if (created) {
      const ancestor = openSync(dirname(dir), flags);
      try {
        fsyncSync(ancestor);
      } finally {
        closeSync(ancestor);
      }
    }
  }
  const fd = openSync(dir, flags);
  return { fd, dir };
}

function checkDir({ fd, dir }) {
  const opened = fstatSync(fd);
  const current = lstatSync(dir);
  check(
    current.isDirectory() &&
      realpathSync(dir) === dir &&
      opened.dev === current.dev &&
      opened.ino === current.ino &&
      opened.uid === process.getuid() &&
      (opened.mode & 0o7777) === 0o700,
    unsafe,
  );
}

function checkEntry(fd, file) {
  const opened = fstatSync(fd);
  const current = lstatSync(file);
  check(
    opened.isFile() &&
      current.isFile() &&
      current.dev === opened.dev &&
      current.ino === opened.ino &&
      opened.nlink === 1 &&
      opened.uid === process.getuid() &&
      (opened.mode & 0o7777) === 0o600 &&
      opened.size <= maxBytes,
    unsafe,
  );
  return opened.size;
}

function entry(dir, step, bytes) {
  check(steps.has(step));
  const create = bytes !== undefined;
  const parent = openDir(dir, create);
  try {
    checkDir(parent);
    const file = join(parent.dir, "attempt-" + step + ".json");
    const flags = create
      ? fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL
      : fs.O_RDONLY | fs.O_NONBLOCK;
    let fd;
    try {
      fd = openSync(file, flags | fs.O_NOFOLLOW, 0o600);
    } catch (e) {
      if (!create && e.code === "ENOENT") {
        checkDir(parent);
        return null;
      }
      throw e;
    }
    let result;
    try {
      checkDir(parent);
      const size = checkEntry(fd, file);
      if (create) {
        check(size === 0);
        writeFileSync(fd, bytes);
        fsyncSync(fd);
        check(checkEntry(fd, file) === bytes.length);
      } else {
        check(size > 0);
        result = Buffer.alloc(size + 1);
        check(
          readSync(fd, result, 0, result.length, 0) === size &&
            checkEntry(fd, file) === size,
        );
        result = result.subarray(0, size);
      }
    } finally {
      closeSync(fd);
    }
    if (create) fsyncSync(parent.fd);
    checkDir(parent);
    return result;
  } finally {
    closeSync(parent.fd);
  }
}

export function reserveAttempt(dir, record) {
  const checked = validate(record);
  entry(dir, checked.step, encode(checked));
  return checked;
}

export function readAttempt(dir, step) {
  const raw = entry(dir, step);
  if (raw === null) return null;
  let value;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw Error(invalid);
  }
  const checked = validate(value);
  // Reject duplicate fields, trailing data, non-canonical JSON and renames.
  check(checked.step === step && raw.equals(encode(checked)));
  return checked;
}
