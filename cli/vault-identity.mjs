// A dedicated, single-use pilot authority. No imports from personal wallets.
// QAVVI-V1 (8) | salt (32) | nonce (12) | sealed seeds (64) | GCM tag (16).
// KDF, lengths and algorithms are fixed by the magic, never by untrusted data.
import { constants as fs } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
} from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  buildVaultMessage,
  pilotProgram,
  registrationMessage,
  usdc,
  wsol,
} from "../src/capsules/vault-instructions.js";
import { buildFundingMessage } from "../src/capsules/vault-funding.js";

const magic = Buffer.from("QAVVI-V1");
const size = 8 + 32 + 12 + 64 + 16;
const derive = promisify(scrypt);
const unavailable =
  "Use a dedicated, owner-only vault directory (0700) and regular file (0600).";

function requireValue(ok, error = unavailable) {
  if (!ok) throw Error(error);
}

function credentials(passphrase) {
  requireValue(
    typeof passphrase === "string" &&
      passphrase.length <= 1024 &&
      passphrase.isWellFormed() &&
      !/[\x00-\x1f\x7f]/.test(passphrase) &&
      [...passphrase.trim()].length >= 16 &&
      new Set(passphrase.trim()).size >= 4,
    "Use a strong, unique passphrase of at least 16 characters.",
  );
  return Buffer.from(passphrase, "utf8");
}

async function directory(file, create) {
  requireValue(
    fs.O_NOFOLLOW &&
      fs.O_NONBLOCK &&
      process.getuid &&
      typeof file === "string" &&
      isAbsolute(file) &&
      file === resolve(file) &&
      !file.includes("\0"),
  );
  // macOS aliases these two system paths. Always open their physical paths.
  if (process.platform === "darwin" && /^\/(var|tmp)\//.test(file))
    file = "/private" + file;
  const dir = dirname(file);
  requireValue(dir !== "/" && (await realpath(dirname(dir))) === dirname(dir));
  if (create) {
    await mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  }
  const parent = await lstat(dir);
  requireValue(
    parent.isDirectory() &&
      parent.uid === process.getuid() &&
      (parent.mode & 0o7777) === 0o700 &&
      (await realpath(dir)) === dir,
  );
  return { file, dir, parent };
}

async function checkFile(fd, location, bytes) {
  const { file, dir, parent } = location;
  const [current, entry, opened] = await Promise.all([
    lstat(dir),
    lstat(file),
    fd.stat(),
  ]);
  requireValue(
    current.dev === parent.dev &&
      current.ino === parent.ino &&
      current.isDirectory() &&
      (current.mode & 0o7777) === 0o700 &&
      (await realpath(dir)) === dir &&
      entry.isFile() &&
      entry.dev === opened.dev &&
      entry.ino === opened.ino &&
      opened.isFile() &&
      opened.uid === process.getuid() &&
      opened.nlink === 1 &&
      (opened.mode & 0o7777) === 0o600 &&
      opened.size === bytes,
  );
}

async function save(location, blob) {
  const fd = await open(
    location.file,
    fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL | fs.O_NOFOLLOW,
    0o600,
  );
  try {
    await checkFile(fd, location, 0);
    await fd.writeFile(blob);
    await fd.sync();
    await checkFile(fd, location, blob.length);
  } finally {
    await fd.close();
  }
  const dir = await open(
    location.dir,
    fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW,
  );
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function read(location) {
  const fd = await open(
    location.file,
    fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK,
  );
  try {
    await checkFile(fd, location, size);
    const data = Buffer.alloc(size + 1);
    const { bytesRead } = await fd.read(data);
    requireValue(
      bytesRead === size && data.subarray(0, 8).equals(magic),
      "Invalid vault identity file.",
    );
    return data.subarray(0, size);
  } finally {
    await fd.close();
  }
}

function wrappingKey(pass, header) {
  return derive(pass, header.subarray(8, 40), 32, {
    N: 1 << 17,
    r: 8,
    p: 1,
    maxmem: 192 * 1024 * 1024,
  });
}

export async function createIdentity(file, passphrase) {
  const pass = credentials(passphrase);
  let seeds, key, signer;
  try {
    const location = await directory(file, true);
    const header = Buffer.concat([magic, randomBytes(32), randomBytes(12)]);
    key = await wrappingKey(pass, header);
    seeds = randomBytes(64);
    signer = identity(seeds);
    const cipher = createCipheriv("aes-256-gcm", key, header.subarray(40), {
      authTagLength: 16,
    });
    cipher.setAAD(header);
    const encrypted = Buffer.concat([
      header,
      cipher.update(seeds),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    await save(location, encrypted);
    return { publicKey: signer.publicKey, feePayer: signer.feePayer };
  } finally {
    signer?.destroy();
    key?.fill(0);
    seeds?.fill(0);
    pass.fill(0);
  }
}

async function withSeeds(file, passphrase, use) {
  const pass = credentials(passphrase);
  let key, seeds;
  try {
    const location = await directory(file, false);
    const blob = await read(location);
    const header = blob.subarray(0, 52);
    key = await wrappingKey(pass, header);
    const cipher = createDecipheriv("aes-256-gcm", key, header.subarray(40), {
      authTagLength: 16,
    });
    cipher.setAAD(header);
    cipher.setAuthTag(blob.subarray(116));
    seeds = cipher.update(blob.subarray(52, 116));
    try {
      cipher.final();
    } catch {
      throw Error(
        "Vault authentication failed. Check the file and passphrase.",
      );
    }
    return await use(seeds, location);
  } finally {
    key?.fill(0);
    seeds?.fill(0);
    pass.fill(0);
  }
}

export async function openIdentity(file, passphrase) {
  return withSeeds(file, passphrase, identity);
}

// Explicit recovery only. The operator must warn that this Solana CLI file
// is plaintext. The independent ML-DSA seed never enters the backup.
export async function exportPayerFile(file, passphrase) {
  return withSeeds(file, passphrase, async (seeds, location) => {
    const name = "recovered-payer.json";
    const payer = seeds.subarray(32);
    const publicKey = ed25519.getPublicKey(payer);
    // Encode the 64 decimal bytes directly in a wipeable buffer instead of
    // constructing an immutable string containing the whole private key.
    const json = Buffer.alloc(258);
    try {
      let cursor = 0;
      json[cursor++] = 91; // [
      for (let i = 0; i < 64; i++) {
        if (i) json[cursor++] = 44; // ,
        const byte = i < 32 ? payer[i] : publicKey[i - 32];
        if (byte >= 100) json[cursor++] = 48 + Math.floor(byte / 100);
        if (byte >= 10) json[cursor++] = 48 + (Math.floor(byte / 10) % 10);
        json[cursor++] = 48 + (byte % 10);
      }
      json[cursor++] = 93; // ]
      json[cursor++] = 10;
      await save(
        { ...location, file: join(location.dir, name) },
        json.subarray(0, cursor),
      );
      return {
        feePayer: bs58.encode(publicKey),
        path: join(dirname(file), name),
      };
    } finally {
      json.fill(0);
    }
  });
}

// Sign only the canonical instruction sequence for this identity. Rebuild each
// candidate byte-for-byte, including limits, all accounts and the blockhash.
// The operator checks the current slot and explicitly approves before signing.
export function checkMessage(bytes, publicKey, feePayer) {
  const error = "Expected an approved v1 message for this vault.";
  requireValue(bytes[0] === 0x81 && bytes[1] === 1, error);
  const recentBlockhash = bs58.encode(bytes.subarray(8, 40));
  const programId = pilotProgram;
  const base = { programId, publicKey, feePayer };
  let canonical, step;
  if (bytes[40] === 5) {
    step = "register";
    canonical = registrationMessage({ ...base, recentBlockhash });
  } else if (bytes[40] === 4) {
    step = "fund";
    canonical = buildFundingMessage({
      ...base,
      recentBlockhash,
      amountIn: "500000",
    });
  } else {
    requireValue(bytes[40] === 1 && bytes.length >= 2453, error);
    const header = bytes.subarray(-2453, -2420);
    const nonce = header.readBigUInt64LE(1).toString();
    const validUntilSlot = Number(header.readBigUInt64LE(9));
    // The expiry is the last valid slot. It suffices to reconstruct the
    // signed terms here and says nothing about the actual cluster clock.
    const terms = { ...base, nonce, slot: validUntilSlot, validUntilSlot };
    const amount = header.readBigUInt64LE(17).toString();
    if (header[0] === 1) {
      step = "swap";
      requireValue(amount === "500000", error);
      Object.assign(terms, {
        action: "swap",
        amountIn: amount,
        minimumAmountOut: header.readBigUInt64LE(25).toString(),
      });
    } else if (header[0] === 2) {
      // The last instruction account identifies the mint. The canonical
      // builder independently derives both token accounts and recipient.
      const mintIndex = bytes.at(-2454);
      const start = 42 + 32 * mintIndex;
      const mint = bs58.encode(bytes.subarray(start, start + 32));
      requireValue(mint === wsol || mint === usdc, error);
      step = mint === usdc ? "collect" : "refund";
      Object.assign(terms, { action: "withdraw", mint, amountOut: amount });
    } else {
      requireValue(header[0] === 4, error);
      step = "exit";
      terms.action = "exit";
    }
    canonical = buildVaultMessage(
      terms,
      bytes.subarray(-2420),
      recentBlockhash,
    ).message;
  }
  requireValue(bytes.equals(canonical), error);
  return step;
}

function identity(seeds) {
  const { publicKey, secretKey } = ml_dsa44.keygen(seeds.subarray(0, 32));
  const payer = Uint8Array.from(seeds.subarray(32));
  const feePayer = bs58.encode(ed25519.getPublicKey(payer));
  let live = true;
  const active = () => requireValue(live, "Vault signer destroyed.");
  return Object.freeze({
    publicKey: Uint8Array.from(publicKey),
    feePayer,
    signApproval(digest) {
      active();
      requireValue(
        digest instanceof Uint8Array && digest.length === 32,
        "Expected a 32-byte approval digest.",
      );
      return ml_dsa44.sign(new Uint8Array(digest), secretKey);
    },
    signFee(message) {
      active();
      requireValue(
        message instanceof Uint8Array &&
          message.length >= 74 &&
          message.length <= 4032,
        "Expected a v1 fee message.",
      );
      const bytes = Buffer.from(message);
      checkMessage(bytes, publicKey, feePayer);
      return ed25519.sign(bytes, payer);
    },
    destroy() {
      live = false;
      secretKey.fill(0);
      payer.fill(0);
    },
  });
}
