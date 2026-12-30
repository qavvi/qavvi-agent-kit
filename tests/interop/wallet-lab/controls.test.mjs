import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket } from "node:net";
import test from "node:test";
import * as kit from "@solana/kit";
import mixed from "../solana-kit/fixtures/mixed.json" with { type: "json" };
import * as web3 from "@solana/web3.js";
import { verifyWalletCompatibility as check } from "../../../src/capsules/wallet-lab.js";

const fixture = "../../../examples/solana/edgenet-two-signers.bin";
const wire = readFileSync(new URL(fixture, import.meta.url));
const libraries = { kit, web3 };
const expected = {
  schema: "qavvi.wallet-compatibility.v1",
  wireBytes: 7859,
  messageBytes: 391,
  signerSchemes: ["ML-DSA-44", "ML-DSA-44"],
  signaturesVerified: true,
  signerOrderMatched: true,
  transactionIdMatched: true,
  exactBytesMatched: true,
  executionChecked: false,
};

test("real previews agree offline and return only the public report", async (t) => {
  const deny = () => assert.fail("Unexpected network access");
  const fetch = t.mock.method(globalThis, "fetch", deny);
  const connect = t.mock.method(Socket.prototype, "connect", deny);
  const input = Buffer.from(wire);
  const report = await check(input, libraries, {
    expectedTransactionId:
      "04bf4e3b9ea3e01e52b99a37a39eb52e37c445d29e1570ca60fdf5ec9bfade39",
    expectedFeePayer: "3ZC9ikBk91NyCH5aAznoHSCfS15HMun5Lzb2v3XoZWqQ",
  });
  assert.deepEqual(report, expected);
  assert.deepEqual(input, wire);
  assert.equal(fetch.mock.callCount() + connect.mock.callCount(), 0);
});

test("invalid wires and mismatched pins fail before invoking adapters", async () => {
  for (const input of [
    undefined,
    [],
    new Uint8Array(),
    Uint8Array.of(0x81),
    new Uint8Array(8193).fill(0x82),
  ])
    await assert.rejects(check(input, null), /Expected a signed Solana v2/);
  const tampered = Buffer.from(wire);
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(check(tampered, null), /Invalid ML-DSA-44 signature/);
  await assert.rejects(
    check(wire, null, { expectedTransactionId: "0".repeat(64) }),
    /expected transaction ID/,
  );
  await assert.rejects(
    check(wire, null, {
      expectedFeePayer: "6Lxzsw936CNQvhp9JNvGDFRuMQBGrtGzkGLbmq9r3xvp",
    }),
    /expected fee payer/,
  );
  await assert.rejects(
    check(wire, null, { minFreeBytes: 334 }),
    /insufficient-room/,
  );
  await assert.rejects(
    check(wire, null, { unknown: true }),
    /Unknown readiness policy/,
  );
});

test("Kit output drift and adapter errors are rejected without exposing input", async () => {
  const input = Buffer.from(wire);
  const failure = {
    message: "Solana Kit could not reproduce the signed v2 transaction.",
  };
  for (const override of [
    { getTransactionEncoder: () => ({ encode: () => wire.subarray(1) }) },
    {
      getTransactionDecoder: () => ({
        decode(bytes) {
          bytes.fill(0);
          throw Error(wire.toString("base64"));
        },
      }),
    },
  ]) {
    await assert.rejects(
      check(input, { kit: { ...kit, ...override }, web3 }),
      failure,
    );
    assert.deepEqual(input, wire);
  }
});

test("web3.js must independently match ID, order, signatures and exact bytes", async () => {
  const real = await web3.TransactionV2.from(wire);
  for (const [key, value] of [
    ["id", "0".repeat(64)],
    ["signatures", real.signatures.toReversed()],
    ["verifySignatures", async () => false],
    ["serializeMessage", () => wire.subarray(0, 390)],
    ["serialize", () => wire.toReversed()],
  ]) {
    const from = async (bytes) =>
      Object.defineProperty(await web3.TransactionV2.from(bytes), key, {
        value,
      });
    await assert.rejects(
      check(wire, { kit, web3: { TransactionV2: { from } } }),
      {
        message:
          "Solana web3.js could not verify and reproduce the signed v2 transaction.",
      },
      key,
    );
  }
});

function cli(...args) {
  const guard =
    'import { Socket } from "node:net"; globalThis.fetch = Socket.prototype.connect = () => process.exit(3);';
  return spawnSync(
    process.execPath,
    [
      "--permission",
      "--allow-fs-read=*",
      "--import",
      "data:text/javascript," + encodeURIComponent(guard),
      "check.mjs",
      ...args,
    ],
    { cwd: import.meta.dirname, encoding: "utf8", timeout: 10000 },
  );
}

test("CLI reads the fixture offline with writes disabled", () => {
  const { status, stdout, stderr } = cli(fixture);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), expected);
});

test("CLI errors exclude paths, contents and stack traces", () => {
  for (const [args, code, message] of [
    [[], 2, "Usage: node check.mjs <signed-v2.bin> [options]"],
    [
      ["private-missing.bin"],
      2,
      "Expected a local file containing 1 to 8192 bytes.",
    ],
    [["package.json"], 1, "Wallet compatibility check failed in Capsules."],
  ]) {
    const { status, stdout, stderr } = cli(...args);
    assert.equal(status, code);
    assert.equal(stdout, "");
    assert.equal(stderr.trim(), message);
  }
});

const id = "fcc5f0e28d42ac273daa8d4110fa3226a5a746702313a16b23e843ffbeee9f03";
const digest = mixed[0].wireSha256;
const required = ["--require-transaction-id", "--require-evidence-pins"];

function saveWire(t, bytes) {
  const dir = mkdtempSync(join(tmpdir(), "private-lab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "private.bin");
  writeFileSync(path, bytes);
  return path;
}

function rejected(args, code, diagnostic) {
  const { status, stdout, stderr } = cli(...args);
  assert.equal(status, code);
  assert.equal(stdout, "");
  assert.equal(stderr.trim(), diagnostic);
}

test("the reviewed digest distinguishes two signatures over one message", (t) => {
  const [original, resigned, refreshed] = mixed.map(({ wireBase64 }) =>
    saveWire(t, Buffer.from(wireBase64, "base64")),
  );
  const filePin = ["--transaction-sha256", digest];
  const messagePin = ["--expect-id", id];
  const unpinned = JSON.parse(cli(original).stdout);
  const ok = cli(...required, original, ...messagePin, ...filePin);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.deepEqual(JSON.parse(ok.stdout), {
    ...unpinned,
    transactionPinned: true,
    expectedTransactionIdMatched: true,
  });
  assert.deepEqual(JSON.parse(cli(original, ...filePin).stdout), {
    ...unpinned,
    transactionPinned: true,
  });
  assert.deepEqual(JSON.parse(cli(resigned, ...messagePin).stdout), {
    ...unpinned,
    expectedTransactionIdMatched: true,
  });
  rejected(
    [resigned, ...filePin, ...messagePin],
    1,
    "Transaction file digest mismatch.",
  );
  rejected([refreshed, ...messagePin], 1, "Signed transaction ID mismatch.");
});

test("CLI pins cannot substitute for verification or admit ambiguous inputs", (t) => {
  const input = Buffer.from(wire);
  input[input.length - 1] ^= 1;
  const path = saveWire(t, input);
  const sha = createHash("sha256").update(input).digest("hex");
  const pin = ["--transaction-sha256", sha];
  rejected([path, ...pin], 1, "Wallet compatibility check failed in Capsules.");
  symlinkSync(path, path + ".link");
  linkSync(path, path + ".hard");
  for (const file of [path + ".link", path + ".hard", path])
    rejected([file, ...pin], 2, "Expected one regular file with no links.");
  const usage = "Usage: node check.mjs <signed-v2.bin> [options]";
  for (const flags of [
    ["--require-transaction-id", ...pin],
    ["--require-evidence-pins", "--expect-id", id],
    ["--expect-id", id, "--expect-id", id],
    [...pin, ...pin],
    ["--require-evidence-pins", "--require-evidence-pins", ...pin],
    ["--expect-id", id.toUpperCase()],
    ["--transaction-sha256="],
    ["--expect-id", id + "0"],
    ["--expect-id", id, "--private"],
    ["--transaction-sha256", sha.toUpperCase()],
    ["--transaction-sha256"],
  ])
    rejected([fixture, ...flags], 2, usage);
});

test("current wire compatibility is distinct from projected migration size", async (t) => {
  const [payer, first, second, recipient] = await Promise.all(
    Array.from({ length: 4 }, () => web3.Keypair.generate()),
  );
  const tx = new web3.TransactionV2({
    feePayer: payer.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
  });
  for (const signer of [first, second]) {
    tx.add(web3.SystemProgram.transfer({
      fromPubkey: signer.publicKey, toPubkey: recipient.publicKey, lamports: 1,
    }));
  }
  await tx.sign(payer, first, second);
  const signed = tx.serialize();
  const report = await check(signed, libraries);
  assert.deepEqual(report.signerSchemes, ["Ed25519", "Ed25519", "Ed25519"]);
  await assert.rejects(check(signed, libraries, {}), /over-limit/);
  const result = cli(
    saveWire(t, signed),
    ...required,
    "--transaction-sha256",
    createHash("sha256").update(signed).digest("hex"),
    "--expect-id",
    tx.id,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ...report,
    transactionPinned: true,
    expectedTransactionIdMatched: true,
  });
});
