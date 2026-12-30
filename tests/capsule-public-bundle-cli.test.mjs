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
import { join } from "node:path";
import { test } from "node:test";
import bs58 from "bs58";

const signature = bs58.encode(Buffer.alloc(64, 12));
const other = bs58.encode(Buffer.alloc(64, 17));
const record = '{ "slot": 123 }\n';
const audit = '{"capsule":"raw-evidence"}\r\n';
const recordLimit = 5 * 1024 * 1024;
const auditLimit = 64 * 1024;
const bundleLimit = 8 * 1024 * 1024;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sender = bs58.encode(Buffer.alloc(32, 7));
const recipient = bs58.encode(Buffer.alloc(32, 8));
const order = ["--expect-sender", sender, "--expect-recipient", recipient, "--expect-lamports", "9007199254740993"];
const uri = (source) => "data:text/javascript," + encodeURIComponent(source);

// Exercise the real command parser, bounded file reads and exclusive writer.
// The SDK stand-in checks the byte views the CLI passes across the boundary.
const sdk = uri(`
  import { createHash } from "node:crypto";
  import { writeFileSync } from "node:fs";
  function check(valid) {
    if (process.env.TEST_MODE === "no-call") process.exit(83);
    if (!valid) throw Error("sensitive-failure");
  }
  function digest(bytes) {
    check(bytes instanceof Uint8Array);
    return createHash("sha256").update(bytes).digest("hex");
  }
  export async function createPublicPaymentBundle({ expectedSignature, record, audit }) {
    check(expectedSignature === "${signature}");
    if (process.env.TEST_MODE === "race")
      writeFileSync(process.argv[6], "other writer");
    if (process.env.TEST_MODE === "oversize") return { value: "é".repeat(${bundleLimit / 2}) };
    return {record:digest(record), audit:digest(audit), collateral:"raw-evidence"};
  }
  export async function verifyPublicPaymentBundle(input) {
    const { expectedSignature, expectedSha256, bundle } = input;
    check(expectedSignature === "${signature}" && expectedSha256 === digest(bundle));
    const report = {bundleSha256:expectedSha256};
    if (Object.hasOwn(input, "expectedSolTransfer") && process.env.TEST_MODE !== "legacy") {
      const { sender, recipient, lamports } = input.expectedSolTransfer;
      check(sender === "${sender}" && recipient === "${recipient}" && lamports === "9007199254740993");
      report.solTransferMatched = true;
    }
    if (Object.hasOwn(input, "paymentSlotWindow") && process.env.TEST_MODE !== "order-only") {
      const { firstSlot, lastSlot } = input.paymentSlotWindow;
      check(firstSlot === 123 && lastSlot === 456);
      report.reportedSlotInWindow = true;
    }
    if (Object.hasOwn(input, "reference")) {
      check(JSON.parse(Buffer.from(input.reference)).slot === 123);
      report.referenceSha256 = digest(input.reference);
      if (Object.hasOwn(input, "expectedReferenceSha256")) {
        check(input.expectedReferenceSha256 === report.referenceSha256);
        report.referenceDigestChecked = true;
      }
    }
    return report;
  }
`);
const offline = uri(`
  import { readFileSync } from "node:fs";
  import { registerHooks } from "node:module";
  globalThis.fetch = () => process.exit(81);
  if (process.env.TEST_MODE === "collateral") {
    let used = false;
    globalThis.fetch = async (url, init) => {
      if (used || url !== "https://qavvi.xyz/api/solana/v1/tdx/collateral" ||
          (init.method ?? "GET") !== "GET" || init.body !== undefined) process.exit(81);
      used = true;
      return new Response(readFileSync(process.env.QAVVI_TEST_COLLATERAL), {
        headers: { "content-type": "application/json" },
      });
    };
  } else if (process.env.TEST_MODE !== "real") {
    registerHooks({
      resolve(id, context, next) {
        if (id.endsWith("/public-payment.js")) {
          if (process.env.TEST_MODE === "no-sdk") process.exit(82);
          return {shortCircuit:true, url:${JSON.stringify(sdk)}};
        }
        return next(id, context);
      }
    });
  }
`);

function run(args, status = 0, mode = "stub") {
  const result = spawnSync(
    process.execPath,
    ["--import", offline, "cli/public-payment.mjs", ...args],
    { encoding: "utf8", timeout: 15000, env: { ...process.env, TEST_MODE: mode } },
  );
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /sensitive-failure|raw-evidence|private-path|passphrase-value|"publicSalt"|"capsule"|"quote"|"collateral"|Error:|\n +at /,
  );
  if (status) {
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^[^\n]+\n$/);
    return result.stderr;
  }
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function files(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "private-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "record.json");
  const receipt = join(dir, "audit.json");
  const output = join(dir, "bundle.json");
  writeFileSync(source, record);
  writeFileSync(receipt, audit);
  const create = ["bundle", signature, source, receipt, output];
  return { dir, source, receipt, output, create };
}

const verify = (file, digest) => [
  "verify-bundle", signature, file, "--sha256", digest,
];

test("bundle help and invalid arguments never load the SDK", () => {
  const help = run(["--help"], 0, "no-sdk");
  assert.ok(help.usage.includes("qavvi-public-payment bundle SIGNATURE RECORD AUDIT NEWFILE"));
  assert.ok(help.usage.includes(
    "qavvi-public-payment verify-bundle SIGNATURE FILE --sha256 HEX [--reference FILE [--reference-sha256 HEX]]",
  ));
  assert.match(help.bundle, /Intel collateral/);
  assert.match(help["verify-bundle"], /offline/);
  assert.match(help.files, /8 MiB/);
  const digest = "a".repeat(64);
  const url = "https://example.invalid";
  const pinned = verify("bundle", digest);
  for (const args of [
    ["bundle", "invalid", "record", "audit", "new"],
    ["bundle", signature, "record", "audit"],
    ["bundle", signature, "-", "audit", "new"],
    ["bundle", signature, "record", url, "new"],
    ["bundle", signature, "record", "audit", "--out"],
    ["bundle", signature, "record", "audit", "new", "--passphrase", "passphrase-value"],
    ["verify-bundle", signature, "bundle"],
    ["verify-bundle", signature, "bundle", "--reference", "record"],
    ["verify-bundle", signature, "bundle", "--sha256"],
    ["verify-bundle", signature, "bundle", "--hash", digest],
    verify(url, digest),
    verify("bundle", digest.toUpperCase()),
    verify("bundle", digest.slice(1)),
    [...pinned, "--reference"],
    [...pinned, "--reference", url],
    [...pinned, "--reference", "--sha256"],
    [...pinned, "--sha256", digest],
    [...pinned, "--reference", "record", "--reference", "extra"],
    [...pinned, "--reference-sha256", digest],
    [...pinned, "--reference", "record", "--reference-sha256"],
    [...pinned, "--reference", "record", "--reference-sha256", digest.slice(1)],
    [...pinned, "--reference", "record", "--reference-sha256", digest.toUpperCase()],
    [...pinned, "--reference", "record", "--reference-sha256", digest, "--reference-sha256", digest],
  ])
    run(args, 2, "no-sdk");
});

test("verify-bundle preserves the exact order with each permitted reference option", (t) => {
  const { source, output, create } = files(t);
  const pinned = verify(output, run(create).sha256);
  const withReference = [...pinned, "--reference", source];
  const both = [...withReference, "--reference-sha256", sha256(record)];
  for (const args of [pinned, withReference, both]) {
    assert.deepEqual(run([...args, ...order]), { ...run(args), solTransferMatched: true });
    assert.match(run([...args, ...order.with(5, "9007199254740992")], 1), /^Could not verify/);
  }
  assert.match(run([...both, ...order], 1, "legacy"), /^Could not verify/);
  writeFileSync(source, record + "\n");
  assert.match(run([...both, ...order], 1), /^Could not verify/);
});

test("invoice slots reach verify-bundle and require an explicit window verdict", (t) => {
  const { source, output, create } = files(t);
  const args = [...verify(output, run(create).sha256), "--reference", source,
    "--reference-sha256", sha256(record), ...order, "--first-slot", "123", "--last-slot", "456"];
  assert.equal(run(args).reportedSlotInWindow, true);
  assert.match(run(args, 1, "order-only"), /^Could not verify/);
  assert.match(run(args, 1, "legacy"), /^Could not verify/);
});

test("verify-bundle forwards a separate digest for the exact reference file", (t) => {
  const { source, output, create } = files(t);
  const saved = run(create);
  const args = [...verify(output, saved.sha256), "--reference", source, "--reference-sha256", sha256(record)];
  assert.deepEqual(run(args), {
    bundleSha256: saved.sha256, referenceSha256: sha256(record), referenceDigestChecked: true,
  });
  writeFileSync(source, record + "\n");
  assert.match(run(args, 1), /Could not verify/);
});

test("bundle creation and verification preserve exact bytes and redact failures", (t) => {
  const { source, output, create } = files(t);
  const saved = run(create);
  const bytes = readFileSync(output);
  assert.deepEqual(saved, { saved: true, sha256: sha256(bytes) });
  assert.deepEqual(JSON.parse(bytes), {
    record: sha256(record),
    audit: sha256(audit),
    collateral: "raw-evidence",
  });
  assert.equal(statSync(output).mode & 0o077, 0);
  const pinned = verify(output, saved.sha256);
  assert.deepEqual(run(pinned), { bundleSha256: saved.sha256 });
  const withReference = [...pinned, "--reference", source];
  assert.deepEqual(run(withReference), {
    bundleSha256: saved.sha256,
    referenceSha256: sha256(record),
  });
  writeFileSync(source, '{"slot":124}');
  assert.match(run(withReference, 1), /Could not verify/);
  assert.match(run(["verify-bundle", other, ...pinned.slice(2)], 1), /Could not verify/);
  writeFileSync(output, Buffer.concat([bytes, Buffer.from("\n")]));
  assert.match(run(pinned, 1), /Could not verify/);
});

test("bundle publication rejects oversized output and never replaces existing files", (t) => {
  const { dir, output, create } = files(t);
  assert.match(run(["bundle", other, ...create.slice(2)], 1), /Could not create/);
  assert.match(run(create, 1, "oversize"), /Could not create/);
  assert.deepEqual(readdirSync(dir).sort(), ["audit.json", "record.json"]);
  assert.match(run(create, 1, "race"), /Could not save/);
  assert.match(run(create, 1, "no-call"), /Choose a new file/);
  assert.equal(readFileSync(output, "utf8"), "other writer");
  assert.deepEqual(readdirSync(dir).sort(), ["audit.json", "bundle.json", "record.json"]);
});

test("bundle commands enforce byte limits on regular local files before SDK calls", (t) => {
  const { dir, source, receipt, output, create } = files(t);
  const link = join(dir, "link");
  const alias = join(dir, "alias");
  symlinkSync(source, link);
  symlinkSync(dir, alias);
  const reject = (args, reason) => assert.match(run(args, 1, "no-call"), reason);
  reject(["bundle", signature, source, receipt, link], /Choose a new file/);
  reject(["bundle", signature, source, receipt, join(alias, "new")], /Choose a new file/);
  reject(["bundle", signature, link, receipt, output], /5 MiB/);
  reject(["bundle", signature, source, dir, output], /64 KiB/);
  writeFileSync(source, record.padEnd(recordLimit + 1));
  reject(create, /5 MiB/);
  writeFileSync(source, record.padEnd(recordLimit));
  writeFileSync(receipt, audit.padEnd(auditLimit + 1));
  reject(create, /64 KiB/);
  writeFileSync(receipt, audit.padEnd(auditLimit));
  run(create);

  const text = "{}".padEnd(bundleLimit);
  const pinned = verify(output, sha256(text));
  reject(verify(link, sha256(text)), /8 MiB/);
  reject(verify(join(alias, "bundle.json"), sha256(text)), /8 MiB/);
  writeFileSync(output, "");
  reject(pinned, /8 MiB/);
  writeFileSync(output, text + " ");
  reject(pinned, /8 MiB/);
  writeFileSync(output, text);
  reject([...pinned, "--reference", link], /5 MiB/);
  const withReference = [...pinned, "--reference", source];
  assert.equal(run(withReference).referenceSha256, sha256(readFileSync(source)));
  writeFileSync(source, record.padEnd(recordLimit + 1));
  reject(withReference, /5 MiB/);
});

test("the real SDK rejects malformed local evidence without a network request", (t) => {
  const { source, create } = files(t);
  assert.match(run(create, 1, "real"), /Could not create/);
  assert.match(run(verify(source, sha256(record)), 1, "real"), /Could not verify/);
});

// Use the same opt-in local collateral response as the SDK integration test.
// The verification child exits immediately on any attempted fetch.
if (process.env.QAVVI_TEST_COLLATERAL) {
  test("the CLI saves and verifies a real payment bundle offline with local collateral", (t) => {
    const { output } = files(t);
    const example = (name) => "examples/solana/public-payment/" + name + ".json";
    const expected =
      "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
    const saved = run(
      ["bundle", expected, example("record"), example("audit"), output],
      0,
      "collateral",
    );
    assert.deepEqual(saved, { saved: true, sha256: sha256(readFileSync(output)) });
    const pinned = ["verify-bundle", expected, output, "--sha256", saved.sha256];
    const ref = example("reference");
    const args = [...pinned, "--reference", ref, "--reference-sha256"];
    const report = run([...args, sha256(readFileSync(ref))], 0, "real");
    assert.match(run([...args, sha256(readFileSync(example("record")))], 1, "real"), /Could not verify/);
    assert.equal(report.referenceDigestChecked, true);
    assert.equal(report.referenceIdenticalBytes, false);
    assert.equal(report.signature, expected);
    assert.equal(report.hardwareVerified, true);
    assert.equal(report.referenceChecked, true);
    assert.equal(report.consensusVerified, false);
    assert.equal(report.authorizesCredit, false);
    assert.equal(report.authorizesSigning, false);
  });
}
