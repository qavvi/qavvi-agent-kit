import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "../src/capsules/review.js";
import { encryptSolanaReview } from "../src/capsules/archive.js";
import { sealArchive } from "../src/capsules/archive-codec.js";
import { paymentRecoveryVersion } from "../src/capsules/payment-recovery.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";

const cli = fileURLToPath(
  new URL("../cli/verify-solana-capsule.mjs", import.meta.url),
);
const hex = () => randomBytes(32).toString("hex");
const address = () => bs58.encode(randomBytes(32));

async function setup(
  t,
  { expired = false, hardware = false, devnet = false, mainnet = false } = {},
) {
  if (expired) {
    const past = Date.now() - 1_000_000;
    t.mock.method(Date, "now", () => past);
  }
  const dir = await mkdtemp(join(tmpdir(), "capsule-private-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = (name, data) =>
    writeFile(join(dir, name), data, { mode: 0o600 });
  const secret = randomBytes(32);
  const policy = {
    genesisHash: mainnet
      ? mainnetGenesis
      : devnet
        ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
        : address(),
    sender: bs58.encode(ed25519.getPublicKey(secret)),
    recipient: bs58.encode(ed25519.getPublicKey(randomBytes(32))),
    maxLamports: mainnet ? "815732649" : "900000000",
  };
  const transfer = {
    sender: policy.sender,
    recipient: policy.recipient,
    lamports: "815732649",
    recentBlockhash: address(),
    format: "v0",
  };
  const message = createTransferMessage(transfer);
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    ...(mainnet ? { walletPolicy: true } : { policy }),
    ...(hardware ? { attest: () => Uint8Array.of(1) } : {}),
  });
  t.after(() => worker.close());
  const workerPin = worker.fingerprint;
  const context = {
    message,
    policy,
    workerPin,
    challenge: hex(),
    ...(hardware ? { verifyHardware: () => true } : {}),
  };
  const disclosure = await reviewSolanaTransaction({
    ...context,
    walletPolicy: mainnet,
    transport: worker,
  });
  const review = await createSolanaReview({ ...context, ...disclosure });
  await save("review.json", JSON.stringify(review));
  await save("public.json", JSON.stringify(review.capsule));
  await save("message.bin", message);
  const wire = (bytes, signed = true) =>
    Buffer.concat([
      Buffer.of(1),
      signed ? ed25519.sign(bytes, secret) : Buffer.alloc(64),
      bytes,
    ]);
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  const check = (...args) => run("review.json", "--pin", workerPin, ...args);
  return {
    policy,
    dir,
    transfer,
    message,
    review,
    workerPin,
    save,
    wire,
    run,
    check,
  };
}

function rejected(result, reason) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

test("the CLI compares raw messages and unsigned or signed wire bytes without granting authority", async (t) => {
  const { check, save, message, wire } = await setup(t);
  await save("unsigned.bin", wire(message, false));
  await save("signed.bin", wire(message));
  for (const [flag, file, signature] of [
    ["--message", "message.bin", "absent"],
    ["--transaction", "unsigned.bin", "unsigned"],
    ["--transaction", "signed.bin", "verified"],
  ]) {
    const result = check(flag, file);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      verified: true,
      reviewVerified: true,
      scope: "private-review",
      matches: true,
      signature,
      changedFields: [],
      expired: false,
      authorizesSigning: false,
    });
  }
});

test("a signed redirection fails with field names only, even with a valid candidate signature", async (t) => {
  const { review, workerPin, transfer, check, save, wire } = await setup(t);
  const changed = { ...transfer, recipient: address(), lamports: "815732650" };
  const bytes = createTransferMessage(changed);
  await save("changed.bin", wire(bytes));
  const result = check("--transaction", "changed.bin");
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.verified, false);
  assert.equal(output.reviewVerified, true);
  assert.equal(output.matches, false);
  assert.equal(output.signature, "verified");
  assert.equal(output.authorizesSigning, false);
  assert.equal(output.changedFields.length, 2);
  assert.ok(output.changedFields.some((field) => /recipient/i.test(field)));
  assert.ok(output.changedFields.some((field) => /amount/i.test(field)));
  for (const sensitive of [
    workerPin,
    review.message,
    review.opening,
    review.challenge,
    ...Object.values(review.policy),
    changed.recipient,
    transfer.recentBlockhash,
    transfer.lamports,
    changed.lamports,
  ])
    assert.equal(result.stdout.includes(sensitive), false);
});

test("an expired review can establish a past match without authorizing signing", async (t) => {
  const { check } = await setup(t, { expired: true });
  const result = check("--message", "message.bin");
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.expired, true);
  assert.equal(output.matches, true);
  assert.equal(output.authorizesSigning, false);
});

test("the CLI separates public evidence from private comparison and rejects ambiguous arguments", async (t) => {
  const { workerPin, run, check } = await setup(t);
  rejected(
    run("public.json", "--pin", workerPin, "--transaction", "unused.bin"),
    /private review/i,
  );
  rejected(check(), /--message or --transaction/);
  rejected(
    check("--message", "message.bin", "--transaction", "other.bin"),
    /Usage/,
  );
  rejected(check("--transaction", "a", "--transaction", "b"), /Usage/);
  rejected(check("--message"), /Usage/);
  rejected(check("--message", "message.bin", "--pin", workerPin), /Usage/);
  rejected(
    run("review.json", "--pin", hex(), "--message", "message.bin"),
    /failed/,
  );
});

test("untrusted input, paths and invalid signatures never reach CLI output", async (t) => {
  const { review, check, save, message, wire } = await setup(t);
  const privateValue = hex();
  const signatureChanged = wire(message);
  signatureChanged[2] ^= 1;
  await save("wrong.bin", signatureChanged);
  await save("too-large.bin", Buffer.alloc(1233));
  rejected(check("--transaction", "wrong.bin"), /failed/);
  rejected(check("--message", "too-large.bin"), /1167/);
  rejected(check("--transaction", "too-large.bin"), /1232/);
  for (const value of [
    undefined,
    JSON.stringify({ ...review, opening: privateValue }),
    privateValue,
  ]) {
    if (value !== undefined) await save("review.json", value);
    const result = check(
      "--message",
      value === undefined ? privateValue : "message.bin",
    );
    rejected(result, /binary Solana|verification failed|Invalid Capsule/);
    assert.equal(result.stderr.includes(privateValue), false);
  }
});

test("a hardware review cannot downgrade to software or pass with a fake quote", async (t) => {
  const { save, check } = await setup(t, { hardware: true });
  await save(
    "measurements.json",
    JSON.stringify(
      Object.fromEntries(
        ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"].map((k) => [
          k,
          "ab".repeat(48),
        ]),
      ),
    ),
  );
  rejected(check("--message", "message.bin"), /verifier is required/);
  rejected(
    check("--tdx", "measurements.json", "--message", "message.bin"),
    /failed/,
  );
});

test("CLI locks without overwriting, compares in memory and refuses ambiguous modes or insecure key files", async (t) => {
  const { dir, save, run, check, workerPin, review } = await setup(t);
  const phrase = hex();
  await save("pw", phrase + "\n");
  const encrypt = (...args) =>
    check("--encrypt-to", "sealed.json", "--passphrase-file", "pw", ...args);
  rejected(encrypt("--message", "message.bin"), /Usage/);
  rejected(encrypt("--devnet-settlement", "x"), /Usage/);
  rejected(
    check("--devnet-settlement", "x", "--message", "message.bin"),
    /Usage/,
  );
  await chmod(join(dir, "pw"), 0o644);
  rejected(encrypt(), /0600/);
  await chmod(join(dir, "pw"), 0o700);
  rejected(encrypt(), /0600/);
  await chmod(join(dir, "pw"), 0o600);
  await symlink("pw", join(dir, "link"));
  rejected(
    check("--encrypt-to", "sealed.json", "--passphrase-file", "link"),
    /0600/,
  );
  const result = encrypt();
  assert.equal(result.status, 0, result.stderr);
  const stored = await readFile(join(dir, "sealed.json"), "utf8");
  assert.equal((await stat(join(dir, "sealed.json"))).mode & 0o077, 0);
  for (const secret of [phrase, workerPin, review.message])
    assert.ok(!(stored + result.stdout).includes(secret));
  rejected(encrypt(), /new, writable/);
  assert.equal(await readFile(join(dir, "sealed.json"), "utf8"), stored);
  const compare = (...args) =>
    run("sealed.json", "--pin", workerPin, "--message", "message.bin", ...args);
  rejected(compare(), /passphrase-file/);
  assert.equal(
    JSON.parse(compare("--passphrase-file", "pw").stdout).matches,
    true,
  );
  await save("pw", hex());
  rejected(compare("--passphrase-file", "pw"), /Cannot open/);
  rejected(
    check("--message", "message.bin", "--passphrase-file", "pw"),
    /only for/,
  );
});

test("explicit devnet lookup authenticates first, redacts output and separates unfinalized records", async (t) => {
  const { dir, message, wire, save, workerPin, policy } = await setup(t, {
    devnet: true,
  });
  const signed = wire(message);
  const id = bs58.encode(signed.subarray(1, 65));
  const record = {
    slot: 44,
    version: 0,
    transaction: [signed.toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 5000,
      preBalances: [1000000000, 0, 1],
      postBalances: [184262351, 815732649, 1],
      preTokenBalances: [],
      postTokenBalances: [],
    },
  };
  const lookup = async (value, signature = id) => {
    await save(
      "rpc.mjs",
      `globalThis.fetch = async (url, options)=>{
   const {id,method,params}=JSON.parse(options.body);
   if(url!=="https://api.devnet.solana.com" || !["getGenesisHash","getTransaction"].includes(method)) process.exit(91);
   if(method==="getTransaction" && params[0]!==${JSON.stringify(id)}) process.exit(92);
   return Response.json({jsonrpc:"2.0", id, result:method==="getGenesisHash"?${JSON.stringify(policy.genesisHash)}:${JSON.stringify(value)}});
  }`,
    );
    return spawnSync(
      process.execPath,
      [
        "--import",
        "./rpc.mjs",
        cli,
        "review.json",
        "--pin",
        workerPin,
        "--devnet-settlement",
        signature,
      ],
      { cwd: dir, encoding: "utf8" },
    );
  };
  const pass = await lookup(record);
  assert.equal(pass.status, 0, pass.stderr);
  assert.deepEqual(JSON.parse(pass.stdout), {
    verified: true,
    scope: "devnet-settlement",
    kind: "sol-transfer",
    slot: 44,
    feeLamports: 5000,
    hardwareVerified: false,
    authorizesSigning: false,
  });
  const pending = await lookup(null);
  assert.equal(pending.status, 2);
  assert.match(pending.stderr, /QAVVI_NOT_FINALIZED/);
  rejected(
    await lookup(record, bs58.encode(randomBytes(64))),
    /settlement verification failed/,
  );
  record.meta.postBalances[1]--;
  rejected(await lookup(record), /settlement verification failed/);
});

test("Wallet payment lookup requires an encrypted archive, fixed trust and finalized mainnet bytes", async (t) => {
  const { dir, run, save, review, message, workerPin, wire } = await setup(t, {
    mainnet: true,
    hardware: true,
  });
  const signed = wire(message);
  const signature = bs58.encode(signed.subarray(1, 65));
  const passphrase = hex();
  const archive = await encryptSolanaReview({
    review,
    workerPin,
    verifyHardware: () => true,
    passphrase,
  });
  await save("locked.json", JSON.stringify(archive));
  await save("pw", passphrase);
  const args = ["--mainnet-payment", signature, "--passphrase-file", "pw"];
  rejected(run("review.json", ...args), /only for/);
  rejected(run("locked.json", "--mainnet-payment", signature), /Usage/);
  rejected(run("locked.json", ...args, "--pin", workerPin), /Usage/);
  rejected(run("locked.json", ...args, "--tdx", "measurements"), /Usage/);
  rejected(
    run("locked.json", ...args, "--devnet-settlement", signature),
    /Usage/,
  );
  // The real SDK rejects our local worker even though the archive is valid.
  rejected(run("locked.json", ...args), /Cannot open/);

  const record = {
    slot: 919,
    version: 0,
    transaction: [signed.toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 5000,
      preBalances: [1000000000, 0, 1],
      postBalances: [184262351, 815732649, 1],
    },
  };
  // Supply local TDX evidence and an in-memory RPC only in this test process.
  const trustURL =
    "data:text/javascript," +
    encodeURIComponent(
      `export function paymentTrust() { return { workerPin: "${workerPin}", verifyHardware: () => true } }`,
    );
  // Use the raw codec to model an untrusted file author. The verifier must
  // re-check all signatures and hardware, even on successful decryption.
  const recovery = await sealArchive(
    paymentRecoveryVersion,
    { review, signature },
    passphrase,
    async () => {},
  );
  await save("payment.json", JSON.stringify(recovery));
  const recoverArgs = [
    "--recover-payment",
    "payment.json",
    "--passphrase-file",
    "pw",
  ];
  rejected(run(...recoverArgs), /settlement verification failed/);
  rejected(run(...recoverArgs, "--pin", workerPin), /Usage/);
  rejected(
    run("--recover-payment", "locked.json", "--passphrase-file", "pw"),
    /recovery file/,
  );
  rejected(run("--recover-payment", "payment.json"), /Usage/);
  async function lookup(value, sig = signature, recover = false) {
    await save(
      "test-rpc.mjs",
      `
      import { registerHooks } from 'node:module';
      registerHooks({resolve(name, context, next) {
        if (name === "../src/capsules/payment-trust.js" || name === "./payment-trust.js")
          return { shortCircuit: true, url: ${JSON.stringify(trustURL)} };
        return next(name, context);
      }});
      globalThis.fetch = async (url, options) => {
        const { id, method, params } = JSON.parse(options.body);
        if (url !== "https://api.mainnet.solana.com" ||
            !["getGenesisHash", "getTransaction"].includes(method) ||
            "${sig}" !== "${signature}") process.exit(91);
        if (method === "getTransaction" &&
           (params[0] !== "${signature}" || params[1].commitment !== "finalized"))
          process.exit(92);
        return Response.json({ jsonrpc: "2.0", id,
          result: method === "getGenesisHash" ? "${mainnetGenesis}" : ${JSON.stringify(value)} });
      };
    `,
    );
    return spawnSync(
      process.execPath,
      [
        "--import",
        "./test-rpc.mjs",
        cli,
        ...(recover
          ? recoverArgs
          : [
              "locked.json",
              "--mainnet-payment",
              sig,
              "--passphrase-file",
              "pw",
            ]),
      ],
      { cwd: dir, encoding: "utf8" },
    );
  }
  const pass = await lookup(record);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(pass.stderr, "");
  assert.deepEqual(JSON.parse(pass.stdout), {
    verified: true,
    scope: "mainnet-payment",
    kind: "sol-transfer",
    slot: 919,
    feeLamports: 5000,
    hardwareVerified: true,
    authorizesSigning: false,
  });
  const recovered = await lookup(record, signature, true);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.stdout, pass.stdout);
  assert.equal(recovered.stderr, "");
  assert.equal((await lookup(null, signature, true)).status, 2);
  const pending = await lookup(null);
  assert.equal(pending.status, 2);
  assert.match(pending.stderr, /QAVVI_NOT_FINALIZED/);
  rejected(
    await lookup(record, bs58.encode(randomBytes(64))),
    /settlement verification failed/,
  );
  record.meta.postBalances[1]--;
  rejected(await lookup(record), /settlement verification failed/);
  await save("pw", hex());
  rejected(await lookup(record), /Cannot open/);
});
