import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import bs58 from "bs58";

const signature = bs58.encode(Buffer.alloc(64, 12));
const audit = {
  version: "qavvi-public-payment-audit-v1",
  signature,
  slot: 123,
  transactionIndex: 2,
  blockhash: bs58.encode(Buffer.alloc(32, 7)),
  publicSalt: "ab".repeat(32),
  capsule: { value: "raw-evidence" },
};
const uri = (source) => "data:text/javascript," + encodeURIComponent(source);

// Only the CLI boundary is mocked. The child cannot reach a live RPC or
// worker, and the real parser, file handling and command dispatcher all run.
const sdk = uri(`
  import {writeFileSync} from "node:fs";
  const fixture = ${JSON.stringify(audit)};
  function check(signature) {
    if (signature !== fixture.signature) throw Error("sensitive-failure");
  }
  export async function inspectPublicPayment({ signature }) {
    check(signature);
    return {slot:fixture.slot, hardwareVerified:false};
  }
  export async function createPublicPaymentAudit({ signature }) {
    check(signature);
    if (process.env.TEST_NO_AUDIT) process.exit(83);
    if (process.env.TEST_RACE) writeFileSync(process.argv[4], "other writer");
    if (process.env.TEST_OVERSIZE) return {capsule:"x".repeat(65536)};
    return fixture;
  }
  export async function verifyPublicPaymentAudit({ expectedSignature, audit }) {
    check(expectedSignature);
    if (JSON.stringify(audit) !== JSON.stringify(fixture))
      throw Error("sensitive-failure");
    return {slot:audit.slot, hardwareVerified:true};
  }
`);
const offline = uri(`
  import {registerHooks} from "node:module";
  globalThis.fetch = () => process.exit(81);
  registerHooks({
    resolve(id, context, next) {
      if (id.endsWith("/public-payment.js")) {
        if (process.env.TEST_NO_SDK) process.exit(82);
        return {shortCircuit:true, url:${JSON.stringify(sdk)}};
      }
      return next(id,context);
    }
  });
`);

function scratch(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "qavvi-public-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "private-path.json");
}

function run(args, status = 0, env = {}) {
  const result = spawnSync(
    process.execPath,
    ["--import", offline, "cli/public-payment.mjs", ...args],
    { encoding: "utf8", timeout: 15000, env: { ...process.env, ...env } },
  );
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /sensitive-failure|raw-evidence|private-path|passphrase-value|Error:|\n +at /,
  );
  if (status) {
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^[^\n]+\n$/);
    return result.stderr;
  }
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("public payment help and invalid arguments never load the SDK", () => {
  const env = { TEST_NO_SDK: "1" };
  const help = run(["--help"], 0, env);
  assert.match(help.audit, /cannot establish a review before signing/);
  assert.match(help.inspect, /RPC supplies finality/);
  for (const args of [
    [],
    ["send", signature, "file"],
    ["inspect", "invalid"],
    ["inspect", signature, "file"],
    ["audit", signature],
    ["verify", signature, "-"],
    ["audit", signature, "https://example.invalid"],
    ["verify", signature, "file", "--passphrase", "passphrase-value"],
  ])
    run(args, 2, env);
});

test("public audit verifies with a separate signature and never prints raw evidence", (t) => {
  const file = scratch(t);
  assert.deepEqual(run(["inspect", signature]), {
    slot: 123,
    hardwareVerified: false,
  });
  const saved = run(["audit", signature, file]);
  const bytes = readFileSync(file);
  assert.deepEqual(JSON.parse(bytes), audit);
  assert.deepEqual(saved, {
    saved: true,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.deepEqual(run(["verify", signature, file]), {
    slot: 123,
    hardwareVerified: true,
  });
  run(["verify", bs58.encode(Buffer.alloc(64, 17)), file], 1);
  run(["audit", signature, file], 1, { TEST_NO_AUDIT: "1" });
  assert.deepEqual(readFileSync(file), bytes);
  const pretty = JSON.stringify(audit, null, 2);
  writeFileSync(file, pretty.padEnd(65536));
  assert.equal(run(["verify", signature, file]).hardwareVerified, true);
});

test("reject ambiguous encodings, oversized files, directories and links", (t) => {
  const file = scratch(t);
  const check = ["verify", signature, file];
  run(check, 1);
  const text = JSON.stringify(audit);
  for (const input of [
    text.padEnd(65537),
    text.replace('"slot":', '"slot":42,"slot":'),
    text.replace('"value":', '"value":false,"value":'),
    text.replace("123,", "123.0000000000000000001,"),
    "[]",
    Buffer.concat([Buffer.from(text), Buffer.from([0xff])]),
    "{",
  ]) {
    writeFileSync(file, input);
    assert.match(run(check, 1), /Could not read/);
  }
  writeFileSync(file, text);
  run(["verify", signature, dirname(file)], 1);
  const link = file + ".link";
  symlinkSync(file, link);
  run(["verify", signature, link], 1);
  run(["audit", signature, link], 1, { TEST_NO_AUDIT: "1" });
  assert.equal(readFileSync(file, "utf8"), text);
});

test("a concurrent writer wins and an oversized audit leaves no output", (t) => {
  const file = scratch(t);
  const args = ["audit", signature, file];
  run(args, 1, { TEST_OVERSIZE: "1" });
  assert.deepEqual(readdirSync(dirname(file)), []);
  run(args, 1, { TEST_RACE: "1" });
  assert.equal(readFileSync(file, "utf8"), "other writer");
  assert.deepEqual(readdirSync(dirname(file)), ["private-path.json"]);
});
