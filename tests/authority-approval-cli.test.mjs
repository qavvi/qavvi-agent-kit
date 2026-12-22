import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { test } from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  authorityApprovalBytes,
  assembleAuthorityApproval,
} from "../src/capsules/authority-approval.js";
import { createAuthorityLock } from "../src/capsules/authority-lock.js";

const cli = resolve("cli/authorities.mjs");
const snapshot = resolve("tests/fixtures/authorities/qavvi.json");
const record = JSON.parse(readFileSync(snapshot));
const hash = (body) => createHash("sha256").update(body).digest("hex");
const json = (data) => JSON.stringify(data, null, 2) + "\n";
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(join(cwd, name), data);
  const { text, sha256 } = createAuthorityLock([record], {
    addresses: [record.address],
  });
  const now = Math.floor(Date.now() / 1000);
  const pins = {
    sha256,
    genesisHash: record.genesisHash,
    applicationId: "wallet.releases",
  };
  const metadata = {
    ...pins,
    sequence: 4,
    issuedAt: now - 10,
    expiresAt: now + 600,
  };
  const bytes = authorityApprovalBytes(text, metadata);
  const signers = Array.from({ length: 2 }, () => {
    const { publicKey, secretKey } = ml_dsa65.keygen();
    try {
      return {
        publicKeyBase64: Buffer.from(publicKey).toString("base64"),
        signatureBase64: Buffer.from(ml_dsa65.sign(bytes, secretKey)).toString(
          "base64",
        ),
      };
    } finally {
      secretKey.fill(0);
    }
  });
  const policy = {
    ...pins,
    publicKeys: signers.map((s) => s.publicKeyBase64),
    threshold: 2,
    minSequence: 4,
  };
  const approval = assembleAuthorityApproval(text, metadata, signers);
  save("lock.json", text);
  save("policy.json", json(policy));
  save("approval.json", approval);
  const params = [
    "lock.json",
    "--approval",
    "approval.json",
    "--policy",
    "policy.json",
    "--policy-sha256",
    hash(json(policy)),
  ];
  const run = (cmd, args = params) =>
    spawnSync(process.execPath, [cli, cmd, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 20000,
      env: { QAVVI_AUTHORITY_RPC_URL: "invalid-private-url" },
    });
  return { save, run, policy, params, cwd };
}

function rejected(result) {
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(
    result.stderr,
    /private-url|\.json|keyId|signatureBase64/,
  );
}

test("verify two release approvals offline and bind them to a mint snapshot", (t) => {
  const { run, params } = setup(t);
  const result = run("verify-approval");
  assert.equal(result.status, 0, result.stderr);
  const verified = JSON.parse(result.stdout);
  assert.equal(verified.verified, true);
  assert.equal(verified.signers.length, 2);
  assert.equal(verified.consensusVerified, false);
  assert.doesNotMatch(result.stdout, /publicKeyBase64|signatureBase64/);
  const checked = run("check", [...params, "--record", snapshot]);
  assert.equal(checked.status, 0, checked.stderr);
  const output = JSON.parse(checked.stdout);
  assert.equal(output.matched, true);
  assert.deepEqual(output.approval, verified);
  const drift = run("check", [
    ...params,
    "--record",
    resolve("tests/fixtures/authorities/usdc.json"),
  ]);
  rejected(drift);
});

test("CLI enforces the independent pin, clock, threshold, sequence and network before live reads", (t) => {
  const { run, params, save, policy } = setup(t);
  for (const bad of [
    json({ ...policy, now: 1 }),
    json({ ...policy, minSequence: 5 }),
    json({ ...policy, threshold: 3 }),
    json({ ...policy, applicationId: "different" }),
    json(policy).replace(
      '  "threshold": 2,',
      '  "threshold": 1,\n  "threshold": 2,',
    ),
    " ".repeat(32769),
  ]) {
    save("policy.json", bad);
    const result = run("check", [...params.slice(0, -1), hash(bad), "--live"]);
    rejected(result);
    assert.match(result.stderr, /Authority approval failed/);
  }
  save("policy.json", json(policy));
  rejected(run("verify-approval", [...params, "--devnet"]));
  rejected(run("verify-approval", [...params.slice(0, -1), "f".repeat(64)]));
  rejected(run("verify-approval", [...params, "--live"]));
  rejected(
    run("check", [...params, "--sha256", policy.sha256, "--record", snapshot]),
  );
  rejected(run("check", [...params.slice(0, -2), "--record", snapshot]));
});

test("approval file reads reject symlinks and malformed or missing inputs", (t) => {
  const { run, params, cwd, save } = setup(t);
  symlinkSync("approval.json", join(cwd, "link.json"));
  const args = params.slice();
  args[2] = "link.json";
  rejected(run("verify-approval", args));
  for (const bad of [Buffer.from([0xff]), " ".repeat(65537), "", "{}"]) {
    save("approval.json", bad);
    rejected(run("verify-approval"));
  }
});
