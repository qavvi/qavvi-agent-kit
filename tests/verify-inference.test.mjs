import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import dcap from "@phala/dcap-qvl";
import {
  createOneTimeWorker,
  makeManifest,
  sealRequest,
  openRequest,
  sealResponse,
  closeOneTimeWorker,
} from "../shared/sealed.js";
import { verifyInferenceFiles } from "../examples/verify-inference.mjs";

const cli = fileURLToPath(
  new URL("../examples/verify-inference.mjs", import.meta.url),
);
const sample = JSON.parse(
  await readFile(
    new URL("./fixtures/capsule-tdx.json", import.meta.url),
    "utf8",
  ),
);

// Reproduce the browser's wire format independently. Replacing the report
// data invalidates Intel's signature, so only tests that mock the final DCAP
// step can accept this fixture. The actual CLI must always refuse it.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-inference-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const worker = await createOneTimeWorker(randomBytes(32));
  t.after(() => closeOneTimeWorker(worker));
  const manifest = await makeManifest(worker, {
    mode: "private-worker",
    model: "qwen3-0.6b",
  });
  const { request } = await sealRequest(manifest, worker.fingerprint, {
    text: "private test text",
  });
  const { session } = await openRequest(
    worker,
    manifest,
    request,
    async () => true,
  );
  const { receipt } = await sealResponse(session, {
    text: "private test answer",
  });
  const nonce = randomBytes(32).toString("hex");
  const binding = [
    "qavvi-inference-tdx-v1",
    nonce,
    manifest.version,
    manifest.mode,
    manifest.model,
    manifest.issuedAt,
    manifest.expiresAt,
    manifest.fingerprint,
    manifest.signingKey,
    manifest.kemKey,
    manifest.signature,
  ];
  const bytes = Buffer.from(sample.quote, "base64");
  const td = dcap.Quote.parse(bytes).report.asTd10();
  const measurements = Object.fromEntries(
    [
      "mrTd",
      "rtMr0",
      "rtMr1",
      "rtMr2",
      "rtMr3",
      "mrConfigId",
      "mrOwner",
      "mrOwnerConfig",
    ].map((k) => [k, Buffer.from(td[k]).toString("hex")]),
  );
  createHash("sha512")
    .update(JSON.stringify(binding))
    .digest()
    .copy(bytes, 568);
  const record = {
    version: "qavvi-inference-record-v1",
    manifest,
    receipt,
    attestation: { nonce, quote: bytes.toString("base64") },
  };
  const path = join(dir, "record.json");
  const pin = join(dir, "pin.txt");
  const pins = join(dir, "measurements.json");
  const cache = join(dir, "cache.json");
  await writeFile(path, JSON.stringify(record, null, 2));
  await writeFile(pin, worker.fingerprint + "\n");
  await writeFile(pins, JSON.stringify(measurements, null, 2));
  return {
    args: [path, "--pin", pin, "--measurements", pins],
    pin,
    pins,
    path,
    cache,
    record,
    measurements,
  };
}

test("record and independent pins must pass before collateral is fetched or reused", async (t) => {
  const { args, cache, record } = await fixture(t);
  const fetch = t.mock.method(
    dcap,
    "getCollateralFromPcs",
    async () => sample.collateral,
  );
  const check = t.mock.method(dcap, "verify", (raw, collateral, now) => {
    assert.deepEqual(raw, Buffer.from(record.attestation.quote, "base64"));
    assert.equal(collateral.pck_certificate_chain, null);
    assert.ok(now > 0);
    return { status: "UpToDate", report: dcap.Quote.parse(raw).report };
  });
  const proof = await verifyInferenceFiles([
    ...args,
    "--save-collateral",
    cache,
  ]);
  assert.equal(proof.workerPin, record.manifest.fingerprint);
  assert.equal(proof.requestHash, record.receipt.requestHash);
  assert.equal(proof.responseHash, record.receipt.responseHash);
  assert.equal(
    proof.keyFingerprint,
    createHash("sha256")
      .update(Buffer.from(record.manifest.kemKey, "base64"))
      .digest("hex"),
  );
  assert.equal(proof.verified, true);
  assert.equal(proof.collateral, "intel-pcs");
  assert.deepEqual(
    await verifyInferenceFiles([...args, "--collateral", cache]),
    { ...proof, collateral: "local" },
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(check.mock.callCount(), 2);
  await writeFile(cache, "invalid");
  await assert.rejects(verifyInferenceFiles([...args, "--collateral", cache]));
  assert.equal(fetch.mock.callCount(), 1);
});

test("no self-trust, duplicate fields, substituted keys, altered hashes or stale binding", async (t) => {
  const { args, record, path, pins, measurements, pin } = await fixture(t);
  const fetch = t.mock.method(dcap, "getCollateralFromPcs", assert.fail);
  for (const bad of [
    { ...record, version: "wrong" },
    { ...record, workerPin: record.manifest.fingerprint },
    {
      ...record,
      attestation: { ...record.attestation, nonce: "0".repeat(64) },
    },
    {
      ...record,
      attestation: {
        ...record.attestation,
        quote: record.attestation.quote + " ",
      },
    },
    { ...record, receipt: { ...record.receipt, responseHash: "1".repeat(64) } },
    { ...record, manifest: { ...record.manifest, model: "other" } },
    {
      ...record,
      manifest: {
        ...record.manifest,
        kemKey: randomBytes(1216).toString("base64"),
      },
    },
  ]) {
    await writeFile(path, JSON.stringify(bad));
    await assert.rejects(verifyInferenceFiles(args));
  }
  await writeFile(
    path,
    '{"version":"wrong",' + JSON.stringify(record).slice(1),
  );
  await assert.rejects(verifyInferenceFiles(args));
  await writeFile(path, JSON.stringify(record));
  for (const mrOwner of [undefined, "a".repeat(96)]) {
    await writeFile(pins, JSON.stringify({ ...measurements, mrOwner }));
    await assert.rejects(verifyInferenceFiles(args));
  }
  await writeFile(pins, JSON.stringify(measurements));
  await writeFile(pin, randomBytes(32).toString("hex"));
  await assert.rejects(verifyInferenceFiles(args));
  assert.equal(fetch.mock.callCount(), 0);
});

test("real offline CLI rejects manipulated Intel evidence and missing or ambiguous inputs", async (t) => {
  const { args, path, pin, cache } = await fixture(t);
  await writeFile(cache, JSON.stringify(sample.collateral));
  const offline = [...args, "--collateral", cache];
  for (const flags of [
    offline,
    [path],
    [...offline, "--save-collateral", cache],
    [...offline, "--pin", pin],
  ]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, ...flags]),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, "");
        assert.match(
          error.stderr,
          /Verification failed|node examples\/verify-inference/,
        );
        assert.ok(!error.stderr.includes(path));
        return true;
      },
    );
  }
  await writeFile(path, Buffer.alloc(65537));
  await assert.rejects(verifyInferenceFiles(offline));
});
