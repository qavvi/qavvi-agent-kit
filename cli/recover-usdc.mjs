#!/usr/bin/env node
// Read-only diagnostics. No wallet, signing, submission, claims or retries.
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import bs58 from "bs58";
import { verifyTransferBinding } from "../shared/sealed.js";
import { openArchive } from "../src/capsules/archive-codec.js";
import { compareSolanaMessage } from "../src/capsules/compare.js";
import { paymentTrust } from "../src/capsules/payment-trust.js";
import {
  usdcPaymentRecoveryVersion,
  verifyUsdcPaymentRecovery,
} from "../src/capsules/usdc-recovery.js";
import { usdcTerms } from "../src/capsules/usdc-terms.js";
import { fields } from "../src/capsules/wire.js";

const help = `Usage: qavvi-recover-usdc <archive.json> --passphrase-file <file> [--verify --order <terms.json>]
Default: inspect the encrypted archive and wallet signature offline.
Hardware, merchant order and settlement remain unchecked.
--verify opts into fetching public Intel collateral via Qavvi and sending
the public transaction ID to Solana mainnet RPC for a finalized record.
Use independent server terms: expectedMessage (base64), expectedChallenge,
sender, recipient, amount (raw units), maxFeeLamports. All are strings.
Use private 0400 or 0600 passphrase and order files. Never put secrets in arguments.
No signing, submission or credit. Exit 2 means finalization is unknown.`;

function check(ok) {
  if (!ok) throw Error();
}

// Pin the inode and actual byte count across a bounded read. A FIFO, device
// or symlink replacement must not turn a passphrase read into another input.
function read(path, limit, secret = true) {
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
  check(
    O_NOFOLLOW &&
      O_NONBLOCK &&
      process.getuid &&
      path &&
      !path.startsWith("-") &&
      !path.endsWith("/"),
  );
  let file = resolve(path);
  if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
    file = "/private" + file;
  const dir = dirname(file);
  const options = { bigint: true };
  check(realpathSync.native(dir) === dir);
  const before = lstatSync(file, options);
  const mode = Number(before.mode & 0o7777n);
  check(
    before.isFile() &&
      before.nlink === 1n &&
      before.size > 0n &&
      before.size <= BigInt(limit),
  );
  check(
    secret
      ? before.uid === BigInt(process.getuid()) && (mode === 0o400 || mode === 0o600)
      : !(mode & 0o022),
  );
  function unchanged(stat) {
    for (const key of ["dev", "ino", "size", "ctimeNs", "mtimeNs"])
      check(stat[key] === before[key]);
  }
  const size = Number(before.size);
  const bytes = Buffer.alloc(size + 1);
  const fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    unchanged(fstatSync(fd, options));
    let n = 0;
    while (n <= size) {
      const got = readSync(fd, bytes, n, bytes.length - n);
      if (!got) break;
      n += got;
    }
    check(n === size);
    unchanged(fstatSync(fd, options));
    check(realpathSync.native(dir) === dir);
    unchanged(lstatSync(file, options));
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, n),
    );
    check(!value.startsWith("\ufeff"));
    return value;
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}

// Both file formats are flat objects of unescaped ASCII strings.
// Round-tripping after validating that grammar rejects duplicate names,
// including escaped aliases, while permitting ordinary pretty-printed JSON.
function flat(text, names) {
  const value = JSON.parse(text);
  const saved = fields(value, names);
  for (const v of Object.values(saved))
    check(typeof v === "string" && /^[a-zA-Z0-9+/=_-]+$/.test(v));
  check(JSON.stringify(value) === text.replace(/[ \r\n\t]/g, ""));
  return saved;
}

function message(value) {
  check(typeof value === "string" && value.length === 288);
  const bytes = Buffer.from(value, "base64");
  check(bytes.length === 216 && bytes.toString("base64") === value);
  return bytes;
}

async function inspect(archive, passphrase) {
  const { review, signature } = fields(
    await openArchive(usdcPaymentRecoveryVersion, archive, passphrase),
    ["review", "signature"],
  );
  const saved = fields(review, [
    "version",
    "capsule",
    "opening",
    "challenge",
    "message",
    "policy",
  ]);
  check(
    saved.version === "qavvi-private-solana-review-v1" &&
      typeof saved.opening === "string" &&
      /^[a-f0-9]{64}$/.test(saved.opening),
  );
  const { sender, recipient, maxAmount } = saved.policy;
  const { message: bytes, policy } = usdcTerms(
    message(saved.message),
    saved.challenge,
    sender,
    recipient,
    maxAmount,
  );
  const terms = fields(saved.policy, Object.keys(policy));
  for (const key of Object.keys(policy)) check(policy[key] === terms[key]);

  check(
    typeof signature === "string" && signature.length >= 64 && signature.length <= 88,
  );
  const sig = bs58.decode(signature);
  check(sig.length === 64 && bs58.encode(sig) === signature);
  const checked = compareSolanaMessage({
    message: bytes,
    policy,
    candidate: Uint8Array.of(1, ...sig, ...bytes),
    format: "transaction",
  });
  check(checked.matches && checked.signature === "verified");

  // Reject malformed or unsigned receipt envelopes locally. Only the full
  // SDK verifier binds this transfer to the hardware quote and trusted order.
  const { version, evidence, binding, attestation } = fields(saved.capsule, [
    "version",
    "evidence",
    "binding",
    "attestation",
  ]);
  check(
    version === "qavvi-solana-capsule-v2" &&
      ["qavvi/solana-tdx-wallet-v1", "qavvi/solana-tdx-v2"].includes(
        evidence.manifest.model,
      ),
  );
  const { nonce, quote } = fields(attestation, ["nonce", "quote"]);
  check(typeof nonce === "string" && /^[a-f0-9]{64}$/.test(nonce));
  check(
    typeof quote === "string" &&
      quote.length > 0 &&
      quote.length <= 21848 &&
      Buffer.from(quote, "base64").length <= 16384 &&
      Buffer.from(quote, "base64").toString("base64") === quote,
  );
  check(await verifyTransferBinding(evidence, binding, paymentTrust().workerPin));
  return {
    mode: "inspect",
    walletSignatureVerified: true,
    hardware: "unchecked",
    order: "unchecked",
    settlement: "unchecked",
    authorizesCredit: false,
  };
}

async function run(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(help);
  const [path, flag, keyFile, verify, orderFlag, orderPath] = args;
  check(
    flag === "--passphrase-file" &&
      (args.length === 3 ||
        (args.length === 6 && verify === "--verify" && orderFlag === "--order")),
  );
  const archive = flat(read(path, 96 * 1024, false), [
    "version",
    "salt",
    "iv",
    "ciphertext",
  ]);
  const passphrase = read(keyFile, 4096).replace(/\r?\n$/, "");
  if (!verify) return console.log(JSON.stringify(await inspect(archive, passphrase)));

  const order = flat(read(orderPath, 4096), [
    "expectedMessage",
    "expectedChallenge",
    "sender",
    "recipient",
    "amount",
    "maxFeeLamports",
  ]);
  const expectedMessage = message(order.expectedMessage);
  let result;
  try {
    result = await verifyUsdcPaymentRecovery({
      archive,
      passphrase,
      ...order,
      expectedMessage,
    });
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        Object.hasOwn(error, "code") &&
        error.code === "QAVVI_NOT_FINALIZED"
      )
    )
      throw error;
    process.exitCode = 2;
    console.error("USDC finalization unknown. Check status before taking action.");
    return;
  }
  check(
    result.verified === true &&
      result.hardwareVerified === true &&
      result.kind === "spl-transfer",
  );
  console.log(
    JSON.stringify({
      mode: "verify",
      walletSignatureVerified: true,
      hardware: "verified",
      order: "matched",
      settlement: "rpc-finalized",
      authorizesCredit: false,
    }),
  );
}

run(process.argv.slice(2)).catch(() => {
  console.error("USDC recovery check failed. No payment sent or credited.");
  process.exitCode = 1;
});
