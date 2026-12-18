import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  createIdentity,
  openIdentity,
  exportPayerFile,
} from "../cli/vault-identity.mjs";
import {
  actionPlan,
  buildVaultMessage,
  pilotProgram,
  registrationMessage,
  usdc,
  wsol,
} from "../src/capsules/vault-instructions.js";
import { buildFundingMessage } from "../src/capsules/vault-funding.js";

const pass = "Generated test files only. Never fund.";
const recentBlockhash = bs58.encode(new Uint8Array(32).fill(41));

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "qavvi-vault-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "private");
  return { root, dir, file: join(dir, "vault.enc") };
}

test("explicit backup recovers only the pilot payer in a private Solana CLI file", async (t) => {
  const { dir, file } = await sandbox(t);
  const { feePayer } = await createIdentity(file, pass);
  const path = join(dir, "recovered-payer.json");
  await assert.rejects(stat(path), { code: "ENOENT" });
  await assert.rejects(
    exportPayerFile(file, pass + "!"),
    /authentication failed/,
  );
  await assert.rejects(stat(path), { code: "ENOENT" });
  const result = await exportPayerFile(file, pass);
  assert.deepEqual(Object.keys(result).sort(), ["feePayer", "path"]);
  assert.equal(result.feePayer, feePayer);
  assert.equal(result.path, path);
  const info = await stat(path);
  assert.equal(info.mode & 0o7777, 0o600);
  assert.equal(info.nlink, 1);
  const raw = await readFile(path);
  let bytes;
  try {
    bytes = JSON.parse(raw.toString("utf8"));
  } catch {
    throw Error("Expected a JSON key file.");
  }
  try {
    assert.ok(
      Array.isArray(bytes) &&
        bytes.length === 64 &&
        bytes.every((n) => Number.isInteger(n) && n >= 0 && n <= 255),
    );
    const pair = Uint8Array.from(bytes);
    try {
      assert.ok(bs58.encode(pair.subarray(32)) === feePayer);
      assert.ok(
        bs58.encode(ed25519.getPublicKey(pair.subarray(0, 32))) === feePayer,
      );
    } finally {
      pair.fill(0);
    }
    await assert.rejects(exportPayerFile(file, pass), { code: "EEXIST" });
    assert.equal((await stat(path)).ino, info.ino);
    await assert.rejects(exportPayerFile(path, pass));
    const restored = await openIdentity(file, pass);
    try {
      assert.equal(restored.feePayer, feePayer);
    } finally {
      restored.destroy();
    }
  } finally {
    raw.fill(0);
    bytes.fill(0);
  }
});

test("payer recovery refuses an unsafe source, linked destination or occupied filename", async (t) => {
  const { file, dir } = await sandbox(t);
  await createIdentity(file, pass);
  const destination = join(dir, "recovered-payer.json");
  const sentinel = join(dir, "existing.dat");
  await writeFile(sentinel, "untouched", { mode: 0o600 });
  await symlink(sentinel, destination);
  await assert.rejects(exportPayerFile(file, pass));
  assert.ok((await readFile(sentinel, "utf8")) === "untouched");
  await unlink(destination);
  await link(sentinel, destination);
  await assert.rejects(exportPayerFile(file, pass));
  assert.ok((await readFile(sentinel, "utf8")) === "untouched");
  await unlink(destination);
  const alias = join(dir, "link.enc");
  await symlink(file, alias);
  await assert.rejects(exportPayerFile(alias, pass));
  await chmod(file, 0o644);
  await assert.rejects(exportPayerFile(file, pass));
  await assert.rejects(stat(destination), { code: "ENOENT" });
});

test("dedicated encrypted identity signs only its canonical v1 pilot operations and zeroizes on destroy", async (t) => {
  const { file, dir } = await sandbox(t);
  const publicInfo = await createIdentity(file, pass);
  assert.deepEqual(Object.keys(publicInfo).sort(), ["feePayer", "publicKey"]);
  assert.equal(publicInfo.publicKey.length, 1312);
  assert.equal((await stat(dir)).mode & 0o7777, 0o700);
  assert.equal((await stat(file)).mode & 0o7777, 0o600);
  const stored = await readFile(file);
  assert.equal(stored.length, 132);
  assert.equal(stored.includes(Buffer.from(pass)), false);
  assert.equal(stored.includes(bs58.decode(publicInfo.feePayer)), false);
  const signer = await openIdentity(file, pass);
  t.after(() => signer.destroy());
  assert.deepEqual(signer.publicKey, publicInfo.publicKey);
  assert.equal(signer.feePayer, publicInfo.feePayer);
  assert.equal(Object.isFrozen(signer), true);
  assert.deepEqual(Object.keys(signer).sort(), [
    "destroy",
    "feePayer",
    "publicKey",
    "signApproval",
    "signFee",
  ]);
  const base = { ...publicInfo, programId: pilotProgram };
  const register = registrationMessage({ ...base, recentBlockhash });
  const fund = buildFundingMessage({
    ...base,
    recentBlockhash,
    amountIn: "500000",
  });
  const check = (message) => {
    const sig = signer.signFee(message);
    assert.equal(sig.length, 64);
    assert.equal(
      ed25519.verify(sig, message, bs58.decode(publicInfo.feePayer), {
        zip215: false,
      }),
      true,
    );
    // No arbitrary transfer, substituted program, altered data or fee.
    for (const offset of [0, 4, 42, message.length - 1]) {
      const edited = message.slice();
      edited[offset] ^= 1;
      assert.throws(() => signer.signFee(edited));
    }
  };
  // Exposing the public key must never expose or mutate internal key bytes.
  signer.publicKey.fill(0);
  check(register);
  check(fund);
  for (const action of [
    { action: "swap", amountIn: "500000", minimumAmountOut: "27500" },
    { action: "withdraw", mint: usdc, amountOut: "28142" },
    { action: "withdraw", mint: wsol, amountOut: "500000" },
    { action: "exit" },
  ]) {
    const expected = {
      ...base,
      ...action,
      nonce: "1",
      slot: 1000,
      validUntilSlot: 1090,
    };
    const { digest } = actionPlan(expected);
    const approval = signer.signApproval(digest);
    assert.equal(ml_dsa44.verify(approval, digest, publicInfo.publicKey), true);
    check(buildVaultMessage(expected, approval, recentBlockhash).message);
  }
  for (const bad of [
    "text",
    new Uint8Array(31),
    new Uint8Array(33),
    new Uint8Array(4096),
  ]) {
    assert.throws(() => signer.signApproval(bad));
    assert.throws(() => signer.signFee(bad));
  }
  signer.destroy();
  signer.destroy();
  assert.throws(() => signer.signApproval(new Uint8Array(32)), /destroyed/);
  assert.throws(() => signer.signFee(register), /destroyed/);
});

test("fresh keys, exclusive creation, wrong password and tampering fail closed", async (t) => {
  const { file, dir } = await sandbox(t);
  const first = await createIdentity(file, pass);
  const original = await readFile(file);
  await assert.rejects(createIdentity(file, pass), { code: "EEXIST" });
  assert.deepEqual(await readFile(file), original);
  const other = await createIdentity(join(dir, "other.enc"), pass);
  assert.notEqual(first.feePayer, other.feePayer);
  assert.notDeepEqual(first.publicKey, other.publicKey);
  await assert.rejects(openIdentity(file, pass + "!"), /authentication failed/);
  for (const offset of [0, 8, 40, 52, 116]) {
    const damaged = Buffer.from(original);
    damaged[offset] ^= 1;
    await writeFile(file, damaged);
    await assert.rejects(
      openIdentity(file, pass),
      /authentication failed|Invalid vault identity/,
    );
  }
  for (const bytes of [
    original.subarray(0, -1),
    Buffer.concat([original, Buffer.alloc(65536)]),
  ]) {
    await writeFile(file, bytes);
    await assert.rejects(openIdentity(file, pass));
  }
});

test("unsafe paths, permissions and links are rejected before decryption", async (t) => {
  const { root, dir, file } = await sandbox(t);
  await assert.rejects(createIdentity("relative.enc", pass));
  for (const bad of [
    undefined,
    {},
    "too short",
    " ".repeat(64),
    "x".repeat(32),
    pass + "\0",
    "p".repeat(2048),
  ]) {
    await assert.rejects(createIdentity(file, bad), /passphrase/);
  }
  await assert.rejects(stat(dir), { code: "ENOENT" });
  await mkdir(dir, { mode: 0o755 });
  await chmod(dir, 0o755);
  await assert.rejects(createIdentity(file, pass), /owner-only/);
  await chmod(dir, 0o700);
  await createIdentity(file, pass);
  await chmod(file, 0o640);
  await assert.rejects(openIdentity(file, pass), /owner-only/);
  await chmod(file, 0o600);
  await chmod(dir, 0o750);
  await assert.rejects(openIdentity(file, pass), /owner-only/);
  await chmod(dir, 0o700);
  const copy = join(dir, "copy");
  await link(file, copy);
  await assert.rejects(openIdentity(file, pass), /owner-only/);
  await unlink(copy);
  await symlink(file, copy);
  await assert.rejects(openIdentity(copy, pass));
  await assert.rejects(createIdentity(copy, pass));
  const alias = join(root, "alias");
  await symlink(dir, alias);
  await assert.rejects(openIdentity(join(alias, "vault.enc"), pass));
  await assert.rejects(createIdentity(join(alias, "copy.enc"), pass));
  await assert.rejects(createIdentity(join(alias, "nested", "copy.enc"), pass));
  await assert.rejects(stat(join(dir, "nested")), { code: "ENOENT" });
});
