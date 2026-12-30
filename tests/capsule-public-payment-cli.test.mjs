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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import bs58 from "bs58";

const signature = bs58.encode(Buffer.alloc(64, 12));
const otherSignature = bs58.encode(Buffer.alloc(64, 17));
const recordLimit = 5 * 1024 * 1024;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const record = {
  version: "qavvi-public-payment-record-v1",
  transaction: { slot: 123, transaction: "raw-evidence" },
};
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
  import {createHash} from "node:crypto";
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
  export async function capturePublicPaymentRecord({ signature }) {
    if (process.env.TEST_NO_CAPTURE) process.exit(84);
    check(signature);
    if (process.env.TEST_RACE) writeFileSync(process.argv[4], "other writer");
    if (process.env.TEST_OVERSIZE) return {transaction:"é".repeat(${recordLimit / 2})};
    return ${JSON.stringify(record)};
  }
  function digest(bytes) {
    if (!(bytes instanceof Uint8Array)) throw Error("sensitive-failure");
    return createHash("sha256").update(bytes).digest("hex");
  }
  export function replayPublicPaymentRecord(input) {
    check(input.expectedSignature);
    const recordSha256 = digest(input.record);
    const digestChecked = Object.hasOwn(input, "expectedSha256");
    if (digestChecked && input.expectedSha256 !== recordSha256)
      throw Error("sensitive-failure");
    return {recordSha256, digestChecked};
  }
  export function comparePublicPaymentRecords({ expectedSignature, record, reference }) {
    check(expectedSignature);
    const slot = bytes => JSON.parse(Buffer.from(bytes)).transaction.slot;
    return {
      record:{recordSha256:digest(record)},
      reference:{recordSha256:digest(reference)},
      matches:slot(record) === slot(reference),
    };
  }
`);
const offline = uri(`
  import {registerHooks} from "node:module";
  import {writeFileSync} from "node:fs";
  globalThis.fetch = () => process.exit(81);
  registerHooks({
    resolve(id, context, next) {
      if (id.endsWith("/readiness-vm.mjs")) {
        if (process.env.TEST_NO_VM) process.exit(85);
        if (process.env.TEST_REPLACE_RECORD) {
          writeFileSync(process.argv[4], "replaced");
          if (process.argv[2] === "compare") writeFileSync(process.argv[5], "replaced");
        }
      }
      if (id === "litesvm" && process.env.TEST_MISSING_VM)
        throw Error("sensitive-failure");
      if (!process.env.TEST_REAL_SDK && id.endsWith("/public-payment.js")) {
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
  const mismatch = status === "mismatch";
  assert.equal(result.status, mismatch ? 1 : status, result.stderr);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /sensitive-failure|raw-evidence|private-path|passphrase-value|Error:|\n +at /,
  );
  if (status && !mismatch) {
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^[^\n]+\n$/);
    return result.stderr;
  }
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

const order = [
  "--expect-sender", "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
  "--expect-recipient", "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
  "--expect-lamports", "47729801",
];

function withOrder(report) {
  const expected = { ...report, solTransferMatched: true };
  if (report.record) {
    expected.record = { ...report.record, solTransferMatched: true };
    expected.reference = { ...report.reference, solTransferMatched: true };
  }
  return expected;
}

test("invoice slot flags require a complete order followed by one canonical interval", () => {
  const env = { TEST_NO_SDK: "1" };
  const replay = ["replay", signature, "file"];
  const bounds = ["--first-slot", "1", "--last-slot", "9007199254740991"];
  const approved = [...replay, ...order];
  for (const args of [
    [...replay, ...bounds],
    [...replay, ...bounds, ...order],
    ["inspect", signature, ...order, ...bounds],
    [...approved, ...bounds.slice(0, 2)],
    [...approved, ...bounds.slice(2)],
    [...approved, ...bounds, ...bounds],
    [...approved, ...bounds.with(2, "--first-slot")],
    [...approved, ...bounds.with(1, "3").with(3, "2")],
    ...["0", "01", "-1", "1.5", "+1", " 1", "1e3", "1\n", "9007199254740992"]
      .map((value) => [...approved, ...bounds.with(3, value)]),
  ]) run(args, 2, env);
  assert.match(run(["--help"], 0, env).window, /--first-slot N --last-slot N/);
});

test("invoice slot flags select the transfer instead of the later read in replay and compare", () => {
  const source = "examples/solana/public-payment/";
  const saved = JSON.parse(readFileSync(source + "audit.json"));
  const file = source + "record.json";
  const reference = source + "reference.json";
  const pin = ["--sha256", sha256(readFileSync(file))];
  const bounds = ["--first-slot", "485853042", "--last-slot", "485853042"];
  const env = { TEST_REAL_SDK: "1" };
  for (const args of [
    ["replay", saved.signature, file, ...pin, ...order],
    ["compare", saved.signature, file, reference, ...pin,
      "--reference-sha256", sha256(readFileSync(reference)), ...order],
  ]) {
    const report = run([...args, ...bounds], 0, env);
    assert.equal(report.reportedSlotInWindow, true);
    assert.equal(report.solTransferMatched, true);
    assert.equal(report.authorizesCredit, false);
    assert.match(run([...args, ...bounds.with(1, "485853043").with(3, "490000000")], 1, env),
      /^Could not (replay|compare)/);
  }
});

test("only offline commands accept one complete SOL order as the final group", () => {
  const env = { TEST_NO_SDK: "1" };
  const replay = ["replay", signature, "file"];
  const compare = ["compare", signature, "file", "reference"];
  const pin = ["--sha256", "a".repeat(64)];
  for (const args of [
    ["inspect", signature, ...order],
    ...["capture", "audit", "verify"].map((command) => [command, signature, "file", ...order]),
    ["bundle", signature, "record", "audit", "output", ...order],
    [...replay, ...order.slice(0, 4)],
    [...replay, ...order.slice(2)],
    [...replay, ...order, ...pin],
    [...replay, ...order, ...order],
    [...replay, ...order.with(2, "--expect-sender")],
    [...replay, ...order.with(5, "--bogus")],
    [...compare, ...pin, ...order],
    [...compare, ...order, "extra"],
    ["verify-bundle", signature, "file", ...order],
    ["verify-bundle", signature, "file", ...pin, "--reference-sha256", pin[1], ...order],
  ])
    run(args, 2, env);
  assert.match(run(["--help"], 0, env).order, /--expect-sender ADDRESS --expect-recipient ADDRESS --expect-lamports DECIMAL/);
});

test("replay and compare require an explicit order match, even for agreeing archives", (t) => {
  const source = "examples/solana/public-payment/";
  const saved = JSON.parse(readFileSync(source + "audit.json"));
  const file = source + "record.json";
  const reference = source + "reference.json";
  const pin = ["--sha256", sha256(readFileSync(file))];
  const pair = [...pin, "--reference-sha256", sha256(readFileSync(reference))];
  const replay = ["replay", saved.signature, file];
  const compare = ["compare", saved.signature, file, reference];
  const env = { TEST_REAL_SDK: "1" };
  for (const args of [replay, [...replay, ...pin], compare, [...compare, ...pair]]) {
    const previous = run(args, 0, env);
    assert.equal(Object.hasOwn(previous, "solTransferMatched"), false);
    assert.deepEqual(run([...args, ...order], 0, env), withOrder(previous));
    assert.match(run([...args, ...order.with(5, "47729800")], 1, env), /^Could not (compare|replay)/);
  }
  for (const changed of [order.with(1, order[3]).with(3, order[1]), order.with(5, "047729801")])
    assert.equal(run([...compare, ...pair, ...changed], 1, env).trim(), "Could not compare the public payment records.");
  // An older verifier that ignores the option must not produce a successful report.
  const mock = scratch(t);
  writeFileSync(mock, JSON.stringify(record));
  assert.match(run(["replay", signature, mock, ...order], 1), /^Could not replay/);
  assert.match(run(["compare", signature, mock, mock, ...order], 1), /^Could not compare/);
});

test("public payment help and invalid arguments never load the SDK", () => {
  const env = { TEST_NO_SDK: "1" };
  const help = run(["--help"], 0, env);
  assert.match(help.audit, /cannot establish a review before signing/);
  assert.match(help.inspect, /RPC supplies finality/);
  assert.match(help.capture, /SHA-256/);
  assert.match(help.replay, /offline/);
  assert.match(help.compare, /does not prove consensus/);
  for (const args of [
    [],
    ["send", signature, "file"],
    ["inspect", "invalid"],
    ["inspect", signature, "file"],
    ["audit", signature],
    ["verify", signature, "-"],
    ["audit", signature, "https://example.invalid"],
    ["verify", signature, "file", "--passphrase", "passphrase-value"],
    ["capture", signature],
    ["capture", signature, "https://example.invalid"],
    ["replay", signature, "file", "--sha256"],
    ["replay", signature, "file", "--sha256", "A".repeat(64)],
    ["replay", signature, "file", "--sha256", "a".repeat(63)],
    ["replay", signature, "file", "--hash", "a".repeat(64)],
    ["compare", signature, "file"],
    ["compare", signature, "file", "https://example.invalid"],
    ["compare", signature, "file", "reference", "--sha256", "a".repeat(64)],
    ["compare", signature, "file", "reference", "--reference-sha256", "b".repeat(64)],
    ["compare", signature, "file", "reference", "--sha256", "a".repeat(64), "--sha256", "b".repeat(64)],
    ["compare", signature, "file", "reference", "--sha256", "a".repeat(64), "--reference-sha256", "B".repeat(64)],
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
    sha256: sha256(bytes),
  });
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.deepEqual(run(["verify", signature, file]), {
    slot: 123,
    hardwareVerified: true,
  });
  run(["verify", otherSignature, file], 1);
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

test("capture restricts file permissions and replay checks the digest of the exact bytes", (t) => {
  const file = scratch(t);
  const saved = run(["capture", signature, file]);
  const bytes = readFileSync(file);
  assert.deepEqual(JSON.parse(bytes), record);
  assert.deepEqual(saved, { saved: true, sha256: sha256(bytes) });
  assert.equal(statSync(file).mode & 0o077, 0);

  const replay = ["replay", signature, file];
  const pinned = [...replay, "--sha256", saved.sha256];
  assert.deepEqual(run(pinned), {
    recordSha256: saved.sha256,
    digestChecked: true,
  });
  const pretty = JSON.stringify(record, null, 2) + "\n";
  writeFileSync(file, pretty);
  assert.deepEqual(run(replay), {
    recordSha256: sha256(pretty),
    digestChecked: false,
  });
  assert.match(run(pinned, 1), /Could not replay/);
  assert.match(run(["replay", otherSignature, file], 1), /Could not replay/);
  assert.equal(readFileSync(file, "utf8"), pretty);
});

test("capture rejects oversize records and never overwrites an existing or racing file", (t) => {
  const file = scratch(t);
  const capture = ["capture", signature, file];
  assert.match(run(["capture", otherSignature, file], 1), /Could not capture/);
  assert.match(run(capture, 1, { TEST_OVERSIZE: "1" }), /Could not capture/);
  assert.deepEqual(readdirSync(dirname(file)), []);
  assert.match(run(capture, 1, { TEST_RACE: "1" }), /Could not save/);
  assert.match(run(capture, 1, { TEST_NO_CAPTURE: "1" }), /Choose a new file/);
  assert.equal(readFileSync(file, "utf8"), "other writer");
  assert.deepEqual(readdirSync(dirname(file)), ["private-path.json"]);
});

test("compare passes both files in order and reports a mismatch on stdout with exit 1", (t) => {
  const file = scratch(t);
  const reference = file + ".reference";
  const compare = ["compare", signature, file, reference];
  const text = JSON.stringify(record);
  const pretty = JSON.stringify(record, null, 2);
  writeFileSync(file, text);
  writeFileSync(reference, pretty);
  assert.deepEqual(run(compare), {
    record: { recordSha256: sha256(text) },
    reference: { recordSha256: sha256(pretty) },
    matches: true,
  });
  const different = JSON.stringify({
    ...record,
    transaction: { ...record.transaction, slot: 124 },
  });
  writeFileSync(reference, different);
  assert.deepEqual(run(compare, "mismatch"), {
    record: { recordSha256: sha256(text) },
    reference: { recordSha256: sha256(different) },
    matches: false,
  });
  assert.match(
    run(["compare", otherSignature, file, reference], 1),
    /Could not compare/,
  );
});

test("replay and compare require nonempty regular files of at most 5 MiB each", (t) => {
  const file = scratch(t);
  const reference = file + ".reference";
  const link = file + ".link";
  const text = JSON.stringify(record).padEnd(recordLimit);
  writeFileSync(file, text);
  writeFileSync(reference, text);
  symlinkSync(file, link);
  assert.equal(run(["replay", signature, file]).recordSha256, sha256(text));
  assert.equal(run(["compare", signature, file, reference]).matches, true);
  run(["capture", signature, link], 1, { TEST_NO_CAPTURE: "1" });

  const reject = (path) => {
    const limit = /Could not read .*5 MiB/;
    assert.match(run(["replay", signature, path], 1), limit);
    assert.match(run(["compare", signature, file, path], 1), limit);
  };
  reject(link);
  reject(dirname(file));
  writeFileSync(reference, "");
  reject(reference);
  writeFileSync(reference, text + " ");
  reject(reference);
});

test("compare checks both archived file digests in order and keeps mismatch diagnostics distinct", (t) => {
  const file = scratch(t);
  const reference = file + ".reference";
  const source = "examples/solana/public-payment/";
  const saved = JSON.parse(readFileSync(source + "audit.json"));
  const first = readFileSync(source + "record.json");
  const second = readFileSync(source + "reference.json");
  writeFileSync(file, first);
  writeFileSync(reference, second);
  const args = ["compare", saved.signature, file, reference, "--sha256", sha256(first), "--reference-sha256"];
  const compare = (digest, status) => {
    const child = spawnSync(process.execPath, ["cli/public-payment.mjs", ...args, digest], {
      encoding: "utf8", timeout: 15000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, status, child.stderr);
    return child;
  };
  const result = JSON.parse(compare(sha256(second), 0).stdout);
  assert.equal(result.matches, true);
  assert.equal(result.record.digestChecked, true);
  assert.equal(result.reference.digestChecked, true);
  const changed = second.toString().replaceAll("485853042", "485853043");
  writeFileSync(reference, changed);
  const stale = compare(sha256(second), 1);
  assert.equal(stale.stdout, "");
  assert.equal(stale.stderr.trim(), "Could not compare the public payment records.");
  const conflict = JSON.parse(compare(sha256(changed), 1).stdout);
  assert.equal(conflict.matches, false);
  assert.deepEqual(conflict.differences, ["slot"]);
  const env = { TEST_REAL_SDK: "1" };
  assert.equal(run([...args, sha256(second), ...order], 1, env), stale.stderr);
  assert.deepEqual(run([...args, sha256(changed), ...order], "mismatch", env), withOrder(conflict));
});

const publicDir = "examples/solana/public-payment/";
const publicSignature = JSON.parse(readFileSync(publicDir + "audit.json")).signature;
const archivePins = [
  ["record.json", "ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c"],
  ["reference.json", "92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b"],
];

test("payment VM requires one digest before --vm and optional order flags after it", () => {
  const env = { TEST_NO_SDK: "1" };
  const args = ["replay", publicSignature, "file"];
  const pin = ["--sha256", archivePins[0][1]];
  assert.match(run(["--help"], 0, env).replay, /--vm/);
  for (const invalid of [
    [...args, "--vm"],
    [...args, "--vm", ...pin],
    [...args, ...pin, "--vm", "--vm"],
    [...args, ...pin, ...order, "--vm"],
    ["verify-bundle", publicSignature, "file", ...pin, "--vm"],
  ]) run(invalid, 2, env);
});

test("payment VM is loaded only after record, signature, digest and order checks", () => {
  const env = { TEST_REAL_SDK: "1", TEST_NO_VM: "1" };
  const [name, digest] = archivePins[0];
  const pinned = ["replay", publicSignature, publicDir + name, "--sha256", digest];
  assert.equal(Object.hasOwn(run(pinned, 0, env), "vm"), false);
  for (const args of [
    [...pinned.with(4, "0".repeat(64)), "--vm"],
    [...pinned.with(1, otherSignature), "--vm"],
    [...pinned, "--vm", ...order.with(5, "47729802")],
  ]) assert.match(run(args, 1, env), /^Could not replay the public payment record/);
  assert.match(run([...pinned, "--vm"], 1, {
    TEST_REAL_SDK: "1", TEST_MISSING_VM: "1",
  }), /LiteSVM/);
});

const loadOptional = createRequire(import.meta.url);
let skipVm = false;
try {
  loadOptional.resolve("litesvm");
  loadOptional.resolve("@solana/kit");
} catch {
  skipVm = "Install litesvm@1.6.4 and @solana/kit@8.7.0 for CLI VM tests.";
}

test("payment VM replays the exact signed snapshot without upgrading trust", { skip: skipVm }, (t) => {
  const env = { TEST_REAL_SDK: "1" };
  for (const [name, digest] of archivePins) {
    const file = scratch(t);
    writeFileSync(file, readFileSync(publicDir + name));
    const args = ["replay", publicSignature, file, "--sha256", digest];
    const pins = name === "record.json" ? order : [];
    const ordinary = run([...args, ...pins], 0, env);
    const { vm, ...report } = run([...args, "--vm", ...pins], 0, {
      ...env, TEST_REPLACE_RECORD: "1",
    });
    assert.equal(readFileSync(file, "utf8"), "replaced");
    assert.deepEqual(report, ordinary);
    assert.equal(report.digestChecked, true);
    assert.equal(report.finalitySource, "archived-solana-rpc");
    for (const field of ["consensusVerified", "hardwareVerified", "preSigningReviewVerified",
      "authorizesSigning", "authorizesCredit"]) assert.equal(report[field], false);
    assert.equal(vm.method, "original");
    assert.equal(vm.format, "v0");
    assert.equal(vm.transactionId, publicSignature);
    assert.equal(vm.vmSignatureVerification, true);
    assert.equal(vm.originalSignaturesVerified, true);
    assert.equal(vm.vmBlockhashCheck, false);
    assert.equal(vm.balancesMatch, true);
    assert.equal(vm.vmComputeUnitsConsumed, "150");
    assert.equal(vm.feeLamports, String(report.feeLamports));
    assert.deepEqual(vm.preBalances, report.preBalances.map(String));
    assert.deepEqual(vm.postBalances, report.postBalances.map(String));
    assert.equal(Object.hasOwn(report, "transaction"), false);
  }
});

test("payment VM rejects synthetic balances that reconcile arithmetically", { skip: skipVm }, (t) => {
  const env = { TEST_REAL_SDK: "1" };
  const file = scratch(t);
  for (const target of ["payer", "system"]) {
    const synthetic = JSON.parse(readFileSync(publicDir + "record.json"));
    const { preBalances, postBalances, fee } = synthetic.transaction.meta;
    if (target === "payer") {
      postBalances[0] = 1000;
      preBalances[0] = Number(order[5]) + fee + postBalances[0];
    } else {
      preBalances[2] = postBalances[2] = 2;
    }
    const bytes = JSON.stringify(synthetic);
    writeFileSync(file, bytes);
    const args = ["replay", publicSignature, file, "--sha256", sha256(bytes)];
    assert.equal(run([...args, ...order], 0, env).solTransferMatched, true);
    assert.match(run([...args, "--vm", ...order], 1, env), /LiteSVM/);
  }
});

const pair = [
  "compare", publicSignature, publicDir + archivePins[0][0], publicDir + archivePins[1][0],
  "--sha256", archivePins[0][1], "--reference-sha256", archivePins[1][1],
];

test("payment VM comparison requires both file pins before the flag", () => {
  const env = { TEST_NO_SDK: "1" };
  assert.match(run(["--help"], 0, env).compare, /--vm/);
  for (const args of [
    [...pair.slice(0, 4), "--vm"],
    [...pair.slice(0, 6), "--vm"],
    [...pair.slice(0, 4), ...pair.slice(6), "--vm"],
    [...pair.slice(0, 6), "--vm", ...pair.slice(6)],
    [...pair.with(7, "A".repeat(64)), "--vm"],
    [...pair, "--vm", "--vm"],
    [...pair, ...order, "--vm"],
  ]) run(args, 2, env);
});

test("payment VM comparison verifies both records and the order before execution", (t) => {
  const env = { TEST_REAL_SDK: "1", TEST_NO_VM: "1" };
  const file = scratch(t);
  const saved = JSON.parse(readFileSync(pair[3]));
  saved.transaction.meta.fee++;
  saved.transaction.meta.preBalances[0]++;
  const bytes = JSON.stringify(saved);
  writeFileSync(file, bytes);
  for (const args of [
    [...pair.with(5, pair[7]), "--vm"],
    [...pair.with(7, pair[5]), "--vm"],
    [...pair.with(1, otherSignature), "--vm"],
    [...pair.with(3, file).with(7, sha256(bytes)), "--vm"],
    [...pair, "--vm", ...order.with(5, "47729800")],
  ]) assert.match(run(args, 1, env), /^Could not compare the public payment records/);
  assert.match(run([...pair, "--vm"], 1, { TEST_REAL_SDK: "1", TEST_MISSING_VM: "1" }), /LiteSVM/);
});

test("payment VM comparison preserves mismatch diagnostics without loading LiteSVM", (t) => {
  const env = { TEST_REAL_SDK: "1", TEST_NO_VM: "1" };
  const file = scratch(t);
  const saved = JSON.parse(readFileSync(pair[3]));
  saved.transaction.meta.preBalances[0]++;
  saved.transaction.meta.postBalances[0]++;
  const bytes = JSON.stringify(saved);
  writeFileSync(file, bytes);
  const args = pair.with(3, file).with(7, sha256(bytes));
  const previous = run([...args, ...order], "mismatch", env);
  const report = run([...args, "--vm", ...order], "mismatch", env);
  assert.deepEqual(report, previous);
  assert.deepEqual(report.differences, ["preBalances", "postBalances"]);
  assert.equal(Object.hasOwn(report, "vm"), false);
});

test("payment VM respects the invoice window in both replay and comparison", { skip: skipVm }, () => {
  const bounds = ["--first-slot", "485853042", "--last-slot", "485853042"];
  const replay = ["replay", publicSignature, pair[2], "--sha256", pair[5]];
  for (const command of [replay, pair]) {
    const args = [...command, "--vm", ...order];
    const report = run([...args, ...bounds], 0, { TEST_REAL_SDK: "1" });
    assert.equal(report.reportedSlotInWindow, true);
    assert.equal(report.solTransferMatched, true);
    assert.equal(report.vm.balancesMatch, true);
    assert.equal(report.authorizesCredit, false);
    assert.match(run([...args, ...bounds.with(1, "485853043").with(3, "485853044")], 1,
      { TEST_REAL_SDK: "1", TEST_NO_VM: "1" }), /^Could not (replay|compare)/);
  }
});

test("payment VM comparison uses the pinned snapshots and retains both observations", { skip: skipVm }, (t) => {
  const env = { TEST_REAL_SDK: "1" };
  const files = [scratch(t), scratch(t)];
  for (const i of [0, 1]) writeFileSync(files[i], readFileSync(pair[2 + i]));
  const args = pair.with(2, files[0]).with(3, files[1]);
  const previous = run([...args, ...order], 0, env);
  const { vm, ...result } = run([...args, "--vm", ...order], 0, { ...env, TEST_REPLACE_RECORD: "1" });
  for (const file of files) assert.equal(readFileSync(file, "utf8"), "replaced");
  assert.deepEqual(result, previous);
  assert.equal(result.matches, true);
  assert.equal(result.identicalBytes, false);
  assert.equal(result.solTransferMatched, true);
  assert.equal(result.independentSourcesVerified, false);
  assert.equal(result.consensusVerified, false);
  assert.equal(result.authorizesCredit, false);
  assert.equal(result.authorizesSigning, false);
  assert.notEqual(result.record.statusContextSlot, result.reference.statusContextSlot);
  for (const item of [result.record, result.reference]) {
    assert.equal(item.digestChecked, true);
    assert.equal(item.solTransferMatched, true);
    assert.equal(item.signature, vm.transactionId);
    assert.equal(item.hardwareVerified, false);
    assert.deepEqual(item.postBalances.map(String), vm.postBalances);
  }
  const single = run(["replay", publicSignature, pair[2], "--sha256", pair[5], "--vm"], 0, env);
  assert.deepEqual(vm, single.vm);
});

test("payment VM comparison rejects matching synthetic records with an impossible payer balance", { skip: skipVm }, (t) => {
  const env = { TEST_REAL_SDK: "1" };
  const files = [scratch(t), scratch(t)];
  const args = pair.with(2, files[0]).with(3, files[1]);
  for (const i of [0, 1]) {
    const saved = JSON.parse(readFileSync(pair[2 + i]));
    const { preBalances, postBalances, fee } = saved.transaction.meta;
    postBalances[0] = 1000;
    preBalances[0] = Number(order[5]) + fee + postBalances[0];
    const bytes = JSON.stringify(saved);
    writeFileSync(files[i], bytes);
    args[5 + 2 * i] = sha256(bytes);
  }
  assert.equal(run(args, 0, env).matches, true);
  assert.match(run([...args, "--vm"], 1, env), /LiteSVM/);
});
